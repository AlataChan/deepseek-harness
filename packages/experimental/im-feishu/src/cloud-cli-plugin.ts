/**
 * Enrolled-device CLI automation profile (`dsh --profile octopus-cloud-cli`).
 *
 * Uses a standalone Ed25519 key pair enrolled through the existing organization invitation
 * and verification-code challenge flow, storing its private key and revocable member device
 * token in DSH's protected credential store (`ctx.credentials`).
 *
 * Phase A CLI scope strictly stops at enrollment, inspection, validation, draft submission,
 * and status queries. Privileged approval, activation, rollback, and immediate capability
 * disablement are rejected locally and remain restricted to Octopus Desktop with an
 * SSH-verified administrator session and OS-native confirmation.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/cloud-cli
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, realpath, rename, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-cmdline'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import {
  cloudReleaseManifestSchema,
  isSafeRelativeReleasePath,
  SUPPORTED_CLOUD_PUBLISH_PROTOCOL_VERSIONS,
} from './cloud-release.ts'
import {
  generateDeviceKeyPair,
  publicationAudienceScopeSchema,
  signDeviceProof,
  type PublicationAudienceScope,
} from './cloud-org-schema.ts'
import { RemoteResidentAdminClient, ResidentAdminClientError } from './admin-client.ts'

/** Cordis plugin name for the enrolled-device cloud automation CLI. */
export const name = 'im-cloud-cli'

/** Launcher services required by the one-shot CLI profile. */
export const inject = ['cmdlineArgs', 'appExit', 'appReady'] as const

/** Validated configuration for the `octopus-cloud-cli` named `dsh` profile. */
export const cloudCliPluginConfigSchema = z.object({
  /** Protected directory (`0o700`) storing non-secret endpoint trust and device metadata. */
  stateDir: z.string().min(1).optional(),
  /** Logical scope name used inside `ctx.credentials` for standalone device secrets. */
  credentialScope: z.string().regex(/^[a-z][a-z0-9-]*$/).default('im-cloud-cli'),
}).strict()

/** Raw configuration input for `im-cloud-cli`. */
export type CloudCliPluginRawConfig = z.input<typeof cloudCliPluginConfigSchema>

/** Resolved configuration for `im-cloud-cli`. */
export type CloudCliPluginConfig = z.output<typeof cloudCliPluginConfigSchema>

/** Cordis schema export used by `dsh --dump-config-schema`. */
export const Config = cloudCliPluginConfigSchema

/** Injectable writers for deterministic unit tests. */
export interface CloudCliDependencies {
  readonly writeStdout?: (chunk: string) => Promise<void> | void
  readonly writeStderr?: (chunk: string) => Promise<void> | void
}

const PRIVILEGED_REJECTED_VERBS = new Set([
  'approve',
  'reject',
  'decide',
  'activate',
  'rollback',
  'disable',
  'disable-capability',
  'revoke',
  'revoke-device',
  'remove-member',
  'unpublish',
])

const cliStateSchema = z.object({
  version: z.literal(1),
  endpointUrl: z.string().min(1),
  caCertPem: z.string().min(1).optional(),
  serverCertSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  tenantId: z.string().min(1).optional(),
  organizationName: z.string().min(1).optional(),
  memberId: z.string().min(1).optional(),
  deviceId: z.string().min(1).optional(),
  deviceLabel: z.string().min(1).optional(),
  publicKeyFingerprint: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  pendingEnrollment: z.object({
    enrollmentId: z.string().min(1),
    deviceId: z.string().min(1),
    proofChallenge: z.string().min(1),
    verificationCode: z.string().min(1),
    expiresAt: z.string().min(1),
  }).strict().optional(),
}).strict()

type CliState = z.infer<typeof cliStateSchema>

const USAGE_TEXT = [
  'Usage: dsh --profile octopus-cloud-cli <command> [options]',
  '',
  'Enrolled-device automation CLI for Octopus cloud employees (Phase A).',
  'Privileged approval, activation, rollback, and disablement remain restricted to Octopus Desktop.',
  '',
  'Commands:',
  '  enroll-inspect --endpoint <https://...> --invite-code <code> [--ca-file <pem>] [--cert-sha256 <hex>]',
  '  enroll-claim   --endpoint <https://...> --invite-code <code> [--ca-file <pem>] [--cert-sha256 <hex>] [--device-label <label>]',
  '  enroll-complete [--enrollment-id <uuid>]',
  '  inspect',
  '  validate       --manifest <manifest.json>',
  '  submit         --manifest <manifest.json> [--files-dir <dir>] [--audience-scope narrow|project_members|organization_wide] [--confirm-organization-wide] [--submission-id <id>]',
  '  status         [--request-id <id>] [--status pending|approved|rejected|activated|activation_failed]',
].join('\n')

class CloudCliError extends Error {
  constructor(
    readonly exitCode: number,
    readonly code: string,
    message: string,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(message)
    this.name = 'CloudCliError'
  }
}

function writeStreamChunk(stream: NodeJS.WriteStream, chunk: string): Promise<void> {
  return new Promise((resolveDone, reject) => {
    stream.write(chunk, (error) => {
      if (error) reject(error)
      else resolveDone()
    })
  })
}

function resolveStateDir(config: CloudCliPluginConfig, stateDirFlag?: string): string {
  if (stateDirFlag && stateDirFlag.trim() !== '') return resolve(stateDirFlag.trim())
  if (config.stateDir && config.stateDir.trim() !== '') return resolve(config.stateDir.trim())
  const base = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
  return join(base, 'octopus-cloud-cli')
}

async function readCliState(stateDir: string): Promise<CliState | undefined> {
  const path = join(stateDir, 'state.json')
  try {
    const raw = await readFile(path, 'utf8')
    return cliStateSchema.parse(JSON.parse(raw))
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return undefined
    }
    throw new CloudCliError(2, 'CLI_STATE_INVALID', `Stored CLI state at '${path}' is invalid`)
  }
}

async function writeCliState(stateDir: string, state: CliState): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  const path = join(stateDir, 'state.json')
  const temp = `${path}.tmp-${randomUUID()}`
  const handle = await open(temp, 'w', 0o600)
  try {
    await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(temp, path)
}

async function readProtectedSecret(ctx: Context, scope: string, id: string, stateDir: string): Promise<string | undefined> {
  const creds = ctx.get('credentials')
  if (creds !== undefined) {
    const record = await creds.readRecord(credentialKey(scope, id))
    if (record !== undefined && record.kind === 'api-key' && typeof record.key === 'string' && record.key.length > 0) {
      return record.key
    }
    return undefined
  }
  const fallbackPath = join(stateDir, `${id}.secret`)
  try {
    const info = await stat(fallbackPath)
    if ((info.mode & 0o077) !== 0) {
      throw new CloudCliError(2, 'INSECURE_SECRET_PERMISSIONS', `Secret file '${fallbackPath}' must be mode 0600`)
    }
    const text = (await readFile(fallbackPath, 'utf8')).trim()
    return text.length > 0 ? text : undefined
  } catch (error) {
    if (error instanceof CloudCliError) throw error
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return undefined
    }
    throw error
  }
}

async function writeProtectedSecret(ctx: Context, scope: string, id: string, stateDir: string, secret: string): Promise<void> {
  const creds = ctx.get('credentials')
  if (creds !== undefined) {
    await creds.modifyRecord(credentialKey(scope, id), () => Promise.resolve({ kind: 'api-key', key: secret }))
    return
  }
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  const target = join(stateDir, `${id}.secret`)
  const temp = `${target}.tmp-${randomUUID()}`
  const handle = await open(temp, 'w', 0o600)
  try {
    await handle.writeFile(`${secret}\n`, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(temp, target)
}

function buildAdminClient(state: Pick<CliState, 'endpointUrl' | 'caCertPem' | 'serverCertSha256'>): RemoteResidentAdminClient {
  return new RemoteResidentAdminClient({
    endpointUrl: state.endpointUrl,
    ...(state.caCertPem !== undefined ? { caCertPem: state.caCertPem } : {}),
    ...(state.serverCertSha256 !== undefined ? { serverCertSha256: state.serverCertSha256 } : {}),
  })
}

async function resolveEndpointConfig(
  flags: Record<string, string | boolean | undefined>,
  existing?: CliState,
): Promise<{ readonly endpointUrl: string; readonly caCertPem?: string; readonly serverCertSha256?: string }> {
  const endpointUrl = typeof flags.endpoint === 'string' && flags.endpoint.trim() !== ''
    ? flags.endpoint.trim()
    : existing?.endpointUrl
  if (!endpointUrl) {
    throw new CloudCliError(2, 'ENDPOINT_REQUIRED', 'Specify --endpoint <https://...> or enroll this CLI device first')
  }
  let caCertPem = existing?.caCertPem
  if (typeof flags['ca-file'] === 'string' && flags['ca-file'].trim() !== '') {
    caCertPem = await readFile(resolve(flags['ca-file'].trim()), 'utf8')
  }
  const serverCertSha256 = typeof flags['cert-sha256'] === 'string' && flags['cert-sha256'].trim() !== ''
    ? flags['cert-sha256'].trim().toLowerCase().replaceAll(':', '')
    : existing?.serverCertSha256
  return {
    endpointUrl,
    ...(caCertPem !== undefined ? { caCertPem } : {}),
    ...(serverCertSha256 !== undefined ? { serverCertSha256 } : {}),
  }
}

async function loadManifestAndFiles(
  manifestPath: string,
  options: { readonly filesDir?: string | undefined; readonly requireFiles: boolean },
): Promise<{
  readonly manifest: z.output<typeof cloudReleaseManifestSchema>
  readonly files: Map<string, Buffer>
}> {
  const rawText = await readFile(resolve(manifestPath), 'utf8')
  const parsed = cloudReleaseManifestSchema.safeParse(JSON.parse(rawText))
  if (!parsed.success) {
    throw new CloudCliError(2, 'INVALID_MANIFEST', `Manifest JSON failed schema validation: ${parsed.error.issues[0]?.message ?? 'invalid'}`)
  }
  const manifest = parsed.data
  const files = new Map<string, Buffer>()
  if (manifest.files.length > 0 && (options.requireFiles || options.filesDir !== undefined)) {
    const baseDir = await realpath(resolve(options.filesDir ?? dirname(resolve(manifestPath))))
    for (const entry of manifest.files) {
      if (!isSafeRelativeReleasePath(entry.relativePath)) {
        throw new CloudCliError(2, 'UNSAFE_FILE_PATH', `Unsafe manifest relative path '${entry.relativePath}'`)
      }
      const candidatePath = resolve(baseDir, entry.relativePath)
      const canonical = await realpath(candidatePath)
      if (!canonical.startsWith(`${baseDir}/`) && canonical !== baseDir) {
        throw new CloudCliError(2, 'PATH_ESCAPE', `File '${entry.relativePath}' resolves outside '${baseDir}'`)
      }
      const data = await readFile(canonical)
      const digest = createHash('sha256').update(data).digest('hex')
      if (data.byteLength !== entry.bytes || digest !== entry.sha256) {
        throw new CloudCliError(
          2,
          'FILE_DIGEST_MISMATCH',
          `File '${entry.relativePath}' does not match manifest size or SHA-256 digest`,
        )
      }
      files.set(entry.relativePath, data)
    }
  }
  return { manifest, files }
}

/**
 * Execute one enrolled-device cloud CLI invocation and return its structured JSON result.
 *
 * @param ctx - Cordis context providing optional `credentials` store.
 * @param config - Validated plugin configuration.
 * @param argv - Command-line arguments forwarded after `dsh --profile octopus-cloud-cli`.
 * @returns Exit code and structured output payload.
 */
export async function runCloudCliCommand(
  ctx: Context,
  config: CloudCliPluginConfig,
  argv: readonly string[],
): Promise<{ readonly exitCode: number; readonly output: Record<string, unknown> | string }> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: false,
    options: {
      help: { type: 'boolean', short: 'h' },
      'state-dir': { type: 'string' },
      endpoint: { type: 'string' },
      'ca-file': { type: 'string' },
      'cert-sha256': { type: 'string' },
      'invite-code': { type: 'string' },
      'device-label': { type: 'string' },
      'enrollment-id': { type: 'string' },
      manifest: { type: 'string' },
      'files-dir': { type: 'string' },
      'audience-scope': { type: 'string' },
      'confirm-organization-wide': { type: 'boolean' },
      'submission-id': { type: 'string' },
      'request-id': { type: 'string' },
      status: { type: 'string' },
    },
  })

  if (values.help === true || positionals.length === 0) {
    return { exitCode: 0, output: USAGE_TEXT }
  }

  const command = positionals[0] ?? ''
  if (PRIVILEGED_REJECTED_VERBS.has(command)) {
    throw new CloudCliError(
      3,
      'CLI_ROLE_RESTRICTED',
      `Privileged operation '${command}' is restricted to Octopus Desktop with an SSH-verified administrator session and OS-native confirmation`,
    )
  }

  const stateDir = resolveStateDir(config, typeof values['state-dir'] === 'string' ? values['state-dir'] : undefined)
  const existingState = await readCliState(stateDir)

  switch (command) {
    case 'enroll-inspect': {
      const inviteCode = typeof values['invite-code'] === 'string' ? values['invite-code'].trim() : ''
      if (!inviteCode) throw new CloudCliError(2, 'INVITE_CODE_REQUIRED', '--invite-code is required')
      const endpointCfg = await resolveEndpointConfig(values, existingState)
      const client = buildAdminClient(endpointCfg)
      const preview = await client.inspectInvitation(inviteCode)
      return { exitCode: 0, output: { ok: true, command, invitation: preview } }
    }

    case 'enroll-claim': {
      const inviteCode = typeof values['invite-code'] === 'string' ? values['invite-code'].trim() : ''
      if (!inviteCode) throw new CloudCliError(2, 'INVITE_CODE_REQUIRED', '--invite-code is required')
      const endpointCfg = await resolveEndpointConfig(values, existingState)
      const client = buildAdminClient(endpointCfg)
      const probe = await client.probeCapabilities(SUPPORTED_CLOUD_PUBLISH_PROTOCOL_VERSIONS)
      const keyPair = generateDeviceKeyPair()
      const deviceLabel = typeof values['device-label'] === 'string' && values['device-label'].trim() !== ''
        ? values['device-label'].trim()
        : 'Octopus Cloud CLI'
      const claimed = await client.claimInvitation({
        inviteCode,
        deviceLabel,
        publicKeyPem: keyPair.publicKeyPem,
      })
      await writeProtectedSecret(ctx, config.credentialScope, 'device-key', stateDir, keyPair.privateKeyPem)
      await writeCliState(stateDir, {
        version: 1,
        endpointUrl: endpointCfg.endpointUrl,
        ...(endpointCfg.caCertPem !== undefined ? { caCertPem: endpointCfg.caCertPem } : {}),
        ...(endpointCfg.serverCertSha256 !== undefined ? { serverCertSha256: endpointCfg.serverCertSha256 } : {}),
        tenantId: probe.capabilities.tenantId,
        organizationName: probe.organizationName,
        deviceId: claimed.deviceId,
        deviceLabel,
        publicKeyFingerprint: keyPair.publicKeyFingerprint,
        pendingEnrollment: {
          enrollmentId: claimed.enrollmentId,
          deviceId: claimed.deviceId,
          proofChallenge: claimed.proofChallenge,
          verificationCode: claimed.verificationCode,
          expiresAt: claimed.expiresAt,
        },
      })
      return {
        exitCode: 0,
        output: {
          ok: true,
          command,
          enrollmentId: claimed.enrollmentId,
          deviceId: claimed.deviceId,
          verificationCode: claimed.verificationCode,
          expiresAt: claimed.expiresAt,
          publicKeyFingerprint: keyPair.publicKeyFingerprint,
        },
      }
    }

    case 'enroll-complete': {
      if (!existingState?.pendingEnrollment) {
        throw new CloudCliError(2, 'NO_PENDING_ENROLLMENT', 'Run enroll-claim before enroll-complete')
      }
      const pending = existingState.pendingEnrollment
      const enrollmentId = typeof values['enrollment-id'] === 'string' && values['enrollment-id'].trim() !== ''
        ? values['enrollment-id'].trim()
        : pending.enrollmentId
      const privateKeyPem = await readProtectedSecret(ctx, config.credentialScope, 'device-key', stateDir)
      if (!privateKeyPem) {
        throw new CloudCliError(2, 'DEVICE_KEY_MISSING', 'Standalone CLI private key is missing from protected storage')
      }
      const client = buildAdminClient(existingState)
      const signatureBase64 = signDeviceProof(privateKeyPem, pending.proofChallenge)
      const completed = await client.completeMemberEnrollment({ enrollmentId, signatureBase64 })
      await writeProtectedSecret(ctx, config.credentialScope, 'device-token', stateDir, completed.deviceToken)
      await writeCliState(stateDir, {
        version: 1,
        endpointUrl: existingState.endpointUrl,
        ...(existingState.caCertPem !== undefined ? { caCertPem: existingState.caCertPem } : {}),
        ...(existingState.serverCertSha256 !== undefined ? { serverCertSha256: existingState.serverCertSha256 } : {}),
        tenantId: completed.tenantId,
        organizationName: completed.organizationName,
        memberId: completed.member.memberId,
        deviceId: completed.device.deviceId,
        deviceLabel: completed.device.label,
        publicKeyFingerprint: completed.device.publicKeyFingerprint,
      })
      return {
        exitCode: 0,
        output: {
          ok: true,
          command,
          tenantId: completed.tenantId,
          organizationName: completed.organizationName,
          memberId: completed.member.memberId,
          deviceId: completed.device.deviceId,
          publicKeyFingerprint: completed.device.publicKeyFingerprint,
        },
      }
    }

    case 'inspect':
    case 'validate':
    case 'submit':
    case 'status': {
      if (!existingState) {
        throw new CloudCliError(2, 'CLI_NOT_ENROLLED', 'CLI device is not enrolled; run enroll-claim and enroll-complete first')
      }
      const deviceToken = await readProtectedSecret(ctx, config.credentialScope, 'device-token', stateDir)
      if (!deviceToken) {
        throw new CloudCliError(2, 'DEVICE_TOKEN_MISSING', 'Enrolled CLI device credential is missing from protected storage')
      }
      const client = buildAdminClient(existingState)
      const probed = await client.probeCapabilities(SUPPORTED_CLOUD_PUBLISH_PROTOCOL_VERSIONS)
      const serverSupportsV3 = probed.capabilities.manifestVersions.includes(3)

      if (command === 'inspect') {
        const [webReadiness, orgStatus, capabilityStatus] = await Promise.all([
          client.probeWebReadiness(),
          client.getOrgStatus(deviceToken),
          client.getCapabilityStatus(deviceToken),
        ])
        return {
          exitCode: 0,
          output: {
            ok: true,
            command,
            protocolVersion: probed.protocolVersion,
            capabilities: probed.capabilities,
            webReadiness: webReadiness?.webReadiness ?? null,
            orgStatus,
            capabilityStatus,
          },
        }
      }

      if (command === 'validate') {
        const manifestPath = typeof values.manifest === 'string' ? values.manifest.trim() : ''
        if (!manifestPath) throw new CloudCliError(2, 'MANIFEST_REQUIRED', '--manifest <path> is required')
        const filesDir = typeof values['files-dir'] === 'string' && values['files-dir'].trim() !== ''
          ? values['files-dir'].trim()
          : undefined
        const { manifest } = await loadManifestAndFiles(manifestPath, { filesDir, requireFiles: false })
        if (!probed.capabilities.manifestVersions.includes(manifest.manifestVersion)) {
          throw new CloudCliError(
            2,
            'UNSUPPORTED_MANIFEST_VERSION',
            `Linux server supports manifest versions [${probed.capabilities.manifestVersions.join(', ')}] and cannot validate manifestVersion ${manifest.manifestVersion}`,
          )
        }
        const validation = await client.validateManifestAsMember(deviceToken, manifest)
        return {
          exitCode: validation.ok ? 0 : 2,
          output: { ok: validation.ok, command, validation },
        }
      }

      if (command === 'submit') {
        const manifestPath = typeof values.manifest === 'string' ? values.manifest.trim() : ''
        if (!manifestPath) throw new CloudCliError(2, 'MANIFEST_REQUIRED', '--manifest <path> is required')
        const filesDir = typeof values['files-dir'] === 'string' && values['files-dir'].trim() !== ''
          ? values['files-dir'].trim()
          : undefined
        const { manifest, files } = await loadManifestAndFiles(manifestPath, { filesDir, requireFiles: true })
        if (!probed.capabilities.manifestVersions.includes(manifest.manifestVersion)) {
          throw new CloudCliError(
            2,
            'UNSUPPORTED_MANIFEST_VERSION',
            `Linux server supports manifest versions [${probed.capabilities.manifestVersions.join(', ')}] and cannot accept manifestVersion ${manifest.manifestVersion}`,
          )
        }
        const rawScope = typeof values['audience-scope'] === 'string' ? values['audience-scope'].trim() : 'narrow'
        const parsedScope = publicationAudienceScopeSchema.safeParse(rawScope)
        if (!parsedScope.success) {
          throw new CloudCliError(2, 'INVALID_AUDIENCE_SCOPE', `Invalid --audience-scope '${rawScope}'`)
        }
        const audienceScope: PublicationAudienceScope = parsedScope.data
        const organizationWideConfirmed = values['confirm-organization-wide'] === true
        const submissionRequestId = typeof values['submission-id'] === 'string' && values['submission-id'].trim() !== ''
          ? values['submission-id'].trim()
          : `cli-sub-${randomUUID()}`
        const submitted = await client.submitPublicationRequest(deviceToken, {
          submissionRequestId,
          manifest,
          files,
          audienceScope,
          organizationWideConfirmed,
          ...(serverSupportsV3 ? { includeCapabilityDetails: true } : {}),
        })
        return {
          exitCode: 0,
          output: {
            ok: true,
            command,
            requestId: submitted.request.requestId,
            candidateRevisionId: submitted.revision.revisionId,
            status: submitted.request.status,
            idempotentReplay: submitted.idempotentReplay,
            request: submitted.request,
            validation: submitted.validation,
          },
        }
      }

      // status
      const requestId = typeof values['request-id'] === 'string' && values['request-id'].trim() !== ''
        ? values['request-id'].trim()
        : undefined
      if (requestId !== undefined) {
        const requestRecord = await client.getPublicationRequest(
          deviceToken,
          requestId,
          serverSupportsV3 ? { includeCapabilityDetails: true } : undefined,
        )
        return { exitCode: 0, output: { ok: true, command, request: requestRecord } }
      }
      const statusFilter = typeof values.status === 'string' && values.status.trim() !== ''
        ? values.status.trim() as 'pending' | 'approved' | 'rejected' | 'activated' | 'activation_failed'
        : undefined
      const [orgStatus, capabilityStatus, inbox] = await Promise.all([
        client.getOrgStatus(deviceToken),
        client.getCapabilityStatus(deviceToken),
        client.listPublicationRequests(deviceToken, {
          ...(statusFilter !== undefined ? { status: statusFilter } : {}),
          ...(serverSupportsV3 ? { includeCapabilityDetails: true } : {}),
        }),
      ])
      return {
        exitCode: 0,
        output: {
          ok: true,
          command,
          orgStatus,
          capabilityStatus,
          inbox,
        },
      }
    }

    default:
      throw new CloudCliError(2, 'UNKNOWN_COMMAND', `Unknown command '${command}'. Run with --help for usage.`)
  }
}

/**
 * Mount the one-shot enrolled-device cloud CLI under `dsh --profile octopus-cloud-cli`.
 *
 * @param ctx - Cordis context providing `cmdlineArgs`, `appExit`, `appReady`, and optional `credentials`.
 * @param rawConfig - Profile configuration validated at boot.
 * @param deps - Optional output writers for tests.
 */
export function apply(
  ctx: Context,
  rawConfig: CloudCliPluginRawConfig = {},
  deps: CloudCliDependencies = {},
): void {
  const config = cloudCliPluginConfigSchema.parse(rawConfig)
  const cmdlineArgs = ctx.get('cmdlineArgs')
  const appExit = ctx.get('appExit')
  const appReady = ctx.get('appReady')
  if (!cmdlineArgs || !appExit || !appReady) {
    throw new Error('im-cloud-cli requires launcher cmdlineArgs, appExit, and appReady services')
  }
  const writeStdout = deps.writeStdout ?? ((chunk: string) => writeStreamChunk(process.stdout, chunk))
  const writeStderr = deps.writeStderr ?? ((chunk: string) => writeStreamChunk(process.stderr, chunk))

  ctx.effect(() => {
    const controller = new AbortController()
    const exitIfActive = (code: number): void => {
      if (!controller.signal.aborted) appExit(code)
    }
    const cancelReady = appReady.onReady(() => {
      void (async () => {
        if (controller.signal.aborted) return
        try {
          const result = await runCloudCliCommand(ctx, config, cmdlineArgs.get())
          const formatted = typeof result.output === 'string'
            ? `${result.output}\n`
            : `${JSON.stringify(result.output, null, 2)}\n`
          await writeStdout(formatted)
          exitIfActive(result.exitCode)
        } catch (error) {
          if (error instanceof CloudCliError) {
            await writeStderr(`${JSON.stringify({ ok: false, code: error.code, message: error.message })}\n`)
            exitIfActive(error.exitCode)
            return
          }
          if (error instanceof ResidentAdminClientError) {
            await writeStderr(`${JSON.stringify({ ok: false, code: error.code, statusCode: error.statusCode, message: error.message })}\n`)
            exitIfActive(2)
            return
          }
          const message = error instanceof Error ? error.message : String(error)
          await writeStderr(`${JSON.stringify({ ok: false, code: 'ERR_UNEXPECTED', message })}\n`)
          exitIfActive(1)
        }
      })()
    })
    return () => {
      controller.abort()
      cancelReady()
    }
  })
}

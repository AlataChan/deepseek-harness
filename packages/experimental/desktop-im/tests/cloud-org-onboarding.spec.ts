/**
 * End-to-end Milestone 1, 2, and 4 verification through DesktopIm Host Remotes,
 * real AssistantCatalog + CredentialsLocal, real Linux im-runtime + im-ingress,
 * and the compiled native Rust Tauri `carrier-harness` OS-isolated AdminBroker.
 */

import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import CredentialsLocal from '@deepseek-ai/dsh-credentials-local'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway'
import { AssistantCatalog } from '@deepseek-ai/dsh-experimental-assistant-registry'
import * as runtimePlugin from '@deepseek-ai/dsh-experimental-im-feishu/runtime'
import {
  AdminControlIpcClient,
  grantTenantAdmin,
  initAdminRegister,
  revokeTenantAdmin,
} from '@deepseek-ai/dsh-experimental-im-feishu'
import {
  generateDeviceKeyPair,
  RemoteResidentAdminClient,
  signDeviceProof,
} from '@deepseek-ai/dsh-experimental-im-feishu/desktop'
import { afterEach, describe, expect, it } from 'vitest'
import DesktopIm from '../src/index.ts'
import { cloudDeploymentRevisionClientSchema, cloudPublicationRequestSubmitResultSchema } from '../src/cloud-publish-schema.ts'
import type {
  CloudAdminChallengeBeginResult,
  CloudFirstAdminBeginResult,
  CloudInviteClaimResult,
  CloudInviteInspectResult,
  CloudOrgConnectionSummary,
  CloudPreflightResult,
  CloudPublicationInboxResult,
  CloudPublicationRequestClient,
  CloudPublicationRequestSubmitResult,
  CloudReviewedFileEvidence,
  CloudServerValidationResult,
  WorkspaceReleaseFileListResult,
} from '../src/cloud-publish-schema.ts'

const ROUTE = { provider: 'deepseek-official', model: 'deepseek-chat' }
const REPO_ROOT = resolve(import.meta.dirname, '../../../..')
const CARRIER_HARNESS_BIN = join(REPO_ROOT, 'apps/desktop/src-tauri/target/debug/carrier-harness')

class KeylessAdapter extends LlmAdapter {
  async *stream(): AsyncIterable<StreamChunk> {
    throw new Error('Cloud onboarding and approval tests must not call live models')
  }
}

class SharedReplyAdapter extends LlmAdapter {
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    expect(options.system).toContain('整理巡河记录')
    expect(JSON.stringify(options.messages)).toContain('Always cite site IDs.')
    const text = 'Station IDs are required in the weekly report.'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function generateCert(dir: string) {
  const certPath = join(dir, 'server.crt')
  const keyPath = join(dir, 'server.key')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '1', '-nodes',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ], { stdio: 'pipe' })
  const certPem = await readFile(certPath, 'utf8')
  const sha256 = createHash('sha256').update(new X509Certificate(certPem).raw).digest('hex')
  return { certPath, keyPath, certPem, sha256 }
}

/** Drive the real compiled native Rust `carrier-harness` binary over NDJSON stdio. */
class NativeBrokerHarnessClient {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  private nextId = 1

  constructor(homeDir: string, confirmMode: 'allow' | 'deny' = 'allow') {
    if (!existsSync(CARRIER_HARNESS_BIN)) {
      throw new Error(`Compiled carrier-harness binary missing at ${CARRIER_HARNESS_BIN}`)
    }
    this.child = spawn(CARRIER_HARNESS_BIN, [], {
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: homeDir,
        DSH_DESKTOP_HARNESS_HOME: homeDir,
        DSH_DESKTOP_HARNESS_NODE: process.execPath,
        DSH_HARNESS_CONFIRM_ADMIN: confirmMode,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const rl = createInterface({ input: this.child.stdout })
    rl.on('line', (line) => {
      if (!line.trim()) return
      const msg = JSON.parse(line) as { id?: number; ok?: boolean; result?: unknown; error?: string }
      if (typeof msg.id !== 'number') return
      const waiter = this.pending.get(msg.id)
      if (!waiter) return
      this.pending.delete(msg.id)
      if (msg.ok) waiter.resolve(msg.result)
      else waiter.reject(new Error(msg.error ?? 'Native broker command failed'))
    })
  }

  call<T = unknown>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++
    return new Promise<T>((resolvePromise, rejectPromise) => {
      this.pending.set(id, {
        resolve: value => resolvePromise(value as T),
        reject: rejectPromise,
      })
      this.child.stdin.write(`${JSON.stringify({ id, cmd, args })}\n`)
    })
  }

  async close(): Promise<void> {
    this.child.stdin.end()
    await new Promise<void>((resolvePromise) => {
      this.child.once('exit', () => resolvePromise())
      setTimeout(() => {
        this.child.kill('SIGKILL')
        resolvePromise()
      }, 2000)
    })
  }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

async function bootDesktopHost(root: string, name: string) {
  const base = join(root, name)
  const settingsDir = join(base, 'im')
  const storageDir = join(base, 'storage')
  const credentialsPath = join(base, 'credentials.yaml')
  const sessionsDir = join(base, 'sessions')
  await mkdir(settingsDir, { recursive: true })
  await mkdir(storageDir, { recursive: true })
  await mkdir(sessionsDir, { recursive: true })

  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  ctx.llm.registerAdapter(['deepseek-official'], new KeylessAdapter())
  await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: storageDir })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  const catalog = await AssistantCatalog.open(ctx, { lockPath: join(storageDir, 'assistants.lock') })
  ctx.provide('assistants', {
    listProfiles: (includeArchived = false) => Promise.resolve(catalog.listProfiles(includeArchived)),
    getProfile: (id: string) => Promise.resolve(catalog.getProfile(id as never)),
    listTeams: (includeArchived = false) => Promise.resolve(catalog.listTeams({ includeArchived })),
    getTeam: (id: string) => Promise.resolve(catalog.getTeam(id as never)),
    listSeats: (teamId: string) => Promise.resolve(catalog.listSeats(teamId as never)),
  })
  await ctx.plugin(CredentialsLocal, { path: credentialsPath })
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(TypertGatewayService, {})
  new DesktopIm(ctx, DesktopIm.Config({ settingsDirectory: settingsDir }))

  const invoke = <T>(method: string, args: Record<string, unknown> = {}): Promise<T> =>
    ctx.typertGateway.invoke({ namespace: 'desktopIm', method, args }) as Promise<T>

  return {
    ctx,
    catalog,
    credentialsPath,
    settingsDir,
    invoke,
    dispose: async () => {
      await ctx.fiber.dispose()
      await catalog.close()
    },
  }
}

function registerPilotStubTools(ctx: Context): void {
  for (const name of ['ask_user_question', 'read', 'write', 'edit'] as const) {
    if (ctx.tools.get(name) === undefined) {
      ctx.tools.register(defineTool({
        name,
        description: `Pilot test stub for ${name}`,
        parameters: { file_path: { type: 'string' } },
        output: { schema: { type: 'string' }, render: (_args, val) => [{ type: 'text', text: val }] },
        execute: () => Promise.resolve(`${name.toUpperCase()}_OK`),
      }))
    }
  }
}

describe('Desktop v2 organization onboarding, native Rust broker isolation, file picker, and durable approval inbox', () => {
  it('enrolls first admin and invited member without Feishu, keeps AdminSession out of credentials-local, enforces native broker confirmation and live SSH grant revocation', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-org-onb-')))
    const cert = await generateCert(root)
    const runtimeStateDir = join(root, 'linux-state')
    const runtimeCwd = join(root, 'linux-cwd')
    const tenantSock = join(root, 'tenant.sock')
    const controlSock = join(root, 'admin-ctl.sock')
    const registerPath = join(root, 'admin-register.json')
    await mkdir(runtimeStateDir, { recursive: true, mode: 0o700 })
    await mkdir(runtimeCwd, { recursive: true, mode: 0o700 })
    await chmod(runtimeStateDir, 0o700)
    await chmod(runtimeCwd, 0o700)

    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-ngo-v2',
      organizationName: 'Green River Ecology NGO',
      hostActor: 'it:root',
      firstAdmin: {
        memberId: 'admin-alice',
        displayName: 'Alice Admin',
        sshPrincipal: 'alice-ssh',
        authorizedProjects: ['proj-water'],
      },
    })
    await grantTenantAdmin({
      registerPath,
      tenantId: 'tenant-ngo-v2',
      hostActor: 'it:root',
      memberId: 'admin-carol',
      displayName: 'Carol Backup Admin',
      sshPrincipal: 'carol-ssh',
      authorizedProjects: ['proj-water'],
      reason: 'backup_admin',
    })

    // Boot real Linux im-runtime with TLS 1.3 + host register + AdminControlIpcServer.
    const rtCtx = new Context()
    await mountAgentLoopTestDependencies(rtCtx)
    registerPilotStubTools(rtCtx)
    rtCtx.llm.registerAdapter(['deepseek-official'], new SharedReplyAdapter())
    await rtCtx.plugin(JsonlSessionPersistence, { root: join(root, 'rt-sessions'), compression: 'none' })
    await rtCtx.plugin(AgentLoop, { agents: [] })
    await rtCtx.plugin(Storage)
    await rtCtx.plugin(runtimePlugin, {
      tenantId: 'tenant-ngo-v2',
      operatorIds: ['op-water'],
      stateDirectory: runtimeStateDir,
      cwd: runtimeCwd,
      socketPath: tenantSock,
      resident: true,
      modelSelection: ROUTE,
      adminTls: {
        host: '127.0.0.1',
        port: 0,
        certPath: cert.certPath,
        keyPath: cert.keyPath,
        adminRegisterPath: registerPath,
        adminControlSocketPath: controlSock,
        bootstrapSecret: 'legacy-bootstrap-secret-should-not-admin',
        bootstrapExpiresAt: new Date(Date.now() + 300_000).toISOString(),
        authorizedProjects: ['proj-water'],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-deepseek-ngo'],
      },
    })

    const adminDesktop = await bootDesktopHost(root, 'desktop-admin')
    const memberDesktop = await bootDesktopHost(root, 'desktop-member')
    const brokerAllow = new NativeBrokerHarnessClient(join(root, 'broker-allow'), 'allow')
    const brokerDeny = new NativeBrokerHarnessClient(join(root, 'broker-deny'), 'deny')
    const controlClient = new AdminControlIpcClient(controlSock, 'tenant-ngo-v2')

    cleanups.push(async () => {
      await brokerAllow.close().catch(() => undefined)
      await brokerDeny.close().catch(() => undefined)
      await adminDesktop.dispose().catch(() => undefined)
      await memberDesktop.dispose().catch(() => undefined)
      await rtCtx.fiber.dispose().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    })

    const addr = rtCtx.get('imAdminTlsAddress')!
    const endpointUrl = `https://${addr.host}:${addr.port}`

    // 1. Verify native Rust broker OS-level isolation probe passes on macOS and fails closed when unavailable.
    const iso = await brokerAllow.call<{ isolated: boolean; verifiedPeerPid: number | null }>('admin_broker_isolation_status')
    expect(iso.isolated).toBe(true)
    expect(typeof iso.verifiedPeerPid).toBe('number')

    // 2. Verify legacy bootstrap token in companion CANNOT perform privileged activation on Linux.
    await adminDesktop.invoke('configureResidentAdmin', {
      input: { endpointUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256 },
    })
    await adminDesktop.invoke('enrollResidentAdmin', {
      input: { bootstrapSecret: 'legacy-bootstrap-secret-should-not-admin' },
    })
    await expect(adminDesktop.invoke('activateCloudRelease', {
      input: { revisionId: 'rev-0', expectedActiveRevisionId: 'rev-0', enableIngress: false },
    })).rejects.toThrow(/LEGACY_TOKEN_PRIVILEGES_DISABLED/)

    // 3. First-device admin enrollment WITHOUT Feishu: companion creates device key + signature;
    //    Linux host verifies SSH challenge over local control IPC; compiled Rust native broker exchanges
    //    into Rust RAM and NEVER returns AdminSession token to companion or credentials-local!
    const firstBegin = await adminDesktop.invoke<CloudFirstAdminBeginResult>('beginFirstAdminCloudEnrollment', {
      input: { endpointUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256, memberId: 'admin-alice', deviceLabel: 'Alice MacBook' },
    })
    expect(firstBegin.organizationName).toBe('Green River Ecology NGO')
    await controlClient.verifySshChallenge({
      tenantId: 'tenant-ngo-v2',
      challengeId: firstBegin.challengeId,
      nonce: firstBegin.nonce,
      memberId: 'admin-alice',
      deviceId: firstBegin.deviceId,
      publicKeyFingerprint: firstBegin.publicKeyFingerprint,
      verifiedSshPrincipal: 'alice-ssh',
      sshKeyKind: 'admin_personal',
    })
    const exchanged = await brokerAllow.call<{
      session: { sessionId: string; memberId: string; tenantId: string }
      enrollment: {
        tenantId: string
        organizationName: string
        member: Record<string, unknown>
        device: Record<string, unknown>
        deviceToken: string
        adminSession: Record<string, unknown>
        capabilities: Record<string, unknown>
      }
    }>('admin_broker_exchange_admin_session', {
      endpointUrl,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
      mode: 'first_admin',
      body: {
        enrollmentId: firstBegin.enrollmentId,
        challengeId: firstBegin.challengeId,
        signatureBase64: firstBegin.signatureBase64,
      },
    })
    expect(exchanged.session.memberId).toBe('admin-alice')
    expect(exchanged.enrollment.adminSession.sessionToken).toBeUndefined()
    expect(JSON.stringify(exchanged)).not.toContain('dsh-admsess.')

    const adminOrgStatus = await adminDesktop.invoke<CloudOrgConnectionSummary>('saveEnrolledFirstAdminDevice', {
      input: {
        enrollmentId: firstBegin.enrollmentId,
        tenantId: exchanged.enrollment.tenantId,
        organizationName: exchanged.enrollment.organizationName,
        member: exchanged.enrollment.member,
        device: exchanged.enrollment.device,
        deviceToken: exchanged.enrollment.deviceToken,
        capabilities: exchanged.enrollment.capabilities,
      },
    })
    expect(adminOrgStatus.connected).toBe(true)
    expect(adminOrgStatus.organizationName).toBe('Green River Ecology NGO')
    expect(adminOrgStatus.role).toBe('admin')

    // Assert credentials.yaml NEVER contains an AdminSession token (`dsh-admsess.`).
    const adminCredsText = await readFile(adminDesktop.credentialsPath, 'utf8')
    expect(adminCredsText).toContain('OCTOPUS_IM_CLOUD_ORG_DEVICE_TOKEN')
    expect(adminCredsText).not.toContain('dsh-admsess.')

    // 4. Member enrollment WITHOUT Feishu: admin creates invite via native Rust broker -> member inspects
    //    verified org & user identity BEFORE joining -> claims -> verification code -> admin confirms -> complete!
    const inviteResp = await brokerAllow.call<{ statusCode: number; body: { inviteCode: string } }>('admin_broker_admin_api', {
      tenantId: 'tenant-ngo-v2',
      endpointUrl,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
      path: '/v1/org/invites/create',
      body: {
        intendedMemberId: 'member-bob',
        intendedDisplayName: 'Bob Field Researcher',
        authorizedProjects: ['proj-water'],
      },
    })
    expect(inviteResp.statusCode).toBe(200)
    const inviteCode = inviteResp.body.inviteCode

    // Save a publish draft BEFORE connecting to verify draft persistence across org enrollment!
    const draftSaved = await memberDesktop.invoke<CloudOrgConnectionSummary>('saveCloudPublishDraft', {
      draft: {
        sourceKind: 'employee',
        sourceId: 'emp-draft-placeholder',
        sourceName: '河道巡查助手',
        audienceScope: 'narrow',
        savedAt: new Date().toISOString(),
      },
    })
    expect(draftSaved.draft?.sourceName).toBe('河道巡查助手')

    const inspected = await memberDesktop.invoke<CloudInviteInspectResult>('inspectCloudInvite', {
      input: { endpointUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256, inviteCode },
    })
    expect(inspected.organizationName).toBe('Green River Ecology NGO')
    expect(inspected.intendedMemberId).toBe('member-bob')
    expect(inspected.intendedDisplayName).toBe('Bob Field Researcher')
    expect(inspected.status).toBe('pending')

    const claimed = await memberDesktop.invoke<CloudInviteClaimResult>('claimCloudInvite', {
      input: { endpointUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256, inviteCode, deviceLabel: 'Bob MacBook' },
    })
    expect(claimed.enrollment.verificationCode).toMatch(/^[A-Z0-9-]+$/)

    const confirmResp = await brokerAllow.call<{ statusCode: number }>('admin_broker_admin_api', {
      tenantId: 'tenant-ngo-v2',
      endpointUrl,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
      path: '/v1/org/invites/confirm',
      body: {
        enrollmentId: claimed.enrollment.enrollmentId,
        verificationCode: claimed.enrollment.verificationCode,
      },
    })
    expect(confirmResp.statusCode).toBe(200)

    const memberStatus = await memberDesktop.invoke<CloudOrgConnectionSummary>('completeCloudInvite', {
      enrollmentId: claimed.enrollment.enrollmentId,
    })
    expect(memberStatus.connected).toBe(true)
    expect(memberStatus.role).toBe('member')
    expect(memberStatus.organizationName).toBe('Green River Ecology NGO')
    // Draft saved while disconnected is preserved for one-click resume!
    expect(memberStatus.draft?.sourceName).toBe('河道巡查助手')

    // 5. Workspace file picker safely enumerates selectable files & flags symlinks/binary/oversized files!
    const wsDir = join(root, 'bob-workspace')
    await mkdir(wsDir, { recursive: true })
    await writeFile(join(wsDir, 'guidelines.md'), '# Water Quality SOP\nAlways cite site IDs.\n')
    await writeFile(join(wsDir, 'template.md'), 'Weekly summary template.\n')
    await writeFile(join(wsDir, 'binary.dat'), Buffer.from([0x00, 0x01, 0x02, 0xff]))
    await writeFile(join(root, 'outside.txt'), 'secret outside workspace')
    await symlink(join(root, 'outside.txt'), join(wsDir, 'escape.md'))

    const fileScan = await memberDesktop.invoke<WorkspaceReleaseFileListResult>('listWorkspaceReleaseFiles', {
      workspaceDir: wsDir,
    })
    const byPath = new Map(fileScan.files.map(f => [f.relativePath, f]))
    expect(byPath.get('guidelines.md')?.selectable).toBe(true)
    expect(byPath.get('guidelines.md')?.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(byPath.get('template.md')?.selectable).toBe(true)
    expect(byPath.get('binary.dat')?.selectable).toBe(false)
    expect(byPath.get('binary.dat')?.reason).toBe('binary_file_not_supported')
    expect(byPath.get('escape.md')?.selectable).toBe(false)
    expect(byPath.get('escape.md')?.reason).toBe('symlink_not_allowed')

    // 6. Author a real employee with local-only Cua capability -> member submits with remediation & narrow default!
    const employee = await memberDesktop.catalog.createProfile({
      name: '河道巡查助手',
      responsibility: '整理巡河记录并生成周报',
      instructions: '严格按照 guidelines.md 整理监测记录。',
      defaultModel: ROUTE,
      capabilities: {
        allowedTools: ['read', 'write', 'desktop-operation'],
        allowTerminal: false,
      },
    })

    const toReviewedEvidence = (scan: WorkspaceReleaseFileListResult, paths: readonly string[]): CloudReviewedFileEvidence[] => {
      const scannedByPath = new Map(scan.files.map(f => [f.relativePath, f]))
      return paths.map((relativePath) => {
        const item = scannedByPath.get(relativePath)
        if (!item || !item.selectable || !item.sha256) {
          throw new Error(`Expected selectable scanned file for ${relativePath}`)
        }
        return { relativePath: item.relativePath, bytes: item.bytes, sha256: item.sha256 }
      })
    }
    const reviewedFiles = toReviewedEvidence(fileScan, ['guidelines.md', 'template.md'])

    // Organization-wide without explicit confirmation MUST be rejected!
    await expect(memberDesktop.invoke('submitCloudPublicationRequest', {
      input: {
        sourceKind: 'employee',
        sourceId: employee.id,
        workspaceDir: wsDir,
        selectedRelativePaths: ['guidelines.md', 'template.md'],
        reviewedFiles,
        guidelinesFile: 'guidelines.md',
        projectCode: 'proj-water',
        defaultModelRoute: ROUTE,
        defaultModelCredentialRef: 'cred-deepseek-ngo',
        stripLocalOnlyCapabilities: true,
        audienceScope: 'organization_wide',
        organizationWideConfirmed: false,
      },
    })).rejects.toThrow(/explicit confirmation/i)

    // Submit with narrowest default audience -> succeeds without Feishu and clears saved draft!
    const submitted = await memberDesktop.invoke<CloudPublicationRequestSubmitResult>('submitCloudPublicationRequest', {
      input: {
        sourceKind: 'employee',
        sourceId: employee.id,
        workspaceDir: wsDir,
        selectedRelativePaths: ['guidelines.md', 'template.md'],
        reviewedFiles,
        guidelinesFile: 'guidelines.md',
        projectCode: 'proj-water',
        defaultModelRoute: ROUTE,
        defaultModelCredentialRef: 'cred-deepseek-ngo',
        stripLocalOnlyCapabilities: true,
        audienceScope: 'narrow',
      },
    })
    expect(cloudPublicationRequestSubmitResultSchema.parse(submitted).revision.requestedAt).toBe(submitted.request.createdAt)
    expect(submitted.request.status).toBe('pending')
    expect(submitted.request.audienceScope).toBe('narrow')
    expect(submitted.request.diffSummary.filesAdded).toEqual(expect.arrayContaining(['guidelines.md', 'template.md']))
    expect((await memberDesktop.invoke<CloudOrgConnectionSummary>('getCloudOrgConnectionStatus')).draft).toBeNull()

    // 7. Server-backed inbox visible to admin WITHOUT Feishu, plus exact request-ID lookup!
    const adminInbox = await adminDesktop.invoke<CloudPublicationInboxResult>('listCloudPublicationRequests')
    expect(adminInbox.pendingCount).toBe(1)
    expect(adminInbox.isHostAdmin).toBe(true)
    const lookedUp = await adminDesktop.invoke<CloudPublicationRequestClient>('getCloudPublicationRequest', {
      requestId: submitted.request.requestId,
    })
    expect(lookedUp.candidateRevisionId).toBe(submitted.request.candidateRevisionId)

    // 8. Native Rust broker refuses unconfirmed approval path AND cancelled confirmation AND digest mismatch!
    await expect(brokerAllow.call('admin_broker_admin_api', {
      tenantId: 'tenant-ngo-v2',
      endpointUrl,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
      path: '/v1/org/requests/decide',
      body: {
        requestId: submitted.request.requestId,
        decision: 'approve',
        expectedCandidateRevisionId: submitted.request.candidateRevisionId,
        expectedManifestDigest: submitted.request.manifestDigest,
        expectedAudienceDigest: submitted.request.requestedAudienceDigest,
        expectedAudienceScope: 'narrow',
      },
    })).rejects.toThrow(/ADMIN_CONFIRMATION_REQUIRED/)

    await expect(brokerAllow.call('admin_broker_privileged_request', {
      tenantId: 'tenant-ngo-v2',
      endpointUrl,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
      path: '/v1/org/requests/decide',
      body: {
        requestId: submitted.request.requestId,
        decision: 'approve',
        expectedCandidateRevisionId: submitted.request.candidateRevisionId,
        expectedManifestDigest: submitted.request.manifestDigest,
        expectedAudienceDigest: submitted.request.requestedAudienceDigest,
        expectedAudienceScope: 'narrow',
      },
      confirmation: {
        action: 'approve_publication',
        organizationName: 'Green River Ecology NGO',
        requestId: submitted.request.requestId,
        candidateRevisionId: submitted.request.candidateRevisionId,
        manifestDigest: '0'.repeat(64), // Tampered digest!
        audienceScope: 'narrow',
        audienceSummary: 'Narrow audience',
      },
    })).rejects.toThrow(/CONFIRMATION_BINDING_MISMATCH/)

    // Also test native confirmation DENY with a second broker holding a real AdminSession!
    const denyChallenge = await adminDesktop.invoke<CloudAdminChallengeBeginResult>('beginCloudAdminSessionChallenge')
    await controlClient.verifySshChallenge({
      tenantId: 'tenant-ngo-v2',
      challengeId: denyChallenge.challengeId,
      nonce: denyChallenge.nonce,
      memberId: 'admin-alice',
      deviceId: denyChallenge.deviceId,
      publicKeyFingerprint: denyChallenge.publicKeyFingerprint,
      verifiedSshPrincipal: 'alice-ssh',
      sshKeyKind: 'admin_personal',
    })
    await brokerDeny.call('admin_broker_exchange_admin_session', {
      endpointUrl,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
      mode: 'exchange',
      deviceToken: denyChallenge.deviceToken,
      body: { challengeId: denyChallenge.challengeId, signatureBase64: denyChallenge.signatureBase64 },
    })
    await expect(brokerDeny.call('admin_broker_privileged_request', {
      tenantId: 'tenant-ngo-v2',
      endpointUrl,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
      path: '/v1/org/requests/decide',
      body: {
        requestId: submitted.request.requestId,
        decision: 'approve',
        expectedCandidateRevisionId: submitted.request.candidateRevisionId,
        expectedManifestDigest: submitted.request.manifestDigest,
        expectedAudienceDigest: submitted.request.requestedAudienceDigest,
        expectedAudienceScope: 'narrow',
      },
      confirmation: {
        action: 'approve_publication',
        organizationName: 'Green River Ecology NGO',
        requestId: submitted.request.requestId,
        candidateRevisionId: submitted.request.candidateRevisionId,
        manifestDigest: submitted.request.manifestDigest,
        audienceScope: 'narrow',
        audienceSummary: 'Narrow audience',
      },
    })).rejects.toThrow(/ADMIN_CONFIRMATION_CANCELLED/)

    // Request is STILL pending after cancel!
    expect((await adminDesktop.invoke<CloudPublicationRequestClient>('getCloudPublicationRequest', {
      requestId: submitted.request.requestId,
    })).status).toBe('pending')

    // 9. Confirmed approval + activation through native Rust broker succeeds!
    const approved = await brokerAllow.call<{ statusCode: number; body: { request: CloudPublicationRequestClient } }>('admin_broker_privileged_request', {
      tenantId: 'tenant-ngo-v2',
      endpointUrl,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
      path: '/v1/org/requests/decide',
      body: {
        requestId: submitted.request.requestId,
        decision: 'approve',
        expectedCandidateRevisionId: submitted.request.candidateRevisionId,
        expectedManifestDigest: submitted.request.manifestDigest,
        expectedAudienceDigest: submitted.request.requestedAudienceDigest,
        expectedAudienceScope: 'narrow',
        autoActivate: true,
        enableIngress: false,
      },
      confirmation: {
        action: 'approve_publication',
        organizationName: 'Green River Ecology NGO',
        requestId: submitted.request.requestId,
        candidateRevisionId: submitted.request.candidateRevisionId,
        manifestDigest: submitted.request.manifestDigest,
        audienceScope: 'narrow',
        audienceSummary: 'Narrow audience (2 files)',
      },
    })
    expect(approved.statusCode).toBe(200)
    expect(approved.body.request.status).toBe('activated')
    expect(approved.body.request.activation?.activeRevisionId).toBe(submitted.request.candidateRevisionId)

    const activatedRevision = rtCtx.get('imCloudDeployment')!.getRevision(submitted.request.candidateRevisionId)
    expect(cloudDeploymentRevisionClientSchema.parse(activatedRevision).approvedAt).toEqual(expect.any(String))

    const nativeReceipt = {
      source: 'native_ssh_bootstrap', endpointUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256,
      tenantId: firstBegin.tenantId, memberId: firstBegin.memberId, deviceId: firstBegin.deviceId,
      publicKeyFingerprint: firstBegin.publicKeyFingerprint, deviceToken: exchanged.enrollment.deviceToken,
    }
    await expect(adminDesktop.invoke('saveEnrolledFirstAdminDevice', {
      input: { ...nativeReceipt, memberId: 'unrelated-user' },
    })).rejects.toThrow('Server did not confirm')
    const nativeStatus = await adminDesktop.invoke<CloudOrgConnectionSummary>('saveEnrolledFirstAdminDevice', { input: nativeReceipt })
    expect(nativeStatus).toMatchObject({ connected: true, nativeAdminDevice: true, memberId: firstBegin.memberId, role: 'admin', deviceId: firstBegin.deviceId })
    expect(await readFile(adminDesktop.credentialsPath, 'utf8')).not.toContain('PRIVATE KEY')
    await expect(adminDesktop.invoke('beginCloudAdminSessionChallenge')).rejects.toThrow('native administrator connection')

    const nativeAdmin = { tenantId: firstBegin.tenantId, endpointUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256 }
    const policyRequest = {
      ...nativeAdmin, path: '/v1/org/employees/policy', body: { enabled: true },
      confirmation: { action: 'enable_direct_publish', organizationName: 'Green River Ecology NGO', audienceSummary: 'Organization members' },
    }
    expect(await memberDesktop.invoke('listSharedEmployees')).toEqual({ directPublishEnabled: false, employees: [] })
    await expect(brokerAllow.call('admin_broker_admin_api', policyRequest)).rejects.toThrow(/ADMIN_CONFIRMATION_REQUIRED/)
    expect(await brokerAllow.call('admin_broker_privileged_request', policyRequest)).toMatchObject({ statusCode: 200, body: { directPublishEnabled: true } })
    const sharedInput = {
      sourceKind: 'employee', sourceId: employee.id, workspaceDir: wsDir,
      selectedRelativePaths: ['guidelines.md', 'template.md'], reviewedFiles, guidelinesFile: 'guidelines.md',
      projectCode: 'proj-water', defaultModelRoute: ROUTE, defaultModelCredentialRef: 'cred-deepseek-ngo',
      stripLocalOnlyCapabilities: true, audienceScope: 'organization_wide', organizationWideConfirmed: true,
      expectedManifestDigest: submitted.request.manifestDigest,
    }
    const published = await memberDesktop.invoke<{ employee: { employeeId: string; revisionId: string } }>(
      'publishSharedEmployee', { input: sharedInput })
    expect(await adminDesktop.invoke('listSharedEmployees')).toMatchObject({ employees: [published.employee] })
    const employeeId = published.employee.employeeId
    const turn = { employeeId, requestId: randomUUID(), text: 'What must the report cite?' }
    const chat = await adminDesktop.invoke<{ conversationId: string; messages: { role: string; text: string }[] }>(
      'sendSharedEmployeeMessage', { input: turn })
    expect(chat.messages).toEqual([{ role: 'user', text: turn.text }, { role: 'assistant', text: 'Station IDs are required in the weekly report.' }])
    expect(await adminDesktop.invoke('sendSharedEmployeeMessage', { input: turn })).toEqual(chat)
    expect(await memberDesktop.invoke('listSharedEmployeeChats', { employeeId })).toEqual({ conversations: [] })
    await expect(memberDesktop.invoke('readSharedEmployeeChat', { input: { employeeId, conversationId: chat.conversationId } })).rejects.toThrow()
    expect(await adminDesktop.invoke('readSharedEmployeeChat', { input: { employeeId, conversationId: chat.conversationId } })).toEqual(chat)

    // 10. Live host SSH grant revocation immediately fences the active AdminSession inside the Rust broker!
    await revokeTenantAdmin({
      registerPath,
      tenantId: 'tenant-ngo-v2',
      memberId: 'admin-alice',
      reason: 'left_organization',
      hostActor: 'it:root',
      controlSocketPath: controlSock,
    })
    const postRevoke = await brokerAllow.call<{ statusCode: number; body: { code: string } }>('admin_broker_admin_api', {
      tenantId: 'tenant-ngo-v2',
      endpointUrl,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
      path: '/v1/admin/deployments/inspect',
      body: {},
    })
    expect(postRevoke.statusCode).toBe(403)
    expect(['ADMIN_SESSION_REVOKED', 'ADMIN_GRANT_REVOKED']).toContain(postRevoke.body.code)
    // Broker auto-evicted the revoked in-memory AdminSession!
    expect(await brokerAllow.call('admin_broker_session_status', { tenantId: 'tenant-ngo-v2' })).toBeNull()

    // 11. Member revokes own device cleanly!
    const afterSelfRevoke = await memberDesktop.invoke<CloudOrgConnectionSummary>('revokeOwnCloudDevice', {
      reason: 'laptop_retired',
    })
    expect(afterSelfRevoke.connected).toBe(false)
  }, 45_000)

  it('guards v2 submission and review actions against post-preview file changes with zero outbound bytes and succeeds on exact reviewed payload', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-org-review-guard-')))
    const cert = await generateCert(root)
    const keyPem = await readFile(cert.keyPath, 'utf8')
    const runtimeStateDir = join(root, 'linux-state')
    const runtimeCwd = join(root, 'linux-cwd')
    const tenantSock = join(root, 'tenant.sock')
    const controlSock = join(root, 'admin-ctl.sock')
    const registerPath = join(root, 'admin-register.json')
    await mkdir(runtimeStateDir, { recursive: true, mode: 0o700 })
    await mkdir(runtimeCwd, { recursive: true, mode: 0o700 })
    await chmod(runtimeStateDir, 0o700)
    await chmod(runtimeCwd, 0o700)

    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-ngo-guard',
      organizationName: 'Clean Water Watch',
      hostActor: 'it:root',
      firstAdmin: {
        memberId: 'admin-alice',
        displayName: 'Alice Admin',
        sshPrincipal: 'alice-ssh',
        authorizedProjects: ['proj-water'],
      },
    })

    const rtCtx = new Context()
    await mountAgentLoopTestDependencies(rtCtx)
    registerPilotStubTools(rtCtx)
    rtCtx.llm.registerAdapter(['deepseek-official'], new KeylessAdapter())
    await rtCtx.plugin(JsonlSessionPersistence, { root: join(root, 'rt-sessions'), compression: 'none' })
    await rtCtx.plugin(AgentLoop, { agents: [] })
    await rtCtx.plugin(Storage)
    await rtCtx.plugin(runtimePlugin, {
      tenantId: 'tenant-ngo-guard',
      operatorIds: ['op-water'],
      stateDirectory: runtimeStateDir,
      cwd: runtimeCwd,
      socketPath: tenantSock,
      resident: true,
      modelSelection: ROUTE,
      adminTls: {
        host: '127.0.0.1',
        port: 0,
        certPath: cert.certPath,
        keyPath: cert.keyPath,
        adminRegisterPath: registerPath,
        adminControlSocketPath: controlSock,
        bootstrapSecret: 'guard-bootstrap-secret-for-legacy-stage-test',
        bootstrapExpiresAt: new Date(Date.now() + 300_000).toISOString(),
        authorizedProjects: ['proj-water'],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-deepseek-ngo'],
      },
    })

    const upstreamAddr = rtCtx.get('imAdminTlsAddress')!
    let v1Server = false
    const observedRequests: Array<{ readonly method: string; readonly url: string; readonly bytes: number; readonly body: string }> = []
    const proxyServer = createHttpsServer(
      { key: keyPem, cert: cert.certPem, minVersion: 'TLSv1.3' },
      (req, res) => {
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => { chunks.push(chunk) })
        req.on('end', () => {
          const rawBody = Buffer.concat(chunks)
          observedRequests.push({
            method: req.method ?? 'GET',
            url: req.url ?? '/',
            bytes: rawBody.byteLength,
            body: rawBody.toString('utf8'),
          })
          if (v1Server && req.url === '/v1/admin/capabilities') {
            res.setHeader('content-type', 'application/json')
            res.end(JSON.stringify({
              capabilities: { ...rtCtx.get('imCloudDeployment')!.capabilities(), manifestVersions: [1] },
              organizationName: 'Guard Org',
            }))
            return
          }
          const upstreamReq = httpsRequest(
            {
              host: upstreamAddr.host,
              port: upstreamAddr.port,
              path: req.url,
              method: req.method,
              headers: req.headers,
              ca: cert.certPem,
              minVersion: 'TLSv1.3',
            },
            (upstreamRes) => {
              res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
              upstreamRes.pipe(res)
            },
          )
          upstreamReq.on('error', (error) => {
            res.statusCode = 502
            res.end(error.message)
          })
          upstreamReq.end(rawBody)
        })
      },
    )
    await new Promise<void>((resolveListen) => { proxyServer.listen(0, '127.0.0.1', resolveListen) })
    const proxyPort = (proxyServer.address() as AddressInfo).port
    const proxyEndpointUrl = `https://127.0.0.1:${proxyPort}`

    const memberDesktop = await bootDesktopHost(root, 'desktop-member')
    const legacyDesktop = await bootDesktopHost(root, 'desktop-legacy')
    const controlClient = new AdminControlIpcClient(controlSock, 'tenant-ngo-guard')

    cleanups.push(async () => {
      await new Promise<void>((resolveClose) => { proxyServer.close(() => { resolveClose() }) })
      await memberDesktop.dispose().catch(() => undefined)
      await legacyDesktop.dispose().catch(() => undefined)
      await rtCtx.fiber.dispose().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    })

    // Enroll first admin directly against real im-runtime and issue a member invitation for Bob.
    const adminClient = new RemoteResidentAdminClient({
      endpointUrl: `https://${upstreamAddr.host}:${upstreamAddr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const adminKeys = generateDeviceKeyPair()
    const adminBegun = await adminClient.beginFirstAdminEnrollment({
      memberId: 'admin-alice',
      deviceLabel: 'Alice Admin',
      publicKeyPem: adminKeys.publicKeyPem,
    })
    await controlClient.verifySshChallenge({
      tenantId: 'tenant-ngo-guard',
      challengeId: adminBegun.challengeId,
      nonce: adminBegun.nonce,
      memberId: 'admin-alice',
      deviceId: adminBegun.deviceId,
      publicKeyFingerprint: adminBegun.publicKeyFingerprint,
      verifiedSshPrincipal: 'alice-ssh',
      sshKeyKind: 'admin_personal',
    })
    const adminDone = await adminClient.completeFirstAdminEnrollment({
      enrollmentId: adminBegun.enrollmentId,
      challengeId: adminBegun.challengeId,
      signatureBase64: signDeviceProof(adminKeys.privateKeyPem, adminBegun.proofChallenge),
    })
    const invite = await adminClient.createInvitation(adminDone.adminSession.sessionToken, {
      intendedMemberId: 'member-bob',
      intendedDisplayName: 'Bob Researcher',
      authorizedProjects: ['proj-water'],
    })

    // Enroll the real DesktopIm Host as member-bob through the recording TLS proxy.
    const claimed = await memberDesktop.invoke<CloudInviteClaimResult>('claimCloudInvite', {
      input: {
        endpointUrl: proxyEndpointUrl,
        caCertPem: cert.certPem,
        serverCertSha256: cert.sha256,
        inviteCode: invite.inviteCode,
        deviceLabel: 'Bob Laptop',
      },
    })
    await adminClient.confirmMemberEnrollment(adminDone.adminSession.sessionToken, {
      enrollmentId: claimed.enrollment.enrollmentId,
      verificationCode: claimed.enrollment.verificationCode,
    })
    const connected = await memberDesktop.invoke<CloudOrgConnectionSummary>('completeCloudInvite', {
      enrollmentId: claimed.enrollment.enrollmentId,
    })
    expect(connected.connected).toBe(true)

    // Also enroll a legacy-token DesktopIm Host on the recording proxy to verify stageCloudRelease guard.
    await legacyDesktop.invoke('configureResidentAdmin', {
      input: { endpointUrl: proxyEndpointUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256 },
    })
    await legacyDesktop.invoke('enrollResidentAdmin', {
      input: { bootstrapSecret: 'guard-bootstrap-secret-for-legacy-stage-test' },
    })

    const employee = await memberDesktop.catalog.createProfile({
      name: '水质核查助手',
      responsibility: '按规范核查监测记录',
      instructions: '严格依据 guidelines.md 与 template.md 核查。',
      defaultModel: ROUTE,
      capabilities: { allowedTools: ['read', 'write'], allowTerminal: false },
    })
    const legacyEmployee = await legacyDesktop.catalog.createProfile({
      name: '遗留暂存核查助手',
      responsibility: '验证暂存路径守卫',
      instructions: '只读核查。',
      defaultModel: ROUTE,
      capabilities: { allowedTools: ['read'], allowTerminal: false },
    })

    const wsDir = join(root, 'bob-workspace')
    await mkdir(wsDir, { recursive: true })
    const initialGuidelines = '# Water Quality SOP\nAlways cite site IDs.\n'
    const initialTemplate = 'Weekly summary template.\n'
    await writeFile(join(wsDir, 'guidelines.md'), initialGuidelines)
    await writeFile(join(wsDir, 'template.md'), initialTemplate)
    await writeFile(join(root, 'outside-secret.txt'), 'OUTSIDE_SYMLINK_SECRET\n')

    const previewScan = await memberDesktop.invoke<WorkspaceReleaseFileListResult>('listWorkspaceReleaseFiles', {
      workspaceDir: wsDir,
    })
    const previewByPath = new Map(previewScan.files.map(f => [f.relativePath, f]))
    const guidelinesEntry = previewByPath.get('guidelines.md')
    const templateEntry = previewByPath.get('template.md')
    expect(guidelinesEntry?.selectable).toBe(true)
    expect(templateEntry?.selectable).toBe(true)
    const guidelinesEvidence: CloudReviewedFileEvidence = {
      relativePath: 'guidelines.md',
      bytes: guidelinesEntry!.bytes,
      sha256: guidelinesEntry!.sha256!,
    }
    const templateEvidence: CloudReviewedFileEvidence = {
      relativePath: 'template.md',
      bytes: templateEntry!.bytes,
      sha256: templateEntry!.sha256!,
    }
    const reviewedBoth = [guidelinesEvidence, templateEvidence]

    const baseInput = {
      sourceKind: 'employee' as const,
      sourceId: employee.id,
      workspaceDir: previewScan.workspaceDir,
      selectedRelativePaths: ['guidelines.md', 'template.md'],
      guidelinesFile: 'guidelines.md',
      projectCode: 'proj-water',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-ngo',
      stripLocalOnlyCapabilities: true,
    }

    // Clear enrollment traffic so every subsequent assertion proves ZERO bytes leave for the server.
    observedRequests.length = 0

    // 1. Missing reviewedFiles field altogether -> rejected before any network call.
    await expect(memberDesktop.invoke('submitCloudPublicationRequest', {
      input: { ...baseInput, audienceScope: 'narrow' },
    })).rejects.toThrow(/reviewedFiles/i)
    expect(observedRequests).toHaveLength(0)

    // 2. Empty evidence for selected files is rejected before any network call.
    await expect(memberDesktop.invoke('submitCloudPublicationRequest', {
      input: { ...baseInput, reviewedFiles: [], audienceScope: 'narrow' },
    })).rejects.toThrow(/missing reviewed file evidence/i)
    expect(observedRequests).toHaveLength(0)

    // 3. Missing evidence for one selected file -> rejected before any network call.
    await expect(memberDesktop.invoke('submitCloudPublicationRequest', {
      input: { ...baseInput, reviewedFiles: [guidelinesEvidence], audienceScope: 'narrow' },
    })).rejects.toThrow(/missing reviewed file evidence/i)
    expect(observedRequests).toHaveLength(0)

    // 4. Extra evidence for an unselected file -> rejected before any network call.
    await expect(memberDesktop.invoke('submitCloudPublicationRequest', {
      input: {
        ...baseInput,
        selectedRelativePaths: ['guidelines.md'],
        reviewedFiles: reviewedBoth,
        audienceScope: 'narrow',
      },
    })).rejects.toThrow(/extra reviewed file evidence/i)
    expect(observedRequests).toHaveLength(0)

    // 5. Duplicate evidence entry -> rejected before any network call.
    await expect(memberDesktop.invoke('submitCloudPublicationRequest', {
      input: {
        ...baseInput,
        selectedRelativePaths: ['guidelines.md'],
        reviewedFiles: [guidelinesEvidence, guidelinesEvidence],
        audienceScope: 'narrow',
      },
    })).rejects.toThrow(/duplicate reviewed file evidence/i)
    expect(observedRequests).toHaveLength(0)

    // 6. Tampered byte length or SHA-256 in evidence -> rejected before any network call.
    await expect(memberDesktop.invoke('submitCloudPublicationRequest', {
      input: {
        ...baseInput,
        reviewedFiles: [{ ...guidelinesEvidence, bytes: guidelinesEvidence.bytes + 1 }, templateEvidence],
        audienceScope: 'narrow',
      },
    })).rejects.toThrow(/changed since preview/i)
    expect(observedRequests).toHaveLength(0)

    await expect(memberDesktop.invoke('submitCloudPublicationRequest', {
      input: {
        ...baseInput,
        reviewedFiles: [{ ...guidelinesEvidence, sha256: '0'.repeat(64) }, templateEvidence],
        audienceScope: 'narrow',
      },
    })).rejects.toThrow(/changed since preview/i)
    expect(observedRequests).toHaveLength(0)

    // 7. File mutates on disk AFTER preview (new content & length) -> zero bytes leave for server across submit & review actions!
    const secretSentinel = 'DO_NOT_UPLOAD_POST_PREVIEW_SECRET_9999'
    await writeFile(join(wsDir, 'guidelines.md'), `# MUTATED AFTER PREVIEW\n${secretSentinel}\n`)

    await expect(memberDesktop.invoke('submitCloudPublicationRequest', {
      input: { ...baseInput, reviewedFiles: reviewedBoth, audienceScope: 'narrow' },
    })).rejects.toThrow(/changed since preview/i)
    expect(observedRequests).toHaveLength(0)

    await expect(memberDesktop.invoke('validateCloudReleaseOnServer', {
      input: { ...baseInput, reviewedFiles: reviewedBoth },
    })).rejects.toThrow(/changed since preview/i)
    expect(observedRequests).toHaveLength(0)

    await expect(memberDesktop.invoke('preflightCloudRelease', {
      input: { ...baseInput, reviewedFiles: reviewedBoth },
    })).rejects.toThrow(/changed since preview/i)
    expect(observedRequests).toHaveLength(0)

    await expect(legacyDesktop.invoke('stageCloudRelease', {
      input: { ...baseInput, sourceId: legacyEmployee.id, reviewedFiles: reviewedBoth },
    })).rejects.toThrow(/changed since preview/i)
    expect(observedRequests).toHaveLength(0)

    // 8. File mutates on disk AFTER preview with IDENTICAL byte length (only 1 byte changed -> SHA-256 differs) -> zero bytes leave!
    await writeFile(join(wsDir, 'guidelines.md'), initialGuidelines)
    const sameLengthMutatedTemplate = 'Weekly summary templatX.\n'
    expect(Buffer.byteLength(sameLengthMutatedTemplate)).toBe(Buffer.byteLength(initialTemplate))
    await writeFile(join(wsDir, 'template.md'), sameLengthMutatedTemplate)

    await expect(memberDesktop.invoke('submitCloudPublicationRequest', {
      input: { ...baseInput, reviewedFiles: reviewedBoth, audienceScope: 'narrow' },
    })).rejects.toThrow(/changed since preview/i)
    expect(observedRequests).toHaveLength(0)

    // 9. File replaced by symlink AFTER preview -> missing from derived payload -> zero bytes leave!
    await unlink(join(wsDir, 'template.md'))
    await symlink(join(root, 'outside-secret.txt'), join(wsDir, 'template.md'))

    await expect(memberDesktop.invoke('submitCloudPublicationRequest', {
      input: { ...baseInput, reviewedFiles: reviewedBoth, audienceScope: 'narrow' },
    })).rejects.toThrow(/missing or unreadable/i)
    expect(observedRequests).toHaveLength(0)

    // 10. Happy path: restore files, run fresh preview scan, verify preflight, Linux validation, and upload exact bytes.
    await unlink(join(wsDir, 'template.md'))
    const finalGuidelines = '# Water Quality SOP v2\nAlways cite site IDs and sample dates.\n'
    const finalTemplate = 'Weekly summary template v2.\n'
    await writeFile(join(wsDir, 'guidelines.md'), finalGuidelines)
    await writeFile(join(wsDir, 'template.md'), finalTemplate)

    const freshScan = await memberDesktop.invoke<WorkspaceReleaseFileListResult>('listWorkspaceReleaseFiles', {
      workspaceDir: wsDir,
    })
    const freshByPath = new Map(freshScan.files.map(f => [f.relativePath, f]))
    const freshReviewed: CloudReviewedFileEvidence[] = ['guidelines.md', 'template.md'].map((relativePath) => {
      const entry = freshByPath.get(relativePath)
      if (!entry || !entry.selectable || !entry.sha256) throw new Error(`Missing fresh scan entry for ${relativePath}`)
      return { relativePath: entry.relativePath, bytes: entry.bytes, sha256: entry.sha256 }
    })

    const preflightRes = await memberDesktop.invoke<CloudPreflightResult>('preflightCloudRelease', {
      input: { ...baseInput, workspaceDir: freshScan.workspaceDir, reviewedFiles: freshReviewed },
    })
    expect(preflightRes.validation.ok).toBe(true)
    expect(observedRequests).toHaveLength(0)

    const validatedRes = await memberDesktop.invoke<CloudServerValidationResult>('validateCloudReleaseOnServer', {
      input: { ...baseInput, workspaceDir: freshScan.workspaceDir, reviewedFiles: freshReviewed },
    })
    expect(validatedRes.linuxValidation.ok).toBe(true)
    expect(observedRequests).toHaveLength(1)
    expect(observedRequests[0]?.url).toBe('/v1/org/validate')

    const submitted = await memberDesktop.invoke<CloudPublicationRequestSubmitResult>('submitCloudPublicationRequest', {
      input: {
        ...baseInput,
        workspaceDir: freshScan.workspaceDir,
        reviewedFiles: freshReviewed,
        audienceScope: 'narrow',
      },
    })
    expect(submitted.request.status).toBe('pending')
    expect(submitted.request.fileDigests).toEqual({
      'guidelines.md': freshReviewed[0]!.sha256,
      'template.md': freshReviewed[1]!.sha256,
    })

    // Confirm zero mutated bytes ever touched the wire and the exact reviewed bytes were uploaded.
    expect(observedRequests).toHaveLength(2)
    for (const req of observedRequests) {
      expect(req.body).not.toContain(secretSentinel)
      expect(req.body).not.toContain('templatX')
      expect(req.body).not.toContain('OUTSIDE_SYMLINK_SECRET')
    }
    const submitReq = observedRequests[1]!
    expect(submitReq.url).toBe('/v1/org/requests/submit')
    const parsedUpload = JSON.parse(submitReq.body) as {
      files: Array<{ relativePath: string; contentBase64: string }>
    }
    const uploadedByPath = new Map(parsedUpload.files.map(f => [f.relativePath, Buffer.from(f.contentBase64, 'base64')]))
    expect(Array.from(uploadedByPath.keys()).sort()).toEqual(['guidelines.md', 'template.md'])
    expect(uploadedByPath.get('guidelines.md')?.toString('utf8')).toBe(finalGuidelines)
    expect(uploadedByPath.get('template.md')?.toString('utf8')).toBe(finalTemplate)

    const promptOnly = { ...baseInput, workspaceDir: '', selectedRelativePaths: [], reviewedFiles: [], guidelinesFile: '' }
    const preview = await memberDesktop.invoke<CloudPreflightResult>('preflightCloudRelease', { input: promptOnly })
    expect(preview.validation.ok).toBe(true)
    expect(preview.manifest.files).toEqual([])
    await expect(memberDesktop.invoke('submitCloudPublicationRequest', {
      input: { ...promptOnly, expectedManifestDigest: 'f'.repeat(64) },
    })).rejects.toThrow(/release changed/i)
    expect(observedRequests).toHaveLength(2)
    await memberDesktop.invoke('submitCloudPublicationRequest', {
      input: { ...promptOnly, expectedManifestDigest: preview.validation.manifestDigest },
    })
    expect(JSON.parse(observedRequests[2]!.body)).toMatchObject({
      files: [], manifest: { manifestVersion: 2, guidelinesFile: '', files: [] },
    })

    v1Server = true
    await memberDesktop.invoke('probeResidentAdmin', {})
    const legacyPreview = await memberDesktop.invoke<CloudPreflightResult>('preflightCloudRelease', { input: promptOnly })
    expect(legacyPreview.validation.ok).toBe(true)
    await memberDesktop.invoke('submitCloudPublicationRequest', {
      input: { ...promptOnly, expectedManifestDigest: legacyPreview.validation.manifestDigest },
    })
    const legacyUpload = JSON.parse(observedRequests.at(-1)!.body) as {
      manifest: { manifestVersion: number; guidelinesFile: string; files: { relativePath: string; groupReadable: boolean }[] }
      files: { relativePath: string; contentBase64: string }[]
    }
    expect(legacyUpload.manifest.manifestVersion).toBe(1)
    const path = legacyUpload.manifest.guidelinesFile
    expect(legacyUpload.manifest.files).toEqual([expect.objectContaining({ relativePath: path, groupReadable: false })])
    expect(legacyUpload.files.map(file => file.relativePath)).toEqual([path])
    const instructionDocument = Buffer.from(legacyUpload.files[0]!.contentBase64, 'base64').toString('utf8')
    expect(instructionDocument).toContain(employee.instructions)
    expect(instructionDocument).not.toContain(finalGuidelines)
    expect(instructionDocument).not.toContain(finalTemplate)

    const retried = await memberDesktop.invoke('submitCloudPublicationRequest', {
      input: { ...promptOnly, reusePending: true, expectedManifestDigest: legacyPreview.validation.manifestDigest },
    })
    const receipt = cloudPublicationRequestSubmitResultSchema.parse(retried)
    expect(receipt.idempotentReplay).toBe(true)
    expect(receipt.revision.requestedAt).toEqual(expect.any(String))
    const wider = await memberDesktop.invoke('submitCloudPublicationRequest', {
      input: { ...promptOnly, reusePending: true, audienceScope: 'project_members' },
    })
    expect(cloudPublicationRequestSubmitResultSchema.parse(wider).request.requestId).not.toBe(receipt.request.requestId)
  }, 45_000)
})

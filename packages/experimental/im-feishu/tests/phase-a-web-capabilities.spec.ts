/**
 * Comprehensive Phase A tests for Octopus cloud employee public web capabilities:
 * - Non-network readiness inspection & honest runtime inventory (tools + standing teams)
 * - Manifest v3 negotiation, legacy v1/v2 preservation, old-server/old-Desktop compatibility
 * - Direct-publish & standing-team rejection of optional grants
 * - Scoped Feishu explicit commands, host-derived task permits, provider-call spies, SSRF/bounds
 * - Desktop immediate disable, monotonic authorization precedence, concurrency & restart
 * - Live `audienceScope` enforcement without static `TaskAuthority` & same-person two-group isolation
 * - Redacted `web_dispatch_audit` & delivery/receipt correlation
 * - Execution model route/credential ref check & `reasoningEffort` forwarding
 * - Enrolled-device CLI (`dsh --profile octopus-cloud-cli`) & role separation
 * - Disposable v4 -> v5 upgrade, fail-closed binary rollback, and explicit operator recovery
 */

import { createHash, randomUUID } from 'node:crypto'
import { execFile as execFileCb } from 'node:child_process'
import { createServer as createHttpServer } from 'node:http'
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { Context } from '@deepseek-ai/cordis'
import { AgentLoop } from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  LlmAdapter,
  ReasoningEffortId,
  ToolCallId,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { Storage } from '@deepseek-ai/dsh-storage'
import { DomainFacility, defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { WebError, WebRuntime, type WebFetchProvider, type WebSearchProvider } from '@deepseek-ai/dsh-web'
import * as toolWeb from '@deepseek-ai/dsh-tool-web'
import { HttpFetchProvider } from '@deepseek-ai/dsh-web-fetch-http'
import { DeepSeekSearchApiProvider } from '@deepseek-ai/dsh-web-deepseek-api'
import { z } from 'zod'
import {
  CLOUD_DEPLOYMENT_DOMAIN_NAME,
  CLOUD_DEPLOYMENT_SCHEMA_VERSION,
  CLOUD_RELEASE_MANIFEST_V3,
  CLOUD_RELEASE_MANIFEST_VERSION,
  CloudDeploymentStore,
  IngressDeploymentRouteStore,
  IngressRouteIpcServer,
  RemoteResidentAdminClient,
  ResidentAdminTlsServer,
  TenantIpcClient,
  cloudDeploymentDomainSpec,
  cloudReleaseManifestSchema,
  createLinuxCapabilityInventory,
  createVerifiedStoreBackup,
  deriveCloudReleaseFromLocalAuthoring,
  encodeIngressDeliveryKey,
  ensureCloudDeploymentStoreUpgraded,
  generateDeviceKeyPair,
  ingressDeploymentRouteDomainSpec,
  initAdminRegister,
  inspectResidentWebReadiness,
  parseFeishuPublicWebCommand,
  personKey,
  recoverStoreForBinaryRollback,
  resolveEffectiveSeatCapabilities,
  signDeviceProof,
  upgradeStoreWithVerifiedBackup,
  validateCloudReleaseManifest,
  type CloudWebReadinessSnapshot,
  type VerifiedPerson,
} from '../src/index.ts'
import type { TenantRuntimeService } from '../src/runtime-service.ts'
import * as runtimePlugin from '../src/runtime-plugin.ts'
import { runCloudCliCommand, cloudCliPluginConfigSchema } from '../src/cloud-cli-plugin.ts'
import { SharedEmployeeChat, sharedChatDomain, sharedChatLimitsSchema } from '../src/shared-employee-chat.ts'

const execFile = promisify(execFileCb)

const ROUTE = { provider: 'deepseek-official', model: 'deepseek-flash' } as const
const ROUTE_WITH_REASONING = { provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high' } as const

const ALICE: VerifiedPerson = {
  provider: 'feishu',
  appId: 'cli_phase_a',
  tenantId: 'org_phase_a',
  family: 'open_id',
  value: 'ou_alice',
}

const BOB: VerifiedPerson = {
  provider: 'feishu',
  appId: 'cli_phase_a',
  tenantId: 'org_phase_a',
  family: 'open_id',
  value: 'ou_bob',
}

const OUTSIDER: VerifiedPerson = {
  provider: 'feishu',
  appId: 'cli_phase_a',
  tenantId: 'org_phase_a',
  family: 'open_id',
  value: 'ou_outsider',
}

const EMPLOYEE_PROFILE = {
  id: 'emp-web-researcher',
  name: 'Public Web Researcher',
  responsibility: 'Answer public-web queries under explicit Feishu command rules.',
  description: 'Single cloud employee for Phase A web capability verification',
  revision: 1,
  instructions: 'Answer clearly and follow public web command rules.',
}

const STANDING_TEAM_PROFILE = {
  id: 'team-doc-1',
  name: 'Document Squad',
  description: 'Standing team',
  revision: 1,
  rosterTemplate: 'document',
}

const READY_WEB_READINESS: CloudWebReadinessSnapshot = {
  search: {
    capability: 'search',
    toolRegistered: true,
    ready: true,
    providerId: 'deepseek-search-api',
    configuredProviderId: 'deepseek-search-api',
    registered: true,
    configured: true,
    credentialRequired: true,
    credentialPresent: true,
    credentialRef: 'DEEPSEEK_WEB_SEARCH_API_KEY',
    code: null,
    reason: null,
    lastProbe: {
      ok: true,
      checkedAt: '2026-12-13T00:00:00Z',
      providerId: 'deepseek-search-api',
      code: 'OK',
    },
  },
  fetch: {
    capability: 'fetch',
    toolRegistered: true,
    ready: true,
    providerId: 'http',
    configuredProviderId: 'http',
    registered: true,
    configured: true,
    credentialRequired: false,
    credentialPresent: true,
    credentialRef: null,
    code: null,
    reason: null,
    lastProbe: null,
  },
  groupWebGrantsSupported: true,
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    await fn?.().catch(() => undefined)
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function generateSelfSignedCert(dir: string): Promise<{
  readonly certPath: string
  readonly keyPath: string
  readonly certPem: string
  readonly sha256: string
}> {
  const certPath = join(dir, 'server.crt')
  const keyPath = join(dir, 'server.key')
  await execFile('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
    '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
    '-keyout', keyPath, '-out', certPath,
  ])
  const certPem = await readFile(certPath, 'utf8')
  const { stdout } = await execFile('openssl', ['x509', '-in', certPath, '-noout', '-fingerprint', '-sha256'])
  const sha256 = stdout.replace(/^.*=/, '').replaceAll(':', '').trim().toLowerCase()
  return { certPath, keyPath, certPem, sha256 }
}

function registerPilotTools(ctx: Context): void {
  for (const name of ['ask_user_question', 'read', 'write', 'edit'] as const) {
    if (ctx.tools.get(name) === undefined) {
      ctx.tools.register(defineTool({
        name,
        description: `test stub for ${name}`,
        parameters: {
          path: { type: 'string', description: 'path' },
        },
        output: { schema: { type: 'string' }, render: (_args, val) => [{ type: 'text', text: val }] },
        execute: () => Promise.resolve('OK'),
      }))
    }
  }
}

async function setupAdminAndMember(
  store: CloudDeploymentStore,
  adminClient: RemoteResidentAdminClient,
  registerPath: string,
  tenantId: string,
) {
  const adminKeys = generateDeviceKeyPair()
  const begin = await adminClient.beginFirstAdminEnrollment({
    memberId: 'admin-1',
    deviceLabel: 'Desktop Admin',
    publicKeyPem: adminKeys.publicKeyPem,
  })
  const verified = await store.verifySshChallenge({
    tenantId,
    challengeId: begin.challengeId,
    nonce: begin.nonce,
    memberId: 'admin-1',
    deviceId: begin.deviceId,
    publicKeyFingerprint: adminKeys.publicKeyFingerprint,
    verifiedSshPrincipal: 'admin-1@host',
    sshKeyKind: 'admin_personal',
  })
  expect(verified.verified).toBe(true)
  const adminSig = signDeviceProof(adminKeys.privateKeyPem, begin.proofChallenge)
  const firstAdmin = await adminClient.completeFirstAdminEnrollment({
    enrollmentId: begin.enrollmentId,
    challengeId: begin.challengeId,
    signatureBase64: adminSig,
  })
  const invite = await adminClient.createInvitation(firstAdmin.adminSession.sessionToken, {
    intendedMemberId: 'member-1',
    intendedDisplayName: 'Alice Member',
    authorizedProjects: ['proj-a'],
    intendedFeishuPerson: ALICE,
  })
  const memberKeys = generateDeviceKeyPair()
  const claimed = await adminClient.claimInvitation({
    inviteCode: invite.inviteCode,
    deviceLabel: 'Alice Desktop',
    publicKeyPem: memberKeys.publicKeyPem,
  })
  await adminClient.confirmMemberEnrollment(firstAdmin.adminSession.sessionToken, {
    enrollmentId: claimed.enrollmentId,
    verificationCode: claimed.verificationCode,
  })
  const memberSig = signDeviceProof(memberKeys.privateKeyPem, claimed.proofChallenge)
  const memberDone = await adminClient.completeMemberEnrollment({
    enrollmentId: claimed.enrollmentId,
    signatureBase64: memberSig,
  })
  return {
    registerPath,
    adminSessionToken: firstAdmin.adminSession.sessionToken,
    adminDeviceToken: firstAdmin.deviceToken,
    memberDeviceToken: memberDone.deviceToken,
    memberDeviceId: memberDone.device.deviceId,
    memberId: memberDone.member.memberId,
  }
}

async function openStandaloneStore(options: {
  readonly root: string
  readonly tenantId?: string
  readonly webReadiness?: CloudWebReadinessSnapshot
  readonly installedTools?: readonly string[]
  readonly manifestVersions?: readonly number[]
  readonly supportedStandingTeams?: readonly ('document' | 'case' | 'comms')[]
}) {
  const tenantId = options.tenantId ?? 'tenant-phase-a'
  const stateDir = join(options.root, 'state')
  const publishRoot = join(options.root, 'publish')
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  await mkdir(publishRoot, { recursive: true, mode: 0o700 })
  const registerPath = join(options.root, 'admin-register.json')
  await initAdminRegister({
    registerPath,
    tenantId,
    organizationName: 'Phase A Org',
    firstAdmin: {
      memberId: 'admin-1',
      displayName: 'Host Admin',
      sshPrincipal: 'admin-1@host',
      authorizedProjects: ['proj-a'],
    },
    hostActor: 'it-root',
  })
  const ctx = new Context()
  await ctx.plugin(Storage)
  const sqlitePath = join(stateDir, 'store.sqlite')
  const sqlite = new SqliteStorageBackend({ path: sqlitePath, journalMode: 'wal' })
  const unregister = ctx.storage.backend.register('sqlite:phase-a', sqlite)
  const facility = new DomainFacility(ctx, { backend: 'sqlite:phase-a', routes: {} })
  const domain = await facility.open(cloudDeploymentDomainSpec)
  const cert = await generateSelfSignedCert(options.root)

  let currentReadiness = options.webReadiness ?? READY_WEB_READINESS
  const store = await CloudDeploymentStore.open({
    domain,
    stateDirectory: stateDir,
    publishRoot,
    adminRegisterPath: registerPath,
    organizationName: 'Phase A Org',
    getInventory: () => {
      const base = createLinuxCapabilityInventory({
        tenantId,
        authorizedProjects: ['proj-a'],
        availableModelRoutes: [ROUTE, ROUTE_WITH_REASONING],
        provisionedModelCredentialRefs: ['cred-deepseek-prod'],
        installedTools: options.installedTools ?? ['ask_user_question', 'read', 'write', 'edit', 'web_search', 'web_fetch'],
        supportedStandingTeams: options.supportedStandingTeams ?? [],
      })
      return options.manifestVersions !== undefined
        ? { ...base, manifestVersions: [...options.manifestVersions] }
        : base
    },
    getWebReadiness: () => Promise.resolve(currentReadiness),
    initialSeed: { projectCode: 'proj-a', ingressEnabled: false },
  })
  const sharedChat = new SharedEmployeeChat(
    await facility.open(sharedChatDomain),
    store,
    () => undefined,
    sharedChatLimitsSchema.parse({}),
    new AbortController().signal,
  )
  const tlsServer = new ResidentAdminTlsServer({
    host: '127.0.0.1',
    port: 0,
    certPath: cert.certPath,
    keyPath: cert.keyPath,
  }, store, Date.now, sharedChat)
  const addr = await tlsServer.listen()
  const adminClient = new RemoteResidentAdminClient({
    endpointUrl: `https://${addr.host}:${addr.port}`,
    caCertPem: cert.certPem,
    serverCertSha256: cert.sha256,
  })
  const close = async () => {
    await tlsServer.close()
    await facility.closeAll()
    await sqlite.close()
    unregister()
    await ctx.fiber.dispose()
  }
  cleanups.push(close)
  return {
    ctx,
    store,
    tlsServer,
    adminClient,
    sharedChat,
    sqlitePath,
    stateDir,
    publishRoot,
    registerPath,
    cert,
    endpointUrl: `https://${addr.host}:${addr.port}`,
    setWebReadiness: (next: CloudWebReadinessSnapshot) => { currentReadiness = next },
    close,
  }
}

describe('Phase A: Feishu command parser, readiness inspection, manifest v3 & compatibility', () => {
  it('parses explicit ASCII and full-width Feishu public web commands and rejects malformed or multiline inputs', () => {
    const s1 = parseFeishuPublicWebCommand('搜索公开网页：  气候变化   政策 2026  ')
    expect(s1).toEqual({ kind: 'search', query: '气候变化 政策 2026' })

    const s2 = parseFeishuPublicWebCommand('搜索公开网页: deepseek api docs')
    expect(s2).toEqual({ kind: 'search', query: 'deepseek api docs' })

    const f1 = parseFeishuPublicWebCommand('读取公开网页：https://EXAMPLE.ORG:443/report/index.html#section')
    expect(f1).toEqual({ kind: 'fetch', url: 'https://example.org/report/index.html' })

    const f2 = parseFeishuPublicWebCommand('读取公开网页: http://example.org:80/brief?x=1')
    expect(f2).toEqual({ kind: 'fetch', url: 'http://example.org/brief?x=1' })

    // Ordinary natural-language prompt -> no web permit minted.
    expect(parseFeishuPublicWebCommand('请帮我搜索一下最新的气候变化新闻')).toEqual({ kind: 'none' })

    // Multiline, empty, undisclosed args, non-HTTP schemes, or embedded credentials -> rejected cleanly.
    expect(parseFeishuPublicWebCommand('搜索公开网页：气候变化\n请顺便读取另一个网址')).toMatchObject({
      kind: 'invalid',
      code: 'MULTILINE_COMMAND',
    })
    expect(parseFeishuPublicWebCommand('搜索公开网页：   ')).toMatchObject({
      kind: 'invalid',
      code: 'EMPTY_QUERY',
    })
    expect(parseFeishuPublicWebCommand('读取公开网页：https://example.org/a https://example.org/b')).toMatchObject({
      kind: 'invalid',
      code: 'UNDISCLOSED_ARGUMENTS',
    })
    expect(parseFeishuPublicWebCommand('读取公开网页：file:///etc/passwd')).toMatchObject({
      kind: 'invalid',
      code: 'INVALID_URL',
    })
    expect(parseFeishuPublicWebCommand('读取公开网页：https://user:pass@example.org/a')).toMatchObject({
      kind: 'invalid',
      code: 'INVALID_URL',
    })
    expect(parseFeishuPublicWebCommand(`读取公开网页：https://example.org/${'中'.repeat(300)}`)).toMatchObject({
      kind: 'invalid',
      code: 'URL_TOO_LONG',
    })
  })

  it('reports non-network web readiness separately from lastProbe and refuses mounted-tool-without-credential', async () => {
    const root = await makeTempDir('dsh-phase-a-readiness-')
    const probePath = join(root, 'probe.json')
    await writeFile(probePath, JSON.stringify({
      ok: false,
      checkedAt: '2026-12-13T01:02:03Z',
      providerId: 'deepseek-search-api',
      code: 'provider_401',
    }), { mode: 0o644 })

    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(WebRuntime, { searchProvider: 'deepseek-search-api', fetchProvider: 'http' })
    await ctx.plugin(toolWeb, { search: true, fetch: true, searchMaxQueries: 1 })
    const apiKeyState: { value: string | undefined } = { value: undefined }
    ctx.web.registerSearchProvider(new DeepSeekSearchApiProvider(() => ({
      ...(apiKeyState.value !== undefined ? { apiKey: apiKeyState.value } : {}),
      apiKeyEnv: credentialRef('DEEPSEEK_WEB_SEARCH_API_KEY'),
      baseURL: 'https://api.deepseek.com/v1/tools',
      count: 10,
    })))
    ctx.web.registerFetchProvider(new HttpFetchProvider({
      maxResponseBytes: 1_048_576,
      maxBodyChars: 100_000,
      timeoutMs: 10_000,
      maxRedirects: 3,
      userAgent: 'dsh-phase-a-test/1.0',
    }))
    cleanups.push(() => ctx.fiber.dispose())

    // Tool mounted, credential missing -> NOT ready even though toolRegistered === true!
    const missingCred = await inspectResidentWebReadiness(ctx, { webSearchProbeStatusPath: probePath })
    expect(missingCred.search.toolRegistered).toBe(true)
    expect(missingCred.search.credentialPresent).toBe(false)
    expect(missingCred.search.ready).toBe(false)
    expect(missingCred.search.code).toBe('WEB_PROVIDER_CREDENTIAL_MISSING')
    expect(missingCred.search.lastProbe).toMatchObject({ ok: false, code: 'provider_401' })
    expect(missingCred.fetch.toolRegistered).toBe(true)
    expect(missingCred.fetch.ready).toBe(true)
    expect(missingCred.fetch.credentialRequired).toBe(false)

    // Credential becomes present -> ready without network call, while lastProbe remains separate!
    apiKeyState.value = 'sk-test-search-credential'
    const presentCred = await inspectResidentWebReadiness(ctx, { webSearchProbeStatusPath: probePath })
    expect(presentCred.search.credentialPresent).toBe(true)
    expect(presentCred.search.ready).toBe(true)
    expect(presentCred.search.lastProbe).toMatchObject({ ok: false, code: 'provider_401' })
  })

  it('negotiates manifest v3, preserves legacy v1/v2, rejects old-server silent drop, standing-team grants, and direct publish', async () => {
    const root = await makeTempDir('dsh-phase-a-compat-')
    const ws = join(root, 'ws')
    await mkdir(ws, { recursive: true })
    await writeFile(join(ws, 'guidelines.md'), '# Guidelines\n')

    const v3Inventory = createLinuxCapabilityInventory({
      tenantId: 'tenant-a',
      authorizedProjects: ['proj-a'],
      availableModelRoutes: [ROUTE],
      provisionedModelCredentialRefs: ['cred-deepseek-prod'],
      installedTools: ['ask_user_question', 'read', 'write', 'edit', 'web_search', 'web_fetch'],
    })

    // 1. Web-disabled candidate stays on manifest v2 (prompt-only and file-backed).
    const plainDerived = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE_PROFILE },
      tenantId: 'tenant-a',
      projectCode: 'proj-a',
      workspaceDir: '',
      selectedRelativePaths: [],
      guidelinesFile: '',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: v3Inventory,
      webReadiness: READY_WEB_READINESS,
    })
    expect(plainDerived.manifest.manifestVersion).toBe(CLOUD_RELEASE_MANIFEST_VERSION)
    expect(plainDerived.validation.ok).toBe(true)

    // 2. Search-only, fetch-only, and both emit manifest v3 with independent validation.
    const searchOnly = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE_PROFILE },
      tenantId: 'tenant-a',
      projectCode: 'proj-a',
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      groupReadablePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: v3Inventory,
      webReadiness: READY_WEB_READINESS,
      webGrants: { private: { search: true, fetch: false }, group: { search: false, fetch: false } },
    })
    expect(searchOnly.manifest.manifestVersion).toBe(CLOUD_RELEASE_MANIFEST_V3)
    expect(searchOnly.validation.ok).toBe(true)

    // Missing search provider rejects search-only while STILL allowing fetch-only!
    const noSearchReadiness: CloudWebReadinessSnapshot = {
      ...READY_WEB_READINESS,
      search: { ...READY_WEB_READINESS.search, ready: false, credentialPresent: false, code: 'WEB_CREDENTIAL_MISSING' },
    }
    const searchBlocked = validateCloudReleaseManifest(searchOnly.manifest, {
      inventory: v3Inventory,
      checkedBy: 'linux-runtime',
      webReadiness: noSearchReadiness,
    })
    expect(searchBlocked.ok).toBe(false)
    expect(searchBlocked.issues.some(i => i.code === 'WEB_CAPABILITY_NOT_READY')).toBe(true)

    const fetchOnly = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE_PROFILE },
      tenantId: 'tenant-a',
      projectCode: 'proj-a',
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      groupReadablePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: v3Inventory,
      webReadiness: noSearchReadiness,
      webGrants: { private: { search: false, fetch: true }, group: { search: false, fetch: false } },
    })
    expect(fetchOnly.manifest.manifestVersion).toBe(CLOUD_RELEASE_MANIFEST_V3)
    expect(fetchOnly.validation.ok).toBe(true)

    // 3. Old server advertising only manifestVersions [1, 2] MUST report incompatible before submission (never silently drop grants!).
    const oldServerInventory = { ...v3Inventory, manifestVersions: [1, 2] }
    const againstOldServer = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE_PROFILE },
      tenantId: 'tenant-a',
      projectCode: 'proj-a',
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      groupReadablePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: oldServerInventory,
      webGrants: { private: { search: true, fetch: false }, group: { search: false, fetch: false } },
    })
    expect(againstOldServer.manifest.manifestVersion).toBe(CLOUD_RELEASE_MANIFEST_V3)
    expect(againstOldServer.validation.ok).toBe(false)
    expect(againstOldServer.validation.issues.some(i => i.code === 'UNSUPPORTED_MANIFEST_VERSION')).toBe(true)

    // 4. Standing team cannot carry optional web grants.
    const teamWithWeb = validateCloudReleaseManifest({
      ...searchOnly.manifest,
      sourceKind: 'standing_team',
      dispatchTarget: { kind: 'standing_team', teamId: 'document', workspaceId: 'ws-doc' },
      target: { id: STANDING_TEAM_PROFILE.id, name: STANDING_TEAM_PROFILE.name, sourceRevision: 1, rosterTemplate: 'document' },
    }, { inventory: v3Inventory, checkedBy: 'linux-runtime', webReadiness: READY_WEB_READINESS })
    expect(teamWithWeb.ok).toBe(false)
    expect(teamWithWeb.issues.some(i => i.code === 'OPTIONAL_CAPABILITY_UNSUPPORTED')).toBe(true)

    // 5. Legacy empty requiredTools ceiling stays unchanged (zero optional tools unless explicitly granted in v3).
    const legacyEmptyRes = resolveEffectiveSeatCapabilities({
      manifestVersion: 2,
      sourceKind: 'employee',
      seat: { ...plainDerived.manifest.seats[0]!, requiredTools: [] },
      role: 'private',
      audience: 'private',
    })
    expect([...legacyEmptyRes.effectiveTools].sort()).toEqual(['ask_user_question', 'edit', 'read', 'write'])

    // 6. Direct publish & legacy admin stage reject v3 / optional web grants BEFORE staging!
    const env = await openStandaloneStore({ root: join(root, 'srv') })
    const auth = await setupAdminAndMember(env.store, env.adminClient, env.registerPath, 'tenant-phase-a')
    await env.store.setSharedPublishing(
      env.store.authenticateAdminSessionToken(auth.adminSessionToken),
      true,
    )
    const v3ForTenant = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE_PROFILE },
      tenantId: 'tenant-phase-a',
      projectCode: 'proj-a',
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      groupReadablePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: env.store.capabilities(),
      webReadiness: READY_WEB_READINESS,
      webGrants: { private: { search: true, fetch: false }, group: { search: false, fetch: false } },
    })
    await expect(env.adminClient.sharedEmployeeRequest(auth.memberDeviceToken, 'employees/publish', {
      manifest: v3ForTenant.manifest,
      files: Array.from(v3ForTenant.files, ([relativePath, buf]) => ({ relativePath, contentBase64: buf.toString('base64') })),
    })).rejects.toMatchObject({ code: 'OPTIONAL_CAPABILITY_REJECTED' })
    await expect(env.adminClient.stageRevision(auth.adminSessionToken, {
      uploadRequestId: 'legacy-stage-v3',
      manifest: v3ForTenant.manifest,
      files: v3ForTenant.files,
    })).rejects.toMatchObject({ code: 'OPTIONAL_CAPABILITY_REJECTED' })

    // 7. Old Desktop strict schema compatibility: without `includeCapabilityDetails: true`, responses omit new optional fields!
    const submittedOldWire = await env.adminClient.submitPublicationRequest(auth.memberDeviceToken, {
      submissionRequestId: 'sub-old-wire',
      manifest: v3ForTenant.manifest,
      files: v3ForTenant.files,
      audienceScope: 'narrow',
    })
    expect('capabilityDiffs' in submittedOldWire.request.diffSummary).toBe(false)
    expect('approvedAtSeq' in submittedOldWire.revision).toBe(false)

    // With `includeCapabilityDetails: true`, per-audience capabilityDiffs are returned!
    const detailed = await env.adminClient.getPublicationRequest(auth.memberDeviceToken, submittedOldWire.request.requestId, {
      includeCapabilityDetails: true,
    })
    expect(detailed.diffSummary.capabilityDiffs?.private.effective).toEqual(['web_search'])
    expect(detailed.diffSummary.capabilityDiffs?.group.effective).toEqual([])
  })
})

describe('Phase A: Immediate disable, restoration precedence, CLI role separation, & rollback recovery', () => {
  it('enforces auth, CAS sequence, idempotent operationId, restart persistence, rollback immunity, stale approval masking, and fresh explicit restoration', async () => {
    const root = await makeTempDir('dsh-phase-a-disable-')
    const ws = join(root, 'ws')
    await mkdir(ws, { recursive: true })
    await writeFile(join(ws, 'guidelines.md'), '# Guidelines\n')

    const env = await openStandaloneStore({ root: join(root, 'srv') })
    const auth = await setupAdminAndMember(env.store, env.adminClient, env.registerPath, 'tenant-phase-a')

    const deriveFor = (revNum: number, webGrants: {
      readonly private: { readonly search: boolean; readonly fetch: boolean }
      readonly group: { readonly search: boolean; readonly fetch: boolean }
      readonly restore?: {
        readonly private?: { readonly search: boolean; readonly fetch: boolean }
        readonly group?: { readonly search: boolean; readonly fetch: boolean }
      }
    }) => deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { ...EMPLOYEE_PROFILE, revision: revNum } },
      tenantId: 'tenant-phase-a',
      projectCode: 'proj-a',
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      groupReadablePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: env.store.capabilities(),
      webReadiness: READY_WEB_READINESS,
      webGrants,
    })

    // 1. Submit, approve, and activate rev-1 with private web_search + web_fetch.
    const d1 = await deriveFor(1, { private: { search: true, fetch: true }, group: { search: false, fetch: false } })
    const sub1 = await env.adminClient.submitPublicationRequest(auth.memberDeviceToken, {
      submissionRequestId: 'sub-rev1',
      manifest: d1.manifest,
      files: d1.files,
      audienceScope: 'narrow',
      includeCapabilityDetails: true,
    })
    await env.adminClient.decidePublicationRequest(auth.adminSessionToken, {
      requestId: sub1.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: sub1.request.candidateRevisionId,
      expectedManifestDigest: sub1.request.manifestDigest,
      expectedAudienceDigest: sub1.request.requestedAudienceDigest,
      expectedAudienceScope: sub1.request.audienceScope,
      autoActivate: true,
      includeCapabilityDetails: true,
    })

    // Also approve a second revision rev-2 BEFORE disablement (stale approval test!).
    const d2 = await deriveFor(2, { private: { search: true, fetch: false }, group: { search: false, fetch: false } })
    const sub2 = await env.adminClient.submitPublicationRequest(auth.memberDeviceToken, {
      submissionRequestId: 'sub-rev2',
      manifest: d2.manifest,
      files: d2.files,
      audienceScope: 'narrow',
      includeCapabilityDetails: true,
    })
    await env.adminClient.decidePublicationRequest(auth.adminSessionToken, {
      requestId: sub2.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: sub2.request.candidateRevisionId,
      expectedManifestDigest: sub2.request.manifestDigest,
      expectedAudienceDigest: sub2.request.requestedAudienceDigest,
      expectedAudienceScope: sub2.request.audienceScope,
      autoActivate: false,
      includeCapabilityDetails: true,
    })

    const beforeStatus = await env.adminClient.getCapabilityStatus(auth.memberDeviceToken)
    expect(beforeStatus?.activeRevision.effectiveCapabilities.private.effective).toEqual(['web_search', 'web_fetch'])
    const observedSeq = beforeStatus!.authorizationSeq

    // 2. Unauthorized member device token CANNOT call disable endpoint.
    await expect(env.adminClient.disableEmployeeCapability(auth.memberDeviceToken, {
      employeeId: EMPLOYEE_PROFILE.id,
      capability: 'web_search',
      audience: 'private',
      expectedAuthorizationSeq: observedSeq,
      operationId: 'op-unauth',
    })).rejects.toMatchObject({ statusCode: 403 })

    // 3. Stale expectedAuthorizationSeq fails with 409 CAS_CONFLICT.
    await expect(env.adminClient.disableEmployeeCapability(auth.adminSessionToken, {
      employeeId: EMPLOYEE_PROFILE.id,
      capability: 'web_search',
      audience: 'private',
      expectedAuthorizationSeq: observedSeq + 99,
      operationId: 'op-stale-seq',
    })).rejects.toMatchObject({ statusCode: 409, code: 'CAS_CONFLICT' })

    // 4. Valid SSH-verified disable succeeds, records monotonic seq, and masks web_search while keeping web_fetch.
    const disabled1 = await env.adminClient.disableEmployeeCapability(auth.adminSessionToken, {
      employeeId: EMPLOYEE_PROFILE.id,
      capability: 'web_search',
      audience: 'private',
      expectedAuthorizationSeq: observedSeq,
      operationId: 'op-disable-search-1',
      reason: 'incident stop',
    })
    expect(disabled1.idempotentReplay).toBe(false)
    expect(disabled1.authorizationSeq).toBe(observedSeq + 1)

    // Duplicate operationId is idempotent; conflicting params with same operationId returns 409 OPERATION_CONFLICT.
    const replay = await env.adminClient.disableEmployeeCapability(auth.adminSessionToken, {
      employeeId: EMPLOYEE_PROFILE.id,
      capability: 'web_search',
      audience: 'private',
      expectedAuthorizationSeq: observedSeq,
      operationId: 'op-disable-search-1',
    })
    expect(replay.idempotentReplay).toBe(true)
    expect(replay.alreadyApplied).toBe(true)
    await expect(env.adminClient.disableEmployeeCapability(auth.adminSessionToken, {
      employeeId: EMPLOYEE_PROFILE.id,
      capability: 'web_fetch',
      audience: 'private',
      expectedAuthorizationSeq: disabled1.authorizationSeq,
      operationId: 'op-disable-search-1',
    })).rejects.toMatchObject({ statusCode: 409, code: 'OPERATION_CONFLICT' })

    const afterDisable = await env.adminClient.getCapabilityStatus(auth.memberDeviceToken)
    expect(afterDisable?.activeRevision.effectiveCapabilities.private.effective).toEqual(['web_fetch'])
    expect(afterDisable?.activeRevision.effectiveCapabilities.private.masked).toEqual(['web_search'])

    // 5. Activating stale pre-disable approval (rev-2) MUST stay masked!
    await env.adminClient.activateApprovedRequest(auth.adminSessionToken, {
      requestId: sub2.request.requestId,
      includeCapabilityDetails: true,
    })
    const afterStaleAct = await env.adminClient.getCapabilityStatus(auth.memberDeviceToken)
    expect(afterStaleAct?.activeRevision.revisionId).toBe(sub2.revision.revisionId)
    expect(afterStaleAct?.activeRevision.effectiveCapabilities.private.effective).toEqual([])
    expect(afterStaleAct?.activeRevision.effectiveCapabilities.private.masked).toEqual(['web_search'])

    // 6. Rolling back to rev-1 MUST NOT unmask web_search!
    await env.adminClient.rollbackRevision(auth.adminSessionToken, {
      rollbackRequestId: 'rb-1',
      targetRevisionId: sub1.revision.revisionId,
      expectedActiveRevisionId: sub2.revision.revisionId,
    })
    const afterRollback = await env.adminClient.getCapabilityStatus(auth.memberDeviceToken)
    expect(afterRollback?.activeRevision.effectiveCapabilities.private.effective).toEqual(['web_fetch'])
    expect(afterRollback?.activeRevision.effectiveCapabilities.private.masked).toEqual(['web_search'])

    // 7. Routine activation of a freshly approved revision WITHOUT explicit restore MUST stay masked!
    const d3 = await deriveFor(3, { private: { search: true, fetch: true }, group: { search: false, fetch: false } })
    const sub3 = await env.adminClient.submitPublicationRequest(auth.memberDeviceToken, {
      submissionRequestId: 'sub-rev3-no-restore',
      manifest: d3.manifest,
      files: d3.files,
      audienceScope: 'narrow',
      includeCapabilityDetails: true,
    })
    expect(sub3.request.diffSummary.capabilityDiffs?.private.masked).toEqual(['web_search'])
    await env.adminClient.decidePublicationRequest(auth.adminSessionToken, {
      requestId: sub3.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: sub3.request.candidateRevisionId,
      expectedManifestDigest: sub3.request.manifestDigest,
      expectedAudienceDigest: sub3.request.requestedAudienceDigest,
      expectedAudienceScope: sub3.request.audienceScope,
      autoActivate: true,
      includeCapabilityDetails: true,
    })
    const afterRoutine = await env.adminClient.getCapabilityStatus(auth.memberDeviceToken)
    expect(afterRoutine?.activeRevision.effectiveCapabilities.private.effective).toEqual(['web_fetch'])
    expect(afterRoutine?.activeRevision.effectiveCapabilities.private.masked).toEqual(['web_search'])

    // 8. Fresh revision WITH explicit restore approved strictly AFTER disabledAtSeq and activated restores web_search!
    const d4 = await deriveFor(4, {
      private: { search: true, fetch: true },
      group: { search: false, fetch: false },
      restore: { private: { search: true, fetch: false } },
    })
    const sub4 = await env.adminClient.submitPublicationRequest(auth.memberDeviceToken, {
      submissionRequestId: 'sub-rev4-restore',
      manifest: d4.manifest,
      files: d4.files,
      audienceScope: 'narrow',
      includeCapabilityDetails: true,
    })
    expect(sub4.request.diffSummary.capabilityDiffs?.private.restoreRequested).toEqual(['web_search'])
    await env.adminClient.decidePublicationRequest(auth.adminSessionToken, {
      requestId: sub4.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: sub4.request.candidateRevisionId,
      expectedManifestDigest: sub4.request.manifestDigest,
      expectedAudienceDigest: sub4.request.requestedAudienceDigest,
      expectedAudienceScope: sub4.request.audienceScope,
      autoActivate: true,
      includeCapabilityDetails: true,
    })
    const afterRestore = await env.adminClient.getCapabilityStatus(auth.memberDeviceToken)
    expect(afterRestore?.activeRevision.effectiveCapabilities.private.effective).toEqual(['web_search', 'web_fetch'])
    expect(afterRestore?.activeRevision.effectiveCapabilities.private.masked).toEqual([])

    // Verify old revision (rev-1) remains masked while new restored revision (rev-4) is unmasked!
    const rev1Record = env.store.getRevision(sub1.revision.revisionId)!
    const rev1Res = resolveEffectiveSeatCapabilities({
      manifestVersion: rev1Record.manifest!.manifestVersion,
      sourceKind: 'employee',
      seat: rev1Record.manifest!.seats[0]!,
      role: 'private',
      audience: 'private',
      disabledCapabilities: env.store.listDisabledCapabilities(EMPLOYEE_PROFILE.id),
      revisionApprovedAtSeq: rev1Record.approvedAtSeq ?? null,
    })
    expect(rev1Res.effectiveWebCapabilities).toEqual(['web_fetch'])
    expect(rev1Res.maskedWebCapabilities).toEqual(['web_search'])

    // 9. Disablement persists across SQLite restart!
    const sqlitePath = env.sqlitePath
    const stateDir = env.stateDir
    const publishRoot = env.publishRoot
    const registerPath = env.registerPath
    await env.close()

    const ctx2 = new Context()
    await ctx2.plugin(Storage)
    const sqlite2 = new SqliteStorageBackend({ path: sqlitePath, journalMode: 'wal' })
    const unreg2 = ctx2.storage.backend.register('sqlite:restart', sqlite2)
    const facility2 = new DomainFacility(ctx2, { backend: 'sqlite:restart', routes: {} })
    const restartedStore = await CloudDeploymentStore.open({
      domain: await facility2.open(cloudDeploymentDomainSpec),
      stateDirectory: stateDir,
      publishRoot,
      adminRegisterPath: registerPath,
      organizationName: 'Phase A Org',
      getInventory: () => createLinuxCapabilityInventory({
        tenantId: 'tenant-phase-a',
        authorizedProjects: ['proj-a'],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-deepseek-prod'],
        installedTools: ['ask_user_question', 'read', 'write', 'edit', 'web_search', 'web_fetch'],
      }),
      getWebReadiness: () => Promise.resolve(READY_WEB_READINESS),
      initialSeed: { projectCode: 'proj-a', ingressEnabled: true },
    })
    cleanups.push(async () => {
      await facility2.closeAll()
      await sqlite2.close()
      unreg2()
      await ctx2.fiber.dispose()
    })
    expect(restartedStore.listDisabledCapabilities(EMPLOYEE_PROFILE.id)).toHaveLength(1)
    expect(restartedStore.currentAuthorizationSeq()).toBeGreaterThanOrEqual(disabled1.authorizationSeq)
  })

  it('exercises enrolled-device CLI enrollment, inspect, validate, submit, status, and strict CLI role separation', async () => {
    const root = await makeTempDir('dsh-phase-a-cli-')
    const env = await openStandaloneStore({ root: join(root, 'srv') })
    const auth = await setupAdminAndMember(env.store, env.adminClient, env.registerPath, 'tenant-phase-a')

    // Create a separate invitation for the standalone CLI Ed25519 device.
    const cliInvite = await env.adminClient.createInvitation(auth.adminSessionToken, {
      intendedMemberId: 'cli-bot-1',
      intendedDisplayName: 'Automation Bot',
      authorizedProjects: ['proj-a'],
    })
    const cliStateDir = join(root, 'cli-state')
    const cliCtx = new Context()
    const cliConfig = cloudCliPluginConfigSchema.parse({ stateDir: cliStateDir })

    // 1. Privileged verbs are rejected locally with exitCode 3 and CLI_ROLE_RESTRICTED.
    for (const verb of ['approve', 'reject', 'activate', 'rollback', 'disable']) {
      await expect(runCloudCliCommand(cliCtx, cliConfig, [verb])).rejects.toMatchObject({
        exitCode: 3,
        code: 'CLI_ROLE_RESTRICTED',
      })
    }

    // 2. Enroll standalone Ed25519 device via invite-inspect -> enroll-claim -> Desktop admin confirm -> enroll-complete.
    const inspectInviteRes = await runCloudCliCommand(cliCtx, cliConfig, [
      'enroll-inspect',
      '--endpoint', env.endpointUrl,
      '--ca-file', env.cert.certPath,
      '--cert-sha256', env.cert.sha256,
      '--invite-code', cliInvite.inviteCode,
    ])
    expect(inspectInviteRes.exitCode).toBe(0)

    const claimRes = await runCloudCliCommand(cliCtx, cliConfig, [
      'enroll-claim',
      '--endpoint', env.endpointUrl,
      '--ca-file', env.cert.certPath,
      '--cert-sha256', env.cert.sha256,
      '--invite-code', cliInvite.inviteCode,
      '--device-label', 'CI Runner CLI',
    ])
    expect(claimRes.exitCode).toBe(0)
    const claimOut = claimRes.output as Record<string, string>
    expect(JSON.stringify(claimOut)).not.toContain('BEGIN PRIVATE KEY')

    await env.adminClient.confirmMemberEnrollment(auth.adminSessionToken, {
      enrollmentId: claimOut.enrollmentId!,
      verificationCode: claimOut.verificationCode!,
    })

    const completeRes = await runCloudCliCommand(cliCtx, cliConfig, ['enroll-complete'])
    expect(completeRes.exitCode).toBe(0)
    expect(JSON.stringify(completeRes.output)).not.toContain('dsh-dev.')

    // 3. CLI inspect, validate, submit, and status succeed with member device token.
    const cliInspect = await runCloudCliCommand(cliCtx, cliConfig, ['inspect'])
    expect(cliInspect.exitCode).toBe(0)
    expect((cliInspect.output as { capabilityStatus?: { version: number } }).capabilityStatus?.version).toBe(1)

    const ws = join(root, 'cli-ws')
    await mkdir(ws, { recursive: true })
    await writeFile(join(ws, 'guidelines.md'), '# CLI Guidelines\n')
    const derived = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE_PROFILE },
      tenantId: 'tenant-phase-a',
      projectCode: 'proj-a',
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      groupReadablePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: env.store.capabilities(),
      webReadiness: READY_WEB_READINESS,
      webGrants: { private: { search: true, fetch: false }, group: { search: false, fetch: false } },
    })
    const manifestPath = join(root, 'candidate.json')
    await writeFile(manifestPath, JSON.stringify(derived.manifest, null, 2))

    const valRes = await runCloudCliCommand(cliCtx, cliConfig, ['validate', '--manifest', manifestPath])
    expect(valRes.exitCode).toBe(0)

    const subRes = await runCloudCliCommand(cliCtx, cliConfig, [
      'submit',
      '--manifest', manifestPath,
      '--files-dir', ws,
      '--audience-scope', 'narrow',
      '--submission-id', 'cli-sub-1',
    ])
    expect(subRes.exitCode).toBe(0)
    const subOut = subRes.output as { requestId: string; status: string }
    expect(subOut.status).toBe('pending')

    const statusRes = await runCloudCliCommand(cliCtx, cliConfig, ['status', '--request-id', subOut.requestId])
    expect(statusRes.exitCode).toBe(0)
    expect((statusRes.output as { request: { requestId: string; status: string } }).request.status).toBe('pending')

    // 4. Desktop SSH-verified admin approves & activates the CLI-submitted draft!
    const reqRecord = await env.adminClient.getPublicationRequest(auth.adminDeviceToken, subOut.requestId, {
      includeCapabilityDetails: true,
    })
    await env.adminClient.decidePublicationRequest(auth.adminSessionToken, {
      requestId: reqRecord.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: reqRecord.candidateRevisionId,
      expectedManifestDigest: reqRecord.manifestDigest,
      expectedAudienceDigest: reqRecord.requestedAudienceDigest,
      expectedAudienceScope: reqRecord.audienceScope,
      autoActivate: true,
      includeCapabilityDetails: true,
    })
    const afterStatus = await runCloudCliCommand(cliCtx, cliConfig, ['status', '--request-id', subOut.requestId])
    expect((afterStatus.output as { request: { status: string } }).request.status).toBe('activated')
  })

  it('handles disposable v4 -> v5 upgrade, old-v4 fail-closed binary rollback, and explicit operator recovery preserving revocations', async () => {
    const root = await makeTempDir('dsh-phase-a-rollback-')
    const sourceDir = join(root, 'source')
    await mkdir(sourceDir, { recursive: true })
    const sqlitePath = join(sourceDir, 'tenant.sqlite')
    const backupDir = join(root, 'backup-v4')
    const restoredPath = join(root, 'restored', 'restored-v4.sqlite')

    // 1. Seed a real v4 SQLite store (units.version = 4).
    const v4Spec = defineDomain({
      name: CLOUD_DEPLOYMENT_DOMAIN_NAME,
      version: 4,
      compatibleVersions: [1, 2, 3],
      tables: {
        revisions: domainTable<string, Record<string, unknown>>(z.record(z.string(), z.unknown())),
        org_devices: domainTable<string, Record<string, unknown>>(z.record(z.string(), z.unknown())),
        org_members: domainTable<string, Record<string, unknown>>(z.record(z.string(), z.unknown())),
        feishu_participants: domainTable<string, Record<string, unknown>>(z.record(z.string(), z.unknown())),
        publication_requests: domainTable<string, Record<string, unknown>>(z.record(z.string(), z.unknown())),
        pinned_deliveries: domainTable<string, Record<string, unknown>>(z.record(z.string(), z.unknown())),
      },
    })
    const ctxV4 = new Context()
    await ctxV4.plugin(Storage)
    const dbV4 = new SqliteStorageBackend({ path: sqlitePath, journalMode: 'wal' })
    const unregV4 = ctxV4.storage.backend.register('sqlite:v4', dbV4)
    const facV4 = new DomainFacility(ctxV4, { backend: 'sqlite:v4', routes: {} })
    const domV4 = await facV4.open(v4Spec)
    await domV4.table('revisions').put('rev-0', { revisionId: 'rev-0', status: 'active' })
    await domV4.table('org_devices').put('dev-1', { deviceId: 'dev-1', status: 'active', revokedAt: null })
    await domV4.table('org_members').put('mem-1', { memberId: 'mem-1', status: 'active', removedAt: null })
    await domV4.table('feishu_participants').put('grant-1', { grantId: 'grant-1', status: 'active', revokedAt: null })
    await facV4.closeAll()
    await dbV4.close()
    unregV4()
    await ctxV4.fiber.dispose()

    // 2. Upgrade store to v5 WITH verified pre-upgrade backup.
    const upgraded = await upgradeStoreWithVerifiedBackup({ sqlitePath, backupDir })
    expect(upgraded.previousSchemaVersion).toBe(4)
    expect(upgraded.newSchemaVersion).toBe(CLOUD_DEPLOYMENT_SCHEMA_VERSION)

    // 3. Populate v5-specific tables and acknowledged revocations directly in the v5 store.
    const rawV5 = new DatabaseSync(sqlitePath)
    rawV5.exec(`
      CREATE TABLE IF NOT EXISTS "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_capability_disables" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_capability_auth_state" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_web_dispatch_audit" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
    `)
    rawV5.prepare(`INSERT INTO "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_capability_auth_state" (key, value) VALUES (?, ?)`).run(
      'current',
      JSON.stringify({ id: 'current', tenantId: 'tenant-a', authorizationSeq: 7, updatedAt: '2026-12-13T10:00:00Z' }),
    )
    rawV5.prepare(`INSERT INTO "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_capability_disables" (key, value) VALUES (?, ?)`).run(
      'emp-1:web_search:private',
      JSON.stringify({
        employeeId: 'emp-1',
        capability: 'web_search',
        audience: 'private',
        disabledAtSeq: 7,
        operationId: 'op-v5-disable',
        disabledByMemberId: 'admin-1',
        disabledAt: '2026-12-13T10:00:00Z',
        reason: 'security stop',
      }),
    )
    rawV5.prepare(`INSERT INTO "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_revisions" (key, value) VALUES (?, ?)`).run(
      'rev-1',
      JSON.stringify({ revisionId: 'rev-1', status: 'active', revokedAt: '2026-12-13T10:01:00Z' }),
    )
    rawV5.prepare(`INSERT OR REPLACE INTO "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_org_devices" (key, value) VALUES (?, ?)`).run(
      'dev-1',
      JSON.stringify({ deviceId: 'dev-1', status: 'revoked', revokedAt: '2026-12-13T10:02:00Z' }),
    )
    rawV5.prepare(`INSERT OR REPLACE INTO "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_feishu_participants" (key, value) VALUES (?, ?)`).run(
      'grant-1',
      JSON.stringify({ grantId: 'grant-1', status: 'revoked', revokedAt: '2026-12-13T10:03:00Z' }),
    )
    rawV5.prepare(`INSERT INTO "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_publication_requests" (key, value) VALUES (?, ?)`).run(
      'req-v5-1',
      JSON.stringify({ requestId: 'req-v5-1', status: 'activated' }),
    )
    rawV5.prepare(`INSERT INTO "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_pinned_deliveries" (key, value) VALUES (?, ?)`).run(
      'deliv-v5-1',
      JSON.stringify({ deliveryKey: 'deliv-v5-1', revisionId: 'rev-1' }),
    )
    rawV5.prepare(`INSERT INTO "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_web_dispatch_audit" (key, value) VALUES (?, ?)`).run(
      '000000000001',
      JSON.stringify({ seq: 1, employeeId: 'emp-1', capability: 'web_search', outcome: 'dispatched' }),
    )
    rawV5.close()

    // 4. Old v4 binary MUST fail closed with `version-mismatch` on the v5 store!
    const ctxOld = new Context()
    await ctxOld.plugin(Storage)
    const dbOld = new SqliteStorageBackend({ path: sqlitePath, journalMode: 'wal' })
    const unregOld = ctxOld.storage.backend.register('sqlite:old-v4', dbOld)
    const facOld = new DomainFacility(ctxOld, { backend: 'sqlite:old-v4', routes: {} })
    await expect(facOld.open(v4Spec)).rejects.toMatchObject({ code: 'version-mismatch' })
    await facOld.closeAll()
    await dbOld.close()
    unregOld()
    await ctxOld.fiber.dispose()

    // 5. Tampered backup fails closed with BACKUP_INTEGRITY_FAILED.
    const badBackupDir = join(root, 'bad-backup')
    await createVerifiedStoreBackup({ sqlitePath: join(backupDir, 'store-backup.sqlite'), backupDir: badBackupDir })
    await writeFile(join(badBackupDir, 'store-backup.sqlite'), 'tampered')
    await expect(recoverStoreForBinaryRollback({
      backupDir: badBackupDir,
      newerSqlitePath: sqlitePath,
      outputSqlitePath: join(root, 'should-not-exist', 'restored.sqlite'),
      targetSchemaVersion: 4,
    })).rejects.toMatchObject({ code: 'BACKUP_INTEGRITY_FAILED' })

    // 6. Explicit operator recovery restores verified v4 backup, preserves ALL revocations, and reports newer records!
    const recovered = await recoverStoreForBinaryRollback({
      backupDir,
      newerSqlitePath: sqlitePath,
      outputSqlitePath: restoredPath,
      targetSchemaVersion: 4,
    })
    expect(recovered.restoredSchemaVersion).toBe(4)
    expect(recovered.preservedRevocations.highestAuthorizationSeq).toBe(7)
    expect(recovered.preservedRevocations.capabilityDisables).toHaveLength(1)
    expect(recovered.preservedRevocations.revokedRevisionIds).toEqual(['rev-1'])
    expect(recovered.preservedRevocations.revokedDeviceIds).toEqual(['dev-1'])
    expect(recovered.preservedRevocations.revokedParticipantGrantIds).toEqual(['grant-1'])
    expect(recovered.reconciliation.newerRevisionIds).toEqual(['rev-1'])
    expect(recovered.reconciliation.newerPublicationRequestIds).toEqual(['req-v5-1'])
    expect(recovered.reconciliation.newerPinnedDeliveryKeys).toEqual(['deliv-v5-1'])
    expect(recovered.reconciliation.newerWebDispatchAuditCount).toBe(1)

    // Verify restored SQLite opens cleanly under old v4 binary AND preserves device & participant revocations!
    const ctxRestored = new Context()
    await ctxRestored.plugin(Storage)
    const dbRestored = new SqliteStorageBackend({ path: restoredPath, journalMode: 'wal' })
    const unregRestored = ctxRestored.storage.backend.register('sqlite:restored', dbRestored)
    const facRestored = new DomainFacility(ctxRestored, { backend: 'sqlite:restored', routes: {} })
    const domRestored = await facRestored.open(v4Spec)
    expect(domRestored.table('org_devices').get('dev-1')?.status).toBe('revoked')
    expect(domRestored.table('feishu_participants').get('grant-1')?.status).toBe('revoked')
    await facRestored.closeAll()
    await dbRestored.close()
    unregRestored()
    await ctxRestored.fiber.dispose()

    // Verify carry-forward ledger digest is authentic on disk.
    const ledgerText = await readFile(recovered.carryForwardLedgerPath, 'utf8')
    expect(createHash('sha256').update(ledgerText, 'utf8').digest('hex')).toBe(recovered.carryForwardLedgerSha256)
    expect(ledgerText).toContain('op-v5-disable')
  })
})

describe('Phase A: Live runtime web adapter, provider spies, audience isolation, audit redaction, & reasoningEffort', () => {
  it('enforces honest runtime inventory, explicit commands, provider spies, concurrent revocation, audienceScope, two-group isolation, redacted audit, and reasoningEffort', async () => {
    const root = await makeTempDir('dsh-phase-a-runtime-')
    const stateDir = join(root, 'state')
    const sessionsDir = join(root, 'sessions')
    const cwdDir = join(root, 'cwd')
    const ws = join(root, 'ws')
    const socketPath = join(root, 'tenant.sock')
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(sessionsDir, { recursive: true }),
      mkdir(cwdDir, { recursive: true, mode: 0o700 }),
      mkdir(ws, { recursive: true }),
    ])
    await chmod(stateDir, 0o700)
    await chmod(cwdDir, 0o700)
    await writeFile(join(ws, 'guidelines.md'), '# Policy\nNo internal secrets in web queries.\n')

    const cert = await generateSelfSignedCert(root)
    const registerPath = join(root, 'admin-register.json')
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-rt',
      organizationName: 'Runtime Org',
      firstAdmin: {
        memberId: 'admin-1',
        displayName: 'Host Admin',
        sshPrincipal: 'admin-1@host',
        authorizedProjects: ['proj-a'],
      },
      hostActor: 'it-root',
    })

    // Local HTTP fixture server for SSRF test (127.0.0.1 is non-public and MUST be blocked by HttpFetchProvider!).
    const localHttp = createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('INTERNAL_LOOPBACK_SECRET')
    })
    await new Promise<void>(resolve => localHttp.listen(0, '127.0.0.1', resolve))
    const localAddr = localHttp.address() as { port: number }
    cleanups.push(() => new Promise<void>((resolve) => { localHttp.close(() => { resolve() }) }))

    // Scripted LLM adapter capturing observed tools, reasoningEffort, and executing scripted tool calls!
    const observedCalls: Array<{
      readonly prompt: string
      readonly tools: readonly string[]
      readonly reasoningEffort: string | undefined
    }> = []
    let nextScript: (turn: number, lastToolResults: readonly string[]) => Array<
      | { readonly kind: 'text'; readonly text: string }
      | { readonly kind: 'tool'; readonly id: string; readonly name: string; readonly args: Record<string, unknown> }
    > = () => [{ kind: 'text', text: 'OK' }]

    class ScriptedPhaseAAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        if (model === 'deepseek-reasoner') {
          return Promise.resolve({
            provider,
            id: model,
            name: 'DeepSeek Reasoner',
            reasoning: {
              efforts: [
                { id: ReasoningEffortId('low'), name: 'Low' },
                { id: ReasoningEffortId('high'), name: 'High' },
              ],
              defaultEffort: ReasoningEffortId('low'),
            },
          })
        }
        return Promise.resolve({ provider, id: model, name: 'DeepSeek Flash' })
      }

      async *stream(config: GenerateOptions): AsyncIterable<StreamChunk> {
        const userText = config.messages
          .filter(m => m.role === 'user')
          .flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text))
          .join('\n')
        const toolResults = config.messages
          .filter(m => m.role === 'tool')
          .flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text))
        const turnIndex = config.messages.filter(m => m.role === 'assistant').length
        observedCalls.push({
          prompt: userText,
          tools: (config.tools ?? []).map(t => t.name).sort(),
          reasoningEffort: config.reasoningEffort,
        })
        const actions = nextScript(turnIndex, toolResults)
        let idx = 0
        let hadTool = false
        for (const action of actions) {
          if (action.kind === 'tool') {
            hadTool = true
            const callId = ToolCallId(action.id)
            const argJson = JSON.stringify(action.args)
            yield { type: 'block-start', index: idx, blockType: 'tool-call' }
            yield { type: 'tool-call-delta', index: idx, id: callId, name: action.name, argumentsDelta: argJson }
            yield { type: 'block-end', index: idx, block: { type: 'tool-call', id: callId, name: action.name, arguments: argJson } }
          } else {
            yield { type: 'block-start', index: idx, blockType: 'text' }
            yield { type: 'text-delta', index: idx, text: action.text }
            yield { type: 'block-end', index: idx, block: { type: 'text', text: action.text } }
          }
          idx += 1
        }
        yield { type: 'finish', reason: { kind: hadTool ? 'tool-calls' : 'stop' } }
      }
    }

    const searchSpy = vi.fn(async (req: { readonly query: string; readonly originalQuestion?: string }) => ({
      sources: [
        { url: 'https://example.org/climate-2026', title: 'Climate 2026', snippet: 'Verified public summary.' },
      ],
      truncated: false,
      queryEcho: req.query,
    }))
    const realHttpFetch = new HttpFetchProvider({
      maxResponseBytes: 1_048_576,
      maxBodyChars: 100_000,
      timeoutMs: 10_000,
      maxRedirects: 3,
      userAgent: 'dsh-phase-a-test/1.0',
    })
    const fetchSpy = vi.fn(async (req: { readonly url: string }) => {
      // Delegate loopback URLs to real HttpFetchProvider to prove SSRF denial!
      if (req.url.startsWith('http://127.0.0.1:')) {
        return realHttpFetch.fetch(req)
      }
      return {
        url: req.url,
        finalUrl: req.url,
        statusCode: 200,
        contentType: 'text/plain',
        body: { kind: 'text' as const, content: 'PUBLIC_PAGE_CONTENT_OK' },
        truncated: false,
      }
    })

    const spySearchProvider: WebSearchProvider = {
      id: 'deepseek-search-api',
      available: () => true,
      inspectReadiness: () => ({
        configured: true,
        credentialRequired: true,
        credentialPresent: true,
        credentialRef: 'DEEPSEEK_WEB_SEARCH_API_KEY',
      }),
      search: async (req) => {
        const res = await searchSpy(req)
        return { sources: res.sources, truncated: res.truncated }
      },
    }
    const spyFetchProvider: WebFetchProvider = {
      id: 'http',
      available: () => true,
      inspectReadiness: () => ({
        configured: true,
        credentialRequired: false,
        credentialPresent: true,
      }),
      fetch: req => fetchSpy(req),
    }

    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx)
    registerPilotTools(ctx)
    ctx.llm.registerAdapter(['deepseek-official'], new ScriptedPhaseAAdapter())
    await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(Storage)
    const routeSocketPath = join(root, 'ingress-route.sock')
    const routeSqlite = new SqliteStorageBackend({ path: join(root, 'ingress-routes.sqlite'), journalMode: 'wal' })
    const unregRoute = ctx.storage.backend.register('sqlite:rt-route', routeSqlite)
    const routeFacility = new DomainFacility(ctx, { backend: 'sqlite:rt-route', routes: {} })
    const routeStore = new IngressDeploymentRouteStore(await routeFacility.open(ingressDeploymentRouteDomainSpec))
    await routeStore.ensureTenantSeed({ tenantId: 'tenant-rt', revisionId: 'rev-0', ingressEnabled: false })
    const routeServer = new IngressRouteIpcServer(routeSocketPath, 'tenant-rt', routeStore)
    await routeServer.listen()
    cleanups.push(async () => {
      await routeServer.close().catch(() => undefined)
      await routeFacility.closeAll().catch(() => undefined)
      await routeSqlite.close().catch(() => undefined)
      unregRoute()
    })
    await ctx.plugin(WebRuntime, { searchProvider: 'deepseek-search-api', fetchProvider: 'http' })
    await ctx.plugin(toolWeb, { search: true, fetch: true, searchMaxQueries: 1 })
    ctx.web.registerSearchProvider(spySearchProvider)
    ctx.web.registerFetchProvider(spyFetchProvider)
    await ctx.plugin(runtimePlugin, {
      tenantId: 'tenant-rt',
      operatorIds: ['op-1'],
      stateDirectory: stateDir,
      cwd: cwdDir,
      socketPath,
      resident: true,
      maxActiveDeliveries: 2,
      modelSelection: ROUTE,
      adminTls: {
        host: '127.0.0.1',
        port: 0,
        certPath: cert.certPath,
        keyPath: cert.keyPath,
        adminRegisterPath: registerPath,
        organizationName: 'Runtime Org',
        authorizedProjects: ['proj-a'],
        availableModelRoutes: [ROUTE, ROUTE_WITH_REASONING],
        provisionedModelCredentialRefs: ['cred-deepseek-prod'],
        ingressRouteSocketPath: routeSocketPath,
      },
    })
    const addr = ctx.get('imAdminTlsAddress')!
    const store = ctx.get('imCloudDeployment')!
    const adminClient = new RemoteResidentAdminClient({
      endpointUrl: `https://${addr.host}:${addr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const ipc = new TenantIpcClient({
      socketPath,
      ingressId: 'test-ingress',
      targetTenantId: 'tenant-rt',
      workspaceId: cwdDir,
    })
    await ipc.connect()
    cleanups.push(async () => {
      await ipc.close().catch(() => undefined)
      await ctx.fiber.dispose().catch(() => undefined)
    })

    // 1. Honest runtime inventory: pilot + ready web tools advertised; standing teams empty (no provisioner!).
    const probed = await adminClient.probeCapabilities()
    expect(probed.capabilities.installedTools).toEqual(expect.arrayContaining(['ask_user_question', 'read', 'write', 'edit', 'web_search', 'web_fetch']))
    expect(probed.capabilities.supportedStandingTeams).toEqual([])

    const auth = await setupAdminAndMember(store, adminClient, registerPath, 'tenant-rt')

    // 2. Direct agentless web call MUST be denied by resident adapter with 0 provider calls!
    await expect(ctx.web.search({ query: 'agentless leak' })).rejects.toMatchObject({ code: 'WEB_AUTHORIZATION_DENIED' })
    await expect(ctx.web.fetch({ url: 'https://example.org' })).rejects.toMatchObject({ code: 'WEB_AUTHORIZATION_DENIED' })
    expect(searchSpy).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()

    // 3. Publish and activate rev-1 (narrow scope with ALICE; private search+fetch, group OFF; model with reasoningEffort).
    const derived = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE_PROFILE },
      tenantId: 'tenant-rt',
      projectCode: 'proj-a',
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      groupReadablePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE_WITH_REASONING,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: probed.capabilities,
      webReadiness: (await adminClient.probeWebReadiness())!.webReadiness,
      webGrants: { private: { search: true, fetch: true }, group: { search: false, fetch: false } },
      desiredAudience: { dmMode: 'verified_grant_only', readers: [ALICE], approvers: [ALICE] },
    })
    const sub = await adminClient.submitPublicationRequest(auth.memberDeviceToken, {
      submissionRequestId: 'sub-rt-1',
      manifest: derived.manifest,
      files: derived.files,
      audienceScope: 'narrow',
      includeCapabilityDetails: true,
    })
    await adminClient.decidePublicationRequest(auth.adminSessionToken, {
      requestId: sub.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: sub.request.candidateRevisionId,
      expectedManifestDigest: sub.request.manifestDigest,
      expectedAudienceDigest: sub.request.requestedAudienceDigest,
      expectedAudienceScope: sub.request.audienceScope,
      autoActivate: true,
      enableIngress: true,
      includeCapabilityDetails: true,
    })
    const activeGen = store.currentActiveState().generation

    const waitDelivery = async (deliveryKey: string) => {
      for (let i = 0; i < 80; i++) {
        const res = await ipc.getDelivery(deliveryKey)
        if (res.reconciliation.state !== 'admitted') return res.reconciliation
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      throw new Error(`Timed out waiting for ${deliveryKey}`)
    }

    // 4. Unauthorized sender (OUTSIDER, ingress binding alone, NO static TaskAuthority) MUST be rejected!
    const outsiderKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: ALICE.appId, tenantId: ALICE.tenantId, chatId: 'dm_outsider',
      chatType: 'p2p', senderId: OUTSIDER.value, eventId: 'evt-outsider-1',
    })
    await expect(ipc.submitDelivery({
      deliveryKey: outsiderKey,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: '搜索公开网页：公开信息',
      sessionId: null,
      deploymentGeneration: activeGen,
    })).rejects.toThrow()
    expect(searchSpy).not.toHaveBeenCalled()

    // 5. Unstructured prompt from ALICE: model tries web_search -> DENIED (0 provider calls),
    //    prompt carries guidance, and reasoningEffort='high' is forwarded.
    observedCalls.length = 0
    nextScript = turn => (turn === 0
      ? [{ kind: 'tool', id: 'call_unstruct', name: 'web_search', args: { queries: ['今日新闻'] } }]
      : [{ kind: 'text', text: '请使用显式指令：搜索公开网页：<关键词>' }])
    const unstructKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: ALICE.appId, tenantId: ALICE.tenantId, chatId: 'dm_alice',
      chatType: 'p2p', senderId: ALICE.value, eventId: 'evt-unstruct-1',
    })
    await ipc.submitDelivery({
      deliveryKey: unstructKey,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: '帮我查一下今天的新闻',
      sessionId: null,
      deploymentGeneration: activeGen,
    })
    const unstructDone = await waitDelivery(unstructKey)
    expect(unstructDone.state).toBe('completed')
    expect(searchSpy).not.toHaveBeenCalled()
    expect(observedCalls[0]?.tools).toEqual(expect.arrayContaining(['web_search', 'web_fetch']))
    expect(observedCalls[0]?.reasoningEffort).toBe('high')
    expect(observedCalls[0]?.prompt).toContain('搜索公开网页：')

    // 6. Permitted explicit search command + same-task search-result URL fetch succeeds, while changed query & unreturned URL are DENIED!
    nextScript = (turn) => {
      if (turn === 0) {
        return [
          { kind: 'tool', id: 'c_bad_query', name: 'web_search', args: { queries: ['篡改后的关键词'] } },
          { kind: 'tool', id: 'c_ok_search', name: 'web_search', args: { queries: ['气候 2026'] } },
        ]
      }
      if (turn === 1) {
        return [
          { kind: 'tool', id: 'c_bad_url', name: 'web_fetch', args: { url: 'https://evil.example/other' } },
          { kind: 'tool', id: 'c_ok_url', name: 'web_fetch', args: { url: 'https://example.org/climate-2026' } },
        ]
      }
      return [{ kind: 'text', text: '结论见 [Climate 2026](https://example.org/climate-2026)' }]
    }
    const searchKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: ALICE.appId, tenantId: ALICE.tenantId, chatId: 'dm_alice',
      chatType: 'p2p', senderId: ALICE.value, eventId: 'evt-search-ok-1',
    })
    await ipc.submitDelivery({
      deliveryKey: searchKey,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: '搜索公开网页：  气候   2026 ',
      sessionId: null,
      deploymentGeneration: activeGen,
    })
    const searchDone = await waitDelivery(searchKey)
    expect(searchDone.state).toBe('completed')
    expect(searchSpy).toHaveBeenCalledTimes(1)
    expect(searchSpy).toHaveBeenCalledWith(expect.objectContaining({ query: '气候 2026' }))
    expect(searchSpy.mock.calls[0]?.[0]?.originalQuestion).toBeUndefined()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://example.org/climate-2026' }))

    // Settle result with Feishu provider message ID and verify redacted web_dispatch_audit correlation!
    await ipc.settleResult({
      deliveryKey: searchKey,
      outcome: 'confirmed',
      messageId: 'om_feishu_receipt_123',
      purpose: 'result',
    })
    const auditRows = store.listWebDispatchAudit()
    expect(auditRows.length).toBeGreaterThanOrEqual(2)
    const dispatchedSearch = auditRows.find(r => r.deliveryKey === searchKey && r.capability === 'web_search' && r.outcome === 'dispatched')
    expect(dispatchedSearch).toBeDefined()
    expect(dispatchedSearch?.employeeId).toBe(EMPLOYEE_PROFILE.id)
    expect(dispatchedSearch?.revisionId).toBe(sub.revision.revisionId)
    expect(dispatchedSearch?.destination).toBe('dm_alice')
    expect(dispatchedSearch?.settlementStatus).toBe('sent')
    expect(dispatchedSearch?.providerMessageId).toBe('om_feishu_receipt_123')
    // Zero query, URL, prompt, or body leakage in audit records!
    const serializedAudit = JSON.stringify(auditRows)
    expect(serializedAudit).not.toContain('气候')
    expect(serializedAudit).not.toContain('example.org')
    expect(serializedAudit).not.toContain('PUBLIC_PAGE_CONTENT_OK')
    expect(serializedAudit).not.toContain('篡改后的关键词')

    // 7. Cross-task permit reuse attempt: Task 2 has no command permit and tries to fetch Task 1's returned URL -> DENIED (0 fetch calls)!
    fetchSpy.mockClear()
    nextScript = turn => (turn === 0
      ? [{ kind: 'tool', id: 'c_reuse', name: 'web_fetch', args: { url: 'https://example.org/climate-2026' } }]
      : [{ kind: 'text', text: '无法复用上一任务的网页许可' }])
    const reuseKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: ALICE.appId, tenantId: ALICE.tenantId, chatId: 'dm_alice',
      chatType: 'p2p', senderId: ALICE.value, eventId: 'evt-reuse-deny',
    })
    await ipc.submitDelivery({
      deliveryKey: reuseKey,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: '把刚才那个网页再读一遍',
      sessionId: null,
      deploymentGeneration: activeGen,
    })
    await waitDelivery(reuseKey)
    expect(fetchSpy).not.toHaveBeenCalled()

    // 8. SSRF non-public loopback URL denied by real HttpFetchProvider!
    nextScript = turn => (turn === 0
      ? [{ kind: 'tool', id: 'c_ssrf', name: 'web_fetch', args: { url: `http://127.0.0.1:${localAddr.port}/secret` } }]
      : [{ kind: 'text', text: '非公开地址已被拦截' }])
    const ssrfKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: ALICE.appId, tenantId: ALICE.tenantId, chatId: 'dm_alice',
      chatType: 'p2p', senderId: ALICE.value, eventId: 'evt-ssrf',
    })
    await ipc.submitDelivery({
      deliveryKey: ssrfKey,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: `读取公开网页：http://127.0.0.1:${localAddr.port}/secret`,
      sessionId: null,
      deploymentGeneration: activeGen,
    })
    const ssrfDone = await waitDelivery(ssrfKey)
    expect(ssrfDone.state).toBe('completed')
    expect(ssrfDone.state === 'completed' ? ssrfDone.resultText : '').not.toContain('INTERNAL_LOOPBACK_SECRET')

    // 9. Mid-flight revocation during provider call suppresses result reuse and final delivery!
    let triggerDisableInFlight = true
    searchSpy.mockImplementationOnce(async (req) => {
      if (triggerDisableInFlight) {
        triggerDisableInFlight = false
        await adminClient.disableEmployeeCapability(auth.adminSessionToken, {
          employeeId: EMPLOYEE_PROFILE.id,
          capability: 'web_search',
          audience: 'private',
          expectedAuthorizationSeq: store.currentAuthorizationSeq(),
          operationId: 'op-inflight-revoke',
          reason: 'mid-flight revoke',
        })
      }
      return {
        sources: [{ url: 'https://example.org/revoked-result', title: 'Revoked', snippet: 'Should be suppressed' }],
        truncated: false,
        queryEcho: req.query,
      }
    })
    nextScript = turn => (turn === 0
      ? [{ kind: 'tool', id: 'c_inflight', name: 'web_search', args: { queries: ['实时中断测试'] } }]
      : [{ kind: 'text', text: '不应该被投递的回复' }])
    const inflightKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: ALICE.appId, tenantId: ALICE.tenantId, chatId: 'dm_alice',
      chatType: 'p2p', senderId: ALICE.value, eventId: 'evt-inflight-revoke',
    })
    await ipc.submitDelivery({
      deliveryKey: inflightKey,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: '搜索公开网页：实时中断测试',
      sessionId: null,
      deploymentGeneration: activeGen,
    })
    const inflightDone = await waitDelivery(inflightKey)
    expect(inflightDone.state).toBe('failed')
    expect(store.listWebDispatchAudit().some(r => r.deliveryKey === inflightKey && r.outcome === 'suppressed_after_revocation')).toBe(true)
    const authRes = await ipc.authorizeResult({ deliveryKey: inflightKey, sessionId: null })
    expect(authRes.decision).toBe('deny')

    // 10. Same-person two-group isolation check: ALICE in Group G1 vs Group G2 (with group web_fetch granted on rev-2).
    const derivedGroup = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { ...EMPLOYEE_PROFILE, revision: 2 } },
      tenantId: 'tenant-rt',
      projectCode: 'proj-a',
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      groupReadablePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: probed.capabilities,
      webReadiness: (await adminClient.probeWebReadiness())!.webReadiness,
      webGrants: { private: { search: false, fetch: true }, group: { search: false, fetch: true } },
      desiredAudience: {
        dmMode: 'verified_grant_only',
        groupReadable: true,
        groupDeliveryPolicy: 'dm_only',
        readers: [ALICE, BOB],
        approvers: [ALICE],
      },
    })
    const subGroup = await adminClient.submitPublicationRequest(auth.memberDeviceToken, {
      submissionRequestId: 'sub-rt-group',
      manifest: derivedGroup.manifest,
      files: derivedGroup.files,
      audienceScope: 'narrow',
      includeCapabilityDetails: true,
    })
    await adminClient.decidePublicationRequest(auth.adminSessionToken, {
      requestId: subGroup.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: subGroup.request.candidateRevisionId,
      expectedManifestDigest: subGroup.request.manifestDigest,
      expectedAudienceDigest: subGroup.request.requestedAudienceDigest,
      expectedAudienceScope: subGroup.request.audienceScope,
      autoActivate: true,
      enableIngress: true,
      includeCapabilityDetails: true,
    })
    const groupGen = store.currentActiveState().generation
    // Bind Group G1 ONLY (Group G2 is NOT bound!).
    const beginBind = await adminClient.beginGroupBinding(auth.adminSessionToken, {
      appId: ALICE.appId,
      projectCode: 'proj-a',
      targetRevisionId: subGroup.revision.revisionId,
      authorizedSender: ALICE,
    })
    const captured = await store.consumeGroupBindingChallenge({
      appId: ALICE.appId,
      tenantId: ALICE.tenantId,
      chatId: 'oc_group_1',
      chatType: 'group',
      sender: ALICE,
      botMentioned: true,
      text: beginBind.code,
      eventId: 'evt-bind-g1',
    })
    expect(captured.matched).toBe(true)
    await adminClient.confirmGroupBinding(auth.adminSessionToken, {
      challengeId: beginBind.challenge.challengeId,
      botOpenId: 'ou_bot_1',
      recipientPolicy: 'group_reply',
      groupReadable: true,
      approvers: [ALICE],
    })
    const boundGen = store.currentActiveState().generation
    expect(boundGen).toBeGreaterThan(groupGen)

    // Same person ALICE in bound Group G1 succeeds; ALICE in unbound Group G2 is REJECTED (zero cross-group bleed!).
    fetchSpy.mockClear()
    nextScript = turn => (turn === 0
      ? [{ kind: 'tool', id: 'c_grp_fetch', name: 'web_fetch', args: { url: 'https://example.org/group-brief' } }]
      : [{ kind: 'text', text: '群内公开简报已完成' }])
    const g1Key = encodeIngressDeliveryKey({
      provider: 'feishu', appId: ALICE.appId, tenantId: ALICE.tenantId, chatId: 'oc_group_1',
      chatType: 'group', senderFamily: ALICE.family, senderId: ALICE.value, eventId: 'evt-g1-1',
    })
    await ipc.submitDelivery({
      deliveryKey: g1Key,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: '读取公开网页：https://example.org/group-brief',
      sessionId: null,
      deploymentGeneration: boundGen,
      groupAudience: {
        observedAt: new Date().toISOString(),
        complete: true,
        members: [personKey(ALICE)],
      },
    })
    const g1Done = await waitDelivery(g1Key)
    expect(g1Done.state).toBe('completed')
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    const g2Key = encodeIngressDeliveryKey({
      provider: 'feishu', appId: ALICE.appId, tenantId: ALICE.tenantId, chatId: 'oc_group_2',
      chatType: 'group', senderFamily: ALICE.family, senderId: ALICE.value, eventId: 'evt-g2-1',
    })
    await expect(ipc.submitDelivery({
      deliveryKey: g2Key,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: '读取公开网页：https://example.org/group-brief',
      sessionId: null,
      deploymentGeneration: boundGen,
      conversationHistory: [{ deliveryKey: g1Key, question: 'g1', reply: '群内公开简报已完成' }],
      groupAudience: {
        observedAt: new Date().toISOString(),
        complete: true,
        members: [personKey(ALICE)],
      },
    })).rejects.toThrow()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  }, 60_000)

  it('forwards exact bounded canonical query and URL to real search and fetch providers while denying mismatches and preserving audit/revocation', async () => {
    const root = await makeTempDir('pa-canon-')
    const stateDir = join(root, 'state')
    const sessionsDir = join(root, 'sessions')
    const cwdDir = join(root, 'cwd')
    const ws = join(root, 'emp-ws')
    const socketPath = join(root, 't.sock')
    const routeSocketPath = join(root, 'r.sock')
    const registerPath = join(root, 'admin-register.json')
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(sessionsDir, { recursive: true, mode: 0o700 }),
      mkdir(cwdDir, { recursive: true, mode: 0o700 }),
      mkdir(ws, { recursive: true, mode: 0o700 }),
    ])
    await chmod(stateDir, 0o700)
    await chmod(cwdDir, 0o700)
    await writeFile(join(ws, 'guidelines.md'), '# Guidelines\nUse exact canonical web arguments.\n')
    const cert = await generateSelfSignedCert(root)
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-canon',
      organizationName: 'Canonical Org',
      firstAdmin: {
        memberId: 'admin-1',
        displayName: 'Host Admin',
        sshPrincipal: 'admin-1@host',
        authorizedProjects: ['proj-a'],
      },
      hostActor: 'it-root',
    })

    // Local stub for real DeepSeekSearchApiProvider capturing exact wire JSON bodies (zero external network).
    const capturedSearchBodies: Array<Record<string, unknown>> = []
    const searchStub = createHttpServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/v1/tools/search') {
        res.statusCode = 404
        res.end('not found')
        return
      }
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer | string) => {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
      })
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        capturedSearchBodies.push(body)
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({
          results: [
            {
              url: 'HTTPS://EXAMPLE.ORG:443/climate-2026#anchor',
              title: 'Climate 2026',
              snippet: 'Canonical search result summary.',
              date: '2026-12-13',
            },
          ],
        }))
      })
    })
    await new Promise<void>((resolve) => { searchStub.listen(0, '127.0.0.1', () => { resolve() }) })
    cleanups.push(() => new Promise<void>((resolve) => { searchStub.close(() => { resolve() }) }))
    const stubAddr = searchStub.address()
    if (stubAddr === null || typeof stubAddr === 'string') throw new Error('expected TCP stub address')

    type Action =
      | { kind: 'tool'; id: string; name: string; args: Record<string, unknown> }
      | { kind: 'text'; text: string }
    let nextScript: (turn: number) => Action[] = () => [{ kind: 'text', text: 'done' }]

    class CanonicalScriptedAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({ provider, id: model, name: 'DeepSeek Flash' })
      }

      async *stream(config: GenerateOptions): AsyncIterable<StreamChunk> {
        const turnIndex = config.messages.filter(m => m.role === 'assistant').length
        const actions = nextScript(turnIndex)
        let idx = 0
        let hadTool = false
        for (const action of actions) {
          if (action.kind === 'tool') {
            hadTool = true
            const callId = ToolCallId(action.id)
            const argJson = JSON.stringify(action.args)
            yield { type: 'block-start', index: idx, blockType: 'tool-call' }
            yield { type: 'tool-call-delta', index: idx, id: callId, name: action.name, argumentsDelta: argJson }
            yield { type: 'block-end', index: idx, block: { type: 'tool-call', id: callId, name: action.name, arguments: argJson } }
          } else {
            yield { type: 'block-start', index: idx, blockType: 'text' }
            yield { type: 'text-delta', index: idx, text: action.text }
            yield { type: 'block-end', index: idx, block: { type: 'text', text: action.text } }
          }
          idx += 1
        }
        yield { type: 'finish', reason: { kind: hadTool ? 'tool-calls' : 'stop' } }
      }
    }

    // Real DeepSeekSearchApiProvider (sendOriginalQuestion omitted, matching im-service-bundle) + captured fetch boundary.
    const realSearchProvider = new DeepSeekSearchApiProvider(() => ({
      apiKey: 'test-key-local-stub',
      apiKeyEnv: credentialRef('DEEPSEEK_WEB_SEARCH_API_KEY'),
      baseURL: `http://127.0.0.1:${stubAddr.port}/v1/tools`,
      count: 10,
    }))
    const resolvedHostsByHttpFetch: string[] = []
    const httpFetchPrecheck = new HttpFetchProvider(
      {
        maxResponseBytes: 1_048_576,
        maxBodyChars: 100_000,
        timeoutMs: 10_000,
        maxRedirects: 3,
        userAgent: 'dsh-phase-a-canon-test/1.0',
      },
      // Non-network resolver: called ONLY after HttpFetchProvider.validateFetchUrl accepts req.url.
      (hostname) => {
        resolvedHostsByHttpFetch.push(hostname)
        return Promise.reject(new WebError(`non-network test stop for ${hostname}`, 'WEB_BLOCKED_URL'))
      },
    )
    const capturedFetchUrls: string[] = []
    const fetchSpy = vi.fn(async (req: { readonly url: string }) => {
      capturedFetchUrls.push(req.url)
      // Verify real HttpFetchProvider.validateFetchUrl accepts the dispatched request.url without WEB_INVALID_URL.
      await expect(httpFetchPrecheck.fetch(req)).rejects.toMatchObject({ code: 'WEB_BLOCKED_URL' })
      return {
        url: req.url,
        statusCode: 200,
        body: { kind: 'text' as const, content: 'CANONICAL_PAGE_OK' },
        truncated: false,
      }
    })
    const spyFetchProvider: WebFetchProvider = {
      id: 'http',
      available: () => true,
      inspectReadiness: () => ({
        configured: true,
        credentialRequired: false,
        credentialPresent: true,
      }),
      fetch: req => fetchSpy(req),
    }

    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx)
    registerPilotTools(ctx)
    ctx.llm.registerAdapter(['deepseek-official'], new CanonicalScriptedAdapter())
    await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(Storage)
    const routeSqlite = new SqliteStorageBackend({ path: join(root, 'ingress-routes.sqlite'), journalMode: 'wal' })
    const unregRoute = ctx.storage.backend.register('sqlite:canon-route', routeSqlite)
    const routeFacility = new DomainFacility(ctx, { backend: 'sqlite:canon-route', routes: {} })
    const routeStore = new IngressDeploymentRouteStore(await routeFacility.open(ingressDeploymentRouteDomainSpec))
    await routeStore.ensureTenantSeed({ tenantId: 'tenant-canon', revisionId: 'rev-0', ingressEnabled: false })
    const routeServer = new IngressRouteIpcServer(routeSocketPath, 'tenant-canon', routeStore)
    await routeServer.listen()
    cleanups.push(async () => {
      await routeServer.close().catch(() => undefined)
      await routeFacility.closeAll().catch(() => undefined)
      await routeSqlite.close().catch(() => undefined)
      unregRoute()
    })
    await ctx.plugin(WebRuntime, { searchProvider: 'deepseek-search-api', fetchProvider: 'http' })
    await ctx.plugin(toolWeb, { search: true, fetch: true, searchMaxQueries: 1 })
    ctx.web.registerSearchProvider(realSearchProvider)
    ctx.web.registerFetchProvider(spyFetchProvider)
    await ctx.plugin(runtimePlugin, {
      tenantId: 'tenant-canon',
      operatorIds: ['op-1'],
      stateDirectory: stateDir,
      cwd: cwdDir,
      socketPath,
      resident: true,
      maxActiveDeliveries: 2,
      modelSelection: ROUTE,
      adminTls: {
        host: '127.0.0.1',
        port: 0,
        certPath: cert.certPath,
        keyPath: cert.keyPath,
        adminRegisterPath: registerPath,
        organizationName: 'Canonical Org',
        authorizedProjects: ['proj-a'],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-deepseek-prod'],
        ingressRouteSocketPath: routeSocketPath,
      },
    })
    const addr = ctx.get('imAdminTlsAddress')!
    const store = ctx.get('imCloudDeployment')!
    const adminClient = new RemoteResidentAdminClient({
      endpointUrl: `https://${addr.host}:${addr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const ipc = new TenantIpcClient({
      socketPath,
      ingressId: 'test-ingress',
      targetTenantId: 'tenant-canon',
      workspaceId: cwdDir,
    })
    await ipc.connect()
    cleanups.push(async () => {
      await ipc.close().catch(() => undefined)
      await ctx.fiber.dispose().catch(() => undefined)
    })

    const probed = await adminClient.probeCapabilities()
    const auth = await setupAdminAndMember(store, adminClient, registerPath, 'tenant-canon')
    const derived = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE_PROFILE },
      tenantId: 'tenant-canon',
      projectCode: 'proj-a',
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      groupReadablePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: probed.capabilities,
      webReadiness: (await adminClient.probeWebReadiness())!.webReadiness,
      webGrants: { private: { search: true, fetch: true }, group: { search: false, fetch: false } },
      desiredAudience: { dmMode: 'verified_grant_only', readers: [ALICE], approvers: [ALICE] },
    })
    const sub = await adminClient.submitPublicationRequest(auth.memberDeviceToken, {
      submissionRequestId: 'sub-canon-1',
      manifest: derived.manifest,
      files: derived.files,
      audienceScope: 'narrow',
      includeCapabilityDetails: true,
    })
    await adminClient.decidePublicationRequest(auth.adminSessionToken, {
      requestId: sub.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: sub.request.candidateRevisionId,
      expectedManifestDigest: sub.request.manifestDigest,
      expectedAudienceDigest: sub.request.requestedAudienceDigest,
      expectedAudienceScope: sub.request.audienceScope,
      autoActivate: true,
      enableIngress: true,
      includeCapabilityDetails: true,
    })
    const activeGen = store.currentActiveState().generation

    const waitCanonicalDelivery = async (deliveryKey: string) => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const ack = await ipc.getDelivery(deliveryKey)
        if (ack.reconciliation.state !== 'admitted') return ack.reconciliation
        await new Promise<void>((resolve) => { setTimeout(resolve, 20) })
      }
      throw new Error(`Timed out waiting for canonical test delivery ${deliveryKey}`)
    }

    // 1. Padded over-256 search query + padded/fragment/uppercase search-result fetch URL:
    //    both providers MUST receive the exact bounded canonical argument.
    const paddedQuery = `气候${' '.repeat(300)}2026`
    expect(paddedQuery.length).toBeGreaterThan(256)
    const paddedResultUrl = `${' '.repeat(2100)}HTTPS://EXAMPLE.ORG:443/climate-2026#different-frag  `
    expect(paddedResultUrl.length).toBeGreaterThan(2048)
    nextScript = (turn) => {
      if (turn === 0) {
        return [{ kind: 'tool', id: 'c_pad_search', name: 'web_search', args: { queries: [paddedQuery] } }]
      }
      if (turn === 1) {
        return [{ kind: 'tool', id: 'c_pad_fetch', name: 'web_fetch', args: { url: paddedResultUrl } }]
      }
      return [{ kind: 'text', text: '规范化搜索与读取完成' }]
    }
    const padKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: ALICE.appId, tenantId: ALICE.tenantId, chatId: 'dm_alice',
      chatType: 'p2p', senderId: ALICE.value, eventId: 'evt-canon-padded-1',
    })
    await ipc.submitDelivery({
      deliveryKey: padKey,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: '搜索公开网页：  气候   2026 ',
      sessionId: null,
      deploymentGeneration: activeGen,
    })
    expect((await waitCanonicalDelivery(padKey)).state).toBe('completed')
    expect(capturedSearchBodies).toEqual([
      { query: '气候 2026', count: 8, need_content: false },
    ])
    expect(Array.from(String(capturedSearchBodies[0]?.query)).length).toBeLessThanOrEqual(256)
    expect('ori_question' in (capturedSearchBodies[0] ?? {})).toBe(false)
    expect(capturedFetchUrls).toEqual(['https://example.org/climate-2026'])
    expect(capturedFetchUrls[0]!.length).toBeLessThanOrEqual(2048)
    expect(resolvedHostsByHttpFetch).toEqual(['example.org'])

    await ipc.settleResult({
      deliveryKey: padKey,
      outcome: 'confirmed',
      messageId: 'om_canon_receipt_1',
      purpose: 'result',
    })
    const padAudit = store.listWebDispatchAudit().filter(r => r.deliveryKey === padKey)
    expect(padAudit.some(r => r.capability === 'web_search' && r.outcome === 'dispatched' && r.settlementStatus === 'sent' && r.providerMessageId === 'om_canon_receipt_1')).toBe(true)
    expect(padAudit.some(r => r.capability === 'web_fetch' && r.outcome === 'dispatched' && r.settlementStatus === 'sent' && r.providerMessageId === 'om_canon_receipt_1')).toBe(true)

    // 2. Ordinary literal search query and denied search mismatches (0 wire calls on mismatches).
    capturedSearchBodies.length = 0
    nextScript = (turn) => {
      if (turn === 0) {
        return [
          { kind: 'tool', id: 'c_diff', name: 'web_search', args: { queries: ['气候 2027'] } },
          { kind: 'tool', id: 'c_flag', name: 'web_search', args: { queries: ['气候 2026 --extra'] } },
          { kind: 'tool', id: 'c_multi', name: 'web_search', args: { queries: ['气候 2026\nsecond'] } },
          { kind: 'tool', id: 'c_long', name: 'web_search', args: { queries: ['a'.repeat(257)] } },
          { kind: 'tool', id: 'c_exact', name: 'web_search', args: { queries: ['气候 2026'] } },
        ]
      }
      return [{ kind: 'text', text: '仅执行了获准关键词' }]
    }
    const ordSearchKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: ALICE.appId, tenantId: ALICE.tenantId, chatId: 'dm_alice',
      chatType: 'p2p', senderId: ALICE.value, eventId: 'evt-canon-search-ord-1',
    })
    await ipc.submitDelivery({
      deliveryKey: ordSearchKey,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: '搜索公开网页：气候 2026',
      sessionId: null,
      deploymentGeneration: activeGen,
    })
    expect((await waitCanonicalDelivery(ordSearchKey)).state).toBe('completed')
    expect(capturedSearchBodies).toEqual([
      { query: '气候 2026', count: 8, need_content: false },
    ])
    const deniedSearchAudits = store.listWebDispatchAudit().filter(r => r.deliveryKey === ordSearchKey && r.outcome === 'denied')
    expect(deniedSearchAudits.length).toBe(4)

    // 3. Explicit fetch command: noncanonical URL (whitespace/uppercase/default port/fragment) and ordinary URL
    //    both forward the canonical URL, while mismatched/credentialed/non-HTTP/over-length URLs are denied.
    capturedFetchUrls.length = 0
    nextScript = (turn) => {
      if (turn === 0) {
        return [
          { kind: 'tool', id: 'c_url_diff', name: 'web_fetch', args: { url: 'https://example.org/other' } },
          { kind: 'tool', id: 'c_url_cred', name: 'web_fetch', args: { url: 'https://user:pass@example.org/brief' } },
          { kind: 'tool', id: 'c_url_file', name: 'web_fetch', args: { url: 'file:///etc/passwd' } },
          { kind: 'tool', id: 'c_url_long', name: 'web_fetch', args: { url: `https://example.org/${'中'.repeat(300)}` } },
          { kind: 'tool', id: 'c_url_noncanon', name: 'web_fetch', args: { url: '  HTTPS://EXAMPLE.ORG:443/brief#section  ' } },
        ]
      }
      return [{ kind: 'text', text: '仅读取了获准规范链接' }]
    }
    const noncanonFetchKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: ALICE.appId, tenantId: ALICE.tenantId, chatId: 'dm_alice',
      chatType: 'p2p', senderId: ALICE.value, eventId: 'evt-canon-fetch-1',
    })
    await ipc.submitDelivery({
      deliveryKey: noncanonFetchKey,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: '读取公开网页：HTTPS://EXAMPLE.ORG:443/brief#top',
      sessionId: null,
      deploymentGeneration: activeGen,
    })
    expect((await waitCanonicalDelivery(noncanonFetchKey)).state).toBe('completed')
    expect(capturedFetchUrls).toEqual(['https://example.org/brief'])
    const deniedFetchAudits = store.listWebDispatchAudit().filter(r => r.deliveryKey === noncanonFetchKey && r.outcome === 'denied')
    expect(deniedFetchAudits.length).toBe(4)

    capturedFetchUrls.length = 0
    nextScript = turn => (turn === 0
      ? [{ kind: 'tool', id: 'c_url_ord', name: 'web_fetch', args: { url: 'https://example.org/brief' } }]
      : [{ kind: 'text', text: '普通链接读取完成' }])
    const ordFetchKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: ALICE.appId, tenantId: ALICE.tenantId, chatId: 'dm_alice',
      chatType: 'p2p', senderId: ALICE.value, eventId: 'evt-canon-fetch-ord-1',
    })
    await ipc.submitDelivery({
      deliveryKey: ordFetchKey,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: '读取公开网页：https://example.org/brief',
      sessionId: null,
      deploymentGeneration: activeGen,
    })
    expect((await waitCanonicalDelivery(ordFetchKey)).state).toBe('completed')
    expect(capturedFetchUrls).toEqual(['https://example.org/brief'])

    // 4. Audit redaction holds across all canonical and denied records, and capability revocation still blocks padded queries.
    const serializedAudit = JSON.stringify(store.listWebDispatchAudit())
    expect(serializedAudit).not.toContain('气候')
    expect(serializedAudit).not.toContain('example.org')
    expect(serializedAudit).not.toContain('CANONICAL_PAGE_OK')

    await adminClient.disableEmployeeCapability(auth.adminSessionToken, {
      employeeId: EMPLOYEE_PROFILE.id,
      capability: 'web_search',
      audience: 'private',
      expectedAuthorizationSeq: store.currentAuthorizationSeq(),
      operationId: 'op-canon-disable-search',
      reason: 'revoke after canonical check',
    })
    capturedSearchBodies.length = 0
    nextScript = turn => (turn === 0
      ? [{ kind: 'tool', id: 'c_revoked_pad', name: 'web_search', args: { queries: [paddedQuery] } }]
      : [{ kind: 'text', text: '能力已停用' }])
    const revokedKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: ALICE.appId, tenantId: ALICE.tenantId, chatId: 'dm_alice',
      chatType: 'p2p', senderId: ALICE.value, eventId: 'evt-canon-revoked-1',
    })
    await ipc.submitDelivery({
      deliveryKey: revokedKey,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: '搜索公开网页：  气候   2026 ',
      sessionId: null,
      deploymentGeneration: activeGen,
    })
    await waitCanonicalDelivery(revokedKey)
    expect(capturedSearchBodies).toHaveLength(0)
  }, 60_000)
})

describe('Phase A: Post-provider-completion capability recheck across reply-ready, queued/outbox, restart, allowed, and uncoupled controls', () => {
  it('suppresses revoked deliveries in reply-ready and queued/outbox windows across restart while preserving allowed and uncoupled controls', async () => {
    const root = await makeTempDir('pa-pd-')
    const stateDir = join(root, 'state')
    const sessionsDir = join(root, 'sessions')
    const cwdDir = join(root, 'cwd')
    const empWs = join(root, 'emp-ws')
    const socketPath = join(root, 't.sock')
    const routeSocketPath = join(root, 'r.sock')
    const registerPath = join(root, 'admin-register.json')
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(sessionsDir, { recursive: true, mode: 0o700 }),
      mkdir(cwdDir, { recursive: true, mode: 0o700 }),
      mkdir(empWs, { recursive: true, mode: 0o700 }),
    ])
    await chmod(stateDir, 0o700)
    await chmod(cwdDir, 0o700)
    await writeFile(join(empWs, 'guidelines.md'), '# Guidelines\nCite verified public sources.\n')
    const cert = await generateSelfSignedCert(root)
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-post',
      organizationName: 'Post Recheck Org',
      firstAdmin: {
        memberId: 'admin-1',
        displayName: 'Admin One',
        sshPrincipal: 'admin-1@host',
        authorizedProjects: ['proj-a'],
      },
      hostActor: 'root',
    })

    // Shared durable ingress route coordinator across resident restarts.
    const routeCtx = new Context()
    await routeCtx.plugin(Storage)
    const routeSqlite = new SqliteStorageBackend({ path: join(root, 'ingress-routes.sqlite'), journalMode: 'wal' })
    const unregRoute = routeCtx.storage.backend.register('sqlite:post-route', routeSqlite)
    const routeFacility = new DomainFacility(routeCtx, { backend: 'sqlite:post-route', routes: {} })
    const routeStore = new IngressDeploymentRouteStore(await routeFacility.open(ingressDeploymentRouteDomainSpec))
    await routeStore.ensureTenantSeed({ tenantId: 'tenant-post', revisionId: 'rev-0', ingressEnabled: false })
    const routeServer = new IngressRouteIpcServer(routeSocketPath, 'tenant-post', routeStore)
    await routeServer.listen()
    cleanups.push(async () => {
      await routeServer.close().catch(() => undefined)
      await routeFacility.closeAll().catch(() => undefined)
      await routeSqlite.close().catch(() => undefined)
      unregRoute()
      await routeCtx.fiber.dispose().catch(() => undefined)
    })

    type TurnPlan = (
      turn: number,
    ) => Promise<
      | { readonly kind: 'tool'; readonly id: string; readonly name: string; readonly args: Record<string, unknown> }
      | { readonly kind: 'text'; readonly text: string }
    >
    let activePlan: TurnPlan = async () => ({ kind: 'text', text: 'ok' })

    class PostRecheckLlmAdapter extends LlmAdapter {
      override async *stream(config: GenerateOptions): AsyncIterable<StreamChunk> {
        const turn = config.messages.filter(m => m.role === 'assistant').length
        const step = await activePlan(turn)
        if (step.kind === 'tool') {
          const id = ToolCallId(step.id)
          const argJson = JSON.stringify(step.args)
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: 0, id, name: step.name, argumentsDelta: argJson }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: step.name, arguments: argJson } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: step.text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: step.text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const searchSpy = vi.fn(async (req: { readonly query: string }) => ({
      sources: [{ url: 'https://example.org/synthetic-source', title: `Hit: ${req.query}`, snippet: 'Synthetic snippet' }],
      truncated: false,
    }))
    const fetchSpy = vi.fn(async (req: { readonly url: string }) => ({
      url: req.url,
      statusCode: 200,
      body: { kind: 'text' as const, content: 'Synthetic page text' },
      truncated: false,
    }))

    interface BootedResident {
      readonly ctx: Context
      readonly store: CloudDeploymentStore
      readonly client: RemoteResidentAdminClient
      readonly ipc: TenantIpcClient
      readonly dispose: () => Promise<void>
    }

    const bootResident = async (): Promise<BootedResident> => {
      const ctx = new Context()
      await mountAgentLoopTestDependencies(ctx)
      for (const toolName of ['ask_user_question', 'read', 'write', 'edit'] as const) {
        if (ctx.tools.get(toolName) === undefined) {
          ctx.tools.register(defineTool({
            name: toolName,
            description: `stub ${toolName}`,
            parameters: { path: { type: 'string', description: 'path' } },
            output: { schema: { type: 'string' }, render: (_args, val) => [{ type: 'text', text: val }] },
            execute: () => Promise.resolve('OK'),
          }))
        }
      }
      ctx.llm.registerAdapter(['deepseek-official'], new PostRecheckLlmAdapter())
      await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      await ctx.plugin(WebRuntime, { searchProvider: 'deepseek-search-api', fetchProvider: 'http' })
      await ctx.plugin(toolWeb, { search: true, fetch: true, searchMaxQueries: 1 })
      ctx.web.registerSearchProvider({
        id: 'deepseek-search-api',
        available: () => true,
        inspectReadiness: () => ({
          configured: true,
          credentialRequired: true,
          credentialPresent: true,
          credentialRef: 'DEEPSEEK_WEB_SEARCH_API_KEY',
        }),
        search: searchSpy,
      })
      ctx.web.registerFetchProvider({
        id: 'http',
        available: () => true,
        inspectReadiness: () => ({ configured: true, credentialRequired: false, credentialPresent: true }),
        fetch: fetchSpy,
      })
      await ctx.plugin(runtimePlugin, {
        tenantId: 'tenant-post',
        workspaceId: 'ws-a',
        operatorIds: ['op-1'],
        stateDirectory: stateDir,
        cwd: cwdDir,
        useSystemdStdio: false,
        socketPath,
        resident: true,
        modelSelection: ROUTE,
        adminTls: {
          host: '127.0.0.1',
          port: 0,
          certPath: cert.certPath,
          keyPath: cert.keyPath,
          adminRegisterPath: registerPath,
          enforceRegisterPermissions: false,
          organizationName: 'Post Recheck Org',
          authorizedProjects: ['proj-a'],
          provisionedModelCredentialRefs: ['cred-1'],
          ingressRouteSocketPath: routeSocketPath,
        },
      })
      const store = ctx.get('imCloudDeployment') as CloudDeploymentStore
      const addr = ctx.get('imAdminTlsAddress') as { readonly host: string; readonly port: number }
      const client = new RemoteResidentAdminClient({
        endpointUrl: `https://127.0.0.1:${addr.port}`,
        caCertPem: cert.certPem,
        serverCertSha256: cert.sha256,
      })
      const ipc = new TenantIpcClient({
        ingressId: 'ingress-post',
        socketPath,
        targetTenantId: 'tenant-post',
        workspaceId: 'ws-a',
      })
      await ipc.connect()
      const dispose = async () => {
        await ipc.close().catch(() => undefined)
        await ctx.fiber.dispose().catch(() => undefined)
      }
      return { ctx, store, client, ipc, dispose }
    }

    let resident = await bootResident()
    cleanups.push(() => resident.dispose())

    // Enroll first admin & approve/activate an employee with both search + fetch enabled for private audience.
    const adminKeys = generateDeviceKeyPair()
    const begun = await resident.client.beginFirstAdminEnrollment({
      memberId: 'admin-1',
      deviceLabel: 'Admin Mac',
      publicKeyPem: adminKeys.publicKeyPem,
    })
    await resident.store.verifySshChallenge({
      tenantId: 'tenant-post',
      challengeId: begun.challengeId,
      nonce: begun.nonce,
      memberId: 'admin-1',
      deviceId: begun.deviceId,
      publicKeyFingerprint: adminKeys.publicKeyFingerprint,
      verifiedSshPrincipal: 'admin-1@host',
      sshKeyKind: 'admin_personal',
    })
    const firstAdmin = await resident.client.completeFirstAdminEnrollment({
      enrollmentId: begun.enrollmentId,
      challengeId: begun.challengeId,
      signatureBase64: signDeviceProof(adminKeys.privateKeyPem, begun.proofChallenge),
    })
    const deviceToken = firstAdmin.deviceToken
    const adminSessionToken = firstAdmin.adminSession.sessionToken

    const publishRevision = async (
      submissionId: string,
      revNum: number,
      webGrants: {
        readonly private: { readonly search: boolean; readonly fetch: boolean }
        readonly group: { readonly search: boolean; readonly fetch: boolean }
        readonly restore?: {
          readonly private?: { readonly search: boolean; readonly fetch: boolean }
          readonly group?: { readonly search: boolean; readonly fetch: boolean }
        }
      },
    ): Promise<number> => {
      const probed = await resident.client.probeCapabilities()
      const webReadiness = (await resident.client.probeWebReadiness())!.webReadiness
      const derived = await deriveCloudReleaseFromLocalAuthoring({
        source: {
          kind: 'employee',
          profile: {
            id: 'emp-post',
            name: 'Post Recheck Employee',
            responsibility: 'Synthetic public research',
            instructions: 'Use public web tools when explicitly commanded.',
            revision: revNum,
          },
        },
        tenantId: 'tenant-post',
        projectCode: 'proj-a',
        workspaceDir: empWs,
        selectedRelativePaths: ['guidelines.md'],
        guidelinesFile: 'guidelines.md',
        defaultModelRoute: ROUTE,
        defaultModelCredentialRef: 'cred-1',
        inventory: probed.capabilities,
        webReadiness,
        webGrants,
        desiredAudience: { dmMode: 'verified_grant_only', readers: [ALICE], approvers: [ALICE] },
      })
      const sub = await resident.client.submitPublicationRequest(deviceToken, {
        submissionRequestId: submissionId,
        manifest: derived.manifest,
        files: derived.files,
        audienceScope: 'narrow',
        includeCapabilityDetails: true,
      })
      await resident.client.decidePublicationRequest(adminSessionToken, {
        requestId: sub.request.requestId,
        decision: 'approve',
        expectedCandidateRevisionId: sub.request.candidateRevisionId,
        expectedManifestDigest: sub.request.manifestDigest,
        expectedAudienceDigest: sub.request.requestedAudienceDigest,
        expectedAudienceScope: sub.request.audienceScope,
        autoActivate: true,
        enableIngress: true,
        includeCapabilityDetails: true,
      })
      return resident.store.currentActiveState().generation
    }

    const waitDeliverySettled = async (deliveryKey: string) => {
      for (let i = 0; i < 80; i += 1) {
        const res = await resident.ipc.getDelivery(deliveryKey)
        if (res.reconciliation.state !== 'admitted') return res.reconciliation
        await new Promise(resolveWait => setTimeout(resolveWait, 25))
      }
      throw new Error(`Timed out waiting for ${deliveryKey}`)
    }

    const gen1 = await publishRevision('sub-post-1', 1, {
      private: { search: true, fetch: true },
      group: { search: false, fetch: false },
    })

    // 1. ALLOWED CONTROL: search completes, no disablement -> reply presented, send authorized, settled as 'sent'.
    activePlan = async turn => (turn === 0
      ? { kind: 'tool', id: 'c_allow_1', name: 'web_search', args: { queries: ['放行对照'] } }
      : { kind: 'text', text: '正常放行结果：https://example.org/synthetic-source' })
    const allowKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: ALICE.appId, tenantId: ALICE.tenantId, chatId: 'dm_alice_post',
      chatType: 'p2p', senderFamily: ALICE.family, senderId: ALICE.value, eventId: 'evt-allow-1',
    })
    await resident.ipc.submitDelivery({
      deliveryKey: allowKey,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: '搜索公开网页：放行对照',
      sessionId: null,
      deploymentGeneration: gen1,
    })
    const allowDelivery = await waitDeliverySettled(allowKey)
    expect(allowDelivery.state).toBe('completed')
    const allowAuth = await resident.ipc.authorizeResult({ deliveryKey: allowKey, sessionId: null })
    expect(allowAuth.decision).toBe('allow')
    await resident.ipc.settleResult({ deliveryKey: allowKey, outcome: 'confirmed', messageId: 'om_allow_1', purpose: 'result' })
    const allowAudit = resident.store.listWebDispatchAudit().find(r => r.deliveryKey === allowKey)
    expect(allowAudit).toMatchObject({
      outcome: 'dispatched',
      settlementStatus: 'sent',
      providerMessageId: 'om_allow_1',
    })

    // 2. UNCOUPLED-CAPABILITY CONTROL (across restart):
    //    Task runs ONLY web_search; admin disables ONLY web_fetch before reply presentation & before send.
    //    Also covers a second turn attempting web_fetch (denied at tools/pre-execute) without suppressing web_search!
    let disabledUncoupled = false
    activePlan = async (turn) => {
      if (turn === 0) {
        return { kind: 'tool', id: 'c_uncoupled_s', name: 'web_search', args: { queries: ['无关能力对照'] } }
      }
      if (turn === 1) {
        if (!disabledUncoupled) {
          disabledUncoupled = true
          await resident.client.disableEmployeeCapability(adminSessionToken, {
            employeeId: 'emp-post',
            capability: 'web_fetch',
            audience: 'private',
            expectedAuthorizationSeq: resident.store.currentAuthorizationSeq(),
            operationId: 'op-disable-uncoupled-fetch',
            reason: 'disable fetch only',
          })
        }
        // Model attempts now-disabled web_fetch; denied at tools/pre-execute without ever calling provider.
        return { kind: 'tool', id: 'c_uncoupled_f', name: 'web_fetch', args: { url: 'https://example.org/synthetic-source' } }
      }
      return { kind: 'text', text: '仅依赖已授权搜索的结果：https://example.org/synthetic-source' }
    }
    fetchSpy.mockClear()
    const uncoupledKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: ALICE.appId, tenantId: ALICE.tenantId, chatId: 'dm_alice_post',
      chatType: 'p2p', senderFamily: ALICE.family, senderId: ALICE.value, eventId: 'evt-uncoupled-1',
    })
    await resident.ipc.submitDelivery({
      deliveryKey: uncoupledKey,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: '搜索公开网页：无关能力对照',
      sessionId: null,
      deploymentGeneration: gen1,
    })
    const uncoupledDelivery = await waitDeliverySettled(uncoupledKey)
    expect(uncoupledDelivery.state).toBe('completed')
    expect(fetchSpy).toHaveBeenCalledTimes(0)
    // Restart resident before authorizeResult to confirm durable recheck allows uncoupled web_search delivery.
    await resident.dispose()
    resident = await bootResident()
    const uncoupledAuth = await resident.ipc.authorizeResult({ deliveryKey: uncoupledKey, sessionId: null })
    expect(uncoupledAuth.decision).toBe('allow')
    await resident.ipc.settleResult({ deliveryKey: uncoupledKey, outcome: 'confirmed', messageId: 'om_uncoupled_1', purpose: 'result' })
    const uncoupledSearchAudit = resident.store.listWebDispatchAudit().find(
      r => r.deliveryKey === uncoupledKey && r.capability === 'web_search',
    )
    expect(uncoupledSearchAudit).toMatchObject({
      outcome: 'dispatched',
      settlementStatus: 'sent',
      providerMessageId: 'om_uncoupled_1',
    })

    // 3. REPLY-READY DISABLE WINDOW (post-provider-completion, before reply presentation, plus restart):
    //    Turn 0 runs web_search (completeWebDispatch -> dispatched/pending).
    //    Before turn 1 completes, admin disables web_search; model also tries a second web_search (denied at pre-execute)
    //    then produces final text reusing turn 0's result. Both presentReply and authorizeResult MUST suppress!
    let disabledReplyReady = false
    activePlan = async (turn) => {
      if (turn === 0) {
        return { kind: 'tool', id: 'c_rr_1', name: 'web_search', args: { queries: ['回复前禁用窗口'] } }
      }
      if (turn === 1) {
        if (!disabledReplyReady) {
          disabledReplyReady = true
          await resident.client.disableEmployeeCapability(adminSessionToken, {
            employeeId: 'emp-post',
            capability: 'web_search',
            audience: 'private',
            expectedAuthorizationSeq: resident.store.currentAuthorizationSeq(),
            operationId: 'op-disable-reply-ready',
            reason: 'disable before reply presentation',
          })
        }
        return { kind: 'tool', id: 'c_rr_2', name: 'web_search', args: { queries: ['回复前禁用窗口'] } }
      }
      return { kind: 'text', text: '绝不能发送的已撤销搜索内容：https://example.org/synthetic-source' }
    }
    const replyReadyKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: ALICE.appId, tenantId: ALICE.tenantId, chatId: 'dm_alice_post',
      chatType: 'p2p', senderFamily: ALICE.family, senderId: ALICE.value, eventId: 'evt-reply-ready-1',
    })
    await resident.ipc.submitDelivery({
      deliveryKey: replyReadyKey,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: '搜索公开网页：回复前禁用窗口',
      sessionId: null,
      deploymentGeneration: gen1,
    })
    const rrDelivery = await waitDeliverySettled(replyReadyKey)
    expect(rrDelivery.state).toBe('failed')
    expect(rrDelivery.state === 'failed' ? rrDelivery.error : '').toContain('revoked')

    // Restart resident to verify suppression survives restart with zero in-memory pinnedSessions.
    await resident.dispose()
    resident = await bootResident()
    const rrAfterRestart = await resident.ipc.getDelivery(replyReadyKey)
    expect(rrAfterRestart.reconciliation.state).toBe('failed')
    const rrAuth = await resident.ipc.authorizeResult({ deliveryKey: replyReadyKey, sessionId: null })
    expect(rrAuth.decision).toBe('deny')
    // Even if a stale caller attempts settleResult, audit MUST remain suppressed and never record 'sent'.
    await resident.ipc.settleResult({ deliveryKey: replyReadyKey, outcome: 'confirmed', messageId: 'om_never_sent', purpose: 'result' })
    const rrSearchRow = resident.store.listWebDispatchAudit().find(
      r => r.deliveryKey === replyReadyKey && r.capability === 'web_search' && r.outcome === 'suppressed_after_revocation',
    )
    expect(rrSearchRow).toMatchObject({
      outcome: 'suppressed_after_revocation',
      reasonCode: 'CAPABILITY_DISABLED',
      settlementStatus: 'suppressed',
      providerMessageId: null,
    })
    expect(resident.store.listWebDispatchAudit().some(
      r => r.deliveryKey === replyReadyKey && r.settlementStatus === 'sent',
    )).toBe(false)

    // 4. QUEUED/OUTBOX DISABLE WINDOW (post-getDelivery, across resident restart, immediately before authorizeResult):
    //    Restore web_search via fresh approved revision, finish a search delivery into outbox, restart resident,
    //    commit disableEmployeeCapability while reply sits queued in outbox, then call authorizeResult.
    const gen2 = await publishRevision(
      'sub-post-2',
      2,
      {
        private: { search: true, fetch: false },
        group: { search: false, fetch: false },
        restore: { private: { search: true, fetch: false }, group: { search: false, fetch: false } },
      },
    )
    activePlan = async turn => (turn === 0
      ? { kind: 'tool', id: 'c_outbox_1', name: 'web_search', args: { queries: ['出箱排队禁用窗口'] } }
      : { kind: 'text', text: '排队待发的搜索回复：https://example.org/synthetic-source' })
    const outboxKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: ALICE.appId, tenantId: ALICE.tenantId, chatId: 'dm_alice_post',
      chatType: 'p2p', senderFamily: ALICE.family, senderId: ALICE.value, eventId: 'evt-outbox-1',
    })
    await resident.ipc.submitDelivery({
      deliveryKey: outboxKey,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: '搜索公开网页：出箱排队禁用窗口',
      sessionId: null,
      deploymentGeneration: gen2,
    })
    // Reply is presented & queued in ingress outbox BEFORE disablement.
    const outboxQueued = await waitDeliverySettled(outboxKey)
    expect(outboxQueued.state).toBe('completed')
    const beforeDisableAudit = resident.store.listWebDispatchAudit().find(r => r.deliveryKey === outboxKey)
    expect(beforeDisableAudit).toMatchObject({ outcome: 'dispatched', settlementStatus: 'pending', providerMessageId: null })

    // Full resident restart while reply sits queued in outbox (wipes in-memory pinnedSessions).
    await resident.dispose()
    resident = await bootResident()

    // Operator disables web_search BEFORE ingress calls authorizeResult.
    await resident.client.disableEmployeeCapability(adminSessionToken, {
      employeeId: 'emp-post',
      capability: 'web_search',
      audience: 'private',
      expectedAuthorizationSeq: resident.store.currentAuthorizationSeq(),
      operationId: 'op-disable-outbox-window',
      reason: 'disable while reply queued in outbox',
    })

    // Immediate pre-send authorization recheck MUST deny and record durable suppression (never sent!).
    const outboxAuth = await resident.ipc.authorizeResult({ deliveryKey: outboxKey, sessionId: null })
    expect(outboxAuth.decision).toBe('deny')
    expect(resident.store.getPinnedDelivery(outboxKey)?.webCapabilityRevoked).toBe(true)
    const outboxAfterAudit = resident.store.listWebDispatchAudit().find(r => r.deliveryKey === outboxKey)
    expect(outboxAfterAudit).toMatchObject({
      outcome: 'suppressed_after_revocation',
      reasonCode: 'CAPABILITY_DISABLED',
      settlementStatus: 'suppressed',
      providerMessageId: null,
    })
    // Subsequent getDelivery also reflects suppression, and earlier already-sent delivery (allowKey) remains intact!
    const outboxReget = await resident.ipc.getDelivery(outboxKey)
    expect(outboxReget.reconciliation.state).toBe('failed')
    expect(resident.store.listWebDispatchAudit().find(r => r.deliveryKey === allowKey)).toMatchObject({
      outcome: 'dispatched',
      settlementStatus: 'sent',
      providerMessageId: 'om_allow_1',
    })
  }, 90_000)
})

describe('Phase A: Installed runtime v4 -> v5 SQLite stamping, fail-closed rollback, effective pre-upgrade revision revocation, and fresh controls', () => {
  it('auto-backs-up and stamps v4 -> v5 on runtime-plugin startup, fails closed on v4 rollback, carries pre-upgrade revision revocation into strict-v4 state, and preserves fresh/idempotent controls', async () => {
    const root = await makeTempDir('pa-ru-')
    const freshState = join(root, 'fresh-state')
    const freshSessions = join(root, 'fresh-sessions')
    const freshCwd = join(root, 'fresh-cwd')
    const popState = join(root, 'pop-state')
    const popSessions = join(root, 'pop-sessions')
    const popCwd = join(root, 'pop-cwd')
    const registerPath = join(root, 'admin-register.json')
    await Promise.all([
      mkdir(freshState, { recursive: true, mode: 0o700 }),
      mkdir(freshSessions, { recursive: true, mode: 0o700 }),
      mkdir(freshCwd, { recursive: true, mode: 0o700 }),
      mkdir(popState, { recursive: true, mode: 0o700 }),
      mkdir(popSessions, { recursive: true, mode: 0o700 }),
      mkdir(popCwd, { recursive: true, mode: 0o700 }),
    ])
    const cert = await generateSelfSignedCert(root)
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-upg',
      organizationName: 'Upgrade Org',
      firstAdmin: {
        memberId: 'admin-1',
        displayName: 'Admin One',
        sshPrincipal: 'admin-1@host',
        authorizedProjects: ['proj-a'],
      },
      hostActor: 'root',
    })

    const bootMinimalRuntime = async (stateDirectory: string, sessionsDir: string, cwd: string, sockName: string) => {
      const ctx = new Context()
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      await ctx.plugin(runtimePlugin, {
        tenantId: 'tenant-upg',
        workspaceId: 'ws-a',
        operatorIds: ['op-1'],
        stateDirectory,
        cwd,
        useSystemdStdio: false,
        socketPath: join(root, sockName),
        resident: true,
        modelSelection: ROUTE,
        adminTls: {
          host: '127.0.0.1',
          port: 0,
          certPath: cert.certPath,
          keyPath: cert.keyPath,
          adminRegisterPath: registerPath,
          enforceRegisterPermissions: false,
          organizationName: 'Upgrade Org',
          authorizedProjects: ['proj-a'],
          provisionedModelCredentialRefs: ['cred-1'],
        },
      })
      return {
        ctx,
        store: ctx.get('imCloudDeployment') as CloudDeploymentStore,
        dispose: () => ctx.fiber.dispose(),
      }
    }

    // 1. POSITIVE FRESH INSTALL + IDEMPOTENT REOPEN CONTROL:
    const fresh1 = await bootMinimalRuntime(freshState, freshSessions, freshCwd, 'fresh1.sock')
    await fresh1.dispose()
    const freshSqlite = join(freshState, 'tenant-runtime.sqlite')
    {
      const db = new DatabaseSync(freshSqlite, { readOnly: true })
      const row = db.prepare('SELECT version FROM units WHERE name = ?').get(CLOUD_DEPLOYMENT_DOMAIN_NAME) as { version: number }
      db.close()
      expect(row.version).toBe(CLOUD_DEPLOYMENT_SCHEMA_VERSION)
    }
    const idempotentCheck = await ensureCloudDeploymentStoreUpgraded({
      sqlitePath: freshSqlite,
      backupParentDir: join(freshState, 'backups'),
    })
    expect(idempotentCheck).toEqual({ migrated: false, reason: 'already_current', schemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION })

    // 2. POSITIVE POPULATED PRE-PHASE-A (v4) -> v5 UPGRADE AT REAL RUNTIME ENTRY POINT:
    const popSqlite = join(popState, 'tenant-runtime.sqlite')
    const strictV4RevisionSchema = z.object({
      revisionId: z.string().min(1),
      tenantId: z.string().min(1),
      projectCode: z.string().min(1),
      uploadRequestId: z.string().min(1),
      manifestDigest: z.string().regex(/^[0-9a-f]{64}$/),
      manifest: cloudReleaseManifestSchema.nullable(),
      snapshotVersion: z.string().min(1).nullable(),
      snapshotPath: z.string().min(1).nullable(),
      status: z.enum(['staged', 'preparing_ingress', 'ingress_prepared', 'active', 'superseded', 'failed']),
      generation: z.number().int().nonnegative(),
      ingressEnabled: z.boolean(),
      createdAt: z.iso.datetime(),
      activatedAt: z.iso.datetime().nullable(),
      supersededAt: z.iso.datetime().nullable(),
      createdByTokenId: z.string().min(1),
      lastActivationRequestId: z.string().min(1).nullable(),
      lastError: z.string().max(512).nullable(),
    }).strict()

    const strictV4Spec = defineDomain({
      name: CLOUD_DEPLOYMENT_DOMAIN_NAME,
      version: 4,
      compatibleVersions: [1, 2, 3],
      tables: {
        revisions: domainTable(strictV4RevisionSchema),
        active_state: domainTable<string, Record<string, unknown>>(z.record(z.string(), z.unknown())),
        generations: domainTable<string, Record<string, unknown>>(z.record(z.string(), z.unknown())),
        feishu_routes: domainTable<string, Record<string, unknown>>(z.record(z.string(), z.unknown())),
        org_devices: domainTable<string, Record<string, unknown>>(z.record(z.string(), z.unknown())),
        org_members: domainTable<string, Record<string, unknown>>(z.record(z.string(), z.unknown())),
        feishu_participants: domainTable<string, Record<string, unknown>>(z.record(z.string(), z.unknown())),
      },
    })

    const digestZero = '0'.repeat(64)
    const seededAt = '2026-12-12T10:00:00.000Z'
    {
      const ctxV4 = new Context()
      await ctxV4.plugin(Storage)
      const dbV4 = new SqliteStorageBackend({ path: popSqlite, journalMode: 'wal' })
      const unregV4 = ctxV4.storage.backend.register('sqlite:seed-v4', dbV4)
      const facV4 = new DomainFacility(ctxV4, { backend: 'sqlite:seed-v4', routes: {} })
      const domV4 = await facV4.open(strictV4Spec)
      await domV4.table('revisions').put('rev-0', {
        revisionId: 'rev-0', tenantId: 'tenant-upg', projectCode: 'proj-a', uploadRequestId: 'seed',
        manifestDigest: digestZero, manifest: null, snapshotVersion: null, snapshotPath: null,
        status: 'superseded', generation: 0, ingressEnabled: false, createdAt: seededAt,
        activatedAt: seededAt, supersededAt: seededAt, createdByTokenId: 'system',
        lastActivationRequestId: null, lastError: null,
      })
      await domV4.table('revisions').put('rev-preexisting', {
        revisionId: 'rev-preexisting', tenantId: 'tenant-upg', projectCode: 'proj-a', uploadRequestId: 'req-pre',
        manifestDigest: digestZero, manifest: null, snapshotVersion: null, snapshotPath: null,
        status: 'active', generation: 1, ingressEnabled: true, createdAt: seededAt,
        activatedAt: seededAt, supersededAt: null, createdByTokenId: 'admin-1',
        lastActivationRequestId: 'act-1', lastError: null,
      })
      await domV4.table('active_state').put('current', {
        id: 'current', tenantId: 'tenant-upg', activeRevisionId: 'rev-preexisting', generation: 1,
        previousRevisionId: 'rev-0', previousGeneration: 0, pendingActivation: null,
        releasedFeishuApps: {}, updatedAt: seededAt,
      })
      await domV4.table('generations').put('1', {
        generation: 1, tenantId: 'tenant-upg', projectCode: 'proj-a', revisionId: 'rev-preexisting',
        snapshotVersion: null, snapshotPath: null, ingressEnabled: true, routeId: 'route-1',
        boundGroupChatId: 'oc_grp_pre', recipientPolicy: 'group_reply', groupReadable: true,
        boundRoute: null, recordedAt: seededAt,
      })
      await domV4.table('feishu_routes').put('route-1', {
        routeId: 'route-1', tenantId: 'tenant-upg', appId: 'cli_pre', projectCode: 'proj-a',
        revisionId: 'rev-preexisting', generation: 1, chatId: 'oc_grp_pre', botOpenId: 'ou_bot_pre',
        recipientPolicy: 'group_reply', groupReadable: true, approvers: [], enabled: true,
        confirmedByTokenId: 'admin-1', confirmedAt: seededAt, disabledAt: null,
      })
      await facV4.closeAll()
      await dbV4.close()
      unregV4()
      await ctxV4.fiber.dispose()
    }

    // Boot real runtime-plugin v5 on the populated v4 SQLite store!
    const popRuntime = await bootMinimalRuntime(popState, popSessions, popCwd, 'pop-v5.sock')
    cleanups.push(() => popRuntime.dispose())

    // Confirm units.version is stamped on disk AND a verified v4 backup was written!
    {
      const db = new DatabaseSync(popSqlite, { readOnly: true })
      const row = db.prepare('SELECT version FROM units WHERE name = ?').get(CLOUD_DEPLOYMENT_DOMAIN_NAME) as { version: number }
      db.close()
      expect(row.version).toBe(CLOUD_DEPLOYMENT_SCHEMA_VERSION)
    }
    const backupEntries = await readdir(join(popState, 'backups'))
    expect(backupEntries.length).toBe(1)
    const v4BackupDir = join(popState, 'backups', backupEntries[0]!)

    // Commit revocations on v5: revoke pre-existing revision AND disable a capability.
    const adminKeys = generateDeviceKeyPair()
    const begun = await popRuntime.store.beginFirstAdminEnrollment({
      memberId: 'admin-1',
      deviceLabel: 'Admin',
      publicKeyPem: adminKeys.publicKeyPem,
    })
    await popRuntime.store.verifySshChallenge({
      tenantId: 'tenant-upg',
      challengeId: begun.challengeId,
      nonce: begun.nonce,
      memberId: 'admin-1',
      deviceId: begun.deviceId,
      publicKeyFingerprint: adminKeys.publicKeyFingerprint,
      verifiedSshPrincipal: 'admin-1@host',
      sshKeyKind: 'admin_personal',
    })
    const enrolled = await popRuntime.store.completeFirstAdminEnrollment({
      enrollmentId: begun.enrollmentId,
      challengeId: begun.challengeId,
      signatureBase64: signDeviceProof(adminKeys.privateKeyPem, begun.proofChallenge),
    })
    const adminPrincipal = popRuntime.store.authenticateAdminSessionToken(enrolled.adminSession.sessionToken)
    await popRuntime.store.revokeRevision(adminPrincipal, 'rev-preexisting', 'compromised after upgrade')
    await popRuntime.store.disableEmployeeCapability(adminPrincipal, {
      employeeId: 'emp-upg',
      capability: 'web_search',
      audience: 'private',
      expectedAuthorizationSeq: popRuntime.store.currentAuthorizationSeq(),
      operationId: 'op-v5-disable-before-rollback',
      reason: 'emergency stop',
    })
    // Revoked revision MUST be rejected on both activateRevision and rollbackRevision in v5.
    await expect(popRuntime.store.activateRevision(adminPrincipal, {
      activationRequestId: 'act-revoked-1',
      revisionId: 'rev-preexisting',
      expectedActiveRevisionId: 'rev-preexisting',
    })).rejects.toMatchObject({ code: 'GRANT_REVOKED' })
    await popRuntime.dispose()

    // 3. FAIL-CLOSED ROLLBACK CONTROLS:
    //    (a) Old v4 binary MUST fail closed with version-mismatch on the v5 store!
    {
      const ctxOld = new Context()
      await ctxOld.plugin(Storage)
      const dbOld = new SqliteStorageBackend({ path: popSqlite, journalMode: 'wal' })
      const unregOld = ctxOld.storage.backend.register('sqlite:old-v4-check', dbOld)
      const facOld = new DomainFacility(ctxOld, { backend: 'sqlite:old-v4-check', routes: {} })
      await expect(facOld.open(strictV4Spec)).rejects.toMatchObject({ code: 'version-mismatch' })
      await facOld.closeAll()
      await dbOld.close()
      unregOld()
      await ctxOld.fiber.dispose()
    }
    //    (b) Running upgradeStoreWithVerifiedBackup with older targetSchemaVersion MUST fail closed!
    await expect(upgradeStoreWithVerifiedBackup({
      sqlitePath: popSqlite,
      backupDir: join(root, 'should-not-downgrade'),
      targetSchemaVersion: 4,
    })).rejects.toMatchObject({ code: 'STORE_VERSION_NEWER' })

    // 4. EXPLICIT OPERATOR ROLLBACK RECOVERY CARRYING PRE-UPGRADE REVISION REVOCATION INTO STRICT-v4 STATE:
    const recoveredSqlite = join(root, 'recovered-state', 'tenant-runtime.sqlite')
    const recovery = await recoverStoreForBinaryRollback({
      backupDir: v4BackupDir,
      newerSqlitePath: popSqlite,
      outputSqlitePath: recoveredSqlite,
      targetSchemaVersion: 4,
    })
    expect(recovery.restoredSchemaVersion).toBe(4)
    expect(recovery.preservedRevocations.revokedRevisionIds).toEqual(['rev-preexisting'])
    expect(recovery.preservedRevocations.appliedRevokedRevisionIds).toEqual(['rev-preexisting'])
    expect(recovery.preservedRevocations.capabilityDisables).toHaveLength(1)

    // Open restored SQLite under STRICT v4 Zod schema (zero unrecognized keys like `revokedAt`!).
    {
      const ctxRestored = new Context()
      await ctxRestored.plugin(Storage)
      const dbRestored = new SqliteStorageBackend({ path: recoveredSqlite, journalMode: 'wal' })
      const unregRestored = ctxRestored.storage.backend.register('sqlite:strict-v4-restored', dbRestored)
      const facRestored = new DomainFacility(ctxRestored, { backend: 'sqlite:strict-v4-restored', routes: {} })
      const domRestored = await facRestored.open(strictV4Spec)
      const preRev = domRestored.table('revisions').get('rev-preexisting')
      expect(preRev?.tenantId).toBe('__revoked_before_binary_rollback__')
      expect(preRev?.status).toBe('failed')
      expect(preRev?.ingressEnabled).toBe(false)
      expect(preRev?.manifest?.desiredAudience.dmMode).toBe('disabled')
      expect(preRev?.lastError).toContain('Revoked before binary rollback')
      expect(domRestored.table('active_state').get('current')?.activeRevisionId).toBe('rev-0')
      expect(domRestored.table('feishu_routes').get('route-1')?.enabled).toBe(false)
      expect(domRestored.table('generations').get('1')).toBeUndefined()
      await facRestored.closeAll()
      await dbRestored.close()
      unregRestored()
      await ctxRestored.fiber.dispose()
    }

    // 5. RE-UPGRADE FROM RECOVERED v4 -> v5 AUTOMATICALLY RE-APPLIES CARRY-FORWARD REVOCATIONS & DISABLES:
    const reupSessions = join(root, 'reup-sessions')
    const reupCwd = join(root, 'reup-cwd')
    await Promise.all([
      mkdir(reupSessions, { recursive: true, mode: 0o700 }),
      mkdir(reupCwd, { recursive: true, mode: 0o700 }),
    ])
    const reupRuntime = await bootMinimalRuntime(join(root, 'recovered-state'), reupSessions, reupCwd, 'reup-v5.sock')
    cleanups.push(() => reupRuntime.dispose())
    expect(reupRuntime.store.currentAuthorizationSeq()).toBeGreaterThanOrEqual(2)
    expect(reupRuntime.store.listDisabledCapabilities('emp-upg')).toMatchObject([
      { employeeId: 'emp-upg', capability: 'web_search', audience: 'private' },
    ])
    expect(reupRuntime.store.getRevision('rev-preexisting')?.revokedAt).not.toBeNull()
    await reupRuntime.dispose()
  }, 60_000)
})

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
let cachedLegacyV4BaselineRef: string | undefined

async function resolveLegacyV4BaselineRef(): Promise<string> {
  if (cachedLegacyV4BaselineRef !== undefined) return cachedLegacyV4BaselineRef
  const explicit = process.env.DSH_LEGACY_V4_REF?.trim()
  let candidate = explicit && explicit.length > 0 ? explicit : ''
  if (candidate.length === 0) {
    const logOut = (await execFile('git', [
      '-C', REPO_ROOT, 'log', '--reverse', '-S', 'CLOUD_DEPLOYMENT_SCHEMA_VERSION = 5',
      '--format=%P', '--', 'packages/experimental/im-feishu/src/cloud-deployment-store.ts',
    ])).stdout
    candidate = logOut.trim().split(/\s+/)[0] ?? ''
  }
  if (candidate.length === 0) throw new Error('Unable to resolve pre-Phase-A legacy v4 baseline git ref')
  const storeSource = (await execFile('git', [
    '-C', REPO_ROOT, 'show', `${candidate}:packages/experimental/im-feishu/src/cloud-deployment-store.ts`,
  ])).stdout
  if (!storeSource.includes('CLOUD_DEPLOYMENT_SCHEMA_VERSION = 4')) {
    throw new Error(`Resolved legacy baseline ref '${candidate}' does not declare CLOUD_DEPLOYMENT_SCHEMA_VERSION = 4`)
  }
  cachedLegacyV4BaselineRef = candidate
  return candidate
}

interface LegacyV4LoadedRuntime {
  readonly mod: typeof import('../src/index.ts')
  readonly runtimePlugin: typeof runtimePlugin
  readonly jsonlSessionPersistence: typeof JsonlSessionPersistence
}

async function loadLegacyV4ImFeishu(tempRoot: string): Promise<LegacyV4LoadedRuntime> {
  const legacyV4Ref = await resolveLegacyV4BaselineRef()
  const v4Dir = join(tempRoot, 'v4src')
  await mkdir(v4Dir, { recursive: true })
  await symlink(join(REPO_ROOT, 'node_modules'), join(v4Dir, 'node_modules'))
  await symlink(join(REPO_ROOT, 'tsconfig.base.json'), join(v4Dir, 'tsconfig.base.json'))
  await execFile('sh', [
    '-c',
    `git -C ${JSON.stringify(REPO_ROOT)} archive ${JSON.stringify(legacyV4Ref)} packages/experimental/im-feishu | tar -x -C ${JSON.stringify(v4Dir)}`,
  ])
  await symlink(
    join(REPO_ROOT, 'packages/experimental/im-feishu/node_modules'),
    join(v4Dir, 'packages/experimental/im-feishu/node_modules'),
  )
  await writeFile(
    join(v4Dir, 'packages/experimental/im-feishu/tsconfig.json'),
    JSON.stringify({ compilerOptions: { target: 'ES2024', module: 'ESNext', moduleResolution: 'Bundler', strict: true } }),
  )
  const mod = await import(join(v4Dir, 'packages/experimental/im-feishu/src/index.ts')) as typeof import('../src/index.ts')
  const v4Plugin = await import(join(v4Dir, 'packages/experimental/im-feishu/src/runtime-plugin.ts')) as typeof runtimePlugin
  let jsonlSessionPersistence = JsonlSessionPersistence
  try {
    const nativeJsonl = await import(
      join(v4Dir, 'packages/experimental/im-feishu/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js'),
    ) as { readonly default?: typeof JsonlSessionPersistence }
    if (nativeJsonl.default !== undefined) {
      jsonlSessionPersistence = nativeJsonl.default
    }
  } catch {
    // Fall back to workspace-resolved persistence when built lib artifacts are absent.
  }
  return { mod, runtimePlugin: v4Plugin, jsonlSessionPersistence }
}

describe('Phase A: Real legacy v4 binary-rollback enforcement, ingress route reconciliation, unrevoked controls, and fail-closed projection', () => {
  it('enforces revoked admission, outbox, shared/public lookup, and reactivation denial on actual legacy v4 while keeping unrevoked controls and re-upgrade carry-forward working', async () => {
    const root = await makeTempDir('pa-v4-')
    const { mod: v4Mod, runtimePlugin: v4RuntimePlugin } = await loadLegacyV4ImFeishu(root)

    const stateDir = join(root, 'st')
    const sessionsDir = join(root, 'ss')
    const wsDir = join(root, 'ws')
    const empWs = join(root, 'ew')
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(sessionsDir, { recursive: true, mode: 0o700 }),
      mkdir(wsDir, { recursive: true, mode: 0o700 }),
      mkdir(empWs, { recursive: true, mode: 0o700 }),
    ])
    await chmod(stateDir, 0o700)
    await chmod(wsDir, 0o700)
    await writeFile(join(empWs, 'guidelines.md'), '# Legacy v4 Guidelines\nRespond concisely.\n')

    const cert = await generateSelfSignedCert(root)
    const registerPath = join(root, 'reg.json')
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-rb',
      organizationName: 'Rollback Real V4 Org',
      firstAdmin: {
        memberId: 'admin-1',
        displayName: 'Admin One',
        sshPrincipal: 'admin-1@host',
        authorizedProjects: ['proj-a'],
      },
      hostActor: 'root',
    })

    const ingressSqlitePath = join(root, 'ir.sqlite')
    const routeSocketPath = join(root, 'ir.sock')
    const startRouteServer = async () => {
      const routeCtx = new Context()
      await routeCtx.plugin(Storage)
      const routeSqlite = new SqliteStorageBackend({ path: ingressSqlitePath, journalMode: 'wal' })
      const unregRoute = routeCtx.storage.backend.register('sqlite:rb-route', routeSqlite)
      const routeFacility = new DomainFacility(routeCtx, { backend: 'sqlite:rb-route', routes: {} })
      const routeDomain = await routeFacility.open(ingressDeploymentRouteDomainSpec)
      const routeStore = new IngressDeploymentRouteStore(routeDomain)
      await routeStore.ensureTenantSeed({ tenantId: 'tenant-rb', revisionId: 'rev-0', ingressEnabled: false })
      const routeServer = new IngressRouteIpcServer(routeSocketPath, 'tenant-rb', routeStore)
      await routeServer.listen()
      return {
        routeDomain,
        routeStore,
        close: async () => {
          await routeServer.close().catch(() => undefined)
          await routeFacility.closeAll().catch(() => undefined)
          await routeSqlite.close().catch(() => undefined)
          unregRoute()
          await routeCtx.fiber.dispose().catch(() => undefined)
        },
      }
    }

    class StaticReplyAdapter extends LlmAdapter {
      async *stream(): AsyncIterable<StreamChunk> {
        const text = 'Synthetic reply from test LLM'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const bootResident = async (pluginMod: typeof runtimePlugin, sockName: string) => {
      const socketPath = join(root, sockName)
      const ctx = new Context()
      await mountAgentLoopTestDependencies(ctx)
      for (const name of ['ask_user_question', 'read', 'write', 'edit'] as const) {
        if (ctx.tools.get(name) === undefined) {
          ctx.tools.register(defineTool({
            name,
            description: `stub ${name}`,
            parameters: { path: { type: 'string', description: 'path' } },
            output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
            execute: () => Promise.resolve('OK'),
          }))
        }
      }
      ctx.llm.registerAdapter(['deepseek-official'], new StaticReplyAdapter())
      await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      const runtimeFork = ctx.plugin(pluginMod, {
        tenantId: 'tenant-rb',
        workspaceId: 'ws-a',
        operatorIds: ['op-1'],
        stateDirectory: stateDir,
        cwd: wsDir,
        useSystemdStdio: false,
        socketPath,
        resident: true,
        modelSelection: { provider: 'deepseek-official', model: 'deepseek-chat' },
        adminTls: {
          host: '127.0.0.1',
          port: 0,
          certPath: cert.certPath,
          keyPath: cert.keyPath,
          adminRegisterPath: registerPath,
          enforceRegisterPermissions: false,
          organizationName: 'Rollback Real V4 Org',
          authorizedProjects: ['proj-a'],
          provisionedModelCredentialRefs: ['cred-1'],
          ingressRouteSocketPath: routeSocketPath,
        },
      })
      await runtimeFork
      return {
        ctx,
        socketPath,
        store: ctx.get('imCloudDeployment') as CloudDeploymentStore,
        addr: ctx.get('imAdminTlsAddress') as { host: string; port: number },
        dispose: async () => {
          await runtimeFork.dispose()
          await ctx.fiber.dispose()
        },
      }
    }

    const route1 = await startRouteServer()
    cleanups.push(() => route1.close())

    // 1. Boot REAL legacy v4, enroll admin, populate active rev-1 + outbox delivery + two shared employees + pending request!
    const v4Initial = await bootResident(v4RuntimePlugin, 'v4a.sock')
    cleanups.push(() => v4Initial.dispose())
    const v4Client1 = new v4Mod.RemoteResidentAdminClient({
      endpointUrl: `https://127.0.0.1:${v4Initial.addr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const adminKeys = v4Mod.generateDeviceKeyPair()
    const begun = await v4Client1.beginFirstAdminEnrollment({
      memberId: 'admin-1',
      deviceLabel: 'Admin Mac',
      publicKeyPem: adminKeys.publicKeyPem,
    })
    await v4Initial.store.verifySshChallenge({
      tenantId: 'tenant-rb',
      challengeId: begun.challengeId,
      nonce: begun.nonce,
      memberId: 'admin-1',
      deviceId: begun.deviceId,
      publicKeyFingerprint: adminKeys.publicKeyFingerprint,
      verifiedSshPrincipal: 'admin-1@host',
      sshKeyKind: 'admin_personal',
    })
    const enrolled = await v4Client1.completeFirstAdminEnrollment({
      enrollmentId: begun.enrollmentId,
      challengeId: begun.challengeId,
      signatureBase64: v4Mod.signDeviceProof(adminKeys.privateKeyPem, begun.proofChallenge),
    })
    const aliceRb: VerifiedPerson = {
      provider: 'feishu',
      appId: 'cli_rb',
      tenantId: 'org_rb',
      family: 'open_id',
      value: 'ou_alice_rb',
    }
    const v4Caps = await v4Client1.probeCapabilities()
    expect(v4Caps.capabilities.manifestVersions).toEqual([1, 2])

    const deriveV4Emp = async (id: string, name: string, rev: number) => v4Mod.deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: { id, name, responsibility: 'v4 employee', instructions: 'Answer politely.', revision: rev },
      },
      tenantId: 'tenant-rb',
      projectCode: 'proj-a',
      workspaceDir: empWs,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
      defaultModelCredentialRef: 'cred-1',
      inventory: v4Caps.capabilities,
      desiredAudience: { dmMode: 'verified_grant_only', readers: [aliceRb], approvers: [aliceRb] },
    })

    // Active revision rev-1 (will be revoked on v5)
    const d1 = await deriveV4Emp('emp-v4-real', 'V4 Active Employee', 1)
    const sub1 = await v4Client1.submitPublicationRequest(enrolled.deviceToken, {
      submissionRequestId: 'sub-v4-1',
      manifest: d1.manifest,
      files: d1.files,
      audienceScope: 'narrow',
    })
    const dec1 = await v4Client1.decidePublicationRequest(enrolled.adminSession.sessionToken, {
      requestId: sub1.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: sub1.request.candidateRevisionId,
      expectedManifestDigest: sub1.request.manifestDigest,
      expectedAudienceDigest: sub1.request.requestedAudienceDigest,
      expectedAudienceScope: sub1.request.audienceScope,
      autoActivate: true,
      enableIngress: true,
    })
    const revPreId = dec1.request.candidateRevisionId
    const preGen = v4Initial.store.currentActiveState().generation
    expect(preGen).toBe(1)

    // Pre-upgrade outbox delivery pinned to rev-1 (remains pending/unsettled!)
    const ipcV4Init = new TenantIpcClient({
      ingressId: 'ing-rb',
      socketPath: v4Initial.socketPath,
      targetTenantId: 'tenant-rb',
      workspaceId: 'ws-a',
    })
    await ipcV4Init.connect()
    const preOutboxKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: aliceRb.appId, tenantId: aliceRb.tenantId, chatId: 'dm_alice_rb',
      chatType: 'p2p', senderFamily: aliceRb.family, senderId: aliceRb.value, eventId: 'evt-pre-outbox',
    })
    await route1.routeStore.trackInFlightDelivery('tenant-rb', preOutboxKey, preGen)
    const preOutboxSub = await ipcV4Init.submitDelivery({
      deliveryKey: preOutboxKey,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: 'Pre-upgrade question',
      sessionId: null,
      deploymentGeneration: preGen,
    })
    for (let i = 0; i < 60; i += 1) {
      const r = await ipcV4Init.getDelivery(preOutboxKey)
      if (r.reconciliation.state !== 'admitted') break
      await new Promise(res => setTimeout(res, 25))
    }
    await ipcV4Init.close()

    // Shared employees: one revoked on v5 (`emp-shared-rev`), one unrevoked control (`emp-shared-ok`)
    const adminPrincipalV4 = v4Initial.store.authenticateAdminSessionToken(enrolled.adminSession.sessionToken)
    const devicePrincipalV4 = v4Initial.store.authenticateDeviceToken(enrolled.deviceToken)
    await v4Initial.store.setSharedPublishing(adminPrincipalV4, true)
    const dSharedRev = await deriveV4Emp('emp-shared-rev', 'Shared Revoked', 1)
    const sharedRevPub = await v4Initial.store.publishSharedEmployee(
      devicePrincipalV4,
      dSharedRev.manifest,
      Array.from(dSharedRev.files.entries(), ([relativePath, content]) => ({ relativePath, content })),
    )
    const dSharedKeep = await deriveV4Emp('emp-shared-ok', 'Shared Keep', 1)
    const sharedKeepPub = await v4Initial.store.publishSharedEmployee(
      devicePrincipalV4,
      dSharedKeep.manifest,
      Array.from(dSharedKeep.files.entries(), ([relativePath, content]) => ({ relativePath, content })),
    )

    // Pending publication request targeting candidate rev-4 (will be revoked on v5)
    const dPending = await deriveV4Emp('emp-pending-rev', 'Pending Revoked Candidate', 1)
    const subPending = await v4Client1.submitPublicationRequest(enrolled.deviceToken, {
      submissionRequestId: 'sub-v4-pending',
      manifest: dPending.manifest,
      files: dPending.files,
      audienceScope: 'narrow',
    })
    const pendingCandidateRevId = subPending.request.candidateRevisionId

    await v4Initial.dispose()
    await route1.close()

    // 2. Upgrade v4 -> v5 with verified backup, boot v5, revoke rev-1 + sharedRev + pendingRev + disable capability.
    const sqlitePath = join(stateDir, 'tenant-runtime.sqlite')
    const backupDir = join(root, 'v4-backup')
    const upgReceipt = await upgradeStoreWithVerifiedBackup({ sqlitePath, backupDir })
    expect(upgReceipt.previousSchemaVersion).toBe(4)
    expect(upgReceipt.newSchemaVersion).toBe(CLOUD_DEPLOYMENT_SCHEMA_VERSION)

    const route2 = await startRouteServer()
    cleanups.push(() => route2.close())
    const v5Boot = await bootResident(runtimePlugin, 'v5.sock')
    cleanups.push(() => v5Boot.dispose())
    const adminPrincipalV5 = v5Boot.store.authenticateAdminSessionToken(enrolled.adminSession.sessionToken)
    await v5Boot.store.revokeRevision(adminPrincipalV5, revPreId, 'security revocation after upgrade')
    await v5Boot.store.revokeRevision(adminPrincipalV5, sharedRevPub.employee.revisionId, 'shared employee revoked')
    await v5Boot.store.revokeRevision(adminPrincipalV5, pendingCandidateRevId, 'pending candidate revoked')
    await v5Boot.store.disableEmployeeCapability(adminPrincipalV5, {
      employeeId: 'emp-v4-real',
      capability: 'web_search',
      audience: 'private',
      expectedAuthorizationSeq: v5Boot.store.currentAuthorizationSeq(),
      operationId: 'op-v5-disable-search',
      reason: 'disable search on v5',
    })
    await v5Boot.dispose()
    await route2.close()

    // 3. Confirm REAL legacy v4 fails closed BEFORE operator rollback recovery!
    const routeFailCheck = await startRouteServer()
    await expect(bootResident(v4RuntimePlugin, 'v4fail.sock')).rejects.toMatchObject({ code: 'version-mismatch' })
    await routeFailCheck.close()

    // 4. Run recoverStoreForBinaryRollback WITH ingressSqlitePath (while services are stopped)!
    const rec = await recoverStoreForBinaryRollback({
      backupDir,
      newerSqlitePath: sqlitePath,
      outputSqlitePath: sqlitePath,
      targetSchemaVersion: 4,
      ingressSqlitePath,
    })
    expect(rec.restoredSchemaVersion).toBe(4)
    expect(rec.preservedRevocations.appliedRevokedRevisionIds).toEqual(
      [revPreId, sharedRevPub.employee.revisionId, pendingCandidateRevId].sort(),
    )
    expect(rec.preservedRevocations.withdrawnSharedEmployeeIds).toContain(sharedRevPub.employee.employeeId)
    expect(rec.preservedRevocations.suppressedPinnedDeliveryKeys).toContain(preOutboxKey)
    expect(rec.preservedRevocations.purgedGenerationNumbers).toContain(preGen)
    expect(rec.ingressReconciliation?.updated).toBe(true)
    expect(rec.ingressReconciliation?.activeRevisionId).toBe('rev-0')
    expect(rec.ingressReconciliation?.activeIngressEnabled).toBe(false)
    expect(rec.ingressReconciliation?.purgedGenerations).toContain(preGen)
    expect(rec.ingressReconciliation?.purgedInFlightDeliveryKeys).toContain(preOutboxKey)

    // 5. Boot REAL legacy v4 on recovered tenant SQLite + reconciled ingress-routes.sqlite!
    const route3 = await startRouteServer()
    cleanups.push(() => route3.close())
    const v4RolledBack = await bootResident(v4RuntimePlugin, 'v4b.sock')
    cleanups.push(() => v4RolledBack.dispose())
    const v4ClientRolledBack = new v4Mod.RemoteResidentAdminClient({
      endpointUrl: `https://127.0.0.1:${v4RolledBack.addr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const v4IpcRolledBack = new TenantIpcClient({
      ingressId: 'ing-rb-after',
      socketPath: v4RolledBack.socketPath,
      targetTenantId: 'tenant-rb',
      workspaceId: 'ws-a',
    })
    await v4IpcRolledBack.connect()
    cleanups.push(() => v4IpcRolledBack.close())

    // (a) Ingress route state is demoted off revoked rev-1 and gen 1 is purged
    const routeStateAfter = route3.routeStore.getTenantState('tenant-rb')
    expect(routeStateAfter?.activeRevisionId).toBe('rev-0')
    expect(routeStateAfter?.activeIngressEnabled).toBe(false)
    expect(routeStateAfter?.retainedGenerations[String(preGen)]).toBeUndefined()
    expect(routeStateAfter?.inFlightDeliveryGenerations[preOutboxKey]).toBeUndefined()

    // (b) Pre-upgrade queued/outbox delivery pinned to revoked rev-1 is DENIED on real v4
    const preOutboxAuth = await v4IpcRolledBack.authorizeResult({
      deliveryKey: preOutboxKey,
      sessionId: preOutboxSub.sessionId,
    })
    expect(preOutboxAuth.decision).toBe('deny')
    const preOutboxDelivery = await v4IpcRolledBack.getDelivery(preOutboxKey)
    expect(preOutboxDelivery.reconciliation.state).toBe('not_found')

    // (c) New admission on stale generation 1 AND default active generation are DENIED on real v4
    const newKeyGen1 = encodeIngressDeliveryKey({
      provider: 'feishu', appId: aliceRb.appId, tenantId: aliceRb.tenantId, chatId: 'dm_alice_rb',
      chatType: 'p2p', senderFamily: aliceRb.family, senderId: aliceRb.value, eventId: 'evt-after-gen1',
    })
    await expect(v4IpcRolledBack.submitDelivery({
      deliveryKey: newKeyGen1,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: 'Stale gen 1 must fail',
      sessionId: null,
      deploymentGeneration: preGen,
    })).rejects.toThrow(/UNKNOWN_GENERATION|generation/i)

    const newKeyDefault = encodeIngressDeliveryKey({
      provider: 'feishu', appId: aliceRb.appId, tenantId: aliceRb.tenantId, chatId: 'dm_alice_rb',
      chatType: 'p2p', senderFamily: aliceRb.family, senderId: aliceRb.value, eventId: 'evt-after-default',
    })
    await expect(v4IpcRolledBack.submitDelivery({
      deliveryKey: newKeyDefault,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: 'Demoted rev-0 must fail closed',
      sessionId: null,
    })).rejects.toThrow(/disables direct messages/i)

    // (d) ALL reactivation entry points (activate, rollback, pending approval) are DENIED on real v4
    await expect(v4ClientRolledBack.activateRevision(enrolled.adminSession.sessionToken, {
      activationRequestId: 'act-reactivate-rev1',
      revisionId: revPreId,
      expectedActiveRevisionId: v4RolledBack.store.currentActiveState().activeRevisionId,
      enableIngress: true,
    })).rejects.toThrow(/TENANT_MISMATCH|Tenant|not authorized/i)

    await expect(v4ClientRolledBack.rollbackRevision(enrolled.adminSession.sessionToken, {
      rollbackRequestId: 'rb-reactivate-rev1',
      targetRevisionId: revPreId,
      expectedActiveRevisionId: v4RolledBack.store.currentActiveState().activeRevisionId,
      enableIngress: true,
    })).rejects.toThrow(/TENANT_MISMATCH|Tenant|not authorized|cannot be rolled back/i)

    const pendingDecideAfter = await v4ClientRolledBack.decidePublicationRequest(enrolled.adminSession.sessionToken, {
      requestId: subPending.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: subPending.request.candidateRevisionId,
      expectedManifestDigest: subPending.request.manifestDigest,
      expectedAudienceDigest: subPending.request.requestedAudienceDigest,
      expectedAudienceScope: subPending.request.audienceScope,
      autoActivate: true,
      enableIngress: true,
    })
    expect(pendingDecideAfter.alreadyDecided).toBe(true)
    expect(pendingDecideAfter.request.status).toBe('activation_failed')
    expect(v4RolledBack.store.currentActiveState().activeRevisionId).toBe('rev-0')

    // (e) Shared/public lookup DENIED for revoked revision & shared employee, ALLOWED for unrevoked shared employee control
    expect(v4RolledBack.store.authorizeRevisionReader('admin-1', { revisionId: revPreId }).allowed).toBe(false)
    const deviceAfter = v4RolledBack.store.authenticateDeviceToken(enrolled.deviceToken)
    const sharedDir = v4RolledBack.store.listSharedEmployees(deviceAfter)
    expect(sharedDir.employees.map(e => e.employeeId)).toEqual([sharedKeepPub.employee.employeeId])
    expect(() => v4RolledBack.store.resolveSharedEmployee(deviceAfter, sharedRevPub.employee.employeeId)).toThrow(/unavailable/i)
    expect(() => v4RolledBack.store.resolveSharedEmployee(
      deviceAfter,
      sharedRevPub.employee.employeeId,
      sharedRevPub.employee.revisionId,
    )).toThrow(/unavailable/i)
    const keptResolved = v4RolledBack.store.resolveSharedEmployee(deviceAfter, sharedKeepPub.employee.employeeId)
    expect(keptResolved.revisionId).toBe(sharedKeepPub.employee.revisionId)

    // (f) Legacy baseline operation on real v4: publish & activate a brand-new replacement revision (never reuses revoked IDs!)
    const dReplacement = await deriveV4Emp('emp-v4-replacement', 'V4 Replacement Employee', 2)
    const subRep = await v4ClientRolledBack.submitPublicationRequest(enrolled.deviceToken, {
      submissionRequestId: 'sub-v4-replacement',
      manifest: dReplacement.manifest,
      files: dReplacement.files,
      audienceScope: 'narrow',
    })
    expect([revPreId, sharedRevPub.employee.revisionId, pendingCandidateRevId]).not.toContain(subRep.request.candidateRevisionId)
    const decRep = await v4ClientRolledBack.decidePublicationRequest(enrolled.adminSession.sessionToken, {
      requestId: subRep.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: subRep.request.candidateRevisionId,
      expectedManifestDigest: subRep.request.manifestDigest,
      expectedAudienceDigest: subRep.request.requestedAudienceDigest,
      expectedAudienceScope: subRep.request.audienceScope,
      autoActivate: true,
      enableIngress: true,
    })
    const repGen = v4RolledBack.store.currentActiveState().generation
    expect(v4RolledBack.store.currentActiveState().activeRevisionId).toBe(decRep.request.candidateRevisionId)

    const repDeliveryKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: aliceRb.appId, tenantId: aliceRb.tenantId, chatId: 'dm_alice_rb',
      chatType: 'p2p', senderFamily: aliceRb.family, senderId: aliceRb.value, eventId: 'evt-replacement-ok',
    })
    const repSub = await v4IpcRolledBack.submitDelivery({
      deliveryKey: repDeliveryKey,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: 'Hello replacement v4 employee',
      sessionId: null,
      deploymentGeneration: repGen,
    })
    let repFinalState: string | undefined
    for (let i = 0; i < 60; i += 1) {
      const r = await v4IpcRolledBack.getDelivery(repDeliveryKey)
      if (r.reconciliation.state !== 'admitted') {
        repFinalState = r.reconciliation.state
        break
      }
      await new Promise(res => setTimeout(res, 25))
    }
    expect(repFinalState).toBe('completed')
    const repAuth = await v4IpcRolledBack.authorizeResult({
      deliveryKey: repDeliveryKey,
      sessionId: repSub.sessionId,
    })
    expect(repAuth.decision).toBe('allow')

    await v4IpcRolledBack.close()
    await v4RolledBack.dispose()
    await route3.close()

    // 6. Re-upgrade from rolled-back v4 back to v5 and verify revocations + capability disables carry forward!
    const route4 = await startRouteServer()
    cleanups.push(() => route4.close())
    const v5Reupgraded = await bootResident(runtimePlugin, 'v5re.sock')
    cleanups.push(() => v5Reupgraded.dispose())
    expect(v5Reupgraded.store.currentActiveState().activeRevisionId).toBe(decRep.request.candidateRevisionId)
    expect(v5Reupgraded.store.currentAuthorizationSeq()).toBeGreaterThanOrEqual(1)
    expect(v5Reupgraded.store.listDisabledCapabilities('emp-v4-real')).toMatchObject([
      { employeeId: 'emp-v4-real', capability: 'web_search', audience: 'private' },
    ])
    expect(v5Reupgraded.store.getRevision(revPreId)?.revokedAt).not.toBeNull()
    expect(v5Reupgraded.store.getRevision(sharedRevPub.employee.revisionId)?.revokedAt).not.toBeNull()
    expect(v5Reupgraded.store.getRevision(pendingCandidateRevId)?.revokedAt).not.toBeNull()
    const deviceOnV5 = v5Reupgraded.store.authenticateDeviceToken(enrolled.deviceToken)
    expect(v5Reupgraded.store.listSharedEmployees(deviceOnV5).employees.map(e => e.employeeId)).toEqual([
      sharedKeepPub.employee.employeeId,
    ])
    await v5Reupgraded.dispose()
    await route4.close()
  }, 90_000)

  it('keeps an unrevoked active revision and its queued outbox serving on real legacy v4 while denying an older revoked revision', async () => {
    const root = await makeTempDir('pa-v4u-')
    const { mod: v4Mod, runtimePlugin: v4RuntimePlugin } = await loadLegacyV4ImFeishu(root)

    const stateDir = join(root, 'st')
    const sessionsDir = join(root, 'ss')
    const wsDir = join(root, 'ws')
    const empWs = join(root, 'ew')
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(sessionsDir, { recursive: true, mode: 0o700 }),
      mkdir(wsDir, { recursive: true, mode: 0o700 }),
      mkdir(empWs, { recursive: true, mode: 0o700 }),
    ])
    await chmod(stateDir, 0o700)
    await chmod(wsDir, 0o700)
    await writeFile(join(empWs, 'guidelines.md'), '# Unrevoked control guidelines\n')

    const cert = await generateSelfSignedCert(root)
    const registerPath = join(root, 'reg.json')
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-rbu',
      organizationName: 'Unrevoked Control Org',
      firstAdmin: {
        memberId: 'admin-1',
        displayName: 'Admin One',
        sshPrincipal: 'admin-1@host',
        authorizedProjects: ['proj-a'],
      },
      hostActor: 'root',
    })

    const ingressSqlitePath = join(root, 'ir.sqlite')
    const routeSocketPath = join(root, 'ir.sock')
    const startRouteServer = async () => {
      const routeCtx = new Context()
      await routeCtx.plugin(Storage)
      const routeSqlite = new SqliteStorageBackend({ path: ingressSqlitePath, journalMode: 'wal' })
      const unregRoute = routeCtx.storage.backend.register('sqlite:rbu-route', routeSqlite)
      const routeFacility = new DomainFacility(routeCtx, { backend: 'sqlite:rbu-route', routes: {} })
      const routeDomain = await routeFacility.open(ingressDeploymentRouteDomainSpec)
      const routeStore = new IngressDeploymentRouteStore(routeDomain)
      await routeStore.ensureTenantSeed({ tenantId: 'tenant-rbu', revisionId: 'rev-0', ingressEnabled: false })
      const routeServer = new IngressRouteIpcServer(routeSocketPath, 'tenant-rbu', routeStore)
      await routeServer.listen()
      return {
        routeStore,
        close: async () => {
          await routeServer.close().catch(() => undefined)
          await routeFacility.closeAll().catch(() => undefined)
          await routeSqlite.close().catch(() => undefined)
          unregRoute()
          await routeCtx.fiber.dispose().catch(() => undefined)
        },
      }
    }

    class StaticReplyAdapter extends LlmAdapter {
      async *stream(): AsyncIterable<StreamChunk> {
        const text = 'Unrevoked control reply'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const bootResident = async (pluginMod: typeof runtimePlugin, sockName: string) => {
      const socketPath = join(root, sockName)
      const ctx = new Context()
      await mountAgentLoopTestDependencies(ctx)
      for (const name of ['ask_user_question', 'read', 'write', 'edit'] as const) {
        if (ctx.tools.get(name) === undefined) {
          ctx.tools.register(defineTool({
            name,
            description: `stub ${name}`,
            parameters: { path: { type: 'string', description: 'path' } },
            output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
            execute: () => Promise.resolve('OK'),
          }))
        }
      }
      ctx.llm.registerAdapter(['deepseek-official'], new StaticReplyAdapter())
      await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      const runtimeFork = ctx.plugin(pluginMod, {
        tenantId: 'tenant-rbu',
        workspaceId: 'ws-a',
        operatorIds: ['op-1'],
        stateDirectory: stateDir,
        cwd: wsDir,
        useSystemdStdio: false,
        socketPath,
        resident: true,
        modelSelection: { provider: 'deepseek-official', model: 'deepseek-chat' },
        adminTls: {
          host: '127.0.0.1',
          port: 0,
          certPath: cert.certPath,
          keyPath: cert.keyPath,
          adminRegisterPath: registerPath,
          enforceRegisterPermissions: false,
          organizationName: 'Unrevoked Control Org',
          authorizedProjects: ['proj-a'],
          provisionedModelCredentialRefs: ['cred-1'],
          ingressRouteSocketPath: routeSocketPath,
        },
      })
      await runtimeFork
      return {
        socketPath,
        store: ctx.get('imCloudDeployment') as CloudDeploymentStore,
        addr: ctx.get('imAdminTlsAddress') as { host: string; port: number },
        dispose: async () => {
          await runtimeFork.dispose()
          await ctx.fiber.dispose()
        },
      }
    }

    const r1 = await startRouteServer()
    cleanups.push(() => r1.close())
    const v4Init = await bootResident(v4RuntimePlugin, 'u1.sock')
    cleanups.push(() => v4Init.dispose())
    const client1 = new v4Mod.RemoteResidentAdminClient({
      endpointUrl: `https://127.0.0.1:${v4Init.addr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const keys = v4Mod.generateDeviceKeyPair()
    const begun = await client1.beginFirstAdminEnrollment({
      memberId: 'admin-1',
      deviceLabel: 'Admin',
      publicKeyPem: keys.publicKeyPem,
    })
    await v4Init.store.verifySshChallenge({
      tenantId: 'tenant-rbu',
      challengeId: begun.challengeId,
      nonce: begun.nonce,
      memberId: 'admin-1',
      deviceId: begun.deviceId,
      publicKeyFingerprint: keys.publicKeyFingerprint,
      verifiedSshPrincipal: 'admin-1@host',
      sshKeyKind: 'admin_personal',
    })
    const enrolled = await client1.completeFirstAdminEnrollment({
      enrollmentId: begun.enrollmentId,
      challengeId: begun.challengeId,
      signatureBase64: v4Mod.signDeviceProof(keys.privateKeyPem, begun.proofChallenge),
    })
    const aliceU: VerifiedPerson = {
      provider: 'feishu', appId: 'cli_rbu', tenantId: 'org_rbu', family: 'open_id', value: 'ou_alice_rbu',
    }
    const caps = await client1.probeCapabilities()
    const pubV4 = async (reqId: string, rev: number) => {
      const derived = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
        source: {
          kind: 'employee',
          profile: { id: 'emp-rbu', name: `Employee ${rev}`, responsibility: 'help', instructions: 'help', revision: rev },
        },
        tenantId: 'tenant-rbu',
        projectCode: 'proj-a',
        workspaceDir: empWs,
        selectedRelativePaths: ['guidelines.md'],
        guidelinesFile: 'guidelines.md',
        defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
        defaultModelCredentialRef: 'cred-1',
        inventory: caps.capabilities,
        desiredAudience: { dmMode: 'verified_grant_only', readers: [aliceU], approvers: [aliceU] },
      })
      const sub = await client1.submitPublicationRequest(enrolled.deviceToken, {
        submissionRequestId: reqId,
        manifest: derived.manifest,
        files: derived.files,
        audienceScope: 'narrow',
      })
      const dec = await client1.decidePublicationRequest(enrolled.adminSession.sessionToken, {
        requestId: sub.request.requestId,
        decision: 'approve',
        expectedCandidateRevisionId: sub.request.candidateRevisionId,
        expectedManifestDigest: sub.request.manifestDigest,
        expectedAudienceDigest: sub.request.requestedAudienceDigest,
        expectedAudienceScope: sub.request.audienceScope,
        autoActivate: true,
        enableIngress: true,
      })
      return {
        revisionId: dec.request.candidateRevisionId,
        generation: v4Init.store.currentActiveState().generation,
      }
    }

    const rRev1 = await pubV4('sub-rbu-1', 1)
    const ipc1 = new TenantIpcClient({
      ingressId: 'ing-u', socketPath: v4Init.socketPath, targetTenantId: 'tenant-rbu', workspaceId: 'ws-a',
    })
    await ipc1.connect()
    const rev1OutboxKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: aliceU.appId, tenantId: aliceU.tenantId, chatId: 'dm_u',
      chatType: 'p2p', senderFamily: aliceU.family, senderId: aliceU.value, eventId: 'evt-u-rev1',
    })
    await r1.routeStore.trackInFlightDelivery('tenant-rbu', rev1OutboxKey, rRev1.generation)
    const rev1OutboxSub = await ipc1.submitDelivery({
      deliveryKey: rev1OutboxKey, requestId: randomUUID(), operatorId: 'op-1',
      prompt: 'Queued on rev-1', sessionId: null, deploymentGeneration: rRev1.generation,
    })
    for (let i = 0; i < 60; i += 1) {
      if ((await ipc1.getDelivery(rev1OutboxKey)).reconciliation.state !== 'admitted') break
      await new Promise(res => setTimeout(res, 25))
    }
    expect((await ipc1.getDelivery(rev1OutboxKey)).reconciliation.state).toBe('completed')
    await ipc1.close()
    await v4Init.dispose()

    // Restart v4 cleanly, publish unrevoked active rev-2, and queue one delivery on rev-2!
    const v4Init2 = await bootResident(v4RuntimePlugin, 'u1b.sock')
    cleanups.push(() => v4Init2.dispose())
    const client1b = new v4Mod.RemoteResidentAdminClient({
      endpointUrl: `https://127.0.0.1:${v4Init2.addr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const derived2 = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: { id: 'emp-rbu', name: 'Employee 2', responsibility: 'help', instructions: 'help', revision: 2 },
      },
      tenantId: 'tenant-rbu',
      projectCode: 'proj-a',
      workspaceDir: empWs,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
      defaultModelCredentialRef: 'cred-1',
      inventory: caps.capabilities,
      desiredAudience: { dmMode: 'verified_grant_only', readers: [aliceU], approvers: [aliceU] },
    })
    const sub2 = await client1b.submitPublicationRequest(enrolled.deviceToken, {
      submissionRequestId: 'sub-rbu-2',
      manifest: derived2.manifest,
      files: derived2.files,
      audienceScope: 'narrow',
    })
    const dec2 = await client1b.decidePublicationRequest(enrolled.adminSession.sessionToken, {
      requestId: sub2.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: sub2.request.candidateRevisionId,
      expectedManifestDigest: sub2.request.manifestDigest,
      expectedAudienceDigest: sub2.request.requestedAudienceDigest,
      expectedAudienceScope: sub2.request.audienceScope,
      autoActivate: true,
      enableIngress: true,
    })
    const rRev2 = {
      revisionId: dec2.request.candidateRevisionId,
      generation: v4Init2.store.currentActiveState().generation,
    }
    const ipc1b = new TenantIpcClient({
      ingressId: 'ing-u2', socketPath: v4Init2.socketPath, targetTenantId: 'tenant-rbu', workspaceId: 'ws-a',
    })
    await ipc1b.connect()
    const rev2OutboxKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: aliceU.appId, tenantId: aliceU.tenantId, chatId: 'dm_u',
      chatType: 'p2p', senderFamily: aliceU.family, senderId: aliceU.value, eventId: 'evt-u-rev2',
    })
    await r1.routeStore.trackInFlightDelivery('tenant-rbu', rev2OutboxKey, rRev2.generation)
    const rev2OutboxSub = await ipc1b.submitDelivery({
      deliveryKey: rev2OutboxKey, requestId: randomUUID(), operatorId: 'op-1',
      prompt: 'Queued on unrevoked rev-2', sessionId: null, deploymentGeneration: rRev2.generation,
    })
    for (let i = 0; i < 60; i += 1) {
      if ((await ipc1b.getDelivery(rev2OutboxKey)).reconciliation.state !== 'admitted') break
      await new Promise(res => setTimeout(res, 25))
    }
    expect((await ipc1b.getDelivery(rev2OutboxKey)).reconciliation.state).toBe('completed')
    await ipc1b.close()
    await v4Init2.dispose()
    await r1.close()

    // Upgrade -> revoke ONLY superseded rev-1 on v5 -> recover back to v4!
    const sqlitePath = join(stateDir, 'tenant-runtime.sqlite')
    const backupDir = join(root, 'v4-backup')
    await upgradeStoreWithVerifiedBackup({ sqlitePath, backupDir })

    const r2 = await startRouteServer()
    cleanups.push(() => r2.close())
    const v5 = await bootResident(runtimePlugin, 'u5.sock')
    cleanups.push(() => v5.dispose())
    const adminV5 = v5.store.authenticateAdminSessionToken(enrolled.adminSession.sessionToken)
    await v5.store.revokeRevision(adminV5, rRev1.revisionId, 'older revision compromised')
    await v5.dispose()
    await r2.close()

    const rec = await recoverStoreForBinaryRollback({
      backupDir,
      newerSqlitePath: sqlitePath,
      outputSqlitePath: sqlitePath,
      targetSchemaVersion: 4,
      ingressSqlitePath,
    })
    expect(rec.ingressReconciliation?.activeRevisionId).toBe(rRev2.revisionId)
    expect(rec.ingressReconciliation?.activeIngressEnabled).toBe(true)
    expect(rec.ingressReconciliation?.purgedGenerations).toEqual([rRev1.generation])

    // Boot real v4: rev-2 stays active & serving, rev-1 outbox/gen/rollback are ALL denied!
    const r3 = await startRouteServer()
    cleanups.push(() => r3.close())
    const v4After = await bootResident(v4RuntimePlugin, 'u4.sock')
    cleanups.push(() => v4After.dispose())
    const clientAfter = new v4Mod.RemoteResidentAdminClient({
      endpointUrl: `https://127.0.0.1:${v4After.addr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const ipcAfter = new TenantIpcClient({
      ingressId: 'ing-u-after', socketPath: v4After.socketPath, targetTenantId: 'tenant-rbu', workspaceId: 'ws-a',
    })
    await ipcAfter.connect()
    cleanups.push(() => ipcAfter.close())

    expect(v4After.store.currentActiveState().activeRevisionId).toBe(rRev2.revisionId)
    expect(r3.routeStore.getTenantState('tenant-rbu')?.activeRevisionId).toBe(rRev2.revisionId)
    expect((await ipcAfter.authorizeResult({ deliveryKey: rev1OutboxKey, sessionId: rev1OutboxSub.sessionId })).decision).toBe('deny')
    expect((await ipcAfter.authorizeResult({ deliveryKey: rev2OutboxKey, sessionId: rev2OutboxSub.sessionId })).decision).toBe('allow')
    await expect(clientAfter.rollbackRevision(enrolled.adminSession.sessionToken, {
      rollbackRequestId: 'rb-to-rev1',
      targetRevisionId: rRev1.revisionId,
      expectedActiveRevisionId: rRev2.revisionId,
      enableIngress: true,
    })).rejects.toThrow(/TENANT_MISMATCH|Tenant|not authorized/i)

    const liveRev2Key = encodeIngressDeliveryKey({
      provider: 'feishu', appId: aliceU.appId, tenantId: aliceU.tenantId, chatId: 'dm_u',
      chatType: 'p2p', senderFamily: aliceU.family, senderId: aliceU.value, eventId: 'evt-u-live-rev2',
    })
    const liveRev2Sub = await ipcAfter.submitDelivery({
      deliveryKey: liveRev2Key, requestId: randomUUID(), operatorId: 'op-1',
      prompt: 'Live baseline request on unrevoked rev-2', sessionId: null, deploymentGeneration: rRev2.generation,
    })
    for (let i = 0; i < 60; i += 1) {
      if ((await ipcAfter.getDelivery(liveRev2Key)).reconciliation.state !== 'admitted') break
      await new Promise(res => setTimeout(res, 25))
    }
    expect((await ipcAfter.authorizeResult({ deliveryKey: liveRev2Key, sessionId: liveRev2Sub.sessionId })).decision).toBe('allow')
    await ipcAfter.close()
    await v4After.dispose()
    await r3.close()
  }, 90_000)

  it('fails closed with ROLLBACK_PROJECTION_UNSAFE and leaves outputs untouched when state cannot be safely projected to v4', async () => {
    const root = await makeTempDir('pa-unsafe-')
    const zero = '0'.repeat(64)
    const now = '2026-12-13T12:00:00.000Z'

    // Case 1: Unrevoked backup revision grants web_search which was disabled on v5 (v4 cannot enforce capability_disables!)
    const sqlite1 = join(root, 's1.sqlite')
    const backup1 = join(root, 'b1')
    const out1 = join(root, 'out1-dir', 'out1.sqlite')
    await mkdir(join(root, 'out1-dir'), { recursive: true })
    {
      const db = new DatabaseSync(sqlite1)
      db.exec('CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT')
      db.exec(`CREATE TABLE "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_revisions" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`)
      db.exec(`CREATE TABLE "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_active_state" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`)
      db.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run(CLOUD_DEPLOYMENT_DOMAIN_NAME, 4)
      db.prepare(`INSERT INTO "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_revisions" (key, value) VALUES (?, ?)`).run(
        'rev-web',
        JSON.stringify({
          revisionId: 'rev-web', tenantId: 'tenant-u', projectCode: 'proj-a', uploadRequestId: 'req-w',
          manifestDigest: zero,
          manifest: {
            manifestVersion: 2, protocolVersion: 1, tenantId: 'tenant-u', projectCode: 'proj-a',
            guidelinesFile: '', sourceKind: 'employee',
            dispatchTarget: { kind: 'agent', assistantId: 'emp-w' },
            target: { id: 'emp-w', name: 'Web Emp', sourceRevision: 1 },
            seats: [{
              seatId: 'lead', sourceProfileId: 'emp-w', role: 'lead', name: 'Web Emp',
              responsibility: 'search', prompt: '',
              modelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
              modelCredentialRef: 'cred-1', requiredTools: ['web_search'], requiredSkills: [],
            }],
            files: [],
            desiredAudience: { dmMode: 'verified_grant_only', groupReadable: false, groupDeliveryPolicy: 'dm_only', approvers: [], readers: [] },
          },
          snapshotVersion: 'v1', snapshotPath: '/tmp/s', status: 'active', generation: 1, ingressEnabled: true,
          createdAt: now, activatedAt: now, supersededAt: null, createdByTokenId: 'admin', lastActivationRequestId: null, lastError: null,
        }),
      )
      db.prepare(`INSERT INTO "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_active_state" (key, value) VALUES (?, ?)`).run(
        'current',
        JSON.stringify({
          id: 'current', tenantId: 'tenant-u', activeRevisionId: 'rev-web', generation: 1,
          previousRevisionId: null, previousGeneration: null, pendingActivation: null, releasedFeishuApps: {}, updatedAt: now,
        }),
      )
      db.close()
    }
    await upgradeStoreWithVerifiedBackup({ sqlitePath: sqlite1, backupDir: backup1 })
    {
      const db = new DatabaseSync(sqlite1)
      db.exec(`CREATE TABLE IF NOT EXISTS "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_capability_disables" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`)
      db.prepare(`INSERT INTO "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_capability_disables" (key, value) VALUES (?, ?)`).run(
        'emp-w:web_search:private',
        JSON.stringify({
          employeeId: 'emp-w', capability: 'web_search', audience: 'private',
          disabledAtSeq: 3, operationId: 'op-unsafe-1', disabledByMemberId: 'admin-1', disabledAt: now, reason: 'stop',
        }),
      )
      db.close()
    }
    await writeFile(out1, 'SENTINEL_UNTOUCHED')
    await expect(recoverStoreForBinaryRollback({
      backupDir: backup1,
      newerSqlitePath: sqlite1,
      outputSqlitePath: out1,
      targetSchemaVersion: 4,
    })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
    expect(await readFile(out1, 'utf8')).toBe('SENTINEL_UNTOUCHED')

    // Case 2: Schema-invalid ingress-routes.sqlite fails closed before mutating tenant or ingress outputs!
    const sqlite2 = join(root, 's2.sqlite')
    const backup2 = join(root, 'b2')
    const out2Dir = join(root, 'out2-dir')
    await mkdir(out2Dir, { recursive: true })
    const out2 = join(out2Dir, 'out2.sqlite')
    const badIngress = join(out2Dir, 'bad-ingress.sqlite')
    {
      const db = new DatabaseSync(sqlite2)
      db.exec('CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT')
      db.exec(`CREATE TABLE "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_revisions" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`)
      db.exec(`CREATE TABLE "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_active_state" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`)
      db.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run(CLOUD_DEPLOYMENT_DOMAIN_NAME, 4)
      db.prepare(`INSERT INTO "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_revisions" (key, value) VALUES (?, ?)`).run(
        'rev-0',
        JSON.stringify({
          revisionId: 'rev-0', tenantId: 'tenant-u', projectCode: 'proj-a', uploadRequestId: 'seed',
          manifestDigest: zero, manifest: null, snapshotVersion: null, snapshotPath: null,
          status: 'active', generation: 0, ingressEnabled: false, createdAt: now, activatedAt: now,
          supersededAt: null, createdByTokenId: 'system', lastActivationRequestId: null, lastError: null,
        }),
      )
      db.prepare(`INSERT INTO "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_active_state" (key, value) VALUES (?, ?)`).run(
        'current',
        JSON.stringify({
          id: 'current', tenantId: 'tenant-u', activeRevisionId: 'rev-0', generation: 0,
          previousRevisionId: null, previousGeneration: null, pendingActivation: null, releasedFeishuApps: {}, updatedAt: now,
        }),
      )
      db.close()

      const idb = new DatabaseSync(badIngress)
      idb.exec('CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT')
      idb.exec('CREATE TABLE "u_im_ingress_deployment_routes_active_routes" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
      idb.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run('im_ingress_deployment_routes', 2)
      idb.prepare('INSERT INTO "u_im_ingress_deployment_routes_active_routes" (key, value) VALUES (?, ?)').run(
        'tenant-u',
        JSON.stringify({ brokenFieldOnly: true }),
      )
      idb.close()
    }
    await upgradeStoreWithVerifiedBackup({ sqlitePath: sqlite2, backupDir: backup2 })
    await writeFile(out2, 'SENTINEL_OUT2')
    const badIngressBefore = await readFile(badIngress)
    await expect(recoverStoreForBinaryRollback({
      backupDir: backup2,
      newerSqlitePath: sqlite2,
      outputSqlitePath: out2,
      targetSchemaVersion: 4,
      ingressSqlitePath: badIngress,
    })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
    expect(await readFile(out2, 'utf8')).toBe('SENTINEL_OUT2')
    expect((await readFile(badIngress)).equals(badIngressBefore)).toBe(true)

    // Case 3: Active revision revoked while seed rev-0 is missing from backup fails closed with ROLLBACK_PROJECTION_UNSAFE!
    const sqlite3 = join(root, 's3.sqlite')
    const backup3 = join(root, 'b3')
    const out3Dir = join(root, 'out3-dir')
    await mkdir(out3Dir, { recursive: true })
    const out3 = join(out3Dir, 'out3.sqlite')
    {
      const db = new DatabaseSync(sqlite3)
      db.exec('CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT')
      db.exec(`CREATE TABLE "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_revisions" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`)
      db.exec(`CREATE TABLE "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_active_state" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`)
      db.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run(CLOUD_DEPLOYMENT_DOMAIN_NAME, 4)
      db.prepare(`INSERT INTO "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_revisions" (key, value) VALUES (?, ?)`).run(
        'rev-only',
        JSON.stringify({
          revisionId: 'rev-only', tenantId: 'tenant-u', projectCode: 'proj-a', uploadRequestId: 'req-only',
          manifestDigest: zero, manifest: null, snapshotVersion: null, snapshotPath: null,
          status: 'active', generation: 1, ingressEnabled: true, createdAt: now, activatedAt: now,
          supersededAt: null, createdByTokenId: 'admin', lastActivationRequestId: null, lastError: null,
        }),
      )
      db.prepare(`INSERT INTO "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_active_state" (key, value) VALUES (?, ?)`).run(
        'current',
        JSON.stringify({
          id: 'current', tenantId: 'tenant-u', activeRevisionId: 'rev-only', generation: 1,
          previousRevisionId: null, previousGeneration: null, pendingActivation: null, releasedFeishuApps: {}, updatedAt: now,
        }),
      )
      db.close()
    }
    await upgradeStoreWithVerifiedBackup({ sqlitePath: sqlite3, backupDir: backup3 })
    {
      const db = new DatabaseSync(sqlite3)
      const row = db.prepare(`SELECT value FROM "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_revisions" WHERE key = ?`).get('rev-only') as { value: string }
      const parsed = JSON.parse(row.value) as Record<string, unknown>
      parsed.revokedAt = now
      db.prepare(`UPDATE "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_revisions" SET value = ? WHERE key = ?`).run(JSON.stringify(parsed), 'rev-only')
      db.close()
    }
    await writeFile(out3, 'SENTINEL_OUT3')
    await expect(recoverStoreForBinaryRollback({
      backupDir: backup3,
      newerSqlitePath: sqlite3,
      outputSqlitePath: out3,
      targetSchemaVersion: 4,
    })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
    expect(await readFile(out3, 'utf8')).toBe('SENTINEL_OUT3')

    // Case 4: Symlink in publishRoot/versions or publishRoot/current, or missing referenced backup snapshot fails closed!
    const sqlite4 = join(root, 's4.sqlite')
    const backup4 = join(root, 'b4')
    const outDir4 = join(root, 'st4')
    const out4 = join(outDir4, 'tenant-runtime.sqlite')
    const pub4 = join(outDir4, 'deployments', 'snapshots')
    await mkdir(join(pub4, 'versions', 'v1'), { recursive: true, mode: 0o700 })
    await writeFile(join(pub4, 'versions', 'v1', 'guidelines.md'), '# Keep v1\n')
    await writeFile(join(pub4, 'current'), 'v1\n')
    await writeFile(join(root, 'evil-target.txt'), 'evil\n')
    {
      const db = new DatabaseSync(sqlite4)
      db.exec('CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT')
      db.exec(`CREATE TABLE "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_revisions" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`)
      db.exec(`CREATE TABLE "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_active_state" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`)
      db.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run(CLOUD_DEPLOYMENT_DOMAIN_NAME, 4)
      db.prepare(`INSERT INTO "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_revisions" (key, value) VALUES (?, ?)`).run(
        'rev-1',
        JSON.stringify({
          revisionId: 'rev-1', tenantId: 'tenant-u', projectCode: 'proj-a', uploadRequestId: 'req-1',
          manifestDigest: zero, manifest: null, snapshotVersion: 'v1', snapshotPath: join(pub4, 'versions', 'v1'),
          status: 'active', generation: 1, ingressEnabled: false, createdAt: now, activatedAt: now,
          supersededAt: null, createdByTokenId: 'admin', lastActivationRequestId: null, lastError: null,
        }),
      )
      db.prepare(`INSERT INTO "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_active_state" (key, value) VALUES (?, ?)`).run(
        'current',
        JSON.stringify({
          id: 'current', tenantId: 'tenant-u', activeRevisionId: 'rev-1', generation: 1,
          previousRevisionId: null, previousGeneration: null, pendingActivation: null, releasedFeishuApps: {}, updatedAt: now,
        }),
      )
      db.close()
    }
    await upgradeStoreWithVerifiedBackup({ sqlitePath: sqlite4, backupDir: backup4 })
    await writeFile(out4, 'SENTINEL_OUT4')
    await symlink(join(root, 'evil-target.txt'), join(pub4, 'versions', 'v2'))
    await expect(recoverStoreForBinaryRollback({
      backupDir: backup4,
      newerSqlitePath: sqlite4,
      outputSqlitePath: out4,
      targetSchemaVersion: 4,
    })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
    expect(await readFile(out4, 'utf8')).toBe('SENTINEL_OUT4')

    // Removing the symlink and replacing `current` with a symlink also fails closed without mutating out4!
    await rm(join(pub4, 'versions', 'v2'), { force: true })
    await rm(join(pub4, 'current'), { force: true })
    await symlink(join(root, 'evil-target.txt'), join(pub4, 'current'))
    await expect(recoverStoreForBinaryRollback({
      backupDir: backup4,
      newerSqlitePath: sqlite4,
      outputSqlitePath: out4,
      targetSchemaVersion: 4,
    })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
    expect(await readFile(out4, 'utf8')).toBe('SENTINEL_OUT4')

    // Missing still-referenced unrevoked backup snapshot directory v1 also fails closed!
    await rm(join(pub4, 'current'), { force: true })
    await writeFile(join(pub4, 'current'), 'v1\n')
    await rm(join(pub4, 'versions', 'v1'), { recursive: true, force: true })
    await expect(recoverStoreForBinaryRollback({
      backupDir: backup4,
      newerSqlitePath: sqlite4,
      outputSqlitePath: out4,
      targetSchemaVersion: 4,
    })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
    expect(await readFile(out4, 'utf8')).toBe('SENTINEL_OUT4')
  })

  it('reconciles v5 staged/activated/orphan snapshot versions so real legacy v4 publishes cleanly after rollback and follows through re-upgrade', async () => {
    const root = await makeTempDir('pa-v4-snap-')
    const { mod: v4Mod, runtimePlugin: v4RuntimePlugin } = await loadLegacyV4ImFeishu(root)

    const stateDir = join(root, 'st')
    const sessionsDir = join(root, 'ss')
    const wsDir = join(root, 'ws')
    const empWs = join(root, 'ew')
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(sessionsDir, { recursive: true, mode: 0o700 }),
      mkdir(wsDir, { recursive: true, mode: 0o700 }),
      mkdir(empWs, { recursive: true, mode: 0o700 }),
    ])
    await chmod(stateDir, 0o700)
    await chmod(wsDir, 0o700)
    await writeFile(join(empWs, 'guidelines.md'), '# Guidelines v1\nFollow verified rules.\n')

    const cert = await generateSelfSignedCert(root)
    const registerPath = join(root, 'admin-register.json')
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-sn',
      organizationName: 'Snapshot Rollback Org',
      firstAdmin: {
        memberId: 'admin-1',
        displayName: 'Admin One',
        sshPrincipal: 'admin-1@host',
        authorizedProjects: ['proj-a'],
      },
      hostActor: 'it-root',
    })
    const sqlitePath = join(stateDir, 'tenant-runtime.sqlite')
    const publishRoot = join(stateDir, 'deployments', 'snapshots')
    const alice: VerifiedPerson = {
      provider: 'feishu', appId: 'cli_sn', tenantId: 'org_sn', family: 'open_id', value: 'ou_alice_sn',
    }
    const route = { provider: 'deepseek-official', model: 'deepseek-chat' } as const

    class LocalReplyAdapter extends LlmAdapter {
      async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'ok' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const bootResident = async (plugin: typeof runtimePlugin, sockName: string) => {
      const ctx = new Context()
      await mountAgentLoopTestDependencies(ctx)
      for (const name of ['ask_user_question', 'read', 'write', 'edit'] as const) {
        if (ctx.tools.get(name) === undefined) {
          ctx.tools.register(defineTool({
            name,
            description: `stub ${name}`,
            parameters: { file_path: { type: 'string' } },
            output: { schema: { type: 'string' }, render: (_args, val) => [{ type: 'text', text: val }] },
            execute: () => Promise.resolve('OK'),
          }))
        }
      }
      ctx.llm.registerAdapter(['deepseek-official'], new LocalReplyAdapter())
      await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      const sock = join(root, sockName)
      await ctx.plugin(plugin, {
        tenantId: 'tenant-sn',
        operatorIds: ['op-1'],
        stateDirectory: stateDir,
        cwd: wsDir,
        socketPath: sock,
        resident: true,
        modelSelection: route,
        adminTls: {
          host: '127.0.0.1',
          port: 0,
          certPath: cert.certPath,
          keyPath: cert.keyPath,
          adminRegisterPath: registerPath,
          authorizedProjects: ['proj-a'],
          availableModelRoutes: [route],
          provisionedModelCredentialRefs: ['cred-deepseek-prod'],
        },
      })
      const addr = ctx.get('imAdminTlsAddress')!
      const store = ctx.get('imCloudDeployment')!
      let disposed = false
      return {
        addr,
        store,
        dispose: async () => {
          if (disposed) return
          disposed = true
          await ctx.fiber.dispose().catch(() => undefined)
        },
      }
    }

    // 1. On REAL legacy v4: enroll admin, activate rev-1 (v1), and publish an unrevoked shared employee rev-2 (v2)!
    const v4Init = await bootResident(v4RuntimePlugin, 'v4i.sock')
    cleanups.push(() => v4Init.dispose())
    const v4Client1 = new v4Mod.RemoteResidentAdminClient({
      endpointUrl: `https://127.0.0.1:${v4Init.addr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const adminKeys = v4Mod.generateDeviceKeyPair()
    const begun = await v4Client1.beginFirstAdminEnrollment({
      memberId: 'admin-1',
      deviceLabel: 'Admin Mac',
      publicKeyPem: adminKeys.publicKeyPem,
    })
    await v4Init.store.verifySshChallenge({
      tenantId: 'tenant-sn',
      challengeId: begun.challengeId,
      nonce: begun.nonce,
      memberId: 'admin-1',
      deviceId: begun.deviceId,
      publicKeyFingerprint: adminKeys.publicKeyFingerprint,
      verifiedSshPrincipal: 'admin-1@host',
      sshKeyKind: 'admin_personal',
    })
    const enrolled = await v4Client1.completeFirstAdminEnrollment({
      enrollmentId: begun.enrollmentId,
      challengeId: begun.challengeId,
      signatureBase64: v4Mod.signDeviceProof(adminKeys.privateKeyPem, begun.proofChallenge),
    })
    const v4Caps = await v4Client1.probeCapabilities()
    const derivedRev1 = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { id: 'emp-v4-1', name: 'Emp V4 1', responsibility: 'r', instructions: 'i', revision: 1 } },
      tenantId: 'tenant-sn',
      projectCode: 'proj-a',
      workspaceDir: empWs,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: route,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: v4Caps.capabilities,
      desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
    })
    const sub1 = await v4Client1.submitPublicationRequest(enrolled.deviceToken, {
      submissionRequestId: 'sub-sn-v4-1',
      manifest: derivedRev1.manifest,
      files: derivedRev1.files,
      audienceScope: 'narrow',
    })
    await v4Client1.decidePublicationRequest(enrolled.adminSession.sessionToken, {
      requestId: sub1.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: sub1.request.candidateRevisionId,
      expectedManifestDigest: sub1.request.manifestDigest,
      expectedAudienceDigest: sub1.request.requestedAudienceDigest,
      expectedAudienceScope: sub1.request.audienceScope,
      autoActivate: true,
      enableIngress: false,
    })
    const derivedSharedKeep = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { id: 'emp-keep-v2', name: 'Keep Shared', responsibility: 'keep', instructions: 'keep', revision: 1 } },
      tenantId: 'tenant-sn',
      projectCode: 'proj-a',
      workspaceDir: empWs,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: route,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: v4Caps.capabilities,
      desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
    })
    const adminActor = v4Init.store.authenticateAdminSessionToken(enrolled.adminSession.sessionToken)
    await v4Init.store.setSharedPublishing(adminActor, true)
    const devActor = v4Init.store.authenticateDeviceToken(enrolled.deviceToken)
    const sharedKeep = await v4Init.store.publishSharedEmployee(
      devActor,
      derivedSharedKeep.manifest,
      Array.from(derivedSharedKeep.files.entries(), ([relativePath, content]) => ({ relativePath, content })),
    )
    expect(sharedKeep.employee.revisionId).toBe('rev-2')
    await v4Init.dispose()

    // 2. Upgrade v4 -> v5 with verified pre-upgrade backup.
    const backupDir = join(root, 'backup-v4')
    await upgradeStoreWithVerifiedBackup({ sqlitePath, backupDir })

    // 3. On v5: stage a pending Phase A candidate (rev-3 -> versions/v3), stage+activate rev-4 (versions/v4,
    //    advancing publishRoot/current -> v4!), revoke rev-1 and rev-3, and create an orphan versions/v5 directory!
    const v5Boot = await bootResident(runtimePlugin, 'v5a.sock')
    cleanups.push(() => v5Boot.dispose())
    const v5Client = new RemoteResidentAdminClient({
      endpointUrl: `https://127.0.0.1:${v5Boot.addr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const v5Caps = await v5Client.probeCapabilities()
    const derivedV5Draft = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { id: 'emp-v5-draft', name: 'V5 Draft', responsibility: 'd', instructions: 'd', revision: 1 } },
      tenantId: 'tenant-sn',
      projectCode: 'proj-a',
      workspaceDir: empWs,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: route,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: v5Caps.capabilities,
      desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
    })
    const subV5Pending = await v5Client.submitPublicationRequest(enrolled.deviceToken, {
      submissionRequestId: 'sub-sn-v5-draft-3',
      manifest: derivedV5Draft.manifest,
      files: derivedV5Draft.files,
      audienceScope: 'narrow',
    })
    expect(subV5Pending.request.candidateRevisionId).toBe('rev-3')

    const derivedV5Active = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { id: 'emp-v5-active', name: 'V5 Active', responsibility: 'a', instructions: 'a', revision: 1 } },
      tenantId: 'tenant-sn',
      projectCode: 'proj-a',
      workspaceDir: empWs,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: route,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: v5Caps.capabilities,
      desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
    })
    const subV5Active = await v5Client.submitPublicationRequest(enrolled.deviceToken, {
      submissionRequestId: 'sub-sn-v5-active-4',
      manifest: derivedV5Active.manifest,
      files: derivedV5Active.files,
      audienceScope: 'narrow',
    })
    await v5Client.decidePublicationRequest(enrolled.adminSession.sessionToken, {
      requestId: subV5Active.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: subV5Active.request.candidateRevisionId,
      expectedManifestDigest: subV5Active.request.manifestDigest,
      expectedAudienceDigest: subV5Active.request.requestedAudienceDigest,
      expectedAudienceScope: subV5Active.request.audienceScope,
      autoActivate: true,
      enableIngress: false,
    })
    expect((await readFile(join(publishRoot, 'current'), 'utf8')).trim()).toBe('v4')

    const v5Admin = v5Boot.store.authenticateAdminSessionToken(enrolled.adminSession.sessionToken)
    await v5Boot.store.revokeRevision(v5Admin, 'rev-1', 'revoke active pre-upgrade rev-1')
    await v5Boot.store.revokeRevision(v5Admin, 'rev-3', 'revoke v5 pending rev-3')
    await v5Boot.store.disableEmployeeCapability(v5Admin, {
      employeeId: 'emp-v5-active',
      capability: 'web_search',
      audience: 'private',
      expectedAuthorizationSeq: v5Boot.store.currentAuthorizationSeq(),
      operationId: 'op-sn-disable-search',
      reason: 'security disable',
    })
    await v5Boot.dispose()

    // Simulate a crashed v5 staging rename that left an orphan versions/v5 directory on disk!
    await mkdir(join(publishRoot, 'versions', 'v5'), { recursive: true, mode: 0o700 })
    await writeFile(join(publishRoot, 'versions', 'v5', 'guidelines.md'), '# Orphan v5 draft\n', { mode: 0o444 })

    // 4. Roll back via recoverStoreForBinaryRollback!
    const rec = await recoverStoreForBinaryRollback({
      backupDir,
      newerSqlitePath: sqlitePath,
      outputSqlitePath: sqlitePath,
      targetSchemaVersion: 4,
    })
    expect(rec.snapshotReconciliation.onDiskSnapshotVersions).toEqual(['v1', 'v2', 'v3', 'v4', 'v5'])
    expect(rec.snapshotReconciliation.preservedReferencedSnapshotVersions).toEqual(['v2'])
    expect(rec.snapshotReconciliation.reservedRevisionIds).toEqual(['rev-3', 'rev-4', 'rev-5'])
    expect(rec.snapshotReconciliation.reservedSnapshotVersions).toEqual(['v3', 'v4', 'v5'])
    expect(rec.snapshotReconciliation.nextAllocatedRevisionId).toBe('rev-6')
    expect(rec.snapshotReconciliation.nextAllocatedSnapshotVersion).toBe('v6')
    expect(rec.snapshotReconciliation.previousCurrentPointer).toBe('v4')
    expect(rec.snapshotReconciliation.reconciledCurrentPointer).toBeNull()
    expect(rec.snapshotReconciliation.currentPointerUpdated).toBe(true)
    expect(rec.snapshotReconciliation.currentPointerBackupPath).not.toBeNull()
    expect((await readFile(rec.snapshotReconciliation.currentPointerBackupPath!, 'utf8')).trim()).toBe('v4')
    // No directories blindly deleted; still-referenced v2 intact!
    expect((await readdir(join(publishRoot, 'versions'))).sort()).toEqual(['v1', 'v2', 'v3', 'v4', 'v5'])
    expect(await readFile(join(publishRoot, 'versions', 'v2', 'guidelines.md'), 'utf8')).toBe('# Guidelines v1\nFollow verified rules.\n')

    // 5. Boot REAL legacy v4 and verify normal stage/submission/publication + unrevoked controls + revoked denial!
    const v4Back = await bootResident(v4RuntimePlugin, 'v4b.sock')
    cleanups.push(() => v4Back.dispose())
    const v4Client2 = new v4Mod.RemoteResidentAdminClient({
      endpointUrl: `https://127.0.0.1:${v4Back.addr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    // Revoked rev-1 and reserved rev-3/rev-4 cannot be reactivated!
    await expect(v4Client2.activateRevision(enrolled.adminSession.sessionToken, {
      activationRequestId: 'act-sn-deny-1',
      revisionId: 'rev-1',
      expectedActiveRevisionId: 'rev-0',
      enableIngress: false,
    })).rejects.toMatchObject({ code: 'TENANT_MISMATCH' })
    await expect(v4Client2.activateRevision(enrolled.adminSession.sessionToken, {
      activationRequestId: 'act-sn-deny-3',
      revisionId: 'rev-3',
      expectedActiveRevisionId: 'rev-0',
      enableIngress: false,
    })).rejects.toMatchObject({ code: 'TENANT_MISMATCH' })

    // Still-referenced unrevoked shared employee rev-2 (v2) remains available on real v4!
    const v4DevActor = v4Back.store.authenticateDeviceToken(enrolled.deviceToken)
    expect(v4Back.store.listSharedEmployees(v4DevActor).employees.map(e => e.employeeId)).toEqual([
      sharedKeep.employee.employeeId,
    ])

    // Normal replacement submitPublicationRequest + approval + activation on REAL legacy v4 succeeds (allocates rev-6 / v6)!
    await writeFile(join(empWs, 'guidelines.md'), '# Replacement v6 on legacy v4\n')
    const v4Caps2 = await v4Client2.probeCapabilities()
    const derivedV4Rep = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { id: 'emp-v4-rep', name: 'Replacement V4', responsibility: 'rep', instructions: 'rep', revision: 2 } },
      tenantId: 'tenant-sn',
      projectCode: 'proj-a',
      workspaceDir: empWs,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: route,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: v4Caps2.capabilities,
      desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
    })
    const subRep = await v4Client2.submitPublicationRequest(enrolled.deviceToken, {
      submissionRequestId: 'sub-sn-v4-rep-6',
      manifest: derivedV4Rep.manifest,
      files: derivedV4Rep.files,
      audienceScope: 'narrow',
    })
    expect(subRep.request.candidateRevisionId).toBe('rev-6')
    const decRep = await v4Client2.decidePublicationRequest(enrolled.adminSession.sessionToken, {
      requestId: subRep.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: subRep.request.candidateRevisionId,
      expectedManifestDigest: subRep.request.manifestDigest,
      expectedAudienceDigest: subRep.request.requestedAudienceDigest,
      expectedAudienceScope: subRep.request.audienceScope,
      autoActivate: true,
      enableIngress: false,
    })
    expect(decRep.request.status).toBe('activated')
    expect((await readFile(join(publishRoot, 'current'), 'utf8')).trim()).toBe('v6')

    // Normal stageRevision on REAL legacy v4 also succeeds cleanly (allocates rev-7 / v7)!
    const stagedV4 = await v4Client2.stageRevision(enrolled.adminSession.sessionToken, {
      uploadRequestId: 'stage-sn-v4-7',
      manifest: derivedV4Rep.manifest,
      files: derivedV4Rep.files,
    })
    expect(stagedV4.revision.revisionId).toBe('rev-7')
    expect(stagedV4.revision.snapshotVersion).toBe('v7')
    await v4Back.dispose()

    // 6. Re-upgrade v4 -> v5 and verify revocations, active replacement, preserved artifacts, and next allocation (rev-8 / v8)!
    const reupBackupDir = join(root, 'backup-reup')
    await upgradeStoreWithVerifiedBackup({ sqlitePath, backupDir: reupBackupDir })
    const v5Reup = await bootResident(runtimePlugin, 'v5b.sock')
    cleanups.push(() => v5Reup.dispose())
    expect(v5Reup.store.currentActiveState().activeRevisionId).toBe('rev-6')
    expect(v5Reup.store.currentAuthorizationSeq()).toBeGreaterThanOrEqual(1)
    expect(v5Reup.store.listDisabledCapabilities('emp-v5-active').some(d => d.employeeId === 'emp-v5-active' && d.capability === 'web_search')).toBe(true)
    const inspectDb = new DatabaseSync(sqlitePath, { readOnly: true })
    try {
      const r1 = JSON.parse((inspectDb.prepare(`SELECT value FROM "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_revisions" WHERE key = 'rev-1'`).get() as { value: string }).value) as Record<string, unknown>
      const r3 = JSON.parse((inspectDb.prepare(`SELECT value FROM "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_revisions" WHERE key = 'rev-3'`).get() as { value: string }).value) as Record<string, unknown>
      const r6 = JSON.parse((inspectDb.prepare(`SELECT value FROM "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_revisions" WHERE key = 'rev-6'`).get() as { value: string }).value) as Record<string, unknown>
      expect(typeof r1.revokedAt).toBe('string')
      expect(typeof r3.revokedAt).toBe('string')
      expect(r6.revokedAt).toBeUndefined()
    } finally {
      inspectDb.close()
    }
    const v5Client2 = new RemoteResidentAdminClient({
      endpointUrl: `https://127.0.0.1:${v5Reup.addr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const v5Caps2 = await v5Client2.probeCapabilities()
    const derivedV5Next = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { id: 'emp-v5-next', name: 'V5 Next', responsibility: 'n', instructions: 'n', revision: 1 } },
      tenantId: 'tenant-sn',
      projectCode: 'proj-a',
      workspaceDir: empWs,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: route,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: v5Caps2.capabilities,
      desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
    })
    const subV5Next = await v5Client2.submitPublicationRequest(enrolled.deviceToken, {
      submissionRequestId: 'sub-sn-v5-next-8',
      manifest: derivedV5Next.manifest,
      files: derivedV5Next.files,
      audienceScope: 'narrow',
    })
    expect(subV5Next.request.candidateRevisionId).toBe('rev-8')
    expect((await readdir(join(publishRoot, 'versions'))).sort()).toEqual(['v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7', 'v8'])
    await v5Reup.dispose()
  }, 90_000)

  it('preserves revocations, withdrawn shared employees, capability disables, sequence, and reconciliation across duplicate in-place recover-rollback on real legacy v4 and refuses to clobber live v4 updates', async () => {
    const root = await makeTempDir('pa-v4-idem-')
    const { mod: v4Mod, runtimePlugin: v4RuntimePlugin } = await loadLegacyV4ImFeishu(root)

    const stateDir = join(root, 'st')
    const ingressDir = join(root, 'ing')
    const sessionsDir = join(root, 'ss')
    const wsDir = join(root, 'ws')
    const empWs = join(root, 'ew')
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(ingressDir, { recursive: true, mode: 0o700 }),
      mkdir(sessionsDir, { recursive: true, mode: 0o700 }),
      mkdir(wsDir, { recursive: true, mode: 0o700 }),
      mkdir(empWs, { recursive: true, mode: 0o700 }),
    ])
    await chmod(stateDir, 0o700)
    await chmod(wsDir, 0o700)
    await writeFile(join(empWs, 'guidelines.md'), '# Guidelines Idem v1\nFollow verified rules.\n')

    // Build a source-plane shim release dir so the real operator CLI script exercises src/store-recovery.ts even on a clean tree.
    const shimReleaseDir = join(root, 'shim-rel')
    const shimPkgDir = join(shimReleaseDir, 'node_modules', '@deepseek-ai', 'dsh-experimental-im-feishu')
    const shimLibDir = join(shimPkgDir, 'lib')
    await mkdir(shimLibDir, { recursive: true })
    await writeFile(join(shimPkgDir, 'package.json'), '{"type":"module"}\n')
    const storeRecoverySrcUrl = pathToFileURL(join(REPO_ROOT, 'packages/experimental/im-feishu/src/store-recovery.ts')).href
    await writeFile(join(shimLibDir, 'store-recovery.js'), `export * from ${JSON.stringify(storeRecoverySrcUrl)}\n`)
    const recoveryCliScript = join(REPO_ROOT, 'scripts/linux-release/octopus-store-recovery.mjs')
    const tsxEsmImport = import.meta.resolve('tsx/esm')
    const canRunRecoveryCliDirectly = process.platform !== 'linux' || process.getuid?.() === 0

    const runRecoveryCli = async (args: readonly string[]): Promise<{
      readonly ok: boolean
      readonly code: number
      readonly stdout: string
      readonly stderr: string
    }> => {
      try {
        const res = await execFile(process.execPath, [
          '--import', tsxEsmImport,
          recoveryCliScript,
          ...args,
          '--release-dir', shimReleaseDir,
          '--skip-host-reconcile',
        ], { env: { ...process.env } })
        return { ok: true, code: 0, stdout: res.stdout, stderr: res.stderr }
      } catch (error) {
        const err = error as { readonly code?: number; readonly stdout?: string; readonly stderr?: string }
        return {
          ok: false,
          code: typeof err.code === 'number' ? err.code : 1,
          stdout: err.stdout ?? '',
          stderr: err.stderr ?? '',
        }
      }
    }

    const cert = await generateSelfSignedCert(root)
    const registerPath = join(root, 'admin-register.json')
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-id',
      organizationName: 'Idempotent Rollback Org',
      firstAdmin: {
        memberId: 'admin-1',
        displayName: 'Admin One',
        sshPrincipal: 'admin-1@host',
        authorizedProjects: ['proj-a'],
      },
      hostActor: 'it-root',
    })
    const sqlitePath = join(stateDir, 'tenant-runtime.sqlite')
    const ingressSqlitePath = join(ingressDir, 'ingress-routes.sqlite')
    const publishRoot = join(stateDir, 'deployments', 'snapshots')
    const alice: VerifiedPerson = {
      provider: 'feishu', appId: 'cli_id', tenantId: 'org_id', family: 'open_id', value: 'ou_alice_id',
    }
    const route = { provider: 'deepseek-official', model: 'deepseek-chat' } as const

    class IdemReplyAdapter extends LlmAdapter {
      async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'idem-ok' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'idem-ok' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const bootResident = async (plugin: typeof runtimePlugin, sockName: string) => {
      const ctx = new Context()
      await mountAgentLoopTestDependencies(ctx)
      for (const name of ['ask_user_question', 'read', 'write', 'edit'] as const) {
        if (ctx.tools.get(name) === undefined) {
          ctx.tools.register(defineTool({
            name,
            description: `stub ${name}`,
            parameters: { file_path: { type: 'string' } },
            output: { schema: { type: 'string' }, render: (_args, val) => [{ type: 'text', text: val }] },
            execute: () => Promise.resolve('OK'),
          }))
        }
      }
      ctx.llm.registerAdapter(['deepseek-official'], new IdemReplyAdapter())
      await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      await ctx.plugin(plugin, {
        tenantId: 'tenant-id',
        operatorIds: ['op-1'],
        stateDirectory: stateDir,
        cwd: wsDir,
        socketPath: join(root, sockName),
        resident: true,
        modelSelection: route,
        adminTls: {
          host: '127.0.0.1',
          port: 0,
          certPath: cert.certPath,
          keyPath: cert.keyPath,
          adminRegisterPath: registerPath,
          authorizedProjects: ['proj-a'],
          availableModelRoutes: [route],
          provisionedModelCredentialRefs: ['cred-deepseek-prod'],
        },
      })
      const addr = ctx.get('imAdminTlsAddress')!
      const store = ctx.get('imCloudDeployment')!
      let disposed = false
      return {
        addr,
        store,
        dispose: async () => {
          if (disposed) return
          disposed = true
          await ctx.fiber.dispose().catch(() => undefined)
        },
      }
    }

    // 1. On REAL legacy v4: enroll admin, activate rev-1 (v1), and publish TWO shared employees on unrevoked rev-2 (v2):
    //    one unrevoked control (emp-keep) and one that will be withdrawn on v5 (emp-withdraw-v5).
    const v4Init = await bootResident(v4RuntimePlugin, 'v4i.sock')
    cleanups.push(() => v4Init.dispose())
    const v4Client = new v4Mod.RemoteResidentAdminClient({
      endpointUrl: `https://127.0.0.1:${v4Init.addr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const keys = generateDeviceKeyPair()
    const begun = await v4Client.beginFirstAdminEnrollment({
      memberId: 'admin-1',
      deviceLabel: 'Idem Admin Mac',
      publicKeyPem: keys.publicKeyPem,
    })
    await v4Init.store.verifySshChallenge({
      tenantId: 'tenant-id',
      challengeId: begun.challengeId,
      nonce: begun.nonce,
      memberId: 'admin-1',
      deviceId: begun.deviceId,
      publicKeyFingerprint: keys.publicKeyFingerprint,
      verifiedSshPrincipal: 'admin-1@host',
      sshKeyKind: 'admin_personal',
    })
    const enrolled = await v4Client.completeFirstAdminEnrollment({
      enrollmentId: begun.enrollmentId,
      challengeId: begun.challengeId,
      signatureBase64: signDeviceProof(keys.privateKeyPem, begun.proofChallenge),
    })
    const v4Caps = await v4Client.probeCapabilities()
    const derivedRev1 = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { id: 'emp-active-rev1', name: 'Active Rev1', responsibility: 'help', instructions: 'help', revision: 1 } },
      tenantId: 'tenant-id',
      projectCode: 'proj-a',
      workspaceDir: empWs,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: route,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: v4Caps.capabilities,
      desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
    })
    const sub1 = await v4Client.submitPublicationRequest(enrolled.deviceToken, {
      submissionRequestId: 'sub-id-v4-1',
      manifest: derivedRev1.manifest,
      files: derivedRev1.files,
      audienceScope: 'narrow',
    })
    await v4Client.decidePublicationRequest(enrolled.adminSession.sessionToken, {
      requestId: sub1.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: sub1.request.candidateRevisionId,
      expectedManifestDigest: sub1.request.manifestDigest,
      expectedAudienceDigest: sub1.request.requestedAudienceDigest,
      expectedAudienceScope: sub1.request.audienceScope,
      autoActivate: true,
      enableIngress: false,
    })
    const derivedKeep = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { id: 'emp-keep', name: 'Keep Shared', responsibility: 'keep', instructions: 'keep', revision: 1 } },
      tenantId: 'tenant-id',
      projectCode: 'proj-a',
      workspaceDir: empWs,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: route,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: v4Caps.capabilities,
      desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
    })
    const v4Admin = v4Init.store.authenticateAdminSessionToken(enrolled.adminSession.sessionToken)
    await v4Init.store.setSharedPublishing(v4Admin, true)
    const v4DevActor = v4Init.store.authenticateDeviceToken(enrolled.deviceToken)
    const sharedKeep = await v4Init.store.publishSharedEmployee(
      v4DevActor,
      derivedKeep.manifest,
      Array.from(derivedKeep.files.entries(), ([relativePath, content]) => ({ relativePath, content })),
    )
    const derivedWithdraw = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { id: 'emp-withdraw-v5', name: 'Withdraw On V5', responsibility: 'w', instructions: 'w', revision: 1 } },
      tenantId: 'tenant-id',
      projectCode: 'proj-a',
      workspaceDir: empWs,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: route,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: v4Caps.capabilities,
      desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
    })
    const sharedWithdraw = await v4Init.store.publishSharedEmployee(
      v4DevActor,
      derivedWithdraw.manifest,
      Array.from(derivedWithdraw.files.entries(), ([relativePath, content]) => ({ relativePath, content })),
    )
    await v4Init.dispose()

    // Seed matching ingress-routes.sqlite pointing at rev-1 (generation 1).
    {
      const idb = new DatabaseSync(ingressSqlitePath)
      idb.exec('CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT')
      idb.exec('CREATE TABLE "u_im_ingress_deployment_routes_active_routes" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
      idb.exec('CREATE TABLE "u_im_ingress_deployment_routes_prepared_requests" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
      idb.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run('im_ingress_deployment_routes', 2)
      idb.prepare('INSERT INTO "u_im_ingress_deployment_routes_active_routes" (key, value) VALUES (?, ?)').run(
        'tenant-id',
        JSON.stringify({
          tenantId: 'tenant-id',
          activeRevisionId: 'rev-1',
          activeGeneration: 1,
          activeIngressEnabled: true,
          activeGroupRoute: null,
          previousRevisionId: 'rev-0',
          previousGeneration: 0,
          previousGroupRoute: null,
          retainedGenerations: {
            '0': { generation: 0, revisionId: 'rev-0', ingressEnabled: false, groupRoute: null },
            '1': { generation: 1, revisionId: 'rev-1', ingressEnabled: true, groupRoute: null },
          },
          inFlightDeliveryGenerations: {},
          releasedFeishuApps: {},
          updatedAt: new Date().toISOString(),
        }),
      )
      idb.close()
    }

    // 2. Upgrade v4 -> v5 with verified backup.
    const backupDir = join(root, 'backup-v4')
    await upgradeStoreWithVerifiedBackup({ sqlitePath, backupDir })

    // 3. On v5: revoke rev-1, withdraw emp-withdraw-v5, stage+revoke rev-4,
    //    stage unrevoked rev-5, disable capability, and write 1 web audit row!
    const v5Boot = await bootResident(runtimePlugin, 'v5a.sock')
    cleanups.push(() => v5Boot.dispose())
    const v5Client = new RemoteResidentAdminClient({
      endpointUrl: `https://127.0.0.1:${v5Boot.addr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const adminActor = v5Boot.store.authenticateAdminSessionToken(enrolled.adminSession.sessionToken)
    await v5Boot.store.revokeRevision(adminActor, 'rev-1', 'revoke active v4 rev on v5')
    await v5Boot.store.unpublishSharedEmployee(adminActor, sharedWithdraw.employee.employeeId, sharedWithdraw.employee.revisionId)
    const v5Caps = await v5Client.probeCapabilities()
    const derivedRev4 = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { id: 'emp-v5-revoked', name: 'V5 Revoked Draft', responsibility: 'r', instructions: 'r', revision: 1 } },
      tenantId: 'tenant-id',
      projectCode: 'proj-a',
      workspaceDir: empWs,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: route,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: v5Caps.capabilities,
      desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
    })
    const subRev4 = await v5Client.submitPublicationRequest(enrolled.deviceToken, {
      submissionRequestId: 'sub-id-v5-rev4',
      manifest: derivedRev4.manifest,
      files: derivedRev4.files,
      audienceScope: 'narrow',
    })
    await v5Boot.store.revokeRevision(adminActor, subRev4.request.candidateRevisionId, 'revoke v5 candidate')
    const derivedRev5Unrevoked = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { id: 'emp-v5-unrevoked-draft', name: 'V5 Unrevoked Draft', responsibility: 'd', instructions: 'd', revision: 1 } },
      tenantId: 'tenant-id',
      projectCode: 'proj-a',
      workspaceDir: empWs,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: route,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: v5Caps.capabilities,
      desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
    })
    const subRev5Unrevoked = await v5Client.submitPublicationRequest(enrolled.deviceToken, {
      submissionRequestId: 'sub-id-v5-unrevoked-draft',
      manifest: derivedRev5Unrevoked.manifest,
      files: derivedRev5Unrevoked.files,
      audienceScope: 'narrow',
    })
    const disableRes = await v5Boot.store.disableEmployeeCapability(adminActor, {
      employeeId: 'emp-v5-web-disabled',
      capability: 'web_search',
      audience: 'private',
      expectedAuthorizationSeq: v5Boot.store.currentAuthorizationSeq(),
      operationId: 'op-idem-disable-1',
      reason: 'security disable before double rollback',
    })
    const expectedAuthSeq = disableRes.authorizationSeq
    await v5Boot.dispose()
    {
      const db = new DatabaseSync(sqlitePath)
      db.exec(`CREATE TABLE IF NOT EXISTS "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_web_dispatch_audit" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`)
      db.prepare(`INSERT OR REPLACE INTO "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_web_dispatch_audit" (key, value) VALUES (?, ?)`)
        .run('audit-idem-1', JSON.stringify({ auditId: 'audit-idem-1', outcome: 'allowed' }))
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      db.close()
    }

    // 4. Run #1 AND duplicate in-place Run #2 via the REAL operator CLI (where permitted) + Run #3 via unit API!
    let run1: Awaited<ReturnType<typeof recoverStoreForBinaryRollback>>
    let run2: Awaited<ReturnType<typeof recoverStoreForBinaryRollback>>
    if (canRunRecoveryCliDirectly) {
      const cliArgs = [
        'recover-rollback',
        '--backup-dir', backupDir,
        '--newer-sqlite', sqlitePath,
        '--output-sqlite', sqlitePath,
        '--ingress-sqlite', ingressSqlitePath,
        '--target-schema-version', '4',
      ] as const
      const cli1 = await runRecoveryCli(cliArgs)
      expect(cli1.ok, `CLI Run #1 failed: ${cli1.stderr}`).toBe(true)
      run1 = JSON.parse(cli1.stdout) as Awaited<ReturnType<typeof recoverStoreForBinaryRollback>>

      const cli2 = await runRecoveryCli(cliArgs)
      expect(cli2.ok, `CLI Run #2 (in-place retry) failed: ${cli2.stderr}`).toBe(true)
      run2 = JSON.parse(cli2.stdout) as Awaited<ReturnType<typeof recoverStoreForBinaryRollback>>
    } else {
      const blocked = await runRecoveryCli([
        'recover-rollback',
        '--backup-dir', backupDir,
        '--newer-sqlite', sqlitePath,
        '--output-sqlite', sqlitePath,
        '--target-schema-version', '4',
      ])
      expect(blocked.ok).toBe(false)
      expect(blocked.stderr).toContain('ADMIN_REQUIRED')
      run1 = await recoverStoreForBinaryRollback({
        backupDir, newerSqlitePath: sqlitePath, outputSqlitePath: sqlitePath, ingressSqlitePath, targetSchemaVersion: 4,
      })
      run2 = await recoverStoreForBinaryRollback({
        backupDir, newerSqlitePath: sqlitePath, outputSqlitePath: sqlitePath, ingressSqlitePath, targetSchemaVersion: 4,
      })
    }
    const run3 = await recoverStoreForBinaryRollback({
      backupDir, newerSqlitePath: sqlitePath, outputSqlitePath: sqlitePath, ingressSqlitePath, targetSchemaVersion: 4,
    })

    for (const receipt of [run1, run2, run3]) {
      expect(receipt.restoredSchemaVersion).toBe(4)
      expect(receipt.preservedRevocations.highestAuthorizationSeq).toBe(expectedAuthSeq)
      expect(receipt.preservedRevocations.capabilityDisables).toHaveLength(1)
      expect(receipt.preservedRevocations.capabilityDisables[0]?.operationId).toBe('op-idem-disable-1')
      // Exact revoked set: rev-1 and revoked v5 candidate ONLY — unrevoked v5 draft must NOT be manufactured into revokedRevisionIds!
      expect(receipt.preservedRevocations.revokedRevisionIds).toEqual(
        ['rev-1', subRev4.request.candidateRevisionId].sort(),
      )
      expect(receipt.preservedRevocations.revokedRevisionIds).not.toContain(subRev5Unrevoked.request.candidateRevisionId)
      expect(receipt.preservedRevocations.appliedRevokedRevisionIds).toEqual(['rev-1'])
      expect(receipt.preservedRevocations.withdrawnSharedEmployeeIds).toContain(sharedWithdraw.employee.employeeId)
      expect(receipt.preservedRevocations.withdrawnSharedEmployeeIds).not.toContain(sharedKeep.employee.employeeId)
      expect(receipt.preservedRevocations.purgedGenerationNumbers).toEqual([1])
      // Verified reconciliation evidence must never be overwritten with weaker/empty values!
      expect(receipt.reconciliation.newerRevisionIds).toContain(subRev4.request.candidateRevisionId)
      expect(receipt.reconciliation.newerRevisionIds).toContain(subRev5Unrevoked.request.candidateRevisionId)
      expect(receipt.reconciliation.newerPublicationRequestIds).toContain(subRev4.request.requestId)
      expect(receipt.reconciliation.newerPublicationRequestIds).toContain(subRev5Unrevoked.request.requestId)
      expect(receipt.reconciliation.newerWebDispatchAuditCount).toBe(1)
      // Ingress reconciliation stays demoted on rev-0 at an idempotent generation and preserves the original pre-rollback backup!
      expect(receipt.ingressReconciliation?.activeRevisionId).toBe('rev-0')
      expect(receipt.ingressReconciliation?.activeIngressEnabled).toBe(false)
      expect(receipt.ingressReconciliation?.activeGeneration).toBe(run1.ingressReconciliation?.activeGeneration)
      expect(receipt.ingressReconciliation?.backupSha256).toBe(run1.ingressReconciliation?.backupSha256)
      expect(receipt.snapshotReconciliation.reservedRevisionIds).toContain(subRev5Unrevoked.request.candidateRevisionId)
      expect(receipt.snapshotReconciliation.nextAllocatedSnapshotVersion).toBe('v6')
    }

    // 5. Boot REAL legacy v4 after triple in-place recovery: verify refusals, unrevoked control, AND replacement publication!
    const v4Post = await bootResident(v4RuntimePlugin, 'v4p.sock')
    cleanups.push(() => v4Post.dispose())
    const v4Client2 = new v4Mod.RemoteResidentAdminClient({
      endpointUrl: `https://127.0.0.1:${v4Post.addr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    expect(v4Post.store.currentActiveState().activeRevisionId).toBe('rev-0')
    await expect(v4Client2.activateRevision(enrolled.adminSession.sessionToken, {
      activationRequestId: 'act-id-deny-1',
      revisionId: 'rev-1',
      expectedActiveRevisionId: 'rev-0',
      enableIngress: false,
    })).rejects.toMatchObject({ code: 'TENANT_MISMATCH' })
    await expect(v4Client2.activateRevision(enrolled.adminSession.sessionToken, {
      activationRequestId: 'act-id-deny-4',
      revisionId: subRev4.request.candidateRevisionId,
      expectedActiveRevisionId: 'rev-0',
      enableIngress: false,
    })).rejects.toMatchObject({ code: 'TENANT_MISMATCH' })

    const devActorV4 = v4Post.store.authenticateDeviceToken(enrolled.deviceToken)
    const listedV4 = v4Post.store.listSharedEmployees(devActorV4).employees.map(e => e.employeeId)
    expect(listedV4).toEqual([sharedKeep.employee.employeeId])
    expect(listedV4).not.toContain(sharedWithdraw.employee.employeeId)

    // Publish and activate replacement rev-6 (v6) on live v4!
    await writeFile(join(empWs, 'guidelines.md'), '# Replacement v6 on live v4\n')
    const v4Caps2 = await v4Client2.probeCapabilities()
    const derivedRep = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { id: 'emp-v4-rep-6', name: 'V4 Rep 6', responsibility: 'rep', instructions: 'rep', revision: 2 } },
      tenantId: 'tenant-id',
      projectCode: 'proj-a',
      workspaceDir: empWs,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: route,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: v4Caps2.capabilities,
      desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
    })
    const subRep = await v4Client2.submitPublicationRequest(enrolled.deviceToken, {
      submissionRequestId: 'sub-id-v4-rep6',
      manifest: derivedRep.manifest,
      files: derivedRep.files,
      audienceScope: 'narrow',
    })
    const decRep = await v4Client2.decidePublicationRequest(enrolled.adminSession.sessionToken, {
      requestId: subRep.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: subRep.request.candidateRevisionId,
      expectedManifestDigest: subRep.request.manifestDigest,
      expectedAudienceDigest: subRep.request.requestedAudienceDigest,
      expectedAudienceScope: subRep.request.audienceScope,
      autoActivate: true,
      enableIngress: false,
    })
    expect(decRep.request.status).toBe('activated')
    expect((await readFile(join(publishRoot, 'current'), 'utf8')).trim()).toBe('v6')
    await v4Post.dispose()

    // 6. Retrying recover-rollback against the old backup AFTER live v4 updates MUST fail closed with ZERO mutation!
    const sqliteBeforeClobberAttempt = await readFile(sqlitePath)
    const ingressBeforeClobberAttempt = await readFile(ingressSqlitePath)
    const ledgerBeforeClobberAttempt = await readFile(run3.carryForwardLedgerPath)
    await expect(recoverStoreForBinaryRollback({
      backupDir,
      newerSqlitePath: sqlitePath,
      outputSqlitePath: sqlitePath,
      ingressSqlitePath,
      targetSchemaVersion: 4,
    })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
    if (canRunRecoveryCliDirectly) {
      const cliClobber = await runRecoveryCli([
        'recover-rollback',
        '--backup-dir', backupDir,
        '--newer-sqlite', sqlitePath,
        '--output-sqlite', sqlitePath,
        '--ingress-sqlite', ingressSqlitePath,
        '--target-schema-version', '4',
      ])
      expect(cliClobber.ok).toBe(false)
      expect(cliClobber.stderr).toContain('ROLLBACK_PROJECTION_UNSAFE')
    }
    expect((await readFile(sqlitePath)).equals(sqliteBeforeClobberAttempt)).toBe(true)
    expect((await readFile(ingressSqlitePath)).equals(ingressBeforeClobberAttempt)).toBe(true)
    expect((await readFile(run3.carryForwardLedgerPath)).equals(ledgerBeforeClobberAttempt)).toBe(true)

    // 7. Re-upgrade v4 -> v5 and verify ALL carried-forward revocations, disables, withdrawals, and active v4 replacement!
    await upgradeStoreWithVerifiedBackup({ sqlitePath, backupDir: join(root, 'backup-reup') })
    const v5Reup = await bootResident(runtimePlugin, 'v5r.sock')
    cleanups.push(() => v5Reup.dispose())
    expect(v5Reup.store.currentActiveState().activeRevisionId).toBe(subRep.request.candidateRevisionId)
    expect(v5Reup.store.currentAuthorizationSeq()).toBeGreaterThanOrEqual(expectedAuthSeq)
    expect(v5Reup.store.listDisabledCapabilities('emp-v5-web-disabled').some(
      d => d.capability === 'web_search' && d.audience === 'private' && d.disabledAtSeq === expectedAuthSeq,
    )).toBe(true)
    const devActorV5 = v5Reup.store.authenticateDeviceToken(enrolled.deviceToken)
    expect(v5Reup.store.listSharedEmployees(devActorV5).employees.map(e => e.employeeId)).toEqual([
      sharedKeep.employee.employeeId,
    ])
    const inspectDb = new DatabaseSync(sqlitePath, { readOnly: true })
    try {
      const readRev = (id: string) => JSON.parse(
        (inspectDb.prepare(`SELECT value FROM "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_revisions" WHERE key = ?`).get(id) as { value: string }).value,
      ) as Record<string, unknown>
      expect(typeof readRev('rev-1').revokedAt).toBe('string')
      expect(typeof readRev(subRev4.request.candidateRevisionId).revokedAt).toBe('string')
      // Unrevoked v5 draft and live v4 replacement must NOT have manufactured revokedAt stamps!
      expect(readRev(subRev5Unrevoked.request.candidateRevisionId).revokedAt).toBeUndefined()
      expect(readRev(subRep.request.candidateRevisionId).revokedAt).toBeUndefined()
    } finally {
      inspectDb.close()
    }
    await v5Reup.dispose()
  }, 90_000)

  it('fails closed without mutating storage when retry encounters invalid, symlinked, missing, or contradictory recovery state', async () => {
    const root = await makeTempDir('pa-idem-bad-')
    const now = new Date().toISOString()
    const zero = '0'.repeat(64)
    const stateDir = join(root, 'st')
    const backupDir = join(root, 'bkp')
    const sqlitePath = join(stateDir, 'tenant-runtime.sqlite')
    const ingressPath = join(stateDir, 'ingress-routes.sqlite')
    await mkdir(stateDir, { recursive: true, mode: 0o700 })

    // Seed minimal v4 tenant + ingress stores, upgrade to v5, revoke rev-1, disable capability, and run clean Run #1.
    {
      const db = new DatabaseSync(sqlitePath)
      db.exec('CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT')
      for (const tbl of ['revisions', 'active_state', 'generations', 'shared_employees', 'publication_requests', 'pinned_deliveries', 'org_devices', 'org_members', 'feishu_participants', 'admin_tokens', 'feishu_routes']) {
        db.exec(`CREATE TABLE "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_${tbl}" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`)
      }
      db.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run(CLOUD_DEPLOYMENT_DOMAIN_NAME, 4)
      db.prepare(`INSERT INTO "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_revisions" (key, value) VALUES (?, ?)`).run(
        'rev-0',
        JSON.stringify({
          revisionId: 'rev-0', tenantId: 'tenant-c', projectCode: 'proj-c', uploadRequestId: 'seed-0',
          manifestDigest: zero, manifest: null, snapshotVersion: null, snapshotPath: null,
          status: 'superseded', generation: 0, ingressEnabled: false, createdAt: now, activatedAt: now,
          supersededAt: now, createdByTokenId: 'system', lastActivationRequestId: null, lastError: null,
        }),
      )
      db.prepare(`INSERT INTO "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_revisions" (key, value) VALUES (?, ?)`).run(
        'rev-1',
        JSON.stringify({
          revisionId: 'rev-1', tenantId: 'tenant-c', projectCode: 'proj-c', uploadRequestId: 'req-1',
          manifestDigest: zero, manifest: null, snapshotVersion: 'v1', snapshotPath: '/tmp/v1',
          status: 'active', generation: 1, ingressEnabled: true, createdAt: now, activatedAt: now,
          supersededAt: null, createdByTokenId: 'admin', lastActivationRequestId: null, lastError: null,
        }),
      )
      db.prepare(`INSERT INTO "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_active_state" (key, value) VALUES (?, ?)`).run(
        'current',
        JSON.stringify({
          id: 'current', tenantId: 'tenant-c', activeRevisionId: 'rev-1', generation: 1,
          previousRevisionId: 'rev-0', previousGeneration: 0, pendingActivation: null, releasedFeishuApps: {}, updatedAt: now,
        }),
      )
      db.prepare(`INSERT INTO "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_generations" (key, value) VALUES (?, ?)`).run(
        '1',
        JSON.stringify({
          generation: 1, tenantId: 'tenant-c', projectCode: 'proj-c', revisionId: 'rev-1',
          snapshotVersion: 'v1', snapshotPath: '/tmp/v1', ingressEnabled: true,
          routeId: null, boundGroupChatId: null, recipientPolicy: 'dm_only', groupReadable: false, boundRoute: null, recordedAt: now,
        }),
      )
      db.close()

      const idb = new DatabaseSync(ingressPath)
      idb.exec('CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT')
      idb.exec('CREATE TABLE "u_im_ingress_deployment_routes_active_routes" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
      idb.exec('CREATE TABLE "u_im_ingress_deployment_routes_prepared_requests" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
      idb.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run('im_ingress_deployment_routes', 2)
      idb.prepare('INSERT INTO "u_im_ingress_deployment_routes_active_routes" (key, value) VALUES (?, ?)').run(
        'tenant-c',
        JSON.stringify({
          tenantId: 'tenant-c', activeRevisionId: 'rev-1', activeGeneration: 1, activeIngressEnabled: true,
          activeGroupRoute: null, previousRevisionId: 'rev-0', previousGeneration: 0, previousGroupRoute: null,
          retainedGenerations: {
            '0': { generation: 0, revisionId: 'rev-0', ingressEnabled: false, groupRoute: null },
            '1': { generation: 1, revisionId: 'rev-1', ingressEnabled: true, groupRoute: null },
          },
          inFlightDeliveryGenerations: {}, releasedFeishuApps: {}, updatedAt: now,
        }),
      )
      idb.close()
    }

    await upgradeStoreWithVerifiedBackup({ sqlitePath, backupDir })
    {
      const db = new DatabaseSync(sqlitePath)
      db.exec(`CREATE TABLE IF NOT EXISTS "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_capability_auth_state" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`)
      db.exec(`CREATE TABLE IF NOT EXISTS "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_capability_disables" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`)
      db.prepare(`INSERT OR REPLACE INTO "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_capability_auth_state" (key, value) VALUES (?, ?)`)
        .run('current', JSON.stringify({ id: 'current', tenantId: 'tenant-c', authorizationSeq: 4, updatedAt: now }))
      db.prepare(`INSERT OR REPLACE INTO "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_capability_disables" (key, value) VALUES (?, ?)`)
        .run('emp-c:web_search:private', JSON.stringify({
          key: 'emp-c:web_search:private', tenantId: 'tenant-c', employeeId: 'emp-c',
          capability: 'web_search', audience: 'private', disabledAtSeq: 4, operationId: 'op-c-4',
          disabledByMemberId: 'admin-1', disabledByDeviceId: null, disabledBySessionId: null, disabledAt: now, reason: 'stop',
        }))
      const r1 = JSON.parse((db.prepare(`SELECT value FROM "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_revisions" WHERE key = 'rev-1'`).get() as { value: string }).value) as Record<string, unknown>
      r1.revokedAt = now
      db.prepare(`UPDATE "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_revisions" SET value = ? WHERE key = 'rev-1'`).run(JSON.stringify(r1))
      db.close()
    }

    const cleanRun1 = await recoverStoreForBinaryRollback({
      backupDir, newerSqlitePath: sqlitePath, outputSqlitePath: sqlitePath, ingressSqlitePath: ingressPath, targetSchemaVersion: 4,
    })
    const validLedgerText = await readFile(cleanRun1.carryForwardLedgerPath, 'utf8')
    const validLedgerObj = JSON.parse(validLedgerText) as Record<string, unknown>
    const validSqliteBytes = await readFile(sqlitePath)
    const validIngressBytes = await readFile(ingressPath)

    const assertNoMutationFailure = async (): Promise<void> => {
      const dbBefore = await readFile(sqlitePath)
      const ingBefore = await readFile(ingressPath)
      await expect(recoverStoreForBinaryRollback({
        backupDir, newerSqlitePath: sqlitePath, outputSqlitePath: sqlitePath, ingressSqlitePath: ingressPath, targetSchemaVersion: 4,
      })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
      expect((await readFile(sqlitePath)).equals(dbBefore)).toBe(true)
      expect((await readFile(ingressPath)).equals(ingBefore)).toBe(true)
    }

    // 1. Malformed JSON in revocations-carryforward.json
    await writeFile(cleanRun1.carryForwardLedgerPath, '{broken json')
    await assertNoMutationFailure()

    // 2. Symlink at revocations-carryforward.json
    const decoyLedger = join(root, 'decoy-ledger.json')
    await writeFile(decoyLedger, validLedgerText)
    await rm(cleanRun1.carryForwardLedgerPath, { force: true })
    await symlink(decoyLedger, cleanRun1.carryForwardLedgerPath)
    await assertNoMutationFailure()
    await rm(cleanRun1.carryForwardLedgerPath, { force: true })

    // 3. Missing revocations-carryforward.json on already-recovered tombstoned v4 store
    await assertNoMutationFailure()

    // 4. Contradictory verifiedBackupSha256
    await writeFile(cleanRun1.carryForwardLedgerPath, JSON.stringify({ ...validLedgerObj, verifiedBackupSha256: 'f'.repeat(64) }))
    await assertNoMutationFailure()

    // 5. Contradictory disabledAtSeq > highestAuthorizationSeq
    await writeFile(cleanRun1.carryForwardLedgerPath, JSON.stringify({
      ...validLedgerObj,
      preservedRevocations: {
        ...(validLedgerObj.preservedRevocations as Record<string, unknown>),
        highestAuthorizationSeq: 1,
      },
    }))
    await assertNoMutationFailure()

    // 6. Weakened ledger omitting tombstoned rev-1 from revokedRevisionIds
    await writeFile(cleanRun1.carryForwardLedgerPath, JSON.stringify({
      ...validLedgerObj,
      preservedRevocations: {
        ...(validLedgerObj.preservedRevocations as Record<string, unknown>),
        revokedRevisionIds: [],
      },
    }))
    await assertNoMutationFailure()

    // 7. Contradictory SQLite state (rev-1 un-tombstoned while ledger marks rev-1 revoked)
    await writeFile(cleanRun1.carryForwardLedgerPath, validLedgerText)
    {
      const db = new DatabaseSync(sqlitePath)
      db.prepare(`UPDATE "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_revisions" SET value = ? WHERE key = 'rev-1'`).run(
        JSON.stringify({
          revisionId: 'rev-1', tenantId: 'tenant-c', projectCode: 'proj-c', uploadRequestId: 'req-1',
          manifestDigest: zero, manifest: null, snapshotVersion: 'v1', snapshotPath: '/tmp/v1',
          status: 'active', generation: 1, ingressEnabled: true, createdAt: now, activatedAt: now,
          supersededAt: null, createdByTokenId: 'admin', lastActivationRequestId: null, lastError: null,
        }),
      )
      db.close()
    }
    await assertNoMutationFailure()
    await writeFile(sqlitePath, validSqliteBytes)
    await writeFile(ingressPath, validIngressBytes)

    // 8. Tampered pre-rollback ingress backup fails closed with zero mutation
    const ingressBackupFile = join(backupDir, 'ingress-pre-rollback', 'store-backup.sqlite')
    const validIngressBackupBytes = await readFile(ingressBackupFile)
    await writeFile(ingressBackupFile, 'tampered-ingress-backup')
    await assertNoMutationFailure()
    await writeFile(ingressBackupFile, validIngressBackupBytes)

    // Restoring valid state confirms retry succeeds cleanly again!
    const cleanRetry = await recoverStoreForBinaryRollback({
      backupDir, newerSqlitePath: sqlitePath, outputSqlitePath: sqlitePath, ingressSqlitePath: ingressPath, targetSchemaVersion: 4,
    })
    expect(cleanRetry.preservedRevocations.highestAuthorizationSeq).toBe(4)
    expect(cleanRetry.preservedRevocations.revokedRevisionIds).toEqual(['rev-1'])
    expect(cleanRetry.preservedRevocations.capabilityDisables).toHaveLength(1)

    // 9. Tampered restoredStateSha256 or ingress-routes.sqlite divergence after recovery fails closed with zero mutation
    const cleanLedgerText = await readFile(cleanRetry.carryForwardLedgerPath, 'utf8')
    const cleanLedgerObj = JSON.parse(cleanLedgerText) as Record<string, unknown>
    expect(typeof cleanLedgerObj.restoredStateSha256).toBe('string')
    expect(typeof cleanLedgerObj.ingressRestoredStateSha256).toBe('string')
    await writeFile(cleanRetry.carryForwardLedgerPath, JSON.stringify({ ...cleanLedgerObj, restoredStateSha256: 'e'.repeat(64) }))
    await assertNoMutationFailure()
    await writeFile(cleanRetry.carryForwardLedgerPath, cleanLedgerText)
    {
      const idb = new DatabaseSync(ingressPath)
      const row = JSON.parse(
        (idb.prepare('SELECT value FROM "u_im_ingress_deployment_routes_active_routes" WHERE key = ?').get('tenant-c') as {
          value: string
        }).value,
      ) as Record<string, unknown>
      row.releasedFeishuApps = { cli_mutated: { appId: 'cli_mutated', releasedAt: now, releasedByMemberId: 'admin-1' } }
      idb.prepare('UPDATE "u_im_ingress_deployment_routes_active_routes" SET value = ? WHERE key = ?')
        .run(JSON.stringify(row), 'tenant-c')
      idb.close()
    }
    await assertNoMutationFailure()
  })

  it('refuses in-place retry without mutation after intervening live v4 settled sent/unknown deliveries, receipts, onboarding/admin updates, and existing-key edits', async () => {
    const root = await makeTempDir('pa-v4-iv-')
    const { mod: v4Mod, runtimePlugin: v4RuntimePlugin } = await loadLegacyV4ImFeishu(root)

    const stateDir = join(root, 'st')
    const ingressDir = join(root, 'ing')
    const sessionsDir = join(root, 'ss')
    const wsDir = join(root, 'ws')
    const empWs = join(root, 'ew')
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(ingressDir, { recursive: true, mode: 0o700 }),
      mkdir(sessionsDir, { recursive: true, mode: 0o700 }),
      mkdir(wsDir, { recursive: true, mode: 0o700 }),
      mkdir(empWs, { recursive: true, mode: 0o700 }),
    ])
    await chmod(stateDir, 0o700)
    await chmod(wsDir, 0o700)
    await writeFile(join(empWs, 'guidelines.md'), '# Guidelines Intervening v1\n')

    const cert = await generateSelfSignedCert(root)
    const registerPath = join(root, 'admin-register.json')
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-iv',
      organizationName: 'Intervening V4 Org',
      firstAdmin: {
        memberId: 'admin-1',
        displayName: 'Admin One',
        sshPrincipal: 'admin-1@host',
        authorizedProjects: ['proj-a'],
      },
      hostActor: 'it-root',
    })
    const sqlitePath = join(stateDir, 'tenant-runtime.sqlite')
    const ingressSqlitePath = join(ingressDir, 'ingress-routes.sqlite')
    const routeSocketPath = join(root, 'ir.sock')
    const alice: VerifiedPerson = {
      provider: 'feishu', appId: 'cli_iv', tenantId: 'org_iv', family: 'open_id', value: 'ou_alice_iv',
    }
    const route = { provider: 'deepseek-official', model: 'deepseek-chat' } as const

    class InterveningReplyAdapter extends LlmAdapter {
      async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'iv-ok' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'iv-ok' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const startRoute = async () => {
      const rCtx = new Context()
      await rCtx.plugin(Storage)
      const rSql = new SqliteStorageBackend({ path: ingressSqlitePath, journalMode: 'wal' })
      const unreg = rCtx.storage.backend.register('sqlite:iv-route', rSql)
      const fac = new DomainFacility(rCtx, { backend: 'sqlite:iv-route', routes: {} })
      const dom = await fac.open(ingressDeploymentRouteDomainSpec)
      const rStore = new IngressDeploymentRouteStore(dom)
      await rStore.ensureTenantSeed({ tenantId: 'tenant-iv', revisionId: 'rev-0', ingressEnabled: false })
      const srv = new IngressRouteIpcServer(routeSocketPath, 'tenant-iv', rStore)
      await srv.listen()
      return {
        close: async () => {
          await srv.close().catch(() => undefined)
          await fac.closeAll().catch(() => undefined)
          await rSql.close().catch(() => undefined)
          unreg()
          await rCtx.fiber.dispose().catch(() => undefined)
        },
      }
    }

    const bootResident = async (plugin: typeof runtimePlugin, sockName: string) => {
      const ctx = new Context()
      await mountAgentLoopTestDependencies(ctx)
      for (const name of ['ask_user_question', 'read', 'write', 'edit'] as const) {
        if (ctx.tools.get(name) === undefined) {
          ctx.tools.register(defineTool({
            name,
            description: `stub ${name}`,
            parameters: { file_path: { type: 'string' } },
            output: { schema: { type: 'string' }, render: (_args, val) => [{ type: 'text', text: val }] },
            execute: () => Promise.resolve('IV_OK'),
          }))
        }
      }
      ctx.llm.registerAdapter(['deepseek-official'], new InterveningReplyAdapter())
      await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      await ctx.plugin(plugin, {
        tenantId: 'tenant-iv',
        operatorIds: ['op-1'],
        stateDirectory: stateDir,
        cwd: wsDir,
        socketPath: join(root, sockName),
        resident: true,
        modelSelection: route,
        adminTls: {
          host: '127.0.0.1',
          port: 0,
          certPath: cert.certPath,
          keyPath: cert.keyPath,
          adminRegisterPath: registerPath,
          authorizedProjects: ['proj-a'],
          availableModelRoutes: [route],
          provisionedModelCredentialRefs: ['cred-deepseek-prod'],
          ingressRouteSocketPath: routeSocketPath,
        },
      })
      const addr = ctx.get('imAdminTlsAddress')!
      const store = ctx.get('imCloudDeployment')!
      let disposed = false
      return {
        addr,
        store,
        dispose: async () => {
          if (disposed) return
          disposed = true
          await ctx.fiber.dispose().catch(() => undefined)
        },
      }
    }

    // 1. Seed real legacy v4 with rev-1 (to be revoked), unrevoked active rev-2, and 3 pre-upgrade pinned deliveries.
    let routeSrv = await startRoute()
    let v4Boot = await bootResident(v4RuntimePlugin, 'v4-iv-0.sock')
    cleanups.push(() => v4Boot.dispose())
    cleanups.push(() => routeSrv.close())
    const v4Cli = new v4Mod.RemoteResidentAdminClient({
      endpointUrl: `https://127.0.0.1:${v4Boot.addr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const keys = v4Mod.generateDeviceKeyPair()
    const beg = await v4Cli.beginFirstAdminEnrollment({
      memberId: 'admin-1', deviceLabel: 'IV Mac', publicKeyPem: keys.publicKeyPem,
    })
    await v4Boot.store.verifySshChallenge({
      tenantId: 'tenant-iv', challengeId: beg.challengeId, nonce: beg.nonce, memberId: 'admin-1',
      deviceId: beg.deviceId, publicKeyFingerprint: keys.publicKeyFingerprint,
      verifiedSshPrincipal: 'admin-1@host', sshKeyKind: 'admin_personal',
    })
    const enr = await v4Cli.completeFirstAdminEnrollment({
      enrollmentId: beg.enrollmentId, challengeId: beg.challengeId,
      signatureBase64: v4Mod.signDeviceProof(keys.privateKeyPem, beg.proofChallenge),
    })
    const caps = await v4Cli.probeCapabilities()
    const d1 = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { id: 'emp-iv-1', name: 'Emp IV 1', responsibility: 'h', instructions: 'h', revision: 1 } },
      tenantId: 'tenant-iv', projectCode: 'proj-a', workspaceDir: empWs, selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: caps.capabilities, desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
    })
    const s1 = await v4Cli.submitPublicationRequest(enr.deviceToken, {
      submissionRequestId: 'sub-iv-1', manifest: d1.manifest, files: d1.files, audienceScope: 'narrow',
    })
    await v4Cli.decidePublicationRequest(enr.adminSession.sessionToken, {
      requestId: s1.request.requestId, decision: 'approve', expectedCandidateRevisionId: s1.request.candidateRevisionId,
      expectedManifestDigest: s1.request.manifestDigest, expectedAudienceDigest: s1.request.requestedAudienceDigest,
      expectedAudienceScope: s1.request.audienceScope, autoActivate: true, enableIngress: true,
    })
    const d2 = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { id: 'emp-iv-2', name: 'Emp IV 2', responsibility: 'k', instructions: 'k', revision: 1 } },
      tenantId: 'tenant-iv', projectCode: 'proj-a', workspaceDir: empWs, selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: caps.capabilities, desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
    })
    const s2 = await v4Cli.submitPublicationRequest(enr.deviceToken, {
      submissionRequestId: 'sub-iv-2', manifest: d2.manifest, files: d2.files, audienceScope: 'narrow',
    })
    await v4Cli.decidePublicationRequest(enr.adminSession.sessionToken, {
      requestId: s2.request.requestId, decision: 'approve', expectedCandidateRevisionId: s2.request.candidateRevisionId,
      expectedManifestDigest: s2.request.manifestDigest, expectedAudienceDigest: s2.request.requestedAudienceDigest,
      expectedAudienceScope: s2.request.audienceScope, autoActivate: true, enableIngress: true,
    })
    for (const delivKey of ['deliv-iv-sent', 'deliv-iv-unknown', 'deliv-iv-control']) {
      await v4Boot.store.pinDeliveryForAdmission(delivKey, undefined, { requesterDmChatId: 'oc_dm_alice_iv' })
    }
    await v4Boot.dispose()
    await routeSrv.close()

    // 2. Upgrade v4 -> v5, revoke rev-1, then run Rollback Run #1 + no-change Run #2 (must succeed!).
    const backupDir = join(root, 'bkp-iv')
    await upgradeStoreWithVerifiedBackup({ sqlitePath, backupDir })
    routeSrv = await startRoute()
    const v5Boot = await bootResident(runtimePlugin, 'v5-iv.sock')
    cleanups.push(() => v5Boot.dispose())
    const v5Admin = v5Boot.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
    await v5Boot.store.revokeRevision(v5Admin, 'rev-1', 'revoke superseded rev-1')
    await v5Boot.dispose()
    await routeSrv.close()

    const r1 = await recoverStoreForBinaryRollback({
      backupDir, newerSqlitePath: sqlitePath, outputSqlitePath: sqlitePath, ingressSqlitePath, targetSchemaVersion: 4,
    })
    const r2 = await recoverStoreForBinaryRollback({
      backupDir, newerSqlitePath: sqlitePath, outputSqlitePath: sqlitePath, ingressSqlitePath, targetSchemaVersion: 4,
    })
    expect(r2.preservedRevocations.revokedRevisionIds).toEqual(['rev-1'])

    const baselineSqlite = await readFile(sqlitePath)
    const baselineIngress = await readFile(ingressSqlitePath)
    const baselineLedger = await readFile(r1.carryForwardLedgerPath)

    const restoreRecoveredBaseline = async (): Promise<void> => {
      await writeFile(sqlitePath, baselineSqlite)
      await writeFile(ingressSqlitePath, baselineIngress)
      await writeFile(r1.carryForwardLedgerPath, baselineLedger)
    }

    const assertRefusedWithoutMutation = async (): Promise<void> => {
      const dbBefore = await readFile(sqlitePath)
      const ingBefore = await readFile(ingressSqlitePath)
      const ledBefore = await readFile(r1.carryForwardLedgerPath)
      await expect(recoverStoreForBinaryRollback({
        backupDir, newerSqlitePath: sqlitePath, outputSqlitePath: sqlitePath, ingressSqlitePath, targetSchemaVersion: 4,
      })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
      expect((await readFile(sqlitePath)).equals(dbBefore)).toBe(true)
      expect((await readFile(ingressSqlitePath)).equals(ingBefore)).toBe(true)
      expect((await readFile(r1.carryForwardLedgerPath)).equals(ledBefore)).toBe(true)
    }

    // Case A: Live v4 settles pre-upgrade unrevoked delivery to 'sent' AND another to 'unknown' (never re-armed to 'pending'!)
    routeSrv = await startRoute()
    v4Boot = await bootResident(v4RuntimePlugin, 'v4-iv-deliv.sock')
    await v4Boot.store.recordPinnedDeliveryOutcome('deliv-iv-sent', 'result', 'confirmed')
    await v4Boot.store.recordPinnedDeliveryOutcome('deliv-iv-unknown', 'result', 'lost')
    await v4Boot.dispose()
    await routeSrv.close()
    await assertRefusedWithoutMutation()
    {
      const db = new DatabaseSync(sqlitePath, { readOnly: true })
      const readPin = (k: string) => JSON.parse(
        (db.prepare(`SELECT value FROM "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_pinned_deliveries" WHERE key = ?`).get(k) as {
          value: string
        }).value,
      ) as { resultDeliveryStatus: string }
      expect(readPin('deliv-iv-sent').resultDeliveryStatus).toBe('sent')
      expect(readPin('deliv-iv-unknown').resultDeliveryStatus).toBe('unknown')
      expect(readPin('deliv-iv-control').resultDeliveryStatus).toBe('pending')
      db.close()
    }

    // Even if restoredStateSha256 is stripped from the ledger (legacy v1 ledger fallback), Layer 2 full-DB diff STILL refuses!
    const strippedLedger = JSON.parse(baselineLedger.toString('utf8')) as Record<string, unknown>
    delete strippedLedger.restoredStateSha256
    delete strippedLedger.ingressRestoredStateSha256
    await writeFile(r1.carryForwardLedgerPath, `${JSON.stringify(strippedLedger, null, 2)}\n`)
    await assertRefusedWithoutMutation()
    {
      const db = new DatabaseSync(sqlitePath, { readOnly: true })
      const sentRow = JSON.parse(
        (db.prepare(`SELECT value FROM "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_pinned_deliveries" WHERE key = ?`).get('deliv-iv-sent') as {
          value: string
        }).value,
      ) as { resultDeliveryStatus: string }
      expect(sentRow.resultDeliveryStatus).toBe('sent')
      db.close()
    }

    // Case B: Live v4 writes an execution receipt in u_im_tenant_execution_receipts_receipts!
    await restoreRecoveredBaseline()
    {
      const db = new DatabaseSync(sqlitePath)
      db.exec('CREATE TABLE IF NOT EXISTS "u_im_tenant_execution_receipts_receipts" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
      db.prepare('INSERT OR REPLACE INTO "u_im_tenant_execution_receipts_receipts" (key, value) VALUES (?, ?)')
        .run('deliv-iv-sent', JSON.stringify({ deliveryKey: 'deliv-iv-sent', status: 'succeeded', taskId: 't-iv-1' }))
      db.close()
    }
    await assertRefusedWithoutMutation()

    // Case C: Live v4 creates an org invitation AND member claims it (org_invitations + pending_enrollments)!
    await restoreRecoveredBaseline()
    routeSrv = await startRoute()
    v4Boot = await bootResident(v4RuntimePlugin, 'v4-iv-inv.sock')
    const admV4 = v4Boot.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
    const inv = await v4Boot.store.createInvitation(admV4, {
      intendedMemberId: 'member-iv-1',
      intendedDisplayName: 'Invited V4',
      authorizedProjects: ['proj-a'],
    })
    const pendKeys = v4Mod.generateDeviceKeyPair()
    await v4Boot.store.claimInvitation({
      inviteCode: inv.inviteCode,
      deviceLabel: 'Pending IV Mac',
      publicKeyPem: pendKeys.publicKeyPem,
    })
    await v4Boot.dispose()
    await routeSrv.close()
    await assertRefusedWithoutMutation()
    {
      const db = new DatabaseSync(sqlitePath, { readOnly: true })
      const invRows = db.prepare(`SELECT key FROM "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_org_invitations"`).all()
      const pendRows = db.prepare(`SELECT key FROM "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_pending_enrollments"`).all()
      db.close()
      expect(invRows.length).toBeGreaterThanOrEqual(1)
      expect(pendRows.length).toBeGreaterThanOrEqual(2)
    }

    // Case D: Live v4 mutates existing org_members row (displayName change on existing key)!
    await restoreRecoveredBaseline()
    {
      const db = new DatabaseSync(sqlitePath)
      const row = JSON.parse(
        (db.prepare(`SELECT value FROM "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_org_members" WHERE key = ?`).get('admin-1') as {
          value: string
        }).value,
      ) as Record<string, unknown>
      row.displayName = 'Admin One Renamed On V4'
      db.prepare(`UPDATE "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_org_members" SET value = ? WHERE key = ?`)
        .run(JSON.stringify(row), 'admin-1')
      db.close()
    }
    await assertRefusedWithoutMutation()

    // Case E: Live v4 mutates existing org_state / admin_auth row!
    await restoreRecoveredBaseline()
    {
      const db = new DatabaseSync(sqlitePath)
      const row = JSON.parse(
        (db.prepare(`SELECT value FROM "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_org_state" WHERE key = ?`).get('current') as {
          value: string
        }).value,
      ) as Record<string, unknown>
      row.organizationName = 'Renamed On V4'
      db.prepare(`UPDATE "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_org_state" SET value = ? WHERE key = ?`)
        .run(JSON.stringify(row), 'current')
      db.close()
    }
    await assertRefusedWithoutMutation()
  }, 90_000)

  it('completes two full upgrade -> rollback -> immediate in-place retry -> live v4 -> re-upgrade cycles with pre-existing reservation tombstones in Cycle-2 backup', async () => {
    const root = await makeTempDir('pa-v4-c2-')
    const { mod: v4Mod, runtimePlugin: v4RuntimePlugin } = await loadLegacyV4ImFeishu(root)

    const stateDir = join(root, 'st')
    const ingressDir = join(root, 'ing')
    const sessionsDir = join(root, 'ss')
    const wsDir = join(root, 'ws')
    const empWs = join(root, 'ew')
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(ingressDir, { recursive: true, mode: 0o700 }),
      mkdir(sessionsDir, { recursive: true, mode: 0o700 }),
      mkdir(wsDir, { recursive: true, mode: 0o700 }),
      mkdir(empWs, { recursive: true, mode: 0o700 }),
    ])
    await chmod(stateDir, 0o700)
    await chmod(wsDir, 0o700)
    await writeFile(join(empWs, 'guidelines.md'), '# Guidelines Multi-Cycle v1\n')

    const shimReleaseDir = join(root, 'shim-c2')
    const shimPkgDir = join(shimReleaseDir, 'node_modules', '@deepseek-ai', 'dsh-experimental-im-feishu')
    await mkdir(join(shimPkgDir, 'lib'), { recursive: true })
    await writeFile(join(shimPkgDir, 'package.json'), '{"type":"module"}\n')
    const storeRecoverySrcUrl = pathToFileURL(join(REPO_ROOT, 'packages/experimental/im-feishu/src/store-recovery.ts')).href
    await writeFile(join(shimPkgDir, 'lib', 'store-recovery.js'), `export * from ${JSON.stringify(storeRecoverySrcUrl)}\n`)
    const recoveryCliScript = join(REPO_ROOT, 'scripts/linux-release/octopus-store-recovery.mjs')
    const tsxEsmImport = import.meta.resolve('tsx/esm')
    const canRunRecoveryCliDirectly = process.platform !== 'linux' || process.getuid?.() === 0

    const runRollback = async (backupDirPath: string, sqlite: string, ingress: string) => {
      if (canRunRecoveryCliDirectly) {
        const res = await execFile(process.execPath, [
          '--import', tsxEsmImport,
          recoveryCliScript,
          'recover-rollback',
          '--backup-dir', backupDirPath,
          '--newer-sqlite', sqlite,
          '--output-sqlite', sqlite,
          '--ingress-sqlite', ingress,
          '--target-schema-version', '4',
          '--release-dir', shimReleaseDir,
          '--skip-host-reconcile',
        ], { env: { ...process.env } })
        return JSON.parse(res.stdout) as Awaited<ReturnType<typeof recoverStoreForBinaryRollback>>
      }
      return recoverStoreForBinaryRollback({
        backupDir: backupDirPath,
        newerSqlitePath: sqlite,
        outputSqlitePath: sqlite,
        ingressSqlitePath: ingress,
        targetSchemaVersion: 4,
      })
    }

    const cert = await generateSelfSignedCert(root)
    const registerPath = join(root, 'admin-register.json')
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-c2',
      organizationName: 'Cycle2 Rollback Org',
      firstAdmin: {
        memberId: 'admin-1',
        displayName: 'Admin One',
        sshPrincipal: 'admin-1@host',
        authorizedProjects: ['proj-a'],
      },
      hostActor: 'it-root',
    })
    const sqlitePath = join(stateDir, 'tenant-runtime.sqlite')
    const ingressSqlitePath = join(ingressDir, 'ingress-routes.sqlite')
    const publishRoot = join(stateDir, 'deployments', 'snapshots')
    const routeSocketPath = join(root, 'ir-c2.sock')
    const alice: VerifiedPerson = {
      provider: 'feishu', appId: 'cli_c2', tenantId: 'org_c2', family: 'open_id', value: 'ou_alice_c2',
    }
    const route = { provider: 'deepseek-official', model: 'deepseek-chat' } as const

    class Cycle2ReplyAdapter extends LlmAdapter {
      async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'c2-ok' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'c2-ok' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const startRoute = async () => {
      const rCtx = new Context()
      await rCtx.plugin(Storage)
      const rSql = new SqliteStorageBackend({ path: ingressSqlitePath, journalMode: 'wal' })
      const unreg = rCtx.storage.backend.register('sqlite:c2-route', rSql)
      const fac = new DomainFacility(rCtx, { backend: 'sqlite:c2-route', routes: {} })
      const dom = await fac.open(ingressDeploymentRouteDomainSpec)
      const rStore = new IngressDeploymentRouteStore(dom)
      await rStore.ensureTenantSeed({ tenantId: 'tenant-c2', revisionId: 'rev-0', ingressEnabled: false })
      const srv = new IngressRouteIpcServer(routeSocketPath, 'tenant-c2', rStore)
      await srv.listen()
      return {
        close: async () => {
          await srv.close().catch(() => undefined)
          await fac.closeAll().catch(() => undefined)
          await rSql.close().catch(() => undefined)
          unreg()
          await rCtx.fiber.dispose().catch(() => undefined)
        },
      }
    }

    const bootResident = async (plugin: typeof runtimePlugin, sockName: string) => {
      const ctx = new Context()
      await mountAgentLoopTestDependencies(ctx)
      for (const name of ['ask_user_question', 'read', 'write', 'edit'] as const) {
        if (ctx.tools.get(name) === undefined) {
          ctx.tools.register(defineTool({
            name,
            description: `stub ${name}`,
            parameters: { file_path: { type: 'string' } },
            output: { schema: { type: 'string' }, render: (_args, val) => [{ type: 'text', text: val }] },
            execute: () => Promise.resolve('C2_OK'),
          }))
        }
      }
      ctx.llm.registerAdapter(['deepseek-official'], new Cycle2ReplyAdapter())
      await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      await ctx.plugin(plugin, {
        tenantId: 'tenant-c2',
        operatorIds: ['op-1'],
        stateDirectory: stateDir,
        cwd: wsDir,
        socketPath: join(root, sockName),
        resident: true,
        modelSelection: route,
        adminTls: {
          host: '127.0.0.1',
          port: 0,
          certPath: cert.certPath,
          keyPath: cert.keyPath,
          adminRegisterPath: registerPath,
          authorizedProjects: ['proj-a'],
          availableModelRoutes: [route],
          provisionedModelCredentialRefs: ['cred-deepseek-prod'],
          ingressRouteSocketPath: routeSocketPath,
        },
      })
      const addr = ctx.get('imAdminTlsAddress')!
      const store = ctx.get('imCloudDeployment')!
      let disposed = false
      return {
        addr,
        store,
        dispose: async () => {
          if (disposed) return
          disposed = true
          await ctx.fiber.dispose().catch(() => undefined)
        },
      }
    }

    // Cycle 1: Real v4 initial activation (rev-1) + unrevoked shared employee (rev-2).
    let routeSrv = await startRoute()
    let boot = await bootResident(v4RuntimePlugin, 'c1-v4-init.sock')
    cleanups.push(() => boot.dispose())
    cleanups.push(() => routeSrv.close())
    const v4Cli1 = new v4Mod.RemoteResidentAdminClient({
      endpointUrl: `https://127.0.0.1:${boot.addr.port}`, caCertPem: cert.certPem, serverCertSha256: cert.sha256,
    })
    const keys = v4Mod.generateDeviceKeyPair()
    const beg = await v4Cli1.beginFirstAdminEnrollment({
      memberId: 'admin-1', deviceLabel: 'C2 Mac', publicKeyPem: keys.publicKeyPem,
    })
    await boot.store.verifySshChallenge({
      tenantId: 'tenant-c2', challengeId: beg.challengeId, nonce: beg.nonce, memberId: 'admin-1',
      deviceId: beg.deviceId, publicKeyFingerprint: keys.publicKeyFingerprint,
      verifiedSshPrincipal: 'admin-1@host', sshKeyKind: 'admin_personal',
    })
    const enr = await v4Cli1.completeFirstAdminEnrollment({
      enrollmentId: beg.enrollmentId, challengeId: beg.challengeId,
      signatureBase64: v4Mod.signDeviceProof(keys.privateKeyPem, beg.proofChallenge),
    })
    const v4Caps = await v4Cli1.probeCapabilities()
    const d1 = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { id: 'emp-c1-1', name: 'Emp C1 1', responsibility: 'h', instructions: 'h', revision: 1 } },
      tenantId: 'tenant-c2', projectCode: 'proj-a', workspaceDir: empWs, selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: v4Caps.capabilities, desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
    })
    const s1 = await v4Cli1.submitPublicationRequest(enr.deviceToken, {
      submissionRequestId: 'sub-c1-1', manifest: d1.manifest, files: d1.files, audienceScope: 'narrow',
    })
    await v4Cli1.decidePublicationRequest(enr.adminSession.sessionToken, {
      requestId: s1.request.requestId, decision: 'approve', expectedCandidateRevisionId: s1.request.candidateRevisionId,
      expectedManifestDigest: s1.request.manifestDigest, expectedAudienceDigest: s1.request.requestedAudienceDigest,
      expectedAudienceScope: s1.request.audienceScope, autoActivate: true, enableIngress: true,
    })
    const v4Adm1 = boot.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
    await boot.store.setSharedPublishing(v4Adm1, true)
    const v4Dev1 = boot.store.authenticateDeviceToken(enr.deviceToken)
    const dKeep = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { id: 'emp-c1-keep', name: 'Keep Shared', responsibility: 'k', instructions: 'k', revision: 1 } },
      tenantId: 'tenant-c2', projectCode: 'proj-a', workspaceDir: empWs, selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: v4Caps.capabilities, desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
    })
    const sharedKeep = await boot.store.publishSharedEmployee(
      v4Dev1, dKeep.manifest, Array.from(dKeep.files.entries(), ([relativePath, content]) => ({ relativePath, content })),
    )
    await boot.dispose()
    await routeSrv.close()

    // Cycle 1 Upgrade -> v5 actions (revoke rev-1, stage+revoke rev-3, stage UNREVOKED draft rev-4, disable web_search).
    const bkp1 = join(root, 'bkp-c1')
    await upgradeStoreWithVerifiedBackup({ sqlitePath, backupDir: bkp1 })
    routeSrv = await startRoute()
    boot = await bootResident(runtimePlugin, 'c1-v5.sock')
    const v5Cli1 = new RemoteResidentAdminClient({
      endpointUrl: `https://127.0.0.1:${boot.addr.port}`, caCertPem: cert.certPem, serverCertSha256: cert.sha256,
    })
    const v5Caps1 = await v5Cli1.probeCapabilities()
    const d3Rev = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { id: 'emp-c1-rev3', name: 'Rev3', responsibility: 'r', instructions: 'r', revision: 1 } },
      tenantId: 'tenant-c2', projectCode: 'proj-a', workspaceDir: empWs, selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: v5Caps1.capabilities, desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
    })
    const s3Rev = await v5Cli1.submitPublicationRequest(enr.deviceToken, {
      submissionRequestId: 'sub-c1-v5-rev3', manifest: d3Rev.manifest, files: d3Rev.files, audienceScope: 'narrow',
    })
    const d4Draft = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { id: 'emp-c1-draft4', name: 'Draft4', responsibility: 'd', instructions: 'd', revision: 1 } },
      tenantId: 'tenant-c2', projectCode: 'proj-a', workspaceDir: empWs, selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: v5Caps1.capabilities, desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
    })
    const s4Draft = await v5Cli1.submitPublicationRequest(enr.deviceToken, {
      submissionRequestId: 'sub-c1-v5-draft4', manifest: d4Draft.manifest, files: d4Draft.files, audienceScope: 'narrow',
    })
    const v5Adm1 = boot.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
    await boot.store.revokeRevision(v5Adm1, 'rev-1', 'c1 revoke active rev-1')
    await boot.store.revokeRevision(v5Adm1, s3Rev.request.candidateRevisionId, 'c1 revoke candidate rev-3')
    const dis1 = await boot.store.disableEmployeeCapability(v5Adm1, {
      employeeId: 'emp-c2-web', capability: 'web_search', audience: 'private',
      expectedAuthorizationSeq: boot.store.currentAuthorizationSeq(),
      operationId: 'op-mc-c1-search', reason: 'cycle 1 search disable',
    })
    await boot.dispose()
    await routeSrv.close()

    // Cycle 1 Rollback Run #1 + Immediate In-Place Run #2.
    const c1r1 = await runRollback(bkp1, sqlitePath, ingressSqlitePath)
    const c1r2 = await runRollback(bkp1, sqlitePath, ingressSqlitePath)
    expect(c1r1.preservedRevocations).toEqual(c1r2.preservedRevocations)
    expect(c1r1.reconciliation).toEqual(c1r2.reconciliation)
    expect(c1r2.preservedRevocations.revokedRevisionIds).toEqual(['rev-1', s3Rev.request.candidateRevisionId].sort())
    expect(c1r2.preservedRevocations.revokedRevisionIds).not.toContain(s4Draft.request.candidateRevisionId)
    expect(c1r2.preservedRevocations.highestAuthorizationSeq).toBe(dis1.authorizationSeq)
    expect(c1r2.snapshotReconciliation.reservedRevisionIds).toContain(s4Draft.request.candidateRevisionId)

    // Boot real legacy v4 after Cycle 1 double rollback and publish replacement rev-5 (v5).
    routeSrv = await startRoute()
    boot = await bootResident(v4RuntimePlugin, 'c1-v4-after.sock')
    const v4CliAfter1 = new v4Mod.RemoteResidentAdminClient({
      endpointUrl: `https://127.0.0.1:${boot.addr.port}`, caCertPem: cert.certPem, serverCertSha256: cert.sha256,
    })
    const d5Rep = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { id: 'emp-c1-rep5', name: 'Rep5', responsibility: 'r', instructions: 'r', revision: 2 } },
      tenantId: 'tenant-c2', projectCode: 'proj-a', workspaceDir: empWs, selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: v4Caps.capabilities, desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
    })
    const s5Rep = await v4CliAfter1.submitPublicationRequest(enr.deviceToken, {
      submissionRequestId: 'sub-c1-v4-rep5', manifest: d5Rep.manifest, files: d5Rep.files, audienceScope: 'narrow',
    })
    await v4CliAfter1.decidePublicationRequest(enr.adminSession.sessionToken, {
      requestId: s5Rep.request.requestId, decision: 'approve', expectedCandidateRevisionId: s5Rep.request.candidateRevisionId,
      expectedManifestDigest: s5Rep.request.manifestDigest, expectedAudienceDigest: s5Rep.request.requestedAudienceDigest,
      expectedAudienceScope: s5Rep.request.audienceScope, autoActivate: true, enableIngress: true,
    })
    await boot.dispose()
    await routeSrv.close()

    // Cycle 2 Upgrade (bkp2 now contains rev-4 unrevoked reservation tombstone AND rev-1/rev-3 revoked tombstones AND active rev-5!).
    const bkp2 = join(root, 'bkp-c2')
    await upgradeStoreWithVerifiedBackup({ sqlitePath, backupDir: bkp2 })
    routeSrv = await startRoute()
    boot = await bootResident(runtimePlugin, 'c2-v5.sock')
    const v5Cli2 = new RemoteResidentAdminClient({
      endpointUrl: `https://127.0.0.1:${boot.addr.port}`, caCertPem: cert.certPem, serverCertSha256: cert.sha256,
    })
    const v5Caps2 = await v5Cli2.probeCapabilities()
    const v5Adm2 = boot.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
    const dis2 = await boot.store.disableEmployeeCapability(v5Adm2, {
      employeeId: 'emp-c2-web', capability: 'web_fetch', audience: 'private',
      expectedAuthorizationSeq: boot.store.currentAuthorizationSeq(),
      operationId: 'op-mc-c2-fetch', reason: 'cycle 2 fetch disable',
    })
    const d6Draft = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { id: 'emp-c2-draft6', name: 'Draft6', responsibility: 'd', instructions: 'd', revision: 1 } },
      tenantId: 'tenant-c2', projectCode: 'proj-a', workspaceDir: empWs, selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: v5Caps2.capabilities, desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
    })
    const s6Draft = await v5Cli2.submitPublicationRequest(enr.deviceToken, {
      submissionRequestId: 'sub-c2-v5-draft6', manifest: d6Draft.manifest, files: d6Draft.files, audienceScope: 'narrow',
    })
    await boot.dispose()
    await routeSrv.close()

    // Cycle 2 Rollback Run #1 AND Immediate In-Place Run #2 (must succeed even with rev-4 reservation tombstone in bkp2!).
    const c2r1 = await runRollback(bkp2, sqlitePath, ingressSqlitePath)
    const c2r2 = await runRollback(bkp2, sqlitePath, ingressSqlitePath)
    for (const c2Receipt of [c2r1, c2r2]) {
      expect(c2Receipt.restoredSchemaVersion).toBe(4)
      expect(c2Receipt.preservedRevocations.highestAuthorizationSeq).toBe(dis2.authorizationSeq)
      expect(c2Receipt.preservedRevocations.capabilityDisables.map(d => d.operationId)).toEqual([
        'op-mc-c1-search',
        'op-mc-c2-fetch',
      ])
      expect(c2Receipt.preservedRevocations.revokedRevisionIds).toEqual(
        ['rev-1', s3Rev.request.candidateRevisionId].sort(),
      )
      expect(c2Receipt.preservedRevocations.revokedRevisionIds).not.toContain(s4Draft.request.candidateRevisionId)
      expect(c2Receipt.preservedRevocations.revokedRevisionIds).not.toContain(s5Rep.request.candidateRevisionId)
      expect(c2Receipt.preservedRevocations.revokedRevisionIds).not.toContain(s6Draft.request.candidateRevisionId)
      expect(c2Receipt.reconciliation.newerRevisionIds).toEqual([s6Draft.request.candidateRevisionId])
      expect(c2Receipt.reconciliation.newerPublicationRequestIds).toEqual([s6Draft.request.requestId])
      expect(c2Receipt.snapshotReconciliation.nextAllocatedSnapshotVersion).toBe('v7')
      expect(c2Receipt.ingressReconciliation?.activeRevisionId).toBe(s5Rep.request.candidateRevisionId)
      expect(c2Receipt.ingressReconciliation?.activeGeneration).toBe(c2r1.ingressReconciliation?.activeGeneration)
    }

    // Boot real legacy v4 after Cycle 2 double rollback: verify rev-1/rev-3 denied, rev-5 active, sharedKeep intact, publish rev-7 (v7)!
    routeSrv = await startRoute()
    boot = await bootResident(v4RuntimePlugin, 'c2-v4-after.sock')
    const v4CliAfter2 = new v4Mod.RemoteResidentAdminClient({
      endpointUrl: `https://127.0.0.1:${boot.addr.port}`, caCertPem: cert.certPem, serverCertSha256: cert.sha256,
    })
    expect(boot.store.currentActiveState().activeRevisionId).toBe(s5Rep.request.candidateRevisionId)
    await expect(v4CliAfter2.activateRevision(enr.adminSession.sessionToken, {
      activationRequestId: 'act-c2-deny-rev1',
      revisionId: 'rev-1',
      expectedActiveRevisionId: s5Rep.request.candidateRevisionId,
      enableIngress: false,
    })).rejects.toMatchObject({ code: 'TENANT_MISMATCH' })
    const v4DevAfter2 = boot.store.authenticateDeviceToken(enr.deviceToken)
    expect(boot.store.listSharedEmployees(v4DevAfter2).employees.map(e => e.employeeId)).toEqual([
      sharedKeep.employee.employeeId,
    ])
    const d7Rep = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { id: 'emp-c2-rep7', name: 'Rep7', responsibility: 'r', instructions: 'r', revision: 3 } },
      tenantId: 'tenant-c2', projectCode: 'proj-a', workspaceDir: empWs, selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: v4Caps.capabilities, desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
    })
    const s7Rep = await v4CliAfter2.submitPublicationRequest(enr.deviceToken, {
      submissionRequestId: 'sub-c2-v4-rep7', manifest: d7Rep.manifest, files: d7Rep.files, audienceScope: 'narrow',
    })
    const dec7 = await v4CliAfter2.decidePublicationRequest(enr.adminSession.sessionToken, {
      requestId: s7Rep.request.requestId, decision: 'approve', expectedCandidateRevisionId: s7Rep.request.candidateRevisionId,
      expectedManifestDigest: s7Rep.request.manifestDigest, expectedAudienceDigest: s7Rep.request.requestedAudienceDigest,
      expectedAudienceScope: s7Rep.request.audienceScope, autoActivate: true, enableIngress: true,
    })
    expect(dec7.request.status).toBe('activated')
    expect((await readFile(join(publishRoot, 'current'), 'utf8')).trim()).toBe('v7')
    await boot.dispose()
    await routeSrv.close()

    // Cycle 2 Re-Upgrade (v4 -> v5): verify active rev-7, BOTH disables carried forward, exact revokedAt stamps, and preserved v1..v7!
    const bkp3 = join(root, 'bkp-c3')
    await upgradeStoreWithVerifiedBackup({ sqlitePath, backupDir: bkp3 })
    routeSrv = await startRoute()
    boot = await bootResident(runtimePlugin, 'c2-v5-reup.sock')
    expect(boot.store.currentActiveState().activeRevisionId).toBe(s7Rep.request.candidateRevisionId)
    expect(boot.store.currentAuthorizationSeq()).toBeGreaterThanOrEqual(dis2.authorizationSeq)
    expect(boot.store.listDisabledCapabilities('emp-c2-web').map(d => d.operationId).sort()).toEqual([
      'op-mc-c1-search',
      'op-mc-c2-fetch',
    ])
    expect(typeof boot.store.getRevision('rev-1')?.revokedAt).toBe('string')
    expect(typeof boot.store.getRevision(s3Rev.request.candidateRevisionId)?.revokedAt).toBe('string')
    expect(boot.store.getRevision(s4Draft.request.candidateRevisionId)?.revokedAt).toBeUndefined()
    expect(boot.store.getRevision(s5Rep.request.candidateRevisionId)?.revokedAt).toBeUndefined()
    expect(boot.store.getRevision(s6Draft.request.candidateRevisionId)?.revokedAt).toBeUndefined()
    expect(boot.store.getRevision(s7Rep.request.candidateRevisionId)?.revokedAt).toBeUndefined()
    expect((await readdir(join(publishRoot, 'versions'))).sort()).toEqual(['v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7'])
    await boot.dispose()
    await routeSrv.close()
  }, 120_000)

  it('scopes shared-employee withdrawals across cycles, rejects stale prior-cycle backups, supports same-schema v5 rollback, and enforces omitted-ingress retries', async () => {
    const baseRoot = await makeTempDir('pa-v4-lc-')
    const { mod: v4Mod, runtimePlugin: v4RuntimePlugin } = await loadLegacyV4ImFeishu(baseRoot)

    class LifecycleReplyAdapter extends LlmAdapter {
      async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'lifecycle-ok' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'lifecycle-ok' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const alice: VerifiedPerson = {
      provider: 'feishu', appId: 'cli_lc', tenantId: 'org_lc', family: 'open_id', value: 'ou_alice_lc',
    }
    const route = { provider: 'deepseek-official', model: 'deepseek-chat' } as const

    const createLifecycleHarness = async (name: string) => {
      const root = join(baseRoot, name)
      const stateDir = join(root, 'st')
      const sessionsDir = join(root, 'ss')
      const wsDir = join(root, 'ws')
      const ingressDir = join(root, 'ing')
      const empWs = join(root, 'ew')
      await Promise.all([
        mkdir(stateDir, { recursive: true, mode: 0o700 }),
        mkdir(sessionsDir, { recursive: true, mode: 0o700 }),
        mkdir(wsDir, { recursive: true, mode: 0o700 }),
        mkdir(ingressDir, { recursive: true, mode: 0o700 }),
        mkdir(empWs, { recursive: true, mode: 0o700 }),
      ])
      await chmod(stateDir, 0o700)
      await chmod(wsDir, 0o700)
      await writeFile(join(empWs, 'guidelines.md'), '# Lifecycle Guidelines v1\n')
      const cert = await generateSelfSignedCert(root)
      const registerPath = join(root, 'admin-register.json')
      await initAdminRegister({
        registerPath,
        tenantId: 'tenant-lc',
        organizationName: `Lifecycle Org ${name}`,
        firstAdmin: {
          memberId: 'admin-1',
          displayName: 'Admin One',
          sshPrincipal: 'admin-1@host',
          authorizedProjects: ['proj-a'],
        },
        hostActor: 'it-root',
      })
      const sqlitePath = join(stateDir, 'tenant-runtime.sqlite')
      const ingressSqlitePath = join(ingressDir, 'ingress-routes.sqlite')
      const routeSocketPath = join(root, 'ir.sock')
      const startRoute = async () => {
        const rCtx = new Context()
        await rCtx.plugin(Storage)
        const rSql = new SqliteStorageBackend({ path: ingressSqlitePath, journalMode: 'wal' })
        const unreg = rCtx.storage.backend.register(`sqlite:lc-route-${name}`, rSql)
        const fac = new DomainFacility(rCtx, { backend: `sqlite:lc-route-${name}`, routes: {} })
        const dom = await fac.open(ingressDeploymentRouteDomainSpec)
        const rStore = new IngressDeploymentRouteStore(dom)
        await rStore.ensureTenantSeed({ tenantId: 'tenant-lc', revisionId: 'rev-0', ingressEnabled: false })
        const srv = new IngressRouteIpcServer(routeSocketPath, 'tenant-lc', rStore)
        await srv.listen()
        return {
          close: async () => {
            await srv.close().catch(() => undefined)
            await fac.closeAll().catch(() => undefined)
            await rSql.close().catch(() => undefined)
            unreg()
            await rCtx.fiber.dispose().catch(() => undefined)
          },
        }
      }
      const boot = async (plugin: typeof runtimePlugin, sockName: string) => {
        const ctx = new Context()
        await mountAgentLoopTestDependencies(ctx)
        for (const toolName of ['ask_user_question', 'read', 'write', 'edit'] as const) {
          if (ctx.tools.get(toolName) === undefined) {
            ctx.tools.register(defineTool({
              name: toolName,
              description: `stub ${toolName}`,
              parameters: { file_path: { type: 'string' } },
              output: { schema: { type: 'string' }, render: (_args, val) => [{ type: 'text', text: val }] },
              execute: () => Promise.resolve('LC_OK'),
            }))
          }
        }
        ctx.llm.registerAdapter(['deepseek-official'], new LifecycleReplyAdapter())
        await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
        await ctx.plugin(AgentLoop, { agents: [] })
        await ctx.plugin(Storage)
        await ctx.plugin(plugin, {
          tenantId: 'tenant-lc',
          operatorIds: ['op-1'],
          stateDirectory: stateDir,
          cwd: wsDir,
          socketPath: join(root, sockName),
          resident: true,
          modelSelection: route,
          adminTls: {
            host: '127.0.0.1',
            port: 0,
            certPath: cert.certPath,
            keyPath: cert.keyPath,
            adminRegisterPath: registerPath,
            authorizedProjects: ['proj-a'],
            availableModelRoutes: [route],
            provisionedModelCredentialRefs: ['cred-1'],
            ingressRouteSocketPath: routeSocketPath,
          },
        })
        const addr = ctx.get('imAdminTlsAddress')
        const store = ctx.get('imCloudDeployment')
        if (!addr || !store) throw new Error('resident did not expose imAdminTlsAddress / imCloudDeployment')
        let disposed = false
        return {
          addr,
          store,
          dispose: async () => {
            if (disposed) return
            disposed = true
            await ctx.fiber.dispose().catch(() => undefined)
          },
        }
      }
      const enrollAdminOnBoot = async (
        port: number,
        store: CloudDeploymentStore,
        isLegacyV4: boolean,
      ) => {
        const ClientCtor = isLegacyV4 ? v4Mod.RemoteResidentAdminClient : RemoteResidentAdminClient
        const cli = new ClientCtor({
          endpointUrl: `https://127.0.0.1:${port}`,
          caCertPem: cert.certPem,
          serverCertSha256: cert.sha256,
        })
        const kp = isLegacyV4 ? v4Mod.generateDeviceKeyPair() : generateDeviceKeyPair()
        const beg = await cli.beginFirstAdminEnrollment({
          memberId: 'admin-1',
          deviceLabel: 'Lifecycle Mac',
          publicKeyPem: kp.publicKeyPem,
        })
        await store.verifySshChallenge({
          tenantId: 'tenant-lc',
          challengeId: beg.challengeId,
          nonce: beg.nonce,
          memberId: 'admin-1',
          deviceId: beg.deviceId,
          publicKeyFingerprint: kp.publicKeyFingerprint,
          verifiedSshPrincipal: 'admin-1@host',
          sshKeyKind: 'admin_personal',
        })
        const sig = isLegacyV4
          ? v4Mod.signDeviceProof(kp.privateKeyPem, beg.proofChallenge)
          : signDeviceProof(kp.privateKeyPem, beg.proofChallenge)
        const enr = await cli.completeFirstAdminEnrollment({
          enrollmentId: beg.enrollmentId,
          challengeId: beg.challengeId,
          signatureBase64: sig,
        })
        const caps = await cli.probeCapabilities()
        return { cli, enr, caps }
      }
      return { root, stateDir, empWs, cert, sqlitePath, ingressSqlitePath, startRoute, boot, enrollAdminOnBoot }
    }

    // -------------------------------------------------------------------------
    // 1. Finding 1.1e: Scoped shared-employee withdrawal preserves newer sourceRevision across 2 cycles
    // -------------------------------------------------------------------------
    {
      const h = await createLifecycleHarness('scoped-shared')
      let r = await h.startRoute()
      let b = await h.boot(v4RuntimePlugin, 'v4-1.sock')
      const { enr, caps } = await h.enrollAdminOnBoot(b.addr.port, b.store, true)
      const adm4 = b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
      await b.store.setSharedPublishing(adm4, true)
      const dev4 = b.store.authenticateDeviceToken(enr.deviceToken)
      const dScoped1 = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
        source: { kind: 'employee', profile: { id: 'emp-scoped', name: 'Scoped v1', responsibility: 's1', instructions: 's1', revision: 1 } },
        tenantId: 'tenant-lc', projectCode: 'proj-a', workspaceDir: h.empWs, selectedRelativePaths: ['guidelines.md'],
        guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-1',
        inventory: caps.capabilities, desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
      })
      const pub1 = await b.store.publishSharedEmployee(
        dev4, dScoped1.manifest, Array.from(dScoped1.files.entries(), ([relativePath, content]) => ({ relativePath, content })),
      )
      const dControl = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
        source: { kind: 'employee', profile: { id: 'emp-ctrl', name: 'Control v1', responsibility: 'c1', instructions: 'c1', revision: 1 } },
        tenantId: 'tenant-lc', projectCode: 'proj-a', workspaceDir: h.empWs, selectedRelativePaths: ['guidelines.md'],
        guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-1',
        inventory: caps.capabilities, desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
      })
      const pubCtrl = await b.store.publishSharedEmployee(
        dev4, dControl.manifest, Array.from(dControl.files.entries(), ([relativePath, content]) => ({ relativePath, content })),
      )
      await b.dispose()
      await r.close()

      // Cycle 1 upgrade -> withdraw emp-scoped sourceRevision=1 -> double rollback
      const bkp1 = join(h.root, 'bkp-1')
      await upgradeStoreWithVerifiedBackup({ sqlitePath: h.sqlitePath, backupDir: bkp1 })
      r = await h.startRoute()
      b = await h.boot(runtimePlugin, 'v5-1.sock')
      const adm5 = b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
      await b.store.unpublishSharedEmployee(adm5, pub1.employee.employeeId, pub1.employee.revisionId)
      await b.dispose()
      await r.close()

      const rb1a = await recoverStoreForBinaryRollback({
        backupDir: bkp1, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
        ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: 4,
      })
      const rb1b = await recoverStoreForBinaryRollback({
        backupDir: bkp1, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
        ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: 4,
      })
      expect(rb1a.preservedRevocations.withdrawnSharedEmployees).toEqual([{
        employeeId: pub1.employee.employeeId,
        maxWithdrawnSourceRevision: 1,
        withdrawnRevisionIds: [pub1.employee.revisionId],
        withdrawnManifestDigests: [expect.stringMatching(/^[0-9a-f]{64}$/)],
      }])
      expect(rb1b.preservedRevocations).toEqual(rb1a.preservedRevocations)

      // Boot live legacy v4: emp-scoped is withdrawn, control stays listed, then republish emp-scoped sourceRevision=2
      r = await h.startRoute()
      b = await h.boot(v4RuntimePlugin, 'v4-2.sock')
      const dev4After1 = b.store.authenticateDeviceToken(enr.deviceToken)
      expect(b.store.listSharedEmployees(dev4After1).employees.map(e => e.employeeId)).toEqual([pubCtrl.employee.employeeId])
      expect(() => b.store.resolveSharedEmployee(dev4After1, pub1.employee.employeeId, pub1.employee.revisionId)).toThrow()
      await writeFile(join(h.empWs, 'guidelines.md'), '# Lifecycle Guidelines v2\n')
      const dScoped2 = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
        source: { kind: 'employee', profile: { id: 'emp-scoped', name: 'Scoped v2', responsibility: 's2', instructions: 's2', revision: 2 } },
        tenantId: 'tenant-lc', projectCode: 'proj-a', workspaceDir: h.empWs, selectedRelativePaths: ['guidelines.md'],
        guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-1',
        inventory: caps.capabilities, desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
      })
      const pub2 = await b.store.publishSharedEmployee(
        dev4After1, dScoped2.manifest, Array.from(dScoped2.files.entries(), ([relativePath, content]) => ({ relativePath, content })),
      )
      expect(b.store.listSharedEmployees(dev4After1).employees.map(e => e.employeeId).sort()).toEqual(
        [pubCtrl.employee.employeeId, pub1.employee.employeeId].sort(),
      )
      await b.dispose()
      await r.close()

      // Cycle 2 upgrade (v4 -> v5): sourceRevision=2 MUST survive while withdrawn rev-1 remains unresolvable!
      const bkp2 = join(h.root, 'bkp-2')
      await upgradeStoreWithVerifiedBackup({ sqlitePath: h.sqlitePath, backupDir: bkp2 })
      r = await h.startRoute()
      b = await h.boot(runtimePlugin, 'v5-2.sock')
      const dev5C2 = b.store.authenticateDeviceToken(enr.deviceToken)
      expect(b.store.listSharedEmployees(dev5C2).employees.map(e => e.employeeId).sort()).toEqual(
        [pubCtrl.employee.employeeId, pub1.employee.employeeId].sort(),
      )
      expect(
        b.store.resolveSharedEmployee(dev5C2, pub1.employee.employeeId, pub2.employee.revisionId).revisionId,
      ).toBe(pub2.employee.revisionId)
      expect(() => b.store.resolveSharedEmployee(dev5C2, pub1.employee.employeeId, pub1.employee.revisionId)).toThrow()
      // Publish sourceRevision=3 on Cycle-2 v5 without withdrawing
      await writeFile(join(h.empWs, 'guidelines.md'), '# Lifecycle Guidelines v3\n')
      const cli5 = new RemoteResidentAdminClient({
        endpointUrl: `https://127.0.0.1:${b.addr.port}`, caCertPem: h.cert.certPem, serverCertSha256: h.cert.sha256,
      })
      const dScoped3 = await deriveCloudReleaseFromLocalAuthoring({
        source: { kind: 'employee', profile: { id: 'emp-scoped', name: 'Scoped v3', responsibility: 's3', instructions: 's3', revision: 3 } },
        tenantId: 'tenant-lc', projectCode: 'proj-a', workspaceDir: h.empWs, selectedRelativePaths: ['guidelines.md'],
        guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-1',
        inventory: (await cli5.probeCapabilities()).capabilities,
        desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
      })
      await b.store.publishSharedEmployee(
        dev5C2, dScoped3.manifest, Array.from(dScoped3.files.entries(), ([relativePath, content]) => ({ relativePath, content })),
      )
      await b.dispose()
      await r.close()

      // Cycle 2 rollback Run #1 + idempotent retry Run #2: sourceRevision=2 MUST survive on rolled-back v4!
      const rb2a = await recoverStoreForBinaryRollback({
        backupDir: bkp2, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
        ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: 4,
      })
      const rb2b = await recoverStoreForBinaryRollback({
        backupDir: bkp2, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
        ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: 4,
      })
      expect(rb2b.preservedRevocations).toEqual(rb2a.preservedRevocations)
      r = await h.startRoute()
      b = await h.boot(v4RuntimePlugin, 'v4-3.sock')
      const dev4After2 = b.store.authenticateDeviceToken(enr.deviceToken)
      expect(b.store.listSharedEmployees(dev4After2).employees.map(e => e.employeeId).sort()).toEqual(
        [pubCtrl.employee.employeeId, pub1.employee.employeeId].sort(),
      )
      expect(
        b.store.resolveSharedEmployee(dev4After2, pub1.employee.employeeId, pub2.employee.revisionId).revisionId,
      ).toBe(pub2.employee.revisionId)
      expect(() => b.store.resolveSharedEmployee(dev4After2, pub1.employee.employeeId, pub1.employee.revisionId)).toThrow()
      await b.dispose()
      await r.close()
    }

    // -------------------------------------------------------------------------
    // 2. Finding 1.1f: Stale previous-cycle backup refused on Cycle-2 v5 with ZERO mutation
    // -------------------------------------------------------------------------
    {
      const h = await createLifecycleHarness('stale-backup')
      let r = await h.startRoute()
      let b = await h.boot(v4RuntimePlugin, 'v4-st-1.sock')
      const { cli, enr, caps } = await h.enrollAdminOnBoot(b.addr.port, b.store, true)
      const d1 = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
        source: { kind: 'employee', profile: { id: 'emp-st-1', name: 'ST 1', responsibility: 'h', instructions: 'h', revision: 1 } },
        tenantId: 'tenant-lc', projectCode: 'proj-a', workspaceDir: h.empWs, selectedRelativePaths: ['guidelines.md'],
        guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-1',
        inventory: caps.capabilities, desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
      })
      const sub1 = await cli.submitPublicationRequest(enr.deviceToken, { submissionRequestId: 'st-1', manifest: d1.manifest, files: d1.files })
      await cli.decidePublicationRequest(enr.adminSession.sessionToken, {
        requestId: sub1.request.requestId, decision: 'approve', expectedCandidateRevisionId: sub1.request.candidateRevisionId,
        expectedManifestDigest: sub1.request.manifestDigest, expectedAudienceDigest: sub1.request.requestedAudienceDigest,
        expectedAudienceScope: sub1.request.audienceScope, autoActivate: true, enableIngress: true,
      })
      await b.store.pinDeliveryForAdmission('deliv-st-sent', undefined, { requesterDmChatId: 'oc_dm_alice' })
      await b.store.pinDeliveryForAdmission('deliv-st-unknown', undefined, { requesterDmChatId: 'oc_dm_alice' })
      await b.dispose()
      await r.close()

      const bkp1 = join(h.root, 'bkp-st-1')
      await upgradeStoreWithVerifiedBackup({ sqlitePath: h.sqlitePath, backupDir: bkp1 })
      await recoverStoreForBinaryRollback({
        backupDir: bkp1, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
        ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: 4,
      })

      // Live v4 between Cycle 1 and Cycle 2: settle sent/unknown deliveries, add invitation, activate rev-2
      r = await h.startRoute()
      b = await h.boot(v4RuntimePlugin, 'v4-st-2.sock')
      await b.store.recordPinnedDeliveryOutcome('deliv-st-sent', 'result', 'confirmed')
      await b.store.recordPinnedDeliveryOutcome('deliv-st-unknown', 'result', 'lost')
      const adm4 = b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
      const liveInv = await b.store.createInvitation(adm4, {
        intendedMemberId: 'member-st-live', intendedDisplayName: 'Live V4 Member', authorizedProjects: ['proj-a'],
      })
      const cliLive = new v4Mod.RemoteResidentAdminClient({
        endpointUrl: `https://127.0.0.1:${b.addr.port}`, caCertPem: h.cert.certPem, serverCertSha256: h.cert.sha256,
      })
      const d2 = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
        source: { kind: 'employee', profile: { id: 'emp-st-2', name: 'ST 2', responsibility: 'h2', instructions: 'h2', revision: 2 } },
        tenantId: 'tenant-lc', projectCode: 'proj-a', workspaceDir: h.empWs, selectedRelativePaths: ['guidelines.md'],
        guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-1',
        inventory: caps.capabilities, desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
      })
      const sub2 = await cliLive.submitPublicationRequest(enr.deviceToken, { submissionRequestId: 'st-2', manifest: d2.manifest, files: d2.files })
      await cliLive.decidePublicationRequest(enr.adminSession.sessionToken, {
        requestId: sub2.request.requestId, decision: 'approve', expectedCandidateRevisionId: sub2.request.candidateRevisionId,
        expectedManifestDigest: sub2.request.manifestDigest, expectedAudienceDigest: sub2.request.requestedAudienceDigest,
        expectedAudienceScope: sub2.request.audienceScope, autoActivate: true, enableIngress: true,
      })
      await b.dispose()
      await r.close()

      // Cycle 2 upgrade finalizes carry-forward import and retires bkp1
      const bkp2 = join(h.root, 'bkp-st-2')
      const upg2 = await upgradeStoreWithVerifiedBackup({ sqlitePath: h.sqlitePath, backupDir: bkp2 })
      const ledgerPath = join(h.stateDir, 'revocations-carryforward.json')
      const consumedLedger = JSON.parse(await readFile(ledgerPath, 'utf8')) as {
        readonly lifecycleState: string
        readonly verifiedBackupSha256: string
        readonly restoredStateSha256?: string
      }
      expect(consumedLedger.lifecycleState).toBe('consumed_by_upgrade')
      expect(consumedLedger.verifiedBackupSha256).toBe(upg2.backup.sha256)
      expect(consumedLedger.restoredStateSha256).toBeUndefined()

      // Passing stale Cycle-1 backup bkp1 MUST fail closed with ZERO byte mutation (both with and without ledger)!
      const dbBefore = await readFile(h.sqlitePath)
      const ingBefore = await readFile(h.ingressSqlitePath)
      const ledBefore = await readFile(ledgerPath)
      await expect(recoverStoreForBinaryRollback({
        backupDir: bkp1, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
        ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: 4,
      })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
      expect((await readFile(h.sqlitePath)).equals(dbBefore)).toBe(true)
      expect((await readFile(h.ingressSqlitePath)).equals(ingBefore)).toBe(true)
      expect((await readFile(ledgerPath)).equals(ledBefore)).toBe(true)

      await rm(ledgerPath, { force: true })
      await expect(recoverStoreForBinaryRollback({
        backupDir: bkp1, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
        ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: 4,
      })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
      expect((await readFile(h.sqlitePath)).equals(dbBefore)).toBe(true)

      // Restore ledger, confirm valid Cycle-2 rollback with bkp2 succeeds and preserves settled deliveries + invitation + rev-2!
      await writeFile(ledgerPath, ledBefore)
      const validC2Rb = await recoverStoreForBinaryRollback({
        backupDir: bkp2, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
        ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: 4,
      })
      expect(validC2Rb.restoredSchemaVersion).toBe(4)
      const dbCheck = new DatabaseSync(h.sqlitePath, { readOnly: true })
      const readVal = (tbl: string, key: string) => JSON.parse(
        (dbCheck.prepare(`SELECT value FROM "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_${tbl}" WHERE key = ?`).get(key) as { value: string }).value,
      ) as Record<string, unknown>
      expect(readVal('pinned_deliveries', 'deliv-st-sent').resultDeliveryStatus).toBe('sent')
      expect(readVal('pinned_deliveries', 'deliv-st-unknown').resultDeliveryStatus).toBe('unknown')
      expect(readVal('org_invitations', liveInv.invitation.inviteId).intendedMemberId).toBe('member-st-live')
      expect(readVal('active_state', 'current').activeRevisionId).toBe(sub2.request.candidateRevisionId)
      dbCheck.close()
    }

    // -------------------------------------------------------------------------
    // 3. Finding 1.1g: Same-schema v5 -> v5 first-run rollback + retry + live mutation refusal + v5 -> v4 step-down
    // -------------------------------------------------------------------------
    {
      const h = await createLifecycleHarness('same-schema-v5')
      let r = await h.startRoute()
      let b = await h.boot(v4RuntimePlugin, 'v4-ss-init.sock')
      const { enr } = await h.enrollAdminOnBoot(b.addr.port, b.store, true)
      await b.store.pinDeliveryForAdmission('deliv-v5-settled', undefined, { requesterDmChatId: 'oc_dm_alice' })
      await b.store.pinDeliveryForAdmission('deliv-v5-unknown', undefined, { requesterDmChatId: 'oc_dm_alice' })
      await b.store.pinDeliveryForAdmission('deliv-v5-pending', undefined, { requesterDmChatId: 'oc_dm_alice' })
      await b.dispose()
      await r.close()

      // v4 -> v5.0 upgrade, then v5.0 -> v5.1 same-schema point upgrade
      const bkpV4 = join(h.root, 'bkp-v4-to-v5')
      await upgradeStoreWithVerifiedBackup({ sqlitePath: h.sqlitePath, backupDir: bkpV4 })
      const bkpV5Point = join(h.root, 'bkp-v5-point')
      await upgradeStoreWithVerifiedBackup({ sqlitePath: h.sqlitePath, backupDir: bkpV5Point })

      // v5.1 actions: disable capability + settle sent/unknown deliveries
      r = await h.startRoute()
      b = await h.boot(runtimePlugin, 'v5-ss-1.sock')
      const adm5 = b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
      const disV5 = await b.store.disableEmployeeCapability(adm5, {
        employeeId: 'emp-v5-ss', capability: 'web_search', audience: 'private',
        expectedAuthorizationSeq: b.store.currentAuthorizationSeq(),
        operationId: 'op-v5-ss-1', reason: 'same-schema stop',
      })
      await b.store.recordPinnedDeliveryOutcome('deliv-v5-settled', 'result', 'confirmed')
      await b.store.recordPinnedDeliveryOutcome('deliv-v5-unknown', 'result', 'lost')
      await b.dispose()
      await r.close()

      // First-run same-schema v5.1 -> v5.0 rollback + immediate idempotent retry
      const ssRun1 = await recoverStoreForBinaryRollback({
        backupDir: bkpV5Point, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
        ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION,
      })
      const ssRun2 = await recoverStoreForBinaryRollback({
        backupDir: bkpV5Point, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
        ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION,
      })
      expect(ssRun1.restoredSchemaVersion).toBe(CLOUD_DEPLOYMENT_SCHEMA_VERSION)
      expect(ssRun2.preservedRevocations).toEqual(ssRun1.preservedRevocations)
      expect(ssRun2.preservedRevocations.highestAuthorizationSeq).toBe(disV5.authorizationSeq)
      expect(ssRun2.preservedRevocations.capabilityDisables.map(d => d.operationId)).toEqual(['op-v5-ss-1'])

      // Boot live v5.0: capability disable & settled deliveries survived (never re-armed!)
      r = await h.startRoute()
      b = await h.boot(runtimePlugin, 'v5-ss-2.sock')
      expect(b.store.currentAuthorizationSeq()).toBeGreaterThanOrEqual(disV5.authorizationSeq)
      expect(b.store.listDisabledCapabilities('emp-v5-ss').map(d => d.operationId)).toEqual(['op-v5-ss-1'])
      expect(b.store.getPinnedDelivery('deliv-v5-settled')?.resultDeliveryStatus).toBe('sent')
      expect(b.store.getPinnedDelivery('deliv-v5-unknown')?.resultDeliveryStatus).toBe('unknown')
      expect(b.store.getPinnedDelivery('deliv-v5-pending')?.resultDeliveryStatus).toBe('pending')
      // Live v5.0 mutation (invitation) -> retry against bkpV5Point MUST refuse with zero mutation!
      const adm5Live = b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
      await b.store.createInvitation(adm5Live, {
        intendedMemberId: 'member-v5-live', intendedDisplayName: 'Live V5 Member', authorizedProjects: ['proj-a'],
      })
      await b.dispose()
      await r.close()

      const v5BytesBefore = await readFile(h.sqlitePath)
      await expect(recoverStoreForBinaryRollback({
        backupDir: bkpV5Point, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
        ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION,
      })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
      expect((await readFile(h.sqlitePath)).equals(v5BytesBefore)).toBe(true)

      // Same-cycle step-down v5.0 -> v4 using bkpV4 succeeds and preserves v5.1 capability disable in ledger!
      const stepDown = await recoverStoreForBinaryRollback({
        backupDir: bkpV4, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
        ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: 4,
      })
      expect(stepDown.restoredSchemaVersion).toBe(4)
      expect(stepDown.preservedRevocations.highestAuthorizationSeq).toBe(disV5.authorizationSeq)
      expect(stepDown.preservedRevocations.capabilityDisables.map(d => d.operationId)).toEqual(['op-v5-ss-1'])
    }

    // -------------------------------------------------------------------------
    // 4. Finding 1.1h: Retry omitting ingressSqlitePath preserves and still enforces earlier verified ingress state
    // -------------------------------------------------------------------------
    {
      const h = await createLifecycleHarness('mixed-ingress')
      const r = await h.startRoute()
      const b = await h.boot(v4RuntimePlugin, 'v4-mi-init.sock')
      await h.enrollAdminOnBoot(b.addr.port, b.store, true)
      await b.dispose()
      await r.close()

      const bkpMi = join(h.root, 'bkp-mi')
      await upgradeStoreWithVerifiedBackup({ sqlitePath: h.sqlitePath, backupDir: bkpMi })

      // Run #1 WITH ingressSqlitePath
      const miRun1 = await recoverStoreForBinaryRollback({
        backupDir: bkpMi, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
        ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: 4,
      })
      const ledger1 = JSON.parse(await readFile(miRun1.carryForwardLedgerPath, 'utf8')) as {
        readonly ingressRestoredStateSha256?: string
        readonly ingressReconciliation?: { readonly ingressSqlitePath: string }
      }
      expect(typeof ledger1.ingressRestoredStateSha256).toBe('string')
      expect(ledger1.ingressReconciliation?.ingressSqlitePath).toBe(h.ingressSqlitePath)

      // Run #2 OMITTING ingressSqlitePath while ingress is unchanged -> succeeds AND preserves ingressRestoredStateSha256!
      const ingBytesBeforeRun2 = await readFile(h.ingressSqlitePath)
      await recoverStoreForBinaryRollback({
        backupDir: bkpMi, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
        targetSchemaVersion: 4,
      })
      expect((await readFile(h.ingressSqlitePath)).equals(ingBytesBeforeRun2)).toBe(true)
      const ledger2 = JSON.parse(await readFile(miRun1.carryForwardLedgerPath, 'utf8')) as typeof ledger1
      expect(ledger2.ingressRestoredStateSha256).toBe(ledger1.ingressRestoredStateSha256)
      expect(ledger2.ingressReconciliation?.ingressSqlitePath).toBe(h.ingressSqlitePath)

      // Mismatched ingress path on retry MUST fail closed with zero mutation!
      const altIngressPath = join(h.root, 'alt-ingress.sqlite')
      await writeFile(altIngressPath, ingBytesBeforeRun2)
      await expect(recoverStoreForBinaryRollback({
        backupDir: bkpMi, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
        ingressSqlitePath: altIngressPath, targetSchemaVersion: 4,
      })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })

      // Live v4 mutates ingress-routes.sqlite -> BOTH omitted-ingress retry AND explicit-ingress retry MUST refuse with ZERO mutation!
      {
        const idb = new DatabaseSync(h.ingressSqlitePath)
        const row = JSON.parse(
          (idb.prepare('SELECT value FROM "u_im_ingress_deployment_routes_active_routes" WHERE key = ?').get('tenant-lc') as {
            value: string
          }).value,
        ) as Record<string, unknown>
        row.inFlightDeliveryGenerations = { 'deliv-live-mi': 2 }
        idb.prepare('UPDATE "u_im_ingress_deployment_routes_active_routes" SET value = ? WHERE key = ?')
          .run(JSON.stringify(row), 'tenant-lc')
        idb.close()
      }
      const dbSnap = await readFile(h.sqlitePath)
      const ingSnap = await readFile(h.ingressSqlitePath)
      const ledSnap = await readFile(miRun1.carryForwardLedgerPath)

      await expect(recoverStoreForBinaryRollback({
        backupDir: bkpMi, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
        targetSchemaVersion: 4,
      })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
      expect((await readFile(h.sqlitePath)).equals(dbSnap)).toBe(true)
      expect((await readFile(h.ingressSqlitePath)).equals(ingSnap)).toBe(true)
      expect((await readFile(miRun1.carryForwardLedgerPath)).equals(ledSnap)).toBe(true)

      await expect(recoverStoreForBinaryRollback({
        backupDir: bkpMi, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
        ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: 4,
      })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
      expect((await readFile(h.sqlitePath)).equals(dbSnap)).toBe(true)
      expect((await readFile(h.ingressSqlitePath)).equals(ingSnap)).toBe(true)
      expect((await readFile(miRun1.carryForwardLedgerPath)).equals(ledSnap)).toBe(true)
    }
  }, 120_000)

  it('enforces tenant ownership on fresh v5/manual backups, immutable withdrawal scope, same-schema web suppression/ops, and tenant-scoped ingress retries', async () => {
    const workDir = await realpath(await mkdtemp(join('/tmp', 'dsh-pa-inv-')))
    try {
      const { mod: v4Mod, runtimePlugin: v4RuntimePlugin } = await loadLegacyV4ImFeishu(workDir)
      const route = { provider: 'deepseek-official', model: 'deepseek-chat' }
      const alice = {
        provider: 'feishu' as const,
        appId: 'cli_inv',
        tenantId: 'org_inv',
        family: 'open_id' as const,
        value: 'ou_alice_inv',
      }
      class InvariantReplyAdapter extends LlmAdapter {
        async *stream(): AsyncIterable<StreamChunk> {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: 'INVARIANT_OK' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'INVARIANT_OK' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }

      const createTenantHarness = async (name: string, tenantId: string, sharedIngressPath?: string) => {
        const root = join(workDir, name)
        const stateDir = join(root, 'state')
        const wsDir = join(root, 'workspace')
        const empWs = join(root, 'emp-ws')
        const sessionsDir = join(root, 'sessions')
        await mkdir(stateDir, { recursive: true, mode: 0o700 })
        await mkdir(wsDir, { recursive: true, mode: 0o700 })
        await mkdir(empWs, { recursive: true, mode: 0o700 })
        await mkdir(sessionsDir, { recursive: true, mode: 0o700 })
        await chmod(stateDir, 0o700)
        await chmod(wsDir, 0o700)
        await writeFile(join(empWs, 'guidelines.md'), `# Guidelines ${name}\n`)
        const cert = await generateSelfSignedCert(root)
        const registerPath = join(root, 'admin-register.json')
        await initAdminRegister({
          registerPath,
          tenantId,
          organizationName: `Org ${name}`,
          firstAdmin: {
            memberId: `admin-${name}`,
            displayName: `Admin ${name}`,
            sshPrincipal: `admin-${name}@host`,
            authorizedProjects: ['proj-a'],
          },
          hostActor: 'it-root',
        })
        const ingressSqlitePath = sharedIngressPath ?? join(root, 'ingress-routes.sqlite')
        const routeSocketPath = join(root, 'route.sock')
        const sqlitePath = join(stateDir, 'tenant-runtime.sqlite')

        const startRoute = async () => {
          const rCtx = new Context()
          await rCtx.plugin(Storage)
          const rSql = new SqliteStorageBackend({ path: ingressSqlitePath, journalMode: 'wal' })
          const rSqlKey = `sqlite:inv-r-${randomUUID().slice(0, 8)}`
          const unreg = rCtx.storage.backend.register(rSqlKey, rSql)
          const fac = new DomainFacility(rCtx, { backend: rSqlKey, routes: {} })
          const dom = await fac.open(ingressDeploymentRouteDomainSpec)
          const rStore = new IngressDeploymentRouteStore(dom)
          rStore.setDmBindingHooks({
            activateParticipantDmBinding: () => Promise.resolve({ status: 'activated', bindingKey: `bind-${tenantId}` }),
            revokeParticipantDmBinding: () => Promise.resolve({ revoked: true }),
          })
          await rStore.ensureTenantSeed({ tenantId, revisionId: 'rev-0', ingressEnabled: false })
          const srv = new IngressRouteIpcServer(routeSocketPath, tenantId, rStore)
          await srv.listen()
          return {
            close: async () => {
              await srv.close().catch(() => undefined)
              await fac.closeAll().catch(() => undefined)
              await rSql.close().catch(() => undefined)
              unreg()
              await rCtx.fiber.dispose().catch(() => undefined)
            },
          }
        }

        const boot = async (plugin: typeof runtimePlugin, sockName: string, mountWebTools = false) => {
          const ctx = new Context()
          await mountAgentLoopTestDependencies(ctx)
          for (const toolName of ['ask_user_question', 'read', 'write', 'edit'] as const) {
            if (ctx.tools.get(toolName) === undefined) {
              ctx.tools.register(defineTool({
                name: toolName,
                description: `stub ${toolName}`,
                parameters: { file_path: { type: 'string' } },
                output: { schema: { type: 'string' }, render: (_args, val) => [{ type: 'text', text: val }] },
                execute: () => Promise.resolve('INV_OK'),
              }))
            }
          }
          if (mountWebTools) {
            const fakeSearch: WebSearchProvider = {
              id: 'fake-search',
              available: () => true,
              search: () => Promise.resolve({
                query: 'q',
                sources: [{ title: 'T', url: 'https://example.com', snippet: 'S' }],
                truncated: false,
              }),
            }
            const fakeFetch: WebFetchProvider = {
              id: 'fake-fetch',
              available: () => true,
              fetch: () => Promise.resolve({
                url: 'https://example.com',
                finalUrl: 'https://example.com',
                statusCode: 200,
                contentType: 'text/plain',
                body: { kind: 'text', content: 'FETCH_BODY' },
                truncated: false,
              }),
            }
            await ctx.plugin(WebRuntime)
            ctx.web.registerSearchProvider(fakeSearch)
            ctx.web.registerFetchProvider(fakeFetch)
            await ctx.plugin(toolWeb)
          }
          ctx.llm.registerAdapter(['deepseek-official'], new InvariantReplyAdapter())
          await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
          await ctx.plugin(AgentLoop, { agents: [] })
          await ctx.plugin(Storage)
          await ctx.plugin(plugin, {
            tenantId,
            operatorIds: ['op-1'],
            stateDirectory: stateDir,
            cwd: wsDir,
            socketPath: join(root, sockName),
            resident: true,
            modelSelection: route,
            adminTls: {
              host: '127.0.0.1',
              port: 0,
              certPath: cert.certPath,
              keyPath: cert.keyPath,
              adminRegisterPath: registerPath,
              authorizedProjects: ['proj-a'],
              availableModelRoutes: [route],
              provisionedModelCredentialRefs: ['cred-1'],
              ingressRouteSocketPath: routeSocketPath,
            },
          })
          const addr = ctx.get('imAdminTlsAddress')
          const store = ctx.get('imCloudDeployment')
          const runtimeService = ctx.get('imRuntime')
          if (!addr || !store) throw new Error('resident did not expose imAdminTlsAddress / imCloudDeployment')
          let disposed = false
          return {
            addr,
            store,
            runtimeService,
            dispose: async () => {
              if (disposed) return
              disposed = true
              await ctx.fiber.dispose().catch(() => undefined)
            },
          }
        }

        const enrollAdmin = async (port: number, store: CloudDeploymentStore, isLegacyV4: boolean) => {
          const ClientCtor = isLegacyV4 ? v4Mod.RemoteResidentAdminClient : RemoteResidentAdminClient
          const cli = new ClientCtor({
            endpointUrl: `https://127.0.0.1:${port}`,
            caCertPem: cert.certPem,
            serverCertSha256: cert.sha256,
          })
          const kp = isLegacyV4 ? v4Mod.generateDeviceKeyPair() : generateDeviceKeyPair()
          const beg = await cli.beginFirstAdminEnrollment({
            memberId: `admin-${name}`,
            deviceLabel: `Dev ${name}`,
            publicKeyPem: kp.publicKeyPem,
          })
          await store.verifySshChallenge({
            tenantId,
            challengeId: beg.challengeId,
            nonce: beg.nonce,
            memberId: `admin-${name}`,
            deviceId: beg.deviceId,
            publicKeyFingerprint: kp.publicKeyFingerprint,
            verifiedSshPrincipal: `admin-${name}@host`,
            sshKeyKind: 'admin_personal',
          })
          const sig = isLegacyV4
            ? v4Mod.signDeviceProof(kp.privateKeyPem, beg.proofChallenge)
            : signDeviceProof(kp.privateKeyPem, beg.proofChallenge)
          const enr = await cli.completeFirstAdminEnrollment({
            enrollmentId: beg.enrollmentId,
            challengeId: beg.challengeId,
            signatureBase64: sig,
          })
          const caps = await cli.probeCapabilities()
          return { cli, caps, enr }
        }

        return { root, stateDir, empWs, cert, ingressSqlitePath, sqlitePath, startRoute, boot, enrollAdmin }
      }

      // -------------------------------------------------------------------------
      // 1. Finding 1.1i: Fresh v5 tenant ownership, manual backup lineage, and unknown-tenant refusal
      // -------------------------------------------------------------------------
      {
        const sharedIngress = join(workDir, 'ing-x.sqlite')
        const hA = await createTenantHarness('fa', 'tenant-a', sharedIngress)
        const hB = await createTenantHarness('fb', 'tenant-b', sharedIngress)

        // Fresh v5 tenant-a (never upgraded) initializes durable lineage on startup.
        let rA = await hA.startRoute()
        let bA = await hA.boot(runtimePlugin, 'v5-a-1.sock', true)
        await hA.enrollAdmin(bA.addr.port, bA.store, false)
        await bA.dispose()
        await rA.close()

        // Sibling tenant-b starts on v4, upgrades to v5 (producing verified v4 backup belonging to tenant-b).
        const rB = await hB.startRoute()
        const bB = await hB.boot(v4RuntimePlugin, 'v4-b-1.sock')
        await hB.enrollAdmin(bB.addr.port, bB.store, true)
        await bB.dispose()
        await rB.close()
        const bkpB = join(hB.root, 'bkp-b-v4')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: hB.sqlitePath, backupDir: bkpB, expectedTenantId: 'tenant-b' })

        // Cross-tenant rollback (tenant-b backup against fresh v5 tenant-a) MUST refuse with ZERO store/ingress mutation!
        const aBytesBefore = await readFile(hA.sqlitePath)
        const ingBytesBefore = await readFile(sharedIngress)
        await expect(recoverStoreForBinaryRollback({
          backupDir: bkpB,
          newerSqlitePath: hA.sqlitePath,
          outputSqlitePath: hA.sqlitePath,
          ingressSqlitePath: sharedIngress,
          targetSchemaVersion: 4,
        })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
        expect((await readFile(hA.sqlitePath)).equals(aBytesBefore)).toBe(true)
        expect((await readFile(sharedIngress)).equals(ingBytesBefore)).toBe(true)

        // Wrong expectedTenantId MUST refuse with ZERO mutation!
        const manualBkpA1 = join(hA.root, 'manual-bkp-a-1')
        await expect(createVerifiedStoreBackup({
          sqlitePath: hA.sqlitePath,
          backupDir: manualBkpA1,
          expectedTenantId: 'tenant-b',
          recordInLineage: true,
        })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
        expect((await readFile(hA.sqlitePath)).equals(aBytesBefore)).toBe(true)

        // Manual lineage-recorded backup on fresh v5 tenant-a succeeds and supports same-schema v5 rollback!
        const manualRes1 = await createVerifiedStoreBackup({
          sqlitePath: hA.sqlitePath,
          backupDir: manualBkpA1,
          expectedTenantId: 'tenant-a',
          recordInLineage: true,
        })
        expect(manualRes1.manifest.tenantId).toBe('tenant-a')
        expect(typeof manualRes1.manifest.storeInstanceId).toBe('string')

        // Taking a second manual backup retires manualBkpA1 so only manualBkpA2 is active.
        const manualBkpA2 = join(hA.root, 'manual-bkp-a-2')
        await createVerifiedStoreBackup({
          sqlitePath: hA.sqlitePath,
          backupDir: manualBkpA2,
          expectedTenantId: 'tenant-a',
          recordInLineage: true,
        })
        await expect(recoverStoreForBinaryRollback({
          backupDir: manualBkpA1,
          newerSqlitePath: hA.sqlitePath,
          outputSqlitePath: hA.sqlitePath,
          ingressSqlitePath: sharedIngress,
          targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION,
          expectedTenantId: 'tenant-a',
        })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })

        const manualRbOk = await recoverStoreForBinaryRollback({
          backupDir: manualBkpA2,
          newerSqlitePath: hA.sqlitePath,
          outputSqlitePath: hA.sqlitePath,
          ingressSqlitePath: sharedIngress,
          targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION,
          expectedTenantId: 'tenant-a',
        })
        expect(manualRbOk.restoredSchemaVersion).toBe(CLOUD_DEPLOYMENT_SCHEMA_VERSION)

        // Restart fresh v5 tenant-a after manual-backup rollback and verify store still belongs to tenant-a.
        rA = await hA.startRoute()
        bA = await hA.boot(runtimePlugin, 'v5-a-2.sock', true)
        expect(bA.store.currentActiveState().tenantId).toBe('tenant-a')
        await bA.dispose()
        await rA.close()
      }

      // -------------------------------------------------------------------------
      // 2. Finding 1.1j: Immutable publication identity scopes withdrawals (v5-advanced + v5-born + digest anti-revival)
      // -------------------------------------------------------------------------
      {
        const h = await createTenantHarness('sh', 'tenant-sh')
        let r = await h.startRoute()
        let b = await h.boot(v4RuntimePlugin, 'v4-sh-1.sock')
        const { enr, caps } = await h.enrollAdmin(b.addr.port, b.store, true)
        const adm4 = b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
        await b.store.setSharedPublishing(adm4, true)
        const dev4 = b.store.authenticateDeviceToken(enr.deviceToken)

        // Publish emp-adv at sourceRevision=1 on v4.
        const dAdv1 = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
          source: { kind: 'employee', profile: { id: 'emp-adv', name: 'Adv v1', responsibility: 'a1', instructions: 'a1', revision: 1 } },
          tenantId: 'tenant-sh', projectCode: 'proj-a', workspaceDir: h.empWs, selectedRelativePaths: ['guidelines.md'],
          guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-1',
          inventory: caps.capabilities, desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
        })
        const pubAdv1 = await b.store.publishSharedEmployee(
          dev4, dAdv1.manifest, Array.from(dAdv1.files.entries(), ([relativePath, content]) => ({ relativePath, content })),
        )
        await b.dispose()
        await r.close()

        // Cycle-1 upgrade v4 -> v5: advance emp-adv to sourceRevision=2 and withdraw; publish emp-born at sourceRevision=1 and withdraw.
        const bkp1 = join(h.root, 'bkp-sh-c1')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: h.sqlitePath, backupDir: bkp1, expectedTenantId: 'tenant-sh' })
        r = await h.startRoute()
        b = await h.boot(runtimePlugin, 'v5-sh-1.sock', true)
        const dev5 = b.store.authenticateDeviceToken(enr.deviceToken)
        const adm5 = b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
        const cli5 = new RemoteResidentAdminClient({
          endpointUrl: `https://127.0.0.1:${b.addr.port}`, caCertPem: h.cert.certPem, serverCertSha256: h.cert.sha256,
        })
        const inv5 = (await cli5.probeCapabilities()).capabilities
        await writeFile(join(h.empWs, 'guidelines.md'), '# Adv v2 withdrawn on v5\n')
        const dAdv2V5 = await deriveCloudReleaseFromLocalAuthoring({
          source: { kind: 'employee', profile: { id: 'emp-adv', name: 'Adv v2', responsibility: 'a2', instructions: 'a2', revision: 2 } },
          tenantId: 'tenant-sh', projectCode: 'proj-a', workspaceDir: h.empWs, selectedRelativePaths: ['guidelines.md'],
          guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-1',
          inventory: inv5, desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
        })
        const pubAdv2V5 = await b.store.publishSharedEmployee(
          dev5, dAdv2V5.manifest, Array.from(dAdv2V5.files.entries(), ([relativePath, content]) => ({ relativePath, content })),
        )
        await b.store.unpublishSharedEmployee(adm5, pubAdv1.employee.employeeId, pubAdv2V5.employee.revisionId)

        const dBorn1V5 = await deriveCloudReleaseFromLocalAuthoring({
          source: { kind: 'employee', profile: { id: 'emp-born', name: 'Born v1', responsibility: 'b1', instructions: 'b1', revision: 1 } },
          tenantId: 'tenant-sh', projectCode: 'proj-a', workspaceDir: h.empWs, selectedRelativePaths: ['guidelines.md'],
          guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-1',
          inventory: inv5, desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
        })
        const pubBorn1V5 = await b.store.publishSharedEmployee(
          dev5, dBorn1V5.manifest, Array.from(dBorn1V5.files.entries(), ([relativePath, content]) => ({ relativePath, content })),
        )
        await b.store.unpublishSharedEmployee(adm5, pubBorn1V5.employee.employeeId, pubBorn1V5.employee.revisionId)
        await b.dispose()
        await r.close()

        // Roll back Cycle-1 v5 -> v4: emp-adv (rev-1) MUST be withdrawn!
        const rbSh1 = await recoverStoreForBinaryRollback({
          backupDir: bkp1, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
          ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: 4, expectedTenantId: 'tenant-sh',
        })
        const withdrawnList = rbSh1.preservedRevocations.withdrawnSharedEmployees ?? []
        expect(withdrawnList.map(w => w.employeeId).sort()).toEqual(
          [pubAdv1.employee.employeeId, pubBorn1V5.employee.employeeId].sort(),
        )
        const born1Digest = withdrawnList
          .find(w => w.employeeId === pubBorn1V5.employee.employeeId)?.withdrawnManifestDigests?.[0]
        expect(born1Digest).toMatch(/^[0-9a-f]{64}$/)

        // Live v4 publishes CLEAN replacements at colliding sourceRevision=2 (emp-adv) and restarted sourceRevision=1 (emp-born).
        r = await h.startRoute()
        b = await h.boot(v4RuntimePlugin, 'v4-sh-2.sock')
        const dev4Live = b.store.authenticateDeviceToken(enr.deviceToken)
        expect(b.store.listSharedEmployees(dev4Live).employees).toEqual([])
        await writeFile(join(h.empWs, 'guidelines.md'), '# Clean Replacement On Live V4\n')
        const dAdvCleanV4 = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
          source: { kind: 'employee', profile: { id: 'emp-adv', name: 'Adv Clean', responsibility: 'c', instructions: 'c', revision: 2 } },
          tenantId: 'tenant-sh', projectCode: 'proj-a', workspaceDir: h.empWs, selectedRelativePaths: ['guidelines.md'],
          guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-1',
          inventory: caps.capabilities, desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
        })
        const pubAdvClean = await b.store.publishSharedEmployee(
          dev4Live, dAdvCleanV4.manifest, Array.from(dAdvCleanV4.files.entries(), ([relativePath, content]) => ({ relativePath, content })),
        )
        const dBornCleanV4 = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
          source: { kind: 'employee', profile: { id: 'emp-born', name: 'Born Clean', responsibility: 'c', instructions: 'c', revision: 1 } },
          tenantId: 'tenant-sh', projectCode: 'proj-a', workspaceDir: h.empWs, selectedRelativePaths: ['guidelines.md'],
          guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-1',
          inventory: caps.capabilities, desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
        })
        const pubBornClean = await b.store.publishSharedEmployee(
          dev4Live,
          dBornCleanV4.manifest,
          Array.from(dBornCleanV4.files.entries(), ([relativePath, content]) => ({ relativePath, content })),
        )
        await b.dispose()
        await r.close()

        // Cycle-2 v4 -> v5 upgrade: BOTH clean replacements MUST survive while withdrawn rev-1/rev-2/rev-3 stay blocked!
        const bkp2 = join(h.root, 'bkp-sh-c2')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: h.sqlitePath, backupDir: bkp2, expectedTenantId: 'tenant-sh' })
        r = await h.startRoute()
        b = await h.boot(runtimePlugin, 'v5-sh-2.sock', true)
        const dev5C2 = b.store.authenticateDeviceToken(enr.deviceToken)
        expect(b.store.listSharedEmployees(dev5C2).employees.map(e => e.employeeId).sort()).toEqual(
          [pubAdv1.employee.employeeId, pubBorn1V5.employee.employeeId].sort(),
        )
        expect(b.store.resolveSharedEmployee(dev5C2, pubAdv1.employee.employeeId, pubAdvClean.employee.revisionId).revisionId)
          .toBe(pubAdvClean.employee.revisionId)
        expect(b.store.resolveSharedEmployee(dev5C2, pubBorn1V5.employee.employeeId, pubBornClean.employee.revisionId).revisionId)
          .toBe(pubBornClean.employee.revisionId)
        expect(() => b.store.resolveSharedEmployee(dev5C2, pubAdv1.employee.employeeId, pubAdv1.employee.revisionId)).toThrow()
        await b.dispose()
        await r.close()

        // Verify manifestDigest anti-revival: a v4 entry reusing withdrawn manifestDigest under a fresh revisionId is withdrawn on upgrade!
        const rbSh2 = await recoverStoreForBinaryRollback({
          backupDir: bkp2, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
          ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: 4, expectedTenantId: 'tenant-sh',
        })
        expect(rbSh2.restoredSchemaVersion).toBe(4)
        {
          const db = new DatabaseSync(h.sqlitePath)
          const bornRow = JSON.parse(
            (db.prepare(`SELECT value FROM "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_shared_employees" WHERE key = ?`)
              .get(pubBorn1V5.employee.employeeId) as { value: string }).value,
          ) as { employee: { revisionId: string } }
          const revRow = JSON.parse(
            (db.prepare(`SELECT value FROM "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_revisions" WHERE key = ?`)
              .get(bornRow.employee.revisionId) as { value: string }).value,
          ) as Record<string, unknown>
          // Simulate republishing exact withdrawn manifestDigest under the new revision ID on v4.
          revRow.manifestDigest = born1Digest
          db.prepare(`UPDATE "u_${CLOUD_DEPLOYMENT_DOMAIN_NAME}_revisions" SET value = ? WHERE key = ?`)
            .run(JSON.stringify(revRow), bornRow.employee.revisionId)
          db.close()
        }
        const bkp3 = join(h.root, 'bkp-sh-c3')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: h.sqlitePath, backupDir: bkp3, expectedTenantId: 'tenant-sh' })
        r = await h.startRoute()
        b = await h.boot(runtimePlugin, 'v5-sh-3.sock', true)
        const dev5C3 = b.store.authenticateDeviceToken(enr.deviceToken)
        // emp-adv clean replacement still survives; emp-born with withdrawn digest is blocked!
        expect(b.store.listSharedEmployees(dev5C3).employees.map(e => e.employeeId)).toEqual([pubAdv1.employee.employeeId])
        await b.dispose()
        await r.close()
      }

      // -------------------------------------------------------------------------
      // 3. Finding 1.1k: Same-schema v5 -> v5 rollback preserves web suppression, audit, receipt, & disable-op idempotency
      // -------------------------------------------------------------------------
      {
        const h = await createTenantHarness('ss', 'tenant-cap')
        let r = await h.startRoute()
        let b = await h.boot(runtimePlugin, 'v5-cap-1.sock', true)
        const { cli, enr } = await h.enrollAdmin(b.addr.port, b.store, false)
        const adm = b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
        const chal = await b.store.beginParticipantVerification(adm, { appId: 'cli_inv', projectCode: 'proj-a', label: 'Alice' })
        await b.store.consumeParticipantVerificationChallenge({
          appId: 'cli_inv', tenantId: 'org_inv', chatId: 'oc_dm_alice', chatType: 'p2p',
          sender: alice, text: chal.code, eventId: 'ev-cap-1',
        })
        await b.store.confirmParticipantGrant(adm, { challengeId: chal.challenge.challengeId })
        const inv = (await cli.probeCapabilities()).capabilities
        const readiness = await b.store.resolveWebReadiness()
        const dV3 = await deriveCloudReleaseFromLocalAuthoring({
          source: { kind: 'employee', profile: { id: 'emp-web', name: 'Web Emp', responsibility: 'w', instructions: 'w', revision: 1 } },
          tenantId: 'tenant-cap', projectCode: 'proj-a', workspaceDir: h.empWs, selectedRelativePaths: ['guidelines.md'],
          guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-1',
          inventory: inv, ...(readiness !== undefined ? { webReadiness: readiness } : {}),
          webGrants: { private: { search: true, fetch: true }, group: { search: true, fetch: false } },
          desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
        })
        const sub1 = await cli.submitPublicationRequest(enr.deviceToken, { submissionRequestId: 'sub-inv-1', manifest: dV3.manifest, files: dV3.files })
        await cli.decidePublicationRequest(enr.adminSession.sessionToken, {
          requestId: sub1.request.requestId, decision: 'approve', expectedCandidateRevisionId: sub1.request.candidateRevisionId,
          expectedManifestDigest: sub1.request.manifestDigest, expectedAudienceDigest: sub1.request.requestedAudienceDigest,
          expectedAudienceScope: sub1.request.audienceScope, autoActivate: true, enableIngress: true,
        })
        const rev1Id = sub1.request.candidateRevisionId
        const preBkpDelivKey = JSON.stringify(['feishu', 'cli_inv', 'org_inv', 'oc_dm_alice', 'ou_alice_inv', 'msg_pre_1', 'open_id', 'p2p'])
        await b.store.pinDeliveryForAdmission(preBkpDelivKey, undefined, { requesterDmChatId: 'oc_dm_alice' })
        await b.dispose()
        await r.close()

        // Take same-schema v5 point-upgrade backup, then on v5.1 execute web_fetch, disable web_fetch, and suppress preBkpDelivKey!
        const bkpV5 = join(h.root, 'bkp-v5-point')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: h.sqlitePath, backupDir: bkpV5, expectedTenantId: 'tenant-cap' })
        r = await h.startRoute()
        b = await h.boot(runtimePlugin, 'v5-cap-2.sock', true)
        const adm51 = b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
        const reserved = await b.store.reserveWebDispatch({
          deliveryKey: preBkpDelivKey, taskId: 'task-pre-1', revisionId: rev1Id, generation: 1,
          projectCode: 'proj-a', employeeId: 'emp-web', actor: 'feishu:cli_inv:org_inv:open_id:ou_alice_inv',
          audience: 'private', capability: 'web_fetch', audienceScope: 'narrow',
          destination: 'oc_dm_alice', boundGroupChatId: null,
          identity: {
            provider: 'feishu', appId: 'cli_inv', tenantId: 'org_inv', chatId: 'oc_dm_alice',
            chatType: 'p2p', senderId: 'ou_alice_inv', senderFamily: 'open_id',
          },
          hasStaticTaskAuthorityGrant: false,
        })
        expect(reserved.allowed).toBe(true)
        const disFetch = await b.store.disableEmployeeCapability(adm51, {
          employeeId: 'emp-web', capability: 'web_fetch', audience: 'private',
          expectedAuthorizationSeq: b.store.currentAuthorizationSeq(),
          operationId: 'op-v51-stop-fetch', reason: 'stop fetch on v5.1',
        })
        const preRbRecheck = await b.store.recheckContributedWebCapabilitiesForDelivery({
          deliveryKey: preBkpDelivKey, revisionId: rev1Id, employeeId: 'emp-web', audience: 'private',
        })
        expect(preRbRecheck.allowed).toBe(false)
        await b.dispose()
        await r.close()

        // Same-schema v5.1 -> v5.0 rollback Run #1 + Run #2 (explicit ingress) + Run #3 (omitted ingress)
        const rb1 = await recoverStoreForBinaryRollback({
          backupDir: bkpV5, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
          ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION, expectedTenantId: 'tenant-cap',
        })
        const rb2 = await recoverStoreForBinaryRollback({
          backupDir: bkpV5, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
          ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION, expectedTenantId: 'tenant-cap',
        })
        const rb3 = await recoverStoreForBinaryRollback({
          backupDir: bkpV5, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
          targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION, expectedTenantId: 'tenant-cap',
        })
        expect(rb2.preservedRevocations).toEqual(rb1.preservedRevocations)
        expect(rb3.preservedRevocations).toEqual(rb1.preservedRevocations)

        // Boot rolled-back v5.0: verify suppression, audit settlement, authorizeResult deny, idempotent op replay, & OPERATION_CONFLICT!
        r = await h.startRoute()
        b = await h.boot(runtimePlugin, 'v5-cap-3.sock', true)
        expect(b.store.getPinnedDelivery(preBkpDelivKey)?.webCapabilityRevoked).toBe(true)
        const postRbRecheck = await b.store.recheckContributedWebCapabilitiesForDelivery({
          deliveryKey: preBkpDelivKey, revisionId: rev1Id, employeeId: 'emp-web', audience: 'private',
        })
        expect(postRbRecheck).toMatchObject({ allowed: false, revokedCapabilities: ['web_fetch'] })
        if (b.runtimeService !== undefined) {
          const authRes = await b.runtimeService.handleAuthorizeResult({
            id: 'auth-post-rb', type: 'authorize_result', deliveryKey: preBkpDelivKey, sessionId: null,
          })
          expect(authRes).toMatchObject({ decision: 'deny' })
        }
        const adm50 = b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
        const idempReplay = await b.store.disableEmployeeCapability(adm50, {
          employeeId: 'emp-web', capability: 'web_fetch', audience: 'private',
          expectedAuthorizationSeq: disFetch.authorizationSeq - 1,
          operationId: 'op-v51-stop-fetch', reason: 'stop fetch on v5.1',
        })
        expect(idempReplay.idempotentReplay).toBe(true)
        await expect(b.store.disableEmployeeCapability(adm50, {
          employeeId: 'emp-web', capability: 'web_search', audience: 'private',
          expectedAuthorizationSeq: disFetch.authorizationSeq,
          operationId: 'op-v51-stop-fetch', reason: 'conflicting params',
        })).rejects.toMatchObject({ code: 'OPERATION_CONFLICT' })
        await b.dispose()
        await r.close()
      }

      // -------------------------------------------------------------------------
      // 4. Finding 1.1l: Multi-tenant shared ingress-routes.sqlite retry isolation (explicit & omitted ingress)
      // -------------------------------------------------------------------------
      {
        const sharedIngress = join(workDir, 'ing-m.sqlite')
        const hA = await createTenantHarness('ma', 'tenant-a', sharedIngress)
        const hB = await createTenantHarness('mb', 'tenant-b', sharedIngress)

        const rA = await hA.startRoute()
        const bA = await hA.boot(v4RuntimePlugin, 'v4-ma-1.sock')
        await hA.enrollAdmin(bA.addr.port, bA.store, true)
        await bA.dispose()
        await rA.close()

        const rB = await hB.startRoute()
        const bB = await hB.boot(v4RuntimePlugin, 'v4-mb-1.sock')
        await hB.enrollAdmin(bB.addr.port, bB.store, true)
        await bB.dispose()
        await rB.close()

        const bkpA = join(hA.root, 'bkp-ma-v4')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: hA.sqlitePath, backupDir: bkpA, expectedTenantId: 'tenant-a' })

        // Tenant A rollback Run #1 with shared ingress
        await recoverStoreForBinaryRollback({
          backupDir: bkpA, newerSqlitePath: hA.sqlitePath, outputSqlitePath: hA.sqlitePath,
          ingressSqlitePath: sharedIngress, targetSchemaVersion: 4, expectedTenantId: 'tenant-a',
        })

        // Sibling tenant-b mutates active_routes['tenant-b'] and adds a prepared_requests row for tenant-b!
        {
          const idb = new DatabaseSync(sharedIngress)
          const bRoute = JSON.parse(
            (idb.prepare('SELECT value FROM "u_im_ingress_deployment_routes_active_routes" WHERE key = ?').get('tenant-b') as {
              value: string
            }).value,
          ) as Record<string, unknown>
          bRoute.inFlightDeliveryGenerations = { 'deliv-sibling-b-1': 0 }
          idb.prepare('UPDATE "u_im_ingress_deployment_routes_active_routes" SET value = ? WHERE key = ?')
            .run(JSON.stringify(bRoute), 'tenant-b')
          idb.prepare('INSERT INTO "u_im_ingress_deployment_routes_prepared_requests" (key, value) VALUES (?, ?)')
            .run('prep-b-1', JSON.stringify({
              requestId: 'prep-b-1', tenantId: 'tenant-b', revisionId: 'rev-0', generation: 0,
              ingressEnabled: false, groupRoute: null, preparedAt: '2026-12-14T12:00:00.000Z', committedAt: null,
            }))
          idb.close()
        }

        // Tenant A safe retries (BOTH explicit ingress AND omitted ingress) MUST succeed AND leave sibling tenant-b untouched!
        await expect(recoverStoreForBinaryRollback({
          backupDir: bkpA, newerSqlitePath: hA.sqlitePath, outputSqlitePath: hA.sqlitePath,
          ingressSqlitePath: sharedIngress, targetSchemaVersion: 4, expectedTenantId: 'tenant-a',
        })).resolves.toMatchObject({ restoredSchemaVersion: 4 })
        await expect(recoverStoreForBinaryRollback({
          backupDir: bkpA, newerSqlitePath: hA.sqlitePath, outputSqlitePath: hA.sqlitePath,
          targetSchemaVersion: 4, expectedTenantId: 'tenant-a',
        })).resolves.toMatchObject({ restoredSchemaVersion: 4 })
        {
          const idb = new DatabaseSync(sharedIngress, { readOnly: true })
          const bRouteAfter = JSON.parse(
            (idb.prepare('SELECT value FROM "u_im_ingress_deployment_routes_active_routes" WHERE key = ?').get('tenant-b') as {
              value: string
            }).value,
          ) as { inFlightDeliveryGenerations: Record<string, number> }
          const bPrepAfter = idb.prepare('SELECT key FROM "u_im_ingress_deployment_routes_prepared_requests" WHERE key = ?')
            .get('prep-b-1')
          idb.close()
          expect(bRouteAfter.inFlightDeliveryGenerations).toEqual({ 'deliv-sibling-b-1': 0 })
          expect(bPrepAfter).toBeDefined()
        }

        // Target tenant-a divergence in shared ingress MUST refuse BOTH explicit AND omitted retries with ZERO mutation!
        {
          const idb = new DatabaseSync(sharedIngress)
          const aRoute = JSON.parse(
            (idb.prepare('SELECT value FROM "u_im_ingress_deployment_routes_active_routes" WHERE key = ?').get('tenant-a') as {
              value: string
            }).value,
          ) as Record<string, unknown>
          aRoute.inFlightDeliveryGenerations = { 'deliv-target-a-live': 0 }
          idb.prepare('UPDATE "u_im_ingress_deployment_routes_active_routes" SET value = ? WHERE key = ?')
            .run(JSON.stringify(aRoute), 'tenant-a')
          idb.close()
        }
        const aDbBefore = await readFile(hA.sqlitePath)
        const sharedIngBefore = await readFile(sharedIngress)
        await expect(recoverStoreForBinaryRollback({
          backupDir: bkpA, newerSqlitePath: hA.sqlitePath, outputSqlitePath: hA.sqlitePath,
          ingressSqlitePath: sharedIngress, targetSchemaVersion: 4, expectedTenantId: 'tenant-a',
        })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
        await expect(recoverStoreForBinaryRollback({
          backupDir: bkpA, newerSqlitePath: hA.sqlitePath, outputSqlitePath: hA.sqlitePath,
          targetSchemaVersion: 4, expectedTenantId: 'tenant-a',
        })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
        expect((await readFile(hA.sqlitePath)).equals(aDbBefore)).toBe(true)
        expect((await readFile(sharedIngress)).equals(sharedIngBefore)).toBe(true)
      }
    } finally {
      await rm(workDir, { recursive: true, force: true })
    }
  }, 180_000)

  it('prevents withdrawn shared publication resurrection after pre-rollback replacement, preserves post-backup delivery denial/settlement on v4 and v5, and isolates out-of-place recovery', async () => {
    const workDir = await realpath(await mkdtemp(join('/tmp', 'dsh-pa-cons-')))
    try {
      const { mod: v4Mod, runtimePlugin: v4RuntimePlugin } = await loadLegacyV4ImFeishu(workDir)
      const route = { provider: 'deepseek-official', model: 'deepseek-chat' }
      const alice: VerifiedPerson = {
        provider: 'feishu',
        appId: 'cli_cons',
        tenantId: 'org_cons',
        family: 'open_id',
        value: 'ou_alice_cons',
      }
      class ConsistencyReplyAdapter extends LlmAdapter {
        async *stream(): AsyncIterable<StreamChunk> {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: 'CONSISTENCY_OK' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'CONSISTENCY_OK' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }

      const createHarness = async (name: string, tenantId: string) => {
        const root = join(workDir, name)
        const stateDir = join(root, 'st')
        const wsDir = join(root, 'ws')
        const empWs = join(root, 'ew')
        const sessionsDir = join(root, 'ss')
        await mkdir(stateDir, { recursive: true, mode: 0o700 })
        await mkdir(wsDir, { recursive: true, mode: 0o700 })
        await mkdir(empWs, { recursive: true, mode: 0o700 })
        await mkdir(sessionsDir, { recursive: true, mode: 0o700 })
        await chmod(stateDir, 0o700)
        await chmod(wsDir, 0o700)
        await writeFile(join(empWs, 'guidelines.md'), `# Guidelines ${name}\n`)
        const cert = await generateSelfSignedCert(root)
        const registerPath = join(root, 'reg.json')
        await initAdminRegister({
          registerPath,
          tenantId,
          organizationName: `Org ${name}`,
          firstAdmin: {
            memberId: `admin-${name}`,
            displayName: `Admin ${name}`,
            sshPrincipal: `admin-${name}@host`,
            authorizedProjects: ['proj-a'],
          },
          hostActor: 'it-root',
        })
        const ingressSqlitePath = join(root, 'ir.sqlite')
        const routeSocketPath = join(root, 'ir.sock')
        const sqlitePath = join(stateDir, 'tenant-runtime.sqlite')

        const startRoute = async () => {
          const rCtx = new Context()
          await rCtx.plugin(Storage)
          const rSql = new SqliteStorageBackend({ path: ingressSqlitePath, journalMode: 'wal' })
          const rSqlKey = `sqlite:cons-r-${randomUUID().slice(0, 8)}`
          const unreg = rCtx.storage.backend.register(rSqlKey, rSql)
          const fac = new DomainFacility(rCtx, { backend: rSqlKey, routes: {} })
          const dom = await fac.open(ingressDeploymentRouteDomainSpec)
          const rStore = new IngressDeploymentRouteStore(dom)
          rStore.setDmBindingHooks({
            activateParticipantDmBinding: () => Promise.resolve({ status: 'activated', bindingKey: `bind-${tenantId}` }),
            revokeParticipantDmBinding: () => Promise.resolve({ revoked: true }),
          })
          await rStore.ensureTenantSeed({ tenantId, revisionId: 'rev-0', ingressEnabled: false })
          const srv = new IngressRouteIpcServer(routeSocketPath, tenantId, rStore)
          await srv.listen()
          return {
            close: async () => {
              await srv.close().catch(() => undefined)
              await fac.closeAll().catch(() => undefined)
              await rSql.close().catch(() => undefined)
              unreg()
              await rCtx.fiber.dispose().catch(() => undefined)
            },
          }
        }

        const boot = async (plugin: typeof runtimePlugin, sockName: string, mountWebTools = false) => {
          const ctx = new Context()
          await mountAgentLoopTestDependencies(ctx)
          for (const toolName of ['ask_user_question', 'read', 'write', 'edit'] as const) {
            if (ctx.tools.get(toolName) === undefined) {
              ctx.tools.register(defineTool({
                name: toolName,
                description: `stub ${toolName}`,
                parameters: { file_path: { type: 'string' } },
                output: { schema: { type: 'string' }, render: (_args, val) => [{ type: 'text', text: val }] },
                execute: () => Promise.resolve('CONS_OK'),
              }))
            }
          }
          if (mountWebTools) {
            const fakeSearch: WebSearchProvider = {
              id: 'fake-search',
              available: () => true,
              search: () => Promise.resolve({
                query: 'q',
                sources: [{ title: 'T', url: 'https://example.com', snippet: 'S' }],
                truncated: false,
              }),
            }
            const fakeFetch: WebFetchProvider = {
              id: 'fake-fetch',
              available: () => true,
              fetch: () => Promise.resolve({
                url: 'https://example.com',
                finalUrl: 'https://example.com',
                statusCode: 200,
                contentType: 'text/plain',
                body: { kind: 'text', content: 'FETCH_BODY' },
                truncated: false,
              }),
            }
            await ctx.plugin(WebRuntime)
            ctx.web.registerSearchProvider(fakeSearch)
            ctx.web.registerFetchProvider(fakeFetch)
            await ctx.plugin(toolWeb)
          }
          ctx.llm.registerAdapter(['deepseek-official'], new ConsistencyReplyAdapter())
          await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
          await ctx.plugin(AgentLoop, { agents: [] })
          await ctx.plugin(Storage)
          await ctx.plugin(plugin, {
            tenantId,
            operatorIds: ['op-1'],
            stateDirectory: stateDir,
            cwd: wsDir,
            socketPath: join(root, sockName),
            resident: true,
            modelSelection: route,
            adminTls: {
              host: '127.0.0.1',
              port: 0,
              certPath: cert.certPath,
              keyPath: cert.keyPath,
              adminRegisterPath: registerPath,
              authorizedProjects: ['proj-a'],
              availableModelRoutes: [route],
              provisionedModelCredentialRefs: ['cred-1'],
              ingressRouteSocketPath: routeSocketPath,
            },
          })
          const addr = ctx.get('imAdminTlsAddress')
          const store = ctx.get('imCloudDeployment')
          const runtimeService = ctx.get('imRuntime')
          if (!addr || !store) throw new Error('resident did not expose imAdminTlsAddress / imCloudDeployment')
          let disposed = false
          return {
            addr,
            store,
            runtimeService,
            dispose: async () => {
              if (disposed) return
              disposed = true
              await ctx.fiber.dispose().catch(() => undefined)
            },
          }
        }

        const enrollAdmin = async (
          port: number,
          store: CloudDeploymentStore,
          isLegacyV4: boolean,
          memberId = `admin-${name}`,
        ) => {
          const ClientCtor = isLegacyV4 ? v4Mod.RemoteResidentAdminClient : RemoteResidentAdminClient
          const cli = new ClientCtor({
            endpointUrl: `https://127.0.0.1:${port}`,
            caCertPem: cert.certPem,
            serverCertSha256: cert.sha256,
          })
          const kp = isLegacyV4 ? v4Mod.generateDeviceKeyPair() : generateDeviceKeyPair()
          const beg = await cli.beginFirstAdminEnrollment({
            memberId,
            deviceLabel: `Dev ${name}`,
            publicKeyPem: kp.publicKeyPem,
          })
          await store.verifySshChallenge({
            tenantId,
            challengeId: beg.challengeId,
            nonce: beg.nonce,
            memberId,
            deviceId: beg.deviceId,
            publicKeyFingerprint: kp.publicKeyFingerprint,
            verifiedSshPrincipal: `${memberId}@host`,
            sshKeyKind: 'admin_personal',
          })
          const sig = isLegacyV4
            ? v4Mod.signDeviceProof(kp.privateKeyPem, beg.proofChallenge)
            : signDeviceProof(kp.privateKeyPem, beg.proofChallenge)
          const enr = await cli.completeFirstAdminEnrollment({
            enrollmentId: beg.enrollmentId,
            challengeId: beg.challengeId,
            signatureBase64: sig,
          })
          const caps = await cli.probeCapabilities()
          return { cli, caps, enr }
        }

        return { root, stateDir, empWs, cert, ingressSqlitePath, sqlitePath, startRoute, boot, enrollAdmin }
      }

      // -----------------------------------------------------------------------
      // 1. Finding 1.1m: Pre-backup shared revision withdrawn and replaced on v5 before rollback
      //    never resurrects on rolled-back v4/v5.0 or after Cycle-2 v4 -> v5 re-upgrade, while
      //    unrelated and updated-without-withdrawal controls + authorized replacements survive.
      // -----------------------------------------------------------------------
      {
        const h = await createHarness('wtr', 'tenant-wtr')
        let r = await h.startRoute()
        let b = await h.boot(v4RuntimePlugin, 'v4-1.sock')
        const { enr, caps } = await h.enrollAdmin(b.addr.port, b.store, true)
        const adm4 = b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
        await b.store.setSharedPublishing(adm4, true)
        const dev4 = b.store.authenticateDeviceToken(enr.deviceToken)

        const publishOnV4 = async (id: string, label: string, revision: number) => {
          const derived = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
            source: { kind: 'employee', profile: { id, name: label, responsibility: label, instructions: label, revision } },
            tenantId: 'tenant-wtr',
            projectCode: 'proj-a',
            workspaceDir: h.empWs,
            selectedRelativePaths: ['guidelines.md'],
            guidelinesFile: 'guidelines.md',
            defaultModelRoute: route,
            defaultModelCredentialRef: 'cred-1',
            inventory: caps.capabilities,
            desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
          })
          return b.store.publishSharedEmployee(
            dev4,
            derived.manifest,
            Array.from(derived.files.entries(), ([relativePath, content]) => ({ relativePath, content })),
          )
        }
        const pubWtr1 = await publishOnV4('emp-wtr', 'WTR v1 BAD', 1)
        const pubUnrel = await publishOnV4('emp-unrel', 'Unrelated v1', 1)
        const pubUpd1 = await publishOnV4('emp-upd', 'Updated NoWithdraw v1', 1)
        await b.dispose()
        await r.close()

        // Cycle 1 upgrade v4 -> v5
        const bkp1 = join(h.root, 'bkp-1')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: h.sqlitePath, backupDir: bkp1, expectedTenantId: 'tenant-wtr' })

        // On v5: withdraw emp-wtr rev-1 AND replace with rev-2 BEFORE rollback; update emp-upd WITHOUT withdrawal.
        r = await h.startRoute()
        b = await h.boot(runtimePlugin, 'v5-1.sock', true)
        const adm5 = b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
        const dev5 = b.store.authenticateDeviceToken(enr.deviceToken)
        const cli5 = new RemoteResidentAdminClient({
          endpointUrl: `https://127.0.0.1:${b.addr.port}`, caCertPem: h.cert.certPem, serverCertSha256: h.cert.sha256,
        })
        const inv5 = (await cli5.probeCapabilities()).capabilities
        await b.store.unpublishSharedEmployee(adm5, pubWtr1.employee.employeeId, pubWtr1.employee.revisionId)
        await writeFile(join(h.empWs, 'guidelines.md'), '# V5 Safe Replacement\n')
        const dWtr2 = await deriveCloudReleaseFromLocalAuthoring({
          source: { kind: 'employee', profile: { id: 'emp-wtr', name: 'WTR v2 SAFE', responsibility: 'safe', instructions: 'safe', revision: 2 } },
          tenantId: 'tenant-wtr', projectCode: 'proj-a', workspaceDir: h.empWs, selectedRelativePaths: ['guidelines.md'],
          guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-1',
          inventory: inv5, desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
        })
        await b.store.publishSharedEmployee(
          dev5, dWtr2.manifest, Array.from(dWtr2.files.entries(), ([relativePath, content]) => ({ relativePath, content })),
        )
        const dUpd2 = await deriveCloudReleaseFromLocalAuthoring({
          source: { kind: 'employee', profile: { id: 'emp-upd', name: 'Updated NoWithdraw v2', responsibility: 'u2', instructions: 'u2', revision: 2 } },
          tenantId: 'tenant-wtr', projectCode: 'proj-a', workspaceDir: h.empWs, selectedRelativePaths: ['guidelines.md'],
          guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-1',
          inventory: inv5, desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
        })
        await b.store.publishSharedEmployee(
          dev5, dUpd2.manifest, Array.from(dUpd2.files.entries(), ([relativePath, content]) => ({ relativePath, content })),
        )
        await b.dispose()
        await r.close()

        // Rollback v5 -> v4 Run #1 + idempotent retry Run #2
        const rb1 = await recoverStoreForBinaryRollback({
          backupDir: bkp1, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
          ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: 4, expectedTenantId: 'tenant-wtr',
        })
        const rb2 = await recoverStoreForBinaryRollback({
          backupDir: bkp1, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
          ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: 4, expectedTenantId: 'tenant-wtr',
        })
        expect(rb2.preservedRevocations).toEqual(rb1.preservedRevocations)

        // Boot rolled-back legacy v4: emp-wtr rev-1 stays withdrawn; emp-unrel and emp-upd stay active!
        r = await h.startRoute()
        b = await h.boot(v4RuntimePlugin, 'v4-2.sock')
        const dev4After = b.store.authenticateDeviceToken(enr.deviceToken)
        expect(b.store.listSharedEmployees(dev4After).employees.map(e => e.employeeId).sort()).toEqual(
          [pubUnrel.employee.employeeId, pubUpd1.employee.employeeId].sort(),
        )
        expect(() => b.store.resolveSharedEmployee(dev4After, pubWtr1.employee.employeeId, pubWtr1.employee.revisionId)).toThrow()

        // Publish authorized clean replacement for emp-wtr on live v4
        await writeFile(join(h.empWs, 'guidelines.md'), '# Clean V4 Replacement\n')
        const dWtrCleanV4 = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
          source: { kind: 'employee', profile: { id: 'emp-wtr', name: 'WTR Clean V4', responsibility: 'clean', instructions: 'clean', revision: 2 } },
          tenantId: 'tenant-wtr', projectCode: 'proj-a', workspaceDir: h.empWs, selectedRelativePaths: ['guidelines.md'],
          guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-1',
          inventory: caps.capabilities, desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
        })
        const pubWtrCleanV4 = await b.store.publishSharedEmployee(
          dev4After,
          dWtrCleanV4.manifest,
          Array.from(dWtrCleanV4.files.entries(), ([relativePath, content]) => ({ relativePath, content })),
        )
        await b.dispose()
        await r.close()

        // Re-upgrade v4 -> Cycle-2 v5: withdrawn rev-1 remains unresolvable while clean replacement + controls survive!
        const bkp2 = join(h.root, 'bkp-2')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: h.sqlitePath, backupDir: bkp2, expectedTenantId: 'tenant-wtr' })
        r = await h.startRoute()
        b = await h.boot(runtimePlugin, 'v5-2.sock', true)
        const dev5C2 = b.store.authenticateDeviceToken(enr.deviceToken)
        expect(b.store.listSharedEmployees(dev5C2).employees.map(e => e.employeeId).sort()).toEqual(
          [pubUnrel.employee.employeeId, pubUpd1.employee.employeeId, pubWtr1.employee.employeeId].sort(),
        )
        expect(b.store.resolveSharedEmployee(dev5C2, pubWtr1.employee.employeeId, pubWtrCleanV4.employee.revisionId).revisionId)
          .toBe(pubWtrCleanV4.employee.revisionId)
        expect(() => b.store.resolveSharedEmployee(dev5C2, pubWtr1.employee.employeeId, pubWtr1.employee.revisionId)).toThrow()

        // Also test same-schema v5.1 -> v5.0 withdrawal + replacement: pre-backup emp-unrel rev MUST NOT resurrect on v5.0!
        const adm5C2 = b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
        const cli5C2 = new RemoteResidentAdminClient({
          endpointUrl: `https://127.0.0.1:${b.addr.port}`, caCertPem: h.cert.certPem, serverCertSha256: h.cert.sha256,
        })
        const inv5C2 = (await cli5C2.probeCapabilities()).capabilities
        await b.dispose()
        await r.close()
        const bkpV5Same = join(h.root, 'bkp-v5-same')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: h.sqlitePath, backupDir: bkpV5Same, expectedTenantId: 'tenant-wtr' })
        r = await h.startRoute()
        b = await h.boot(runtimePlugin, 'v5-3.sock', true)
        const adm5P = b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
        const dev5P = b.store.authenticateDeviceToken(enr.deviceToken)
        await b.store.unpublishSharedEmployee(adm5P, pubUnrel.employee.employeeId, pubUnrel.employee.revisionId)
        await writeFile(join(h.empWs, 'guidelines.md'), '# Unrel v2 on v5.1\n')
        const dUnrel2 = await deriveCloudReleaseFromLocalAuthoring({
          source: { kind: 'employee', profile: { id: 'emp-unrel', name: 'Unrel v2', responsibility: 'u2', instructions: 'u2', revision: 2 } },
          tenantId: 'tenant-wtr', projectCode: 'proj-a', workspaceDir: h.empWs, selectedRelativePaths: ['guidelines.md'],
          guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-1',
          inventory: inv5C2, desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
        })
        await b.store.publishSharedEmployee(
          dev5P, dUnrel2.manifest, Array.from(dUnrel2.files.entries(), ([relativePath, content]) => ({ relativePath, content })),
        )
        void adm5C2
        await b.dispose()
        await r.close()

        await recoverStoreForBinaryRollback({
          backupDir: bkpV5Same, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
          ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION, expectedTenantId: 'tenant-wtr',
        })
        r = await h.startRoute()
        b = await h.boot(runtimePlugin, 'v5-4.sock', true)
        const dev5AfterSame = b.store.authenticateDeviceToken(enr.deviceToken)
        expect(() => b.store.resolveSharedEmployee(dev5AfterSame, pubUnrel.employee.employeeId, pubUnrel.employee.revisionId)).toThrow()
        expect(b.store.listSharedEmployees(dev5AfterSame).employees.map(e => e.employeeId).sort()).toEqual(
          [pubUpd1.employee.employeeId, pubWtr1.employee.employeeId].sort(),
        )
        await b.dispose()
        await r.close()
      }

      // -----------------------------------------------------------------------
      // 2. Finding 1.1n: Post-backup deliveries (suppressed, unchecked-web, sent, uncertain, unpinned)
      //    remain denied/uncertain on BOTH rolled-back v5.0 AND unmodified legacy v4 while unaffected
      //    permitted deliveries continue returning allow.
      // -----------------------------------------------------------------------
      {
        const h = await createHarness('postdel', 'tenant-pd')
        let r = await h.startRoute()
        let b = await h.boot(runtimePlugin, 'v5-pd-1.sock', true)
        const { cli, enr } = await h.enrollAdmin(b.addr.port, b.store, false)
        const adm = b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
        const chal = await b.store.beginParticipantVerification(adm, { appId: 'cli_cons', projectCode: 'proj-a', label: 'Alice' })
        await b.store.consumeParticipantVerificationChallenge({
          appId: 'cli_cons', tenantId: 'org_cons', chatId: 'oc_dm_alice', chatType: 'p2p',
          sender: alice, text: chal.code, eventId: 'ev-pd-1',
        })
        await b.store.confirmParticipantGrant(adm, { challengeId: chal.challenge.challengeId })

        const inv = (await cli.probeCapabilities()).capabilities
        const readiness = await b.store.resolveWebReadiness()
        const dV3 = await deriveCloudReleaseFromLocalAuthoring({
          source: { kind: 'employee', profile: { id: 'emp-pd', name: 'PD Emp', responsibility: 'w', instructions: 'w', revision: 1 } },
          tenantId: 'tenant-pd', projectCode: 'proj-a', workspaceDir: h.empWs, selectedRelativePaths: ['guidelines.md'],
          guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-1',
          inventory: inv, ...(readiness !== undefined ? { webReadiness: readiness } : {}),
          webGrants: { private: { search: true, fetch: true }, group: { search: false, fetch: false } },
          desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
        })
        const sub1 = await cli.submitPublicationRequest(enr.deviceToken, { submissionRequestId: 'sub-pd-1', manifest: dV3.manifest, files: dV3.files })
        await cli.decidePublicationRequest(enr.adminSession.sessionToken, {
          requestId: sub1.request.requestId, decision: 'approve', expectedCandidateRevisionId: sub1.request.candidateRevisionId,
          expectedManifestDigest: sub1.request.manifestDigest, expectedAudienceDigest: sub1.request.requestedAudienceDigest,
          expectedAudienceScope: sub1.request.audienceScope, autoActivate: true, enableIngress: true,
        })
        const rev1Id = sub1.request.candidateRevisionId
        const mkKey = (msgId: string) => JSON.stringify(['feishu', 'cli_cons', 'org_cons', 'oc_dm_alice', 'ou_alice_cons', msgId, 'open_id', 'p2p'])
        const allowedPreKey = mkKey('msg_pre_allowed')
        await b.store.pinDeliveryForAdmission(allowedPreKey, undefined, { requesterDmChatId: 'oc_dm_alice' })
        await b.dispose()
        await r.close()

        // Same-schema v5 point-upgrade backup BEFORE admitting post-backup deliveries
        const bkpV5 = join(h.root, 'bkp-pd-v5')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: h.sqlitePath, backupDir: bkpV5, expectedTenantId: 'tenant-pd' })

        r = await h.startRoute()
        b = await h.boot(runtimePlugin, 'v5-pd-2.sock', true)
        const adm51 = b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
        const postSuppressedKey = mkKey('msg_post_sup')
        const postUncheckedWebKey = mkKey('msg_post_unchecked')
        const postSentKey = mkKey('msg_post_sent')
        const postUnknownKey = mkKey('msg_post_unknown')
        const orphanUnpinnedKey = mkKey('msg_orphan_unpinned')
        for (const k of [postSuppressedKey, postUncheckedWebKey, postSentKey, postUnknownKey]) {
          await b.store.pinDeliveryForAdmission(k, undefined, { requesterDmChatId: 'oc_dm_alice' })
        }
        await b.store.recordPinnedDeliveryOutcome(postSentKey, 'result', 'confirmed', { messageId: 'om_sent_1', destination: 'oc_dm_alice' })
        await b.store.recordPinnedDeliveryOutcome(postUnknownKey, 'result', 'lost')

        for (const [dKey, tId] of [[postSuppressedKey, 'task-sup'], [postUncheckedWebKey, 'task-unchk']] as const) {
          const disp = await b.store.reserveWebDispatch({
            deliveryKey: dKey, taskId: tId, revisionId: rev1Id, generation: 1,
            projectCode: 'proj-a', employeeId: 'emp-pd', actor: 'feishu:cli_cons:org_cons:open_id:ou_alice_cons',
            audience: 'private', capability: 'web_fetch', audienceScope: 'narrow',
            destination: 'oc_dm_alice', boundGroupChatId: null,
            identity: {
              provider: 'feishu', appId: 'cli_cons', tenantId: 'org_cons', chatId: 'oc_dm_alice',
              chatType: 'p2p', senderId: 'ou_alice_cons', senderFamily: 'open_id',
            },
            hasStaticTaskAuthorityGrant: false,
          })
          expect(disp.allowed).toBe(true)
        }
        const dis = await b.store.disableEmployeeCapability(adm51, {
          employeeId: 'emp-pd', capability: 'web_fetch', audience: 'private',
          expectedAuthorizationSeq: b.store.currentAuthorizationSeq(),
          operationId: 'op-pd-stop-fetch', reason: 'stop post-backup web_fetch',
        })
        // Explicitly recheck postSuppressedKey before rollback, leave postUncheckedWebKey unchecked before rollback!
        expect((await b.store.recheckContributedWebCapabilitiesForDelivery({
          deliveryKey: postSuppressedKey, revisionId: rev1Id, employeeId: 'emp-pd', audience: 'private',
        })).allowed).toBe(false)
        await b.dispose()
        await r.close()

        // Same-schema v5.1 -> v5.0 rollback Run #1 + Run #2 + Run #3 (omitted ingress)
        const rb1 = await recoverStoreForBinaryRollback({
          backupDir: bkpV5, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
          ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION, expectedTenantId: 'tenant-pd',
        })
        const rb2 = await recoverStoreForBinaryRollback({
          backupDir: bkpV5, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
          ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION, expectedTenantId: 'tenant-pd',
        })
        const rb3 = await recoverStoreForBinaryRollback({
          backupDir: bkpV5, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
          targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION, expectedTenantId: 'tenant-pd',
        })
        expect(rb2.preservedRevocations).toEqual(rb1.preservedRevocations)
        expect(rb3.preservedRevocations).toEqual(rb1.preservedRevocations)

        // Boot rolled-back v5.0 and verify every authorization & recheck outcome!
        r = await h.startRoute()
        b = await h.boot(runtimePlugin, 'v5-pd-3.sock', true)
        expect(await b.store.recheckContributedWebCapabilitiesForDelivery({
          deliveryKey: postSuppressedKey, revisionId: rev1Id, employeeId: 'emp-pd', audience: 'private',
        })).toMatchObject({ allowed: false, revokedCapabilities: ['web_fetch'] })
        expect(await b.store.recheckContributedWebCapabilitiesForDelivery({
          deliveryKey: postUncheckedWebKey, revisionId: rev1Id, employeeId: 'emp-pd', audience: 'private',
        })).toMatchObject({ allowed: false, revokedCapabilities: ['web_fetch'] })
        expect(b.runtimeService).toBeDefined()
        if (b.runtimeService !== undefined) {
          expect(await b.runtimeService.handleAuthorizeResult({
            id: 'a-sup', type: 'authorize_result', deliveryKey: postSuppressedKey, sessionId: null,
          })).toMatchObject({ decision: 'deny' })
          expect(await b.runtimeService.handleAuthorizeResult({
            id: 'a-unchk', type: 'authorize_result', deliveryKey: postUncheckedWebKey, sessionId: null,
          })).toMatchObject({ decision: 'deny' })
          expect(await b.runtimeService.handleAuthorizeResult({
            id: 'a-sent', type: 'authorize_result', deliveryKey: postSentKey, sessionId: null,
          })).toMatchObject({ decision: 'deny' })
          expect(await b.runtimeService.handleAuthorizeResult({
            id: 'a-unk', type: 'authorize_result', deliveryKey: postUnknownKey, sessionId: null,
          })).toMatchObject({ decision: 'uncertain' })
          expect(await b.runtimeService.handleAuthorizeResult({
            id: 'a-orphan', type: 'authorize_result', deliveryKey: orphanUnpinnedKey, sessionId: null,
          })).toMatchObject({ decision: 'deny' })
          // Unaffected permitted control MUST remain allowed!
          expect(await b.runtimeService.handleAuthorizeResult({
            id: 'a-ok', type: 'authorize_result', deliveryKey: allowedPreKey, sessionId: null,
          })).toMatchObject({ decision: 'allow' })
        }
        const adm50 = b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
        expect((await b.store.disableEmployeeCapability(adm50, {
          employeeId: 'emp-pd', capability: 'web_fetch', audience: 'private',
          expectedAuthorizationSeq: dis.authorizationSeq - 1,
          operationId: 'op-pd-stop-fetch', reason: 'stop post-backup web_fetch',
        })).idempotentReplay).toBe(true)
        await b.dispose()
        await r.close()
      }

      // -----------------------------------------------------------------------
      // 3. Finding 1.1n on actual legacy v4 + Finding 1.1o out-of-place isolation
      // -----------------------------------------------------------------------
      {
        const h = await createHarness('v4post', 'tenant-v4p')
        let r = await h.startRoute()
        let b = await h.boot(v4RuntimePlugin, 'v4-p-1.sock')
        const { cli, caps, enr } = await h.enrollAdmin(b.addr.port, b.store, true)
        const adm4 = b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
        const chal = await b.store.beginParticipantVerification(adm4, { appId: 'cli_cons', projectCode: 'proj-a', label: 'Alice' })
        await b.store.consumeParticipantVerificationChallenge({
          appId: 'cli_cons', tenantId: 'org_cons', chatId: 'oc_dm_alice', chatType: 'p2p',
          sender: alice, text: chal.code, eventId: 'ev-v4p-1',
        })
        await b.store.confirmParticipantGrant(adm4, { challengeId: chal.challenge.challengeId })
        const d1 = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
          source: { kind: 'employee', profile: { id: 'emp-v4p', name: 'V4P v1', responsibility: 'h', instructions: 'h', revision: 1 } },
          tenantId: 'tenant-v4p', projectCode: 'proj-a', workspaceDir: h.empWs, selectedRelativePaths: ['guidelines.md'],
          guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-1',
          inventory: caps.capabilities, desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
        })
        const sub1 = await cli.submitPublicationRequest(enr.deviceToken, { submissionRequestId: 'sub-v4p-1', manifest: d1.manifest, files: d1.files })
        await cli.decidePublicationRequest(enr.adminSession.sessionToken, {
          requestId: sub1.request.requestId, decision: 'approve', expectedCandidateRevisionId: sub1.request.candidateRevisionId,
          expectedManifestDigest: sub1.request.manifestDigest, expectedAudienceDigest: sub1.request.requestedAudienceDigest,
          expectedAudienceScope: sub1.request.audienceScope, autoActivate: true, enableIngress: true,
        })
        const mkKey = (msgId: string) => JSON.stringify(['feishu', 'cli_cons', 'org_cons', 'oc_dm_alice', 'ou_alice_cons', msgId, 'open_id', 'p2p'])
        const v4AllowedPreKey = mkKey('msg_v4_pre_ok')
        await b.store.pinDeliveryForAdmission(v4AllowedPreKey, undefined, { requesterDmChatId: 'oc_dm_alice' })
        await b.dispose()
        await r.close()

        const bkpV4 = join(h.root, 'bkp-v4p')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: h.sqlitePath, backupDir: bkpV4, expectedTenantId: 'tenant-v4p' })

        // On v5: admit post-backup settled 'sent', settled 'unknown', and a post-backup-revision delivery (rev-2)!
        r = await h.startRoute()
        b = await h.boot(runtimePlugin, 'v5-p-1.sock', true)
        const v4PostSentKey = mkKey('msg_v4_post_sent')
        const v4PostUnknownKey = mkKey('msg_v4_post_unknown')
        await b.store.pinDeliveryForAdmission(v4PostSentKey, undefined, { requesterDmChatId: 'oc_dm_alice' })
        await b.store.pinDeliveryForAdmission(v4PostUnknownKey, undefined, { requesterDmChatId: 'oc_dm_alice' })
        await b.store.recordPinnedDeliveryOutcome(v4PostSentKey, 'result', 'confirmed')
        await b.store.recordPinnedDeliveryOutcome(v4PostUnknownKey, 'result', 'lost')

        const cli5 = new RemoteResidentAdminClient({
          endpointUrl: `https://127.0.0.1:${b.addr.port}`, caCertPem: h.cert.certPem, serverCertSha256: h.cert.sha256,
        })
        await writeFile(join(h.empWs, 'guidelines.md'), '# V5 rev-2\n')
        const d2 = await deriveCloudReleaseFromLocalAuthoring({
          source: { kind: 'employee', profile: { id: 'emp-v4p', name: 'V4P v2', responsibility: 'h2', instructions: 'h2', revision: 2 } },
          tenantId: 'tenant-v4p', projectCode: 'proj-a', workspaceDir: h.empWs, selectedRelativePaths: ['guidelines.md'],
          guidelinesFile: 'guidelines.md', defaultModelRoute: route, defaultModelCredentialRef: 'cred-1',
          inventory: (await cli5.probeCapabilities()).capabilities,
          desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
        })
        const sub2 = await cli5.submitPublicationRequest(enr.deviceToken, { submissionRequestId: 'sub-v4p-2', manifest: d2.manifest, files: d2.files })
        await cli5.decidePublicationRequest(enr.adminSession.sessionToken, {
          requestId: sub2.request.requestId, decision: 'approve', expectedCandidateRevisionId: sub2.request.candidateRevisionId,
          expectedManifestDigest: sub2.request.manifestDigest, expectedAudienceDigest: sub2.request.requestedAudienceDigest,
          expectedAudienceScope: sub2.request.audienceScope, autoActivate: true, enableIngress: true,
        })
        const v4PostRev2Key = mkKey('msg_v4_post_rev2')
        await b.store.pinDeliveryForAdmission(v4PostRev2Key, undefined, { requesterDmChatId: 'oc_dm_alice' })
        await b.dispose()
        await r.close()

        // Finding 1.1o: Out-of-place recovery to isolated directory MUST NOT touch live sqlite, ingress, or snapshots/current!
        const liveSnapCurrentPath = join(h.stateDir, 'deployments', 'snapshots', 'current')
        const liveSqliteBefore = await readFile(h.sqlitePath)
        const liveIngressBefore = await readFile(h.ingressSqlitePath)
        const liveSnapCurrentBefore = await readFile(liveSnapCurrentPath, 'utf8')
        const stagedOutDir = join(h.root, 'staged-out')
        const stagedOutSqlite = join(stagedOutDir, 'staged.sqlite')
        const oopRes = await recoverStoreForBinaryRollback({
          backupDir: bkpV4, newerSqlitePath: h.sqlitePath, outputSqlitePath: stagedOutSqlite,
          targetSchemaVersion: 4, expectedTenantId: 'tenant-v4p',
        })
        expect(oopRes.restoredSchemaVersion).toBe(4)
        expect(oopRes.snapshotReconciliation.currentPointerUpdated).toBe(false)
        expect((await readFile(h.sqlitePath)).equals(liveSqliteBefore)).toBe(true)
        expect((await readFile(h.ingressSqlitePath)).equals(liveIngressBefore)).toBe(true)
        expect(await readFile(liveSnapCurrentPath, 'utf8')).toBe(liveSnapCurrentBefore)

        // Now run real in-place v5 -> v4 rollback (Run #1 + Run #2) and verify unmodified legacy v4!
        const rbV4Run1 = await recoverStoreForBinaryRollback({
          backupDir: bkpV4, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
          ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: 4, expectedTenantId: 'tenant-v4p',
        })
        const rbV4Run2 = await recoverStoreForBinaryRollback({
          backupDir: bkpV4, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
          ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: 4, expectedTenantId: 'tenant-v4p',
        })
        expect(rbV4Run2.preservedRevocations).toEqual(rbV4Run1.preservedRevocations)

        r = await h.startRoute()
        b = await h.boot(v4RuntimePlugin, 'v4-p-2.sock')
        expect(b.runtimeService).toBeDefined()
        if (b.runtimeService !== undefined) {
          expect(await b.runtimeService.handleAuthorizeResult({
            id: 'v4-sent', type: 'authorize_result', deliveryKey: v4PostSentKey, sessionId: null,
          })).toMatchObject({ decision: 'deny' })
          expect(await b.runtimeService.handleAuthorizeResult({
            id: 'v4-unk', type: 'authorize_result', deliveryKey: v4PostUnknownKey, sessionId: null,
          })).toMatchObject({ decision: 'uncertain' })
          expect(await b.runtimeService.handleAuthorizeResult({
            id: 'v4-postrev', type: 'authorize_result', deliveryKey: v4PostRev2Key, sessionId: null,
          })).toMatchObject({ decision: 'uncertain' })
          expect(await b.runtimeService.handleAuthorizeResult({
            id: 'v4-ok', type: 'authorize_result', deliveryKey: v4AllowedPreKey, sessionId: null,
          })).toMatchObject({ decision: 'allow' })
        }
        await b.dispose()
        await r.close()
      }
    } finally {
      await rm(workDir, { recursive: true, force: true })
    }
  }, 180_000)

  it('preserves post-backup withdrawn shared history across v4/v5 and 5->5 re-upgrades, aligns rev-0 cloud settlement symmetry, and enforces canonical offline/out-of-place isolation', async () => {
    const workDir = await realpath(await mkdtemp(join('/tmp', 'dsh-pa-hist-')))
    try {
      const { mod: v4Mod, runtimePlugin: v4RuntimePlugin } = await loadLegacyV4ImFeishu(workDir)
      const route = { provider: 'deepseek-official', model: 'deepseek-chat' }
      const alice: VerifiedPerson = {
        provider: 'feishu',
        appId: 'cli_hist',
        tenantId: 'org_hist',
        family: 'open_id',
        value: 'ou_alice_hist',
      }
      class HistReplyAdapter extends LlmAdapter {
        async *stream(): AsyncIterable<StreamChunk> {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: 'HIST_REPLY_OK' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'HIST_REPLY_OK' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }

      const shimReleaseDir = join(workDir, 'shim-rel-hist')
      const shimPkgDir = join(shimReleaseDir, 'node_modules', '@deepseek-ai', 'dsh-experimental-im-feishu')
      await mkdir(join(shimPkgDir, 'lib'), { recursive: true })
      await writeFile(join(shimPkgDir, 'package.json'), '{"type":"module"}\n')
      const storeRecoverySrcUrl = pathToFileURL(join(REPO_ROOT, 'packages/experimental/im-feishu/src/store-recovery.ts')).href
      await writeFile(join(shimPkgDir, 'lib', 'store-recovery.js'), `export * from ${JSON.stringify(storeRecoverySrcUrl)}\n`)
      const recoveryCliScript = join(REPO_ROOT, 'scripts/linux-release/octopus-store-recovery.mjs')
      const tsxEsmImport = import.meta.resolve('tsx/esm')
      const canRunCli = process.platform !== 'linux' || process.getuid?.() === 0
      const runCli = async (args: readonly string[]) => {
        try {
          const res = await execFile(process.execPath, [
            '--import', tsxEsmImport,
            recoveryCliScript,
            ...args,
            '--release-dir', shimReleaseDir,
          ], { env: { ...process.env } })
          return { code: 0, stdout: res.stdout, stderr: res.stderr }
        } catch (err) {
          const e = err as { code?: number; stdout?: string; stderr?: string }
          return { code: typeof e.code === 'number' ? e.code : 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' }
        }
      }

      const makeDirectEmp = async (
        baseDir: string,
        tenantId: string,
        empId: string,
        empName: string,
        sourceRevision: number,
        promptText: string,
        inventory: Awaited<ReturnType<RemoteResidentAdminClient['probeCapabilities']>>['capabilities'],
      ) => {
        const dir = join(baseDir, `${empId}-r${sourceRevision}-${randomUUID().slice(0, 6)}`)
        await mkdir(dir, { recursive: true })
        await writeFile(join(dir, 'guidelines.md'), `# ${empName}\n${promptText}\n`)
        const draft = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
          source: {
            kind: 'employee',
            profile: { id: empId, name: empName, responsibility: promptText, instructions: promptText, revision: sourceRevision },
          },
          tenantId,
          projectCode: 'proj-a',
          workspaceDir: dir,
          selectedRelativePaths: ['guidelines.md'],
          guidelinesFile: 'guidelines.md',
          defaultModelRoute: route,
          defaultModelCredentialRef: 'cred-1',
          inventory,
          desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
        })
        return {
          manifest: draft.manifest,
          files: Array.from(draft.files.entries(), ([relativePath, content]) => ({ relativePath, content })),
        }
      }

      const setupTenant = async (label: string, tenantId: string, withStaticTask = false) => {
        const root = join(workDir, label)
        const stateDir = join(root, 'state')
        const wsDir = join(root, 'ws')
        const empWs = join(root, 'emp')
        await mkdir(stateDir, { recursive: true, mode: 0o700 })
        await mkdir(wsDir, { recursive: true, mode: 0o700 })
        await mkdir(empWs, { recursive: true, mode: 0o700 })
        await chmod(stateDir, 0o700)
        await chmod(wsDir, 0o700)
        await writeFile(join(wsDir, 'guidelines.md'), '# Guidelines\n')
        const cert = await generateSelfSignedCert(root)
        const registerPath = join(root, 'admin-register.json')
        await initAdminRegister({
          registerPath,
          tenantId,
          organizationName: `Org ${label}`,
          firstAdmin: {
            memberId: `admin-${label}`,
            displayName: `Admin ${label}`,
            sshPrincipal: `admin-${label}@host`,
            authorizedProjects: ['proj-a'],
          },
          hostActor: 'it-root',
        })
        const ingressSqlitePath = join(root, 'ingress-routes.sqlite')
        const sqlitePath = join(stateDir, 'tenant-runtime.sqlite')
        const routeSocketPath = join(root, 'ingress-route.sock')

        const startRoute = async () => {
          const ctx = new Context()
          await ctx.plugin(Storage)
          const backend = new SqliteStorageBackend({ path: ingressSqlitePath, journalMode: 'wal' })
          const key = `sqlite:hist-ir-${randomUUID().slice(0, 8)}`
          const unreg = ctx.storage.backend.register(key, backend)
          const facility = new DomainFacility(ctx, { backend: key, routes: {} })
          const store = new IngressDeploymentRouteStore(await facility.open(ingressDeploymentRouteDomainSpec))
          store.setDmBindingHooks({
            activateParticipantDmBinding: () => Promise.resolve({ status: 'activated', bindingKey: `bind-${tenantId}` }),
            revokeParticipantDmBinding: () => Promise.resolve({ revoked: true }),
          })
          await store.ensureTenantSeed({ tenantId, revisionId: 'rev-0', ingressEnabled: false })
          const srv = new IngressRouteIpcServer(routeSocketPath, tenantId, store)
          await srv.listen()
          return {
            close: async () => {
              await srv.close().catch(() => undefined)
              await facility.closeAll().catch(() => undefined)
              await backend.close().catch(() => undefined)
              unreg()
              await ctx.fiber.dispose().catch(() => undefined)
            },
          }
        }

        const boot = async (plugin: typeof runtimePlugin, sockName: string, withWeb = false) => {
          const ctx = new Context()
          await mountAgentLoopTestDependencies(ctx)
          for (const toolName of ['ask_user_question', 'read', 'write', 'edit'] as const) {
            if (ctx.tools.get(toolName) === undefined) {
              ctx.tools.register(defineTool({
                name: toolName,
                description: `hist stub ${toolName}`,
                parameters: { file_path: { type: 'string' } },
                output: { schema: { type: 'string' }, render: (_args, val) => [{ type: 'text', text: val }] },
                execute: () => Promise.resolve('HIST_OK'),
              }))
            }
          }
          if (withWeb) {
            const stubSearch: WebSearchProvider = {
              id: 'hist-stub-search',
              available: () => true,
              search: () => Promise.resolve({
                query: 'q',
                sources: [{ title: 'Hist', url: 'https://example.com', snippet: 'S' }],
                truncated: false,
              }),
            }
            const stubFetch: WebFetchProvider = {
              id: 'hist-stub-fetch',
              available: () => true,
              fetch: req => Promise.resolve({
                url: req.url,
                finalUrl: req.url,
                statusCode: 200,
                contentType: 'text/plain',
                body: { kind: 'text', content: 'ok' },
                truncated: false,
              }),
            }
            await ctx.plugin(WebRuntime)
            ctx.web.registerSearchProvider(stubSearch)
            ctx.web.registerFetchProvider(stubFetch)
            await ctx.plugin(toolWeb)
          }
          ctx.llm.registerAdapter(['deepseek-official'], new HistReplyAdapter())
          const sessDir = join(root, `sess-${sockName}`)
          await mkdir(sessDir, { recursive: true, mode: 0o700 })
          await ctx.plugin(JsonlSessionPersistence, { root: sessDir, compression: 'none' })
          await ctx.plugin(AgentLoop, { agents: [] })
          await ctx.plugin(Storage)
          if (withStaticTask) {
            const convs = new Map<string, { readonly profileId: string }>()
            ctx.provide('assistants' as never, {
              getProfile: (id: string) => Promise.resolve(id === 'static-emp' ? {} : undefined),
              getConversationBySession: (sessionId: string) => Promise.resolve(convs.get(sessionId)),
              createConversation: (profileId: string, rootSessionId: string) => {
                convs.set(rootSessionId, { profileId })
                return Promise.resolve()
              },
            } as never)
          }
          const fork = ctx.plugin(plugin, {
            tenantId,
            operatorIds: ['op-1'],
            stateDirectory: stateDir,
            cwd: wsDir,
            socketPath: join(root, sockName),
            resident: true,
            modelSelection: route,
            ...(withStaticTask
              ? {
                assistant: {
                  assistantId: 'static-emp',
                  chatId: 'oc_dm_alice',
                  projectCode: 'proj-a',
                  person: alice,
                },
                project: {
                  projectCode: 'proj-a',
                  sourcePath: wsDir,
                  publishRoot: join(root, 'static-publish'),
                  owners: [alice],
                  readers: [alice],
                },
              }
              : {}),
            adminTls: {
              host: '127.0.0.1',
              port: 0,
              certPath: cert.certPath,
              keyPath: cert.keyPath,
              adminRegisterPath: registerPath,
              authorizedProjects: ['proj-a'],
              availableModelRoutes: [route],
              provisionedModelCredentialRefs: ['cred-1'],
              ingressRouteSocketPath: routeSocketPath,
            },
          })
          await fork
          const addr = ctx.get('imAdminTlsAddress')
          const store = ctx.get('imCloudDeployment')
          const runtimeService = ctx.get('imRuntime')
          if (!addr || !store) throw new Error('missing imAdminTlsAddress / imCloudDeployment')
          let disposed = false
          return {
            addr,
            store,
            runtimeService,
            dispose: async () => {
              if (disposed) return
              disposed = true
              await fork.dispose().catch(() => undefined)
              await ctx.fiber.dispose().catch(() => undefined)
            },
          }
        }

        const enroll = async (port: number, store: CloudDeploymentStore, isLegacyV4: boolean) => {
          const Ctor = isLegacyV4 ? v4Mod.RemoteResidentAdminClient : RemoteResidentAdminClient
          const cli = new Ctor({
            endpointUrl: `https://127.0.0.1:${port}`,
            caCertPem: cert.certPem,
            serverCertSha256: cert.sha256,
          })
          const kp = isLegacyV4 ? v4Mod.generateDeviceKeyPair() : generateDeviceKeyPair()
          const beg = await cli.beginFirstAdminEnrollment({
            memberId: `admin-${label}`,
            deviceLabel: `Device ${label}`,
            publicKeyPem: kp.publicKeyPem,
          })
          await store.verifySshChallenge({
            tenantId,
            challengeId: beg.challengeId,
            nonce: beg.nonce,
            memberId: `admin-${label}`,
            deviceId: beg.deviceId,
            publicKeyFingerprint: kp.publicKeyFingerprint,
            verifiedSshPrincipal: `admin-${label}@host`,
            sshKeyKind: 'admin_personal',
          })
          const sig = isLegacyV4
            ? v4Mod.signDeviceProof(kp.privateKeyPem, beg.proofChallenge)
            : signDeviceProof(kp.privateKeyPem, beg.proofChallenge)
          const enr = await cli.completeFirstAdminEnrollment({
            enrollmentId: beg.enrollmentId,
            challengeId: beg.challengeId,
            signatureBase64: sig,
          })
          const caps = await cli.probeCapabilities()
          return { enr, caps }
        }

        return { root, stateDir, empWs, ingressSqlitePath, sqlitePath, startRoute, boot, enroll }
      }

      // -----------------------------------------------------------------------
      // 1. Finding 1.1p: Post-backup withdrawn+replaced shared revisions & 5->5 re-upgrade ledger reapply
      // -----------------------------------------------------------------------
      {
        const h = await setupTenant('p11p', 'tenant-11p')
        let r = await h.startRoute()
        let b = await h.boot(v4RuntimePlugin, 'v4-1.sock')
        const { enr, caps } = await h.enroll(b.addr.port, b.store, true)
        const dev4 = b.store.authenticateDeviceToken(enr.deviceToken)
        const adm4 = b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
        await b.store.setSharedPublishing(adm4, true)
        const preUpdV1 = await makeDirectEmp(h.empWs, 'tenant-11p', 'emp-pre-upd', 'Pre Upd v1', 1, 'pre v1', caps.capabilities)
        const unrelV1 = await makeDirectEmp(h.empWs, 'tenant-11p', 'emp-unrel', 'Unrel Control', 1, 'unrel safe', caps.capabilities)
        const preUpdPub1 = await b.store.publishSharedEmployee(dev4, preUpdV1.manifest, preUpdV1.files)
        const unrelPub = await b.store.publishSharedEmployee(dev4, unrelV1.manifest, unrelV1.files)
        await b.dispose()
        await r.close()

        // Upgrade v4 -> v5
        const bkpV4 = join(h.root, 'bkp-v4')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: h.sqlitePath, backupDir: bkpV4, expectedTenantId: 'tenant-11p' })

        // On v5:
        // (a) brand-new post-backup emp-post-rep: publish v1 -> withdraw -> replace with clean v2!
        // (b) pre-backup emp-pre-upd: update to post-backup v2 -> withdraw -> replace with clean v3!
        // (c) brand-new post-backup emp-post-clean: publish clean v1 (never withdrawn control)!
        r = await h.startRoute()
        b = await h.boot(runtimePlugin, 'v5-1.sock', true)
        const dev5 = b.store.authenticateDeviceToken(enr.deviceToken)
        const adm5 = b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
        const postBadV1 = await makeDirectEmp(h.empWs, 'tenant-11p', 'emp-post-rep', 'Post Bad v1', 1, 'bad post v1', caps.capabilities)
        const postGoodV2 = await makeDirectEmp(h.empWs, 'tenant-11p', 'emp-post-rep', 'Post Clean v2', 2, 'clean post v2', caps.capabilities)
        const postBadPub = await b.store.publishSharedEmployee(dev5, postBadV1.manifest, postBadV1.files)
        await b.store.unpublishSharedEmployee(adm5, postBadPub.employee.employeeId, postBadPub.employee.revisionId)
        await b.store.publishSharedEmployee(dev5, postGoodV2.manifest, postGoodV2.files)

        const preUpdV2Bad = await makeDirectEmp(h.empWs, 'tenant-11p', 'emp-pre-upd', 'Pre Upd v2 Bad', 2, 'bad pre v2', caps.capabilities)
        const preUpdV3Good = await makeDirectEmp(h.empWs, 'tenant-11p', 'emp-pre-upd', 'Pre Upd v3 Clean', 3, 'clean pre v3', caps.capabilities)
        const preUpdPub2 = await b.store.publishSharedEmployee(dev5, preUpdV2Bad.manifest, preUpdV2Bad.files)
        await b.store.unpublishSharedEmployee(adm5, preUpdPub2.employee.employeeId, preUpdPub2.employee.revisionId)
        await b.store.publishSharedEmployee(dev5, preUpdV3Good.manifest, preUpdV3Good.files)

        const postCleanV1 = await makeDirectEmp(h.empWs, 'tenant-11p', 'emp-post-clean', 'Post Clean Ctrl', 1, 'post ctrl', caps.capabilities)
        await b.store.publishSharedEmployee(dev5, postCleanV1.manifest, postCleanV1.files)
        await b.dispose()
        await r.close()

        // Roll back v5 -> v4 (Run #1 + idempotent retry Run #2)
        const rb1 = await recoverStoreForBinaryRollback({
          backupDir: bkpV4, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
          ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: 4, expectedTenantId: 'tenant-11p',
        })
        const rb2 = await recoverStoreForBinaryRollback({
          backupDir: bkpV4, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
          ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: 4, expectedTenantId: 'tenant-11p',
        })
        expect(rb2.preservedRevocations).toEqual(rb1.preservedRevocations)

        // On rolled-back real legacy v4: stale client re-submitting withdrawn postBadV1 or preUpdV2Bad
        // MUST fail closed via tombstone uploadRequestId conflict even on unmodified legacy v4,
        // while genuinely new clean replacements (including for emp-post-rep!) succeed!
        r = await h.startRoute()
        b = await h.boot(v4RuntimePlugin, 'v4-2.sock')
        const dev4After = b.store.authenticateDeviceToken(enr.deviceToken)
        // Pre-backup withdrawn rev-1 of emp-pre-upd must already be withdrawn on v4; unrelated control survives!
        expect(b.store.listSharedEmployees(dev4After).employees.map(e => e.employeeId)).toEqual([unrelPub.employee.employeeId])
        await expect(
          b.store.publishSharedEmployee(dev4After, postBadV1.manifest, postBadV1.files),
        ).rejects.toMatchObject({ code: 'UPLOAD_REQUEST_CONFLICT' })
        await expect(
          b.store.publishSharedEmployee(dev4After, preUpdV2Bad.manifest, preUpdV2Bad.files),
        ).rejects.toMatchObject({ code: 'UPLOAD_REQUEST_CONFLICT' })
        const cleanPostRepV4 = await makeDirectEmp(
          h.empWs, 'tenant-11p', 'emp-post-rep', 'Post Clean V4 Rep', 1, 'genuinely new v4 replacement', caps.capabilities,
        )
        const cleanPostRepPub = await b.store.publishSharedEmployee(dev4After, cleanPostRepV4.manifest, cleanPostRepV4.files)
        const authCleanRepV4 = await makeDirectEmp(
          h.empWs, 'tenant-11p', 'emp-auth-rep', 'Auth Clean Rep', 1, 'authorized replacement', caps.capabilities,
        )
        const authCleanPub = await b.store.publishSharedEmployee(dev4After, authCleanRepV4.manifest, authCleanRepV4.files)
        await b.dispose()
        await r.close()

        // Cycle-2 v4 -> v5 re-upgrade: BOTH withdrawn post-backup manifests MUST stay rejected with CAS_CONFLICT
        // on Cycle-2 v5 (and withdrawn preUpdV2Bad cannot overwrite cleanPostRepPub or revive withdrawn manifests),
        // while unrelated control AND genuinely new clean replacements survive active!
        const bkpC2 = join(h.root, 'bkp-c2')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: h.sqlitePath, backupDir: bkpC2, expectedTenantId: 'tenant-11p' })
        r = await h.startRoute()
        b = await h.boot(runtimePlugin, 'v5-2.sock', true)
        const dev5C2 = b.store.authenticateDeviceToken(enr.deviceToken)
        const listedC2 = b.store.listSharedEmployees(dev5C2).employees.map(e => e.employeeId).sort()
        expect(listedC2).toEqual([
          authCleanPub.employee.employeeId,
          cleanPostRepPub.employee.employeeId,
          unrelPub.employee.employeeId,
        ].sort())
        await expect(
          b.store.publishSharedEmployee(dev5C2, postBadV1.manifest, postBadV1.files),
        ).rejects.toMatchObject({ code: 'CAS_CONFLICT' })
        await expect(
          b.store.publishSharedEmployee(dev5C2, preUpdV2Bad.manifest, preUpdV2Bad.files),
        ).rejects.toMatchObject({ code: 'CAS_CONFLICT' })
        expect(() => b.store.resolveSharedEmployee(dev5C2, preUpdPub1.employee.employeeId)).toThrow(/unavailable/i)
        expect(b.store.resolveSharedEmployee(dev5C2, cleanPostRepPub.employee.employeeId).revisionId)
          .toBe(cleanPostRepPub.employee.revisionId)
        expect(b.store.resolveSharedEmployee(dev5C2, unrelPub.employee.employeeId).revisionId).toBe(unrelPub.employee.revisionId)
        expect(b.store.resolveSharedEmployee(dev5C2, authCleanPub.employee.employeeId).revisionId).toBe(authCleanPub.employee.revisionId)
        await b.dispose()
        await r.close()

        // Same-schema 5 -> 5 point upgrade -> withdraw+replace post-backup -> same-schema rollback (v5.1 -> v5.0)
        // -> withdrawn post-backup manifest MUST be blocked immediately on v5.0 AND after 5 -> 5 re-upgrade,
        //    while genuinely new approved replacements succeed!
        const bkpV5Point = join(h.root, 'bkp-v5-point')
        await upgradeStoreWithVerifiedBackup({
          sqlitePath: h.sqlitePath, backupDir: bkpV5Point, targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION, expectedTenantId: 'tenant-11p',
        })
        r = await h.startRoute()
        b = await h.boot(runtimePlugin, 'v5-point-1.sock', true)
        const dev5P = b.store.authenticateDeviceToken(enr.deviceToken)
        const adm5P = b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
        const ssBadV1 = await makeDirectEmp(h.empWs, 'tenant-11p', 'emp-ss-bad', 'SameSchema Bad v1', 1, 'ss bad v1', caps.capabilities)
        const ssGoodV2 = await makeDirectEmp(h.empWs, 'tenant-11p', 'emp-ss-bad', 'SameSchema Clean v2', 2, 'ss clean v2', caps.capabilities)
        const ssBadPub = await b.store.publishSharedEmployee(dev5P, ssBadV1.manifest, ssBadV1.files)
        await b.store.unpublishSharedEmployee(adm5P, ssBadPub.employee.employeeId, ssBadPub.employee.revisionId)
        await b.store.publishSharedEmployee(dev5P, ssGoodV2.manifest, ssGoodV2.files)
        await b.dispose()
        await r.close()

        await recoverStoreForBinaryRollback({
          backupDir: bkpV5Point, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
          ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION, expectedTenantId: 'tenant-11p',
        })
        r = await h.startRoute()
        b = await h.boot(runtimePlugin, 'v5-point-0.sock', true)
        const dev50 = b.store.authenticateDeviceToken(enr.deviceToken)
        await expect(
          b.store.publishSharedEmployee(dev50, ssBadV1.manifest, ssBadV1.files),
        ).rejects.toMatchObject({ code: 'CAS_CONFLICT' })
        const ssCleanNew = await makeDirectEmp(
          h.empWs, 'tenant-11p', 'emp-ss-new-ok', 'SameSchema Auth New', 1, 'ss auth new', caps.capabilities,
        )
        const ssCleanPub = await b.store.publishSharedEmployee(dev50, ssCleanNew.manifest, ssCleanNew.files)
        await b.dispose()
        await r.close()

        const bkpV52 = join(h.root, 'bkp-v5-2')
        await upgradeStoreWithVerifiedBackup({
          sqlitePath: h.sqlitePath, backupDir: bkpV52, targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION, expectedTenantId: 'tenant-11p',
        })
        const ledgerAfter55 = JSON.parse(await readFile(join(h.stateDir, 'revocations-carryforward.json'), 'utf8')) as {
          readonly lifecycleState?: string
        }
        expect(ledgerAfter55.lifecycleState).toBe('consumed_by_upgrade')
        r = await h.startRoute()
        b = await h.boot(runtimePlugin, 'v5-point-2.sock', true)
        const dev52 = b.store.authenticateDeviceToken(enr.deviceToken)
        await expect(
          b.store.publishSharedEmployee(dev52, ssBadV1.manifest, ssBadV1.files),
        ).rejects.toMatchObject({ code: 'CAS_CONFLICT' })
        const ssNewReplacementForWithdrawn = await makeDirectEmp(
          h.empWs, 'tenant-11p', 'emp-ss-bad', 'SameSchema Fresh v3', 3, 'ss genuinely new v3', caps.capabilities,
        )
        const ssFreshPub = await b.store.publishSharedEmployee(
          dev52, ssNewReplacementForWithdrawn.manifest, ssNewReplacementForWithdrawn.files,
        )
        expect(b.store.resolveSharedEmployee(dev52, ssFreshPub.employee.employeeId).revisionId).toBe(ssFreshPub.employee.revisionId)
        expect(b.store.resolveSharedEmployee(dev52, ssCleanPub.employee.employeeId).revisionId).toBe(ssCleanPub.employee.revisionId)
        expect(b.store.resolveSharedEmployee(dev52, unrelPub.employee.employeeId).revisionId).toBe(unrelPub.employee.revisionId)
        await b.dispose()
        await r.close()
      }

      // -----------------------------------------------------------------------
      // 2. Finding 1.1q: Cloud-only rev-0 settlement symmetry, restart/rollback persistence,
      //    suppressed terminal outcome, plus hybrid/static and no-cloud controls
      // -----------------------------------------------------------------------
      {
        const h = await setupTenant('p11q', 'tenant-11q')
        let r = await h.startRoute()
        let b = await h.boot(runtimePlugin, 'v5-11q-1.sock', true)
        await h.enroll(b.addr.port, b.store, false)
        await b.dispose()
        await r.close()

        const bkp11q = join(h.root, 'bkp-11q')
        await upgradeStoreWithVerifiedBackup({
          sqlitePath: h.sqlitePath, backupDir: bkp11q, targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION, expectedTenantId: 'tenant-11q',
        })

        r = await h.startRoute()
        b = await h.boot(runtimePlugin, 'v5-11q-2.sock', true)
        expect(b.runtimeService).toBeDefined()
        const confirmedKey = encodeIngressDeliveryKey({
          provider: 'feishu', appId: 'cli_hist', tenantId: 'org_hist', chatId: 'oc_dm_alice',
          senderId: alice.value, eventId: 'msg_rev0_conf', senderFamily: 'open_id', chatType: 'p2p',
        })
        const lostKey = encodeIngressDeliveryKey({
          provider: 'feishu', appId: 'cli_hist', tenantId: 'org_hist', chatId: 'oc_dm_alice',
          senderId: alice.value, eventId: 'msg_rev0_lost', senderFamily: 'open_id', chatType: 'p2p',
        })
        const suppressedKey = encodeIngressDeliveryKey({
          provider: 'feishu', appId: 'cli_hist', tenantId: 'org_hist', chatId: 'oc_dm_alice',
          senderId: alice.value, eventId: 'msg_rev0_supp', senderFamily: 'open_id', chatType: 'p2p',
        })
        const noticeKey = encodeIngressDeliveryKey({
          provider: 'feishu', appId: 'cli_hist', tenantId: 'org_hist', chatId: 'oc_grp_1',
          senderId: alice.value, eventId: 'msg_rev0_notice', senderFamily: 'open_id', chatType: 'group',
        })
        for (const k of [confirmedKey, lostKey, suppressedKey, noticeKey]) {
          const pin = await b.store.pinDeliveryForAdmission(k, 0)
          expect(pin.revisionId).toBe('rev-0')
          expect(b.store.resolvePinnedExecution(pin)).toBeUndefined()
        }
        await b.store.suppressPinnedDeliveryAfterWebRevocation(suppressedKey)

        if (b.runtimeService !== undefined) {
          expect(await b.runtimeService.handleAuthorizeResult({
            id: 'q-c0', type: 'authorize_result', deliveryKey: confirmedKey, sessionId: null,
          })).toEqual({
            id: 'q-c0', type: 'authorize_result_ack', deliveryKey: confirmedKey, decision: 'allow', reason: null,
          })
          expect(await b.runtimeService.handleSettleResult({
            id: 'q-c1', type: 'settle_result', deliveryKey: confirmedKey, outcome: 'confirmed', messageId: 'om_rev0_c',
          })).toMatchObject({ status: 'sent' })
          expect(b.store.getPinnedDelivery(confirmedKey)?.resultDeliveryStatus).toBe('sent')
          expect(await b.runtimeService.handleAuthorizeResult({
            id: 'q-c2', type: 'authorize_result', deliveryKey: confirmedKey, sessionId: null,
          })).toMatchObject({ decision: 'deny' })

          expect(await b.runtimeService.handleSettleResult({
            id: 'q-l1', type: 'settle_result', deliveryKey: lostKey, outcome: 'lost', messageId: null,
          })).toMatchObject({ status: 'unknown' })
          expect(b.store.getPinnedDelivery(lostKey)?.resultDeliveryStatus).toBe('unknown')
          expect(await b.runtimeService.handleAuthorizeResult({
            id: 'q-l2', type: 'authorize_result', deliveryKey: lostKey, sessionId: null,
          })).toMatchObject({ decision: 'uncertain' })

          expect(await b.runtimeService.handleSettleResult({
            id: 'q-s1', type: 'settle_result', deliveryKey: suppressedKey, outcome: 'confirmed', messageId: 'om_never',
          })).toMatchObject({ status: 'suppressed' })
          expect(b.store.getPinnedDelivery(suppressedKey)?.resultDeliveryStatus).toBe('pending')
          expect(await b.runtimeService.handleAuthorizeResult({
            id: 'q-s2', type: 'authorize_result', deliveryKey: suppressedKey, sessionId: null,
          })).toMatchObject({ decision: 'deny' })

          expect(await b.runtimeService.handleSettleResult({
            id: 'q-n1', type: 'settle_result', deliveryKey: noticeKey, outcome: 'lost', messageId: null, purpose: 'group_notice',
          })).toMatchObject({ status: 'unknown' })
          expect(await b.runtimeService.handleAuthorizeResult({
            id: 'q-n2', type: 'authorize_result', deliveryKey: noticeKey, sessionId: null, purpose: 'group_notice',
          })).toMatchObject({ decision: 'uncertain' })
        }
        await b.dispose()
        await r.close()

        // Restart AND same-schema rollback MUST preserve all settled/suppressed rev-0 outcomes!
        await recoverStoreForBinaryRollback({
          backupDir: bkp11q, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
          ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION, expectedTenantId: 'tenant-11q',
        })
        r = await h.startRoute()
        b = await h.boot(runtimePlugin, 'v5-11q-3.sock', true)
        if (b.runtimeService !== undefined) {
          expect(await b.runtimeService.handleAuthorizeResult({
            id: 'q-rc', type: 'authorize_result', deliveryKey: confirmedKey, sessionId: null,
          })).toMatchObject({ decision: 'deny' })
          expect(await b.runtimeService.handleAuthorizeResult({
            id: 'q-rl', type: 'authorize_result', deliveryKey: lostKey, sessionId: null,
          })).toMatchObject({ decision: 'uncertain' })
          expect(await b.runtimeService.handleAuthorizeResult({
            id: 'q-rs', type: 'authorize_result', deliveryKey: suppressedKey, sessionId: null,
          })).toMatchObject({ decision: 'deny' })
          expect(await b.runtimeService.handleAuthorizeResult({
            id: 'q-rn', type: 'authorize_result', deliveryKey: noticeKey, sessionId: null, purpose: 'group_notice',
          })).toMatchObject({ decision: 'uncertain' })
        }
        await b.dispose()
        await r.close()

        // Control: no-cloud-deployment resident preserves decision='allow' / status='none'!
        const noCloudRoot = join(workDir, 'no-cloud-ctrl')
        const noCloudState = join(noCloudRoot, 'state')
        const noCloudSess = join(noCloudRoot, 'sess')
        await mkdir(noCloudState, { recursive: true, mode: 0o700 })
        await mkdir(noCloudSess, { recursive: true, mode: 0o700 })
        await chmod(noCloudState, 0o700)
        const noCloudCtx = new Context()
        await mountAgentLoopTestDependencies(noCloudCtx)
        noCloudCtx.llm.registerAdapter(['deepseek-official'], new HistReplyAdapter())
        await noCloudCtx.plugin(JsonlSessionPersistence, { root: noCloudSess, compression: 'none' })
        await noCloudCtx.plugin(AgentLoop, { agents: [] })
        await noCloudCtx.plugin(Storage)
        await noCloudCtx.plugin(runtimePlugin, {
          tenantId: 'tenant-nocloud',
          operatorIds: ['op-1'],
          stateDirectory: noCloudState,
          cwd: noCloudRoot,
          socketPath: join(noCloudRoot, 'nc.sock'),
          resident: true,
          modelSelection: route,
        })
        const ncSvc = noCloudCtx.get('imRuntime')
        expect(ncSvc).toBeDefined()
        if (ncSvc !== undefined) {
          expect(await ncSvc.handleAuthorizeResult({
            id: 'nc-a', type: 'authorize_result', deliveryKey: confirmedKey, sessionId: null,
          })).toMatchObject({ decision: 'allow' })
          expect(await ncSvc.handleSettleResult({
            id: 'nc-s', type: 'settle_result', deliveryKey: confirmedKey, outcome: 'confirmed', messageId: 'om_nc',
          })).toMatchObject({ status: 'none' })
        }
        await noCloudCtx.fiber.dispose()

        // Finding 1.1t: Hybrid resident with BOTH static TaskAuthority and rev-0 CloudDeploymentStore
        // settles non-checklist conversational deliveries onto pinned_deliveries (confirmed -> deny, lost -> uncertain)
        // AND mirrors static checklist task settlement onto pinned_deliveries so rollback/restart preserves 'unknown'/'sent' holds!
        const hyb = await setupTenant('hyb-ctrl', 'tenant-hyb', true)
        let rHyb = await hyb.startRoute()
        let bHyb = await hyb.boot(runtimePlugin, 'v5-hyb-1.sock', true)
        const hybConvConfKey = encodeIngressDeliveryKey({
          provider: 'feishu', appId: 'cli_hist', tenantId: 'org_hist', chatId: 'oc_dm_alice',
          senderId: alice.value, eventId: 'msg_hyb_conv_conf', senderFamily: 'open_id', chatType: 'p2p',
        })
        const hybConvLostKey = encodeIngressDeliveryKey({
          provider: 'feishu', appId: 'cli_hist', tenantId: 'org_hist', chatId: 'oc_dm_alice',
          senderId: alice.value, eventId: 'msg_hyb_conv_lost', senderFamily: 'open_id', chatType: 'p2p',
        })
        const hybTaskLostKey = encodeIngressDeliveryKey({
          provider: 'feishu', appId: 'cli_hist', tenantId: 'org_hist', chatId: 'oc_dm_alice',
          senderId: alice.value, eventId: 'msg_hyb_task_lost', senderFamily: 'open_id', chatType: 'p2p',
        })
        const waitHybDone = async (svc: NonNullable<typeof bHyb.runtimeService>, deliveryKey: string, sessionId: string | null) => {
          const deadline = Date.now() + 10_000
          while (Date.now() < deadline) {
            const st = await svc.handleGetDelivery({
              id: 'hyb-get', type: 'get_delivery', deliveryKey, ...(sessionId !== null ? { sessionId } : {}),
            })
            if (st.reconciliation.state === 'completed' || st.reconciliation.state === 'failed') return
            await new Promise(resolveWait => setTimeout(resolveWait, 20))
          }
        }
        let hybTaskSessionId: string | null = null
        let hybConvLostSessionId: string | null = null
        try {
          if (bHyb.runtimeService !== undefined) {
            // (a) Conversational confirmed delivery settles pinned_deliveries -> 'sent' and blocks duplicate replay
            const subConf = await bHyb.runtimeService.handleSubmitDelivery({
              id: 'hyb-sub-c', type: 'submit_delivery', deliveryKey: hybConvConfKey, requestId: randomUUID(),
              operatorId: 'op-1', prompt: 'hello hybrid confirmed', sessionId: null, clientTimeZone: 'UTC',
            })
            await waitHybDone(bHyb.runtimeService, hybConvConfKey, subConf.sessionId)
            expect(bHyb.store.getPinnedDelivery(hybConvConfKey)?.revisionId).toBe('rev-0')
            expect(await bHyb.runtimeService.handleAuthorizeResult({
              id: 'hyb-ac0', type: 'authorize_result', deliveryKey: hybConvConfKey, sessionId: subConf.sessionId,
            })).toMatchObject({ decision: 'allow' })
            expect(await bHyb.runtimeService.handleSettleResult({
              id: 'hyb-sc1', type: 'settle_result', deliveryKey: hybConvConfKey, outcome: 'confirmed', messageId: 'om_hyb_1',
            })).toMatchObject({ status: 'sent' })
            expect(bHyb.store.getPinnedDelivery(hybConvConfKey)?.resultDeliveryStatus).toBe('sent')
            expect(await bHyb.runtimeService.handleAuthorizeResult({
              id: 'hyb-ac1', type: 'authorize_result', deliveryKey: hybConvConfKey, sessionId: subConf.sessionId,
            })).toMatchObject({ decision: 'deny' })

            // (b) Conversational lost delivery settles pinned_deliveries -> 'unknown' and returns 'uncertain'
            const subLost = await bHyb.runtimeService.handleSubmitDelivery({
              id: 'hyb-sub-l', type: 'submit_delivery', deliveryKey: hybConvLostKey, requestId: randomUUID(),
              operatorId: 'op-1', prompt: 'hello hybrid lost', sessionId: null, clientTimeZone: 'UTC',
            })
            hybConvLostSessionId = subLost.sessionId
            await waitHybDone(bHyb.runtimeService, hybConvLostKey, subLost.sessionId)
            expect(await bHyb.runtimeService.handleAuthorizeResult({
              id: 'hyb-al0', type: 'authorize_result', deliveryKey: hybConvLostKey, sessionId: subLost.sessionId,
            })).toMatchObject({ decision: 'allow' })
            expect(await bHyb.runtimeService.handleSettleResult({
              id: 'hyb-sl1', type: 'settle_result', deliveryKey: hybConvLostKey, outcome: 'lost', messageId: null,
            })).toMatchObject({ status: 'unknown' })
            expect(bHyb.store.getPinnedDelivery(hybConvLostKey)?.resultDeliveryStatus).toBe('unknown')
            expect(await bHyb.runtimeService.handleAuthorizeResult({
              id: 'hyb-al1', type: 'authorize_result', deliveryKey: hybConvLostKey, sessionId: subLost.sessionId,
            })).toMatchObject({ decision: 'uncertain' })

            // (c) Static checklist task admitted pre-backup, settled lost post-backup, preserved across rollback!
            const refreshKey = encodeIngressDeliveryKey({
              provider: 'feishu', appId: 'cli_hist', tenantId: 'org_hist', chatId: 'oc_dm_alice',
              senderId: alice.value, eventId: 'msg_hyb_refresh', senderFamily: 'open_id', chatType: 'p2p',
            })
            const refRes = await bHyb.runtimeService.handleRouteCommand({
              id: 'hyb-ref', type: 'route_command', deliveryKey: refreshKey, requestId: randomUUID(),
              operatorId: 'op-1', command: 'refresh',
            })
            expect(refRes.status).toBe('completed')
            const subTask = await bHyb.runtimeService.handleSubmitDelivery({
              id: 'hyb-sub-t', type: 'submit_delivery', deliveryKey: hybTaskLostKey, requestId: randomUUID(),
              operatorId: 'op-1', prompt: '帮我看看申报材料做个清单', sessionId: null, clientTimeZone: 'UTC',
            })
            hybTaskSessionId = subTask.sessionId
            await waitHybDone(bHyb.runtimeService, hybTaskLostKey, subTask.sessionId)
          }
        } finally {
          await bHyb.dispose()
          await rHyb.close()
        }

        const bkpHyb = join(hyb.root, 'bkp-hyb')
        await upgradeStoreWithVerifiedBackup({
          sqlitePath: hyb.sqlitePath, backupDir: bkpHyb, targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION, expectedTenantId: 'tenant-hyb',
        })
        rHyb = await hyb.startRoute()
        bHyb = await hyb.boot(runtimePlugin, 'v5-hyb-2.sock', true)
        try {
          if (bHyb.runtimeService !== undefined) {
            expect(await bHyb.runtimeService.handleSettleResult({
              id: 'hyb-stl', type: 'settle_result', deliveryKey: hybTaskLostKey, outcome: 'lost', messageId: null,
            })).toMatchObject({ status: 'unknown' })
            expect(bHyb.store.getPinnedDelivery(hybTaskLostKey)?.resultDeliveryStatus).toBe('unknown')
            expect(await bHyb.runtimeService.handleAuthorizeResult({
              id: 'hyb-atl', type: 'authorize_result', deliveryKey: hybTaskLostKey, sessionId: hybTaskSessionId,
            })).toMatchObject({ decision: 'uncertain' })
          }
        } finally {
          await bHyb.dispose()
          await rHyb.close()
        }

        await recoverStoreForBinaryRollback({
          backupDir: bkpHyb, newerSqlitePath: hyb.sqlitePath, outputSqlitePath: hyb.sqlitePath,
          ingressSqlitePath: hyb.ingressSqlitePath, targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION, expectedTenantId: 'tenant-hyb',
        })
        rHyb = await hyb.startRoute()
        bHyb = await hyb.boot(runtimePlugin, 'v5-hyb-3.sock', true)
        try {
          if (bHyb.runtimeService !== undefined) {
            expect(await bHyb.runtimeService.handleAuthorizeResult({
              id: 'hyb-rb-t', type: 'authorize_result', deliveryKey: hybTaskLostKey, sessionId: hybTaskSessionId,
            })).toMatchObject({ decision: 'uncertain' })
            expect(await bHyb.runtimeService.handleAuthorizeResult({
              id: 'hyb-rb-cl', type: 'authorize_result', deliveryKey: hybConvLostKey, sessionId: hybConvLostSessionId,
            })).toMatchObject({ decision: 'uncertain' })
            expect(await bHyb.runtimeService.handleAuthorizeResult({
              id: 'hyb-rb-cc', type: 'authorize_result', deliveryKey: hybConvConfKey, sessionId: null,
            })).toMatchObject({ decision: 'deny' })
          }
        } finally {
          await bHyb.dispose()
          await rHyb.close()
        }
      }

      // -----------------------------------------------------------------------
      // 3. Finding 1.1r: Canonical offline & out-of-place isolation across shared API + CLI
      // -----------------------------------------------------------------------
      {
        const h = await setupTenant('p11r', 'tenant-11r')
        const r = await h.startRoute()
        const b = await h.boot(v4RuntimePlugin, 'v4-11r.sock')
        await h.enroll(b.addr.port, b.store, true)
        await b.dispose()
        await r.close()

        // Cycle 1 upgrade -> rollback -> Cycle 2 upgrade so stateDir holds `consumed_by_upgrade` ledger!
        const bkpR1 = join(h.root, 'bkp-r1')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: h.sqlitePath, backupDir: bkpR1, expectedTenantId: 'tenant-11r' })
        await recoverStoreForBinaryRollback({
          backupDir: bkpR1, newerSqlitePath: h.sqlitePath, outputSqlitePath: h.sqlitePath,
          ingressSqlitePath: h.ingressSqlitePath, targetSchemaVersion: 4, expectedTenantId: 'tenant-11r',
        })
        const bkpR2 = join(h.root, 'bkp-r2')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: h.sqlitePath, backupDir: bkpR2, expectedTenantId: 'tenant-11r' })

        const srcLedgerPath = join(h.stateDir, 'revocations-carryforward.json')
        const srcSqliteBefore = await readFile(h.sqlitePath)
        const srcLedgerBefore = await readFile(srcLedgerPath, 'utf8')
        const bkpFilesBefore = (await readdir(bkpR2)).sort()

        // (a) Same-directory offline sibling refused at shared API with zero mutation!
        await expect(recoverStoreForBinaryRollback({
          backupDir: bkpR2,
          newerSqlitePath: h.sqlitePath,
          outputSqlitePath: join(h.stateDir, 'sibling-staged.sqlite'),
          targetSchemaVersion: 4,
          expectedTenantId: 'tenant-11r',
        })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })

        // (b) Ambiguous in-place symlink alias refused before mutation!
        const aliasDir = join(h.root, 'alias-state-dir')
        await symlink(h.stateDir, aliasDir)
        await expect(recoverStoreForBinaryRollback({
          backupDir: bkpR2,
          newerSqlitePath: h.sqlitePath,
          outputSqlitePath: join(aliasDir, 'tenant-runtime.sqlite'),
          targetSchemaVersion: 4,
          expectedTenantId: 'tenant-11r',
        })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })

        // (c) Output inside --backup-dir refused before mutation!
        await expect(recoverStoreForBinaryRollback({
          backupDir: bkpR2,
          newerSqlitePath: h.sqlitePath,
          outputSqlitePath: join(bkpR2, 'staged-inside-bkp.sqlite'),
          targetSchemaVersion: 4,
          expectedTenantId: 'tenant-11r',
        })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })

        // (d) Out-of-place ingress inside --backup-dir refused before mutation!
        const isoOkDir = join(h.root, 'iso-ok-dir')
        await mkdir(isoOkDir, { recursive: true })
        await expect(recoverStoreForBinaryRollback({
          backupDir: bkpR2,
          newerSqlitePath: h.sqlitePath,
          outputSqlitePath: join(isoOkDir, 'staged.sqlite'),
          ingressSqlitePath: join(bkpR2, 'store-backup.sqlite'),
          targetSchemaVersion: 4,
          expectedTenantId: 'tenant-11r',
        })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })

        // (d2) Finding 1.1u: Escaping/broken symlinks on inferred deployments, ingress-pre-rollback,
        //      publish-current-pre-rollback.txt, parent-symlink ingress, and symlinked backupDir ALL refuse without mutation!
        const srcSnapRoot = join(h.stateDir, 'deployments', 'snapshots')
        await mkdir(join(srcSnapRoot, 'versions', 'v1'), { recursive: true })
        await writeFile(join(srcSnapRoot, 'current'), 'v99\n')
        const srcStateBeforeU = (await readdir(h.stateDir)).sort()
        const srcIngressBeforeU = await readFile(h.ingressSqlitePath)

        // (d2-i) Inferred <outputDir>/deployments symlink -> <sourceStateDir>/deployments
        const symDeployDir = join(h.root, 'sym-deploy-out')
        await mkdir(symDeployDir, { recursive: true })
        await symlink(join(h.stateDir, 'deployments'), join(symDeployDir, 'deployments'))
        await expect(recoverStoreForBinaryRollback({
          backupDir: bkpR2,
          newerSqlitePath: h.sqlitePath,
          outputSqlitePath: join(symDeployDir, 'staged.sqlite'),
          targetSchemaVersion: 4,
          expectedTenantId: 'tenant-11r',
        })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
        expect(await readFile(join(srcSnapRoot, 'current'), 'utf8')).toBe('v99\n')

        // (d2-ii) <outputDir>/ingress-pre-rollback symlink -> bkpR2 AND -> sourceStateDir
        const symIngBkpDir = join(h.root, 'sym-ing-bkp')
        await mkdir(symIngBkpDir, { recursive: true })
        const symIngBkpCopy = join(symIngBkpDir, 'ing.sqlite')
        await copyFile(h.ingressSqlitePath, symIngBkpCopy)
        await symlink(bkpR2, join(symIngBkpDir, 'ingress-pre-rollback'))
        await expect(recoverStoreForBinaryRollback({
          backupDir: bkpR2,
          newerSqlitePath: h.sqlitePath,
          outputSqlitePath: join(symIngBkpDir, 'staged.sqlite'),
          ingressSqlitePath: symIngBkpCopy,
          targetSchemaVersion: 4,
          expectedTenantId: 'tenant-11r',
        })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
        expect((await readdir(bkpR2)).sort()).toEqual(bkpFilesBefore)

        const symIngSrcDir = join(h.root, 'sym-ing-src')
        await mkdir(symIngSrcDir, { recursive: true })
        const symIngSrcCopy = join(symIngSrcDir, 'ing.sqlite')
        await copyFile(h.ingressSqlitePath, symIngSrcCopy)
        await symlink(h.stateDir, join(symIngSrcDir, 'ingress-pre-rollback'))
        await expect(recoverStoreForBinaryRollback({
          backupDir: bkpR2,
          newerSqlitePath: h.sqlitePath,
          outputSqlitePath: join(symIngSrcDir, 'staged.sqlite'),
          ingressSqlitePath: symIngSrcCopy,
          targetSchemaVersion: 4,
          expectedTenantId: 'tenant-11r',
        })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
        expect((await readdir(h.stateDir)).sort()).toEqual(srcStateBeforeU)

        // (d2-iii) Parent symlink ingress escaping outputDir to offline source root's ingress DB
        const symParentIngDir = join(h.root, 'sym-parent-ing')
        await mkdir(symParentIngDir, { recursive: true })
        await symlink(h.root, join(symParentIngDir, 'src-root-link'))
        await expect(recoverStoreForBinaryRollback({
          backupDir: bkpR2,
          newerSqlitePath: h.sqlitePath,
          outputSqlitePath: join(symParentIngDir, 'staged.sqlite'),
          ingressSqlitePath: join(symParentIngDir, 'src-root-link', 'ingress-routes.sqlite'),
          targetSchemaVersion: 4,
          expectedTenantId: 'tenant-11r',
        })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
        expect((await readFile(h.ingressSqlitePath)).equals(srcIngressBeforeU)).toBe(true)

        // (d2-iv) Broken symlinks on deployments, publish-current-pre-rollback.txt, and backupDir refused with zero mutation
        const brokenDir = join(h.root, 'broken-sym-out')
        await mkdir(brokenDir, { recursive: true })
        await symlink(join(h.root, 'nonexistent-target'), join(brokenDir, 'deployments'))
        await expect(recoverStoreForBinaryRollback({
          backupDir: bkpR2,
          newerSqlitePath: h.sqlitePath,
          outputSqlitePath: join(brokenDir, 'staged.sqlite'),
          targetSchemaVersion: 4,
          expectedTenantId: 'tenant-11r',
        })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })

        const brokenPtrDir = join(h.root, 'broken-ptr-out')
        await mkdir(brokenPtrDir, { recursive: true })
        await symlink(join(h.root, 'nonexistent-ptr'), join(brokenPtrDir, 'publish-current-pre-rollback.txt'))
        await expect(recoverStoreForBinaryRollback({
          backupDir: bkpR2,
          newerSqlitePath: h.sqlitePath,
          outputSqlitePath: join(brokenPtrDir, 'staged.sqlite'),
          targetSchemaVersion: 4,
          expectedTenantId: 'tenant-11r',
        })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })

        const symBkpLink = join(h.root, 'sym-bkp-dir')
        await symlink(h.stateDir, symBkpLink)
        await expect(createVerifiedStoreBackup({
          sqlitePath: h.sqlitePath,
          backupDir: symBkpLink,
          expectedTenantId: 'tenant-11r',
        })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })

        // (e) Permitted isolated output with isolated ingress copy & isolated publish root succeeds
        //     and stores auxiliary backup artifacts inside isoOkDir (NEVER mutating bkpR2 or source)!
        const isoIngress = join(isoOkDir, 'ingress-copy.sqlite')
        await copyFile(h.ingressSqlitePath, isoIngress)
        const isoPubRoot = join(isoOkDir, 'deployments', 'snapshots')
        await mkdir(join(isoPubRoot, 'versions', 'v1'), { recursive: true })
        await writeFile(join(isoPubRoot, 'current'), 'v99\n')

        if (canRunCli) {
          // CLI refuses same-dir sibling, omitted --skip-host-reconcile, symlink alias, AND 1.1u escaping/broken symlinks!
          const cliNoSkip = await runCli([
            'recover-rollback', '--backup-dir', bkpR2,
            '--newer-sqlite', h.sqlitePath, '--output-sqlite', join(isoOkDir, 'staged.sqlite'),
            '--target-schema-version', '4',
          ])
          expect(cliNoSkip.code).not.toBe(0)
          expect(cliNoSkip.stderr).toContain('INVALID_ARGUMENT')

          const cliSameDir = await runCli([
            'recover-rollback', '--backup-dir', bkpR2,
            '--newer-sqlite', h.sqlitePath, '--output-sqlite', join(h.stateDir, 'sibling-cli.sqlite'),
            '--target-schema-version', '4', '--skip-host-reconcile',
          ])
          expect(cliSameDir.code).not.toBe(0)
          expect(cliSameDir.stderr).toContain('INVALID_ARGUMENT')

          const cliAlias = await runCli([
            'recover-rollback', '--backup-dir', bkpR2,
            '--newer-sqlite', h.sqlitePath, '--output-sqlite', join(aliasDir, 'tenant-runtime.sqlite'),
            '--target-schema-version', '4', '--skip-host-reconcile',
          ])
          expect(cliAlias.code).not.toBe(0)
          expect(cliAlias.stderr).toContain('INVALID_ARGUMENT')

          const cliSymDeploy = await runCli([
            'recover-rollback', '--backup-dir', bkpR2,
            '--newer-sqlite', h.sqlitePath, '--output-sqlite', join(symDeployDir, 'staged.sqlite'),
            '--target-schema-version', '4', '--skip-host-reconcile',
          ])
          expect(cliSymDeploy.code).not.toBe(0)
          expect(cliSymDeploy.stderr).toContain('INVALID_ARGUMENT')
          expect(await readFile(join(srcSnapRoot, 'current'), 'utf8')).toBe('v99\n')

          const cliSymIngSrc = await runCli([
            'recover-rollback', '--backup-dir', bkpR2,
            '--newer-sqlite', h.sqlitePath, '--output-sqlite', join(symIngSrcDir, 'staged.sqlite'),
            '--ingress-sqlite', symIngSrcCopy,
            '--target-schema-version', '4', '--skip-host-reconcile',
          ])
          expect(cliSymIngSrc.code).not.toBe(0)
          expect(cliSymIngSrc.stderr).toContain('INVALID_ARGUMENT')
          expect((await readdir(h.stateDir)).sort()).toEqual(srcStateBeforeU)

          const cliSymParentIng = await runCli([
            'recover-rollback', '--backup-dir', bkpR2,
            '--newer-sqlite', h.sqlitePath, '--output-sqlite', join(symParentIngDir, 'staged.sqlite'),
            '--ingress-sqlite', join(symParentIngDir, 'src-root-link', 'ingress-routes.sqlite'),
            '--target-schema-version', '4', '--skip-host-reconcile',
          ])
          expect(cliSymParentIng.code).not.toBe(0)
          expect(cliSymParentIng.stderr).toContain('INVALID_ARGUMENT')
          expect((await readFile(h.ingressSqlitePath)).equals(srcIngressBeforeU)).toBe(true)

          const cliBrokenSym = await runCli([
            'recover-rollback', '--backup-dir', bkpR2,
            '--newer-sqlite', h.sqlitePath, '--output-sqlite', join(brokenDir, 'staged.sqlite'),
            '--target-schema-version', '4', '--skip-host-reconcile',
          ])
          expect(cliBrokenSym.code).not.toBe(0)
          expect(cliBrokenSym.stderr).toContain('INVALID_ARGUMENT')

          const cliIsoOk = await runCli([
            'recover-rollback', '--backup-dir', bkpR2,
            '--newer-sqlite', h.sqlitePath, '--output-sqlite', join(isoOkDir, 'staged.sqlite'),
            '--ingress-sqlite', isoIngress, '--publish-root', isoPubRoot,
            '--target-schema-version', '4', '--skip-host-reconcile',
          ])
          expect(cliIsoOk.code, `Isolated out-of-place CLI failed: ${cliIsoOk.stderr}`).toBe(0)
        } else {
          await recoverStoreForBinaryRollback({
            backupDir: bkpR2,
            newerSqlitePath: h.sqlitePath,
            outputSqlitePath: join(isoOkDir, 'staged.sqlite'),
            ingressSqlitePath: isoIngress,
            publishRoot: isoPubRoot,
            targetSchemaVersion: 4,
            expectedTenantId: 'tenant-11r',
          })
        }

        // Verify source SQLite, source directory entries (no new -wal/-shm sidecars!), source ledger
        // (`consumed_by_upgrade`), and input `bkpR2` are 100% UNTOUCHED, while isolated ingress &
        // current pointer backups live inside `isoOkDir`!
        expect((await readFile(h.sqlitePath)).equals(srcSqliteBefore)).toBe(true)
        expect((await readdir(h.stateDir)).sort()).toEqual(srcStateBeforeU)
        expect(await readFile(srcLedgerPath, 'utf8')).toBe(srcLedgerBefore)
        expect((await readdir(bkpR2)).sort()).toEqual(bkpFilesBefore)
        expect(await readdir(join(isoOkDir, 'ingress-pre-rollback'))).toContain('backup-manifest.json')
        expect(await readFile(join(isoOkDir, 'publish-current-pre-rollback.txt'), 'utf8')).toBe('v99\n')

        // Source store stays unpoisoned: subsequent upgrade succeeds cleanly!
        const bkpAfterIso = join(h.root, 'bkp-after-iso')
        const upAfter = await upgradeStoreWithVerifiedBackup({
          sqlitePath: h.sqlitePath, backupDir: bkpAfterIso, targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION, expectedTenantId: 'tenant-11r',
        })
        expect(upAfter.newSchemaVersion).toBe(CLOUD_DEPLOYMENT_SCHEMA_VERSION)
      }
    } finally {
      await rm(workDir, { recursive: true, force: true })
    }
  }, 180_000)

  it('consolidates legacy withdrawal identity, cross-schema rev-0 settlement, and read-only source-tree isolation across supported transitions', async () => {
    const workDir = await realpath(await mkdtemp(join('/tmp', 'dsh-pa-contracts-')))
    try {
      const {
        mod: v4Mod,
        runtimePlugin: v4RuntimePlugin,
        jsonlSessionPersistence: v4JsonlSessionPersistence,
      } = await loadLegacyV4ImFeishu(workDir)
      const route = { provider: 'deepseek-official', model: 'deepseek-chat' }
      const alice: VerifiedPerson = {
        provider: 'feishu',
        appId: 'cli_c11',
        tenantId: 'org_c11',
        family: 'open_id',
        value: 'ou_alice_c11',
      }
      class ContractReplyAdapter extends LlmAdapter {
        async *stream(): AsyncIterable<StreamChunk> {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: 'CONTRACT_REPLY_OK' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'CONTRACT_REPLY_OK' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }

      const shimReleaseDir = join(workDir, 'shim-rel-c11')
      const shimPkgDir = join(shimReleaseDir, 'node_modules', '@deepseek-ai', 'dsh-experimental-im-feishu')
      await mkdir(join(shimPkgDir, 'lib'), { recursive: true })
      await writeFile(join(shimPkgDir, 'package.json'), '{"type":"module"}\n')
      const storeRecoverySrcUrl = pathToFileURL(join(REPO_ROOT, 'packages/experimental/im-feishu/src/store-recovery.ts')).href
      await writeFile(join(shimPkgDir, 'lib', 'store-recovery.js'), `export * from ${JSON.stringify(storeRecoverySrcUrl)}\n`)
      const recoveryCliScript = join(REPO_ROOT, 'scripts/linux-release/octopus-store-recovery.mjs')
      const tsxEsmImport = import.meta.resolve('tsx/esm')
      const canRunCli = process.platform !== 'linux' || process.getuid?.() === 0
      const invokeRecoveryCli = async (args: readonly string[], releaseDir = shimReleaseDir) => {
        try {
          const res = await execFile(process.execPath, [
            '--import', tsxEsmImport,
            recoveryCliScript,
            ...args,
            '--release-dir', releaseDir,
          ], { env: { ...process.env } })
          return { code: 0, stdout: res.stdout, stderr: res.stderr }
        } catch (err) {
          const e = err as { code?: number; stdout?: string; stderr?: string }
          return { code: typeof e.code === 'number' ? e.code : 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' }
        }
      }

      const buildDirectEmployeeBundle = async (params: {
        readonly baseDir: string
        readonly tenantId: string
        readonly empId: string
        readonly empName: string
        readonly sourceRevision: number
        readonly promptText: string
        readonly inventory: Awaited<ReturnType<RemoteResidentAdminClient['probeCapabilities']>>['capabilities']
      }) => {
        const dir = join(params.baseDir, `${params.empId}-r${params.sourceRevision}-${randomUUID().slice(0, 6)}`)
        await mkdir(dir, { recursive: true })
        await writeFile(join(dir, 'guidelines.md'), `# ${params.empName}\n${params.promptText}\n`)
        const draft = await v4Mod.deriveCloudReleaseFromLocalAuthoring({
          source: {
            kind: 'employee',
            profile: {
              id: params.empId,
              name: params.empName,
              responsibility: params.promptText,
              instructions: params.promptText,
              revision: params.sourceRevision,
            },
          },
          tenantId: params.tenantId,
          projectCode: 'proj-a',
          workspaceDir: dir,
          selectedRelativePaths: ['guidelines.md'],
          guidelinesFile: 'guidelines.md',
          defaultModelRoute: route,
          defaultModelCredentialRef: 'cred-1',
          inventory: params.inventory,
          desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
        })
        return {
          manifest: draft.manifest,
          files: Array.from(draft.files.entries(), ([relativePath, content]) => ({ relativePath, content })),
        }
      }

      const setupTenant = async (label: string, tenantId: string, withStaticTask = false) => {
        const root = join(workDir, label)
        const stateDir = join(root, 'state')
        const wsDir = join(root, 'ws')
        const empWs = join(root, 'emp')
        await mkdir(stateDir, { recursive: true, mode: 0o700 })
        await mkdir(wsDir, { recursive: true, mode: 0o700 })
        await mkdir(empWs, { recursive: true, mode: 0o700 })
        await chmod(stateDir, 0o700)
        await chmod(wsDir, 0o700)
        await writeFile(join(wsDir, 'guidelines.md'), '# Project Guidelines\nFollow project checklist rules.\n')
        const cert = await generateSelfSignedCert(root)
        const registerPath = join(root, 'admin-register.json')
        await initAdminRegister({
          registerPath,
          tenantId,
          organizationName: `Org ${label}`,
          firstAdmin: {
            memberId: `admin-${label}`,
            displayName: `Admin ${label}`,
            sshPrincipal: `admin-${label}@host`,
            authorizedProjects: ['proj-a'],
          },
          hostActor: 'it-root',
        })
        const ingressSqlitePath = join(root, 'ingress-routes.sqlite')
        const sqlitePath = join(stateDir, 'tenant-runtime.sqlite')
        const routeSocketPath = join(root, 'ingress-route.sock')

        const startRoute = async () => {
          const ctx = new Context()
          await ctx.plugin(Storage)
          const backend = new SqliteStorageBackend({ path: ingressSqlitePath, journalMode: 'wal' })
          const key = `sqlite:c11-ir-${randomUUID().slice(0, 8)}`
          const unreg = ctx.storage.backend.register(key, backend)
          const facility = new DomainFacility(ctx, { backend: key, routes: {} })
          const store = new IngressDeploymentRouteStore(await facility.open(ingressDeploymentRouteDomainSpec))
          store.setDmBindingHooks({
            activateParticipantDmBinding: () => Promise.resolve({ status: 'activated', bindingKey: `bind-${tenantId}` }),
            revokeParticipantDmBinding: () => Promise.resolve({ revoked: true }),
          })
          await store.ensureTenantSeed({ tenantId, revisionId: 'rev-0', ingressEnabled: false })
          const srv = new IngressRouteIpcServer(routeSocketPath, tenantId, store)
          await srv.listen()
          return {
            close: async () => {
              await srv.close().catch(() => undefined)
              await facility.closeAll().catch(() => undefined)
              await backend.close().catch(() => undefined)
              unreg()
              await ctx.fiber.dispose().catch(() => undefined)
            },
          }
        }

        const boot = async (plugin: typeof runtimePlugin, sockName: string, mountWeb = false) => {
          const ctx = new Context()
          await mountAgentLoopTestDependencies(ctx)
          for (const toolName of ['ask_user_question', 'read', 'write', 'edit'] as const) {
            if (ctx.tools.get(toolName) === undefined) {
              ctx.tools.register(defineTool({
                name: toolName,
                description: toolName,
                parameters: { path: { type: 'string', description: 'path' } },
                output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
                execute: () => Promise.resolve('OK'),
              }))
            }
          }
          if (mountWeb) {
            const stubSearch: WebSearchProvider = {
              id: 'c11-stub-search',
              available: () => true,
              search: () => Promise.resolve({ sources: [], truncated: false }),
            }
            const stubFetch: WebFetchProvider = {
              id: 'c11-stub-fetch',
              available: () => true,
              fetch: req => Promise.resolve({
                url: req.url,
                finalUrl: req.url,
                statusCode: 200,
                contentType: 'text/plain',
                body: { kind: 'text', content: 'ok' },
                truncated: false,
              }),
            }
            await ctx.plugin(WebRuntime)
            ctx.web.registerSearchProvider(stubSearch)
            ctx.web.registerFetchProvider(stubFetch)
            await ctx.plugin(toolWeb)
          }
          ctx.llm.registerAdapter(['deepseek-official'], new ContractReplyAdapter())
          const sessDir = join(root, `sess-${sockName}`)
          await mkdir(sessDir, { recursive: true, mode: 0o700 })
          await ctx.plugin(plugin === v4RuntimePlugin ? v4JsonlSessionPersistence : JsonlSessionPersistence, {
            root: sessDir,
            compression: 'none',
          })
          await ctx.plugin(AgentLoop, { agents: [] })
          await ctx.plugin(Storage)
          if (withStaticTask) {
            const convs = new Map<string, { readonly profileId: string }>()
            ctx.provide('assistants' as never, {
              getProfile: (id: string) => Promise.resolve(id === 'static-emp' ? {} : undefined),
              getConversationBySession: (sessionId: string) => Promise.resolve(convs.get(sessionId)),
              createConversation: (profileId: string, rootSessionId: string) => {
                convs.set(rootSessionId, { profileId })
                return Promise.resolve()
              },
            } as never)
          }
          const fork = ctx.plugin(plugin, {
            tenantId,
            operatorIds: ['op-1'],
            stateDirectory: stateDir,
            cwd: wsDir,
            socketPath: join(root, sockName),
            resident: true,
            modelSelection: route,
            ...(withStaticTask
              ? {
                assistant: {
                  assistantId: 'static-emp',
                  chatId: 'oc_dm_alice',
                  projectCode: 'proj-a',
                  person: alice,
                },
                project: {
                  projectCode: 'proj-a',
                  sourcePath: wsDir,
                  publishRoot: join(root, 'static-publish'),
                  owners: [alice],
                  readers: [alice],
                },
              }
              : {}),
            adminTls: {
              host: '127.0.0.1',
              port: 0,
              certPath: cert.certPath,
              keyPath: cert.keyPath,
              adminRegisterPath: registerPath,
              authorizedProjects: ['proj-a'],
              availableModelRoutes: [route],
              provisionedModelCredentialRefs: ['cred-1'],
              ingressRouteSocketPath: routeSocketPath,
            },
          })
          await fork
          const addr = ctx.get('imAdminTlsAddress')
          const store = ctx.get('imCloudDeployment')
          const runtimeService = ctx.get('imRuntime')
          if (!addr || !store) throw new Error('missing imAdminTlsAddress / imCloudDeployment')
          let disposed = false
          return {
            addr,
            store,
            runtimeService,
            dispose: async () => {
              if (disposed) return
              disposed = true
              await fork.dispose().catch(() => undefined)
              await ctx.fiber.dispose().catch(() => undefined)
            },
          }
        }

        const enroll = async (port: number, store: CloudDeploymentStore, isLegacyV4: boolean) => {
          const Ctor = isLegacyV4 ? v4Mod.RemoteResidentAdminClient : RemoteResidentAdminClient
          const cli = new Ctor({
            endpointUrl: `https://127.0.0.1:${port}`,
            caCertPem: cert.certPem,
            serverCertSha256: cert.sha256,
          })
          const kp = isLegacyV4 ? v4Mod.generateDeviceKeyPair() : generateDeviceKeyPair()
          const beg = await cli.beginFirstAdminEnrollment({
            memberId: `admin-${label}`,
            deviceLabel: 'Device',
            publicKeyPem: kp.publicKeyPem,
          })
          await store.verifySshChallenge({
            tenantId,
            challengeId: beg.challengeId,
            nonce: beg.nonce,
            memberId: `admin-${label}`,
            deviceId: beg.deviceId,
            publicKeyFingerprint: kp.publicKeyFingerprint,
            verifiedSshPrincipal: `admin-${label}@host`,
            sshKeyKind: 'admin_personal',
          })
          const sig = isLegacyV4
            ? v4Mod.signDeviceProof(kp.privateKeyPem, beg.proofChallenge)
            : signDeviceProof(kp.privateKeyPem, beg.proofChallenge)
          const enr = await cli.completeFirstAdminEnrollment({
            enrollmentId: beg.enrollmentId,
            challengeId: beg.challengeId,
            signatureBase64: sig,
          })
          const caps = await cli.probeCapabilities()
          return { enr, caps }
        }

        return { root, stateDir, empWs, sqlitePath, ingressSqlitePath, startRoute, boot, enroll }
      }

      const waitDeliveryDone = async (svc: TenantRuntimeService, key: string, sid: string | null) => {
        const deadline = Date.now() + 10_000
        while (Date.now() < deadline) {
          const st = await svc.handleGetDelivery({
            id: 'g',
            type: 'get_delivery',
            deliveryKey: key,
            ...(sid !== null ? { sessionId: sid } : {}),
          })
          if (st.reconciliation.state === 'completed' || st.reconciliation.state === 'failed') return
          await new Promise(resolveDelay => setTimeout(resolveDelay, 20))
        }
      }

      const mkKey = (ev: string) => encodeIngressDeliveryKey({
        provider: 'feishu',
        appId: 'cli_c11',
        tenantId: 'org_c11',
        chatId: 'oc_dm_alice',
        senderId: alice.value,
        eventId: ev,
        senderFamily: 'open_id',
        chatType: 'p2p',
      })

      // -----------------------------------------------------------------------
      // Contract 1 (1.1v): Legacy unscoped (absent & empty withdrawnSharedEmployees),
      // mixed unscoped+scoped, and legacy digest-omitted scoped records across
      // rollback retries, v4 -> v5 upgrade, and same-schema v5 -> v5 rollback.
      // -----------------------------------------------------------------------
      {
        const t1 = await setupTenant('c1-leg-unscoped', 'tenant-c1')
        let r = await t1.startRoute()
        let b = await t1.boot(v4RuntimePlugin, 'v4-1.sock')
        const { enr, caps } = await t1.enroll(b.addr.port, b.store, true)
        await b.store.setSharedPublishing(b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken), true)
        const dev4 = b.store.authenticateDeviceToken(enr.deviceToken)
        const preEmp = await buildDirectEmployeeBundle({
          baseDir: t1.empWs, tenantId: 'tenant-c1', empId: 'emp-c1-pre', empName: 'Pre v1', sourceRevision: 1, promptText: 'pre v1', inventory: caps.capabilities,
        })
        const prePub = await b.store.publishSharedEmployee(dev4, preEmp.manifest, preEmp.files)
        const scopedPreEmp = await buildDirectEmployeeBundle({
          baseDir: t1.empWs, tenantId: 'tenant-c1', empId: 'emp-c1-scoped', empName: 'Scoped v1', sourceRevision: 1, promptText: 'scoped v1', inventory: caps.capabilities,
        })
        const scopedPrePub = await b.store.publishSharedEmployee(dev4, scopedPreEmp.manifest, scopedPreEmp.files)
        await b.dispose()
        await r.close()

        const bkpV4 = join(t1.root, 'bkp-v4')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: t1.sqlitePath, backupDir: bkpV4, expectedTenantId: 'tenant-c1' })

        r = await t1.startRoute()
        b = await t1.boot(runtimePlugin, 'v5-1.sock', true)
        const dev5 = b.store.authenticateDeviceToken(enr.deviceToken)
        const adm5 = b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
        await b.store.unpublishSharedEmployee(adm5, prePub.employee.employeeId, prePub.employee.revisionId)
        await b.store.unpublishSharedEmployee(adm5, scopedPrePub.employee.employeeId, scopedPrePub.employee.revisionId)
        const postEmp = await buildDirectEmployeeBundle({
          baseDir: t1.empWs, tenantId: 'tenant-c1', empId: 'emp-c1-post', empName: 'Post v1', sourceRevision: 1, promptText: 'post v1', inventory: caps.capabilities,
        })
        const postPub = await b.store.publishSharedEmployee(dev5, postEmp.manifest, postEmp.files)
        await b.store.unpublishSharedEmployee(adm5, postPub.employee.employeeId, postPub.employee.revisionId)
        const noDigestEmp = await buildDirectEmployeeBundle({
          baseDir: t1.empWs, tenantId: 'tenant-c1', empId: 'emp-c1-nodigest', empName: 'NoDigest v1', sourceRevision: 1, promptText: 'nodigest v1', inventory: caps.capabilities,
        })
        const noDigestPub = await b.store.publishSharedEmployee(dev5, noDigestEmp.manifest, noDigestEmp.files)
        await b.store.unpublishSharedEmployee(adm5, noDigestPub.employee.employeeId, noDigestPub.employee.revisionId)
        await b.dispose()
        await r.close()

        await recoverStoreForBinaryRollback({
          backupDir: bkpV4,
          newerSqlitePath: t1.sqlitePath,
          outputSqlitePath: t1.sqlitePath,
          ingressSqlitePath: t1.ingressSqlitePath,
          targetSchemaVersion: 4,
          expectedTenantId: 'tenant-c1',
        })

        // Rewrite rolled-back ledger into mixed legacy shape:
        // - `emp-c1-pre` & `emp-c1-post` remain ONLY in `withdrawnSharedEmployeeIds` (unscoped legacy)
        // - `emp-c1-scoped` keeps scoped record (replacement must survive v4 -> v5!)
        // - `emp-c1-nodigest` keeps scoped record WITHOUT `withdrawnManifestDigests` + legacy tombstone uploadRequestId
        const ledgerPath = join(t1.stateDir, 'revocations-carryforward.json')
        const ledgerObj = JSON.parse(await readFile(ledgerPath, 'utf8')) as {
          restoredStateSha256?: string
          preservedRevocations: {
            withdrawnSharedEmployeeIds?: string[]
            withdrawnSharedEmployees?: Array<Record<string, unknown>>
          }
        }
        ledgerObj.preservedRevocations.withdrawnSharedEmployees = (
          ledgerObj.preservedRevocations.withdrawnSharedEmployees ?? []
        ).filter(rec => rec.employeeId === scopedPrePub.employee.employeeId || rec.employeeId === noDigestPub.employee.employeeId)
          .map((rec) => {
            if (rec.employeeId === noDigestPub.employee.employeeId) {
              const copy = { ...rec }
              delete copy.withdrawnManifestDigests
              return copy
            }
            return rec
          })
        delete ledgerObj.restoredStateSha256
        {
          const rawDb = new DatabaseSync(t1.sqlitePath)
          for (const revId of [postPub.employee.revisionId, noDigestPub.employee.revisionId]) {
            const row = rawDb.prepare('SELECT value FROM "u_im_cloud_deployment_revisions" WHERE key = ?').get(revId) as
              | { readonly value: string }
              | undefined
            if (row !== undefined) {
              const parsed = JSON.parse(row.value) as Record<string, unknown>
              parsed.uploadRequestId = `reserved-before-binary-rollback:${revId}`
              rawDb.prepare('UPDATE "u_im_cloud_deployment_revisions" SET value = ? WHERE key = ?')
                .run(JSON.stringify(parsed), revId)
            }
          }
          rawDb.close()
        }
        await writeFile(ledgerPath, JSON.stringify(ledgerObj, null, 2))

        // Retry #1 and Retry #2 MUST both succeed and preserve ALL 4 withdrawn employees!
        const retry1 = await recoverStoreForBinaryRollback({
          backupDir: bkpV4,
          newerSqlitePath: t1.sqlitePath,
          outputSqlitePath: t1.sqlitePath,
          ingressSqlitePath: t1.ingressSqlitePath,
          targetSchemaVersion: 4,
          expectedTenantId: 'tenant-c1',
        })
        expect(retry1.preservedRevocations.withdrawnSharedEmployeeIds).toEqual(
          expect.arrayContaining([
            prePub.employee.employeeId,
            postPub.employee.employeeId,
            scopedPrePub.employee.employeeId,
            noDigestPub.employee.employeeId,
          ]),
        )
        const retry2 = await recoverStoreForBinaryRollback({
          backupDir: bkpV4,
          newerSqlitePath: t1.sqlitePath,
          outputSqlitePath: t1.sqlitePath,
          ingressSqlitePath: t1.ingressSqlitePath,
          targetSchemaVersion: 4,
          expectedTenantId: 'tenant-c1',
        })
        expect(retry2.preservedRevocations.withdrawnSharedEmployeeIds).toEqual(retry1.preservedRevocations.withdrawnSharedEmployeeIds)

        // Also verify empty-array `withdrawnSharedEmployees: []` still keeps legacy unscoped IDs across retry #3!
        const afterRetry2Ledger = JSON.parse(await readFile(ledgerPath, 'utf8')) as typeof ledgerObj
        const noDigestAfterRetry2 = afterRetry2Ledger.preservedRevocations.withdrawnSharedEmployees?.find(
          rec => rec.employeeId === noDigestPub.employee.employeeId,
        )
        expect(Array.isArray(noDigestAfterRetry2?.withdrawnManifestDigests)).toBe(true)
        expect((noDigestAfterRetry2?.withdrawnManifestDigests as string[]).length).toBeGreaterThan(0)

        // On rolled-back v4: uniquely 1-to-1 legacy-unscoped `postEmp` exact replay MUST already fail on live v4 (409),
        // while a clean v2 replacement for `emp-c1-scoped` publishes cleanly!
        const scopedCleanV2 = await buildDirectEmployeeBundle({
          baseDir: t1.empWs, tenantId: 'tenant-c1', empId: 'emp-c1-scoped', empName: 'Scoped Clean v2', sourceRevision: 2, promptText: 'scoped clean v2', inventory: caps.capabilities,
        })
        r = await t1.startRoute()
        b = await t1.boot(v4RuntimePlugin, 'v4-2.sock')
        const dev4After = b.store.authenticateDeviceToken(enr.deviceToken)
        await expect(b.store.publishSharedEmployee(dev4After, postEmp.manifest, postEmp.files))
          .rejects.toMatchObject({ statusCode: 409 })
        await b.store.publishSharedEmployee(dev4After, scopedCleanV2.manifest, scopedCleanV2.files)
        await b.dispose()
        await r.close()

        // Re-upgrade v4 -> v5:
        // - legacy unscoped `postEmp` MUST be withdrawn
        // - scoped clean replacement `scopedCleanV2` MUST survive active
        // - legacy digest-omitted `noDigestEmp` exact replay MUST fail with 409 CAS_CONFLICT!
        const bkpC2 = join(t1.root, 'bkp-c2')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: t1.sqlitePath, backupDir: bkpC2, expectedTenantId: 'tenant-c1' })
        r = await t1.startRoute()
        b = await t1.boot(runtimePlugin, 'v5-2.sock', true)
        const dev5C2 = b.store.authenticateDeviceToken(enr.deviceToken)
        const activeIds = b.store.listSharedEmployees(dev5C2).employees.map(e => e.employeeId)
        expect(activeIds).toContain(scopedPrePub.employee.employeeId)
        expect(activeIds).not.toContain(postPub.employee.employeeId)
        expect(activeIds).not.toContain(prePub.employee.employeeId)
        await expect(b.store.publishSharedEmployee(dev5C2, noDigestEmp.manifest, noDigestEmp.files))
          .rejects.toMatchObject({ statusCode: 409, code: 'CAS_CONFLICT' })
        await b.dispose()
        await r.close()
      }

      // -----------------------------------------------------------------------
      // Contract 2 (1.1w): Cross-schema rev-0 settlement preservation across
      // v4 -> v5 upgrade, v5 -> v4 binary rollback + retry (on actual legacy v4),
      // v4 -> v5 re-upgrade, Cycle-2 v5 -> v4 rollback, v5 -> v5 rollback, and
      // restart for hybrid conversational + checklist + cloud-only + unsettled allow control.
      // -----------------------------------------------------------------------
      {
        const hyb = await setupTenant('c2-hyb', 'tenant-c2h', true)
        let r = await hyb.startRoute()
        let b = await hyb.boot(v4RuntimePlugin, 'v4-1.sock')
        expect(b.runtimeService).toBeDefined()
        await hyb.enroll(b.addr.port, b.store, true)
        const refRes = await b.runtimeService!.handleRouteCommand({
          id: 'ref-c2',
          type: 'route_command',
          deliveryKey: mkKey('ev_c2_ref'),
          requestId: randomUUID(),
          operatorId: 'op-1',
          command: 'refresh',
        })
        expect(refRes.status).toBe('completed')

        // Settled on v4 before upgrade (checklist confirmed + lost):
        const v4TaskConfKey = mkKey('ev_c2_v4_tconf')
        const v4TaskLostKey = mkKey('ev_c2_v4_tlost')
        const subV4Conf = await b.runtimeService!.handleSubmitDelivery({
          id: 's1', type: 'submit_delivery', deliveryKey: v4TaskConfKey, requestId: randomUUID(),
          operatorId: 'op-1', prompt: '帮我看看申报材料做个清单 v4conf', sessionId: null, clientTimeZone: 'UTC',
        })
        await waitDeliveryDone(b.runtimeService!, v4TaskConfKey, subV4Conf.sessionId)
        await b.runtimeService!.handleSettleResult({ id: 'st1', type: 'settle_result', deliveryKey: v4TaskConfKey, outcome: 'confirmed', messageId: 'om_v4_c' })
        const subV4Lost = await b.runtimeService!.handleSubmitDelivery({
          id: 's2', type: 'submit_delivery', deliveryKey: v4TaskLostKey, requestId: randomUUID(),
          operatorId: 'op-1', prompt: '帮我看看申报材料做个清单 v4lost', sessionId: null, clientTimeZone: 'UTC',
        })
        await waitDeliveryDone(b.runtimeService!, v4TaskLostKey, subV4Lost.sessionId)
        await b.runtimeService!.handleSettleResult({ id: 'st2', type: 'settle_result', deliveryKey: v4TaskLostKey, outcome: 'lost', messageId: null })

        // Admitted on v4 pre-backup, left pending (to be settled on v5) + unsettled ordinary control:
        const preConvConfKey = mkKey('ev_c2_pre_cconf')
        const preConvLostKey = mkKey('ev_c2_pre_clost')
        const preTaskConfKey = mkKey('ev_c2_pre_tconf')
        const preTaskLostKey = mkKey('ev_c2_pre_tlost')
        const unsettledAllowKey = mkKey('ev_c2_unsettled_allow')
        const subPreCC = await b.runtimeService!.handleSubmitDelivery({
          id: 's3', type: 'submit_delivery', deliveryKey: preConvConfKey, requestId: randomUUID(),
          operatorId: 'op-1', prompt: 'hello pre conv conf', sessionId: null, clientTimeZone: 'UTC',
        })
        await waitDeliveryDone(b.runtimeService!, preConvConfKey, subPreCC.sessionId)
        const subPreCL = await b.runtimeService!.handleSubmitDelivery({
          id: 's4', type: 'submit_delivery', deliveryKey: preConvLostKey, requestId: randomUUID(),
          operatorId: 'op-1', prompt: 'hello pre conv lost', sessionId: null, clientTimeZone: 'UTC',
        })
        await waitDeliveryDone(b.runtimeService!, preConvLostKey, subPreCL.sessionId)
        const subPreTC = await b.runtimeService!.handleSubmitDelivery({
          id: 's5', type: 'submit_delivery', deliveryKey: preTaskConfKey, requestId: randomUUID(),
          operatorId: 'op-1', prompt: '帮我看看申报材料做个清单 preconf', sessionId: null, clientTimeZone: 'UTC',
        })
        await waitDeliveryDone(b.runtimeService!, preTaskConfKey, subPreTC.sessionId)
        const subPreTL = await b.runtimeService!.handleSubmitDelivery({
          id: 's6', type: 'submit_delivery', deliveryKey: preTaskLostKey, requestId: randomUUID(),
          operatorId: 'op-1', prompt: '帮我看看申报材料做个清单 prelost', sessionId: null, clientTimeZone: 'UTC',
        })
        await waitDeliveryDone(b.runtimeService!, preTaskLostKey, subPreTL.sessionId)
        const subAllow = await b.runtimeService!.handleSubmitDelivery({
          id: 's7', type: 'submit_delivery', deliveryKey: unsettledAllowKey, requestId: randomUUID(),
          operatorId: 'op-1', prompt: 'hello ordinary unsettled', sessionId: null, clientTimeZone: 'UTC',
        })
        await waitDeliveryDone(b.runtimeService!, unsettledAllowKey, subAllow.sessionId)
        await b.dispose()
        await r.close()

        // Upgrade v4 -> v5: v4-settled checklist MUST immediately enforce deny/uncertain on v5!
        const bkpHybV4 = join(hyb.root, 'bkp-hyb-v4')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: hyb.sqlitePath, backupDir: bkpHybV4, expectedTenantId: 'tenant-c2h' })
        r = await hyb.startRoute()
        b = await hyb.boot(runtimePlugin, 'v5-1.sock')
        expect((await b.runtimeService!.handleAuthorizeResult({ id: 'a1', type: 'authorize_result', deliveryKey: v4TaskConfKey, sessionId: subV4Conf.sessionId })).decision).toBe('deny')
        expect((await b.runtimeService!.handleAuthorizeResult({ id: 'a2', type: 'authorize_result', deliveryKey: v4TaskLostKey, sessionId: subV4Lost.sessionId })).decision).toBe('uncertain')
        expect((await b.runtimeService!.handleAuthorizeResult({ id: 'a3', type: 'authorize_result', deliveryKey: unsettledAllowKey, sessionId: subAllow.sessionId })).decision).toBe('allow')

        // Settle pre-backup + post-backup deliveries on v5:
        await b.runtimeService!.handleSettleResult({ id: 'st3', type: 'settle_result', deliveryKey: preConvConfKey, outcome: 'confirmed', messageId: 'om_pcc' })
        await b.runtimeService!.handleSettleResult({ id: 'st4', type: 'settle_result', deliveryKey: preConvLostKey, outcome: 'lost', messageId: null })
        await b.runtimeService!.handleSettleResult({ id: 'st5', type: 'settle_result', deliveryKey: preTaskConfKey, outcome: 'confirmed', messageId: 'om_ptc' })
        await b.runtimeService!.handleSettleResult({ id: 'st6', type: 'settle_result', deliveryKey: preTaskLostKey, outcome: 'lost', messageId: null })
        const postConvLostKey = mkKey('ev_c2_post_clost')
        const subPostCL = await b.runtimeService!.handleSubmitDelivery({
          id: 's8', type: 'submit_delivery', deliveryKey: postConvLostKey, requestId: randomUUID(),
          operatorId: 'op-1', prompt: 'hello post conv lost', sessionId: null, clientTimeZone: 'UTC',
        })
        await waitDeliveryDone(b.runtimeService!, postConvLostKey, subPostCL.sessionId)
        await b.runtimeService!.handleSettleResult({ id: 'st7', type: 'settle_result', deliveryKey: postConvLostKey, outcome: 'lost', messageId: null })
        await b.dispose()
        await r.close()

        // Binary rollback v5 -> v4 AND immediate retry:
        await recoverStoreForBinaryRollback({
          backupDir: bkpHybV4, newerSqlitePath: hyb.sqlitePath, outputSqlitePath: hyb.sqlitePath,
          ingressSqlitePath: hyb.ingressSqlitePath, targetSchemaVersion: 4, expectedTenantId: 'tenant-c2h',
        })
        await recoverStoreForBinaryRollback({
          backupDir: bkpHybV4, newerSqlitePath: hyb.sqlitePath, outputSqlitePath: hyb.sqlitePath,
          ingressSqlitePath: hyb.ingressSqlitePath, targetSchemaVersion: 4, expectedTenantId: 'tenant-c2h',
        })

        // Boot ACTUAL legacy v4 runtime and verify every settled delivery + unsettled allow control!
        r = await hyb.startRoute()
        b = await hyb.boot(v4RuntimePlugin, 'v4-rb.sock')
        expect((await b.runtimeService!.handleAuthorizeResult({ id: 'r1', type: 'authorize_result', deliveryKey: v4TaskConfKey, sessionId: subV4Conf.sessionId })).decision).toBe('deny')
        expect((await b.runtimeService!.handleAuthorizeResult({ id: 'r2', type: 'authorize_result', deliveryKey: v4TaskLostKey, sessionId: subV4Lost.sessionId })).decision).toBe('uncertain')
        expect((await b.runtimeService!.handleAuthorizeResult({ id: 'r3', type: 'authorize_result', deliveryKey: preConvConfKey, sessionId: subPreCC.sessionId })).decision).toBe('deny')
        expect((await b.runtimeService!.handleAuthorizeResult({ id: 'r4', type: 'authorize_result', deliveryKey: preConvLostKey, sessionId: subPreCL.sessionId })).decision).toBe('uncertain')
        expect((await b.runtimeService!.handleAuthorizeResult({ id: 'r5', type: 'authorize_result', deliveryKey: preTaskConfKey, sessionId: subPreTC.sessionId })).decision).toBe('deny')
        expect((await b.runtimeService!.handleAuthorizeResult({ id: 'r6', type: 'authorize_result', deliveryKey: preTaskLostKey, sessionId: subPreTL.sessionId })).decision).toBe('uncertain')
        expect((await b.runtimeService!.handleAuthorizeResult({ id: 'r7', type: 'authorize_result', deliveryKey: postConvLostKey, sessionId: subPostCL.sessionId })).decision).toBe('uncertain')
        expect((await b.runtimeService!.handleAuthorizeResult({ id: 'r8', type: 'authorize_result', deliveryKey: unsettledAllowKey, sessionId: subAllow.sessionId })).decision).toBe('allow')
        await b.dispose()
        await r.close()

        // Re-upgrade v4 -> v5: unwraps guard revision cleanly and preserves every decision across restart & Cycle-2 v5 -> v4 rollback!
        const bkpHybC2 = join(hyb.root, 'bkp-hyb-c2')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: hyb.sqlitePath, backupDir: bkpHybC2, expectedTenantId: 'tenant-c2h' })
        {
          const checkDb = new DatabaseSync(hyb.sqlitePath, { readOnly: true })
          const guardRow = checkDb.prepare('SELECT key FROM "u_im_cloud_deployment_revisions" WHERE key = ?').get('rev-settled-v4-guard')
          checkDb.close()
          expect(guardRow).toBeUndefined()
        }
        r = await hyb.startRoute()
        b = await hyb.boot(runtimePlugin, 'v5-c2.sock')
        expect((await b.runtimeService!.handleAuthorizeResult({ id: 'u1', type: 'authorize_result', deliveryKey: preConvConfKey, sessionId: subPreCC.sessionId })).decision).toBe('deny')
        expect((await b.runtimeService!.handleAuthorizeResult({ id: 'u2', type: 'authorize_result', deliveryKey: preConvLostKey, sessionId: subPreCL.sessionId })).decision).toBe('uncertain')
        expect((await b.runtimeService!.handleAuthorizeResult({ id: 'u3', type: 'authorize_result', deliveryKey: preTaskConfKey, sessionId: subPreTC.sessionId })).decision).toBe('deny')
        expect((await b.runtimeService!.handleAuthorizeResult({ id: 'u4', type: 'authorize_result', deliveryKey: preTaskLostKey, sessionId: subPreTL.sessionId })).decision).toBe('uncertain')
        expect((await b.runtimeService!.handleAuthorizeResult({ id: 'u5', type: 'authorize_result', deliveryKey: postConvLostKey, sessionId: subPostCL.sessionId })).decision).toBe('uncertain')
        expect((await b.runtimeService!.handleAuthorizeResult({ id: 'u6', type: 'authorize_result', deliveryKey: unsettledAllowKey, sessionId: subAllow.sessionId })).decision).toBe('allow')
        await b.dispose()
        await r.close()

        // Cycle-2 v5 -> v4 binary rollback (with Cycle-2 backup already containing guard tombstones) + retry MUST succeed cleanly!
        await recoverStoreForBinaryRollback({
          backupDir: bkpHybC2, newerSqlitePath: hyb.sqlitePath, outputSqlitePath: hyb.sqlitePath,
          ingressSqlitePath: hyb.ingressSqlitePath, targetSchemaVersion: 4, expectedTenantId: 'tenant-c2h',
        })
        await recoverStoreForBinaryRollback({
          backupDir: bkpHybC2, newerSqlitePath: hyb.sqlitePath, outputSqlitePath: hyb.sqlitePath,
          ingressSqlitePath: hyb.ingressSqlitePath, targetSchemaVersion: 4, expectedTenantId: 'tenant-c2h',
        })

        // Cloud-only rev-0 flow (enableStaticTask=false) across v5 -> v4 rollback + restart + v4 -> v5 re-upgrade:
        const co = await setupTenant('c2-co', 'tenant-c2c', false)
        r = await co.startRoute()
        b = await co.boot(v4RuntimePlugin, 'v4-co.sock')
        await co.enroll(b.addr.port, b.store, true)
        const coPreConfKey = mkKey('ev_c2_co_pconf')
        const coPreLostKey = mkKey('ev_c2_co_plost')
        const coAllowKey = mkKey('ev_c2_co_allow')
        const subCoPC = await b.runtimeService!.handleSubmitDelivery({
          id: 'cs1', type: 'submit_delivery', deliveryKey: coPreConfKey, requestId: randomUUID(),
          operatorId: 'op-1', prompt: 'co pre conf', sessionId: null, clientTimeZone: 'UTC',
        })
        await waitDeliveryDone(b.runtimeService!, coPreConfKey, subCoPC.sessionId)
        const subCoPL = await b.runtimeService!.handleSubmitDelivery({
          id: 'cs2', type: 'submit_delivery', deliveryKey: coPreLostKey, requestId: randomUUID(),
          operatorId: 'op-1', prompt: 'co pre lost', sessionId: null, clientTimeZone: 'UTC',
        })
        await waitDeliveryDone(b.runtimeService!, coPreLostKey, subCoPL.sessionId)
        const subCoAllow = await b.runtimeService!.handleSubmitDelivery({
          id: 'cs3', type: 'submit_delivery', deliveryKey: coAllowKey, requestId: randomUUID(),
          operatorId: 'op-1', prompt: 'co allow', sessionId: null, clientTimeZone: 'UTC',
        })
        await waitDeliveryDone(b.runtimeService!, coAllowKey, subCoAllow.sessionId)
        await b.dispose()
        await r.close()

        const bkpCoV4 = join(co.root, 'bkp-co-v4')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: co.sqlitePath, backupDir: bkpCoV4, expectedTenantId: 'tenant-c2c' })
        r = await co.startRoute()
        b = await co.boot(runtimePlugin, 'v5-co.sock')
        await b.runtimeService!.handleSettleResult({ id: 'cst1', type: 'settle_result', deliveryKey: coPreConfKey, outcome: 'confirmed', messageId: 'om_co_1' })
        await b.runtimeService!.handleSettleResult({ id: 'cst2', type: 'settle_result', deliveryKey: coPreLostKey, outcome: 'lost', messageId: null })
        const coPostConfKey = mkKey('ev_c2_co_postc')
        const subCoPostC = await b.runtimeService!.handleSubmitDelivery({
          id: 'cs4', type: 'submit_delivery', deliveryKey: coPostConfKey, requestId: randomUUID(),
          operatorId: 'op-1', prompt: 'co post conf', sessionId: null, clientTimeZone: 'UTC',
        })
        await waitDeliveryDone(b.runtimeService!, coPostConfKey, subCoPostC.sessionId)
        await b.runtimeService!.handleSettleResult({ id: 'cst3', type: 'settle_result', deliveryKey: coPostConfKey, outcome: 'confirmed', messageId: 'om_co_2' })
        await b.dispose()
        await r.close()

        await recoverStoreForBinaryRollback({
          backupDir: bkpCoV4, newerSqlitePath: co.sqlitePath, outputSqlitePath: co.sqlitePath,
          ingressSqlitePath: co.ingressSqlitePath, targetSchemaVersion: 4, expectedTenantId: 'tenant-c2c',
        })
        r = await co.startRoute()
        b = await co.boot(v4RuntimePlugin, 'v4-co-rb.sock')
        expect((await b.runtimeService!.handleAuthorizeResult({ id: 'cr1', type: 'authorize_result', deliveryKey: coPreConfKey, sessionId: subCoPC.sessionId })).decision).toBe('deny')
        expect((await b.runtimeService!.handleAuthorizeResult({ id: 'cr2', type: 'authorize_result', deliveryKey: coPreLostKey, sessionId: subCoPL.sessionId })).decision).toBe('uncertain')
        expect((await b.runtimeService!.handleAuthorizeResult({ id: 'cr3', type: 'authorize_result', deliveryKey: coPostConfKey, sessionId: subCoPostC.sessionId })).decision).toBe('deny')
        expect((await b.runtimeService!.handleAuthorizeResult({ id: 'cr4', type: 'authorize_result', deliveryKey: coAllowKey, sessionId: subCoAllow.sessionId })).decision).toBe('allow')
        await b.dispose()
        await r.close()
      }

      // -----------------------------------------------------------------------
      // Contract 3 (1.1x): Source-tree subdirectory refusal, zero WAL sidecars on
      // failed pre-flight, symlinked `-wal` fail-closed refusal, and strictly
      // read-only (0500/0400) source & backup out-of-place recovery.
      // -----------------------------------------------------------------------
      {
        const iso = await setupTenant('c3-iso', 'tenant-c3')
        let r = await iso.startRoute()
        let b = await iso.boot(v4RuntimePlugin, 'v4-1.sock')
        const { enr, caps } = await iso.enroll(b.addr.port, b.store, true)
        await b.store.setSharedPublishing(b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken), true)
        const dev4 = b.store.authenticateDeviceToken(enr.deviceToken)
        const walEmp = await buildDirectEmployeeBundle({
          baseDir: iso.empWs, tenantId: 'tenant-c3', empId: 'emp-c3-wal', empName: 'Wal Emp', sourceRevision: 1, promptText: 'wal emp', inventory: caps.capabilities,
        })
        const walPub = await b.store.publishSharedEmployee(dev4, walEmp.manifest, walEmp.files)
        await b.dispose()
        await r.close()

        const bkpIso = join(iso.root, 'bkp-v4')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: iso.sqlitePath, backupDir: bkpIso, expectedTenantId: 'tenant-c3' })

        // (a) Out-of-place inside `<sourceDir>/sub-oop/staged.sqlite` (direct & external symlink) refused before mutation:
        const entriesBefore = (await readdir(iso.stateDir)).sort()
        await expect(recoverStoreForBinaryRollback({
          backupDir: bkpIso,
          newerSqlitePath: iso.sqlitePath,
          outputSqlitePath: join(iso.stateDir, 'sub-oop', 'staged.sqlite'),
          targetSchemaVersion: 4,
          expectedTenantId: 'tenant-c3',
        })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
        expect((await readdir(iso.stateDir)).sort()).toEqual(entriesBefore)
        if (canRunCli) {
          const subOopCli = await invokeRecoveryCli([
            'recover-rollback', '--backup-dir', bkpIso,
            '--newer-sqlite', iso.sqlitePath,
            '--output-sqlite', join(iso.stateDir, 'sub-oop', 'staged.sqlite'),
            '--target-schema-version', '4', '--skip-host-reconcile',
          ])
          expect(subOopCli.code).not.toBe(0)
          expect((await readdir(iso.stateDir)).sort()).toEqual(entriesBefore)
        }

        // (b) Failed pre-flight `backup`, `upgrade`, and in-place `recover-rollback` create ZERO `-wal`/`-shm` sidecars:
        await expect(createVerifiedStoreBackup({
          sqlitePath: iso.sqlitePath,
          backupDir: join(iso.root, 'bkp-fail'),
          expectedTenantId: 'tenant-wrong',
        })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
        expect((await readdir(iso.stateDir)).sort()).toEqual(entriesBefore)
        await expect(upgradeStoreWithVerifiedBackup({
          sqlitePath: iso.sqlitePath,
          backupDir: join(iso.root, 'upg-fail'),
          expectedTenantId: 'tenant-wrong',
        })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
        expect((await readdir(iso.stateDir)).sort()).toEqual(entriesBefore)
        await expect(recoverStoreForBinaryRollback({
          backupDir: bkpIso,
          newerSqlitePath: iso.sqlitePath,
          outputSqlitePath: iso.sqlitePath,
          targetSchemaVersion: 4,
          expectedTenantId: 'tenant-wrong',
        })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
        expect((await readdir(iso.stateDir)).sort()).toEqual(entriesBefore)

        // (c) Strictly read-only (0500 dir / 0400 files) source & backup out-of-place succeeds cleanly:
        const roOutDir = join(iso.root, 'ro-out')
        await chmod(iso.sqlitePath, 0o400)
        await chmod(iso.stateDir, 0o500)
        await chmod(join(bkpIso, 'store-backup.sqlite'), 0o400)
        await chmod(join(bkpIso, 'backup-manifest.json'), 0o400)
        await chmod(bkpIso, 0o500)
        try {
          const roRes = await recoverStoreForBinaryRollback({
            backupDir: bkpIso,
            newerSqlitePath: iso.sqlitePath,
            outputSqlitePath: join(roOutDir, 'staged.sqlite'),
            targetSchemaVersion: 4,
            expectedTenantId: 'tenant-c3',
          })
          expect(roRes.restoredSchemaVersion).toBe(4)
          if (canRunCli) {
            const roCli = await invokeRecoveryCli([
              'recover-rollback', '--backup-dir', bkpIso,
              '--newer-sqlite', iso.sqlitePath,
              '--output-sqlite', join(iso.root, 'ro-out-cli', 'staged.sqlite'),
              '--target-schema-version', '4', '--skip-host-reconcile',
            ])
            expect(roCli.code, `Read-only CLI failed: ${roCli.stderr}`).toBe(0)
          }
        } finally {
          await chmod(iso.stateDir, 0o700).catch(() => undefined)
          await chmod(iso.sqlitePath, 0o600).catch(() => undefined)
          await chmod(bkpIso, 0o700).catch(() => undefined)
          await chmod(join(bkpIso, 'store-backup.sqlite'), 0o600).catch(() => undefined)
          await chmod(join(bkpIso, 'backup-manifest.json'), 0o600).catch(() => undefined)
        }

        // (d) Symlinked `-wal` sidecar holding an uncheckpointed withdrawal fails closed (never silently skipped):
        r = await iso.startRoute()
        b = await iso.boot(runtimePlugin, 'v5-wal.sock', true)
        await b.store.unpublishSharedEmployee(
          b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken),
          walPub.employee.employeeId,
          walPub.employee.revisionId,
        )
        const walSnapDir = join(iso.root, 'wal-snap')
        await mkdir(walSnapDir, { recursive: true })
        await copyFile(iso.sqlitePath, join(walSnapDir, 'tenant-runtime.sqlite'))
        const hasLiveWal = await lstat(`${iso.sqlitePath}-wal`).then(() => true).catch(() => false)
        expect(hasLiveWal).toBe(true)
        await copyFile(`${iso.sqlitePath}-wal`, join(iso.root, 'captured-wal'))
        await symlink(join(iso.root, 'captured-wal'), join(walSnapDir, 'tenant-runtime.sqlite-wal'))
        await b.dispose()
        await r.close()
        await expect(recoverStoreForBinaryRollback({
          backupDir: bkpIso,
          newerSqlitePath: join(walSnapDir, 'tenant-runtime.sqlite'),
          outputSqlitePath: join(iso.root, 'wal-sym-out', 'staged.sqlite'),
          targetSchemaVersion: 4,
          expectedTenantId: 'tenant-c3',
        })).rejects.toMatchObject({ code: 'STORE_INVALID' })
        await unlink(join(walSnapDir, 'tenant-runtime.sqlite-wal')).catch(() => undefined)
      }
    } finally {
      await rm(workDir, { recursive: true, force: true })
    }
  }, 180_000)

  it('preserves legacy withdrawal replacements, independent two-channel rev-0 settlements, and in-place publish-root isolation across v4/v5 cycles', async () => {
    const workDir = await realpath(await mkdtemp(join('/tmp', 'dsh-pa-yzaa-')))
    try {
      const {
        mod: v4Mod,
        runtimePlugin: v4RuntimePlugin,
        jsonlSessionPersistence: v4JsonlSessionPersistence,
      } = await loadLegacyV4ImFeishu(workDir)
      const alice: VerifiedPerson = {
        provider: 'feishu',
        appId: 'cli_yzaa',
        tenantId: 'org_yzaa',
        family: 'open_id',
        value: 'ou_alice_yzaa',
      }
      const route = { provider: 'deepseek-official', model: 'deepseek-chat' }
      const shimReleaseDir = join(workDir, 'shim-rel-yzaa')
      const shimPkgDir = join(shimReleaseDir, 'node_modules', '@deepseek-ai', 'dsh-experimental-im-feishu')
      await mkdir(join(shimPkgDir, 'lib'), { recursive: true })
      await writeFile(join(shimPkgDir, 'package.json'), '{"type":"module"}\n')
      const storeRecoverySrcUrl = pathToFileURL(join(REPO_ROOT, 'packages/experimental/im-feishu/src/store-recovery.ts')).href
      await writeFile(join(shimPkgDir, 'lib', 'store-recovery.js'), `export * from ${JSON.stringify(storeRecoverySrcUrl)}\n`)
      const recoveryCliScript = join(REPO_ROOT, 'scripts/linux-release/octopus-store-recovery.mjs')
      const tsxEsmImport = import.meta.resolve('tsx/esm')
      const canRunCli = process.platform !== 'linux' || process.getuid?.() === 0
      const invokeRecoveryCli = async (args: readonly string[]) => {
        try {
          const res = await execFile(process.execPath, [
            '--import', tsxEsmImport,
            recoveryCliScript,
            ...args,
            '--release-dir', shimReleaseDir,
          ], { env: { ...process.env, NODE_USE_ENV_PROXY: '0' } })
          return { code: 0, stdout: res.stdout, stderr: res.stderr }
        } catch (err) {
          const e = err as { code?: number; stdout?: string; stderr?: string }
          return { code: typeof e.code === 'number' ? e.code : 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' }
        }
      }

      const buildDirectEmp = async (params: {
        readonly baseDir: string
        readonly tenantId: string
        readonly empId: string
        readonly empName: string
        readonly sourceRevision: number
        readonly promptText: string
        readonly inventory: Parameters<typeof deriveCloudReleaseFromLocalAuthoring>[0]['inventory']
      }) => {
        const dir = join(params.baseDir, `${params.empId}-r${params.sourceRevision}-${randomUUID().slice(0, 6)}`)
        await mkdir(dir, { recursive: true, mode: 0o700 })
        await writeFile(join(dir, 'guidelines.md'), `# ${params.empName}\n${params.promptText}\n`)
        const draft = await deriveCloudReleaseFromLocalAuthoring({
          source: {
            kind: 'employee',
            profile: {
              id: params.empId,
              name: params.empName,
              responsibility: params.promptText,
              instructions: params.promptText,
              revision: params.sourceRevision,
            },
          },
          tenantId: params.tenantId,
          projectCode: 'proj-a',
          workspaceDir: dir,
          selectedRelativePaths: ['guidelines.md'],
          guidelinesFile: 'guidelines.md',
          defaultModelRoute: route,
          defaultModelCredentialRef: 'cred-1',
          inventory: params.inventory,
          desiredAudience: { dmMode: 'verified_grant_only', readers: [alice], approvers: [alice] },
        })
        return {
          manifest: draft.manifest,
          files: Array.from(draft.files.entries(), ([relativePath, content]) => ({ relativePath, content })),
        }
      }

      class LocalReplyAdapter extends LlmAdapter {
        async *stream(): AsyncIterable<StreamChunk> {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: 'YZAA_REPLY_OK' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'YZAA_REPLY_OK' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }

      const setupTenant = async (name: string, tenantId: string, opts?: { readonly enableGroupToDm?: boolean }) => {
        const root = join(workDir, name)
        const stateDir = join(root, 'st')
        const sessionsDir = join(root, 'ss')
        const wsDir = join(root, 'ws')
        const empWs = join(root, 'ew')
        await Promise.all([
          mkdir(stateDir, { recursive: true, mode: 0o700 }),
          mkdir(sessionsDir, { recursive: true, mode: 0o700 }),
          mkdir(wsDir, { recursive: true, mode: 0o700 }),
          mkdir(empWs, { recursive: true, mode: 0o700 }),
        ])
        await writeFile(join(wsDir, 'guidelines.md'), '# Guidelines\nFollow verified rules.\n')
        const cert = await generateSelfSignedCert(root)
        const registerPath = join(root, 'reg.json')
        await initAdminRegister({
          registerPath,
          tenantId,
          organizationName: `Org ${tenantId}`,
          firstAdmin: {
            memberId: 'admin-1',
            displayName: 'Admin One',
            sshPrincipal: 'admin-1@host',
            authorizedProjects: ['proj-a'],
          },
          hostActor: 'root',
        })
        const sqlitePath = join(stateDir, 'tenant-runtime.sqlite')
        const ingressSqlitePath = join(root, 'ir.sqlite')
        const routeSocketPath = join(root, 'ir.sock')

        const startRoute = async () => {
          const routeCtx = new Context()
          await routeCtx.plugin(Storage)
          const routeSqlite = new SqliteStorageBackend({ path: ingressSqlitePath, journalMode: 'wal' })
          const key = `sqlite:route-${name}-${Date.now()}-${randomUUID().slice(0, 6)}`
          const unreg = routeCtx.storage.backend.register(key, routeSqlite)
          const fac = new DomainFacility(routeCtx, { backend: key, routes: {} })
          const rStore = new IngressDeploymentRouteStore(await fac.open(ingressDeploymentRouteDomainSpec))
          rStore.setDmBindingHooks({
            activateParticipantDmBinding: cmd => Promise.resolve({ status: 'activated', bindingKey: `${cmd.appId}:${cmd.senderId}` }),
            revokeParticipantDmBinding: () => Promise.resolve({ revoked: true }),
          })
          await rStore.ensureTenantSeed({ tenantId, revisionId: 'rev-0', ingressEnabled: false })
          const srv = new IngressRouteIpcServer(routeSocketPath, tenantId, rStore)
          await srv.listen()
          return {
            close: async () => {
              await srv.close().catch(() => undefined)
              await fac.closeAll().catch(() => undefined)
              await routeSqlite.close().catch(() => undefined)
              unreg()
              await routeCtx.fiber.dispose().catch(() => undefined)
            },
          }
        }

        const boot = async (
          pluginMod: typeof runtimePlugin,
          sockName: string,
          bootOpts?: { readonly mountWeb?: boolean; readonly enableStaticTask?: boolean },
        ) => {
          const isLegacyV4 = pluginMod === v4RuntimePlugin
          const ctx = new Context()
          await mountAgentLoopTestDependencies(ctx)
          for (const toolName of ['ask_user_question', 'read', 'write', 'edit'] as const) {
            if (ctx.tools.get(toolName) === undefined) {
              ctx.tools.register(defineTool({
                name: toolName,
                description: toolName,
                parameters: { path: { type: 'string', description: 'path' } },
                output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
                execute: () => Promise.resolve('OK'),
              }))
            }
          }
          if (bootOpts?.mountWeb === true) {
            const stubSearch: WebSearchProvider = {
              id: 'yzaa-stub-search',
              available: () => true,
              search: () => Promise.resolve({ sources: [], truncated: false }),
            }
            const stubFetch: WebFetchProvider = {
              id: 'yzaa-stub-fetch',
              available: () => true,
              fetch: req => Promise.resolve({
                url: req.url,
                finalUrl: req.url,
                statusCode: 200,
                contentType: 'text/plain',
                body: { kind: 'text', content: 'ok' },
                truncated: false,
              }),
            }
            await ctx.plugin(WebRuntime)
            ctx.web.registerSearchProvider(stubSearch)
            ctx.web.registerFetchProvider(stubFetch)
            await ctx.plugin(toolWeb)
          }
          ctx.llm.registerAdapter(['deepseek-official'], new LocalReplyAdapter())
          await ctx.plugin(isLegacyV4 ? v4JsonlSessionPersistence : JsonlSessionPersistence, {
            root: sessionsDir,
            compression: 'none',
          })
          await ctx.plugin(AgentLoop, { agents: [] })
          await ctx.plugin(Storage)
          if (bootOpts?.enableStaticTask === true) {
            const convs = new Map<string, { readonly profileId: string }>()
            ctx.provide('assistants' as never, {
              getProfile: (id: string) => Promise.resolve(id === 'static-emp' ? {} : undefined),
              getConversationBySession: (sessionId: string) => Promise.resolve(convs.get(sessionId)),
              createConversation: (profileId: string, rootSessionId: string) => {
                convs.set(rootSessionId, { profileId })
                return Promise.resolve()
              },
            } as never)
          }
          const fork = ctx.plugin(pluginMod, {
            tenantId,
            workspaceId: 'ws-a',
            operatorIds: ['op-1'],
            stateDirectory: stateDir,
            cwd: wsDir,
            useSystemdStdio: false,
            socketPath: join(root, sockName),
            resident: true,
            modelSelection: route,
            ...(bootOpts?.enableStaticTask === true
              ? {
                assistant: { assistantId: 'static-emp', chatId: 'oc_dm_alice', projectCode: 'proj-a', person: alice },
                project: {
                  projectCode: 'proj-a',
                  sourcePath: wsDir,
                  publishRoot: join(root, 'static-publish'),
                  owners: [alice],
                  readers: [alice],
                },
                ...(opts?.enableGroupToDm === true
                  ? {
                    groupToDm: {
                      enabled: true,
                      groupChatId: 'oc_gdm_grp',
                      groupStatusNotice: true,
                      target: { kind: 'agent' as const, assistantId: 'static-emp' },
                      privateBindings: [{ person: alice, dmChatId: 'oc_dm_alice' }],
                    },
                  }
                  : {}),
              }
              : {}),
            adminTls: {
              host: '127.0.0.1',
              port: 0,
              certPath: cert.certPath,
              keyPath: cert.keyPath,
              adminRegisterPath: registerPath,
              enforceRegisterPermissions: false,
              organizationName: `Org ${tenantId}`,
              authorizedProjects: ['proj-a'],
              availableModelRoutes: [route],
              provisionedModelCredentialRefs: ['cred-1'],
              ingressRouteSocketPath: routeSocketPath,
            },
          })
          await fork
          const addr = ctx.get('imAdminTlsAddress')
          const store = ctx.get('imCloudDeployment')
          const runtimeService = ctx.get('imRuntime')
          if (!addr || !store || !runtimeService) throw new Error('missing im runtime services')
          return {
            addr,
            store,
            runtimeService,
            dispose: async () => {
              await fork.dispose().catch(() => undefined)
              await ctx.fiber.dispose().catch(() => undefined)
            },
          }
        }

        const enroll = async (port: number, store: CloudDeploymentStore, isLegacyV4: boolean) => {
          const ClientCtor = isLegacyV4 ? v4Mod.RemoteResidentAdminClient : RemoteResidentAdminClient
          const cli = new ClientCtor({
            endpointUrl: `https://127.0.0.1:${port}`,
            caCertPem: cert.certPem,
            serverCertSha256: cert.sha256,
          })
          const kp = isLegacyV4 ? v4Mod.generateDeviceKeyPair() : generateDeviceKeyPair()
          const beg = await cli.beginFirstAdminEnrollment({
            memberId: 'admin-1',
            deviceLabel: 'Mac',
            publicKeyPem: kp.publicKeyPem,
          })
          await store.verifySshChallenge({
            tenantId,
            challengeId: beg.challengeId,
            nonce: beg.nonce,
            memberId: 'admin-1',
            deviceId: beg.deviceId,
            publicKeyFingerprint: kp.publicKeyFingerprint,
            verifiedSshPrincipal: 'admin-1@host',
            sshKeyKind: 'admin_personal',
          })
          const sig = isLegacyV4
            ? v4Mod.signDeviceProof(kp.privateKeyPem, beg.proofChallenge)
            : signDeviceProof(kp.privateKeyPem, beg.proofChallenge)
          const enr = await cli.completeFirstAdminEnrollment({
            enrollmentId: beg.enrollmentId,
            challengeId: beg.challengeId,
            signatureBase64: sig,
          })
          const caps = await cli.probeCapabilities()
          return { enr, caps }
        }

        return { root, stateDir, empWs, sqlitePath, ingressSqlitePath, startRoute, boot, enroll }
      }

      const waitDeliveryDone = async (svc: TenantRuntimeService, key: string, sid: string | null) => {
        const deadline = Date.now() + 10_000
        while (Date.now() < deadline) {
          const st = await svc.handleGetDelivery({
            id: 'g-yzaa',
            type: 'get_delivery',
            deliveryKey: key,
            ...(sid !== null ? { sessionId: sid } : {}),
          })
          if (st.reconciliation.state === 'completed' || st.reconciliation.state === 'failed') return st
          await new Promise(resolveDelay => setTimeout(resolveDelay, 20))
        }
        throw new Error(`Timed out waiting for delivery '${key}'`)
      }

      const mkDmKey = (ev: string) => encodeIngressDeliveryKey({
        provider: 'feishu',
        appId: 'cli_yzaa',
        tenantId: 'org_yzaa',
        chatId: 'oc_dm_alice',
        senderId: alice.value,
        eventId: ev,
        senderFamily: 'open_id',
        chatType: 'p2p',
      })
      const mkGrpKey = (ev: string) => encodeIngressDeliveryKey({
        provider: 'feishu',
        appId: 'cli_yzaa',
        tenantId: 'org_yzaa',
        chatId: 'oc_gdm_grp',
        senderId: alice.value,
        eventId: ev,
        senderFamily: 'open_id',
        chatType: 'group',
      })

      // -----------------------------------------------------------------------
      // Contract 1 (1.1y): Legacy unscoped authorized replacement survival,
      // post-backup legacy unscoped + legacy tombstone replay block on v5,
      // legacy unscoped + `shared:` tombstone retry determinism, and legacy
      // digest-omitted scoped tombstone upgrade blocking live v4 replay.
      // -----------------------------------------------------------------------
      {
        const t1 = await setupTenant('c1-11y', 'tenant-11y')
        let r = await t1.startRoute()
        let b = await t1.boot(v4RuntimePlugin, 'v4-1.sock')
        const { enr, caps } = await t1.enroll(b.addr.port, b.store, true)
        await b.store.setSharedPublishing(b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken), true)
        const dev4 = b.store.authenticateDeviceToken(enr.deviceToken)
        const empPreV1 = await buildDirectEmp({
          baseDir: t1.empWs,
          tenantId: 'tenant-11y',
          empId: 'emp-11y-pre',
          empName: 'Pre v1',
          sourceRevision: 1,
          promptText: 'pre v1',
          inventory: caps.capabilities,
        })
        const pubPreV1 = await b.store.publishSharedEmployee(dev4, empPreV1.manifest, empPreV1.files)
        await b.dispose()
        await r.close()

        const bkpV4 = join(t1.root, 'bkp-v4')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: t1.sqlitePath, backupDir: bkpV4, expectedTenantId: 'tenant-11y' })

        r = await t1.startRoute()
        b = await t1.boot(runtimePlugin, 'v5-1.sock', { mountWeb: true })
        const adm5 = b.store.authenticateAdminSessionToken(enr.adminSession.sessionToken)
        const dev5 = b.store.authenticateDeviceToken(enr.deviceToken)
        await b.store.unpublishSharedEmployee(adm5, pubPreV1.employee.employeeId, pubPreV1.employee.revisionId)

        const empPostLegTomb = await buildDirectEmp({
          baseDir: t1.empWs,
          tenantId: 'tenant-11y',
          empId: 'emp-11y-post-leg',
          empName: 'Post Leg v1',
          sourceRevision: 1,
          promptText: 'post leg v1',
          inventory: caps.capabilities,
        })
        const pubPostLegTomb = await b.store.publishSharedEmployee(dev5, empPostLegTomb.manifest, empPostLegTomb.files)
        await b.store.unpublishSharedEmployee(adm5, pubPostLegTomb.employee.employeeId, pubPostLegTomb.employee.revisionId)

        const empPostSharedTomb = await buildDirectEmp({
          baseDir: t1.empWs,
          tenantId: 'tenant-11y',
          empId: 'emp-11y-post-shared',
          empName: 'Post Shared v1',
          sourceRevision: 1,
          promptText: 'post shared v1',
          inventory: caps.capabilities,
        })
        const pubPostSharedTomb = await b.store.publishSharedEmployee(dev5, empPostSharedTomb.manifest, empPostSharedTomb.files)
        await b.store.unpublishSharedEmployee(adm5, pubPostSharedTomb.employee.employeeId, pubPostSharedTomb.employee.revisionId)

        const empNoDigestPost = await buildDirectEmp({
          baseDir: t1.empWs,
          tenantId: 'tenant-11y',
          empId: 'emp-11y-nodigest',
          empName: 'NoDigest v1',
          sourceRevision: 1,
          promptText: 'nodigest v1',
          inventory: caps.capabilities,
        })
        const pubNoDigestPost = await b.store.publishSharedEmployee(dev5, empNoDigestPost.manifest, empNoDigestPost.files)
        await b.store.unpublishSharedEmployee(adm5, pubNoDigestPost.employee.employeeId, pubNoDigestPost.employee.revisionId)
        await b.dispose()
        await r.close()

        await recoverStoreForBinaryRollback({
          backupDir: bkpV4,
          newerSqlitePath: t1.sqlitePath,
          outputSqlitePath: t1.sqlitePath,
          ingressSqlitePath: t1.ingressSqlitePath,
          targetSchemaVersion: 4,
          expectedTenantId: 'tenant-11y',
        })

        // Rewrite ledger: `emp-11y-pre`, `emp-11y-post-leg`, `emp-11y-post-shared` become legacy unscoped
        // (`emp-11y-post-shared` keeps its `shared:` tombstone!), while `emp-11y-nodigest` becomes legacy
        // digest-omitted scoped with a legacy `reserved-before-binary-rollback:<revId>` tombstone.
        const lp = join(t1.stateDir, 'revocations-carryforward.json')
        const ledgerObj = JSON.parse(await readFile(lp, 'utf8')) as {
          restoredStateSha256?: string
          preservedRevocations: { withdrawnSharedEmployees?: Array<Record<string, unknown>> }
        }
        ledgerObj.preservedRevocations.withdrawnSharedEmployees = (
          ledgerObj.preservedRevocations.withdrawnSharedEmployees ?? []
        ).filter(x => x.employeeId === pubNoDigestPost.employee.employeeId).map((x) => {
          const copy = { ...x }
          delete copy.withdrawnManifestDigests
          return copy
        })
        delete ledgerObj.restoredStateSha256
        {
          const rawDb = new DatabaseSync(t1.sqlitePath)
          for (const revId of [pubPostLegTomb.employee.revisionId, pubNoDigestPost.employee.revisionId]) {
            const row = rawDb.prepare('SELECT value FROM "u_im_cloud_deployment_revisions" WHERE key = ?').get(revId) as
              | { readonly value: string }
              | undefined
            if (row !== undefined) {
              const parsed = JSON.parse(row.value) as Record<string, unknown>
              parsed.uploadRequestId = `reserved-before-binary-rollback:${revId}`
              rawDb.prepare('UPDATE "u_im_cloud_deployment_revisions" SET value = ? WHERE key = ?')
                .run(JSON.stringify(parsed), revId)
            }
          }
          rawDb.close()
        }
        await writeFile(lp, JSON.stringify(ledgerObj, null, 2))

        // Retry #1 and Retry #2 MUST both succeed (preserving `shared:` tombstone for unscoped post-backup
        // AND upgrading legacy digest-omitted scoped tombstone to `shared:` for live v4 enforcement!).
        for (let attempt = 0; attempt < 2; attempt += 1) {
          await recoverStoreForBinaryRollback({
            backupDir: bkpV4,
            newerSqlitePath: t1.sqlitePath,
            outputSqlitePath: t1.sqlitePath,
            ingressSqlitePath: t1.ingressSqlitePath,
            targetSchemaVersion: 4,
            expectedTenantId: 'tenant-11y',
          })
        }

        // Boot live legacy v4:
        // (i) Exact replay of withdrawn `emp-11y-nodigest` MUST fail on live v4!
        // (ii) Authorized Clean v2 replacement for legacy unscoped `emp-11y-pre` MUST succeed on live v4!
        const empPreCleanV2 = await buildDirectEmp({
          baseDir: t1.empWs,
          tenantId: 'tenant-11y',
          empId: 'emp-11y-pre',
          empName: 'Pre Clean v2',
          sourceRevision: 2,
          promptText: 'clean v2 replacement',
          inventory: caps.capabilities,
        })
        r = await t1.startRoute()
        b = await t1.boot(v4RuntimePlugin, 'v4-2.sock')
        const dev4Live = b.store.authenticateDeviceToken(enr.deviceToken)
        await expect(
          b.store.publishSharedEmployee(dev4Live, empNoDigestPost.manifest, empNoDigestPost.files),
        ).rejects.toMatchObject({ statusCode: 409 })
        const pubPreCleanV2 = await b.store.publishSharedEmployee(dev4Live, empPreCleanV2.manifest, empPreCleanV2.files)
        expect(b.store.listSharedEmployees(dev4Live).employees.map(e => e.employeeId)).toContain(pubPreV1.employee.employeeId)
        await b.dispose()
        await r.close()

        // Upgrade v4 -> v5:
        // (i) `emp-11y-pre` Clean v2 MUST survive active and unpoisoned while withdrawn v1 stays 409!
        // (ii) `emp-11y-post-leg` and `emp-11y-post-shared` exact withdrawn v1 replays MUST return 409 on v5!
        const bkpC2 = join(t1.root, 'bkp-c2')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: t1.sqlitePath, backupDir: bkpC2, expectedTenantId: 'tenant-11y' })
        r = await t1.startRoute()
        b = await t1.boot(runtimePlugin, 'v5-2.sock', { mountWeb: true })
        const dev5C2 = b.store.authenticateDeviceToken(enr.deviceToken)
        const activeIds = b.store.listSharedEmployees(dev5C2).employees.map(e => e.employeeId)
        expect(activeIds).toContain(pubPreV1.employee.employeeId)
        expect(b.store.resolveSharedEmployee(dev5C2, pubPreV1.employee.employeeId, pubPreCleanV2.employee.revisionId).revisionId)
          .toBe(pubPreCleanV2.employee.revisionId)
        await expect(b.store.publishSharedEmployee(dev5C2, empPreV1.manifest, empPreV1.files))
          .rejects.toMatchObject({ statusCode: 409 })
        await expect(b.store.publishSharedEmployee(dev5C2, empPostLegTomb.manifest, empPostLegTomb.files))
          .rejects.toMatchObject({ statusCode: 409 })
        await expect(b.store.publishSharedEmployee(dev5C2, empPostSharedTomb.manifest, empPostSharedTomb.files))
          .rejects.toMatchObject({ statusCode: 409 })
        await expect(b.store.publishSharedEmployee(dev5C2, empNoDigestPost.manifest, empNoDigestPost.files))
          .rejects.toMatchObject({ statusCode: 409 })
        const empPostCleanV2 = await buildDirectEmp({
          baseDir: t1.empWs,
          tenantId: 'tenant-11y',
          empId: 'emp-11y-post-leg',
          empName: 'Post Clean v2',
          sourceRevision: 2,
          promptText: 'post clean v2',
          inventory: caps.capabilities,
        })
        const pubPostCleanV2 = await b.store.publishSharedEmployee(dev5C2, empPostCleanV2.manifest, empPostCleanV2.files)
        expect(pubPostCleanV2.employee.employeeId).toBe(pubPostLegTomb.employee.employeeId)
        await b.dispose()
        await r.close()
      }

      // -----------------------------------------------------------------------
      // Contract 2 (1.1z): Independent per-channel rev-0 settlement preservation
      // in BOTH directions (`dm_result` settled + `group_notice` pending via
      // groupToDm; AND `group_notice` settled 'sent'/'unknown' + `result`
      // pending on non-static rev-0) across 5 -> 5, v5 -> v4 + retry, and v4 -> v5.
      // -----------------------------------------------------------------------
      {
        const t2 = await setupTenant('c2-11z-gdm', 'tenant-11z-gdm', { enableGroupToDm: true })
        let r = await t2.startRoute()
        let b = await t2.boot(v4RuntimePlugin, 'v4-1.sock', { enableStaticTask: true })
        await t2.enroll(b.addr.port, b.store, true)
        await b.runtimeService.handleRouteCommand({
          id: 'rc-yzaa',
          type: 'route_command',
          deliveryKey: mkDmKey('ev_11z_ref'),
          requestId: randomUUID(),
          operatorId: 'op-1',
          command: 'refresh',
        })
        const gdmKey = mkGrpKey('ev_11z_gdm_partial')
        const subGdm = await b.runtimeService.handleSubmitDelivery({
          id: 'sg-1',
          type: 'submit_delivery',
          deliveryKey: gdmKey,
          requestId: randomUUID(),
          operatorId: 'op-1',
          prompt: '帮我做个申报清单 groupToDm 11z',
          sessionId: null,
          clientTimeZone: 'UTC',
        })
        await waitDeliveryDone(b.runtimeService, gdmKey, subGdm.sessionId)
        await b.dispose()
        await r.close()

        const bkpV4 = join(t2.root, 'bkp-v4')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: t2.sqlitePath, backupDir: bkpV4, expectedTenantId: 'tenant-11z-gdm' })
        const bkpV5 = join(t2.root, 'bkp-v5')
        await createVerifiedStoreBackup({
          sqlitePath: t2.sqlitePath,
          backupDir: bkpV5,
          recordInLineage: true,
          expectedTenantId: 'tenant-11z-gdm',
        })

        // On v5: settle ONLY `dm_result` as confirmed; leave `group_notice` pending!
        r = await t2.startRoute()
        b = await t2.boot(runtimePlugin, 'v5-1.sock', { enableStaticTask: true })
        await b.runtimeService.handleSettleResult({
          id: 'st-gdm-1',
          type: 'settle_result',
          deliveryKey: gdmKey,
          outcome: 'confirmed',
          messageId: 'om_gdm_dm',
        })
        expect(
          (await b.runtimeService.handleAuthorizeResult({ id: 'a1', type: 'authorize_result', deliveryKey: gdmKey, sessionId: subGdm.sessionId })).decision,
        ).toBe('deny')
        expect(
          (await b.runtimeService.handleAuthorizeResult({
            id: 'a2',
            type: 'authorize_result',
            deliveryKey: gdmKey,
            purpose: 'group_notice',
            sessionId: subGdm.sessionId,
          })).decision,
        ).toBe('allow')
        await b.dispose()
        await r.close()

        // Same-schema 5 -> 5 rollback + retry:
        for (let attempt = 0; attempt < 2; attempt += 1) {
          await recoverStoreForBinaryRollback({
            backupDir: bkpV5,
            newerSqlitePath: t2.sqlitePath,
            outputSqlitePath: t2.sqlitePath,
            ingressSqlitePath: t2.ingressSqlitePath,
            targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION,
            expectedTenantId: 'tenant-11z-gdm',
          })
        }
        r = await t2.startRoute()
        b = await t2.boot(runtimePlugin, 'v5-rb.sock', { enableStaticTask: true })
        expect(
          (await b.runtimeService.handleAuthorizeResult({ id: 'a3', type: 'authorize_result', deliveryKey: gdmKey, sessionId: subGdm.sessionId })).decision,
        ).toBe('deny')
        expect(
          (await b.runtimeService.handleAuthorizeResult({
            id: 'a4',
            type: 'authorize_result',
            deliveryKey: gdmKey,
            purpose: 'group_notice',
            sessionId: subGdm.sessionId,
          })).decision,
        ).toBe('allow')
        await b.dispose()
        await r.close()

        // Cross-schema v5 -> v4 rollback + retry + live legacy v4 reader + complete group_notice on v4:
        await upgradeStoreWithVerifiedBackup({
          sqlitePath: t2.sqlitePath,
          backupDir: join(t2.root, 'bkp-v5-re'),
          expectedTenantId: 'tenant-11z-gdm',
        })
        for (let attempt = 0; attempt < 2; attempt += 1) {
          await recoverStoreForBinaryRollback({
            backupDir: bkpV4,
            newerSqlitePath: t2.sqlitePath,
            outputSqlitePath: t2.sqlitePath,
            ingressSqlitePath: t2.ingressSqlitePath,
            targetSchemaVersion: 4,
            expectedTenantId: 'tenant-11z-gdm',
          })
        }
        r = await t2.startRoute()
        b = await t2.boot(v4RuntimePlugin, 'v4-rb.sock', { enableStaticTask: true })
        expect(
          (await b.runtimeService.handleAuthorizeResult({ id: 'a5', type: 'authorize_result', deliveryKey: gdmKey, sessionId: subGdm.sessionId })).decision,
        ).toBe('deny')
        expect(
          (await b.runtimeService.handleAuthorizeResult({
            id: 'a6',
            type: 'authorize_result',
            deliveryKey: gdmKey,
            purpose: 'group_notice',
            sessionId: subGdm.sessionId,
          })).decision,
        ).toBe('allow')
        await b.runtimeService.handleSettleResult({
          id: 'st-gdm-gn',
          type: 'settle_result',
          deliveryKey: gdmKey,
          purpose: 'group_notice',
          outcome: 'confirmed',
          messageId: 'om_gdm_gn',
        })
        await b.dispose()
        await r.close()

        // Re-upgrade v4 -> v5: BOTH channels must now be settled (`deny`) on v5!
        await upgradeStoreWithVerifiedBackup({
          sqlitePath: t2.sqlitePath,
          backupDir: join(t2.root, 'bkp-c2'),
          expectedTenantId: 'tenant-11z-gdm',
        })
        r = await t2.startRoute()
        b = await t2.boot(runtimePlugin, 'v5-c2.sock', { enableStaticTask: true })
        expect(
          (await b.runtimeService.handleAuthorizeResult({ id: 'a7', type: 'authorize_result', deliveryKey: gdmKey, sessionId: subGdm.sessionId })).decision,
        ).toBe('deny')
        expect(
          (await b.runtimeService.handleAuthorizeResult({
            id: 'a8',
            type: 'authorize_result',
            deliveryKey: gdmKey,
            purpose: 'group_notice',
            sessionId: subGdm.sessionId,
          })).decision,
        ).toBe('deny')
        await b.dispose()
        await r.close()
      }

      // Direction 2 (parameterized over 'confirmed' -> 'deny' and 'lost' -> 'uncertain'):
      for (const [label, outcome, expectedGnDecision] of [
        ['sent', 'confirmed', 'deny'],
        ['unknown', 'lost', 'uncertain'],
      ] as const) {
        const t2b = await setupTenant(`c2-11z-partial-${label}`, `tenant-11z-${label}`)
        let r = await t2b.startRoute()
        let b = await t2b.boot(v4RuntimePlugin, 'v4-1.sock')
        await t2b.enroll(b.addr.port, b.store, true)
        const key = mkDmKey(`ev_11z_rev_${label}`)
        const sub = await b.runtimeService.handleSubmitDelivery({
          id: `s-${label}`,
          type: 'submit_delivery',
          deliveryKey: key,
          requestId: randomUUID(),
          operatorId: 'op-1',
          prompt: `partial ${label}`,
          sessionId: null,
          clientTimeZone: 'UTC',
        })
        await waitDeliveryDone(b.runtimeService, key, sub.sessionId)
        await b.dispose()
        await r.close()

        const bkpV4 = join(t2b.root, 'bkp-v4')
        await upgradeStoreWithVerifiedBackup({
          sqlitePath: t2b.sqlitePath,
          backupDir: bkpV4,
          expectedTenantId: `tenant-11z-${label}`,
        })
        r = await t2b.startRoute()
        b = await t2b.boot(runtimePlugin, 'v5-1.sock')
        await b.runtimeService.handleSettleResult({
          id: `st-${label}`,
          type: 'settle_result',
          deliveryKey: key,
          purpose: 'group_notice',
          outcome,
          messageId: outcome === 'confirmed' ? `om_gn_${label}` : null,
        })
        await b.dispose()
        await r.close()

        for (let attempt = 0; attempt < 2; attempt += 1) {
          await recoverStoreForBinaryRollback({
            backupDir: bkpV4,
            newerSqlitePath: t2b.sqlitePath,
            outputSqlitePath: t2b.sqlitePath,
            ingressSqlitePath: t2b.ingressSqlitePath,
            targetSchemaVersion: 4,
            expectedTenantId: `tenant-11z-${label}`,
          })
        }
        r = await t2b.startRoute()
        b = await t2b.boot(v4RuntimePlugin, 'v4-rb.sock')
        expect(
          (await b.runtimeService.handleAuthorizeResult({
            id: `ag-${label}`,
            type: 'authorize_result',
            deliveryKey: key,
            purpose: 'group_notice',
            sessionId: sub.sessionId,
          })).decision,
        ).toBe(expectedGnDecision)
        expect(
          (await b.runtimeService.handleAuthorizeResult({
            id: `ar-${label}`,
            type: 'authorize_result',
            deliveryKey: key,
            sessionId: sub.sessionId,
          })).decision,
        ).toBe('allow')
        await b.dispose()
        await r.close()

        await upgradeStoreWithVerifiedBackup({
          sqlitePath: t2b.sqlitePath,
          backupDir: join(t2b.root, 'bkp-c2'),
          expectedTenantId: `tenant-11z-${label}`,
        })
        {
          const checkDb = new DatabaseSync(t2b.sqlitePath, { readOnly: true })
          const partialGuard = checkDb.prepare('SELECT key FROM "u_im_cloud_deployment_revisions" WHERE key = ?')
            .get('rev-settled-v4-guard-partial')
          checkDb.close()
          expect(partialGuard).toBeUndefined()
        }
        r = await t2b.startRoute()
        b = await t2b.boot(runtimePlugin, 'v5-c2.sock')
        expect(
          (await b.runtimeService.handleAuthorizeResult({
            id: `ag2-${label}`,
            type: 'authorize_result',
            deliveryKey: key,
            purpose: 'group_notice',
            sessionId: sub.sessionId,
          })).decision,
        ).toBe(expectedGnDecision)
        expect(
          (await b.runtimeService.handleAuthorizeResult({
            id: `ar2-${label}`,
            type: 'authorize_result',
            deliveryKey: key,
            sessionId: sub.sessionId,
          })).decision,
        ).toBe('allow')
        await b.dispose()
        await r.close()
      }

      // -----------------------------------------------------------------------
      // Contract 3 (1.1aa): In-place external `--publish-root` (direct and via
      // symlinked parent) MUST be refused before mutation across both API and CLI.
      // -----------------------------------------------------------------------
      {
        const tA = await setupTenant('c3-11aa-a', 'tenant-11aa-a')
        const r = await tA.startRoute()
        const b = await tA.boot(v4RuntimePlugin, 'v4-a.sock')
        await tA.enroll(b.addr.port, b.store, true)
        await b.dispose()
        await r.close()
        const bkpA = join(tA.root, 'bkp-a')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: tA.sqlitePath, backupDir: bkpA, expectedTenantId: 'tenant-11aa-a' })

        const siblingPubRoot = join(workDir, 'sibling-b', 'st', 'deployments', 'snapshots')
        await mkdir(join(siblingPubRoot, 'versions', 'v9'), { recursive: true, mode: 0o700 })
        await writeFile(join(siblingPubRoot, 'current'), 'v9\n')
        const symlinkParent = join(workDir, 'sym-pub-parent')
        await symlink(join(workDir, 'sibling-b', 'st', 'deployments'), symlinkParent)

        for (const badPublishRoot of [siblingPubRoot, join(symlinkParent, 'snapshots')]) {
          await expect(recoverStoreForBinaryRollback({
            backupDir: bkpA,
            newerSqlitePath: tA.sqlitePath,
            outputSqlitePath: tA.sqlitePath,
            publishRoot: badPublishRoot,
            targetSchemaVersion: 4,
            expectedTenantId: 'tenant-11aa-a',
          })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })
          expect((await readFile(join(siblingPubRoot, 'current'), 'utf8')).trim()).toBe('v9')

          if (canRunCli) {
            const cliRes = await invokeRecoveryCli([
              'recover-rollback', '--backup-dir', bkpA,
              '--newer-sqlite', tA.sqlitePath, '--output-sqlite', tA.sqlitePath,
              '--publish-root', badPublishRoot,
              '--target-schema-version', '4', '--skip-host-reconcile',
            ])
            expect(cliRes.code).not.toBe(0)
            expect((await readFile(join(siblingPubRoot, 'current'), 'utf8')).trim()).toBe('v9')
          }
        }
      }

      // -----------------------------------------------------------------------
      // Contract 4 (1.1ab): Legacy unscoped post-backup withdrawals with legacy
      // tombstones across 5->5 retry, 1-to-1 v5->v4 retry, and N>=2 ambiguous
      // limit vs v5 enforcement, preserving authorized Clean v2 replacements.
      // -----------------------------------------------------------------------
      {
        // (4a) Same-schema 5->5 legacy unscoped retry #1 + #2 + live mutation refusal control:
        const t55 = await setupTenant('c4-11ab-55', 'tenant-11ab-55')
        let r = await t55.startRoute()
        let b = await t55.boot(runtimePlugin, 'v5-init.sock')
        const { enr: enr55, caps: caps55 } = await t55.enroll(b.addr.port, b.store, false)
        const adm55Init = b.store.authenticateAdminSessionToken(enr55.adminSession.sessionToken)
        await b.store.setSharedPublishing(adm55Init, true)
        const dev55 = b.store.authenticateDeviceToken(enr55.deviceToken)
        const pre55 = await buildDirectEmp({
          baseDir: t55.empWs, tenantId: 'tenant-11ab-55', empId: 'emp-pre-55',
          empName: 'Pre 55 v1', sourceRevision: 1, promptText: 'pre 55 v1', inventory: caps55.capabilities,
        })
        const pubPre55 = await b.store.publishSharedEmployee(dev55, pre55.manifest, pre55.files)
        await b.dispose()
        await r.close()

        const bkp55 = join(t55.root, 'bkp-v5')
        await createVerifiedStoreBackup({
          sqlitePath: t55.sqlitePath, backupDir: bkp55, recordInLineage: true, expectedTenantId: 'tenant-11ab-55',
        })
        r = await t55.startRoute()
        b = await t55.boot(runtimePlugin, 'v5-act.sock')
        const adm55 = b.store.authenticateAdminSessionToken(enr55.adminSession.sessionToken)
        const dev55b = b.store.authenticateDeviceToken(enr55.deviceToken)
        await b.store.unpublishSharedEmployee(adm55, pubPre55.employee.employeeId, pubPre55.employee.revisionId)
        const post55 = await buildDirectEmp({
          baseDir: t55.empWs, tenantId: 'tenant-11ab-55', empId: 'emp-post-55',
          empName: 'Post 55 v1', sourceRevision: 1, promptText: 'post 55 v1', inventory: caps55.capabilities,
        })
        const pubPost55 = await b.store.publishSharedEmployee(dev55b, post55.manifest, post55.files)
        await b.store.unpublishSharedEmployee(adm55, pubPost55.employee.employeeId, pubPost55.employee.revisionId)
        await b.dispose()
        await r.close()

        await recoverStoreForBinaryRollback({
          backupDir: bkp55, newerSqlitePath: t55.sqlitePath, outputSqlitePath: t55.sqlitePath,
          ingressSqlitePath: t55.ingressSqlitePath, targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION, expectedTenantId: 'tenant-11ab-55',
        })
        const lp55 = join(t55.stateDir, 'revocations-carryforward.json')
        const ledger55 = JSON.parse(await readFile(lp55, 'utf8')) as Record<string, unknown>
        const pr55 = ledger55.preservedRevocations as Record<string, unknown>
        delete pr55.withdrawnSharedEmployees
        delete ledger55.restoredStateSha256
        await writeFile(lp55, JSON.stringify(ledger55, null, 2))
        {
          const db55 = new DatabaseSync(t55.sqlitePath)
          db55.exec('DELETE FROM "u_im_cloud_deployment_withdrawn_shared_publications"')
          const revRow = db55.prepare('SELECT value FROM "u_im_cloud_deployment_revisions" WHERE key = ?')
            .get(pubPost55.employee.revisionId) as { value: string }
          const parsed = JSON.parse(revRow.value) as Record<string, unknown>
          parsed.uploadRequestId = `reserved-before-binary-rollback:${pubPost55.employee.revisionId}`
          db55.prepare('UPDATE "u_im_cloud_deployment_revisions" SET value = ? WHERE key = ?')
            .run(JSON.stringify(parsed), pubPost55.employee.revisionId)
          db55.close()
        }

        // Retry #1 backfills `withdrawn_shared_publications` and upgrades 1-to-1 tombstone; Retry #2 is byte-identical:
        for (let i = 0; i < 2; i += 1) {
          await recoverStoreForBinaryRollback({
            backupDir: bkp55, newerSqlitePath: t55.sqlitePath, outputSqlitePath: t55.sqlitePath,
            ingressSqlitePath: t55.ingressSqlitePath, targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION, expectedTenantId: 'tenant-11ab-55',
          })
        }
        r = await t55.startRoute()
        b = await t55.boot(runtimePlugin, 'v5-rb.sock')
        const dev55Rb = b.store.authenticateDeviceToken(enr55.deviceToken)
        await expect(b.store.publishSharedEmployee(dev55Rb, post55.manifest, post55.files))
          .rejects.toMatchObject({ code: 'CAS_CONFLICT', statusCode: 409 })
        const post55CleanV2 = await buildDirectEmp({
          baseDir: t55.empWs, tenantId: 'tenant-11ab-55', empId: 'emp-post-55',
          empName: 'Post 55 Clean v2', sourceRevision: 2, promptText: 'post 55 clean v2', inventory: caps55.capabilities,
        })
        const pubClean55 = await b.store.publishSharedEmployee(dev55Rb, post55CleanV2.manifest, post55CleanV2.files)
        expect(pubClean55.employee.employeeId).toBe(pubPost55.employee.employeeId)
        await b.dispose()
        await r.close()
        // Retry after live post-rollback Clean v2 mutation MUST refuse fail-closed:
        await expect(recoverStoreForBinaryRollback({
          backupDir: bkp55, newerSqlitePath: t55.sqlitePath, outputSqlitePath: t55.sqlitePath,
          ingressSqlitePath: t55.ingressSqlitePath, targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION, expectedTenantId: 'tenant-11ab-55',
        })).rejects.toMatchObject({ code: 'ROLLBACK_PROJECTION_UNSAFE' })

        // (4b) Cross-schema v5->v4 1-to-1 legacy unscoped post-backup retry #1/#2 -> live v4 409 + Clean v2 -> v4->v5:
        const t1to1 = await setupTenant('c4-11ab-v4-1to1', 'tenant-11ab-1to1')
        r = await t1to1.startRoute()
        b = await t1to1.boot(v4RuntimePlugin, 'v4-init.sock')
        const { enr: enr1, caps: caps1 } = await t1to1.enroll(b.addr.port, b.store, true)
        await b.store.setSharedPublishing(b.store.authenticateAdminSessionToken(enr1.adminSession.sessionToken), true)
        const dev1Init = b.store.authenticateDeviceToken(enr1.deviceToken)
        const pre1 = await buildDirectEmp({
          baseDir: t1to1.empWs, tenantId: 'tenant-11ab-1to1', empId: 'emp-pre-1to1',
          empName: 'Pre 1to1 v1', sourceRevision: 1, promptText: 'pre 1to1 v1', inventory: caps1.capabilities,
        })
        const pubPre1 = await b.store.publishSharedEmployee(dev1Init, pre1.manifest, pre1.files)
        await b.dispose()
        await r.close()

        const bkp1 = join(t1to1.root, 'bkp-v4')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: t1to1.sqlitePath, backupDir: bkp1, expectedTenantId: 'tenant-11ab-1to1' })
        r = await t1to1.startRoute()
        b = await t1to1.boot(runtimePlugin, 'v5-c1.sock')
        const adm1 = b.store.authenticateAdminSessionToken(enr1.adminSession.sessionToken)
        const dev1V5 = b.store.authenticateDeviceToken(enr1.deviceToken)
        await b.store.unpublishSharedEmployee(adm1, pubPre1.employee.employeeId, pubPre1.employee.revisionId)
        const post1 = await buildDirectEmp({
          baseDir: t1to1.empWs, tenantId: 'tenant-11ab-1to1', empId: 'emp-post-1to1',
          empName: 'Post 1to1 v1', sourceRevision: 1, promptText: 'post 1to1 v1', inventory: caps1.capabilities,
        })
        const pubPost1 = await b.store.publishSharedEmployee(dev1V5, post1.manifest, post1.files)
        await b.store.unpublishSharedEmployee(adm1, pubPost1.employee.employeeId, pubPost1.employee.revisionId)
        const nd1 = await buildDirectEmp({
          baseDir: t1to1.empWs, tenantId: 'tenant-11ab-1to1', empId: 'emp-nd-1to1',
          empName: 'ND 1to1 v1', sourceRevision: 1, promptText: 'nd 1to1 v1', inventory: caps1.capabilities,
        })
        const pubNd1 = await b.store.publishSharedEmployee(dev1V5, nd1.manifest, nd1.files)
        await b.store.unpublishSharedEmployee(adm1, pubNd1.employee.employeeId, pubNd1.employee.revisionId)
        await b.dispose()
        await r.close()

        await recoverStoreForBinaryRollback({
          backupDir: bkp1, newerSqlitePath: t1to1.sqlitePath, outputSqlitePath: t1to1.sqlitePath,
          ingressSqlitePath: t1to1.ingressSqlitePath, targetSchemaVersion: 4, expectedTenantId: 'tenant-11ab-1to1',
        })
        const lp1 = join(t1to1.stateDir, 'revocations-carryforward.json')
        const ledger1 = JSON.parse(await readFile(lp1, 'utf8')) as Record<string, unknown>
        const pr1 = ledger1.preservedRevocations as Record<string, unknown>
        pr1.withdrawnSharedEmployees = ((pr1.withdrawnSharedEmployees as Array<Record<string, unknown>> | undefined) ?? [])
          .filter(rec => rec.employeeId === pubNd1.employee.employeeId)
          .map((rec) => {
            const copy = { ...rec }
            delete copy.withdrawnManifestDigests
            return copy
          })
        delete ledger1.restoredStateSha256
        await writeFile(lp1, JSON.stringify(ledger1, null, 2))
        {
          const db1 = new DatabaseSync(t1to1.sqlitePath)
          for (const revId of [pubPost1.employee.revisionId, pubNd1.employee.revisionId]) {
            const row = db1.prepare('SELECT value FROM "u_im_cloud_deployment_revisions" WHERE key = ?').get(revId) as { value: string }
            const parsed = JSON.parse(row.value) as Record<string, unknown>
            parsed.uploadRequestId = `reserved-before-binary-rollback:${revId}`
            db1.prepare('UPDATE "u_im_cloud_deployment_revisions" SET value = ? WHERE key = ?').run(JSON.stringify(parsed), revId)
          }
          db1.close()
        }
        for (let i = 0; i < 2; i += 1) {
          await recoverStoreForBinaryRollback({
            backupDir: bkp1, newerSqlitePath: t1to1.sqlitePath, outputSqlitePath: t1to1.sqlitePath,
            ingressSqlitePath: t1to1.ingressSqlitePath, targetSchemaVersion: 4, expectedTenantId: 'tenant-11ab-1to1',
          })
        }
        r = await t1to1.startRoute()
        b = await t1to1.boot(v4RuntimePlugin, 'v4-rb.sock')
        const dev1V4 = b.store.authenticateDeviceToken(enr1.deviceToken)
        // Both uniquely 1-to-1 legacy unscoped AND digest-omitted post-backup withdrawals reject on live v4:
        await expect(b.store.publishSharedEmployee(dev1V4, post1.manifest, post1.files))
          .rejects.toMatchObject({ statusCode: 409 })
        await expect(b.store.publishSharedEmployee(dev1V4, nd1.manifest, nd1.files))
          .rejects.toMatchObject({ statusCode: 409 })
        const pre1CleanV2 = await buildDirectEmp({
          baseDir: t1to1.empWs, tenantId: 'tenant-11ab-1to1', empId: 'emp-pre-1to1',
          empName: 'Pre 1to1 Clean v2', sourceRevision: 2, promptText: 'pre 1to1 clean v2', inventory: caps1.capabilities,
        })
        await b.store.publishSharedEmployee(dev1V4, pre1CleanV2.manifest, pre1CleanV2.files)
        await b.dispose()
        await r.close()

        await upgradeStoreWithVerifiedBackup({
          sqlitePath: t1to1.sqlitePath, backupDir: join(t1to1.root, 'bkp-c2'), expectedTenantId: 'tenant-11ab-1to1',
        })
        r = await t1to1.startRoute()
        b = await t1to1.boot(runtimePlugin, 'v5-c2.sock')
        const dev1V5C2 = b.store.authenticateDeviceToken(enr1.deviceToken)
        expect(b.store.listSharedEmployees(dev1V5C2).employees.map(e => e.employeeId)).toEqual([pubPre1.employee.employeeId])
        await expect(b.store.publishSharedEmployee(dev1V5C2, post1.manifest, post1.files))
          .rejects.toMatchObject({ code: 'CAS_CONFLICT', statusCode: 409 })
        await expect(b.store.publishSharedEmployee(dev1V5C2, nd1.manifest, nd1.files))
          .rejects.toMatchObject({ code: 'CAS_CONFLICT', statusCode: 409 })
        await b.dispose()
        await r.close()

        // (4c) N=2 ambiguous unresolved post-backup legacy unscoped employees stripped to legacy tombstones:
        //      unmodified v4 cannot encode 2 candidate employee hashes in one `uploadRequestId` cell, so retry
        //      does not guess; Clean v2 replacements survive v4->v5 while BOTH withdrawn v1s reject on v5 (409).
        const tAmb = await setupTenant('c4-11ab-amb', 'tenant-11ab-amb')
        r = await tAmb.startRoute()
        b = await tAmb.boot(v4RuntimePlugin, 'v4-init.sock')
        const { enr: enrA, caps: capsA } = await tAmb.enroll(b.addr.port, b.store, true)
        await b.store.setSharedPublishing(b.store.authenticateAdminSessionToken(enrA.adminSession.sessionToken), true)
        await b.dispose()
        await r.close()
        const bkpAmb = join(tAmb.root, 'bkp-v4')
        await upgradeStoreWithVerifiedBackup({ sqlitePath: tAmb.sqlitePath, backupDir: bkpAmb, expectedTenantId: 'tenant-11ab-amb' })
        r = await tAmb.startRoute()
        b = await tAmb.boot(runtimePlugin, 'v5-c1.sock')
        const admA = b.store.authenticateAdminSessionToken(enrA.adminSession.sessionToken)
        const devA5 = b.store.authenticateDeviceToken(enrA.deviceToken)
        const amb1 = await buildDirectEmp({
          baseDir: tAmb.empWs, tenantId: 'tenant-11ab-amb', empId: 'emp-amb-1',
          empName: 'Amb 1 v1', sourceRevision: 1, promptText: 'amb 1 v1', inventory: capsA.capabilities,
        })
        const pubAmb1 = await b.store.publishSharedEmployee(devA5, amb1.manifest, amb1.files)
        await b.store.unpublishSharedEmployee(admA, pubAmb1.employee.employeeId, pubAmb1.employee.revisionId)
        const amb2 = await buildDirectEmp({
          baseDir: tAmb.empWs, tenantId: 'tenant-11ab-amb', empId: 'emp-amb-2',
          empName: 'Amb 2 v1', sourceRevision: 1, promptText: 'amb 2 v1', inventory: capsA.capabilities,
        })
        const pubAmb2 = await b.store.publishSharedEmployee(devA5, amb2.manifest, amb2.files)
        await b.store.unpublishSharedEmployee(admA, pubAmb2.employee.employeeId, pubAmb2.employee.revisionId)
        await b.dispose()
        await r.close()

        await recoverStoreForBinaryRollback({
          backupDir: bkpAmb, newerSqlitePath: tAmb.sqlitePath, outputSqlitePath: tAmb.sqlitePath,
          ingressSqlitePath: tAmb.ingressSqlitePath, targetSchemaVersion: 4, expectedTenantId: 'tenant-11ab-amb',
        })
        const lpAmb = join(tAmb.stateDir, 'revocations-carryforward.json')
        const ledgerAmb = JSON.parse(await readFile(lpAmb, 'utf8')) as Record<string, unknown>
        delete (ledgerAmb.preservedRevocations as Record<string, unknown>).withdrawnSharedEmployees
        delete ledgerAmb.restoredStateSha256
        await writeFile(lpAmb, JSON.stringify(ledgerAmb, null, 2))
        {
          const dbAmb = new DatabaseSync(tAmb.sqlitePath)
          for (const revId of [pubAmb1.employee.revisionId, pubAmb2.employee.revisionId]) {
            const row = dbAmb.prepare('SELECT value FROM "u_im_cloud_deployment_revisions" WHERE key = ?').get(revId) as { value: string }
            const parsed = JSON.parse(row.value) as Record<string, unknown>
            parsed.uploadRequestId = `reserved-before-binary-rollback:${revId}`
            dbAmb.prepare('UPDATE "u_im_cloud_deployment_revisions" SET value = ? WHERE key = ?').run(JSON.stringify(parsed), revId)
          }
          dbAmb.close()
        }
        await recoverStoreForBinaryRollback({
          backupDir: bkpAmb, newerSqlitePath: tAmb.sqlitePath, outputSqlitePath: tAmb.sqlitePath,
          ingressSqlitePath: tAmb.ingressSqlitePath, targetSchemaVersion: 4, expectedTenantId: 'tenant-11ab-amb',
        })
        {
          const dbAmb = new DatabaseSync(tAmb.sqlitePath, { readOnly: true })
          for (const revId of [pubAmb1.employee.revisionId, pubAmb2.employee.revisionId]) {
            const parsed = JSON.parse(
              (dbAmb.prepare('SELECT value FROM "u_im_cloud_deployment_revisions" WHERE key = ?').get(revId) as { value: string }).value,
            ) as Record<string, unknown>
            expect(parsed.uploadRequestId).toBe(`reserved-before-binary-rollback:${revId}`)
          }
          dbAmb.close()
        }
        r = await tAmb.startRoute()
        b = await tAmb.boot(v4RuntimePlugin, 'v4-amb.sock')
        const devA4 = b.store.authenticateDeviceToken(enrA.deviceToken)
        const amb2Clean = await buildDirectEmp({
          baseDir: tAmb.empWs, tenantId: 'tenant-11ab-amb', empId: 'emp-amb-2',
          empName: 'Amb 2 Clean v2', sourceRevision: 1, promptText: 'amb 2 clean v2', inventory: capsA.capabilities,
        })
        await b.store.publishSharedEmployee(devA4, amb2Clean.manifest, amb2Clean.files)
        await b.dispose()
        await r.close()
        await upgradeStoreWithVerifiedBackup({
          sqlitePath: tAmb.sqlitePath, backupDir: join(tAmb.root, 'bkp-c2'), expectedTenantId: 'tenant-11ab-amb',
        })
        r = await tAmb.startRoute()
        b = await tAmb.boot(runtimePlugin, 'v5-amb-c2.sock')
        const devA5C2 = b.store.authenticateDeviceToken(enrA.deviceToken)
        expect(b.store.listSharedEmployees(devA5C2).employees.map(e => e.employeeId)).toEqual([pubAmb2.employee.employeeId])
        await expect(b.store.publishSharedEmployee(devA5C2, amb1.manifest, amb1.files))
          .rejects.toMatchObject({ code: 'CAS_CONFLICT', statusCode: 409 })
        await expect(b.store.publishSharedEmployee(devA5C2, amb2.manifest, amb2.files))
          .rejects.toMatchObject({ code: 'CAS_CONFLICT', statusCode: 409 })
        await b.dispose()
        await r.close()
      }

      // -----------------------------------------------------------------------
      // Contract 5 (1.1ac): Non-static group-chat (`chatType: 'group'`) rev-0
      // partial two-channel settlement matrix on actual legacy v4 + re-upgrade,
      // retaining group/sender/DM/audience/revocation controls and verifying
      // hybrid DM authority and post-backup standing-team carry-forward.
      // -----------------------------------------------------------------------
      {
        const tGrp = await setupTenant('c5-11ac-grp', 'tenant-11ac-grp')
        let r = await tGrp.startRoute()
        let b = await tGrp.boot(v4RuntimePlugin, 'v4-init.sock')
        await tGrp.enroll(b.addr.port, b.store, true)
        await b.dispose()
        await r.close()

        const nowIso = new Date().toISOString()
        // Seed active `group_reply` route and empty `u_im_team_execution_tasks` on v4 BEFORE upgrade backup
        // so both exist organically in the verified v4 backup without editing backup files!
        {
          const initDb = new DatabaseSync(tGrp.sqlitePath)
          initDb.exec('CREATE TABLE IF NOT EXISTS "u_im_cloud_deployment_feishu_routes" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
          initDb.exec('CREATE TABLE IF NOT EXISTS "u_im_cloud_deployment_feishu_participants" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
          initDb.exec('CREATE TABLE IF NOT EXISTS "u_im_team_execution_tasks" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
          initDb.prepare('INSERT OR REPLACE INTO "u_im_cloud_deployment_feishu_routes" (key, value) VALUES (?, ?)').run(
            'route-grp-reply-11ac',
            JSON.stringify({
              routeId: 'route-grp-reply-11ac',
              tenantId: 'tenant-11ac-grp',
              feishuTenantId: alice.tenantId,
              appId: alice.appId,
              projectCode: 'proj-a',
              revisionId: 'rev-0',
              generation: 0,
              chatId: 'oc_reply_grp',
              botOpenId: 'ou_bot_yzaa',
              recipientPolicy: 'group_reply',
              groupReadable: false,
              approvers: [],
              enabled: true,
              confirmedByTokenId: 'admin-1',
              confirmedAt: nowIso,
              disabledAt: null,
            }),
          )
          initDb.close()
        }

        const bkpGrp = join(tGrp.root, 'bkp-v4')
        await upgradeStoreWithVerifiedBackup({
          sqlitePath: tGrp.sqlitePath, backupDir: bkpGrp, expectedTenantId: 'tenant-11ac-grp',
        })

        const mkGrpKey = (eventId: string, chatId = 'oc_cloud_grp', senderId = alice.value) => encodeIngressDeliveryKey({
          provider: 'feishu', appId: alice.appId, tenantId: alice.tenantId, chatId,
          senderId, eventId, senderFamily: 'open_id', chatType: 'group',
        })
        const kResSent = mkGrpKey('ev_11ac_res_sent')
        const kResLost = mkGrpKey('ev_11ac_res_lost')
        const kGnSent = mkGrpKey('ev_11ac_gn_sent')
        const kGnLost = mkGrpKey('ev_11ac_gn_lost')
        const kWrongBoundGrp = mkGrpKey('ev_11ac_wrong_bound', 'oc_actual_grp')
        const kRevokedSender = mkGrpKey('ev_11ac_revoked_sender', 'oc_cloud_grp', 'ou_revoked')
        const kGroupReply = mkGrpKey('ev_11ac_grp_reply', 'oc_reply_grp')
        const kTeamPost = mkGrpKey('ev_11ac_team_post', 'oc_team_grp')

        // Seed rev-0 group-chat partial pins, revoked participant grant, and a post-backup settled
        // standing-team task (`im_team_execution.tasks`) on v5:
        {
          const db = new DatabaseSync(tGrp.sqlitePath)
          db.exec('CREATE TABLE IF NOT EXISTS "u_im_cloud_deployment_pinned_deliveries" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
          const putPin = (
            deliveryKey: string,
            resultDeliveryStatus: 'pending' | 'sent' | 'unknown',
            groupNoticeStatus: 'pending' | 'sent' | 'unknown',
            extra: Record<string, unknown> = {},
          ) => {
            db.prepare('INSERT OR REPLACE INTO "u_im_cloud_deployment_pinned_deliveries" (key, value) VALUES (?, ?)').run(
              deliveryKey,
              JSON.stringify({
                deliveryKey, tenantId: 'tenant-11ac-grp', projectCode: 'proj-a', revisionId: 'rev-0',
                generation: 0, snapshotVersion: null, snapshotPath: null, groupReadable: false,
                routeId: null, boundGroupChatId: null, recipientPolicy: null, boundRoute: null,
                requesterDmChatId: null, resultDeliveryStatus, groupNoticeStatus,
                audienceScope: 'project_members', resultMessageId: null, resultDestination: null,
                webCapabilityRevoked: false, pinnedAt: nowIso,
                ...extra,
              }),
            )
          }
          putPin(kResSent, 'sent', 'pending')
          putPin(kResLost, 'unknown', 'pending')
          putPin(kGnSent, 'pending', 'sent', { requesterDmChatId: 'oc_dm_alice' })
          putPin(kGnLost, 'pending', 'unknown', { requesterDmChatId: 'oc_dm_alice' })
          putPin(kWrongBoundGrp, 'sent', 'pending', { boundGroupChatId: 'oc_other_pinned_grp' })
          putPin(kRevokedSender, 'sent', 'pending')
          putPin(kGroupReply, 'pending', 'sent', { recipientPolicy: 'group_reply', groupReadable: false })
          const revokedGrantId = randomUUID()
          db.prepare('INSERT OR REPLACE INTO "u_im_cloud_deployment_feishu_participants" (key, value) VALUES (?, ?)').run(
            revokedGrantId,
            JSON.stringify({
              grantId: revokedGrantId,
              tenantId: 'tenant-11ac-grp',
              appId: alice.appId,
              projectCode: 'proj-a',
              label: 'Revoked Participant',
              memberId: null,
              person: { provider: 'feishu', appId: alice.appId, tenantId: alice.tenantId, family: 'open_id', value: 'ou_revoked' },
              dmChatId: 'oc_dm_revoked',
              bindingKey: JSON.stringify(['feishu', alice.appId, alice.tenantId, 'open_id', 'ou_revoked']),
              status: 'revoked',
              grantedByTokenId: 'admin-1',
              grantedAt: nowIso,
              revokedAt: nowIso,
              revokedByTokenId: 'admin-1',
              revokedReason: 'Revoked before rollback',
            }),
          )
          db.prepare('INSERT OR REPLACE INTO "u_im_team_execution_tasks" (key, value) VALUES (?, ?)').run(
            kTeamPost,
            JSON.stringify({
              taskId: 'team-post-11ac',
              deliveryKey: kTeamPost,
              audienceChatId: 'oc_team_grp',
              sendStatus: 'sent',
              sendReason: null,
              deliverySends: { [kTeamPost]: { status: 'sent', reason: null } },
              updatedAt: nowIso,
            }),
          )
          db.close()
        }

        // Roll back v5 -> v4 twice (confirming idempotent retry with per-delivery partial group guards
        // and carried post-backup standing-team task):
        for (let i = 0; i < 2; i += 1) {
          await recoverStoreForBinaryRollback({
            backupDir: bkpGrp, newerSqlitePath: tGrp.sqlitePath, outputSqlitePath: tGrp.sqlitePath,
            ingressSqlitePath: tGrp.ingressSqlitePath, targetSchemaVersion: 4, expectedTenantId: 'tenant-11ac-grp',
          })
        }
        {
          const teamCheckDb = new DatabaseSync(tGrp.sqlitePath, { readOnly: true })
          const carriedTeamRow = teamCheckDb.prepare('SELECT value FROM "u_im_team_execution_tasks" WHERE key = ?')
            .get(kTeamPost) as { value: string } | undefined
          teamCheckDb.close()
          expect(carriedTeamRow).toBeDefined()
          if (carriedTeamRow !== undefined) {
            expect((JSON.parse(carriedTeamRow.value) as Record<string, unknown>).sendStatus).toBe('sent')
          }
        }

        // Boot ACTUAL legacy v4 (cloud-only) and verify every positive and negative authorization control:
        r = await tGrp.startRoute()
        b = await tGrp.boot(v4RuntimePlugin, 'v4-rb.sock')
        // 1. result='sent' + group_notice='pending':
        expect((await b.runtimeService.handleAuthorizeResult({
          id: 'g1r', type: 'authorize_result', deliveryKey: kResSent, sessionId: null,
        })).decision).toBe('deny')
        const g1g = await b.runtimeService.handleAuthorizeResult({
          id: 'g1g', type: 'authorize_result', deliveryKey: kResSent, purpose: 'group_notice', sessionId: null,
        })
        expect(g1g.decision).toBe('allow')
        expect(g1g.destinationKind).toBe('group_notice')
        expect(g1g.destinationChatId).toBe('oc_cloud_grp')

        // 2. result='unknown' + group_notice='pending':
        expect((await b.runtimeService.handleAuthorizeResult({
          id: 'g2r', type: 'authorize_result', deliveryKey: kResLost, sessionId: null,
        })).decision).toBe('uncertain')
        expect((await b.runtimeService.handleAuthorizeResult({
          id: 'g2g', type: 'authorize_result', deliveryKey: kResLost, purpose: 'group_notice', sessionId: null,
        })).decision).toBe('allow')

        // 3. group_notice='sent' + result='pending':
        expect((await b.runtimeService.handleAuthorizeResult({
          id: 'g3g', type: 'authorize_result', deliveryKey: kGnSent, purpose: 'group_notice', sessionId: null,
        })).decision).toBe('deny')
        const g3rOk = await b.runtimeService.handleAuthorizeResult({
          id: 'g3r-ok', type: 'authorize_result', deliveryKey: kGnSent, sessionId: null,
          requesterDmChatId: 'oc_dm_alice',
        })
        expect(g3rOk.decision).toBe('allow')
        expect(g3rOk.destinationKind).toBe('requester_dm')
        expect(g3rOk.destinationChatId).toBe('oc_dm_alice')
        // Wrong DM chat (mismatching pinned requesterDmChatId), group-chat-as-DM, and omitted DM on cloud-only v4 ALL deny:
        expect((await b.runtimeService.handleAuthorizeResult({
          id: 'g3r-bad-dm', type: 'authorize_result', deliveryKey: kGnSent, sessionId: null,
          requesterDmChatId: 'oc_dm_wrong',
        })).decision).toBe('deny')
        expect((await b.runtimeService.handleAuthorizeResult({
          id: 'g3r-grp-dm', type: 'authorize_result', deliveryKey: kGnSent, sessionId: null,
          requesterDmChatId: 'oc_cloud_grp',
        })).decision).toBe('deny')
        const g3rNoDm = await b.runtimeService.handleAuthorizeResult({
          id: 'g3r-no-dm', type: 'authorize_result', deliveryKey: kGnSent, sessionId: null,
        })
        expect(g3rNoDm.decision).toBe('deny')
        expect(g3rNoDm.reason).toContain('No verified private DM binding')

        // 4. group_notice='unknown' + result='pending':
        expect((await b.runtimeService.handleAuthorizeResult({
          id: 'g4g', type: 'authorize_result', deliveryKey: kGnLost, purpose: 'group_notice', sessionId: null,
        })).decision).toBe('uncertain')
        expect((await b.runtimeService.handleAuthorizeResult({
          id: 'g4r', type: 'authorize_result', deliveryKey: kGnLost, sessionId: null,
          requesterDmChatId: 'oc_dm_alice',
        })).decision).toBe('allow')

        // 5. Original non-null boundGroupChatId mismatch MUST remain denied (never overwritten):
        const gWrong = await b.runtimeService.handleAuthorizeResult({
          id: 'g5g', type: 'authorize_result', deliveryKey: kWrongBoundGrp, purpose: 'group_notice', sessionId: null,
        })
        expect(gWrong.decision).toBe('deny')
        expect(gWrong.reason).toContain('Group chat does not match pinned route')

        // 6. Revoked participant grant MUST remain denied:
        const gRev = await b.runtimeService.handleAuthorizeResult({
          id: 'g6g', type: 'authorize_result', deliveryKey: kRevokedSender, purpose: 'group_notice', sessionId: null,
        })
        expect(gRev.decision).toBe('deny')
        expect(gRev.reason).toContain('revoked')

        // 7. group_reply policy retains fresh audience + grant checks:
        expect((await b.runtimeService.handleAuthorizeResult({
          id: 'g7-no-aud', type: 'authorize_result', deliveryKey: kGroupReply, sessionId: null,
        })).decision).toBe('deny')
        expect((await b.runtimeService.handleAuthorizeResult({
          id: 'g7-intruder', type: 'authorize_result', deliveryKey: kGroupReply, sessionId: null,
          groupAudience: {
            complete: true,
            members: [
              JSON.stringify(['feishu', alice.appId, alice.tenantId, 'open_id', alice.value]),
              JSON.stringify(['feishu', alice.appId, alice.tenantId, 'open_id', 'ou_intruder']),
            ],
            observedAt: new Date().toISOString(),
          },
        })).decision).toBe('deny')
        const g7Ok = await b.runtimeService.handleAuthorizeResult({
          id: 'g7-ok', type: 'authorize_result', deliveryKey: kGroupReply, sessionId: null,
          groupAudience: {
            complete: true,
            members: [JSON.stringify(['feishu', alice.appId, alice.tenantId, 'open_id', alice.value])],
            observedAt: new Date().toISOString(),
          },
        })
        expect(g7Ok.decision).toBe('allow')
        expect(g7Ok.destinationKind).toBe('group_reply')
        await b.dispose()
        await r.close()

        // 8. Verify wrong-sender isolation on an isolated copy (a wrong sender pinned against kResSent's
        //    guard revision MUST be denied because readers contains ONLY kResSent's exact sender):
        {
          const tIso = await setupTenant('c5-11ac-wrong-sender', 'tenant-11ac-grp')
          await copyFile(tGrp.sqlitePath, tIso.sqlitePath)
          await copyFile(tGrp.ingressSqlitePath, tIso.ingressSqlitePath)
          const kWrongSender = mkGrpKey('ev_11ac_wrong_sender', 'oc_cloud_grp', 'ou_bob_unauthorized')
          const isoDb = new DatabaseSync(tIso.sqlitePath)
          const resSentPin = JSON.parse(
            (isoDb.prepare('SELECT value FROM "u_im_cloud_deployment_pinned_deliveries" WHERE key = ?')
              .get(kResSent) as { value: string }).value,
          ) as Record<string, unknown>
          isoDb.prepare('INSERT OR REPLACE INTO "u_im_cloud_deployment_pinned_deliveries" (key, value) VALUES (?, ?)').run(
            kWrongSender,
            JSON.stringify({ ...resSentPin, deliveryKey: kWrongSender }),
          )
          isoDb.close()
          const rIso = await tIso.startRoute()
          const bIso = await tIso.boot(v4RuntimePlugin, 'v4-ws.sock')
          const wsDec = await bIso.runtimeService.handleAuthorizeResult({
            id: 'ws-1', type: 'authorize_result', deliveryKey: kWrongSender, purpose: 'group_notice', sessionId: null,
          })
          expect(wsDec.decision).toBe('deny')
          expect(wsDec.reason).toContain('not authorized by pinned revision')
          await bIso.dispose()
          await rIso.close()
        }

        // 9. Hybrid resident (`hasLocalDmAuthority() === true`, static assistant configured): even WITHOUT
        //    passing `requesterDmChatId`, actual legacy v4 allows unsettled `result` on `kGnSent` via local DM authority!
        r = await tGrp.startRoute()
        b = await tGrp.boot(v4RuntimePlugin, 'v4-hyb.sock', { enableStaticTask: true })
        const hybGn = await b.runtimeService.handleAuthorizeResult({
          id: 'hyb-gn', type: 'authorize_result', deliveryKey: kGnSent, purpose: 'group_notice', sessionId: null,
        })
        expect(hybGn.decision).toBe('deny')
        const hybRes = await b.runtimeService.handleAuthorizeResult({
          id: 'hyb-res', type: 'authorize_result', deliveryKey: kGnSent, sessionId: null,
        })
        expect(hybRes.decision).toBe('allow')
        expect(hybRes.destinationKind).toBe('requester_dm')
        expect(hybRes.destinationChatId).toBe('oc_dm_alice')
        await b.dispose()
        await r.close()

        // 10. Re-upgrade v4 -> v5 cleanly unwraps every per-delivery partial group guard revision & synthetic boundGroupChatId:
        await upgradeStoreWithVerifiedBackup({
          sqlitePath: tGrp.sqlitePath, backupDir: join(tGrp.root, 'bkp-c2'), expectedTenantId: 'tenant-11ac-grp',
        })
        {
          const checkDb = new DatabaseSync(tGrp.sqlitePath, { readOnly: true })
          const guardKeys = (checkDb.prepare(
            'SELECT key FROM "u_im_cloud_deployment_revisions" WHERE key LIKE ?',
          ).all('rev-settled-v4-guard%') as Array<{ key: string }>).map(row => row.key)
          expect(guardKeys).toEqual([])
          const pinResSent = JSON.parse(
            (checkDb.prepare('SELECT value FROM "u_im_cloud_deployment_pinned_deliveries" WHERE key = ?')
              .get(kResSent) as { value: string }).value,
          ) as Record<string, unknown>
          expect(pinResSent.revisionId).toBe('rev-0')
          expect(pinResSent.boundGroupChatId).toBeNull()
          const pinWrong = JSON.parse(
            (checkDb.prepare('SELECT value FROM "u_im_cloud_deployment_pinned_deliveries" WHERE key = ?')
              .get(kWrongBoundGrp) as { value: string }).value,
          ) as Record<string, unknown>
          expect(pinWrong.boundGroupChatId).toBe('oc_other_pinned_grp')
          checkDb.close()
        }
        r = await tGrp.startRoute()
        b = await tGrp.boot(runtimePlugin, 'v5-c2.sock')
        expect((await b.runtimeService.handleAuthorizeResult({
          id: 'v5g1r', type: 'authorize_result', deliveryKey: kResSent, sessionId: null,
        })).decision).toBe('deny')
        expect((await b.runtimeService.handleAuthorizeResult({
          id: 'v5g1g', type: 'authorize_result', deliveryKey: kResSent, purpose: 'group_notice', sessionId: null,
        })).decision).toBe('allow')
        expect((await b.runtimeService.handleAuthorizeResult({
          id: 'v5g3g', type: 'authorize_result', deliveryKey: kGnSent, purpose: 'group_notice', sessionId: null,
        })).decision).toBe('deny')
        expect((await b.runtimeService.handleAuthorizeResult({
          id: 'v5g3r', type: 'authorize_result', deliveryKey: kGnSent, sessionId: null,
        })).decision).toBe('allow')
        await b.dispose()
        await r.close()
      }
    } finally {
      await rm(workDir, { recursive: true, force: true })
    }
  }, 180_000)
})

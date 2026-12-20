/**
 * End-to-end Linux tests covering Milestones 1, 2, and 4:
 * - Schema v1 -> v2 monotonic migration & legacy bearer token privilege disablement
 * - Host-side per-tenant administrator register, last-admin guard, audited recovery, & writer fencing
 * - First-device admin enrollment without Feishu via restricted SSH challenge + Ed25519 proof
 * - Member invitation without Feishu, anti-hijack forwarding defense, device & member revocation
 * - Immutable publication requests, approve/reject races, queued revocation ahead of approval/activation
 * - Altered files, widened audience rejection, rollback attribution, and reader audience enforcement
 * - Single-record durable inbox, restart delivery recovery, multi-admin DMs, unbound/removed/uncertain handling
 */

import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign, X509Certificate } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import LlmRuntime, { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SharedEmployeeChat, sharedChatDomain, sharedChatLimitsSchema } from '../src/shared-employee-chat.ts'
import { defineDomain, DomainFacility, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { sharedEmployeeCatalogSchema, sharedEmployeeSchema } from '../src/shared-employee-schema.ts'
import {
  AdminControlIpcClient,
  AdminControlIpcServer,
  AdminRegisterError,
  CLOUD_DEPLOYMENT_DOMAIN_NAME,
  CloudDeploymentStore,
  cloudDeploymentDomainSpec,
  computeAudienceDigest,
  createLinuxCapabilityInventory,
  deriveCloudReleaseFromLocalAuthoring,
  generateDeviceKeyPair,
  grantTenantAdmin,
  IngressDeploymentRouteStore,
  ingressDeploymentRouteDomainSpec,
  IngressRouteIpcClient,
  IngressRouteIpcServer,
  initAdminRegister,
  readTenantAdminRegister,
  recoverTenantAdmin,
  RemoteResidentAdminClient,
  ResidentAdminTlsServer,
  revokeTenantAdmin,
  signDeviceProof,
  writeTenantAdminRegisterAtomic,
  type AuthoredEmployeeProfileLike,
  type VerifiedPerson,
} from '../src/index.ts'

const ROUTE = { provider: 'deepseek-official', model: 'deepseek-chat' }
const EMPLOYEE: AuthoredEmployeeProfileLike = {
  id: 'emp-org-1',
  name: '机构资料专员',
  responsibility: '负责整理机构公开资料和项目核对',
  instructions: '请先阅读 guidelines.md 后再输出结论。',
  revision: 3,
  defaultModel: ROUTE,
  capabilities: { allowedTools: ['read', 'write', 'edit', 'ask_user_question'] },
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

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

async function createSqliteFacility(ctx: Context, dbPath: string, key: string) {
  const sqlite = new SqliteStorageBackend({ path: dbPath, journalMode: 'wal' })
  const unregister = ctx.storage.backend.register(key, sqlite)
  const facility = new DomainFacility(ctx, { backend: key, routes: {} })
  return {
    facility,
    async close() {
      await facility.closeAll()
      await sqlite.close()
      unregister()
    },
  }
}

async function makeWorkspace(root: string, content = '# Org Guidelines\nConfidential rule 1.\n') {
  const ws = join(root, `ws-${randomUUID().slice(0, 8)}`)
  await mkdir(ws, { recursive: true })
  await writeFile(join(ws, 'guidelines.md'), content, 'utf8')
  return ws
}

async function createOrgFixture(options?: {
  readonly tenantId?: string
  readonly organizationName?: string
  readonly modelAdapter?: LlmAdapter
  readonly adminSessionTtlMs?: number
  readonly now?: () => number
  readonly withIngressNotifications?: boolean
  readonly aliceFeishu?: VerifiedPerson | null
  readonly bobFeishu?: VerifiedPerson | null
}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cloud-org-'))
  const tenantId = options?.tenantId ?? 'tenant-org-a'
  const organizationName = options?.organizationName ?? '青禾公益研究院'
  const cert = await generateCert(root)
  const registerPath = join(root, 'admin-register.json')
  const controlSocketPath = join(root, 'admin-control.sock')
  const routeSocketPath = join(root, 'ingress-route.sock')
  const dbPath = join(root, 'tenant.sqlite')
  const ingressDbPath = join(root, 'ingress.sqlite')
  const stateDirectory = join(root, 'state')
  const publishRoot = join(root, 'publish')
  await mkdir(stateDirectory, { recursive: true })
  await mkdir(publishRoot, { recursive: true })

  await initAdminRegister({
    registerPath,
    tenantId,
    organizationName,
    firstAdmin: {
      memberId: 'alice',
      displayName: 'Alice Admin',
      sshPrincipal: 'alice@org.internal',
      authorizedProjects: ['proj-alpha', 'proj-beta'],
      ...(options?.aliceFeishu !== undefined ? { feishuPerson: options.aliceFeishu } : {}),
    },
    hostActor: 'it-root',
    now: options?.now,
  })

  const ctx = new Context()
  await ctx.plugin(Storage)
  if (options?.modelAdapter) {
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter([ROUTE.provider], options.modelAdapter)
  }
  const db = await createSqliteFacility(ctx, dbPath, `sqlite:${tenantId}`)
  const ingressDb = await createSqliteFacility(ctx, ingressDbPath, `sqlite:ingress:${tenantId}`)

  const ingressRouteStore = new IngressDeploymentRouteStore(
    await ingressDb.facility.open(ingressDeploymentRouteDomainSpec),
    options?.now,
  )
  await ingressRouteStore.ensureTenantSeed({ tenantId, revisionId: 'rev-0', ingressEnabled: false })
  const ingressIpcServer = new IngressRouteIpcServer(routeSocketPath, tenantId, ingressRouteStore)
  await ingressIpcServer.listen()
  const ingressClient = new IngressRouteIpcClient(routeSocketPath, tenantId)

  const inventory = createLinuxCapabilityInventory({
    tenantId,
    authorizedProjects: ['proj-alpha', 'proj-beta'],
    availableModelRoutes: [ROUTE],
    provisionedModelCredentialRefs: ['cred-deepseek-prod'],
  })

  const openStoreAndServer = async () => {
    const store = await CloudDeploymentStore.open({
      domain: await db.facility.open(cloudDeploymentDomainSpec),
      stateDirectory,
      publishRoot,
      getInventory: () => inventory,
      initialSeed: { projectCode: 'proj-alpha', ingressEnabled: false },
      ingressCoordinator: ingressClient,
      adminRegisterPath: registerPath,
      organizationName,
      adminSessionTtlMs: options?.adminSessionTtlMs ?? 120_000,
      notificationRetryDelaysMs: [100, 200],
      now: options?.now,
    })
    const controlServer = new AdminControlIpcServer(controlSocketPath, tenantId, store, 0o600)
    await controlServer.listen()
    const tlsServer = new ResidentAdminTlsServer({
      host: '127.0.0.1',
      port: 0,
      certPath: cert.certPath,
      keyPath: cert.keyPath,
    }, store, options?.now, new SharedEmployeeChat(await db.facility.open(sharedChatDomain), store,
      () => ctx.get('llm'), sharedChatLimitsSchema.parse({}), new AbortController().signal))
    const addr = await tlsServer.listen()
    const client = new RemoteResidentAdminClient({
      endpointUrl: `https://127.0.0.1:${addr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    return { store, controlServer, tlsServer, client }
  }

  let live = await openStoreAndServer()
  let closed = false

  const closeAll = async () => {
    if (closed) return
    closed = true
    await live.tlsServer.close().catch(() => undefined)
    await live.controlServer.close().catch(() => undefined)
    await ingressIpcServer.close().catch(() => undefined)
    await db.close().catch(() => undefined)
    await ingressDb.close().catch(() => undefined)
    await ctx.fiber.dispose().catch(() => undefined)
    await rm(root, { recursive: true, force: true }).catch(() => undefined)
  }
  cleanups.push(closeAll)

  const restartTenant = async () => {
    await live.tlsServer.close()
    await live.controlServer.close()
    await db.facility.closeAll()
    live = await openStoreAndServer()
    return live
  }

  const enrollFirstAdminViaSsh = async (memberId = 'alice', sshPrincipal = 'alice@org.internal') => {
    const keypair = generateDeviceKeyPair()
    const started = await live.client.beginFirstAdminEnrollment({
      memberId,
      deviceLabel: `${memberId}-macbook`,
      publicKeyPem: keypair.publicKeyPem,
    })
    const controlClient = new AdminControlIpcClient(controlSocketPath, tenantId)
    await controlClient.verifySshChallenge({
      tenantId,
      challengeId: started.challengeId,
      nonce: started.nonce,
      memberId,
      deviceId: started.deviceId,
      publicKeyFingerprint: keypair.publicKeyFingerprint,
      verifiedSshPrincipal: sshPrincipal,
      sshKeyKind: 'admin_personal',
    })
    const signatureBase64 = signDeviceProof(keypair.privateKeyPem, started.proofChallenge)
    const completed = await live.client.completeFirstAdminEnrollment({
      enrollmentId: started.enrollmentId,
      challengeId: started.challengeId,
      signatureBase64,
    })
    return { keypair, started, completed }
  }

  return {
    root,
    tenantId,
    organizationName,
    cert,
    registerPath,
    controlSocketPath,
    routeSocketPath,
    inventory,
    ingressRouteStore,
    get store() { return live.store },
    get client() { return live.client },
    get endpoint() { return live.tlsServer.address() },
    restartTenant,
    enrollFirstAdminViaSsh,
    closeAll,
  }
}

describe('Octopus cloud onboarding, host grants, member publishing, approvals, and durable inbox', () => {
  it('consumes a root-bound bootstrap once across competing devices, renews by device proof and honors hardware-only policy', async () => {
    const fx = await createOrgFixture()
    const ipc = new AdminControlIpcClient(fx.controlSocketPath, fx.tenantId)
    expect(await ipc.firstAdminStatus()).toMatchObject({ firstAdminStatus: 'unclaimed', firstAdminMemberId: 'alice' })
    const begin = async () => {
      const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
      const publicKeyPem = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString()
      const started = await fx.client.beginFirstAdminEnrollment({ memberId: 'alice', deviceLabel: 'Mac', publicKeyPem })
      const proof = (c: string) => sign('sha256', Buffer.from(`octopus-device-proof-v1:${c}`), keys.privateKey).toString('base64')
      const command = {
        tenantId: fx.tenantId, challengeId: started.challengeId, nonce: started.nonce,
        memberId: 'alice', deviceId: started.deviceId, publicKeyFingerprint: started.publicKeyFingerprint,
        verifiedSshPrincipal: 'alice@org.internal', sshKeyKind: 'server_admin_bootstrap' as const,
      }
      await expect(ipc.verifySshChallenge(command)).rejects.toMatchObject({ code: 'ADMIN_REQUIRED' })
      const digest = createHash('sha256').update(JSON.stringify([fx.tenantId, started.challengeId, started.nonce,
        'alice', started.deviceId, started.publicKeyFingerprint, 1])).digest('hex')
      await writeFile(join(fx.root, `bootstrap-${started.challengeId}.grant`), JSON.stringify(digest) + '\n', { mode: 0o644 })
      await expect(ipc.verifySshChallenge(command)).resolves.toMatchObject({ verified: true })
      await expect(ipc.verifySshChallenge(command)).rejects.toMatchObject({ code: 'CHALLENGE_REPLAYED' })
      const deviceSecret = randomBytes(32).toString('base64url')
      const finish = () => fx.client.completeFirstAdminEnrollment({ challengeId: started.challengeId, enrollmentId: started.enrollmentId,
        deviceSecret, signatureBase64: proof(`${started.proofChallenge}:${deviceSecret}`) })
      await expect(fx.client.completeFirstAdminEnrollment({ challengeId: started.challengeId, enrollmentId: started.enrollmentId,
        deviceSecret: randomBytes(32).toString('base64url'), signatureBase64: proof(`${started.proofChallenge}:${deviceSecret}`) }))
        .rejects.toMatchObject({ code: 'DEVICE_PROOF_INVALID' })
      return { proof, finish, deviceToken: `dsh-dev.${started.deviceId}.${deviceSecret}` }
    }

    const one = await begin()
    const two = await begin()
    const racing = await Promise.allSettled([one.finish(), two.finish()])
    expect(racing.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected'])
    const winner = racing.findIndex(result => result.status === 'fulfilled')
    const result = racing[winner]
    if (result?.status !== 'fulfilled') throw new Error('Missing enrolled device')
    const keys = winner === 0 ? one : two
    const { deviceToken } = keys
    expect(result.value.deviceToken).toBe(deviceToken)
    await fx.restartTenant()
    expect(await ipc.firstAdminStatus()).toMatchObject({ firstAdminStatus: 'claimed' })
    const challenge = await fx.client.beginAdminSessionChallenge(deviceToken)
    const exchange = (signatureBase64: string) => fx.client.exchangeAdminSession(deviceToken, {
      challengeId: challenge.challengeId, signatureBase64,
    })
    await expect(exchange(keys.proof('another challenge'))).rejects.toMatchObject({ code: 'DEVICE_PROOF_INVALID' })
    const session = await exchange(keys.proof(challenge.proofChallenge))
    await expect(exchange(keys.proof(challenge.proofChallenge))).rejects.toMatchObject({ code: 'CHALLENGE_REPLAYED' })
    const invitation = { intendedMemberId: 'member', intendedDisplayName: 'Member', authorizedProjects: ['proj-alpha'] }
    await expect(fx.client.createInvitation(session.sessionToken, invitation)).resolves.toHaveProperty('inviteCode')
    const register = await readTenantAdminRegister(fx.registerPath, fx.tenantId)
    await writeTenantAdminRegisterAtomic(fx.registerPath, { ...register, firstAdminBootstrapPolicy: 'hardware_required' })
    expect(await ipc.firstAdminStatus()).toMatchObject({ firstAdminStatus: 'hardware_required' })
    await expect(fx.client.createInvitation(session.sessionToken, invitation)).rejects.toMatchObject({ code: 'ADMIN_GRANT_REVOKED' })
    const blocked = await fx.client.beginAdminSessionChallenge(deviceToken)
    await expect(fx.client.exchangeAdminSession(deviceToken, { challengeId: blocked.challengeId,
      signatureBase64: keys.proof(blocked.proofChallenge) })).rejects.toMatchObject({ code: 'ADMIN_SESSION_REQUIRED' })
  })

  it('migrates v1 deployment storage monotonically to v2, retains historic legacy token IDs, and disables legacy bearer privileges across all old routes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-cloud-migrate-'))
    const cert = await generateCert(root)
    const dbPath = join(root, 'v1-tenant.sqlite')
    const stateDirectory = join(root, 'state')
    const publishRoot = join(root, 'publish')
    const registerPath = join(root, 'admin-register.json')
    await mkdir(stateDirectory, { recursive: true })
    await mkdir(publishRoot, { recursive: true })

    // Seed a genuine v1 im_cloud_deployment SQLite unit with an active legacy admin bearer token.
    const ctx1 = new Context()
    await ctx1.plugin(Storage)
    const db1 = await createSqliteFacility(ctx1, dbPath, 'sqlite:v1')
    const v1Spec = defineDomain({
      name: CLOUD_DEPLOYMENT_DOMAIN_NAME,
      version: 1,
      tables: {
        admin_auth: domainTable<string, Record<string, unknown>>(z.record(z.string(), z.unknown())),
        admin_tokens: domainTable<string, Record<string, unknown>>(z.record(z.string(), z.unknown())),
        revisions: domainTable<string, Record<string, unknown>>(z.record(z.string(), z.unknown())),
        active_state: domainTable<string, Record<string, unknown>>(z.record(z.string(), z.unknown())),
        generations: domainTable<string, Record<string, unknown>>(z.record(z.string(), z.unknown())),
        group_challenges: domainTable<string, Record<string, unknown>>(z.record(z.string(), z.unknown())),
        feishu_routes: domainTable<string, Record<string, unknown>>(z.record(z.string(), z.unknown())),
        audit_log: domainTable<string, Record<string, unknown>>(z.record(z.string(), z.unknown())),
        pinned_deliveries: domainTable<string, Record<string, unknown>>(z.record(z.string(), z.unknown())),
      },
    })
    const legacyTokenId = randomUUID()
    const legacySecret = 'legacy_secret_value_0123456789abcdef'
    const legacyBearer = `dsh-adm.${legacyTokenId}.${legacySecret}`
    const legacyHash = createHash('sha256').update(legacySecret, 'utf8').digest('hex')
    const nowIso = new Date().toISOString()

    const v1Domain = await db1.facility.open(v1Spec)
    await v1Domain.table('admin_tokens').put(legacyTokenId, {
      tokenId: legacyTokenId,
      tenantId: 'tenant-mig',
      label: 'Legacy v1 Bootstrap Admin',
      tokenHash: legacyHash,
      authorizedProjects: ['proj-alpha'],
      createdAt: nowIso,
      rotatedFromTokenId: null,
      revokedAt: null,
      revokedReason: null,
    })
    await db1.close()
    await ctx1.fiber.dispose()

    // Reopen the exact SQLite file with v2 CloudDeploymentStore!
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-mig',
      organizationName: 'Migrated Org',
      firstAdmin: {
        memberId: 'alice',
        displayName: 'Alice',
        sshPrincipal: 'alice@mig',
        authorizedProjects: ['proj-alpha'],
      },
      hostActor: 'it-root',
    })
    const ctx2 = new Context()
    await ctx2.plugin(Storage)
    const db2 = await createSqliteFacility(ctx2, dbPath, 'sqlite:v2')
    cleanups.push(async () => {
      await db2.close()
      await ctx2.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    })

    const inventory = createLinuxCapabilityInventory({
      tenantId: 'tenant-mig',
      authorizedProjects: ['proj-alpha'],
      availableModelRoutes: [ROUTE],
      provisionedModelCredentialRefs: ['cred-prod'],
    })
    const store = await CloudDeploymentStore.open({
      domain: await db2.facility.open(cloudDeploymentDomainSpec),
      stateDirectory,
      publishRoot,
      getInventory: () => inventory,
      initialSeed: { projectCode: 'proj-alpha', ingressEnabled: false },
      adminRegisterPath: registerPath,
    })
    const server = new ResidentAdminTlsServer({
      host: '127.0.0.1',
      port: 0,
      certPath: cert.certPath,
      keyPath: cert.keyPath,
    }, store)
    const addr = await server.listen()
    cleanups.push(() => server.close())

    // Historic token ID retained and flagged as disabled for privileged ops.
    const historic = store.listHistoricalAdminTokens()
    expect(historic).toHaveLength(1)
    expect(historic[0]?.tokenId).toBe(legacyTokenId)
    expect(historic[0]?.legacyPrivilegesDisabled).toBe(true)
    expect(store.currentOrgState().schemaMigration).toMatchObject({
      fromVersion: 1,
      toVersion: 2,
      legacyTokenIdsDisabled: [legacyTokenId],
    })

    const client = new RemoteResidentAdminClient({
      endpointUrl: `https://127.0.0.1:${addr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const ws = await makeWorkspace(root)
    const derived = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE },
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: 'tenant-mig',
      projectCode: 'proj-alpha',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-prod',
      inventory,
    })

    // Legacy bearer token MUST be rejected on ALL old privileged routes!
    await expect(client.rotateToken(legacyBearer)).rejects.toMatchObject({
      statusCode: 403,
      code: 'LEGACY_TOKEN_PRIVILEGES_DISABLED',
    })
    await expect(client.activateRevision(legacyBearer, {
      activationRequestId: 'act-legacy-1',
      revisionId: 'rev-0',
      expectedActiveRevisionId: 'rev-0',
    })).rejects.toMatchObject({
      statusCode: 403,
      code: 'LEGACY_TOKEN_PRIVILEGES_DISABLED',
    })
    await expect(client.rollbackRevision(legacyBearer, {
      rollbackRequestId: 'rb-legacy-1',
      targetRevisionId: 'rev-0',
      expectedActiveRevisionId: 'rev-0',
    })).rejects.toMatchObject({
      statusCode: 403,
      code: 'LEGACY_TOKEN_PRIVILEGES_DISABLED',
    })
    await expect(client.beginGroupBinding(legacyBearer, {
      appId: 'cli_1',
      projectCode: 'proj-alpha',
      targetRevisionId: 'rev-0',
      authorizedSender: { provider: 'feishu', appId: 'cli_1', tenantId: 'org_1', family: 'open_id', value: 'ou_1' },
    })).rejects.toMatchObject({
      statusCode: 403,
      code: 'LEGACY_TOKEN_PRIVILEGES_DISABLED',
    })
    await expect(client.releaseFeishuApp(legacyBearer, {
      releaseRequestId: 'rel-legacy-1',
      appId: 'cli_1',
      expectedActiveRevisionId: 'rev-0',
    })).rejects.toMatchObject({
      statusCode: 403,
      code: 'LEGACY_TOKEN_PRIVILEGES_DISABLED',
    })
    // Ensure manifest derivation remains clean for reuse.
    expect(derived.validation.ok).toBe(true)
  })

  it('covers Stage 1: first-admin SSH enrollment without Feishu, wrong member/device/deployment key/nonce replay, expiry re-verification, invite forwarding & expiry, device/member revocation, cross-tenant denial, last-admin guard, and live SSH grant revocation fencing across restart', async () => {
    let clockMs = Date.parse('2026-12-02T12:00:00.000Z')
    const now = () => clockMs
    const fx = await createOrgFixture({ adminSessionTtlMs: 60_000, now })
    const fxOther = await createOrgFixture({ tenantId: 'tenant-org-b', organizationName: 'Other Org', now })

    // 1. Last-admin guard rejects revoking sole admin alice.
    await expect(revokeTenantAdmin({
      registerPath: fx.registerPath,
      tenantId: fx.tenantId,
      memberId: 'alice',
      hostActor: 'it-root',
      reason: 'accidental removal',
      controlSocketPath: fx.controlSocketPath,
      now,
    })).rejects.toMatchObject({ code: 'LAST_ADMIN_PROTECTED' })

    // 2. First-device admin enrollment without Feishu + negative SSH challenge checks!
    const aliceKeys = generateDeviceKeyPair()
    const started = await fx.client.beginFirstAdminEnrollment({
      memberId: 'alice',
      deviceLabel: 'Alice MacBook',
      publicKeyPem: aliceKeys.publicKeyPem,
    })
    expect(started.organizationName).toBe('青禾公益研究院')
    const controlClient = new AdminControlIpcClient(fx.controlSocketPath, fx.tenantId)

    // Deployment key & shared login confer NO approval/enrollment rights.
    await expect(controlClient.verifySshChallenge({
      tenantId: fx.tenantId,
      challengeId: started.challengeId,
      nonce: started.nonce,
      memberId: 'alice',
      deviceId: started.deviceId,
      publicKeyFingerprint: aliceKeys.publicKeyFingerprint,
      verifiedSshPrincipal: 'alice@org.internal',
      sshKeyKind: 'deployment',
    })).rejects.toMatchObject({ code: 'DEPLOYMENT_KEY_DENIED' })

    // Wrong member / wrong principal / wrong device / wrong nonce all rejected!
    await expect(controlClient.verifySshChallenge({
      tenantId: fx.tenantId,
      challengeId: started.challengeId,
      nonce: started.nonce,
      memberId: 'alice',
      deviceId: randomUUID(),
      publicKeyFingerprint: aliceKeys.publicKeyFingerprint,
      verifiedSshPrincipal: 'alice@org.internal',
      sshKeyKind: 'admin_personal',
    })).rejects.toMatchObject({ code: 'CHALLENGE_MISMATCH' })

    await expect(controlClient.verifySshChallenge({
      tenantId: fx.tenantId,
      challengeId: started.challengeId,
      nonce: 'wrong-nonce-value-0123456789',
      memberId: 'alice',
      deviceId: started.deviceId,
      publicKeyFingerprint: aliceKeys.publicKeyFingerprint,
      verifiedSshPrincipal: 'alice@org.internal',
      sshKeyKind: 'admin_personal',
    })).rejects.toMatchObject({ code: 'CHALLENGE_MISMATCH' })

    await expect(controlClient.verifySshChallenge({
      tenantId: fx.tenantId,
      challengeId: started.challengeId,
      nonce: started.nonce,
      memberId: 'alice',
      deviceId: started.deviceId,
      publicKeyFingerprint: aliceKeys.publicKeyFingerprint,
      verifiedSshPrincipal: 'impostor@org.internal',
      sshKeyKind: 'admin_personal',
    })).rejects.toMatchObject({ code: 'ADMIN_GRANT_REVOKED' })

    // Exact match succeeds once.
    const verified = await controlClient.verifySshChallenge({
      tenantId: fx.tenantId,
      challengeId: started.challengeId,
      nonce: started.nonce,
      memberId: 'alice',
      deviceId: started.deviceId,
      publicKeyFingerprint: aliceKeys.publicKeyFingerprint,
      verifiedSshPrincipal: 'alice@org.internal',
      sshKeyKind: 'admin_personal',
    })
    expect(verified.verified).toBe(true)

    // Replayed nonce MUST fail!
    await expect(controlClient.verifySshChallenge({
      tenantId: fx.tenantId,
      challengeId: started.challengeId,
      nonce: started.nonce,
      memberId: 'alice',
      deviceId: started.deviceId,
      publicKeyFingerprint: aliceKeys.publicKeyFingerprint,
      verifiedSshPrincipal: 'alice@org.internal',
      sshKeyKind: 'admin_personal',
    })).rejects.toMatchObject({ code: 'CHALLENGE_REPLAYED' })

    // Bad Ed25519 proof signature rejected!
    const rogueKeys = generateDeviceKeyPair()
    await expect(fx.client.completeFirstAdminEnrollment({
      enrollmentId: started.enrollmentId,
      challengeId: started.challengeId,
      signatureBase64: signDeviceProof(rogueKeys.privateKeyPem, started.proofChallenge),
    })).rejects.toMatchObject({ statusCode: 403, code: 'DEVICE_PROOF_INVALID' })

    // Valid Ed25519 proof completes first-admin enrollment.
    const aliceEnrolled = await fx.client.completeFirstAdminEnrollment({
      enrollmentId: started.enrollmentId,
      challengeId: started.challengeId,
      signatureBase64: signDeviceProof(aliceKeys.privateKeyPem, started.proofChallenge),
    })
    let aliceAdminSession = aliceEnrolled.adminSession.sessionToken
    const aliceDeviceToken = aliceEnrolled.deviceToken

    // 3. Session expiry + re-verification over SSH!
    clockMs += 61_000
    await expect(fx.client.createInvitation(aliceAdminSession, {
      intendedMemberId: 'carol',
      intendedDisplayName: 'Carol Member',
      authorizedProjects: ['proj-alpha'],
    })).rejects.toMatchObject({ statusCode: 401, code: 'ADMIN_SESSION_EXPIRED' })

    const reverifyChallenge = await fx.client.beginAdminSessionChallenge(aliceDeviceToken)
    await controlClient.verifySshChallenge({
      tenantId: fx.tenantId,
      challengeId: reverifyChallenge.challengeId,
      nonce: reverifyChallenge.nonce,
      memberId: 'alice',
      deviceId: aliceEnrolled.device.deviceId,
      publicKeyFingerprint: aliceKeys.publicKeyFingerprint,
      verifiedSshPrincipal: 'alice@org.internal',
      sshKeyKind: 'admin_personal',
    })
    const refreshed = await fx.client.exchangeAdminSession(aliceDeviceToken, {
      challengeId: reverifyChallenge.challengeId,
      signatureBase64: signDeviceProof(aliceKeys.privateKeyPem, reverifyChallenge.proofChallenge),
    })
    aliceAdminSession = refreshed.sessionToken

    // 4. Member invitation without Feishu: inspect before joining, forwarded invite attack, expiry!
    const expiredInvite = await fx.client.createInvitation(aliceAdminSession, {
      intendedMemberId: 'dave',
      intendedDisplayName: 'Dave',
      authorizedProjects: ['proj-alpha'],
      ttlMs: 10_000,
    })
    clockMs += 11_000
    await expect(fx.client.claimInvitation({
      inviteCode: expiredInvite.inviteCode,
      deviceLabel: 'Dave Laptop',
      publicKeyPem: generateDeviceKeyPair().publicKeyPem,
    })).rejects.toMatchObject({ statusCode: 410, code: 'INVITE_EXPIRED' })

    const invite = await fx.client.createInvitation(aliceAdminSession, {
      intendedMemberId: 'carol',
      intendedDisplayName: 'Carol Member',
      authorizedProjects: ['proj-alpha'],
      ttlMs: 300_000,
    })
    const preview = await fx.client.inspectInvitation(invite.inviteCode)
    expect(preview.organizationName).toBe('青禾公益研究院')
    expect(preview.intendedMemberId).toBe('carol')
    expect(preview.intendedDisplayName).toBe('Carol Member')

    // Attacker forwards the invite and tries to claim first: MUST NOT consume invite or displace Carol!
    const attackerKeys = generateDeviceKeyPair()
    const attackerClaim = await fx.client.claimInvitation({
      inviteCode: invite.inviteCode,
      deviceLabel: 'Attacker Box',
      publicKeyPem: attackerKeys.publicKeyPem,
    })
    await expect(fx.client.completeMemberEnrollment({
      enrollmentId: attackerClaim.enrollmentId,
      signatureBase64: signDeviceProof(attackerKeys.privateKeyPem, attackerClaim.proofChallenge),
    })).rejects.toMatchObject({ statusCode: 403, code: 'ENROLLMENT_NOT_CONFIRMED' })

    // Intended recipient Carol claims the SAME invite and shows verification code to Alice.
    const carolKeys1 = generateDeviceKeyPair()
    const carolClaim1 = await fx.client.claimInvitation({
      inviteCode: invite.inviteCode,
      deviceLabel: 'Carol MacBook',
      publicKeyPem: carolKeys1.publicKeyPem,
    })
    // Wrong verification code fails!
    await expect(fx.client.confirmMemberEnrollment(aliceAdminSession, {
      enrollmentId: carolClaim1.enrollmentId,
      verificationCode: 'ZZZZ-ZZZZ',
    })).rejects.toMatchObject({ statusCode: 403, code: 'VERIFICATION_CODE_MISMATCH' })

    // Admin confirms Carol's exact enrollment + code; Carol completes with Ed25519 key proof!
    await fx.client.confirmMemberEnrollment(aliceAdminSession, {
      enrollmentId: carolClaim1.enrollmentId,
      verificationCode: carolClaim1.verificationCode,
    })
    const carolDevice1 = await fx.client.completeMemberEnrollment({
      enrollmentId: carolClaim1.enrollmentId,
      signatureBase64: signDeviceProof(carolKeys1.privateKeyPem, carolClaim1.proofChallenge),
    })
    // Now invite is consumed; attacker cannot complete even later!
    await expect(fx.client.claimInvitation({
      inviteCode: invite.inviteCode,
      deviceLabel: 'Replay',
      publicKeyPem: generateDeviceKeyPair().publicKeyPem,
    })).rejects.toMatchObject({ statusCode: 409, code: 'INVITE_CONSUMED' })

    // Member calling admin API is denied!
    await expect(fx.client.createInvitation(carolDevice1.deviceToken, {
      intendedMemberId: 'mallory',
      intendedDisplayName: 'Mallory',
      authorizedProjects: ['proj-alpha'],
    })).rejects.toMatchObject({ statusCode: 403, code: 'ADMIN_SESSION_REQUIRED' })
    await expect(fx.client.activateRevision(carolDevice1.deviceToken, {
      activationRequestId: 'act-member',
      revisionId: 'rev-0',
      expectedActiveRevisionId: 'rev-0',
    })).rejects.toMatchObject({ statusCode: 403, code: 'ADMIN_SESSION_REQUIRED' })

    // Cross-tenant denial: Carol's token from tenant-org-a rejected on tenant-org-b!
    await expect(fxOther.client.getOrgStatus(carolDevice1.deviceToken)).rejects.toMatchObject({ statusCode: 401 })
    await expect(fxOther.client.inspect(aliceAdminSession)).rejects.toMatchObject({ statusCode: 401 })

    // 5. Member submits revision without Feishu and admin finds it in server inbox!
    const ws = await makeWorkspace(fx.root)
    const derived = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE },
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: fx.tenantId,
      projectCode: 'proj-alpha',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: fx.inventory,
    })
    expect(derived.validation.ok).toBe(true)
    const submitted = await fx.client.submitPublicationRequest(carolDevice1.deviceToken, {
      submissionRequestId: 'sub-stage1-1',
      manifest: derived.manifest,
      files: derived.files,
      audienceScope: 'narrow',
    })
    const inbox = await fx.client.listPublicationRequests(aliceDeviceToken)
    expect(inbox.pendingCount).toBe(1)
    expect(inbox.requests[0]?.requestId).toBe(submitted.request.requestId)
    const lookedUp = await fx.client.getPublicationRequest(aliceDeviceToken, submitted.request.requestId)
    expect(lookedUp.candidateRevisionId).toBe(submitted.revision.revisionId)

    // 6. Single-device revocation keeps Carol's second device usable; member removal revokes all devices!
    const invite2 = await fx.client.createInvitation(aliceAdminSession, {
      intendedMemberId: 'carol',
      intendedDisplayName: 'Carol Member',
      authorizedProjects: ['proj-alpha'],
    })
    const carolKeys2 = generateDeviceKeyPair()
    const carolClaim2 = await fx.client.claimInvitation({
      inviteCode: invite2.inviteCode,
      deviceLabel: 'Carol iMac',
      publicKeyPem: carolKeys2.publicKeyPem,
    })
    await fx.client.confirmMemberEnrollment(aliceAdminSession, {
      enrollmentId: carolClaim2.enrollmentId,
      verificationCode: carolClaim2.verificationCode,
    })
    const carolDevice2 = await fx.client.completeMemberEnrollment({
      enrollmentId: carolClaim2.enrollmentId,
      signatureBase64: signDeviceProof(carolKeys2.privateKeyPem, carolClaim2.proofChallenge),
    })

    // Carol revokes lost Device 1 herself -> Device 1 rejected, Device 2 still works!
    await fx.client.revokeOwnDevice(carolDevice2.deviceToken, carolDevice1.device.deviceId, 'lost laptop')
    await expect(fx.client.getOrgStatus(carolDevice1.deviceToken)).rejects.toMatchObject({ statusCode: 401, code: 'DEVICE_REVOKED' })
    const status2 = await fx.client.getOrgStatus(carolDevice2.deviceToken)
    expect(status2.memberId).toBe('carol')

    // Admin removes Carol -> Device 2 immediately denied!
    await fx.client.removeMemberAsAdmin(aliceAdminSession, 'carol', 'left organization')
    await expect(fx.client.getOrgStatus(carolDevice2.deviceToken)).rejects.toMatchObject({ statusCode: 403, code: 'MEMBER_REMOVED' })

    // 7. Live SSH grant revocation while Alice's HTTPS session is STILL unexpired!
    // First grant Bob as a second admin (or audited recovery), then revoke Alice and verify synchronous fencing + restart persistence!
    await grantTenantAdmin({
      registerPath: fx.registerPath,
      tenantId: fx.tenantId,
      memberId: 'bob',
      displayName: 'Bob Admin',
      sshPrincipal: 'bob@org.internal',
      authorizedProjects: ['proj-alpha', 'proj-beta'],
      hostActor: 'it-root',
      reason: 'Add second admin',
      controlSocketPath: fx.controlSocketPath,
      now,
    })
    const revokedAlice = await revokeTenantAdmin({
      registerPath: fx.registerPath,
      tenantId: fx.tenantId,
      memberId: 'alice',
      hostActor: 'it-root',
      reason: 'Revoke Alice SSH grant while HTTPS session active',
      controlSocketPath: fx.controlSocketPath,
      now,
    })
    expect(revokedAlice.fenced).toBe(true)
    expect(revokedAlice.invalidatedSessionIds.length).toBeGreaterThan(0)

    // Alice's still-unexpired HTTPS session is IMMEDIATELY denied for the next approval!
    await expect(fx.client.decidePublicationRequest(aliceAdminSession, {
      requestId: submitted.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: submitted.request.candidateRevisionId,
      expectedManifestDigest: submitted.request.manifestDigest,
      expectedAudienceDigest: submitted.request.requestedAudienceDigest,
      expectedAudienceScope: submitted.request.audienceScope,
    })).rejects.toMatchObject({ statusCode: 403 })

    // Restart tenant runtime -> Alice's session STILL denied, and rolling back register file fails closed as STALE!
    await fx.restartTenant()
    await expect(fx.client.decidePublicationRequest(aliceAdminSession, {
      requestId: submitted.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: submitted.request.candidateRevisionId,
      expectedManifestDigest: submitted.request.manifestDigest,
      expectedAudienceDigest: submitted.request.requestedAudienceDigest,
      expectedAudienceScope: submitted.request.audienceScope,
    })).rejects.toMatchObject({ statusCode: 403 })

    // Audited recovery replaces Bob atomically with Charlie even when Bob is the last active admin!
    const recovered = await recoverTenantAdmin({
      registerPath: fx.registerPath,
      tenantId: fx.tenantId,
      replacementAdmin: {
        memberId: 'charlie',
        displayName: 'Charlie Recovery Admin',
        sshPrincipal: 'charlie@org.internal',
        authorizedProjects: ['proj-alpha', 'proj-beta'],
      },
      revokeMemberId: 'bob',
      hostActor: 'it-security-lead',
      reason: 'Emergency admin key rotation after host audit',
      controlSocketPath: fx.controlSocketPath,
      now,
    })
    expect(recovered.fenced).toBe(true)
    expect(recovered.register.admins.filter(a => a.status === 'active').map(a => a.memberId)).toEqual(['charlie'])
    expect(recovered.register.auditLog.some(entry => entry.action === 'recover')).toBe(true)

    // Stale register rollback (lower registerGeneration on disk) MUST fail closed!
    const currentReg = await readTenantAdminRegister(fx.registerPath, fx.tenantId)
    await writeTenantAdminRegisterAtomic(fx.registerPath, {
      ...currentReg,
      registerGeneration: 1,
    })
    await expect(fx.client.beginFirstAdminEnrollment({
      memberId: 'charlie',
      publicKeyPem: generateDeviceKeyPair().publicKeyPem,
    })).rejects.toMatchObject({ statusCode: 503, code: 'ADMIN_REGISTER_STALE' })
    // Verify register unavailability error class directly.
    await expect(readTenantAdminRegister('/nonexistent/register.json', fx.tenantId)).rejects.toBeInstanceOf(AdminRegisterError)
  })

  it('shares independent employee versions across enrolled devices and preserves policy, pins and withdrawals on restart', async () => {
    const calls: GenerateOptions[] = []
    let providerAvailable = true
    class RecordedReply extends LlmAdapter {
      async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        if (!providerAvailable) throw new Error('Model credential unavailable')
        calls.push(options)
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'Cloud reply' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Cloud reply' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    const fx = await createOrgFixture({ modelAdapter: new RecordedReply() })
    const { completed: alice } = await fx.enrollFirstAdminViaSsh()
    const session = alice.adminSession.sessionToken
    const invite = await fx.client.createInvitation(session, {
      intendedMemberId: 'reader', intendedDisplayName: 'Reader', authorizedProjects: ['proj-beta'],
    })
    const keys = generateDeviceKeyPair()
    const claim = await fx.client.claimInvitation({ inviteCode: invite.inviteCode, publicKeyPem: keys.publicKeyPem })
    await fx.client.confirmMemberEnrollment(session, { enrollmentId: claim.enrollmentId, verificationCode: claim.verificationCode })
    const reader = await fx.client.completeMemberEnrollment({
      enrollmentId: claim.enrollmentId, signatureBase64: signDeviceProof(keys.privateKeyPem, claim.proofChallenge),
    })
    const adminCall = async (token: string, operation: string, body: object) => new Promise<number>((resolve, reject) => {
      const req = httpsRequest({
        host: '127.0.0.1', port: fx.endpoint.port, path: '/v1/org/employees/' + operation,
        method: 'POST', ca: fx.cert.certPem, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)) })
      req.on('error', reject)
      req.end(JSON.stringify(body))
    })
    const directory = async (token: string) => sharedEmployeeCatalogSchema.parse(
      await fx.client.sharedEmployeeRequest(token, 'employees/list', {}),
    )
    const workspaceDir = await makeWorkspace(fx.root)
    const derive = (projectCode: string, revision: number, name: string) => deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { ...EMPLOYEE, revision, name } },
      workspaceDir, selectedRelativePaths: ['guidelines.md'], guidelinesFile: 'guidelines.md',
      tenantId: fx.tenantId, projectCode, defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod', inventory: fx.inventory,
    })
    const publish = async (token: string, derived: Awaited<ReturnType<typeof derive>>) => {
      const receipt = await fx.client.sharedEmployeeRequest(token, 'employees/publish', {
        manifest: derived.manifest,
        files: Array.from(derived.files, ([relativePath, file]) => ({ relativePath, contentBase64: file.toString('base64') })),
      })
      return z.object({ employee: sharedEmployeeSchema }).parse(receipt).employee
    }
    const one = await derive('proj-alpha', 1, 'Employee one')
    expect(await directory(reader.deviceToken)).toEqual({ directPublishEnabled: false, employees: [] })
    await expect(publish(alice.deviceToken, one)).rejects.toMatchObject({ code: 'DIRECT_PUBLISH_DISABLED' })
    expect(await adminCall(reader.deviceToken, 'policy', { enabled: true })).not.toBe(200)
    expect(await adminCall(session, 'policy', { enabled: true })).toBe(200)
    await expect(publish(reader.deviceToken, one)).rejects.toMatchObject({ code: 'PROJECT_NOT_AUTHORIZED' })
    await writeFile(join(workspaceDir, 'guidelines.md'), Buffer.from([0, 255]))
    await expect(publish(alice.deviceToken, await derive('proj-alpha', 1, 'Invalid attachment')))
      .rejects.toMatchObject({ code: 'CHAT_ATTACHMENT_INVALID' })
    await writeFile(join(workspaceDir, 'guidelines.md'), '# Org Guidelines\nConfidential rule 1.\n')
    const first = await publish(alice.deviceToken, one)
    expect(await publish(alice.deviceToken, one)).toEqual(first)
    const turn = { employeeId: first.employeeId, requestId: randomUUID(), text: 'Reader private question' }
    const send = (token: string, body: typeof turn & { conversationId?: string }) =>
      fx.client.sharedEmployeeRequest(token, 'shared/chat/send', body)
    providerAvailable = false
    await expect(send(reader.deviceToken, turn)).rejects.toMatchObject({ code: 'CHAT_MODEL_FAILED' })
    providerAvailable = true
    const receipt = z.object({ conversationId: z.uuid(), revisionId: z.string() }).parse(await send(reader.deviceToken, turn))
    expect(receipt.revisionId).toBe(first.revisionId)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.system).toContain(EMPLOYEE.instructions)
    expect(JSON.stringify(calls[0]?.messages)).toContain('Confidential rule 1.')
    expect(calls[0]?.tools ?? []).toEqual([])
    const lookup = { employeeId: first.employeeId, conversationId: receipt.conversationId }
    await expect(send(reader.deviceToken, turn)).resolves.toMatchObject({ messages: [
      { role: 'user', text: turn.text }, { role: 'assistant', text: 'Cloud reply' },
    ] })
    expect(calls).toHaveLength(1)
    await expect(fx.client.sharedEmployeeRequest(alice.deviceToken, 'shared/chat/read', lookup)).rejects.toMatchObject({ statusCode: 404 })
    await expect(fx.client.sharedEmployeeRequest(alice.deviceToken, 'shared/chat/list', { employeeId: first.employeeId }))
      .resolves.toEqual({ conversations: [] })
    const second = await publish(reader.deviceToken, await derive('proj-beta', 1, 'Employee two'))
    await send(alice.deviceToken, { employeeId: second.employeeId, requestId: randomUUID(), text: 'Other employee' })
    expect(calls.at(-1)?.system).toContain('Employee two')
    expect(JSON.stringify(calls.at(-1)?.messages)).not.toContain(turn.text)
    expect(first.employeeId).not.toBe(second.employeeId)
    const active = await publish(alice.deviceToken, await derive('proj-alpha', 2, 'Employee one updated'))
    expect(active.employeeId).toBe(first.employeeId)
    await fx.restartTenant()
    await expect(fx.client.sharedEmployeeRequest(reader.deviceToken, 'shared/chat/list', { employeeId: first.employeeId }))
      .resolves.toMatchObject({ conversations: [{ ...lookup, title: turn.text }] })
    await expect(send(reader.deviceToken, { ...lookup, requestId: randomUUID(), text: 'Follow up' }))
      .resolves.toMatchObject({ revisionId: first.revisionId })
    expect(calls.at(-1)?.system).not.toContain('Employee one updated')
    expect(JSON.stringify(calls.at(-1)?.messages)).toContain(turn.text)
    await expect(send(reader.deviceToken, { ...turn, requestId: randomUUID() })).resolves.toMatchObject({ revisionId: active.revisionId })
    expect(calls.at(-1)?.system).toContain('Employee one updated')
    expect(await directory(reader.deviceToken)).toEqual({ directPublishEnabled: true, employees: [active, second] })
    expect(await directory(alice.deviceToken)).toEqual(await directory(reader.deviceToken))
    expect(fx.store.currentActiveRevision().revisionId).toBe('rev-0')
    const member = fx.store.authenticateDeviceToken(reader.deviceToken)
    expect(fx.store.resolveSharedEmployee(member, first.employeeId, first.revisionId).manifest).toEqual(one.manifest)
    expect(() => fx.store.resolveSharedEmployee(member, first.employeeId, second.revisionId)).toThrow()
    await expect(publish(alice.deviceToken, one)).rejects.toMatchObject({ code: 'CAS_CONFLICT' })
    expect(await adminCall(session, 'unpublish', first)).toBe(400)
    const remove = { employeeId: active.employeeId, revisionId: active.revisionId }
    expect(await adminCall(reader.deviceToken, 'unpublish', remove)).not.toBe(200)
    expect(await adminCall(session, 'unpublish', { ...remove, revisionId: first.revisionId })).toBe(409)
    expect(await adminCall(session, 'unpublish', remove)).toBe(200)
    await expect(send(reader.deviceToken, { ...lookup, requestId: randomUUID(), text: 'Unavailable' }))
      .rejects.toMatchObject({ statusCode: 404 })
    await expect(send(alice.deviceToken, { employeeId: second.employeeId, requestId: randomUUID(), text: 'Still online' }))
      .resolves.toMatchObject({ revisionId: second.revisionId })
    expect(await adminCall(session, 'policy', { enabled: false })).toBe(200)
    await fx.restartTenant()
    expect(await directory(reader.deviceToken)).toEqual({ directPublishEnabled: false, employees: [second] })
    expect(() => fx.store.resolveSharedEmployee(member, first.employeeId, first.revisionId)).toThrow()
    expect(fx.store.resolveSharedEmployee(member, second.employeeId).revisionId).toBe(second.revisionId)
  })

  it('covers Stage 2: submit, reject, revise, altered files & widened audience rejection, approve vs reject race, revocation queued ahead of approval/activation, allowed vs denied readers, and rollback attribution', async () => {
    const fx = await createOrgFixture()
    const { completed: alice } = await fx.enrollFirstAdminViaSsh('alice', 'alice@org.internal')
    const aliceSession = alice.adminSession.sessionToken

    // Add second admin Bob so we can revoke Alice while keeping a valid admin register!
    await grantTenantAdmin({
      registerPath: fx.registerPath,
      tenantId: fx.tenantId,
      memberId: 'bob',
      displayName: 'Bob Admin',
      sshPrincipal: 'bob@org.internal',
      authorizedProjects: ['proj-alpha', 'proj-beta'],
      hostActor: 'it-root',
      reason: 'Second admin for race and revocation tests',
      controlSocketPath: fx.controlSocketPath,
    })
    const { completed: bob } = await fx.enrollFirstAdminViaSsh('bob', 'bob@org.internal')
    const bobSession = bob.adminSession.sessionToken

    // Enroll two regular members: Carol (allowed reader with verified Feishu binding) and Eve (denied reader).
    const enrollMember = async (
      memberId: string,
      displayName: string,
      feishuPerson?: { readonly provider: 'feishu'; readonly appId: string; readonly tenantId: string; readonly family: 'open_id'; readonly value: string },
    ) => {
      const inv = await fx.client.createInvitation(aliceSession, {
        intendedMemberId: memberId,
        intendedDisplayName: displayName,
        authorizedProjects: ['proj-alpha'],
        ...(feishuPerson !== undefined ? { intendedFeishuPerson: feishuPerson } : {}),
      })
      const keys = generateDeviceKeyPair()
      const claim = await fx.client.claimInvitation({ inviteCode: inv.inviteCode, publicKeyPem: keys.publicKeyPem })
      await fx.client.confirmMemberEnrollment(aliceSession, {
        enrollmentId: claim.enrollmentId,
        verificationCode: claim.verificationCode,
      })
      return fx.client.completeMemberEnrollment({
        enrollmentId: claim.enrollmentId,
        signatureBase64: signDeviceProof(keys.privateKeyPem, claim.proofChallenge),
      })
    }
    const carol = await enrollMember('carol', 'Carol Author', {
      provider: 'feishu', appId: 'cli_org', tenantId: 'org_1', family: 'open_id', value: 'carol',
    })
    const eve = await enrollMember('eve', 'Eve Outsider')

    // Organization-wide without explicit confirmation MUST fail!
    const ws1 = await makeWorkspace(fx.root, '# Guidelines v1\nInitial draft.\n')
    const derived1 = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE },
      workspaceDir: ws1,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: fx.tenantId,
      projectCode: 'proj-alpha',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: fx.inventory,
      desiredAudience: {
        dmMode: 'verified_grant_only',
        groupReadable: false,
        groupDeliveryPolicy: 'dm_only',
        readers: [{
          provider: 'feishu', appId: 'cli_org', tenantId: 'org_1', family: 'open_id', value: 'carol', label: 'carol',
        }],
      },
    })
    await expect(fx.client.submitPublicationRequest(carol.deviceToken, {
      submissionRequestId: 'sub-orgwide-unconfirmed',
      manifest: derived1.manifest,
      files: derived1.files,
      audienceScope: 'organization_wide',
      organizationWideConfirmed: false,
    })).rejects.toMatchObject({ statusCode: 422, code: 'ORGANIZATION_WIDE_CONFIRMATION_REQUIRED' })

    // 1. Submit v1 -> Reject with reason -> active revision stays rev-0!
    const req1 = await fx.client.submitPublicationRequest(carol.deviceToken, {
      submissionRequestId: 'sub-v1',
      manifest: derived1.manifest,
      files: derived1.files,
      audienceScope: 'narrow',
    })
    expect(req1.request.diffSummary.filesAdded).toEqual(['guidelines.md'])

    const rejected = await fx.client.decidePublicationRequest(aliceSession, {
      requestId: req1.request.requestId,
      decision: 'reject',
      expectedCandidateRevisionId: req1.request.candidateRevisionId,
      expectedManifestDigest: req1.request.manifestDigest,
      expectedAudienceDigest: req1.request.requestedAudienceDigest,
      expectedAudienceScope: 'narrow',
      reason: 'Please clarify escalation boundaries in guidelines.md',
    })
    expect(rejected.alreadyDecided).toBe(false)
    expect(rejected.request.status).toBe('rejected')
    expect(rejected.request.decision?.reason).toContain('clarify escalation boundaries')
    expect(fx.store.currentActiveState().activeRevisionId).toBe('rev-0')

    // 2. Revise -> new request -> test widened audience & altered file tampering!
    const ws2 = await makeWorkspace(fx.root, '# Guidelines v2\nClarified escalation boundaries.\n')
    const derived2 = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE },
      workspaceDir: ws2,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: fx.tenantId,
      projectCode: 'proj-alpha',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: fx.inventory,
      desiredAudience: {
        dmMode: 'verified_grant_only',
        groupReadable: false,
        groupDeliveryPolicy: 'dm_only',
        readers: [{
          provider: 'feishu', appId: 'cli_org', tenantId: 'org_1', family: 'open_id', value: 'carol', label: 'carol',
        }],
      },
    })
    const req2 = await fx.client.submitPublicationRequest(carol.deviceToken, {
      submissionRequestId: 'sub-v2',
      manifest: derived2.manifest,
      files: derived2.files,
      audienceScope: 'narrow',
    })
    // Widened audience binding mismatch rejected!
    await expect(fx.client.decidePublicationRequest(aliceSession, {
      requestId: req2.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: req2.request.candidateRevisionId,
      expectedManifestDigest: req2.request.manifestDigest,
      expectedAudienceDigest: computeAudienceDigest('organization_wide', derived2.manifest.desiredAudience),
      expectedAudienceScope: 'organization_wide',
    })).rejects.toMatchObject({ statusCode: 409, code: 'CANDIDATE_MISMATCH' })

    // Tamper staged file on disk -> approval detects altered file digest!
    const stagedFile = join(req2.revision.snapshotPath!, 'guidelines.md')
    await chmod(stagedFile, 0o600)
    await writeFile(stagedFile, '# TAMPERED CONTENT\n', 'utf8')
    await expect(fx.client.decidePublicationRequest(aliceSession, {
      requestId: req2.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: req2.request.candidateRevisionId,
      expectedManifestDigest: req2.request.manifestDigest,
      expectedAudienceDigest: req2.request.requestedAudienceDigest,
      expectedAudienceScope: 'narrow',
    })).rejects.toMatchObject({ statusCode: 422, code: 'CANDIDATE_FILES_ALTERED' })
    // Restore exact original bytes for the race test!
    await writeFile(stagedFile, derived2.files.get('guidelines.md')!)

    // 3. Race approval (Alice) vs rejection (Bob) concurrently!
    const [resA, resB] = await Promise.all([
      fx.client.decidePublicationRequest(aliceSession, {
        requestId: req2.request.requestId,
        decision: 'approve',
        expectedCandidateRevisionId: req2.request.candidateRevisionId,
        expectedManifestDigest: req2.request.manifestDigest,
        expectedAudienceDigest: req2.request.requestedAudienceDigest,
        expectedAudienceScope: 'narrow',
      }),
      fx.client.decidePublicationRequest(bobSession, {
        requestId: req2.request.requestId,
        decision: 'reject',
        expectedCandidateRevisionId: req2.request.candidateRevisionId,
        expectedManifestDigest: req2.request.manifestDigest,
        expectedAudienceDigest: req2.request.requestedAudienceDigest,
        expectedAudienceScope: 'narrow',
        reason: 'Concurrent reject race',
      }),
    ])
    // Exactly ONE decision won and the losing concurrent call got the exact stored result!
    expect([resA.alreadyDecided, resB.alreadyDecided].sort()).toEqual([false, true])
    expect(resA.request.decision?.outcome).toBe(resB.request.decision?.outcome)
    expect(resA.request.decision?.decidedByMemberId).toBe(resB.request.decision?.decidedByMemberId)

    // Ensure we have an active revision (if Bob won the race with reject, submit req2b and approve cleanly).
    let activeRevId = fx.store.currentActiveState().activeRevisionId
    if (activeRevId === 'rev-0') {
      const req2b = await fx.client.submitPublicationRequest(carol.deviceToken, {
        submissionRequestId: 'sub-v2b',
        manifest: derived2.manifest,
        files: derived2.files,
        audienceScope: 'narrow',
      })
      const approved2b = await fx.client.decidePublicationRequest(aliceSession, {
        requestId: req2b.request.requestId,
        decision: 'approve',
        expectedCandidateRevisionId: req2b.request.candidateRevisionId,
        expectedManifestDigest: req2b.request.manifestDigest,
        expectedAudienceDigest: req2b.request.requestedAudienceDigest,
        expectedAudienceScope: 'narrow',
      })
      expect(approved2b.request.status).toBe('activated')
      activeRevId = approved2b.active!.activeRevisionId
      // Duplicate approval MUST NOT activate twice!
      const dup = await fx.client.decidePublicationRequest(aliceSession, {
        requestId: req2b.request.requestId,
        decision: 'approve',
        expectedCandidateRevisionId: req2b.request.candidateRevisionId,
        expectedManifestDigest: req2b.request.manifestDigest,
        expectedAudienceDigest: req2b.request.requestedAudienceDigest,
        expectedAudienceScope: 'narrow',
      })
      expect(dup.alreadyDecided).toBe(true)
      expect(fx.store.currentActiveState().generation).toBe(approved2b.active!.generation)
    }

    // 4. Allowed vs denied readers (admins ALSO obey narrow audience rules for task data!).
    const allowedCarol = await fx.client.checkRevisionAccess(carol.deviceToken)
    expect(allowedCarol.allowed).toBe(true)
    expect(allowedCarol.revisionId).toBe(activeRevId)
    await expect(fx.client.checkRevisionAccess(eve.deviceToken)).rejects.toMatchObject({
      statusCode: 403,
      code: 'AUDIENCE_DENIED',
    })
    await expect(fx.client.checkRevisionAccess(alice.deviceToken)).rejects.toMatchObject({
      statusCode: 403,
      code: 'AUDIENCE_DENIED',
    })
    // Caller-supplied requesterMemberId assertions MUST be rejected; private task access derives strictly from server-owned task records.
    await expect(fx.client.checkRevisionAccess(eve.deviceToken, { requesterMemberId: 'eve' })).rejects.toMatchObject({
      statusCode: 403,
      code: 'FORGED_OWNERSHIP_REJECTED',
    })
    await fx.store.pinDeliveryForAdmission(
      'private:eve-task-1',
      fx.store.currentActiveState().generation,
      {
        taskId: 'task-eve-owned-1',
        requesterDmChatId: 'oc_dm_eve',
        ownerMemberId: 'eve',
      },
    )
    const requesterSelf = await fx.client.checkRevisionAccess(eve.deviceToken, { taskId: 'task-eve-owned-1' })
    expect(requesterSelf.allowed).toBe(true)
    await expect(fx.client.checkRevisionAccess(alice.deviceToken, { taskId: 'task-eve-owned-1' })).rejects.toMatchObject({
      statusCode: 403,
      code: 'NOT_PRIVATE_TASK_OWNER',
    })

    // 5. Submit v3, approve with Alice, then queue Alice's revocation BEFORE activation commits!
    const ws3 = await makeWorkspace(fx.root, '# Guidelines v3\nNext version.\n')
    const derived3 = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE },
      workspaceDir: ws3,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: fx.tenantId,
      projectCode: 'proj-alpha',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: fx.inventory,
    })
    const req3 = await fx.client.submitPublicationRequest(carol.deviceToken, {
      submissionRequestId: 'sub-v3',
      manifest: derived3.manifest,
      files: derived3.files,
      audienceScope: 'project_members',
    })
    const aliceActor = fx.store.authenticateAdminSessionToken(aliceSession)
    await expect(fx.store.decidePublicationRequest(aliceActor, {
      requestId: req3.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: req3.request.candidateRevisionId,
      expectedManifestDigest: req3.request.manifestDigest,
      expectedAudienceDigest: req3.request.requestedAudienceDigest,
      expectedAudienceScope: 'project_members',
    }, {
      onAfterApproveBeforeActivate: async () => {
        await revokeTenantAdmin({
          registerPath: fx.registerPath,
          tenantId: fx.tenantId,
          memberId: 'alice',
          hostActor: 'it-root',
          reason: 'Revoked ahead of activation',
          controlSocketPath: fx.controlSocketPath,
        })
      },
    })).rejects.toMatchObject({ statusCode: 403 })

    // Online revision MUST remain activeRevId (not v3!), and activation_failed is recorded separately!
    expect(fx.store.currentActiveState().activeRevisionId).toBe(activeRevId)
    const afterFailedAct = await fx.client.getPublicationRequest(bob.deviceToken, req3.request.requestId)
    expect(afterFailedAct.status).toBe('activation_failed')
    expect(afterFailedAct.activation?.outcome).toBe('failed')

    // 6. Bob activates v3 cleanly (or submits & activates v3b), then rolls back to activeRevId with attribution!
    const req3b = await fx.client.submitPublicationRequest(carol.deviceToken, {
      submissionRequestId: 'sub-v3b',
      manifest: derived3.manifest,
      files: derived3.files,
      audienceScope: 'project_members',
    })
    const activated3b = await fx.client.decidePublicationRequest(bobSession, {
      requestId: req3b.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: req3b.request.candidateRevisionId,
      expectedManifestDigest: req3b.request.manifestDigest,
      expectedAudienceDigest: req3b.request.requestedAudienceDigest,
      expectedAudienceScope: 'project_members',
    })
    expect(activated3b.active?.activeRevisionId).toBe(req3b.revision.revisionId)

    const rolled = await fx.client.rollbackRevision(bobSession, {
      rollbackRequestId: 'rb-to-v2',
      targetRevisionId: activeRevId,
      expectedActiveRevisionId: req3b.revision.revisionId,
    })
    expect(rolled.active.activeRevisionId).toBe(activeRevId)
    expect(rolled.revision.rolledBackByMemberId).toBe('bob')
    expect(rolled.revision.rolledBackAt).toBeTruthy()
  })

  it('covers Stage 4: single-record durable inbox, restart delivery recovery, multiple admin DMs, unbound/removed recipients, ambiguous send reconciliation, and separate author decision/activation alerts', async () => {
    const aliceFeishu: VerifiedPerson = {
      provider: 'feishu', appId: 'cli_pilot', tenantId: 'org_pilot', family: 'open_id', value: 'ou_alice_admin',
    }
    const bobFeishu: VerifiedPerson = {
      provider: 'feishu', appId: 'cli_pilot', tenantId: 'org_pilot', family: 'open_id', value: 'ou_bob_admin',
    }
    const carolFeishu: VerifiedPerson = {
      provider: 'feishu', appId: 'cli_pilot', tenantId: 'org_pilot', family: 'open_id', value: 'ou_carol_author',
    }

    const fx = await createOrgFixture({ aliceFeishu })
    await grantTenantAdmin({
      registerPath: fx.registerPath,
      tenantId: fx.tenantId,
      memberId: 'bob',
      displayName: 'Bob Admin',
      sshPrincipal: 'bob@org.internal',
      authorizedProjects: ['proj-alpha', 'proj-beta'],
      feishuPerson: bobFeishu,
      hostActor: 'it-root',
      reason: 'Second admin for multi-admin DM test',
      controlSocketPath: fx.controlSocketPath,
    })
    await grantTenantAdmin({
      registerPath: fx.registerPath,
      tenantId: fx.tenantId,
      memberId: 'dave',
      displayName: 'Dave Unbound Admin',
      sshPrincipal: 'dave@org.internal',
      authorizedProjects: ['proj-alpha'],
      hostActor: 'it-root',
      reason: 'Unbound admin without Feishu DM',
      controlSocketPath: fx.controlSocketPath,
    })

    const { completed: alice } = await fx.enrollFirstAdminViaSsh('alice', 'alice@org.internal')
    const aliceSession = alice.adminSession.sessionToken
    const invCarol = await fx.client.createInvitation(aliceSession, {
      intendedMemberId: 'carol',
      intendedDisplayName: 'Carol Author',
      authorizedProjects: ['proj-alpha'],
      intendedFeishuPerson: carolFeishu,
    })
    const carolKeys = generateDeviceKeyPair()
    const carolClaim = await fx.client.claimInvitation({ inviteCode: invCarol.inviteCode, publicKeyPem: carolKeys.publicKeyPem })
    await fx.client.confirmMemberEnrollment(aliceSession, {
      enrollmentId: carolClaim.enrollmentId,
      verificationCode: carolClaim.verificationCode,
    })
    const carol = await fx.client.completeMemberEnrollment({
      enrollmentId: carolClaim.enrollmentId,
      signatureBase64: signDeviceProof(carolKeys.privateKeyPem, carolClaim.proofChallenge),
    })

    // Ingress-side synthetic Feishu DM sink (tenant runtime has ZERO Feishu secrets!).
    const sentDms: Array<{ chatId: string; text: string; idempotencyKey: string; eventId: string }> = []
    const bindings = new Map<string, { chatId: string; revoked?: boolean }>([
      ['alice', { chatId: 'oc_dm_alice' }],
      ['bob', { chatId: 'oc_dm_bob' }],
      ['carol', { chatId: 'oc_dm_carol' }],
    ])
    let forceUncertainForBob = true
    let reconciledBobMessageId: string | null = null

    fx.ingressRouteStore.setNotificationDeliveryHooks({
      resolveRecipientDmChat: async ({ recipientMemberId }) => {
        const b = bindings.get(recipientMemberId)
        if (!b) return { status: 'unbound', reason: 'No verified private DM binding' }
        if (b.revoked) return { status: 'ineligible', reason: 'DM binding revoked' }
        return { status: 'bound', chatId: b.chatId }
      },
      sendPrivateDm: async ({ chatId, text, providerIdempotencyKey, eventId }) => {
        sentDms.push({ chatId, text, idempotencyKey: providerIdempotencyKey, eventId })
        if (chatId === 'oc_dm_bob' && forceUncertainForBob) {
          forceUncertainForBob = false
          reconciledBobMessageId = `om_reconciled_${sentDms.length}`
          return { status: 'uncertain', error: 'Upstream timeout after transmitting Feishu DM' }
        }
        return { status: 'sent', providerMessageId: `om_msg_${sentDms.length}` }
      },
      reconcileByIdempotencyKey: async ({ providerIdempotencyKey }) => {
        if (reconciledBobMessageId && sentDms.some(m => m.idempotencyKey === providerIdempotencyKey && m.chatId === 'oc_dm_bob')) {
          return { status: 'sent', providerMessageId: reconciledBobMessageId }
        }
        return { status: 'uncertain' }
      },
    })

    // Test admin DM during setup!
    const testDm = await fx.client.sendTestAdminDm(aliceSession)
    expect(testDm.status).toBe('sent')
    expect(testDm.resolvedChatId).toBe('oc_dm_alice')

    // Submit request -> immediately restart tenant BEFORE delivery runs!
    const ws = await makeWorkspace(fx.root, '# Secret File Content Should Never Leak In DM\n')
    const derived = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE },
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: fx.tenantId,
      projectCode: 'proj-alpha',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: fx.inventory,
    })
    const submitted = await fx.client.submitPublicationRequest(carol.deviceToken, {
      submissionRequestId: 'sub-stage4-restart',
      manifest: derived.manifest,
      files: derived.files,
      audienceScope: 'narrow',
    })

    // Restart Linux tenant runtime right after acknowledging requestId!
    await fx.restartTenant()

    // Inbox shows the exact ONE pending record even before any Feishu delivery!
    const inboxAfterRestart = await fx.client.listPublicationRequests(alice.deviceToken)
    expect(inboxAfterRestart.pendingCount).toBe(1)
    expect(inboxAfterRestart.requests).toHaveLength(1)
    expect(inboxAfterRestart.requests[0]?.requestId).toBe(submitted.request.requestId)

    // Worker recovers pending deliveries across all 3 admins:
    // - Alice -> sent (oc_dm_alice)
    // - Bob -> uncertain (NOT blindly replayed!)
    // - Dave -> unbound (uses Desktop inbox)
    const pass1 = await fx.store.processPendingNotifications()
    expect(pass1.sent).toBe(1)
    expect(pass1.uncertain).toBe(1)
    expect(pass1.unbound).toBe(1)

    const aliceDm = sentDms.find(m => m.chatId === 'oc_dm_alice' && m.text.includes(submitted.request.requestId))
    expect(aliceDm).toBeDefined()
    expect(aliceDm!.text).toContain('Carol Author')
    expect(aliceDm!.text).toContain('机构资料专员')
    expect(aliceDm!.text).toContain('云端管理 → 待审批')
    expect(aliceDm!.text).not.toContain('Secret File Content Should Never Leak In DM')
    expect(aliceDm!.text).not.toContain('dsh-admsess')

    // Second pass reconciles Bob's uncertain send by provider idempotency key WITHOUT sending a second DM!
    const bobSendsBefore = sentDms.filter(m => m.chatId === 'oc_dm_bob').length
    const pass2 = await fx.store.processPendingNotifications()
    expect(pass2.sent).toBe(1)
    expect(sentDms.filter(m => m.chatId === 'oc_dm_bob').length).toBe(bobSendsBefore)

    // Approve request -> verify author gets separate decision_approved and activation_succeeded DMs!
    const approved = await fx.client.decidePublicationRequest(aliceSession, {
      requestId: submitted.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: submitted.request.candidateRevisionId,
      expectedManifestDigest: submitted.request.manifestDigest,
      expectedAudienceDigest: submitted.request.requestedAudienceDigest,
      expectedAudienceScope: 'narrow',
    })
    expect(approved.request.status).toBe('activated')
    const pass3 = await fx.store.processPendingNotifications()
    expect(pass3.sent).toBe(2)

    const carolDms = sentDms.filter(m => m.chatId === 'oc_dm_carol')
    expect(carolDms.some(m => m.text.includes('已批准'))).toBe(true)
    expect(carolDms.some(m => m.text.includes('云端激活成功'))).toBe(true)

    // Removed recipient receives NO notification (marked ineligible before dispatch!).
    const invTemp = await fx.client.createInvitation(aliceSession, {
      intendedMemberId: 'frank',
      intendedDisplayName: 'Frank',
      authorizedProjects: ['proj-alpha'],
    })
    const frankKeys = generateDeviceKeyPair()
    const frankClaim = await fx.client.claimInvitation({ inviteCode: invTemp.inviteCode, publicKeyPem: frankKeys.publicKeyPem })
    await fx.client.confirmMemberEnrollment(aliceSession, {
      enrollmentId: frankClaim.enrollmentId,
      verificationCode: frankClaim.verificationCode,
    })
    const frank = await fx.client.completeMemberEnrollment({
      enrollmentId: frankClaim.enrollmentId,
      signatureBase64: signDeviceProof(frankKeys.privateKeyPem, frankClaim.proofChallenge),
    })
    bindings.set('frank', { chatId: 'oc_dm_frank' })
    const frankReq = await fx.client.submitPublicationRequest(frank.deviceToken, {
      submissionRequestId: 'sub-frank',
      manifest: derived.manifest,
      files: derived.files,
      audienceScope: 'narrow',
    })
    // Reject Frank's request, then remove Frank BEFORE notification pass runs -> Frank gets ZERO DM!
    await fx.client.decidePublicationRequest(aliceSession, {
      requestId: frankReq.request.requestId,
      decision: 'reject',
      expectedCandidateRevisionId: frankReq.request.candidateRevisionId,
      expectedManifestDigest: frankReq.request.manifestDigest,
      expectedAudienceDigest: frankReq.request.requestedAudienceDigest,
      expectedAudienceScope: 'narrow',
      reason: 'Not needed',
    })
    await fx.client.removeMemberAsAdmin(aliceSession, 'frank', 'departed')
    await fx.store.processPendingNotifications()
    expect(sentDms.some(m => m.chatId === 'oc_dm_frank')).toBe(false)
    const frankStored = await fx.client.getPublicationRequest(alice.deviceToken, frankReq.request.requestId)
    expect(frankStored.notifications.find(n => n.recipientMemberId === 'frank')?.status).toBe('ineligible')
  })
})

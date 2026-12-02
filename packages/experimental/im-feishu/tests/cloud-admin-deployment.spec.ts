/**
 * Milestone B Linux resident administration, separate TLS 1.3 listener,
 * sole-writer deployment revisions, real Unix-socket IPC ingress coordination,
 * pre/post-acknowledgement crash reconciliation, and guided Feishu group binding.
 */

import { execFileSync } from 'node:child_process'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it } from 'vitest'
import * as runtimePlugin from '../src/runtime-plugin.ts'
import { TenantIpcClient } from '../src/ipc.ts'
import { encodeIngressDeliveryKey } from '../src/delivery-identity.ts'
import {
  createLinuxCapabilityInventory,
  deriveCloudReleaseFromLocalAuthoring,
  type AuthoredEmployeeProfileLike,
} from '../src/cloud-release.ts'
import {
  CloudDeploymentStore,
  cloudDeploymentDomainSpec,
} from '../src/cloud-deployment-store.ts'
import { ResidentAdminTlsServer } from '../src/admin-tls.ts'
import { RemoteResidentAdminClient } from '../src/admin-client.ts'
import {
  IngressDeploymentRouteStore,
  ingressDeploymentRouteDomainSpec,
  IngressRouteIpcClient,
  IngressRouteIpcServer,
} from '../src/ingress-route-state.ts'
import { ParticipantRoomTlsServer } from '../src/participant-room-tls.ts'
import { RemoteParticipantRoomClient } from '../src/participant-room-client.ts'
import { ProjectPublisher } from '../src/project-publication.ts'
import { TeamExecution, teamDomainSpec } from '../src/team-execution.ts'
import { IngressStorage, ingressDomainSpec } from '../src/storage.ts'
import { IngressService } from '../src/ingress.ts'
import { classifyGroupMention } from '../src/group-mention.ts'
import { personKey, type VerifiedPerson } from '../src/person-identity.ts'

const OWNER: VerifiedPerson = {
  provider: 'feishu', appId: 'cli_cloud_1', tenantId: 'org_cloud_1', family: 'open_id', value: 'ou_owner_1',
}
const IMPOSTOR: VerifiedPerson = {
  provider: 'feishu', appId: 'cli_cloud_1', tenantId: 'org_cloud_1', family: 'open_id', value: 'ou_impostor_9',
}
const ROUTE = { provider: 'deepseek-official', model: 'deepseek-chat' }
const SEAT_ROUTES = { archivist: ROUTE, drafter: ROUTE, 'metric-checker': ROUTE, reviewer: ROUTE }
const EMPLOYEE: AuthoredEmployeeProfileLike = {
  id: 'emp-cloud-1',
  name: '云端项目专员',
  responsibility: '处理日常资料整理与核对',
  instructions: '先读 guidelines.md 再输出。',
  revision: 2,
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

async function makeWorkspace(root: string, content = '# Project Guidelines\nRule 1.\n') {
  const ws = join(root, `ws-${randomUUID().slice(0, 8)}`)
  await mkdir(ws, { recursive: true })
  await writeFile(join(ws, 'guidelines.md'), content)
  await writeFile(join(ws, 'notes.md'), 'Supplemental note.\n')
  return ws
}

describe('Milestone B · Linux admin TLS 1.3, staged revisions, IPC crash recovery, and guided Feishu group binding', () => {
  it('enforces TLS pin, protocol negotiation, single-use bootstrap expiry/replay, credential isolation between admin and participant room, tenant/project isolation, rotation, and redacted audit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-admin-tls-'))
    const stateDir = join(root, 'tenant-state')
    const publishRoot = join(root, 'publish')
    const sourceDir = join(root, 'source')
    await mkdir(stateDir, { recursive: true })
    await mkdir(sourceDir, { recursive: true })
    await writeFile(join(sourceDir, 'guidelines.md'), 'Seed guidelines\n')

    const cert = await generateCert(root)
    const ctx = new Context()
    await ctx.plugin(Storage)
    const db = await createSqliteFacility(ctx, join(stateDir, 'tenant.sqlite'), 'sqlite:admin-b1')

    let nowMs = Date.parse('2026-12-01T10:00:00.000Z')
    const inventory = createLinuxCapabilityInventory({
      tenantId: 'tenant-a',
      authorizedProjects: ['proj-a'],
      availableModelRoutes: [ROUTE],
      provisionedModelCredentialRefs: ['cred-deepseek-prod'],
    })
    const bootstrapSecret = 'bootstrap-secret-single-use-123456'
    const store = await CloudDeploymentStore.open({
      domain: await db.facility.open(cloudDeploymentDomainSpec),
      stateDirectory: stateDir,
      publishRoot,
      getInventory: () => inventory,
      bootstrap: {
        secret: bootstrapSecret,
        expiresAt: new Date(nowMs + 60_000).toISOString(),
        authorizedProjects: ['proj-a'],
      },
      initialSeed: { projectCode: 'proj-a', ingressEnabled: false },
      now: () => nowMs,
    })

    // Also mount the separate read-only ParticipantRoomTlsServer to prove strict credential isolation.
    const share = {
      projectCode: 'proj-a', sourcePath: sourceDir, publishRoot, guidelinesFile: 'guidelines.md',
      owners: [OWNER], readers: [], groupReadable: false,
    }
    const seedSnap = await new ProjectPublisher(share).refresh(OWNER, [personKey(OWNER)])
    const teams = new TeamExecution(
      await db.facility.open(teamDomainSpec),
      share,
      {
        workspaceId: 'ws-a', groupChatId: 'oc_group', leadRoute: ROUTE, seatRoutes: SEAT_ROUTES,
        boundDm: { personKey: personKey(OWNER), chatId: 'dm-owner' },
        participantChats: [], audienceMode: 'ingress',
      },
      () => Promise.resolve(undefined),
      () => [personKey(OWNER)],
      () => Promise.resolve(seedSnap),
      60_000,
    )

    const adminServer = new ResidentAdminTlsServer({
      host: '127.0.0.1', port: 0, certPath: cert.certPath, keyPath: cert.keyPath,
      maxEnrollsPerWindow: 6,
    }, store, () => nowMs)
    const roomServer = new ParticipantRoomTlsServer({
      host: '127.0.0.1', port: 0, certPath: cert.certPath, keyPath: cert.keyPath,
    }, teams, () => nowMs)

    const adminAddr = await adminServer.listen()
    const roomAddr = await roomServer.listen()
    const adminUrl = `https://${adminAddr.host}:${adminAddr.port}`
    const roomUrl = `https://${roomAddr.host}:${roomAddr.port}`

    cleanups.push(async () => {
      await adminServer.close()
      await roomServer.close()
      await db.close()
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    })

    // 1. Wrong certificate SHA-256 pin stops before sending the bootstrap secret.
    const wrongPinClient = new RemoteResidentAdminClient({
      endpointUrl: adminUrl, caCertPem: cert.certPem, serverCertSha256: '0'.repeat(64),
    })
    await expect(wrongPinClient.enroll({ bootstrapSecret })).rejects.toMatchObject({ code: 'TLS_PIN_MISMATCH' })

    const adminClient = new RemoteResidentAdminClient({
      endpointUrl: adminUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256,
    })
    const roomClient = new RemoteParticipantRoomClient({
      endpointUrl: roomUrl, caCertPem: cert.certPem, serverCertSha256: cert.sha256,
    })

    // 2. Unsupported protocol stops enrollment without consuming bootstrap secret.
    await expect(adminClient.enroll({
      bootstrapSecret,
      clientProtocolVersions: [99],
    })).rejects.toMatchObject({ code: 'UNSUPPORTED_PROTOCOL' })

    // 3. Wrong bootstrap secret fails; expired bootstrap fails; operator recovery reissues a fresh secret.
    await expect(adminClient.enroll({ bootstrapSecret: 'wrong-secret-000000000' })).rejects.toMatchObject({ code: 'BOOTSTRAP_INVALID' })
    nowMs += 120_000
    await expect(adminClient.enroll({ bootstrapSecret })).rejects.toMatchObject({ code: 'BOOTSTRAP_EXPIRED' })

    const recoverySecret = 'recovery-bootstrap-secret-987654'
    await store.reissueBootstrapSecret(recoverySecret, new Date(nowMs + 120_000).toISOString(), ['proj-a'])
    const enrolled = await adminClient.enroll({ bootstrapSecret: recoverySecret, label: 'Mac Admin' })
    expect(enrolled.protocolVersion).toBe(1)
    expect(enrolled.tenantId).toBe('tenant-a')
    expect(enrolled.adminToken.startsWith(`dsh-adm.${enrolled.tokenId}.`)).toBe(true)

    // 4. Replaying consumed bootstrap secret fails.
    await expect(adminClient.enroll({ bootstrapSecret: recoverySecret })).rejects.toMatchObject({ code: 'BOOTSTRAP_USED' })

    // 5. Credential isolation: participant token is rejected on admin API; admin token cannot read participant room.
    const roomPairing = await roomClient.begin()
    const participantBearer = `${roomPairing.connectionId}.${roomPairing.connectionToken}`
    await expect(adminClient.inspect(participantBearer)).rejects.toMatchObject({
      statusCode: 401, code: 'INVALID_ADMIN_CREDENTIAL',
    })
    const roomReadWithAdmin = await roomClient.read(enrolled.tokenId, enrolled.adminToken)
    expect(roomReadWithAdmin).toEqual({ kind: 'unpaired' })

    // 6. Tenant-crossing and unauthorized project writes are denied.
    const ws = await makeWorkspace(root)
    const foreignTenantRelease = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE },
      tenantId: 'tenant-b',
      projectCode: 'proj-a',
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: createLinuxCapabilityInventory({
        tenantId: 'tenant-b', authorizedProjects: ['proj-a'], availableModelRoutes: [ROUTE], provisionedModelCredentialRefs: ['cred-deepseek-prod'],
      }),
    })
    await expect(adminClient.validateManifest(enrolled.adminToken, foreignTenantRelease.manifest)).rejects.toMatchObject({
      statusCode: 403, code: 'TENANT_MISMATCH',
    })

    const foreignProjectRelease = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE },
      tenantId: 'tenant-a',
      projectCode: 'proj-forbidden',
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: createLinuxCapabilityInventory({
        tenantId: 'tenant-a', authorizedProjects: ['proj-forbidden'], availableModelRoutes: [ROUTE], provisionedModelCredentialRefs: ['cred-deepseek-prod'],
      }),
    })
    await expect(adminClient.validateManifest(enrolled.adminToken, foreignProjectRelease.manifest)).rejects.toMatchObject({
      statusCode: 403, code: 'PROJECT_NOT_AUTHORIZED',
    })

    // 7. Token rotation invalidates old token immediately and audit log contains ZERO secrets.
    const rotated = await adminClient.rotateToken(enrolled.adminToken, 'Rotated Admin')
    await expect(adminClient.inspect(enrolled.adminToken)).rejects.toMatchObject({
      statusCode: 401, code: 'ADMIN_TOKEN_REVOKED',
    })
    const inspected = await adminClient.inspect(rotated.adminToken)
    expect(inspected.active.activeRevisionId).toBe('rev-0')
    const auditJson = JSON.stringify(inspected.auditLog)
    expect(auditJson).not.toContain(bootstrapSecret)
    expect(auditJson).not.toContain(recoverySecret)
    expect(auditJson).not.toContain(enrolled.adminToken)
    expect(auditJson).not.toContain(rotated.adminToken)
  }, 20_000)

  it('exercises staged upload idempotency/conflict, failed upload preservation, CAS promotion, crash before/after ingress ack over Unix IPC, pinned generations, and rollback preserving revocations', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-admin-ipc-'))
    const tenantStateDir = join(root, 'tenant-state')
    const ingressStateDir = join(root, 'ingress-state')
    const publishRoot = join(root, 'publish')
    const routeSocketPath = join(root, 'ingress-route.sock')
    await mkdir(tenantStateDir, { recursive: true })
    await mkdir(ingressStateDir, { recursive: true })

    const cert = await generateCert(root)
    const inventory = createLinuxCapabilityInventory({
      tenantId: 'tenant-a',
      authorizedProjects: ['proj-a'],
      availableModelRoutes: [ROUTE],
      provisionedModelCredentialRefs: ['cred-deepseek-prod'],
    })

    // Ingress process side: durable SQLite route store + authenticated Unix-socket IPC server.
    const ingressCtx = new Context()
    await ingressCtx.plugin(Storage)
    const ingressDb = await createSqliteFacility(ingressCtx, join(ingressStateDir, 'ingress-routes.sqlite'), 'sqlite:ing-routes')
    const ingressRouteStore = new IngressDeploymentRouteStore(await ingressDb.facility.open(ingressDeploymentRouteDomainSpec))
    await ingressRouteStore.ensureTenantSeed({ tenantId: 'tenant-a', revisionId: 'rev-0', ingressEnabled: true })

    let failBeforePrepare = false
    const routeIpcServer = new IngressRouteIpcServer(routeSocketPath, 'tenant-a', ingressRouteStore, {
      onBeforePrepare: () => {
        if (failBeforePrepare) throw new Error('Simulated ingress crash before prepare ack')
      },
    })
    await routeIpcServer.listen()

    // Helper to open/reopen tenant process side against durable tenant-runtime.sqlite.
    const openTenant = async () => {
      const tCtx = new Context()
      await tCtx.plugin(Storage)
      const tDb = await createSqliteFacility(tCtx, join(tenantStateDir, 'tenant.sqlite'), 'sqlite:tenant-b2')
      const routeClient = new IngressRouteIpcClient(routeSocketPath, 'tenant-a')
      const tStore = await CloudDeploymentStore.open({
        domain: await tDb.facility.open(cloudDeploymentDomainSpec),
        stateDirectory: tenantStateDir,
        publishRoot,
        getInventory: () => inventory,
        bootstrap: {
          secret: 'bootstrap-ipc-recovery-123456',
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
          authorizedProjects: ['proj-a'],
        },
        initialSeed: { projectCode: 'proj-a', ingressEnabled: false },
        ingressCoordinator: routeClient,
      })
      const tServer = new ResidentAdminTlsServer({
        host: '127.0.0.1', port: 0, certPath: cert.certPath, keyPath: cert.keyPath,
      }, tStore)
      const addr = await tServer.listen()
      return {
        store: tStore,
        server: tServer,
        client: new RemoteResidentAdminClient({
          endpointUrl: `https://${addr.host}:${addr.port}`,
          caCertPem: cert.certPem,
          serverCertSha256: cert.sha256,
        }),
        async close() {
          await tServer.close()
          await tDb.close()
          await tCtx.fiber.dispose()
        },
      }
    }

    let tenant = await openTenant()
    cleanups.push(async () => {
      await tenant.close()
      await routeIpcServer.close()
      await ingressDb.close()
      await ingressCtx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    })

    const enrolled = await tenant.client.enroll({ bootstrapSecret: 'bootstrap-ipc-recovery-123456' })
    const adminPrincipal = tenant.store.authenticateAdminToken(enrolled.adminToken)

    // Derive v1 and v2 workspaces.
    const ws1 = await makeWorkspace(root, '# Guidelines V1\nRule A.\n')
    const rel1 = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE },
      tenantId: 'tenant-a', projectCode: 'proj-a', workspaceDir: ws1,
      selectedRelativePaths: ['guidelines.md', 'notes.md'], guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE, defaultModelCredentialRef: 'cred-deepseek-prod', inventory,
    })

    // Tampered upload fails staging and leaves rev-0 serving.
    const badFiles = new Map(rel1.files)
    badFiles.set('guidelines.md', Buffer.from('CORRUPT\n', 'utf8'))
    await expect(tenant.client.stageRevision(enrolled.adminToken, {
      uploadRequestId: 'upload-bad-1',
      manifest: rel1.manifest,
      files: badFiles,
    })).rejects.toMatchObject({ statusCode: 422, code: 'MANIFEST_VALIDATION_FAILED' })
    expect(tenant.store.currentActiveState().activeRevisionId).toBe('rev-0')

    // Valid stage with persistent uploadRequestId, idempotent replay, and conflict check.
    const staged1 = await tenant.client.stageRevision(enrolled.adminToken, {
      uploadRequestId: 'upload-rev-1',
      manifest: rel1.manifest,
      files: rel1.files,
    })
    expect(staged1.revision.revisionId).toBe('rev-1')
    expect(staged1.revision.ingressEnabled).toBe(false)
    expect(staged1.idempotentReplay).toBe(false)

    const replayStage = await tenant.client.stageRevision(enrolled.adminToken, {
      uploadRequestId: 'upload-rev-1',
      manifest: rel1.manifest,
      files: rel1.files,
    })
    expect(replayStage.idempotentReplay).toBe(true)
    expect(replayStage.revision.revisionId).toBe('rev-1')

    const ws2 = await makeWorkspace(root, '# Guidelines V2\nRule B.\n')
    const rel2 = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE },
      tenantId: 'tenant-a', projectCode: 'proj-a', workspaceDir: ws2,
      selectedRelativePaths: ['guidelines.md'], guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE, defaultModelCredentialRef: 'cred-deepseek-prod', inventory,
    })
    await expect(tenant.client.stageRevision(enrolled.adminToken, {
      uploadRequestId: 'upload-rev-1',
      manifest: rel2.manifest,
      files: rel2.files,
    })).rejects.toMatchObject({ statusCode: 409, code: 'UPLOAD_REQUEST_CONFLICT' })

    // Crash BEFORE ingress acknowledges prepare -> rev-0 remains active on BOTH tenant and ingress.
    failBeforePrepare = true
    await expect(tenant.client.activateRevision(enrolled.adminToken, {
      activationRequestId: 'act-pre-ack-fail',
      revisionId: 'rev-1',
      expectedActiveRevisionId: 'rev-0',
      enableIngress: false,
    })).rejects.toMatchObject({ statusCode: 503, code: 'INGRESS_PREPARE_FAILED' })
    expect(tenant.store.currentActiveState().activeRevisionId).toBe('rev-0')
    expect(ingressRouteStore.getTenantState('tenant-a')?.activeRevisionId).toBe('rev-0')
    failBeforePrepare = false

    // Track an in-flight delivery under generation 0 before promoting rev-1.
    const inFlightPinIngress = await ingressRouteStore.trackInFlightDelivery('tenant-a', 'del-gen0-inflight')
    expect(inFlightPinIngress.generation).toBe(0)
    const inFlightPinTenant = await tenant.store.pinDeliveryForAdmission('del-gen0-inflight', inFlightPinIngress.generation)
    expect(inFlightPinTenant.revisionId).toBe('rev-0')

    // Crash AFTER ingress acknowledges durable prepare and BEFORE tenant commits CAS promotion.
    const crashReqId = 'act-post-ack-crash'
    await expect(tenant.store.activateRevision(adminPrincipal, {
      activationRequestId: crashReqId,
      revisionId: 'rev-1',
      expectedActiveRevisionId: 'rev-0',
      enableIngress: false,
    }, {
      onAfterPrepareBeforeCommit: () => {
        throw new Error('SIMULATED_TENANT_CRASH_AFTER_INGRESS_ACK')
      },
    })).rejects.toThrow('SIMULATED_TENANT_CRASH_AFTER_INGRESS_ACK')

    // While crashed before CAS commit, ingress durably recorded prepare while continuing to serve rev-0!
    expect(await ingressRouteStore.inspectRequest(crashReqId)).toEqual({ prepared: true, committed: false, generation: 1 })
    expect(ingressRouteStore.getTenantState('tenant-a')?.activeRevisionId).toBe('rev-0')

    // Reopen tenant from SQLite (simulating process restart) and reconcile lost acknowledgement by request ID.
    await tenant.close()
    tenant = await openTenant()
    const reconciled = await tenant.store.reconcilePendingActivation()
    expect(reconciled.status).toBe('promoted_prepared')
    expect(reconciled.active.activeRevisionId).toBe('rev-1')
    expect(reconciled.active.generation).toBe(1)

    // Retrying the same activationRequestId returns active rev-1 idempotently!
    const retryAfterReconcile = await tenant.client.activateRevision(enrolled.adminToken, {
      activationRequestId: crashReqId,
      revisionId: 'rev-1',
      expectedActiveRevisionId: 'rev-0',
      enableIngress: false,
    })
    expect(retryAfterReconcile.idempotentReplay).toBe(true)
    expect(retryAfterReconcile.active.activeRevisionId).toBe('rev-1')

    // Ingress retained previous generation 0 for the in-flight delivery, while a new delivery pins rev-1 at generation 1!
    expect(ingressRouteStore.getTenantState('tenant-a')?.activeGeneration).toBe(1)
    expect(ingressRouteStore.getTenantState('tenant-a')?.previousGeneration).toBe(0)
    const newDeliveryIngress = await ingressRouteStore.trackInFlightDelivery('tenant-a', 'del-gen1-new')
    expect(newDeliveryIngress.generation).toBe(1)
    expect(newDeliveryIngress.revisionId).toBe('rev-1')
    const newDeliveryTenant = await tenant.store.pinDeliveryForAdmission('del-gen1-new', newDeliveryIngress.generation)
    expect(newDeliveryTenant.revisionId).toBe('rev-1')
    expect(newDeliveryTenant.snapshotVersion).toBe('v1')
    // Earlier delivery still resolves to its pinned rev-0!
    expect(tenant.store.getPinnedDelivery('del-gen0-inflight')?.revisionId).toBe('rev-0')

    // Settling the gen-0 in-flight delivery retires the previous generation mapping cleanly.
    await ingressRouteStore.settleInFlightDelivery('tenant-a', 'del-gen0-inflight')
    expect(ingressRouteStore.getTenantState('tenant-a')?.previousGeneration).toBeNull()

    // Concurrent/stale CAS edit is rejected with 409 CAS_CONFLICT.
    const staged2 = await tenant.client.stageRevision(enrolled.adminToken, {
      uploadRequestId: 'upload-rev-2',
      manifest: rel2.manifest,
      files: rel2.files,
    })
    await expect(tenant.client.activateRevision(enrolled.adminToken, {
      activationRequestId: 'act-stale-cas',
      revisionId: staged2.revision.revisionId,
      expectedActiveRevisionId: 'rev-0',
    })).rejects.toMatchObject({ statusCode: 409, code: 'CAS_CONFLICT' })

    // Revoke a separate admin token, then roll back rev-1 -> rev-0: rollback MUST NOT undo token revocation!
    const secondarySecret = 'secondary-bootstrap-secret-777777'
    await tenant.store.reissueBootstrapSecret(secondarySecret, new Date(Date.now() + 60_000).toISOString(), ['proj-a'])
    const secondaryAdmin = await tenant.client.enroll({ bootstrapSecret: secondarySecret, label: 'Temp Admin' })
    await tenant.store.revokeAdminToken(secondaryAdmin.tokenId, 'compromised_device')

    const rolledBack = await tenant.client.rollbackRevision(enrolled.adminToken, {
      rollbackRequestId: 'rb-to-rev0',
      targetRevisionId: 'rev-0',
      expectedActiveRevisionId: 'rev-1',
    })
    expect(rolledBack.active.activeRevisionId).toBe('rev-0')
    expect(rolledBack.active.generation).toBe(2)
    await expect(tenant.client.inspect(secondaryAdmin.adminToken)).rejects.toMatchObject({
      statusCode: 401, code: 'ADMIN_TOKEN_REVOKED',
    })
  }, 20_000)

  it('runs guided Feishu group binding through pairing-only ingress and rejects wrong chat type, non-mention, wrong sender, replay, expiry, concurrent double consume, cancel, and revoked authority', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-group-bind-'))
    const stateDir = join(root, 'state')
    const publishRoot = join(root, 'publish')
    await mkdir(stateDir, { recursive: true })
    const cert = await generateCert(root)
    const ctx = new Context()
    await ctx.plugin(Storage)
    const db = await createSqliteFacility(ctx, join(stateDir, 'tenant.sqlite'), 'sqlite:group-bind')

    let nowMs = Date.parse('2026-12-01T12:00:00.000Z')
    let ownerGrantActive = true
    const inventory = createLinuxCapabilityInventory({
      tenantId: 'tenant-a',
      authorizedProjects: ['proj-a'],
      availableModelRoutes: [ROUTE],
      provisionedModelCredentialRefs: ['cred-deepseek-prod'],
    })
    const store = await CloudDeploymentStore.open({
      domain: await db.facility.open(cloudDeploymentDomainSpec),
      stateDirectory: stateDir,
      publishRoot,
      getInventory: () => inventory,
      bootstrap: {
        secret: 'bootstrap-group-bind-123456',
        expiresAt: new Date(nowMs + 300_000).toISOString(),
        authorizedProjects: ['proj-a'],
      },
      initialSeed: { projectCode: 'proj-a', ingressEnabled: false },
      verifyActiveGrants: (_projectCode, actor) => Promise.resolve(
        ownerGrantActive && (!actor || personKey(actor) === personKey(OWNER))
          ? { ok: true }
          : { ok: false, reason: 'Owner grant revoked' },
      ),
      now: () => nowMs,
    })

    const server = new ResidentAdminTlsServer({
      host: '127.0.0.1', port: 0, certPath: cert.certPath, keyPath: cert.keyPath,
    }, store, () => nowMs)
    const addr = await server.listen()
    const client = new RemoteResidentAdminClient({
      endpointUrl: `https://${addr.host}:${addr.port}`, caCertPem: cert.certPem, serverCertSha256: cert.sha256,
    })

    // Pairing-only IngressService with ZERO operator bindings and ZERO group routes!
    const ingressStorage = new IngressStorage(await db.facility.open(ingressDomainSpec))
    const ingress = new IngressService(
      {
        maxStoredDeliveries: 100, maxPendingAdmissions: 16, maxPromptBytes: 8192, maxReplyBytes: 8192,
        maxEventAgeMs: 600_000, maxFutureSkewMs: 60_000, maxOutboxAttempts: 3,
      },
      ingressStorage,
      { getClient: () => Promise.reject(new Error('Pairing-only mode must not submit deliveries')) },
      { sendReply: () => Promise.reject(new Error('Pairing-only mode must not send replies')) },
    )
    const BOT_OPEN_ID = 'ou_bot_cloud_1'
    ingress.attachGroupBindingChallengeIntake({
      handleGroupBindingChallenge: async (event) => {
        const botMentioned = classifyGroupMention(event.mentions ?? [], BOT_OPEN_ID) === 'bound-bot'
        const sender: VerifiedPerson = {
          provider: 'feishu',
          appId: event.appId,
          tenantId: event.tenantId,
          family: event.senderFamily ?? 'open_id',
          value: event.senderId,
        }
        const matched = await store.consumeGroupBindingChallenge({
          appId: event.appId,
          tenantId: event.tenantId,
          chatId: event.chatId,
          chatType: event.chatType,
          sender,
          botMentioned,
          text: event.text,
          eventId: event.eventId,
        })
        if (!matched.matched) return { handled: false }
        return { handled: true, requestId: `group-bind:${matched.challenge.challengeId}`, duplicate: false }
      },
    })

    cleanups.push(async () => {
      await ingress.close()
      await server.close()
      await db.close()
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    })

    const enrolled = await client.enroll({ bootstrapSecret: 'bootstrap-group-bind-123456' })
    const started = await client.beginGroupBinding(enrolled.adminToken, {
      appId: OWNER.appId,
      projectCode: 'proj-a',
      targetRevisionId: 'rev-0',
      authorizedSender: OWNER,
      ttlMs: 60_000,
    })
    expect(started.code).toMatch(/^OCTOPUS-GRP-/)

    const msgBase = {
      provider: 'feishu' as const,
      appId: OWNER.appId,
      tenantId: OWNER.tenantId,
      chatId: 'oc_target_group_1',
      senderId: OWNER.value,
      senderFamily: 'open_id' as const,
      createTime: Date.now(),
    }

    // Wrong chat type (p2p DM) is rejected -> no capture.
    await expect(ingress.handleIncomingMessage({
      ...msgBase, chatType: 'p2p', eventId: 'evt-dm', text: started.code,
    })).rejects.toThrow()

    // Group message without bound-bot @mention (and @all broadcast) is rejected -> no capture.
    await expect(ingress.handleIncomingMessage({
      ...msgBase, chatType: 'group', eventId: 'evt-nomention', text: started.code, mentions: [],
    })).rejects.toThrow()
    await expect(ingress.handleIncomingMessage({
      ...msgBase, chatType: 'group', eventId: 'evt-all', text: `@all ${started.code}`,
      mentions: [{ key: '@_all', name: '所有人' }, { key: '@_bot', openId: BOT_OPEN_ID }],
    })).rejects.toThrow()

    // Wrong sender (impostor) is rejected -> no capture.
    await expect(ingress.handleIncomingMessage({
      ...msgBase, chatType: 'group', senderId: IMPOSTOR.value, eventId: 'evt-impostor',
      text: `@_bot ${started.code}`, mentions: [{ key: '@_bot', openId: BOT_OPEN_ID }],
    })).rejects.toThrow()

    // Status is still pending; zero deliveries were queued!
    expect((await client.getGroupBindingStatus(enrolled.adminToken, started.challenge.challengeId)).status).toBe('pending')
    expect(ingressStorage.listDeliveries()).toHaveLength(0)

    // Concurrent consumption: fire two identical valid events simultaneously; at most ONE wins!
    const [winOrLoseA, winOrLoseB] = await Promise.allSettled([
      ingress.handleIncomingMessage({
        ...msgBase, chatType: 'group', eventId: 'evt-valid-1',
        text: `@_bot ${started.code}`, mentions: [{ key: '@_bot', openId: BOT_OPEN_ID }],
      }),
      ingress.handleIncomingMessage({
        ...msgBase, chatType: 'group', eventId: 'evt-valid-2',
        text: `@_bot ${started.code}`, mentions: [{ key: '@_bot', openId: BOT_OPEN_ID }],
      }),
    ])
    const successes = [winOrLoseA, winOrLoseB].filter(r => r.status === 'fulfilled')
    const failures = [winOrLoseA, winOrLoseB].filter(r => r.status === 'rejected')
    expect(successes).toHaveLength(1)
    expect(failures).toHaveLength(1)

    const captured = await client.getGroupBindingStatus(enrolled.adminToken, started.challenge.challengeId)
    expect(captured.status).toBe('captured')
    expect(captured.capturedChatId).toBe('oc_target_group_1')

    // Confirming approved_snapshot_to_group without approvers is rejected.
    await expect(client.confirmGroupBinding(enrolled.adminToken, {
      challengeId: started.challenge.challengeId,
      botOpenId: BOT_OPEN_ID,
      recipientPolicy: 'approved_snapshot_to_group',
      groupReadable: true,
      approvers: [],
    })).rejects.toMatchObject({ statusCode: 422, code: 'APPROVER_REQUIRED' })

    // Confirming with valid approver commits the route and updates inspection state.
    const confirmed = await client.confirmGroupBinding(enrolled.adminToken, {
      challengeId: started.challenge.challengeId,
      botOpenId: BOT_OPEN_ID,
      recipientPolicy: 'approved_snapshot_to_group',
      groupReadable: true,
      approvers: [{ ...OWNER, label: 'Owner' }],
    })
    expect(confirmed.route.chatId).toBe('oc_target_group_1')
    expect(confirmed.route.enabled).toBe(true)
    expect(confirmed.challenge.status).toBe('confirmed')

    // Cancel and expiry yield no routes.
    const cancelledStart = await client.beginGroupBinding(enrolled.adminToken, {
      appId: OWNER.appId, projectCode: 'proj-a', targetRevisionId: 'rev-0', authorizedSender: OWNER, ttlMs: 30_000,
    })
    const cancelled = await client.cancelGroupBinding(enrolled.adminToken, cancelledStart.challenge.challengeId)
    expect(cancelled.status).toBe('cancelled')

    const expiringStart = await client.beginGroupBinding(enrolled.adminToken, {
      appId: OWNER.appId, projectCode: 'proj-a', targetRevisionId: 'rev-0', authorizedSender: OWNER, ttlMs: 5_000,
    })
    nowMs += 10_000
    expect((await client.getGroupBindingStatus(enrolled.adminToken, expiringStart.challenge.challengeId)).status).toBe('expired')

    // Revoked owner authority blocks capture and confirmation.
    const revokedStart = await client.beginGroupBinding(enrolled.adminToken, {
      appId: OWNER.appId, projectCode: 'proj-a', targetRevisionId: 'rev-0', authorizedSender: OWNER, ttlMs: 60_000,
    })
    ownerGrantActive = false
    await expect(ingress.handleIncomingMessage({
      ...msgBase, chatType: 'group', eventId: 'evt-revoked',
      text: `@_bot ${revokedStart.code}`, mentions: [{ key: '@_bot', openId: BOT_OPEN_ID }],
    })).rejects.toThrow()
    expect((await client.getGroupBindingStatus(enrolled.adminToken, revokedStart.challenge.challengeId)).status).toBe('pending')

    // Only the one confirmed route exists; cancelled, expired, and revoked attempts yielded zero routes.
    const inspected = await client.inspect(enrolled.adminToken)
    expect(inspected.routes).toHaveLength(1)
    expect(inspected.routes[0]?.chatId).toBe('oc_target_group_1')
  }, 20_000)

  it('mounts adminTls inside the real im-runtime Cordis plugin, seeds rev-0, pins admitted IPC deliveries to their revision, and drains cleanly', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-runtime-admin-')))
    const stateDir = join(root, 'runtime-state')
    const sessionsDir = join(root, 'sessions')
    const cwdDir = join(root, 'workspace')
    const socketPath = join(root, 'tenant.sock')
    await mkdir(stateDir, { recursive: true, mode: 0o700 })
    await chmod(stateDir, 0o700)
    await mkdir(sessionsDir, { recursive: true })
    await mkdir(cwdDir, { recursive: true, mode: 0o700 })
    await chmod(cwdDir, 0o700)
    const cert = await generateCert(root)

    class ImmediateAdapter extends LlmAdapter {
      async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'Pinned run reply' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Pinned run reply' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx)
    ctx.llm.registerAdapter(['deepseek-official'], new ImmediateAdapter())
    await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(Storage)
    await ctx.plugin(runtimePlugin, {
      tenantId: 'tenant-real-1',
      operatorIds: ['op-1'],
      stateDirectory: stateDir,
      cwd: cwdDir,
      socketPath,
      resident: true,
      modelSelection: ROUTE,
      adminTls: {
        host: '127.0.0.1',
        port: 0,
        certPath: cert.certPath,
        keyPath: cert.keyPath,
        bootstrapSecret: 'runtime-plugin-bootstrap-123456',
        bootstrapExpiresAt: new Date(Date.now() + 300_000).toISOString(),
        authorizedProjects: ['proj-real'],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-deepseek-prod'],
      },
    })

    const ipcClient = new TenantIpcClient({
      socketPath,
      ingressId: 'test-ingress',
      targetTenantId: 'tenant-real-1',
      workspaceId: cwdDir,
    })

    cleanups.push(async () => {
      await ipcClient.close().catch(() => undefined)
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    })

    const addr = ctx.get('imAdminTlsAddress')
    expect(addr).toBeDefined()
    const adminClient = new RemoteResidentAdminClient({
      endpointUrl: `https://${addr!.host}:${addr!.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })

    // Enroll and inspect seeded rev-0 through real im-runtime plugin.
    const enrolled = await adminClient.enroll({ bootstrapSecret: 'runtime-plugin-bootstrap-123456' })
    expect(enrolled.tenantId).toBe('tenant-real-1')
    const initial = await adminClient.inspect(enrolled.adminToken)
    expect(initial.active.activeRevisionId).toBe('rev-0')

    // Submit a real IPC delivery under generation 0 -> pinned to rev-0.
    await ipcClient.connect()
    const deliveryKey0 = encodeIngressDeliveryKey({
      provider: 'feishu', appId: 'cli_r', tenantId: 'org_r', chatId: 'dm_r', senderId: 'ou_r', eventId: 'evt-pin-0',
    })
    await ipcClient.submitDelivery({
      deliveryKey: deliveryKey0,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: 'first run',
      sessionId: null,
      deploymentGeneration: 0,
    })
    const pin0 = ctx.get('imCloudDeployment')?.getPinnedDelivery(deliveryKey0)
    expect(pin0?.revisionId).toBe('rev-0')
    expect(pin0?.generation).toBe(0)

    // Stage and activate rev-1 through the real im-runtime admin TLS listener.
    const ws = await makeWorkspace(root, '# Real Runtime Guidelines\n')
    const rel1 = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE },
      tenantId: 'tenant-real-1',
      projectCode: 'proj-real',
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: enrolled.capabilities,
    })
    const staged = await adminClient.stageRevision(enrolled.adminToken, {
      uploadRequestId: 'rt-stage-1',
      manifest: rel1.manifest,
      files: rel1.files,
    })
    await adminClient.activateRevision(enrolled.adminToken, {
      activationRequestId: 'rt-act-1',
      revisionId: staged.revision.revisionId,
      expectedActiveRevisionId: 'rev-0',
      enableIngress: false,
    })

    // Wait for first run to settle before submitting next delivery under generation 1.
    for (let i = 0; i < 40; i++) {
      const status = await ipcClient.getDelivery(deliveryKey0)
      if (status.reconciliation.state === 'completed') break
      await new Promise(resolve => setTimeout(resolve, 25))
    }

    const deliveryKey1 = encodeIngressDeliveryKey({
      provider: 'feishu', appId: 'cli_r', tenantId: 'org_r', chatId: 'dm_r', senderId: 'ou_r', eventId: 'evt-pin-1',
    })
    await ipcClient.submitDelivery({
      deliveryKey: deliveryKey1,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: 'second run',
      sessionId: null,
      deploymentGeneration: 1,
    })
    const pin1 = ctx.get('imCloudDeployment')?.getPinnedDelivery(deliveryKey1)
    expect(pin1?.revisionId).toBe('rev-1')
    expect(pin1?.generation).toBe(1)
    expect(pin1?.snapshotVersion).toBe('v1')
    // Earlier delivery kept its original rev-0 pin!
    expect(ctx.get('imCloudDeployment')?.getPinnedDelivery(deliveryKey0)?.revisionId).toBe('rev-0')
  }, 20_000)
})

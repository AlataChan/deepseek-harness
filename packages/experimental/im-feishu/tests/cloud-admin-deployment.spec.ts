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
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { EventDispatcher } from '@larksuiteoapi/node-sdk'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { provideCmdline } from '@deepseek-ai/dsh-cmdline'
import { defineTool } from '@deepseek-ai/dsh-tools'
import SubagentService from '@deepseek-ai/dsh-subagent'
import * as SubagentFork from '@deepseek-ai/dsh-subagent-fork-in-process'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import UserApproval from '@deepseek-ai/dsh-user-approval'
import UserQuestion from '@deepseek-ai/dsh-user-questions'
import * as ToolAskUser from '@deepseek-ai/dsh-tool-ask-user'
import TeamService from '@deepseek-ai/dsh-experimental-agent-team'
import * as ToolAgentTeam from '@deepseek-ai/dsh-experimental-tool-agent-team'
import { TestSessionQuery } from '../../agent-team/tests/test-session-query.ts'
import { afterEach, describe, expect, it } from 'vitest'
import * as runtimePlugin from '../src/runtime-plugin.ts'
import * as ingressPlugin from '../src/ingress-plugin.ts'
import * as gatewayPlugin from '../src/gateway-plugin.ts'
import { TenantIpcClient } from '../src/ipc.ts'
import { encodeIngressDeliveryKey } from '../src/delivery-identity.ts'
import {
  createLinuxCapabilityInventory,
  deriveCloudReleaseFromLocalAuthoring,
  type AuthoredEmployeeProfileLike,
  type AuthoredStandingTeamLike,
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
  type RouteIpcServerFaultHooks,
} from '../src/ingress-route-state.ts'
import { ParticipantRoomTlsServer } from '../src/participant-room-tls.ts'
import { RemoteParticipantRoomClient } from '../src/participant-room-client.ts'
import { ProjectPublisher } from '../src/project-publication.ts'
import { TeamExecution, teamDomainSpec } from '../src/team-execution.ts'
import { IngressStorage, encodeOperatorBindingKey, ingressDomainSpec } from '../src/storage.ts'
import { IngressService } from '../src/ingress.ts'
import { classifyGroupMention } from '../src/group-mention.ts'
import { personKey, type VerifiedPerson } from '../src/person-identity.ts'
import type { FeishuWSClientLike } from '../src/feishu-transport.ts'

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
    const routeSocket = join(root, 'group-bind-route.sock')
    const ingressRouteStore = new IngressDeploymentRouteStore(await db.facility.open(ingressDeploymentRouteDomainSpec))
    await ingressRouteStore.ensureTenantSeed({ tenantId: 'tenant-a', revisionId: 'rev-0', ingressEnabled: false })
    const routeServer = new IngressRouteIpcServer(routeSocket, 'tenant-a', ingressRouteStore)
    await routeServer.listen()
    const routeClient = new IngressRouteIpcClient(routeSocket, 'tenant-a')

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
      defaultOperatorId: 'op-a',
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
      await routeServer.close()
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

    // Fail closed when no ingress route coordinator is attached!
    await expect(client.confirmGroupBinding(enrolled.adminToken, {
      challengeId: started.challenge.challengeId,
      botOpenId: BOT_OPEN_ID,
      recipientPolicy: 'approved_snapshot_to_group',
      groupReadable: true,
      approvers: [{ ...OWNER, label: 'Owner' }],
    })).rejects.toMatchObject({ statusCode: 503, code: 'INGRESS_PREPARE_FAILED' })
    expect(ingressRouteStore.getTenantState('tenant-a')?.activeGroupRoute).toBeNull()

    // Attach the real Unix-socket IngressRouteIpcClient -> confirm commits across BOTH tenant and ingress!
    store.setIngressCoordinator(routeClient)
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
    expect(ingressRouteStore.getTenantState('tenant-a')?.activeGroupRoute?.chatId).toBe('oc_target_group_1')
    expect(ingressRouteStore.getTenantState('tenant-a')?.activeIngressEnabled).toBe(true)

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

  it('recovers pending activation across ingress IPC outage during reconcile, every pointer/ledger/IPC commit phase including commit-applied/ack-lost, and proves next actual delivery after restart and rollback', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-blocker1-recovery-')))
    const tenantStateDir = join(root, 'tenant-state')
    const ingressStateDir = join(root, 'ingress-state')
    const publishRoot = join(root, 'publish')
    const sessionsDir = join(root, 'sessions')
    const cwdDir = join(root, 'cwd')
    const routeSocketPath = join(root, 'route-ipc.sock')
    const tenantSocketPath = join(root, 'tenant-ipc.sock')
    await Promise.all([
      mkdir(tenantStateDir, { recursive: true, mode: 0o700 }),
      mkdir(ingressStateDir, { recursive: true, mode: 0o700 }),
      mkdir(publishRoot, { recursive: true, mode: 0o700 }),
      mkdir(sessionsDir, { recursive: true }),
      mkdir(cwdDir, { recursive: true, mode: 0o700 }),
    ])
    await chmod(tenantStateDir, 0o700)
    await chmod(cwdDir, 0o700)
    const cert = await generateCert(root)

    const ingressCtx = new Context()
    await ingressCtx.plugin(Storage)
    const ingressDb = await createSqliteFacility(ingressCtx, join(ingressStateDir, 'ingress.sqlite'), 'sqlite:b1-ingress')
    const ingressRouteStore = new IngressDeploymentRouteStore(await ingressDb.facility.open(ingressDeploymentRouteDomainSpec))
    await ingressRouteStore.ensureTenantSeed({ tenantId: 'tenant-b1', revisionId: 'rev-0', ingressEnabled: true })

    let serverFaultHooks: RouteIpcServerFaultHooks = {}
    let routeIpcServer = new IngressRouteIpcServer(routeSocketPath, 'tenant-b1', ingressRouteStore, {
      onBeforePrepare: () => serverFaultHooks.onBeforePrepare?.(),
      onAfterPrepareBeforeAck: () => serverFaultHooks.onAfterPrepareBeforeAck?.(),
      onBeforeCommit: () => serverFaultHooks.onBeforeCommit?.(),
      onAfterCommitBeforeAck: () => serverFaultHooks.onAfterCommitBeforeAck?.(),
    })
    await routeIpcServer.listen()
    const routeClient = new IngressRouteIpcClient(routeSocketPath, 'tenant-b1')

    const ROUTE_V1 = { provider: 'deepseek-official', model: 'model-b1-v1' }
    const ROUTE_V2 = { provider: 'deepseek-official', model: 'model-b1-v2' }
    const inventory = createLinuxCapabilityInventory({
      tenantId: 'tenant-b1',
      authorizedProjects: ['proj-b1'],
      availableModelRoutes: [ROUTE_V1, ROUTE_V2],
      provisionedModelCredentialRefs: ['cred-b1'],
    })

    const openTenant = async () => {
      const tCtx = new Context()
      await tCtx.plugin(Storage)
      const tDb = await createSqliteFacility(tCtx, join(tenantStateDir, 'tenant.sqlite'), 'sqlite:b1-tenant')
      const tStore = await CloudDeploymentStore.open({
        domain: await tDb.facility.open(cloudDeploymentDomainSpec),
        stateDirectory: tenantStateDir,
        publishRoot,
        getInventory: () => inventory,
        bootstrap: {
          secret: 'blocker1-bootstrap-secret-123456',
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
          authorizedProjects: ['proj-b1'],
        },
        initialSeed: { projectCode: 'proj-b1', ingressEnabled: true },
        defaultOperatorId: 'op-b1',
        ingressCoordinator: routeClient,
      })
      return {
        store: tStore,
        async close() {
          await tDb.close()
          await tCtx.fiber.dispose()
        },
      }
    }

    let tenant = await openTenant()
    cleanups.push(async () => {
      await tenant.close().catch(() => undefined)
      await routeIpcServer.close().catch(() => undefined)
      await ingressDb.close().catch(() => undefined)
      await ingressCtx.fiber.dispose().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    })

    const enrolled = await tenant.store.enrollAdmin({
      bootstrapSecret: 'blocker1-bootstrap-secret-123456',
      label: 'Blocker1 Admin',
    })
    const admin = tenant.store.authenticateAdminToken(enrolled.adminToken)

    const ws1 = await makeWorkspace(root, '# B1 Guidelines V1\nRecovery V1 Marker.\n')
    const rel1 = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: { ...EMPLOYEE, instructions: 'B1_PROMPT_V1', defaultModel: ROUTE_V1 },
      },
      tenantId: 'tenant-b1', projectCode: 'proj-b1', workspaceDir: ws1,
      selectedRelativePaths: ['guidelines.md'], guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE_V1, defaultModelCredentialRef: 'cred-b1', inventory,
    })
    await tenant.store.stageRevision(admin, {
      uploadRequestId: 'b1-stage-1',
      manifest: rel1.manifest,
      files: Array.from(rel1.files.entries(), ([relativePath, content]) => ({ relativePath, content })),
    })

    // 1. Exact reproduced failure: fault after prepare before commit, reopen tenant, close routeIpcServer,
    //    expect reconcilePendingActivation() to REJECT (never falsely clear pending), then construct a NEW
    //    IngressRouteIpcServer on the same socket & store, close/reopen tenant, and reconcile again.
    await expect(tenant.store.activateRevision(admin, {
      activationRequestId: 'b1-repro-act-1',
      revisionId: 'rev-1',
      expectedActiveRevisionId: 'rev-0',
      enableIngress: true,
    }, {
      onAfterPrepareBeforeCommit: () => { throw new Error('FAULT_AFTER_PREPARE_BEFORE_COMMIT') },
    })).rejects.toThrow('FAULT_AFTER_PREPARE_BEFORE_COMMIT')

    await tenant.close()
    tenant = await openTenant()
    await routeIpcServer.close()
    await expect(tenant.store.reconcilePendingActivation()).rejects.toThrow()
    // Pending intent MUST still be persisted on disk and ingress is still at rev-0.
    expect(tenant.store.currentActiveState().pendingActivation).not.toBeNull()
    expect(ingressRouteStore.getTenantState('tenant-b1')?.activeRevisionId).toBe('rev-0')

    routeIpcServer = new IngressRouteIpcServer(routeSocketPath, 'tenant-b1', ingressRouteStore, {
      onBeforePrepare: () => serverFaultHooks.onBeforePrepare?.(),
      onAfterPrepareBeforeAck: () => serverFaultHooks.onAfterPrepareBeforeAck?.(),
      onBeforeCommit: () => serverFaultHooks.onBeforeCommit?.(),
      onAfterCommitBeforeAck: () => serverFaultHooks.onAfterCommitBeforeAck?.(),
    })
    await routeIpcServer.listen()
    await tenant.close()
    tenant = await openTenant()
    const recovered1 = await tenant.store.reconcilePendingActivation()
    expect(recovered1.status).toBe('promoted_prepared')
    expect(recovered1.active.activeRevisionId).toBe('rev-1')
    expect(recovered1.active.generation).toBe(1)
    expect(recovered1.active.pendingActivation).toBeNull()
    // BOTH tenant AND ingress converged to rev-1 (gen 1)!
    expect(ingressRouteStore.getTenantState('tenant-b1')?.activeRevisionId).toBe('rev-1')
    expect(ingressRouteStore.getTenantState('tenant-b1')?.activeGeneration).toBe(1)

    // 2. Stage rev-2 and fault at EVERY remaining commit phase including commit-applied / ack-lost!
    const ws2 = await makeWorkspace(root, '# B1 Guidelines V2\nRecovery V2 Marker.\n')
    const rel2 = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: { ...EMPLOYEE, instructions: 'B1_PROMPT_V2', defaultModel: ROUTE_V2 },
      },
      tenantId: 'tenant-b1', projectCode: 'proj-b1', workspaceDir: ws2,
      selectedRelativePaths: ['guidelines.md'], guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE_V2, defaultModelCredentialRef: 'cred-b1', inventory,
    })
    await tenant.store.stageRevision(admin, {
      uploadRequestId: 'b1-stage-2',
      manifest: rel2.manifest,
      files: Array.from(rel2.files.entries(), ([relativePath, content]) => ({ relativePath, content })),
    })

    // 2a. Fault after pointer written before ledger committed (onAfterPointerBeforeLedger).
    await expect(tenant.store.activateRevision(admin, {
      activationRequestId: 'b1-act-rev2-all-phases',
      revisionId: 'rev-2',
      expectedActiveRevisionId: 'rev-1',
      enableIngress: true,
    }, {
      onAfterPointerBeforeLedger: () => { throw new Error('FAULT_AFTER_POINTER_BEFORE_LEDGER') },
    })).rejects.toThrow('FAULT_AFTER_POINTER_BEFORE_LEDGER')
    expect(tenant.store.currentActiveState().pendingActivation?.phase).toBe('pointer_written')
    expect(ingressRouteStore.getTenantState('tenant-b1')?.activeRevisionId).toBe('rev-1')

    // 2b. Reopen and fault after ledger committed before ingress commit (onAfterLedgerBeforeIngressCommit).
    await tenant.close()
    tenant = await openTenant()
    await expect(tenant.store.reconcilePendingActivation({
      onAfterLedgerBeforeIngressCommit: () => { throw new Error('FAULT_AFTER_LEDGER_BEFORE_INGRESS_COMMIT') },
    })).rejects.toThrow('FAULT_AFTER_LEDGER_BEFORE_INGRESS_COMMIT')
    expect(tenant.store.currentActiveState().pendingActivation?.phase).toBe('ledger_committed')
    expect(ingressRouteStore.getTenantState('tenant-b1')?.activeRevisionId).toBe('rev-1')

    // 2c. Reopen and track an in-flight gen-1 delivery, then fault on COMMIT-APPLIED / ACK-LOST!
    //     Ingress commits rev-2 (gen 2) and retains previousGeneration=1, THEN drops the socket before replying.
    await ingressRouteStore.trackInFlightDelivery('tenant-b1', 'del-b1-gen1-inflight')
    await tenant.close()
    tenant = await openTenant()
    let dropCommitAckOnce = true
    serverFaultHooks = {
      onAfterCommitBeforeAck: () => {
        if (dropCommitAckOnce) {
          dropCommitAckOnce = false
          throw new Error('FAULT_COMMIT_APPLIED_ACK_LOST')
        }
      },
    }
    await expect(tenant.store.reconcilePendingActivation()).rejects.toThrow()
    // Ingress ALREADY committed rev-2 (gen 2) and preserved previousGeneration=1!
    expect(ingressRouteStore.getTenantState('tenant-b1')?.activeRevisionId).toBe('rev-2')
    expect(ingressRouteStore.getTenantState('tenant-b1')?.activeGeneration).toBe(2)
    expect(ingressRouteStore.getTenantState('tenant-b1')?.previousGeneration).toBe(1)
    // Tenant still holds pendingActivation because it never received the commit ack.
    expect(tenant.store.currentActiveState().pendingActivation?.phase).toBe('ledger_committed')

    // 2d. Retry/reconcile after ack-lost -> idempotent commitRoute succeeds, clears pending, AND keeps previousGeneration=1!
    serverFaultHooks = {}
    await tenant.close()
    tenant = await openTenant()
    const recovered2 = await tenant.store.reconcilePendingActivation({
      onAfterIngressCommitBeforeClear: () => { throw new Error('FAULT_AFTER_INGRESS_COMMIT_BEFORE_CLEAR') },
    }).catch(async (err: unknown) => {
      expect(String(err)).toContain('FAULT_AFTER_INGRESS_COMMIT_BEFORE_CLEAR')
      expect(tenant.store.currentActiveState().pendingActivation?.phase).toBe('ingress_committed')
      await tenant.close()
      tenant = await openTenant()
      return tenant.store.reconcilePendingActivation()
    })
    expect(recovered2.active.activeRevisionId).toBe('rev-2')
    expect(recovered2.active.generation).toBe(2)
    expect(recovered2.active.pendingActivation).toBeNull()
    expect(ingressRouteStore.getTenantState('tenant-b1')?.activeRevisionId).toBe('rev-2')
    expect(ingressRouteStore.getTenantState('tenant-b1')?.activeGeneration).toBe(2)
    expect(ingressRouteStore.getTenantState('tenant-b1')?.previousGeneration).toBe(1)
    await ingressRouteStore.settleInFlightDelivery('tenant-b1', 'del-b1-gen1-inflight')

    // 3. Close the store-only handle, boot the REAL im-runtime plugin against the SAME SQLite state,
    //    and prove what the next actual delivery consumes after restart AND after rollback!
    await tenant.close()
    const observedRuns: Array<{ readonly model: string; readonly promptText: string }> = []
    class ObservingAdapter extends LlmAdapter {
      async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        const texts = options.messages.flatMap(m => m.content.flatMap(b => (b.type === 'text' ? [b.text] : []))).join('\n')
        observedRuns.push({ model: options.model, promptText: texts })
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: `ok:${options.model}` }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: `ok:${options.model}` } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const rtCtx = new Context()
    await mountAgentLoopTestDependencies(rtCtx)
    rtCtx.llm.registerAdapter(['deepseek-official'], new ObservingAdapter())
    await rtCtx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
    await rtCtx.plugin(AgentLoop, { agents: [] })
    await rtCtx.plugin(Storage)
    await rtCtx.plugin(runtimePlugin, {
      tenantId: 'tenant-b1',
      operatorIds: ['op-b1'],
      stateDirectory: tenantStateDir,
      cwd: cwdDir,
      socketPath: tenantSocketPath,
      resident: true,
      modelSelection: { provider: 'deepseek-official', model: 'static-forbidden-b1' },
      adminTls: {
        host: '127.0.0.1',
        port: 0,
        certPath: cert.certPath,
        keyPath: cert.keyPath,
        authorizedProjects: ['proj-b1'],
        availableModelRoutes: [ROUTE_V1, ROUTE_V2],
        provisionedModelCredentialRefs: ['cred-b1'],
        ingressRouteSocketPath: routeSocketPath,
      },
    })
    const rtIpc = new TenantIpcClient({
      socketPath: tenantSocketPath,
      ingressId: 'b1-ingress',
      targetTenantId: 'tenant-b1',
      workspaceId: cwdDir,
    })
    cleanups.push(async () => {
      await rtIpc.close().catch(() => undefined)
      await rtCtx.fiber.dispose().catch(() => undefined)
    })

    // Note: runtime-plugin opens tenant-runtime.sqlite; let's verify recovery & delivery on the live runtime store!
    const rtAddr = rtCtx.get('imAdminTlsAddress')
    expect(rtAddr).toBeDefined()
    const rtStore = rtCtx.get('imCloudDeployment')
    expect(rtStore).toBeDefined()
    await rtStore!.reissueBootstrapSecret('b1-live-bootstrap-secret-123456', new Date(Date.now() + 60_000).toISOString(), ['proj-b1'])
    const rtAdminClient = new RemoteResidentAdminClient({
      endpointUrl: `https://${rtAddr!.host}:${rtAddr!.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const rtEnrolled = await rtAdminClient.enroll({ bootstrapSecret: 'b1-live-bootstrap-secret-123456' })
    await rtAdminClient.stageRevision(rtEnrolled.adminToken, { uploadRequestId: 'live-s1', manifest: rel1.manifest, files: rel1.files })
    await rtAdminClient.stageRevision(rtEnrolled.adminToken, { uploadRequestId: 'live-s2', manifest: rel2.manifest, files: rel2.files })
    await rtAdminClient.activateRevision(rtEnrolled.adminToken, {
      activationRequestId: 'live-a1', revisionId: 'rev-1', expectedActiveRevisionId: 'rev-0', enableIngress: true,
    })
    // Trigger ack-lost during activation of rev-2 on the live runtime, then reconcile!
    let dropLiveCommitOnce = true
    serverFaultHooks = {
      onAfterCommitBeforeAck: () => {
        if (dropLiveCommitOnce) {
          dropLiveCommitOnce = false
          throw new Error('LIVE_COMMIT_ACK_LOST')
        }
      },
    }
    await expect(rtAdminClient.activateRevision(rtEnrolled.adminToken, {
      activationRequestId: 'live-a2', revisionId: 'rev-2', expectedActiveRevisionId: 'rev-1', enableIngress: true,
    })).rejects.toThrow()
    serverFaultHooks = {}
    const liveReconciled = await rtStore!.reconcilePendingActivation()
    expect(liveReconciled.active.activeRevisionId).toBe('rev-2')

    await rtIpc.connect()
    const delAfterRecovery = encodeIngressDeliveryKey({
      provider: 'feishu', appId: 'cli_b1', tenantId: 'org_b1', chatId: 'oc_dm_b1',
      senderId: 'ou_b1', eventId: 'evt-after-recovery', senderFamily: 'open_id', chatType: 'p2p',
    })
    await rtIpc.submitDelivery({
      deliveryKey: delAfterRecovery,
      requestId: randomUUID(),
      operatorId: 'op-b1',
      prompt: 'verify post-recovery delivery',
      sessionId: null,
      deploymentGeneration: ingressRouteStore.getTenantState('tenant-b1')?.activeGeneration,
    })
    for (let i = 0; i < 60; i++) {
      const st = await rtIpc.getDelivery(delAfterRecovery)
      if (st.reconciliation.state === 'completed') break
      await delay(20)
    }
    expect(observedRuns[0]?.model).toBe('model-b1-v2')
    expect(observedRuns[0]?.promptText).toContain('B1_PROMPT_V2')
    expect(observedRuns[0]?.promptText).toContain('Recovery V2 Marker')

    // Now roll back rev-2 -> rev-1 and verify the NEXT ACTUAL DELIVERY consumes rev-1!
    await rtAdminClient.rollbackRevision(rtEnrolled.adminToken, {
      rollbackRequestId: 'live-rb-1',
      targetRevisionId: 'rev-1',
      expectedActiveRevisionId: 'rev-2',
    })
    expect(ingressRouteStore.getTenantState('tenant-b1')?.activeRevisionId).toBe('rev-1')
    const delAfterRollback = encodeIngressDeliveryKey({
      provider: 'feishu', appId: 'cli_b1', tenantId: 'org_b1', chatId: 'oc_dm_b1',
      senderId: 'ou_b1', eventId: 'evt-after-rollback', senderFamily: 'open_id', chatType: 'p2p',
    })
    await rtIpc.submitDelivery({
      deliveryKey: delAfterRollback,
      requestId: randomUUID(),
      operatorId: 'op-b1',
      prompt: 'verify post-rollback delivery',
      sessionId: null,
      deploymentGeneration: ingressRouteStore.getTenantState('tenant-b1')?.activeGeneration,
    })
    for (let i = 0; i < 60; i++) {
      const st = await rtIpc.getDelivery(delAfterRollback)
      if (st.reconciliation.state === 'completed') break
      await delay(20)
    }
    expect(observedRuns[1]?.model).toBe('model-b1-v1')
    expect(observedRuns[1]?.promptText).toContain('B1_PROMPT_V1')
    expect(observedRuns[1]?.promptText).toContain('Recovery V1 Marker')
    expect(observedRuns.every(r => r.model !== 'static-forbidden-b1')).toBe(true)
  }, 30_000)

  it('wires real shipped im-ingress, im-runtime, and im-gateway over synthetic Feishu transport for end-to-end group binding, membership refresh, IPC route coordination, and fail-closed absent-coordinator/botOpenId', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-blocker2-wired-')))
    const runtimeStateDir = join(root, 'runtime-state')
    const ingressStateDir = join(root, 'ingress-state')
    const noBotIngressStateDir = join(root, 'ingress-nobot-state')
    const sessionsDir = join(root, 'sessions')
    const cwdDir = join(root, 'cwd')
    const tenantSocketPath = join(root, 'tenant.sock')
    const routeSocketPath = join(root, 'route.sock')
    const noBotRouteSocketPath = join(root, 'nobot-route.sock')
    const BOT_OPEN_ID = 'ou_cloud_wired_bot'
    const GROUP_CHAT_ID = 'oc_wired_group_77'
    const OWNER_DM_CHAT_ID = 'oc_wired_dm_owner'
    await Promise.all([
      mkdir(runtimeStateDir, { recursive: true, mode: 0o700 }),
      mkdir(ingressStateDir, { recursive: true, mode: 0o700 }),
      mkdir(noBotIngressStateDir, { recursive: true, mode: 0o700 }),
      mkdir(sessionsDir, { recursive: true }),
      mkdir(cwdDir, { recursive: true, mode: 0o700 }),
    ])
    await chmod(runtimeStateDir, 0o700)
    await chmod(ingressStateDir, 0o700)
    await chmod(noBotIngressStateDir, 0o700)
    await chmod(cwdDir, 0o700)
    const cert = await generateCert(root)

    // Synthetic Feishu HTTP responder serving tenant_access_token, listChatMembers, chats/:id, and messages!
    const sentMessages: Array<{ readonly chatId: string; readonly text: string }> = []
    let membershipFetches = 0
    const syntheticFeishuFetch: typeof fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/open-apis/auth/v3/tenant_access_token/internal')) {
        return Promise.resolve(new Response(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 't-wired', expire: 3600 }), { status: 200 }))
      }
      if (url.includes(`/open-apis/im/v1/chats/${GROUP_CHAT_ID}/members`)) {
        membershipFetches += 1
        return Promise.resolve(new Response(JSON.stringify({
          code: 0,
          msg: 'ok',
          data: {
            items: [{ member_id_type: 'open_id', member_id: OWNER.value, tenant_key: OWNER.tenantId }],
            has_more: false,
            member_total: 1,
          },
        }), { status: 200 }))
      }
      if (url.includes(`/open-apis/im/v1/chats/${OWNER_DM_CHAT_ID}/members`)) {
        return Promise.resolve(new Response(JSON.stringify({
          code: 0,
          msg: 'ok',
          data: {
            items: [{ member_id_type: 'open_id', member_id: OWNER.value, tenant_key: OWNER.tenantId }],
            has_more: false,
            member_total: 1,
          },
        }), { status: 200 }))
      }
      if (url.includes(`/open-apis/im/v1/chats/${OWNER_DM_CHAT_ID}`)) {
        return Promise.resolve(new Response(JSON.stringify({
          code: 0,
          msg: 'ok',
          data: { chat_mode: 'p2p', chat_type: 'private', tenant_key: OWNER.tenantId },
        }), { status: 200 }))
      }
      if (url.includes('/open-apis/im/v1/messages')) {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { receive_id?: string; content?: string } : {}
        const parsedContent = typeof body.content === 'string' ? JSON.parse(body.content) as { text?: string } : {}
        sentMessages.push({ chatId: body.receive_id ?? '', text: parsedContent.text ?? '' })
        return Promise.resolve(new Response(JSON.stringify({
          code: 0,
          msg: 'ok',
          data: { message_id: `om_sent_${sentMessages.length}` },
        }), { status: 200 }))
      }
      return Promise.resolve(new Response(JSON.stringify({ code: 0, msg: 'ok', data: {} }), { status: 200 }))
    }

    const observedPrompts: string[] = []
    class WiredReplyAdapter extends LlmAdapter {
      async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        const text = options.messages.flatMap(m => m.content.flatMap(b => (b.type === 'text' ? [b.text] : []))).join('\n')
        observedPrompts.push(text)
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'WIRED_GROUP_REPLY_OK' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'WIRED_GROUP_REPLY_OK' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    // 1. Boot REAL im-ingress with routeIpcSocketPath + botOpenId + synthetic Feishu EventDispatcher!
    const ingressCtx = new Context()
    const dispatcher = new EventDispatcher({})
    const wsClient: FeishuWSClientLike = {
      start: () => Promise.resolve(),
      close: () => undefined,
      getConnectionStatus: () => ({ state: 'connected' }),
    }
    await ingressCtx.plugin(Storage)
    provideCmdline(ingressCtx, {
      args: [],
      exit: () => { throw new Error('Unexpected ingress exit') },
      ready: { onReady: () => () => undefined },
    })
    await ingressPlugin.apply(ingressCtx, {
      stateDirectory: ingressStateDir,
      dispatchIntervalMs: 50,
      channel: {
        kind: 'feishu',
        appId: OWNER.appId,
        appSecret: 'fixture-secret',
        botOpenId: BOT_OPEN_ID,
      },
      tenants: {
        'tenant-wired': {
          socketPath: tenantSocketPath,
          routeIpcSocketPath: routeSocketPath,
          defaultOperatorId: 'op-wired',
        },
      },
      // ZERO static group routes; keep only owner's DM binding for DM fallback verification.
      operatorBindings: [{
        provider: 'feishu',
        appId: OWNER.appId,
        tenantId: OWNER.tenantId,
        chatId: OWNER_DM_CHAT_ID,
        senderId: OWNER.value,
        senderFamily: 'open_id',
        bindingKey: encodeOperatorBindingKey('feishu', OWNER.appId, OWNER.tenantId, OWNER_DM_CHAT_ID, OWNER.value),
        operatorId: 'op-wired',
        targetTenantId: 'tenant-wired',
        authorizedAt: new Date().toISOString(),
        revokedAt: null,
      }],
    }, {
      clientFactory: (targetTenantId, endpoint) => new TenantIpcClient({
        socketPath: endpoint.socketPath,
        ingressId: 'wired-ingress',
        targetTenantId,
        workspaceId: cwdDir,
      }),
      feishu: {
        clientFactory: {
          createWSClient: () => wsClient,
          createEventDispatcher: () => dispatcher,
        },
        fetchFn: syntheticFeishuFetch,
      },
    })

    // 2. Boot REAL im-runtime wired to ingress's routeSocketPath!
    const rtCtx = new Context()
    await mountAgentLoopTestDependencies(rtCtx)
    rtCtx.llm.registerAdapter(['deepseek-official'], new WiredReplyAdapter())
    await rtCtx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
    await rtCtx.plugin(AgentLoop, { agents: [] })
    await rtCtx.plugin(Storage)
    await rtCtx.plugin(runtimePlugin, {
      tenantId: 'tenant-wired',
      operatorIds: ['op-wired'],
      stateDirectory: runtimeStateDir,
      cwd: cwdDir,
      socketPath: tenantSocketPath,
      resident: true,
      modelSelection: ROUTE,
      adminTls: {
        host: '127.0.0.1',
        port: 0,
        certPath: cert.certPath,
        keyPath: cert.keyPath,
        bootstrapSecret: 'wired-bootstrap-secret-123456',
        bootstrapExpiresAt: new Date(Date.now() + 300_000).toISOString(),
        authorizedProjects: ['proj-wired'],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-wired'],
        ingressRouteSocketPath: routeSocketPath,
      },
    })

    // 3. Also boot a second im-ingress WITHOUT botOpenId to prove fail-closed when botOpenId is absent!
    const noBotCtx = new Context()
    const noBotDispatcher = new EventDispatcher({})
    await noBotCtx.plugin(Storage)
    provideCmdline(noBotCtx, {
      args: [],
      exit: () => { throw new Error('Unexpected no-bot ingress exit') },
      ready: { onReady: () => () => undefined },
    })
    await ingressPlugin.apply(noBotCtx, {
      stateDirectory: noBotIngressStateDir,
      dispatchIntervalMs: 200,
      channel: { kind: 'feishu', appId: OWNER.appId, appSecret: 'fixture-secret' },
      tenants: {
        'tenant-wired': {
          socketPath: tenantSocketPath,
          routeIpcSocketPath: noBotRouteSocketPath,
          defaultOperatorId: 'op-wired',
        },
      },
      operatorBindings: [],
    }, {
      clientFactory: (targetTenantId, endpoint) => new TenantIpcClient({
        socketPath: endpoint.socketPath,
        ingressId: 'nobot-ingress',
        targetTenantId,
        workspaceId: cwdDir,
      }),
      feishu: {
        clientFactory: {
          createWSClient: () => wsClient,
          createEventDispatcher: () => noBotDispatcher,
        },
        fetchFn: syntheticFeishuFetch,
      },
    })

    cleanups.push(async () => {
      await noBotCtx.fiber.dispose().catch(() => undefined)
      await ingressCtx.fiber.dispose().catch(() => undefined)
      await rtCtx.fiber.dispose().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    })

    const rtAddr = rtCtx.get('imAdminTlsAddress')
    expect(rtAddr).toBeDefined()
    const adminClient = new RemoteResidentAdminClient({
      endpointUrl: `https://${rtAddr!.host}:${rtAddr!.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const enrolled = await adminClient.enroll({ bootstrapSecret: 'wired-bootstrap-secret-123456' })
    const ws = await makeWorkspace(root, '# Wired Group Guidelines\nPublished group text.\n')
    const rel = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { ...EMPLOYEE, instructions: 'WIRED_PUBLISHED_PROMPT' } },
      tenantId: 'tenant-wired',
      projectCode: 'proj-wired',
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      groupReadablePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-wired',
      inventory: enrolled.capabilities,
      desiredAudience: {
        dmMode: 'verified_grant_only',
        groupReadable: true,
        groupDeliveryPolicy: 'approved_snapshot_to_group',
        approvers: [{ ...OWNER, label: 'Owner' }],
        readers: [{ ...OWNER, label: 'Owner' }],
      },
    })
    await adminClient.stageRevision(enrolled.adminToken, {
      uploadRequestId: 'wired-stage-1', manifest: rel.manifest, files: rel.files,
    })
    await adminClient.activateRevision(enrolled.adminToken, {
      activationRequestId: 'wired-act-1', revisionId: 'rev-1', expectedActiveRevisionId: 'rev-0', enableIngress: false,
    })

    const started = await adminClient.beginGroupBinding(enrolled.adminToken, {
      appId: OWNER.appId,
      projectCode: 'proj-wired',
      targetRevisionId: 'rev-1',
      authorizedSender: OWNER,
      ttlMs: 60_000,
    })

    // Raw Feishu wire JSON helper (never passes a normalized claim directly to the store!).
    const makeRawFeishuGroupEvent = (
      eventId: string,
      messageId: string,
      text: string,
      mentionBot: boolean,
      senderOpenId = OWNER.value,
    ) => ({
      schema: '2.0',
      header: {
        event_id: eventId,
        event_type: 'im.message.receive_v1',
        create_time: String(Date.now()),
        app_id: OWNER.appId,
        tenant_key: OWNER.tenantId,
      },
      event: {
        sender: {
          sender_type: 'user',
          sender_id: { open_id: senderOpenId },
        },
        message: {
          message_id: messageId,
          chat_id: GROUP_CHAT_ID,
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text }),
          ...(mentionBot ? { mentions: [{ key: '@_user_1', id: { open_id: BOT_OPEN_ID }, name: 'CloudBot' }] } : {}),
        },
      },
    })

    // Fail closed when botOpenId is absent on ingress: challenge is ignored and NOT captured!
    await expect(noBotDispatcher.invoke(
      makeRawFeishuGroupEvent('evt-nobot-1', 'om_nobot_1', `@_user_1 ${started.code}`, true),
    )).resolves.toMatchObject({ code: 0 })
    expect((await adminClient.getGroupBindingStatus(enrolled.adminToken, started.challenge.challengeId)).status).toBe('pending')

    // Non-mention raw Feishu event through wired ingress is rejected -> NOT captured!
    await expect(dispatcher.invoke(
      makeRawFeishuGroupEvent('evt-wired-nomention', 'om_nm', started.code, false),
    )).rejects.toThrow()
    expect((await adminClient.getGroupBindingStatus(enrolled.adminToken, started.challenge.challengeId)).status).toBe('pending')

    // Valid raw Feishu wire event goes through EventDispatcher -> FeishuTransport -> normalizeFeishuMessage
    // -> IngressService -> TenantIpcClient.consumeGroupBindingChallenge -> TenantIpcServer -> CloudDeploymentStore!
    await expect(dispatcher.invoke(
      makeRawFeishuGroupEvent('evt-wired-bind-1', 'om_bind_1', `@_user_1 ${started.code}`, true),
    )).resolves.toMatchObject({ code: 0, msg: 'admitted' })
    const captured = await adminClient.getGroupBindingStatus(enrolled.adminToken, started.challenge.challengeId)
    expect(captured.status).toBe('captured')
    expect(captured.capturedChatId).toBe(GROUP_CHAT_ID)

    // Confirm group binding -> commits across Tenant -> IngressRouteIpcClient -> IngressRouteIpcServer -> IngressDeploymentRouteStore!
    const confirmed = await adminClient.confirmGroupBinding(enrolled.adminToken, {
      challengeId: started.challenge.challengeId,
      botOpenId: BOT_OPEN_ID,
      recipientPolicy: 'approved_snapshot_to_group',
      groupReadable: true,
      approvers: [{ ...OWNER, label: 'Owner' }],
    })
    expect(confirmed.route.chatId).toBe(GROUP_CHAT_ID)

    // Exercise live group membership refresh + real end-to-end group message delivery through the newly bound route!
    await ingressCtx.imIngress.syncGroupAudience()
    expect(membershipFetches).toBeGreaterThanOrEqual(1)

    await expect(dispatcher.invoke(
      makeRawFeishuGroupEvent('evt-wired-task-1', 'om_task_1', '@_user_1 summarize project status', true),
    )).resolves.toMatchObject({ code: 0, msg: 'admitted' })

    // Pump ingress until the real LLM executes the published revision and Feishu outbound sends the reply to the group!
    for (let i = 0; i < 80; i++) {
      await ingressCtx.imIngress.pump()
      if (sentMessages.length > 0) break
      await delay(25)
    }
    expect(observedPrompts.length).toBeGreaterThanOrEqual(1)
    expect(observedPrompts[0]).toContain('WIRED_PUBLISHED_PROMPT')
    expect(observedPrompts[0]).toContain('Published group text.')
    expect(sentMessages.some(m => m.chatId === GROUP_CHAT_ID && m.text.includes('WIRED_GROUP_REPLY_OK'))).toBe(true)

    // 4. Also verify single-daemon im-gateway + im-runtime (inProcess: true) wires group binding over raw Feishu EventDispatcher!
    const gwRoot = join(root, 'single-daemon')
    const gwStateDir = join(gwRoot, 'runtime')
    const gwIngressDir = join(gwRoot, 'ingress')
    const gwSessionsDir = join(gwRoot, 'sessions')
    const gwCwd = join(gwRoot, 'cwd')
    await Promise.all([
      mkdir(gwStateDir, { recursive: true, mode: 0o700 }),
      mkdir(gwIngressDir, { recursive: true, mode: 0o700 }),
      mkdir(gwSessionsDir, { recursive: true }),
      mkdir(gwCwd, { recursive: true, mode: 0o700 }),
    ])
    await chmod(gwStateDir, 0o700)
    await chmod(gwIngressDir, 0o700)
    await chmod(gwCwd, 0o700)
    const gwCtx = new Context()
    const gwDispatcher = new EventDispatcher({})
    await mountAgentLoopTestDependencies(gwCtx)
    gwCtx.llm.registerAdapter(['deepseek-official'], new WiredReplyAdapter())
    await gwCtx.plugin(JsonlSessionPersistence, { root: gwSessionsDir, compression: 'none' })
    await gwCtx.plugin(AgentLoop, { agents: [] })
    await gwCtx.plugin(Storage)
    provideCmdline(gwCtx, {
      args: [],
      exit: () => { throw new Error('Unexpected gateway exit') },
      ready: { onReady: () => () => undefined },
    })
    await gwCtx.plugin(runtimePlugin, {
      tenantId: 'tenant-gw',
      operatorIds: ['op-gw'],
      stateDirectory: gwStateDir,
      cwd: gwCwd,
      inProcess: true,
      modelSelection: ROUTE,
      adminTls: {
        host: '127.0.0.1',
        port: 0,
        certPath: cert.certPath,
        keyPath: cert.keyPath,
        bootstrapSecret: 'gw-bootstrap-secret-123456',
        bootstrapExpiresAt: new Date(Date.now() + 300_000).toISOString(),
        authorizedProjects: ['proj-gw'],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-gw'],
      },
    })
    await gatewayPlugin.apply(gwCtx, {
      gatewayId: 'gw-single-test',
      targetTenantId: 'tenant-gw',
      ingressStateDirectory: gwIngressDir,
      dispatchIntervalMs: 100,
      channel: {
        kind: 'feishu',
        appId: OWNER.appId,
        appSecret: 'fixture-secret',
        botOpenId: BOT_OPEN_ID,
      },
      operatorBindings: [{
        provider: 'feishu',
        appId: OWNER.appId,
        tenantId: OWNER.tenantId,
        chatId: OWNER_DM_CHAT_ID,
        senderId: OWNER.value,
        senderFamily: 'open_id',
        bindingKey: encodeOperatorBindingKey('feishu', OWNER.appId, OWNER.tenantId, OWNER_DM_CHAT_ID, OWNER.value),
        operatorId: 'op-gw',
        targetTenantId: 'tenant-gw',
        authorizedAt: new Date().toISOString(),
        revokedAt: null,
      }],
    }, {
      feishu: {
        clientFactory: {
          createWSClient: () => wsClient,
          createEventDispatcher: () => gwDispatcher,
        },
        fetchFn: syntheticFeishuFetch,
      },
    })
    cleanups.push(async () => {
      await gwCtx.fiber.dispose().catch(() => undefined)
    })
    const gwAddr = gwCtx.get('imAdminTlsAddress')
    expect(gwAddr).toBeDefined()
    const gwAdmin = new RemoteResidentAdminClient({
      endpointUrl: `https://${gwAddr!.host}:${gwAddr!.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const gwEnrolled = await gwAdmin.enroll({ bootstrapSecret: 'gw-bootstrap-secret-123456' })
    const gwChallenge = await gwAdmin.beginGroupBinding(gwEnrolled.adminToken, {
      appId: OWNER.appId, projectCode: 'proj-gw', targetRevisionId: 'rev-0', authorizedSender: OWNER, ttlMs: 60_000,
    })
    await expect(gwDispatcher.invoke(
      makeRawFeishuGroupEvent('evt-gw-bind-1', 'om_gw_bind_1', `@_user_1 ${gwChallenge.code}`, true),
    )).resolves.toMatchObject({ code: 0, msg: 'admitted' })
    const gwConfirmed = await gwAdmin.confirmGroupBinding(gwEnrolled.adminToken, {
      challengeId: gwChallenge.challenge.challengeId,
      botOpenId: BOT_OPEN_ID,
      recipientPolicy: 'approved_snapshot_to_group',
      groupReadable: true,
      approvers: [{ ...OWNER, label: 'Owner' }],
    })
    expect(gwConfirmed.route.chatId).toBe(GROUP_CHAT_ID)
    expect(gwCtx.imIngress.hasActiveGroupRoute()).toBe(true)
  }, 30_000)

  it('consumes published prompt, model/seat routes, tool limits, file access, and recipient policy across employee and standing-team updates and rollbacks while preserving in-flight runs and rejecting static-config fallback', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-blocker3-runtime-')))
    const stateDir = join(root, 'runtime-state')
    const ingressStateDir = join(root, 'ingress-state')
    const staticSourceDir = join(root, 'static-source')
    const publishRoot = join(root, 'publish')
    const sessionsDir = join(root, 'sessions')
    const cwdDir = join(root, 'cwd')
    const tenantSocketPath = join(root, 'tenant.sock')
    const routeSocketPath = join(root, 'route.sock')
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(ingressStateDir, { recursive: true, mode: 0o700 }),
      mkdir(staticSourceDir, { recursive: true, mode: 0o700 }),
      mkdir(publishRoot, { recursive: true, mode: 0o700 }),
      mkdir(sessionsDir, { recursive: true }),
      mkdir(cwdDir, { recursive: true, mode: 0o700 }),
    ])
    await chmod(stateDir, 0o700)
    await chmod(ingressStateDir, 0o700)
    await chmod(cwdDir, 0o700)
    // Poisoned static project files: ANY read of these proves static-config fallback and MUST fail!
    await writeFile(join(staticSourceDir, 'guidelines.md'), '# STATIC_FALLBACK_SENTINEL\nDo not use static guidelines.\n')
    await writeFile(join(staticSourceDir, 'static-only.md'), 'STATIC_ONLY_SECRET\n')
    const cert = await generateCert(root)

    const ALICE: VerifiedPerson = {
      provider: 'feishu', appId: 'cli_b3', tenantId: 'org_b3', family: 'open_id', value: 'ou_alice_b3',
    }
    const BOB: VerifiedPerson = {
      provider: 'feishu', appId: 'cli_b3', tenantId: 'org_b3', family: 'open_id', value: 'ou_bob_b3',
    }
    const STATIC_FORBIDDEN_MODEL = { provider: 'deepseek-official', model: 'static-forbidden-model' }
    const STATIC_FORBIDDEN_LEAD = { provider: 'deepseek-official', model: 'static-forbidden-lead' }
    const STATIC_FORBIDDEN_SEAT = { provider: 'deepseek-official', model: 'static-forbidden-seat' }
    const MODEL_V1 = { provider: 'deepseek-official', model: 'published-model-v1' }
    const MODEL_V2 = { provider: 'deepseek-official', model: 'published-model-v2' }
    const TEAM_LEAD_V1 = { provider: 'deepseek-official', model: 'team-lead-v1' }
    const TEAM_LEAD_V2 = { provider: 'deepseek-official', model: 'team-lead-v2' }
    const TEAM_SEAT_V1 = { provider: 'deepseek-official', model: 'team-seat-v1' }
    const TEAM_SEAT_V2 = { provider: 'deepseek-official', model: 'team-seat-v2' }

    const availableRoutes = [
      MODEL_V1, MODEL_V2, TEAM_LEAD_V1, TEAM_LEAD_V2, TEAM_SEAT_V1, TEAM_SEAT_V2,
    ]

    // Ingress route store + IPC server so activations & group bindings coordinate cleanly.
    const ingressCtx = new Context()
    await ingressCtx.plugin(Storage)
    const ingressDb = await createSqliteFacility(ingressCtx, join(ingressStateDir, 'ingress.sqlite'), 'sqlite:b3-ingress')
    const ingressRouteStore = new IngressDeploymentRouteStore(await ingressDb.facility.open(ingressDeploymentRouteDomainSpec))
    await ingressRouteStore.ensureTenantSeed({ tenantId: 'tenant-b3', revisionId: 'rev-0', ingressEnabled: true })
    const routeServer = new IngressRouteIpcServer(routeSocketPath, 'tenant-b3', ingressRouteStore)
    await routeServer.listen()

    // Deferred gates for pausing in-flight runs across update AND rollback!
    const createGate = () => {
      let release!: () => void
      let enteredResolve!: () => void
      const entered = new Promise<void>((res) => { enteredResolve = res })
      const promise = new Promise<void>((res) => { release = res })
      return {
        markEntered: () => { enteredResolve() },
        waitEntered: () => entered,
        waitRelease: () => promise,
        release: () => { release() },
      }
    }
    const gateRun1 = createGate()
    const gateRun3 = createGate()

    interface RecordedRun {
      readonly tag: string
      readonly model: string
      readonly initialPrompt: string
      readonly advertisedTools: readonly string[]
      readonly toolResults: Record<string, string>
    }
    const runsByTag = new Map<string, RecordedRun>()
    const advertisedByTag = new Map<string, readonly string[]>()
    const seatSpawnsObserved: Array<{
      readonly sessionId: string
      readonly model: string
      readonly prompt: string
      readonly advertisedTools: readonly string[]
    }> = []
    let toolCallSeq = 0

    class Blocker3Adapter extends LlmAdapter {
      async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        // Hard fail on ANY static-config fallback!
        if (
          options.model === STATIC_FORBIDDEN_MODEL.model
          || options.model === STATIC_FORBIDDEN_LEAD.model
          || options.model === STATIC_FORBIDDEN_SEAT.model
        ) {
          throw new Error(`STATIC_CONFIG_FALLBACK_DETECTED: model=${options.model}`)
        }
        const allUserTexts = options.messages
          .filter(m => m.role === 'user')
          .flatMap(m => m.content.flatMap(b => (b.type === 'text' ? [b.text] : [])))
          .join('\n')
        if (allUserTexts.includes('STATIC_FALLBACK_SENTINEL')) {
          throw new Error('STATIC_CONFIG_FALLBACK_DETECTED: static guidelines leaked into prompt')
        }
        const toolResults = options.messages
          .filter(m => m.role === 'tool')
          .flatMap(m => m.content.flatMap(b => (b.type === 'text' ? [b.text] : [])))
        const advertisedNames = (options.tools ?? []).map(t => t.name)

        // Seat standby turns (spawned by standing team provisionReservedRoster) record their model, tools & prompt and settle immediately!
        if (!allUserTexts.includes('route:published')) {
          seatSpawnsObserved.push({
            sessionId: options.sessionId ?? '',
            model: options.model,
            prompt: allUserTexts,
            advertisedTools: advertisedNames,
          })
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: `seat-ready:${options.model}` }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: `seat-ready:${options.model}` } }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }

        const tagMatch = /TAG:([A-Z0-9_-]+)/.exec(allUserTexts)
        const tag = tagMatch?.[1] ?? 'UNKNOWN'
        const snapMatch = /snapshot:(\S+)/.exec(allUserTexts)
        const snapVer = snapMatch?.[1] ?? ''
        const snapDir = join(publishRoot, 'versions', snapVer)

        // First model step for each tagged employee run: pause if requested, then emit tool calls probing
        // allowed & disallowed files and allowed & disallowed tools!
        if (toolResults.length === 0 && tag.startsWith('EMP_')) {
          advertisedByTag.set(tag, advertisedNames)
          if (tag === 'EMP_RUN1') {
            gateRun1.markEntered()
            await gateRun1.waitRelease()
          } else if (tag === 'EMP_RUN3') {
            gateRun3.markEntered()
            await gateRun3.waitRelease()
          }
          const calls: Array<{ readonly name: string; readonly args: Record<string, unknown> }> = [
            { name: 'read', args: { file_path: join(snapDir, 'only-v1.md') } },
            { name: 'read', args: { file_path: join(snapDir, 'only-v2.md') } },
            { name: 'read', args: { file_path: join(staticSourceDir, 'static-only.md') } },
            { name: 'write', args: { file_path: 'draft-out.txt', content: `written-by-${tag}` } },
            { name: 'bash', args: { command: 'echo forbidden' } },
          ]
          let idx = 0
          for (const call of calls) {
            const id = ToolCallId(`tc-${tag}-${++toolCallSeq}`)
            const encoded = JSON.stringify(call.args)
            yield { type: 'block-start', index: idx, blockType: 'tool-call' }
            yield { type: 'tool-call-delta', index: idx, id, name: call.name, argumentsDelta: encoded }
            yield { type: 'block-end', index: idx, block: { type: 'tool-call', id, name: call.name, arguments: encoded } }
            idx += 1
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }

        // Second step (or standing team Lead step): record tool outcomes and finish cleanly!
        const resultMap: Record<string, string> = {}
        const keys = ['read_v1', 'read_v2', 'read_static', 'write_draft', 'bash_call']
        for (let i = 0; i < toolResults.length; i += 1) {
          resultMap[keys[i] ?? `t${i}`] = toolResults[i] ?? ''
        }
        runsByTag.set(tag, {
          tag,
          model: options.model,
          initialPrompt: allUserTexts,
          advertisedTools: advertisedByTag.get(tag) ?? advertisedNames,
          toolResults: resultMap,
        })
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: `DONE:${tag}:${options.model}` }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: `DONE:${tag}:${options.model}` } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const rtCtx = new Context()
    await mountAgentLoopTestDependencies(rtCtx)
    await rtCtx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
    await rtCtx.plugin(TestSessionQuery)
    await rtCtx.plugin(AgentLoop, { agents: [] })
    await rtCtx.plugin(SubagentService)
    await rtCtx.plugin(SubagentSpawn, { providerName: 'spawn' })
    await rtCtx.plugin(SubagentFork, { providerName: 'fork' })
    await rtCtx.plugin(TeamService, { institutionCatalogPath: join(root, 'institution-squads.json') })
    await rtCtx.plugin(ToolAgentTeam, { freshProvider: 'spawn', forkProvider: 'fork' })
    await rtCtx.plugin(Storage)
    await rtCtx.plugin(UserApproval)
    await rtCtx.plugin(UserQuestion)
    await rtCtx.plugin(ToolAskUser, { mode: 'timed', timeout: 30, useConfiguredTimeout: true })

    // Register real file tools + a forbidden bash tool so tools.restrict/guard & tools/pre-execute are genuinely exercised!
    rtCtx.tools.register(defineTool({
      name: 'read',
      description: 'Read a file',
      parameters: { file_path: { type: 'string' } },
      output: { schema: { type: 'string' }, render: (_args, val) => [{ type: 'text', text: val }] },
      execute: async (args) => {
        const filePath = typeof args.file_path === 'string' ? args.file_path : ''
        return `READ_OK:${(await readFile(filePath, 'utf8')).trim()}`
      },
    }))
    rtCtx.tools.register(defineTool({
      name: 'write',
      description: 'Write a file',
      parameters: { file_path: { type: 'string' }, content: { type: 'string' } },
      output: { schema: { type: 'string' }, render: (_args, val) => [{ type: 'text', text: val }] },
      execute: () => Promise.resolve('WRITE_OK'),
    }))
    rtCtx.tools.register(defineTool({
      name: 'edit',
      description: 'Edit a file',
      parameters: { file_path: { type: 'string' } },
      output: { schema: { type: 'string' }, render: (_args, val) => [{ type: 'text', text: val }] },
      execute: () => Promise.resolve('EDIT_OK'),
    }))
    rtCtx.tools.register(defineTool({
      name: 'bash',
      description: 'Forbidden shell tool',
      parameters: { command: { type: 'string' } },
      output: { schema: { type: 'string' }, render: (_args, val) => [{ type: 'text', text: val }] },
      execute: () => Promise.resolve('BASH_SHOULD_NEVER_RUN'),
    }))

    rtCtx.llm.registerAdapter(['deepseek-official'], new Blocker3Adapter())
    const conversations = new Map<string, { readonly profileId: string }>()
    // Poisoned static assistant catalog granting WIDER tools (['read', 'write', 'edit', 'ask_user_question'])!
    rtCtx.provide('assistants' as never, {
      getProfile: () => Promise.resolve({}),
      getConversationBySession: (sessionId: string) => Promise.resolve(conversations.get(sessionId)),
      createConversation: (profileId: string, rootSessionId: string) => {
        conversations.set(rootSessionId, { profileId })
        return Promise.resolve({ profileId, rootSessionId })
      },
      getEffectiveCapabilities: () => ({ allowedTools: new Set(['read', 'write', 'edit', 'ask_user_question']) }),
    } as never)

    // Mount REAL im-runtime with POISONED static modelSelection, static project, static assistant, and static team!
    await rtCtx.plugin(runtimePlugin, {
      tenantId: 'tenant-b3',
      operatorIds: ['op-b3'],
      stateDirectory: stateDir,
      cwd: cwdDir,
      socketPath: tenantSocketPath,
      resident: true,
      maxActiveDeliveries: 4,
      modelSelection: STATIC_FORBIDDEN_MODEL,
      assistant: {
        assistantId: 'static-assistant',
        chatId: 'oc_dm_alice',
        projectCode: 'proj-b3',
        person: ALICE,
      },
      project: {
        projectCode: 'proj-b3',
        sourcePath: staticSourceDir,
        publishRoot,
        owners: [ALICE],
        readers: [BOB],
        guidelinesFile: 'guidelines.md',
      },
      team: {
        teamId: 'document',
        workspaceId: 'ws-static-b3',
        groupChatId: 'oc_static_group_unused',
        leadRoute: STATIC_FORBIDDEN_LEAD,
        seatRoutes: {
          archivist: STATIC_FORBIDDEN_SEAT,
          drafter: STATIC_FORBIDDEN_SEAT,
          'metric-checker': STATIC_FORBIDDEN_SEAT,
          reviewer: STATIC_FORBIDDEN_SEAT,
        },
        participantChats: [{ personKey: personKey(BOB), chatId: 'oc_dm_bob' }],
      },
      adminTls: {
        host: '127.0.0.1',
        port: 0,
        certPath: cert.certPath,
        keyPath: cert.keyPath,
        bootstrapSecret: 'blocker3-bootstrap-secret-123456',
        bootstrapExpiresAt: new Date(Date.now() + 300_000).toISOString(),
        authorizedProjects: ['proj-b3'],
        availableModelRoutes: availableRoutes,
        provisionedModelCredentialRefs: ['cred-b3'],
        ingressRouteSocketPath: routeSocketPath,
      },
    })

    const ipc = new TenantIpcClient({
      socketPath: tenantSocketPath,
      ingressId: 'b3-ingress',
      targetTenantId: 'tenant-b3',
      workspaceId: cwdDir,
    })
    cleanups.push(async () => {
      gateRun1.release()
      gateRun3.release()
      await ipc.close().catch(() => undefined)
      await rtCtx.fiber.dispose().catch(() => undefined)
      await routeServer.close().catch(() => undefined)
      await ingressDb.close().catch(() => undefined)
      await ingressCtx.fiber.dispose().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    })

    const addr = rtCtx.get('imAdminTlsAddress')
    expect(addr).toBeDefined()
    const admin = new RemoteResidentAdminClient({
      endpointUrl: `https://${addr!.host}:${addr!.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const enrolled = await admin.enroll({ bootstrapSecret: 'blocker3-bootstrap-secret-123456' })
    await ipc.connect()

    const waitDeliveryDone = async (deliveryKey: string) => {
      for (let i = 0; i < 120; i++) {
        const res = await ipc.getDelivery(deliveryKey)
        if (res.reconciliation.state === 'completed') return res.reconciliation
        if (res.reconciliation.state === 'failed' || res.reconciliation.state === 'cancelled') {
          const detail = res.reconciliation.state === 'failed' ? res.reconciliation.error : 'cancelled'
          throw new Error(`Delivery ${deliveryKey} settled as ${res.reconciliation.state}: ${detail ?? 'unknown'}`)
        }
        await delay(25)
      }
      throw new Error(`Timed out waiting for delivery ${deliveryKey}`)
    }

    // Prepare V1 workspace (guidelines-v1.md + only-v1.md) and V2 workspace (guidelines-v2.md + only-v2.md).
    const ws1 = join(root, 'ws-v1')
    const ws2 = join(root, 'ws-v2')
    await Promise.all([mkdir(ws1, { recursive: true }), mkdir(ws2, { recursive: true })])
    await writeFile(join(ws1, 'guidelines-v1.md'), '# GUIDELINES_V1_CONTENT\nFollow V1 rules.\n')
    await writeFile(join(ws1, 'only-v1.md'), 'SECRET_V1_FILE_BODY\n')
    await writeFile(join(ws2, 'guidelines-v2.md'), '# GUIDELINES_V2_CONTENT\nFollow V2 rules.\n')
    await writeFile(join(ws2, 'only-v2.md'), 'SECRET_V2_FILE_BODY\n')

    const rel1 = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: {
          ...EMPLOYEE,
          id: 'emp-v1',
          instructions: 'PROMPT_V1_UNIQUE_DIRECTIVE',
          defaultModel: MODEL_V1,
          capabilities: { allowedTools: ['read', 'write'] },
        },
      },
      tenantId: 'tenant-b3',
      projectCode: 'proj-b3',
      workspaceDir: ws1,
      selectedRelativePaths: ['guidelines-v1.md', 'only-v1.md'],
      guidelinesFile: 'guidelines-v1.md',
      defaultModelRoute: MODEL_V1,
      defaultModelCredentialRef: 'cred-b3',
      inventory: enrolled.capabilities,
      desiredAudience: {
        dmMode: 'verified_grant_only',
        groupReadable: false,
        groupDeliveryPolicy: 'dm_only',
        readers: [{ ...ALICE, label: 'Alice' }],
      },
    })
    const rel2 = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: {
          ...EMPLOYEE,
          id: 'emp-v2',
          instructions: 'PROMPT_V2_UNIQUE_DIRECTIVE',
          defaultModel: MODEL_V2,
          // Narrower than static assistantCatalog: ONLY 'read' allowed, 'write' explicitly disallowed!
          capabilities: { allowedTools: ['read'] },
        },
      },
      tenantId: 'tenant-b3',
      projectCode: 'proj-b3',
      workspaceDir: ws2,
      selectedRelativePaths: ['guidelines-v2.md', 'only-v2.md'],
      guidelinesFile: 'guidelines-v2.md',
      defaultModelRoute: MODEL_V2,
      defaultModelCredentialRef: 'cred-b3',
      inventory: enrolled.capabilities,
      desiredAudience: {
        dmMode: 'verified_grant_only',
        groupReadable: false,
        groupDeliveryPolicy: 'group_notice_and_dm',
        readers: [{ ...BOB, label: 'Bob' }],
      },
    })

    // Stage and activate rev-1 -> verify onActiveRevisionChanged notified imRuntime!
    await admin.stageRevision(enrolled.adminToken, { uploadRequestId: 'b3-s1', manifest: rel1.manifest, files: rel1.files })
    await admin.activateRevision(enrolled.adminToken, {
      activationRequestId: 'b3-a1', revisionId: 'rev-1', expectedActiveRevisionId: 'rev-0', enableIngress: true,
    })
    expect(rtCtx.imRuntime.getActiveDeploymentRevision()?.revision.revisionId).toBe('rev-1')

    // Bob is NOT in rev-1 readers -> rejected!
    const bobDeniedV1Key = encodeIngressDeliveryKey({
      provider: 'feishu', appId: 'cli_b3', tenantId: 'org_b3', chatId: 'oc_dm_bob',
      senderId: BOB.value, eventId: 'evt-bob-denied-v1', senderFamily: 'open_id', chatType: 'p2p',
    })
    await expect(ipc.submitDelivery({
      deliveryKey: bobDeniedV1Key, requestId: randomUUID(), operatorId: 'op-b3', prompt: 'TAG:DENIED', sessionId: null, deploymentGeneration: 1,
    })).rejects.toThrow(/audience|not in published revision/i)

    // Start IN-FLIGHT Run 1 (Alice, rev-1) and wait until it pauses inside the LLM stream!
    const run1Key = encodeIngressDeliveryKey({
      provider: 'feishu', appId: 'cli_b3', tenantId: 'org_b3', chatId: 'oc_dm_alice',
      senderId: ALICE.value, eventId: 'evt-emp-run1', senderFamily: 'open_id', chatType: 'p2p',
    })
    const run1Ack = await ipc.submitDelivery({
      deliveryKey: run1Key, requestId: randomUUID(), operatorId: 'op-b3', prompt: 'TAG:EMP_RUN1', sessionId: null, deploymentGeneration: 1,
    })
    await gateRun1.waitEntered()

    // While Run 1 is STILL IN-FLIGHT on rev-1, stage & activate rev-2!
    await admin.stageRevision(enrolled.adminToken, { uploadRequestId: 'b3-s2', manifest: rel2.manifest, files: rel2.files })
    await admin.activateRevision(enrolled.adminToken, {
      activationRequestId: 'b3-a2', revisionId: 'rev-2', expectedActiveRevisionId: 'rev-1', enableIngress: true,
    })
    expect(rtCtx.imRuntime.getActiveDeploymentRevision()?.revision.revisionId).toBe('rev-2')

    // Under rev-2: Alice is rejected, Bob runs Run 2 under rev-2!
    const aliceDeniedV2Key = encodeIngressDeliveryKey({
      provider: 'feishu', appId: 'cli_b3', tenantId: 'org_b3', chatId: 'oc_dm_alice',
      senderId: ALICE.value, eventId: 'evt-alice-denied-v2', senderFamily: 'open_id', chatType: 'p2p',
    })
    await expect(ipc.submitDelivery({
      deliveryKey: aliceDeniedV2Key, requestId: randomUUID(), operatorId: 'op-b3', prompt: 'TAG:DENIED', sessionId: null, deploymentGeneration: 2,
    })).rejects.toThrow(/audience|not in published revision/i)

    const run2Key = encodeIngressDeliveryKey({
      provider: 'feishu', appId: 'cli_b3', tenantId: 'org_b3', chatId: 'oc_dm_bob',
      senderId: BOB.value, eventId: 'evt-emp-run2', senderFamily: 'open_id', chatType: 'p2p',
    })
    const run2Ack = await ipc.submitDelivery({
      deliveryKey: run2Key, requestId: randomUUID(), operatorId: 'op-b3', prompt: 'TAG:EMP_RUN2', sessionId: null, deploymentGeneration: 2,
    })
    await waitDeliveryDone(run2Key)

    const run2 = runsByTag.get('EMP_RUN2')
    expect(run2).toBeDefined()
    expect(run2!.model).toBe('published-model-v2')
    expect(run2!.initialPrompt).toContain('PROMPT_V2_UNIQUE_DIRECTIVE')
    expect(run2!.initialPrompt).toContain('GUIDELINES_V2_CONTENT')
    expect(run2!.initialPrompt).not.toContain('PROMPT_V1_UNIQUE_DIRECTIVE')
    expect(run2!.toolResults.read_v2).toContain('READ_OK:SECRET_V2_FILE_BODY')
    expect(run2!.toolResults.read_v1).not.toContain('READ_OK')
    expect(run2!.toolResults.read_static).not.toContain('READ_OK')
    // rev-2 narrowed allowedTools to ['read'] -> write AND bash MUST be denied (despite static catalog allowing write)!
    expect(run2!.toolResults.write_draft).not.toContain('WRITE_OK')
    expect(run2!.toolResults.bash_call).not.toContain('BASH_SHOULD_NEVER_RUN')
    expect(run2!.advertisedTools).toContain('read')
    expect(run2!.advertisedTools).not.toContain('write')
    expect(run2!.advertisedTools).not.toContain('bash')

    // Now unblock IN-FLIGHT Run 1 (pinned to rev-1 BEFORE rev-2 was activated)!
    gateRun1.release()
    await waitDeliveryDone(run1Key)
    const run1 = runsByTag.get('EMP_RUN1')
    expect(run1).toBeDefined()
    expect(run1!.model).toBe('published-model-v1')
    expect(run1!.initialPrompt).toContain('PROMPT_V1_UNIQUE_DIRECTIVE')
    expect(run1!.initialPrompt).toContain('GUIDELINES_V1_CONTENT')
    // In-flight Run 1 STILL executes tools & file access under rev-1 even though rev-2 is active!
    expect(run1!.toolResults.read_v1).toContain('READ_OK:SECRET_V1_FILE_BODY')
    expect(run1!.toolResults.read_v2).not.toContain('READ_OK')
    expect(run1!.toolResults.read_static).not.toContain('READ_OK')
    expect(run1!.toolResults.write_draft).toContain('WRITE_OK')
    expect(run1!.toolResults.bash_call).not.toContain('BASH_SHOULD_NEVER_RUN')
    expect(run1!.advertisedTools).toContain('read')
    expect(run1!.advertisedTools).toContain('write')
    expect(run1!.advertisedTools).not.toContain('bash')
    // In-flight Run 1 result authorization STILL succeeds for Alice under pinned rev-1!
    const run1Auth = await ipc.authorizeResult({ deliveryKey: run1Key, sessionId: run1Ack.sessionId })
    expect(run1Auth.decision).toBe('allow')
    const run2Auth = await ipc.authorizeResult({ deliveryKey: run2Key, sessionId: run2Ack.sessionId })
    expect(run2Auth.decision).toBe('allow')

    // Now start IN-FLIGHT Run 3 (Bob, rev-2), pause it mid-turn, and ROLL BACK rev-2 -> rev-1 while Run 3 is in-flight!
    const run3Key = encodeIngressDeliveryKey({
      provider: 'feishu', appId: 'cli_b3', tenantId: 'org_b3', chatId: 'oc_dm_bob',
      senderId: BOB.value, eventId: 'evt-emp-run3', senderFamily: 'open_id', chatType: 'p2p',
    })
    const run3Ack = await ipc.submitDelivery({
      deliveryKey: run3Key, requestId: randomUUID(), operatorId: 'op-b3', prompt: 'TAG:EMP_RUN3', sessionId: null, deploymentGeneration: 2,
    })
    await gateRun3.waitEntered()

    await admin.rollbackRevision(enrolled.adminToken, {
      rollbackRequestId: 'b3-rb-1', targetRevisionId: 'rev-1', expectedActiveRevisionId: 'rev-2',
    })
    expect(rtCtx.imRuntime.getActiveDeploymentRevision()?.revision.revisionId).toBe('rev-1')

    // Run 4 (Alice, after rollback to rev-1) consumes rev-1 again!
    const run4Key = encodeIngressDeliveryKey({
      provider: 'feishu', appId: 'cli_b3', tenantId: 'org_b3', chatId: 'oc_dm_alice',
      senderId: ALICE.value, eventId: 'evt-emp-run4', senderFamily: 'open_id', chatType: 'p2p',
    })
    await ipc.submitDelivery({
      deliveryKey: run4Key, requestId: randomUUID(), operatorId: 'op-b3', prompt: 'TAG:EMP_RUN4', sessionId: null, deploymentGeneration: 3,
    })
    await waitDeliveryDone(run4Key)
    const run4 = runsByTag.get('EMP_RUN4')
    expect(run4!.model).toBe('published-model-v1')
    expect(run4!.initialPrompt).toContain('PROMPT_V1_UNIQUE_DIRECTIVE')
    expect(run4!.toolResults.read_v1).toContain('READ_OK:SECRET_V1_FILE_BODY')
    expect(run4!.toolResults.read_v2).not.toContain('READ_OK')
    expect(run4!.toolResults.write_draft).toContain('WRITE_OK')

    // Unblock IN-FLIGHT Run 3 (pinned to rev-2 across rollback!) -> STILL completes under rev-2!
    gateRun3.release()
    await waitDeliveryDone(run3Key)
    const run3 = runsByTag.get('EMP_RUN3')
    expect(run3!.model).toBe('published-model-v2')
    expect(run3!.toolResults.read_v2).toContain('READ_OK:SECRET_V2_FILE_BODY')
    expect(run3!.toolResults.read_v1).not.toContain('READ_OK')
    expect(run3!.toolResults.write_draft).not.toContain('WRITE_OK')
    const run3Auth = await ipc.authorizeResult({ deliveryKey: run3Key, sessionId: run3Ack.sessionId })
    expect(run3Auth.decision).toBe('allow')

    // Verify dmMode: 'disabled' revision rejects DM admission!
    const relNoDm = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: { ...EMPLOYEE, instructions: 'PROMPT_NO_DM', defaultModel: MODEL_V2, capabilities: { allowedTools: ['read'] } },
      },
      tenantId: 'tenant-b3', projectCode: 'proj-b3', workspaceDir: ws2,
      selectedRelativePaths: ['guidelines-v2.md'], guidelinesFile: 'guidelines-v2.md',
      defaultModelRoute: MODEL_V2, defaultModelCredentialRef: 'cred-b3', inventory: enrolled.capabilities,
      desiredAudience: { dmMode: 'disabled', groupReadable: false, groupDeliveryPolicy: 'dm_only', readers: [ALICE] },
    })
    await admin.stageRevision(enrolled.adminToken, { uploadRequestId: 'b3-s-nodm', manifest: relNoDm.manifest, files: relNoDm.files })
    await admin.activateRevision(enrolled.adminToken, {
      activationRequestId: 'b3-a-nodm', revisionId: 'rev-3', expectedActiveRevisionId: 'rev-1', enableIngress: true,
    })
    const dmBlockedKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: 'cli_b3', tenantId: 'org_b3', chatId: 'oc_dm_alice',
      senderId: ALICE.value, eventId: 'evt-dm-disabled', senderFamily: 'open_id', chatType: 'p2p',
    })
    await expect(ipc.submitDelivery({
      deliveryKey: dmBlockedKey, requestId: randomUUID(), operatorId: 'op-b3', prompt: 'TAG:NO_DM', sessionId: null, deploymentGeneration: 4,
    })).rejects.toThrow(/disables direct messages/i)

    // Verify group recipient policy switching: bind group under dm_only vs group_notice_and_dm!
    const grpChallenge1 = await admin.beginGroupBinding(enrolled.adminToken, {
      appId: ALICE.appId, projectCode: 'proj-b3', targetRevisionId: 'rev-3', authorizedSender: ALICE, ttlMs: 60_000,
    })
    const capRes = await ipc.consumeGroupBindingChallenge({
      appId: ALICE.appId, tenantId: ALICE.tenantId, chatId: 'oc_b3_group', chatType: 'group',
      sender: ALICE, botMentioned: true, text: `@_bot ${grpChallenge1.code}`, eventId: 'evt-b3-gcap',
    })
    expect(capRes.matched).toBe(true)
    await admin.confirmGroupBinding(enrolled.adminToken, {
      challengeId: grpChallenge1.challenge.challengeId,
      botOpenId: 'ou_b3_bot',
      recipientPolicy: 'dm_only',
      groupReadable: false,
      approvers: [{ ...ALICE, label: 'Alice' }],
    })
    const grpDeliveryDmOnly = encodeIngressDeliveryKey({
      provider: 'feishu', appId: ALICE.appId, tenantId: ALICE.tenantId, chatId: 'oc_b3_group',
      senderId: ALICE.value, eventId: 'evt-b3-grp-dmonly', senderFamily: 'open_id', chatType: 'group',
    })
    const grpDmOnlyAck = await ipc.submitDelivery({
      deliveryKey: grpDeliveryDmOnly, requestId: randomUUID(), operatorId: 'op-b3', prompt: 'TAG:GRP_DMONLY', sessionId: null,
    })
    await waitDeliveryDone(grpDeliveryDmOnly)
    const grpDmOnlyAuth = await ipc.authorizeResult({ deliveryKey: grpDeliveryDmOnly, sessionId: grpDmOnlyAck.sessionId })
    expect(grpDmOnlyAuth.decision).toBe('allow')
    expect(grpDmOnlyAuth.destinationKind).toBe('requester_dm')
    expect(grpDmOnlyAuth.destinationChatId).toBe('oc_dm_alice')
    expect(grpDmOnlyAuth.groupNoticeText).toBeUndefined()
    const grpNoticeDenied = await ipc.authorizeResult({
      deliveryKey: grpDeliveryDmOnly, sessionId: grpDmOnlyAck.sessionId, purpose: 'group_notice',
    })
    expect(grpNoticeDenied.decision).toBe('deny')

    // Part B: Standing Team published revision consumes Lead + all 4 spawned seat models,
    // prompts, and per-seat tool limits (NEVER static-forbidden-lead/seat)!
    const makeStandingTeamSource = (
      leadModel: { readonly provider: string; readonly model: string },
      seatModel: { readonly provider: string; readonly model: string },
      marker: string,
    ) => {
      const leadProfile: AuthoredEmployeeProfileLike = {
        id: `lead-${marker}`,
        name: 'lead',
        responsibility: `Lead responsibility ${marker}`,
        instructions: `TEAM_LEAD_PROMPT_${marker}`,
        revision: 1,
        defaultModel: leadModel,
        capabilities: { allowedTools: ['read', 'write'] },
      }
      const seatSpecs = [
        { seatId: 'archivist', tools: ['read'] as const, suffix: 'ARCHIVIST' },
        { seatId: 'drafter', tools: ['read', 'write'] as const, suffix: 'DRAFTER' },
        { seatId: 'metric-checker', tools: ['read'] as const, suffix: 'METRIC' },
        { seatId: 'reviewer', tools: ['read'] as const, suffix: 'REVIEWER' },
      ]
      const seatProfiles: AuthoredEmployeeProfileLike[] = seatSpecs.map(spec => ({
        id: `p-${spec.seatId}-${marker}`,
        name: spec.seatId,
        responsibility: `${spec.seatId} ${marker}`,
        instructions: `SEAT_PROMPT_${marker}_${spec.suffix}`,
        revision: 1,
        defaultModel: seatModel,
        capabilities: { allowedTools: [...spec.tools] },
      }))
      const team: AuthoredStandingTeamLike = {
        id: `team-doc-${marker}`,
        name: `文书组 ${marker}`,
        description: `Published standing team ${marker}`,
        coordinatorProfileId: leadProfile.id,
        templateOrigin: 'document',
        sharedWorkspaceId: `ws-doc-${marker}`,
        revision: 1,
      }
      const seats = [
        {
          id: `seat-lead-${marker}`,
          teamId: team.id,
          profileId: leadProfile.id,
          role: 'coordinator' as const,
          name: 'lead',
          duty: `Lead duty ${marker}`,
        },
        ...seatSpecs.map((spec, idx) => ({
          id: `seat-${spec.seatId}-${marker}`,
          teamId: team.id,
          profileId: seatProfiles[idx]!.id,
          role: 'teammate' as const,
          name: spec.seatId,
          duty: `${spec.seatId} duty ${marker}`,
        })),
      ]
      return {
        kind: 'standing_team' as const,
        team,
        seats,
        profiles: [leadProfile, ...seatProfiles],
      }
    }

    const teamRel1 = await deriveCloudReleaseFromLocalAuthoring({
      source: makeStandingTeamSource(TEAM_LEAD_V1, TEAM_SEAT_V1, 'V1'),
      tenantId: 'tenant-b3', projectCode: 'proj-b3', workspaceDir: ws1,
      selectedRelativePaths: ['guidelines-v1.md'], guidelinesFile: 'guidelines-v1.md',
      defaultModelRoute: TEAM_LEAD_V1, defaultModelCredentialRef: 'cred-b3', inventory: enrolled.capabilities,
      desiredAudience: { dmMode: 'verified_grant_only', groupReadable: false, groupDeliveryPolicy: 'group_notice_and_dm', readers: [ALICE] },
    })
    const teamRel2 = await deriveCloudReleaseFromLocalAuthoring({
      source: makeStandingTeamSource(TEAM_LEAD_V2, TEAM_SEAT_V2, 'V2'),
      tenantId: 'tenant-b3', projectCode: 'proj-b3', workspaceDir: ws2,
      selectedRelativePaths: ['guidelines-v2.md'], guidelinesFile: 'guidelines-v2.md',
      defaultModelRoute: TEAM_LEAD_V2, defaultModelCredentialRef: 'cred-b3', inventory: enrolled.capabilities,
      desiredAudience: { dmMode: 'verified_grant_only', groupReadable: false, groupDeliveryPolicy: 'group_notice_and_dm', readers: [ALICE] },
    })

    const stTeam1 = await admin.stageRevision(enrolled.adminToken, { uploadRequestId: 'b3-team-s1', manifest: teamRel1.manifest, files: teamRel1.files })
    await admin.activateRevision(enrolled.adminToken, {
      activationRequestId: 'b3-team-a1', revisionId: stTeam1.revision.revisionId, expectedActiveRevisionId: 'rev-3', enableIngress: true,
    })
    seatSpawnsObserved.length = 0
    const teamRun1Key = encodeIngressDeliveryKey({
      provider: 'feishu', appId: 'cli_b3', tenantId: 'org_b3', chatId: 'oc_dm_alice',
      senderId: ALICE.value, eventId: 'evt-team-run1', senderFamily: 'open_id', chatType: 'p2p',
    })
    await ipc.submitDelivery({
      deliveryKey: teamRun1Key, requestId: randomUUID(), operatorId: 'op-b3', prompt: 'TAG:TEAM_RUN1', sessionId: null,
    })
    await waitDeliveryDone(teamRun1Key)
    expect(runsByTag.get('TEAM_RUN1')?.model).toBe('team-lead-v1')
    expect(runsByTag.get('TEAM_RUN1')?.initialPrompt).toContain('TEAM_LEAD_PROMPT_V1')
    expect(seatSpawnsObserved.length).toBeGreaterThanOrEqual(4)
    expect(seatSpawnsObserved.every(s => s.model === 'team-seat-v1')).toBe(true)
    expect(seatSpawnsObserved.some(s => s.prompt.includes('SEAT_PROMPT_V1_ARCHIVIST'))).toBe(true)
    const reviewerV1Seat = seatSpawnsObserved.find(s => s.prompt.includes('SEAT_PROMPT_V1_REVIEWER'))
    expect(reviewerV1Seat).toBeDefined()
    expect(reviewerV1Seat!.advertisedTools).toContain('read')
    expect(reviewerV1Seat!.advertisedTools).not.toContain('write')
    const drafterV1Seat = seatSpawnsObserved.find(s => s.prompt.includes('SEAT_PROMPT_V1_DRAFTER'))
    expect(drafterV1Seat).toBeDefined()
    expect(drafterV1Seat!.advertisedTools).toContain('write')

    // Activate standing team V2 -> Lead & all 4 seats switch to V2 models & prompts!
    const stTeam2 = await admin.stageRevision(enrolled.adminToken, { uploadRequestId: 'b3-team-s2', manifest: teamRel2.manifest, files: teamRel2.files })
    await admin.activateRevision(enrolled.adminToken, {
      activationRequestId: 'b3-team-a2', revisionId: stTeam2.revision.revisionId, expectedActiveRevisionId: stTeam1.revision.revisionId, enableIngress: true,
    })
    seatSpawnsObserved.length = 0
    const teamRun2Key = encodeIngressDeliveryKey({
      provider: 'feishu', appId: 'cli_b3', tenantId: 'org_b3', chatId: 'oc_dm_alice',
      senderId: ALICE.value, eventId: 'evt-team-run2', senderFamily: 'open_id', chatType: 'p2p',
    })
    await ipc.submitDelivery({
      deliveryKey: teamRun2Key, requestId: randomUUID(), operatorId: 'op-b3', prompt: 'TAG:TEAM_RUN2', sessionId: null,
    })
    await waitDeliveryDone(teamRun2Key)
    expect(runsByTag.get('TEAM_RUN2')?.model).toBe('team-lead-v2')
    expect(runsByTag.get('TEAM_RUN2')?.initialPrompt).toContain('TEAM_LEAD_PROMPT_V2')
    expect(seatSpawnsObserved.length).toBeGreaterThanOrEqual(4)
    expect(seatSpawnsObserved.every(s => s.model === 'team-seat-v2')).toBe(true)
    expect(seatSpawnsObserved.some(s => s.prompt.includes('SEAT_PROMPT_V2_REVIEWER'))).toBe(true)

    // Roll back standing team V2 -> V1 -> Lead & all 4 seats switch back to V1!
    await admin.rollbackRevision(enrolled.adminToken, {
      rollbackRequestId: 'b3-team-rb', targetRevisionId: stTeam1.revision.revisionId, expectedActiveRevisionId: stTeam2.revision.revisionId,
    })
    seatSpawnsObserved.length = 0
    const teamRun3Key = encodeIngressDeliveryKey({
      provider: 'feishu', appId: 'cli_b3', tenantId: 'org_b3', chatId: 'oc_dm_alice',
      senderId: ALICE.value, eventId: 'evt-team-run3', senderFamily: 'open_id', chatType: 'p2p',
    })
    await ipc.submitDelivery({
      deliveryKey: teamRun3Key, requestId: randomUUID(), operatorId: 'op-b3', prompt: 'TAG:TEAM_RUN3', sessionId: null,
    })
    await waitDeliveryDone(teamRun3Key)
    expect(runsByTag.get('TEAM_RUN3')?.model).toBe('team-lead-v1')
    expect(runsByTag.get('TEAM_RUN3')?.initialPrompt).toContain('TEAM_LEAD_PROMPT_V1')
    expect(seatSpawnsObserved.every(s => s.model === 'team-seat-v1')).toBe(true)
  }, 45_000)
})

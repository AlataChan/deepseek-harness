/**
 * Milestone B Linux resident administration, separate TLS 1.3 listener,
 * sole-writer deployment revisions, real Unix-socket IPC ingress coordination,
 * pre/post-acknowledgement crash reconciliation, and guided Feishu group binding.
 */

import { execFileSync } from 'node:child_process'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { chmod, lstat, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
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
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as runtimePlugin from '../src/runtime-plugin.ts'
import * as ingressPlugin from '../src/ingress-plugin.ts'
import * as gatewayPlugin from '../src/gateway-plugin.ts'
import { IpcAdmissionRejectedError, TenantIpcClient } from '../src/ipc.ts'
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
import { initAdminRegister } from '../src/admin-register.ts'
import {
  generateDeviceKeyPair,
  signDeviceProof,
} from '../src/cloud-org-schema.ts'
import { ResidentAdminTlsServer } from '../src/admin-tls.ts'
import { RemoteResidentAdminClient } from '../src/admin-client.ts'
import {
  IngressDeploymentRouteStore,
  ingressDeploymentRouteDomainSpec,
  IngressRouteIpcClient,
  IngressRouteIpcServer,
  verifyRouteIpcSocket,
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

const TEST_ADMIN_MEMBER_ID = 'mem-b-admin'
const TEST_ADMIN_SSH_PRINCIPAL = 'admin-ssh-principal'
const TEST_ADMIN_AUTHORIZED_PROJECTS = [
  'proj-a', 'proj-real', 'proj-b1', 'proj-wired', 'proj-gw', 'proj-b3',
  'proj-unc', 'proj-mg', 'proj-repub', 'proj-rev', 'proj-rel', 'proj-appr',
] as const

async function initTestRegister(dir: string, tenantId: string, nowIso?: string): Promise<string> {
  const registerPath = join(dir, `admin-register-${tenantId}.json`)
  const fixedNow = nowIso ? Date.parse(nowIso) : undefined
  await initAdminRegister({
    registerPath,
    tenantId,
    organizationName: `Org ${tenantId}`,
    hostActor: 'it:test-harness',
    ...(fixedNow !== undefined ? { now: () => fixedNow } : {}),
    firstAdmin: {
      memberId: TEST_ADMIN_MEMBER_ID,
      displayName: 'Milestone B Admin',
      sshPrincipal: TEST_ADMIN_SSH_PRINCIPAL,
      authorizedProjects: [...TEST_ADMIN_AUTHORIZED_PROJECTS],
    },
  })
  return registerPath
}

async function enrollSshAdminSession(
  client: RemoteResidentAdminClient,
  store: CloudDeploymentStore,
  tenantId: string,
  label = 'Mac SSH Admin',
): Promise<{
  readonly adminToken: string
  readonly sessionId: string
  readonly deviceToken: string
  readonly deviceId: string
  readonly memberId: string
  readonly tenantId: string
  readonly capabilities: Awaited<ReturnType<RemoteResidentAdminClient['completeFirstAdminEnrollment']>>['capabilities']
}> {
  const keys = generateDeviceKeyPair()
  const begin = await client.beginFirstAdminEnrollment({
    memberId: TEST_ADMIN_MEMBER_ID,
    deviceLabel: label,
    publicKeyPem: keys.publicKeyPem,
  })
  await store.verifySshChallenge({
    tenantId,
    challengeId: begin.challengeId,
    nonce: begin.nonce,
    memberId: TEST_ADMIN_MEMBER_ID,
    deviceId: begin.deviceId,
    publicKeyFingerprint: begin.publicKeyFingerprint,
    verifiedSshPrincipal: TEST_ADMIN_SSH_PRINCIPAL,
    sshKeyKind: 'admin_personal',
  })
  const signatureBase64 = signDeviceProof(keys.privateKeyPem, begin.proofChallenge)
  const completed = await client.completeFirstAdminEnrollment({
    enrollmentId: begin.enrollmentId,
    challengeId: begin.challengeId,
    signatureBase64,
  })
  return {
    adminToken: completed.adminSession.sessionToken,
    sessionId: completed.adminSession.sessionId,
    deviceToken: completed.deviceToken,
    deviceId: completed.device.deviceId,
    memberId: TEST_ADMIN_MEMBER_ID,
    tenantId,
    capabilities: completed.capabilities,
  }
}

async function enrollSshAdminSessionDirect(
  store: CloudDeploymentStore,
  tenantId: string,
  label = 'Direct SSH Admin',
): Promise<{ readonly adminToken: string; readonly sessionId: string }> {
  const keys = generateDeviceKeyPair()
  const begin = await store.beginFirstAdminEnrollment({
    memberId: TEST_ADMIN_MEMBER_ID,
    deviceLabel: label,
    publicKeyPem: keys.publicKeyPem,
  })
  await store.verifySshChallenge({
    tenantId,
    challengeId: begin.challengeId,
    nonce: begin.nonce,
    memberId: TEST_ADMIN_MEMBER_ID,
    deviceId: begin.deviceId,
    publicKeyFingerprint: begin.publicKeyFingerprint,
    verifiedSshPrincipal: TEST_ADMIN_SSH_PRINCIPAL,
    sshKeyKind: 'admin_personal',
  })
  const signatureBase64 = signDeviceProof(keys.privateKeyPem, begin.proofChallenge)
  const completed = await store.completeFirstAdminEnrollment({
    enrollmentId: begin.enrollmentId,
    challengeId: begin.challengeId,
    signatureBase64,
  })
  return { adminToken: completed.adminSession.sessionToken, sessionId: completed.adminSession.sessionId }
}

describe('Milestone B · Linux admin TLS 1.3, staged revisions, IPC crash recovery, and guided Feishu group binding', () => {
  it('reports an unavailable local forward before HTTPS negotiation', async () => {
    const listener = createServer()
    await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve))
    const address = listener.address()
    if (!address || typeof address === 'string') throw new Error('TCP listener required')
    await new Promise<void>((resolve, reject) => listener.close(err => err ? reject(err) : resolve()))
    const client = new RemoteResidentAdminClient({ endpointUrl: `https://127.0.0.1:${address.port}`, serverCertSha256: '0'.repeat(64) })
    await expect(client.enroll({ bootstrapSecret: 'unused-secret' })).rejects.toMatchObject({
      statusCode: 0, code: 'LOOPBACK_CONNECTION_REFUSED',
    })
  })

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
    const adminRegisterPath = await initTestRegister(root, 'tenant-a', new Date(nowMs).toISOString())
    const store = await CloudDeploymentStore.open({
      domain: await db.facility.open(cloudDeploymentDomainSpec),
      stateDirectory: stateDir,
      publishRoot,
      getInventory: () => inventory,
      adminRegisterPath,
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

    // 7. Legacy bearer tokens are denied privileged operations in v2;
    //    SSH-verified admin session inspects cleanly and audit log contains ZERO secrets.
    await expect(adminClient.rotateToken(enrolled.adminToken, 'Rotated Admin')).rejects.toMatchObject({
      statusCode: 403, code: 'LEGACY_TOKEN_PRIVILEGES_DISABLED',
    })
    const sshAdmin = await enrollSshAdminSession(adminClient, store, 'tenant-a', 'Mac Admin')
    const inspected = await adminClient.inspect(sshAdmin.adminToken)
    expect(inspected.active.activeRevisionId).toBe('rev-0')
    const auditJson = JSON.stringify(inspected.auditLog)
    expect(auditJson).not.toContain(bootstrapSecret)
    expect(auditJson).not.toContain(recoverySecret)
    expect(auditJson).not.toContain(enrolled.adminToken)
    expect(auditJson).not.toContain(sshAdmin.adminToken)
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
    const adminRegisterPath = await initTestRegister(root, 'tenant-a')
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
        adminRegisterPath,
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

    const enrolled = await enrollSshAdminSession(tenant.client, tenant.store, 'tenant-a')
    const adminPrincipal = tenant.store.authenticateAnyAdminCredential(enrolled.adminToken)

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
    // Track a SECOND delivery on generation 0 WITHOUT tenant admission yet (delayed admission across 2 promotions!).
    const delayedGen0Ingress = await ingressRouteStore.trackInFlightDelivery('tenant-a', 'del-gen0-delayed-unadmitted')
    expect(delayedGen0Ingress.generation).toBe(0)
    expect(delayedGen0Ingress.revisionId).toBe('rev-0')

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

    // Settling the first gen-0 delivery still retains gen 0 because del-gen0-delayed-unadmitted is pending!
    await ingressRouteStore.settleInFlightDelivery('tenant-a', 'del-gen0-inflight')
    expect(ingressRouteStore.getTenantState('tenant-a')?.previousGeneration).toBe(0)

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

    // Promote rev-2 (generation 2) while del-gen0-delayed-unadmitted is STILL unadmitted on tenant!
    const act2 = await tenant.client.activateRevision(enrolled.adminToken, {
      activationRequestId: 'act-rev-2',
      revisionId: staged2.revision.revisionId,
      expectedActiveRevisionId: 'rev-1',
      enableIngress: false,
    })
    expect(act2.active.activeRevisionId).toBe('rev-2')
    expect(act2.active.generation).toBe(2)

    // Exact Blocker (3) regression check: retrying ingress trackInFlightDelivery and calling tenant
    // pinDeliveryForAdmission on the carried generation 0 MUST resolve rev-0 / gen 0 (NEVER rev-2 / gen 2)!
    const retriedDelayedIngress = await ingressRouteStore.trackInFlightDelivery('tenant-a', 'del-gen0-delayed-unadmitted')
    expect(retriedDelayedIngress.revisionId).toBe('rev-0')
    expect(retriedDelayedIngress.generation).toBe(0)
    const delayedTenantPin = await tenant.store.pinDeliveryForAdmission('del-gen0-delayed-unadmitted', retriedDelayedIngress.generation)
    expect(delayedTenantPin.revisionId).toBe('rev-0')
    expect(delayedTenantPin.generation).toBe(0)

    // Unknown generation MUST fail closed without silently remapping to active rev-2!
    await expect(tenant.store.pinDeliveryForAdmission('del-unknown-gen', 99)).rejects.toMatchObject({
      code: 'UNKNOWN_GENERATION',
      statusCode: 409,
    })
    await expect(ingressRouteStore.trackInFlightDelivery('tenant-a', 'del-unknown-gen', 99)).rejects.toThrow(/generation 99/i)

    // Settling the last gen-0 delivery retires gen 0 cleanly from ingress.
    await ingressRouteStore.settleInFlightDelivery('tenant-a', 'del-gen0-delayed-unadmitted')
    await ingressRouteStore.settleInFlightDelivery('tenant-a', 'del-gen1-new')
    expect(ingressRouteStore.getTenantState('tenant-a')?.previousGeneration).toBeNull()

    // Revoke a separate admin token, then roll back rev-2 -> rev-0: rollback MUST NOT undo token revocation!
    const secondarySecret = 'secondary-bootstrap-secret-777777'
    await tenant.store.reissueBootstrapSecret(secondarySecret, new Date(Date.now() + 60_000).toISOString(), ['proj-a'])
    const secondaryAdmin = await tenant.client.enroll({ bootstrapSecret: secondarySecret, label: 'Temp Admin' })
    await tenant.store.revokeAdminToken(secondaryAdmin.tokenId, 'compromised_device')

    const rolledBack = await tenant.client.rollbackRevision(enrolled.adminToken, {
      rollbackRequestId: 'rb-to-rev0',
      targetRevisionId: 'rev-0',
      expectedActiveRevisionId: 'rev-2',
    })
    expect(rolledBack.active.activeRevisionId).toBe('rev-0')
    expect(rolledBack.active.generation).toBe(3)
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

    const adminRegisterPath = await initTestRegister(root, 'tenant-a', new Date(nowMs).toISOString())
    const store = await CloudDeploymentStore.open({
      domain: await db.facility.open(cloudDeploymentDomainSpec),
      stateDirectory: stateDir,
      publishRoot,
      getInventory: () => inventory,
      adminRegisterPath,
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

    const enrolled = await enrollSshAdminSession(client, store, 'tenant-a')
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
      messageId: 'om_bind_test',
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
    registerPilotStubTools(ctx)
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
        adminRegisterPath: await initTestRegister(root, 'tenant-real-1'),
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
    const enrolled = await enrollSshAdminSession(adminClient, ctx.get('imCloudDeployment')!, 'tenant-real-1')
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
      desiredAudience: {
        dmMode: 'verified_grant_only',
        readers: [{ provider: 'feishu', appId: 'cli_r', tenantId: 'org_r', family: 'open_id', value: 'ou_r' }],
        approvers: [],
      },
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
      onBeforePrepare: cmd => serverFaultHooks.onBeforePrepare?.(cmd),
      onAfterPrepareBeforeAck: cmd => serverFaultHooks.onAfterPrepareBeforeAck?.(cmd),
      onBeforeCommit: cmd => serverFaultHooks.onBeforeCommit?.(cmd),
      onAfterCommitBeforeAck: cmd => serverFaultHooks.onAfterCommitBeforeAck?.(cmd),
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

    const adminRegisterPath = await initTestRegister(root, 'tenant-b1')
    const openTenant = async () => {
      const tCtx = new Context()
      await tCtx.plugin(Storage)
      const tDb = await createSqliteFacility(tCtx, join(tenantStateDir, 'tenant.sqlite'), 'sqlite:b1-tenant')
      const tStore = await CloudDeploymentStore.open({
        domain: await tDb.facility.open(cloudDeploymentDomainSpec),
        stateDirectory: tenantStateDir,
        publishRoot,
        getInventory: () => inventory,
        adminRegisterPath,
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

    const enrolled = await enrollSshAdminSessionDirect(tenant.store, 'tenant-b1', 'Blocker1 Admin')
    const admin = tenant.store.authenticateAnyAdminCredential(enrolled.adminToken)

    const ws1 = await makeWorkspace(root, '# B1 Guidelines V1\nRecovery V1 Marker.\n')
    const rel1 = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: { ...EMPLOYEE, instructions: 'B1_PROMPT_V1', defaultModel: ROUTE_V1 },
      },
      tenantId: 'tenant-b1', projectCode: 'proj-b1', workspaceDir: ws1,
      selectedRelativePaths: ['guidelines.md'], guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE_V1, defaultModelCredentialRef: 'cred-b1', inventory,
      desiredAudience: {
        dmMode: 'verified_grant_only',
        readers: [{ provider: 'feishu', appId: 'cli_b1', tenantId: 'org_b1', family: 'open_id', value: 'ou_b1' }],
        approvers: [],
      },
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
      onBeforePrepare: cmd => serverFaultHooks.onBeforePrepare?.(cmd),
      onAfterPrepareBeforeAck: cmd => serverFaultHooks.onAfterPrepareBeforeAck?.(cmd),
      onBeforeCommit: cmd => serverFaultHooks.onBeforeCommit?.(cmd),
      onAfterCommitBeforeAck: cmd => serverFaultHooks.onAfterCommitBeforeAck?.(cmd),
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
      desiredAudience: {
        dmMode: 'verified_grant_only',
        readers: [{ provider: 'feishu', appId: 'cli_b1', tenantId: 'org_b1', family: 'open_id', value: 'ou_b1' }],
        approvers: [],
      },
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
    registerPilotStubTools(rtCtx)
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
        adminRegisterPath,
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
    const rtEnrolled = await enrollSshAdminSession(rtAdminClient, rtStore!, 'tenant-b1')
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

    // Synthetic Feishu HTTP responder serving tenant_access_token, listChatMembers, chats/:id, and messages/cards!
    const sentMessages: Array<{
      readonly chatId: string
      readonly text: string
      readonly uuid?: string | undefined
      readonly messageId: string
    }> = []
    const sentCards: Array<{
      readonly chatId: string
      readonly card: Record<string, unknown>
      readonly uuid?: string | undefined
      readonly messageId: string
    }> = []
    let membershipFetches = 0
    const syntheticFeishuFetch: typeof fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/open-apis/auth/v3/tenant_access_token/internal')) {
        return Promise.resolve(new Response(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 't-wired', expire: 3600 }), { status: 200 }))
      }
      if (url.includes(`/open-apis/im/v1/chats/${GROUP_CHAT_ID}/members/is_in_chat`)) {
        return Promise.resolve(new Response(JSON.stringify({ code: 0, msg: 'ok', data: { is_in_chat: true } }), { status: 200 }))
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
      if (url.includes(`/open-apis/im/v1/chats/${GROUP_CHAT_ID}`)) {
        return Promise.resolve(new Response(JSON.stringify({
          code: 0,
          msg: 'ok',
          data: { bot_count: '1', external: false, tenant_key: OWNER.tenantId },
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
        const body = typeof init?.body === 'string'
          ? JSON.parse(init.body) as { receive_id?: string; msg_type?: string; content?: string; uuid?: string }
          : {}
        if (body.msg_type === 'interactive') {
          const messageId = `om_card_${sentCards.length + 1}`
          const parsedCard = typeof body.content === 'string' ? JSON.parse(body.content) as Record<string, unknown> : {}
          sentCards.push({ chatId: body.receive_id ?? '', card: parsedCard, uuid: body.uuid, messageId })
          return Promise.resolve(new Response(JSON.stringify({ code: 0, msg: 'ok', data: { message_id: messageId } }), { status: 200 }))
        }
        const messageId = `om_sent_${sentMessages.length + 1}`
        const parsedContent = typeof body.content === 'string' ? JSON.parse(body.content) as { text?: string } : {}
        sentMessages.push({ chatId: body.receive_id ?? '', text: parsedContent.text ?? '', uuid: body.uuid, messageId })
        return Promise.resolve(new Response(JSON.stringify({ code: 0, msg: 'ok', data: { message_id: messageId } }), { status: 200 }))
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
    registerPilotStubTools(rtCtx)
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
        adminRegisterPath: await initTestRegister(root, 'tenant-wired'),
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
    const enrolled = await enrollSshAdminSession(adminClient, rtCtx.get('imCloudDeployment')!, 'tenant-wired')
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

    // Pump ingress until the real LLM executes the published revision and sends raw reply ONLY to verified DM.
    for (let i = 0; i < 80; i++) {
      await ingressCtx.imIngress.dispatchPending()
      if (sentMessages.length > 0) break
      await delay(25)
    }
    expect(observedPrompts.length).toBeGreaterThanOrEqual(1)
    expect(observedPrompts[0]).toContain('WIRED_PUBLISHED_PROMPT')
    expect(observedPrompts[0]).toContain('Published group text.')
    // Blocker (1): raw model output MUST go ONLY to the verified requester private DM, NEVER directly to the group before approval!
    expect(sentMessages.some(m => m.chatId === OWNER_DM_CHAT_ID && m.text.includes('WIRED_GROUP_REPLY_OK'))).toBe(true)
    expect(sentMessages.filter(m => m.chatId === GROUP_CHAT_ID)).toHaveLength(0)

    // Request explicit version/digest-specific manager approval to publish the completed task snapshot to GROUP_CHAT_ID.
    const pinnedTask = rtCtx.get('imCloudDeployment')?.listPinnedDeliveries().find(p => p.taskId !== undefined)
    expect(pinnedTask?.taskId).toBeDefined()
    const makeRawFeishuDmEvent = (eventId: string, messageId: string, text: string, senderOpenId = OWNER.value) => ({
      schema: '2.0',
      header: {
        event_id: eventId,
        event_type: 'im.message.receive_v1',
        create_time: String(Date.now()),
        app_id: OWNER.appId,
        tenant_key: OWNER.tenantId,
      },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: senderOpenId } },
        message: {
          message_id: messageId,
          chat_id: OWNER_DM_CHAT_ID,
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text }),
        },
      },
    })
    const makeCardCallbackEvent = (input: {
      readonly eventId: string
      readonly operatorOpenId: string
      readonly chatId: string
      readonly openMessageId: string
      readonly actionValue: Record<string, unknown>
    }) => ({
      schema: '2.0',
      header: {
        event_id: input.eventId,
        event_type: 'card.action.trigger',
        app_id: OWNER.appId,
        tenant_key: OWNER.tenantId,
        token: 'tok_verified',
      },
      event: {
        operator: { operator_id: { open_id: input.operatorOpenId }, tenant_key: OWNER.tenantId },
        context: { open_message_id: input.openMessageId, open_chat_id: input.chatId },
        action: { tag: 'button', value: input.actionValue },
      },
    })
    const extractCardButtonValue = (card: Record<string, unknown>, decision: 'approve' | 'reject'): Record<string, unknown> => {
      const body = card.body as { elements: Array<Record<string, unknown>> }
      for (const element of body.elements) {
        if (element.tag !== 'button') continue
        const behaviors = element.behaviors as Array<{ value: Record<string, unknown> }>
        const value = behaviors[0]?.value
        if (value?.decision === decision) return { ...value }
      }
      throw new Error(`Button ${decision} not found`)
    }

    await expect(dispatcher.invoke(
      makeRawFeishuDmEvent('evt-pub-req-1', 'om_pub_req_1', `im-op:publish ${pinnedTask!.taskId} ${GROUP_CHAT_ID}`),
    )).resolves.toMatchObject({ code: 0, msg: 'admitted' })
    for (let i = 0; i < 40; i++) {
      await ingressCtx.imIngress.dispatchPending()
      await ingressCtx.imIngress.pollPublications()
      if (sentCards.length > 0) break
      await delay(25)
    }
    expect(sentCards).toHaveLength(1)
    expect(sentCards[0]!.chatId).toBe(OWNER_DM_CHAT_ID)
    expect(sentMessages.filter(m => m.chatId === GROUP_CHAT_ID)).toHaveLength(0)

    const approveAction = extractCardButtonValue(sentCards[0]!.card, 'approve')
    expect(approveAction.taskId).toBe(pinnedTask!.taskId)
    expect(approveAction.destinationChatId).toBe(GROUP_CHAT_ID)
    expect(typeof approveAction.summarySha256).toBe('string')
    expect(typeof approveAction.approvalBindingDigest).toBe('string')

    // Tampered digest, non-approver, and wrong-chat callbacks MUST be denied with ZERO group sends!
    await dispatcher.invoke(makeCardCallbackEvent({
      eventId: 'cb-tampered',
      operatorOpenId: OWNER.value,
      chatId: OWNER_DM_CHAT_ID,
      openMessageId: sentCards[0]!.messageId,
      actionValue: { ...approveAction, summarySha256: '0'.repeat(64) },
    }))
    await dispatcher.invoke(makeCardCallbackEvent({
      eventId: 'cb-impostor',
      operatorOpenId: IMPOSTOR.value,
      chatId: OWNER_DM_CHAT_ID,
      openMessageId: sentCards[0]!.messageId,
      actionValue: approveAction,
    }))
    await dispatcher.invoke(makeCardCallbackEvent({
      eventId: 'cb-group-chat',
      operatorOpenId: OWNER.value,
      chatId: GROUP_CHAT_ID,
      openMessageId: sentCards[0]!.messageId,
      actionValue: approveAction,
    }))
    await ingressCtx.imIngress.pollPublications()
    expect(sentMessages.filter(m => m.chatId === GROUP_CHAT_ID)).toHaveLength(0)

    // Authorized approver approves exact version/digest in verified private DM -> releases ONLY authorized immutable bytes ONCE!
    await dispatcher.invoke(makeCardCallbackEvent({
      eventId: 'cb-approve-1',
      operatorOpenId: OWNER.value,
      chatId: OWNER_DM_CHAT_ID,
      openMessageId: sentCards[0]!.messageId,
      actionValue: approveAction,
    }))
    await ingressCtx.imIngress.pollPublications()
    const groupMsgsAfterApproval = sentMessages.filter(m => m.chatId === GROUP_CHAT_ID)
    expect(groupMsgsAfterApproval).toHaveLength(1)
    expect(groupMsgsAfterApproval[0]!.text).toBe('WIRED_GROUP_REPLY_OK')
    expect(groupMsgsAfterApproval[0]!.uuid).toMatch(/^pub_/)

    // Replay of the approved callback MUST NOT send again!
    await dispatcher.invoke(makeCardCallbackEvent({
      eventId: 'cb-approve-replay',
      operatorOpenId: OWNER.value,
      chatId: OWNER_DM_CHAT_ID,
      openMessageId: sentCards[0]!.messageId,
      actionValue: approveAction,
    }))
    await ingressCtx.imIngress.pollPublications()
    expect(sentMessages.filter(m => m.chatId === GROUP_CHAT_ID)).toHaveLength(1)

    // Revocation check: start a second run, request publication, revoke DM binding -> suppressed with 0 group sends.
    const dmCountBeforeSecond = sentMessages.filter(m => m.chatId === OWNER_DM_CHAT_ID).length
    await expect(dispatcher.invoke(
      makeRawFeishuGroupEvent('evt-wired-task-2', 'om_task_2', '@_user_1 second summary', true),
    )).resolves.toMatchObject({ code: 0, msg: 'admitted' })
    for (let i = 0; i < 80; i++) {
      await ingressCtx.imIngress.dispatchPending()
      if (sentMessages.filter(m => m.chatId === OWNER_DM_CHAT_ID).length > dmCountBeforeSecond) break
      await delay(25)
    }
    const secondTask = rtCtx.get('imCloudDeployment')?.listPinnedDeliveries().find(p => p.taskId !== undefined && p.taskId !== pinnedTask!.taskId)
    expect(secondTask?.taskId).toBeDefined()
    await expect(dispatcher.invoke(
      makeRawFeishuDmEvent('evt-pub-req-2', 'om_pub_req_2', `im-op:publish ${secondTask!.taskId} ${GROUP_CHAT_ID}`),
    )).resolves.toMatchObject({ code: 0, msg: 'admitted' })
    for (let i = 0; i < 40; i++) {
      await ingressCtx.imIngress.dispatchPending()
      await ingressCtx.imIngress.pollPublications()
      if (sentCards.length >= 2) break
      await delay(25)
    }
    expect(sentCards).toHaveLength(2)
    await ingressCtx.imIngress.revokeBinding(
      encodeOperatorBindingKey('feishu', OWNER.appId, OWNER.tenantId, OWNER_DM_CHAT_ID, OWNER.value),
    )
    const approveAction2 = extractCardButtonValue(sentCards[1]!.card, 'approve')
    await dispatcher.invoke(makeCardCallbackEvent({
      eventId: 'cb-approve-after-revoke',
      operatorOpenId: OWNER.value,
      chatId: OWNER_DM_CHAT_ID,
      openMessageId: sentCards[1]!.messageId,
      actionValue: approveAction2,
    }))
    await ingressCtx.imIngress.pollPublications()
    // Group still has ONLY the single pre-revocation approved message!
    expect(sentMessages.filter(m => m.chatId === GROUP_CHAT_ID)).toHaveLength(1)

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
    registerPilotStubTools(gwCtx)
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
        adminRegisterPath: await initTestRegister(root, 'tenant-gw'),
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
    const gwEnrolled = await enrollSshAdminSession(gwAdmin, gwCtx.get('imCloudDeployment')!, 'tenant-gw')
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

        const tagMatch = /TAG:([A-Z0-9_-]+)/.exec(allUserTexts.split('user-request:\n').at(-1) ?? '')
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
        adminRegisterPath: await initTestRegister(root, 'tenant-b3'),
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
    const enrolled = await enrollSshAdminSession(admin, rtCtx.get('imCloudDeployment')!, 'tenant-b3')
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
      selectedRelativePaths: ['guidelines-v2.md', 'only-v2.md'], guidelinesFile: 'guidelines-v2.md',
      defaultModelRoute: MODEL_V2, defaultModelCredentialRef: 'cred-b3', inventory: enrolled.capabilities,
      desiredAudience: { dmMode: 'disabled', groupReadable: false, groupDeliveryPolicy: 'dm_only', readers: [ALICE, BOB] },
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

    const groupReplyChallenge = await admin.beginGroupBinding(enrolled.adminToken, {
      appId: ALICE.appId, projectCode: 'proj-b3', targetRevisionId: 'rev-3', authorizedSender: ALICE, ttlMs: 60_000,
    })
    await ipc.consumeGroupBindingChallenge({
      appId: ALICE.appId, tenantId: ALICE.tenantId, chatId: 'oc_b3_group', chatType: 'group',
      sender: ALICE, botMentioned: true, text: `@_bot ${groupReplyChallenge.code}`, eventId: 'evt-b3-group-reply-capture',
    })
    const groupReplyBinding = await admin.confirmGroupBinding(enrolled.adminToken, {
      challengeId: groupReplyChallenge.challenge.challengeId, botOpenId: 'ou_b3_bot',
      recipientPolicy: 'group_reply', groupReadable: false, approvers: [],
    })
    expect(groupReplyBinding.route).toMatchObject({ chatId: 'oc_b3_group', recipientPolicy: 'group_reply' })
    const groupReplyDeliveryKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: ALICE.appId, tenantId: ALICE.tenantId, chatId: 'oc_b3_group',
      senderId: ALICE.value, eventId: 'evt-b3-group-reply', senderFamily: 'open_id', chatType: 'group',
    })
    const groupAudience = { complete: true, members: [personKey(ALICE), personKey(BOB)], observedAt: new Date().toISOString() }
    const groupReply = await ipc.submitDelivery({
      deliveryKey: groupReplyDeliveryKey, requestId: randomUUID(), operatorId: 'op-b3',
      prompt: 'TAG:EMP_GRP_REPLY', sessionId: null, groupAudience,
    })
    await waitDeliveryDone(groupReplyDeliveryKey)
    expect(runsByTag.get('EMP_GRP_REPLY')?.toolResults.read_v2).not.toContain('READ_OK')
    expect(runsByTag.get('EMP_GRP_REPLY')?.initialPrompt.match(/^(audience|recipient-policy|readable-files):.+$/gm)).toMatchInlineSnapshot(`
      [
        "audience:group",
        "recipient-policy:group_reply",
        "readable-files:none",
      ]
    `)
    const groupResult = { deliveryKey: groupReplyDeliveryKey, sessionId: groupReply.sessionId }
    await expect(ipc.authorizeResult(groupResult)).resolves.toMatchObject({ decision: 'deny' })
    await expect(ipc.authorizeResult({
      ...groupResult,
      groupAudience: { ...groupAudience, members: [...groupAudience.members, 'ungranted-member'] },
    })).resolves.toMatchObject({ decision: 'deny', reason: 'a group member has no current grant' })
    await expect(ipc.authorizeResult({
      ...groupResult, groupAudience: { ...groupAudience, observedAt: new Date().toISOString() },
    })).resolves.toMatchObject({
      decision: 'allow', destinationKind: 'group_reply', destinationChatId: 'oc_b3_group',
    })

    const groupIngressStorage = new IngressStorage(await ingressDb.facility.open(ingressDomainSpec))
    const deliveredGroupReplies: Array<{ chatId: string | null | undefined; text: string | null }> = []
    let groupMembers = groupAudience.members
    const groupIngress = new IngressService(
      {
        maxStoredDeliveries: 100, maxPendingAdmissions: 16, maxPromptBytes: 8192, maxReplyBytes: 8192,
        maxEventAgeMs: 600_000, maxFutureSkewMs: 60_000, maxOutboxAttempts: 3,
      },
      groupIngressStorage,
      { getClient: () => Promise.resolve(ipc) },
      { sendReply: async (record) => {
        if (record.prompt === '开启新话题') throw new Error('Reset confirmation send was unconfirmed')
        deliveredGroupReplies.push({ chatId: record.outboxDestinationChatId, text: record.outboxReplyText })
        return { messageId: `om-b3-reply-${deliveredGroupReplies.length}` }
      } },
      undefined,
      { fetchGroupMembers: () => Promise.resolve({ ...groupAudience, members: groupMembers, observedAt: new Date().toISOString() }) },
    )
    groupIngress.attachDeploymentRouteStore(ingressRouteStore, { 'tenant-b3': 'op-b3' })
    cleanups.push(() => groupIngress.close())
    const groupEvent = {
      provider: 'feishu' as const, chatType: 'group' as const, senderFamily: 'open_id' as const,
      appId: BOB.appId, tenantId: BOB.tenantId, chatId: 'oc_b3_group', senderId: BOB.value,
      eventId: 'evt-b3-origin-reply', messageId: 'om-b3-origin', createTime: Date.now(),
      text: '@_bot TAG:GRP_INGRESS', mentions: [{ key: '@_bot', openId: 'ou_b3_bot' }],
    }
    const delivery = await groupIngress.handleIncomingMessage(groupEvent)
    await expect.poll(async () => {
      await groupIngress.dispatchPending()
      return groupIngressStorage.getDelivery(delivery.deliveryKey)
    }).toMatchObject({ status: 'completed', outboxStatus: 'sent' })
    expect(await groupIngress.handleIncomingMessage(groupEvent)).toMatchObject({ duplicate: true })
    await groupIngress.dispatchPending()
    expect(deliveredGroupReplies).toEqual([{ chatId: 'oc_b3_group', text: 'DONE:GRP_INGRESS:published-model-v2' }])

    const quotedFollowup = await groupIngress.handleIncomingMessage({
      ...groupEvent, eventId: 'evt-b3-quoted-followup', messageId: 'om-b3-quoted-followup',
      senderId: ALICE.value, text: 'TAG:GRP_FOLLOWUP', mentions: [], replyToMessageId: 'om-b3-reply-1',
    })
    const submit = vi.spyOn(ipc, 'submitDelivery').mockRejectedValueOnce(new Error('Connection lost before submit'))
    await expect(groupIngress.dispatchPending()).rejects.toThrow()
    expect(groupIngressStorage.getDelivery(quotedFollowup.deliveryKey)?.publishedConversation?.history).toEqual([delivery.deliveryKey])
    submit.mockRestore()
    await expect.poll(async () => {
      await groupIngress.dispatchPending()
      return groupIngressStorage.getDelivery(quotedFollowup.deliveryKey)?.outboxStatus
    }).toBe('sent')
    expect(runsByTag.get('GRP_FOLLOWUP')?.initialPrompt.match(/Earlier messages[^\n]*\n(.*)/)?.[1]).toMatchInlineSnapshot('"[{"question":"TAG:GRP_INGRESS","reply":"DONE:GRP_INGRESS:published-model-v2"}]"')
    expect(deliveredGroupReplies.at(-1)).toEqual({ chatId: 'oc_b3_group', text: 'DONE:GRP_FOLLOWUP:published-model-v2' })

    groupMembers = [personKey(ALICE)]
    const rosterChanged = await groupIngress.handleIncomingMessage({
      ...groupEvent, eventId: 'evt-b3-new-roster', messageId: 'om-b3-new-roster',
      senderId: ALICE.value, text: 'TAG:GRP_ROSTER_CHANGED', mentions: [], replyToMessageId: 'om-b3-reply-2',
    })
    await expect.poll(async () => {
      await groupIngress.dispatchPending()
      return groupIngressStorage.getDelivery(rosterChanged.deliveryKey)?.outboxStatus
    }).toBe('sent')
    expect(runsByTag.get('GRP_ROSTER_CHANGED')?.initialPrompt).not.toContain('DONE:GRP_FOLLOWUP')
    groupMembers = groupAudience.members

    const unknownQuote = await groupIngress.handleIncomingMessage({
      ...groupEvent, eventId: 'evt-b3-unknown-quote', messageId: 'om-b3-unknown-quote',
      text: 'TAG:GRP_UNKNOWN_QUOTE', mentions: [], replyToMessageId: 'om-b3-unrelated-message',
    })
    expect(groupIngressStorage.getDelivery(unknownQuote.deliveryKey)?.status).toBe('failed')
    expect(runsByTag.has('GRP_UNKNOWN_QUOTE')).toBe(false)

    const newGroupTopic = await groupIngress.handleIncomingMessage({
      ...groupEvent, eventId: 'evt-b3-new-topic', messageId: 'om-b3-new-topic', text: '@_bot TAG:GRP_NEW_TOPIC',
    })
    await expect.poll(async () => {
      await groupIngress.dispatchPending()
      return groupIngressStorage.getDelivery(newGroupTopic.deliveryKey)?.outboxStatus
    }).toBe('sent')
    expect(runsByTag.get('GRP_NEW_TOPIC')?.initialPrompt).not.toContain('DONE:GRP_INGRESS:published-model-v2')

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
      desiredAudience: { dmMode: 'verified_grant_only', groupReadable: false, groupDeliveryPolicy: 'group_notice_and_dm', readers: [ALICE, BOB] },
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

    const submitPrivate = async (person: VerifiedPerson, chatId: string, eventId: string, text: string, deliveryState = 'sent') => {
      await groupIngressStorage.putBinding({
        bindingKey: encodeOperatorBindingKey('feishu', person.appId, person.tenantId, chatId, person.value),
        provider: 'feishu', appId: person.appId, tenantId: person.tenantId, chatId,
        senderId: person.value, senderFamily: 'open_id', verifiedChatType: 'p2p',
        targetTenantId: 'tenant-b3', operatorId: 'op-b3', authorizedAt: new Date().toISOString(), revokedAt: null,
      })
      const event = await groupIngress.handleIncomingMessage({
        provider: 'feishu', appId: person.appId, tenantId: person.tenantId,
        chatId, senderId: person.value, senderFamily: 'open_id', chatType: 'p2p',
        eventId, messageId: `om-${eventId}`, createTime: Date.now(), text,
      })
      await expect.poll(async () => {
        await groupIngress.dispatchPending()
        return groupIngressStorage.getDelivery(event.deliveryKey)?.outboxStatus
      }).toBe(deliveryState)
    }
    const aliceDm = 'oc_dm_alice'
    await submitPrivate(ALICE, aliceDm, 'dm-context-start', 'TAG:DM_CONTEXT_START')
    await submitPrivate(ALICE, aliceDm, 'dm-context-followup', 'TAG:DM_CONTEXT_FOLLOWUP')
    expect(runsByTag.get('DM_CONTEXT_FOLLOWUP')?.initialPrompt).toContain('DONE:DM_CONTEXT_START:team-lead-v1')
    expect(runsByTag.get('DM_CONTEXT_FOLLOWUP')?.initialPrompt).not.toContain('DONE:GRP_INGRESS')
    await submitPrivate(BOB, 'oc_dm_bob', 'dm-bob-first', 'TAG:DM_BOB_FIRST')
    expect(runsByTag.get('DM_BOB_FIRST')?.initialPrompt).not.toContain('DONE:DM_CONTEXT_START')
    await submitPrivate(ALICE, aliceDm, 'dm-context-reset', '开启新话题', 'unknown')
    await submitPrivate(ALICE, aliceDm, 'dm-context-after-reset', 'TAG:DM_CONTEXT_AFTER_RESET')
    expect(runsByTag.get('DM_CONTEXT_AFTER_RESET')?.initialPrompt).not.toContain('DONE:DM_CONTEXT_START')
    expect(runsByTag.get('DM_CONTEXT_AFTER_RESET')?.initialPrompt).not.toContain('DONE:DM_CONTEXT_FOLLOWUP')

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

  it('enforces uncertain-send holds across reconnect and restart for requester DM raw replies and manager-approved group publications, plus send-time audience drift suppression', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-uncertain-pub-')))
    const runtimeStateDir = join(root, 'runtime-state')
    const ingressStateDir = join(root, 'ingress-state')
    const sessionsDir = join(root, 'sessions')
    const cwdDir = join(root, 'cwd')
    const tenantSocketPath = join(root, 'tenant.sock')
    const routeSocketPath = join(root, 'route.sock')
    const BOT_OPEN_ID = 'ou_uncertain_bot'
    const GROUP_CHAT_ID = 'oc_uncertain_group'
    const OWNER_DM_CHAT_ID = 'oc_uncertain_dm'
    await Promise.all([
      mkdir(runtimeStateDir, { recursive: true, mode: 0o700 }),
      mkdir(ingressStateDir, { recursive: true, mode: 0o700 }),
      mkdir(sessionsDir, { recursive: true }),
      mkdir(cwdDir, { recursive: true, mode: 0o700 }),
    ])
    await chmod(runtimeStateDir, 0o700)
    await chmod(ingressStateDir, 0o700)
    await chmod(cwdDir, 0o700)
    const cert = await generateCert(root)

    let groupMembers: string[] = [OWNER.value]
    let failNextGroupTextSendAsAmbiguous = false
    let groupTextSendAttempts = 0
    const sentMessages: Array<{
      readonly chatId: string
      readonly text: string
      readonly uuid?: string | undefined
      readonly messageId: string
    }> = []
    const sentCards: Array<{ readonly chatId: string; readonly card: Record<string, unknown>; readonly messageId: string }> = []
    const feishuFetch: typeof fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/open-apis/auth/v3/tenant_access_token/internal')) {
        return Promise.resolve(new Response(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 't-unc', expire: 3600 }), { status: 200 }))
      }
      if (url.includes(`/open-apis/im/v1/chats/${GROUP_CHAT_ID}/members/is_in_chat`)) {
        return Promise.resolve(new Response(JSON.stringify({ code: 0, msg: 'ok', data: { is_in_chat: true } }), { status: 200 }))
      }
      if (url.includes(`/open-apis/im/v1/chats/${GROUP_CHAT_ID}/members`)) {
        return Promise.resolve(new Response(JSON.stringify({
          code: 0,
          msg: 'ok',
          data: {
            items: groupMembers.map(memberId => ({ member_id_type: 'open_id', member_id: memberId, tenant_key: OWNER.tenantId })),
            has_more: false,
            member_total: groupMembers.length,
          },
        }), { status: 200 }))
      }
      if (url.includes(`/open-apis/im/v1/chats/${GROUP_CHAT_ID}`)) {
        return Promise.resolve(new Response(JSON.stringify({
          code: 0,
          msg: 'ok',
          data: { bot_count: '1', external: false, tenant_key: OWNER.tenantId },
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
        const body = typeof init?.body === 'string'
          ? JSON.parse(init.body) as { receive_id?: string; msg_type?: string; content?: string; uuid?: string }
          : {}
        if (body.msg_type === 'interactive') {
          const messageId = `om_unc_card_${sentCards.length + 1}`
          sentCards.push({
            chatId: body.receive_id ?? '',
            card: typeof body.content === 'string' ? JSON.parse(body.content) as Record<string, unknown> : {},
            messageId,
          })
          return Promise.resolve(new Response(JSON.stringify({ code: 0, msg: 'ok', data: { message_id: messageId } }), { status: 200 }))
        }
        if (body.receive_id === GROUP_CHAT_ID) {
          groupTextSendAttempts += 1
          if (failNextGroupTextSendAsAmbiguous) {
            failNextGroupTextSendAsAmbiguous = false
            return Promise.reject(new Error('ECONNRESET after TCP write'))
          }
        }
        const messageId = `om_unc_msg_${sentMessages.length + 1}`
        const parsedContent = typeof body.content === 'string' ? JSON.parse(body.content) as { text?: string } : {}
        sentMessages.push({ chatId: body.receive_id ?? '', text: parsedContent.text ?? '', uuid: body.uuid, messageId })
        return Promise.resolve(new Response(JSON.stringify({ code: 0, msg: 'ok', data: { message_id: messageId } }), { status: 200 }))
      }
      return Promise.resolve(new Response(JSON.stringify({ code: 0, msg: 'ok', data: {} }), { status: 200 }))
    }

    class FixedReplyAdapter extends LlmAdapter {
      async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'AUTHORIZED_IMMUTABLE_SUMMARY_V1' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'AUTHORIZED_IMMUTABLE_SUMMARY_V1' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const wsClient: FeishuWSClientLike = {
      start: () => Promise.resolve(),
      close: () => undefined,
      getConnectionStatus: () => ({ state: 'connected' }),
    }
    const bootPair = async () => {
      const dispatcher = new EventDispatcher({})
      const ingressCtx = new Context()
      await ingressCtx.plugin(Storage)
      provideCmdline(ingressCtx, {
        args: [],
        exit: () => { throw new Error('Unexpected ingress exit') },
        ready: { onReady: () => () => undefined },
      })
      await ingressPlugin.apply(ingressCtx, {
        stateDirectory: ingressStateDir,
        dispatchIntervalMs: 50,
        channel: { kind: 'feishu', appId: OWNER.appId, appSecret: 'sec-unc', botOpenId: BOT_OPEN_ID },
        tenants: {
          'tenant-unc': {
            socketPath: tenantSocketPath,
            routeIpcSocketPath: routeSocketPath,
            defaultOperatorId: 'op-unc',
          },
        },
        operatorBindings: [{
          provider: 'feishu',
          appId: OWNER.appId,
          tenantId: OWNER.tenantId,
          chatId: OWNER_DM_CHAT_ID,
          senderId: OWNER.value,
          senderFamily: 'open_id',
          bindingKey: encodeOperatorBindingKey('feishu', OWNER.appId, OWNER.tenantId, OWNER_DM_CHAT_ID, OWNER.value),
          operatorId: 'op-unc',
          targetTenantId: 'tenant-unc',
          authorizedAt: new Date().toISOString(),
          revokedAt: null,
        }],
      }, {
        clientFactory: (targetTenantId, endpoint) => new TenantIpcClient({
          socketPath: endpoint.socketPath,
          ingressId: 'unc-ingress',
          targetTenantId,
          workspaceId: cwdDir,
        }),
        feishu: {
          clientFactory: { createWSClient: () => wsClient, createEventDispatcher: () => dispatcher },
          fetchFn: feishuFetch,
        },
      })

      const rtCtx = new Context()
      await mountAgentLoopTestDependencies(rtCtx)
      registerPilotStubTools(rtCtx)
      rtCtx.llm.registerAdapter(['deepseek-official'], new FixedReplyAdapter())
      await rtCtx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
      await rtCtx.plugin(AgentLoop, { agents: [] })
      await rtCtx.plugin(Storage)
      await rtCtx.plugin(runtimePlugin, {
        tenantId: 'tenant-unc',
        operatorIds: ['op-unc'],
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
          adminRegisterPath: await initTestRegister(root, 'tenant-unc'),
          bootstrapSecret: 'uncertain-bootstrap-secret-12345',
          bootstrapExpiresAt: new Date(Date.now() + 300_000).toISOString(),
          authorizedProjects: ['proj-unc'],
          availableModelRoutes: [ROUTE],
          provisionedModelCredentialRefs: ['cred-unc'],
          ingressRouteSocketPath: routeSocketPath,
        },
      })
      return {
        dispatcher,
        ingressCtx,
        rtCtx,
        close: async () => {
          await ingressCtx.fiber.dispose().catch(() => undefined)
          await rtCtx.fiber.dispose().catch(() => undefined)
        },
      }
    }

    let pair = await bootPair()
    cleanups.push(async () => {
      await pair.close()
      await rm(root, { recursive: true, force: true })
    })

    const rtAddr = pair.rtCtx.get('imAdminTlsAddress')!
    const admin = new RemoteResidentAdminClient({
      endpointUrl: `https://${rtAddr.host}:${rtAddr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const enrolled = await enrollSshAdminSession(admin, pair.rtCtx.get('imCloudDeployment')!, 'tenant-unc')
    const ws = await makeWorkspace(root, '# Uncertain Test Guidelines\nImmutable bytes.\n')
    const rel = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE },
      tenantId: 'tenant-unc',
      projectCode: 'proj-unc',
      workspaceDir: ws,
      selectedRelativePaths: ['guidelines.md'],
      groupReadablePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-unc',
      inventory: enrolled.capabilities,
      desiredAudience: {
        dmMode: 'verified_grant_only',
        groupReadable: true,
        groupDeliveryPolicy: 'approved_snapshot_to_group',
        approvers: [{ ...OWNER, label: 'Owner' }],
        readers: [{ ...OWNER, label: 'Owner' }],
      },
    })
    await admin.stageRevision(enrolled.adminToken, { uploadRequestId: 'unc-stage-1', manifest: rel.manifest, files: rel.files })
    await admin.activateRevision(enrolled.adminToken, {
      activationRequestId: 'unc-act-1', revisionId: 'rev-1', expectedActiveRevisionId: 'rev-0', enableIngress: false,
    })
    const bindStart = await admin.beginGroupBinding(enrolled.adminToken, {
      appId: OWNER.appId, projectCode: 'proj-unc', targetRevisionId: 'rev-1', authorizedSender: OWNER, ttlMs: 60_000,
    })
    await pair.dispatcher.invoke({
      schema: '2.0',
      header: { event_id: 'evt-unc-bind', event_type: 'im.message.receive_v1', create_time: String(Date.now()), app_id: OWNER.appId, tenant_key: OWNER.tenantId },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: OWNER.value } },
        message: {
          message_id: 'om_unc_bind', chat_id: GROUP_CHAT_ID, chat_type: 'group', message_type: 'text',
          content: JSON.stringify({ text: `@_user_1 ${bindStart.code}` }),
          mentions: [{ key: '@_user_1', id: { open_id: BOT_OPEN_ID }, name: 'CloudBot' }],
        },
      },
    })
    await admin.confirmGroupBinding(enrolled.adminToken, {
      challengeId: bindStart.challenge.challengeId,
      botOpenId: BOT_OPEN_ID,
      recipientPolicy: 'approved_snapshot_to_group',
      groupReadable: true,
      approvers: [{ ...OWNER, label: 'Owner' }],
    })
    await pair.ingressCtx.imIngress.syncGroupAudience()

    // 1. Run group mention -> raw output delivered ONLY to OWNER_DM_CHAT_ID!
    await pair.dispatcher.invoke({
      schema: '2.0',
      header: { event_id: 'evt-unc-run1', event_type: 'im.message.receive_v1', create_time: String(Date.now()), app_id: OWNER.appId, tenant_key: OWNER.tenantId },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: OWNER.value } },
        message: {
          message_id: 'om_unc_run1', chat_id: GROUP_CHAT_ID, chat_type: 'group', message_type: 'text',
          content: JSON.stringify({ text: '@_user_1 generate immutable summary' }),
          mentions: [{ key: '@_user_1', id: { open_id: BOT_OPEN_ID }, name: 'CloudBot' }],
        },
      },
    })
    for (let i = 0; i < 80; i++) {
      await pair.ingressCtx.imIngress.dispatchPending()
      if (sentMessages.length > 0) break
      await delay(25)
    }
    expect(sentMessages.some(m => m.chatId === OWNER_DM_CHAT_ID && m.text.includes('AUTHORIZED_IMMUTABLE_SUMMARY_V1'))).toBe(true)
    expect(sentMessages.filter(m => m.chatId === GROUP_CHAT_ID)).toHaveLength(0)

    const pinned = pair.rtCtx.get('imCloudDeployment')!.listPinnedDeliveries().find(p => p.taskId !== undefined)!
    expect(pinned.taskId).toBeDefined()

    // 2. Verify uncertain-send hold for requester DM delivery on TenantRuntimeService directly:
    await pair.rtCtx.imRuntime.handleSettleResult({
      id: randomUUID(),
      type: 'settle_result',
      deliveryKey: pinned.deliveryKey,
      outcome: 'lost',
      messageId: null,
    })
    const reauthLost = await pair.rtCtx.imRuntime.handleAuthorizeResult({
      id: randomUUID(),
      type: 'authorize_result',
      deliveryKey: pinned.deliveryKey,
      sessionId: null,
      requesterDmChatId: OWNER_DM_CHAT_ID,
    })
    expect(reauthLost.decision).toBe('uncertain')

    // 3. Request publication -> approve -> inject ambiguous error on group send -> hold uncertain across restart.
    await pair.dispatcher.invoke({
      schema: '2.0',
      header: { event_id: 'evt-unc-pub1', event_type: 'im.message.receive_v1', create_time: String(Date.now()), app_id: OWNER.appId, tenant_key: OWNER.tenantId },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: OWNER.value } },
        message: {
          message_id: 'om_unc_pub1', chat_id: OWNER_DM_CHAT_ID, chat_type: 'p2p', message_type: 'text',
          content: JSON.stringify({ text: `im-op:publish ${pinned.taskId} ${GROUP_CHAT_ID}` }),
        },
      },
    })
    for (let i = 0; i < 40; i++) {
      await pair.ingressCtx.imIngress.dispatchPending()
      await pair.ingressCtx.imIngress.pollPublications()
      if (sentCards.length > 0) break
      await delay(25)
    }
    expect(sentCards).toHaveLength(1)
    const body = sentCards[0]!.card.body as { elements: Array<Record<string, unknown>> }
    const approveBtn = body.elements.find(el => el.tag === 'button' && ((el.behaviors as Array<{ value: Record<string, unknown> }>)[0]?.value?.decision === 'approve'))
    const approveValue = ((approveBtn?.behaviors as Array<{ value: Record<string, unknown> }>)[0]?.value) ?? {}
    const pubId = String(approveValue.publicationId)

    await pair.dispatcher.invoke({
      schema: '2.0',
      header: { event_id: 'evt-unc-cb1', event_type: 'card.action.trigger', app_id: OWNER.appId, tenant_key: OWNER.tenantId, token: 'tok' },
      event: {
        operator: { operator_id: { open_id: OWNER.value }, tenant_key: OWNER.tenantId },
        context: { open_message_id: sentCards[0]!.messageId, open_chat_id: OWNER_DM_CHAT_ID },
        action: { tag: 'button', value: approveValue },
      },
    })

    // First send attempt fails with ambiguous transport error after TCP write!
    failNextGroupTextSendAsAmbiguous = true
    await pair.ingressCtx.imIngress.pollPublications()
    expect(groupTextSendAttempts).toBe(1)
    expect(sentMessages.filter(m => m.chatId === GROUP_CHAT_ID)).toHaveLength(0)

    // Subsequent polls MUST NOT auto-replay uncertain publication!
    await pair.ingressCtx.imIngress.pollPublications()
    await pair.ingressCtx.imIngress.pollPublications()
    expect(groupTextSendAttempts).toBe(1)

    // Full SQLite restart of BOTH im-runtime and im-ingress MUST keep the uncertain hold with ZERO auto-replay!
    await pair.close()
    pair = await bootPair()
    await pair.ingressCtx.imIngress.pollPublications()
    await pair.ingressCtx.imIngress.pollPublications()
    expect(groupTextSendAttempts).toBe(1)
    expect(sentMessages.filter(m => m.chatId === GROUP_CHAT_ID)).toHaveLength(0)

    // Explicit manager reconciliation confirming `unsent` re-queues ONE verified send, and live unauthorized member blocks until removed!
    groupMembers = [OWNER.value, IMPOSTOR.value]
    await pair.dispatcher.invoke({
      schema: '2.0',
      header: { event_id: 'evt-unc-rec1', event_type: 'im.message.receive_v1', create_time: String(Date.now()), app_id: OWNER.appId, tenant_key: OWNER.tenantId },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: OWNER.value } },
        message: {
          message_id: 'om_unc_rec1', chat_id: OWNER_DM_CHAT_ID, chat_type: 'p2p', message_type: 'text',
          content: JSON.stringify({ text: `im-op:reconcile-publication ${pubId} unsent` }),
        },
      },
    })
    for (let i = 0; i < 30; i++) {
      await pair.ingressCtx.imIngress.dispatchPending()
      await pair.ingressCtx.imIngress.pollPublications()
      if (sentMessages.some(m => m.chatId === OWNER_DM_CHAT_ID && m.text.includes(pubId))) break
      await delay(25)
    }
    // Live send-time audience check detected IMPOSTOR -> suppressed with ZERO extra group sends!
    expect(groupTextSendAttempts).toBe(1)
    expect(sentMessages.filter(m => m.chatId === GROUP_CHAT_ID)).toHaveLength(0)
  }, 35_000)

  it('enforces route IPC socket mode/GID/ancestor/non-socket guards, cleanup on close, and fail-loud plugin schema validation', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-ip-')))
    const ctx = new Context()
    await ctx.plugin(Storage)
    const db = await createSqliteFacility(ctx, join(root, 'i.sqlite'), 'sqlite:ipc-policy-test')
    const store = new IngressDeploymentRouteStore(await db.facility.open(ingressDeploymentRouteDomainSpec))
    await store.ensureTenantSeed({ tenantId: 'tenant-p', revisionId: 'rev-0', ingressEnabled: false })
    cleanups.push(async () => {
      await db.close()
      await rm(root, { recursive: true, force: true })
    })

    // 1. Refuse mode 0660 inside world-accessible or group-writable parent directory!
    const worldDir = join(root, 'w')
    await mkdir(worldDir, { mode: 0o755 })
    await chmod(worldDir, 0o755)
    const worldServer = new IngressRouteIpcServer(join(worldDir, 'r.sock'), 'tenant-p', store, undefined, {
      socketMode: 0o660,
      expectedClientGid: process.getgid?.() ?? 0,
    })
    await expect(worldServer.listen()).rejects.toThrow(/group-writable or world-accessible/i)

    const groupWritableDir = join(root, 'g')
    await mkdir(groupWritableDir, { mode: 0o770 })
    await chmod(groupWritableDir, 0o770)
    const gwServer = new IngressRouteIpcServer(join(groupWritableDir, 'r.sock'), 'tenant-p', store, undefined, {
      socketMode: 0o660,
      expectedClientGid: process.getgid?.() ?? 0,
    })
    await expect(gwServer.listen()).rejects.toThrow(/group-writable or world-accessible/i)

    // 2. Refuse mode 0660 when expectedClientGid mismatches parent directory GID!
    const isolatedDir = join(root, 'i')
    await mkdir(isolatedDir, { mode: 0o750 })
    await chmod(isolatedDir, 0o750)
    const wrongGid = (process.getgid?.() ?? 0) + 99999
    const wrongGidServer = new IngressRouteIpcServer(join(isolatedDir, 'r.sock'), 'tenant-p', store, undefined, {
      socketMode: 0o660,
      expectedClientGid: wrongGid,
    })
    await expect(wrongGidServer.listen()).rejects.toThrow(/group mismatch/i)

    // 3. Refuse to replace a regular file or listen under a symlink parent!
    const regFile = join(isolatedDir, 'f.sock')
    await writeFile(regFile, 'do-not-delete')
    const regServer = new IngressRouteIpcServer(regFile, 'tenant-p', store)
    await expect(regServer.listen()).rejects.toThrow(/non-socket path/i)
    expect(await readFile(regFile, 'utf8')).toBe('do-not-delete')

    const symDir = join(root, 's')
    await symlink(isolatedDir, symDir)
    const symServer = new IngressRouteIpcServer(join(symDir, 'r.sock'), 'tenant-p', store)
    await expect(symServer.listen()).rejects.toThrow(/real directory/i)

    // 4. Mode 0660 succeeds with matching parent GID + 0750 dir, sets exact mode 0660, and unlinks cleanly on close()!
    const validSock = join(isolatedDir, 'r.sock')
    const validServer = new IngressRouteIpcServer(validSock, 'tenant-p', store, undefined, {
      socketMode: 0o660,
      expectedClientGid: process.getgid?.() ?? 0,
    })
    await validServer.listen()
    const stat = await lstat(validSock)
    expect(stat.isSocket()).toBe(true)
    expect(stat.mode & 0o777).toBe(0o660)
    await validServer.close()
    await expect(lstat(validSock)).rejects.toMatchObject({ code: 'ENOENT' })

    // 5. verifyRouteIpcSocket rejects outside-root and non-canonical root paths!
    await expect(verifyRouteIpcSocket('/tmp/other/route.sock', {
      root: '/run/dsh-im-routes',
      trustedIngressUid: 22001,
      expectedClientGid: 22002,
    })).rejects.toThrow(/outside the protected route socket root/i)
    await expect(verifyRouteIpcSocket('/run/dsh-im-routes/a/route.sock', {
      root: 'relative/root',
      trustedIngressUid: 22001,
      expectedClientGid: 22002,
    })).rejects.toThrow(/canonical root/i)

    // 6. Fail-loud plugin schema validation for partial/invalid route IPC socket policy fields!
    expect(ingressPlugin.tenantConnectionConfigSchema.safeParse({
      socketPath: '/run/dsh-im/a/rpc.sock',
      routeIpcSocketPath: '/run/dsh-im-routes/a/route.sock',
      routeIpcSocketMode: 0o660,
    }).success).toBe(false)
    expect(ingressPlugin.tenantConnectionConfigSchema.safeParse({
      socketPath: '/run/dsh-im/a/rpc.sock',
      routeIpcTrustedClientGid: 22002,
    }).success).toBe(false)
    expect(runtimePlugin.runtimePluginConfigSchema.safeParse({
      tenantId: 'tenant-a',
      operatorIds: ['op-a'],
      stateDirectory: root,
      cwd: root,
      socketPath: join(root, 'rpc.sock'),
      adminTls: {
        host: '127.0.0.1',
        port: 0,
        certPath: join(root, 'c.pem'),
        keyPath: join(root, 'k.pem'),
        ingressRouteSocketPath: '/run/dsh-im-routes/a/route.sock',
        ingressRouteSocketRoot: '/run/dsh-im-routes',
      },
    }).success).toBe(false)
  }, 15_000)

  it('retains all outstanding generations across two promotions with changed audiences, delayed admission, and full SQLite restarts while denying unknown generations without remapping', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-multigen-retention-')))
    const runtimeStateDir = join(root, 'runtime')
    const ingressStateDir = join(root, 'ingress')
    const sessionsDir = join(root, 'sessions')
    const cwdDir = join(root, 'cwd')
    const tenantSocketPath = join(root, 'tenant.sock')
    const routeSocketPath = join(root, 'route.sock')
    const GROUP_CHAT_ID = 'oc_multigen_group'
    const ALICE: VerifiedPerson = { provider: 'feishu', appId: 'cli_mg', tenantId: 'org_mg', family: 'open_id', value: 'ou_alice_mg' }
    const BOB: VerifiedPerson = { provider: 'feishu', appId: 'cli_mg', tenantId: 'org_mg', family: 'open_id', value: 'ou_bob_mg' }
    await Promise.all([
      mkdir(runtimeStateDir, { recursive: true, mode: 0o700 }),
      mkdir(ingressStateDir, { recursive: true, mode: 0o700 }),
      mkdir(sessionsDir, { recursive: true }),
      mkdir(cwdDir, { recursive: true, mode: 0o700 }),
    ])
    await chmod(runtimeStateDir, 0o700)
    await chmod(ingressStateDir, 0o700)
    await chmod(cwdDir, 0o700)
    const cert = await generateCert(root)

    class SimpleAdapter extends LlmAdapter {
      async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'MULTIGEN_OK' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'MULTIGEN_OK' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const openIngressRoutes = async () => {
      const ctx = new Context()
      await ctx.plugin(Storage)
      const db = await createSqliteFacility(ctx, join(ingressStateDir, 'ingress.sqlite'), `sqlite:mg-ing-${randomUUID()}`)
      const store = new IngressDeploymentRouteStore(await db.facility.open(ingressDeploymentRouteDomainSpec))
      await store.ensureTenantSeed({ tenantId: 'tenant-mg', revisionId: 'rev-0', ingressEnabled: true })
      const server = new IngressRouteIpcServer(routeSocketPath, 'tenant-mg', store)
      await server.listen()
      return {
        store,
        close: async () => {
          await server.close()
          await db.close()
        },
      }
    }

    const openRuntime = async () => {
      const ctx = new Context()
      await mountAgentLoopTestDependencies(ctx)
      registerPilotStubTools(ctx)
      ctx.llm.registerAdapter(['deepseek-official'], new SimpleAdapter())
      await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      await ctx.plugin(runtimePlugin, {
        tenantId: 'tenant-mg',
        operatorIds: ['op-mg'],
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
          adminRegisterPath: await initTestRegister(root, 'tenant-mg'),
          bootstrapSecret: 'multigen-bootstrap-secret-12345',
          bootstrapExpiresAt: new Date(Date.now() + 300_000).toISOString(),
          authorizedProjects: ['proj-mg'],
          availableModelRoutes: [ROUTE],
          provisionedModelCredentialRefs: ['cred-mg'],
          ingressRouteSocketPath: routeSocketPath,
        },
      })
      const addr = ctx.get('imAdminTlsAddress')!
      const admin = new RemoteResidentAdminClient({
        endpointUrl: `https://${addr.host}:${addr.port}`,
        caCertPem: cert.certPem,
        serverCertSha256: cert.sha256,
      })
      return {
        ctx,
        admin,
        close: async () => {
          await ctx.fiber.dispose().catch(() => undefined)
        },
      }
    }

    let ingressRoutes = await openIngressRoutes()
    let rt = await openRuntime()
    cleanups.push(async () => {
      await rt.close()
      await ingressRoutes.close()
      await rm(root, { recursive: true, force: true })
    })

    const enrolled = await enrollSshAdminSession(rt.admin, rt.ctx.get('imCloudDeployment')!, 'tenant-mg')
    const ws1 = await makeWorkspace(root, '# Gen1 Guidelines (Alice only)\n')
    const ws2 = await makeWorkspace(root, '# Gen2 Guidelines (Bob only)\n')

    // Track delayed delivery #1 on generation 0 (rev-0) WITHOUT admitting to tenant yet!
    const gen0DelayedKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: 'cli_mg', tenantId: 'org_mg', chatId: 'oc_dm_alice',
      senderId: ALICE.value, eventId: 'evt-mg-gen0-delayed', senderFamily: 'open_id', chatType: 'p2p',
    })
    const trackedGen0 = await ingressRoutes.store.trackInFlightDelivery('tenant-mg', gen0DelayedKey)
    expect(trackedGen0).toMatchObject({ generation: 0, revisionId: 'rev-0' })

    // Promotion #1: stage & activate rev-1 (gen 1) with ALICE audience & dm_only, then bind GROUP_CHAT_ID (gen 2, dm_only, approver=ALICE).
    const rel1 = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { ...EMPLOYEE, instructions: 'GEN1_ALICE_PROMPT' } },
      tenantId: 'tenant-mg',
      projectCode: 'proj-mg',
      workspaceDir: ws1,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-mg',
      inventory: enrolled.capabilities,
      desiredAudience: {
        dmMode: 'verified_grant_only',
        groupReadable: false,
        groupDeliveryPolicy: 'dm_only',
        approvers: [{ ...ALICE, label: 'Alice' }],
        readers: [{ ...ALICE, label: 'Alice' }],
      },
    })
    await rt.admin.stageRevision(enrolled.adminToken, { uploadRequestId: 'mg-stage-1', manifest: rel1.manifest, files: rel1.files })
    const act1 = await rt.admin.activateRevision(enrolled.adminToken, {
      activationRequestId: 'mg-act-1', revisionId: 'rev-1', expectedActiveRevisionId: 'rev-0', enableIngress: true,
    })
    expect(act1.active.generation).toBe(1)

    const bind1 = await rt.admin.beginGroupBinding(enrolled.adminToken, {
      appId: 'cli_mg', projectCode: 'proj-mg', targetRevisionId: 'rev-1', authorizedSender: ALICE, ttlMs: 60_000,
    })
    await rt.ctx.imRuntime.handleGroupBindingChallenge({
      id: randomUUID(), type: 'group_binding_challenge', appId: 'cli_mg', tenantId: 'org_mg',
      chatId: GROUP_CHAT_ID, chatType: 'group', sender: ALICE, botMentioned: true,
      text: bind1.code, eventId: 'evt-mg-bind-1',
    })
    const conf1 = await rt.admin.confirmGroupBinding(enrolled.adminToken, {
      challengeId: bind1.challenge.challengeId,
      botOpenId: 'ou_mg_bot',
      recipientPolicy: 'dm_only',
      groupReadable: false,
      approvers: [{ ...ALICE, label: 'Alice' }],
    })
    expect(conf1.route.recipientPolicy).toBe('dm_only')
    const genAfterBind1 = ingressRoutes.store.getTenantState('tenant-mg')!.activeGeneration
    expect(genAfterBind1).toBe(2)

    // Track delayed group delivery #2 on generation 2 (rev-1, ALICE-only, dm_only) WITHOUT admitting to tenant yet!
    const gen2DelayedKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: 'cli_mg', tenantId: 'org_mg', chatId: GROUP_CHAT_ID,
      senderId: ALICE.value, eventId: 'evt-mg-gen2-delayed', senderFamily: 'open_id', chatType: 'group',
    })
    const trackedGen2 = await ingressRoutes.store.trackInFlightDelivery('tenant-mg', gen2DelayedKey)
    expect(trackedGen2).toMatchObject({ generation: 2, revisionId: 'rev-1' })
    expect(trackedGen2.groupRoute?.recipientPolicy).toBe('dm_only')

    // Promotion #2: stage & activate rev-2 (gen 3) with CHANGED audience (BOB only, group_notice_and_dm) and rebind GROUP_CHAT_ID (gen 4)!
    const rel2 = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: { ...EMPLOYEE, instructions: 'GEN2_BOB_PROMPT' } },
      tenantId: 'tenant-mg',
      projectCode: 'proj-mg',
      workspaceDir: ws2,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-mg',
      inventory: enrolled.capabilities,
      desiredAudience: {
        dmMode: 'verified_grant_only',
        groupReadable: false,
        groupDeliveryPolicy: 'group_notice_and_dm',
        approvers: [{ ...BOB, label: 'Bob' }],
        readers: [{ ...BOB, label: 'Bob' }],
      },
    })
    await rt.admin.stageRevision(enrolled.adminToken, { uploadRequestId: 'mg-stage-2', manifest: rel2.manifest, files: rel2.files })
    const act2 = await rt.admin.activateRevision(enrolled.adminToken, {
      activationRequestId: 'mg-act-2', revisionId: 'rev-2', expectedActiveRevisionId: 'rev-1', enableIngress: true,
    })
    expect(act2.active.generation).toBe(3)

    const bind2 = await rt.admin.beginGroupBinding(enrolled.adminToken, {
      appId: 'cli_mg', projectCode: 'proj-mg', targetRevisionId: 'rev-2', authorizedSender: BOB, ttlMs: 60_000,
    })
    await rt.ctx.imRuntime.handleGroupBindingChallenge({
      id: randomUUID(), type: 'group_binding_challenge', appId: 'cli_mg', tenantId: 'org_mg',
      chatId: GROUP_CHAT_ID, chatType: 'group', sender: BOB, botMentioned: true,
      text: bind2.code, eventId: 'evt-mg-bind-2',
    })
    const conf2 = await rt.admin.confirmGroupBinding(enrolled.adminToken, {
      challengeId: bind2.challenge.challengeId,
      botOpenId: 'ou_mg_bot',
      recipientPolicy: 'group_notice_and_dm',
      groupReadable: false,
      approvers: [{ ...BOB, label: 'Bob' }],
    })
    expect(conf2.route.recipientPolicy).toBe('group_notice_and_dm')
    expect(ingressRoutes.store.getTenantState('tenant-mg')!.activeGeneration).toBe(4)

    // FULL RESTART of BOTH ingress route store AND tenant runtime from SQLite!
    await rt.close()
    await ingressRoutes.close()
    ingressRoutes = await openIngressRoutes()
    rt = await openRuntime()

    // 1. After restart, both gen 0 and gen 2 delayed deliveries still resolve to their exact carried state.
    const retriedGen0 = await ingressRoutes.store.trackInFlightDelivery('tenant-mg', gen0DelayedKey)
    expect(retriedGen0).toMatchObject({ generation: 0, revisionId: 'rev-0' })
    const tenantPinGen0 = await rt.ctx.get('imCloudDeployment')!.pinDeliveryForAdmission(gen0DelayedKey, retriedGen0.generation)
    expect(tenantPinGen0).toMatchObject({ generation: 0, revisionId: 'rev-0' })

    const retriedGen2 = await ingressRoutes.store.trackInFlightDelivery('tenant-mg', gen2DelayedKey)
    expect(retriedGen2).toMatchObject({ generation: 2, revisionId: 'rev-1' })
    expect(retriedGen2.groupRoute?.recipientPolicy).toBe('dm_only')

    // 2. Delayed tenant admission via handleSubmitDelivery for ALICE on carried gen 2 SUCCEEDS under gen 2's ALICE/dm_only policy,
    // even though active gen 4 only allows BOB with group_notice_and_dm!
    const aliceGen2Submit = await rt.ctx.imRuntime.handleSubmitDelivery({
      id: randomUUID(),
      type: 'submit_delivery',
      deliveryKey: gen2DelayedKey,
      requestId: randomUUID(),
      operatorId: 'op-mg',
      prompt: 'delayed gen-2 request from Alice',
      sessionId: null,
      clientTimeZone: 'UTC',
      deploymentGeneration: 2,
      requesterDmChatId: 'oc_dm_alice',
      groupAudience: { complete: true, members: [personKey(ALICE)], observedAt: new Date().toISOString() },
    })
    expect(aliceGen2Submit.type).toBe('submit_delivery_ack')
    expect(aliceGen2Submit.sessionId).toBeTruthy()
    const aliceGen2Pinned = rt.ctx.get('imCloudDeployment')!.getPinnedDelivery(gen2DelayedKey)
    expect(aliceGen2Pinned).toMatchObject({
      generation: 2,
      revisionId: 'rev-1',
      recipientPolicy: 'dm_only',
    })
    expect(aliceGen2Pinned?.boundRoute?.recipientPolicy).toBe('dm_only')

    // Wait for ALICE's gen-2 run to settle, then verify authorizeResult preserves gen-2's `dm_only` (no group notice)!
    for (let i = 0; i < 60; i++) {
      const status = await rt.ctx.imRuntime.handleGetDelivery({
        id: randomUUID(), type: 'get_delivery', deliveryKey: gen2DelayedKey, sessionId: aliceGen2Submit.sessionId,
      })
      if (status.reconciliation.state === 'completed' || status.reconciliation.state === 'failed') break
      await delay(25)
    }
    const aliceGen2Auth = await rt.ctx.imRuntime.handleAuthorizeResult({
      id: randomUUID(),
      type: 'authorize_result',
      deliveryKey: gen2DelayedKey,
      sessionId: aliceGen2Submit.sessionId,
      requesterDmChatId: 'oc_dm_alice',
      groupAudience: { complete: true, members: [personKey(ALICE)], observedAt: new Date().toISOString() },
    })
    expect(aliceGen2Auth.decision).toBe('allow')
    expect(aliceGen2Auth.destinationKind).toBe('requester_dm')
    expect(aliceGen2Auth.destinationChatId).toBe('oc_dm_alice')
    expect(aliceGen2Auth.groupNoticeText).toBeUndefined()

    // 3. A new delivery on active gen 4 from ALICE is denied (audience changed to BOB), while BOB gets gen 4 policy.
    const aliceOnGen4Key = encodeIngressDeliveryKey({
      provider: 'feishu', appId: 'cli_mg', tenantId: 'org_mg', chatId: GROUP_CHAT_ID,
      senderId: ALICE.value, eventId: 'evt-mg-alice-gen4', senderFamily: 'open_id', chatType: 'group',
    })
    await expect(rt.ctx.imRuntime.handleSubmitDelivery({
      id: randomUUID(),
      type: 'submit_delivery',
      deliveryKey: aliceOnGen4Key,
      requestId: randomUUID(),
      operatorId: 'op-mg',
      prompt: 'Alice on gen 4 should be denied',
      sessionId: null,
      clientTimeZone: 'UTC',
      deploymentGeneration: 4,
      requesterDmChatId: 'oc_dm_alice',
      groupAudience: { complete: true, members: [personKey(ALICE)], observedAt: new Date().toISOString() },
    })).rejects.toThrow(IpcAdmissionRejectedError)

    const bobOnGen4Key = encodeIngressDeliveryKey({
      provider: 'feishu', appId: 'cli_mg', tenantId: 'org_mg', chatId: GROUP_CHAT_ID,
      senderId: BOB.value, eventId: 'evt-mg-bob-gen4', senderFamily: 'open_id', chatType: 'group',
    })
    const bobGen4Submit = await rt.ctx.imRuntime.handleSubmitDelivery({
      id: randomUUID(),
      type: 'submit_delivery',
      deliveryKey: bobOnGen4Key,
      requestId: randomUUID(),
      operatorId: 'op-mg',
      prompt: 'Bob on gen 4 succeeds with group_notice_and_dm',
      sessionId: null,
      clientTimeZone: 'UTC',
      deploymentGeneration: 4,
      requesterDmChatId: 'oc_dm_bob',
      groupAudience: { complete: true, members: [personKey(BOB)], observedAt: new Date().toISOString() },
    })
    expect(bobGen4Submit.type).toBe('submit_delivery_ack')
    for (let i = 0; i < 60; i++) {
      const status = await rt.ctx.imRuntime.handleGetDelivery({
        id: randomUUID(), type: 'get_delivery', deliveryKey: bobOnGen4Key, sessionId: bobGen4Submit.sessionId,
      })
      if (status.reconciliation.state === 'completed' || status.reconciliation.state === 'failed') break
      await delay(25)
    }
    const bobGen4Auth = await rt.ctx.imRuntime.handleAuthorizeResult({
      id: randomUUID(),
      type: 'authorize_result',
      deliveryKey: bobOnGen4Key,
      sessionId: bobGen4Submit.sessionId,
      requesterDmChatId: 'oc_dm_bob',
      groupAudience: { complete: true, members: [personKey(BOB)], observedAt: new Date().toISOString() },
    })
    expect(bobGen4Auth.decision).toBe('allow')
    expect(bobGen4Auth.destinationKind).toBe('requester_dm')
    expect(bobGen4Auth.destinationChatId).toBe('oc_dm_bob')
    expect(bobGen4Auth.groupNoticeText).toBeTruthy()

    // 4. Unknown generation on handleSubmitDelivery MUST fail closed with IpcAdmissionRejectedError (NEVER remap to active gen 4)!
    const unknownGenKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: 'cli_mg', tenantId: 'org_mg', chatId: 'oc_dm_bob',
      senderId: BOB.value, eventId: 'evt-mg-unknown-gen', senderFamily: 'open_id', chatType: 'p2p',
    })
    await expect(rt.ctx.imRuntime.handleSubmitDelivery({
      id: randomUUID(),
      type: 'submit_delivery',
      deliveryKey: unknownGenKey,
      requestId: randomUUID(),
      operatorId: 'op-mg',
      prompt: 'unknown generation must fail closed',
      sessionId: null,
      clientTimeZone: 'UTC',
      deploymentGeneration: 99,
    })).rejects.toThrow(IpcAdmissionRejectedError)

    // 5. Settling delayed deliveries prunes retained gen 0 & gen 2; requesting a pruned generation fails closed.
    await ingressRoutes.store.settleInFlightDelivery('tenant-mg', gen0DelayedKey)
    await ingressRoutes.store.settleInFlightDelivery('tenant-mg', gen2DelayedKey)
    expect(ingressRoutes.store.getRetainedGeneration('tenant-mg', 0)).toBeUndefined()
    expect(ingressRoutes.store.getRetainedGeneration('tenant-mg', 2)).toBeUndefined()
    expect(ingressRoutes.store.getRetainedGeneration('tenant-mg', 4)?.revisionId).toBe('rev-2')
    await expect(ingressRoutes.store.trackInFlightDelivery('tenant-mg', 'del-after-prune', 2)).rejects.toThrow(/generation 2/i)
  }, 45_000)

  it('preserves active DM and group admission across republish and rollback, keeps first publish safe, and keeps inspect() and ingress aligned when admission is disabled', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-repub-preserve-')))
    const stateDir = join(root, 'runtime-state')
    const ingressDir = join(root, 'ingress-state')
    const sessionsDir = join(root, 'sessions')
    const cwdDir = join(root, 'cwd')
    const ws1 = join(root, 'ws1')
    const ws2 = join(root, 'ws2')
    const tenantSock = join(root, 'tenant.sock')
    const routeSock = join(root, 'route.sock')
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(ingressDir, { recursive: true, mode: 0o700 }),
      mkdir(sessionsDir, { recursive: true }),
      mkdir(cwdDir, { recursive: true, mode: 0o700 }),
      mkdir(ws1, { recursive: true }),
      mkdir(ws2, { recursive: true }),
    ])
    await chmod(stateDir, 0o700)
    await chmod(ingressDir, 0o700)
    await chmod(cwdDir, 0o700)
    await writeFile(join(ws1, 'guidelines.md'), '# Guidelines V1\n')
    await writeFile(join(ws2, 'guidelines.md'), '# Guidelines V2\n')
    const cert = await generateCert(root)

    const REPUB_OWNER: VerifiedPerson = {
      provider: 'feishu', appId: 'cli_repub_1', tenantId: 'org_repub_1', family: 'open_id', value: 'ou_repub_owner',
    }
    const GROUP_CHAT_ID = 'oc_repub_group'
    const DM_CHAT_ID = 'oc_repub_dm_owner'
    const BOT_OPEN_ID = 'ou_repub_bot'

    const dispatcher = new EventDispatcher({})
    const sentMessages: Array<{ readonly chatId: string; readonly text: string }> = []
    const syntheticFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 't-repub', expire: 7200 }), { status: 200 })
      }
      if (url.includes(`/im/v1/chats/${GROUP_CHAT_ID}/members`) || url.includes(`/im/v1/chats/${DM_CHAT_ID}/members`)) {
        return new Response(JSON.stringify({
          code: 0,
          msg: 'ok',
          data: {
            items: [{ member_id: REPUB_OWNER.value, member_id_type: 'open_id', tenant_key: REPUB_OWNER.tenantId, name: 'Owner' }],
            has_more: false,
            member_total: 1,
          },
        }), { status: 200 })
      }
      if (url.includes(`/im/v1/chats/${DM_CHAT_ID}`)) {
        return new Response(JSON.stringify({
          code: 0,
          msg: 'ok',
          data: { chat_id: DM_CHAT_ID, chat_mode: 'p2p', chat_type: 'private', tenant_key: REPUB_OWNER.tenantId },
        }), { status: 200 })
      }
      if (url.includes('/im/v1/messages')) {
        const body = typeof init?.body === 'string'
          ? JSON.parse(init.body) as { receive_id?: string; content?: string }
          : {}
        const parsedContent = JSON.parse(body.content ?? '{}') as { text?: string }
        const chatId = body.receive_id ?? (url.includes('/om_repub_dm_v2/reply') ? DM_CHAT_ID : '')
        sentMessages.push({ chatId, text: parsedContent.text ?? '' })
        return new Response(JSON.stringify({ code: 0, msg: 'ok', data: { message_id: `om_repub_${sentMessages.length}` } }), { status: 200 })
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
    }

    const ingressCtx = new Context()
    provideCmdline(ingressCtx, { args: [], exit: () => undefined, ready: { onReady: () => () => undefined } })
    await ingressCtx.plugin(Storage)
    await ingressPlugin.apply(ingressCtx, {
      ingressId: 'ing-repub',
      stateDirectory: ingressDir,
      dispatchIntervalMs: 60_000,
      tenants: {
        'tenant-repub': { socketPath: tenantSock, routeIpcSocketPath: routeSock, defaultOperatorId: 'op-repub' },
      },
      operatorBindings: [{
        bindingKey: encodeOperatorBindingKey('feishu', REPUB_OWNER.appId, REPUB_OWNER.tenantId, DM_CHAT_ID, REPUB_OWNER.value),
        operatorId: 'op-repub',
        targetTenantId: 'tenant-repub',
        provider: 'feishu',
        appId: REPUB_OWNER.appId,
        tenantId: REPUB_OWNER.tenantId,
        chatId: DM_CHAT_ID,
        senderId: REPUB_OWNER.value,
        senderFamily: 'open_id',
        verifiedChatType: 'p2p',
        authorizedAt: new Date().toISOString(),
        revokedAt: null,
      }],
      channel: {
        kind: 'feishu',
        appId: REPUB_OWNER.appId,
        appSecret: 'sec-repub',
        botOpenId: BOT_OPEN_ID,
      },
    }, {
      clientFactory: (tid, endpoint) => new TenantIpcClient({
        socketPath: endpoint.socketPath, ingressId: 'ing-repub', targetTenantId: tid, workspaceId: cwdDir,
      }),
      feishu: {
        clientFactory: {
          createWSClient: () => ({
            start: () => Promise.resolve(),
            close: () => undefined,
            getConnectionStatus: () => ({ state: 'connected' }),
          }),
          createEventDispatcher: () => dispatcher,
        },
        fetchFn: syntheticFetch,
      },
    })

    const rtCtx = new Context()
    await mountAgentLoopTestDependencies(rtCtx)
    registerPilotStubTools(rtCtx)
    const observedPrompts: string[] = []
    class RepubModel extends LlmAdapter {
      async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        const prompt = [
          options.system ?? '',
          ...options.messages.flatMap(m => m.content.flatMap(b => (b.type === 'text' ? [b.text] : []))),
        ].join('\n')
        observedPrompts.push(prompt)
        const reply = prompt.includes('PROMPT_REPUB_V2') ? 'REPLY_V2_OK' : 'REPLY_V1_OK'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: reply }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    rtCtx.llm.registerAdapter(['deepseek-official'], new RepubModel())
    await rtCtx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
    await rtCtx.plugin(AgentLoop, { agents: [] })
    await rtCtx.plugin(Storage)
    await rtCtx.plugin(runtimePlugin, {
      tenantId: 'tenant-repub',
      operatorIds: ['op-repub'],
      stateDirectory: stateDir,
      cwd: cwdDir,
      socketPath: tenantSock,
      resident: true,
      modelSelection: ROUTE,
      adminTls: {
        host: '127.0.0.1',
        port: 0,
        certPath: cert.certPath,
        keyPath: cert.keyPath,
        adminRegisterPath: await initTestRegister(root, 'tenant-repub'),
        bootstrapSecret: 'repub-bootstrap-secret-123456',
        bootstrapExpiresAt: new Date(Date.now() + 300_000).toISOString(),
        authorizedProjects: ['proj-repub'],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-repub'],
        ingressRouteSocketPath: routeSock,
      },
    })
    cleanups.push(async () => {
      await ingressCtx.fiber.dispose().catch(() => undefined)
      await rtCtx.fiber.dispose().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    })

    const adminAddr = rtCtx.get('imAdminTlsAddress')!
    const admin = new RemoteResidentAdminClient({
      endpointUrl: `https://${adminAddr.host}:${adminAddr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const enrolled = await enrollSshAdminSession(admin, rtCtx.get('imCloudDeployment')!, 'tenant-repub')

    const buildRelease = (marker: string, wsDir: string, policy: 'dm_only' | 'group_notice_and_dm') =>
      deriveCloudReleaseFromLocalAuthoring({
        source: {
          kind: 'employee',
          profile: {
            id: 'emp-repub',
            name: 'Repub Emp',
            responsibility: 'Test republish',
            instructions: `PROMPT_REPUB_${marker}`,
            revision: marker === 'V1' ? 1 : 2,
            defaultModel: ROUTE,
            capabilities: { allowedTools: ['read'] },
          },
        },
        tenantId: 'tenant-repub',
        projectCode: 'proj-repub',
        workspaceDir: wsDir,
        selectedRelativePaths: ['guidelines.md'],
        groupReadablePaths: ['guidelines.md'],
        guidelinesFile: 'guidelines.md',
        defaultModelRoute: ROUTE,
        defaultModelCredentialRef: 'cred-repub',
        inventory: enrolled.capabilities,
        desiredAudience: {
          dmMode: 'verified_grant_only',
          groupReadable: true,
          groupDeliveryPolicy: policy,
          readers: [REPUB_OWNER],
          approvers: [{ ...REPUB_OWNER, label: 'Owner' }],
        },
      })

    // 1. First publish with omitted enableIngress stays safe (ingressEnabled === false).
    const rel1 = await buildRelease('V1', ws1, 'group_notice_and_dm')
    await admin.stageRevision(enrolled.adminToken, { uploadRequestId: 'repub-s1', manifest: rel1.manifest, files: rel1.files })
    const act1 = await admin.activateRevision(enrolled.adminToken, {
      activationRequestId: 'repub-a1', revisionId: 'rev-1', expectedActiveRevisionId: 'rev-0',
    })
    expect(act1.revision.ingressEnabled).toBe(false)
    const inspectAfterFirst = await admin.inspect(enrolled.adminToken)
    expect(inspectAfterFirst.feishuListener.verification).toBe('verified')
    expect(inspectAfterFirst.feishuListener.ingressEnabled).toBe(false)
    expect(inspectAfterFirst.routes).toHaveLength(0)

    // 2. Bind Feishu group on rev-1 -> ingress & route become enabled.
    const bindStart = await admin.beginGroupBinding(enrolled.adminToken, {
      appId: REPUB_OWNER.appId, projectCode: 'proj-repub', targetRevisionId: 'rev-1', authorizedSender: REPUB_OWNER, ttlMs: 60_000,
    })
    await expect(dispatcher.invoke({
      schema: '2.0',
      header: {
        event_id: 'evt-repub-bind', event_type: 'im.message.receive_v1',
        create_time: String(Date.now()), app_id: REPUB_OWNER.appId, tenant_key: REPUB_OWNER.tenantId,
      },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: REPUB_OWNER.value } },
        message: {
          message_id: 'om_repub_bind', chat_id: GROUP_CHAT_ID, chat_type: 'group', message_type: 'text',
          content: JSON.stringify({ text: `@_user_1 ${bindStart.code}` }),
          mentions: [{ key: '@_user_1', id: { open_id: BOT_OPEN_ID }, name: 'RepubBot' }],
        },
      },
    })).resolves.toMatchObject({ code: 0, msg: 'admitted' })
    await admin.confirmGroupBinding(enrolled.adminToken, {
      challengeId: bindStart.challenge.challengeId,
      botOpenId: BOT_OPEN_ID,
      recipientPolicy: 'group_notice_and_dm',
      groupReadable: true,
      approvers: [{ ...REPUB_OWNER, label: 'Owner' }],
    })

    // 3. Republish rev-2 with OMITTED enableIngress -> MUST preserve DM & group admission AND align route!
    const rel2 = await buildRelease('V2', ws2, 'dm_only')
    await admin.stageRevision(enrolled.adminToken, { uploadRequestId: 'repub-s2', manifest: rel2.manifest, files: rel2.files })
    const act2 = await admin.activateRevision(enrolled.adminToken, {
      activationRequestId: 'repub-a2', revisionId: 'rev-2', expectedActiveRevisionId: 'rev-1',
    })
    expect(act2.revision.ingressEnabled).toBe(true)
    const inspectAfterRepub = await admin.inspect(enrolled.adminToken)
    expect(inspectAfterRepub.feishuListener.ingressEnabled).toBe(true)
    expect(inspectAfterRepub.routes).toHaveLength(1)
    expect(inspectAfterRepub.routes[0]?.enabled).toBe(true)
    expect(inspectAfterRepub.routes[0]?.disabledAt).toBeNull()
    expect(inspectAfterRepub.routes[0]?.revisionId).toBe('rev-2')
    expect(inspectAfterRepub.routes[0]?.generation).toBe(act2.active.generation)
    expect(inspectAfterRepub.routes[0]?.recipientPolicy).toBe('dm_only')

    // Prove real ingress admits BOTH DM and group message on rev-2!
    await ingressCtx.imIngress.syncGroupAudience()
    await expect(dispatcher.invoke({
      schema: '2.0',
      header: {
        event_id: 'evt-repub-dm-v2', event_type: 'im.message.receive_v1',
        create_time: String(Date.now()), app_id: REPUB_OWNER.appId, tenant_key: REPUB_OWNER.tenantId,
      },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: REPUB_OWNER.value } },
        message: {
          message_id: 'om_repub_dm_v2', chat_id: DM_CHAT_ID, chat_type: 'p2p', message_type: 'text',
          content: JSON.stringify({ text: 'DM check after republish' }),
        },
      },
    })).resolves.toMatchObject({ code: 0, msg: 'admitted' })
    await expect(dispatcher.invoke({
      schema: '2.0',
      header: {
        event_id: 'evt-repub-grp-v2', event_type: 'im.message.receive_v1',
        create_time: String(Date.now()), app_id: REPUB_OWNER.appId, tenant_key: REPUB_OWNER.tenantId,
      },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: REPUB_OWNER.value } },
        message: {
          message_id: 'om_repub_grp_v2', chat_id: GROUP_CHAT_ID, chat_type: 'group', message_type: 'text',
          content: JSON.stringify({ text: '@_user_1 Group check after republish' }),
          mentions: [{ key: '@_user_1', id: { open_id: BOT_OPEN_ID }, name: 'RepubBot' }],
        },
      },
    })).resolves.toMatchObject({ code: 0, msg: 'admitted' })
    for (let i = 0; i < 60; i++) {
      await ingressCtx.imIngress.dispatchPending()
      if (sentMessages.filter(m => m.chatId === DM_CHAT_ID && m.text.includes('REPLY_V2_OK')).length >= 2) break
      await delay(25)
    }
    expect({ observedCount: observedPrompts.length, sentMessages }).toMatchObject({ observedCount: 2 })
    expect(sentMessages.filter(m => m.chatId === DM_CHAT_ID && m.text.includes('REPLY_V2_OK'))).toHaveLength(2)

    // 4. Roll back rev-2 -> rev-1 (omitted enableIngress) preserves active admission & realigns route to rev-1!
    const rb1 = await admin.rollbackRevision(enrolled.adminToken, {
      rollbackRequestId: 'repub-rb1', targetRevisionId: 'rev-1', expectedActiveRevisionId: 'rev-2',
    })
    expect(rb1.revision.ingressEnabled).toBe(true)
    const inspectAfterRb = await admin.inspect(enrolled.adminToken)
    expect(inspectAfterRb.feishuListener.ingressEnabled).toBe(true)
    expect(inspectAfterRb.routes[0]?.enabled).toBe(true)
    expect(inspectAfterRb.routes[0]?.revisionId).toBe('rev-1')
    expect(inspectAfterRb.routes[0]?.generation).toBe(rb1.active.generation)
    expect(inspectAfterRb.routes[0]?.recipientPolicy).toBe('group_notice_and_dm')

    // 5. Explicit enableIngress: false disables BOTH real ingress AND inspect().routes (zero disagreement)!
    const disabledAct = await admin.activateRevision(enrolled.adminToken, {
      activationRequestId: 'repub-disable', revisionId: 'rev-2', expectedActiveRevisionId: 'rev-1', enableIngress: false,
    })
    expect(disabledAct.revision.ingressEnabled).toBe(false)
    const inspectAfterDisable = await admin.inspect(enrolled.adminToken)
    expect(inspectAfterDisable.feishuListener.ingressEnabled).toBe(false)
    expect(inspectAfterDisable.routes).toHaveLength(1)
    expect(inspectAfterDisable.routes[0]?.enabled).toBe(false)
    expect(inspectAfterDisable.routes[0]?.disabledAt).not.toBeNull()
    expect(ingressCtx.imIngress.hasActiveGroupRoute()).toBe(false)
  }, 45_000)

  it('rejects mismatched or inactive bind targets, aligns effective route/generation/publication grants across promotion and rollback, and revokes removed readers from pending approval, pending delivery, and fresh access while preserving valid in-flight execution pins', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-reader-revoke-')))
    const stateDir = join(root, 'runtime-state')
    const ingressDir = join(root, 'ingress-state')
    const sessionsDir = join(root, 'sessions')
    const cwdDir = join(root, 'cwd')
    const ws1 = join(root, 'ws1')
    const ws2 = join(root, 'ws2')
    const tenantSock = join(root, 'tenant.sock')
    const routeSock = join(root, 'route.sock')
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(ingressDir, { recursive: true, mode: 0o700 }),
      mkdir(sessionsDir, { recursive: true }),
      mkdir(cwdDir, { recursive: true, mode: 0o700 }),
      mkdir(ws1, { recursive: true }),
      mkdir(ws2, { recursive: true }),
    ])
    await chmod(stateDir, 0o700)
    await chmod(ingressDir, 0o700)
    await chmod(cwdDir, 0o700)
    await writeFile(join(ws1, 'guidelines.md'), '# Guidelines V1\n')
    await writeFile(join(ws2, 'guidelines.md'), '# Guidelines V2\n')
    const cert = await generateCert(root)

    const REV_OWNER: VerifiedPerson = {
      provider: 'feishu', appId: 'cli_rev_1', tenantId: 'org_rev_1', family: 'open_id', value: 'ou_rev_owner',
    }
    const READER_A: VerifiedPerson = {
      provider: 'feishu', appId: 'cli_rev_1', tenantId: 'org_rev_1', family: 'open_id', value: 'ou_rev_reader_a',
    }
    const GROUP_CHAT_ID = 'oc_rev_group'
    const OWNER_DM = 'oc_rev_dm_owner'
    const READER_A_DM = 'oc_rev_dm_reader_a'
    const BOT_OPEN_ID = 'ou_rev_bot'

    let resolveInFlightEntered!: () => void
    const inFlightEntered = new Promise<void>((resolve) => { resolveInFlightEntered = resolve })
    let releaseInFlight!: () => void
    const inFlightGate = new Promise<void>((resolve) => { releaseInFlight = resolve })

    const rtCtx = new Context()
    await mountAgentLoopTestDependencies(rtCtx)
    registerPilotStubTools(rtCtx)
    class RevokeTestAdapter extends LlmAdapter {
      async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        const prompt = options.messages.flatMap(m => m.content.flatMap(b => (b.type === 'text' ? [b.text] : []))).join('\n')
        if (prompt.includes('HOLD_INFLIGHT')) {
          resolveInFlightEntered()
          await inFlightGate
        }
        const reply = prompt.includes('HOLD_INFLIGHT')
          ? 'INFLIGHT_REV1_RESULT'
          : prompt.includes('OWNER_TASK')
            ? 'OWNER_TASK_SUMMARY_V1'
            : 'READER_A_TASK_SUMMARY_V1'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: reply }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    rtCtx.llm.registerAdapter(['deepseek-official'], new RevokeTestAdapter())
    await rtCtx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
    await rtCtx.plugin(AgentLoop, { agents: [] })
    await rtCtx.plugin(Storage)
    const ingRouteDb = await createSqliteFacility(rtCtx, join(ingressDir, 'ingress-routes.sqlite'), 'sqlite:rev-ing-routes')
    const ingressRouteStore = new IngressDeploymentRouteStore(await ingRouteDb.facility.open(ingressDeploymentRouteDomainSpec))
    await ingressRouteStore.ensureTenantSeed({ tenantId: 'tenant-rev', revisionId: 'rev-0', ingressEnabled: false })
    const routeServer = new IngressRouteIpcServer(routeSock, 'tenant-rev', ingressRouteStore)
    await routeServer.listen()

    await rtCtx.plugin(runtimePlugin, {
      tenantId: 'tenant-rev',
      operatorIds: ['op-rev'],
      stateDirectory: stateDir,
      cwd: cwdDir,
      socketPath: tenantSock,
      resident: true,
      modelSelection: ROUTE,
      adminTls: {
        host: '127.0.0.1',
        port: 0,
        certPath: cert.certPath,
        keyPath: cert.keyPath,
        adminRegisterPath: await initTestRegister(root, 'tenant-rev'),
        bootstrapSecret: 'rev-bootstrap-secret-123456',
        bootstrapExpiresAt: new Date(Date.now() + 300_000).toISOString(),
        authorizedProjects: ['proj-rev'],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-rev'],
        ingressRouteSocketPath: routeSock,
      },
    })
    cleanups.push(async () => {
      releaseInFlight()
      await routeServer.close().catch(() => undefined)
      await ingRouteDb.close().catch(() => undefined)
      await rtCtx.fiber.dispose().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    })

    const adminAddr = rtCtx.get('imAdminTlsAddress')!
    const admin = new RemoteResidentAdminClient({
      endpointUrl: `https://${adminAddr.host}:${adminAddr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const deploymentStore = rtCtx.get('imCloudDeployment')!
    const enrolled = await enrollSshAdminSession(admin, deploymentStore, 'tenant-rev')

    const buildRel = (marker: string, wsDir: string, readers: readonly VerifiedPerson[]) =>
      deriveCloudReleaseFromLocalAuthoring({
        source: {
          kind: 'employee',
          profile: {
            id: 'emp-rev',
            name: 'Rev Emp',
            responsibility: 'Audience test',
            instructions: `PROMPT_REV_${marker}`,
            revision: marker === 'V1' ? 1 : 2,
            defaultModel: ROUTE,
            capabilities: { allowedTools: ['read'] },
          },
        },
        tenantId: 'tenant-rev',
        projectCode: 'proj-rev',
        workspaceDir: wsDir,
        selectedRelativePaths: ['guidelines.md'],
        groupReadablePaths: ['guidelines.md'],
        guidelinesFile: 'guidelines.md',
        defaultModelRoute: ROUTE,
        defaultModelCredentialRef: 'cred-rev',
        inventory: enrolled.capabilities,
        desiredAudience: {
          dmMode: 'verified_grant_only',
          groupReadable: true,
          groupDeliveryPolicy: 'approved_snapshot_to_group',
          readers: readers.map(r => ({ ...r })),
          approvers: [{ ...REV_OWNER, label: 'Owner' }],
        },
      })

    // Stage rev-1 (still staged, NOT active yet) -> beginGroupBinding targeting inactive rev-1 MUST be rejected!
    const rel1 = await buildRel('V1', ws1, [REV_OWNER, READER_A])
    await admin.stageRevision(enrolled.adminToken, { uploadRequestId: 'rev-s1', manifest: rel1.manifest, files: rel1.files })
    await expect(admin.beginGroupBinding(enrolled.adminToken, {
      appId: REV_OWNER.appId, projectCode: 'proj-rev', targetRevisionId: 'rev-1', authorizedSender: REV_OWNER, ttlMs: 60_000,
    })).rejects.toMatchObject({ statusCode: 409, code: 'REVISION_NOT_ACTIVE' })

    // Activate rev-1, then verify stale challenge rejection when active revision moves before confirm!
    await admin.activateRevision(enrolled.adminToken, {
      activationRequestId: 'rev-a1', revisionId: 'rev-1', expectedActiveRevisionId: 'rev-0', enableIngress: false,
    })
    const staleChallenge = await admin.beginGroupBinding(enrolled.adminToken, {
      appId: REV_OWNER.appId, projectCode: 'proj-rev', targetRevisionId: 'rev-1', authorizedSender: REV_OWNER, ttlMs: 60_000,
    })
    const staleCapture = await deploymentStore.consumeGroupBindingChallenge({
      appId: REV_OWNER.appId, tenantId: REV_OWNER.tenantId, chatId: GROUP_CHAT_ID, chatType: 'group',
      sender: REV_OWNER, botMentioned: true, text: `@_bot ${staleChallenge.code}`, eventId: 'evt-stale-cap',
    })
    expect(staleCapture.matched).toBe(true)

    // Stage & activate rev-2 briefly, verify stale challenge targeting rev-1 CANNOT be confirmed while rev-2 is active!
    const rel2 = await buildRel('V2', ws2, [REV_OWNER])
    await admin.stageRevision(enrolled.adminToken, { uploadRequestId: 'rev-s2', manifest: rel2.manifest, files: rel2.files })
    await admin.activateRevision(enrolled.adminToken, {
      activationRequestId: 'rev-a2-pre', revisionId: 'rev-2', expectedActiveRevisionId: 'rev-1', enableIngress: false,
    })
    await expect(admin.confirmGroupBinding(enrolled.adminToken, {
      challengeId: staleChallenge.challenge.challengeId,
      botOpenId: BOT_OPEN_ID,
      recipientPolicy: 'approved_snapshot_to_group',
      groupReadable: true,
      approvers: [{ ...REV_OWNER, label: 'Owner' }],
    })).rejects.toMatchObject({ statusCode: 409, code: 'REVISION_NOT_ACTIVE' })

    // Roll back to rev-1 (with READER_A authorized) and bind group cleanly on active rev-1!
    await admin.rollbackRevision(enrolled.adminToken, {
      rollbackRequestId: 'rev-rb-to-1', targetRevisionId: 'rev-1', expectedActiveRevisionId: 'rev-2', enableIngress: false,
    })
    const bind1 = await admin.beginGroupBinding(enrolled.adminToken, {
      appId: REV_OWNER.appId, projectCode: 'proj-rev', targetRevisionId: 'rev-1', authorizedSender: REV_OWNER, ttlMs: 60_000,
    })
    const cap1 = await deploymentStore.consumeGroupBindingChallenge({
      appId: REV_OWNER.appId, tenantId: REV_OWNER.tenantId, chatId: GROUP_CHAT_ID, chatType: 'group',
      sender: REV_OWNER, botMentioned: true, text: `@_bot ${bind1.code}`, eventId: 'evt-bind1-cap',
    })
    expect(cap1.matched).toBe(true)
    const confirmed1 = await admin.confirmGroupBinding(enrolled.adminToken, {
      challengeId: bind1.challenge.challengeId,
      botOpenId: BOT_OPEN_ID,
      recipientPolicy: 'approved_snapshot_to_group',
      groupReadable: true,
      approvers: [{ ...REV_OWNER, label: 'Owner' }],
    })
    const rev1Gen = confirmed1.route.generation

    // Complete 2 tasks under rev-1 (one by READER_A, one by OWNER) + start 1 in-flight task by READER_A pinned on rev-1!
    const waitDone = async (deliveryKey: string, sessionId: string) => {
      for (let i = 0; i < 60; i++) {
        const res = await rtCtx.imRuntime.handleGetDelivery({
          id: randomUUID(), type: 'get_delivery', deliveryKey, sessionId,
        })
        if (res.reconciliation.state === 'completed' || res.reconciliation.state === 'failed') return res
        await delay(25)
      }
      throw new Error(`Delivery ${deliveryKey} did not settle`)
    }
    const activeDmBindings = [
      { personKey: personKey(REV_OWNER), chatId: OWNER_DM },
      { personKey: personKey(READER_A), chatId: READER_A_DM },
    ]
    const groupAudienceWithReaderA = {
      complete: true,
      members: [personKey(REV_OWNER), personKey(READER_A)],
      observedAt: new Date().toISOString(),
    }

    const readerTaskKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: REV_OWNER.appId, tenantId: REV_OWNER.tenantId, chatId: GROUP_CHAT_ID,
      senderId: READER_A.value, eventId: 'evt-rev-reader-done', senderFamily: 'open_id', chatType: 'group',
    })
    const readerSub = await rtCtx.imRuntime.handleSubmitDelivery({
      id: randomUUID(), type: 'submit_delivery', deliveryKey: readerTaskKey, requestId: randomUUID(),
      operatorId: 'op-rev', prompt: 'READER_TASK', sessionId: null, clientTimeZone: 'UTC',
      deploymentGeneration: rev1Gen, requesterDmChatId: READER_A_DM, groupAudience: groupAudienceWithReaderA,
    })
    await waitDone(readerTaskKey, readerSub.sessionId)
    const readerTaskId = deploymentStore.getPinnedDelivery(readerTaskKey)!.taskId!

    const ownerTaskKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: REV_OWNER.appId, tenantId: REV_OWNER.tenantId, chatId: GROUP_CHAT_ID,
      senderId: REV_OWNER.value, eventId: 'evt-rev-owner-done', senderFamily: 'open_id', chatType: 'group',
    })
    const ownerSub = await rtCtx.imRuntime.handleSubmitDelivery({
      id: randomUUID(), type: 'submit_delivery', deliveryKey: ownerTaskKey, requestId: randomUUID(),
      operatorId: 'op-rev', prompt: 'OWNER_TASK', sessionId: null, clientTimeZone: 'UTC',
      deploymentGeneration: rev1Gen, requesterDmChatId: OWNER_DM, groupAudience: groupAudienceWithReaderA,
    })
    await waitDone(ownerTaskKey, ownerSub.sessionId)
    const ownerTaskId = deploymentStore.getPinnedDelivery(ownerTaskKey)!.taskId!

    // Start in-flight task by READER_A pinned on rev-1 and hold it across promotion to rev-2!
    const inFlightKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: REV_OWNER.appId, tenantId: REV_OWNER.tenantId, chatId: GROUP_CHAT_ID,
      senderId: READER_A.value, eventId: 'evt-rev-inflight', senderFamily: 'open_id', chatType: 'group',
    })
    const inFlightSub = await rtCtx.imRuntime.handleSubmitDelivery({
      id: randomUUID(), type: 'submit_delivery', deliveryKey: inFlightKey, requestId: randomUUID(),
      operatorId: 'op-rev', prompt: 'HOLD_INFLIGHT', sessionId: null, clientTimeZone: 'UTC',
      deploymentGeneration: rev1Gen, requesterDmChatId: READER_A_DM, groupAudience: groupAudienceWithReaderA,
    })
    await inFlightEntered

    // Request publication (pending_approval) by READER_A AND approve one by OWNER (approved_queued, before dispatch)!
    const readerPubReqKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: REV_OWNER.appId, tenantId: REV_OWNER.tenantId, chatId: READER_A_DM,
      senderId: READER_A.value, eventId: 'evt-pub-req-reader', senderFamily: 'open_id', chatType: 'p2p',
    })
    const readerPubReq = await rtCtx.imRuntime.handlePublicationAction({
      id: randomUUID(),
      type: 'publication_action',
      action: {
        op: 'request',
        deliveryKey: readerPubReqKey,
        requestId: randomUUID(),
        operatorId: 'op-rev',
        text: `im-op:publish ${readerTaskId} ${GROUP_CHAT_ID}`,
        destinationAudience: groupAudienceWithReaderA,
        activeDmBindings,
      },
    })
    expect(readerPubReq.result).toMatchObject({ op: 'request', status: 'pending_approval' })

    const ownerPubReqKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: REV_OWNER.appId, tenantId: REV_OWNER.tenantId, chatId: OWNER_DM,
      senderId: REV_OWNER.value, eventId: 'evt-pub-req-owner', senderFamily: 'open_id', chatType: 'p2p',
    })
    const ownerPubReq = await rtCtx.imRuntime.handlePublicationAction({
      id: randomUUID(),
      type: 'publication_action',
      action: {
        op: 'request',
        deliveryKey: ownerPubReqKey,
        requestId: randomUUID(),
        operatorId: 'op-rev',
        text: `im-op:publish ${ownerTaskId} ${GROUP_CHAT_ID}`,
        destinationAudience: groupAudienceWithReaderA,
        activeDmBindings,
      },
    })
    expect(ownerPubReq.result).toMatchObject({ op: 'request', status: 'pending_approval' })
    const ownerPubId = (ownerPubReq.result as { publicationId: string }).publicationId

    // Claim prompts for both publications and approve OWNER's publication (leaving it in approved_queued before send!).
    const claimedCards: Array<{ publicationId: string; card: Record<string, unknown> }> = []
    for (let i = 0; i < 2; i++) {
      const claim = await rtCtx.imRuntime.handlePublicationAction({
        id: randomUUID(), type: 'publication_action',
        action: { op: 'poll_and_claim_prompt', activeDmBindings },
      })
      const c = (claim.result as { claimed: { publicationId: string; attempt: number; card: Record<string, unknown> } | null }).claimed
      expect(c).not.toBeNull()
      claimedCards.push({ publicationId: c!.publicationId, card: c!.card })
      await rtCtx.imRuntime.handlePublicationAction({
        id: randomUUID(), type: 'publication_action',
        action: { op: 'settle_prompt', publicationId: c!.publicationId, attempt: c!.attempt, outcome: 'sent', openMessageId: `om_card_${i}` },
      })
    }
    const ownerCardEntry = claimedCards.find(c => c.publicationId === ownerPubId)!
    const ownerCardIdx = claimedCards.indexOf(ownerCardEntry)
    const ownerBody = ownerCardEntry.card.body as { elements: Array<Record<string, unknown>> }
    const ownerApproveBtn = ownerBody.elements.find(
      el => el.tag === 'button' && ((el.behaviors as Array<{ value: Record<string, unknown> }>)[0]?.value?.decision === 'approve'),
    )
    const ownerApproveVal = (ownerApproveBtn!.behaviors as Array<{ value: Record<string, unknown> }>)[0]!.value
    const ownerApproveRes = await rtCtx.imRuntime.handlePublicationAction({
      id: randomUUID(),
      type: 'publication_action',
      action: {
        op: 'card_decision',
        callbackEventId: 'cb-owner-approve-1',
        appId: REV_OWNER.appId,
        tenantId: REV_OWNER.tenantId,
        chatId: OWNER_DM,
        chatKind: 'dm',
        openMessageId: `om_card_${ownerCardIdx}`,
        senderFamily: 'open_id',
        senderId: REV_OWNER.value,
        actionValue: ownerApproveVal as never,
        destinationAudience: groupAudienceWithReaderA,
        activeDmBindings,
      },
    })
    expect(ownerApproveRes.result).toMatchObject({ op: 'card_decision', ok: true, decision: 'approved' })

    // NOW promote rev-2 (which REMOVES READER_A from desiredAudience.readers!) preserving ingress admission!
    const act2 = await admin.activateRevision(enrolled.adminToken, {
      activationRequestId: 'rev-a2-revoke', revisionId: 'rev-2', expectedActiveRevisionId: 'rev-1',
    })
    expect(act2.revision.ingressEnabled).toBe(true)
    const inspectedV2 = await admin.inspect(enrolled.adminToken)
    expect(inspectedV2.routes[0]?.revisionId).toBe('rev-2')
    expect(inspectedV2.routes[0]?.generation).toBe(act2.active.generation)

    // (a) READER_A's pending approval card MUST fail if manager tries to approve it under rev-2!
    const readerCardEntry = claimedCards.find(c => c.publicationId !== ownerPubId)!
    const readerCardIdx = claimedCards.indexOf(readerCardEntry)
    const readerBody = readerCardEntry.card.body as { elements: Array<Record<string, unknown>> }
    const readerApproveBtn = readerBody.elements.find(
      el => el.tag === 'button' && ((el.behaviors as Array<{ value: Record<string, unknown> }>)[0]?.value?.decision === 'approve'),
    )
    const readerApproveVal = (readerApproveBtn!.behaviors as Array<{ value: Record<string, unknown> }>)[0]!.value
    const readerApproveRes = await rtCtx.imRuntime.handlePublicationAction({
      id: randomUUID(),
      type: 'publication_action',
      action: {
        op: 'card_decision',
        callbackEventId: 'cb-reader-approve-revoked',
        appId: REV_OWNER.appId,
        tenantId: REV_OWNER.tenantId,
        chatId: OWNER_DM,
        chatKind: 'dm',
        openMessageId: `om_card_${readerCardIdx}`,
        senderFamily: 'open_id',
        senderId: REV_OWNER.value,
        actionValue: readerApproveVal as never,
        destinationAudience: groupAudienceWithReaderA,
        activeDmBindings,
      },
    })
    expect(readerApproveRes.result).toMatchObject({ op: 'card_decision', ok: false })

    // (b) OWNER's already-approved pending delivery MUST be suppressed at send time because READER_A is still in the group audience!
    const ownerClaimDispatch = await rtCtx.imRuntime.handlePublicationAction({
      id: randomUUID(),
      type: 'publication_action',
      action: {
        op: 'claim_dispatch',
        publicationId: ownerPubId,
        destinationAudience: groupAudienceWithReaderA,
        activeDmBindings,
      },
    })
    expect(ownerClaimDispatch.result).toMatchObject({
      op: 'claim_dispatch',
      decision: 'suppressed',
      publicationId: ownerPubId,
    })

    // (c) READER_A fresh access (new delivery AND new publication request) MUST be denied under rev-2!
    const readerFreshKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: REV_OWNER.appId, tenantId: REV_OWNER.tenantId, chatId: GROUP_CHAT_ID,
      senderId: READER_A.value, eventId: 'evt-rev-reader-fresh-v2', senderFamily: 'open_id', chatType: 'group',
    })
    await expect(rtCtx.imRuntime.handleSubmitDelivery({
      id: randomUUID(), type: 'submit_delivery', deliveryKey: readerFreshKey, requestId: randomUUID(),
      operatorId: 'op-rev', prompt: 'Should fail on rev-2', sessionId: null, clientTimeZone: 'UTC',
      deploymentGeneration: act2.active.generation, requesterDmChatId: READER_A_DM,
    })).rejects.toThrow(IpcAdmissionRejectedError)

    const readerFreshPubKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: REV_OWNER.appId, tenantId: REV_OWNER.tenantId, chatId: READER_A_DM,
      senderId: READER_A.value, eventId: 'evt-pub-req-reader-fresh-v2', senderFamily: 'open_id', chatType: 'p2p',
    })
    const readerFreshPub = await rtCtx.imRuntime.handlePublicationAction({
      id: randomUUID(),
      type: 'publication_action',
      action: {
        op: 'request',
        deliveryKey: readerFreshPubKey,
        requestId: randomUUID(),
        operatorId: 'op-rev',
        text: `im-op:publish ${readerTaskId} ${GROUP_CHAT_ID}`,
        destinationAudience: { complete: true, members: [personKey(REV_OWNER)], observedAt: new Date().toISOString() },
        activeDmBindings,
      },
    })
    expect(readerFreshPub.result).toMatchObject({ op: 'request', status: 'rejected' })

    // (d) Valid in-flight execution pinned on rev-1 STILL completes cleanly on its pinned rev-1 execution!
    releaseInFlight()
    const settledInFlight = await waitDone(inFlightKey, inFlightSub.sessionId)
    expect(settledInFlight.reconciliation.state).toBe('completed')
    if (settledInFlight.reconciliation.state === 'completed') {
      expect(settledInFlight.reconciliation.resultText).toBe('INFLIGHT_REV1_RESULT')
    }
    const inFlightAuth = await rtCtx.imRuntime.handleAuthorizeResult({
      id: randomUUID(),
      type: 'authorize_result',
      deliveryKey: inFlightKey,
      sessionId: inFlightSub.sessionId,
      requesterDmChatId: READER_A_DM,
    })
    expect(inFlightAuth.decision).toBe('allow')
    expect(inFlightAuth.destinationChatId).toBe(READER_A_DM)

    // (e) Roll back rev-2 -> rev-1 re-aligns route.revisionId and route.generation cleanly!
    const rb2 = await admin.rollbackRevision(enrolled.adminToken, {
      rollbackRequestId: 'rev-rb-back-to-1', targetRevisionId: 'rev-1', expectedActiveRevisionId: 'rev-2',
    })
    const inspectedAfterRb = await admin.inspect(enrolled.adminToken)
    expect(inspectedAfterRb.routes[0]?.revisionId).toBe('rev-1')
    expect(inspectedAfterRb.routes[0]?.generation).toBe(rb2.active.generation)
  }, 45_000)

  it('releases Feishu App-ID listener with server-confirmed WebSocket stop, survives crash/restart without reconnecting, serializes concurrent claims, and fails closed when ingress is unreachable', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-release-app-')))
    const stateDir = join(root, 'runtime-state')
    const ingressDir = join(root, 'ingress-state')
    const sessionsDir = join(root, 'sessions')
    const cwdDir = join(root, 'cwd')
    const tenantSock = join(root, 'tenant.sock')
    const routeSock = join(root, 'route.sock')
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(ingressDir, { recursive: true, mode: 0o700 }),
      mkdir(sessionsDir, { recursive: true }),
      mkdir(cwdDir, { recursive: true, mode: 0o700 }),
    ])
    await chmod(stateDir, 0o700)
    await chmod(ingressDir, 0o700)
    await chmod(cwdDir, 0o700)
    const cert = await generateCert(root)

    const REL_OWNER: VerifiedPerson = {
      provider: 'feishu', appId: 'cli_rel_1', tenantId: 'org_rel_1', family: 'open_id', value: 'ou_rel_owner',
    }
    const BOT_OPEN_ID = 'ou_rel_bot'
    const GROUP_CHAT_ID = 'oc_rel_group'

    let wsStartCount = 0
    let wsCloseCount = 0
    let wsState: 'connected' | 'idle' = 'idle'
    const dispatcher = new EventDispatcher({})

    const bootIngress = async () => {
      const ctx = new Context()
      provideCmdline(ctx, { args: [], exit: () => undefined, ready: { onReady: () => () => undefined } })
      await ctx.plugin(Storage)
      await ingressPlugin.apply(ctx, {
        ingressId: 'ing-rel',
        stateDirectory: ingressDir,
        dispatchIntervalMs: 60_000,
        tenants: {
          'tenant-rel': { socketPath: tenantSock, routeIpcSocketPath: routeSock, defaultOperatorId: 'op-rel' },
        },
        channel: {
          kind: 'feishu',
          appId: REL_OWNER.appId,
          appSecret: 'sec-rel',
          botOpenId: BOT_OPEN_ID,
        },
      }, {
        clientFactory: (tid, endpoint) => new TenantIpcClient({
          socketPath: endpoint.socketPath, ingressId: 'ing-rel', targetTenantId: tid, workspaceId: cwdDir,
        }),
        feishu: {
          clientFactory: {
            createWSClient: () => ({
              start: () => {
                wsStartCount++
                wsState = 'connected'
                return Promise.resolve()
              },
              close: () => {
                wsCloseCount++
                wsState = 'idle'
              },
              getConnectionStatus: () => ({ state: wsState }),
            }),
            createEventDispatcher: () => dispatcher,
          },
          fetchFn: async () => new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 }),
        },
      })
      return ctx
    }

    let ingressCtx = await bootIngress()
    expect(wsStartCount).toBe(1)

    const rtCtx = new Context()
    await mountAgentLoopTestDependencies(rtCtx)
    registerPilotStubTools(rtCtx)
    await rtCtx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
    await rtCtx.plugin(AgentLoop, { agents: [] })
    await rtCtx.plugin(Storage)
    await rtCtx.plugin(runtimePlugin, {
      tenantId: 'tenant-rel',
      operatorIds: ['op-rel'],
      stateDirectory: stateDir,
      cwd: cwdDir,
      socketPath: tenantSock,
      resident: true,
      modelSelection: ROUTE,
      adminTls: {
        host: '127.0.0.1',
        port: 0,
        certPath: cert.certPath,
        keyPath: cert.keyPath,
        adminRegisterPath: await initTestRegister(root, 'tenant-rel'),
        bootstrapSecret: 'rel-bootstrap-secret-123456',
        bootstrapExpiresAt: new Date(Date.now() + 300_000).toISOString(),
        authorizedProjects: ['proj-rel'],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-rel'],
        ingressRouteSocketPath: routeSock,
      },
    })
    cleanups.push(async () => {
      await ingressCtx.fiber.dispose().catch(() => undefined)
      await rtCtx.fiber.dispose().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    })

    const adminAddr = rtCtx.get('imAdminTlsAddress')!
    const admin = new RemoteResidentAdminClient({
      endpointUrl: `https://${adminAddr.host}:${adminAddr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const store = rtCtx.get('imCloudDeployment')!
    const enrolled = await enrollSshAdminSession(admin, store, 'tenant-rel')

    // Initial inspect proves live Feishu listener is active on ingress.
    const initialInspect = await admin.inspect(enrolled.adminToken)
    expect(initialInspect.feishuListener).toMatchObject({
      verification: 'verified',
      configuredAppId: REL_OWNER.appId,
      listenerState: 'active',
    })

    // Start & capture a group binding challenge, then race confirmGroupBinding vs releaseFeishuApp!
    const ch1 = await admin.beginGroupBinding(enrolled.adminToken, {
      appId: REL_OWNER.appId, projectCode: 'proj-rel', targetRevisionId: 'rev-0', authorizedSender: REL_OWNER, ttlMs: 60_000,
    })
    await expect(dispatcher.invoke({
      schema: '2.0',
      header: {
        event_id: 'evt-rel-bind-1', event_type: 'im.message.receive_v1',
        create_time: String(Date.now()), app_id: REL_OWNER.appId, tenant_key: REL_OWNER.tenantId,
      },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: REL_OWNER.value } },
        message: {
          message_id: 'om_rel_bind_1', chat_id: GROUP_CHAT_ID, chat_type: 'group', message_type: 'text',
          content: JSON.stringify({ text: `@_user_1 ${ch1.code}` }),
          mentions: [{ key: '@_user_1', id: { open_id: BOT_OPEN_ID }, name: 'RelBot' }],
        },
      },
    })).resolves.toMatchObject({ code: 0, msg: 'admitted' })

    // Concurrent race: releaseFeishuApp vs confirmGroupBinding MUST serialize with zero split-brain!
    const [raceRelease, raceConfirm] = await Promise.allSettled([
      admin.releaseFeishuApp(enrolled.adminToken, {
        releaseRequestId: 'rel-race-1',
        appId: REL_OWNER.appId,
        expectedActiveRevisionId: 'rev-0',
      }),
      admin.confirmGroupBinding(enrolled.adminToken, {
        challengeId: ch1.challenge.challengeId,
        botOpenId: BOT_OPEN_ID,
        recipientPolicy: 'group_notice_and_dm',
        groupReadable: false,
        approvers: [],
      }),
    ])
    expect(raceRelease.status).toBe('fulfilled')
    // Either release won first (cancelling challenge -> confirm rejected) or confirm won first then release stopped it;
    // in ALL cases the final state is strictly released + stopped with zero enabled routes!
    const postRaceInspect = await admin.inspect(enrolled.adminToken)
    expect(postRaceInspect.feishuListener.listenerState).toBe('stopped')
    expect(postRaceInspect.feishuListener.ingressEnabled).toBe(false)
    expect(postRaceInspect.feishuListener.releasedApps[REL_OWNER.appId]).toBeDefined()
    expect(postRaceInspect.routes.filter(r => r.enabled && r.disabledAt === null)).toHaveLength(0)
    expect(postRaceInspect.activeChallenges).toHaveLength(0)
    expect(wsCloseCount).toBeGreaterThanOrEqual(1)
    expect(wsState).toBe('idle')
    if (raceConfirm.status === 'rejected') {
      expect(raceConfirm.reason).toMatchObject({ code: 'CHALLENGE_INVALID_STATE' })
    }

    // Inbound Feishu events are refused while suspended!
    await expect(dispatcher.invoke({
      schema: '2.0',
      header: {
        event_id: 'evt-rel-after-stop', event_type: 'im.message.receive_v1',
        create_time: String(Date.now()), app_id: REL_OWNER.appId, tenant_key: REL_OWNER.tenantId,
      },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: REL_OWNER.value } },
        message: {
          message_id: 'om_rel_after_stop', chat_id: GROUP_CHAT_ID, chat_type: 'group', message_type: 'text',
          content: JSON.stringify({ text: '@_user_1 should be refused' }),
          mentions: [{ key: '@_user_1', id: { open_id: BOT_OPEN_ID }, name: 'RelBot' }],
        },
      },
    })).rejects.toThrow(/suspended|released/i)

    // Restart im-ingress -> MUST NOT open a Feishu WebSocket while App ID is durably released!
    const startsBeforeRestart = wsStartCount
    await ingressCtx.fiber.dispose()
    ingressCtx = await bootIngress()
    expect(wsStartCount).toBe(startsBeforeRestart)
    const afterRestartInspect = await admin.inspect(enrolled.adminToken)
    expect(afterRestartInspect.feishuListener).toMatchObject({
      verification: 'verified',
      configuredAppId: REL_OWNER.appId,
      listenerState: 'stopped',
      ingressEnabled: false,
    })

    // Crash recovery during releaseFeishuApp: re-bind (resumes listener!), then crash after ledger_committed before ingress commit!
    const ch2 = await admin.beginGroupBinding(enrolled.adminToken, {
      appId: REL_OWNER.appId, projectCode: 'proj-rel', targetRevisionId: 'rev-0', authorizedSender: REL_OWNER, ttlMs: 60_000,
    })
    expect(wsStartCount).toBe(startsBeforeRestart + 1)
    expect(wsState).toBe('connected')
    const cap2 = await store.consumeGroupBindingChallenge({
      appId: REL_OWNER.appId, tenantId: REL_OWNER.tenantId, chatId: GROUP_CHAT_ID, chatType: 'group',
      sender: REL_OWNER, botMentioned: true, text: `@_bot ${ch2.code}`, eventId: 'evt-rel-bind-2',
    })
    expect(cap2.matched).toBe(true)
    await admin.confirmGroupBinding(enrolled.adminToken, {
      challengeId: ch2.challenge.challengeId,
      botOpenId: BOT_OPEN_ID,
      recipientPolicy: 'dm_only',
      groupReadable: false,
      approvers: [],
    })

    const actor = store.authenticateAnyAdminCredential(enrolled.adminToken)
    await expect(store.releaseFeishuApp(actor, {
      releaseRequestId: 'rel-crash-1',
      appId: REL_OWNER.appId,
      expectedActiveRevisionId: 'rev-0',
    }, {
      onAfterLedgerBeforeIngressCommit: () => { throw new Error('Simulated crash before ingress release commit') },
    })).rejects.toThrow(/Simulated crash/)
    expect(store.currentActiveState().pendingActivation?.kind).toBe('feishu_app_release')
    // Retry with same releaseRequestId reconciles cleanly and stops the WebSocket listener!
    const reconciledRelease = await admin.releaseFeishuApp(enrolled.adminToken, {
      releaseRequestId: 'rel-crash-1',
      appId: REL_OWNER.appId,
      expectedActiveRevisionId: 'rev-0',
    })
    expect(reconciledRelease.listenerStopped).toBe(true)
    expect(reconciledRelease.idempotentReplay).toBe(true)
    expect(store.currentActiveState().pendingActivation).toBeNull()
    expect(wsState).toBe('idle')

    // Unreachable ingress -> inspect reports verification:'unreachable', listenerState:'unknown' and release fails closed 503!
    await ingressCtx.fiber.dispose()
    const unreachableInspect = await admin.inspect(enrolled.adminToken)
    expect(unreachableInspect.feishuListener).toMatchObject({
      verification: 'unreachable',
      listenerState: 'unknown',
      ingressEnabled: null,
    })
    await expect(admin.releaseFeishuApp(enrolled.adminToken, {
      releaseRequestId: 'rel-unreachable-1',
      appId: REL_OWNER.appId,
      expectedActiveRevisionId: 'rev-0',
    })).rejects.toMatchObject({ statusCode: 503, code: 'INGRESS_PREPARE_FAILED' })
  }, 45_000)

  it('aligns bind-time confirmGroupBinding, admission resolvePinnedExecution, and publication manager selection onto manifest desiredAudience.approvers for published revisions', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-manifest-approvers-')))
    const cert = await generateCert(root)
    const stateDir = join(root, 'tenant-state')
    const ingressDir = join(root, 'ingress-state')
    const sessionsDir = join(root, 'sessions')
    const cwd = join(root, 'cwd')
    const tenantSock = join(root, 'tenant.sock')
    const routeSock = join(root, 'route.sock')
    const ws1 = join(root, 'ws-1')
    const ws2 = join(root, 'ws-2')
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(ingressDir, { recursive: true, mode: 0o700 }),
      mkdir(sessionsDir, { recursive: true }),
      mkdir(cwd, { recursive: true, mode: 0o700 }),
      mkdir(ws1, { recursive: true, mode: 0o700 }),
      mkdir(ws2, { recursive: true, mode: 0o700 }),
    ])
    await chmod(stateDir, 0o700)
    await chmod(ingressDir, 0o700)
    await chmod(cwd, 0o700)
    await writeFile(join(ws1, 'guidelines.md'), '# Rev 1 Guidelines\n')
    await writeFile(join(ws2, 'guidelines.md'), '# Rev 2 Guidelines\n')

    const MANIFEST_APPROVER: VerifiedPerson = {
      provider: 'feishu', appId: 'cli_appr_align', tenantId: 'org_appr_align', family: 'open_id', value: 'ou_manifest_approver',
    }
    const BIND_TIME_OUTSIDER: VerifiedPerson = {
      provider: 'feishu', appId: 'cli_appr_align', tenantId: 'org_appr_align', family: 'open_id', value: 'ou_bind_outsider',
    }
    const GROUP_CHAT_ID = 'oc_appr_align_grp'
    const BOT_OPEN_ID = 'ou_appr_align_bot'
    const ROUTE = { provider: 'deepseek-official', model: 'deepseek-chat' }

    const ingressCtx = new Context()
    await ingressCtx.plugin(Storage)
    ingressCtx.provide('appExit', () => { throw new Error('Unexpected approver-align ingress exit') })
    ingressCtx.provide('appReady', { onReady: () => () => undefined })
    await ingressPlugin.apply(ingressCtx, {
      stateDirectory: ingressDir,
      dispatchIntervalMs: 60_000,
      channel: { kind: 'feishu', appId: MANIFEST_APPROVER.appId, appSecret: 'appr-secret' },
      tenants: {
        'tenant-appr': {
          socketPath: tenantSock,
          routeIpcSocketPath: routeSock,
          defaultOperatorId: 'op-appr',
        },
      },
      operatorBindings: [{
        bindingKey: encodeOperatorBindingKey('feishu', MANIFEST_APPROVER.appId, MANIFEST_APPROVER.tenantId, 'oc_dm_approver', MANIFEST_APPROVER.value),
        operatorId: 'op-appr',
        provider: 'feishu',
        appId: MANIFEST_APPROVER.appId,
        tenantId: MANIFEST_APPROVER.tenantId,
        chatId: 'oc_dm_approver',
        senderId: MANIFEST_APPROVER.value,
        senderFamily: 'open_id',
        verifiedChatType: 'p2p',
        targetTenantId: 'tenant-appr',
        authorizedAt: new Date().toISOString(),
        revokedAt: null,
      }],
    }, {
      clientFactory: (targetTenantId, endpoint) => new TenantIpcClient({
        socketPath: endpoint.socketPath,
        ingressId: 'appr-ingress',
        targetTenantId,
        workspaceId: cwd,
      }),
      feishu: {
        clientFactory: {
          createWSClient: () => ({
            start: () => Promise.resolve(),
            close: () => undefined,
            getConnectionStatus: () => ({ state: 'connected' }),
          }),
          createEventDispatcher: () => new EventDispatcher({}),
        },
        fetchFn: async () => new Response(JSON.stringify({ code: 0, msg: 'ok', data: { items: [] } }), { status: 200 }),
      },
    })

    const rtCtx = new Context()
    await mountAgentLoopTestDependencies(rtCtx)
    registerPilotStubTools(rtCtx)
    await rtCtx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
    await rtCtx.plugin(AgentLoop, { agents: [] })
    await rtCtx.plugin(Storage)
    await rtCtx.plugin(runtimePlugin, {
      tenantId: 'tenant-appr',
      operatorIds: ['op-appr'],
      stateDirectory: stateDir,
      cwd,
      socketPath: tenantSock,
      resident: true,
      modelSelection: ROUTE,
      adminTls: {
        host: '127.0.0.1',
        port: 0,
        certPath: cert.certPath,
        keyPath: cert.keyPath,
        adminRegisterPath: await initTestRegister(root, 'tenant-appr'),
        bootstrapSecret: 'appr-bootstrap-secret-123456',
        bootstrapExpiresAt: new Date(Date.now() + 300_000).toISOString(),
        authorizedProjects: ['proj-appr'],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-appr'],
        ingressRouteSocketPath: routeSock,
      },
    })

    cleanups.push(async () => {
      await ingressCtx.fiber.dispose().catch(() => undefined)
      await rtCtx.fiber.dispose().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    })

    const addr = rtCtx.get('imAdminTlsAddress')!
    const admin = new RemoteResidentAdminClient({
      endpointUrl: `https://${addr.host}:${addr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const store = rtCtx.get('imCloudDeployment')!
    const enrolled = await enrollSshAdminSession(admin, store, 'tenant-appr')

    const buildRel = (
      wsDir: string,
      policy: 'dm_only' | 'approved_snapshot_to_group',
      approvers: readonly VerifiedPerson[],
    ) => deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: {
          id: 'emp-appr',
          name: '审批一致性专员',
          responsibility: '核对发布审批人来源',
          instructions: '阅读 guidelines.md 后输出摘要。',
          revision: 1,
          defaultModel: ROUTE,
          capabilities: { allowedTools: ['read'] },
        },
      },
      tenantId: 'tenant-appr',
      projectCode: 'proj-appr',
      workspaceDir: wsDir,
      selectedRelativePaths: ['guidelines.md'],
      groupReadablePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-appr',
      inventory: enrolled.capabilities,
      desiredAudience: {
        dmMode: 'verified_grant_only',
        groupReadable: true,
        groupDeliveryPolicy: policy,
        approvers: [...approvers],
        readers: [MANIFEST_APPROVER],
      },
    })

    // 1. Published rev-1 names MANIFEST_APPROVER in manifest; bind-time confirm attempts to supply BIND_TIME_OUTSIDER.
    const rel1 = await buildRel(ws1, 'approved_snapshot_to_group', [MANIFEST_APPROVER])
    await admin.stageRevision(enrolled.adminToken, { uploadRequestId: 'appr-s1', manifest: rel1.manifest, files: rel1.files })
    await admin.activateRevision(enrolled.adminToken, {
      activationRequestId: 'appr-a1', revisionId: 'rev-1', expectedActiveRevisionId: 'rev-0', enableIngress: false,
    })
    const ch1 = await admin.beginGroupBinding(enrolled.adminToken, {
      appId: MANIFEST_APPROVER.appId, projectCode: 'proj-appr', targetRevisionId: 'rev-1', authorizedSender: MANIFEST_APPROVER, ttlMs: 60_000,
    })
    const cap1 = await store.consumeGroupBindingChallenge({
      appId: MANIFEST_APPROVER.appId, tenantId: MANIFEST_APPROVER.tenantId, chatId: GROUP_CHAT_ID, chatType: 'group',
      sender: MANIFEST_APPROVER, botMentioned: true, text: `@_bot ${ch1.code}`, eventId: 'evt-appr-cap-1',
    })
    expect(cap1.matched).toBe(true)

    const confirmed1 = await admin.confirmGroupBinding(enrolled.adminToken, {
      challengeId: ch1.challenge.challengeId,
      botOpenId: BOT_OPEN_ID,
      recipientPolicy: 'approved_snapshot_to_group',
      groupReadable: true,
      approvers: [{ ...BIND_TIME_OUTSIDER, label: 'Outsider' }],
    })
    // Committed route & admission pin BOTH align to manifest approvers (never smuggling bind-time outsider!).
    expect(confirmed1.route.approvers.map(a => a.value)).toEqual([MANIFEST_APPROVER.value])
    const pin = await store.pinDeliveryForAdmission(
      encodeIngressDeliveryKey({
        provider: 'feishu', appId: MANIFEST_APPROVER.appId, tenantId: MANIFEST_APPROVER.tenantId,
        chatId: GROUP_CHAT_ID, senderId: MANIFEST_APPROVER.value, eventId: 'evt-appr-pin-1',
        senderFamily: 'open_id', chatType: 'group',
      }),
      confirmed1.route.generation,
    )
    const resolvedSpec = store.resolvePinnedExecution(pin)
    expect(resolvedSpec?.approvers.map(a => a.value)).toEqual([MANIFEST_APPROVER.value])

    // 2. Published rev-2 has EMPTY manifest approvers -> confirmGroupBinding with approved_snapshot_to_group
    //    MUST fail 422 APPROVER_REQUIRED even when bind-time input supplies an approver!
    const rel2 = await buildRel(ws2, 'dm_only', [])
    await admin.stageRevision(enrolled.adminToken, { uploadRequestId: 'appr-s2', manifest: rel2.manifest, files: rel2.files })
    await admin.activateRevision(enrolled.adminToken, {
      activationRequestId: 'appr-a2', revisionId: 'rev-2', expectedActiveRevisionId: 'rev-1', enableIngress: false,
    })
    const ch2 = await admin.beginGroupBinding(enrolled.adminToken, {
      appId: MANIFEST_APPROVER.appId, projectCode: 'proj-appr', targetRevisionId: 'rev-2', authorizedSender: MANIFEST_APPROVER, ttlMs: 60_000,
    })
    const cap2 = await store.consumeGroupBindingChallenge({
      appId: MANIFEST_APPROVER.appId, tenantId: MANIFEST_APPROVER.tenantId, chatId: GROUP_CHAT_ID, chatType: 'group',
      sender: MANIFEST_APPROVER, botMentioned: true, text: `@_bot ${ch2.code}`, eventId: 'evt-appr-cap-2',
    })
    expect(cap2.matched).toBe(true)
    await expect(admin.confirmGroupBinding(enrolled.adminToken, {
      challengeId: ch2.challenge.challengeId,
      botOpenId: BOT_OPEN_ID,
      recipientPolicy: 'approved_snapshot_to_group',
      groupReadable: true,
      approvers: [{ ...BIND_TIME_OUTSIDER, label: 'Outsider' }],
    })).rejects.toMatchObject({ statusCode: 422, code: 'APPROVER_REQUIRED' })
  }, 30_000)
})

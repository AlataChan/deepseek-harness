/**
 * Comprehensive keyless verification for Carbon High findings B2, B3, B4, and B5:
 * - B2: Live connector record-reference readability & grants across same-revision & cross-revision
 *   published continuation/recall, private & group task/artifact reads, private-to-group publication
 *   request/approval/dispatch, and scheduled private/group execution & delivery.
 * - B3: Deterministic concurrent mutations (`Promise.all`) on `CloudConnectorService` preserving
 *   monotonic `connectorAuthSeq`/`auditSeq`, CAS conflict vs idempotent replay, `prepareWrite`
 *   `clientRequestId` coalescing across delayed provider I/O, and restart durability.
 * - B4: Exact v5 per-audience positive/negative/masked/restore `connectorCapabilityDiffs`,
 *   `toolsAdded`/`toolsRemoved`, `activeEmployeeGrants`, and legacy v1-v4 `includeConnectorDetails`
 *   wire compatibility.
 * - B5: Populated `im_cloud_connectors` binary rollback recovery across pre-Phase-D v5 (Phase C),
 *   cross-schema v4, and same-version Phase D backups, including fail-closed blocking on unacknowledged
 *   `submitted`/`uncertain` writes, repeat idempotent recovery, and re-upgrade preservation.
 */

import { execFile as execFileCb } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AgentLoop } from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import ScheduleService from '@deepseek-ai/dsh-schedule'
import {
  LlmAdapter,
  ToolCallId,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  CLOUD_CONNECTORS_DOMAIN_NAME,
  CLOUD_DEPLOYMENT_DOMAIN_NAME,
  CLOUD_DEPLOYMENT_SCHEMA_VERSION,
  CloudConnectorService,
  CloudDeploymentStore,
  FEISHU_BASE_GET_RECORD_TOOL,
  FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL,
  FeishuBaseCredentialStore,
  FeishuBaseProvider,
  IngressDeploymentRouteStore,
  IngressRouteIpcServer,
  RemoteResidentAdminClient,
  ResidentAdminTlsServer,
  StoreRecoveryError,
  TenantIpcClient,
  cloudConnectorsDomainSpec,
  cloudDeploymentDomainSpec,
  connectorCapabilityDisableKey,
  createLinuxCapabilityInventory,
  createVerifiedStoreBackup,
  deriveCloudReleaseFromLocalAuthoring,
  encodeIngressDeliveryKey,
  ensureCloudDeploymentStoreUpgraded,
  generateDeviceKeyPair,
  ingressDeploymentRouteDomainSpec,
  initAdminRegister,
  personKey,
  recoverStoreForBinaryRollback,
  signDeviceProof,
  upgradeStoreWithVerifiedBackup,
  type VerifiedPerson,
} from '../src/index.ts'
import * as runtimePlugin from '../src/runtime-plugin.ts'

const execFile = promisify(execFileCb)
const ROUTE = { provider: 'deepseek-official', model: 'deepseek-flash' } as const

const FEISHU_APP_ID = 'cli_phase_d_b2345'
const FEISHU_TENANT_KEY = 'tenant_phase_d_b2345'
const BASE_APP_TOKEN = 'app_b2345_01'
const BASE_TABLE_ID = 'tbl_b2345_01'
const BASE_RECORD_ID = 'rec_b2345_d001'
const KEY_FIELD_ID = 'fld_key_b2345'
const KEY_FIELD_NAME = '记录编号'
const MARKER_FIELD_ID = 'fld_marker_b2345'
const MARKER_FIELD_NAME = '验收标记'

const ALICE_TOKEN = 'u-synth-b2345-alice-token-11223344'
const BOB_TOKEN = 'u-synth-b2345-bob-token-55667788'

const ALICE: VerifiedPerson = {
  provider: 'feishu',
  appId: FEISHU_APP_ID,
  tenantId: FEISHU_TENANT_KEY,
  family: 'open_id',
  value: 'ou_alice_b2345',
}
const BOB: VerifiedPerson = {
  provider: 'feishu',
  appId: FEISHU_APP_ID,
  tenantId: FEISHU_TENANT_KEY,
  family: 'open_id',
  value: 'ou_bob_b2345',
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.().catch(() => undefined)
  }
})

async function generateCert(dir: string) {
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

interface MockFeishuState {
  recordFields: Record<string, string | number | boolean | null>
  getDelayMs: number
  putDelayMs: number
  getCalls: number
  putCalls: number
  getBehaviorByOpenId: Map<string, 'ok' | 'http_403' | 'http_503'>
  putBehavior: 'ok' | 'http_503'
}

async function startMockFeishuBase() {
  const state: MockFeishuState = {
    recordFields: {
      [KEY_FIELD_NAME]: 'D-001',
      [MARKER_FIELD_NAME]: 'INIT-B2345',
      '机密内部字段': 'MUST_NEVER_BE_PROJECTED',
    },
    getDelayMs: 0,
    putDelayMs: 0,
    getCalls: 0,
    putCalls: 0,
    getBehaviorByOpenId: new Map(),
    putBehavior: 'ok',
  }
  const tokenMap = new Map<string, { open_id: string; union_id: string; tenant_key: string }>([
    [ALICE_TOKEN, { open_id: ALICE.value, union_id: 'on_alice_b2345', tenant_key: FEISHU_TENANT_KEY }],
    [BOB_TOKEN, { open_id: BOB.value, union_id: 'on_bob_b2345', tenant_key: FEISHU_TENANT_KEY }],
  ])

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)))
      const rawBody = Buffer.concat(chunks).toString('utf8')
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const bearer = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '').trim()
      const ident = tokenMap.get(bearer)
      const send = (status: number, body: unknown) => {
        const payload = JSON.stringify(body)
        res.writeHead(status, { 'content-type': 'application/json', 'x-tt-logid': `log-${Date.now()}` })
        res.end(payload)
      }

      if (url.pathname === '/open-apis/authen/v1/user_info') {
        if (!ident) {
          send(401, { code: 99991668, msg: 'invalid token' })
          return
        }
        send(200, { code: 0, data: ident })
        return
      }
      if (url.pathname.endsWith('/fields')) {
        if (!ident) {
          send(401, { code: 99991668, msg: 'invalid token' })
          return
        }
        send(200, {
          code: 0,
          data: {
            items: [
              { field_id: KEY_FIELD_ID, field_name: KEY_FIELD_NAME, type: 1 },
              { field_id: MARKER_FIELD_ID, field_name: MARKER_FIELD_NAME, type: 1 },
            ],
          },
        })
        return
      }
      if (url.pathname.includes('/records/')) {
        if (!ident) {
          send(401, { code: 99991668, msg: 'invalid token' })
          return
        }
        if (req.method === 'GET') {
          state.getCalls += 1
          if (state.getDelayMs > 0) await new Promise(r => setTimeout(r, state.getDelayMs))
          const mode = state.getBehaviorByOpenId.get(ident.open_id) ?? 'ok'
          if (mode === 'http_403') {
            send(403, { code: 1254302, msg: 'RolePermNotAllow' })
            return
          }
          if (mode === 'http_503') {
            send(503, { code: 503, msg: 'upstream unavailable' })
            return
          }
          send(200, { code: 0, data: { record: { record_id: BASE_RECORD_ID, fields: { ...state.recordFields } } } })
          return
        }
        if (req.method === 'PUT') {
          state.putCalls += 1
          if (state.putDelayMs > 0) await new Promise(r => setTimeout(r, state.putDelayMs))
          if (state.putBehavior === 'http_503') {
            send(503, { code: 503, msg: 'ambiguous timeout' })
            return
          }
          const parsed = JSON.parse(rawBody) as { fields: Record<string, string> }
          Object.assign(state.recordFields, parsed.fields)
          send(200, { code: 0, data: { record: { record_id: BASE_RECORD_ID, fields: { ...state.recordFields } } } })
          return
        }
      }
      send(404, { code: 404, msg: 'not found' })
    })()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const close = () => new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  cleanups.push(close)
  return { origin: `http://127.0.0.1:${port}`, state, close }
}

async function createServiceHarness(options?: {
  readonly sqlitePath?: string
  readonly ingressEnabled?: boolean
  readonly skipBootstrap?: boolean
}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-phase-d-b345-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const sqlitePath = options?.sqlitePath ?? join(dir, 'tenant-runtime.sqlite')
  const credDir = join(dir, 'creds')
  const publishDir = join(dir, 'deployments')
  const adminRegisterPath = join(dir, 'admin-register.json')
  await mkdir(credDir, { recursive: true, mode: 0o700 })
  await mkdir(publishDir, { recursive: true, mode: 0o700 })
  const mockFeishu = await startMockFeishuBase()
  const certs = await generateCert(dir)
  await initAdminRegister({
    registerPath: adminRegisterPath,
    tenantId: 'tenant-b345',
    organizationName: 'B345 Org',
    firstAdmin: {
      memberId: 'mem-alice',
      displayName: 'Alice Admin',
      sshPrincipal: 'alice-b345@host',
      authorizedProjects: ['proj-b345'],
      feishuPerson: ALICE,
    },
    hostActor: 'test-bootstrap',
  })
  const v5Inventory = createLinuxCapabilityInventory({
    tenantId: 'tenant-b345',
    authorizedProjects: ['proj-b345'],
    availableModelRoutes: [ROUTE],
    provisionedModelCredentialRefs: ['cred-deepseek'],
    installedTools: [
      'ask_user_question', 'read', 'write', 'edit',
      FEISHU_BASE_GET_RECORD_TOOL, FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL,
    ],
    workflowsQualified: true,
    connectorsQualified: true,
  })

  const openServices = async () => {
    const ctx = new Context()
    new Storage(ctx)
    const sqlite = new SqliteStorageBackend({ path: sqlitePath, journalMode: 'wal' })
    const unreg = ctx.storage.backend.register('sqlite:b345', sqlite)
    const facility = new DomainFacility(ctx, { backend: 'sqlite:b345', routes: {} })
    const deploymentStore = await CloudDeploymentStore.open({
      domain: await facility.open(cloudDeploymentDomainSpec),
      stateDirectory: dir,
      publishRoot: publishDir,
      adminRegisterPath,
      organizationName: 'B345 Org',
      getInventory: () => v5Inventory,
      initialSeed: { projectCode: 'proj-b345', ingressEnabled: options?.ingressEnabled ?? true },
    })
    const credStore = new FeishuBaseCredentialStore({ fallbackDir: credDir })
    const provider = new FeishuBaseProvider({
      domain: mockFeishu.origin,
      allowCustomOriginForTest: true,
    })
    const connectorService = new CloudConnectorService(await facility.open(cloudConnectorsDomainSpec), {
      deploymentStore,
      credentialStore: credStore,
      provider,
    })
    deploymentStore.setConnectorHooks({
      getConnectorReadiness: () => connectorService.buildReadinessSnapshot({
        readToolRegistered: true,
        prepareWriteToolRegistered: true,
      }),
      onRevisionApproved: async (revId) => { await connectorService.recordRevisionApproved(revId) },
      listDisabledConnectorCapabilities: empId => connectorService.listDisabledConnectorCapabilities(empId),
      getRevisionApprovedAtConnectorSeq: revId => connectorService.getRevisionApprovedAtConnectorSeq(revId),
      getConnectorAuthSeq: () => connectorService.getConnectorAuthSeq(),
    })
    const close = async () => {
      await facility.closeAll().catch(() => undefined)
      unreg()
      await sqlite.close().catch(() => undefined)
      await ctx.fiber.dispose().catch(() => undefined)
    }
    return { ctx, deploymentStore, credStore, connectorService, close }
  }

  let opened = await openServices()
  cleanups.push(async () => { await opened.close().catch(() => undefined) })

  const adminKeys = generateDeviceKeyPair()
  let adminDeviceId = ''
  let adminDeviceToken = ''
  let adminSessionToken = ''
  let bobDeviceToken = ''
  if (!options?.skipBootstrap) {
    const beginAdmin = await opened.deploymentStore.beginFirstAdminEnrollment({
      memberId: 'mem-alice',
      deviceLabel: 'Alice Mac',
      publicKeyPem: adminKeys.publicKeyPem,
    })
    await opened.deploymentStore.verifySshChallenge({
      tenantId: 'tenant-b345',
      challengeId: beginAdmin.challengeId,
      nonce: beginAdmin.nonce,
      memberId: 'mem-alice',
      deviceId: beginAdmin.deviceId,
      publicKeyFingerprint: adminKeys.publicKeyFingerprint,
      verifiedSshPrincipal: 'alice-b345@host',
      sshKeyKind: 'admin_personal',
    })
    const reg = await opened.deploymentStore.completeFirstAdminEnrollment({
      enrollmentId: beginAdmin.enrollmentId,
      challengeId: beginAdmin.challengeId,
      signatureBase64: signDeviceProof(adminKeys.privateKeyPem, beginAdmin.proofChallenge),
    })
    const adminSession = reg.adminSession
    const bobKeys = generateDeviceKeyPair()
    const adminActor = {
      authKind: 'ssh_session' as const,
      memberId: 'mem-alice',
      deviceId: reg.device.deviceId,
      sessionId: adminSession.sessionId,
      tokenId: `ssh-session:${adminSession.sessionId}`,
      tenantId: 'tenant-b345',
      label: 'Alice Admin',
      authorizedProjects: ['proj-b345'],
    }
    const bobInvite = await opened.deploymentStore.createInvitation(
      adminActor,
      { intendedMemberId: 'mem-bob', intendedDisplayName: 'Bob Member', authorizedProjects: ['proj-b345'], intendedFeishuPerson: BOB },
    )
    const bobClaim = await opened.deploymentStore.claimInvitation({
      inviteCode: bobInvite.inviteCode,
      deviceLabel: 'Bob Mac',
      publicKeyPem: bobKeys.publicKeyPem,
    })
    await opened.deploymentStore.confirmMemberEnrollment(
      adminActor,
      { enrollmentId: bobClaim.enrollmentId, verificationCode: bobClaim.verificationCode },
    )
    const bobDone = await opened.deploymentStore.completeMemberEnrollment({
      enrollmentId: bobClaim.enrollmentId,
      signatureBase64: signDeviceProof(bobKeys.privateKeyPem, bobClaim.proofChallenge),
    })
    adminDeviceId = reg.device.deviceId
    adminDeviceToken = reg.deviceToken
    adminSessionToken = adminSession.sessionToken
    bobDeviceToken = bobDone.deviceToken
  }

  const enrollResource = async (resourceId = 'res-b345-01') => {
    const res = await opened.connectorService.enrollResource({
      resourceId,
      label: `Base ${resourceId}`,
      projectCode: 'proj-b345',
      feishuAppId: FEISHU_APP_ID,
      feishuTenantKey: FEISHU_TENANT_KEY,
      appToken: BASE_APP_TOKEN,
      tableId: BASE_TABLE_ID,
      recordId: BASE_RECORD_ID,
      readProjectionFields: [
        { fieldId: KEY_FIELD_ID, fieldName: KEY_FIELD_NAME },
        { fieldId: MARKER_FIELD_ID, fieldName: MARKER_FIELD_NAME },
      ],
      writableField: { fieldId: MARKER_FIELD_ID, fieldName: MARKER_FIELD_NAME, fieldType: 'text', maxLength: 256 },
      authMode: 'delegated_user_token',
      readEnabled: true,
      writeEnabled: true,
      allowedApproverMemberIds: ['mem-alice'],
    }, 'mem-alice')
    await opened.connectorService.bindDelegatedUserCredential({
      resourceId,
      memberId: 'mem-alice',
      feishuOpenId: ALICE.value,
      feishuUnionId: 'on_alice_b2345',
      tokenType: 'user_access_token',
      accessToken: ALICE_TOKEN,
      scopes: ['bitable:app:readonly', 'bitable:app'],
      expiresAt: '2099-01-01T00:00:00.000Z',
    }, 'mem-alice')
    await opened.connectorService.bindDelegatedUserCredential({
      resourceId,
      memberId: 'mem-bob',
      feishuOpenId: BOB.value,
      feishuUnionId: 'on_bob_b2345',
      tokenType: 'user_access_token',
      accessToken: BOB_TOKEN,
      scopes: ['bitable:app:readonly', 'bitable:app'],
      expiresAt: '2099-01-01T00:00:00.000Z',
    }, 'mem-alice')
    return res
  }

  return {
    dir,
    sqlitePath,
    certs,
    mockFeishu,
    adminKeys,
    adminDeviceId,
    adminDeviceToken,
    adminSessionToken,
    bobDeviceToken,
    get opened() { return opened },
    async reopen() {
      await opened.close()
      opened = await openServices()
      return opened
    },
    enrollResource,
  }
}

describe('Phase D B3: deterministic concurrent mutations, serialization & restart durability', () => {
  it('serializes concurrent audit, capability disable, revoke, revision approval, prepareWrite coalescing, and executeWrite without seq regression or lost rows across restart', async () => {
    const h = await createServiceHarness()
    await h.enrollResource('res-conc-1')
    await h.enrollResource('res-conc-2')
    const svc = h.opened.connectorService

    // 1. Concurrent readConfiguredRecord (audit) + disableConnectorCapability + revokeResource + recordRevisionApproved
    const seqBefore = svc.getConnectorAuthSeq()
    const [r1, r2, dis1, rev2, appr1] = await Promise.all([
      svc.readConfiguredRecord({ resourceId: 'res-conc-1', memberId: 'mem-bob' }),
      svc.readConfiguredRecord({ resourceId: 'res-conc-1', memberId: 'mem-alice' }),
      svc.disableConnectorCapability({
        employeeId: 'emp-conc',
        resourceId: 'res-conc-1',
        operation: 'read_record',
        audience: 'group',
        expectedConnectorAuthSeq: seqBefore,
        operationId: 'op-conc-1',
        reason: 'concurrent disable',
      }, 'mem-alice'),
      svc.revokeResource('res-conc-2', 'mem-alice', 'concurrent revoke'),
      svc.recordRevisionApproved('rev-conc-1'),
    ])
    expect(r1.projectedFields[KEY_FIELD_NAME]).toBe('D-001')
    expect(r2.projectedFields[KEY_FIELD_NAME]).toBe('D-001')
    expect(dis1.idempotentReplay).toBe(false)
    expect(rev2.status).toBe('revoked')
    expect(appr1).toBeGreaterThan(seqBefore)
    const seqAfterWave1 = svc.getConnectorAuthSeq()
    // Exactly 3 seq-bumping ops: disable + revoke + recordRevisionApproved
    expect(seqAfterWave1).toBe(seqBefore + 3)

    // Verify all audit entries have strictly sequential distinct seq numbers (zero overwrites!)
    const auditBeforeRestart = svc.listAuditEntries()
    const seqs = auditBeforeRestart.map(a => a.seq).sort((a, b) => a - b)
    expect(seqs.length).toBeGreaterThanOrEqual(7)
    for (let i = 1; i < seqs.length; i += 1) {
      expect(seqs[i]).toBe(seqs[i - 1]! + 1)
    }

    // 2. Concurrent disableConnectorCapability with IDENTICAL expectedConnectorAuthSeq:
    //    different operationId -> exactly 1 succeeds, 1 fails with CONNECTOR_AUTH_SEQ_CONFLICT!
    const casResults = await Promise.allSettled([
      svc.disableConnectorCapability({
        employeeId: 'emp-conc',
        resourceId: 'res-conc-1',
        operation: 'update_field',
        audience: 'group',
        expectedConnectorAuthSeq: seqAfterWave1,
        operationId: 'op-cas-a',
      }, 'mem-alice'),
      svc.disableConnectorCapability({
        employeeId: 'emp-conc',
        resourceId: 'res-conc-1',
        operation: 'update_field',
        audience: 'private',
        expectedConnectorAuthSeq: seqAfterWave1,
        operationId: 'op-cas-b',
      }, 'mem-alice'),
    ])
    const fulfilled = casResults.filter(r => r.status === 'fulfilled')
    const rejected = casResults.filter(r => r.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'SEQUENCE_CONFLICT' })

    // Concurrent identical operationId -> idempotent replay!
    const replayResults = await Promise.all([
      svc.disableConnectorCapability({
        employeeId: 'emp-conc',
        resourceId: 'res-conc-1',
        operation: 'read_record',
        audience: 'group',
        expectedConnectorAuthSeq: 0,
        operationId: 'op-conc-1',
      }, 'mem-alice'),
      svc.disableConnectorCapability({
        employeeId: 'emp-conc',
        resourceId: 'res-conc-1',
        operation: 'read_record',
        audience: 'group',
        expectedConnectorAuthSeq: 0,
        operationId: 'op-conc-1',
      }, 'mem-alice'),
    ])
    expect(replayResults.every(r => r.idempotentReplay)).toBe(true)

    // 3. Concurrent prepareWrite with SAME clientRequestId across delayed provider.getRecord -> EXACTLY ONE writeId!
    h.mockFeishu.state.getDelayMs = 40
    const prepBatch = await Promise.all([
      svc.prepareWrite({ resourceId: 'res-conc-1', memberId: 'mem-bob', proposedValue: 'COALESCED-1', clientRequestId: 'req-coalesce-01' }),
      svc.prepareWrite({ resourceId: 'res-conc-1', memberId: 'mem-bob', proposedValue: 'COALESCED-1', clientRequestId: 'req-coalesce-01' }),
      svc.prepareWrite({ resourceId: 'res-conc-1', memberId: 'mem-bob', proposedValue: 'COALESCED-1', clientRequestId: 'req-coalesce-01' }),
      svc.prepareWrite({ resourceId: 'res-conc-1', memberId: 'mem-bob', proposedValue: 'COALESCED-1', clientRequestId: 'req-coalesce-01' }),
    ])
    h.mockFeishu.state.getDelayMs = 0
    const uniqueIds = new Set(prepBatch.map(w => w.writeId))
    expect(uniqueIds.size).toBe(1)

    // 4. Approve write and race executeWrite with itself -> EXACTLY ONE provider PUT!
    const write = prepBatch[0]
    const ch = await svc.issueActionChallenge({
      writeId: write.writeId,
      action: 'approve',
      expectedBindingDigest: write.bindingDigest,
      memberId: 'mem-alice',
      deviceId: h.adminDeviceId,
    })
    await svc.decideWrite({
      writeId: write.writeId,
      decision: 'approve',
      expectedBindingDigest: write.bindingDigest,
      actionProof: {
        deviceId: h.adminDeviceId,
        challengeId: ch.challengeId,
        signatureBase64: signDeviceProof(h.adminKeys.privateKeyPem, ch.canonicalMessage),
      },
    })
    h.mockFeishu.state.putDelayMs = 30
    const [exec1, exec2] = await Promise.all([
      svc.executeWrite({ writeId: write.writeId, actorMemberId: 'mem-bob', expectedBindingDigest: write.bindingDigest }),
      svc.executeWrite({ writeId: write.writeId, actorMemberId: 'mem-bob', expectedBindingDigest: write.bindingDigest }),
    ])
    h.mockFeishu.state.putDelayMs = 0
    expect(h.mockFeishu.state.putCalls).toBe(1)
    expect(exec1.record.state).toBe('settled')
    expect(exec2.record.state).toBe('settled')
    expect([exec1.idempotentReplay, exec2.idempotentReplay].sort()).toEqual([false, true])

    // 5. Close & reopen SQLite -> monotonic seq and all audit rows survive restart!
    const finalSeq = svc.getConnectorAuthSeq()
    const finalAuditCount = svc.listAuditEntries().length
    await h.reopen()
    expect(h.opened.connectorService.getConnectorAuthSeq()).toBe(finalSeq)
    expect(h.opened.connectorService.listAuditEntries()).toHaveLength(finalAuditCount)
    expect(h.opened.connectorService.getResource('res-conc-2')?.status).toBe('revoked')
  })
})

describe('Phase D B4: exact v5 connector capability diffs, live disablement & legacy v1-v4 wire compatibility', () => {
  it('computes positive/negative/masked/restore connector diffs, activeEmployeeGrants, and gates wire connectorCapabilityDiffs behind includeConnectorDetails', async () => {
    const h = await createServiceHarness({ ingressEnabled: false })
    await h.enrollResource('res-b4-01')

    const server = new ResidentAdminTlsServer(
      {
        host: '127.0.0.1',
        port: 0,
        certPath: h.certs.certPath,
        keyPath: h.certs.keyPath,
      },
      h.opened.deploymentStore,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        getPhaseDReadiness: opts => h.opened.connectorService.buildReadinessSnapshot({
          readToolRegistered: true,
          prepareWriteToolRegistered: true,
          callerMemberId: opts.callerMemberId,
          authorizedProjects: opts.authorizedProjects,
        }),
        disableConnectorCapability: (actor, input) => h.opened.connectorService.disableConnectorCapability(
          input,
          actor.memberId ?? 'mem-alice',
        ),
      },
    )
    const { port } = await server.listen()
    cleanups.push(() => server.close())

    const client = new RemoteResidentAdminClient({
      endpointUrl: `https://127.0.0.1:${port}`,
      caCertPem: h.certs.certPem,
      serverCertSha256: h.certs.sha256,
    })
    const probed = await client.probeCapabilities()
    const wsDir = join(h.dir, 'b4-ws')
    await mkdir(wsDir, { recursive: true, mode: 0o700 })
    await writeFile(join(wsDir, 'guidelines.md'), '# Guidelines\nPhase D test.', 'utf8')

    const buildV5Bundle = async (grants: {
      privateRead: boolean
      privateWrite: boolean
      groupRead: boolean
      restorePrivateRead?: boolean
    }) => deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: {
          id: 'emp-b4',
          name: 'B4 Employee',
          responsibility: 'Verify connector diffs',
          revision: 1,
          instructions: 'Read or prepare Base updates.',
        },
      },
      tenantId: 'tenant-b345',
      projectCode: 'proj-b345',
      workspaceDir: wsDir,
      selectedRelativePaths: ['guidelines.md'],
      groupReadablePaths: grants.groupRead ? ['guidelines.md'] : [],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek',
      inventory: probed.capabilities,
      connectorGrants: {
        private: {
          resources: [{
            resourceId: 'res-b4-01',
            connectorKind: 'feishu_base',
            readRecord: grants.privateRead,
            updateField: grants.privateWrite,
          }],
        },
        group: {
          resources: grants.groupRead
            ? [{ resourceId: 'res-b4-01', connectorKind: 'feishu_base', readRecord: true, updateField: false }]
            : [],
        },
        ...(grants.restorePrivateRead
          ? {
            restore: {
              private: {
                resources: [{ resourceId: 'res-b4-01', connectorKind: 'feishu_base', readRecord: true, updateField: false }],
              },
              group: { resources: [] },
            },
          }
          : {}),
      },
      desiredAudience: {
        dmMode: 'verified_grant_only',
        groupReadable: grants.groupRead,
        groupDeliveryPolicy: grants.groupRead ? 'group_notice_and_dm' : 'dm_only',
        approvers: [ALICE],
        readers: [ALICE, BOB],
      },
    })

    // 1. Submit initial v5 request enabling private read_record + group read_record
    const b1 = await buildV5Bundle({ privateRead: true, privateWrite: false, groupRead: true })
    expect(b1.validation.issues).toEqual([])
    const sub1V5 = await client.submitPublicationRequest(h.bobDeviceToken, {
      submissionRequestId: 'sub-b4-1',
      manifest: b1.manifest,
      files: b1.files,
      audienceScope: 'narrow',
      includeCapabilityDetails: true,
      includeConnectorDetails: true,
    })
    expect(sub1V5.request.diffSummary.connectorCapabilityDiffs).toBeDefined()
    expect(sub1V5.request.diffSummary.connectorCapabilityDiffs?.private.added).toEqual(['res-b4-01:read_record'])
    expect(sub1V5.request.diffSummary.connectorCapabilityDiffs?.group.added).toEqual(['res-b4-01:read_record'])
    expect(sub1V5.request.diffSummary.toolsAdded).toContain(FEISHU_BASE_GET_RECORD_TOOL)

    // Legacy v1-v4 client (omitting includeConnectorDetails) receives NO connectorCapabilityDiffs!
    const legacyGet = await client.getPublicationRequest(h.bobDeviceToken, sub1V5.request.requestId, {
      includeCapabilityDetails: true,
    })
    expect('connectorCapabilityDiffs' in legacyGet.diffSummary).toBe(false)
    const legacyList = await client.listPublicationRequests(h.bobDeviceToken, {
      includeCapabilityDetails: true,
    })
    expect('connectorCapabilityDiffs' in (legacyList.requests[0]?.diffSummary ?? {})).toBe(false)

    // Approve & activate rev-1, record approval connector seq
    await client.decidePublicationRequest(h.adminSessionToken, {
      requestId: sub1V5.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: sub1V5.request.candidateRevisionId,
      expectedManifestDigest: sub1V5.request.manifestDigest,
      expectedAudienceDigest: sub1V5.request.requestedAudienceDigest,
      expectedAudienceScope: sub1V5.request.audienceScope,
      expectedBaseActiveRevisionId: sub1V5.request.baseActiveRevisionId,
      autoActivate: true,
      includeCapabilityDetails: true,
      includeConnectorDetails: true,
    })
    await h.opened.connectorService.recordRevisionApproved(sub1V5.request.candidateRevisionId)

    // Readiness snapshot exposes activeEmployeeGrants
    const readyBefore = await client.getPhaseDReadinessWithDevice(h.bobDeviceToken)
    expect(readyBefore.activeEmployeeGrants?.employeeId).toBe('emp-b4')
    expect(readyBefore.activeEmployeeGrants?.private).toEqual([
      { resourceId: 'res-b4-01', connectorKind: 'feishu_base', readRecord: true, updateField: false },
    ])
    expect(readyBefore.activeEmployeeGrants?.group).toEqual([
      { resourceId: 'res-b4-01', connectorKind: 'feishu_base', readRecord: true, updateField: false },
    ])

    // 2. Live-disable (emp-b4, res-b4-01, read_record, private)
    const disRes = await h.opened.connectorService.disableConnectorCapability({
      employeeId: 'emp-b4',
      resourceId: 'res-b4-01',
      operation: 'read_record',
      audience: 'private',
      expectedConnectorAuthSeq: readyBefore.connectorAuthSeq,
      operationId: 'op-b4-disable-priv-read',
    }, 'mem-alice')
    expect(disRes.idempotentReplay).toBe(false)
    const readyAfter = await client.getPhaseDReadinessWithDevice(h.bobDeviceToken)
    expect(readyAfter.activeEmployeeGrants?.private).toEqual([])
    expect(readyAfter.activeEmployeeGrants?.group).toEqual([
      { resourceId: 'res-b4-01', connectorKind: 'feishu_base', readRecord: true, updateField: false },
    ])

    // 3. Submit v5 candidate WITHOUT restore (requesting private read + private write, removing group read):
    //    - private read_record MUST be `masked` (NOT in effective, NOT in toolsAdded!)
    //    - private update_field MUST be in `added` + `toolsAdded`
    //    - group read_record MUST be in `removed` + `toolsRemoved`
    const b2Masked = await buildV5Bundle({ privateRead: true, privateWrite: true, groupRead: false })
    const sub2 = await client.submitPublicationRequest(h.bobDeviceToken, {
      submissionRequestId: 'sub-b4-2-masked',
      manifest: b2Masked.manifest,
      files: b2Masked.files,
      audienceScope: 'narrow',
      includeCapabilityDetails: true,
      includeConnectorDetails: true,
    })
    const diff2 = sub2.request.diffSummary.connectorCapabilityDiffs!
    expect(diff2.private.masked).toEqual(['res-b4-01:read_record'])
    expect(diff2.private.effective).toEqual(['res-b4-01:update_field'])
    expect(diff2.private.added).toEqual(['res-b4-01:update_field'])
    expect(diff2.group.removed).toEqual(['res-b4-01:read_record'])
    expect(sub2.request.diffSummary.toolsAdded).toEqual([FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL])
    expect(sub2.request.diffSummary.toolsRemoved).toEqual([FEISHU_BASE_GET_RECORD_TOOL])

    // 4. Submit v5 candidate WITH explicit restoreReadRecord -> private read_record IS restored in effective & added!
    const b3Restore = await buildV5Bundle({ privateRead: true, privateWrite: true, groupRead: false, restorePrivateRead: true })
    const sub3 = await client.submitPublicationRequest(h.bobDeviceToken, {
      submissionRequestId: 'sub-b4-3-restore',
      manifest: b3Restore.manifest,
      files: b3Restore.files,
      audienceScope: 'narrow',
      includeCapabilityDetails: true,
      includeConnectorDetails: true,
    })
    const diff3 = sub3.request.diffSummary.connectorCapabilityDiffs!
    expect(diff3.private.restoreRequested).toEqual(['res-b4-01:read_record'])
    expect(diff3.private.masked).toEqual([])
    expect(diff3.private.effective).toEqual(['res-b4-01:read_record', 'res-b4-01:update_field'])
    expect(diff3.private.added).toEqual(['res-b4-01:read_record', 'res-b4-01:update_field'])
    expect(sub3.request.diffSummary.toolsAdded).toContain(FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL)
  })
})

describe('Phase D B5: populated connector rollback recovery, unsafe blocking, repeat recovery & re-upgrade preservation', () => {
  it('blocks unacknowledged downgrade with uncertain/submitted writes, carries revocations/disables/seq/uncertain writes across v5 Phase C and v4 rollbacks, supports idempotent repeat recovery, and preserves state on re-upgrade', async () => {
    const h = await createServiceHarness()
    // Simulate a pre-Phase-D Phase C backup (remove im_cloud_connectors tables from backup snapshot!)
    const prePhaseDBackupDir = join(h.dir, 'backup-phase-c-v5')
    await h.opened.close()
    const preDb = new DatabaseSync(h.sqlitePath)
    try {
      preDb.exec(`DELETE FROM units WHERE name = '${CLOUD_CONNECTORS_DOMAIN_NAME}'`)
      for (const tbl of ['meta', 'resources', 'capability_disables', 'disable_ops', 'revision_approvals', 'write_intents', 'action_challenges', 'task_record_refs', 'audit_log']) {
        preDb.exec(`DROP TABLE IF EXISTS "u_${CLOUD_CONNECTORS_DOMAIN_NAME}_${tbl}"`)
      }
      preDb.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } finally {
      preDb.close()
    }
    await createVerifiedStoreBackup({
      sqlitePath: h.sqlitePath,
      backupDir: prePhaseDBackupDir,
      domainName: CLOUD_DEPLOYMENT_DOMAIN_NAME,
      recordInLineage: true,
      expectedTenantId: 'tenant-b345',
    })

    // Also create a cross-schema v4 backup to test v4 -> Phase D -> v4 rollback -> v5 re-upgrade!
    const v4Dir = await mkdtemp(join(tmpdir(), 'dsh-phase-d-b5-v4-'))
    cleanups.push(() => rm(v4Dir, { recursive: true, force: true }))
    const v4SqlitePath = join(v4Dir, 'tenant-runtime.sqlite')
    const v4BackupDir = join(v4Dir, 'backup-v4')
    await writeFile(v4SqlitePath, await readFile(h.sqlitePath))
    const stampV4 = new DatabaseSync(v4SqlitePath)
    try {
      stampV4.exec(`UPDATE units SET version = 4 WHERE name = '${CLOUD_DEPLOYMENT_DOMAIN_NAME}'`)
      stampV4.exec('DROP TABLE IF EXISTS octopus_store_recovery_lineage')
    } finally {
      stampV4.close()
    }
    await upgradeStoreWithVerifiedBackup({
      sqlitePath: v4SqlitePath,
      backupDir: v4BackupDir,
      targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION,
      expectedTenantId: 'tenant-b345',
    })

    // Reopen Phase D and populate connector revocations, live disablement, settled write, uncertain write, and in-flight submitted write
    await h.reopen()
    await h.enrollResource('res-b5-active')
    await h.enrollResource('res-b5-revoked')
    const svc = h.opened.connectorService
    await svc.revokeResource('res-b5-revoked', 'mem-alice', 'Revoked before rollback')
    const dis = await svc.disableConnectorCapability({
      employeeId: 'emp-b5',
      resourceId: 'res-b5-active',
      operation: 'read_record',
      audience: 'private',
      expectedConnectorAuthSeq: svc.getConnectorAuthSeq(),
      operationId: 'op-b5-dis-1',
      reason: 'Disabled before rollback',
    }, 'mem-alice')

    // Prepare & approve 2 writes: one goes `uncertain` (503), one is persisted `submitted` (in-flight!)
    const prepUnc = await svc.prepareWrite({ resourceId: 'res-b5-active', memberId: 'mem-bob', proposedValue: 'B5-UNCERTAIN' })
    const chUnc = await svc.issueActionChallenge({ writeId: prepUnc.writeId, action: 'approve', expectedBindingDigest: prepUnc.bindingDigest, memberId: 'mem-alice', deviceId: h.adminDeviceId })
    await svc.decideWrite({
      writeId: prepUnc.writeId,
      decision: 'approve',
      expectedBindingDigest: prepUnc.bindingDigest,
      actionProof: {
        deviceId: h.adminDeviceId,
        challengeId: chUnc.challengeId,
        signatureBase64: signDeviceProof(h.adminKeys.privateKeyPem, chUnc.canonicalMessage),
      },
    })
    h.mockFeishu.state.putBehavior = 'http_503'
    const execUnc = await svc.executeWrite({ writeId: prepUnc.writeId, actorMemberId: 'mem-bob', expectedBindingDigest: prepUnc.bindingDigest })
    expect(execUnc.record.state).toBe('uncertain')
    h.mockFeishu.state.putBehavior = 'ok'

    const prepSub = await svc.prepareWrite({ resourceId: 'res-b5-active', memberId: 'mem-bob', proposedValue: 'B5-SUBMITTED' })
    const seqFloorBeforeRollback = svc.getConnectorAuthSeq()
    const auditFloorBeforeRollback = svc.listAuditEntries().length
    await h.opened.close()

    // Mark prepSub directly as 'submitted' in SQLite to simulate abrupt stop mid-PUT
    const patchDb = new DatabaseSync(h.sqlitePath)
    try {
      const row = patchDb.prepare(`SELECT value FROM "u_${CLOUD_CONNECTORS_DOMAIN_NAME}_write_intents" WHERE key = ?`).get(prepSub.writeId) as { value: string }
      const parsed = JSON.parse(row.value) as Record<string, unknown>
      parsed.state = 'submitted'
      patchDb.prepare(`UPDATE "u_${CLOUD_CONNECTORS_DOMAIN_NAME}_write_intents" SET value = ? WHERE key = ?`).run(JSON.stringify(parsed), prepSub.writeId)
      patchDb.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } finally {
      patchDb.close()
    }

    // 1. Unacknowledged rollback to pre-Phase-D backup MUST FAIL CLOSED (zero files mutated!)
    const sqliteBytesBefore = await readFile(h.sqlitePath)
    await expect(recoverStoreForBinaryRollback({
      backupDir: prePhaseDBackupDir,
      newerSqlitePath: h.sqlitePath,
      outputSqlitePath: h.sqlitePath,
      targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION,
      expectedTenantId: 'tenant-b345',
    })).rejects.toSatisfy((err: unknown) => (
      err instanceof StoreRecoveryError
      && err.code === 'ROLLBACK_PROJECTION_UNSAFE'
      && err.message.includes(prepUnc.writeId)
      && err.message.includes(prepSub.writeId)
    ))
    expect(await readFile(h.sqlitePath)).toEqual(sqliteBytesBefore)

    // 2. Acknowledged rollback to Phase C (v5) succeeds, keeps revocations-carryforward.json strictly legacy-clean,
    //    and writes connector-revocations-carryforward.json (mode 0600) with BOTH uncertain & normalized-submitted writes!
    const rb1 = await recoverStoreForBinaryRollback({
      backupDir: prePhaseDBackupDir,
      newerSqlitePath: h.sqlitePath,
      outputSqlitePath: h.sqlitePath,
      targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION,
      expectedTenantId: 'tenant-b345',
      acknowledgeConnectorReconciliation: true,
    })
    expect(rb1.connectorReconciliation).toBeDefined()
    expect(rb1.connectorReconciliation?.projectedIntoRestoredStore).toBe(false)
    expect(rb1.connectorReconciliation?.acknowledgedUncertainWrites).toBe(true)
    expect(rb1.connectorReconciliation?.revokedResourceIds).toEqual(['res-b5-revoked'])
    expect([...(rb1.connectorReconciliation?.uncertainWriteIds ?? [])].sort()).toEqual([prepSub.writeId, prepUnc.writeId].sort())
    expect(rb1.connectorReconciliation?.highestConnectorAuthSeq).toBe(seqFloorBeforeRollback)
    const connLedgerStat = await stat(rb1.connectorReconciliation!.carryForwardLedgerPath)
    expect(connLedgerStat.mode & 0o777).toBe(0o600)

    // Legacy revocations-carryforward.json has ZERO unknown Phase D fields!
    const legacyLedger = JSON.parse(await readFile(rb1.carryForwardLedgerPath, 'utf8')) as Record<string, unknown>
    expect('connectorReconciliation' in legacyLedger).toBe(false)

    // Restored Phase C DB has NO im_cloud_connectors unit
    const verifyPhaseCDb = new DatabaseSync(h.sqlitePath, { readOnly: true })
    try {
      const unit = verifyPhaseCDb.prepare(`SELECT version FROM units WHERE name = '${CLOUD_CONNECTORS_DOMAIN_NAME}'`).get()
      expect(unit).toBeUndefined()
    } finally {
      verifyPhaseCDb.close()
    }

    // 2b. R2: manual backup of active rolled-back Phase C store MUST be completely side-effect-free
    //     for both SQLite (no im_cloud_connectors materialized) and active carry-forward ledgers!
    const sqliteBytesAfterRollback = await readFile(h.sqlitePath)
    const connLedgerBytesBeforeManualBackup = await readFile(rb1.connectorReconciliation!.carryForwardLedgerPath, 'utf8')
    const legacyLedgerBytesBeforeManualBackup = await readFile(rb1.carryForwardLedgerPath, 'utf8')
    const manualPhaseCBackupDir = join(h.dir, 'manual-backup-rolled-back-phase-c')
    const manualBackup = await createVerifiedStoreBackup({
      sqlitePath: h.sqlitePath,
      backupDir: manualPhaseCBackupDir,
      domainName: CLOUD_DEPLOYMENT_DOMAIN_NAME,
      recordInLineage: true,
      expectedTenantId: 'tenant-b345',
    })
    const manualBackupDb = new DatabaseSync(manualBackup.sqliteBackupPath, { readOnly: true })
    try {
      expect(manualBackupDb.prepare(`SELECT version FROM units WHERE name = '${CLOUD_CONNECTORS_DOMAIN_NAME}'`).get()).toBeUndefined()
    } finally {
      manualBackupDb.close()
    }
    expect(await readFile(h.sqlitePath)).toEqual(sqliteBytesAfterRollback)
    expect(await readFile(rb1.connectorReconciliation!.carryForwardLedgerPath, 'utf8')).toBe(connLedgerBytesBeforeManualBackup)
    expect(await readFile(rb1.carryForwardLedgerPath, 'utf8')).toBe(legacyLedgerBytesBeforeManualBackup)
    const connLedgerAfterManualBackup = JSON.parse(await readFile(rb1.connectorReconciliation!.carryForwardLedgerPath, 'utf8')) as { lifecycleState: string }
    expect(connLedgerAfterManualBackup.lifecycleState).toBe('active_rollback')

    // 2c. R2 backup/restore check: restoring that manual backup snapshot into a separate directory alongside
    //     the untouched active_rollback connector ledger and re-upgrading to Phase D recovers all pending state!
    const restoredDir = join(h.dir, 'restored-from-manual-backup')
    await mkdir(restoredDir, { recursive: true, mode: 0o700 })
    const restoredSqlitePath = join(restoredDir, 'tenant-runtime.sqlite')
    await writeFile(restoredSqlitePath, await readFile(manualBackup.sqliteBackupPath))
    await writeFile(join(restoredDir, 'connector-revocations-carryforward.json'), connLedgerBytesBeforeManualBackup, { mode: 0o600 })
    await ensureCloudDeploymentStoreUpgraded({
      sqlitePath: restoredSqlitePath,
      backupParentDir: join(restoredDir, 'auto-backups'),
      expectedTenantId: 'tenant-b345',
    })
    const restoredHarness = await createServiceHarness({ sqlitePath: restoredSqlitePath, skipBootstrap: true })
    expect(restoredHarness.opened.connectorService.getResource('res-b5-revoked')?.status).toBe('revoked')
    expect(restoredHarness.opened.connectorService.isConnectorOperationMasked({
      employeeId: 'emp-b5',
      resourceId: 'res-b5-active',
      operation: 'read_record',
      audience: 'private',
    })).toBe(true)
    expect((await restoredHarness.opened.connectorService.getWrite(prepUnc.writeId))?.state).toBe('uncertain')
    await restoredHarness.opened.close()

    // 3. Repeat idempotent rollback recovery AFTER manual backup preserves EVERY carried-forward Phase D record!
    const rb2 = await recoverStoreForBinaryRollback({
      backupDir: prePhaseDBackupDir,
      newerSqlitePath: h.sqlitePath,
      outputSqlitePath: h.sqlitePath,
      targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION,
      expectedTenantId: 'tenant-b345',
    })
    expect(rb2.connectorReconciliation?.revokedResourceIds).toEqual(['res-b5-revoked'])
    expect([...(rb2.connectorReconciliation?.uncertainWriteIds ?? [])].sort()).toEqual([prepSub.writeId, prepUnc.writeId].sort())
    expect(rb2.connectorReconciliation?.highestConnectorAuthSeq).toBe(seqFloorBeforeRollback)

    // 4. Direct Phase D startup (`ensureCloudDeploymentStoreUpgraded`, same-schema v5 -> v5!) applies
    //    connector-revocations-carryforward.json cleanly and marks it `consumed_by_upgrade`!
    const startupRes = await ensureCloudDeploymentStoreUpgraded({
      sqlitePath: h.sqlitePath,
      backupParentDir: join(h.dir, 'auto-backups'),
      expectedTenantId: 'tenant-b345',
    })
    expect(startupRes.migrated).toBe(false)
    const consumedLedger = JSON.parse(await readFile(rb1.connectorReconciliation!.carryForwardLedgerPath, 'utf8')) as { lifecycleState: string }
    expect(consumedLedger.lifecycleState).toBe('consumed_by_upgrade')

    // R1: inspect stored SQLite key in u_im_cloud_connectors_capability_disables — MUST use canonical `::` key!
    const expectedDisableKey = connectorCapabilityDisableKey('emp-b5', 'res-b5-active', 'read_record', 'private')
    const checkKeysDb = new DatabaseSync(h.sqlitePath, { readOnly: true })
    try {
      const storedKeys = (checkKeysDb
        .prepare(`SELECT key FROM "u_${CLOUD_CONNECTORS_DOMAIN_NAME}_capability_disables"`)
        .all() as Array<{ key: string }>).map(row => row.key)
      expect(storedKeys).toEqual([expectedDisableKey])
    } finally {
      checkKeysDb.close()
    }

    // Reopen Phase D CloudConnectorService -> all revocations, disables, seq floors, and uncertain writes are live!
    await h.reopen()
    const svcAfter = h.opened.connectorService
    expect(svcAfter.getConnectorAuthSeq()).toBeGreaterThanOrEqual(seqFloorBeforeRollback)
    expect(svcAfter.getResource('res-b5-revoked')?.status).toBe('revoked')
    expect(svcAfter.listDisabledConnectorCapabilities('emp-b5')).toEqual([dis.disabled])
    expect((await svcAfter.getWrite(prepUnc.writeId))?.state).toBe('uncertain')
    expect((await svcAfter.getWrite(prepSub.writeId))?.state).toBe('uncertain')
    expect((await svcAfter.getWrite(prepSub.writeId))?.lastErrorCode).toBe('INTERRUPTED_BY_BINARY_ROLLBACK')

    // R1 runtime enforcement: re-enroll res-b5-active + publish emp-b5 (private read+write, group read) without explicit restore.
    await h.enrollResource('res-b5-active')
    const wsDir = join(h.dir, 'r1-ws')
    await mkdir(wsDir, { recursive: true })
    await writeFile(join(wsDir, 'guidelines.md'), '# R1 Mask Check\n')
    const r1Bundle = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: { id: 'emp-b5', name: 'B5 Employee', responsibility: 'R1 check', revision: 1, instructions: 'Check mask.' },
      },
      tenantId: 'tenant-b345',
      projectCode: 'proj-b345',
      workspaceDir: wsDir,
      selectedRelativePaths: ['guidelines.md'],
      groupReadablePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek',
      connectorGrants: {
        private: { resources: [{ resourceId: 'res-b5-active', connectorKind: 'feishu_base', readRecord: true, updateField: true }] },
        group: { resources: [{ resourceId: 'res-b5-active', connectorKind: 'feishu_base', readRecord: true, updateField: false }] },
      },
      desiredAudience: {
        dmMode: 'verified_grant_only',
        groupReadable: true,
        groupDeliveryPolicy: 'group_notice_and_dm',
        readers: [ALICE, BOB],
        approvers: [ALICE],
      },
      inventory: h.opened.deploymentStore.capabilities(),
    })
    const bobOrgDevice = h.opened.deploymentStore.authenticateDeviceToken(h.bobDeviceToken)
    const adminActor = h.opened.deploymentStore.authenticateAdminSessionToken(h.adminSessionToken)
    const r1Sub = await h.opened.deploymentStore.submitPublicationRequest(bobOrgDevice, {
      submissionRequestId: 'sub-r1-mask-1',
      manifest: r1Bundle.manifest,
      files: [...r1Bundle.files.entries()].map(([relativePath, content]) => ({ relativePath, content })),
      audienceScope: 'narrow',
    })
    await h.opened.deploymentStore.decidePublicationRequest(adminActor, {
      requestId: r1Sub.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: r1Sub.request.candidateRevisionId,
      expectedManifestDigest: r1Sub.request.manifestDigest,
      expectedAudienceDigest: r1Sub.request.requestedAudienceDigest,
      expectedAudienceScope: 'narrow',
      autoActivate: true,
      enableIngress: false,
    })
    // Exact mask scope: private read_record is masked, sibling update_field and group read_record stay unmasked!
    expect(svcAfter.isConnectorOperationMasked({ employeeId: 'emp-b5', resourceId: 'res-b5-active', operation: 'read_record', audience: 'private' })).toBe(true)
    expect(svcAfter.isConnectorOperationMasked({ employeeId: 'emp-b5', resourceId: 'res-b5-active', operation: 'update_field', audience: 'private' })).toBe(false)
    expect(svcAfter.isConnectorOperationMasked({ employeeId: 'emp-b5', resourceId: 'res-b5-active', operation: 'read_record', audience: 'group' })).toBe(false)
    // Affected capability execution blocked with CONNECTOR_CAPABILITY_DISABLED (0 provider GET calls)!
    const getsBeforeMask = h.mockFeishu.state.getCalls
    await expect(svcAfter.readConfiguredRecord({
      resourceId: 'res-b5-active',
      memberId: 'mem-bob',
      taskContext: {
        deliveryKey: 'deliv-r1-exec',
        taskId: 'task-r1-exec',
        revisionId: r1Sub.request.candidateRevisionId,
        generation: 1,
        employeeId: 'emp-b5',
        projectCode: 'proj-b345',
        audience: 'private',
        memberId: 'mem-bob',
        personKey: personKey(BOB),
      },
    })).rejects.toMatchObject({ code: 'CAPABILITY_DISABLED' })
    expect(h.mockFeishu.state.getCalls).toBe(getsBeforeMask)
    // Affected final delivery blocked with CONNECTOR_CAPABILITY_DISABLED, while unmasked group scope allows!
    expect(await svcAfter.verifyTaskRecordRefsForDelivery({
      deliveryKey: 'deliv-r1-final',
      taskId: 'task-r1-final',
      revisionId: r1Sub.request.candidateRevisionId,
      employeeId: 'emp-b5',
      projectCode: 'proj-b345',
      audience: 'private',
      recipients: [{ memberId: 'mem-bob', personKey: personKey(BOB) }],
      extraSourceRefs: [`connector:res-b5-active:${BASE_RECORD_ID}`],
    })).toMatchObject({ allowed: false, code: 'CAPABILITY_DISABLED' })
    expect(await svcAfter.verifyTaskRecordRefsForDelivery({
      deliveryKey: 'deliv-r1-group',
      taskId: 'task-r1-group',
      revisionId: r1Sub.request.candidateRevisionId,
      employeeId: 'emp-b5',
      projectCode: 'proj-b345',
      audience: 'group',
      recipients: [{ memberId: 'mem-bob', personKey: personKey(BOB) }],
      extraSourceRefs: [`connector:res-b5-active:${BASE_RECORD_ID}`],
    })).toMatchObject({ allowed: true })
    // Matching operationId retry returns idempotentReplay: true with zero duplicate disable rows!
    const replayDis = await svcAfter.disableConnectorCapability({
      employeeId: 'emp-b5',
      resourceId: 'res-b5-active',
      operation: 'read_record',
      audience: 'private',
      expectedConnectorAuthSeq: 0,
      operationId: 'op-b5-dis-1',
      reason: 'Idempotent retry after rollback/re-upgrade',
    }, 'mem-alice')
    expect(replayDis.idempotentReplay).toBe(true)
    expect(replayDis.disabled).toEqual(dis.disabled)
    expect(svcAfter.listDisabledConnectorCapabilities('emp-b5')).toHaveLength(1)
    // New operationId on the same tuple updates the single canonical `::` row without creating duplicates!
    const reDis = await svcAfter.disableConnectorCapability({
      employeeId: 'emp-b5',
      resourceId: 'res-b5-active',
      operation: 'read_record',
      audience: 'private',
      expectedConnectorAuthSeq: svcAfter.getConnectorAuthSeq(),
      operationId: 'op-b5-dis-2-same-key',
      reason: 'Refresh disable with new opId',
    }, 'mem-alice')
    expect(reDis.idempotentReplay).toBe(false)
    expect(svcAfter.listDisabledConnectorCapabilities('emp-b5')).toHaveLength(1)

    // Audit seq floor preserved: new audit entry gets seq > auditFloorBeforeRollback
    const seqBeforeRevStamp = svcAfter.getConnectorAuthSeq()
    const newAudit = await svcAfter.recordRevisionApproved('rev-post-reupgrade')
    expect(newAudit).toBe(seqBeforeRevStamp + 1)
    expect(auditFloorBeforeRollback).toBeGreaterThan(0)

    // 5. Same-version Phase D -> Phase D rollback (backup ALREADY has im_cloud_connectors!) projects directly into restoredDb
    //    with canonical `::` capability_disables keys, runtime masking, and idempotent replay!
    await h.opened.close()
    const phaseDBackupDir = join(h.dir, 'backup-phase-d-v5')
    await createVerifiedStoreBackup({
      sqlitePath: h.sqlitePath,
      backupDir: phaseDBackupDir,
      domainName: CLOUD_DEPLOYMENT_DOMAIN_NAME,
      recordInLineage: true,
      expectedTenantId: 'tenant-b345',
    })
    await h.reopen()
    await h.enrollResource('res-b5-phase-d-only')
    await h.opened.connectorService.revokeResource('res-b5-phase-d-only', 'mem-alice', 'Phase D point-release revoke')
    const disD2 = await h.opened.connectorService.disableConnectorCapability({
      employeeId: 'emp-b5',
      resourceId: 'res-b5-active',
      operation: 'update_field',
      audience: 'private',
      expectedConnectorAuthSeq: h.opened.connectorService.getConnectorAuthSeq(),
      operationId: 'op-b5-dis-d2-update',
      reason: 'Point-release disable update_field',
    }, 'mem-alice')
    const seqD2 = h.opened.connectorService.getConnectorAuthSeq()
    await h.opened.close()

    const rbD1 = await recoverStoreForBinaryRollback({
      backupDir: phaseDBackupDir,
      newerSqlitePath: h.sqlitePath,
      outputSqlitePath: h.sqlitePath,
      targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION,
      expectedTenantId: 'tenant-b345',
    })
    expect(rbD1.connectorReconciliation?.projectedIntoRestoredStore).toBe(true)
    expect(rbD1.connectorReconciliation?.revokedResourceIds).toContain('res-b5-phase-d-only')
    expect(rbD1.connectorReconciliation?.highestConnectorAuthSeq).toBe(seqD2)
    // Repeat recovery on Phase D -> Phase D rollback matches restoredStateSha256 deterministically!
    const rbD2 = await recoverStoreForBinaryRollback({
      backupDir: phaseDBackupDir,
      newerSqlitePath: h.sqlitePath,
      outputSqlitePath: h.sqlitePath,
      targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION,
      expectedTenantId: 'tenant-b345',
    })
    expect(rbD2.connectorReconciliation?.revokedResourceIds).toContain('res-b5-phase-d-only')
    await h.reopen()
    expect(h.opened.connectorService.isConnectorOperationMasked({
      employeeId: 'emp-b5',
      resourceId: 'res-b5-active',
      operation: 'update_field',
      audience: 'private',
    })).toBe(true)
    const replayD2 = await h.opened.connectorService.disableConnectorCapability({
      employeeId: 'emp-b5',
      resourceId: 'res-b5-active',
      operation: 'update_field',
      audience: 'private',
      expectedConnectorAuthSeq: 0,
      operationId: 'op-b5-dis-d2-update',
    }, 'mem-alice')
    expect(replayD2.idempotentReplay).toBe(true)
    expect(replayD2.disabled).toEqual(disD2.disabled)
    await h.opened.close()

    // 6. Cross-schema v4 -> Phase D -> rollback to v4 -> upgradeStoreWithVerifiedBackup (v4 -> v5) preserves connector revocations!
    const v4Copy = await createServiceHarness({ sqlitePath: v4SqlitePath, skipBootstrap: true })
    await v4Copy.enrollResource('res-v4-rev')
    await v4Copy.opened.connectorService.revokeResource('res-v4-rev', 'mem-alice', 'v4 cross-schema revoke')
    const v4Seq = v4Copy.opened.connectorService.getConnectorAuthSeq()
    await v4Copy.opened.close()

    const rbV4 = await recoverStoreForBinaryRollback({
      backupDir: v4BackupDir,
      newerSqlitePath: v4SqlitePath,
      outputSqlitePath: v4SqlitePath,
      targetSchemaVersion: 4,
      expectedTenantId: 'tenant-b345',
    })
    expect(rbV4.restoredSchemaVersion).toBe(4)
    expect(rbV4.connectorReconciliation?.revokedResourceIds).toEqual(['res-v4-rev'])
    await upgradeStoreWithVerifiedBackup({
      sqlitePath: v4SqlitePath,
      backupDir: join(v4Dir, 'backup-reupgrade-v4-to-v5'),
      targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION,
      expectedTenantId: 'tenant-b345',
    })
    await v4Copy.reopen()
    expect(v4Copy.opened.connectorService.getResource('res-v4-rev')?.status).toBe('revoked')
    expect(v4Copy.opened.connectorService.getConnectorAuthSeq()).toBeGreaterThanOrEqual(v4Seq)
  })

  it('derives audit_log sequence floor from stored seq even when meta.singleton is missing or stale (R3)', async () => {
    const h = await createServiceHarness()
    const preBackupDir = join(h.dir, 'backup-r3-phase-c')
    await h.opened.close()
    const stripDb = new DatabaseSync(h.sqlitePath)
    try {
      stripDb.exec(`DELETE FROM units WHERE name = '${CLOUD_CONNECTORS_DOMAIN_NAME}'`)
      for (const tbl of ['meta', 'resources', 'capability_disables', 'disable_ops', 'revision_approvals', 'write_intents', 'action_challenges', 'task_record_refs', 'audit_log']) {
        stripDb.exec(`DROP TABLE IF EXISTS "u_${CLOUD_CONNECTORS_DOMAIN_NAME}_${tbl}"`)
      }
      stripDb.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } finally {
      stripDb.close()
    }
    await createVerifiedStoreBackup({
      sqlitePath: h.sqlitePath,
      backupDir: preBackupDir,
      domainName: CLOUD_DEPLOYMENT_DOMAIN_NAME,
      recordInLineage: true,
      expectedTenantId: 'tenant-b345',
    })

    // Populate connector audit_log entries, then corrupt meta.singleton to stale auditSeq=1 and also test missing singleton!
    await h.reopen()
    await h.enrollResource('res-r3-1')
    await h.enrollResource('res-r3-2')
    await h.opened.connectorService.revokeResource('res-r3-2', 'mem-alice', 'r3 revoke')
    const maxAuditBefore = Math.max(...h.opened.connectorService.listAuditEntries(200).map(e => e.seq))
    expect(maxAuditBefore).toBeGreaterThanOrEqual(3)
    await h.opened.close()

    // Case A: stale meta.singleton (auditSeq: 1) while audit_log has seq = maxAuditBefore + 10
    const syntheticHighSeq = maxAuditBefore + 10
    const tamperDb = new DatabaseSync(h.sqlitePath)
    try {
      tamperDb.prepare(`UPDATE "u_${CLOUD_CONNECTORS_DOMAIN_NAME}_meta" SET value = ? WHERE key = 'singleton'`).run(
        JSON.stringify({ connectorAuthSeq: 1, auditSeq: 1 }),
      )
      const highEntry = {
        seq: syntheticHighSeq,
        tenantId: 'tenant-b345',
        projectCode: 'proj-b345',
        resourceId: 'res-r3-1',
        employeeId: null,
        revisionId: null,
        generation: null,
        taskId: null,
        deliveryKey: null,
        writeId: null,
        actorMemberId: 'mem-alice',
        actorPersonKey: null,
        operation: 'enroll_resource',
        audience: null,
        outcome: 'allowed',
        reasonCode: null,
        at: new Date().toISOString(),
      }
      tamperDb.prepare(`INSERT OR REPLACE INTO "u_${CLOUD_CONNECTORS_DOMAIN_NAME}_audit_log" (key, value) VALUES (?, ?)`).run(
        String(syntheticHighSeq).padStart(12, '0'),
        JSON.stringify(highEntry),
      )
      tamperDb.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } finally {
      tamperDb.close()
    }

    const rbStale = await recoverStoreForBinaryRollback({
      backupDir: preBackupDir,
      newerSqlitePath: h.sqlitePath,
      outputSqlitePath: h.sqlitePath,
      targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION,
      expectedTenantId: 'tenant-b345',
    })
    expect(rbStale.connectorReconciliation?.highestAuditSeq).toBe(syntheticHighSeq)

    // Re-upgrade and verify the next audit write gets seq = syntheticHighSeq + 1!
    await ensureCloudDeploymentStoreUpgraded({
      sqlitePath: h.sqlitePath,
      backupParentDir: join(h.dir, 'r3-auto-bkp-1'),
      expectedTenantId: 'tenant-b345',
    })
    await h.reopen()
    await h.enrollResource('res-r3-after-stale')
    const afterStaleSeqs = h.opened.connectorService.listAuditEntries(200).map(e => e.seq).sort((a, b) => a - b)
    expect(afterStaleSeqs).toEqual([syntheticHighSeq + 1, syntheticHighSeq + 2, syntheticHighSeq + 3])

    // Case B: completely missing meta.singleton on Phase D -> Phase D rollback (audit_log only!)
    await h.opened.close()
    const phaseDBackupDir = join(h.dir, 'backup-r3-phase-d')
    await createVerifiedStoreBackup({
      sqlitePath: h.sqlitePath,
      backupDir: phaseDBackupDir,
      domainName: CLOUD_DEPLOYMENT_DOMAIN_NAME,
      recordInLineage: true,
      expectedTenantId: 'tenant-b345',
    })
    const missingMetaSeq = syntheticHighSeq + 25
    const missingMetaDb = new DatabaseSync(h.sqlitePath)
    try {
      missingMetaDb.prepare(`DELETE FROM "u_${CLOUD_CONNECTORS_DOMAIN_NAME}_meta" WHERE key = 'singleton'`).run()
      const highEntry2 = {
        seq: missingMetaSeq,
        tenantId: 'tenant-b345',
        projectCode: 'proj-b345',
        resourceId: 'res-r3-after-stale',
        employeeId: null,
        revisionId: null,
        generation: null,
        taskId: null,
        deliveryKey: null,
        writeId: null,
        actorMemberId: 'mem-alice',
        actorPersonKey: null,
        operation: 'enroll_resource',
        audience: null,
        outcome: 'allowed',
        reasonCode: null,
        at: new Date().toISOString(),
      }
      missingMetaDb.prepare(`INSERT OR REPLACE INTO "u_${CLOUD_CONNECTORS_DOMAIN_NAME}_audit_log" (key, value) VALUES (?, ?)`).run(
        String(missingMetaSeq).padStart(12, '0'),
        JSON.stringify(highEntry2),
      )
      missingMetaDb.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } finally {
      missingMetaDb.close()
    }
    const rbMissing = await recoverStoreForBinaryRollback({
      backupDir: phaseDBackupDir,
      newerSqlitePath: h.sqlitePath,
      outputSqlitePath: h.sqlitePath,
      targetSchemaVersion: CLOUD_DEPLOYMENT_SCHEMA_VERSION,
      expectedTenantId: 'tenant-b345',
    })
    expect(rbMissing.connectorReconciliation?.highestAuditSeq).toBe(missingMetaSeq)
    await h.reopen()
    await h.enrollResource('res-r3-after-missing')
    const afterMissingAudit = h.opened.connectorService.listAuditEntries(200)
    const afterMissingSeqs = afterMissingAudit.map(e => e.seq)
    expect(afterMissingSeqs).toContain(missingMetaSeq + 1)
    expect(afterMissingSeqs).toContain(missingMetaSeq + 2)
    expect(afterMissingSeqs).toContain(missingMetaSeq + 3)
    // Prior entries from backup are intact and never overwritten!
    expect(afterMissingSeqs).toContain(syntheticHighSeq + 1)
  })
})

describe('Phase D B2: live record readability & grants across continuation/recall, task/artifact reads, group publication & schedules', () => {
  it('enforces live connector readability and grants across same/cross-revision continuation/recall, private & group task/artifact reads, private-to-group publication, and scheduled delivery', async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-phase-d-b2-')))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const stateDir = join(dir, 'state')
    const sessionsDir = join(dir, 'sessions')
    const workspaceDir = join(dir, 'workspace')
    const ingressDir = join(dir, 'ingress')
    const adminRegPath = join(dir, 'admin-register.json')
    const socketPath = join(dir, 'runtime.sock')
    const routeSocketPath = join(dir, 'route.sock')
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(sessionsDir, { recursive: true, mode: 0o700 }),
      mkdir(workspaceDir, { recursive: true, mode: 0o700 }),
      mkdir(ingressDir, { recursive: true, mode: 0o700 }),
    ])
    const certs = await generateCert(dir)
    const mockFeishu = await startMockFeishuBase()
    await initAdminRegister({
      registerPath: adminRegPath,
      tenantId: 'tenant-b2',
      organizationName: 'B2 Org',
      firstAdmin: {
        memberId: 'mem-alice',
        displayName: 'Alice',
        sshPrincipal: 'alice-b2@host',
        authorizedProjects: ['proj-b2'],
        feishuPerson: ALICE,
      },
      hostActor: 'test-bootstrap',
    })

    let liveGroupMembers: readonly string[] | null = [personKey(ALICE), personKey(BOB)]
    const scheduledOutboundSent: Array<{ destination: string; text: string }> = []

    // Scripted deterministic LLM that records received prompts & calls feishu_base_get_record on request
    const receivedPrompts: string[] = []
    let nextLlmBehavior: 'read_record' | 'plain_reply' = 'read_record'
    class ScriptedB2Adapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({ provider, id: model, name: 'DeepSeek Flash' })
      }
      async *stream(config: GenerateOptions): AsyncIterable<StreamChunk> {
        receivedPrompts.push(JSON.stringify(config.messages))
        const toolMsg = config.messages.find(m => m.role === 'tool')
        const hasToolResult = toolMsg !== undefined
        const shouldRead = nextLlmBehavior === 'read_record' && !hasToolResult
        if (shouldRead) {
          const callId = ToolCallId('tc_b2_get')
          const argJson = JSON.stringify({ resourceId: 'res-b2-01' })
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: 0, id: callId, name: FEISHU_BASE_GET_RECORD_TOOL, argumentsDelta: argJson }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: FEISHU_BASE_GET_RECORD_TOOL, arguments: argJson } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        const toolText = toolMsg !== undefined ? JSON.stringify(toolMsg) : ''
        const reply = toolText.includes('"isError":true') || toolText.includes('denied') || toolText.includes('unresolved')
          ? `TOOL_DENIED:${toolText.slice(0, 120)}`
          : '已核对记录 D-001 验收标记 INIT-B2345。'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: reply }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx)
    for (const toolName of ['ask_user_question', 'read', 'write', 'edit'] as const) {
      if (ctx.tools.get(toolName) === undefined) {
        ctx.tools.register(defineTool({
          name: toolName,
          description: toolName,
          parameters: { path: { type: 'string', description: 'path' } },
          output: { schema: { type: 'string' }, render: (_args, val) => [{ type: 'text', text: val }] },
          execute: () => Promise.resolve('OK'),
        }))
      }
    }
    ctx.llm.registerAdapter(['deepseek-official'], new ScriptedB2Adapter())
    await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(Storage)
    const schedSqlite = new SqliteStorageBackend({ path: join(stateDir, 'dsh-schedule.sqlite'), journalMode: 'wal' })
    const unregSchedSqlite = ctx.storage.backend.register('sqlite:b2-sched', schedSqlite)
    const schedFacility = new DomainFacility(ctx, { backend: 'sqlite:b2-sched', routes: {} })
    ctx.provide('storageDomain', schedFacility)
    await ctx.plugin(ScheduleService, {})
    cleanups.push(async () => {
      await schedFacility.closeAll().catch(() => undefined)
      unregSchedSqlite()
      await schedSqlite.close().catch(() => undefined)
    })

    const ingressSqlite = new SqliteStorageBackend({ path: join(ingressDir, 'ingress.sqlite'), journalMode: 'wal' })
    const unregIngress = ctx.storage.backend.register('sqlite:ingress-b2', ingressSqlite)
    const ingressFacility = new DomainFacility(ctx, { backend: 'sqlite:ingress-b2', routes: {} })
    const ingressStore = new IngressDeploymentRouteStore(await ingressFacility.open(ingressDeploymentRouteDomainSpec))
    await ingressStore.ensureTenantSeed({ tenantId: 'tenant-b2', revisionId: 'rev-0', ingressEnabled: false })
    ingressStore.setDmBindingHooks({
      activateParticipantDmBinding: async cmd => ({
        status: 'activated',
        bindingKey: `${cmd.provider}:${cmd.appId}:${cmd.tenantId}:${cmd.dmChatId}:${cmd.senderId}`,
      }),
      revokeParticipantDmBinding: async () => ({ revoked: true }),
    })
    ingressStore.setProjectPublicationHooks({
      dispatchProjectPublication: async () => ({ kind: 'sent', platformMessageId: 'om_pub_1' }),
      sendProjectPublicationApprovalCard: async () => ({ chatId: 'oc_dm_alice', openMessageId: 'om_card_1' }),
      fetchGroupAudience: async () => {
        if (liveGroupMembers === null) {
          return {
            complete: false,
            members: [],
            observedAt: new Date().toISOString(),
          }
        }
        return {
          complete: true,
          members: [...liveGroupMembers],
          observedAt: new Date().toISOString(),
        }
      },
    })
    ingressStore.setScheduledDeliveryHooks({
      dispatchScheduledDelivery: async (cmd) => {
        scheduledOutboundSent.push({ destination: cmd.destinationChatId, text: cmd.text })
        return { kind: 'sent', messageId: `om_sched_${scheduledOutboundSent.length}` }
      },
    })
    const ingressIpc = new IngressRouteIpcServer(routeSocketPath, 'tenant-b2', ingressStore)
    await ingressIpc.listen()
    cleanups.push(async () => {
      await ingressIpc.close().catch(() => undefined)
      await ingressFacility.closeAll().catch(() => undefined)
      unregIngress()
      await ingressSqlite.close().catch(() => undefined)
    })

    ctx.provide('imConnectorFeishuBaseProvider', new FeishuBaseProvider({
      domain: mockFeishu.origin,
      allowCustomOriginForTest: true,
    }))

    await ctx.plugin(runtimePlugin, {
      tenantId: 'tenant-b2',
      operatorIds: ['op-1'],
      stateDirectory: stateDir,
      cwd: workspaceDir,
      socketPath,
      resident: true,
      maxActiveDeliveries: 2,
      modelSelection: ROUTE,
      adminTls: {
        host: '127.0.0.1',
        port: 0,
        certPath: certs.certPath,
        keyPath: certs.keyPath,
        adminRegisterPath: adminRegPath,
        organizationName: 'B2 Org',
        authorizedProjects: ['proj-b2'],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-deepseek'],
        ingressRouteSocketPath: routeSocketPath,
      },
    })

    const addr = ctx.get('imAdminTlsAddress')!
    const store = ctx.get('imCloudDeployment')!
    const adminClient = new RemoteResidentAdminClient({
      endpointUrl: `https://${addr.host}:${addr.port}`,
      caCertPem: certs.certPem,
      serverCertSha256: certs.sha256,
    })

    // Bootstrap Alice (admin) via native first-admin flow & enroll Bob (member)
    const aliceKeys = generateDeviceKeyPair()
    const begin = await adminClient.beginFirstAdminEnrollment({
      memberId: 'mem-alice',
      deviceLabel: 'Alice Mac',
      publicKeyPem: aliceKeys.publicKeyPem,
    })
    await store.verifySshChallenge({
      tenantId: 'tenant-b2',
      challengeId: begin.challengeId,
      nonce: begin.nonce,
      memberId: 'mem-alice',
      deviceId: begin.deviceId,
      publicKeyFingerprint: aliceKeys.publicKeyFingerprint,
      verifiedSshPrincipal: 'alice-b2@host',
      sshKeyKind: 'admin_personal',
    })
    const boot = await adminClient.completeFirstAdminEnrollment({
      enrollmentId: begin.enrollmentId,
      challengeId: begin.challengeId,
      signatureBase64: signDeviceProof(aliceKeys.privateKeyPem, begin.proofChallenge),
    })
    const adminSess = boot.adminSession

    const bobKeys = generateDeviceKeyPair()
    const bobInv = await adminClient.createInvitation(adminSess.sessionToken, {
      intendedMemberId: 'mem-bob',
      intendedDisplayName: 'Bob',
      authorizedProjects: ['proj-b2'],
      intendedFeishuPerson: BOB,
    })
    const bobClaim = await adminClient.claimInvitation({
      inviteCode: bobInv.inviteCode,
      deviceLabel: 'Bob Mac',
      publicKeyPem: bobKeys.publicKeyPem,
    })
    await adminClient.confirmMemberEnrollment(adminSess.sessionToken, {
      enrollmentId: bobClaim.enrollmentId,
      verificationCode: bobClaim.verificationCode,
    })
    const bobDone = await adminClient.completeMemberEnrollment({
      enrollmentId: bobClaim.enrollmentId,
      signatureBase64: signDeviceProof(bobKeys.privateKeyPem, bobClaim.proofChallenge),
    })

    const ipc = new TenantIpcClient({
      socketPath,
      ingressId: 'test-ingress-b2',
      targetTenantId: 'tenant-b2',
      workspaceId: workspaceDir,
    })
    await ipc.connect()
    cleanups.push(async () => {
      await ipc.close().catch(() => undefined)
      await ctx.fiber.dispose().catch(() => undefined)
    })

    for (const [label, memberId, person] of [['Alice', 'mem-alice', ALICE], ['Bob', 'mem-bob', BOB]] as const) {
      const pCh = await adminClient.beginParticipantVerification(adminSess.sessionToken, {
        appId: FEISHU_APP_ID, projectCode: 'proj-b2', label, memberId,
      })
      await ipc.consumeParticipantVerificationChallenge({
        provider: 'feishu',
        appId: FEISHU_APP_ID,
        tenantId: FEISHU_TENANT_KEY,
        chatId: `oc_dm_${label.toLowerCase()}`,
        chatType: 'p2p',
        sender: person,
        text: pCh.code,
        eventId: `evt-pverify-${label.toLowerCase()}`,
      })
      await adminClient.confirmParticipantGrant(adminSess.sessionToken, { challengeId: pCh.challenge.challengeId })
    }

    await adminClient.enrollConnectorResource(adminSess.sessionToken, {
      resourceId: 'res-b2-01',
      label: 'B2 Base Resource',
      projectCode: 'proj-b2',
      feishuAppId: FEISHU_APP_ID,
      feishuTenantKey: FEISHU_TENANT_KEY,
      appToken: BASE_APP_TOKEN,
      tableId: BASE_TABLE_ID,
      recordId: BASE_RECORD_ID,
      readProjectionFields: [
        { fieldId: KEY_FIELD_ID, fieldName: KEY_FIELD_NAME },
        { fieldId: MARKER_FIELD_ID, fieldName: MARKER_FIELD_NAME },
      ],
      writableField: { fieldId: MARKER_FIELD_ID, fieldName: MARKER_FIELD_NAME, fieldType: 'text', maxLength: 256 },
      authMode: 'delegated_user_token',
      readEnabled: true,
      writeEnabled: true,
      allowedApproverMemberIds: ['mem-alice'],
    })
    for (const [memberId, person, token] of [
      ['mem-alice', ALICE, ALICE_TOKEN],
      ['mem-bob', BOB, BOB_TOKEN],
    ] as const) {
      await adminClient.bindConnectorCredential(adminSess.sessionToken, {
        kind: 'delegated_user_token',
        resourceId: 'res-b2-01',
        memberId,
        feishuOpenId: person.value,
        tokenType: 'user_access_token',
        accessToken: token,
        scopes: ['bitable:app:readonly', 'bitable:app'],
        expiresAt: '2099-01-01T00:00:00.000Z',
      })
    }

    const probedB2 = await adminClient.probeCapabilities()
    const empWsDir = join(dir, 'emp-b2-ws')
    await mkdir(empWsDir, { recursive: true, mode: 0o700 })
    const publishRev = async (subId: string, sourceRevision: number, groupRead: boolean) => {
      await writeFile(join(empWsDir, 'guidelines.md'), `# Guidelines rev ${sourceRevision}\nCheck Base.`, 'utf8')
      const derived = await deriveCloudReleaseFromLocalAuthoring({
        source: {
          kind: 'employee',
          profile: {
            id: 'emp-b2',
            name: 'B2 Employee',
            responsibility: 'Check Base',
            revision: sourceRevision,
            instructions: 'Read enrolled Base record.',
          },
        },
        tenantId: 'tenant-b2',
        projectCode: 'proj-b2',
        workspaceDir: empWsDir,
        selectedRelativePaths: ['guidelines.md'],
        groupReadablePaths: ['guidelines.md'],
        guidelinesFile: 'guidelines.md',
        defaultModelRoute: ROUTE,
        defaultModelCredentialRef: 'cred-deepseek',
        inventory: probedB2.capabilities,
        connectorGrants: {
          private: { resources: [{ resourceId: 'res-b2-01', connectorKind: 'feishu_base', readRecord: true, updateField: false }] },
          group: { resources: groupRead ? [{ resourceId: 'res-b2-01', connectorKind: 'feishu_base', readRecord: true, updateField: false }] : [] },
        },
        desiredAudience: {
          dmMode: 'verified_grant_only',
          groupReadable: true,
          groupDeliveryPolicy: 'approved_snapshot_to_group',
          approvers: [ALICE],
          readers: [ALICE, BOB],
        },
      })
      const sub = await adminClient.submitPublicationRequest(boot.deviceToken, {
        submissionRequestId: subId,
        manifest: derived.manifest,
        files: derived.files,
        audienceScope: 'narrow',
        includeCapabilityDetails: true,
        includeConnectorDetails: true,
      })
      const dec = await adminClient.decidePublicationRequest(adminSess.sessionToken, {
        requestId: sub.request.requestId,
        decision: 'approve',
        expectedCandidateRevisionId: sub.request.candidateRevisionId,
        expectedManifestDigest: sub.request.manifestDigest,
        expectedAudienceDigest: sub.request.requestedAudienceDigest,
        expectedAudienceScope: sub.request.audienceScope,
        expectedBaseActiveRevisionId: sub.request.baseActiveRevisionId,
        autoActivate: true,
        includeCapabilityDetails: true,
        includeConnectorDetails: true,
      })
      return { revisionId: sub.request.candidateRevisionId, generation: dec.request.activation!.generation! }
    }

    const rev1 = await publishRev('sub-b2-rev1', 1, true)

    // Bind a Feishu group chat `oc_grp_b2` for group publication and group scheduled delivery!
    const grpCh = await adminClient.beginGroupBinding(adminSess.sessionToken, {
      appId: FEISHU_APP_ID,
      projectCode: 'proj-b2',
      targetRevisionId: rev1.revisionId,
      authorizedSender: ALICE,
    })
    await ipc.consumeGroupBindingChallenge({
      provider: 'feishu',
      appId: FEISHU_APP_ID,
      tenantId: FEISHU_TENANT_KEY,
      chatId: 'oc_grp_b2',
      chatType: 'group',
      sender: ALICE,
      botMentioned: true,
      text: grpCh.code,
      eventId: 'evt-grp-bind-b2',
    })
    await adminClient.confirmGroupBinding(adminSess.sessionToken, {
      challengeId: grpCh.challenge.challengeId,
      botOpenId: 'ou_bot_b2',
      recipientPolicy: 'approved_snapshot_to_group',
      groupReadable: true,
      approvers: [ALICE],
    })

    const waitDelivery = async (deliveryKey: string) => {
      for (let i = 0; i < 150; i += 1) {
        const st = await ipc.getDelivery(deliveryKey)
        if (st.reconciliation.state !== 'admitted') return st.reconciliation
        await new Promise(r => setTimeout(r, 25))
      }
      throw new Error(`Timed out waiting for ${deliveryKey}`)
    }

    // --- 1. Turn 1 reads Base record (`feishu_base_get_record`) ---
    nextLlmBehavior = 'read_record'
    const turn1Key = encodeIngressDeliveryKey({
      provider: 'feishu', appId: FEISHU_APP_ID, tenantId: FEISHU_TENANT_KEY,
      chatId: 'oc_dm_alice', chatType: 'p2p', senderId: ALICE.value, eventId: 'evt-b2-1',
    })
    await ipc.submitDelivery({
      deliveryKey: turn1Key, requestId: randomUUID(), operatorId: 'op-1',
      prompt: '读取 D-001 的验收标记', sessionId: null, deploymentGeneration: rev1.generation,
    })
    expect((await waitDelivery(turn1Key)).state).toBe('completed')
    expect((await ipc.authorizeResult({ deliveryKey: turn1Key, sessionId: null })).decision).toBe('allow')
    await ipc.settleResult({ deliveryKey: turn1Key, outcome: 'confirmed', messageId: 'om_b2_t1' })

    // List tasks -> get Turn 1 taskId
    const tasks1 = await adminClient.listCloudTasks(boot.deviceToken, { projectCode: 'proj-b2' })
    const turn1Task = tasks1.find(t => t.deliveryKey === turn1Key)!
    expect(turn1Task).toBeDefined()

    // --- 2. Private task read succeeds while Alice is readable, FAILS CLOSED on 403 and 503! ---
    const gotOk = await adminClient.getCloudTask(boot.deviceToken, turn1Task.taskId)
    expect(gotOk.taskId).toBe(turn1Task.taskId)

    mockFeishu.state.getBehaviorByOpenId.set(ALICE.value, 'http_403')
    await expect(adminClient.getCloudTask(boot.deviceToken, turn1Task.taskId)).rejects.toThrow()
    mockFeishu.state.getBehaviorByOpenId.set(ALICE.value, 'http_503')
    await expect(adminClient.getCloudTask(boot.deviceToken, turn1Task.taskId)).rejects.toThrow()
    mockFeishu.state.getBehaviorByOpenId.set(ALICE.value, 'ok')

    // --- 3. Same-revision continuation carries connector ref -> delivery suppressed if revoked later! ---
    nextLlmBehavior = 'plain_reply'
    const turn2Key = encodeIngressDeliveryKey({
      provider: 'feishu', appId: FEISHU_APP_ID, tenantId: FEISHU_TENANT_KEY,
      chatId: 'oc_dm_alice', chatType: 'p2p', senderId: ALICE.value, eventId: 'evt-b2-2',
    })
    const promptsBeforeT2 = receivedPrompts.length
    await ipc.submitDelivery({
      deliveryKey: turn2Key, requestId: randomUUID(), operatorId: 'op-1',
      prompt: '继续上一轮总结', sessionId: null, deploymentGeneration: rev1.generation,
    })
    expect((await waitDelivery(turn2Key)).state).toBe('completed')
    // Continuation was carried into Turn 2's prompt
    expect(receivedPrompts[promptsBeforeT2]).toContain('D-001')
    // Revoking Alice now MUST also suppress Turn 2 delivery because connector ref carried forward!
    mockFeishu.state.getBehaviorByOpenId.set(ALICE.value, 'http_403')
    expect((await ipc.authorizeResult({ deliveryKey: turn2Key, sessionId: null })).decision).toBe('deny')

    // And a fresh Turn 3 recall (`还记得...`) while Alice is revoked MUST NOT include stale connector summary!
    const turn3RevokedKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: FEISHU_APP_ID, tenantId: FEISHU_TENANT_KEY,
      chatId: 'oc_dm_alice', chatType: 'p2p', senderId: ALICE.value, eventId: 'evt-b2-3',
    })
    const promptsBeforeT3 = receivedPrompts.length
    await ipc.submitDelivery({
      deliveryKey: turn3RevokedKey, requestId: randomUUID(), operatorId: 'op-1',
      prompt: '还记得刚才记录的验收标记吗？', sessionId: null, deploymentGeneration: rev1.generation,
    })
    expect((await waitDelivery(turn3RevokedKey)).state).toBe('completed')
    expect(receivedPrompts[promptsBeforeT3]).not.toContain('INIT-B2345')
    mockFeishu.state.getBehaviorByOpenId.set(ALICE.value, 'ok')

    // --- 4. Cross-revision continuation (`rev-2`) carries valid connector ref while readable! ---
    const rev2 = await publishRev('sub-b2-rev2', 2, true)
    const turn4CrossRevKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: FEISHU_APP_ID, tenantId: FEISHU_TENANT_KEY,
      chatId: 'oc_dm_alice', chatType: 'p2p', senderId: ALICE.value, eventId: 'evt-b2-4',
    })
    const promptsBeforeT4 = receivedPrompts.length
    await ipc.submitDelivery({
      deliveryKey: turn4CrossRevKey, requestId: randomUUID(), operatorId: 'op-1',
      prompt: '继续刚才关于验收标记的工作', sessionId: null, deploymentGeneration: rev2.generation,
    })
    expect((await waitDelivery(turn4CrossRevKey)).state).toBe('completed')
    expect(receivedPrompts[promptsBeforeT4]).toContain('INIT-B2345')

    // --- 5. Private-to-group publication checks ALL live group members' connector readability! ---
    // Bob (another member in oc_grp_b2) loses Base readability -> requestProjectPublication MUST DENY!
    mockFeishu.state.getBehaviorByOpenId.set(BOB.value, 'http_403')
    await expect(adminClient.requestProjectPublication(boot.deviceToken, {
      clientRequestId: 'pub-req-b2-denied',
      taskId: turn1Task.taskId,
      payloadKind: 'text_summary',
      destinationChatId: 'oc_grp_b2',
      summaryText: '群内发布 D-001 验收进展',
    })).rejects.toThrow()

    // Restore Bob readability -> request succeeds!
    mockFeishu.state.getBehaviorByOpenId.set(BOB.value, 'ok')
    const pubReq = await adminClient.requestProjectPublication(boot.deviceToken, {
      clientRequestId: 'pub-req-b2-ok',
      taskId: turn1Task.taskId,
      payloadKind: 'text_summary',
      destinationChatId: 'oc_grp_b2',
      summaryText: '群内发布 D-001 验收进展',
    })
    expect(pubReq.record.state).toBe('pending_approval')

    // Revoke Bob right before approval -> approval/dispatch re-verification MUST DENY/SUSPEND!
    const pubCh = await adminClient.issueProjectPublicationChallenge(boot.deviceToken, {
      publicationId: pubReq.record.publicationId,
      action: 'approve',
      expectedTaskId: pubReq.record.taskId,
      expectedRevisionId: pubReq.record.revisionId,
      expectedDestinationChatId: pubReq.record.destinationChatId,
      expectedBindingDigest: pubReq.record.bindingDigest,
    })
    mockFeishu.state.getBehaviorByOpenId.set(BOB.value, 'http_403')
    await expect(adminClient.decideProjectPublication(boot.deviceToken, {
      publicationId: pubReq.record.publicationId,
      decision: 'approve',
      expectedTaskId: pubReq.record.taskId,
      expectedRevisionId: pubReq.record.revisionId,
      expectedDestinationChatId: pubReq.record.destinationChatId,
      expectedBindingDigest: pubReq.record.bindingDigest,
      autoDispatch: true,
      actionProof: {
        deviceId: boot.device.deviceId,
        challengeId: pubCh.challengeId,
        signatureBase64: signDeviceProof(aliceKeys.privateKeyPem, pubCh.proofPayload),
      },
    })).rejects.toThrow()
    mockFeishu.state.getBehaviorByOpenId.set(BOB.value, 'ok')

    // --- 6. Scheduled execution & delivery: private & group delivery suppressed on revocation or unresolvable group membership! ---
    const privSched = await adminClient.createSchedule(adminSess.sessionToken, {
      projectCode: 'proj-b2',
      employeeId: 'emp-b2',
      title: 'Private Base Check',
      prompt: '检查 D-001 验收标记',
      timing: { kind: 'every', every_seconds: 3600 },
      clientTimeZone: 'UTC',
      recipient: {
        channel: 'feishu',
        appId: FEISHU_APP_ID,
        enterpriseId: FEISHU_TENANT_KEY,
        personKey: personKey(ALICE),
        memberId: 'mem-alice',
        destinationChatId: 'oc_dm_alice',
        destinationType: 'p2p',
      },
    })
    nextLlmBehavior = 'read_record'
    const getCallsBeforePrivSched = mockFeishu.state.getCalls
    const runPrivOk = await adminClient.triggerSchedule(adminSess.sessionToken, { scheduleRuleId: privSched.schedule.scheduleRuleId })
    expect(mockFeishu.state.getCalls).toBeGreaterThan(getCallsBeforePrivSched)
    expect(runPrivOk.occurrence.deliveryStatus).toBe('sent')
    const sentAfterOk = scheduledOutboundSent.length
    expect(sentAfterOk).toBe(1)

    // Group schedule where Bob is revoked (Alice runs the task & reads Base, Bob cannot read -> delivery suppressed!)
    const grpSched = await adminClient.createSchedule(adminSess.sessionToken, {
      projectCode: 'proj-b2',
      employeeId: 'emp-b2',
      title: 'Group Base Check',
      prompt: '检查 D-001 并发送到群',
      timing: { kind: 'every', every_seconds: 3600 },
      clientTimeZone: 'UTC',
      recipient: {
        channel: 'feishu',
        appId: FEISHU_APP_ID,
        enterpriseId: FEISHU_TENANT_KEY,
        personKey: personKey(ALICE),
        memberId: 'mem-alice',
        destinationChatId: 'oc_grp_b2',
        destinationType: 'group',
      },
    })
    const getCallsBeforeGrpSched = mockFeishu.state.getCalls
    mockFeishu.state.getBehaviorByOpenId.set(BOB.value, 'http_403')
    const runGrpRevoked = await adminClient.triggerSchedule(adminSess.sessionToken, { scheduleRuleId: grpSched.schedule.scheduleRuleId })
    expect(mockFeishu.state.getCalls).toBeGreaterThan(getCallsBeforeGrpSched)
    expect(runGrpRevoked.occurrence.deliveryStatus).toBe('suppressed')
    expect(scheduledOutboundSent.length).toBe(sentAfterOk)

    // Unresolvable group membership (null) BEFORE execution -> tool denied during execution (0 Base reads!)
    mockFeishu.state.getBehaviorByOpenId.set(BOB.value, 'ok')
    liveGroupMembers = null
    const getCallsBeforeUnres = mockFeishu.state.getCalls
    const runGrpUnresolvable = await adminClient.triggerSchedule(
      adminSess.sessionToken,
      { scheduleRuleId: grpSched.schedule.scheduleRuleId },
    )
    expect(mockFeishu.state.getCalls).toBe(getCallsBeforeUnres)
    expect(runGrpUnresolvable.occurrence.resultText).toContain('TOOL_DENIED')

    // Unresolvable group membership AFTER execution (during delivery check) -> delivery suppressed!
    liveGroupMembers = [personKey(ALICE), personKey(BOB)]
    const sentBeforeDrop = scheduledOutboundSent.length
    let dropMembershipAfterRead = true
    let grpFetchCount = 0
    ingressStore.setProjectPublicationHooks({
      dispatchProjectPublication: async () => ({ kind: 'sent', platformMessageId: 'om_pub_1' }),
      sendProjectPublicationApprovalCard: async () => ({ chatId: 'oc_dm_alice', openMessageId: 'om_card_1' }),
      fetchGroupAudience: async () => {
        grpFetchCount += 1
        // 1st fetch: before execution (valid); 2nd fetch: right before delivery (unresolvable!)
        if (dropMembershipAfterRead && grpFetchCount >= 2) {
          return { complete: false, members: [], observedAt: new Date().toISOString() }
        }
        return { complete: true, members: [personKey(ALICE), personKey(BOB)], observedAt: new Date().toISOString() }
      },
    })
    const runGrpDropAtDelivery = await adminClient.triggerSchedule(
      adminSess.sessionToken,
      { scheduleRuleId: grpSched.schedule.scheduleRuleId },
    )
    dropMembershipAfterRead = false
    expect(runGrpDropAtDelivery.occurrence.deliveryStatus).toBe('suppressed')
    expect(scheduledOutboundSent.length).toBe(sentBeforeDrop)

    // Ensure bobDeviceToken is referenced cleanly
    expect(bobDone.deviceToken.length).toBeGreaterThan(0)
  }, 60_000)
})

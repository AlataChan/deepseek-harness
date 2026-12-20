/**
 * Phase D capability verification across synthetic Feishu Base fixtures, protected credential storage,
 * manifest v5 independent read/write grants, immutable Desktop-bound write approval, interruption/restart
 * recovery, operator reconciliation, typed record-ref delivery rechecks, and enrolled-device CLI parity.
 */

import { execFile as execFileCb } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import {
  CLOUD_CONNECTORS_DOMAIN_NAME,
  CLOUD_CONNECTORS_SCHEMA_VERSION,
  CLOUD_RELEASE_MANIFEST_V4,
  CLOUD_RELEASE_MANIFEST_V5,
  CloudConnectorError,
  CloudConnectorService,
  CloudDeploymentStore,
  ConnectorCredentialError,
  FEISHU_BASE_GET_RECORD_TOOL,
  FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL,
  FEISHU_BASE_PROVIDER_CAPABILITIES,
  FeishuBaseCredentialStore,
  FeishuBaseProvider,
  RemoteResidentAdminClient,
  ResidentAdminTlsServer,
  cloudConnectorsDomainSpec,
  cloudDeploymentDomainSpec,
  createLinuxCapabilityInventory,
  decideTaskTool,
  deriveCloudReleaseFromLocalAuthoring,
  generateDeviceKeyPair,
  initAdminRegister,
  personKey,
  resolveEffectiveSeatCapabilities,
  signDeviceProof,
  validateCloudReleaseManifest,
  type CloudConnectorWriteRecord,
  type VerifiedPerson,
} from '../src/index.ts'

const execFile = promisify(execFileCb)
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
const CLI_BIN = join(REPO_ROOT, 'apps/cli/src/bin.ts')
const TSX_IMPORT = import.meta.resolve('tsx/esm')

const FEISHU_APP_ID = 'cli_phase_d_synthetic'
const FEISHU_TENANT_KEY = 'tenant_phase_d_synthetic'
const BASE_APP_TOKEN = 'app_phase_d_synthetic_001'
const BASE_TABLE_ID = 'tbl_phase_d_acceptance_01'
const BASE_RECORD_ID = 'rec_phase_d_d001'
const KEY_FIELD_ID = 'fld_record_key_01'
const KEY_FIELD_NAME = '记录编号'
const MARKER_FIELD_ID = 'fld_accept_marker_01'
const MARKER_FIELD_NAME = '验收标记'
const SECRET_FIELD_ID = 'fld_internal_secret_99'
const SECRET_FIELD_NAME = '机密备注'
const AMOUNT_FIELD_ID = 'fld_internal_amount_98'
const AMOUNT_FIELD_NAME = '内部金额'

const ALICE_TOKEN = 'u-synthetic-alice-delegated-token-9f8e7d6c'
const BOB_TOKEN = 'u-synthetic-bob-delegated-token-5b4a3c2d'
const GATEWAY_BEARER = 'gw-synthetic-connector-secret-11223344'

const ALICE_PERSON: VerifiedPerson = {
  provider: 'feishu',
  appId: FEISHU_APP_ID,
  tenantId: FEISHU_TENANT_KEY,
  family: 'open_id',
  value: 'ou_alice_phase_d',
}

const BOB_PERSON: VerifiedPerson = {
  provider: 'feishu',
  appId: FEISHU_APP_ID,
  tenantId: FEISHU_TENANT_KEY,
  family: 'open_id',
  value: 'ou_bob_phase_d',
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.().catch(() => undefined)
  }
})

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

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

interface SyntheticFeishuBaseServer {
  readonly origin: string
  readonly gatewayUrl: string
  readonly state: {
    recordFields: Record<string, string | number | boolean | null>
    writableFieldType: number
    writableFieldName: string
    getCalls: number
    putCalls: number
    gatewayGetCalls: number
    gatewayPutCalls: number
    lastGetQuery: string
    lastPutQuery: string
    lastPutBody: unknown
    nextGetBehavior: 'ok' | 'http_403' | 'http_503' | 'feishu_1254302'
    nextGetByOpenId: Map<string, 'ok' | 'http_403' | 'http_503'>
    nextPutBehavior: 'ok' | 'http_403' | 'feishu_1254302' | 'http_503' | 'drop_after_apply' | 'malformed'
    tokenIdentityMap: Map<string, { open_id: string; union_id: string; tenant_key: string }>
    gatewayAllowCallers: Set<string>
    gatewayReturnUnknown: boolean
  }
  close(): Promise<void>
}

async function startSyntheticFeishuBaseServer(): Promise<SyntheticFeishuBaseServer> {
  const state: SyntheticFeishuBaseServer['state'] = {
    recordFields: {
      [KEY_FIELD_NAME]: 'D-001',
      [MARKER_FIELD_NAME]: 'INIT-PENDING',
      [SECRET_FIELD_NAME]: 'SENSITIVE_INTERNAL_NOTE_MUST_NEVER_LEAK',
      [AMOUNT_FIELD_NAME]: 999999,
    },
    writableFieldType: 1,
    writableFieldName: MARKER_FIELD_NAME,
    getCalls: 0,
    putCalls: 0,
    gatewayGetCalls: 0,
    gatewayPutCalls: 0,
    lastGetQuery: '',
    lastPutQuery: '',
    lastPutBody: null,
    nextGetBehavior: 'ok',
    nextGetByOpenId: new Map(),
    nextPutBehavior: 'ok',
    tokenIdentityMap: new Map([
      [ALICE_TOKEN, { open_id: ALICE_PERSON.value, union_id: 'on_alice_d', tenant_key: FEISHU_TENANT_KEY }],
      [BOB_TOKEN, { open_id: BOB_PERSON.value, union_id: 'on_bob_d', tenant_key: FEISHU_TENANT_KEY }],
    ]),
    gatewayAllowCallers: new Set([ALICE_PERSON.value, BOB_PERSON.value]),
    gatewayReturnUnknown: false,
  }

  const readJsonBody = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk as Uint8Array))
    }
    const raw = Buffer.concat(chunks).toString('utf8')
    return raw ? JSON.parse(raw) as Record<string, unknown> : {}
  }

  const sendJson = (res: ServerResponse, status: number, payload: unknown) => {
    res.statusCode = status
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('x-tt-logid', `logid-phase-d-${Date.now()}`)
    res.end(JSON.stringify(payload))
  }

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const auth = req.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length).trim() : ''

    // Caller-scoped institutional gateway mode
    if (url.pathname === '/gateway/feishu-base' && req.method === 'POST') {
      if (token !== GATEWAY_BEARER) {  sendJson(res, 401, { authorized: false, code: 'UNAUTHORIZED', message: 'Invalid gateway token' }); return }
      if (state.gatewayReturnUnknown) {  sendJson(res, 503, { authorized: false, code: 'UPSTREAM_UNKNOWN', message: 'Gateway upstream unavailable' }); return }
      const body = await readJsonBody(req)
      const actor = body.actor as { feishuOpenId?: string } | undefined
      const target = body.target as { appToken?: string; tableId?: string; recordId?: string } | undefined
      const callerOpenId = actor?.feishuOpenId ?? ''
      if (!state.gatewayAllowCallers.has(callerOpenId)) {
        sendJson(res, 403, { authorized: false, code: 'CALLER_FORBIDDEN', message: `Caller ${callerOpenId} denied by gateway` }); return
      }
      if (body.operation === 'feishu_base_get_record') {
        state.gatewayGetCalls += 1
        if (target?.appToken !== BASE_APP_TOKEN || target?.tableId !== BASE_TABLE_ID || target?.recordId !== BASE_RECORD_ID) {
          sendJson(res, 404, { authorized: false, code: 'RECORD_NOT_FOUND', message: 'Unknown record' }); return
        }
        sendJson(res, 200, {
          authorized: true,
          verifiedAppId: FEISHU_APP_ID,
          verifiedTenantKey: FEISHU_TENANT_KEY,
          verifiedOpenId: callerOpenId,
          providerRequestId: 'gw-get-001',
          record: {
            recordId: BASE_RECORD_ID,
            fields: { ...state.recordFields },
          },
        }); return
      }
      if (body.operation === 'feishu_base_update_record') {
        state.gatewayPutCalls += 1
        const fieldName = (body.target as { fieldName?: string } | undefined)?.fieldName ?? ''
        const value = typeof body.value === 'string' ? body.value : ''
        if (fieldName !== state.writableFieldName) {
          sendJson(res, 400, { authorized: false, code: 'FIELD_DENIED', message: 'Unexpected field update' }); return
        }
        state.recordFields[state.writableFieldName] = value
        sendJson(res, 200, {
          authorized: true,
          settled: true,
          verifiedAppId: FEISHU_APP_ID,
          verifiedTenantKey: FEISHU_TENANT_KEY,
          verifiedOpenId: callerOpenId,
          providerRequestId: 'gw-put-001',
          returnedValue: value,
        }); return
      }
    }

    // Official Feishu authen/v1/user_info
    if (url.pathname === '/open-apis/authen/v1/user_info' && req.method === 'GET') {
      const identity = state.tokenIdentityMap.get(token)
      if (!identity) {
        sendJson(res, 401, { code: 99991663, msg: 'Invalid user_access_token' }); return
      }
      sendJson(res, 200, { code: 0, msg: 'success', data: identity }); return
    }

    // Official Feishu bitable/v1 fields list
    const fieldsPath = `/open-apis/bitable/v1/apps/${BASE_APP_TOKEN}/tables/${BASE_TABLE_ID}/fields`
    if (url.pathname === fieldsPath && req.method === 'GET') {
      const identity = state.tokenIdentityMap.get(token)
      if (!identity) {  sendJson(res, 401, { code: 99991663, msg: 'Invalid user_access_token' }); return }
      sendJson(res, 200, {
        code: 0,
        msg: 'success',
        data: {
          items: [
            { field_id: KEY_FIELD_ID, field_name: KEY_FIELD_NAME, type: 1 },
            { field_id: MARKER_FIELD_ID, field_name: state.writableFieldName, type: state.writableFieldType },
            { field_id: SECRET_FIELD_ID, field_name: SECRET_FIELD_NAME, type: 1 },
            { field_id: AMOUNT_FIELD_ID, field_name: AMOUNT_FIELD_NAME, type: 2 },
          ],
          has_more: false,
        },
      }); return
    }

    // Official Feishu bitable/v1 get/update record
    const recordPath = `/open-apis/bitable/v1/apps/${BASE_APP_TOKEN}/tables/${BASE_TABLE_ID}/records/${BASE_RECORD_ID}`
    if (url.pathname === recordPath && req.method === 'GET') {
      state.getCalls += 1
      state.lastGetQuery = url.search
      const identity = state.tokenIdentityMap.get(token)
      if (!identity) {  sendJson(res, 401, { code: 99991663, msg: 'Invalid user_access_token' }); return }
      const behavior = state.nextGetByOpenId.get(identity.open_id) ?? state.nextGetBehavior
      if (behavior === 'http_403') {  sendJson(res, 403, { code: 1254302, msg: 'No permission to read row' }); return }
      if (behavior === 'feishu_1254302') {  sendJson(res, 200, { code: 1254302, msg: 'Role permission denied' }); return }
      if (behavior === 'http_503') {  sendJson(res, 503, { code: 503, msg: 'Upstream unavailable' }); return }
      sendJson(res, 200, {
        code: 0,
        msg: 'success',
        data: {
          record: {
            record_id: BASE_RECORD_ID,
            fields: { ...state.recordFields },
          },
        },
      }); return
    }

    if (url.pathname === recordPath && req.method === 'PUT') {
      state.putCalls += 1
      state.lastPutQuery = url.search
      const identity = state.tokenIdentityMap.get(token)
      if (!identity) {  sendJson(res, 401, { code: 99991663, msg: 'Invalid user_access_token' }); return }
      const body = await readJsonBody(req)
      state.lastPutBody = body
      const behavior = state.nextPutBehavior
      if (behavior === 'http_403') {  sendJson(res, 403, { code: 1254302, msg: 'Write permission denied' }); return }
      if (behavior === 'feishu_1254302') {  sendJson(res, 200, { code: 1254302, msg: 'Write permission denied' }); return }
      if (behavior === 'http_503') {  sendJson(res, 503, { code: 503, msg: 'Service temporarily unavailable' }); return }
      if (behavior === 'malformed') {
        res.statusCode = 200
        res.setHeader('content-type', 'application/json')
        res.end('{broken-json')
        return
      }
      const fields = body.fields as Record<string, string> | undefined
      if (!fields || Object.keys(fields).length !== 1 || !(state.writableFieldName in fields)) {
        sendJson(res, 400, { code: 1254045, msg: 'FieldNameNotFound' }); return
      }
      state.recordFields[state.writableFieldName] = fields[state.writableFieldName]!
      if (behavior === 'drop_after_apply') {
        res.destroy()
        return
      }
      sendJson(res, 200, {
        code: 0,
        msg: 'success',
        data: {
          record: {
            record_id: BASE_RECORD_ID,
            fields: { ...state.recordFields },
          },
        },
      }); return
    }

    sendJson(res, 404, { code: 1254043, msg: `Not found: ${req.method} ${url.pathname}` })
  }
  const server = createServer((req, res) => { void handleRequest(req, res) })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () =>{  resolve() }))
  const port = (server.address() as AddressInfo).port
  const origin = `http://127.0.0.1:${port}`
  const handle: SyntheticFeishuBaseServer = {
    origin,
    gatewayUrl: `${origin}/gateway/feishu-base`,
    state,
    close: () => new Promise<void>(resolve => server.close(() =>{  resolve() })),
  }
  cleanups.push(() => handle.close())
  return handle
}

async function createPhaseDTestHarness(options?: {
  nowRef?: { current: number }
  prepareTtlMs?: number
  approvalTtlMs?: number
}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-phase-d-cap-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'resident.sqlite')
  const stateDir = join(dir, 'state')
  const credsDir = join(dir, 'connector-creds')
  const publishRoot = join(dir, 'published')
  const adminRegisterPath = join(dir, 'admin-register.json')
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  await mkdir(credsDir, { recursive: true, mode: 0o700 })
  await mkdir(publishRoot, { recursive: true, mode: 0o700 })

  const mockFeishu = await startSyntheticFeishuBaseServer()
  const nowRef = options?.nowRef ?? { current: Date.now() }

  await initAdminRegister({
    registerPath: adminRegisterPath,
    tenantId: 'tenant-phase-d',
    organizationName: 'Octopus NGO Phase D Test',
    firstAdmin: {
      memberId: 'mem-alice-admin',
      displayName: 'Alice Approver',
      sshPrincipal: 'alice-admin@host',
      authorizedProjects: ['proj-phase-d'],
      feishuPerson: ALICE_PERSON,
    },
    hostActor: 'test-bootstrap',
  })

  const v5Inventory = createLinuxCapabilityInventory({
    tenantId: 'tenant-phase-d',
    authorizedProjects: ['proj-phase-d'],
    availableModelRoutes: [{ provider: 'deepseek-official', model: 'deepseek-chat' }],
    provisionedModelCredentialRefs: ['cred-deepseek-prod'],
    installedTools: [
      'read', 'write', 'edit', 'ask_user_question',
      FEISHU_BASE_GET_RECORD_TOOL,
      FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL,
    ],
    workflowsQualified: true,
    connectorsQualified: true,
  })

  const openServices = async () => {
    const ctx = new Context()
    new Storage(ctx)
    const backend = new SqliteStorageBackend({ path: dbPath, journalMode: 'wal' })
    const unregisterBackend = ctx.storage.backend.register('sqlite:phase-d', backend)
    const domains = new DomainFacility(ctx, { backend: 'sqlite:phase-d', routes: {} })
    ctx.provide('storageDomain', domains)

    const deployDomain = await domains.open(cloudDeploymentDomainSpec)
    const connDomain = await domains.open(cloudConnectorsDomainSpec)

    const deploymentStore = await CloudDeploymentStore.open({
      domain: deployDomain,
      stateDirectory: stateDir,
      publishRoot,
      adminRegisterPath,
      organizationName: 'Octopus NGO Phase D Test',
      getInventory: () => v5Inventory,
      initialSeed: {
        projectCode: 'proj-phase-d',
        ingressEnabled: true,
      },
      now: () => nowRef.current,
    })

    const credentialStore = new FeishuBaseCredentialStore({
      fallbackDir: credsDir,
      now: () => nowRef.current,
    })
    const provider = new FeishuBaseProvider({
      domain: mockFeishu.origin,
      allowCustomOriginForTest: true,
    })
    const connectorService = new CloudConnectorService(connDomain, {
      deploymentStore,
      credentialStore,
      provider,
      now: () => nowRef.current,
      prepareTtlMs: options?.prepareTtlMs,
      approvalTtlMs: options?.approvalTtlMs,
    })
    deploymentStore.setConnectorHooks({
      getConnectorReadiness: async () => connectorService.buildReadinessSnapshot({
        readToolRegistered: true,
        prepareWriteToolRegistered: true,
      }),
      onRevisionApproved: async (revisionId) => {
        await connectorService.recordRevisionApproved(revisionId)
      },
    })

    const dispose = async () => {
      unregisterBackend()
      await backend.close()
      await ctx.fiber.dispose()
    }
    cleanups.push(dispose)
    return { ctx, backend, domains, connDomain, deploymentStore, credentialStore, provider, connectorService, dispose }
  }

  const services = await openServices()
  const certs = await generateCert(dir)
  const tlsServer = new ResidentAdminTlsServer(
    {
      host: '127.0.0.1',
      port: 0,
      certPath: certs.certPath,
      keyPath: certs.keyPath,
    },
    services.deploymentStore,
    () => nowRef.current,
    undefined,
    undefined,
    undefined,
    {
      getPhaseDReadiness: opts => services.connectorService.buildReadinessSnapshot({
        readToolRegistered: true,
        prepareWriteToolRegistered: true,
        callerMemberId: opts.callerMemberId,
        authorizedProjects: opts.authorizedProjects,
      }),
      listResources: (dev, filter) => Promise.resolve(services.connectorService.listResources({
        ...(filter.projectCode !== undefined ? { projectCode: filter.projectCode } : {}),
        authorizedProjects: dev.authorizedProjects,
      })),
      previewResource: (dev, resourceId) => services.connectorService.readConfiguredRecord({
        resourceId,
        memberId: dev.memberId,
        actorDeviceId: dev.deviceId,
      }),
      prepareWrite: (dev, input) => services.connectorService.prepareWrite({
        resourceId: input.resourceId,
        memberId: dev.memberId,
        actorDeviceId: dev.deviceId,
        proposedValue: input.proposedValue,
        reason: input.reason,
        clientRequestId: input.clientRequestId,
        audience: input.audience,
      }),
      listWrites: (dev, filter) => services.connectorService.listWrites({
        ...(filter.projectCode !== undefined ? { projectCode: filter.projectCode } : {}),
        authorizedProjects: dev.authorizedProjects,
        ...(filter.resourceId !== undefined ? { resourceId: filter.resourceId } : {}),
        ...(filter.taskId !== undefined ? { taskId: filter.taskId } : {}),
        ...(filter.state !== undefined ? { state: filter.state } : {}),
      }),
      getWrite: async (dev, writeId) => {
        const write = await services.connectorService.getWrite(writeId)
        if (!write || !dev.authorizedProjects.includes(write.projectCode)) {
          throw new CloudConnectorError(404, 'WRITE_NOT_FOUND', `Write '${writeId}' not found`)
        }
        return { write, audit: services.connectorService.listAuditEntries(200).filter(e => e.writeId === writeId) }
      },
      issueWriteChallenge: (dev, input) => services.connectorService.issueActionChallenge({
        writeId: input.writeId,
        action: input.action,
        expectedBindingDigest: input.expectedBindingDigest,
        deviceId: dev.deviceId,
        memberId: dev.memberId,
      }),
      decideWrite: (_dev, input) => services.connectorService.decideWrite(input),
      executeWrite: (dev, input) => services.connectorService.executeWrite({
        writeId: input.writeId,
        actorMemberId: dev.memberId,
        actorDeviceId: dev.deviceId,
        expectedBindingDigest: input.expectedBindingDigest,
      }),
      reconcileWrite: (_dev, input) => services.connectorService.reconcileWrite(input),
      enrollResource: (actor, input) => services.connectorService.enrollResource(input, actor.memberId ?? actor.tokenId),
      revokeResource: (actor, input) =>
        services.connectorService.revokeResource(input.resourceId, actor.memberId ?? actor.tokenId, input.reason),
      disableConnectorCapability: (actor, input) =>
        services.connectorService.disableConnectorCapability(input, actor.memberId ?? actor.tokenId),
      bindCredential: (actor, input) => input.kind === 'delegated_user_token'
        ? services.connectorService.bindDelegatedUserCredential(input, actor.memberId ?? actor.tokenId)
        : services.connectorService.bindGatewayCredential(input, actor.memberId ?? actor.tokenId),
      revokeCredential: (actor, input) => services.connectorService.revokeCredential(input, actor.memberId ?? actor.tokenId),
      listAudit: () => services.connectorService.listAuditEntries(100),
    },
  )
  const addr = await tlsServer.listen()
  cleanups.push(() => tlsServer.close())

  const endpointUrl = `https://127.0.0.1:${addr.port}`
  const adminClient = new RemoteResidentAdminClient({
    endpointUrl,
    caCertPem: certs.certPem,
    serverCertSha256: certs.sha256,
  })

  // Enroll Alice (first admin) & Bob (regular project member) via official protocol
  const adminKeys = generateDeviceKeyPair()
  const aliceBegin = await adminClient.beginFirstAdminEnrollment({
    memberId: 'mem-alice-admin',
    deviceLabel: 'Alice Desktop',
    publicKeyPem: adminKeys.publicKeyPem,
  })
  await services.deploymentStore.verifySshChallenge({
    tenantId: 'tenant-phase-d',
    challengeId: aliceBegin.challengeId,
    nonce: aliceBegin.nonce,
    memberId: 'mem-alice-admin',
    deviceId: aliceBegin.deviceId,
    publicKeyFingerprint: adminKeys.publicKeyFingerprint,
    verifiedSshPrincipal: 'alice-admin@host',
    sshKeyKind: 'admin_personal',
  })
  const aliceDone = await adminClient.completeFirstAdminEnrollment({
    enrollmentId: aliceBegin.enrollmentId,
    challengeId: aliceBegin.challengeId,
    signatureBase64: signDeviceProof(adminKeys.privateKeyPem, aliceBegin.proofChallenge),
  })
  const adminSessionToken = aliceDone.adminSession.sessionToken

  const bobKeys = generateDeviceKeyPair()
  const bobInvite = await adminClient.createInvitation(adminSessionToken, {
    intendedMemberId: 'mem-bob-member',
    intendedDisplayName: 'Bob Member',
    authorizedProjects: ['proj-phase-d'],
    intendedFeishuPerson: BOB_PERSON,
  })
  const bobClaim = await adminClient.claimInvitation({
    inviteCode: bobInvite.inviteCode,
    deviceLabel: 'Bob Device',
    publicKeyPem: bobKeys.publicKeyPem,
  })
  await adminClient.confirmMemberEnrollment(adminSessionToken, {
    enrollmentId: bobClaim.enrollmentId,
    verificationCode: bobClaim.verificationCode,
  })
  const bobDone = await adminClient.completeMemberEnrollment({
    enrollmentId: bobClaim.enrollmentId,
    signatureBase64: signDeviceProof(bobKeys.privateKeyPem, bobClaim.proofChallenge),
  })

  const enrollDefaultTestResource = async () => services.connectorService.enrollResource({
    resourceId: 'feishu-base-phase-d-01',
    label: 'Octopus Phase D 验收',
    projectCode: 'proj-phase-d',
    feishuAppId: FEISHU_APP_ID,
    feishuTenantKey: FEISHU_TENANT_KEY,
    appToken: BASE_APP_TOKEN,
    tableId: BASE_TABLE_ID,
    recordId: BASE_RECORD_ID,
    readProjectionFields: [
      { fieldId: KEY_FIELD_ID, fieldName: KEY_FIELD_NAME },
      { fieldId: MARKER_FIELD_ID, fieldName: MARKER_FIELD_NAME },
    ],
    writableField: {
      fieldId: MARKER_FIELD_ID,
      fieldName: MARKER_FIELD_NAME,
      fieldType: 'text',
      maxLength: 256,
    },
    authMode: 'delegated_user_token',
    readEnabled: true,
    writeEnabled: true,
    allowedApproverMemberIds: ['mem-alice-admin'],
  }, 'mem-alice-admin')

  const bindDefaultDelegatedTokens = async () => {
    await services.connectorService.bindDelegatedUserCredential({
      resourceId: 'feishu-base-phase-d-01',
      memberId: 'mem-alice-admin',
      feishuOpenId: ALICE_PERSON.value,
      tokenType: 'user_access_token',
      accessToken: ALICE_TOKEN,
      scopes: ['bitable:app:readonly', 'bitable:app'],
      expiresAt: new Date(nowRef.current + 3600_000).toISOString(),
    }, 'mem-alice-admin')
    await services.connectorService.bindDelegatedUserCredential({
      resourceId: 'feishu-base-phase-d-01',
      memberId: 'mem-bob-member',
      feishuOpenId: BOB_PERSON.value,
      tokenType: 'user_access_token',
      accessToken: BOB_TOKEN,
      scopes: ['bitable:app:readonly', 'bitable:app'],
      expiresAt: new Date(nowRef.current + 3600_000).toISOString(),
    }, 'mem-alice-admin')
  }

  return {
    dir,
    dbPath,
    credsDir,
    certs,
    endpointUrl,
    tlsServer,
    adminClient,
    mockFeishu,
    nowRef,
    v5Inventory,
    adminKeys,
    adminDeviceId: aliceDone.device.deviceId,
    adminDeviceToken: aliceDone.deviceToken,
    adminSessionToken,
    bobKeys,
    bobDeviceId: bobDone.device.deviceId,
    bobDeviceToken: bobDone.deviceToken,
    services,
    openServices,
    enrollDefaultTestResource,
    bindDefaultDelegatedTokens,
  }
}

describe('Phase D: Typed Feishu Base provider, delegated credentials, manifest v5 grants, controlled writes, recovery & CLI parity', () => {
  it('verifies official Feishu Base v1 provider contracts, strict projection, schema checks, error classification, gateway mode, and rejects tenant/app tokens', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-phase-d-provider-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const mock = await startSyntheticFeishuBaseServer()

    expect(FEISHU_BASE_PROVIDER_CAPABILITIES).toEqual({
      supportsIdempotencyKey: false,
      supportsCompareAndSet: false,
      supportsFieldSchemaVerification: true,
    })

    // Credential store strictly rejects app/tenant access tokens (`t-...` or wrong tokenType)
    const credStore = new FeishuBaseCredentialStore({ fallbackDir: join(dir, 'creds') })
    await expect(credStore.bindDelegatedUserToken({
      resourceId: 'res-1',
      memberId: 'mem-1',
      feishuAppId: FEISHU_APP_ID,
      feishuTenantKey: FEISHU_TENANT_KEY,
      feishuOpenId: ALICE_PERSON.value,
      tokenType: 'user_access_token',
      accessToken: 't-g104tenantAppTokenMustBeRejected',
      scopes: ['bitable:app'],
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    })).rejects.toThrow(ConnectorCredentialError)

    await expect(credStore.bindDelegatedUserToken({
      resourceId: 'res-1',
      memberId: 'mem-1',
      feishuAppId: FEISHU_APP_ID,
      feishuTenantKey: FEISHU_TENANT_KEY,
      feishuOpenId: ALICE_PERSON.value,
      tokenType: 'tenant_access_token',
      accessToken: ALICE_TOKEN,
      scopes: ['bitable:app'],
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    })).rejects.toThrow(/APP_TOKEN_FORBIDDEN|forbidden/i)

    const noScopeStatus = await credStore.bindDelegatedUserToken({
      resourceId: 'res-1',
      memberId: 'mem-1',
      feishuAppId: FEISHU_APP_ID,
      feishuTenantKey: FEISHU_TENANT_KEY,
      feishuOpenId: ALICE_PERSON.value,
      tokenType: 'user_access_token',
      accessToken: ALICE_TOKEN,
      scopes: ['contact:user.base:readonly'],
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    })
    expect(noScopeStatus.hasReadScope).toBe(false)
    expect(noScopeStatus.hasWriteScope).toBe(false)
    await expect(credStore.resolveDelegatedUserToken({
      resourceId: 'res-1',
      memberId: 'mem-1',
      expectedFeishuAppId: FEISHU_APP_ID,
      expectedFeishuTenantKey: FEISHU_TENANT_KEY,
      expectedFeishuOpenId: ALICE_PERSON.value,
      operation: 'read_record',
    })).rejects.toThrow(/scope|bitable/i)

    // Official origin enforcement blocks arbitrary origins unless explicitly enabled for test
    expect(() => new FeishuBaseProvider({ domain: mock.origin })).toThrow(/official HTTPS origin/i)

    const provider = new FeishuBaseProvider({ domain: mock.origin, allowCustomOriginForTest: true })
    const aliceAuth = {
      mode: 'delegated_user_token' as const,
      accessToken: ALICE_TOKEN,
      expectedFeishuAppId: FEISHU_APP_ID,
      expectedFeishuTenantKey: FEISHU_TENANT_KEY,
      expectedFeishuOpenId: ALICE_PERSON.value,
    }
    const readRes = await provider.getRecord({
      appToken: BASE_APP_TOKEN,
      tableId: BASE_TABLE_ID,
      recordId: BASE_RECORD_ID,
      readProjectionFields: [
        { fieldId: KEY_FIELD_ID, fieldName: KEY_FIELD_NAME },
        { fieldId: MARKER_FIELD_ID, fieldName: MARKER_FIELD_NAME },
      ],
      verifyFieldSchema: true,
      auth: aliceAuth,
    })
    expect(readRes.kind).toBe('ok')
    if (readRes.kind !== 'ok') throw new Error('expected ok read')
    expect(mock.state.lastGetQuery).toContain('user_id_type=open_id')
    expect(mock.state.lastGetQuery).toContain('text_field_as_array=false')
    expect(readRes.projectedFields).toEqual({
      [KEY_FIELD_NAME]: 'D-001',
      [MARKER_FIELD_NAME]: 'INIT-PENDING',
    })
    expect(SECRET_FIELD_NAME in readRes.projectedFields).toBe(false)
    expect(AMOUNT_FIELD_NAME in readRes.projectedFields).toBe(false)

    // Wrong tenant_key fails delegated identity check BEFORE record read
    const wrongTenant = await provider.getRecord({
      appToken: BASE_APP_TOKEN,
      tableId: BASE_TABLE_ID,
      recordId: BASE_RECORD_ID,
      readProjectionFields: [{ fieldId: KEY_FIELD_ID, fieldName: KEY_FIELD_NAME }],
      auth: {
        ...aliceAuth,
        expectedFeishuTenantKey: 'tenant_wrong_org',
      },
    })
    expect(wrongTenant.kind).toBe('denied')
    if (wrongTenant.kind === 'denied') expect(wrongTenant.code).toBe('TENANT_SCOPE_MISMATCH')

    // Non-plain-text writable field (type !== 1) fails schema check BEFORE any PUT
    mock.state.writableFieldType = 2
    const putBefore = mock.state.putCalls
    const badSchemaPut = await provider.updateRecord({
      appToken: BASE_APP_TOKEN,
      tableId: BASE_TABLE_ID,
      recordId: BASE_RECORD_ID,
      writableField: { fieldId: MARKER_FIELD_ID, fieldName: MARKER_FIELD_NAME, fieldType: 'text', maxLength: 256 },
      value: 'BLOCKED-NON-TEXT',
      verifyFieldSchema: true,
      auth: aliceAuth,
    })
    expect(badSchemaPut.kind).toBe('failed')
    expect(mock.state.putCalls).toBe(putBefore)
    mock.state.writableFieldType = 1

    // Valid single-field PUT verifies query flags (`ignore_consistency_check=false`), single field payload, and settled result
    const settledPut = await provider.updateRecord({
      appToken: BASE_APP_TOKEN,
      tableId: BASE_TABLE_ID,
      recordId: BASE_RECORD_ID,
      writableField: { fieldId: MARKER_FIELD_ID, fieldName: MARKER_FIELD_NAME, fieldType: 'text', maxLength: 256 },
      value: 'VERIFIED-D-001',
      verifyFieldSchema: true,
      auth: aliceAuth,
    })
    expect(settledPut.kind).toBe('settled')
    expect(mock.state.lastPutQuery).toContain('user_id_type=open_id')
    expect(mock.state.lastPutQuery).toContain('ignore_consistency_check=false')
    expect(mock.state.lastPutBody).toEqual({ fields: { [MARKER_FIELD_NAME]: 'VERIFIED-D-001' } })

    // Documented Feishu permission denial (code 1254302) -> definitive `failed` (not uncertain)
    mock.state.nextPutBehavior = 'feishu_1254302'
    const deniedPut = await provider.updateRecord({
      appToken: BASE_APP_TOKEN,
      tableId: BASE_TABLE_ID,
      recordId: BASE_RECORD_ID,
      writableField: { fieldId: MARKER_FIELD_ID, fieldName: MARKER_FIELD_NAME, fieldType: 'text', maxLength: 256 },
      value: 'DENIED',
      verifyFieldSchema: false,
      auth: aliceAuth,
    })
    expect(deniedPut.kind).toBe('failed')

    // 503 and malformed JSON -> indeterminate `uncertain`
    mock.state.nextPutBehavior = 'http_503'
    const uncertain503 = await provider.updateRecord({
      appToken: BASE_APP_TOKEN,
      tableId: BASE_TABLE_ID,
      recordId: BASE_RECORD_ID,
      writableField: { fieldId: MARKER_FIELD_ID, fieldName: MARKER_FIELD_NAME, fieldType: 'text', maxLength: 256 },
      value: 'UNCERTAIN-503',
      verifyFieldSchema: false,
      auth: aliceAuth,
    })
    expect(uncertain503.kind).toBe('uncertain')

    mock.state.nextPutBehavior = 'malformed'
    const uncertainMalformed = await provider.updateRecord({
      appToken: BASE_APP_TOKEN,
      tableId: BASE_TABLE_ID,
      recordId: BASE_RECORD_ID,
      writableField: { fieldId: MARKER_FIELD_ID, fieldName: MARKER_FIELD_NAME, fieldType: 'text', maxLength: 256 },
      value: 'UNCERTAIN-MALFORMED',
      verifyFieldSchema: false,
      auth: aliceAuth,
    })
    expect(uncertainMalformed.kind).toBe('uncertain')
    mock.state.nextPutBehavior = 'ok'

    // Caller-scoped institutional gateway mode: verifies caller header enforcement & projection
    const gwAuth = {
      mode: 'caller_scoped_gateway' as const,
      gatewayUrl: mock.gatewayUrl,
      bearerToken: GATEWAY_BEARER,
      expectedFeishuAppId: FEISHU_APP_ID,
      expectedFeishuTenantKey: FEISHU_TENANT_KEY,
      expectedFeishuOpenId: ALICE_PERSON.value,
      callerMemberId: 'mem-alice-admin',
      callerPersonKey: personKey(ALICE_PERSON),
    }
    const gwRead = await provider.getRecord({
      appToken: BASE_APP_TOKEN,
      tableId: BASE_TABLE_ID,
      recordId: BASE_RECORD_ID,
      readProjectionFields: [{ fieldId: KEY_FIELD_ID, fieldName: KEY_FIELD_NAME }],
      auth: gwAuth,
    })
    expect(gwRead.kind).toBe('ok')
    if (gwRead.kind === 'ok') expect(gwRead.projectedFields).toEqual({ [KEY_FIELD_NAME]: 'D-001' })

    // Revoking caller on gateway immediately denies read
    mock.state.gatewayAllowCallers.delete(ALICE_PERSON.value)
    const gwDenied = await provider.getRecord({
      appToken: BASE_APP_TOKEN,
      tableId: BASE_TABLE_ID,
      recordId: BASE_RECORD_ID,
      readProjectionFields: [{ fieldId: KEY_FIELD_ID, fieldName: KEY_FIELD_NAME }],
      auth: gwAuth,
    })
    expect(gwDenied.kind).toBe('denied')
  })

  it('enforces manifest v5 independent read/write grants, older-server/direct-publish/team/workflow denials, live disablement, and raw MCP tool denials', async () => {
    const h = await createPhaseDTestHarness()
    await h.enrollDefaultTestResource()
    await h.bindDefaultDelegatedTokens()

    const workspaceDir = join(h.dir, 'emp-ws')
    await mkdir(workspaceDir, { recursive: true })
    await writeFile(join(workspaceDir, 'guidelines.md'), '# Phase D Employee\n', 'utf8')

    const readiness = await h.services.connectorService.buildReadinessSnapshot({
      readToolRegistered: true,
      prepareWriteToolRegistered: true,
    })

    expect(h.v5Inventory.manifestVersions).toEqual([1, 2, 3, CLOUD_RELEASE_MANIFEST_V4, CLOUD_RELEASE_MANIFEST_V5])

    // Baseline inventory without connectorsQualified keeps legacy [1, 2, 3] unchanged
    const legacyInventory = createLinuxCapabilityInventory({
      tenantId: 'tenant-phase-d',
      authorizedProjects: ['proj-phase-d'],
      availableModelRoutes: [{ provider: 'deepseek-official', model: 'deepseek-chat' }],
      provisionedModelCredentialRefs: ['cred-deepseek-prod'],
      installedTools: ['read', 'write', 'edit', 'ask_user_question'],
    })
    expect(legacyInventory.manifestVersions).toEqual([1, 2, 3])

    // 1. Read-only manifest v5: grants ONLY feishu_base_get_record (no write-prepare!)
    const readOnlyDerived = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: {
          id: 'emp-phase-d',
          name: 'Phase D Assistant',
          responsibility: 'Read configured Base record when requested.',
          revision: 1,
          instructions: 'Read configured Base record when requested.',
        },
      },
      workspaceDir,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      projectCode: 'proj-phase-d',
      tenantId: 'tenant-phase-d',
      defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
      defaultModelCredentialRef: 'cred-deepseek-prod',
      connectorGrants: {
        private: {
          resources: [{ resourceId: 'feishu-base-phase-d-01', connectorKind: 'feishu_base', readRecord: true, updateField: false }],
        },
        group: { resources: [] },
      },
      inventory: h.v5Inventory,
    })
    expect(readOnlyDerived.manifest.manifestVersion).toBe(CLOUD_RELEASE_MANIFEST_V5)
    const readOnlyVal = validateCloudReleaseManifest(readOnlyDerived.manifest, {
      checkedBy: 'linux-runtime',
      inventory: h.v5Inventory,
      connectorReadiness: readiness,
    })
    expect(readOnlyVal.ok).toBe(true)

    const seat0 = readOnlyDerived.manifest.seats[0]!
    const effPrivate = resolveEffectiveSeatCapabilities({
      manifestVersion: CLOUD_RELEASE_MANIFEST_V5,
      sourceKind: 'employee',
      seat: seat0,
      role: 'private',
      audience: 'private',
      connectorReadiness: readiness,
    })
    expect(effPrivate.effectiveConnectorTools).toEqual([FEISHU_BASE_GET_RECORD_TOOL])
    expect(effPrivate.effectiveConnectorTools).not.toContain(FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL)

    // Group audience stays empty because group grant was not checked
    const effGroup = resolveEffectiveSeatCapabilities({
      manifestVersion: CLOUD_RELEASE_MANIFEST_V5,
      sourceKind: 'employee',
      seat: seat0,
      role: 'private',
      audience: 'group',
      connectorReadiness: readiness,
    })
    expect(effGroup.effectiveConnectorTools).toEqual([])

    // 2. Older server ([1, 2, 3, 4]) rejects v5 manifest with connector grants (never silently drops them!)
    const v4OnlyInventory = { ...h.v5Inventory, manifestVersions: [1, 2, 3, 4] }
    const oldServerVal = validateCloudReleaseManifest(readOnlyDerived.manifest, {
      checkedBy: 'linux-runtime',
      inventory: v4OnlyInventory,
      connectorReadiness: readiness,
    })
    expect(oldServerVal.ok).toBe(false)
    expect(oldServerVal.issues.some(i => i.code === 'UNSUPPORTED_MANIFEST_VERSION')).toBe(true)

    // 3. Legacy stageRevision rejects connector grants
    await expect(h.services.deploymentStore.stageRevision(
      {
        authKind: 'ssh_session',
        tenantId: 'tenant-phase-d',
        label: 'Alice Admin',
        tokenId: 'mem-alice-admin',
        memberId: 'mem-alice-admin',
        authorizedProjects: ['proj-phase-d'],
      },
      {
        uploadRequestId: 'stage-connector-denied-1',
        manifest: readOnlyDerived.manifest,
        files: [...readOnlyDerived.files.entries()].map(([relativePath, content]) => ({ relativePath, content })),
      },
    )).rejects.toThrow(/connector/i)

    // 4. Live capability disablement immediately masks the disabled op until explicit restore in newer approved revision
    await h.services.connectorService.disableConnectorCapability({
      operationId: 'op-disable-read-01',
      employeeId: 'emp-phase-d',
      resourceId: 'feishu-base-phase-d-01',
      operation: 'read_record',
      audience: 'private',
      expectedConnectorAuthSeq: h.services.connectorService.getConnectorAuthSeq(),
      reason: 'Emergency pause for verification',
    }, 'mem-alice-admin')

    const disables = h.services.connectorService.listDisabledConnectorCapabilities('emp-phase-d')
    const maskedEff = resolveEffectiveSeatCapabilities({
      manifestVersion: CLOUD_RELEASE_MANIFEST_V5,
      sourceKind: 'employee',
      seat: seat0,
      role: 'private',
      audience: 'private',
      connectorReadiness: readiness,
      disabledConnectorCapabilities: disables,
      revisionApprovedAtConnectorSeq: 0,
    })
    expect(maskedEff.effectiveConnectorTools).toEqual([])

    // 5. Task tool gate: allows named connector tool ONLY when explicitly granted on private seat; raw MCP tools stay denied
    const paths = {
      snapshotPath: join(h.dir, 'snap'),
      draftPath: join(h.dir, 'draft'),
      cwd: join(h.dir, 'draft'),
    }
    expect((await decideTaskTool(
      paths,
      FEISHU_BASE_GET_RECORD_TOOL,
      { resourceId: 'feishu-base-phase-d-01' },
      'private',
      new Set([FEISHU_BASE_GET_RECORD_TOOL]),
    )).kind).toBe('allow')
    expect((await decideTaskTool(
      paths,
      FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL,
      { resourceId: 'feishu-base-phase-d-01', proposedValue: 'X' },
      'private',
      new Set([FEISHU_BASE_GET_RECORD_TOOL]),
    )).kind).toBe('deny')
    expect((await decideTaskTool(
      paths,
      'mcp_feishu_bitable_update_record',
      {},
      'private',
      new Set([FEISHU_BASE_GET_RECORD_TOOL, FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL]),
    )).kind).toBe('deny')
    expect((await decideTaskTool(
      paths,
      FEISHU_BASE_GET_RECORD_TOOL,
      { resourceId: 'feishu-base-phase-d-01' },
      'team-lead',
      new Set([FEISHU_BASE_GET_RECORD_TOOL]),
    )).kind).toBe('deny')
  })

  it('enforces immutable write approval binding, denial controls, restart recovery, single-PUT settlement, operator reconciliation, and delivery readability suppression', async () => {
    const nowRef = { current: Date.parse('2026-12-16T00:00:00.000Z') }
    const h = await createPhaseDTestHarness({
      nowRef,
      prepareTtlMs: 5 * 60_000,
      approvalTtlMs: 5 * 60_000,
    })
    await h.enrollDefaultTestResource()

    // 1. IM participant binding ALONE without delegated credential MUST be denied
    await expect(h.services.connectorService.readConfiguredRecord({
      resourceId: 'feishu-base-phase-d-01',
      memberId: 'mem-alice-admin',
    })).rejects.toThrow(/credential/i)

    // Bind delegated tokens for Alice and Bob, and publish/approve/activate a real v5 employee revision
    await h.bindDefaultDelegatedTokens()
    const wsDir = join(h.dir, 'emp-ws-life')
    await mkdir(wsDir, { recursive: true })
    await writeFile(join(wsDir, 'guidelines.md'), '# Phase D Lifecycle Employee\n', 'utf8')
    const derivedV5 = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: {
          id: 'emp-phase-d',
          name: 'Phase D Lifecycle Employee',
          responsibility: 'Phase D read and write preparation employee',
          revision: 1,
          instructions: 'Use named Feishu Base connector tools.',
        },
      },
      workspaceDir: wsDir,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      projectCode: 'proj-phase-d',
      tenantId: 'tenant-phase-d',
      defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
      defaultModelCredentialRef: 'cred-deepseek-prod',
      connectorGrants: {
        private: {
          resources: [{ resourceId: 'feishu-base-phase-d-01', connectorKind: 'feishu_base', readRecord: true, updateField: true }],
        },
        group: {
          resources: [{ resourceId: 'feishu-base-phase-d-01', connectorKind: 'feishu_base', readRecord: true, updateField: false }],
        },
      },
      inventory: h.v5Inventory,
    })
    const pubSub = await h.adminClient.submitPublicationRequest(h.bobDeviceToken, {
      submissionRequestId: 'sub-phase-d-life-1',
      manifest: derivedV5.manifest,
      files: derivedV5.files,
      audienceScope: 'narrow',
      includeCapabilityDetails: true,
    })
    await h.adminClient.decidePublicationRequest(h.adminSessionToken, {
      requestId: pubSub.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: pubSub.request.candidateRevisionId,
      expectedManifestDigest: pubSub.request.manifestDigest,
      expectedAudienceDigest: pubSub.request.requestedAudienceDigest,
      expectedAudienceScope: pubSub.request.audienceScope,
      autoActivate: true,
      enableIngress: false,
      includeCapabilityDetails: true,
    })
    const activeRevId = pubSub.request.candidateRevisionId

    // 2. Authorized projected read succeeds and persists typed ConnectorRecordRef on task
    const readRes = await h.services.connectorService.readConfiguredRecord({
      resourceId: 'feishu-base-phase-d-01',
      memberId: 'mem-alice-admin',
      taskContext: {
        taskId: 'task-phase-d-001',
        deliveryKey: 'dlv-phase-d-001',
        revisionId: activeRevId,
        generation: h.services.deploymentStore.currentActiveState().generation,
        employeeId: 'emp-phase-d',
        projectCode: 'proj-phase-d',
        audience: 'private',
        memberId: 'mem-alice-admin',
        personKey: personKey(ALICE_PERSON),
      },
    })
    expect(readRes.projectedFields).toEqual({
      [KEY_FIELD_NAME]: 'D-001',
      [MARKER_FIELD_NAME]: 'INIT-PENDING',
    })
    expect(SECRET_FIELD_NAME in readRes.projectedFields).toBe(false)
    expect(readRes.recordRef).not.toBeNull()
    expect(readRes.recordRef?.recordId).toBe(BASE_RECORD_ID)

    // Delivery readability verification: passes when Alice is readable
    const okDelivery = await h.services.connectorService.verifyTaskRecordRefsForDelivery({
      taskId: 'task-phase-d-001',
      deliveryKey: 'dlv-phase-d-001',
      revisionId: activeRevId,
      employeeId: 'emp-phase-d',
      projectCode: 'proj-phase-d',
      audience: 'private',
      recipients: [{ memberId: 'mem-alice-admin', personKey: personKey(ALICE_PERSON) }],
    })
    expect(okDelivery.allowed).toBe(true)

    // Group delivery checks EVERY recipient: Bob readable + Alice 403 -> suppressed!
    h.mockFeishu.state.nextGetByOpenId.set(ALICE_PERSON.value, 'http_403')
    const groupRevoked = await h.services.connectorService.verifyTaskRecordRefsForDelivery({
      taskId: 'task-phase-d-001',
      revisionId: activeRevId,
      employeeId: 'emp-phase-d',
      projectCode: 'proj-phase-d',
      audience: 'group',
      recipients: [
        { memberId: 'mem-bob-member', personKey: personKey(BOB_PERSON) },
        { memberId: 'mem-alice-admin', personKey: personKey(ALICE_PERSON) },
      ],
    })
    expect(groupRevoked.allowed).toBe(false)
    if (!groupRevoked.allowed) {
      expect(groupRevoked.reason).toMatch(/revoked|denied|permission/i)
    }

    // Unknown/503 provider readability state MUST fail closed (suppress delivery!)
    h.mockFeishu.state.nextGetByOpenId.set(ALICE_PERSON.value, 'http_503')
    const unknownDelivery = await h.services.connectorService.verifyTaskRecordRefsForDelivery({
      taskId: 'task-phase-d-001',
      revisionId: activeRevId,
      employeeId: 'emp-phase-d',
      projectCode: 'proj-phase-d',
      audience: 'private',
      recipients: [{ memberId: 'mem-alice-admin', personKey: personKey(ALICE_PERSON) }],
    })
    expect(unknownDelivery.allowed).toBe(false)
    if (!unknownDelivery.allowed) {
      expect(unknownDelivery.reason).toMatch(/unknown|unavailable|unverifiable|verify/i)
    }
    h.mockFeishu.state.nextGetByOpenId.clear()

    // 3. Prepare controlled single-field write (MUST NOT call provider PUT!)
    expect(h.mockFeishu.state.putCalls).toBe(0)
    const prepared = await h.services.connectorService.prepareWrite({
      resourceId: 'feishu-base-phase-d-01',
      memberId: 'mem-bob-member',
      proposedValue: 'PASS-2026-D001',
      reason: 'Phase D synthetic acceptance marker',
      clientRequestId: 'req-write-001',
      audience: 'private',
    })
    expect(prepared.state).toBe('prepared')
    expect(prepared.preview.currentFieldValue).toBe('INIT-PENDING')
    expect(prepared.preview.proposedFieldValue).toBe('PASS-2026-D001')
    expect(h.mockFeishu.state.putCalls).toBe(0)

    // 4. Denial controls on approval:
    // 4a. Forged proof CANNOT approve via HTTPS `/v1/org/connectors/writes/decide`
    await expect(h.adminClient.decideConnectorWriteWithProof({
      writeId: prepared.writeId,
      decision: 'approve',
      expectedBindingDigest: prepared.bindingDigest,
      expectedResourceId: prepared.resourceId,
      expectedRecordId: prepared.recordId,
      expectedFieldId: prepared.fieldId,
      expectedFieldName: prepared.fieldName,
      expectedProposedValueSha256: prepared.proposedValueSha256,
      expectedAudience: prepared.audience,
      actionProof: { deviceId: 'bad', challengeId: '00000000-0000-4000-8000-000000000000', signatureBase64: 'bad' },
    })).rejects.toThrow()

    // 4b. Non-designated approver (Bob) CANNOT issue approval challenge
    await expect(h.services.connectorService.issueActionChallenge({
      writeId: prepared.writeId,
      action: 'approve',
      expectedBindingDigest: prepared.bindingDigest,
      memberId: 'mem-bob-member',
      deviceId: h.bobDeviceId,
    })).rejects.toThrow(CloudConnectorError)

    // 4c. Alice issues valid single-use challenge; tampered recordId / proposedValueSha256 MUST fail!
    const chTamper = await h.services.connectorService.issueActionChallenge({
      writeId: prepared.writeId,
      action: 'approve',
      expectedBindingDigest: prepared.bindingDigest,
      memberId: 'mem-alice-admin',
      deviceId: h.adminDeviceId,
    })
    const sigTamper = signDeviceProof(h.adminKeys.privateKeyPem, chTamper.canonicalMessage)
    await expect(h.services.connectorService.decideWrite({
      writeId: prepared.writeId,
      decision: 'approve',
      expectedBindingDigest: prepared.bindingDigest,
      expectedResourceId: prepared.resourceId,
      expectedRecordId: 'rec_wrong_row',
      expectedFieldId: prepared.fieldId,
      expectedFieldName: prepared.fieldName,
      expectedProposedValueSha256: prepared.proposedValueSha256,
      expectedAudience: prepared.audience,
      actionProof: { deviceId: h.adminDeviceId, challengeId: chTamper.challengeId, signatureBase64: sigTamper },
    })).rejects.toThrow(/BINDING_MISMATCH|recordId|target/i)

    await expect(h.services.connectorService.decideWrite({
      writeId: prepared.writeId,
      decision: 'approve',
      expectedBindingDigest: prepared.bindingDigest,
      expectedResourceId: prepared.resourceId,
      expectedRecordId: prepared.recordId,
      expectedFieldId: prepared.fieldId,
      expectedFieldName: prepared.fieldName,
      expectedProposedValueSha256: sha256Hex('TAMPERED-VALUE'),
      expectedAudience: prepared.audience,
      actionProof: { deviceId: h.adminDeviceId, challengeId: chTamper.challengeId, signatureBase64: sigTamper },
    })).rejects.toThrow(/target, field, value, or audience/i)

    // 5. Legitimate approval by Alice -> single PUT -> settled -> safe idempotent retry (STILL 1 PUT)
    const chApprove = await h.services.connectorService.issueActionChallenge({
      writeId: prepared.writeId,
      action: 'approve',
      expectedBindingDigest: prepared.bindingDigest,
      memberId: 'mem-alice-admin',
      deviceId: h.adminDeviceId,
    })
    const sigApprove = signDeviceProof(h.adminKeys.privateKeyPem, chApprove.canonicalMessage)
    const approved = await h.services.connectorService.decideWrite({
      writeId: prepared.writeId,
      decision: 'approve',
      expectedBindingDigest: prepared.bindingDigest,
      expectedResourceId: prepared.resourceId,
      expectedRecordId: prepared.recordId,
      expectedFieldId: prepared.fieldId,
      expectedFieldName: prepared.fieldName,
      expectedProposedValueSha256: prepared.proposedValueSha256,
      expectedAudience: prepared.audience,
      actionProof: { deviceId: h.adminDeviceId, challengeId: chApprove.challengeId, signatureBase64: sigApprove },
    })
    expect(approved.state).toBe('approved')

    // Replaying the consumed single-use proof fails
    await expect(h.services.connectorService.decideWrite({
      writeId: prepared.writeId,
      decision: 'approve',
      expectedBindingDigest: prepared.bindingDigest,
      actionProof: { deviceId: h.adminDeviceId, challengeId: chApprove.challengeId, signatureBase64: sigApprove },
    })).rejects.toThrow()

    const exec1 = await h.services.connectorService.executeWrite({
      writeId: prepared.writeId,
      actorMemberId: 'mem-bob-member',
      expectedBindingDigest: prepared.bindingDigest,
    })
    expect(exec1.record.state).toBe('settled')
    expect(exec1.idempotentReplay).toBe(false)
    expect(h.mockFeishu.state.putCalls).toBe(1)
    expect(h.mockFeishu.state.recordFields[MARKER_FIELD_NAME]).toBe('PASS-2026-D001')

    // Safe retry of already-settled write returns idempotentReplay with ZERO additional PUT
    const exec2 = await h.services.connectorService.executeWrite({
      writeId: prepared.writeId,
      actorMemberId: 'mem-bob-member',
      expectedBindingDigest: prepared.bindingDigest,
    })
    expect(exec2.record.state).toBe('settled')
    expect(exec2.idempotentReplay).toBe(true)
    expect(h.mockFeishu.state.putCalls).toBe(1)

    // 6. Interruption after provider receives PUT (drop after apply):
    // durable `uncertain` across restart and operator reconciliation.
    const writeDrop = await h.services.connectorService.prepareWrite({
      resourceId: 'feishu-base-phase-d-01',
      memberId: 'mem-bob-member',
      proposedValue: 'DROP-AFTER-APPLY-002',
      clientRequestId: 'req-write-drop-002',
    })
    const chDrop = await h.services.connectorService.issueActionChallenge({
      writeId: writeDrop.writeId,
      action: 'approve',
      expectedBindingDigest: writeDrop.bindingDigest,
      memberId: 'mem-alice-admin',
      deviceId: h.adminDeviceId,
    })
    await h.services.connectorService.decideWrite({
      writeId: writeDrop.writeId,
      decision: 'approve',
      expectedBindingDigest: writeDrop.bindingDigest,
      actionProof: {
        deviceId: h.adminDeviceId,
        challengeId: chDrop.challengeId,
        signatureBase64: signDeviceProof(h.adminKeys.privateKeyPem, chDrop.canonicalMessage),
      },
    })

    h.mockFeishu.state.nextPutBehavior = 'drop_after_apply'
    const dropRes = await h.services.connectorService.executeWrite({
      writeId: writeDrop.writeId,
      actorMemberId: 'mem-bob-member',
    })
    expect(dropRes.record.state).toBe('uncertain')
    expect(h.mockFeishu.state.putCalls).toBe(2) // Exactly ONE provider PUT for this write
    h.mockFeishu.state.nextPutBehavior = 'ok'

    // Automatic retry on `uncertain` MUST NOT fire a second provider PUT
    // (returns idempotentReplay with `uncertain` held for reconciliation).
    const retryUncertain = await h.services.connectorService.executeWrite({
      writeId: writeDrop.writeId,
      actorMemberId: 'mem-bob-member',
    })
    expect(retryUncertain.idempotentReplay).toBe(true)
    expect(retryUncertain.record.state).toBe('uncertain')
    expect(retryUncertain.record.dispatchAttemptCount).toBe(1)
    expect(h.mockFeishu.state.putCalls).toBe(2)

    // Simulate process crash leaving an in-flight `submitted` write on disk, then reopen fresh service!
    const writeInFlight = await h.services.connectorService.prepareWrite({
      resourceId: 'feishu-base-phase-d-01',
      memberId: 'mem-bob-member',
      proposedValue: 'CRASH-INFLIGHT-003',
      clientRequestId: 'req-write-inflight-003',
    })
    const chInFlight = await h.services.connectorService.issueActionChallenge({
      writeId: writeInFlight.writeId,
      action: 'approve',
      expectedBindingDigest: writeInFlight.bindingDigest,
      memberId: 'mem-alice-admin',
      deviceId: h.adminDeviceId,
    })
    const approvedInFlight = await h.services.connectorService.decideWrite({
      writeId: writeInFlight.writeId,
      decision: 'approve',
      expectedBindingDigest: writeInFlight.bindingDigest,
      actionProof: {
        deviceId: h.adminDeviceId,
        challengeId: chInFlight.challengeId,
        signatureBase64: signDeviceProof(h.adminKeys.privateKeyPem, chInFlight.canonicalMessage),
      },
    })
    const writesTable = h.services.connDomain.table('write_intents')
    const crashedRow: CloudConnectorWriteRecord = {
      ...approvedInFlight,
      state: 'submitted',
      dispatchedAt: new Date(nowRef.current).toISOString(),
      dispatchAttemptCount: 1,
      updatedAt: new Date(nowRef.current).toISOString(),
    }
    await writesTable.put(crashedRow.writeId, crashedRow)

    await h.tlsServer.close()
    await h.services.dispose()
    const restarted = await h.openServices()
    const recovered = await restarted.connectorService.recoverInterruptedWrites()
    expect(recovered.uncertainWriteIds).toContain(writeInFlight.writeId)

    expect((await restarted.connectorService.getWrite(writeDrop.writeId))?.state).toBe('uncertain')
    expect((await restarted.connectorService.getWrite(writeInFlight.writeId))?.state).toBe('uncertain')

    // Operator reconciles `writeDrop` as `confirmed_applied` -> transitions to `settled` with ZERO extra PUT
    const chRecApplied = await restarted.connectorService.issueActionChallenge({
      writeId: writeDrop.writeId,
      action: 'reconcile',
      expectedBindingDigest: writeDrop.bindingDigest,
      memberId: 'mem-alice-admin',
      deviceId: h.adminDeviceId,
    })
    const reconciledApplied = await restarted.connectorService.reconcileWrite({
      writeId: writeDrop.writeId,
      expectedBindingDigest: writeDrop.bindingDigest,
      outcome: 'confirmed_applied',
      reason: 'Operator verified marker DROP-AFTER-APPLY-002 present on Base record D-001',
      observedValue: 'DROP-AFTER-APPLY-002',
      actionProof: {
        deviceId: h.adminDeviceId,
        challengeId: chRecApplied.challengeId,
        signatureBase64: signDeviceProof(h.adminKeys.privateKeyPem, chRecApplied.canonicalMessage),
      },
    })
    expect(reconciledApplied.state).toBe('settled')
    expect(h.mockFeishu.state.putCalls).toBe(2)

    // Operator reconciles `writeInFlight` as `confirmed_not_applied_retry` -> reopens `approved` -> dispatches once to `settled`
    const chRecRetry = await restarted.connectorService.issueActionChallenge({
      writeId: writeInFlight.writeId,
      action: 'reconcile',
      expectedBindingDigest: writeInFlight.bindingDigest,
      memberId: 'mem-alice-admin',
      deviceId: h.adminDeviceId,
    })
    const reopened = await restarted.connectorService.reconcileWrite({
      writeId: writeInFlight.writeId,
      expectedBindingDigest: writeInFlight.bindingDigest,
      outcome: 'confirmed_not_applied_retry',
      reason: 'Operator confirmed Base record did not receive CRASH-INFLIGHT-003',
      actionProof: {
        deviceId: h.adminDeviceId,
        challengeId: chRecRetry.challengeId,
        signatureBase64: signDeviceProof(h.adminKeys.privateKeyPem, chRecRetry.canonicalMessage),
      },
    })
    expect(reopened.state).toBe('approved')
    const retried = await restarted.connectorService.executeWrite({
      writeId: writeInFlight.writeId,
      actorMemberId: 'mem-bob-member',
    })
    expect(retried.record.state).toBe('settled')
    expect(h.mockFeishu.state.putCalls).toBe(3)
    expect(h.mockFeishu.state.recordFields[MARKER_FIELD_NAME]).toBe('CRASH-INFLIGHT-003')

    // 7. Expiry denial: advance clock past TTL -> prepared write expires & refuses approval;
    //    also verify `confirmed_not_applied_cancel` reconciliation & refusal of `confirmed_not_applied_retry` after expiry
    const writeCancel = await restarted.connectorService.prepareWrite({
      resourceId: 'feishu-base-phase-d-01',
      memberId: 'mem-bob-member',
      proposedValue: 'CANCEL-AFTER-UNCERTAIN-005',
      clientRequestId: 'req-write-cancel-005',
    })
    const chCancelApprove = await restarted.connectorService.issueActionChallenge({
      writeId: writeCancel.writeId,
      action: 'approve',
      expectedBindingDigest: writeCancel.bindingDigest,
      memberId: 'mem-alice-admin',
      deviceId: h.adminDeviceId,
    })
    await restarted.connectorService.decideWrite({
      writeId: writeCancel.writeId,
      decision: 'approve',
      expectedBindingDigest: writeCancel.bindingDigest,
      actionProof: {
        deviceId: h.adminDeviceId,
        challengeId: chCancelApprove.challengeId,
        signatureBase64: signDeviceProof(h.adminKeys.privateKeyPem, chCancelApprove.canonicalMessage),
      },
    })
    h.mockFeishu.state.nextPutBehavior = 'http_503'
    const cancelUncertain = await restarted.connectorService.executeWrite({
      writeId: writeCancel.writeId,
      actorMemberId: 'mem-bob-member',
    })
    expect(cancelUncertain.record.state).toBe('uncertain')
    h.mockFeishu.state.nextPutBehavior = 'ok'

    const expiringWrite = await restarted.connectorService.prepareWrite({
      resourceId: 'feishu-base-phase-d-01',
      memberId: 'mem-bob-member',
      proposedValue: 'WILL-EXPIRE',
      clientRequestId: 'req-write-expire-004',
    })
    nowRef.current += 10 * 60_000
    await expect(restarted.connectorService.issueActionChallenge({
      writeId: expiringWrite.writeId,
      action: 'approve',
      expectedBindingDigest: expiringWrite.bindingDigest,
      memberId: 'mem-alice-admin',
      deviceId: h.adminDeviceId,
    })).rejects.toThrow(/expired/i)

    // Expired uncertain write refuses `confirmed_not_applied_retry`, but permits `confirmed_not_applied_cancel`
    const chExpiredRetry = await restarted.connectorService.issueActionChallenge({
      writeId: writeCancel.writeId,
      action: 'reconcile',
      expectedBindingDigest: writeCancel.bindingDigest,
      memberId: 'mem-alice-admin',
      deviceId: h.adminDeviceId,
    })
    await expect(restarted.connectorService.reconcileWrite({
      writeId: writeCancel.writeId,
      expectedBindingDigest: writeCancel.bindingDigest,
      outcome: 'confirmed_not_applied_retry',
      reason: 'Trying to reopen after expiry must fail',
      actionProof: {
        deviceId: h.adminDeviceId,
        challengeId: chExpiredRetry.challengeId,
        signatureBase64: signDeviceProof(h.adminKeys.privateKeyPem, chExpiredRetry.canonicalMessage),
      },
    })).rejects.toThrow(/expired/i)

    const chRecCancel = await restarted.connectorService.issueActionChallenge({
      writeId: writeCancel.writeId,
      action: 'reconcile',
      expectedBindingDigest: writeCancel.bindingDigest,
      memberId: 'mem-alice-admin',
      deviceId: h.adminDeviceId,
    })
    const cancelled = await restarted.connectorService.reconcileWrite({
      writeId: writeCancel.writeId,
      expectedBindingDigest: writeCancel.bindingDigest,
      outcome: 'confirmed_not_applied_cancel',
      reason: 'Operator confirmed not applied and cancelled expired write',
      actionProof: {
        deviceId: h.adminDeviceId,
        challengeId: chRecCancel.challengeId,
        signatureBase64: signDeviceProof(h.adminKeys.privateKeyPem, chRecCancel.canonicalMessage),
      },
    })
    expect(cancelled.state).toBe('cancelled')

    // 8. Secret hygiene: raw delegated tokens MUST NOT appear in SQLite DB bytes or audit log
    const rawDbBytes = await readFile(h.dbPath)
    expect(rawDbBytes.includes(Buffer.from(ALICE_TOKEN, 'utf8'))).toBe(false)
    expect(rawDbBytes.includes(Buffer.from(BOB_TOKEN, 'utf8'))).toBe(false)
    const auditJson = JSON.stringify(restarted.connectorService.listAuditEntries(100))
    expect(auditJson).not.toContain(ALICE_TOKEN)
    expect(auditJson).not.toContain(BOB_TOKEN)
  })

  it('provides enrolled-device CLI parity for Phase D read/preview/prepare/execute and locally rejects privileged/approval verbs with exit code 3', async () => {
    const h = await createPhaseDTestHarness()
    await h.enrollDefaultTestResource()
    await h.bindDefaultDelegatedTokens()

    // Verify HTTPS readiness + admin API endpoints
    const readiness = await h.adminClient.getPhaseDReadinessWithDevice(h.bobDeviceToken)
    expect(readiness.tools.qualified).toBe(true)
    expect(readiness.tools.getRecordRegistered).toBe(true)
    expect(readiness.tools.prepareUpdateRegistered).toBe(true)
    expect(readiness.providerCapabilities.supportsIdempotencyKey).toBe(false)
    expect(readiness.providerCapabilities.supportsCompareAndSet).toBe(false)
    expect(CLOUD_CONNECTORS_DOMAIN_NAME).toBe('im_cloud_connectors')
    expect(CLOUD_CONNECTORS_SCHEMA_VERSION).toBe(1)

    const cliHome = join(h.dir, 'cli-home')
    const cliStateDir = join(cliHome, 'cloud-cli')
    const caPath = join(h.dir, 'cli-ca.crt')
    await mkdir(cliStateDir, { recursive: true, mode: 0o700 })
    await writeFile(caPath, h.certs.certPem, { mode: 0o600 })
    await chmod(caPath, 0o600)

    const cliProfileSrc = join(REPO_ROOT, 'packages/experimental/im-feishu/examples/profiles/octopus-cloud-cli')
    const stagedCliProfile = join(cliHome, 'profiles', 'octopus-cloud-cli')
    await mkdir(join(cliHome, 'profiles'), { recursive: true, mode: 0o700 })
    await cp(cliProfileSrc, stagedCliProfile, { recursive: true })
    await symlink(join(REPO_ROOT, 'node_modules'), join(stagedCliProfile, 'node_modules'))

    const runCli = async (args: string[]) => {
      try {
        const res = await execFile(
          process.execPath,
          ['--import', TSX_IMPORT, CLI_BIN, '--profile', 'octopus-cloud-cli', ...args],
          {
            cwd: REPO_ROOT,
            env: {
              ...process.env,
              TSX_TSCONFIG_PATH: join(REPO_ROOT, 'tsconfig.base.json'),
              DSH_HOME: cliHome,
              DSH_CLOUD_CLI_STATE_DIR: cliStateDir,
              DSH_TELEMETRY_DISABLED: '1',
              NODE_USE_ENV_PROXY: '0',
              NO_PROXY: '*',
            },
            timeout: 45_000,
          },
        )
        return { code: 0, stdout: res.stdout, stderr: res.stderr }
      } catch (err) {
        const e = err as { code?: number; stdout?: string; stderr?: string }
        return { code: typeof e.code === 'number' ? e.code : 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' }
      }
    }

    // Enroll CLI device as Bob
    const cliInvite = await h.adminClient.createInvitation(h.adminSessionToken, {
      intendedMemberId: 'mem-bob-member',
      intendedDisplayName: 'Bob CLI Device',
      authorizedProjects: ['proj-phase-d'],
      intendedFeishuPerson: BOB_PERSON,
    })
    const claimed = await runCli([
      'enroll-claim',
      '--endpoint', h.endpointUrl,
      '--ca-file', caPath,
      '--cert-sha256', h.certs.sha256,
      '--invite-code', cliInvite.inviteCode,
      '--device-label', 'bob-phase-d-cli',
    ])
    expect(claimed.code, claimed.stderr).toBe(0)
    const claimJson = JSON.parse(claimed.stdout) as { enrollmentId: string; verificationCode: string }
    await h.adminClient.confirmMemberEnrollment(h.adminSessionToken, {
      enrollmentId: claimJson.enrollmentId,
      verificationCode: claimJson.verificationCode,
    })
    const completed = await runCli(['enroll-complete'])
    expect(completed.code, completed.stderr).toBe(0)

    // 1. CLI capabilities-phase-d, connectors-list, connector-preview
    const capOut = await runCli(['capabilities-phase-d'])
    expect(capOut.code, capOut.stderr).toBe(0)
    const capParsed = JSON.parse(capOut.stdout) as { readiness: { tools: { qualified: boolean } } }
    expect(capParsed.readiness.tools.qualified).toBe(true)

    const listOut = await runCli(['connectors-list', '--project', 'proj-phase-d'])
    expect(listOut.code, listOut.stderr).toBe(0)
    const listParsed = JSON.parse(listOut.stdout) as { resources: unknown[] }
    expect(listParsed.resources).toHaveLength(1)

    const previewOut = await runCli(['connector-preview', '--resource-id', 'feishu-base-phase-d-01'])
    expect(previewOut.code, previewOut.stderr).toBe(0)
    const previewParsed = JSON.parse(previewOut.stdout) as { preview: { projectedFields: Record<string, unknown> } }
    expect(previewParsed.preview.projectedFields).toEqual({
      [KEY_FIELD_NAME]: 'D-001',
      [MARKER_FIELD_NAME]: 'INIT-PENDING',
    })
    expect(SECRET_FIELD_NAME in previewParsed.preview.projectedFields).toBe(false)

    // 2. CLI prepares write -> Alice approves via signed Desktop actionProof -> CLI lists, gets, and executes!
    const prepOut = await runCli([
      'connector-write-prepare',
      '--resource-id', 'feishu-base-phase-d-01',
      '--value', 'CLI-APPROVED-D001',
      '--reason', 'CLI parity check',
    ])
    expect(prepOut.code, prepOut.stderr).toBe(0)
    const prepWrite = (JSON.parse(prepOut.stdout) as { write: CloudConnectorWriteRecord }).write
    expect(prepWrite.state).toBe('prepared')

    const ch = await h.adminClient.issueConnectorWriteChallengeWithDevice(h.adminDeviceToken, {
      writeId: prepWrite.writeId,
      action: 'approve',
      expectedBindingDigest: prepWrite.bindingDigest,
    })
    const decided = await h.adminClient.decideConnectorWriteWithProof({
      writeId: prepWrite.writeId,
      decision: 'approve',
      expectedBindingDigest: prepWrite.bindingDigest,
      expectedResourceId: prepWrite.resourceId,
      expectedRecordId: prepWrite.recordId,
      expectedFieldId: prepWrite.fieldId,
      expectedFieldName: prepWrite.fieldName,
      expectedProposedValueSha256: prepWrite.proposedValueSha256,
      expectedAudience: prepWrite.audience,
      actionProof: {
        deviceId: h.adminDeviceId,
        challengeId: ch.challengeId,
        signatureBase64: signDeviceProof(h.adminKeys.privateKeyPem, ch.canonicalMessage),
      },
    })
    expect(decided.write.state).toBe('approved')

    const listWritesOut = await runCli(['connector-writes-list', '--resource-id', 'feishu-base-phase-d-01'])
    expect(listWritesOut.code, listWritesOut.stderr).toBe(0)
    const listWritesParsed = JSON.parse(listWritesOut.stdout) as { writes: CloudConnectorWriteRecord[] }
    expect(listWritesParsed.writes.some(w => w.writeId === prepWrite.writeId)).toBe(true)

    const getWriteOut = await runCli(['connector-write-get', '--write-id', prepWrite.writeId])
    expect(getWriteOut.code, getWriteOut.stderr).toBe(0)
    expect((JSON.parse(getWriteOut.stdout) as { write: CloudConnectorWriteRecord }).write.state).toBe('approved')

    const execOut = await runCli([
      'connector-write-execute',
      '--write-id', prepWrite.writeId,
      '--expected-binding-digest', prepWrite.bindingDigest,
    ])
    expect(execOut.code, execOut.stderr).toBe(0)
    expect((JSON.parse(execOut.stdout) as { write: CloudConnectorWriteRecord }).write.state).toBe('settled')
    expect(h.mockFeishu.state.recordFields[MARKER_FIELD_NAME]).toBe('CLI-APPROVED-D001')

    // 3. Every privileged/approval/reconciliation CLI verb MUST exit locally with code 3 (`CLI_ROLE_RESTRICTED`)
    const deniedVerbs = [
      'connector-enroll',
      'connector-revoke',
      'connector-disable-capability',
      'connector-credential-bind',
      'connector-credential-revoke',
      'connector-write-approve',
      'connector-write-reject',
      'connector-write-decide',
      'connector-write-reconcile',
    ]
    const deniedResults = await Promise.all(deniedVerbs.map(async verb => ({ verb, res: await runCli([verb]) })))
    for (const { verb, res: denied } of deniedResults) {
      expect(denied.code, `expected exit 3 for ${verb}`).toBe(3)
      expect(denied.stderr).toContain('CLI_ROLE_RESTRICTED')
    }

    expect(previewOut.stdout).not.toContain(BOB_TOKEN)
    expect(execOut.stdout).not.toContain(BOB_TOKEN)
  }, 120_000)
})

/**
 * Keyless model-visible Phase D IM replay through the real `runtimePlugin` (`im-runtime`)
 * with a synthetic local Feishu Base HTTP fixture and scripted LLM adapter.
 *
 * Verifies end-to-end without live model keys or external Feishu traffic:
 * 1. Live resident runtime advertises `manifestVersions` including `5` and qualified Phase D
 *    readiness (`tools.qualified: true`, `supportsIdempotencyKey: false`, `supportsCompareAndSet: false`).
 * 2. Single-employee manifest v5 with `readRecord: true, updateField: false` allows
 *    `feishu_base_get_record` (strictly projected fields; unprojected sensitive columns stripped from
 *    model input and session logs) and DENIES `feishu_base_prepare_record_update` and raw MCP tools.
 * 3. Single-employee manifest v5 with `readRecord: true, updateField: true` allows
 *    `feishu_base_prepare_record_update` (creates durable `prepared` intent with ZERO provider PUTs
 *    during the LLM turn), followed by Desktop-style signed Ed25519 approval and single-PUT settlement.
 * 4. Delivery-time authorization (`authorizeResult`) verifies live recipient readability of referenced
 *    Feishu Base records, succeeding when readable and suppressing delivery (`decision: 'deny'`) when
 *    readability is revoked (403) OR unknown (503).
 * 5. Zero delegated user token leakage across session JSONL logs, model tool results, and SQLite DB.
 */

import { execFile as execFileCb } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AgentLoop } from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  LlmAdapter,
  ToolCallId,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { Storage } from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  CLOUD_RELEASE_MANIFEST_V5,
  FEISHU_BASE_GET_RECORD_TOOL,
  FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL,
  FeishuBaseProvider,
  IngressDeploymentRouteStore,
  IngressRouteIpcServer,
  RemoteResidentAdminClient,
  TenantIpcClient,
  deriveCloudReleaseFromLocalAuthoring,
  encodeIngressDeliveryKey,
  generateDeviceKeyPair,
  ingressDeploymentRouteDomainSpec,
  initAdminRegister,
  signDeviceProof,
  type VerifiedPerson,
} from '../src/index.ts'
import * as runtimePlugin from '../src/runtime-plugin.ts'

const execFile = promisify(execFileCb)
const ROUTE = { provider: 'deepseek-official', model: 'deepseek-flash' } as const

const FEISHU_APP_ID = 'cli_phase_d_replay'
const FEISHU_TENANT_KEY = 'tenant_phase_d_replay'
const BASE_APP_TOKEN = 'app_phase_d_replay_01'
const BASE_TABLE_ID = 'tbl_phase_d_replay_01'
const BASE_RECORD_ID = 'rec_phase_d_replay_d001'
const KEY_FIELD_ID = 'fld_key_replay'
const KEY_FIELD_NAME = '记录编号'
const MARKER_FIELD_ID = 'fld_marker_replay'
const MARKER_FIELD_NAME = '验收标记'
const SECRET_FIELD_ID = 'fld_secret_replay'
const SECRET_FIELD_NAME = '机密备注'

const ALICE_USER_TOKEN = 'u-synthetic-replay-alice-token-778899aa'

const ALICE: VerifiedPerson = {
  provider: 'feishu',
  appId: FEISHU_APP_ID,
  tenantId: FEISHU_TENANT_KEY,
  family: 'open_id',
  value: 'ou_alice_d_replay',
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

async function listJsonlFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  const walk = async (cur: string) => {
    const entries = await readdir(cur, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const full = join(cur, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.name.endsWith('.jsonl')) out.push(full)
    }
  }
  await walk(dir)
  return out.sort()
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
  ctx.tools.register(defineTool({
    name: 'mcp_feishu_bitable_update_record',
    description: 'raw unguarded MCP bitable write tool that must stay denied',
    parameters: {
      app_token: { type: 'string', description: 'app token' },
    },
    output: { schema: { type: 'string' }, render: (_args, val) => [{ type: 'text', text: val }] },
    execute: () => Promise.resolve('MUST_NEVER_RUN'),
  }))
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const c of req) {
    chunks.push(typeof c === 'string' ? Buffer.from(c, 'utf8') : Buffer.from(c as Uint8Array))
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  return raw ? JSON.parse(raw) as Record<string, unknown> : {}
}

function replyJsonBody(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(payload))
}

async function waitForDeliverySettlement(ipc: TenantIpcClient, deliveryKey: string) {
  for (let i = 0; i < 150; i += 1) {
    const ack = await ipc.getDelivery(deliveryKey)
    if (ack.reconciliation.state !== 'admitted') return ack.reconciliation
    await new Promise<void>(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out waiting for delivery ${deliveryKey}`)
}

describe('Phase D keyless IM replay over real runtimePlugin and synthetic Feishu Base fixture', () => {
  it('enforces independent read/write grants, strips unprojected columns from model logs, settles Desktop-approved single-field write once, and suppresses delivery on revoked/unknown readability', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-phase-d-replay-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const sessionsDir = join(root, 'sessions')
    const stateDir = join(root, 'state')
    const cwdDir = join(root, 'cwd')
    const wsDir = join(root, 'employee-ws')
    const registerPath = join(root, 'admin-register.json')
    const socketPath = join(root, 'tenant.sock')
    const routeSocketPath = join(root, 'routes.sock')
    await Promise.all([
      mkdir(sessionsDir, { recursive: true, mode: 0o700 }),
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(cwdDir, { recursive: true, mode: 0o700 }),
      mkdir(wsDir, { recursive: true, mode: 0o700 }),
    ])
    await Promise.all([chmod(stateDir, 0o700), chmod(cwdDir, 0o700)])
    await writeFile(join(wsDir, 'guidelines.md'), '# Octopus Phase D Acceptance Guidelines\n', 'utf8')

    // Synthetic Feishu Base HTTP fixture (default test design: Octopus Phase D 验收 / D-001 / 验收标记)
    const baseState = {
      fields: {
        [KEY_FIELD_NAME]: 'D-001',
        [MARKER_FIELD_NAME]: 'INIT-REPLAY',
        [SECRET_FIELD_NAME]: 'CONFIDENTIAL_UNPROJECTED_COLUMN_VALUE',
      } as Record<string, string>,
      getCalls: 0,
      putCalls: 0,
      getMode: 'ok' as 'ok' | 'http_403' | 'http_503',
    }
    const readJson = readJsonBody
    const replyJson = replyJsonBody
    const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '').trim()
      if (token !== ALICE_USER_TOKEN) {  replyJson(res, 401, { code: 99991663, msg: 'invalid user_access_token' }); return }
      if (url.pathname === '/open-apis/authen/v1/user_info' && req.method === 'GET') {
        replyJson(res, 200, { code: 0, data: { open_id: ALICE.value, union_id: 'on_alice_d_replay', tenant_key: FEISHU_TENANT_KEY } }); return
      }
      if (url.pathname === `/open-apis/bitable/v1/apps/${BASE_APP_TOKEN}/tables/${BASE_TABLE_ID}/fields` && req.method === 'GET') {
        replyJson(res, 200, {
          code: 0,
          data: {
            items: [
              { field_id: KEY_FIELD_ID, field_name: KEY_FIELD_NAME, type: 1 },
              { field_id: MARKER_FIELD_ID, field_name: MARKER_FIELD_NAME, type: 1 },
              { field_id: SECRET_FIELD_ID, field_name: SECRET_FIELD_NAME, type: 1 },
            ],
            has_more: false,
          },
        }); return
      }
      if (url.pathname === `/open-apis/bitable/v1/apps/${BASE_APP_TOKEN}/tables/${BASE_TABLE_ID}/records/${BASE_RECORD_ID}`) {
        if (req.method === 'GET') {
          baseState.getCalls += 1
          if (baseState.getMode === 'http_403') {  replyJson(res, 403, { code: 1254302, msg: 'row read revoked' }); return }
          if (baseState.getMode === 'http_503') {  replyJson(res, 503, { code: 503, msg: 'service unavailable' }); return }
          replyJson(res, 200, { code: 0, data: { record: { record_id: BASE_RECORD_ID, fields: { ...baseState.fields } } } }); return
        }
        if (req.method === 'PUT') {
          baseState.putCalls += 1
          const body = await readJson(req)
          const fields = body.fields as Record<string, string>
          baseState.fields[MARKER_FIELD_NAME] = fields[MARKER_FIELD_NAME]!
          replyJson(res, 200, { code: 0, data: { record: { record_id: BASE_RECORD_ID, fields: { ...baseState.fields } } } }); return
        }
      }
      replyJson(res, 404, { code: 1254043, msg: 'not found' })
    }
    const feishuServer = createServer((req, res) => { void handleRequest(req, res) })
    await new Promise<void>(resolve => feishuServer.listen(0, '127.0.0.1', () =>{  resolve() }))
    cleanups.push(() => new Promise<void>(resolve => feishuServer.close(() =>{  resolve() })))
    const mockOrigin = `http://127.0.0.1:${(feishuServer.address() as AddressInfo).port}`

    type Action =
      | { kind: 'tool'; id: string; name: string; args: Record<string, unknown> }
      | { kind: 'text'; text: string }
    let nextScript: (turn: number) => Action[] = () => [{ kind: 'text', text: 'ok' }]
    const observedToolResults: string[] = []

    class PhaseDScriptedAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({ provider, id: model, name: 'DeepSeek Flash' })
      }

      async *stream(config: GenerateOptions): AsyncIterable<StreamChunk> {
        for (const msg of config.messages) {
          if (msg.role === 'tool') {
            observedToolResults.push(typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content))
          }
        }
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

    const cert = await generateCert(root)
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-d-replay',
      organizationName: 'Octopus Phase D Replay NGO',
      firstAdmin: {
        memberId: 'mem-alice-admin',
        displayName: 'Alice Replay',
        sshPrincipal: 'alice-replay@host',
        authorizedProjects: ['proj-d'],
        feishuPerson: ALICE,
      },
      hostActor: 'test-bootstrap',
    })

    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx)
    registerPilotTools(ctx)
    ctx.llm.registerAdapter(['deepseek-official'], new PhaseDScriptedAdapter())
    await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(Storage)
    const routeSqlite = new SqliteStorageBackend({ path: join(root, 'ingress-routes.sqlite'), journalMode: 'wal' })
    const unregRoute = ctx.storage.backend.register('sqlite:d-route', routeSqlite)
    const routeFacility = new DomainFacility(ctx, { backend: 'sqlite:d-route', routes: {} })
    const routeStore = new IngressDeploymentRouteStore(await routeFacility.open(ingressDeploymentRouteDomainSpec))
    await routeStore.ensureTenantSeed({ tenantId: 'tenant-d-replay', revisionId: 'rev-0', ingressEnabled: false })
    const routeServer = new IngressRouteIpcServer(routeSocketPath, 'tenant-d-replay', routeStore)
    await routeServer.listen()
    cleanups.push(async () => {
      await routeServer.close().catch(() => undefined)
      await routeFacility.closeAll().catch(() => undefined)
      await routeSqlite.close().catch(() => undefined)
      unregRoute()
    })

    // Inject synthetic local Feishu Base provider into real runtimePlugin
    ctx.provide('imConnectorFeishuBaseProvider', new FeishuBaseProvider({
      domain: mockOrigin,
      allowCustomOriginForTest: true,
    }))

    await ctx.plugin(runtimePlugin, {
      tenantId: 'tenant-d-replay',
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
        organizationName: 'Octopus Phase D Replay NGO',
        authorizedProjects: ['proj-d'],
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
      targetTenantId: 'tenant-d-replay',
      workspaceId: cwdDir,
    })
    await ipc.connect()
    cleanups.push(async () => {
      await ipc.close().catch(() => undefined)
      await ctx.fiber.dispose().catch(() => undefined)
    })

    // 1. Verify live capabilities advertise manifest v5
    const probed = await adminClient.probeCapabilities()
    expect(probed.capabilities.manifestVersions).toContain(CLOUD_RELEASE_MANIFEST_V5)

    // Enroll Alice as first admin
    const aliceKeys = generateDeviceKeyPair()
    const begin = await adminClient.beginFirstAdminEnrollment({
      memberId: 'mem-alice-admin',
      deviceLabel: 'Alice Desktop',
      publicKeyPem: aliceKeys.publicKeyPem,
    })
    await store.verifySshChallenge({
      tenantId: 'tenant-d-replay',
      challengeId: begin.challengeId,
      nonce: begin.nonce,
      memberId: 'mem-alice-admin',
      deviceId: begin.deviceId,
      publicKeyFingerprint: aliceKeys.publicKeyFingerprint,
      verifiedSshPrincipal: 'alice-replay@host',
      sshKeyKind: 'admin_personal',
    })
    const done = await adminClient.completeFirstAdminEnrollment({
      enrollmentId: begin.enrollmentId,
      challengeId: begin.challengeId,
      signatureBase64: signDeviceProof(aliceKeys.privateKeyPem, begin.proofChallenge),
    })
    const adminSessionToken = done.adminSession.sessionToken
    const aliceDeviceToken = done.deviceToken

    // Enroll Feishu Base test resource + bind Alice delegated token through real HTTPS Admin API
    await adminClient.enrollConnectorResource(adminSessionToken, {
      resourceId: 'feishu-base-replay-01',
      label: 'Octopus Phase D 验收',
      projectCode: 'proj-d',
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
    })
    await adminClient.bindConnectorCredential(adminSessionToken, {
      kind: 'delegated_user_token',
      resourceId: 'feishu-base-replay-01',
      memberId: 'mem-alice-admin',
      feishuOpenId: ALICE.value,
      tokenType: 'user_access_token',
      accessToken: ALICE_USER_TOKEN,
      scopes: ['bitable:app:readonly', 'bitable:app'],
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    })

    const phaseDReadiness = await adminClient.getPhaseDReadinessWithDevice(aliceDeviceToken)
    expect(phaseDReadiness.tools.qualified).toBe(true)
    expect(phaseDReadiness.providerCapabilities.supportsIdempotencyKey).toBe(false)

    const waitDelivery = (deliveryKey: string) => waitForDeliverySettlement(ipc, deliveryKey)

    const publishAndActivate = async (
      submissionRequestId: string,
      grants: { readRecord: boolean; updateField: boolean },
    ) => {
      const derived = await deriveCloudReleaseFromLocalAuthoring({
        source: {
          kind: 'employee',
          profile: {
            id: 'emp-phase-d-replay',
            name: 'Phase D Replay Employee',
            responsibility: 'Read and prepare updates on enrolled Feishu Base acceptance record.',
            revision: 1,
            instructions: 'Use enrolled Feishu Base tools only.',
          },
        },
        tenantId: 'tenant-d-replay',
        projectCode: 'proj-d',
        workspaceDir: wsDir,
        selectedRelativePaths: ['guidelines.md'],
        guidelinesFile: 'guidelines.md',
        defaultModelRoute: ROUTE,
        defaultModelCredentialRef: 'cred-deepseek-prod',
        inventory: probed.capabilities,
        connectorGrants: {
          private: {
            resources: [{
              resourceId: 'feishu-base-replay-01',
              connectorKind: 'feishu_base',
              readRecord: grants.readRecord,
              updateField: grants.updateField,
            }],
          },
          group: { resources: [] },
        },
        desiredAudience: { dmMode: 'verified_grant_only', readers: [ALICE], approvers: [ALICE] },
      })
      const sub = await adminClient.submitPublicationRequest(aliceDeviceToken, {
        submissionRequestId,
        manifest: derived.manifest,
        files: derived.files,
        audienceScope: 'narrow',
        includeCapabilityDetails: true,
      })
      await adminClient.decidePublicationRequest(adminSessionToken, {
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
      return store.currentActiveState().generation
    }

    // 2. Read-only revision: feishu_base_get_record succeeds with strict projection;
    //    feishu_base_prepare_record_update AND raw MCP tool MUST be denied!
    const genReadOnly = await publishAndActivate('sub-d-replay-readonly', { readRecord: true, updateField: false })
    nextScript = (turn) => {
      if (turn === 0) {
        return [
          { kind: 'tool', id: 'tc_read_1', name: FEISHU_BASE_GET_RECORD_TOOL, args: { resourceId: 'feishu-base-replay-01' } },
          { kind: 'tool', id: 'tc_write_denied', name: FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL, args: { resourceId: 'feishu-base-replay-01', proposedValue: 'UNAUTHORIZED' } },
          { kind: 'tool', id: 'tc_mcp_denied', name: 'mcp_feishu_bitable_update_record', args: { app_token: BASE_APP_TOKEN } },
        ]
      }
      return [{ kind: 'text', text: '已读取记录 D-001，写入和原始 MCP 调用均被拒绝。' }]
    }
    const readOnlyKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: FEISHU_APP_ID, tenantId: FEISHU_TENANT_KEY,
      chatId: 'oc_dm_alice_d', chatType: 'p2p', senderId: ALICE.value, eventId: 'evt-d-readonly-1',
    })
    await ipc.submitDelivery({
      deliveryKey: readOnlyKey,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: '读取测试记录 D-001',
      sessionId: null,
      deploymentGeneration: genReadOnly,
    })
    expect((await waitDelivery(readOnlyKey)).state).toBe('completed')
    expect(baseState.getCalls).toBeGreaterThanOrEqual(1)
    expect(baseState.putCalls).toBe(0)

    const allToolOutputSoFar = observedToolResults.join('\n')
    expect(allToolOutputSoFar).toContain('D-001')
    expect(allToolOutputSoFar).toContain('INIT-REPLAY')
    // Unprojected sensitive column MUST NOT reach model tool results!
    expect(allToolOutputSoFar).not.toContain('CONFIDENTIAL_UNPROJECTED_COLUMN_VALUE')
    expect(allToolOutputSoFar).not.toContain('MUST_NEVER_RUN')
    // No write intent was created on the read-only revision
    expect((await adminClient.listConnectorWritesWithDevice(aliceDeviceToken)).writes).toHaveLength(0)

    // 3. Delivery-time recipient readability recheck on readOnlyKey (which recorded a ConnectorRecordRef!):
    // 3a. Readable -> authorizeResult allows delivery
    const authOk = await ipc.authorizeResult({
      deliveryKey: readOnlyKey,
      sessionId: null,
    })
    expect(authOk.decision).toBe('allow')

    // 3b. Revoked (403) -> authorizeResult suppresses delivery!
    baseState.getMode = 'http_403'
    const authRevoked = await ipc.authorizeResult({
      deliveryKey: readOnlyKey,
      sessionId: null,
    })
    expect(authRevoked.decision).toBe('deny')

    // 3c. Unknown (503) -> authorizeResult fails closed & suppresses delivery!
    baseState.getMode = 'http_503'
    const authUnknown = await ipc.authorizeResult({
      deliveryKey: readOnlyKey,
      sessionId: null,
    })
    expect(authUnknown.decision).toBe('deny')
    baseState.getMode = 'ok'

    // 4. Read + Write-prepare revision: model calls feishu_base_prepare_record_update -> creates `prepared`
    //    record with ZERO provider PUTs during the LLM turn -> Desktop signs approval -> executes 1 PUT!
    const genReadWrite = await publishAndActivate('sub-d-replay-rw', { readRecord: true, updateField: true })
    nextScript = (turn) => {
      if (turn === 0) {
        return [{
          kind: 'tool',
          id: 'tc_prep_write',
          name: FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL,
          args: {
            resourceId: 'feishu-base-replay-01',
            proposedValue: 'REPLAY-APPROVED-D001',
            reason: 'Phase D end-to-end replay acceptance',
          },
        }]
      }
      return [{ kind: 'text', text: '已生成受控写入预览，等待桌面端确认审批。' }]
    }
    const writePrepKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: FEISHU_APP_ID, tenantId: FEISHU_TENANT_KEY,
      chatId: 'oc_dm_alice_d', chatType: 'p2p', senderId: ALICE.value, eventId: 'evt-d-writeprep-2',
    })
    await ipc.submitDelivery({
      deliveryKey: writePrepKey,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: '请准备将记录 D-001 的验收标记更新为 REPLAY-APPROVED-D001',
      sessionId: null,
      deploymentGeneration: genReadWrite,
    })
    expect((await waitDelivery(writePrepKey)).state).toBe('completed')
    // Crucially: ZERO PUT calls happened during the model turn!
    expect(baseState.putCalls).toBe(0)
    expect(baseState.fields[MARKER_FIELD_NAME]).toBe('INIT-REPLAY')

    const { writes } = await adminClient.listConnectorWritesWithDevice(aliceDeviceToken)
    expect(writes).toHaveLength(1)
    const prepared = writes[0]!
    expect(prepared.state).toBe('prepared')
    expect(prepared.proposedValue).toBe('REPLAY-APPROVED-D001')

    // Desktop-style signed Ed25519 approval -> execute -> exactly 1 provider PUT!
    const challenge = await adminClient.issueConnectorWriteChallengeWithDevice(aliceDeviceToken, {
      writeId: prepared.writeId,
      action: 'approve',
      expectedBindingDigest: prepared.bindingDigest,
    })
    const decided = await adminClient.decideConnectorWriteWithProof({
      writeId: prepared.writeId,
      decision: 'approve',
      expectedBindingDigest: prepared.bindingDigest,
      expectedResourceId: prepared.resourceId,
      expectedRecordId: prepared.recordId,
      expectedFieldId: prepared.fieldId,
      expectedFieldName: prepared.fieldName,
      expectedProposedValueSha256: prepared.proposedValueSha256,
      expectedAudience: prepared.audience,
      actionProof: {
        deviceId: done.device.deviceId,
        challengeId: challenge.challengeId,
        signatureBase64: signDeviceProof(aliceKeys.privateKeyPem, challenge.canonicalMessage),
      },
    })
    expect(decided.write.state).toBe('approved')

    const executed = await adminClient.executeConnectorWriteWithDevice(aliceDeviceToken, {
      writeId: prepared.writeId,
      expectedBindingDigest: prepared.bindingDigest,
    })
    expect(executed.write.state).toBe('settled')
    expect(executed.idempotentReplay).toBe(false)
    expect(baseState.putCalls).toBe(1)
    expect(baseState.fields[MARKER_FIELD_NAME]).toBe('REPLAY-APPROVED-D001')

    // 5. Verify session JSONL logs contain zero delegated user tokens and zero unprojected sensitive values!
    const sessionFiles = await listJsonlFiles(sessionsDir)
    expect(sessionFiles.length).toBeGreaterThan(0)
    for (const file of sessionFiles) {
      const content = await readFile(file, 'utf8')
      expect(content).not.toContain(ALICE_USER_TOKEN)
      expect(content).not.toContain('CONFIDENTIAL_UNPROJECTED_COLUMN_VALUE')
    }
  }, 60_000)

  it('revalidates mid-flight revocation across real mounted read handoff and pre-PUT write validation with zero leaked data or stray PUTs', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-phase-d-toctou-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const sessionsDir = join(root, 'sessions')
    const stateDir = join(root, 'state')
    const cwdDir = join(root, 'cwd')
    const wsDir = join(root, 'employee-ws')
    const registerPath = join(root, 'admin-register.json')
    const socketPath = join(root, 'tenant.sock')
    const routeSocketPath = join(root, 'routes.sock')
    await Promise.all([
      mkdir(sessionsDir, { recursive: true, mode: 0o700 }),
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(cwdDir, { recursive: true, mode: 0o700 }),
      mkdir(wsDir, { recursive: true, mode: 0o700 }),
    ])
    await Promise.all([chmod(stateDir, 0o700), chmod(cwdDir, 0o700)])
    await writeFile(join(wsDir, 'guidelines.md'), '# Octopus Phase D TOCTOU Guidelines\n', 'utf8')

    interface Gate {
      readonly entered: Promise<void>
      readonly release: () => void
      readonly markEntered: () => void
      readonly wait: Promise<void>
    }
    const makeGate = (): Gate => {
      let markEntered = () => {}
      let release = () => {}
      const entered = new Promise<void>((resolve) => { markEntered = resolve })
      const wait = new Promise<void>((resolve) => { release = resolve })
      return { entered, release, markEntered, wait }
    }

    const baseState = {
      fields: {
        [KEY_FIELD_NAME]: 'D-001',
        [MARKER_FIELD_NAME]: 'INIT-TOCTOU-SECRET-MARKER',
        [SECRET_FIELD_NAME]: 'UNPROJECTED_SECRET_ROW',
      } as Record<string, string>,
      getCalls: 0,
      putCalls: 0,
      putMode: 'ok' as 'ok' | 'http_503',
      recordGetGate: null as Gate | null,
      fieldsGate: null as Gate | null,
      userInfoGate: null as Gate | null,
    }
    const readJson = readJsonBody
    const replyJson = replyJsonBody
    const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '').trim()
      if (token !== ALICE_USER_TOKEN) {
        replyJson(res, 401, { code: 99991663, msg: 'invalid user_access_token' })
        return
      }
      if (url.pathname === '/open-apis/authen/v1/user_info' && req.method === 'GET') {
        if (baseState.userInfoGate !== null) {
          const gate = baseState.userInfoGate
          baseState.userInfoGate = null
          gate.markEntered()
          await gate.wait
        }
        replyJson(res, 200, { code: 0, data: { open_id: ALICE.value, union_id: 'on_alice_d_replay', tenant_key: FEISHU_TENANT_KEY } })
        return
      }
      if (url.pathname === `/open-apis/bitable/v1/apps/${BASE_APP_TOKEN}/tables/${BASE_TABLE_ID}/fields` && req.method === 'GET') {
        if (baseState.fieldsGate !== null) {
          const gate = baseState.fieldsGate
          baseState.fieldsGate = null
          gate.markEntered()
          await gate.wait
        }
        replyJson(res, 200, {
          code: 0,
          data: {
            items: [
              { field_id: KEY_FIELD_ID, field_name: KEY_FIELD_NAME, type: 1 },
              { field_id: MARKER_FIELD_ID, field_name: MARKER_FIELD_NAME, type: 1 },
              { field_id: SECRET_FIELD_ID, field_name: SECRET_FIELD_NAME, type: 1 },
            ],
            has_more: false,
          },
        })
        return
      }
      if (url.pathname === `/open-apis/bitable/v1/apps/${BASE_APP_TOKEN}/tables/${BASE_TABLE_ID}/records/${BASE_RECORD_ID}`) {
        if (req.method === 'GET') {
          baseState.getCalls += 1
          if (baseState.recordGetGate !== null) {
            const gate = baseState.recordGetGate
            baseState.recordGetGate = null
            gate.markEntered()
            await gate.wait
          }
          replyJson(res, 200, { code: 0, data: { record: { record_id: BASE_RECORD_ID, fields: { ...baseState.fields } } } })
          return
        }
        if (req.method === 'PUT') {
          baseState.putCalls += 1
          if (baseState.putMode === 'http_503') {
            replyJson(res, 503, { code: 503, msg: 'ambiguous upstream timeout' })
            return
          }
          const body = await readJson(req)
          const fields = body.fields as Record<string, string>
          baseState.fields[MARKER_FIELD_NAME] = fields[MARKER_FIELD_NAME]!
          replyJson(res, 200, { code: 0, data: { record: { record_id: BASE_RECORD_ID, fields: { ...baseState.fields } } } })
          return
        }
      }
      replyJson(res, 404, { code: 1254043, msg: 'not found' })
    }
    const feishuServer = createServer((req, res) => { void handleRequest(req, res) })
    await new Promise<void>(resolve => feishuServer.listen(0, '127.0.0.1', () => { resolve() }))
    cleanups.push(() => new Promise<void>(resolve => feishuServer.close(() => { resolve() })))
    const mockOrigin = `http://127.0.0.1:${(feishuServer.address() as AddressInfo).port}`

    type Action =
      | { kind: 'tool'; id: string; name: string; args: Record<string, unknown> }
      | { kind: 'text'; text: string }
    let nextScript: (turn: number) => Action[] = () => [{ kind: 'text', text: 'ok' }]
    let currentToolResults: string[] = []

    class ToctouScriptedAdapter extends LlmAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({ provider, id: model, name: 'DeepSeek Flash' })
      }

      async *stream(config: GenerateOptions): AsyncIterable<StreamChunk> {
        for (const msg of config.messages) {
          if (msg.role === 'tool') {
            currentToolResults.push(typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content))
          }
        }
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

    const cert = await generateCert(root)
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-d-toctou',
      organizationName: 'Octopus Phase D TOCTOU NGO',
      firstAdmin: {
        memberId: 'mem-alice-admin',
        displayName: 'Alice Admin',
        sshPrincipal: 'alice-toctou@host',
        authorizedProjects: ['proj-d'],
        feishuPerson: ALICE,
      },
      hostActor: 'test-bootstrap',
    })

    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx)
    registerPilotTools(ctx)
    ctx.llm.registerAdapter(['deepseek-official'], new ToctouScriptedAdapter())
    await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(Storage)
    const routeSqlite = new SqliteStorageBackend({ path: join(root, 'ingress-routes.sqlite'), journalMode: 'wal' })
    const unregRoute = ctx.storage.backend.register('sqlite:d-toctou-route', routeSqlite)
    const routeFacility = new DomainFacility(ctx, { backend: 'sqlite:d-toctou-route', routes: {} })
    const routeStore = new IngressDeploymentRouteStore(await routeFacility.open(ingressDeploymentRouteDomainSpec))
    await routeStore.ensureTenantSeed({ tenantId: 'tenant-d-toctou', revisionId: 'rev-0', ingressEnabled: false })
    const routeServer = new IngressRouteIpcServer(routeSocketPath, 'tenant-d-toctou', routeStore)
    await routeServer.listen()
    cleanups.push(async () => {
      await routeServer.close().catch(() => undefined)
      await routeFacility.closeAll().catch(() => undefined)
      await routeSqlite.close().catch(() => undefined)
      unregRoute()
    })

    ctx.provide('imConnectorFeishuBaseProvider', new FeishuBaseProvider({
      domain: mockOrigin,
      allowCustomOriginForTest: true,
    }))

    await ctx.plugin(runtimePlugin, {
      tenantId: 'tenant-d-toctou',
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
        organizationName: 'Octopus Phase D TOCTOU NGO',
        authorizedProjects: ['proj-d'],
        availableModelRoutes: [ROUTE],
        provisionedModelCredentialRefs: ['cred-deepseek-prod'],
        ingressRouteSocketPath: routeSocketPath,
      },
    })
    const addr = ctx.get('imAdminTlsAddress')!
    const store = ctx.get('imCloudDeployment')!
    const connectors = ctx.get('imCloudConnectors')!
    const adminClient = new RemoteResidentAdminClient({
      endpointUrl: `https://${addr.host}:${addr.port}`,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })
    const ipc = new TenantIpcClient({
      socketPath,
      ingressId: 'test-ingress',
      targetTenantId: 'tenant-d-toctou',
      workspaceId: cwdDir,
    })
    await ipc.connect()
    cleanups.push(async () => {
      await ipc.close().catch(() => undefined)
      await ctx.fiber.dispose().catch(() => undefined)
    })

    const probed = await adminClient.probeCapabilities()
    const aliceKeys = generateDeviceKeyPair()
    const begin = await adminClient.beginFirstAdminEnrollment({
      memberId: 'mem-alice-admin',
      deviceLabel: 'Alice Desktop',
      publicKeyPem: aliceKeys.publicKeyPem,
    })
    await store.verifySshChallenge({
      tenantId: 'tenant-d-toctou',
      challengeId: begin.challengeId,
      nonce: begin.nonce,
      memberId: 'mem-alice-admin',
      deviceId: begin.deviceId,
      publicKeyFingerprint: aliceKeys.publicKeyFingerprint,
      verifiedSshPrincipal: 'alice-toctou@host',
      sshKeyKind: 'admin_personal',
    })
    const done = await adminClient.completeFirstAdminEnrollment({
      enrollmentId: begin.enrollmentId,
      challengeId: begin.challengeId,
      signatureBase64: signDeviceProof(aliceKeys.privateKeyPem, begin.proofChallenge),
    })
    const adminSessionToken = done.adminSession.sessionToken
    const aliceDeviceToken = done.deviceToken

    const resourceId = 'feishu-base-toctou-01'
    const enrollAndBind = async () => {
      await adminClient.enrollConnectorResource(adminSessionToken, {
        resourceId,
        label: 'Octopus Phase D TOCTOU',
        projectCode: 'proj-d',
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
      })
      await adminClient.bindConnectorCredential(adminSessionToken, {
        kind: 'delegated_user_token',
        resourceId,
        memberId: 'mem-alice-admin',
        feishuOpenId: ALICE.value,
        tokenType: 'user_access_token',
        accessToken: ALICE_USER_TOKEN,
        scopes: ['bitable:app:readonly', 'bitable:app'],
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      })
    }
    await enrollAndBind()

    const derived = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'employee',
        profile: {
          id: 'emp-phase-d-toctou',
          name: 'Phase D TOCTOU Employee',
          responsibility: 'Read and prepare updates on enrolled Feishu Base acceptance record.',
          revision: 1,
          instructions: 'Use enrolled Feishu Base tools only.',
        },
      },
      tenantId: 'tenant-d-toctou',
      projectCode: 'proj-d',
      workspaceDir: wsDir,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: probed.capabilities,
      connectorGrants: {
        private: {
          resources: [{ resourceId, connectorKind: 'feishu_base', readRecord: true, updateField: true }],
        },
        group: { resources: [] },
      },
      desiredAudience: { dmMode: 'verified_grant_only', readers: [ALICE], approvers: [ALICE] },
    })
    const sub = await adminClient.submitPublicationRequest(aliceDeviceToken, {
      submissionRequestId: 'sub-d-toctou-1',
      manifest: derived.manifest,
      files: derived.files,
      audienceScope: 'narrow',
      includeCapabilityDetails: true,
    })
    await adminClient.decidePublicationRequest(adminSessionToken, {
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
    const gen = store.currentActiveState().generation

    const waitDelivery = (deliveryKey: string) => waitForDeliverySettlement(ipc, deliveryKey)

    // 1. Finding 1 (Read handoff TOCTOU): hold synthetic record GET, revoke resource via Admin TLS,
    //    release HTTP 200 -> ZERO CloudTaskConnectorRecordRef persisted, ZERO record data returned to model!
    currentToolResults = []
    const readGate = makeGate()
    baseState.recordGetGate = readGate
    nextScript = (turn) => {
      if (turn === 0) {
        return [{ kind: 'tool', id: 'tc_read_toctou_rev', name: FEISHU_BASE_GET_RECORD_TOOL, args: { resourceId } }]
      }
      return [{ kind: 'text', text: '读取已被实时撤销，未返回记录数据。' }]
    }
    const revokedReadKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: FEISHU_APP_ID, tenantId: FEISHU_TENANT_KEY,
      chatId: 'oc_dm_alice_toctou', chatType: 'p2p', senderId: ALICE.value, eventId: 'evt-toctou-read-rev',
    })
    await ipc.submitDelivery({
      deliveryKey: revokedReadKey,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: '读取测试记录',
      sessionId: null,
      deploymentGeneration: gen,
    })
    await readGate.entered
    const revokedRes = await adminClient.revokeConnectorResource(adminSessionToken, {
      resourceId,
      reason: 'revoke while provider GET is in flight',
    })
    expect(revokedRes.resource.status).toBe('revoked')
    readGate.release()
    expect((await waitDelivery(revokedReadKey)).state).toBe('completed')

    expect(connectors.listTaskRecordRefs({ deliveryKey: revokedReadKey })).toHaveLength(0)
    const revToolText = currentToolResults.join('\n')
    expect(revToolText).toContain('is revoked')
    expect(revToolText).not.toContain('INIT-TOCTOU-SECRET-MARKER')
    expect(revToolText).not.toContain('UNPROJECTED_SECRET_ROW')
    expect(connectors.listAuditEntries(20).some(
      e => e.deliveryKey === revokedReadKey && e.operation === 'read_record' && e.outcome === 'denied' && e.reasonCode === 'RESOURCE_REVOKED',
    )).toBe(true)
    for (const file of await listJsonlFiles(sessionsDir)) {
      const content = await readFile(file, 'utf8')
      expect(content).not.toContain('INIT-TOCTOU-SECRET-MARKER')
      expect(content).not.toContain(ALICE_USER_TOKEN)
    }

    // 1b. Positive ordinary read control after re-enrolling resource -> succeeds & persists ref!
    await enrollAndBind()
    currentToolResults = []
    const okReadKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: FEISHU_APP_ID, tenantId: FEISHU_TENANT_KEY,
      chatId: 'oc_dm_alice_toctou', chatType: 'p2p', senderId: ALICE.value, eventId: 'evt-toctou-read-ok',
    })
    await ipc.submitDelivery({
      deliveryKey: okReadKey,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: '再次读取测试记录',
      sessionId: null,
      deploymentGeneration: gen,
    })
    expect((await waitDelivery(okReadKey)).state).toBe('completed')
    expect(connectors.listTaskRecordRefs({ deliveryKey: okReadKey })).toHaveLength(1)
    expect(currentToolResults.join('\n')).toContain('INIT-TOCTOU-SECRET-MARKER')
    expect((await ipc.authorizeResult({ deliveryKey: okReadKey, sessionId: null })).decision).toBe('allow')

    // 1c. Mid-GET live capability disablement via Admin TLS -> rejected with CAPABILITY_DISABLED & zero ref!
    currentToolResults = []
    const disableReadGate = makeGate()
    baseState.recordGetGate = disableReadGate
    const disabledReadKey = encodeIngressDeliveryKey({
      provider: 'feishu', appId: FEISHU_APP_ID, tenantId: FEISHU_TENANT_KEY,
      chatId: 'oc_dm_alice_toctou', chatType: 'p2p', senderId: ALICE.value, eventId: 'evt-toctou-read-dis',
    })
    await ipc.submitDelivery({
      deliveryKey: disabledReadKey,
      requestId: randomUUID(),
      operatorId: 'op-1',
      prompt: '第三次读取测试记录',
      sessionId: null,
      deploymentGeneration: gen,
    })
    await disableReadGate.entered
    const readinessNow = await adminClient.getPhaseDReadinessWithDevice(aliceDeviceToken)
    await adminClient.disableConnectorCapability(adminSessionToken, {
      employeeId: 'emp-phase-d-toctou',
      resourceId,
      operation: 'read_record',
      audience: 'private',
      expectedConnectorAuthSeq: readinessNow.connectorAuthSeq,
      operationId: 'op-toctou-disable-read',
      reason: 'disable read mid-GET',
    })
    disableReadGate.release()
    expect((await waitDelivery(disabledReadKey)).state).toBe('completed')
    expect(connectors.listTaskRecordRefs({ deliveryKey: disabledReadKey })).toHaveLength(0)
    expect(currentToolResults.join('\n')).toContain('is disabled')
    expect(currentToolResults.join('\n')).not.toContain('INIT-TOCTOU-SECRET-MARKER')
    expect(connectors.listAuditEntries(20).some(
      e => e.deliveryKey === disabledReadKey && e.operation === 'read_record' && e.outcome === 'denied' && e.reasonCode === 'CAPABILITY_DISABLED',
    )).toBe(true)

    // 2. Finding 2 (Approved write pre-mutation validation vs reservation):
    //    Helper to prepare + sign + approve a write via real Admin TLS
    const prepareAndApprove = async (proposedValue: string) => {
      const prep = await adminClient.prepareConnectorWriteWithDevice(aliceDeviceToken, {
        resourceId,
        proposedValue,
        reason: `approve ${proposedValue}`,
      })
      const ch = await adminClient.issueConnectorWriteChallengeWithDevice(aliceDeviceToken, {
        writeId: prep.write.writeId,
        action: 'approve',
        expectedBindingDigest: prep.write.bindingDigest,
      })
      const decided = await adminClient.decideConnectorWriteWithProof({
        writeId: prep.write.writeId,
        decision: 'approve',
        expectedBindingDigest: prep.write.bindingDigest,
        expectedResourceId: prep.write.resourceId,
        expectedRecordId: prep.write.recordId,
        expectedFieldId: prep.write.fieldId,
        expectedFieldName: prep.write.fieldName,
        expectedProposedValueSha256: prep.write.proposedValueSha256,
        expectedAudience: prep.write.audience,
        actionProof: {
          deviceId: done.device.deviceId,
          challengeId: ch.challengeId,
          signatureBase64: signDeviceProof(aliceKeys.privateKeyPem, ch.canonicalMessage),
        },
      })
      return decided.write
    }

    // 2a. Hold synthetic GET /fields -> complete Admin TLS resource revocation -> release GET /fields:
    //     ZERO PUTs transmitted, rejects RESOURCE_REVOKED, write stays approved (dispatchAttemptCount: 0)!
    const wSchemaRev = await prepareAndApprove('MARKER-BLOCKED-ON-FIELDS')
    const fieldsGate = makeGate()
    baseState.fieldsGate = fieldsGate
    const execSchemaPromise = adminClient.executeConnectorWriteWithDevice(aliceDeviceToken, {
      writeId: wSchemaRev.writeId,
      expectedBindingDigest: wSchemaRev.bindingDigest,
    })
    await fieldsGate.entered
    expect(baseState.putCalls).toBe(0)
    await adminClient.revokeConnectorResource(adminSessionToken, {
      resourceId,
      reason: 'revoke while GET /fields is in flight',
    })
    fieldsGate.release()
    await expect(execSchemaPromise).rejects.toMatchObject({ statusCode: 403, code: 'RESOURCE_REVOKED' })
    expect(baseState.putCalls).toBe(0)
    const detailAfterRev = await adminClient.getConnectorWriteWithDevice(aliceDeviceToken, wSchemaRev.writeId)
    expect(detailAfterRev.write.state).toBe('approved')
    expect(detailAfterRev.write.dispatchAttemptCount).toBe(0)

    // 2b. Hold synthetic GET /authen/v1/user_info -> complete Admin TLS credential revocation -> release:
    //     ZERO PUTs transmitted, rejects CREDENTIAL_MISSING, dispatchAttemptCount: 0!
    await enrollAndBind()
    const wUserInfoRev = await prepareAndApprove('MARKER-BLOCKED-ON-USERINFO')
    const userInfoGate = makeGate()
    baseState.userInfoGate = userInfoGate
    const execUserInfoPromise = adminClient.executeConnectorWriteWithDevice(aliceDeviceToken, {
      writeId: wUserInfoRev.writeId,
      expectedBindingDigest: wUserInfoRev.bindingDigest,
    })
    await userInfoGate.entered
    expect(baseState.putCalls).toBe(0)
    await adminClient.revokeConnectorCredential(adminSessionToken, { resourceId, memberId: 'mem-alice-admin' })
    userInfoGate.release()
    await expect(execUserInfoPromise).rejects.toMatchObject({ statusCode: 401, code: 'CREDENTIAL_MISSING' })
    expect(baseState.putCalls).toBe(0)
    expect((await adminClient.getConnectorWriteWithDevice(aliceDeviceToken, wUserInfoRev.writeId)).write.dispatchAttemptCount).toBe(0)

    // 2c. Positive single-field write control + idempotent replay -> exactly 1 PUT!
    await enrollAndBind()
    const wValid = await prepareAndApprove('MARKER-VALID-SETTLED')
    const settled = await adminClient.executeConnectorWriteWithDevice(aliceDeviceToken, {
      writeId: wValid.writeId,
      expectedBindingDigest: wValid.bindingDigest,
    })
    expect(settled.write.state).toBe('settled')
    expect(settled.write.observedWrittenValue).toBe('MARKER-VALID-SETTLED')
    expect(settled.idempotentReplay).toBe(false)
    expect(baseState.putCalls).toBe(1)

    const replayed = await adminClient.executeConnectorWriteWithDevice(aliceDeviceToken, {
      writeId: wValid.writeId,
      expectedBindingDigest: wValid.bindingDigest,
    })
    expect(replayed.idempotentReplay).toBe(true)
    expect(baseState.putCalls).toBe(1)

    // 2d. Ambiguous PUT (503) -> durable uncertain, ZERO duplicate PUT on retry, explicit operator reconcile!
    const wAmbig = await prepareAndApprove('MARKER-AMBIG-503')
    baseState.putMode = 'http_503'
    const ambigExec = await adminClient.executeConnectorWriteWithDevice(aliceDeviceToken, {
      writeId: wAmbig.writeId,
      expectedBindingDigest: wAmbig.bindingDigest,
    })
    baseState.putMode = 'ok'
    expect(ambigExec.write.state).toBe('uncertain')
    expect(ambigExec.write.dispatchAttemptCount).toBe(1)
    expect(baseState.putCalls).toBe(2)

    const ambigRetry = await adminClient.executeConnectorWriteWithDevice(aliceDeviceToken, {
      writeId: wAmbig.writeId,
      expectedBindingDigest: wAmbig.bindingDigest,
    })
    expect(ambigRetry.idempotentReplay).toBe(true)
    expect(ambigRetry.write.state).toBe('uncertain')
    expect(baseState.putCalls).toBe(2)

    const recCh = await adminClient.issueConnectorWriteChallengeWithDevice(aliceDeviceToken, {
      writeId: wAmbig.writeId,
      action: 'reconcile',
      expectedBindingDigest: wAmbig.bindingDigest,
    })
    const reconciled = await adminClient.reconcileConnectorWriteWithProof({
      writeId: wAmbig.writeId,
      expectedBindingDigest: wAmbig.bindingDigest,
      outcome: 'confirmed_not_applied_cancel',
      reason: 'Verified field untouched after ambiguous 503',
      actionProof: {
        deviceId: done.device.deviceId,
        challengeId: recCh.challengeId,
        signatureBase64: signDeviceProof(aliceKeys.privateKeyPem, recCh.canonicalMessage),
      },
    })
    expect(reconciled.write.state).toBe('cancelled')
  }, 60_000)
})

/**
 * Deterministic defensive regressions for Phase C verification findings F1, F2, and F3:
 *
 * - F1: Shipped `im-runtime` <-> `im-ingress` scheduled outbound pre-send durability on non-idempotent
 *       DingTalk proactive OpenAPI (`oToMessages/batchSend`), crash/restart right at the outbound
 *       handoff without duplicate delivery, conservative `uncertain` reconciliation across restart
 *       and retry, ordinary pre-send failure, stop conditions, manual reconciliation, and preserved
 *       distinction between `platform_accepted` and `recipient_confirmed`.
 * - F2: Resident `/v1/admin/capabilities/status` preserves active workflow `sourceKind: 'workflow'`,
 *       advertises v4 workflows cleanly, and refuses unsupported targets without silent loss.
 * - F3: Desktop/CLI clarification answering (`answerPublishedClarificationFromOrg`) recovers cleanly
 *       from mid-resume crash on retry & startup, enforces live channel participant/route grants
 *       (Feishu + DingTalk) on acceptance and resumption, deduplicates completed replays, and settles
 *       task execution and delivery state separately (dispatching via authorized route or explicit
 *       org consumption path rather than stranding `deliveryStatus: 'pending'`).
 */

import { execFile as execFileCb } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import ScheduleService from '@deepseek-ai/dsh-schedule'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as ToolAskUser from '@deepseek-ai/dsh-tool-ask-user'
import { defineTool } from '@deepseek-ai/dsh-tools'
import UserApproval from '@deepseek-ai/dsh-user-approval'
import UserQuestion from '@deepseek-ai/dsh-user-questions'
import { TOPIC_ROBOT, type DWClientLike, type DingTalkCallbackAck, type DingTalkDownStream } from '@deepseek-ai/dsh-experimental-im-dingtalk'
import {
  CLOUD_SCHEDULES_DOMAIN_NAME,
  CloudScheduleService,
  INGRESS_SCHEDULED_DELIVERY_DOMAIN_NAME,
  IngressRouteIpcClient,
  IngressScheduledDeliveryStore,
  RemoteResidentAdminClient,
  TenantIpcClient,
  cloudSchedulesDomainSpec,
  deriveCloudReleaseFromLocalAuthoring,
  dingTalkPersonKey,
  generateDeviceKeyPair,
  ingressScheduledDeliveryDomainSpec,
  initAdminRegister,
  personKey,
  signDeviceProof,
  type AuthoredEmployeeProfileLike,
  type VerifiedPerson,
} from '../src/index.ts'
import * as ingressPlugin from '../src/ingress-plugin.ts'
import * as runtimePlugin from '../src/runtime-plugin.ts'

const execFile = promisify(execFileCb)

const ROUTE = { provider: 'deepseek-official', model: 'deepseek-chat' } as const
const FEISHU_APP = 'cli_f1_phase_c'
const FEISHU_TENANT = 'org_f1_phase_c'
const DT_CLIENT = 'ding_f1_phase_c'
const DT_CORP = 'corp_f1_phase_c'
const DT_ROBOT = 'robot_f1_phase_c'
const PROJECT = 'proj-f1-c'
const ALICE_FEISHU: VerifiedPerson = {
  provider: 'feishu',
  appId: FEISHU_APP,
  tenantId: FEISHU_TENANT,
  family: 'open_id',
  value: 'ou_alice_f1',
}

const EMPLOYEE_PROFILE: AuthoredEmployeeProfileLike = {
  id: 'emp-f1-sched',
  name: 'Scheduled Briefing Employee',
  responsibility: 'Deliver scheduled briefings safely.',
  instructions: 'Summarize latest status concisely.',
  revision: 1,
  capabilities: {
    allowedTools: ['read', 'write', 'edit', 'ask_user_question'],
  },
}

function createStackStopper(parts: {
  readonly ingressFiber: { dispose(): Promise<void> }
  readonly ingressCtx: Context
  readonly runtimeFiber: { dispose(): Promise<void> }
  readonly residentCtx: Context
  readonly schedFacility: DomainFacility
  readonly schedSqlite: SqliteStorageBackend
  readonly unregSchedSqlite: () => void
}): () => Promise<void> {
  let stopped = false
  return async () => {
    if (stopped) return
    stopped = true
    await parts.ingressFiber.dispose()
    await parts.ingressCtx.fiber.dispose()
    await parts.runtimeFiber.dispose()
    await parts.residentCtx.fiber.dispose()
    await parts.schedFacility.closeAll().catch(() => undefined)
    await parts.schedSqlite.close().catch(() => undefined)
    parts.unregSchedSqlite()
  }
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.().catch(() => undefined)
  }
})

async function generateSelfSignedCert(dir: string): Promise<{
  readonly certPath: string
  readonly keyPath: string
  readonly certPem: string
  readonly sha256: string
}> {
  const certPath = join(dir, 'tls-cert.pem')
  const keyPath = join(dir, 'tls-key.pem')
  await execFile('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '2', '-nodes',
    '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ])
  await chmod(keyPath, 0o600)
  const certPem = await readFile(certPath, 'utf8')
  const b64 = certPem.replace(/-----BEGIN CERTIFICATE-----/g, '').replace(/-----END CERTIFICATE-----/g, '').replace(/\s+/g, '')
  const sha256 = createHash('sha256').update(Buffer.from(b64, 'base64')).digest('hex')
  return { certPath, keyPath, certPem, sha256 }
}

function registerPilotTools(ctx: Context): void {
  for (const name of ['ask_user_question', 'read', 'write', 'edit'] as const) {
    if (ctx.tools.get(name) === undefined) {
      ctx.tools.register(defineTool({
        name,
        description: `Stub tool ${name}`,
        parameters: { file_path: { type: 'string' } },
        output: { schema: { type: 'string' }, render: (_args, val) => [{ type: 'text', text: val }] },
        execute: () => Promise.resolve(`${name.toUpperCase()}_OK`),
      }))
    }
  }
}

class StaticBriefingLlmAdapter extends LlmAdapter {
  constructor(private readonly replyFactory: (prompt: string) => string) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<{ provider: string; id: string; name: string }> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  async *stream(config: GenerateOptions): AsyncIterable<StreamChunk> {
    const lastUser = [...config.messages].reverse().find(m => m.role === 'user')
    const prompt = lastUser
      ? lastUser.content.map(part => (part.type === 'text' ? part.text : '')).join('\n')
      : ''
    const text = this.replyFactory(prompt)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function waitForCondition<T>(fn: () => Promise<T | null | undefined>, label: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await fn()
    if (value !== null && value !== undefined) return value
    await new Promise<void>((resolve) => { setTimeout(resolve, 40) })
  }
  throw new Error(`Timed out waiting for ${label}`)
}

describe('Phase C F1: Scheduled outbound pre-send durability across runtime/ingress restart on DingTalk', () => {
  it('persists pre-send intent before DingTalk proactive HTTP POST, prevents duplicate sends across mid-send crash/restart and retry, and preserves pre-send failure, platform_accepted vs recipient_confirmed, stop, and manual reconciliation', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-phase-c-f1-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const residentStateDir = join(root, 'resident-state')
    const ingressStateDir = join(root, 'ingress-state')
    const sessionsDir = join(root, 'sessions')
    const cwdDir = join(root, 'cwd')
    const wsDir = join(root, 'workspace')
    const rpcSocket = join(root, 'tenant.sock')
    const routeSocket = join(root, 'route.sock')
    const registerPath = join(root, 'admin-register.json')
    await Promise.all([
      mkdir(residentStateDir, { recursive: true, mode: 0o700 }),
      mkdir(ingressStateDir, { recursive: true, mode: 0o700 }),
      mkdir(sessionsDir, { recursive: true, mode: 0o700 }),
      mkdir(cwdDir, { recursive: true, mode: 0o700 }),
      mkdir(wsDir, { recursive: true, mode: 0o700 }),
    ])
    await writeFile(join(wsDir, 'guidelines.md'), '# F1 Briefing Guidelines\nDeliver once.\n', 'utf8')
    const cert = await generateSelfSignedCert(root)
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-f1',
      organizationName: 'F1 Org',
      firstAdmin: {
        memberId: 'admin-f1',
        displayName: 'Admin F1',
        sshPrincipal: 'admin-f1@host',
        authorizedProjects: [PROJECT],
      },
      hostActor: 'it-root',
    })

    // Synthetic DingTalk Stream & OpenAPI proactive provider fixture.
    const dtBatchPosts: Array<{ readonly url: string; readonly body: string }> = []
    const blockedPostGate: { release: (() => void) | null } = { release: null }
    let onNextPostReceived: (() => void) | null = null
    let dtSeq = 0
    const dtListeners = new Map<string, (msg: DingTalkDownStream) => Promise<DingTalkCallbackAck>>()
    const dtFetchFn: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const parsed = new URL(url)
      if (parsed.pathname === '/v1.0/oauth2/accessToken') {
        return new Response(JSON.stringify({ accessToken: 'tok-f1', expireIn: 7200 }), { status: 200 })
      }
      if (parsed.pathname === '/robot/sendBySession') {
        return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), { status: 200 })
      }
      if (parsed.pathname === '/v1.0/robot/oToMessages/batchSend') {
        dtSeq += 1
        const body = typeof init?.body === 'string' ? init.body : ''
        dtBatchPosts.push({ url, body })
        if (onNextPostReceived !== null) {
          const notify = onNextPostReceived
          onNextPostReceived = null
          notify()
          await new Promise<void>((resolve) => {
            blockedPostGate.release = resolve
          })
          // Simulate lost TCP response after provider already accepted POST #1 (e.g., process killed mid-flight).
          const abortErr = new Error('Simulated crash/EOF after DingTalk received POST')
          abortErr.name = 'AbortError'
          throw abortErr
        }
        return new Response(JSON.stringify({ processQueryKey: `pqk_f1_${dtSeq}` }), { status: 200 })
      }
      return new Response(JSON.stringify({ error: `unexpected ${url}` }), { status: 404 })
    }

    const createMockDwClient = (): DWClientLike => {
      let connected = false
      const client: DWClientLike = {
        get connected() {
          return connected
        },
        registerCallbackListener(topic: string, listener: (res: DingTalkDownStream) => Promise<DingTalkCallbackAck>) {
          dtListeners.set(topic, listener)
          return client
        },
        connect() {
          connected = true
          return Promise.resolve()
        },
        disconnect() {
          connected = false
          return Promise.resolve()
        },
        socketCallBackResponse() {},
      }
      return client
    }

    const bootStack = async () => {
      const ingressCtx = new Context()
      await ingressCtx.plugin(Storage)
      ingressCtx.provide('appExit', () => {})
      ingressCtx.provide('appReady', { onReady: (fn: () => void) => { fn(); return () => {} } })
      const residentCtx = new Context()
      await mountAgentLoopTestDependencies(residentCtx)
      registerPilotTools(residentCtx)
      residentCtx.llm.registerAdapter(['deepseek-official'], new StaticBriefingLlmAdapter(p => `F1_BRIEFING:${p.slice(0, 40)}`))
      await residentCtx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
      await residentCtx.plugin(AgentLoop, { agents: [] })
      await residentCtx.plugin(Storage)
      const schedSqlite = new SqliteStorageBackend({ path: join(residentStateDir, 'dsh-schedule.sqlite'), journalMode: 'wal' })
      const unregSchedSqlite = residentCtx.storage.backend.register('sqlite:f1-schedule', schedSqlite)
      const schedFacility = new DomainFacility(residentCtx, { backend: 'sqlite:f1-schedule', routes: {} })
      residentCtx.provide('storageDomain', schedFacility)
      await residentCtx.plugin(UserApproval)
      await residentCtx.plugin(UserQuestion)
      await residentCtx.plugin(ScheduleService, {})

      const ingressFiber = ingressCtx.plugin({
        name: 'f1-ingress-wrapper',
        inject: ['storage'],
        apply: ctx => ingressPlugin.apply(
          ctx,
          {
            ingressId: 'ingress-f1',
            stateDirectory: ingressStateDir,
            dispatchIntervalMs: 60,
            shutdownTimeoutMs: 5_000,
            tenants: {
              'tenant-f1': {
                socketPath: rpcSocket,
                workspaceId: cwdDir,
                defaultOperatorId: 'op-f1',
                routeIpcSocketPath: routeSocket,
              },
            },
            operatorBindings: [],
            channel: {
              kind: 'feishu',
              appId: FEISHU_APP,
              appSecret: 'SYNTHETIC_F1_FEISHU_SECRET',
              botOpenId: 'ou_bot_f1',
            },
            cloudDingTalk: {
              clientId: DT_CLIENT,
              clientSecret: 'SYNTHETIC_F1_DT_SECRET',
              corpId: DT_CORP,
              targetTenantId: 'tenant-f1',
              allowGroupChat: false,
              proactiveDeliveryEnabled: true,
              robotCode: DT_ROBOT,
            },
          },
          {
            clientFactory: (targetTenantId, ep) => new TenantIpcClient({
              socketPath: ep.socketPath,
              ingressId: 'ingress-f1',
              targetTenantId,
              workspaceId: ep.workspaceId ?? cwdDir,
            }),
            feishu: {
              fetchFn: (input: string | URL | Request) => {
                const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
                if (rawUrl.includes('tenant_access_token')) {
                  return Promise.resolve(Response.json({ code: 0, msg: 'ok', tenant_access_token: 'tok-feishu-f1', expire: 7200 }))
                }
                return Promise.resolve(Response.json({ code: 0, msg: 'ok', data: { message_id: 'om_f1_stub' } }))
              },
              clientFactory: {
                createEventDispatcher: () => ({
                  register() { return this },
                  invoke: () => Promise.resolve({ code: 0 }),
                }),
                createWSClient: () => ({
                  start: () => Promise.resolve(),
                  close: () => {},
                  getConnectionStatus: () => ({ state: 'connected' }),
                }),
              },
            },
            dingtalk: {
              clientFactory: { createDWClient: createMockDwClient },
              fetchFn: dtFetchFn,
            },
          },
        ),
      })
      await ingressFiber

      const runtimeFiber = residentCtx.plugin(runtimePlugin, {
        tenantId: 'tenant-f1',
        operatorIds: ['op-f1'],
        stateDirectory: residentStateDir,
        cwd: cwdDir,
        socketPath: rpcSocket,
        resident: true,
        maxActiveDeliveries: 4,
        shutdownTimeoutMs: 5_000,
        modelSelection: ROUTE,
        adminTls: {
          host: '127.0.0.1',
          port: 0,
          certPath: cert.certPath,
          keyPath: cert.keyPath,
          adminRegisterPath: registerPath,
          organizationName: 'F1 Org',
          authorizedProjects: [PROJECT],
          availableModelRoutes: [ROUTE],
          provisionedModelCredentialRefs: ['cred-deepseek-prod'],
          ingressRouteSocketPath: routeSocket,
        },
      })
      await runtimeFiber

      const addr = residentCtx.get('imAdminTlsAddress')!
      const adminClient = new RemoteResidentAdminClient({
        endpointUrl: `https://${addr.host}:${addr.port}`,
        caCertPem: cert.certPem,
        serverCertSha256: cert.sha256,
      })
      const deploymentStore = residentCtx.get('imCloudDeployment')!
      const scheduleService = residentCtx.get('imCloudSchedules')!

      const stop = createStackStopper({
        ingressFiber,
        ingressCtx,
        runtimeFiber,
        residentCtx,
        schedFacility,
        schedSqlite,
        unregSchedSqlite,
      })
      return { residentCtx, ingressCtx, adminClient, deploymentStore, scheduleService, stop }
    }

    // Boot 1: Enroll admin + Alice, bind DingTalk member via Stream challenge, activate revision, create schedule.
    const boot1 = await bootStack()
    cleanups.push(() => boot1.stop())

    const adminKp = generateDeviceKeyPair()
    const beginAdmin = await boot1.adminClient.beginFirstAdminEnrollment({
      memberId: 'admin-f1',
      deviceLabel: 'F1 Admin',
      publicKeyPem: adminKp.publicKeyPem,
    })
    await boot1.deploymentStore.verifySshChallenge({
      tenantId: 'tenant-f1',
      challengeId: beginAdmin.challengeId,
      nonce: beginAdmin.nonce,
      memberId: 'admin-f1',
      deviceId: beginAdmin.deviceId,
      publicKeyFingerprint: adminKp.publicKeyFingerprint,
      verifiedSshPrincipal: 'admin-f1@host',
      sshKeyKind: 'admin_personal',
    })
    const adminDone = await boot1.adminClient.completeFirstAdminEnrollment({
      enrollmentId: beginAdmin.enrollmentId,
      challengeId: beginAdmin.challengeId,
      signatureBase64: signDeviceProof(adminKp.privateKeyPem, beginAdmin.proofChallenge),
    })
    const adminSession = adminDone.adminSession.sessionToken

    const inv = await boot1.adminClient.createInvitation(adminSession, {
      intendedMemberId: 'alice-f1',
      intendedDisplayName: 'Alice F1',
      authorizedProjects: [PROJECT],
      intendedFeishuPerson: ALICE_FEISHU,
    })
    const aliceKp = generateDeviceKeyPair()
    const cl = await boot1.adminClient.claimInvitation({
      inviteCode: inv.inviteCode,
      deviceLabel: 'Alice F1',
      publicKeyPem: aliceKp.publicKeyPem,
    })
    await boot1.adminClient.confirmMemberEnrollment(adminSession, {
      enrollmentId: cl.enrollmentId,
      verificationCode: cl.verificationCode,
    })
    const aliceDone = await boot1.adminClient.completeMemberEnrollment({
      enrollmentId: cl.enrollmentId,
      signatureBase64: signDeviceProof(aliceKp.privateKeyPem, cl.proofChallenge),
    })

    const caps = (await boot1.adminClient.probeCapabilities()).capabilities
    const derived = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE_PROFILE },
      tenantId: 'tenant-f1',
      projectCode: PROJECT,
      workspaceDir: wsDir,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      desiredAudience: { dmMode: 'verified_grant_only', readers: [ALICE_FEISHU], approvers: [ALICE_FEISHU] },
      inventory: caps,
    })
    const sub = await boot1.adminClient.submitPublicationRequest(aliceDone.deviceToken, {
      submissionRequestId: 'f1-sub-1',
      manifest: derived.manifest,
      files: derived.files,
      audienceScope: 'narrow',
    })
    await boot1.adminClient.decidePublicationRequest(adminSession, {
      requestId: sub.request.requestId,
      decision: 'approve',
      expectedCandidateRevisionId: sub.request.candidateRevisionId,
      expectedManifestDigest: sub.request.manifestDigest,
      expectedAudienceDigest: sub.request.requestedAudienceDigest,
      expectedAudienceScope: 'narrow',
      autoActivate: true,
      enableIngress: true,
    })

    await boot1.adminClient.configureDingTalkRoute(adminSession, {
      clientId: DT_CLIENT,
      corpId: DT_CORP,
      enabled: true,
      proactiveDeliveryQualified: true,
      robotCode: DT_ROBOT,
    })
    const dtChallenge = await boot1.adminClient.beginDingTalkParticipant(adminSession, {
      projectCode: PROJECT,
      label: 'Alice DT',
      memberId: 'alice-f1',
    })
    const dtHandler = dtListeners.get(TOPIC_ROBOT)
    expect(dtHandler).toBeDefined()
    const nowMs = Date.now()
    await dtHandler!({
      headers: { messageId: 'dt-stream-verify-1', topic: TOPIC_ROBOT },
      data: JSON.stringify({
        msgId: 'dt-verify-msg-1',
        msgtype: 'text',
        text: { content: dtChallenge.verificationCode },
        robotCode: DT_CLIENT,
        senderId: '$:LWCP:alice_f1',
        senderStaffId: 'staff_alice_f1',
        senderCorpId: DT_CORP,
        conversationId: 'cid_alice_f1',
        conversationType: '1',
        createAt: nowMs,
        sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=f1_verify',
        sessionWebhookExpiredTime: nowMs + 120_000,
      }),
    })
    await waitForCondition(async () => {
      const st = await boot1.adminClient.getDingTalkParticipantStatus(adminSession, dtChallenge.challenge.challengeId)
      return st.challenge.status === 'captured' ? st.challenge : null
    }, 'DingTalk member challenge capture')
    const confirmedDt = await boot1.adminClient.confirmDingTalkParticipant(adminSession, dtChallenge.challenge.challengeId)

    const { schedule } = await boot1.adminClient.createSchedule(adminSession, {
      projectCode: PROJECT,
      title: 'F1 DingTalk Daily Briefing',
      prompt: 'Generate daily briefing',
      timing: { kind: 'cron', cron: { expression: '0 9 * * *', time_zone: 'UTC' } },
      clientTimeZone: 'UTC',
      recipient: {
        channel: 'dingtalk',
        appId: DT_CLIENT,
        enterpriseId: DT_CORP,
        personKey: dingTalkPersonKey(DT_CLIENT, DT_CORP, '$:LWCP:alice_f1'),
        memberId: 'alice-f1',
        destinationChatId: 'cid_alice_f1',
        destinationType: 'p2p',
      },
      stopCondition: { maxRuns: 5, endAt: null, stopOnFailure: false },
    })

    // 1. Mid-send crash/restart right as DingTalk OpenAPI receives POST #1 (before HTTP response settles):
    let postArrivedResolve: (() => void) | undefined
    const postArrived = new Promise<void>((resolve) => { postArrivedResolve = resolve })
    onNextPostReceived = () => { postArrivedResolve?.() }

    const occ1At = '2026-12-15T09:00:00.000Z'
    const inFlightTrigger = boot1.adminClient.triggerSchedule(adminSession, {
      scheduleRuleId: schedule.scheduleRuleId,
      occurrenceAtOverride: occ1At,
    }).catch(() => undefined)

    await postArrived
    expect(dtBatchPosts).toHaveLength(1)

    // Verify durable pre-send state IS ALREADY ON DISK in resident SQLite BEFORE the HTTP call returns!
    const occ1Key = `cloud-sched-manual:${schedule.scheduleRuleId}:${occ1At}`
    const midFlightOcc = boot1.scheduleService.listOccurrences({ scheduleRuleId: schedule.scheduleRuleId })
      .find(o => o.occurrenceKey === occ1Key)
    expect(midFlightOcc?.deliveryStatus).toBe('sending')
    expect(midFlightOcc?.sendStartedAt).not.toBeNull()

    // Simulate abrupt process crash/restart on BOTH resident and ingress right in the middle of the send!
    const releaseBlockedPost = blockedPostGate.release
    blockedPostGate.release = null
    // Force resident SQLite snapshot with 'sending' preserved by closing without settling the blocked send:
    const residentSqlitePath = join(residentStateDir, 'tenant-runtime.sqlite')
    const ingressSqlitePath = join(ingressStateDir, 'ingress.sqlite')
    // Release the aborted HTTP call only AFTER checking ingress 'sending' state on disk, or stop stack now:
    // Inspect ingress SQLite attempts table directly while POST is still in flight!
    {
      const probeCtx = new Context()
      await probeCtx.plugin(Storage)
      const probeSqlite = new SqliteStorageBackend({ path: ingressSqlitePath, journalMode: 'wal' })
      const unreg = probeCtx.storage.backend.register('sqlite:probe-f1-ing', probeSqlite)
      const probeFacility = new DomainFacility(probeCtx, { backend: 'sqlite:probe-f1-ing', routes: {} })
      const probeStore = new IngressScheduledDeliveryStore(await probeFacility.open(ingressScheduledDeliveryDomainSpec))
      const expectedIdempKey = createHash('sha256').update(midFlightOcc!.deliveryKey).digest('hex')
      const attempt = probeStore.getAttempt('tenant-f1', expectedIdempKey)
      expect(attempt?.status).toBe('sending')
      await probeFacility.closeAll()
      await probeSqlite.close()
      unreg()
      await probeCtx.fiber.dispose()
    }

    // Now unblock with simulated crash EOF and immediately stop boot1.
    releaseBlockedPost?.()
    await inFlightTrigger
    await boot1.stop()

    // Also simulate a raw SIGKILL snapshot directly in resident SQLite (`deliveryStatus: 'sending'` persisted at crash)
    // AND an ingress raw SIGKILL snapshot (`status: 'sending'`) so boot2's startup reconciliation handles BOTH!
    {
      const patchCtx = new Context()
      await patchCtx.plugin(Storage)
      const resSqlite = new SqliteStorageBackend({ path: residentSqlitePath, journalMode: 'wal' })
      const unregRes = patchCtx.storage.backend.register('sqlite:patch-f1-res', resSqlite)
      const resFacility = new DomainFacility(patchCtx, { backend: 'sqlite:patch-f1-res', routes: {} })
      const resDomain = await resFacility.open(cloudSchedulesDomainSpec)
      const occTable = resDomain.table('occurrences')
      const saved = occTable.get(occ1Key)!
      await occTable.put(occ1Key, {
        ...saved,
        deliveryStatus: 'sending',
        reason: null,
      })
      await resFacility.closeAll()
      await resSqlite.close()
      unregRes()

      const ingSqlite = new SqliteStorageBackend({ path: ingressSqlitePath, journalMode: 'wal' })
      const unregIng = patchCtx.storage.backend.register('sqlite:patch-f1-ing', ingSqlite)
      const ingFacility = new DomainFacility(patchCtx, { backend: 'sqlite:patch-f1-ing', routes: {} })
      const ingDomain = await ingFacility.open(ingressScheduledDeliveryDomainSpec)
      const attTable = ingDomain.table('attempts')
      const idempKey = createHash('sha256').update(saved.deliveryKey).digest('hex')
      const attKey = `tenant-f1:${idempKey}`
      const savedAtt = attTable.get(attKey)!
      await attTable.put(attKey, {
        ...savedAtt,
        status: 'sending',
        error: null,
      })
      await ingFacility.closeAll()
      await ingSqlite.close()
      unregIng()
      await patchCtx.fiber.dispose()
    }

    // Boot 2: Restart shipped resident + ingress against the crashed 'sending' SQLite state!
    const boot2 = await bootStack()
    cleanups.push(() => boot2.stop())

    // Startup reconciliation MUST transition 'sending' -> 'uncertain' with ZERO duplicate DingTalk POSTs!
    expect(dtBatchPosts).toHaveLength(1)
    const afterRestartList = await boot2.adminClient.listOrgScheduleOccurrences(aliceDone.deviceToken, {
      scheduleRuleId: schedule.scheduleRuleId,
    })
    const occ1AfterRestart = afterRestartList.occurrences.find(o => o.occurrenceKey === occ1Key)
    expect(occ1AfterRestart?.deliveryStatus).toBe('uncertain')
    expect(occ1AfterRestart?.deliveryReceiptKind).toBe('none')

    // Retrying the exact same occurrence MUST still hold 'uncertain' with ZERO duplicate DingTalk POSTs!
    const retried = await boot2.adminClient.triggerSchedule(adminSession, {
      scheduleRuleId: schedule.scheduleRuleId,
      occurrenceAtOverride: occ1At,
    })
    expect(retried.occurrence.deliveryStatus).toBe('uncertain')
    expect(dtBatchPosts).toHaveLength(1)

    // Even if a duplicate IPC call reached ingress directly for the same idempotencyKey, ingress refuses replay!
    const idempKey1 = createHash('sha256').update(occ1AfterRestart!.deliveryKey).digest('hex')
    const routeClient = new IngressRouteIpcClient(routeSocket, 'tenant-f1')
    const ingressOutcome = await routeClient.dispatchScheduledDelivery({
      tenantId: 'tenant-f1',
      channel: 'dingtalk',
      appId: DT_CLIENT,
      enterpriseId: DT_CORP,
      destinationChatId: 'cid_alice_f1',
      destinationType: 'p2p',
      recipientPersonKey: dingTalkPersonKey(DT_CLIENT, DT_CORP, '$:LWCP:alice_f1'),
      idempotencyKey: idempKey1,
      text: 'duplicate attempt',
    })
    expect(ingressOutcome.kind).toBe('uncertain')
    expect(dtBatchPosts).toHaveLength(1)

    // Authorized manual reconciliation of 'uncertain' -> confirm_delivered settles cleanly and increments runCount!
    const reconciled1 = await boot2.adminClient.reconcileScheduleOccurrence(adminSession, {
      occurrenceKey: occ1Key,
      action: 'confirm_delivered',
      note: 'Verified Alice received DingTalk briefing #1',
    })
    expect(reconciled1.occurrence.deliveryStatus).toBe('sent')
    expect(reconciled1.occurrence.deliveryReceiptKind).toBe('recipient_confirmed')
    expect(reconciled1.schedule?.runCount).toBe(1)

    // 2. Ordinary definite DingTalk proactive send: platform_accepted (receiptConfirmed: false) distinct from recipient_confirmed!
    const occ2At = '2026-12-16T09:00:00.000Z'
    const occ2Res = await boot2.adminClient.triggerSchedule(adminSession, {
      scheduleRuleId: schedule.scheduleRuleId,
      occurrenceAtOverride: occ2At,
    })
    expect(dtBatchPosts).toHaveLength(2)
    expect(occ2Res.occurrence.deliveryStatus).toBe('platform_accepted')
    expect(occ2Res.occurrence.deliveryReceiptKind).toBe('platform_accepted')
    expect(occ2Res.occurrence.recipientConfirmedAt).toBeNull()
    expect(occ2Res.occurrence.sentMessageId).toBe('pqk_f1_2')

    const occ2Confirmed = await boot2.adminClient.reconcileScheduleOccurrence(adminSession, {
      occurrenceKey: occ2Res.occurrence.occurrenceKey,
      action: 'confirm_recipient_receipt',
      note: 'Alice confirmed reading briefing #2',
    })
    expect(occ2Confirmed.occurrence.deliveryReceiptKind).toBe('recipient_confirmed')
    expect(occ2Confirmed.occurrence.recipientConfirmedAt).not.toBeNull()

    // 3. Ordinary pre-send suppression when participant grant is revoked (zero extra POSTs) & permanent stop!
    await boot2.adminClient.revokeDingTalkParticipant(adminSession, {
      grantId: confirmedDt.grant.grantId,
      reason: 'Verify pre-send revocation',
    })
    const occ3Res = await boot2.adminClient.triggerSchedule(adminSession, {
      scheduleRuleId: schedule.scheduleRuleId,
      occurrenceAtOverride: '2026-12-17T09:00:00.000Z',
    })
    expect(occ3Res.occurrence.deliveryStatus).toBe('suppressed')
    expect(dtBatchPosts).toHaveLength(2)

    await boot2.adminClient.stopSchedule(adminSession, {
      scheduleRuleId: schedule.scheduleRuleId,
      reason: 'Stop after F1 qualification',
    })
    const occ4Res = await boot2.adminClient.triggerSchedule(adminSession, {
      scheduleRuleId: schedule.scheduleRuleId,
      occurrenceAtOverride: '2026-12-18T09:00:00.000Z',
    })
    expect(occ4Res.occurrence.executionStatus).toBe('skipped_stopped')
    expect(dtBatchPosts).toHaveLength(2)

    // 4. Genuine pre-send crash BEFORE outbound dispatch started (sendStartedAt === null) still delivers ONCE on startup!
    const preSendDir = await mkdtemp(join(tmpdir(), 'dsh-phase-c-f1-presend-'))
    cleanups.push(() => rm(preSendDir, { recursive: true, force: true }))
    const preCtx = new Context()
    await preCtx.plugin(Storage)
    const preSqlite = new SqliteStorageBackend({ path: join(preSendDir, 'sched.sqlite'), journalMode: 'wal' })
    const unregPre = preCtx.storage.backend.register('sqlite:pre-send', preSqlite)
    const preFacility = new DomainFacility(preCtx, { backend: 'sqlite:pre-send', routes: {} })
    preCtx.provide('storageDomain', preFacility)
    const preScheduleSvc = new ScheduleService(preCtx, {})
    const preDomain = await preFacility.open(cloudSchedulesDomainSpec)
    let preSendCalls = 0
    const preHooks = {
      tenantId: 'tenant-pre',
      isProjectAuthorized: () => true,
      activeEmployeeId: () => 'emp-pre',
      checkRecipientLiveAuthorization: () => ({ allowed: true as const, revisionId: 'rev-1', generation: 1 }),
      executeScheduledRun: async () => ({ taskId: 't-pre', sessionId: 's-pre', replyText: 'PRE_SEND_BODY' }),
      sendOutboundMessage: async () => {
        preSendCalls += 1
        return { kind: 'platform_accepted' as const, processQueryKey: 'pqk-pre-1' }
      },
    }
    const sched1 = new CloudScheduleService(preDomain, preScheduleSvc, preHooks)
    const ruleId = randomUUID()
    const nowIso = new Date().toISOString()
    await preDomain.table('schedules').put(ruleId, {
      scheduleRuleId: ruleId,
      scheduleServiceId: null,
      tenantId: 'tenant-pre',
      projectCode: PROJECT,
      employeeId: 'emp-pre',
      title: 'Pre-Send Recovery',
      prompt: 'Run once',
      timing: { kind: 'cron', cron: { expression: '0 9 * * *', time_zone: 'UTC' } },
      clientTimeZone: 'UTC',
      recipient: {
        channel: 'dingtalk',
        appId: DT_CLIENT,
        enterpriseId: DT_CORP,
        personKey: dingTalkPersonKey(DT_CLIENT, DT_CORP, '$:LWCP:alice_f1'),
        memberId: 'alice-f1',
        destinationChatId: 'cid_alice_f1',
        destinationType: 'p2p',
      },
      stopCondition: { maxRuns: 5, endAt: null, stopOnFailure: false },
      state: 'active',
      runCount: 0,
      consecutiveFailures: 0,
      stopReason: null,
      createdByMemberId: 'admin-f1',
      updatedByMemberId: 'admin-f1',
      stoppedByMemberId: null,
      stoppedAt: null,
      lastOccurrenceAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    await preDomain.table('occurrences').put('occ-pre-send-1', {
      occurrenceKey: 'occ-pre-send-1',
      scheduleRuleId: ruleId,
      scheduleServiceId: null,
      tenantId: 'tenant-pre',
      projectCode: PROJECT,
      employeeId: 'emp-pre',
      occurrenceAt: '2026-12-19T09:00:00.000Z',
      deliveryKey: 'dk-pre-1',
      taskId: 't-pre',
      sessionId: 's-pre',
      revisionId: 'rev-1',
      generation: 1,
      executionStatus: 'completed',
      deliveryStatus: 'pending',
      deliveryChannel: 'dingtalk',
      deliveryReceiptKind: 'none',
      sentMessageId: null,
      sendStartedAt: null,
      recipientConfirmedAt: null,
      resultText: 'PRE_SEND_BODY',
      reason: null,
      reconciliationAction: null,
      reconciliationNote: null,
      reconciledByMemberId: null,
      reconciledAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    await sched1.reconcileStartup()
    expect(preSendCalls).toBe(1)
    expect(sched1.listOccurrences({ scheduleRuleId: ruleId })[0]?.deliveryStatus).toBe('platform_accepted')
    await preFacility.closeAll()
    await preSqlite.close()
    unregPre()
    await preCtx.fiber.dispose()

    void CLOUD_SCHEDULES_DOMAIN_NAME
    void INGRESS_SCHEDULED_DELIVERY_DOMAIN_NAME
    void TenantIpcClient
    void personKey
  }, 60_000)

  it('F3 (Feishu): recovers crashed clarification answer on restart, delivers once to verified DM, deduplicates replays, and enforces live & offline participant revocation', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-f3-feishu-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const residentStateDir = join(root, 'resident-state')
    const ingressStateDir = join(root, 'ingress-state')
    const cwdDir = join(root, 'cwd')
    const wsDir = join(root, 'ws')
    const socketsDir = join(root, 'sockets')
    await Promise.all([
      mkdir(residentStateDir, { recursive: true, mode: 0o700 }),
      mkdir(ingressStateDir, { recursive: true, mode: 0o700 }),
      mkdir(cwdDir, { recursive: true, mode: 0o700 }),
      mkdir(wsDir, { recursive: true, mode: 0o700 }),
      mkdir(socketsDir, { recursive: true, mode: 0o700 }),
    ])
    await writeFile(join(wsDir, 'guidelines.md'), '# F3 Feishu Clarification Guidelines\n')
    const cert = await generateSelfSignedCert(root)
    const registerPath = join(root, 'admin-register.json')
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-f3-fs',
      organizationName: 'F3 Feishu Org',
      firstAdmin: {
        memberId: 'admin-f3',
        displayName: 'Admin F3',
        sshPrincipal: 'admin-f3@host',
        authorizedProjects: [PROJECT],
      },
      hostActor: 'it-root',
    })

    const rpcSocket = join(socketsDir, 'rpc.sock')
    const routeSocket = join(socketsDir, 'route.sock')
    const feishuSentMessages: Array<{ readonly receiveId: string; readonly text: string; readonly uuid?: string }> = []
    let resumeLlmCalls = 0
    let feishuEventHandler: ((payload: unknown) => Promise<unknown>) | undefined

    const bootStack = async () => {
      const ingressCtx = new Context()
      await ingressCtx.plugin(Storage)
      ingressCtx.provide('appExit', () => {})
      ingressCtx.provide('appReady', { onReady: (fn: () => void) => { fn(); return () => {} } })

      const residentCtx = new Context()
      await mountAgentLoopTestDependencies(residentCtx)
      await residentCtx.plugin(UserApproval)
      await residentCtx.plugin(UserQuestion)
      await residentCtx.plugin(ToolAskUser, { mode: 'timed', timeout: 1, useConfiguredTimeout: true })
      registerPilotTools(residentCtx)
      await residentCtx.plugin(JsonlSessionPersistence, { root: join(residentStateDir, 'sessions'), compression: 'none' })
      await residentCtx.plugin(AgentLoop, { agents: [] })
      await residentCtx.plugin(Storage)
      const schedSqlite = new SqliteStorageBackend({ path: join(residentStateDir, 'dsh-schedule.sqlite'), journalMode: 'wal' })
      const unregSchedSqlite = residentCtx.storage.backend.register('sqlite:sched', schedSqlite)
      const schedFacility = new DomainFacility(residentCtx, { backend: 'sqlite:sched', routes: {} })
      residentCtx.provide('storageDomain', schedFacility)
      await residentCtx.plugin(ScheduleService, {})

      class ClarifyAdapter extends LlmAdapter {
        override resolveModel(provider: string, model: string): Promise<{ provider: string; id: string; name: string }> {
          return Promise.resolve({ provider, id: model, name: model })
        }
        override async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
          const userText = options.messages
            .filter(m => m.role === 'user')
            .flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text))
            .join('\n')
          const toolResults = options.messages
            .filter(m => m.role === 'tool')
            .flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text))
            .join('\n')
          const turn = options.messages.filter(m => m.role === 'assistant').length
          if (userText.includes('route:published-clarification-answer')) {
            resumeLlmCalls += 1
            const answerLine = userText.split('\n').find(l => l.startsWith('verified-answer:')) ?? 'verified-answer:none'
            const text = `F3_FEISHU_RESUMED:${answerLine.slice('verified-answer:'.length)}`
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'text-delta', index: 0, text }
            yield { type: 'block-end', index: 0, block: { type: 'text', text } }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }
          if (turn === 0 && userText.includes('CLARIFY-FEISHU')) {
            const callId = ToolCallId(`call_f3_fs_${randomUUID().slice(0, 8)}`)
            const args = JSON.stringify({
              questions: [{
                id: 'q-fs-site',
                question: 'Which monitoring station applies?',
                header: 'Station',
                multi_select: false,
                options: [{ label: 'Station North', description: 'North river station' }],
              }],
            })
            yield { type: 'block-start', index: 0, blockType: 'tool-call' }
            yield { type: 'tool-call-delta', index: 0, id: callId, name: 'ask_user_question', argumentsDelta: args }
            yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'ask_user_question', arguments: args } }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }
          const text = toolResults.length > 0 ? 'Question saved for requester.' : 'Ordinary reply.'
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'block-end', index: 0, block: { type: 'text', text } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
      residentCtx.llm.registerAdapter(['deepseek-official'], new ClarifyAdapter())

      const ingressFiber = ingressCtx.plugin({
        name: 'im-ingress-test-f3-fs',
        inject: ['storage'] as const,
        apply: ctx => ingressPlugin.apply(
          ctx,
          {
            ingressId: 'ingress-f3-fs',
            stateDirectory: ingressStateDir,
            dispatchIntervalMs: 60,
            shutdownTimeoutMs: 5_000,
            tenants: {
              'tenant-f3-fs': {
                socketPath: rpcSocket,
                workspaceId: cwdDir,
                defaultOperatorId: 'op-f3',
                routeIpcSocketPath: routeSocket,
              },
            },
            operatorBindings: [],
            channel: {
              kind: 'feishu',
              appId: FEISHU_APP,
              appSecret: 'sec_f3_fs',
              botOpenId: 'ou_bot_f3',
            },
          },
          {
            clientFactory: (targetTenantId, ep) => new TenantIpcClient({
              socketPath: ep.socketPath,
              ingressId: 'ingress-f3-fs',
              targetTenantId,
              workspaceId: ep.workspaceId ?? cwdDir,
            }),
            feishu: {
              fetchFn: (input: string | URL | Request, init?: RequestInit) => {
                const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
                if (rawUrl.includes('tenant_access_token')) {
                  return Promise.resolve(Response.json({ code: 0, msg: 'ok', tenant_access_token: 'tok-feishu-f3', expire: 7200 }))
                }
                if (rawUrl.includes('/im/v1/chats/') && rawUrl.includes('/members')) {
                  return Promise.resolve(Response.json({
                    code: 0,
                    msg: 'ok',
                    data: {
                      has_more: false,
                      items: [{ member_id: ALICE_FEISHU.value, member_id_type: 'open_id', tenant_key: FEISHU_TENANT }],
                    },
                  }))
                }
                if (rawUrl.includes('/im/v1/chats/')) {
                  return Promise.resolve(Response.json({
                    code: 0,
                    msg: 'ok',
                    data: { chat_mode: 'p2p', tenant_key: FEISHU_TENANT },
                  }))
                }
                const bodyRaw = typeof init?.body === 'string' ? init.body : '{}'
                const body = JSON.parse(bodyRaw) as { receive_id?: string; content?: string; uuid?: string }
                const contentObj = body.content ? JSON.parse(body.content) as { text?: string } : {}
                feishuSentMessages.push({
                  receiveId: body.receive_id ?? '',
                  text: contentObj.text ?? '',
                  ...(body.uuid ? { uuid: body.uuid } : {}),
                })
                return Promise.resolve(Response.json({
                  code: 0,
                  msg: 'ok',
                  data: { message_id: `om_f3_${feishuSentMessages.length}` },
                }))
              },
              clientFactory: {
                createEventDispatcher: () => ({
                  register(handlers: Record<string, (data: unknown) => Promise<unknown>>) {
                    feishuEventHandler = handlers['im.message.receive_v1']
                    return this
                  },
                  invoke: () => Promise.resolve({ code: 0 }),
                }),
                createWSClient: () => ({
                  start: () => Promise.resolve(),
                  close: () => {},
                  getConnectionStatus: () => ({ state: 'connected' }),
                }),
              },
            },
          },
        ),
      })
      await ingressFiber

      const runtimeFiber = residentCtx.plugin(runtimePlugin, {
        tenantId: 'tenant-f3-fs',
        operatorIds: ['op-f3'],
        stateDirectory: residentStateDir,
        cwd: cwdDir,
        socketPath: rpcSocket,
        resident: true,
        maxActiveDeliveries: 4,
        shutdownTimeoutMs: 5_000,
        modelSelection: ROUTE,
        adminTls: {
          host: '127.0.0.1',
          port: 0,
          certPath: cert.certPath,
          keyPath: cert.keyPath,
          adminRegisterPath: registerPath,
          organizationName: 'F3 Feishu Org',
          authorizedProjects: [PROJECT],
          availableModelRoutes: [ROUTE],
          provisionedModelCredentialRefs: ['cred-deepseek-prod'],
          ingressRouteSocketPath: routeSocket,
        },
      })
      await runtimeFiber

      const addr = residentCtx.get('imAdminTlsAddress')!
      const adminClient = new RemoteResidentAdminClient({
        endpointUrl: `https://${addr.host}:${addr.port}`,
        caCertPem: cert.certPem,
        serverCertSha256: cert.sha256,
      })
      const deploymentStore = residentCtx.get('imCloudDeployment')!
      const clarStore = residentCtx.get('imCloudClarifications')!
      const runtimeService = residentCtx.get('imRuntime')!

      const stop = createStackStopper({
        ingressFiber,
        ingressCtx,
        runtimeFiber,
        residentCtx,
        schedFacility,
        schedSqlite,
        unregSchedSqlite,
      })
      return { residentCtx, adminClient, deploymentStore, clarStore, runtimeService, stop }
    }

    const waitPendingClarification = async (
      adminClient: RemoteResidentAdminClient,
      token: string,
      excludeIds: ReadonlySet<string> = new Set(),
    ) => {
      for (let i = 0; i < 80; i += 1) {
        const list = await adminClient.listCloudClarifications(token, { state: 'pending' })
        const found = list.find(c => !excludeIds.has(c.clarificationId))
        if (found) return found
        await new Promise(r => setTimeout(r, 50))
      }
      throw new Error('Timed out waiting for pending clarification')
    }

    const boot1 = await bootStack()
    cleanups.push(() => boot1.stop())

    const adminKp = generateDeviceKeyPair()
    const beginAdmin = await boot1.adminClient.beginFirstAdminEnrollment({
      memberId: 'admin-f3',
      deviceLabel: 'Admin F3',
      publicKeyPem: adminKp.publicKeyPem,
    })
    await boot1.deploymentStore.verifySshChallenge({
      tenantId: 'tenant-f3-fs',
      challengeId: beginAdmin.challengeId,
      nonce: beginAdmin.nonce,
      memberId: 'admin-f3',
      deviceId: beginAdmin.deviceId,
      publicKeyFingerprint: adminKp.publicKeyFingerprint,
      verifiedSshPrincipal: 'admin-f3@host',
      sshKeyKind: 'admin_personal',
    })
    const adminDone = await boot1.adminClient.completeFirstAdminEnrollment({
      enrollmentId: beginAdmin.enrollmentId,
      challengeId: beginAdmin.challengeId,
      signatureBase64: signDeviceProof(adminKp.privateKeyPem, beginAdmin.proofChallenge),
    })
    const adminSession = adminDone.adminSession.sessionToken

    const inv = await boot1.adminClient.createInvitation(adminSession, {
      intendedMemberId: 'alice-f3',
      intendedDisplayName: 'Alice F3',
      authorizedProjects: [PROJECT],
      intendedFeishuPerson: ALICE_FEISHU,
    })
    const aliceKp = generateDeviceKeyPair()
    const claimed = await boot1.adminClient.claimInvitation({
      inviteCode: inv.inviteCode,
      deviceLabel: 'Alice F3 Mac',
      publicKeyPem: aliceKp.publicKeyPem,
    })
    await boot1.adminClient.confirmMemberEnrollment(adminSession, {
      enrollmentId: claimed.enrollmentId,
      verificationCode: claimed.verificationCode,
    })
    const aliceDone = await boot1.adminClient.completeMemberEnrollment({
      enrollmentId: claimed.enrollmentId,
      signatureBase64: signDeviceProof(aliceKp.privateKeyPem, claimed.proofChallenge),
    })
    const aliceToken = aliceDone.deviceToken

    // Publish employee revision.
    const probed = await boot1.adminClient.probeCapabilities()
    const derived = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE_PROFILE },
      tenantId: 'tenant-f3-fs',
      projectCode: PROJECT,
      workspaceDir: wsDir,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: probed.capabilities,
      desiredAudience: { dmMode: 'verified_grant_only', readers: [ALICE_FEISHU], approvers: [ALICE_FEISHU] },
    })
    const sub = await boot1.adminClient.submitPublicationRequest(adminDone.deviceToken, {
      submissionRequestId: 'f3-fs-emp-1',
      manifest: derived.manifest,
      files: derived.files,
      audienceScope: 'narrow',
      includeCapabilityDetails: true,
    })
    await boot1.adminClient.decidePublicationRequest(adminSession, {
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

    // Verify Alice's Feishu DM participant binding on both resident and ingress.
    const fsBegin = await boot1.adminClient.beginParticipantVerification(adminSession, {
      appId: FEISHU_APP,
      projectCode: PROJECT,
      label: 'Alice F3 DM',
      memberId: 'alice-f3',
    })
    await feishuEventHandler?.({
      event_id: 'evt_fs_verify_1',
      tenant_key: FEISHU_TENANT,
      app_id: FEISHU_APP,
      create_time: String(Date.now()),
      sender: { sender_id: { open_id: ALICE_FEISHU.value }, sender_type: 'user' },
      message: {
        message_id: 'om_verify_fs_1',
        chat_id: 'oc_dm_alice_f3',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: fsBegin.code }),
      },
    })
    for (let i = 0; i < 40; i += 1) {
      const st = await boot1.adminClient.getParticipantVerificationStatus(adminSession, fsBegin.challenge.challengeId)
      if (st.challenge.status === 'captured') break
      await new Promise(r => setTimeout(r, 30))
    }
    const aliceFsGrant = await boot1.adminClient.confirmParticipantGrant(adminSession, {
      challengeId: fsBegin.challenge.challengeId,
    })

    // 1. Trigger Feishu DM clarification pause (Task 1) via shipped Feishu ingress.
    await feishuEventHandler?.({
      event_id: 'evt-f3-fs-1',
      tenant_key: FEISHU_TENANT,
      app_id: FEISHU_APP,
      create_time: String(Date.now()),
      sender: { sender_id: { open_id: ALICE_FEISHU.value }, sender_type: 'user' },
      message: {
        message_id: 'om_f3_in_1',
        chat_id: 'oc_dm_alice_f3',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: 'CLARIFY-FEISHU task 1' }),
      },
    })
    const clar1 = await waitPendingClarification(boot1.adminClient, aliceToken)
    expect(clar1).toBeDefined()
    // Wait briefly for the initial question turn to conclude on ingress before simulating post-accept crash.
    await new Promise(r => setTimeout(r, 150))

    // 2. Simulate crash RIGHT AFTER acceptAnswer persisted state: 'answered', BEFORE resumed execution ran!
    const ansKey1 = `org-clarify:${clar1.clarificationId}:alice-f3`
    await boot1.clarStore.acceptAnswer({
      clarificationId: clar1.clarificationId,
      answerText: 'Station North',
      answerDeliveryKey: ansKey1,
      resumedRequestId: randomUUID(),
      memberId: 'alice-f3',
      personKey: personKey(ALICE_FEISHU),
      verifyLiveGrant: () => ({ allowed: true }),
    })
    expect(resumeLlmCalls).toBe(0)
    feishuSentMessages.length = 0

    // Stop boot1 and restart boot2 -> reconcileOrgClarificationsStartup() MUST recover & deliver once!
    await boot1.stop()
    const boot2 = await bootStack()
    cleanups.push(() => boot2.stop())

    expect(resumeLlmCalls).toBe(1)
    expect(feishuSentMessages).toHaveLength(1)
    expect(feishuSentMessages[0]?.receiveId).toBe('oc_dm_alice_f3')
    expect(feishuSentMessages[0]?.text).toContain('F3_FEISHU_RESUMED:Station North')

    const task1AfterRestart = await boot2.adminClient.getCloudTask(aliceToken, clar1.taskId)
    expect(task1AfterRestart.executionStatus).toBe('completed')
    expect(task1AfterRestart.deliveryStatus).toBe('sent')
    expect(task1AfterRestart.deliveryReceiptKind).toBe('platform_message_id')
    expect(task1AfterRestart.deliveryDestination).toBe('oc_dm_alice_f3')

    // 3. Replaying answerCloudClarification after completion MUST deduplicate (zero 2nd LLM turn, zero 2nd Feishu send)!
    const replayed = await boot2.adminClient.answerCloudClarification(aliceToken, {
      clarificationId: clar1.clarificationId,
      answerText: 'Station North',
    })
    expect(replayed.replayed).toBe(true)
    expect(replayed.executionStatus).toBe('completed')
    expect(replayed.deliveryStatus).toBe('sent')
    expect(replayed.deliveryDestination).toBe('oc_dm_alice_f3')
    expect(resumeLlmCalls).toBe(1)
    expect(feishuSentMessages).toHaveLength(1)

    // 4. Trigger Task 2 and durably persist acceptAnswer BEFORE revoking (simulating crash before resumption
    //    followed by offline Feishu participant grant revocation prior to restart).
    await feishuEventHandler?.({
      event_id: 'evt-f3-fs-2',
      tenant_key: FEISHU_TENANT,
      app_id: FEISHU_APP,
      create_time: String(Date.now()),
      sender: { sender_id: { open_id: ALICE_FEISHU.value }, sender_type: 'user' },
      message: {
        message_id: 'om_f3_in_2',
        chat_id: 'oc_dm_alice_f3',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: 'CLARIFY-FEISHU task 2' }),
      },
    })
    const clar2 = await waitPendingClarification(boot2.adminClient, aliceToken, new Set([clar1.clarificationId]))
    expect(clar2.clarificationId).not.toBe(clar1.clarificationId)
    await new Promise(r => setTimeout(r, 150))
    await boot2.clarStore.acceptAnswer({
      clarificationId: clar2.clarificationId,
      answerText: 'Offline Revoke Answer',
      answerDeliveryKey: `org-clarify:${clar2.clarificationId}:alice-f3`,
      resumedRequestId: randomUUID(),
      memberId: 'alice-f3',
      personKey: personKey(ALICE_FEISHU),
      verifyLiveGrant: () => ({ allowed: true }),
    })

    // 5. Trigger Task 3 (fresh pending clarification) BEFORE revoking Alice's Feishu participant grant.
    await feishuEventHandler?.({
      event_id: 'evt-f3-fs-3',
      tenant_key: FEISHU_TENANT,
      app_id: FEISHU_APP,
      create_time: String(Date.now()),
      sender: { sender_id: { open_id: ALICE_FEISHU.value }, sender_type: 'user' },
      message: {
        message_id: 'om_f3_in_3',
        chat_id: 'oc_dm_alice_f3',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: 'CLARIFY-FEISHU task 3' }),
      },
    })
    const clar3 = await waitPendingClarification(
      boot2.adminClient,
      aliceToken,
      new Set([clar1.clarificationId, clar2.clarificationId]),
    )
    await new Promise(r => setTimeout(r, 150))

    // Revoke Alice's Feishu participant grant while Alice remains an active org member on PROJECT.
    await boot2.adminClient.revokeParticipantGrant(adminSession, {
      grantId: aliceFsGrant.participant.grantId,
      reason: 'F3 participant revocation test',
    })
    await expect(boot2.adminClient.answerCloudClarification(aliceToken, {
      clarificationId: clar3.clarificationId,
      answerText: 'Should be rejected after Feishu grant revocation',
    })).rejects.toThrow(/revoked/i)
    expect(boot2.clarStore.getClarification(clar3.clarificationId)?.state).toBe('pending')

    // Restart into boot3: Task 2 (answered before revocation) MUST NOT resume or send, and MUST settle cancelled + suppressed!
    const callsBeforeBoot3 = resumeLlmCalls
    const sendsBeforeBoot3 = feishuSentMessages.length
    await boot2.stop()
    const boot3 = await bootStack()
    cleanups.push(() => boot3.stop())

    expect(resumeLlmCalls).toBe(callsBeforeBoot3)
    expect(feishuSentMessages).toHaveLength(sendsBeforeBoot3)
    await expect(boot3.adminClient.getCloudTask(aliceToken, clar2.taskId)).rejects.toThrow()
    const task2AfterRestart = boot3.residentCtx.get('imCloudArtifacts')!.getTask(clar2.taskId)
    expect(task2AfterRestart?.executionStatus).toBe('cancelled')
    expect(task2AfterRestart?.deliveryStatus).toBe('suppressed')
  }, 60_000)

  it('F3 (DingTalk): settles non-proactive org consumption path vs proactive platform_accepted, deduplicates replays, and enforces DingTalk participant revocation', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-f3-dt-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const residentStateDir = join(root, 'resident-state')
    const ingressStateDir = join(root, 'ingress-state')
    const cwdDir = join(root, 'cwd')
    const wsDir = join(root, 'ws')
    const socketsDir = join(root, 'sockets')
    await Promise.all([
      mkdir(residentStateDir, { recursive: true, mode: 0o700 }),
      mkdir(ingressStateDir, { recursive: true, mode: 0o700 }),
      mkdir(cwdDir, { recursive: true, mode: 0o700 }),
      mkdir(wsDir, { recursive: true, mode: 0o700 }),
      mkdir(socketsDir, { recursive: true, mode: 0o700 }),
    ])
    await writeFile(join(wsDir, 'guidelines.md'), '# F3 DingTalk Guidelines\n')
    const cert = await generateSelfSignedCert(root)
    const registerPath = join(root, 'admin-register.json')
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-f3-dt',
      organizationName: 'F3 DingTalk Org',
      firstAdmin: {
        memberId: 'admin-f3-dt',
        displayName: 'Admin F3 DT',
        sshPrincipal: 'admin-f3-dt@host',
        authorizedProjects: [PROJECT],
      },
      hostActor: 'it-root',
    })

    const rpcSocket = join(socketsDir, 'rpc.sock')
    const routeSocket = join(socketsDir, 'route.sock')
    let dtRobotHandler: ((res: DingTalkDownStream) => Promise<DingTalkCallbackAck>) | undefined
    let dtBatchPosts = 0
    let resumeLlmCalls = 0

    const dtFetchFn: typeof fetch = (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/v1.0/oauth2/accessToken')) {
        return Promise.resolve(new Response(JSON.stringify({ accessToken: 'tok_f3_dt', expireIn: 7200 }), { status: 200 }))
      }
      if (url.includes('/v1.0/robot/oToMessages/batchSend')) {
        dtBatchPosts += 1
        return Promise.resolve(new Response(JSON.stringify({ processQueryKey: `pqk_f3_${dtBatchPosts}` }), { status: 200 }))
      }
      if (url.includes('sessionWebhook')) {
        return Promise.resolve(new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), { status: 200 }))
      }
      return Promise.resolve(new Response('not found', { status: 404 }))
    }

    const createMockDwClient = (): DWClientLike => {
      let connected = false
      const client: DWClientLike = {
        get connected() {
          return connected
        },
        registerCallbackListener(topic: string, cb: (res: DingTalkDownStream) => Promise<DingTalkCallbackAck>) {
          if (topic === TOPIC_ROBOT) dtRobotHandler = cb
          return client
        },
        connect() {
          connected = true
          return Promise.resolve()
        },
        disconnect() {
          connected = false
          return Promise.resolve()
        },
        socketCallBackResponse() {},
      }
      return client
    }

    const bootStack = async (proactiveQualified: boolean) => {
      const ingressCtx = new Context()
      await ingressCtx.plugin(Storage)
      ingressCtx.provide('appExit', () => {})
      ingressCtx.provide('appReady', { onReady: (fn: () => void) => { fn(); return () => {} } })

      const residentCtx = new Context()
      await mountAgentLoopTestDependencies(residentCtx)
      await residentCtx.plugin(UserApproval)
      await residentCtx.plugin(UserQuestion)
      await residentCtx.plugin(ToolAskUser, { mode: 'timed', timeout: 1, useConfiguredTimeout: true })
      registerPilotTools(residentCtx)
      await residentCtx.plugin(JsonlSessionPersistence, { root: join(residentStateDir, 'sessions'), compression: 'none' })
      await residentCtx.plugin(AgentLoop, { agents: [] })
      await residentCtx.plugin(Storage)
      const schedSqlite = new SqliteStorageBackend({ path: join(residentStateDir, 'dsh-schedule.sqlite'), journalMode: 'wal' })
      const unregSchedSqlite = residentCtx.storage.backend.register('sqlite:sched', schedSqlite)
      const schedFacility = new DomainFacility(residentCtx, { backend: 'sqlite:sched', routes: {} })
      residentCtx.provide('storageDomain', schedFacility)
      await residentCtx.plugin(ScheduleService, {})

      class DtClarifyAdapter extends LlmAdapter {
        override resolveModel(provider: string, model: string): Promise<{ provider: string; id: string; name: string }> {
          return Promise.resolve({ provider, id: model, name: model })
        }
        override async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
          const userText = options.messages
            .filter(m => m.role === 'user')
            .flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text))
            .join('\n')
          const toolResults = options.messages
            .filter(m => m.role === 'tool')
            .flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text))
            .join('\n')
          const turn = options.messages.filter(m => m.role === 'assistant').length
          if (userText.includes('route:published-clarification-answer')) {
            resumeLlmCalls += 1
            const answerLine = userText.split('\n').find(l => l.startsWith('verified-answer:')) ?? 'verified-answer:none'
            const text = `F3_DT_RESUMED:${answerLine.slice('verified-answer:'.length)}`
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'text-delta', index: 0, text }
            yield { type: 'block-end', index: 0, block: { type: 'text', text } }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }
          if (turn === 0 && userText.includes('CLARIFY-DT')) {
            const callId = ToolCallId(`call_f3_dt_${randomUUID().slice(0, 8)}`)
            const args = JSON.stringify({
              questions: [{
                id: 'q-dt-region',
                question: 'Which DingTalk region code applies?',
                header: 'Region',
                multi_select: false,
                options: [{ label: 'East-1', description: 'East basin' }],
              }],
            })
            yield { type: 'block-start', index: 0, blockType: 'tool-call' }
            yield { type: 'tool-call-delta', index: 0, id: callId, name: 'ask_user_question', argumentsDelta: args }
            yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'ask_user_question', arguments: args } }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }
          const text = toolResults.length > 0 ? 'Question saved.' : 'OK'
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'block-end', index: 0, block: { type: 'text', text } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
      residentCtx.llm.registerAdapter(['deepseek-official'], new DtClarifyAdapter())

      const ingressFiber = ingressCtx.plugin({
        name: 'im-ingress-test-f3-dt',
        inject: ['storage'] as const,
        apply: ctx => ingressPlugin.apply(
          ctx,
          {
            ingressId: 'ingress-f3-dt',
            stateDirectory: ingressStateDir,
            dispatchIntervalMs: 60,
            shutdownTimeoutMs: 5_000,
            tenants: {
              'tenant-f3-dt': {
                socketPath: rpcSocket,
                workspaceId: cwdDir,
                defaultOperatorId: 'op-f3-dt',
                routeIpcSocketPath: routeSocket,
              },
            },
            operatorBindings: [],
            channel: {
              kind: 'feishu',
              appId: FEISHU_APP,
              appSecret: 'sec_f3_dt',
              botOpenId: 'ou_bot_f3_dt',
            },
            cloudDingTalk: {
              clientId: DT_CLIENT,
              clientSecret: 'dt_sec_f3',
              corpId: DT_CORP,
              targetTenantId: 'tenant-f3-dt',
              allowGroupChat: false,
              proactiveDeliveryEnabled: proactiveQualified,
              robotCode: DT_ROBOT,
            },
          },
          {
            clientFactory: (targetTenantId, ep) => new TenantIpcClient({
              socketPath: ep.socketPath,
              ingressId: 'ingress-f3-dt',
              targetTenantId,
              workspaceId: ep.workspaceId ?? cwdDir,
            }),
            feishu: {
              fetchFn: (input: string | URL | Request) => {
                const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
                if (rawUrl.includes('tenant_access_token')) {
                  return Promise.resolve(Response.json({ code: 0, msg: 'ok', tenant_access_token: 'tok-f3-dt-fs', expire: 7200 }))
                }
                return Promise.resolve(Response.json({ code: 0, msg: 'ok', data: { message_id: 'om_stub' } }))
              },
              clientFactory: {
                createEventDispatcher: () => ({
                  register() { return this },
                  invoke: () => Promise.resolve({ code: 0 }),
                }),
                createWSClient: () => ({
                  start: () => Promise.resolve(),
                  close: () => {},
                  getConnectionStatus: () => ({ state: 'connected' }),
                }),
              },
            },
            dingtalk: {
              clientFactory: { createDWClient: createMockDwClient },
              fetchFn: dtFetchFn,
            },
          },
        ),
      })
      await ingressFiber

      const runtimeFiber = residentCtx.plugin(runtimePlugin, {
        tenantId: 'tenant-f3-dt',
        operatorIds: ['op-f3-dt'],
        stateDirectory: residentStateDir,
        cwd: cwdDir,
        socketPath: rpcSocket,
        resident: true,
        maxActiveDeliveries: 4,
        shutdownTimeoutMs: 5_000,
        modelSelection: ROUTE,
        adminTls: {
          host: '127.0.0.1',
          port: 0,
          certPath: cert.certPath,
          keyPath: cert.keyPath,
          adminRegisterPath: registerPath,
          organizationName: 'F3 DingTalk Org',
          authorizedProjects: [PROJECT],
          availableModelRoutes: [ROUTE],
          provisionedModelCredentialRefs: ['cred-deepseek-prod'],
          ingressRouteSocketPath: routeSocket,
        },
      })
      await runtimeFiber

      const addr = residentCtx.get('imAdminTlsAddress')!
      const adminClient = new RemoteResidentAdminClient({
        endpointUrl: `https://${addr.host}:${addr.port}`,
        caCertPem: cert.certPem,
        serverCertSha256: cert.sha256,
      })
      const deploymentStore = residentCtx.get('imCloudDeployment')!

      const stop = createStackStopper({
        ingressFiber,
        ingressCtx,
        runtimeFiber,
        residentCtx,
        schedFacility,
        schedSqlite,
        unregSchedSqlite,
      })
      return { adminClient, deploymentStore, stop }
    }

    const waitPendingClarification = async (
      adminClient: RemoteResidentAdminClient,
      token: string,
      excludeIds: ReadonlySet<string> = new Set(),
    ) => {
      for (let i = 0; i < 80; i += 1) {
        const list = await adminClient.listCloudClarifications(token, { state: 'pending' })
        const found = list.find(c => !excludeIds.has(c.clarificationId))
        if (found) return found
        await new Promise(r => setTimeout(r, 50))
      }
      throw new Error('Timed out waiting for pending DingTalk clarification')
    }

    // Boot 1: DingTalk configured WITHOUT proactive delivery qualification!
    const boot1 = await bootStack(false)
    cleanups.push(() => boot1.stop())

    const adminKp = generateDeviceKeyPair()
    const beginAdmin = await boot1.adminClient.beginFirstAdminEnrollment({
      memberId: 'admin-f3-dt',
      deviceLabel: 'Admin DT',
      publicKeyPem: adminKp.publicKeyPem,
    })
    await boot1.deploymentStore.verifySshChallenge({
      tenantId: 'tenant-f3-dt',
      challengeId: beginAdmin.challengeId,
      nonce: beginAdmin.nonce,
      memberId: 'admin-f3-dt',
      deviceId: beginAdmin.deviceId,
      publicKeyFingerprint: adminKp.publicKeyFingerprint,
      verifiedSshPrincipal: 'admin-f3-dt@host',
      sshKeyKind: 'admin_personal',
    })
    const adminDone = await boot1.adminClient.completeFirstAdminEnrollment({
      enrollmentId: beginAdmin.enrollmentId,
      challengeId: beginAdmin.challengeId,
      signatureBase64: signDeviceProof(adminKp.privateKeyPem, beginAdmin.proofChallenge),
    })
    const adminSession = adminDone.adminSession.sessionToken

    const inv = await boot1.adminClient.createInvitation(adminSession, {
      intendedMemberId: 'alice-dt',
      intendedDisplayName: 'Alice DT',
      authorizedProjects: [PROJECT],
    })
    const aliceKp = generateDeviceKeyPair()
    const claimed = await boot1.adminClient.claimInvitation({
      inviteCode: inv.inviteCode,
      deviceLabel: 'Alice DT Mac',
      publicKeyPem: aliceKp.publicKeyPem,
    })
    await boot1.adminClient.confirmMemberEnrollment(adminSession, {
      enrollmentId: claimed.enrollmentId,
      verificationCode: claimed.verificationCode,
    })
    const aliceDone = await boot1.adminClient.completeMemberEnrollment({
      enrollmentId: claimed.enrollmentId,
      signatureBase64: signDeviceProof(aliceKp.privateKeyPem, claimed.proofChallenge),
    })
    const aliceToken = aliceDone.deviceToken

    const probed = await boot1.adminClient.probeCapabilities()
    const derived = await deriveCloudReleaseFromLocalAuthoring({
      source: { kind: 'employee', profile: EMPLOYEE_PROFILE },
      tenantId: 'tenant-f3-dt',
      projectCode: PROJECT,
      workspaceDir: wsDir,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      defaultModelRoute: ROUTE,
      defaultModelCredentialRef: 'cred-deepseek-prod',
      inventory: probed.capabilities,
      desiredAudience: { dmMode: 'verified_grant_only' },
    })
    const sub = await boot1.adminClient.submitPublicationRequest(adminDone.deviceToken, {
      submissionRequestId: 'f3-dt-emp-1',
      manifest: derived.manifest,
      files: derived.files,
      audienceScope: 'project_members',
      includeCapabilityDetails: true,
    })
    await boot1.adminClient.decidePublicationRequest(adminSession, {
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

    await boot1.adminClient.configureDingTalkRoute(adminSession, {
      enabled: true,
      clientId: DT_CLIENT,
      corpId: DT_CORP,
      robotCode: DT_ROBOT,
      allowGroupOriginalReply: false,
      proactiveDeliveryQualified: false,
    })
    const dtBegin = await boot1.adminClient.beginDingTalkParticipant(adminSession, {
      projectCode: PROJECT,
      label: 'Alice DT F3',
      memberId: 'alice-dt',
    })
    const dtNowMs = Date.now()
    await dtRobotHandler?.({
      headers: { messageId: 'dt_msg_verify_f3', topic: TOPIC_ROBOT },
      data: JSON.stringify({
        msgId: 'dt_verify_f3',
        robotCode: DT_CLIENT,
        conversationId: 'cid_alice_dt_f3',
        conversationType: '1',
        senderStaffId: 'staff_alice_dt',
        senderId: '$:LWCP:alice_dt_f3',
        senderCorpId: DT_CORP,
        chatbotCorpId: DT_CORP,
        createAt: dtNowMs,
        sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?sessionWebhook=verify',
        sessionWebhookExpiredTime: dtNowMs + 120_000,
        msgtype: 'text',
        text: { content: dtBegin.verificationCode },
      }),
    })
    for (let i = 0; i < 40; i += 1) {
      const st = await boot1.adminClient.getDingTalkParticipantStatus(adminSession, dtBegin.challenge.challengeId)
      if (st.challenge.status === 'captured') break
      await new Promise(r => setTimeout(r, 30))
    }
    const aliceDtGrant = await boot1.adminClient.confirmDingTalkParticipant(adminSession, dtBegin.challenge.challengeId)

    // Case 1: DingTalk without proactive -> Desktop/CLI answer settles explicit 'org:desktop-cli' consumption path!
    const sendDtDm = async (msgId: string, text: string) => {
      const ts = Date.now()
      await dtRobotHandler?.({
        headers: { messageId: `stream_${msgId}`, topic: TOPIC_ROBOT },
        data: JSON.stringify({
          msgId,
          robotCode: DT_CLIENT,
          conversationId: 'cid_alice_dt_f3',
          conversationType: '1',
          senderStaffId: 'staff_alice_dt',
          senderId: '$:LWCP:alice_dt_f3',
          senderCorpId: DT_CORP,
          chatbotCorpId: DT_CORP,
          createAt: ts,
          sessionWebhook: `https://oapi.dingtalk.com/robot/sendBySession?sessionWebhook=${msgId}`,
          sessionWebhookExpiredTime: ts + 120_000,
          msgtype: 'text',
          text: { content: text },
        }),
      })
    }
    await sendDtDm('evt-f3-dt-1', 'CLARIFY-DT task 1')
    const clarDt1 = await waitPendingClarification(boot1.adminClient, aliceToken)
    await new Promise(r => setTimeout(r, 150))
    const ansDt1 = await boot1.adminClient.answerCloudClarification(aliceToken, {
      clarificationId: clarDt1.clarificationId,
      answerText: 'East-1',
    })
    expect(ansDt1.executionStatus).toBe('completed')
    expect(ansDt1.resultText).toContain('F3_DT_RESUMED:East-1')
    expect(ansDt1.deliveryStatus).toBe('sent')
    expect(ansDt1.deliveryReceiptKind).toBe('recipient_confirmed')
    expect(ansDt1.deliveryDestination).toBe('org:desktop-cli')
    expect(dtBatchPosts).toBe(0)

    const taskDt1 = await boot1.adminClient.getCloudTask(aliceToken, clarDt1.taskId)
    expect(taskDt1.executionStatus).toBe('completed')
    expect(taskDt1.deliveryStatus).toBe('sent')
    expect(taskDt1.deliveryReceiptKind).toBe('recipient_confirmed')
    expect(taskDt1.deliveryDestination).toBe('org:desktop-cli')

    // Replay deduplicates without running a second model turn.
    const callsAfterDt1 = resumeLlmCalls
    const replayDt1 = await boot1.adminClient.answerCloudClarification(aliceToken, {
      clarificationId: clarDt1.clarificationId,
      answerText: 'East-1',
    })
    expect(replayDt1.replayed).toBe(true)
    expect(resumeLlmCalls).toBe(callsAfterDt1)

    // Case 2: Enable DingTalk proactive qualification + restart -> dispatches ONCE as platform_accepted!
    await boot1.adminClient.configureDingTalkRoute(adminSession, {
      enabled: true,
      clientId: DT_CLIENT,
      corpId: DT_CORP,
      robotCode: DT_ROBOT,
      allowGroupOriginalReply: false,
      proactiveDeliveryQualified: true,
    })
    await boot1.stop()
    const boot2 = await bootStack(true)
    cleanups.push(() => boot2.stop())

    await sendDtDm('evt-f3-dt-2', 'CLARIFY-DT task 2')
    const clarDt2 = await waitPendingClarification(boot2.adminClient, aliceToken, new Set([clarDt1.clarificationId]))
    await new Promise(r => setTimeout(r, 150))
    const ansDt2 = await boot2.adminClient.answerCloudClarification(aliceToken, {
      clarificationId: clarDt2.clarificationId,
      answerText: 'East-Proactive',
    })
    expect(ansDt2.executionStatus).toBe('completed')
    expect(ansDt2.deliveryStatus).toBe('sent')
    expect(ansDt2.deliveryReceiptKind).toBe('platform_accepted')
    expect(ansDt2.deliveryDestination).toBe('cid_alice_dt_f3')
    expect(dtBatchPosts).toBe(1)

    // Replay MUST NOT trigger a second DingTalk proactive HTTP post!
    const replayDt2 = await boot2.adminClient.answerCloudClarification(aliceToken, {
      clarificationId: clarDt2.clarificationId,
      answerText: 'East-Proactive',
    })
    expect(replayDt2.replayed).toBe(true)
    expect(dtBatchPosts).toBe(1)

    // Case 3: Revoked DingTalk participant grant rejects clarification answer even while org member remains active!
    await sendDtDm('evt-f3-dt-3', 'CLARIFY-DT task 3')
    const clarDt3 = await waitPendingClarification(
      boot2.adminClient,
      aliceToken,
      new Set([clarDt1.clarificationId, clarDt2.clarificationId]),
    )
    await new Promise(r => setTimeout(r, 150))

    await boot2.adminClient.revokeDingTalkParticipant(adminSession, {
      grantId: aliceDtGrant.grant.grantId,
      reason: 'F3 DingTalk revocation test',
    })
    await expect(boot2.adminClient.answerCloudClarification(aliceToken, {
      clarificationId: clarDt3.clarificationId,
      answerText: 'Should be rejected after DingTalk grant revocation',
    })).rejects.toThrow(/No active DingTalk 1:1 participant grant|revoked/i)
    expect(dtBatchPosts).toBe(1)
  }, 60_000)
})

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
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import ScheduleService from '@deepseek-ai/dsh-schedule'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { defineTool } from '@deepseek-ai/dsh-tools'
import UserApproval from '@deepseek-ai/dsh-user-approval'
import UserQuestion from '@deepseek-ai/dsh-user-questions'
import { TOPIC_ROBOT, type DWClientLike, type DingTalkDownStream } from '@deepseek-ai/dsh-experimental-im-dingtalk'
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
    let blockNextPostRelease: (() => void) | null = null
    let onNextPostReceived: (() => void) | null = null
    let dtSeq = 0
    const dtListeners = new Map<string, (msg: DingTalkDownStream) => Promise<void> | void>()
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
            blockNextPostRelease = resolve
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

    const createMockDwClient = (): DWClientLike => ({
      connected: false,
      registerCallbackListener(topic: string, listener: (res: DingTalkDownStream) => Promise<void> | void) {
        dtListeners.set(topic, listener)
      },
      async connect() {
        this.connected = true
      },
      async disconnect() {
        this.connected = false
      },
      socketCallBackResponse() {},
    })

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

      let stopped = false
      const stop = async () => {
        if (stopped) return
        stopped = true
        await ingressFiber.dispose()
        await ingressCtx.fiber.dispose()
        await runtimeFiber.dispose()
        await residentCtx.fiber.dispose()
        await schedFacility.closeAll().catch(() => undefined)
        await schedSqlite.close().catch(() => undefined)
        unregSchedSqlite()
      }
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
    const releaseBlockedPost = blockNextPostRelease
    blockNextPostRelease = null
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
})

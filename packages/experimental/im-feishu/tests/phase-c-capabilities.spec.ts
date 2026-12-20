/**
 * Phase C end-to-end capability verification across synthetic multi-identity, dual-channel
 * (Feishu + DingTalk) local business workflow fixtures covering Capabilities 5, 6, 9, 10, and 12:
 * - Cap 5: Scoped continuation per (channel, app, enterprise, chat, user, employee), cross-revision
 *   material re-authorization, group-excludes-private-material, topic reset, and revoked recall.
 * - Cap 6: Durable saved follow-up clarifications surviving restart, exact-asker authorization,
 *   rejection of wrong/revoked users, idempotent answer handling, and separate execution/delivery state.
 * - Cap 9: Lifecycle-managed scheduler backed by `@deepseek-ai/dsh-schedule`, stop conditions
 *   (`maxRuns`, `endAt`, `stopOnFailure`), single-delivery idempotency across restart, permanent stop
 *   across restart, uncertain delivery held without auto-replay until operator reconciliation, and
 *   honest capability availability when unmounted vs mounted.
 * - Cap 10: Standing team scoped-tool fail-closed policy gate and versioned v4 declarative workflow
 *   (`qinghe-application-checklist@1.0.0`) manifest validation, checkpoint persistence, and mid-run revocation.
 * - Cap 12: Dual-channel Feishu + DingTalk parity (preserving Feishu unchanged), DingTalk Stream route
 *   configuration (no clientSecret persisted), challenge-bound member & group verification, live grants
 *   at admission/tool/delivery, wrong corp/app/conversation rejection, revocation across restart, opt-in
 *   group original-reply vs default private-DM mode (zero implicit permission expansion), expiring
 *   sessionWebhook vs separately qualified proactive delivery (`platform_accepted` distinct from
 *   `recipient_confirmed`), and honest pending/fallback representation for attachments & approval cards.
 * - Authenticated `dsh --profile octopus-cloud-cli` Phase C commands & exit-3 `CLI_ROLE_RESTRICTED` guard.
 */

import { execFile as execFileCb } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import ScheduleService, { ScheduleId, ScheduleInputError } from '@deepseek-ai/dsh-schedule'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import {
  CLOUD_ARTIFACTS_DOMAIN_NAME,
  CLOUD_CLARIFICATIONS_DOMAIN_NAME,
  CLOUD_CONVERSATIONS_DOMAIN_NAME,
  CLOUD_DEPLOYMENT_DOMAIN_NAME,
  CLOUD_DINGTALK_DOMAIN_NAME,
  CLOUD_RELEASE_MANIFEST_V4,
  CLOUD_SCHEDULES_DOMAIN_NAME,
  CloudArtifactStore,
  CloudClarificationStore,
  CloudConversationStore,
  CloudDeploymentStore,
  CloudDingTalkError,
  CloudDingTalkStore,
  CloudScheduleError,
  CloudScheduleService,
  IngressDeploymentRouteStore,
  IngressService,
  IngressStorage,
  RemoteResidentAdminClient,
  ResidentAdminTlsServer,
  SUPPORTED_CLOUD_WORKFLOWS,
  cloudArtifactsDomainSpec,
  cloudClarificationsDomainSpec,
  cloudConversationsDomainSpec,
  cloudDeploymentDomainSpec,
  cloudDingTalkDomainSpec,
  cloudSchedulesDomainSpec,
  createLinuxCapabilityInventory,
  deriveCloudReleaseFromLocalAuthoring,
  dingTalkPersonKey,
  encodeIngressDeliveryKey,
  encodeOperatorBindingKey,
  extractDingTalkGroupChallengeCode,
  extractDingTalkParticipantChallengeCode,
  generateDeviceKeyPair,
  ingressDomainSpec,
  ingressDeploymentRouteDomainSpec,
  initAdminRegister,
  isPersonalRecallRequest,
  isPublishedTopicReset,
  parseIngressDeliveryKey,
  personKey,
  signDeviceProof,
  type CloudPhaseCReadinessSnapshot,
  type CloudScheduleOutboundOutcome,
  type IngressDeliveryRecord,
  type VerifiedPerson,
} from '../src/index.ts'
import type { TenantDeliveryClient } from '../src/ingress.ts'

const execFile = promisify(execFileCb)
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
const CLI_BIN = join(REPO_ROOT, 'apps/cli/src/bin.ts')
const TSX_IMPORT = import.meta.resolve('tsx/esm')

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.useRealTimers()
  while (cleanups.length > 0) {
    await cleanups.pop()?.().catch(() => undefined)
  }
})

async function createSqliteStorage(dbPath: string): Promise<{ ctx: Context; domains: DomainFacility }> {
  const ctx = new Context()
  new Storage(ctx)
  const backend = new SqliteStorageBackend({ path: dbPath, journalMode: 'wal' })
  const unregisterBackend = ctx.storage.backend.register('sqlite:phase-c', backend)
  const domains = new DomainFacility(ctx, { backend: 'sqlite:phase-c', routes: {} })
  ctx.provide('storageDomain', domains)
  cleanups.push(async () => {
    unregisterBackend()
    await backend.close()
    await ctx.fiber.dispose()
  })
  return { ctx, domains }
}

function createMountedSchedulerShutdown(params: {
  readonly cloudSched: CloudScheduleService
  readonly ctx: Context
  readonly domains: DomainFacility
  readonly unregisterBackend: () => void
  readonly backend: SqliteStorageBackend
}): () => Promise<void> {
  let shutdownPromise: Promise<void> | undefined
  return (): Promise<void> => {
    shutdownPromise ??= (async () => {
      await params.cloudSched.close()
      await params.ctx.fiber.dispose()
      await params.domains.closeAll().catch(() => undefined)
      params.unregisterBackend()
      await params.backend.close()
    })()
    return shutdownPromise
  }
}

async function generateCert(dir: string): Promise<{ certPath: string; keyPath: string; certPem: string; sha256: string }> {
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

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

describe('Phase C Cap 5: Scoped conversation continuation, cross-revision re-auth, group isolation, reset, and recall', () => {
  it('isolates continuation per (channel, app, enterprise, chat, user, employee), re-authorizes material on new revision, excludes private turns in groups, resets topic, and blocks revoked recall', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-phase-c-cap5-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    const { domains } = await createSqliteStorage(join(dir, 'cap5.sqlite'))
    const convDomain = await domains.open(cloudConversationsDomainSpec)
    expect(convDomain.name).toBe(CLOUD_CONVERSATIONS_DOMAIN_NAME)
    const store = new CloudConversationStore(convDomain)

    const aliceFeishuScope = {
      channel: 'feishu' as const,
      appId: 'cli_app_feishu',
      enterpriseId: 'org_qinghe',
      chatId: 'oc_dm_alice',
      chatType: 'p2p' as const,
      personKey: 'feishu:cli_app_feishu:org_qinghe:open_id:ou_alice',
      employeeId: 'emp-qinghe-analyst',
    }
    const aliceDingTalkScope = {
      ...aliceFeishuScope,
      channel: 'dingtalk' as const,
      appId: 'ding_app_1',
      enterpriseId: 'corp_qinghe',
      chatId: 'cid_dm_alice',
      personKey: dingTalkPersonKey('ding_app_1', 'corp_qinghe', '$:LWCP:alice'),
    }
    const daveFeishuScope = {
      ...aliceFeishuScope,
      chatId: 'oc_dm_dave',
      personKey: 'feishu:cli_app_feishu:org_qinghe:open_id:ou_dave',
    }
    const groupScope = {
      ...aliceFeishuScope,
      chatId: 'oc_group_qinghe',
      chatType: 'group' as const,
    }

    // Record Alice turn on revision 1 citing both public.md and confidential.md
    await store.recordSettledTurn({
      deliveryKey: 'dk-alice-rev1-1',
      taskId: 'task-alice-rev1-1',
      sessionId: 'sess-alice-rev1-1',
      scope: aliceFeishuScope,
      projectCode: 'proj-qinghe',
      revisionId: 'rev-1',
      generation: 1,
      snapshotVersion: 'snap-1',
      topicEpoch: 0,
      question: '请根据项目方案和保密预算核对清河申请表',
      reply: '已完成核对，已引用 guidelines.md 与 secret-budget.md。',
      sourceRefs: ['guidelines.md', 'secret-budget.md'],
      sourceFileDigests: {
        'guidelines.md': sha256Hex('v1-guidelines'),
        'secret-budget.md': sha256Hex('v1-secret'),
      },
      hasPrivateMaterial: true,
      replyMessageId: 'om_reply_1',
    })

    // Record another turn on DingTalk and for Dave to assert strict cross-channel and cross-user isolation
    await store.recordSettledTurn({
      deliveryKey: 'dk-alice-dt-1',
      taskId: 'task-alice-dt-1',
      sessionId: 'sess-alice-dt-1',
      scope: aliceDingTalkScope,
      projectCode: 'proj-qinghe',
      revisionId: 'rev-1',
      generation: 1,
      snapshotVersion: 'snap-1',
      topicEpoch: 0,
      question: '钉钉私聊进展是什么',
      reply: '钉钉侧记录：本周完成第一批抽检。',
      sourceRefs: ['guidelines.md'],
      sourceFileDigests: { 'guidelines.md': sha256Hex('v1-guidelines') },
      hasPrivateMaterial: true,
    })

    await store.recordSettledTurn({
      deliveryKey: 'dk-dave-feishu-1',
      taskId: 'task-dave-feishu-1',
      sessionId: 'sess-dave-feishu-1',
      scope: daveFeishuScope,
      projectCode: 'proj-qinghe',
      revisionId: 'rev-1',
      generation: 1,
      snapshotVersion: 'snap-1',
      topicEpoch: 0,
      question: 'Dave 私人任务',
      reply: 'Dave 的私有回复，绝不能泄露给 Alice。',
      sourceRefs: [],
      sourceFileDigests: {},
      hasPrivateMaterial: true,
    })

    // 1. Cross-revision continuation on rev-2 where secret-budget.md is NO LONGER readable!
    const activeReadableDigests: Record<string, string> = {
      'guidelines.md': sha256Hex('v1-guidelines'),
    }
    const reauthorizeForRev2 = (turn: {
      readonly sourceRefs: readonly string[]
      readonly sourceFileDigests: Readonly<Record<string, string>>
    }) => {
      for (const ref of turn.sourceRefs) {
        if (activeReadableDigests[ref] === undefined || activeReadableDigests[ref] !== turn.sourceFileDigests[ref]) {
          return { allowed: false as const, reason: 'material_unavailable' as const }
        }
      }
      return { allowed: true as const }
    }

    // Record a second Alice turn on rev-1 referencing ONLY guidelines.md (remains readable on rev-2)
    await store.recordSettledTurn({
      deliveryKey: 'dk-alice-rev1-2',
      taskId: 'task-alice-rev1-2',
      sessionId: 'sess-alice-rev1-2',
      scope: aliceFeishuScope,
      projectCode: 'proj-qinghe',
      revisionId: 'rev-1',
      generation: 1,
      snapshotVersion: 'snap-1',
      topicEpoch: 0,
      question: '请根据 guidelines.md 说明清河申请流程',
      reply: '根据 guidelines.md，清河申请分三步审核。',
      sourceRefs: ['guidelines.md'],
      sourceFileDigests: {
        'guidelines.md': sha256Hex('v1-guidelines'),
      },
      hasPrivateMaterial: false,
      replyMessageId: 'om_reply_2',
    })

    const crossRev = store.selectContinuationTurns({
      scope: aliceFeishuScope,
      currentDeliveryKey: 'dk-alice-rev2-current',
      currentRevisionId: 'rev-2',
      reauthorizeTurn: reauthorizeForRev2,
    })
    // Turn 1 (which relied on removed secret-budget.md) is EXCLUDED on cross-revision re-auth;
    // Turn 2 (guidelines.md still readable with matching digest) is CARRIED FORWARD cleanly!
    expect(crossRev.turns.map(t => t.deliveryKey)).toEqual(['dk-alice-rev1-2'])
    expect(crossRev.excludedCrossRevisionCount).toBe(1)
    expect(crossRev.turns.some(t => t.reply.includes('Dave') || t.reply.includes('钉钉'))).toBe(false)

    // 2. Group thread continuation MUST exclude private material turns even when explicitly quoted
    await store.recordSettledTurn({
      deliveryKey: 'dk-group-priv',
      taskId: 'task-group-priv',
      sessionId: 'sess-group-priv',
      scope: groupScope,
      projectCode: 'proj-qinghe',
      revisionId: 'rev-2',
      generation: 2,
      snapshotVersion: 'snap-2',
      topicEpoch: 0,
      question: '群里问个问题',
      reply: '含私有资料的回复',
      sourceRefs: ['secret-budget.md'],
      sourceFileDigests: { 'secret-budget.md': sha256Hex('v1-secret') },
      hasPrivateMaterial: true,
      replyMessageId: 'om_grp_priv',
    })
    await store.recordSettledTurn({
      deliveryKey: 'dk-group-pub',
      taskId: 'task-group-pub',
      sessionId: 'sess-group-pub',
      scope: groupScope,
      projectCode: 'proj-qinghe',
      revisionId: 'rev-2',
      generation: 2,
      snapshotVersion: 'snap-2',
      topicEpoch: 0,
      question: '群公开进度是什么？',
      reply: '公开摘要：清河站点验收通过。',
      sourceRefs: ['guidelines.md'],
      sourceFileDigests: { 'guidelines.md': sha256Hex('v1-guidelines') },
      hasPrivateMaterial: false,
      replyMessageId: 'om_grp_pub',
    })
    const groupQuotedPriv = store.selectContinuationTurns({
      scope: groupScope,
      currentDeliveryKey: 'dk-group-next-1',
      currentRevisionId: 'rev-2',
      quotedMessageId: 'om_grp_priv',
      reauthorizeTurn: () => ({ allowed: true }),
    })
    expect(groupQuotedPriv.turns).toHaveLength(0)

    const groupQuotedPub = store.selectContinuationTurns({
      scope: groupScope,
      currentDeliveryKey: 'dk-group-next-2',
      currentRevisionId: 'rev-2',
      quotedMessageId: 'om_grp_pub',
      reauthorizeTurn: () => ({ allowed: true }),
    })
    expect(groupQuotedPub.turns.map(t => t.deliveryKey)).toEqual(['dk-group-pub'])

    // 3. Explicit topic reset clears prior continuation turns
    expect(isPublishedTopicReset('新话题')).toBe(true)
    expect(isPublishedTopicReset('/new')).toBe(true)
    expect(isPersonalRecallRequest('回忆一下上次清河申请流程')).toBe(true)
    const resetState = await store.resetTopic(aliceFeishuScope)
    expect(resetState.topicEpoch).toBe(1)
    const afterReset = store.selectContinuationTurns({
      scope: aliceFeishuScope,
      currentDeliveryKey: 'dk-alice-after-reset',
      currentRevisionId: 'rev-2',
      reauthorizeTurn: reauthorizeForRev2,
    })
    expect(afterReset.turns).toHaveLength(0)

    // 4. Personal recall works while authorized (stays scoped + re-authorizes material), rejects group recall, and blocks when revoked
    const recallAuthorized = store.recallPersonalHistory({
      scope: aliceFeishuScope,
      prompt: '回忆一下上次清河申请流程',
      isCallerAuthorized: () => true,
      reauthorizeTurn: reauthorizeForRev2,
    })
    expect(recallAuthorized.denied).toBe(false)
    expect(recallAuthorized.hits.map(h => h.deliveryKey)).toEqual(['dk-alice-rev1-2'])
    expect(recallAuthorized.excludedCrossRevisionCount).toBe(1)

    const recallInGroup = store.recallPersonalHistory({
      scope: groupScope,
      prompt: '回忆一下上次清河申请流程',
      isCallerAuthorized: () => true,
      reauthorizeTurn: () => ({ allowed: true }),
    })
    expect(recallInGroup.denied).toBe(true)
    expect(recallInGroup.reason).toBe('GROUP_RECALL_FORBIDDEN')

    const recallRevoked = store.recallPersonalHistory({
      scope: aliceFeishuScope,
      prompt: '回忆一下上次清河申请流程',
      isCallerAuthorized: () => false,
      reauthorizeTurn: reauthorizeForRev2,
    })
    expect(recallRevoked.denied).toBe(true)
    expect(recallRevoked.reason).toBe('PARTICIPANT_REVOKED')
    expect(recallRevoked.hits).toHaveLength(0)
  })
})

describe('Phase C Cap 6: Durable clarifications survive restart with exact-asker authorization', () => {
  it('persists saved follow-up question across store reopen, rejects wrong/revoked users, and accepts exact-asker answer once', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-phase-c-cap6-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const dbPath = join(dir, 'cap6.sqlite')

    let savedClarificationId = ''
    {
      const { domains } = await createSqliteStorage(dbPath)
      const clarDomain = await domains.open(cloudClarificationsDomainSpec)
      expect(clarDomain.name).toBe(CLOUD_CLARIFICATIONS_DOMAIN_NAME)
      const clarStore = new CloudClarificationStore(clarDomain)

      const pending = await clarStore.createPending({
        tenantId: 'tenant-qinghe',
        projectCode: 'proj-qinghe',
        taskId: 'task-clar-001',
        deliveryKey: 'dk-clar-001',
        sessionId: 'sess-clar-001',
        employeeId: 'emp-qinghe-analyst',
        revisionId: 'rev-1',
        generation: 1,
        channel: 'feishu',
        appId: 'cli_app_feishu',
        enterpriseId: 'org_qinghe',
        chatId: 'oc_dm_alice',
        chatType: 'p2p',
        askerPersonKey: 'feishu:cli_app_feishu:org_qinghe:open_id:ou_alice',
        askerMemberId: 'member-alice',
        callId: 'call_ask_1',
        questionText: '请问本次资助申请对应的河段是上游还是下游？',
        options: [{ label: '上游（清河北段）' }, { label: '下游（清河南段）' }],
      })
      savedClarificationId = pending.clarificationId
      expect(pending.state).toBe('pending')
    }

    // Reopen fresh SQLite backend to simulate full daemon restart
    const { domains: domains2 } = await createSqliteStorage(dbPath)
    const clarDomain2 = await domains2.open(cloudClarificationsDomainSpec)
    const clarStore2 = new CloudClarificationStore(clarDomain2)

    const reloaded = clarStore2.getClarification(savedClarificationId)
    expect(reloaded?.state).toBe('pending')
    expect(reloaded?.taskId).toBe('task-clar-001')
    expect(reloaded?.sessionId).toBe('sess-clar-001')

    // Wrong person (Dave) rejected
    await expect(clarStore2.acceptAnswer({
      clarificationId: savedClarificationId,
      answerText: '上游',
      answerDeliveryKey: 'dk-dave-spoof',
      resumedRequestId: 'req-dave-spoof',
      personKey: 'feishu:cli_app_feishu:org_qinghe:open_id:ou_dave',
      memberId: 'member-dave',
      verifyLiveGrant: () => ({ allowed: true }),
    })).rejects.toThrow(/asker/i)

    // Revoked original asker rejected
    await expect(clarStore2.acceptAnswer({
      clarificationId: savedClarificationId,
      answerText: '上游',
      answerDeliveryKey: 'dk-alice-revoked',
      resumedRequestId: 'req-alice-revoked',
      personKey: 'feishu:cli_app_feishu:org_qinghe:open_id:ou_alice',
      memberId: 'member-alice',
      verifyLiveGrant: () => ({ allowed: false, reason: 'Participant grant revoked' }),
    })).rejects.toThrow(/revoked|authorized/i)

    // Authorized exact asker succeeds
    const accepted = await clarStore2.acceptAnswer({
      clarificationId: savedClarificationId,
      answerText: '上游（清河北段）',
      answerDeliveryKey: 'dk-alice-answer-1',
      resumedRequestId: 'req-alice-resumed-1',
      personKey: 'feishu:cli_app_feishu:org_qinghe:open_id:ou_alice',
      memberId: 'member-alice',
      verifyLiveGrant: () => ({ allowed: true }),
    })
    expect(accepted.replayed).toBe(false)
    expect(accepted.record.state).toBe('answered')
    expect(accepted.record.answerText).toBe('上游（清河北段）')

    // Idempotent replay with same answerDeliveryKey does not error or mutate
    const replayed = await clarStore2.acceptAnswer({
      clarificationId: savedClarificationId,
      answerText: '上游（清河北段）',
      answerDeliveryKey: 'dk-alice-answer-1',
      resumedRequestId: 'req-alice-resumed-1',
      personKey: 'feishu:cli_app_feishu:org_qinghe:open_id:ou_alice',
      memberId: 'member-alice',
      verifyLiveGrant: () => ({ allowed: true }),
    })
    expect(replayed.replayed).toBe(true)

    // Duplicate distinct answer rejected cleanly
    await expect(clarStore2.acceptAnswer({
      clarificationId: savedClarificationId,
      answerText: '下游',
      answerDeliveryKey: 'dk-alice-answer-2',
      resumedRequestId: 'req-alice-resumed-2',
      personKey: 'feishu:cli_app_feishu:org_qinghe:open_id:ou_alice',
      memberId: 'member-alice',
      verifyLiveGrant: () => ({ allowed: true }),
    })).rejects.toThrow(/already|answered/i)
  })
})

describe('Phase C Cap 9: Lifecycle-managed scheduler, stop conditions, restart dedupe, and uncertain delivery reconciliation', () => {
  it('reports honest unmounted vs mounted qualification, enforces stop conditions & single delivery across restart, and holds uncertain sends without auto-replay', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-15T00:00:00.000Z'))
    const dir = await mkdtemp(join(tmpdir(), 'dsh-phase-c-cap9-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const dbPath = join(dir, 'cap9.sqlite')

    // 1. Unmounted scheduler reports qualified: false honestly
    {
      const { domains } = await createSqliteStorage(dbPath)
      const domain = await domains.open(cloudSchedulesDomainSpec)
      expect(domain.name).toBe(CLOUD_SCHEDULES_DOMAIN_NAME)
      const unmounted = new CloudScheduleService(domain, undefined, {
        tenantId: 'tenant-qinghe',
        isProjectAuthorized: () => true,
        activeEmployeeId: () => 'emp-qinghe',
        checkRecipientLiveAuthorization: () => ({ allowed: true, revisionId: 'rev-1', generation: 1 }),
        executeScheduledRun: async () => ({ taskId: 't', sessionId: 's', replyText: 'ok' }),
        sendOutboundMessage: async () => ({ kind: 'sent', messageId: 'om_1' }),
      })
      expect(unmounted.isMounted()).toBe(false)
      expect(unmounted.isQualified()).toBe(false)
    }

    // 2. Mounted scheduler with real @deepseek-ai/dsh-schedule
    let execCount = 0
    let sendCount = 0
    let nextSendMode: 'sent' | 'uncertain' | 'platform_accepted' = 'sent'
    const fixedOccurrenceAt = '2026-12-15T09:00:00.000Z'

    const openMounted = async () => {
      const { ctx, domains } = await createSqliteStorage(dbPath)
      const scheduleSvc = new ScheduleService(ctx, {})
      const domain = await domains.open(cloudSchedulesDomainSpec)
      const service = new CloudScheduleService(domain, scheduleSvc, {
        tenantId: 'tenant-qinghe',
        isProjectAuthorized: () => true,
        activeEmployeeId: () => 'emp-qinghe',
        checkRecipientLiveAuthorization: () => ({ allowed: true, revisionId: 'rev-1', generation: 1 }),
        executeScheduledRun: async ({ occurrenceKey }) => {
          execCount += 1
          return {
            taskId: `task:${occurrenceKey}`,
            sessionId: `sess:${occurrenceKey}`,
            replyText: `定时巡查简报 #${execCount}`,
          }
        },
        sendOutboundMessage: async (): Promise<CloudScheduleOutboundOutcome> => {
          sendCount += 1
          if (nextSendMode === 'uncertain') {
            return { kind: 'uncertain', error: 'Upstream gateway timed out after TCP write' }
          }
          if (nextSendMode === 'platform_accepted') {
            return { kind: 'platform_accepted', processQueryKey: 'pqk_dt_99' }
          }
          return { kind: 'sent', messageId: `om_sched_${sendCount}` }
        },
      })
      await service.reconcileStartup()
      cleanups.push(async () => { await service.close() })
      return service
    }

    const sched1 = await openMounted()
    expect(sched1.isMounted()).toBe(true)
    expect(sched1.isQualified()).toBe(true)

    // Create rule with maxRuns = 2
    const rule = await sched1.createSchedule({
      projectCode: 'proj-qinghe',
      title: '清河每日水质简报',
      prompt: '生成今日水质简报',
      timing: { kind: 'cron', cron: { expression: '0 9 * * *', time_zone: 'Asia/Shanghai' } },
      clientTimeZone: 'Asia/Shanghai',
      recipient: {
        channel: 'feishu',
        appId: 'cli_app_feishu',
        enterpriseId: 'org_qinghe',
        personKey: 'feishu:cli_app_feishu:org_qinghe:open_id:ou_alice',
        memberId: 'member-alice',
        destinationChatId: 'oc_dm_alice',
        destinationType: 'p2p',
      },
      stopCondition: { maxRuns: 2, endAt: null, stopOnFailure: false },
    }, 'admin-carol')

    // First occurrence executes and sends once
    const occ1 = await sched1.triggerNow(rule.scheduleRuleId, fixedOccurrenceAt)
    expect(occ1.executionStatus).toBe('completed')
    expect(occ1.deliveryStatus).toBe('sent')
    expect(execCount).toBe(1)
    expect(sendCount).toBe(1)

    // Duplicate trigger for the EXACT same occurrence timestamp is idempotent (NO second execution, NO duplicate send!)
    const occ1Dup = await sched1.triggerNow(rule.scheduleRuleId, fixedOccurrenceAt)
    expect(occ1Dup.occurrenceKey).toBe(occ1.occurrenceKey)
    expect(execCount).toBe(1)
    expect(sendCount).toBe(1)

    // Second occurrence hits uncertain delivery -> held without auto-replay, and maxRuns=2 marks rule completed
    nextSendMode = 'uncertain'
    const occ2 = await sched1.triggerNow(rule.scheduleRuleId, '2026-12-16T09:00:00.000Z')
    expect(occ2.executionStatus).toBe('completed')
    expect(occ2.deliveryStatus).toBe('uncertain')
    expect(occ2.deliveryReceiptKind).toBe('none')
    expect(execCount).toBe(2)
    expect(sendCount).toBe(2)

    // Simulate full daemon restart: reconcileStartup MUST NOT auto-replay the uncertain delivery!
    // While delivery is still uncertain, schedule remains 'active' until operator confirms delivery.
    await sched1.close()
    const sched2 = await openMounted()
    expect(sendCount).toBe(2)
    const reloadedRule = sched2.getSchedule(rule.scheduleRuleId)
    expect(reloadedRule?.schedule.state).toBe('active')
    const uncertainList = sched2.listOccurrences({ deliveryStatus: 'uncertain' })
    expect(uncertainList).toHaveLength(1)
    expect(uncertainList[0]?.occurrenceKey).toBe(occ2.occurrenceKey)

    // Explicit operator reconciliation settles uncertain delivery cleanly and triggers maxRuns=2 completion
    const reconciled = await sched2.reconcileOccurrence({
      occurrenceKey: occ2.occurrenceKey,
      action: 'confirm_delivered',
      note: 'Verified in Feishu client by operator',
    }, 'admin-carol')
    expect(reconciled.occurrence.deliveryStatus).toBe('sent')
    expect(reconciled.occurrence.deliveryReceiptKind).toBe('recipient_confirmed')
    expect(reconciled.occurrence.reconciledByMemberId).toBe('admin-carol')
    expect(reconciled.schedule?.state).toBe('completed')

    // Create a second rule and permanently STOP it -> verify stop survives restart and prevents firing
    const stoppable = await sched2.createSchedule({
      projectCode: 'proj-qinghe',
      title: '测试可停止任务',
      prompt: '测试停止',
      timing: { kind: 'every', every_seconds: 3600 },
      clientTimeZone: 'UTC',
      recipient: {
        channel: 'dingtalk',
        appId: 'ding_app_1',
        enterpriseId: 'corp_qinghe',
        personKey: dingTalkPersonKey('ding_app_1', 'corp_qinghe', '$:LWCP:alice'),
        memberId: 'member-alice',
        destinationChatId: 'cid_dm_alice',
        destinationType: 'p2p',
      },
      stopCondition: { maxRuns: null, endAt: null, stopOnFailure: true },
    }, 'admin-carol')
    const stopped = await sched2.stopSchedule(stoppable.scheduleRuleId, 'admin-carol', 'Pilot ended')
    expect(stopped.state).toBe('stopped')
    await sched2.close()

    const sched3 = await openMounted()
    const skipped = await sched3.triggerNow(stoppable.scheduleRuleId, '2026-12-17T09:00:00.000Z')
    expect(skipped.executionStatus).toBe('skipped_stopped')
    expect(skipped.deliveryStatus).toBe('suppressed')
    expect(execCount).toBe(2)
    expect(sendCount).toBe(2)

    // Platform accepted (DingTalk proactive) distinguishes platform acceptance from recipient receipt
    nextSendMode = 'platform_accepted'
    const dtRule = await sched3.createSchedule({
      projectCode: 'proj-qinghe',
      title: '钉钉主动简报',
      prompt: '钉钉主动推送',
      timing: { kind: 'at', at: '2026-12-18T09:00:00.000Z' },
      clientTimeZone: 'UTC',
      recipient: {
        channel: 'dingtalk',
        appId: 'ding_app_1',
        enterpriseId: 'corp_qinghe',
        personKey: dingTalkPersonKey('ding_app_1', 'corp_qinghe', '$:LWCP:alice'),
        memberId: 'member-alice',
        destinationChatId: 'cid_dm_alice',
        destinationType: 'p2p',
      },
      stopCondition: { maxRuns: 1, endAt: null, stopOnFailure: false },
    }, 'admin-carol')
    const dtOcc = await sched3.triggerNow(dtRule.scheduleRuleId, '2026-12-18T09:00:00.000Z')
    expect(dtOcc.deliveryStatus).toBe('platform_accepted')
    expect(dtOcc.deliveryReceiptKind).toBe('platform_accepted')
    const receiptConfirmed = await sched3.reconcileOccurrence({
      occurrenceKey: dtOcc.occurrenceKey,
      action: 'confirm_recipient_receipt',
      note: 'Recipient confirmed receipt in DingTalk',
    }, 'admin-carol')
    expect(receiptConfirmed.occurrence.deliveryReceiptKind).toBe('recipient_confirmed')
  })

  it('enforces ScheduleService future-time validation for one-shot at schedules across future, boundary, and elapsed clocks', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-15T00:00:00.000Z'))
    const dir = await mkdtemp(join(tmpdir(), 'dsh-phase-c-cap9-at-clock-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const dbPath = join(dir, 'cap9-at-clock.sqlite')

    const { ctx, domains } = await createSqliteStorage(dbPath)
    const scheduleSvc = new ScheduleService(ctx, {})
    const domain = await domains.open(cloudSchedulesDomainSpec)
    const service = new CloudScheduleService(domain, scheduleSvc, {
      tenantId: 'tenant-qinghe',
      isProjectAuthorized: () => true,
      activeEmployeeId: () => 'emp-qinghe',
      checkRecipientLiveAuthorization: () => ({ allowed: true, revisionId: 'rev-1', generation: 1 }),
      executeScheduledRun: async () => ({ taskId: 't-at', sessionId: 's-at', replyText: 'ok' }),
      sendOutboundMessage: async () => ({ kind: 'sent', messageId: 'om_at' }),
    })
    await service.reconcileStartup()
    cleanups.push(async () => { await service.close() })

    const baseInput = {
      projectCode: 'proj-qinghe',
      title: '钉钉单次定时简报',
      prompt: '生成单次简报',
      timing: { kind: 'at' as const, at: '2026-12-18T09:00:00.000Z' },
      clientTimeZone: 'UTC',
      recipient: {
        channel: 'dingtalk' as const,
        appId: 'ding_app_1',
        enterpriseId: 'corp_qinghe',
        personKey: dingTalkPersonKey('ding_app_1', 'corp_qinghe', '$:LWCP:alice'),
        memberId: 'member-alice',
        destinationChatId: 'cid_dm_alice',
        destinationType: 'p2p' as const,
      },
      stopCondition: { maxRuns: 1, endAt: null, stopOnFailure: false },
    }

    // Future date path (2026-12-15 < 2026-12-18): accepted and persisted.
    const accepted = await service.createSchedule(baseInput, 'admin-carol')
    expect(accepted.state).toBe('active')
    expect(service.listSchedules()).toHaveLength(1)

    // Exact boundary (2026-12-18T09:00:00.000Z === at): rejected as not strictly in the future.
    vi.setSystemTime(new Date('2026-12-18T09:00:00.000Z'))
    await expect(service.createSchedule(baseInput, 'admin-carol')).rejects.toMatchObject({
      name: ScheduleInputError.name,
      code: 'not_future',
    })
    expect(service.listSchedules()).toHaveLength(1)

    // Elapsed date path (2026-12-20 > 2026-12-18): rejected as not strictly in the future.
    vi.setSystemTime(new Date('2026-12-20T00:00:00.000Z'))
    await expect(service.createSchedule(baseInput, 'admin-carol')).rejects.toMatchObject({
      name: ScheduleInputError.name,
      code: 'not_future',
    })
    expect(service.listSchedules()).toHaveLength(1)
  })

  it('completes timer and manual final runs via owning scheduler lifecycle without re-entrant deadlock across stop conditions, restart, and shutdown', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-15T00:00:00.000Z'))
    const dir = await mkdtemp(join(tmpdir(), 'dsh-phase-c-cap9-lifecycle-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const dbPath = join(dir, 'cap9-lifecycle.sqlite')

    let execCount = 0
    let sendCount = 0
    let failNextExecution = false

    const recipient = {
      channel: 'feishu' as const,
      appId: 'cli_app_feishu',
      enterpriseId: 'org_qinghe',
      personKey: 'feishu:cli_app_feishu:org_qinghe:open_id:ou_alice',
      memberId: 'member-alice',
      destinationChatId: 'oc_dm_alice',
      destinationType: 'p2p' as const,
    }

    const openLifecycleStack = async () => {
      const ctx = new Context()
      await ctx.plugin(SessionStore)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(SystemPrompt, {})
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(Storage)
      const backend = new SqliteStorageBackend({ path: dbPath, journalMode: 'wal' })
      const unregisterBackend = ctx.storage.backend.register('sqlite:phase-c-lifecycle', backend)
      const domains = new DomainFacility(ctx, { backend: 'sqlite:phase-c-lifecycle', routes: {} })
      ctx.provide('storageDomain', domains)
      ctx.on('session/flush', async () => {})
      ctx.provide('sessionPersistence', { stat: async () => undefined } as never)
      await ctx.plugin(ScheduleService, {})
      const scheduleSvc = ctx.schedule
      const domain = await domains.open(cloudSchedulesDomainSpec)
      const cloudSched = new CloudScheduleService(domain, scheduleSvc, {
        tenantId: 'tenant-qinghe',
        isProjectAuthorized: () => true,
        activeEmployeeId: () => 'emp-qinghe',
        checkRecipientLiveAuthorization: () => ({ allowed: true, revisionId: 'rev-1', generation: 1 }),
        executeScheduledRun: async ({ occurrenceKey }) => {
          execCount += 1
          if (failNextExecution) {
            failNextExecution = false
            throw new Error('Synthetic execution failure for stopOnFailure check')
          }
          return {
            taskId: `task:${occurrenceKey}`,
            sessionId: `sess:${occurrenceKey}`,
            replyText: `Lifecycle digest #${execCount}`,
          }
        },
        sendOutboundMessage: async (): Promise<CloudScheduleOutboundOutcome> => {
          sendCount += 1
          return { kind: 'sent', messageId: `om_life_${sendCount}` }
        },
      })
      await cloudSched.reconcileStartup()
      const shutdown = createMountedSchedulerShutdown({
        cloudSched,
        ctx,
        domains,
        unregisterBackend,
        backend,
      })
      cleanups.push(shutdown)
      return { ctx, scheduleSvc, cloudSched, shutdown }
    }

    const stack1 = await openLifecycleStack()

    // 1. Manual rule-ID-only trigger (Desktop payload, no occurrenceAtOverride) on maxRuns=1
    // MUST complete and deactivate ScheduleService atomically without re-entrant queue deadlock.
    const manualOne = await stack1.cloudSched.createSchedule({
      projectCode: 'proj-qinghe',
      title: 'Manual maxRuns=1',
      prompt: 'Run once manually',
      timing: { kind: 'every', every_seconds: 3600 },
      clientTimeZone: 'UTC',
      recipient,
      stopCondition: { maxRuns: 1, endAt: null, stopOnFailure: false },
    }, 'admin-carol')
    const manualOcc1 = await stack1.cloudSched.triggerNow(manualOne.scheduleRuleId)
    expect(manualOcc1.executionStatus).toBe('completed')
    expect(manualOcc1.deliveryStatus).toBe('sent')
    expect(execCount).toBe(1)
    expect(sendCount).toBe(1)
    expect(stack1.cloudSched.getSchedule(manualOne.scheduleRuleId)?.schedule.state).toBe('completed')
    expect(stack1.cloudSched.getSchedule(manualOne.scheduleRuleId)?.schedule.runCount).toBe(1)
    expect(await stack1.scheduleSvc.view({ id: ScheduleId(manualOne.scheduleServiceId!) })).toMatchObject({ status: 'ended' })

    // Subsequent unrelated schedule operation succeeds immediately (queue is unblocked).
    const unrelated = await stack1.cloudSched.createSchedule({
      projectCode: 'proj-qinghe',
      title: 'Unrelated control schedule',
      prompt: 'Control rule',
      timing: { kind: 'every', every_seconds: 7200 },
      clientTimeZone: 'UTC',
      recipient,
      stopCondition: { maxRuns: 5, endAt: null, stopOnFailure: false },
    }, 'admin-carol')
    expect(unrelated.state).toBe('active')

    // Re-triggering the completed rule skips cleanly without re-executing or re-sending.
    vi.setSystemTime(new Date('2026-12-15T00:00:05.000Z'))
    const postCompleteManual = await stack1.cloudSched.triggerNow(manualOne.scheduleRuleId)
    expect(postCompleteManual.executionStatus).toBe('skipped_stopped')
    expect(postCompleteManual.deliveryStatus).toBe('suppressed')
    expect(execCount).toBe(1)
    expect(sendCount).toBe(1)

    // 2. Timer-driven completion on maxRuns=1 via real ScheduleRuntime.drive().
    const timerMaxRuns = await stack1.cloudSched.createSchedule({
      projectCode: 'proj-qinghe',
      title: 'Timer maxRuns=1',
      prompt: 'Run once by timer',
      timing: { kind: 'every', every_seconds: 60 },
      clientTimeZone: 'UTC',
      recipient,
      stopCondition: { maxRuns: 1, endAt: null, stopOnFailure: false },
    }, 'admin-carol')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(execCount).toBe(2)
    expect(sendCount).toBe(2)
    expect(stack1.cloudSched.getSchedule(timerMaxRuns.scheduleRuleId)?.schedule.state).toBe('completed')
    expect(await stack1.scheduleSvc.view({ id: ScheduleId(timerMaxRuns.scheduleServiceId!) })).toMatchObject({ status: 'ended' })

    // 3. Timer-driven completion on stopOnFailure=true.
    const timerStopFail = await stack1.cloudSched.createSchedule({
      projectCode: 'proj-qinghe',
      title: 'Timer stopOnFailure',
      prompt: 'Fail once and stop',
      timing: { kind: 'every', every_seconds: 60 },
      clientTimeZone: 'UTC',
      recipient,
      stopCondition: { maxRuns: null, endAt: null, stopOnFailure: true },
    }, 'admin-carol')
    failNextExecution = true
    await vi.advanceTimersByTimeAsync(60_000)
    expect(execCount).toBe(3)
    expect(sendCount).toBe(2)
    expect(stack1.cloudSched.getSchedule(timerStopFail.scheduleRuleId)?.schedule.state).toBe('completed')
    expect(stack1.cloudSched.getSchedule(timerStopFail.scheduleRuleId)?.schedule.consecutiveFailures).toBe(1)
    expect(await stack1.scheduleSvc.view({ id: ScheduleId(timerStopFail.scheduleServiceId!) })).toMatchObject({ status: 'ended' })

    // 4. Timer-driven completion on endAt expiry.
    const endAtIso = new Date(Date.now() + 30_000).toISOString()
    const timerEndAt = await stack1.cloudSched.createSchedule({
      projectCode: 'proj-qinghe',
      title: 'Timer endAt expiry',
      prompt: 'Expire before first tick',
      timing: { kind: 'every', every_seconds: 60 },
      clientTimeZone: 'UTC',
      recipient,
      stopCondition: { maxRuns: null, endAt: endAtIso, stopOnFailure: false },
    }, 'admin-carol')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(execCount).toBe(3)
    expect(sendCount).toBe(2)
    expect(stack1.cloudSched.getSchedule(timerEndAt.scheduleRuleId)?.schedule.state).toBe('completed')
    expect(await stack1.scheduleSvc.view({ id: ScheduleId(timerEndAt.scheduleServiceId!) })).toMatchObject({ status: 'ended' })

    // Advancing another 3 minutes produces ZERO extra executions or sends from any completed rule.
    await vi.advanceTimersByTimeAsync(180_000)
    expect(execCount).toBe(3)
    expect(sendCount).toBe(2)

    // Clean shutdown quiesces without hanging, and restart preserves completed/ended states.
    await stack1.shutdown()
    const stack2 = await openLifecycleStack()
    expect(stack2.cloudSched.getSchedule(manualOne.scheduleRuleId)?.schedule.state).toBe('completed')
    expect(stack2.cloudSched.getSchedule(timerMaxRuns.scheduleRuleId)?.schedule.state).toBe('completed')
    expect(stack2.cloudSched.getSchedule(timerStopFail.scheduleRuleId)?.schedule.state).toBe('completed')
    expect(stack2.cloudSched.getSchedule(timerEndAt.scheduleRuleId)?.schedule.state).toBe('completed')
    expect(await stack2.scheduleSvc.view({ id: ScheduleId(manualOne.scheduleServiceId!) })).toMatchObject({ status: 'ended' })
    expect(await stack2.scheduleSvc.view({ id: ScheduleId(timerMaxRuns.scheduleServiceId!) })).toMatchObject({ status: 'ended' })
    expect(await stack2.scheduleSvc.view({ id: ScheduleId(timerStopFail.scheduleServiceId!) })).toMatchObject({ status: 'ended' })
    expect(await stack2.scheduleSvc.view({ id: ScheduleId(timerEndAt.scheduleServiceId!) })).toMatchObject({ status: 'ended' })
    expect(execCount).toBe(3)
    expect(sendCount).toBe(2)
    await stack2.shutdown()
  })

  it('coalesces simultaneous requests for the same canonical occurrence across dispatch paths while preserving distinct occurrences, sequential retries, and ambiguous send holds', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-phase-c-cap9-overlap-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const dbPath = join(dir, 'cap9-overlap.sqlite')

    let execCount = 0
    let sendCount = 0
    let execStarted: (() => void) | undefined
    let execGate: Promise<void> | undefined
    let releaseExec: (() => void) | undefined
    let sendStarted: (() => void) | undefined
    let sendGate: Promise<void> | undefined
    let releaseSend: (() => void) | undefined
    let nextSendMode: 'sent' | 'uncertain' = 'sent'

    const recipient = {
      channel: 'feishu' as const,
      appId: 'cli_app_feishu',
      enterpriseId: 'org_qinghe',
      personKey: 'feishu:cli_app_feishu:org_qinghe:open_id:ou_alice',
      memberId: 'member-alice',
      destinationChatId: 'oc_dm_alice',
      destinationType: 'p2p' as const,
    }

    const openOverlapStack = async () => {
      const { ctx, domains } = await createSqliteStorage(dbPath)
      const scheduleSvc = new ScheduleService(ctx, {})
      const domain = await domains.open(cloudSchedulesDomainSpec)
      const cloudSched = new CloudScheduleService(domain, scheduleSvc, {
        tenantId: 'tenant-qinghe',
        isProjectAuthorized: () => true,
        activeEmployeeId: () => 'emp-qinghe',
        checkRecipientLiveAuthorization: () => ({ allowed: true, revisionId: 'rev-1', generation: 1 }),
        executeScheduledRun: async ({ occurrenceKey }) => {
          execCount += 1
          execStarted?.()
          if (execGate) await execGate
          return {
            taskId: `task:${occurrenceKey}`,
            sessionId: `sess:${occurrenceKey}`,
            replyText: `Overlap digest #${execCount}`,
          }
        },
        sendOutboundMessage: async (): Promise<CloudScheduleOutboundOutcome> => {
          sendCount += 1
          sendStarted?.()
          if (sendGate) await sendGate
          if (nextSendMode === 'uncertain') {
            return { kind: 'uncertain', error: 'Connection reset during provider write' }
          }
          return { kind: 'sent', messageId: `om_ov_${sendCount}` }
        },
      })
      await cloudSched.reconcileStartup()
      cleanups.push(async () => { await cloudSched.close() })
      return { ctx, scheduleSvc, cloudSched }
    }

    const { cloudSched, scheduleSvc } = await openOverlapStack()

    // 1. Two simultaneous explicit triggers for the SAME canonical timestamp (including non-fractional vs .000Z)
    // MUST share one execution claim and produce 1 execution, 1 send, runCount === 1, and identical results.
    const ruleA = await cloudSched.createSchedule({
      projectCode: 'proj-qinghe',
      title: 'Overlap rule A',
      prompt: 'Overlap check A',
      timing: { kind: 'every', every_seconds: 3600 },
      clientTimeZone: 'UTC',
      recipient,
      stopCondition: { maxRuns: 5, endAt: null, stopOnFailure: true },
    }, 'admin-carol')

    const execEntered1 = new Promise<void>((resolve) => { execStarted = resolve })
    execGate = new Promise<void>((resolve) => { releaseExec = resolve })
    const firstPromise = cloudSched.triggerNow(ruleA.scheduleRuleId, '2026-12-15T09:00:00.000Z')
    await execEntered1
    const secondPromise = cloudSched.triggerNow(ruleA.scheduleRuleId, '2026-12-15T09:00:00Z')
    releaseExec!()
    execGate = undefined
    execStarted = undefined

    const [res1, res2] = await Promise.all([firstPromise, secondPromise])
    expect(execCount).toBe(1)
    expect(sendCount).toBe(1)
    expect(res1.occurrenceKey).toBe(res2.occurrenceKey)
    expect(res1.sentMessageId).toBe(res2.sentMessageId)
    expect(res1.deliveryStatus).toBe('sent')
    expect(cloudSched.getSchedule(ruleA.scheduleRuleId)?.schedule.runCount).toBe(1)
    expect(cloudSched.getSchedule(ruleA.scheduleRuleId)?.schedule.state).toBe('active')

    // Sequential retry for the same timestamp remains idempotent (still 1 execution, 1 send).
    const seqDup = await cloudSched.triggerNow(ruleA.scheduleRuleId, '2026-12-15T09:00:00.000Z')
    expect(seqDup.occurrenceKey).toBe(res1.occurrenceKey)
    expect(execCount).toBe(1)
    expect(sendCount).toBe(1)

    // Distinct requested timestamp executes and sends independently.
    const distinctRes = await cloudSched.triggerNow(ruleA.scheduleRuleId, '2026-12-15T10:00:00.000Z')
    expect(distinctRes.deliveryStatus).toBe('sent')
    expect(execCount).toBe(2)
    expect(sendCount).toBe(2)
    expect(cloudSched.getSchedule(ruleA.scheduleRuleId)?.schedule.runCount).toBe(2)

    // 2. Overlapping cross-path claim (triggerNow + handleOccurrence on the SAME canonical manual key)
    // with maxRuns=1 shares one claim and completes without deadlock.
    const ruleCross = await cloudSched.createSchedule({
      projectCode: 'proj-qinghe',
      title: 'Cross-path overlap rule',
      prompt: 'Cross-path check',
      timing: { kind: 'every', every_seconds: 3600 },
      clientTimeZone: 'UTC',
      recipient,
      stopCondition: { maxRuns: 1, endAt: null, stopOnFailure: false },
    }, 'admin-carol')
    const crossTask = await scheduleSvc.view({ id: ScheduleId(ruleCross.scheduleServiceId!) })
    expect('id' in crossTask && !('code' in crossTask)).toBe(true)

    const crossAt = '2026-12-15T11:00:00.000Z'
    const execEntered2 = new Promise<void>((resolve) => { execStarted = resolve })
    execGate = new Promise<void>((resolve) => { releaseExec = resolve })
    const triggerCrossPromise = cloudSched.triggerNow(ruleCross.scheduleRuleId, crossAt)
    await execEntered2
    const handleCrossPromise = cloudSched.handleOccurrence({
      scheduleId: ScheduleId(ruleCross.scheduleServiceId!),
      dispatcherId: 'im-feishu-cloud-schedule',
      record: crossTask as never,
      occurrenceAt: crossAt,
      manual: true,
    })
    releaseExec!()
    execGate = undefined
    execStarted = undefined

    const [crossTriggerRes, crossHandleRes] = await Promise.all([triggerCrossPromise, handleCrossPromise])
    expect(execCount).toBe(3)
    expect(sendCount).toBe(3)
    expect(crossTriggerRes.deliveryStatus).toBe('sent')
    expect(crossHandleRes).toMatchObject({ outcome: 'delivered', nextStatus: 'ended' })
    expect(cloudSched.getSchedule(ruleCross.scheduleRuleId)?.schedule.state).toBe('completed')

    // 3. Overlapping retry during an ambiguous outbound send:
    // - refuses premature reconciliation with 409 while in flight
    // - joins the active claim without duplicating the outbound send
    // - preserves uncertain hold across sequential retry & restart until authorized manual reconciliation
    nextSendMode = 'uncertain'
    const uncertainAt = '2026-12-15T12:00:00.000Z'
    const sendEntered = new Promise<void>((resolve) => { sendStarted = resolve })
    sendGate = new Promise<void>((resolve) => { releaseSend = resolve })
    const unc1Promise = cloudSched.triggerNow(ruleA.scheduleRuleId, uncertainAt)
    await sendEntered

    const uncKey = `cloud-sched-manual:${ruleA.scheduleRuleId}:${uncertainAt}`
    await expect(cloudSched.reconcileOccurrence({
      occurrenceKey: uncKey,
      action: 'confirm_delivered',
    }, 'admin-carol')).rejects.toMatchObject({
      name: CloudScheduleError.name,
      code: 'INVALID_RECONCILIATION_STATE',
      statusCode: 409,
    })

    const unc2Promise = cloudSched.triggerNow(ruleA.scheduleRuleId, uncertainAt)
    releaseSend!()
    sendGate = undefined
    sendStarted = undefined

    const [unc1, unc2] = await Promise.all([unc1Promise, unc2Promise])
    expect(execCount).toBe(4)
    expect(sendCount).toBe(4)
    expect(unc1.deliveryStatus).toBe('uncertain')
    expect(unc2.deliveryStatus).toBe('uncertain')
    expect(unc1.occurrenceKey).toBe(unc2.occurrenceKey)

    // Sequential retry after uncertain settlement holds uncertain with zero additional send.
    const uncSeq = await cloudSched.triggerNow(ruleA.scheduleRuleId, uncertainAt)
    expect(uncSeq.deliveryStatus).toBe('uncertain')
    expect(sendCount).toBe(4)

    // Restart preserves uncertain hold without auto-replay, and manual reconciliation succeeds cleanly.
    await cloudSched.close()
    const restarted = await openOverlapStack()
    expect(sendCount).toBe(4)
    const reconciled = await restarted.cloudSched.reconcileOccurrence({
      occurrenceKey: uncKey,
      action: 'confirm_delivered',
      note: 'Verified after overlap uncertainty',
    }, 'admin-carol')
    expect(reconciled.occurrence.deliveryStatus).toBe('sent')
    expect(reconciled.occurrence.deliveryReceiptKind).toBe('recipient_confirmed')
    expect(reconciled.schedule?.runCount).toBe(3)
  })

  it('enforces per-rule maxRuns capacity and accurate counts across overlapping distinct occurrences, mixed trigger paths, uncertain holds across restart, and unrelated rules', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-phase-c-cap9-runlimit-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const dbPath = join(dir, 'cap9-runlimit.sqlite')

    const recipient = {
      channel: 'feishu' as const,
      appId: 'cli_app_feishu',
      enterpriseId: 'org_qinghe',
      personKey: 'feishu:cli_app_feishu:org_qinghe:open_id:ou_alice',
      memberId: 'member-alice',
      destinationChatId: 'oc_dm_alice',
      destinationType: 'p2p' as const,
    }

    const execCountsByRule = new Map<string, number>()
    const sendCountsByRule = new Map<string, number>()
    const sendHolders = new Map<string, { entered: Promise<void>; markEntered: () => void; gate: Promise<void>; release: () => void }>()
    const nextSendOutcomeByKey = new Map<string, CloudScheduleOutboundOutcome>()

    const armSendHold = (occurrenceKey: string) => {
      let markEntered!: () => void
      const entered = new Promise<void>((resolve) => { markEntered = resolve })
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      const holder = { entered, markEntered, gate, release }
      sendHolders.set(occurrenceKey, holder)
      return holder
    }

    const openLimitStack = async () => {
      const ctx = new Context()
      await ctx.plugin(SessionStore)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(SystemPrompt, {})
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(Storage)
      const backend = new SqliteStorageBackend({ path: dbPath, journalMode: 'wal' })
      const unregisterBackend = ctx.storage.backend.register('sqlite:phase-c-runlimit', backend)
      const domains = new DomainFacility(ctx, { backend: 'sqlite:phase-c-runlimit', routes: {} })
      ctx.provide('storageDomain', domains)
      ctx.on('session/flush', async () => {})
      ctx.provide('sessionPersistence', { stat: async () => undefined } as never)
      await ctx.plugin(ScheduleService, {})
      const scheduleSvc = ctx.schedule
      const domain = await domains.open(cloudSchedulesDomainSpec)
      const cloudSched = new CloudScheduleService(domain, scheduleSvc, {
        tenantId: 'tenant-qinghe',
        isProjectAuthorized: () => true,
        activeEmployeeId: () => 'emp-qinghe',
        checkRecipientLiveAuthorization: () => ({ allowed: true, revisionId: 'rev-1', generation: 1 }),
        executeScheduledRun: async ({ schedule, occurrenceKey }) => {
          execCountsByRule.set(schedule.scheduleRuleId, (execCountsByRule.get(schedule.scheduleRuleId) ?? 0) + 1)
          return {
            taskId: `task:${occurrenceKey}`,
            sessionId: `sess:${occurrenceKey}`,
            replyText: `Run-limit digest ${occurrenceKey}`,
          }
        },
        sendOutboundMessage: async ({ schedule, occurrence }): Promise<CloudScheduleOutboundOutcome> => {
          const nextCount = (sendCountsByRule.get(schedule.scheduleRuleId) ?? 0) + 1
          sendCountsByRule.set(schedule.scheduleRuleId, nextCount)
          const holder = sendHolders.get(occurrence.occurrenceKey) ?? sendHolders.get(`rule:${schedule.scheduleRuleId}`)
          if (holder) {
            sendHolders.delete(occurrence.occurrenceKey)
            sendHolders.delete(`rule:${schedule.scheduleRuleId}`)
            holder.markEntered()
            await holder.gate
          }
          const scripted = nextSendOutcomeByKey.get(occurrence.occurrenceKey)
          if (scripted) {
            nextSendOutcomeByKey.delete(occurrence.occurrenceKey)
            return scripted
          }
          return { kind: 'sent', messageId: `om_rl_${schedule.scheduleRuleId.slice(0, 6)}_${nextCount}` }
        },
      })
      await cloudSched.reconcileStartup()
      const shutdown = createMountedSchedulerShutdown({
        cloudSched,
        ctx,
        domains,
        unregisterBackend,
        backend,
      })
      cleanups.push(shutdown)
      return { ctx, domains, domain, scheduleSvc, cloudSched, shutdown }
    }

    const stack1 = await openLimitStack()

    // 1. maxRuns=1 with explicit T1 held in outbound send:
    //    - concurrent distinct explicit T2 MUST be suppressed
    //    - concurrent Desktop-style rule-ID-only trigger MUST be suppressed
    //    - unrelated rule MUST proceed without being blocked by rule 1
    //    - releasing T1 settles 1 send, runCount=1, state=completed, ScheduleService inactive
    const ruleOne = await stack1.cloudSched.createSchedule({
      projectCode: 'proj-qinghe',
      title: 'RunLimit maxRuns=1 explicit-first',
      prompt: 'Run at most once',
      timing: { kind: 'every', every_seconds: 3600 },
      clientTimeZone: 'UTC',
      recipient,
      stopCondition: { maxRuns: 1, endAt: null, stopOnFailure: false },
    }, 'admin-carol')
    const unrelatedRule = await stack1.cloudSched.createSchedule({
      projectCode: 'proj-qinghe',
      title: 'Unrelated concurrent rule',
      prompt: 'Must not block on ruleOne',
      timing: { kind: 'every', every_seconds: 3600 },
      clientTimeZone: 'UTC',
      recipient,
      stopCondition: { maxRuns: 5, endAt: null, stopOnFailure: false },
    }, 'admin-carol')

    const r1T1 = '2026-12-15T09:00:00.000Z'
    const r1Hold = armSendHold(`cloud-sched-manual:${ruleOne.scheduleRuleId}:${r1T1}`)
    const r1First = stack1.cloudSched.triggerNow(ruleOne.scheduleRuleId, r1T1)
    await r1Hold.entered

    const [r1SecondExplicit, r1SecondManual, unrelatedRes] = await Promise.all([
      stack1.cloudSched.triggerNow(ruleOne.scheduleRuleId, '2026-12-15T10:00:00.000Z'),
      stack1.cloudSched.triggerNow(ruleOne.scheduleRuleId),
      stack1.cloudSched.triggerNow(unrelatedRule.scheduleRuleId, '2026-12-15T09:00:00.000Z'),
    ])
    expect(r1SecondExplicit.deliveryStatus).toBe('suppressed')
    expect(r1SecondManual.deliveryStatus).toBe('suppressed')
    expect(unrelatedRes.deliveryStatus).toBe('sent')
    expect(sendCountsByRule.get(unrelatedRule.scheduleRuleId)).toBe(1)
    expect(sendCountsByRule.get(ruleOne.scheduleRuleId)).toBe(1)

    r1Hold.release()
    const r1FirstRes = await r1First
    expect(r1FirstRes.deliveryStatus).toBe('sent')
    expect(execCountsByRule.get(ruleOne.scheduleRuleId)).toBe(1)
    expect(sendCountsByRule.get(ruleOne.scheduleRuleId)).toBe(1)
    expect(stack1.cloudSched.getSchedule(ruleOne.scheduleRuleId)?.schedule).toMatchObject({
      state: 'completed',
      runCount: 1,
    })
    const r1SvcView = await stack1.scheduleSvc.view({ id: ScheduleId(ruleOne.scheduleServiceId!) })
    expect('status' in r1SvcView && r1SvcView.status !== 'active').toBe(true)

    // 2. maxRuns=1 reverse direction: Desktop rule-ID-only run held in outbound send
    //    while distinct explicit timestamp arrives -> explicit suppressed immediately,
    //    releasing rule-ID-only completes atomically with nextStatus='ended' and zero deadlock.
    const ruleManualFirst = await stack1.cloudSched.createSchedule({
      projectCode: 'proj-qinghe',
      title: 'RunLimit maxRuns=1 manual-first',
      prompt: 'Run once via manual first',
      timing: { kind: 'every', every_seconds: 3600 },
      clientTimeZone: 'UTC',
      recipient,
      stopCondition: { maxRuns: 1, endAt: null, stopOnFailure: false },
    }, 'admin-carol')
    const rManualHold = armSendHold(`rule:${ruleManualFirst.scheduleRuleId}`)
    const rManualFirst = stack1.cloudSched.triggerNow(ruleManualFirst.scheduleRuleId)
    await rManualHold.entered

    const rManualExplicitOverlap = await stack1.cloudSched.triggerNow(ruleManualFirst.scheduleRuleId, '2026-12-15T11:00:00.000Z')
    expect(rManualExplicitOverlap.deliveryStatus).toBe('suppressed')
    expect(sendCountsByRule.get(ruleManualFirst.scheduleRuleId)).toBe(1)

    rManualHold.release()
    const rManualFirstRes = await rManualFirst
    expect(rManualFirstRes.deliveryStatus).toBe('sent')
    expect(execCountsByRule.get(ruleManualFirst.scheduleRuleId)).toBe(1)
    expect(sendCountsByRule.get(ruleManualFirst.scheduleRuleId)).toBe(1)
    expect(stack1.cloudSched.getSchedule(ruleManualFirst.scheduleRuleId)?.schedule).toMatchObject({
      state: 'completed',
      runCount: 1,
    })
    expect(await stack1.scheduleSvc.view({ id: ScheduleId(ruleManualFirst.scheduleServiceId!) })).toMatchObject({ status: 'ended' })

    // 3. maxRuns=2 with TWO distinct overlapping occurrences held open and released simultaneously:
    //    - Both distinct occurrences succeed (capacity remains for 2nd)
    //    - A 3rd distinct occurrence while both are in flight is suppressed
    //    - Simultaneous release updates runCount accurately to 2 (NO lost update!) and marks completed
    const ruleTwo = await stack1.cloudSched.createSchedule({
      projectCode: 'proj-qinghe',
      title: 'RunLimit maxRuns=2 concurrent release',
      prompt: 'Run twice concurrently',
      timing: { kind: 'every', every_seconds: 3600 },
      clientTimeZone: 'UTC',
      recipient,
      stopCondition: { maxRuns: 2, endAt: null, stopOnFailure: false },
    }, 'admin-carol')
    const r2T1 = '2026-12-15T12:00:00.000Z'
    const r2T2 = '2026-12-15T13:00:00.000Z'
    const r2Hold1 = armSendHold(`cloud-sched-manual:${ruleTwo.scheduleRuleId}:${r2T1}`)
    const r2Hold2 = armSendHold(`cloud-sched-manual:${ruleTwo.scheduleRuleId}:${r2T2}`)

    const r2P1 = stack1.cloudSched.triggerNow(ruleTwo.scheduleRuleId, r2T1)
    await r2Hold1.entered
    const r2P2 = stack1.cloudSched.triggerNow(ruleTwo.scheduleRuleId, r2T2)
    await r2Hold2.entered

    // 3rd distinct occurrence while 2 slots are reserved MUST be suppressed.
    const r2Third = await stack1.cloudSched.triggerNow(ruleTwo.scheduleRuleId, '2026-12-15T14:00:00.000Z')
    expect(r2Third.deliveryStatus).toBe('suppressed')
    expect(sendCountsByRule.get(ruleTwo.scheduleRuleId)).toBe(2)

    // Release both sends simultaneously!
    r2Hold1.release()
    r2Hold2.release()
    const [r2Res1, r2Res2] = await Promise.all([r2P1, r2P2])
    expect(r2Res1.deliveryStatus).toBe('sent')
    expect(r2Res2.deliveryStatus).toBe('sent')
    expect(execCountsByRule.get(ruleTwo.scheduleRuleId)).toBe(2)
    expect(sendCountsByRule.get(ruleTwo.scheduleRuleId)).toBe(2)
    expect(stack1.cloudSched.getSchedule(ruleTwo.scheduleRuleId)?.schedule).toMatchObject({
      state: 'completed',
      runCount: 2,
    })
    const r2SvcView = await stack1.scheduleSvc.view({ id: ScheduleId(ruleTwo.scheduleServiceId!) })
    expect('status' in r2SvcView && r2SvcView.status !== 'active').toBe(true)

    // 4. Durable uncertain send holds maxRuns=1 capacity across restart (including blocking
    //    pre-send recovery rows), then mark_failed frees capacity while confirm_delivered
    //    reconciliation serializes cleanly without double counting.
    const ruleUnc = await stack1.cloudSched.createSchedule({
      projectCode: 'proj-qinghe',
      title: 'RunLimit maxRuns=1 uncertain hold',
      prompt: 'Hold capacity while uncertain',
      timing: { kind: 'every', every_seconds: 3600 },
      clientTimeZone: 'UTC',
      recipient,
      stopCondition: { maxRuns: 1, endAt: null, stopOnFailure: false },
    }, 'admin-carol')
    const uncT1 = '2026-12-15T15:00:00.000Z'
    const uncKey1 = `cloud-sched-manual:${ruleUnc.scheduleRuleId}:${uncT1}`
    nextSendOutcomeByKey.set(uncKey1, { kind: 'uncertain', error: 'Upstream timeout after write' })
    const uncOcc1 = await stack1.cloudSched.triggerNow(ruleUnc.scheduleRuleId, uncT1)
    expect(uncOcc1.deliveryStatus).toBe('uncertain')
    expect(stack1.cloudSched.getSchedule(ruleUnc.scheduleRuleId)?.schedule).toMatchObject({
      state: 'active',
      runCount: 0,
    })

    // While T1 is uncertain, a distinct T2 MUST be suppressed without completing the rule.
    const uncSuppressedBeforeRestart = await stack1.cloudSched.triggerNow(ruleUnc.scheduleRuleId, '2026-12-15T16:00:00.000Z')
    expect(uncSuppressedBeforeRestart.deliveryStatus).toBe('suppressed')
    expect(stack1.cloudSched.getSchedule(ruleUnc.scheduleRuleId)?.schedule.state).toBe('active')
    expect(sendCountsByRule.get(ruleUnc.scheduleRuleId)).toBe(1)

    // Seed a pre-send crashed completed+pending row before restart -> reconcileStartup MUST suppress it
    // instead of sending a 2nd time while T1 is still uncertain!
    const preCrashKey = `cloud-sched-manual:${ruleUnc.scheduleRuleId}:2026-12-15T16:30:00.000Z`
    await stack1.domain.table('occurrences').put(preCrashKey, {
      ...uncOcc1,
      occurrenceKey: preCrashKey,
      occurrenceAt: '2026-12-15T16:30:00.000Z',
      deliveryKey: `${uncOcc1.deliveryKey}:precrash`,
      executionStatus: 'completed',
      deliveryStatus: 'pending',
      sendStartedAt: null,
      sentMessageId: null,
      reason: null,
    })

    await stack1.shutdown()
    const stack2 = await openLimitStack()
    expect(sendCountsByRule.get(ruleUnc.scheduleRuleId)).toBe(1)
    expect(stack2.cloudSched.listOccurrences({ scheduleRuleId: ruleUnc.scheduleRuleId })
      .find(o => o.occurrenceKey === preCrashKey)?.deliveryStatus).toBe('suppressed')

    // After restart, distinct T3 is STILL suppressed while T1 remains uncertain.
    const uncSuppressedAfterRestart = await stack2.cloudSched.triggerNow(ruleUnc.scheduleRuleId, '2026-12-15T17:00:00.000Z')
    expect(uncSuppressedAfterRestart.deliveryStatus).toBe('suppressed')
    expect(sendCountsByRule.get(ruleUnc.scheduleRuleId)).toBe(1)

    // Reconciling T1 as mark_failed (stopOnFailure=false) frees the maxRuns=1 slot cleanly!
    const markedFailed = await stack2.cloudSched.reconcileOccurrence({
      occurrenceKey: uncKey1,
      action: 'mark_failed',
      note: 'Confirmed not received by recipient',
    }, 'admin-carol')
    expect(markedFailed.occurrence.deliveryStatus).toBe('failed')
    expect(markedFailed.schedule).toMatchObject({ state: 'active', runCount: 0 })

    // Now a fresh T4 succeeds, delivers once, and completes the rule!
    const uncRecovered = await stack2.cloudSched.triggerNow(ruleUnc.scheduleRuleId, '2026-12-15T18:00:00.000Z')
    expect(uncRecovered.deliveryStatus).toBe('sent')
    expect(sendCountsByRule.get(ruleUnc.scheduleRuleId)).toBe(2)
    expect(stack2.cloudSched.getSchedule(ruleUnc.scheduleRuleId)?.schedule).toMatchObject({
      state: 'completed',
      runCount: 1,
    })

    // 5. Concurrent confirm_delivered reconciliations on one uncertain occurrence serialize cleanly:
    //    exactly one succeeds (runCount=1, completed) and the second gets 409 INVALID_RECONCILIATION_STATE.
    const ruleConcRec = await stack2.cloudSched.createSchedule({
      projectCode: 'proj-qinghe',
      title: 'Concurrent reconcile serialization',
      prompt: 'Reconcile once',
      timing: { kind: 'every', every_seconds: 3600 },
      clientTimeZone: 'UTC',
      recipient,
      stopCondition: { maxRuns: 2, endAt: null, stopOnFailure: false },
    }, 'admin-carol')
    const recAt = '2026-12-15T19:00:00.000Z'
    const recKey = `cloud-sched-manual:${ruleConcRec.scheduleRuleId}:${recAt}`
    nextSendOutcomeByKey.set(recKey, { kind: 'uncertain', error: 'Socket closed during write' })
    const recUnc = await stack2.cloudSched.triggerNow(ruleConcRec.scheduleRuleId, recAt)
    expect(recUnc.deliveryStatus).toBe('uncertain')

    const [recA, recB] = await Promise.allSettled([
      stack2.cloudSched.reconcileOccurrence({ occurrenceKey: recKey, action: 'confirm_delivered' }, 'admin-carol'),
      stack2.cloudSched.reconcileOccurrence({ occurrenceKey: recKey, action: 'confirm_delivered' }, 'admin-carol'),
    ])
    const fulfilled = [recA, recB].filter(r => r.status === 'fulfilled')
    const rejected = [recA, recB].filter(r => r.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      name: CloudScheduleError.name,
      code: 'INVALID_RECONCILIATION_STATE',
      statusCode: 409,
    })
    expect(stack2.cloudSched.getSchedule(ruleConcRec.scheduleRuleId)?.schedule.runCount).toBe(1)

    // 6. Definite send failure (stopOnFailure=false) frees reserved maxRuns=1 capacity after suppressing
    //    an overlapping distinct trigger, allowing a subsequent occurrence to succeed once and complete.
    const ruleDefFail = await stack2.cloudSched.createSchedule({
      projectCode: 'proj-qinghe',
      title: 'RunLimit maxRuns=1 definite_failure release',
      prompt: 'Release slot on definite failure',
      timing: { kind: 'every', every_seconds: 3600 },
      clientTimeZone: 'UTC',
      recipient,
      stopCondition: { maxRuns: 1, endAt: null, stopOnFailure: false },
    }, 'admin-carol')
    const dfT1 = '2026-12-15T20:00:00.000Z'
    const dfKey1 = `cloud-sched-manual:${ruleDefFail.scheduleRuleId}:${dfT1}`
    const dfHold = armSendHold(dfKey1)
    nextSendOutcomeByKey.set(dfKey1, { kind: 'definite_failure', error: 'HTTP 400 invalid recipient format' })
    const dfP1 = stack2.cloudSched.triggerNow(ruleDefFail.scheduleRuleId, dfT1)
    await dfHold.entered

    const dfOverlap = await stack2.cloudSched.triggerNow(ruleDefFail.scheduleRuleId, '2026-12-15T20:30:00.000Z')
    expect(dfOverlap.deliveryStatus).toBe('suppressed')
    expect(sendCountsByRule.get(ruleDefFail.scheduleRuleId)).toBe(1)

    dfHold.release()
    const dfRes1 = await dfP1
    expect(dfRes1.deliveryStatus).toBe('failed')
    expect(stack2.cloudSched.getSchedule(ruleDefFail.scheduleRuleId)?.schedule).toMatchObject({
      state: 'active',
      runCount: 0,
      consecutiveFailures: 1,
    })

    const dfFollowup = await stack2.cloudSched.triggerNow(ruleDefFail.scheduleRuleId, '2026-12-15T21:00:00.000Z')
    expect(dfFollowup.deliveryStatus).toBe('sent')
    expect(sendCountsByRule.get(ruleDefFail.scheduleRuleId)).toBe(2)
    expect(stack2.cloudSched.getSchedule(ruleDefFail.scheduleRuleId)?.schedule).toMatchObject({
      state: 'completed',
      runCount: 1,
      consecutiveFailures: 0,
    })

    // 7. Timer-driven handleOccurrence (manual=false) on maxRuns=1 held in send suppresses overlapping
    //    explicit trigger and returns nextStatus='ended' cleanly without re-entrant deadlock.
    const ruleTimerHold = await stack2.cloudSched.createSchedule({
      projectCode: 'proj-qinghe',
      title: 'RunLimit maxRuns=1 timer-held overlap',
      prompt: 'Timer send held while explicit arrives',
      timing: { kind: 'every', every_seconds: 3600 },
      clientTimeZone: 'UTC',
      recipient,
      stopCondition: { maxRuns: 1, endAt: null, stopOnFailure: false },
    }, 'admin-carol')
    const timerTaskView = await stack2.scheduleSvc.view({ id: ScheduleId(ruleTimerHold.scheduleServiceId!) })
    expect('id' in timerTaskView && !('code' in timerTaskView)).toBe(true)
    const timerAt = '2026-12-15T22:00:00.000Z'
    const timerKey = `cloud-sched:${ruleTimerHold.scheduleRuleId}:${timerAt}`
    const timerHold = armSendHold(timerKey)
    const timerDispatchPromise = stack2.cloudSched.handleOccurrence({
      scheduleId: ScheduleId(ruleTimerHold.scheduleServiceId!),
      dispatcherId: 'im-feishu-cloud-schedule',
      record: timerTaskView as never,
      occurrenceAt: timerAt,
      manual: false,
    })
    await timerHold.entered

    const explicitDuringTimer = await stack2.cloudSched.triggerNow(ruleTimerHold.scheduleRuleId, '2026-12-15T22:05:00.000Z')
    expect(explicitDuringTimer.deliveryStatus).toBe('suppressed')
    expect(sendCountsByRule.get(ruleTimerHold.scheduleRuleId)).toBe(1)

    timerHold.release()
    const timerDispatchRes = await timerDispatchPromise
    expect(timerDispatchRes).toMatchObject({ outcome: 'delivered', nextStatus: 'ended' })
    expect(sendCountsByRule.get(ruleTimerHold.scheduleRuleId)).toBe(1)
    expect(stack2.cloudSched.getSchedule(ruleTimerHold.scheduleRuleId)?.schedule).toMatchObject({
      state: 'completed',
      runCount: 1,
    })

    await stack2.shutdown()
  })

  it('recovers terminal occurrence accounting idempotently across simulated storage interruptions on either side of the schedule write, elapsed timers, and second restarts', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-20T00:00:00.000Z'))
    const dir = await mkdtemp(join(tmpdir(), 'dsh-phase-c-cap9-durable-settle-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const dbPath = join(dir, 'cap9-durable-settle.sqlite')

    const recipient = {
      channel: 'feishu' as const,
      appId: 'cli_app_feishu',
      enterpriseId: 'org_qinghe',
      personKey: 'feishu:cli_app_feishu:org_qinghe:open_id:ou_alice',
      memberId: 'member-alice',
      destinationChatId: 'oc_dm_alice',
      destinationType: 'p2p' as const,
    }

    const sendCountsByRule = new Map<string, number>()
    const nextOutcomeByKey = new Map<string, CloudScheduleOutboundOutcome>()

    const openDurableStack = async () => {
      const ctx = new Context()
      await ctx.plugin(SessionStore)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(SystemPrompt, {})
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(Storage)
      const backend = new SqliteStorageBackend({ path: dbPath, journalMode: 'wal' })
      const unregisterBackend = ctx.storage.backend.register('sqlite:phase-c-durable-settle', backend)
      const domains = new DomainFacility(ctx, { backend: 'sqlite:phase-c-durable-settle', routes: {} })
      ctx.provide('storageDomain', domains)
      ctx.on('session/flush', async () => {})
      ctx.provide('sessionPersistence', { stat: async () => undefined } as never)
      await ctx.plugin(ScheduleService, {})
      const scheduleSvc = ctx.schedule
      const domain = await domains.open(cloudSchedulesDomainSpec)
      let failNextSchedulePut: string | null = null
      let failNextOccurrencePut: { readonly matchStatus: string; readonly message: string } | null = null
      let failNextScheduleServiceEdit: string | null = null

      const schedulesTable = domain.table('schedules')
      const origSchedulePut = schedulesTable.put.bind(schedulesTable)
      schedulesTable.put = async (key, value) => {
        if (failNextSchedulePut !== null) {
          const msg = failNextSchedulePut
          failNextSchedulePut = null
          throw new Error(msg)
        }
        return origSchedulePut(key, value)
      }

      const occurrencesTable = domain.table('occurrences')
      const origOccPut = occurrencesTable.put.bind(occurrencesTable)
      occurrencesTable.put = async (key, value) => {
        if (failNextOccurrencePut !== null && value.deliveryStatus === failNextOccurrencePut.matchStatus) {
          const msg = failNextOccurrencePut.message
          failNextOccurrencePut = null
          throw new Error(msg)
        }
        return origOccPut(key, value)
      }

      const origEdit = scheduleSvc.edit.bind(scheduleSvc)
      scheduleSvc.edit = async (req, actor, signal) => {
        if (failNextScheduleServiceEdit !== null && req.action === 'update' && req.patch.active === false) {
          const msg = failNextScheduleServiceEdit
          failNextScheduleServiceEdit = null
          throw new Error(msg)
        }
        return origEdit(req, actor, signal)
      }

      const cloudSched = new CloudScheduleService(domain, scheduleSvc, {
        tenantId: 'tenant-qinghe',
        isProjectAuthorized: () => true,
        activeEmployeeId: () => 'emp-qinghe',
        checkRecipientLiveAuthorization: () => ({ allowed: true, revisionId: 'rev-1', generation: 1 }),
        executeScheduledRun: async ({ occurrenceKey }) => ({
          taskId: `task:${occurrenceKey}`,
          sessionId: `sess:${occurrenceKey}`,
          replyText: `Durable settle ${occurrenceKey}`,
        }),
        sendOutboundMessage: async ({ schedule, occurrence }): Promise<CloudScheduleOutboundOutcome> => {
          const count = (sendCountsByRule.get(schedule.scheduleRuleId) ?? 0) + 1
          sendCountsByRule.set(schedule.scheduleRuleId, count)
          const scripted = nextOutcomeByKey.get(occurrence.occurrenceKey)
          if (scripted) {
            nextOutcomeByKey.delete(occurrence.occurrenceKey)
            return scripted
          }
          return { kind: 'sent', messageId: `om_ds_${schedule.scheduleRuleId.slice(0, 6)}_${count}` }
        },
      })
      await cloudSched.reconcileStartup()
      const shutdown = createMountedSchedulerShutdown({
        cloudSched,
        ctx,
        domains,
        unregisterBackend,
        backend,
      })
      cleanups.push(shutdown)
      return {
        scheduleSvc,
        cloudSched,
        shutdown,
        injectSchedulePutFailure: (msg: string) => { failNextSchedulePut = msg },
        injectOccurrencePutFailure: (matchStatus: string, msg: string) => { failNextOccurrencePut = { matchStatus, message: msg } },
        injectScheduleServiceDeactivateFailure: (msg: string) => { failNextScheduleServiceEdit = msg },
      }
    }

    const s1 = await openDurableStack()

    // 1. maxRuns=1 `sent` terminal write succeeds, then `schedules.put` rejects:
    //    - same-process read reflects completed/runCount=1 immediately
    //    - elapsed timer across reopen never fires
    //    - reopen #1 recovers completed/runCount=1 & deactivates ScheduleService
    //    - later explicit & rule-ID-only triggers are suppressed (0 extra sends)
    //    - reopen #2 preserves runCount=1 with zero double-accounting
    const ruleSent = await s1.cloudSched.createSchedule({
      projectCode: 'proj-qinghe',
      title: 'Split write sent maxRuns=1',
      prompt: 'Send once',
      timing: { kind: 'every', every_seconds: 60 },
      clientTimeZone: 'UTC',
      recipient,
      stopCondition: { maxRuns: 1, endAt: null, stopOnFailure: false },
    }, 'admin-carol')
    s1.injectSchedulePutFailure('simulated schedules.put crash after sent')
    await expect(s1.cloudSched.triggerNow(ruleSent.scheduleRuleId, '2026-12-20T00:00:10.000Z'))
      .rejects.toThrow(/simulated schedules\.put crash after sent/)
    expect(sendCountsByRule.get(ruleSent.scheduleRuleId)).toBe(1)
    expect(s1.cloudSched.getSchedule(ruleSent.scheduleRuleId)?.schedule).toMatchObject({
      state: 'completed',
      runCount: 1,
    })

    // 2. maxRuns=1 `platform_accepted` terminal write succeeds, then `schedules.put` rejects.
    const ruleAccepted = await s1.cloudSched.createSchedule({
      projectCode: 'proj-qinghe',
      title: 'Split write platform_accepted maxRuns=1',
      prompt: 'Accept once',
      timing: { kind: 'every', every_seconds: 60 },
      clientTimeZone: 'UTC',
      recipient: { ...recipient, channel: 'dingtalk' },
      stopCondition: { maxRuns: 1, endAt: null, stopOnFailure: false },
    }, 'admin-carol')
    const accAt = '2026-12-20T00:00:11.000Z'
    nextOutcomeByKey.set(`cloud-sched-manual:${ruleAccepted.scheduleRuleId}:${accAt}`, {
      kind: 'platform_accepted',
      processQueryKey: 'pqk_split_1',
    })
    s1.injectSchedulePutFailure('simulated schedules.put crash after platform_accepted')
    await expect(s1.cloudSched.triggerNow(ruleAccepted.scheduleRuleId, accAt))
      .rejects.toThrow(/simulated schedules\.put crash after platform_accepted/)
    expect(sendCountsByRule.get(ruleAccepted.scheduleRuleId)).toBe(1)

    // 3. maxRuns=1 `confirm_delivered` on uncertain occurrence writes `sent`, then `schedules.put` rejects.
    const ruleConfirmed = await s1.cloudSched.createSchedule({
      projectCode: 'proj-qinghe',
      title: 'Split write confirm_delivered maxRuns=1',
      prompt: 'Confirm once',
      timing: { kind: 'every', every_seconds: 60 },
      clientTimeZone: 'UTC',
      recipient,
      stopCondition: { maxRuns: 1, endAt: null, stopOnFailure: false },
    }, 'admin-carol')
    const confAt = '2026-12-20T00:00:12.000Z'
    const confKey = `cloud-sched-manual:${ruleConfirmed.scheduleRuleId}:${confAt}`
    nextOutcomeByKey.set(confKey, { kind: 'uncertain', error: 'Socket dropped mid-send' })
    expect((await s1.cloudSched.triggerNow(ruleConfirmed.scheduleRuleId, confAt)).deliveryStatus).toBe('uncertain')
    s1.injectSchedulePutFailure('simulated schedules.put crash after confirm_delivered')
    await expect(s1.cloudSched.reconcileOccurrence({
      occurrenceKey: confKey,
      action: 'confirm_delivered',
      note: 'Verified externally',
    }, 'admin-carol')).rejects.toThrow(/simulated schedules\.put crash after confirm_delivered/)
    expect(sendCountsByRule.get(ruleConfirmed.scheduleRuleId)).toBe(1)

    // 4. `stopOnFailure=true` definite send failure writes `failed`, then `schedules.put` rejects.
    const ruleDefFail = await s1.cloudSched.createSchedule({
      projectCode: 'proj-qinghe',
      title: 'Split write definite_failure stopOnFailure',
      prompt: 'Stop on definite failure',
      timing: { kind: 'every', every_seconds: 60 },
      clientTimeZone: 'UTC',
      recipient,
      stopCondition: { maxRuns: null, endAt: null, stopOnFailure: true },
    }, 'admin-carol')
    const dfAt = '2026-12-20T00:00:13.000Z'
    nextOutcomeByKey.set(`cloud-sched-manual:${ruleDefFail.scheduleRuleId}:${dfAt}`, {
      kind: 'definite_failure',
      error: 'HTTP 403 recipient blocked bot',
    })
    s1.injectSchedulePutFailure('simulated schedules.put crash after definite_failure')
    await expect(s1.cloudSched.triggerNow(ruleDefFail.scheduleRuleId, dfAt))
      .rejects.toThrow(/simulated schedules\.put crash after definite_failure/)
    expect(sendCountsByRule.get(ruleDefFail.scheduleRuleId)).toBe(1)

    // 5a. `mark_failed` with `stopOnFailure=true` writes `failed`, then `schedules.put` rejects.
    const ruleMarkFailStop = await s1.cloudSched.createSchedule({
      projectCode: 'proj-qinghe',
      title: 'Split write mark_failed stopOnFailure=true',
      prompt: 'Mark failed stops rule',
      timing: { kind: 'every', every_seconds: 60 },
      clientTimeZone: 'UTC',
      recipient,
      stopCondition: { maxRuns: 2, endAt: null, stopOnFailure: true },
    }, 'admin-carol')
    const mfsAt = '2026-12-20T00:00:14.000Z'
    const mfsKey = `cloud-sched-manual:${ruleMarkFailStop.scheduleRuleId}:${mfsAt}`
    nextOutcomeByKey.set(mfsKey, { kind: 'uncertain', error: 'Timeout' })
    expect((await s1.cloudSched.triggerNow(ruleMarkFailStop.scheduleRuleId, mfsAt)).deliveryStatus).toBe('uncertain')
    s1.injectSchedulePutFailure('simulated schedules.put crash after mark_failed stop')
    await expect(s1.cloudSched.reconcileOccurrence({
      occurrenceKey: mfsKey,
      action: 'mark_failed',
      note: 'Confirmed undelivered',
    }, 'admin-carol')).rejects.toThrow(/simulated schedules\.put crash after mark_failed stop/)

    // 5b. `mark_failed` with `stopOnFailure=false` writes `failed`, then `schedules.put` rejects:
    //     reopen MUST preserve consecutiveFailures=1, keep active, and allow a later run!
    const ruleMarkFailOpen = await s1.cloudSched.createSchedule({
      projectCode: 'proj-qinghe',
      title: 'Split write mark_failed stopOnFailure=false',
      prompt: 'Mark failed frees slot',
      timing: { kind: 'every', every_seconds: 3600 },
      clientTimeZone: 'UTC',
      recipient,
      stopCondition: { maxRuns: 1, endAt: null, stopOnFailure: false },
    }, 'admin-carol')
    const mfoAt = '2026-12-20T00:00:15.000Z'
    const mfoKey = `cloud-sched-manual:${ruleMarkFailOpen.scheduleRuleId}:${mfoAt}`
    nextOutcomeByKey.set(mfoKey, { kind: 'uncertain', error: 'Timeout' })
    expect((await s1.cloudSched.triggerNow(ruleMarkFailOpen.scheduleRuleId, mfoAt)).deliveryStatus).toBe('uncertain')
    s1.injectSchedulePutFailure('simulated schedules.put crash after mark_failed open')
    await expect(s1.cloudSched.reconcileOccurrence({
      occurrenceKey: mfoKey,
      action: 'mark_failed',
      note: 'Confirmed undelivered, retry permitted',
    }, 'admin-carol')).rejects.toThrow(/simulated schedules\.put crash after mark_failed open/)

    // 6a. Interruption BEFORE terminal occurrence write (`occurrences.put('sent')` fails while `sending` is on disk):
    //     reopen MUST preserve uncertainty (`uncertain`), NOT auto-replay, and hold maxRuns=1 capacity!
    const rulePreTerminal = await s1.cloudSched.createSchedule({
      projectCode: 'proj-qinghe',
      title: 'Crash before terminal occurrence put',
      prompt: 'Preserve uncertainty',
      timing: { kind: 'every', every_seconds: 3600 },
      clientTimeZone: 'UTC',
      recipient,
      stopCondition: { maxRuns: 1, endAt: null, stopOnFailure: false },
    }, 'admin-carol')
    const ptAt = '2026-12-20T00:00:16.000Z'
    const ptKey = `cloud-sched-manual:${rulePreTerminal.scheduleRuleId}:${ptAt}`
    s1.injectOccurrencePutFailure('sent', 'simulated crash before terminal sent write')
    await expect(s1.cloudSched.triggerNow(rulePreTerminal.scheduleRuleId, ptAt))
      .rejects.toThrow(/simulated crash before terminal sent write/)
    expect(sendCountsByRule.get(rulePreTerminal.scheduleRuleId)).toBe(1)

    // 6b. Interruption AFTER `schedules.put(completed)` and BEFORE `ScheduleService.edit({ active: false })`:
    //     reopen MUST deactivate ScheduleService before elapsed timer fires AND never double-count runCount!
    const ruleAfterScheduleWrite = await s1.cloudSched.createSchedule({
      projectCode: 'proj-qinghe',
      title: 'Crash after schedules.put before deactivate',
      prompt: 'Deactivate on restart without double count',
      timing: { kind: 'every', every_seconds: 60 },
      clientTimeZone: 'UTC',
      recipient,
      stopCondition: { maxRuns: 1, endAt: null, stopOnFailure: false },
    }, 'admin-carol')
    s1.injectScheduleServiceDeactivateFailure('simulated crash before ScheduleService deactivate')
    await expect(s1.cloudSched.triggerNow(ruleAfterScheduleWrite.scheduleRuleId, '2026-12-20T00:00:17.000Z'))
      .rejects.toThrow(/simulated crash before ScheduleService deactivate/)
    expect(sendCountsByRule.get(ruleAfterScheduleWrite.scheduleRuleId)).toBe(1)

    // 7. maxRuns=2 partial recovery preserves remaining capacity (1/2) so 2nd run succeeds and 3rd is denied.
    const ruleTwoPartial = await s1.cloudSched.createSchedule({
      projectCode: 'proj-qinghe',
      title: 'Split write maxRuns=2 partial',
      prompt: 'Allow 2nd run after recovering 1st',
      timing: { kind: 'every', every_seconds: 3600 },
      clientTimeZone: 'UTC',
      recipient,
      stopCondition: { maxRuns: 2, endAt: null, stopOnFailure: false },
    }, 'admin-carol')
    s1.injectSchedulePutFailure('simulated schedules.put crash on 1st of 2')
    await expect(s1.cloudSched.triggerNow(ruleTwoPartial.scheduleRuleId, '2026-12-20T00:00:18.000Z'))
      .rejects.toThrow(/simulated schedules\.put crash on 1st of 2/)
    expect(sendCountsByRule.get(ruleTwoPartial.scheduleRuleId)).toBe(1)

    // 8. Same-process live trigger AFTER transient schedules.put failure heals rule BEFORE restart (zero gap).
    const ruleSameProc = await s1.cloudSched.createSchedule({
      projectCode: 'proj-qinghe',
      title: 'Same-process heal maxRuns=1',
      prompt: 'Heal without restart',
      timing: { kind: 'every', every_seconds: 3600 },
      clientTimeZone: 'UTC',
      recipient,
      stopCondition: { maxRuns: 1, endAt: null, stopOnFailure: false },
    }, 'admin-carol')
    s1.injectSchedulePutFailure('simulated transient schedules.put failure')
    await expect(s1.cloudSched.triggerNow(ruleSameProc.scheduleRuleId, '2026-12-20T00:00:19.000Z'))
      .rejects.toThrow(/simulated transient schedules\.put failure/)
    const sameProcNext = await s1.cloudSched.triggerNow(ruleSameProc.scheduleRuleId, '2026-12-20T00:00:25.000Z')
    expect(sameProcNext.deliveryStatus).toBe('suppressed')
    expect(sendCountsByRule.get(ruleSameProc.scheduleRuleId)).toBe(1)
    expect(s1.cloudSched.getSchedule(ruleSameProc.scheduleRuleId)?.schedule).toMatchObject({
      state: 'completed',
      runCount: 1,
    })

    // Shut down stack #1, advance clock past every 60s recurring timer (elapsed timers!), and reopen stack #2.
    await s1.shutdown()
    vi.setSystemTime(new Date('2026-12-20T00:03:00.000Z'))
    const s2 = await openDurableStack()
    await vi.advanceTimersByTimeAsync(120_000)

    // Verify ALL completed rules recovered accurately, deactivated ScheduleService, and fired 0 elapsed timers!
    for (const [ruleId, svcId, expected] of [
      [ruleSent.scheduleRuleId, ruleSent.scheduleServiceId!, { state: 'completed', runCount: 1, consecutiveFailures: 0 }],
      [ruleAccepted.scheduleRuleId, ruleAccepted.scheduleServiceId!, { state: 'completed', runCount: 1, consecutiveFailures: 0 }],
      [ruleConfirmed.scheduleRuleId, ruleConfirmed.scheduleServiceId!, { state: 'completed', runCount: 1, consecutiveFailures: 0 }],
      [ruleDefFail.scheduleRuleId, ruleDefFail.scheduleServiceId!, { state: 'completed', runCount: 0, consecutiveFailures: 1 }],
      [ruleMarkFailStop.scheduleRuleId, ruleMarkFailStop.scheduleServiceId!, { state: 'completed', runCount: 0, consecutiveFailures: 1 }],
      [ruleAfterScheduleWrite.scheduleRuleId, ruleAfterScheduleWrite.scheduleServiceId!, { state: 'completed', runCount: 1, consecutiveFailures: 0 }],
      [ruleSameProc.scheduleRuleId, ruleSameProc.scheduleServiceId!, { state: 'completed', runCount: 1, consecutiveFailures: 0 }],
    ] as const) {
      expect(s2.cloudSched.getSchedule(ruleId)?.schedule).toMatchObject(expected)
      const view = await s2.scheduleSvc.view({ id: ScheduleId(svcId) })
      expect('status' in view && view.status !== 'active').toBe(true)
      expect(sendCountsByRule.get(ruleId)).toBe(1)

      // Both explicit and Desktop-style rule-ID-only post-restart triggers MUST be suppressed!
      const deniedExplicit = await s2.cloudSched.triggerNow(ruleId, '2026-12-20T01:00:00.000Z')
      expect(deniedExplicit.deliveryStatus).toBe('suppressed')
      const deniedManual = await s2.cloudSched.triggerNow(ruleId)
      expect(deniedManual.deliveryStatus).toBe('suppressed')
      expect(sendCountsByRule.get(ruleId)).toBe(1)
    }

    // Verify 6a (crash before terminal sent write): settled conservatively to uncertain, 0 auto-replay, blocks new send!
    expect(s2.cloudSched.listOccurrences({ scheduleRuleId: rulePreTerminal.scheduleRuleId })
      .find(o => o.occurrenceKey === ptKey)?.deliveryStatus).toBe('uncertain')
    expect(s2.cloudSched.getSchedule(rulePreTerminal.scheduleRuleId)?.schedule).toMatchObject({
      state: 'active',
      runCount: 0,
    })
    expect((await s2.cloudSched.triggerNow(rulePreTerminal.scheduleRuleId, '2026-12-20T01:05:00.000Z')).deliveryStatus).toBe('suppressed')
    expect(sendCountsByRule.get(rulePreTerminal.scheduleRuleId)).toBe(1)

    // Verify 5b (mark_failed with stopOnFailure=false): recovered consecutiveFailures=1, active, allows fresh send!
    expect(s2.cloudSched.getSchedule(ruleMarkFailOpen.scheduleRuleId)?.schedule).toMatchObject({
      state: 'active',
      runCount: 0,
      consecutiveFailures: 1,
    })
    const mfoFresh = await s2.cloudSched.triggerNow(ruleMarkFailOpen.scheduleRuleId, '2026-12-20T01:10:00.000Z')
    expect(mfoFresh.deliveryStatus).toBe('sent')
    expect(sendCountsByRule.get(ruleMarkFailOpen.scheduleRuleId)).toBe(2)
    expect(s2.cloudSched.getSchedule(ruleMarkFailOpen.scheduleRuleId)?.schedule).toMatchObject({
      state: 'completed',
      runCount: 1,
      consecutiveFailures: 0,
    })

    // Verify 7 (maxRuns=2 partial recovery): recovered runCount=1/active, allows 2nd run, then denies 3rd!
    expect(s2.cloudSched.getSchedule(ruleTwoPartial.scheduleRuleId)?.schedule).toMatchObject({
      state: 'active',
      runCount: 1,
    })
    const twoSecond = await s2.cloudSched.triggerNow(ruleTwoPartial.scheduleRuleId, '2026-12-20T01:15:00.000Z')
    expect(twoSecond.deliveryStatus).toBe('sent')
    expect(sendCountsByRule.get(ruleTwoPartial.scheduleRuleId)).toBe(2)
    expect(s2.cloudSched.getSchedule(ruleTwoPartial.scheduleRuleId)?.schedule).toMatchObject({
      state: 'completed',
      runCount: 2,
    })
    const twoThird = await s2.cloudSched.triggerNow(ruleTwoPartial.scheduleRuleId, '2026-12-20T01:20:00.000Z')
    expect(twoThird.deliveryStatus).toBe('suppressed')
    expect(sendCountsByRule.get(ruleTwoPartial.scheduleRuleId)).toBe(2)

    // Second restart (reopen #2) verifies idempotency: ZERO double-accounting and ZERO extra sends!
    await s2.shutdown()
    vi.setSystemTime(new Date('2026-12-20T02:00:00.000Z'))
    const s3 = await openDurableStack()
    await vi.advanceTimersByTimeAsync(120_000)

    expect(s3.cloudSched.getSchedule(ruleSent.scheduleRuleId)?.schedule).toMatchObject({ state: 'completed', runCount: 1, consecutiveFailures: 0 })
    expect(s3.cloudSched.getSchedule(ruleAccepted.scheduleRuleId)?.schedule).toMatchObject({ state: 'completed', runCount: 1, consecutiveFailures: 0 })
    expect(s3.cloudSched.getSchedule(ruleConfirmed.scheduleRuleId)?.schedule).toMatchObject({ state: 'completed', runCount: 1, consecutiveFailures: 0 })
    expect(s3.cloudSched.getSchedule(ruleDefFail.scheduleRuleId)?.schedule).toMatchObject({ state: 'completed', runCount: 0, consecutiveFailures: 1 })
    expect(s3.cloudSched.getSchedule(ruleMarkFailStop.scheduleRuleId)?.schedule).toMatchObject({ state: 'completed', runCount: 0, consecutiveFailures: 1 })
    expect(s3.cloudSched.getSchedule(ruleMarkFailOpen.scheduleRuleId)?.schedule).toMatchObject({ state: 'completed', runCount: 1, consecutiveFailures: 0 })
    expect(s3.cloudSched.getSchedule(ruleAfterScheduleWrite.scheduleRuleId)?.schedule).toMatchObject({ state: 'completed', runCount: 1, consecutiveFailures: 0 })
    expect(s3.cloudSched.getSchedule(ruleTwoPartial.scheduleRuleId)?.schedule).toMatchObject({ state: 'completed', runCount: 2, consecutiveFailures: 0 })
    expect(s3.cloudSched.getSchedule(ruleSameProc.scheduleRuleId)?.schedule).toMatchObject({ state: 'completed', runCount: 1, consecutiveFailures: 0 })
    expect(sendCountsByRule.get(ruleSent.scheduleRuleId)).toBe(1)
    expect(sendCountsByRule.get(ruleAccepted.scheduleRuleId)).toBe(1)
    expect(sendCountsByRule.get(ruleConfirmed.scheduleRuleId)).toBe(1)
    expect(sendCountsByRule.get(ruleDefFail.scheduleRuleId)).toBe(1)
    expect(sendCountsByRule.get(rulePreTerminal.scheduleRuleId)).toBe(1)
    expect(sendCountsByRule.get(ruleAfterScheduleWrite.scheduleRuleId)).toBe(1)
    expect(sendCountsByRule.get(ruleTwoPartial.scheduleRuleId)).toBe(2)

    await s3.shutdown()
  })
})

describe('Phase C Cap 10 & Cap 12: v4 workflow inventory, DingTalk challenge-bound identity, non-expansion, and CLI parity', () => {
  it('advertises v4 declarative workflows cleanly, enforces DingTalk org/app/session/revocation boundaries across restart, and passes CLI read + exit-3 role-restriction checks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-phase-c-cap12-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const dbPath = join(dir, 'cap12.sqlite')
    const cert = await generateCert(dir)

    // 1. Verify v4 workflow inventory advertising is honest (only advertised when workflowsQualified === true)
    const invQualified = createLinuxCapabilityInventory({
      runtimeVersion: '0.2.1-alpha.1',
      tenantId: 'tenant-qinghe',
      installedTools: ['ask_user_question', 'read', 'write', 'edit', 'project_material_search', 'save_task_deliverable'],
      installedSkills: [],
      supportedStandingTeams: ['document'],
      workflowsQualified: true,
      availableModelRoutes: [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
      provisionedModelCredentialRefs: ['cred-deepseek-prod'],
      authorizedProjects: ['proj-qinghe'],
    })
    expect(invQualified.manifestVersions).toEqual([1, 2, 3, CLOUD_RELEASE_MANIFEST_V4])
    expect(SUPPORTED_CLOUD_WORKFLOWS.some(w => w.workflowId === 'qinghe-application-checklist' && w.workflowVersion === '1.0.0')).toBe(true)

    const invUnqualified = createLinuxCapabilityInventory({
      runtimeVersion: '0.2.1-alpha.1',
      tenantId: 'tenant-qinghe',
      installedTools: ['read'],
      installedSkills: [],
      supportedStandingTeams: [],
      workflowsQualified: false,
      availableModelRoutes: [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
      provisionedModelCredentialRefs: ['cred-deepseek-prod'],
      authorizedProjects: ['proj-qinghe'],
    })
    expect(invUnqualified.manifestVersions).toEqual([1, 2, 3])

    // 2. Test CloudDingTalkStore across full persistence lifecycle & restart
    let aliceGrantId = ''
    let groupRouteId = ''
    {
      const { domains } = await createSqliteStorage(dbPath)
      const dtDomain = await domains.open(cloudDingTalkDomainSpec)
      expect(dtDomain.name).toBe(CLOUD_DINGTALK_DOMAIN_NAME)
      const dtStore = new CloudDingTalkStore(dtDomain, 'tenant-qinghe', () => 'Qinghe River NGO', () => true)

      const cfg = await dtStore.configureRoute({
        clientId: 'ding_app_qinghe',
        corpId: 'corp_qinghe',
        enabled: true,
        allowGroupOriginalReply: false,
        proactiveDeliveryQualified: false,
      }, 'admin-carol')
      expect(cfg.attachmentsStatus).toBe('pending_qualification')
      expect(cfg.approvalCardsStatus).toBe('desktop_fallback_only')
      expect(cfg.allowGroupOriginalReply).toBe(false)
      expect(cfg.proactiveDeliveryQualified).toBe(false)

      // Member challenge flow: begin -> capture -> confirm
      const memberBegin = await dtStore.beginMemberChallenge({
        projectCode: 'proj-qinghe',
        label: 'Alice Qinghe',
        memberId: 'member-alice',
      }, 'admin-carol')
      expect(extractDingTalkParticipantChallengeCode(`验证码 ${memberBegin.verificationCode}`)).toBe(memberBegin.verificationCode)

      // Wrong corpId capture must not match!
      const wrongCorpCapture = await dtStore.captureMemberChallenge({
        clientId: 'ding_app_qinghe',
        corpId: 'corp_intruder',
        conversationId: 'cid_dm_alice',
        chatType: 'p2p',
        senderId: '$:LWCP:alice',
        senderStaffId: 'staff_alice',
        text: memberBegin.verificationCode,
        eventId: 'evt-dt-wrong-corp',
      })
      expect(wrongCorpCapture.matched).toBe(false)

      const capturedMember = await dtStore.captureMemberChallenge({
        clientId: 'ding_app_qinghe',
        corpId: 'corp_qinghe',
        conversationId: 'cid_dm_alice',
        chatType: 'p2p',
        senderId: '$:LWCP:alice',
        senderStaffId: 'staff_alice',
        text: `验证 ${memberBegin.verificationCode}`,
        eventId: 'evt-dt-member-ok',
      })
      expect(capturedMember.matched).toBe(true)
      expect(capturedMember.challengeId).toBe(memberBegin.challenge.challengeId)

      const confirmedMember = await dtStore.confirmMemberChallenge(memberBegin.challenge.challengeId, 'admin-carol')
      aliceGrantId = confirmedMember.grant.grantId
      expect(confirmedMember.grant.status).toBe('active')

      // Live access checks: exact match allowed, wrong corp/client/conversation denied!
      expect(dtStore.evaluateLiveAccess({
        projectCode: 'proj-qinghe',
        clientId: 'ding_app_qinghe',
        corpId: 'corp_qinghe',
        senderId: '$:LWCP:alice',
        conversationId: 'cid_dm_alice',
        chatType: 'p2p',
      }).allowed).toBe(true)

      expect(dtStore.evaluateLiveAccess({
        projectCode: 'proj-qinghe',
        clientId: 'ding_app_qinghe',
        corpId: 'corp_other',
        senderId: '$:LWCP:alice',
        conversationId: 'cid_dm_alice',
        chatType: 'p2p',
      }).allowed).toBe(false)

      expect(dtStore.evaluateLiveAccess({
        projectCode: 'proj-qinghe',
        clientId: 'ding_other_app',
        corpId: 'corp_qinghe',
        senderId: '$:LWCP:alice',
        conversationId: 'cid_dm_alice',
        chatType: 'p2p',
      }).allowed).toBe(false)

      expect(dtStore.evaluateLiveAccess({
        projectCode: 'proj-qinghe',
        clientId: 'ding_app_qinghe',
        corpId: 'corp_qinghe',
        senderId: '$:LWCP:alice',
        conversationId: 'cid_dm_hijacked',
        chatType: 'p2p',
      }).allowed).toBe(false)

      // Group binding challenge: group_reply blocked while allowGroupOriginalReply === false
      await expect(dtStore.beginGroupChallenge({
        projectCode: 'proj-qinghe',
        recipientPolicy: 'group_reply',
        groupReadable: false,
      }, 'admin-carol')).rejects.toBeInstanceOf(CloudDingTalkError)

      // Opt-in to allowGroupOriginalReply, then bind group
      await dtStore.configureRoute({
        clientId: 'ding_app_qinghe',
        corpId: 'corp_qinghe',
        enabled: true,
        allowGroupOriginalReply: true,
        proactiveDeliveryQualified: true,
        robotCode: 'robot_qinghe',
      }, 'admin-carol')

      const grpBegin = await dtStore.beginGroupChallenge({
        projectCode: 'proj-qinghe',
        recipientPolicy: 'group_reply',
        groupReadable: false,
      }, 'admin-carol')
      expect(extractDingTalkGroupChallengeCode(grpBegin.verificationCode)).toBe(grpBegin.verificationCode)

      const grpCapture = await dtStore.captureGroupChallenge({
        clientId: 'ding_app_qinghe',
        corpId: 'corp_qinghe',
        conversationId: 'cid_group_qinghe',
        chatType: 'group',
        senderId: '$:LWCP:alice',
        botMentioned: true,
        text: grpBegin.verificationCode,
        eventId: 'evt-dt-grp-ok',
      })
      expect(grpCapture.matched).toBe(true)
      const grpConfirmed = await dtStore.confirmGroupChallenge(grpBegin.challenge.challengeId, 'admin-carol')
      groupRouteId = grpConfirmed.route.routeId
      expect(grpConfirmed.route.recipientPolicy).toBe('group_reply')

      // Verified member Alice allowed in bound group; UNVERIFIED Dave REJECTED (zero implicit permission expansion!)
      const aliceInGroup = dtStore.evaluateLiveAccess({
        projectCode: 'proj-qinghe',
        clientId: 'ding_app_qinghe',
        corpId: 'corp_qinghe',
        senderId: '$:LWCP:alice',
        conversationId: 'cid_group_qinghe',
        chatType: 'group',
      })
      expect(aliceInGroup.allowed).toBe(true)
      expect(aliceInGroup.allowed && aliceInGroup.recipientPolicy).toBe('group_reply')

      const daveInGroup = dtStore.evaluateLiveAccess({
        projectCode: 'proj-qinghe',
        clientId: 'ding_app_qinghe',
        corpId: 'corp_qinghe',
        senderId: '$:LWCP:dave_unverified',
        conversationId: 'cid_group_qinghe',
        chatType: 'group',
      })
      expect(daveInGroup.allowed).toBe(false)

      // Revoke Alice -> immediately blocked
      await dtStore.revokeMemberGrant(aliceGrantId, 'admin-carol', 'Departed project')
      expect(dtStore.evaluateLiveAccess({
        projectCode: 'proj-qinghe',
        clientId: 'ding_app_qinghe',
        corpId: 'corp_qinghe',
        senderId: '$:LWCP:alice',
        conversationId: 'cid_dm_alice',
        chatType: 'p2p',
      }).allowed).toBe(false)
    }

    // Reopen fresh SQLite storage (restart) -> revocation MUST persist, and verify TLS + CLI integration!
    const { ctx: ctx2, domains: domains2 } = await createSqliteStorage(dbPath)
    const dtStore2 = new CloudDingTalkStore(
      await domains2.open(cloudDingTalkDomainSpec),
      'tenant-qinghe',
      () => 'Qinghe River NGO',
      () => true,
    )
    expect(dtStore2.evaluateLiveAccess({
      projectCode: 'proj-qinghe',
      clientId: 'ding_app_qinghe',
      corpId: 'corp_qinghe',
      senderId: '$:LWCP:alice',
      conversationId: 'cid_dm_alice',
      chatType: 'p2p',
    }).allowed).toBe(false)
    expect(dtStore2.listGroupRoutes({ enabled: true }).some(r => r.routeId === groupRouteId)).toBe(true)

    // Wire real TLS 1.3 ResidentAdminTlsServer + test real `dsh --profile octopus-cloud-cli`
    const stateDir = join(dir, 'state')
    const publishRoot = join(dir, 'releases')
    const registerPath = join(dir, 'admin-register.json')
    await mkdir(stateDir, { recursive: true, mode: 0o700 })
    await mkdir(publishRoot, { recursive: true, mode: 0o700 })
    await initAdminRegister({
      registerPath,
      tenantId: 'tenant-qinghe',
      organizationName: 'Qinghe River NGO',
      firstAdmin: {
        memberId: 'admin-carol',
        displayName: 'Admin Carol',
        sshPrincipal: 'admin-carol@host',
        authorizedProjects: ['proj-qinghe'],
      },
      hostActor: 'test-bootstrap',
    })
    const deployDomain = await domains2.open(cloudDeploymentDomainSpec)
    expect(deployDomain.name).toBe(CLOUD_DEPLOYMENT_DOMAIN_NAME)
    const deploymentStore = await CloudDeploymentStore.open({
      domain: deployDomain,
      stateDirectory: stateDir,
      publishRoot,
      adminRegisterPath: registerPath,
      organizationName: 'Qinghe River NGO',
      getInventory: () => invQualified,
      initialSeed: {
        projectCode: 'proj-qinghe',
        ingressEnabled: true,
      },
      ingressCoordinator: {
        prepareRoute: async cmd => ({ prepared: true, generation: cmd.generation }),
        commitRoute: async cmd => ({ committed: true, activeGeneration: cmd.generation }),
        inspectRequest: async () => ({ prepared: false, committed: false }),
        inspectListenerStatus: async () => ({
          configuredAppId: 'cli_app_feishu',
          botOpenId: 'ou_bot_qinghe',
          websocketState: 'connected',
          listenerState: 'active',
          activeIngressEnabled: true,
          activeGroupRouteChatId: null,
          releasedApps: {},
        }),
        activateParticipantDmBinding: async cmd => ({
          status: 'activated',
          bindingKey: `${cmd.appId}:${cmd.dmChatId}:${cmd.senderId}`,
        }),
        revokeParticipantDmBinding: async () => ({ revoked: true }),
      },
    })
    const artifactDomain = await domains2.open(cloudArtifactsDomainSpec)
    expect(artifactDomain.name).toBe(CLOUD_ARTIFACTS_DOMAIN_NAME)
    const artifactStore = new CloudArtifactStore(artifactDomain, publishRoot)
    void artifactStore
    const clarStore = new CloudClarificationStore(await domains2.open(cloudClarificationsDomainSpec))
    const schedDomain = await domains2.open(cloudSchedulesDomainSpec)
    const scheduleSvc = new ScheduleService(ctx2, {})
    const cloudSched = new CloudScheduleService(schedDomain, scheduleSvc, {
      tenantId: 'tenant-qinghe',
      isProjectAuthorized: () => true,
      activeEmployeeId: () => 'emp-qinghe',
      checkRecipientLiveAuthorization: () => ({ allowed: true, revisionId: 'r-cli', generation: 1 }),
      executeScheduledRun: async () => ({ taskId: 't-cli', sessionId: 's-cli', replyText: 'ok' }),
      sendOutboundMessage: async () => ({ kind: 'sent', messageId: 'om_cli' }),
    })
    await cloudSched.reconcileStartup()
    cleanups.push(async () => { await cloudSched.close() })

    // Seed one saved clarification & one schedule to verify CLI read surface
    const alicePerson: VerifiedPerson = {
      provider: 'feishu',
      appId: 'cli_app_feishu',
      tenantId: 'org_qinghe',
      family: 'open_id',
      value: 'ou_alice',
    }
    await clarStore.createPending({
      tenantId: 'tenant-qinghe',
      projectCode: 'proj-qinghe',
      taskId: 'task-cli-001',
      deliveryKey: 'dk-cli-001',
      sessionId: 'sess-cli-001',
      employeeId: 'emp-qinghe',
      revisionId: 'rev-1',
      generation: 1,
      channel: 'feishu',
      appId: 'cli_app_feishu',
      enterpriseId: 'org_qinghe',
      chatId: 'oc_dm_alice',
      chatType: 'p2p',
      askerPersonKey: personKey(alicePerson),
      askerMemberId: 'member-alice',
      callId: 'call_cli_1',
      questionText: 'CLI 读取测试问题',
    })
    await cloudSched.createSchedule({
      projectCode: 'proj-qinghe',
      title: 'CLI 定时巡查',
      prompt: '汇总巡查',
      timing: { kind: 'cron', cron: { expression: '0 8 * * *', time_zone: 'UTC' } },
      clientTimeZone: 'UTC',
      recipient: {
        channel: 'feishu',
        appId: 'cli_app_feishu',
        enterpriseId: 'org_qinghe',
        personKey: personKey(alicePerson),
        memberId: 'member-alice',
        destinationChatId: 'oc_dm_alice',
        destinationType: 'p2p',
      },
      stopCondition: { maxRuns: 5, endAt: null, stopOnFailure: false },
    }, 'admin-carol')

    const readinessSnapshot: CloudPhaseCReadinessSnapshot = {
      version: 1,
      tenantId: 'tenant-qinghe',
      scheduling: {
        mounted: true,
        qualified: true,
        dispatcherId: 'im-cloud-published-scheduled',
        activeScheduleCount: 1,
        uncertainOccurrenceCount: 0,
      },
      standingTeams: {
        provisionerMounted: true,
        toolsMounted: true,
        qualified: true,
        supportedTeams: ['document'],
      },
      workflows: {
        mounted: true,
        qualified: true,
        supportedWorkflows: [...SUPPORTED_CLOUD_WORKFLOWS],
      },
      channels: {
        feishu: {
          configured: true,
          listenerState: 'active',
          textDmQualified: true,
          groupReplyQualified: true,
          proactiveDeliveryQualified: true,
          attachmentsQualified: true,
          approvalCardsQualified: true,
        },
        dingtalk: {
          configured: true,
          clientId: 'ding_app_qinghe',
          corpId: 'corp_qinghe',
          listenerState: 'active',
          textDmQualified: true,
          groupOriginalReplyQualified: true,
          proactiveDeliveryQualified: true,
          attachmentsStatus: 'pending_qualification',
          approvalCardsStatus: 'desktop_fallback_only',
          activeParticipantCount: 0,
          boundGroupCount: 1,
        },
      },
      activeTarget: {
        revisionId: 'rev-1',
        generation: 1,
        sourceKind: 'employee',
        dispatchKind: 'agent',
        targetId: 'emp-qinghe',
        targetName: '清河专员',
        workflowId: null,
        workflowVersion: null,
      },
    }

    const tlsServer = new ResidentAdminTlsServer(
      {
        host: '127.0.0.1',
        port: 0,
        certPath: cert.certPath,
        keyPath: cert.keyPath,
      },
      deploymentStore,
      Date.now,
      undefined,
      undefined,
      {
        getPhaseCReadiness: async () => readinessSnapshot,
        listClarifications: (_dev, filter) => clarStore.listClarifications(filter),
        listSchedules: (_dev, filter) => cloudSched.listSchedules(filter),
        getSchedule: (_dev, id) => {
          const found = cloudSched.getSchedule(id)
          if (!found) throw new Error(`Schedule '${id}' not found`)
          return found
        },
        listScheduleOccurrences: (_dev, filter) => cloudSched.listOccurrences(filter),
        getDingTalkStatus: async () => ({
          routeConfig: dtStore2.getRouteConfig(),
          listenerState: 'active',
          proactiveQualified: true,
          participants: dtStore2.listParticipantGrants(),
          groupRoutes: dtStore2.listGroupRoutes(),
        }),
      },
    )
    const addr = await tlsServer.listen()
    cleanups.push(() => tlsServer.close())
    const endpointUrl = `https://127.0.0.1:${addr.port}`

    const adminClient = new RemoteResidentAdminClient({
      endpointUrl,
      caCertPem: cert.certPem,
      serverCertSha256: cert.sha256,
    })

    // Enroll Carol (admin) & Alice (member) via real client protocol
    const carolKeys = generateDeviceKeyPair()
    const carolBegin = await adminClient.beginFirstAdminEnrollment({
      memberId: 'admin-carol',
      deviceLabel: 'Carol Mac',
      publicKeyPem: carolKeys.publicKeyPem,
    })
    await deploymentStore.verifySshChallenge({
      tenantId: 'tenant-qinghe',
      challengeId: carolBegin.challengeId,
      nonce: carolBegin.nonce,
      memberId: 'admin-carol',
      deviceId: carolBegin.deviceId,
      publicKeyFingerprint: carolKeys.publicKeyFingerprint,
      verifiedSshPrincipal: 'admin-carol@host',
      sshKeyKind: 'admin_personal',
    })
    const carolDone = await adminClient.completeFirstAdminEnrollment({
      enrollmentId: carolBegin.enrollmentId,
      challengeId: carolBegin.challengeId,
      signatureBase64: signDeviceProof(carolKeys.privateKeyPem, carolBegin.proofChallenge),
    })
    const adminSessionToken = carolDone.adminSession.sessionToken

    const aliceKeys = generateDeviceKeyPair()
    const invite = await adminClient.createInvitation(adminSessionToken, {
      intendedMemberId: 'member-alice',
      intendedDisplayName: 'Alice Qinghe',
      authorizedProjects: ['proj-qinghe'],
      intendedFeishuPerson: alicePerson,
    })
    const claim = await adminClient.claimInvitation({
      inviteCode: invite.inviteCode,
      deviceLabel: 'Alice CLI',
      publicKeyPem: aliceKeys.publicKeyPem,
    })
    await adminClient.confirmMemberEnrollment(adminSessionToken, {
      enrollmentId: claim.enrollmentId,
      verificationCode: claim.verificationCode,
    })
    const completed = await adminClient.completeMemberEnrollment({
      enrollmentId: claim.enrollmentId,
      signatureBase64: signDeviceProof(aliceKeys.privateKeyPem, claim.proofChallenge),
    })

    // Sanity check via RemoteResidentAdminClient
    const probedReadiness = await adminClient.getOrgPhaseCReadiness(completed.deviceToken)
    expect(probedReadiness.scheduling.qualified).toBe(true)
    expect(probedReadiness.channels.dingtalk.attachmentsStatus).toBe('pending_qualification')
    expect(probedReadiness.channels.dingtalk.approvalCardsStatus).toBe('desktop_fallback_only')

    // Real `dsh --profile octopus-cloud-cli` invocation with staged profile & live enrollment
    const cliHome = join(dir, 'cli-home')
    const cliStateDir = join(cliHome, 'cloud-cli')
    const caPath = join(dir, 'cli-ca.crt')
    await mkdir(cliStateDir, { recursive: true, mode: 0o700 })
    await writeFile(caPath, cert.certPem, { mode: 0o600 })
    await chmod(caPath, 0o600)

    const cliProfileSrc = join(REPO_ROOT, 'packages/experimental/im-feishu/examples/profiles/octopus-cloud-cli')
    const stagedCliProfile = join(cliHome, 'profiles', 'octopus-cloud-cli')
    await mkdir(join(cliHome, 'profiles'), { recursive: true, mode: 0o700 })
    await cp(cliProfileSrc, stagedCliProfile, { recursive: true })
    await symlink(join(REPO_ROOT, 'node_modules'), join(stagedCliProfile, 'node_modules'))

    const runCli = async (args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
      try {
        const res = await execFile(process.execPath, [
          '--import', TSX_IMPORT,
          CLI_BIN,
          '--profile', 'octopus-cloud-cli',
          ...args,
        ], {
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
        })
        return { exitCode: 0, stdout: res.stdout, stderr: res.stderr }
      } catch (error) {
        const err = error as { code?: number; stdout?: string; stderr?: string }
        return { exitCode: typeof err.code === 'number' ? err.code : 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
      }
    }

    const cliInvite = await adminClient.createInvitation(adminSessionToken, {
      intendedMemberId: 'member-alice',
      intendedDisplayName: 'Alice Qinghe',
      authorizedProjects: ['proj-qinghe'],
      intendedFeishuPerson: alicePerson,
    })
    const cliClaim = await runCli([
      'enroll-claim',
      '--endpoint', endpointUrl,
      '--ca-file', caPath,
      '--cert-sha256', cert.sha256,
      '--invite-code', cliInvite.inviteCode,
      '--device-label', 'alice-phase-c-cli',
    ])
    expect(cliClaim.exitCode, cliClaim.stderr).toBe(0)
    const cliClaimJson = JSON.parse(cliClaim.stdout) as { enrollmentId: string; verificationCode: string }
    await adminClient.confirmMemberEnrollment(adminSessionToken, {
      enrollmentId: cliClaimJson.enrollmentId,
      verificationCode: cliClaimJson.verificationCode,
    })
    const cliDone = await runCli(['enroll-complete'])
    expect(cliDone.exitCode, cliDone.stderr).toBe(0)

    const capRes = await runCli(['capabilities-phase-c'])
    expect(capRes.exitCode, capRes.stderr).toBe(0)
    const capJson = JSON.parse(capRes.stdout) as { ok: boolean; readiness: CloudPhaseCReadinessSnapshot }
    expect(capJson.ok).toBe(true)
    expect(capJson.readiness.workflows.qualified).toBe(true)

    const clarRes = await runCli(['clarifications-list'])
    expect(clarRes.exitCode, clarRes.stderr).toBe(0)
    expect((JSON.parse(clarRes.stdout) as { clarifications: unknown[] }).clarifications).toHaveLength(1)

    const schedRes = await runCli(['schedules-list'])
    expect(schedRes.exitCode, schedRes.stderr).toBe(0)
    expect((JSON.parse(schedRes.stdout) as { schedules: unknown[] }).schedules).toHaveLength(1)

    const dtRes = await runCli(['dingtalk-status'])
    expect(dtRes.exitCode, dtRes.stderr).toBe(0)
    const dtJson = JSON.parse(dtRes.stdout) as { routeConfig: { attachmentsStatus: string; approvalCardsStatus: string } }
    expect(dtJson.routeConfig.attachmentsStatus).toBe('pending_qualification')
    expect(dtJson.routeConfig.approvalCardsStatus).toBe('desktop_fallback_only')

    // Privileged schedule & DingTalk mutations MUST be rejected locally with exit 3 (`CLI_ROLE_RESTRICTED`)!
    for (const verb of ['schedule-create', 'schedule-stop', 'schedule-reconcile', 'dingtalk-configure', 'dingtalk-participant-confirm', 'dingtalk-group-confirm']) {
      const denied = await runCli([verb])
      expect(denied.exitCode).toBe(3)
      expect(denied.stderr).toContain('CLI_ROLE_RESTRICTED')
    }
  }, 60_000)
})

describe('Phase C manifest derivation for standing teams and v4 workflows', () => {
  it('derives valid standing-team and v4 declarative workflow manifests when supported by target inventory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-phase-c-manifest-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    await writeFile(join(dir, 'guidelines.md'), '# 清河站制度\n按制度执行。', 'utf8')

    const inventory = createLinuxCapabilityInventory({
      runtimeVersion: '0.2.1-alpha.1',
      tenantId: 'tenant-qinghe',
      installedTools: ['ask_user_question', 'read', 'write', 'edit', 'project_material_search', 'save_task_deliverable'],
      installedSkills: [],
      supportedStandingTeams: ['document'],
      workflowsQualified: true,
      availableModelRoutes: [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
      provisionedModelCredentialRefs: ['cred-deepseek-prod'],
      authorizedProjects: ['proj-qinghe'],
    })

    const leadProfile = {
      id: 'emp-doc-lead',
      name: '公文统筹专员',
      responsibility: '统筹清河文档起草与审核',
      instructions: '仅依据核准资料分工。',
      revision: 1,
      defaultModel: { provider: 'deepseek-official', model: 'deepseek-flash' },
      capabilities: { allowedTools: ['read'] },
    }

    const seatNames = ['archivist', 'drafter', 'metric-checker', 'reviewer'] as const
    const seatProfiles = seatNames.map(name => ({
      id: `emp-doc-${name}`,
      name: `清河-${name}`,
      responsibility: `负责 ${name} 职责`,
      instructions: `按清河标准执行 ${name} 任务。`,
      revision: 1,
      defaultModel: { provider: 'deepseek-official', model: 'deepseek-flash' },
      capabilities: { allowedTools: ['read'] },
    }))

    const derivedTeam = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'standing_team',
        team: {
          id: 'document',
          name: '公文协作常设团队',
          description: '清河文档起草团队',
          coordinatorProfileId: 'emp-doc-lead',
          templateOrigin: 'document',
          revision: 1,
        },
        seats: seatNames.map(name => ({
          id: `seat-${name}`,
          teamId: 'document',
          name,
          role: 'teammate' as const,
          profileId: `emp-doc-${name}`,
          duty: `负责 ${name} 职责`,
          routeMode: 'follow_coordinator' as const,
        })),
        profiles: [leadProfile, ...seatProfiles],
      },
      workspaceDir: dir,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: 'tenant-qinghe',
      projectCode: 'proj-qinghe',
      defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-flash' },
      defaultModelCredentialRef: 'cred-deepseek-prod',
      stripLocalOnlyCapabilities: false,
      desiredAudience: {
        dmMode: 'verified_grant_only',
        groupReadable: false,
        groupDeliveryPolicy: 'dm_only',
      },
      inventory,
    })

    expect(derivedTeam.validation.ok, JSON.stringify(derivedTeam.validation.issues)).toBe(true)
    expect(derivedTeam.manifest.sourceKind).toBe('standing_team')
    expect(derivedTeam.manifest.dispatchTarget.kind).toBe('standing_team')
    if (derivedTeam.manifest.dispatchTarget.kind === 'standing_team') {
      expect(derivedTeam.manifest.dispatchTarget.teamId).toBe('document')
    }

    const derivedWorkflow = await deriveCloudReleaseFromLocalAuthoring({
      source: {
        kind: 'workflow',
        workflowId: 'qinghe-application-checklist',
        workflowVersion: '1.0.0',
        profile: leadProfile,
      },
      workspaceDir: dir,
      selectedRelativePaths: ['guidelines.md'],
      guidelinesFile: 'guidelines.md',
      tenantId: 'tenant-qinghe',
      projectCode: 'proj-qinghe',
      defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-flash' },
      defaultModelCredentialRef: 'cred-deepseek-prod',
      stripLocalOnlyCapabilities: false,
      desiredAudience: {
        dmMode: 'verified_grant_only',
        groupReadable: false,
        groupDeliveryPolicy: 'dm_only',
      },
      inventory,
    })

    expect(derivedWorkflow.validation.ok, JSON.stringify(derivedWorkflow.validation.issues)).toBe(true)
    expect(derivedWorkflow.manifest.manifestVersion).toBe(CLOUD_RELEASE_MANIFEST_V4)
    expect(derivedWorkflow.manifest.sourceKind).toBe('workflow')
    expect(derivedWorkflow.manifest.dispatchTarget.kind).toBe('flow')
    if (derivedWorkflow.manifest.dispatchTarget.kind === 'flow') {
      expect(derivedWorkflow.manifest.dispatchTarget.workflowId).toBe('qinghe-application-checklist')
      expect(derivedWorkflow.manifest.dispatchTarget.workflowVersion).toBe('1.0.0')
    }
  })

  it('enforces canonical DingTalk group delivery keys, bot mention intake, group_reply delivery, and non-expansion on IngressService', async () => {
    // 1. Canonical 7-field DingTalk group key round-trip vs preserved 6-field DM key.
    const dmKey = encodeIngressDeliveryKey({
      provider: 'dingtalk',
      appId: 'ding-app-1',
      tenantId: 'corp-1',
      chatId: 'cid-dm-alice',
      senderId: '$:LWCP:alice',
      eventId: 'ev-dm-1',
    })
    expect(JSON.parse(dmKey)).toHaveLength(6)
    expect(parseIngressDeliveryKey(dmKey).chatType).toBeUndefined()

    const grpKey = encodeIngressDeliveryKey({
      provider: 'dingtalk',
      appId: 'ding-app-1',
      tenantId: 'corp-1',
      chatId: 'cid-grp-1',
      senderId: '$:LWCP:alice',
      eventId: 'ev-grp-1',
      chatType: 'group',
    })
    expect(JSON.parse(grpKey)).toHaveLength(7)
    const parsedGrp = parseIngressDeliveryKey(grpKey)
    expect(parsedGrp.chatType).toBe('group')
    expect(encodeIngressDeliveryKey(parsedGrp)).toBe(grpKey)

    // 2. End-to-end IngressService DingTalk group path.
    const dir = await mkdtemp(join(tmpdir(), 'dsh-phase-c-dt-ingress-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const { domains } = await createSqliteStorage(join(dir, 'ingress.sqlite'))
    const ingressStorage = new IngressStorage(await domains.open(ingressDomainSpec))
    const routeStore = new IngressDeploymentRouteStore(await domains.open(ingressDeploymentRouteDomainSpec))
    await routeStore.ensureTenantSeed({ tenantId: 'tenant-a', revisionId: 'rev-1', ingressEnabled: true })
    await routeStore.syncDingTalkGroupRoute({
      tenantId: 'tenant-a',
      action: 'activate',
      routeId: 'dt-grp-route-1',
      clientId: 'ding-app-1',
      corpId: 'corp-1',
      conversationId: 'cid-grp-1',
      projectCode: 'proj-qinghe',
      recipientPolicy: 'group_reply',
      groupReadable: false,
    })

    const sentReplies: IngressDeliveryRecord[] = []
    let feishuAudienceCalls = 0
    const submittedKeys: string[] = []
    const stubClient: TenantDeliveryClient = {
      submitDelivery: async (req) => {
        submittedKeys.push(req.deliveryKey)
        return {
          id: '1',
          type: 'submit_delivery_ack',
          deliveryKey: req.deliveryKey,
          requestId: req.requestId,
          sessionId: 'sess-dt-grp-1',
          status: 'admitted',
        }
      },
      getDelivery: async deliveryKey => ({
        id: '2',
        type: 'get_delivery_ack',
        deliveryKey,
        reconciliation: {
          state: 'completed',
          requestId: 'req-1',
          sessionId: 'sess-dt-grp-1',
          resultText: 'DINGTALK_GROUP_REPLY_CONFIRMED',
        },
      }),
      authorizeResult: async req => ({
        id: '3',
        type: 'authorize_result_ack',
        deliveryKey: req.deliveryKey,
        decision: 'allow',
        reason: null,
        destinationChatId: 'cid-grp-1',
        destinationKind: 'group_reply',
      }),
      cancelDelivery: async deliveryKey => ({
        id: '4',
        type: 'cancel_delivery_ack',
        deliveryKey,
        status: 'cancelled',
      }),
      settleResult: async req => ({
        id: '5',
        type: 'settle_result_ack',
        deliveryKey: req.deliveryKey,
        status: 'sent',
      }),
    }

    const ingress = new IngressService(
      {
        maxStoredDeliveries: 64,
        maxPendingAdmissions: 16,
        maxPromptBytes: 8192,
        maxReplyBytes: 8192,
        maxEventAgeMs: 300_000,
        maxFutureSkewMs: 60_000,
        maxOutboxAttempts: 3,
      },
      ingressStorage,
      { getClient: async () => stubClient },
      {
        sendReply: async (record) => {
          sentReplies.push(record)
          return { messageId: null }
        },
      },
      undefined,
      {
        fetchGroupMembers: async () => {
          feishuAudienceCalls += 1
          return { complete: true, members: [], observedAt: new Date().toISOString() }
        },
      },
    )
    cleanups.push(() => ingress.close())
    ingress.attachDeploymentRouteStore(routeStore, { 'tenant-a': 'op-a' })

    // Verified Alice DM binding exists; Dave has NO binding.
    await ingress.activatePairedBinding({
      bindingKey: encodeOperatorBindingKey('dingtalk', 'ding-app-1', 'corp-1', 'cid-dm-alice', '$:LWCP:alice'),
      operatorId: 'op-a',
      targetTenantId: 'tenant-a',
      provider: 'dingtalk',
      appId: 'ding-app-1',
      tenantId: 'corp-1',
      chatId: 'cid-dm-alice',
      senderId: '$:LWCP:alice',
      verifiedChatType: 'p2p',
      authorizedAt: new Date().toISOString(),
      revokedAt: null,
    })

    const now = Date.now()
    // Unverified Dave in bound DingTalk group MUST be rejected (zero implicit permission expansion).
    await expect(ingress.handleIncomingMessage({
      provider: 'dingtalk',
      appId: 'ding-app-1',
      tenantId: 'corp-1',
      chatId: 'cid-grp-1',
      chatType: 'group',
      senderId: '$:LWCP:dave_unverified',
      eventId: 'ev-dt-grp-dave',
      messageId: 'msg-dt-grp-dave',
      text: 'intruder prompt',
      createTime: now,
      isInAtList: true,
      chatbotUserId: '$:LWCP:bot',
      atUserIds: ['$:LWCP:bot'],
      replyRoute: { kind: 'dingtalk-session-webhook', url: 'https://oapi.dingtalk.com/robot/sendBySession?session=dave', expiresAt: now + 60_000 },
    })).rejects.toThrow(/No active operator binding/)

    // Verified Alice WITHOUT bot mention in group is ignored (marked failed, never submitted).
    await ingress.handleIncomingMessage({
      provider: 'dingtalk',
      appId: 'ding-app-1',
      tenantId: 'corp-1',
      chatId: 'cid-grp-1',
      chatType: 'group',
      senderId: '$:LWCP:alice',
      eventId: 'ev-dt-grp-unmentioned',
      messageId: 'msg-dt-grp-unmentioned',
      text: 'casual chatter without mention',
      createTime: now,
      isInAtList: false,
      chatbotUserId: '$:LWCP:bot',
      atUserIds: [],
      replyRoute: { kind: 'dingtalk-session-webhook', url: 'https://oapi.dingtalk.com/robot/sendBySession?session=chatter', expiresAt: now + 60_000 },
    })

    // Verified Alice WITH bot mention is admitted, dispatched without Feishu audience lookup, and replied via group_reply!
    const admitted = await ingress.handleIncomingMessage({
      provider: 'dingtalk',
      appId: 'ding-app-1',
      tenantId: 'corp-1',
      chatId: 'cid-grp-1',
      chatType: 'group',
      senderId: '$:LWCP:alice',
      eventId: 'ev-dt-grp-alice',
      messageId: 'msg-dt-grp-alice',
      text: 'verified group query',
      createTime: now,
      isInAtList: true,
      chatbotUserId: '$:LWCP:bot',
      atUserIds: ['$:LWCP:bot'],
      replyRoute: { kind: 'dingtalk-session-webhook', url: 'https://oapi.dingtalk.com/robot/sendBySession?session=alice-grp', expiresAt: now + 60_000 },
    })
    expect(parseIngressDeliveryKey(admitted.deliveryKey).chatType).toBe('group')

    await ingress.dispatchPending()
    expect(submittedKeys).toEqual([admitted.deliveryKey])
    expect(feishuAudienceCalls).toBe(0)
    expect(sentReplies).toHaveLength(1)
    expect(sentReplies[0]?.outboxDestinationChatId).toBe('cid-grp-1')
    expect(sentReplies[0]?.outboxReplyText).toBe('DINGTALK_GROUP_REPLY_CONFIRMED')
  })
})

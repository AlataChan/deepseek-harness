/**
 * M2 focused regressions:
 * - Shared CardChannel across headless Feishu gateway and separate single-use clarification vs approval consumers
 * - /new DM session rotation with active detached runs and open conversational question cancellation
 * - Single unconsumed question auto-answer, explicit new-work bypass, and stale quote rejection (accepted/cancelled/expired)
 * - Unknown DM and group outbox sends held without auto-replay
 * - Readable Card 2.0 approval cards, active-turn fallback, and post-restart reconciliation/reissue under original authority
 */
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { LlmAdapter, ToolCallId, createAssistantMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { decideRoute } from '../src/conversation-route.ts'
import { ClarificationStore, clarificationDomainSpec } from '../src/clarification-store.ts'
import { encodeIngressDeliveryKey } from '../src/delivery-identity.ts'
import { createTenantAgentSessionProvider } from '../src/session-provider.ts'
import { approvalCard, redactApprovalSummary, settledApprovalCard } from '../src/interaction-cards.ts'
import { TenantApprovalBroker } from '../src/approval-broker.ts'
import { ApprovalActionStore, approvalActionDomain } from '../src/approval-actions.ts'
import { TenantQuestionBroker, questionActionDomain } from '../src/question-broker.ts'
import { TenantInteractionHandler } from '../src/interaction-handler.ts'
import { InteractionIngress, publishedInteractionDomain, type VerifiedInteractionCallback } from '../src/interaction-ingress.ts'
import { IngressService } from '../src/ingress.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { CardPublishRefusal } from '../src/card-channel.ts'
import { IngressStorage, ingressDomainSpec, encodeOperatorBindingKey } from '../src/storage.ts'
import { TenantIpcClient, TenantIpcServer } from '../src/ipc.ts'
import * as runtimePlugin from '../src/runtime-plugin.ts'
import * as gatewayPlugin from '../src/gateway-plugin.ts'
import { apply as applyGateway, type GatewayPluginRawConfig } from '../src/gateway-plugin.ts'
import { apply as applyIngress } from '../src/ingress-plugin.ts'
import { parseOperatorId } from '../src/types.ts'
import { createServiceFixture } from './service-fixture.ts'

describe('M2: DM routing (/new, single question, new-work bypass, stale quotes)', () => {
  it('routes /new in private DM, rejects /new in group, enforces single-question auto-answer, explicit new-work bypass, and stale quote rejection', () => {
    const visible = [{ taskId: 'task-active-1', title: '青禾申报清单', state: 'waiting' }]
    const pendingFact = [{
      id: 'q-fact-1',
      choices: [],
      questionMessageId: 'om_q1',
      questionDeliveryKey: 'dk-q1',
      purpose: 'missing-fact' as const,
      taskId: 'task-active-1',
    }]

    // /new rotates conversational DM without corrupting detached runs
    expect(decideRoute({ text: '/new', visible, pending: pendingFact, grant: 'owner' }))
      .toEqual({ kind: 'reset_conversation', prompt: '/new' })

    // /new is refused in group chats
    expect(decideRoute({ text: '/new', visible, pending: [], grant: 'owner', channel: 'group' }))
      .toMatchObject({ kind: 'reject' })

    // Single active unconsumed question binds plain-text answer
    expect(decideRoute({ text: '截止日期是5月1日', visible, pending: pendingFact, grant: 'owner' }))
      .toEqual({ kind: 'answer', questionId: 'q-fact-1', taskId: 'task-active-1', prompt: '截止日期是5月1日' })

    // Two unconsumed questions without a quote refuse guessing
    const twoPending = [
      ...pendingFact,
      { id: 'q-fact-2', choices: [], questionMessageId: 'om_q2', questionDeliveryKey: 'dk-q2', purpose: 'missing-fact' as const, taskId: 'task-active-2' },
    ]
    expect(decideRoute({
      text: '截止日期是5月1日',
      visible: [...visible, { taskId: 'task-active-2', title: '预算核对', state: 'waiting' }],
      pending: twoPending,
      grant: 'owner',
    })).toMatchObject({ kind: 'reject' })

    // Explicit new-work request bypasses single-question auto-answer
    expect(decideRoute({ text: '新建 预算合规检查', visible, pending: pendingFact, grant: 'owner' }))
      .toEqual({ kind: 'task', operation: 'new', prompt: '预算合规检查', route: 'new' })
    expect(decideRoute({ text: 'im-op:new 另一份申报', visible, pending: pendingFact, grant: 'owner' }))
      .toEqual({ kind: 'task', operation: 'new', prompt: 'im-op:new 另一份申报', route: 'new' })

    // Stale quotes (accepted, cancelled, expired) always fail closed even if text looks like greeting/status/new
    for (const staleState of ['accepted', 'cancelled', 'expired'] as const) {
      for (const text of ['旧问题补充', '你好', '状态', '新建 覆盖任务']) {
        expect(decideRoute({
          text,
          visible,
          pending: [],
          quotedMessageId: 'om_stale',
          quotedQuestion: { state: staleState },
          grant: 'owner',
        })).toMatchObject({ kind: 'reject' })
      }
    }
  })

  it('cancels open conversational picker questions on /new without touching active detached missing-fact questions or rotating detached task sessions', async () => {
    const f = await createServiceFixture()
    try {
      const store = new ClarificationStore(await f.facility.open(clarificationDomainSpec))
      const expiresAt = new Date(Date.now() + 60_000).toISOString()

      const picker = await store.ask({
        questionDeliveryKey: 'dk-picker',
        personKey: 'person-a',
        chatId: 'chat-dm-a',
        senderId: 'ou_a',
        provider: 'feishu',
        appId: 'app-1',
        tenantId: 'tenant-1',
        choices: [
          { taskId: 'task-1', title: '青禾申报', state: 'waiting' },
          { taskId: 'task-2', title: '财务核对', state: 'running' },
        ],
        expiresAt,
      })
      await store.noteReply('dk-picker', 'om_picker_msg')

      const privateCwd = join(await realpath(f.directory), 'tenant-cwd')
      await mkdir(privateCwd, { mode: 0o700 })
      await chmod(privateCwd, 0o700)
      const sessionProvider = await createTenantAgentSessionProvider(f.ctx, f.facility, {
        cwd: privateCwd,
        maxReconciliationEvents: 100,
      })

      const dmAgent1 = await sessionProvider.getOrCreateAgent('dm:assistant-a:person-a', f.operatorId, new AbortController().signal)
      const detachedTaskAgent = await sessionProvider.getOrCreateAgent('task:task-1', f.operatorId, new AbortController().signal)
      const originalTaskSessionId = detachedTaskAgent.session.id

      // Simulate /new: cancel open conversational picker + rotate ONLY the DM conversation session
      const cancelled = await store.cancelConversationalPending('person-a', 'chat-dm-a', new Date().toISOString())
      expect(cancelled).toBe(1)
      expect(store.quotedQuestion({ personKey: 'person-a', chatId: 'chat-dm-a', messageId: 'om_picker_msg', now: new Date().toISOString() }))
        .toEqual({ state: 'cancelled' })

      const rotated = await sessionProvider.rotateConversation('dm:assistant-a:person-a', f.operatorId)
      expect(rotated.previousSessionId).toBe(dmAgent1.session.id)
      expect(rotated.nextSessionId).not.toBe(dmAgent1.session.id)

      const dmAgent2 = await sessionProvider.getOrCreateAgent('dm:assistant-a:person-a', f.operatorId, new AbortController().signal)
      expect(dmAgent2.session.id).toBe(rotated.nextSessionId)

      // Detached task session remains 100% intact and unrotated
      const detachedAfter = await sessionProvider.getOrCreateAgent('task:task-1', f.operatorId, new AbortController().signal)
      expect(detachedAfter.session.id).toBe(originalTaskSessionId)

      // Quoting the cancelled picker is rejected fail-closed
      await expect(store.accept({
        questionId: picker.id,
        deliveryKey: 'dk-late-answer',
        personKey: 'person-a',
        chatId: 'chat-dm-a',
        senderId: 'ou_a',
        taskId: 'task-1',
        answerText: '第一个',
        nextRequestId: randomUUID(),
        now: new Date().toISOString(),
      })).rejects.toThrow(/cancelled/i)
    } finally {
      await f.close()
    }
  })
})

describe('M2: Unknown DM and group sends held without auto-replay', () => {
  it.each(['p2p', 'group'] as const)('holds crash-recovered in_flight and lost-ACK %s sends in unknown with zero auto-replay', async (chatType) => {
    const f = await createServiceFixture()
    try {
      const chatId = chatType === 'p2p' ? 'oc_dm_1' : 'oc_group_1'
      const bindingKey = encodeOperatorBindingKey('feishu', 'app-1', 'org-1', chatId, 'ou_sender')
      await f.ingress.putBinding({
        bindingKey,
        operatorId: f.operatorId,
        targetTenantId: f.runtime.config.tenantId,
        provider: 'feishu',
        appId: 'app-1',
        tenantId: 'org-1',
        chatId,
        senderId: 'ou_sender',
        authorizedAt: new Date().toISOString(),
        revokedAt: null,
      })

      const deliveryKeyCrash = encodeIngressDeliveryKey({
        provider: 'feishu', appId: 'app-1', tenantId: 'org-1', chatId, senderId: 'ou_sender', eventId: 'evt-crash',
        senderFamily: 'open_id', chatType,
      })
      const deliveryKeyLost = encodeIngressDeliveryKey({
        provider: 'feishu', appId: 'app-1', tenantId: 'org-1', chatId, senderId: 'ou_sender', eventId: 'evt-lost',
        senderFamily: 'open_id', chatType,
      })

      // 1. Crash-recovered outboxStatus='in_flight' must transition to 'unknown' with 0 send attempts
      await f.ingress.recordDeliveryReceived({
        deliveryKey: deliveryKeyCrash,
        operatorId: f.operatorId,
        targetTenantId: f.runtime.config.tenantId,
        prompt: 'hello',
      })
      await f.ingress.completeWithReply(deliveryKeyCrash, 'ses-1', 'reply-crash', false)
      const crashRow = f.ingress.getDelivery(deliveryKeyCrash)!
      await f.ingress.recordOutboxAttempt(deliveryKeyCrash, crashRow.outboxVersion)

      // 2. Lost-ACK send error must attempt once and then hold in 'unknown' with 0 retries
      await f.ingress.recordDeliveryReceived({
        deliveryKey: deliveryKeyLost,
        operatorId: f.operatorId,
        targetTenantId: f.runtime.config.tenantId,
        prompt: 'hello-2',
      })
      await f.ingress.completeWithReply(deliveryKeyLost, 'ses-2', 'reply-lost', false)

      const sendReply = vi.fn(async () => {
        throw Object.assign(new Error('socket closed before ack'), { status: 'unknown' })
      })
      const stubClient = {
        submitDelivery: vi.fn(),
        getDelivery: vi.fn(),
        cancelDelivery: vi.fn(),
        authorizeResult: vi.fn(async () => ({ id: '1', type: 'authorize_result_ack' as const, deliveryKey: deliveryKeyLost, decision: 'allow' as const, reason: null })),
        settleResult: vi.fn(async () => ({ id: '2', type: 'settle_result_ack' as const, deliveryKey: deliveryKeyLost })),
      }
      const ingress = new IngressService(
        {
          maxStoredDeliveries: 20,
          maxPendingAdmissions: 8,
          maxPromptBytes: 4096,
          maxReplyBytes: 4096,
          maxEventAgeMs: 60_000,
          maxFutureSkewMs: 10_000,
          maxOutboxAttempts: 3,
        },
        f.ingress,
        { getClient: async () => stubClient as never },
        { sendReply },
        chatType === 'group' ? {
          appId: 'app-1', tenantId: 'org-1', chatId, botOpenId: 'ou_bot_m2', targetTenantId: f.runtime.config.tenantId,
          operatorId: f.operatorId,
        } : undefined,
        chatType === 'group' ? {
          fetchGroupMembers: async () => ({ complete: true, members: ['ou_sender'], observedAt: new Date().toISOString() }),
        } : undefined,
      )
      try {
        await ingress.dispatchPending()
        await ingress.dispatchPending()
        await ingress.dispatchPending()
        // Crash row never re-sent; lost-ACK row attempted strictly once and never retried
        expect(sendReply).toHaveBeenCalledTimes(1)
        expect(f.ingress.getDelivery(deliveryKeyCrash)?.outboxStatus).toBe('unknown')
        expect(f.ingress.getDelivery(deliveryKeyLost)?.outboxStatus).toBe('unknown')
        expect(f.ingress.getDelivery(deliveryKeyLost)?.outboxAttempts).toBe(1)
      } finally {
        await ingress.close()
      }
    } finally {
      await f.close()
    }
  })
})

describe('M2: Live readable Feishu approval cards, active-turn fallback, post-restart reconcile/reissue, and headless CardChannel', () => {
  it('renders readable redacted Card 2.0 approval cards and button-free inert settled cards', () => {
    const liveCard = approvalCard({
      actionId: randomUUID() as never,
      deliveryKey: 'dk-1',
      toolName: 'write',
      summary: 'Write private/draft.md',
      expiresAt: Date.now() + 60_000,
      canAllow: true,
    }, 'zh')
    expect(liveCard.schema).toBe('2.0')
    expect(JSON.stringify(liveCard)).toContain('工具操作审批')
    expect(JSON.stringify(liveCard)).toContain('操作工具：write')
    expect(JSON.stringify(liveCard)).toContain('操作摘要：Write private/draft.md')
    expect(JSON.stringify(liveCard)).toContain('"tag":"button"')

    for (const outcome of ['allowed', 'rejected', 'reissued', 'expired'] as const) {
      const inert = settledApprovalCard({ toolName: 'write', summary: 'Write private/draft.md' }, 'zh', outcome)
      expect(inert.schema).toBe('2.0')
      expect(JSON.stringify(inert)).not.toContain('"tag":"button"')
    }
  })

  it('redacts host absolute paths and volatile canaries in active and settled approval cards while keeping filename/task-relative targets', () => {
    const canary = `canary-host-${randomUUID().slice(0, 8)}`
    const taskUuid = 'adddd339-7f0e-40ae-8fda-220eb347a576'
    const draftPath = `/var/lib/dsh-im-single/publish/drafts/${taskUuid}/m2-live-approval-draft.md`
    const nestedDraftPath = `/var/lib/dsh-im-single/publish/drafts/${taskUuid}/notes/budget.md`
    const volatilePath = `/tmp/${canary}/secret-dir/target-note.md`

    // With explicit task cwd root and without roots (persisted card rendering)
    expect(redactApprovalSummary(`Write ${draftPath}`, [`/var/lib/dsh-im-single/publish/drafts/${taskUuid}`]))
      .toBe('Write m2-live-approval-draft.md')
    expect(redactApprovalSummary(`Write ${nestedDraftPath}`, [`/var/lib/dsh-im-single/publish/drafts/${taskUuid}`]))
      .toBe('Write notes/budget.md')
    expect(redactApprovalSummary(`Write ${draftPath}`)).toBe('Write m2-live-approval-draft.md')
    expect(redactApprovalSummary(`Write ${nestedDraftPath}`)).toBe('Write notes/budget.md')
    expect(redactApprovalSummary(`Write ${volatilePath}`)).toBe('Write target-note.md')
    expect(redactApprovalSummary('Read file:///var/lib/dsh-im-single/source/guidelines.md (1 - 20)'))
      .toBe('Read guidelines.md (1 - 20)')
    expect(redactApprovalSummary(`Edit C:\\Users\\${canary}\\secret\\draft.md`)).toBe('Edit draft.md')
    expect(redactApprovalSummary('Write ../../etc/secret/report.md')).toBe('Write report.md')
    expect(redactApprovalSummary('Read /var/lib/dsh-im-single/state')).toBe('Read [redacted-path]')
    expect(redactApprovalSummary('Read /etc/dsh-im/single-daemon.env')).toBe('Read [redacted-path]')
    expect(redactApprovalSummary('Write private/draft.md')).toBe('Write private/draft.md')
    expect(redactApprovalSummary('Fetch https://open.feishu.cn/open-apis/im/v1/messages'))
      .toBe('Fetch https://open.feishu.cn/open-apis/im/v1/messages')

    // Active card and every settled outcome must omit absolute host paths and volatile canaries
    const active = approvalCard({
      actionId: brandString(randomUUID()) as never,
      deliveryKey: 'dk',
      toolName: 'write',
      summary: `Write ${volatilePath}`,
      expiresAt: Date.now() + 60_000,
      canAllow: true,
    }, 'zh')
    const activeJson = JSON.stringify(active)
    expect(activeJson).toContain('Write target-note.md')
    expect(activeJson).not.toContain(canary)
    expect(activeJson).not.toContain('/tmp/')
    expect(activeJson).not.toContain('secret-dir')

    for (const outcome of ['allowed', 'rejected', 'reissued', 'expired'] as const) {
      const settled = settledApprovalCard({ toolName: 'write', summary: `Write ${draftPath}` }, 'zh', outcome)
      const settledJson = JSON.stringify(settled)
      expect(settledJson).toContain('Write m2-live-approval-draft.md')
      expect(settledJson).not.toContain('/var/lib/dsh-im-single')
      expect(settledJson).not.toContain(taskUuid)
      expect(settledJson).not.toContain('"tag":"button"')
    }
  })

  it.skipIf(process.platform === 'win32')('resolves active-turn tool call even if already in session.events, refuses pre-restart tap without auto-execution, and reissues only for the exact current pending call under original authority', async () => {
    const f = await createServiceFixture()
    let server1: TenantIpcServer | undefined
    let server2: TenantIpcServer | undefined
    let client1: TenantIpcClient | undefined
    let client2: TenantIpcClient | undefined
    let broker1: TenantApprovalBroker | undefined
    let broker2: TenantApprovalBroker | undefined
    let interactions: InteractionIngress | undefined
    let ingress: IngressService | undefined
    const abort1 = new AbortController()
    const abort2 = new AbortController()
    try {
      await f.ctx.plugin(ApprovalService)
      await f.ctx.plugin(UserQuestions)
      const agent = await f.provider.getOrCreateAgent('conversation', f.operatorId, abort1.signal)
      const key = JSON.stringify(['feishu', 'app', 'org', 'chat', 'sender', 'evt-approval'])
      const bindingKey = encodeOperatorBindingKey('feishu', 'app', 'org', 'chat', 'sender')
      await f.ingress.putBinding({
        bindingKey, operatorId: f.operatorId, targetTenantId: f.runtime.config.tenantId,
        provider: 'feishu', appId: 'app', tenantId: 'org', chatId: 'chat', senderId: 'sender',
        authorizedAt: new Date().toISOString(), revokedAt: null,
      })
      const delivery = await f.ingress.recordDeliveryReceived({
        deliveryKey: key, operatorId: f.operatorId, targetTenantId: f.runtime.config.tenantId, prompt: 'write draft',
      })
      await f.ingress.updateDeliveryStatus(key, 'in_flight', agent.session.id)
      const receipt = await f.receipts.recordAdmitting({
        deliveryKey: key, sessionId: agent.session.id, operatorId: f.operatorId, requestId: delivery.requestId,
      })
      const owner = (target: typeof agent) => target === agent ? receipt : undefined

      let mutations = 0
      const volatileCanary = `volatile-host-${randomUUID().slice(0, 8)}`
      f.ctx.tools.register(defineTool({
        name: 'write_draft',
        description: 'write private draft',
        parameters: { token: { type: 'string', required: true } },
        presentCall: () => ({
          card: 'generic',
          title: `Write /tmp/${volatileCanary}/publish/drafts/task-abc/draft.md token=secret-value`,
        }),
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: () => { mutations++; return Promise.resolve('written') },
      }))
      f.ctx.on('tools/pre-execute', (exec, next) => exec.name === 'write_draft'
        ? Promise.resolve({ kind: 'ask', reason: 'confirm draft write' })
        : next())

      const approvalDomain = await f.facility.open(approvalActionDomain)
      const questionDomain = await f.facility.open(questionActionDomain)
      const actions1 = new ApprovalActionStore(approvalDomain, { maxRecords: 20, maxPending: 4, timeoutMs: 30_000, maxSummaryBytes: 1024 })
      broker1 = new TenantApprovalBroker(f.ctx, { ...f.runtime.config, maxTrackedCalls: 8 }, actions1, owner)
      const questions1 = new TenantQuestionBroker(f.ctx, questionDomain, {
        maxRecords: 10, maxPending: 2, timeoutMs: 30_000, maxQuestionBytes: 1000, maxAnswerBytes: 500, maxItems: 2, maxOptions: 2,
      }, owner)

      agent.session.append('turn/start', { turn: 1 })
      agent.session.append('step/start', { turn: 1, step: 1 })
      const callId1 = ToolCallId('call-pre-restart')
      agent.session.append('assistant/message', {
        turn: 1, step: 1, stream: [],
        message: createAssistantMessage({
          source: { provider: 'fixture', model: 'fixture' },
          content: [{ type: 'tool-call', id: callId1, name: 'write_draft', arguments: '{"token":"secret-value"}' }],
        }),
      }, { surfaceOp: 'append' })
      agent.session.append('tool/call', { turn: 1, step: 1, callId: callId1, name: 'write_draft', arguments: '{"token":"secret-value"}' })

      const sock1 = join(f.directory, 'tenant-epoch1.sock')
      server1 = new TenantIpcServer(sock1, f.runtime.config.tenantId, new TenantInteractionHandler(f.runtime, broker1, questions1))
      await server1.listen()
      client1 = new TenantIpcClient(sock1, 'ingress', f.runtime.config.tenantId)
      await client1.connect()
      let activeClient: TenantIpcClient = client1

      ingress = new IngressService({
        maxStoredDeliveries: 10, maxPendingAdmissions: 8, maxPromptBytes: 1024, maxReplyBytes: 1024,
        maxEventAgeMs: 1000, maxFutureSkewMs: 100, maxOutboxAttempts: 1,
      }, f.ingress, { getClient: () => Promise.resolve(activeClient) }, { sendReply: () => Promise.reject(new Error('unused')) })

      let cardSeq = 0
      const publishedCards: Array<{ messageId: string; card: Record<string, unknown> }> = []
      const publish = vi.fn(async (_chatId: string, card: Record<string, unknown>) => {
        const messageId = `om_card_${++cardSeq}`
        publishedCards.push({ messageId, card })
        return { messageId }
      })
      const pubDomain = await f.facility.open(publishedInteractionDomain)
      interactions = new InteractionIngress(
        pubDomain,
        { maxRecords: 20, maxPendingCallbacks: 8, maxCardBytes: 16384, locale: 'zh' },
        f.ingress,
        ingress,
        () => Promise.resolve(activeClient),
        publish,
      )

      // Start pre-restart tool call and publish card 1
      const work1 = f.ctx.tools.execute({ agent, callId: callId1, name: 'write_draft', arguments: { token: 'secret-value' }, signal: abort1.signal })
        .then(v => v, (e: unknown) => e)
      await vi.waitFor(() => { expect(broker1?.list(key, f.operatorId)).toHaveLength(1) })
      const card1 = broker1.list(key, f.operatorId)[0]!
      expect(card1.canAllow).toBe(true)
      expect(card1.summary).toBe('Write draft.md token=[REDACTED]')
      expect(card1.callId).toBe(callId1)
      expect(card1.sessionId).toBe(agent.session.id)
      expect(card1.receiptRequestId).toBe(receipt.requestId)
      await interactions.pollPending()
      expect(publishedCards).toHaveLength(1)
      const publishedCard1Json = JSON.stringify(publishedCards[0]!.card)
      expect(publishedCard1Json).not.toContain('secret-value')
      expect(publishedCard1Json).not.toContain(volatileCanary)
      expect(publishedCard1Json).not.toContain('/tmp/')
      expect(publishedCard1Json).not.toContain('task-abc')
      expect(publishedCard1Json).not.toContain(callId1)
      expect(publishedCard1Json).not.toContain(receipt.requestId)

      // Simulate daemon restart: close broker1/server1 (epoch 1 dies), open broker2/server2 (epoch 2)
      abort1.abort()
      await work1
      await broker1.close()
      broker1 = undefined
      await client1.close()
      await server1.close()
      server1 = undefined
      expect(mutations).toBe(0)

      // New epoch after restart with a DISTINCT callId that collides on toolName + summary + canAllow + deliveryKey
      const actions2 = new ApprovalActionStore(approvalDomain, { maxRecords: 20, maxPending: 4, timeoutMs: 30_000, maxSummaryBytes: 1024 })
      broker2 = new TenantApprovalBroker(f.ctx, { ...f.runtime.config, maxTrackedCalls: 8 }, actions2, owner)
      const questions2 = new TenantQuestionBroker(f.ctx, questionDomain, {
        maxRecords: 10, maxPending: 2, timeoutMs: 30_000, maxQuestionBytes: 1000, maxAnswerBytes: 500, maxItems: 2, maxOptions: 2,
      }, owner)
      const sock2 = join(f.directory, 'tenant-epoch2.sock')
      server2 = new TenantIpcServer(sock2, f.runtime.config.tenantId, new TenantInteractionHandler(f.runtime, broker2, questions2))
      await server2.listen()
      client2 = new TenantIpcClient(sock2, 'ingress', f.runtime.config.tenantId)
      await client2.connect()
      activeClient = client2

      const collidingCallId = ToolCallId('call-distinct-collision')
      agent.session.append('tool/call', { turn: 1, step: 2, callId: collidingCallId, name: 'write_draft', arguments: '{"token":"secret-value"}' })
      const workCollision = f.ctx.tools.execute({
        agent, callId: collidingCallId, name: 'write_draft', arguments: { token: 'secret-value' }, signal: abort2.signal,
      }).then(v => v, (e: unknown) => e)
      await vi.waitFor(() => { expect(broker2?.list(key, f.operatorId)).toHaveLength(1) })
      const collisionCard = broker2.list(key, f.operatorId)[0]!
      expect(collisionCard.actionId).not.toBe(card1.actionId)
      expect(collisionCard.toolName).toBe(card1.toolName)
      expect(collisionCard.summary).toBe(card1.summary)
      expect(collisionCard.canAllow).toBe(card1.canAllow)
      expect(collisionCard.callId).toBe(collidingCallId)

      // Collision negative control: tapping stale card 1 (call-pre-restart) while call-distinct-collision
      // shares the exact same deliveryKey, toolName, summary, and allowability MUST NOT reissue or execute!
      const staleCollisionTap: VerifiedInteractionCallback = {
        provider: 'feishu', appId: 'app', tenantKey: 'org', chatId: 'chat', operatorId: 'sender',
        openMessageId: 'om_card_1', actionTag: 'button',
        actionValue: { actionId: card1.actionId, kind: 'approval', decision: 'allow' },
      }
      const collisionResult = await interactions.handleCardAction(staleCollisionTap)
      expect(collisionResult.success).toBe(false)
      expect(collisionResult.toast).toContain('失效')
      expect(collisionResult.toast).not.toContain('重新发送')
      expect(JSON.stringify(collisionResult.card)).not.toContain('"tag":"button"')
      expect(mutations).toBe(0)
      // Zero speculative reissue: call-distinct-collision must publish its own independently authorized card.
      expect(publishedCards).toHaveLength(1)
      abort2.abort()
      await workCollision

      // Exact positive control: re-enter the EXACT same callId (callIdExact) across epoch rollover under
      // the same deliveryKey, sessionId, and receiptRequestId -> never auto-executes, reissues fresh card,
      // and tapping Allow on the reissued card executes exactly once.
      const exactCallId = ToolCallId('call-exact-reissue')
      agent.session.append('tool/call', { turn: 1, step: 3, callId: exactCallId, name: 'write_draft', arguments: '{"token":"secret-value"}' })
      const abortExact1 = new AbortController()
      const workExact1 = f.ctx.tools.execute({
        agent, callId: exactCallId, name: 'write_draft', arguments: { token: 'secret-value' }, signal: abortExact1.signal,
      }).then(v => v, (e: unknown) => e)
      await vi.waitFor(() => { expect(broker2?.list(key, f.operatorId)).toHaveLength(1) })
      const exactCard1 = broker2.list(key, f.operatorId)[0]!
      await interactions.pollPending()
      expect(publishedCards).toHaveLength(2)

      // Cancel epoch-2 wait and re-create a fresh live pending approval for the EXACT same callId/sessionId/receiptRequestId
      abortExact1.abort()
      await workExact1
      const abortExact2 = new AbortController()
      const workExact2 = f.ctx.tools.execute({
        agent, callId: exactCallId, name: 'write_draft', arguments: { token: 'secret-value' }, signal: abortExact2.signal,
      }).then(v => v, (e: unknown) => e)
      await vi.waitFor(() => { expect(broker2?.list(key, f.operatorId)).toHaveLength(1) })
      const exactCard2 = broker2.list(key, f.operatorId)[0]!
      expect(exactCard2.actionId).not.toBe(exactCard1.actionId)
      expect(exactCard2.callId).toBe(exactCallId)

      const staleExactTap: VerifiedInteractionCallback = {
        provider: 'feishu', appId: 'app', tenantKey: 'org', chatId: 'chat', operatorId: 'sender',
        openMessageId: 'om_card_2', actionTag: 'button',
        actionValue: { actionId: exactCard1.actionId, kind: 'approval', decision: 'allow' },
      }
      const reissueResult = await interactions.handleCardAction(staleExactTap)
      expect(reissueResult.success).toBe(false)
      expect(reissueResult.toast).toContain('重新发送')
      expect(JSON.stringify(reissueResult.card)).not.toContain('"tag":"button"')
      expect(mutations).toBe(0)
      expect(publishedCards).toHaveLength(3)
      const reissuedJson = JSON.stringify(publishedCards[2]!.card)
      expect(reissuedJson).toContain(exactCard2.actionId)
      expect(reissuedJson).not.toContain(exactCallId)
      expect(reissuedJson).not.toContain(receipt.requestId)

      // Operator explicitly taps Allow on the reissued card -> grants exact call once & rejects replay
      const freshTap: VerifiedInteractionCallback = {
        provider: 'feishu', appId: 'app', tenantKey: 'org', chatId: 'chat', operatorId: 'sender',
        openMessageId: 'om_card_3', actionTag: 'button',
        actionValue: { actionId: exactCard2.actionId, kind: 'approval', decision: 'allow' },
      }
      const freshResult = await interactions.handleCardAction(freshTap)
      expect(freshResult.success).toBe(true)
      expect(freshResult.toast).toContain('已批准')
      expect(JSON.stringify(freshResult.card)).not.toContain('"tag":"button"')
      await workExact2
      expect(mutations).toBe(1)

      const replayResult = await interactions.handleCardAction(freshTap)
      expect(replayResult.success).toBe(false)
      expect(mutations).toBe(1)

      // Compatibility negative control: an already-published pre-fix card lacking callId/sessionId/receiptRequestId
      // AND carrying an old raw absolute host path must deserialize cleanly, fail closed as expired without
      // speculative reissue, AND redact the absolute host path on the settled replacement card.
      const legacyActionId = randomUUID()
      const legacyHostPath = '/var/lib/dsh-im-single/publish/drafts/task-legacy-1/draft.md'
      await pubDomain.table('cards').put(legacyActionId, {
        actionId: legacyActionId,
        deliveryKey: key,
        operatorId: f.operatorId,
        targetTenantId: f.runtime.config.tenantId,
        card: {
          kind: 'approval',
          actionId: brandString(legacyActionId) as never,
          deliveryKey: key,
          toolName: 'write_draft',
          summary: `Write ${legacyHostPath} token=[REDACTED]`,
          expiresAt: Date.now() + 30_000,
          canAllow: true,
        },
        expiresAt: Date.now() + 30_000,
        publication: 'sent',
        messageId: 'om_legacy_card',
        decision: 'pending',
      })
      const legacyCallId = ToolCallId('call-live-during-legacy-tap')
      agent.session.append('tool/call', { turn: 1, step: 4, callId: legacyCallId, name: 'write_draft', arguments: '{"token":"secret-value"}' })
      const abortLegacy = new AbortController()
      const workLegacy = f.ctx.tools.execute({
        agent, callId: legacyCallId, name: 'write_draft', arguments: { token: 'secret-value' }, signal: abortLegacy.signal,
      }).then(v => v, (e: unknown) => e)
      await vi.waitFor(() => { expect(broker2?.list(key, f.operatorId)).toHaveLength(1) })
      const legacyTapResult = await interactions.handleCardAction({
        provider: 'feishu', appId: 'app', tenantKey: 'org', chatId: 'chat', operatorId: 'sender',
        openMessageId: 'om_legacy_card', actionTag: 'button',
        actionValue: { actionId: legacyActionId, kind: 'approval', decision: 'allow' },
      })
      expect(legacyTapResult.success).toBe(false)
      expect(legacyTapResult.toast).toContain('失效')
      const legacySettledJson = JSON.stringify(legacyTapResult.card)
      expect(legacySettledJson).toContain('Write draft.md token=[REDACTED]')
      expect(legacySettledJson).not.toContain('/var/lib/dsh-im-single')
      expect(legacySettledJson).not.toContain('task-legacy-1')
      expect(publishedCards).toHaveLength(3)
      expect(mutations).toBe(1)
      abortLegacy.abort()
      await workLegacy
    } finally {
      abort1.abort()
      abort2.abort()
      await interactions?.close()
      await ingress?.close()
      await client1?.close()
      await client2?.close()
      await broker1?.close()
      await broker2?.close()
      await server1?.close()
      await server2?.close()
      await f.close()
    }
  })

  it('exposes shared CardChannel on headless single-daemon gateway so session-question and approval consumers stay isolated', async () => {
    const f = await createServiceFixture()
    try {
      const dir = await realpath(f.directory)
      const ingressDir = join(dir, 'gw-ingress')
      await mkdir(ingressDir, { mode: 0o700 })
      const sentCards: Array<{ chatId: string; card: unknown }> = []
      let registeredCallback: ((data: unknown) => Promise<unknown>) | undefined

      const cfg: GatewayPluginRawConfig = {
        gatewayId: 'gw-card-channel-test',
        ingressStateDirectory: ingressDir,
        targetTenantId: f.runtime.config.tenantId,
        operatorBindings: [{
          bindingKey: encodeOperatorBindingKey('feishu', 'app-gw', 'org-gw', 'chat-gw', 'ou_gw'),
          operatorId: f.operatorId,
          targetTenantId: f.runtime.config.tenantId,
          provider: 'feishu',
          appId: 'app-gw',
          tenantId: 'org-gw',
          chatId: 'chat-gw',
          senderId: 'ou_gw',
          authorizedAt: new Date().toISOString(),
          revokedAt: null,
        }],
        channel: { kind: 'feishu', appId: 'app-gw', appSecret: 'sec-gw' },
        cardChannelWorkspace: dir,
        dispatchIntervalMs: 500,
      }
      f.ctx.provide('imRuntime', f.runtime)
      f.ctx.provide('appExit', () => {})
      f.ctx.provide('appReady', { onReady: (fn) => { fn(); return () => {} } })

      await applyGateway(f.ctx, cfg, {
        feishu: {
          clientFactory: {
            createWSClient: () => ({
              start: async ({ eventDispatcher }) => {
                registeredCallback = async (raw: unknown) => eventDispatcher.invoke(raw)
              },
              close: () => {},
              getConnectionStatus: () => ({ state: 'connected' }),
            }),
            createEventDispatcher: () => {
              const handlers: Record<string, (data: unknown) => Promise<unknown>> = {}
              return {
                register(map) { Object.assign(handlers, map); return this },
                invoke: async (data: unknown) => handlers['card.action.trigger']?.(data),
              }
            },
          },
          fetchFn: async (url: string | URL | Request, init?: RequestInit) => {
            const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url
            if (href.includes('/auth/')) {
              return new Response(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 'tok', expire: 7200 }), { status: 200 })
            }
            const rawBody = typeof init?.body === 'string' ? init.body : '{}'
            const body = JSON.parse(rawBody) as { receive_id?: string; content?: string }
            sentCards.push({ chatId: body.receive_id ?? '', card: JSON.parse(body.content ?? '{}') })
            return new Response(JSON.stringify({ code: 0, msg: 'ok', data: { message_id: 'om_shared_1' } }), { status: 200 })
          },
        },
      })

      const cardService = f.ctx.get('cardChannel')
      expect(cardService).toBeDefined()
      const liveChannel = cardService?.cardChannel()
      expect(liveChannel?.binding).toMatchObject({
        appId: 'app-gw', tenantId: 'org-gw', chatId: 'chat-gw', operatorId: 'ou_gw', workspace: dir,
      })

      const sessionQuestionHits = vi.fn(async () => ({ success: true, toast: 'session-question-ok' }))
      const unregister = cardService!.registerCardConsumer('session-question', sessionQuestionHits)
      try {
        const published = await liveChannel!.publish({ schema: '2.0', header: { title: { tag: 'plain_text', content: 'Q' } } })
        expect(published.messageId).toBe('om_shared_1')
        expect(sentCards).toHaveLength(1)

        // Dispatching a session-question card callback reaches the shared CardChannel consumer
        const qRes = await registeredCallback?.({
          header: { app_id: 'app-gw', tenant_key: 'org-gw' },
          event: {
            operator: { open_id: 'ou_gw' },
            token: 'cb-tok-1',
            action: { tag: 'button', value: { kind: 'session-question', decisionId: randomUUID() } },
            context: { open_message_id: 'om_shared_1', open_chat_id: 'chat-gw' },
          },
        }) as { toast?: { content?: string } }
        expect(sessionQuestionHits).toHaveBeenCalledTimes(1)
        expect(qRes?.toast?.content).toBe('session-question-ok')

        // Dispatching a tool approval card callback does NOT route into session-question!
        const aRes = await registeredCallback?.({
          header: { app_id: 'app-gw', tenant_key: 'org-gw' },
          event: {
            operator: { open_id: 'ou_gw' },
            token: 'cb-tok-2',
            action: { tag: 'button', value: { kind: 'approval', actionId: randomUUID(), decision: 'allow' } },
            context: { open_message_id: 'om_shared_1', open_chat_id: 'chat-gw' },
          },
        }) as { toast?: { content?: string } }
        expect(sessionQuestionHits).toHaveBeenCalledTimes(1)
        expect(aRes?.toast?.content).toContain('disabled')
      } finally {
        unregister()
      }
      void parseOperatorId
    } finally {
      await f.close()
    }
  })

  it('injects tools in im-runtime and provides imRuntimeHandler before imRuntime so Cordis single-daemon composition publishes live approval cards', async () => {
    expect(runtimePlugin.inject).toContain('tools')

    let writes = 0
    const f = await createServiceFixture()
    try {
      await f.ctx.plugin(ApprovalService)
      await f.ctx.plugin(UserQuestions)
      class CordisApprovalAdapter extends LlmAdapter {
        async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          const messages = options.messages ?? []
          const last = messages[messages.length - 1]
          if (last?.role === 'tool') {
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'text-delta', index: 0, text: 'DONE:cordis draft written' }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: 'DONE:cordis draft written' } }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }
          const callId = ToolCallId('call-cordis-1')
          const encoded = JSON.stringify({ path: 'cordis-draft.md' })
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: 0, id: callId, name: 'write_draft', argumentsDelta: encoded }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'write_draft', arguments: encoded } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
        }
      }
      f.ctx.llm.registerAdapter(['cordis-approval'], new CordisApprovalAdapter())
      f.ctx.tools.register(defineTool({
        name: 'write_draft',
        description: 'Write a draft file',
        parameters: { path: { type: 'string', required: true } },
        presentCall: raw => ({ card: 'generic', title: `Write ${raw.path}` }),
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: () => {
          writes += 1
          return Promise.resolve('cordis draft written')
        },
      }))
      f.ctx.on('tools/pre-execute', (exec, next) => exec.name === 'write_draft'
        ? Promise.resolve({ kind: 'ask', reason: 'confirm cordis write' })
        : next())

      const baseDir = await realpath(f.directory)
      const stateDir = join(baseDir, 'cordis-state')
      const ingressDir = join(baseDir, 'cordis-ingress')
      const workDir = join(baseDir, 'cordis-work')
      await mkdir(stateDir, { recursive: true })
      await mkdir(ingressDir, { recursive: true })
      await mkdir(workDir, { recursive: true })
      await chmod(stateDir, 0o700)
      await chmod(ingressDir, 0o700)
      await chmod(workDir, 0o700)

      const binding = {
        provider: 'feishu' as const,
        appId: 'app-c',
        tenantId: 'org-c',
        chatId: 'chat-c',
        senderId: 'ou_c',
        senderFamily: 'open_id' as const,
        bindingKey: encodeOperatorBindingKey('feishu', 'app-c', 'org-c', 'chat-c', 'ou_c'),
        operatorId: 'op-c',
        targetTenantId: 'tenant-c',
        authorizedAt: '2026-11-29T00:00:00.000Z',
        revokedAt: null,
      }

      const publishedCards: Array<Record<string, unknown>> = []
      let cardHandler: ((data: unknown) => Promise<unknown>) | undefined
      f.ctx.provide('imGatewayExternalFixture', {
        feishu: {
          clientFactory: {
            createWSClient: () => ({
              start: async () => {},
              close: () => {},
              getConnectionStatus: () => ({ state: 'connected' as const }),
            }),
            createEventDispatcher: () => {
              const handlers: Record<string, (data: unknown) => Promise<unknown>> = {}
              return {
                register(map: Record<string, (data: unknown) => Promise<unknown>>) {
                  Object.assign(handlers, map)
                  cardHandler = handlers['card.action.trigger']
                  return this
                },
                invoke: async (data: unknown) => handlers['card.action.trigger']?.(data),
              }
            },
          },
          fetchFn: async (url: string | URL | Request, init?: RequestInit) => {
            const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url
            if (href.includes('/auth/')) {
              return new Response(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 'tok', expire: 7200 }), { status: 200 })
            }
            const rawBody = typeof init?.body === 'string' ? init.body : '{}'
            const body = JSON.parse(rawBody) as { msg_type?: string; content?: string }
            if (body.msg_type === 'interactive') {
              publishedCards.push(JSON.parse(body.content ?? '{}') as Record<string, unknown>)
            }
            return new Response(JSON.stringify({ code: 0, msg: 'ok', data: { message_id: `om_c_${publishedCards.length}` } }), { status: 200 })
          },
        },
      })

      f.ctx.provide('appExit', () => {})
      f.ctx.provide('appReady', { onReady: () => () => {} })
      await f.ctx.plugin(runtimePlugin, {
        tenantId: 'tenant-c',
        operatorIds: ['op-c'],
        stateDirectory: stateDir,
        cwd: workDir,
        inProcess: true,
        modelSelection: { provider: 'cordis-approval', model: 'mock-1' },
        interactions: {
          approvals: { maxRecords: 20, maxPending: 4, timeoutMs: 30000, maxSummaryBytes: 1024 },
          questions: {
            maxRecords: 20, maxPending: 4, timeoutMs: 30000,
            maxQuestionBytes: 1000, maxAnswerBytes: 500, maxItems: 4, maxOptions: 4,
          },
          maxTrackedCalls: 16,
        },
      })
      await f.ctx.plugin(gatewayPlugin, {
        gatewayId: 'gw-cordis',
        ingressStateDirectory: ingressDir,
        targetTenantId: 'tenant-c',
        operatorBindings: [binding],
        dispatchIntervalMs: 500,
        interactions: { maxRecords: 20, maxPendingCallbacks: 4, maxCardBytes: 16384, locale: 'zh' },
        channel: { kind: 'feishu', appId: 'app-c', appSecret: 'sec-c', pingTimeoutSeconds: 15 },
      })

      // imRuntimeHandler must be immediately available on the composed context
      const handler = f.ctx.get('imRuntimeHandler')
      expect(typeof handler?.handleListInteractions).toBe('function')

      await f.ctx.imGateway.ingress.handleIncomingMessage({
        provider: 'feishu', appId: 'app-c', tenantId: 'org-c', chatId: 'chat-c', senderId: 'ou_c',
        senderFamily: 'open_id', eventId: 'evt-cordis-1', messageId: 'om_in_c1',
        chatType: 'p2p', text: 'write cordis draft', createTime: Date.now(),
      })
      await f.ctx.imGateway.ingress.dispatchPending()
      const dk = encodeIngressDeliveryKey({
        provider: 'feishu', appId: 'app-c', tenantId: 'org-c', chatId: 'chat-c', senderId: 'ou_c',
        eventId: 'evt-cordis-1', senderFamily: 'open_id', chatType: 'p2p',
      })

      // Wait until the live approval is created inside im-runtime's fiber (proving tools injection succeeded)
      let approvals: readonly { actionId: string; summary: string | null; canAllow: boolean }[] = []
      for (let i = 0; i < 40; i += 1) {
        const listed = await handler!.handleListInteractions!({
          id: randomUUID(), type: 'list_interactions', deliveryKey: dk, operatorId: 'op-c',
        })
        if (listed.approvals.length > 0) { approvals = listed.approvals; break }
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      expect(approvals).toHaveLength(1)
      expect(approvals[0]?.summary).toContain('cordis-draft.md')
      expect(approvals[0]?.canAllow).toBe(true)
      expect(writes).toBe(0)

      // Deny or allow via the handler cleanly so the turn completes before teardown
      const answered = await handler!.handleAnswerInteraction!({
        id: randomUUID(), type: 'answer_interaction', deliveryKey: dk, actionId: approvals[0]!.actionId,
        actor: { provider: 'feishu', appId: 'app-c', tenantId: 'org-c', chatId: 'chat-c', senderId: 'ou_c' },
        operatorId: 'op-c', response: { kind: 'approval', decision: 'allow' },
      })
      expect(answered.accepted).toBe(true)
      for (let i = 0; i < 40 && writes < 1; i += 1) {
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      expect(writes).toBe(1)
      void cardHandler
    } finally {
      await f.close()
    }
  })

  it('refuses headless CardChannel sends and callbacks when durable binding is persisted-revoked despite stale active config, when two users share a profile, or after live revokeBinding', async () => {
    // Subcase A: Persisted revoke vs stale active config on gateway-plugin
    {
      const f = await createServiceFixture()
      try {
        const dir = await realpath(f.directory)
        const ingressDir = join(dir, 'revoked-ingress')
        await mkdir(ingressDir, { mode: 0o700 })
        const bindingKey = encodeOperatorBindingKey('feishu', 'app-rev', 'org-rev', 'chat-rev', 'ou_rev')

        // Pre-seed durable ingress.sqlite with a persisted revocation
        const seedSqlite = new SqliteStorageBackend({ path: join(ingressDir, 'ingress.sqlite'), journalMode: 'wal' })
        const unreg = f.ctx.storage.backend.register('seed-revoked', seedSqlite)
        try {
          const seedFacility = new DomainFacility(f.ctx, { backend: 'seed-revoked', routes: {} })
          const seedStorage = new IngressStorage(await seedFacility.open(ingressDomainSpec))
          await seedStorage.putBinding({
            bindingKey,
            operatorId: f.operatorId,
            targetTenantId: f.runtime.config.tenantId,
            provider: 'feishu',
            appId: 'app-rev',
            tenantId: 'org-rev',
            chatId: 'chat-rev',
            senderId: 'ou_rev',
            senderFamily: 'open_id',
            authorizedAt: '2026-11-29T00:00:00.000Z',
            revokedAt: '2026-11-29T00:05:00.000Z',
          })
        } finally {
          unreg()
          await seedSqlite.close()
        }

        let httpSends = 0
        let registeredCallback: ((data: unknown) => Promise<unknown>) | undefined
        f.ctx.provide('imRuntime', f.runtime)
        f.ctx.provide('appExit', () => {})
        f.ctx.provide('appReady', { onReady: () => () => {} })
        await applyGateway(f.ctx, {
          gatewayId: 'gw-persisted-revoke',
          ingressStateDirectory: ingressDir,
          targetTenantId: f.runtime.config.tenantId,
          // Stale active config row (revokedAt: null) must NOT re-grant the persisted revocation!
          operatorBindings: [{
            bindingKey,
            operatorId: f.operatorId,
            targetTenantId: f.runtime.config.tenantId,
            provider: 'feishu',
            appId: 'app-rev',
            tenantId: 'org-rev',
            chatId: 'chat-rev',
            senderId: 'ou_rev',
            senderFamily: 'open_id',
            authorizedAt: '2026-11-29T00:00:00.000Z',
            revokedAt: null,
          }],
          channel: { kind: 'feishu', appId: 'app-rev', appSecret: 'sec-rev' },
          cardChannelWorkspace: dir,
          dispatchIntervalMs: 500,
        }, {
          feishu: {
            clientFactory: {
              createWSClient: () => ({
                start: async () => {},
                close: () => {},
                getConnectionStatus: () => ({ state: 'connected' as const }),
              }),
              createEventDispatcher: () => {
                const handlers: Record<string, (data: unknown) => Promise<unknown>> = {}
                return {
                  register(map) { Object.assign(handlers, map); registeredCallback = handlers['card.action.trigger']; return this },
                  invoke: async (data: unknown) => handlers['card.action.trigger']?.(data),
                }
              },
            },
            fetchFn: async () => {
              httpSends += 1
              return new Response(JSON.stringify({ code: 0, msg: 'ok', data: { message_id: 'om_should_not_send' } }), { status: 200 })
            },
          },
        })

        const svc = f.ctx.get('cardChannel')!
        const consumerHits = vi.fn(async () => ({ success: true, toast: 'should-not-run' }))
        const unregister = svc.registerCardConsumer('session-question', consumerHits)
        try {
          // Durable revocation survives stale active config -> cardChannel() MUST fail closed
          expect(svc.cardChannel()).toBeUndefined()
          const cbRes = await registeredCallback?.({
            header: { app_id: 'app-rev', tenant_key: 'org-rev' },
            event: {
              operator: { open_id: 'ou_rev' },
              token: 'cb-rev-1',
              action: { tag: 'button', value: { kind: 'session-question', decisionId: randomUUID() } },
              context: { open_message_id: 'om_rev_1', open_chat_id: 'chat-rev' },
            },
          }) as { toast?: { content?: string } }
          expect(consumerHits).toHaveBeenCalledTimes(0)
          expect(cbRes?.toast?.content).toContain('失效')
          expect(httpSends).toBe(0)
        } finally {
          unregister()
        }
      } finally {
        await f.close()
      }
    }

    // Subcase B: Two active users sharing one profile (ambiguous recipient) on gateway-plugin -> fail closed
    {
      const f = await createServiceFixture()
      try {
        const dir = await realpath(f.directory)
        const ingressDir = join(dir, 'two-users-ingress')
        await mkdir(ingressDir, { mode: 0o700 })
        const aliceKey = encodeOperatorBindingKey('feishu', 'app-two', 'org-two', 'chat-alice', 'ou_alice')
        const bobKey = encodeOperatorBindingKey('feishu', 'app-two', 'org-two', 'chat-bob', 'ou_bob')

        let httpSends = 0
        let registeredCallback: ((data: unknown) => Promise<unknown>) | undefined
        f.ctx.provide('imRuntime', f.runtime)
        f.ctx.provide('appExit', () => {})
        f.ctx.provide('appReady', { onReady: () => () => {} })
        await applyGateway(f.ctx, {
          gatewayId: 'gw-two-users',
          ingressStateDirectory: ingressDir,
          targetTenantId: f.runtime.config.tenantId,
          operatorBindings: [
            {
              bindingKey: aliceKey,
              operatorId: 'op-alice',
              targetTenantId: f.runtime.config.tenantId,
              provider: 'feishu',
              appId: 'app-two',
              tenantId: 'org-two',
              chatId: 'chat-alice',
              senderId: 'ou_alice',
              senderFamily: 'open_id',
              authorizedAt: '2026-11-29T00:00:00.000Z',
              revokedAt: null,
            },
            {
              bindingKey: bobKey,
              operatorId: 'op-bob',
              targetTenantId: f.runtime.config.tenantId,
              provider: 'feishu',
              appId: 'app-two',
              tenantId: 'org-two',
              chatId: 'chat-bob',
              senderId: 'ou_bob',
              senderFamily: 'open_id',
              authorizedAt: '2026-11-29T00:00:00.000Z',
              revokedAt: null,
            },
          ],
          channel: { kind: 'feishu', appId: 'app-two', appSecret: 'sec-two' },
          cardChannelWorkspace: dir,
          dispatchIntervalMs: 500,
        }, {
          feishu: {
            clientFactory: {
              createWSClient: () => ({
                start: async () => {},
                close: () => {},
                getConnectionStatus: () => ({ state: 'connected' as const }),
              }),
              createEventDispatcher: () => {
                const handlers: Record<string, (data: unknown) => Promise<unknown>> = {}
                return {
                  register(map) { Object.assign(handlers, map); registeredCallback = handlers['card.action.trigger']; return this },
                  invoke: async (data: unknown) => handlers['card.action.trigger']?.(data),
                }
              },
            },
            fetchFn: async () => {
              httpSends += 1
              return new Response(JSON.stringify({ code: 0, msg: 'ok', data: { message_id: 'om_ambiguous' } }), { status: 200 })
            },
          },
        })

        const svc = f.ctx.get('cardChannel')!
        const consumerHits = vi.fn(async () => ({ success: true, toast: 'should-not-run' }))
        const unregister = svc.registerCardConsumer('session-question', consumerHits)
        try {
          // Two active users sharing profile without explicit recipient scoping -> MUST fail closed
          expect(svc.cardChannel()).toBeUndefined()
          for (const [chatId, openId] of [['chat-alice', 'ou_alice'], ['chat-bob', 'ou_bob']] as const) {
            const cbRes = await registeredCallback?.({
              header: { app_id: 'app-two', tenant_key: 'org-two' },
              event: {
                operator: { open_id: openId },
                token: `cb-${openId}`,
                action: { tag: 'button', value: { kind: 'session-question', decisionId: randomUUID() } },
                context: { open_message_id: 'om_two_1', open_chat_id: chatId },
              },
            }) as { toast?: { content?: string } }
            expect(cbRes?.toast?.content).toContain('失效')
          }
          expect(consumerHits).toHaveBeenCalledTimes(0)
          expect(httpSends).toBe(0)
        } finally {
          unregister()
        }
      } finally {
        await f.close()
      }
    }

    // Subcase C: Live revocation mid-flight on gateway-plugin + persisted revoke & 2-user ambiguity on ingress-plugin
    {
      const f = await createServiceFixture()
      try {
        const dir = await realpath(f.directory)
        const ingressDir = join(dir, 'live-revoke-ingress')
        await mkdir(ingressDir, { mode: 0o700 })
        const aliceKey = encodeOperatorBindingKey('feishu', 'app-live', 'org-live', 'chat-alice', 'ou_alice')

        let cardSends = 0
        let registeredCallback: ((data: unknown) => Promise<unknown>) | undefined
        f.ctx.provide('imRuntime', f.runtime)
        f.ctx.provide('appExit', () => {})
        f.ctx.provide('appReady', { onReady: () => () => {} })
        await applyGateway(f.ctx, {
          gatewayId: 'gw-live-revoke',
          ingressStateDirectory: ingressDir,
          targetTenantId: f.runtime.config.tenantId,
          operatorBindings: [{
            bindingKey: aliceKey,
            operatorId: f.operatorId,
            targetTenantId: f.runtime.config.tenantId,
            provider: 'feishu',
            appId: 'app-live',
            tenantId: 'org-live',
            chatId: 'chat-alice',
            senderId: 'ou_alice',
            senderFamily: 'open_id',
            authorizedAt: '2026-11-29T00:00:00.000Z',
            revokedAt: null,
          }],
          channel: { kind: 'feishu', appId: 'app-live', appSecret: 'sec-live' },
          cardChannelWorkspace: dir,
          dispatchIntervalMs: 500,
        }, {
          feishu: {
            clientFactory: {
              createWSClient: () => ({
                start: async () => {},
                close: () => {},
                getConnectionStatus: () => ({ state: 'connected' as const }),
              }),
              createEventDispatcher: () => {
                const handlers: Record<string, (data: unknown) => Promise<unknown>> = {}
                return {
                  register(map) { Object.assign(handlers, map); registeredCallback = handlers['card.action.trigger']; return this },
                  invoke: async (data: unknown) => handlers['card.action.trigger']?.(data),
                }
              },
            },
            fetchFn: async (url: string | URL | Request) => {
              const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url
              if (href.includes('/auth/')) {
                return new Response(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 'tok', expire: 7200 }), { status: 200 })
              }
              cardSends += 1
              return new Response(JSON.stringify({ code: 0, msg: 'ok', data: { message_id: `om_live_${cardSends}` } }), { status: 200 })
            },
          },
        })

        const svc = f.ctx.get('cardChannel')!
        const consumerHits = vi.fn(async () => ({ success: true, toast: 'ok' }))
        const unregister = svc.registerCardConsumer('session-question', consumerHits)
        try {
          const liveChannel = svc.cardChannel()
          expect(liveChannel).toBeDefined()
          await liveChannel!.publish({ schema: '2.0', header: { title: { tag: 'plain_text', content: 'Q1' } } })
          expect(cardSends).toBe(1)

          // Revoke durably via IngressService -> cached handle MUST refuse publish & callbacks immediately!
          await f.ctx.imGateway.ingress.revokeBinding(aliceKey)
          expect(svc.cardChannel()).toBeUndefined()
          await expect(liveChannel!.publish({ schema: '2.0', header: { title: { tag: 'plain_text', content: 'Q2' } } }))
            .rejects.toBeInstanceOf(CardPublishRefusal)
          expect(cardSends).toBe(1)

          const cbAfterRevoke = await registeredCallback?.({
            header: { app_id: 'app-live', tenant_key: 'org-live' },
            event: {
              operator: { open_id: 'ou_alice' },
              token: 'cb-after-revoke',
              action: { tag: 'button', value: { kind: 'session-question', decisionId: randomUUID() } },
              context: { open_message_id: 'om_live_1', open_chat_id: 'chat-alice' },
            },
          }) as { toast?: { content?: string } }
          expect(consumerHits).toHaveBeenCalledTimes(0)
          expect(cbAfterRevoke?.toast?.content).toContain('失效')
        } finally {
          unregister()
        }
      } finally {
        await f.close()
      }
    }

    // Subcase D: Two-process ingress-plugin also enforces persisted revoke vs stale active config and 2-user fail-closed
    {
      const f = await createServiceFixture()
      try {
        const dir = await realpath(f.directory)
        const stateDir = join(dir, 'ingress-plugin-revoked')
        await mkdir(stateDir, { mode: 0o700 })
        const bindingKey = encodeOperatorBindingKey('feishu', 'app-ing', 'org-ing', 'chat-ing', 'ou_ing')

        const seedSqlite = new SqliteStorageBackend({ path: join(stateDir, 'ingress.sqlite'), journalMode: 'wal' })
        const unreg = f.ctx.storage.backend.register('seed-ing-revoked', seedSqlite)
        try {
          const seedFacility = new DomainFacility(f.ctx, { backend: 'seed-ing-revoked', routes: {} })
          const seedStorage = new IngressStorage(await seedFacility.open(ingressDomainSpec))
          await seedStorage.putBinding({
            bindingKey,
            operatorId: f.operatorId,
            targetTenantId: f.runtime.config.tenantId,
            provider: 'feishu',
            appId: 'app-ing',
            tenantId: 'org-ing',
            chatId: 'chat-ing',
            senderId: 'ou_ing',
            senderFamily: 'open_id',
            authorizedAt: '2026-11-29T00:00:00.000Z',
            revokedAt: '2026-11-29T00:05:00.000Z',
          })
        } finally {
          unreg()
          await seedSqlite.close()
        }

        f.ctx.provide('appExit', () => {})
        f.ctx.provide('appReady', { onReady: () => () => {} })
        await applyIngress(f.ctx, {
          ingressId: 'ing-revoked-check',
          stateDirectory: stateDir,
          tenants: {
            [f.runtime.config.tenantId]: {
              socketPath: join(dir, 'unused.sock'),
              systemdSocketRoot: dir,
              trustedUid: 0,
              trustedGid: 22001,
              workspaceId: 'ws-ing',
            },
          },
          operatorBindings: [{
            bindingKey,
            operatorId: f.operatorId,
            targetTenantId: f.runtime.config.tenantId,
            provider: 'feishu',
            appId: 'app-ing',
            tenantId: 'org-ing',
            chatId: 'chat-ing',
            senderId: 'ou_ing',
            senderFamily: 'open_id',
            authorizedAt: '2026-11-29T00:00:00.000Z',
            revokedAt: null,
          }],
          channel: { kind: 'feishu', appId: 'app-ing', appSecret: 'sec-ing' },
          dispatchIntervalMs: 500,
        }, {
          feishu: {
            clientFactory: {
              createWSClient: () => ({
                start: async () => {},
                close: () => {},
                getConnectionStatus: () => ({ state: 'connected' as const }),
              }),
              createEventDispatcher: () => ({
                register() { return this },
                invoke: async () => undefined,
              }),
            },
            fetchFn: async () => new Response(JSON.stringify({ code: 0, msg: 'ok' }), { status: 200 }),
          },
        })

        expect(f.ctx.get('cardChannel')?.cardChannel()).toBeUndefined()
      } finally {
        await f.close()
      }
    }
  })
})

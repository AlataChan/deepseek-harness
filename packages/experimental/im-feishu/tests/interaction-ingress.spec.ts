/** Real tenant RPC, durable publication journal, current binding and tool side effects. */
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import { ToolCallId, createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { TenantApprovalBroker } from '../src/approval-broker.ts'
import { ApprovalActionStore, approvalActionDomain, type ApprovalActionId } from '../src/approval-actions.ts'
import { TenantQuestionBroker, questionActionDomain } from '../src/question-broker.ts'
import { TenantInteractionHandler } from '../src/interaction-handler.ts'
import { InteractionIngress, publishedInteractionDomain, type VerifiedInteractionCallback } from '../src/interaction-ingress.ts'
import { IpcSecondWriterRefusedError, TenantIpcServer, TenantIpcClient, isRecoverableWriterBusy } from '../src/ipc.ts'
import { IngressService } from '../src/ingress.ts'
import { encodeOperatorBindingKey } from '../src/storage.ts'
import { createServiceFixture } from './service-fixture.ts'

const controls = ['allow', 'reject', 'foreign-message', 'foreign-actor', 'revoked', 'ambiguous-publication', 'storage-failure'] as const
const cases = (['approval', 'question'] as const).flatMap(kind => controls.filter(control => kind === 'approval' || control !== 'reject')
  .map(control => ({ kind, control })))
it.skipIf(process.platform === 'win32').each(cases)(
  'routes published $kind through its bound platform identity: $control', async ({ kind, control }) => {
    const f = await createServiceFixture()
    let client: TenantIpcClient | undefined
    let server: TenantIpcServer | undefined
    let interactions: InteractionIngress | undefined
    let ingress: IngressService | undefined
    const abort = new AbortController()
    try {
      await f.ctx.plugin(ApprovalService)
      await f.ctx.plugin(UserQuestions)
      const agent = await f.provider.getOrCreateAgent('conversation', f.operatorId, abort.signal)
      const key = JSON.stringify(['feishu', 'app', 'org', 'chat', 'sender', 'event'])
      const bindingKey = encodeOperatorBindingKey('feishu', 'app', 'org', 'chat', 'sender')
      await f.ingress.putBinding({ bindingKey, operatorId: f.operatorId, targetTenantId: f.runtime.config.tenantId,
        provider: 'feishu', appId: 'app', tenantId: 'org', chatId: 'chat', senderId: 'sender', authorizedAt: new Date().toISOString(), revokedAt: null })
      const delivery = await f.ingress.recordDeliveryReceived({ deliveryKey: key, operatorId: f.operatorId,
        targetTenantId: f.runtime.config.tenantId, prompt: 'fixture' })
      await f.ingress.updateDeliveryStatus(key, 'in_flight', agent.session.id)
      const receipt = await f.receipts.recordAdmitting({ deliveryKey: key, sessionId: agent.session.id,
        operatorId: f.operatorId, requestId: delivery.requestId })
      const owner = (target: typeof agent) => target === agent ? receipt : undefined
      const approvals = new TenantApprovalBroker(f.ctx, { ...f.runtime.config, maxTrackedCalls: 4 },
        new ApprovalActionStore(await f.facility.open(approvalActionDomain), {
          maxRecords: 10, maxPending: 2, timeoutMs: 2000, maxSummaryBytes: 1024,
        }), owner)
      const questions = new TenantQuestionBroker(f.ctx, await f.facility.open(questionActionDomain), {
        maxRecords: 10, maxPending: 2, timeoutMs: 2000, maxQuestionBytes: 1000, maxAnswerBytes: 500, maxItems: 2, maxOptions: 2,
      }, owner)
      const socketPath = join(f.directory, 'tenant.sock')
      server = new TenantIpcServer(socketPath, f.runtime.config.tenantId, new TenantInteractionHandler(f.runtime, approvals, questions))
      await server.listen()
      client = new TenantIpcClient(socketPath, 'ingress', f.runtime.config.tenantId)
      await client.connect()
      const connected = client
      ingress = new IngressService({ maxStoredDeliveries: 10, maxPendingAdmissions: 8, maxPromptBytes: 1024,
        maxReplyBytes: 1024, maxEventAgeMs: 1000, maxFutureSkewMs: 100, maxOutboxAttempts: 1 }, f.ingress,
      { getClient: () => Promise.resolve(connected) }, { sendReply: () => Promise.reject(new Error('unused')) })
      const publish = vi.fn(async () => {
        if (control === 'ambiguous-publication') throw new Error('Acknowledgement lost')
        return { messageId: 'actual-platform-card-id' }
      })
      const publicationDomain = await f.facility.open(publishedInteractionDomain)
      interactions = new InteractionIngress(publicationDomain, {
        maxRecords: 10, maxPendingCallbacks: 8, maxCardBytes: 8192, locale: 'en',
      }, f.ingress, ingress, () => Promise.resolve(connected), publish)
      let writes = 0
      f.ctx.tools.register(defineTool({ name: 'mutate', description: 'fixture', parameters: {},
        presentCall: () => ({ card: 'generic', title: 'Change fixture' }),
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: async () => {
          if (kind === 'question') await f.ctx.userQuestions.ask({ agent, signal: abort.signal,
            questions: [{ id: 'q', question: 'Choose fixture', options: [{ label: 'A' }, { label: 'B' }] }] })
          writes++
          return 'changed'
        },
      }))
      if (kind === 'approval') f.ctx.on('tools/pre-execute', () => Promise.resolve({ kind: 'ask', reason: 'protected operation' }))
      agent.session.append('turn/start', { turn: 1 })
      agent.session.append('step/start', { turn: 1, step: 1 })
      const callId = ToolCallId('native-call')
      agent.session.append('assistant/message', { turn: 1, step: 1, stream: [],
        message: createAssistantMessage({ source: { provider: 'fixture', model: 'fixture' },
          content: [{ type: 'tool-call', id: callId, name: 'mutate', arguments: '{}' }] }),
      }, { surfaceOp: 'append' })
      agent.session.append('tool/call', { turn: 1, step: 1, callId, name: 'mutate', arguments: '{}' })
      const work = f.ctx.tools.execute({ agent, callId, name: 'mutate', arguments: {}, signal: abort.signal })
        .then(value => value, (error: unknown) => error)
      const currentCards = () => kind === 'approval' ? approvals.list(key, f.operatorId) : questions.list(key, f.operatorId)
      await vi.waitFor(() => { expect(currentCards()).toHaveLength(1) })
      const card = currentCards()[0]
      if (!card) throw new Error('Missing pending approval')
      await interactions.pollPending()
      await interactions.pollPending()
      expect(publish).toHaveBeenCalledTimes(1)
      const action: VerifiedInteractionCallback = { provider: 'feishu', appId: 'app', tenantKey: 'org', chatId: 'chat',
        operatorId: control === 'foreign-actor' ? 'other' : 'sender',
        openMessageId: control === 'foreign-message' ? 'other-card' : 'actual-platform-card-id', actionTag: 'button',
        actionValue: kind === 'approval' ? { actionId: card.actionId, kind: 'approval', decision: control === 'reject' ? 'reject' : 'allow' } : {},
        ...(kind === 'question' ? { actionName: `question_${card.actionId}`, formValue: { s0: 'o0', c0: '' } } : {}) }
      if (control === 'revoked') await ingress.revokeBinding(bindingKey)
      if (control === 'storage-failure') {
        const fault = vi.spyOn(publicationDomain.table('cards'), 'update').mockRejectedValueOnce(new Error('card journal unavailable'))
        await expect(interactions.handleCardAction(action)).rejects.toThrow('card journal unavailable')
        fault.mockRestore()
        abort.abort()
        await work
        expect(writes).toBe(0)
        return
      }
      const coordinator = interactions
      const results = await Promise.all(Array.from({ length: 4 }, () => coordinator.handleCardAction(action)))
      expect(results.filter(result => result.success)).toHaveLength(control === 'allow' || control === 'reject' ? 1 : 0)
      if (!results.some(result => result.success)) abort.abort()
      await work
      expect(writes).toBe(control === 'allow' ? 1 : 0)
      expect((await interactions.handleCardAction(action)).success).toBe(false)
    } finally {
      abort.abort()
      await interactions?.close()
      await ingress?.close()
      await client?.close()
      await server?.close()
      await f.close()
    }
  })

it('polls another tenant when one established interaction writer is busy', async () => {
  const f = await createServiceFixture()
  let interactions: InteractionIngress | undefined
  let ingress: IngressService | undefined
  try {
    ingress = new IngressService({ maxStoredDeliveries: 10, maxPendingAdmissions: 8, maxPromptBytes: 1024,
      maxReplyBytes: 1024, maxEventAgeMs: 1000, maxFutureSkewMs: 100, maxOutboxAttempts: 1 }, f.ingress,
    { getClient: () => Promise.reject(new Error('unused')) }, { sendReply: () => Promise.reject(new Error('unused')) })
    const seen: string[] = []
    const bind = async (chatId: string, tenant: string, event: string) => {
      const deliveryKey = JSON.stringify(['feishu', 'app', 'org', chatId, 'sender', event])
      await f.ingress.putBinding({ bindingKey: encodeOperatorBindingKey('feishu', 'app', 'org', chatId, 'sender'),
        operatorId: f.operatorId, targetTenantId: tenant, provider: 'feishu', appId: 'app', tenantId: 'org',
        chatId, senderId: 'sender', authorizedAt: new Date().toISOString(), revokedAt: null })
      await f.ingress.recordDeliveryReceived({ deliveryKey, operatorId: f.operatorId, targetTenantId: tenant, prompt: event })
      await f.ingress.updateDeliveryStatus(deliveryKey, 'in_flight', `session-${chatId}`)
    }
    await bind('chat-a', 'tenant-a', 'event-a')
    await bind('chat-b', 'tenant-b', 'event-b')
    interactions = new InteractionIngress(await f.facility.open(publishedInteractionDomain), {
      maxRecords: 4, maxPendingCallbacks: 2, maxCardBytes: 1000, locale: 'en',
    }, f.ingress, ingress, (tenant) => {
      seen.push(String(tenant))
      if (tenant === 'tenant-a') return Promise.reject(new IpcSecondWriterRefusedError('tenant writer is still draining'))
      return Promise.resolve({
        listInteractions: (deliveryKey: string) => Promise.resolve({
          id: 'list', type: 'list_interactions_ack' as const, deliveryKey, approvals: [], questions: [],
        }),
        answerInteraction: () => Promise.resolve({ id: 'answer', type: 'answer_interaction_ack' as const, accepted: false }),
      })
    }, () => Promise.resolve({ messageId: 'card' }))
    await expect(interactions.pollPending()).rejects.toSatisfy(isRecoverableWriterBusy)
    expect(seen.sort()).toEqual(['tenant-a', 'tenant-b'])
  } finally {
    await interactions?.close()
    await ingress?.close()
    await f.close()
  }
})

it('authorizes a card callback by the binding family when open_id is also present', async () => {
  const f = await createServiceFixture()
  let interactions: InteractionIngress | undefined
  let ingress: IngressService | undefined
  const calls: string[] = []
  try {
    const key = JSON.stringify(['feishu', 'app', 'organization', 'chat', 'ou_owner', 'event-card', 'p2p', 'ou_owner', 'usr_owner', 'on_owner'])
    const bindingKey = encodeOperatorBindingKey('feishu', 'app', 'organization', 'chat', 'usr_owner')
    await f.ingress.putBinding({
      bindingKey, operatorId: f.operatorId, targetTenantId: 'runtime-a', provider: 'feishu',
      appId: 'app', tenantId: 'organization', chatId: 'chat', senderId: 'usr_owner', senderFamily: 'user_id',
      authorizedAt: new Date().toISOString(), revokedAt: null,
    })
    await f.ingress.recordDeliveryReceived({ deliveryKey: key, operatorId: f.operatorId, targetTenantId: 'runtime-a', prompt: 'card' })
    await f.ingress.updateDeliveryStatus(key, 'in_flight')
    const actionId = brandString<ApprovalActionId>('00000000-0000-4000-8000-000000000001')
    const domain = await f.facility.open(publishedInteractionDomain)
    const expiresAt = Date.now() + 60_000
    await domain.table('cards').put(actionId, {
      actionId, deliveryKey: key, operatorId: f.operatorId, targetTenantId: 'runtime-a',
      card: { kind: 'approval', actionId, deliveryKey: key, toolName: 'mutate', summary: 'Change fixture', expiresAt, canAllow: true },
      expiresAt, publication: 'sent', messageId: 'card-message', decision: 'pending',
    })
    ingress = new IngressService({ maxStoredDeliveries: 10, maxPendingAdmissions: 8, maxPromptBytes: 1024,
      maxReplyBytes: 1024, maxEventAgeMs: 60_000, maxFutureSkewMs: 1000, maxOutboxAttempts: 1 }, f.ingress,
    { getClient: () => Promise.reject(new Error('unused')) }, { sendReply: () => Promise.reject(new Error('unused')) })
    interactions = new InteractionIngress(domain, {
      maxRecords: 4, maxPendingCallbacks: 4, maxCardBytes: 4000, locale: 'en',
    }, f.ingress, ingress, () => Promise.resolve({
      listInteractions: () => Promise.reject(new Error('unused')),
      answerInteraction: (params) => {
        calls.push(params.actor.senderId)
        return Promise.resolve({ id: 'answer', type: 'answer_interaction_ack' as const, accepted: true })
      },
    }), () => Promise.resolve({ messageId: 'card' }))
    const mismatch: VerifiedInteractionCallback = {
      provider: 'feishu', appId: 'app', tenantKey: 'organization', chatId: 'chat', operatorId: 'usr_owner',
      operatorIds: { open_id: 'usr_owner', user_id: 'usr_other', union_id: 'on_owner' },
      openMessageId: 'card-message', actionTag: 'button',
      actionValue: { actionId, kind: 'approval', decision: 'allow' },
    }
    expect((await interactions.handleCardAction(mismatch)).success).toBe(false)
    expect(calls).toEqual([])
    const matched: VerifiedInteractionCallback = {
      ...mismatch, operatorId: 'ou_owner',
      operatorIds: { open_id: 'ou_owner', user_id: 'usr_owner', union_id: 'on_owner' },
    }
    expect((await interactions.handleCardAction(matched)).success).toBe(true)
    expect(calls).toEqual(['ou_owner'])
  } finally {
    await interactions?.close()
    await ingress?.close()
    await f.close()
  }
})

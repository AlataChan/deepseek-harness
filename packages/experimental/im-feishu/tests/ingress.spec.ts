import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { IngressService, type TenantIpcClientProvider, type ImReplySender, type IngressConfig } from '../src/ingress.ts'
import { IpcNotAdmittedError, IpcSecondWriterRefusedError, isRecoverableDispatchBusy, isRecoverableWriterBusy } from '../src/ipc.ts'
import { encodeOperatorBindingKey } from '../src/storage.ts'
import type { IncomingImMessage } from '../src/types.ts'
import { createServiceFixture } from './service-fixture.ts'

const config = {
  maxStoredDeliveries: 100, maxPendingAdmissions: 32, maxPromptBytes: 1024, maxReplyBytes: 1024,
  maxEventAgeMs: 60_000, maxFutureSkewMs: 1000, maxOutboxAttempts: 1,
}
function event(overrides: Partial<IncomingImMessage> = {}): IncomingImMessage {
  return { provider: 'feishu', appId: 'app', tenantId: 'organization', chatId: 'chat', senderId: 'sender', eventId: randomUUID(),
    messageId: 'message', createTime: Date.now(), chatType: 'p2p', text: 'hello', ...overrides }
}
async function fixture(overrides: Partial<IngressConfig> = {}) {
  const f = await createServiceFixture()
  let connects = 0
  let unavailable = false
  let failOnce = false
  let writerBusy = false
  let lostAck = false
  let sends = 0
  let uncertainSend = false
  const provider: TenantIpcClientProvider = {
    async getClient(targetTenantId: string) {
      connects++
      if (writerBusy && targetTenantId === 'runtime-a') throw new IpcSecondWriterRefusedError('draining')
      if (unavailable || failOnce) { failOnce = false; throw new Error('tenant unavailable') }
      return {
        async submitDelivery(params) {
          const ack = await f.runtime.handleSubmitDelivery({ ...params, id: randomUUID(), type: 'submit_delivery' })
          if (lostAck) throw new Error('connection lost after submit')
          return ack
        },
        getDelivery: (key, sessionId) => f.runtime.handleGetDelivery({
          id: randomUUID(), type: 'get_delivery', deliveryKey: key, ...(sessionId === undefined ? {} : { sessionId }),
        }),
        cancelDelivery: key => f.runtime.handleCancelDelivery({ id: randomUUID(), type: 'cancel_delivery', deliveryKey: key }),
      }
    },
  }
  const sender: ImReplySender = {
    async sendReply(record) {
      sends++
      expect(record.outboxReplyText).toBe('public final reply')
      if (uncertainSend) throw new Error('send acknowledgement lost')
      return { messageId: 'actual-external-id' }
    },
  }
  const ingress = new IngressService({ ...config, ...overrides }, f.ingress, provider, sender)
  const input = event()
  const bindingKey = encodeOperatorBindingKey('feishu', input.appId, input.tenantId, input.chatId, input.senderId)
  await f.ingress.putBinding({ bindingKey, operatorId: f.operatorId, targetTenantId: 'runtime-a', provider: 'feishu',
    appId: input.appId, tenantId: input.tenantId, chatId: input.chatId, senderId: input.senderId,
    authorizedAt: new Date().toISOString(), revokedAt: null })
  const waitDelivered = async (key: string, status = 'sent') => {
    while (f.ingress.getDelivery(key)?.outboxStatus !== status) {
      try {
        await ingress.dispatchPending()
      } catch (error) {
        if (!isRecoverableDispatchBusy(error) && !isRecoverableWriterBusy(error)) throw error
      }
      const delivery = f.ingress.getDelivery(key)
      if (delivery?.outboxStatus === status) return
      if (
        delivery?.status === 'failed'
        || (delivery?.outboxStatus !== null && delivery?.outboxStatus !== undefined
          && delivery.outboxStatus !== 'pending' && delivery.outboxStatus !== 'in_flight')
      ) {
        expect(delivery?.outboxStatus).toBe(status)
        return
      }
      await f.waitRuntimeTurnSettled()
    }
  }
  return { ...f, input, bindingKey, service: ingress, waitDelivered,
    connects: () => connects, sends: () => sends, failOnce: () => { failOnce = true },
    writerBusy: (value: boolean) => { writerBusy = value },
    unavailable: (value: boolean) => { unavailable = value },
    lostAck: () => { lostAck = true }, uncertainSend: () => { uncertainSend = true } }
}

describe('Durable ingress and real tenant integration', () => {
  it('sends a durable intake acknowledgement before the final reply and never retries an uncertain acknowledgement', async () => {
    const f = await fixture()
    const sent: string[] = []
    const input = { ...f.input, senderIds: { open_id: f.input.senderId } }
    const intakeAck = { taskId: 'task-1', assistantId: 'assistant-a', projectCode: 'qinghe', snapshotVersion: 'v2' }
    let completed = false
    const service = new IngressService(config, f.ingress, {
      async getClient() {
        return {
          async submitDelivery({ deliveryKey, requestId }) {
            return { id: 'submit', type: 'submit_delivery_ack', deliveryKey, requestId, sessionId: 'session-1', status: 'admitted' }
          },
          async getDelivery(deliveryKey) {
            const requestId = f.ingress.getDelivery(deliveryKey)!.requestId
            const reconciliation = completed
              ? { state: 'completed' as const, requestId, sessionId: 'session-1', resultText: 'final checklist' }
              : { state: 'admitted' as const, requestId, sessionId: 'session-1' }
            return { id: 'get', type: 'get_delivery_ack', deliveryKey, reconciliation, intakeAck }
          },
          async authorizeResult({ deliveryKey }) {
            return { id: 'auth', type: 'authorize_result_ack', deliveryKey, decision: 'allow', reason: null }
          },
          async cancelDelivery(deliveryKey) {
            return { id: 'cancel', type: 'cancel_delivery_ack', deliveryKey, status: 'unknown' }
          },
        }
      },
    }, {
      async sendReply({ outboxReplyText }) {
        sent.push(outboxReplyText ?? '')
        if (sent.length === 1) throw new Error('platform acknowledgement lost')
        return { messageId: 'om-final' }
      },
    })
    try {
      const delivery = await service.handleIncomingMessage(input)
      await service.dispatchPending()
      expect(sent).toHaveLength(1)
      for (const value of Object.values(intakeAck)) expect(sent[0]).toContain(value)
      expect(f.ingress.getDelivery(delivery.deliveryKey)?.outboxReplyText).toBeNull()
      expect(f.ingress.getDelivery(delivery.deliveryKey)?.intakeAck?.state).toBe('unknown')

      await service.handleIncomingMessage(input)
      completed = true
      await service.dispatchPending()
      await service.dispatchPending()
      expect(sent).toEqual([expect.stringContaining('task-1'), 'final checklist'])
      expect(f.ingress.getDelivery(delivery.deliveryKey)?.outboxStatus).toBe('sent')
    } finally { await service.close(); await f.close() }
  })

  it('ACKs persistence before IPC and dispatches a retried message exactly once after recovery', async () => {
    const f = await fixture()
    try {
      f.unavailable(true)
      const [first, retry] = await Promise.all([f.service.handleIncomingMessage(f.input), f.service.handleIncomingMessage(f.input)])
      expect(first.requestId).toBe(retry.requestId)
      expect(retry.duplicate).toBe(true)
      expect(f.connects()).toBe(0)
      await expect(f.service.dispatchPending()).rejects.toThrow('could not be dispatched')
      expect(f.ingress.getDelivery(first.deliveryKey)?.status).toBe('received')
      f.unavailable(false)
      await f.waitDelivered(first.deliveryKey)
      expect(f.adapter.calls).toBe(1)
      expect(f.sends()).toBe(1)
      await f.service.dispatchPending()
      expect(f.sends()).toBe(1)
    } finally { await f.service.close(); await f.close() }
  })

  it('refuses payload changes, foreign organization and revoked bindings before model work', async () => {
    const f = await fixture()
    try {
      await f.service.handleIncomingMessage(f.input)
      await expect(f.service.handleIncomingMessage({ ...f.input, text: 'changed' })).rejects.toThrow('Conflicting')
      await expect(f.service.handleIncomingMessage({ ...f.input, tenantId: 'foreign' })).rejects.toThrow('binding')
      await f.service.revokeBinding(f.bindingKey)
      await expect(f.service.handleIncomingMessage(f.input)).rejects.toThrow('binding')
      await f.service.dispatchPending()
      expect(f.adapter.calls).toBe(0)
    } finally { await f.service.close(); await f.close() }
  })

  it('does not ACK a failed durable write', async () => {
    const f = await fixture()
    try {
      vi.spyOn(f.ingress, 'recordDeliveryReceived').mockRejectedValueOnce(new Error('durability unavailable'))
      await expect(f.service.handleIncomingMessage(f.input)).rejects.toThrow('durability')
      expect(f.ingress.listDeliveries()).toHaveLength(0)
      expect(f.connects()).toBe(0)
    } finally { await f.service.close(); await f.close() }
  })

  it('reconciles an uncertain submit without replaying and never retries an uncertain reply', async () => {
    const f = await fixture()
    try {
      const accepted = await f.service.handleIncomingMessage(f.input)
      f.lostAck()
      await expect(f.service.dispatchPending()).rejects.toThrow('could not be dispatched')
      expect(f.ingress.getDelivery(accepted.deliveryKey)?.status).toBe('unknown')
      f.uncertainSend()
      await f.waitDelivered(accepted.deliveryKey, 'unknown')
      expect(f.adapter.calls).toBe(1)
      expect(f.sends()).toBe(1)
      await f.service.dispatchPending()
      expect(f.sends()).toBe(1)
    } finally { await f.service.close(); await f.close() }
  })

  it('retries a trusted writer refusal without changing the request or sending', async () => {
    const f = await fixture()
    try {
      f.writerBusy(true)
      const accepted = await f.service.handleIncomingMessage(f.input)
      await expect(f.service.dispatchPending()).rejects.toSatisfy(isRecoverableWriterBusy)
      const waiting = f.ingress.getDelivery(accepted.deliveryKey)
      expect(waiting?.status).toBe('received')
      expect(waiting?.requestId).toBe(accepted.requestId)
      expect(waiting?.sessionId).toBeNull()
      expect(f.adapter.calls).toBe(0)
      expect(f.sends()).toBe(0)
      f.writerBusy(false)
      await f.waitDelivered(accepted.deliveryKey)
      const done = f.ingress.getDelivery(accepted.deliveryKey)
      expect(done?.requestId).toBe(accepted.requestId)
      expect(done?.sessionId).toBeTruthy()
      expect(f.adapter.calls).toBe(1)
      expect(f.sends()).toBe(1)
      await f.service.dispatchPending()
      expect(f.sends()).toBe(1)
    } finally { await f.service.close(); await f.close() }
  })

  it('keeps dispatching another tenant while one trusted writer is still draining', async () => {
    const f = await fixture()
    try {
      const other = event({ chatId: 'other-chat' })
      const binding = f.ingress.getBinding(f.bindingKey)
      if (!binding) throw new Error('missing fixture binding')
      const bindingKey = encodeOperatorBindingKey('feishu', other.appId, other.tenantId, other.chatId, other.senderId)
      await f.ingress.putBinding({ ...binding, bindingKey, chatId: other.chatId, targetTenantId: 'runtime-b' })
      f.writerBusy(true)
      const first = await f.service.handleIncomingMessage(f.input)
      const accepted = await f.service.handleIncomingMessage(other)
      await expect(f.service.dispatchPending()).rejects.toSatisfy(isRecoverableWriterBusy)
      expect(f.ingress.getDelivery(first.deliveryKey)?.status).toBe('received')
      expect(f.ingress.getDelivery(first.deliveryKey)?.requestId).toBe(first.requestId)
      const progressed = f.ingress.getDelivery(accepted.deliveryKey)
      expect(progressed?.status, JSON.stringify(progressed)).not.toBe('received')
      expect(f.adapter.calls).toBe(1)
      expect(f.sends()).toBeLessThanOrEqual(1)
      f.writerBusy(false)
      await f.waitDelivered(accepted.deliveryKey)
      await f.waitDelivered(first.deliveryKey)
      expect(f.adapter.calls).toBe(2)
      expect(f.sends()).toBe(2)
    } finally { await f.service.close(); await f.close() }
  })

  it('keeps provider identities separate and makes progress after another conversation fails', async () => {
    const f = await fixture()
    try {
      const second = event({ provider: 'dingtalk', replyRoute: { kind: 'dingtalk-session-webhook', url: 'https://oapi.dingtalk.com/robot/sendBySession?session=fixture', expiresAt: Date.now() + 60000 } })
      await expect(f.service.handleIncomingMessage(second)).rejects.toThrow('binding')
      const binding = f.ingress.getBinding(f.bindingKey)
      if (!binding) throw new Error('missing fixture binding')
      const bindingKey = encodeOperatorBindingKey('dingtalk', second.appId, second.tenantId, second.chatId, second.senderId)
      await f.ingress.putBinding({ ...binding, provider: 'dingtalk', bindingKey })
      const first = await f.service.handleIncomingMessage(f.input)
      const accepted = await f.service.handleIncomingMessage(second)
      expect(first.deliveryKey).not.toBe(accepted.deliveryKey)
      f.failOnce()
      await expect(f.service.dispatchPending()).rejects.toThrow('could not be dispatched')
      expect(f.ingress.getDelivery(first.deliveryKey)?.status).toBe('received')
      await f.waitDelivered(accepted.deliveryKey)
      await f.waitDelivered(first.deliveryKey)
      expect(f.handles.size).toBe(2)
    } finally { await f.service.close(); await f.close() }
  })

  it('bounds pending admission while durable storage is stalled', async () => {
    const f = await fixture({ maxPendingAdmissions: 1 })
    const gate = Promise.withResolvers<undefined>()
    const original = f.ingress.recordDeliveryReceived.bind(f.ingress)
    const write = vi.spyOn(f.ingress, 'recordDeliveryReceived').mockImplementation(async (params) => {
      await gate.promise
      return original(params)
    })
    let first: Promise<unknown> | undefined
    try {
      first = f.service.handleIncomingMessage(f.input)
      await vi.waitFor(() => { expect(write).toHaveBeenCalledOnce() })
      await expect(f.service.handleIncomingMessage(event())).rejects.toThrow('pending admission limit')
      gate.resolve(undefined)
      await first
    } finally {
      gate.resolve(undefined)
      await first
      await f.service.close()
      await f.close()
    }
  })

  it('admits an owner command while a delivery is in flight and leaves an ordinary message waiting', async () => {
    const f = await createServiceFixture()
    const input = event()
    const bindingKey = encodeOperatorBindingKey('feishu', input.appId, input.tenantId, input.chatId, input.senderId)
    await f.ingress.putBinding({
      bindingKey, operatorId: f.operatorId, targetTenantId: 'runtime-a', provider: 'feishu',
      appId: input.appId, tenantId: input.tenantId, chatId: input.chatId, senderId: input.senderId,
      authorizedAt: new Date().toISOString(), revokedAt: null,
    })
    const commands: string[] = []
    const sent: string[] = []
    let settlements = 0
    const service = new IngressService(config, f.ingress, {
      async getClient() {
        return {
          async submitDelivery(params) {
            return {
              id: 'submit', type: 'submit_delivery_ack', deliveryKey: params.deliveryKey,
              sessionId: 'session-held', requestId: params.requestId, status: 'admitted',
            }
          },
          async getDelivery(key) {
            return {
              id: 'get', type: 'get_delivery_ack', deliveryKey: key,
              reconciliation: { state: 'admitted', requestId: 'request', sessionId: 'session-held' },
            }
          },
          async cancelDelivery(key) {
            return { id: 'cancel', type: 'cancel_delivery_ack', deliveryKey: key, status: 'unknown' }
          },
          async routeCommand(params) {
            commands.push(params.command)
            return { id: 'route', type: 'route_command_ack', deliveryKey: params.deliveryKey, status: 'completed', detail: 'v1' }
          },
          async authorizeResult(params) {
            return { id: 'auth', type: 'authorize_result_ack', deliveryKey: params.deliveryKey, decision: 'allow', reason: null }
          },
          async settleResult() {
            settlements += 1
            return { id: 'settle', type: 'settle_result_ack' as const, deliveryKey: 'unused', status: 'sent' as const }
          },
        }
      },
    }, {
      async sendReply(record) {
        sent.push(record.prompt)
        return { messageId: 'om' }
      },
    })
    try {
      const active = await service.handleIncomingMessage(input)
      await service.dispatchPending()
      expect(f.ingress.getDelivery(active.deliveryKey)?.status).toBe('in_flight')
      const refresh = await service.handleIncomingMessage({ ...input, eventId: 'refresh-event', text: 'im-op:refresh' })
      const ordinary = await service.handleIncomingMessage(event({ text: 'im-op:revoke' }))
      await service.dispatchPending()
      expect(commands).toEqual(['refresh'])
      expect(f.ingress.getDelivery(refresh.deliveryKey)).toMatchObject({ status: 'completed', sessionId: null, outboxReplyText: 'v1' })
      expect(sent).toEqual(['im-op:refresh'])
      expect(settlements).toBe(0)
      await service.dispatchPending()
      expect(settlements).toBe(0)
      expect(sent).toEqual(['im-op:refresh'])
      expect(f.ingress.getDelivery(active.deliveryKey)?.status).toBe('in_flight')
      expect(f.ingress.getDelivery(ordinary.deliveryKey)?.status).toBe('received')
    } finally { await service.close(); await f.close() }
  })

  it('accepts a repeated refresh without an IPC call and routes the pending row once', async () => {
    const f = await createServiceFixture()
    const input = event({ text: 'im-op:refresh', eventId: 'refresh-dup' })
    const bindingKey = encodeOperatorBindingKey('feishu', input.appId, input.tenantId, input.chatId, input.senderId)
    await f.ingress.putBinding({
      bindingKey, operatorId: f.operatorId, targetTenantId: 'runtime-a', provider: 'feishu',
      appId: input.appId, tenantId: input.tenantId, chatId: input.chatId, senderId: input.senderId,
      authorizedAt: new Date().toISOString(), revokedAt: null,
    })
    let routes = 0
    let gets = 0
    let connects = 0
    const service = new IngressService(config, f.ingress, {
      async getClient() {
        connects += 1
        return {
          async submitDelivery() { throw new Error('refresh must not submit a turn') },
          async getDelivery(key: string) {
            gets += 1
            return { id: 'get', type: 'get_delivery_ack' as const, deliveryKey: key, reconciliation: { state: 'not_found' as const } }
          },
          async cancelDelivery(key: string) {
            return { id: 'cancel', type: 'cancel_delivery_ack' as const, deliveryKey: key, status: 'unknown' as const }
          },
          async routeCommand(params: { command: string; deliveryKey: string }) {
            routes += 1
            return { id: 'route', type: 'route_command_ack' as const, deliveryKey: params.deliveryKey, status: 'completed' as const, detail: 'v1' }
          },
          async authorizeResult(params: { deliveryKey: string }) {
            return { id: 'auth', type: 'authorize_result_ack' as const, deliveryKey: params.deliveryKey, decision: 'allow' as const, reason: null }
          },
        }
      },
    }, { async sendReply() { return { messageId: 'om' } } })
    try {
      const first = await service.handleIncomingMessage(input)
      const second = await service.handleIncomingMessage(input)
      expect(second.duplicate).toBe(true)
      expect(second.requestId).toBe(first.requestId)
      expect(connects).toBe(0)
      expect(routes).toBe(0)
      expect(gets).toBe(0)
      await service.dispatchPending()
      expect(routes).toBe(1)
      expect(gets).toBe(0)
      expect(f.ingress.getDelivery(first.deliveryKey)).toMatchObject({ status: 'completed', sessionId: null, outboxReplyText: 'v1' })
    } finally { await service.close(); await f.close() }
  })

  it('completes an interrupted refresh from the published snapshot and resumes only an unpublished one', async () => {
    const f = await createServiceFixture()
    const publishedEvent = event({ text: 'im-op:refresh', eventId: 'refresh-published' })
    const pendingEvent = event({ text: 'im-op:refresh', eventId: 'refresh-pending' })
    const bindingKey = encodeOperatorBindingKey('feishu', publishedEvent.appId, publishedEvent.tenantId, publishedEvent.chatId, publishedEvent.senderId)
    await f.ingress.putBinding({
      bindingKey, operatorId: f.operatorId, targetTenantId: 'runtime-a', provider: 'feishu',
      appId: publishedEvent.appId, tenantId: publishedEvent.tenantId, chatId: publishedEvent.chatId, senderId: publishedEvent.senderId,
      authorizedAt: new Date().toISOString(), revokedAt: null,
    })
    const routes: string[] = []
    const service = new IngressService(config, f.ingress, {
      async getClient() {
        return {
          async submitDelivery() { throw new Error('refresh must not submit a turn') },
          async getDelivery(key: string) {
            const pending = key.includes('refresh-pending')
            return {
              id: 'get', type: 'get_delivery_ack' as const, deliveryKey: key,
              reconciliation: pending
                ? { state: 'refresh_pending' as const }
                : { state: 'published' as const, requestId: 'published-request', version: 'v1' },
            }
          },
          async cancelDelivery(key: string) {
            return { id: 'cancel', type: 'cancel_delivery_ack' as const, deliveryKey: key, status: 'unknown' as const }
          },
          async routeCommand(params: { deliveryKey: string }) {
            routes.push(params.deliveryKey)
            return { id: 'route', type: 'route_command_ack' as const, deliveryKey: params.deliveryKey, status: 'completed' as const, detail: 'v2' }
          },
          async authorizeResult(params: { deliveryKey: string }) {
            return { id: 'auth', type: 'authorize_result_ack' as const, deliveryKey: params.deliveryKey, decision: 'allow' as const, reason: null }
          },
        }
      },
    }, { async sendReply() { return { messageId: 'om' } } })
    try {
      const published = await service.handleIncomingMessage(publishedEvent)
      const pending = await service.handleIncomingMessage(pendingEvent)
      await f.ingress.updateDeliveryStatus(published.deliveryKey, 'in_flight')
      await f.ingress.updateDeliveryStatus(pending.deliveryKey, 'unknown')
      await service.dispatchPending()
      expect(f.ingress.getDelivery(published.deliveryKey)).toMatchObject({ status: 'completed', sessionId: null, outboxReplyText: 'v1' })
      expect(routes).toEqual([pending.deliveryKey])
      expect(f.ingress.getDelivery(pending.deliveryKey)).toMatchObject({ status: 'completed', sessionId: null, outboxReplyText: 'v2' })
      expect(JSON.stringify(f.ingress.getDelivery(published.deliveryKey))).not.toContain('v9')
    } finally { await service.close(); await f.close() }
  })

  it('admits a multi-id event for a user_id binding and rejects the same value on the wrong family', async () => {
    const f = await createServiceFixture()
    const ids = { open_id: 'ou_owner', user_id: 'usr_owner', union_id: 'on_owner' }
    const input = event({ senderId: 'ou_owner', senderIds: ids, text: 'hello' })
    const bindingKey = encodeOperatorBindingKey('feishu', input.appId, input.tenantId, input.chatId, 'usr_owner')
    await f.ingress.putBinding({
      bindingKey, operatorId: f.operatorId, targetTenantId: 'runtime-a', provider: 'feishu',
      appId: input.appId, tenantId: input.tenantId, chatId: input.chatId, senderId: 'usr_owner',
      senderFamily: 'user_id', authorizedAt: new Date().toISOString(), revokedAt: null,
    })
    let connects = 0
    const service = new IngressService(config, f.ingress, {
      async getClient() {
        connects += 1
        return {
          async submitDelivery(params) {
            return f.runtime.handleSubmitDelivery({ ...params, id: randomUUID(), type: 'submit_delivery' })
          },
          getDelivery: (key: string) => f.runtime.handleGetDelivery({ id: randomUUID(), type: 'get_delivery', deliveryKey: key }),
          cancelDelivery: (key: string) => f.runtime.handleCancelDelivery({ id: randomUUID(), type: 'cancel_delivery', deliveryKey: key }),
        }
      },
    }, { async sendReply() { return { messageId: 'om' } } })
    try {
      const mismatch = event({
        senderId: 'usr_owner', eventId: 'mismatch-family',
        senderIds: { open_id: 'usr_owner', user_id: 'usr_other', union_id: 'on_owner' }, text: 'nope',
      })
      await expect(service.handleIncomingMessage(mismatch)).rejects.toThrow('binding')
      expect(connects).toBe(0)
      expect(f.ingress.listDeliveries()).toHaveLength(0)
      const accepted = await service.handleIncomingMessage(input)
      await service.dispatchPending()
      expect(connects).toBeGreaterThan(0)
      expect(f.ingress.getDelivery(accepted.deliveryKey)?.status).not.toBe('failed')
    } finally { await service.close(); await f.close() }
  })

  it('resubmits one reserved delivery and leaves an unreserved failure unknown', async () => {
    const f = await createServiceFixture()
    const input = event()
    const bindingKey = encodeOperatorBindingKey('feishu', input.appId, input.tenantId, input.chatId, input.senderId)
    await f.ingress.putBinding({
      bindingKey, operatorId: f.operatorId, targetTenantId: 'runtime-a', provider: 'feishu',
      appId: input.appId, tenantId: input.tenantId, chatId: input.chatId, senderId: input.senderId,
      authorizedAt: new Date().toISOString(), revokedAt: null,
    })
    let submits = 0
    const service = new IngressService(config, f.ingress, {
      async getClient() {
        return {
          async submitDelivery(params) {
            submits += 1
            if (submits === 1) throw new Error('stopped after reservation')
            return {
              id: 'submit', type: 'submit_delivery_ack' as const, deliveryKey: params.deliveryKey,
              sessionId: 'session-1', requestId: params.requestId, status: 'admitted' as const,
            }
          },
          async getDelivery(key: string) {
            const reconciliation = submits < 2
              ? { state: 'reserved' as const, requestId: 'request', sessionId: 'session-1' }
              : { state: 'completed' as const, requestId: 'request', sessionId: 'session-1', resultText: 'done' }
            return { id: 'get', type: 'get_delivery_ack' as const, deliveryKey: key, reconciliation }
          },
          async cancelDelivery(key: string) {
            return { id: 'cancel', type: 'cancel_delivery_ack' as const, deliveryKey: key, status: 'unknown' as const }
          },
        }
      },
    }, { async sendReply() { return { messageId: 'om' } } })
    try {
      const accepted = await service.handleIncomingMessage(input)
      await expect(service.dispatchPending()).rejects.toThrow('could not be dispatched')
      expect(f.ingress.getDelivery(accepted.deliveryKey)?.status).toBe('unknown')
      expect(submits).toBe(1)
      await service.dispatchPending()
      expect(submits).toBe(2)
      expect(f.ingress.getDelivery(accepted.deliveryKey)).toMatchObject({ status: 'completed', sessionId: 'session-1' })
    } finally { await service.close(); await f.close() }
  })

  it('records a group chat as a failed delivery and rejects oversized or future input before writing', async () => {
    const f = await fixture()
    try {
      const rejected = await f.service.handleIncomingMessage({ ...f.input, chatType: 'group', eventId: 'group-event' })
      expect(f.ingress.getDelivery(rejected.deliveryKey)).toMatchObject({ status: 'failed', sessionId: null })
      await expect(f.service.handleIncomingMessage({ ...f.input, text: '汉'.repeat(400) })).rejects.toThrow('oversized')
      await expect(f.service.handleIncomingMessage({ ...f.input, createTime: Date.now() + 10_000 })).rejects.toThrow('window')
      expect(f.ingress.listDeliveries()).toHaveLength(1)
    } finally { await f.service.close(); await f.close() }
  })
  it('retries a lost correlation connection without another send and stops at the attempt cap', async () => {
    const f = await createServiceFixture()
    const input = event({ text: 'question', eventId: 'correlation-event' })
    const bindingKey = encodeOperatorBindingKey('feishu', input.appId, input.tenantId, input.chatId, input.senderId)
    await f.ingress.putBinding({
      bindingKey, operatorId: f.operatorId, targetTenantId: 'runtime-a', provider: 'feishu',
      appId: input.appId, tenantId: input.tenantId, chatId: input.chatId, senderId: input.senderId,
      authorizedAt: new Date().toISOString(), revokedAt: null,
    })
    let connects = 0
    let settlements = 0
    let mode: 'down' | 'settle-fails' | 'ok' = 'down'
    const service = new IngressService(config, f.ingress, {
      async getClient() {
        connects += 1
        if (mode === 'down') throw new Error('runtime connection unavailable')
        return {
          async submitDelivery() { throw new Error('correlation retry must not submit again') },
          async getDelivery() { throw new Error('correlation retry must not read the delivery again') },
          async cancelDelivery() { throw new Error('correlation retry must not cancel') },
          async routeCommand() { throw new Error('correlation retry must not route') },
          async authorizeResult() { return { id: 'auth', type: 'authorize_result_ack' as const, deliveryKey: 'unused', decision: 'allow' as const, reason: null } },
          async settleResult() {
            settlements += 1
            if (mode === 'settle-fails') throw new Error('settle failed')
            return { id: 'settle', type: 'settle_result_ack' as const, deliveryKey: 'unused', status: 'sent' as const }
          },
        }
      },
    }, {
      async sendReply() { throw new Error('correlation retry must not send again') },
    })
    try {
      const accepted = await service.handleIncomingMessage(input)
      await f.ingress.completeWithReply(accepted.deliveryKey, 'session-1', '这项申报的截止日期是哪一天？', true)
      const prepared = await f.ingress.prepareOutboxReply(accepted.deliveryKey, '这项申报的截止日期是哪一天？')
      const attempt = await f.ingress.recordOutboxAttempt(accepted.deliveryKey, prepared.outboxVersion)
      await f.ingress.recordOutboxSuccess(accepted.deliveryKey, attempt.outboxVersion, attempt.outboxAttempts, 'om_stable')
      await service.dispatchPending()
      await service.dispatchPending()
      expect(f.ingress.getDelivery(accepted.deliveryKey)).toMatchObject({
        status: 'completed', outboxStatus: 'sent', outboxMessageId: 'om_stable', outboxAttempts: 1,
        correlationStatus: 'pending', correlationAttempts: 2,
      })
      mode = 'settle-fails'
      await service.dispatchPending()
      expect(settlements).toBe(1)
      expect(f.ingress.getDelivery(accepted.deliveryKey)?.correlationAttempts).toBe(3)
      expect(f.ingress.getDelivery(accepted.deliveryKey)?.outboxStatus).toBe('sent')
      mode = 'ok'
      await service.dispatchPending()
      expect(f.ingress.getDelivery(accepted.deliveryKey)).toMatchObject({
        correlationStatus: 'confirmed', outboxMessageId: 'om_stable', outboxAttempts: 1, status: 'completed',
      })
      const confirmedConnects = connects
      await service.dispatchPending()
      expect(connects).toBe(confirmedConnects)
      expect(settlements).toBe(2)

      const exhausted = await service.handleIncomingMessage(event({ text: 'other', eventId: 'correlation-exhausted' }))
      await f.ingress.completeWithReply(exhausted.deliveryKey, 'session-2', 'other', true)
      const second = await f.ingress.prepareOutboxReply(exhausted.deliveryKey, 'other')
      const secondAttempt = await f.ingress.recordOutboxAttempt(exhausted.deliveryKey, second.outboxVersion)
      await f.ingress.recordOutboxSuccess(exhausted.deliveryKey, secondAttempt.outboxVersion, secondAttempt.outboxAttempts, 'om_exhausted')
      mode = 'down'
      for (let i = 0; i < 10; i += 1) await service.dispatchPending()
      const capped = f.ingress.getDelivery(exhausted.deliveryKey)
      expect(capped).toMatchObject({
        status: 'completed', outboxStatus: 'sent', outboxMessageId: 'om_exhausted', outboxAttempts: 1,
        correlationStatus: 'pending', correlationAttempts: 8,
      })
      const frozen = capped?.updatedAt
      await service.dispatchPending()
      expect(f.ingress.getDelivery(exhausted.deliveryKey)?.updatedAt).toBe(frozen)
      expect(f.ingress.getDelivery(exhausted.deliveryKey)?.correlationAttempts).toBe(8)

      const uncertain = await service.handleIncomingMessage(event({ text: 'unknown-send', eventId: 'correlation-unknown' }))
      await f.ingress.completeWithReply(uncertain.deliveryKey, 'session-3', 'unknown-send', true)
      await f.ingress.prepareOutboxReply(uncertain.deliveryKey, 'unknown-send')
      await f.ingress.closeOutbox(uncertain.deliveryKey, 'send confirmation lost', true)
      const before = connects
      await service.dispatchPending()
      expect(connects).toBe(before)
      expect(f.ingress.getDelivery(uncertain.deliveryKey)?.outboxStatus).toBe('unknown')
    } finally { await service.close(); await f.close() }
  })

  it('orders binding revocation between concurrent card decisions', async () => {
    const f = await fixture()
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    try {
      const delivery = await f.service.handleIncomingMessage(f.input)
      const first = f.service.withAuthorizedBinding(delivery.deliveryKey, async () => {
        entered.resolve(undefined)
        await release.promise
        return 'first decision'
      })
      await entered.promise
      const revoked = f.service.revokeBinding(f.bindingKey)
      const later = f.service.withAuthorizedBinding(delivery.deliveryKey, () => Promise.resolve('unsafe decision'))
      const rejected = expect(later).rejects.toThrow('binding is unavailable')
      release.resolve(undefined)
      expect(await first).toBe('first decision')
      await revoked
      await rejected
    } finally { release.resolve(undefined); await f.service.close(); await f.close() }
  })

  it('closes pending outboxes with a revocation reason on revokeBinding and serializes against concurrent sendReply', async () => {
    const f = await createServiceFixture()
    const input = event({ text: 'completed before revoke', eventId: 'evt-revoke-pending' })
    const unknownInput = event({ text: 'unknown send', eventId: 'evt-revoke-unknown' })
    const bindingKey = encodeOperatorBindingKey('feishu', input.appId, input.tenantId, input.chatId, input.senderId)
    await f.ingress.putBinding({
      bindingKey, operatorId: f.operatorId, targetTenantId: 'runtime-a', provider: 'feishu',
      appId: input.appId, tenantId: input.tenantId, chatId: input.chatId, senderId: input.senderId,
      authorizedAt: new Date().toISOString(), revokedAt: null,
    })
    let sends = 0
    const authEntered = Promise.withResolvers<undefined>()
    const authRelease = Promise.withResolvers<undefined>()
    const service = new IngressService(config, f.ingress, {
      async getClient() {
        return {
          submitDelivery: () => Promise.reject(new Error('unexpected submit')),
          getDelivery: () => Promise.reject(new Error('unexpected get')),
          cancelDelivery: key => Promise.resolve({ id: 'cancel', type: 'cancel_delivery_ack' as const, deliveryKey: key, status: 'cancelled' as const }),
          async authorizeResult(params) {
            authEntered.resolve(undefined)
            await authRelease.promise
            return { id: 'auth', type: 'authorize_result_ack' as const, deliveryKey: params.deliveryKey, decision: 'allow' as const, reason: null }
          },
        }
      },
    }, {
      sendReply: () => {
        sends += 1
        return Promise.resolve({ messageId: 'om-should-not-send' })
      },
    })
    try {
      // 1. Completed delivery with pending outbox is paused in authorizeResult when revokeBinding fires concurrently.
      const pending = await service.handleIncomingMessage(input)
      await f.ingress.completeWithReply(pending.deliveryKey, 'session-1', 'sensitive reply')
      const uncertain = await service.handleIncomingMessage(unknownInput)
      await f.ingress.completeWithReply(uncertain.deliveryKey, 'session-2', 'unknown reply')
      await f.ingress.closeOutbox(uncertain.deliveryKey, 'send confirmation lost', true)

      const dispatchPromise = service.dispatchPending()
      await authEntered.promise
      await service.revokeBinding(bindingKey)
      // Pending outbox is already durably closed with a reason before authorizeResult even resolves.
      expect(f.ingress.getDelivery(pending.deliveryKey)).toMatchObject({
        outboxStatus: 'failed', outboxError: 'Operator binding revoked',
      })
      // Already-unknown outbox stays untouched.
      expect(f.ingress.getDelivery(uncertain.deliveryKey)?.outboxStatus).toBe('unknown')
      authRelease.resolve(undefined)
      await dispatchPromise
      expect(sends).toBe(0)
      await service.dispatchPending()
      expect(sends).toBe(0)

      // 2. When a binding is revoked offline (e.g. via startup config reconciliation), pump() closes every pending outbox
      // even when preceded by earlier already-sent deliveries in the same conversation.
      const secondChat = event({ chatId: 'chat-multi-revoke', eventId: 'evt-sent-first', text: 'first' })
      const secondPending = event({ chatId: 'chat-multi-revoke', eventId: 'evt-pending-later', text: 'second' })
      const secondBindingKey = encodeOperatorBindingKey('feishu', secondChat.appId, secondChat.tenantId, secondChat.chatId, secondChat.senderId)
      await f.ingress.putBinding({
        bindingKey: secondBindingKey, operatorId: f.operatorId, targetTenantId: 'runtime-a', provider: 'feishu',
        appId: secondChat.appId, tenantId: secondChat.tenantId, chatId: secondChat.chatId, senderId: secondChat.senderId,
        authorizedAt: new Date().toISOString(), revokedAt: null,
      })
      const firstAccepted = await service.handleIncomingMessage(secondChat)
      await f.ingress.completeWithReply(firstAccepted.deliveryKey, 'session-s1', 'already sent')
      const firstAttempt = await f.ingress.recordOutboxAttempt(firstAccepted.deliveryKey, 1)
      await f.ingress.recordOutboxSuccess(firstAccepted.deliveryKey, firstAttempt.outboxVersion, firstAttempt.outboxAttempts, 'om-first')
      const laterAccepted = await service.handleIncomingMessage(secondPending)
      await f.ingress.completeWithReply(laterAccepted.deliveryKey, 'session-s2', 'must suppress on restart')
      await f.ingress.revokeBinding(secondBindingKey)
      await service.dispatchPending()
      expect(f.ingress.getDelivery(laterAccepted.deliveryKey)).toMatchObject({
        outboxStatus: 'failed', outboxError: 'Operator binding revoked',
      })
      expect(f.ingress.getDelivery(firstAccepted.deliveryKey)?.outboxStatus).toBe('sent')
      expect(sends).toBe(0)
    } finally {
      authRelease.resolve(undefined)
      await service.close()
      await f.close()
    }
  })

  it('defers IpcNotAdmittedError for busy tenants without losing delivery state while dispatching other tenants', async () => {
    const f = await createServiceFixture()
    const inputA = event({ chatId: 'chat-a', eventId: 'evt-busy-a' })
    const inputB = event({ chatId: 'chat-b', eventId: 'evt-ok-b' })
    const bindA = encodeOperatorBindingKey('feishu', inputA.appId, inputA.tenantId, inputA.chatId, inputA.senderId)
    const bindB = encodeOperatorBindingKey('feishu', inputB.appId, inputB.tenantId, inputB.chatId, inputB.senderId)
    await f.ingress.putBinding({
      bindingKey: bindA, operatorId: f.operatorId, targetTenantId: 'runtime-a', provider: 'feishu',
      appId: inputA.appId, tenantId: inputA.tenantId, chatId: inputA.chatId, senderId: inputA.senderId,
      authorizedAt: new Date().toISOString(), revokedAt: null,
    })
    await f.ingress.putBinding({
      bindingKey: bindB, operatorId: f.operatorId, targetTenantId: 'runtime-b', provider: 'feishu',
      appId: inputB.appId, tenantId: inputB.tenantId, chatId: inputB.chatId, senderId: inputB.senderId,
      authorizedAt: new Date().toISOString(), revokedAt: null,
    })
    let tenantABusy = true
    let tenantASubmits = 0
    let tenantAAdmitted = false
    const sent: string[] = []
    const service = new IngressService(config, f.ingress, {
      async getClient(targetTenantId) {
        return {
          async submitDelivery(params) {
            if (targetTenantId === 'runtime-a') {
              tenantASubmits += 1
              if (tenantABusy) {
                // Emulate cross-bundle error copy produced by a separate bundle entry.
                const err = new Error('ERR_NOT_ADMITTED: Team roster is still initializing')
                err.name = 'IpcNotAdmittedError'
                throw err
              }
              tenantAAdmitted = true
            }
            return {
              id: 'submit', type: 'submit_delivery_ack' as const, deliveryKey: params.deliveryKey,
              sessionId: `session-${targetTenantId}`, requestId: params.requestId, status: 'admitted' as const,
            }
          },
          async getDelivery(key) {
            if (targetTenantId === 'runtime-a' && !tenantAAdmitted) {
              return {
                id: 'get', type: 'get_delivery_ack' as const, deliveryKey: key,
                reconciliation: { state: 'reserved' as const, requestId: 'req-a', sessionId: 'session-runtime-a' },
              }
            }
            return {
              id: 'get', type: 'get_delivery_ack' as const, deliveryKey: key,
              reconciliation: { state: 'completed' as const, requestId: 'req', sessionId: `session-${targetTenantId}`, resultText: `done-${targetTenantId}` },
            }
          },
          async cancelDelivery(key) {
            return { id: 'cancel', type: 'cancel_delivery_ack' as const, deliveryKey: key, status: 'unknown' as const }
          },
        }
      },
    }, {
      async sendReply(record) {
        sent.push(record.outboxReplyText ?? '')
        return { messageId: `om-${sent.length}` }
      },
    })
    try {
      const a = await service.handleIncomingMessage(inputA)
      const b = await service.handleIncomingMessage(inputB)

      // Pass 1: tenant A returns cross-bundle IpcNotAdmittedError, stays 'received', while tenant B completes and sends!
      await expect(service.dispatchPending()).rejects.toSatisfy(isRecoverableDispatchBusy)
      expect(f.ingress.getDelivery(a.deliveryKey)).toMatchObject({ status: 'received', requestId: a.requestId, sessionId: null })
      expect(f.ingress.getDelivery(b.deliveryKey)?.outboxStatus).toBe('sent')
      expect(sent).toEqual(['done-runtime-b'])

      // Pass 2: if A is already in_flight (e.g. promoted reserved team) and gets IpcNotAdmittedError, it stays in_flight.
      await f.ingress.updateDeliveryStatus(a.deliveryKey, 'in_flight', 'session-runtime-a')
      await expect(service.dispatchPending()).rejects.toSatisfy(isRecoverableDispatchBusy)
      expect(f.ingress.getDelivery(a.deliveryKey)).toMatchObject({
        status: 'in_flight', requestId: a.requestId, sessionId: 'session-runtime-a',
      })
      expect(sent).toEqual(['done-runtime-b'])

      // Pass 3: tenant A finishes initializing -> completes with exact same delivery/requestId and sends once.
      tenantABusy = false
      await service.dispatchPending()
      expect(f.ingress.getDelivery(a.deliveryKey)).toMatchObject({
        status: 'completed', requestId: a.requestId, sessionId: 'session-runtime-a', outboxStatus: 'sent',
      })
      expect(sent).toEqual(['done-runtime-b', 'done-runtime-a'])
      expect(tenantASubmits).toBe(3)
    } finally {
      await service.close()
      await f.close()
    }
  })

  it('still fails loud when a pass hits both a recoverable IpcNotAdmittedError and a fatal error', async () => {
    const f = await createServiceFixture()
    const inputA = event({ chatId: 'chat-mix-a', eventId: 'evt-mix-a' })
    const inputB = event({ chatId: 'chat-mix-b', eventId: 'evt-mix-b' })
    await f.ingress.putBinding({
      bindingKey: encodeOperatorBindingKey('feishu', inputA.appId, inputA.tenantId, inputA.chatId, inputA.senderId),
      operatorId: f.operatorId, targetTenantId: 'runtime-a', provider: 'feishu',
      appId: inputA.appId, tenantId: inputA.tenantId, chatId: inputA.chatId, senderId: inputA.senderId,
      authorizedAt: new Date().toISOString(), revokedAt: null,
    })
    await f.ingress.putBinding({
      bindingKey: encodeOperatorBindingKey('feishu', inputB.appId, inputB.tenantId, inputB.chatId, inputB.senderId),
      operatorId: f.operatorId, targetTenantId: 'runtime-b', provider: 'feishu',
      appId: inputB.appId, tenantId: inputB.tenantId, chatId: inputB.chatId, senderId: inputB.senderId,
      authorizedAt: new Date().toISOString(), revokedAt: null,
    })
    const service = new IngressService(config, f.ingress, {
      async getClient(targetTenantId) {
        if (targetTenantId === 'runtime-b') throw new Error('[ERR_OPERATION_FAILED] database corrupt')
        return {
          submitDelivery: () => Promise.reject(new IpcNotAdmittedError('Team roster is still initializing')),
          getDelivery: () => Promise.reject(new Error('unexpected')),
          cancelDelivery: () => Promise.reject(new Error('unexpected')),
        }
      },
    }, { sendReply: () => Promise.resolve({ messageId: 'om' }) })
    try {
      await service.handleIncomingMessage(inputA)
      await service.handleIncomingMessage(inputB)
      let caught: unknown
      try {
        await service.dispatchPending()
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(AggregateError)
      expect(isRecoverableDispatchBusy(caught)).toBe(false)
    } finally {
      await service.close()
      await f.close()
    }
  })

})

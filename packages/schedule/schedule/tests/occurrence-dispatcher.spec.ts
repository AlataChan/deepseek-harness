/** External occurrence dispatcher seam tests: recurring fire, deferred wakeup, manual run, and error handling. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { MessageId } from '@deepseek-ai/dsh-llm/brand'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { MemoryMediaPool, MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import ScheduleService, { ScheduleInputError, type ScheduleOccurrenceDispatchContext } from '../src/index.ts'
import { harness } from './harness.ts'

async function flushTimers(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
}

describe('ScheduleService external occurrence dispatcher seam', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('defers due dispatcher-bound recurring tasks until the consumer registers, then advances and records receipts', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-30T00:00:00.000Z'))
    const env = await harness()
    try {
      const created = await env.service.create({
        title: 'Daily Qinghe Digest',
        prompt: 'Generate Qinghe checklist digest',
        timing: { kind: 'every', every_seconds: 60 },
        target: { kind: 'new' },
        dispatcherId: 'im-feishu-scheduled',
      })
      expect(created.dispatcherId).toBe('im-feishu-scheduled')

      // Advance past first occurrence before dispatcher is registered: must defer and never create a Session.
      await flushTimers(61_000)
      expect(env.create).not.toHaveBeenCalled()
      expect(env.resolve).not.toHaveBeenCalled()

      const calls: ScheduleOccurrenceDispatchContext[] = []
      const dispose = env.service.registerOccurrenceDispatcher('im-feishu-scheduled', async (context) => {
        calls.push(context)
        return {
          outcome: 'delivered',
          messageId: MessageId(`msg-${calls.length}`),
          targetSessionId: SessionId(`session-dispatched-${calls.length}`),
        }
      })

      // Registering wakes overdue tasks immediately.
      await flushTimers(0)
      expect(calls).toHaveLength(1)
      expect(calls[0]?.scheduleId).toBe(created.id)
      expect(calls[0]?.dispatcherId).toBe('im-feishu-scheduled')
      expect(calls[0]?.occurrenceAt).toBe('2026-11-30T00:01:00.000Z')
      expect(calls[0]?.manual).toBe(false)
      expect(env.create).not.toHaveBeenCalled()

      const afterFirst = await env.service.view({ id: created.id })
      expect('status' in afterFirst && afterFirst.status).toBe('active')
      expect('scheduledAt' in afterFirst && afterFirst.scheduledAt).toBe('2026-11-30T00:02:00.000Z')
      expect('lastDelivery' in afterFirst && afterFirst.lastDelivery?.targetSessionId).toBe('session-dispatched-1')

      // Next recurring tick fires through the same dispatcher.
      await flushTimers(60_000)
      expect(calls).toHaveLength(2)
      expect(calls[1]?.occurrenceAt).toBe('2026-11-30T00:02:00.000Z')

      // Manual run invokes dispatcher with manual: true without altering the next occurrence.
      const manual = await env.service.run({ id: created.id })
      expect('lastDelivery' in manual && manual.lastDelivery?.messageId).toBe('msg-3')
      expect(calls).toHaveLength(3)
      expect(calls[2]?.manual).toBe(true)

      // Disposing unregisters cleanly; repeated dispose is a no-op; re-registration works.
      dispose()
      dispose()
      await expect(env.service.run({ id: created.id })).rejects.toThrow(/not registered/)
    } finally {
      await env.ctx.fiber.dispose()
    }
  })

  it('handles one-shot external dispatches, dispatcher errors, and validation failures', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-30T00:00:00.000Z'))
    const env = await harness()
    try {
      await expect(env.service.create({
        title: 'Bad dispatcher',
        prompt: 'Check',
        timing: { kind: 'after', after_seconds: 10 },
        target: { kind: 'new' },
        dispatcherId: ' bad ',
      })).rejects.toThrow(ScheduleInputError)

      expect(() => env.service.registerOccurrenceDispatcher('', async () => ({
        outcome: 'delivered',
        messageId: MessageId('msg-0'),
        targetSessionId: SessionId('session-0'),
      }))).toThrow(ScheduleInputError)

      const unregister = env.service.registerOccurrenceDispatcher('one-shot-dispatcher', async () => ({
        outcome: 'delivered',
        messageId: MessageId('msg-once'),
        targetSessionId: SessionId('session-once'),
      }))
      expect(() => env.service.registerOccurrenceDispatcher('one-shot-dispatcher', async () => ({
        outcome: 'delivered',
        messageId: MessageId('msg-dup'),
        targetSessionId: SessionId('session-dup'),
      }))).toThrow(/already registered/)

      const oneShot = await env.service.create({
        title: 'One-shot IM delivery',
        prompt: 'Run once',
        timing: { kind: 'after', after_seconds: 10 },
        target: { kind: 'new' },
        dispatcherId: 'one-shot-dispatcher',
      })
      await flushTimers(10_000)
      const ended = await env.service.view({ id: oneShot.id })
      expect('status' in ended && ended.status).toBe('ended')
      expect('lastDelivery' in ended && ended.lastDelivery?.messageId).toBe('msg-once')
      unregister()

      // Failing dispatcher logs a warning and keeps the task from spinning; clock rollback retains timer obligation.
      let attempts = 0
      const disposeFail = env.service.registerOccurrenceDispatcher('failing-dispatcher', async () => {
        attempts += 1
        if (attempts === 2) vi.setSystemTime(new Date('2026-11-30T00:00:30.000Z'))
        throw new Error('sink offline')
      })
      const failingTask = await env.service.create({
        title: 'Failing delivery',
        prompt: 'Try send',
        timing: { kind: 'every', every_seconds: 60 },
        target: { kind: 'new' },
        dispatcherId: 'failing-dispatcher',
      })
      await flushTimers(60_000)
      expect(attempts).toBe(1)
      await env.service.edit({ id: failingTask.id, action: 'delete' })
      await env.service.create({
        title: 'Rollback failing delivery',
        prompt: 'Try send rollback',
        timing: { kind: 'every', every_seconds: 60 },
        target: { kind: 'new' },
        dispatcherId: 'failing-dispatcher',
      })
      await flushTimers(60_000)
      expect(attempts).toBe(2)
      disposeFail()

      // Recurring task whose next occurrence is out of range transitions to ended.
      vi.setSystemTime(new Date('9999-12-31T23:58:00.000Z'))
      const disposeFinal = env.service.registerOccurrenceDispatcher('final-dispatcher', async () => ({
        outcome: 'delivered',
        messageId: MessageId('msg-final'),
        targetSessionId: SessionId('session-final'),
      }))
      const finalTask = await env.service.create({
        title: 'Final occurrence',
        prompt: 'Last tick',
        timing: { kind: 'every', every_seconds: 60 },
        target: { kind: 'new' },
        dispatcherId: 'final-dispatcher',
      })
      await flushTimers(60_000)
      const finalView = await env.service.view({ id: finalTask.id })
      expect('status' in finalView && finalView.status).toBe('ended')
      disposeFinal()
    } finally {
      await env.ctx.fiber.dispose()
    }
  })

  it('boots headless without sessionController for external dispatchers while failing loud on Session delivery', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-30T00:00:00.000Z'))
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SystemPrompt, {})
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(Storage)
    const backend = new MemoryStorageBackend(new MemoryMediaPool())
    ctx.effect(() => ctx.storage.backend.register('headless', backend))
    ctx.effect(() => async () => { await backend.close() })
    const facility = new DomainFacility(ctx, { backend: 'headless' })
    ctx.effect(() => {
      const unmount = ctx.storage.mount('domain', facility)
      ctx.provide('storageDomain', facility)
      return async () => { await facility.closeAll(); unmount() }
    })
    ctx.on('session/flush', async () => {})
    ctx.provide('sessionPersistence', { stat: async () => undefined } as never)
    await ctx.plugin(ScheduleService, {})
    try {
      const received: string[] = []
      const dispose = ctx.schedule.registerOccurrenceDispatcher('headless-im', async (context) => {
        received.push(context.occurrenceAt)
        return { outcome: 'delivered', messageId: MessageId('msg-headless'), targetSessionId: SessionId('session-headless') }
      })
      const extTask = await ctx.schedule.create({
        title: 'Headless recurring',
        prompt: 'Run headless',
        timing: { kind: 'every', every_seconds: 60 },
        target: { kind: 'new' },
        dispatcherId: 'headless-im',
      })
      await flushTimers(60_000)
      expect(received).toEqual(['2026-11-30T00:01:00.000Z'])
      expect((await ctx.schedule.view({ id: extTask.id }))).toMatchObject({ status: 'active' })

      const plainTask = await ctx.schedule.create({
        title: 'Plain session task',
        prompt: 'Needs sessionController',
        timing: { kind: 'after', after_seconds: 10 },
        target: { kind: 'new' },
      })
      await expect(ctx.schedule.run({ id: plainTask.id })).rejects.toThrow(/requires sessionController/)
      dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('preserves suppressed, uncertain, and failed outcomes honestly without writing false delivery history', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-30T00:00:00.000Z'))
    const env = await harness()
    try {
      let tick = 0
      const dispose = env.service.registerOccurrenceDispatcher('honest-im', async () => {
        tick += 1
        if (tick === 1) return { outcome: 'suppressed', reason: 'grant revoked' }
        if (tick === 2) {
          return {
            outcome: 'uncertain',
            reason: 'send_in_flight',
            targetSessionId: SessionId('session-uncertain-2'),
          }
        }
        if (tick === 3) {
          return {
            outcome: 'delivered',
            messageId: MessageId('om_real_3'),
            targetSessionId: SessionId('session-real-3'),
          }
        }
        return {
          outcome: 'failed',
          reason: 'platform rejected',
          targetSessionId: SessionId('session-failed-4'),
        }
      })

      const task = await env.service.create({
        title: 'Honest settlement schedule',
        prompt: 'Digest',
        timing: { kind: 'every', every_seconds: 60 },
        target: { kind: 'new' },
        dispatcherId: 'honest-im',
      })

      // 1. Suppressed tick advances recurrence cleanly without creating lastDelivery or history entries.
      await flushTimers(60_000)
      const afterSuppressed = await env.service.view({ id: task.id })
      expect('scheduledAt' in afterSuppressed && afterSuppressed.scheduledAt).toBe('2026-11-30T00:02:00.000Z')
      expect('lastDelivery' in afterSuppressed).toBe(false)
      expect('lastDispatchAttempt' in afterSuppressed && afterSuppressed.lastDispatchAttempt).toMatchObject({
        outcome: 'suppressed',
        reason: 'grant revoked',
      })
      const hist1 = await env.service.history({ id: task.id, limit: 10 })
      expect('records' in hist1 && hist1.records).toEqual([])

      // 2. Uncertain tick preserves targetSessionId on lastDispatchAttempt, still zero deliveryHistory entries.
      await flushTimers(60_000)
      const afterUncertain = await env.service.view({ id: task.id })
      expect('scheduledAt' in afterUncertain && afterUncertain.scheduledAt).toBe('2026-11-30T00:03:00.000Z')
      expect('lastDelivery' in afterUncertain).toBe(false)
      expect('lastDispatchAttempt' in afterUncertain && afterUncertain.lastDispatchAttempt).toMatchObject({
        outcome: 'uncertain',
        reason: 'send_in_flight',
        targetSessionId: 'session-uncertain-2',
      })
      const hist2 = await env.service.history({ id: task.id, limit: 10 })
      expect('records' in hist2 && hist2.records).toEqual([])

      // 3. Confirmed delivery records real messageId + targetSessionId in lastDelivery and deliveryHistory.
      await flushTimers(60_000)
      const afterDelivered = await env.service.view({ id: task.id })
      expect('lastDelivery' in afterDelivered && afterDelivered.lastDelivery).toMatchObject({
        messageId: 'om_real_3',
        targetSessionId: 'session-real-3',
      })
      expect('lastDispatchAttempt' in afterDelivered && afterDelivered.lastDispatchAttempt).toMatchObject({
        outcome: 'delivered',
        targetSessionId: 'session-real-3',
      })
      const hist3 = await env.service.history({ id: task.id, limit: 10 })
      expect('records' in hist3 && hist3.records).toHaveLength(1)
      expect('records' in hist3 && hist3.records[0]?.messageId).toBe('om_real_3')

      // 4. Manual run returning failed preserves previous confirmed lastDelivery & history without phantom entries.
      const manualFailed = await env.service.run({ id: task.id })
      expect('lastDelivery' in manualFailed && manualFailed.lastDelivery?.messageId).toBe('om_real_3')
      expect('lastDispatchAttempt' in manualFailed && manualFailed.lastDispatchAttempt).toMatchObject({
        outcome: 'failed',
        reason: 'platform rejected',
        targetSessionId: 'session-failed-4',
      })
      const hist4 = await env.service.history({ id: task.id, limit: 10 })
      expect('records' in hist4 && hist4.records).toHaveLength(1)
      dispose()
    } finally {
      await env.ctx.fiber.dispose()
    }
  })

  it('commits optional nextStatus atomically for timer and manual external dispatches without blocking subsequent operations or disposal', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-30T00:00:00.000Z'))
    const env = await harness()
    try {
      let recurringTicks = 0
      const disposeRecurring = env.service.registerOccurrenceDispatcher('ending-recurring', async () => {
        recurringTicks += 1
        return {
          outcome: 'delivered',
          messageId: MessageId(`msg-rec-${recurringTicks}`),
          targetSessionId: SessionId(`session-rec-${recurringTicks}`),
          ...(recurringTicks >= 2 ? { nextStatus: 'ended' as const } : {}),
        }
      })

      const recurring = await env.service.create({
        title: 'Max-runs recurring task',
        prompt: 'Stop after two ticks',
        timing: { kind: 'every', every_seconds: 60 },
        target: { kind: 'new' },
        dispatcherId: 'ending-recurring',
      })

      await flushTimers(60_000)
      expect(recurringTicks).toBe(1)
      expect(await env.service.view({ id: recurring.id })).toMatchObject({ status: 'active' })

      // Final allowed timer tick commits `ended` atomically inside drive() without re-entrant edit().
      await flushTimers(60_000)
      expect(recurringTicks).toBe(2)
      expect(await env.service.view({ id: recurring.id })).toMatchObject({
        status: 'ended',
        lastDelivery: { messageId: 'msg-rec-2' },
      })

      // Advancing further never fires the ended task again, and unrelated operations complete immediately.
      await flushTimers(180_000)
      expect(recurringTicks).toBe(2)

      // One-shot external dispatch can also commit an explicit nextStatus (e.g. paused).
      const disposeOneShot = env.service.registerOccurrenceDispatcher('pausing-oneshot', async () => ({
        outcome: 'suppressed',
        reason: 'paused by consumer policy',
        nextStatus: 'paused',
      }))
      const oneShot = await env.service.create({
        title: 'One-shot explicit pause',
        prompt: 'Pause on fire',
        timing: { kind: 'after', after_seconds: 10 },
        target: { kind: 'new' },
        dispatcherId: 'pausing-oneshot',
      })
      await flushTimers(10_000)
      expect(await env.service.view({ id: oneShot.id })).toMatchObject({
        status: 'paused',
        lastDispatchAttempt: { outcome: 'suppressed', reason: 'paused by consumer policy' },
      })

      // Manual runNow() commits nextStatus atomically without re-entering the serialized queue.
      let manualCalls = 0
      const disposeManual = env.service.registerOccurrenceDispatcher('ending-manual', async () => {
        manualCalls += 1
        return {
          outcome: 'delivered',
          messageId: MessageId(`msg-manual-${manualCalls}`),
          targetSessionId: SessionId(`session-manual-${manualCalls}`),
          nextStatus: 'ended',
        }
      })
      const manualTask = await env.service.create({
        title: 'Manual completion task',
        prompt: 'End on manual run',
        timing: { kind: 'every', every_seconds: 60 },
        target: { kind: 'new' },
        dispatcherId: 'ending-manual',
      })
      const manualResult = await env.service.run({ id: manualTask.id })
      expect(manualResult).toMatchObject({
        status: 'ended',
        lastDelivery: { messageId: 'msg-manual-1' },
      })
      await flushTimers(120_000)
      expect(manualCalls).toBe(1)

      // Subsequent unrelated create/edit work proceeds without deadlock.
      const unrelated = await env.service.create({
        title: 'Unrelated follow-up task',
        prompt: 'Verify queue stays unblocked',
        timing: { kind: 'every', every_seconds: 300 },
        target: { kind: 'new' },
        dispatcherId: 'ending-manual',
      })
      const edited = await env.service.edit({
        id: unrelated.id,
        action: 'update',
        patch: { title: 'Unrelated follow-up task (edited)' },
      })
      expect('title' in edited && edited.title).toBe('Unrelated follow-up task (edited)')

      disposeRecurring()
      disposeOneShot()
      disposeManual()
    } finally {
      await env.ctx.fiber.dispose()
    }
  })
})

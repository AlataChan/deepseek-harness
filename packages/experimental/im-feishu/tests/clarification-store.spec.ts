/** Durable private questions. A retry keeps the request id, and the wrong person cannot resume it. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { describe, expect, it } from 'vitest'
import { ClarificationStore, clarificationDomainSpec, type ClarificationRecord } from '../src/clarification-store.ts'
import { TaskAdmissionError } from '../src/person-identity.ts'

const choice = { taskId: 'task-1', title: '青禾申报', state: 'completed' }

async function openStore() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-im-clarify-'))
  const ctx = new Context()
  await ctx.plugin(Storage)
  const sqlite = new SqliteStorageBackend({ path: join(root, 'clarify.sqlite'), journalMode: 'wal' })
  const unregister = ctx.storage.backend.register('clarify', sqlite)
  const facility = new DomainFacility(ctx, { backend: 'clarify', routes: {} })
  const domain = await facility.open(clarificationDomainSpec)
  const store = new ClarificationStore(domain)
  return { store, domain, close: async () => {
    await domain.close()
    await sqlite.close()
    unregister()
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  } }
}

function question(overrides: Partial<ClarificationRecord> = {}) {
  return {
    questionDeliveryKey: 'delivery-question', personKey: 'person-a', chatId: 'oc_dm', senderId: 'ou_owner',
    provider: 'feishu' as const, appId: 'app', tenantId: 'tenant-a', choices: [choice],
    expiresAt: '2099-01-01T00:00:00.000Z', ...overrides,
  }
}

describe('clarification store', () => {
  it('keeps one answer and its request id across a retry, and rejects the wrong person, thread, or stale reply', async () => {
    const fx = await openStore()
    try {
      const asked = await fx.store.ask(question())
      await fx.store.noteReply(asked.questionDeliveryKey, 'om_question')
      const accepted = await fx.store.accept({
        questionId: asked.id, deliveryKey: 'delivery-answer', personKey: 'person-a', chatId: 'oc_dm', senderId: 'ou_owner',
        taskId: 'task-1', answerText: '青禾申报', nextRequestId: 'request-stable', now: '2026-11-28T00:00:00.000Z',
      })
      expect(accepted).toEqual({ nextRequestId: 'request-stable', taskId: 'task-1', replayed: false })
      const replayed = await fx.store.accept({
        questionId: asked.id, deliveryKey: 'delivery-answer', personKey: 'person-a', chatId: 'oc_dm', senderId: 'ou_owner',
        taskId: 'task-1', answerText: 'again', nextRequestId: 'request-other', now: '2026-11-28T00:00:00.000Z',
      })
      expect(replayed).toEqual({ nextRequestId: 'request-stable', taskId: 'task-1', replayed: true })
      await expect(fx.store.accept({
        questionId: asked.id, deliveryKey: 'delivery-other', personKey: 'person-a', chatId: 'oc_dm', senderId: 'ou_owner',
        taskId: 'task-1', answerText: '青禾申报', nextRequestId: 'request-2', now: '2026-11-28T00:00:00.000Z',
      })).rejects.toThrow(TaskAdmissionError)
      const second = await fx.store.ask(question({ questionDeliveryKey: 'delivery-wrong' }))
      await expect(fx.store.accept({
        questionId: second.id, deliveryKey: 'delivery-person', personKey: 'person-b', chatId: 'oc_dm', senderId: 'ou_other',
        taskId: 'task-1', answerText: '青禾申报', nextRequestId: 'request-3', now: '2026-11-28T00:00:00.000Z',
      })).rejects.toThrow(/different person/)
      await expect(fx.store.accept({
        questionId: second.id, deliveryKey: 'delivery-chat', personKey: 'person-a', chatId: 'oc_other', senderId: 'ou_owner',
        taskId: 'task-1', answerText: '青禾申报', nextRequestId: 'request-4', now: '2026-11-28T00:00:00.000Z',
      })).rejects.toThrow(/different conversation/)
      const stale = await fx.store.ask(question({
        questionDeliveryKey: 'delivery-stale', expiresAt: '2020-01-01T00:00:00.000Z',
      }))
      await expect(fx.store.accept({
        questionId: stale.id, deliveryKey: 'delivery-stale-answer', personKey: 'person-a', chatId: 'oc_dm', senderId: 'ou_owner',
        taskId: 'task-1', answerText: '青禾申报', nextRequestId: 'request-5', now: '2026-11-28T00:00:00.000Z',
      })).rejects.toThrow(/expired/)
      expect(fx.store.pending('person-a', 'oc_dm', '2026-11-28T00:00:00.000Z').map(item => item.id)).toEqual([second.id])
      const reopened = new ClarificationStore(fx.domain)
      expect(reopened.pending('person-a', 'oc_dm', '2026-11-28T00:00:00.000Z').map(item => item.id)).toEqual([second.id])
      const again = await reopened.accept({
        questionId: asked.id, deliveryKey: 'delivery-answer', personKey: 'person-a', chatId: 'oc_dm', senderId: 'ou_owner',
        taskId: 'task-1', answerText: '青禾申报', nextRequestId: 'request-other', now: '2026-11-28T00:00:00.000Z',
      })
      expect(again.nextRequestId).toBe('request-stable')
      expect(reopened.acceptedByDelivery('delivery-answer')).toEqual({
        questionId: asked.id, taskId: 'task-1', nextRequestId: 'request-stable',
      })
      const fact = await fx.store.askFact({
        questionDeliveryKey: 'delivery-fact', personKey: 'person-a', chatId: 'oc_other', senderId: 'ou_owner',
        provider: 'feishu', appId: 'app', tenantId: 'tenant-a', taskId: 'task-fact', sessionId: 'session-fact',
        callId: 'call-fact', questionText: '这项申报的截止日期是哪一天？', expiresAt: '2099-01-01T00:00:00.000Z',
      })
      expect(fact.purpose).toBe('missing-fact')
      expect(fx.store.questionForDelivery('delivery-fact')?.questionText).toBe('这项申报的截止日期是哪一天？')
      await expect(fx.store.askFact({
        questionDeliveryKey: 'delivery-fact-2', personKey: 'person-a', chatId: 'oc_other', senderId: 'ou_owner',
        provider: 'feishu', appId: 'app', tenantId: 'tenant-a', taskId: 'task-fact', sessionId: 'session-fact',
        callId: 'call-fact-2', questionText: '另一个问题', expiresAt: '2099-01-01T00:00:00.000Z',
      })).rejects.toThrow(/already waiting/)
      const answered = await fx.store.accept({
        questionId: fact.id, deliveryKey: 'delivery-fact-answer', personKey: 'person-a', chatId: 'oc_other', senderId: 'ou_owner',
        taskId: 'task-fact', answerText: '截止日期是4月30日', nextRequestId: 'request-fact', now: '2026-11-28T00:00:00.000Z',
      })
      expect(answered).toEqual({ nextRequestId: 'request-fact', taskId: 'task-fact', replayed: false })
      const audience = { personKey: 'person-a', chatId: 'oc_other', sessionIds: ['session-fact'] }
      expect(fx.store.acceptedFacts(audience)).toEqual([{
        sessionId: 'session-fact', question: '这项申报的截止日期是哪一天？', answer: '截止日期是4月30日',
      }])
      expect(fx.store.acceptedFacts({ ...audience, personKey: 'person-b' })).toEqual([])
      expect(fx.store.acceptedFacts({ ...audience, chatId: 'oc_dm' })).toEqual([])
      expect(fx.store.acceptedFacts({ ...audience, sessionIds: [] })).toEqual([])
    } finally { await fx.close() }
  })

  it('scopes a reused call id to the pending session and delivery', async () => {
    const fx = await openStore()
    try {
      const fact = {
        personKey: 'person-a', chatId: 'oc_dm', senderId: 'ou_owner', provider: 'feishu' as const,
        appId: 'app', tenantId: 'tenant-a', callId: 'call-shared', questionText: '这项申报的截止日期是哪一天？',
        expiresAt: '2099-01-01T00:00:00.000Z',
      }
      const first = await fx.store.askFact({
        ...fact, questionDeliveryKey: 'delivery-a', taskId: 'task-a', sessionId: 'session-a',
      })
      await fx.store.accept({
        questionId: first.id, deliveryKey: 'delivery-a-answer', personKey: 'person-a', chatId: 'oc_dm', senderId: 'ou_owner',
        taskId: 'task-a', answerText: '截止日期是4月30日', nextRequestId: 'request-a', now: '2026-11-28T00:00:00.000Z',
      })
      const second = await fx.store.askFact({
        ...fact, questionDeliveryKey: 'delivery-b', taskId: 'task-b', sessionId: 'session-b',
      })
      const stored = [...fx.domain.table('questions').entries()].map(([, record]) => record)
      const callIdOnly = stored.find(record => record.callId === 'call-shared')
      expect(callIdOnly?.state).toBe('accepted')
      expect(callIdOnly?.sessionId).toBe('session-a')
      const now = '2026-11-28T00:00:00.000Z'
      expect(fx.store.pendingFactForTurn({
        callId: 'call-shared', sessionId: 'session-a', deliveryKey: 'delivery-a', now,
      })).toBeUndefined()
      expect(fx.store.pendingFactForTurn({
        callId: 'call-shared', sessionId: 'session-b', deliveryKey: 'delivery-b', now,
      })?.id).toBe(second.id)
      const expired = await fx.store.askFact({
        ...fact, questionDeliveryKey: 'delivery-c', taskId: 'task-c', sessionId: 'session-c',
        expiresAt: '2020-01-01T00:00:00.000Z',
      })
      expect(fx.store.pendingFactForTurn({
        callId: 'call-shared', sessionId: 'session-c', deliveryKey: 'delivery-c', now,
      })).toBeUndefined()
      expect(expired.state).toBe('pending')
    } finally { await fx.close() }
  })
})

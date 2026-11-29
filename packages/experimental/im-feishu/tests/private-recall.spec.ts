/** Recall reads only the sessions selected for the current person, assistant, and private chat. */
import { describe, expect, it } from 'vitest'
import { Session, SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { boundedExcerpt, linesFromEvents, recallAcceptedFact, recallExcerpt, selectRecallSessions, type RecallCandidate } from '../src/private-recall.ts'

const current = { personKey: 'person-a', assistantId: 'assistant-a', audienceChatId: 'oc_dm' }

function candidate(overrides: Partial<RecallCandidate>): RecallCandidate {
  return {
    sessionId: 'session-a', personKey: current.personKey, assistantId: current.assistantId,
    audienceChatId: current.audienceChatId, revoked: false, group: false, ...overrides,
  }
}

describe('private recall', () => {
  it('returns the saved answer when the result puts the deadline below a heading', async () => {
    const query = '截止日期'
    expect(await recallExcerpt(['allowed'], query, async () => ['截止日期\n4 月 30 日'])).toBeUndefined()
    const fact = { sessionId: 'allowed', question: '这项申报的截止日期是哪一天？', answer: '4 月 30 日' }
    expect(recallAcceptedFact([fact], query)).toEqual({ sessionId: 'allowed', excerpt: '截止日期：4 月 30 日' })
    expect(recallAcceptedFact([{ ...fact, answer: '截止日期是4月30日' }], query)?.excerpt).toBe('截止日期是4月30日')
    expect(recallAcceptedFact([fact], '提交人')).toBeUndefined()
  })

  it('drops another person, another assistant, a revoked session, and group history before searching', async () => {
    const ids = selectRecallSessions([
      candidate({ sessionId: 'allowed' }),
      candidate({ sessionId: 'other-person', personKey: 'person-b' }),
      candidate({ sessionId: 'other-assistant', assistantId: 'assistant-b' }),
      candidate({ sessionId: 'revoked', revoked: true }),
      candidate({ sessionId: 'group', group: true, audienceChatId: 'oc_group' }),
    ], current)
    expect(ids).toEqual(['allowed'])
    const seen: string[] = []
    const hit = await recallExcerpt(ids, '截止日期', async (sessionId) => {
      seen.push(sessionId)
      if (sessionId !== 'allowed') throw new Error(`read ${sessionId}`)
      return ['其他内容', '申报截止日期是4月30日，请在此前提交']
    }, async (sessionId) => {
      seen.push(`query:${sessionId}`)
      return undefined
    })
    expect(seen).toEqual(['query:allowed', 'allowed'])
    expect(hit?.sessionId).toBe('allowed')
    expect(hit?.excerpt).toContain('4月30日')
    expect(hit?.excerpt.length).toBeLessThanOrEqual(180)
    const fallback = await recallExcerpt(['allowed'], '截止日期', async () => ['截止日期是4月30日'], async () => {
      throw new Error('session search is disabled')
    })
    expect(fallback?.excerpt).toContain('4月30日')
    expect(boundedExcerpt('x'.repeat(500) + '截止日期是4月30日' + 'y'.repeat(500), '截止日期')?.length).toBeLessThanOrEqual(180)
    const cited = await recallExcerpt(['allowed'], '截止日期', async () => [
      'route:continue\nnext-request:11111111-1111-4111-8111-111111111111\n青禾申报清单已记下：截止日期是4月30日。还缺预算说明。',
    ])
    expect(cited?.excerpt).toContain('青禾申报清单已记下')
    expect(cited?.excerpt).not.toContain('route:')
    expect(cited?.excerpt).not.toMatch(/[0-9a-f]{8}-/)
    const sessionId = SessionId('55555555-5555-4555-8555-555555555555')
    const session = Session.create(sessionId, undefined, {
      version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: 1, cwd: '/tmp/recall', isSeeded: false,
    })
    const answer = '青禾申报清单已记下：截止日期是4月30日。还缺预算说明。'
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '上次的截止日期是哪天\nroute:recall\nrecall-source:55555555-5555-4555-8555-555555555555\nexcerpt:截止日期是4月30日' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1, step: 1, stream: [],
      message: createAssistantMessage({
        content: [{ type: 'text', text: answer }],
        source: { provider: 'fixture', model: 'fixture' },
      }),
    }, { surfaceOp: 'append' })
    const eligible = linesFromEvents(session.snapshotEvents())
    expect(eligible).toEqual([answer])
    const unansweredId = SessionId('66666666-6666-4666-8666-666666666666')
    const unanswered = Session.create(unansweredId, undefined, {
      version: SESSION_FORMAT_VERSION, id: unansweredId, createdAt: 1, cwd: '/tmp/recall', isSeeded: false,
    })
    unanswered.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '上次的截止日期是哪天' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    expect(linesFromEvents(unanswered.snapshotEvents())).toEqual([])
  })
})

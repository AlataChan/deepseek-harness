/** Host checks for private routing. A proposal never selects a task the person cannot see. */
import { describe, expect, it } from 'vitest'
import { decideRoute, taskTitle, type PendingRouteQuestion, type RouteFacts, type VisibleTaskChoice } from '../src/conversation-route.ts'
import { stripBoundBotMention } from '../src/group-mention.ts'

const first: VisibleTaskChoice = { taskId: 'task-1', title: '青禾申报', state: 'completed' }
const second: VisibleTaskChoice = { taskId: 'task-2', title: '预算表', state: 'completed' }

function facts(text: string, overrides: Partial<RouteFacts> = {}): RouteFacts {
  return { text, visible: [first], pending: [], grant: 'owner', ...overrides }
}

describe('private conversation routing', () => {
  it('keeps explicit commands and does not turn a greeting or status into a checklist', () => {
    expect(decideRoute(facts('im-op:new\ntool:read a')).kind).toBe('task')
    expect(decideRoute(facts('im-op:continue task-1\nhold-send'))).toMatchObject({ kind: 'task', taskId: 'task-1' })
    expect(decideRoute(facts('im-op:refresh')).kind).toBe('refresh')
    expect(decideRoute(facts('你好'))).toMatchObject({ kind: 'conversation', route: 'conversation' })
    expect(decideRoute(facts('现在什么进度'))).toMatchObject({ kind: 'conversation', route: 'status' })
    expect(decideRoute(facts('帮我看看青禾申报还缺什么'))).toMatchObject({ kind: 'task', operation: 'new' })
    expect(taskTitle('im-op:new\ntool:read a')).toBe('task')
    expect(taskTitle('帮我看看青禾申报还缺什么')).toBe('帮我看看青禾申报还缺什么')
  })

  it('asks with only the visible titles and resumes none when more than one task fits', () => {
    const decision = decideRoute(facts('接着做', { visible: [first, second] }))
    expect(decision).toMatchObject({ kind: 'clarify' })
    if (decision.kind !== 'clarify') throw new Error('expected a question')
    expect(decision.choices.map(choice => choice.title)).toEqual(['青禾申报', '预算表'])
  })

  it('continues the only visible task and rejects a model proposal for a hidden task', () => {
    expect(decideRoute(facts('接着做'))).toMatchObject({ kind: 'task', operation: 'continue', taskId: 'task-1' })
    const hidden = decideRoute(facts('intent:{"action":"continue","taskId":"task-hidden"}\n接着做'))
    expect(hidden).toMatchObject({ kind: 'reject' })
    expect(decideRoute(facts('intent:{'))).toMatchObject({ kind: 'reject' })
    expect(decideRoute(facts('帮我看看青禾申报还缺什么', { grant: 'absent' }))).toMatchObject({ kind: 'reject' })
  })

  it('lets one unambiguous reply answer one question and rejects an ambiguous or quoted mismatch', () => {
    const pending: PendingRouteQuestion[] = [{
      id: 'question-1', questionMessageId: 'om_question', questionDeliveryKey: 'delivery-question',
      choices: [first, second], purpose: 'select-task', taskId: null,
    }]
    expect(decideRoute(facts('好的', { visible: [first, second], pending })).kind).toBe('reject')
    expect(decideRoute(facts('青禾申报', { visible: [first, second], pending }))).toMatchObject({
      kind: 'answer', questionId: 'question-1', taskId: 'task-1',
    })
    expect(decideRoute(facts('答复 task-2', { visible: [first, second], pending }))).toMatchObject({ taskId: 'task-2' })
    const other: PendingRouteQuestion = {
      id: 'question-2', questionMessageId: 'om_other', questionDeliveryKey: 'delivery-other',
      choices: [first, second], purpose: 'select-task', taskId: null,
    }
    expect(decideRoute(facts('青禾申报', { visible: [first, second], pending: [pending[0]!, other] })).kind).toBe('reject')
    expect(decideRoute(facts('青禾申报', {
      visible: [first, second], pending: [pending[0]!, other], quotedMessageId: 'om_question',
    }))).toMatchObject({ kind: 'answer', questionId: 'question-1', taskId: 'task-1' })
    expect(decideRoute(facts('青禾申报', {
      visible: [first, second], pending, quotedMessageId: 'om_missing',
    }))).toMatchObject({ kind: 'reject' })
    expect(decideRoute(facts('继续补充材料', {
      visible: [first, second], pending: [], quotedMessageId: 'om_result', quotedTaskId: 'task-1',
    }))).toMatchObject({ kind: 'task', operation: 'continue', taskId: 'task-1' })
    expect(decideRoute(facts('好的，先这样', {
      visible: [first, second], pending: [], quotedMessageId: 'om_unknown',
    }))).toMatchObject({ kind: 'conversation' })
    expect(decideRoute(facts('继续补充材料', {
      visible: [first], pending: [], quotedMessageId: 'om_fact', quotedTaskId: 'task-1',
      quotedQuestion: { state: 'accepted' },
    }))).toMatchObject({ kind: 'reject' })
    expect(decideRoute(facts('继续补充材料', {
      visible: [first], pending: [], quotedDeliveryKey: 'delivery-fact', quotedTaskId: 'task-1',
      quotedQuestion: { state: 'accepted' },
    }))).toMatchObject({ kind: 'reject' })
    expect(decideRoute(facts('继续补充材料', {
      visible: [first], pending: [], quotedMessageId: 'om_fact', quotedTaskId: 'task-1',
      quotedQuestion: { state: 'expired' },
    }))).toMatchObject({ kind: 'reject' })
    expect(decideRoute(facts('继续补充材料', {
      visible: [first], pending: [], quotedMessageId: 'om_result', quotedTaskId: 'task-1',
    }))).toMatchObject({ kind: 'task', operation: 'continue', taskId: 'task-1' })
    const fact: PendingRouteQuestion = {
      id: 'fact-1', questionMessageId: 'om_fact', questionDeliveryKey: 'delivery-fact',
      choices: [], purpose: 'missing-fact', taskId: 'task-1',
    }
    expect(decideRoute(facts('截止日期是4月30日', { visible: [first], pending: [fact] }))).toMatchObject({
      kind: 'answer', questionId: 'fact-1', taskId: 'task-1',
    })
    const otherFact: PendingRouteQuestion = {
      id: 'fact-2', questionMessageId: 'om_fact_2', questionDeliveryKey: 'delivery-fact-2',
      choices: [], purpose: 'missing-fact', taskId: 'task-2',
    }
    expect(decideRoute(facts('帮我看看附件还缺什么', { visible: [first, second], pending: [fact] }))).toMatchObject({
      kind: 'task', operation: 'new',
    })
    expect(decideRoute(facts('合同金额是5万元', { visible: [first, second], pending: [fact, otherFact] })).kind).toBe('reject')
    expect(decideRoute(facts('合同金额是5万元', {
      visible: [first, second], pending: [fact, otherFact], quotedMessageId: 'om_fact_2',
    }))).toMatchObject({ kind: 'answer', questionId: 'fact-2', taskId: 'task-2' })
  })
})

describe('group conversation routing', () => {
  it('starts the roster, withholds private recall, and keeps a checklist follow-up', () => {
    expect(decideRoute(facts('帮我看看这份材料还缺什么', { channel: 'group' }))).toMatchObject({
      kind: 'task', execution: 'team', operation: 'new',
    })
    expect(decideRoute(facts('文书组 帮我看看', { channel: 'private' }))).toMatchObject({ kind: 'task', execution: 'team' })
    const ordinary = decideRoute(facts('帮我看看', { channel: 'private' }))
    expect(ordinary.kind === 'task' ? ordinary.execution : undefined).toBeUndefined()
    expect(decideRoute(facts('还记得上次说的截止日期吗', { channel: 'group' }))).toMatchObject({ kind: 'withhold' })
    expect(decideRoute(facts('帮我看看还缺什么，截止日期是周五', { channel: 'group' }))).toMatchObject({
      kind: 'task', execution: 'team',
    })
    expect(decideRoute(facts('im-op:refresh', { channel: 'group' }))).toMatchObject({ kind: 'reject' })
    expect(decideRoute(facts('你好', { channel: 'group', grant: 'absent' }))).toMatchObject({ kind: 'reject' })
  })

  it('routes verified bound-bot group commands, greetings, pickers, and titles cleanly after stripping @_user_1', () => {
    const bot = [{ key: '@_user_1', name: '文书组', openId: 'ou_bot' }]
    const clean = (raw: string) => stripBoundBotMention(raw, bot, 'ou_bot')
    expect(decideRoute(facts(clean('@_user_1 状态'), { channel: 'group' }))).toMatchObject({
      kind: 'conversation', route: 'status',
    })
    const created = decideRoute(facts(clean('@_user_1，新建 月报整理'), { channel: 'group' }))
    expect(created).toMatchObject({ kind: 'task', operation: 'new', execution: 'team', prompt: '月报整理' })
    expect(taskTitle(clean('@_user_1，帮我看看青禾申报还缺什么'))).toBe('帮我看看青禾申报还缺什么')
    expect(decideRoute(facts(clean('@_user_1 继续 task-1'), { channel: 'group' }))).toMatchObject({
      kind: 'task', operation: 'continue', taskId: 'task-1',
    })
    expect(decideRoute(facts(clean('@_user_1 你好'), { channel: 'group' }))).toMatchObject({
      kind: 'conversation', route: 'conversation',
    })
    const pending: PendingRouteQuestion[] = [{
      id: 'q-group-1', questionMessageId: 'om_q1', questionDeliveryKey: 'del_q1',
      choices: [first, second], purpose: 'select-task', taskId: null,
    }]
    expect(decideRoute(facts(clean('@_user_1 第1个'), { channel: 'group', visible: [first, second], pending }))).toMatchObject({
      kind: 'answer', questionId: 'q-group-1', taskId: 'task-1',
    })
    expect(decideRoute(facts(clean('@_user_1 答复 task-2'), { channel: 'group', visible: [first, second], pending }))).toMatchObject({
      kind: 'answer', questionId: 'q-group-1', taskId: 'task-2',
    })
  })

  it('opens an explicit new group task without answering a waiting fact', () => {
    const pending: PendingRouteQuestion[] = [{
      id: 'q-fact', questionMessageId: 'om_fact', questionDeliveryKey: 'del_fact',
      choices: [first], purpose: 'missing-fact', taskId: first.taskId,
    }]
    const group = { channel: 'group' as const, visible: [first], pending }
    expect(decideRoute(facts('新建 帮我看看青禾申报还缺什么', group))).toMatchObject({
      kind: 'task', operation: 'new', execution: 'team', prompt: '帮我看看青禾申报还缺什么',
    })
    expect(decideRoute(facts('4月30日', group))).toMatchObject({
      kind: 'answer', questionId: 'q-fact', taskId: first.taskId,
    })
  })
})

/**
 * Host routing for one private assistant.
 * A model may propose an action. This module checks the action and the visible targets before any task is created.
 * @module @deepseek-ai/dsh-experimental-im-feishu/conversation-route
 */

/** One task the current person can already see in this private conversation. */
export interface VisibleTaskChoice {
  readonly taskId: string
  readonly title: string
  readonly state: string
}

/** One saved question. A missing fact names its checklist; a picker names visible tasks. */
export interface PendingRouteQuestion {
  readonly id: string
  readonly choices: readonly VisibleTaskChoice[]
  readonly questionMessageId: string | null
  readonly questionDeliveryKey: string
  readonly purpose: 'select-task' | 'missing-fact'
  readonly taskId: string | null
}

/** Facts the host already established. The utterance cannot add a person, project, or task. */
export interface RouteFacts {
  readonly text: string
  readonly visible: readonly VisibleTaskChoice[]
  readonly pending: readonly PendingRouteQuestion[]
  readonly quotedMessageId?: string
  /** Delivery whose confirmed platform message this utterance quotes. */
  readonly quotedDeliveryKey?: string
  /** Task that produced the quoted result, already checked against the current grant. */
  readonly quotedTaskId?: string
  /** Question this quote addresses, including one that was already accepted, cancelled, or expired. */
  readonly quotedQuestion?: { readonly state: 'pending' | 'accepted' | 'cancelled' | 'expired' }
  readonly grant: 'owner' | 'reader' | 'absent'
  /** Absent means the private assistant route. Group facts must already omit private titles. */
  readonly channel?: 'private' | 'group'
}

/** What the host will do. `reject` creates nothing and resumes nothing. */
export type RouteDecision =
  | { readonly kind: 'refresh' }
  | { readonly kind: 'reject'; readonly reason: string }
  | {
    readonly kind: 'task'
    readonly operation: 'new' | 'continue'
    readonly prompt: string
    readonly route: 'new' | 'continue'
    readonly taskId?: string
    readonly nextRequestId?: string
    /** Absent means the bound private assistant. `team` is the allowlisted roster. */
    readonly execution?: 'team'
  }
  | { readonly kind: 'withhold'; readonly prompt: string; readonly notice: string }
  | {
    readonly kind: 'conversation'
    readonly route: 'conversation' | 'status' | 'recall'
    readonly prompt: string
    readonly notice?: string
  }
  | { readonly kind: 'clarify'; readonly choices: readonly VisibleTaskChoice[] }
  | { readonly kind: 'answer'; readonly questionId: string; readonly taskId: string; readonly prompt: string }
  | { readonly kind: 'reset_conversation'; readonly prompt: string }

interface Proposal {
  readonly action: 'new' | 'continue' | 'status' | 'conversation' | 'recall' | 'answer' | 'refresh' | 'reset_conversation' | 'invalid'
  readonly prompt: string
  readonly taskId?: string
  readonly greeting: boolean
  readonly explicit: boolean
  readonly reason?: string
}

const CHOICE_LIMIT = 8

/**
 * First visible line of a task prompt, capped so a picker cannot carry another task's body.
 * @param prompt - Stored task prompt.
 * @returns A short title.
 */
export function taskTitle(prompt: string): string {
  const line = prompt.split('\n').map(item => item.trim()).find(item => item !== ''
    && !item.startsWith('im-op:') && !item.startsWith('tool:')
    && !item.startsWith('route:') && !item.startsWith('assistant:') && !item.startsWith('next-request:'))
  return firstCodePoints(line ?? 'task', 40)
}

function firstCodePoints(text: string, limit: number): string {
  let result = ''
  let count = 0
  for (const char of text) {
    if (count >= limit) break
    result += char
    count += 1
  }
  return result
}

/**
 * Decide one private utterance.
 * Explicit commands stay available. Ordinary text does not create a checklist unless it asks for one.
 * @param facts - Utterance plus the tasks and questions already visible to this person.
 * @returns The host decision. An invalid model proposal is a rejection.
 */
export function decideRoute(facts: RouteFacts): RouteDecision {
  if (facts.channel === 'group') return decideGroup(facts)
  const proposal = classifyUtterance(facts.text)
  if (proposal.action === 'invalid') return { kind: 'reject', reason: proposal.reason ?? 'Intent was not accepted' }
  if (facts.grant === 'absent') return { kind: 'reject', reason: 'Project grant is not current' }
  if (proposal.action === 'refresh') return { kind: 'refresh' }
  if (proposal.action === 'reset_conversation') return { kind: 'reset_conversation', prompt: proposal.prompt }
  // Quoted replies to consumed, cancelled, or expired questions always fail closed without reopening settled tasks.
  if (facts.quotedQuestion !== undefined && facts.quotedQuestion.state !== 'pending') {
    return { kind: 'reject', reason: 'Quoted question was already answered, cancelled, or expired' }
  }
  if (proposal.action === 'answer') return answerCommand(proposal, facts)
  // A second checklist is independent of a fact that is already waiting.
  if (proposal.action === 'new' && facts.pending.some(question => question.purpose === 'missing-fact')) return newTask(proposal, facts)
  if (proposal.action === 'new' && proposal.explicit) return newTask(proposal, facts)
  if (proposal.action === 'continue' && proposal.taskId !== undefined) return continueDecision(proposal, facts)
  if (proposal.greeting) return { kind: 'conversation', route: 'conversation', prompt: proposal.prompt }
  if (proposal.action === 'status') return { kind: 'conversation', route: 'status', prompt: proposal.prompt }
  // A saved question is resolved before checklist or follow-up words can open another task.
  if (facts.pending.length > 0 || facts.quotedMessageId !== undefined) return ordinaryReply(proposal, facts)
  if (proposal.action === 'recall') return { kind: 'conversation', route: 'recall', prompt: proposal.prompt }
  if (proposal.action === 'continue') return continueDecision(proposal, facts)
  if (proposal.action === 'new') return newTask(proposal, facts)
  return ordinaryReply(proposal, facts)
}

const GROUP_WITHHOLD = '群里不能引用私人对话。请在已绑定的私聊里继续，或提供一份可以放进群里的材料。'

function decideGroup(facts: RouteFacts): RouteDecision {
  const proposal = classifyUtterance(facts.text)
  if (proposal.action === 'invalid') return { kind: 'reject', reason: proposal.reason ?? 'Intent was not accepted' }
  if (facts.grant === 'absent') return { kind: 'reject', reason: 'Project grant is not current' }
  if (proposal.action === 'refresh') return { kind: 'reject', reason: 'Refresh is not a group request' }
  if (proposal.action === 'reset_conversation') return { kind: 'reject', reason: '/new is only supported in private DM conversations' }
  if (facts.quotedQuestion !== undefined && facts.quotedQuestion.state !== 'pending') {
    return { kind: 'reject', reason: 'Quoted question was already answered, cancelled, or expired' }
  }
  if (proposal.greeting) return { kind: 'conversation', route: 'conversation', prompt: proposal.prompt }
  if (proposal.action === 'answer') return answerCommand(proposal, facts)
  if (proposal.action === 'status') return { kind: 'conversation', route: 'status', prompt: proposal.prompt }
  if (proposal.action === 'recall' || sensitiveFollowUp(facts.text)) {
    return { kind: 'withhold', prompt: proposal.prompt, notice: GROUP_WITHHOLD }
  }
  const explicitlyNew = proposal.action === 'new' && proposal.explicit
  if (!explicitlyNew && (facts.pending.length > 0 || facts.quotedMessageId !== undefined)) return ordinaryReply(proposal, facts)
  if (proposal.action === 'continue') return continueDecision(proposal, facts)
  if (proposal.action === 'new') return { kind: 'task', operation: 'new', prompt: proposal.prompt, route: 'new', execution: 'team' }
  return { kind: 'conversation', route: 'conversation', prompt: proposal.prompt }
}

function newTask(proposal: Proposal, facts: RouteFacts): RouteDecision {
  const team = /文书组|roster:document/.test(facts.text)
  return { kind: 'task', operation: 'new', prompt: proposal.prompt, route: 'new', ...(team ? { execution: 'team' as const } : {}) }
}

function sensitiveFollowUp(text: string): boolean {
  return /截止日期|上次说的|之前说过|还记得|什么时候交/.test(text) && !/帮我看看|还缺什么|清单|申报/.test(text)
}

function classifyUtterance(text: string): Proposal {
  const trimmed = text.trim()
  if (trimmed.startsWith('intent:')) {
    const body = trimmed.slice('intent:'.length)
    const newline = body.indexOf('\n')
    const json = newline < 0 ? body : body.slice(0, newline)
    const rest = newline < 0 ? trimmed : body.slice(newline + 1)
    return proposalFromModel(json, rest === '' ? trimmed : rest)
  }
  if (trimmed === '/new') {
    return { action: 'reset_conversation', prompt: trimmed, greeting: false, explicit: true }
  }
  if (trimmed === 'im-op:refresh' || trimmed.startsWith('im-op:refresh\n')) {
    return { action: 'refresh', prompt: trimmed, greeting: false, explicit: true }
  }
  if (trimmed === 'im-op:new' || trimmed.startsWith('im-op:new ') || trimmed.startsWith('im-op:new\n')) {
    return { action: 'new', prompt: trimmed, greeting: false, explicit: true }
  }
  const continued = /^im-op:continue\s+(\S+)/.exec(trimmed)
  if (continued?.[1]) return { action: 'continue', prompt: trimmed, taskId: continued[1], greeting: false, explicit: true }
  if (trimmed === 'im-op:status' || trimmed === '状态' || /什么进度|做到哪|任务状态|现在怎样/.test(trimmed)) {
    return { action: 'status', prompt: trimmed, greeting: false, explicit: false }
  }
  const answered = /^(?:答复|im-op:answer)\s+(\S+)/.exec(trimmed)
  if (answered?.[1]) return { action: 'answer', prompt: trimmed, taskId: answered[1], greeting: false, explicit: true }
  const created = /^新建(?:\s+([\s\S]+))?$/.exec(trimmed)
  if (created) return { action: 'new', prompt: created[1]?.trim() || trimmed, greeting: false, explicit: true }
  const explicitContinue = /^继续\s+(\S+)/.exec(trimmed)
  if (explicitContinue?.[1]) return { action: 'continue', prompt: trimmed, taskId: explicitContinue[1], greeting: false, explicit: true }
  if (/^(你好|您好|嗨|在吗|hello|hi)[!！。.\s]*$/i.test(trimmed)) {
    return { action: 'conversation', prompt: trimmed, greeting: true, explicit: false }
  }
  if (/截止日期|上次说的|之前说过|还记得|什么时候交/.test(trimmed) && !/帮我看看|还缺什么|清单/.test(trimmed)) {
    return { action: 'recall', prompt: trimmed, greeting: false, explicit: false }
  }
  if (/接着做|继续做|接着上次|继续上次/.test(trimmed)) {
    return { action: 'continue', prompt: trimmed, greeting: false, explicit: false }
  }
  if (/帮我看看|还缺什么|做个清单|申报/.test(trimmed)) return { action: 'new', prompt: trimmed, greeting: false, explicit: false }
  return { action: 'conversation', prompt: trimmed, greeting: false, explicit: false }
}

function proposalFromModel(json: string, prompt: string): Proposal {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Intent JSON was not accepted'
    return { action: 'invalid', prompt, greeting: false, explicit: false, reason: message }
  }
  if (typeof parsed !== 'object' || parsed === null || !('action' in parsed)) {
    return { action: 'invalid', prompt, greeting: false, explicit: false, reason: 'Intent must name an action' }
  }
  const action = parsed.action
  const taskId = 'taskId' in parsed && typeof parsed.taskId === 'string' ? parsed.taskId : undefined
  if (action === 'new' || action === 'status' || action === 'conversation' || action === 'recall') {
    return { action, prompt, greeting: action === 'conversation', explicit: false, ...(taskId ? { taskId } : {}) }
  }
  if ((action === 'continue' || action === 'answer') && taskId) return { action, prompt, taskId, greeting: false, explicit: false }
  if (action === 'continue' && taskId === undefined) return { action: 'continue', prompt, greeting: false, explicit: false }
  return { action: 'invalid', prompt, greeting: false, explicit: false, reason: 'Intent action was not accepted' }
}

function continueDecision(proposal: Proposal, facts: RouteFacts): RouteDecision {
  if (proposal.taskId !== undefined) {
    if (!facts.visible.some(task => task.taskId === proposal.taskId)) {
      return { kind: 'reject', reason: 'Task is not visible in this conversation' }
    }
    return { kind: 'task', operation: 'continue', prompt: proposal.prompt, route: 'continue', taskId: proposal.taskId }
  }
  const choices = facts.visible.slice(0, CHOICE_LIMIT)
  if (choices.length === 0) {
    return { kind: 'conversation', route: 'conversation', prompt: proposal.prompt, notice: 'ask:没有可以继续的任务' }
  }
  const only = choices[0]
  if (choices.length === 1 && only) {
    return { kind: 'task', operation: 'continue', prompt: proposal.prompt, route: 'continue', taskId: only.taskId }
  }
  return { kind: 'clarify', choices }
}

function answerCommand(proposal: Proposal, facts: RouteFacts): RouteDecision {
  const taskId = proposal.taskId
  if (taskId === undefined || !facts.visible.some(task => task.taskId === taskId)) {
    return { kind: 'reject', reason: 'Task is not visible in this conversation' }
  }
  const questions = quotedQuestions(facts)
  if (facts.quotedMessageId !== undefined && questions.length === 0 && facts.pending.length > 0) {
    return { kind: 'reject', reason: 'Quoted reply does not match a pending question' }
  }
  const hits = questions.filter(question => question.purpose === 'missing-fact'
    ? question.taskId === taskId
    : question.choices.some(choice => choice.taskId === taskId))
  if (hits.length > 1) return { kind: 'reject', reason: 'Reply matches more than one pending question' }
  const question = hits[0]
  if (question) return { kind: 'answer', questionId: question.id, taskId, prompt: proposal.prompt }
  if (facts.pending.length > 0 && facts.quotedMessageId === undefined) {
    return { kind: 'reject', reason: 'Reply does not select one pending question' }
  }
  return { kind: 'task', operation: 'continue', prompt: proposal.prompt, route: 'continue', taskId }
}

function ordinaryReply(proposal: Proposal, facts: RouteFacts): RouteDecision {
  const questions = quotedQuestions(facts)
  const quotesSomething = facts.quotedMessageId !== undefined || facts.quotedDeliveryKey !== undefined
  if (quotesSomething && questions.length === 0) {
    if (facts.quotedQuestion !== undefined && facts.quotedQuestion.state !== 'pending') {
      return { kind: 'reject', reason: 'Quoted question was already answered, cancelled, or expired' }
    }
    if (facts.pending.length > 0) return { kind: 'reject', reason: 'Reply does not select one pending question' }
    return quotedContinuation(proposal, facts)
  }
  const hits = questions.flatMap(question => matchingChoices(proposal.prompt, question.choices).map(choice => ({
    questionId: question.id, taskId: choice.taskId,
  })))
  if (hits.length === 1 && hits[0]) {
    return { kind: 'answer', questionId: hits[0].questionId, taskId: hits[0].taskId, prompt: proposal.prompt }
  }
  if (hits.length > 1) return { kind: 'reject', reason: 'Reply matches more than one pending question' }
  const onlyQuestion = questions.length === 1 ? questions[0] : undefined
  if (onlyQuestion?.purpose === 'missing-fact' && onlyQuestion.taskId && proposal.prompt.trim() !== '') {
    if (!facts.visible.some(task => task.taskId === onlyQuestion.taskId)) {
      return { kind: 'reject', reason: 'Task is not visible in this conversation' }
    }
    return { kind: 'answer', questionId: onlyQuestion.id, taskId: onlyQuestion.taskId, prompt: proposal.prompt }
  }
  const onlyChoice = onlyQuestion?.purpose !== 'missing-fact' && onlyQuestion?.choices.length === 1
    ? onlyQuestion.choices[0]
    : undefined
  if (onlyQuestion && onlyChoice && proposal.prompt.trim() !== '') {
    return { kind: 'answer', questionId: onlyQuestion.id, taskId: onlyChoice.taskId, prompt: proposal.prompt }
  }
  if (facts.pending.length > 0) return { kind: 'reject', reason: 'Reply does not select one pending question' }
  return { kind: 'conversation', route: 'conversation', prompt: proposal.prompt }
}

function quotedContinuation(proposal: Proposal, facts: RouteFacts): RouteDecision {
  const taskId = facts.quotedTaskId
  if (taskId !== undefined && facts.visible.some(task => task.taskId === taskId)) {
    return { kind: 'task', operation: 'continue', prompt: proposal.prompt, route: 'continue', taskId }
  }
  return { kind: 'conversation', route: 'conversation', prompt: proposal.prompt }
}

function quotedQuestions(facts: RouteFacts): readonly PendingRouteQuestion[] {
  if (facts.quotedMessageId === undefined && facts.quotedDeliveryKey === undefined) return facts.pending
  return facts.pending.filter(question => (facts.quotedMessageId !== undefined && question.questionMessageId === facts.quotedMessageId)
    || (facts.quotedDeliveryKey !== undefined && question.questionDeliveryKey === facts.quotedDeliveryKey))
}

function matchingChoices(text: string, choices: readonly VisibleTaskChoice[]): readonly VisibleTaskChoice[] {
  const trimmed = text.trim()
  const command = /^(?:答复|im-op:answer)\s+(\S+)/.exec(trimmed)
  if (command?.[1]) return choices.filter(choice => choice.taskId === command[1])
  const numbered = /^第?([1-8])个?$/.exec(trimmed)
  if (numbered?.[1]) {
    const choice = choices[Number(numbered[1]) - 1]
    return choice ? [choice] : []
  }
  return choices.filter(choice => choice.taskId === trimmed || choice.title === trimmed)
}

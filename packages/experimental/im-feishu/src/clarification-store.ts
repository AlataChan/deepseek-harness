/**
 * Durable private questions. An answer is stored before the task is resumed, and a restart reads the same row.
 * @module @deepseek-ai/dsh-experimental-im-feishu/clarification-store
 */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { Domain, KvTable } from '@deepseek-ai/dsh-storage-domain'
import { TaskAdmissionError } from './person-identity.ts'

const choiceSchema = z.object({
  taskId: z.string().min(1),
  title: z.string().min(1).max(80),
  state: z.string().min(1),
}).strict()

const questionSchema = z.object({
  id: z.uuid(),
  questionDeliveryKey: z.string().min(1),
  personKey: z.string().min(1),
  chatId: z.string().min(1),
  senderId: z.string().min(1),
  provider: z.enum(['feishu', 'dingtalk']),
  appId: z.string().min(1),
  tenantId: z.string().min(1),
  choices: z.array(choiceSchema).max(8),
  /** Task picker or one missing fact on a running checklist. Omitted rows are pickers. */
  purpose: z.enum(['select-task', 'missing-fact']).default('select-task'),
  /** Checklist that owns a missing-fact question. Null for a task picker. */
  taskId: z.string().min(1).nullable().default(null),
  /** Execution session of that checklist. Null for a task picker. */
  sessionId: z.string().min(1).nullable().default(null),
  /** Tool call that asked the fact. Null for a task picker. */
  callId: z.string().min(1).nullable().default(null),
  /** Clean question shown to the person. Independent of model prose. */
  questionText: z.string().min(1).nullable().default(null),
  expiresAt: z.string().min(1),
  state: z.enum(['pending', 'accepted', 'cancelled']),
  answerDeliveryKey: z.string().nullable(),
  answerText: z.string().nullable(),
  selectedTaskId: z.string().nullable(),
  nextRequestId: z.string().nullable(),
  questionMessageId: z.string().nullable(),
  createdAt: z.string().min(1),
}).strict()

const exchangeSchema = z.object({
  deliveryKey: z.string().min(1),
  sessionId: z.string().min(1),
  personKey: z.string().min(1),
  chatId: z.string().min(1),
  assistantId: z.string().min(1),
  kind: z.enum(['conversation', 'status', 'recall', 'clarify']),
  /** Reply text the person sees. Null leaves the model text as the reply. */
  publicText: z.string().nullable().default(null),
}).strict()

/** One saved question. Version 1 is a separate domain, so older task rows stay readable. */
export type ClarificationRecord = z.infer<typeof questionSchema>
/** One private conversation turn that is not a checklist task. */
export type ConversationExchangeRecord = z.infer<typeof exchangeSchema>

/** Questions and private conversation turns. Independent of the tenant receipt domain. */
export const clarificationDomainSpec = defineDomain({
  name: 'im_dm_clarification',
  version: 1,
  tables: {
    questions: domainTable<string, ClarificationRecord>(questionSchema),
    exchanges: domainTable<string, ConversationExchangeRecord>(exchangeSchema),
  },
})

/** Identity stored with a question. It is the verified sender, not the display name. */
export interface ClarificationAudience {
  readonly questionDeliveryKey: string
  readonly personKey: string
  readonly chatId: string
  readonly senderId: string
  readonly provider: 'feishu' | 'dingtalk'
  readonly appId: string
  readonly tenantId: string
  readonly choices: z.infer<typeof choiceSchema>[]
  readonly expiresAt: string
}

/** One missing fact asked by a running checklist. */
export interface FactQuestionInput {
  readonly questionDeliveryKey: string
  readonly personKey: string
  readonly chatId: string
  readonly senderId: string
  readonly provider: 'feishu' | 'dingtalk'
  readonly appId: string
  readonly tenantId: string
  readonly taskId: string
  readonly sessionId: string
  readonly callId: string
  readonly questionText: string
  readonly expiresAt: string
}

/** The accepted answer and the request id that a retry must reuse. */
export interface AcceptedClarification {
  readonly nextRequestId: string
  readonly taskId: string
  readonly replayed: boolean
}

/**
 * Stores private questions and the conversation turns that are allowed to send without a task.
 */
export class ClarificationStore {
  private readonly questions: KvTable<string, ClarificationRecord>
  private readonly exchanges: KvTable<string, ConversationExchangeRecord>

  /**
   * @param domain - Open clarification domain under the tenant writer lease.
   */
  constructor(domain: Domain<typeof clarificationDomainSpec>) {
    this.questions = domain.table('questions')
    this.exchanges = domain.table('exchanges')
  }

  /**
   * Persist a question before the asking turn ends.
   * @param input - Answerer, private chat, expiry, and visible choices.
   * @returns The durable question.
   */
  async ask(input: ClarificationAudience): Promise<ClarificationRecord> {
    if (input.choices.length < 1 || input.choices.length > 8) {
      throw new TaskAdmissionError('ambiguous', 'A task question needs one to eight choices')
    }
    if (this.pending(input.personKey, input.chatId, new Date().toISOString()).some(record => record.purpose === 'missing-fact')) {
      throw new TaskAdmissionError('ambiguous', 'A missing fact is already waiting')
    }
    if (this.pending(input.personKey, input.chatId, new Date().toISOString()).length >= 8) {
      throw new TaskAdmissionError('ambiguous', 'Too many pending questions')
    }
    const record: ClarificationRecord = {
      ...input,
      id: randomUUID(),
      purpose: 'select-task',
      taskId: null,
      sessionId: null,
      callId: null,
      questionText: ['请选择要继续的任务', ...input.choices.map(choice => choice.title)].join('\n'),
      state: 'pending',
      answerDeliveryKey: null,
      answerText: null,
      selectedTaskId: null,
      nextRequestId: null,
      questionMessageId: null,
      createdAt: new Date().toISOString(),
    }
    await this.questions.put(record.id, record)
    return this.questions.get(record.id) ?? record
  }

  /**
   * Persist one missing fact for the checklist that asked it.
   * A pending fact on the same session, or a task picker, is rejected. Another session may ask its own fact.
   * @param input - Authorized person, checklist, and the host-validated question text.
   * @returns The durable question.
   */
  async askFact(input: FactQuestionInput): Promise<ClarificationRecord> {
    const text = input.questionText.trim()
    if (text === '' || text.length > 500) throw new TaskAdmissionError('ambiguous', 'Question text is not acceptable')
    const waiting = this.pending(input.personKey, input.chatId, new Date().toISOString())
    if (waiting.some(record => record.sessionId === input.sessionId || record.purpose === 'select-task')) {
      throw new TaskAdmissionError('ambiguous', 'A question is already waiting')
    }
    const record: ClarificationRecord = {
      id: randomUUID(),
      questionDeliveryKey: input.questionDeliveryKey,
      personKey: input.personKey,
      chatId: input.chatId,
      senderId: input.senderId,
      provider: input.provider,
      appId: input.appId,
      tenantId: input.tenantId,
      choices: [],
      purpose: 'missing-fact',
      taskId: input.taskId,
      sessionId: input.sessionId,
      callId: input.callId,
      questionText: text,
      expiresAt: input.expiresAt,
      state: 'pending',
      answerDeliveryKey: null,
      answerText: null,
      selectedTaskId: null,
      nextRequestId: null,
      questionMessageId: null,
      createdAt: new Date().toISOString(),
    }
    await this.questions.put(record.id, record)
    return this.questions.get(record.id) ?? record
  }

  /**
   * Questions this person can still answer in this private chat.
   * @param personKey - Verified person key.
   * @param chatId - Private chat.
   * @param now - ISO time used for expiry.
   * @returns Pending, unexpired questions.
   */
  pending(personKey: string, chatId: string, now: string): readonly ClarificationRecord[] {
    const instant = Date.parse(now)
    return [...this.questions.entries()].map(([, record]) => record).filter(record => record.state === 'pending'
      && record.personKey === personKey && record.chatId === chatId && Date.parse(record.expiresAt) > instant)
  }

  /**
   * Record the platform message id of the question reply.
   * @param deliveryKey - Delivery that asked the question.
   * @param messageId - Platform message id returned for that reply.
   * @returns Resolution after the id is stored, or immediately when this delivery asked nothing.
   */
  async noteReply(deliveryKey: string, messageId: string): Promise<void> {
    for (const [id, record] of this.questions.entries()) {
      if (record.questionDeliveryKey !== deliveryKey) continue
      if (record.questionMessageId !== null) return
      await this.questions.update(id, current => ({ ...current, questionMessageId: messageId }))
      return
    }
  }

  /**
   * Store the answer and its resume request id. A second delivery cannot accept the same question.
   * @param input - The selected question, the answer delivery, and the request id to reuse.
   * @returns The stored request id. A retry of the same delivery returns the original id.
   */
  async accept(input: {
    readonly questionId: string
    readonly deliveryKey: string
    readonly personKey: string
    readonly chatId: string
    readonly senderId: string
    readonly taskId: string
    readonly answerText: string
    readonly nextRequestId: string
    readonly now: string
  }): Promise<AcceptedClarification> {
    const current = this.questions.get(input.questionId)
    if (!current) throw new TaskAdmissionError('ambiguous', 'Question is not pending')
    if (current.state === 'accepted' && current.answerDeliveryKey === input.deliveryKey
      && current.nextRequestId !== null && current.selectedTaskId !== null) {
      return { nextRequestId: current.nextRequestId, taskId: current.selectedTaskId, replayed: true }
    }
    await this.questions.update(input.questionId, (record) => {
      if (record.state === 'accepted') throw new TaskAdmissionError('duplicate', 'This question already has an answer')
      if (record.state === 'cancelled') throw new TaskAdmissionError('stale', 'This question was cancelled')
      if (Date.parse(record.expiresAt) <= Date.parse(input.now)) throw new TaskAdmissionError('stale', 'This question has expired')
      if (record.personKey !== input.personKey) {
        throw new TaskAdmissionError('wrong-person', 'Answer is from a different person')
      }
      if (record.chatId !== input.chatId) throw new TaskAdmissionError('wrong-thread', 'Answer is from a different conversation')
      const selected = record.purpose === 'missing-fact'
        ? record.taskId === input.taskId
        : record.choices.some(choice => choice.taskId === input.taskId)
      if (!selected) throw new TaskAdmissionError('ambiguous', 'The reply does not select a visible task')
      return {
        ...record,
        state: 'accepted',
        answerDeliveryKey: input.deliveryKey,
        answerText: input.answerText,
        selectedTaskId: input.taskId,
        nextRequestId: input.nextRequestId,
      }
    })
    const stored = this.questions.get(input.questionId)
    if (stored?.nextRequestId === null || stored?.selectedTaskId === null || stored === undefined) {
      throw new TaskAdmissionError('ambiguous', 'Accepted answer was not stored')
    }
    return { nextRequestId: stored.nextRequestId, taskId: stored.selectedTaskId, replayed: false }
  }

  /**
   * Remember a private turn that has no checklist task, so its reply can be authorized later.
   * @param record - Delivery, session, person, and assistant.
   * @returns Resolution after the row is durable.
   */
  async noteExchange(record: Omit<ConversationExchangeRecord, 'publicText'> & {
    readonly publicText?: string | null
  }): Promise<void> {
    await this.exchanges.put(record.deliveryKey, { ...record, publicText: record.publicText ?? null })
  }

  /**
   * Read accepted facts attached to the permitted private sessions.
   * @param input - Verified person, private chat, and currently readable task sessions.
   * @returns Accepted questions and answers, newest questions first.
   */
  acceptedFacts(input: {
    readonly personKey: string
    readonly chatId: string
    readonly sessionIds: readonly string[]
  }): ReadonlyArray<{ readonly sessionId: string; readonly question: string; readonly answer: string }> {
    const allowedSessions = new Set(input.sessionIds)
    const facts: Array<{ sessionId: string; question: string; answer: string; createdAt: string }> = []
    for (const [, record] of this.questions.entries()) {
      if (record.purpose !== 'missing-fact' || record.state !== 'accepted') continue
      if (record.personKey !== input.personKey || record.chatId !== input.chatId) continue
      if (record.sessionId === null || !allowedSessions.has(record.sessionId)) continue
      if (record.taskId === null || record.selectedTaskId !== record.taskId) continue
      if (record.questionText === null || record.answerText === null) continue
      facts.push({ sessionId: record.sessionId, question: record.questionText, answer: record.answerText, createdAt: record.createdAt })
    }
    return facts.sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .map(({ sessionId, question, answer }) => ({ sessionId, question, answer }))
  }

  /**
   * Read the question asked by one delivery.
   * @param deliveryKey - Delivery whose turn asked.
   * @returns The question, or undefined when this delivery asked nothing.
   */
  questionForDelivery(deliveryKey: string): ClarificationRecord | undefined {
    for (const [, record] of this.questions.entries()) {
      if (record.questionDeliveryKey === deliveryKey) return record
    }
    return undefined
  }

  /**
   * Read the still-pending fact for this session, delivery, and tool call.
   * An accepted or expired row with the same call id does not match.
   * @param input - Owned session, asking delivery, tool call, and the current time.
   * @returns The pending fact, or undefined when this turn has none.
   */
  pendingFactForTurn(input: {
    readonly callId: string
    readonly sessionId: string
    readonly deliveryKey: string
    readonly now: string
  }): ClarificationRecord | undefined {
    const instant = Date.parse(input.now)
    for (const [, record] of this.questions.entries()) {
      if (record.purpose !== 'missing-fact' || record.state !== 'pending') continue
      if (record.callId !== input.callId || record.sessionId !== input.sessionId) continue
      if (record.questionDeliveryKey !== input.deliveryKey || record.taskId === null) continue
      if (Date.parse(record.expiresAt) <= instant) continue
      return record
    }
    return undefined
  }

  /**
   * Cancel open conversational questions (task pickers) for this person in this private chat
   * without touching pending missing-fact questions owned by active detached tasks.
   * @param personKey - Verified person key.
   * @param chatId - Private chat.
   * @param now - ISO time used for expiry filtering.
   * @returns Number of open conversational questions cancelled.
   */
  async cancelConversationalPending(personKey: string, chatId: string, now: string): Promise<number> {
    const instant = Date.parse(now)
    let cancelled = 0
    for (const [id, record] of this.questions.entries()) {
      if (record.state !== 'pending' || record.purpose !== 'select-task') continue
      if (record.personKey !== personKey || record.chatId !== chatId) continue
      if (Date.parse(record.expiresAt) <= instant) continue
      await this.questions.update(id, current => (current.state === 'pending' ? { ...current, state: 'cancelled' } : current))
      cancelled += 1
    }
    return cancelled
  }

  /**
   * Classify a quote of a question, including one that is no longer pending.
   * A quote of an ordinary result does not match a question row.
   * @param input - Person, chat, and the quoted message or delivery.
   * @returns Pending, accepted, cancelled, or expired, or undefined when the quote is not a question.
   */
  quotedQuestion(input: {
    readonly personKey: string
    readonly chatId: string
    readonly messageId?: string
    readonly deliveryKey?: string
    readonly now: string
  }): { readonly state: 'pending' | 'accepted' | 'cancelled' | 'expired' } | undefined {
    if (input.messageId === undefined && input.deliveryKey === undefined) return undefined
    for (const [, record] of this.questions.entries()) {
      if (record.personKey !== input.personKey || record.chatId !== input.chatId) continue
      const matches = (input.messageId !== undefined && record.questionMessageId === input.messageId)
        || (input.deliveryKey !== undefined && record.questionDeliveryKey === input.deliveryKey)
      if (!matches) continue
      if (record.state === 'accepted') return { state: 'accepted' }
      if (record.state === 'cancelled') return { state: 'cancelled' }
      if (Date.parse(record.expiresAt) <= Date.parse(input.now)) return { state: 'expired' }
      return { state: 'pending' }
    }
    return undefined
  }

  /**
   * Read the conversation turn stored for a delivery.
   * @param deliveryKey - Delivery that opened the conversation.
   * @returns The row, or undefined when this delivery is a task or has not been stored.
   */
  exchangeFor(deliveryKey: string): ConversationExchangeRecord | undefined {
    return this.exchanges.get(deliveryKey)
  }

  /**
   * Read the answer already stored for this delivery.
   * A restart after that write and before the session opens uses the same request id.
   * @param deliveryKey - Answer delivery.
   * @returns The stored question, task, and request id, or undefined when this delivery has not accepted one.
   */
  acceptedByDelivery(deliveryKey: string): {
    readonly questionId: string
    readonly taskId: string
    readonly nextRequestId: string
  } | undefined {
    for (const [, record] of this.questions.entries()) {
      if (record.state !== 'accepted' || record.answerDeliveryKey !== deliveryKey) continue
      if (record.selectedTaskId === null || record.nextRequestId === null) continue
      return { questionId: record.id, taskId: record.selectedTaskId, nextRequestId: record.nextRequestId }
    }
    return undefined
  }

  /**
   * Latest session used for this person's private conversation with one assistant.
   * @param personKey - Verified person.
   * @param chatId - Private chat.
   * @param assistantId - Bound assistant.
   * @returns The most recently stored conversation session, if one was stored.
   */
  conversationSession(personKey: string, chatId: string, assistantId: string): string | undefined {
    let latest: string | undefined
    for (const [, record] of this.exchanges.entries()) {
      if (record.personKey === personKey && record.chatId === chatId && record.assistantId === assistantId) {
        latest = record.sessionId
      }
    }
    return latest
  }
}

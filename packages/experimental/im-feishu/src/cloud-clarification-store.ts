/**
 * Durable published-route follow-up clarification store.
 *
 * Keeps saved follow-up questions in dedicated persisted state (`im_cloud_clarifications`, schema v1),
 * completely separate from project publication approvals (`im_cloud_project_publications`) and
 * message delivery outbox state (`im_cloud_artifacts` / ingress outbox).
 *
 * Guarantees that only the exact authorized asker can answer a saved question, survives full runtime
 * restarts, and deterministically resumes the exact same cloud task and execution session.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/cloud-clarification-store
 */

import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { defineDomain, domainTable, type Domain, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import { TaskAdmissionError } from './person-identity.ts'
import { cloudConversationChannelSchema, type CloudConversationChannel } from './cloud-conversation-store.ts'

/** SQLite storage domain name for Phase C durable published-route clarifications. */
export const CLOUD_CLARIFICATIONS_DOMAIN_NAME = 'im_cloud_clarifications'

/** Monotonic schema version for `im_cloud_clarifications`. */
export const CLOUD_CLARIFICATIONS_SCHEMA_VERSION = 1

/** Default lifetime of a saved follow-up clarification (24 hours). */
export const DEFAULT_CLOUD_CLARIFICATION_TTL_MS = 24 * 60 * 60 * 1000

/** Optional structured choice displayed with a follow-up question. */
export const cloudClarificationOptionSchema = z.object({
  label: z.string().trim().min(1).max(160),
  description: z.string().trim().max(512).optional(),
}).strict()

/** One optional structured clarification choice. */
export type CloudClarificationOption = z.infer<typeof cloudClarificationOptionSchema>

/** Lifecycle states of a persisted published-route follow-up question. */
export const cloudClarificationStateSchema = z.enum(['pending', 'answered', 'cancelled', 'expired'])

/** One clarification lifecycle state. */
export type CloudClarificationState = z.infer<typeof cloudClarificationStateSchema>

/** Durable record for one follow-up clarification asked during a published cloud task. */
export const cloudClarificationRecordSchema = z.object({
  clarificationId: z.uuid(),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  taskId: z.string().min(1),
  deliveryKey: z.string().min(1),
  sessionId: z.string().min(1),
  employeeId: z.string().min(1),
  revisionId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  channel: cloudConversationChannelSchema,
  appId: z.string().min(1),
  enterpriseId: z.string().min(1),
  chatId: z.string().min(1),
  chatType: z.enum(['p2p', 'group']),
  askerPersonKey: z.string().min(1),
  askerMemberId: z.string().min(1).nullable(),
  callId: z.string().min(1).nullable(),
  questionText: z.string().min(1).max(2000),
  options: z.array(cloudClarificationOptionSchema).max(12).default([]),
  state: cloudClarificationStateSchema,
  questionMessageId: z.string().min(1).nullable(),
  answerText: z.string().max(4000).nullable(),
  answerDeliveryKey: z.string().min(1).nullable(),
  answeredByMemberId: z.string().min(1).nullable(),
  answeredAt: z.iso.datetime().nullable(),
  resumedDeliveryKey: z.string().min(1).nullable(),
  resumedRequestId: z.string().min(1).nullable(),
  expiresAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
}).strict()

/** Persisted published-route clarification record. */
export type CloudClarificationRecord = z.infer<typeof cloudClarificationRecordSchema>

/** Versioned storage domain specification for `im_cloud_clarifications`. */
export const cloudClarificationsDomainSpec = defineDomain({
  name: CLOUD_CLARIFICATIONS_DOMAIN_NAME,
  version: CLOUD_CLARIFICATIONS_SCHEMA_VERSION,
  tables: {
    clarifications: domainTable<string, CloudClarificationRecord>(cloudClarificationRecordSchema),
  },
})

/** Redacted public view returned to Desktop and authenticated CLI automation. */
export const publicCloudClarificationViewSchema = cloudClarificationRecordSchema

/** Public view of one saved clarification. */
export type PublicCloudClarificationView = CloudClarificationRecord

/** Result returned when an authorized asker answers a saved clarification. */
export interface AcceptedCloudClarification {
  readonly record: CloudClarificationRecord
  readonly replayed: boolean
}

/**
 * Sole-writer durable store for published-route follow-up questions.
 * Answers persist before task resumption so restarts recover the exact same task and answer.
 */
export class CloudClarificationStore {
  private readonly clarifications: KvTable<string, CloudClarificationRecord>
  private readonly now: () => Date

  /**
   * @param domain - Open `im_cloud_clarifications` storage domain under the tenant writer lease.
   * @param options - Optional injectable clock for deterministic testing.
   */
  constructor(
    domain: Domain<typeof cloudClarificationsDomainSpec>,
    options: { readonly now?: (() => Date) | undefined } = {},
  ) {
    this.clarifications = domain.table('clarifications')
    this.now = options.now ?? (() => new Date())
  }

  /**
   * Durably save a pending follow-up question for an active published task before the turn ends.
   *
   * @param input - Task, session, asker identity, channel conversation, and bounded question text.
   * @returns Persisted pending clarification record.
   */
  async createPending(input: {
    readonly tenantId: string
    readonly projectCode: string
    readonly taskId: string
    readonly deliveryKey: string
    readonly sessionId: string
    readonly employeeId: string
    readonly revisionId: string
    readonly generation: number
    readonly channel: CloudConversationChannel
    readonly appId: string
    readonly enterpriseId: string
    readonly chatId: string
    readonly chatType: 'p2p' | 'group'
    readonly askerPersonKey: string
    readonly askerMemberId: string | null
    readonly callId?: string | null | undefined
    readonly questionText: string
    readonly options?: readonly CloudClarificationOption[] | undefined
    readonly ttlMs?: number | undefined
  }): Promise<CloudClarificationRecord> {
    const trimmed = input.questionText.trim()
    if (trimmed === '' || trimmed.length > 2000) {
      throw new TaskAdmissionError('ambiguous', 'Follow-up question text must be 1 to 2000 characters')
    }
    const nowMs = this.now().getTime()
    const nowIso = new Date(nowMs).toISOString()
    for (const [, existing] of this.clarifications.entries()) {
      if (existing.state !== 'pending') continue
      if (Date.parse(existing.expiresAt) <= nowMs) continue
      if (existing.taskId === input.taskId && existing.sessionId === input.sessionId) {
        if (input.callId && existing.callId === input.callId && existing.deliveryKey === input.deliveryKey) {
          return existing
        }
        throw new TaskAdmissionError('ambiguous', 'This task already has a pending follow-up question')
      }
    }
    const ttlMs = input.ttlMs ?? DEFAULT_CLOUD_CLARIFICATION_TTL_MS
    const record: CloudClarificationRecord = {
      clarificationId: randomUUID(),
      tenantId: input.tenantId,
      projectCode: input.projectCode,
      taskId: input.taskId,
      deliveryKey: input.deliveryKey,
      sessionId: input.sessionId,
      employeeId: input.employeeId,
      revisionId: input.revisionId,
      generation: input.generation,
      channel: input.channel,
      appId: input.appId,
      enterpriseId: input.enterpriseId,
      chatId: input.chatId,
      chatType: input.chatType,
      askerPersonKey: input.askerPersonKey,
      askerMemberId: input.askerMemberId,
      callId: input.callId ?? null,
      questionText: trimmed,
      options: (input.options ?? []).slice(0, 12).map(opt => ({
        label: opt.label.trim().slice(0, 160),
        ...(opt.description !== undefined ? { description: opt.description.trim().slice(0, 512) } : {}),
      })),
      state: 'pending',
      questionMessageId: null,
      answerText: null,
      answerDeliveryKey: null,
      answeredByMemberId: null,
      answeredAt: null,
      resumedDeliveryKey: null,
      resumedRequestId: null,
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    await this.clarifications.put(record.clarificationId, record)
    return record
  }

  /**
   * Correlate the outbound platform message ID of a delivered follow-up question reply.
   *
   * @param deliveryKey - Delivery key that asked the question.
   * @param messageId - Platform message ID returned on send confirmation.
   */
  async noteQuestionMessageId(deliveryKey: string, messageId: string): Promise<void> {
    const nowIso = this.now().toISOString()
    for (const [id, record] of this.clarifications.entries()) {
      if (record.deliveryKey !== deliveryKey || record.questionMessageId !== null) continue
      await this.clarifications.update(id, current => ({
        ...current,
        questionMessageId: messageId,
        updatedAt: nowIso,
      }))
      return
    }
  }

  /**
   * Read one clarification record by ID, lazily normalizing expired pending records in the returned view.
   *
   * @param clarificationId - Clarification UUID.
   * @returns Stored clarification record, or undefined when not found.
   */
  getClarification(clarificationId: string): CloudClarificationRecord | undefined {
    const record = this.clarifications.get(clarificationId)
    if (!record) return undefined
    if (record.state === 'pending' && Date.parse(record.expiresAt) <= this.now().getTime()) {
      return { ...record, state: 'expired' }
    }
    return record
  }

  /**
   * Find the pending clarification created by a specific asking delivery and optional tool call.
   *
   * @param input - Asking delivery key, session ID, and optional tool call ID.
   * @returns Matching active pending clarification, or undefined.
   */
  findPendingForTurn(input: {
    readonly deliveryKey: string
    readonly sessionId: string
    readonly callId?: string | undefined
  }): CloudClarificationRecord | undefined {
    const nowMs = this.now().getTime()
    for (const [, record] of this.clarifications.entries()) {
      if (record.state !== 'pending' || Date.parse(record.expiresAt) <= nowMs) continue
      if (record.deliveryKey !== input.deliveryKey || record.sessionId !== input.sessionId) continue
      if (input.callId !== undefined && record.callId !== input.callId) continue
      return record
    }
    return undefined
  }

  /**
   * Find the latest clarification belonging to a given cloud task.
   *
   * @param taskId - Cloud task ID.
   * @returns Latest clarification record for the task, or undefined.
   */
  latestForTask(taskId: string): CloudClarificationRecord | undefined {
    const nowMs = this.now().getTime()
    const matches = [...this.clarifications.entries()]
      .map(([, record]) => record)
      .filter(record => record.taskId === taskId)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    const latest = matches[0]
    if (!latest) return undefined
    if (latest.state === 'pending' && Date.parse(latest.expiresAt) <= nowMs) {
      return { ...latest, state: 'expired' }
    }
    return latest
  }

  /**
   * Find an active pending clarification matching an inbound conversation message
   * (preferring an explicit quoted message ID or delivery key when provided).
   *
   * @param input - Inbound channel, app, enterprise, chat, and optional quoted reference.
   * @returns Matching pending clarification record, or undefined if none is pending in this conversation.
   */
  findPendingForConversation(input: {
    readonly channel: CloudConversationChannel
    readonly appId: string
    readonly enterpriseId: string
    readonly chatId: string
    readonly chatType: 'p2p' | 'group'
    readonly quotedMessageId?: string | undefined
    readonly quotedDeliveryKey?: string | undefined
  }): CloudClarificationRecord | undefined {
    const nowMs = this.now().getTime()
    const candidates = [...this.clarifications.entries()]
      .map(([, record]) => record)
      .filter(record =>
        record.state === 'pending'
        && Date.parse(record.expiresAt) > nowMs
        && record.channel === input.channel
        && record.appId === input.appId
        && record.enterpriseId === input.enterpriseId
        && record.chatId === input.chatId
        && record.chatType === input.chatType,
      )
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))

    if (input.quotedMessageId !== undefined || input.quotedDeliveryKey !== undefined) {
      const exact = candidates.find(record =>
        (input.quotedMessageId !== undefined && record.questionMessageId === input.quotedMessageId)
        || (input.quotedDeliveryKey !== undefined && record.deliveryKey === input.quotedDeliveryKey),
      )
      if (exact) return exact
    }
    if (input.chatType === 'p2p') {
      return candidates[0]
    }
    return undefined
  }

  /**
   * Look up a clarification that was already accepted by a specific answer delivery key
   * (for idempotent replay after a restart between answer persistence and resumed execution).
   *
   * @param answerDeliveryKey - Inbound answer delivery key.
   * @returns Accepted clarification record, or undefined.
   */
  findAnsweredByDelivery(answerDeliveryKey: string): CloudClarificationRecord | undefined {
    for (const [, record] of this.clarifications.entries()) {
      if (record.state === 'answered' && record.answerDeliveryKey === answerDeliveryKey) {
        return record
      }
    }
    return undefined
  }

  /**
   * Validate and durably accept an answer from the exact authorized asker.
   * Rejects different people, wrong channel/conversation, expired/already-answered questions,
   * and callers whose live grants have been revoked.
   *
   * @param input - Clarification ID, answer text, caller identity, optional IM conversation check, and live grant check.
   * @returns Durable accepted clarification record and idempotent-replay flag.
   */
  async acceptAnswer(input: {
    readonly clarificationId: string
    readonly answerText: string
    readonly answerDeliveryKey: string
    readonly resumedRequestId: string
    readonly personKey?: string | undefined
    readonly memberId?: string | undefined
    readonly conversation?: {
      readonly channel: CloudConversationChannel
      readonly appId: string
      readonly enterpriseId: string
      readonly chatId: string
    } | undefined
    readonly verifyLiveGrant: (
      record: CloudClarificationRecord,
    ) => { readonly allowed: true } | { readonly allowed: false; readonly reason: string }
  }): Promise<AcceptedCloudClarification> {
    const trimmed = input.answerText.trim()
    if (trimmed === '' || trimmed.length > 4000) {
      throw new TaskAdmissionError('ambiguous', 'Clarification answer must be 1 to 4000 characters')
    }
    const assertAuthorizedAsker = (record: CloudClarificationRecord): void => {
      if (input.conversation !== undefined) {
        if (
          record.channel !== input.conversation.channel
          || record.appId !== input.conversation.appId
          || record.enterpriseId !== input.conversation.enterpriseId
          || record.chatId !== input.conversation.chatId
        ) {
          throw new TaskAdmissionError('wrong-thread', 'Answer arrived from a different channel or conversation')
        }
      }
      const personMatches = input.personKey !== undefined && record.askerPersonKey === input.personKey
      const memberMatches = input.memberId !== undefined && record.askerMemberId !== null && record.askerMemberId === input.memberId
      if (!personMatches && !memberMatches) {
        throw new TaskAdmissionError('wrong-person', 'Only the authorized original asker can answer this follow-up question')
      }
      const liveCheck = input.verifyLiveGrant(record)
      if (!liveCheck.allowed) {
        throw new TaskAdmissionError('revoked', liveCheck.reason)
      }
    }
    const existing = this.clarifications.get(input.clarificationId)
    if (!existing) {
      throw new TaskAdmissionError('stale', 'Clarification question was not found')
    }
    if (existing.state === 'answered') {
      assertAuthorizedAsker(existing)
      if (existing.answerDeliveryKey === input.answerDeliveryKey && existing.answerText === trimmed) {
        return { record: existing, replayed: true }
      }
      throw new TaskAdmissionError('duplicate', 'This follow-up question has already been answered')
    }
    const nowMs = this.now().getTime()
    const nowIso = new Date(nowMs).toISOString()
    let updatedRecord: CloudClarificationRecord | undefined
    let replayed = false
    await this.clarifications.update(input.clarificationId, (record) => {
      if (record.state === 'answered') {
        assertAuthorizedAsker(record)
        if (record.answerDeliveryKey === input.answerDeliveryKey && record.answerText === trimmed) {
          updatedRecord = record
          replayed = true
          return record
        }
        throw new TaskAdmissionError('duplicate', 'This follow-up question has already been answered')
      }
      if (record.state === 'cancelled') {
        throw new TaskAdmissionError('stale', 'This follow-up question was cancelled')
      }
      if (record.state === 'expired' || Date.parse(record.expiresAt) <= nowMs) {
        throw new TaskAdmissionError('stale', 'This follow-up question has expired')
      }
      assertAuthorizedAsker(record)
      updatedRecord = {
        ...record,
        state: 'answered',
        answerText: trimmed,
        answerDeliveryKey: input.answerDeliveryKey,
        answeredByMemberId: input.memberId ?? record.askerMemberId,
        answeredAt: nowIso,
        resumedDeliveryKey: input.answerDeliveryKey,
        resumedRequestId: input.resumedRequestId,
        updatedAt: nowIso,
      }
      return updatedRecord
    })
    if (!updatedRecord) {
      throw new TaskAdmissionError('stale', 'Failed to persist clarification answer')
    }
    return { record: updatedRecord, replayed }
  }

  /**
   * List saved clarifications filtered by project, task, state, or owner.
   *
   * @param filter - Optional filtering criteria.
   * @returns Clarifications ordered newest first.
   */
  listClarifications(filter: {
    readonly projectCode?: string | undefined
    readonly taskId?: string | undefined
    readonly state?: CloudClarificationState | undefined
    readonly allowedProjects?: readonly string[] | undefined
    readonly askerMemberId?: string | undefined
    readonly askerPersonKeys?: readonly string[] | undefined
  } = {}): readonly CloudClarificationRecord[] {
    const nowMs = this.now().getTime()
    const allowedProjects = filter.allowedProjects ? new Set(filter.allowedProjects) : undefined
    const personKeySet = filter.askerPersonKeys ? new Set(filter.askerPersonKeys) : undefined
    return [...this.clarifications.entries()]
      .map(([, raw]) => (raw.state === 'pending' && Date.parse(raw.expiresAt) <= nowMs ? { ...raw, state: 'expired' as const } : raw))
      .filter((record) => {
        if (filter.projectCode !== undefined && record.projectCode !== filter.projectCode) return false
        if (filter.taskId !== undefined && record.taskId !== filter.taskId) return false
        if (filter.state !== undefined && record.state !== filter.state) return false
        if (allowedProjects !== undefined && !allowedProjects.has(record.projectCode)) return false
        if (filter.askerMemberId !== undefined || personKeySet !== undefined) {
          const matchesMember = filter.askerMemberId !== undefined && record.askerMemberId === filter.askerMemberId
          const matchesPerson = personKeySet !== undefined && personKeySet.has(record.askerPersonKey)
          if (!matchesMember && !matchesPerson) return false
        }
        return true
      })
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  }
}

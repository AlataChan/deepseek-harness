/**
 * Durable channel-, person-, and employee-scoped conversation continuation and personal recall store
 * for published cloud employees across Feishu and DingTalk.
 *
 * Enforces strict scope isolation (`channel + appId + enterpriseId + personKey/chatId + employeeId`),
 * explicit topic resets, group-thread continuation by message reference (never leaking private material),
 * and mandatory cross-revision source-material re-authorization before any prior turn enters model context.
 *
 * Stored in its own dedicated SQLite domain (`im_cloud_conversations`, schema v1).
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/cloud-conversation-store
 */

import { z } from 'zod'
import { defineDomain, domainTable, type Domain, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import { boundedExcerpt, recallQuery, RECALL_EXCERPT_LIMIT } from './private-recall.ts'
import type { PublishedConversationTurn } from './published-conversation.ts'

const SHA256_HEX_RE = /^[0-9a-f]{64}$/

/** SQLite storage domain name for Phase C scoped conversation continuation and personal recall. */
export const CLOUD_CONVERSATIONS_DOMAIN_NAME = 'im_cloud_conversations'

/** Monotonic schema version for `im_cloud_conversations`. */
export const CLOUD_CONVERSATIONS_SCHEMA_VERSION = 1

/** Maximum turns returned for one continuation context window. */
export const MAX_CONTINUATION_TURNS = 12

/** Maximum UTF-8 bytes of continuation turns injected into one prompt. */
export const MAX_CONTINUATION_BYTES = 16_384

/** Maximum personal recall hits returned for one query. */
export const MAX_PERSONAL_RECALL_HITS = 5

/** Supported IM channels for scoped cloud conversations. */
export const cloudConversationChannelSchema = z.enum(['feishu', 'dingtalk'])

/** Supported IM channel identifier. */
export type CloudConversationChannel = z.infer<typeof cloudConversationChannelSchema>

/** Scoped topic watermark isolating fresh topics without deleting recallable authorized history. */
export const cloudConversationTopicStateSchema = z.object({
  scopeKey: z.string().min(1),
  channel: cloudConversationChannelSchema,
  appId: z.string().min(1),
  enterpriseId: z.string().min(1),
  chatId: z.string().min(1),
  chatType: z.enum(['p2p', 'group']),
  personKey: z.string().min(1).nullable(),
  employeeId: z.string().min(1),
  topicEpoch: z.number().int().nonnegative(),
  resetAt: z.iso.datetime().nullable(),
  updatedAt: z.iso.datetime(),
}).strict()

/** Durable topic reset state for one scoped conversation. */
export type CloudConversationTopicState = z.infer<typeof cloudConversationTopicStateSchema>

/** Durable settled turn belonging strictly to one channel, person/group, and published employee. */
export const cloudConversationTurnRecordSchema = z.object({
  deliveryKey: z.string().min(1),
  scopeKey: z.string().min(1),
  taskId: z.string().min(1),
  sessionId: z.string().min(1),
  channel: cloudConversationChannelSchema,
  appId: z.string().min(1),
  enterpriseId: z.string().min(1),
  chatId: z.string().min(1),
  chatType: z.enum(['p2p', 'group']),
  personKey: z.string().min(1),
  employeeId: z.string().min(1),
  projectCode: z.string().min(1),
  revisionId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  snapshotVersion: z.string().min(1),
  topicEpoch: z.number().int().nonnegative(),
  question: z.string(),
  reply: z.string(),
  sourceRefs: z.array(z.string().min(1)).default([]),
  sourceFileDigests: z.record(z.string().min(1), z.string().regex(SHA256_HEX_RE)).default({}),
  replyMessageId: z.string().min(1).nullable(),
  parentDeliveryKey: z.string().min(1).nullable(),
  hasPrivateMaterial: z.boolean().default(false),
  groupAudienceDigest: z.string().min(1).nullable().default(null),
  settledAt: z.iso.datetime(),
}).strict()

/** Durable settled published conversation turn. */
export type CloudConversationTurnRecord = z.infer<typeof cloudConversationTurnRecordSchema>

/** Versioned storage domain specification for `im_cloud_conversations`. */
export const cloudConversationsDomainSpec = defineDomain({
  name: CLOUD_CONVERSATIONS_DOMAIN_NAME,
  version: CLOUD_CONVERSATIONS_SCHEMA_VERSION,
  tables: {
    topic_states: domainTable<string, CloudConversationTopicState>(cloudConversationTopicStateSchema),
    turns: domainTable<string, CloudConversationTurnRecord>(cloudConversationTurnRecordSchema),
  },
})

/** Scoped identity tuple keying conversation continuation and personal recall. */
export interface CloudConversationScope {
  readonly channel: CloudConversationChannel
  readonly appId: string
  readonly enterpriseId: string
  readonly chatId: string
  readonly chatType: 'p2p' | 'group'
  readonly personKey: string
  readonly employeeId: string
}

/** Re-authorization verdict evaluated for each candidate prior turn before context injection or recall. */
export type TurnReauthorizationResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: 'revoked' | 'material_unavailable' | 'audience_changed' }

/** Bounded recall hit attributed to an exact prior authorized delivery and revision. */
export interface CloudPersonalRecallHit {
  readonly deliveryKey: string
  readonly taskId: string
  readonly revisionId: string
  readonly settledAt: string
  readonly excerpt: string
  readonly sourceRefs: readonly string[]
}

/** Result of a scoped personal recall search. */
export interface CloudPersonalRecallResult {
  readonly denied: boolean
  readonly reason: 'ok' | 'GROUP_RECALL_FORBIDDEN' | 'PARTICIPANT_REVOKED' | 'EMPTY_QUERY'
  readonly query: string
  readonly hits: readonly CloudPersonalRecallHit[]
  readonly excludedCrossRevisionCount: number
  readonly excludedRevokedCount: number
}

/** Result of selecting authorized continuation turns for one inbound delivery. */
export interface CloudContinuationSelection {
  readonly topicEpoch: number
  readonly turns: readonly PublishedConversationTurn[]
  readonly parentDeliveryKey: string | null
  readonly crossRevisionTurnCount: number
  readonly excludedCrossRevisionCount: number
  readonly excludedRevokedCount: number
}

/**
 * Compute the canonical scope key partitioning private DM and group conversations
 * by channel, app, enterprise/tenant, person (for private DM) or group chat, and employee.
 *
 * @param scope - Channel, enterprise, chat, person, and employee identity.
 * @returns Deterministic scope key string.
 */
export function encodeCloudConversationScopeKey(scope: CloudConversationScope): string {
  return scope.chatType === 'p2p'
    ? JSON.stringify(['p2p', scope.channel, scope.appId, scope.enterpriseId, scope.chatId, scope.personKey, scope.employeeId])
    : JSON.stringify(['group', scope.channel, scope.appId, scope.enterpriseId, scope.chatId, scope.employeeId])
}

/**
 * Sole-writer store for channel-, person-, and employee-scoped published conversation continuation
 * and personal history recall with cross-revision source-material re-authorization.
 */
export class CloudConversationStore {
  private readonly topicStates: KvTable<string, CloudConversationTopicState>
  private readonly turns: KvTable<string, CloudConversationTurnRecord>
  private readonly now: () => Date

  /**
   * @param domain - Open `im_cloud_conversations` storage domain under the tenant writer lease.
   * @param options - Optional injectable clock for deterministic testing.
   */
  constructor(
    domain: Domain<typeof cloudConversationsDomainSpec>,
    options: { readonly now?: (() => Date) | undefined } = {},
  ) {
    this.topicStates = domain.table('topic_states')
    this.turns = domain.table('turns')
    this.now = options.now ?? (() => new Date())
  }

  /**
   * Read the current active topic epoch for one scoped conversation (0 when never reset).
   *
   * @param scope - Channel, app, enterprise, chat, person, and employee scope.
   * @returns Non-negative integer topic epoch.
   */
  currentTopicEpoch(scope: CloudConversationScope): number {
    const key = encodeCloudConversationScopeKey(scope)
    return this.topicStates.get(key)?.topicEpoch ?? 0
  }

  /**
   * Increment the topic epoch for one scoped conversation so subsequent turns start with fresh context.
   * Does not mutate other users, employees, channels, or group scopes.
   *
   * @param scope - Exact conversation scope to reset.
   * @returns Updated durable topic state.
   */
  async resetTopic(scope: CloudConversationScope): Promise<CloudConversationTopicState> {
    const scopeKey = encodeCloudConversationScopeKey(scope)
    const nowIso = this.now().toISOString()
    const existing = this.topicStates.get(scopeKey)
    const next: CloudConversationTopicState = {
      scopeKey,
      channel: scope.channel,
      appId: scope.appId,
      enterpriseId: scope.enterpriseId,
      chatId: scope.chatId,
      chatType: scope.chatType,
      personKey: scope.chatType === 'p2p' ? scope.personKey : null,
      employeeId: scope.employeeId,
      topicEpoch: (existing?.topicEpoch ?? 0) + 1,
      resetAt: nowIso,
      updatedAt: nowIso,
    }
    await this.topicStates.put(scopeKey, next)
    return next
  }

  /**
   * Durably record a settled published exchange once its reply delivery is confirmed or accepted.
   *
   * @param input - Settled turn metadata, source citations, and channel reply correlation.
   * @returns Persisted turn record.
   */
  async recordSettledTurn(input: {
    readonly deliveryKey: string
    readonly taskId: string
    readonly sessionId: string
    readonly scope: CloudConversationScope
    readonly projectCode: string
    readonly revisionId: string
    readonly generation: number
    readonly snapshotVersion: string
    readonly topicEpoch: number
    readonly question: string
    readonly reply: string
    readonly sourceRefs?: readonly string[] | undefined
    readonly sourceFileDigests?: Readonly<Record<string, string>> | undefined
    readonly replyMessageId?: string | null | undefined
    readonly parentDeliveryKey?: string | null | undefined
    readonly hasPrivateMaterial?: boolean | undefined
    readonly groupAudienceDigest?: string | null | undefined
  }): Promise<CloudConversationTurnRecord> {
    const existing = this.turns.get(input.deliveryKey)
    if (existing !== undefined) {
      if (existing.replyMessageId === null && input.replyMessageId !== undefined && input.replyMessageId !== null) {
        const updated: CloudConversationTurnRecord = {
          ...existing,
          replyMessageId: input.replyMessageId,
        }
        await this.turns.put(updated.deliveryKey, updated)
        return updated
      }
      return existing
    }
    const scopeKey = encodeCloudConversationScopeKey(input.scope)
    const record: CloudConversationTurnRecord = {
      deliveryKey: input.deliveryKey,
      scopeKey,
      taskId: input.taskId,
      sessionId: input.sessionId,
      channel: input.scope.channel,
      appId: input.scope.appId,
      enterpriseId: input.scope.enterpriseId,
      chatId: input.scope.chatId,
      chatType: input.scope.chatType,
      personKey: input.scope.personKey,
      employeeId: input.scope.employeeId,
      projectCode: input.projectCode,
      revisionId: input.revisionId,
      generation: input.generation,
      snapshotVersion: input.snapshotVersion,
      topicEpoch: input.topicEpoch,
      question: input.question,
      reply: input.reply,
      sourceRefs: [...new Set(input.sourceRefs ?? [])],
      sourceFileDigests: { ...(input.sourceFileDigests ?? {}) },
      replyMessageId: input.replyMessageId ?? null,
      parentDeliveryKey: input.parentDeliveryKey ?? null,
      hasPrivateMaterial: input.hasPrivateMaterial ?? (input.scope.chatType === 'p2p'),
      groupAudienceDigest: input.groupAudienceDigest ?? null,
      settledAt: this.now().toISOString(),
    }
    await this.turns.put(record.deliveryKey, record)
    return record
  }

  /**
   * Collect all distinct `connector:` record citations referenced by settled turns within the
   * current continuation scope or the caller's personal recall scope so async live connector
   * readability checks can run before turn selection.
   *
   * @param scope - Current conversation scope.
   * @returns Distinct `connector:...` source reference strings.
   */
  listConnectorSourceRefsForScope(scope: CloudConversationScope): string[] {
    const scopeKey = encodeCloudConversationScopeKey(scope)
    const refs = new Set<string>()
    for (const [, turn] of this.turns.entries()) {
      const inContinuationScope = turn.scopeKey === scopeKey
      const inPersonalRecallScope = scope.chatType === 'p2p'
        && turn.chatType === 'p2p'
        && turn.channel === scope.channel
        && turn.appId === scope.appId
        && turn.enterpriseId === scope.enterpriseId
        && turn.personKey === scope.personKey
        && turn.employeeId === scope.employeeId
      if (!inContinuationScope && !inPersonalRecallScope) continue
      for (const ref of turn.sourceRefs) {
        if (ref.startsWith('connector:')) refs.add(ref)
      }
    }
    return [...refs]
  }

  /**
   * Look up one settled turn by delivery key.
   *
   * @param deliveryKey - Delivery key of the turn.
   * @returns Persisted turn record, or undefined if absent.
   */
  getTurn(deliveryKey: string): CloudConversationTurnRecord | undefined {
    return this.turns.get(deliveryKey)
  }

  /**
   * Look up one settled turn by platform reply message ID inside the exact channel/app/enterprise/chat scope.
   *
   * @param input - Scoped reply message identifier.
   * @returns Matching settled turn, or undefined when absent or outside the scope.
   */
  findByReplyMessageId(input: {
    readonly channel: CloudConversationChannel
    readonly appId: string
    readonly enterpriseId: string
    readonly chatId: string
    readonly replyMessageId: string
  }): CloudConversationTurnRecord | undefined {
    for (const [, turn] of this.turns.entries()) {
      if (
        turn.replyMessageId === input.replyMessageId
        && turn.channel === input.channel
        && turn.appId === input.appId
        && turn.enterpriseId === input.enterpriseId
        && turn.chatId === input.chatId
      ) {
        return turn
      }
    }
    return undefined
  }

  /**
   * Select authorized continuation turns for one new published delivery.
   *
   * - Private DM (`p2p`): continues within the exact `(channel, appId, enterpriseId, chatId, personKey, employeeId)`
   *   scope and active `topicEpoch`, allowing cross-revision continuation ONLY after `reauthorizeTurn` verifies
   *   every referenced material and live authorization.
   * - Public Group (`group`): continues ONLY by explicit reference (`quotedDeliveryKey` or `quotedMessageId`)
   *   within the exact group + employee scope, strictly excluding all private turns and private material.
   *
   * @param input - Current scope, active revision, optional group reference, and mandatory re-authorization callback.
   * @returns Bounded ordered continuation turns and exclusion counters.
   */
  selectContinuationTurns(input: {
    readonly scope: CloudConversationScope
    readonly currentDeliveryKey: string
    readonly currentRevisionId: string
    readonly quotedDeliveryKey?: string | undefined
    readonly quotedMessageId?: string | undefined
    readonly currentGroupAudienceDigest?: string | null | undefined
    readonly maxTurns?: number | undefined
    readonly maxBytes?: number | undefined
    readonly reauthorizeTurn: (turn: CloudConversationTurnRecord) => TurnReauthorizationResult
  }): CloudContinuationSelection {
    const scopeKey = encodeCloudConversationScopeKey(input.scope)
    const topicEpoch = this.currentTopicEpoch(input.scope)
    const maxTurns = input.maxTurns ?? MAX_CONTINUATION_TURNS
    const maxBytes = input.maxBytes ?? MAX_CONTINUATION_BYTES
    let excludedCrossRevisionCount = 0
    let excludedRevokedCount = 0
    let parentDeliveryKey: string | null = null

    const recentFirst: CloudConversationTurnRecord[] = []

    if (input.scope.chatType === 'p2p') {
      const candidates = [...this.turns.entries()]
        .map(([, turn]) => turn)
        .filter(turn =>
          turn.deliveryKey !== input.currentDeliveryKey
          && turn.scopeKey === scopeKey
          && turn.chatType === 'p2p'
          && turn.personKey === input.scope.personKey
          && turn.employeeId === input.scope.employeeId
          && turn.topicEpoch === topicEpoch,
        )
        .sort((left, right) => right.settledAt.localeCompare(left.settledAt))

      for (const candidate of candidates) {
        const verdict = input.reauthorizeTurn(candidate)
        if (!verdict.allowed) {
          if (verdict.reason === 'revoked') excludedRevokedCount += 1
          else if (verdict.reason === 'material_unavailable') excludedCrossRevisionCount += 1
          continue
        }
        recentFirst.push(candidate)
      }
      parentDeliveryKey = recentFirst[0]?.deliveryKey ?? null
    } else {
      // Public group continuation requires an explicit quoted reference inside the same group & employee scope
      // and NEVER admits any private turn or private material.
      let cursor: CloudConversationTurnRecord | undefined
      if (input.quotedDeliveryKey !== undefined) {
        cursor = this.turns.get(input.quotedDeliveryKey)
      }
      if (cursor === undefined && input.quotedMessageId !== undefined) {
        cursor = this.findByReplyMessageId({
          channel: input.scope.channel,
          appId: input.scope.appId,
          enterpriseId: input.scope.enterpriseId,
          chatId: input.scope.chatId,
          replyMessageId: input.quotedMessageId,
        })
      }
      const visited = new Set<string>()
      while (cursor !== undefined && !visited.has(cursor.deliveryKey)) {
        visited.add(cursor.deliveryKey)
        if (
          cursor.deliveryKey === input.currentDeliveryKey
          || cursor.scopeKey !== scopeKey
          || cursor.chatType !== 'group'
          || cursor.hasPrivateMaterial
          || cursor.employeeId !== input.scope.employeeId
          || cursor.topicEpoch !== topicEpoch
        ) {
          break
        }
        if (
          input.currentGroupAudienceDigest !== undefined
          && input.currentGroupAudienceDigest !== null
          && cursor.groupAudienceDigest !== null
          && cursor.groupAudienceDigest !== input.currentGroupAudienceDigest
        ) {
          break
        }
        const verdict = input.reauthorizeTurn(cursor)
        if (!verdict.allowed) {
          if (verdict.reason === 'revoked') excludedRevokedCount += 1
          else if (verdict.reason === 'material_unavailable') excludedCrossRevisionCount += 1
          break
        }
        recentFirst.push(cursor)
        if (parentDeliveryKey === null) parentDeliveryKey = cursor.deliveryKey
        cursor = cursor.parentDeliveryKey !== null ? this.turns.get(cursor.parentDeliveryKey) : undefined
      }
    }

    const selected: CloudConversationTurnRecord[] = []
    let bytes = 2
    for (const turn of recentFirst) {
      if (selected.length >= maxTurns) break
      const wire: PublishedConversationTurn = {
        deliveryKey: turn.deliveryKey,
        question: turn.question,
        reply: turn.reply,
      }
      const nextBytes = bytes + Buffer.byteLength(JSON.stringify(wire), 'utf8') + 1
      if (nextBytes > maxBytes) break
      bytes = nextBytes
      selected.unshift(turn)
    }

    return {
      topicEpoch,
      turns: selected.map(turn => ({
        deliveryKey: turn.deliveryKey,
        question: turn.question,
        reply: turn.reply,
      })),
      parentDeliveryKey,
      crossRevisionTurnCount: selected.filter(turn => turn.revisionId !== input.currentRevisionId).length,
      excludedCrossRevisionCount,
      excludedRevokedCount,
    }
  }

  /**
   * Perform bounded personal recall strictly for one verified person in their private DM with one employee.
   *
   * - Group chats are unconditionally denied (`GROUP_RECALL_FORBIDDEN`).
   * - Revoked callers are immediately denied (`PARTICIPANT_REVOKED`).
   * - Only searches settled `p2p` turns matching the exact `(channel, appId, enterpriseId, chatId, personKey, employeeId)`.
   * - Re-authorizes every candidate turn (including cross-revision file readability) before returning any excerpt.
   *
   * @param input - Scope, query prompt, live caller grant check, and per-turn re-authorization callback.
   * @returns Bounded personal recall hits and exclusion counts.
   */
  recallPersonalHistory(input: {
    readonly scope: CloudConversationScope
    readonly prompt: string
    readonly currentDeliveryKey?: string | undefined
    readonly maxHits?: number | undefined
    readonly isCallerAuthorized: () => boolean
    readonly reauthorizeTurn: (turn: CloudConversationTurnRecord) => TurnReauthorizationResult
  }): CloudPersonalRecallResult {
    if (input.scope.chatType !== 'p2p') {
      return {
        denied: true,
        reason: 'GROUP_RECALL_FORBIDDEN',
        query: '',
        hits: [],
        excludedCrossRevisionCount: 0,
        excludedRevokedCount: 0,
      }
    }
    if (!input.isCallerAuthorized()) {
      return {
        denied: true,
        reason: 'PARTICIPANT_REVOKED',
        query: '',
        hits: [],
        excludedCrossRevisionCount: 0,
        excludedRevokedCount: 0,
      }
    }
    const query = recallQuery(input.prompt).trim()
    if (query === '') {
      return {
        denied: false,
        reason: 'EMPTY_QUERY',
        query: '',
        hits: [],
        excludedCrossRevisionCount: 0,
        excludedRevokedCount: 0,
      }
    }
    const scopeKey = encodeCloudConversationScopeKey(input.scope)
    const maxHits = input.maxHits ?? MAX_PERSONAL_RECALL_HITS
    let excludedCrossRevisionCount = 0
    let excludedRevokedCount = 0

    const candidates = [...this.turns.entries()]
      .map(([, turn]) => turn)
      .filter(turn =>
        turn.deliveryKey !== input.currentDeliveryKey
        && turn.scopeKey === scopeKey
        && turn.chatType === 'p2p'
        && turn.personKey === input.scope.personKey
        && turn.employeeId === input.scope.employeeId,
      )
      .sort((left, right) => right.settledAt.localeCompare(left.settledAt))

    const hits: CloudPersonalRecallHit[] = []
    for (const candidate of candidates) {
      if (hits.length >= maxHits) break
      const verdict = input.reauthorizeTurn(candidate)
      if (!verdict.allowed) {
        if (verdict.reason === 'revoked') excludedRevokedCount += 1
        else if (verdict.reason === 'material_unavailable') excludedCrossRevisionCount += 1
        continue
      }
      const match = boundedExcerpt(candidate.reply, query) ?? boundedExcerpt(candidate.question, query)
      if (match === undefined) continue
      hits.push({
        deliveryKey: candidate.deliveryKey,
        taskId: candidate.taskId,
        revisionId: candidate.revisionId,
        settledAt: candidate.settledAt,
        excerpt: match.slice(0, RECALL_EXCERPT_LIMIT),
        sourceRefs: candidate.sourceRefs,
      })
    }

    return {
      denied: false,
      reason: 'ok',
      query,
      hits,
      excludedCrossRevisionCount,
      excludedRevokedCount,
    }
  }
}

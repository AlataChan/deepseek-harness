/**
 * Durable recurring-schedule to typed DispatchTarget (`Agent | StandingTeam | Flow`)
 * orchestration for Feishu IM resident execution.
 *
 * Connects the owned `@deepseek-ai/dsh-schedule` service to `TenantRuntimeService`
 * and verified 1:1 `p2p` DM outbound delivery with idempotent occurrence keys,
 * restart recovery, snapshot version pinning, pre-send recipient/grant/chat-type
 * re-checks, and uncertain send-loss holds without auto-replay.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/scheduled-dispatch
 */

import { createHash } from 'node:crypto'
import { z } from 'zod'
import { defineDomain, domainTable, type Domain, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import { MessageId } from '@deepseek-ai/dsh-llm/brand'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  ScheduleId,
  type ScheduleOccurrenceDispatchContext,
  type ScheduleOccurrenceDispatchResult,
  type ScheduleService,
  type ScheduleTiming,
} from '@deepseek-ai/dsh-schedule'
import { encodeIngressDeliveryKey } from './delivery-identity.ts'
import {
  dispatchTargetKey,
  dispatchTargetSchema,
  formatDispatchTargetLabel,
  groupToDmBindingEntrySchema,
  type DispatchTarget,
  type GroupToDmBindingEntry,
} from './dispatch-target.ts'
import { FeishuOutboundError } from './feishu-outbound.ts'
import {
  encodePrivateDmBindingKey,
  privateDmBindingRecordSchema,
  type GroupDmRouter,
  type PrivateDmBindingRecord,
} from './group-dm-routing.ts'
import type { PrivateDmVerifier } from './ingress.ts'
import { identifierFamilies, personKey, type VerifiedPerson } from './person-identity.ts'

/** Storage domain name for opt-in scheduled IM dispatches. */
export const SCHEDULED_DISPATCH_DOMAIN_NAME = 'im_scheduled_dispatches'

/** Monotonic storage schema version for `im_scheduled_dispatches`. */
export const SCHEDULED_DISPATCH_SCHEMA_VERSION = 1

/** Default dispatcher namespace registered with `ScheduleService`. */
export const DEFAULT_SCHEDULED_DISPATCHER_ID = 'im-feishu-scheduled'

const verifiedFeishuPersonSchema = z.object({
  provider: z.literal('feishu'),
  appId: z.string().min(1),
  tenantId: z.string().min(1),
  family: z.enum(identifierFamilies),
  value: z.string().min(1),
}).strict()

const localAtTimingSchema = z.object({
  date: z.string().min(1),
  time: z.string().min(1),
  time_zone: z.string().min(1),
}).strict()

/** Typed schedule timing aligned with `@deepseek-ai/dsh-schedule`'s `ScheduleTiming`. */
export const scheduledTimingSchema: z.ZodType<ScheduleTiming> = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('every'), every_seconds: z.number().int().min(60) }).strict(),
  z.object({
    kind: z.literal('daily'),
    daily: z.object({ time: z.string().min(1), time_zone: z.string().min(1) }).strict(),
  }).strict(),
  z.object({
    kind: z.literal('weekly'),
    weekly: z.object({
      time: z.string().min(1),
      time_zone: z.string().min(1),
      weekdays: z.array(z.number().int().min(1).max(7)).min(1),
    }).strict(),
  }).strict(),
  z.object({
    kind: z.literal('cron'),
    cron: z.object({ expression: z.string().min(1), time_zone: z.string().min(1) }).strict(),
  }).strict(),
  z.object({ kind: z.literal('after'), after_seconds: z.number().int().positive() }).strict(),
  z.object({ kind: z.literal('at'), at: z.union([z.string().min(1), localAtTimingSchema]) }).strict(),
])

/** One administrator-configured scheduled dispatch rule bound to a typed `DispatchTarget` and verified 1:1 DM recipient. */
export const scheduledDispatchRuleSchema = z.object({
  dispatchId: z.string().min(1).refine(value => value.trim() === value, 'dispatchId must be trimmed'),
  title: z.string().min(1).max(120),
  prompt: z.string().min(1),
  timing: scheduledTimingSchema,
  target: dispatchTargetSchema,
  recipient: verifiedFeishuPersonSchema,
  dmChatId: z.string().min(1),
  operatorId: z.string().min(1).optional(),
  clientTimeZone: z.string().min(1).default('UTC'),
  enabled: z.boolean().default(true),
}).strict()

/** One validated scheduled dispatch rule. */
export type ScheduledDispatchRule = z.output<typeof scheduledDispatchRuleSchema>

/** Opt-in configuration connecting recurring `@deepseek-ai/dsh-schedule` tasks to typed IM dispatch targets. */
export const scheduledDispatchesConfigSchema = z.object({
  enabled: z.boolean().default(false),
  dispatcherId: z.string().min(1).refine(value => value.trim() === value, 'dispatcherId must be trimmed')
    .default(DEFAULT_SCHEDULED_DISPATCHER_ID),
  privateBindings: z.array(groupToDmBindingEntrySchema).default([]),
  rules: z.array(scheduledDispatchRuleSchema).default([]),
}).strict().refine(
  config => new Set(config.rules.map(rule => rule.dispatchId)).size === config.rules.length,
  'Scheduled dispatch rule dispatchId values must be unique',
)

/** Raw scheduled dispatch configuration before default resolution. */
export type ScheduledDispatchesRawConfig = z.input<typeof scheduledDispatchesConfigSchema>

/** Resolved scheduled dispatch configuration. */
export type ScheduledDispatchesConfig = z.output<typeof scheduledDispatchesConfigSchema>

/** Durable binding mapping one configured `dispatchId` to its persisted `ScheduleService` task identity. */
export const scheduledBindingRecordSchema = z.object({
  dispatchId: z.string().min(1),
  scheduleId: z.string().min(1),
  ruleFingerprint: z.string().min(1),
  enabled: z.boolean(),
  updatedAt: z.string().min(1),
}).strict()

/** One durable schedule binding record. */
export type ScheduledBindingRecord = z.infer<typeof scheduledBindingRecordSchema>

/** Lifecycle state of one scheduled occurrence. */
export const scheduledOccurrenceStatusSchema = z.enum([
  'admitted',
  'executed',
  'uncertain',
  'sent',
  'suppressed',
  'failed',
])

/** One scheduled occurrence lifecycle state. */
export type ScheduledOccurrenceStatus = z.infer<typeof scheduledOccurrenceStatusSchema>

/** Durable scheduled occurrence record preventing duplicate execution or auto-replay of uncertain sends. */
export const scheduledOccurrenceRecordSchema = z.object({
  occurrenceKey: z.string().min(1),
  dispatchId: z.string().min(1),
  scheduleId: z.string().min(1),
  occurrenceAt: z.string().min(1),
  deliveryKey: z.string().min(1),
  target: dispatchTargetSchema,
  targetKey: z.string().min(1),
  recipientPersonKey: z.string().min(1),
  dmChatId: z.string().min(1),
  pinnedBindingRevision: z.number().int().positive().nullable(),
  snapshotVersion: z.string().min(1).nullable(),
  taskId: z.string().min(1).nullable(),
  sessionId: z.string().min(1).nullable(),
  messageId: z.string().min(1).nullable(),
  title: z.string().min(1).optional(),
  prompt: z.string().min(1).optional(),
  operatorId: z.string().min(1).optional(),
  clientTimeZone: z.string().min(1).optional(),
  ruleFingerprint: z.string().min(1).optional(),
  status: scheduledOccurrenceStatusSchema,
  resultText: z.string().nullable(),
  sentMessageId: z.string().min(1).nullable(),
  reason: z.string().nullable(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
}).strict()

/** One durable scheduled occurrence record. */
export type ScheduledOccurrenceRecord = z.infer<typeof scheduledOccurrenceRecordSchema>

/** Durable storage domain specification for scheduled IM dispatches. */
export const scheduledDispatchDomainSpec = defineDomain({
  name: SCHEDULED_DISPATCH_DOMAIN_NAME,
  version: SCHEDULED_DISPATCH_SCHEMA_VERSION,
  tables: {
    bindings: domainTable<string, ScheduledBindingRecord>(scheduledBindingRecordSchema),
    dm_bindings: domainTable<string, PrivateDmBindingRecord>(privateDmBindingRecordSchema),
    occurrences: domainTable<string, ScheduledOccurrenceRecord>(scheduledOccurrenceRecordSchema),
  },
})

/** Outbound request handed to the platform sink after recipient, grant, and 1:1 `p2p` chat verification succeed. */
export interface ScheduledOutboundRequest {
  readonly occurrenceKey: string
  readonly deliveryKey: string
  readonly dispatchId: string
  readonly chatId: string
  readonly recipientPersonKey: string
  readonly recipientIdType: 'open_id' | 'union_id' | 'user_id'
  readonly recipientId: string
  readonly text: string
}

/** Platform outbound sink attached by `im-gateway` (or test fixtures) for scheduled private DM deliveries. */
export interface ScheduledOutboundSink {
  readonly verifyPrivateDmChat: PrivateDmVerifier['verifyPrivateDmChat']
  sendPrivateDm(request: ScheduledOutboundRequest): Promise<{ readonly messageId: string }>
}

/** Target execution seam supplied by `TenantRuntimeService` for scheduled `Agent | StandingTeam | Flow` runs. */
export interface ScheduledTargetExecutor {
  checkPersonGrant(person: VerifiedPerson): boolean
  currentSnapshotVersion(): Promise<string> | string
  isObservedGroupChat(chatId: string): boolean
  executeTarget(input: {
    readonly occurrenceKey: string
    readonly deliveryKey: string
    readonly requestId: string
    readonly operatorId: string
    readonly person: VerifiedPerson
    readonly dmChatId: string
    readonly target: DispatchTarget
    readonly prompt: string
    readonly snapshotVersion: string
    readonly clientTimeZone: string
  }): Promise<{
    readonly taskId: string | null
    readonly sessionId: string
    readonly replyText: string
    readonly snapshotVersion: string
  }>
}

/**
 * Build the canonical idempotent occurrence key for one scheduled firing.
 *
 * @param dispatchId - Configured scheduled dispatch identifier.
 * @param occurrenceAt - Canonical UTC occurrence timestamp.
 * @param manual - True when triggered explicitly via manual run, false for timer ticks.
 * @returns Deterministic occurrence key preventing duplicate runs or replays.
 */
export function encodeScheduledOccurrenceKey(dispatchId: string, occurrenceAt: string, manual: boolean): string {
  return manual ? `scheduled-manual:${dispatchId}:${occurrenceAt}` : `scheduled:${dispatchId}:${occurrenceAt}`
}

/** Derive a deterministic RFC 4122 v5-shaped UUID from a canonical occurrence key for durable tenant receipts. */
function deterministicOccurrenceUuid(occurrenceKey: string): string {
  const bytes = createHash('sha256').update(`dsh:scheduled-occurrence:${occurrenceKey}`).digest()
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = bytes.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function fingerprintRule(rule: ScheduledDispatchRule): string {
  return createHash('sha256').update(JSON.stringify({
    title: rule.title,
    prompt: rule.prompt,
    timing: rule.timing,
    enabled: rule.enabled,
  })).digest('hex').slice(0, 16)
}

function formatScheduledDmMessage(input: {
  readonly title: string
  readonly target: DispatchTarget
  readonly snapshotVersion: string | null
  readonly occurrenceAt: string
  readonly replyText: string
}): string {
  const header = [
    `[定时投递] ${input.title}`,
    `目标：${formatDispatchTargetLabel(input.target)}`,
    ...(input.snapshotVersion !== null ? [`快照版本：${input.snapshotVersion}`] : []),
    `触发时间：${input.occurrenceAt}`,
  ].join('\n')
  return `${header}\n\n${input.replyText}`
}

function normalizeBindingTargets(entry: GroupToDmBindingEntry, fallbackTargets: readonly string[]): string[] {
  return [...new Set(entry.allowedTargets ?? fallbackTargets)]
}

/**
 * Reconciles configured recurring schedules with `@deepseek-ai/dsh-schedule`, executes typed
 * `DispatchTarget` work once per canonical occurrence, re-checks recipient/grant/1:1-`p2p`
 * authority before sending, and holds ambiguous send losses in `uncertain` without auto-replay.
 */
export class ScheduledDispatchController {
  private readonly bindings: KvTable<string, ScheduledBindingRecord>
  private readonly dmBindings: KvTable<string, PrivateDmBindingRecord>
  private readonly occurrences: KvTable<string, ScheduledOccurrenceRecord>
  private readonly rulesByDispatchId = new Map<string, ScheduledDispatchRule>()
  private readonly dispatchIdByScheduleId = new Map<string, string>()
  private readonly inFlight = new Map<string, Promise<ScheduleOccurrenceDispatchResult>>()
  private sink: ScheduledOutboundSink | undefined
  private unregisterDispatcher: (() => void) | undefined

  private constructor(
    domain: Domain<typeof scheduledDispatchDomainSpec>,
    private readonly config: ScheduledDispatchesConfig,
    private readonly scheduleService: ScheduleService,
    private readonly executor: ScheduledTargetExecutor,
    private readonly defaultOperatorId: string,
    private readonly groupDm?: GroupDmRouter,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {
    this.bindings = domain.table('bindings')
    this.dmBindings = domain.table('dm_bindings')
    this.occurrences = domain.table('occurrences')
    for (const rule of config.rules) {
      this.rulesByDispatchId.set(rule.dispatchId, rule)
    }
  }

  /**
   * Open the controller, reconcile configured private DM bindings, and reconcile recurring
   * tasks with `ScheduleService` without duplicating existing task identities across restarts.
   *
   * @param options - Storage domain, validated configuration, owned schedule service, and runtime hooks.
   * @returns Ready controller awaiting outbound sink attachment to begin firing due occurrences.
   */
  static async open(options: {
    readonly domain: Domain<typeof scheduledDispatchDomainSpec>
    readonly config: ScheduledDispatchesConfig
    readonly scheduleService: ScheduleService
    readonly executor: ScheduledTargetExecutor
    readonly defaultOperatorId: string
    readonly groupDm?: GroupDmRouter | undefined
    readonly fallbackPrivateBinding?: GroupToDmBindingEntry | undefined
    readonly now?: (() => string) | undefined
  }): Promise<ScheduledDispatchController> {
    const controller = new ScheduledDispatchController(
      options.domain,
      options.config,
      options.scheduleService,
      options.executor,
      options.defaultOperatorId,
      options.groupDm,
      options.now,
    )
    const fallbackTargets = [...new Set(options.config.rules.map(rule => dispatchTargetKey(rule.target)))]
    const fallbackBinding = options.fallbackPrivateBinding
    const configuredBindings: GroupToDmBindingEntry[] = [
      ...options.config.privateBindings,
      ...(fallbackBinding !== undefined
        && !options.config.privateBindings.some(entry => encodePrivateDmBindingKey(entry.person)
          === encodePrivateDmBindingKey(fallbackBinding.person))
        ? [fallbackBinding]
        : []),
    ]
    await controller.reconcilePrivateBindings(configuredBindings, fallbackTargets)
    await controller.reconcileSchedules()
    return controller
  }

  /** Configured dispatcher namespace registered with `ScheduleService`. */
  get dispatcherId(): string {
    return this.config.dispatcherId
  }

  /**
   * Attach the live outbound platform sink and register the occurrence dispatcher with `ScheduleService`.
   *
   * @param sink - Live private-DM verifier and outbound sender.
   * @returns Disposer detaching this sink and unregistering the occurrence dispatcher.
   */
  attachOutboundSink(sink: ScheduledOutboundSink): () => void {
    this.detachOutboundSink()
    this.sink = sink
    this.unregisterDispatcher = this.scheduleService.registerOccurrenceDispatcher(
      this.config.dispatcherId,
      (context, signal) => this.handleOccurrence(context, signal),
    )
    return () => {
      if (this.sink === sink) {
        this.detachOutboundSink()
      }
    }
  }

  /** Detach the live outbound sink and unregister the occurrence dispatcher cleanly. */
  detachOutboundSink(): void {
    this.unregisterDispatcher?.()
    this.unregisterDispatcher = undefined
    this.sink = undefined
  }

  /**
   * List all persisted schedule bindings.
   *
   * @returns Array of reconciled scheduled dispatch bindings.
   */
  listBindings(): readonly ScheduledBindingRecord[] {
    return [...this.bindings.entries()].map(([, record]) => record)
  }

  /**
   * Read one persisted schedule binding by `dispatchId`.
   *
   * @param dispatchId - Configured scheduled dispatch identifier.
   * @returns Persisted schedule binding, or undefined if not reconciled.
   */
  getBinding(dispatchId: string): ScheduledBindingRecord | undefined {
    return this.bindings.get(dispatchId)
  }

  /**
   * Read one persisted occurrence record by canonical `occurrenceKey`.
   *
   * @param occurrenceKey - Canonical occurrence key returned by `encodeScheduledOccurrenceKey`.
   * @returns Persisted occurrence record, or undefined if not recorded.
   */
  getOccurrence(occurrenceKey: string): ScheduledOccurrenceRecord | undefined {
    return this.occurrences.get(occurrenceKey)
  }

  /**
   * List all persisted scheduled occurrence records.
   *
   * @returns Array of all stored scheduled occurrence records.
   */
  listOccurrences(): readonly ScheduledOccurrenceRecord[] {
    return [...this.occurrences.entries()].map(([, record]) => record)
  }

  /**
   * Look up the active verified 1:1 private DM chat ID for a person when present.
   *
   * @param person - Verified Feishu person identity.
   * @returns Active private DM chat ID, or undefined when absent or revoked.
   */
  activeDmChatFor(person: VerifiedPerson): string | undefined {
    const binding = this.resolveBinding(person)
    return binding?.status === 'active' ? binding.dmChatId : undefined
  }

  /**
   * Explicitly revoke a person's local scheduled private DM binding (preserving explicit revocation).
   *
   * @param person - Verified Feishu person identity whose binding is revoked.
   * @returns Updated revoked binding record, or undefined if none was stored locally.
   */
  async revokePrivateBinding(person: VerifiedPerson): Promise<PrivateDmBindingRecord | undefined> {
    if (this.groupDm) {
      await this.groupDm.revokeBinding(person)
    }
    const key = encodePrivateDmBindingKey(person)
    const existing = this.dmBindings.get(key)
    if (!existing) return undefined
    const revoked: PrivateDmBindingRecord = {
      ...existing,
      status: 'revoked',
      revision: existing.revision + 1,
      updatedAt: this.now(),
    }
    await this.dmBindings.put(key, revoked)
    return revoked
  }

  /**
   * Manually trigger a configured `dispatchId` through the owned `ScheduleService.run()`.
   *
   * @param dispatchId - Configured rule identifier.
   * @returns Committed occurrence record after execution and delivery or suppression.
   */
  async triggerNow(dispatchId: string): Promise<ScheduledOccurrenceRecord | undefined> {
    const binding = this.bindings.get(dispatchId)
    if (!binding) throw new Error(`Unknown scheduled dispatch "${dispatchId}"`)
    await this.scheduleService.run({ id: ScheduleId(binding.scheduleId) })
    const matching = this.listOccurrences()
      .filter(record => record.dispatchId === dispatchId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    return matching[0]
  }

  /**
   * Handle one scheduled occurrence fired by `ScheduleService`.
   * Guaranteed idempotent per canonical `occurrenceKey` across retries and restarts,
   * and returns an honest settlement outcome so suppressed, failed, and uncertain runs
   * are never written into `ScheduleService` confirmed delivery history.
   *
   * @param context - Occurrence metadata supplied by `ScheduleService`.
   * @param signal - Optional cancellation signal before admission.
   * @returns Typed delivery or non-delivery settlement for `ScheduleService`.
   */
  async handleOccurrence(
    context: ScheduleOccurrenceDispatchContext,
    signal?: AbortSignal,
  ): Promise<ScheduleOccurrenceDispatchResult> {
    signal?.throwIfAborted()
    const dispatchId = this.dispatchIdByScheduleId.get(context.scheduleId)
    if (dispatchId === undefined) {
      throw new Error(`No scheduled dispatch rule bound to schedule "${context.scheduleId}"`)
    }
    const rule = this.rulesByDispatchId.get(dispatchId)
    if (rule === undefined || !rule.enabled) {
      const occurrenceKey = encodeScheduledOccurrenceKey(dispatchId, context.occurrenceAt, context.manual)
      const suppressed = await this.persistTerminalWithoutRule(occurrenceKey, dispatchId, context)
      return toDispatchResult(suppressed)
    }
    const occurrenceKey = encodeScheduledOccurrenceKey(rule.dispatchId, context.occurrenceAt, context.manual)
    const existingInFlight = this.inFlight.get(occurrenceKey)
    if (existingInFlight) return existingInFlight
    const work = this.processOccurrence(rule, context, occurrenceKey)
    this.inFlight.set(occurrenceKey, work)
    try {
      return await work
    } finally {
      if (this.inFlight.get(occurrenceKey) === work) this.inFlight.delete(occurrenceKey)
    }
  }

  private async processOccurrence(
    rule: ScheduledDispatchRule,
    context: ScheduleOccurrenceDispatchContext,
    occurrenceKey: string,
  ): Promise<ScheduleOccurrenceDispatchResult> {
    let record = this.occurrences.get(occurrenceKey)
    if (record !== undefined && (record.status === 'sent' || record.status === 'suppressed'
      || record.status === 'uncertain' || record.status === 'failed')) {
      return toDispatchResult(record)
    }

    const targetKey = dispatchTargetKey(rule.target)
    const currentRecipientKey = personKey(rule.recipient)
    const currentOperatorId = rule.operatorId ?? this.defaultOperatorId
    const currentFingerprint = fingerprintRule(rule)
    const deliveryKey = encodeIngressDeliveryKey({
      provider: 'feishu',
      appId: rule.recipient.appId,
      tenantId: rule.recipient.tenantId,
      chatType: 'p2p',
      chatId: rule.dmChatId,
      senderId: rule.recipient.value,
      eventId: occurrenceKey,
      senderIds: { [rule.recipient.family]: rule.recipient.value },
    })

    if (record !== undefined) {
      const incompatibleReason = checkResumedOccurrenceCompatibility(record, {
        recipientPersonKey: currentRecipientKey,
        dmChatId: rule.dmChatId,
        targetKey,
        deliveryKey,
        title: rule.title,
        prompt: rule.prompt,
        operatorId: currentOperatorId,
        clientTimeZone: rule.clientTimeZone,
        ruleFingerprint: currentFingerprint,
      })
      if (incompatibleReason !== undefined) {
        record = {
          ...record,
          status: 'suppressed',
          reason: incompatibleReason,
          updatedAt: this.now(),
        }
        await this.occurrences.put(occurrenceKey, record)
        return toDispatchResult(record)
      }
    }

    if (record === undefined) {
      const admission = this.checkAuthority(rule, targetKey)
      const timestamp = this.now()
      if (!admission.ok) {
        const suppressed: ScheduledOccurrenceRecord = {
          occurrenceKey,
          dispatchId: rule.dispatchId,
          scheduleId: context.scheduleId,
          occurrenceAt: context.occurrenceAt,
          deliveryKey,
          target: rule.target,
          targetKey,
          recipientPersonKey: currentRecipientKey,
          dmChatId: rule.dmChatId,
          pinnedBindingRevision: null,
          snapshotVersion: null,
          taskId: null,
          sessionId: null,
          messageId: null,
          title: rule.title,
          prompt: rule.prompt,
          operatorId: currentOperatorId,
          clientTimeZone: rule.clientTimeZone,
          ruleFingerprint: currentFingerprint,
          status: 'suppressed',
          resultText: null,
          sentMessageId: null,
          reason: admission.reason,
          createdAt: timestamp,
          updatedAt: timestamp,
        }
        await this.occurrences.put(occurrenceKey, suppressed)
        return toDispatchResult(suppressed)
      }
      const snapshotVersion = await this.executor.currentSnapshotVersion()
      record = {
        occurrenceKey,
        dispatchId: rule.dispatchId,
        scheduleId: context.scheduleId,
        occurrenceAt: context.occurrenceAt,
        deliveryKey,
        target: rule.target,
        targetKey,
        recipientPersonKey: currentRecipientKey,
        dmChatId: rule.dmChatId,
        pinnedBindingRevision: admission.bindingRevision,
        snapshotVersion,
        taskId: null,
        sessionId: null,
        messageId: null,
        title: rule.title,
        prompt: rule.prompt,
        operatorId: currentOperatorId,
        clientTimeZone: rule.clientTimeZone,
        ruleFingerprint: currentFingerprint,
        status: 'admitted',
        resultText: null,
        sentMessageId: null,
        reason: null,
        createdAt: timestamp,
        updatedAt: timestamp,
      }
      await this.occurrences.put(occurrenceKey, record)
    }

    if (record.status === 'admitted') {
      const executed = await this.executor.executeTarget({
        occurrenceKey,
        deliveryKey: record.deliveryKey,
        requestId: deterministicOccurrenceUuid(occurrenceKey),
        operatorId: record.operatorId ?? currentOperatorId,
        person: rule.recipient,
        dmChatId: record.dmChatId,
        target: record.target,
        prompt: record.prompt ?? rule.prompt,
        snapshotVersion: record.snapshotVersion ?? await this.executor.currentSnapshotVersion(),
        clientTimeZone: record.clientTimeZone ?? rule.clientTimeZone,
      })
      record = {
        ...record,
        taskId: executed.taskId,
        sessionId: executed.sessionId,
        snapshotVersion: executed.snapshotVersion,
        resultText: executed.replyText,
        status: 'executed',
        updatedAt: this.now(),
      }
      await this.occurrences.put(occurrenceKey, record)
    }

    if (record.status === 'executed') {
      const sink = this.sink
      if (!sink) {
        throw new Error('Scheduled outbound sink is not attached')
      }
      const preSend = this.checkAuthority(rule, record.targetKey, record.pinnedBindingRevision)
      if (!preSend.ok) {
        record = {
          ...record,
          status: 'suppressed',
          reason: preSend.reason,
          updatedAt: this.now(),
        }
        await this.occurrences.put(occurrenceKey, record)
        return toDispatchResult(record)
      }
      const liveDm = await sink.verifyPrivateDmChat({
        chatId: record.dmChatId,
        expectedMemberId: rule.recipient.value,
        memberIdType: rule.recipient.family,
        tenantId: rule.recipient.tenantId,
      })
      if (!liveDm.verified) {
        record = {
          ...record,
          status: 'suppressed',
          reason: `Verified 1:1 private DM check rejected "${record.dmChatId}": ${liveDm.reason ?? 'not a verified 1:1 p2p chat'}`,
          updatedAt: this.now(),
        }
        await this.occurrences.put(occurrenceKey, record)
        return toDispatchResult(record)
      }

      // Immediately recheck live grant, binding revision, and rule pin after the async Feishu
      // verification call before claiming the send as `uncertain` or transmitting any result text.
      const liveRule = this.rulesByDispatchId.get(rule.dispatchId)
      if (liveRule === undefined || !liveRule.enabled) {
        record = {
          ...record,
          status: 'suppressed',
          reason: 'Scheduled dispatch rule was disabled or removed during pre-send verification',
          updatedAt: this.now(),
        }
        await this.occurrences.put(occurrenceKey, record)
        return toDispatchResult(record)
      }
      const postVerifyDrift = checkResumedOccurrenceCompatibility(record, {
        recipientPersonKey: personKey(liveRule.recipient),
        dmChatId: liveRule.dmChatId,
        targetKey: dispatchTargetKey(liveRule.target),
        deliveryKey: encodeIngressDeliveryKey({
          provider: 'feishu',
          appId: liveRule.recipient.appId,
          tenantId: liveRule.recipient.tenantId,
          chatType: 'p2p',
          chatId: liveRule.dmChatId,
          senderId: liveRule.recipient.value,
          eventId: occurrenceKey,
          senderIds: { [liveRule.recipient.family]: liveRule.recipient.value },
        }),
        title: liveRule.title,
        prompt: liveRule.prompt,
        operatorId: liveRule.operatorId ?? this.defaultOperatorId,
        clientTimeZone: liveRule.clientTimeZone,
        ruleFingerprint: fingerprintRule(liveRule),
      })
      if (postVerifyDrift !== undefined) {
        record = {
          ...record,
          status: 'suppressed',
          reason: postVerifyDrift,
          updatedAt: this.now(),
        }
        await this.occurrences.put(occurrenceKey, record)
        return toDispatchResult(record)
      }
      const postVerify = this.checkAuthority(liveRule, record.targetKey, record.pinnedBindingRevision)
      if (!postVerify.ok) {
        record = {
          ...record,
          status: 'suppressed',
          reason: postVerify.reason,
          updatedAt: this.now(),
        }
        await this.occurrences.put(occurrenceKey, record)
        return toDispatchResult(record)
      }

      // Commit `uncertain` durably BEFORE calling the platform outbound transport so any mid-send crash holds with zero auto-replay.
      record = {
        ...record,
        status: 'uncertain',
        reason: 'send_in_flight',
        updatedAt: this.now(),
      }
      await this.occurrences.put(occurrenceKey, record)

      const formatted = formatScheduledDmMessage({
        title: record.title ?? rule.title,
        target: record.target,
        snapshotVersion: record.snapshotVersion,
        occurrenceAt: record.occurrenceAt,
        replyText: record.resultText ?? '',
      })
      try {
        const sent = await sink.sendPrivateDm({
          occurrenceKey,
          deliveryKey: record.deliveryKey,
          dispatchId: rule.dispatchId,
          chatId: record.dmChatId,
          recipientPersonKey: record.recipientPersonKey,
          recipientIdType: rule.recipient.family,
          recipientId: rule.recipient.value,
          text: formatted,
        })
        const confirmedMessageId = sent.messageId.length > 0
          ? sent.messageId
          : `sched-msg:${createHash('sha256').update(occurrenceKey).digest('hex').slice(0, 24)}`
        record = {
          ...record,
          status: 'sent',
          sentMessageId: sent.messageId,
          messageId: confirmedMessageId,
          reason: null,
          updatedAt: this.now(),
        }
        await this.occurrences.put(occurrenceKey, record)
      } catch (error: unknown) {
        if (error instanceof FeishuOutboundError) {
          record = {
            ...record,
            status: 'failed',
            reason: error.message,
            updatedAt: this.now(),
          }
          await this.occurrences.put(occurrenceKey, record)
        }
        // Ambiguous transport/timeout/crash errors intentionally keep `status: 'uncertain'` held without auto-replay.
      }
    }

    return toDispatchResult(record)
  }

  private checkAuthority(
    rule: ScheduledDispatchRule,
    targetKey: string,
    expectedRevision?: number | null,
  ): { readonly ok: true; readonly bindingRevision: number } | { readonly ok: false; readonly reason: string } {
    if (!this.executor.checkPersonGrant(rule.recipient)) {
      return { ok: false, reason: 'Project grant is absent or revoked for scheduled recipient' }
    }
    if (this.executor.isObservedGroupChat(rule.dmChatId)) {
      return { ok: false, reason: `Scheduled destination "${rule.dmChatId}" was observed as a group chat` }
    }
    const activeBinding = this.resolveBinding(rule.recipient)
    if (!activeBinding || activeBinding.status !== 'active') {
      return { ok: false, reason: 'Verified active private DM binding is absent or revoked for scheduled recipient' }
    }
    if (activeBinding.dmChatId !== rule.dmChatId) {
      return { ok: false, reason: 'Scheduled dmChatId does not match the recipient active private DM binding' }
    }
    if (!activeBinding.allowedTargets.includes(targetKey)) {
      return { ok: false, reason: `Private DM binding does not allow scheduled target "${targetKey}"` }
    }
    if (expectedRevision !== undefined && expectedRevision !== null && activeBinding.revision !== expectedRevision) {
      return { ok: false, reason: 'Private DM binding revision changed between admission and pre-send check' }
    }
    return { ok: true, bindingRevision: activeBinding.revision }
  }

  private resolveBinding(person: VerifiedPerson): PrivateDmBindingRecord | undefined {
    const key = encodePrivateDmBindingKey(person)
    const fromGroupDm = this.groupDm?.getBinding(person)
    if (fromGroupDm) return fromGroupDm
    return this.dmBindings.get(key)
  }

  private async persistTerminalWithoutRule(
    occurrenceKey: string,
    dispatchId: string,
    context: ScheduleOccurrenceDispatchContext,
  ): Promise<ScheduledOccurrenceRecord> {
    const existing = this.occurrences.get(occurrenceKey)
    if (existing) {
      if (existing.status === 'admitted' || existing.status === 'executed') {
        const suppressedExisting: ScheduledOccurrenceRecord = {
          ...existing,
          status: 'suppressed',
          reason: 'Scheduled dispatch rule is disabled or removed',
          updatedAt: this.now(),
        }
        await this.occurrences.put(occurrenceKey, suppressedExisting)
        return suppressedExisting
      }
      return existing
    }
    const timestamp = this.now()
    const suppressed: ScheduledOccurrenceRecord = {
      occurrenceKey,
      dispatchId,
      scheduleId: context.scheduleId,
      occurrenceAt: context.occurrenceAt,
      deliveryKey: `scheduled-disabled:${occurrenceKey}`,
      target: { kind: 'agent', assistantId: 'disabled' },
      targetKey: 'agent:disabled',
      recipientPersonKey: 'disabled',
      dmChatId: 'disabled',
      pinnedBindingRevision: null,
      snapshotVersion: null,
      taskId: null,
      sessionId: null,
      messageId: null,
      status: 'suppressed',
      resultText: null,
      sentMessageId: null,
      reason: 'Scheduled dispatch rule is disabled or removed',
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    await this.occurrences.put(occurrenceKey, suppressed)
    return suppressed
  }

  private async reconcilePrivateBindings(
    entries: readonly GroupToDmBindingEntry[],
    fallbackTargets: readonly string[],
  ): Promise<void> {
    if (fallbackTargets.length === 0) return
    const now = this.now()
    for (const entry of entries) {
      const key = encodePrivateDmBindingKey(entry.person)
      const existing = this.dmBindings.get(key)
      const desiredStatus: 'active' | 'revoked' = entry.revokedAt ? 'revoked' : 'active'
      const allowedTargets = normalizeBindingTargets(entry, fallbackTargets)
      if (!existing) {
        await this.dmBindings.put(key, {
          bindingKey: key,
          provider: 'feishu',
          appId: entry.person.appId,
          tenantId: entry.person.tenantId,
          personKey: personKey(entry.person),
          dmChatId: entry.dmChatId,
          allowedTargets,
          revision: 1,
          status: desiredStatus,
          updatedAt: now,
        })
        continue
      }
      const changed = existing.dmChatId !== entry.dmChatId
        || existing.status !== desiredStatus
        || existing.allowedTargets.length !== allowedTargets.length
        || existing.allowedTargets.some((target, index) => target !== allowedTargets[index])
      if (changed) {
        await this.dmBindings.put(key, {
          ...existing,
          dmChatId: entry.dmChatId,
          allowedTargets,
          status: desiredStatus,
          revision: existing.revision + 1,
          updatedAt: now,
        })
      }
    }
  }

  private async reconcileSchedules(): Promise<void> {
    const activeDispatchIds = new Set<string>()
    const now = this.now()
    for (const rule of this.config.rules) {
      activeDispatchIds.add(rule.dispatchId)
      const fingerprint = fingerprintRule(rule)
      const existingBinding = this.bindings.get(rule.dispatchId)
      if (existingBinding) {
        const existingSchedule = await this.scheduleService.view({ id: ScheduleId(existingBinding.scheduleId) })
        if (!('code' in existingSchedule)) {
          this.dispatchIdByScheduleId.set(existingBinding.scheduleId, rule.dispatchId)
          if (existingBinding.ruleFingerprint !== fingerprint || existingBinding.enabled !== rule.enabled) {
            await this.scheduleService.edit({
              id: ScheduleId(existingBinding.scheduleId),
              action: 'update',
              patch: {
                title: rule.title,
                prompt: rule.prompt,
                timing: rule.timing,
                active: rule.enabled,
              },
            })
            await this.bindings.put(rule.dispatchId, {
              ...existingBinding,
              ruleFingerprint: fingerprint,
              enabled: rule.enabled,
              updatedAt: now,
            })
          }
          continue
        }
      }
      const created = await this.scheduleService.create({
        title: rule.title,
        prompt: rule.prompt,
        timing: rule.timing,
        target: { kind: 'new' },
        dispatcherId: this.config.dispatcherId,
      })
      if (!rule.enabled) {
        await this.scheduleService.edit({
          id: created.id,
          action: 'update',
          patch: { active: false },
        })
      }
      this.dispatchIdByScheduleId.set(created.id, rule.dispatchId)
      await this.bindings.put(rule.dispatchId, {
        dispatchId: rule.dispatchId,
        scheduleId: created.id,
        ruleFingerprint: fingerprint,
        enabled: rule.enabled,
        updatedAt: now,
      })
    }

    // Pause previously reconciled schedules removed from config so orphaned recurring rules do not fire.
    for (const [dispatchId, binding] of this.bindings.entries()) {
      if (activeDispatchIds.has(dispatchId)) continue
      const existingSchedule = await this.scheduleService.view({ id: ScheduleId(binding.scheduleId) })
      if (!('code' in existingSchedule) && existingSchedule.status === 'active') {
        await this.scheduleService.edit({
          id: ScheduleId(binding.scheduleId),
          action: 'update',
          patch: { active: false },
        })
      }
      if (binding.enabled) {
        await this.bindings.put(dispatchId, { ...binding, enabled: false, updatedAt: now })
      }
    }
  }
}

function assertNever(value: never): never {
  throw new Error(`Unexpected scheduled occurrence status: ${JSON.stringify(value)}`)
}

function checkResumedOccurrenceCompatibility(
  record: ScheduledOccurrenceRecord,
  current: {
    readonly recipientPersonKey: string
    readonly dmChatId: string
    readonly targetKey: string
    readonly deliveryKey: string
    readonly title: string
    readonly prompt: string
    readonly operatorId: string
    readonly clientTimeZone: string
    readonly ruleFingerprint: string
  },
): string | undefined {
  if (
    record.recipientPersonKey !== current.recipientPersonKey
    || record.dmChatId !== current.dmChatId
    || record.targetKey !== current.targetKey
    || record.deliveryKey !== current.deliveryKey
  ) {
    return 'Scheduled rule recipient, DM chat, or target changed after occurrence admission'
  }
  if (
    (record.ruleFingerprint !== undefined && record.ruleFingerprint !== current.ruleFingerprint)
    || (record.title !== undefined && record.title !== current.title)
    || (record.prompt !== undefined && record.prompt !== current.prompt)
    || (record.operatorId !== undefined && record.operatorId !== current.operatorId)
    || (record.clientTimeZone !== undefined && record.clientTimeZone !== current.clientTimeZone)
  ) {
    return 'Scheduled rule inputs changed after occurrence admission'
  }
  return undefined
}

function realSessionIdOf(sessionId: string | null): SessionId | undefined {
  if (sessionId === null || sessionId.length === 0) return undefined
  if (sessionId.startsWith('scheduled-suppressed:') || sessionId.startsWith('scheduled-pending:')) {
    return undefined
  }
  return SessionId(sessionId)
}

function toDispatchResult(record: ScheduledOccurrenceRecord): ScheduleOccurrenceDispatchResult {
  const realSessionId = realSessionIdOf(record.sessionId)
  switch (record.status) {
    case 'sent': {
      const confirmedMessageId = record.sentMessageId ?? record.messageId
      if (confirmedMessageId === null || confirmedMessageId.length === 0 || realSessionId === undefined) {
        return {
          outcome: 'uncertain',
          reason: 'Confirmed scheduled occurrence is missing persisted message or session identity',
          ...(realSessionId !== undefined ? { targetSessionId: realSessionId } : {}),
        }
      }
      return {
        outcome: 'delivered',
        messageId: MessageId(confirmedMessageId),
        targetSessionId: realSessionId,
      }
    }
    case 'suppressed':
      return {
        outcome: 'suppressed',
        reason: record.reason ?? 'Scheduled occurrence suppressed',
        ...(realSessionId !== undefined ? { targetSessionId: realSessionId } : {}),
      }
    case 'uncertain':
      return {
        outcome: 'uncertain',
        reason: record.reason ?? 'Scheduled send confirmation uncertain',
        ...(realSessionId !== undefined ? { targetSessionId: realSessionId } : {}),
      }
    case 'failed':
      return {
        outcome: 'failed',
        reason: record.reason ?? 'Scheduled send failed',
        ...(realSessionId !== undefined ? { targetSessionId: realSessionId } : {}),
      }
    case 'admitted':
    case 'executed':
      return {
        outcome: 'uncertain',
        reason: `Scheduled occurrence settled in non-terminal state "${record.status}"`,
        ...(realSessionId !== undefined ? { targetSessionId: realSessionId } : {}),
      }
    default:
      return assertNever(record.status)
  }
}

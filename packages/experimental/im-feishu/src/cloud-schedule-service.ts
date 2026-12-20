/**
 * Tenant-owned lifecycle-managed cloud scheduler and uncertain-delivery reconciliation service
 * for published cloud employees, standing teams, and workflows.
 *
 * Persists schedule create, update, stop, stop conditions, and per-occurrence idempotency/delivery
 * records in a dedicated SQLite domain (`im_cloud_schedules`, schema v1), integrates with mounted
 * `@deepseek-ai/dsh-schedule`, re-verifies live recipient/revision grants before execution and
 * before outbound send, holds uncertain send losses without auto-replay, and distinguishes
 * platform acceptance from verified recipient receipt.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/cloud-schedule-service
 */

import { randomUUID } from 'node:crypto'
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
import { scheduledTimingSchema } from './scheduled-dispatch.ts'
import { cloudConversationChannelSchema } from './cloud-conversation-store.ts'

/** SQLite storage domain name for Phase C tenant-owned cloud schedules and occurrences. */
export const CLOUD_SCHEDULES_DOMAIN_NAME = 'im_cloud_schedules'

/** Monotonic schema version for `im_cloud_schedules`. */
export const CLOUD_SCHEDULES_SCHEMA_VERSION = 1

/** Dispatcher identifier registered with `@deepseek-ai/dsh-schedule` for published cloud schedules. */
export const CLOUD_SCHEDULE_DISPATCHER_ID = 'im-cloud-published-scheduled'

/** Validated recipient destination bound to one cloud schedule. */
export const cloudScheduleRecipientSchema = z.object({
  channel: cloudConversationChannelSchema,
  appId: z.string().trim().min(1).max(256),
  enterpriseId: z.string().trim().min(1).max(256),
  personKey: z.string().trim().min(1).max(512),
  memberId: z.string().trim().min(1).max(128).nullable().default(null),
  destinationChatId: z.string().trim().min(1).max(256),
  destinationType: z.enum(['p2p', 'group']).default('p2p'),
}).strict()

/** Bound schedule recipient. */
export type CloudScheduleRecipient = z.infer<typeof cloudScheduleRecipientSchema>

/** Declarative stop conditions evaluated before firing and after each run. */
export const cloudScheduleStopConditionSchema = z.object({
  maxRuns: z.number().int().positive().max(10_000).nullable().default(null),
  endAt: z.iso.datetime().nullable().default(null),
  stopOnFailure: z.boolean().default(false),
}).strict()

/** Declarative stop conditions for one cloud schedule. */
export type CloudScheduleStopCondition = z.infer<typeof cloudScheduleStopConditionSchema>

/** Lifecycle state of a tenant-owned cloud schedule. */
export const cloudScheduleStateSchema = z.enum(['active', 'paused', 'stopped', 'completed'])

/** One cloud schedule lifecycle state. */
export type CloudScheduleState = z.infer<typeof cloudScheduleStateSchema>

/** Durable cloud schedule definition stored in `im_cloud_schedules`. */
export const cloudScheduleRecordSchema = z.object({
  scheduleRuleId: z.uuid(),
  scheduleServiceId: z.string().min(1).nullable(),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  employeeId: z.string().min(1),
  title: z.string().min(1).max(120),
  prompt: z.string().min(1).max(8000),
  timing: scheduledTimingSchema,
  clientTimeZone: z.string().min(1).default('UTC'),
  recipient: cloudScheduleRecipientSchema,
  stopCondition: cloudScheduleStopConditionSchema,
  state: cloudScheduleStateSchema,
  runCount: z.number().int().nonnegative(),
  consecutiveFailures: z.number().int().nonnegative(),
  stopReason: z.string().max(512).nullable(),
  createdByMemberId: z.string().min(1),
  updatedByMemberId: z.string().min(1),
  stoppedByMemberId: z.string().min(1).nullable(),
  stoppedAt: z.iso.datetime().nullable(),
  lastOccurrenceAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
}).strict()

/** Persisted cloud schedule record. */
export type CloudScheduleRecord = z.infer<typeof cloudScheduleRecordSchema>

/** Execution status of one scheduled occurrence (strictly separate from delivery status). */
export const cloudScheduleExecutionStatusSchema = z.enum([
  'admitted',
  'completed',
  'failed',
  'skipped_stopped',
])

/** Outbound delivery status of one scheduled occurrence. */
export const cloudScheduleDeliveryStatusSchema = z.enum([
  'pending',
  'sending',
  'sent',
  'platform_accepted',
  'uncertain',
  'suppressed',
  'failed',
])

/** Durable receipt evidence distinguishing platform acceptance from verified recipient receipt. */
export const cloudScheduleReceiptKindSchema = z.enum([
  'none',
  'platform_message_id',
  'platform_accepted',
  'recipient_confirmed',
])

/** Durable occurrence record guaranteeing single delivery and holding uncertain sends without auto-replay. */
export const cloudScheduleOccurrenceRecordSchema = z.object({
  occurrenceKey: z.string().min(1),
  scheduleRuleId: z.uuid(),
  scheduleServiceId: z.string().min(1).nullable(),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  employeeId: z.string().min(1),
  occurrenceAt: z.string().min(1),
  deliveryKey: z.string().min(1),
  taskId: z.string().min(1).nullable(),
  sessionId: z.string().min(1).nullable(),
  revisionId: z.string().min(1).nullable(),
  generation: z.number().int().nonnegative().nullable(),
  executionStatus: cloudScheduleExecutionStatusSchema,
  deliveryStatus: cloudScheduleDeliveryStatusSchema,
  deliveryChannel: cloudConversationChannelSchema,
  deliveryReceiptKind: cloudScheduleReceiptKindSchema,
  sentMessageId: z.string().min(1).nullable(),
  sendStartedAt: z.iso.datetime().nullable().default(null),
  recipientConfirmedAt: z.iso.datetime().nullable(),
  resultText: z.string().nullable(),
  reason: z.string().max(1024).nullable(),
  reconciliationAction: z.enum(['confirm_delivered', 'mark_failed', 'confirm_recipient_receipt']).nullable(),
  reconciliationNote: z.string().max(512).nullable(),
  reconciledByMemberId: z.string().min(1).nullable(),
  reconciledAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
}).strict()

/** Persisted scheduled occurrence record. */
export type CloudScheduleOccurrenceRecord = z.infer<typeof cloudScheduleOccurrenceRecordSchema>

/** Versioned SQLite domain specification for `im_cloud_schedules`. */
export const cloudSchedulesDomainSpec = defineDomain({
  name: CLOUD_SCHEDULES_DOMAIN_NAME,
  version: CLOUD_SCHEDULES_SCHEMA_VERSION,
  tables: {
    schedules: domainTable<string, CloudScheduleRecord>(cloudScheduleRecordSchema),
    occurrences: domainTable<string, CloudScheduleOccurrenceRecord>(cloudScheduleOccurrenceRecordSchema),
  },
})

/** Input schema for creating a tenant-owned cloud schedule. */
export const createCloudScheduleInputSchema = z.object({
  projectCode: z.string().trim().min(1).max(128),
  employeeId: z.string().trim().min(1).max(128).optional(),
  title: z.string().trim().min(1).max(120),
  prompt: z.string().trim().min(1).max(8000),
  timing: scheduledTimingSchema,
  clientTimeZone: z.string().trim().min(1).max(128).default('UTC'),
  recipient: cloudScheduleRecipientSchema,
  stopCondition: cloudScheduleStopConditionSchema.default({ maxRuns: null, endAt: null, stopOnFailure: false }),
}).strict()

/** Input for creating a cloud schedule. */
export type CreateCloudScheduleInput = z.input<typeof createCloudScheduleInputSchema>

/** Input schema for modifying an existing cloud schedule. */
export const updateCloudScheduleInputSchema = z.object({
  scheduleRuleId: z.uuid(),
  title: z.string().trim().min(1).max(120).optional(),
  prompt: z.string().trim().min(1).max(8000).optional(),
  timing: scheduledTimingSchema.optional(),
  clientTimeZone: z.string().trim().min(1).max(128).optional(),
  recipient: cloudScheduleRecipientSchema.optional(),
  stopCondition: cloudScheduleStopConditionSchema.optional(),
  state: z.enum(['active', 'paused']).optional(),
}).strict()

/** Input for updating a cloud schedule. */
export type UpdateCloudScheduleInput = z.input<typeof updateCloudScheduleInputSchema>

/** Input schema for reconciling an uncertain or platform-accepted occurrence. */
export const reconcileCloudScheduleOccurrenceInputSchema = z.object({
  occurrenceKey: z.string().trim().min(1).max(256),
  action: z.enum(['confirm_delivered', 'mark_failed', 'confirm_recipient_receipt']),
  note: z.string().trim().max(512).optional(),
}).strict()

/** Input for operator reconciliation of a scheduled occurrence. */
export type ReconcileCloudScheduleOccurrenceInput = z.infer<typeof reconcileCloudScheduleOccurrenceInputSchema>

/** Closed error codes raised by {@link CloudScheduleService}. */
export type CloudScheduleErrorCode =
  | 'SCHEDULER_UNAVAILABLE'
  | 'SCHEDULE_NOT_FOUND'
  | 'OCCURRENCE_NOT_FOUND'
  | 'SCHEDULE_ALREADY_STOPPED'
  | 'SCHEDULE_EXECUTION_PENDING'
  | 'INVALID_RECONCILIATION_STATE'
  | 'RECIPIENT_NOT_AUTHORIZED'
  | 'PROJECT_NOT_AUTHORIZED'
  | 'INVALID_SCHEDULE_INPUT'

/** Typed error with HTTP status code raised by {@link CloudScheduleService}. */
export class CloudScheduleError extends Error {
  /**
   * @param code - Closed schedule error code.
   * @param statusCode - HTTP status code for TLS admin responses.
   * @param message - Safe diagnostic message.
   */
  constructor(
    readonly code: CloudScheduleErrorCode,
    readonly statusCode: number,
    message: string,
  ) {
    super(message)
    this.name = 'CloudScheduleError'
  }
}

/** Outbound send outcome distinguishing Feishu message ID, DingTalk platform acceptance, uncertain loss, and definite failure. */
export type CloudScheduleOutboundOutcome =
  | { readonly kind: 'sent'; readonly messageId: string }
  | { readonly kind: 'platform_accepted'; readonly processQueryKey: string | null }
  | { readonly kind: 'uncertain'; readonly error: string }
  | { readonly kind: 'definite_failure'; readonly error: string }

/** Live authorization, execution, and outbound delivery hooks injected by the resident runtime. */
export interface CloudScheduleRuntimeHooks {
  readonly tenantId: string
  readonly isProjectAuthorized: (projectCode: string) => boolean
  readonly activeEmployeeId: () => string | null
  readonly checkRecipientLiveAuthorization: (
    schedule: CloudScheduleRecord,
  ) => { readonly allowed: true; readonly revisionId: string; readonly generation: number }
    | { readonly allowed: false; readonly reason: string }
  readonly executeScheduledRun: (input: {
    readonly schedule: CloudScheduleRecord
    readonly occurrenceKey: string
    readonly deliveryKey: string
    readonly occurrenceAt: string
    readonly revisionId: string
    readonly generation: number
  }) => Promise<{
    readonly taskId: string
    readonly sessionId: string
    readonly replyText: string
  }>
  readonly verifyScheduledDelivery?: ((input: {
    readonly schedule: CloudScheduleRecord
    readonly occurrence: CloudScheduleOccurrenceRecord
  }) => Promise<{ readonly allowed: true } | { readonly allowed: false; readonly reason: string }>) | undefined
  readonly sendOutboundMessage: (input: {
    readonly schedule: CloudScheduleRecord
    readonly occurrence: CloudScheduleOccurrenceRecord
    readonly text: string
  }) => Promise<CloudScheduleOutboundOutcome>
  readonly onOccurrenceUpdated?: ((occurrence: CloudScheduleOccurrenceRecord) => Promise<void> | void) | undefined
}

function canonicalizeOccurrenceAt(occurrenceAt: string): string {
  const parsed = Date.parse(occurrenceAt)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : occurrenceAt
}

/**
 * Compute the canonical idempotent occurrence key for one cloud schedule firing.
 *
 * @param scheduleRuleId - Durable schedule rule UUID.
 * @param occurrenceAt - Canonical ISO timestamp of the firing.
 * @param manual - Whether triggered manually rather than by timer.
 * @returns Stable occurrence key preventing duplicate execution or delivery.
 */
export function encodeCloudScheduleOccurrenceKey(
  scheduleRuleId: string,
  occurrenceAt: string,
  manual: boolean,
): string {
  const canonicalAt = canonicalizeOccurrenceAt(occurrenceAt)
  return manual
    ? `cloud-sched-manual:${scheduleRuleId}:${canonicalAt}`
    : `cloud-sched:${scheduleRuleId}:${canonicalAt}`
}

function formatCloudScheduledBody(schedule: CloudScheduleRecord, occurrenceAt: string, replyText: string): string {
  return [
    `[定时任务] ${schedule.title}`,
    `触发时间：${occurrenceAt}`,
    '',
    replyText,
  ].join('\n')
}

/**
 * Sole-writer lifecycle-managed cloud scheduler bound to `@deepseek-ai/dsh-schedule`.
 */
export class CloudScheduleService {
  private readonly schedules: KvTable<string, CloudScheduleRecord>
  private readonly occurrences: KvTable<string, CloudScheduleOccurrenceRecord>
  private readonly ruleIdByServiceId = new Map<string, string>()
  private readonly inFlight = new Map<string, Promise<CloudScheduleOccurrenceRecord>>()
  private readonly ruleChains = new Map<string, Promise<unknown>>()
  private readonly activeExecutionsByRuleId = new Map<string, Set<string>>()
  private readonly activeSchedulerDispatchCountByServiceId = new Map<string, number>()
  private readonly lastHandledOccurrenceKeyByRuleId = new Map<string, string>()
  private unregisterDispatcher: (() => void) | undefined
  private closing = false
  private readonly now: () => Date

  /**
   * @param domain - Open `im_cloud_schedules` storage domain under the tenant writer lease.
   * @param scheduleService - Mounted `@deepseek-ai/dsh-schedule` service (optional; when absent scheduling reports unqualified).
   * @param hooks - Runtime authorization, execution, and outbound dispatch hooks.
   * @param options - Optional deterministic clock for tests.
   */
  constructor(
    domain: Domain<typeof cloudSchedulesDomainSpec>,
    private readonly scheduleService: ScheduleService | undefined,
    private readonly hooks: CloudScheduleRuntimeHooks,
    options: { readonly now?: (() => Date) | undefined } = {},
  ) {
    this.schedules = domain.table('schedules')
    this.occurrences = domain.table('occurrences')
    this.now = options.now ?? (() => new Date())
  }

  /**
   * Whether the underlying `@deepseek-ai/dsh-schedule` service is mounted and attached.
   *
   * @returns `true` when `scheduleService` is attached.
   */
  isMounted(): boolean {
    return this.scheduleService !== undefined
  }

  /**
   * Whether the dispatcher is mounted and actively registered for occurrence execution.
   *
   * @returns `true` when the service is mounted and the dispatcher is registered.
   */
  isQualified(): boolean {
    return this.scheduleService !== undefined && this.unregisterDispatcher !== undefined
  }

  /**
   * Register the occurrence dispatcher, reconcile all persisted schedules with `ScheduleService`,
   * and settle any occurrence whose execution completed before a crash without duplicating execution
   * or auto-replaying uncertain sends.
   */
  async reconcileStartup(): Promise<void> {
    // Always settle any in-flight 'sending' occurrences conservatively to 'uncertain' on startup
    // (even if the scheduler is currently unmounted) so an interrupted non-idempotent send never replays.
    for (const [, occurrence] of this.occurrences.entries()) {
      if (
        occurrence.deliveryStatus === 'sending'
        || (occurrence.executionStatus === 'completed' && occurrence.deliveryStatus === 'pending' && occurrence.sendStartedAt !== null)
      ) {
        const uncertain: CloudScheduleOccurrenceRecord = {
          ...occurrence,
          deliveryStatus: 'uncertain',
          reason: 'Process restarted while scheduled outbound delivery was in flight; manual reconciliation required',
          updatedAt: this.now().toISOString(),
        }
        await this.occurrences.put(uncertain.occurrenceKey, uncertain)
        await this.hooks.onOccurrenceUpdated?.(uncertain)
      }
    }

    // Reconcile durable rule accounting from persisted terminal occurrences BEFORE checking
    // ScheduleService mount status, pre-send delivery, or registering timers so any partial
    // write (terminal occurrence persisted before schedule update) recovers idempotently.
    for (const [scheduleRuleId] of this.schedules.entries()) {
      await this.withRuleLock(scheduleRuleId, () => this.reconcileRuleAccountingLocked(scheduleRuleId))
    }

    if (this.scheduleService === undefined) return
    this.unregisterDispatcher?.()
    this.unregisterDispatcher = undefined

    const nowMs = this.now().getTime()
    const nowIso = new Date(nowMs).toISOString()

    for (const [, schedule] of this.schedules.entries()) {
      let current = schedule
      // Evaluate persisted stop conditions on startup so expired or exhausted schedules never fire after restart.
      if (current.state === 'active') {
        const stopReason = this.evaluateStopConditionReason(current, nowMs)
        if (stopReason !== null) {
          current = {
            ...current,
            state: 'completed',
            stopReason,
            stoppedAt: nowIso,
            updatedAt: nowIso,
          }
          await this.schedules.put(current.scheduleRuleId, current)
        }
      }

      if (current.scheduleServiceId !== null) {
        const existing = await this.scheduleService.view({ id: ScheduleId(current.scheduleServiceId) })
        if (!('code' in existing)) {
          this.ruleIdByServiceId.set(current.scheduleServiceId, current.scheduleRuleId)
          const shouldBeActive = current.state === 'active'
          if ((existing.status === 'active') !== shouldBeActive) {
            await this.scheduleService.edit({
              id: ScheduleId(current.scheduleServiceId),
              action: 'update',
              patch: { active: shouldBeActive },
            })
          }
          continue
        }
      }

      if (current.state === 'active') {
        const created = await this.scheduleService.create({
          title: current.title,
          prompt: current.prompt,
          timing: current.timing,
          target: { kind: 'new' },
          dispatcherId: CLOUD_SCHEDULE_DISPATCHER_ID,
        })
        this.ruleIdByServiceId.set(created.id, current.scheduleRuleId)
        await this.schedules.put(current.scheduleRuleId, {
          ...current,
          scheduleServiceId: created.id,
          updatedAt: nowIso,
        })
      }
    }

    // Deliver only genuinely pre-send completed occurrences (sendStartedAt === null) after startup
    // before registering the occurrence dispatcher so any completion deactivates the underlying task
    // before due timers wake.
    for (const [, occurrence] of this.occurrences.entries()) {
      if (occurrence.executionStatus === 'completed' && occurrence.deliveryStatus === 'pending' && occurrence.sendStartedAt === null) {
        const schedule = this.schedules.get(occurrence.scheduleRuleId)
        if (!schedule) continue
        await this.runExclusiveOccurrence(
          occurrence.occurrenceKey,
          () => this.deliverCompletedOccurrence(schedule, occurrence),
        )
      }
    }

    this.unregisterDispatcher = this.scheduleService.registerOccurrenceDispatcher(
      CLOUD_SCHEDULE_DISPATCHER_ID,
      (context, signal) => this.handleOccurrence(context, signal),
    )
  }

  /**
   * Detach the dispatcher cleanly on runtime teardown and wait for any active occurrence claims to settle.
   */
  async close(): Promise<void> {
    this.closing = true
    this.unregisterDispatcher?.()
    this.unregisterDispatcher = undefined
    if (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight.values()])
    }
    if (this.ruleChains.size > 0) {
      await Promise.allSettled([...this.ruleChains.values()])
    }
  }

  /**
   * Create and persist a new tenant-owned cloud schedule bound to a recipient and stop conditions.
   *
   * @param rawInput - Unvalidated create request.
   * @param actorMemberId - Authenticated administrator member ID.
   * @returns Persisted schedule record.
   */
  async createSchedule(rawInput: CreateCloudScheduleInput, actorMemberId: string): Promise<CloudScheduleRecord> {
    if (!this.scheduleService) {
      throw new CloudScheduleError('SCHEDULER_UNAVAILABLE', 503, 'Scheduler service is not mounted on this Linux runtime')
    }
    const parsed = createCloudScheduleInputSchema.safeParse(rawInput)
    if (!parsed.success) {
      throw new CloudScheduleError('INVALID_SCHEDULE_INPUT', 400, parsed.error.issues[0]?.message ?? 'Invalid schedule input')
    }
    const input = parsed.data
    if (!this.hooks.isProjectAuthorized(input.projectCode)) {
      throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, `Project '${input.projectCode}' is not authorized on this tenant`)
    }
    const employeeId = input.employeeId ?? this.hooks.activeEmployeeId()
    if (!employeeId) {
      throw new CloudScheduleError('INVALID_SCHEDULE_INPUT', 400, 'No active published employee is available for this schedule')
    }
    const nowIso = this.now().toISOString()
    const scheduleRuleId = randomUUID()
    const draft: CloudScheduleRecord = {
      scheduleRuleId,
      scheduleServiceId: null,
      tenantId: this.hooks.tenantId,
      projectCode: input.projectCode,
      employeeId,
      title: input.title,
      prompt: input.prompt,
      timing: input.timing,
      clientTimeZone: input.clientTimeZone,
      recipient: input.recipient,
      stopCondition: input.stopCondition,
      state: 'active',
      runCount: 0,
      consecutiveFailures: 0,
      stopReason: null,
      createdByMemberId: actorMemberId,
      updatedByMemberId: actorMemberId,
      stoppedByMemberId: null,
      stoppedAt: null,
      lastOccurrenceAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    const auth = this.hooks.checkRecipientLiveAuthorization(draft)
    if (!auth.allowed) {
      throw new CloudScheduleError('RECIPIENT_NOT_AUTHORIZED', 403, auth.reason)
    }
    const created = await this.scheduleService.create({
      title: draft.title,
      prompt: draft.prompt,
      timing: draft.timing,
      target: { kind: 'new' },
      dispatcherId: CLOUD_SCHEDULE_DISPATCHER_ID,
    })
    const record: CloudScheduleRecord = {
      ...draft,
      scheduleServiceId: created.id,
    }
    this.ruleIdByServiceId.set(created.id, record.scheduleRuleId)
    await this.schedules.put(record.scheduleRuleId, record)
    return record
  }

  /**
   * Modify an existing cloud schedule's timing, prompt, recipient, stop conditions, or active/paused state.
   * Stopped or completed schedules cannot be silently reactivated through update.
   *
   * @param rawInput - Unvalidated update request.
   * @param actorMemberId - Authenticated administrator member ID.
   * @returns Updated durable schedule record.
   */
  async updateSchedule(rawInput: UpdateCloudScheduleInput, actorMemberId: string): Promise<CloudScheduleRecord> {
    if (!this.scheduleService) {
      throw new CloudScheduleError('SCHEDULER_UNAVAILABLE', 503, 'Scheduler service is not mounted on this Linux runtime')
    }
    const parsed = updateCloudScheduleInputSchema.safeParse(rawInput)
    if (!parsed.success) {
      throw new CloudScheduleError('INVALID_SCHEDULE_INPUT', 400, parsed.error.issues[0]?.message ?? 'Invalid schedule update')
    }
    const input = parsed.data
    const storedExisting = this.schedules.get(input.scheduleRuleId)
    if (!storedExisting) {
      throw new CloudScheduleError('SCHEDULE_NOT_FOUND', 404, `Schedule '${input.scheduleRuleId}' was not found`)
    }
    const existing = this.projectScheduleRecord(storedExisting).record
    if (existing.state === 'stopped' || existing.state === 'completed') {
      const healed = await this.withRuleLock(input.scheduleRuleId, () => this.reconcileRuleAccountingLocked(input.scheduleRuleId))
      await this.deactivateInScheduleService(healed.deactivateServiceId)
      throw new CloudScheduleError('SCHEDULE_ALREADY_STOPPED', 409, `Schedule '${existing.scheduleRuleId}' is already ${existing.state}`)
    }
    const nowIso = this.now().toISOString()
    const next: CloudScheduleRecord = {
      ...existing,
      title: input.title ?? existing.title,
      prompt: input.prompt ?? existing.prompt,
      timing: input.timing ?? existing.timing,
      clientTimeZone: input.clientTimeZone ?? existing.clientTimeZone,
      recipient: input.recipient ?? existing.recipient,
      stopCondition: input.stopCondition ?? existing.stopCondition,
      state: input.state ?? existing.state,
      updatedByMemberId: actorMemberId,
      updatedAt: nowIso,
    }
    if (next.state === 'active') {
      const auth = this.hooks.checkRecipientLiveAuthorization(next)
      if (!auth.allowed) {
        throw new CloudScheduleError('RECIPIENT_NOT_AUTHORIZED', 403, auth.reason)
      }
    }
    if (existing.scheduleServiceId !== null) {
      await this.scheduleService.edit({
        id: ScheduleId(existing.scheduleServiceId),
        action: 'update',
        patch: {
          title: next.title,
          prompt: next.prompt,
          timing: next.timing,
          active: next.state === 'active',
        },
      })
    }
    const merged = await this.withRuleLock(input.scheduleRuleId, async () => {
      const reconciled = await this.reconcileRuleAccountingLocked(input.scheduleRuleId)
      const latest = reconciled.schedule
      if (!latest) {
        throw new CloudScheduleError('SCHEDULE_NOT_FOUND', 404, `Schedule '${input.scheduleRuleId}' was not found`)
      }
      if (latest.state === 'stopped' || latest.state === 'completed') {
        return {
          status: 'already_stopped' as const,
          latest,
        }
      }
      const updated: CloudScheduleRecord = {
        ...latest,
        title: input.title ?? latest.title,
        prompt: input.prompt ?? latest.prompt,
        timing: input.timing ?? latest.timing,
        clientTimeZone: input.clientTimeZone ?? latest.clientTimeZone,
        recipient: input.recipient ?? latest.recipient,
        stopCondition: input.stopCondition ?? latest.stopCondition,
        state: input.state ?? latest.state,
        updatedByMemberId: actorMemberId,
        updatedAt: this.now().toISOString(),
      }
      await this.schedules.put(updated.scheduleRuleId, updated)
      return {
        status: 'updated' as const,
        updated,
      }
    })
    if (merged.status === 'already_stopped') {
      await this.deactivateInScheduleService(merged.latest.scheduleServiceId)
      throw new CloudScheduleError(
        'SCHEDULE_ALREADY_STOPPED',
        409,
        `Schedule '${merged.latest.scheduleRuleId}' is already ${merged.latest.state}`,
      )
    }
    return merged.updated
  }

  /**
   * Permanently stop a cloud schedule, persisting the stop state before deactivating `ScheduleService`
   * so no further executions or deliveries occur even after a restart.
   *
   * @param scheduleRuleId - Schedule UUID.
   * @param actorMemberId - Authenticated administrator member ID.
   * @param reason - Optional stop reason recorded in tenant state.
   * @returns Updated stopped schedule record.
   */
  async stopSchedule(scheduleRuleId: string, actorMemberId: string, reason?: string): Promise<CloudScheduleRecord> {
    const stopped = await this.withRuleLock(scheduleRuleId, async () => {
      const stored = this.schedules.get(scheduleRuleId)
      if (!stored) {
        throw new CloudScheduleError('SCHEDULE_NOT_FOUND', 404, `Schedule '${scheduleRuleId}' was not found`)
      }
      const existing = this.projectScheduleRecord(stored).record
      const nowIso = this.now().toISOString()
      const record: CloudScheduleRecord = {
        ...existing,
        state: 'stopped',
        stopReason: reason?.trim() || 'Stopped by administrator',
        stoppedByMemberId: actorMemberId,
        stoppedAt: existing.stoppedAt ?? nowIso,
        updatedByMemberId: actorMemberId,
        updatedAt: nowIso,
      }
      await this.schedules.put(record.scheduleRuleId, record)
      return record
    })
    await this.deactivateInScheduleService(stopped.scheduleServiceId)
    return stopped
  }

  /**
   * Manually trigger an occurrence for an active schedule (useful for verified admin tests and fixtures).
   *
   * @param scheduleRuleId - Schedule UUID.
   * @param occurrenceAtOverride - Optional canonical ISO timestamp for deterministic idempotency tests.
   * @returns Persisted occurrence record after execution and delivery or hold.
   */
  async triggerNow(scheduleRuleId: string, occurrenceAtOverride?: string): Promise<CloudScheduleOccurrenceRecord> {
    const schedule = this.schedules.get(scheduleRuleId)
    if (!schedule) {
      throw new CloudScheduleError('SCHEDULE_NOT_FOUND', 404, `Schedule '${scheduleRuleId}' was not found`)
    }
    if (schedule.scheduleServiceId && occurrenceAtOverride === undefined && this.scheduleService !== undefined) {
      const runResult = await this.scheduleService.run({ id: ScheduleId(schedule.scheduleServiceId) })
      if (!('code' in runResult)) {
        const handledKey = this.lastHandledOccurrenceKeyByRuleId.get(scheduleRuleId)
        const handled = handledKey !== undefined ? this.occurrences.get(handledKey) : undefined
        if (handled) return handled
        const latest = this.listOccurrences({ scheduleRuleId })[0]
        if (latest) return latest
      } else if (runResult.code === 'schedule_execution_pending') {
        throw new CloudScheduleError('SCHEDULE_EXECUTION_PENDING', 409, `Schedule '${scheduleRuleId}' already has an active run`)
      }
    }
    const occurrenceAt = canonicalizeOccurrenceAt(occurrenceAtOverride ?? this.now().toISOString())
    const occurrenceKey = encodeCloudScheduleOccurrenceKey(scheduleRuleId, occurrenceAt, true)
    return this.runExclusiveOccurrence(
      occurrenceKey,
      () => this.processOccurrence(schedule, {
        occurrenceAt,
        manual: true,
      }, occurrenceKey),
    )
  }

  /**
   * Explicitly reconcile an `uncertain` occurrence (or independently confirm recipient receipt on
   * a `platform_accepted` / `sent` occurrence). Uncertain deliveries are never auto-replayed.
   *
   * @param rawInput - Occurrence key, reconciliation action, and optional operator note.
   * @param actorMemberId - Authenticated administrator member ID.
   * @returns Updated occurrence record and refreshed schedule record.
   */
  async reconcileOccurrence(
    rawInput: ReconcileCloudScheduleOccurrenceInput,
    actorMemberId: string,
  ): Promise<{
    readonly occurrence: CloudScheduleOccurrenceRecord
    readonly schedule: CloudScheduleRecord | null
  }> {
    const parsed = reconcileCloudScheduleOccurrenceInputSchema.safeParse(rawInput)
    if (!parsed.success) {
      throw new CloudScheduleError('INVALID_SCHEDULE_INPUT', 400, parsed.error.issues[0]?.message ?? 'Invalid reconciliation input')
    }
    const input = parsed.data
    const initialExisting = this.occurrences.get(input.occurrenceKey)
    if (!initialExisting) {
      throw new CloudScheduleError('OCCURRENCE_NOT_FOUND', 404, `Occurrence '${input.occurrenceKey}' was not found`)
    }
    if (this.inFlight.has(initialExisting.occurrenceKey)) {
      throw new CloudScheduleError(
        'INVALID_RECONCILIATION_STATE',
        409,
        `Occurrence '${initialExisting.occurrenceKey}' is currently in flight and cannot be reconciled yet`,
      )
    }
    const settled = await this.withRuleLock(initialExisting.scheduleRuleId, async () => {
      await this.reconcileRuleAccountingLocked(initialExisting.scheduleRuleId)
      const existing = this.occurrences.get(input.occurrenceKey)
      if (!existing) {
        throw new CloudScheduleError('OCCURRENCE_NOT_FOUND', 404, `Occurrence '${input.occurrenceKey}' was not found`)
      }
      if (this.inFlight.has(existing.occurrenceKey)) {
        throw new CloudScheduleError(
          'INVALID_RECONCILIATION_STATE',
          409,
          `Occurrence '${existing.occurrenceKey}' is currently in flight and cannot be reconciled yet`,
        )
      }
      if (input.action === 'confirm_recipient_receipt') {
        if (existing.deliveryStatus !== 'sent' && existing.deliveryStatus !== 'platform_accepted') {
          throw new CloudScheduleError(
            'INVALID_RECONCILIATION_STATE',
            409,
            `Cannot confirm recipient receipt while deliveryStatus is '${existing.deliveryStatus}'`,
          )
        }
        const nowIso = this.now().toISOString()
        const updated: CloudScheduleOccurrenceRecord = {
          ...existing,
          deliveryStatus: 'sent',
          deliveryReceiptKind: 'recipient_confirmed',
          recipientConfirmedAt: nowIso,
          reconciliationAction: 'confirm_recipient_receipt',
          reconciliationNote: input.note ?? null,
          reconciledByMemberId: actorMemberId,
          reconciledAt: nowIso,
          updatedAt: nowIso,
        }
        await this.occurrences.put(updated.occurrenceKey, updated)
        const reconciled = await this.reconcileRuleAccountingLocked(existing.scheduleRuleId)
        return {
          occurrence: updated,
          schedule: reconciled.schedule,
          deactivateServiceId: reconciled.deactivateServiceId,
        }
      }

      if (existing.deliveryStatus !== 'uncertain') {
        throw new CloudScheduleError(
          'INVALID_RECONCILIATION_STATE',
          409,
          `Occurrence '${existing.occurrenceKey}' is '${existing.deliveryStatus}', not 'uncertain'`,
        )
      }
      const settledAt = this.nextMonotonicSettledAt(existing.scheduleRuleId)
      if (input.action === 'confirm_delivered') {
        const updated: CloudScheduleOccurrenceRecord = {
          ...existing,
          deliveryStatus: 'sent',
          deliveryReceiptKind: 'recipient_confirmed',
          recipientConfirmedAt: settledAt,
          reconciliationAction: 'confirm_delivered',
          reconciliationNote: input.note ?? null,
          reconciledByMemberId: actorMemberId,
          reconciledAt: settledAt,
          updatedAt: settledAt,
        }
        await this.occurrences.put(updated.occurrenceKey, updated)
        const counted = await this.reconcileRuleAccountingLocked(existing.scheduleRuleId)
        return {
          occurrence: updated,
          schedule: counted.schedule,
          deactivateServiceId: counted.deactivateServiceId,
        }
      }
      const updated: CloudScheduleOccurrenceRecord = {
        ...existing,
        deliveryStatus: 'failed',
        reconciliationAction: 'mark_failed',
        reconciliationNote: input.note ?? null,
        reconciledByMemberId: actorMemberId,
        reconciledAt: settledAt,
        updatedAt: settledAt,
      }
      await this.occurrences.put(updated.occurrenceKey, updated)
      const failed = await this.reconcileRuleAccountingLocked(existing.scheduleRuleId)
      return {
        occurrence: updated,
        schedule: failed.schedule,
        deactivateServiceId: failed.deactivateServiceId,
      }
    })
    await this.hooks.onOccurrenceUpdated?.(settled.occurrence)
    await this.deactivateInScheduleService(settled.deactivateServiceId)
    return { occurrence: settled.occurrence, schedule: settled.schedule }
  }

  /**
   * List durable cloud schedules filtered by project or state.
   *
   * @param filter - Optional project, allowedProjects, or state filter.
   * @returns Matching schedules ordered newest first.
   */
  listSchedules(filter: {
    readonly projectCode?: string | undefined
    readonly state?: CloudScheduleState | undefined
    readonly allowedProjects?: readonly string[] | undefined
  } = {}): readonly CloudScheduleRecord[] {
    const allowedSet = filter.allowedProjects ? new Set(filter.allowedProjects) : undefined
    return [...this.schedules.entries()]
      .map(([, record]) => this.projectScheduleRecord(record).record)
      .filter((record) => {
        if (filter.projectCode !== undefined && record.projectCode !== filter.projectCode) return false
        if (filter.state !== undefined && record.state !== filter.state) return false
        if (allowedSet !== undefined && !allowedSet.has(record.projectCode)) return false
        return true
      })
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  }

  /**
   * Read one durable cloud schedule and its recent occurrences.
   *
   * @param scheduleRuleId - Schedule UUID.
   * @returns Schedule record and occurrences, or undefined if not found.
   */
  getSchedule(scheduleRuleId: string): {
    readonly schedule: CloudScheduleRecord
    readonly occurrences: readonly CloudScheduleOccurrenceRecord[]
  } | undefined {
    const stored = this.schedules.get(scheduleRuleId)
    if (!stored) return undefined
    return {
      schedule: this.projectScheduleRecord(stored).record,
      occurrences: this.listOccurrences({ scheduleRuleId }),
    }
  }

  /**
   * List durable scheduled occurrences filtered by schedule, project, or delivery status.
   *
   * @param filter - Optional filtering criteria.
   * @returns Matching occurrences ordered newest first.
   */
  listOccurrences(filter: {
    readonly scheduleRuleId?: string | undefined
    readonly projectCode?: string | undefined
    readonly deliveryStatus?: CloudScheduleOccurrenceRecord['deliveryStatus'] | undefined
    readonly allowedProjects?: readonly string[] | undefined
  } = {}): readonly CloudScheduleOccurrenceRecord[] {
    const allowedSet = filter.allowedProjects ? new Set(filter.allowedProjects) : undefined
    return [...this.occurrences.entries()]
      .map(([, record]) => record)
      .filter((record) => {
        if (filter.scheduleRuleId !== undefined && record.scheduleRuleId !== filter.scheduleRuleId) return false
        if (filter.projectCode !== undefined && record.projectCode !== filter.projectCode) return false
        if (filter.deliveryStatus !== undefined && record.deliveryStatus !== filter.deliveryStatus) return false
        if (allowedSet !== undefined && !allowedSet.has(record.projectCode)) return false
        return true
      })
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  }

  /**
   * Handle one occurrence dispatched by `@deepseek-ai/dsh-schedule`.
   * Guaranteed idempotent per `occurrenceKey` across retries and restarts.
   *
   * @param context - Occurrence context from `ScheduleService`.
   * @param signal - Optional abort signal.
   * @returns Settlement result reported back to `ScheduleService`.
   */
  async handleOccurrence(
    context: ScheduleOccurrenceDispatchContext,
    signal?: AbortSignal,
  ): Promise<ScheduleOccurrenceDispatchResult> {
    signal?.throwIfAborted()
    const scheduleRuleId = this.ruleIdByServiceId.get(context.scheduleId)
    if (scheduleRuleId === undefined) {
      return { outcome: 'suppressed', reason: `No cloud schedule bound to '${context.scheduleId}'`, nextStatus: 'ended' }
    }
    const schedule = this.schedules.get(scheduleRuleId)
    if (!schedule) {
      return { outcome: 'suppressed', reason: `Cloud schedule '${scheduleRuleId}' was removed`, nextStatus: 'ended' }
    }
    const occurrenceAt = canonicalizeOccurrenceAt(context.occurrenceAt)
    const occurrenceKey = encodeCloudScheduleOccurrenceKey(scheduleRuleId, occurrenceAt, context.manual)
    const prevCount = this.activeSchedulerDispatchCountByServiceId.get(context.scheduleId) ?? 0
    this.activeSchedulerDispatchCountByServiceId.set(context.scheduleId, prevCount + 1)
    try {
      const settled = await this.runExclusiveOccurrence(
        occurrenceKey,
        () => this.processOccurrence(schedule, { occurrenceAt, manual: context.manual }, occurrenceKey),
      )
      this.lastHandledOccurrenceKeyByRuleId.set(scheduleRuleId, settled.occurrenceKey)
      const storedLive = this.schedules.get(scheduleRuleId)
      const liveState = storedLive ? this.projectScheduleRecord(storedLive).record.state : schedule.state
      return toScheduleServiceOutcome(settled, liveState)
    } finally {
      const currentCount = this.activeSchedulerDispatchCountByServiceId.get(context.scheduleId) ?? 1
      if (currentCount <= 1) this.activeSchedulerDispatchCountByServiceId.delete(context.scheduleId)
      else this.activeSchedulerDispatchCountByServiceId.set(context.scheduleId, currentCount - 1)
    }
  }

  private runExclusiveOccurrence(
    occurrenceKey: string,
    work: () => Promise<CloudScheduleOccurrenceRecord>,
  ): Promise<CloudScheduleOccurrenceRecord> {
    const active = this.inFlight.get(occurrenceKey)
    if (active) return active
    let releaseGate!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve
    })
    const promise = gate
      .then(() => work())
      .finally(() => {
        if (this.inFlight.get(occurrenceKey) === promise) {
          this.inFlight.delete(occurrenceKey)
        }
      })
    this.inFlight.set(occurrenceKey, promise)
    releaseGate()
    return promise
  }

  private withRuleLock<T>(scheduleRuleId: string, work: () => Promise<T>): Promise<T> {
    const prev = this.ruleChains.get(scheduleRuleId) ?? Promise.resolve()
    const next = prev.then(work, work)
    const tail = next.then(() => undefined, () => undefined)
    this.ruleChains.set(scheduleRuleId, tail)
    void tail.finally(() => {
      if (this.ruleChains.get(scheduleRuleId) === tail) {
        this.ruleChains.delete(scheduleRuleId)
      }
    })
    return next
  }

  private markActiveExecution(scheduleRuleId: string, occurrenceKey: string): void {
    let active = this.activeExecutionsByRuleId.get(scheduleRuleId)
    if (!active) {
      active = new Set<string>()
      this.activeExecutionsByRuleId.set(scheduleRuleId, active)
    }
    active.add(occurrenceKey)
  }

  private clearActiveExecution(scheduleRuleId: string, occurrenceKey: string): void {
    const active = this.activeExecutionsByRuleId.get(scheduleRuleId)
    if (!active) return
    active.delete(occurrenceKey)
    if (active.size === 0) this.activeExecutionsByRuleId.delete(scheduleRuleId)
  }

  private countReservedCapacityForRule(scheduleRuleId: string, excludeOccurrenceKey?: string): number {
    const reservedKeys = new Set<string>()
    for (const [, occurrence] of this.occurrences.entries()) {
      if (occurrence.scheduleRuleId !== scheduleRuleId) continue
      if (occurrence.occurrenceKey === excludeOccurrenceKey) continue
      if (
        occurrence.deliveryStatus === 'sending'
        || occurrence.deliveryStatus === 'uncertain'
        || (occurrence.executionStatus === 'completed' && occurrence.deliveryStatus === 'pending' && occurrence.sendStartedAt !== null)
      ) {
        reservedKeys.add(occurrence.occurrenceKey)
      }
    }
    const activeExecs = this.activeExecutionsByRuleId.get(scheduleRuleId)
    if (activeExecs) {
      for (const key of activeExecs) {
        if (key !== excludeOccurrenceKey) reservedKeys.add(key)
      }
    }
    return reservedKeys.size
  }

  private evaluateStopConditionReason(schedule: CloudScheduleRecord, atMs: number): string | null {
    if (schedule.stopCondition.maxRuns !== null && schedule.runCount >= schedule.stopCondition.maxRuns) {
      return `Reached maxRuns limit (${schedule.stopCondition.maxRuns})`
    }
    if (schedule.stopCondition.endAt !== null && atMs > Date.parse(schedule.stopCondition.endAt)) {
      return `Passed scheduled endAt (${schedule.stopCondition.endAt})`
    }
    return null
  }

  private evaluateAdmissionLimit(
    schedule: CloudScheduleRecord,
    atMs: number,
    excludeOccurrenceKey?: string,
  ):
    | { readonly kind: 'allowed' }
    | { readonly kind: 'complete'; readonly reason: string }
    | { readonly kind: 'reserved'; readonly reason: string } {
    const hardStop = this.evaluateStopConditionReason(schedule, atMs)
    if (hardStop !== null) {
      return { kind: 'complete', reason: hardStop }
    }
    if (schedule.stopCondition.maxRuns !== null) {
      const reserved = this.countReservedCapacityForRule(schedule.scheduleRuleId, excludeOccurrenceKey)
      if (schedule.runCount + reserved >= schedule.stopCondition.maxRuns) {
        return {
          kind: 'reserved',
          reason: `Schedule maxRuns limit (${schedule.stopCondition.maxRuns}) is currently reserved by ${reserved} in-flight or uncertain occurrence(s)`,
        }
      }
    }
    return { kind: 'allowed' }
  }

  private async processOccurrence(
    schedule: CloudScheduleRecord,
    context: { readonly occurrenceAt: string; readonly manual: boolean },
    occurrenceKey: string,
  ): Promise<CloudScheduleOccurrenceRecord> {
    const admission = await this.withRuleLock(schedule.scheduleRuleId, async () => {
      const reconciled = await this.reconcileRuleAccountingLocked(schedule.scheduleRuleId)
      const existing = this.occurrences.get(occurrenceKey)
      if (existing !== undefined) {
        if (existing.deliveryStatus === 'sending') {
          const uncertain: CloudScheduleOccurrenceRecord = {
            ...existing,
            deliveryStatus: 'uncertain',
            reason: 'Scheduled outbound delivery was already in flight before retry; manual reconciliation required',
            updatedAt: this.now().toISOString(),
          }
          await this.occurrences.put(uncertain.occurrenceKey, uncertain)
          return {
            action: 'return' as const,
            record: uncertain,
            notifyUpdated: true,
            deactivateServiceId: reconciled.deactivateServiceId,
          }
        }
        if (existing.deliveryStatus !== 'pending') {
          return {
            action: 'return' as const,
            record: existing,
            notifyUpdated: false,
            deactivateServiceId: reconciled.deactivateServiceId,
          }
        }
        if (existing.sendStartedAt !== null) {
          const uncertain: CloudScheduleOccurrenceRecord = {
            ...existing,
            deliveryStatus: 'uncertain',
            reason: 'Scheduled outbound delivery had already started before retry; manual reconciliation required',
            updatedAt: this.now().toISOString(),
          }
          await this.occurrences.put(uncertain.occurrenceKey, uncertain)
          return {
            action: 'return' as const,
            record: uncertain,
            notifyUpdated: true,
            deactivateServiceId: reconciled.deactivateServiceId,
          }
        }
        if (existing.executionStatus === 'completed') {
          return {
            action: 'deliver' as const,
            record: existing,
            deactivateServiceId: reconciled.deactivateServiceId,
          }
        }
      }

      const nowIso = this.now().toISOString()
      const occMs = Date.parse(context.occurrenceAt)
      const checkMs = Number.isFinite(occMs) ? occMs : this.now().getTime()
      const liveSchedule = reconciled.schedule ?? this.schedules.get(schedule.scheduleRuleId) ?? schedule
      const deliveryKey = JSON.stringify([
        liveSchedule.recipient.channel,
        liveSchedule.recipient.appId,
        liveSchedule.recipient.enterpriseId,
        liveSchedule.recipient.destinationChatId,
        liveSchedule.recipient.personKey,
        occurrenceKey,
      ])

      if (liveSchedule.state !== 'active') {
        const skipped = await this.persistSkippedOccurrence(liveSchedule, context, occurrenceKey, deliveryKey, `Schedule is ${liveSchedule.state}`)
        return {
          action: 'return' as const,
          record: skipped,
          notifyUpdated: false,
          deactivateServiceId: reconciled.deactivateServiceId ?? liveSchedule.scheduleServiceId,
        }
      }
      const limit = this.evaluateAdmissionLimit(liveSchedule, checkMs, occurrenceKey)
      if (limit.kind === 'complete') {
        const completed = await this.completeScheduleByConditionLocked(liveSchedule, limit.reason)
        const skipped = await this.persistSkippedOccurrence(completed.schedule, context, occurrenceKey, deliveryKey, limit.reason)
        return {
          action: 'return' as const,
          record: skipped,
          notifyUpdated: false,
          deactivateServiceId: completed.deactivateServiceId,
        }
      }
      if (limit.kind === 'reserved') {
        const skipped = await this.persistSkippedOccurrence(liveSchedule, context, occurrenceKey, deliveryKey, limit.reason)
        return {
          action: 'return' as const,
          record: skipped,
          notifyUpdated: false,
          deactivateServiceId: reconciled.deactivateServiceId,
        }
      }

      const auth = this.hooks.checkRecipientLiveAuthorization(liveSchedule)
      if (!auth.allowed) {
        const suppressed: CloudScheduleOccurrenceRecord = {
          occurrenceKey,
          scheduleRuleId: liveSchedule.scheduleRuleId,
          scheduleServiceId: liveSchedule.scheduleServiceId,
          tenantId: liveSchedule.tenantId,
          projectCode: liveSchedule.projectCode,
          employeeId: liveSchedule.employeeId,
          occurrenceAt: context.occurrenceAt,
          deliveryKey,
          taskId: null,
          sessionId: null,
          revisionId: null,
          generation: null,
          executionStatus: 'skipped_stopped',
          deliveryStatus: 'suppressed',
          deliveryChannel: liveSchedule.recipient.channel,
          deliveryReceiptKind: 'none',
          sentMessageId: null,
          sendStartedAt: null,
          recipientConfirmedAt: null,
          resultText: null,
          reason: auth.reason,
          reconciliationAction: null,
          reconciliationNote: null,
          reconciledByMemberId: null,
          reconciledAt: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        }
        await this.occurrences.put(occurrenceKey, suppressed)
        return {
          action: 'return' as const,
          record: suppressed,
          notifyUpdated: false,
          deactivateServiceId: reconciled.deactivateServiceId,
        }
      }

      const admitted: CloudScheduleOccurrenceRecord = {
        occurrenceKey,
        scheduleRuleId: liveSchedule.scheduleRuleId,
        scheduleServiceId: liveSchedule.scheduleServiceId,
        tenantId: liveSchedule.tenantId,
        projectCode: liveSchedule.projectCode,
        employeeId: liveSchedule.employeeId,
        occurrenceAt: context.occurrenceAt,
        deliveryKey,
        taskId: null,
        sessionId: null,
        revisionId: auth.revisionId,
        generation: auth.generation,
        executionStatus: 'admitted',
        deliveryStatus: 'pending',
        deliveryChannel: liveSchedule.recipient.channel,
        deliveryReceiptKind: 'none',
        sentMessageId: null,
        sendStartedAt: null,
        recipientConfirmedAt: null,
        resultText: null,
        reason: null,
        reconciliationAction: null,
        reconciliationNote: null,
        reconciledByMemberId: null,
        reconciledAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      }
      await this.occurrences.put(occurrenceKey, admitted)
      this.markActiveExecution(liveSchedule.scheduleRuleId, occurrenceKey)
      return {
        action: 'execute' as const,
        liveSchedule,
        auth,
        admitted,
        deliveryKey,
      }
    })

    if (admission.action === 'return') {
      if (admission.notifyUpdated) await this.hooks.onOccurrenceUpdated?.(admission.record)
      await this.deactivateInScheduleService(admission.deactivateServiceId)
      return admission.record
    }
    if (admission.action === 'deliver') {
      await this.deactivateInScheduleService(admission.deactivateServiceId)
      return this.deliverCompletedOccurrence(schedule, admission.record)
    }

    const { liveSchedule, auth, admitted, deliveryKey } = admission
    try {
      let executed: { readonly taskId: string; readonly sessionId: string; readonly replyText: string }
      try {
        executed = await this.hooks.executeScheduledRun({
          schedule: liveSchedule,
          occurrenceKey,
          deliveryKey,
          occurrenceAt: context.occurrenceAt,
          revisionId: auth.revisionId,
          generation: auth.generation,
        })
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'Scheduled execution failed'
        const failureResult = await this.withRuleLock(liveSchedule.scheduleRuleId, async () => {
          this.clearActiveExecution(liveSchedule.scheduleRuleId, occurrenceKey)
          const settledAt = this.nextMonotonicSettledAt(liveSchedule.scheduleRuleId)
          const failed: CloudScheduleOccurrenceRecord = {
            ...admitted,
            executionStatus: 'failed',
            deliveryStatus: 'failed',
            reason,
            updatedAt: settledAt,
          }
          await this.occurrences.put(occurrenceKey, failed)
          const recorded = await this.reconcileRuleAccountingLocked(liveSchedule.scheduleRuleId)
          return { failed, deactivateServiceId: recorded.deactivateServiceId }
        })
        await this.deactivateInScheduleService(failureResult.deactivateServiceId)
        return failureResult.failed
      }

      const completedExecution: CloudScheduleOccurrenceRecord = {
        ...admitted,
        taskId: executed.taskId,
        sessionId: executed.sessionId,
        executionStatus: 'completed',
        resultText: executed.replyText,
        updatedAt: this.now().toISOString(),
      }
      await this.occurrences.put(occurrenceKey, completedExecution)
      return await this.deliverCompletedOccurrence(liveSchedule, completedExecution)
    } finally {
      this.clearActiveExecution(liveSchedule.scheduleRuleId, occurrenceKey)
    }
  }

  private async deliverCompletedOccurrence(
    schedule: CloudScheduleRecord,
    occurrence: CloudScheduleOccurrenceRecord,
  ): Promise<CloudScheduleOccurrenceRecord> {
    if (this.hooks.verifyScheduledDelivery !== undefined) {
      const preDeliveryCheck = await this.hooks.verifyScheduledDelivery({ schedule, occurrence })
      if (!preDeliveryCheck.allowed) {
        const suppressedResult = await this.withRuleLock(schedule.scheduleRuleId, async () => {
          const reconciled = await this.reconcileRuleAccountingLocked(schedule.scheduleRuleId)
          const liveSchedule = reconciled.schedule ?? this.schedules.get(schedule.scheduleRuleId) ?? schedule
          const currentOccurrence = this.occurrences.get(occurrence.occurrenceKey) ?? occurrence
          if (currentOccurrence.deliveryStatus !== 'pending') {
            this.clearActiveExecution(liveSchedule.scheduleRuleId, currentOccurrence.occurrenceKey)
            return {
              record: currentOccurrence,
              notifyUpdated: false,
              deactivateServiceId: reconciled.deactivateServiceId,
            }
          }
          const nowIso = this.now().toISOString()
          this.clearActiveExecution(liveSchedule.scheduleRuleId, currentOccurrence.occurrenceKey)
          const suppressed: CloudScheduleOccurrenceRecord = {
            ...currentOccurrence,
            deliveryStatus: 'suppressed',
            reason: preDeliveryCheck.reason,
            updatedAt: nowIso,
          }
          await this.occurrences.put(suppressed.occurrenceKey, suppressed)
          return {
            record: suppressed,
            notifyUpdated: true,
            deactivateServiceId: reconciled.deactivateServiceId,
          }
        })
        if (suppressedResult.notifyUpdated) await this.hooks.onOccurrenceUpdated?.(suppressedResult.record)
        await this.deactivateInScheduleService(suppressedResult.deactivateServiceId)
        return suppressedResult.record
      }
    }

    const preSend = await this.withRuleLock(schedule.scheduleRuleId, async () => {
      const reconciled = await this.reconcileRuleAccountingLocked(schedule.scheduleRuleId)
      const liveSchedule = reconciled.schedule ?? this.schedules.get(schedule.scheduleRuleId) ?? schedule
      const currentOccurrence = this.occurrences.get(occurrence.occurrenceKey) ?? occurrence
      const nowIso = this.now().toISOString()
      if (currentOccurrence.deliveryStatus === 'sending' || currentOccurrence.sendStartedAt !== null) {
        this.clearActiveExecution(liveSchedule.scheduleRuleId, currentOccurrence.occurrenceKey)
        const uncertain: CloudScheduleOccurrenceRecord = {
          ...currentOccurrence,
          deliveryStatus: 'uncertain',
          reason: 'Scheduled outbound delivery had already started; refusing automatic replay',
          updatedAt: nowIso,
        }
        await this.occurrences.put(uncertain.occurrenceKey, uncertain)
        return {
          action: 'return' as const,
          record: uncertain,
          notifyUpdated: true,
          deactivateServiceId: reconciled.deactivateServiceId,
        }
      }
      if (currentOccurrence.deliveryStatus !== 'pending') {
        this.clearActiveExecution(liveSchedule.scheduleRuleId, currentOccurrence.occurrenceKey)
        return {
          action: 'return' as const,
          record: currentOccurrence,
          notifyUpdated: false,
          deactivateServiceId: reconciled.deactivateServiceId,
        }
      }
      if (liveSchedule.state !== 'active') {
        this.clearActiveExecution(liveSchedule.scheduleRuleId, currentOccurrence.occurrenceKey)
        const suppressed: CloudScheduleOccurrenceRecord = {
          ...currentOccurrence,
          deliveryStatus: 'suppressed',
          reason: `Schedule transitioned to '${liveSchedule.state}' before outbound delivery`,
          updatedAt: nowIso,
        }
        await this.occurrences.put(suppressed.occurrenceKey, suppressed)
        return {
          action: 'return' as const,
          record: suppressed,
          notifyUpdated: true,
          deactivateServiceId: reconciled.deactivateServiceId ?? liveSchedule.scheduleServiceId,
        }
      }
      const occMs = Date.parse(currentOccurrence.occurrenceAt)
      const checkMs = Number.isFinite(occMs) ? occMs : this.now().getTime()
      const limit = this.evaluateAdmissionLimit(liveSchedule, checkMs, currentOccurrence.occurrenceKey)
      if (limit.kind === 'complete') {
        this.clearActiveExecution(liveSchedule.scheduleRuleId, currentOccurrence.occurrenceKey)
        const completed = await this.completeScheduleByConditionLocked(liveSchedule, limit.reason)
        const suppressed: CloudScheduleOccurrenceRecord = {
          ...currentOccurrence,
          deliveryStatus: 'suppressed',
          reason: limit.reason,
          updatedAt: nowIso,
        }
        await this.occurrences.put(suppressed.occurrenceKey, suppressed)
        return {
          action: 'return' as const,
          record: suppressed,
          notifyUpdated: true,
          deactivateServiceId: completed.deactivateServiceId,
        }
      }
      if (limit.kind === 'reserved') {
        this.clearActiveExecution(liveSchedule.scheduleRuleId, currentOccurrence.occurrenceKey)
        const suppressed: CloudScheduleOccurrenceRecord = {
          ...currentOccurrence,
          deliveryStatus: 'suppressed',
          reason: limit.reason,
          updatedAt: nowIso,
        }
        await this.occurrences.put(suppressed.occurrenceKey, suppressed)
        return {
          action: 'return' as const,
          record: suppressed,
          notifyUpdated: true,
          deactivateServiceId: reconciled.deactivateServiceId,
        }
      }
      const liveAuth = this.hooks.checkRecipientLiveAuthorization(liveSchedule)
      if (!liveAuth.allowed) {
        this.clearActiveExecution(liveSchedule.scheduleRuleId, currentOccurrence.occurrenceKey)
        const suppressed: CloudScheduleOccurrenceRecord = {
          ...currentOccurrence,
          deliveryStatus: 'suppressed',
          reason: liveAuth.reason,
          updatedAt: nowIso,
        }
        await this.occurrences.put(suppressed.occurrenceKey, suppressed)
        return {
          action: 'return' as const,
          record: suppressed,
          notifyUpdated: true,
          deactivateServiceId: reconciled.deactivateServiceId,
        }
      }

      const body = formatCloudScheduledBody(liveSchedule, currentOccurrence.occurrenceAt, currentOccurrence.resultText ?? '')
      // Persist durable pre-send intent BEFORE any network call and inside the per-rule lock so
      // concurrent distinct occurrences observe the reserved capacity and a mid-send crash never replays.
      const sending: CloudScheduleOccurrenceRecord = {
        ...currentOccurrence,
        deliveryStatus: 'sending',
        sendStartedAt: nowIso,
        reason: null,
        updatedAt: nowIso,
      }
      await this.occurrences.put(sending.occurrenceKey, sending)
      this.clearActiveExecution(liveSchedule.scheduleRuleId, currentOccurrence.occurrenceKey)
      return {
        action: 'send' as const,
        liveSchedule,
        sending,
        body,
      }
    })

    if (preSend.action === 'return') {
      if (preSend.notifyUpdated) await this.hooks.onOccurrenceUpdated?.(preSend.record)
      await this.deactivateInScheduleService(preSend.deactivateServiceId)
      return preSend.record
    }

    const { liveSchedule, sending, body } = preSend
    await this.hooks.onOccurrenceUpdated?.(sending)

    let outcome: CloudScheduleOutboundOutcome
    try {
      outcome = await this.hooks.sendOutboundMessage({
        schedule: liveSchedule,
        occurrence: sending,
        text: body,
      })
    } catch (error) {
      outcome = {
        kind: 'uncertain',
        error: error instanceof Error ? error.message : 'Uncertain scheduled outbound send failure',
      }
    }

    const settled = await this.withRuleLock(liveSchedule.scheduleRuleId, async () => {
      const settledAt = this.nextMonotonicSettledAt(liveSchedule.scheduleRuleId)
      if (outcome.kind === 'sent') {
        const sent: CloudScheduleOccurrenceRecord = {
          ...sending,
          deliveryStatus: 'sent',
          deliveryReceiptKind: 'platform_message_id',
          sentMessageId: outcome.messageId,
          reason: null,
          updatedAt: settledAt,
        }
        await this.occurrences.put(sent.occurrenceKey, sent)
        const counted = await this.reconcileRuleAccountingLocked(liveSchedule.scheduleRuleId)
        return { record: sent, deactivateServiceId: counted.deactivateServiceId }
      }
      if (outcome.kind === 'platform_accepted') {
        const accepted: CloudScheduleOccurrenceRecord = {
          ...sending,
          deliveryStatus: 'platform_accepted',
          deliveryReceiptKind: 'platform_accepted',
          sentMessageId: outcome.processQueryKey,
          reason: null,
          updatedAt: settledAt,
        }
        await this.occurrences.put(accepted.occurrenceKey, accepted)
        const counted = await this.reconcileRuleAccountingLocked(liveSchedule.scheduleRuleId)
        return { record: accepted, deactivateServiceId: counted.deactivateServiceId }
      }
      if (outcome.kind === 'uncertain') {
        const uncertain: CloudScheduleOccurrenceRecord = {
          ...sending,
          deliveryStatus: 'uncertain',
          reason: outcome.error,
          updatedAt: settledAt,
        }
        await this.occurrences.put(uncertain.occurrenceKey, uncertain)
        return { record: uncertain, deactivateServiceId: null as string | null }
      }
      const failed: CloudScheduleOccurrenceRecord = {
        ...sending,
        deliveryStatus: 'failed',
        reason: outcome.error,
        updatedAt: settledAt,
      }
      await this.occurrences.put(failed.occurrenceKey, failed)
      const recorded = await this.reconcileRuleAccountingLocked(liveSchedule.scheduleRuleId)
      return { record: failed, deactivateServiceId: recorded.deactivateServiceId }
    })

    await this.hooks.onOccurrenceUpdated?.(settled.record)
    await this.deactivateInScheduleService(settled.deactivateServiceId)
    return settled.record
  }

  private async persistSkippedOccurrence(
    schedule: CloudScheduleRecord,
    context: { readonly occurrenceAt: string; readonly manual: boolean },
    occurrenceKey: string,
    deliveryKey: string,
    reason: string,
  ): Promise<CloudScheduleOccurrenceRecord> {
    const nowIso = this.now().toISOString()
    const record: CloudScheduleOccurrenceRecord = {
      occurrenceKey,
      scheduleRuleId: schedule.scheduleRuleId,
      scheduleServiceId: schedule.scheduleServiceId,
      tenantId: schedule.tenantId,
      projectCode: schedule.projectCode,
      employeeId: schedule.employeeId,
      occurrenceAt: context.occurrenceAt,
      deliveryKey,
      taskId: null,
      sessionId: null,
      revisionId: null,
      generation: null,
      executionStatus: 'skipped_stopped',
      deliveryStatus: 'suppressed',
      deliveryChannel: schedule.recipient.channel,
      deliveryReceiptKind: 'none',
      sentMessageId: null,
      sendStartedAt: null,
      recipientConfirmedAt: null,
      resultText: null,
      reason,
      reconciliationAction: null,
      reconciliationNote: null,
      reconciledByMemberId: null,
      reconciledAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    await this.occurrences.put(occurrenceKey, record)
    return record
  }

  private effectiveSettlementTimestamp(occurrence: CloudScheduleOccurrenceRecord): string {
    if (occurrence.reconciliationAction === 'confirm_recipient_receipt') {
      return occurrence.sendStartedAt ?? occurrence.createdAt
    }
    return occurrence.reconciledAt ?? occurrence.updatedAt
  }

  private nextMonotonicSettledAt(scheduleRuleId: string): string {
    let maxMs = this.now().getTime()
    for (const [, occurrence] of this.occurrences.entries()) {
      if (occurrence.scheduleRuleId !== scheduleRuleId) continue
      if (
        occurrence.deliveryStatus === 'sent'
        || occurrence.deliveryStatus === 'platform_accepted'
        || occurrence.deliveryStatus === 'failed'
      ) {
        const ts = Date.parse(this.effectiveSettlementTimestamp(occurrence))
        if (Number.isFinite(ts) && ts >= maxMs) {
          maxMs = ts + 1
        }
      }
    }
    return new Date(maxMs).toISOString()
  }

  private projectScheduleRecord(schedule: CloudScheduleRecord): {
    readonly record: CloudScheduleRecord
    readonly changed: boolean
    readonly transitionedToCompleted: boolean
  } {
    const terminalOutcomes: CloudScheduleOccurrenceRecord[] = []
    let deliveredCount = 0
    let latestDeliveredOccurrenceAt = schedule.lastOccurrenceAt
    let latestDeliveredSettledAt: string | null = null

    for (const [, occurrence] of this.occurrences.entries()) {
      if (occurrence.scheduleRuleId !== schedule.scheduleRuleId) continue
      if (occurrence.deliveryStatus === 'sent' || occurrence.deliveryStatus === 'platform_accepted') {
        deliveredCount += 1
        terminalOutcomes.push(occurrence)
        const settledAt = this.effectiveSettlementTimestamp(occurrence)
        if (latestDeliveredSettledAt === null || settledAt >= latestDeliveredSettledAt) {
          latestDeliveredSettledAt = settledAt
          latestDeliveredOccurrenceAt = occurrence.occurrenceAt
        }
      } else if (occurrence.deliveryStatus === 'failed') {
        terminalOutcomes.push(occurrence)
      }
    }

    terminalOutcomes.sort((left, right) => {
      const settledCmp = this.effectiveSettlementTimestamp(left).localeCompare(this.effectiveSettlementTimestamp(right))
      if (settledCmp !== 0) return settledCmp
      const createdCmp = left.createdAt.localeCompare(right.createdAt)
      if (createdCmp !== 0) return createdCmp
      return left.occurrenceKey.localeCompare(right.occurrenceKey)
    })

    let trailingFailures = 0
    let latestFailure: CloudScheduleOccurrenceRecord | null = null
    for (let index = terminalOutcomes.length - 1; index >= 0; index -= 1) {
      const entry = terminalOutcomes[index]
      if (entry === undefined) continue
      if (entry.deliveryStatus === 'failed') {
        trailingFailures += 1
        if (latestFailure === null) latestFailure = entry
      } else {
        break
      }
    }

    const nextRunCount = Math.max(schedule.runCount, deliveredCount)
    const nextConsecutiveFailures = terminalOutcomes.length > 0
      ? trailingFailures
      : schedule.consecutiveFailures

    let nextState = schedule.state
    let nextStopReason = schedule.stopReason
    let nextStoppedAt = schedule.stoppedAt
    let transitionedToCompleted = false

    if (nextState === 'active') {
      if (schedule.stopCondition.maxRuns !== null && nextRunCount >= schedule.stopCondition.maxRuns) {
        nextState = 'completed'
        nextStopReason = `Reached maxRuns limit (${schedule.stopCondition.maxRuns})`
        nextStoppedAt = latestDeliveredSettledAt ?? this.now().toISOString()
        transitionedToCompleted = true
      } else if (
        schedule.stopCondition.stopOnFailure
        && latestFailure !== null
        && trailingFailures > 0
        && (
          trailingFailures > schedule.consecutiveFailures
          || this.effectiveSettlementTimestamp(latestFailure) >= schedule.updatedAt
        )
      ) {
        const failReason = latestFailure.reconciliationAction === 'mark_failed'
          ? (latestFailure.reconciliationNote ?? 'Marked failed during operator reconciliation')
          : (latestFailure.reason ?? 'Scheduled occurrence failed')
        nextState = 'completed'
        nextStopReason = `Stopped after failure: ${failReason.slice(0, 200)}`
        nextStoppedAt = this.effectiveSettlementTimestamp(latestFailure)
        transitionedToCompleted = true
      }
    }

    const changed = nextRunCount !== schedule.runCount
      || nextConsecutiveFailures !== schedule.consecutiveFailures
      || latestDeliveredOccurrenceAt !== schedule.lastOccurrenceAt
      || nextState !== schedule.state
      || nextStopReason !== schedule.stopReason
      || nextStoppedAt !== schedule.stoppedAt

    if (!changed) {
      return { record: schedule, changed: false, transitionedToCompleted: false }
    }

    const nextUpdatedAt = nextStoppedAt !== null && nextStoppedAt > schedule.updatedAt
      ? nextStoppedAt
      : this.now().toISOString()

    return {
      record: {
        ...schedule,
        runCount: nextRunCount,
        consecutiveFailures: nextConsecutiveFailures,
        lastOccurrenceAt: latestDeliveredOccurrenceAt,
        state: nextState,
        stopReason: nextStopReason,
        stoppedAt: nextStoppedAt,
        updatedAt: nextUpdatedAt,
      },
      changed: true,
      transitionedToCompleted,
    }
  }

  private async reconcileRuleAccountingLocked(
    scheduleRuleId: string,
  ): Promise<{ readonly schedule: CloudScheduleRecord | null; readonly deactivateServiceId: string | null }> {
    const existing = this.schedules.get(scheduleRuleId)
    if (!existing) return { schedule: null, deactivateServiceId: null }
    const projected = this.projectScheduleRecord(existing)
    if (projected.changed) {
      await this.schedules.put(projected.record.scheduleRuleId, projected.record)
    }
    return {
      schedule: projected.record,
      deactivateServiceId: projected.record.state === 'completed' || projected.record.state === 'stopped'
        ? projected.record.scheduleServiceId
        : null,
    }
  }

  private async deactivateInScheduleService(scheduleServiceId: string | null): Promise<void> {
    if (this.closing || this.scheduleService === undefined || scheduleServiceId === null) return
    // When running inside ScheduleService's own serialized dispatch for this task, return `nextStatus: 'ended'`
    // from `handleOccurrence` instead of queuing a re-entrant `edit` behind the active FIFO slot.
    if ((this.activeSchedulerDispatchCountByServiceId.get(scheduleServiceId) ?? 0) > 0) return
    const live = await this.scheduleService.view({ id: ScheduleId(scheduleServiceId) })
    if (!('code' in live) && live.status === 'active') {
      await this.scheduleService.edit({
        id: ScheduleId(scheduleServiceId),
        action: 'update',
        patch: { active: false },
      })
    }
  }

  private async completeScheduleByConditionLocked(
    schedule: CloudScheduleRecord,
    stopReason: string,
  ): Promise<{ readonly schedule: CloudScheduleRecord; readonly deactivateServiceId: string | null }> {
    const nowIso = this.now().toISOString()
    const completed: CloudScheduleRecord = {
      ...schedule,
      state: 'completed',
      stopReason,
      stoppedAt: nowIso,
      updatedAt: nowIso,
    }
    await this.schedules.put(completed.scheduleRuleId, completed)
    return {
      schedule: completed,
      deactivateServiceId: completed.scheduleServiceId,
    }
  }
}

function toScheduleNextStatus(state: CloudScheduleState | undefined): 'paused' | 'ended' | undefined {
  if (state === 'completed' || state === 'stopped') return 'ended'
  if (state === 'paused') return 'paused'
  return undefined
}

function toScheduleServiceOutcome(
  record: CloudScheduleOccurrenceRecord,
  scheduleState?: CloudScheduleState,
): ScheduleOccurrenceDispatchResult {
  const nextStatus = toScheduleNextStatus(scheduleState)
  const nextStatusPatch = nextStatus !== undefined ? { nextStatus } : {}
  const sessionId = record.sessionId ? SessionId(record.sessionId) : undefined
  if (record.deliveryStatus === 'sent' || record.deliveryStatus === 'platform_accepted') {
    const messageRef = record.sentMessageId ?? `accepted:${record.occurrenceKey}`
    if (sessionId !== undefined) {
      return {
        outcome: 'delivered',
        messageId: MessageId(messageRef),
        targetSessionId: sessionId,
        ...nextStatusPatch,
      }
    }
  }
  if (record.deliveryStatus === 'suppressed') {
    return {
      outcome: 'suppressed',
      reason: record.reason ?? 'Scheduled delivery suppressed',
      ...(sessionId !== undefined ? { targetSessionId: sessionId } : {}),
      ...nextStatusPatch,
    }
  }
  if (record.deliveryStatus === 'failed') {
    return {
      outcome: 'failed',
      reason: record.reason ?? 'Scheduled delivery failed',
      ...(sessionId !== undefined ? { targetSessionId: sessionId } : {}),
      ...nextStatusPatch,
    }
  }
  return {
    outcome: 'uncertain',
    reason: record.reason ?? 'Scheduled delivery status is uncertain; awaiting operator reconciliation',
    ...(sessionId !== undefined ? { targetSessionId: sessionId } : {}),
    ...nextStatusPatch,
  }
}

export type { ScheduleTiming }

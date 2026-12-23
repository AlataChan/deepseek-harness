/**
 * Cold-safe AI employee workbench aggregation (P1a), durable ScheduleId ↔ AssistantProfileId
 * dispatch & crash-recovery ledger (P1b), and verifiable capability/channel access projection (P1c).
 *
 * Compatibility & Recovery Note:
 * - `assistantsDomainSpec` keeps `version: 1` when adding `schedule_bindings` and `schedule_occurrences`
 *   so pre-P1 catalogs open with empty maps and P0 rollback readers ignore the additive tables.
 * - Setting `suspendScheduleDispatch: true` (via Config or `setScheduleDispatchSuspended(true)`)
 *   suppresses new scheduled dispatches cleanly without deleting schedules, duplicating sends,
 *   or losing pending clarifications/approvals.
 *
 * @module @deepseek-ai/dsh-experimental-assistant-registry/workbench
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage, type ContextFormed, type MessageId } from '@deepseek-ai/dsh-llm'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import type { AgentRegistry } from '@deepseek-ai/dsh-agent'
import type { SessionController } from '@deepseek-ai/dsh-api-session-controller'
import { readPersistedSession } from './persisted.ts'
import { intersectCapabilities } from './scope-enforcement.ts'
import {
  EMPLOYEE_SCHEDULE_DISPATCHER_ID,
  type AssistantConversation,
  type AssistantProfile,
  type AssistantProfileId,
  type CapabilityPolicy,
  type CreateEmployeeScheduleRequest,
  type EmployeeAccessSummary,
  type EmployeeActiveTaskItem,
  type EmployeeChannelAccessView,
  type EmployeeOrgHandoffRecord,
  type EmployeePendingConfirmationItem,
  type EmployeeRecentResultItem,
  type EmployeeScheduleBinding,
  type EmployeeScheduleDestinationKind,
  type EmployeeScheduleItemView,
  type EmployeeScheduleOccurrenceClaim,
  type EmployeeScheduleOccurrenceState,
  type EmployeeSchedulePreview,
  type EmployeeScheduleTimingInput,
  type EmployeeWorkbenchSnapshot,
  type PreviewEmployeeScheduleRequest,
} from './types.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'assistant-schedule': {
      readonly kind: 'assistant-schedule'
      readonly scheduleId: string
      readonly occurrenceAt: string
    } & ContextFormed
  }
}

const MAX_WORKBENCH_SESSIONS = 50
const MAX_RECENT_RESULTS = 20

/** Structural interface for an optional ScheduleService mounted on Host Context. */
export interface StructuralScheduleService {
  registerOccurrenceDispatcher(
    dispatcherId: string,
    dispatcher: (
      context: EmployeeScheduleDispatchContext,
      signal?: AbortSignal,
    ) => Promise<EmployeeScheduleDispatchResult>,
  ): () => void
  create(request: Record<string, unknown>, actor?: Session, signal?: AbortSignal): Promise<StructuralScheduleEntry>
  edit(request: Record<string, unknown>, actor?: Session, signal?: AbortSignal): Promise<unknown>
  catalog(): Promise<readonly StructuralScheduleEntry[]>
}

/** Structural subset of ScheduleCatalogEntry consumed without adding a hard package dependency. */
export interface StructuralScheduleEntry {
  readonly id: string
  readonly kind: string
  readonly title: string
  readonly prompt: string
  readonly scheduledAt: string
  readonly timeZone?: string | undefined
  readonly status: 'active' | 'paused' | 'ended'
  readonly dispatcherId?: string | undefined
  readonly updatedAt?: string | undefined
  readonly lastDispatchAttempt?: {
    readonly scheduledAt: string
    readonly settledAt: string
    readonly outcome: 'delivered' | 'suppressed' | 'uncertain' | 'failed'
    readonly reason?: string | undefined
    readonly targetSessionId?: SessionId | undefined
  } | undefined
}

/** Occurrence context delivered by ScheduleService's external occurrence dispatcher contract. */
export interface EmployeeScheduleDispatchContext {
  readonly scheduleId: string
  readonly dispatcherId: string
  readonly record: {
    readonly id: string
    readonly kind: string
    readonly title: string
    readonly prompt: string
    readonly scheduledAt: string
  }
  readonly occurrenceAt: string
  readonly manual: boolean
}

/** Occurrence dispatch outcome returned to ScheduleService without re-entering its edit lock. */
export type EmployeeScheduleDispatchResult =
  | {
    readonly outcome: 'delivered'
    readonly messageId: MessageId
    readonly targetSessionId: SessionId
    readonly nextStatus?: 'paused' | 'ended' | undefined
  }
  | {
    readonly outcome: 'suppressed' | 'uncertain' | 'failed'
    readonly reason: string
    readonly targetSessionId?: SessionId | undefined
    readonly nextStatus?: 'paused' | 'ended' | undefined
  }

interface StructuralDecisionView {
  readonly decisionId: string
  readonly sessionId: SessionId
  readonly question: string
  readonly choices: readonly string[]
  readonly createdAtUtc: string
  readonly expiresAtUtc: string
  readonly lifecycle: string
  readonly answerIndex: string
  readonly suspended: boolean
}

interface StructuralSessionDecisionsService {
  status?: () => Promise<{ readonly available: boolean; readonly reason?: string }>
  catalog?: (sessionId: SessionId) => Promise<readonly StructuralDecisionView[]>
}

interface StructuralSkillCatalogService {
  list?: (
    request: { readonly sessionId: SessionId },
    signal: AbortSignal,
  ) => Promise<{ readonly skills: readonly { readonly name: string; readonly description: string }[] }>
}

interface StructuralDesktopImService {
  list?: () => Promise<readonly {
    readonly channel: 'feishu' | 'dingtalk'
    readonly enabled: boolean
    readonly phase: string
    readonly secretConfigured?: boolean
  }[]>
  getCloudOrgConnectionStatus?: () => Promise<{ readonly connected: boolean } | undefined>
  listSharedEmployees?: () => Promise<{
    readonly employees: readonly {
      readonly employeeId: string
      readonly name: string
      readonly sourceRevision?: number
    }[]
  }>
  getCloudCapabilityStatus?: () => Promise<{
    readonly disabledEmployeeIds?: readonly string[] | undefined
    readonly revokedEmployeeIds?: readonly string[] | undefined
  } | null>
  getCloudPhaseCReadiness?: () => Promise<{
    readonly feishuQualified?: boolean | undefined
    readonly dingtalkQualified?: boolean | undefined
  } | undefined>
  getCloudDingTalkStatus?: () => Promise<{
    readonly listenerState?: string | undefined
  } | undefined>
}

interface LiveApprovalRecord {
  readonly id: string
  readonly sessionId: SessionId
  readonly toolName: string
  readonly callId?: string | undefined
  readonly reason?: string | undefined
  readonly askedAt: number
}

/** Host dependencies supplied by AssistantService to the workbench coordinator. */
export interface EmployeeWorkbenchHost {
  readonly ctx: Context
  ensureCatalogReady(): Promise<void>
  getProfileSync(id: AssistantProfileId): AssistantProfile | undefined
  listConversations(profileId?: AssistantProfileId, includeArchived?: boolean): Promise<readonly AssistantConversation[]>
  getConversationBySessionSync(sessionId: SessionId | string): AssistantConversation | undefined
  getTeamIdBySessionSync(sessionId: SessionId | string): string | undefined
  getSeatBySessionSync(sessionId: SessionId | string): { readonly id: string; readonly profileId: AssistantProfileId } | undefined
  createConversation(
    profileId: AssistantProfileId,
    options?: { readonly rootSessionId?: SessionId; readonly title?: string; readonly cwd?: string },
  ): Promise<AssistantConversation>
  deploymentCapabilityCeiling(): CapabilityPolicy
  isScheduleDispatchSuspended(): boolean
  getLocalImProfileBindings(): Partial<Record<'feishu' | 'dingtalk', AssistantProfileId>>
  getScheduleBindingSync(scheduleId: string): EmployeeScheduleBinding | undefined
  listScheduleBindingsSync(profileId?: AssistantProfileId): readonly EmployeeScheduleBinding[]
  putScheduleBinding(binding: EmployeeScheduleBinding): Promise<EmployeeScheduleBinding>
  deleteScheduleBinding(scheduleId: string): Promise<void>
  getScheduleOccurrenceClaimSync(key: string): EmployeeScheduleOccurrenceClaim | undefined
  listScheduleOccurrenceClaimsSync(filter?: {
    readonly scheduleId?: string | undefined
    readonly profileId?: AssistantProfileId | undefined
    readonly state?: EmployeeScheduleOccurrenceState | undefined
  }): readonly EmployeeScheduleOccurrenceClaim[]
  claimScheduleOccurrence(claim: EmployeeScheduleOccurrenceClaim): Promise<
    | { readonly claimed: true; readonly record: EmployeeScheduleOccurrenceClaim }
    | { readonly claimed: false; readonly existing: EmployeeScheduleOccurrenceClaim }
  >
  settleScheduleOccurrence(
    key: string,
    patch: {
      readonly state: Exclude<EmployeeScheduleOccurrenceState, 'claimed'>
      readonly reason?: string | undefined
      readonly targetSessionId?: SessionId | undefined
      readonly receiptReported?: boolean | undefined
      readonly settledAt?: number | undefined
    },
  ): Promise<EmployeeScheduleOccurrenceClaim>
  /** Optional authorization hook for testing revoked workspace access on scheduled runs. */
  isWorkspacePathAuthorized?: ((workspacePath: string, profileId: AssistantProfileId) => boolean) | undefined
  /** List cross-member organization handoffs involving one employee profile. */
  listOrgHandoffsSync?: ((profileId?: AssistantProfileId) => readonly EmployeeOrgHandoffRecord[]) | undefined
}

/** Deterministic crash-injection checkpoints used by crash-recovery tests. */
export type ScheduleDispatchCrashHook = (
  stage: 'after-occurrence-claim' | 'after-message-persisted-before-settle',
) => Promise<void> | void

/**
 * Build the composite deduplication key for one `(scheduleId, occurrenceAt)` occurrence.
 * @param scheduleId - durable schedule identifier.
 * @param occurrenceAt - RFC 3339 occurrence instant.
 * @returns composite deduplication key.
 */
export function scheduleOccurrenceKey(scheduleId: string, occurrenceAt: string): string {
  return `${scheduleId}::${occurrenceAt}`
}

function validateTimeZone(timeZone: string): string {
  const trimmed = timeZone.trim()
  if (!trimmed) throw new Error('Schedule timeZone cannot be empty')
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed })
  } catch {
    throw new Error(`Invalid IANA time zone: ${trimmed}`)
  }
  return trimmed
}

function parseLocalHms(time: string): { hour: number; minute: number; second: number } {
  const match = /^(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d{1,3})?$/u.exec(time.trim())
  if (!match) throw new Error(`Invalid local time: ${time}`)
  const hour = Number(match[1])
  const minute = Number(match[2])
  const second = Number(match[3] ?? '0')
  if (hour > 23 || minute > 59 || second > 59) {
    throw new Error(`Out-of-range local time: ${time}`)
  }
  return { hour, minute, second }
}

function zonedWallClockParts(epochMs: number, timeZone: string): {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  isoWeekday: number
} {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  }).formatToParts(new Date(epochMs))
  const getNum = (type: string) => Number(parts.find(p => p.type === type)?.value ?? '0')
  const wdText = parts.find(p => p.type === 'weekday')?.value ?? 'Mon'
  const wdMap: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }
  return {
    year: getNum('year'),
    month: getNum('month'),
    day: getNum('day'),
    hour: getNum('hour') % 24,
    minute: getNum('minute'),
    second: getNum('second'),
    isoWeekday: wdMap[wdText] ?? 1,
  }
}

function parseCronField(field: string, min: number, max: number): Set<number> {
  const out = new Set<number>()
  for (const part of field.split(',')) {
    const [rangePart, stepPart] = part.split('/')
    const step = stepPart === undefined ? 1 : Number(stepPart)
    if (!Number.isInteger(step) || step < 1) throw new Error(`Invalid cron step in '${field}'`)
    let start = min
    let end = max
    if (rangePart !== '*' && rangePart !== undefined) {
      const bounds = rangePart.split('-')
      if (bounds.length === 1) {
        start = Number(bounds[0])
        end = start
      } else if (bounds.length === 2) {
        start = Number(bounds[0])
        end = Number(bounds[1])
      } else {
        throw new Error(`Invalid cron range '${part}'`)
      }
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
      throw new Error(`Out-of-range cron field '${field}'`)
    }
    for (let v = start; v <= end; v += step) out.add(v)
  }
  return out
}

function findNextWallClockInstant(
  nowMs: number,
  timeZone: string,
  matches: (parts: ReturnType<typeof zonedWallClockParts>) => boolean,
  maxMinutes: number,
  secondTarget: number,
): string {
  const startMinuteMs = Math.floor(nowMs / 60_000) * 60_000
  for (let offset = 0; offset <= maxMinutes; offset++) {
    const candidateMs = startMinuteMs + offset * 60_000 + secondTarget * 1000
    if (candidateMs <= nowMs) continue
    const parts = zonedWallClockParts(candidateMs, timeZone)
    if (matches(parts)) {
      return new Date(candidateMs).toISOString()
    }
  }
  throw new Error('Could not find a next occurrence within the preview window')
}

/**
 * Validate an employee schedule timing input and compute its time zone, next UTC run instant,
 * and wire payload for ScheduleService.create.
 * @param timing - browser-safe timing rule.
 * @param nowMs - reference epoch milliseconds.
 * @returns resolved timeZone, nextRunAt UTC string, and ScheduleService timing payload.
 */
export function resolveEmployeeScheduleTiming(
  timing: EmployeeScheduleTimingInput,
  nowMs: number = Date.now(),
): {
  readonly timeZone: string
  readonly nextRunAt: string
  readonly wireTiming: Record<string, unknown>
} {
  switch (timing.kind) {
    case 'after': {
      if (!Number.isSafeInteger(timing.afterSeconds) || timing.afterSeconds < 1) {
        throw new Error('afterSeconds must be a positive integer')
      }
      return {
        timeZone: 'UTC',
        nextRunAt: new Date(nowMs + timing.afterSeconds * 1000).toISOString(),
        wireTiming: { kind: 'after', after_seconds: timing.afterSeconds },
      }
    }
    case 'at': {
      const parsed = Date.parse(timing.at)
      if (!Number.isFinite(parsed) || parsed <= nowMs) {
        throw new Error('at must be a strictly future RFC 3339 timestamp')
      }
      return {
        timeZone: 'UTC',
        nextRunAt: new Date(parsed).toISOString(),
        wireTiming: { kind: 'at', at: new Date(parsed).toISOString() },
      }
    }
    case 'every': {
      if (!Number.isSafeInteger(timing.everySeconds) || timing.everySeconds < 60) {
        throw new Error('everySeconds must be at least 60 seconds')
      }
      return {
        timeZone: 'UTC',
        nextRunAt: new Date(nowMs + timing.everySeconds * 1000).toISOString(),
        wireTiming: { kind: 'every', every_seconds: timing.everySeconds },
      }
    }
    case 'daily': {
      const timeZone = validateTimeZone(timing.timeZone)
      const hms = parseLocalHms(timing.time)
      const normalizedTime = `${String(hms.hour).padStart(2, '0')}:${String(hms.minute).padStart(2, '0')}:${String(hms.second).padStart(2, '0')}`
      const nextRunAt = findNextWallClockInstant(
        nowMs,
        timeZone,
        parts => parts.hour === hms.hour && parts.minute === hms.minute,
        48 * 60,
        hms.second,
      )
      return {
        timeZone,
        nextRunAt,
        wireTiming: { kind: 'daily', daily: { time: normalizedTime, time_zone: timeZone } },
      }
    }
    case 'weekly': {
      const timeZone = validateTimeZone(timing.timeZone)
      const hms = parseLocalHms(timing.time)
      const uniqueDays = [...new Set(timing.weekdays)].sort((a, b) => a - b)
      if (uniqueDays.length === 0 || uniqueDays.some(d => !Number.isInteger(d) || d < 1 || d > 7)) {
        throw new Error('weekdays must contain ISO weekdays 1 through 7')
      }
      const normalizedTime = `${String(hms.hour).padStart(2, '0')}:${String(hms.minute).padStart(2, '0')}:${String(hms.second).padStart(2, '0')}`
      const daySet = new Set(uniqueDays)
      const nextRunAt = findNextWallClockInstant(
        nowMs,
        timeZone,
        parts => daySet.has(parts.isoWeekday) && parts.hour === hms.hour && parts.minute === hms.minute,
        8 * 24 * 60,
        hms.second,
      )
      return {
        timeZone,
        nextRunAt,
        wireTiming: {
          kind: 'weekly',
          weekly: { time: normalizedTime, time_zone: timeZone, weekdays: uniqueDays },
        },
      }
    }
    case 'cron': {
      const timeZone = validateTimeZone(timing.timeZone)
      const fields = timing.expression.trim().split(/\s+/u)
      const [f0, f1, f2, f3, f4] = fields
      if (fields.length !== 5 || !f0 || !f1 || !f2 || !f3 || !f4) {
        throw new Error('cron expression must have exactly 5 fields')
      }
      const minutes = parseCronField(f0, 0, 59)
      const hours = parseCronField(f1, 0, 23)
      const days = parseCronField(f2, 1, 31)
      const months = parseCronField(f3, 1, 12)
      const rawDows = parseCronField(f4, 0, 7)
      const isoDows = new Set<number>()
      for (const d of rawDows) isoDows.add(d === 0 ? 7 : d)
      const nextRunAt = findNextWallClockInstant(
        nowMs,
        timeZone,
        parts =>
          minutes.has(parts.minute) &&
          hours.has(parts.hour) &&
          days.has(parts.day) &&
          months.has(parts.month) &&
          isoDows.has(parts.isoWeekday),
        32 * 24 * 60,
        0,
      )
      return {
        timeZone,
        nextRunAt,
        wireTiming: {
          kind: 'cron',
          cron: { expression: fields.join(' '), time_zone: timeZone },
        },
      }
    }
  }
}

/**
 * Coordinates P1a cold-safe workbench queries, P1b employee schedule bindings & crash-recovery
 * deduplication, and P1c verifiable capability/channel access summaries.
 */
export class EmployeeWorkbenchCoordinator {
  private readonly liveApprovals = new Map<string, LiveApprovalRecord>()
  private reconciled = false

  /**
   * @param host - owning AssistantService host callbacks.
   */
  constructor(private readonly host: EmployeeWorkbenchHost) {
    // Passive waterfall observer recording only currently in-flight tool approvals on live agents.
    host.ctx.effect(() => {
      const ctxAny = host.ctx as {
        on: (
          event: 'approval/request',
          listener: (
            req: {
              readonly agent: { readonly id: SessionId }
              readonly toolName: string
              readonly callId?: string | undefined
              readonly reason?: string | undefined
              readonly signal?: AbortSignal | undefined
            },
            next: () => Promise<unknown>,
          ) => Promise<unknown>,
        ) => () => void
      }
      return ctxAny.on('approval/request', async (req, next) => {
        const key = `${String(req.agent.id)}:${req.callId ?? randomUUID()}`
        this.liveApprovals.set(key, {
          id: key,
          sessionId: req.agent.id,
          toolName: req.toolName,
          ...(req.callId !== undefined ? { callId: req.callId } : {}),
          ...(req.reason !== undefined ? { reason: req.reason } : {}),
          askedAt: Date.now(),
        })
        const onAbort = () => { this.liveApprovals.delete(key) }
        req.signal?.addEventListener('abort', onAbort, { once: true })
        try {
          return await next()
        } finally {
          req.signal?.removeEventListener('abort', onAbort)
          this.liveApprovals.delete(key)
        }
      })
    }, 'assistants: live-approval workbench observer')

    // Register external occurrence dispatcher automatically whenever ScheduleService is mounted.
    host.ctx.inject(['schedule'], (scope) => {
      const scheduleSvc = scope.get('schedule') as StructuralScheduleService | undefined
      if (!scheduleSvc || typeof scheduleSvc.registerOccurrenceDispatcher !== 'function') return
      scope.effect(
        () => scheduleSvc.registerOccurrenceDispatcher(
          EMPLOYEE_SCHEDULE_DISPATCHER_ID,
          (context, signal) => this.dispatchScheduledOccurrence(context, signal),
        ),
        'assistants: employee schedule occurrence dispatcher',
      )
    })
  }

  /** Reset reconciliation latch after catalog reload so boot recovery runs against reopened storage. */
  markCatalogReloaded(): void {
    this.reconciled = false
  }

  private getScheduleService(): StructuralScheduleService | undefined {
    return this.host.ctx.get('schedule') as StructuralScheduleService | undefined
  }

  private getAgents(): AgentRegistry | undefined {
    return this.host.ctx.get('agents')
  }

  private getSessionController(): SessionController | undefined {
    return this.host.ctx.get('sessionController')
  }

  private getSessionPersistence(): SessionPersistence | undefined {
    return this.host.ctx.get('sessionPersistence')
  }

  /**
   * Reconcile any in-flight `'claimed'` schedule occurrences left behind by a prior crash
   * against durable session/message evidence without blind replay.
   */
  async reconcileScheduleOccurrences(): Promise<void> {
    if (this.reconciled) return
    await this.host.ensureCatalogReady()
    const inflight = this.host.listScheduleOccurrenceClaimsSync({ state: 'claimed' })
    for (const claim of inflight) {
      if (claim.externalDeliveryChannel !== undefined) {
        await this.host.settleScheduleOccurrence(claim.key, {
          state: 'uncertain',
          reason: 'external_delivery_unverified_after_crash',
          ...(claim.targetSessionId !== undefined ? { targetSessionId: claim.targetSessionId } : {}),
        })
        continue
      }
      if (claim.targetSessionId === undefined) {
        await this.host.settleScheduleOccurrence(claim.key, {
          state: 'uncertain',
          reason: 'unverified_target_after_crash',
        })
        continue
      }
      const proved = await this.hasDurableMessageEvidence(claim.targetSessionId, claim.messageId)
      if (proved) {
        await this.host.settleScheduleOccurrence(claim.key, {
          state: 'delivered',
          reason: 'reconciled_from_durable_session',
          targetSessionId: claim.targetSessionId,
          receiptReported: false,
        })
      } else {
        await this.host.settleScheduleOccurrence(claim.key, {
          state: 'uncertain',
          reason: 'unverified_delivery_after_crash',
          targetSessionId: claim.targetSessionId,
        })
      }
    }
    this.reconciled = true
  }

  private async hasDurableMessageEvidence(sessionId: SessionId, messageId: string): Promise<boolean> {
    const query = this.host.ctx.get('sessionQuery')
    if (query) {
      try {
        using observation = await query.observeSession(sessionId)
        for (const ev of observation.events) {
          if (ev.type === 'user/message' && ev.data.id === messageId) return true
        }
      } catch (_queryErr) {
        // Fall through to persistence check when sessionQuery cannot inspect the session.
      }
    }
    const persistence = this.getSessionPersistence()
    if (persistence) {
      try {
        const persisted = await readPersistedSession(persistence, sessionId)
        for (const ev of persisted.events) {
          if (ev.type === 'user/message' && ev.data.id === messageId) return true
        }
      } catch (_persistErr) {
        // Unreadable persistence fails closed as unverified.
      }
    }
    return false
  }

  /**
   * Compute a schedule preview (time zone, next run, execution location, destination) without persisting.
   * @param request - candidate schedule specification.
   * @param nowMs - optional reference clock for deterministic testing.
   * @returns validated schedule preview.
   */
  async previewEmployeeSchedule(
    request: PreviewEmployeeScheduleRequest,
    nowMs: number = Date.now(),
  ): Promise<EmployeeSchedulePreview> {
    await this.host.ensureCatalogReady()
    const profile = this.host.getProfileSync(request.profileId)
    if (!profile || profile.deletedAt !== undefined) {
      throw new Error(`Assistant profile '${request.profileId}' not found`)
    }
    if (profile.archivedAt !== undefined) {
      throw new Error(`Cannot schedule work for archived assistant profile '${request.profileId}'`)
    }
    const title = request.title.trim()
    const prompt = request.prompt.trim()
    if (!title || title.length > 120) {
      throw new Error('Schedule title must be trimmed, non-empty, and at most 120 characters')
    }
    if (!prompt) {
      throw new Error('Schedule prompt cannot be empty')
    }
    const destinationKind: EmployeeScheduleDestinationKind = request.destinationKind ?? 'new_once'
    if (destinationKind === 'session' && request.targetSessionId === undefined) {
      throw new Error('targetSessionId is required when destinationKind is session')
    }
    if (request.workspacePath !== undefined) {
      const effective = intersectCapabilities(this.host.deploymentCapabilityCeiling(), profile.capabilities)
      if (!effective.isPathPermitted(request.workspacePath, request.workspacePath)) {
        throw new Error(`Workspace path '${request.workspacePath}' is denied by employee capability policy`)
      }
    }
    const resolved = resolveEmployeeScheduleTiming(request.timing, nowMs)
    return {
      profileId: profile.id,
      employeeName: profile.name,
      title,
      timeZone: resolved.timeZone,
      nextRunAt: resolved.nextRunAt,
      executionLocation: {
        kind: 'local_desktop',
        ...(request.workspacePath !== undefined ? { workspacePath: request.workspacePath } : {}),
      },
      destination: {
        kind: destinationKind,
        employeeId: profile.id,
        employeeName: profile.name,
        ...(request.targetSessionId !== undefined ? { targetSessionId: request.targetSessionId } : {}),
      },
    }
  }

  /**
   * Create a Host schedule bound to one AI employee through ScheduleOccurrenceDispatcher.
   * @param request - schedule definition and optional initial enabled state.
   * @returns created employee schedule view.
   */
  async createEmployeeSchedule(request: CreateEmployeeScheduleRequest): Promise<EmployeeScheduleItemView> {
    const preview = await this.previewEmployeeSchedule(request)
    const scheduleSvc = this.getScheduleService()
    if (!scheduleSvc) {
      throw new Error('Local schedule service is unavailable')
    }
    const { wireTiming } = resolveEmployeeScheduleTiming(request.timing)
    const destinationKind: EmployeeScheduleDestinationKind = request.destinationKind ?? 'new_once'
    const target = destinationKind === 'session' && request.targetSessionId !== undefined
      ? { kind: 'session', sessionId: request.targetSessionId }
      : {
        kind: destinationKind,
        ...(request.workspacePath !== undefined ? { create: { cwd: request.workspacePath } } : {}),
      }

    let created = await scheduleSvc.create({
      title: preview.title,
      prompt: request.prompt.trim(),
      timing: wireTiming,
      target,
      dispatcherId: EMPLOYEE_SCHEDULE_DISPATCHER_ID,
    })

    const now = Date.now()
    const binding: EmployeeScheduleBinding = {
      scheduleId: created.id,
      profileId: request.profileId,
      destinationKind,
      ...(request.workspacePath !== undefined ? { workspacePath: request.workspacePath } : {}),
      ...(request.targetSessionId !== undefined ? { targetSessionId: request.targetSessionId } : {}),
      ...(request.externalDeliveryChannel !== undefined ? { externalDeliveryChannel: request.externalDeliveryChannel } : {}),
      revision: 1,
      createdAt: now,
      updatedAt: now,
    }
    await this.host.putScheduleBinding(binding)

    if (request.enabled === false) {
      const paused = await scheduleSvc.edit({
        id: created.id,
        action: 'update',
        patch: { active: false },
        expectedUpdatedAt: created.updatedAt ?? null,
      })
      if (paused && typeof paused === 'object' && 'status' in paused) {
        created = paused as StructuralScheduleEntry
      }
    }

    return {
      scheduleId: created.id,
      profileId: binding.profileId,
      title: created.title,
      prompt: created.prompt,
      kind: created.kind,
      status: created.status,
      timeZone: created.timeZone ?? preview.timeZone,
      nextRunAt: created.scheduledAt,
      ...(binding.workspacePath !== undefined ? { workspacePath: binding.workspacePath } : {}),
      destinationKind: binding.destinationKind,
      ...(binding.targetSessionId !== undefined ? { targetSessionId: binding.targetSessionId } : {}),
      ...(created.updatedAt !== undefined ? { updatedAt: created.updatedAt } : {}),
    }
  }

  /**
   * Pause or resume one employee-bound schedule without affecting unbound schedules.
   * @param profileId - owning employee profile identifier.
   * @param scheduleId - durable schedule identifier.
   * @param active - true to resume, false to pause.
   * @param expectedUpdatedAt - optional optimistic revision token.
   * @returns updated schedule view.
   */
  async setEmployeeScheduleActive(
    profileId: AssistantProfileId,
    scheduleId: string,
    active: boolean,
    expectedUpdatedAt?: string | null,
  ): Promise<EmployeeScheduleItemView> {
    await this.host.ensureCatalogReady()
    const binding = this.host.getScheduleBindingSync(scheduleId)
    if (!binding || binding.profileId !== profileId) {
      throw new Error(`Schedule '${scheduleId}' is not bound to assistant profile '${profileId}'`)
    }
    const profile = this.host.getProfileSync(profileId)
    if (active) {
      if (!profile || profile.deletedAt !== undefined) {
        throw new Error(`Cannot resume schedule for deleted assistant profile '${profileId}'`)
      }
      if (profile.archivedAt !== undefined) {
        throw new Error(`Cannot resume schedule for archived assistant profile '${profileId}'`)
      }
      if (binding.workspacePath !== undefined) {
        const effective = intersectCapabilities(this.host.deploymentCapabilityCeiling(), profile.capabilities)
        const authorized = effective.isPathPermitted(binding.workspacePath, binding.workspacePath)
          && (this.host.isWorkspacePathAuthorized?.(binding.workspacePath, profileId) ?? true)
        if (!authorized) {
          throw new Error(`Workspace path '${binding.workspacePath}' access is revoked`)
        }
      }
    }
    const scheduleSvc = this.getScheduleService()
    if (!scheduleSvc) throw new Error('Local schedule service is unavailable')
    const edited = await scheduleSvc.edit({
      id: scheduleId,
      action: 'update',
      patch: { active },
      ...(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}),
    })
    if (!edited || typeof edited !== 'object' || 'code' in edited) {
      const code = edited && typeof edited === 'object' && 'code' in edited ? String(edited.code) : 'failed'
      throw new Error(`Schedule update rejected: ${code}`)
    }
    const entry = edited as StructuralScheduleEntry
    return {
      scheduleId: entry.id,
      profileId,
      title: entry.title,
      prompt: entry.prompt,
      kind: entry.kind,
      status: entry.status,
      timeZone: entry.timeZone ?? 'UTC',
      nextRunAt: entry.scheduledAt,
      ...(binding.workspacePath !== undefined ? { workspacePath: binding.workspacePath } : {}),
      destinationKind: binding.destinationKind,
      ...(binding.targetSessionId !== undefined ? { targetSessionId: binding.targetSessionId } : {}),
      ...(entry.updatedAt !== undefined ? { updatedAt: entry.updatedAt } : {}),
    }
  }

  /**
   * Delete one employee-bound schedule and its durable employee binding.
   * @param profileId - owning employee profile identifier.
   * @param scheduleId - durable schedule identifier.
   * @param expectedUpdatedAt - optional optimistic revision token.
   */
  async deleteEmployeeSchedule(
    profileId: AssistantProfileId,
    scheduleId: string,
    expectedUpdatedAt?: string | null,
  ): Promise<void> {
    await this.host.ensureCatalogReady()
    const binding = this.host.getScheduleBindingSync(scheduleId)
    if (!binding || binding.profileId !== profileId) {
      throw new Error(`Schedule '${scheduleId}' is not bound to assistant profile '${profileId}'`)
    }
    const scheduleSvc = this.getScheduleService()
    if (scheduleSvc) {
      const result = await scheduleSvc.edit({
        id: scheduleId,
        action: 'delete',
        ...(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}),
      })
      if (result && typeof result === 'object' && 'code' in result && result.code === 'schedule_conflict') {
        throw new Error('Schedule conflict while deleting')
      }
    }
    await this.host.deleteScheduleBinding(scheduleId)
  }

  /**
   * Execute one due occurrence through the committed-before-dispatch `(scheduleId, occurrenceAt)` ledger.
   * Never re-enters ScheduleService.edit; lifecycle transitions return via `nextStatus`.
   * @param context - occurrence context from ScheduleService.
   * @param signal - optional cancellation signal.
   * @param crashHook - optional crash checkpoint for recovery testing.
   * @returns delivery receipt or honest non-delivery settlement.
   */
  async dispatchScheduledOccurrence(
    context: EmployeeScheduleDispatchContext,
    signal?: AbortSignal,
    crashHook?: ScheduleDispatchCrashHook,
  ): Promise<EmployeeScheduleDispatchResult> {
    await this.reconcileScheduleOccurrences()
    const key = scheduleOccurrenceKey(context.scheduleId, context.occurrenceAt)

    const prior = this.host.getScheduleOccurrenceClaimSync(key)
    if (prior !== undefined) {
      if (
        prior.state === 'delivered' &&
        prior.reason === 'reconciled_from_durable_session' &&
        prior.receiptReported === false &&
        prior.targetSessionId !== undefined
      ) {
        await this.host.settleScheduleOccurrence(key, {
          state: 'delivered',
          reason: prior.reason,
          targetSessionId: prior.targetSessionId,
          receiptReported: true,
        })
        return {
          outcome: 'delivered',
          messageId: prior.messageId as MessageId,
          targetSessionId: prior.targetSessionId,
        }
      }
      if (prior.state === 'uncertain' || prior.state === 'claimed') {
        return {
          outcome: 'uncertain',
          reason: prior.reason ?? 'unverified_delivery_after_crash',
          ...(prior.targetSessionId !== undefined ? { targetSessionId: prior.targetSessionId } : {}),
        }
      }
      return {
        outcome: 'suppressed',
        reason: 'duplicate_occurrence_suppressed',
        ...(prior.targetSessionId !== undefined ? { targetSessionId: prior.targetSessionId } : {}),
      }
    }

    if (this.host.isScheduleDispatchSuspended()) {
      return { outcome: 'suppressed', reason: 'dispatch_suspended' }
    }

    const binding = this.host.getScheduleBindingSync(context.scheduleId)
    if (!binding) {
      return { outcome: 'suppressed', reason: 'unbound_schedule_blocked', nextStatus: 'paused' }
    }

    const profile = this.host.getProfileSync(binding.profileId)
    if (!profile || profile.deletedAt !== undefined) {
      return { outcome: 'suppressed', reason: 'employee_permanently_deleted', nextStatus: 'ended' }
    }
    if (profile.archivedAt !== undefined) {
      return { outcome: 'suppressed', reason: 'employee_archived', nextStatus: 'paused' }
    }

    if (binding.workspacePath !== undefined) {
      const effective = intersectCapabilities(this.host.deploymentCapabilityCeiling(), profile.capabilities)
      const pathAllowed = effective.isPathPermitted(binding.workspacePath, binding.workspacePath)
        && (this.host.isWorkspacePathAuthorized?.(binding.workspacePath, binding.profileId) ?? true)
      if (!pathAllowed) {
        return { outcome: 'suppressed', reason: 'workspace_access_revoked', nextStatus: 'paused' }
      }
    }

    let targetSessionId: SessionId
    if (binding.destinationKind === 'session') {
      if (binding.targetSessionId === undefined) {
        return { outcome: 'failed', reason: 'missing_target_session', nextStatus: 'paused' }
      }
      targetSessionId = binding.targetSessionId
    } else if (binding.destinationKind === 'new_once' && binding.targetSessionId !== undefined) {
      targetSessionId = binding.targetSessionId
    } else {
      targetSessionId = SessionId(`session-${randomUUID()}`)
    }

    // Reject ambiguous ownership if the target session belongs to another employee or team.
    const existingConv = this.host.getConversationBySessionSync(targetSessionId)
    if (existingConv && existingConv.profileId !== binding.profileId) {
      return { outcome: 'suppressed', reason: 'ambiguous_session_owner', nextStatus: 'paused' }
    }
    if (this.host.getTeamIdBySessionSync(targetSessionId) || this.host.getSeatBySessionSync(targetSessionId)) {
      return { outcome: 'suppressed', reason: 'ambiguous_team_session_owner', nextStatus: 'paused' }
    }

    const framedPrompt = `[Scheduled: ${context.record.title} @ ${context.occurrenceAt}]\n${context.record.prompt}`
    const message = createUserMessage({
      content: [{ type: 'text', text: framedPrompt }],
      source: {
        kind: 'assistant-schedule',
        scheduleId: context.scheduleId,
        occurrenceAt: context.occurrenceAt,
      },
    })

    // Committed-before-dispatch: durably record the claim BEFORE sending any prompt or creating external side effects.
    const claimAttempt = await this.host.claimScheduleOccurrence({
      key,
      scheduleId: context.scheduleId,
      occurrenceAt: context.occurrenceAt,
      profileId: binding.profileId,
      state: 'claimed',
      messageId: message.id,
      targetSessionId,
      ...(binding.externalDeliveryChannel !== undefined ? { externalDeliveryChannel: binding.externalDeliveryChannel } : {}),
      claimedAt: Date.now(),
    })
    if (!claimAttempt.claimed) {
      return {
        outcome: 'suppressed',
        reason: 'duplicate_occurrence_suppressed',
        ...(claimAttempt.existing.targetSessionId !== undefined
          ? { targetSessionId: claimAttempt.existing.targetSessionId }
          : {}),
      }
    }

    await crashHook?.('after-occurrence-claim')
    signal?.throwIfAborted()

    try {
      const controller = this.getSessionController()
      if (controller) {
        await controller.create({
          sessionId: targetSessionId,
          ...(binding.workspacePath !== undefined ? { cwd: binding.workspacePath } : {}),
        })
      }
      if (!this.host.getConversationBySessionSync(targetSessionId)) {
        await this.host.createConversation(binding.profileId, {
          rootSessionId: targetSessionId,
          title: context.record.title,
          ...(binding.workspacePath !== undefined ? { cwd: binding.workspacePath } : {}),
        })
      }
      if (binding.destinationKind === 'new_once' && binding.targetSessionId === undefined) {
        await this.host.putScheduleBinding({
          ...binding,
          targetSessionId,
          revision: binding.revision + 1,
          updatedAt: Date.now(),
        })
      }

      if (controller) {
        const resolved = await controller.resolveAgent(targetSessionId)
        if ('error' in resolved) {
          throw resolved.error
        }
        resolved.agent.followup(message)
        const flushed = await this.host.ctx.get('sessions')?.flush(resolved.agent.session)
        if (flushed === false) {
          throw new Error('Session persistence did not acknowledge scheduled delivery')
        }
      } else {
        const liveSession = this.host.ctx.get('sessions')?.get(targetSessionId)
        if (!liveSession) {
          throw new Error('No session controller or live session available to deliver scheduled occurrence')
        }
        liveSession.append('user/message', message, { surfaceOp: 'append' })
        const flushed = await this.host.ctx.get('sessions')?.flush(liveSession)
        if (flushed === false) {
          throw new Error('Session persistence did not acknowledge scheduled delivery')
        }
      }

      await crashHook?.('after-message-persisted-before-settle')

      await this.host.settleScheduleOccurrence(key, {
        state: 'delivered',
        targetSessionId,
        receiptReported: true,
      })
      return {
        outcome: 'delivered',
        messageId: message.id,
        targetSessionId,
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      // If a crash hook fired explicitly, rethrow so the caller simulates process termination before settlement.
      if (reason.startsWith('SIMULATED_CRASH:')) {
        throw error
      }
      const proved = binding.externalDeliveryChannel === undefined
        && await this.hasDurableMessageEvidence(targetSessionId, message.id)
      const terminalState = proved ? 'delivered' : 'failed'
      await this.host.settleScheduleOccurrence(key, {
        state: terminalState,
        reason,
        targetSessionId,
        receiptReported: true,
      })
      if (proved) {
        return { outcome: 'delivered', messageId: message.id, targetSessionId }
      }
      return { outcome: 'failed', reason, targetSessionId }
    }
  }

  /**
   * Build the cold-safe, bounded, read-only workbench projection for one employee.
   * Never opens cold agents, resumes dormant sessions, scans unbounded logs, or starts tasks.
   * @param profileId - employee profile identifier.
   * @returns workbench snapshot containing pending confirmations, active tasks, recent results, schedules, and access.
   */
  async getEmployeeWorkbench(profileId: AssistantProfileId): Promise<EmployeeWorkbenchSnapshot> {
    await this.reconcileScheduleOccurrences()
    const profile = this.host.getProfileSync(profileId)
    if (!profile || profile.deletedAt !== undefined) {
      throw new Error(`Assistant profile '${profileId}' not found`)
    }

    const now = Date.now()
    const conversations = [...(await this.host.listConversations(profileId, false))]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_WORKBENCH_SESSIONS)
    const boundSessionIds = new Set<SessionId>(conversations.map(c => c.rootSessionId))

    // Bounded session summary lookup without waking cold agents or scanning session logs.
    const summaryBySession = new Map<SessionId, { title?: string; cwd?: string; blank?: boolean; updatedAt?: number }>()
    const controller = this.getSessionController()
    if (controller && typeof controller.list === 'function') {
      try {
        const listed = await controller.list({}, new AbortController().signal)
        for (const item of listed.items) {
          if (boundSessionIds.has(item.sessionId)) {
            summaryBySession.set(item.sessionId, {
              ...(item.displayTitle !== undefined ? { title: item.displayTitle } : {}),
              ...(item.cwd !== undefined ? { cwd: item.cwd } : {}),
              blank: item.blank,
              updatedAt: item.updatedAt,
            })
          }
        }
      } catch (_listErr) {
        // Bounded list enrichment is best-effort; fallback to catalog & in-memory session headers.
      }
    }

    const agents = this.getAgents()
    const sessionsStore = this.host.ctx.get('sessions')

    // 1. Pending confirmations (durable clarifications + live transient tool approvals).
    const pendingConfirmations: EmployeePendingConfirmationItem[] = []
    const decisionsSvc = this.host.ctx.get('sessionDecisions') as StructuralSessionDecisionsService | undefined
    let decisionsOperational = false
    if (decisionsSvc?.catalog) {
      if (decisionsSvc.status) {
        try {
          decisionsOperational = (await decisionsSvc.status()).available
        } catch {
          decisionsOperational = false
        }
      } else {
        decisionsOperational = true
      }
    }
    if (decisionsOperational && decisionsSvc?.catalog) {
      for (const conv of conversations) {
        try {
          const views = await decisionsSvc.catalog(conv.rootSessionId)
          for (const view of views) {
            const expiresMs = Date.parse(view.expiresAtUtc)
            if (view.lifecycle !== 'open' || view.answerIndex !== 'none') continue
            if (Number.isFinite(expiresMs) && expiresMs <= now) continue
            pendingConfirmations.push({
              kind: 'clarification',
              id: view.decisionId,
              sessionId: view.sessionId,
              question: view.question,
              choicesCount: view.choices.length,
              createdAtUtc: view.createdAtUtc,
              expiresAtUtc: view.expiresAtUtc,
              suspended: view.suspended,
            })
          }
        } catch (_decisionErr) {
          // Ignore individual session read failure; other sections stay readable.
        }
      }
    }
    for (const approval of this.liveApprovals.values()) {
      if (!boundSessionIds.has(approval.sessionId)) continue
      const liveAgent = agents?.get(approval.sessionId)
      if (liveAgent && liveAgent.status === 'idle') continue
      pendingConfirmations.push({
        kind: 'tool_approval',
        id: approval.id,
        sessionId: approval.sessionId,
        toolName: approval.toolName,
        ...(approval.callId !== undefined ? { callId: approval.callId } : {}),
        ...(approval.reason !== undefined ? { reason: approval.reason } : {}),
        askedAt: approval.askedAt,
      })
    }

    // 2. Active tasks (strictly live in-memory agents with non-idle status; NEVER wakes cold agents).
    const activeTasks: EmployeeActiveTaskItem[] = []
    const activeSessionSet = new Set<SessionId>()
    for (const conv of conversations) {
      const liveAgent = agents?.get(conv.rootSessionId)
      if (!liveAgent || liveAgent.status === 'idle') continue
      activeSessionSet.add(conv.rootSessionId)
      const summary = summaryBySession.get(conv.rootSessionId)
      const liveHeader = sessionsStore?.get(conv.rootSessionId)?.header
      const cwd = summary?.cwd ?? liveHeader?.cwd
      activeTasks.push({
        sessionId: conv.rootSessionId,
        conversationId: conv.id,
        title: conv.title ?? summary?.title ?? profile.name,
        ...(cwd !== undefined ? { cwd } : {}),
        updatedAt: summary?.updatedAt ?? conv.updatedAt,
      })
    }

    // 3. Recent results (non-running bound conversations + settled schedule occurrences).
    const recentResults: EmployeeRecentResultItem[] = []
    const seenResultSessions = new Set<SessionId>()
    const scheduleClaims = this.host.listScheduleOccurrenceClaimsSync({ profileId })
    for (const claim of scheduleClaims) {
      if (claim.state === 'claimed' || claim.targetSessionId === undefined) continue
      const conv = this.host.getConversationBySessionSync(claim.targetSessionId)
      const summary = summaryBySession.get(claim.targetSessionId)
      const binding = this.host.getScheduleBindingSync(claim.scheduleId)
      const cwd = summary?.cwd ?? binding?.workspacePath
      recentResults.push({
        sessionId: claim.targetSessionId,
        ...(conv !== undefined ? { conversationId: conv.id } : {}),
        title: conv?.title ?? summary?.title ?? `${profile.name} (${claim.occurrenceAt})`,
        ...(cwd !== undefined ? { cwd } : {}),
        updatedAt: claim.settledAt ?? claim.claimedAt,
        source: 'schedule',
        outcome: claim.state,
      })
      seenResultSessions.add(claim.targetSessionId)
      if (recentResults.length >= MAX_RECENT_RESULTS) break
    }
    for (const conv of conversations) {
      if (recentResults.length >= MAX_RECENT_RESULTS) break
      if (activeSessionSet.has(conv.rootSessionId) || seenResultSessions.has(conv.rootSessionId)) continue
      const summary = summaryBySession.get(conv.rootSessionId)
      const liveSession = sessionsStore?.get(conv.rootSessionId)
      const hasContent = summary?.blank === false || (liveSession !== undefined && liveSession.seq > 0) || conv.title !== undefined
      if (!hasContent) continue
      const cwd = summary?.cwd ?? liveSession?.header.cwd
      recentResults.push({
        sessionId: conv.rootSessionId,
        conversationId: conv.id,
        title: conv.title ?? summary?.title ?? profile.name,
        ...(cwd !== undefined ? { cwd } : {}),
        updatedAt: summary?.updatedAt ?? conv.updatedAt,
        source: 'conversation',
      })
    }
    recentResults.sort((a, b) => b.updatedAt - a.updatedAt)

    // 4. Schedules strictly scoped to this employee's durable bindings.
    const schedules = await this.buildEmployeeSchedules(profileId)

    // 5. Access & Channels (P1c).
    const access = await this.buildEmployeeAccessSummary(profile, conversations, summaryBySession)

    return {
      profileId,
      fetchedAt: now,
      dispatchSuspended: this.host.isScheduleDispatchSuspended(),
      pendingConfirmations,
      activeTasks,
      recentResults: recentResults.slice(0, MAX_RECENT_RESULTS),
      schedules,
      access,
      orgHandoffs: this.host.listOrgHandoffsSync?.(profileId) ?? [],
    }
  }

  private async buildEmployeeSchedules(profileId: AssistantProfileId): Promise<readonly EmployeeScheduleItemView[]> {
    const bindings = this.host.listScheduleBindingsSync(profileId)
    if (bindings.length === 0) return []
    const scheduleSvc = this.getScheduleService()
    const entriesById = new Map<string, StructuralScheduleEntry>()
    if (scheduleSvc) {
      try {
        for (const entry of await scheduleSvc.catalog()) {
          entriesById.set(entry.id, entry)
        }
      } catch (_catalogErr) {
        // Return durable binding state even if schedule catalog read fails temporarily.
      }
    }
    const items: EmployeeScheduleItemView[] = []
    for (const binding of bindings) {
      const entry = entriesById.get(binding.scheduleId)
      const latestClaim = this.host.listScheduleOccurrenceClaimsSync({ scheduleId: binding.scheduleId })[0]
      const lastOutcome = entry?.lastDispatchAttempt?.outcome ?? latestClaim?.state
      const lastReason = entry?.lastDispatchAttempt?.reason ?? latestClaim?.reason
      const lastSettledAt = entry?.lastDispatchAttempt?.settledAt
        ?? (latestClaim?.settledAt !== undefined ? new Date(latestClaim.settledAt).toISOString() : undefined)
      items.push({
        scheduleId: binding.scheduleId,
        profileId: binding.profileId,
        title: entry?.title ?? binding.scheduleId,
        prompt: entry?.prompt ?? '',
        kind: entry?.kind ?? 'custom',
        status: entry?.status ?? 'paused',
        timeZone: entry?.timeZone ?? 'UTC',
        nextRunAt: entry?.scheduledAt ?? '',
        ...(binding.workspacePath !== undefined ? { workspacePath: binding.workspacePath } : {}),
        destinationKind: binding.destinationKind,
        ...(binding.targetSessionId !== undefined ? { targetSessionId: binding.targetSessionId } : {}),
        ...(lastOutcome !== undefined ? { lastOutcome } : {}),
        ...(lastReason !== undefined ? { lastReason } : {}),
        ...(lastSettledAt !== undefined ? { lastSettledAt } : {}),
        ...(entry?.updatedAt !== undefined ? { updatedAt: entry.updatedAt } : {}),
      })
    }
    return items
  }

  private async buildEmployeeAccessSummary(
    profile: AssistantProfile,
    conversations: readonly AssistantConversation[],
    summaryBySession: ReadonlyMap<SessionId, { title?: string; cwd?: string; blank?: boolean; updatedAt?: number }>,
  ): Promise<EmployeeAccessSummary> {
    const effective = intersectCapabilities(this.host.deploymentCapabilityCeiling(), profile.capabilities)
    const latestConv = conversations[0]
    let sessionTools: string[] = []
    let sessionSkills: { readonly name: string; readonly description: string }[] = []
    let skillsState: EmployeeAccessSummary['skillsState'] = 'pre_launch_unverified'
    let boundWorkspacePath: string | undefined

    if (latestConv !== undefined) {
      const liveSession = this.host.ctx.get('sessions')?.get(latestConv.rootSessionId)
      boundWorkspacePath = summaryBySession.get(latestConv.rootSessionId)?.cwd ?? liveSession?.header.cwd

      const liveAgent = this.getAgents()?.get(latestConv.rootSessionId) as
        | { readonly tools?: { list?: () => readonly { readonly name: string }[] } }
        | undefined
      if (liveAgent?.tools?.list) {
        sessionTools = liveAgent.tools.list()
          .map(tool => tool.name)
          .filter(name => effective.isToolPermitted(name))
          .sort()
      }

      const skillCatalog = this.host.ctx.get('sessionSkillCatalog') as StructuralSkillCatalogService | undefined
      if (skillCatalog?.list) {
        try {
          const controller = new AbortController()
          const listed = await skillCatalog.list({ sessionId: latestConv.rootSessionId }, controller.signal)
          sessionSkills = listed.skills.map(skill => ({ name: skill.name, description: skill.description }))
          skillsState = 'ready'
        } catch (_skillErr) {
          skillsState = 'unavailable'
        }
      } else {
        skillsState = 'unavailable'
      }
    }

    const channels = await this.buildChannelAccessViews(profile.id)

    return {
      profileId: profile.id,
      effectiveAllowedTools: effective.allowedTools === undefined ? null : [...effective.allowedTools].sort(),
      effectiveDisallowedTools: [...effective.disallowedTools].sort(),
      effectiveAllowedPaths: effective.allowedPaths === undefined ? null : [...effective.allowedPaths],
      allowTerminal: effective.allowTerminal,
      allowSubagents: effective.allowSubagents,
      workspaceSessionBound: latestConv !== undefined,
      ...(latestConv !== undefined ? { boundSessionId: latestConv.rootSessionId } : {}),
      ...(boundWorkspacePath !== undefined ? { boundWorkspacePath } : {}),
      sessionTools,
      sessionSkills,
      skillsState,
      channels,
    }
  }

  private async buildChannelAccessViews(profileId: AssistantProfileId): Promise<readonly EmployeeChannelAccessView[]> {
    const localBindings = this.host.getLocalImProfileBindings()
    const desktopIm = this.host.ctx.get('desktopIm') as StructuralDesktopImService | undefined

    const localByChannel = new Map<'feishu' | 'dingtalk', { enabled: boolean; phase: string }>()
    let orgConnected = false
    let cloudEmployeePresent = false
    let cloudEmployeeRevoked = false
    let feishuCloudConnected = false
    let dingtalkCloudConnected = false

    if (desktopIm) {
      if (desktopIm.list) {
        try {
          for (const row of await desktopIm.list()) {
            localByChannel.set(row.channel, { enabled: row.enabled, phase: row.phase })
          }
        } catch (_imListErr) {
          // Treat unavailable local IM snapshots as disconnected.
        }
      }
      if (desktopIm.getCloudOrgConnectionStatus) {
        try {
          const orgStatus = await desktopIm.getCloudOrgConnectionStatus()
          orgConnected = orgStatus?.connected === true
        } catch (_orgErr) {
          orgConnected = false
        }
      }
      if (orgConnected) {
        try {
          const catalog = await desktopIm.listSharedEmployees?.()
          cloudEmployeePresent = Boolean(catalog?.employees.some(emp => emp.employeeId === profileId))
        } catch (_sharedErr) {
          cloudEmployeePresent = false
        }
        try {
          const cap = await desktopIm.getCloudCapabilityStatus?.()
          if (cap) {
            const disabled = cap.disabledEmployeeIds ?? []
            const revoked = cap.revokedEmployeeIds ?? []
            cloudEmployeeRevoked = disabled.includes(profileId) || revoked.includes(profileId)
          }
        } catch (_capErr) {
          // Leave default active state if capability snapshot is unsupported.
        }
        try {
          const readiness = await desktopIm.getCloudPhaseCReadiness?.()
          feishuCloudConnected = readiness?.feishuQualified !== false
          dingtalkCloudConnected = readiness?.dingtalkQualified === true
        } catch (_phaseErr) {
          feishuCloudConnected = true
        }
        try {
          const dtStatus = await desktopIm.getCloudDingTalkStatus?.()
          if (dtStatus?.listenerState === 'connected') dingtalkCloudConnected = true
        } catch (_dtErr) {
          // Optional DingTalk org listener status.
        }
      }
    }

    const evaluatePlatform = (channel: 'feishu' | 'dingtalk'): EmployeeChannelAccessView => {
      const localSnap = localByChannel.get(channel)
      const localConnected = Boolean(
        localSnap && localSnap.enabled && localSnap.phase !== 'off' && localSnap.phase !== 'error',
      )
      const localBound = localBindings[channel] === profileId
      const cloudConnected = channel === 'feishu' ? (orgConnected && feishuCloudConnected) : (orgConnected && dingtalkCloudConnected)

      if (localBound) {
        const authorized = localConnected
        return {
          channel,
          status: authorized ? 'authorized' : 'routed',
          connected: localConnected,
          routed: true,
          authorized,
          routeOrigin: 'local_profile_binding',
          localSingleUserConnected: localConnected,
        }
      }

      if (cloudEmployeePresent && orgConnected) {
        const routed = cloudConnected
        const authorized = routed && !cloudEmployeeRevoked
        return {
          channel,
          status: authorized ? 'authorized' : (routed ? 'routed' : (localConnected ? 'connected_not_routed' : 'disconnected')),
          connected: cloudConnected || localConnected,
          routed,
          authorized,
          ...(routed ? { routeOrigin: 'cloud_employee' as const } : {}),
          ...(localConnected ? { localSingleUserConnected: true } : {}),
        }
      }

      // Single-user local IM or org connection alone NEVER grants employee routing or authorization.
      const anyConnected = localConnected || cloudConnected
      return {
        channel,
        status: anyConnected ? 'connected_not_routed' : 'disconnected',
        connected: anyConnected,
        routed: false,
        authorized: false,
        ...(localConnected ? { localSingleUserConnected: true } : {}),
      }
    }

    return [
      evaluatePlatform('feishu'),
      evaluatePlatform('dingtalk'),
      {
        channel: 'wechat',
        status: 'deferred',
        connected: false,
        routed: false,
        authorized: false,
      },
    ]
  }
}

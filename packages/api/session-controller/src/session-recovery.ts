/**
 * Thin Session remotes for local desktop assistance Recovery checks.
 * Duck-types optional `ctx.desktopAssist` so official session-controller never
 * imports the experimental overlay and never activates a Session or Agent.
 * @module @deepseek-ai/dsh-api-session-controller/session-recovery
 */

import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type {
  SessionReadRecoveryActionsRequest,
  SessionReadRecoveryActionsValue,
  SessionRecoveryActionItem,
  SessionRecoveryActionOutcome,
  SessionRunRecoveryCheckRequest,
  SessionRunRecoveryCheckValue,
} from './types.ts'

const VALID_OUTCOMES: ReadonlySet<string> = new Set<SessionRecoveryActionOutcome>([
  'verified',
  'verified-cancelled',
  'verified-unavailable',
  'not-submitted',
  'requires-user-click',
  'rejected',
  'unresolved',
])

/** Optional local Host methods supplied by `ctx.desktopAssist`. */
export interface DesktopAssistRecoverySeam {
  /**
   * Read reconciled local assistance recovery rows without activating a Session or Agent.
   * @param request - session-scoped or orphaned query.
   * @param signal - caller cancellation.
   * @returns sanitized recovery rows or unavailable status.
   */
  readRecoveryActions?(
    request: SessionReadRecoveryActionsRequest,
    signal?: AbortSignal,
  ): Promise<SessionReadRecoveryActionsValue>
  /**
   * Run one native post-termination Recovery check after fresh native confirmation.
   * @param request - target session and unresolved action identity.
   * @param signal - caller cancellation.
   * @returns terminal local check outcome without field values or authorship claims.
   */
  runRecoveryCheck?(
    request: SessionRunRecoveryCheckRequest,
    signal?: AbortSignal,
  ): Promise<SessionRunRecoveryCheckValue>
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isRecoveryOutcome(value: unknown): value is SessionRecoveryActionOutcome {
  return typeof value === 'string' && VALID_OUTCOMES.has(value)
}

function sanitizeActionItem(
  raw: unknown,
  request: SessionReadRecoveryActionsRequest,
): SessionRecoveryActionItem | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const record = raw as Record<string, unknown>
  if (!isNonEmptyString(record.sessionId)
    || !isNonEmptyString(record.actionId)
    || !isNonEmptyString(record.fieldLabel)
    || !isRecoveryOutcome(record.outcome)
    || typeof record.recoveryEligible !== 'boolean') {
    return undefined
  }
  const sessionId = brandString<SessionId>(record.sessionId)
  if (request.kind === 'session' && sessionId !== request.sessionId) return undefined
  if (request.kind === 'orphaned' && record.outcome !== 'unresolved') return undefined
  return {
    sessionId,
    actionId: record.actionId,
    fieldLabel: record.fieldLabel,
    outcome: record.outcome,
    recoveryEligible: record.outcome === 'unresolved' && record.recoveryEligible,
  }
}

function sanitizeCheckResult(raw: unknown): SessionRunRecoveryCheckValue {
  if (typeof raw !== 'object' || raw === null) return { status: 'unavailable' }
  const record = raw as Record<string, unknown>
  if (record.status === 'checked' && typeof record.empty === 'boolean') {
    return { status: 'checked', empty: record.empty }
  }
  if (record.status === 'cancelled' || record.status === 'manual-inspection' || record.status === 'unavailable') {
    return { status: record.status }
  }
  return { status: 'unavailable' }
}

/** Local Recovery Remote wrapper owned by Session Controller. */
export class SessionRecoveryController {
  /** @param ctx - Host context carrying optional `ctx.desktopAssist`. */
  constructor(private readonly ctx: Context) {}

  /**
   * Read reconciled local recovery actions without launching or resuming a Session or Agent.
   * @param request - session-scoped or orphaned query.
   * @param signal - caller cancellation.
   * @returns sanitized local recovery rows, or `{ status: 'unavailable' }` when absent.
   */
  async readRecoveryActions(
    request: SessionReadRecoveryActionsRequest,
    signal: AbortSignal,
  ): Promise<SessionReadRecoveryActionsValue> {
    signal.throwIfAborted()
    const normalized = validateReadRequest(request)
    const assist = this.ctx.get('desktopAssist') as DesktopAssistRecoverySeam | undefined
    if (assist?.readRecoveryActions === undefined) {
      return { status: 'unavailable' }
    }
    try {
      const result = await assist.readRecoveryActions(normalized, signal)
      signal.throwIfAborted()
      if (result.status !== 'ok' || !Array.isArray(result.actions)) {
        return { status: 'unavailable' }
      }
      const actions: SessionRecoveryActionItem[] = []
      for (const item of result.actions) {
        const sanitized = sanitizeActionItem(item, normalized)
        if (sanitized !== undefined) actions.push(sanitized)
      }
      return { status: 'ok', actions }
    } catch (error: unknown) {
      if (signal.aborted) {
        throw new RemoteError('gateway/cancelled', 'recovery action read was aborted', {})
      }
      if (error instanceof RemoteError) throw error
      return { status: 'unavailable' }
    }
  }

  /**
   * Request one native post-termination Recovery check without activating any Session or Agent.
   * @param request - session and unresolved action identity.
   * @param signal - caller cancellation.
   * @returns terminal local check outcome, or `{ status: 'unavailable' }` when absent.
   */
  async runRecoveryCheck(
    request: SessionRunRecoveryCheckRequest,
    signal: AbortSignal,
  ): Promise<SessionRunRecoveryCheckValue> {
    signal.throwIfAborted()
    if (!isNonEmptyString(request.sessionId) || !isNonEmptyString(request.actionId)) {
      throw new RemoteError('gateway/bad-request', 'sessionId and actionId must be non-empty strings', {})
    }
    const assist = this.ctx.get('desktopAssist') as DesktopAssistRecoverySeam | undefined
    if (assist?.runRecoveryCheck === undefined) {
      return { status: 'unavailable' }
    }
    try {
      const result = await assist.runRecoveryCheck({
        sessionId: request.sessionId,
        actionId: request.actionId,
      }, signal)
      signal.throwIfAborted()
      return sanitizeCheckResult(result)
    } catch (error: unknown) {
      if (signal.aborted) {
        throw new RemoteError('gateway/cancelled', 'recovery check was aborted', {})
      }
      if (error instanceof RemoteError) throw error
      return { status: 'unavailable' }
    }
  }
}

function validateReadRequest(request: SessionReadRecoveryActionsRequest): SessionReadRecoveryActionsRequest {
  if (request.kind === 'orphaned') return { kind: 'orphaned' }
  // oxlint-disable-next-line typescript/no-unnecessary-condition -- Wire callers can submit untyped JSON.
  if (request.kind === 'session' && isNonEmptyString(request.sessionId)) {
    return { kind: 'session', sessionId: request.sessionId }
  }
  throw new RemoteError('gateway/bad-request', 'invalid recovery action query', {})
}

/**
 * Incremental Session projection tracking per-member actual request routes,
 * turn receipt, execution state, and turn-scoped settlement outcomes.
 * @module @deepseek-ai/dsh-experimental-agent-team/member-execution
 */

import { z } from 'zod'
import { lastAssistantStreamChunk } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, LlmFailure } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'

/** Serialized provider/model/effort route observed on a session. */
export interface ProjectedRoute {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** Serialized execution failure captured for the latest turn. */
export interface ProjectedFailure {
  readonly code?: string
  readonly status?: number
  readonly message: string
}

/** Host-only incremental execution state folded from one Session's committed log. */
export interface MemberExecutionState {
  readonly lastActualRoute: ProjectedRoute | null
  readonly lastReceiptSeq: number | null
  readonly lastReceiptKind: string | null
  readonly lastReceiptMessageId: string | null
  readonly activeTurn: number | null
  readonly currentTurnAssistantText: string | null
  readonly currentTurnFailure: ProjectedFailure | null
  readonly settledTurn: number | null
  readonly settledEndSeq: number | null
  readonly settledOutcome: 'completed' | 'failed' | null
  readonly settledSummary: string | null
  readonly settledError: ProjectedFailure | null
  readonly legacyAssistantText: string | null
}

const routeSchema: z.ZodType<ProjectedRoute> = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  reasoningEffort: z.string().min(1).optional(),
}).strict().transform((value): ProjectedRoute => ({
  provider: value.provider,
  model: value.model,
  ...(value.reasoningEffort === undefined ? {} : { reasoningEffort: value.reasoningEffort }),
}))

const failureSchema: z.ZodType<ProjectedFailure> = z.object({
  code: z.string().min(1).optional(),
  status: z.number().int().optional(),
  message: z.string(),
}).strict().transform((value): ProjectedFailure => ({
  ...(value.code === undefined ? {} : { code: value.code }),
  ...(value.status === undefined ? {} : { status: value.status }),
  message: value.message,
}))

const memberExecutionStateSchema: z.ZodType<MemberExecutionState> = z.object({
  lastActualRoute: routeSchema.nullable(),
  lastReceiptSeq: z.number().int().nullable(),
  lastReceiptKind: z.string().nullable(),
  lastReceiptMessageId: z.string().nullable(),
  activeTurn: z.number().int().nullable(),
  currentTurnAssistantText: z.string().nullable(),
  currentTurnFailure: failureSchema.nullable(),
  settledTurn: z.number().int().nullable(),
  settledEndSeq: z.number().int().nullable(),
  settledOutcome: z.enum(['completed', 'failed']).nullable(),
  settledSummary: z.string().nullable(),
  settledError: failureSchema.nullable(),
  legacyAssistantText: z.string().nullable(),
}).strict()

function emptyMemberExecutionState(): MemberExecutionState {
  return {
    lastActualRoute: null,
    lastReceiptSeq: null,
    lastReceiptKind: null,
    lastReceiptMessageId: null,
    activeTurn: null,
    currentTurnAssistantText: null,
    currentTurnFailure: null,
    settledTurn: null,
    settledEndSeq: null,
    settledOutcome: null,
    settledSummary: null,
    settledError: null,
    legacyAssistantText: null,
  }
}

const SAFE_FAILURE_CODE = /^[A-Z0-9_:-]{1,40}$/u

const CATEGORY_FAILURE_MESSAGES: Record<string, string> = {
  RATE_LIMIT: 'Too many requests',
  UNAUTHORIZED: 'Authentication failed',
  AUTH_ERROR: 'Authentication failed',
  FORBIDDEN: 'Access forbidden by model provider',
  MODEL_NOT_FOUND: 'Requested model or endpoint not found',
  NOT_FOUND: 'Requested model or endpoint not found',
  TIMEOUT: 'Model request timed out',
  ETIMEDOUT: 'Model request timed out',
  CONTEXT_LENGTH_EXCEEDED: 'Context length exceeded',
  CONTENT_FILTER: 'Request blocked by content policy',
  NETWORK_ERROR: 'Network error reaching model provider',
  ECONNREFUSED: 'Network error reaching model provider',
  ECONNRESET: 'Network error reaching model provider',
  ENOTFOUND: 'Network error reaching model provider',
  INVALID_REQUEST: 'Invalid model request',
  BAD_REQUEST: 'Invalid model request',
  ABORTED: 'Model request aborted',
  CANCELLED: 'Model request aborted',
  INTERRUPTED: 'Turn stopped before completion',
  'TOOL-LIMIT': 'Turn stopped at tool limit',
  TOOL_LIMIT: 'Turn stopped at tool limit',
  OVERLOADED: 'Model provider temporarily unavailable',
  PROVIDER_UNAVAILABLE: 'Model provider temporarily unavailable',
  PROVIDER_ERROR: 'Model request failed',
}

function normalizeFailureCode(rawCode: string | undefined, status: number | undefined): string {
  const cleaned = rawCode?.trim().toUpperCase()
  if (cleaned && cleaned !== 'UNKNOWN' && SAFE_FAILURE_CODE.test(cleaned)) {
    return cleaned
  }
  if (status === 429) return 'RATE_LIMIT'
  if (status === 401) return 'UNAUTHORIZED'
  if (status === 403) return 'FORBIDDEN'
  if (status === 404) return 'MODEL_NOT_FOUND'
  if (status === 408 || status === 504) return 'TIMEOUT'
  if (status === 400 || status === 422) return 'INVALID_REQUEST'
  if (status !== undefined && status >= 500) return 'PROVIDER_UNAVAILABLE'
  return 'PROVIDER_ERROR'
}

/**
 * Map a raw provider or turn failure into a bounded, credential- and URL-free category record.
 * @param failure - raw LLM or turn failure fields.
 * @returns sanitized failure record preserving HTTP status and canonical error category.
 */
export function sanitizeProviderFailure(failure: {
  readonly code?: string | undefined
  readonly status?: number | undefined
  readonly message?: string | undefined
}): ProjectedFailure {
  const status = typeof failure.status === 'number' && Number.isInteger(failure.status) ? failure.status : undefined
  const code = normalizeFailureCode(failure.code, status)
  const message =
    CATEGORY_FAILURE_MESSAGES[code]
    ?? (status === 429
      ? 'Too many requests'
      : status !== undefined && status >= 500
        ? 'Model provider temporarily unavailable'
        : 'Model request failed')
  return {
    code,
    ...(status !== undefined ? { status } : {}),
    message,
  }
}

/**
 * Format a sanitized provider failure for coordinator, transcript, and UI diagnostics.
 * @param failure - raw or already sanitized failure record.
 * @returns deterministic human-readable summary with HTTP status and category, free of upstream response bodies.
 */
export function formatProviderFailureSummary(failure: {
  readonly code?: string | undefined
  readonly status?: number | undefined
  readonly message?: string | undefined
}): string {
  const sanitized = sanitizeProviderFailure(failure)
  const prefix = [
    sanitized.status !== undefined ? String(sanitized.status) : undefined,
    sanitized.code,
  ].filter(Boolean).join(' ')
  return prefix ? `${prefix}: ${sanitized.message}` : sanitized.message
}

function extractText(content: readonly ContentBlock[]): string {
  return content.flatMap(block => block.type === 'text' ? [block.text.trim()] : []).filter(Boolean).join('\n')
}

function boundSummary(text: string): string {
  return text.length > 500 ? `${text.slice(0, 497)}...` : text
}

function toFailure(failure: LlmFailure): ProjectedFailure {
  return sanitizeProviderFailure(failure)
}

function mergeFailure(
  primary: ProjectedFailure | null,
  fallback: ProjectedFailure | null,
): ProjectedFailure | null {
  if (primary === null) return fallback === null ? null : sanitizeProviderFailure(fallback)
  if (fallback === null) return sanitizeProviderFailure(primary)
  const code = primary.code && primary.code !== 'UNKNOWN' && primary.code !== 'PROVIDER_ERROR'
    ? primary.code
    : fallback.code ?? primary.code
  const status = primary.status ?? fallback.status
  return sanitizeProviderFailure({ code, status })
}

function applyEvent(state: MemberExecutionState, event: SessionEvent): MemberExecutionState {
  switch (event.type) {
    case 'user/message': {
      const source = event.data.source
      const messageId = source.kind === 'team-message' ? String(source.messageId) : null
      return {
        ...state,
        lastReceiptSeq: event.seq,
        lastReceiptKind: source.kind,
        lastReceiptMessageId: messageId,
      }
    }
    case 'request/header': {
      const cfg = event.data.header.config
      const nextRoute: ProjectedRoute = {
        provider: cfg.provider,
        model: cfg.model,
        ...(cfg.reasoningEffort !== undefined && event.data.header.adapterDefaults?.reasoningEffort !== true
          ? { reasoningEffort: String(cfg.reasoningEffort) }
          : {}),
      }
      if (
        state.lastActualRoute !== null
        && state.lastActualRoute.provider === nextRoute.provider
        && state.lastActualRoute.model === nextRoute.model
        && state.lastActualRoute.reasoningEffort === nextRoute.reasoningEffort
      ) {
        return state
      }
      return {
        ...state,
        lastActualRoute: nextRoute,
      }
    }
    case 'turn/start':
      return {
        ...state,
        activeTurn: event.data.turn,
        currentTurnAssistantText: null,
        currentTurnFailure: null,
      }
    case 'assistant/attempt': {
      const finish = lastAssistantStreamChunk(event.data.stream, 'finish')
      if (finish?.reason.kind === 'error') {
        return {
          ...state,
          currentTurnFailure: toFailure(finish.reason.failure),
        }
      }
      return state
    }
    case 'assistant/message': {
      const text = extractText(event.data.message.content)
      const summary = text.length > 0 ? boundSummary(text) : null
      if (state.activeTurn === null) {
        // Legacy test logs may append assistant/message directly without turn/start.
        return summary === null ? state : { ...state, legacyAssistantText: summary }
      }
      return {
        ...state,
        currentTurnAssistantText: summary ?? state.currentTurnAssistantText,
        currentTurnFailure: null,
      }
    }
    case 'turn/end': {
      const reason = event.data.reason
      const turn = event.data.turn
      if (reason.kind === 'completed' || reason.kind === 'max-tokens') {
        return {
          ...state,
          activeTurn: null,
          currentTurnAssistantText: null,
          currentTurnFailure: null,
          settledTurn: turn,
          settledEndSeq: event.seq,
          settledOutcome: 'completed',
          settledSummary: state.currentTurnAssistantText,
          settledError: null,
          legacyAssistantText: null,
        }
      }
      const turnError: ProjectedFailure | null = reason.kind === 'error'
        ? mergeFailure(toFailure(reason.error), state.currentTurnFailure)
        : mergeFailure(
          {
            code: reason.kind.toUpperCase(),
            message: `Turn ended with ${reason.kind}`,
          },
          state.currentTurnFailure,
        )
      return {
        ...state,
        activeTurn: null,
        currentTurnAssistantText: null,
        currentTurnFailure: null,
        settledTurn: turn,
        settledEndSeq: event.seq,
        settledOutcome: 'failed',
        settledSummary: null,
        settledError: turnError,
        legacyAssistantText: null,
      }
    }
    default:
      return state
  }
}

/** Host-only Session projection tracking member actual route, receipt, and turn settlement. */
export const memberExecutionProjectionDefinition: ProjectionDefinition<'teamMemberExecution', MemberExecutionState> = {
  key: 'teamMemberExecution',
  stateVersion: 1,
  stateSchema: memberExecutionStateSchema,
  init: () => emptyMemberExecutionState(),
  apply: applyEvent,
}

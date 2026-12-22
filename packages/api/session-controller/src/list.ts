/** Cold-safe Session list and search projection. */

import { performance } from 'node:perf_hooks'
import { scheduler } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type { ImageAttachmentLimits } from '@deepseek-ai/dsh-attachment'
import type { Session, SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle, ProjectionSnapshot } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-session-projection-cache'
import { SessionQueryError, type SessionSearchCursor } from '@deepseek-ai/dsh-session-query'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'
import { isReservedReadOnlyPreset, readOnlyHistoryPolicyFor } from './agent.ts'
import {
  SESSION_SEARCH_RESULT_LIMIT,
  SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS,
} from './types.ts'
import type {
  SessionListMetadata, SessionProjectionHints, SessionProjectionValues, SessionSearchItem,
  SessionSearchValue, SessionSummary,
} from './types.ts'

const SEARCH_PROVIDER_CALL_LIMIT = 100
const SESSION_SEARCH_QUERY_MAX_CHARS = 500
const MESSAGE_TYPES = new Set(['user/message', 'assistant/message'])

interface ReadOnlyHistoryDecision {
  readonly visible: boolean
  readonly readOnly: true
  readonly displayTitle?: string
}

interface PreparedReadOnlyHistoryEvaluator {
  evaluateHeader(header: SessionHeader): ReadOnlyHistoryDecision
}

const sessionListMetadataSchema: z.ZodType<SessionListMetadata> = z.object({
  blank: z.boolean(),
  lastPromptAt: z.number().nullable(),
})

const imageLimitsSchema = z.object({
  maxImageBytes: z.number().int().positive(),
  maxImagesPerMessage: z.number().int().positive(),
  maxMessageImageBytes: z.number().int().positive(),
  maxImagePixels: z.number().int().positive(),
  maxImageDimension: z.number().int().positive(),
  mediaTypes: z.array(z.string()),
}) as unknown as z.ZodType<ImageAttachmentLimits>

/**
 * Advance the Session-list metadata projection by one committed event.
 * @param state - metadata before the event.
 * @param event - next committed Session event.
 * @returns the original or advanced metadata value.
 */
export function applySessionListMetadata(
  state: SessionListMetadata,
  event: SessionEvent,
): SessionListMetadata {
  const blank = state.blank && event.type !== 'turn/start'
  const lastPromptAt = event.type === 'user/message' && event.data.source.kind === 'user'
    ? event.time
    : state.lastPromptAt
  return blank === state.blank && lastPromptAt === state.lastPromptAt
    ? state
    : { blank, lastPromptAt }
}

/**
 * Return the longest prefix containing at most `maximum` Unicode code points.
 * @param value - source text.
 * @param maximum - maximum number of Unicode code points.
 * @returns the source text or its longest allowed prefix.
 */
export function truncateUnicodeCodePoints(value: string, maximum: number): string {
  let count = 0
  let end = 0
  for (const codePoint of value) {
    if (count === maximum) return value.slice(0, end)
    count++
    end += codePoint.length
  }
  return value
}

const sessionListMetadata = new WeakMap<Context, ProjectionHandle<SessionListMetadata>>()

/**
 * Read the list metadata fold when this package has registered it.
 * @param ctx - Host context that constructed {@link ApiSessionList}.
 * @param session - live Session.
 * @returns the fold, or undefined before registration.
 */
export function sessionListMetadataOf(ctx: Context, session: Session): SessionListMetadata | undefined {
  return sessionListMetadata.get(ctx)?.stateOf(session)
}

/** Owns list projection registration, bounded cold summaries, and authorized search. */
export class ApiSessionList {
  /** Resolves after both list projections are registered. */
  readonly ready: Promise<void>

  /**
   * @param ctx - Host context carrying Session, query, persistence, and projection services.
   * @param workSliceMs - Resolved positive integral list-work budget in milliseconds.
   */
  constructor(private readonly ctx: Context, private readonly workSliceMs: number) {
    this.ready = this.open(ctx)
  }

  /** Register list projections and release them with the constructing fiber. */
  private async open(ctx: Context): Promise<void> {
    const registration = ctx.effect(async () => {
      const metadata = await ctx.sessionProjections.register<'sessionListMetadata', SessionListMetadata>({
        key: 'sessionListMetadata',
        stateSchema: sessionListMetadataSchema,
        init: () => ({ blank: true, lastPromptAt: null }),
        apply: applySessionListMetadata,
        wire: { viewSchema: sessionListMetadataSchema, view: state => state },
        stateVersion: 1,
      })
      sessionListMetadata.set(ctx, metadata)
      return async () => {
        if (sessionListMetadata.get(ctx) === metadata) sessionListMetadata.delete(ctx)
        await metadata.dispose()
      }
    }, 'session-list metadata projection')
    ctx.inject(['attachments'], async (attachmentCtx) => {
      await attachmentCtx.effect(async () => {
        const images = await ctx.sessionProjections.register<'imageLimits', null>({
          key: 'imageLimits',
          stateSchema: z.null(),
          init: () => null,
          apply: state => state,
          wire: {
            viewSchema: imageLimitsSchema,
            view: () => attachmentCtx.attachments.imageLimits,
          },
          stateVersion: 1,
        })
        return () => images.dispose()
      }, 'session-list image limits projection')
    })
    await registration
  }

  /**
   * Build one current attached-Session summary.
   * @param session - attached Session to summarize.
   * @returns current list metadata and available projections.
   */
  summaryFor(session: Session): SessionSummary {
    const projections = this.projectionsFor(session.header, session)
    const metadata = projections?.values.sessionListMetadata
    const hidden = this.isHiddenSession(session.id)
    return {
      sessionId: session.id,
      updatedAt: updatedAt(session.header, metadata),
      agentAvailable: this.ctx.agents.get(session.id)?.session === session,
      running: this.ctx.agents.get(session.id)?.status === 'running',
      blank: metadata?.blank ?? session.seq === 0,
      ...(hidden ? { hidden: true } : {}),
      ...listFields(session.header),
      ...(projections === undefined ? {} : { projections }),
    }
  }

  /**
   * Read every visible attached and persisted Session without activating an Agent.
   * @param signal - optional cancellation for persistence reads and summary generation.
   * @returns visible Session summaries ordered by activity.
   */
  async list(signal?: AbortSignal): Promise<SessionSummary[]> {
    signal?.throwIfAborted()
    const records = await this.ctx.sessionQuery.listSessions(signal)
    signal?.throwIfAborted()
    const items: SessionSummary[] = []
    const cold: Array<{
      readonly header: SessionHeader
      readonly readOnlyEval: { readonly visible: boolean; readonly readOnly: true; readonly displayTitle?: string } | undefined
    }> = []
    const preparedPolicies = new Map<string, PreparedReadOnlyHistoryEvaluator | null>()
    let yieldDeadline = performance.now() + this.workSliceMs
    for (const record of records) {
      signal?.throwIfAborted()
      const live = this.ctx.sessions.get(record.header.id)
      if (live !== undefined) {
        if (!isReservedReadOnlyPreset(this.ctx, live.header.agentPreset)) {
          items.push(this.summaryFor(live))
        } else {
          const readOnlyEval = await this.evaluateReadOnlyHistoryPrepared(live.header, preparedPolicies, signal)
          if (readOnlyEval?.visible === true) {
            cold.push({ header: live.header, readOnlyEval })
          }
        }
      } else {
        const readOnlyEval = await this.evaluateReadOnlyHistoryPrepared(record.header, preparedPolicies, signal)
        if (readOnlyEval !== undefined) {
          if (readOnlyEval.visible) {
            cold.push({ header: record.header, readOnlyEval })
          }
        } else if (record.header.agentPreset !== 'desktop-assist' && record.header.cwd !== undefined) {
          cold.push({ header: record.header, readOnlyEval: undefined })
        }
      }
      if (performance.now() >= yieldDeadline) {
        await scheduler.yield()
        signal?.throwIfAborted()
        yieldDeadline = performance.now() + this.workSliceMs
      }
    }
    for (const entry of cold) {
      signal?.throwIfAborted()
      items.push(this.summarizeCold(entry.header, entry.readOnlyEval))
      if (performance.now() >= yieldDeadline) {
        await scheduler.yield()
        signal?.throwIfAborted()
        yieldDeadline = performance.now() + this.workSliceMs
      }
    }
    signal?.throwIfAborted()
    items.sort((left, right) => right.updatedAt - left.updatedAt)
    return items
  }

  private async evaluateReadOnlyHistoryPrepared(
    header: SessionHeader,
    cache: Map<string, PreparedReadOnlyHistoryEvaluator | null>,
    signal?: AbortSignal,
  ): Promise<ReadOnlyHistoryDecision | undefined> {
    const preset = header.agentPreset
    if (preset === undefined) return undefined
    let evaluator = cache.get(preset)
    if (evaluator === undefined) {
      const policy = readOnlyHistoryPolicyFor(this.ctx, preset)
      if (policy === undefined) {
        cache.set(preset, null)
        return undefined
      }
      evaluator = policy.prepareOperation !== undefined
        ? await policy.prepareOperation(signal)
        : policy
      cache.set(preset, evaluator)
    }
    return evaluator === null ? undefined : evaluator.evaluateHeader(header)
  }

  private summarizeCold(
    header: SessionHeader,
    readOnlyEval?: { readonly visible: boolean; readonly readOnly: true; readonly displayTitle?: string },
  ): SessionSummary {
    const projections = this.projectionsFor(header, undefined)
    const metadata = projections?.values.sessionListMetadata
    const hidden = this.isHiddenSession(header.id)
    return {
      sessionId: header.id,
      updatedAt: updatedAt(header, metadata),
      agentAvailable: false,
      running: false,
      // A large, metadata-less, or inaccessible cache miss remains unknown and visible.
      blank: metadata?.blank ?? false,
      ...(hidden ? { hidden: true } : {}),
      ...(readOnlyEval?.readOnly ? { readOnly: true } : {}),
      ...(readOnlyEval?.displayTitle === undefined ? {} : { displayTitle: readOnlyEval.displayTitle }),
      ...listFields(header),
      ...(projections === undefined ? {} : { projections }),
    }
  }

  private isHiddenSession(sessionId: SessionId): boolean {
    const media = this.ctx.get('desktopMedia') as { isDedicatedProjectSession?: (id: SessionId) => boolean } | undefined
    return media?.isDedicatedProjectSession?.(sessionId) === true
  }

  /**
   * Search current visible message content without activating any matching Session.
   * @param query - literal message-content query.
   * @param signal - cancellation for list and search reads.
   * @returns authorized bounded Session search results.
   */
  async search(query: string, signal: AbortSignal): Promise<SessionSearchValue> {
    const normalizedQuery = normalizeSearchQuery(query)
    signal.throwIfAborted()
    const provider = this.ctx.get('sessionQuery')
    if (provider === undefined) {
      throw new RemoteError(
        'gateway/internal',
        'session search is unavailable: this deployment does not mount @deepseek-ai/dsh-session-query',
        {},
      )
    }
    try {
      const visible = await provider.listSessions(signal)
      signal.throwIfAborted()
      const preparedPolicies = new Map<string, PreparedReadOnlyHistoryEvaluator | null>()
      const visibleIds = new Set<SessionId>()
      for (const record of visible) {
        signal.throwIfAborted()
        if (this.isHiddenSession(record.header.id)) continue
        const readOnlyEval = await this.evaluateReadOnlyHistoryPrepared(record.header, preparedPolicies, signal)
        if (readOnlyEval !== undefined) {
          if (readOnlyEval.visible) visibleIds.add(record.header.id)
        } else if (record.header.agentPreset !== 'desktop-assist' && record.header.cwd !== undefined) {
          visibleIds.add(record.header.id)
        }
      }
      if (visibleIds.size === 0) return { items: [], hasMore: false }
      const authorized: SessionSearchItem[] = []
      const acceptedIds = new Set<SessionId>()
      const seenCursors = new Set<SessionSearchCursor>()
      let cursor: SessionSearchCursor | undefined
      let providerCalls = 0
      let pageLimit = SESSION_SEARCH_RESULT_LIMIT
      while (authorized.length <= SESSION_SEARCH_RESULT_LIMIT) {
        signal.throwIfAborted()
        if (providerCalls >= SEARCH_PROVIDER_CALL_LIMIT) {
          throw new Error(`session search provider exceeded the ${SEARCH_PROVIDER_CALL_LIMIT}-call work budget`)
        }
        providerCalls++
        const requestedCursor = cursor
        const requestedLimit = pageLimit
        let page
        try {
          page = await provider.searchSessions({
            query: normalizedQuery,
            eventFilters: [
              { kind: 'type', values: ['user/message', 'assistant/message'] },
              { kind: 'surface', values: ['current'] },
            ],
            limit: requestedLimit,
            ...(requestedCursor === undefined ? {} : { cursor: requestedCursor }),
          }, { signal })
          signal.throwIfAborted()
        } catch (error: unknown) {
          signal.throwIfAborted()
          if (requestedCursor === undefined
            && error instanceof SessionQueryError
            && error.code === 'SESSION_QUERY_INVALID_LIMIT'
            && requestedLimit > 1) {
            pageLimit = Math.max(1, Math.floor(requestedLimit / 2))
            continue
          }
          if (requestedCursor !== undefined
            && error instanceof SessionQueryError
            && error.code === 'SESSION_QUERY_STALE_CURSOR') {
            authorized.length = 0
            acceptedIds.clear()
            seenCursors.clear()
            cursor = undefined
            continue
          }
          throw error
        }
        if (page.items.length > requestedLimit) {
          throw new Error(`session search provider returned ${String(page.items.length)} items; maximum is ${String(requestedLimit)}`)
        }
        for (const hit of page.items) {
          if (authorized.length > SESSION_SEARCH_RESULT_LIMIT) continue
          if (!visibleIds.has(hit.header.id)
            || hit.bestMatch.sessionId !== hit.header.id
            || hit.bestMatch.surface !== 'current'
            || !MESSAGE_TYPES.has(hit.bestMatch.type)
            || acceptedIds.has(hit.header.id)) continue
          acceptedIds.add(hit.header.id)
          authorized.push({
            sessionId: hit.header.id,
            snippet: truncateUnicodeCodePoints(hit.bestMatch.snippet, SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS),
          })
        }
        if (page.nextCursor !== undefined) {
          if (seenCursors.has(page.nextCursor)) {
            throw new Error('session search provider repeated a continuation cursor')
          }
          seenCursors.add(page.nextCursor)
        }
        if (authorized.length > SESSION_SEARCH_RESULT_LIMIT || page.nextCursor === undefined) break
        cursor = page.nextCursor
      }
      return {
        items: authorized.slice(0, SESSION_SEARCH_RESULT_LIMIT),
        hasMore: authorized.length > SESSION_SEARCH_RESULT_LIMIT,
      }
    } catch (error: unknown) {
      signal.throwIfAborted()
      if (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_ABORTED') {
        throw new RemoteError('gateway/cancelled', 'session search was aborted', {})
      }
      throw new RemoteError('gateway/internal', `session search failed: ${String(error)}`, {})
    }
  }

  private projectionsFor(
    header: SessionHeader,
    session: Session | undefined,
  ): SessionProjectionHints | undefined {
    try {
      if (session !== undefined) {
        // The live registry computed the block for this Session: its watermark
        // shares the sequence space of the Session's baselines and frames.
        // Listing hints stay partial. snapshot() would materialize omitted cells and change the sequenced column.
        // oxlint-disable-next-line typescript/no-deprecated -- partial list cache, not a behavior decision
        return hintsOf('sequenced', this.ctx.sessionProjections.cachedSnapshot(session))
      }
      // A cold row reads the persisted cache by header alone; the cache serves
      // seeded and unseeded lifecycles alike because a listing never seeds a
      // fold. The watermark is the stored record's own.
      const cache = this.ctx.get('sessionProjectionCache')
      return hintsOf('cached', cache?.cachedSnapshot(header) ?? cache?.cachedPredecessorTitle(header))
    } catch (error) {
      this.ctx.logger.warn(
        `api-session.list: projection column for "${header.id}" failed; serving the row without it: ${String(error)}`,
      )
      return undefined
    }
  }
}

/**
 * Wrap one projection block as Session-list hints of the named sequence space.
 * @param kind - which sequence space the block's watermark belongs to.
 * @param block - the block, or `undefined` when no source served one.
 * @returns the hints, or `undefined` when the block is absent or carries no value.
 */
function hintsOf(
  kind: SessionProjectionHints['kind'],
  block: ProjectionSnapshot | undefined,
): SessionProjectionHints | undefined {
  if (block === undefined || Object.keys(block.values).length === 0) return undefined
  // Listing hints contain every wire value the source currently holds but
  // remain partial: missing cells and cache rows are never materialized here.
  return { kind, asOfSeq: block.asOfSeq, values: block.values as SessionProjectionValues }
}

function normalizeSearchQuery(query: string): string {
  const normalized = query.trim()
  if (normalized.length === 0) {
    throw new RemoteError('gateway/bad-request', 'session search query must not be empty', {})
  }
  if (normalized.length > SESSION_SEARCH_QUERY_MAX_CHARS) {
    throw new RemoteError(
      'gateway/bad-request',
      `session search query must contain at most ${SESSION_SEARCH_QUERY_MAX_CHARS} UTF-16 code units`,
      {},
    )
  }
  if (normalized.includes('\0')) {
    throw new RemoteError('gateway/bad-request', 'session search query must not contain NUL', {})
  }
  return normalized
}

function updatedAt(header: SessionHeader, metadata: SessionListMetadata | undefined): number {
  return Math.max(header.createdAt, metadata?.lastPromptAt ?? 0)
}

function listFields(header: SessionHeader): {
  readonly parentSessionId?: SessionId
  readonly origin?: 'subagent'
  readonly cwd?: string
} {
  return {
    ...(header.parentSession === undefined ? {} : { parentSessionId: header.parentSession }),
    ...(header.origin === undefined ? {} : { origin: header.origin }),
    ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
  }
}

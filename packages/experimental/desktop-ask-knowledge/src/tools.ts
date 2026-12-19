/**
 * ask_knowledge_retrieve / ask_knowledge_lookup / ask_knowledge_read.
 * Implements wiki-first answering, same-turn attempt receipts, and source fallback.
 * @module @deepseek-ai/dsh-experimental-desktop-ask-knowledge/tools
 */

import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { knowledgeResultBytes, resolveResultBounds } from './result-bounds.ts'
import type { Session } from '@deepseek-ai/dsh-session'
import type {
  AskKnowledgeNavigation,
  AskKnowledgeNeighbors,
  PassageReadRequest,
  PassageSearchItem,
  PassageSearchRequest,
  PassageSearchResult,
  WikiLookupRequest,
  WikiLookupResult,
} from './document-retrieve.ts'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  AskKnowledgeError,
  AskKnowledgeLibraryId,
  foldAskKnowledgeBindings,
  parseAskKnowledgeLookupTerm,
  parseAskKnowledgeTerms,
} from '@deepseek-ai/dsh-host-ask-knowledge'
import type { AskKnowledge, AskKnowledgeBinding, AskKnowledgeLookup } from '@deepseek-ai/dsh-host-ask-knowledge'
import type { AskKnowledgeHomeConfig } from './knowledge-home.ts'
import {
  cleanDigest,
  findAuthorizedSessionAttachments,
  getOrConvertSessionAttachment,
  readSessionAttachment,
  resolveAuthorizedAttachment,
  searchSessionAttachment,
} from './session-attachments.ts'

const TERMS_ERROR = '请改用 1 到 6 个专名，不要整句。'
const UNBOUND_ERROR = '先在上方挂上一个知识库。'

/** Typed failure for same-turn wiki attempt receipt verification. */
export class WikiAttemptError extends Error {
  /** Stable tool denial code. */
  readonly code: 'wiki-attempt-required' | 'wiki-attempt-invalid' | 'wiki-attempt-stale'
  constructor(code: 'wiki-attempt-required' | 'wiki-attempt-invalid' | 'wiki-attempt-stale', message: string) {
    super(message)
    this.name = 'WikiAttemptError'
    this.code = code
  }
}


/** Pluggable passage and wiki providers passed to tool registration. */
export interface AskKnowledgeToolPassages {
  search(request: PassageSearchRequest, signal?: AbortSignal): Promise<PassageSearchResult>
  read(request: PassageReadRequest, signal?: AbortSignal): Promise<PassageSearchResult>
  lookup?(request: WikiLookupRequest, signal?: AbortSignal): Promise<WikiLookupResult>
}

/** Issued wiki receipt metadata; only a corresponding logged result authorizes source access. */
export interface WikiAttemptReceipt {
  readonly attemptId: string
  readonly libraryId: string
  readonly sessionId: string
  readonly turn: number
  readonly timestamp: number
  readonly status: 'hit' | 'no-hit' | 'unavailable'
  readonly query: readonly string[]
}

/** Store and mechanical validator for same-turn wiki attempt receipts. */
export class WikiAttemptStore {
  private readonly receipts = new Map<string, WikiAttemptReceipt>()

  /** Record a pending receipt for diagnostics; logged history remains authoritative.
   * @param receipt - issued wiki receipt.
   */
  record(receipt: WikiAttemptReceipt): void {
    this.receipts.set(receipt.attemptId, receipt)
    if (this.receipts.size > 1000) {
      const now = Date.now()
      for (const [id, r] of this.receipts) {
        if (now - r.timestamp > 3600_000) this.receipts.delete(id)
      }
    }
  }

  /** Retrieve a pending receipt.
   * @param attemptId - receipt identity.
   * @returns issued receipt, when present in this runtime.
   */
  get(attemptId: string): WikiAttemptReceipt | undefined {
    return this.receipts.get(attemptId)
  }

  /**
   * Mechanically verify an attempt receipt.
   * @param attemptId - pending receipt identity.
   * @param sessionId - expected session.
   * @param libraryId - expected library.
   * @param turn - current turn.
   * @returns matching issued receipt; durable source admission is checked separately.
   */
  verifyAttempt(attemptId: string, sessionId: string, libraryId: string, turn: number): WikiAttemptReceipt {
    const receipt = this.receipts.get(attemptId)
    if (receipt === undefined) {
      throw new WikiAttemptError('wiki-attempt-invalid', 'Fabricated or unknown wiki attempt receipt rejected.')
    }
    if (receipt.libraryId !== libraryId) {
      throw new WikiAttemptError('wiki-attempt-invalid', 'Wiki attempt receipt belongs to another library.')
    }
    if (receipt.sessionId !== sessionId) {
      throw new WikiAttemptError('wiki-attempt-invalid', 'Wiki attempt receipt belongs to another session.')
    }
    if (receipt.turn !== turn) {
      throw new WikiAttemptError('wiki-attempt-stale',
        'Wiki attempt receipt is from a previous turn; a new wiki attempt is required in each turn.')
    }
    return receipt
  }
}

function sourceEvidence(item: PassageSearchItem): { sourceRevision: string; sourceStart: number; sourceEnd: number } | undefined {
  if (!item.path.startsWith('raw/') || !item.sourceRevision || !/^sha256:[a-f0-9]{64}$/.test(item.sourceRevision) ||
      item.sourceStart === undefined || item.sourceEnd === undefined || !Number.isSafeInteger(item.sourceStart) ||
      !Number.isSafeInteger(item.sourceEnd) || item.sourceStart < 0 ||
        item.sourceEnd - item.sourceStart !== Array.from(item.text).length) return undefined
  return { sourceRevision: item.sourceRevision, sourceStart: item.sourceStart, sourceEnd: item.sourceEnd }
}

const loggedAttemptRecordSchema = z.object({
  attemptId: z.string(),
  libraryId: z.string(),
  sessionId: z.string(),
  turn: z.number().int(),
  status: z.enum(['hit', 'no-hit', 'unavailable']),
})

type LoggedAttemptRecord = z.infer<typeof loggedAttemptRecordSchema>

const loggedAttemptEnvelopeSchema = z.object({
  wikiAttempt: loggedAttemptRecordSchema.optional(),
  wikiAttempts: z.array(loggedAttemptRecordSchema).optional(),
})

function collectLoggedWikiAttempts(session: Session): readonly LoggedAttemptRecord[] {
  const records: LoggedAttemptRecord[] = []
  // oxlint-disable-next-line typescript/no-deprecated -- Receipt validation reads logged results; migration deferred.
  for (const event of session.snapshotEvents()) {
    if (event.type !== 'tool/result' || event.data.message.isError ||
        !event.sourceEventSeqs?.some((seq) => {
          // oxlint-disable-next-line typescript/no-deprecated -- Receipt authorization verifies cited calls; migration deferred.
          const call = session.eventAt(seq)
          return call?.type === 'tool/call' && call.data.turn === event.data.turn && call.data.name === 'ask_knowledge_retrieve' &&
            call.data.callId === event.data.message.toolCallId
        })) continue
    for (const block of event.data.message.content) {
      if (block.type !== 'text') continue
      let body: unknown
      const prefix = '<external-data>\n'
      const suffix = '\n</external-data>'
      const text = block.text.startsWith(prefix) && block.text.endsWith(suffix)
        ? block.text.slice(prefix.length, -suffix.length) : block.text
      try {
        body = JSON.parse(text)
      } catch (error) {
        // Malformed JSON tool output contains no reusable wiki receipt.
        void error
        continue
      }
      const parsed = loggedAttemptEnvelopeSchema.safeParse(body)
      if (!parsed.success) continue
      if (parsed.data.wikiAttempt !== undefined) records.push(parsed.data.wikiAttempt)
      if (parsed.data.wikiAttempts !== undefined) {
        for (const entry of parsed.data.wikiAttempts) records.push(entry)
      }
    }
  }
  return records
}

function validateLoggedAttemptScope(
  receipt: LoggedAttemptRecord,
  session: Session,
  turn: number,
  expectedLibraryId?: string,
  allowedLibraryIds?: readonly ReturnType<typeof AskKnowledgeLibraryId>[],
): LoggedAttemptRecord {
  if (receipt.sessionId !== session.id) {
    throw new WikiAttemptError('wiki-attempt-invalid', 'Wiki attempt receipt belongs to another session.')
  }
  if (expectedLibraryId !== undefined && receipt.libraryId !== expectedLibraryId) {
    throw new WikiAttemptError('wiki-attempt-invalid', 'Wiki attempt receipt belongs to another library.')
  }
  if (receipt.turn !== turn) {
    throw new WikiAttemptError(
      'wiki-attempt-stale',
      'Wiki attempt receipt is from a previous turn; a new wiki attempt is required in each turn.',
    )
  }
  if (allowedLibraryIds !== undefined && !allowedLibraryIds.includes(AskKnowledgeLibraryId(receipt.libraryId))) {
    throw new WikiAttemptError('wiki-attempt-invalid', 'Wiki attempt receipt belongs to an unbound library.')
  }
  return receipt
}

function requireLoggedWikiAttempt(session: Session, libraryId: string, turn: number, attemptId?: string): LoggedAttemptRecord {
  const attempts = collectLoggedWikiAttempts(session)
  const exact = attempts.find(receipt =>
    receipt.sessionId === session.id
    && receipt.libraryId === libraryId
    && receipt.turn === turn
    && (attemptId === undefined || receipt.attemptId === attemptId),
  )
  if (exact !== undefined) return exact
  if (attemptId !== undefined) {
    const matchedById = attempts.find(receipt => receipt.attemptId === attemptId)
    if (matchedById !== undefined) {
      return validateLoggedAttemptScope(matchedById, session, turn, libraryId)
    }
  }
  throw new WikiAttemptError(attemptId ? 'wiki-attempt-invalid' : 'wiki-attempt-required',
    `${attemptId ? 'Fabricated or unknown wiki receipt. ' : ''}A successful logged wiki result from this session, library and turn is required before source access.`)
}

function resolveLoggedWikiAttemptForSession(
  session: Session,
  turn: number,
  attemptId: string,
  allowedLibraryIds: readonly ReturnType<typeof AskKnowledgeLibraryId>[],
): LoggedAttemptRecord {
  const matched = collectLoggedWikiAttempts(session).find(receipt => receipt.attemptId === attemptId)
  if (matched !== undefined) {
    return validateLoggedAttemptScope(matched, session, turn, undefined, allowedLibraryIds)
  }
  throw new WikiAttemptError(
    'wiki-attempt-invalid',
    'Fabricated or unknown wiki receipt. A successful logged wiki result from this session, library and turn is required before source access.',
  )
}

/**
 * Determine the current turn number for a live session.
 * @param ctx - Cordis context.
 * @param session - live or detached session.
 * @returns turn index (defaults to 0 when unstarted).
 */
export function currentTurnOf(ctx: Context, session: { id: string } | undefined): number {
  if (session === undefined) return 0
  const live = ctx.get('sessions')?.get(session.id as never)
  if (live === undefined) return 0
  const agents = ctx.get('agents')
  if (agents !== undefined) return agents.turnBoundaryOf(live).lastTurn
  // oxlint-disable-next-line typescript/no-deprecated -- Agentless fallback reads the last turn; migration deferred.
  for (const event of [...live.snapshotEvents()].reverse()) {
    if (event.type === 'turn/start') return event.data.turn
  }
  return 0
}

/**
 * Register retrieve, lookup, read, and session document tools. Disposed with the plugin fiber.
 * @param ctx - Host context.
 * @param passages - authorized bounded search and read operations.
 * @param attempts - optional attempt receipt store.
 * @param config - optional plugin configuration.
 * @returns disposer.
 */
export function registerAskKnowledgeTools(
  ctx: Context,
  passages?: AskKnowledgeToolPassages,
  attempts?: WikiAttemptStore,
  config?: AskKnowledgeHomeConfig,
): () => void {
  const tools = ctx.get('tools')
  if (tools === undefined) return () => {}
  const attemptStore = attempts ?? new WikiAttemptStore()
  const bounds = resolveResultBounds({ maxTokens: config?.maxResultTokens, maxChars: config?.maxResultChars,
    maxItems: config?.maxResultItems })
  // The conservative estimator charges one token per serialized UTF-8 byte.
  const maxSerializedBytes = bounds.maxTokens
  const renderJson = (value: object): string => {
    const text = JSON.stringify(value)
    if (knowledgeResultBytes(value) > maxSerializedBytes) throw new AskKnowledgeError('ingest-failed', 'Tool result metadata exceeds its serialized allowance')
    return text
  }
  const dropOptionalToFit = <T extends Record<string, unknown>>(payload: T, optionalKeys: readonly (keyof T)[]): T => {
    if (knowledgeResultBytes(payload) <= maxSerializedBytes) return payload
    const omitted = new Set<string>()
    let candidate = payload
    for (const key of optionalKeys) {
      const name = String(key)
      if (candidate[key] !== undefined) {
        omitted.add(name)
        candidate = Object.fromEntries(
          Object.entries(payload).filter(([entryKey]) => !omitted.has(entryKey)),
        ) as T
        if (knowledgeResultBytes(candidate) <= maxSerializedBytes) return candidate
      }
    }
    return candidate
  }
  const boundRetrievePayload = <
    TItem extends { readonly text: string },
    TPayload extends Record<string, unknown>,
  >(
    items: readonly TItem[],
    warnings: readonly { readonly ruleId: string; readonly message: string }[],
    rawTokenEstimate: number,
    build: (
      boundedItems: TItem[],
      boundedWarnings: { ruleId: string; message: string }[],
      estimate: number,
    ) => TPayload,
    optionalKeys: readonly (keyof TPayload)[] = [],
  ): TPayload => {
    const truncNotice = { ruleId: 'result-truncated', message: 'retrieve result exceeded the payload bound' }
    let truncated = items.length > bounds.maxItems || warnings.length > bounds.maxItems
    const baseWarnings = warnings.slice(0, bounds.maxItems).map(w => ({ ruleId: w.ruleId, message: w.message }))
    let kept: TItem[] = items.slice(0, bounds.maxItems).map(item => ({ ...item }))
    const makeWarnings = (isTruncated: boolean): { ruleId: string; message: string }[] => (
      isTruncated ? [...baseWarnings, truncNotice] : baseWarnings
    )
    const totalCharsOf = (list: readonly TItem[]): number => (
      list.reduce((sum, item) => sum + Array.from(item.text).length, 0)
    )
    const buildFitted = (
      boundedItems: TItem[],
      boundedWarnings: { ruleId: string; message: string }[],
      estimate: number,
    ): TPayload => dropOptionalToFit(build(boundedItems, boundedWarnings, estimate), optionalKeys)

    const initialPayload = buildFitted(kept, makeWarnings(truncated), rawTokenEstimate)
    if (totalCharsOf(kept) <= bounds.maxChars && knowledgeResultBytes(initialPayload) <= maxSerializedBytes) {
      return initialPayload
    }

    truncated = true
    const finalWarnings = makeWarnings(true)
    const fitsAt = (candidate: TItem[]): boolean => (
      totalCharsOf(candidate) <= bounds.maxChars
      && knowledgeResultBytes(buildFitted(candidate, finalWarnings, maxSerializedBytes)) <= maxSerializedBytes
    )

    while (kept.length > 0 && !fitsAt(kept.map(item => ({ ...item, text: '' })))) {
      kept.pop()
    }
    if (kept.length > 0) {
      const entries = kept.map(item => ({ item, chars: Array.from(item.text) }))
      let low = 0
      let high = Math.max(...entries.map(entry => entry.chars.length))
      while (low < high) {
        const mid = Math.ceil((low + high) / 2)
        const candidate = entries.map(entry => ({
          ...entry.item,
          text: entry.chars.slice(0, mid).join(''),
        }))
        if (fitsAt(candidate)) low = mid
        else high = mid - 1
      }
      kept = entries.map(entry => ({
        ...entry.item,
        text: entry.chars.slice(0, low).join(''),
      }))
    }
    const measured = knowledgeResultBytes(buildFitted(kept, finalWarnings, maxSerializedBytes))
    return buildFitted(kept, finalWarnings, Math.min(measured, maxSerializedBytes))
  }
  const cloneNavigation = (nav: AskKnowledgeNavigation) => ({
    ...nav.indexEntries ? { indexEntries: [...nav.indexEntries] } : {},
    ...nav.wikiPages ? {
      wikiPages: nav.wikiPages.map(page => ({
        path: page.path,
        title: page.title,
        ...page.aliases ? { aliases: [...page.aliases] } : {},
        ...page.coverageStatus === undefined ? {} : { coverageStatus: page.coverageStatus },
      })),
    } : {},
    ...nav.documents ? {
      documents: nav.documents.map(doc => ({
        path: doc.path,
        title: doc.title,
        headings: doc.headings.map(h => ({ title: h.title, passageId: h.passageId, startOffset: h.startOffset })),
      })),
    } : {},
  })
  const cloneNeighbors = (nb: AskKnowledgeNeighbors) => ({
    inbound: [...nb.inbound],
    outbound: [...nb.outbound],
  })
  const navigationSchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      indexEntries: { type: 'array', items: { type: 'string' } },
      wikiPages: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', required: true },
            title: { type: 'string', required: true },
            aliases: { type: 'array', items: { type: 'string' } },
            coverageStatus: { type: 'string' },
          },
        },
      },
      documents: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', required: true },
            title: { type: 'string', required: true },
            headings: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  title: { type: 'string', required: true },
                  passageId: { type: 'string', required: true },
                  startOffset: { type: 'integer', required: true },
                },
              },
            },
          },
        },
      },
    },
  } as const
  const neighborsSchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      inbound: { type: 'array', required: true, items: { type: 'string' } },
      outbound: { type: 'array', required: true, items: { type: 'string' } },
    },
  } as const

  const retrieve = tools.register(defineTool({
    name: 'ask_knowledge_retrieve',
    description:
      'Search the hung knowledge library. Pass 1 to 6 names in terms, not a sentence. Searches Wiki first; source fallback requires a same-turn wiki attempt.',
    parameters: {
      cursor: { type: 'string', description: 'Opaque continuation returned by this search; keep terms, match, and documentFilter unchanged.' },
      documentFilter: { type: 'string', description: 'Optional raw path from an earlier result or navigation outline.' },
      libraryId: { type: 'string', description: 'Optional bound library ID; omit to search all bound libraries in order.' },
      match: {
        type: 'string',
        enum: ['all', 'any'],
        description: 'Optional multi-term matching mode: "any" (default, ranks passages matching more terms first) or "all" (every term must match in the same passage; never falls back to any).',
      },
      mode: {
        type: 'string',
        enum: ['wiki', 'source'],
        description: 'Optional search mode: "wiki" (default) searches wiki concepts, entities, and index first. "source" searches raw source documents as fallback and requires wikiAttemptId.',
      },
      wikiAttemptId: {
        type: 'string',
        description: 'Receipt ID from an earlier same-turn wiki attempt; required when mode is "source".',
      },
      fallbackReason: {
        type: 'string',
        description: 'Optional model explanation for source fallback (e.g. citation verification, contradiction, or explicit user request).',
      },
      terms: {
        type: 'array',
        required: true,
        description: 'One to six names. No sentence punctuation.',
        items: { type: 'string', description: 'One name.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          cursor: { type: 'string' },
          totalMatches: { type: 'integer' },
          generationId: { type: 'string' },
          match: { type: 'string' },
          navigation: navigationSchema,
          wikiAttemptId: { type: 'string' },
          wikiAttempt: { type: 'object', additionalProperties: false, properties: {
            attemptId: { type: 'string', required: true }, libraryId: { type: 'string', required: true },
            sessionId: { type: 'string', required: true }, turn: { type: 'integer', required: true },
            status: { type: 'string', required: true },
          } },
          wikiAttempts: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                attemptId: { type: 'string', required: true },
                libraryId: { type: 'string', required: true },
                sessionId: { type: 'string', required: true },
                turn: { type: 'integer', required: true },
                status: { type: 'string', required: true },
              },
            },
          },
          fallbackReason: { type: 'string' },
          items: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                libraryId: { type: 'string' },
                path: { type: 'string', required: true },
                title: { type: 'string', required: true },
                reason: { type: 'string', required: true },
                text: { type: 'string', required: true },
                kind: { type: 'string', required: true },
                passageId: { type: 'string' },
                verification: { type: 'string' },
                sourceRevision: { type: 'string' }, sourceStart: { type: 'integer' }, sourceEnd: { type: 'integer' },
                citations: { type: 'array', items: { type: 'string' } },
                relatedLinks: { type: 'array', items: { type: 'string' } },
                coverageStatus: { type: 'string' },
              },
            },
          },
          warnings: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ruleId: { type: 'string', required: true },
                message: { type: 'string', required: true },
              },
            },
          },
          tokenEstimate: { type: 'integer', required: true },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: renderJson(value) }]
      },
    },
    presentCall: () => ({ card: 'generic', title: 'ask_knowledge_retrieve' }),
    presentResult: () => ({ card: 'generic' }),
    async execute(args, exec) {
      const terms = parseTermsOrThrow(args)
      const capability = requireCapability(ctx)
      const rawArgs: Record<string, unknown> = args
      const requestedLibraryId = typeof rawArgs.libraryId === 'string' && rawArgs.libraryId.trim().length > 0
        ? rawArgs.libraryId.trim()
        : undefined
      const { session, libraryIds: targetLibraries } = resolveBoundLibraryIds(ctx, exec.agent?.session, requestedLibraryId)
      const sessionId = session.id
      const currentTurn = currentTurnOf(ctx, session)
      const mode = rawArgs.mode === 'source' ? 'source' : 'wiki'
      const match: 'all' | 'any' = rawArgs.match === 'all' ? 'all' : 'any'

      if (passages !== undefined) {
        if (mode === 'source') {
          const attemptId = typeof rawArgs.wikiAttemptId === 'string' ? rawArgs.wikiAttemptId : undefined
          let sourceTargets: NonEmptyLibraryIds = targetLibraries
          if (requestedLibraryId === undefined && targetLibraries.length > 1 && attemptId !== undefined) {
            const matched = resolveLoggedWikiAttemptForSession(session, currentTurn, attemptId, targetLibraries)
            sourceTargets = [AskKnowledgeLibraryId(matched.libraryId)]
          }
          for (const targetLib of sourceTargets) {
            if (attemptId && attemptStore.get(attemptId)) attemptStore.verifyAttempt(attemptId, sessionId, targetLib, currentTurn)
            requireLoggedWikiAttempt(session, targetLib, currentTurn, attemptId)
          }

          if (sourceTargets.length === 1) {
            const libraryId = sourceTargets[0]
            const result = await passages.search({
              libraryId,
              queries: terms,
              layer: 'raw',
              match,
              ...typeof rawArgs.cursor === 'string' ? { cursor: rawArgs.cursor } : {},
              ...typeof rawArgs.documentFilter === 'string' ? { documentFilter: rawArgs.documentFilter } : {},
            }, exec.signal)
            const singleSourceItems = result.items.map(item => ({
              libraryId,
              path: item.path,
              title: item.title,
              text: item.text,
              kind: item.kind,
              passageId: item.passageId,
              reason: 'source fallback',
              verification: sourceEvidence(item) ? 'source-verified' : 'unverified-source-excerpt',
              ...sourceEvidence(item),
              ...item.citations ? { citations: [...item.citations] } : {},
            }))
            return boundRetrievePayload(
              singleSourceItems,
              result.warnings,
              result.tokenEstimate,
              (boundedItems, boundedWarnings, estimate) => ({
                items: boundedItems,
                warnings: boundedWarnings,
                tokenEstimate: estimate,
                totalMatches: result.totalMatches,
                generationId: result.generationId,
                match: result.match ?? match,
                ...result.navigation === undefined ? {} : { navigation: cloneNavigation(result.navigation) },
                ...result.cursor === null ? {} : { cursor: result.cursor },
                ...typeof rawArgs.fallbackReason === 'string' ? { fallbackReason: rawArgs.fallbackReason } : {},
              }),
              ['navigation'],
            )
          }

          const combinedItems: Array<{
            libraryId: string
            path: string
            title: string
            text: string
            kind: string
            passageId: string
            reason: string
            verification: string
            sourceRevision?: string
            sourceStart?: number
            sourceEnd?: number
            citations?: string[]
          }> = []
          const combinedWarnings: Array<{ ruleId: string; message: string }> = []
          let totalMatches = 0
          let tokenEstimate = 0
          for (const libraryId of sourceTargets) {
            const result = await passages.search({
              libraryId,
              queries: terms,
              layer: 'raw',
              match,
              ...typeof rawArgs.documentFilter === 'string' ? { documentFilter: rawArgs.documentFilter } : {},
            }, exec.signal)
            totalMatches += result.totalMatches
            tokenEstimate += result.tokenEstimate
            combinedWarnings.push(...result.warnings)
            for (const item of result.items) {
              if (combinedItems.length >= bounds.maxItems) break
              combinedItems.push({
                libraryId,
                path: item.path,
                title: item.title,
                text: item.text,
                kind: item.kind,
                passageId: item.passageId,
                reason: 'source fallback',
                verification: sourceEvidence(item) ? 'source-verified' : 'unverified-source-excerpt',
                ...sourceEvidence(item),
                ...item.citations ? { citations: [...item.citations] } : {},
              })
            }
          }
          return boundRetrievePayload(
            combinedItems,
            combinedWarnings,
            tokenEstimate,
            (boundedItems, boundedWarnings, estimate) => ({
              items: boundedItems,
              warnings: boundedWarnings,
              tokenEstimate: estimate,
              totalMatches,
              match,
              ...typeof rawArgs.fallbackReason === 'string' ? { fallbackReason: rawArgs.fallbackReason } : {},
            }),
          )
        }

        // mode === 'wiki'
        if (targetLibraries.length === 1) {
          const libraryId = targetLibraries[0]
          const result = await passages.search({
            libraryId,
            queries: terms,
            layer: 'wiki',
            match,
            ...typeof rawArgs.cursor === 'string' ? { cursor: rawArgs.cursor } : {},
            ...typeof rawArgs.documentFilter === 'string' ? { documentFilter: rawArgs.documentFilter } : {},
          }, exec.signal)

          const isWikiUnavailable = result.warnings.some(w => w.ruleId === 'wiki_unavailable')
          const attemptId = `wka-${randomUUID()}`
          const receiptStatus = result.items.length > 0 ? 'hit' : (isWikiUnavailable ? 'unavailable' : 'no-hit')
          attemptStore.record({
            attemptId,
            libraryId,
            sessionId,
            turn: currentTurn,
            timestamp: Date.now(),
            status: receiptStatus,
            query: terms,
          })

          const singleWikiItems = result.items.map(item => ({
            libraryId,
            path: item.path,
            title: item.title,
            text: item.text,
            kind: item.kind,
            passageId: item.passageId,
            reason: 'wiki match',
            verification: 'unverified-wiki-summary',
            ...item.citations ? { citations: [...item.citations] } : {},
            ...item.relatedLinks ? { relatedLinks: [...item.relatedLinks] } : {},
            ...item.coverageStatus ? { coverageStatus: item.coverageStatus } : {},
          }))
          const singleWikiWarnings = [
            ...result.warnings,
            ...isWikiUnavailable ? [{ ruleId: 'wiki_unavailable',
              message: 'Wiki unavailable; read sources with this receipt after the wiki result is logged.' }] : [],
          ]
          return boundRetrievePayload(
            singleWikiItems,
            singleWikiWarnings,
            result.tokenEstimate,
            (boundedItems, boundedWarnings, estimate) => ({
              wikiAttemptId: attemptId,
              wikiAttempt: { attemptId, libraryId, sessionId, turn: currentTurn, status: receiptStatus },
              items: boundedItems,
              warnings: boundedWarnings,
              tokenEstimate: estimate,
              totalMatches: result.totalMatches,
              generationId: result.generationId,
              match: result.match ?? match,
              ...result.navigation === undefined ? {} : { navigation: cloneNavigation(result.navigation) },
              ...result.cursor === null ? {} : { cursor: result.cursor },
            }),
            ['navigation'],
          )
        }

        const wikiAttempts: Array<{
          attemptId: string
          libraryId: string
          sessionId: string
          turn: number
          status: 'hit' | 'no-hit' | 'unavailable'
        }> = []
        const combinedItems: Array<{
          libraryId: string
          path: string
          title: string
          text: string
          kind: string
          passageId: string
          reason: string
          verification: string
          citations?: string[]
          relatedLinks?: string[]
          coverageStatus?: string
        }> = []
        const combinedWarnings: Array<{ ruleId: string; message: string }> = []
        let totalMatches = 0
        let tokenEstimate = 0
        const runMultiWikiLibrary = async (libraryId: ReturnType<typeof AskKnowledgeLibraryId>) => {
          const result = await passages.search({
            libraryId,
            queries: terms,
            layer: 'wiki',
            match,
            ...typeof rawArgs.documentFilter === 'string' ? { documentFilter: rawArgs.documentFilter } : {},
          }, exec.signal)
          const isWikiUnavailable = result.warnings.some(w => w.ruleId === 'wiki_unavailable')
          const attemptId = `wka-${randomUUID()}`
          const receiptStatus: 'hit' | 'no-hit' | 'unavailable' = result.items.length > 0 ? 'hit' : (isWikiUnavailable ? 'unavailable' : 'no-hit')
          attemptStore.record({
            attemptId,
            libraryId,
            sessionId,
            turn: currentTurn,
            timestamp: Date.now(),
            status: receiptStatus,
            query: terms,
          })
          const attempt = { attemptId, libraryId, sessionId, turn: currentTurn, status: receiptStatus }
          wikiAttempts.push(attempt)
          totalMatches += result.totalMatches
          tokenEstimate += result.tokenEstimate
          combinedWarnings.push(
            ...result.warnings,
            ...isWikiUnavailable ? [{ ruleId: 'wiki_unavailable',
              message: 'Wiki unavailable; read sources with this receipt after the wiki result is logged.' }] : [],
          )
          for (const item of result.items) {
            if (combinedItems.length >= bounds.maxItems) break
            combinedItems.push({
              libraryId,
              path: item.path,
              title: item.title,
              text: item.text,
              kind: item.kind,
              passageId: item.passageId,
              reason: 'wiki match',
              verification: 'unverified-wiki-summary',
              ...item.citations ? { citations: [...item.citations] } : {},
              ...item.relatedLinks ? { relatedLinks: [...item.relatedLinks] } : {},
              ...item.coverageStatus ? { coverageStatus: item.coverageStatus } : {},
            })
          }
          return attempt
        }
        const [firstWikiLib, ...restWikiLibs] = targetLibraries
        const primaryAttempt = await runMultiWikiLibrary(firstWikiLib)
        for (const libraryId of restWikiLibs) {
          await runMultiWikiLibrary(libraryId)
        }
        return boundRetrievePayload(
          combinedItems,
          combinedWarnings,
          tokenEstimate,
          (boundedItems, boundedWarnings, estimate) => ({
            wikiAttemptId: primaryAttempt.attemptId,
            wikiAttempt: primaryAttempt,
            wikiAttempts,
            items: boundedItems,
            warnings: boundedWarnings,
            tokenEstimate: estimate,
            totalMatches,
            match,
          }),
        )
      }

      const foldFallback = (value: string): string => value.normalize('NFKC').toLowerCase().replace(/ß/g, 'ss')
      const foldedTerms = terms.map(foldFallback)
      const allItems: Array<{
        libraryId: string
        path: string
        title: string
        reason: string
        text: string
        kind: 'concept' | 'entity' | 'raw'
      }> = []
      const allWarnings: Array<{ ruleId: string; message: string }> = []
      let totalTokenEstimate = 0
      for (const libraryId of targetLibraries) {
        const bundleRequest: { libraryId: AskKnowledgeLibraryId; terms: string[]; match?: 'all' | 'any' } = {
          libraryId,
          terms,
          ...match === 'all' ? { match } : {},
        }
        let bundle: Awaited<ReturnType<AskKnowledge['retrieveBundle']>>
        try {
          bundle = await capability.retrieveBundle(bundleRequest, exec.signal)
        } catch (error: unknown) {
          if (targetLibraries.length > 1 && error instanceof AskKnowledgeError && error.code === 'no-hit') {
            continue
          }
          throw error
        }
        let items = bundle.items.map(item => ({ ...item, libraryId: item.libraryId ?? libraryId }))
        if (match === 'all' && terms.length > 1) {
          items = items.filter((item) => {
            if (item.reason === 'term_match' || item.reason === 'passage_match') return true
            const haystack = foldFallback(`${item.title}\n${item.text}\n${item.path}`)
            return foldedTerms.every(term => haystack.includes(term))
          })
        }
        allItems.push(...items)
        allWarnings.push(...bundle.warnings)
        totalTokenEstimate += bundle.tokenEstimate
      }
      if (allItems.length === 0) {
        throw new AskKnowledgeError('no-hit', 'ask-knowledge/no-hit')
      }
      return boundRetrievePayload(
        allItems,
        allWarnings,
        totalTokenEstimate,
        (boundedItems, boundedWarnings, estimate) => ({
          items: boundedItems,
          warnings: boundedWarnings,
          tokenEstimate: estimate,
          match,
        }),
      )
    },
  }))

  const lookup = tools.register(defineTool({
    name: 'ask_knowledge_lookup',
    description: 'Look up one name, wiki page, or "INDEX" directory in the hung knowledge library and return its page body, neighbors, and continuation.',
    parameters: {
      term: {
        type: 'string',
        required: true,
        description: 'One name, wiki page title, or "INDEX" for the library directory and document outlines. No sentence punctuation.',
      },
      libraryId: {
        type: 'string',
        description: 'Optional bound library ID; omit to look up across bound libraries in order.',
      },
      wikiAttemptId: {
        type: 'string',
        description: 'Optional same-turn wiki attempt receipt ID validated against (libraryId, sessionId, turn).',
      },
      cursor: {
        type: 'string',
        description: 'Opaque continuation returned by an earlier lookup of this page.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          libraryId: { type: 'string' },
          term: { type: 'string', required: true },
          canonicalPath: { type: 'string' },
          text: { type: 'string' },
          cursor: { type: 'string' },
          citations: { type: 'array', items: { type: 'string' } },
          relatedLinks: { type: 'array', items: { type: 'string' } },
          coverageStatus: { type: 'string' },
          neighbors: neighborsSchema,
          navigation: navigationSchema,
          warnings: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ruleId: { type: 'string', required: true },
                message: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: renderJson(value) }]
      },
    },
    presentCall: () => ({ card: 'generic', title: 'ask_knowledge_lookup' }),
    presentResult: () => ({ card: 'generic' }),
    async execute(args, exec) {
      const term = parseLookupOrThrow(args)
      const rawArgs: Record<string, unknown> = args
      const requestedLibraryId = typeof rawArgs.libraryId === 'string' && rawArgs.libraryId.trim().length > 0
        ? rawArgs.libraryId.trim()
        : undefined
      const resolved = resolveBoundLibraryIds(ctx, exec.agent?.session, requestedLibraryId)
      const session = resolved.session
      let targetLibraries: NonEmptyLibraryIds = resolved.libraryIds
      const sessionId = session.id
      const currentTurn = currentTurnOf(ctx, session)
      const attemptId = typeof rawArgs.wikiAttemptId === 'string' ? rawArgs.wikiAttemptId : undefined
      if (attemptId !== undefined) {
        if (requestedLibraryId !== undefined) {
          if (attemptStore.get(attemptId)) attemptStore.verifyAttempt(attemptId, sessionId, requestedLibraryId, currentTurn)
          requireLoggedWikiAttempt(session, requestedLibraryId, currentTurn, attemptId)
        } else {
          const matched = resolveLoggedWikiAttemptForSession(session, currentTurn, attemptId, targetLibraries)
          if (attemptStore.get(attemptId)) attemptStore.verifyAttempt(attemptId, sessionId, matched.libraryId, currentTurn)
          targetLibraries = [AskKnowledgeLibraryId(matched.libraryId)]
        }
      }

      const lookupOne = async (libraryId: ReturnType<typeof AskKnowledgeLibraryId>) => {
        if (passages?.lookup !== undefined) {
          const result = await passages.lookup({
            libraryId,
            term,
            ...typeof rawArgs.cursor === 'string' ? { cursor: rawArgs.cursor } : {},
          }, exec.signal)
          if (result.canonicalPath && !result.canonicalPath.startsWith('wiki/')) throw new AskKnowledgeError('no-hit',
            'Lookup opens wiki pages only; use wiki retrieval followed by source mode for original text.')
          return dropOptionalToFit({
            libraryId,
            term: result.term,
            ...result.canonicalPath === undefined ? {} : { canonicalPath: result.canonicalPath },
            ...result.text === undefined ? {} : { text: result.text },
            ...result.cursor ? { cursor: result.cursor } : {},
            ...result.citations ? { citations: [...result.citations] } : {},
            ...result.relatedLinks ? { relatedLinks: [...result.relatedLinks] } : {},
            ...result.coverageStatus ? { coverageStatus: result.coverageStatus } : {},
            ...result.neighbors ? { neighbors: cloneNeighbors(result.neighbors) } : {},
            ...result.navigation ? { navigation: cloneNavigation(result.navigation) } : {},
            warnings: [...result.warnings],
          }, ['navigation', 'neighbors'])
        }

        const capability = requireCapability(ctx)
        const result = await capability.lookup({
          libraryId,
          term,
          ...typeof rawArgs.cursor === 'string' ? { cursor: rawArgs.cursor } : {},
        }, exec.signal) as AskKnowledgeLookup & {
          cursor?: string | null
          citations?: readonly string[]
          relatedLinks?: readonly string[]
          coverageStatus?: string
          neighbors?: AskKnowledgeNeighbors
          navigation?: AskKnowledgeNavigation
        }
        if (result.canonicalPath && !result.canonicalPath.startsWith('wiki/')) throw new AskKnowledgeError('no-hit',
          'Lookup opens wiki pages only; use wiki retrieval followed by source mode for original text.')
        return dropOptionalToFit({
          libraryId,
          term: result.term,
          ...result.canonicalPath === undefined ? {} : { canonicalPath: result.canonicalPath },
          ...result.text === undefined ? {} : { text: result.text },
          ...result.cursor ? { cursor: result.cursor } : {},
          ...result.citations ? { citations: [...result.citations] } : {},
          ...result.relatedLinks ? { relatedLinks: [...result.relatedLinks] } : {},
          ...result.coverageStatus ? { coverageStatus: result.coverageStatus } : {},
          ...result.neighbors ? { neighbors: cloneNeighbors(result.neighbors) } : {},
          ...result.navigation ? { navigation: cloneNavigation(result.navigation) } : {},
          warnings: [...result.warnings],
        }, ['navigation', 'neighbors'])
      }

      let lastResult: Awaited<ReturnType<typeof lookupOne>> | undefined
      for (const libraryId of targetLibraries) {
        try {
          const candidate = await lookupOne(libraryId)
          if (candidate.canonicalPath !== undefined || candidate.text !== undefined || targetLibraries.length === 1) {
            return candidate
          }
          lastResult = candidate
        } catch (error: unknown) {
          if (targetLibraries.length > 1 && error instanceof AskKnowledgeError && error.code === 'no-hit') {
            continue
          }
          throw error
        }
      }
      if (lastResult !== undefined) return lastResult
      throw new AskKnowledgeError('no-hit', 'ask-knowledge/no-hit')
    },
  }))

  const read = passages === undefined ? undefined : tools.register(defineTool({
    name: 'ask_knowledge_read',
    description: 'Read a returned passage in full, in bounded logged pages. Requires an earlier wiki attempt receipt in the same turn.',
    parameters: {
      passageId: { type: 'string', required: true, description: 'Exact passageId returned by ask_knowledge_retrieve.' },
      libraryId: { type: 'string', description: 'Optional bound library ID; required when reading a non-primary bound library without wikiAttemptId.' },
      cursor: { type: 'string', description: 'Opaque cursor returned by an earlier read of this passage.' },
      wikiAttemptId: { type: 'string', description: 'Receipt ID from an earlier same-turn wiki attempt.' },
      fallbackReason: { type: 'string', description: 'Optional model explanation for reading raw source.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        libraryId: { type: 'string' },
        text: { type: 'string', required: true },
        path: { type: 'string', required: true },
        passageId: { type: 'string', required: true },
        cursor: { type: 'string' },
        verification: { type: 'string' },
        sourceRevision: { type: 'string' }, sourceStart: { type: 'integer' }, sourceEnd: { type: 'integer' },
        fallbackReason: { type: 'string' },
      } },
      render: (_args, result) => [{ type: 'text', text: renderJson(result) }],
    },
    presentCall: () => ({ card: 'generic', title: 'ask_knowledge_read' }),
    presentResult: () => ({ card: 'generic' }),
    async execute(args, exec) {
      const rawArgs: Record<string, unknown> = args
      const passageId = z.string().parse(rawArgs.passageId ?? '')
      const requestedLibraryId = typeof rawArgs.libraryId === 'string' && rawArgs.libraryId.trim().length > 0
        ? rawArgs.libraryId.trim()
        : undefined
      const { session, libraryIds: targetLibraries } = resolveBoundLibraryIds(ctx, exec.agent?.session, requestedLibraryId)
      const sessionId = session.id
      const currentTurn = currentTurnOf(ctx, session)
      const attemptId = typeof rawArgs.wikiAttemptId === 'string' ? rawArgs.wikiAttemptId : undefined

      let libraryId: ReturnType<typeof AskKnowledgeLibraryId>
      if (requestedLibraryId !== undefined) {
        libraryId = AskKnowledgeLibraryId(requestedLibraryId)
      } else if (attemptId !== undefined) {
        const matched = resolveLoggedWikiAttemptForSession(session, currentTurn, attemptId, targetLibraries)
        libraryId = AskKnowledgeLibraryId(matched.libraryId)
      } else {
        libraryId = targetLibraries[0]
      }

      if (attemptId && attemptStore.get(attemptId)) attemptStore.verifyAttempt(attemptId, sessionId, libraryId, currentTurn)
      requireLoggedWikiAttempt(session, libraryId, currentTurn, attemptId)

      const result = await passages.read({
        libraryId,
        passageId,
        ...typeof rawArgs.cursor === 'string' ? { cursor: rawArgs.cursor } : {},
      }, exec.signal)
      const item = result.items[0]
      if (!item) throw new Error('Passage is no longer available')
      return {
        libraryId,
        text: item.text,
        path: item.path,
        passageId: item.passageId,
        verification: sourceEvidence(item) ? 'source-verified' : item.path.startsWith('raw/') ? 'unverified-source-excerpt' : 'unverified-wiki-summary',
        ...sourceEvidence(item),
        ...typeof rawArgs.fallbackReason === 'string' ? { fallbackReason: rawArgs.fallbackReason } : {},
        ...result.cursor === null ? {} : { cursor: result.cursor },
      }
    },
  }))

  const sessionDocumentTool = defineTool({
    name: 'ask_knowledge_session_document',
    description:
      'Search or read documents attached directly to the current session (e.g. PDF, DOCX, TXT), even when no knowledge library is bound. Supports action="read" (with continuation cursor and page locators) and action="search" (keyword query across document passages).',
    parameters: {
      action: {
        type: 'string',
        enum: ['read', 'search'],
        description: 'Action to perform: "read" to read document text in bounded pages/chunks with locators, or "search" to find relevant passages.',
      },
      filename: {
        type: 'string',
        description: 'Optional filename of the session attachment (e.g. policy.pdf, manual.docx).',
      },
      digest: {
        type: 'string',
        description: 'Optional SHA-256 digest of the session attachment.',
      },
      query: {
        type: 'string',
        description: 'Search query terms when action is "search".',
      },
      cursor: {
        type: 'string',
        description: 'Opaque continuation cursor from an earlier read or search of this document.',
      },
      page: {
        type: 'integer',
        description: 'Optional 1-based page number to read directly.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', required: true },
          filename: { type: 'string', required: true },
          digest: { type: 'string', required: true },
          status: { type: 'string', required: true },
          text: { type: 'string' },
          page: { type: 'integer' },
          charOffset: { type: 'integer' },
          totalChars: { type: 'integer' },
          totalMatches: { type: 'integer' },
          cursor: { type: 'string' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                locator: { type: 'string', required: true },
                page: { type: 'integer' },
                text: { type: 'string', required: true },
                charOffset: { type: 'integer', required: true },
                kind: { type: 'string', required: true },
              },
            },
          },
          diagnostics: {
            type: 'object',
            additionalProperties: false,
            properties: {
              warnings: { type: 'array', items: { type: 'string' } },
              omissions: { type: 'array', items: { type: 'string' } },
              unsupportedFeatures: { type: 'array', items: { type: 'string' } },
              needsOcrPages: { type: 'array', items: { type: 'integer' } },
              totalPages: { type: 'integer' },
              decoding: { type: 'string' },
              nativeDiagnostic: { type: 'string' },
            },
          },
        },
      },
      render: (_args, result) => [{ type: 'text', text: renderJson(result) }],
    },
    presentCall: () => ({ card: 'generic', title: 'ask_knowledge_session_document' }),
    presentResult: () => ({ card: 'generic' }),
    async execute(args, exec) {
      const sessionId = exec.agent?.session.id ?? ''
      const authorized = await findAuthorizedSessionAttachments(ctx, sessionId, exec.agent?.session as never)
      const rawArgs = (typeof args === 'object') ? (args as Record<string, unknown>) : {}
      const digest = typeof rawArgs.digest === 'string' ? rawArgs.digest : undefined
      const filename = typeof rawArgs.filename === 'string' ? rawArgs.filename : undefined
      const ref = resolveAuthorizedAttachment(authorized, {
        ...digest !== undefined ? { digest } : {},
        ...filename !== undefined ? { filename } : {},
      })

      const homeConfig = config ?? {}
      const converted = await getOrConvertSessionAttachment(homeConfig, ctx, ref, exec.signal)
      exec.signal.throwIfAborted()
      if (!(await findAuthorizedSessionAttachments(ctx, sessionId, exec.agent?.session)).has(cleanDigest(String(ref.attachmentId)))) {
        throw new AskKnowledgeError('ingest-failed', 'Attachment authorization changed during conversion')
      }
      const action = rawArgs.action === 'search' ? 'search' : 'read'

      if (action === 'search') {
        const query = typeof rawArgs.query === 'string' ? rawArgs.query : ''
        const cursor = typeof rawArgs.cursor === 'string' ? rawArgs.cursor : undefined
        return searchSessionAttachment(converted, ref, sessionId, query, {
          maxBytes: maxSerializedBytes,
          limitChars: Math.min(3000, bounds.maxChars),
          ...cursor !== undefined ? { cursor } : {},
        })
      }

      const cursor = typeof rawArgs.cursor === 'string' ? rawArgs.cursor : undefined
      const page = typeof rawArgs.page === 'number' ? rawArgs.page : undefined
      return readSessionAttachment(converted, ref, sessionId, {
        maxBytes: maxSerializedBytes,
        limitChars: Math.min(3000, bounds.maxChars),
        ...cursor !== undefined ? { cursor } : {},
        ...page !== undefined ? { page } : {},
      })
    },
  })

  const sessionDoc = tools.register(sessionDocumentTool)
  const attachmentRead = tools.register({ ...sessionDocumentTool,
    name: 'ask_knowledge_attachment_read',
    presentCall: () => ({ card: 'generic' as const, title: 'ask_knowledge_attachment_read' }),
  })

  return () => {
    retrieve()
    lookup()
    read?.()
    sessionDoc()
    attachmentRead()
  }
}

function parseTermsOrThrow(args: unknown): string[] {
  try {
    return parseAskKnowledgeTerms(args)
  } catch {
    throw Object.assign(new Error(TERMS_ERROR), {
      code: 'ask-knowledge/terms-invalid',
    })
  }
}

function parseLookupOrThrow(args: unknown): string {
  try {
    return parseAskKnowledgeLookupTerm(args)
  } catch {
    throw Object.assign(new Error(TERMS_ERROR), {
      code: 'ask-knowledge/terms-invalid',
    })
  }
}

function requireCapability(ctx: Context): AskKnowledge {
  const capability = ctx.get('askKnowledge')
  if (capability === undefined) {
    throw new AskKnowledgeError('ask-knowledge-unavailable', UNBOUND_ERROR)
  }
  return capability
}

function isBoundRow(value: unknown): value is AskKnowledgeBinding {
  return typeof value === 'object'
    && value !== null
    && 'libraryId' in value
    && typeof value.libraryId === 'string'
    && value.libraryId.length > 0
    && 'displayName' in value
    && typeof value.displayName === 'string'
}

type NonEmptyLibraryIds = readonly [
  ReturnType<typeof AskKnowledgeLibraryId>,
  ...ReturnType<typeof AskKnowledgeLibraryId>[],
]

function readBoundLibraries(ctx: Context, session: Session): readonly AskKnowledgeBinding[] {
  const snapshot = ctx.sessionProjections.snapshot(session, ['askKnowledgeBindings', 'askKnowledgeBinding']).values
  if (Array.isArray(snapshot.askKnowledgeBindings) && snapshot.askKnowledgeBindings.every(isBoundRow)) {
    return snapshot.askKnowledgeBindings.length > 0
      ? snapshot.askKnowledgeBindings
      : (isBoundRow(snapshot.askKnowledgeBinding) ? [snapshot.askKnowledgeBinding] : [])
  }
  if (isBoundRow(snapshot.askKnowledgeBinding)) return [snapshot.askKnowledgeBinding]
  // oxlint-disable-next-line typescript/no-deprecated -- Fallback when projection handles are not registered.
  return foldAskKnowledgeBindings(session.snapshotEvents())
}

function resolveBoundLibraryIds(
  ctx: Context,
  session: { id: string } | undefined,
  requestedLibraryId?: string,
): {
  readonly session: Session
  readonly libraryIds: readonly [ReturnType<typeof AskKnowledgeLibraryId>, ...ReturnType<typeof AskKnowledgeLibraryId>[]]
} {
  const live = session === undefined ? undefined : ctx.get('sessions')?.get(session.id as never)
  const bindings = live === undefined ? [] : readBoundLibraries(ctx, live)
  const firstBinding = bindings[0]
  if (live === undefined || firstBinding === undefined) {
    throw Object.assign(new Error(UNBOUND_ERROR), { code: 'ask-knowledge/unbound' })
  }
  if (requestedLibraryId !== undefined) {
    const matched = bindings.find(item => item.libraryId === requestedLibraryId)
    if (matched === undefined) {
      throw Object.assign(
        new Error(`Knowledge library "${requestedLibraryId}" is not bound to this session.`),
        { code: 'ask-knowledge/unbound' },
      )
    }
    return { session: live, libraryIds: [AskKnowledgeLibraryId(matched.libraryId)] }
  }
  const rest = bindings.slice(1).map(item => AskKnowledgeLibraryId(item.libraryId))
  return { session: live, libraryIds: [AskKnowledgeLibraryId(firstBinding.libraryId), ...rest] }
}

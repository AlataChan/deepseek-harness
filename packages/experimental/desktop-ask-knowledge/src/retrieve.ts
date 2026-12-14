/**
 * Library-locked retrieve / lookup that loads bodies in the sidecar.
 * @module @deepseek-ai/dsh-experimental-desktop-ask-knowledge/retrieve
 */

import { AskKnowledgeError } from '@deepseek-ai/dsh-host-ask-knowledge'
import type {
  AskKnowledgeBundle, AskKnowledgeBundleItem, AskKnowledgeLibraryId, AskKnowledgeLookup,
} from '@deepseek-ai/dsh-host-ask-knowledge'
import { parseAskKnowledgeLookupTerm, parseAskKnowledgeTerms } from '@deepseek-ai/dsh-host-ask-knowledge'
import { assertVaultDir, requireLibrary } from './catalog.ts'
import {
  parseLibraryNavigation,
  parseLibraryNeighbors,
  type AskKnowledgeNavigation,
  type AskKnowledgeNeighbors,
} from './document-retrieve.ts'
import type { AskKnowledgeHomeConfig } from './knowledge-home.ts'
import { withLibraryLock } from './library-lock.ts'
import { boundRetrieveResult, resolveResultBounds, tokenEstimate, type ResultBounds } from './result-bounds.ts'
import { runSidecar } from './sidecar.ts'

/**
 * Retrieve pages for already-validated terms, load bodies, then bound.
 * @param config - sidecar home.
 * @param knowledgeHome - app-data directory.
 * @param libraryId - catalog id.
 * @param terms - validated terms.
 * @param bounds - effective payload caps.
 * @param signal - caller lifetime.
 * @param match - multi-term matching mode (`'any'` or `'all'`).
 * @returns bounded bundle.
 */
export async function retrieveLibraryBundle(
  config: AskKnowledgeHomeConfig,
  knowledgeHome: string,
  libraryId: AskKnowledgeLibraryId,
  terms: string[],
  bounds: ResultBounds,
  signal?: AbortSignal,
  match: 'all' | 'any' = 'any',
): Promise<AskKnowledgeBundle> {
  const parsed = parseAskKnowledgeTerms({ terms })
  return await withLibraryLock(libraryId, async () => {
    const row = await requireLibrary(knowledgeHome, libraryId)
    const vault = await assertVaultDir(knowledgeHome, row)
    const items: AskKnowledgeBundleItem[] = []
    const seen = new Set<string>()
    const warnings: { ruleId: string; message: string }[] = []
    const response = await runSidecar(config, {
      command: 'retrieve-bundle',
      vault,
      ...parsed.length === 1 && match === 'any'
        ? { query: parsed[0] }
        : { terms: parsed, match },
    }, { signal })
    const rawItems = Array.isArray(response.items) ? response.items : []
    for (const raw of rawItems) {
      if (typeof raw !== 'object' || raw === null) continue
      const item = raw as { path?: unknown; title?: unknown; reason?: unknown; text?: unknown; kind?: unknown; passageId?: unknown }
      if (typeof item.path !== 'string') continue
      const pId = typeof item.passageId === 'string' ? item.passageId : undefined
      const itemKey = pId ? `${item.path}#${pId}` : item.path
      if (seen.has(itemKey)) continue
      seen.add(itemKey)
      const kind = item.kind === 'concept' || item.kind === 'entity' || item.kind === 'raw'
        ? item.kind
        : 'raw'
      items.push({
        path: item.path,
        title: typeof item.title === 'string' ? item.title : item.path,
        reason: typeof item.reason === 'string' ? item.reason : '',
        text: typeof item.text === 'string' ? item.text : '',
        kind,
      })
    }
    if (Array.isArray(response.warnings)) {
      for (const warning of response.warnings) {
        if (typeof warning === 'object' && warning !== null && 'code' in warning) {
          const record = warning as { code: unknown; message?: unknown }
          warnings.push({
            ruleId: typeof record.code === 'string' || typeof record.code === 'number' ? String(record.code) : '',
            message: typeof record.message === 'string' ? record.message : '',
          })
        }
      }
    }
    if (items.length === 0) {
      throw new AskKnowledgeError('no-hit', 'ask-knowledge/no-hit')
    }
    return boundRetrieveResult(items, warnings, bounds)
  })
}

/**
 * Look up one term and attach sidecar body.
 * @param config - sidecar home.
 * @param knowledgeHome - app-data directory.
 * @param libraryId - catalog id.
 * @param term - validated term.
 * @param bounds - effective payload caps.
 * @param cursor - continuation from the previous emitted page.
 * @param signal - caller lifetime.
 * @returns lookup fields.
 */
export async function lookupLibraryTerm(
  config: AskKnowledgeHomeConfig,
  knowledgeHome: string,
  libraryId: AskKnowledgeLibraryId,
  term: string,
  bounds: ResultBounds,
  cursor?: string,
  signal?: AbortSignal,
): Promise<AskKnowledgeLookup & {
  cursor?: string | null
  citations?: readonly string[]
  relatedLinks?: readonly string[]
  coverageStatus?: string
  neighbors?: AskKnowledgeNeighbors
  navigation?: AskKnowledgeNavigation
}> {
  const parsed = parseAskKnowledgeLookupTerm({ term })
  return await withLibraryLock(libraryId, async () => {
    const row = await requireLibrary(knowledgeHome, libraryId)
    const vault = await assertVaultDir(knowledgeHome, row)
    const response = await runSidecar(config, {
      command: 'lookup',
      vault,
      term: parsed,
      maxChars: Math.min(4000, bounds.maxChars),
      maxBytes: Math.max(512, Math.floor(bounds.maxTokens / 3)),
      ...cursor ? { cursor } : {},
    }, { signal })
    const text = typeof response.text === 'string' ? response.text : ''
    const path = typeof response.canonicalPath === 'string' ? response.canonicalPath : undefined
    if (path === undefined && text === '') {
      throw new AskKnowledgeError('no-hit', 'ask-knowledge/no-hit')
    }
    const neighbors = parseLibraryNeighbors(response.neighbors)
    const navigation = parseLibraryNavigation(response.navigation)
    const result: AskKnowledgeLookup & {
      cursor?: string | null
      citations?: readonly string[]
      relatedLinks?: readonly string[]
      coverageStatus?: string
      neighbors?: AskKnowledgeNeighbors
      navigation?: AskKnowledgeNavigation
    } = {
      term: parsed,
      ...path === undefined ? {} : { canonicalPath: path },
      ...text === '' ? {} : { text },
      cursor: typeof response.cursor === 'string' ? response.cursor : null,
      ...Array.isArray(response.citations) ? { citations: response.citations.map(String) } : {},
      ...Array.isArray(response.relatedLinks) ? { relatedLinks: response.relatedLinks.map(String) } : {},
      ...typeof response.coverageStatus === 'string' ? { coverageStatus: response.coverageStatus } : {},
      ...neighbors === undefined ? {} : { neighbors },
      ...navigation === undefined ? {} : { navigation },
      warnings: [],
    }
    if (tokenEstimate(JSON.stringify(result)) > bounds.maxTokens) {
      throw new AskKnowledgeError('ingest-failed', 'lookup metadata exceeds the payload allowance')
    }
    return result
  })
}


/** Re-export for callers that only need the default bounds. */
export { resolveResultBounds }

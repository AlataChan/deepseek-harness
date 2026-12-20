/**
 * Host folds for legacy single-library and ordered multi-library ask-knowledge
 * bindings. Event and projection keys live in {@link ./types.ts}; this module
 * owns the pure transitions and `ProjectionDefinition` objects.
 * @module @deepseek-ai/dsh-host-ask-knowledge/session
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import type { AskKnowledgeBinding } from './types.ts'

export type {
  AskKnowledgeBinding,
  AskKnowledgeBindingAppendedEvent,
  AskKnowledgeBindingRemovedEvent,
  AskKnowledgeBindingsReorderedEvent,
} from './types.ts'

const askKnowledgeBindingItemSchema = z.object({
  libraryId: z.string(),
  displayName: z.string(),
})

const askKnowledgeBindingSchema = z.union([
  askKnowledgeBindingItemSchema,
  z.null(),
])

const askKnowledgeBindingsSchema = z.array(askKnowledgeBindingItemSchema)

function isBinding(value: unknown): value is AskKnowledgeBinding {
  if (typeof value !== 'object' || value === null) return false
  const record = value as { libraryId?: unknown; displayName?: unknown }
  return typeof record.libraryId === 'string' && typeof record.displayName === 'string'
}

/**
 * Append a library without duplicates, preserving existing order if already present.
 * @param current - Current ordered bindings.
 * @param library - Library binding to append or refresh displayName on.
 * @returns Updated ordered bindings (same reference when unchanged).
 */
export function appendAskKnowledgeBinding(
  current: readonly AskKnowledgeBinding[],
  library: AskKnowledgeBinding,
): readonly AskKnowledgeBinding[] {
  const index = current.findIndex(item => item.libraryId === library.libraryId)
  if (index === -1) return [...current, library]
  const existing = current[index]
  if (existing !== undefined && existing.displayName === library.displayName) return current
  return current.map((item, idx) => (idx === index ? library : item))
}

/**
 * Remove one library by id while preserving the relative order of remaining bindings.
 * @param current - Current ordered bindings.
 * @param libraryId - Library identifier to detach.
 * @returns Remaining ordered bindings (same reference when absent).
 */
export function removeAskKnowledgeBinding(
  current: readonly AskKnowledgeBinding[],
  libraryId: string,
): readonly AskKnowledgeBinding[] {
  if (!current.some(item => item.libraryId === libraryId)) return current
  return current.filter(item => item.libraryId !== libraryId)
}

/**
 * Reorder currently bound libraries according to `libraryIds`, ignoring unknown
 * ids, deduplicating requested ids, and preserving any omitted bound libraries
 * at the end in their prior order.
 * @param current - Current ordered bindings.
 * @param libraryIds - Desired leading library id order.
 * @returns Reordered bindings (same reference when order is unchanged).
 */
export function reorderAskKnowledgeBindings(
  current: readonly AskKnowledgeBinding[],
  libraryIds: readonly string[],
): readonly AskKnowledgeBinding[] {
  if (current.length <= 1) return current
  const byId = new Map(current.map(item => [item.libraryId, item]))
  const next: AskKnowledgeBinding[] = []
  const seen = new Set<string>()
  for (const id of libraryIds) {
    if (seen.has(id)) continue
    const found = byId.get(id)
    if (found === undefined) continue
    seen.add(id)
    next.push(found)
  }
  for (const item of current) {
    if (!seen.has(item.libraryId)) next.push(item)
  }
  if (next.length === current.length && next.every((item, idx) => item === current[idx])) {
    return current
  }
  return next
}

/**
 * Apply one session event to an ordered ask-knowledge bindings list.
 * Legacy `ask-knowledge/bound` replaces the whole list; legacy
 * `ask-knowledge/unbound` clears the whole list; ordered events evolve from
 * the current projection.
 * @param state - Ordered bindings before `event`.
 * @param event - Candidate session event.
 * @returns Ordered bindings after `event` (same reference when unrelated/no-op).
 */
export function applyAskKnowledgeBindingsEvent(
  state: readonly AskKnowledgeBinding[],
  event: { readonly type: string; readonly data: unknown },
): readonly AskKnowledgeBinding[] {
  switch (event.type) {
    case 'ask-knowledge/bound': {
      if (!isBinding(event.data)) return state
      const first = state[0]
      if (
        state.length === 1
        && first !== undefined
        && first.libraryId === event.data.libraryId
        && first.displayName === event.data.displayName
      ) {
        return state
      }
      return [event.data]
    }
    case 'ask-knowledge/unbound':
      return state.length === 0 ? state : []
    case 'ask-knowledge/binding-appended': {
      const data = event.data as { readonly library?: unknown } | null | undefined
      if (data == null || !isBinding(data.library)) return state
      return appendAskKnowledgeBinding(state, data.library)
    }
    case 'ask-knowledge/binding-removed': {
      const data = event.data as { readonly libraryId?: unknown } | null | undefined
      if (data == null || typeof data.libraryId !== 'string') return state
      return removeAskKnowledgeBinding(state, data.libraryId)
    }
    case 'ask-knowledge/bindings-reordered': {
      const data = event.data as { readonly libraryIds?: unknown } | null | undefined
      if (data == null || !Array.isArray(data.libraryIds)) return state
      const ids = data.libraryIds.filter((id): id is string => typeof id === 'string')
      return reorderAskKnowledgeBindings(state, ids)
    }
    default:
      return state
  }
}

/**
 * Fold an entire event sequence into the ordered ask-knowledge bindings list.
 * @param events - Session event sequence (legacy, ordered, or mixed).
 * @returns Current ordered ask-knowledge bindings.
 */
export function foldAskKnowledgeBindings(
  events: readonly { readonly type: string; readonly data: unknown }[],
): readonly AskKnowledgeBinding[] {
  let state: readonly AskKnowledgeBinding[] = []
  for (const event of events) {
    state = applyAskKnowledgeBindingsEvent(state, event)
  }
  return state
}

function firstBinding(bindings: readonly AskKnowledgeBinding[]): AskKnowledgeBinding | null {
  return bindings[0] ?? null
}

/**
 * Legacy single-library Session ask-knowledge projection. Deterministically
 * projects the first remaining library in `askKnowledgeBindings` order, or null
 * when empty. `stateVersion: 3` tracks the state-deterministic ordered-event
 * fold so any prior `v1` or `v2` cached projection hints are invalidated and
 * refolded cleanly from the authoritative session log while keeping `v1` logs
 * and `v1 -> v3` upgrades valid.
 */
export const askKnowledgeBindingProjectionDefinition = {
  key: 'askKnowledgeBinding',
  stateSchema: askKnowledgeBindingSchema,
  init: () => null,
  apply: (state: AskKnowledgeBinding | null, event: SessionEvent): AskKnowledgeBinding | null => {
    switch (event.type) {
      case 'ask-knowledge/bound':
        return event.data
      case 'ask-knowledge/unbound':
        return null
      case 'ask-knowledge/binding-appended':
        return state === null || state.libraryId === event.data.library.libraryId
          ? event.data.library
          : state
      case 'ask-knowledge/binding-removed':
        if (state === null || state.libraryId !== event.data.libraryId) return state
        return firstBinding(event.data.bindings.filter(item => item.libraryId !== event.data.libraryId))
      case 'ask-knowledge/bindings-reordered':
        return state === null ? null : firstBinding(event.data.bindings)
      default:
        return state
    }
  },
  wire: { viewSchema: askKnowledgeBindingSchema, view: state => state },
  stateVersion: 3,
} satisfies ProjectionDefinition<'askKnowledgeBinding', AskKnowledgeBinding | null>

/**
 * Ordered multi-library Session ask-knowledge projection. Preserves replay of
 * legacy `ask-knowledge/bound` (replacement) and `ask-knowledge/unbound`
 * (clear) alongside distinct ordered binding events.
 */
export const askKnowledgeBindingsProjectionDefinition = {
  key: 'askKnowledgeBindings',
  stateSchema: askKnowledgeBindingsSchema,
  init: (): AskKnowledgeBinding[] => [],
  apply: (
    state: AskKnowledgeBinding[],
    event: SessionEvent,
  ): AskKnowledgeBinding[] => {
    const next = applyAskKnowledgeBindingsEvent(state, event)
    return next === state ? state : [...next]
  },
  wire: { viewSchema: askKnowledgeBindingsSchema, view: state => state },
  stateVersion: 1,
} satisfies ProjectionDefinition<'askKnowledgeBindings', AskKnowledgeBinding[]>

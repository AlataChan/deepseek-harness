/**
 * Pure types of the ask-knowledge domain: the one home of
 * `ask-knowledge/bound`, `ask-knowledge/unbound`, ordered multi-library
 * binding events, and the `askKnowledgeBinding` / `askKnowledgeBindings`
 * projection-key declarations, free of this package's host-side value imports.
 * @module @deepseek-ai/dsh-host-ask-knowledge/types
 */

/** Fields recorded when a Session is bound to one knowledge library. */
export interface AskKnowledgeBinding {
  readonly libraryId: string
  readonly displayName: string
}

/**
 * Payload recorded when a library is appended to a Session's ordered
 * ask-knowledge binding list. Carries the complete post-change ordered list so
 * single-pass projections stay whole-value self-describing.
 */
export interface AskKnowledgeBindingAppendedEvent {
  readonly library: AskKnowledgeBinding
  readonly bindings: readonly AskKnowledgeBinding[]
}

/**
 * Payload recorded when one library is removed from a Session's ordered
 * ask-knowledge binding list. Carries the remaining ordered list in full.
 */
export interface AskKnowledgeBindingRemovedEvent {
  readonly libraryId: string
  readonly bindings: readonly AskKnowledgeBinding[]
}

/**
 * Payload recorded when a Session's ordered ask-knowledge binding list is
 * explicitly reordered. Carries both the requested id order and the resolved
 * post-change ordered list.
 */
export interface AskKnowledgeBindingsReorderedEvent {
  readonly libraryIds: readonly string[]
  readonly bindings: readonly AskKnowledgeBinding[]
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Legacy replacement event: binds the Session to a single ask-knowledge
     * library, replacing any prior binding list.
     */
    'ask-knowledge/bound': AskKnowledgeBinding
    /**
     * Legacy clear event: clears the Session's ask-knowledge bindings.
     */
    'ask-knowledge/unbound': { readonly libraryId: string }
    /**
     * Duplicate-free ordered append of one library onto the current
     * `askKnowledgeBindings` projection.
     */
    'ask-knowledge/binding-appended': AskKnowledgeBindingAppendedEvent
    /**
     * Single-library removal from the current `askKnowledgeBindings`
     * projection, preserving the order of all remaining libraries.
     */
    'ask-knowledge/binding-removed': AskKnowledgeBindingRemovedEvent
    /**
     * Explicit reorder of the current `askKnowledgeBindings` projection.
     */
    'ask-knowledge/bindings-reordered': AskKnowledgeBindingsReorderedEvent
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    /** Host fold of the first remaining bound library, or null when empty. */
    askKnowledgeBinding: AskKnowledgeBinding | null
    /** Host fold of the ordered multi-library ask-knowledge bindings. */
    askKnowledgeBindings: AskKnowledgeBinding[]
  }
  interface SessionProjectionMap {
    /** Client-visible legacy primary bind: first remaining entry of `askKnowledgeBindings`, or null. */
    askKnowledgeBinding: AskKnowledgeBinding | null
    /** Client-visible ordered list of bound ask-knowledge libraries. */
    askKnowledgeBindings: AskKnowledgeBinding[]
  }
}

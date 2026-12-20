/** Contract behavior the seam itself owns: registration identity and typed failures. */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  AskKnowledge, AskKnowledgeError, AskKnowledgeIngestHandle, AskKnowledgeLibraryId,
} from '../src/index.ts'
import type {
  AskKnowledgeAttachLease, AskKnowledgeBundle, AskKnowledgeExtractResult, AskKnowledgeIngestResult,
  AskKnowledgeLibrary, AskKnowledgeLookup, AskKnowledgeStatus,
} from '../src/index.ts'
import {
  appendAskKnowledgeBinding,
  applyAskKnowledgeBindingsEvent,
  askKnowledgeBindingProjectionDefinition,
  askKnowledgeBindingsProjectionDefinition,
  foldAskKnowledgeBindings,
  removeAskKnowledgeBinding,
  reorderAskKnowledgeBindings,
} from '../src/session.ts'
import '../src/client.ts'

class StubAskKnowledge extends AskKnowledge {
  override listLibraries(_signal?: AbortSignal): Promise<AskKnowledgeLibrary[]> {
    return Promise.resolve([])
  }

  override listLibraryDocuments(): Promise<readonly string[]> {
    return Promise.resolve([])
  }

  override createLibrary(
    request: { displayName: string },
    _signal?: AbortSignal,
  ): Promise<AskKnowledgeLibrary> {
    return Promise.resolve({
      id: AskKnowledgeLibraryId('lib-1'),
      displayName: request.displayName,
      createdAt: '2026-08-31T00:00:00.000Z',
      lastUsedAt: '2026-08-31T00:00:00.000Z',
      missing: false,
      deleting: false,
    })
  }

  override renameLibrary(
    request: { libraryId: AskKnowledgeLibraryId; displayName: string },
    _signal?: AbortSignal,
  ): Promise<AskKnowledgeLibrary> {
    return Promise.resolve({
      id: request.libraryId,
      displayName: request.displayName,
      createdAt: '2026-08-31T00:00:00.000Z',
      lastUsedAt: '2026-08-31T00:00:00.000Z',
      missing: false,
      deleting: false,
    })
  }

  override removeLibrary(_request: { libraryId: AskKnowledgeLibraryId }): Promise<void> {
    return Promise.resolve()
  }

  override attach(request: {
    libraryId: AskKnowledgeLibraryId
    sessionId: SessionId
  }): Promise<AskKnowledgeAttachLease> {
    void request.sessionId
    return Promise.resolve({
      binding: { libraryId: request.libraryId, displayName: '库' },
      rollback: () => Promise.resolve(),
    })
  }

  override detach(_request: { sessionId: SessionId; libraryId?: AskKnowledgeLibraryId }): Promise<void> {
    return Promise.resolve()
  }

  override reorderBindings(_request: {
    sessionId: SessionId
    libraryIds: readonly AskKnowledgeLibraryId[]
  }): Promise<readonly { readonly libraryId: string; readonly displayName: string }[]> {
    return Promise.resolve([])
  }

  override beginIngest(): Promise<AskKnowledgeIngestHandle> {
    return Promise.resolve(AskKnowledgeIngestHandle('h1'))
  }

  override appendIngestChunk(): Promise<void> {
    return Promise.resolve()
  }

  override finishIngest(): Promise<AskKnowledgeIngestResult> {
    return Promise.resolve({ status: 'applied' })
  }

  override beginExtract(): Promise<AskKnowledgeIngestHandle> {
    return Promise.resolve(AskKnowledgeIngestHandle('h-extract'))
  }

  override appendExtractChunk(): Promise<void> {
    return Promise.resolve()
  }

  override finishExtract(): Promise<AskKnowledgeExtractResult> {
    return Promise.resolve({ filename: 'note.md', text: '正文', truncated: false })
  }

  override libraryStatus(request: {
    libraryId: AskKnowledgeLibraryId
  }): Promise<AskKnowledgeStatus> {
    return Promise.resolve({
      library: {
        id: request.libraryId,
        displayName: '库',
        createdAt: '2026-08-31T00:00:00.000Z',
        lastUsedAt: '2026-08-31T00:00:00.000Z',
        missing: false,
        deleting: false,
      },
      pendingAuditCount: 0,
    })
  }

  override retrieveBundle(): Promise<AskKnowledgeBundle> {
    return Promise.resolve({ items: [], warnings: [], tokenEstimate: 0 })
  }

  override lookup(): Promise<AskKnowledgeLookup> {
    return Promise.resolve({ term: '报销', warnings: [] })
  }

  override placeShortcut(): Promise<{ ok: boolean }> {
    return Promise.resolve({ ok: true })
  }

  override revealLibrary(): Promise<void> {
    return Promise.resolve()
  }
}

describe('AskKnowledge seam', () => {
  it('registers a subclass as ctx.askKnowledge and leaves with its fiber', async () => {
    const ctx = new Context()
    const fiber = ctx.plugin(StubAskKnowledge)
    await fiber.await()
    expect(ctx.get('askKnowledge')).toBeInstanceOf(StubAskKnowledge)
    await expect(ctx.get('askKnowledge')!.listLibraries()).resolves.toEqual([])
    await fiber.dispose()
    expect(ctx.get('askKnowledge')).toBeUndefined()
  })

  it('carries the business code and optional rule id on AskKnowledgeError', () => {
    const failure = new AskKnowledgeError('file-too-large', 'too big', { ruleId: 'file-size', limit: 3 })
    expect(failure.name).toBe('AskKnowledgeError')
    expect(failure.code).toBe('file-too-large')
    expect(failure.details.ruleId).toBe('file-size')
    expect(failure.details.limit).toBe(3)
    expect(failure).toBeInstanceOf(Error)
    const bare = new AskKnowledgeError('ingest-failed', 'no details')
    expect(bare.details).toEqual({})
  })

  it('brands library and ingest-handle ids', () => {
    expect(AskKnowledgeLibraryId('lib-1')).toBe('lib-1')
    expect(AskKnowledgeIngestHandle('h1')).toBe('h1')
  })

  it('folds bound and unbound into the projection and ignores other events', () => {
    const bound = { libraryId: 'lib-1', displayName: '制度' }
    expect(askKnowledgeBindingProjectionDefinition.init()).toBeNull()
    const fold = askKnowledgeBindingProjectionDefinition.apply
    expect(fold(null, {
      type: 'ask-knowledge/bound',
      data: bound,
    } as never)).toEqual(bound)
    expect(fold(bound, {
      type: 'ask-knowledge/unbound',
      data: { libraryId: 'lib-1' },
    } as never)).toBeNull()
    expect(fold(bound, {
      type: 'session/title',
      data: { title: 'x' },
    } as never)).toEqual(bound)
    expect(askKnowledgeBindingProjectionDefinition.wire.view(bound)).toEqual(bound)
    expect(askKnowledgeBindingProjectionDefinition.key).toBe('askKnowledgeBinding')
    expect(askKnowledgeBindingProjectionDefinition.stateVersion).toBe(2)
  })

  it('folds mixed legacy and ordered multi-library events with deterministic primary projection', () => {
    const a = { libraryId: 'lib-a', displayName: 'A' }
    const b = { libraryId: 'lib-b', displayName: 'B' }
    const c = { libraryId: 'lib-c', displayName: 'C' }
    const events = [
      { type: 'ask-knowledge/bound', data: a },
      { type: 'ask-knowledge/bound', data: b },
      { type: 'ask-knowledge/binding-appended', data: { library: c, bindings: [b, c] } },
      { type: 'ask-knowledge/binding-appended', data: { library: b, bindings: [b, c] } },
      { type: 'ask-knowledge/bindings-reordered', data: { libraryIds: ['lib-c', 'lib-b'], bindings: [c, b] } },
      { type: 'ask-knowledge/binding-removed', data: { libraryId: 'lib-c', bindings: [b] } },
    ]
    expect(foldAskKnowledgeBindings(events)).toEqual([b])

    let ordered = askKnowledgeBindingsProjectionDefinition.init()
    let primary: ReturnType<typeof askKnowledgeBindingProjectionDefinition.apply> = askKnowledgeBindingProjectionDefinition.init()
    for (const event of events) {
      ordered = askKnowledgeBindingsProjectionDefinition.apply(ordered, event as never)
      primary = askKnowledgeBindingProjectionDefinition.apply(primary, event as never)
    }
    expect(ordered).toEqual([b])
    expect(primary).toEqual(b)

    // Legacy unbound clears everything
    const clearEvent = { type: 'ask-knowledge/unbound', data: { libraryId: 'lib-b' } } as never
    expect(askKnowledgeBindingsProjectionDefinition.apply(ordered, clearEvent)).toEqual([])
    expect(askKnowledgeBindingProjectionDefinition.apply(primary, clearEvent)).toBeNull()
  })

  it('handles displayName updates, no-op transitions, partial/duplicate reorders, and malformed events cleanly', () => {
    const a = { libraryId: 'lib-a', displayName: 'A' }
    const b = { libraryId: 'lib-b', displayName: 'B' }
    const c = { libraryId: 'lib-c', displayName: 'C' }

    const renamed = appendAskKnowledgeBinding([a, b], { libraryId: 'lib-a', displayName: 'A2' })
    expect(renamed).toEqual([{ libraryId: 'lib-a', displayName: 'A2' }, b])
    expect(removeAskKnowledgeBinding(renamed, 'missing')).toBe(renamed)
    expect(reorderAskKnowledgeBindings([a], ['lib-a'])).toEqual([a])
    expect(reorderAskKnowledgeBindings([a, b, c], ['lib-b', 'lib-b', 'unknown'])).toEqual([b, a, c])
    const sameRef = [a, b] as const
    expect(reorderAskKnowledgeBindings(sameRef, ['lib-a', 'lib-b'])).toBe(sameRef)

    expect(applyAskKnowledgeBindingsEvent([a], { type: 'ask-knowledge/bound', data: a })).toEqual([a])
    expect(applyAskKnowledgeBindingsEvent([a], { type: 'ask-knowledge/bound', data: { libraryId: 'lib-a', displayName: 'A2' } }))
      .toEqual([{ libraryId: 'lib-a', displayName: 'A2' }])
    expect(applyAskKnowledgeBindingsEvent([], { type: 'ask-knowledge/unbound', data: {} })).toEqual([])
    expect(applyAskKnowledgeBindingsEvent([a], { type: 'ask-knowledge/bound', data: null })).toEqual([a])
    expect(applyAskKnowledgeBindingsEvent([a], { type: 'ask-knowledge/binding-appended', data: null })).toEqual([a])
    expect(applyAskKnowledgeBindingsEvent([a], { type: 'ask-knowledge/binding-removed', data: {} })).toEqual([a])
    expect(applyAskKnowledgeBindingsEvent([a], { type: 'ask-knowledge/bindings-reordered', data: {} })).toEqual([a])
    expect(applyAskKnowledgeBindingsEvent([a], { type: 'session/title', data: { title: 'x' } })).toEqual([a])
    expect(askKnowledgeBindingsProjectionDefinition.wire.view([a])).toEqual([a])
  })

  it('keeps legacy askKnowledgeBinding aligned with askKnowledgeBindings[0] even on stale snapshots and edge transitions', () => {
    const a = { libraryId: 'lib-a', displayName: 'A' }
    const aRenamed = { libraryId: 'lib-a', displayName: 'A-Renamed' }
    const b = { libraryId: 'lib-b', displayName: 'B' }
    const foldPrimary = askKnowledgeBindingProjectionDefinition.apply
    const foldOrdered = askKnowledgeBindingsProjectionDefinition.apply

    // Stale data.bindings on append after primary was detached must still project the appended library, not the removed one.
    const staleEvents = [
      { type: 'ask-knowledge/bound', data: a },
      { type: 'ask-knowledge/binding-removed', data: { libraryId: 'lib-a', bindings: [] } },
      { type: 'ask-knowledge/binding-appended', data: { library: b, bindings: [a, b] } },
    ]
    let primary: ReturnType<typeof foldPrimary> = askKnowledgeBindingProjectionDefinition.init()
    let ordered = askKnowledgeBindingsProjectionDefinition.init()
    for (const event of staleEvents) {
      primary = foldPrimary(primary, event as never)
      ordered = foldOrdered(ordered, event as never)
    }
    expect(ordered).toEqual([b])
    expect(primary).toEqual(b)

    // Primary rename updates legacy projection; appending or removing non-primary keeps primary; removing/reordering null stays null.
    expect(foldPrimary(a, {
      type: 'ask-knowledge/binding-appended',
      data: { library: aRenamed, bindings: [aRenamed, b] },
    } as never)).toEqual(aRenamed)
    expect(foldPrimary(a, {
      type: 'ask-knowledge/binding-appended',
      data: { library: b, bindings: [b, a] },
    } as never)).toEqual(a)
    expect(foldPrimary(a, {
      type: 'ask-knowledge/binding-removed',
      data: { libraryId: 'lib-b', bindings: [b] },
    } as never)).toEqual(a)
    expect(foldPrimary(a, {
      type: 'ask-knowledge/binding-removed',
      data: { libraryId: 'lib-a', bindings: [a, b] },
    } as never)).toEqual(b)
    expect(foldPrimary(null, {
      type: 'ask-knowledge/binding-removed',
      data: { libraryId: 'lib-a', bindings: [b] },
    } as never)).toBeNull()
    expect(foldPrimary(null, {
      type: 'ask-knowledge/bindings-reordered',
      data: { libraryIds: ['lib-b'], bindings: [b] },
    } as never)).toBeNull()
  })
})

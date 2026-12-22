/**
 * Ordinary session compatibility alongside read-only desktop assistance history:
 * - Proves real Cordis plugin initialization (`SessionController[Service.init]`),
 *   ordinary model selection adoption (`selectionFor(agent).adopt`),
 *   `createOwnedSession` project-directory creation and error handling,
 *   ordinary `listEntries` mid-flight cancellation and error mapping, and
 *   ordinary Ask Knowledge remote forwarding all preserve full behavior alongside
 *   cold read-only `desktop-assist` records.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import {
  AskKnowledge,
  AskKnowledgeLibraryId,
  type AskKnowledgeAttachLease,
  type AskKnowledgeBinding,
  type AskKnowledgeBundle,
  type AskKnowledgeExtractResult,
  type AskKnowledgeIngestHandle,
  type AskKnowledgeIngestResult,
  type AskKnowledgeLibrary,
  type AskKnowledgeLookup,
  type AskKnowledgeStatus,
} from '@deepseek-ai/dsh-host-ask-knowledge'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { WorkspaceEntriesError } from '@deepseek-ai/dsh-host-workspace-entries'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId, type Session, type SessionHeader } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { ApiSessionAgentController } from '../src/agent.ts'
import SessionController from '../src/index.ts'
import {
  createSessionTestController,
  createSessionTestRemote,
  installSessionReadTestServices,
  testSessionPersistence,
} from './test-remote.ts'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeHeader(
  id: string,
  createdAt: number,
  extra: Partial<Pick<SessionHeader, 'cwd' | 'agentPreset'>> = {},
): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: SessionId(id),
    createdAt,
    isSeeded: false,
    ...extra,
  }
}

function createStubAgent(session: Session, selectSpy: (next: ModelSelection) => void): Agent {
  let current: ModelSelection | undefined
  return {
    id: session.id,
    session,
    status: 'idle',
    model: {
      current: () => current,
      select: (next: ModelSelection) => {
        selectSpy(next)
        current = next
      },
    },
  } as never
}

class InMemoryAskKnowledge extends AskKnowledge {
  static inject = ['sessions', 'sessionProjections']
  libraries: AskKnowledgeLibrary[] = []
  readonly renamed: Array<{ libraryId: string; displayName: string }> = []
  readonly removed: string[] = []
  readonly ingestsStarted: Array<{ libraryId: string; filename: string }> = []
  readonly ingestsFinished: string[] = []

  override listLibraries(): Promise<AskKnowledgeLibrary[]> {
    return Promise.resolve([...this.libraries])
  }

  override listLibraryDocuments(): Promise<readonly string[]> {
    return Promise.resolve([])
  }

  override createLibrary(request: { displayName: string }): Promise<AskKnowledgeLibrary> {
    const row: AskKnowledgeLibrary = {
      id: AskKnowledgeLibraryId(`compat-lib-${String(this.libraries.length + 1)}`),
      displayName: request.displayName,
      createdAt: '2026-12-22T00:00:00.000Z',
      lastUsedAt: '2026-12-22T00:00:00.000Z',
      missing: false,
      deleting: false,
    }
    this.libraries = [...this.libraries, row]
    return Promise.resolve(row)
  }

  override renameLibrary(request: {
    libraryId: AskKnowledgeLibrary['id']
    displayName: string
  }): Promise<AskKnowledgeLibrary> {
    this.renamed.push({ libraryId: request.libraryId, displayName: request.displayName })
    const existing = this.libraries.find(item => item.id === request.libraryId)
    const updated: AskKnowledgeLibrary = {
      ...(existing ?? {
        id: request.libraryId,
        createdAt: '2026-12-22T00:00:00.000Z',
        lastUsedAt: '2026-12-22T00:00:00.000Z',
        missing: false,
        deleting: false,
      }),
      displayName: request.displayName,
    }
    this.libraries = this.libraries.map(item => (item.id === request.libraryId ? updated : item))
    return Promise.resolve(updated)
  }

  override removeLibrary(request: { libraryId: AskKnowledgeLibrary['id'] }): Promise<void> {
    this.removed.push(request.libraryId)
    this.libraries = this.libraries.filter(item => item.id !== request.libraryId)
    return Promise.resolve()
  }

  override attach(): Promise<AskKnowledgeAttachLease> {
    return Promise.resolve({
      binding: { libraryId: 'compat-lib-1', displayName: 'Handbook' },
      rollback: async () => undefined,
    })
  }

  override detach(): Promise<void> {
    return Promise.resolve()
  }

  override reorderBindings(): Promise<readonly AskKnowledgeBinding[]> {
    return Promise.resolve([])
  }

  override beginIngest(request: {
    libraryId: AskKnowledgeLibrary['id']
    filename: string
  }): Promise<AskKnowledgeIngestHandle> {
    this.ingestsStarted.push({ libraryId: request.libraryId, filename: request.filename })
    return Promise.resolve('compat-ingest-1' as AskKnowledgeIngestHandle)
  }

  override appendIngestChunk(): Promise<void> {
    return Promise.resolve()
  }

  override finishIngest(request: { handle: AskKnowledgeIngestHandle }): Promise<AskKnowledgeIngestResult> {
    this.ingestsFinished.push(request.handle)
    return Promise.resolve({ status: 'applied', rawRelPath: 'raw/handbook.md' })
  }

  override beginExtract(): Promise<AskKnowledgeIngestHandle> {
    return Promise.resolve('compat-extract-1' as AskKnowledgeIngestHandle)
  }

  override appendExtractChunk(): Promise<void> {
    return Promise.resolve()
  }

  override finishExtract(): Promise<AskKnowledgeExtractResult> {
    return Promise.resolve({ filename: 'note.md', text: 'body', truncated: false })
  }

  override libraryStatus(): Promise<AskKnowledgeStatus> {
    return Promise.resolve({ library: this.libraries[0]!, pendingAuditCount: 0 })
  }

  override retrieveBundle(): Promise<AskKnowledgeBundle> {
    return Promise.resolve({ items: [], warnings: [], tokenEstimate: 0 })
  }

  override lookup(): Promise<AskKnowledgeLookup> {
    return Promise.resolve({ term: 'policy', canonicalPath: 'wiki/policy.md', text: 'body', warnings: [] })
  }

  override placeShortcut(): Promise<{ ok: boolean }> {
    return Promise.resolve({ ok: true })
  }

  override revealLibrary(): Promise<void> {
    return Promise.resolve()
  }
}

describe('Ordinary session compatibility alongside read-only desktop-assist history', () => {
  it('initializes SessionController as a Cordis plugin with both ordinary and read-only persisted sessions', async () => {
    const ctx = new Context()
    await ctx.plugin(TypertRegistry)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    installSessionReadTestServices(ctx)

    const ordinaryHeader = makeHeader('compat-init-ordinary', 1_700_000_000_000, { cwd: '/tmp/compat-init' })
    const readOnlyHeader = makeHeader('compat-init-ro', 1_700_000_010_000, { agentPreset: 'desktop-assist' })
    const metas = [ordinaryHeader, readOnlyHeader]

    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve(metas),
      stat: (id: SessionId) => {
        const meta = metas.find(item => item.id === id)
        if (meta === undefined) return Promise.resolve(undefined)
        return Promise.resolve({
          header: meta,
          revision: SessionPersistenceRevision(`compat:${id}`),
          eventCount: 0,
        })
      },
      inspect: (id: SessionId) => {
        const meta = metas.find(item => item.id === id)
        if (meta === undefined) return Promise.resolve(undefined)
        return Promise.resolve({ meta, events: [] })
      },
    }) as never)

    const policy = {
      evaluateHeader: (header: SessionHeader) => ({
        visible: header.agentPreset === 'desktop-assist',
        readOnly: true as const,
        displayTitle: 'Notes',
      }),
    }
    ctx.provide('agentPresets', {
      resolve: vi.fn(async (id?: string) => ({ id: id ?? 'standard' })),
      mount: vi.fn(async () => undefined),
      presetOf: vi.fn(() => undefined),
      readOnlyHistoryPolicyFor: (preset: string | undefined) =>
        preset === 'desktop-assist' ? policy : undefined,
    } as never)

    const dispose = (): void => {}
    ctx.provide('agentDefaultModel', {
      currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      saveSelection: async () => undefined,
    } as never)
    ctx.provide('agents', {
      get: () => undefined,
      list: () => [],
      isOwnedBy: () => false,
    } as never)
    ctx.provide('attachments', {
      imageLimits: {
        maxImageBytes: 1024 * 1024,
        maxImagesPerMessage: 4,
        maxMessageImageBytes: 4 * 1024 * 1024,
        maxImagePixels: 1_000_000,
        maxImageDimension: 2048,
        mediaTypes: ['image/png'],
      },
    } as never)
    ctx.provide('fileUploads', {
      registerAgentResolver: () => dispose,
      resolve: () => undefined,
      bindPrompt: () => ({ commit: () => {}, [Symbol.dispose]: () => {} }),
      retirePrompt: () => {},
    } as never)
    ctx.provide('fs', {} as never)
    ctx.provide('llm', {
      listModels: async () => [{ id: 'deepseek-chat', name: 'deepseek-chat' }],
      listProviders: () => [{ id: 'deepseek', name: 'deepseek' }],
    } as never)
    ctx.provide('workspaceRegistry', {
      list: () => [],
      get: () => undefined,
    } as never)

    const fiber = ctx.plugin(SessionController, { nativeOpen: false })
    await fiber.await()

    const controller = ctx.get('sessionController')
    expect(controller).toBeDefined()
    const listed = await controller!.list({}, new AbortController().signal)
    expect(listed.items).toEqual([
      expect.objectContaining({
        sessionId: readOnlyHeader.id,
        readOnly: true,
        displayTitle: 'Notes',
        agentAvailable: false,
      }),
      expect.objectContaining({
        sessionId: ordinaryHeader.id,
        cwd: '/tmp/compat-init',
        agentAvailable: false,
      }),
    ])
    expect(listed.items.find(row => row.sessionId === ordinaryHeader.id)?.readOnly).toBeUndefined()

    await fiber.dispose()
  })

  it('preserves ordinary selection adoption and createOwnedSession directory handling alongside read-only history', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-history-compat-'))
    tempDirs.push(tempRoot)
    const projectDir = join(tempRoot, 'ordinary-project')
    const blockingFile = join(tempRoot, 'not-a-directory')
    writeFileSync(blockingFile, 'regular file')

    const ctx = new Context()
    await ctx.plugin(TypertRegistry)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    installSessionReadTestServices(ctx)

    const selectSpy = vi.fn<(next: ModelSelection) => void>()
    await ctx.plugin(AgentRegistry)
    vi.spyOn(ctx.agents, 'create').mockImplementation(async (options) => {
      const createdSession = ctx.sessions.create(
        options.sessionId,
        options.meta === undefined ? {} : { meta: options.meta },
      )
      const createdAgent = createStubAgent(createdSession, selectSpy)
      await options.setup?.(ctx, createdAgent)
      return { agent: createdAgent, dispose: () => Promise.resolve() }
    })
    ctx.provide('agentDefaultModel', {
      currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      saveSelection: async () => undefined,
    } as never)

    const readOnlyHeader = makeHeader('compat-agent-ro', 1_700_000_020_000, { agentPreset: 'desktop-assist' })
    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve([readOnlyHeader]),
      inspect: (id: SessionId) =>
        id === readOnlyHeader.id ? Promise.resolve({ meta: readOnlyHeader, events: [] }) : Promise.resolve(undefined),
    }) as never)

    const agents = new ApiSessionAgentController(ctx)

    // 1. Ordinary createOwnedSession with no agentPresets service creates a preset-less session.
    const owned = await agents.createOwnedSession(SessionId('compat-owned-ordinary'), projectDir, undefined)
    expect(owned.agent.session.header.cwd).toBe(projectDir)
    expect(owned.agent.session.header.agentPreset).toBeUndefined()

    // 2. Ordinary selection.adopt updates pending selection without triggering agent.model.select,
    //    and consumeSelection retires that pending selection on matching request header.
    const adoptedSelection: ModelSelection = {
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      reasoningEffort: ReasoningEffortId('high'),
    }
    const selection = agents.selectionFor(owned.agent)
    selection.adopt(adoptedSelection)
    expect(selectSpy).not.toHaveBeenCalled()
    expect(selection.current).toEqual(adoptedSelection)
    expect(agents.consumeSelection(owned.agent, 'deepseek', 'deepseek-reasoner', 'high')).toBe(true)
    expect(selection.current).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })

    // 3. createOwnedSession surfaces project-directory creation failure cleanly with cause.
    await expect(
      agents.createOwnedSession(SessionId('compat-owned-mkdir-fail'), join(blockingFile, 'nested'), undefined),
    ).rejects.toThrow(/failed to ensure project directory/)

    // 4. Coexisting cold read-only desktop-assist session still refuses Agent activation.
    const resolvedRo = await agents.resolveAgent(readOnlyHeader.id)
    expect('error' in resolvedRo && resolvedRo.error.code).toBe('session/agent-busy')

    await owned.handle.dispose()
  })

  it('preserves ordinary listEntries mid-flight abort and error mapping while refusing read-only sessions', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)

    const ordinarySession = ctx.sessions.create(SessionId('compat-entries-ordinary'), { meta: { cwd: '/proj' } })
    const readOnlyHeader = makeHeader('compat-entries-ro', 1_700_000_030_000, { agentPreset: 'desktop-assist' })

    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve([readOnlyHeader]),
      inspect: (id: SessionId) =>
        id === readOnlyHeader.id ? Promise.resolve({ meta: readOnlyHeader, events: [] }) : Promise.resolve(undefined),
    }) as never)
    ctx.provide('agentPresets', {
      resolve: vi.fn(async (id?: string) => ({ id: id ?? 'standard' })),
      mount: vi.fn(async () => undefined),
      presetOf: vi.fn(() => undefined),
      readOnlyHistoryPolicyFor: (preset: string | undefined) =>
        preset === 'desktop-assist'
          ? { evaluateHeader: () => ({ visible: true, readOnly: true as const, displayTitle: 'Notes' }) }
          : undefined,
    } as never)

    let listImpl: (request: { root: string; path?: string }, signal?: AbortSignal) => Promise<unknown> = async () => ({
      root: '/proj',
      path: '/proj',
      entries: [],
      truncated: false,
    })
    const listSpy = vi.fn((request: { root: string; path?: string }, signal?: AbortSignal) => listImpl(request, signal))
    ctx.provide('workspaceEntries', { list: listSpy } as never)

    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      cwd: '/proj',
    })

    // Read-only session refuses before invoking workspaceEntries.list.
    await expect(remote.listEntries({ sessionId: readOnlyHeader.id }))
      .resolves.toMatchObject({ ok: false, error: { code: 'session/entries-unreadable' } })
    expect(listSpy).not.toHaveBeenCalled()

    // 1. Mid-flight abort inside capability.list throws gateway/cancelled directly from SessionController.listEntries.
    const directController = createSessionTestController(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      cwd: '/proj',
    })
    const started = Promise.withResolvers<undefined>()
    listImpl = (_req, signal) => new Promise((_resolve, reject) => {
      started.resolve(undefined)
      signal?.addEventListener('abort', () => { reject(new Error('mid-flight abort')) }, { once: true })
    })
    const abort = new AbortController()
    const pending = directController.listEntries({ sessionId: ordinarySession.id }, abort.signal)
    await started.promise
    abort.abort()
    await expect(pending).rejects.toMatchObject({
      code: 'gateway/cancelled',
      message: 'workspace listing was aborted',
    })

    // 2. entries-outside-root without an explicit root falls back to empty string in details.root.
    listImpl = async () => {
      throw new WorkspaceEntriesError('entries-outside-root', '/etc', '/etc outside root')
    }
    await expect(remote.listEntries({ sessionId: ordinarySession.id, path: '/etc' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'session/entries-outside-root', details: { path: '/etc', root: '' } },
    })

    // 3. Non-Error throw from workspaceEntries maps to gateway/internal via String(error).
    listImpl = async () => {
      throw 'raw-storage-fault'
    }
    const rawFaultRes = await remote.listEntries({ sessionId: ordinarySession.id })
    expect(rawFaultRes.ok).toBe(false)
    if (!rawFaultRes.ok) {
      expect(rawFaultRes.error.code).toBe('gateway/internal')
      expect(rawFaultRes.error.message).toBe('raw-storage-fault')
    }
  })

  it('forwards ordinary Ask Knowledge library and ingest remotes alongside read-only desktop-assist history', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(InMemoryAskKnowledge)

    const readOnlyHeader = makeHeader('compat-ak-ro', 1_700_000_040_000, { agentPreset: 'desktop-assist' })
    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve([readOnlyHeader]),
      inspect: (id: SessionId) =>
        id === readOnlyHeader.id ? Promise.resolve({ meta: readOnlyHeader, events: [] }) : Promise.resolve(undefined),
    }) as never)
    ctx.provide('agentPresets', {
      resolve: vi.fn(async (id?: string) => ({ id: id ?? 'standard' })),
      mount: vi.fn(async () => undefined),
      presetOf: vi.fn(() => undefined),
      readOnlyHistoryPolicyFor: (preset: string | undefined) =>
        preset === 'desktop-assist'
          ? { evaluateHeader: () => ({ visible: true, readOnly: true as const, displayTitle: 'Notes' }) }
          : undefined,
    } as never)

    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })

    const created = await remote.createAskKnowledgeLibrary({ displayName: 'Handbook' })
    expect(created.ok).toBe(true)
    if (!created.ok) throw new Error('expected library creation to succeed')

    const renamed = await remote.renameAskKnowledgeLibrary({
      libraryId: created.value.id,
      displayName: 'Updated Handbook',
    })
    expect(renamed).toMatchObject({
      ok: true,
      value: { id: created.value.id, displayName: 'Updated Handbook' },
    })

    const handle = await remote.beginAskKnowledgeIngest({
      libraryId: created.value.id,
      filename: 'handbook.md',
    })
    expect(handle).toEqual({ ok: true, value: 'compat-ingest-1' })

    const finished = await remote.finishAskKnowledgeIngest({ handle: 'compat-ingest-1' })
    expect(finished).toEqual({
      ok: true,
      value: { status: 'applied', rawRelPath: 'raw/handbook.md' },
    })

    const removed = await remote.removeAskKnowledgeLibrary({ libraryId: created.value.id })
    expect(removed).toEqual({ ok: true, value: undefined })

    const stub = ctx.get('askKnowledge') as InMemoryAskKnowledge
    expect(stub.renamed).toEqual([{ libraryId: created.value.id, displayName: 'Updated Handbook' }])
    expect(stub.ingestsStarted).toEqual([{ libraryId: created.value.id, filename: 'handbook.md' }])
    expect(stub.ingestsFinished).toEqual(['compat-ingest-1'])
    expect(stub.removed).toEqual([created.value.id])

    // Read-only desktop-assist history remains visible and readOnly.
    const listed = await remote.list({})
    expect(listed.ok).toBe(true)
    if (listed.ok) {
      expect(listed.value.items).toEqual([
        expect.objectContaining({
          sessionId: readOnlyHeader.id,
          readOnly: true,
          displayTitle: 'Notes',
          agentAvailable: false,
        }),
      ])
    }
  })
})

/** session ask-knowledge remotes: unavailable, attach without preset lock, ingest chunks. */

import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent, AgentFactory } from '@deepseek-ai/dsh-agent'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import {
  AskKnowledge,
  AskKnowledgeError,
  AskKnowledgeLibraryId,
  appendAskKnowledgeBinding,
  askKnowledgeBindingProjectionDefinition,
  askKnowledgeBindingsProjectionDefinition,
  removeAskKnowledgeBinding,
  reorderAskKnowledgeBindings,
} from '@deepseek-ai/dsh-host-ask-knowledge'
import type {
  AskKnowledgeAttachLease, AskKnowledgeBinding, AskKnowledgeBundle, AskKnowledgeExtractResult,
  AskKnowledgeIngestHandle, AskKnowledgeIngestResult, AskKnowledgeLibrary, AskKnowledgeLookup, AskKnowledgeStatus,
} from '@deepseek-ai/dsh-host-ask-knowledge'
import { askDataBindingProjectionDefinition } from '@deepseek-ai/dsh-host-ask-data'
import { agentPresetProjectionDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { createSessionTestRemote } from './test-remote.ts'
import { ASK_KNOWLEDGE_MAX_CHUNK_BYTES } from '../src/types.ts'
import type { SessionRequestId } from '../src/types.ts'

class StubAskKnowledge extends AskKnowledge {
  static inject = ['sessions', 'sessionProjections']
  libraries: AskKnowledgeLibrary[] = []
  lastAttach: { libraryId: string; sessionId: string } | undefined
  attachImpl: () => Promise<AskKnowledgeAttachLease> = async () => ({
    binding: { libraryId: 'lib-1', displayName: '制度' },
    rollback: async () => undefined,
  })
  retrieveBundleImpl: ((request: { libraryId: AskKnowledgeLibrary['id']; terms: readonly string[] }) => Promise<AskKnowledgeBundle>) | undefined
  lookupImpl: ((request: { libraryId: AskKnowledgeLibrary['id']; term: string }) => Promise<AskKnowledgeLookup>) | undefined
  reorderImpl: ((request: { sessionId: SessionId; libraryIds: readonly AskKnowledgeLibrary['id'][] }) => Promise<readonly AskKnowledgeBinding[]>) | undefined

  override listLibraries(): Promise<AskKnowledgeLibrary[]> {
    return Promise.resolve(this.libraries)
  }

  override listLibraryDocuments(): Promise<readonly string[]> {
    return Promise.resolve(['raw/制度.md'])
  }

  override createLibrary(request: { displayName: string }): Promise<AskKnowledgeLibrary> {
    const id = AskKnowledgeLibraryId(`lib-${this.libraries.length + 1}`)
    const row: AskKnowledgeLibrary = {
      id,
      displayName: request.displayName,
      createdAt: '2026-08-31T00:00:00.000Z',
      lastUsedAt: '2026-08-31T00:00:00.000Z',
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
    const current = this.libraries[0]
    if (current === undefined) throw new AskKnowledgeError('library-missing', 'missing')
    const next = { ...current, displayName: request.displayName }
    this.libraries = [next]
    return Promise.resolve(next)
  }

  override removeLibrary(): Promise<void> {
    this.libraries = []
    return Promise.resolve()
  }

  override async attach(request: {
    libraryId: AskKnowledgeLibrary['id']
    sessionId: SessionId
    mode?: 'replace' | 'append'
  }): Promise<AskKnowledgeAttachLease> {
    this.lastAttach = { libraryId: request.libraryId, sessionId: request.sessionId }
    const session = this.ctx.sessions.get(request.sessionId)
    const lib = this.libraries.find(item => item.id === request.libraryId)
    if (session !== undefined && lib !== undefined && request.mode === 'append') {
      const binding: AskKnowledgeBinding = { libraryId: lib.id, displayName: lib.displayName }
      const current = this.ctx.sessionProjections.snapshot(session, ['askKnowledgeBindings']).values.askKnowledgeBindings ?? []
      const next = appendAskKnowledgeBinding(current, binding)
      session.append('ask-knowledge/binding-appended', { library: binding, bindings: next })
    }
    return this.attachImpl()
  }

  override detach(request: { sessionId: SessionId; libraryId?: AskKnowledgeLibrary['id'] }): Promise<void> {
    const session = this.ctx.sessions.get(request.sessionId)
    if (session !== undefined) {
      if (request.libraryId !== undefined) {
        const current = this.ctx.sessionProjections.snapshot(session, ['askKnowledgeBindings']).values.askKnowledgeBindings ?? []
        const next = removeAskKnowledgeBinding(current, request.libraryId)
        session.append('ask-knowledge/binding-removed', { libraryId: request.libraryId, bindings: next })
      } else {
        session.append('ask-knowledge/unbound', { libraryId: '' })
      }
    }
    return Promise.resolve()
  }

  override reorderBindings(request: {
    sessionId: SessionId
    libraryIds: readonly AskKnowledgeLibrary['id'][]
  }): Promise<readonly AskKnowledgeBinding[]> {
    if (this.reorderImpl !== undefined) return this.reorderImpl(request)
    const session = this.ctx.sessions.get(request.sessionId)
    if (session === undefined) return Promise.resolve([])
    const current = this.ctx.sessionProjections.snapshot(session, ['askKnowledgeBindings']).values.askKnowledgeBindings ?? []
    const next = reorderAskKnowledgeBindings(current, request.libraryIds)
    session.append('ask-knowledge/bindings-reordered', {
      libraryIds: next.map(item => item.libraryId),
      bindings: next,
    })
    return Promise.resolve(next)
  }

  override beginIngest(): Promise<AskKnowledgeIngestHandle> {
    return Promise.resolve('handle-1' as AskKnowledgeIngestHandle)
  }

  override appendIngestChunk(): Promise<void> {
    return Promise.resolve()
  }

  override finishIngest(): Promise<AskKnowledgeIngestResult> {
    return Promise.resolve({ status: 'applied', rawRelPath: 'raw/a.md' })
  }

  override beginExtract(): Promise<AskKnowledgeIngestHandle> {
    return Promise.resolve('handle-extract' as AskKnowledgeIngestHandle)
  }

  override appendExtractChunk(): Promise<void> {
    return Promise.resolve()
  }

  override finishExtract(): Promise<AskKnowledgeExtractResult> {
    return Promise.resolve({ filename: 'note.md', text: '正文', truncated: false })
  }

  override libraryStatus(): Promise<AskKnowledgeStatus> {
    return Promise.resolve({ library: this.libraries[0]!, pendingAuditCount: 0 })
  }

  override retrieveBundle(request: { libraryId: AskKnowledgeLibrary['id']; terms: readonly string[] }): Promise<AskKnowledgeBundle> {
    if (this.retrieveBundleImpl !== undefined) return this.retrieveBundleImpl(request)
    return Promise.resolve({
      items: [{ path: 'wiki/报销.md', title: '报销', reason: '', text: '正文', kind: 'raw' }],
      warnings: [],
      tokenEstimate: 1,
    })
  }

  override lookup(request: { libraryId: AskKnowledgeLibrary['id']; term: string }): Promise<AskKnowledgeLookup> {
    if (this.lookupImpl !== undefined) return this.lookupImpl(request)
    return Promise.resolve({ term: '报销', canonicalPath: 'wiki/报销.md', text: '正文', warnings: [] })
  }

  override placeShortcut(): Promise<{ ok: boolean }> {
    return Promise.resolve({ ok: true })
  }

  override revealLibrary(): Promise<void> {
    return Promise.resolve()
  }
}

function stubAgent(session: Session): Agent {
  return {
    id: session.id,
    session,
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    followup: () => undefined,
    steer: () => undefined,
  } as unknown as Agent
}

async function harness(options: {
  askKnowledge?: boolean
  workspaces?: { get(id: string): unknown; list(): unknown[] }
} = {}) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-ask-knowledge-session-')))
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.sessionProjections.register(askKnowledgeBindingProjectionDefinition)
  await ctx.sessionProjections.register(askKnowledgeBindingsProjectionDefinition)
  await ctx.sessionProjections.register(askDataBindingProjectionDefinition)
  const presetProjection = await ctx.sessionProjections.register(agentPresetProjectionDefinition)
  const selects: string[] = []
  const hooks = new Set<(agent: Agent, next: string) => void | Promise<void>>()
  ctx.provide('agentPresets', {
    defaultId: 'standard',
    presetOf: (session: Session) => presetProjection.stateOf(session),
    resolve: (id?: string) => Promise.resolve({
      id: id ?? 'standard',
      trust: 'system',
      path: `/presets/${id ?? 'standard'}/agent.cordis.yml`,
    }),
    mount: async () => ({ id: 'standard' }),
    readOnlyHistoryPolicyFor: () => undefined,
    admitSelect(hook: (agent: Agent, next: string) => void | Promise<void>) {
      hooks.add(hook)
      return () => { hooks.delete(hook) }
    },
    async select(agent: Agent, next: string) {
      for (const hook of hooks) await hook(agent, next)
      selects.push(next)
      agent.session.append('agent-preset/selected', { agentPreset: next })
      return next
    },
  })
  const factory: AgentFactory = {
    async createAgent(_ownerCtx, options) {
      const session = ctx.sessions.prepare(
        options.sessionId,
        options.meta === undefined ? {} : { meta: options.meta },
      )
      const detach = ctx.sessions.enter(session)
      ctx.sessions.announce(session)
      const agent = stubAgent(session)
      const agentCtx = ctx.extend({ agent })
      ;(agent as { ctx?: Context }).ctx = agentCtx
      await options.setup?.(agentCtx, agent)
      const unregister = ctx.agents.register(agent)
      return {
        agent,
        dispose: async () => {
          await unregister()
          detach()
        },
      }
    },
    async resume() {
      throw new Error('test harness has no persisted sessions')
    },
  }
  ctx.agents.setFactory(factory)
  ctx.provide('workspaceRegistry', (options.workspaces ?? { get: () => undefined, list: () => [] }) as never)
  if (options.askKnowledge !== false) await ctx.plugin(StubAskKnowledge)
  const remote = createSessionTestRemote(ctx, {
    defaultModelSelection: () => ({ provider: 'test', model: 'test-model' }),
    cwd,
  })
  return { remote, ctx, selects }
}

describe('session ask-knowledge remotes', () => {
  it('fails listAskKnowledgeLibraries without the capability', async () => {
    const { remote } = await harness({ askKnowledge: false })
    await expect(remote.listAskKnowledgeLibraries()).resolves.toMatchObject({
      ok: false,
      error: { code: 'session/ask-knowledge-unavailable' },
    })
  })

  it('lists the documents of one library', async () => {
    const { remote } = await harness()
    await expect(remote.askKnowledgeListDocuments({ libraryId: 'lib-1' })).resolves.toMatchObject({
      ok: true,
      value: { documentPaths: ['raw/制度.md'] },
    })
  })

  it('fails askKnowledgeListDocuments without the capability', async () => {
    const { remote } = await harness({ askKnowledge: false })
    await expect(remote.askKnowledgeListDocuments({ libraryId: 'lib-1' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'session/ask-knowledge-unavailable' },
    })
  })

  it('creates a library and attaches without selecting a non-standard preset', async () => {
    const { remote, ctx, selects } = await harness()
    const created = await remote.createAskKnowledgeLibrary({ displayName: '制度' })
    expect(created).toMatchObject({ ok: true, value: { displayName: '制度' } })
    const session = await remote.create({ cwd: '/tmp/ak' })
    expect(session.ok).toBe(true)
    if (!session.ok) throw new Error('create failed')
    const attached = await remote.attachAskKnowledge({
      libraryId: 'lib-1',
      sessionId: session.value.sessionId,
    })
    expect(attached).toMatchObject({ ok: true, value: { sessionId: session.value.sessionId } })
    expect(selects).not.toContain('data-agent')
    const live = ctx.sessions.get(session.value.sessionId)
    expect(live).toBeDefined()
    await expect(remote.askKnowledgeBinding({ sessionId: session.value.sessionId })).resolves.toMatchObject({
      ok: true,
      value: null,
    })
  })

  it('opens a new standard session when attach names a bound data-agent session', async () => {
    const { remote, ctx, selects } = await harness()
    const created = await remote.create({
      sessionId: SessionId('s-data'),
      cwd: '/tmp/ak-data',
      agentPreset: 'data-agent',
    })
    expect(created.ok).toBe(true)
    if (!created.ok) throw new Error('create failed')
    const dataSession = ctx.sessions.get(created.value.sessionId)
    expect(dataSession).toBeDefined()
    dataSession?.append('ask-data/bound', {
      sourceId: 'src-sales',
      connectionRef: 'ask-data:src-sales',
      displayName: '销售明细',
      readonly: true,
    })
    const attached = await remote.attachAskKnowledge({
      libraryId: 'lib-1',
      sessionId: created.value.sessionId,
    })
    expect(attached.ok, attached.ok ? 'attached' : attached.error.message).toBe(true)
    if (!attached.ok) throw new Error('attach failed')
    expect(attached.value.sessionId).not.toBe(created.value.sessionId)
    const knowledge = ctx.sessions.get(attached.value.sessionId)
    expect(knowledge?.header.agentPreset).toBe('standard')
    expect(knowledge?.header.cwd).toBe('/tmp/ak-data')
    expect(selects).not.toContain('data-agent')
    const stub = ctx.get('askKnowledge') as StubAskKnowledge
    expect(stub.lastAttach).toEqual({
      libraryId: 'lib-1',
      sessionId: attached.value.sessionId,
    })
  })

  it('attaches the new standard session to the workspace that lists the data-agent session', async () => {
    const attachedIds: string[] = []
    const workspace = {
      id: 'ws-eval',
      path: '/tmp/ak-ws',
      sessionIds: [SessionId('s-data-ws')],
      attachSession: async (id: string) => {
        attachedIds.push(id)
      },
    }
    const { remote, ctx } = await harness({
      workspaces: {
        get: (id: string) => id === 'ws-eval' ? workspace : undefined,
        list: () => [workspace],
      },
    })
    const created = await remote.create({
      sessionId: SessionId('s-data-ws'),
      cwd: '/tmp/ak-ws',
      agentPreset: 'data-agent',
    })
    expect(created.ok).toBe(true)
    if (!created.ok) throw new Error('create failed')
    ctx.sessions.get(created.value.sessionId)?.append('ask-data/bound', {
      sourceId: 'src-sales',
      connectionRef: 'ask-data:src-sales',
      displayName: '销售明细',
      readonly: true,
    })
    const attached = await remote.attachAskKnowledge({
      libraryId: 'lib-1',
      sessionId: created.value.sessionId,
    })
    expect(attached.ok, attached.ok ? 'attached' : attached.error.message).toBe(true)
    if (!attached.ok) throw new Error('attach failed')
    expect(attached.value.sessionId).not.toBe(created.value.sessionId)
    expect(attachedIds).toEqual([attached.value.sessionId])
  })

  it('returns an unbound data-agent session to standard before hanging the library', async () => {
    const { remote, ctx, selects } = await harness()
    const created = await remote.create({
      sessionId: SessionId('s-blank-data'),
      cwd: '/tmp/ak-blank',
      agentPreset: 'data-agent',
    })
    expect(created.ok).toBe(true)
    if (!created.ok) throw new Error('create failed')
    const attached = await remote.attachAskKnowledge({
      libraryId: 'lib-1',
      sessionId: created.value.sessionId,
    })
    expect(attached).toMatchObject({ ok: true, value: { sessionId: created.value.sessionId } })
    expect(selects).toEqual(['standard'])
    const stub = ctx.get('askKnowledge') as StubAskKnowledge
    expect(stub.lastAttach).toEqual({
      libraryId: 'lib-1',
      sessionId: created.value.sessionId,
    })
  })

  it('creates a standard session when attach omits sessionId', async () => {
    const { remote, ctx, selects } = await harness()
    const attached = await remote.attachAskKnowledge({ libraryId: 'lib-1' })
    expect(attached.ok, attached.ok ? 'attached' : attached.error.message).toBe(true)
    if (!attached.ok) throw new Error('attach failed')
    const live = ctx.sessions.get(attached.value.sessionId)
    expect(live?.header.agentPreset).toBe('standard')
    expect(selects).toEqual([])
  })

  it('rejects a chunk larger than 160KiB', async () => {
    const { remote } = await harness()
    const huge = Buffer.alloc(ASK_KNOWLEDGE_MAX_CHUNK_BYTES + 1).toString('base64')
    await expect(remote.appendAskKnowledgeIngestChunk({
      handle: 'h',
      bytes: huge,
    })).resolves.toMatchObject({
      ok: false,
      error: { code: 'session/ask-knowledge-failed' },
    })
  })

  it('extracts a session document and rejects an oversized extract chunk', async () => {
    const { remote } = await harness()
    const begun = await remote.beginAskKnowledgeExtract({ filename: 'note.md' })
    expect(begun).toMatchObject({ ok: true, value: 'handle-extract' })
    await expect(remote.appendAskKnowledgeExtractChunk({
      handle: 'handle-extract',
      bytes: Buffer.from('hi').toString('base64'),
    })).resolves.toMatchObject({ ok: true })
    await expect(remote.finishAskKnowledgeExtract({ handle: 'handle-extract' }))
      .resolves.toMatchObject({
        ok: true,
        value: { filename: 'note.md', text: '正文', truncated: false },
      })
    const huge = Buffer.alloc(ASK_KNOWLEDGE_MAX_CHUNK_BYTES + 1).toString('base64')
    await expect(remote.appendAskKnowledgeExtractChunk({
      handle: 'h',
      bytes: huge,
    })).resolves.toMatchObject({
      ok: false,
      error: { code: 'session/ask-knowledge-failed' },
    })
  })

  it('lets an unbound standard session prompt', async () => {
    const { remote } = await harness()
    const session = await remote.create({ cwd: '/tmp/ak-prompt' })
    expect(session.ok).toBe(true)
    if (!session.ok) throw new Error('create failed')
    const prompted = await remote.prompt({
      requestId: 'r1' as SessionRequestId,
      sessionId: session.value.sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: 'hello' }],
    })
    expect(!prompted.ok && prompted.error.code === 'session/ask-knowledge-unbound').toBe(false)
    expect(prompted.ok).toBe(true)
  })

  it('refuses retrieve on an unbound session', async () => {
    const { remote } = await harness()
    const session = await remote.create({ cwd: '/tmp/ak-unbound' })
    expect(session.ok).toBe(true)
    if (!session.ok) throw new Error('create failed')
    await expect(remote.askKnowledgeRetrieve({
      sessionId: session.value.sessionId,
      terms: ['报销'],
    })).resolves.toMatchObject({
      ok: false,
      error: { code: 'session/ask-knowledge-unbound' },
    })
  })

  it('appends, reorders, queries, and single-detaches ordered multi-library bindings through remotes', async () => {
    const { remote } = await harness()
    const libA = await remote.createAskKnowledgeLibrary({ displayName: '制度A' })
    const libB = await remote.createAskKnowledgeLibrary({ displayName: '制度B' })
    expect(libA.ok && libB.ok).toBe(true)
    if (!libA.ok || !libB.ok) throw new Error('library create failed')
    const session = await remote.create({ cwd: '/tmp/ak-multi' })
    expect(session.ok).toBe(true)
    if (!session.ok) throw new Error('create failed')

    await expect(remote.attachAskKnowledge({
      sessionId: session.value.sessionId,
      libraryId: libA.value.id,
      mode: 'append',
    })).resolves.toMatchObject({ ok: true })
    await expect(remote.attachAskKnowledge({
      sessionId: session.value.sessionId,
      libraryId: libB.value.id,
      mode: 'append',
    })).resolves.toMatchObject({ ok: true })

    await expect(remote.askKnowledgeBindings({ sessionId: session.value.sessionId })).resolves.toMatchObject({
      ok: true,
      value: [
        { libraryId: libA.value.id, displayName: '制度A' },
        { libraryId: libB.value.id, displayName: '制度B' },
      ],
    })

    await expect(remote.reorderAskKnowledgeBindings({
      sessionId: session.value.sessionId,
      libraryIds: [libB.value.id, libA.value.id],
    })).resolves.toMatchObject({
      ok: true,
      value: [
        { libraryId: libB.value.id, displayName: '制度B' },
        { libraryId: libA.value.id, displayName: '制度A' },
      ],
    })

    await expect(remote.detachAskKnowledge({
      sessionId: session.value.sessionId,
      libraryId: libB.value.id,
    })).resolves.toMatchObject({ ok: true })

    await expect(remote.askKnowledgeBindings({ sessionId: session.value.sessionId })).resolves.toMatchObject({
      ok: true,
      value: [{ libraryId: libA.value.id, displayName: '制度A' }],
    })
  })

  it('exercises multi-library retrieve and lookup remotes across ordering, explicit selection, misses, error mapping, legacy fallbacks, and createOwnedSession', async () => {
    const { ctx, remote } = await harness()
    const ak = ctx.askKnowledge as StubAskKnowledge
    const libA = await remote.createAskKnowledgeLibrary({ displayName: '制度A' })
    const libB = await remote.createAskKnowledgeLibrary({ displayName: '制度B' })
    expect(libA.ok && libB.ok).toBe(true)
    if (!libA.ok || !libB.ok) throw new Error('library create failed')

    // 1. attachCreate with mode: 'append' + createOwnedSession direct Host API.
    const createdViaAttach = await remote.attachAskKnowledge({
      libraryId: libA.value.id,
      mode: 'append',
    })
    expect(createdViaAttach.ok).toBe(true)
    const owned = await ctx.sessionController.createOwnedSession(SessionId('owned-direct-1'), '/tmp/ak-owned')
    expect(owned.agent.session.id).toBe(SessionId('owned-direct-1'))
    await owned.handle.dispose()

    // 2. Bind [libA, libB] on one session for ordered retrieve/lookup tests.
    const created = await remote.create({ cwd: '/tmp/ak-multi-retrieve' })
    expect(created.ok).toBe(true)
    if (!created.ok) throw new Error('create failed')
    const sid = created.value.sessionId
    await remote.attachAskKnowledge({ sessionId: sid, libraryId: libA.value.id, mode: 'append' })
    await remote.attachAskKnowledge({ sessionId: sid, libraryId: libB.value.id, mode: 'append' })

    // Multi-library retrieve merges items in binding order, tagging missing item.libraryId and summing tokenEstimate/warnings.
    const retrieveOrder: string[] = []
    ak.retrieveBundleImpl = async ({ libraryId }) => {
      retrieveOrder.push(libraryId)
      return {
        items: [{
          path: `wiki/${libraryId}.md`,
          title: `Title ${libraryId}`,
          reason: 'match',
          text: `Body ${libraryId}`,
          kind: 'concept',
          ...libraryId === libB.value.id ? { libraryId } : {},
        }],
        warnings: [{ ruleId: `warn-${libraryId}`, message: 'note' }],
        tokenEstimate: 12,
      }
    }
    const merged = await remote.askKnowledgeRetrieve({ sessionId: sid, terms: ['policy'] })
    expect(merged.ok).toBe(true)
    if (!merged.ok) throw new Error('expected ok')
    expect(retrieveOrder).toEqual([libA.value.id, libB.value.id])
    expect(merged.value.items.map(i => i.libraryId)).toEqual([libA.value.id, libB.value.id])
    expect(merged.value.tokenEstimate).toBe(24)
    expect(merged.value.warnings).toHaveLength(2)

    // Reorder to [libB, libA] -> search order flips!
    await remote.reorderAskKnowledgeBindings({ sessionId: sid, libraryIds: [libB.value.id, libA.value.id] })
    retrieveOrder.length = 0
    const mergedReordered = await remote.askKnowledgeRetrieve({ sessionId: sid, terms: ['policy'] })
    expect(mergedReordered.ok).toBe(true)
    expect(retrieveOrder).toEqual([libB.value.id, libA.value.id])

    // Explicit libraryId targets ONLY that bound library (single-target path) and maps errors cleanly.
    retrieveOrder.length = 0
    const explicitHit = await remote.askKnowledgeRetrieve({ sessionId: sid, libraryId: libA.value.id, terms: ['policy'] })
    expect(explicitHit.ok).toBe(true)
    expect(retrieveOrder).toEqual([libA.value.id])
    if (explicitHit.ok) expect(explicitHit.value.items[0]?.libraryId).toBe(libA.value.id)

    ak.retrieveBundleImpl = async () => { throw new AskKnowledgeError('no-hit', 'no hit single') }
    await expect(remote.askKnowledgeRetrieve({
      sessionId: sid,
      libraryId: libA.value.id,
      terms: ['miss'],
    })).resolves.toMatchObject({ ok: false, error: { code: 'session/ask-knowledge-failed', details: { code: 'no-hit' } } })

    // Multi-library partial no-hit continues to next library; all no-hit returns no-hit; non-no-hit maps immediately.
    ak.retrieveBundleImpl = async ({ libraryId }) => {
      if (libraryId === libB.value.id) throw new AskKnowledgeError('no-hit', 'miss B')
      return {
        items: [{ path: 'wiki/a.md', title: 'A', reason: 'match', text: 'Only A', kind: 'concept' }],
        warnings: [],
        tokenEstimate: 5,
      }
    }
    const partialHit = await remote.askKnowledgeRetrieve({ sessionId: sid, terms: ['only-a'] })
    expect(partialHit.ok).toBe(true)
    if (partialHit.ok) expect(partialHit.value.items.map(i => i.libraryId)).toEqual([libA.value.id])

    ak.retrieveBundleImpl = async () => { throw new AskKnowledgeError('no-hit', 'all miss') }
    await expect(remote.askKnowledgeRetrieve({ sessionId: sid, terms: ['none'] })).resolves.toMatchObject({
      ok: false,
      error: { code: 'session/ask-knowledge-failed', details: { code: 'no-hit' } },
    })

    ak.retrieveBundleImpl = async () => { throw new AskKnowledgeError('library-missing', 'removed') }
    await expect(remote.askKnowledgeRetrieve({ sessionId: sid, terms: ['err'] })).resolves.toMatchObject({
      ok: false,
      error: { code: 'session/ask-knowledge-failed', details: { code: 'library-missing' } },
    })

    // Unbound explicit libraryId rejects with session/ask-knowledge-unbound on retrieve and lookup.
    await expect(remote.askKnowledgeRetrieve({
      sessionId: sid,
      libraryId: 'lib-unknown',
      terms: ['policy'],
    })).resolves.toMatchObject({ ok: false, error: { code: 'session/ask-knowledge-unbound' } })
    await expect(remote.askKnowledgeLookup({
      sessionId: sid,
      libraryId: 'lib-unknown',
      term: 'Policy',
    })).resolves.toMatchObject({ ok: false, error: { code: 'session/ask-knowledge-unbound' } })

    // 3. Multi-library & explicit lookup: fallthrough on empty result, all-empty
    // returns lastLookup, no-hit fallthrough, all no-hit, fatal error, single-target miss & error.
    ak.lookupImpl = async ({ libraryId, term }) => {
      if (libraryId === libB.value.id) return { term, warnings: [] }
      return { term, canonicalPath: 'wiki/a.md', text: 'Found in A', warnings: [] }
    }
    const lookupFallthrough = await remote.askKnowledgeLookup({ sessionId: sid, term: 'Alpha' })
    expect(lookupFallthrough.ok).toBe(true)
    if (lookupFallthrough.ok) {
      expect(lookupFallthrough.value.libraryId).toBe(libA.value.id)
      expect(lookupFallthrough.value.text).toBe('Found in A')
    }

    ak.lookupImpl = async ({ term }) => ({ term, warnings: [] })
    const lookupAllEmpty = await remote.askKnowledgeLookup({ sessionId: sid, term: 'Empty' })
    expect(lookupAllEmpty.ok).toBe(true)
    if (lookupAllEmpty.ok) expect(lookupAllEmpty.value.libraryId).toBe(libA.value.id)

    ak.lookupImpl = async ({ libraryId, term }) => {
      if (libraryId === libB.value.id) throw new AskKnowledgeError('no-hit', 'miss B')
      return { term, canonicalPath: 'wiki/a.md', text: 'After no-hit', warnings: [] }
    }
    const lookupAfterNoHit = await remote.askKnowledgeLookup({ sessionId: sid, term: 'Beta' })
    expect(lookupAfterNoHit.ok).toBe(true)
    if (lookupAfterNoHit.ok) expect(lookupAfterNoHit.value.text).toBe('After no-hit')

    ak.lookupImpl = async () => { throw new AskKnowledgeError('no-hit', 'all no-hit') }
    await expect(remote.askKnowledgeLookup({ sessionId: sid, term: 'None' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'session/ask-knowledge-failed', details: { code: 'no-hit' } },
    })

    ak.lookupImpl = async () => { throw new AskKnowledgeError('library-missing', 'removed lookup') }
    await expect(remote.askKnowledgeLookup({ sessionId: sid, term: 'Boom' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'session/ask-knowledge-failed', details: { code: 'library-missing' } },
    })

    // Explicit single-target lookup miss returns empty lookup directly without failing.
    ak.lookupImpl = async ({ term }) => ({ term, warnings: [] })
    const explicitMiss = await remote.askKnowledgeLookup({ sessionId: sid, libraryId: libB.value.id, term: 'Missing' })
    expect(explicitMiss.ok).toBe(true)
    if (explicitMiss.ok) expect(explicitMiss.value.libraryId).toBe(libB.value.id)

    // 4. reorderBindings & detach (single-library + error mapping + clear-all),
    // askKnowledgeBindings not-found, unbound, and legacy projection fallback!
    ak.reorderImpl = async () => { throw new AskKnowledgeError('library-missing', 'bad order') }
    await expect(remote.reorderAskKnowledgeBindings({
      sessionId: sid,
      libraryIds: [libA.value.id],
    })).resolves.toMatchObject({
      ok: false,
      error: { code: 'session/ask-knowledge-failed', details: { code: 'library-missing' } },
    })
    ak.reorderImpl = undefined

    // Single-library detach leaves the remaining library bound; missing-library error propagates.
    const detachSingle = await remote.detachAskKnowledge({ sessionId: sid, libraryId: libB.value.id })
    expect(detachSingle.ok).toBe(true)
    const afterSingleDetach = await remote.askKnowledgeBindings({ sessionId: sid })
    expect(afterSingleDetach.ok).toBe(true)
    if (afterSingleDetach.ok) expect(afterSingleDetach.value.map(b => b.libraryId)).toEqual([libA.value.id])
    const origDetach = ak.detach.bind(ak)
    ak.detach = async () => { throw new AskKnowledgeError('library-missing', 'detach failed') }
    await expect(remote.detachAskKnowledge({ sessionId: sid })).resolves.toMatchObject({
      ok: false,
      error: { code: 'session/ask-knowledge-failed', details: { code: 'library-missing' } },
    })
    ak.detach = origDetach
    expect((await remote.detachAskKnowledge({ sessionId: sid })).ok).toBe(true)

    await expect(remote.askKnowledgeBindings({ sessionId: SessionId('missing-sess') })).resolves.toMatchObject({
      ok: false,
      error: { code: 'session/not-found' },
    })
    const unboundSess = await remote.create({ cwd: '/tmp/ak-unbound-list' })
    expect(unboundSess.ok).toBe(true)
    if (unboundSess.ok) {
      await expect(remote.askKnowledgeBindings({ sessionId: unboundSess.value.sessionId })).resolves.toMatchObject({
        ok: true,
        value: [],
      })
      // Simulate a legacy-only projection snapshot (askKnowledgeBindings absent or invalid, askKnowledgeBinding valid).
      const liveUnbound = ctx.sessions.get(unboundSess.value.sessionId)!
      const origSnap = ctx.sessionProjections.snapshot.bind(ctx.sessionProjections)
      let mode: 'invalid-ordered' | 'no-ordered' = 'invalid-ordered'
      ctx.sessionProjections.snapshot = ((session: Session, keys: readonly string[]) => {
        if (session.id === liveUnbound.id && keys.includes('askKnowledgeBindings')) {
          return {
            values: mode === 'invalid-ordered'
              ? { askKnowledgeBindings: [{ bad: true }], askKnowledgeBinding: { libraryId: libA.value.id, displayName: '制度A' } }
              : { askKnowledgeBinding: null },
          }
        }
        return origSnap(session, keys as never)
      }) as typeof ctx.sessionProjections.snapshot
      await expect(remote.askKnowledgeBindings({ sessionId: liveUnbound.id })).resolves.toMatchObject({
        ok: true,
        value: [{ libraryId: libA.value.id, displayName: '制度A' }],
      })
      mode = 'no-ordered'
      await expect(remote.askKnowledgeBindings({ sessionId: liveUnbound.id })).resolves.toMatchObject({
        ok: true,
        value: [],
      })
      ctx.sessionProjections.snapshot = origSnap
    }
  })
})

/**
 * Supplemental read-only history, cold-open, listing, search, and mutation-refusal coverage
 * for `packages/api/session-controller/src/{agent,commands,history,list}.ts`:
 * - `ApiSessionAgentController`: refuses promoting cold `desktop-assist` / custom read-only sessions
 *   (`ApiSessionReadOnly` -> `session/agent-busy`) and refuses live reserved-preset agents without side effects
 * - `SessionCommandController`: refuses `fork` (`session/fork-unavailable`) and `cancel` (`session/agent-busy`)
 *   on `desktop-assist` and policy-registered read-only sessions before any state change
 * - `SessionHistoryController`: `follow` yields frozen snapshot with `header.readOnly: true` and closes
 *   immediately without promoting or tailing; `page` paginates read-only history; `sourceFor` enforces
 *   `prepareOperation`, sync fallback, hidden rejection, and fail-closed `desktop-assist` refusal even with `cwd`
 * - `ApiSessionList`: `list` and `search` batch `prepareOperation` once per preset per operation, cache
 *   missing policies (`null`), apply sync fallback, expose `readOnly` and `displayTitle`, and hide
 *   unconfirmed or unpolicied `desktop-assist` sessions even when `cwd` is present
 */
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SESSION_FORMAT_VERSION, SessionSeq, type SessionEvent, type SessionHeader, type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import {
  SessionQueryEngine,
  type SessionSearchHit,
  type SessionSearchPage,
  type SessionSearchRequest,
} from '@deepseek-ai/dsh-session-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTestAgent } from '../../../tui/tui/tests/fixtures.ts'
import { ApiSessionList } from '../src/list.ts'
import type { SessionPromptRequest, SessionRequestId } from '../src/types.ts'
import { createSessionTestRemote, testSessionPersistence } from './test-remote.ts'

const cleanups: Array<() => Promise<unknown>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

const sid = (id: string): SessionId => id as SessionId

function makeHeader(id: string, createdAt: number, extra: Partial<SessionHeader> = {}): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: sid(id),
    createdAt,
    isSeeded: false,
    ...extra,
  }
}

function sampleEvents(): SessionEvent[] {
  return [
    { type: 'turn/start', seq: SessionSeq(0), time: 1000, data: { turn: 1 } },
    {
      type: 'user/message',
      seq: SessionSeq(1),
      time: 1100,
      data: createUserMessage({ content: [{ type: 'text', text: 'assist guidance' }], source: { kind: 'user' } }),
      surfaceOp: 'append',
    },
    { type: 'turn/end', seq: SessionSeq(2), time: 1200, data: { turn: 1, reason: 'complete' } },
  ] as SessionEvent[]
}

interface MockReadOnlyPolicy {
  evaluateHeader: (header: SessionHeader) => {
    readonly visible: boolean
    readonly readOnly: true
    readonly displayTitle?: string
  }
  prepareOperation?: (signal?: AbortSignal) => Promise<{
    evaluateHeader: (header: SessionHeader) => {
      readonly visible: boolean
      readonly readOnly: true
      readonly displayTitle?: string
    }
  }>
}

function providePolicies(ctx: Context, map: Readonly<Record<string, MockReadOnlyPolicy>>): void {
  ctx.provide('agentPresets', {
    readOnlyHistoryPolicyFor: (preset: string | undefined) => (preset === undefined ? undefined : map[preset]),
  } as never)
}

class ProgrammableSearchQuery extends SessionQueryEngine {
  constructor(
    ctx: Context,
    private readonly hits: readonly SessionSearchHit[],
  ) {
    super(ctx)
  }

  override searchSessions(
    _request: SessionSearchRequest,
  ): Promise<SessionSearchPage<SessionSearchHit>> {
    return Promise.resolve({ items: this.hits, hasMore: false })
  }

  override searchEvents(): Promise<never> {
    return Promise.reject(new Error('unused'))
  }
}

describe('session-controller read-only desktop-assist history admission and mutation refusal', () => {
  it('refuses promoting cold read-only sessions on prompt, rejects fork, and refuses cancel/prompt on live reserved-preset agents', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SessionProjectionRegistry)

    const coldAssist = makeHeader('cold-assist-1', 1000, { agentPreset: 'desktop-assist' })
    const coldCustom = makeHeader('cold-custom-ro', 1100, { agentPreset: 'custom-ro', cwd: '/proj' })
    const eventsById: Record<string, SessionEvent[]> = {
      'cold-assist-1': sampleEvents(),
      'cold-custom-ro': sampleEvents(),
    }

    providePolicies(ctx, {
      'desktop-assist': {
        evaluateHeader: () => ({ visible: true, readOnly: true, displayTitle: 'Assist Notes' }),
      },
      'custom-ro': {
        evaluateHeader: () => ({ visible: true, readOnly: true, displayTitle: 'Custom RO' }),
      },
    })

    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve([coldAssist, coldCustom]),
      inspect: async (id: SessionId) => {
        const meta = id === sid('cold-assist-1') ? coldAssist : coldCustom
        return { meta, events: eventsById[id] ?? [] }
      },
    }) as never)

    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'p', model: 'm' }),
      cwd: '/tmp',
    })

    // 1. Prompting a cold desktop-assist session refuses promotion with session/agent-busy (read-only) and never opens a live session.
    const promptReq: SessionPromptRequest = {
      sessionId: sid('cold-assist-1'),
      requestId: 'ro-prompt-1' as SessionRequestId,
      mode: 'queue',
      content: [{ type: 'text', text: 'mutate me' }],
    }
    const promptRes = await remote.prompt(promptReq)
    expect(promptRes.ok).toBe(false)
    if (!promptRes.ok) {
      expect(promptRes.error.code).toBe('session/agent-busy')
      expect(promptRes.error.message).toContain('read-only')
    }
    expect(ctx.sessions.get(sid('cold-assist-1'))).toBeUndefined()

    // 2. Forking a desktop-assist or custom read-only session refuses with session/fork-unavailable.
    const forkAssist = await remote.fork({ sessionId: sid('cold-assist-1') })
    expect(forkAssist.ok).toBe(false)
    if (!forkAssist.ok) {
      expect(forkAssist.error.code).toBe('session/fork-unavailable')
    }
    const forkCustom = await remote.fork({ sessionId: sid('cold-custom-ro') })
    expect(forkCustom.ok).toBe(false)
    if (!forkCustom.ok) {
      expect(forkCustom.error.code).toBe('session/fork-unavailable')
    }

    // 3. Even if a live Agent exists with reserved preset (desktop-assist or custom-ro), liveAgent and cancel both refuse!
    const liveAssistSession = ctx.sessions.create(sid('live-assist-1'), {
      meta: makeHeader('live-assist-1', 2000, { agentPreset: 'desktop-assist' }),
    })
    const liveAssistAgent = createTestAgent({ id: liveAssistSession.id, session: liveAssistSession, ctx })
    const cancelSpy = vi.spyOn(liveAssistAgent, 'cancel')
    ctx.agents.register(liveAssistAgent)

    const livePrompt = await remote.prompt({
      sessionId: sid('live-assist-1'),
      requestId: 'ro-prompt-live' as SessionRequestId,
      mode: 'queue',
      content: [{ type: 'text', text: 'mutate live' }],
    })
    expect(livePrompt.ok).toBe(false)
    if (!livePrompt.ok) {
      expect(livePrompt.error.code).toBe('session/agent-busy')
    }

    const cancelRes = await remote.cancel({ sessionId: sid('live-assist-1') })
    expect(cancelRes.ok).toBe(false)
    if (!cancelRes.ok) {
      expect(cancelRes.error.code).toBe('session/agent-busy')
    }
    expect(cancelSpy).not.toHaveBeenCalled()

    // Also test cancel on a non-assist custom read-only policy live agent.
    const liveCustomSession = ctx.sessions.create(sid('live-custom-ro'), {
      meta: makeHeader('live-custom-ro', 2100, { agentPreset: 'custom-ro', cwd: '/proj' }),
    })
    const liveCustomAgent = createTestAgent({ id: liveCustomSession.id, session: liveCustomSession, ctx })
    ctx.agents.register(liveCustomAgent)
    const cancelCustom = await remote.cancel({ sessionId: sid('live-custom-ro') })
    expect(cancelCustom.ok).toBe(false)
    if (!cancelCustom.ok) {
      expect(cancelCustom.error.code).toBe('session/agent-busy')
    }
  })

  it('closes follow immediately after yielding a read-only snapshot without promotion, supports page, and fails closed when hidden or unpolicied', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SessionProjectionRegistry)

    const visibleAssist = makeHeader('assist-vis', 1000, { agentPreset: 'desktop-assist' })
    const hiddenAssist = makeHeader('assist-hid', 1100, { agentPreset: 'desktop-assist', cwd: '/fake-cwd' })
    const syncCustom = makeHeader('custom-sync', 1200, { agentPreset: 'custom-sync' })
    const allMetas = [visibleAssist, hiddenAssist, syncCustom]

    const prepareSpy = vi.fn(async () => ({
      evaluateHeader: (h: SessionHeader) => ({
        visible: h.id === sid('assist-vis'),
        readOnly: true as const,
        displayTitle: 'Visible Assist',
      }),
    }))
    providePolicies(ctx, {
      'desktop-assist': {
        evaluateHeader: () => ({ visible: false, readOnly: true }),
        prepareOperation: prepareSpy,
      },
      'custom-sync': {
        evaluateHeader: () => ({ visible: true, readOnly: true, displayTitle: 'Sync Policy' }),
      },
    })

    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve(allMetas),
      inspect: async (id: SessionId) => {
        const meta = allMetas.find(m => m.id === id)
        if (meta === undefined) return undefined
        return { meta, events: sampleEvents() }
      },
    }) as never)

    const remote = createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'p', model: 'm' }),
      cwd: '/tmp',
    })

    // 1. follow on visible desktop-assist yields exactly one snapshot with readOnly: true and ends stream immediately (no promotion!).
    const frames: unknown[] = []
    for await (const frame of remote.follow({ address: { kind: 'session', sessionId: sid('assist-vis') } })) {
      frames.push(frame)
    }
    expect(frames).toHaveLength(1)
    expect(frames[0]).toMatchObject({
      type: 'snapshot',
      header: { id: sid('assist-vis'), readOnly: true },
    })
    expect(ctx.sessions.get(sid('assist-vis'))).toBeUndefined()
    expect(prepareSpy).toHaveBeenCalledTimes(1)

    // 2. page on sync read-only policy succeeds without prepareOperation.
    const pageRes = await remote.page({
      address: { kind: 'session', sessionId: sid('custom-sync') },
      throughSeq: 2,
      beforeSeq: 3,
      maxMessages: 10,
    })
    expect(pageRes.ok).toBe(true)

    // 3. follow on hidden desktop-assist (even with cwd present!) fails with not-found and disposes observation.
    await expect(async () => {
      for await (const _frame of remote.follow({ address: { kind: 'session', sessionId: sid('assist-hid') } })) {
        // never yields
      }
    }).rejects.toMatchObject({ code: 'session/not-found' })

    // 4. Without any agentPresets policy mounted, desktop-assist with cwd STILL fails closed with not-found.
    const ctxNoPolicy = new Context()
    cleanups.push(() => ctxNoPolicy.fiber.dispose())
    await ctxNoPolicy.plugin(SessionStore)
    await ctxNoPolicy.plugin(AgentRegistry)
    await ctxNoPolicy.plugin(SessionProjectionRegistry)
    ctxNoPolicy.provide('sessionPersistence', testSessionPersistence(ctxNoPolicy, {
      list: () => Promise.resolve([hiddenAssist]),
      inspect: async () => ({ meta: hiddenAssist, events: sampleEvents() }),
    }) as never)
    const remoteNoPolicy = createSessionTestRemote(ctxNoPolicy, {
      defaultModelSelection: () => ({ provider: 'p', model: 'm' }),
      cwd: '/tmp',
    })
    await expect(async () => {
      for await (const _frame of remoteNoPolicy.follow({ address: { kind: 'session', sessionId: sid('assist-hid') } })) {
        // never yields
      }
    }).rejects.toMatchObject({ code: 'session/not-found' })
  })

  it('batches prepareOperation per preset in list and search, caches null policies, applies sync policies, and hides unpolicied desktop-assist', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SessionProjectionRegistry)

    const assistVisible = makeHeader('s-assist-ok', 500, { agentPreset: 'desktop-assist' })
    const assistHidden = makeHeader('s-assist-hide', 450, { agentPreset: 'desktop-assist', cwd: '/ignored' })
    const syncPolicyRow = makeHeader('s-sync-ro', 400, { agentPreset: 'sync-ro' })
    const ordinaryOne = makeHeader('s-ord-1', 300, { agentPreset: 'standard', cwd: '/proj' })
    const ordinaryTwo = makeHeader('s-ord-2', 200, { agentPreset: 'standard', cwd: '/proj' })
    const plainNoPreset = makeHeader('s-plain', 100, { cwd: '/proj' })
    const hiddenMedia = makeHeader('s-hidden-media', 50, { cwd: '/proj' })
    const metas = [assistVisible, assistHidden, syncPolicyRow, ordinaryOne, ordinaryTwo, plainNoPreset, hiddenMedia]

    ctx.provide('desktopMedia', {
      isDedicatedProjectSession: (id: SessionId) => id === sid('s-hidden-media'),
    } as never)

    const prepareSpy = vi.fn(async () => ({
      evaluateHeader: (h: SessionHeader) => ({
        visible: h.id === sid('s-assist-ok'),
        readOnly: true as const,
        displayTitle: 'Notes Assist',
      }),
    }))
    providePolicies(ctx, {
      'desktop-assist': {
        evaluateHeader: () => ({ visible: false, readOnly: true }),
        prepareOperation: prepareSpy,
      },
      'sync-ro': {
        evaluateHeader: () => ({ visible: true, readOnly: true }),
      },
    })

    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve(metas),
    }) as never)

    const hits: SessionSearchHit[] = metas.map((meta, idx) => ({
      header: meta,
      live: false,
      persisted: true,
      bestMatch: {
        sessionId: meta.id,
        seq: SessionSeq(0),
        type: 'user/message',
        time: 1000 + idx,
        surface: 'current',
        snippet: `hit ${meta.id}`,
      },
    }))
    new ProgrammableSearchQuery(ctx, hits)

    const list = new ApiSessionList(ctx, 8)
    await list.ready

    // 1. list() calls prepareOperation ONCE for desktop-assist across two rows, caches null for 'standard' across two rows.
    const listed = await list.list(new AbortController().signal)
    expect(prepareSpy).toHaveBeenCalledTimes(1)
    expect(listed.map(item => item.sessionId)).toEqual([
      sid('s-assist-ok'),
      sid('s-sync-ro'),
      sid('s-ord-1'),
      sid('s-ord-2'),
      sid('s-plain'),
      sid('s-hidden-media'),
    ])
    const hiddenItem = listed.find(item => item.sessionId === sid('s-hidden-media'))
    expect(hiddenItem?.hidden).toBe(true)
    const assistItem = listed.find(item => item.sessionId === sid('s-assist-ok'))
    expect(assistItem).toMatchObject({ readOnly: true, displayTitle: 'Notes Assist' })
    const syncItem = listed.find(item => item.sessionId === sid('s-sync-ro'))
    expect(syncItem).toMatchObject({ readOnly: true })
    expect(syncItem?.displayTitle).toBeUndefined()

    // 2. search() applies the exact same prepared visibility rules (includes visible desktop-assist without cwd, excludes hidden).
    const searched = await list.search('hit', new AbortController().signal)
    expect(prepareSpy).toHaveBeenCalledTimes(2)
    expect(searched.items.map(item => item.sessionId)).toEqual([
      sid('s-assist-ok'),
      sid('s-sync-ro'),
      sid('s-ord-1'),
      sid('s-ord-2'),
      sid('s-plain'),
    ])

    // 3. Without agentPresets policy mounted, desktop-assist with cwd is excluded from BOTH list() and search()!
    const ctxNoPolicy = new Context()
    cleanups.push(() => ctxNoPolicy.fiber.dispose())
    await ctxNoPolicy.plugin(SessionStore)
    await ctxNoPolicy.plugin(AgentRegistry)
    await ctxNoPolicy.plugin(SessionProjectionRegistry)
    ctxNoPolicy.provide('sessionPersistence', testSessionPersistence(ctxNoPolicy, {
      list: () => Promise.resolve([assistHidden, plainNoPreset]),
    }) as never)
    new ProgrammableSearchQuery(ctxNoPolicy, [hits[1]!, hits[5]!])

    const listNoPolicy = new ApiSessionList(ctxNoPolicy, 8)
    await listNoPolicy.ready
    expect((await listNoPolicy.list(new AbortController().signal)).map(i => i.sessionId)).toEqual([sid('s-plain')])
    expect((await listNoPolicy.search('hit', new AbortController().signal)).items.map(i => i.sessionId)).toEqual([sid('s-plain')])
  })
})

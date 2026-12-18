/**
 * Ordered multi-library Ask Knowledge binding: legacy replace/clear replay,
 * distinct ordered events, duplicate-free append, reorder, single-library
 * detach/remove (live and cold), rollback, restart replay, search order with
 * library-tagged hits, (libraryId, sessionId, turn) receipt isolation on read
 * and lookup, cross-library/unbound rejection, and deterministic replay after
 * source modification or deletion.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createToolResultMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, SessionSeq, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import {
  AskKnowledgeLibraryId,
  askKnowledgeBindingProjectionDefinition,
  askKnowledgeBindingsProjectionDefinition,
} from '@deepseek-ai/dsh-host-ask-knowledge'
import { registerAskKnowledgeTools, WikiAttemptStore, type AskKnowledgeToolPassages } from '../src/tools.ts'
import { bootOverlay } from './helpers/boot.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

function liveSession(ctx: Context, id: string, seed?: readonly SessionEvent[]): Session {
  const session = ctx.sessions.prepare(SessionId(id), { ...seed === undefined ? {} : { seed } })
  const detach = ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  cleanups.push(detach)
  return session
}

function logToolAttempt(
  session: Session,
  turn: number,
  callId: string,
  args: Record<string, unknown>,
  resultPayload: Record<string, unknown>,
): void {
  const callEvent = session.append('tool/call', {
    turn,
    step: 0,
    callId: ToolCallId(callId),
    name: 'ask_knowledge_retrieve',
    arguments: JSON.stringify(args),
  })
  session.append(
    'tool/result',
    {
      turn,
      step: 0,
      message: createToolResultMessage({
        callId: ToolCallId(callId),
        content: [{ type: 'text', text: JSON.stringify(resultPayload) }],
        isError: false,
      }),
    },
    { surfaceOp: 'append', sourceEventSeqs: [callEvent.seq] },
  )
}

describe('ask-knowledge multi-library binding and isolation', () => {
  it('supports duplicate-free append, reorder, single-library detach, rollback, and legacy primary projection', async () => {
    const started = await bootOverlay({ sessions: true })
    cleanups.push(() => started.fiber.dispose())
    const { ctx } = started

    const libA = await ctx.askKnowledge.createLibrary({ displayName: 'Alpha' })
    const libB = await ctx.askKnowledge.createLibrary({ displayName: 'Beta' })
    const libC = await ctx.askKnowledge.createLibrary({ displayName: 'Gamma' })
    const session = liveSession(ctx, 'multi-1')

    const leaseA = await ctx.askKnowledge.attach({ libraryId: libA.id, sessionId: session.id, mode: 'append' })
    const leaseB = await ctx.askKnowledge.attach({ libraryId: libB.id, sessionId: session.id, mode: 'append' })
    // Duplicate append is a no-op and preserves order.
    const dupLease = await ctx.askKnowledge.attach({ libraryId: libA.id, sessionId: session.id, mode: 'append' })
    expect(dupLease.bindings).toEqual([
      { libraryId: libA.id, displayName: 'Alpha' },
      { libraryId: libB.id, displayName: 'Beta' },
    ])

    const leaseC = await ctx.askKnowledge.attach({ libraryId: libC.id, sessionId: session.id, mode: 'append' })
    expect(leaseA.binding.libraryId).toBe(libA.id)
    expect(leaseB.binding.libraryId).toBe(libB.id)
    expect(ctx.sessionProjections.snapshot(session, ['askKnowledgeBindings', 'askKnowledgeBinding']).values).toEqual({
      askKnowledgeBindings: [
        { libraryId: libA.id, displayName: 'Alpha' },
        { libraryId: libB.id, displayName: 'Beta' },
        { libraryId: libC.id, displayName: 'Gamma' },
      ],
      askKnowledgeBinding: { libraryId: libA.id, displayName: 'Alpha' },
    })

    // Rollback of C removes only C.
    await leaseC.rollback()
    expect(ctx.sessionProjections.snapshot(session, ['askKnowledgeBindings', 'askKnowledgeBinding']).values).toEqual({
      askKnowledgeBindings: [
        { libraryId: libA.id, displayName: 'Alpha' },
        { libraryId: libB.id, displayName: 'Beta' },
      ],
      askKnowledgeBinding: { libraryId: libA.id, displayName: 'Alpha' },
    })

    // Reorder [B, A] promotes B to legacy askKnowledgeBinding.
    const reordered = await ctx.askKnowledge.reorderBindings({
      sessionId: session.id,
      libraryIds: [libB.id, libA.id],
    })
    expect(reordered).toEqual([
      { libraryId: libB.id, displayName: 'Beta' },
      { libraryId: libA.id, displayName: 'Alpha' },
    ])
    expect(ctx.sessionProjections.snapshot(session, ['askKnowledgeBindings', 'askKnowledgeBinding']).values).toEqual({
      askKnowledgeBindings: [
        { libraryId: libB.id, displayName: 'Beta' },
        { libraryId: libA.id, displayName: 'Alpha' },
      ],
      askKnowledgeBinding: { libraryId: libB.id, displayName: 'Beta' },
    })

    // Single-library detach(B) leaves A as first remaining projection.
    await ctx.askKnowledge.detach({ sessionId: session.id, libraryId: libB.id })
    expect(ctx.sessionProjections.snapshot(session, ['askKnowledgeBindings', 'askKnowledgeBinding']).values).toEqual({
      askKnowledgeBindings: [{ libraryId: libA.id, displayName: 'Alpha' }],
      askKnowledgeBinding: { libraryId: libA.id, displayName: 'Alpha' },
    })

    // Single-library detach(A) leaves empty and legacy null.
    await ctx.askKnowledge.detach({ sessionId: session.id, libraryId: libA.id })
    expect(ctx.sessionProjections.snapshot(session, ['askKnowledgeBindings', 'askKnowledgeBinding']).values).toEqual({
      askKnowledgeBindings: [],
      askKnowledgeBinding: null,
    })

    // Distinct ordered events were written (not legacy bound/unbound).
    const types = session.snapshotEvents().map(event => event.type)
    expect(types).toContain('ask-knowledge/binding-appended')
    expect(types).toContain('ask-knowledge/bindings-reordered')
    expect(types).toContain('ask-knowledge/binding-removed')
  })

  it('replays mixed legacy and ordered histories across restart and supports replace rollback', async () => {
    const started = await bootOverlay({ sessions: true })
    cleanups.push(() => started.fiber.dispose())
    const { ctx } = started

    const libA = await ctx.askKnowledge.createLibrary({ displayName: 'Old A' })
    const libB = await ctx.askKnowledge.createLibrary({ displayName: 'Old B' })
    const libC = await ctx.askKnowledge.createLibrary({ displayName: 'New C' })
    const libD = await ctx.askKnowledge.createLibrary({ displayName: 'Replace D' })

    const s1 = liveSession(ctx, 'mixed-history')
    // Legacy repeated binds replace each other.
    s1.append('ask-knowledge/bound', { libraryId: libA.id, displayName: 'Old A' })
    s1.append('ask-knowledge/bound', { libraryId: libB.id, displayName: 'Old B' })
    expect(ctx.sessionProjections.snapshot(s1, ['askKnowledgeBindings', 'askKnowledgeBinding']).values).toEqual({
      askKnowledgeBindings: [{ libraryId: libB.id, displayName: 'Old B' }],
      askKnowledgeBinding: { libraryId: libB.id, displayName: 'Old B' },
    })

    // New ordered append starts from current projection [B] -> [B, C].
    await ctx.askKnowledge.attach({ libraryId: libC.id, sessionId: s1.id, mode: 'append' })
    expect(ctx.sessionProjections.snapshot(s1, ['askKnowledgeBindings']).values.askKnowledgeBindings).toEqual([
      { libraryId: libB.id, displayName: 'Old B' },
      { libraryId: libC.id, displayName: 'New C' },
    ])

    // Legacy replace mode followed by rollback restores [B, C] in exact order.
    const replaceLease = await ctx.askKnowledge.attach({ libraryId: libD.id, sessionId: s1.id, mode: 'replace' })
    expect(ctx.sessionProjections.snapshot(s1, ['askKnowledgeBindings', 'askKnowledgeBinding']).values).toEqual({
      askKnowledgeBindings: [{ libraryId: libD.id, displayName: 'Replace D' }],
      askKnowledgeBinding: { libraryId: libD.id, displayName: 'Replace D' },
    })
    await replaceLease.rollback()
    expect(ctx.sessionProjections.snapshot(s1, ['askKnowledgeBindings', 'askKnowledgeBinding']).values).toEqual({
      askKnowledgeBindings: [
        { libraryId: libB.id, displayName: 'Old B' },
        { libraryId: libC.id, displayName: 'New C' },
      ],
      askKnowledgeBinding: { libraryId: libB.id, displayName: 'Old B' },
    })

    // Simulate process restart by replaying the exact persisted events in a fresh Context.
    const persistedEvents = s1.snapshotEvents()
    const restarted = new Context()
    await restarted.plugin(SessionStore)
    await restarted.plugin(SessionProjectionRegistry)
    await restarted.sessionProjections.register(askKnowledgeBindingProjectionDefinition)
    await restarted.sessionProjections.register(askKnowledgeBindingsProjectionDefinition)
    const resumed = liveSession(restarted, 'mixed-history-restarted', persistedEvents)
    expect(restarted.sessionProjections.snapshot(resumed, ['askKnowledgeBindings', 'askKnowledgeBinding']).values).toEqual({
      askKnowledgeBindings: [
        { libraryId: libB.id, displayName: 'Old B' },
        { libraryId: libC.id, displayName: 'New C' },
      ],
      askKnowledgeBinding: { libraryId: libB.id, displayName: 'Old B' },
    })

    // Legacy unbound clears all after mixed history.
    resumed.append('ask-knowledge/unbound', { libraryId: libB.id })
    expect(restarted.sessionProjections.snapshot(resumed, ['askKnowledgeBindings', 'askKnowledgeBinding']).values).toEqual({
      askKnowledgeBindings: [],
      askKnowledgeBinding: null,
    })
    await restarted.fiber.dispose()
  })

  it('unbinds only the removed library on live and cold multi-library sessions', async () => {
    const started = await bootOverlay({ sessions: true })
    cleanups.push(() => started.fiber.dispose())
    const { ctx } = started

    const libA = await ctx.askKnowledge.createLibrary({ displayName: 'Primary' })
    const libB = await ctx.askKnowledge.createLibrary({ displayName: 'Secondary' })
    const live = liveSession(ctx, 'live-multi-remove')
    await ctx.askKnowledge.attach({ libraryId: libA.id, sessionId: live.id, mode: 'append' })
    await ctx.askKnowledge.attach({ libraryId: libB.id, sessionId: live.id, mode: 'append' })

    const coldId = SessionId('cold-multi-remove')
    const coldAppended: SessionEvent[] = []
    ctx.provide('sessionPersistence', {
      list: async () => [{ header: { id: coldId } }],
      open: async () => ({
        read: async () => ({
          events: [
            {
              type: 'ask-knowledge/bound',
              seq: SessionSeq(0),
              time: 1,
              data: { libraryId: libA.id, displayName: 'Primary' },
            },
            {
              type: 'ask-knowledge/binding-appended',
              seq: SessionSeq(1),
              time: 2,
              data: {
                library: { libraryId: libB.id, displayName: 'Secondary' },
                bindings: [
                  { libraryId: libA.id, displayName: 'Primary' },
                  { libraryId: libB.id, displayName: 'Secondary' },
                ],
              },
            },
          ],
        }),
        append: async (events: SessionEvent[]) => {
          coldAppended.push(...events)
        },
        flush: async () => {},
        close: async () => {},
      }),
    } as never)

    await ctx.askKnowledge.removeLibrary({ libraryId: libA.id })

    // Live session keeps Secondary and projects it on legacy askKnowledgeBinding.
    expect(ctx.sessionProjections.snapshot(live, ['askKnowledgeBindings', 'askKnowledgeBinding']).values).toEqual({
      askKnowledgeBindings: [{ libraryId: libB.id, displayName: 'Secondary' }],
      askKnowledgeBinding: { libraryId: libB.id, displayName: 'Secondary' },
    })

    // Cold session received ordered binding-removed preserving Secondary.
    expect(coldAppended).toHaveLength(1)
    expect(coldAppended[0]).toMatchObject({
      type: 'ask-knowledge/binding-removed',
      data: {
        libraryId: libA.id,
        bindings: [{ libraryId: libB.id, displayName: 'Secondary' }],
      },
    })
  })

  it('searches bound libraries in order with library tags, isolates receipts per (libraryId, sessionId, turn), rejects cross-library/unbound calls, and replays deterministically after source deletion', async () => {
    const ctx = new Context()
    ctx.provide('systemPrompt', {
      getSectionOrder: () => 0,
      section: () => () => {},
      tools: () => () => {},
      assemble: async () => ({ sections: [] }),
    } as never)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(ToolRuntime)
    await ctx.sessionProjections.register(askKnowledgeBindingProjectionDefinition)
    await ctx.sessionProjections.register(askKnowledgeBindingsProjectionDefinition)
    ctx.provide('askKnowledge', {} as never)

    const libA = AskKnowledgeLibraryId('lib-alpha')
    const libB = AskKnowledgeLibraryId('lib-beta')
    const libUnbound = AskKnowledgeLibraryId('lib-unbound')

    const docs = new Map<string, { text: string; path: string; passageId: string; title: string }>([
      [`${libA}:wiki`, { text: 'Alpha policy v1', path: 'wiki/policy.md', passageId: 'p-a-1', title: 'Alpha Policy' }],
      [`${libB}:wiki`, { text: 'Beta policy v1', path: 'wiki/policy.md', passageId: 'p-b-1', title: 'Beta Policy' }],
      [`${libA}:raw`, { text: 'Alpha raw exact text', path: 'raw/alpha.md', passageId: 'r-a-1', title: 'Alpha Raw' }],
      [`${libB}:raw`, { text: 'Beta raw exact text', path: 'raw/beta.md', passageId: 'r-b-1', title: 'Beta Raw' }],
    ])

    const searchCalls: string[] = []
    const passages: AskKnowledgeToolPassages = {
      async search(req) {
        searchCalls.push(`${req.libraryId}:${req.layer}`)
        const entry = docs.get(`${req.libraryId}:${req.layer}`)
        return {
          items: entry === undefined
            ? []
            : [{
              path: entry.path,
              title: entry.title,
              text: entry.text,
              kind: req.layer === 'wiki' ? 'concept' : 'raw',
              passageId: entry.passageId,
            }],
          warnings: [],
          tokenEstimate: 20,
          totalMatches: entry === undefined ? 0 : 1,
          generationId: 'gen-1',
          cursor: null,
          match: req.match ?? 'any',
        }
      },
      async read(req) {
        const key = req.passageId.startsWith('r-') ? `${req.libraryId}:raw` : `${req.libraryId}:wiki`
        const entry = docs.get(key)
        return {
          items: entry === undefined
            ? []
            : [{
              path: entry.path,
              title: entry.title,
              text: entry.text,
              kind: 'raw',
              passageId: req.passageId,
            }],
          warnings: [],
          tokenEstimate: 10,
          totalMatches: entry === undefined ? 0 : 1,
          generationId: 'gen-1',
          cursor: null,
        }
      },
      async lookup(req) {
        const entry = docs.get(`${req.libraryId}:wiki`)
        return {
          term: req.term,
          canonicalPath: entry?.path,
          text: entry?.text,
          warnings: [],
        }
      },
    }

    const attempts = new WikiAttemptStore()
    const disposeTools = registerAskKnowledgeTools(ctx, passages, attempts)
    cleanups.push(disposeTools)

    const session1 = liveSession(ctx, 'session-1')
    const session2 = liveSession(ctx, 'session-2')
    session1.append('turn/start', { turn: 1 })
    session2.append('turn/start', { turn: 1 })
    session1.append('ask-knowledge/binding-appended', {
      library: { libraryId: libA, displayName: 'Alpha' },
      bindings: [{ libraryId: libA, displayName: 'Alpha' }],
    })
    session1.append('ask-knowledge/binding-appended', {
      library: { libraryId: libB, displayName: 'Beta' },
      bindings: [
        { libraryId: libA, displayName: 'Alpha' },
        { libraryId: libB, displayName: 'Beta' },
      ],
    })
    session2.append('ask-knowledge/bound', { libraryId: libA, displayName: 'Alpha' })

    let execSeq = 0
    const runTool = async (name: string, args: Record<string, unknown>, session: Session) =>
      ctx.tools.execute({
        callId: ToolCallId(`call-exec-${++execSeq}`),
        name,
        arguments: args,
        agent: { session } as never,
        signal: new AbortController().signal,
      })
    const errorTextOf = (res: { readonly content: readonly unknown[] }) =>
      res.content.map(b => (typeof b === 'object' && b !== null && 'text' in b ? String((b).text) : '')).join('')

    // 1. Omitting libraryId searches all bound libraries in order [libA, libB] with library-tagged hits.
    const multiExec = await runTool('ask_knowledge_retrieve', { terms: ['Policy'] }, session1)
    expect(multiExec.isError, errorTextOf(multiExec)).toBe(false)
    const multiResult = multiExec.value as {
      items: Array<{ libraryId: string; text: string }>
      wikiAttempts: Array<{ attemptId: string; libraryId: string; sessionId: string; turn: number; status: string }>
    }
    expect(searchCalls).toEqual([`${libA}:wiki`, `${libB}:wiki`])
    expect(multiResult.items.map(i => [i.libraryId, i.text])).toEqual([
      [libA, 'Alpha policy v1'],
      [libB, 'Beta policy v1'],
    ])
    expect(multiResult.wikiAttempts).toHaveLength(2)

    // Log ONLY library A's wiki attempt in session 1 turn 1.
    const attemptA = multiResult.wikiAttempts[0]!
    logToolAttempt(session1, 1, 'call-wiki-a', { terms: ['Policy'], libraryId: libA }, {
      wikiAttempt: attemptA,
      items: [multiResult.items[0]],
      warnings: [],
      tokenEstimate: 10,
    })

    // 2. Unbound library is rejected on retrieve, read, and lookup.
    const unboundRetrieve = await runTool('ask_knowledge_retrieve', { terms: ['Policy'], libraryId: libUnbound }, session1)
    expect(unboundRetrieve.isError).toBe(true)
    expect(errorTextOf(unboundRetrieve)).toMatch(/not bound/)
    const unboundRead = await runTool('ask_knowledge_read', { passageId: 'r-a-1', libraryId: libUnbound, wikiAttemptId: attemptA.attemptId }, session1)
    expect(unboundRead.isError).toBe(true)
    expect(errorTextOf(unboundRead)).toMatch(/not bound/)
    const unboundLookup = await runTool('ask_knowledge_lookup', { term: 'Policy', libraryId: libUnbound }, session1)
    expect(unboundLookup.isError).toBe(true)
    expect(errorTextOf(unboundLookup)).toMatch(/not bound/)

    // 3. Cross-library receipt isolation: attemptA CANNOT authorize read, source retrieve, or lookup on libB!
    const crossRead = await runTool('ask_knowledge_read', { passageId: 'r-b-1', libraryId: libB, wikiAttemptId: attemptA.attemptId }, session1)
    expect(crossRead.isError).toBe(true)
    expect(errorTextOf(crossRead)).toMatch(/another library/)
    const crossSource = await runTool('ask_knowledge_retrieve', { terms: ['Policy'], mode: 'source', libraryId: libB, wikiAttemptId: attemptA.attemptId }, session1)
    expect(crossSource.isError).toBe(true)
    expect(errorTextOf(crossSource)).toMatch(/another library/)
    const crossLookup = await runTool('ask_knowledge_lookup', { term: 'Policy', libraryId: libB, wikiAttemptId: attemptA.attemptId }, session1)
    expect(crossLookup.isError).toBe(true)
    expect(errorTextOf(crossLookup)).toMatch(/another library/)

    // 4. Cross-session receipt isolation: attemptA from session1 CANNOT authorize session2!
    const crossSessRead = await runTool('ask_knowledge_read', { passageId: 'r-a-1', libraryId: libA, wikiAttemptId: attemptA.attemptId }, session2)
    expect(crossSessRead.isError).toBe(true)
    expect(errorTextOf(crossSessRead)).toMatch(/another session/)
    const crossSessLookup = await runTool('ask_knowledge_lookup', { term: 'Policy', libraryId: libA, wikiAttemptId: attemptA.attemptId }, session2)
    expect(crossSessLookup.isError).toBe(true)
    expect(errorTextOf(crossSessLookup)).toMatch(/another session/)

    // 5. Same (libraryId, sessionId, turn) succeeds on read and lookup!
    const readAExec = await runTool('ask_knowledge_read', { passageId: 'r-a-1', libraryId: libA, wikiAttemptId: attemptA.attemptId }, session1)
    expect(readAExec.isError, errorTextOf(readAExec)).toBe(false)
    const readA = readAExec.value as { libraryId: string; text: string }
    expect(readA).toMatchObject({ libraryId: libA, text: 'Alpha raw exact text' })
    const lookupAExec = await runTool('ask_knowledge_lookup', { term: 'Policy', libraryId: libA, wikiAttemptId: attemptA.attemptId }, session1)
    expect(lookupAExec.isError, errorTextOf(lookupAExec)).toBe(false)
    const lookupA = lookupAExec.value as { libraryId: string; text: string }
    expect(lookupA).toMatchObject({ libraryId: libA, text: 'Alpha policy v1' })

    // Log readA tool call/result, then mutate/delete backing source files and verify deterministic replay!
    const readCall = session1.append('tool/call', {
      turn: 1,
      step: 1,
      callId: ToolCallId('call-read-a'),
      name: 'ask_knowledge_read',
      arguments: JSON.stringify({ passageId: 'r-a-1', libraryId: libA, wikiAttemptId: attemptA.attemptId }),
    })
    session1.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: ToolCallId('call-read-a'),
        content: [{ type: 'text', text: JSON.stringify(readA) }],
        isError: false,
      }),
    }, { surfaceOp: 'append', sourceEventSeqs: [readCall.seq] })

    // 6. Stale-turn receipt isolation: advance to turn 2, attemptA from turn 1 is rejected!
    session1.append('turn/start', { turn: 2 })
    const staleRead = await runTool('ask_knowledge_read', { passageId: 'r-a-1', libraryId: libA, wikiAttemptId: attemptA.attemptId }, session1)
    expect(staleRead.isError).toBe(true)
    expect(errorTextOf(staleRead)).toMatch(/previous turn/)
    const staleLookup = await runTool('ask_knowledge_lookup', { term: 'Policy', libraryId: libA, wikiAttemptId: attemptA.attemptId }, session1)
    expect(staleLookup.isError).toBe(true)
    expect(errorTextOf(staleLookup)).toMatch(/previous turn/)

    // 7. Reorder [libB, libA] changes omit-libraryId search order to [libB, libA]!
    session1.append('ask-knowledge/bindings-reordered', {
      libraryIds: [libB, libA],
      bindings: [
        { libraryId: libB, displayName: 'Beta' },
        { libraryId: libA, displayName: 'Alpha' },
      ],
    })
    searchCalls.length = 0
    const reorderedExec = await runTool('ask_knowledge_retrieve', { terms: ['Policy'] }, session1)
    expect(reorderedExec.isError, errorTextOf(reorderedExec)).toBe(false)
    const reorderedSearch = reorderedExec.value as { items: Array<{ libraryId: string }> }
    expect(searchCalls).toEqual([`${libB}:wiki`, `${libA}:wiki`])
    expect(reorderedSearch.items.map(i => i.libraryId)).toEqual([libB, libA])

    // 8. Modify and delete underlying sources, then replay session log: derived model messages remain byte-identical!
    const derivedBefore = session1.deriveMessages()
    docs.set(`${libA}:wiki`, { text: 'MODIFIED', path: 'wiki/policy.md', passageId: 'p-a-1', title: 'Modified' })
    docs.delete(`${libA}:raw`)
    const replayedCtx = new Context()
    await replayedCtx.plugin(SessionStore)
    const replayedSession = liveSession(replayedCtx, 'session-1-replayed', session1.snapshotEvents())
    expect(replayedSession.deriveMessages()).toEqual(derivedBefore)
    await replayedCtx.fiber.dispose()
    await ctx.fiber.dispose()
  })

  it.each([1900, 2150, 2250, 2350, 2400, 2450, 2500, 2550, 2600, 2800, 3000])(
    'bounds two %i-byte multi-library wiki and source hits under default allowance without dropping wikiAttempts or starving library #2',
    async (bytes) => {
      const ctx = new Context()
      ctx.provide('systemPrompt', {
        getSectionOrder: () => 0,
        section: () => () => {},
        tools: () => () => {},
        assemble: async () => ({ sections: [] }),
      } as never)
      await ctx.plugin(SessionStore)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(ToolRuntime)
      await ctx.sessionProjections.register(askKnowledgeBindingProjectionDefinition)
      await ctx.sessionProjections.register(askKnowledgeBindingsProjectionDefinition)
      ctx.provide('askKnowledge', {} as never)

      const libA = AskKnowledgeLibraryId('lib-alpha')
      const libB = AskKnowledgeLibraryId('lib-beta')

      const passages: AskKnowledgeToolPassages = {
        async search(req) {
          const isA = req.libraryId === libA
          return {
            items: [{
              path: req.layer === 'wiki' ? 'wiki/policy.md' : 'raw/policy.md',
              title: isA ? 'Alpha Policy' : 'Beta Policy',
              text: `${isA ? 'Alpha' : 'Beta'} policy `.padEnd(bytes, 'x'),
              kind: req.layer === 'wiki' ? 'concept' : 'raw',
              passageId: isA ? (req.layer === 'wiki' ? 'p-a-1' : 'r-a-1') : (req.layer === 'wiki' ? 'p-b-1' : 'r-b-1'),
            }],
            warnings: [],
            tokenEstimate: bytes,
            totalMatches: 1,
            generationId: 'gen-1',
            cursor: null,
            match: req.match ?? 'any',
          }
        },
        async read(req) {
          return {
            items: [{
              path: 'raw/policy.md',
              title: req.libraryId === libA ? 'Alpha Raw' : 'Beta Raw',
              text: `Verified raw passage for ${req.libraryId}`,
              kind: 'raw',
              passageId: req.passageId,
            }],
            warnings: [],
            tokenEstimate: 20,
            totalMatches: 1,
            generationId: 'gen-1',
            cursor: null,
          }
        },
        async lookup(req) {
          return { term: req.term, warnings: [] }
        },
      }

      const attempts = new WikiAttemptStore()
      const disposeTools = registerAskKnowledgeTools(ctx, passages, attempts)
      cleanups.push(disposeTools)

      const session = liveSession(ctx, `session-bound-${bytes}`)
      session.append('turn/start', { turn: 1 })
      session.append('ask-knowledge/binding-appended', {
        library: { libraryId: libA, displayName: 'Alpha' },
        bindings: [{ libraryId: libA, displayName: 'Alpha' }],
      })
      session.append('ask-knowledge/binding-appended', {
        library: { libraryId: libB, displayName: 'Beta' },
        bindings: [
          { libraryId: libA, displayName: 'Alpha' },
          { libraryId: libB, displayName: 'Beta' },
        ],
      })

      const runTool = (name: string, args: Record<string, unknown>, callId: string) =>
        ctx.tools.execute({
          callId: ToolCallId(callId),
          name,
          arguments: args,
          agent: { session } as never,
          signal: new AbortController().signal,
        })

      const wikiRes = await runTool('ask_knowledge_retrieve', { terms: ['policy'] }, `call-wiki-${bytes}`)
      expect(wikiRes.isError).toBe(false)
      const wikiValue = wikiRes.value as Record<string, unknown> & {
        items: Array<{ libraryId: string; text: string }>
        wikiAttempts: Array<{ attemptId: string; libraryId: string }>
        warnings: Array<{ ruleId: string }>
      }
      expect(wikiValue.items.map(i => i.libraryId)).toEqual([libA, libB])
      expect(wikiValue.items[0]?.text.length ?? 0).toBeGreaterThan(0)
      expect(wikiValue.items[1]?.text.length ?? 0).toBeGreaterThan(0)
      expect(wikiValue.wikiAttempts.map(a => a.libraryId)).toEqual([libA, libB])
      expect(Buffer.byteLength(JSON.stringify(wikiValue))).toBeLessThanOrEqual(6000)

      // Persist the exact tool/result into the session log and prove library #2
      // receipt remains readable for same-turn ask_knowledge_read and source retrieve.
      logToolAttempt(session, 1, `call-wiki-${bytes}`, { terms: ['policy'] }, wikiValue)
      const attemptB = wikiValue.wikiAttempts.find(a => a.libraryId === libB)
      expect(attemptB).toBeDefined()

      const readB = await runTool(
        'ask_knowledge_read',
        { passageId: 'r-b-1', libraryId: libB, wikiAttemptId: attemptB?.attemptId },
        `call-read-b-${bytes}`,
      )
      expect(readB.isError).toBe(false)

      const sourceRes = await runTool(
        'ask_knowledge_retrieve',
        { terms: ['policy'], mode: 'source' },
        `call-source-${bytes}`,
      )
      expect(sourceRes.isError).toBe(false)
      const sourceValue = sourceRes.value as { items: Array<{ libraryId: string; text: string }> }
      expect(sourceValue.items.map(i => i.libraryId)).toEqual([libA, libB])
      expect(Buffer.byteLength(JSON.stringify(sourceValue))).toBeLessThanOrEqual(6000)

      await ctx.fiber.dispose()
    },
  )
})

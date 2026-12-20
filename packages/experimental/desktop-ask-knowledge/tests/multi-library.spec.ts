/**
 * Ordered multi-library Ask Knowledge binding: legacy replace/clear replay,
 * distinct ordered events, duplicate-free append, reorder, single-library
 * detach/remove (live and cold), rollback, restart replay, search order with
 * library-tagged hits, (libraryId, sessionId, turn) receipt isolation on read
 * and lookup, cross-library/unbound rejection, and deterministic replay after
 * source modification or deletion.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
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
import { readLiveAskKnowledgeBindings, unbindSession } from '../src/unbind.ts'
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
    const attemptA = multiResult.wikiAttempts[0]
    if (attemptA === undefined) throw new Error('expected wiki attempt for library A')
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

  it('covers unbind no-op guards, multi-library attach/detach/reorder edge paths, and fallback retrieveBundle multi-library bounding', async () => {
    const started = await bootOverlay({ sessions: true })
    cleanups.push(() => started.fiber.dispose())
    const { ctx } = started

    const libA = await ctx.askKnowledge.createLibrary({ displayName: 'Alpha' })
    const libB = await ctx.askKnowledge.createLibrary({ displayName: 'Beta' })
    const session = liveSession(ctx, 'edge-multi-1')

    // Live session bound to libA: unbinding unrelated libB preserves libA without appending.
    const leaseA = await ctx.askKnowledge.attach({ libraryId: libA.id, sessionId: session.id, mode: 'append' })
    const beforeCount = session.snapshotEvents().length
    await unbindSession(ctx, session.id, libB.id)
    expect(session.snapshotEvents().length).toBe(beforeCount)

    // Detaching an unbound libraryId is a clean no-op.
    await ctx.askKnowledge.detach({ sessionId: session.id, libraryId: libB.id })
    expect(session.snapshotEvents().length).toBe(beforeCount)

    // Duplicate append rollback is a clean no-op (!changed).
    const dupLease = await ctx.askKnowledge.attach({ libraryId: libA.id, sessionId: session.id, mode: 'append' })
    await dupLease.rollback()
    expect(leaseA.binding.libraryId).toBe(libA.id)

    // Renaming libA and re-appending exercises priorEntry rollback restoration.
    await ctx.askKnowledge.renameLibrary({ libraryId: libA.id, displayName: 'Alpha Renamed' })
    const renamedLease = await ctx.askKnowledge.attach({ libraryId: libA.id, sessionId: session.id, mode: 'append' })
    expect(renamedLease.bindings?.[0]?.displayName).toBe('Alpha Renamed')
    await renamedLease.rollback()
    // Second rollback is a clean no-op when binding already matches priorEntry.
    await renamedLease.rollback()
    expect(
      ctx.sessionProjections.snapshot(session, ['askKnowledgeBindings']).values.askKnowledgeBindings?.[0]?.displayName,
    ).toBe('Alpha')

    // Reorder when already in same order is a no-op; reorder on non-live session throws session-busy.
    await ctx.askKnowledge.reorderBindings({ sessionId: session.id, libraryIds: [libA.id] })
    await expect(ctx.askKnowledge.reorderBindings({
      sessionId: SessionId('not-live-session'),
      libraryIds: [libA.id],
    })).rejects.toMatchObject({ code: 'session-busy' })

    // Rollback after session is no longer live is a clean no-op.
    const leaseB = await ctx.askKnowledge.attach({ libraryId: libB.id, sessionId: session.id, mode: 'append' })
    const tempSess = ctx.sessions.prepare(SessionId('temp-rollback-gone'))
    const detachTemp = ctx.sessions.enter(tempSess)
    ctx.sessions.announce(tempSess)
    const goneLease = await ctx.askKnowledge.attach({ libraryId: libA.id, sessionId: tempSess.id, mode: 'append' })
    detachTemp()
    await goneLease.rollback()
    await leaseB.rollback()
    // Second rollback is a clean no-op after library was already removed.
    await leaseB.rollback()

    // Cold session bound to libA: unbinding unrelated libB leaves persistence untouched.
    const coldCtx = new Context()
    const coldAppend = vi.fn()
    coldCtx.provide('sessionPersistence', {
      list: async () => [],
      open: async () => ({
        read: async () => ({
          events: [{ type: 'ask-knowledge/bound', seq: 0, data: { libraryId: libA.id, displayName: 'Alpha' } }],
        }),
        append: coldAppend,
        flush: async () => {},
        close: async () => {},
      }),
    })
    await unbindSession(coldCtx, SessionId('cold-other'), libB.id)
    expect(coldAppend).not.toHaveBeenCalled()

    // readLiveAskKnowledgeBindings fallback when projection snapshot returns non-array and null legacy binding.
    const fallbackCtx = new Context()
    fallbackCtx.provide('sessionProjections', {
      snapshot: () => ({ values: { askKnowledgeBindings: null, askKnowledgeBinding: null } }),
    })
    expect(readLiveAskKnowledgeBindings(fallbackCtx, session).map(b => b.libraryId)).toEqual([libA.id])

    // Fallback retrieveBundle (no passages service) multi-library path:
    // no-hit skip on libA, hit on libB, match=all, and boundMultiLibraryPayload trimming.
    const fbCtx = new Context()
    fbCtx.provide('systemPrompt', {
      getSectionOrder: () => 0,
      section: () => () => {},
      tools: () => () => {},
      assemble: async () => ({ sections: [] }),
    } as never)
    await fbCtx.plugin(SessionStore)
    await fbCtx.plugin(SessionProjectionRegistry)
    await fbCtx.plugin(ToolRuntime)
    const h1 = await fbCtx.sessionProjections.register(askKnowledgeBindingProjectionDefinition)
    const h2 = await fbCtx.sessionProjections.register(askKnowledgeBindingsProjectionDefinition)
    cleanups.push(() => h2.dispose())
    cleanups.push(() => h1.dispose())
    let fbMode: 'normal' | 'small' | 'all-no-hit' | 'fatal' = 'normal'
    fbCtx.provide('askKnowledge', {
      bounds: () => ({ maxItems: 2, maxChars: 60, maxSerializedBytes: 600 }),
      retrieveBundle: async ({ libraryId }: { libraryId: AskKnowledgeLibraryId }) => {
        if (fbMode === 'fatal') throw new Error('storage error')
        if (fbMode === 'all-no-hit' || libraryId === libA.id) {
          const { AskKnowledgeError } = await import('@deepseek-ai/dsh-host-ask-knowledge')
          throw new AskKnowledgeError('no-hit', 'no-hit')
        }
        if (fbMode === 'small') {
          return {
            items: [{ path: 'a.md', title: 'Alpha', reason: 'summary', text: 'Alpha', kind: 'concept' as const }],
            warnings: [],
            tokenEstimate: 8,
          }
        }
        return {
          items: [
            { path: 'a.md', title: 'Alpha Beta', reason: 'summary', text: 'Alpha Beta '.repeat(20), kind: 'concept' as const },
            { path: 'b.md', title: 'Only Alpha', reason: 'summary', text: 'Only Alpha', kind: 'concept' as const },
            { path: 'c.md', title: 'Term match', reason: 'term_match', text: 'X'.repeat(500), kind: 'raw' as const },
          ],
          warnings: [{ ruleId: 'w1', message: 'warn1' }],
          tokenEstimate: 999,
        }
      },
    } as never)
    const disposeFb = registerAskKnowledgeTools(fbCtx, undefined, new WikiAttemptStore(), {
      maxResultTokens: 600,
      maxResultChars: 60,
      maxResultItems: 2,
    })
    cleanups.push(disposeFb)
    const fbSess = liveSession(fbCtx, 'fb-multi')
    fbSess.append('ask-knowledge/binding-appended', {
      library: { libraryId: libA.id, displayName: 'Alpha' },
      bindings: [{ libraryId: libA.id, displayName: 'Alpha' }],
    })
    fbSess.append('ask-knowledge/binding-appended', {
      library: { libraryId: libB.id, displayName: 'Beta' },
      bindings: [{ libraryId: libA.id, displayName: 'Alpha' }, { libraryId: libB.id, displayName: 'Beta' }],
    })
    const fbRes = await fbCtx.tools.execute({
      callId: ToolCallId('fb-1'),
      name: 'ask_knowledge_retrieve',
      arguments: { terms: ['alpha', 'beta'], match: 'all' },
      agent: { session: fbSess } as never,
      signal: new AbortController().signal,
    })
    expect(fbRes.isError).toBe(false)
    expect(Buffer.byteLength(JSON.stringify(fbRes.value))).toBeLessThanOrEqual(600)

    fbMode = 'all-no-hit'
    const noHitRes = await fbCtx.tools.execute({
      callId: ToolCallId('fb-2'),
      name: 'ask_knowledge_retrieve',
      arguments: { terms: ['alpha'] },
      agent: { session: fbSess } as never,
      signal: new AbortController().signal,
    })
    expect(noHitRes.isError).toBe(true)

    fbMode = 'fatal'
    const fatalRes = await fbCtx.tools.execute({
      callId: ToolCallId('fb-3'),
      name: 'ask_knowledge_retrieve',
      arguments: { terms: ['alpha'] },
      agent: { session: fbSess } as never,
      signal: new AbortController().signal,
    })
    expect(fatalRes.isError).toBe(true)

    // Single-library fallback with large body (and small body) enforces serialized payload bounds uniformly.
    fbMode = 'normal'
    const singleLargeFbRes = await fbCtx.tools.execute({
      callId: ToolCallId('fb-4-large'),
      name: 'ask_knowledge_retrieve',
      arguments: { terms: ['alpha'], libraryId: libB.id },
      agent: { session: fbSess } as never,
      signal: new AbortController().signal,
    })
    expect(singleLargeFbRes.isError).toBe(false)
    expect(Buffer.byteLength(JSON.stringify(singleLargeFbRes.value), 'utf8')).toBeLessThanOrEqual(600)

    fbMode = 'small'
    const singleFbRes = await fbCtx.tools.execute({
      callId: ToolCallId('fb-4'),
      name: 'ask_knowledge_retrieve',
      arguments: { terms: ['alpha'], libraryId: libB.id },
      agent: { session: fbSess } as never,
      signal: new AbortController().signal,
    })
    expect(singleFbRes.isError).toBe(false)
    await fbCtx.fiber.dispose()
  })

  it('covers multi-library receipt validation errors, wiki/source/lookup/read options, tight budget item dropping, and projection fallbacks', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    ctx.provide('systemPrompt', {
      getSectionOrder: () => 0,
      section: () => () => {},
      tools: () => () => {},
      assemble: async () => ({ sections: [] }),
    } as never)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(ToolRuntime)
    const h1 = await ctx.sessionProjections.register(askKnowledgeBindingProjectionDefinition)
    const h2 = await ctx.sessionProjections.register(askKnowledgeBindingsProjectionDefinition)
    cleanups.push(() => h2.dispose())
    cleanups.push(() => h1.dispose())
    ctx.provide('askKnowledge', {} as never)

    const libA = AskKnowledgeLibraryId('lib-a-edge')
    const libB = AskKnowledgeLibraryId('lib-b-edge')
    const validRev = `sha256:${'a'.repeat(64)}`
    let wikiScenario: 'rich' | 'unavailable-and-nohit' = 'rich'
    let lookupScenario: 'rich' | 'non-wiki' | 'empty-then-hit' | 'all-empty' | 'all-nohit' | 'nohit-then-hit' = 'rich'

    const passages: AskKnowledgeToolPassages = {
      async search(req) {
        if (req.layer === 'wiki') {
          if (wikiScenario === 'unavailable-and-nohit') {
            return {
              items: [],
              warnings: req.libraryId === libA ? [{ ruleId: 'wiki_unavailable', message: 'no wiki' }] : [],
              tokenEstimate: 2,
              totalMatches: 0,
              generationId: 'g-u',
              cursor: null,
            }
          }
          return {
            items: [
              {
                path: 'wiki/one.md',
                title: 'One',
                text: 'W'.repeat(40),
                kind: 'concept',
                passageId: `${req.libraryId}-w1`,
                citations: ['src/a.md'],
                relatedLinks: ['wiki/two.md'],
                coverageStatus: 'covered',
              },
              {
                path: 'wiki/two.md',
                title: 'Two',
                text: 'W'.repeat(40),
                kind: 'concept',
                passageId: `${req.libraryId}-w2`,
              },
            ],
            warnings: [],
            tokenEstimate: 10,
            totalMatches: 2,
            generationId: 'g-w',
            cursor: null,
          }
        }
        return {
          items: [
            {
              path: 'raw/doc.md',
              title: 'Raw Doc',
              text: 'exact',
              kind: 'raw',
              passageId: `${req.libraryId}-r1`,
              sourceRevision: validRev,
              sourceStart: 0,
              sourceEnd: 5,
              citations: ['raw/doc.md#0-5'],
            },
            {
              path: 'raw/doc2.md',
              title: 'Raw Doc 2',
              text: 'unverified',
              kind: 'raw',
              passageId: `${req.libraryId}-r2`,
            },
          ],
          warnings: [],
          tokenEstimate: 12,
          totalMatches: 2,
          generationId: 'g-r',
          cursor: 'next-cursor',
          navigation: { indexEntries: ['idx'] },
        }
      },
      async read(req) {
        return {
          items: [{
            path: 'raw/doc.md',
            title: 'Raw Doc',
            text: 'exact',
            kind: 'raw',
            passageId: req.passageId,
            sourceRevision: validRev,
            sourceStart: 0,
            sourceEnd: 5,
          }],
          warnings: [],
          tokenEstimate: 4,
          totalMatches: 1,
          generationId: 'g-read',
          cursor: null,
        }
      },
      async lookup(req) {
        const { AskKnowledgeError } = await import('@deepseek-ai/dsh-host-ask-knowledge')
        if (lookupScenario === 'non-wiki') {
          return { term: req.term, canonicalPath: 'raw/doc.md', text: 'raw', warnings: [] }
        }
        if (lookupScenario === 'all-empty') {
          return { term: req.term, warnings: [] }
        }
        if (lookupScenario === 'all-nohit') {
          throw new AskKnowledgeError('no-hit', 'no-hit')
        }
        if (lookupScenario === 'empty-then-hit') {
          return req.libraryId === libA
            ? { term: req.term, warnings: [] }
            : { term: req.term, canonicalPath: 'wiki/b.md', text: 'B page', warnings: [] }
        }
        if (lookupScenario === 'nohit-then-hit') {
          if (req.libraryId === libA) throw new AskKnowledgeError('no-hit', 'no-hit')
          return { term: req.term, canonicalPath: 'wiki/b.md', text: 'B page', warnings: [] }
        }
        return {
          term: req.term,
          canonicalPath: 'wiki/rich.md',
          text: 'Rich wiki page',
          cursor: 'l-cur',
          citations: ['raw/doc.md'],
          relatedLinks: ['wiki/other.md'],
          coverageStatus: 'covered',
          neighbors: { outbound: ['wiki/other.md'], inbound: ['wiki/home.md'] },
          navigation: { indexEntries: ['wiki/rich.md'] },
          warnings: [],
        }
      },
    }

    const attempts = new WikiAttemptStore()
    const dispose = registerAskKnowledgeTools(ctx, passages, attempts, {
      maxResultItems: 2,
      maxResultChars: 800,
      maxResultTokens: 2000,
    })
    cleanups.push(dispose)

    const session = liveSession(ctx, 'edge-s1')
    session.append('turn/start', { turn: 1 })
    session.append('ask-knowledge/binding-appended', {
      library: { libraryId: libA, displayName: 'A' },
      bindings: [{ libraryId: libA, displayName: 'A' }],
    })
    session.append('ask-knowledge/binding-appended', {
      library: { libraryId: libB, displayName: 'B' },
      bindings: [{ libraryId: libA, displayName: 'A' }, { libraryId: libB, displayName: 'B' }],
    })
    const run = (name: string, args: Record<string, unknown>) => ctx.tools.execute({
      callId: ToolCallId(`e-${Math.random().toString(36).slice(2)}`),
      name,
      arguments: args,
      agent: { session } as never,
      signal: new AbortController().signal,
    })

    // Seed non-text, malformed JSON, and non-receipt JSON tool results to prove collectLoggedWikiAttempts ignores them safely.
    const junkCallSeq = session.append('tool/call', {
      turn: 1,
      step: 0,
      callId: ToolCallId('junk-1'),
      name: 'ask_knowledge_retrieve',
      arguments: '{}',
    }).seq
    session.append('tool/result', {
      turn: 1,
      step: 0,
      message: createToolResultMessage({
        callId: ToolCallId('junk-1'),
        content: [
          { type: 'image', mediaType: 'image/png', data: 'AA==' } as never,
          { type: 'text', text: '{not-valid-json' },
          { type: 'text', text: JSON.stringify({ wikiAttempt: 'wrong-type' }) },
        ],
        isError: false,
      }),
    }, { surfaceOp: 'append', sourceEventSeqs: [junkCallSeq] })

    // Multi-library wiki with rich metadata + maxResultItems cap + documentFilter.
    const wRich = await run('ask_knowledge_retrieve', { terms: ['one'], documentFilter: 'wiki/' })
    expect(wRich.isError).toBe(false)
    const richVal = wRich.value as {
      wikiAttempts: Array<{ attemptId: string; libraryId: string; sessionId: string; turn: number; status: string }>
    }
    const attemptA = richVal.wikiAttempts[0]
    const attemptB = richVal.wikiAttempts[1]
    if (attemptA === undefined || attemptB === undefined) throw new Error('expected two wiki attempts')
    logToolAttempt(session, 1, 'w-rich', { terms: ['one'] }, { wikiAttempts: [attemptA, attemptB] })

    // Multi-library wiki unavailable + no-hit branch.
    wikiScenario = 'unavailable-and-nohit'
    const wUnavail = await run('ask_knowledge_retrieve', { terms: ['missing'] })
    expect(wUnavail.isError).toBe(false)
    wikiScenario = 'rich'

    // Single-target source via wikiAttemptId (omitting libraryId!) + cursor + documentFilter + fallbackReason.
    const sRouted = await run('ask_knowledge_retrieve', {
      terms: ['raw'],
      mode: 'source',
      wikiAttemptId: attemptB.attemptId,
      cursor: 'c1',
      documentFilter: 'raw/',
      fallbackReason: 'verify quote',
    })
    expect(sRouted.isError).toBe(false)
    expect((sRouted.value as { items: Array<{ libraryId: string }> }).items[0]?.libraryId).toBe(libB)

    // Multi-library source omitting libraryId & wikiAttemptId across both libraries with documentFilter + fallbackReason + maxItems cap.
    const sMulti = await run('ask_knowledge_retrieve', {
      terms: ['raw'],
      mode: 'source',
      documentFilter: 'raw/',
      fallbackReason: 'compare both',
    })
    expect(sMulti.isError).toBe(false)
    expect((sMulti.value as { items: unknown[] }).items).toHaveLength(2)

    // ask_knowledge_lookup with wikiAttemptId (with and without libraryId), rich fields, non-wiki rejection, fallbacks.
    expect((await run('ask_knowledge_lookup', { term: 'One', libraryId: libA, wikiAttemptId: attemptA.attemptId, cursor: 'c1' })).isError).toBe(false)
    expect((await run('ask_knowledge_lookup', { term: 'One', wikiAttemptId: attemptB.attemptId })).isError).toBe(false)
    lookupScenario = 'non-wiki'
    expect((await run('ask_knowledge_lookup', { term: 'Raw', libraryId: libA })).isError).toBe(true)
    lookupScenario = 'empty-then-hit'
    expect((await run('ask_knowledge_lookup', { term: 'B' })).isError).toBe(false)
    lookupScenario = 'nohit-then-hit'
    expect((await run('ask_knowledge_lookup', { term: 'B' })).isError).toBe(false)
    lookupScenario = 'all-empty'
    expect((await run('ask_knowledge_lookup', { term: 'None' })).isError).toBe(false)
    lookupScenario = 'all-nohit'
    expect((await run('ask_knowledge_lookup', { term: 'None' })).isError).toBe(true)
    lookupScenario = 'rich'

    // ask_knowledge_read omitting BOTH libraryId and wikiAttemptId defaults to primary library (libA).
    const readPrimary = await run('ask_knowledge_read', { passageId: `${libA}-r1` })
    expect(readPrimary.isError).toBe(false)
    expect((readPrimary.value as { libraryId: string }).libraryId).toBe(libA)

    // Receipt validation negative paths (logged-only receipts simulating post-restart replay without in-memory attemptStore):
    // wrong session, wrong library, stale turn, unbound library, unknown id, plus post-restart lookup with logged-only receipt.
    logToolAttempt(session, 1, 'bad-sess', { terms: ['x'] }, {
      wikiAttempt: { attemptId: 'wka-other-sess', libraryId: libA, sessionId: 'other-session', turn: 1, status: 'hit' },
    })
    logToolAttempt(session, 1, 'logged-only-b', { terms: ['x'] }, {
      wikiAttempt: { attemptId: 'wka-logged-b', libraryId: libB, sessionId: session.id, turn: 1, status: 'hit' },
    })
    logToolAttempt(session, 1, 'bad-unbound', { terms: ['x'] }, {
      wikiAttempt: { attemptId: 'wka-unbound-lib', libraryId: 'lib-detached', sessionId: session.id, turn: 1, status: 'hit' },
    })
    expect((await run('ask_knowledge_lookup', { term: 'One', libraryId: libB, wikiAttemptId: 'wka-logged-b' })).isError).toBe(false)
    expect((await run('ask_knowledge_lookup', { term: 'One', wikiAttemptId: 'wka-logged-b' })).isError).toBe(false)
    expect((await run('ask_knowledge_read', { passageId: 'p1', libraryId: libA, wikiAttemptId: 'wka-other-sess' })).isError).toBe(true)
    expect((await run('ask_knowledge_read', { passageId: 'p1', libraryId: libA, wikiAttemptId: 'wka-logged-b' })).isError).toBe(true)
    expect((await run('ask_knowledge_read', { passageId: 'p1', wikiAttemptId: 'wka-other-sess' })).isError).toBe(true)
    expect((await run('ask_knowledge_read', { passageId: 'p1', wikiAttemptId: 'wka-unbound-lib' })).isError).toBe(true)
    expect((await run('ask_knowledge_read', { passageId: 'p1', wikiAttemptId: 'wka-unknown-id' })).isError).toBe(true)
    expect((await run('ask_knowledge_read', { passageId: 'p1', libraryId: libA, wikiAttemptId: 'wka-unknown-id' })).isError).toBe(true)

    // Advance to turn 2 -> turn-1 logged-only receipts are rejected as stale across both explicit library and session-resolved paths.
    session.append('turn/start', { turn: 2 })
    expect((await run('ask_knowledge_read', { passageId: 'p1', libraryId: libB, wikiAttemptId: 'wka-logged-b' })).isError).toBe(true)
    expect((await run('ask_knowledge_read', { passageId: 'p1', wikiAttemptId: 'wka-logged-b' })).isError).toBe(true)
    expect((await run('ask_knowledge_read', { passageId: 'p1', libraryId: libA })).isError).toBe(true)

    // Tight budget forces boundMultiLibraryPayload to drop all items cleanly (`kept.pop()` until 0).
    const tightCtx = new Context()
    cleanups.push(() => tightCtx.fiber.dispose())
    tightCtx.provide('systemPrompt', {
      getSectionOrder: () => 0,
      section: () => () => {},
      tools: () => () => {},
      assemble: async () => ({ sections: [] }),
    } as never)
    await tightCtx.plugin(SessionStore)
    await tightCtx.plugin(SessionProjectionRegistry)
    await tightCtx.plugin(ToolRuntime)
    tightCtx.provide('askKnowledge', {} as never)
    // Intentionally do NOT register askKnowledgeBindings -> tests fallback to event folding!
    cleanups.push(registerAskKnowledgeTools(tightCtx, passages, new WikiAttemptStore(), {
      maxResultItems: 4,
      maxResultChars: 500,
      maxResultTokens: 320,
    }))
    const tightSess = liveSession(tightCtx, 'tight-s')
    tightSess.append('ask-knowledge/binding-appended', {
      library: { libraryId: libA, displayName: 'A' },
      bindings: [{ libraryId: libA, displayName: 'A' }],
    })
    tightSess.append('ask-knowledge/binding-appended', {
      library: { libraryId: libB, displayName: 'B' },
      bindings: [{ libraryId: libA, displayName: 'A' }, { libraryId: libB, displayName: 'B' }],
    })
    const tightRes = await tightCtx.tools.execute({
      callId: ToolCallId('tight-1'),
      name: 'ask_knowledge_retrieve',
      arguments: { terms: ['one'] },
      agent: { session: tightSess } as never,
      signal: new AbortController().signal,
    })
    expect(tightRes.isError).toBe(true)

    // Legacy projection only (no askKnowledgeBindings registered).
    const legacyOnlyCtx = new Context()
    cleanups.push(() => legacyOnlyCtx.fiber.dispose())
    legacyOnlyCtx.provide('systemPrompt', {
      getSectionOrder: () => 0,
      section: () => () => {},
      tools: () => () => {},
      assemble: async () => ({ sections: [] }),
    } as never)
    await legacyOnlyCtx.plugin(SessionStore)
    await legacyOnlyCtx.plugin(SessionProjectionRegistry)
    await legacyOnlyCtx.plugin(ToolRuntime)
    const legacyH = await legacyOnlyCtx.sessionProjections.register(askKnowledgeBindingProjectionDefinition)
    cleanups.push(() => legacyH.dispose())
    legacyOnlyCtx.provide('askKnowledge', {} as never)
    cleanups.push(registerAskKnowledgeTools(legacyOnlyCtx, passages, new WikiAttemptStore()))
    const legacySess = liveSession(legacyOnlyCtx, 'legacy-only-s')
    legacySess.append('ask-knowledge/bound', { libraryId: libA, displayName: 'A' })
    const legRes = await legacyOnlyCtx.tools.execute({
      callId: ToolCallId('leg-1'),
      name: 'ask_knowledge_retrieve',
      arguments: { terms: ['one'] },
      agent: { session: legacySess } as never,
      signal: new AbortController().signal,
    })
    expect(legRes.isError).toBe(false)

    // Mock projection returning empty ordered array alongside populated legacy binding (harness compat fallback).
    const mixedProjCtx = new Context()
    cleanups.push(() => mixedProjCtx.fiber.dispose())
    mixedProjCtx.provide('systemPrompt', {
      getSectionOrder: () => 0,
      section: () => () => {},
      tools: () => () => {},
      assemble: async () => ({ sections: [] }),
    } as never)
    await mixedProjCtx.plugin(SessionStore)
    mixedProjCtx.provide('sessionProjections', {
      snapshot: () => ({ values: { askKnowledgeBindings: [], askKnowledgeBinding: { libraryId: libA, displayName: 'A' } } }),
    } as never)
    await mixedProjCtx.plugin(ToolRuntime)
    mixedProjCtx.provide('askKnowledge', {} as never)
    cleanups.push(registerAskKnowledgeTools(mixedProjCtx, passages, new WikiAttemptStore()))
    const mixedSess = liveSession(mixedProjCtx, 'mixed-proj-s')
    const mixedRes = await mixedProjCtx.tools.execute({
      callId: ToolCallId('mix-1'),
      name: 'ask_knowledge_retrieve',
      arguments: { terms: ['one'] },
      agent: { session: mixedSess } as never,
      signal: new AbortController().signal,
    })
    expect(mixedRes.isError).toBe(false)

    // Unbound session (both projections empty/null) fails closed with ask-knowledge/unbound.
    const unboundSess = liveSession(ctx, 'unbound-edge-s')
    const unboundRes = await ctx.tools.execute({
      callId: ToolCallId('unbound-1'),
      name: 'ask_knowledge_retrieve',
      arguments: { terms: ['one'] },
      agent: { session: unboundSess } as never,
      signal: new AbortController().signal,
    })
    expect(unboundRes.isError).toBe(true)
  })

  it.each(['all', 'explicit', 'single'] as const)(
    'bounds large 4.4 KB wiki and source retrieval payloads cleanly under default allowance for %s mode while preserving follow-up receipts',
    async (mode) => {
      const ctx = new Context()
      cleanups.push(() => ctx.fiber.dispose())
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

      const libA = AskKnowledgeLibraryId('lib-large-a')
      const libB = AskKnowledgeLibraryId('lib-large-b')
      const bodyText = 'Policy'.padEnd(550, 'x')
      const largePassages: AskKnowledgeToolPassages = {
        async search(req) {
          return {
            items: Array.from({ length: 8 }, (_, idx) => ({
              path: `${req.layer}/policy-${idx}.md`,
              title: `${req.libraryId} Policy ${idx}`,
              text: bodyText,
              kind: req.layer === 'wiki' ? 'concept' : 'raw',
              passageId: `${req.layer}-${req.libraryId}-${idx}`,
            })),
            warnings: [],
            tokenEstimate: 5000,
            totalMatches: 8,
            generationId: 'gen-large',
            cursor: req.cursor === 'page-1' ? 'page-2' : null,
            match: req.match ?? 'any',
          }
        },
        async read() {
          return { items: [], warnings: [], tokenEstimate: 0, totalMatches: 0, generationId: 'gen-large', cursor: null }
        },
        async lookup(req) {
          return { term: req.term, canonicalPath: 'wiki/policy.md', text: bodyText, warnings: [] }
        },
      }

      cleanups.push(registerAskKnowledgeTools(ctx, largePassages, new WikiAttemptStore()))
      const multiSession = liveSession(ctx, `large-multi-${mode}`)
      const singleSession = liveSession(ctx, `large-single-${mode}`)
      multiSession.append('turn/start', { turn: 1 })
      singleSession.append('turn/start', { turn: 1 })
      multiSession.append('ask-knowledge/binding-appended', {
        library: { libraryId: libA, displayName: 'Alpha' },
        bindings: [{ libraryId: libA, displayName: 'Alpha' }],
      })
      multiSession.append('ask-knowledge/binding-appended', {
        library: { libraryId: libB, displayName: 'Beta' },
        bindings: [
          { libraryId: libA, displayName: 'Alpha' },
          { libraryId: libB, displayName: 'Beta' },
        ],
      })
      singleSession.append('ask-knowledge/bound', { libraryId: libA, displayName: 'Alpha' })

      const targetSession = mode === 'single' ? singleSession : multiSession
      const wikiArgs = mode === 'explicit'
        ? { terms: ['Policy'], libraryId: libA, cursor: 'page-1', documentFilter: 'policy-0.md' }
        : { terms: ['Policy'] }
      const wikiOut = await ctx.tools.execute({
        callId: ToolCallId(`large-wiki-${mode}`),
        name: 'ask_knowledge_retrieve',
        arguments: wikiArgs,
        agent: { session: targetSession } as never,
        signal: new AbortController().signal,
      })
      expect(wikiOut.isError, JSON.stringify(wikiOut.content)).toBe(false)
      const wikiPayload = wikiOut.value as {
        wikiAttemptId: string
        wikiAttempt: { attemptId: string; libraryId: string; sessionId: string; turn: number; status: string }
        items: Array<{ libraryId: string; text: string }>
        warnings: Array<{ ruleId: string }>
        cursor?: string
      }
      expect(wikiPayload.wikiAttemptId).toMatch(/^wka-/)
      if (mode === 'explicit') expect(wikiPayload.cursor).toBe('page-2')
      expect(wikiPayload.warnings.some(w => w.ruleId === 'result-truncated')).toBe(true)
      expect(Buffer.byteLength(JSON.stringify(wikiPayload), 'utf8')).toBeLessThanOrEqual(6000)

      // Log the wiki receipt and verify large 4.4 KB source fallback ALSO stays within serialized bounds!
      logToolAttempt(targetSession, 1, `log-wiki-${mode}`, wikiArgs, wikiPayload)
      const sourceArgs = {
        terms: ['Policy'],
        mode: 'source',
        wikiAttemptId: wikiPayload.wikiAttemptId,
        ...mode === 'explicit' ? { libraryId: libA } : {},
      }
      const sourceOut = await ctx.tools.execute({
        callId: ToolCallId(`large-source-${mode}`),
        name: 'ask_knowledge_retrieve',
        arguments: sourceArgs,
        agent: { session: targetSession } as never,
        signal: new AbortController().signal,
      })
      expect(sourceOut.isError, JSON.stringify(sourceOut.content)).toBe(false)
      const sourcePayload = sourceOut.value as { warnings: Array<{ ruleId: string }> }
      expect(sourcePayload.warnings.some(w => w.ruleId === 'result-truncated')).toBe(true)
      expect(Buffer.byteLength(JSON.stringify(sourcePayload), 'utf8')).toBeLessThanOrEqual(6000)
    },
  )

  it('stages ordered append via prepareAppend without mutating the Session log until callers commit and finalize', async () => {
    const started = await bootOverlay({ sessions: true })
    cleanups.push(() => started.fiber.dispose())
    const { ctx } = started

    const lib = await ctx.askKnowledge.createLibrary({ displayName: 'Staged Vault' })
    const session = liveSession(ctx, 'prepare-append-1')
    const eventsBefore = session.snapshotEvents().length

    const staged = await ctx.askKnowledge.prepareAppend!({
      libraryId: lib.id,
      sessionId: session.id,
    })
    expect(staged.binding).toEqual({ libraryId: lib.id, displayName: 'Staged Vault' })
    // prepareAppend MUST NOT append any event to the Session log or mutate projections.
    expect(session.snapshotEvents()).toHaveLength(eventsBefore)
    expect(ctx.sessionProjections.snapshot(session, ['askKnowledgeBindings', 'askKnowledgeBinding']).values).toEqual({
      askKnowledgeBindings: [],
      askKnowledgeBinding: null,
    })

    // Finalizer updates lastUsedAt without appending events.
    await staged.finalize()
    expect(session.snapshotEvents()).toHaveLength(eventsBefore)

    // Non-live session, missing library, and aborted signal reject cleanly.
    await expect(ctx.askKnowledge.prepareAppend!({
      libraryId: lib.id,
      sessionId: SessionId('non-live-session'),
    })).rejects.toMatchObject({ code: 'session-busy' })
    await expect(ctx.askKnowledge.prepareAppend!({
      libraryId: AskKnowledgeLibraryId('missing-lib-id'),
      sessionId: session.id,
    })).rejects.toMatchObject({ code: 'library-missing' })
    const aborted = new AbortController()
    aborted.abort(new Error('cancelled'))
    await expect(ctx.askKnowledge.prepareAppend!({
      libraryId: lib.id,
      sessionId: session.id,
    }, aborted.signal)).rejects.toThrow(/cancelled/)
  })
})

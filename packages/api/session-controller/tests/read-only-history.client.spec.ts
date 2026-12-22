/**
 * Client-side read-only history lifecycle:
 * - SessionEventStream parks cleanly after a cold read-only snapshot (ZERO reconnect loops!)
 * - loadOlder() pagination and dispose()/restart() work cleanly with zero leaked resources
 * - Explicit readOnly + displayTitle propagate from either cached listing OR direct cold wire header
 * - Reconnect and hydration preserve readOnly/displayTitle; omitted cwd on ordinary sessions stays writable
 * - ClientSessions Recovery remotes forward cleanly and degrade to unavailable when absent
 */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { RemoteStream, type RemoteStreamOptions } from '@deepseek-ai/dsh-api-gateway/client'
import { MessageId } from '@deepseek-ai/dsh-llm/brand'
import { streamHandle } from '@deepseek-ai/dsh-remote-mock'
import { SESSION_FORMAT_VERSION, type SessionId } from '@deepseek-ai/dsh-session/types'
import {
  SessionEventStream,
  type SessionJournalChange,
  type SessionRemote,
} from '../src/client/index.ts'
import { ClientSessions } from '../src/client/sessions/service.ts'
import type { Session } from '../src/client/sessions/session.ts'
import type { SessionRemotes } from '../src/client/sessions/remotes.ts'
import type {
  SessionAddress,
  SessionEventEntry,
  SessionFollowFrame,
  SessionPage,
  SessionSummary,
} from '../src/types.ts'

const sid = (id: string): SessionId => id as SessionId

const AVAILABLE_CONNECTION = {
  generation: {
    getSnapshot: () => ({ id: 1, host: { home: '/home/fixture' } }),
    subscribe: () => () => {},
  },
}

function entry(seq: number): SessionEventEntry {
  return { type: 'event', event: { type: 'turn/start', seq, time: seq, data: { turn: seq } } }
}

function makeRemotes(overrides: Partial<Record<keyof SessionRemote, unknown>> = {}): SessionRemotes {
  return {
    $stream: <Item>(options: RemoteStreamOptions<Item>) => new RemoteStream(AVAILABLE_CONNECTION, options),
    commands: { execute: vi.fn(async () => ({ ok: true as const, value: undefined })) },
    subagents: {
      prompt: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const, messageId: MessageId('sub-1') } })),
      interruptByParent: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } })),
    },
    session: {
      list: vi.fn(async () => ({ ok: true as const, value: { items: [] } })),
      search: vi.fn(async () => ({ ok: true as const, value: { items: [], hasMore: false } })),
      create: vi.fn(async () => ({ ok: true as const, value: { sessionId: sid('created') } })),
      fork: vi.fn(async () => ({ ok: true as const, value: { sessionId: sid('forked') } })),
      rename: vi.fn(async () => ({ ok: true as const, value: { title: 't', seq: 1 } })),
      prompt: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const, messageId: MessageId('sub-1') } })),
      updateQueue: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } })),
      cancel: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } })),
      attachment: vi.fn(async () => ({ ok: true as const, value: { attachment: {} as never, data: '' } })),
      projections: vi.fn(async () => ({ ok: true as const, value: null })),
      page: vi.fn(async () => ({ ok: true as const, value: { records: [], hasMore: false } satisfies SessionPage })),
      follow: vi.fn(() => streamHandle((async function* () {})())),
      control: vi.fn(() => streamHandle((async function* () {})())),
      ...overrides,
    } as SessionRemote,
  }
}

describe('SessionEventStream read-only follow termination', () => {
  it('closes Host follow after snapshot without triggering reconnect loops, supports loadOlder, and disposes cleanly', async () => {
    const address: SessionAddress = { kind: 'session', sessionId: sid('ro-stream') }
    let followCalls = 0
    const follow = vi.fn(() => {
      followCalls += 1
      return streamHandle((async function* (): AsyncIterable<SessionFollowFrame> {
        yield {
          type: 'snapshot',
          header: {
            version: SESSION_FORMAT_VERSION,
            id: sid('ro-stream'),
            createdAt: 100,
            isSeeded: false,
            agentPreset: 'desktop-assist',
            readOnly: true,
            displayTitle: 'Training App',
          },
          cursor: 1,
          records: [entry(1)],
          hasMore: true,
          projections: { asOfSeq: 1, values: {} },
          assistantStream: { revision: 0 },
        }
        // Host closes immediately after frozen snapshot.
      })())
    })
    const page = vi.fn(async () => ({
      ok: true as const,
      value: { records: [entry(0)], hasMore: false } satisfies SessionPage,
    }))
    const carrierFailed = vi.fn()
    const failed = vi.fn()
    const changes: SessionJournalChange[] = []

    const stream = new SessionEventStream(makeRemotes({ follow, page }), address, {
      publish: (change) => { changes.push(change) },
      carrierFailed,
      failed,
    })

    await stream.open({ maxMessages: 50 })
    // Allow microtasks and macrotasks to verify zero reconnect loops.
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(followCalls).toBe(1)
    expect(carrierFailed).not.toHaveBeenCalled()
    expect(failed).not.toHaveBeenCalled()
    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({
      type: 'replace',
      page: {
        header: {
          readOnly: true,
          displayTitle: 'Training App',
        },
      },
    })

    // Pagination via loadOlder (prepend) still works while parked.
    await stream.prepend({ beforeSeq: 1, maxMessages: 50 })
    expect(page).toHaveBeenCalledTimes(1)
    expect(changes).toHaveLength(2)
    expect(changes[1]?.type).toBe('prepend')

    // Explicit restart opens one fresh generation and parks cleanly again.
    stream.restart()
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(followCalls).toBe(2)
    expect(carrierFailed).not.toHaveBeenCalled()
    expect(failed).not.toHaveBeenCalled()

    // Dispose aborts cleanly with zero errors or further follow calls.
    await stream.dispose()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(followCalls).toBe(2)
    expect(failed).not.toHaveBeenCalled()
  })
})

describe('ClientSessions read-only propagation and Recovery forwarding', () => {
  it('propagates readOnly + displayTitle from direct cold wire header, cached listing, hydration, and reconnect without cwd heuristics', async () => {
    const ctx = new Context()
    const roDirectId = sid('ro-direct')
    const roListedId = sid('ro-listed')
    const ordinaryNoCwdId = sid('ordinary-no-cwd')

    const follow = vi.fn((req: { address: SessionAddress }, signal?: AbortSignal) => {
      const id = req.address.kind === 'session' ? req.address.sessionId : req.address.childSessionId
      const isReadOnly = id === roDirectId || id === roListedId
      return streamHandle((async function* (): AsyncIterable<SessionFollowFrame> {
        yield {
          type: 'snapshot',
          header: {
            version: SESSION_FORMAT_VERSION,
            id,
            createdAt: 100,
            isSeeded: false,
            ...(isReadOnly
              ? { agentPreset: 'desktop-assist', readOnly: true, displayTitle: 'Calculator' }
              : {}),
          },
          cursor: 0,
          records: [entry(0)],
          hasMore: false,
          projections: { asOfSeq: 0, values: {} },
          assistantStream: { revision: 0 },
        }
        // Ordinary live streams stay open until aborted; read-only streams close immediately!
        if (!isReadOnly && signal !== undefined && !signal.aborted) {
          await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => { resolve() }, { once: true })
          })
        }
      })())
    })

    let listItems: SessionSummary[] = [
      {
        agentAvailable: false,
        sessionId: roListedId,
        updatedAt: 200,
        running: false,
        blank: true,
        readOnly: true,
        displayTitle: 'Training App',
      },
      {
        agentAvailable: false,
        sessionId: ordinaryNoCwdId,
        updatedAt: 150,
        running: false,
        blank: false,
      },
    ]

    const list = vi.fn(async () => ({ ok: true as const, value: { items: listItems } }))
    const readRecoveryActions = vi.fn(async () => ({
      ok: true as const,
      value: { status: 'ok' as const, actions: [] },
    }))
    const runRecoveryCheck = vi.fn(async () => ({
      ok: true as const,
      value: { status: 'checked' as const, empty: true },
    }))

    const sessions = new ClientSessions(ctx, makeRemotes({
      follow,
      list,
      readRecoveryActions,
      runRecoveryCheck,
    }))
    await sessions.refresh()

    // 1. Cached listing immediately marks roListedId readOnly (and never blank!), while ordinaryNoCwd stays writable.
    const listedRef = sessions.retain(roListedId, { source: 'mainView' })
    expect(listedRef.binding.session.getSnapshot().readOnly).toBe(true)
    expect(listedRef.binding.session.getSnapshot().blank).toBe(false)
    expect(listedRef.binding.session.getSnapshot().displayTitle).toBe('Training App')
    expect(sessions.list.getSnapshot().byId[roListedId]).toMatchObject({
      readOnly: true,
      displayTitle: 'Training App',
      blank: false,
    })
    await listedRef.ready

    // Ordinary session with omitted cwd is NOT marked readOnly.
    const ordinaryRef = sessions.retain(ordinaryNoCwdId, { source: 'mainView' })
    expect(ordinaryRef.binding.session.getSnapshot().readOnly).toBeUndefined()
    expect(sessions.list.getSnapshot().byId[ordinaryNoCwdId]?.readOnly).toBeUndefined()

    // 2. Direct cold open without a list row (retainAgentScope + open) learns readOnly + displayTitle from cold wire header.
    const directRef = sessions.retainAgentScope(roDirectId)
    await (directRef.binding.session as Session).open()
    expect(directRef.binding.session.getSnapshot().readOnly).toBe(true)
    expect(directRef.binding.session.getSnapshot().displayTitle).toBe('Calculator')
    expect(directRef.binding.session.getSnapshot().blank).toBe(false)
    expect(sessions.list.getSnapshot().byId[roDirectId]).toMatchObject({
      readOnly: true,
      displayTitle: 'Calculator',
      blank: false,
    })

    // 3. Reconnect (handleConnected) + list hydration without readOnly still preserves wire-header readOnly + displayTitle.
    listItems = [
      ...listItems,
      {
        agentAvailable: false,
        sessionId: roDirectId,
        updatedAt: 250,
        running: false,
        blank: false,
      },
    ]
    sessions.handleConnected()
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(sessions.list.getSnapshot().byId[roDirectId]).toMatchObject({
      readOnly: true,
      displayTitle: 'Calculator',
      blank: false,
    })
    expect(directRef.binding.session.getSnapshot().readOnly).toBe(true)

    // 4. Recovery remotes delegate cleanly.
    expect(await sessions.readRecoveryActions({ kind: 'orphaned' }))
      .toEqual({ ok: true, value: { status: 'ok', actions: [] } })
    expect(await sessions.runRecoveryCheck({ sessionId: roListedId, actionId: 'act-1' }))
      .toEqual({ ok: true, value: { status: 'checked', empty: true } })

    listedRef.release()
    ordinaryRef.release()
    directRef.release()
  })

  it('degrades Recovery remotes cleanly to unavailable when remote methods are absent', async () => {
    const ctx = new Context()
    const sessions = new ClientSessions(ctx, makeRemotes())
    expect(await sessions.readRecoveryActions({ kind: 'orphaned' }))
      .toEqual({ ok: true, value: { status: 'unavailable' } })
    expect(await sessions.runRecoveryCheck({ sessionId: sid('s-1'), actionId: 'act-1' }))
      .toEqual({ ok: true, value: { status: 'unavailable' } })
  })

  it('coalesces overlapping history invalidations without losing the last refresh and bumps historyRevision on reconnect and same-count changes', async () => {
    const ro1 = sid('assist-zero-edit-1')
    const ro2 = sid('assist-zero-edit-2')
    const pull1 = Promise.withResolvers<{ ok: true; value: { items: SessionSummary[] } }>()
    const pull2 = Promise.withResolvers<{ ok: true; value: { items: SessionSummary[] } }>()
    let pullCount = 0
    const list = vi.fn(() => {
      pullCount += 1
      if (pullCount === 1) return pull1.promise
      if (pullCount === 2) return pull2.promise
      return Promise.resolve({
        ok: true as const,
        value: {
          items: [
            {
              sessionId: ro1,
              updatedAt: 20,
              agentAvailable: false,
              running: false,
              blank: false,
              readOnly: true,
              displayTitle: 'Notes',
            },
            {
              sessionId: ro2,
              updatedAt: 30,
              agentAvailable: false,
              running: false,
              blank: false,
              readOnly: true,
              displayTitle: 'Calculator',
            },
          ],
        },
      })
    })

    const ctx = new Context()
    let sessions!: ClientSessions
    const fiber = ctx.plugin((child) => {
      sessions = new ClientSessions(child, makeRemotes({ list }))
    })
    await fiber.await()

    // 1. Initial connection bumps historyRevision and begins pull 1.
    sessions.handleConnected()
    await vi.waitFor(() => { expect(sessions.list.getSnapshot().historyRevision).toBe(1) })
    expect(list).toHaveBeenCalledTimes(1)

    // 2. Two overlapping invalidations arrive while pull 1 is in flight:
    //    they coalesce into ONE trailing pull 2 (never losing the last invalidation),
    //    and each bumps historyRevision (supporting same-count Recovery invalidation).
    sessions.handleHistoryInvalidated()
    sessions.handleHistoryInvalidated()
    await vi.waitFor(() => { expect(sessions.list.getSnapshot().historyRevision).toBe(3) })
    expect(list).toHaveBeenCalledTimes(1)

    pull1.resolve({ ok: true, value: { items: [] } })
    await vi.waitFor(() => { expect(list).toHaveBeenCalledTimes(2) })

    // Pull 2 delivers the committed zero-edit read-only session to the already-open sidebar.
    pull2.resolve({
      ok: true,
      value: {
        items: [{
          sessionId: ro1,
          updatedAt: 20,
          agentAvailable: false,
          running: false,
          blank: false,
          readOnly: true,
          displayTitle: 'Notes',
        }],
      },
    })
    await vi.waitFor(() => { expect(sessions.list.getSnapshot().byId[ro1]?.readOnly).toBe(true) })
    expect(sessions.list.getSnapshot().byId[ro1]?.displayTitle).toBe('Notes')
    expect(list).toHaveBeenCalledTimes(2)

    // 3. Reconnect repairs any missed notification by bumping historyRevision and refreshing again.
    sessions.handleConnected()
    await vi.waitFor(() => { expect(sessions.list.getSnapshot().historyRevision).toBe(4) })
    await vi.waitFor(() => { expect(sessions.list.getSnapshot().byId[ro2]?.displayTitle).toBe('Calculator') })

    // 4. After dispose, history invalidation is a safe no-op.
    await fiber.dispose()
    sessions.handleHistoryInvalidated()
    expect(list).toHaveBeenCalledTimes(3)
  })
})

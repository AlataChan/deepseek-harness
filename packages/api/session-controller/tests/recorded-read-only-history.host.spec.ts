/**
 * Keyless recorded-session Host acceptance test (pure Host compiler face):
 * - Replays the shared recorded V4 desktop-assist cold fixture through real Host SessionController
 *   without importing any Client program modules or calling live models/OS probes.
 * - Verifies exact wire output parity against the shared serializable fixture consumed by
 *   `recorded-read-only-history.client.spec.ts`: initial list, zero-edit `onHistoryChanged` ->
 *   payload-free `api-session/history-invalidated` + updated list, single-frame cold `follow`
 *   snapshot without Agent promotion, and Recovery read/check wire payloads.
 */

import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SESSION_FORMAT_VERSION, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import type {
  SessionFollowFrame,
  SessionRecoveryActionItem,
  SessionRunRecoveryCheckValue,
  SessionSummary,
} from '../src/types.ts'
import { createSessionTestRemote, testSessionPersistence } from './test-remote.ts'

interface RecordedFixture {
  readonly ordinaryHeader: SessionHeader
  readonly zeroEditHeader: SessionHeader
  readonly recoveryHeader: SessionHeader
  readonly displayTitles: Readonly<Record<string, string>>
  readonly prompts: Readonly<Record<string, string>>
  readonly wire: {
    readonly initialList: readonly SessionSummary[]
    readonly afterZeroEditList: readonly SessionSummary[]
    readonly recoveryFollowSnapshot: Extract<SessionFollowFrame, { readonly type: 'snapshot' }>
    readonly recoveryAction: SessionRecoveryActionItem
    readonly recoveryCheckConfirmed: SessionRunRecoveryCheckValue
    readonly recoveryCheckCancelled: SessionRunRecoveryCheckValue
  }
}

const FIXTURE: RecordedFixture = JSON.parse(
  readFileSync(new URL('./fixtures/recorded-read-only-history.fixture.json', import.meta.url), 'utf8'),
) as RecordedFixture

function recordedAssistEvents(promptText: string): SessionEvent[] {
  return [
    { type: 'turn/start', seq: SessionSeq(0), time: 1_700_000_000_000, data: { turn: 1 } },
    {
      type: 'user/message',
      seq: SessionSeq(1),
      time: 1_700_000_001_000,
      surfaceOp: 'append',
      data: createUserMessage({
        content: [{ type: 'text', text: promptText }],
        source: { kind: 'user' },
      }),
    },
    {
      type: 'turn/end',
      seq: SessionSeq(2),
      time: 1_700_000_002_000,
      data: { turn: 1, reason: { kind: 'complete' } },
    },
  ] as SessionEvent[]
}

describe('Recorded desktop-assist cold history & Recovery Host wire emission', () => {
  it('emits exact list, payload-free invalidation, single-frame cold follow snapshot, and Recovery wire payloads matching the shared fixture', async () => {
    expect(FIXTURE.ordinaryHeader.version).toBe(SESSION_FORMAT_VERSION)
    expect(FIXTURE.zeroEditHeader.version).toBe(SESSION_FORMAT_VERSION)
    expect(FIXTURE.recoveryHeader.version).toBe(SESSION_FORMAT_VERSION)

    const hostCtx = new Context()
    await hostCtx.plugin(SessionStore)

    const { ordinaryHeader, zeroEditHeader, recoveryHeader } = FIXTURE
    const metas: SessionHeader[] = [ordinaryHeader, recoveryHeader]
    const recoveryRecordedEvents = FIXTURE.wire.recoveryFollowSnapshot.records.map(
      entry => (entry as { readonly type: 'event'; readonly event: SessionEvent }).event,
    )
    const eventsById = new Map<SessionId, SessionEvent[]>([
      [ordinaryHeader.id, recordedAssistEvents(FIXTURE.prompts[ordinaryHeader.id]!)],
      [zeroEditHeader.id, recordedAssistEvents(FIXTURE.prompts[zeroEditHeader.id]!)],
      [recoveryHeader.id, recoveryRecordedEvents],
    ])

    hostCtx.provide('sessionPersistence', testSessionPersistence(hostCtx, {
      list: () => Promise.resolve([...metas]),
      stat: (id: SessionId) => {
        const meta = metas.find(item => item.id === id)
        if (meta === undefined) return Promise.resolve(undefined)
        return Promise.resolve({
          header: meta,
          revision: SessionPersistenceRevision(`rec:${id}`),
          eventCount: eventsById.get(id)?.length ?? 0,
        })
      },
      inspect: (id: SessionId) => {
        const meta = metas.find(item => item.id === id)
        if (meta === undefined) return Promise.resolve(undefined)
        return Promise.resolve({ meta, events: eventsById.get(id) ?? [] })
      },
    }) as never)

    const policy = {
      evaluateHeader: (header: SessionHeader) => ({
        visible: header.agentPreset === 'desktop-assist' && header.cwd === undefined,
        readOnly: true as const,
        displayTitle: FIXTURE.displayTitles[header.id],
      }),
      prepareOperation: async () => policy,
    }
    hostCtx.provide('agentPresets', {
      resolve: vi.fn(async (id?: string) => ({ id: id ?? 'standard' })),
      mount: vi.fn(async () => undefined),
      presetOf: vi.fn(() => undefined),
      readOnlyHistoryPolicyFor: (preset: string | undefined) =>
        preset === 'desktop-assist' ? policy : undefined,
    } as never)

    const createSpy = vi.fn(async () => { throw new Error('must not activate Agent') })
    const resumeSpy = vi.fn(async () => { throw new Error('must not resume Agent') })
    hostCtx.provide('agents', {
      get: () => undefined,
      list: () => [],
      isOwnedBy: () => false,
      create: createSpy,
      resume: resumeSpy,
    } as never)

    let emitHistoryChanged: (() => void) | undefined
    let simulatedConfirmation = true
    const runRecoveryCheck = vi.fn(async (request: { sessionId: SessionId; actionId: string }) => {
      if (request.sessionId !== recoveryHeader.id || request.actionId !== FIXTURE.wire.recoveryAction.actionId) {
        return { status: 'unavailable' as const }
      }
      return simulatedConfirmation
        ? FIXTURE.wire.recoveryCheckConfirmed
        : FIXTURE.wire.recoveryCheckCancelled
    })

    hostCtx.provide('desktopAssist', {
      onHistoryChanged: (listener: () => void) => {
        emitHistoryChanged = listener
        return () => { emitHistoryChanged = undefined }
      },
      readRecoveryActions: async (request: { kind: 'session'; sessionId: SessionId } | { kind: 'orphaned' }) => {
        if (request.kind === 'session' && request.sessionId === recoveryHeader.id) {
          return {
            status: 'ok' as const,
            actions: [FIXTURE.wire.recoveryAction],
          }
        }
        return { status: 'ok' as const, actions: [] }
      },
      runRecoveryCheck,
    } as never)

    const hostRemote = createSessionTestRemote(hostCtx, {
      defaultModelSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      cwd: '/tmp/ordinary-workspace',
    })

    const invalidations: unknown[][] = []
    hostCtx.on('api-session/history-invalidated', (...args: unknown[]) => {
      invalidations.push(args)
    })

    // 1. Initial list emits exact wire summaries before zero-edit commit.
    const initialList = await hostRemote.list({})
    expect(initialList).toEqual({ ok: true, value: { items: FIXTURE.wire.initialList } })

    // 2. Zero-edit run commits and triggers onHistoryChanged -> payload-free invalidation + updated list.
    metas.push(zeroEditHeader)
    emitHistoryChanged!()
    expect(invalidations).toEqual([[]])

    const updatedList = await hostRemote.list({})
    expect(updatedList).toEqual({ ok: true, value: { items: FIXTURE.wire.afterZeroEditList } })

    // 3. Cold follow (with assistantStream: true matching ClientSessionEventStream) emits exactly one
    //    snapshot frame matching the shared fixture and terminates cleanly without Agent activation.
    const followFrames: SessionFollowFrame[] = []
    for await (const frame of hostRemote.follow({
      address: { kind: 'session', sessionId: recoveryHeader.id },
      assistantStream: true,
    })) {
      followFrames.push(frame)
    }
    expect(followFrames).toEqual([FIXTURE.wire.recoveryFollowSnapshot])

    // 4. Recovery read and check wire payloads match the shared fixture across confirmed and cancelled runs.
    expect(await hostRemote.readRecoveryActions({ kind: 'session', sessionId: recoveryHeader.id }))
      .toEqual({ ok: true, value: { status: 'ok', actions: [FIXTURE.wire.recoveryAction] } })
    expect(await hostRemote.runRecoveryCheck({
      sessionId: recoveryHeader.id,
      actionId: FIXTURE.wire.recoveryAction.actionId,
    })).toEqual({ ok: true, value: FIXTURE.wire.recoveryCheckConfirmed })

    simulatedConfirmation = false
    expect(await hostRemote.runRecoveryCheck({
      sessionId: recoveryHeader.id,
      actionId: FIXTURE.wire.recoveryAction.actionId,
    })).toEqual({ ok: true, value: FIXTURE.wire.recoveryCheckCancelled })

    expect(createSpy).not.toHaveBeenCalled()
    expect(resumeSpy).not.toHaveBeenCalled()
  })
})

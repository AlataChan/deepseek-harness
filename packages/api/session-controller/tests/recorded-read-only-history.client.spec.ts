/**
 * Keyless recorded-session Client acceptance test (pure Client compiler face):
 * - Consumes the exact shared serializable wire fixture verified by
 *   `recorded-read-only-history.host.spec.ts` through real `ClientSessions` and
 *   `SessionEventStream` without importing any Host implementation modules.
 * - Verifies pre-opened sidebar zero-edit invalidation, delayed cold wire header arrival
 *   and single-snapshot follow termination without reconnect loops, Recovery read/check
 *   lifetimes, and clean disposal.
 */

import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { RemoteStream, type RemoteStreamOptions } from '@deepseek-ai/dsh-api-gateway/client'
import { MessageId } from '@deepseek-ai/dsh-llm'
import type { SessionHeader } from '@deepseek-ai/dsh-session/types'
import { streamHandle } from '@deepseek-ai/dsh-remote-mock'
import { ClientSessions } from '../src/client/sessions/service.ts'
import type { SessionRemotes } from '../src/client/sessions/remotes.ts'
import type {
  SessionFollowFrame,
  SessionReadRecoveryActionsRequest,
  SessionRecoveryActionItem,
  SessionRunRecoveryCheckValue,
  SessionSummary,
} from '../src/types.ts'

interface RecordedFixture {
  readonly ordinaryHeader: SessionHeader
  readonly zeroEditHeader: SessionHeader
  readonly recoveryHeader: SessionHeader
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

const AVAILABLE_CONNECTION = {
  generation: {
    getSnapshot: () => ({ id: 1, host: { home: '/home/fixture' } }),
    subscribe: () => () => {},
  },
}

describe('Recorded desktop-assist cold history & Recovery Client handling', () => {
  it('consumes shared fixture wire payloads for zero-edit invalidation, delayed cold follow parking, and confirmed/cancelled Recovery checks', async () => {
    const { ordinaryHeader, zeroEditHeader, recoveryHeader, wire } = FIXTURE
    let currentList: readonly SessionSummary[] = wire.initialList
    let simulatedConfirmation = true
    const followGate = Promise.withResolvers<undefined>()
    const followCalls = vi.fn()

    const sessionRemotes: Pick<
      SessionRemotes['session'],
      'list' | 'follow' | 'control' | 'readRecoveryActions' | 'runRecoveryCheck'
    > = {
      list: vi.fn(async () => ({ ok: true as const, value: { items: [...currentList] } })),
      follow: vi.fn((req) => {
        followCalls(req)
        return streamHandle((async function* (): AsyncGenerator<SessionFollowFrame> {
          await followGate.promise
          yield wire.recoveryFollowSnapshot
        })())
      }),
      control: () => streamHandle((async function* () {})()),
      readRecoveryActions: vi.fn(async (req: SessionReadRecoveryActionsRequest) => {
        if (req.kind === 'session' && req.sessionId === recoveryHeader.id) {
          return { ok: true as const, value: { status: 'ok' as const, actions: [wire.recoveryAction] } }
        }
        return { ok: true as const, value: { status: 'ok' as const, actions: [] } }
      }),
      runRecoveryCheck: vi.fn(async () => ({
        ok: true as const,
        value: simulatedConfirmation ? wire.recoveryCheckConfirmed : wire.recoveryCheckCancelled,
      })),
    }

    const clientRemotes: SessionRemotes = {
      $stream: <Item>(options: RemoteStreamOptions<Item>) => new RemoteStream(AVAILABLE_CONNECTION, options),
      commands: { execute: vi.fn(async () => ({ ok: true as const, value: undefined })) },
      subagents: {
        prompt: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const, messageId: MessageId('sub-rec') } })),
        interruptByParent: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } })),
      },
      session: sessionRemotes as SessionRemotes['session'],
    }

    const clientCtx = new Context()
    let clientSessions!: ClientSessions
    const clientFiber = clientCtx.plugin((child) => {
      clientSessions = new ClientSessions(child, clientRemotes)
    })
    await clientFiber.await()

    // 1. Pre-opened sidebar loads initial list (ordinary writable, zero-edit absent).
    clientSessions.handleConnected()
    await vi.waitFor(() => { expect(clientSessions.list.getSnapshot().phase).toBe('ready') })
    const initialRevision = clientSessions.list.getSnapshot().historyRevision ?? 0
    expect(clientSessions.list.getSnapshot().byId[ordinaryHeader.id]?.readOnly).toBeUndefined()
    expect(clientSessions.list.getSnapshot().byId[zeroEditHeader.id]).toBeUndefined()

    // 2. Payload-free invalidation refreshes list without reconnect and bumps historyRevision.
    currentList = wire.afterZeroEditList
    clientSessions.handleHistoryInvalidated()
    await vi.waitFor(() => {
      expect(clientSessions.list.getSnapshot().byId[zeroEditHeader.id]?.displayTitle).toBe('备忘录')
    })
    expect(clientSessions.list.getSnapshot().byId[zeroEditHeader.id]?.readOnly).toBe(true)
    expect(clientSessions.list.getSnapshot().historyRevision ?? 0).toBeGreaterThan(initialRevision)

    // 3. Delayed cold follow snapshot arrives on retained session, delivers once, and parks cleanly without reconnect loops.
    const ref = clientSessions.retain(recoveryHeader.id, { source: 'gateway' })
    expect(ref.binding.session.getSnapshot().openState).toBe('loading')
    followGate.resolve(undefined)
    await ref.ready
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(followCalls).toHaveBeenCalledTimes(1)
    expect(ref.binding.session.getSnapshot()).toMatchObject({
      readOnly: true,
      displayTitle: '记事本',
      openState: 'open',
      blank: false,
    })

    // 4. Post-termination Recovery read & check through ClientSessions match fixture payloads.
    expect(await clientSessions.readRecoveryActions({ kind: 'session', sessionId: recoveryHeader.id }))
      .toEqual({ ok: true, value: { status: 'ok', actions: [wire.recoveryAction] } })
    expect(await clientSessions.runRecoveryCheck({
      sessionId: recoveryHeader.id,
      actionId: wire.recoveryAction.actionId,
    })).toEqual({ ok: true, value: wire.recoveryCheckConfirmed })

    simulatedConfirmation = false
    expect(await clientSessions.runRecoveryCheck({
      sessionId: recoveryHeader.id,
      actionId: wire.recoveryAction.actionId,
    })).toEqual({ ok: true, value: wire.recoveryCheckCancelled })

    ref.release()
    await clientFiber.dispose()
  })
})

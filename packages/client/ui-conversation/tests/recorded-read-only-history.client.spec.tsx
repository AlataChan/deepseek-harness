// @vitest-environment jsdom
/**
 * Owner-local keyless recorded-session mounted UI acceptance test:
 * - Replays a recorded V4 desktop-assist cold wire header arriving late on a single stable
 *   mounted ConversationMainPanel + ConversationHeader + ConversationContent + DefaultConversationViews
 *   + ReadOnlyRecoveryCard tree (never unmounting/remounting components across state transitions).
 * - Verifies pre-opened sidebar invalidation on a zero-edit committed run, Recovery check
 *   with simulated fresh confirmation and cancellation, and preserved ordinary session drafts.
 */

import { createElement, type ComponentType } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import { RemoteStream, type RemoteStreamOptions } from '@deepseek-ai/dsh-api-gateway/client'
import { ClientSessions } from '@deepseek-ai/dsh-api-session-controller/src/client/sessions/service.ts'
import type { Session } from '@deepseek-ai/dsh-api-session-controller/src/client/sessions/session.ts'
import type { SessionListState, SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionRemotes } from '@deepseek-ai/dsh-api-session-controller/src/client/sessions/remotes.ts'
import type { SessionFollowFrame, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/types'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session/client'
import { MessageId } from '@deepseek-ai/dsh-llm/brand'
import { streamHandle } from '@deepseek-ai/dsh-remote-mock'
import { SESSION_FORMAT_VERSION, type SessionId } from '@deepseek-ai/dsh-session/types'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { EMPTY_CONVERSATION_SNAPSHOT } from '../src/client/contract/snapshot.ts'
import type {
  ConversationContentProps,
  ConversationHeaderProps,
  ConversationSessionHeaderSlotProps,
} from '../src/client/contract/slots.ts'
import { zh } from '../src/client/locales.ts'
import { ConversationContent } from '../src/client/skeleton/ConversationContent.tsx'
import { ConversationHeader } from '../src/client/skeleton/ConversationHeader.tsx'
import { ConversationMainPanel } from '../src/client/skeleton/ConversationMainPanel.tsx'
import { ConversationSessionHeader } from '../src/client/skeleton/ConversationSession.tsx'
import { DefaultConversationViews } from '../src/client/skeleton/DefaultConversationViews.tsx'
import { createConversationStore, readConversationDraft } from '../src/client/stores.ts'

const sid = (id: string): SessionId => id as SessionId
const tZh = makeTranslate(zh, commonZh)

const AVAILABLE_CONNECTION = {
  generation: {
    getSnapshot: () => ({ id: 1, host: { home: '/home/fixture' } }),
    subscribe: () => () => {},
  },
}

const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined })) as GlobalStandardProps['useResource']
const usePanelInfo: GlobalStandardProps['usePanelInfo'] = selector => selector({ activePanelId: null })

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub)
  localStorage.clear()
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.unstubAllGlobals()
})

describe('Recorded V4 desktop-assist late wire header & Recovery mounted acceptance', () => {
  it('transitions one stable mounted conversation from delayed cold wire header to read-only transcript + Recovery check and back to ordinary draft', async () => {
    const ordinaryId = sid('ordinary-main')
    const recordedRoId = sid('assist-recorded-late')
    const zeroEditRoId = sid('assist-recorded-zero-edit')

    const followGate = Promise.withResolvers<undefined>()
    let listItems: SessionSummary[] = [{
      sessionId: ordinaryId,
      cwd: '/tmp/ordinary-project',
      updatedAt: 100,
      agentAvailable: false,
      running: false,
      blank: false,
    }]
    let confirmed = true

    const readRecoveryActions = vi.fn(async (request: { kind: 'session'; sessionId: SessionId } | { kind: 'orphaned' }) => {
      if (request.kind === 'session' && request.sessionId === recordedRoId) {
        return {
          ok: true as const,
          value: {
            status: 'ok' as const,
            actions: [{
              sessionId: recordedRoId,
              actionId: 'rec-field-1',
              fieldLabel: '标题',
              outcome: 'unresolved' as const,
              recoveryEligible: true,
            }],
          },
        }
      }
      return { ok: true as const, value: { status: 'ok' as const, actions: [] } }
    })
    const runRecoveryCheck = vi.fn(async () => ({
      ok: true as const,
      value: confirmed
        ? { status: 'checked' as const, empty: false }
        : { status: 'cancelled' as const },
    }))

    const remotes: SessionRemotes = {
      $stream: <Item,>(options: RemoteStreamOptions<Item>) => new RemoteStream(AVAILABLE_CONNECTION, options),
      commands: { execute: vi.fn(async () => ({ ok: true as const, value: undefined })) },
      subagents: {
        prompt: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const, messageId: MessageId('sub-1') } })),
        interruptByParent: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } })),
      },
      session: {
        list: vi.fn(async () => ({ ok: true as const, value: { items: [...listItems] } })),
        search: vi.fn(async () => ({ ok: true as const, value: { items: [], hasMore: false } })),
        create: vi.fn(async () => ({ ok: true as const, value: { sessionId: sid('created') } })),
        fork: vi.fn(async () => ({ ok: true as const, value: { sessionId: sid('forked') } })),
        rename: vi.fn(async () => ({ ok: true as const, value: { title: 't', seq: 1 } })),
        prompt: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } })),
        updateQueue: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } })),
        cancel: vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } })),
        attachment: vi.fn(async () => ({ ok: true as const, value: { attachment: {} as never, data: '' } })),
        projections: vi.fn(async () => ({ ok: true as const, value: null })),
        page: vi.fn(async () => ({ ok: true as const, value: { records: [], hasMore: false } })),
        follow: vi.fn((req: { address: { kind: string; sessionId?: SessionId } }, signal?: AbortSignal) => {
          if (req.address.sessionId === recordedRoId) {
            return streamHandle((async function* (): AsyncGenerator<SessionFollowFrame> {
              // Hold the cold wire header until after the component has already mounted in loading/blank state!
              await followGate.promise
              yield {
                type: 'snapshot',
                header: {
                  version: SESSION_FORMAT_VERSION,
                  id: recordedRoId,
                  createdAt: 1_700_000_000_000,
                  isSeeded: false,
                  readOnly: true,
                  displayTitle: '备忘录',
                },
                records: [
                  { type: 'event', event: { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } } },
                ],
                hasMore: false,
                cursor: 0,
                projections: { asOfSeq: 0, values: {} },
                assistantStream: { revision: 0 },
              }
            })())
          }
          return streamHandle((async function* (): AsyncGenerator<SessionFollowFrame> {
            yield {
              type: 'snapshot',
              header: {
                version: SESSION_FORMAT_VERSION,
                id: ordinaryId,
                createdAt: 1_700_000_000_000,
                isSeeded: false,
                cwd: '/tmp/ordinary-project',
              },
              records: [{ type: 'event', event: { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } } }],
              hasMore: false,
              cursor: 0,
              projections: { asOfSeq: 0, values: {} },
              assistantStream: { revision: 0 },
            }
            await new Promise<void>((resolve) => {
              if (signal?.aborted) { resolve(); return }
              signal?.addEventListener('abort', () => { resolve() }, { once: true })
            })
          })())
        }),
        control: vi.fn(() => streamHandle((async function* () {})())),
        readRecoveryActions,
        runRecoveryCheck,
      } as never,
    }

    const ctx = new Context()
    let sessions!: ClientSessions
    const clientFiber = ctx.plugin((child) => {
      sessions = new ClientSessions(child, remotes)
    })
    await clientFiber.await()
    sessions.handleConnected()
    await waitFor(() => { expect(sessions.list.getSnapshot().phase).toBe('ready') })

    // Seed ordinary draft before opening the delayed recorded cold read-only session.
    localStorage.setItem(`dsh.conversation.${ordinaryId}`, JSON.stringify({
      draft: { text: 'Preserved ordinary draft', references: [] },
      view: null,
      viewRequest: null,
    }))

    const ordinaryRef = sessions.retain(ordinaryId, { source: 'mainView' })
    await ordinaryRef.ready
    // Retain the recorded cold read-only session directly (not yet in list, wire header delayed).
    const roRef = sessions.retainAgentScope(recordedRoId)
    const openPromise = (roRef.binding.session as Session).open()

    const workspacesStore = createSnapshotStore<WorkspaceSnapshot>({
      items: [],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      state: 'idle',
      phase: 'ready',
      error: null,
    })
    const statusStore = createSnapshotStore<SessionStatusSnapshot>(new Map())
    const storeHandle = createConversationStore().create()
    const selectWorkspace = vi.fn(async () => undefined)
    const composerBarRenders = vi.fn()

    // Stable mounted route: never recreates inner component functions across state changes.
    function StableConversation({ activeRef }: { activeRef: typeof roRef }) {
      const currentId = activeRef.sessionId
      const useSession = bindSnapshotSelector<SessionSnapshot>(activeRef.binding.session)
      const useSessions = bindSnapshotSelector<SessionListState>(sessions.list)
      const useWorkspaces = bindSnapshotSelector(workspacesStore)
      const useSessionStatus = bindSnapshotSelector(statusStore)
      const useConversation = <S,>(sel: (s: typeof EMPTY_CONVERSATION_SNAPSHOT) => S) => sel(EMPTY_CONVERSATION_SNAPSHOT)
      const useInput = <S,>(sel: (s: { draft: string; draftRev: number; phase: 'idle'; attachmentIds: readonly [] }) => S) =>
        sel({ draft: '', draftRev: 0, phase: 'idle', attachmentIds: [] })
      const useStore = bindSnapshotSelector(storeHandle)

      const standard = {
        sessionId: currentId,
        useSession,
        useSessions,
        useSessionStatus,
        useSessionRetainInfo: () => undefined,
        useWorkspaces,
        usePanelInfo,
        useResource,
        useConversation,
        useInput,
      }

      const renderSessionHeaderSlot: ConversationSessionHeaderSlotProps['renderSlot'] = (slotName) => {
        if (slotName === 'conversation.session.header.utilities') {
          return <button type="button" data-testid="export-action">Export</button>
        }
        return null
      }

      const renderHeaderSlot: ConversationHeaderProps['renderSlot'] = (slotName, owner) => {
        if (slotName === 'conversation.session.header') {
          const hideChrome = Reflect.get(owner, 'hideChrome') === true
          return createElement(ConversationSessionHeader as ComponentType<Record<string, unknown>>, {
            ...standard,
            hideChrome,
            useConversationViews: (sel: (s: readonly { id: string; label: string }[]) => unknown) => sel([{ id: 'chat', label: 'Chat' }]),
            useStore,
            actions: storeHandle.actions,
            useEntryPins: (sel: (s: readonly string[]) => unknown) => sel([]),
            setPinned: vi.fn(),
            open: vi.fn(),
            selectView: vi.fn(),
            renderSlot: renderSessionHeaderSlot,
            t: tZh,
          })
        }
        return null
      }

      const renderContentSlot: ConversationContentProps['renderSlot'] = (slotName) => {
        if (slotName === 'conversation.composer.bar') {
          composerBarRenders(currentId)
          const saved = readConversationDraft(currentId)
          return <textarea aria-label="composer-input" readOnly value={saved.text} />
        }
        if (slotName === 'conversation.session') {
          return createElement(DefaultConversationViews as ComponentType<Record<string, unknown>>, {
            ...standard,
            useConversationViews: (sel: (s: readonly { id: string; label: string }[]) => unknown) => sel([{ id: 'chat', label: 'Chat' }]),
            useInspectCall: (sel: (s: undefined) => unknown) => sel(undefined),
            useStore,
            actions: storeHandle.actions,
            inputActions: { persistDraft: vi.fn() },
            bindDraftPersistence: () => () => {},
            openView: vi.fn(),
            renderSlot: (viewSlot: string) => (viewSlot === 'conversation.view'
              ? <div data-testid="recorded-transcript">Transcript {currentId}</div>
              : null),
          })
        }
        return null
      }

      return createElement(ConversationMainPanel as ComponentType<Record<string, unknown>>, {
        ...standard,
        renderSlot: (slotName: string) => (slotName === 'conversation.header'
          ? createElement(ConversationHeader as ComponentType<Record<string, unknown>>, {
            ...standard,
            renderSlot: renderHeaderSlot,
          })
          : null),
        renderFactorySlot: (_name: string, rawInput: Record<string, unknown>) =>
          createElement(ConversationContent as ComponentType<Record<string, unknown>>, {
            ...standard,
            variant: rawInput.variant,
            phase: rawInput.phase,
            hero: rawInput.hero,
            selectWorkspace,
            readRecoveryActions: sessions.readRecoveryActions,
            runRecoveryCheck: sessions.runRecoveryCheck,
            useComposerBlock: (sel: (s: undefined) => unknown) => sel(undefined),
            useAskDataGateOccupied: (sel: (s: boolean) => unknown) => sel(false),
            useCommerceGateOccupied: (sel: (s: boolean) => unknown) => sel(false),
            useFactorySlot: (slot: string, fallback: unknown) => {
              if (slot === 'views') return () => renderContentSlot('conversation.session', {})
              return fallback
            },
            renderSlot: renderContentSlot,
            renderSlotChain: (_slot: string, _owner: unknown, opts?: { fallback?: unknown }) => opts?.fallback ?? null,
            t: tZh,
          }),
      })
    }

    // 1. Mount while cold wire header has NOT yet arrived (loading + blank, no list row).
    const view = render(<StableConversation activeRef={roRef} />)
    expect(roRef.binding.session.getSnapshot().readOnly).toBeUndefined()

    // 2. Release the delayed V4 cold wire header -> transitions SAME mounted components without hook-order crash!
    await act(async () => {
      followGate.resolve(undefined)
      await openPromise
    })
    await waitFor(() => { expect(screen.getByText('备忘录')).toBeTruthy() })
    expect(screen.getByTestId('recorded-transcript').textContent).toContain(recordedRoId)
    expect(screen.getByTestId('export-action')).toBeTruthy()
    expect(screen.queryByLabelText('composer-input')).toBeNull()
    expect(selectWorkspace).not.toHaveBeenCalled()

    // 3. Recovery card loads and runs a confirmed check, then a cancelled check cleanly.
    const checkBtn = await screen.findByRole('button', { name: zh['recovery.check'] })
    fireEvent.click(checkBtn)
    await waitFor(() => { expect(screen.getByText(zh['recovery.result.filled'])).toBeTruthy() })
    confirmed = false
    fireEvent.click(screen.getByRole('button', { name: zh['recovery.check'] }))
    await waitFor(() => { expect(screen.getByText(zh['recovery.result.cancelled'])).toBeTruthy() })

    // 4. Pre-opened sidebar invalidation commits a zero-edit run without reconnect and bumps historyRevision.
    listItems = [
      ...listItems,
      {
        sessionId: zeroEditRoId,
        updatedAt: 200,
        agentAvailable: false,
        running: false,
        blank: false,
        readOnly: true,
        displayTitle: '计算器',
      },
    ]
    act(() => { sessions.handleHistoryInvalidated() })
    await waitFor(() => { expect(sessions.list.getSnapshot().byId[zeroEditRoId]?.displayTitle).toBe('计算器') })

    // 5. Switch back to ordinary session -> writable composer & preserved draft intact.
    view.rerender(<StableConversation activeRef={ordinaryRef} />)
    expect(screen.getByLabelText('composer-input')).toHaveProperty('value', 'Preserved ordinary draft')
    expect(screen.queryByText(zh['readOnly.title'])).toBeNull()

    ordinaryRef.release()
    roRef.release()
    await clientFiber.dispose()
  })
})

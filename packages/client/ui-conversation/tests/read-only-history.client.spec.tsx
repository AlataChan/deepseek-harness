// @vitest-environment jsdom
/**
 * Mounted jsdom regression tests for read-only history in ui-conversation:
 * - State transition: ordinary session with draft -> read-only session (cached listing & cold wire header)
 *   -> reconnect -> switch back to ordinary session with draft preserved
 * - Positive control: ordinary session with omitted cwd stays ordinary/writable
 * - Header preserves title & export slot while composer/model/workspace controls are suppressed
 * - ReadOnlyRecoveryCard: hidden when unavailable/empty, localizes all 6 outcomes, gates button strictly
 *   on unresolved + recoveryEligible, and localizes every runRecoveryCheck outcome
 * - Stop shortcut & InputHub refuse mutations on read-only sessions
 */

import { createElement, type ComponentType } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import type { SessionListState, SessionSnapshot, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  SessionReadRecoveryActionsValue,
  SessionRecoveryActionItem,
  SessionRunRecoveryCheckValue,
} from '@deepseek-ai/dsh-api-session-controller/types'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector, makeTranslate, sessionSnapshot as sessionFixture } from '@deepseek-ai/dsh-client-test-runtime'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { EMPTY_CONVERSATION_SNAPSHOT } from '../src/client/contract/snapshot.ts'
import { createConversationStore, readConversationDraft } from '../src/client/stores.ts'
import { InputHub } from '../src/client/input/hub.ts'
import { en, zh } from '../src/client/locales.ts'
import { ConversationMainPanel } from '../src/client/skeleton/ConversationMainPanel.tsx'
import { ConversationHeader } from '../src/client/skeleton/ConversationHeader.tsx'
import { ConversationSessionHeader } from '../src/client/skeleton/ConversationSession.tsx'
import { DefaultConversationViews } from '../src/client/skeleton/DefaultConversationViews.tsx'
import { ConversationContent } from '../src/client/skeleton/ConversationContent.tsx'
import { ReadOnlyRecoveryCard } from '../src/client/skeleton/ReadOnlyRecoveryCard.tsx'
import { installStopShortcut } from '../src/client/stop-shortcut.ts'
import type { Shortcuts } from '@deepseek-ai/dsh-client-shortcuts/client'
import type {
  ConversationContentProps,
  ConversationHeaderProps,
  ConversationSessionHeaderSlotProps,
} from '../src/client/contract/slots.ts'

const sid = (id: string): SessionId => id as SessionId
const tZh = makeTranslate(zh, commonZh)
const tEn = makeTranslate(en, commonEn)

const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined })) as GlobalStandardProps['useResource']
const usePanelInfo: GlobalStandardProps['usePanelInfo'] = selector => selector({ activePanelId: null })

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('ResizeObserver', ResizeObserverStub)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function makeSummary(id: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: sid(id),
    displayTitle: id,
    running: false,
    blank: false,
    updatedAt: 100,
    retainedBy: {},
    ...extra,
  }
}

describe('ui-conversation read-only history mounted transitions', () => {
  it('suppresses writable composer & workspace requests on read-only history, keeps header/title/export, and preserves ordinary draft on switch back', async () => {
    const ordinaryId = sid('ordinary-a')
    const readOnlyId = sid('assist-ro')
    const ordinaryNoCwdId = sid('ordinary-nocwd')

    const sessionsStore = createSnapshotStore<SessionListState>({
      ids: [ordinaryId, readOnlyId, ordinaryNoCwdId],
      byId: {
        [ordinaryId]: makeSummary('ordinary-a', { title: 'Ordinary A', displayTitle: 'Ordinary A', cwd: '/proj/a', retainedBy: { mainView: 1 } }),
        // Cold link case: list row does not yet carry readOnly or displayTitle; wire header provides them.
        [readOnlyId]: makeSummary('assist-ro', { blank: true }),
        [ordinaryNoCwdId]: makeSummary('ordinary-nocwd', { title: 'No CWD Ordinary', displayTitle: 'No CWD Ordinary' }),
      },
      phase: 'ready',
      projectionsBySession: {},
    })
    const workspacesStore = createSnapshotStore<WorkspaceSnapshot>({
      items: [],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      state: 'idle',
      phase: 'ready',
      error: null,
    })
    const statusStore = createSnapshotStore<SessionStatusSnapshot>(new Map())
    const sessionSnapshots = new Map<SessionId, ReturnType<typeof createSnapshotStore<SessionSnapshot>>>([
      [ordinaryId, createSnapshotStore({ ...sessionFixture(ordinaryId), openState: 'open', blank: false })],
      [readOnlyId, createSnapshotStore({
        ...sessionFixture(readOnlyId),
        openState: 'open',
        blank: false,
        readOnly: true,
        displayTitle: 'Training App',
      })],
      [ordinaryNoCwdId, createSnapshotStore({ ...sessionFixture(ordinaryNoCwdId), openState: 'open', blank: false })],
    ])

    const storeHandle = createConversationStore().create()
    localStorage.setItem(`dsh.conversation.${ordinaryId}`, JSON.stringify({
      draft: { text: 'My preserved draft', references: [] },
      view: null,
      viewRequest: null,
    }))
    const bindDraftPersistence = vi.fn(() => () => {})

    const selectWorkspace = vi.fn(async () => undefined)
    const composerBarRenders = vi.fn()
    const exportSlotRenders = vi.fn()
    const readRecoveryActions = vi.fn(async (): Promise<RemoteResult<SessionReadRecoveryActionsValue>> => ({
      ok: true,
      value: { status: 'unavailable' },
    }))

    function Harness({ currentId }: { currentId: SessionId }) {
      const currentSessionStore = sessionSnapshots.get(currentId)!
      const useSession = bindSnapshotSelector(currentSessionStore)
      const useSessions = bindSnapshotSelector(sessionsStore)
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
          exportSlotRenders(currentId)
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
            bindDraftPersistence,
            openView: vi.fn(),
            renderSlot: (viewSlot: string) => (viewSlot === 'conversation.view'
              ? <div data-testid="transcript-view">Transcript for {currentId}</div>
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
            readRecoveryActions,
            useComposerBlock: (sel: (s: undefined) => unknown) => sel(undefined),
            useAskDataGateOccupied: (sel: (s: boolean) => unknown) => sel(false),
            useCommerceGateOccupied: (sel: (s: boolean) => unknown) => sel(false),
            useFactorySlot: (slot: string, fallback: unknown) => {
              if (slot === 'views') {
                return () => renderContentSlot('conversation.session', {})
              }
              return fallback
            },
            renderSlot: renderContentSlot,
            renderSlotChain: (_slot: string, _owner: unknown, opts?: { fallback?: unknown }) => opts?.fallback ?? null,
            t: tZh,
          }),
      })
    }

    // 1. Start on ordinary session A: writable composer and draft present.
    const view = render(<Harness currentId={ordinaryId} />)
    expect(screen.getByLabelText('composer-input')).toHaveProperty('value', 'My preserved draft')
    expect(screen.getByTestId('transcript-view').textContent).toContain(ordinaryId)
    expect(screen.queryByRole('status')).toBeNull()

    // 2. Switch to read-only session B (cold wire header readOnly + displayTitle, even when list had blank: true).
    composerBarRenders.mockClear()
    view.rerender(<Harness currentId={readOnlyId} />)
    await waitFor(() => { expect(readRecoveryActions).toHaveBeenCalledWith({ kind: 'session', sessionId: readOnlyId }, expect.any(AbortSignal)) })
    expect(screen.queryByLabelText('composer-input')).toBeNull()
    expect(composerBarRenders).not.toHaveBeenCalled()
    expect(selectWorkspace).not.toHaveBeenCalled()
    expect(screen.getByTestId('transcript-view').textContent).toContain(readOnlyId)
    expect(screen.getByTestId('export-action')).toBeTruthy()
    expect(screen.getByRole('status').textContent).toContain(zh['readOnly.title'])
    expect(screen.getByRole('status').textContent).toContain(zh['readOnly.body'])
    // Unavailable Recovery service renders zero recovery buttons or sections.
    expect(screen.queryByRole('button', { name: zh['recovery.check'] })).toBeNull()
    expect(document.querySelector('[data-readonly-recovery]')).toBeNull()

    // 3. Simulated reconnect / list hydration updates list row with displayTitle: remains strictly read-only.
    act(() => {
      sessionsStore.set({
        ...sessionsStore.getSnapshot(),
        byId: {
          ...sessionsStore.getSnapshot().byId,
          [readOnlyId]: makeSummary('assist-ro', { readOnly: true, displayTitle: 'Training App', blank: false }),
        },
      })
    })
    expect(screen.getByText('Training App')).toBeTruthy()
    expect(screen.queryByLabelText('composer-input')).toBeNull()

    // 4. Switch back to ordinary session A: writable composer & draft fully preserved.
    view.rerender(<Harness currentId={ordinaryId} />)
    expect(screen.getByLabelText('composer-input')).toHaveProperty('value', 'My preserved draft')
    expect(screen.queryByText(zh['readOnly.title'])).toBeNull()

    // 5. Positive control: ordinary session with omitted cwd STILL gets writable composer (no cwd heuristic).
    view.rerender(<Harness currentId={ordinaryNoCwdId} />)
    expect(screen.getByLabelText('composer-input')).toBeTruthy()
    expect(screen.queryByText(zh['readOnly.title'])).toBeNull()
  })

  it('localizes all 6 Recovery action outcomes, gates button strictly on unresolved + recoveryEligible, and reports all check outcomes', async () => {
    const roId = sid('assist-recovery')
    const actions: readonly SessionRecoveryActionItem[] = [
      { sessionId: roId, actionId: 'a1', fieldLabel: 'Department', outcome: 'verified', recoveryEligible: false },
      { sessionId: roId, actionId: 'a2', fieldLabel: 'Contact', outcome: 'verified-cancelled', recoveryEligible: false },
      { sessionId: roId, actionId: 'a3', fieldLabel: 'Summary', outcome: 'verified-unavailable', recoveryEligible: false },
      { sessionId: roId, actionId: 'a4', fieldLabel: 'Draft', outcome: 'not-submitted', recoveryEligible: false },
      { sessionId: roId, actionId: 'a4b', fieldLabel: 'Submit Button', outcome: 'requires-user-click', recoveryEligible: false },
      { sessionId: roId, actionId: 'a5', fieldLabel: 'Notes', outcome: 'rejected', recoveryEligible: false },
      { sessionId: roId, actionId: 'a6', fieldLabel: 'Ineligible Field', outcome: 'unresolved', recoveryEligible: false },
      { sessionId: roId, actionId: 'a7', fieldLabel: 'Eligible Empty', outcome: 'unresolved', recoveryEligible: true },
      { sessionId: roId, actionId: 'a8', fieldLabel: 'Eligible Filled', outcome: 'unresolved', recoveryEligible: true },
      { sessionId: roId, actionId: 'a9', fieldLabel: 'Eligible Manual', outcome: 'unresolved', recoveryEligible: true },
      { sessionId: roId, actionId: 'a10', fieldLabel: 'Eligible Cancel', outcome: 'unresolved', recoveryEligible: true },
      { sessionId: roId, actionId: 'a11', fieldLabel: 'Eligible Unavail', outcome: 'unresolved', recoveryEligible: true },
    ]
    const readRecoveryActions = vi.fn(async (): Promise<RemoteResult<SessionReadRecoveryActionsValue>> => ({
      ok: true,
      value: { status: 'ok', actions },
    }))
    const runRecoveryCheck = vi.fn(async (req: { actionId: string }): Promise<RemoteResult<SessionRunRecoveryCheckValue>> => {
      if (req.actionId === 'a7') return { ok: true, value: { status: 'checked', empty: true } }
      if (req.actionId === 'a8') return { ok: true, value: { status: 'checked', empty: false } }
      if (req.actionId === 'a9') return { ok: true, value: { status: 'manual-inspection' } }
      if (req.actionId === 'a10') return { ok: true, value: { status: 'cancelled' } }
      return { ok: true, value: { status: 'unavailable' } }
    })

    render(
      <ReadOnlyRecoveryCard
        sessionId={roId}
        readRecoveryActions={readRecoveryActions}
        runRecoveryCheck={runRecoveryCheck}
        t={tEn}
      />,
    )

    await waitFor(() => { expect(screen.getByText('Department')).toBeTruthy() })
    expect(screen.getByText(en['recovery.outcome.verified'])).toBeTruthy()
    expect(screen.getByText(en['recovery.outcome.verifiedCancelled'])).toBeTruthy()
    expect(screen.getByText(en['recovery.outcome.verifiedUnavailable'])).toBeTruthy()
    expect(screen.getByText(en['recovery.outcome.notSubmitted'])).toBeTruthy()
    expect(screen.getByText(en['recovery.outcome.requiresUserClick'])).toBeTruthy()
    expect(screen.getByText(en['recovery.outcome.rejected'])).toBeTruthy()

    // Only the 5 eligible unresolved rows (a7..a11) have a Recovery check button — never a1..a6!
    const buttons = screen.getAllByRole('button', { name: en['recovery.check'] })
    expect(buttons).toHaveLength(5)

    fireEvent.click(buttons[0]!)
    await waitFor(() => { expect(screen.getByText(en['recovery.result.empty'])).toBeTruthy() })
    fireEvent.click(buttons[1]!)
    await waitFor(() => { expect(screen.getByText(en['recovery.result.filled'])).toBeTruthy() })
    fireEvent.click(buttons[2]!)
    await waitFor(() => { expect(screen.getByText(en['recovery.result.manualInspection'])).toBeTruthy() })
    fireEvent.click(buttons[3]!)
    await waitFor(() => { expect(screen.getByText(en['recovery.result.cancelled'])).toBeTruthy() })
    fireEvent.click(buttons[4]!)
    await waitFor(() => { expect(screen.getByText(en['recovery.result.unavailable'])).toBeTruthy() })

    expect(runRecoveryCheck).toHaveBeenCalledTimes(5)
  })

  it('blocks double-Escape stop shortcut and InputHub draft/send mutations on read-only sessions', () => {
    const roId = sid('ro-shortcut')
    let fixedListener: Parameters<Shortcuts['observeFixedInput']>[0] | undefined
    const shortcuts = {
      stopSequenceMs: 500,
      observeFixedInput: (callback: NonNullable<typeof fixedListener>) => {
        fixedListener = callback
        return () => { fixedListener = undefined }
      },
    } as Shortcuts
    const list = createSnapshotStore<SessionListState>({
      ids: [roId],
      byId: { [roId]: makeSummary('ro-shortcut', { readOnly: true, running: true, retainedBy: { mainView: 1 } }) },
      phase: 'ready',
      projectionsBySession: {},
    })
    const snap = createSnapshotStore({ ...sessionFixture(roId), running: true, readOnly: true })
    const openTurn = createSnapshotStore<number | undefined>(1)
    const status = createSnapshotStore<SessionStatusSnapshot>(new Map())
    const cancel = vi.fn()
    const binding = {
      sessionId: roId,
      session: {
        ...snap,
        sessionId: roId,
        projections: { faceOf: () => createSnapshotStore(undefined) },
      },
      ctx: new Context(),
    }

    const dispose = installStopShortcut(
      shortcuts,
      { list, binding: (id: SessionId) => id === roId ? binding : undefined } as never,
      () => openTurn,
      { sessionStatus: status } as never,
      cancel,
    )

    const root = document.createElement('div')
    root.dataset.conversationSession = roId
    const region = document.createElement('div')
    region.dataset.conversationRegion = 'chat'
    root.appendChild(region)
    document.body.appendChild(root)

    for (let i = 0; i < 2; i++) {
      fixedListener?.({
        type: 'keydown',
        gesture: {
          code: 'Escape', control: false, alt: false, shift: false, meta: false,
          repeat: false, composing: false, defaultPrevented: false,
        },
        context: { region: 'page', modal: null, target: region },
        consume: vi.fn(),
      })
    }
    expect(cancel).not.toHaveBeenCalled()
    dispose()
    root.remove()

    // InputHub refuses draft initialization on a read-only session.
    const ctx = new Context()
    ctx.provide('sessions', {
      list,
      binding: (id: SessionId) => id === roId ? binding : undefined,
      sessionOf: () => undefined,
    } as never)
    const hub = new InputHub(ctx, tZh)
    expect(hub.requestDraftInitialization(binding as never, { prompt: 'blocked text' })).toBe('blocked')
  })

  it('keeps hook order on stable mounted DefaultConversationViews across delayed cold wire header and handles ReadOnlyRecoveryCard refreshKey eligibility changes', async () => {
    const id = sid('cold-delayed')
    const sess = createSnapshotStore<SessionSnapshot>({
      ...sessionFixture(id),
      openState: 'loading',
      blank: true,
    })
    const list = createSnapshotStore<SessionListState>({
      ids: [],
      byId: {},
      phase: 'pending',
      projectionsBySession: {},
    })
    const store = createConversationStore().create()
    const bindDraftPersistence = vi.fn(() => () => {})

    render(createElement(DefaultConversationViews as ComponentType<Record<string, unknown>>, {
      sessionId: id,
      useSession: bindSnapshotSelector(sess),
      useSessions: bindSnapshotSelector(list),
      useConversation: bindSnapshotSelector(createSnapshotStore(EMPTY_CONVERSATION_SNAPSHOT)),
      useConversationViews: (sel: (s: readonly { id: string; label: string }[]) => unknown) => sel([{ id: 'chat', label: 'Chat' }]),
      useInspectCall: (sel: (s: undefined) => unknown) => sel(undefined),
      useStore: bindSnapshotSelector(store),
      actions: store.actions,
      inputActions: { persistDraft: vi.fn() },
      bindDraftPersistence,
      openView: vi.fn(),
      renderSlot: () => <div>Delayed Transcript</div>,
    }))

    // Delayed cold wire header flips blank -> false, readOnly -> true on the SAME mounted instance.
    act(() => {
      sess.set({
        ...sess.getSnapshot(),
        openState: 'open',
        blank: false,
        readOnly: true,
        displayTitle: 'Notes',
      })
    })
    expect(screen.getByText('Delayed Transcript')).toBeTruthy()
    cleanup()

    // ReadOnlyRecoveryCard invalidates on refreshKey (even same-count), keeps eligible check alive,
    // and cancels/clears busy + prunes stale result when eligibility is lost.
    const d1 = Promise.withResolvers<RemoteResult<SessionRunRecoveryCheckValue>>()
    let actions: readonly SessionRecoveryActionItem[] = [
      { sessionId: id, actionId: 'act-1', fieldLabel: 'Title', outcome: 'unresolved', recoveryEligible: true },
    ]
    const read = vi.fn(async (): Promise<RemoteResult<SessionReadRecoveryActionsValue>> => ({
      ok: true,
      value: { status: 'ok', actions },
    }))
    const run = vi.fn((_req: { sessionId: SessionId; actionId: string }, _signal?: AbortSignal) => d1.promise)

    const card = render(
      <ReadOnlyRecoveryCard sessionId={id} refreshKey="1" readRecoveryActions={read} runRecoveryCheck={run} t={tEn} />,
    )
    fireEvent.click(await screen.findByRole('button', { name: en['recovery.check'] }))

    // Same-count refresh where action stays eligible keeps the in-flight check running.
    card.rerender(
      <ReadOnlyRecoveryCard sessionId={id} refreshKey="2" readRecoveryActions={read} runRecoveryCheck={run} t={tEn} />,
    )
    await waitFor(() => { expect(read).toHaveBeenCalledTimes(2) })
    expect(run.mock.calls[0]?.[1]?.aborted).toBe(false)

    // Complete check -> result visible.
    d1.resolve({ ok: true, value: { status: 'checked', empty: false } })
    await waitFor(() => { expect(screen.getByText(en['recovery.result.filled'])).toBeTruthy() })

    // Next refresh flips action to verified (ineligible) -> prunes stale check result and hides button.
    actions = [
      { sessionId: id, actionId: 'act-1', fieldLabel: 'Title', outcome: 'verified', recoveryEligible: false },
    ]
    card.rerender(
      <ReadOnlyRecoveryCard sessionId={id} refreshKey="3" readRecoveryActions={read} runRecoveryCheck={run} t={tEn} />,
    )
    await waitFor(() => { expect(screen.getByText(en['recovery.outcome.verified'])).toBeTruthy() })
    expect(screen.queryByText(en['recovery.result.filled'])).toBeNull()
    expect(screen.queryByRole('button', { name: en['recovery.check'] })).toBeNull()
  })
})

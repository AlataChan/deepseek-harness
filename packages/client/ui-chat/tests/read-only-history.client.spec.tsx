// @vitest-environment jsdom
/**
 * Mounted jsdom regression tests for ui-chat read-only history:
 * - TurnTailNodeView hides branch/fork button when readOnly is true (from listing or cold wire header)
 * - Copy button remains available on read-only history
 * - Ordinary sessions (including omitted cwd) retain branch/fork button
 * - ui-chat apply guards forkAt, openFile, and openSkill on read-only sessions
 */

import { createElement, type ComponentType } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import type { SessionListState, SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  bindSnapshotSelector,
  makeTranslate,
  sessionSnapshot as sessionFixture,
  SlotTestRuntime,
  stubConfigForm,
} from '@deepseek-ai/dsh-client-test-runtime'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { apply as applyConversation, inject as injectConversation } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { CHAT_SETTINGS_NAMESPACE, type ChatSettings } from '../src/chat-settings.ts'
import { apply as applyChat, inject as injectChat } from '../src/client/apply.ts'
import type { ChatViewInjected } from '../src/client/contract/slots.ts'
import { en } from '../src/client/locale.ts'
import { TurnTailNodeView } from '../src/client/chat/TurnTailNodeView.tsx'
import { EMPTY_CHAT_SNAPSHOT } from '../src/client/contract/snapshot.ts'

afterEach(cleanup)

const sid = (id: string): SessionId => id as SessionId
const t = makeTranslate(en, commonEn)

function makeTurnTailNode() {
  return {
    key: 'turn-tail:1',
    kind: 'turn-tail' as const,
    anchorSeq: 2,
    location: {
      kind: 'turn' as const,
      turn: { turn: 1, status: 'closed' as const, start: { seq: 0, time: 1000 }, end: { seq: 2, time: 1200 } },
    },
    data: {
      turn: 1,
      seq: 2,
      branchUnavailable: false,
      closing: {
        time: 1200,
        blocks: [{ kind: 'text' as const, text: 'Completed assistant answer' }],
        finalNode: { seq: 1, messageId: 'm1' },
      },
    },
  }
}

function renderTurnTail(options: {
  sessionId: SessionId
  sessionSnapshot: SessionSnapshot
  listState: SessionListState
}) {
  const forkAt = vi.fn()
  const openFile = vi.fn()
  const turnTailView: object = TurnTailNodeView
  return {
    forkAt,
    ...render(createElement(turnTailView as ComponentType<Record<string, unknown>>, {
      sessionId: options.sessionId,
      node: makeTurnTailNode(),
      openFile,
      forkAt,
      renderSlot: () => null,
      t,
      useSession: (sel: (s: SessionSnapshot) => unknown) => sel(options.sessionSnapshot),
      useSessions: (sel: (s: SessionListState) => unknown) => sel(options.listState),
      useChat: (sel: (s: typeof EMPTY_CHAT_SNAPSHOT) => unknown) => sel(EMPTY_CHAT_SNAPSHOT),
      usePerformanceUsage: (sel: (s: 'compact' | 'detailed') => unknown) => sel('compact'),
    })),
  }
}

describe('ui-chat read-only history presentation', () => {
  it('hides branch/fork button when readOnly comes from cold wire header while keeping copy action', () => {
    const id = sid('assist-ro-cold')
    renderTurnTail({
      sessionId: id,
      sessionSnapshot: { ...sessionFixture(id), readOnly: true, openState: 'open', blank: false },
      listState: { ids: [], byId: {}, phase: 'ready', projectionsBySession: {} },
    })

    expect(screen.getByRole('button', { name: commonEn.copy })).toBeTruthy()
    expect(screen.queryByRole('button', { name: en['message.branch'] })).toBeNull()
  })

  it('hides branch/fork button when readOnly comes from cached listing', () => {
    const id = sid('assist-ro-listed')
    renderTurnTail({
      sessionId: id,
      sessionSnapshot: { ...sessionFixture(id), openState: 'open', blank: false },
      listState: {
        ids: [id],
        byId: {
          [id]: { id, displayTitle: 'Training', readOnly: true, running: false, blank: false, updatedAt: 1, retainedBy: { mainView: 1 } },
        },
        phase: 'ready',
        projectionsBySession: {},
      },
    })

    expect(screen.getByRole('button', { name: commonEn.copy })).toBeTruthy()
    expect(screen.queryByRole('button', { name: en['message.branch'] })).toBeNull()
  })

  it('retains branch/fork button for ordinary sessions including those with omitted cwd', () => {
    const id = sid('ordinary-no-cwd')
    renderTurnTail({
      sessionId: id,
      sessionSnapshot: { ...sessionFixture(id), openState: 'open', blank: false },
      listState: {
        ids: [id],
        byId: {
          [id]: { id, displayTitle: 'Ordinary', running: false, blank: false, updatedAt: 1, retainedBy: { mainView: 1 } },
        },
        phase: 'ready',
        projectionsBySession: {},
      },
    })

    expect(screen.getByRole('button', { name: en['message.branch'] })).toBeTruthy()
  })

  it('guards openFile, openSkill, and forkAt in ui-chat apply on read-only sessions', async () => {
    const runtime = await SlotTestRuntime.create()
    try {
      const chatSettings = stubConfigForm<ChatSettings>()
      runtime.ctx.provide('configForms', {
        developerTools: { enabled: createSnapshotStore(false) },
        get: (id: string) => id === CHAT_SETTINGS_NAMESPACE ? chatSettings.scope : stubConfigForm().scope,
      } as never)
      runtime.ctx.provide('layout', { closeRightbar: vi.fn(), openRightbar: vi.fn() } as never)
      const sidebarRight = { openResource: vi.fn(), openTab: vi.fn() }
      runtime.ctx.provide('sidebarRight', sidebarRight as never)
      runtime.ctx.provide('sidebarRightTabs', { get: () => undefined, subscribe: () => () => {} } as never)
      const openReference = vi.fn()
      runtime.ctx.provide('inputTriggers', { sessionOf: () => ({ openReference }) } as never)
      const openSession = vi.fn()
      runtime.ctx.provide('uiWorkspace', { openSession } as never)
      runtime.remote.provideNamespaces({
        session: {
          openWorkspacePath: vi.fn(async () => ({ ok: true as const, value: { opened: true as const } })),
        },
      })
      const locale = new LocaleRuntime(runtime.ctx)
      runtime.ctx.provide('locale', locale)
      runtime.slots.installLocale(locale)
      runtime.ctx.provide('resources', { register: vi.fn(() => () => {}) } as never)
      runtime.ctx.provide('shortcuts', { register: () => () => {}, catalog: createSnapshotStore([]) } as never)
      await runtime.root.declare({
        'main': { kind: 'keyed', scope: 'root' },
        'settings.general.item': { kind: 'list', scope: 'root' },
      }, () => null)

      await runtime.mount({ inject: [...injectConversation], apply: applyConversation })
      await runtime.mount({ inject: [...injectChat], apply: applyChat })

      const roId = sid('assist-apply-ro')
      await runtime.sessions.add({
        id: roId,
        summary: { readOnly: true, displayTitle: 'Training App', cwd: '/tmp/forbidden' },
        snapshot: { readOnly: true, openState: 'open', blank: false },
      })
      const ref = runtime.sessions.retain(roId)
      await ref.ready
      const forkSpy = vi.spyOn(runtime.sessions, 'fork')

      const chatEntry = runtime.slots.entries('conversation.view')[0]
      if (chatEntry?.inject === undefined) throw new Error('missing chat view inject')
      const injectedObj: object = chatEntry.inject(roId as never)
      const injected = injectedObj as ChatViewInjected

      await injected.openFile('secret.txt', { line: 3 })
      injected.openSkill('review')
      injected.forkAt(1)

      expect(sidebarRight.openResource).not.toHaveBeenCalled()
      expect(openReference).not.toHaveBeenCalled()
      expect(forkSpy).not.toHaveBeenCalled()
      expect(openSession).not.toHaveBeenCalled()

      ref.release()
    } finally {
      await runtime.dispose()
    }
  })

  it('preserves React hook order on TurnTailNodeView across delayed cold wire readOnly arrival and ordinary loading control', () => {
    const roId = sid('assist-delayed-tail')
    const sessionStore = createSnapshotStore<SessionSnapshot>({
      ...sessionFixture(roId),
      openState: 'loading',
      blank: true,
    })
    const listStore = createSnapshotStore<SessionListState>({
      ids: [],
      byId: {},
      phase: 'pending',
      projectionsBySession: {},
    })
    const turnTailView: object = TurnTailNodeView
    const useSession = bindSnapshotSelector(sessionStore)
    const useSessions = bindSnapshotSelector(listStore)
    render(createElement(turnTailView as ComponentType<Record<string, unknown>>, {
      sessionId: roId,
      node: makeTurnTailNode(),
      openFile: vi.fn(),
      forkAt: vi.fn(),
      renderSlot: () => null,
      t,
      useSession,
      useSessions,
      useChat: (sel: (s: typeof EMPTY_CHAT_SNAPSHOT) => unknown) => sel(EMPTY_CHAT_SNAPSHOT),
      usePerformanceUsage: (sel: (s: 'compact' | 'detailed') => unknown) => sel('compact'),
    }))

    // Before the cold wire header arrives, branch button is rendered (no premature heuristic).
    expect(screen.getByRole('button', { name: en['message.branch'] })).toBeTruthy()

    // Delayed cold wire header flips readOnly from false -> true on the SAME mounted component without hook-order crash.
    act(() => {
      sessionStore.set({
        ...sessionStore.getSnapshot(),
        openState: 'open',
        blank: false,
        readOnly: true,
        displayTitle: 'Notes',
      })
    })
    expect(screen.getByRole('button', { name: commonEn.copy })).toBeTruthy()
    expect(screen.queryByRole('button', { name: en['message.branch'] })).toBeNull()

    // Ordinary loading -> open control remains writable.
    cleanup()
    const ordId = sid('ordinary-delayed-tail')
    const ordStore = createSnapshotStore<SessionSnapshot>({
      ...sessionFixture(ordId),
      openState: 'loading',
      blank: true,
    })
    render(createElement(turnTailView as ComponentType<Record<string, unknown>>, {
      sessionId: ordId,
      node: makeTurnTailNode(),
      openFile: vi.fn(),
      forkAt: vi.fn(),
      renderSlot: () => null,
      t,
      useSession: bindSnapshotSelector(ordStore),
      useSessions,
      useChat: (sel: (s: typeof EMPTY_CHAT_SNAPSHOT) => unknown) => sel(EMPTY_CHAT_SNAPSHOT),
      usePerformanceUsage: (sel: (s: 'compact' | 'detailed') => unknown) => sel('compact'),
    }))
    act(() => {
      ordStore.set({ ...ordStore.getSnapshot(), openState: 'open', blank: false })
    })
    expect(screen.getByRole('button', { name: en['message.branch'] })).toBeTruthy()
  })
})

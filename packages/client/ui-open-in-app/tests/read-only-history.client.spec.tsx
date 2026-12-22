// @vitest-environment jsdom
/**
 * Mounted jsdom regression tests for ui-open-in-app read-only history guards:
 * - SessionOpenInAppAction returns null when readOnly is true (even if a malformed row carried cwd)
 * - workspace.openLocal shortcut blocks on read-only history without launching any external app
 * - Ordinary sessions with cwd retain the header open-in-app action and shortcut
 */
import { createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { ShortcutCommand } from '@deepseek-ai/dsh-client-shortcuts/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { LayoutController } from '@deepseek-ai/dsh-client-ui-layout/client'
import { createLayoutStore } from '@deepseek-ai/dsh-client-ui-layout/src/client/stores.ts'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { apply, inject } from '../src/client/index.ts'
import { en } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

const sid = (id: string): SessionId => id as SessionId

describe('ui-open-in-app read-only history', () => {
  it('suppresses header open-in-app action and workspace.openLocal shortcut on read-only history even with cwd', async () => {
    const fetchMock = vi.fn(async (input: string | URL) => new Response(
      String(input) === 'open-in-app/apps' ? JSON.stringify({ apps: ['finder'] }) : '{}',
      { status: 200, headers: { 'content-type': 'application/json' } },
    ))
    vi.stubGlobal('fetch', fetchMock)

    const ctx = new Context()
    await ctx.plugin(SlotRegistry).await()
    ctx.slots.register({
      name: 'root',
      children: {
        'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
        'sidebar.right.tab.files.actions': { kind: 'list', scope: 'session' },
        'sidebar.right.tab.document.actions': { kind: 'list', scope: 'session' },
        'sidebar.right.tab.document.unpreviewable': { kind: 'list', scope: 'session' },
        'deliverables.file.actions': { kind: 'list', scope: 'session' },
        'deliverables.review.file.actions': { kind: 'list', scope: 'session' },
      },
    } as never, () => null)

    const roId = sid('assist-ro')
    const ordId = sid('ordinary-1')
    const list = createSnapshotStore<SessionListState>({
      ids: [roId, ordId],
      byId: {
        [roId]: {
          id: roId,
          cwd: '/tmp/malformed-assist-cwd',
          readOnly: true,
          displayTitle: 'Training App',
          running: false,
          blank: false,
          updatedAt: 2,
          retainedBy: { mainView: 1 },
        },
        [ordId]: {
          id: ordId,
          displayTitle: 'Ordinary',
          cwd: '/tmp/ordinary-cwd',
          running: false,
          blank: false,
          updatedAt: 1,
          retainedBy: {},
        },
      },
      phase: 'ready',
      projectionsBySession: {},
    })
    const commands = new Map<string, ShortcutCommand>()
    const layoutStore = createLayoutStore().create()
    const layout = new LayoutController(layoutStore.actions, () => false, {
      getSnapshot: () => layoutStore.getSnapshot().panelInfo,
      subscribe: listener => layoutStore.subscribe(listener),
    })

    ctx.provide('layout', layout)
    ctx.provide('sessions', { list } as never)
    ctx.provide('shortcuts', {
      register: (command: ShortcutCommand) => {
        commands.set(command.id, command)
        return () => { commands.delete(command.id) }
      },
      catalog: createSnapshotStore([]),
    } as never)
    ctx.provide('locale', new LocaleRuntime(ctx))
    ctx.provide('remote', { session: {} } as never)
    ctx.provide('remote.session', {} as never)

    const fiber = ctx.plugin({ inject: [...inject], apply })
    await fiber.await()
    const entry = ctx.slots.entries('conversation.session.header.utilities')
      .find(item => item.options.id === 'open-in-app')!
    const face = (entry.inject as (() => {
      hooks: { openInAppApps: { getSnapshot: () => readonly string[] } }
      launch: unknown
      choose: unknown
      iconUrl: unknown
    }))()
    await vi.waitFor(() => { expect(face.hooks.openInAppApps.getSnapshot()).toEqual(['finder']) })

    const shortcut = commands.get('workspace.openLocal')!
    expect(shortcut.label()).toBe(en['open.tooltip'])
    expect(shortcut.resolve({} as never)).toEqual({ status: 'blocked', reason: en['shortcut.unavailable'] })

    // Ordinary session without cwd also blocks gracefully.
    const noCwdId = sid('ordinary-no-cwd')
    list.set({
      ...list.getSnapshot(),
      ids: [roId, ordId, noCwdId],
      byId: {
        ...list.getSnapshot().byId,
        [roId]: { ...list.getSnapshot().byId[roId]!, retainedBy: {} },
        [noCwdId]: {
          id: noCwdId,
          displayTitle: 'No CWD',
          running: false,
          blank: false,
          updatedAt: 3,
          retainedBy: { mainView: 1 },
        },
      },
    })
    expect(shortcut.resolve({} as never)).toEqual({ status: 'blocked', reason: en['shortcut.unavailable'] })
    // Restore mainView to roId for header action check.
    list.set({
      ...list.getSnapshot(),
      byId: {
        ...list.getSnapshot().byId,
        [noCwdId]: { ...list.getSnapshot().byId[noCwdId]!, retainedBy: {} },
        [roId]: { ...list.getSnapshot().byId[roId]!, retainedBy: { mainView: 1 } },
      },
    })

    // Header action renders nothing for the read-only session even though cwd is populated.
    const useSessions = <S,>(sel: (s: SessionListState) => S) => sel(list.getSnapshot())
    const roView = render(createElement(entry.component as never, {
      sessionId: roId,
      useSessions,
      useOpenInAppApps: (sel: (s: unknown) => unknown) => sel(['finder']),
      useOpenInAppChoice: (sel: (s: unknown) => unknown) => sel('finder'),
      useOpenInAppLaunch: (sel: (s: unknown) => unknown) => sel({ phase: 'idle' }),
      useShortcuts: (sel: (s: unknown) => unknown) => sel([]),
      launch: face.launch,
      choose: face.choose,
      iconUrl: face.iconUrl,
      t: makeTranslate(en),
    }))
    expect(roView.container.innerHTML).toBe('')

    // Switch mainView to ordinary session: shortcut resolves handled and header action renders.
    list.set({
      ...list.getSnapshot(),
      byId: {
        ...list.getSnapshot().byId,
        [roId]: { ...list.getSnapshot().byId[roId]!, retainedBy: {} },
        [ordId]: { ...list.getSnapshot().byId[ordId]!, retainedBy: { mainView: 1 } },
      },
    })
    expect(shortcut.resolve({} as never).status).toBe('handled')

    const ordView = render(createElement(entry.component as never, {
      sessionId: ordId,
      useSessions,
      useOpenInAppApps: (sel: (s: unknown) => unknown) => sel(['finder']),
      useOpenInAppChoice: (sel: (s: unknown) => unknown) => sel('finder'),
      useOpenInAppLaunch: (sel: (s: unknown) => unknown) => sel({ phase: 'idle' }),
      useShortcuts: (sel: (s: unknown) => unknown) => sel([]),
      launch: face.launch,
      choose: face.choose,
      iconUrl: face.iconUrl,
      t: makeTranslate(en),
    }))
    expect(ordView.container.innerHTML).not.toBe('')

    await fiber.dispose()
  })
})

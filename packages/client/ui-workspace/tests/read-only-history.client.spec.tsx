// @vitest-environment jsdom
/**
 * Mounted jsdom regression tests for ui-workspace read-only history and orphaned Recovery:
 * - tree.ts surfaces policy displayTitle for read-only rows (and search) without breaking ordinary unnamed rows
 * - Rows.tsx suppresses double-click rename on read-only rows
 * - RenameSessionMenuItem and ForkSessionMenuItem return null for read-only rows
 * - Shortcuts block session.rename and session.fork on read-only sessions with localized reason
 * - OrphanedRecoverySection renders nothing when unavailable/empty, surfaces orphaned unresolved records
 *   without fabricating transcripts, and localizes every check outcome
 */

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import type { SessionListState, SessionSnapshot, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  SessionReadRecoveryActionsValue,
  SessionRunRecoveryCheckValue,
} from '@deepseek-ai/dsh-api-session-controller/types'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { ShortcutCommand } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { PanelInfo } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { GlobalStandardProps, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { en, zh } from '../src/client/locales.ts'
import { deriveGroups, deriveSearchResults } from '../src/client/tree.ts'
import { SessionNodeItem } from '../src/client/rows/Rows.tsx'
import { OrphanedRecoverySection } from '../src/client/rows/OrphanedRecoverySection.tsx'
import { RenameSessionMenuItem } from '../src/client/session-actions/RenameSession.tsx'
import { ForkSessionMenuItem } from '../src/client/session-actions/ForkSession.tsx'
import { createWorkspaceShortcutControls, installWorkspaceShortcuts } from '../src/client/shortcuts.ts'
import { ShortcutRegistry } from '../../shortcuts/src/client/registry.ts'

afterEach(cleanup)

const sid = (id: string): SessionId => id as SessionId
const tEn: PropsLocale<'workspace'>['t'] = makeTranslate(en, commonEn)
const tZh: PropsLocale<'workspace'>['t'] = makeTranslate(zh, commonZh)

const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} })) as GlobalStandardProps['useResource']

describe('ui-workspace read-only history & orphaned Recovery', () => {
  it('shows read-only displayTitle in tree and search while keeping ordinary unnamed rows untitled', () => {
    const roSummary: SessionSummary = {
      id: sid('assist-1'),
      displayTitle: 'Training App',
      readOnly: true,
      running: false,
      blank: false,
      updatedAt: 200,
      retainedBy: {},
    }
    const ordinaryUnnamed: SessionSummary = {
      id: sid('ord-1'),
      displayTitle: 'proj-folder',
      running: false,
      blank: false,
      updatedAt: 100,
      retainedBy: {},
    }
    const list: SessionListState = {
      ids: [roSummary.id, ordinaryUnnamed.id],
      byId: { [roSummary.id]: roSummary, [ordinaryUnnamed.id]: ordinaryUnnamed },
      phase: 'ready',
      projectionsBySession: {},
    }
    const groups = deriveGroups(
      list,
      [],
      { pinnedSessionIds: [], archivedSessionIds: [], archivedFilter: 'default' },
      new Map(),
      { expandedGroups: [''] },
    )
    expect(groups[0]?.sessions).toEqual([
      expect.objectContaining({ id: roSummary.id, title: 'Training App', readOnly: true }),
      expect.objectContaining({ id: ordinaryUnnamed.id, title: '' }),
    ])

    const search = deriveSearchResults(
      list,
      [],
      'training',
      [],
      'default',
      new Map(),
      { items: [], hasMore: false },
      20,
    )
    expect(search.items.map(item => item.id)).toEqual([roSummary.id])
    expect(search.items[0]?.title).toBe('Training App')
  })

  it('suppresses double-click rename and hides rename/fork menu items for read-only rows', () => {
    const roId = sid('assist-row')
    const ordId = sid('ord-row')
    const list: SessionListState = {
      ids: [roId, ordId],
      byId: {
        [roId]: { id: roId, displayTitle: 'Training App', readOnly: true, running: false, blank: false, updatedAt: 100, retainedBy: {} },
        [ordId]: { id: ordId, title: 'Ordinary Chat', displayTitle: 'Ordinary Chat', running: false, blank: false, updatedAt: 100, retainedBy: {} },
      },
      phase: 'ready',
      projectionsBySession: {},
    }
    const onRenameRequest = vi.fn()
    render(
      <>
        <SessionNodeItem
          node={{
            id: roId, title: 'Training App', blank: false, readOnly: true,
            running: false, runningSubagentCount: 0, completed: false, pinned: false, archived: false, updatedAt: 100,
          }}
          currentId={undefined}
          now={200}
          onOpen={vi.fn()}
          onRenameRequest={onRenameRequest}
          renderSlot={() => null}
          t={tEn}
        />
        <SessionNodeItem
          node={{
            id: ordId, title: 'Ordinary Chat', blank: false,
            running: false, runningSubagentCount: 0, completed: false, pinned: false, archived: false, updatedAt: 100,
          }}
          currentId={undefined}
          now={200}
          onOpen={vi.fn()}
          onRenameRequest={onRenameRequest}
          renderSlot={() => null}
          t={tEn}
        />
      </>,
    )

    fireEvent.doubleClick(screen.getByText('Training App'))
    expect(onRenameRequest).not.toHaveBeenCalled()
    fireEvent.doubleClick(screen.getByText('Ordinary Chat'))
    expect(onRenameRequest).toHaveBeenCalledWith(ordId, 'Ordinary Chat')

    const baseMenuProps = (sessionId: SessionId, displayTitle: string): PropsRuntime<'sidebar.workspaces.session.menu.item'> & PropsLocale<'workspace'> => ({
      sessionId,
      displayTitle,
      useMenuOpenState: () => [true, vi.fn()],
      useShortcuts: sel => sel([]),
      useSessions: sel => sel(list),
      useSessionStatus: sel => sel(new Map()),
      useSessionRetainInfo: () => undefined,
      usePanelInfo: sel => sel({ activePanelId: null }),
      useResource,
      useWorkspaces: sel => sel({ items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null }),
      t: tEn,
    })

    cleanup()
    const { container } = render(
      <>
        <RenameSessionMenuItem {...baseMenuProps(roId, 'Training App')} requestSessionRename={vi.fn()} />
        <ForkSessionMenuItem {...baseMenuProps(roId, 'Training App')} forkSession={vi.fn()} />
      </>,
    )
    expect(container.textContent).toBe('')

    cleanup()
    render(
      <>
        <RenameSessionMenuItem {...baseMenuProps(ordId, 'Ordinary Chat')} requestSessionRename={vi.fn()} />
        <ForkSessionMenuItem {...baseMenuProps(ordId, 'Ordinary Chat')} forkSession={vi.fn()} />
      </>,
    )
    expect(screen.getByText(en.rename)).toBeTruthy()
    expect(screen.getByText(en['menu.fork'])).toBeTruthy()
  })

  it('blocks session.rename and session.fork shortcuts on read-only sessions (listing or wire header)', async () => {
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    const registry = new ShortcutRegistry('desktop', 'macos')
    const commands = new Map<string, ShortcutCommand>()
    ctx.provide('shortcuts', {
      register: (cmd: ShortcutCommand) => { commands.set(cmd.id, cmd); return registry.register(cmd) },
      catalog: registry.catalog,
    })
    const roId = sid('ro-short')
    const list = createSnapshotStore<SessionListState>({
      ids: [roId],
      byId: { [roId]: { id: roId, displayTitle: 'Training', running: false, blank: false, updatedAt: 1, retainedBy: { mainView: 1 } } },
      phase: 'ready',
      projectionsBySession: {},
    })
    const roSnap = createSnapshotStore({ openState: 'open', readOnly: true } as SessionSnapshot)
    ctx.provide('sessions', { list, binding: (id: SessionId) => id === roId ? { sessionId: id, session: roSnap } : undefined })
    ctx.provide('layout', { panelInfo: createSnapshotStore<PanelInfo>({ activePanelId: null }) })
    ctx.provide('slots', { entries: () => [], subscribe: () => () => {} })
    const locale = new LocaleRuntime(ctx)
    locale.register('workspace', { en, zh })
    locale.setLocale('en')
    ctx.provide('locale', locale)

    const navigation = { startSession: vi.fn(), forkSession: vi.fn() }
    const controls = createWorkspaceShortcutControls()
    const fiber = ctx.plugin((scoped) => { installWorkspaceShortcuts(scoped, navigation, controls, vi.fn()) })
    await fiber.await()

    const ctxObj = { region: 'page', modal: null, target: null } as const
    expect(commands.get('session.rename')!.resolve(ctxObj))
      .toEqual({ status: 'blocked', reason: en['shortcut.readOnly'] })
    expect(commands.get('session.fork')!.resolve(ctxObj))
      .toEqual({ status: 'blocked', reason: en['shortcut.readOnly'] })
  })

  it('renders OrphanedRecoverySection only when orphaned unresolved actions exist and localizes check outcomes', async () => {
    // 1. Unavailable service renders nothing.
    const unavailRead = vi.fn(async (): Promise<RemoteResult<SessionReadRecoveryActionsValue>> => ({
      ok: true,
      value: { status: 'unavailable' },
    }))
    const { container } = render(
      <OrphanedRecoverySection
        refreshKey="ready:0"
        readRecoveryActions={unavailRead}
        runRecoveryCheck={vi.fn()}
        t={tZh}
      />,
    )
    await waitFor(() => { expect(unavailRead).toHaveBeenCalledWith({ kind: 'orphaned' }, expect.any(AbortSignal)) })
    expect(container.querySelector('[data-orphaned-recovery]')).toBeNull()

    cleanup()

    // 2. Rejected read & unmount abort fail closed silently without rendering a section.
    const deferredRead = Promise.withResolvers<RemoteResult<SessionReadRecoveryActionsValue>>()
    const abortedMount = render(
      <OrphanedRecoverySection
        refreshKey="ready:abort"
        readRecoveryActions={() => deferredRead.promise}
        runRecoveryCheck={vi.fn()}
        t={tZh}
      />,
    )
    abortedMount.unmount()
    deferredRead.resolve({ ok: true, value: { status: 'unavailable' } })
    await Promise.resolve()

    const rejectedMount = render(
      <OrphanedRecoverySection
        refreshKey="ready:reject"
        readRecoveryActions={() => Promise.reject(new Error('network'))}
        runRecoveryCheck={vi.fn()}
        t={tZh}
      />,
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(rejectedMount.container.querySelector('[data-orphaned-recovery]')).toBeNull()
    cleanup()

    const deferredReject = Promise.withResolvers<RemoteResult<SessionReadRecoveryActionsValue>>()
    const abortedRejectMount = render(
      <OrphanedRecoverySection
        refreshKey="ready:abort-reject"
        readRecoveryActions={() => deferredReject.promise}
        runRecoveryCheck={vi.fn()}
        t={tZh}
      />,
    )
    abortedRejectMount.unmount()
    deferredReject.reject(new Error('aborted'))
    await Promise.resolve()

    // 3. Orphaned unresolved items render with button strictly gated on recoveryEligible
    // and localize every terminal check outcome plus remote/rejected failures.
    const orphanRead = vi.fn(async (): Promise<RemoteResult<SessionReadRecoveryActionsValue>> => ({
      ok: true,
      value: {
        status: 'ok',
        actions: [
          { sessionId: sid('missing-1'), actionId: 'or-empty', fieldLabel: '部门', outcome: 'unresolved', recoveryEligible: true },
          { sessionId: sid('missing-2'), actionId: 'or-filled', fieldLabel: '主题', outcome: 'unresolved', recoveryEligible: true },
          { sessionId: sid('missing-3'), actionId: 'or-manual', fieldLabel: '说明', outcome: 'unresolved', recoveryEligible: true },
          { sessionId: sid('missing-4'), actionId: 'or-cancel', fieldLabel: '日期', outcome: 'unresolved', recoveryEligible: true },
          { sessionId: sid('missing-5'), actionId: 'or-unavail', fieldLabel: '编号', outcome: 'unresolved', recoveryEligible: true },
          { sessionId: sid('missing-6'), actionId: 'or-err', fieldLabel: '标签', outcome: 'unresolved', recoveryEligible: true },
          { sessionId: sid('missing-7'), actionId: 'or-throw', fieldLabel: '分类', outcome: 'unresolved', recoveryEligible: true },
          { sessionId: sid('missing-8'), actionId: 'or-inelig', fieldLabel: '备注', outcome: 'unresolved', recoveryEligible: false },
        ],
      },
    }))
    const runCheck = vi.fn(async (req: { sessionId: SessionId; actionId: string }): Promise<RemoteResult<SessionRunRecoveryCheckValue>> => {
      if (req.actionId === 'or-empty') return { ok: true, value: { status: 'checked', empty: true } }
      if (req.actionId === 'or-filled') return { ok: true, value: { status: 'checked', empty: false } }
      if (req.actionId === 'or-manual') return { ok: true, value: { status: 'manual-inspection' } }
      if (req.actionId === 'or-cancel') return { ok: true, value: { status: 'cancelled' } }
      if (req.actionId === 'or-unavail') return { ok: true, value: { status: 'unavailable' } }
      if (req.actionId === 'or-err') return { ok: false, error: { code: 'gateway/internal', message: 'fail', details: {} } as never }
      throw new Error('check failed')
    })

    const mounted = render(
      <OrphanedRecoverySection
        refreshKey="ready:1"
        readRecoveryActions={orphanRead}
        runRecoveryCheck={runCheck}
        t={tZh}
      />,
    )

    await waitFor(() => { expect(screen.getByText('部门')).toBeTruthy() })
    expect(screen.getByText(zh['recovery.orphaned.title'])).toBeTruthy()
    expect(screen.getByText(zh['recovery.orphaned.hint'])).toBeTruthy()
    expect(screen.getByText('备注')).toBeTruthy()

    // Only the 7 eligible orphaned items get a Recovery check button (never or-inelig).
    const buttons = screen.getAllByRole('button', { name: zh['recovery.check'] })
    expect(buttons).toHaveLength(7)

    fireEvent.click(buttons[0]!)
    await waitFor(() => { expect(screen.getByText(zh['recovery.result.empty'])).toBeTruthy() })
    fireEvent.click(buttons[1]!)
    await waitFor(() => { expect(screen.getByText(zh['recovery.result.filled'])).toBeTruthy() })
    fireEvent.click(buttons[2]!)
    await waitFor(() => { expect(screen.getByText(zh['recovery.result.manualInspection'])).toBeTruthy() })
    fireEvent.click(buttons[3]!)
    await waitFor(() => { expect(screen.getByText(zh['recovery.result.cancelled'])).toBeTruthy() })
    fireEvent.click(buttons[4]!)
    await waitFor(() => { expect(screen.getByText(zh['recovery.result.unavailable'])).toBeTruthy() })
    fireEvent.click(buttons[5]!)
    await waitFor(() => { expect(screen.getAllByText(zh['recovery.result.unavailable']).length).toBe(2) })
    fireEvent.click(buttons[6]!)
    await waitFor(() => { expect(screen.getAllByText(zh['recovery.result.unavailable']).length).toBe(3) })
    expect(runCheck).toHaveBeenCalledTimes(7)

    // Unmount during an in-flight check (both resolve and reject paths) cleanly ignores stale completion.
    const inflightResolve = Promise.withResolvers<RemoteResult<SessionRunRecoveryCheckValue>>()
    runCheck.mockImplementationOnce(() => inflightResolve.promise)
    fireEvent.click(buttons[0]!)
    mounted.unmount()
    inflightResolve.resolve({ ok: true, value: { status: 'checked', empty: true } })
    await Promise.resolve()

    const inflightReject = Promise.withResolvers<RemoteResult<SessionRunRecoveryCheckValue>>()
    const mounted2 = render(
      <OrphanedRecoverySection
        refreshKey="ready:2"
        readRecoveryActions={orphanRead}
        runRecoveryCheck={() => inflightReject.promise}
        t={tZh}
      />,
    )
    await waitFor(() => { expect(screen.getByText('部门')).toBeTruthy() })
    fireEvent.click(screen.getAllByRole('button', { name: zh['recovery.check'] })[0]!)
    mounted2.unmount()
    inflightReject.reject(new Error('aborted check'))
    await Promise.resolve()
  })

  it('keeps pending orphan check alive across eligible refreshes, clears busy state on eligibility loss, and isolates results by sessionId + actionId', async () => {
    const checkDeferred = Promise.withResolvers<RemoteResult<SessionRunRecoveryCheckValue>>()
    let currentActions: readonly {
      sessionId: SessionId
      actionId: string
      fieldLabel: string
      outcome: 'unresolved'
      recoveryEligible: boolean
    }[] = [
      { sessionId: sid('gone-1'), actionId: 'shared-id', fieldLabel: 'Notes A', outcome: 'unresolved', recoveryEligible: true },
      { sessionId: sid('gone-2'), actionId: 'shared-id', fieldLabel: 'Notes B', outcome: 'unresolved', recoveryEligible: true },
    ]
    const read = vi.fn(async (): Promise<RemoteResult<SessionReadRecoveryActionsValue>> => ({
      ok: true,
      value: { status: 'ok', actions: currentActions },
    }))
    const run = vi.fn((req: { sessionId: SessionId; actionId: string }, _signal?: AbortSignal) => {
      if (req.sessionId === sid('gone-1')) return checkDeferred.promise
      return Promise.resolve({ ok: true as const, value: { status: 'checked' as const, empty: true } })
    })

    const app = render(
      <OrphanedRecoverySection refreshKey="1" readRecoveryActions={read} runRecoveryCheck={run} t={tEn} />,
    )
    const buttons = await screen.findAllByRole('button', { name: en['recovery.check'] })
    expect(buttons).toHaveLength(2)

    // Start check on gone-1; refresh while gone-1 remains eligible MUST NOT abort the check.
    fireEvent.click(buttons[0]!)
    app.rerender(<OrphanedRecoverySection refreshKey="2" readRecoveryActions={read} runRecoveryCheck={run} t={tEn} />)
    await waitFor(() => { expect(read).toHaveBeenCalledTimes(2) })
    expect(run.mock.calls[0]?.[1]?.aborted).toBe(false)

    // Complete gone-1 check -> only gone-1 shows filled, gone-2 stays independent despite identical actionId.
    checkDeferred.resolve({ ok: true, value: { status: 'checked', empty: false } })
    await waitFor(() => { expect(screen.getByText(en['recovery.result.filled'])).toBeTruthy() })

    // Run gone-2 check -> both session-scoped results appear simultaneously.
    fireEvent.click(screen.getAllByRole('button', { name: en['recovery.check'] })[1]!)
    await waitFor(() => { expect(screen.getByText(en['recovery.result.empty'])).toBeTruthy() })
    expect(screen.getByText(en['recovery.result.filled'])).toBeTruthy()

    // Start a second pending check on gone-1, then drop gone-1 eligibility on refresh ->
    // aborts pending check, clears busy state so gone-2 button is NOT stuck disabled, and prunes stale gone-1 result.
    const check2 = Promise.withResolvers<RemoteResult<SessionRunRecoveryCheckValue>>()
    run.mockImplementationOnce(() => check2.promise)
    fireEvent.click(screen.getAllByRole('button', { name: en['recovery.check'] })[0]!)
    currentActions = [
      { sessionId: sid('gone-1'), actionId: 'shared-id', fieldLabel: 'Notes A', outcome: 'unresolved', recoveryEligible: false },
      { sessionId: sid('gone-2'), actionId: 'shared-id', fieldLabel: 'Notes B', outcome: 'unresolved', recoveryEligible: true },
    ]
    app.rerender(<OrphanedRecoverySection refreshKey="3" readRecoveryActions={read} runRecoveryCheck={run} t={tEn} />)
    await waitFor(() => { expect(read).toHaveBeenCalledTimes(3) })
    expect(run.mock.calls[2]?.[1]?.aborted).toBe(true)
    check2.resolve({ ok: true, value: { status: 'cancelled' } })
    await Promise.resolve()

    // Stale result for gone-1 is pruned; gone-2 remains actionable and NOT disabled!
    expect(screen.queryByText(en['recovery.result.filled'])).toBeNull()
    const remainingBtn = screen.getByRole('button', { name: en['recovery.check'] }) as HTMLButtonElement
    expect(remainingBtn.disabled).toBe(false)
  })

  it('prefers static localized displayTitle over title for read-only rows while ordinary rows prefer title', () => {
    const roId = sid('assist-title-pref')
    const ordId = sid('ordinary-title-pref')
    const list: SessionListState = {
      ids: [roId, ordId],
      byId: {
        [roId]: {
          id: roId,
          title: 'Fallback Model Title',
          displayTitle: '备忘录',
          readOnly: true,
          running: false,
          blank: false,
          updatedAt: 20,
          retainedBy: {},
        },
        [ordId]: {
          id: ordId,
          title: 'User Renamed Title',
          displayTitle: 'Ordinary Fallback',
          running: false,
          blank: false,
          updatedAt: 10,
          retainedBy: {},
        },
      },
      phase: 'ready',
      projectionsBySession: {},
    }
    const groups = deriveGroups(
      list,
      [],
      { pinnedSessionIds: [], archivedSessionIds: [], archivedFilter: 'default' },
      new Map(),
      { expandedGroups: [''] },
    )
    const rows = groups[0]?.sessions ?? []
    expect(rows.find(r => r.id === roId)?.title).toBe('备忘录')
    expect(rows.find(r => r.id === ordId)?.title).toBe('User Renamed Title')
  })
})

// @vitest-environment jsdom
/**
 * Real wired Host -> TypertGatewayService -> DesktopProjectWorkspaceRemote ->
 * createProjectWorkbenchOps -> mounted React ProjectWorkbench integration test.
 * Zero mocked ProjectWorkbenchOps: exercises real SQLite persistence, wire RPC
 * framing, RemoteError structured `details.code` -> `REVISION_CONFLICT`, real
 * opt-in `PROJECT_PLAN.md` export/reconciliation, and real scoped grants.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import type { IWorkspaces, WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { createSlotRenderer } from '@deepseek-ai/dsh-client-ui-renderer/src/client/scoped-slots.tsx'
import type { PropsRenderSlots, ScopedStandardSourceBinding, SlotScopeAdapter } from '@deepseek-ai/dsh-client-ui-slots'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import {
  apply as applyProjectWorkspaceClient,
  createProjectWorkbenchOps,
  PROJECT_WORKSPACE_PANEL_ID,
  ProjectWorkbenchRpcError,
} from '../src/client/index.ts'
import { bootWiredProjectHost } from './fixtures/wired-host-bridge.ts'

const disposers: Array<() => Promise<void>> = []

afterEach(async () => {
  cleanup()
  for (const dispose of disposers.splice(0).reverse()) {
    await dispose()
  }
})

type FrameSlots = PropsRenderSlots<'main' | 'sidebar.panellist' | 'shell.overlay'>

function PanelHost({ renderSlot }: FrameSlots) {
  return (
    <div data-testid="wired-panel-host">
      {renderSlot('main', {}, { entryKey: PROJECT_WORKSPACE_PANEL_ID })}
    </div>
  )
}

function mountWiredClient(
  connection: ConnectionHandle,
  ws: { readonly id: WorkspaceId; readonly title: string; readonly path: string },
) {
  const ctx = new Context()
  disposers.push(() => ctx.fiber.dispose())
  const locale = new LocaleRuntime(ctx)
  locale.setLocale('zh')
  ctx.provide('locale', locale)
  const slots = new SlotRegistry(ctx)
  slots.installLocale(locale)
  slots.install(createSlotRenderer())
  const emptyBinding: ScopedStandardSourceBinding = {
    key: '',
    ctx,
    hooks: {},
    keyedHooks: {},
    props: {},
  }
  const emptySource = { getSnapshot: () => emptyBinding, subscribe: () => () => {} }
  const maybeAdapter: SlotScopeAdapter = {
    current: emptySource,
    bindingSource: () => emptySource,
    renderArea: (_current, props) => props.children,
  }
  slots.installScope('session', maybeAdapter)

  const workspaceItem: WorkspaceView = {
    workspaceId: ws.id,
    title: ws.title,
    path: ws.path,
    createdAt: new Date(1).toISOString(),
    sessionIds: [],
  }
  const wsStore = createSnapshotStore<WorkspaceSnapshot>({
    items: [workspaceItem],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    state: 'idle',
    phase: 'ready',
    error: null,
  })
  const workspaces: IWorkspaces = {
    list: wsStore,
    create: vi.fn(async () => workspaceItem),
    initializeDefault: vi.fn(async () => undefined),
    rename: vi.fn(async () => workspaceItem),
    delete: vi.fn(async () => {}),
    insertBefore: vi.fn(async () => {}),
    archiveSession: vi.fn(async () => {}),
    unarchiveSession: vi.fn(async () => {}),
    pinSession: vi.fn(async () => {}),
    unpinSession: vi.fn(async () => {}),
    insertSessionBefore: vi.fn(async () => workspaceItem),
  }
  const uiWorkspace = {
    openSession: vi.fn(),
    pickDirectory: vi.fn(async () => null),
  } as Pick<UiWorkspace, 'openSession' | 'pickDirectory'> as UiWorkspace

  ctx.provide('connection', connection)
  ctx.provide('workspaces', workspaces)
  ctx.provide('uiWorkspace', uiWorkspace)

  slots.register({
    name: 'root',
    children: {
      main: { kind: 'keyed', scope: 'root' },
      'sidebar.panellist': { kind: 'list', scope: 'root' },
      'shell.overlay': { kind: 'list', scope: 'root' },
    },
  }, PanelHost)

  // Mount WITHOUT overriding ops -> exercises real createProjectWorkbenchOps(connection)!
  applyProjectWorkspaceClient(ctx)

  return { ctx, locale, slots }
}

async function clickReloadOverview(): Promise<void> {
  const reloadBtn = screen.getByRole<HTMLButtonElement>('button', { name: '刷新' })
  await waitFor(() => {
    expect(reloadBtn.disabled).toBe(false)
  })
  fireEvent.click(reloadBtn)
  await waitFor(() => {
    expect(reloadBtn.disabled).toBe(false)
  })
}

describe('Wired Host -> TypertGatewayService -> createProjectWorkbenchOps -> ProjectWorkbench', { timeout: 25_000 }, () => {
  it('propagates real wire REVISION_CONFLICT details.code into ProjectWorkbenchRpcError and UI conflict banner without losing cards, and renders a single config toggle', async () => {
    const host = await bootWiredProjectHost()
    disposers.push(() => host.dispose())
    const ws = host.workspace
    const connection = {
      rpc: {
        call: async (_path: string, endpoint: string, payload: unknown, signal?: AbortSignal) =>
          host.callRpc(endpoint, payload, signal),
      },
    } as Pick<ConnectionHandle, 'rpc'> as ConnectionHandle

    // 1. Direct real-wire RPC check: stale expectedRevision surfaces exact ProjectWorkbenchRpcError.projectCode === 'REVISION_CONFLICT'!
    const ops = createProjectWorkbenchOps(connection)
    const initialOverview = await ops.getOverview(ws.id)
    expect(initialOverview.bundle.workspaceId).toBe(ws.id)
    expect(initialOverview.bundle.revision).toBe(0)

    await ops.createPlanCard({ workspaceId: ws.id, expectedRevision: 0, title: 'Wired Card 1' })
    let caught: unknown
    try {
      await ops.createPlanCard({ workspaceId: ws.id, expectedRevision: 0, title: 'Stale Card' })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ProjectWorkbenchRpcError)
    expect((caught as ProjectWorkbenchRpcError).code).toBe('desktopProjectWorkspace/failed')
    expect((caught as ProjectWorkbenchRpcError).projectCode).toBe('REVISION_CONFLICT')

    // 2. Mount real ProjectWorkbench wired over TypertGatewayService (zero mocked ops!).
    const { slots } = mountWiredClient(connection, ws)
    // Home stays zero-modal on boot (zero shell.overlay entries).
    expect(slots.entries('shell.overlay')).toHaveLength(0)
    expect(slots.entries('sidebar.panellist').map(e => e.options.id)).toContain(PROJECT_WORKSPACE_PANEL_ID)
    render(slots.renderSlot('root', {}) as ReactElement)

    // Wait for Plan tab to load over real /api RPC.
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: '计划' })).toBeTruthy()
    })
    // Only ONE 收起配置 toggle exists (no duplicate rail close button!).
    expect(screen.getAllByRole('button', { name: '收起配置' })).toHaveLength(1)

    fireEvent.click(screen.getByRole('tab', { name: '计划' }))
    await waitFor(() => {
      expect(screen.getByText('Wired Card 1')).toBeTruthy()
    })

    // Advance board revision behind the UI's back via Host store -> UI add card triggers REAL wire REVISION_CONFLICT!
    await host.createConcurrentCard(1, 'Concurrent Backend Card')

    const titleInput = screen.getByPlaceholderText('输入新的计划卡片标题...')
    fireEvent.change(titleInput, { target: { value: 'Stale UI Attempt' } })
    fireEvent.click(screen.getByRole('button', { name: '新增卡片' }))

    // Conflict banner renders with exact revision-conflict message while existing card stays visible!
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('并发更新')
    })
    expect(screen.getByText('Wired Card 1')).toBeTruthy()

    // Verify real opt-in export + external edit reconciliation over real wire RPC!
    const refreshedBundle = await ops.updateBundle({
      workspaceId: ws.id,
      expectedRevision: 0,
      planExportEnabled: true,
    })
    expect(refreshedBundle.planExportEnabled).toBe(true)
    const exported = await ops.exportPlanMarkdown({ workspaceId: ws.id, mode: 'safe' })
    expect(exported.status).toBe('exported')
    const diskText = await host.readExportedPlan()
    await host.writeExportedPlan(diskText.replace('Wired Card 1', 'Wired Card 1 External'))
    const detected = await ops.exportPlanMarkdown({ workspaceId: ws.id, mode: 'safe' })
    expect(detected.status).toBe('external-edit-detected')
    const reconciled = await ops.exportPlanMarkdown({ workspaceId: ws.id, mode: 'reconcile' })
    expect(reconciled.status).toBe('reconciled')
    expect((await ops.getOverview(ws.id)).plan.cards.some(c => c.title === 'Wired Card 1 External')).toBe(true)

    // Verify real scoped grant & revoke over wire RPC!
    const granted = await ops.grantScopedPermission({
      scope: 'workspace',
      workspaceId: ws.id,
      mode: 'workspace-write',
      capabilities: ['filesystem'],
      ttlMs: 60_000,
    })
    expect((await ops.getOverview(ws.id)).activeGrants.some(g => g.grantId === granted.grantId)).toBe(true)
    await ops.revokeScopedPermission(granted.grantId)
    expect((await ops.getOverview(ws.id)).activeGrants).toEqual([])
  })

  it('reuses ordinary sessionController.create({ cwd }) tasks through the real UI Task selector warm and cold, and clears detached/archived selections on reload', async () => {
    let activeHost = await bootWiredProjectHost({ mountSessionController: true })
    const rootDir = activeHost.rootDir
    disposers.push(async () => {
      await activeHost.dispose()
    })

    const connection = {
      rpc: {
        call: async (_path: string, endpoint: string, payload: unknown, signal?: AbortSignal) =>
          activeHost.callRpc(endpoint, payload, signal),
      },
    } as Pick<ConnectionHandle, 'rpc'> as ConnectionHandle

    // 1. Create an ordinary task by directory cwd (without passing workspaceId).
    const ordinaryId = await activeHost.createOrdinarySessionByCwd()

    // 2. Mount real ProjectWorkbench wired over TypertGatewayService -> Task selector lists the ordinary task!
    const { slots } = mountWiredClient(connection, activeHost.workspace)
    render(slots.renderSlot('root', {}) as ReactElement)

    await waitFor(() => {
      const targetSelect = screen.getByLabelText<HTMLSelectElement>('目标会话')
      expect(Array.from(targetSelect.options).some(opt => opt.value === ordinaryId)).toBe(true)
    })

    // Select the ordinary task in the Composer Task selector and submit a warm prompt over real RPC!
    const targetSelect = screen.getByLabelText<HTMLSelectElement>('目标会话')
    fireEvent.change(targetSelect, { target: { value: ordinaryId } })
    expect(targetSelect.value).toBe(ordinaryId)
    const composerInput = screen.getByTestId<HTMLTextAreaElement>('project-composer-input')
    fireEvent.change(composerInput, { target: { value: '请检查 @资产:README.md' } })
    fireEvent.click(screen.getByTestId('project-composer-send'))

    await waitFor(() => {
      expect(composerInput.value).toBe('')
    })
    await activeHost.waitAgentIdle(ordinaryId)
    expect(activeHost.capturedModelRequests()).toHaveLength(1)
    expect(activeHost.capturedModelRequests()[0]).toContain('# Wired Project')

    // 3. Cold Host reboot on the exact same storage root: Task selector still lists and legally reuses the task!
    await activeHost.dispose({ keepFiles: true })
    activeHost = await bootWiredProjectHost({ existingRoot: rootDir, mountSessionController: true })

    await clickReloadOverview()
    await waitFor(() => {
      expect(Array.from(screen.getByLabelText<HTMLSelectElement>('目标会话').options).some(opt => opt.value === ordinaryId)).toBe(true)
    })
    fireEvent.change(screen.getByLabelText<HTMLSelectElement>('目标会话'), { target: { value: ordinaryId } })
    fireEvent.change(screen.getByTestId('project-composer-input'), { target: { value: '重启后继续提问' } })
    fireEvent.click(screen.getByTestId('project-composer-send'))

    await waitFor(() => {
      expect(screen.getByTestId<HTMLTextAreaElement>('project-composer-input').value).toBe('')
    })
    await activeHost.waitAgentIdle(ordinaryId)
    expect(activeHost.capturedModelRequests()).toHaveLength(1)
    expect(activeHost.capturedModelRequests()[0]).toContain('# Wired Project')

    // 4. Select ordinaryId in Tasks view grant-session selector too, then archive -> Reload clears both stale selectors!
    fireEvent.click(screen.getByRole('tab', { name: '任务' }))
    const grantsSection = screen.getByTestId('project-scoped-grants')
    const composerDock = screen.getByTestId('project-persistent-composer')
    fireEvent.change(within(grantsSection).getByLabelText('作用范围'), { target: { value: 'task' } })
    const grantSessionSelect = within(grantsSection).getByLabelText<HTMLSelectElement>('目标会话')
    fireEvent.change(grantSessionSelect, { target: { value: ordinaryId } })
    expect(grantSessionSelect.value).toBe(ordinaryId)

    await activeHost.archiveSession(ordinaryId)
    await clickReloadOverview()
    await waitFor(() => {
      expect(within(composerDock).getByLabelText<HTMLSelectElement>('目标会话').value).toBe('')
      expect(within(screen.getByTestId('project-scoped-grants')).getByLabelText<HTMLSelectElement>('目标会话').value).toBe('')
    })
    expect(Array.from(within(composerDock).getByLabelText<HTMLSelectElement>('目标会话').options).some(opt => opt.value === ordinaryId)).toBe(false)

    // 5. Unarchive -> reappears; explicit detach -> permanently omitted from Task selector!
    await activeHost.unarchiveSession(ordinaryId)
    await clickReloadOverview()
    await waitFor(() => {
      expect(Array.from(within(composerDock).getByLabelText<HTMLSelectElement>('目标会话').options).some(opt => opt.value === ordinaryId)).toBe(true)
    })

    await activeHost.detachWorkspaceSession(ordinaryId)
    await clickReloadOverview()
    await waitFor(() => {
      expect(Array.from(within(composerDock).getByLabelText<HTMLSelectElement>('目标会话').options).some(opt => opt.value === ordinaryId)).toBe(false)
    })
  })

  it('surfaces adopted pre-workspace sessions as unbound private tasks before first composer use, supports pre-submit task grants, binds on submit, and hides on detach', async () => {
    const host = await bootWiredProjectHost({
      mountSessionController: true,
      createPreWorkspaceSession: true,
    })
    disposers.push(() => host.dispose())
    const preWsId = host.preWorkspaceSessionId!
    const connection = {
      rpc: {
        call: async (_path: string, endpoint: string, payload: unknown, signal?: AbortSignal) =>
          host.callRpc(endpoint, payload, signal),
      },
    } as Pick<ConnectionHandle, 'rpc'> as ConnectionHandle

    const { slots } = mountWiredClient(connection, host.workspace)
    render(slots.renderSlot('root', {}) as ReactElement)
    await waitFor(() => { expect(screen.getByTestId('project-workbench')).toBeTruthy() })

    // 1. Same directory alone never exposes a pre-workspace session before explicit adoption.
    const composerDock = await screen.findByTestId('project-persistent-composer')
    fireEvent.click(screen.getByRole('tab', { name: '任务' }))
    expect(Array.from(within(composerDock).getByLabelText<HTMLSelectElement>('目标会话').options).some(opt => opt.value === preWsId)).toBe(false)

    // 2. Explicit adoption exposes it immediately as an unbound private task (not in Shared Preview).
    await host.attachWorkspaceSession(preWsId)
    await clickReloadOverview()
    const tasksView = screen.getByTestId('project-view-tasks')
    await waitFor(() => {
      expect(within(tasksView).getByText('待绑定配置')).toBeTruthy()
      expect(Array.from(within(composerDock).getByLabelText<HTMLSelectElement>('目标会话').options).some(opt => opt.value === preWsId)).toBe(true)
    })
    fireEvent.click(within(tasksView).getByRole('button', { name: '共享预览' }))
    expect(within(tasksView).queryByText('待绑定配置')).toBeNull()
    fireEvent.click(within(tasksView).getByRole('button', { name: '本地完整视图' }))
    expect(within(tasksView).getByText('待绑定配置')).toBeTruthy()

    // 3. Owner can issue a task-scoped grant before initial Project composer submission.
    const grantsSection = screen.getByTestId('project-scoped-grants')
    fireEvent.change(within(grantsSection).getByLabelText('作用范围'), { target: { value: 'task' } })
    fireEvent.change(within(grantsSection).getByLabelText('目标会话'), { target: { value: preWsId } })
    fireEvent.click(within(grantsSection).getByRole('button', { name: '授予权限' }))
    await waitFor(() => {
      expect(within(grantsSection).getByRole('button', { name: '立即撤销' })).toBeTruthy()
    })

    // 4. First composer submission binds the adopted session and replaces the unbound badge with Bundle r0.
    fireEvent.change(within(composerDock).getByLabelText('目标会话'), { target: { value: preWsId } })
    fireEvent.change(screen.getByTestId('project-composer-input'), { target: { value: '绑定这个既有会话' } })
    fireEvent.click(screen.getByTestId('project-composer-send'))
    await waitFor(() => {
      expect(screen.getByTestId<HTMLTextAreaElement>('project-composer-input').value).toBe('')
    })
    await host.waitAgentIdle(preWsId)
    await clickReloadOverview()
    await waitFor(() => {
      expect(within(tasksView).queryByText('待绑定配置')).toBeNull()
      expect(within(tasksView).getByText('配置 r0')).toBeTruthy()
    })

    // 5. Detach removes both the session and its task grant; reattach restores both.
    await host.detachWorkspaceSession(preWsId)
    await clickReloadOverview()
    await waitFor(() => {
      expect(Array.from(within(composerDock).getByLabelText<HTMLSelectElement>('目标会话').options).some(opt => opt.value === preWsId)).toBe(false)
      expect(within(grantsSection).queryByRole('button', { name: '立即撤销' })).toBeNull()
    })

    await host.attachWorkspaceSession(preWsId)
    await clickReloadOverview()
    await waitFor(() => {
      expect(Array.from(within(composerDock).getByLabelText<HTMLSelectElement>('目标会话').options).some(opt => opt.value === preWsId)).toBe(true)
      expect(within(grantsSection).getByRole('button', { name: '立即撤销' })).toBeTruthy()
    })
  })

  it('clears the composer draft without false failure when post-append SQLite index promotion is blocked by a competing writer, and promotes exactly once after the lock clears', { timeout: 30_000 }, async () => {
    const host = await bootWiredProjectHost({
      mountSessionController: true,
      createPreWorkspaceSession: true,
    })
    disposers.push(() => host.dispose())
    const preWsId = host.preWorkspaceSessionId!
    await host.attachWorkspaceSession(preWsId)

    const connection = {
      rpc: {
        call: async (_path: string, endpoint: string, payload: unknown, signal?: AbortSignal) =>
          host.callRpc(endpoint, payload, signal),
      },
    } as Pick<ConnectionHandle, 'rpc'> as ConnectionHandle

    const { slots } = mountWiredClient(connection, host.workspace)
    render(slots.renderSlot('root', {}) as ReactElement)

    const composerDock = await screen.findByTestId('project-persistent-composer')
    fireEvent.click(screen.getByRole('tab', { name: '任务' }))
    const tasksView = screen.getByTestId('project-view-tasks')
    await waitFor(() => {
      expect(within(tasksView).getByText('待绑定配置')).toBeTruthy()
    })

    // Arm a real competing SQLite writer immediately after appendDurable commits.
    const lockHandle = host.armNextAfterAppendSqliteLock()
    try {
      fireEvent.change(within(composerDock).getByLabelText('目标会话'), { target: { value: preWsId } })
      const composerInput = screen.getByTestId<HTMLTextAreaElement>('project-composer-input')
      fireEvent.change(composerInput, { target: { value: '持久提交后等待索引提升' } })
      fireEvent.click(screen.getByTestId('project-composer-send'))

      // UI MUST NOT present a committed & dispatched submit as a rejected error or invite duplicates!
      await waitFor(() => {
        expect(composerInput.value).toBe('')
      }, { timeout: 15_000 })
      expect(lockHandle.wasLocked()).toBe(true)
      expect(screen.queryByRole('alert')).toBeNull()
      await host.waitAgentIdle(preWsId)
      expect(host.capturedModelRequests()).toHaveLength(1)
      // Even while the competing SQLite writer still holds the lock, UI shows committed revision r0 cleanly.
      await waitFor(() => {
        expect(within(tasksView).queryByText('待绑定配置')).toBeNull()
        expect(within(tasksView).getByText('配置 r0')).toBeTruthy()
      }, { timeout: 15_000 })
      expect(host.readSqliteSessionCounts()).toEqual({ committed: 0, staged: 1, starts: 0 })
    } finally {
      lockHandle.release()
    }

    // After lock clears, reloading promotes the staged SQLite row exactly once!
    await clickReloadOverview()
    expect(host.readSqliteSessionCounts()).toEqual({ committed: 1, staged: 0, starts: 1 })
    await clickReloadOverview()
    expect(host.readSqliteSessionCounts()).toEqual({ committed: 1, staged: 0, starts: 1 })
  })

  it('preserves an adopted conversation user title across unmodified ProjectWorkbench first-use submit without title, reload, and private isolation', async () => {
    const host = await bootWiredProjectHost({
      mountSessionController: true,
      createPreWorkspaceSession: true,
      preWorkspacePrompt: 'Original pre-upgrade opening question',
      preWorkspaceTitle: 'Pre-Upgrade Research Chat',
    })
    disposers.push(() => host.dispose())
    const preWsId = host.preWorkspaceSessionId!
    await host.attachWorkspaceSession(preWsId)

    const connection = {
      rpc: {
        call: async (_path: string, endpoint: string, payload: unknown, signal?: AbortSignal) =>
          host.callRpc(endpoint, payload, signal),
      },
    } as Pick<ConnectionHandle, 'rpc'> as ConnectionHandle

    const { slots } = mountWiredClient(connection, host.workspace)
    render(slots.renderSlot('root', {}) as ReactElement)

    const composerDock = await screen.findByTestId('project-persistent-composer')
    fireEvent.click(screen.getByRole('tab', { name: '任务' }))
    const tasksView = screen.getByTestId('project-view-tasks')
    await waitFor(() => {
      expect(within(tasksView).getByText('Pre-Upgrade Research Chat')).toBeTruthy()
      expect(within(tasksView).getByText('待绑定配置')).toBeTruthy()
    })

    // Unmodified UI existing-task submit sends no `title` field: adopted title MUST survive!
    fireEvent.change(within(composerDock).getByLabelText('目标会话'), { target: { value: preWsId } })
    const composerInput = screen.getByTestId<HTMLTextAreaElement>('project-composer-input')
    fireEvent.change(composerInput, { target: { value: 'Also check appendix B please' } })
    fireEvent.click(screen.getByTestId('project-composer-send'))
    await waitFor(() => {
      expect(composerInput.value).toBe('')
    })
    await host.waitAgentIdle(preWsId)
    await clickReloadOverview()

    await waitFor(() => {
      expect(within(tasksView).queryByText('待绑定配置')).toBeNull()
      expect(within(tasksView).getByText('配置 r0')).toBeTruthy()
      expect(within(tasksView).getByText('Pre-Upgrade Research Chat')).toBeTruthy()
      expect(within(tasksView).queryByText('Also check appendix B please')).toBeNull()
    })

    // Immutable privacy preserved: adopted task stays absent from Shared Preview.
    fireEvent.click(within(tasksView).getByRole('button', { name: '共享预览' }))
    expect(within(tasksView).queryByText('Pre-Upgrade Research Chat')).toBeNull()
  })
})

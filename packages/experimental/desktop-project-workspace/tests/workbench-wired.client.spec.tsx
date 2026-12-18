// @vitest-environment jsdom
/**
 * Real wired Host -> TypertGatewayService -> DesktopProjectWorkspaceRemote ->
 * createProjectWorkbenchOps -> mounted React ProjectWorkbench integration test.
 * Zero mocked ProjectWorkbenchOps: exercises real SQLite persistence, wire RPC
 * framing, RemoteError structured `details.code` -> `REVISION_CONFLICT`, real
 * opt-in `PROJECT_PLAN.md` export/reconciliation, and real scoped grants.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ReactElement } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import type { IWorkspaces, WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { createSlotRenderer } from '@deepseek-ai/dsh-client-ui-renderer/src/client/scoped-slots.tsx'
import type { PropsRenderSlots, ScopedStandardSourceBinding, SlotScopeAdapter } from '@deepseek-ai/dsh-client-ui-slots'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
import SandboxedFileSystem from '@deepseek-ai/dsh-fs-sandbox'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import SessionStore from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageSqlite from '@deepseek-ai/dsh-storage-sqlite'
import SystemPromptService from '@deepseek-ai/dsh-system-prompt'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import DesktopProjectWorkspaceProvider, { PROJECT_PLAN_FILENAME } from '../src/index.ts'
import {
  apply as applyProjectWorkspaceClient,
  createProjectWorkbenchOps,
  PROJECT_WORKSPACE_PANEL_ID,
  ProjectWorkbenchRpcError,
} from '../src/client/index.ts'

const hostContexts: Context[] = []
const tempDirs: string[] = []

afterEach(async () => {
  cleanup()
  for (const ctx of hostContexts.splice(0).reverse()) {
    await ctx.fiber.dispose()
  }
  for (const dir of tempDirs.splice(0).reverse()) {
    await rm(dir, { recursive: true, force: true })
  }
})

type RpcDispatch = (
  endpoint: string,
  payload: unknown,
  signal: AbortSignal,
  peer: unknown,
) => Promise<{ ok: true; value: unknown } | { ok: false; error: { code: string; message: string; details: object } }>

type FrameSlots = PropsRenderSlots<'main' | 'sidebar.panellist' | 'shell.overlay'>

function PanelHost({ renderSlot }: FrameSlots) {
  return (
    <div data-testid="wired-panel-host">
      {renderSlot('main', {}, { entryKey: PROJECT_WORKSPACE_PANEL_ID })}
    </div>
  )
}

async function bootWiredStack() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-wired-workbench-')))
  tempDirs.push(root)
  const dshHome = join(root, 'dsh-home')
  const folder = join(root, 'project-folder')
  await mkdir(dshHome, { recursive: true })
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'README.md'), '# Wired Project\n', 'utf8')

  const hostCtx = new Context()
  hostContexts.push(hostCtx)
  await hostCtx.plugin(Storage)
  await hostCtx.plugin(StorageSqlite, { path: join(dshHome, 'storage.sqlite') })
  await hostCtx.plugin(StorageDomain, { backend: 'sqlite', routes: {} })
  await hostCtx.plugin(SessionStore)
  await hostCtx.plugin(JsonlSessionPersistence, { root: join(dshHome, 'sessions') })
  await hostCtx.plugin(SessionProjectionRegistry)
  await hostCtx.plugin(SystemPromptService)
  await hostCtx.plugin(WorkspaceRegistry)
  await hostCtx.plugin(ApprovalService, { policy: 'never' })
  await hostCtx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: folder })
  await hostCtx.plugin(SandboxedFileSystem, { cwd: folder })
  hostCtx.provide('shell', { sandboxMode: 'read-only' } as never)
  hostCtx.provide('sandbox', {
    confine: async (argv: readonly string[]) => ({
      argv: [...argv],
      enforcement: 'full' as const,
      denialSignatures: [],
      runnerFailureRules: [],
    }),
  } as never)
  await hostCtx.plugin(PermissionPresetService, {
    defaultPreset: 'read-only',
    presets: {
      'read-only': { sandbox: 'read-only', approval: 'never' },
      'workspace-write': { sandbox: 'workspace-write', approval: 'never' },
      'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
    },
  })

  // Capture the real /api interceptor registered by TypertGatewayService.
  let gatewayDispatch: RpcDispatch | undefined
  const operatorPeer = { id: 'operator', role: 'operator' }
  hostCtx.provide('connection', {
    operator: operatorPeer,
    rpc: {
      intercept: (_path: string, _claims: (endpoint: string) => boolean, dispatch: RpcDispatch) => {
        gatewayDispatch = dispatch
        return () => { gatewayDispatch = undefined }
      },
    },
  } as never)
  await hostCtx.plugin(TypertRegistry)
  await hostCtx.plugin(TypertGatewayService, {})
  await hostCtx.plugin(DesktopProjectWorkspaceProvider, { projectsRoot: join(dshHome, 'projects') })

  const ws = await hostCtx.workspaceRegistry.create(folder, 'Wired Local Project')
  if (gatewayDispatch === undefined) {
    throw new Error('TypertGatewayService did not register /api RPC interceptor')
  }
  const dispatch = gatewayDispatch

  const connection = {
    rpc: {
      call: async (_path: string, endpoint: string, payload: unknown, signal?: AbortSignal) =>
        dispatch(endpoint, payload, signal ?? new AbortController().signal, operatorPeer),
    },
  } as Pick<ConnectionHandle, 'rpc'> as ConnectionHandle

  return { hostCtx, folder, ws, connection }
}

function mountWiredClient(connection: ConnectionHandle, ws: { id: string; title: string; path: string }) {
  const ctx = new Context()
  hostContexts.push(ctx)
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
    createdAt: 1,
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

describe('Wired Host -> TypertGatewayService -> createProjectWorkbenchOps -> ProjectWorkbench', { timeout: 25_000 }, () => {
  it('propagates real wire REVISION_CONFLICT details.code into ProjectWorkbenchRpcError and UI conflict banner without losing cards, and renders a single config toggle', async () => {
    const { hostCtx, folder, ws, connection } = await bootWiredStack()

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
    await hostCtx.projectWorkspaces.createPlanCard({
      workspaceId: ws.id,
      expectedRevision: 1,
      title: 'Concurrent Backend Card',
    })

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
    const diskPath = join(folder, PROJECT_PLAN_FILENAME)
    const diskText = await readFile(diskPath, 'utf8')
    await writeFile(diskPath, diskText.replace('Wired Card 1', 'Wired Card 1 External'), 'utf8')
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
})

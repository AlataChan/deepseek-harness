// @vitest-environment jsdom
/**
 * Mounted Desktop Sidebar + AppFrame + Cloud Project Space regression tests covering:
 * - Direct Desktop Home sidebar discovery for joined Cloud Projects without Home modals
 * - Direct click opening the exact cloud project without loading local or sibling projects
 * - Header switcher <-> sidebar active highlight sync & cross-panel draft preservation
 * - Reactive membership updates (post-Settings enrollment, reconnect, focus, removal,
 *   tenant switch with repeated projectCode, stale out-of-order discovery fencing, teardown)
 * - Finding 9 polish: wire activity kind badges (`asset_published`, `handoff_cancelled`),
 *   localized KB hit layer badges (`raw` / `wiki`), navigation-surviving `shell.overlay`
 *   toast on `onOpenSession` with zero boot overlays, right-rail `.railHeader`/`.railBody`
 *   layout structure, and trailing punctuation rules across zh & en locales.
 */

import type { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import type { ConnectionHandle, ConnectionState } from '@deepseek-ai/dsh-client-connection/client'
import type { ILayout, MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import { apply as applySidebar, inject as sidebarInject } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import {
  ProjectPlanCardId,
  type CloudJoinedProjectsResult,
  type CloudProjectOverview,
  type CloudProjectPlanMutateResult,
  type CloudProjectSummary,
} from '@deepseek-ai/dsh-experimental-project-workspace/client'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProjectWorkspaceOverview } from '../src/remote-types.ts'
import {
  apply as applyProjectWorkspaceClient,
  buildCloudProjectScopeKey,
  CLOUD_ENROLLMENT_CHANGED_EVENT,
  cloudProjectPanelId,
  createSharedCloudSessionStore,
  en,
  PROJECT_WORKSPACE_PANEL_ID,
  ProjectWorkbenchRpcError,
  zh,
  type CloudProjectWorkbenchOps,
  type ProjectWorkbenchOps,
} from '../src/client/index.ts'

const SETTINGS_PANEL_ID = 'settings' as MainPanelId
const runtimes = new Set<SlotTestRuntime>()

afterEach(async () => {
  vi.useRealTimers()
  try {
    for (const runtime of runtimes) await runtime.dispose()
  } finally {
    runtimes.clear()
    cleanup()
  }
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const FIXTURE_EPOCH_MS = 1_766_188_800_000

function makeLocalWorkspace(id: string, title: string, path: string): WorkspaceView {
  return {
    workspaceId: WorkspaceId(id),
    title,
    path,
    sessionIds: [],
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
  }
}

function makeLocalOverview(ws: WorkspaceView): ProjectWorkspaceOverview {
  return {
    bundle: {
      workspaceId: ws.workspaceId,
      title: ws.title,
      workspacePath: ws.path,
      revision: 1,
      instructions: `Local instructions for ${ws.title}`,
      knowledgeLibraryIds: [],
      standingTeamId: null,
      skillNames: [],
      credentialRefs: [],
      planExportEnabled: false,
      planExportDigest: null,
      planExportRevision: 0,
      updatedAt: FIXTURE_EPOCH_MS,
    },
    plan: {
      workspaceId: ws.workspaceId,
      boardRevision: 1,
      audience: 'local-owner',
      planExportEnabled: false,
      planExportDigest: null,
      planExportRevision: 0,
      cards: [{
        cardId: ProjectPlanCardId(`local-card-${ws.workspaceId}`),
        workspaceId: ws.workspaceId,
        title: `Local Card ${ws.title}`,
        description: '',
        status: 'todo',
        priority: 'medium',
        position: 0,
        assigneeKind: 'unassigned',
        assigneeId: null,
        assigneeLabel: null,
        isPrivate: false,
        revision: 1,
        createdAt: FIXTURE_EPOCH_MS,
        updatedAt: FIXTURE_EPOCH_MS,
      }],
    },
    sharedPlan: {
      workspaceId: ws.workspaceId,
      boardRevision: 1,
      audience: 'shared',
      planExportEnabled: false,
      planExportDigest: null,
      planExportRevision: 0,
      cards: [],
    },
    activity: [],
    sharedActivity: [],
    sessions: [],
    sharedSessions: [],
    activeGrants: [],
    availableLibraries: [],
    availableTeams: [],
    availableSkills: [],
    workspaceFiles: [],
  }
}

function makeCloudSummary(
  projectCode: string,
  options: { readonly tenantId?: string; readonly organizationName?: string } = {},
): CloudProjectSummary {
  const tenantId = options.tenantId ?? 'tenant-green'
  const organizationName = options.organizationName ?? 'Green Earth Org'
  return {
    tenantId,
    organizationName,
    projectCode,
    isDesignatedManager: false,
    planRevision: 2,
    planItemCount: 1,
    assetCount: 1,
    pendingHandoffCount: 0,
    standingTeamsQualified: true,
    supportedStandingTeams: ['document'],
    authorizedMembers: [
      { memberId: 'mem-alice', displayName: 'Alice Lin', isDesignatedManager: false },
    ],
    targets: [{
      tenantId,
      projectCode,
      publishedTargetId: `emp-${projectCode}`,
      sourceKind: 'employee',
      name: `Worker ${projectCode}`,
      activeRevisionId: 'rev-1',
      previousRevisionId: null,
      generation: 1,
      status: 'active',
      standingTeamTemplate: null,
      audienceScope: 'project_members',
      manifestVersion: 1,
      approvedAtSeq: 1,
      activatedAt: '2026-12-20T00:00:00.000Z',
      withdrawnAt: null,
      withdrawnReason: null,
      seats: [],
      pinnedAssetDigests: [],
    }],
  }
}

function makeCloudOverview(summary: CloudProjectSummary): CloudProjectOverview {
  return {
    summary,
    plan: {
      projectCode: summary.projectCode,
      revision: 2,
      updatedAt: '2026-12-20T00:00:00.000Z',
      items: [{
        itemId: `item-${summary.projectCode}`,
        title: `Plan Item ${summary.projectCode}`,
        description: `Scoped plan details for ${summary.projectCode}`,
        status: 'todo',
        assigneeKind: 'cloud_employee',
        assigneeId: `emp-${summary.projectCode}`,
        assigneeLabel: `Worker ${summary.projectCode}`,
        linkedAssetPaths: [],
        privateTaskId: null,
        privateTaskTitle: null,
        privateTaskOwnerMemberId: null,
        updatedAt: '2026-12-20T00:00:00.000Z',
        updatedByMemberId: 'mem-alice',
      }],
    },
    activity: [
      {
        seq: 1,
        eventId: `evt-pub-${summary.projectCode}`,
        projectCode: summary.projectCode,
        kind: 'asset_published',
        visibility: 'shared',
        ownerMemberId: null,
        actorMemberId: 'mem-alice',
        summary: `Published report for ${summary.projectCode}`,
        targetRef: 'docs/report.md',
        createdAt: '2026-12-20T01:00:00.000Z',
      },
      {
        seq: 2,
        eventId: `evt-cancel-${summary.projectCode}`,
        projectCode: summary.projectCode,
        kind: 'handoff_cancelled',
        visibility: 'shared',
        ownerMemberId: null,
        actorMemberId: 'mem-alice',
        summary: `Cancelled draft handoff for ${summary.projectCode}`,
        targetRef: 'hoff-1',
        createdAt: '2026-12-20T02:00:00.000Z',
      },
    ],
    assets: [{
      projectCode: summary.projectCode,
      relativePath: `materials/${summary.projectCode}.md`,
      status: 'active',
      currentVersion: 1,
      currentDigest: 'a'.repeat(64),
      byteLength: 42,
      contentType: 'text/markdown',
      versions: [{
        versionNumber: 1,
        digest: 'a'.repeat(64),
        byteLength: 42,
        contentType: 'text/markdown',
        committedByMemberId: 'mem-alice',
        committedAt: '2026-12-20T00:00:00.000Z',
        kbIndexed: true,
      }],
      kbRawRelPath: `raw/materials/${summary.projectCode}.md`,
      updatedAt: '2026-12-20T00:00:00.000Z',
    }],
    assignments: [],
    handoffs: [],
  }
}

interface MountedDesktopShellOptions {
  readonly locale?: 'zh' | 'en'
  readonly localWorkspaces?: readonly WorkspaceView[]
  readonly cloudOps?: CloudProjectWorkbenchOps
  readonly discoveryFocusCooldownMs?: number
  readonly onGetLocalOverview?: (workspaceId: string) => Promise<ProjectWorkspaceOverview>
  readonly onSubmitLocalComposer?: ProjectWorkbenchOps['submitComposer']
}

async function mountDesktopShell(options: MountedDesktopShellOptions = {}) {
  const runtime = await SlotTestRuntime.create()
  runtimes.add(runtime)
  const locale = new LocaleRuntime(runtime.ctx)
  locale.setLocale(options.locale ?? 'zh')

  const wsItems = options.localWorkspaces ?? [makeLocalWorkspace('ws-local-1', 'Local Folder 1', '/tmp/local-1')]
  await runtime.workspaces.update((draft) => {
    draft.items = [...wsItems]
  })
  const connStateStore = createSnapshotStore<ConnectionState | undefined>('connected')

  const layout: ILayout = {
    panelInfo: runtime.panelInfo,
    beginNavigation: vi.fn(() => new AbortController().signal),
    toggleSidebar: vi.fn(),
    selectPanel: vi.fn((activePanelId: MainPanelId | null) => {
      if (activePanelId !== null && !runtime.slots.entries('main').some(entry => entry.options.key === activePanelId)) {
        throw new Error(`layout.selectPanel: main panel "${activePanelId}" is not registered`)
      }
      runtime.panelInfo.set({ activePanelId })
    }),
    openRightbar: vi.fn(),
    closeRightbar: vi.fn(),
  }

  const openSession = vi.fn(() => {
    // Mirror real desktop shell behavior: opening a session leaves the global
    // panel and returns to the Conversation main view, unmounting ProjectWorkbench.
    layout.selectPanel(null)
  })

  await runtime.mount({
    inject: ['slots'],
    apply(ctx: Context) {
      ctx.provide('shortcuts', { catalog: createSnapshotStore([]) } as never)
      ctx.provide('layout', layout)
      ctx.provide('locale', locale)
      ctx.provide('connection', {
        isLoopback: true,
        state: connStateStore,
        rpc: { call: vi.fn() },
      } as Partial<ConnectionHandle> as never)
      ctx.provide('uiWorkspace', {
        startSession: vi.fn(),
        openSession,
        pickDirectory: vi.fn(async () => null),
      } as never)
      ctx.effect(() => locale.register('common', { zh: commonZh, en: commonEn }), 'test: common locale')
      ctx.slots.installLocale(locale)
      ctx.effect(() => ctx.slots.subscribe('main', () => {
        const active = runtime.panelInfo.getSnapshot().activePanelId
        if (active !== null && !ctx.slots.entries('main').some(entry => entry.options.key === active)) {
          runtime.panelInfo.set({ activePanelId: null })
        }
      }), 'test: retain main panels')
      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'conversation' }, () => (
        <div data-testid="home-conversation">Home Conversation</div>
      )))
      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: SETTINGS_PANEL_ID }, () => (
        <div data-testid="settings-panel">Settings Panel</div>
      )))
    },
  })

  function DesktopFrame({
    usePanelInfo,
    renderSlot,
  }: PropsRuntime<'root'> & PropsRenderSlots<'sidebar' | 'main' | 'shell.overlay'>) {
    const activePanelId = usePanelInfo(info => info.activePanelId)
    return (
      <div data-testid="desktop-frame">
        <aside data-testid="desktop-sidebar">{renderSlot('sidebar', { collapsed: false, width: 280 })}</aside>
        <main data-testid="desktop-main">{renderSlot('main', {}, { entryKey: activePanelId ?? 'conversation' })}</main>
        <div data-testid="desktop-overlay">{renderSlot('shell.overlay', {})}</div>
      </div>
    )
  }

  await runtime.root.declare({
    sidebar: { kind: 'single', scope: 'root' },
    main: { kind: 'keyed', scope: 'root' },
    'shell.overlay': { kind: 'list', scope: 'root' },
  }, DesktopFrame)

  await runtime.mount({ inject: [...sidebarInject], apply: applySidebar })

  const localOverviewCalls: string[] = []
  const baseOps: ProjectWorkbenchOps = {
    getOverview: vi.fn(async (workspaceId: string) => {
      localOverviewCalls.push(workspaceId)
      if (options.onGetLocalOverview) return options.onGetLocalOverview(workspaceId)
      const found = wsItems.find(item => item.workspaceId === workspaceId) ?? wsItems[0]
      if (!found) throw new Error(`Missing local workspace ${workspaceId}`)
      return makeLocalOverview(found)
    }),
    updateBundle: vi.fn(async () => { throw new Error('unused') }),
    confirmCredentialBinding: vi.fn<ProjectWorkbenchOps['confirmCredentialBinding']>(async input => ({
      kind: input.kind,
      identifier: input.identifier,
      ...(input.label !== undefined ? { label: input.label } : {}),
      confirmedAt: FIXTURE_EPOCH_MS,
    })),
    exportSnapshot: vi.fn(async () => { throw new Error('unused') }),
    createPlanCard: vi.fn(async () => { throw new Error('unused') }),
    updatePlanCard: vi.fn(async () => { throw new Error('unused') }),
    movePlanCard: vi.fn(async () => { throw new Error('unused') }),
    deletePlanCard: vi.fn(async () => ({ boardRevision: 2 })),
    exportPlanMarkdown: vi.fn(async () => ({
      status: 'exported' as const,
      filePath: '/tmp/plan.md',
      digest: 'abc',
      boardRevision: 1,
    })),
    submitComposer: options.onSubmitLocalComposer ?? vi.fn<ProjectWorkbenchOps['submitComposer']>(async (input) => {
      const ws = wsItems.find(item => item.workspaceId === input.workspaceId) ?? wsItems[0]
      return {
        sessionId: SessionId('sess-local-companion-1'),
        createdSession: true,
        dispatched: true,
        binding: {
          workspaceId: ws ? ws.workspaceId : WorkspaceId(input.workspaceId),
          projectTitle: ws?.title ?? 'Local Folder 1',
          bundleRevision: 1,
          instructions: `Local instructions for ${ws?.title ?? 'Local Folder 1'}`,
          knowledgeLibraries: [],
          skills: [],
          approvedCredentialRefs: [],
          isPrivate: input.isPrivate ?? false,
          boundAt: FIXTURE_EPOCH_MS,
        },
        resolvedMentions: [],
      }
    }),
    grantScopedPermission: vi.fn(async () => { throw new Error('unused') }),
    revokeScopedPermission: vi.fn(async () => ({ revoked: true as const })),
    ...(options.cloudOps !== undefined ? { cloud: options.cloudOps } : {}),
  }

  const plugin = await runtime.mount({
    inject: ['slots', 'locale', 'connection', 'workspaces', 'uiWorkspace'],
    apply(ctx: Context) {
      applyProjectWorkspaceClient(ctx, {
        ops: baseOps,
        discoveryFocusCooldownMs: options.discoveryFocusCooldownMs ?? 0,
      })
    },
  })

  const view = runtime.renderRoot()
  return {
    runtime,
    locale,
    layout,
    connStateStore,
    openSession,
    localOverviewCalls,
    plugin,
    view,
  }
}

function makeMockCloudOps(overrides: Partial<CloudProjectWorkbenchOps> = {}): CloudProjectWorkbenchOps {
  return {
    listJoinedProjects: vi.fn(async () => ({
      enrolled: false,
      organizationName: null,
      memberId: null,
      projects: [],
    })),
    getOverview: vi.fn(async () => { throw new Error('unexpected getOverview') }),
    mutatePlan: vi.fn(async () => { throw new Error('unused') }),
    submitAssignment: vi.fn(async () => { throw new Error('unused') }),
    cancelAssignment: vi.fn(async () => { throw new Error('unused') }),
    uploadAsset: vi.fn(async () => { throw new Error('unused') }),
    removeAsset: vi.fn(async () => { throw new Error('unused') }),
    downloadAssetToLocal: vi.fn(async () => { throw new Error('unused') }),
    retrieveKb: vi.fn(async () => ({
      layer: 'all' as const,
      hits: [],
      deniedUnverifiedCount: 0,
      deniedRemovedOrUnauthorizedCount: 0,
    })),
    readKb: vi.fn(async () => { throw new Error('unused') }),
    previewHandoff: vi.fn(async () => ({
      handoffId: 'hoff-preview-1',
      redactedSummary: 'Redacted summary',
      redactionCount: 0,
      handoffDigest: 'd'.repeat(64),
    })),
    submitHandoff: vi.fn(async () => { throw new Error('unused') }),
    cancelHandoff: vi.fn(async () => { throw new Error('unused') }),
    ...overrides,
  }
}

describe('Desktop Sidebar Direct Cloud Project Discovery & UI Polish (F11 + F9)', { timeout: 25_000 }, () => {
  it('stays silent on offline/unenrolled Home with zero modals, zero overlays, and zero cloud sidebar rows', async () => {
    const shell = await mountDesktopShell({
      locale: 'zh',
      cloudOps: makeMockCloudOps(),
    })

    // Home boots directly on Conversation with zero overlays/modals.
    expect(shell.layout.panelInfo.getSnapshot().activePanelId).toBeNull()
    expect(shell.runtime.slots.entries('shell.overlay')).toHaveLength(0)
    expect(screen.getByTestId('home-conversation')).toBeTruthy()

    const sidebar = screen.getByTestId('desktop-sidebar')
    expect(within(sidebar).getByRole('button', { name: zh.panelTitle })).toBeTruthy()
    expect(within(sidebar).queryByRole('button', { name: /proj-/ })).toBeNull()
    expect(shell.runtime.slots.entries('sidebar.panellist').map(e => e.options.id)).toEqual([
      PROJECT_WORKSPACE_PANEL_ID,
    ])
  })

  it('surfaces joined Cloud Projects directly in the Home sidebar, opens the clicked project without loading siblings or local folders, and preserves drafts across sidebar switches', async () => {
    const summaryB = makeCloudSummary('proj-b345')
    const summaryW = makeCloudSummary('proj-w246')
    const overviewCalls: string[] = []
    const cloudOps = makeMockCloudOps({
      listJoinedProjects: vi.fn(async () => ({
        enrolled: true,
        organizationName: 'Green Earth Org',
        memberId: 'mem-alice',
        projects: [summaryB, summaryW],
      })),
      getOverview: vi.fn(async (projectCode: string) => {
        overviewCalls.push(projectCode)
        return makeCloudOverview(projectCode === 'proj-b345' ? summaryB : summaryW)
      }),
    })

    const shell = await mountDesktopShell({ locale: 'en', cloudOps })

    // Home stays on Conversation (no forced project selection / no modals / zero overlays).
    expect(shell.layout.panelInfo.getSnapshot().activePanelId).toBeNull()
    expect(shell.runtime.slots.entries('shell.overlay')).toHaveLength(0)
    expect(screen.getByTestId('home-conversation')).toBeTruthy()

    // Both joined Cloud Projects appear directly in the Desktop sidebar on Home.
    const sidebar = screen.getByTestId('desktop-sidebar')
    await waitFor(() => {
      expect(within(sidebar).getByRole('button', { name: 'Green Earth Org / proj-b345' })).toBeTruthy()
      expect(within(sidebar).getByRole('button', { name: 'Green Earth Org / proj-w246' })).toBeTruthy()
    })

    // Clicking proj-w246 directly opens proj-w246 without ever fetching proj-b345 or local workspace.
    fireEvent.click(within(sidebar).getByRole('button', { name: 'Green Earth Org / proj-w246' }))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-plan-card-item-proj-w246')).toBeTruthy()
    })
    expect(overviewCalls).toEqual(['proj-w246'])
    expect(shell.localOverviewCalls).toEqual([])
    expect(within(sidebar).getByRole('button', { name: 'Green Earth Org / proj-w246' }).getAttribute('aria-current')).toBe('page')

    // Author a draft and bind a local folder in proj-w246.
    fireEvent.click(screen.getByTestId('exec-mode-local'))
    fireEvent.change(screen.getByTestId('cloud-local-ws-select'), { target: { value: 'ws-local-1' } })
    fireEvent.change(screen.getByPlaceholderText(en['cloud.composerPlaceholder']), {
      target: { value: 'Draft belonging solely to W246' },
    })

    // Click proj-b345 directly in the sidebar -> opens proj-b345 cleanly with zero W246 leakage.
    fireEvent.click(within(sidebar).getByRole('button', { name: 'Green Earth Org / proj-b345' }))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-plan-card-item-proj-b345')).toBeTruthy()
    })
    expect(within(sidebar).getByRole('button', { name: 'Green Earth Org / proj-b345' }).getAttribute('aria-current')).toBe('page')
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>(en['cloud.composerPlaceholder']).value).toBe('')

    // Use the header project switcher to switch back to proj-w246 -> sidebar active state syncs & W246 draft/folder survive!
    fireEvent.change(screen.getByLabelText(en.workspaceLabel), { target: { value: 'cloud:proj-w246' } })
    await waitFor(() => {
      expect(screen.getByTestId('cloud-plan-card-item-proj-w246')).toBeTruthy()
    })
    expect(within(sidebar).getByRole('button', { name: 'Green Earth Org / proj-w246' }).getAttribute('aria-current')).toBe('page')
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>(en['cloud.composerPlaceholder']).value).toBe(
      'Draft belonging solely to W246',
    )
    expect(screen.getByTestId<HTMLSelectElement>('cloud-local-ws-select').value).toBe('ws-local-1')

    // Use header switcher to open local folder -> sidebar highlights Project Space and loads local folder!
    fireEvent.change(screen.getByLabelText(en.workspaceLabel), { target: { value: 'ws-local-1' } })
    await waitFor(() => {
      expect(screen.getByText('Local Card Local Folder 1')).toBeTruthy()
    })
    expect(within(sidebar).getByRole('button', { name: en.panelTitle }).getAttribute('aria-current')).toBe('page')
  })

  it('reacts to post-Settings enrollment, reconnect, focus, stale discovery replies, removal, tenant switch, and plugin unload', async () => {
    const summaryB = makeCloudSummary('proj-b345', { tenantId: 'tenant-alpha', organizationName: 'Alpha Org' })
    const summaryW = makeCloudSummary('proj-w246', { tenantId: 'tenant-alpha', organizationName: 'Alpha Org' })
    const summaryBTenantBeta = makeCloudSummary('proj-b345', { tenantId: 'tenant-beta', organizationName: 'Beta Org' })

    let currentDiscovery: CloudJoinedProjectsResult = {
      enrolled: false,
      organizationName: null,
      memberId: null,
      projects: [],
    }
    const staleDeferred = deferred<CloudJoinedProjectsResult>()
    let interceptNextWithStale = false

    const cloudOps = makeMockCloudOps({
      listJoinedProjects: vi.fn(async () => {
        if (interceptNextWithStale) {
          interceptNextWithStale = false
          return staleDeferred.promise
        }
        return currentDiscovery
      }),
      getOverview: vi.fn(async (projectCode: string) => {
        const match = currentDiscovery.projects.find(p => p.projectCode === projectCode)
        if (!match) throw new Error(`Not authorized for ${projectCode}`)
        return makeCloudOverview(match)
      }),
    })

    const shell = await mountDesktopShell({ locale: 'en', cloudOps, discoveryFocusCooldownMs: 0 })
    const sidebar = screen.getByTestId('desktop-sidebar')
    expect(within(sidebar).queryByRole('button', { name: /proj-/ })).toBeNull()

    // 1. User opens Settings, enrolls, and closes Settings -> Home sidebar populates without app restart!
    act(() => { shell.layout.selectPanel(SETTINGS_PANEL_ID) })
    expect(screen.getByTestId('settings-panel')).toBeTruthy()
    currentDiscovery = {
      enrolled: true,
      organizationName: 'Alpha Org',
      memberId: 'mem-alice',
      projects: [summaryB, summaryW],
    }
    act(() => { shell.layout.selectPanel(null) })
    await waitFor(() => {
      expect(within(sidebar).getByRole('button', { name: 'Alpha Org / proj-b345' })).toBeTruthy()
      expect(within(sidebar).getByRole('button', { name: 'Alpha Org / proj-w246' })).toBeTruthy()
    })

    // 2. Open proj-b345 and enter a draft, then switch to tenant-beta with the SAME projectCode!
    fireEvent.click(within(sidebar).getByRole('button', { name: 'Alpha Org / proj-b345' }))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-plan-card-item-proj-b345')).toBeTruthy()
    })
    fireEvent.change(screen.getByPlaceholderText(en['cloud.composerPlaceholder']), {
      target: { value: 'Alpha-only secret draft' },
    })

    // Trigger stale out-of-order discovery via reconnect, then immediately supersede via focus with tenant-beta (only proj-b345).
    interceptNextWithStale = true
    act(() => { shell.connStateStore.set('disconnected') })
    act(() => { shell.connStateStore.set('connected') })

    currentDiscovery = {
      enrolled: true,
      organizationName: 'Beta Org',
      memberId: 'mem-alice',
      projects: [summaryBTenantBeta],
    }
    act(() => { window.dispatchEvent(new Event('focus')) })

    await waitFor(() => {
      expect(within(sidebar).getByRole('button', { name: 'Beta Org / proj-b345' })).toBeTruthy()
      expect(within(sidebar).queryByRole('button', { name: 'Alpha Org / proj-w246' })).toBeNull()
    })
    // Old Alpha tenant's active panel was cleanly exited back to Home when its tenant signature changed.
    expect(shell.layout.panelInfo.getSnapshot().activePanelId).toBeNull()

    // Now resolve the older stale discovery reply (which still had Alpha + W246): MUST BE IGNORED!
    await act(async () => {
      staleDeferred.resolve({
        enrolled: true,
        organizationName: 'Alpha Org',
        memberId: 'mem-alice',
        projects: [summaryB, summaryW],
      })
      await Promise.resolve()
    })
    expect(within(sidebar).getByRole('button', { name: 'Beta Org / proj-b345' })).toBeTruthy()
    expect(within(sidebar).queryByRole('button', { name: 'Alpha Org / proj-w246' })).toBeNull()

    // Open Beta Org / proj-b345 -> Alpha's draft MUST have been pruned!
    fireEvent.click(within(sidebar).getByRole('button', { name: 'Beta Org / proj-b345' }))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-plan-card-item-proj-b345')).toBeTruthy()
    })
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>(en['cloud.composerPlaceholder']).value).toBe('')

    // 3. Remove active project membership -> sidebar & main entry vanish and layout exits cleanly to Home.
    currentDiscovery = { enrolled: false, organizationName: null, memberId: null, projects: [] }
    act(() => { window.dispatchEvent(new Event('focus')) })
    await waitFor(() => {
      expect(within(sidebar).queryByRole('button', { name: /proj-b345/ })).toBeNull()
      expect(shell.layout.panelInfo.getSnapshot().activePanelId).toBeNull()
    })

    // 4. Clean plugin disposal leaves zero dynamic cloud slots behind.
    await shell.plugin.dispose()
    expect(shell.runtime.slots.entries('sidebar.panellist').some(e => e.options.id === cloudProjectPanelId('proj-b345'))).toBe(false)
    expect(shell.runtime.slots.entries('main').some(e => e.options.key === cloudProjectPanelId('proj-b345'))).toBe(false)
  })

  it('localizes wire activity kinds and KB hit layers in zh & en, keeps right rail padded, invalidates removed handoff destinations, and keeps Local Companion toast visible after onOpenSession unmount', async () => {
    const summaryB = makeCloudSummary('proj-b345')
    const summaryW = makeCloudSummary('proj-w246')
    let joined: CloudJoinedProjectsResult = {
      enrolled: true,
      organizationName: 'Green Earth Org',
      memberId: 'mem-alice',
      projects: [summaryB, summaryW],
    }

    const cloudOps = makeMockCloudOps({
      listJoinedProjects: vi.fn(async () => joined),
      getOverview: vi.fn(async (code: string) => makeCloudOverview(code === 'proj-b345' ? summaryB : summaryW)),
      retrieveKb: vi.fn(async () => ({
        layer: 'all' as const,
        hits: [
          {
            layer: 'raw' as const,
            path: 'materials/brief.md',
            passageId: 'p-raw-1',
            text: 'Raw verified source passage',
            score: 0.98,
            verification: 'source-verified' as const,
            sourceDigest: 'b'.repeat(64),
          },
          {
            layer: 'wiki' as const,
            path: 'wiki/overview.md',
            passageId: 'p-wiki-1',
            text: 'Wiki verified summary passage',
            score: 0.88,
            verification: 'source-verified' as const,
            sourceDigest: 'c'.repeat(64),
          },
        ],
        deniedUnverifiedCount: 1,
        deniedRemovedOrUnauthorizedCount: 0,
      })),
    })

    const shell = await mountDesktopShell({ locale: 'zh', cloudOps, discoveryFocusCooldownMs: 0 })
    const sidebar = screen.getByTestId('desktop-sidebar')
    await waitFor(() => {
      expect(within(sidebar).getByRole('button', { name: 'Green Earth Org / proj-b345' })).toBeTruthy()
    })

    // Zero shell.overlay registrations on boot.
    expect(shell.runtime.slots.entries('shell.overlay')).toHaveLength(0)

    // Open proj-b345 directly from sidebar.
    fireEvent.click(within(sidebar).getByRole('button', { name: 'Green Earth Org / proj-b345' }))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-plan-card-item-proj-b345')).toBeTruthy()
    })

    // Right config rail uses structured header + Overview/Schedules tabs + scrollable body (not flush unpadded cards).
    const rail = screen.getByTestId('cloud-config-rail')
    expect(rail.querySelector('h3')?.textContent).toBe(zh['cloud.railHeading'])
    expect(rail.children).toHaveLength(3)
    expect(within(rail).getByTestId('cloud-rail-tab-overview')).toBeTruthy()
    expect(within(rail).getByTestId('cloud-rail-tab-schedules')).toBeTruthy()

    // Activity view renders localized badges for wire kinds `asset_published` and `handoff_cancelled` in zh & en.
    fireEvent.click(screen.getByRole('tab', { name: zh['nav.activity'] }))
    const activityView = screen.getByTestId('cloud-view-activity')
    expect(within(activityView).getByText(zh['cloud.activityKind.asset_published'])).toBeTruthy()
    expect(within(activityView).getByText(zh['cloud.activityKind.handoff_cancelled'])).toBeTruthy()
    expect(within(activityView).queryByText(zh['cloud.activityKind.other'])).toBeNull()

    // Assets view: KB hits render localized layer badges (never raw wire strings `raw` / `wiki`).
    fireEvent.click(screen.getByRole('tab', { name: zh['nav.assets'] }))
    fireEvent.change(screen.getByPlaceholderText(zh['cloud.kbQueryPlaceholder']), { target: { value: 'brief' } })
    fireEvent.click(screen.getByRole('button', { name: zh['cloud.kbSearch'] }))
    await waitFor(() => {
      expect(screen.getByText(zh['cloud.kbHitLayerRaw'])).toBeTruthy()
      expect(screen.getByText(zh['cloud.kbHitLayerWiki'])).toBeTruthy()
    })
    expect(screen.queryByText('raw')).toBeNull()
    expect(screen.queryByText('wiki')).toBeNull()

    // Preview a handoff targeting proj-w246, then drop proj-w246 from membership -> stale preview invalidates!
    const handoffSection = screen.getByTestId('cloud-handoff-section')
    fireEvent.change(within(handoffSection).getByLabelText(zh['cloud.handoffDestProject']), {
      target: { value: 'proj-w246' },
    })
    fireEvent.change(within(handoffSection).getByPlaceholderText(zh['cloud.handoffSummaryPlaceholder']), {
      target: { value: 'Deliverable summary for W246' },
    })
    fireEvent.click(within(handoffSection).getByRole('button', { name: zh['cloud.handoffPreviewBtn'] }))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-handoff-preview')).toBeTruthy()
    })
    joined = {
      enrolled: true,
      organizationName: 'Green Earth Org',
      memberId: 'mem-alice',
      projects: [summaryB],
    }
    act(() => { window.dispatchEvent(new Event('focus')) })
    await waitFor(() => {
      expect(screen.queryByTestId('cloud-handoff-preview')).toBeNull()
    })

    // Switch locale to English and verify Activity + KB layer badges update cleanly.
    act(() => { shell.locale.setLocale('en') })
    await waitFor(() => {
      expect(screen.getByText(en['cloud.kbHitLayerRaw'])).toBeTruthy()
      expect(screen.getByText(en['cloud.kbHitLayerWiki'])).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('tab', { name: en['nav.activity'] }))
    expect(screen.getByText(en['cloud.activityKind.asset_published'])).toBeTruthy()
    expect(screen.getByText(en['cloud.activityKind.handoff_cancelled'])).toBeTruthy()

    // Short single-sentence notices omit trailing '.' / '。' across locales.
    for (const key of [
      'rail.saved',
      'composer.sentSuccess',
      'cloud.kbDeniedStats',
      'cloud.sessionTransitionedNotice',
      'cloud.projectMismatch',
    ] as const) {
      expect(en[key].endsWith('.')).toBe(false)
      expect(zh[key].endsWith('。')).toBe(false)
    }

    // Local Companion submit navigates via onOpenSession (unmounting ProjectWorkbench!),
    // while the shell.overlay Toast stays visible and cleans up after dismissal.
    fireEvent.click(screen.getByTestId('exec-mode-local'))
    fireEvent.change(screen.getByTestId('cloud-local-ws-select'), { target: { value: 'ws-local-1' } })
    fireEvent.change(screen.getByPlaceholderText(en['cloud.composerPlaceholder']), {
      target: { value: 'Run local companion analysis' },
    })
    fireEvent.click(screen.getByTestId('cloud-composer-send'))

    await waitFor(() => {
      expect(shell.openSession).toHaveBeenCalledWith('sess-local-companion-1')
      // ProjectWorkbench is now unmounted (back on Home Conversation).
      expect(screen.getByTestId('home-conversation')).toBeTruthy()
      expect(screen.queryByTestId('cloud-project-panel')).toBeNull()
      // Yet the success Toast survived unmount inside shell.overlay!
      expect(screen.getByText(en['composer.sentSuccess'])).toBeTruthy()
    })
    expect(shell.runtime.slots.entries('shell.overlay')).toHaveLength(1)

    // Once the Toast hold+fade finishes, the lazy shell.overlay registration unmounts cleanly back to 0.
    await waitFor(() => {
      expect(shell.runtime.slots.entries('shell.overlay')).toHaveLength(0)
      expect(screen.queryByText(en['composer.sentSuccess'])).toBeNull()
    }, { timeout: 6000 })
  })

  it('refreshes discovery and prunes drafts on post-switch partial or full revocation without disrupting a valid sibling or resurrecting pruned scopes', async () => {
    const summaryAlpha = makeCloudSummary('proj-alpha')
    const summaryBeta = makeCloudSummary('proj-beta')
    let joined: CloudJoinedProjectsResult = {
      enrolled: true,
      organizationName: 'Green Earth Org',
      memberId: 'mem-alice',
      projects: [summaryAlpha, summaryBeta],
    }
    let listCalls = 0
    const pendingMutateAlpha = deferred<CloudProjectPlanMutateResult>()
    const pendingMutateBeta = deferred<CloudProjectPlanMutateResult>()

    const mutatePlanSpy = vi.fn<CloudProjectWorkbenchOps['mutatePlan']>(async (input) => {
      if (input.projectCode === 'proj-alpha') return pendingMutateAlpha.promise
      if (input.projectCode === 'proj-beta') return pendingMutateBeta.promise
      throw new Error(`unexpected mutatePlan for ${input.projectCode}`)
    })
    const cloudOps = makeMockCloudOps({
      listJoinedProjects: vi.fn(async () => {
        listCalls += 1
        return joined
      }),
      getOverview: vi.fn(async (code: string) => {
        const match = joined.projects.find(p => p.projectCode === code)
        if (!match) {
          throw new ProjectWorkbenchRpcError('Project not authorized', 'desktopProjectWorkspace/failed', 'PROJECT_NOT_AUTHORIZED')
        }
        return makeCloudOverview(match)
      }),
      mutatePlan: mutatePlanSpy,
      readKb: vi.fn(async () => ({
        path: '',
        text: '',
        verification: 'source-verified' as const,
        sourceDigest: null,
      })),
      previewHandoff: vi.fn(async () => { throw new Error('unused') }),
      requestDisclosureReview: vi.fn(async () => { throw new Error('unused') }),
      cancelDisclosureReview: vi.fn(async () => { throw new Error('unused') }),
    })

    await mountDesktopShell({ locale: 'en', cloudOps, discoveryFocusCooldownMs: 60_000 })

    const sidebar = screen.getByTestId('desktop-sidebar')
    await waitFor(() => {
      expect(within(sidebar).getByText('Green Earth Org / proj-alpha')).toBeTruthy()
      expect(within(sidebar).getByText('Green Earth Org / proj-beta')).toBeTruthy()
    })

    // 1. Open proj-alpha, type a confidential draft, and start an in-flight Plan mutation.
    fireEvent.click(within(sidebar).getByText('Green Earth Org / proj-alpha'))
    await waitFor(() => {
      expect(screen.getByPlaceholderText(en['plan.newCardTitle'])).toBeTruthy()
    })
    fireEvent.change(screen.getByPlaceholderText(en['cloud.composerPlaceholder']), {
      target: { value: 'CONFIDENTIAL_ALPHA_DRAFT' },
    })
    fireEvent.change(screen.getByPlaceholderText(en['plan.newCardTitle']), {
      target: { value: 'Alpha In-Flight Card' },
    })
    fireEvent.click(screen.getByRole('button', { name: en['plan.addCard'] }))
    expect(mutatePlanSpy).toHaveBeenCalledTimes(1)

    // 2. Switch via sidebar to proj-beta (unmounting proj-alpha's workbench) and enter a proj-beta draft.
    fireEvent.click(within(sidebar).getByText('Green Earth Org / proj-beta'))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-plan-card-item-proj-beta')).toBeTruthy()
    })
    fireEvent.change(screen.getByPlaceholderText(en['cloud.composerPlaceholder']), {
      target: { value: 'LEGITIMATE_BETA_DRAFT' },
    })

    // 3. Partial revocation: server revokes ONLY proj-alpha while proj-beta remains authorized.
    const callsBeforePartial = listCalls
    joined = {
      enrolled: true,
      organizationName: 'Green Earth Org',
      memberId: 'mem-alice',
      projects: [summaryBeta],
    }
    await act(async () => {
      pendingMutateAlpha.reject(
        new ProjectWorkbenchRpcError('Project membership revoked', 'desktopProjectWorkspace/failed', 'PROJECT_NOT_AUTHORIZED'),
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(listCalls).toBeGreaterThan(callsBeforePartial)
      expect(within(sidebar).queryByText('Green Earth Org / proj-alpha')).toBeNull()
      expect(within(sidebar).getByText('Green Earth Org / proj-beta')).toBeTruthy()
    })
    // Active proj-beta stays mounted with its draft intact and no unrelated error banner.
    expect(screen.getByTestId('cloud-plan-card-item-proj-beta')).toBeTruthy()
    expect(
      screen.getByPlaceholderText<HTMLTextAreaElement>(en['cloud.composerPlaceholder']).value,
    ).toBe('LEGITIMATE_BETA_DRAFT')
    expect(screen.queryByRole('alert')).toBeNull()

    // 4. Full device revocation: start an in-flight write on proj-beta, return to Home (unmounting proj-beta),
    //    then reject with DEVICE_REVOKED -> discovery refreshes and sidebar clears completely.
    fireEvent.change(screen.getByPlaceholderText(en['plan.newCardTitle']), {
      target: { value: 'Beta In-Flight Card' },
    })
    fireEvent.click(screen.getByRole('button', { name: en['plan.addCard'] }))
    expect(mutatePlanSpy).toHaveBeenCalledTimes(2)

    const callsBeforeFull = listCalls
    joined = { enrolled: false, organizationName: null, memberId: null, projects: [] }
    await act(async () => {
      pendingMutateBeta.reject(
        new ProjectWorkbenchRpcError('Device credential revoked', 'desktopProjectWorkspace/failed', 'DEVICE_REVOKED'),
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(listCalls).toBeGreaterThan(callsBeforeFull)
      expect(within(sidebar).queryByText('Green Earth Org / proj-beta')).toBeNull()
      expect(screen.getByTestId('home-conversation')).toBeTruthy()
    })

    // 5. Direct SharedCloudSessionStore regression: pruned scopes cannot be resurrected by
    //    either no-op updaters (clearVisitServerState) or late mutating callbacks.
    const sharedStore = createSharedCloudSessionStore()
    const alphaScope = buildCloudProjectScopeKey('tenant-green', 'mem-alice', 'proj-alpha')
    const betaScope = buildCloudProjectScopeKey('tenant-green', 'mem-alice', 'proj-beta')
    sharedStore.setDraftForScope(alphaScope, 'proj-alpha', prev => ({
      ...prev,
      composerDraft: 'SECRET_BEFORE_REVOKE',
    }))
    sharedStore.setDraftForScope(betaScope, 'proj-beta', prev => ({
      ...prev,
      composerDraft: 'KEEP_BETA',
    }))
    sharedStore.prune(new Set([betaScope]))
    expect(Object.keys(sharedStore.observable.getSnapshot())).toEqual([betaScope])

    // Late no-op and mutating writes on pruned alphaScope are dropped.
    sharedStore.setDraftForScope(alphaScope, 'proj-alpha', prev => (
      prev.handoffApprovalId.length === 0 ? prev : { ...prev, handoffApprovalId: '' }
    ))
    sharedStore.setDraftForScope(alphaScope, 'proj-alpha', prev => ({
      ...prev,
      composerDraft: 'LATE_RESURRECTION_ATTEMPT',
    }))
    expect(Object.keys(sharedStore.observable.getSnapshot())).toEqual([betaScope])

    // Full disconnect prune blocks all further late writes until re-allowed.
    sharedStore.prune(new Set())
    expect(Object.keys(sharedStore.observable.getSnapshot())).toEqual([])
    sharedStore.setDraftForScope(betaScope, 'proj-beta', prev => ({
      ...prev,
      composerDraft: 'AFTER_DISCONNECT',
    }))
    expect(Object.keys(sharedStore.observable.getSnapshot())).toEqual([])
    sharedStore.dispose()
  })

  it('refreshes sidebar immediately on Settings enrollment/disconnect events and isolates member switches with repeated projectCode', async () => {
    const summaryAlpha = makeCloudSummary('proj-alpha', { tenantId: 'tenant-green', organizationName: 'Green Earth Org' })
    let joined: CloudJoinedProjectsResult = {
      enrolled: false,
      organizationName: null,
      memberId: null,
      projects: [],
    }
    const listJoinedProjectsSpy = vi.fn(async () => joined)
    const cloudOps = makeMockCloudOps({
      listJoinedProjects: listJoinedProjectsSpy,
      getOverview: vi.fn(async (code: string) => {
        const match = joined.projects.find(p => p.projectCode === code)
        if (!match) throw new Error('unauthorized')
        return makeCloudOverview(match)
      }),
      readKb: vi.fn(async () => ({
        path: '',
        text: '',
        verification: 'source-verified' as const,
        sourceDigest: null,
      })),
      previewHandoff: vi.fn(async () => { throw new Error('unused') }),
      requestDisclosureReview: vi.fn(async () => { throw new Error('unused') }),
      cancelDisclosureReview: vi.fn(async () => { throw new Error('unused') }),
    })

    await mountDesktopShell({ locale: 'en', cloudOps, discoveryFocusCooldownMs: 60_000 })
    const sidebar = screen.getByTestId('desktop-sidebar')
    await waitFor(() => {
      expect(listJoinedProjectsSpy).toHaveBeenCalledTimes(1)
    })
    expect(within(sidebar).queryByText('Green Earth Org / proj-alpha')).toBeNull()

    // 1. Settings completes enrollment as mem-alice and dispatches CLOUD_ENROLLMENT_CHANGED_EVENT
    //    (without changing panel or window focus) -> sidebar immediately shows proj-alpha!
    joined = {
      enrolled: true,
      organizationName: 'Green Earth Org',
      memberId: 'mem-alice',
      projects: [summaryAlpha],
    }
    act(() => {
      window.dispatchEvent(new CustomEvent(CLOUD_ENROLLMENT_CHANGED_EVENT))
    })
    await waitFor(() => {
      expect(within(sidebar).getByText('Green Earth Org / proj-alpha')).toBeTruthy()
    })

    // Open proj-alpha as mem-alice and type a draft.
    fireEvent.click(within(sidebar).getByText('Green Earth Org / proj-alpha'))
    await waitFor(() => {
      expect(screen.getByPlaceholderText(en['cloud.composerPlaceholder'])).toBeTruthy()
    })
    fireEvent.change(screen.getByPlaceholderText(en['cloud.composerPlaceholder']), {
      target: { value: 'ALICE_ONLY_DRAFT' },
    })

    // 2. Settings switches enrollment to mem-bob on the SAME tenantId & projectCode!
    joined = {
      enrolled: true,
      organizationName: 'Green Earth Org',
      memberId: 'mem-bob',
      projects: [summaryAlpha],
    }
    act(() => {
      window.dispatchEvent(new CustomEvent(CLOUD_ENROLLMENT_CHANGED_EVENT))
    })
    // Active mem-alice panel exits cleanly to Home, and re-entering proj-alpha as mem-bob has an empty draft!
    await waitFor(() => {
      expect(screen.getByTestId('home-conversation')).toBeTruthy()
      expect(within(sidebar).getByText('Green Earth Org / proj-alpha')).toBeTruthy()
    })
    fireEvent.click(within(sidebar).getByText('Green Earth Org / proj-alpha'))
    await waitFor(() => {
      expect(
        screen.getByPlaceholderText<HTMLTextAreaElement>(en['cloud.composerPlaceholder']).value,
      ).toBe('')
    })

    // 3. Settings disconnects -> sidebar clears immediately!
    joined = { enrolled: false, organizationName: null, memberId: null, projects: [] }
    act(() => {
      window.dispatchEvent(new CustomEvent(CLOUD_ENROLLMENT_CHANGED_EVENT))
    })
    await waitFor(() => {
      expect(within(sidebar).queryByText('Green Earth Org / proj-alpha')).toBeNull()
      expect(screen.getByTestId('home-conversation')).toBeTruthy()
    })
  })
})

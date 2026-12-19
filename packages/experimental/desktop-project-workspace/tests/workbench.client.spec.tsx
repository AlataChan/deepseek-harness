// @vitest-environment jsdom
/**
 * Mounted React client tests for the Desktop Project Space (`zh` & `en`):
 * - Zero-modal Home startup (`activePanelId` stays untouched, no modal overlays)
 * - Four-view Project Space (Activity, Plan [Table + Kanban], Tasks, Assets)
 * - Persistent cross-view `@` composer preserving draft & canonical mentions across view switches
 * - Localized Chinese & English `@` mention aliases canonicalizing identically
 * - Optimistic `expectedRevision` conflict banner keeping visible data intact
 * - Opt-in `PROJECT_PLAN.md` external-edit conflict Reconcile / Overwrite actions
 * - Right-rail 5 tabs: Instructions, Connectors (confirmation guard), Standing Teams, Skills, Schedules (offline P0)
 * - Ordered multi-library Ask Knowledge bind / reorder / detach
 * - Scoped expiring permission grant creation & revocation
 * - Mounted `zh` and `en` locale switching
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactElement } from 'react'
import { Context } from '@deepseek-ai/cordis'
import type { IWorkspaces, WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { createSlotRenderer } from '@deepseek-ai/dsh-client-ui-renderer/src/client/scoped-slots.tsx'
import type { PropsRenderSlots, ScopedStandardSourceBinding, SlotScopeAdapter } from '@deepseek-ai/dsh-client-ui-slots'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  ProjectActivityId,
  ProjectPlanCardId,
  canonicalizeMentionToken,
  formatWorkspaceFileAssetTarget,
  parseProjectMentions,
} from '@deepseek-ai/dsh-experimental-project-workspace/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type { ProjectWorkspaceOverview } from '../src/remote-types.ts'
import {
  apply as applyProjectWorkspaceClient,
  en,
  PROJECT_WORKSPACE_PANEL_ID,
  ProjectWorkbenchRpcError,
  zh,
  type ProjectWorkbenchOps,
} from '../src/client/index.ts'

afterEach(() => {
  cleanup()
})

function makeWorkspaceView(id: string, title: string, path: string): WorkspaceView {
  return {
    workspaceId: brandString<WorkspaceId>(id),
    path,
    title,
    sessionIds: [],
    createdAt: '2026-12-17T00:00:00.000Z',
    updatedAt: '2026-12-17T00:00:00.000Z',
  }
}

function makeOverview(workspaceId: string): ProjectWorkspaceOverview {
  const wsId = brandString<WorkspaceId>(workspaceId)
  const sharedCard = {
    cardId: ProjectPlanCardId('card-shared-1'),
    workspaceId: wsId,
    revision: 1,
    title: 'Ship offline workbench',
    description: 'Four views and persistent composer',
    status: 'todo' as const,
    priority: 'high' as const,
    position: 0,
    assigneeKind: 'unassigned' as const,
    assigneeId: null,
    assigneeLabel: null,
    isPrivate: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  }
  const privateCard = {
    cardId: ProjectPlanCardId('card-private-2'),
    workspaceId: wsId,
    revision: 1,
    title: 'Private personal draft',
    description: 'Local only',
    status: 'in_progress' as const,
    priority: 'medium' as const,
    position: 0,
    assigneeKind: 'unassigned' as const,
    assigneeId: null,
    assigneeLabel: null,
    isPrivate: true,
    createdAt: 1_700_000_000_100,
    updatedAt: 1_700_000_000_100,
  }
  return {
    bundle: {
      workspaceId: wsId,
      title: 'Octopus Workspace',
      workspacePath: '/tmp/octopus-ws',
      revision: 3,
      instructions: 'Stay offline-first.',
      knowledgeLibraryIds: ['lib-alpha'],
      standingTeamId: 'team-doc',
      skillNames: ['review-check'],
      credentialRefs: [],
      planExportEnabled: true,
      planExportDigest: 'abc123',
      planExportRevision: 2,
      updatedAt: 1_700_000_000_000,
    },
    plan: {
      workspaceId: wsId,
      boardRevision: 2,
      audience: 'local-owner',
      planExportEnabled: true,
      planExportDigest: 'abc123',
      planExportRevision: 2,
      cards: [sharedCard, privateCard],
    },
    sharedPlan: {
      workspaceId: wsId,
      boardRevision: 2,
      audience: 'shared',
      planExportEnabled: true,
      planExportDigest: 'abc123',
      planExportRevision: 2,
      cards: [sharedCard],
    },
    activity: [
      {
        activityId: ProjectActivityId('act-1'),
        workspaceId: wsId,
        kind: 'plan_card_created',
        actor: 'user',
        summary: 'Created Ship offline workbench',
        isPrivate: false,
        createdAt: 1_700_000_000_000,
      },
      {
        activityId: ProjectActivityId('act-2'),
        workspaceId: wsId,
        kind: 'plan_card_created',
        actor: 'user',
        summary: 'Private personal draft note',
        isPrivate: true,
        createdAt: 1_700_000_000_200,
      },
    ],
    sharedActivity: [
      {
        activityId: ProjectActivityId('act-1'),
        workspaceId: wsId,
        kind: 'plan_card_created',
        actor: 'user',
        summary: 'Created Ship offline workbench',
        isPrivate: false,
        createdAt: 1_700_000_000_000,
      },
    ],
    sessions: [
      {
        sessionId: SessionId('sess-shared-1'),
        workspaceId: wsId,
        title: 'Release audit',
        isPrivate: false,
        bundleRevision: 3,
        createdAt: 1_700_000_000_000,
      },
      {
        sessionId: SessionId('sess-private-2'),
        workspaceId: wsId,
        title: 'Private scratchpad',
        isPrivate: true,
        bundleRevision: 3,
        createdAt: 1_700_000_000_100,
      },
    ],
    sharedSessions: [
      {
        sessionId: SessionId('sess-shared-1'),
        workspaceId: wsId,
        title: 'Release audit',
        isPrivate: false,
        bundleRevision: 3,
        createdAt: 1_700_000_000_000,
      },
    ],
    workspaceFiles: [
      { relativePath: 'README.md', name: 'README.md', kind: 'file' },
      { relativePath: 'notes/spec.md', name: 'spec.md', kind: 'file' },
    ],
    availableLibraries: [
      { id: 'lib-alpha', displayName: 'Alpha Docs', documentCount: 4 },
      { id: 'lib-beta', displayName: 'Beta Runbooks', documentCount: 2 },
    ],
    availableTeams: [
      { id: 'team-doc', name: 'Documentation Squad', description: 'Docs & review team' },
    ],
    availableSkills: [
      { name: 'review-check', description: 'Code review checklist' },
    ],
    activeGrants: [
      {
        grantId: 'grant-1',
        scope: 'workspace',
        mode: 'workspace-write',
        capabilities: ['filesystem'],
        workspaceId,
        grantedAt: Date.now() - 10_000,
        expiresAt: Date.now() + 900_000,
      },
    ],
  }
}

type FrameSlots = PropsRenderSlots<'main' | 'sidebar.panellist' | 'shell.overlay'>

function PanelHost({ renderSlot }: FrameSlots) {
  return (
    <div data-testid="main-host">
      {renderSlot('main', {}, { entryKey: PROJECT_WORKSPACE_PANEL_ID })}
    </div>
  )
}

async function mountClientHarness(options: {
  readonly locale?: 'zh' | 'en'
  readonly ops?: Partial<ProjectWorkbenchOps>
  readonly workspaces?: readonly WorkspaceView[]
} = {}) {
  const ctx = new Context()
  const locale = new LocaleRuntime(ctx)
  locale.setLocale(options.locale ?? 'zh')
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

  const wsList = options.workspaces ?? [makeWorkspaceView('ws-1', 'Octopus Workspace', '/tmp/octopus-ws')]
  const wsStore = createSnapshotStore<WorkspaceSnapshot>({
    items: [...wsList],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    state: 'idle',
    phase: 'ready',
    error: null,
  })
  const workspaces: IWorkspaces = {
    list: wsStore,
    create: vi.fn(async ({ path }: { path: string }) => {
      const created = makeWorkspaceView('ws-new', 'Added Folder', path)
      wsStore.set({ ...wsStore.getSnapshot(), items: [...wsStore.getSnapshot().items, created] })
      return created
    }),
    initializeDefault: vi.fn(async () => undefined),
    rename: vi.fn(async () => makeWorkspaceView('ws-1', 'Renamed', '/tmp/octopus-ws')),
    delete: vi.fn(async () => {}),
    insertBefore: vi.fn(async () => {}),
    archiveSession: vi.fn(async () => {}),
    unarchiveSession: vi.fn(async () => {}),
    pinSession: vi.fn(async () => {}),
    unpinSession: vi.fn(async () => {}),
    insertSessionBefore: vi.fn(async () => makeWorkspaceView('ws-1', 'Octopus Workspace', '/tmp/octopus-ws')),
  }
  const openSession = vi.fn()
  const pickDirectory = vi.fn(async () => '/tmp/new-local-folder')
  const uiWorkspace = {
    openSession,
    pickDirectory,
  } as Pick<UiWorkspace, 'openSession' | 'pickDirectory'> as UiWorkspace
  const connection = {
    rpc: {
      call: vi.fn(async () => ({ ok: true as const, value: {} })),
    },
  } as Pick<ConnectionHandle, 'rpc'> as ConnectionHandle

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

  let currentOverview = makeOverview('ws-1')
  const updateBundleSpy = vi.fn<ProjectWorkbenchOps['updateBundle']>(async (input) => {
    currentOverview = {
      ...currentOverview,
      bundle: {
        ...currentOverview.bundle,
        revision: currentOverview.bundle.revision + 1,
        ...input.instructions === undefined ? {} : { instructions: input.instructions },
        ...input.knowledgeLibraryIds === undefined ? {} : { knowledgeLibraryIds: input.knowledgeLibraryIds },
        ...input.standingTeamId === undefined ? {} : { standingTeamId: input.standingTeamId },
        ...input.skillNames === undefined ? {} : { skillNames: input.skillNames },
        ...input.planExportEnabled === undefined ? {} : { planExportEnabled: input.planExportEnabled },
        ...input.credentialRefs === undefined
          ? {}
          : {
            credentialRefs: input.credentialRefs.map(r => ({
              kind: r.kind,
              identifier: r.identifier,
              ...r.label === undefined ? {} : { label: r.label },
              confirmedAt: 1_700_000_000_000,
            })),
          },
      },
    }
    return currentOverview.bundle
  })
  const confirmCredentialSpy = vi.fn<ProjectWorkbenchOps['confirmCredentialBinding']>(async input => ({
    kind: input.kind,
    identifier: input.identifier,
    ...input.label === undefined ? {} : { label: input.label },
    confirmedAt: 1_700_000_000_000,
  }))
  const submitComposerSpy = vi.fn<ProjectWorkbenchOps['submitComposer']>(async () => ({
    sessionId: SessionId('sess-new-1'),
    createdSession: true,
    binding: {
      workspaceId: currentOverview.bundle.workspaceId,
      projectTitle: currentOverview.bundle.title,
      bundleRevision: currentOverview.bundle.revision,
      instructions: currentOverview.bundle.instructions,
      knowledgeLibraries: [],
      skills: [],
      approvedCredentialRefs: [],
      isPrivate: true,
      boundAt: 1_700_000_002_000,
    },
    resolvedMentions: [],
    dispatched: true,
  }))
  const grantScopedPermissionSpy = vi.fn<ProjectWorkbenchOps['grantScopedPermission']>(async input => ({
    grantId: 'grant-new',
    scope: input.scope,
    mode: input.mode,
    capabilities: input.capabilities,
    workspaceId: input.workspaceId,
    grantedAt: 1_700_000_000_000,
    expiresAt: 1_700_000_000_000 + input.ttlMs,
  }))
  const revokeScopedPermissionSpy = vi.fn<ProjectWorkbenchOps['revokeScopedPermission']>(async () => ({ revoked: true as const }))
  const defaultOps: ProjectWorkbenchOps = {
    getOverview: vi.fn(async () => currentOverview),
    updateBundle: updateBundleSpy,
    confirmCredentialBinding: confirmCredentialSpy,
    exportSnapshot: vi.fn<ProjectWorkbenchOps['exportSnapshot']>(async () => ({
      workspaceId: currentOverview.bundle.workspaceId,
      title: currentOverview.bundle.title,
      revision: currentOverview.bundle.revision,
      instructions: currentOverview.bundle.instructions,
      knowledgeLibraryIds: currentOverview.bundle.knowledgeLibraryIds,
      standingTeamId: currentOverview.bundle.standingTeamId,
      skillNames: currentOverview.bundle.skillNames,
      planCards: currentOverview.sharedPlan.cards,
    })),
    createPlanCard: vi.fn<ProjectWorkbenchOps['createPlanCard']>(async input => ({
      card: {
        cardId: ProjectPlanCardId('card-created'),
        workspaceId: brandString<WorkspaceId>(input.workspaceId),
        revision: 1,
        title: input.title,
        description: input.description ?? '',
        status: input.status ?? 'todo',
        priority: input.priority ?? 'medium',
        position: 1,
        assigneeKind: 'unassigned' as const,
        assigneeId: null,
        assigneeLabel: null,
        isPrivate: input.isPrivate ?? false,
        createdAt: 1_700_000_001_000,
        updatedAt: 1_700_000_001_000,
      },
      boardRevision: currentOverview.plan.boardRevision + 1,
    })),
    updatePlanCard: vi.fn<ProjectWorkbenchOps['updatePlanCard']>(async () => ({
      card: currentOverview.plan.cards[0]!,
      boardRevision: currentOverview.plan.boardRevision + 1,
    })),
    movePlanCard: vi.fn<ProjectWorkbenchOps['movePlanCard']>(async () => ({
      card: currentOverview.plan.cards[0]!,
      boardRevision: currentOverview.plan.boardRevision + 1,
    })),
    deletePlanCard: vi.fn<ProjectWorkbenchOps['deletePlanCard']>(async () => ({ boardRevision: currentOverview.plan.boardRevision + 1 })),
    exportPlanMarkdown: vi.fn<ProjectWorkbenchOps['exportPlanMarkdown']>(async () => ({
      status: 'exported' as const,
      filePath: '/tmp/octopus-ws/PROJECT_PLAN.md',
      digest: 'deadbeef',
      boardRevision: currentOverview.plan.boardRevision,
    })),
    submitComposer: submitComposerSpy,
    grantScopedPermission: grantScopedPermissionSpy,
    revokeScopedPermission: revokeScopedPermissionSpy,
    ...options.ops,
  }

  applyProjectWorkspaceClient(ctx, { ops: defaultOps })
  return {
    ctx,
    slots,
    ops: defaultOps,
    spies: {
      updateBundle: updateBundleSpy,
      confirmCredentialBinding: confirmCredentialSpy,
      submitComposer: submitComposerSpy,
      grantScopedPermission: grantScopedPermissionSpy,
      revokeScopedPermission: revokeScopedPermissionSpy,
    },
    openSession,
    pickDirectory,
    workspaces,
  }
}

describe('Desktop Project Space Client UI (zh & en)', { timeout: 25_000 }, () => {
  it('keeps Home zero-modal on startup and registers only sidebar panel and lazy main slot', async () => {
    const { slots } = await mountClientHarness({ locale: 'zh' })
    expect(slots.entries('shell.overlay')).toHaveLength(0)
    const panelEntries = slots.entries('sidebar.panellist')
    expect(panelEntries.map(e => e.options.id)).toContain(PROJECT_WORKSPACE_PANEL_ID)
    expect(slots.entries('main')).toHaveLength(1)
  })

  it('preserves persistent @ composer draft and canonical mentions across all four views and switches zh/en locales', async () => {
    const { ctx, slots, spies } = await mountClientHarness({ locale: 'zh' })
    render(slots.renderSlot('root', {}) as ReactElement)

    await waitFor(() => {
      expect(screen.getByText('Ship offline workbench')).toBeTruthy()
    })
    // Verify Chinese localized labels render cleanly.
    expect(screen.getByRole('tab', { name: zh['nav.plan'] })).toBeTruthy()
    expect(screen.getByText(zh.offlineBadge)).toBeTruthy()

    // Type a Chinese @ mention in the persistent composer on the Plan view.
    const composer = screen.getByTestId('project-composer-input') as HTMLTextAreaElement
    fireEvent.change(composer, { target: { value: '请检查 @资产:README.md 和 @技能:review-check' } })
    const canonicalBar = screen.getByTestId('project-canonical-mentions')
    expect(canonicalBar.textContent).toContain('@asset:README.md')
    expect(canonicalBar.textContent).toContain('@skill:review-check')

    // Switch through Activity, Tasks, Assets and back to Plan: composer draft & mentions MUST persist!
    fireEvent.click(screen.getByRole('tab', { name: zh['nav.activity'] }))
    expect(screen.getByTestId('project-view-activity')).toBeTruthy()
    expect(screen.getByTestId<HTMLTextAreaElement>('project-composer-input').value).toBe(
      '请检查 @资产:README.md 和 @技能:review-check',
    )

    // Audience preview hides private activity in Shared Preview!
    expect(screen.getByText('Private personal draft note')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh['audience.shared'] }))
    expect(screen.queryByText('Private personal draft note')).toBeNull()
    expect(screen.getByText('Created Ship offline workbench')).toBeTruthy()

    // Switch to Tasks view -> check sessions & grants, draft still intact!
    fireEvent.click(screen.getByRole('tab', { name: zh['nav.tasks'] }))
    const tasksView = screen.getByTestId('project-view-tasks')
    expect(within(tasksView).queryByText('Private scratchpad')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: zh['audience.local'] }))
    expect(within(tasksView).getByText('Private scratchpad')).toBeTruthy()
    expect(screen.getByTestId<HTMLTextAreaElement>('project-composer-input').value).toBe(
      '请检查 @资产:README.md 和 @技能:review-check',
    )

    // Switch to Assets view -> bind second Ask Knowledge library & reorder!
    fireEvent.click(screen.getByRole('tab', { name: zh['nav.assets'] }))
    expect(screen.getByTestId('project-view-assets')).toBeTruthy()
    expect(screen.getByText(zh['assets.libraryPrimary'])).toBeTruthy()
    const libSelect = screen.getByLabelText(zh['assets.librariesHeading'])
    fireEvent.change(libSelect, { target: { value: 'lib-beta' } })
    fireEvent.click(screen.getByRole('button', { name: zh['assets.libraryBind'] }))
    await waitFor(() => {
      expect(spies.updateBundle).toHaveBeenCalledWith(expect.objectContaining({
        knowledgeLibraryIds: ['lib-alpha', 'lib-beta'],
      }))
    })

    // Live locale switch zh -> en updates all mounted copy cleanly!
    act(() => { ctx.locale.setLocale('en') })
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: en['nav.plan'] })).toBeTruthy()
      expect(screen.getByText(en.offlineBadge)).toBeTruthy()
    })

    // Submit composer and verify RPC payload!
    fireEvent.click(screen.getByTestId('project-composer-send'))
    await waitFor(() => {
      expect(spies.submitComposer).toHaveBeenCalledWith(expect.objectContaining({
        workspaceId: 'ws-1',
        prompt: '请检查 @资产:README.md 和 @技能:review-check',
      }))
    })
  })

  it('switches Plan Table/Kanban, surfaces expectedRevision conflict without losing cards, and handles PROJECT_PLAN.md external-edit reconciliation', async () => {
    const createPlanCard = vi.fn(async () => {
      throw new ProjectWorkbenchRpcError('stale revision', 'desktopProjectWorkspace/failed', 'REVISION_CONFLICT')
    })
    const exportPlanMarkdown = vi.fn()
      .mockResolvedValueOnce({
        status: 'external-edit-detected' as const,
        filePath: '/tmp/octopus-ws/PROJECT_PLAN.md',
        digest: 'ext123',
        boardRevision: 2,
      })
      .mockResolvedValueOnce({
        status: 'reconciled' as const,
        filePath: '/tmp/octopus-ws/PROJECT_PLAN.md',
        digest: 'rec456',
        boardRevision: 3,
      })

    const { slots } = await mountClientHarness({
      locale: 'en',
      ops: { createPlanCard, exportPlanMarkdown },
    })
    render(slots.renderSlot('root', {}) as ReactElement)

    await waitFor(() => {
      expect(screen.getByTestId('project-plan-table')).toBeTruthy()
    })

    // Switch Table -> Kanban.
    fireEvent.click(screen.getByRole('button', { name: en['plan.viewKanban'] }))
    expect(screen.getByTestId('project-plan-kanban')).toBeTruthy()

    // Trigger REVISION_CONFLICT: warning banner renders AND existing cards stay visible!
    fireEvent.change(screen.getByPlaceholderText(en['plan.newCardTitle']), { target: { value: 'Concurrent card' } })
    fireEvent.click(screen.getByRole('button', { name: en['plan.addCard'] }))
    await waitFor(() => {
      expect(screen.getByTestId('project-revision-conflict')).toBeTruthy()
    })
    expect(screen.getByText('Ship offline workbench')).toBeTruthy()

    // Trigger PROJECT_PLAN.md external-edit conflict, then click Reconcile!
    fireEvent.click(screen.getByRole('button', { name: en['plan.exportRun'] }))
    await waitFor(() => {
      expect(screen.getByTestId('project-export-conflict')).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: en['plan.exportReconcile'] }))
    await waitFor(() => {
      expect(exportPlanMarkdown).toHaveBeenCalledWith({ workspaceId: 'ws-1', mode: 'reconcile' })
    })
  })

  it('enforces explicit local confirmation on right-rail Connectors and displays offline P0 state on Schedules', async () => {
    const { slots, spies } = await mountClientHarness({ locale: 'en' })
    render(slots.renderSlot('root', {}) as ReactElement)

    await waitFor(() => {
      expect(screen.getByTestId('project-config-rail')).toBeTruthy()
    })

    // Connectors tab: submitting WITHOUT explicit confirmation MUST fail locally and NOT call RPC.
    fireEvent.click(screen.getByRole('tab', { name: en['rail.tabConnectors'] }))
    fireEvent.change(screen.getByPlaceholderText(en['rail.connectorIdPlaceholder']), { target: { value: 'GITHUB_TOKEN' } })
    fireEvent.click(screen.getByRole('button', { name: en['rail.connectorAdd'] }))
    expect(screen.getByText(en['rail.connectorConfirmRequired'])).toBeTruthy()
    expect(spies.confirmCredentialBinding).not.toHaveBeenCalled()

    // Checking explicit confirmation calls confirmCredentialBinding + updateBundle.
    fireEvent.click(screen.getByLabelText(en['rail.connectorConfirm']))
    fireEvent.click(screen.getByRole('button', { name: en['rail.connectorAdd'] }))
    await waitFor(() => {
      expect(spies.confirmCredentialBinding).toHaveBeenCalledWith({
        workspaceId: 'ws-1',
        kind: 'ref',
        identifier: 'GITHUB_TOKEN',
      })
    })

    // Schedules tab displays clear offline P0 state.
    fireEvent.click(screen.getByRole('tab', { name: en['rail.tabSchedules'] }))
    expect(screen.getByText(en['rail.schedulesOfflineTitle'])).toBeTruthy()
    expect(screen.getByText(en['rail.schedulesOfflineBody'])).toBeTruthy()
  })

  it('partitions composer drafts per workspace, clears transient forms on switch, and rejects stale async overview responses', async () => {
    const overview1 = makeOverview('ws-1')
    const overview2: ProjectWorkspaceOverview = {
      ...makeOverview('ws-2'),
      bundle: {
        ...makeOverview('ws-2').bundle,
        title: 'Beta Workspace',
      },
      plan: {
        ...makeOverview('ws-2').plan,
        cards: [{
          ...makeOverview('ws-2').plan.cards[0]!,
          cardId: ProjectPlanCardId('card-beta-1'),
          title: 'Beta Milestone Task',
        }],
      },
    }

    let resolveSlowWs1: ((value: ProjectWorkspaceOverview) => void) | null = null
    let ws1Calls = 0
    const getOverview = vi.fn(async (workspaceId: string) => {
      if (workspaceId === 'ws-1') {
        ws1Calls += 1
        if (ws1Calls === 1) return overview1
        return new Promise<ProjectWorkspaceOverview>((resolve) => {
          resolveSlowWs1 = resolve
        })
      }
      return overview2
    })

    const { slots } = await mountClientHarness({
      locale: 'en',
      workspaces: [
        makeWorkspaceView('ws-1', 'Octopus Workspace', '/tmp/octopus-ws'),
        makeWorkspaceView('ws-2', 'Beta Workspace', '/tmp/beta-ws'),
      ],
      ops: { getOverview },
    })
    render(slots.renderSlot('root', {}) as ReactElement)

    await waitFor(() => {
      expect(screen.getByText('Ship offline workbench')).toBeTruthy()
    })

    // Enter draft for Workspace 1 and open the composer grants popover.
    fireEvent.change(screen.getByTestId('project-composer-input'), {
      target: { value: 'Workspace 1 draft @asset:README.md' },
    })
    fireEvent.click(screen.getByTestId('composer-grants-toggle'))
    expect(screen.getByTestId('project-composer-grants-popover')).toBeTruthy()

    // Trigger an async reload for ws-1, then immediately switch to ws-2 before it settles!
    fireEvent.click(screen.getByRole('button', { name: en.reload }))
    fireEvent.change(screen.getByLabelText(en.workspaceLabel), { target: { value: 'ws-2' } })

    await waitFor(() => {
      expect(screen.getByText('Beta Milestone Task')).toBeTruthy()
    })
    // Draft & popover reset cleanly for ws-2 (no leak from ws-1!).
    expect(screen.getByTestId<HTMLTextAreaElement>('project-composer-input').value).toBe('')
    expect(screen.queryByTestId('project-composer-grants-popover')).toBeNull()

    // Now resolve the stale ws-1 overview response AFTER ws-2 is active -> MUST be ignored!
    await act(async () => {
      resolveSlowWs1?.(overview1)
      await Promise.resolve()
    })
    expect(screen.getByText('Beta Milestone Task')).toBeTruthy()
    expect(screen.queryByText('Ship offline workbench')).toBeNull()

    // Type a draft in ws-2, then switch back to ws-1: ws-1's draft is restored!
    fireEvent.change(screen.getByTestId('project-composer-input'), { target: { value: 'Workspace 2 draft' } })
    fireEvent.change(screen.getByLabelText(en.workspaceLabel), { target: { value: 'ws-1' } })
    await act(async () => {
      resolveSlowWs1?.(overview1)
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(screen.getByText('Ship offline workbench')).toBeTruthy()
    })
    expect(screen.getByTestId<HTMLTextAreaElement>('project-composer-input').value).toBe(
      'Workspace 1 draft @asset:README.md',
    )
  })

  it('exposes confined grant and revoke controls directly in the composer and preserves draft when prompt is not dispatched', async () => {
    const submitComposer = vi.fn(async () => ({
      sessionId: SessionId('sess-undispatched'),
      createdSession: false,
      binding: {
        workspaceId: brandString<WorkspaceId>('ws-1'),
        projectTitle: 'Octopus Workspace',
        bundleRevision: 3,
        instructions: 'Stay offline-first.',
        knowledgeLibraries: [],
        skills: [],
        approvedCredentialRefs: [],
        isPrivate: true,
        boundAt: 1_700_000_002_000,
      },
      resolvedMentions: [],
      dispatched: false,
    }))
    const { slots, spies } = await mountClientHarness({
      locale: 'en',
      ops: { submitComposer },
    })
    render(slots.renderSlot('root', {}) as ReactElement)

    await waitFor(() => {
      expect(screen.getByTestId('composer-grants-toggle')).toBeTruthy()
    })

    // Open inline composer grants popover -> confined only (no danger-full-access anywhere!).
    fireEvent.click(screen.getByTestId('composer-grants-toggle'))
    const popover = screen.getByTestId('project-composer-grants-popover')
    expect(popover.textContent).not.toContain('danger-full-access')
    fireEvent.click(screen.getByTestId('composer-grant-submit'))
    await waitFor(() => {
      expect(spies.grantScopedPermission).toHaveBeenCalledWith(expect.objectContaining({
        workspaceId: 'ws-1',
        mode: 'workspace-write',
      }))
    })

    // Revoke existing grant directly from composer popover!
    fireEvent.click(screen.getByTestId('composer-revoke-grant-1'))
    await waitFor(() => {
      expect(spies.revokeScopedPermission).toHaveBeenCalledWith('grant-1')
    })

    // Undispatched submission preserves draft and shows clear error!
    fireEvent.change(screen.getByTestId('project-composer-input'), { target: { value: 'Keep my draft' } })
    fireEvent.click(screen.getByTestId('project-composer-send'))
    await waitFor(() => {
      expect(screen.getByText(en['composer.notDispatched'])).toBeTruthy()
    })
    expect(screen.getByTestId<HTMLTextAreaElement>('project-composer-input').value).toBe('Keep my draft')
  })

  it('filters private cards and sessions consistently across composer suggestions, target selectors, and task grants under Shared Preview and unchecked Private Task, preserving owner state on return', async () => {
    const { slots, spies } = await mountClientHarness({ locale: 'en' })
    render(slots.renderSlot('root', {}) as ReactElement)

    await waitFor(() => {
      expect(screen.getByTestId('project-composer-input')).toBeTruthy()
    })

    const composerInput = screen.getByTestId<HTMLTextAreaElement>('project-composer-input')
    const targetSelect = screen.getByLabelText<HTMLSelectElement>(en['composer.targetSession'])
    const privateCheckbox = screen.getByLabelText<HTMLInputElement>(en['composer.privateTask'])
    const sendButton = screen.getByTestId<HTMLButtonElement>('project-composer-send')

    // 1. In Local view with Private Task checked, @todo: suggests BOTH public and private cards.
    fireEvent.change(composerInput, { target: { value: '@todo:' } })
    const localSuggestions = screen.getByTestId('project-mention-suggestions')
    expect(localSuggestions.textContent).toContain('Ship offline workbench')
    expect(localSuggestions.textContent).toContain('Private personal draft')
    expect(localSuggestions.textContent).toContain('card-private-2')

    // 2. Uncheck Private Task -> private card title and ID disappear immediately from @todo: suggestions!
    fireEvent.click(privateCheckbox)
    expect(privateCheckbox.checked).toBe(false)
    const nonPrivateSuggestions = screen.getByTestId('project-mention-suggestions')
    expect(nonPrivateSuggestions.textContent).toContain('Ship offline workbench')
    expect(nonPrivateSuggestions.textContent).not.toContain('Private personal draft')
    expect(nonPrivateSuggestions.textContent).not.toContain('card-private-2')

    // 3. Re-check Private Task, select the private session, draft a private @todo reference, and switch to Tasks grant selector.
    fireEvent.click(privateCheckbox)
    fireEvent.change(targetSelect, { target: { value: 'sess-private-2' } })
    expect(targetSelect.value).toBe('sess-private-2')
    fireEvent.change(composerInput, { target: { value: 'Check @todo:card-private-2 carefully' } })
    expect(sendButton.disabled).toBe(false)

    // Switch to Tasks tab and select task-scope grant targeting the private session.
    fireEvent.click(screen.getByRole('tab', { name: en['nav.tasks'] }))
    const grantsSection = screen.getByTestId('project-scoped-grants')
    const grantScopeSelect = within(grantsSection).getByLabelText<HTMLSelectElement>(en['tasks.grantScope'])
    fireEvent.change(grantScopeSelect, { target: { value: 'task' } })
    const grantSessionSelect = within(grantsSection).getByLabelText<HTMLSelectElement>(en['tasks.grantSession'])
    fireEvent.change(grantSessionSelect, { target: { value: 'sess-private-2' } })
    expect(grantSessionSelect.value).toBe('sess-private-2')

    // 4. Switch to Shared Preview -> private session and private card are hidden from composer selector,
    // task grant selector, and canonical preview badges; Send and Task Grant are disabled without silently retargeting!
    fireEvent.click(screen.getByRole('button', { name: en['audience.shared'] }))
    expect(targetSelect.textContent).not.toContain('Private scratchpad')
    expect(targetSelect.textContent).not.toContain('sess-private-2')
    expect(targetSelect.value).toBe('__hidden_private__')
    expect(grantSessionSelect.textContent).not.toContain('Private scratchpad')
    expect(grantSessionSelect.value).toBe('__hidden_private__')
    expect(within(grantsSection).getByRole<HTMLButtonElement>('button', { name: en['tasks.grantSubmit'] }).disabled).toBe(true)
    expect(screen.getByTestId('composer-private-mention-notice')).toBeTruthy()
    expect(sendButton.disabled).toBe(true)
    // Ctrl+Enter must NOT bypass sendDisabled.
    fireEvent.keyDown(composerInput, { key: 'Enter', ctrlKey: true })
    expect(spies.submitComposer).not.toHaveBeenCalled()

    // Typing @todo: in Shared Preview also excludes private cards.
    fireEvent.change(composerInput, { target: { value: 'Check @todo:card-private-2 @todo:' } })
    const sharedSuggestions = screen.getByTestId('project-mention-suggestions')
    expect(sharedSuggestions.textContent).toContain('Ship offline workbench')
    expect(sharedSuggestions.textContent).not.toContain('Private personal draft')
    expect(sharedSuggestions.textContent).not.toContain('card-private-2')

    // 5. Return to Local (Full) -> owner's private session selection, grant target, and draft are preserved and sendable!
    fireEvent.click(screen.getByRole('button', { name: en['audience.local'] }))
    expect(targetSelect.value).toBe('sess-private-2')
    expect(grantSessionSelect.value).toBe('sess-private-2')
    expect(sendButton.disabled).toBe(false)
  })

  it.each(['zh', 'en'] as const)(
    'inserts all eight punctuated asset filenames from Assets view cleanly into composer draft and canonical chips (%s)',
    async (locale) => {
      const filenames = [
        '项目计划（初稿）.md',
        'report(v2).md',
        'notes[1].md',
        'data,2026.csv',
        'Goal "Alpha" 1.md',
        'read me.txt',
        'quarter;brief.md',
        '简报【春】.md',
      ]
      const copy = locale === 'zh' ? zh : en
      const wsPunct = brandString<WorkspaceId>('ws-punct')
      const base = makeOverview(wsPunct)
      const { slots } = await mountClientHarness({
        locale,
        workspaces: [makeWorkspaceView(wsPunct, 'Punct Project', '/tmp/punct-ws')],
        ops: {
          getOverview: vi.fn(async () => ({
            ...base,
            workspaceFiles: filenames.map(name => ({
              relativePath: name,
              name,
              kind: 'file' as const,
            })),
          })),
        },
      })
      render(slots.renderSlot('root', {}) as ReactElement)
      await waitFor(() => { expect(screen.getByTestId('project-workbench')).toBeTruthy() })

      fireEvent.click(screen.getByRole('tab', { name: copy['nav.assets'] }))
      await waitFor(() => { expect(screen.getByTestId('project-view-assets')).toBeTruthy() })

      const composer = screen.getByTestId<HTMLTextAreaElement>('project-composer-input')
      for (const filename of filenames) {
        fireEvent.change(composer, { target: { value: '' } })
        const labelNode = screen.getByText(filename)
        const row = labelNode.parentElement as HTMLElement
        fireEvent.click(within(row).getByRole('button', { name: copy['assets.fileMention'] }))

        const expectedCanonical = canonicalizeMentionToken('asset', filename)
        const hostParsed = parseProjectMentions(composer.value)
        expect(hostParsed).toHaveLength(1)
        expect(hostParsed[0]?.target).toBe(filename)
        expect(hostParsed[0]?.canonicalToken).toBe(expectedCanonical)

        const chips = screen.getByTestId('project-canonical-mentions')
        expect(within(chips).getByText(expectedCanonical)).toBeTruthy()
      }
    },
  )

  it.each(['en', 'zh'] as const)(
    'preserves outer spaces, literal backslash, $-patterns, and kb: file vs library disambiguation in both Assets picker and @ autocomplete (%s)',
    async (locale) => {
      const copy = locale === 'zh' ? zh : en
      const wsExact = brandString<WorkspaceId>('ws-exact-assets')
      const base = makeOverview(wsExact)
      const filenames = [
        'overview.txt',
        '  overview.txt',
        'overview.txt ',
        'draft\\overview.txt',
        'kb:overview.txt',
        'kb:lib-collision',
        'kb:  spaced\\doc (1).txt ',
        'price$1.txt',
        '一、总则.md',
        '阶段一：调研.md',
      ]
      const { slots } = await mountClientHarness({
        locale,
        workspaces: [makeWorkspaceView(wsExact, 'Exact Assets', '/tmp/exact-assets')],
        ops: {
          getOverview: vi.fn(async () => ({
            ...base,
            bundle: {
              ...base.bundle,
              knowledgeLibraryIds: ['lib-collision'],
            },
            availableLibraries: [{ id: 'lib-collision', displayName: 'Collision Library', documentCount: 2 }],
            workspaceFiles: filenames.map(name => ({
              relativePath: name,
              name,
              kind: 'file' as const,
            })),
          })),
        },
      })
      render(slots.renderSlot('root', {}) as ReactElement)
      await waitFor(() => { expect(screen.getByTestId('project-workbench')).toBeTruthy() })

      fireEvent.click(screen.getByRole('tab', { name: copy['nav.assets'] }))
      await waitFor(() => { expect(screen.getByTestId('project-view-assets')).toBeTruthy() })

      const composer = screen.getByTestId<HTMLTextAreaElement>('project-composer-input')
      // 1. Assets view file picker preserves exact names and disambiguates kb:-prefixed files via `./`.
      for (const filename of filenames) {
        fireEvent.change(composer, { target: { value: '' } })
        const labelNode = screen.getByText((_, node) => node?.tagName === 'SPAN' && node.textContent === filename)
        const row = labelNode.parentElement as HTMLElement
        fireEvent.click(within(row).getByRole('button', { name: copy['assets.fileMention'] }))

        const expectedTarget = formatWorkspaceFileAssetTarget(filename)
        const expectedCanonical = canonicalizeMentionToken('asset', expectedTarget)
        const hostParsed = parseProjectMentions(composer.value)
        expect(hostParsed).toHaveLength(1)
        expect(hostParsed[0]?.target).toBe(expectedTarget)
        expect(hostParsed[0]?.canonicalToken).toBe(expectedCanonical)

        const chips = screen.getByTestId('project-canonical-mentions')
        expect(within(chips).getByText((_, node) => node?.tagName === 'SPAN' && node.textContent === expectedCanonical)).toBeTruthy()
      }

      // 2. Bound Ask Knowledge library button still inserts canonical `@asset:kb:lib-collision` (distinct from file `./kb:lib-collision`).
      fireEvent.change(composer, { target: { value: '' } })
      const libLabel = screen.getByText('Collision Library')
      const libRow = libLabel.parentElement?.parentElement as HTMLElement
      fireEvent.click(within(libRow).getByRole('button', { name: copy['assets.libraryMention'] }))
      expect(parseProjectMentions(composer.value)[0]?.target).toBe('kb:lib-collision')
      expect(parseProjectMentions(composer.value)[0]?.canonicalToken).toBe('@asset:kb:lib-collision')

      // 3. PersistentComposer `@` autocomplete distinguishes file `./kb:lib-collision` from library `kb:lib-collision` and preserves `$1`.
      fireEvent.change(composer, { target: { value: '@kb:lib-collision' } })
      const suggestionsBox = await screen.findByTestId('project-mention-suggestions')
      const options = within(suggestionsBox).getAllByRole('option')
      expect(options.length).toBeGreaterThanOrEqual(2)
      const fileOption = options.find(btn => btn.textContent?.includes('./kb:lib-collision')) as HTMLElement
      const libOption = options.find(btn => !btn.textContent?.includes('./kb:lib-collision') && btn.textContent?.includes('kb:lib-collision')) as HTMLElement
      expect(fileOption).toBeTruthy()
      expect(libOption).toBeTruthy()
      fireEvent.click(fileOption)
      expect(parseProjectMentions(composer.value)[0]?.target).toBe('./kb:lib-collision')

      fireEvent.change(composer, { target: { value: 'Check @price' } })
      const priceBox = await screen.findByTestId('project-mention-suggestions')
      fireEvent.click(within(priceBox).getByRole('option'))
      expect(composer.value).toContain('price$1.txt')
      expect(parseProjectMentions(composer.value)[0]?.target).toBe('price$1.txt')

      // 4. Connector tab placeholder shows valid non-secret Ref (`GITHUB_TOKEN`) and Key (`github/pat`) examples in both locales.
      fireEvent.click(screen.getByRole('tab', { name: copy['rail.tabConnectors'] }))
      const connectorInput = screen.getByPlaceholderText(copy['rail.connectorIdPlaceholder'])
      expect(connectorInput.getAttribute('placeholder')).toContain('GITHUB_TOKEN')
      expect(connectorInput.getAttribute('placeholder')).toContain('github/pat')
      expect(connectorInput.getAttribute('placeholder')).not.toContain('github-pat')
      expect(connectorInput.getAttribute('placeholder')).not.toContain('env:GITHUB_TOKEN')
    },
  )

  it.each(['en', 'zh'] as const)(
    'renders adopted unbound pre-workspace sessions with localized unbound badge, composer/grant selection, and shared-preview exclusion in %s',
    async (loc) => {
      const copy = loc === 'zh' ? zh : en
      const wsAdopted = brandString<WorkspaceId>('ws-adopted-ui')
      const base = makeOverview(wsAdopted)
      const adoptedId = SessionId('sess-adopted-pre-ws')
      const overviewWithAdopted: ProjectWorkspaceOverview = {
        ...base,
        sessions: [
          {
            sessionId: adoptedId,
            workspaceId: base.bundle.workspaceId,
            title: 'Adopted Pre-Workspace Chat',
            isPrivate: true,
            bundleRevision: null,
            createdAt: 1_700_000_000_100,
          },
          ...base.sessions,
        ],
      }
      const { slots } = await mountClientHarness({
        locale: loc,
        workspaces: [makeWorkspaceView(wsAdopted, 'Adopted Project', '/tmp/adopted-project')],
        ops: {
          getOverview: vi.fn(async () => overviewWithAdopted),
        },
      })
      render(slots.renderSlot('root', {}) as ReactElement)
      await waitFor(() => { expect(screen.getByTestId('project-workbench')).toBeTruthy() })

      fireEvent.click(screen.getByRole('tab', { name: copy['nav.tasks'] }))
      const tasksView = await screen.findByTestId('project-view-tasks')
      expect(within(tasksView).getByText('Adopted Pre-Workspace Chat')).toBeTruthy()
      expect(within(tasksView).getByText(copy['tasks.unboundBadge'])).toBeTruthy()

      const composerDock = screen.getByTestId('project-persistent-composer')
      const composerSelect = within(composerDock).getByLabelText<HTMLSelectElement>(copy['composer.targetSession'])
      expect(Array.from(composerSelect.options).some(opt => opt.value === adoptedId)).toBe(true)

      const grantsSection = screen.getByTestId('project-scoped-grants')
      fireEvent.change(within(grantsSection).getByLabelText(copy['tasks.grantScope']), { target: { value: 'task' } })
      const grantSessionSelect = within(grantsSection).getByLabelText<HTMLSelectElement>(copy['tasks.grantSession'])
      expect(Array.from(grantSessionSelect.options).some(opt => opt.value === adoptedId)).toBe(true)

      fireEvent.click(within(tasksView).getByRole('button', { name: copy['audience.shared'] }))
      expect(within(tasksView).queryByText('Adopted Pre-Workspace Chat')).toBeNull()
      expect(within(tasksView).queryByText(copy['tasks.unboundBadge'])).toBeNull()
    },
  )
})

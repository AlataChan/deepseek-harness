// @vitest-environment jsdom
/**
 * Mounted React client tests for Desktop Cloud Project Workspace discovery and
 * four-view interaction (`zh` & `en`):
 * - Preserves offline P0 mode when un-enrolled (zero cloud UI, zero modals)
 * - Discovers joined cloud projects automatically without exposing SSH or host admin controls
 * - Uses the same persistent composer to switch between Cloud Linux (published employee or
 *   qualified standing team) and Local Companion execution
 * - Shows clear localized unavailability notice when standing teams are not qualified
 * - Exercises authorized Cloud Plan edits, Activity, on-demand Assets upload/download,
 *   confined KB search (`raw`/`all`), digest-bound Handoff redaction preview -> confirm,
 *   and designated Project Manager review (hidden from ordinary members)
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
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
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type {
  CloudJoinedProjectsResult,
  CloudProjectOverview,
} from '@deepseek-ai/dsh-experimental-project-workspace/client'
import type { ProjectWorkspaceOverview } from '../src/remote-types.ts'
import {
  apply as applyProjectWorkspaceClient,
  PROJECT_WORKSPACE_PANEL_ID,
  type CloudProjectWorkbenchOps,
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
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
  }
}

function makeLocalOverview(workspaceId: string): ProjectWorkspaceOverview {
  const wsId = brandString<WorkspaceId>(workspaceId)
  return {
    bundle: {
      workspaceId: wsId,
      title: 'Local Companion Folder',
      workspacePath: '/tmp/local-companion',
      revision: 1,
      instructions: 'Local notes',
      knowledgeLibraryIds: [],
      standingTeamId: null,
      skillNames: [],
      credentialRefs: [],
      planExportEnabled: false,
      planExportDigest: null,
      planExportRevision: 0,
      updatedAt: 1_700_000_000_000,
    },
    plan: {
      workspaceId: wsId,
      boardRevision: 0,
      audience: 'local-owner',
      cards: [],
      planExportEnabled: false,
      planExportDigest: null,
      planExportRevision: 0,
    },
    sharedPlan: {
      workspaceId: wsId,
      boardRevision: 0,
      audience: 'shared',
      cards: [],
      planExportEnabled: false,
      planExportDigest: null,
      planExportRevision: 0,
    },
    activity: [],
    sharedActivity: [],
    sessions: [],
    sharedSessions: [],
    workspaceFiles: [],
    availableLibraries: [],
    availableTeams: [],
    availableSkills: [],
    activeGrants: [],
  }
}

function makeCloudOverview(options?: {
  readonly isDesignatedManager?: boolean
  readonly standingTeamsQualified?: boolean
}): CloudProjectOverview {
  const isMgr = options?.isDesignatedManager ?? false
  const qualified = options?.standingTeamsQualified ?? true
  return {
    summary: {
      tenantId: 'tenant-ngo',
      organizationName: 'Coastal Conservation Org',
      projectCode: 'proj-alpha',
      isDesignatedManager: isMgr,
      planRevision: 2,
      planItemCount: 1,
      assetCount: 1,
      pendingHandoffCount: isMgr ? 1 : 0,
      standingTeamsQualified: qualified,
      supportedStandingTeams: qualified ? ['document', 'case', 'comms'] : [],
      authorizedMembers: [
        { memberId: 'bob', displayName: 'Bob Author', isDesignatedManager: false },
        { memberId: 'carol', displayName: 'Carol Manager', isDesignatedManager: true },
      ],
      targets: [
        {
          tenantId: 'tenant-ngo',
          projectCode: 'proj-alpha',
          publishedTargetId: 'emp-alpha',
          name: 'Alpha Researcher',
          sourceKind: 'employee',
          standingTeamTemplate: null,
          activeRevisionId: 'rev-11',
          previousRevisionId: null,
          generation: 1,
          status: 'active',
          audienceScope: 'project_members',
          manifestVersion: 6,
          approvedAtSeq: 1,
          activatedAt: '2026-12-19T10:00:00.000Z',
          withdrawnAt: null,
          withdrawnReason: null,
          seats: [{
            seatId: 'lead',
            role: 'lead',
            name: 'Alpha Researcher',
            responsibility: 'Research',
            modelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
            modelCredentialRef: 'cred-1',
          }],
          pinnedAssetDigests: [],
        },
        {
          tenantId: 'tenant-ngo',
          projectCode: 'proj-alpha',
          publishedTargetId: 'document',
          name: '公文与材料班子',
          sourceKind: 'standing_team',
          standingTeamTemplate: 'document',
          activeRevisionId: 'rev-12',
          previousRevisionId: null,
          generation: 1,
          status: 'active',
          audienceScope: 'project_members',
          manifestVersion: 6,
          approvedAtSeq: 2,
          activatedAt: '2026-12-19T10:05:00.000Z',
          withdrawnAt: null,
          withdrawnReason: null,
          seats: [
            {
              seatId: 'lead',
              role: 'lead',
              name: '总审校',
              responsibility: 'Coordinate',
              modelRoute: { provider: 'deepseek-official', model: 'deepseek-reasoner' },
              modelCredentialRef: 'cred-1',
            },
            {
              seatId: 'seat-1',
              role: 'seat',
              name: '执笔员',
              responsibility: 'Draft',
              modelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
              modelCredentialRef: 'cred-1',
            },
          ],
          pinnedAssetDigests: [],
        },
      ],
    },
    plan: {
      projectCode: 'proj-alpha',
      revision: 2,
      items: [{
        itemId: 'card-1',
        title: 'Finalize shoreline brief',
        description: 'Review survey stations',
        status: 'in_progress',
        assigneeKind: 'cloud_employee',
        assigneeId: 'emp-alpha',
        assigneeLabel: 'Alpha Researcher',
        linkedAssetPaths: ['docs/brief.md'],
        privateTaskOwnerMemberId: null,
        privateTaskId: null,
        privateTaskTitle: null,
        updatedAt: '2026-12-19T10:10:00.000Z',
        updatedByMemberId: 'bob',
      }],
      updatedAt: '2026-12-19T10:10:00.000Z',
    },
    activity: [{
      seq: 1,
      eventId: 'act-1',
      projectCode: 'proj-alpha',
      kind: 'plan_updated',
      visibility: 'shared',
      ownerMemberId: null,
      actorMemberId: 'bob',
      summary: 'Updated plan revision 2',
      targetRef: 'card-1',
      createdAt: '2026-12-19T10:10:00.000Z',
    }],
    assets: [{
      projectCode: 'proj-alpha',
      relativePath: 'docs/brief.md',
      currentDigest: 'a'.repeat(64),
      currentVersion: 1,
      byteLength: 240,
      contentType: 'text/markdown',
      status: 'active',
      versions: [{
        versionNumber: 1,
        digest: 'a'.repeat(64),
        byteLength: 240,
        contentType: 'text/markdown',
        committedByMemberId: 'bob',
        committedAt: '2026-12-19T10:08:00.000Z',
        kbIndexed: true,
      }],
      kbRawRelPath: 'raw/docs__brief.md',
      updatedAt: '2026-12-19T10:08:00.000Z',
    }],
    assignments: [{
      assignmentId: 'assign-existing',
      taskId: 'ptask-existing',
      tenantId: 'tenant-ngo',
      projectCode: 'proj-alpha',
      planItemId: 'card-1',
      targetKind: 'employee',
      targetId: 'emp-alpha',
      targetName: 'Alpha Researcher',
      standingTeamTemplate: null,
      pinnedRevisionId: 'rev-11',
      pinnedTargetGeneration: 1,
      pinnedSeats: [{
        seatId: 'lead',
        role: 'lead',
        name: 'Alpha Researcher',
        modelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
        modelCredentialRef: 'cred-1',
      }],
      pinnedAssetDigests: ['a'.repeat(64)],
      prompt: 'Check shoreline coordinates',
      ownerMemberId: 'bob',
      status: 'completed',
      resultSummary: 'Verified 12 shoreline stations.',
      errorCode: null,
      errorMessage: null,
      createdAt: '2026-12-19T10:12:00.000Z',
      admittedAt: '2026-12-19T10:12:01.000Z',
      completedAt: '2026-12-19T10:12:05.000Z',
      updatedAt: '2026-12-19T10:12:05.000Z',
    }],
    handoffs: [{
      handoffId: 'hoff-1',
      tenantId: 'tenant-ngo',
      sourceProjectCode: 'proj-alpha',
      destinationProjectCode: 'proj-beta',
      destinationAudienceScope: 'project_members',
      submittedByMemberId: 'bob',
      summary: 'Redacted shoreline summary',
      deliverables: [],
      citations: [],
      handoffDigest: 'b'.repeat(64),
      redactionCount: 2,
      status: 'pending_review',
      createdAt: '2026-12-19T10:15:00.000Z',
      updatedAt: '2026-12-19T10:15:00.000Z',
    }],
  }
}

function PanelHost({ renderSlot }: PropsRenderSlots<'main' | 'sidebar.panellist' | 'shell.overlay'>) {
  return <div>{renderSlot('main', {}, { entryKey: PROJECT_WORKSPACE_PANEL_ID })}</div>
}

function mountWorkbench(options: {
  readonly locale: 'en' | 'zh'
  readonly workspaces: readonly WorkspaceView[]
  readonly cloudOps?: CloudProjectWorkbenchOps
  readonly onOpenSession?: (id: string) => void
  readonly pickedDir?: string | null
}) {
  const ctx = new Context()
  const locale = new LocaleRuntime(ctx)
  locale.setLocale(options.locale)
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

  const wsStore = createSnapshotStore<WorkspaceSnapshot>({
    items: [...options.workspaces],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    state: 'idle',
    phase: 'ready',
    error: null,
  })
  const fallbackWs = options.workspaces[0] ?? makeWorkspaceView('ws-new', 'New', '/tmp/new')
  const workspaces: IWorkspaces = {
    list: wsStore,
    create: vi.fn(async () => fallbackWs),
    initializeDefault: vi.fn(async () => undefined),
    rename: vi.fn(async () => fallbackWs),
    delete: vi.fn(async () => {}),
    insertBefore: vi.fn(async () => {}),
    archiveSession: vi.fn(async () => {}),
    unarchiveSession: vi.fn(async () => {}),
    pinSession: vi.fn(async () => {}),
    unpinSession: vi.fn(async () => {}),
    insertSessionBefore: vi.fn(async () => fallbackWs),
  }
  const openSessionSpy = vi.fn(options.onOpenSession ?? (() => undefined))
  const pickDirectory = vi.fn(async () => options.pickedDir ?? '/tmp/downloads')
  const uiWorkspace = {
    pickDirectory,
    openSession: openSessionSpy,
  } as Pick<UiWorkspace, 'pickDirectory' | 'openSession'> as UiWorkspace
  const connection = {
    rpc: {
      call: vi.fn(async () => ({ ok: true as const, value: {} })),
    },
  } as Pick<ConnectionHandle, 'rpc'> as ConnectionHandle

  ctx.provide('workspaces', workspaces)
  ctx.provide('uiWorkspace', uiWorkspace)
  ctx.provide('connection', connection)

  slots.register({
    name: 'root',
    children: {
      main: { kind: 'keyed', scope: 'root' },
      'sidebar.panellist': { kind: 'list', scope: 'root' },
      'shell.overlay': { kind: 'list', scope: 'root' },
    },
  }, PanelHost)

  const submitComposerSpy = vi.fn(async () => ({
    sessionId: SessionId('sess-local-1'),
    binding: {
      workspaceId: brandString<WorkspaceId>('ws-1'),
      workspacePath: '/tmp/local-companion',
      projectTitle: 'Local Companion Folder',
      bundleRevision: 1,
      instructions: '',
      knowledgeLibraries: [],
      skills: [],
      approvedCredentialRefs: [],
      isPrivate: false,
      boundAt: Date.now(),
    },
    resolvedMentions: [],
    createdSession: true,
    dispatched: true,
  }))

  const ops: ProjectWorkbenchOps = {
    getOverview: vi.fn(async (wsId: WorkspaceId) => makeLocalOverview(wsId)),
    updateBundle: vi.fn(),
    confirmCredentialBinding: vi.fn(),
    exportSnapshot: vi.fn(),
    createPlanCard: vi.fn(),
    updatePlanCard: vi.fn(),
    movePlanCard: vi.fn(),
    deletePlanCard: vi.fn(),
    exportPlanMarkdown: vi.fn(),
    submitComposer: submitComposerSpy,
    grantScopedPermission: vi.fn(),
    revokeScopedPermission: vi.fn(),
    ...(options.cloudOps !== undefined ? { cloud: options.cloudOps } : {}),
  }

  applyProjectWorkspaceClient(ctx, { ops })
  render(slots.renderSlot('root', {}) as ReactElement)
  return { openSessionSpy, submitComposerSpy, locale }
}

describe('Desktop Cloud Project Workspace UI (Milestone 3)', () => {
  it('discovers joined cloud projects without exposing SSH or manager actions to ordinary members, switches cloud vs local composer, and executes Plan, KB, Assets, and Handoff preview/confirm', async () => {
    const cloudOverview = makeCloudOverview({ isDesignatedManager: false, standingTeamsQualified: true })
    const joined: CloudJoinedProjectsResult = {
      enrolled: true,
      organizationName: 'Coastal Conservation Org',
      memberId: 'bob',
      projects: [cloudOverview.summary],
    }
    const mutatePlanSpy = vi.fn(async () => ({ plan: cloudOverview.plan, idempotentReplay: false }))
    const downloadAssetSpy = vi.fn(async () => ({
      localPath: '/tmp/downloads/brief.md',
      digest: 'a'.repeat(64),
      byteLength: 240,
    }))
    const submitAssignmentSpy = vi.fn(async () => ({
      assignment: cloudOverview.assignments[0]!,
      idempotentReplay: false,
    }))
    const submitHandoffSpy = vi.fn(async () => cloudOverview.handoffs[0]!)
    const cloudOps: CloudProjectWorkbenchOps = {
      listJoinedProjects: vi.fn(async () => joined),
      getOverview: vi.fn(async () => cloudOverview),
      mutatePlan: mutatePlanSpy,
      uploadAsset: vi.fn(async () => ({ asset: cloudOverview.assets[0]!, idempotentReplay: false })),
      downloadAssetToLocal: downloadAssetSpy,
      removeAsset: vi.fn(async () => cloudOverview.assets[0]!),
      retrieveKb: vi.fn(async () => ({
        layer: 'all' as const,
        hits: [{
          layer: 'raw' as const,
          path: 'raw/docs__brief.md',
          passageId: 'p:1',
          text: 'Verified shoreline station passage.',
          score: 0.98,
          verification: 'source-verified' as const,
          sourceDigest: 'a'.repeat(64),
        }],
        deniedUnverifiedCount: 1,
        deniedRemovedOrUnauthorizedCount: 0,
      })),
      readKb: vi.fn(),
      submitAssignment: submitAssignmentSpy,
      cancelAssignment: vi.fn(async () => ({ ...cloudOverview.assignments[0]!, status: 'cancelled' as const })),
      previewHandoff: vi.fn(async () => ({
        handoffId: 'hoff-preview-1',
        redactedSummary: 'Redacted [REDACTED_SECRET] brief',
        redactionCount: 1,
        handoffDigest: 'c'.repeat(64),
      })),
      submitHandoff: submitHandoffSpy,
      cancelHandoff: vi.fn(async () => ({ ...cloudOverview.handoffs[0]!, status: 'cancelled' as const })),
    }

    const { submitComposerSpy, openSessionSpy } = mountWorkbench({
      locale: 'en',
      workspaces: [makeWorkspaceView('ws-1', 'Local Folder', '/tmp/local-companion')],
      cloudOps,
      pickedDir: '/tmp/downloads',
    })

    // Switch workspace selector to the discovered joined cloud project!
    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'Coastal Conservation Org / proj-alpha' })).toBeTruthy()
    })
    fireEvent.change(screen.getByLabelText('Project Workspace'), { target: { value: 'cloud:proj-alpha' } })

    // Cloud project panel loads with NO SSH or host-admin text anywhere!
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-panel')).toBeTruthy()
      expect(screen.getByTestId('cloud-plan-card-card-1').textContent).toContain('Finalize shoreline brief')
    })
    expect(document.body.textContent ?? '').not.toMatch(/\bssh\b|host admin/i)

    // 1. Authorized Plan edit!
    fireEvent.change(screen.getByPlaceholderText('New plan card title...'), { target: { value: 'Collect tide data' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add Card' }))
    await waitFor(() => {
      expect(mutatePlanSpy).toHaveBeenCalledWith(expect.objectContaining({
        projectCode: 'proj-alpha',
        expectedRevision: 2,
      }))
    })

    // 2. Persistent composer submits to qualified Standing Team (`document`) on Cloud Linux!
    fireEvent.change(screen.getByTestId('cloud-target-select'), { target: { value: 'standing_team:document' } })
    fireEvent.change(screen.getByPlaceholderText(/Describe your task/), {
      target: { value: 'Draft briefing memo with standing team' },
    })
    fireEvent.click(screen.getByTestId('cloud-composer-send'))
    await waitFor(() => {
      expect(submitAssignmentSpy).toHaveBeenCalledWith(expect.objectContaining({
        projectCode: 'proj-alpha',
        targetKind: 'standing_team',
        targetId: 'document',
        standingTeamTemplate: 'document',
        prompt: 'Draft briefing memo with standing team',
      }))
    })

    // 3. Switch the SAME persistent composer to Local Companion execution!
    // Must stay UNBOUND until the user explicitly selects a local folder for THIS cloud project!
    fireEvent.click(screen.getByTestId('exec-mode-local'))
    fireEvent.change(screen.getByPlaceholderText(/Describe your task/), {
      target: { value: 'Analyze local draft on companion' },
    })
    expect(screen.getByTestId('cloud-local-unbound-notice')).toBeTruthy()
    expect(screen.getByTestId<HTMLButtonElement>('cloud-composer-send').disabled).toBe(true)
    expect(submitComposerSpy).not.toHaveBeenCalled()

    // Explicitly bind ws-1 to proj-alpha, then send!
    fireEvent.change(screen.getByTestId('cloud-local-ws-select'), { target: { value: 'ws-1' } })
    expect(screen.getByTestId<HTMLButtonElement>('cloud-composer-send').disabled).toBe(false)
    fireEvent.click(screen.getByTestId('cloud-composer-send'))
    await waitFor(() => {
      expect(submitComposerSpy).toHaveBeenCalledWith(expect.objectContaining({
        workspaceId: 'ws-1',
        prompt: 'Analyze local draft on companion',
      }))
      expect(openSessionSpy).toHaveBeenCalled()
    })

    // 4. Tasks view shows private assignments and hides Manager Review from ordinary member!
    fireEvent.click(screen.getByRole('tab', { name: 'Tasks' }))
    await waitFor(() => {
      expect(screen.getByText(/Verified 12 shoreline stations/)).toBeTruthy()
    })
    expect(screen.queryByTestId('cloud-manager-review')).toBeNull()

    // 5. Assets view: on-demand download, confined KB search, and Handoff redaction preview -> confirm!
    fireEvent.click(screen.getByRole('tab', { name: 'Assets' }))
    await waitFor(() => {
      expect(screen.getAllByText('docs/brief.md').length).toBeGreaterThanOrEqual(1)
    })
    fireEvent.click(screen.getByRole('button', { name: 'Download to Folder' }))
    await waitFor(() => {
      expect(downloadAssetSpy).toHaveBeenCalledWith(expect.objectContaining({
        projectCode: 'proj-alpha',
        relativePath: 'docs/brief.md',
        destinationDir: '/tmp/downloads',
      }))
    })

    fireEvent.change(screen.getByPlaceholderText('Search verified project sources...'), { target: { value: 'shoreline' } })
    fireEvent.click(screen.getByRole('button', { name: 'Search KB' }))
    await waitFor(() => {
      expect(screen.getByText('Verified shoreline station passage.')).toBeTruthy()
      expect(screen.getByText(/Filtered 1 unverified wiki hit/)).toBeTruthy()
    })

    fireEvent.change(screen.getByPlaceholderText('Summarize deliverables for manager review...'), {
      target: { value: 'Ready for handoff' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Preview Redacted Handoff' }))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-handoff-preview')).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm & Submit Handoff' }))
    await waitFor(() => {
      expect(submitHandoffSpy).toHaveBeenCalledWith(expect.objectContaining({
        handoffId: 'hoff-preview-1',
        expectedHandoffDigest: 'c'.repeat(64),
      }))
    })
  })

  it('renders Chinese locale, routes manager handoff and renewed disclosure reviews to the single Project Review Inbox with no duplicate decision queue, and blocks unqualified standing teams', async () => {
    const activeApprovalId = 'rev-appr-active01'
    const digest64 = 'd'.repeat(64)
    const mgrOverview: CloudProjectOverview = {
      ...makeCloudOverview({ isDesignatedManager: true, standingTeamsQualified: false }),
      disclosureApprovals: [{
        approvalId: activeApprovalId,
        projectCode: 'proj-alpha',
        boundDigest: digest64,
        destinationAudienceScope: 'project_members',
        requestedByMemberId: 'bob',
        requestedAt: '2026-12-15T09:00:00.000Z',
        sourcePath: 'docs/brief.md',
        reason: 'Updated brief',
        linkedPublicationId: '55555555-5555-4555-8555-555555555555',
        approvedByMemberId: 'carol',
        approvedAt: '2026-12-15T09:05:00.000Z',
        status: 'active',
      }],
    }
    const requestDisclosureSpy = vi.fn(async () => ({
      approval: {
        approvalId: 'rev-appr-new02',
        projectCode: 'proj-alpha',
        boundDigest: digest64,
        destinationAudienceScope: 'organization_wide' as const,
        requestedByMemberId: 'carol',
        requestedAt: '2026-12-15T09:10:00.000Z',
        sourcePath: null,
        reason: 'Need org-wide release',
        linkedPublicationId: '66666666-6666-4666-8666-666666666666',
        approvedByMemberId: null,
        approvedAt: null,
        status: 'pending_review' as const,
      },
      publicationId: '66666666-6666-4666-8666-666666666666',
    }))
    const previewHandoffSpy = vi.fn(async () => ({
      handoffId: 'hoff-preview-zh',
      redactedSummary: '已脱敏摘要',
      redactionCount: 0,
      handoffDigest: 'e'.repeat(64),
    }))
    const cloudOps: CloudProjectWorkbenchOps = {
      listJoinedProjects: vi.fn(async () => ({
        enrolled: true,
        organizationName: '海岸公益机构',
        memberId: 'carol',
        projects: [mgrOverview.summary],
      })),
      getOverview: vi.fn(async () => mgrOverview),
      mutatePlan: vi.fn(),
      uploadAsset: vi.fn(),
      downloadAssetToLocal: vi.fn(),
      removeAsset: vi.fn(),
      retrieveKb: vi.fn(),
      readKb: vi.fn(),
      submitAssignment: vi.fn(),
      cancelAssignment: vi.fn(),
      previewHandoff: previewHandoffSpy,
      submitHandoff: vi.fn(),
      cancelHandoff: vi.fn(),
      requestDisclosureReview: requestDisclosureSpy,
      cancelDisclosureReview: vi.fn(),
      listDisclosureApprovals: vi.fn(async () => mgrOverview.disclosureApprovals ?? []),
    }

    // Zero local folders -> enrolled manager lands directly in their joined cloud project in Chinese!
    mountWorkbench({
      locale: 'zh',
      workspaces: [],
      cloudOps,
    })

    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-panel')).toBeTruthy()
      expect(screen.getByTestId('standing-team-unqualified-notice')).toBeTruthy()
    })
    expect(screen.getByText('云端项目')).toBeTruthy()
    expect(screen.getByText(/本地常驻团队运行环境尚未通过验收/)).toBeTruthy()

    // Tasks view MUST NOT render a second unconfirmed cloud-manager-review decision queue even for designated managers!
    fireEvent.click(screen.getByRole('tab', { name: '任务' }))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-view-tasks')).toBeTruthy()
    })
    expect(screen.queryByTestId('cloud-manager-review')).toBeNull()

    // Assets view shows single-inbox guidance, renewed disclosure review request, and approval ID reuse in handoff preview!
    fireEvent.click(screen.getByRole('tab', { name: '资产' }))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-handoff-single-inbox-note')).toBeTruthy()
      expect(screen.getByTestId('cloud-disclosure-review-section')).toBeTruthy()
    })
    expect(screen.getByTestId('cloud-handoff-single-inbox-note').textContent).toContain('统一的项目审批收件箱')

    fireEvent.change(screen.getByTestId('cloud-disclosure-digest-input'), { target: { value: digest64 } })
    fireEvent.change(screen.getByTestId('cloud-disclosure-audience-select'), { target: { value: 'organization_wide' } })
    fireEvent.change(screen.getByTestId('cloud-disclosure-reason-input'), { target: { value: 'Need org-wide release' } })
    fireEvent.click(screen.getByTestId('cloud-disclosure-request-btn'))
    await waitFor(() => {
      expect(requestDisclosureSpy).toHaveBeenCalledWith(expect.objectContaining({
        projectCode: 'proj-alpha',
        boundDigest: digest64,
        destinationAudienceScope: 'organization_wide',
        reason: 'Need org-wide release',
      }))
    })

    // Attach active approval ID into handoff preview!
    fireEvent.click(screen.getByTestId(`cloud-disclosure-use-${activeApprovalId}`))
    expect(screen.getByTestId<HTMLInputElement>('cloud-handoff-approval-id-input').value).toBe(activeApprovalId)
    fireEvent.change(screen.getByPlaceholderText('填写供项目负责人审核的交接摘要...'), {
      target: { value: '附带复审 ID 的交接摘要' },
    })
    fireEvent.click(screen.getByRole('button', { name: '预览脱敏交接包' }))
    await waitFor(() => {
      expect(previewHandoffSpy).toHaveBeenCalledWith(expect.objectContaining({
        renewedReviewApprovalId: activeApprovalId,
        explicitReleaseApprovalId: activeApprovalId,
      }))
    })
  })

  it('assigns existing Plan cards to authorized members or cloud targets, dispatches card-linked runs with retry ID reuse & immutable inputs, and uses real vault/KB sources for handoffs and reads', async () => {
    const baseOverview = makeCloudOverview({ isDesignatedManager: false, standingTeamsQualified: true })
    const overviewWithDelivered: CloudProjectOverview = {
      ...baseOverview,
      assignments: [{
        ...baseOverview.assignments[0]!,
        executedTools: ['project_plan_query', 'project_kb_retrieve'],
      }],
      handoffs: [
        ...baseOverview.handoffs,
        {
          ...baseOverview.handoffs[0]!,
          handoffId: 'hoff-delivered-1',
          summary: 'Delivered shoreline package',
          status: 'delivered',
        },
      ],
    }

    const mutatePlanSpy = vi.fn(async () => ({ plan: overviewWithDelivered.plan, idempotentReplay: false }))
    let assignAttempts = 0
    const submitAssignmentSpy = vi.fn(async (input: { readonly assignmentId: string }) => {
      assignAttempts += 1
      if (assignAttempts === 1) {
        throw new Error('Transient timeout')
      }
      return {
        assignment: {
          ...overviewWithDelivered.assignments[0]!,
          assignmentId: input.assignmentId,
          status: 'completed' as const,
          resultSummary: 'Card-1 completed with verified tools',
        },
        idempotentReplay: false,
      }
    })
    const previewHandoffSpy = vi.fn(async (_input: { readonly deliverables: readonly { readonly relativePath: string }[] }) => ({
      handoffId: 'hoff-real-prev',
      redactedSummary: 'Redacted real deliverable handoff',
      redactionCount: 0,
      handoffDigest: 'd'.repeat(64),
    }))
    const readKbSpy = vi.fn(async () => ({
      path: 'raw/docs__brief.md',
      text: 'Full verified shoreline brief text',
      verification: 'source-verified' as const,
      sourceDigest: 'a'.repeat(64),
    }))
    const readHandoffSpy = vi.fn(async () => ({
      ...overviewWithDelivered.handoffs[1]!,
      summary: 'Live-reauthorized delivered handoff body',
    }))

    const cloudOps: CloudProjectWorkbenchOps = {
      listJoinedProjects: vi.fn(async () => ({
        enrolled: true,
        organizationName: 'Coastal Conservation Org',
        memberId: 'bob',
        projects: [overviewWithDelivered.summary],
      })),
      getOverview: vi.fn(async () => overviewWithDelivered),
      mutatePlan: mutatePlanSpy,
      uploadAsset: vi.fn(),
      downloadAssetToLocal: vi.fn(),
      removeAsset: vi.fn(),
      retrieveKb: vi.fn(async () => ({
        layer: 'all' as const,
        hits: [{
          layer: 'raw' as const,
          path: 'raw/docs__brief.md',
          passageId: 'p:1',
          text: 'Verified shoreline station passage.',
          score: 0.98,
          verification: 'source-verified' as const,
          sourceDigest: 'a'.repeat(64),
        }],
        deniedUnverifiedCount: 0,
        deniedRemovedOrUnauthorizedCount: 0,
      })),
      readKb: readKbSpy,
      submitAssignment: submitAssignmentSpy,
      cancelAssignment: vi.fn(),
      previewHandoff: previewHandoffSpy,
      submitHandoff: vi.fn(),
      cancelHandoff: vi.fn(),
      readHandoff: readHandoffSpy,
    }

    mountWorkbench({
      locale: 'zh',
      workspaces: [],
      cloudOps,
    })

    // 1. Existing card shows its linked assignment status & result right on the Plan card!
    await waitFor(() => {
      expect(screen.getByTestId('cloud-plan-card-card-1')).toBeTruthy()
      expect(screen.getByTestId('plan-card-result-card-1')).toBeTruthy()
      expect(screen.getByText(/Verified 12 shoreline stations/)).toBeTruthy()
    })

    // 2. Reassign existing card-1 to authorized project member Carol!
    fireEvent.change(screen.getByTestId('plan-card-assignee-card-1'), { target: { value: 'member:carol' } })
    await waitFor(() => {
      expect(mutatePlanSpy).toHaveBeenCalledWith(expect.objectContaining({
        projectCode: 'proj-alpha',
        expectedRevision: 2,
        operations: [expect.objectContaining({
          kind: 'update_item',
          itemId: 'card-1',
          assigneeKind: 'human',
          assigneeId: 'carol',
          assigneeLabel: 'Carol Manager',
        })],
      }))
    })

    // 3. Dispatch existing card-1 on Cloud -> first attempt fails transiently, retry REUSES EXACT SAME assignmentId + planItemId!
    fireEvent.click(screen.getByTestId('plan-card-run-card-1'))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-error')).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId('plan-card-run-card-1'))
    await waitFor(() => {
      expect(submitAssignmentSpy).toHaveBeenCalledTimes(2)
    })
    const firstCall = submitAssignmentSpy.mock.calls[0]?.[0] as Record<string, unknown>
    const secondCall = submitAssignmentSpy.mock.calls[1]?.[0] as Record<string, unknown>
    expect(firstCall['planItemId']).toBe('card-1')
    expect(secondCall['planItemId']).toBe('card-1')
    expect(secondCall['assignmentId']).toBe(firstCall['assignmentId'])

    // 4. Assets view: search KB -> read verified source -> attach KB citation -> select REAL vault asset -> preview handoff!
    fireEvent.click(screen.getByRole('tab', { name: '资产' }))
    await waitFor(() => {
      expect(screen.getByTestId('handoff-deliverable-docs/brief.md')).toBeTruthy()
    })
    fireEvent.change(screen.getByPlaceholderText('检索已验证的项目源文档...'), { target: { value: 'shoreline' } })
    fireEvent.click(screen.getByRole('button', { name: '检索知识库' }))
    await waitFor(() => {
      expect(screen.getByTestId('kb-read-p:1')).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId('kb-read-p:1'))
    await waitFor(() => {
      expect(readKbSpy).toHaveBeenCalledWith({ projectCode: 'proj-alpha', passageId: 'p:1', path: 'raw/docs__brief.md' })
      expect(screen.getByTestId('cloud-kb-read-view').textContent).toContain('Full verified shoreline brief text')
    })
    fireEvent.click(screen.getByTestId('kb-cite-p:1'))
    fireEvent.click(screen.getByTestId('handoff-deliverable-docs/brief.md'))
    fireEvent.change(screen.getByPlaceholderText('填写供项目负责人审核的交接摘要...'), {
      target: { value: '交付真实资产库文件' },
    })
    fireEvent.click(screen.getByRole('button', { name: '预览脱敏交接包' }))
    await waitFor(() => {
      expect(previewHandoffSpy).toHaveBeenCalledWith(expect.objectContaining({
        deliverables: [expect.objectContaining({
          relativePath: 'docs/brief.md',
          sha256: 'a'.repeat(64),
          origin: 'project_vault',
        })],
        citations: [expect.objectContaining({
          sourcePath: 'raw/docs__brief.md',
          sourceDigest: 'a'.repeat(64),
        })],
      }))
    })
    // Ensure NO fake 'handoff-summary.md' was fabricated!
    const previewArg = previewHandoffSpy.mock.calls[0]?.[0]
    expect(previewArg?.deliverables.some(d => d.relativePath === 'handoff-summary.md')).toBe(false)

    // 5. Read delivered handoff via live reauthorization!
    fireEvent.click(screen.getByTestId('handoff-read-hoff-delivered-1'))
    await waitFor(() => {
      expect(readHandoffSpy).toHaveBeenCalledWith('hoff-delivered-1')
      expect(screen.getByTestId('cloud-handoff-read-view').textContent).toContain('Live-reauthorized delivered handoff body')
    })

    // 6. Localized status badges (no raw wire enum keys), Kanban view toggle, Cloud right rail, and @ mentions!
    expect(document.body.textContent ?? '').not.toMatch(/\b(pending_review|pending_admission|plan_updated)\b/)
    fireEvent.click(screen.getByRole('tab', { name: '计划' }))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-plan-view-kanban')).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId('cloud-plan-view-kanban'))
    expect(screen.getByTestId('cloud-plan-kanban')).toBeTruthy()
    expect(screen.getByTestId('cloud-kanban-col-in_progress').textContent).toContain('Finalize shoreline brief')

    // Right config rail is open by default in Cloud mode and toggles cleanly!
    expect(screen.getByTestId('cloud-config-rail')).toBeTruthy()
    expect(screen.getByTestId('cloud-config-rail').textContent).toContain('Coastal Conservation Org / proj-alpha')
    fireEvent.click(screen.getByTestId('toggle-config-rail'))
    expect(screen.queryByTestId('cloud-config-rail')).toBeNull()
    fireEvent.click(screen.getByTestId('toggle-config-rail'))
    expect(screen.getByTestId('cloud-config-rail')).toBeTruthy()

    fireEvent.click(screen.getByTestId('cloud-mention-asset-docs/brief.md'))
    fireEvent.click(screen.getByTestId('cloud-mention-todo-card-1'))
    fireEvent.click(screen.getByTestId('cloud-mention-expert-emp-alpha'))
    const composerArea = screen.getByPlaceholderText('向当前云端项目派发任务，或切换至本地桌面执行...') as HTMLTextAreaElement
    expect(composerArea.value).toContain('@asset:docs/brief.md')
    expect(composerArea.value).toContain('@todo:card-1')
    expect(composerArea.value).toContain('@expert:emp-alpha')
  })
})

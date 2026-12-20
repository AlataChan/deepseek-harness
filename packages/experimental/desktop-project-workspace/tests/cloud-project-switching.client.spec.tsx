// @vitest-environment jsdom
/**
 * Mounted React regression tests for Cloud Project Workspace switching,
 * late-response isolation, draft/folder/retry preservation across views,
 * same-project disconnect/revocation/role transitions, actor-scoped content,
 * unmount safety, and repeated `projectCode` isolation across tenant/account changes.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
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
  CloudProjectAssignmentView,
  CloudProjectOverview,
} from '@deepseek-ai/dsh-experimental-project-workspace/client'
import type { ProjectWorkspaceOverview } from '../src/remote-types.ts'
import {
  apply as applyProjectWorkspaceClient,
  PROJECT_WORKSPACE_PANEL_ID,
  ProjectWorkbenchRpcError,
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

function makeLocalOverview(workspaceId: string, title = 'Local Companion Folder'): ProjectWorkspaceOverview {
  const wsId = brandString<WorkspaceId>(workspaceId)
  return {
    bundle: {
      workspaceId: wsId,
      title,
      workspacePath: `/tmp/${workspaceId}`,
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

function makeCloudProject(options: {
  readonly tenantId?: string
  readonly organizationName?: string
  readonly projectCode: string
  readonly targetId: string
  readonly targetName: string
  readonly cardTitle: string
  readonly assetPath: string
  readonly handoffId?: string
  readonly handoffSummary?: string
  readonly isDesignatedManager?: boolean
  readonly standingTeamsQualified?: boolean
  readonly ownerMemberId?: string
}): CloudProjectOverview {
  const tenantId = options.tenantId ?? 'tenant-ngo'
  const organizationName = options.organizationName ?? 'Coastal Conservation Org'
  const isMgr = options.isDesignatedManager ?? false
  const qualified = options.standingTeamsQualified ?? true
  const ownerMemberId = options.ownerMemberId ?? 'bob'
  const handoffId = options.handoffId ?? `hoff-${options.projectCode}`
  const handoffSummary = options.handoffSummary ?? `Redacted summary for ${options.projectCode}`

  return {
    summary: {
      tenantId,
      organizationName,
      projectCode: options.projectCode,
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
          tenantId,
          projectCode: options.projectCode,
          publishedTargetId: options.targetId,
          name: options.targetName,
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
            name: options.targetName,
            responsibility: 'Research',
            modelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
            modelCredentialRef: 'cred-1',
          }],
          pinnedAssetDigests: [],
        },
        {
          tenantId,
          projectCode: options.projectCode,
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
          seats: [{
            seatId: 'lead',
            role: 'lead',
            name: '总审校',
            responsibility: 'Coordinate',
            modelRoute: { provider: 'deepseek-official', model: 'deepseek-reasoner' },
            modelCredentialRef: 'cred-1',
          }],
          pinnedAssetDigests: [],
        },
      ],
    },
    plan: {
      projectCode: options.projectCode,
      revision: 2,
      items: [{
        itemId: 'card-1',
        title: options.cardTitle,
        description: `Details for ${options.projectCode}`,
        status: 'in_progress',
        assigneeKind: 'cloud_employee',
        assigneeId: options.targetId,
        assigneeLabel: options.targetName,
        linkedAssetPaths: [options.assetPath],
        privateTaskOwnerMemberId: null,
        privateTaskId: null,
        privateTaskTitle: null,
        updatedAt: '2026-12-19T10:10:00.000Z',
        updatedByMemberId: ownerMemberId,
      }],
      updatedAt: '2026-12-19T10:10:00.000Z',
    },
    activity: [{
      seq: 1,
      eventId: `act-${options.projectCode}`,
      projectCode: options.projectCode,
      kind: 'plan_updated',
      visibility: 'shared',
      ownerMemberId: null,
      actorMemberId: ownerMemberId,
      summary: `Updated plan for ${options.projectCode}`,
      targetRef: 'card-1',
      createdAt: '2026-12-19T10:10:00.000Z',
    }],
    assets: [{
      projectCode: options.projectCode,
      relativePath: options.assetPath,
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
        committedByMemberId: ownerMemberId,
        committedAt: '2026-12-19T10:08:00.000Z',
        kbIndexed: true,
      }],
      kbRawRelPath: `raw/${options.assetPath.replaceAll('/', '__')}`,
      updatedAt: '2026-12-19T10:08:00.000Z',
    }],
    assignments: [{
      assignmentId: `assign-${options.projectCode}`,
      taskId: `ptask-${options.projectCode}`,
      tenantId,
      projectCode: options.projectCode,
      planItemId: 'card-1',
      targetKind: 'employee',
      targetId: options.targetId,
      targetName: options.targetName,
      standingTeamTemplate: null,
      pinnedRevisionId: 'rev-11',
      pinnedTargetGeneration: 1,
      pinnedSeats: [{
        seatId: 'lead',
        role: 'lead',
        name: options.targetName,
        modelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
        modelCredentialRef: 'cred-1',
      }],
      pinnedAssetDigests: ['a'.repeat(64)],
      prompt: `Check ${options.projectCode}`,
      ownerMemberId,
      status: 'completed',
      resultSummary: `Verified ${options.projectCode} stations.`,
      errorCode: null,
      errorMessage: null,
      createdAt: '2026-12-19T10:12:00.000Z',
      admittedAt: '2026-12-19T10:12:01.000Z',
      completedAt: '2026-12-19T10:12:05.000Z',
      updatedAt: '2026-12-19T10:12:05.000Z',
    }],
    handoffs: [{
      handoffId,
      tenantId,
      sourceProjectCode: options.projectCode,
      destinationProjectCode: options.projectCode === 'proj-alpha' ? 'proj-beta' : 'proj-alpha',
      destinationAudienceScope: 'project_members',
      submittedByMemberId: ownerMemberId,
      summary: handoffSummary,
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
  readonly cloudOps: CloudProjectWorkbenchOps
  readonly onOpenSession?: (id: string) => void
  readonly pickDirectory?: () => Promise<string | null>
  readonly submitLocalComposer?: ProjectWorkbenchOps['submitComposer']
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
  const pickDirectory = vi.fn(options.pickDirectory ?? (async () => '/tmp/downloads'))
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

  const submitComposerSpy = vi.fn(options.submitLocalComposer ?? (async () => ({
    sessionId: SessionId('sess-local-1'),
    binding: {
      workspaceId: brandString<WorkspaceId>('ws-1'),
      workspacePath: '/tmp/ws-1',
      projectTitle: 'Local Folder',
      bundleRevision: 1,
      instructions: '',
      knowledgeLibraries: [],
      skills: [],
      approvedCredentialRefs: [],
      isPrivate: true,
      boundAt: Date.now(),
    },
    resolvedMentions: [],
    createdSession: true,
    dispatched: true,
  })))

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
    cloud: options.cloudOps,
  }

  applyProjectWorkspaceClient(ctx, { ops })
  const rendered = render(slots.renderSlot('root', {}) as ReactElement)
  return { openSessionSpy, submitComposerSpy, pickDirectory, locale, unmount: rendered.unmount }
}

function createBaseCloudOps(
  alpha: CloudProjectOverview,
  beta: CloudProjectOverview,
  overrides?: Partial<CloudProjectWorkbenchOps>,
): CloudProjectWorkbenchOps {
  const joined: CloudJoinedProjectsResult = {
    enrolled: true,
    organizationName: alpha.summary.organizationName,
    memberId: 'bob',
    projects: [alpha.summary, beta.summary],
  }
  return {
    listJoinedProjects: vi.fn<CloudProjectWorkbenchOps['listJoinedProjects']>(async () => joined),
    getOverview: vi.fn<CloudProjectWorkbenchOps['getOverview']>(async code => (code === 'proj-beta' ? beta : alpha)),
    mutatePlan: vi.fn<CloudProjectWorkbenchOps['mutatePlan']>(async req => ({
      plan: req.projectCode === 'proj-beta' ? beta.plan : alpha.plan,
      idempotentReplay: false,
    })),
    uploadAsset: vi.fn<CloudProjectWorkbenchOps['uploadAsset']>(async req => ({
      asset: req.projectCode === 'proj-beta' ? beta.assets[0]! : alpha.assets[0]!,
      idempotentReplay: false,
    })),
    downloadAssetToLocal: vi.fn<CloudProjectWorkbenchOps['downloadAssetToLocal']>(async req => ({
      localPath: `${req.destinationDir}/${req.relativePath.split('/').pop() ?? 'file.md'}`,
      digest: 'a'.repeat(64),
      byteLength: 240,
    })),
    removeAsset: vi.fn<CloudProjectWorkbenchOps['removeAsset']>(
      async req => (req.projectCode === 'proj-beta' ? beta.assets[0]! : alpha.assets[0]!),
    ),
    retrieveKb: vi.fn<CloudProjectWorkbenchOps['retrieveKb']>(async req => ({
      layer: req.layer ?? 'all',
      hits: [{
        layer: 'raw' as const,
        path: `raw/${req.projectCode}__doc.md`,
        passageId: `p:${req.projectCode}`,
        text: `Verified passage for ${req.projectCode}`,
        score: 0.95,
        verification: 'source-verified' as const,
        sourceDigest: 'a'.repeat(64),
      }],
      deniedUnverifiedCount: 0,
      deniedRemovedOrUnauthorizedCount: 0,
    })),
    readKb: vi.fn<CloudProjectWorkbenchOps['readKb']>(async req => ({
      path: req.path ?? `raw/${req.projectCode}__doc.md`,
      text: `Full verified body for ${req.projectCode}`,
      verification: 'source-verified' as const,
      sourceDigest: 'a'.repeat(64),
    })),
    submitAssignment: vi.fn<CloudProjectWorkbenchOps['submitAssignment']>(async req => ({
      assignment: {
        ...(req.projectCode === 'proj-beta' ? beta.assignments[0]! : alpha.assignments[0]!),
        assignmentId: req.assignmentId,
      },
      idempotentReplay: false,
    })),
    cancelAssignment: vi.fn<CloudProjectWorkbenchOps['cancelAssignment']>(async req => ({
      ...(req.projectCode === 'proj-beta' ? beta.assignments[0]! : alpha.assignments[0]!),
      status: 'cancelled' as const,
    })),
    previewHandoff: vi.fn<CloudProjectWorkbenchOps['previewHandoff']>(async req => ({
      handoffId: `hoff-preview-${req.sourceProjectCode}`,
      redactedSummary: `Redacted preview for ${req.sourceProjectCode}: ${req.summary}`,
      redactionCount: 1,
      handoffDigest: 'c'.repeat(64),
    })),
    submitHandoff: vi.fn<CloudProjectWorkbenchOps['submitHandoff']>(async () => alpha.handoffs[0]!),
    cancelHandoff: vi.fn<CloudProjectWorkbenchOps['cancelHandoff']>(
      async () => ({ ...alpha.handoffs[0]!, status: 'cancelled' as const }),
    ),
    readHandoff: vi.fn<NonNullable<CloudProjectWorkbenchOps['readHandoff']>>(async handoffId => ({
      ...alpha.handoffs[0]!,
      handoffId,
      summary: `Live-verified handoff ${handoffId}`,
      status: 'delivered' as const,
    })),
    requestDisclosureReview: vi.fn<NonNullable<CloudProjectWorkbenchOps['requestDisclosureReview']>>(async req => ({
      approval: {
        approvalId: `appr-${req.projectCode}`,
        projectCode: req.projectCode,
        boundDigest: req.boundDigest,
        destinationAudienceScope: req.destinationAudienceScope,
        requestedByMemberId: 'carol',
        requestedAt: '2026-12-20T00:00:00.000Z',
        sourcePath: req.sourcePath ?? null,
        reason: req.reason ?? null,
        linkedPublicationId: `pub-disc-${req.projectCode}`,
        approvedByMemberId: null,
        approvedAt: null,
        status: 'pending_review' as const,
      },
      publicationId: `pub-disc-${req.projectCode}`,
    })),
    cancelDisclosureReview: vi.fn<NonNullable<CloudProjectWorkbenchOps['cancelDisclosureReview']>>(async req => ({
      approvalId: req.approvalId,
      projectCode: 'proj-alpha',
      boundDigest: 'a'.repeat(64),
      destinationAudienceScope: 'project_members' as const,
      requestedByMemberId: 'carol',
      requestedAt: '2026-12-20T00:00:00.000Z',
      sourcePath: null,
      reason: null,
      linkedPublicationId: 'pub-disc-proj-alpha',
      approvedByMemberId: null,
      approvedAt: null,
      status: 'cancelled' as const,
    })),
    ...overrides,
  }
}

describe('Cloud Project Workspace switching, concurrency, preservation, and identity lifecycle', () => {
  it('clears previous project A on failed switch to B and recovers B cleanly via Retry without sending A requests under B', async () => {
    const alpha = makeCloudProject({
      projectCode: 'proj-alpha',
      targetId: 'emp-alpha',
      targetName: 'Alpha Researcher',
      cardTitle: 'Finalize shoreline brief',
      assetPath: 'docs/alpha.md',
    })
    const beta = makeCloudProject({
      projectCode: 'proj-beta',
      targetId: 'emp-beta',
      targetName: 'Beta Researcher',
      cardTitle: 'Beta survey milestone',
      assetPath: 'materials/beta.md',
    })

    let failBeta = true
    const submitAssignmentSpy = vi.fn(async () => ({ assignment: beta.assignments[0]!, idempotentReplay: false }))
    const cloudOps = createBaseCloudOps(alpha, beta, {
      getOverview: vi.fn(async (code: string) => {
        if (code === 'proj-beta') {
          if (failBeta) throw new Error('Offline while opening project B')
          return beta
        }
        return alpha
      }),
      submitAssignment: submitAssignmentSpy,
    })

    mountWorkbench({
      locale: 'en',
      workspaces: [makeWorkspaceView('ws-1', 'Local Folder', '/tmp/ws-1')],
      cloudOps,
    })

    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'Coastal Conservation Org / proj-alpha' })).toBeTruthy()
      expect(screen.getByRole('option', { name: 'Coastal Conservation Org / proj-beta' })).toBeTruthy()
    })

    fireEvent.change(screen.getByLabelText('Project Workspace'), { target: { value: 'cloud:proj-alpha' } })
    await waitFor(() => {
      expect(screen.getByTestId('cloud-plan-card-card-1').textContent).toContain('Finalize shoreline brief')
      expect(screen.getByTestId('cloud-config-rail').textContent).toContain('proj-alpha')
    })

    // Switch A -> B while B fails. A's card, rail, and composer MUST NOT remain visible or clickable.
    fireEvent.change(screen.getByLabelText('Project Workspace'), { target: { value: 'cloud:proj-beta' } })
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-error').textContent).toContain('Offline while opening project B')
    })
    expect(document.body.textContent ?? '').not.toContain('Finalize shoreline brief')
    expect(screen.queryByTestId('plan-card-run-card-1')).toBeNull()
    expect(screen.queryByTestId('cloud-config-rail')).toBeNull()
    expect(screen.queryByTestId('cloud-persistent-composer')).toBeNull()
    expect(submitAssignmentSpy).not.toHaveBeenCalled()

    // Recover B and click Retry inside error notice.
    failBeta = false
    fireEvent.click(screen.getByTestId('cloud-project-retry'))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-plan-card-card-1').textContent).toContain('Beta survey milestone')
      expect(screen.getByTestId('cloud-config-rail').textContent).toContain('proj-beta')
    })
    expect(screen.queryByTestId('cloud-project-error')).toBeNull()
  })

  it('isolates drafts and local folder bindings on A -> B while preserving A drafts, folder choice, and stable retry ID across tabs, A -> B -> A, and Cloud A -> Local -> Cloud A', async () => {
    const alpha = makeCloudProject({
      projectCode: 'proj-alpha',
      targetId: 'emp-alpha',
      targetName: 'Alpha Researcher',
      cardTitle: 'Alpha card',
      assetPath: 'docs/alpha.md',
    })
    const beta = makeCloudProject({
      projectCode: 'proj-beta',
      targetId: 'emp-beta',
      targetName: 'Beta Researcher',
      cardTitle: 'Beta card',
      assetPath: 'materials/beta.md',
    })

    let cardRunAttempts = 0
    const submitAssignmentSpy = vi.fn(async (req: { readonly assignmentId: string; readonly projectCode: string }) => {
      cardRunAttempts += 1
      if (cardRunAttempts === 1) throw new Error('Transient timeout')
      return {
        assignment: { ...alpha.assignments[0]!, assignmentId: req.assignmentId },
        idempotentReplay: false,
      }
    })
    const mutatePlanSpy = vi.fn(async () => ({ plan: beta.plan, idempotentReplay: false }))
    const uploadAssetSpy = vi.fn(async () => ({ asset: beta.assets[0]!, idempotentReplay: false }))
    const cloudOps = createBaseCloudOps(alpha, beta, {
      mutatePlan: mutatePlanSpy,
      uploadAsset: uploadAssetSpy,
      submitAssignment: submitAssignmentSpy,
    })

    mountWorkbench({
      locale: 'en',
      workspaces: [makeWorkspaceView('ws-1', 'Local Folder', '/tmp/ws-1')],
      cloudOps,
    })

    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'Coastal Conservation Org / proj-alpha' })).toBeTruthy()
    })
    fireEvent.change(screen.getByLabelText('Project Workspace'), { target: { value: 'cloud:proj-alpha' } })
    await waitFor(() => {
      expect(screen.getByTestId('cloud-plan-card-card-1').textContent).toContain('Alpha card')
    })

    // Author Plan draft, fail one card run to seed a retry ID, bind explicit local folder, and write composer draft.
    fireEvent.change(screen.getByPlaceholderText('New plan card title...'), { target: { value: 'ALPHA-PLAN-112' } })
    fireEvent.click(screen.getByTestId('plan-card-run-card-1'))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-error').textContent).toContain('Transient timeout')
    })
    const firstRetryAssignmentId = (submitAssignmentSpy.mock.calls[0]?.[0] as { readonly assignmentId: string }).assignmentId

    fireEvent.click(screen.getByTestId('exec-mode-local'))
    fireEvent.change(screen.getByTestId('cloud-local-ws-select'), { target: { value: 'ws-1' } })
    fireEvent.change(screen.getByPlaceholderText(/Describe your task/), { target: { value: 'Alpha composer draft' } })

    // Author Assets upload, KB query, and Handoff summary drafts on A, then switch tabs to verify in-project preservation.
    fireEvent.click(screen.getByRole('tab', { name: 'Assets' }))
    fireEvent.change(screen.getByPlaceholderText(/Relative file path/), { target: { value: 'materials/alpha-only.md' } })
    fireEvent.change(screen.getByPlaceholderText(/Paste text or Markdown/), { target: { value: 'ALPHA-DRAFT-899' } })
    fireEvent.change(screen.getByPlaceholderText('Search verified project sources...'), { target: { value: 'alpha-kb' } })
    fireEvent.change(screen.getByPlaceholderText('Summarize deliverables for manager review...'), { target: { value: 'Alpha handoff note' } })

    fireEvent.click(screen.getByRole('tab', { name: 'Plan' }))
    expect(screen.getByPlaceholderText<HTMLInputElement>('New plan card title...').value).toBe('ALPHA-PLAN-112')
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>(/Describe your task/).value).toBe('Alpha composer draft')
    expect(screen.getByTestId<HTMLSelectElement>('cloud-local-ws-select').value).toBe('ws-1')

    // Switch A -> B: B must see clean empty controls, cloud exec mode, and unbound local folder.
    fireEvent.change(screen.getByLabelText('Project Workspace'), { target: { value: 'cloud:proj-beta' } })
    await waitFor(() => {
      expect(screen.getByTestId('cloud-plan-card-card-1').textContent).toContain('Beta card')
    })
    expect(screen.getByPlaceholderText<HTMLInputElement>('New plan card title...').value).toBe('')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Add Card' }).disabled).toBe(true)
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>(/Describe your task/).value).toBe('')
    fireEvent.click(screen.getByTestId('exec-mode-local'))
    expect(screen.getByTestId<HTMLSelectElement>('cloud-local-ws-select').value).toBe('')
    expect(screen.getByTestId('cloud-local-unbound-notice')).toBeTruthy()

    fireEvent.click(screen.getByRole('tab', { name: 'Assets' }))
    expect(screen.getByPlaceholderText<HTMLInputElement>(/Relative file path/).value).toBe('')
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>(/Paste text or Markdown/).value).toBe('')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Upload to Vault' }).disabled).toBe(true)
    expect(screen.getByPlaceholderText<HTMLInputElement>('Search verified project sources...').value).toBe('')
    expect(screen.getByPlaceholderText<HTMLInputElement>('Summarize deliverables for manager review...').value).toBe('')
    expect(mutatePlanSpy).not.toHaveBeenCalled()
    expect(uploadAssetSpy).not.toHaveBeenCalled()

    // Switch B -> A: A's valid drafts and explicit folder binding survive.
    fireEvent.change(screen.getByLabelText('Project Workspace'), { target: { value: 'cloud:proj-alpha' } })
    await waitFor(() => {
      expect(screen.getAllByText('docs/alpha.md').length).toBeGreaterThan(0)
    })
    expect(screen.getByPlaceholderText<HTMLInputElement>(/Relative file path/).value).toBe('materials/alpha-only.md')
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>(/Paste text or Markdown/).value).toBe('ALPHA-DRAFT-899')
    expect(screen.getByPlaceholderText<HTMLInputElement>('Search verified project sources...').value).toBe('alpha-kb')
    expect(screen.getByPlaceholderText<HTMLInputElement>('Summarize deliverables for manager review...').value).toBe('Alpha handoff note')
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>(/Describe your task/).value).toBe('Alpha composer draft')
    expect(screen.getByTestId<HTMLSelectElement>('cloud-local-ws-select').value).toBe('ws-1')

    // Switch Cloud A -> Local Folder ws-1 -> Cloud A (unmounts & remounts CloudProjectPanel):
    // A's drafts, explicit local folder choice, and retry ID MUST still survive!
    fireEvent.change(screen.getByLabelText('Project Workspace'), { target: { value: 'ws-1' } })
    await waitFor(() => {
      expect(screen.queryByTestId('cloud-project-panel')).toBeNull()
      expect(screen.getByText('Offline Local Mode')).toBeTruthy()
    })
    fireEvent.change(screen.getByLabelText('Project Workspace'), { target: { value: 'cloud:proj-alpha' } })
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-panel')).toBeTruthy()
      expect(screen.getByPlaceholderText<HTMLTextAreaElement>(/Describe your task/).value).toBe('Alpha composer draft')
    })
    expect(screen.getByTestId<HTMLSelectElement>('cloud-local-ws-select').value).toBe('ws-1')

    fireEvent.click(screen.getByRole('tab', { name: 'Plan' }))
    expect(screen.getByPlaceholderText<HTMLInputElement>('New plan card title...').value).toBe('ALPHA-PLAN-112')
    fireEvent.click(screen.getByTestId('plan-card-run-card-1'))
    await waitFor(() => {
      expect(submitAssignmentSpy).toHaveBeenCalledTimes(2)
    })
    const secondRetryAssignmentId = (submitAssignmentSpy.mock.calls[1]?.[0] as { readonly assignmentId: string }).assignmentId
    expect(secondRetryAssignmentId).toBe(firstRetryAssignmentId)
  })

  it('ignores late mutations, KB search/read, handoff preview/read, manager decisions, download pickers, and stale overviews arriving after switches or unmount', async () => {
    const alpha = makeCloudProject({
      projectCode: 'proj-alpha',
      targetId: 'emp-alpha',
      targetName: 'Alpha Researcher',
      cardTitle: 'Alpha manager card',
      assetPath: 'docs/alpha.md',
      isDesignatedManager: true,
    })
    const alphaWithDelivered: CloudProjectOverview = {
      ...alpha,
      handoffs: [
        ...alpha.handoffs,
        {
          ...alpha.handoffs[0]!,
          handoffId: 'hoff-delivered-alpha',
          summary: 'Alpha delivered package',
          status: 'delivered',
        },
      ],
    }
    const beta = makeCloudProject({
      projectCode: 'proj-beta',
      targetId: 'emp-beta',
      targetName: 'Beta Researcher',
      cardTitle: 'Beta member card',
      assetPath: 'materials/beta.md',
      isDesignatedManager: false,
    })

    const pendingMutate = Promise.withResolvers<undefined>()
    const pendingKbSearch = Promise.withResolvers<undefined>()
    const pendingKbRead = Promise.withResolvers<undefined>()
    const pendingPreview = Promise.withResolvers<undefined>()
    const pendingReadHandoff = Promise.withResolvers<undefined>()
    const pendingDisclosureReview = Promise.withResolvers<undefined>()
    const pendingPickDir = Promise.withResolvers<string | null>()
    let kbSearchSlow = true

    const getOverviewSpy = vi.fn<CloudProjectWorkbenchOps['getOverview']>(
      async code => (code === 'proj-beta' ? beta : alphaWithDelivered),
    )
    const downloadAssetSpy = vi.fn<CloudProjectWorkbenchOps['downloadAssetToLocal']>(
      async () => ({ localPath: '/tmp/downloads/alpha.md', digest: 'a'.repeat(64), byteLength: 12 }),
    )
    const cloudOps = createBaseCloudOps(alphaWithDelivered, beta, {
      getOverview: getOverviewSpy,
      mutatePlan: vi.fn<CloudProjectWorkbenchOps['mutatePlan']>(async () => {
        await pendingMutate.promise
        return { plan: alphaWithDelivered.plan, idempotentReplay: false }
      }),
      retrieveKb: vi.fn<CloudProjectWorkbenchOps['retrieveKb']>(async (req) => {
        if (req.projectCode === 'proj-alpha' && kbSearchSlow) await pendingKbSearch.promise
        return {
          layer: 'all' as const,
          hits: [{
            layer: 'raw' as const,
            path: `raw/${req.projectCode}__kb.md`,
            passageId: `p:${req.projectCode}`,
            text: `SECRET_KB_HIT_${req.projectCode}`,
            score: 0.99,
            verification: 'source-verified' as const,
            sourceDigest: 'a'.repeat(64),
          }],
          deniedUnverifiedCount: 0,
          deniedRemovedOrUnauthorizedCount: 0,
        }
      }),
      readKb: vi.fn<CloudProjectWorkbenchOps['readKb']>(async (req) => {
        if (req.projectCode === 'proj-alpha') await pendingKbRead.promise
        return {
          path: `raw/${req.projectCode}__kb.md`,
          text: `SECRET_KB_BODY_${req.projectCode}`,
          verification: 'source-verified' as const,
          sourceDigest: 'a'.repeat(64),
        }
      }),
      previewHandoff: vi.fn<CloudProjectWorkbenchOps['previewHandoff']>(async (req) => {
        if (req.sourceProjectCode === 'proj-alpha') await pendingPreview.promise
        return {
          handoffId: `hoff-prev-${req.sourceProjectCode}`,
          redactedSummary: `SECRET_PREVIEW_${req.sourceProjectCode}`,
          redactionCount: 1,
          handoffDigest: 'd'.repeat(64),
        }
      }),
      readHandoff: vi.fn<NonNullable<CloudProjectWorkbenchOps['readHandoff']>>(async (handoffId) => {
        if (handoffId === 'hoff-delivered-alpha') await pendingReadHandoff.promise
        return {
          ...alphaWithDelivered.handoffs[1]!,
          summary: 'SECRET_HANDOFF_READ_ALPHA',
        }
      }),
      requestDisclosureReview: vi.fn<NonNullable<CloudProjectWorkbenchOps['requestDisclosureReview']>>(async (req) => {
        await pendingDisclosureReview.promise
        return {
          approval: {
            approvalId: 'appr-late-alpha',
            projectCode: req.projectCode,
            boundDigest: req.boundDigest,
            destinationAudienceScope: req.destinationAudienceScope,
            requestedByMemberId: 'carol',
            requestedAt: '2026-12-20T00:00:00.000Z',
            sourcePath: req.sourcePath ?? null,
            reason: req.reason ?? null,
            linkedPublicationId: 'pub-disc-late-alpha',
            approvedByMemberId: null,
            approvedAt: null,
            status: 'pending_review' as const,
          },
          publicationId: 'pub-disc-late-alpha',
        }
      }),
      downloadAssetToLocal: downloadAssetSpy,
    })

    const { unmount, openSessionSpy } = mountWorkbench({
      locale: 'en',
      workspaces: [makeWorkspaceView('ws-1', 'Local Folder', '/tmp/ws-1')],
      cloudOps,
      pickDirectory: () => pendingPickDir.promise,
    })

    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'Coastal Conservation Org / proj-alpha' })).toBeTruthy()
    })

    const switchTo = (value: string) => {
      fireEvent.change(screen.getByLabelText('Project Workspace'), { target: { value } })
    }

    // 1. Late Plan mutation from A must NOT lock B or overwrite B when resolved.
    switchTo('cloud:proj-alpha')
    await waitFor(() => {
      expect(screen.getByTestId('cloud-plan-card-card-1').textContent).toContain('Alpha manager card')
    })
    fireEvent.change(screen.getByPlaceholderText('New plan card title...'), { target: { value: 'Pending Alpha Card' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add Card' }))
    switchTo('cloud:proj-beta')
    await waitFor(() => {
      expect(screen.getByTestId('cloud-plan-card-card-1').textContent).toContain('Beta member card')
    })
    // B must remain immediately unlocked even while A's mutation is pending.
    expect(screen.getByPlaceholderText<HTMLInputElement>('New plan card title...').disabled).toBe(false)
    const overviewCallsBeforeResolve = getOverviewSpy.mock.calls.length
    await act(async () => {
      pendingMutate.resolve(undefined)
      await pendingMutate.promise
    })
    expect(getOverviewSpy.mock.calls.length).toBe(overviewCallsBeforeResolve)
    expect(screen.getByTestId('cloud-plan-card-card-1').textContent).toContain('Beta member card')
    expect(document.body.textContent ?? '').not.toContain('Alpha manager card')

    // 2. Late KB search started in A (visit 1) -> switch to B -> switch back to A (visit 3) -> resolve visit-1 KB search.
    switchTo('cloud:proj-alpha')
    await waitFor(() => {
      expect(screen.getByTestId('cloud-plan-card-card-1').textContent).toContain('Alpha manager card')
    })
    fireEvent.click(screen.getByRole('tab', { name: 'Assets' }))
    fireEvent.change(screen.getByPlaceholderText('Search verified project sources...'), { target: { value: 'shoreline' } })
    fireEvent.click(screen.getByRole('button', { name: 'Search KB' }))
    switchTo('cloud:proj-beta')
    await waitFor(() => {
      expect(screen.getAllByText('materials/beta.md').length).toBeGreaterThan(0)
    })
    // Return to A before visit-1 KB search resolves: A must be unlocked, and visit-1 KB result must be dropped.
    switchTo('cloud:proj-alpha')
    await waitFor(() => {
      expect(screen.getAllByText('docs/alpha.md').length).toBeGreaterThan(0)
    })
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Search KB' }).disabled).toBe(false)
    await act(async () => {
      pendingKbSearch.resolve(undefined)
      await pendingKbSearch.promise
    })
    expect(document.body.textContent ?? '').not.toContain('SECRET_KB_HIT_proj-alpha')

    // 3. Late KB read from A resolving while on B must NOT render inside B.
    kbSearchSlow = false
    fireEvent.click(screen.getByRole('button', { name: 'Search KB' }))
    await waitFor(() => {
      expect(screen.getByTestId('kb-read-p:proj-alpha')).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId('kb-read-p:proj-alpha'))
    switchTo('cloud:proj-beta')
    await waitFor(() => {
      expect(screen.getAllByText('materials/beta.md').length).toBeGreaterThan(0)
    })
    await act(async () => {
      pendingKbRead.resolve(undefined)
      await pendingKbRead.promise
    })
    expect(screen.queryByTestId('cloud-kb-read-view')).toBeNull()
    expect(document.body.textContent ?? '').not.toContain('SECRET_KB_BODY_proj-alpha')

    // 4. Late Handoff preview from A resolving while on B must NOT attach A's handoffId to B.
    switchTo('cloud:proj-alpha')
    await waitFor(() => {
      expect(screen.getAllByText('docs/alpha.md').length).toBeGreaterThan(0)
    })
    fireEvent.change(screen.getByPlaceholderText('Summarize deliverables for manager review...'), {
      target: { value: 'Alpha handoff payload' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Preview Redacted Handoff' }))
    switchTo('cloud:proj-beta')
    await waitFor(() => {
      expect(screen.getAllByText('materials/beta.md').length).toBeGreaterThan(0)
    })
    await act(async () => {
      pendingPreview.resolve(undefined)
      await pendingPreview.promise
    })
    expect(screen.queryByTestId('cloud-handoff-preview')).toBeNull()
    expect(document.body.textContent ?? '').not.toContain('SECRET_PREVIEW_proj-alpha')

    // 5. Late Handoff verified read from A resolving while on B must NOT display inside B.
    switchTo('cloud:proj-alpha')
    await waitFor(() => {
      expect(screen.getByTestId('handoff-read-hoff-delivered-alpha')).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId('handoff-read-hoff-delivered-alpha'))
    switchTo('cloud:proj-beta')
    await waitFor(() => {
      expect(screen.getAllByText('materials/beta.md').length).toBeGreaterThan(0)
    })
    await act(async () => {
      pendingReadHandoff.resolve(undefined)
      await pendingReadHandoff.promise
    })
    expect(screen.queryByTestId('cloud-handoff-read-view')).toBeNull()
    expect(document.body.textContent ?? '').not.toContain('SECRET_HANDOFF_READ_ALPHA')

    // 6. Late renewed disclosure review request from A resolving while on B must NOT overwrite B,
    // and neither project renders a duplicate unconfirmed `cloud-manager-review` queue in Tasks.
    switchTo('cloud:proj-alpha')
    await waitFor(() => {
      expect(screen.getAllByText('docs/alpha.md').length).toBeGreaterThan(0)
    })
    fireEvent.change(screen.getByTestId('cloud-disclosure-digest-input'), { target: { value: 'a'.repeat(64) } })
    fireEvent.change(screen.getByTestId('cloud-disclosure-reason-input'), { target: { value: 'Alpha renewed review' } })
    fireEvent.click(screen.getByTestId('cloud-disclosure-request-btn'))
    switchTo('cloud:proj-beta')
    await waitFor(() => {
      expect(screen.getAllByText('materials/beta.md').length).toBeGreaterThan(0)
    })
    // B keeps its own empty disclosure inputs while A's request is still in flight.
    expect(screen.getByTestId<HTMLInputElement>('cloud-disclosure-digest-input').value).toBe('')
    expect(screen.getByTestId<HTMLInputElement>('cloud-disclosure-reason-input').value).toBe('')
    fireEvent.click(screen.getByRole('tab', { name: 'Tasks' }))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-view-tasks').textContent).toContain('Verified proj-beta stations.')
    })
    expect(screen.queryByTestId('cloud-manager-review')).toBeNull()
    const callsBeforeDisclosureResolve = getOverviewSpy.mock.calls.length
    await act(async () => {
      pendingDisclosureReview.resolve(undefined)
      await pendingDisclosureReview.promise
    })
    expect(getOverviewSpy.mock.calls.length).toBe(callsBeforeDisclosureResolve)
    expect(screen.queryByTestId('cloud-manager-review')).toBeNull()
    expect(screen.getByTestId('cloud-view-tasks').textContent).toContain('Verified proj-beta stations.')

    // 7. Pending download folder picker from A resolving after switching to B must abort before downloadAssetToLocal.
    switchTo('cloud:proj-alpha')
    await waitFor(() => {
      expect(screen.getByTestId('cloud-view-tasks').textContent).toContain('Verified proj-alpha stations.')
    })
    fireEvent.click(screen.getByRole('tab', { name: 'Assets' }))
    fireEvent.click(screen.getByRole('button', { name: 'Download to Folder' }))
    switchTo('cloud:proj-beta')
    await waitFor(() => {
      expect(screen.getAllByText('materials/beta.md').length).toBeGreaterThan(0)
    })
    await act(async () => {
      pendingPickDir.resolve('/tmp/downloads')
      await pendingPickDir.promise
    })
    expect(downloadAssetSpy).not.toHaveBeenCalled()

    // 8. Unmount cleanly while in cloud mode without errors or stray session openings.
    unmount()
    expect(openSessionSpy).not.toHaveBeenCalled()
  })

  it('handles same-project unauthorized, disconnected, role downgrade, actor-scoped content, and removed assets in zh/en', async () => {
    const carolAlphaBase = makeCloudProject({
      projectCode: 'proj-alpha',
      targetId: 'emp-alpha',
      targetName: 'Alpha Researcher',
      cardTitle: 'Alpha coastal task',
      assetPath: 'docs/alpha.md',
      isDesignatedManager: true,
      standingTeamsQualified: true,
      ownerMemberId: 'carol',
    })
    const carolAlpha: CloudProjectOverview = {
      ...carolAlphaBase,
      plan: {
        ...carolAlphaBase.plan,
        items: [{
          ...carolAlphaBase.plan.items[0]!,
          privateTaskOwnerMemberId: 'bob',
          privateTaskId: 'ptask-bob-secret',
          privateTaskTitle: 'BOB_PRIVATE_CARD_SECRET',
        }],
      },
      activity: [
        ...carolAlphaBase.activity,
        {
          seq: 2,
          eventId: 'act-bob-private',
          projectCode: 'proj-alpha',
          kind: 'private_task_event',
          visibility: 'private',
          ownerMemberId: 'bob',
          actorMemberId: 'bob',
          summary: 'BOB_PRIVATE_ACTIVITY_SECRET',
          targetRef: null,
          createdAt: '2026-12-19T10:11:00.000Z',
        },
      ],
      assets: [
        ...carolAlphaBase.assets,
        {
          ...carolAlphaBase.assets[0]!,
          relativePath: 'docs/removed-old.md',
          status: 'removed',
        },
      ],
      assignments: [
        ...carolAlphaBase.assignments,
        {
          ...carolAlphaBase.assignments[0]!,
          assignmentId: 'assign-bob-private',
          taskId: 'ptask-bob-secret',
          ownerMemberId: 'bob',
          prompt: 'BOB_PRIVATE_PROMPT_SECRET',
          resultSummary: 'BOB_PRIVATE_RESULT_SECRET',
          status: 'running',
        },
      ],
      handoffs: [
        {
          ...carolAlphaBase.handoffs[0]!,
          handoffId: 'hoff-bob-pending',
          submittedByMemberId: 'bob',
          summary: 'Bob pending handoff',
          status: 'pending_review',
        },
        {
          ...carolAlphaBase.handoffs[0]!,
          handoffId: 'hoff-carol-pending',
          submittedByMemberId: 'carol',
          summary: 'Carol own handoff',
          status: 'pending_review',
        },
      ],
    }
    const beta = makeCloudProject({
      projectCode: 'proj-beta',
      targetId: 'emp-beta',
      targetName: 'Beta Researcher',
      cardTitle: 'Beta task',
      assetPath: 'materials/beta.md',
      ownerMemberId: 'carol',
    })

    let mode: 'manager' | 'demoted' | 'unauthorized_cached' | 'unauthorized_removed' | 'disconnected' = 'manager'
    const cloudOps = createBaseCloudOps(carolAlpha, beta, {
      listJoinedProjects: vi.fn(async (): Promise<CloudJoinedProjectsResult> => {
        if (mode === 'disconnected') {
          return { enrolled: false, organizationName: null, memberId: null, projects: [] }
        }
        if (mode === 'unauthorized_removed') {
          return { enrolled: true, organizationName: 'Coastal Conservation Org', memberId: 'carol', projects: [beta.summary] }
        }
        return {
          enrolled: true,
          organizationName: 'Coastal Conservation Org',
          memberId: 'carol',
          projects: [
            { ...carolAlpha.summary, isDesignatedManager: mode === 'manager', standingTeamsQualified: mode === 'manager' },
            beta.summary,
          ],
        }
      }),
      getOverview: vi.fn(async (code: string) => {
        if (code === 'proj-beta') return beta
        if (mode === 'unauthorized_cached' || mode === 'unauthorized_removed') {
          throw new ProjectWorkbenchRpcError(
            'Cloud project is not authorized for this member',
            'desktopProjectWorkspace/failed',
            'PROJECT_NOT_AUTHORIZED',
          )
        }
        if (mode === 'disconnected') {
          throw new ProjectWorkbenchRpcError(
            'Desktop disconnected from organization',
            'desktopProjectWorkspace/failed',
            'CLOUD_NOT_ENROLLED',
          )
        }
        if (mode === 'demoted') {
          return {
            ...carolAlpha,
            summary: {
              ...carolAlpha.summary,
              isDesignatedManager: false,
              standingTeamsQualified: false,
              supportedStandingTeams: [],
            },
          }
        }
        return carolAlpha
      }),
    })

    mountWorkbench({
      locale: 'zh',
      workspaces: [makeWorkspaceView('ws-1', '本地目录', '/tmp/ws-1')],
      cloudOps,
    })

    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'Coastal Conservation Org / proj-alpha' })).toBeTruthy()
    })
    fireEvent.change(screen.getByLabelText('项目工作区'), { target: { value: 'cloud:proj-alpha' } })

    // 1. Actor-scoped content & removed assets: Bob's private card/activity/assignment and removed asset stay hidden.
    await waitFor(() => {
      expect(screen.getByTestId('cloud-plan-card-card-1').textContent).toContain('Alpha coastal task')
    })
    expect(document.body.textContent ?? '').not.toContain('BOB_PRIVATE_CARD_SECRET')
    expect(document.body.textContent ?? '').not.toContain('BOB_PRIVATE_RESULT_SECRET')
    expect(screen.queryByTestId('cloud-mention-asset-docs/removed-old.md')).toBeNull()

    fireEvent.click(screen.getByRole('tab', { name: '动态' }))
    expect(document.body.textContent ?? '').not.toContain('BOB_PRIVATE_ACTIVITY_SECRET')

    fireEvent.click(screen.getByRole('tab', { name: '任务' }))
    expect(screen.queryByTestId('cloud-manager-review')).toBeNull()
    expect(screen.getByTestId('cloud-config-rail').textContent).toContain('项目负责人')
    expect(document.body.textContent ?? '').not.toContain('BOB_PRIVATE_PROMPT_SECRET')

    fireEvent.click(screen.getByRole('tab', { name: '资产' }))
    expect(document.body.textContent ?? '').not.toContain('docs/removed-old.md')
    expect(screen.getByTestId('handoff-cancel-hoff-bob-pending')).toBeTruthy()
    expect(screen.getByTestId('handoff-cancel-hoff-carol-pending')).toBeTruthy()

    // Seed KB search result before role downgrade & unauthorized transitions.
    fireEvent.change(screen.getByPlaceholderText('检索已验证的项目源文档...'), { target: { value: 'coastal' } })
    fireEvent.click(screen.getByRole('button', { name: '检索知识库' }))
    await waitFor(() => {
      expect(document.body.textContent ?? '').toContain('Verified passage for proj-alpha')
    })

    // 2. Role downgrade on same project: manager role badge and manager cancel on Bob's handoff disappear; Carol's own stays.
    mode = 'demoted'
    fireEvent.click(screen.getByTestId('cloud-project-reload'))
    await waitFor(() => {
      expect(screen.getByTestId('standing-team-unqualified-notice')).toBeTruthy()
    })
    expect(screen.queryByTestId('handoff-cancel-hoff-bob-pending')).toBeNull()
    expect(screen.getByTestId('handoff-cancel-hoff-carol-pending')).toBeTruthy()
    expect(screen.getByTestId('cloud-config-rail').textContent).toContain('项目成员')
    fireEvent.click(screen.getByRole('tab', { name: '任务' }))
    expect(screen.queryByTestId('cloud-manager-review')).toBeNull()

    // 3. Unauthorized on same project (while project still listed): cached overview, KB hits, rail, composer clear immediately!
    mode = 'unauthorized_cached'
    fireEvent.click(screen.getByTestId('cloud-project-reload'))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-error').textContent).toContain('not authorized')
    })
    expect(document.body.textContent ?? '').not.toContain('Alpha coastal task')
    expect(document.body.textContent ?? '').not.toContain('Verified passage for proj-alpha')
    expect(screen.queryByTestId('cloud-config-rail')).toBeNull()
    expect(screen.queryByTestId('cloud-persistent-composer')).toBeNull()

    // 4. Project removed from joined catalog: Retry exits revoked project cleanly with no dangling option.
    mode = 'unauthorized_removed'
    fireEvent.click(screen.getByTestId('cloud-project-retry'))
    await waitFor(() => {
      expect(screen.queryByRole('option', { name: 'Coastal Conservation Org / proj-alpha' })).toBeNull()
    })
    expect(screen.queryByTestId('cloud-project-panel')).toBeNull()
    expect(screen.getByText('离线本地模式')).toBeTruthy()

    // 5. Open proj-beta, bind local folder + type draft, then disconnect: cloud UI exits cleanly and cache is purged.
    fireEvent.change(screen.getByLabelText('项目工作区'), { target: { value: 'cloud:proj-beta' } })
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-panel')).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId('exec-mode-local'))
    fireEvent.change(screen.getByTestId('cloud-local-ws-select'), { target: { value: 'ws-1' } })
    fireEvent.change(screen.getByPlaceholderText(/向当前云端项目派发任务/), { target: { value: 'Beta before disconnect' } })

    mode = 'disconnected'
    fireEvent.click(screen.getByTestId('cloud-project-reload'))
    await waitFor(() => {
      expect(screen.queryByTestId('cloud-project-panel')).toBeNull()
      expect(screen.queryByRole('option', { name: 'Coastal Conservation Org / proj-beta' })).toBeNull()
    })
    expect(screen.getByText('离线本地模式')).toBeTruthy()
  })

  it('isolates repeated projectCode across tenant changes and member account changes, purging prior drafts, folder bindings, and retry IDs', async () => {
    const org1BobAlpha = makeCloudProject({
      tenantId: 'tenant-1',
      organizationName: 'Org One',
      projectCode: 'proj-alpha',
      targetId: 'emp-org1',
      targetName: 'Org1 Bot',
      cardTitle: 'Org1 Bob Plan Item',
      assetPath: 'docs/org1.md',
      isDesignatedManager: false,
      ownerMemberId: 'bob',
    })
    const org2BobAlpha = makeCloudProject({
      tenantId: 'tenant-2',
      organizationName: 'Org Two',
      projectCode: 'proj-alpha',
      targetId: 'emp-org2',
      targetName: 'Org2 Bot',
      cardTitle: 'Org2 Bob Plan Item',
      assetPath: 'docs/org2.md',
      isDesignatedManager: false,
      ownerMemberId: 'bob',
    })
    const org2CarolAlpha = makeCloudProject({
      tenantId: 'tenant-2',
      organizationName: 'Org Two',
      projectCode: 'proj-alpha',
      targetId: 'emp-org2',
      targetName: 'Org2 Bot',
      cardTitle: 'Org2 Carol Plan Item',
      assetPath: 'docs/org2.md',
      isDesignatedManager: true,
      ownerMemberId: 'carol',
    })

    let activeIdentity: 'org1-bob' | 'org2-bob' | 'org2-carol' = 'org1-bob'
    const submitAssignmentSpy = vi.fn(async (req: { readonly assignmentId: string }) => {
      if (activeIdentity === 'org1-bob') throw new Error('Org1 transient timeout')
      return {
        assignment: { ...org2BobAlpha.assignments[0]!, assignmentId: req.assignmentId },
        idempotentReplay: false,
      }
    })
    const cloudOps = createBaseCloudOps(org1BobAlpha, org2BobAlpha, {
      listJoinedProjects: vi.fn(async (): Promise<CloudJoinedProjectsResult> => {
        if (activeIdentity === 'org1-bob') {
          return { enrolled: true, organizationName: 'Org One', memberId: 'bob', projects: [org1BobAlpha.summary] }
        }
        if (activeIdentity === 'org2-bob') {
          return { enrolled: true, organizationName: 'Org Two', memberId: 'bob', projects: [org2BobAlpha.summary] }
        }
        return { enrolled: true, organizationName: 'Org Two', memberId: 'carol', projects: [org2CarolAlpha.summary] }
      }),
      getOverview: vi.fn(async () => {
        if (activeIdentity === 'org1-bob') return org1BobAlpha
        if (activeIdentity === 'org2-bob') return org2BobAlpha
        return org2CarolAlpha
      }),
      submitAssignment: submitAssignmentSpy,
    })

    mountWorkbench({
      locale: 'en',
      workspaces: [makeWorkspaceView('ws-1', 'Local Folder', '/tmp/ws-1')],
      cloudOps,
    })

    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'Org One / proj-alpha' })).toBeTruthy()
    })
    fireEvent.change(screen.getByLabelText('Project Workspace'), { target: { value: 'cloud:proj-alpha' } })
    await waitFor(() => {
      expect(screen.getByTestId('cloud-plan-card-card-1').textContent).toContain('Org1 Bob Plan Item')
    })

    // Seed Org 1 Bob drafts, explicit local folder binding, and a failed retry ID on repeated projectCode `proj-alpha`.
    fireEvent.change(screen.getByPlaceholderText('New plan card title...'), { target: { value: 'ORG1-DRAFT' } })
    fireEvent.click(screen.getByTestId('exec-mode-local'))
    fireEvent.change(screen.getByTestId('cloud-local-ws-select'), { target: { value: 'ws-1' } })
    fireEvent.change(screen.getByPlaceholderText(/Describe your task/), { target: { value: 'Org1 composer secret' } })
    fireEvent.click(screen.getByTestId('plan-card-run-card-1'))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-error').textContent).toContain('Org1 transient timeout')
    })
    const org1AssignmentId = (submitAssignmentSpy.mock.calls[0]?.[0] as { readonly assignmentId: string }).assignmentId

    // 1. Switch TENANT (tenant-1 -> tenant-2) with the SAME projectCode `proj-alpha`!
    activeIdentity = 'org2-bob'
    fireEvent.click(screen.getByTestId('cloud-project-reload'))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-plan-card-card-1').textContent).toContain('Org2 Bob Plan Item')
      expect(screen.getByTestId('cloud-config-rail').textContent).toContain('Org Two / proj-alpha')
    })
    expect(document.body.textContent ?? '').not.toContain('Org1 Bob Plan Item')
    expect(screen.getByPlaceholderText<HTMLInputElement>('New plan card title...').value).toBe('')
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>(/Describe your task/).value).toBe('')
    fireEvent.click(screen.getByTestId('exec-mode-local'))
    expect(screen.getByTestId<HTMLSelectElement>('cloud-local-ws-select').value).toBe('')
    expect(screen.getByTestId('cloud-local-unbound-notice')).toBeTruthy()

    // Running card-1 in Org 2 must mint a fresh assignmentId (never reusing Org 1's retry ID).
    fireEvent.click(screen.getByTestId('plan-card-run-card-1'))
    await waitFor(() => {
      expect(submitAssignmentSpy).toHaveBeenCalledTimes(2)
    })
    const org2AssignmentId = (submitAssignmentSpy.mock.calls[1]?.[0] as { readonly assignmentId: string }).assignmentId
    expect(org2AssignmentId).not.toBe(org1AssignmentId)

    // 2. Switch ACCOUNT (bob -> carol) within the SAME tenant-2 and SAME projectCode `proj-alpha`!
    fireEvent.change(screen.getByPlaceholderText('New plan card title...'), { target: { value: 'BOB-ORG2-DRAFT' } })
    fireEvent.change(screen.getByTestId('cloud-local-ws-select'), { target: { value: 'ws-1' } })

    activeIdentity = 'org2-carol'
    fireEvent.click(screen.getByTestId('cloud-project-reload'))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-plan-card-card-1').textContent).toContain('Org2 Carol Plan Item')
    })
    expect(screen.getByPlaceholderText<HTMLInputElement>('New plan card title...').value).toBe('')
    fireEvent.click(screen.getByTestId('exec-mode-local'))
    expect(screen.getByTestId<HTMLSelectElement>('cloud-local-ws-select').value).toBe('')
    fireEvent.click(screen.getByRole('tab', { name: 'Tasks' }))
    expect(screen.queryByTestId('cloud-manager-review')).toBeNull()
    expect(screen.getByTestId('cloud-config-rail').textContent).toContain('Project Manager')
  })

  it('rejects a tenant-mismatched overview response and triggers discovery refresh rather than binding it under the old tenant scope', async () => {
    const org1Alpha = makeCloudProject({
      tenantId: 'tenant-1',
      organizationName: 'Org One',
      projectCode: 'proj-alpha',
      targetId: 'emp-1',
      targetName: 'Org1 Bot',
      cardTitle: 'Org1 Card',
      assetPath: 'docs/org1.md',
    })
    const org2Alpha = makeCloudProject({
      tenantId: 'tenant-2',
      organizationName: 'Org Two',
      projectCode: 'proj-alpha',
      targetId: 'emp-2',
      targetName: 'Org2 Bot',
      cardTitle: 'Org2 Drifted Card',
      assetPath: 'docs/org2.md',
    })

    let discoveryCalls = 0
    const cloudOps = createBaseCloudOps(org1Alpha, org2Alpha, {
      listJoinedProjects: vi.fn(async (): Promise<CloudJoinedProjectsResult> => {
        discoveryCalls += 1
        if (discoveryCalls === 1) {
          return { enrolled: true, organizationName: 'Org One', memberId: 'bob', projects: [org1Alpha.summary] }
        }
        return { enrolled: true, organizationName: 'Org Two', memberId: 'bob', projects: [org2Alpha.summary] }
      }),
      getOverview: vi.fn(async () => org2Alpha),
    })

    mountWorkbench({
      locale: 'en',
      workspaces: [],
      cloudOps,
    })

    // First overview returned tenant-2 while discovery held tenant-1 -> triggers discovery refresh and cleanly renders tenant-2.
    await waitFor(() => {
      expect(screen.getByTestId('cloud-plan-card-card-1').textContent).toContain('Org2 Drifted Card')
      expect(screen.getByTestId('cloud-config-rail').textContent).toContain('Org Two / proj-alpha')
    })
    expect(discoveryCalls).toBe(2)
  })

  it('wires explicit user collaboration transition in local and cloud Tasks without inferring transition from view switches or folder picks', async () => {
    const alpha = makeCloudProject({
      projectCode: 'proj-alpha',
      targetId: 'emp-alpha',
      targetName: 'Alpha Researcher',
      cardTitle: 'Alpha card',
      assetPath: 'docs/alpha.md',
    })
    const beta = makeCloudProject({
      projectCode: 'proj-beta',
      targetId: 'emp-beta',
      targetName: 'Beta Researcher',
      cardTitle: 'Beta card',
      assetPath: 'materials/beta.md',
    })

    const transitionedSessions = new Set<string>()
    const transitionSpy = vi.fn<NonNullable<ProjectWorkbenchOps['transitionSessionToCollaboration']>>(async (input) => {
      transitionedSessions.add(input.sessionId)
      return {
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        epoch: 2,
        transitionedToCollaboration: true,
        cancelledAgentCount: 0,
        personalCredentialTainted: false,
      }
    })
    const cloudOps = createBaseCloudOps(alpha, beta)

    const ctx = new Context()
    const locale = new LocaleRuntime(ctx)
    locale.setLocale('en')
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

    const ws1 = makeWorkspaceView('ws-1', 'Local Folder', '/tmp/ws-1')
    const wsStore = createSnapshotStore<WorkspaceSnapshot>({
      items: [ws1],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      state: 'idle',
      phase: 'ready',
      error: null,
    })
    const workspaces: IWorkspaces = {
      list: wsStore,
      create: vi.fn(async () => ws1),
      initializeDefault: vi.fn(async () => undefined),
      rename: vi.fn(async () => ws1),
      delete: vi.fn(async () => {}),
      insertBefore: vi.fn(async () => {}),
      archiveSession: vi.fn(async () => {}),
      unarchiveSession: vi.fn(async () => {}),
      pinSession: vi.fn(async () => {}),
      unpinSession: vi.fn(async () => {}),
      insertSessionBefore: vi.fn(async () => ws1),
    }
    const uiWorkspace = {
      pickDirectory: vi.fn(async () => '/tmp/downloads'),
      openSession: vi.fn(),
    } as Pick<UiWorkspace, 'pickDirectory' | 'openSession'> as UiWorkspace
    const connection = {
      rpc: { call: vi.fn(async () => ({ ok: true as const, value: {} })) },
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

    const ops: ProjectWorkbenchOps = {
      getOverview: vi.fn(async (wsId: string): Promise<ProjectWorkspaceOverview> => {
        const base = makeLocalOverview(wsId)
        const s1 = SessionId('sess-local-priv-1')
        const s2 = SessionId('sess-local-priv-2')
        return {
          ...base,
          sessions: [
            {
              sessionId: s1,
              workspaceId: brandString<WorkspaceId>(wsId),
              title: 'Private Local Analysis 1',
              isPrivate: true,
              bundleRevision: 1,
              createdAt: 1_700_000_000_001,
            },
            {
              sessionId: s2,
              workspaceId: brandString<WorkspaceId>(wsId),
              title: 'Private Local Analysis 2',
              isPrivate: true,
              bundleRevision: 1,
              createdAt: 1_700_000_000_002,
            },
          ],
          sharedSessions: [],
          sessionCredentialStatuses: Object.fromEntries(
            [s1, s2].filter(id => transitionedSessions.has(id)).map(id => [id, {
              workspaceId: wsId,
              sessionId: id,
              mode: 'collaborative' as const,
              epoch: 2,
              transitionedToCollaboration: true,
              personalCredentialTainted: false,
            }]),
          ),
        }
      }),
      updateBundle: vi.fn(),
      confirmCredentialBinding: vi.fn(),
      exportSnapshot: vi.fn(),
      createPlanCard: vi.fn(),
      updatePlanCard: vi.fn(),
      movePlanCard: vi.fn(),
      deletePlanCard: vi.fn(),
      exportPlanMarkdown: vi.fn(),
      submitComposer: vi.fn(),
      grantScopedPermission: vi.fn(),
      revokeScopedPermission: vi.fn(),
      transitionSessionToCollaboration: transitionSpy,
      cloud: cloudOps,
    }

    applyProjectWorkspaceClient(ctx, { ops })
    render(slots.renderSlot('root', {}) as ReactElement)

    // 1. Opening views, toggling Shared Preview, switching to Cloud, downloading an asset, and binding ws-1
    // MUST NOT infer or trigger transitionSessionToCollaboration!
    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'Coastal Conservation Org / proj-alpha' })).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('tab', { name: 'Tasks' }))
    await waitFor(() => {
      expect(screen.getByTestId('session-enter-collaboration-sess-local-priv-1')).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Shared Preview' }))
    expect(screen.queryByTestId('session-enter-collaboration-sess-local-priv-1')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Local (Full)' }))

    fireEvent.change(screen.getByLabelText('Project Workspace'), { target: { value: 'cloud:proj-alpha' } })
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-panel')).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('tab', { name: 'Assets' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Download to Folder' })).toBeTruthy()
    })
    const downloadSpy = vi.spyOn(cloudOps, 'downloadAssetToLocal')
    fireEvent.click(screen.getByRole('button', { name: 'Download to Folder' }))
    await waitFor(() => {
      expect(downloadSpy).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId('exec-mode-local').hasAttribute('disabled')).toBe(false)
    })
    fireEvent.click(screen.getByTestId('exec-mode-local'))
    fireEvent.change(screen.getByTestId('cloud-local-ws-select'), { target: { value: 'ws-1' } })
    expect(transitionSpy).not.toHaveBeenCalled()

    // 2. Explicit Cloud Tasks action transitions ONLY sess-local-priv-2 into cloud_project with exact workspace/session/actor!
    fireEvent.click(screen.getByRole('tab', { name: 'Tasks' }))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-session-enter-collaboration-sess-local-priv-2')).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId('cloud-session-enter-collaboration-sess-local-priv-2'))
    await waitFor(() => {
      expect(transitionSpy).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId('cloud-local-session-restricted-sess-local-priv-2')).toBeTruthy()
    })
    expect(transitionSpy).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: 'ws-1',
      sessionId: 'sess-local-priv-2',
      targetMode: 'cloud_project',
    }))
    expect((transitionSpy.mock.calls[0]?.[0] as { readonly reason?: string }).reason).toContain('proj-alpha')
    expect((transitionSpy.mock.calls[0]?.[0] as { readonly reason?: string }).reason).toContain('bob')

    // Switching Cloud A -> Cloud B must NOT expose A's bound local companion sessions under B!
    fireEvent.change(screen.getByLabelText('Project Workspace'), { target: { value: 'cloud:proj-beta' } })
    await waitFor(() => {
      expect(screen.getByTestId('cloud-view-tasks').textContent).toContain('Verified proj-beta stations.')
    })
    expect(screen.queryByTestId('cloud-bound-local-sessions')).toBeNull()

    // 3. Local Tasks explicit action transitions sess-local-priv-1 into collaborative
    // while keeping the private session hidden in Shared Preview.
    fireEvent.change(screen.getByLabelText('Project Workspace'), { target: { value: 'ws-1' } })
    await waitFor(() => {
      expect(screen.getByTestId('session-enter-collaboration-sess-local-priv-1')).toBeTruthy()
      expect(screen.getByTestId('session-collab-restricted-sess-local-priv-2')).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId('session-enter-collaboration-sess-local-priv-1'))
    await waitFor(() => {
      expect(transitionSpy).toHaveBeenCalledTimes(2)
      expect(screen.getByTestId('session-collab-restricted-sess-local-priv-1')).toBeTruthy()
    })
    expect(transitionSpy).toHaveBeenNthCalledWith(2, expect.objectContaining({
      workspaceId: 'ws-1',
      sessionId: 'sess-local-priv-1',
      targetMode: 'collaborative',
    }))
    fireEvent.click(screen.getByRole('button', { name: 'Shared Preview' }))
    expect(document.body.textContent ?? '').not.toContain('Private Local Analysis 1')
    expect(document.body.textContent ?? '').not.toContain('Private Local Analysis 2')
  })

  it('tracks running cloud assignments through Refresh, Cancel, and lost-first-response reconciliation without losing retry identity', async () => {
    const alpha = makeCloudProject({
      projectCode: 'proj-alpha',
      targetId: 'emp-alpha',
      targetName: 'Alpha Researcher',
      cardTitle: 'Alpha Survey',
      assetPath: 'docs/alpha.md',
    })
    const beta = makeCloudProject({
      projectCode: 'proj-beta',
      targetId: 'emp-beta',
      targetName: 'Beta Researcher',
      cardTitle: 'Beta Survey',
      assetPath: 'docs/beta.md',
    })
    const liveAssignments: CloudProjectOverview['assignments'][number][] = []
    let completeSlowOnNextOverview = false
    let lostResponseFailOnce = true
    let serverAdmittedLostId = ''

    const baseCloud = createBaseCloudOps(alpha, beta)
    const submitSpy = vi.fn<CloudProjectWorkbenchOps['submitAssignment']>(async (req) => {
      if (req.prompt.includes('LOST_RESPONSE_TASK') && lostResponseFailOnce) {
        lostResponseFailOnce = false
        serverAdmittedLostId = req.assignmentId
        liveAssignments.unshift({
          assignmentId: req.assignmentId,
          taskId: 'ptask-lost-admitted',
          tenantId: alpha.summary.tenantId,
          projectCode: 'proj-alpha',
          planItemId: null,
          targetKind: 'employee',
          targetId: 'emp-alpha',
          targetName: 'Alpha Researcher',
          standingTeamTemplate: null,
          pinnedRevisionId: 'rev-proj-alpha-1',
          pinnedTargetGeneration: 1,
          pinnedSeats: alpha.assignments[0]!.pinnedSeats,
          pinnedAssetDigests: [],
          prompt: req.prompt,
          ownerMemberId: 'bob',
          status: 'running',
          resultSummary: null,
          errorCode: null,
          errorMessage: null,
          createdAt: '2026-12-20T00:05:00Z',
          admittedAt: '2026-12-20T00:05:00Z',
          completedAt: null,
          updatedAt: '2026-12-20T00:05:00Z',
        })
        throw new Error('Resident admin TLS request timed out after 15000ms')
      }
      const created: CloudProjectAssignmentView = {
        assignmentId: req.assignmentId,
        taskId: `ptask-${liveAssignments.length + 1}`,
        tenantId: alpha.summary.tenantId,
        projectCode: 'proj-alpha',
        planItemId: req.planItemId ?? null,
        targetKind: req.targetKind,
        targetId: req.targetId,
        targetName: 'Alpha Researcher',
        standingTeamTemplate: null,
        pinnedRevisionId: 'rev-proj-alpha-1',
        pinnedTargetGeneration: 1,
        pinnedSeats: alpha.assignments[0]!.pinnedSeats,
        pinnedAssetDigests: [],
        prompt: req.prompt,
        ownerMemberId: 'bob',
        status: 'running',
        resultSummary: null,
        errorCode: null,
        errorMessage: null,
        createdAt: '2026-12-20T00:01:00Z',
        admittedAt: '2026-12-20T00:01:00Z',
        completedAt: null,
        updatedAt: '2026-12-20T00:01:00Z',
      }
      liveAssignments.unshift(created)
      return { assignment: created, idempotentReplay: false }
    })

    const cancelSpy = vi.fn<CloudProjectWorkbenchOps['cancelAssignment']>(async (req) => {
      const idx = liveAssignments.findIndex(a => a.assignmentId === req.assignmentId)
      const next = {
        ...liveAssignments[idx]!,
        status: 'cancelled' as const,
        resultSummary: null,
        errorCode: 'CANCELLED_BY_OWNER',
        errorMessage: 'Cancelled by owner',
      }
      liveAssignments[idx] = next
      return next
    })

    const cloudOps: CloudProjectWorkbenchOps = {
      ...baseCloud,
      getOverview: vi.fn(async () => {
        if (completeSlowOnNextOverview) {
          for (let i = 0; i < liveAssignments.length; i += 1) {
            const cur = liveAssignments[i]!
            if (cur.prompt.includes('SLOW_CLOUD_TASK') && cur.status === 'running') {
              liveAssignments[i] = {
                ...cur,
                status: 'completed',
                resultSummary: 'SLOW_CLOUD_RESULT_VERIFIED',
                completedAt: '2026-12-20T00:02:00Z',
              }
            }
          }
        }
        return {
          ...alpha,
          assignments: [...liveAssignments],
        }
      }),
      submitAssignment: submitSpy,
      cancelAssignment: cancelSpy,
    }

    mountWorkbench({
      locale: 'en',
      cloudOps,
      workspaces: [],
    })

    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-panel')).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('tab', { name: 'Tasks' }))

    // 1. Submit slow cloud task -> receives immediate 'running' receipt with Linux hint and Cancel button.
    const composer = screen.getByPlaceholderText(
      'Describe your task for this cloud project, or switch to Local Companion...',
    ) as HTMLTextAreaElement
    fireEvent.change(composer, { target: { value: 'SLOW_CLOUD_TASK run 25s analysis' } })
    fireEvent.click(screen.getByTestId('cloud-composer-send'))
    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledTimes(1)
    })
    const slowAssignId = submitSpy.mock.calls[0]![0].assignmentId
    await waitFor(() => {
      expect(screen.getByTestId(`cloud-assignment-running-hint-${slowAssignId}`)).toBeTruthy()
      expect(screen.getByTestId(`cloud-assignment-cancel-${slowAssignId}`)).toBeTruthy()
    })

    // Refresh Tasks advances running -> completed and hides Cancel button.
    completeSlowOnNextOverview = true
    fireEvent.click(screen.getByTestId('cloud-tasks-refresh'))
    await waitFor(() => {
      expect(screen.getByTestId(`cloud-assignment-card-${slowAssignId}`).textContent).toContain('SLOW_CLOUD_RESULT_VERIFIED')
    })
    expect(screen.queryByTestId(`cloud-assignment-cancel-${slowAssignId}`)).toBeNull()

    // 2. Submit a second running task and cancel it cleanly from Tasks view.
    fireEvent.change(composer, { target: { value: 'CANCEL_ME_TASK long running job' } })
    fireEvent.click(screen.getByTestId('cloud-composer-send'))
    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledTimes(2)
    })
    const cancelAssignId = submitSpy.mock.calls[1]![0].assignmentId
    await waitFor(() => {
      expect(screen.getByTestId(`cloud-assignment-cancel-${cancelAssignId}`)).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId(`cloud-assignment-cancel-${cancelAssignId}`))
    await waitFor(() => {
      expect(cancelSpy).toHaveBeenCalledWith({ projectCode: 'proj-alpha', assignmentId: cancelAssignId })
      expect(screen.getByTestId(`cloud-assignment-card-${cancelAssignId}`).textContent).toContain('Cancelled')
    })

    // 3. Lost first response after Linux admitted -> draft stays intact & uncertain banner appears;
    //    clicking Refresh Tasks discovers the admitted running task, reconciles retry slot, and clears matching draft.
    fireEvent.change(composer, { target: { value: 'LOST_RESPONSE_TASK handle dropped receipt' } })
    fireEvent.click(screen.getByTestId('cloud-composer-send'))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-assignment-uncertain-notice')).toBeTruthy()
    })
    expect(composer.value).toBe('LOST_RESPONSE_TASK handle dropped receipt')
    fireEvent.click(screen.getByTestId('cloud-tasks-refresh'))
    await waitFor(() => {
      expect(screen.queryByTestId('cloud-assignment-uncertain-notice')).toBeNull()
      expect(screen.getByTestId(`cloud-assignment-card-${serverAdmittedLostId}`)).toBeTruthy()
    })
    expect(composer.value).toBe('')
  })
})

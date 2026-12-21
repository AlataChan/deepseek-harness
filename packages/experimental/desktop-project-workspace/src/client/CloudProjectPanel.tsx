/**
 * Joined Cloud Project Space four-view workbench panel (Activity, Plan, Tasks,
 * Assets) with persistent local/cloud execution composer, authorized Plan edits
 * and card-linked cloud dispatch, on-demand verified Vault Assets, confined KB
 * search & verified source reading, digest-bound Handoff redaction preview &
 * live verified reading, and renewed disclosure review requests routed to the
 * single enrolled-manager Project Review Inbox.
 * Never exposes SSH or Linux host administrator controls to ordinary members.
 * @module @deepseek-ai/dsh-experimental-desktop-project-workspace/client/CloudProjectPanel
 */

import { type ChangeEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import clsx from 'clsx'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import { Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  CloudAudienceScope,
  CloudDownloadedContinuationView,
  CloudProjectAssignmentView,
  CloudProjectAuthorizedMember,
  CloudProjectDisclosureApprovalView,
  CloudProjectDisclosureEvidence,
  CloudProjectHandoffCitation,
  CloudProjectHandoffPackageView,
  CloudProjectHandoffPreviewView,
  CloudProjectKbReadView,
  CloudProjectKbRetrieveView,
  CloudProjectOverview,
  CloudProjectPlanItemView,
  CloudProjectPublishedTarget,
  CloudProjectSummary,
} from '@deepseek-ai/dsh-experimental-project-workspace/client'
import type { ProjectWorkspaceOverview } from '../remote-types.ts'
import {
  ProjectWorkbenchRpcError,
  type CloudProjectWorkbenchOps,
  type ProjectWorkbenchOps,
} from './rpc-client.ts'
import {
  CloudProjectSchedulesRail,
  type ProjectScheduleNativeBroker,
} from './CloudProjectSchedulesRail.tsx'
import {
  VAULT_ASSET_FILE_ACCEPT,
  computeSha256Hex,
  encodeBytesBase64,
  encodeUtf8Bytes,
  formatByteSize,
  readLocalFileBytes,
  validateVaultByteLength,
  validateVaultRelativePath,
} from './vault-upload.ts'
import css from './ProjectWorkbench.module.css'

/** One of the four primary Project Space views shared with local workspaces. */
export type CloudProjectView = 'activity' | 'plan' | 'tasks' | 'assets'

/** One retry-stable idempotency slot mapping a request fingerprint to its client operation ID. */
export interface CloudRetrySlot {
  readonly scopeKey: string
  readonly fingerprint: string
  readonly id: string
}

/** Per-cloud-project user-authored drafts and explicit choices preserved across view changes. */
export interface CloudProjectDraftState {
  readonly composerDraft: string
  readonly execMode: 'cloud' | 'local'
  readonly boundLocalWorkspaceId: string
  readonly selectedTargetKey: string
  readonly selectedPlanItemId: string
  readonly newCardTitle: string
  readonly newCardDesc: string
  readonly newCardAssignee: string
  readonly uploadPath: string
  readonly uploadContent: string
  readonly kbQuery: string
  readonly kbLayer: 'raw' | 'all'
  readonly handoffDestProject: string
  readonly handoffAudience: CloudAudienceScope
  readonly handoffSummary: string
  readonly handoffApprovalId: string
  readonly disclosureDigest: string
  readonly disclosureAudience: CloudAudienceScope
  readonly disclosureReason: string
  readonly disclosureSourceProject?: string | undefined
  readonly disclosureDestProject?: string | undefined
}

/**
 * Shared cloud project session cache keyed by full `(tenantId, memberId, projectCode)` scope key.
 * Preserves valid drafts, explicit local folder choices, and retry-stable operation IDs across
 * view and mode switches while isolating distinct projects, tenants, and member accounts.
 */
export interface CloudProjectSessionStore {
  readonly draftsByScope: Readonly<Record<string, CloudProjectDraftState>>
  readonly setDraftForScope: (
    scopeKey: string,
    defaultProjectCode: string,
    updater: (prev: CloudProjectDraftState) => CloudProjectDraftState,
  ) => void
  readonly retrySlotsRef: { readonly current: Record<string, CloudRetrySlot> }
}

/** Props accepted by {@link CloudProjectPanel}. */
export interface CloudProjectPanelProps {
  readonly projectCode: string
  readonly tenantId?: string | undefined
  readonly memberId?: string | undefined
  readonly joinedProjects: readonly CloudProjectSummary[]
  readonly localWorkspaces: readonly WorkspaceView[]
  readonly activeView: CloudProjectView
  readonly railOpen?: boolean | undefined
  readonly reloadNonce?: number | undefined
  readonly sessionStore?: CloudProjectSessionStore | undefined
  readonly onAuthOrTenantDrift?: ((projectCode: string, message: string) => void) | undefined
  readonly onRequestReload?: (() => Promise<void> | void) | undefined
  readonly t: TranslateNS<'desktop-project-workspace'>
  readonly ops: ProjectWorkbenchOps
  readonly cloudOps: CloudProjectWorkbenchOps
  readonly onOpenSession: (sessionId: string) => void
  readonly onPickDownloadDir?: (() => Promise<string | null>) | undefined
  readonly showOverlayToast?: ((text: string) => boolean) | undefined
  readonly activeAssignmentPollMs?: number | undefined
  readonly projectSyncFreshnessMs?: number | undefined
  readonly nativeScheduleBroker?: ProjectScheduleNativeBroker | undefined
}

const DEFAULT_ACTIVE_ASSIGNMENT_POLL_MS = 2500
const DEFAULT_PROJECT_SYNC_FRESHNESS_MS = 5000

/**
 * Compute a bounded open-only reconciliation delay with request + paint headroom so
 * server-side writes arriving right after a refresh settles still become visible within
 * `freshnessMs`, without aggressive polling.
 */
function computeFreshnessSyncDelayMs(freshnessMs: number, lastRequestDurationMs: number): number {
  const baseHeadroom = Math.min(1500, Math.max(250, Math.round(freshnessMs * 0.3)))
  const adaptiveHeadroom = Math.min(
    Math.round(freshnessMs * 0.5),
    Math.max(baseHeadroom, Math.round(lastRequestDurationMs * 1.5 + 250)),
  )
  const minFloor = Math.min(freshnessMs, Math.max(200, Math.round(freshnessMs * 0.5)))
  return Math.max(minFloor, freshnessMs - adaptiveHeadroom)
}

function isActiveCloudAssignmentStatus(status: CloudProjectAssignmentView['status']): boolean {
  return status === 'pending_admission' || status === 'admitted' || status === 'running'
}

const CLOUD_PLAN_STATUSES: readonly CloudProjectPlanItemView['status'][] = [
  'todo',
  'in_progress',
  'blocked',
  'review',
  'done',
]

const AUTH_OR_DISCONNECT_CODES = new Set([
  'CLOUD_NOT_ENROLLED',
  'PROJECT_NOT_AUTHORIZED',
  'MEMBER_REMOVED',
  'DEVICE_REVOKED',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'ACCESS_DENIED',
  'NOT_AUTHORIZED',
  'NOT_ENROLLED',
  'DISCONNECTED',
  'REVOKED',
])

const AUTH_OR_DISCONNECT_MESSAGE_RE = new RegExp(
  [
    '\\b(unauthori[sz]ed|not authorized|forbidden|access denied',
    'device revoked|member removed|revoked|not enrolled|disconnect(?:ed)?)\\b',
  ].join('|') + '|未授权|无权|已撤销|已移除|已断开|未连接',
  'i',
)

/**
 * Build a collision-free scope key for one joined cloud project across tenant
 * and member-account changes so repeated `projectCode` values never share cached
 * drafts, bound local folders, or retry IDs.
 * @param tenantId - Owning organization tenant identifier when known.
 * @param memberId - Authenticated enrolled member identifier when known.
 * @param projectCode - Cloud project code within the tenant.
 * @returns Scope key string.
 */
export function buildCloudProjectScopeKey(
  tenantId: string | null | undefined,
  memberId: string | null | undefined,
  projectCode: string,
): string {
  return `${tenantId ?? ''}\u0000${memberId ?? ''}\u0000${projectCode}`
}

/**
 * Create an empty per-project draft record seeded with the project's default handoff destination.
 * @param projectCode - Active cloud project code.
 * @returns Initial empty draft state for that project.
 */
export function createEmptyCloudProjectDraft(projectCode: string): CloudProjectDraftState {
  return {
    composerDraft: '',
    execMode: 'cloud',
    boundLocalWorkspaceId: '',
    selectedTargetKey: '',
    selectedPlanItemId: '',
    newCardTitle: '',
    newCardDesc: '',
    newCardAssignee: 'unassigned',
    uploadPath: '',
    uploadContent: '',
    kbQuery: '',
    kbLayer: 'all',
    handoffDestProject: projectCode,
    handoffAudience: 'project_members',
    handoffSummary: '',
    handoffApprovalId: '',
    disclosureDigest: '',
    disclosureAudience: 'project_members',
    disclosureReason: '',
  }
}

/**
 * Report whether an error from a cloud RPC indicates missing enrollment,
 * disconnection, revocation, or unauthorized project access rather than a
 * transient failure.
 * @param error - Thrown error value.
 * @returns True when cached project data must be cleared immediately.
 */
export function isCloudAuthOrDisconnectError(error: unknown): boolean {
  if (error instanceof ProjectWorkbenchRpcError) {
    const projectCode = error.projectCode?.toUpperCase()
    if (projectCode !== undefined && AUTH_OR_DISCONNECT_CODES.has(projectCode)) return true
    if (AUTH_OR_DISCONNECT_CODES.has(error.code.toUpperCase())) return true
  }
  if (error instanceof Error && 'code' in error) {
    const rawCode = (error as { readonly code?: unknown }).code
    if (typeof rawCode === 'string' && AUTH_OR_DISCONNECT_CODES.has(rawCode.toUpperCase())) {
      return true
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  return AUTH_OR_DISCONNECT_MESSAGE_RE.test(message)
}

function cloudPlanStatusLabel(
  status: CloudProjectPlanItemView['status'],
  t: TranslateNS<'desktop-project-workspace'>,
): string {
  switch (status) {
    case 'todo': return t('plan.status.todo')
    case 'in_progress': return t('plan.status.in_progress')
    case 'blocked': return t('cloud.planStatusBlocked')
    case 'review': return t('plan.status.review')
    case 'done': return t('plan.status.done')
  }
}

function cloudActivityKindLabel(
  kind: string,
  t: TranslateNS<'desktop-project-workspace'>,
): string {
  switch (kind) {
    case 'plan_updated': return t('cloud.activityKind.plan_updated')
    case 'asset_published': return t('cloud.activityKind.asset_published')
    case 'asset_committed':
    case 'asset_uploaded': return t('cloud.activityKind.asset_uploaded')
    case 'asset_removed': return t('cloud.activityKind.asset_removed')
    case 'assignment_submitted': return t('cloud.activityKind.assignment_submitted')
    case 'assignment_completed': return t('cloud.activityKind.assignment_completed')
    case 'handoff_submitted': return t('cloud.activityKind.handoff_submitted')
    case 'handoff_approved': return t('cloud.activityKind.handoff_approved')
    case 'handoff_rejected': return t('cloud.activityKind.handoff_rejected')
    case 'handoff_decided': return t('cloud.activityKind.handoff_decided')
    case 'handoff_cancelled': return t('cloud.activityKind.handoff_cancelled')
    case 'private_task_event': return t('cloud.activityKind.private_task_event')
    case 'schedule_executed': return t('cloud.activityKind.schedule_executed')
    case 'schedule_suppressed': return t('cloud.activityKind.schedule_suppressed')
    case 'im_coentry_event': return t('cloud.activityKind.im_coentry_event')
    default: return t('cloud.activityKind.other')
  }
}

function cloudSourceChannelLabel(
  channel: 'desktop' | 'feishu' | 'dingtalk' | 'project_schedule',
  t: TranslateNS<'desktop-project-workspace'>,
): string {
  switch (channel) {
    case 'desktop': return t('cloud.channel.desktop')
    case 'feishu': return t('cloud.channel.feishu')
    case 'dingtalk': return t('cloud.channel.dingtalk')
    case 'project_schedule': return t('cloud.channel.project_schedule')
  }
}

function cloudKbHitLayerLabel(
  layer: 'raw' | 'wiki',
  t: TranslateNS<'desktop-project-workspace'>,
): string {
  return layer === 'wiki' ? t('cloud.kbHitLayerWiki') : t('cloud.kbHitLayerRaw')
}

function cloudAssignmentStatusLabel(
  status: CloudProjectAssignmentView['status'],
  t: TranslateNS<'desktop-project-workspace'>,
): string {
  switch (status) {
    case 'pending_admission': return t('cloud.assignmentStatus.pending_admission')
    case 'admitted': return t('cloud.assignmentStatus.admitted')
    case 'running': return t('cloud.assignmentStatus.running')
    case 'completed': return t('cloud.assignmentStatus.completed')
    case 'failed': return t('cloud.assignmentStatus.failed')
    case 'cancelled': return t('cloud.assignmentStatus.cancelled')
    case 'suppressed': return t('cloud.assignmentStatus.suppressed')
  }
}

function cloudHandoffStatusLabel(
  status: CloudProjectHandoffPackageView['status'],
  t: TranslateNS<'desktop-project-workspace'>,
): string {
  switch (status) {
    case 'preview': return t('cloud.handoffStatus.preview')
    case 'pending_review': return t('cloud.handoffStatus.pending_review')
    case 'approved': return t('cloud.handoffStatus.approved')
    case 'rejected': return t('cloud.handoffStatus.rejected')
    case 'delivered': return t('cloud.handoffStatus.delivered')
    case 'cancelled': return t('cloud.handoffStatus.cancelled')
  }
}

function cloudDisclosureStatusLabel(
  status: CloudProjectDisclosureApprovalView['status'],
  t: TranslateNS<'desktop-project-workspace'>,
): string {
  switch (status) {
    case 'pending_review': return t('cloud.disclosureStatus.pending_review')
    case 'active': return t('cloud.disclosureStatus.active')
    case 'rejected': return t('cloud.disclosureStatus.rejected')
    case 'cancelled': return t('cloud.disclosureStatus.cancelled')
    case 'revoked': return t('cloud.disclosureStatus.revoked')
  }
}

const AUDIENCE_SCOPE_RANK: Readonly<Record<CloudAudienceScope, number>> = {
  narrow: 1,
  project_members: 2,
  organization_wide: 3,
}

function localizeAudienceScope(
  scope: CloudAudienceScope,
  t: TranslateNS<'desktop-project-workspace'>,
): string {
  switch (scope) {
    case 'narrow': return t('cloud.handoffAudienceNarrow')
    case 'project_members': return t('cloud.handoffAudienceProject')
    case 'organization_wide': return t('cloud.handoffAudienceOrg')
  }
}

function localizeContinuationState(
  state: CloudDownloadedContinuationView['liveState'],
  t: TranslateNS<'desktop-project-workspace'>,
): string {
  switch (state) {
    case 'unchanged': return t('cloud.assetContinuationState.unchanged')
    case 'modified': return t('cloud.assetContinuationState.modified')
    case 'missing': return t('cloud.assetContinuationState.missing')
    case 'invalid_type': return t('cloud.assetContinuationState.invalid_type')
    case 'too_large': return t('cloud.assetContinuationState.too_large')
    case 'unreadable': return t('cloud.assetContinuationState.unreadable')
  }
}

function formatContinuationOptionLabel(
  item: CloudDownloadedContinuationView,
  t: TranslateNS<'desktop-project-workspace'>,
): string {
  const audience = localizeAudienceScope(item.sourceAudienceScope, t)
  const state = localizeContinuationState(item.liveState, t)
  return `${item.fileName} — ${item.localPath} (${item.originProjectCode}: ${item.originRelativePath} · ${audience} · ${state})`
}

function findMatchingActiveApproval(
  approvals: readonly CloudProjectDisclosureApprovalView[] | undefined,
  sha256: string | null,
  minAudience: CloudAudienceScope,
  expectedSourceProjectCode?: string,
  expectedDestinationProjectCode?: string,
): CloudProjectDisclosureApprovalView | undefined {
  if (approvals === undefined || sha256 === null) return undefined
  const normalized = sha256.toLowerCase()
  const minRank = AUDIENCE_SCOPE_RANK[minAudience]
  return approvals.find((approval) => {
    if (approval.status !== 'active') return false
    if (approval.boundDigest.toLowerCase() !== normalized) return false
    if (AUDIENCE_SCOPE_RANK[approval.destinationAudienceScope] < minRank) return false
    if (expectedSourceProjectCode !== undefined && approval.projectCode !== expectedSourceProjectCode) return false
    if (expectedDestinationProjectCode !== undefined) {
      const approvedDest = approval.destinationProjectCode ?? approval.projectCode
      if (approvedDest !== expectedDestinationProjectCode) return false
    }
    return true
  })
}

function refreshApprovalIdForScope(
  currentId: string,
  approvals: readonly CloudProjectDisclosureApprovalView[] | undefined,
  sha256: string | null,
  nextAudience: CloudAudienceScope,
  expectedSourceProjectCode: string | undefined,
  expectedDestinationProjectCode: string | undefined,
  shouldAutoFill: boolean,
): string {
  const trimmed = currentId.trim()
  if (trimmed.length > 0 && approvals !== undefined) {
    const known = approvals.find(item => item.approvalId === trimmed)
    if (known !== undefined) {
      const stillValid = known.status === 'active'
        && sha256 !== null
        && known.boundDigest.toLowerCase() === sha256.toLowerCase()
        && AUDIENCE_SCOPE_RANK[known.destinationAudienceScope] >= AUDIENCE_SCOPE_RANK[nextAudience]
        && (expectedSourceProjectCode === undefined || known.projectCode === expectedSourceProjectCode)
        && (
          expectedDestinationProjectCode === undefined
          || (known.destinationProjectCode ?? known.projectCode) === expectedDestinationProjectCode
        )
      if (stillValid) return currentId
      if (!shouldAutoFill) return ''
      return findMatchingActiveApproval(
        approvals,
        sha256,
        nextAudience,
        expectedSourceProjectCode,
        expectedDestinationProjectCode,
      )?.approvalId ?? ''
    }
    return currentId
  }
  if (!shouldAutoFill) return currentId
  return findMatchingActiveApproval(
    approvals,
    sha256,
    nextAudience,
    expectedSourceProjectCode,
    expectedDestinationProjectCode,
  )?.approvalId ?? ''
}

let clientOpSeq = 0

function makeClientOperationId(prefix: string): string {
  clientOpSeq += 1
  const randomPart = `${Date.now().toString(36)}-${clientOpSeq.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  return `${prefix}-${randomPart}`
}

function encodePlanItemAssignee(item: CloudProjectPlanItemView): string {
  if (item.assigneeKind === 'human') {
    return item.assigneeId !== null ? `member:${item.assigneeId}` : 'human'
  }
  if (item.assigneeKind === 'cloud_employee' && item.assigneeId !== null) {
    return `employee:${item.assigneeId}`
  }
  if (item.assigneeKind === 'standing_team' && item.assigneeId !== null) {
    return `standing_team:${item.assigneeId}`
  }
  return 'unassigned'
}

function decodePlanItemAssignee(
  raw: string,
  members: readonly CloudProjectAuthorizedMember[],
  activeTargets: readonly CloudProjectPublishedTarget[],
): {
  readonly assigneeKind: CloudProjectPlanItemView['assigneeKind']
  readonly assigneeId: string | null
  readonly assigneeLabel: string | null
} {
  if (raw === 'human') {
    return { assigneeKind: 'human', assigneeId: null, assigneeLabel: null }
  }
  if (raw.startsWith('member:')) {
    const id = raw.slice('member:'.length)
    const member = members.find(m => m.memberId === id)
    return {
      assigneeKind: 'human',
      assigneeId: id,
      assigneeLabel: member?.displayName ?? id,
    }
  }
  if (raw.startsWith('employee:')) {
    const id = raw.slice('employee:'.length)
    const target = activeTargets.find(item => item.publishedTargetId === id)
    return {
      assigneeKind: 'cloud_employee',
      assigneeId: id,
      assigneeLabel: target?.name ?? id,
    }
  }
  if (raw.startsWith('standing_team:')) {
    const id = raw.slice('standing_team:'.length)
    const target = activeTargets.find(item => item.publishedTargetId === id)
    return {
      assigneeKind: 'standing_team',
      assigneeId: id,
      assigneeLabel: target?.name ?? id,
    }
  }
  return { assigneeKind: 'unassigned', assigneeId: null, assigneeLabel: null }
}

interface ScopedValue<T> {
  readonly scopeKey: string
  readonly data: T
}

interface VisitScopedValue<T> {
  readonly scopeKey: string
  readonly visitSeq: number
  readonly data: T
}

interface ScopedErrorState {
  readonly scopeKey: string
  readonly message: string
  readonly isQueryError: boolean
}

interface ScopedNoticeState {
  readonly scopeKey: string
  readonly text: string
  readonly seq: number
}

interface UncertainAssignmentSubmission {
  readonly scopeKey: string
  readonly slot: string
  readonly assignmentId: string
  readonly promptText: string
  readonly linkedPlanItemId: string | null
}

interface PendingVaultFileSelection {
  readonly scopeKey: string
  readonly visitSeq: number
  readonly fileName: string
  readonly extension: string
  readonly byteLength: number
  readonly contentType: string
  readonly contentBase64: string
  readonly sha256: string
  readonly defaultPath: string
  readonly consentConfirmed: boolean
  readonly isLocallyEdited: boolean
  readonly renewedApprovalId: string
}

interface PendingVaultContinuationSelection {
  readonly scopeKey: string
  readonly visitSeq: number
  readonly continuation: CloudDownloadedContinuationView
  readonly extension: string
  readonly defaultPath: string
  readonly destinationAudienceScope: CloudAudienceScope
  readonly consentConfirmed: boolean
  readonly consentedAudienceScope: CloudAudienceScope | null
  readonly renewedApprovalId: string
  readonly explicitReleaseApprovalId: string
}

interface ReadingLocalFileVisit {
  readonly scopeKey: string
  readonly visitSeq: number
  readonly fileName: string
}

interface TextUploadDisclosureState {
  readonly scopeKey: string
  readonly visitSeq: number
  readonly isLocallyEdited: boolean
  readonly renewedApprovalId: string
}

/**
 * Render one joined Cloud Project Space across Activity, Plan, Tasks, and Assets
 * with the persistent cross-view local/cloud execution composer.
 * @param props - Active project code, joined project catalog, local workspaces, and RPC ops.
 * @returns Cloud Project Space content and persistent composer.
 */
export function CloudProjectPanel(props: CloudProjectPanelProps) {
  const {
    projectCode,
    tenantId: propTenantId,
    memberId: propMemberId,
    joinedProjects,
    localWorkspaces,
    activeView,
    railOpen = false,
    reloadNonce = 0,
    sessionStore,
    onAuthOrTenantDrift,
    onRequestReload,
    t,
    ops,
    cloudOps,
    onOpenSession,
    onPickDownloadDir,
    showOverlayToast,
    activeAssignmentPollMs = DEFAULT_ACTIVE_ASSIGNMENT_POLL_MS,
    projectSyncFreshnessMs = DEFAULT_PROJECT_SYNC_FRESHNESS_MS,
    nativeScheduleBroker,
  } = props

  const matchedSummary = useMemo(
    () => joinedProjects.find(p => p.projectCode === projectCode) ?? null,
    [joinedProjects, projectCode],
  )
  const activeTenantId = propTenantId ?? matchedSummary?.tenantId ?? ''
  const activeMemberId = propMemberId ?? ''
  const activeScopeKey = buildCloudProjectScopeKey(activeTenantId, activeMemberId, projectCode)

  // Standalone fallback store when mounted outside ProjectWorkbench.
  const [localDraftsByScope, setLocalDraftsByScope] = useState<Readonly<Record<string, CloudProjectDraftState>>>({})
  const localRetrySlotsRef = useRef<Record<string, CloudRetrySlot>>({})
  const setLocalDraftForScope = useCallback((
    scopeKey: string,
    defaultProjectCode: string,
    updater: (prev: CloudProjectDraftState) => CloudProjectDraftState,
  ) => {
    setLocalDraftsByScope(prev => ({
      ...prev,
      [scopeKey]: updater(prev[scopeKey] ?? createEmptyCloudProjectDraft(defaultProjectCode)),
    }))
  }, [])

  const draftsByScope = sessionStore?.draftsByScope ?? localDraftsByScope
  const setDraftForScope = sessionStore?.setDraftForScope ?? setLocalDraftForScope
  const retrySlotsRef = sessionStore?.retrySlotsRef ?? localRetrySlotsRef
  const hasExternalSessionStore = sessionStore !== undefined

  const currentDraft = useMemo(
    () => draftsByScope[activeScopeKey] ?? createEmptyCloudProjectDraft(projectCode),
    [draftsByScope, activeScopeKey, projectCode],
  )
  const updateCurrentDraft = useCallback((
    updater: (prev: CloudProjectDraftState) => CloudProjectDraftState,
  ) => {
    setDraftForScope(activeScopeKey, projectCode, updater)
  }, [activeScopeKey, projectCode, setDraftForScope])

  const getRetryableId = useCallback((
    scopeKey: string,
    slot: string,
    prefix: string,
    fingerprint: string,
  ): string => {
    const existing = retrySlotsRef.current[slot]
    if (existing !== undefined && existing.scopeKey === scopeKey && existing.fingerprint === fingerprint) {
      return existing.id
    }
    const id = makeClientOperationId(prefix)
    retrySlotsRef.current[slot] = { scopeKey, fingerprint, id }
    return id
  }, [retrySlotsRef])

  const clearRetryableId = useCallback((slot: string, expectedFingerprint: string): void => {
    const existing = retrySlotsRef.current[slot]
    if (existing !== undefined && existing.fingerprint === expectedFingerprint) {
      Reflect.deleteProperty(retrySlotsRef.current, slot)
    }
  }, [retrySlotsRef])

  const [overviewState, setOverviewState] = useState<ScopedValue<CloudProjectOverview> | null>(null)
  const [settledScopeKey, setSettledScopeKey] = useState<string | null>(null)
  const [loadingScopeKey, setLoadingScopeKey] = useState<string | null>(null)
  const [errorState, setErrorState] = useState<ScopedErrorState | null>(null)
  const [noticeState, setNoticeState] = useState<ScopedNoticeState | null>(null)
  const [uncertainAssignments, setUncertainAssignments] = useState<readonly UncertainAssignmentSubmission[]>([])
  const uncertainAssignmentsRef = useRef<readonly UncertainAssignmentSubmission[]>([])
  uncertainAssignmentsRef.current = uncertainAssignments
  const [planViewMode, setPlanViewMode] = useState<'table' | 'kanban'>('table')
  const [railTab, setRailTab] = useState<'overview' | 'schedules'>('overview')
  const [lastSyncedAtState, setLastSyncedAtState] = useState<ScopedValue<number> | null>(null)
  const [pageVisible, setPageVisible] = useState<boolean>(
    () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
  )

  // Visit-scoped server read/preview states: never bleed across project switches or visits.
  const [kbResultState, setKbResultState] = useState<VisitScopedValue<CloudProjectKbRetrieveView> | null>(null)
  const [kbReadViewState, setKbReadViewState] = useState<VisitScopedValue<CloudProjectKbReadView> | null>(null)
  const [handoffPreviewState, setHandoffPreviewState] = useState<
    (VisitScopedValue<CloudProjectHandoffPreviewView> & { readonly destinationProjectCode: string }) | null
  >(null)
  const [verifiedHandoffReadState, setVerifiedHandoffReadState] = useState<VisitScopedValue<CloudProjectHandoffPackageView> | null>(null)
  const [deliverablesState, setDeliverablesState] = useState<VisitScopedValue<readonly string[]>>(() => ({
    scopeKey: activeScopeKey,
    visitSeq: 1,
    data: [],
  }))
  const [citationsState, setCitationsState] = useState<VisitScopedValue<readonly CloudProjectHandoffCitation[]>>(() => ({
    scopeKey: activeScopeKey,
    visitSeq: 1,
    data: [],
  }))
  const [boundLocalOverviewState, setBoundLocalOverviewState] = useState<{
    readonly scopeKey: string
    readonly workspaceId: string
    readonly data: ProjectWorkspaceOverview
  } | null>(null)
  const localOverviewSeqRef = useRef(0)
  const localOverviewControllerRef = useRef<AbortController | null>(null)

  // Visit-scoped single-file & recorded continuation selection state: never crosses project/identity switches.
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const fileSelectSeqRef = useRef(0)
  const uploadSeqRef = useRef(0)
  const continuationsSeqRef = useRef(0)
  const [downloadedContinuationsState, setDownloadedContinuationsState] = useState<
    VisitScopedValue<readonly CloudDownloadedContinuationView[]> | null
  >(null)
  const [sourceApprovalsState, setSourceApprovalsState] = useState<
    VisitScopedValue<Readonly<Record<string, readonly CloudProjectDisclosureApprovalView[]>>> | null
  >(null)
  const sourceApprovalsSeqRef = useRef(0)
  const [pendingFileSelection, setPendingFileSelection] = useState<PendingVaultFileSelection | null>(null)
  const pendingFileSelectionRef = useRef<PendingVaultFileSelection | null>(null)
  pendingFileSelectionRef.current = pendingFileSelection
  const [pendingContinuationSelection, setPendingContinuationSelection] = useState<
    PendingVaultContinuationSelection | null
  >(null)
  const pendingContinuationSelectionRef = useRef<PendingVaultContinuationSelection | null>(null)
  pendingContinuationSelectionRef.current = pendingContinuationSelection
  const [readingFileVisit, setReadingFileVisit] = useState<ReadingLocalFileVisit | null>(null)
  const [textDisclosureState, setTextDisclosureState] = useState<TextUploadDisclosureState | null>(null)

  // Per-scope mutation counters keep Project B interactive while Project A settles, and
  // per-visit read counters ensure abandoned reads from an earlier visit never lock a return visit.
  const busyCountRef = useRef<Map<string, number>>(new Map())
  const sendingCountRef = useRef<Map<string, number>>(new Map())
  const readBusyCountRef = useRef<Map<string, number>>(new Map())
  const [busyCountByScope, setBusyCountByScope] = useState<Readonly<Record<string, number>>>({})
  const [sendingCountByScope, setSendingCountByScope] = useState<Readonly<Record<string, number>>>({})
  const [readBusyCountByVisit, setReadBusyCountByVisit] = useState<Readonly<Record<string, number>>>({})

  const mountedRef = useRef(true)
  const tRef = useRef(t)
  tRef.current = t
  const activeScopeKeyRef = useRef(activeScopeKey)
  activeScopeKeyRef.current = activeScopeKey
  const prevScopeKeyRef = useRef(activeScopeKey)
  const prevProjectCodeRef = useRef(projectCode)
  const activeIdentityKey = `${activeTenantId}\u0000${activeMemberId}`
  const prevIdentityKeyRef = useRef(activeIdentityKey)
  const visitSeqRef = useRef(1)
  const [activeVisitSeq, setActiveVisitSeq] = useState(1)
  const loadSeqRef = useRef(0)
  const activeLoadControllerRef = useRef<AbortController | null>(null)
  const overviewInFlightRef = useRef<{ readonly seq: number; readonly promise: Promise<void> } | null>(null)
  const queuedSyncNowRef = useRef<{
    readonly code: string
    readonly originScopeKey: string
    readonly originTenantId: string
  } | null>(null)
  const lastSyncDurationMsRef = useRef(0)
  const lastSyncOutcomeRef = useRef<{
    readonly ok: boolean
    readonly aborted: boolean
    readonly durationMs: number
  }>({ ok: true, aborted: false, durationMs: 0 })
  const kbSearchSeqRef = useRef(0)
  const kbReadSeqRef = useRef(0)
  const handoffPreviewSeqRef = useRef(0)
  const handoffReadSeqRef = useRef(0)
  const tenantDriftRequestedForRef = useRef<string | null>(null)
  const toastSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      visitSeqRef.current += 1
      loadSeqRef.current += 1
      fileSelectSeqRef.current += 1
      uploadSeqRef.current += 1
      continuationsSeqRef.current += 1
      localOverviewSeqRef.current += 1
      activeLoadControllerRef.current?.abort()
      activeLoadControllerRef.current = null
      localOverviewControllerRef.current?.abort()
      localOverviewControllerRef.current = null
    }
  }, [])

  const beginScopeWork = useCallback((
    scopeKey: string,
    kind: 'busy' | 'sending' | 'read',
    visitSeq?: number,
  ): (() => void) | null => {
    const effectiveVisit = visitSeq ?? visitSeqRef.current
    const visitKey = `${scopeKey}\u0001${effectiveVisit}`
    const inFlightTotal = (busyCountRef.current.get(scopeKey) ?? 0)
      + (sendingCountRef.current.get(scopeKey) ?? 0)
      + (readBusyCountRef.current.get(visitKey) ?? 0)
    if (inFlightTotal > 0) return null
    const key = kind === 'read' ? visitKey : scopeKey
    const mapRef = kind === 'sending'
      ? sendingCountRef
      : kind === 'read'
        ? readBusyCountRef
        : busyCountRef
    const setMap = kind === 'sending'
      ? setSendingCountByScope
      : kind === 'read'
        ? setReadBusyCountByVisit
        : setBusyCountByScope
    const nextCount = (mapRef.current.get(key) ?? 0) + 1
    mapRef.current.set(key, nextCount)
    if (mountedRef.current) {
      setMap(prev => ({ ...prev, [key]: nextCount }))
    }
    let finished = false
    return () => {
      if (finished) return
      finished = true
      const remaining = Math.max(0, (mapRef.current.get(key) ?? 1) - 1)
      if (remaining === 0) {
        mapRef.current.delete(key)
      } else {
        mapRef.current.set(key, remaining)
      }
      if (mountedRef.current) {
        setMap((prev) => {
          if (remaining === 0) {
            const next = { ...prev }
            Reflect.deleteProperty(next, key)
            return next
          }
          return { ...prev, [key]: remaining }
        })
      }
    }
  }, [])

  const isVisitCurrent = useCallback((scopeKey: string, visitSeq: number): boolean => (
    mountedRef.current && activeScopeKeyRef.current === scopeKey && visitSeqRef.current === visitSeq
  ), [])

  const showToastNotice = useCallback((scopeKey: string, message: string): void => {
    if (!mountedRef.current || activeScopeKeyRef.current !== scopeKey) return
    if (showOverlayToast?.(message)) {
      setNoticeState(null)
      return
    }
    toastSeqRef.current += 1
    setNoticeState({ scopeKey, text: message, seq: toastSeqRef.current })
  }, [showOverlayToast])

  const clearVisitServerState = useCallback((targetScopeKey: string, targetProjectCode: string): void => {
    if (activeScopeKeyRef.current === targetScopeKey) {
      visitSeqRef.current += 1
      if (mountedRef.current) setActiveVisitSeq(visitSeqRef.current)
      kbSearchSeqRef.current += 1
      kbReadSeqRef.current += 1
      handoffPreviewSeqRef.current += 1
      handoffReadSeqRef.current += 1
      fileSelectSeqRef.current += 1
      uploadSeqRef.current += 1
      continuationsSeqRef.current += 1
      sourceApprovalsSeqRef.current += 1
      if (fileInputRef.current !== null) fileInputRef.current.value = ''
    }
    const staleSelected = pendingFileSelectionRef.current?.scopeKey === targetScopeKey
      ? pendingFileSelectionRef.current
      : null
    const staleContinuation = pendingContinuationSelectionRef.current?.scopeKey === targetScopeKey
      ? pendingContinuationSelectionRef.current
      : null
    const staleAutoDefaultPath = staleSelected?.defaultPath ?? staleContinuation?.defaultPath ?? null
    setDraftForScope(targetScopeKey, targetProjectCode, (prev) => {
      const clearAutoPath = staleAutoDefaultPath !== null
        && prev.uploadPath === staleAutoDefaultPath
        && prev.uploadContent.length === 0
      if (prev.handoffApprovalId.length === 0 && !clearAutoPath) return prev
      return {
        ...prev,
        ...(prev.handoffApprovalId.length > 0 ? { handoffApprovalId: '' } : {}),
        ...(clearAutoPath ? { uploadPath: '' } : {}),
      }
    })
    if (!mountedRef.current) return
    setOverviewState(prev => (prev?.scopeKey === targetScopeKey ? null : prev))
    setKbResultState(prev => (prev?.scopeKey === targetScopeKey ? null : prev))
    setKbReadViewState(prev => (prev?.scopeKey === targetScopeKey ? null : prev))
    setHandoffPreviewState(prev => (prev?.scopeKey === targetScopeKey ? null : prev))
    setVerifiedHandoffReadState(prev => (prev?.scopeKey === targetScopeKey ? null : prev))
    setDownloadedContinuationsState(prev => (prev?.scopeKey === targetScopeKey ? null : prev))
    setSourceApprovalsState(prev => (prev?.scopeKey === targetScopeKey ? null : prev))
    setPendingFileSelection(prev => (prev?.scopeKey === targetScopeKey ? null : prev))
    setPendingContinuationSelection(prev => (prev?.scopeKey === targetScopeKey ? null : prev))
    setReadingFileVisit(prev => (prev?.scopeKey === targetScopeKey ? null : prev))
    setTextDisclosureState(prev => (prev?.scopeKey === targetScopeKey ? null : prev))
    setDeliverablesState(prev => (
      prev.scopeKey === targetScopeKey
        ? { scopeKey: targetScopeKey, visitSeq: visitSeqRef.current, data: [] }
        : prev
    ))
    setCitationsState(prev => (
      prev.scopeKey === targetScopeKey
        ? { scopeKey: targetScopeKey, visitSeq: visitSeqRef.current, data: [] }
        : prev
    ))
    setBoundLocalOverviewState(prev => (prev?.scopeKey === targetScopeKey ? null : prev))
    setNoticeState(prev => (prev?.scopeKey === targetScopeKey ? null : prev))
  }, [setDraftForScope])

  const handleScopedError = useCallback((
    originScopeKey: string,
    originProjectCode: string,
    originVisit: number,
    error: unknown,
    isQueryError: boolean,
  ): void => {
    const message = error instanceof Error ? error.message : String(error)
    if (isCloudAuthOrDisconnectError(error)) {
      clearVisitServerState(originScopeKey, originProjectCode)
      if (mountedRef.current && activeScopeKeyRef.current === originScopeKey) {
        setErrorState({
          scopeKey: originScopeKey,
          message: tRef.current('error.generic', { message }),
          isQueryError: true,
        })
      }
      onAuthOrTenantDrift?.(originProjectCode, message)
      return
    }
    if (
      mountedRef.current
      && activeScopeKeyRef.current === originScopeKey
      && (isQueryError || visitSeqRef.current === originVisit)
    ) {
      setErrorState({
        scopeKey: originScopeKey,
        message: tRef.current('error.generic', { message }),
        isQueryError,
      })
    }
  }, [clearVisitServerState, onAuthOrTenantDrift])

  const loadOverview = useCallback((
    code: string,
    originScopeKey: string,
    originTenantId: string,
    controller?: AbortController,
    options?: { readonly quiet?: boolean },
  ): Promise<void> => {
    const quiet = options?.quiet === true
    const ownedController = controller ?? new AbortController()
    if (controller === undefined) {
      activeLoadControllerRef.current?.abort()
      activeLoadControllerRef.current = ownedController
    }
    const { signal } = ownedController
    const seq = ++loadSeqRef.current
    const originVisit = visitSeqRef.current
    const startedAt = Date.now()
    if (mountedRef.current && activeScopeKeyRef.current === originScopeKey && !quiet) {
      setLoadingScopeKey(originScopeKey)
      setErrorState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    }
    const runPromise: Promise<void> = (async () => {
      let ok = false
      let aborted = false
      try {
        const next = await cloudOps.getOverview(code, signal)
        if (!mountedRef.current || signal.aborted || loadSeqRef.current !== seq || activeScopeKeyRef.current !== originScopeKey) {
          aborted = true
          return
        }
        if (next.summary.projectCode !== code) {
          clearVisitServerState(originScopeKey, code)
          setSettledScopeKey(originScopeKey)
          setErrorState({
            scopeKey: originScopeKey,
            message: tRef.current('cloud.projectMismatch'),
            isQueryError: true,
          })
          return
        }
        if (originTenantId.length > 0 && next.summary.tenantId !== originTenantId) {
          clearVisitServerState(originScopeKey, code)
          setSettledScopeKey(originScopeKey)
          setErrorState({
            scopeKey: originScopeKey,
            message: tRef.current('cloud.projectMismatch'),
            isQueryError: true,
          })
          if (onAuthOrTenantDrift !== undefined && tenantDriftRequestedForRef.current !== originScopeKey) {
            tenantDriftRequestedForRef.current = originScopeKey
            onAuthOrTenantDrift(code, tRef.current('cloud.projectMismatch'))
          }
          return
        }
        ok = true
        setOverviewState({ scopeKey: originScopeKey, data: next })
        setLastSyncedAtState({ scopeKey: originScopeKey, data: Date.now() })
        setSettledScopeKey(originScopeKey)
        if (quiet) {
          setErrorState(prev => (prev?.scopeKey === originScopeKey && prev.isQueryError ? null : prev))
        }
        // Reconcile any uncertain or retry-cached assignment submissions that Linux already admitted.
        const assignmentsById = new Map(next.assignments.map(item => [item.assignmentId, item]))
        const slots = retrySlotsRef.current
        for (const [slotKey, entry] of Object.entries(slots)) {
          if (entry.scopeKey !== originScopeKey) continue
          if (!slotKey.startsWith('assign-composer:') && !slotKey.startsWith('assign-card:')) continue
          if (assignmentsById.has(entry.id)) {
            Reflect.deleteProperty(slots, slotKey)
          }
        }
        const recoveredItems: Array<{
          readonly item: UncertainAssignmentSubmission
          readonly matched: CloudProjectAssignmentView
        }> = []
        for (const item of uncertainAssignmentsRef.current) {
          if (item.scopeKey !== originScopeKey) continue
          const matched = assignmentsById.get(item.assignmentId)
          if (matched !== undefined) {
            recoveredItems.push({ item, matched })
          }
        }
        if (recoveredItems.length > 0) {
          const recoveredIds = new Set(recoveredItems.map(r => r.item.assignmentId))
          setUncertainAssignments(prev => prev.filter(
            u => !(u.scopeKey === originScopeKey && recoveredIds.has(u.assignmentId)),
          ))
          for (const { item, matched } of recoveredItems) {
            setDraftForScope(originScopeKey, code, draftPrev => ({
              ...draftPrev,
              ...(draftPrev.composerDraft.trim() === item.promptText ? { composerDraft: '' } : {}),
              ...(item.linkedPlanItemId !== null && draftPrev.selectedPlanItemId === item.linkedPlanItemId
                ? { selectedPlanItemId: '' }
                : {}),
            }))
            showToastNotice(originScopeKey, tRef.current('cloud.assignmentRecoveredNotice', { taskId: matched.taskId }))
          }
        }
        const activeAssetPaths = new Set(
          next.assets.filter(a => a.status === 'active').map(a => a.relativePath),
        )
        const removedAssetDigests = new Set(
          next.assets.filter(a => a.status === 'removed').map(a => a.currentDigest),
        )
        setDeliverablesState((prev) => {
          if (prev.scopeKey !== originScopeKey) return prev
          const filtered = prev.data.filter(path => activeAssetPaths.has(path))
          if (filtered.length !== prev.data.length) {
            handoffPreviewSeqRef.current += 1
            setHandoffPreviewState(p => (p?.scopeKey === originScopeKey ? null : p))
          }
          return filtered.length === prev.data.length ? prev : { ...prev, data: filtered }
        })
        setCitationsState((prev) => {
          if (prev.scopeKey !== originScopeKey) return prev
          const filtered = prev.data.filter(c => !removedAssetDigests.has(c.sourceDigest))
          if (filtered.length !== prev.data.length) {
            handoffPreviewSeqRef.current += 1
            setHandoffPreviewState(p => (p?.scopeKey === originScopeKey ? null : p))
          }
          return filtered.length === prev.data.length ? prev : { ...prev, data: filtered }
        })
        setVerifiedHandoffReadState((prev) => {
          if (prev === null || prev.scopeKey !== originScopeKey) return prev
          const stillReadable = next.handoffs.some(h => (
            h.handoffId === prev.data.handoffId
            && (h.status === 'delivered' || h.status === 'approved')
          ))
          return stillReadable ? prev : null
        })
      } catch (error: unknown) {
        if (!mountedRef.current || signal.aborted || loadSeqRef.current !== seq || activeScopeKeyRef.current !== originScopeKey) {
          aborted = true
          return
        }
        setSettledScopeKey(originScopeKey)
        handleScopedError(originScopeKey, code, originVisit, error, true)
      } finally {
        const durationMs = Math.max(0, Date.now() - startedAt)
        lastSyncOutcomeRef.current = { ok, aborted, durationMs }
        if (ok) {
          lastSyncDurationMsRef.current = durationMs
        }
        if (activeLoadControllerRef.current === ownedController) {
          activeLoadControllerRef.current = null
        }
        if (overviewInFlightRef.current?.seq === seq) {
          overviewInFlightRef.current = null
        }
        if (mountedRef.current && !signal.aborted && loadSeqRef.current === seq && !quiet) {
          setLoadingScopeKey(prev => (prev === originScopeKey ? null : prev))
        }
        if (!aborted && mountedRef.current && queuedSyncNowRef.current !== null) {
          const queued = queuedSyncNowRef.current
          queuedSyncNowRef.current = null
          if (activeScopeKeyRef.current === queued.originScopeKey) {
            void loadOverview(queued.code, queued.originScopeKey, queued.originTenantId, undefined, { quiet: true })
          }
        }
      }
    })()
    overviewInFlightRef.current = { seq, promise: runPromise }
    return runPromise
  }, [clearVisitServerState, cloudOps, handleScopedError, onAuthOrTenantDrift, retrySlotsRef, setDraftForScope, showToastNotice])

  const requestSingleFlightQuietRefresh = useCallback((
    code: string,
    originScopeKey: string,
    originTenantId: string,
  ): Promise<void> => {
    const inFlight = overviewInFlightRef.current
    if (inFlight !== null) {
      queuedSyncNowRef.current = { code, originScopeKey, originTenantId }
      return inFlight.promise
    }
    return loadOverview(code, originScopeKey, originTenantId, undefined, { quiet: true })
  }, [loadOverview])

  useEffect(() => {
    const scopeChanged = prevScopeKeyRef.current !== activeScopeKey
    const identityChanged = prevIdentityKeyRef.current !== activeIdentityKey
    if (scopeChanged) {
      const previousScopeKey = prevScopeKeyRef.current
      const previousProjectCode = prevProjectCodeRef.current
      prevScopeKeyRef.current = activeScopeKey
      prevProjectCodeRef.current = projectCode
      prevIdentityKeyRef.current = activeIdentityKey
      visitSeqRef.current += 1
      setActiveVisitSeq(visitSeqRef.current)
      kbSearchSeqRef.current += 1
      kbReadSeqRef.current += 1
      handoffPreviewSeqRef.current += 1
      handoffReadSeqRef.current += 1
      fileSelectSeqRef.current += 1
      uploadSeqRef.current += 1
      continuationsSeqRef.current += 1
      sourceApprovalsSeqRef.current += 1
      if (fileInputRef.current !== null) fileInputRef.current.value = ''
      if (identityChanged && !hasExternalSessionStore) {
        setLocalDraftsByScope({})
        localRetrySlotsRef.current = {}
      } else {
        const staleSelected = pendingFileSelectionRef.current?.scopeKey === previousScopeKey
          ? pendingFileSelectionRef.current
          : null
        const staleContinuation = pendingContinuationSelectionRef.current?.scopeKey === previousScopeKey
          ? pendingContinuationSelectionRef.current
          : null
        const staleAutoDefaultPath = staleSelected?.defaultPath ?? staleContinuation?.defaultPath ?? null
        if (staleAutoDefaultPath !== null) {
          setDraftForScope(previousScopeKey, previousProjectCode, prev => (
            prev.uploadPath === staleAutoDefaultPath && prev.uploadContent.length === 0
              ? { ...prev, uploadPath: '' }
              : prev
          ))
        }
      }
      tenantDriftRequestedForRef.current = null
      setOverviewState(null)
      setKbResultState(null)
      setKbReadViewState(null)
      setHandoffPreviewState(null)
      setVerifiedHandoffReadState(null)
      setDownloadedContinuationsState(null)
      setPendingFileSelection(null)
      setPendingContinuationSelection(null)
      setReadingFileVisit(null)
      setTextDisclosureState(null)
      setDeliverablesState({ scopeKey: activeScopeKey, visitSeq: visitSeqRef.current, data: [] })
      setCitationsState({ scopeKey: activeScopeKey, visitSeq: visitSeqRef.current, data: [] })
      setBoundLocalOverviewState(null)
      setErrorState(null)
      setNoticeState(null)
      queuedSyncNowRef.current = null
      lastSyncDurationMsRef.current = 0
    }
    const controller = new AbortController()
    activeLoadControllerRef.current?.abort()
    activeLoadControllerRef.current = controller
    void loadOverview(projectCode, activeScopeKey, activeTenantId, controller)
    return () => {
      controller.abort()
      if (activeLoadControllerRef.current === controller) {
        activeLoadControllerRef.current = null
      }
    }
  }, [activeScopeKey, activeIdentityKey, hasExternalSessionStore, projectCode, activeTenantId, reloadNonce, loadOverview, setDraftForScope])

  // Strict synchronous ownership projection: previous project data can never render even for one frame.
  const overview = overviewState !== null
    && overviewState.scopeKey === activeScopeKey
    && overviewState.data.summary.projectCode === projectCode
    && (activeTenantId.length === 0 || overviewState.data.summary.tenantId === activeTenantId)
    ? overviewState.data
    : null

  const loading = loadingScopeKey === activeScopeKey
  const activeError = errorState !== null && errorState.scopeKey === activeScopeKey ? errorState : null
  const activeNotice = noticeState !== null && noticeState.scopeKey === activeScopeKey ? noticeState : null
  const showLoadingSpinner = overview === null && activeError === null && (loading || settledScopeKey !== activeScopeKey)

  const activeVisitKey = `${activeScopeKey}\u0001${activeVisitSeq}`
  const busy = (busyCountByScope[activeScopeKey] ?? 0) > 0 || (readBusyCountByVisit[activeVisitKey] ?? 0) > 0
  const sending = (sendingCountByScope[activeScopeKey] ?? 0) > 0
  const locked = busy || sending

  const kbResult = kbResultState !== null && kbResultState.scopeKey === activeScopeKey ? kbResultState.data : null
  const kbReadView = kbReadViewState !== null && kbReadViewState.scopeKey === activeScopeKey ? kbReadViewState.data : null
  const handoffPreview = handoffPreviewState !== null
    && handoffPreviewState.scopeKey === activeScopeKey
    && joinedProjects.some(p => p.projectCode === handoffPreviewState.destinationProjectCode)
    ? handoffPreviewState.data
    : null
  const verifiedHandoffRead = verifiedHandoffReadState !== null && verifiedHandoffReadState.scopeKey === activeScopeKey
    ? verifiedHandoffReadState.data
    : null
  const activeDownloadedContinuations = downloadedContinuationsState !== null
    && downloadedContinuationsState.scopeKey === activeScopeKey
    && downloadedContinuationsState.visitSeq === activeVisitSeq
    ? downloadedContinuationsState.data
    : []
  const activeSelectedFile = pendingFileSelection !== null
    && pendingFileSelection.scopeKey === activeScopeKey
    && pendingFileSelection.visitSeq === activeVisitSeq
    ? pendingFileSelection
    : null
  const activeSelectedContinuation = pendingContinuationSelection !== null
    && pendingContinuationSelection.scopeKey === activeScopeKey
    && pendingContinuationSelection.visitSeq === activeVisitSeq
    ? pendingContinuationSelection
    : null
  const readingLocalFile = readingFileVisit !== null
    && readingFileVisit.scopeKey === activeScopeKey
    && readingFileVisit.visitSeq === activeVisitSeq
    ? readingFileVisit
    : null
  const activeTextDisclosure = textDisclosureState !== null
    && textDisclosureState.scopeKey === activeScopeKey
    && textDisclosureState.visitSeq === activeVisitSeq
    ? textDisclosureState
    : null

  const loadDownloadedContinuations = useCallback(async (
    originScopeKey: string,
    originVisit: number,
  ): Promise<void> => {
    const seq = ++continuationsSeqRef.current
    try {
      const items = await cloudOps.listDownloadedCloudContinuations?.()
      if (items === undefined || !isVisitCurrent(originScopeKey, originVisit) || continuationsSeqRef.current !== seq) {
        return
      }
      setDownloadedContinuationsState({ scopeKey: originScopeKey, visitSeq: originVisit, data: items })
      setPendingContinuationSelection((prev) => {
        if (prev === null || prev.scopeKey !== originScopeKey || prev.visitSeq !== originVisit) return prev
        const refreshed = items.find(item => item.localPath === prev.continuation.localPath)
        if (refreshed === undefined) return null
        if (refreshed.currentDigest === prev.continuation.currentDigest && refreshed.liveState === prev.continuation.liveState) {
          return { ...prev, continuation: refreshed }
        }
        return {
          ...prev,
          continuation: refreshed,
          consentConfirmed: false,
        }
      })
    } catch (_listError) {
      // Non-fatal UI hint refresh; Host uploadCloudAsset still enforces disclosure fail-closed.
    }
  }, [cloudOps, isVisitCurrent])

  useEffect(() => {
    if (overview === null || activeView !== 'assets') {
      return
    }
    void loadDownloadedContinuations(activeScopeKey, activeVisitSeq)
  }, [overview, activeView, activeScopeKey, activeVisitSeq, loadDownloadedContinuations])

  const boundLocalWorkspace = useMemo(
    () => localWorkspaces.find(w => w.workspaceId === currentDraft.boundLocalWorkspaceId) ?? null,
    [localWorkspaces, currentDraft.boundLocalWorkspaceId],
  )
  const boundLocalWsId = boundLocalWorkspace?.workspaceId ?? ''
  const boundLocalOverview = boundLocalOverviewState !== null
    && boundLocalOverviewState.scopeKey === activeScopeKey
    && boundLocalOverviewState.workspaceId === boundLocalWsId
    ? boundLocalOverviewState.data
    : null
  const boundLocalPrivateSessions = useMemo(
    () => (boundLocalOverview?.sessions ?? []).filter(session => session.isPrivate),
    [boundLocalOverview],
  )

  const loadBoundLocalOverview = useCallback(async (
    originScopeKey: string,
    workspaceId: string,
    controller?: AbortController,
  ) => {
    const ownedController = controller ?? new AbortController()
    if (controller === undefined) {
      localOverviewControllerRef.current?.abort()
      localOverviewControllerRef.current = ownedController
    }
    const seq = ++localOverviewSeqRef.current
    try {
      const localData = await ops.getOverview(workspaceId, ownedController.signal)
      if (
        !mountedRef.current
        || ownedController.signal.aborted
        || localOverviewSeqRef.current !== seq
        || activeScopeKeyRef.current !== originScopeKey
      ) {
        return
      }
      setBoundLocalOverviewState({ scopeKey: originScopeKey, workspaceId, data: localData })
    } catch (error: unknown) {
      // Missing or transient local folder overview leaves bound companion sessions empty quietly.
      void error
    } finally {
      if (localOverviewControllerRef.current === ownedController) {
        localOverviewControllerRef.current = null
      }
    }
  }, [ops])

  useEffect(() => {
    if (overview === null || activeView !== 'tasks' || boundLocalWsId.length === 0 || ops.transitionSessionToCollaboration === undefined) {
      return
    }
    const controller = new AbortController()
    localOverviewControllerRef.current?.abort()
    localOverviewControllerRef.current = controller
    void loadBoundLocalOverview(activeScopeKey, boundLocalWsId, controller)
    return () => {
      controller.abort()
      if (localOverviewControllerRef.current === controller) {
        localOverviewControllerRef.current = null
      }
    }
  }, [overview, activeView, boundLocalWsId, activeScopeKey, reloadNonce, ops.transitionSessionToCollaboration, loadBoundLocalOverview])

  const authorizedMembers = useMemo<readonly CloudProjectAuthorizedMember[]>(
    () => overview?.summary.authorizedMembers ?? [],
    [overview],
  )

  const activeTargets = useMemo<readonly CloudProjectPublishedTarget[]>(() => {
    if (!overview) return []
    return overview.summary.targets.filter(target => (
      target.status === 'active'
      && (target.sourceKind === 'employee' || target.sourceKind === 'standing_team')
    ))
  }, [overview])

  const selectableTargets = useMemo(() => {
    if (!overview) return []
    return activeTargets.filter((target) => {
      if (target.sourceKind !== 'standing_team') return true
      return overview.summary.standingTeamsQualified
        && target.standingTeamTemplate !== null
        && overview.summary.supportedStandingTeams.includes(target.standingTeamTemplate)
    })
  }, [activeTargets, overview])

  const activeVaultAssets = useMemo(
    () => (overview?.assets ?? []).filter(asset => asset.status === 'active'),
    [overview],
  )

  const safeUploadPath = currentDraft.uploadPath.trim()
  const matchingExistingVaultAsset = useMemo(
    () => (safeUploadPath.length > 0 ? activeVaultAssets.find(asset => asset.relativePath === safeUploadPath) : undefined),
    [activeVaultAssets, safeUploadPath],
  )
  const ambiguousSelectedFileMatches = useMemo(() => {
    if (activeSelectedFile === null) return []
    return activeDownloadedContinuations.filter((item) => {
      const sameName = item.fileName === activeSelectedFile.fileName
        || item.originRelativePath === activeSelectedFile.fileName
        || item.originRelativePath.endsWith(`/${activeSelectedFile.fileName}`)
      return sameName && item.downloadedDigest.toLowerCase() !== activeSelectedFile.sha256
    })
  }, [activeDownloadedContinuations, activeSelectedFile])
  const restrictedDigestSelectedFileMatches = useMemo(() => {
    if (activeSelectedFile === null) return []
    return activeDownloadedContinuations.filter(
      item => item.downloadedDigest.toLowerCase() === activeSelectedFile.sha256
        && (
          item.sourceAudienceScope === 'narrow'
          || (item.originProjectCode !== projectCode && item.sourceAudienceScope !== 'organization_wide')
        ),
    )
  }, [activeDownloadedContinuations, activeSelectedFile, projectCode])
  const crossProjectDigestSelectedFileMatch = useMemo(
    () => restrictedDigestSelectedFileMatches.find(
      item => item.originProjectCode !== projectCode && item.sourceAudienceScope !== 'organization_wide',
    ),
    [projectCode, restrictedDigestSelectedFileMatches],
  )
  const activeSourceApprovalsByProject = sourceApprovalsState !== null
    && sourceApprovalsState.scopeKey === activeScopeKey
    && sourceApprovalsState.visitSeq === activeVisitSeq
    ? sourceApprovalsState.data
    : undefined
  const continuationIsUploadable = activeSelectedContinuation !== null
    && (activeSelectedContinuation.continuation.liveState === 'unchanged'
      || activeSelectedContinuation.continuation.liveState === 'modified')
    && activeSelectedContinuation.continuation.currentDigest !== null
    && activeSelectedContinuation.continuation.currentByteLength !== null
  const continuationCrossesProject = activeSelectedContinuation !== null
    && activeSelectedContinuation.continuation.originProjectCode !== projectCode
    && activeSelectedContinuation.continuation.sourceAudienceScope !== 'organization_wide'
  const continuationWidensAudience = activeSelectedContinuation !== null
    && AUDIENCE_SCOPE_RANK[activeSelectedContinuation.destinationAudienceScope]
      > AUDIENCE_SCOPE_RANK[activeSelectedContinuation.continuation.sourceAudienceScope]
  const continuationRequiresExplicitRelease = continuationWidensAudience || continuationCrossesProject
  const continuationConsentIsCurrent = activeSelectedContinuation !== null
    && activeSelectedContinuation.consentConfirmed
    && activeSelectedContinuation.consentedAudienceScope === activeSelectedContinuation.destinationAudienceScope
  const continuationNeedsRenewedApproval = activeSelectedContinuation !== null
    && activeSelectedContinuation.continuation.liveState === 'modified'
    && activeSelectedContinuation.renewedApprovalId.trim().length === 0
  const continuationNeedsExplicitRelease = continuationRequiresExplicitRelease
    && activeSelectedContinuation.explicitReleaseApprovalId.trim().length === 0
  const uploadNeedsRenewedApproval = activeSelectedContinuation !== null
    ? continuationNeedsRenewedApproval
    : activeSelectedFile !== null
      ? (activeSelectedFile.isLocallyEdited && activeSelectedFile.renewedApprovalId.trim().length === 0)
      : (activeTextDisclosure?.isLocallyEdited === true && activeTextDisclosure.renewedApprovalId.trim().length === 0)
  const uploadAssetDisabled = locked
    || readingLocalFile !== null
    || safeUploadPath.length === 0
    || uploadNeedsRenewedApproval
    || continuationNeedsExplicitRelease
    || (activeSelectedContinuation !== null
      ? (!continuationIsUploadable || !continuationConsentIsCurrent)
      : activeSelectedFile !== null
        ? (!activeSelectedFile.consentConfirmed
          || ambiguousSelectedFileMatches.length > 0
          || restrictedDigestSelectedFileMatches.length > 0)
        : currentDraft.uploadContent.length === 0)

  const visibleAssignments = useMemo(() => {
    const all = overview?.assignments ?? []
    if (activeMemberId.length === 0) return all
    return all.filter(item => item.ownerMemberId === activeMemberId)
  }, [activeMemberId, overview])

  const activeUncertainAssignments = useMemo(
    () => uncertainAssignments.filter(item => item.scopeKey === activeScopeKey),
    [activeScopeKey, uncertainAssignments],
  )

  const hasActiveCloudAssignments = useMemo(
    () => visibleAssignments.some(item => isActiveCloudAssignmentStatus(item.status)),
    [visibleAssignments],
  )

  useEffect(() => {
    if (
      overview === null
      || activeView !== 'tasks'
      || !hasActiveCloudAssignments
      || activeAssignmentPollMs <= 0
      || locked
    ) {
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      if (cancelled || !mountedRef.current || activeScopeKeyRef.current !== activeScopeKey) return
      void loadOverview(projectCode, activeScopeKey, activeTenantId, undefined, { quiet: true })
    }, activeAssignmentPollMs)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [
    overview,
    activeView,
    hasActiveCloudAssignments,
    activeAssignmentPollMs,
    locked,
    projectCode,
    activeScopeKey,
    activeTenantId,
    loadOverview,
  ])

  useEffect(() => {
    if (typeof document === 'undefined') return
    const handleVisibility = (): void => {
      const visible = document.visibilityState !== 'hidden'
      setPageVisible(visible)
      if (visible && mountedRef.current && activeScopeKeyRef.current === activeScopeKey && !locked) {
        void requestSingleFlightQuietRefresh(projectCode, activeScopeKey, activeTenantId)
      }
    }
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [activeScopeKey, activeTenantId, locked, projectCode, requestSingleFlightQuietRefresh])

  const lastSyncedAt = lastSyncedAtState?.scopeKey === activeScopeKey ? lastSyncedAtState.data : null
  const hasOverview = overview !== null

  // Bounded open-only single-flight freshness reconciliation with request+paint headroom so
  // server-side writes landing right after a refresh settles still become visible within
  // `projectSyncFreshnessMs`, recovering promptly after transient fetch failures without overlap.
  useEffect(() => {
    const taskPollerCovers = activeView === 'tasks'
      && hasActiveCloudAssignments
      && activeAssignmentPollMs > 0
      && activeAssignmentPollMs <= projectSyncFreshnessMs
    if (
      !hasOverview
      || !pageVisible
      || locked
      || projectSyncFreshnessMs <= 0
      || taskPollerCovers
    ) {
      return
    }
    const loopController = new AbortController()
    const isCancelled = (): boolean => loopController.signal.aborted
    let timer: ReturnType<typeof setTimeout> | null = null
    let consecutiveFailures = 0

    const scheduleNext = (delayMs: number): void => {
      if (isCancelled()) return
      timer = setTimeout(() => {
        timer = null
        void tick()
      }, delayMs)
    }

    const tick = async (): Promise<void> => {
      if (
        isCancelled()
        || !mountedRef.current
        || activeScopeKeyRef.current !== activeScopeKey
        || (typeof document !== 'undefined' && document.visibilityState === 'hidden')
      ) {
        return
      }
      if (overviewInFlightRef.current !== null) {
        await overviewInFlightRef.current.promise.catch(() => undefined)
        if (isCancelled()) return
        scheduleNext(computeFreshnessSyncDelayMs(projectSyncFreshnessMs, lastSyncDurationMsRef.current))
        return
      }
      await loadOverview(projectCode, activeScopeKey, activeTenantId, undefined, { quiet: true })
      if (isCancelled()) return
      const outcome = lastSyncOutcomeRef.current
      if (outcome.aborted) {
        scheduleNext(computeFreshnessSyncDelayMs(projectSyncFreshnessMs, lastSyncDurationMsRef.current))
        return
      }
      if (outcome.ok) {
        consecutiveFailures = 0
        scheduleNext(computeFreshnessSyncDelayMs(projectSyncFreshnessMs, outcome.durationMs))
      } else {
        consecutiveFailures += 1
        const baseDelay = computeFreshnessSyncDelayMs(projectSyncFreshnessMs, lastSyncDurationMsRef.current)
        const retryDelay = Math.min(
          baseDelay,
          Math.max(250, Math.round(projectSyncFreshnessMs * 0.25) * Math.min(4, consecutiveFailures)),
        )
        scheduleNext(retryDelay)
      }
    }

    scheduleNext(computeFreshnessSyncDelayMs(projectSyncFreshnessMs, lastSyncDurationMsRef.current))
    return () => {
      loopController.abort()
      if (timer !== null) clearTimeout(timer)
    }
  }, [
    hasOverview,
    pageVisible,
    locked,
    projectSyncFreshnessMs,
    activeView,
    hasActiveCloudAssignments,
    activeAssignmentPollMs,
    projectCode,
    activeScopeKey,
    activeTenantId,
    loadOverview,
  ])

  const visibleActivity = useMemo(() => {
    const all = overview?.activity ?? []
    if (activeMemberId.length === 0) return all
    return all.filter(item => (
      item.visibility !== 'private'
      || item.ownerMemberId === null
      || item.ownerMemberId === activeMemberId
    ))
  }, [activeMemberId, overview])

  const visibleHandoffs = useMemo(() => {
    if (overview === null) return []
    return overview.handoffs.filter((h) => {
      if (h.sourceProjectCode === projectCode) {
        return activeMemberId.length === 0
          || h.submittedByMemberId === activeMemberId
          || overview.summary.isDesignatedManager
      }
      if (h.destinationProjectCode === projectCode) {
        return h.status === 'delivered' || h.status === 'approved'
      }
      return false
    })
  }, [activeMemberId, overview, projectCode])

  const selectedDeliverablePaths = useMemo(() => {
    if (deliverablesState.scopeKey !== activeScopeKey) return []
    const activePaths = new Set(activeVaultAssets.map(a => a.relativePath))
    return deliverablesState.data.filter(path => activePaths.has(path))
  }, [activeScopeKey, activeVaultAssets, deliverablesState])

  const selectedCitations = useMemo(() => (
    citationsState.scopeKey === activeScopeKey ? citationsState.data : []
  ), [activeScopeKey, citationsState])

  const effectiveSelectedTargetKey = useMemo(() => {
    if (selectableTargets.length === 0) return ''
    if (selectableTargets.some(target => `${target.sourceKind}:${target.publishedTargetId}` === currentDraft.selectedTargetKey)) {
      return currentDraft.selectedTargetKey
    }
    const first = selectableTargets[0]
    return first !== undefined ? `${first.sourceKind}:${first.publishedTargetId}` : ''
  }, [currentDraft.selectedTargetKey, selectableTargets])

  const effectiveSelectedPlanItemId = useMemo(() => {
    if (currentDraft.selectedPlanItemId.length === 0 || overview === null) return ''
    return overview.plan.items.some(item => item.itemId === currentDraft.selectedPlanItemId)
      ? currentDraft.selectedPlanItemId
      : ''
  }, [currentDraft.selectedPlanItemId, overview])

  const effectiveNewCardAssignee = useMemo(() => {
    const raw = currentDraft.newCardAssignee
    if (raw === 'unassigned') return 'unassigned'
    if (raw === 'human') return authorizedMembers.length === 0 ? 'human' : 'unassigned'
    if (raw.startsWith('member:')) {
      const id = raw.slice('member:'.length)
      return authorizedMembers.some(m => m.memberId === id) ? raw : 'unassigned'
    }
    if (raw.startsWith('employee:') || raw.startsWith('standing_team:')) {
      return selectableTargets.some(item => `${item.sourceKind}:${item.publishedTargetId}` === raw)
        ? raw
        : 'unassigned'
    }
    return 'unassigned'
  }, [authorizedMembers, currentDraft.newCardAssignee, selectableTargets])

  const effectiveHandoffDestProject = useMemo(() => {
    if (joinedProjects.some(p => p.projectCode === currentDraft.handoffDestProject)) {
      return currentDraft.handoffDestProject
    }
    if (joinedProjects.some(p => p.projectCode === projectCode)) {
      return projectCode
    }
    return joinedProjects[0]?.projectCode ?? projectCode
  }, [currentDraft.handoffDestProject, joinedProjects, projectCode])

  const hasUnqualifiedStandingTeam = useMemo(() => (
    overview !== null
    && activeTargets.some(target => target.sourceKind === 'standing_team')
    && !overview.summary.standingTeamsQualified
  ), [activeTargets, overview])

  const planItemsById = useMemo(() => {
    const map = new Map<string, CloudProjectPlanItemView>()
    for (const item of overview?.plan.items ?? []) {
      map.set(item.itemId, item)
    }
    return map
  }, [overview])

  const canCancelHandoff = useCallback((h: CloudProjectHandoffPackageView): boolean => (
    overview !== null
    && (h.status === 'pending_review' || h.status === 'preview')
    && h.sourceProjectCode === projectCode
    && (activeMemberId.length === 0 || h.submittedByMemberId === activeMemberId || overview.summary.isDesignatedManager)
  ), [activeMemberId, overview, projectCode])

  const invalidateHandoffPreview = useCallback(() => {
    handoffPreviewSeqRef.current += 1
    setHandoffPreviewState(prev => (prev?.scopeKey === activeScopeKey ? null : prev))
  }, [activeScopeKey])

  const renderAssigneeOptions = (currentValue?: string, currentLabel?: string | null) => {
    const hasCurrentInSelectable = currentValue === undefined
      || currentValue === 'unassigned'
      || (currentValue === 'human' && authorizedMembers.length === 0)
      || (currentValue.startsWith('member:') && authorizedMembers.some(m => `member:${m.memberId}` === currentValue))
      || selectableTargets.some(target => `${target.sourceKind}:${target.publishedTargetId}` === currentValue)
    return (
      <>
        <option value="unassigned">{t('cloud.planAssigneeUnassigned')}</option>
        {!hasCurrentInSelectable && (
          <option value={currentValue} disabled>{currentLabel ?? currentValue}</option>
        )}
        {authorizedMembers.length > 0 ? (
          authorizedMembers.map(member => (
            <option key={`member:${member.memberId}`} value={`member:${member.memberId}`}>
              {t('cloud.targetMember', { name: member.displayName })}
            </option>
          ))
        ) : (
          <option value="human">{t('cloud.planAssigneeHuman')}</option>
        )}
        {selectableTargets.map(target => (
          <option
            key={`${target.sourceKind}:${target.publishedTargetId}`}
            value={`${target.sourceKind}:${target.publishedTargetId}`}
          >
            {target.sourceKind === 'standing_team'
              ? t('cloud.targetStandingTeam', { name: target.name, rev: target.activeRevisionId })
              : t('cloud.targetEmployee', { name: target.name, rev: target.activeRevisionId })}
          </option>
        ))}
      </>
    )
  }

  const handlePlanAdd = async () => {
    const trimmedTitle = currentDraft.newCardTitle.trim()
    if (!overview || !trimmedTitle) return
    const originScopeKey = activeScopeKey
    const originProjectCode = projectCode
    const originTenantId = activeTenantId
    const originVisit = visitSeqRef.current
    const finish = beginScopeWork(originScopeKey, 'busy')
    if (finish === null) return

    const trimmedDesc = currentDraft.newCardDesc.trim()
    const assignee = decodePlanItemAssignee(effectiveNewCardAssignee, authorizedMembers, activeTargets)
    const slot = `plan-add:${originScopeKey}`
    const fingerprint = JSON.stringify([originScopeKey, overview.plan.revision, trimmedTitle, trimmedDesc, assignee])
    const opId = getRetryableId(originScopeKey, slot, 'plan-add', fingerprint)

    setErrorState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    setNoticeState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    try {
      await cloudOps.mutatePlan({
        projectCode: originProjectCode,
        expectedRevision: overview.plan.revision,
        operationId: opId,
        operations: [{
          kind: 'add_item',
          title: trimmedTitle,
          description: trimmedDesc,
          status: 'todo',
          assigneeKind: assignee.assigneeKind,
          assigneeId: assignee.assigneeId,
          assigneeLabel: assignee.assigneeLabel,
        }],
      })
      clearRetryableId(slot, fingerprint)
      setDraftForScope(originScopeKey, originProjectCode, prev => (
        prev.newCardTitle.trim() === trimmedTitle && prev.newCardDesc.trim() === trimmedDesc
          ? { ...prev, newCardTitle: '', newCardDesc: '' }
          : prev
      ))
      if (mountedRef.current && activeScopeKeyRef.current === originScopeKey) {
        await loadOverview(originProjectCode, originScopeKey, originTenantId)
      }
    } catch (error: unknown) {
      handleScopedError(originScopeKey, originProjectCode, originVisit, error, false)
    } finally {
      finish()
    }
  }

  const handlePlanStatusChange = async (item: CloudProjectPlanItemView, nextStatus: CloudProjectPlanItemView['status']) => {
    if (!overview) return
    const originScopeKey = activeScopeKey
    const originProjectCode = projectCode
    const originTenantId = activeTenantId
    const originVisit = visitSeqRef.current
    const finish = beginScopeWork(originScopeKey, 'busy')
    if (finish === null) return

    const slot = `plan-status:${originScopeKey}:${item.itemId}`
    const fingerprint = JSON.stringify([originScopeKey, overview.plan.revision, item.itemId, nextStatus])
    const opId = getRetryableId(originScopeKey, slot, 'plan-status', fingerprint)

    setErrorState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    try {
      await cloudOps.mutatePlan({
        projectCode: originProjectCode,
        expectedRevision: overview.plan.revision,
        operationId: opId,
        operations: [{
          kind: 'update_item',
          itemId: item.itemId,
          status: nextStatus,
        }],
      })
      clearRetryableId(slot, fingerprint)
      if (mountedRef.current && activeScopeKeyRef.current === originScopeKey) {
        await loadOverview(originProjectCode, originScopeKey, originTenantId)
      }
    } catch (error: unknown) {
      handleScopedError(originScopeKey, originProjectCode, originVisit, error, false)
    } finally {
      finish()
    }
  }

  const handlePlanAssigneeChange = async (item: CloudProjectPlanItemView, nextAssigneeValue: string) => {
    if (!overview) return
    const originScopeKey = activeScopeKey
    const originProjectCode = projectCode
    const originTenantId = activeTenantId
    const originVisit = visitSeqRef.current
    const finish = beginScopeWork(originScopeKey, 'busy')
    if (finish === null) return

    const assignee = decodePlanItemAssignee(nextAssigneeValue, authorizedMembers, activeTargets)
    const slot = `plan-assign:${originScopeKey}:${item.itemId}`
    const fingerprint = JSON.stringify([originScopeKey, overview.plan.revision, item.itemId, assignee])
    const opId = getRetryableId(originScopeKey, slot, 'plan-assign', fingerprint)

    setErrorState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    try {
      await cloudOps.mutatePlan({
        projectCode: originProjectCode,
        expectedRevision: overview.plan.revision,
        operationId: opId,
        operations: [{
          kind: 'update_item',
          itemId: item.itemId,
          assigneeKind: assignee.assigneeKind,
          assigneeId: assignee.assigneeId,
          assigneeLabel: assignee.assigneeLabel,
        }],
      })
      clearRetryableId(slot, fingerprint)
      if (mountedRef.current && activeScopeKeyRef.current === originScopeKey) {
        await loadOverview(originProjectCode, originScopeKey, originTenantId)
      }
    } catch (error: unknown) {
      handleScopedError(originScopeKey, originProjectCode, originVisit, error, false)
    } finally {
      finish()
    }
  }

  const handleRunPlanCardOnCloud = async (item: CloudProjectPlanItemView) => {
    if (!overview) return
    const targetKind = item.assigneeKind === 'standing_team'
      ? 'standing_team'
      : item.assigneeKind === 'cloud_employee'
        ? 'employee'
        : null
    if (targetKind === null || item.assigneeId === null) return
    const chosen = selectableTargets.find(
      target => target.sourceKind === targetKind && target.publishedTargetId === item.assigneeId,
    )
    if (!chosen) {
      setErrorState({ scopeKey: activeScopeKey, message: t('cloud.noTargets'), isQueryError: false })
      return
    }
    const originScopeKey = activeScopeKey
    const originProjectCode = projectCode
    const originTenantId = activeTenantId
    const originVisit = visitSeqRef.current
    const finish = beginScopeWork(originScopeKey, 'sending')
    if (finish === null) return

    const cardPrompt = item.description.trim().length > 0
      ? `${item.title}\n\n${item.description.trim()}`
      : item.title
    const slot = `assign-card:${originScopeKey}:${item.itemId}`
    const fingerprint = JSON.stringify([originScopeKey, item.itemId, targetKind, chosen.publishedTargetId, cardPrompt])
    const assignmentId = getRetryableId(originScopeKey, slot, 'assign-card', fingerprint)

    setErrorState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    setNoticeState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    try {
      const res = await cloudOps.submitAssignment({
        projectCode: originProjectCode,
        assignmentId,
        planItemId: item.itemId,
        targetKind,
        targetId: chosen.publishedTargetId,
        standingTeamTemplate: targetKind === 'standing_team' ? chosen.standingTeamTemplate : null,
        prompt: cardPrompt,
      })
      clearRetryableId(slot, fingerprint)
      setUncertainAssignments(prev => prev.filter(u => !(u.scopeKey === originScopeKey && u.slot === slot)))
      setOverviewState((prev) => {
        if (prev === null || prev.scopeKey !== originScopeKey) return prev
        const rest = prev.data.assignments.filter(a => a.assignmentId !== res.assignment.assignmentId)
        return { ...prev, data: { ...prev.data, assignments: [res.assignment, ...rest] } }
      })
      if (mountedRef.current && activeScopeKeyRef.current === originScopeKey) {
        if (visitSeqRef.current === originVisit) {
          const noticeKey = isActiveCloudAssignmentStatus(res.assignment.status)
            ? 'cloud.assignmentRunning'
            : 'cloud.assignmentSubmitted'
          showToastNotice(originScopeKey, t(noticeKey, { taskId: res.assignment.taskId }))
        }
        await loadOverview(originProjectCode, originScopeKey, originTenantId, undefined, { quiet: true })
      }
    } catch (error: unknown) {
      if (!isCloudAuthOrDisconnectError(error)) {
        setUncertainAssignments(prev => [
          ...prev.filter(u => !(u.scopeKey === originScopeKey && u.slot === slot)),
          { scopeKey: originScopeKey, slot, assignmentId, promptText: cardPrompt, linkedPlanItemId: item.itemId },
        ])
      }
      handleScopedError(originScopeKey, originProjectCode, originVisit, error, false)
    } finally {
      finish()
    }
  }

  const handlePlanRemove = async (itemId: string) => {
    if (!overview) return
    const originScopeKey = activeScopeKey
    const originProjectCode = projectCode
    const originTenantId = activeTenantId
    const originVisit = visitSeqRef.current
    const finish = beginScopeWork(originScopeKey, 'busy')
    if (finish === null) return

    const slot = `plan-del:${originScopeKey}:${itemId}`
    const fingerprint = JSON.stringify([originScopeKey, overview.plan.revision, itemId])
    const opId = getRetryableId(originScopeKey, slot, 'plan-del', fingerprint)

    setErrorState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    try {
      await cloudOps.mutatePlan({
        projectCode: originProjectCode,
        expectedRevision: overview.plan.revision,
        operationId: opId,
        operations: [{ kind: 'remove_item', itemId }],
      })
      clearRetryableId(slot, fingerprint)
      if (mountedRef.current && activeScopeKeyRef.current === originScopeKey) {
        await loadOverview(originProjectCode, originScopeKey, originTenantId)
      }
    } catch (error: unknown) {
      handleScopedError(originScopeKey, originProjectCode, originVisit, error, false)
    } finally {
      finish()
    }
  }

  const handleSelectLocalFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.currentTarget.files?.[0] ?? null
    e.currentTarget.value = ''
    if (file === null) {
      return
    }
    const originScopeKey = activeScopeKey
    const originProjectCode = projectCode
    const originVisit = visitSeqRef.current
    setErrorState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    setNoticeState(prev => (prev?.scopeKey === originScopeKey ? null : prev))

    const pathCheck = validateVaultRelativePath(file.name)
    if (!pathCheck.ok) {
      setErrorState({
        scopeKey: originScopeKey,
        message: pathCheck.reason === 'unsupported_type'
          ? t('cloud.assetErrorUnsupportedType', { ext: pathCheck.extension || '(none)' })
          : t('cloud.assetErrorInvalidPath'),
        isQueryError: false,
      })
      return
    }
    const sizeCheck = validateVaultByteLength(file.size)
    if (!sizeCheck.ok) {
      setErrorState({
        scopeKey: originScopeKey,
        message: sizeCheck.reason === 'empty_file'
          ? t('cloud.assetErrorEmptyFile')
          : t('cloud.assetErrorTooLarge', { size: formatByteSize(file.size) }),
        isQueryError: false,
      })
      return
    }

    const selectSeq = ++fileSelectSeqRef.current
    setReadingFileVisit({ scopeKey: originScopeKey, visitSeq: originVisit, fileName: file.name })
    try {
      const bytes = await readLocalFileBytes(file)
      if (fileSelectSeqRef.current !== selectSeq || !isVisitCurrent(originScopeKey, originVisit)) {
        return
      }
      const actualSizeCheck = validateVaultByteLength(bytes.byteLength)
      if (!actualSizeCheck.ok) {
        setErrorState({
          scopeKey: originScopeKey,
          message: actualSizeCheck.reason === 'empty_file'
            ? t('cloud.assetErrorEmptyFile')
            : t('cloud.assetErrorTooLarge', { size: formatByteSize(bytes.byteLength) }),
          isQueryError: false,
        })
        return
      }
      const sha256 = await computeSha256Hex(bytes)
      if (fileSelectSeqRef.current !== selectSeq || !isVisitCurrent(originScopeKey, originVisit)) {
        return
      }
      const contentBase64 = encodeBytesBase64(bytes)
      const matchingApproval = findMatchingActiveApproval(
        overview?.disclosureApprovals,
        sha256,
        'project_members',
        originProjectCode,
        originProjectCode,
      )
      const previousDefault = pendingFileSelectionRef.current?.scopeKey === originScopeKey
        ? pendingFileSelectionRef.current.defaultPath
        : (pendingContinuationSelectionRef.current?.scopeKey === originScopeKey
          ? pendingContinuationSelectionRef.current.defaultPath
          : null)
      setPendingContinuationSelection(prev => (prev?.scopeKey === originScopeKey ? null : prev))
      setPendingFileSelection({
        scopeKey: originScopeKey,
        visitSeq: originVisit,
        fileName: file.name,
        extension: pathCheck.extension,
        byteLength: bytes.byteLength,
        contentType: pathCheck.contentType,
        contentBase64,
        sha256,
        defaultPath: pathCheck.relativePath,
        consentConfirmed: false,
        isLocallyEdited: false,
        renewedApprovalId: matchingApproval?.approvalId ?? '',
      })
      setDraftForScope(originScopeKey, originProjectCode, (prev) => {
        const trimmedExisting = prev.uploadPath.trim()
        if (trimmedExisting.length === 0 || (previousDefault !== null && prev.uploadPath === previousDefault)) {
          return { ...prev, uploadPath: pathCheck.relativePath }
        }
        const existingCheck = validateVaultRelativePath(trimmedExisting)
        if (!existingCheck.ok || existingCheck.extension !== pathCheck.extension) {
          const slashIndex = trimmedExisting.lastIndexOf('/')
          const nextPath = slashIndex > 0
            ? `${trimmedExisting.slice(0, slashIndex + 1)}${pathCheck.relativePath}`
            : pathCheck.relativePath
          return { ...prev, uploadPath: nextPath }
        }
        return prev
      })
    } catch (error: unknown) {
      if (!mountedRef.current || fileSelectSeqRef.current !== selectSeq || !isVisitCurrent(originScopeKey, originVisit)) {
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      setErrorState({
        scopeKey: originScopeKey,
        message: t('cloud.assetErrorReadFailed', { message }),
        isQueryError: false,
      })
    } finally {
      if (mountedRef.current && fileSelectSeqRef.current === selectSeq) {
        setReadingFileVisit(prev => (prev?.scopeKey === originScopeKey && prev.visitSeq === originVisit ? null : prev))
      }
    }
  }

  const handleSelectRecordedContinuation = (localPath: string) => {
    const originScopeKey = activeScopeKey
    const originProjectCode = projectCode
    const originVisit = visitSeqRef.current
    setErrorState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    setNoticeState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    if (localPath.length === 0) {
      handleClearSelectedFile()
      return
    }
    const chosen = activeDownloadedContinuations.find(item => item.localPath === localPath)
    if (chosen === undefined) return
    fileSelectSeqRef.current += 1
    if (fileInputRef.current !== null) {
      fileInputRef.current.value = ''
    }
    setReadingFileVisit(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    setPendingFileSelection(prev => (prev?.scopeKey === originScopeKey ? null : prev))

    const originRelCheck = validateVaultRelativePath(chosen.originRelativePath)
    const fileNameCheck = validateVaultRelativePath(chosen.fileName)
    const defaultPath = originRelCheck.ok
      ? originRelCheck.relativePath
      : (fileNameCheck.ok ? fileNameCheck.relativePath : chosen.fileName)
    const sourceExt = fileNameCheck.ok ? fileNameCheck.extension : (originRelCheck.ok ? originRelCheck.extension : '')
    const defaultAudience = chosen.sourceAudienceScope
    const isCrossProject = chosen.originProjectCode !== originProjectCode && chosen.sourceAudienceScope !== 'organization_wide'
    const cachedOriginApprovals = chosen.originProjectCode === originProjectCode
      ? overview?.disclosureApprovals
      : activeSourceApprovalsByProject?.[chosen.originProjectCode]
    const combinedRenewedApprovals = [
      ...(overview?.disclosureApprovals ?? []),
      ...(chosen.originProjectCode !== originProjectCode ? (cachedOriginApprovals ?? []) : []),
    ]
    const matchedRenewed = chosen.liveState === 'modified'
      ? findMatchingActiveApproval(
        combinedRenewedApprovals,
        chosen.currentDigest,
        defaultAudience,
        undefined,
        originProjectCode,
      )
      : undefined
    const matchedRelease = isCrossProject
      ? findMatchingActiveApproval(
        cachedOriginApprovals,
        chosen.currentDigest,
        defaultAudience,
        chosen.originProjectCode,
        originProjectCode,
      )
      : undefined
    const previousDefault = pendingContinuationSelectionRef.current?.scopeKey === originScopeKey
      ? pendingContinuationSelectionRef.current.defaultPath
      : (pendingFileSelectionRef.current?.scopeKey === originScopeKey
        ? pendingFileSelectionRef.current.defaultPath
        : null)

    setPendingContinuationSelection({
      scopeKey: originScopeKey,
      visitSeq: originVisit,
      continuation: chosen,
      extension: sourceExt,
      defaultPath,
      destinationAudienceScope: defaultAudience,
      consentConfirmed: false,
      consentedAudienceScope: null,
      renewedApprovalId: matchedRenewed?.approvalId ?? '',
      explicitReleaseApprovalId: matchedRelease?.approvalId ?? '',
    })
    if (
      chosen.originProjectCode !== originProjectCode
      && cloudOps.listDisclosureApprovals !== undefined
    ) {
      const originCode = chosen.originProjectCode
      const reqSeq = ++sourceApprovalsSeqRef.current
      void cloudOps.listDisclosureApprovals(originCode)
        .then((approvals) => {
          if (!mountedRef.current || !isVisitCurrent(originScopeKey, originVisit) || sourceApprovalsSeqRef.current !== reqSeq) {
            return
          }
          setSourceApprovalsState(prev => ({
            scopeKey: originScopeKey,
            visitSeq: originVisit,
            data: {
              ...(prev !== null && prev.scopeKey === originScopeKey && prev.visitSeq === originVisit ? prev.data : {}),
              [originCode]: approvals,
            },
          }))
          setPendingContinuationSelection((prev) => {
            if (
              prev === null
              || prev.scopeKey !== originScopeKey
              || prev.visitSeq !== originVisit
              || prev.continuation.localPath !== chosen.localPath
            ) {
              return prev
            }
            const needsRelease = prev.continuation.originProjectCode !== originProjectCode
              && prev.continuation.sourceAudienceScope !== 'organization_wide'
              || AUDIENCE_SCOPE_RANK[prev.destinationAudienceScope]
                > AUDIENCE_SCOPE_RANK[prev.continuation.sourceAudienceScope]
            const allForRenewed = [...(overview?.disclosureApprovals ?? []), ...approvals]
            const nextRenewed = refreshApprovalIdForScope(
              prev.renewedApprovalId,
              allForRenewed,
              prev.continuation.currentDigest,
              prev.destinationAudienceScope,
              undefined,
              originProjectCode,
              prev.continuation.liveState === 'modified',
            )
            const nextRelease = refreshApprovalIdForScope(
              prev.explicitReleaseApprovalId,
              approvals,
              prev.continuation.currentDigest,
              prev.destinationAudienceScope,
              originCode,
              originProjectCode,
              needsRelease,
            )
            if (nextRenewed === prev.renewedApprovalId && nextRelease === prev.explicitReleaseApprovalId) {
              return prev
            }
            return {
              ...prev,
              renewedApprovalId: nextRenewed,
              explicitReleaseApprovalId: nextRelease,
            }
          })
        })
        .catch(() => undefined)
    }
    setDraftForScope(originScopeKey, originProjectCode, (prev) => {
      const trimmedExisting = prev.uploadPath.trim()
      if (trimmedExisting.length === 0 || (previousDefault !== null && prev.uploadPath === previousDefault)) {
        return { ...prev, uploadPath: defaultPath }
      }
      const existingCheck = validateVaultRelativePath(trimmedExisting)
      if (!existingCheck.ok || (sourceExt.length > 0 && existingCheck.extension !== sourceExt)) {
        return { ...prev, uploadPath: defaultPath }
      }
      return prev
    })
  }

  const handleClearSelectedFile = () => {
    fileSelectSeqRef.current += 1
    if (fileInputRef.current !== null) {
      fileInputRef.current.value = ''
    }
    const prevSelected = pendingFileSelectionRef.current
    const prevContinuation = pendingContinuationSelectionRef.current
    setReadingFileVisit(prev => (prev?.scopeKey === activeScopeKey ? null : prev))
    setPendingFileSelection(prev => (prev?.scopeKey === activeScopeKey ? null : prev))
    setPendingContinuationSelection(prev => (prev?.scopeKey === activeScopeKey ? null : prev))
    setErrorState(prev => (prev?.scopeKey === activeScopeKey ? null : prev))
    const staleDefault = prevSelected?.scopeKey === activeScopeKey
      ? prevSelected.defaultPath
      : (prevContinuation?.scopeKey === activeScopeKey ? prevContinuation.defaultPath : null)
    if (staleDefault !== null) {
      updateCurrentDraft(prev => (
        prev.uploadPath === staleDefault && prev.uploadContent.length === 0
          ? { ...prev, uploadPath: '' }
          : prev
      ))
    }
  }

  const handleFillTextDisclosureDigest = async () => {
    const rawContent = currentDraft.uploadContent
    if (rawContent.length === 0) return
    const originScopeKey = activeScopeKey
    const originProjectCode = projectCode
    const originVisit = visitSeqRef.current
    const sha256 = await computeSha256Hex(encodeUtf8Bytes(rawContent))
    if (!isVisitCurrent(originScopeKey, originVisit)) return
    setDraftForScope(originScopeKey, originProjectCode, prev => ({
      ...prev,
      disclosureDigest: sha256,
    }))
  }

  const handleUploadAsset = async () => {
    if (!overview || readingLocalFile !== null) return
    const originScopeKey = activeScopeKey
    const originProjectCode = projectCode
    const originTenantId = activeTenantId
    const originVisit = visitSeqRef.current
    const originBoundLocalWsId = boundLocalWsId
    const selectedContinuation = activeSelectedContinuation
    const selectedFile = activeSelectedFile
    const rawContent = currentDraft.uploadContent
    const textDisclosure = activeTextDisclosure

    const pathCheck = validateVaultRelativePath(currentDraft.uploadPath)
    if (!pathCheck.ok) {
      if (pathCheck.reason === 'empty_path') return
      setErrorState({
        scopeKey: originScopeKey,
        message: pathCheck.reason === 'unsupported_type'
          ? t('cloud.assetErrorUnsupportedType', { ext: pathCheck.extension || '(none)' })
          : t('cloud.assetErrorInvalidPath'),
        isQueryError: false,
      })
      return
    }
    const safePath = pathCheck.relativePath

    if (selectedContinuation !== null) {
      const cont = selectedContinuation.continuation
      if (
        (cont.liveState !== 'unchanged' && cont.liveState !== 'modified')
        || cont.currentDigest === null
        || cont.currentByteLength === null
      ) {
        setErrorState({
          scopeKey: originScopeKey,
          message: t('cloud.assetContinuationUnavailable', {
            state: localizeContinuationState(cont.liveState, t),
          }),
          isQueryError: false,
        })
        return
      }
      if (
        !selectedContinuation.consentConfirmed
        || selectedContinuation.consentedAudienceScope !== selectedContinuation.destinationAudienceScope
      ) {
        return
      }
      if (selectedContinuation.extension.length > 0 && pathCheck.extension !== selectedContinuation.extension) {
        setErrorState({
          scopeKey: originScopeKey,
          message: t('cloud.assetErrorExtensionMismatch', {
            selectedExt: selectedContinuation.extension,
            targetExt: pathCheck.extension,
          }),
          isQueryError: false,
        })
        return
      }
      if (cont.liveState === 'modified' && selectedContinuation.renewedApprovalId.trim().length === 0) {
        setErrorState({
          scopeKey: originScopeKey,
          message: t('cloud.assetRenewedApprovalMissing'),
          isQueryError: false,
        })
        return
      }
      const crossesProject = cont.originProjectCode !== originProjectCode
        && cont.sourceAudienceScope !== 'organization_wide'
      const widens = AUDIENCE_SCOPE_RANK[selectedContinuation.destinationAudienceScope]
        > AUDIENCE_SCOPE_RANK[cont.sourceAudienceScope]
      if ((widens || crossesProject) && selectedContinuation.explicitReleaseApprovalId.trim().length === 0) {
        setErrorState({
          scopeKey: originScopeKey,
          message: crossesProject
            ? t('cloud.assetContinuationCrossProjectReleaseMissing', {
              sourceProject: cont.originProjectCode,
              destProject: originProjectCode,
              source: localizeAudienceScope(cont.sourceAudienceScope, t),
              dest: localizeAudienceScope(selectedContinuation.destinationAudienceScope, t),
            })
            : t('cloud.assetContinuationReleaseMissing', {
              source: localizeAudienceScope(cont.sourceAudienceScope, t),
              dest: localizeAudienceScope(selectedContinuation.destinationAudienceScope, t),
            }),
          isQueryError: false,
        })
        return
      }
    } else if (selectedFile !== null) {
      if (!selectedFile.consentConfirmed) return
      if (ambiguousSelectedFileMatches.length > 0) {
        setErrorState({
          scopeKey: originScopeKey,
          message: t('cloud.assetAmbiguousFileWarn', {
            name: selectedFile.fileName,
            count: ambiguousSelectedFileMatches.length,
          }),
          isQueryError: false,
        })
        return
      }
      if (restrictedDigestSelectedFileMatches.length > 0) {
        setErrorState({
          scopeKey: originScopeKey,
          message: crossProjectDigestSelectedFileMatch !== undefined
            ? t('cloud.assetCrossProjectDigestWarn', {
              sourceProject: crossProjectDigestSelectedFileMatch.originProjectCode,
              source: localizeAudienceScope(crossProjectDigestSelectedFileMatch.sourceAudienceScope, t),
            })
            : t('cloud.assetNarrowDigestWarn'),
          isQueryError: false,
        })
        return
      }
      if (pathCheck.extension !== selectedFile.extension) {
        setErrorState({
          scopeKey: originScopeKey,
          message: t('cloud.assetErrorExtensionMismatch', {
            selectedExt: selectedFile.extension,
            targetExt: pathCheck.extension,
          }),
          isQueryError: false,
        })
        return
      }
      if (selectedFile.isLocallyEdited && selectedFile.renewedApprovalId.trim().length === 0) {
        setErrorState({
          scopeKey: originScopeKey,
          message: t('cloud.assetRenewedApprovalMissing'),
          isQueryError: false,
        })
        return
      }
    } else {
      if (rawContent.length === 0) return
      if (textDisclosure?.isLocallyEdited === true && textDisclosure.renewedApprovalId.trim().length === 0) {
        setErrorState({
          scopeKey: originScopeKey,
          message: t('cloud.assetRenewedApprovalMissing'),
          isQueryError: false,
        })
        return
      }
    }

    const textBytes = selectedContinuation === null && selectedFile === null ? encodeUtf8Bytes(rawContent) : null
    if (textBytes !== null) {
      const sizeCheck = validateVaultByteLength(textBytes.byteLength)
      if (!sizeCheck.ok) {
        setErrorState({
          scopeKey: originScopeKey,
          message: sizeCheck.reason === 'empty_file'
            ? t('cloud.assetErrorEmptyFile')
            : t('cloud.assetErrorTooLarge', { size: formatByteSize(textBytes.byteLength) }),
          isQueryError: false,
        })
        return
      }
    }

    const finish = beginScopeWork(originScopeKey, 'busy')
    if (finish === null) return
    const uploadSeq = ++uploadSeqRef.current

    setErrorState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    setNoticeState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    try {
      let expectedSha256: string
      let contentBase64: string
      let expectedByteLength: number
      let disclosure: CloudProjectDisclosureEvidence | undefined
      let destinationAudienceScope: CloudAudienceScope | undefined
      let sourceLocalPath: string | undefined
      let sourceFileName: string | undefined
      let expectedContinuationDigest: string | undefined

      if (selectedContinuation !== null) {
        const cont = selectedContinuation.continuation
        if (cont.currentDigest === null || cont.currentByteLength === null) return
        expectedSha256 = cont.currentDigest.toLowerCase()
        contentBase64 = ''
        expectedByteLength = cont.currentByteLength
        destinationAudienceScope = selectedContinuation.destinationAudienceScope
        sourceLocalPath = cont.localPath
        expectedContinuationDigest = expectedSha256
        const isModified = cont.liveState === 'modified'
        const renewedApprovalId = selectedContinuation.renewedApprovalId.trim()
        const explicitReleaseId = selectedContinuation.explicitReleaseApprovalId.trim()
        const crossesProject = cont.originProjectCode !== originProjectCode
          && cont.sourceAudienceScope !== 'organization_wide'
        const widens = AUDIENCE_SCOPE_RANK[selectedContinuation.destinationAudienceScope]
          > AUDIENCE_SCOPE_RANK[cont.sourceAudienceScope]
        disclosure = {
          origin: 'continuation_artifact',
          ...(isModified
            ? {
              locallyModifiedContinuation: true,
              renewedReviewApprovalId: renewedApprovalId,
              renewedReviewBoundDigest: expectedSha256,
            }
            : {}),
          sourceAudienceScope: cont.sourceAudienceScope,
          sourceOrigins: [{
            projectCode: cont.originProjectCode,
            audienceScope: cont.sourceAudienceScope,
          }],
          sourceDigests: [cont.downloadedDigest],
          ...((widens || crossesProject) && explicitReleaseId.length > 0
            ? { explicitReleaseApprovalId: explicitReleaseId }
            : {}),
        }
      } else if (selectedFile !== null) {
        expectedSha256 = selectedFile.sha256
        contentBase64 = selectedFile.contentBase64
        expectedByteLength = selectedFile.byteLength
        sourceFileName = selectedFile.fileName
        const renewedApprovalId = selectedFile.renewedApprovalId.trim()
        disclosure = selectedFile.isLocallyEdited
          ? {
            origin: 'continuation_artifact',
            locallyModifiedContinuation: true,
            renewedReviewApprovalId: renewedApprovalId,
            renewedReviewBoundDigest: expectedSha256,
          }
          : renewedApprovalId.length > 0
            ? {
              origin: 'local_authored',
              renewedReviewApprovalId: renewedApprovalId,
              renewedReviewBoundDigest: expectedSha256,
            }
            : undefined
      } else {
        if (textBytes === null) return
        expectedSha256 = await computeSha256Hex(textBytes)
        if (!isVisitCurrent(originScopeKey, originVisit) || uploadSeqRef.current !== uploadSeq) {
          return
        }
        contentBase64 = encodeBytesBase64(textBytes)
        expectedByteLength = textBytes.byteLength
        const isLocallyEdited = textDisclosure?.isLocallyEdited === true
        const renewedApprovalId = (textDisclosure?.renewedApprovalId ?? '').trim()
        disclosure = isLocallyEdited
          ? {
            origin: 'continuation_artifact',
            locallyModifiedContinuation: true,
            renewedReviewApprovalId: renewedApprovalId,
            renewedReviewBoundDigest: expectedSha256,
          }
          : renewedApprovalId.length > 0
            ? {
              origin: 'local_authored',
              renewedReviewApprovalId: renewedApprovalId,
              renewedReviewBoundDigest: expectedSha256,
            }
            : undefined
      }

      const existing = overview.assets.find(a => a.relativePath === safePath && a.status === 'active')
      const baseDigest = existing?.currentDigest ?? null
      const slot = `asset-up:${originScopeKey}:${safePath}`
      const fingerprint = JSON.stringify([
        originScopeKey,
        safePath,
        baseDigest,
        expectedSha256,
        destinationAudienceScope ?? null,
        sourceLocalPath ?? null,
        disclosure ?? null,
      ])
      const opId = getRetryableId(originScopeKey, slot, 'asset-up', fingerprint)

      const result = await cloudOps.uploadAsset({
        projectCode: originProjectCode,
        relativePath: safePath,
        contentType: pathCheck.contentType,
        contentBase64,
        expectedBaseDigest: baseDigest,
        operationId: opId,
        ...(destinationAudienceScope !== undefined ? { destinationAudienceScope } : {}),
        ...(disclosure !== undefined ? { disclosure } : {}),
        ...(originBoundLocalWsId.length > 0 ? { sourceWorkspaceId: originBoundLocalWsId } : {}),
        ...(sourceLocalPath !== undefined ? { sourceLocalPath } : {}),
        ...(sourceFileName !== undefined ? { sourceFileName } : {}),
        ...(expectedContinuationDigest !== undefined ? { expectedContinuationDigest } : {}),
      })
      const actualDigest = result.asset.currentDigest.toLowerCase()
      if (actualDigest !== expectedSha256) {
        if (isVisitCurrent(originScopeKey, originVisit) && uploadSeqRef.current === uploadSeq) {
          setErrorState({
            scopeKey: originScopeKey,
            message: t('cloud.assetDigestMismatch', {
              expected: expectedSha256.slice(0, 12),
              actual: actualDigest.slice(0, 12),
            }),
            isQueryError: false,
          })
        }
        return
      }
      if (result.asset.byteLength !== expectedByteLength) {
        if (isVisitCurrent(originScopeKey, originVisit) && uploadSeqRef.current === uploadSeq) {
          setErrorState({
            scopeKey: originScopeKey,
            message: t('cloud.assetSizeMismatch', {
              expected: expectedByteLength,
              actual: result.asset.byteLength,
            }),
            isQueryError: false,
          })
        }
        return
      }
      clearRetryableId(slot, fingerprint)
      if (selectedContinuation !== null) {
        setDraftForScope(originScopeKey, originProjectCode, prev => (
          prev.uploadPath.trim() === safePath ? { ...prev, uploadPath: '' } : prev
        ))
        if (mountedRef.current) {
          setPendingContinuationSelection(prev => (
            prev !== null && prev.scopeKey === originScopeKey && prev.visitSeq === originVisit
              ? null
              : prev
          ))
        }
      } else if (selectedFile !== null) {
        setDraftForScope(originScopeKey, originProjectCode, prev => (
          prev.uploadPath.trim() === safePath ? { ...prev, uploadPath: '' } : prev
        ))
        if (mountedRef.current) {
          setPendingFileSelection(prev => (
            prev !== null && prev.scopeKey === originScopeKey && prev.visitSeq === originVisit
              ? null
              : prev
          ))
        }
      } else {
        setDraftForScope(originScopeKey, originProjectCode, prev => (
          prev.uploadPath.trim() === safePath && prev.uploadContent === rawContent
            ? { ...prev, uploadPath: '', uploadContent: '' }
            : prev
        ))
        if (mountedRef.current) {
          setTextDisclosureState(prev => (
            prev !== null && prev.scopeKey === originScopeKey && prev.visitSeq === originVisit
              ? null
              : prev
          ))
        }
      }
      if (isVisitCurrent(originScopeKey, originVisit) && uploadSeqRef.current === uploadSeq) {
        showToastNotice(originScopeKey, t('cloud.assetUploaded', {
          path: safePath,
          digest: expectedSha256.slice(0, 12),
        }))
        await loadOverview(originProjectCode, originScopeKey, originTenantId)
        void loadDownloadedContinuations(originScopeKey, originVisit)
      }
    } catch (error: unknown) {
      handleScopedError(originScopeKey, originProjectCode, originVisit, error, false)
    } finally {
      finish()
    }
  }

  const handleDownloadAsset = async (relativePath: string, expectedDigest: string) => {
    if (!overview) return
    const originScopeKey = activeScopeKey
    const originProjectCode = projectCode
    const originVisit = visitSeqRef.current
    const originBoundPath = boundLocalWorkspace?.path ?? null
    const finish = beginScopeWork(originScopeKey, 'read', originVisit)
    if (finish === null) return

    setErrorState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    setNoticeState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    try {
      // Never silently download into an unrelated local workspace: require explicit picker or
      // the explicitly bound local companion folder for this cloud project.
      const destDir = onPickDownloadDir !== undefined
        ? await onPickDownloadDir()
        : originBoundPath
      if (!isVisitCurrent(originScopeKey, originVisit)) {
        return
      }
      if (!destDir) {
        setErrorState({
          scopeKey: originScopeKey,
          message: t('cloud.noLocalFolderForLocalMode'),
          isQueryError: false,
        })
        return
      }
      const downloaded = await cloudOps.downloadAssetToLocal({
        projectCode: originProjectCode,
        relativePath,
        destinationDir: destDir,
        expectedDigest,
      })
      if (isVisitCurrent(originScopeKey, originVisit)) {
        showToastNotice(originScopeKey, t('cloud.assetDownloaded', { path: downloaded.localPath }))
        void loadDownloadedContinuations(originScopeKey, originVisit)
      }
    } catch (error: unknown) {
      handleScopedError(originScopeKey, originProjectCode, originVisit, error, false)
    } finally {
      finish()
    }
  }

  const handleRemoveAsset = async (relativePath: string) => {
    if (!overview) return
    const originScopeKey = activeScopeKey
    const originProjectCode = projectCode
    const originTenantId = activeTenantId
    const originVisit = visitSeqRef.current
    const finish = beginScopeWork(originScopeKey, 'busy')
    if (finish === null) return

    setErrorState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    try {
      await cloudOps.removeAsset({ projectCode: originProjectCode, relativePath })
      if (mountedRef.current && activeScopeKeyRef.current === originScopeKey) {
        setDeliverablesState(prev => (
          prev.scopeKey === originScopeKey
            ? { ...prev, data: prev.data.filter(p => p !== relativePath) }
            : prev
        ))
        handoffPreviewSeqRef.current += 1
        setHandoffPreviewState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
        await loadOverview(originProjectCode, originScopeKey, originTenantId)
      }
    } catch (error: unknown) {
      handleScopedError(originScopeKey, originProjectCode, originVisit, error, false)
    } finally {
      finish()
    }
  }

  const handleKbSearch = async () => {
    const query = currentDraft.kbQuery.trim()
    if (!overview || !query) return
    const originScopeKey = activeScopeKey
    const originProjectCode = projectCode
    const originVisit = visitSeqRef.current
    const originLayer = currentDraft.kbLayer
    const finish = beginScopeWork(originScopeKey, 'read', originVisit)
    if (finish === null) return

    const searchSeq = ++kbSearchSeqRef.current
    kbReadSeqRef.current += 1
    setErrorState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    setKbReadViewState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    try {
      const res = await cloudOps.retrieveKb({
        projectCode: originProjectCode,
        query,
        layer: originLayer,
        limit: 10,
      })
      if (
        !mountedRef.current
        || activeScopeKeyRef.current !== originScopeKey
        || visitSeqRef.current !== originVisit
        || kbSearchSeqRef.current !== searchSeq
      ) {
        return
      }
      setKbResultState({ scopeKey: originScopeKey, visitSeq: originVisit, data: res })
    } catch (error: unknown) {
      handleScopedError(originScopeKey, originProjectCode, originVisit, error, false)
    } finally {
      finish()
    }
  }

  const handleKbRead = async (passageId: string, path: string) => {
    if (!overview) return
    const originScopeKey = activeScopeKey
    const originProjectCode = projectCode
    const originVisit = visitSeqRef.current
    const finish = beginScopeWork(originScopeKey, 'read', originVisit)
    if (finish === null) return

    const readSeq = ++kbReadSeqRef.current
    setErrorState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    try {
      const read = await cloudOps.readKb({ projectCode: originProjectCode, passageId, path })
      if (
        !mountedRef.current
        || activeScopeKeyRef.current !== originScopeKey
        || visitSeqRef.current !== originVisit
        || kbReadSeqRef.current !== readSeq
      ) {
        return
      }
      setKbReadViewState({ scopeKey: originScopeKey, visitSeq: originVisit, data: read })
    } catch (error: unknown) {
      handleScopedError(originScopeKey, originProjectCode, originVisit, error, false)
    } finally {
      finish()
    }
  }

  const toggleDeliverableSelection = (relativePath: string) => {
    invalidateHandoffPreview()
    const visitSeq = visitSeqRef.current
    setDeliverablesState((prev) => {
      const cur = prev.scopeKey === activeScopeKey ? prev.data : []
      const next = cur.includes(relativePath) ? cur.filter(p => p !== relativePath) : [...cur, relativePath]
      return { scopeKey: activeScopeKey, visitSeq, data: next }
    })
  }

  const toggleCitationSelection = (citation: CloudProjectHandoffCitation) => {
    invalidateHandoffPreview()
    const visitSeq = visitSeqRef.current
    setCitationsState((prev) => {
      const cur = prev.scopeKey === activeScopeKey ? prev.data : []
      const exists = cur.some(c => c.sourcePath === citation.sourcePath && c.sourceDigest === citation.sourceDigest)
      const next = exists
        ? cur.filter(c => !(c.sourcePath === citation.sourcePath && c.sourceDigest === citation.sourceDigest))
        : [...cur, citation]
      return { scopeKey: activeScopeKey, visitSeq, data: next }
    })
  }

  const handlePreviewHandoff = async () => {
    const content = currentDraft.handoffSummary.trim()
    if (!overview || !content) return
    const originScopeKey = activeScopeKey
    const originProjectCode = projectCode
    const originVisit = visitSeqRef.current
    const originDestProject = effectiveHandoffDestProject || originProjectCode
    const originAudience = currentDraft.handoffAudience
    const originApprovalId = currentDraft.handoffApprovalId.trim()
    const originBoundLocalWsId = boundLocalWsId
    const originCitations = selectedCitations
    const deliverables = activeVaultAssets
      .filter(asset => selectedDeliverablePaths.includes(asset.relativePath))
      .map(asset => ({
        relativePath: asset.relativePath,
        sha256: asset.currentDigest,
        byteLength: asset.byteLength,
        mediaType: asset.contentType,
        origin: 'project_vault' as const,
      }))
    const finish = beginScopeWork(originScopeKey, 'read', originVisit)
    if (finish === null) return

    const previewSeq = ++handoffPreviewSeqRef.current
    setErrorState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    setNoticeState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    try {
      const preview = await cloudOps.previewHandoff({
        sourceProjectCode: originProjectCode,
        destinationProjectCode: originDestProject,
        destinationAudienceScope: originAudience,
        summary: content,
        deliverables,
        citations: originCitations,
        ...(originApprovalId.length > 0
          ? {
            renewedReviewApprovalId: originApprovalId,
            explicitReleaseApprovalId: originApprovalId,
          }
          : {}),
        ...(originBoundLocalWsId.length > 0 ? { sourceWorkspaceId: originBoundLocalWsId } : {}),
      })
      if (
        !mountedRef.current
        || activeScopeKeyRef.current !== originScopeKey
        || visitSeqRef.current !== originVisit
        || handoffPreviewSeqRef.current !== previewSeq
      ) {
        return
      }
      setHandoffPreviewState({
        scopeKey: originScopeKey,
        visitSeq: originVisit,
        destinationProjectCode: originDestProject,
        data: preview,
      })
    } catch (error: unknown) {
      handleScopedError(originScopeKey, originProjectCode, originVisit, error, false)
    } finally {
      finish()
    }
  }

  const handleConfirmHandoff = async () => {
    const content = currentDraft.handoffSummary.trim()
    if (!overview || !handoffPreview || !content) return
    const originScopeKey = activeScopeKey
    const originProjectCode = projectCode
    const originTenantId = activeTenantId
    const originVisit = visitSeqRef.current
    const originPreview = handoffPreview
    const originDestProject = effectiveHandoffDestProject || originProjectCode
    const originAudience = currentDraft.handoffAudience
    const finish = beginScopeWork(originScopeKey, 'busy')
    if (finish === null) return

    setErrorState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    setNoticeState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    try {
      await cloudOps.submitHandoff({
        handoffId: originPreview.handoffId,
        expectedHandoffDigest: originPreview.handoffDigest,
        expectedDestinationProjectCode: originDestProject,
        expectedDestinationAudienceScope: originAudience,
      })
      setDraftForScope(originScopeKey, originProjectCode, prev => (
        prev.handoffSummary.trim() === content ? { ...prev, handoffSummary: '' } : prev
      ))
      if (mountedRef.current && activeScopeKeyRef.current === originScopeKey) {
        setDeliverablesState({ scopeKey: originScopeKey, visitSeq: visitSeqRef.current, data: [] })
        setCitationsState({ scopeKey: originScopeKey, visitSeq: visitSeqRef.current, data: [] })
        handoffPreviewSeqRef.current += 1
        setHandoffPreviewState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
        if (visitSeqRef.current === originVisit) {
          showToastNotice(originScopeKey, t('cloud.handoffSubmitted'))
        }
        await loadOverview(originProjectCode, originScopeKey, originTenantId)
      }
    } catch (error: unknown) {
      handleScopedError(originScopeKey, originProjectCode, originVisit, error, false)
    } finally {
      finish()
    }
  }

  const handleReadHandoff = async (handoffId: string) => {
    if (!overview || cloudOps.readHandoff === undefined) return
    const originScopeKey = activeScopeKey
    const originProjectCode = projectCode
    const originVisit = visitSeqRef.current
    const finish = beginScopeWork(originScopeKey, 'read', originVisit)
    if (finish === null) return

    const readSeq = ++handoffReadSeqRef.current
    setErrorState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    try {
      const pkg = await cloudOps.readHandoff(handoffId)
      if (
        !mountedRef.current
        || activeScopeKeyRef.current !== originScopeKey
        || visitSeqRef.current !== originVisit
        || handoffReadSeqRef.current !== readSeq
      ) {
        return
      }
      setVerifiedHandoffReadState({ scopeKey: originScopeKey, visitSeq: originVisit, data: pkg })
    } catch (error: unknown) {
      handleScopedError(originScopeKey, originProjectCode, originVisit, error, false)
    } finally {
      finish()
    }
  }

  const handleRequestDisclosureReview = async () => {
    const rawDigest = currentDraft.disclosureDigest
    const trimmedDigest = rawDigest.trim().toLowerCase()
    if (!overview || !trimmedDigest || cloudOps.requestDisclosureReview === undefined) return
    const originScopeKey = activeScopeKey
    const originProjectCode = projectCode
    const originTenantId = activeTenantId
    const originVisit = visitSeqRef.current
    const originAudience = currentDraft.disclosureAudience
    const rawReason = currentDraft.disclosureReason
    const trimmedReason = rawReason.trim()
    const targetReviewProject = (currentDraft.disclosureSourceProject ?? '').trim() || originProjectCode
    const targetDestProject = (currentDraft.disclosureDestProject ?? '').trim() || originProjectCode
    const matchedAsset = targetReviewProject === originProjectCode
      ? activeVaultAssets.find(asset => asset.currentDigest === trimmedDigest)
      : undefined
    const finish = beginScopeWork(originScopeKey, 'busy')
    if (finish === null) return

    setErrorState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    setNoticeState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    try {
      await cloudOps.requestDisclosureReview({
        projectCode: targetReviewProject,
        ...(targetDestProject !== targetReviewProject ? { destinationProjectCode: targetDestProject } : {}),
        boundDigest: trimmedDigest,
        destinationAudienceScope: originAudience,
        ...(matchedAsset !== undefined ? { sourcePath: matchedAsset.relativePath } : {}),
        ...(trimmedReason.length > 0 ? { reason: trimmedReason } : {}),
      })
      setDraftForScope(originScopeKey, originProjectCode, prev => ({
        ...prev,
        ...(prev.disclosureDigest === rawDigest ? { disclosureDigest: '' } : {}),
        ...(prev.disclosureReason === rawReason ? { disclosureReason: '' } : {}),
        disclosureSourceProject: undefined,
        disclosureDestProject: undefined,
      }))
      if (mountedRef.current && activeScopeKeyRef.current === originScopeKey) {
        if (visitSeqRef.current === originVisit) {
          showToastNotice(originScopeKey, t('cloud.disclosureRequested'))
        }
        await loadOverview(originProjectCode, originScopeKey, originTenantId)
        if (targetReviewProject !== originProjectCode && cloudOps.listDisclosureApprovals !== undefined) {
          const refreshed = await cloudOps.listDisclosureApprovals(targetReviewProject).catch(() => undefined)
          if (refreshed !== undefined && isVisitCurrent(originScopeKey, originVisit)) {
            setSourceApprovalsState(prev => ({
              scopeKey: originScopeKey,
              visitSeq: originVisit,
              data: {
                ...(prev !== null && prev.scopeKey === originScopeKey && prev.visitSeq === originVisit ? prev.data : {}),
                [targetReviewProject]: refreshed,
              },
            }))
          }
        }
      }
    } catch (error: unknown) {
      handleScopedError(originScopeKey, originProjectCode, originVisit, error, false)
    } finally {
      finish()
    }
  }

  const handleCancelDisclosureReview = async (approvalId: string) => {
    if (!overview || cloudOps.cancelDisclosureReview === undefined) return
    const originScopeKey = activeScopeKey
    const originProjectCode = projectCode
    const originTenantId = activeTenantId
    const originVisit = visitSeqRef.current
    const finish = beginScopeWork(originScopeKey, 'busy')
    if (finish === null) return

    setErrorState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    try {
      await cloudOps.cancelDisclosureReview({ approvalId })
      if (mountedRef.current && activeScopeKeyRef.current === originScopeKey) {
        await loadOverview(originProjectCode, originScopeKey, originTenantId)
      }
    } catch (error: unknown) {
      handleScopedError(originScopeKey, originProjectCode, originVisit, error, false)
    } finally {
      finish()
    }
  }

  const handleCancelHandoff = async (handoff: CloudProjectHandoffPackageView) => {
    if (!canCancelHandoff(handoff)) return
    const originScopeKey = activeScopeKey
    const originProjectCode = projectCode
    const originTenantId = activeTenantId
    const originVisit = visitSeqRef.current
    const finish = beginScopeWork(originScopeKey, 'busy')
    if (finish === null) return

    setErrorState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    try {
      await cloudOps.cancelHandoff({ handoffId: handoff.handoffId })
      if (mountedRef.current && activeScopeKeyRef.current === originScopeKey) {
        await loadOverview(originProjectCode, originScopeKey, originTenantId)
      }
    } catch (error: unknown) {
      handleScopedError(originScopeKey, originProjectCode, originVisit, error, false)
    } finally {
      finish()
    }
  }

  const handleCancelAssignment = async (assignment: CloudProjectAssignmentView) => {
    if (!overview || (activeMemberId.length > 0 && assignment.ownerMemberId !== activeMemberId)) return
    const originScopeKey = activeScopeKey
    const originProjectCode = projectCode
    const originTenantId = activeTenantId
    const originVisit = visitSeqRef.current
    const finish = beginScopeWork(originScopeKey, 'busy')
    if (finish === null) return

    setErrorState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    try {
      await cloudOps.cancelAssignment({ projectCode: originProjectCode, assignmentId: assignment.assignmentId })
      if (mountedRef.current && activeScopeKeyRef.current === originScopeKey) {
        await loadOverview(originProjectCode, originScopeKey, originTenantId)
      }
    } catch (error: unknown) {
      handleScopedError(originScopeKey, originProjectCode, originVisit, error, false)
    } finally {
      finish()
    }
  }

  const handleTransitionBoundLocalSession = async (sessionId: string) => {
    const transitionOp = ops.transitionSessionToCollaboration
    if (!overview || !boundLocalWsId || transitionOp === undefined) return
    const originScopeKey = activeScopeKey
    const originProjectCode = projectCode
    const originMemberId = activeMemberId
    const originBoundLocalWsId = boundLocalWsId
    const originVisit = visitSeqRef.current
    const finish = beginScopeWork(originScopeKey, 'busy')
    if (finish === null) return

    setErrorState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    setNoticeState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    try {
      await transitionOp({
        workspaceId: originBoundLocalWsId,
        sessionId,
        targetMode: 'cloud_project',
        reason: originMemberId.length > 0
          ? `Transitioned local session into cloud project ${originProjectCode} collaboration by ${originMemberId}`
          : `Transitioned local session into cloud project ${originProjectCode} collaboration`,
      })
      if (isVisitCurrent(originScopeKey, originVisit)) {
        showToastNotice(originScopeKey, t('cloud.sessionTransitionedNotice'))
        await loadBoundLocalOverview(originScopeKey, originBoundLocalWsId)
      }
    } catch (error: unknown) {
      handleScopedError(originScopeKey, originProjectCode, originVisit, error, false)
    } finally {
      finish()
    }
  }

  const handleComposerSubmit = async () => {
    const trimmedPrompt = currentDraft.composerDraft.trim()
    if (!overview || !trimmedPrompt) return
    const originScopeKey = activeScopeKey
    const originProjectCode = projectCode
    const originTenantId = activeTenantId
    const originVisit = visitSeqRef.current
    const originExecMode = currentDraft.execMode
    const originBoundLocalWsId = boundLocalWsId
    const originLinkedPlanItemId = effectiveSelectedPlanItemId.length > 0 ? effectiveSelectedPlanItemId : null
    const chosenTarget = selectableTargets.find(
      target => `${target.sourceKind}:${target.publishedTargetId}` === effectiveSelectedTargetKey,
    )

    if (originExecMode === 'local' && !originBoundLocalWsId) {
      setErrorState({
        scopeKey: originScopeKey,
        message: t('cloud.noLocalFolderForLocalMode'),
        isQueryError: false,
      })
      return
    }
    if (originExecMode === 'cloud' && !chosenTarget) {
      setErrorState({
        scopeKey: originScopeKey,
        message: t('cloud.noTargets'),
        isQueryError: false,
      })
      return
    }

    const finish = beginScopeWork(originScopeKey, 'sending')
    if (finish === null) return

    setErrorState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    setNoticeState(prev => (prev?.scopeKey === originScopeKey ? null : prev))
    try {
      if (originExecMode === 'local') {
        const submitted = await ops.submitComposer({
          workspaceId: originBoundLocalWsId,
          prompt: trimmedPrompt,
          isPrivate: true,
        })
        setDraftForScope(originScopeKey, originProjectCode, prev => (
          prev.composerDraft.trim() === trimmedPrompt ? { ...prev, composerDraft: '' } : prev
        ))
        if (mountedRef.current && activeScopeKeyRef.current === originScopeKey && visitSeqRef.current === originVisit) {
          showToastNotice(originScopeKey, t('composer.sentSuccess'))
          onOpenSession(String(submitted.sessionId))
        }
        return
      }

      const chosen = chosenTarget as CloudProjectPublishedTarget
      const slot = `assign-composer:${originScopeKey}`
      const fingerprint = JSON.stringify([
        originScopeKey,
        originLinkedPlanItemId,
        chosen.sourceKind,
        chosen.publishedTargetId,
        trimmedPrompt,
      ])
      const assignmentId = getRetryableId(originScopeKey, slot, 'assign', fingerprint)
      const res = await cloudOps.submitAssignment({
        projectCode: originProjectCode,
        assignmentId,
        ...(originLinkedPlanItemId !== null ? { planItemId: originLinkedPlanItemId } : {}),
        targetKind: chosen.sourceKind === 'standing_team' ? 'standing_team' : 'employee',
        targetId: chosen.publishedTargetId,
        standingTeamTemplate: chosen.sourceKind === 'standing_team' ? chosen.standingTeamTemplate : null,
        prompt: trimmedPrompt,
      })
      clearRetryableId(slot, fingerprint)
      setUncertainAssignments(prev => prev.filter(u => !(u.scopeKey === originScopeKey && u.slot === slot)))
      setOverviewState((prev) => {
        if (prev === null || prev.scopeKey !== originScopeKey) return prev
        const rest = prev.data.assignments.filter(a => a.assignmentId !== res.assignment.assignmentId)
        return { ...prev, data: { ...prev.data, assignments: [res.assignment, ...rest] } }
      })
      setDraftForScope(originScopeKey, originProjectCode, prev => ({
        ...prev,
        ...(prev.composerDraft.trim() === trimmedPrompt ? { composerDraft: '' } : {}),
        ...(prev.selectedPlanItemId === (originLinkedPlanItemId ?? '') ? { selectedPlanItemId: '' } : {}),
      }))
      if (mountedRef.current && activeScopeKeyRef.current === originScopeKey) {
        if (visitSeqRef.current === originVisit) {
          const noticeKey = isActiveCloudAssignmentStatus(res.assignment.status)
            ? 'cloud.assignmentRunning'
            : 'cloud.assignmentSubmitted'
          showToastNotice(originScopeKey, t(noticeKey, { taskId: res.assignment.taskId }))
        }
        await loadOverview(originProjectCode, originScopeKey, originTenantId, undefined, { quiet: true })
      }
    } catch (error: unknown) {
      if (!isCloudAuthOrDisconnectError(error) && originExecMode === 'cloud') {
        const slot = `assign-composer:${originScopeKey}`
        const entry = retrySlotsRef.current[slot]
        if (entry !== undefined && entry.scopeKey === originScopeKey) {
          setUncertainAssignments(prev => [
            ...prev.filter(u => !(u.scopeKey === originScopeKey && u.slot === slot)),
            {
              scopeKey: originScopeKey,
              slot,
              assignmentId: entry.id,
              promptText: trimmedPrompt,
              linkedPlanItemId: originLinkedPlanItemId,
            },
          ])
        }
      }
      handleScopedError(originScopeKey, originProjectCode, originVisit, error, false)
    } finally {
      finish()
    }
  }

  const insertMentionToken = useCallback((token: string): void => {
    updateCurrentDraft((prev) => {
      const cur = prev.composerDraft
      const sep = cur.length > 0 && !cur.endsWith(' ') ? ' ' : ''
      return { ...prev, composerDraft: `${cur}${sep}${token} ` }
    })
  }, [updateCurrentDraft])

  const renderPlanCard = (item: CloudProjectPlanItemView, compact: boolean) => {
    const itemAssigneeValue = encodePlanItemAssignee(item)
    const canSeePrivateCardTask = item.privateTaskTitle !== null
      && (activeMemberId.length === 0 || item.privateTaskOwnerMemberId === null || item.privateTaskOwnerMemberId === activeMemberId)
    const matchingAssignments = visibleAssignments.filter(a => (
      a.planItemId === item.itemId
      || (canSeePrivateCardTask && item.privateTaskId !== null && a.taskId === item.privateTaskId)
    ))
    let linkedAssignment: CloudProjectAssignmentView | undefined
    for (const candidate of matchingAssignments) {
      if (linkedAssignment === undefined || candidate.updatedAt > linkedAssignment.updatedAt) {
        linkedAssignment = candidate
      }
    }
    const runnableTarget = (item.assigneeKind === 'cloud_employee' || item.assigneeKind === 'standing_team')
      && item.assigneeId !== null
      && selectableTargets.some(target => (
        target.sourceKind === (item.assigneeKind === 'standing_team' ? 'standing_team' : 'employee')
        && target.publishedTargetId === item.assigneeId
      ))
    return (
      <div
        key={item.itemId}
        className={compact ? css.kanbanCard : css.listItem}
        data-testid={`cloud-plan-card-${item.itemId}`}
      >
        <div>
          <div>{item.title}</div>
          {item.description.length > 0 && <div className={css.muted}>{item.description}</div>}
          {item.assigneeLabel !== null && <div className={css.muted}>{item.assigneeLabel}</div>}
          {canSeePrivateCardTask && (
            <span className={clsx(css.badge, css.badgePrivate)}>{item.privateTaskTitle}</span>
          )}
          {linkedAssignment !== undefined && (
            <div data-testid={`plan-card-result-${item.itemId}`}>
              <span className={css.badge}>{cloudAssignmentStatusLabel(linkedAssignment.status, t)}</span>
              {' '}
              <span className={css.muted}>
                {t('cloud.assignmentPinnedRev', { rev: linkedAssignment.pinnedRevisionId })}
              </span>
              {linkedAssignment.resultSummary !== null && (
                <div>{linkedAssignment.resultSummary}</div>
              )}
              {linkedAssignment.errorMessage !== null && (
                <div className={css.muted}>{linkedAssignment.errorMessage}</div>
              )}
            </div>
          )}
        </div>
        <div className={css.row}>
          <select
            className={css.select}
            aria-label={t('cloud.planCardAssigneeLabel')}
            data-testid={`plan-card-assignee-${item.itemId}`}
            value={itemAssigneeValue}
            disabled={locked}
            onChange={(e) => { void handlePlanAssigneeChange(item, e.target.value) }}
          >
            {renderAssigneeOptions(itemAssigneeValue, item.assigneeLabel)}
          </select>
          {runnableTarget && (
            <button
              type="button"
              className={clsx(css.btn, css.btnPrimary)}
              data-testid={`plan-card-run-${item.itemId}`}
              disabled={locked}
              onClick={() => { void handleRunPlanCardOnCloud(item) }}
            >
              {t('cloud.planRunOnCloud')}
            </button>
          )}
          <select
            className={css.select}
            aria-label={t('plan.colStatus')}
            value={item.status}
            disabled={locked}
            onChange={(e) => {
              void handlePlanStatusChange(item, e.target.value as CloudProjectPlanItemView['status'])
            }}
          >
            {CLOUD_PLAN_STATUSES.map(status => (
              <option key={status} value={status}>{cloudPlanStatusLabel(status, t)}</option>
            ))}
          </select>
          <button
            type="button"
            className={css.btn}
            disabled={locked}
            onClick={() => { void handlePlanRemove(item.itemId) }}
          >
            {t('plan.deleteCard')}
          </button>
        </div>
      </div>
    )
  }

  return (
    <>
      {activeNotice !== null && (
        <Toast
          key={activeNotice.seq}
          text={activeNotice.text}
          tone="success"
          onDone={() => {
            if (mountedRef.current) {
              setNoticeState(prev => (prev?.seq === activeNotice.seq ? null : prev))
            }
          }}
        />
      )}
      <div className={css.body} data-testid="cloud-project-panel">
        <main className={css.mainPane}>
          {activeError !== null && (
            <div className={css.noticeError} role="alert" data-testid="cloud-project-error">
              <span>{activeError.message}</span>
              {activeError.isQueryError && (
                <button
                  type="button"
                  className={css.btn}
                  data-testid="cloud-project-retry"
                  disabled={loading}
                  onClick={() => {
                    if (onRequestReload !== undefined) {
                      void onRequestReload()
                    } else {
                      void loadOverview(projectCode, activeScopeKey, activeTenantId)
                    }
                  }}
                >
                  {t('retry')}
                </button>
              )}
            </div>
          )}

          {showLoadingSpinner ? (
            <div className={css.loadingCenter} role="status" aria-label={t('loading')}>
              <span className={css.spinner} />
            </div>
          ) : overview !== null && (
            <>
              <div className={css.sectionHeader} data-testid="cloud-project-sync-bar">
                <span className={css.muted} data-testid="cloud-project-sync-status">
                  {lastSyncedAt !== null
                    ? t('cloud.sync.freshnessLabel', {
                      seconds: Math.max(1, Math.round(projectSyncFreshnessMs / 1000)),
                      time: new Date(lastSyncedAt).toLocaleTimeString(),
                    })
                    : t('cloud.sync.freshnessIdle', {
                      seconds: Math.max(1, Math.round(projectSyncFreshnessMs / 1000)),
                    })}
                </span>
                <button
                  type="button"
                  className={css.btn}
                  data-testid="cloud-project-sync-refresh"
                  disabled={locked}
                  onClick={() => {
                    void requestSingleFlightQuietRefresh(projectCode, activeScopeKey, activeTenantId)
                  }}
                >
                  {t('cloud.sync.refreshBtn')}
                </button>
              </div>
              {activeView === 'activity' && (
                <section className={css.section} data-testid="cloud-view-activity">
                  <div className={css.sectionHeader}>
                    <h3 className={css.sectionTitle}>{t('nav.activity')}</h3>
                    <span className={css.badge}>
                      {overview.summary.isDesignatedManager ? t('cloud.managerBadge') : t('cloud.memberBadge')}
                    </span>
                  </div>
                  {visibleActivity.length === 0 ? (
                    <div className={css.muted}>{t('activity.empty')}</div>
                  ) : (
                    <div className={css.list}>
                      {visibleActivity.map(item => (
                        <div key={item.eventId} className={css.listItem} data-testid={`cloud-activity-item-${item.eventId}`}>
                          <div>
                            <div>{item.summary}</div>
                            <div className={css.muted}>
                              {item.actorMemberId}
                              {item.executionIdentityId !== undefined && item.executionIdentityId !== null && (
                                <> · {item.executionIdentityId.slice(0, 8)}</>
                              )}
                              {' · '}
                              {new Date(item.createdAt).toLocaleString()}
                            </div>
                          </div>
                          <div className={css.row}>
                            {item.sourceChannel !== undefined && (
                              <span
                                className={css.badge}
                                data-testid={`cloud-activity-channel-${item.eventId}`}
                              >
                                {cloudSourceChannelLabel(item.sourceChannel, t)}
                              </span>
                            )}
                            <span className={css.badge}>{cloudActivityKindLabel(item.kind, t)}</span>
                            {item.visibility === 'private' && (
                              <span className={clsx(css.badge, css.badgePrivate)}>{t('activity.privateBadge')}</span>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              )}

              {activeView === 'plan' && (
                <section className={css.section} data-testid="cloud-view-plan">
                  <div className={css.sectionHeader}>
                    <h3 className={css.sectionTitle}>{t('nav.plan')}</h3>
                    <div className={css.row}>
                      <button
                        type="button"
                        className={clsx(css.btn, planViewMode === 'table' && css.btnPrimary)}
                        data-testid="cloud-plan-view-table"
                        onClick={() => { setPlanViewMode('table') }}
                      >
                        {t('plan.viewTable')}
                      </button>
                      <button
                        type="button"
                        className={clsx(css.btn, planViewMode === 'kanban' && css.btnPrimary)}
                        data-testid="cloud-plan-view-kanban"
                        onClick={() => { setPlanViewMode('kanban') }}
                      >
                        {t('plan.viewKanban')}
                      </button>
                      <span className={css.badge}>{t('cloud.planRevision', { rev: overview.plan.revision })}</span>
                    </div>
                  </div>
                  <div className={css.row}>
                    <input
                      className={css.input}
                      placeholder={t('plan.newCardTitle')}
                      value={currentDraft.newCardTitle}
                      disabled={locked}
                      onChange={(e) => {
                        const nextVal = e.target.value
                        updateCurrentDraft(prev => ({ ...prev, newCardTitle: nextVal }))
                      }}
                    />
                    <input
                      className={css.input}
                      placeholder={t('plan.newCardDesc')}
                      value={currentDraft.newCardDesc}
                      disabled={locked}
                      onChange={(e) => {
                        const nextVal = e.target.value
                        updateCurrentDraft(prev => ({ ...prev, newCardDesc: nextVal }))
                      }}
                    />
                    <select
                      className={css.select}
                      aria-label={t('cloud.selectTarget')}
                      value={effectiveNewCardAssignee}
                      disabled={locked}
                      onChange={(e) => {
                        const nextVal = e.target.value
                        updateCurrentDraft(prev => ({ ...prev, newCardAssignee: nextVal }))
                      }}
                    >
                      {renderAssigneeOptions()}
                    </select>
                    <button
                      type="button"
                      className={clsx(css.btn, css.btnPrimary)}
                      disabled={locked || !currentDraft.newCardTitle.trim()}
                      onClick={() => { void handlePlanAdd() }}
                    >
                      {t('plan.addCard')}
                    </button>
                  </div>
                  {overview.plan.items.length === 0 ? (
                    <div className={css.muted}>{t('plan.empty')}</div>
                  ) : planViewMode === 'kanban' ? (
                    <div className={css.kanbanGrid} data-testid="cloud-plan-kanban">
                      {CLOUD_PLAN_STATUSES.map((status) => {
                        const columnItems = overview.plan.items.filter(item => item.status === status)
                        return (
                          <div key={status} className={css.kanbanColumn} data-testid={`cloud-kanban-col-${status}`}>
                            <div className={css.kanbanHeader}>
                              <span>{cloudPlanStatusLabel(status, t)}</span>
                              <span className={css.badge}>{columnItems.length}</span>
                            </div>
                            {columnItems.map(item => renderPlanCard(item, true))}
                          </div>
                        )
                      })}
                    </div>
                  ) : (
                    <div className={css.list}>
                      {overview.plan.items.map(item => renderPlanCard(item, false))}
                    </div>
                  )}
                </section>
              )}

              {activeView === 'tasks' && (
                <>
                  <section className={css.section} data-testid="cloud-view-tasks">
                    <div className={css.sectionHeader}>
                      <h3 className={css.sectionTitle}>{t('cloud.assignmentsHeading')}</h3>
                      <button
                        type="button"
                        className={css.btn}
                        data-testid="cloud-tasks-refresh"
                        disabled={locked}
                        onClick={() => {
                          void loadOverview(projectCode, activeScopeKey, activeTenantId, undefined, { quiet: true })
                        }}
                      >
                        {t('cloud.assignmentRefresh')}
                      </button>
                    </div>
                    {activeUncertainAssignments.length > 0 && (
                      <div className={css.noticeWarn} role="status" data-testid="cloud-assignment-uncertain-notice">
                        <span>{t('cloud.assignmentUncertainNotice')}</span>
                      </div>
                    )}
                    {visibleAssignments.length === 0 ? (
                      <div className={css.muted}>{t('cloud.assignmentsEmpty')}</div>
                    ) : (
                      <div className={css.list}>
                        {visibleAssignments.map((item) => {
                          const linkedCard = item.planItemId !== null ? planItemsById.get(item.planItemId) : undefined
                          const active = isActiveCloudAssignmentStatus(item.status)
                          return (
                            <div
                              key={item.assignmentId}
                              className={css.listItem}
                              data-testid={`cloud-assignment-card-${item.assignmentId}`}
                            >
                              <div>
                                <div>{item.targetName} · {item.prompt}</div>
                                <div className={css.muted}>
                                  {t('cloud.assignmentPinnedRev', { rev: item.pinnedRevisionId })}
                                  {' · '}
                                  {t('cloud.assignmentSeats', { count: item.pinnedSeats.length })}
                                  {linkedCard !== undefined && (
                                    <>
                                      {' · '}
                                      {t('cloud.assignmentCardLinked', { title: linkedCard.title })}
                                    </>
                                  )}
                                </div>
                                {active && (
                                  <div className={css.muted} data-testid={`cloud-assignment-running-hint-${item.assignmentId}`}>
                                    {t('cloud.assignmentRunningHint')}
                                  </div>
                                )}
                                {item.executedTools !== undefined && item.executedTools.length > 0 && (
                                  <div className={css.muted}>
                                    {t('cloud.assignmentTools', { tools: item.executedTools.join(', ') })}
                                  </div>
                                )}
                                {item.resultSummary !== null && <div>{item.resultSummary}</div>}
                                {item.errorMessage !== null && <div className={css.muted}>{item.errorMessage}</div>}
                              </div>
                              <div className={css.row}>
                                <span className={css.badge}>{cloudAssignmentStatusLabel(item.status, t)}</span>
                                {active && (
                                  <button
                                    type="button"
                                    className={css.btn}
                                    data-testid={`cloud-assignment-cancel-${item.assignmentId}`}
                                    disabled={locked}
                                    onClick={() => { void handleCancelAssignment(item) }}
                                  >
                                    {t('cloud.assignmentCancel')}
                                  </button>
                                )}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </section>
                  {boundLocalWsId.length > 0
                    && boundLocalPrivateSessions.length > 0
                    && ops.transitionSessionToCollaboration !== undefined && (
                    <section className={css.section} data-testid="cloud-bound-local-sessions">
                      <div className={css.sectionHeader}>
                        <h3 className={css.sectionTitle}>{t('cloud.boundLocalSessionsHeading')}</h3>
                      </div>
                      <div className={css.list}>
                        {boundLocalPrivateSessions.map((session) => {
                          const credStatus = boundLocalOverview?.sessionCredentialStatuses?.[session.sessionId]
                          const isCollabRestricted = credStatus?.transitionedToCollaboration === true
                          return (
                            <div key={session.sessionId} className={css.listItem}>
                              <div>
                                <div>{session.title}</div>
                                <div className={css.row}>
                                  <span className={clsx(css.badge, css.badgePrivate)}>{t('tasks.privateBadge')}</span>
                                  {isCollabRestricted && (
                                    <span
                                      className={clsx(css.badge, css.badgePrivate)}
                                      data-testid={`cloud-local-session-restricted-${session.sessionId}`}
                                    >
                                      {t('tasks.collaborativeRestrictedBadge')}
                                    </span>
                                  )}
                                </div>
                              </div>
                              <div className={css.row}>
                                {!isCollabRestricted && (
                                  <button
                                    type="button"
                                    className={css.btn}
                                    data-testid={`cloud-session-enter-collaboration-${session.sessionId}`}
                                    disabled={locked}
                                    onClick={() => { void handleTransitionBoundLocalSession(session.sessionId) }}
                                  >
                                    {t('cloud.enterCloudCollaboration')}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className={css.btn}
                                  onClick={() => { onOpenSession(session.sessionId) }}
                                >
                                  {t('tasks.openSession')}
                                </button>
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    </section>
                  )}
                </>
              )}

              {activeView === 'assets' && (
                <>
                  <section className={css.section} data-testid="cloud-view-assets">
                    <div className={css.sectionHeader}>
                      <h3 className={css.sectionTitle}>{t('cloud.assetsVaultHeading')}</h3>
                    </div>
                    <div className={css.muted} data-testid="cloud-asset-upload-hint">
                      {t('cloud.assetUploadHint')}
                    </div>
                    <div className={css.muted} data-testid="cloud-asset-vault-visibility-note">
                      {t('cloud.assetVaultVisibilityNote', { project: overview.summary.projectCode })}
                    </div>
                    <div className={css.assetUploadForm}>
                      <div className={css.row}>
                        <input
                          className={css.input}
                          data-testid="cloud-asset-path-input"
                          placeholder={t('cloud.assetPathPlaceholder')}
                          value={currentDraft.uploadPath}
                          disabled={locked || readingLocalFile !== null}
                          onChange={(e) => {
                            const nextVal = e.target.value
                            updateCurrentDraft(prev => ({ ...prev, uploadPath: nextVal }))
                          }}
                        />
                        <input
                          ref={fileInputRef}
                          type="file"
                          accept={VAULT_ASSET_FILE_ACCEPT}
                          hidden
                          data-testid="cloud-asset-file-input"
                          aria-label={t('cloud.assetChooseFile')}
                          disabled={locked || readingLocalFile !== null}
                          onChange={(e) => { void handleSelectLocalFile(e) }}
                        />
                        <button
                          type="button"
                          className={css.btn}
                          data-testid="cloud-asset-file-trigger"
                          disabled={locked || readingLocalFile !== null}
                          onClick={() => { fileInputRef.current?.click() }}
                        >
                          {t('cloud.assetChooseFile')}
                        </button>
                        {(activeSelectedFile !== null || activeSelectedContinuation !== null || readingLocalFile !== null) && (
                          <button
                            type="button"
                            className={css.btn}
                            data-testid="cloud-asset-file-clear"
                            disabled={locked}
                            onClick={handleClearSelectedFile}
                          >
                            {t('cloud.assetClearSelection')}
                          </button>
                        )}
                      </div>

                      {activeDownloadedContinuations.length > 0 && (
                        <div className={css.row} data-testid="cloud-asset-continuation-bar">
                          <select
                            className={css.select}
                            data-testid="cloud-asset-continuation-select"
                            aria-label={t('cloud.assetContinuationLabel')}
                            value={activeSelectedContinuation?.continuation.localPath ?? ''}
                            disabled={locked || readingLocalFile !== null}
                            onChange={(e) => { handleSelectRecordedContinuation(e.target.value) }}
                          >
                            <option value="">{t('cloud.assetContinuationPlaceholder')}</option>
                            {activeDownloadedContinuations.map(item => (
                              <option key={item.localPath} value={item.localPath}>
                                {formatContinuationOptionLabel(item, t)}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            className={css.btn}
                            data-testid="cloud-asset-continuation-refresh"
                            disabled={locked || readingLocalFile !== null}
                            onClick={() => { void loadDownloadedContinuations(activeScopeKey, activeVisitSeq) }}
                          >
                            {t('cloud.assetContinuationRefresh')}
                          </button>
                        </div>
                      )}

                      {readingLocalFile !== null && (
                        <div className={css.muted} data-testid="cloud-asset-reading-status">
                          {t('cloud.assetReadingFile', { name: readingLocalFile.fileName })}
                        </div>
                      )}

                      {activeSelectedContinuation !== null ? (
                        <div
                          className={css.assetFileCard}
                          data-testid="cloud-asset-selected-continuation"
                          data-local-path={activeSelectedContinuation.continuation.localPath}
                          data-sha256={activeSelectedContinuation.continuation.currentDigest ?? ''}
                          data-source-audience={activeSelectedContinuation.continuation.sourceAudienceScope}
                          data-live-state={activeSelectedContinuation.continuation.liveState}
                        >
                          <div className={css.assetFileHeader}>
                            <div>
                              {t('cloud.assetContinuationMeta', {
                                path: activeSelectedContinuation.continuation.localPath,
                              })}
                            </div>
                            <div className={css.row}>
                              <span className={css.badge}>
                                {localizeAudienceScope(activeSelectedContinuation.continuation.sourceAudienceScope, t)}
                              </span>
                              <span
                                className={clsx(
                                  css.badge,
                                  activeSelectedContinuation.continuation.liveState === 'modified' && css.badgePrivate,
                                )}
                              >
                                {localizeContinuationState(activeSelectedContinuation.continuation.liveState, t)}
                              </span>
                            </div>
                          </div>
                          <div className={css.muted}>
                            {t('cloud.assetContinuationOrigin', {
                              project: activeSelectedContinuation.continuation.originProjectCode,
                              relPath: activeSelectedContinuation.continuation.originRelativePath,
                              audience: localizeAudienceScope(activeSelectedContinuation.continuation.sourceAudienceScope, t),
                            })}
                          </div>
                          {activeSelectedContinuation.continuation.currentDigest !== null
                            && activeSelectedContinuation.continuation.currentByteLength !== null && (
                            <div className={css.muted}>
                              {t('cloud.assetSelectedFileMeta', {
                                name: activeSelectedContinuation.continuation.fileName,
                                size: formatByteSize(activeSelectedContinuation.continuation.currentByteLength),
                                digest: activeSelectedContinuation.continuation.currentDigest.slice(0, 12),
                              })}
                            </div>
                          )}
                          <div className={css.muted} data-testid="cloud-asset-target-project">
                            {t('cloud.assetTargetProject', {
                              org: overview.summary.organizationName,
                              project: overview.summary.projectCode,
                            })}
                          </div>
                          {matchingExistingVaultAsset !== undefined && (
                            <div className={css.muted} data-testid="cloud-asset-updating-version">
                              {t('cloud.assetUpdatingVersion', {
                                version: matchingExistingVaultAsset.currentVersion,
                                digest: matchingExistingVaultAsset.currentDigest.slice(0, 12),
                              })}
                            </div>
                          )}
                          {!continuationIsUploadable ? (
                            <div className={css.noticeWarn} data-testid="cloud-asset-continuation-unavailable">
                              {t('cloud.assetContinuationUnavailable', {
                                state: localizeContinuationState(activeSelectedContinuation.continuation.liveState, t),
                              })}
                            </div>
                          ) : (
                            <>
                              <div className={css.row}>
                                <span className={css.muted}>{t('cloud.assetContinuationAudienceLabel')}</span>
                                <select
                                  className={css.select}
                                  data-testid="cloud-asset-continuation-audience-select"
                                  aria-label={t('cloud.assetContinuationAudienceLabel')}
                                  value={activeSelectedContinuation.destinationAudienceScope}
                                  disabled={locked}
                                  onChange={(e) => {
                                    const nextAudience = e.target.value as CloudAudienceScope
                                    setPendingContinuationSelection((prev) => {
                                      if (prev === null || prev.scopeKey !== activeScopeKey || prev.visitSeq !== activeVisitSeq) {
                                        return prev
                                      }
                                      const originCode = prev.continuation.originProjectCode
                                      const originApprovals = originCode === projectCode
                                        ? overview.disclosureApprovals
                                        : activeSourceApprovalsByProject?.[originCode]
                                      const combinedApprovals = [
                                        ...(overview.disclosureApprovals ?? []),
                                        ...(originCode !== projectCode ? (originApprovals ?? []) : []),
                                      ]
                                      const nextRequiresRelease = AUDIENCE_SCOPE_RANK[nextAudience]
                                        > AUDIENCE_SCOPE_RANK[prev.continuation.sourceAudienceScope]
                                        || (originCode !== projectCode && prev.continuation.sourceAudienceScope !== 'organization_wide')
                                      const nextRenewedApprovalId = refreshApprovalIdForScope(
                                        prev.renewedApprovalId,
                                        combinedApprovals,
                                        prev.continuation.currentDigest,
                                        nextAudience,
                                        undefined,
                                        projectCode,
                                        prev.continuation.liveState === 'modified',
                                      )
                                      const nextExplicitReleaseApprovalId = refreshApprovalIdForScope(
                                        prev.explicitReleaseApprovalId,
                                        originApprovals,
                                        prev.continuation.currentDigest,
                                        nextAudience,
                                        originCode,
                                        projectCode,
                                        nextRequiresRelease,
                                      )
                                      return {
                                        ...prev,
                                        destinationAudienceScope: nextAudience,
                                        renewedApprovalId: nextRenewedApprovalId,
                                        explicitReleaseApprovalId: nextExplicitReleaseApprovalId,
                                      }
                                    })
                                  }}
                                >
                                  <option value="narrow">{t('cloud.handoffAudienceNarrow')}</option>
                                  <option value="project_members">{t('cloud.handoffAudienceProject')}</option>
                                  <option value="organization_wide">{t('cloud.handoffAudienceOrg')}</option>
                                </select>
                              </div>
                              <div className={css.muted} data-testid="cloud-asset-continuation-audience-hint">
                                {t('cloud.assetContinuationAudienceHint', {
                                  project: overview.summary.projectCode,
                                })}
                              </div>
                              <label className={css.checkboxLabel}>
                                <input
                                  type="checkbox"
                                  data-testid="cloud-asset-continuation-consent"
                                  checked={continuationConsentIsCurrent}
                                  disabled={locked}
                                  onChange={(e) => {
                                    const checked = e.target.checked
                                    setPendingContinuationSelection(prev => (
                                      prev !== null && prev.scopeKey === activeScopeKey && prev.visitSeq === activeVisitSeq
                                        ? {
                                          ...prev,
                                          consentConfirmed: checked,
                                          consentedAudienceScope: checked ? prev.destinationAudienceScope : null,
                                        }
                                        : prev
                                    ))
                                  }}
                                />
                                <span>
                                  {continuationCrossesProject
                                    ? t('cloud.assetContinuationCrossProjectConsentLabel', {
                                      sourceProject: activeSelectedContinuation.continuation.originProjectCode,
                                      org: overview.summary.organizationName,
                                      project: overview.summary.projectCode,
                                      audience: localizeAudienceScope(activeSelectedContinuation.destinationAudienceScope, t),
                                    })
                                    : t('cloud.assetContinuationConsentLabel', {
                                      org: overview.summary.organizationName,
                                      project: overview.summary.projectCode,
                                      audience: localizeAudienceScope(activeSelectedContinuation.destinationAudienceScope, t),
                                    })}
                                </span>
                              </label>
                              {activeSelectedContinuation.continuation.liveState === 'modified' && (
                                <>
                                  <div className={css.row}>
                                    <input
                                      className={css.input}
                                      data-testid="cloud-asset-renewed-approval-input"
                                      placeholder={t('cloud.assetRenewedApprovalPlaceholder')}
                                      value={activeSelectedContinuation.renewedApprovalId}
                                      disabled={locked}
                                      onChange={(e) => {
                                        const nextVal = e.target.value
                                        setPendingContinuationSelection(prev => (
                                          prev !== null && prev.scopeKey === activeScopeKey && prev.visitSeq === activeVisitSeq
                                            ? { ...prev, renewedApprovalId: nextVal }
                                            : prev
                                        ))
                                      }}
                                    />
                                    {cloudOps.requestDisclosureReview !== undefined && (
                                      <button
                                        type="button"
                                        className={css.btn}
                                        data-testid="cloud-asset-fill-disclosure-btn"
                                        disabled={locked}
                                        onClick={() => {
                                          const digest = activeSelectedContinuation.continuation.currentDigest
                                          if (digest === null) return
                                          updateCurrentDraft(prev => ({
                                            ...prev,
                                            disclosureDigest: digest,
                                            disclosureAudience: activeSelectedContinuation.destinationAudienceScope,
                                            disclosureSourceProject: activeSelectedContinuation.continuation.originProjectCode,
                                            disclosureDestProject: projectCode,
                                          }))
                                        }}
                                      >
                                        {t('cloud.assetFillDisclosureReviewBtn')}
                                      </button>
                                    )}
                                  </div>
                                  {continuationNeedsRenewedApproval && (
                                    <div className={css.noticeWarn} data-testid="cloud-asset-renewed-approval-warn">
                                      {t('cloud.assetRenewedApprovalMissing')}
                                    </div>
                                  )}
                                </>
                              )}
                              {continuationRequiresExplicitRelease && (
                                <>
                                  <div className={css.row}>
                                    <input
                                      className={css.input}
                                      data-testid="cloud-asset-explicit-release-input"
                                      placeholder={continuationCrossesProject
                                        ? t('cloud.assetExplicitReleaseCrossProjectPlaceholder', {
                                          sourceProject: activeSelectedContinuation.continuation.originProjectCode,
                                        })
                                        : t('cloud.assetExplicitReleasePlaceholder')}
                                      value={activeSelectedContinuation.explicitReleaseApprovalId}
                                      disabled={locked}
                                      onChange={(e) => {
                                        const nextVal = e.target.value
                                        setPendingContinuationSelection(prev => (
                                          prev !== null && prev.scopeKey === activeScopeKey && prev.visitSeq === activeVisitSeq
                                            ? { ...prev, explicitReleaseApprovalId: nextVal }
                                            : prev
                                        ))
                                      }}
                                    />
                                    {cloudOps.requestDisclosureReview !== undefined
                                      && activeSelectedContinuation.continuation.liveState !== 'modified' && (
                                      <button
                                        type="button"
                                        className={css.btn}
                                        data-testid="cloud-asset-fill-disclosure-btn"
                                        disabled={locked}
                                        onClick={() => {
                                          const digest = activeSelectedContinuation.continuation.currentDigest
                                          if (digest === null) return
                                          updateCurrentDraft(prev => ({
                                            ...prev,
                                            disclosureDigest: digest,
                                            disclosureAudience: activeSelectedContinuation.destinationAudienceScope,
                                            disclosureSourceProject: activeSelectedContinuation.continuation.originProjectCode,
                                            disclosureDestProject: projectCode,
                                          }))
                                        }}
                                      >
                                        {t('cloud.assetFillDisclosureReviewBtn')}
                                      </button>
                                    )}
                                  </div>
                                  {continuationNeedsExplicitRelease && (
                                    <div className={css.noticeWarn} data-testid="cloud-asset-explicit-release-warn">
                                      {continuationCrossesProject
                                        ? t('cloud.assetContinuationCrossProjectReleaseMissing', {
                                          sourceProject: activeSelectedContinuation.continuation.originProjectCode,
                                          destProject: projectCode,
                                          source: localizeAudienceScope(activeSelectedContinuation.continuation.sourceAudienceScope, t),
                                          dest: localizeAudienceScope(activeSelectedContinuation.destinationAudienceScope, t),
                                        })
                                        : t('cloud.assetContinuationReleaseMissing', {
                                          source: localizeAudienceScope(activeSelectedContinuation.continuation.sourceAudienceScope, t),
                                          dest: localizeAudienceScope(activeSelectedContinuation.destinationAudienceScope, t),
                                        })}
                                    </div>
                                  )}
                                </>
                              )}
                            </>
                          )}
                        </div>
                      ) : activeSelectedFile !== null ? (
                        <div
                          className={css.assetFileCard}
                          data-testid="cloud-asset-selected-file"
                          data-sha256={activeSelectedFile.sha256}
                          data-byte-length={String(activeSelectedFile.byteLength)}
                        >
                          <div className={css.assetFileHeader}>
                            <div>
                              {t('cloud.assetSelectedFileMeta', {
                                name: activeSelectedFile.fileName,
                                size: formatByteSize(activeSelectedFile.byteLength),
                                digest: activeSelectedFile.sha256.slice(0, 12),
                              })}
                            </div>
                            <span className={css.badge}>{activeSelectedFile.contentType}</span>
                          </div>
                          <div className={css.muted} data-testid="cloud-asset-target-project">
                            {t('cloud.assetTargetProject', {
                              org: overview.summary.organizationName,
                              project: overview.summary.projectCode,
                            })}
                          </div>
                          {matchingExistingVaultAsset !== undefined && (
                            <div className={css.muted} data-testid="cloud-asset-updating-version">
                              {t('cloud.assetUpdatingVersion', {
                                version: matchingExistingVaultAsset.currentVersion,
                                digest: matchingExistingVaultAsset.currentDigest.slice(0, 12),
                              })}
                            </div>
                          )}
                          {ambiguousSelectedFileMatches.length > 0 && (
                            <div className={css.noticeWarn} data-testid="cloud-asset-ambiguous-file-warn">
                              {t('cloud.assetAmbiguousFileWarn', {
                                name: activeSelectedFile.fileName,
                                count: ambiguousSelectedFileMatches.length,
                              })}
                            </div>
                          )}
                          {restrictedDigestSelectedFileMatches.length > 0 && (
                            <div className={css.noticeWarn} data-testid="cloud-asset-narrow-digest-warn">
                              {crossProjectDigestSelectedFileMatch !== undefined
                                ? t('cloud.assetCrossProjectDigestWarn', {
                                  sourceProject: crossProjectDigestSelectedFileMatch.originProjectCode,
                                  source: localizeAudienceScope(crossProjectDigestSelectedFileMatch.sourceAudienceScope, t),
                                })
                                : t('cloud.assetNarrowDigestWarn')}
                            </div>
                          )}
                          <label className={css.checkboxLabel}>
                            <input
                              type="checkbox"
                              data-testid="cloud-asset-file-consent"
                              checked={activeSelectedFile.consentConfirmed}
                              disabled={locked}
                              onChange={(e) => {
                                const checked = e.target.checked
                                setPendingFileSelection(prev => (
                                  prev !== null && prev.scopeKey === activeScopeKey && prev.visitSeq === activeVisitSeq
                                    ? { ...prev, consentConfirmed: checked }
                                    : prev
                                ))
                              }}
                            />
                            <span>
                              {t('cloud.assetConsentFileLabel', {
                                org: overview.summary.organizationName,
                                project: overview.summary.projectCode,
                              })}
                            </span>
                          </label>
                          <label className={css.checkboxLabel}>
                            <input
                              type="checkbox"
                              data-testid="cloud-asset-local-edited-checkbox"
                              checked={activeSelectedFile.isLocallyEdited}
                              disabled={locked}
                              onChange={(e) => {
                                const checked = e.target.checked
                                setPendingFileSelection(prev => (
                                  prev !== null && prev.scopeKey === activeScopeKey && prev.visitSeq === activeVisitSeq
                                    ? { ...prev, isLocallyEdited: checked }
                                    : prev
                                ))
                              }}
                            />
                            <span>{t('cloud.assetLocalEditedLabel')}</span>
                          </label>
                          {activeSelectedFile.isLocallyEdited && (
                            <>
                              <div className={css.row}>
                                <input
                                  className={css.input}
                                  data-testid="cloud-asset-renewed-approval-input"
                                  placeholder={t('cloud.assetRenewedApprovalPlaceholder')}
                                  value={activeSelectedFile.renewedApprovalId}
                                  disabled={locked}
                                  onChange={(e) => {
                                    const nextVal = e.target.value
                                    setPendingFileSelection(prev => (
                                      prev !== null && prev.scopeKey === activeScopeKey && prev.visitSeq === activeVisitSeq
                                        ? { ...prev, renewedApprovalId: nextVal }
                                        : prev
                                    ))
                                  }}
                                />
                                {cloudOps.requestDisclosureReview !== undefined && (
                                  <button
                                    type="button"
                                    className={css.btn}
                                    data-testid="cloud-asset-fill-disclosure-btn"
                                    disabled={locked}
                                    onClick={() => {
                                      updateCurrentDraft(prev => ({
                                        ...prev,
                                        disclosureDigest: activeSelectedFile.sha256,
                                      }))
                                    }}
                                  >
                                    {t('cloud.assetFillDisclosureReviewBtn')}
                                  </button>
                                )}
                              </div>
                              {activeSelectedFile.renewedApprovalId.trim().length === 0 && (
                                <div className={css.noticeWarn} data-testid="cloud-asset-renewed-approval-warn">
                                  {t('cloud.assetRenewedApprovalMissing')}
                                </div>
                              )}
                            </>
                          )}
                        </div>
                      ) : (
                        <>
                          <textarea
                            className={clsx(css.textarea, css.assetTextarea)}
                            rows={5}
                            data-testid="cloud-asset-content-textarea"
                            placeholder={t('cloud.assetContentPlaceholder')}
                            value={currentDraft.uploadContent}
                            disabled={locked || readingLocalFile !== null}
                            onChange={(e) => {
                              const nextVal = e.target.value
                              updateCurrentDraft(prev => ({ ...prev, uploadContent: nextVal }))
                            }}
                          />
                          {currentDraft.uploadContent.length > 0 && (
                            <>
                              <div className={css.muted} data-testid="cloud-asset-target-project">
                                {t('cloud.assetTargetProject', {
                                  org: overview.summary.organizationName,
                                  project: overview.summary.projectCode,
                                })}
                                {matchingExistingVaultAsset !== undefined && (
                                  <>
                                    {' · '}
                                    {t('cloud.assetUpdatingVersion', {
                                      version: matchingExistingVaultAsset.currentVersion,
                                      digest: matchingExistingVaultAsset.currentDigest.slice(0, 12),
                                    })}
                                  </>
                                )}
                              </div>
                              <label className={css.checkboxLabel}>
                                <input
                                  type="checkbox"
                                  data-testid="cloud-asset-local-edited-checkbox"
                                  checked={activeTextDisclosure?.isLocallyEdited === true}
                                  disabled={locked}
                                  onChange={(e) => {
                                    const checked = e.target.checked
                                    setTextDisclosureState((prev) => {
                                      const sameVisit = prev !== null
                                        && prev.scopeKey === activeScopeKey
                                        && prev.visitSeq === activeVisitSeq
                                      return {
                                        scopeKey: activeScopeKey,
                                        visitSeq: activeVisitSeq,
                                        isLocallyEdited: checked,
                                        renewedApprovalId: sameVisit ? prev.renewedApprovalId : '',
                                      }
                                    })
                                  }}
                                />
                                <span>{t('cloud.assetLocalEditedLabel')}</span>
                              </label>
                              {activeTextDisclosure?.isLocallyEdited === true && (
                                <>
                                  <div className={css.row}>
                                    <input
                                      className={css.input}
                                      data-testid="cloud-asset-renewed-approval-input"
                                      placeholder={t('cloud.assetRenewedApprovalPlaceholder')}
                                      value={activeTextDisclosure.renewedApprovalId}
                                      disabled={locked}
                                      onChange={(e) => {
                                        const nextVal = e.target.value
                                        setTextDisclosureState(prev => ({
                                          scopeKey: activeScopeKey,
                                          visitSeq: activeVisitSeq,
                                          isLocallyEdited: prev?.isLocallyEdited ?? true,
                                          renewedApprovalId: nextVal,
                                        }))
                                      }}
                                    />
                                    {cloudOps.requestDisclosureReview !== undefined && (
                                      <button
                                        type="button"
                                        className={css.btn}
                                        data-testid="cloud-asset-fill-disclosure-btn"
                                        disabled={locked}
                                        onClick={() => { void handleFillTextDisclosureDigest() }}
                                      >
                                        {t('cloud.assetFillDisclosureReviewBtn')}
                                      </button>
                                    )}
                                  </div>
                                  {activeTextDisclosure.renewedApprovalId.trim().length === 0 && (
                                    <div className={css.noticeWarn} data-testid="cloud-asset-renewed-approval-warn">
                                      {t('cloud.assetRenewedApprovalMissing')}
                                    </div>
                                  )}
                                </>
                              )}
                            </>
                          )}
                        </>
                      )}

                      <div className={css.row}>
                        <button
                          type="button"
                          className={clsx(css.btn, css.btnPrimary)}
                          data-testid="cloud-asset-upload-btn"
                          disabled={uploadAssetDisabled}
                          onClick={() => { void handleUploadAsset() }}
                        >
                          {t('cloud.assetUpload')}
                        </button>
                      </div>
                    </div>
                    {activeVaultAssets.length === 0 ? (
                      <div className={css.muted}>{t('cloud.assetsVaultEmpty')}</div>
                    ) : (
                      <div className={css.list}>
                        {activeVaultAssets.map(asset => (
                          <div key={asset.relativePath} className={css.listItem}>
                            <div>
                              <div>{asset.relativePath}</div>
                              <div className={css.muted}>
                                {t('cloud.assetVersion', { version: asset.currentVersion, bytes: asset.byteLength })}
                                {' · '}
                                {asset.currentDigest.slice(0, 12)}
                              </div>
                            </div>
                            <div className={css.row}>
                              {asset.sourceAudienceScope !== undefined && (
                                <span className={css.badge} data-testid={`cloud-asset-scope-badge-${asset.relativePath}`}>
                                  {localizeAudienceScope(asset.sourceAudienceScope, t)}
                                </span>
                              )}
                              {asset.kbRawRelPath !== null && (
                                <span className={css.badge}>{t('cloud.assetKbIndexed')}</span>
                              )}
                              <button
                                type="button"
                                className={css.btn}
                                disabled={locked}
                                onClick={() => { void handleDownloadAsset(asset.relativePath, asset.currentDigest) }}
                              >
                                {t('cloud.assetDownload')}
                              </button>
                              <button
                                type="button"
                                className={css.btn}
                                disabled={locked}
                                onClick={() => { void handleRemoveAsset(asset.relativePath) }}
                              >
                                {t('cloud.assetRemove')}
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>

                  <section className={css.section} data-testid="cloud-kb-search">
                    <div className={css.sectionHeader}>
                      <h3 className={css.sectionTitle}>{t('cloud.kbHeading')}</h3>
                    </div>
                    <div className={css.row}>
                      <input
                        className={css.input}
                        placeholder={t('cloud.kbQueryPlaceholder')}
                        value={currentDraft.kbQuery}
                        disabled={locked}
                        onChange={(e) => {
                          const nextVal = e.target.value
                          updateCurrentDraft(prev => ({ ...prev, kbQuery: nextVal }))
                        }}
                      />
                      <select
                        className={css.select}
                        aria-label={t('cloud.kbHeading')}
                        value={currentDraft.kbLayer}
                        disabled={locked}
                        onChange={(e) => {
                          const nextLayer = e.target.value as 'raw' | 'all'
                          updateCurrentDraft(prev => ({ ...prev, kbLayer: nextLayer }))
                        }}
                      >
                        <option value="raw">{t('cloud.kbLayerRaw')}</option>
                        <option value="all">{t('cloud.kbLayerAll')}</option>
                      </select>
                      <button
                        type="button"
                        className={css.btn}
                        disabled={locked || !currentDraft.kbQuery.trim()}
                        onClick={() => { void handleKbSearch() }}
                      >
                        {t('cloud.kbSearch')}
                      </button>
                    </div>
                    {kbResult !== null && (
                      <div className={css.list}>
                        <div className={css.muted}>
                          {t('cloud.kbDeniedStats', {
                            unverified: kbResult.deniedUnverifiedCount,
                            removed: kbResult.deniedRemovedOrUnauthorizedCount,
                          })}
                        </div>
                        {kbResult.hits.length === 0 ? (
                          <div className={css.muted}>{t('cloud.kbEmpty')}</div>
                        ) : (
                          kbResult.hits.map((hit) => {
                            const isCited = hit.sourceDigest !== null && selectedCitations.some(
                              c => c.sourcePath === hit.path && c.sourceDigest === hit.sourceDigest,
                            )
                            return (
                              <div key={hit.passageId} className={css.listItem}>
                                <div>
                                  <div>{hit.path}</div>
                                  <div className={css.muted}>{hit.text}</div>
                                </div>
                                <div className={css.row}>
                                  <span className={css.badge}>{cloudKbHitLayerLabel(hit.layer, t)}</span>
                                  <button
                                    type="button"
                                    className={css.btn}
                                    data-testid={`kb-read-${hit.passageId}`}
                                    disabled={locked}
                                    onClick={() => { void handleKbRead(hit.passageId, hit.path) }}
                                  >
                                    {t('cloud.kbReadSource')}
                                  </button>
                                  {hit.sourceDigest !== null && (
                                    <button
                                      type="button"
                                      className={clsx(css.btn, isCited && css.btnPrimary)}
                                      data-testid={`kb-cite-${hit.passageId}`}
                                      disabled={locked}
                                      onClick={() => {
                                        toggleCitationSelection({
                                          sourcePath: hit.path,
                                          sourceDigest: hit.sourceDigest as string,
                                          excerpt: hit.text.slice(0, 500),
                                        })
                                      }}
                                    >
                                      {isCited ? t('cloud.kbCitedForHandoff') : t('cloud.kbCiteForHandoff')}
                                    </button>
                                  )}
                                </div>
                              </div>
                            )
                          })
                        )}
                      </div>
                    )}
                    {kbReadView !== null && (
                      <div className={css.noticeWarn} data-testid="cloud-kb-read-view">
                        <div>
                          <div>{t('cloud.kbVerifiedSourceHeading', { path: kbReadView.path })}</div>
                          <div className={css.muted}>{kbReadView.text}</div>
                        </div>
                      </div>
                    )}
                  </section>

                  <section className={css.section} data-testid="cloud-handoff-section">
                    <div className={css.sectionHeader}>
                      <h3 className={css.sectionTitle}>{t('cloud.handoffHeading')}</h3>
                    </div>
                    {activeVaultAssets.length > 0 && (
                      <div className={css.list}>
                        <div className={css.muted}>{t('cloud.handoffSelectDeliverables')}</div>
                        {activeVaultAssets.map(asset => (
                          <label key={asset.relativePath} className={css.row}>
                            <input
                              type="checkbox"
                              data-testid={`handoff-deliverable-${asset.relativePath}`}
                              checked={selectedDeliverablePaths.includes(asset.relativePath)}
                              disabled={locked}
                              onChange={() => { toggleDeliverableSelection(asset.relativePath) }}
                            />
                            <span>{asset.relativePath}</span>
                          </label>
                        ))}
                      </div>
                    )}
                    {selectedCitations.length > 0 && (
                      <div className={css.muted} data-testid="cloud-handoff-citations-count">
                        {t('cloud.handoffCitationsSelected', { count: selectedCitations.length })}
                      </div>
                    )}
                    <div className={css.row}>
                      <select
                        className={css.select}
                        aria-label={t('cloud.handoffDestProject')}
                        value={effectiveHandoffDestProject}
                        disabled={locked}
                        onChange={(e) => {
                          const nextDest = e.target.value
                          invalidateHandoffPreview()
                          updateCurrentDraft(prev => ({ ...prev, handoffDestProject: nextDest }))
                        }}
                      >
                        {joinedProjects.map(p => (
                          <option key={`${p.tenantId}:${p.projectCode}`} value={p.projectCode}>{p.projectCode}</option>
                        ))}
                      </select>
                      <select
                        className={css.select}
                        aria-label={t('cloud.handoffAudience')}
                        value={currentDraft.handoffAudience}
                        disabled={locked}
                        onChange={(e) => {
                          const nextAudience = e.target.value as CloudAudienceScope
                          invalidateHandoffPreview()
                          updateCurrentDraft(prev => ({ ...prev, handoffAudience: nextAudience }))
                        }}
                      >
                        <option value="project_members">{t('cloud.handoffAudienceProject')}</option>
                        <option value="organization_wide">{t('cloud.handoffAudienceOrg')}</option>
                        <option value="narrow">{t('cloud.handoffAudienceNarrow')}</option>
                      </select>
                      <input
                        className={css.input}
                        placeholder={t('cloud.handoffSummaryPlaceholder')}
                        value={currentDraft.handoffSummary}
                        disabled={locked}
                        onChange={(e) => {
                          const nextSummary = e.target.value
                          invalidateHandoffPreview()
                          updateCurrentDraft(prev => ({ ...prev, handoffSummary: nextSummary }))
                        }}
                      />
                      <input
                        className={css.input}
                        data-testid="cloud-handoff-approval-id-input"
                        placeholder={t('cloud.handoffApprovalIdPlaceholder')}
                        value={currentDraft.handoffApprovalId}
                        disabled={locked}
                        onChange={(e) => {
                          const nextVal = e.target.value
                          invalidateHandoffPreview()
                          updateCurrentDraft(prev => ({ ...prev, handoffApprovalId: nextVal }))
                        }}
                      />
                      <button
                        type="button"
                        className={css.btn}
                        disabled={locked || !currentDraft.handoffSummary.trim()}
                        onClick={() => { void handlePreviewHandoff() }}
                      >
                        {t('cloud.handoffPreviewBtn')}
                      </button>
                    </div>
                    <div className={css.muted} data-testid="cloud-handoff-single-inbox-note">
                      {t('cloud.handoffSingleInboxHint')}
                    </div>
                    {handoffPreview !== null && (
                      <div className={css.noticeWarn} data-testid="cloud-handoff-preview">
                        <div>
                          <div>{handoffPreview.redactedSummary}</div>
                          <div className={css.muted}>
                            {t('cloud.handoffPreviewMeta', {
                              digest: handoffPreview.handoffDigest.slice(0, 12),
                              count: handoffPreview.redactionCount,
                            })}
                          </div>
                        </div>
                        <button
                          type="button"
                          className={clsx(css.btn, css.btnPrimary)}
                          disabled={locked}
                          onClick={() => { void handleConfirmHandoff() }}
                        >
                          {t('cloud.handoffConfirmBtn')}
                        </button>
                      </div>
                    )}
                    {visibleHandoffs.length > 0 && (
                      <div className={css.list}>
                        {visibleHandoffs.map(h => (
                          <div key={h.handoffId} className={css.listItem}>
                            <div>
                              <div>{h.summary}</div>
                              <div className={css.muted}>
                                {h.sourceProjectCode} → {h.destinationProjectCode} · {h.handoffDigest.slice(0, 12)}
                              </div>
                            </div>
                            <div className={css.row}>
                              <span className={css.badge}>{cloudHandoffStatusLabel(h.status, t)}</span>
                              {(h.status === 'delivered' || h.status === 'approved') && cloudOps.readHandoff !== undefined && (
                                <button
                                  type="button"
                                  className={css.btn}
                                  data-testid={`handoff-read-${h.handoffId}`}
                                  disabled={locked}
                                  onClick={() => { void handleReadHandoff(h.handoffId) }}
                                >
                                  {t('cloud.handoffReadBtn')}
                                </button>
                              )}
                              {canCancelHandoff(h) && (
                                <button
                                  type="button"
                                  className={css.btn}
                                  data-testid={`handoff-cancel-${h.handoffId}`}
                                  disabled={locked}
                                  onClick={() => { void handleCancelHandoff(h) }}
                                >
                                  {t('cloud.handoffCancel')}
                                </button>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                    {verifiedHandoffRead !== null && (
                      <div className={css.noticeWarn} data-testid="cloud-handoff-read-view">
                        <div>
                          <div>{t('cloud.handoffReadHeading', { id: verifiedHandoffRead.handoffId })}</div>
                          <div>{verifiedHandoffRead.summary}</div>
                          <div className={css.muted}>
                            {verifiedHandoffRead.sourceProjectCode} → {verifiedHandoffRead.destinationProjectCode}
                            {' · '}
                            {verifiedHandoffRead.handoffDigest.slice(0, 12)}
                          </div>
                        </div>
                      </div>
                    )}
                    {cloudOps.requestDisclosureReview !== undefined && (
                      <div className={css.list} data-testid="cloud-disclosure-review-section">
                        <div className={css.sectionHeader}>
                          <h4 className={css.sectionTitle}>{t('cloud.disclosureReviewHeading')}</h4>
                        </div>
                        {((currentDraft.disclosureSourceProject !== undefined && currentDraft.disclosureSourceProject !== projectCode)
                          || (currentDraft.disclosureDestProject !== undefined && currentDraft.disclosureDestProject !== projectCode)) && (
                          <div className={css.row} data-testid="cloud-disclosure-route-note">
                            <span className={css.muted}>
                              {t('cloud.disclosureRouteNote', {
                                sourceProject: currentDraft.disclosureSourceProject ?? projectCode,
                                destProject: currentDraft.disclosureDestProject ?? projectCode,
                              })}
                            </span>
                            <button
                              type="button"
                              className={css.btn}
                              data-testid="cloud-disclosure-route-reset"
                              disabled={locked}
                              onClick={() => {
                                updateCurrentDraft(prev => ({
                                  ...prev,
                                  disclosureSourceProject: undefined,
                                  disclosureDestProject: undefined,
                                }))
                              }}
                            >
                              {t('cloud.disclosureRouteResetBtn')}
                            </button>
                          </div>
                        )}
                        <div className={css.row}>
                          <input
                            className={css.input}
                            data-testid="cloud-disclosure-digest-input"
                            placeholder={t('cloud.disclosureDigestPlaceholder')}
                            value={currentDraft.disclosureDigest}
                            disabled={locked}
                            onChange={(e) => {
                              const nextVal = e.target.value
                              updateCurrentDraft(prev => ({ ...prev, disclosureDigest: nextVal }))
                            }}
                          />
                          <select
                            className={css.select}
                            aria-label={t('cloud.handoffAudience')}
                            data-testid="cloud-disclosure-audience-select"
                            value={currentDraft.disclosureAudience}
                            disabled={locked}
                            onChange={(e) => {
                              const nextVal = e.target.value as CloudAudienceScope
                              updateCurrentDraft(prev => ({ ...prev, disclosureAudience: nextVal }))
                            }}
                          >
                            <option value="project_members">{t('cloud.handoffAudienceProject')}</option>
                            <option value="organization_wide">{t('cloud.handoffAudienceOrg')}</option>
                            <option value="narrow">{t('cloud.handoffAudienceNarrow')}</option>
                          </select>
                          <input
                            className={css.input}
                            data-testid="cloud-disclosure-reason-input"
                            placeholder={t('cloud.disclosureReasonPlaceholder')}
                            value={currentDraft.disclosureReason}
                            disabled={locked}
                            onChange={(e) => {
                              const nextVal = e.target.value
                              updateCurrentDraft(prev => ({ ...prev, disclosureReason: nextVal }))
                            }}
                          />
                          <button
                            type="button"
                            className={css.btn}
                            data-testid="cloud-disclosure-request-btn"
                            disabled={locked || !currentDraft.disclosureDigest.trim()}
                            onClick={() => { void handleRequestDisclosureReview() }}
                          >
                            {t('cloud.disclosureRequestBtn')}
                          </button>
                        </div>
                        {(overview.disclosureApprovals ?? []).length > 0 && (
                          <div className={css.list} data-testid="cloud-disclosure-approvals-list">
                            {(overview.disclosureApprovals ?? []).map(appr => (
                              <div key={appr.approvalId} className={css.listItem} data-testid={`cloud-disclosure-item-${appr.approvalId}`}>
                                <div>
                                  <div>
                                    {appr.approvalId}
                                    {appr.destinationProjectCode !== undefined
                                      && appr.destinationProjectCode !== null
                                      && appr.destinationProjectCode !== appr.projectCode
                                      ? ` · ${appr.projectCode} → ${appr.destinationProjectCode}`
                                      : ''}
                                    {' · '}
                                    {appr.destinationAudienceScope}
                                  </div>
                                  <div className={css.muted}>
                                    {appr.sourcePath ?? appr.boundDigest.slice(0, 16)}
                                    {appr.approvedByMemberId !== null ? ` · ${appr.approvedByMemberId}` : ''}
                                  </div>
                                </div>
                                <div className={css.row}>
                                  <span className={css.badge}>{cloudDisclosureStatusLabel(appr.status, t)}</span>
                                  {appr.status === 'active' && (
                                    <button
                                      type="button"
                                      className={css.btn}
                                      data-testid={`cloud-disclosure-use-${appr.approvalId}`}
                                      disabled={locked}
                                      onClick={() => {
                                        invalidateHandoffPreview()
                                        updateCurrentDraft(prev => ({ ...prev, handoffApprovalId: appr.approvalId }))
                                      }}
                                    >
                                      {t('cloud.disclosureUseApprovalBtn')}
                                    </button>
                                  )}
                                  {appr.status === 'pending_review' && cloudOps.cancelDisclosureReview !== undefined && (
                                    <button
                                      type="button"
                                      className={css.btn}
                                      data-testid={`cloud-disclosure-cancel-${appr.approvalId}`}
                                      disabled={locked}
                                      onClick={() => { void handleCancelDisclosureReview(appr.approvalId) }}
                                    >
                                      {t('cloud.handoffCancel')}
                                    </button>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </section>
                </>
              )}
            </>
          )}
        </main>
        {railOpen && overview !== null && (
          <aside id="project-config-rail" className={css.rail} data-testid="cloud-config-rail">
            <div className={css.railHeader}>
              <h3 className={css.railTitle}>{t('cloud.railHeading')}</h3>
            </div>
            <div className={css.railTabs} role="tablist" aria-label={t('cloud.railHeading')}>
              <button
                type="button"
                role="tab"
                aria-selected={railTab === 'overview'}
                className={clsx(css.railTab, railTab === 'overview' && css.railTabActive)}
                data-testid="cloud-rail-tab-overview"
                onClick={() => { setRailTab('overview') }}
              >
                {t('cloud.railTabOverview')}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={railTab === 'schedules'}
                className={clsx(css.railTab, railTab === 'schedules' && css.railTabActive)}
                data-testid="cloud-rail-tab-schedules"
                onClick={() => { setRailTab('schedules') }}
              >
                {t('cloud.railTabSchedules')}
              </button>
            </div>
            {railTab === 'schedules' ? (
              <CloudProjectSchedulesRail
                projectCode={projectCode}
                isDesignatedManager={overview.summary.isDesignatedManager}
                schedulesOverview={overview.schedules}
                targets={overview.summary.targets}
                authorizedMembers={overview.summary.authorizedMembers}
                locked={locked}
                cloudOps={cloudOps}
                onRefresh={() => loadOverview(projectCode, activeScopeKey, activeTenantId, undefined, { quiet: true })}
                onNotice={(text) => { showToastNotice(activeScopeKey, text) }}
                nativeBroker={nativeScheduleBroker}
                t={t}
              />
            ) : (
              <div className={css.railBody}>
                <div className={css.section}>
                  <div className={css.muted}>{t('cloud.railOrgLabel')}</div>
                  <div>{overview.summary.organizationName} / {overview.summary.projectCode}</div>
                  <div className={css.muted}>{t('cloud.railRoleLabel')}</div>
                  <div>
                    <span className={css.badge}>
                      {overview.summary.isDesignatedManager ? t('cloud.managerBadge') : t('cloud.memberBadge')}
                    </span>
                  </div>
                  <div className={css.muted}>{t('cloud.railStandingTeamsLabel')}</div>
                  <div>
                    {overview.summary.standingTeamsQualified
                      ? t('cloud.railStandingTeamsReady', { teams: overview.summary.supportedStandingTeams.join(', ') })
                      : t('cloud.railStandingTeamsNotReady')}
                  </div>
                  <div className={css.muted}>{t('cloud.railBoundFolderLabel')}</div>
                  <div>{boundLocalWorkspace !== null ? boundLocalWorkspace.title : t('cloud.railUnboundFolder')}</div>
                </div>
                <div className={css.section}>
                  <div className={css.muted}>{t('cloud.railMembersLabel')} ({authorizedMembers.length})</div>
                  <div className={css.list}>
                    {authorizedMembers.map(m => (
                      <div key={m.memberId} className={css.row}>
                        <span>{m.displayName}</span>
                        {m.isDesignatedManager && <span className={css.badge}>{t('cloud.managerBadge')}</span>}
                      </div>
                    ))}
                  </div>
                </div>
                <div className={css.section}>
                  <div className={css.muted}>{t('cloud.railTargetsLabel')} ({overview.summary.targets.length})</div>
                  <div className={css.list}>
                    {overview.summary.targets.map(target => (
                      <div key={`${target.sourceKind}:${target.publishedTargetId}`} className={css.row}>
                        <span>{target.name}</span>
                        <span className={css.badge}>{target.activeRevisionId}</span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </aside>
        )}
      </div>

      {/* Persistent cross-view composer with explicit Cloud Linux vs Local Companion switch */}
      {overview !== null && (
        <footer className={css.composerDock} data-testid="cloud-persistent-composer">
          <div className={css.row}>
            <span className={css.muted}>{t('cloud.execModeLabel')}</span>
            <button
              type="button"
              className={clsx(css.btn, currentDraft.execMode === 'cloud' && css.btnPrimary)}
              data-testid="exec-mode-cloud"
              disabled={locked}
              onClick={() => { updateCurrentDraft(prev => ({ ...prev, execMode: 'cloud' })) }}
            >
              {t('cloud.execModeCloud')}
            </button>
            <button
              type="button"
              className={clsx(css.btn, currentDraft.execMode === 'local' && css.btnPrimary)}
              data-testid="exec-mode-local"
              disabled={locked}
              onClick={() => { updateCurrentDraft(prev => ({ ...prev, execMode: 'local' })) }}
            >
              {t('cloud.execModeLocal')}
            </button>

            {currentDraft.execMode === 'cloud' ? (
              <>
                <select
                  className={css.select}
                  aria-label={t('cloud.selectTarget')}
                  data-testid="cloud-target-select"
                  value={effectiveSelectedTargetKey}
                  disabled={locked || selectableTargets.length === 0}
                  onChange={(e) => {
                    const nextTarget = e.target.value
                    updateCurrentDraft(prev => ({ ...prev, selectedTargetKey: nextTarget }))
                  }}
                >
                  {selectableTargets.length === 0 ? (
                    <option value="">{t('cloud.noTargets')}</option>
                  ) : (
                    selectableTargets.map(target => (
                      <option
                        key={`${target.sourceKind}:${target.publishedTargetId}`}
                        value={`${target.sourceKind}:${target.publishedTargetId}`}
                      >
                        {target.sourceKind === 'standing_team'
                          ? t('cloud.targetStandingTeam', { name: target.name, rev: target.activeRevisionId })
                          : t('cloud.targetEmployee', { name: target.name, rev: target.activeRevisionId })}
                      </option>
                    ))
                  )}
                </select>
                {overview.plan.items.length > 0 && (
                  <select
                    className={css.select}
                    aria-label={t('cloud.planLinkedCardLabel')}
                    data-testid="cloud-composer-card-select"
                    value={effectiveSelectedPlanItemId}
                    disabled={locked}
                    onChange={(e) => {
                      const nextPlanId = e.target.value
                      updateCurrentDraft(prev => ({ ...prev, selectedPlanItemId: nextPlanId }))
                    }}
                  >
                    <option value="">{t('cloud.planNoLinkedCard')}</option>
                    {overview.plan.items.map(card => (
                      <option key={card.itemId} value={card.itemId}>{card.title}</option>
                    ))}
                  </select>
                )}
              </>
            ) : (
              <select
                className={css.select}
                aria-label={t('cloud.selectLocalFolder')}
                data-testid="cloud-local-ws-select"
                value={boundLocalWsId}
                disabled={locked || localWorkspaces.length === 0}
                onChange={(e) => {
                  const nextWsId = e.target.value
                  updateCurrentDraft(prev => ({ ...prev, boundLocalWorkspaceId: nextWsId }))
                }}
              >
                <option value="">{t('cloud.selectBoundLocalFolderPlaceholder')}</option>
                {localWorkspaces.map(ws => (
                  <option key={ws.workspaceId} value={ws.workspaceId}>{ws.title}</option>
                ))}
              </select>
            )}
          </div>
          {currentDraft.execMode === 'local' && !boundLocalWsId && (
            <div className={css.muted} data-testid="cloud-local-unbound-notice">
              {t('cloud.noLocalFolderForLocalMode')}
            </div>
          )}
          {hasUnqualifiedStandingTeam && (
            <div className={css.muted} data-testid="standing-team-unqualified-notice">
              {t('cloud.standingTeamUnqualified')}
            </div>
          )}
          <div className={css.row} data-testid="cloud-composer-mentions">
            <span className={css.muted}>{t('cloud.mentionInsertLabel')}</span>
            {activeVaultAssets.slice(0, 3).map(asset => (
              <button
                key={`mention-asset:${asset.relativePath}`}
                type="button"
                className={css.btn}
                data-testid={`cloud-mention-asset-${asset.relativePath}`}
                disabled={locked}
                onClick={() => { insertMentionToken(`@asset:${asset.relativePath}`) }}
              >
                {t('cloud.mentionAsset', { target: asset.relativePath })}
              </button>
            ))}
            {overview.plan.items.slice(0, 2).map(card => (
              <button
                key={`mention-todo:${card.itemId}`}
                type="button"
                className={css.btn}
                data-testid={`cloud-mention-todo-${card.itemId}`}
                disabled={locked}
                onClick={() => { insertMentionToken(`@todo:${card.itemId}`) }}
              >
                {t('cloud.mentionTodo', { target: card.itemId })}
              </button>
            ))}
            {selectableTargets.slice(0, 2).map(target => (
              <button
                key={`mention-expert:${target.publishedTargetId}`}
                type="button"
                className={css.btn}
                data-testid={`cloud-mention-expert-${target.publishedTargetId}`}
                disabled={locked}
                onClick={() => { insertMentionToken(`@expert:${target.publishedTargetId}`) }}
              >
                {t('cloud.mentionExpert', { target: target.publishedTargetId })}
              </button>
            ))}
          </div>
          <div className={css.row}>
            <textarea
              className={css.textarea}
              rows={2}
              placeholder={t('cloud.composerPlaceholder')}
              value={currentDraft.composerDraft}
              disabled={locked}
              onChange={(e) => {
                const nextVal = e.target.value
                updateCurrentDraft(prev => ({ ...prev, composerDraft: nextVal }))
              }}
            />
            <button
              type="button"
              className={clsx(css.btn, css.btnPrimary)}
              data-testid="cloud-composer-send"
              disabled={
                locked
                || !currentDraft.composerDraft.trim()
                || (currentDraft.execMode === 'local' && !boundLocalWsId)
                || (currentDraft.execMode === 'cloud' && selectableTargets.length === 0)
              }
              onClick={() => { void handleComposerSubmit() }}
            >
              {sending ? t('composer.sending') : t('composer.send')}
            </button>
          </div>
        </footer>
      )}
    </>
  )
}

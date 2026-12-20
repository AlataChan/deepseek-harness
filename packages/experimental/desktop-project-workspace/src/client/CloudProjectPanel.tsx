/**
 * Joined Cloud Project Space four-view workbench panel (Activity, Plan, Tasks,
 * Assets) with persistent local/cloud execution composer, authorized Plan edits
 * and card-linked cloud dispatch, on-demand verified Vault Assets, confined KB
 * search & verified source reading, digest-bound Handoff redaction preview &
 * live verified reading, and designated project manager review.
 * Never exposes SSH or Linux host administrator controls to ordinary members.
 * @module @deepseek-ai/dsh-experimental-desktop-project-workspace/client/CloudProjectPanel
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import clsx from 'clsx'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import { Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  CloudAudienceScope,
  CloudProjectAssignmentView,
  CloudProjectAuthorizedMember,
  CloudProjectDisclosureApprovalView,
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
import type { CloudProjectWorkbenchOps, ProjectWorkbenchOps } from './rpc-client.ts'
import css from './ProjectWorkbench.module.css'

/** One of the four primary Project Space views shared with local workspaces. */
export type CloudProjectView = 'activity' | 'plan' | 'tasks' | 'assets'

/** Props accepted by {@link CloudProjectPanel}. */
export interface CloudProjectPanelProps {
  readonly projectCode: string
  readonly joinedProjects: readonly CloudProjectSummary[]
  readonly localWorkspaces: readonly WorkspaceView[]
  readonly activeView: CloudProjectView
  readonly railOpen?: boolean | undefined
  readonly t: TranslateNS<'desktop-project-workspace'>
  readonly ops: ProjectWorkbenchOps
  readonly cloudOps: CloudProjectWorkbenchOps
  readonly onOpenSession: (sessionId: string) => void
  readonly onPickDownloadDir?: (() => Promise<string | null>) | undefined
}

const CLOUD_PLAN_STATUSES: readonly CloudProjectPlanItemView['status'][] = [
  'todo',
  'in_progress',
  'blocked',
  'review',
  'done',
]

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
    case 'asset_uploaded': return t('cloud.activityKind.asset_uploaded')
    case 'asset_removed': return t('cloud.activityKind.asset_removed')
    case 'assignment_submitted': return t('cloud.activityKind.assignment_submitted')
    case 'assignment_completed': return t('cloud.activityKind.assignment_completed')
    case 'handoff_submitted': return t('cloud.activityKind.handoff_submitted')
    case 'handoff_approved': return t('cloud.activityKind.handoff_approved')
    case 'handoff_rejected': return t('cloud.activityKind.handoff_rejected')
    case 'private_task_event': return t('cloud.activityKind.private_task_event')
    default: return t('cloud.activityKind.other')
  }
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

let clientOpSeq = 0

function makeClientOperationId(prefix: string): string {
  clientOpSeq += 1
  const randomPart = `${Date.now().toString(36)}-${clientOpSeq.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  return `${prefix}-${randomPart}`
}

function encodeUtf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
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

/**
 * Render one joined Cloud Project Space across Activity, Plan, Tasks, and Assets
 * with the persistent cross-view local/cloud execution composer.
 * @param props - Active project code, joined project catalog, local workspaces, and RPC ops.
 * @returns Cloud Project Space content and persistent composer.
 */
export function CloudProjectPanel(props: CloudProjectPanelProps) {
  const {
    projectCode,
    joinedProjects,
    localWorkspaces,
    activeView,
    railOpen = false,
    t,
    ops,
    cloudOps,
    onOpenSession,
    onPickDownloadDir,
  } = props

  const [overview, setOverview] = useState<CloudProjectOverview | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errorBanner, setErrorBanner] = useState<string | null>(null)
  const [noticeBanner, setNoticeBanner] = useState<string | null>(null)
  const [toastSeq, setToastSeq] = useState(0)
  const [planViewMode, setPlanViewMode] = useState<'table' | 'kanban'>('table')
  const loadSeqRef = useRef(0)

  const showToastNotice = useCallback((message: string): void => {
    setNoticeBanner(message)
    setToastSeq(seq => seq + 1)
  }, [])

  // Retry-stable idempotency slots: reuse the exact operationId/assignmentId when retrying
  // identical request inputs after a transient failure; mint a fresh ID when inputs change or commit.
  const retrySlotsRef = useRef<Record<string, { readonly fingerprint: string; readonly id: string }>>({})
  const getRetryableId = useCallback((slot: string, prefix: string, fingerprint: string): string => {
    const existing = retrySlotsRef.current[slot]
    if (existing !== undefined && existing.fingerprint === fingerprint) {
      return existing.id
    }
    const id = makeClientOperationId(prefix)
    retrySlotsRef.current[slot] = { fingerprint, id }
    return id
  }, [])
  const clearRetryableId = useCallback((slot: string): void => {
    Reflect.deleteProperty(retrySlotsRef.current, slot)
  }, [])

  // Persistent composer state partitioned per cloud projectCode across all 4 views.
  // Explicit per-project local folder binding starts UNBOUND (never silently targeting an unrelated folder!).
  const [draftByProject, setDraftByProject] = useState<Record<string, string>>({})
  const [execMode, setExecMode] = useState<'cloud' | 'local'>('cloud')
  const [boundLocalWsByProject, setBoundLocalWsByProject] = useState<Record<string, string>>({})
  const [selectedTargetKey, setSelectedTargetKey] = useState<string>('')
  const [selectedPlanItemId, setSelectedPlanItemId] = useState<string>('')
  const [sending, setSending] = useState(false)

  // Plan form state.
  const [newCardTitle, setNewCardTitle] = useState('')
  const [newCardDesc, setNewCardDesc] = useState('')
  const [newCardAssignee, setNewCardAssignee] = useState<string>('unassigned')

  // Assets upload, KB search, & verified KB source reading state.
  const [uploadPath, setUploadPath] = useState('')
  const [uploadContent, setUploadContent] = useState('')
  const [kbQuery, setKbQuery] = useState('')
  const [kbLayer, setKbLayer] = useState<'raw' | 'all'>('all')
  const [kbResult, setKbResult] = useState<CloudProjectKbRetrieveView | null>(null)
  const [kbReadView, setKbReadView] = useState<CloudProjectKbReadView | null>(null)

  // Digest-bound Handoff preview, deliverable/citation selection, verified read, & renewed disclosure requests.
  const [handoffDestProject, setHandoffDestProject] = useState<string>(projectCode)
  const [handoffAudience, setHandoffAudience] = useState<CloudAudienceScope>('project_members')
  const [handoffSummary, setHandoffSummary] = useState('')
  const [handoffApprovalId, setHandoffApprovalId] = useState('')
  const [selectedDeliverablePaths, setSelectedDeliverablePaths] = useState<readonly string[]>([])
  const [selectedCitations, setSelectedCitations] = useState<readonly CloudProjectHandoffCitation[]>([])
  const [handoffPreview, setHandoffPreview] = useState<CloudProjectHandoffPreviewView | null>(null)
  const [verifiedHandoffRead, setVerifiedHandoffRead] = useState<CloudProjectHandoffPackageView | null>(null)
  const [disclosureDigest, setDisclosureDigest] = useState('')
  const [disclosureAudience, setDisclosureAudience] = useState<CloudAudienceScope>('project_members')
  const [disclosureReason, setDisclosureReason] = useState('')

  const draft = draftByProject[projectCode] ?? ''
  const rawBoundLocalWsId = boundLocalWsByProject[projectCode] ?? ''
  const boundLocalWorkspace = useMemo(
    () => localWorkspaces.find(w => w.workspaceId === rawBoundLocalWsId) ?? null,
    [localWorkspaces, rawBoundLocalWsId],
  )
  const boundLocalWsId = boundLocalWorkspace?.workspaceId ?? ''
  const locked = busy || sending

  const loadOverview = useCallback(async (code: string, signal?: AbortSignal) => {
    const seq = ++loadSeqRef.current
    setLoading(true)
    setErrorBanner(null)
    try {
      const next = await cloudOps.getOverview(code, signal)
      if (signal?.aborted || loadSeqRef.current !== seq) return
      setOverview(next)
    } catch (error: unknown) {
      if (signal?.aborted || loadSeqRef.current !== seq) return
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      if (!signal?.aborted && loadSeqRef.current === seq) {
        setLoading(false)
      }
    }
  }, [cloudOps, t])

  useEffect(() => {
    setNoticeBanner(null)
    setErrorBanner(null)
    setKbResult(null)
    setKbReadView(null)
    setHandoffPreview(null)
    setVerifiedHandoffRead(null)
    setSelectedDeliverablePaths([])
    setSelectedCitations([])
    setSelectedPlanItemId('')
    setHandoffDestProject(projectCode)
    const controller = new AbortController()
    void loadOverview(projectCode, controller.signal)
    return () => { controller.abort() }
  }, [projectCode, loadOverview])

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

  useEffect(() => {
    if (selectableTargets.length === 0) {
      setSelectedTargetKey('')
      return
    }
    if (!selectableTargets.some(target => `${target.sourceKind}:${target.publishedTargetId}` === selectedTargetKey)) {
      const first = selectableTargets[0]
      if (first) setSelectedTargetKey(`${first.sourceKind}:${first.publishedTargetId}`)
    }
  }, [selectableTargets, selectedTargetKey])

  useEffect(() => {
    if (selectedPlanItemId.length === 0 || !overview) return
    if (!overview.plan.items.some(item => item.itemId === selectedPlanItemId)) {
      setSelectedPlanItemId('')
    }
  }, [overview, selectedPlanItemId])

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

  const renderAssigneeOptions = () => (
    <>
      <option value="unassigned">{t('cloud.planAssigneeUnassigned')}</option>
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

  const handlePlanAdd = async () => {
    if (!overview || !newCardTitle.trim() || locked) return
    const trimmedTitle = newCardTitle.trim()
    const trimmedDesc = newCardDesc.trim()
    const assignee = decodePlanItemAssignee(newCardAssignee, authorizedMembers, activeTargets)
    const slot = `plan-add:${projectCode}`
    const opId = getRetryableId(
      slot,
      'plan-add',
      JSON.stringify([projectCode, overview.plan.revision, trimmedTitle, trimmedDesc, assignee]),
    )
    setBusy(true)
    setErrorBanner(null)
    setNoticeBanner(null)
    try {
      await cloudOps.mutatePlan({
        projectCode,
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
      clearRetryableId(slot)
      setNewCardTitle('')
      setNewCardDesc('')
      await loadOverview(projectCode)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      setBusy(false)
    }
  }

  const handlePlanStatusChange = async (item: CloudProjectPlanItemView, nextStatus: CloudProjectPlanItemView['status']) => {
    if (!overview || locked) return
    const slot = `plan-status:${projectCode}:${item.itemId}`
    const opId = getRetryableId(
      slot,
      'plan-status',
      JSON.stringify([projectCode, overview.plan.revision, item.itemId, nextStatus]),
    )
    setBusy(true)
    setErrorBanner(null)
    try {
      await cloudOps.mutatePlan({
        projectCode,
        expectedRevision: overview.plan.revision,
        operationId: opId,
        operations: [{
          kind: 'update_item',
          itemId: item.itemId,
          status: nextStatus,
        }],
      })
      clearRetryableId(slot)
      await loadOverview(projectCode)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      setBusy(false)
    }
  }

  const handlePlanAssigneeChange = async (item: CloudProjectPlanItemView, nextAssigneeValue: string) => {
    if (!overview || locked) return
    const assignee = decodePlanItemAssignee(nextAssigneeValue, authorizedMembers, activeTargets)
    const slot = `plan-assign:${projectCode}:${item.itemId}`
    const opId = getRetryableId(
      slot,
      'plan-assign',
      JSON.stringify([projectCode, overview.plan.revision, item.itemId, assignee]),
    )
    setBusy(true)
    setErrorBanner(null)
    try {
      await cloudOps.mutatePlan({
        projectCode,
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
      clearRetryableId(slot)
      await loadOverview(projectCode)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      setBusy(false)
    }
  }

  const handleRunPlanCardOnCloud = async (item: CloudProjectPlanItemView) => {
    if (!overview || locked) return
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
      setErrorBanner(t('cloud.noTargets'))
      return
    }
    const cardPrompt = item.description.trim().length > 0
      ? `${item.title}\n\n${item.description.trim()}`
      : item.title
    const slot = `assign-card:${projectCode}:${item.itemId}`
    const assignmentId = getRetryableId(
      slot,
      'assign-card',
      JSON.stringify([projectCode, item.itemId, targetKind, chosen.publishedTargetId, cardPrompt]),
    )
    setSending(true)
    setErrorBanner(null)
    setNoticeBanner(null)
    try {
      const res = await cloudOps.submitAssignment({
        projectCode,
        assignmentId,
        planItemId: item.itemId,
        targetKind,
        targetId: chosen.publishedTargetId,
        standingTeamTemplate: targetKind === 'standing_team' ? chosen.standingTeamTemplate : null,
        prompt: cardPrompt,
      })
      clearRetryableId(slot)
      showToastNotice(t('cloud.assignmentSubmitted', { taskId: res.assignment.taskId }))
      await loadOverview(projectCode)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      setSending(false)
    }
  }

  const handlePlanRemove = async (itemId: string) => {
    if (!overview || locked) return
    const slot = `plan-del:${projectCode}:${itemId}`
    const opId = getRetryableId(
      slot,
      'plan-del',
      JSON.stringify([projectCode, overview.plan.revision, itemId]),
    )
    setBusy(true)
    setErrorBanner(null)
    try {
      await cloudOps.mutatePlan({
        projectCode,
        expectedRevision: overview.plan.revision,
        operationId: opId,
        operations: [{ kind: 'remove_item', itemId }],
      })
      clearRetryableId(slot)
      await loadOverview(projectCode)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      setBusy(false)
    }
  }

  const handleUploadAsset = async () => {
    if (!overview || !uploadPath.trim() || !uploadContent || locked) return
    const safePath = uploadPath.trim()
    const existing = overview.assets.find(a => a.relativePath === safePath && a.status === 'active')
    const baseDigest = existing?.currentDigest ?? null
    const contentBase64 = encodeUtf8Base64(uploadContent)
    const slot = `asset-up:${projectCode}:${safePath}`
    const opId = getRetryableId(
      slot,
      'asset-up',
      JSON.stringify([projectCode, safePath, baseDigest, contentBase64]),
    )
    setBusy(true)
    setErrorBanner(null)
    setNoticeBanner(null)
    try {
      await cloudOps.uploadAsset({
        projectCode,
        relativePath: safePath,
        contentType: safePath.endsWith('.md') ? 'text/markdown' : 'text/plain',
        contentBase64,
        expectedBaseDigest: baseDigest,
        operationId: opId,
        ...(boundLocalWsId.length > 0 ? { sourceWorkspaceId: boundLocalWsId } : {}),
      })
      clearRetryableId(slot)
      setUploadPath('')
      setUploadContent('')
      await loadOverview(projectCode)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      setBusy(false)
    }
  }

  const handleDownloadAsset = async (relativePath: string, expectedDigest: string) => {
    if (locked) return
    setBusy(true)
    setErrorBanner(null)
    setNoticeBanner(null)
    try {
      // Never silently download into an unrelated local workspace! Require explicit picker or
      // an explicitly bound local companion folder for THIS cloud project.
      const destDir = onPickDownloadDir !== undefined
        ? await onPickDownloadDir()
        : (boundLocalWorkspace?.path ?? null)
      if (!destDir) {
        setErrorBanner(t('cloud.noLocalFolderForLocalMode'))
        return
      }
      const downloaded = await cloudOps.downloadAssetToLocal({
        projectCode,
        relativePath,
        destinationDir: destDir,
        expectedDigest,
      })
      showToastNotice(t('cloud.assetDownloaded', { path: downloaded.localPath }))
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      setBusy(false)
    }
  }

  const handleRemoveAsset = async (relativePath: string) => {
    if (locked) return
    setBusy(true)
    setErrorBanner(null)
    try {
      await cloudOps.removeAsset({ projectCode, relativePath })
      setSelectedDeliverablePaths(prev => prev.filter(p => p !== relativePath))
      setHandoffPreview(null)
      await loadOverview(projectCode)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      setBusy(false)
    }
  }

  const handleKbSearch = async () => {
    if (!kbQuery.trim() || locked) return
    setBusy(true)
    setErrorBanner(null)
    setKbReadView(null)
    try {
      const res = await cloudOps.retrieveKb({
        projectCode,
        query: kbQuery.trim(),
        layer: kbLayer,
        limit: 10,
      })
      setKbResult(res)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      setBusy(false)
    }
  }

  const handleKbRead = async (passageId: string, path: string) => {
    if (locked) return
    setBusy(true)
    setErrorBanner(null)
    try {
      const read = await cloudOps.readKb({ projectCode, passageId, path })
      setKbReadView(read)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      setBusy(false)
    }
  }

  const toggleDeliverableSelection = (relativePath: string) => {
    setHandoffPreview(null)
    setSelectedDeliverablePaths(prev => (
      prev.includes(relativePath) ? prev.filter(p => p !== relativePath) : [...prev, relativePath]
    ))
  }

  const toggleCitationSelection = (citation: CloudProjectHandoffCitation) => {
    setHandoffPreview(null)
    setSelectedCitations((prev) => {
      const exists = prev.some(c => c.sourcePath === citation.sourcePath && c.sourceDigest === citation.sourceDigest)
      return exists
        ? prev.filter(c => !(c.sourcePath === citation.sourcePath && c.sourceDigest === citation.sourceDigest))
        : [...prev, citation]
    })
  }

  const handlePreviewHandoff = async () => {
    if (!handoffSummary.trim() || locked) return
    setBusy(true)
    setErrorBanner(null)
    setNoticeBanner(null)
    try {
      const content = handoffSummary.trim()
      const deliverables = activeVaultAssets
        .filter(asset => selectedDeliverablePaths.includes(asset.relativePath))
        .map(asset => ({
          relativePath: asset.relativePath,
          sha256: asset.currentDigest,
          byteLength: asset.byteLength,
          mediaType: asset.contentType,
          origin: 'project_vault' as const,
        }))
      const approvalId = handoffApprovalId.trim()
      const preview = await cloudOps.previewHandoff({
        sourceProjectCode: projectCode,
        destinationProjectCode: handoffDestProject || projectCode,
        destinationAudienceScope: handoffAudience,
        summary: content,
        deliverables,
        citations: selectedCitations,
        ...(approvalId.length > 0
          ? {
            renewedReviewApprovalId: approvalId,
            explicitReleaseApprovalId: approvalId,
          }
          : {}),
        ...(boundLocalWsId.length > 0 ? { sourceWorkspaceId: boundLocalWsId } : {}),
      })
      setHandoffPreview(preview)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      setBusy(false)
    }
  }

  const handleConfirmHandoff = async () => {
    if (!handoffPreview || !handoffSummary.trim() || locked) return
    setBusy(true)
    setErrorBanner(null)
    setNoticeBanner(null)
    try {
      await cloudOps.submitHandoff({
        handoffId: handoffPreview.handoffId,
        expectedHandoffDigest: handoffPreview.handoffDigest,
        expectedDestinationProjectCode: handoffDestProject || projectCode,
        expectedDestinationAudienceScope: handoffAudience,
      })
      setHandoffSummary('')
      setSelectedDeliverablePaths([])
      setSelectedCitations([])
      setHandoffPreview(null)
      showToastNotice(t('cloud.handoffSubmitted'))
      await loadOverview(projectCode)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      setBusy(false)
    }
  }

  const handleReadHandoff = async (handoffId: string) => {
    if (locked || cloudOps.readHandoff === undefined) return
    setBusy(true)
    setErrorBanner(null)
    try {
      const pkg = await cloudOps.readHandoff(handoffId)
      setVerifiedHandoffRead(pkg)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      setBusy(false)
    }
  }

  const handleRequestDisclosureReview = async () => {
    const trimmedDigest = disclosureDigest.trim().toLowerCase()
    if (!trimmedDigest || locked || cloudOps.requestDisclosureReview === undefined) return
    setBusy(true)
    setErrorBanner(null)
    setNoticeBanner(null)
    try {
      const matchedAsset = activeVaultAssets.find(asset => asset.currentDigest === trimmedDigest)
      await cloudOps.requestDisclosureReview({
        projectCode,
        boundDigest: trimmedDigest,
        destinationAudienceScope: disclosureAudience,
        ...(matchedAsset !== undefined ? { sourcePath: matchedAsset.relativePath } : {}),
        ...(disclosureReason.trim().length > 0 ? { reason: disclosureReason.trim() } : {}),
      })
      setDisclosureDigest('')
      setDisclosureReason('')
      showToastNotice(t('cloud.disclosureRequested'))
      await loadOverview(projectCode)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      setBusy(false)
    }
  }

  const handleCancelDisclosureReview = async (approvalId: string) => {
    if (locked || cloudOps.cancelDisclosureReview === undefined) return
    setBusy(true)
    setErrorBanner(null)
    try {
      await cloudOps.cancelDisclosureReview({ approvalId })
      await loadOverview(projectCode)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      setBusy(false)
    }
  }

  const handleCancelHandoff = async (handoffId: string) => {
    if (locked) return
    setBusy(true)
    setErrorBanner(null)
    try {
      await cloudOps.cancelHandoff({ handoffId })
      await loadOverview(projectCode)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      setBusy(false)
    }
  }

  const handleCancelAssignment = async (assignmentId: string) => {
    if (locked) return
    setBusy(true)
    setErrorBanner(null)
    try {
      await cloudOps.cancelAssignment({ projectCode, assignmentId })
      await loadOverview(projectCode)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      setBusy(false)
    }
  }

  const handleComposerSubmit = async () => {
    if (!draft.trim() || locked) return
    const trimmedPrompt = draft.trim()
    setSending(true)
    setErrorBanner(null)
    setNoticeBanner(null)
    try {
      if (execMode === 'local') {
        if (!boundLocalWsId) {
          setErrorBanner(t('cloud.noLocalFolderForLocalMode'))
          return
        }
        const submitted = await ops.submitComposer({
          workspaceId: boundLocalWsId,
          prompt: trimmedPrompt,
          isPrivate: true,
        })
        setDraftByProject(prev => ({ ...prev, [projectCode]: '' }))
        showToastNotice(t('composer.sentSuccess'))
        onOpenSession(String(submitted.sessionId))
        return
      }
      const chosen = selectableTargets.find(
        target => `${target.sourceKind}:${target.publishedTargetId}` === selectedTargetKey,
      )
      if (!chosen) {
        setErrorBanner(t('cloud.noTargets'))
        return
      }
      const linkedPlanItemId = selectedPlanItemId.length > 0 ? selectedPlanItemId : null
      const slot = `assign-composer:${projectCode}`
      const assignmentId = getRetryableId(
        slot,
        'assign',
        JSON.stringify([projectCode, linkedPlanItemId, chosen.sourceKind, chosen.publishedTargetId, trimmedPrompt]),
      )
      const res = await cloudOps.submitAssignment({
        projectCode,
        assignmentId,
        ...(linkedPlanItemId !== null ? { planItemId: linkedPlanItemId } : {}),
        targetKind: chosen.sourceKind === 'standing_team' ? 'standing_team' : 'employee',
        targetId: chosen.publishedTargetId,
        standingTeamTemplate: chosen.sourceKind === 'standing_team' ? chosen.standingTeamTemplate : null,
        prompt: trimmedPrompt,
      })
      clearRetryableId(slot)
      setDraftByProject(prev => ({ ...prev, [projectCode]: '' }))
      setSelectedPlanItemId('')
      showToastNotice(t('cloud.assignmentSubmitted', { taskId: res.assignment.taskId }))
      await loadOverview(projectCode)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      setSending(false)
    }
  }

  const insertMentionToken = useCallback((token: string): void => {
    setDraftByProject((prev) => {
      const cur = prev[projectCode] ?? ''
      const sep = cur.length > 0 && !cur.endsWith(' ') ? ' ' : ''
      return { ...prev, [projectCode]: `${cur}${sep}${token} ` }
    })
  }, [projectCode])

  const renderPlanCard = (item: CloudProjectPlanItemView, compact: boolean) => {
    const itemAssigneeValue = encodePlanItemAssignee(item)
    const linkedAssignment = overview?.assignments.find(a => (
      a.planItemId === item.itemId
      || (item.privateTaskId !== null && a.taskId === item.privateTaskId)
    ))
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
          {item.privateTaskTitle !== null && (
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
            {renderAssigneeOptions()}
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
      {noticeBanner !== null && (
        <Toast
          key={toastSeq}
          text={noticeBanner}
          tone="success"
          onDone={() => { setNoticeBanner(null) }}
        />
      )}
      <div className={css.body} data-testid="cloud-project-panel">
        <main className={css.mainPane}>
          {errorBanner !== null && (
            <div className={css.noticeError} role="alert" data-testid="cloud-project-error">
              <span>{errorBanner}</span>
            </div>
          )}

          {loading && overview === null ? (
            <div className={css.loadingCenter} role="status" aria-label={t('loading')}>
              <span className={css.spinner} />
            </div>
          ) : overview !== null && (
            <>
              {activeView === 'activity' && (
                <section className={css.section} data-testid="cloud-view-activity">
                  <div className={css.sectionHeader}>
                    <h3 className={css.sectionTitle}>{t('nav.activity')}</h3>
                    <span className={css.badge}>
                      {overview.summary.isDesignatedManager ? t('cloud.managerBadge') : t('cloud.memberBadge')}
                    </span>
                  </div>
                  {overview.activity.length === 0 ? (
                    <div className={css.muted}>{t('activity.empty')}</div>
                  ) : (
                    <div className={css.list}>
                      {overview.activity.map(item => (
                        <div key={item.eventId} className={css.listItem}>
                          <div>
                            <div>{item.summary}</div>
                            <div className={css.muted}>{item.actorMemberId} · {new Date(item.createdAt).toLocaleString()}</div>
                          </div>
                          <div className={css.row}>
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
                      value={newCardTitle}
                      disabled={locked}
                      onChange={(e) => { setNewCardTitle(e.target.value) }}
                    />
                    <input
                      className={css.input}
                      placeholder={t('plan.newCardDesc')}
                      value={newCardDesc}
                      disabled={locked}
                      onChange={(e) => { setNewCardDesc(e.target.value) }}
                    />
                    <select
                      className={css.select}
                      aria-label={t('cloud.selectTarget')}
                      value={newCardAssignee}
                      disabled={locked}
                      onChange={(e) => { setNewCardAssignee(e.target.value) }}
                    >
                      {renderAssigneeOptions()}
                    </select>
                    <button
                      type="button"
                      className={clsx(css.btn, css.btnPrimary)}
                      disabled={locked || !newCardTitle.trim()}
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
                    </div>
                    {overview.assignments.length === 0 ? (
                      <div className={css.muted}>{t('cloud.assignmentsEmpty')}</div>
                    ) : (
                      <div className={css.list}>
                        {overview.assignments.map((item) => {
                          const linkedCard = item.planItemId !== null ? planItemsById.get(item.planItemId) : undefined
                          return (
                            <div key={item.assignmentId} className={css.listItem}>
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
                                {(item.status === 'admitted' || item.status === 'running' || item.status === 'pending_admission') && (
                                  <button
                                    type="button"
                                    className={css.btn}
                                    disabled={locked}
                                    onClick={() => { void handleCancelAssignment(item.assignmentId) }}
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
                </>
              )}

              {activeView === 'assets' && (
                <>
                  <section className={css.section} data-testid="cloud-view-assets">
                    <div className={css.sectionHeader}>
                      <h3 className={css.sectionTitle}>{t('cloud.assetsVaultHeading')}</h3>
                    </div>
                    <div className={css.row}>
                      <input
                        className={css.input}
                        placeholder={t('cloud.assetPathPlaceholder')}
                        value={uploadPath}
                        disabled={locked}
                        onChange={(e) => { setUploadPath(e.target.value) }}
                      />
                      <input
                        className={css.input}
                        placeholder={t('cloud.assetContentPlaceholder')}
                        value={uploadContent}
                        disabled={locked}
                        onChange={(e) => { setUploadContent(e.target.value) }}
                      />
                      <button
                        type="button"
                        className={clsx(css.btn, css.btnPrimary)}
                        disabled={locked || !uploadPath.trim() || !uploadContent}
                        onClick={() => { void handleUploadAsset() }}
                      >
                        {t('cloud.assetUpload')}
                      </button>
                    </div>
                    {overview.assets.length === 0 ? (
                      <div className={css.muted}>{t('cloud.assetsVaultEmpty')}</div>
                    ) : (
                      <div className={css.list}>
                        {overview.assets.map(asset => (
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
                        value={kbQuery}
                        disabled={locked}
                        onChange={(e) => { setKbQuery(e.target.value) }}
                      />
                      <select
                        className={css.select}
                        aria-label={t('cloud.kbHeading')}
                        value={kbLayer}
                        disabled={locked}
                        onChange={(e) => { setKbLayer(e.target.value as 'raw' | 'all') }}
                      >
                        <option value="raw">{t('cloud.kbLayerRaw')}</option>
                        <option value="all">{t('cloud.kbLayerAll')}</option>
                      </select>
                      <button
                        type="button"
                        className={css.btn}
                        disabled={locked || !kbQuery.trim()}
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
                                  <span className={css.badge}>{hit.layer}</span>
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
                        value={handoffDestProject}
                        disabled={locked}
                        onChange={(e) => { setHandoffDestProject(e.target.value); setHandoffPreview(null) }}
                      >
                        {joinedProjects.map(p => (
                          <option key={p.projectCode} value={p.projectCode}>{p.projectCode}</option>
                        ))}
                      </select>
                      <select
                        className={css.select}
                        aria-label={t('cloud.handoffAudience')}
                        value={handoffAudience}
                        disabled={locked}
                        onChange={(e) => { setHandoffAudience(e.target.value as CloudAudienceScope); setHandoffPreview(null) }}
                      >
                        <option value="project_members">{t('cloud.handoffAudienceProject')}</option>
                        <option value="organization_wide">{t('cloud.handoffAudienceOrg')}</option>
                        <option value="narrow">{t('cloud.handoffAudienceNarrow')}</option>
                      </select>
                      <input
                        className={css.input}
                        placeholder={t('cloud.handoffSummaryPlaceholder')}
                        value={handoffSummary}
                        disabled={locked}
                        onChange={(e) => { setHandoffSummary(e.target.value); setHandoffPreview(null) }}
                      />
                      <input
                        className={css.input}
                        data-testid="cloud-handoff-approval-id-input"
                        placeholder={t('cloud.handoffApprovalIdPlaceholder')}
                        value={handoffApprovalId}
                        disabled={locked}
                        onChange={(e) => { setHandoffApprovalId(e.target.value); setHandoffPreview(null) }}
                      />
                      <button
                        type="button"
                        className={css.btn}
                        disabled={locked || !handoffSummary.trim()}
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
                    {overview.handoffs.length > 0 && (
                      <div className={css.list}>
                        {overview.handoffs.map(h => (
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
                              {h.status === 'pending_review' && (
                                <button
                                  type="button"
                                  className={css.btn}
                                  disabled={locked}
                                  onClick={() => { void handleCancelHandoff(h.handoffId) }}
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
                        <div className={css.row}>
                          <input
                            className={css.input}
                            data-testid="cloud-disclosure-digest-input"
                            placeholder={t('cloud.disclosureDigestPlaceholder')}
                            value={disclosureDigest}
                            disabled={locked}
                            onChange={(e) => { setDisclosureDigest(e.target.value) }}
                          />
                          <select
                            className={css.select}
                            aria-label={t('cloud.handoffAudience')}
                            data-testid="cloud-disclosure-audience-select"
                            value={disclosureAudience}
                            disabled={locked}
                            onChange={(e) => { setDisclosureAudience(e.target.value as CloudAudienceScope) }}
                          >
                            <option value="project_members">{t('cloud.handoffAudienceProject')}</option>
                            <option value="organization_wide">{t('cloud.handoffAudienceOrg')}</option>
                            <option value="narrow">{t('cloud.handoffAudienceNarrow')}</option>
                          </select>
                          <input
                            className={css.input}
                            data-testid="cloud-disclosure-reason-input"
                            placeholder={t('cloud.disclosureReasonPlaceholder')}
                            value={disclosureReason}
                            disabled={locked}
                            onChange={(e) => { setDisclosureReason(e.target.value) }}
                          />
                          <button
                            type="button"
                            className={css.btn}
                            data-testid="cloud-disclosure-request-btn"
                            disabled={locked || !disclosureDigest.trim()}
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
                                  <div>{appr.approvalId} · {appr.destinationAudienceScope}</div>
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
                                      onClick={() => { setHandoffApprovalId(appr.approvalId); setHandoffPreview(null) }}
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
            <h3 className={css.sectionTitle}>{t('cloud.railHeading')}</h3>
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
          </aside>
        )}
      </div>

      {/* Persistent cross-view composer with explicit Cloud Linux vs Local Companion switch */}
      <footer className={css.composerBar} data-testid="cloud-persistent-composer">
        <div className={css.row}>
          <span className={css.muted}>{t('cloud.execModeLabel')}</span>
          <button
            type="button"
            className={clsx(css.btn, execMode === 'cloud' && css.btnPrimary)}
            data-testid="exec-mode-cloud"
            disabled={locked}
            onClick={() => { setExecMode('cloud') }}
          >
            {t('cloud.execModeCloud')}
          </button>
          <button
            type="button"
            className={clsx(css.btn, execMode === 'local' && css.btnPrimary)}
            data-testid="exec-mode-local"
            disabled={locked}
            onClick={() => { setExecMode('local') }}
          >
            {t('cloud.execModeLocal')}
          </button>

          {execMode === 'cloud' ? (
            <>
              <select
                className={css.select}
                aria-label={t('cloud.selectTarget')}
                data-testid="cloud-target-select"
                value={selectedTargetKey}
                disabled={locked || selectableTargets.length === 0}
                onChange={(e) => { setSelectedTargetKey(e.target.value) }}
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
              {overview !== null && overview.plan.items.length > 0 && (
                <select
                  className={css.select}
                  aria-label={t('cloud.planLinkedCardLabel')}
                  data-testid="cloud-composer-card-select"
                  value={selectedPlanItemId}
                  disabled={locked}
                  onChange={(e) => { setSelectedPlanItemId(e.target.value) }}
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
                setBoundLocalWsByProject(prev => ({ ...prev, [projectCode]: nextWsId }))
              }}
            >
              <option value="">{t('cloud.selectBoundLocalFolderPlaceholder')}</option>
              {localWorkspaces.map(ws => (
                <option key={ws.workspaceId} value={ws.workspaceId}>{ws.title}</option>
              ))}
            </select>
          )}
        </div>
        {execMode === 'local' && !boundLocalWsId && (
          <div className={css.muted} data-testid="cloud-local-unbound-notice">
            {t('cloud.noLocalFolderForLocalMode')}
          </div>
        )}
        {hasUnqualifiedStandingTeam && (
          <div className={css.muted} data-testid="standing-team-unqualified-notice">
            {t('cloud.standingTeamUnqualified')}
          </div>
        )}
        {overview !== null && (
          <div className={css.row} data-testid="cloud-composer-mentions">
            <span className={css.muted}>{t('cloud.mentionInsertLabel')}</span>
            {overview.assets.slice(0, 3).map(asset => (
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
        )}
        <div className={css.row}>
          <textarea
            className={css.textarea}
            rows={2}
            placeholder={t('cloud.composerPlaceholder')}
            value={draft}
            disabled={locked}
            onChange={(e) => {
              const nextVal = e.target.value
              setDraftByProject(prev => ({ ...prev, [projectCode]: nextVal }))
            }}
          />
          <button
            type="button"
            className={clsx(css.btn, css.btnPrimary)}
            data-testid="cloud-composer-send"
            disabled={locked || !draft.trim() || (execMode === 'local' && !boundLocalWsId)}
            onClick={() => { void handleComposerSubmit() }}
          >
            {sending ? t('composer.sending') : t('composer.send')}
          </button>
        </div>
      </footer>
    </>
  )
}

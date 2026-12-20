/**
 * Joined Cloud Project Space four-view workbench panel (Activity, Plan, Tasks,
 * Assets) with persistent local/cloud execution composer, authorized Plan edits,
 * on-demand verified Vault Assets, confined KB search, digest-bound Handoff
 * redaction preview & confirmation, and designated project manager review.
 * Never exposes SSH or Linux host administrator controls to ordinary members.
 * @module @deepseek-ai/dsh-experimental-desktop-project-workspace/client/CloudProjectPanel
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import clsx from 'clsx'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type {
  CloudAudienceScope,
  CloudProjectHandoffPreviewView,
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

async function sha256HexUtf8(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text)
  const subtle = typeof globalThis.crypto !== 'undefined' ? globalThis.crypto.subtle : undefined
  if (subtle !== undefined) {
    const hash = await subtle.digest('SHA-256', bytes)
    return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('')
  }
  return '0'.repeat(64)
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
  const loadSeqRef = useRef(0)

  // Persistent composer state partitioned per cloud projectCode across all 4 views.
  const [draftByProject, setDraftByProject] = useState<Record<string, string>>({})
  const [execMode, setExecMode] = useState<'cloud' | 'local'>('cloud')
  const [selectedLocalWsId, setSelectedLocalWsId] = useState<string>(localWorkspaces[0]?.workspaceId ?? '')
  const [selectedTargetKey, setSelectedTargetKey] = useState<string>('')
  const [sending, setSending] = useState(false)

  // Plan form state.
  const [newCardTitle, setNewCardTitle] = useState('')
  const [newCardDesc, setNewCardDesc] = useState('')
  const [newCardAssignee, setNewCardAssignee] = useState<string>('unassigned')

  // Assets upload & KB search state.
  const [uploadPath, setUploadPath] = useState('')
  const [uploadContent, setUploadContent] = useState('')
  const [kbQuery, setKbQuery] = useState('')
  const [kbLayer, setKbLayer] = useState<'raw' | 'all'>('all')
  const [kbResult, setKbResult] = useState<CloudProjectKbRetrieveView | null>(null)

  // Digest-bound Handoff preview & manager review state.
  const [handoffDestProject, setHandoffDestProject] = useState<string>(projectCode)
  const [handoffAudience, setHandoffAudience] = useState<CloudAudienceScope>('project_members')
  const [handoffSummary, setHandoffSummary] = useState('')
  const [handoffPreview, setHandoffPreview] = useState<CloudProjectHandoffPreviewView | null>(null)
  const [reviewReasons, setReviewReasons] = useState<Record<string, string>>({})

  const draft = draftByProject[projectCode] ?? ''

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
    setHandoffPreview(null)
    setHandoffDestProject(projectCode)
    const controller = new AbortController()
    void loadOverview(projectCode, controller.signal)
    return () => { controller.abort() }
  }, [projectCode, loadOverview])

  useEffect(() => {
    if (localWorkspaces.length === 0) {
      setSelectedLocalWsId('')
      return
    }
    if (!localWorkspaces.some(w => w.workspaceId === selectedLocalWsId)) {
      setSelectedLocalWsId(localWorkspaces[0]?.workspaceId ?? '')
    }
  }, [localWorkspaces, selectedLocalWsId])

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

  const hasUnqualifiedStandingTeam = useMemo(() => (
    overview !== null
    && activeTargets.some(target => target.sourceKind === 'standing_team')
    && !overview.summary.standingTeamsQualified
  ), [activeTargets, overview])

  const handlePlanAdd = async () => {
    if (!overview || !newCardTitle.trim()) return
    setBusy(true)
    setErrorBanner(null)
    setNoticeBanner(null)
    try {
      let assigneeKind: CloudProjectPlanItemView['assigneeKind'] = 'unassigned'
      let assigneeId: string | null = null
      let assigneeLabel: string | null = null
      if (newCardAssignee === 'human') {
        assigneeKind = 'human'
      } else if (newCardAssignee.startsWith('employee:')) {
        const id = newCardAssignee.slice('employee:'.length)
        const target = activeTargets.find(item => item.publishedTargetId === id)
        assigneeKind = 'cloud_employee'
        assigneeId = id
        assigneeLabel = target?.name ?? id
      } else if (newCardAssignee.startsWith('standing_team:')) {
        const id = newCardAssignee.slice('standing_team:'.length)
        const target = activeTargets.find(item => item.publishedTargetId === id)
        assigneeKind = 'standing_team'
        assigneeId = id
        assigneeLabel = target?.name ?? id
      }
      await cloudOps.mutatePlan({
        projectCode,
        expectedRevision: overview.plan.revision,
        operationId: makeClientOperationId('plan-add'),
        operations: [{
          kind: 'add_item',
          title: newCardTitle.trim(),
          description: newCardDesc.trim(),
          status: 'todo',
          assigneeKind,
          assigneeId,
          assigneeLabel,
        }],
      })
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
    if (!overview) return
    setBusy(true)
    setErrorBanner(null)
    try {
      await cloudOps.mutatePlan({
        projectCode,
        expectedRevision: overview.plan.revision,
        operationId: makeClientOperationId('plan-status'),
        operations: [{
          kind: 'update_item',
          itemId: item.itemId,
          status: nextStatus,
        }],
      })
      await loadOverview(projectCode)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      setBusy(false)
    }
  }

  const handlePlanRemove = async (itemId: string) => {
    if (!overview) return
    setBusy(true)
    setErrorBanner(null)
    try {
      await cloudOps.mutatePlan({
        projectCode,
        expectedRevision: overview.plan.revision,
        operationId: makeClientOperationId('plan-del'),
        operations: [{ kind: 'remove_item', itemId }],
      })
      await loadOverview(projectCode)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      setBusy(false)
    }
  }

  const handleUploadAsset = async () => {
    if (!overview || !uploadPath.trim() || !uploadContent) return
    setBusy(true)
    setErrorBanner(null)
    setNoticeBanner(null)
    try {
      const existing = overview.assets.find(a => a.relativePath === uploadPath.trim() && a.status === 'active')
      await cloudOps.uploadAsset({
        projectCode,
        relativePath: uploadPath.trim(),
        contentType: uploadPath.trim().endsWith('.md') ? 'text/markdown' : 'text/plain',
        contentBase64: encodeUtf8Base64(uploadContent),
        expectedBaseDigest: existing?.currentDigest ?? null,
        operationId: makeClientOperationId('asset-up'),
      })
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
    setBusy(true)
    setErrorBanner(null)
    setNoticeBanner(null)
    try {
      const destDir = onPickDownloadDir !== undefined
        ? await onPickDownloadDir()
        : (localWorkspaces.find(w => w.workspaceId === selectedLocalWsId)?.path ?? localWorkspaces[0]?.path ?? null)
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
      setNoticeBanner(t('cloud.assetDownloaded', { path: downloaded.localPath }))
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      setBusy(false)
    }
  }

  const handleRemoveAsset = async (relativePath: string) => {
    setBusy(true)
    setErrorBanner(null)
    try {
      await cloudOps.removeAsset({ projectCode, relativePath })
      await loadOverview(projectCode)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      setBusy(false)
    }
  }

  const handleKbSearch = async () => {
    if (!kbQuery.trim()) return
    setBusy(true)
    setErrorBanner(null)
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

  const handlePreviewHandoff = async () => {
    if (!handoffSummary.trim()) return
    setBusy(true)
    setErrorBanner(null)
    setNoticeBanner(null)
    try {
      const content = handoffSummary.trim()
      const digest = await sha256HexUtf8(content)
      const preview = await cloudOps.previewHandoff({
        sourceProjectCode: projectCode,
        destinationProjectCode: handoffDestProject || projectCode,
        destinationAudienceScope: handoffAudience,
        summary: content,
        deliverables: [{
          relativePath: 'handoff-summary.md',
          sha256: digest,
          byteLength: new TextEncoder().encode(content).byteLength,
          mediaType: 'text/markdown',
          origin: 'project_vault',
        }],
        citations: [],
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
    if (!handoffPreview || !handoffSummary.trim()) return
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
      setHandoffPreview(null)
      setNoticeBanner(t('cloud.handoffSubmitted'))
      await loadOverview(projectCode)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      setBusy(false)
    }
  }

  const handleDecideHandoff = async (
    handoffId: string,
    decision: 'approve' | 'reject',
    handoffDigest: string,
    destinationProjectCode: string,
    destinationAudienceScope: CloudAudienceScope,
  ) => {
    setBusy(true)
    setErrorBanner(null)
    try {
      await cloudOps.decideHandoff({
        handoffId,
        decision,
        expectedHandoffDigest: handoffDigest,
        expectedDestinationProjectCode: destinationProjectCode,
        expectedDestinationAudienceScope: destinationAudienceScope,
        reason: reviewReasons[handoffId]?.trim() || undefined,
      })
      await loadOverview(projectCode)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      setBusy(false)
    }
  }

  const handleCancelHandoff = async (handoffId: string) => {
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
    if (!draft.trim()) return
    setSending(true)
    setErrorBanner(null)
    setNoticeBanner(null)
    try {
      if (execMode === 'local') {
        if (!selectedLocalWsId) {
          setErrorBanner(t('cloud.noLocalFolderForLocalMode'))
          return
        }
        const submitted = await ops.submitComposer({
          workspaceId: selectedLocalWsId,
          prompt: draft.trim(),
          isPrivate: true,
        })
        setDraftByProject(prev => ({ ...prev, [projectCode]: '' }))
        setNoticeBanner(t('composer.sentSuccess'))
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
      const res = await cloudOps.submitAssignment({
        projectCode,
        assignmentId: makeClientOperationId('assign'),
        targetKind: chosen.sourceKind === 'standing_team' ? 'standing_team' : 'employee',
        targetId: chosen.publishedTargetId,
        standingTeamTemplate: chosen.sourceKind === 'standing_team' ? chosen.standingTeamTemplate : null,
        prompt: draft.trim(),
      })
      setDraftByProject(prev => ({ ...prev, [projectCode]: '' }))
      setNoticeBanner(t('cloud.assignmentSubmitted', { taskId: res.assignment.taskId }))
      await loadOverview(projectCode)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setErrorBanner(t('error.generic', { message }))
    } finally {
      setSending(false)
    }
  }

  const pendingManagerHandoffs = useMemo(() => (
    overview?.handoffs.filter(h => h.status === 'pending_review') ?? []
  ), [overview])

  return (
    <>
      <div className={css.body} data-testid="cloud-project-panel">
        <main className={css.mainPane}>
          {errorBanner !== null && (
            <div className={css.noticeError} role="alert" data-testid="cloud-project-error">
              <span>{errorBanner}</span>
            </div>
          )}
          {noticeBanner !== null && (
            <div className={css.noticeWarn} role="status" data-testid="cloud-project-notice">
              <span>{noticeBanner}</span>
            </div>
          )}

          {loading && overview === null ? (
            <div className={css.muted}>{t('loading')}</div>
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
                            <span className={css.badge}>{item.kind}</span>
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
                    <span className={css.badge}>{t('cloud.planRevision', { rev: overview.plan.revision })}</span>
                  </div>
                  <div className={css.row}>
                    <input
                      className={css.input}
                      placeholder={t('plan.newCardTitle')}
                      value={newCardTitle}
                      disabled={busy}
                      onChange={(e) => { setNewCardTitle(e.target.value) }}
                    />
                    <input
                      className={css.input}
                      placeholder={t('plan.newCardDesc')}
                      value={newCardDesc}
                      disabled={busy}
                      onChange={(e) => { setNewCardDesc(e.target.value) }}
                    />
                    <select
                      className={css.select}
                      aria-label={t('cloud.selectTarget')}
                      value={newCardAssignee}
                      disabled={busy}
                      onChange={(e) => { setNewCardAssignee(e.target.value) }}
                    >
                      <option value="unassigned">{t('cloud.planAssigneeUnassigned')}</option>
                      <option value="human">{t('cloud.planAssigneeHuman')}</option>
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
                    </select>
                    <button
                      type="button"
                      className={clsx(css.btn, css.btnPrimary)}
                      disabled={busy || !newCardTitle.trim()}
                      onClick={() => { void handlePlanAdd() }}
                    >
                      {t('plan.addCard')}
                    </button>
                  </div>
                  {overview.plan.items.length === 0 ? (
                    <div className={css.muted}>{t('plan.empty')}</div>
                  ) : (
                    <div className={css.list}>
                      {overview.plan.items.map(item => (
                        <div key={item.itemId} className={css.listItem}>
                          <div>
                            <div>{item.title}</div>
                            {item.description.length > 0 && <div className={css.muted}>{item.description}</div>}
                            {item.assigneeLabel !== null && <div className={css.muted}>{item.assigneeLabel}</div>}
                            {item.privateTaskTitle !== null && (
                              <span className={clsx(css.badge, css.badgePrivate)}>{item.privateTaskTitle}</span>
                            )}
                          </div>
                          <div className={css.row}>
                            <select
                              className={css.select}
                              aria-label={t('plan.colStatus')}
                              value={item.status}
                              disabled={busy}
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
                              disabled={busy}
                              onClick={() => { void handlePlanRemove(item.itemId) }}
                            >
                              {t('plan.deleteCard')}
                            </button>
                          </div>
                        </div>
                      ))}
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
                        {overview.assignments.map(item => (
                          <div key={item.assignmentId} className={css.listItem}>
                            <div>
                              <div>{item.targetName} · {item.prompt}</div>
                              <div className={css.muted}>
                                {t('cloud.assignmentPinnedRev', { rev: item.pinnedRevisionId })}
                                {' · '}
                                {t('cloud.assignmentSeats', { count: item.pinnedSeats.length })}
                              </div>
                              {item.resultSummary !== null && <div>{item.resultSummary}</div>}
                              {item.errorMessage !== null && <div className={css.muted}>{item.errorMessage}</div>}
                            </div>
                            <div className={css.row}>
                              <span className={css.badge}>{item.status}</span>
                              {(item.status === 'admitted' || item.status === 'running' || item.status === 'pending_admission') && (
                                <button
                                  type="button"
                                  className={css.btn}
                                  disabled={busy}
                                  onClick={() => { void handleCancelAssignment(item.assignmentId) }}
                                >
                                  {t('cloud.assignmentCancel')}
                                </button>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>

                  {overview.summary.isDesignatedManager && (
                    <section className={css.section} data-testid="cloud-manager-review">
                      <div className={css.sectionHeader}>
                        <h3 className={css.sectionTitle}>{t('cloud.managerReviewHeading')}</h3>
                      </div>
                      {pendingManagerHandoffs.length === 0 ? (
                        <div className={css.muted}>{t('cloud.handoffListEmpty')}</div>
                      ) : (
                        <div className={css.list}>
                          {pendingManagerHandoffs.map(handoff => (
                            <div key={handoff.handoffId} className={css.listItem}>
                              <div>
                                <div>{handoff.summary}</div>
                                <div className={css.muted}>
                                  {t('cloud.handoffPreviewMeta', {
                                    digest: handoff.handoffDigest.slice(0, 12),
                                    count: handoff.redactionCount,
                                  })}
                                </div>
                              </div>
                              <div className={css.row}>
                                <input
                                  className={css.input}
                                  placeholder={t('cloud.handoffReasonPlaceholder')}
                                  value={reviewReasons[handoff.handoffId] ?? ''}
                                  disabled={busy}
                                  onChange={(e) => {
                                    setReviewReasons(prev => ({ ...prev, [handoff.handoffId]: e.target.value }))
                                  }}
                                />
                                <button
                                  type="button"
                                  className={clsx(css.btn, css.btnPrimary)}
                                  disabled={busy}
                                  onClick={() => {
                                    void handleDecideHandoff(
                                      handoff.handoffId,
                                      'approve',
                                      handoff.handoffDigest,
                                      handoff.destinationProjectCode,
                                      handoff.destinationAudienceScope,
                                    )
                                  }}
                                >
                                  {t('cloud.managerApprove')}
                                </button>
                                <button
                                  type="button"
                                  className={css.btn}
                                  disabled={busy}
                                  onClick={() => {
                                    void handleDecideHandoff(
                                      handoff.handoffId,
                                      'reject',
                                      handoff.handoffDigest,
                                      handoff.destinationProjectCode,
                                      handoff.destinationAudienceScope,
                                    )
                                  }}
                                >
                                  {t('cloud.managerReject')}
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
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
                    <div className={css.row}>
                      <input
                        className={css.input}
                        placeholder={t('cloud.assetPathPlaceholder')}
                        value={uploadPath}
                        disabled={busy}
                        onChange={(e) => { setUploadPath(e.target.value) }}
                      />
                      <input
                        className={css.input}
                        placeholder={t('cloud.assetContentPlaceholder')}
                        value={uploadContent}
                        disabled={busy}
                        onChange={(e) => { setUploadContent(e.target.value) }}
                      />
                      <button
                        type="button"
                        className={clsx(css.btn, css.btnPrimary)}
                        disabled={busy || !uploadPath.trim() || !uploadContent}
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
                                disabled={busy}
                                onClick={() => { void handleDownloadAsset(asset.relativePath, asset.currentDigest) }}
                              >
                                {t('cloud.assetDownload')}
                              </button>
                              <button
                                type="button"
                                className={css.btn}
                                disabled={busy}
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
                        disabled={busy}
                        onChange={(e) => { setKbQuery(e.target.value) }}
                      />
                      <select
                        className={css.select}
                        aria-label={t('cloud.kbHeading')}
                        value={kbLayer}
                        disabled={busy}
                        onChange={(e) => { setKbLayer(e.target.value as 'raw' | 'all') }}
                      >
                        <option value="raw">{t('cloud.kbLayerRaw')}</option>
                        <option value="all">{t('cloud.kbLayerAll')}</option>
                      </select>
                      <button
                        type="button"
                        className={css.btn}
                        disabled={busy || !kbQuery.trim()}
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
                          kbResult.hits.map(hit => (
                            <div key={hit.passageId} className={css.listItem}>
                              <div>
                                <div>{hit.path}</div>
                                <div className={css.muted}>{hit.text}</div>
                              </div>
                              <span className={css.badge}>{hit.layer}</span>
                            </div>
                          ))
                        )}
                      </div>
                    )}
                  </section>

                  <section className={css.section} data-testid="cloud-handoff-section">
                    <div className={css.sectionHeader}>
                      <h3 className={css.sectionTitle}>{t('cloud.handoffHeading')}</h3>
                    </div>
                    <div className={css.row}>
                      <select
                        className={css.select}
                        aria-label={t('cloud.handoffDestProject')}
                        value={handoffDestProject}
                        disabled={busy}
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
                        disabled={busy}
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
                        disabled={busy}
                        onChange={(e) => { setHandoffSummary(e.target.value); setHandoffPreview(null) }}
                      />
                      <button
                        type="button"
                        className={css.btn}
                        disabled={busy || !handoffSummary.trim()}
                        onClick={() => { void handlePreviewHandoff() }}
                      >
                        {t('cloud.handoffPreviewBtn')}
                      </button>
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
                          disabled={busy}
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
                              <span className={css.badge}>{h.status}</span>
                              {h.status === 'pending_review' && (
                                <button
                                  type="button"
                                  className={css.btn}
                                  disabled={busy}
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
                  </section>
                </>
              )}
            </>
          )}
        </main>
      </div>

      {/* Persistent cross-view composer with explicit Cloud Linux vs Local Companion switch */}
      <footer className={css.composerBar} data-testid="cloud-persistent-composer">
        <div className={css.row}>
          <span className={css.muted}>{t('cloud.execModeLabel')}</span>
          <button
            type="button"
            className={clsx(css.btn, execMode === 'cloud' && css.btnPrimary)}
            data-testid="exec-mode-cloud"
            onClick={() => { setExecMode('cloud') }}
          >
            {t('cloud.execModeCloud')}
          </button>
          <button
            type="button"
            className={clsx(css.btn, execMode === 'local' && css.btnPrimary)}
            data-testid="exec-mode-local"
            onClick={() => { setExecMode('local') }}
          >
            {t('cloud.execModeLocal')}
          </button>

          {execMode === 'cloud' ? (
            <select
              className={css.select}
              aria-label={t('cloud.selectTarget')}
              data-testid="cloud-target-select"
              value={selectedTargetKey}
              disabled={sending || selectableTargets.length === 0}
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
          ) : (
            <select
              className={css.select}
              aria-label={t('cloud.selectLocalFolder')}
              data-testid="cloud-local-ws-select"
              value={selectedLocalWsId}
              disabled={sending || localWorkspaces.length === 0}
              onChange={(e) => { setSelectedLocalWsId(e.target.value) }}
            >
              {localWorkspaces.length === 0 ? (
                <option value="">{t('cloud.noLocalFolderForLocalMode')}</option>
              ) : (
                localWorkspaces.map(ws => (
                  <option key={ws.workspaceId} value={ws.workspaceId}>{ws.title}</option>
                ))
              )}
            </select>
          )}
        </div>
        {hasUnqualifiedStandingTeam && (
          <div className={css.muted} data-testid="standing-team-unqualified-notice">
            {t('cloud.standingTeamUnqualified')}
          </div>
        )}
        <div className={css.row}>
          <textarea
            className={css.textarea}
            rows={2}
            placeholder={t('cloud.composerPlaceholder')}
            value={draft}
            disabled={sending}
            onChange={(e) => {
              const nextVal = e.target.value
              setDraftByProject(prev => ({ ...prev, [projectCode]: nextVal }))
            }}
          />
          <button
            type="button"
            className={clsx(css.btn, css.btnPrimary)}
            data-testid="cloud-composer-send"
            disabled={sending || !draft.trim()}
            onClick={() => { void handleComposerSubmit() }}
          >
            {sending ? t('composer.sending') : t('composer.send')}
          </button>
        </div>
      </footer>
    </>
  )
}

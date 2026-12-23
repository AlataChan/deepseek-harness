/**
 * Cold-safe AI Employee Workbench view covering pending confirmations (clarifications vs live approvals),
 * active tasks, recent results, preview-gated scheduled work, and verifiable access/channel state.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  AssistantProfileId,
  CreateEmployeeScheduleRequest,
  EmployeeChannelAccessView,
  EmployeeOrgHandoffRecord,
  EmployeeOrgHandoffState,
  EmployeePendingConfirmationItem,
  EmployeeScheduleDestinationKind,
  EmployeeScheduleItemView,
  EmployeeSchedulePreview,
  EmployeeScheduleTimingInput,
  EmployeeWorkbenchSnapshot,
  PreviewEmployeeScheduleRequest,
  ResolveEmployeeOrgHandoffShareResult,
} from '@deepseek-ai/dsh-experimental-assistant-registry/types'
import type { AssistantLocaleKey } from './locales.ts'
import { defaultLocalTimeZone, defaultTomorrowDate } from './workbench-defaults.ts'
import css from './AssistantDetailDrawer.module.css'

/** Soft refresh interval (ms) while the employee workbench tab is mounted and visible. */
export const WORKBENCH_POLL_INTERVAL_MS = 5_000

/** Properties for the EmployeeWorkbenchPanel component. */
export interface EmployeeWorkbenchPanelProps {
  /** Owning employee profile identifier. */
  profileId: AssistantProfileId
  /** Cold-safe loader returning the employee's current workbench snapshot. */
  loadWorkbench: (profileId: AssistantProfileId) => Promise<EmployeeWorkbenchSnapshot>
  /** Preview a proposed schedule before saving. */
  onPreviewSchedule?: ((request: PreviewEmployeeScheduleRequest) => Promise<EmployeeSchedulePreview>) | undefined
  /** Persist a previewed schedule. */
  onCreateSchedule?: ((request: CreateEmployeeScheduleRequest) => Promise<EmployeeScheduleItemView>) | undefined
  /** Pause or resume an employee-bound schedule. */
  onSetScheduleActive?:
    | ((
      profileId: AssistantProfileId,
      scheduleId: string,
      active: boolean,
      expectedUpdatedAt?: string | null,
    ) => Promise<EmployeeScheduleItemView>)
    | undefined
  /** Delete an employee-bound schedule. */
  onDeleteSchedule?:
    | ((profileId: AssistantProfileId, scheduleId: string, expectedUpdatedAt?: string | null) => Promise<void>)
    | undefined
  /** Open a bound session directly when the user acts on a confirmation, task, or result. */
  onOpenSession?: ((sessionId: SessionId) => void) | undefined
  /** Resolve an explicit result-sharing choice for one completed cross-member organization handoff. */
  onResolveOrgHandoffShare?:
    | ((
      handoffId: string,
      choice: 'share' | 'withhold',
      callerOrganizationId: string,
    ) => Promise<ResolveEmployeeOrgHandoffShareResult>)
    | undefined
  /** Assistants namespace translator. */
  t: (key: AssistantLocaleKey) => string
}

const ISO_WEEKDAYS: readonly { readonly value: number; readonly key: AssistantLocaleKey }[] = [
  { value: 1, key: 'workbenchWeekdayMon' },
  { value: 2, key: 'workbenchWeekdayTue' },
  { value: 3, key: 'workbenchWeekdayWed' },
  { value: 4, key: 'workbenchWeekdayThu' },
  { value: 5, key: 'workbenchWeekdayFri' },
  { value: 6, key: 'workbenchWeekdaySat' },
  { value: 7, key: 'workbenchWeekdaySun' },
]

function channelNameKey(channel: EmployeeChannelAccessView['channel']): AssistantLocaleKey {
  if (channel === 'feishu') return 'workbenchChannelFeishu'
  if (channel === 'dingtalk') return 'workbenchChannelDingtalk'
  return 'workbenchChannelWechat'
}

function destinationLabelKey(kind: EmployeeScheduleDestinationKind): AssistantLocaleKey {
  return kind === 'new' ? 'workbenchScheduleDestNewConv' : 'workbenchScheduleDestEmployeeConv'
}

function handoffStateLocaleKey(state: EmployeeOrgHandoffState): AssistantLocaleKey {
  switch (state) {
    case 'handed_off': return 'workbenchHandoffStateHandedOff'
    case 'completed_pending_share_choice': return 'workbenchHandoffStatePendingChoice'
    case 'delivered': return 'workbenchHandoffStateDelivered'
    case 'withheld': return 'workbenchHandoffStateWithheld'
    case 'revoked': return 'workbenchHandoffStateRevoked'
  }
}

/**
 * Employee workbench tab rendering pending confirmations first, active tasks, recent results,
 * preview-gated scheduled work, and verifiable capability/channel access.
 * @param props - workbench loaders, schedule actions, session opener, and translator.
 * @returns rendered workbench sections.
 */
export function EmployeeWorkbenchPanel({
  profileId,
  loadWorkbench,
  onPreviewSchedule,
  onCreateSchedule,
  onSetScheduleActive,
  onDeleteSchedule,
  onOpenSession,
  onResolveOrgHandoffShare,
  t,
}: EmployeeWorkbenchPanelProps) {
  const [snapshot, setSnapshot] = useState<EmployeeWorkbenchSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(false)
  const [stale, setStale] = useState(false)
  const [checkingItemId, setCheckingItemId] = useState<string | null>(null)
  const [resolvedNotice, setResolvedNotice] = useState<string | null>(null)

  const [showScheduleForm, setShowScheduleForm] = useState(false)
  const [schedTitle, setSchedTitle] = useState('')
  const [schedPrompt, setSchedPrompt] = useState('')
  const [schedKind, setSchedKind] = useState<'at' | 'daily' | 'weekly'>('daily')
  const [schedDate, setSchedDate] = useState(defaultTomorrowDate)
  const [schedWeekday, setSchedWeekday] = useState(1)
  const [schedTime, setSchedTime] = useState('09:00')
  const [schedTimeZone, setSchedTimeZone] = useState(defaultLocalTimeZone)
  const [schedWorkspace, setSchedWorkspace] = useState('')
  const [schedDestination, setSchedDestination] = useState<EmployeeScheduleDestinationKind>('new_once')
  const [preview, setPreview] = useState<EmployeeSchedulePreview | null>(null)
  const [scheduleBusy, setScheduleBusy] = useState(false)
  const [scheduleError, setScheduleError] = useState<string | null>(null)
  const [mutatingScheduleId, setMutatingScheduleId] = useState<string | null>(null)
  const [mutatingHandoffId, setMutatingHandoffId] = useState<string | null>(null)
  const [handoffError, setHandoffError] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const requestSeqRef = useRef(0)
  const hasSnapshotRef = useRef(false)
  const inFlightRef = useRef(false)

  const fetchSnapshot = useCallback(async (isInitial: boolean) => {
    if (!isInitial && inFlightRef.current) return null
    inFlightRef.current = true
    const seq = ++requestSeqRef.current
    if (isInitial) {
      setLoading(true)
      setLoadError(false)
    }
    try {
      const next = await loadWorkbench(profileId)
      if (!mountedRef.current || seq !== requestSeqRef.current) return null
      setSnapshot(next)
      hasSnapshotRef.current = true
      setLoadError(false)
      setStale(false)
      setLoading(false)
      return next
    } catch {
      if (!mountedRef.current || seq !== requestSeqRef.current) return null
      setLoading(false)
      if (hasSnapshotRef.current) {
        setStale(true)
      } else {
        setLoadError(true)
      }
      return null
    } finally {
      if (seq === requestSeqRef.current) {
        inFlightRef.current = false
      }
    }
  }, [loadWorkbench, profileId])

  useEffect(() => {
    mountedRef.current = true
    hasSnapshotRef.current = false
    setSnapshot(null)
    setStale(false)
    setLoadError(false)
    setResolvedNotice(null)
    void fetchSnapshot(true)
    const timer = window.setInterval(() => {
      void fetchSnapshot(false)
    }, WORKBENCH_POLL_INTERVAL_MS)
    return () => {
      mountedRef.current = false
      requestSeqRef.current++
      inFlightRef.current = false
      window.clearInterval(timer)
    }
  }, [fetchSnapshot])

  const handleOpenConfirmation = async (item: EmployeePendingConfirmationItem) => {
    if (checkingItemId !== null) return
    setCheckingItemId(item.id)
    setResolvedNotice(null)
    try {
      const fresh = await loadWorkbench(profileId)
      if (!mountedRef.current) return
      setSnapshot(fresh)
      hasSnapshotRef.current = true
      setStale(false)
      const stillPending = fresh.pendingConfirmations.some(
        candidate => candidate.id === item.id && candidate.kind === item.kind,
      )
      if (!stillPending) {
        setResolvedNotice(t('workbenchItemAlreadyResolved'))
        return
      }
      onOpenSession?.(item.sessionId)
    } catch {
      if (mountedRef.current) setStale(true)
    } finally {
      if (mountedRef.current) setCheckingItemId(null)
    }
  }

  const buildScheduleRequest = (): PreviewEmployeeScheduleRequest => {
    const timing: EmployeeScheduleTimingInput = schedKind === 'at'
      ? { kind: 'at', at: new Date(`${schedDate}T${schedTime}:00`).toISOString() }
      : schedKind === 'weekly'
        ? { kind: 'weekly', weekdays: [schedWeekday], time: schedTime, timeZone: schedTimeZone }
        : { kind: 'daily', time: schedTime, timeZone: schedTimeZone }
    const trimmedWorkspace = schedWorkspace.trim()
    return {
      profileId,
      title: schedTitle.trim(),
      prompt: schedPrompt.trim(),
      timing,
      ...(trimmedWorkspace ? { workspacePath: trimmedWorkspace } : {}),
      destinationKind: schedDestination,
    }
  }

  const clearPreview = () => {
    setPreview(null)
    setScheduleError(null)
  }

  const handlePreviewSchedule = async () => {
    if (!onPreviewSchedule || scheduleBusy) return
    setScheduleBusy(true)
    setScheduleError(null)
    try {
      const nextPreview = await onPreviewSchedule(buildScheduleRequest())
      if (mountedRef.current) setPreview(nextPreview)
    } catch (error) {
      if (mountedRef.current) {
        setPreview(null)
        setScheduleError(error instanceof Error && error.message ? error.message : t('operationFailed'))
      }
    } finally {
      if (mountedRef.current) setScheduleBusy(false)
    }
  }

  const handleConfirmSchedule = async () => {
    if (!onCreateSchedule || !preview || scheduleBusy) return
    setScheduleBusy(true)
    setScheduleError(null)
    try {
      await onCreateSchedule(buildScheduleRequest())
      if (!mountedRef.current) return
      setShowScheduleForm(false)
      setSchedTitle('')
      setSchedPrompt('')
      setPreview(null)
      await fetchSnapshot(false)
    } catch (error) {
      if (mountedRef.current) {
        setScheduleError(error instanceof Error && error.message ? error.message : t('operationFailed'))
      }
    } finally {
      if (mountedRef.current) setScheduleBusy(false)
    }
  }

  const handleToggleSchedule = async (item: EmployeeScheduleItemView) => {
    if (!onSetScheduleActive || mutatingScheduleId !== null) return
    setMutatingScheduleId(item.scheduleId)
    setScheduleError(null)
    try {
      await onSetScheduleActive(profileId, item.scheduleId, item.status !== 'active', item.updatedAt)
      if (mountedRef.current) await fetchSnapshot(false)
    } catch {
      if (mountedRef.current) setScheduleError(t('operationFailed'))
    } finally {
      if (mountedRef.current) setMutatingScheduleId(null)
    }
  }

  const handleDeleteSchedule = async (item: EmployeeScheduleItemView) => {
    if (!onDeleteSchedule || mutatingScheduleId !== null) return
    setMutatingScheduleId(item.scheduleId)
    setScheduleError(null)
    try {
      await onDeleteSchedule(profileId, item.scheduleId, item.updatedAt)
      if (mountedRef.current) await fetchSnapshot(false)
    } catch {
      if (mountedRef.current) setScheduleError(t('operationFailed'))
    } finally {
      if (mountedRef.current) setMutatingScheduleId(null)
    }
  }

  const handleResolveOrgHandoff = async (handoff: EmployeeOrgHandoffRecord, choice: 'share' | 'withhold') => {
    if (!onResolveOrgHandoffShare || mutatingHandoffId !== null) return
    setMutatingHandoffId(handoff.handoffId)
    setHandoffError(null)
    try {
      await onResolveOrgHandoffShare(handoff.handoffId, choice, handoff.organizationId)
      if (mountedRef.current) await fetchSnapshot(false)
    } catch (error) {
      if (mountedRef.current) {
        setHandoffError(error instanceof Error && error.message ? error.message : t('operationFailed'))
      }
    } finally {
      if (mountedRef.current) setMutatingHandoffId(null)
    }
  }

  if (loading && snapshot === null) {
    return (
      <div className={css.workbenchRoot} data-testid="employee-workbench-loading">
        <div className={css.statusRow}>
          <span className={css.statusText}>{t('workbenchLoading')}</span>
        </div>
      </div>
    )
  }

  if (loadError && snapshot === null) {
    return (
      <div className={css.workbenchRoot} data-testid="employee-workbench-error">
        <div className={css.alert} role="alert">{t('workbenchLoadFailed')}</div>
        <div>
          <button
            type="button"
            className={css.secondaryButton}
            data-testid="workbench-retry-button"
            onClick={() => { void fetchSnapshot(true) }}
          >
            {t('workbenchRetry')}
          </button>
        </div>
      </div>
    )
  }

  if (snapshot === null) return null

  const { access } = snapshot
  const allowedPaths = access.effectiveAllowedPaths ?? []
  const allowedTools = access.effectiveAllowedTools ?? []

  return (
    <div className={css.workbenchRoot} data-testid="employee-workbench">
      <div className={css.workbenchToolbar}>
        <span className={css.groupHint}>{t('workbenchReadOnlyNotice')}</span>
        <button
          type="button"
          className={css.secondaryButton}
          data-testid="workbench-refresh-button"
          onClick={() => { void fetchSnapshot(false) }}
        >
          {t('workbenchRefresh')}
        </button>
      </div>

      {stale && (
        <div className={css.conflictBox} role="alert" data-testid="workbench-stale-banner">
          <p className={css.conflictMessage}>{t('workbenchStaleNotice')}</p>
          <div className={css.conflictActions}>
            <button
              type="button"
              className={css.secondaryButton}
              data-testid="workbench-retry-button"
              onClick={() => { void fetchSnapshot(false) }}
            >
              {t('workbenchRetry')}
            </button>
          </div>
        </div>
      )}

      {snapshot.dispatchSuspended && (
        <div className={css.conflictBox} role="status" data-testid="workbench-dispatch-suspended">
          <p className={css.conflictMessage}>{t('workbenchDispatchSuspended')}</p>
        </div>
      )}

      {resolvedNotice && (
        <div className={css.statusRow} role="status" data-testid="workbench-item-resolved-notice">
          <span className={css.statusText}>{resolvedNotice}</span>
        </div>
      )}

      {/* 1. Needs your confirmation */}
      <section className={css.workbenchSection} data-testid="workbench-section-confirmations">
        <div className={css.workbenchSectionHeader}>
          <span className={css.groupTitle}>{t('workbenchSectionConfirmations')}</span>
          <span className={css.badge}>{snapshot.pendingConfirmations.length}</span>
        </div>
        {snapshot.pendingConfirmations.length === 0 ? (
          <span className={css.groupHint}>{t('workbenchEmptyConfirmations')}</span>
        ) : (
          <div className={css.workbenchList}>
            {snapshot.pendingConfirmations.map(item => (
              <div
                key={`${item.kind}:${item.id}`}
                className={css.workbenchItem}
                data-testid={`workbench-confirmation-${item.kind}`}
              >
                <div className={css.workbenchItemTop}>
                  <p className={css.workbenchItemTitle}>
                    {item.kind === 'clarification' ? item.question : item.toolName}
                  </p>
                  <span className={item.kind === 'tool_approval' ? css.warnBadge : css.badge}>
                    {item.kind === 'tool_approval'
                      ? t('workbenchConfirmationToolApproval')
                      : t('workbenchConfirmationClarification')}
                  </span>
                </div>
                {item.kind === 'tool_approval' && item.reason && (
                  <p className={css.workbenchItemBody}>{item.reason}</p>
                )}
                <div className={css.workbenchItemActions}>
                  <button
                    type="button"
                    className={css.primaryButton}
                    data-testid={`workbench-open-confirmation-${item.id}`}
                    disabled={checkingItemId !== null}
                    onClick={() => { void handleOpenConfirmation(item) }}
                  >
                    {checkingItemId === item.id ? t('workbenchCheckingItem') : t('workbenchOpenConfirmation')}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 2. Active tasks */}
      <section className={css.workbenchSection} data-testid="workbench-section-active-tasks">
        <div className={css.workbenchSectionHeader}>
          <span className={css.groupTitle}>{t('workbenchSectionActiveTasks')}</span>
          <span className={css.badge}>{snapshot.activeTasks.length}</span>
        </div>
        {snapshot.activeTasks.length === 0 ? (
          <span className={css.groupHint}>{t('workbenchEmptyActiveTasks')}</span>
        ) : (
          <div className={css.workbenchList}>
            {snapshot.activeTasks.map(task => (
              <div key={task.sessionId} className={css.workbenchItem}>
                <div className={css.workbenchItemTop}>
                  <p className={css.workbenchItemTitle}>{task.title}</p>
                  <span className={css.badge}>{t('workbenchStatusRunning')}</span>
                </div>
                {task.cwd && <span className={css.groupHint}>{task.cwd}</span>}
                {onOpenSession && (
                  <div className={css.workbenchItemActions}>
                    <button
                      type="button"
                      className={css.secondaryButton}
                      onClick={() => { onOpenSession(task.sessionId) }}
                    >
                      {t('workbenchOpenSession')}
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 3. Recent results */}
      <section className={css.workbenchSection} data-testid="workbench-section-recent-results">
        <div className={css.workbenchSectionHeader}>
          <span className={css.groupTitle}>{t('workbenchSectionRecentResults')}</span>
          <span className={css.badge}>{snapshot.recentResults.length}</span>
        </div>
        {snapshot.recentResults.length === 0 ? (
          <span className={css.groupHint}>{t('workbenchEmptyRecentResults')}</span>
        ) : (
          <div className={css.workbenchList}>
            {snapshot.recentResults.map(result => (
              <div key={`${result.source}:${result.sessionId}`} className={css.workbenchItem}>
                <div className={css.workbenchItemTop}>
                  <p className={css.workbenchItemTitle}>{result.title}</p>
                  {result.outcome === 'uncertain' && (
                    <span className={css.warnBadge}>{t('workbenchScheduleUncertain')}</span>
                  )}
                </div>
                {result.cwd && <span className={css.groupHint}>{result.cwd}</span>}
                {onOpenSession && (
                  <div className={css.workbenchItemActions}>
                    <button
                      type="button"
                      className={css.secondaryButton}
                      onClick={() => { onOpenSession(result.sessionId) }}
                    >
                      {t('workbenchOpenSession')}
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 4. Scheduled work */}
      <section className={css.workbenchSection} data-testid="workbench-section-schedules">
        <div className={css.workbenchSectionHeader}>
          <span className={css.groupTitle}>{t('workbenchSectionSchedules')}</span>
          {onPreviewSchedule && onCreateSchedule && (
            <button
              type="button"
              className={css.secondaryButton}
              data-testid="workbench-new-schedule-toggle"
              onClick={() => {
                setShowScheduleForm(prev => !prev)
                clearPreview()
              }}
            >
              {showScheduleForm ? t('workbenchScheduleCancelNew') : t('workbenchScheduleNew')}
            </button>
          )}
        </div>

        {scheduleError && <div className={css.alert} role="alert">{scheduleError}</div>}

        {showScheduleForm && onPreviewSchedule && onCreateSchedule && (
          <div className={css.editorForm} data-testid="workbench-schedule-form">
            <label className={css.field}>
              <span className={css.label}>{t('workbenchScheduleTitle')}</span>
              <input
                type="text"
                className={css.input}
                data-testid="schedule-title-input"
                value={schedTitle}
                placeholder={t('workbenchScheduleTitlePlaceholder')}
                onChange={(event) => {
                  setSchedTitle(event.target.value)
                  clearPreview()
                }}
              />
            </label>
            <label className={css.field}>
              <span className={css.label}>{t('workbenchSchedulePrompt')}</span>
              <textarea
                className={css.textarea}
                rows={3}
                data-testid="schedule-prompt-input"
                value={schedPrompt}
                placeholder={t('workbenchSchedulePromptPlaceholder')}
                onChange={(event) => {
                  setSchedPrompt(event.target.value)
                  clearPreview()
                }}
              />
            </label>
            <div className={css.scheduleGrid}>
              <label className={css.field}>
                <span className={css.label}>{t('workbenchScheduleFrequency')}</span>
                <select
                  className={css.select}
                  data-testid="schedule-frequency-select"
                  value={schedKind}
                  onChange={(event) => {
                    setSchedKind(event.target.value as 'at' | 'daily' | 'weekly')
                    clearPreview()
                  }}
                >
                  <option value="at">{t('workbenchScheduleOneShot')}</option>
                  <option value="daily">{t('workbenchScheduleDaily')}</option>
                  <option value="weekly">{t('workbenchScheduleWeekly')}</option>
                </select>
              </label>

              {schedKind === 'at' && (
                <label className={css.field}>
                  <span className={css.label}>{t('workbenchScheduleDate')}</span>
                  <input
                    type="date"
                    className={css.input}
                    data-testid="schedule-date-input"
                    value={schedDate}
                    onChange={(event) => {
                      setSchedDate(event.target.value)
                      clearPreview()
                    }}
                  />
                </label>
              )}

              {schedKind === 'weekly' && (
                <label className={css.field}>
                  <span className={css.label}>{t('workbenchScheduleWeekday')}</span>
                  <select
                    className={css.select}
                    data-testid="schedule-weekday-select"
                    value={String(schedWeekday)}
                    onChange={(event) => {
                      setSchedWeekday(Number(event.target.value))
                      clearPreview()
                    }}
                  >
                    {ISO_WEEKDAYS.map(day => (
                      <option key={day.value} value={String(day.value)}>{t(day.key)}</option>
                    ))}
                  </select>
                </label>
              )}

              <label className={css.field}>
                <span className={css.label}>{t('workbenchScheduleTime')}</span>
                <input
                  type="time"
                  className={css.input}
                  data-testid="schedule-time-input"
                  value={schedTime}
                  onChange={(event) => {
                    setSchedTime(event.target.value)
                    clearPreview()
                  }}
                />
              </label>

              <label className={css.field}>
                <span className={css.label}>{t('workbenchScheduleTimeZone')}</span>
                <input
                  type="text"
                  className={css.input}
                  data-testid="schedule-timezone-input"
                  value={schedTimeZone}
                  onChange={(event) => {
                    setSchedTimeZone(event.target.value)
                    clearPreview()
                  }}
                />
              </label>
            </div>

            <div className={css.scheduleGrid}>
              <label className={css.field}>
                <span className={css.label}>{t('workbenchScheduleWorkspace')}</span>
                <input
                  type="text"
                  className={css.input}
                  data-testid="schedule-workspace-input"
                  value={schedWorkspace}
                  placeholder={t('workbenchScheduleWorkspacePlaceholder')}
                  onChange={(event) => {
                    setSchedWorkspace(event.target.value)
                    clearPreview()
                  }}
                />
              </label>

              <label className={css.field}>
                <span className={css.label}>{t('workbenchScheduleDestination')}</span>
                <select
                  className={css.select}
                  data-testid="schedule-destination-select"
                  value={schedDestination}
                  onChange={(event) => {
                    setSchedDestination(event.target.value as EmployeeScheduleDestinationKind)
                    clearPreview()
                  }}
                >
                  <option value="new_once">{t('workbenchScheduleDestEmployeeConv')}</option>
                  <option value="new">{t('workbenchScheduleDestNewConv')}</option>
                </select>
              </label>
            </div>

            <span className={css.groupHint}>{t('workbenchSchedulePreviewHint')}</span>

            {preview && (
              <div className={css.previewCard} data-testid="schedule-preview-card">
                <span className={css.groupTitle}>{t('workbenchSchedulePreviewTitle')}</span>
                <span className={css.groupSummary}>{t('workbenchScheduleTimeZone')}: {preview.timeZone}</span>
                <span className={css.groupSummary}>{t('workbenchScheduleNextRun')}: {preview.nextRunAt}</span>
                <span className={css.groupSummary}>
                  {t('workbenchScheduleLocation')}: {preview.executionLocation.workspacePath ?? t('workbenchScheduleWorkspaceUnset')}
                </span>
                <span className={css.groupSummary}>
                  {t('workbenchScheduleDestinationLabel')}: {t(destinationLabelKey(preview.destination.kind))} ({preview.destination.employeeName})
                </span>
              </div>
            )}

            <div className={css.editorActions}>
              <button
                type="button"
                className={css.secondaryButton}
                data-testid="schedule-preview-button"
                disabled={scheduleBusy || !schedTitle.trim() || !schedPrompt.trim()}
                onClick={() => { void handlePreviewSchedule() }}
              >
                {t('workbenchSchedulePreviewBtn')}
              </button>
              <button
                type="button"
                className={css.primaryButton}
                data-testid="schedule-confirm-button"
                disabled={scheduleBusy || preview === null}
                onClick={() => { void handleConfirmSchedule() }}
              >
                {t('workbenchScheduleConfirmEnable')}
              </button>
            </div>
          </div>
        )}

        {snapshot.schedules.length === 0 ? (
          <span className={css.groupHint}>{t('workbenchEmptySchedules')}</span>
        ) : (
          <div className={css.workbenchList}>
            {snapshot.schedules.map(item => (
              <div key={item.scheduleId} className={css.workbenchItem} data-testid={`workbench-schedule-${item.scheduleId}`}>
                <div className={css.workbenchItemTop}>
                  <p className={css.workbenchItemTitle}>{item.title}</p>
                  <span className={css.badge}>
                    {item.status === 'active'
                      ? t('workbenchScheduleActive')
                      : item.status === 'paused'
                        ? t('workbenchSchedulePaused')
                        : t('workbenchScheduleEnded')}
                  </span>
                </div>
                <div className={css.workbenchItemMeta}>
                  <span>{t('workbenchScheduleNextRun')}: {item.nextRunAt}</span>
                  <span>{t('workbenchScheduleTimeZone')}: {item.timeZone}</span>
                  <span>
                    {t('workbenchScheduleLocation')}: {item.workspacePath ?? t('workbenchScheduleWorkspaceUnset')}
                  </span>
                </div>
                {item.lastOutcome === 'uncertain' && (
                  <span className={css.warnBadge} data-testid="schedule-uncertain-badge">
                    {t('workbenchScheduleUncertain')}
                  </span>
                )}
                <div className={css.workbenchItemActions}>
                  {onSetScheduleActive && item.status !== 'ended' && (
                    <button
                      type="button"
                      className={css.secondaryButton}
                      data-testid={`schedule-toggle-${item.scheduleId}`}
                      disabled={mutatingScheduleId !== null}
                      onClick={() => { void handleToggleSchedule(item) }}
                    >
                      {item.status === 'active' ? t('workbenchSchedulePause') : t('workbenchScheduleResume')}
                    </button>
                  )}
                  {onDeleteSchedule && (
                    <button
                      type="button"
                      className={css.secondaryButton}
                      data-testid={`schedule-delete-${item.scheduleId}`}
                      disabled={mutatingScheduleId !== null}
                      onClick={() => { void handleDeleteSchedule(item) }}
                    >
                      {t('workbenchScheduleDelete')}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 5. Access & messaging channels */}
      <section className={css.workbenchSection} data-testid="workbench-section-access">
        <div className={css.workbenchSectionHeader}>
          <span className={css.groupTitle}>{t('workbenchSectionAccess')}</span>
        </div>

        <div className={css.accessRow}>
          <span className={css.label}>{t('workbenchAccessFolders')}</span>
          <span className={css.groupSummary}>
            {allowedPaths.length > 0
              ? allowedPaths.join(', ')
              : t('workbenchAccessAllFolders')}
          </span>
        </div>

        <div className={css.accessRow}>
          <div className={css.workbenchItemMeta}>
            <span>
              {t('workbenchAccessTerminal')}: {access.allowTerminal ? t('workbenchAccessAllowed') : t('workbenchAccessDenied')}
            </span>
            <span>
              {t('workbenchAccessSubagents')}: {access.allowSubagents ? t('workbenchAccessAllowed') : t('workbenchAccessDenied')}
            </span>
          </div>
        </div>

        <div className={css.accessRow}>
          <span className={css.label}>{t('workbenchAccessTools')}</span>
          <span className={css.groupSummary}>
            {access.sessionTools.length > 0
              ? access.sessionTools.join(', ')
              : allowedTools.length > 0
                ? allowedTools.join(', ')
                : t('workbenchToolsPolicyUnrestricted')}
          </span>
        </div>

        <div className={css.accessRow} data-testid="workbench-access-skills">
          <span className={css.label}>{t('workbenchAccessSkills')}</span>
          {access.skillsState === 'pre_launch_unverified' ? (
            <span className={css.groupHint}>{t('workbenchSkillsPreLaunchNotice')}</span>
          ) : access.sessionSkills.length > 0 ? (
            <div className={css.channelBadges}>
              {access.sessionSkills.map(skill => (
                <span key={skill.name} className={css.badge}>{skill.name}</span>
              ))}
            </div>
          ) : (
            <span className={css.groupHint}>{t('workbenchSkillsVerifiedEmpty')}</span>
          )}
        </div>

        <div className={css.accessRow} data-testid="workbench-channels">
          <span className={css.label}>{t('workbenchChannelsTitle')}</span>
          <div className={css.workbenchList}>
            {access.channels.map(ch => (
              <div
                key={ch.channel}
                className={css.workbenchItem}
                data-testid={`workbench-channel-${ch.channel}`}
              >
                <div className={css.workbenchItemTop}>
                  <p className={css.workbenchItemTitle}>{t(channelNameKey(ch.channel))}</p>
                  {ch.status === 'deferred' && (
                    <span className={css.badge}>{t('workbenchChannelDeferred')}</span>
                  )}
                </div>
                {ch.status !== 'deferred' && (
                  <div className={css.channelBadges}>
                    <span className={css.badge}>
                      {ch.connected ? t('workbenchChannelConnected') : t('workbenchChannelNotConnected')}
                    </span>
                    <span className={ch.routed ? css.badge : css.warnBadge}>
                      {ch.routed ? t('workbenchChannelRouted') : t('workbenchChannelNotRouted')}
                    </span>
                    <span className={ch.authorized ? css.badge : css.warnBadge}>
                      {ch.authorized ? t('workbenchChannelAuthorized') : t('workbenchChannelNotAuthorized')}
                    </span>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      </section>

      {snapshot.orgHandoffs.length > 0 && (
        <section className={css.workbenchSection} data-testid="workbench-section-org-handoffs">
          <div className={css.workbenchSectionHeader}>
            <span className={css.groupTitle}>{t('workbenchSectionOrgHandoffs')}</span>
            <span className={css.badge}>{snapshot.orgHandoffs.length}</span>
          </div>
          {handoffError && <div className={css.alert} role="alert">{handoffError}</div>}
          <div className={css.workbenchList}>
            {snapshot.orgHandoffs.map(handoff => (
              <div
                key={handoff.handoffId}
                className={css.workbenchItem}
                data-testid={`workbench-handoff-${handoff.handoffId}`}
              >
                <div className={css.workbenchItemTop}>
                  <p className={css.workbenchItemTitle}>{handoff.task}</p>
                  <span className={handoff.state === 'revoked' ? css.warnBadge : css.badge}>
                    {t(handoffStateLocaleKey(handoff.state))}
                  </span>
                </div>
                <div className={css.workbenchItemMeta}>
                  <span>{t('workbenchHandoffRequester')}: {handoff.requester.memberId}</span>
                  <span>{t('workbenchHandoffAssignee')}: {handoff.assignee.memberId}</span>
                  <span>{t('workbenchHandoffInputs')}: {handoff.permittedInputs.length}</span>
                  <span>{t('workbenchHandoffDestination')}: {handoff.resultDestination.destinationId}</span>
                </div>
                {handoff.resultSummary && <p className={css.workbenchItemBody}>{handoff.resultSummary}</p>}
                {handoff.state === 'completed_pending_share_choice' && onResolveOrgHandoffShare && (
                  <div className={css.workbenchItemActions}>
                    <button
                      type="button"
                      className={css.secondaryButton}
                      data-testid={`handoff-withhold-${handoff.handoffId}`}
                      disabled={mutatingHandoffId !== null}
                      onClick={() => { void handleResolveOrgHandoff(handoff, 'withhold') }}
                    >
                      {t('workbenchHandoffWithhold')}
                    </button>
                    <button
                      type="button"
                      className={css.primaryButton}
                      data-testid={`handoff-share-${handoff.handoffId}`}
                      disabled={mutatingHandoffId !== null}
                      onClick={() => { void handleResolveOrgHandoff(handoff, 'share') }}
                    >
                      {t('workbenchHandoffShareConfirm')}
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  )
}

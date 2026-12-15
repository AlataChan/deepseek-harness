/**
 * Authenticated Desktop section for cloud task progress, bounded inbound attachments,
 * immutable versioned artifacts, digest-verified local import & continuation,
 * and submitting project-owner publication requests to a bound group.
 *
 * Works strictly via the enrolled member device identity (independent of static Team Room config).
 *
 * @module @deepseek-ai/dsh-experimental-desktop-im/client/CloudTasksArtifactsSection
 */

import { useCallback, useEffect, useState } from 'react'
import type {
  CloudArtifactImportInput,
  CloudArtifactImportResult,
  CloudArtifactVersionClient,
  CloudAuthorizedTaskClient,
  CloudClarificationAnswerResultClient,
  CloudClarificationClient,
  CloudContinuationRecordClient,
  CloudOrgConnectionSummary,
  CloudProjectPublicationRecordClient,
  CloudProjectPublicationRequestInput,
} from '../cloud-publish-schema.ts'
import type { ImLocaleKey } from './locales.ts'
import css from './ImSettings.module.css'

type Translation = (key: ImLocaleKey) => string

/** Companion operations required for authenticated cloud tasks, artifact downloads, local continuations, and publication submission. */
export interface CloudTasksArtifactsActions {
  pickDirectory(this: void): Promise<string | null>
  listTasks(this: void, filter?: { readonly projectCode?: string | undefined }): Promise<readonly CloudAuthorizedTaskClient[]>
  getTask(this: void, taskId: string): Promise<CloudAuthorizedTaskClient>
  listArtifacts(this: void, filter?: {
    readonly taskId?: string | undefined
    readonly projectCode?: string | undefined
  }): Promise<readonly CloudArtifactVersionClient[]>
  importArtifact(this: void, input: CloudArtifactImportInput): Promise<CloudArtifactImportResult>
  listContinuations(this: void, filter?: {
    readonly taskId?: string | undefined
    readonly projectCode?: string | undefined
  }): Promise<readonly CloudContinuationRecordClient[]>
  startLocalContinuation(this: void, continuationId: string): Promise<CloudContinuationRecordClient>
  requestProjectPublication(this: void, input: CloudProjectPublicationRequestInput): Promise<{
    readonly record: CloudProjectPublicationRecordClient
    readonly idempotentReplay: boolean
  }>
  listClarifications?(this: void, filter?: {
    readonly projectCode?: string | undefined
    readonly taskId?: string | undefined
    readonly state?: 'pending' | 'answered' | 'expired' | 'cancelled' | undefined
  }): Promise<readonly CloudClarificationClient[]>
  answerClarification?(this: void, input: {
    readonly clarificationId: string
    readonly answerText: string
  }): Promise<CloudClarificationAnswerResultClient>
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  return `${(bytes / 1024).toFixed(1)} KB`
}

function executionStatusKey(status: CloudAuthorizedTaskClient['executionStatus']): ImLocaleKey {
  switch (status) {
    case 'admitted': return 'cloudTaskStatusAdmitted'
    case 'completed': return 'cloudTaskStatusCompleted'
    case 'failed': return 'cloudTaskStatusFailed'
    case 'cancelled': return 'cloudTaskStatusCancelled'
  }
}

function deliveryStatusKey(status: CloudAuthorizedTaskClient['deliveryStatus']): ImLocaleKey {
  switch (status) {
    case 'pending': return 'cloudTaskDeliveryPending'
    case 'sent': return 'cloudTaskDeliverySent'
    case 'unknown': return 'cloudTaskDeliveryUnknown'
    case 'suppressed': return 'cloudTaskDeliverySuppressed'
  }
}

function receiptKindKey(kind: CloudAuthorizedTaskClient['deliveryReceiptKind']): ImLocaleKey {
  switch (kind) {
    case 'platform_message_id': return 'cloudTaskReceiptPlatformMsgId'
    case 'platform_accepted': return 'cloudTaskReceiptPlatformAccepted'
    case 'recipient_confirmed': return 'cloudTaskReceiptRecipientConfirmed'
    case 'none': return 'cloudTaskReceiptNone'
  }
}

function clarificationStateKey(state: CloudClarificationClient['state']): ImLocaleKey {
  switch (state) {
    case 'pending': return 'cloudTaskClarificationPending'
    case 'answered': return 'cloudTaskClarificationAnswered'
    case 'expired': return 'cloudTaskClarificationExpired'
    case 'cancelled': return 'cloudTaskClarificationRevoked'
  }
}

function attachmentStatusKey(status: CloudAuthorizedTaskClient['attachments'][number]['status']): ImLocaleKey {
  switch (status) {
    case 'parsed': return 'cloudAttachStatusParsed'
    case 'rejected_type_mismatch': return 'cloudAttachStatusRejectedType'
    case 'rejected_oversized': return 'cloudAttachStatusRejectedSize'
    case 'rejected_unqualified_model': return 'cloudAttachStatusRejectedModel'
    case 'parse_failed': return 'cloudAttachStatusFailed'
  }
}

/**
 * Render authenticated cloud tasks, parsed inbound attachments, immutable versioned artifacts,
 * local digest-verified import/continuation, and task-owner publication request controls.
 *
 * @param props - Organization status, companion actions, optional callback when a project publication is submitted, and locale function.
 * @returns Accessible tasks and artifacts continuation section.
 */
export function CloudTasksArtifactsSection({
  orgStatus,
  actions,
  onPublicationRequested,
  t,
}: {
  orgStatus: CloudOrgConnectionSummary | null
  actions: CloudTasksArtifactsActions
  onPublicationRequested?: ((record: CloudProjectPublicationRecordClient) => void) | undefined
  t: Translation
}) {
  const [tasks, setTasks] = useState<readonly CloudAuthorizedTaskClient[]>([])
  const [clarifications, setClarifications] = useState<readonly CloudClarificationClient[]>([])
  const [clarificationAnswers, setClarificationAnswers] = useState<Record<string, string>>({})
  const [continuations, setContinuations] = useState<readonly CloudContinuationRecordClient[]>([])
  const [selectedTaskId, setSelectedTaskId] = useState<string>('')
  const [targetDirectory, setTargetDirectory] = useState<string>('')
  const [collisionPolicy, setCollisionPolicy] = useState<'rename' | 'fail' | 'overwrite'>('rename')
  const [lastImport, setLastImport] = useState<CloudContinuationRecordClient | null>(null)
  const [pubDestChatId, setPubDestChatId] = useState<string>('')
  const [pubSummaryText, setPubSummaryText] = useState<string>('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const refreshContinuations = useCallback(async () => {
    try {
      const saved = await actions.listContinuations()
      setContinuations(saved)
    } catch (_listError: unknown) {
      // Keep previously displayed local continuations if reload fails; errors are surfaced on explicit actions.
    }
  }, [actions])

  const refresh = useCallback(async (options?: { readonly preserveError?: boolean | undefined }) => {
    setBusy(true)
    if (!options?.preserveError) setErrorMsg(null)
    try {
      const savedPromise = actions.listContinuations().catch(() => null)
      if (orgStatus?.connected) {
        const clarPromise = actions.listClarifications ? actions.listClarifications().catch(() => null) : Promise.resolve(null)
        const [list, saved, clars] = await Promise.all([actions.listTasks(), savedPromise, clarPromise])
        setTasks(list)
        if (saved !== null) setContinuations(saved)
        if (clars !== null) setClarifications(clars)
        setSelectedTaskId(prev => (prev && list.some(item => item.taskId === prev) ? prev : (list[0]?.taskId ?? '')))
      } else {
        const saved = await savedPromise
        if (saved !== null) setContinuations(saved)
      }
    } catch (error) {
      if (!options?.preserveError) {
        setErrorMsg(error instanceof Error ? error.message : t('cloudActionError'))
      }
    } finally {
      setBusy(false)
    }
  }, [actions, orgStatus?.connected, t])

  useEffect(() => {
    void refreshContinuations()
  }, [refreshContinuations])

  useEffect(() => {
    if (orgStatus?.connected) {
      void refresh()
    }
  }, [orgStatus?.connected, refresh])

  const selectedTask = tasks.find(item => item.taskId === selectedTaskId) ?? tasks[0] ?? null

  useEffect(() => {
    if (!selectedTask) return
    setPubDestChatId(prev => prev || selectedTask.boundGroupChatId || '')
    setPubSummaryText(selectedTask.resultText ?? '')
  }, [selectedTask])

  const chooseDirectory = async () => {
    setErrorMsg(null)
    try {
      const picked = await actions.pickDirectory()
      if (picked) setTargetDirectory(picked)
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : t('cloudDirectoryPickerUnavailable'))
    }
  }

  const upsertContinuation = (record: CloudContinuationRecordClient) => {
    setContinuations(prev => [record, ...prev.filter(item => item.continuationId !== record.continuationId)])
  }

  const handleImport = async (artifact: CloudArtifactVersionClient) => {
    if (!targetDirectory.trim()) {
      setErrorMsg(t('cloudTasksSelectDirFirst'))
      return
    }
    setBusy(true)
    setErrorMsg(null)
    setNotice(null)
    setLastImport(null)
    try {
      const imported = await actions.importArtifact({
        taskId: artifact.taskId,
        artifactId: artifact.artifactId,
        version: artifact.version,
        expectedSha256: artifact.sha256,
        targetDirectory: targetDirectory.trim(),
        collisionPolicy,
      })
      upsertContinuation(imported)
      const started = await actions.startLocalContinuation(imported.continuationId)
      if (!started.localSessionId || !started.localWorkspaceId) {
        throw new Error(t('cloudTasksContinuationStartFailed'))
      }
      upsertContinuation(started)
      setLastImport(started)
      setNotice(`${t('cloudTasksImportDone')} ${started.importedPath} · ${started.localSessionId}`)
    } catch (error) {
      setLastImport(null)
      setNotice(null)
      setErrorMsg(error instanceof Error ? error.message : t('cloudTasksContinuationStartFailed'))
    } finally {
      setBusy(false)
    }
  }

  const handleOpenContinuation = async (record: CloudContinuationRecordClient) => {
    setBusy(true)
    setErrorMsg(null)
    setNotice(null)
    try {
      const started = await actions.startLocalContinuation(record.continuationId)
      if (!started.localSessionId || !started.localWorkspaceId) {
        throw new Error(t('cloudTasksContinuationStartFailed'))
      }
      upsertContinuation(started)
      setLastImport(started)
      setNotice(`${t('cloudTasksContinuationOpenedNotice')} ${started.localSessionId}`)
    } catch (error) {
      setNotice(null)
      setErrorMsg(error instanceof Error ? error.message : t('cloudTasksContinuationStartFailed'))
    } finally {
      setBusy(false)
    }
  }

  const handleAnswerClarification = async (clarificationId: string) => {
    if (!actions.answerClarification) return
    const answerText = (clarificationAnswers[clarificationId] ?? '').trim()
    if (!answerText) return
    setBusy(true)
    setErrorMsg(null)
    setNotice(null)
    try {
      await actions.answerClarification({ clarificationId, answerText })
      setClarificationAnswers(prev => ({ ...prev, [clarificationId]: '' }))
      setNotice(t('cloudTaskClarificationAnsweredNotice'))
      await refresh()
    } catch (error) {
      setNotice(null)
      setErrorMsg(error instanceof Error ? error.message : t('cloudActionError'))
      await refresh({ preserveError: true })
    } finally {
      setBusy(false)
    }
  }

  const handleRequestPublication = async (
    task: CloudAuthorizedTaskClient,
    payload:
      | { readonly kind: 'text_summary' }
      | { readonly kind: 'artifact_version'; readonly artifact: CloudArtifactVersionClient },
  ) => {
    const dest = pubDestChatId.trim()
    if (!dest) {
      setErrorMsg(t('cloudTasksDestChatRequired'))
      return
    }
    setBusy(true)
    setErrorMsg(null)
    setNotice(null)
    try {
      const res = await actions.requestProjectPublication(
        payload.kind === 'text_summary'
          ? {
            taskId: task.taskId,
            destinationChatId: dest,
            payloadKind: 'text_summary',
            summaryText: pubSummaryText.trim() || task.resultText || task.title,
          }
          : {
            taskId: task.taskId,
            destinationChatId: dest,
            payloadKind: 'artifact_version',
            artifactId: payload.artifact.artifactId,
            artifactVersion: payload.artifact.version,
          },
      )
      setNotice(`${t('cloudTasksPubRequested')} ${res.record.publicationId}`)
      onPublicationRequested?.(res.record)
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : t('cloudActionError'))
    } finally {
      setBusy(false)
    }
  }

  const renderSavedContinuations = () => (
    continuations.length > 0 ? (
      <div className={css.manualSection} data-testid="cloud-tasks-continuations-list">
        <h5>{t('cloudTasksContinuationsHeading')}</h5>
        <p className={css.hint}>{t('cloudTasksContinuationsHint')}</p>
        {continuations.map(item => (
          <div
            key={item.continuationId}
            className={css.fileRow}
            data-testid={`cloud-continuation-row-${item.continuationId}`}
          >
            <div>
              <strong>{`${item.title} (${item.versionLabel})`}</strong>
              <div className={css.monoMeta}>
                {`${item.importedPath} · ${formatBytes(item.bytes)} · ${item.sha256.slice(0, 16)} · ${item.taskId} · ${item.revisionId}`}
              </div>
              <div className={css.monoMeta}>
                {item.localSessionId
                  ? `${t('cloudTasksContinuationLinkedLabel')} ${item.localSessionId}`
                  : t('cloudTasksContinuationUnlinkedBadge')}
                {item.importedFileAvailable === false ? ` · ${t('cloudTasksContinuationFileMissingBadge')}` : ''}
              </div>
            </div>
            <div className={css.actions}>
              <button
                type="button"
                className={css.button}
                disabled={busy || item.importedFileAvailable === false}
                onClick={() => { void handleOpenContinuation(item) }}
                data-testid={`cloud-continuation-open-${item.continuationId}`}
              >
                {item.localSessionId ? t('cloudTasksContinuationOpenBtn') : t('cloudTasksContinuationStartBtn')}
              </button>
            </div>
          </div>
        ))}
      </div>
    ) : null
  )

  if (!orgStatus?.connected) {
    return (
      <div className={css.manualSection} data-testid="cloud-tasks-disconnected">
        <h4>{t('cloudTasksHeading')}</h4>
        <p className={css.hint}>{t('cloudTasksConnectFirst')}</p>
        {errorMsg && <div className={css.notice} role="alert" data-testid="cloud-tasks-error">{errorMsg}</div>}
        {notice && <div className={css.notice} role="status" data-testid="cloud-tasks-notice">{notice}</div>}
        {renderSavedContinuations()}
      </div>
    )
  }

  return (
    <div className={css.manualSection} data-testid="cloud-tasks-artifacts-section">
      <div className={css.actions}>
        <h4>{t('cloudTasksHeading')}</h4>
        <button
          type="button"
          className={css.button}
          disabled={busy}
          onClick={() => { void refresh() }}
          data-testid="cloud-tasks-refresh-btn"
        >
          {t('cloudTasksRefreshBtn')}
        </button>
      </div>
      <p className={css.hint}>{t('cloudTasksIntro')}</p>

      {errorMsg && <div className={css.notice} role="alert" data-testid="cloud-tasks-error">{errorMsg}</div>}
      {notice && <div className={css.notice} role="status" data-testid="cloud-tasks-notice">{notice}</div>}

      <div className={css.fields}>
        <label className={css.field}>
          <span>{t('cloudTasksLocalDirLabel')}</span>
          <div className={css.actions}>
            <input
              type="text"
              value={targetDirectory}
              onChange={(e) => { setTargetDirectory(e.target.value) }}
              placeholder={t('cloudTasksLocalDirPlaceholder')}
              disabled={busy}
              data-testid="cloud-tasks-target-dir"
            />
            <button
              type="button"
              className={css.button}
              disabled={busy}
              onClick={() => { void chooseDirectory() }}
              data-testid="cloud-tasks-pick-dir"
            >
              {t('cloudTasksPickDirBtn')}
            </button>
          </div>
        </label>
        <label className={css.field}>
          <span>{t('cloudTasksCollisionLabel')}</span>
          <select
            value={collisionPolicy}
            onChange={(e) => {
              const val = e.target.value
              if (val === 'rename' || val === 'fail' || val === 'overwrite') setCollisionPolicy(val)
            }}
            disabled={busy}
            data-testid="cloud-tasks-collision-select"
          >
            <option value="rename">{t('cloudTasksCollisionRename')}</option>
            <option value="fail">{t('cloudTasksCollisionFail')}</option>
            <option value="overwrite">{t('cloudTasksCollisionOverwrite')}</option>
          </select>
        </label>
      </div>

      {lastImport && lastImport.localSessionId && (
        <div className={css.notice} data-testid="cloud-tasks-continuation-card">
          <strong>{t('cloudTasksContinuationTitle')}</strong>
          <div className={css.monoMeta}>
            {`${lastImport.importedPath} · ${formatBytes(lastImport.bytes)} · ${lastImport.sha256.slice(0, 16)} · ${lastImport.taskId} (${lastImport.versionLabel}) · ${lastImport.localSessionId}`}
          </div>
          <p className={css.hint}>{t('cloudTasksContinuationLocalOnlyHint')}</p>
        </div>
      )}

      {renderSavedContinuations()}

      {tasks.length === 0 ? (
        <p className={css.hint} data-testid="cloud-tasks-empty">{t('cloudTasksEmpty')}</p>
      ) : (
        <div className={css.fields}>
          <label className={css.field}>
            <span>{t('cloudTasksSelectLabel')}</span>
            <select
              value={selectedTask?.taskId ?? ''}
              onChange={(e) => { setSelectedTaskId(e.target.value) }}
              data-testid="cloud-tasks-select"
            >
              {tasks.map(task => (
                <option key={task.taskId} value={task.taskId}>
                  {`${task.taskId} · ${task.projectCode} · ${t(executionStatusKey(task.executionStatus))}`}
                </option>
              ))}
            </select>
          </label>

          {selectedTask && (
            <div className={css.manualSection} data-testid={`cloud-task-card-${selectedTask.taskId}`}>
              <div className={css.monoMeta} data-testid="cloud-task-status-summary">
                {`${selectedTask.taskId} · ${selectedTask.projectCode} · ${selectedTask.revisionId} · ${t(executionStatusKey(selectedTask.executionStatus))} · ${t(deliveryStatusKey(selectedTask.deliveryStatus))} · ${t(receiptKindKey(selectedTask.deliveryReceiptKind))}`}
              </div>
              {selectedTask.workflowRunId && (
                <div className={css.monoMeta} data-testid="cloud-task-workflow-checkpoint">
                  {`${t('cloudTaskWorkflowLabel')} ${selectedTask.workflowRunId} · ${selectedTask.workflowStep ?? '-'} · ${selectedTask.workflowState ?? '-'}`}
                </div>
              )}
              {selectedTask.sourceRefs.length > 0 && (
                <div className={css.monoMeta} data-testid="cloud-task-source-refs">
                  {`${t('cloudTasksSourceRefsLabel')} ${selectedTask.sourceRefs.join(', ')}`}
                </div>
              )}

              {actions.listClarifications && (
                <div data-testid="cloud-task-clarifications">
                  <h5>{t('cloudTaskClarificationHeading')}</h5>
                  {clarifications.filter(item => item.taskId === selectedTask.taskId).length === 0 ? (
                    <p className={css.hint}>{t('cloudTaskClarificationNone')}</p>
                  ) : (
                    clarifications
                      .filter(item => item.taskId === selectedTask.taskId)
                      .map(item => (
                        <div key={item.clarificationId} className={css.fileRow} data-testid={`cloud-clarification-row-${item.clarificationId}`}>
                          <div>
                            <strong>{item.questionText}</strong>
                            <div className={css.monoMeta}>
                              {`${t(clarificationStateKey(item.state))} · ${item.channel}${item.answerText ? ` · ${item.answerText}` : ''}`}
                            </div>
                          </div>
                          {item.state === 'pending' && actions.answerClarification && (
                            <div className={css.actions}>
                              <input
                                type="text"
                                value={clarificationAnswers[item.clarificationId] ?? ''}
                                onChange={(e) => {
                                  const nextVal = e.target.value
                                  setClarificationAnswers(prev => ({ ...prev, [item.clarificationId]: nextVal }))
                                }}
                                placeholder={t('cloudTaskClarificationAnswerPlaceholder')}
                                disabled={busy}
                                data-testid={`cloud-clarification-input-${item.clarificationId}`}
                              />
                              <button
                                type="button"
                                className={css.button}
                                disabled={busy || !(clarificationAnswers[item.clarificationId] ?? '').trim()}
                                onClick={() => { void handleAnswerClarification(item.clarificationId) }}
                                data-testid={`cloud-clarification-submit-${item.clarificationId}`}
                              >
                                {t('cloudTaskClarificationSubmitBtn')}
                              </button>
                            </div>
                          )}
                        </div>
                      ))
                  )}
                </div>
              )}

              {selectedTask.attachments.length > 0 && (
                <div data-testid="cloud-task-attachments">
                  <h5>{t('cloudTasksAttachmentsHeading')}</h5>
                  {selectedTask.attachments.map(att => (
                    <div key={att.attachmentId} className={css.monoMeta}>
                      {`${att.fileName} (${formatBytes(att.rawBytes)}) · ${t(attachmentStatusKey(att.status))}${att.reason ? ` · ${att.reason}` : ''}`}
                    </div>
                  ))}
                </div>
              )}

              <div data-testid="cloud-task-artifacts-list">
                <h5>{t('cloudTasksArtifactsHeading')}</h5>
                {selectedTask.artifacts.length === 0 ? (
                  <p className={css.hint}>{t('cloudTasksNoArtifacts')}</p>
                ) : (
                  selectedTask.artifacts.map(art => (
                    <div key={art.artifactId} className={css.fileRow} data-testid={`cloud-artifact-row-${art.artifactId}`}>
                      <div>
                        <strong>{`${art.title} (${art.versionLabel})`}</strong>
                        <div className={css.monoMeta}>
                          {`${art.fileName} · ${formatBytes(art.bytes)} · ${art.sha256.slice(0, 16)}`}
                        </div>
                      </div>
                      <div className={css.actions}>
                        <button
                          type="button"
                          className={css.button}
                          disabled={busy}
                          onClick={() => { void handleImport(art) }}
                          data-testid={`cloud-artifact-import-${art.artifactId}`}
                        >
                          {t('cloudTasksPullLocalBtn')}
                        </button>
                        {selectedTask.accessMode === 'owner_private' && (
                          <button
                            type="button"
                            className={css.button}
                            disabled={busy}
                            onClick={() => { void handleRequestPublication(selectedTask, { kind: 'artifact_version', artifact: art }) }}
                            data-testid={`cloud-artifact-publish-${art.artifactId}`}
                          >
                            {t('cloudTasksRequestGroupPubBtn')}
                          </button>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>

              {selectedTask.accessMode === 'owner_private' && (
                <div className={css.manualSection} data-testid="cloud-task-request-publication">
                  <h5>{t('cloudTasksPubFormHeading')}</h5>
                  <label className={css.field}>
                    <span>{t('cloudTasksDestChatLabel')}</span>
                    <input
                      type="text"
                      value={pubDestChatId}
                      onChange={(e) => { setPubDestChatId(e.target.value) }}
                      placeholder={t('cloudTasksDestChatPlaceholder')}
                      disabled={busy}
                      data-testid="cloud-tasks-pub-dest-chat"
                    />
                  </label>
                  <label className={css.field}>
                    <span>{t('cloudTasksPubSummaryLabel')}</span>
                    <textarea
                      value={pubSummaryText}
                      onChange={(e) => { setPubSummaryText(e.target.value) }}
                      rows={3}
                      disabled={busy}
                      data-testid="cloud-tasks-pub-summary-text"
                    />
                  </label>
                  <button
                    type="button"
                    className={css.button}
                    disabled={busy}
                    onClick={() => { void handleRequestPublication(selectedTask, { kind: 'text_summary' }) }}
                    data-testid="cloud-tasks-pub-submit-text-btn"
                  >
                    {t('cloudTasksRequestTextPubBtn')}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

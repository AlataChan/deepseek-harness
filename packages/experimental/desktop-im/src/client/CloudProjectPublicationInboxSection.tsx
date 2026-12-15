/**
 * Separate Desktop inbox for project-owner private-to-group publication requests.
 *
 * Strictly disjoint from host-admin employee deployment approval:
 * designated project managers approve, reject, or reconcile uncertain deliveries using their
 * enrolled member device token through `broker.confirmProjectPublication` (native OS confirmation),
 * without SSH host-admin access or host-admin sessions.
 *
 * @module @deepseek-ai/dsh-experimental-desktop-im/client/CloudProjectPublicationInboxSection
 */

import { useCallback, useEffect, useState } from 'react'
import { z } from 'zod'
import type {
  CloudOrgConnectionSummary,
  CloudProjectPublicationBrokerContext,
  CloudProjectPublicationBrokerPrepareInput,
  CloudProjectPublicationRecordClient,
  CloudProjectPublicationStateClient,
} from '../cloud-publish-schema.ts'
import type {
  AdminIsolationStatusClient,
  NativeAdminBrokerClient,
  ProjectPublicationConfirmationSpecClient,
} from './native-broker.ts'
import type { ImLocaleKey } from './locales.ts'
import css from './ImSettings.module.css'

type Translation = (key: ImLocaleKey) => string

/** Companion operations required for the separate project-owner publication inbox. */
export interface CloudProjectPublicationInboxActions {
  listPublications(this: void, filter?: {
    readonly projectCode?: string | undefined
    readonly state?: CloudProjectPublicationStateClient | undefined
  }): Promise<readonly CloudProjectPublicationRecordClient[]>
  getPublication(this: void, publicationId: string): Promise<CloudProjectPublicationRecordClient>
  dispatchPublication(this: void, publicationId: string): Promise<{ readonly record: CloudProjectPublicationRecordClient }>
  prepareBroker(this: void, input: CloudProjectPublicationBrokerPrepareInput): Promise<CloudProjectPublicationBrokerContext>
}

function stateLocaleKey(state: CloudProjectPublicationStateClient): ImLocaleKey {
  switch (state) {
    case 'pending_approval': return 'cloudProjPubStatePending'
    case 'approval_suspended': return 'cloudProjPubStateApprovalSuspended'
    case 'approved_queued': return 'cloudProjPubStateApproved'
    case 'rejected': return 'cloudProjPubStateRejected'
    case 'expired': return 'cloudProjPubStateExpired'
    case 'sending': return 'cloudProjPubStateDispatching'
    case 'sent': return 'cloudProjPubStateSent'
    case 'uncertain': return 'cloudProjPubStateUncertain'
    case 'suspended': return 'cloudProjPubStateSuspended'
    case 'suppressed': return 'cloudProjPubStateSuppressed'
    case 'failed': return 'cloudProjPubStateFailed'
  }
}

function parseBrokerErrorBody(body: unknown): unknown {
  if (typeof body !== 'string') return body
  const trimmed = body.trim()
  if (!trimmed.startsWith('{')) return body
  try {
    return JSON.parse(trimmed)
  } catch (_parseError) {
    // Non-JSON text bodies fall through to the localized fallback error message.
    return body
  }
}

function parseBrokerError(fallback: string, status: number, body: unknown): Error {
  const parsed = z.object({
    code: z.string().trim().min(1).optional(),
    message: z.string().optional(),
    error: z.string().optional(),
  }).safeParse(parseBrokerErrorBody(body))
  if (parsed.success) {
    const detail = parsed.data.message?.trim() || parsed.data.error?.trim() || ''
    if (parsed.data.code) {
      return new Error(`${parsed.data.code}: ${detail || fallback} (HTTP ${status})`)
    }
    if (detail) {
      return new Error(`${detail} (HTTP ${status})`)
    }
  }
  return new Error(`${fallback} (HTTP ${status})`)
}

const localActionErrorSchema = z.object({
  code: z.string().optional(),
  details: z.object({
    code: z.string().optional(),
    statusCode: z.number().optional(),
  }).optional(),
})

const NON_RELOAD_LOCAL_ERROR_RE = new RegExp(
  `\\b(?:${[
    'PROJECT_PUBLICATION_CONFIRMATION_CANCELLED',
    'CONFIRMATION_CANCELLED',
    'TLS_TRUST_REQUIRED',
    'TLS_PIN_INVALID',
    'BEARER_CREDENTIAL_REJECTED',
    'CONFIRMATION_BINDING_MISMATCH',
    'TRANSPORT_ERROR',
  ].join('|')})\\b`,
  'u',
)

function isLocalNonReloadError(error: unknown): boolean {
  const parsed = localActionErrorSchema.safeParse(error)
  if (parsed.success) {
    if (
      parsed.data.code === 'desktopIm/cloud-not-configured'
      || parsed.data.code === 'desktopIm/cloud-not-enrolled'
      || parsed.data.code === 'desktopIm/cloud-invalid-input'
    ) {
      return true
    }
    if (parsed.data.details?.code === 'TRANSPORT_ERROR' || parsed.data.details?.statusCode === 0) {
      return true
    }
    if (typeof parsed.data.details?.statusCode === 'number' && parsed.data.details.statusCode > 0) {
      return false
    }
  }
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return NON_RELOAD_LOCAL_ERROR_RE.test(message)
}

function buildConfirmationSpec(
  context: CloudProjectPublicationBrokerContext,
  action: ProjectPublicationConfirmationSpecClient['action'],
): ProjectPublicationConfirmationSpecClient {
  const { record, organizationName } = context
  const sources = record.sourceRefs.join(', ')
  return {
    action,
    organizationName,
    projectCode: record.projectCode,
    publicationId: record.publicationId,
    taskId: record.taskId,
    revisionId: record.revisionId,
    destinationChatId: record.destinationChatId,
    bindingDigest: record.bindingDigest,
    payloadKind: record.payloadKind,
    ...(record.payloadKind === 'text_summary' ? { summarySha256: record.summarySha256 } : {}),
    ...(record.artifactId !== null ? { artifactId: record.artifactId } : {}),
    ...(record.artifactVersion !== null ? { artifactVersion: record.artifactVersion } : {}),
    ...(record.artifactSha256 !== null ? { artifactSha256: record.artifactSha256 } : {}),
    audienceSummary: `${record.destinationChatId} · ${sources}`,
  }
}

/**
 * Render the separate non-host project publication approval and recovery inbox.
 *
 * @param props - Organization summary, isolation status, native broker, companion actions, pending count callback, and locale function.
 * @returns Accessible project publication inbox view.
 */
export function CloudProjectPublicationInboxSection({
  orgStatus,
  isolation,
  broker,
  actions,
  onPendingCountChange,
  t,
}: {
  orgStatus: CloudOrgConnectionSummary | null
  isolation: AdminIsolationStatusClient | null
  broker: NativeAdminBrokerClient
  actions: CloudProjectPublicationInboxActions
  onPendingCountChange?: ((pendingCount: number) => void) | undefined
  t: Translation
}) {
  const [records, setRecords] = useState<readonly CloudProjectPublicationRecordClient[]>([])
  const [stateFilter, setStateFilter] = useState<'' | CloudProjectPublicationStateClient>('')
  const [reasonByPub, setReasonByPub] = useState<Record<string, string>>({})
  const [msgIdByPub, setMsgIdByPub] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const reloadRecords = useCallback(async () => {
    const list = await actions.listPublications(stateFilter ? { state: stateFilter } : undefined)
    setRecords(list)
    onPendingCountChange?.(
      list.filter(item => item.state === 'pending_approval' || item.state === 'approval_suspended' || item.state === 'uncertain').length,
    )
  }, [actions, onPendingCountChange, stateFilter])

  const refresh = useCallback(async () => {
    if (!orgStatus?.connected) return
    setBusy(true)
    setErrorMsg(null)
    try {
      await reloadRecords()
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : t('cloudActionError'))
    } finally {
      setBusy(false)
    }
  }, [orgStatus?.connected, reloadRecords, t])

  useEffect(() => {
    if (orgStatus?.connected) {
      void refresh()
    }
  }, [orgStatus?.connected, refresh])

  const runInboxAction = async (work: () => Promise<void>) => {
    setBusy(true)
    setErrorMsg(null)
    setNotice(null)
    let actionSucceeded = false
    try {
      await work()
      actionSucceeded = true
      await reloadRecords()
    } catch (error) {
      const primaryMessage = error instanceof Error && error.message.trim() !== ''
        ? error.message
        : t('cloudActionError')
      if (!actionSucceeded && !isLocalNonReloadError(error)) {
        try {
          await reloadRecords()
        } catch (_reloadError) {
          // Preserve the primary actionable error if the follow-up inbox refresh also fails.
        }
      }
      setErrorMsg(primaryMessage)
    } finally {
      setBusy(false)
    }
  }

  const decideViaBroker = (publicationId: string, decision: 'approve' | 'reject', dispatchAfterApprove: boolean) =>
    runInboxAction(async () => {
      const ctx = await actions.prepareBroker({ publicationId, action: decision })
      const { record } = ctx
      const body: Record<string, unknown> = {
        publicationId: record.publicationId,
        decision,
        expectedTaskId: record.taskId,
        expectedRevisionId: record.revisionId,
        expectedDestinationChatId: record.destinationChatId,
        expectedBindingDigest: record.bindingDigest,
        ...(record.payloadKind === 'text_summary'
          ? { expectedSummarySha256: record.summarySha256 }
          : {}),
        ...(record.payloadKind === 'artifact_version'
          && record.artifactId !== null
          && record.artifactVersion !== null
          && record.artifactSha256 !== null
          ? {
            expectedArtifactId: record.artifactId,
            expectedArtifactVersion: record.artifactVersion,
            expectedArtifactSha256: record.artifactSha256,
          }
          : {}),
        ...(reasonByPub[publicationId]?.trim() ? { reason: reasonByPub[publicationId].trim() } : {}),
        actionProof: {
          deviceId: ctx.actionProof.deviceId,
          challengeId: ctx.actionProof.challengeId,
          signatureBase64: ctx.actionProof.signatureBase64,
        },
      }
      const res = await broker.confirmProjectPublication({
        endpointUrl: ctx.endpointUrl,
        caCertPem: ctx.caCertPem,
        serverCertSha256: ctx.serverCertSha256,
        actionProof: ctx.actionProof,
        path: '/v1/org/project-publications/decide',
        body,
        confirmation: buildConfirmationSpec(
          ctx,
          decision === 'approve' ? 'approve_project_publication' : 'reject_project_publication',
        ),
      })
      if (res.statusCode !== 200) {
        throw parseBrokerError(t('cloudActionError'), res.statusCode, res.body)
      }
      if (decision === 'approve' && dispatchAfterApprove) {
        const dispatched = await actions.dispatchPublication(publicationId)
        setNotice(`${t('cloudProjPubDispatchResult')} ${t(stateLocaleKey(dispatched.record.state))}`)
      } else {
        setNotice(decision === 'approve' ? t('cloudProjPubApprovedNotice') : t('cloudProjPubRejectedNotice'))
      }
    })

  const dispatchExisting = (publicationId: string) =>
    runInboxAction(async () => {
      const dispatched = await actions.dispatchPublication(publicationId)
      setNotice(`${t('cloudProjPubDispatchResult')} ${t(stateLocaleKey(dispatched.record.state))}`)
    })

  const reconcileViaBroker = (
    publicationId: string,
    outcome: 'confirmed_sent' | 'confirmed_not_sent_retry' | 'confirmed_not_sent_cancel',
  ) =>
    runInboxAction(async () => {
      const reason = reasonByPub[publicationId]?.trim() || t('cloudProjPubReconcileDefaultReason')
      const platformMessageId = msgIdByPub[publicationId]?.trim()
      const ctx = await actions.prepareBroker({
        publicationId,
        action: 'reconcile',
        reconcileOutcome: outcome,
        ...(outcome === 'confirmed_sent' && platformMessageId ? { platformMessageId } : {}),
      })
      const { record } = ctx
      const body: Record<string, unknown> = {
        publicationId: record.publicationId,
        outcome,
        reason,
        expectedTaskId: record.taskId,
        expectedRevisionId: record.revisionId,
        expectedDestinationChatId: record.destinationChatId,
        expectedBindingDigest: record.bindingDigest,
        ...(outcome === 'confirmed_sent' && platformMessageId ? { platformMessageId } : {}),
        actionProof: {
          deviceId: ctx.actionProof.deviceId,
          challengeId: ctx.actionProof.challengeId,
          signatureBase64: ctx.actionProof.signatureBase64,
        },
      }
      const res = await broker.confirmProjectPublication({
        endpointUrl: ctx.endpointUrl,
        caCertPem: ctx.caCertPem,
        serverCertSha256: ctx.serverCertSha256,
        actionProof: ctx.actionProof,
        path: '/v1/org/project-publications/reconcile',
        body,
        confirmation: buildConfirmationSpec(ctx, 'reconcile_project_publication'),
      })
      if (res.statusCode !== 200) {
        throw parseBrokerError(t('cloudActionError'), res.statusCode, res.body)
      }
      setNotice(t('cloudProjPubReconciledNotice'))
    })

  if (!orgStatus?.connected) {
    return (
      <div className={css.manualSection} data-testid="cloud-project-pub-disconnected">
        <h4>{t('cloudProjPubHeading')}</h4>
        <p className={css.hint}>{t('cloudTasksConnectFirst')}</p>
      </div>
    )
  }

  const isolated = isolation?.isolated === true

  return (
    <div className={css.manualSection} data-testid="cloud-project-pub-inbox-section">
      <div className={css.actions}>
        <h4>{t('cloudProjPubHeading')}</h4>
        <button
          type="button"
          className={css.button}
          disabled={busy}
          onClick={() => { void refresh() }}
          data-testid="cloud-project-pub-refresh-btn"
        >
          {t('cloudProjPubRefreshBtn')}
        </button>
      </div>
      <p className={css.hint}>{t('cloudProjPubIntro')}</p>
      {!isolated && (
        <div className={css.warningBox} role="note" data-testid="cloud-project-pub-isolation-warn">
          <span>{t('cloudIsolationUnavailable')}</span>
        </div>
      )}

      {errorMsg && <div className={css.notice} role="alert" data-testid="cloud-project-pub-error">{errorMsg}</div>}
      {notice && <div className={css.notice} role="status" data-testid="cloud-project-pub-notice">{notice}</div>}

      <label className={css.field}>
        <span>{t('cloudProjPubFilterLabel')}</span>
        <select
          value={stateFilter}
          onChange={(e) => { setStateFilter(e.target.value as '' | CloudProjectPublicationStateClient) }}
          data-testid="cloud-project-pub-filter"
        >
          <option value="">{t('cloudInboxFilterAll')}</option>
          <option value="pending_approval">{t('cloudProjPubStatePending')}</option>
          <option value="approval_suspended">{t('cloudProjPubStateApprovalSuspended')}</option>
          <option value="approved_queued">{t('cloudProjPubStateApproved')}</option>
          <option value="sent">{t('cloudProjPubStateSent')}</option>
          <option value="uncertain">{t('cloudProjPubStateUncertain')}</option>
          <option value="suspended">{t('cloudProjPubStateSuspended')}</option>
          <option value="suppressed">{t('cloudProjPubStateSuppressed')}</option>
          <option value="rejected">{t('cloudProjPubStateRejected')}</option>
          <option value="expired">{t('cloudProjPubStateExpired')}</option>
        </select>
      </label>

      {records.length === 0 ? (
        <p className={css.hint} data-testid="cloud-project-pub-empty">{t('cloudProjPubEmpty')}</p>
      ) : (
        <div className={css.fields}>
          {records.map((rec) => {
            const canDecide = rec.viewerRole === 'manager' || rec.viewerRole === 'both'
            const payloadDigest = rec.payloadKind === 'artifact_version'
              ? `${rec.artifactFileName ?? rec.artifactId ?? ''}@v${rec.artifactVersion ?? 0} · ${(rec.artifactSha256 ?? '').slice(0, 16)}`
              : rec.summarySha256.slice(0, 16)
            return (
              <div key={rec.publicationId} className={css.manualSection} data-testid={`cloud-project-pub-card-${rec.publicationId}`}>
                <div className={css.monoMeta}>
                  {`${rec.publicationId} · ${rec.projectCode} · ${t(stateLocaleKey(rec.state))}`}
                </div>
                <div className={css.monoMeta}>
                  {`${t('cloudProjPubBindingLabel')} ${rec.taskId} · ${rec.revisionId} · ${rec.destinationChatId} · ${payloadDigest}`}
                </div>
                <div className={css.monoMeta}>
                  {`${t('cloudTasksSourceRefsLabel')} ${rec.sourceRefs.join(', ')}`}
                </div>
                {rec.denialCode && (
                  <div className={css.warningBox} role="note">
                    <span>{`${rec.denialCode}: ${rec.lastError ?? ''}`}</span>
                  </div>
                )}

                {canDecide && (rec.state === 'pending_approval' || rec.state === 'approval_suspended' || rec.state === 'uncertain') && (
                  <label className={css.field}>
                    <span>{t('cloudInboxDecisionReason')}</span>
                    <input
                      type="text"
                      value={reasonByPub[rec.publicationId] ?? ''}
                      onChange={(e) => {
                        const val = e.target.value
                        setReasonByPub(prev => ({ ...prev, [rec.publicationId]: val }))
                      }}
                      disabled={busy}
                      data-testid={`cloud-project-pub-reason-${rec.publicationId}`}
                    />
                  </label>
                )}

                {canDecide && (rec.state === 'pending_approval' || rec.state === 'approval_suspended') && (
                  <div className={css.actions}>
                    <button
                      type="button"
                      className={css.button}
                      disabled={busy || !isolated}
                      onClick={() => { void decideViaBroker(rec.publicationId, 'approve', true) }}
                      data-testid={`cloud-project-pub-approve-dispatch-${rec.publicationId}`}
                    >
                      {t('cloudProjPubApproveDispatchBtn')}
                    </button>
                    <button
                      type="button"
                      className={css.button}
                      disabled={busy || !isolated}
                      onClick={() => { void decideViaBroker(rec.publicationId, 'approve', false) }}
                      data-testid={`cloud-project-pub-approve-only-${rec.publicationId}`}
                    >
                      {t('cloudProjPubApproveOnlyBtn')}
                    </button>
                    <button
                      type="button"
                      className={css.button}
                      disabled={busy || !isolated}
                      onClick={() => { void decideViaBroker(rec.publicationId, 'reject', false) }}
                      data-testid={`cloud-project-pub-reject-${rec.publicationId}`}
                    >
                      {t('cloudProjPubRejectBtn')}
                    </button>
                  </div>
                )}

                {(rec.state === 'approved_queued' || rec.state === 'suspended')
                  && rec.decidedAt !== null
                  && rec.decidedByPersonKey !== null
                  && rec.approval !== null && (
                  <div className={css.actions}>
                    <button
                      type="button"
                      className={css.button}
                      disabled={busy}
                      onClick={() => { void dispatchExisting(rec.publicationId) }}
                      data-testid={`cloud-project-pub-dispatch-${rec.publicationId}`}
                    >
                      {t('cloudProjPubDispatchBtn')}
                    </button>
                  </div>
                )}

                {canDecide && rec.state === 'uncertain' && (
                  <div className={css.fields} data-testid={`cloud-project-pub-reconcile-${rec.publicationId}`}>
                    <label className={css.field}>
                      <span>{t('cloudProjPubPlatformMsgIdLabel')}</span>
                      <input
                        type="text"
                        value={msgIdByPub[rec.publicationId] ?? ''}
                        onChange={(e) => {
                          const val = e.target.value
                          setMsgIdByPub(prev => ({ ...prev, [rec.publicationId]: val }))
                        }}
                        disabled={busy}
                      />
                    </label>
                    <div className={css.actions}>
                      <button
                        type="button"
                        className={css.button}
                        disabled={busy || !isolated}
                        onClick={() => { void reconcileViaBroker(rec.publicationId, 'confirmed_sent') }}
                        data-testid={`cloud-project-pub-reconcile-sent-${rec.publicationId}`}
                      >
                        {t('cloudProjPubReconcileSentBtn')}
                      </button>
                      <button
                        type="button"
                        className={css.button}
                        disabled={busy || !isolated}
                        onClick={() => { void reconcileViaBroker(rec.publicationId, 'confirmed_not_sent_retry') }}
                        data-testid={`cloud-project-pub-reconcile-retry-${rec.publicationId}`}
                      >
                        {t('cloudProjPubReconcileRetryBtn')}
                      </button>
                      <button
                        type="button"
                        className={css.button}
                        disabled={busy || !isolated}
                        onClick={() => { void reconcileViaBroker(rec.publicationId, 'confirmed_not_sent_cancel') }}
                        data-testid={`cloud-project-pub-reconcile-cancel-${rec.publicationId}`}
                      >
                        {t('cloudProjPubReconcileCancelBtn')}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

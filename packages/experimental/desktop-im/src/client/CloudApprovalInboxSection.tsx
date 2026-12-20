/**
 * Server-backed durable approval inbox (`云端管理 → 待审批`).
 *
 * Works completely without Feishu: displays pending count on reconnect, supports
 * exact request-ID lookup, shows file/tool/audience diffs and per-recipient Feishu
 * delivery states, and routes every approval, rejection, and rollback strictly through
 * the OS-isolated native administrator broker with exact revision confirmation binding.
 *
 * @module @deepseek-ai/dsh-experimental-desktop-im/client/CloudApprovalInboxSection
 */

import { useEffect, useState } from 'react'
import {
  cloudPublicationRequestClientSchema,
  type CloudCapabilityStatusClient,
  type CloudOrgConnectionSummary,
  type CloudPhaseDReadinessClient,
  type CloudPublicationInboxResult,
  type CloudPublicationRequestClient,
} from '../cloud-publish-schema.ts'
import { CloudActiveCapabilitiesSection } from './CloudActiveCapabilitiesSection.tsx'
import type {
  AdminIsolationStatusClient,
  NativeAdminBrokerClient,
  RedactedAdminSessionClient,
  SavedLinuxConnectionStatusClient,
} from './native-broker.ts'
import type { ImLocaleKey } from './locales.ts'
import css from './ImSettings.module.css'

type Translation = (key: ImLocaleKey) => string

/** Companion-side read-only inbox actions (authenticated via enrolled member device credential). */
export interface CloudInboxCompanionActions {
  listRequests(
    this: void,
    filter?: { readonly status?: CloudPublicationRequestClient['status'] | undefined; readonly query?: string | undefined },
  ): Promise<CloudPublicationInboxResult>
  getRequest(this: void, requestId: string): Promise<CloudPublicationRequestClient>
}

function requestStatusLabel(status: CloudPublicationRequestClient['status'], t: Translation): string {
  switch (status) {
    case 'pending': return t('cloudInboxStatusPending')
    case 'approved': return t('cloudInboxStatusApproved')
    case 'activated': return t('cloudInboxStatusActivated')
    case 'rejected': return t('cloudInboxStatusRejected')
    case 'activation_failed': return t('cloudInboxStatusFailed')
  }
}

function notifStatusLabel(
  status: CloudPublicationRequestClient['notifications'][number]['status'],
  t: Translation,
): string {
  switch (status) {
    case 'pending': return t('cloudNotifPending')
    case 'retrying': return t('cloudNotifRetrying')
    case 'sent': return t('cloudNotifSent')
    case 'uncertain': return t('cloudNotifUncertain')
    case 'unbound': return t('cloudNotifUnbound')
    case 'ineligible': return t('cloudNotifIneligible')
    case 'failed': return t('cloudNotifFailed')
  }
}

/**
 * Render the server-backed durable approval inbox and OS-isolated administrator decision panel.
 *
 * @param props - Org state, native broker, isolation & session state, companion read actions, and locale.
 * @returns Accessible approval inbox panel.
 */
export function CloudApprovalInboxSection({
  orgStatus,
  savedConnection,
  capabilityStatus,
  phaseDReadiness,
  onRefreshCapabilityStatus,
  broker,
  isolation,
  adminSession,
  ensureAdminSession,
  actions,
  onAdminSessionInvalidated,
  onRequestUpdated,
  onConnectFeishu,
  t,
}: {
  orgStatus: CloudOrgConnectionSummary | null
  savedConnection?: SavedLinuxConnectionStatusClient | null | undefined
  capabilityStatus?: CloudCapabilityStatusClient | null | undefined
  phaseDReadiness?: CloudPhaseDReadinessClient | null | undefined
  onRefreshCapabilityStatus?: (() => Promise<void>) | undefined
  broker: NativeAdminBrokerClient
  isolation: AdminIsolationStatusClient | null
  adminSession: RedactedAdminSessionClient | null
  ensureAdminSession?: (() => Promise<RedactedAdminSessionClient | null>) | undefined
  actions: CloudInboxCompanionActions
  onAdminSessionInvalidated: () => void
  onRequestUpdated?: (pendingCount: number) => void
  onConnectFeishu?: () => void
  t: Translation
}) {
  const [inbox, setInbox] = useState<CloudPublicationInboxResult | null>(null)
  const [statusFilter, setStatusFilter] = useState<'all' | CloudPublicationRequestClient['status']>('pending')
  const [lookupId, setLookupId] = useState('')
  const [selectedRequest, setSelectedRequest] = useState<CloudPublicationRequestClient | null>(null)
  const [decisionReason, setDecisionReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const isolated = isolation?.isolated === true
  const orgReachable = Boolean(
    orgStatus?.connected
    && (!orgStatus.nativeAdminDevice || !savedConnection || savedConnection.state === 'connected'),
  )
  const canVerifyInContext = Boolean(
    isolated
    && ensureAdminSession
    && orgStatus?.nativeAdminDevice
    && orgReachable,
  )
  const canActAsAdmin = isolated && (Boolean(adminSession) || canVerifyInContext)

  const reconcileAfterUncertainWrite = async (req: CloudPublicationRequestClient, error: unknown): Promise<boolean> => {
    const msg = error instanceof Error ? error.message : String(error)
    if (msg.includes('ADMIN_CONFIRMATION_CANCELLED') || msg.includes('ADMIN_SESSION_REQUIRED')) {
      return false
    }
    const [detail, list] = await Promise.allSettled([
      actions.getRequest(req.requestId),
      actions.listRequests(statusFilter === 'all' ? {} : { status: statusFilter }),
    ])
    if (detail.status === 'fulfilled') setSelectedRequest(detail.value)
    if (list.status === 'fulfilled') {
      setInbox(list.value)
      onRequestUpdated?.(list.value.pendingCount)
    }
    if (detail.status === 'fulfilled' || list.status === 'fulfilled') {
      setErrorMsg(t('cloudWriteUncertainReconciled'))
      return true
    }
    return false
  }

  const resolveAdminSession = async (): Promise<RedactedAdminSessionClient | null> => {
    if (adminSession) return adminSession
    if (canVerifyInContext && ensureAdminSession) {
      return ensureAdminSession()
    }
    return null
  }

  const refresh = async (nextFilter = statusFilter) => {
    if (!orgReachable) return
    setBusy(true)
    setErrorMsg(null)
    try {
      const res = await actions.listRequests(nextFilter === 'all' ? {} : { status: nextFilter })
      setInbox(res)
      onRequestUpdated?.(res.pendingCount)
      if (selectedRequest) {
        const refreshed = res.requests.find(r => r.requestId === selectedRequest.requestId)
        if (refreshed) setSelectedRequest(refreshed)
      } else if (res.requests[0]) {
        setSelectedRequest(res.requests[0])
      }
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : t('cloudActionError'))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    if (orgReachable) void refresh(statusFilter)
  }, [orgReachable, statusFilter])

  const lookupById = async () => {
    const trimmed = lookupId.trim()
    if (!trimmed) return
    setBusy(true)
    setErrorMsg(null)
    setNotice(null)
    try {
      const found = await actions.getRequest(trimmed)
      setSelectedRequest(found)
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : t('cloudActionError'))
    } finally {
      setBusy(false)
    }
  }

  const handleActivationError = async (body: unknown, req: CloudPublicationRequestClient) => {
    if (typeof body !== 'object' || body === null || !('code' in body) || body.code !== 'INGRESS_PREPARE_FAILED') {
      throw new Error(body && typeof body === 'object' ? JSON.stringify(body) : t('cloudActionError'))
    }
    // Approval can commit before activation fails. Re-read the request even if it left the pending list.
    const [detail, list] = await Promise.allSettled([
      actions.getRequest(req.requestId),
      actions.listRequests(statusFilter === 'all' ? {} : { status: statusFilter }),
    ])
    if (detail.status === 'fulfilled') setSelectedRequest(detail.value)
    if (list.status === 'fulfilled') {
      setInbox(list.value)
      onRequestUpdated?.(list.value.pendingCount)
    }
    setErrorMsg(t('cloudActivationIngressUnavailable'))
  }

  const executeDecision = async (
    req: CloudPublicationRequestClient,
    decision: 'approve' | 'reject',
    autoActivate: boolean,
  ) => {
    setBusy(true)
    setErrorMsg(null)
    setNotice(null)
    try {
      const activeSession = await resolveAdminSession()
      if (!activeSession) {
        setErrorMsg(t('cloudInboxSessionExpiredNote'))
        return
      }
      const res = await broker.privilegedRequest({
        tenantId: activeSession.tenantId,
        endpointUrl: activeSession.endpointUrl,
        ...(orgStatus?.caCertPem ? { caCertPem: orgStatus.caCertPem } : {}),
        ...(orgStatus?.serverCertSha256 ? { serverCertSha256: orgStatus.serverCertSha256 } : {}),
        path: '/v1/org/requests/decide',
        body: {
          requestId: req.requestId,
          decision,
          expectedCandidateRevisionId: req.candidateRevisionId,
          expectedManifestDigest: req.manifestDigest,
          expectedAudienceDigest: req.requestedAudienceDigest,
          expectedAudienceScope: req.audienceScope,
          expectedBaseActiveRevisionId: req.baseActiveRevisionId,
          ...(decisionReason.trim() ? { reason: decisionReason.trim() } : {}),
          autoActivate,
          ...(orgStatus?.capabilities?.manifestVersions.includes(3) ? { includeCapabilityDetails: true } : {}),
          ...(orgStatus?.capabilities?.manifestVersions.includes(5) ? { includeConnectorDetails: true } : {}),
        },
        confirmation: {
          action: decision === 'approve' ? 'approve_publication' : 'reject_publication',
          organizationName: req.organizationName,
          requestId: req.requestId,
          candidateRevisionId: req.candidateRevisionId,
          manifestDigest: req.manifestDigest,
          audienceScope: req.audienceScope,
          audienceSummary: req.diffSummary.requestedAudienceSummary,
        },
      })
      if (res.statusCode === 401 || res.statusCode === 403) {
        onAdminSessionInvalidated()
        setErrorMsg(t(canVerifyInContext ? 'cloudInboxVerifyInContextHint' : 'cloudInboxSessionExpiredNote'))
        return
      }
      if (res.statusCode !== 200) {
        await handleActivationError(res.body, req)
        return
      }
      const updated = typeof res.body === 'object' && res.body !== null && 'request' in res.body
        ? cloudPublicationRequestClientSchema.parse((res.body as { request: unknown }).request)
        : null
      if (updated) setSelectedRequest(updated)
      setDecisionReason('')
      setNotice(
        updated?.status === 'activated'
          ? t('cloudReviewPublishedNoFeishu')
          : t('cloudActionSuccess'),
      )
      await refresh(statusFilter)
      await onRefreshCapabilityStatus?.()
    } catch (error) {
      if (!await reconcileAfterUncertainWrite(req, error)) {
        setErrorMsg(error instanceof Error ? error.message : t('cloudActionError'))
      }
    } finally {
      setBusy(false)
    }
  }

  const executeActivateApproved = async (req: CloudPublicationRequestClient) => {
    setBusy(true)
    setErrorMsg(null)
    setNotice(null)
    try {
      const activeSession = await resolveAdminSession()
      if (!activeSession) {
        setErrorMsg(t('cloudInboxSessionExpiredNote'))
        return
      }
      const res = await broker.privilegedRequest({
        tenantId: activeSession.tenantId,
        endpointUrl: activeSession.endpointUrl,
        ...(orgStatus?.caCertPem ? { caCertPem: orgStatus.caCertPem } : {}),
        ...(orgStatus?.serverCertSha256 ? { serverCertSha256: orgStatus.serverCertSha256 } : {}),
        path: '/v1/org/requests/activate',
        body: {
          requestId: req.requestId,
          ...(orgStatus?.capabilities?.manifestVersions.includes(3) ? { includeCapabilityDetails: true } : {}),
          ...(orgStatus?.capabilities?.manifestVersions.includes(5) ? { includeConnectorDetails: true } : {}),
        },
        confirmation: {
          action: 'activate_revision',
          organizationName: req.organizationName,
          requestId: req.requestId,
          candidateRevisionId: req.candidateRevisionId,
          manifestDigest: req.manifestDigest,
          audienceScope: req.audienceScope,
          audienceSummary: req.diffSummary.requestedAudienceSummary,
        },
      })
      if (res.statusCode === 401 || res.statusCode === 403) {
        onAdminSessionInvalidated()
        setErrorMsg(t(canVerifyInContext ? 'cloudInboxVerifyInContextHint' : 'cloudInboxSessionExpiredNote'))
        return
      }
      if (res.statusCode !== 200) {
        await handleActivationError(res.body, req)
        return
      }
      const updated = typeof res.body === 'object' && res.body !== null && 'request' in res.body
        ? cloudPublicationRequestClientSchema.parse((res.body as { request: unknown }).request)
        : null
      if (updated) setSelectedRequest(updated)
      setNotice(
        updated?.status === 'activated'
          ? t('cloudReviewPublishedNoFeishu')
          : t('cloudActionSuccess'),
      )
      await refresh(statusFilter)
      await onRefreshCapabilityStatus?.()
    } catch (error) {
      if (!await reconcileAfterUncertainWrite(req, error)) {
        setErrorMsg(error instanceof Error ? error.message : t('cloudActionError'))
      }
    } finally {
      setBusy(false)
    }
  }

  const executeRollback = async (req: CloudPublicationRequestClient) => {
    setBusy(true)
    setErrorMsg(null)
    setNotice(null)
    try {
      const activeSession = await resolveAdminSession()
      if (!activeSession) {
        setErrorMsg(t('cloudInboxSessionExpiredNote'))
        return
      }
      const res = await broker.privilegedRequest({
        tenantId: activeSession.tenantId,
        endpointUrl: activeSession.endpointUrl,
        ...(orgStatus?.caCertPem ? { caCertPem: orgStatus.caCertPem } : {}),
        ...(orgStatus?.serverCertSha256 ? { serverCertSha256: orgStatus.serverCertSha256 } : {}),
        path: '/v1/admin/deployments/rollback',
        body: {
          rollbackRequestId: `rb-${req.requestId}-${Date.now()}`,
          targetRevisionId: req.baseActiveRevisionId,
          expectedActiveRevisionId: req.candidateRevisionId,
        },
        confirmation: {
          action: 'rollback_revision',
          organizationName: req.organizationName,
          requestId: req.requestId,
          candidateRevisionId: req.baseActiveRevisionId,
          audienceScope: req.audienceScope,
          audienceSummary: `${req.candidateRevisionId} → ${req.baseActiveRevisionId}`,
        },
      })
      if (res.statusCode === 401 || res.statusCode === 403) {
        onAdminSessionInvalidated()
        setErrorMsg(t(canVerifyInContext ? 'cloudInboxVerifyInContextHint' : 'cloudInboxSessionExpiredNote'))
        return
      }
      if (res.statusCode !== 200) {
        throw new Error(JSON.stringify(res.body))
      }
      setNotice(t('cloudActionSuccess'))
      await refresh(statusFilter)
      await onRefreshCapabilityStatus?.()
    } catch (error) {
      if (!await reconcileAfterUncertainWrite(req, error)) {
        setErrorMsg(error instanceof Error ? error.message : t('cloudActionError'))
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={css.panel} data-testid="cloud-approval-inbox">
      <div className={css.metaRow}>
        <h4>{t('cloudInboxTitle')}</h4>
        {inbox && (
          <span className={css.badge} data-testid="cloud-inbox-pending-count">
            {`${t('cloudInboxPendingCount')} ${inbox.pendingCount}`}
          </span>
        )}
      </div>
      <p className={css.hint}>{t('cloudInboxIntro')}</p>

      <div className={css.fields}>
        <label>
          <span>{t('cloudInboxLookupLabel')}</span>
          <div className={css.actions}>
            <input
              value={lookupId}
              onChange={e => setLookupId(e.target.value)}
              disabled={busy || !orgStatus?.connected}
              data-testid="cloud-inbox-lookup-input"
            />
            <button
              type="button"
              disabled={busy || !orgStatus?.connected || !lookupId.trim()}
              onClick={() => void lookupById()}
            >
              {t('cloudInboxLookupBtn')}
            </button>
          </div>
        </label>
        <label>
          <span>{t('cloudInboxRefresh')}</span>
          <div className={css.actions}>
            <select
              value={statusFilter}
              onChange={e => setStatusFilter(e.target.value as 'all' | CloudPublicationRequestClient['status'])}
              disabled={busy || !orgStatus?.connected}
            >
              <option value="pending">{t('cloudInboxFilterPending')}</option>
              <option value="approved">{t('cloudInboxFilterApproved')}</option>
              <option value="all">{t('cloudInboxFilterAll')}</option>
              <option value="activated">{t('cloudInboxFilterActivated')}</option>
              <option value="rejected">{t('cloudInboxFilterRejected')}</option>
            </select>
            <button type="button" disabled={busy || !orgStatus?.connected} onClick={() => void refresh()}>
              {t('cloudInboxRefresh')}
            </button>
          </div>
        </label>
      </div>

      {(!inbox || inbox.requests.length === 0) && !selectedRequest
        ? <small className={css.hint}>{t('cloudInboxEmpty')}</small>
        : (
          <div className={css.fileList} data-testid="cloud-inbox-list">
            {(inbox?.requests ?? []).map(req => (
              <button
                key={req.requestId}
                type="button"
                className={css.fileRow}
                onClick={() => setSelectedRequest(req)}
                data-testid={`cloud-inbox-row-${req.requestId}`}
              >
                <span>{`${req.targetName} · ${req.candidateRevisionId}`}</span>
                <span className={css.monoMeta}>
                  {`${req.authorDisplayName} · ${requestStatusLabel(req.status, t)} · ${req.requestId}`}
                </span>
              </button>
            ))}
          </div>
        )}

      {selectedRequest && (
        <div className={css.diffBox} data-testid="cloud-inbox-detail">
          <div className={css.metaRow}>
            <strong>{`${selectedRequest.targetName} (${selectedRequest.candidateRevisionId})`}</strong>
            <span className={css.badge}>{requestStatusLabel(selectedRequest.status, t)}</span>
            <span className={css.monoMeta}>{selectedRequest.requestId}</span>
          </div>
          <span className={css.monoMeta}>
            {`${t('cloudManifestDigest')}: ${selectedRequest.manifestDigest}`}
          </span>

          <h4>{t('cloudInboxDiffTitle')}</h4>
          <dl className={css.bindingList}>
            <div>
              <dt>{t('cloudInboxDiffFilesAdded')}</dt>
              <dd>{selectedRequest.diffSummary.filesAdded.join(', ') || '—'}</dd>
            </div>
            <div>
              <dt>{t('cloudInboxDiffFilesChanged')}</dt>
              <dd>{selectedRequest.diffSummary.filesChanged.join(', ') || '—'}</dd>
            </div>
            <div>
              <dt>{t('cloudInboxDiffFilesRemoved')}</dt>
              <dd>{selectedRequest.diffSummary.filesRemoved.join(', ') || '—'}</dd>
            </div>
            <div>
              <dt>{t('cloudInboxDiffToolsAdded')}</dt>
              <dd>{selectedRequest.diffSummary.toolsAdded.join(', ') || '—'}</dd>
            </div>
            <div>
              <dt>{t('cloudInboxDiffToolsRemoved')}</dt>
              <dd>{selectedRequest.diffSummary.toolsRemoved.join(', ') || '—'}</dd>
            </div>
            <div>
              <dt>{t('cloudInboxDiffAudience')}</dt>
              <dd>{`${selectedRequest.diffSummary.previousAudienceSummary} → ${selectedRequest.diffSummary.requestedAudienceSummary}`}</dd>
            </div>
          </dl>

          {selectedRequest.diffSummary.capabilityDiffs && (
            <div className={css.field} data-testid="cloud-inbox-capability-diffs">
              <h5>{t('cloudInboxCapabilityDiffTitle')}</h5>
              {([
                ['private', selectedRequest.diffSummary.capabilityDiffs.private],
                ['group', selectedRequest.diffSummary.capabilityDiffs.group],
              ] as const).map(([aud, diff]) => {
                const fmt = (list: readonly string[]) => (list.length > 0 ? list.join(', ') : t('cloudInboxCapabilityNone'))
                return (
                  <dl key={aud} className={css.bindingList} data-testid={`cloud-inbox-capability-diff-${aud}`}>
                    <div>
                      <dt>{t(aud === 'private' ? 'cloudInboxAudiencePrivate' : 'cloudInboxAudienceGroup')}</dt>
                      <dd>{`${t('cloudInboxCapabilityEffective')}: ${fmt(diff.previousEffective)} → ${fmt(diff.effective)}`}</dd>
                    </div>
                    <div>
                      <dt>{t('cloudInboxCapabilityRequested')}</dt>
                      <dd>{fmt(diff.requested)}</dd>
                    </div>
                    {diff.added.length > 0 && (
                      <div>
                        <dt>{t('cloudInboxCapabilityAdded')}</dt>
                        <dd>{fmt(diff.added)}</dd>
                      </div>
                    )}
                    {diff.removed.length > 0 && (
                      <div>
                        <dt>{t('cloudInboxCapabilityRemoved')}</dt>
                        <dd>{fmt(diff.removed)}</dd>
                      </div>
                    )}
                    {diff.masked.length > 0 && (
                      <div>
                        <dt>{t('cloudInboxCapabilityMasked')}</dt>
                        <dd>{fmt(diff.masked)}</dd>
                      </div>
                    )}
                    {diff.restoreRequested.length > 0 && (
                      <div>
                        <dt>{t('cloudInboxCapabilityRestore')}</dt>
                        <dd>{fmt(diff.restoreRequested)}</dd>
                      </div>
                    )}
                  </dl>
                )
              })}
            </div>
          )}

          {selectedRequest.diffSummary.connectorCapabilityDiffs && (
            <div className={css.field} data-testid="cloud-inbox-connector-diffs">
              <h5>{t('cloudInboxConnectorsLabel')}</h5>
              {([
                ['private', selectedRequest.diffSummary.connectorCapabilityDiffs.private],
                ['group', selectedRequest.diffSummary.connectorCapabilityDiffs.group],
              ] as const).map(([aud, diff]) => {
                const fmt = (list: readonly string[]) => (list.length > 0 ? list.join(', ') : t('cloudInboxCapabilityNone'))
                return (
                  <dl key={aud} className={css.bindingList} data-testid={`cloud-inbox-connector-diff-${aud}`}>
                    <div>
                      <dt>{t(aud === 'private' ? 'cloudInboxAudiencePrivate' : 'cloudInboxAudienceGroup')}</dt>
                      <dd>{`${t('cloudInboxCapabilityEffective')}: ${fmt(diff.previousEffective)} → ${fmt(diff.effective)}`}</dd>
                    </div>
                    <div>
                      <dt>{t('cloudInboxCapabilityRequested')}</dt>
                      <dd>{fmt(diff.requested)}</dd>
                    </div>
                    <div>
                      <dt>{t('cloudInboxConnectorAvailable')}</dt>
                      <dd>{fmt(diff.available)}</dd>
                    </div>
                    {diff.added.length > 0 && (
                      <div>
                        <dt>{t('cloudInboxCapabilityAdded')}</dt>
                        <dd>{fmt(diff.added)}</dd>
                      </div>
                    )}
                    {diff.removed.length > 0 && (
                      <div>
                        <dt>{t('cloudInboxCapabilityRemoved')}</dt>
                        <dd>{fmt(diff.removed)}</dd>
                      </div>
                    )}
                    {diff.masked.length > 0 && (
                      <div>
                        <dt>{t('cloudInboxCapabilityMasked')}</dt>
                        <dd>{fmt(diff.masked)}</dd>
                      </div>
                    )}
                    {diff.restoreRequested.length > 0 && (
                      <div>
                        <dt>{t('cloudInboxCapabilityRestore')}</dt>
                        <dd>{fmt(diff.restoreRequested)}</dd>
                      </div>
                    )}
                  </dl>
                )
              })}
            </div>
          )}

          {selectedRequest.notifications.length > 0 && (
            <div className={css.field}>
              <span>{t('cloudInboxNotificationsTitle')}</span>
              <ul className={css.issueList}>
                {selectedRequest.notifications.map(n => (
                  <li key={n.notificationId}>
                    {`${n.recipientDisplayName} (${n.recipientMemberId}): ${notifStatusLabel(n.status, t)}`}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {selectedRequest.status === 'pending' && (
            <div className={css.manualSection}>
              {(!isolated || !adminSession) && (
                <div
                  className={canVerifyInContext ? css.notice : css.warningBox}
                  data-testid="cloud-inbox-session-warning"
                >
                  <span>
                    {!isolated
                      ? t('cloudIsolationUnavailable')
                      : canVerifyInContext
                        ? t('cloudInboxVerifyInContextHint')
                        : t('cloudInboxSessionExpiredNote')}
                  </span>
                </div>
              )}
              <label className={css.field}>
                <span>{t('cloudInboxDecisionReason')}</span>
                <input
                  value={decisionReason}
                  onChange={e => setDecisionReason(e.target.value)}
                  disabled={busy || !canActAsAdmin}
                />
              </label>
              <div className={css.actions}>
                <button
                  type="button"
                  disabled={busy || !canActAsAdmin}
                  data-testid="cloud-inbox-approve-activate-btn"
                  onClick={() => void executeDecision(selectedRequest, 'approve', true)}
                >
                  {t('cloudInboxApproveActivate')}
                </button>
                <button
                  type="button"
                  disabled={busy || !canActAsAdmin}
                  data-testid="cloud-inbox-approve-only-btn"
                  onClick={() => void executeDecision(selectedRequest, 'approve', false)}
                >
                  {t('cloudInboxApproveOnly')}
                </button>
                <button
                  type="button"
                  disabled={busy || !canActAsAdmin}
                  data-testid="cloud-inbox-reject-btn"
                  onClick={() => void executeDecision(selectedRequest, 'reject', false)}
                >
                  {t('cloudInboxReject')}
                </button>
              </div>
            </div>
          )}

          {(selectedRequest.status === 'approved' || selectedRequest.status === 'activation_failed') && (
            <div className={css.manualSection}>
              {(!isolated || !adminSession) && (
                <div
                  className={canVerifyInContext ? css.notice : css.warningBox}
                  data-testid="cloud-inbox-session-warning"
                >
                  <span>
                    {!isolated
                      ? t('cloudIsolationUnavailable')
                      : canVerifyInContext
                        ? t('cloudInboxVerifyInContextHint')
                        : t('cloudInboxSessionExpiredNote')}
                  </span>
                </div>
              )}
              <div className={css.actions}>
                <button
                  type="button"
                  disabled={busy || !canActAsAdmin}
                  data-testid="cloud-inbox-activate-approved-btn"
                  onClick={() => void executeActivateApproved(selectedRequest)}
                >
                  {t('cloudInboxActivateApproved')}
                </button>
              </div>
            </div>
          )}

          {selectedRequest.status === 'activated' && (
            <div className={css.actions}>
              <button
                type="button"
                disabled={busy || !canActAsAdmin}
                data-testid="cloud-inbox-rollback-btn"
                onClick={() => void executeRollback(selectedRequest)}
              >
                {t('cloudRollbackRevision')}
              </button>
            </div>
          )}
        </div>
      )}

      {capabilityStatus && (
        <CloudActiveCapabilitiesSection
          capabilityStatus={capabilityStatus}
          phaseDReadiness={phaseDReadiness}
          orgStatus={orgStatus}
          broker={broker}
          isolation={isolation}
          adminSession={adminSession}
          ensureAdminSession={ensureAdminSession}
          onAdminSessionInvalidated={onAdminSessionInvalidated}
          onRefreshStatus={async () => { await onRefreshCapabilityStatus?.() }}
          t={t}
        />
      )}

      {notice && <div className={css.notice} role="status">{notice}</div>}
      {selectedRequest?.status === 'activated' && onConnectFeishu &&
        <button type="button" onClick={onConnectFeishu} data-testid="review-connect-feishu-btn">{t('cloudReviewConnectFeishu')}</button>}
      {errorMsg && <div className={css.notice} role="alert">{errorMsg}</div>}
    </div>
  )
}

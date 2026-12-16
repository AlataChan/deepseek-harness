/**
 * Desktop UI section for Phase D institution-authorized Feishu Base connectors:
 * - Admin resource enrollment and revocation (SSH-verified session + OS-native confirmation)
 * - Live projected record preview (strictly displays configured read projection fields only)
 * - Controlled single-field write preparation, immutable native-confirmed approval/rejection
 *   via `broker.confirmConnectorWrite` (signed `actionProof`, zero raw bearer token),
 *   approved execution, and operator reconciliation of indeterminate (`uncertain`) writes.
 *
 * @module @deepseek-ai/dsh-experimental-desktop-im/client/CloudConnectorsSection
 */

import { useCallback, useEffect, useState } from 'react'
import type {
  CloudConnectorPreviewClient,
  CloudConnectorResourceClient,
  CloudConnectorWriteBrokerContext,
  CloudConnectorWriteBrokerPrepareInput,
  CloudConnectorWriteClient,
  CloudConnectorWritePrepareInput,
  CloudOrgConnectionSummary,
  CloudPhaseDReadinessClient,
} from '../cloud-publish-schema.ts'
import type {
  AdminIsolationStatusClient,
  NativeAdminBrokerClient,
  RedactedAdminSessionClient,
} from './native-broker.ts'
import type { ImLocaleKey } from './locales.ts'
import css from './ImSettings.module.css'

type Translate = (key: ImLocaleKey) => string

/** Companion RPC actions required by {@link CloudConnectorsSection}. */
export interface CloudConnectorsActions {
  getPhaseDReadiness(this: void): Promise<CloudPhaseDReadinessClient | null>
  listResources(this: void, filter?: { readonly projectCode?: string | undefined }): Promise<readonly CloudConnectorResourceClient[]>
  previewResource(this: void, resourceId: string): Promise<CloudConnectorPreviewClient>
  prepareWrite(this: void, input: CloudConnectorWritePrepareInput): Promise<CloudConnectorWriteClient>
  listWrites(this: void, filter?: {
    readonly projectCode?: string | undefined
    readonly resourceId?: string | undefined
    readonly state?: CloudConnectorWriteClient['state'] | undefined
  }): Promise<readonly CloudConnectorWriteClient[]>
  prepareWriteBroker(this: void, input: CloudConnectorWriteBrokerPrepareInput): Promise<CloudConnectorWriteBrokerContext>
  executeWrite(this: void, input: {
    readonly writeId: string
    readonly expectedBindingDigest?: string | undefined
  }): Promise<{ readonly write: CloudConnectorWriteClient; readonly idempotentReplay: boolean }>
}

/** Count writes needing operator attention (`prepared`, `approved`, or `uncertain`). */
export function countAttentionConnectorWrites(writes: readonly CloudConnectorWriteClient[]): number {
  return writes.filter(w => w.state === 'prepared' || w.state === 'uncertain').length
}

function writeStateLabelKey(state: CloudConnectorWriteClient['state']): ImLocaleKey {
  switch (state) {
    case 'prepared': return 'cloudConnStatePrepared'
    case 'approved': return 'cloudConnStateApproved'
    case 'submitted': return 'cloudConnStateSubmitted'
    case 'settled': return 'cloudConnStateSettled'
    case 'uncertain': return 'cloudConnStateUncertain'
    case 'failed': return 'cloudConnStateFailed'
    case 'rejected': return 'cloudConnStateRejected'
    case 'expired': return 'cloudConnStateExpired'
    case 'cancelled': return 'cloudConnStateCancelled'
  }
}

function parseFieldBindingLines(raw: string): { fieldId: string; fieldName: string }[] {
  const out: { fieldId: string; fieldName: string }[] = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const sep = trimmed.indexOf(':')
    if (sep <= 0 || sep === trimmed.length - 1) continue
    const fieldId = trimmed.slice(0, sep).trim()
    const fieldName = trimmed.slice(sep + 1).trim()
    if (fieldId && fieldName) out.push({ fieldId, fieldName })
  }
  return out
}

/**
 * Render the Settings → IM → Business Connectors (Phase D) management and approval section.
 *
 * @param props - Organization status, readiness snapshot, native broker, companion actions, and locale translator.
 * @returns Accessible Desktop section for Phase D Feishu Base connector enrollment, preview, and write approvals.
 */
export function CloudConnectorsSection({
  orgStatus,
  isolation,
  broker,
  ensureAdminSession,
  actions,
  onAttentionCountChange,
  onReadinessChange,
  t,
}: {
  orgStatus: CloudOrgConnectionSummary | null
  isolation: AdminIsolationStatusClient | null
  broker: NativeAdminBrokerClient
  ensureAdminSession?: (() => Promise<RedactedAdminSessionClient | null>) | undefined
  actions: CloudConnectorsActions
  onAttentionCountChange?: ((count: number) => void) | undefined
  onReadinessChange?: ((readiness: CloudPhaseDReadinessClient | null) => void) | undefined
  t: Translate
}) {
  const [readiness, setReadiness] = useState<CloudPhaseDReadinessClient | null>(null)
  const [resources, setResources] = useState<readonly CloudConnectorResourceClient[]>([])
  const [writes, setWrites] = useState<readonly CloudConnectorWriteClient[]>([])
  const [preview, setPreview] = useState<CloudConnectorPreviewClient | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  // Admin resource enrollment form state (non-secret onboarding coordinates only).
  const [enrollResourceId, setEnrollResourceId] = useState('')
  const [enrollLabel, setEnrollLabel] = useState('')
  const [enrollProjectCode, setEnrollProjectCode] = useState(orgStatus?.authorizedProjects[0] ?? '')
  const [enrollAppId, setEnrollAppId] = useState('')
  const [enrollTenantKey, setEnrollTenantKey] = useState('')
  const [enrollAppToken, setEnrollAppToken] = useState('')
  const [enrollTableId, setEnrollTableId] = useState('')
  const [enrollRecordId, setEnrollRecordId] = useState('')
  const [enrollReadFieldsText, setEnrollReadFieldsText] = useState('')
  const [enrollWritableFieldId, setEnrollWritableFieldId] = useState('')
  const [enrollWritableFieldName, setEnrollWritableFieldName] = useState('')
  const [enrollApproversText, setEnrollApproversText] = useState(orgStatus?.memberId ?? '')
  const [enrollAuthMode, setEnrollAuthMode] = useState<'delegated_user_token' | 'caller_scoped_gateway'>('delegated_user_token')
  const [enrollGatewayUrl, setEnrollGatewayUrl] = useState('')
  const [enrollReadEnabled, setEnrollReadEnabled] = useState(true)
  const [enrollWriteEnabled, setEnrollWriteEnabled] = useState(true)

  // Write preparation form state.
  const [selectedResourceId, setSelectedResourceId] = useState('')
  const [proposedValue, setProposedValue] = useState('')
  const [writeReason, setWriteReason] = useState('')
  const [reconcileReasons, setReconcileReasons] = useState<Record<string, string>>({})

  const isAdmin = orgStatus?.role === 'admin'
  const supportsV5 = orgStatus?.capabilities?.manifestVersions.includes(5) === true

  const reload = useCallback(async () => {
    setBusy(true)
    setErrorMessage(null)
    try {
      const [nextReadiness, nextResources, nextWrites] = await Promise.all([
        actions.getPhaseDReadiness().catch(() => null),
        actions.listResources().catch(() => [] as readonly CloudConnectorResourceClient[]),
        actions.listWrites().catch(() => [] as readonly CloudConnectorWriteClient[]),
      ])
      setReadiness(nextReadiness)
      onReadinessChange?.(nextReadiness)
      setResources(nextResources)
      setWrites(nextWrites)
      onAttentionCountChange?.(countAttentionConnectorWrites(nextWrites))
      if (!selectedResourceId && nextResources.length > 0) {
        const firstActive = nextResources.find(r => r.status === 'active') ?? nextResources[0]
        if (firstActive) setSelectedResourceId(firstActive.resourceId)
      }
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }, [actions, onAttentionCountChange, onReadinessChange, selectedResourceId])

  useEffect(() => {
    void reload()
  }, [reload])

  const handleEnrollResource = async () => {
    if (!orgStatus?.tenantId || !orgStatus.endpointUrl) return
    setBusy(true)
    setErrorMessage(null)
    setNotice(null)
    try {
      const session = ensureAdminSession ? await ensureAdminSession() : null
      if (ensureAdminSession && !session) throw new Error(t('cloudModelSignIn'))
      const readProjectionFields = parseFieldBindingLines(enrollReadFieldsText)
      const allowedApproverMemberIds = enrollApproversText
        .split(',')
        .map(item => item.trim())
        .filter(Boolean)
      const body: Record<string, unknown> = {
        resourceId: enrollResourceId.trim(),
        label: enrollLabel.trim(),
        projectCode: enrollProjectCode.trim(),
        feishuAppId: enrollAppId.trim(),
        feishuTenantKey: enrollTenantKey.trim(),
        appToken: enrollAppToken.trim(),
        tableId: enrollTableId.trim(),
        recordId: enrollRecordId.trim(),
        readProjectionFields,
        writableField: {
          fieldId: enrollWritableFieldId.trim(),
          fieldName: enrollWritableFieldName.trim(),
          fieldType: 'text',
          maxLength: 256,
        },
        authMode: enrollAuthMode,
        ...(enrollAuthMode === 'caller_scoped_gateway' ? { gatewayUrl: enrollGatewayUrl.trim() } : {}),
        readEnabled: enrollReadEnabled,
        writeEnabled: enrollWriteEnabled,
        allowedApproverMemberIds,
      }
      const res = await broker.privilegedRequest({
        tenantId: orgStatus.tenantId,
        endpointUrl: orgStatus.endpointUrl,
        ...(orgStatus.caCertPem ? { caCertPem: orgStatus.caCertPem } : {}),
        ...(orgStatus.serverCertSha256 ? { serverCertSha256: orgStatus.serverCertSha256 } : {}),
        path: '/v1/admin/connectors/resources/enroll',
        body,
        confirmation: {
          action: 'enroll_connector_resource',
          organizationName: orgStatus.organizationName ?? orgStatus.tenantId,
          requestId: enrollResourceId.trim(),
          candidateRevisionId: enrollRecordId.trim(),
          audienceSummary: `${enrollProjectCode.trim()} · ${enrollTableId.trim()}/${enrollRecordId.trim()} · ${enrollWritableFieldName.trim()}`,
        },
      })
      if (res.statusCode !== 200) {
        const msg = typeof res.body === 'object' && res.body !== null && 'message' in res.body
          ? String((res.body).message)
          : `HTTP ${res.statusCode}`
        throw new Error(msg)
      }
      setNotice(t('cloudConnEnrolledNotice'))
      await reload()
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleRevokeResource = async (resource: CloudConnectorResourceClient) => {
    if (!orgStatus?.tenantId || !orgStatus.endpointUrl) return
    setBusy(true)
    setErrorMessage(null)
    setNotice(null)
    try {
      const session = ensureAdminSession ? await ensureAdminSession() : null
      if (ensureAdminSession && !session) throw new Error(t('cloudModelSignIn'))
      const res = await broker.privilegedRequest({
        tenantId: orgStatus.tenantId,
        endpointUrl: orgStatus.endpointUrl,
        ...(orgStatus.caCertPem ? { caCertPem: orgStatus.caCertPem } : {}),
        ...(orgStatus.serverCertSha256 ? { serverCertSha256: orgStatus.serverCertSha256 } : {}),
        path: '/v1/admin/connectors/resources/revoke',
        body: { resourceId: resource.resourceId, reason: 'Revoked by administrator from Desktop' },
        confirmation: {
          action: 'revoke_connector_resource',
          organizationName: orgStatus.organizationName ?? orgStatus.tenantId,
          requestId: resource.resourceId,
          audienceSummary: `${resource.projectCode} · ${resource.label} (${resource.recordId})`,
        },
      })
      if (res.statusCode !== 200) {
        const msg = typeof res.body === 'object' && res.body !== null && 'message' in res.body
          ? String((res.body).message)
          : `HTTP ${res.statusCode}`
        throw new Error(msg)
      }
      setNotice(t('cloudConnRevokedNotice'))
      await reload()
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handlePreview = async (resourceId: string) => {
    setBusy(true)
    setErrorMessage(null)
    try {
      const result = await actions.previewResource(resourceId)
      setPreview(result)
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handlePrepareWrite = async () => {
    if (!selectedResourceId) return
    setBusy(true)
    setErrorMessage(null)
    setNotice(null)
    try {
      await actions.prepareWrite({
        resourceId: selectedResourceId,
        proposedValue,
        ...(writeReason.trim() ? { reason: writeReason.trim() } : {}),
      })
      setProposedValue('')
      setWriteReason('')
      setNotice(t('cloudConnPreparedNotice'))
      await reload()
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleDecideWrite = async (write: CloudConnectorWriteClient, decision: 'approve' | 'reject') => {
    if (!broker.confirmConnectorWrite || isolation?.isolated === false) {
      setErrorMessage(t('cloudConnNativeRequired'))
      return
    }
    setBusy(true)
    setErrorMessage(null)
    setNotice(null)
    try {
      const ctx = await actions.prepareWriteBroker({ writeId: write.writeId, action: decision })
      const res = await broker.confirmConnectorWrite({
        endpointUrl: ctx.endpointUrl,
        caCertPem: ctx.caCertPem,
        serverCertSha256: ctx.serverCertSha256,
        actionProof: ctx.actionProof,
        path: '/v1/org/connectors/writes/decide',
        body: {
          writeId: ctx.record.writeId,
          decision,
          expectedBindingDigest: ctx.record.bindingDigest,
          expectedResourceId: ctx.record.resourceId,
          expectedRecordId: ctx.record.recordId,
          expectedFieldId: ctx.record.fieldId,
          expectedFieldName: ctx.record.fieldName,
          expectedProposedValueSha256: ctx.record.proposedValueSha256,
          expectedAudience: ctx.record.audience,
        },
        confirmation: {
          action: decision === 'approve' ? 'approve_connector_write' : 'reject_connector_write',
          organizationName: ctx.organizationName,
          projectCode: ctx.record.projectCode,
          writeId: ctx.record.writeId,
          resourceId: ctx.record.resourceId,
          recordId: ctx.record.recordId,
          fieldId: ctx.record.fieldId,
          fieldName: ctx.record.fieldName,
          proposedValueSha256: ctx.record.proposedValueSha256,
          bindingDigest: ctx.record.bindingDigest,
          audience: ctx.record.audience,
          audienceSummary: `${ctx.record.resourceId} · ${ctx.record.recordId} · ${ctx.record.fieldName}`,
        },
      })
      if (res.statusCode !== 200) {
        const msg = typeof res.body === 'object' && res.body !== null && 'message' in res.body
          ? String((res.body).message)
          : `HTTP ${res.statusCode}`
        throw new Error(msg)
      }
      setNotice(t(decision === 'approve' ? 'cloudConnApprovedNotice' : 'cloudConnRejectedNotice'))
      await reload()
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error))
      await reload().catch(() => undefined)
    } finally {
      setBusy(false)
    }
  }

  const handleExecuteWrite = async (write: CloudConnectorWriteClient) => {
    setBusy(true)
    setErrorMessage(null)
    setNotice(null)
    try {
      const executed = await actions.executeWrite({
        writeId: write.writeId,
        expectedBindingDigest: write.bindingDigest,
      })
      setNotice(t(executed.write.state === 'uncertain' ? 'cloudConnExecutedUncertainNotice' : 'cloudConnExecutedNotice'))
      await reload()
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleReconcileWrite = async (
    write: CloudConnectorWriteClient,
    outcome: 'confirmed_applied' | 'confirmed_not_applied_cancel' | 'confirmed_not_applied_retry',
  ) => {
    if (!broker.confirmConnectorWrite || isolation?.isolated === false) {
      setErrorMessage(t('cloudConnNativeRequired'))
      return
    }
    setBusy(true)
    setErrorMessage(null)
    setNotice(null)
    try {
      const reason = reconcileReasons[write.writeId]?.trim() || t('cloudConnReconcileDefaultReason')
      const ctx = await actions.prepareWriteBroker({ writeId: write.writeId, action: 'reconcile' })
      const res = await broker.confirmConnectorWrite({
        endpointUrl: ctx.endpointUrl,
        caCertPem: ctx.caCertPem,
        serverCertSha256: ctx.serverCertSha256,
        actionProof: ctx.actionProof,
        path: '/v1/org/connectors/writes/reconcile',
        body: {
          writeId: ctx.record.writeId,
          expectedBindingDigest: ctx.record.bindingDigest,
          outcome,
          reason,
        },
        confirmation: {
          action: 'reconcile_connector_write',
          organizationName: ctx.organizationName,
          projectCode: ctx.record.projectCode,
          writeId: ctx.record.writeId,
          resourceId: ctx.record.resourceId,
          recordId: ctx.record.recordId,
          fieldId: ctx.record.fieldId,
          fieldName: ctx.record.fieldName,
          proposedValueSha256: ctx.record.proposedValueSha256,
          bindingDigest: ctx.record.bindingDigest,
          audience: ctx.record.audience,
          audienceSummary: `${ctx.record.resourceId} · ${outcome} · ${reason}`,
        },
      })
      if (res.statusCode !== 200) {
        const msg = typeof res.body === 'object' && res.body !== null && 'message' in res.body
          ? String((res.body).message)
          : `HTTP ${res.statusCode}`
        throw new Error(msg)
      }
      setNotice(t('cloudConnReconciledNotice'))
      await reload()
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error))
      await reload().catch(() => undefined)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className={css.panel} data-testid="cloud-connectors-section">
      <div className={css.panelHead}>
        <h4>{t('cloudConnHeading')}</h4>
        <button
          type="button"
          disabled={busy}
          data-testid="cloud-connectors-refresh-btn"
          onClick={() => void reload()}
        >
          {t('cloudConnRefreshBtn')}
        </button>
      </div>
      <p className={css.hint}>{t('cloudConnIntro')}</p>
      <p className={css.hint} data-testid="cloud-connectors-idempotency-note">{t('cloudConnNoIdempotencyNote')}</p>

      {!supportsV5 && readiness === null && (
        <div className={css.warningBox} role="note" data-testid="cloud-connectors-not-ready">
          {t('cloudConnNotReady')}
        </div>
      )}
      {notice && <div className={css.noticeBox} role="status" data-testid="cloud-connectors-notice">{notice}</div>}
      {errorMessage && <div className={css.errorBox} role="alert" data-testid="cloud-connectors-error">{errorMessage}</div>}

      <h5>{t('cloudConnResourcesHeading')}</h5>
      {resources.length === 0 ? (
        <p className={css.hint} data-testid="cloud-connectors-resources-empty">{t('cloudConnResourcesEmpty')}</p>
      ) : (
        <div className={css.list} data-testid="cloud-connectors-resource-list">
          {resources.map((res) => {
            const readyInfo = readiness?.resources.find(item => item.resourceId === res.resourceId)
            const credOk = Boolean(readyInfo?.callerCredentialConfigured && !readyInfo.callerCredentialExpired)
            return (
              <div key={res.resourceId} className={css.card} data-testid={`connector-resource-${res.resourceId}`}>
                <div className={css.cardHead}>
                  <strong>{res.label} ({res.resourceId})</strong>
                  <div className={css.metaRow}>
                    {res.status === 'revoked' ? (
                      <span className={css.badge}>{t('cloudConnRevokedBadge')}</span>
                    ) : (
                      <>
                        {res.readEnabled && <span className={css.badge}>{t('cloudConnReadBadge')}</span>}
                        {res.writeEnabled && <span className={css.badge}>{t('cloudConnWriteBadge')}</span>}
                      </>
                    )}
                    <span className={css.badge} data-testid={`connector-cred-status-${res.resourceId}`}>
                      {t(credOk ? 'cloudConnCredConfigured' : 'cloudConnCredMissing')}
                    </span>
                  </div>
                </div>
                <p className={css.hint}>
                  {res.projectCode} · {res.appToken} / {res.tableId} / {res.recordId}
                  {' · '}
                  {res.writableField.fieldName} ({res.writableField.fieldId})
                </p>
                <div className={css.actions}>
                  {res.status === 'active' && res.readEnabled && (
                    <button
                      type="button"
                      disabled={busy}
                      data-testid={`connector-preview-btn-${res.resourceId}`}
                      onClick={() => void handlePreview(res.resourceId)}
                    >
                      {t('cloudConnPreviewBtn')}
                    </button>
                  )}
                  {isAdmin && res.status === 'active' && (
                    <button
                      type="button"
                      disabled={busy}
                      data-testid={`connector-revoke-btn-${res.resourceId}`}
                      onClick={() => void handleRevokeResource(res)}
                    >
                      {t('cloudConnRevokeBtn')}
                    </button>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}

      {preview && (
        <div className={css.card} data-testid="connector-record-preview">
          <h5>{t('cloudConnPreviewHeading')}</h5>
          <p className={css.hint}>{preview.label} · {preview.recordId} · {preview.recordDigest.slice(0, 16)}</p>
          <dl>
            {Object.entries(preview.projectedFields).map(([k, v]) => (
              <div key={k} data-testid={`connector-preview-field-${k}`}>
                <dt>{k}</dt>
                <dd>{v === null ? '' : String(v)}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      {resources.some(r => r.status === 'active' && r.writeEnabled) && (
        <div className={css.manualSection} data-testid="connector-prepare-write-form">
          <h5>{t('cloudConnPrepareHeading')}</h5>
          <div className={css.fields}>
            <label className={css.field}>
              <span>{t('cloudConnSelectResourceLabel')}</span>
              <select
                value={selectedResourceId}
                data-testid="connector-prepare-resource-select"
                onChange={(e) => { setSelectedResourceId(e.target.value) }}
              >
                {resources.filter(r => r.status === 'active' && r.writeEnabled).map(res => (
                  <option key={res.resourceId} value={res.resourceId}>{res.label} ({res.resourceId})</option>
                ))}
              </select>
            </label>
            <label className={css.field}>
              <span>{t('cloudConnProposedValueLabel')}</span>
              <input
                type="text"
                value={proposedValue}
                data-testid="connector-prepare-value-input"
                onChange={(e) => { setProposedValue(e.target.value) }}
              />
            </label>
            <label className={css.field}>
              <span>{t('cloudConnWriteReasonLabel')}</span>
              <input
                type="text"
                value={writeReason}
                data-testid="connector-prepare-reason-input"
                onChange={(e) => { setWriteReason(e.target.value) }}
              />
            </label>
          </div>
          <div className={css.actions}>
            <button
              type="button"
              disabled={busy || !selectedResourceId}
              data-testid="connector-prepare-submit-btn"
              onClick={() => void handlePrepareWrite()}
            >
              {t('cloudConnPrepareBtn')}
            </button>
          </div>
        </div>
      )}

      <h5>{t('cloudConnWritesHeading')}</h5>
      {writes.length === 0 ? (
        <p className={css.hint} data-testid="cloud-connectors-writes-empty">{t('cloudConnWritesEmpty')}</p>
      ) : (
        <div className={css.list} data-testid="cloud-connectors-write-list">
          {writes.map(write => (
            <div key={write.writeId} className={css.card} data-testid={`connector-write-${write.writeId}`}>
              <div className={css.cardHead}>
                <strong>{write.resourceId} · {write.recordId} · {write.fieldName}</strong>
                <span className={css.badge} data-testid={`connector-write-state-${write.writeId}`}>
                  {t(writeStateLabelKey(write.state))}
                </span>
              </div>
              <p className={css.hint}>
                {write.preview.currentFieldValue ?? '—'} → {write.proposedValue}
              </p>
              <p className={css.hint} data-testid={`connector-write-digest-${write.writeId}`}>
                {write.bindingDigest.slice(0, 20)} · {write.audience} · {write.expiresAt}
              </p>
              {write.lastErrorMessage && (
                <p className={css.errorText} data-testid={`connector-write-error-${write.writeId}`}>
                  {write.lastErrorCode}: {write.lastErrorMessage}
                </p>
              )}
              {write.state === 'prepared' && (
                <div className={css.actions}>
                  <button
                    type="button"
                    disabled={busy}
                    data-testid={`connector-write-approve-${write.writeId}`}
                    onClick={() => void handleDecideWrite(write, 'approve')}
                  >
                    {t('cloudConnApproveBtn')}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    data-testid={`connector-write-reject-${write.writeId}`}
                    onClick={() => void handleDecideWrite(write, 'reject')}
                  >
                    {t('cloudConnRejectBtn')}
                  </button>
                </div>
              )}
              {write.state === 'approved' && (
                <div className={css.actions}>
                  <button
                    type="button"
                    disabled={busy}
                    data-testid={`connector-write-execute-${write.writeId}`}
                    onClick={() => void handleExecuteWrite(write)}
                  >
                    {t('cloudConnExecuteBtn')}
                  </button>
                </div>
              )}
              {write.state === 'uncertain' && (
                <div className={css.warningBox} data-testid={`connector-write-reconcile-${write.writeId}`}>
                  <p><strong>{t('cloudConnReconcileHeading')}</strong></p>
                  <label className={css.field}>
                    <span>{t('cloudConnReconcileReasonLabel')}</span>
                    <input
                      type="text"
                      value={reconcileReasons[write.writeId] ?? ''}
                      data-testid={`connector-write-reconcile-reason-${write.writeId}`}
                      onChange={(e) => {
                        setReconcileReasons(prev => ({ ...prev, [write.writeId]: e.target.value }))
                      }}
                    />
                  </label>
                  <div className={css.actions}>
                    <button
                      type="button"
                      disabled={busy}
                      data-testid={`connector-write-reconcile-applied-${write.writeId}`}
                      onClick={() => void handleReconcileWrite(write, 'confirmed_applied')}
                    >
                      {t('cloudConnReconcileAppliedBtn')}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      data-testid={`connector-write-reconcile-retry-${write.writeId}`}
                      onClick={() => void handleReconcileWrite(write, 'confirmed_not_applied_retry')}
                    >
                      {t('cloudConnReconcileRetryBtn')}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      data-testid={`connector-write-reconcile-cancel-${write.writeId}`}
                      onClick={() => void handleReconcileWrite(write, 'confirmed_not_applied_cancel')}
                    >
                      {t('cloudConnReconcileCancelBtn')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {isAdmin && (
        <div className={css.manualSection} data-testid="connector-enroll-form">
          <h5>{t('cloudConnEnrollHeading')}</h5>
          <div className={css.fields}>
            <label className={css.field}>
              <span>{t('cloudConnResourceIdLabel')}</span>
              <input type="text" value={enrollResourceId} data-testid="connector-enroll-resource-id" onChange={(e) => { setEnrollResourceId(e.target.value) }} />
            </label>
            <label className={css.field}>
              <span>{t('cloudConnLabelLabel')}</span>
              <input type="text" value={enrollLabel} data-testid="connector-enroll-label" onChange={(e) => { setEnrollLabel(e.target.value) }} />
            </label>
            <label className={css.field}>
              <span>{t('cloudConnProjectCodeLabel')}</span>
              <input type="text" value={enrollProjectCode} data-testid="connector-enroll-project" onChange={(e) => { setEnrollProjectCode(e.target.value) }} />
            </label>
            <label className={css.field}>
              <span>{t('cloudConnFeishuAppIdLabel')}</span>
              <input type="text" value={enrollAppId} data-testid="connector-enroll-app-id" onChange={(e) => { setEnrollAppId(e.target.value) }} />
            </label>
            <label className={css.field}>
              <span>{t('cloudConnFeishuTenantKeyLabel')}</span>
              <input type="text" value={enrollTenantKey} data-testid="connector-enroll-tenant-key" onChange={(e) => { setEnrollTenantKey(e.target.value) }} />
            </label>
            <label className={css.field}>
              <span>{t('cloudConnAppTokenLabel')}</span>
              <input type="text" value={enrollAppToken} data-testid="connector-enroll-app-token" onChange={(e) => { setEnrollAppToken(e.target.value) }} />
            </label>
            <label className={css.field}>
              <span>{t('cloudConnTableIdLabel')}</span>
              <input type="text" value={enrollTableId} data-testid="connector-enroll-table-id" onChange={(e) => { setEnrollTableId(e.target.value) }} />
            </label>
            <label className={css.field}>
              <span>{t('cloudConnRecordIdLabel')}</span>
              <input type="text" value={enrollRecordId} data-testid="connector-enroll-record-id" onChange={(e) => { setEnrollRecordId(e.target.value) }} />
            </label>
            <label className={css.field}>
              <span>{t('cloudConnReadFieldsLabel')}</span>
              <textarea value={enrollReadFieldsText} data-testid="connector-enroll-read-fields" onChange={(e) => { setEnrollReadFieldsText(e.target.value) }} />
            </label>
            <label className={css.field}>
              <span>{t('cloudConnWritableFieldIdLabel')}</span>
              <input type="text" value={enrollWritableFieldId} data-testid="connector-enroll-writable-field-id" onChange={(e) => { setEnrollWritableFieldId(e.target.value) }} />
            </label>
            <label className={css.field}>
              <span>{t('cloudConnWritableFieldNameLabel')}</span>
              <input type="text" value={enrollWritableFieldName} data-testid="connector-enroll-writable-field-name" onChange={(e) => { setEnrollWritableFieldName(e.target.value) }} />
            </label>
            <label className={css.field}>
              <span>{t('cloudConnApproversLabel')}</span>
              <input type="text" value={enrollApproversText} data-testid="connector-enroll-approvers" onChange={(e) => { setEnrollApproversText(e.target.value) }} />
            </label>
            <label className={css.field}>
              <span>{t('cloudConnAuthModeLabel')}</span>
              <select
                value={enrollAuthMode}
                data-testid="connector-enroll-auth-mode"
                onChange={(e) => { setEnrollAuthMode(e.target.value === 'caller_scoped_gateway' ? 'caller_scoped_gateway' : 'delegated_user_token') }}
              >
                <option value="delegated_user_token">{t('cloudConnAuthModeDelegated')}</option>
                <option value="caller_scoped_gateway">{t('cloudConnAuthModeGateway')}</option>
              </select>
            </label>
            {enrollAuthMode === 'caller_scoped_gateway' && (
              <label className={css.field}>
                <span>{t('cloudConnGatewayUrlLabel')}</span>
                <input type="url" value={enrollGatewayUrl} data-testid="connector-enroll-gateway-url" onChange={(e) => { setEnrollGatewayUrl(e.target.value) }} />
              </label>
            )}
            <label className={css.checkboxRow}>
              <input type="checkbox" checked={enrollReadEnabled} data-testid="connector-enroll-read-toggle" onChange={(e) => { setEnrollReadEnabled(e.target.checked) }} />
              <span>{t('cloudConnAllowReadToggle')}</span>
            </label>
            <label className={css.checkboxRow}>
              <input type="checkbox" checked={enrollWriteEnabled} data-testid="connector-enroll-write-toggle" onChange={(e) => { setEnrollWriteEnabled(e.target.checked) }} />
              <span>{t('cloudConnAllowWriteToggle')}</span>
            </label>
          </div>
          <div className={css.actions}>
            <button
              type="button"
              disabled={busy || !enrollResourceId.trim() || !enrollRecordId.trim()}
              data-testid="connector-enroll-submit-btn"
              onClick={() => void handleEnrollResource()}
            >
              {t('cloudConnEnrollBtn')}
            </button>
          </div>
        </div>
      )}
    </section>
  )
}

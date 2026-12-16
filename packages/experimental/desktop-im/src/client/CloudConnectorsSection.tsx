/**
 * Desktop UI section for Phase D institution-authorized Feishu Base connectors:
 * - Admin resource enrollment, revocation, protected credential bind/rotate/revoke,
 *   and live per-capability disablement (SSH-verified session + OS-native confirmation)
 * - Live projected record preview (strictly displays configured read projection fields only)
 * - Controlled single-field write preparation, immutable native-confirmed approval/rejection
 *   via `broker.confirmConnectorWrite` (signed `actionProof`, zero raw bearer token),
 *   approved execution, and operator reconciliation of indeterminate (`uncertain`) writes.
 *
 * @module @deepseek-ai/dsh-experimental-desktop-im/client/CloudConnectorsSection
 */

import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  disableConnectorCapabilityResultClientSchema,
  type CapabilityAudienceClient,
  type CloudConnectorPreviewClient,
  type CloudConnectorResourceClient,
  type CloudConnectorWriteBrokerContext,
  type CloudConnectorWriteBrokerPrepareInput,
  type CloudConnectorWriteClient,
  type CloudConnectorWritePrepareInput,
  type CloudOrgConnectionSummary,
  type CloudPhaseDReadinessClient,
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

/** Count writes needing operator attention (`prepared` or `uncertain`). */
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

function extractErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function extractResponseError(
  res: { readonly statusCode: number; readonly body: unknown },
  t: Translate,
): string {
  return typeof res.body === 'object' && res.body !== null && 'message' in res.body
    ? String(res.body.message)
    : `${t('cloudConnHttpStatus')} ${res.statusCode}`
}

function parseFieldBindingLines(raw: string): { fieldId: string; fieldName: string }[] {
  const out: { fieldId: string; fieldName: string }[] = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    const sep = trimmed.indexOf(':')
    if (sep <= 0 || sep === trimmed.length - 1) continue
    out.push({
      fieldId: trimmed.slice(0, sep).trim(),
      fieldName: trimmed.slice(sep + 1).trim(),
    })
  }
  return out
}

interface EffectiveConnectorGrantEntry {
  readonly audience: CapabilityAudienceClient
  readonly resourceId: string
  readonly operation: 'read_record' | 'update_field'
}

function listEffectiveConnectorGrants(
  grants: CloudPhaseDReadinessClient['activeEmployeeGrants'],
): readonly EffectiveConnectorGrantEntry[] {
  if (!grants) return []
  const expand = (
    audience: CapabilityAudienceClient,
    entries: readonly { readonly resourceId: string; readonly readRecord: boolean; readonly updateField: boolean }[],
  ): EffectiveConnectorGrantEntry[] => entries.flatMap(grant => [
    ...(grant.readRecord ? [{ audience, resourceId: grant.resourceId, operation: 'read_record' as const }] : []),
    ...(grant.updateField ? [{ audience, resourceId: grant.resourceId, operation: 'update_field' as const }] : []),
  ])
  return [
    ...expand('private', grants.private),
    ...expand('group', grants.group),
  ]
}

/**
 * Render the Settings → IM → Business Connectors (Phase D) management and approval section.
 *
 * @param props - Organization status, native broker, admin session resolver, companion actions, and locale translator.
 * @returns Accessible Desktop section for Phase D Feishu Base connector enrollment, credential custody, preview, and write approvals.
 */
export function CloudConnectorsSection({
  orgStatus,
  isolation,
  broker,
  adminSession,
  ensureAdminSession,
  onAdminSessionInvalidated,
  actions,
  onAttentionCountChange,
  onReadinessChange,
  t,
}: {
  orgStatus: CloudOrgConnectionSummary | null
  isolation: AdminIsolationStatusClient | null
  broker: NativeAdminBrokerClient
  adminSession?: RedactedAdminSessionClient | null | undefined
  ensureAdminSession?: (() => Promise<RedactedAdminSessionClient | null>) | undefined
  onAdminSessionInvalidated?: (() => void) | undefined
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

  // Admin protected credential custody form state (raw token is always cleared immediately on submit).
  const [credResourceId, setCredResourceId] = useState('')
  const [credMemberId, setCredMemberId] = useState(orgStatus?.memberId ?? '')
  const [credOpenId, setCredOpenId] = useState('')
  const [credTokenType, setCredTokenType] = useState('user_access_token')
  const [credTokenValue, setCredTokenValue] = useState('')
  const [credScopeRead, setCredScopeRead] = useState(true)
  const [credScopeWrite, setCredScopeWrite] = useState(true)
  const [credExpiresHours, setCredExpiresHours] = useState('2')
  const [credGatewayUrl, setCredGatewayUrl] = useState('')

  // Write preparation form state.
  const [selectedResourceId, setSelectedResourceId] = useState('')
  const [proposedValue, setProposedValue] = useState('')
  const [writeReason, setWriteReason] = useState('')
  const [reconcileReasons, setReconcileReasons] = useState<Record<string, string>>({})
  const pendingDisableOpRef = useRef<{ readonly key: string; readonly operationId: string } | null>(null)

  const isAdmin = orgStatus?.role === 'admin'
  const supportsV5 = orgStatus?.capabilities?.manifestVersions.includes(5) === true
  const effectiveConnectorGrants = listEffectiveConnectorGrants(readiness?.activeEmployeeGrants)
  const selectedCredResource = resources.find(r => r.resourceId === credResourceId) ?? null
  const credAuthMode = selectedCredResource?.authMode ?? 'delegated_user_token'

  const reload = useCallback(async (preserveError = false) => {
    setBusy(true)
    if (!preserveError) setErrorMessage(null)
    try {
      const [nextReadiness, nextResources, nextWrites] = await Promise.all([
        actions.getPhaseDReadiness(),
        actions.listResources(),
        actions.listWrites(),
      ])
      setReadiness(nextReadiness)
      onReadinessChange?.(nextReadiness)
      setResources(nextResources)
      setWrites(nextWrites)
      onAttentionCountChange?.(countAttentionConnectorWrites(nextWrites))
      const firstActive = nextResources.find(r => r.status === 'active') ?? nextResources[0]
      if (firstActive) {
        setSelectedResourceId(prev => prev || firstActive.resourceId)
        setCredResourceId(prev => prev || firstActive.resourceId)
      }
    } catch (error) {
      setErrorMessage(extractErrorMessage(error))
    } finally {
      setBusy(false)
    }
  }, [actions, onAttentionCountChange, onReadinessChange])

  useEffect(() => {
    void reload()
  }, [reload])

  const runAdminPrivilegedRequest = async (params: {
    readonly path: string
    readonly body: Record<string, unknown>
    readonly confirmation: Omit<Parameters<NativeAdminBrokerClient['privilegedRequest']>[0]['confirmation'], 'organizationName'>
  }): Promise<{ readonly ok: true; readonly body: unknown } | { readonly ok: false }> => {
    if (!orgStatus?.tenantId || !orgStatus.endpointUrl) return { ok: false }
    if (isolation?.isolated !== true) {
      setErrorMessage(t('cloudConnCredAdminIsolationRequired'))
      return { ok: false }
    }
    setBusy(true)
    setErrorMessage(null)
    setNotice(null)
    try {
      const session = adminSession ?? (ensureAdminSession ? await ensureAdminSession() : null)
      if (!session) {
        setErrorMessage(t('cloudInboxSessionExpiredNote'))
        return { ok: false }
      }
      const res = await broker.privilegedRequest({
        tenantId: session.tenantId,
        endpointUrl: session.endpointUrl,
        ...(orgStatus.caCertPem ? { caCertPem: orgStatus.caCertPem } : {}),
        ...(orgStatus.serverCertSha256 ? { serverCertSha256: orgStatus.serverCertSha256 } : {}),
        path: params.path,
        body: params.body,
        confirmation: {
          ...params.confirmation,
          organizationName: orgStatus.organizationName ?? orgStatus.tenantId,
        },
      })
      if (res.statusCode === 401 || res.statusCode === 403) {
        onAdminSessionInvalidated?.()
        setErrorMessage(t('cloudInboxSessionExpiredNote'))
        return { ok: false }
      }
      if (res.statusCode !== 200) {
        throw new Error(extractResponseError(res, t))
      }
      return { ok: true, body: res.body }
    } catch (error) {
      setErrorMessage(extractErrorMessage(error))
      return { ok: false }
    } finally {
      setBusy(false)
    }
  }

  const handleEnrollResource = async () => {
    const resourceId = enrollResourceId.trim()
    const recordId = enrollRecordId.trim()
    const projectCode = enrollProjectCode.trim()
    const tableId = enrollTableId.trim()
    const writableFieldName = enrollWritableFieldName.trim()
    const readProjectionFields = parseFieldBindingLines(enrollReadFieldsText)
    const allowedApproverMemberIds = enrollApproversText
      .split(',')
      .map(item => item.trim())
      .filter(Boolean)
    const result = await runAdminPrivilegedRequest({
      path: '/v1/admin/connectors/resources/enroll',
      body: {
        resourceId,
        label: enrollLabel.trim(),
        projectCode,
        feishuAppId: enrollAppId.trim(),
        feishuTenantKey: enrollTenantKey.trim(),
        appToken: enrollAppToken.trim(),
        tableId,
        recordId,
        readProjectionFields,
        writableField: {
          fieldId: enrollWritableFieldId.trim(),
          fieldName: writableFieldName,
          fieldType: 'text',
          maxLength: 256,
        },
        authMode: enrollAuthMode,
        ...(enrollAuthMode === 'caller_scoped_gateway' ? { gatewayUrl: enrollGatewayUrl.trim() } : {}),
        readEnabled: enrollReadEnabled,
        writeEnabled: enrollWriteEnabled,
        allowedApproverMemberIds,
      },
      confirmation: {
        action: 'enroll_connector_resource',
        requestId: resourceId,
        candidateRevisionId: recordId,
        audienceSummary: `${projectCode} · ${tableId}/${recordId} · ${writableFieldName}`,
      },
    })
    if (result.ok) {
      setNotice(t('cloudConnEnrolledNotice'))
      await reload()
    }
  }

  const handleRevokeResource = async (resource: CloudConnectorResourceClient) => {
    const result = await runAdminPrivilegedRequest({
      path: '/v1/admin/connectors/resources/revoke',
      body: { resourceId: resource.resourceId, reason: 'Revoked by administrator from Desktop' },
      confirmation: {
        action: 'revoke_connector_resource',
        requestId: resource.resourceId,
        audienceSummary: `${resource.projectCode} · ${resource.label} (${resource.recordId})`,
      },
    })
    if (result.ok) {
      setNotice(t('cloudConnRevokedNotice'))
      await reload()
    }
  }

  const handleBindCredential = async () => {
    const resourceId = credResourceId.trim()
    const rawSecret = credTokenValue.trim()
    // Clear the raw secret from rendered component state immediately before any I/O.
    setCredTokenValue('')
    const hours = Number(credExpiresHours)
    const ttlMs = (Number.isFinite(hours) && hours > 0 ? hours : 2) * 3_600_000
    const expiresAt = new Date(Date.now() + ttlMs).toISOString()
    const scopes = [
      ...(credScopeRead ? ['bitable:app:readonly'] : []),
      ...(credScopeWrite ? ['bitable:app'] : []),
    ]
    const body: Record<string, unknown> = credAuthMode === 'caller_scoped_gateway'
      ? {
        kind: 'caller_scoped_gateway',
        resourceId,
        ...(credGatewayUrl.trim() ? { gatewayUrl: credGatewayUrl.trim() } : {}),
        bearerToken: rawSecret,
        expiresAt,
      }
      : {
        kind: 'delegated_user_token',
        resourceId,
        memberId: credMemberId.trim(),
        feishuOpenId: credOpenId.trim(),
        tokenType: credTokenType.trim(),
        accessToken: rawSecret,
        scopes,
        expiresAt,
      }
    const result = await runAdminPrivilegedRequest({
      path: '/v1/admin/connectors/credentials/bind',
      body,
      confirmation: {
        action: 'bind_connector_credential',
        requestId: resourceId,
        audienceSummary: credAuthMode === 'caller_scoped_gateway'
          ? `${resourceId} · ${t('cloudConnAuthModeGateway')}`
          : `${resourceId} · ${credMemberId.trim()} (${credOpenId.trim()})`,
      },
    })
    if (result.ok) {
      setNotice(t('cloudConnCredBoundSuccess'))
      await reload()
    }
  }

  const handleRevokeCredential = async () => {
    const resourceId = credResourceId.trim()
    const memberId = credAuthMode === 'delegated_user_token' ? credMemberId.trim() : ''
    const result = await runAdminPrivilegedRequest({
      path: '/v1/admin/connectors/credentials/revoke',
      body: {
        resourceId,
        ...(memberId ? { memberId } : {}),
      },
      confirmation: {
        action: 'revoke_connector_credential',
        requestId: resourceId,
        audienceSummary: memberId ? `${resourceId} · ${memberId}` : `${resourceId} · ${t('cloudConnAuthModeGateway')}`,
      },
    })
    if (result.ok) {
      setNotice(t('cloudConnCredRevokedSuccess'))
      await reload()
    }
  }

  const handleDisableConnectorCapability = async (
    employeeId: string,
    connectorAuthSeq: number,
    entry: EffectiveConnectorGrantEntry,
  ) => {
    const opKey = `${employeeId}:${entry.resourceId}:${entry.operation}:${entry.audience}:${connectorAuthSeq}`
    if (pendingDisableOpRef.current?.key !== opKey) {
      pendingDisableOpRef.current = { key: opKey, operationId: `op-conn-disable-${randomUUID()}` }
    }
    const operationId = pendingDisableOpRef.current.operationId
    const result = await runAdminPrivilegedRequest({
      path: '/v1/admin/connectors/capabilities/disable',
      body: {
        employeeId,
        resourceId: entry.resourceId,
        operation: entry.operation,
        audience: entry.audience,
        expectedConnectorAuthSeq: connectorAuthSeq,
        operationId,
        reason: `Desktop admin disabled connector ${entry.resourceId}:${entry.operation} (${entry.audience})`,
      },
      confirmation: {
        action: 'disable_connector_capability',
        requestId: operationId,
        candidateRevisionId: `${employeeId}:${entry.resourceId}:${entry.operation}:${entry.audience}`,
        audienceSummary: `${employeeId} · ${entry.resourceId} · ${entry.operation} · ${entry.audience}`,
      },
    })
    if (result.ok) {
      const parsed = disableConnectorCapabilityResultClientSchema.parse(result.body)
      pendingDisableOpRef.current = null
      setNotice(
        `${t(parsed.idempotentReplay ? 'cloudActiveConnectorsDisableIdempotent' : 'cloudActiveConnectorsDisableSuccess')} #${parsed.connectorAuthSeq}`,
      )
      await reload()
    }
  }

  const handlePreview = async (resourceId: string) => {
    setBusy(true)
    setErrorMessage(null)
    try {
      setPreview(await actions.previewResource(resourceId))
    } catch (error) {
      setErrorMessage(extractErrorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  const handlePrepareWrite = async () => {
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
      setErrorMessage(extractErrorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  const runWriteBrokerConfirm = async (params: {
    readonly write: CloudConnectorWriteClient
    readonly brokerAction: 'approve' | 'reject' | 'reconcile'
    readonly path: '/v1/org/connectors/writes/decide' | '/v1/org/connectors/writes/reconcile'
    readonly buildBody: (ctx: CloudConnectorWriteBrokerContext) => Record<string, unknown>
    readonly buildConfirmation: (
      ctx: CloudConnectorWriteBrokerContext,
    ) => Parameters<NonNullable<NativeAdminBrokerClient['confirmConnectorWrite']>>[0]['confirmation']
    readonly successNoticeKey: ImLocaleKey
  }) => {
    if (!broker.confirmConnectorWrite || isolation?.isolated !== true) {
      setErrorMessage(t('cloudConnNativeRequired'))
      return
    }
    setBusy(true)
    setErrorMessage(null)
    setNotice(null)
    try {
      const ctx = await actions.prepareWriteBroker({ writeId: params.write.writeId, action: params.brokerAction })
      const res = await broker.confirmConnectorWrite({
        endpointUrl: ctx.endpointUrl,
        caCertPem: ctx.caCertPem,
        serverCertSha256: ctx.serverCertSha256,
        actionProof: ctx.actionProof,
        path: params.path,
        body: params.buildBody(ctx),
        confirmation: params.buildConfirmation(ctx),
      })
      if (res.statusCode !== 200) {
        throw new Error(extractResponseError(res, t))
      }
      setNotice(t(params.successNoticeKey))
      await reload()
    } catch (error) {
      setErrorMessage(extractErrorMessage(error))
      await reload(true)
    } finally {
      setBusy(false)
    }
  }

  const handleDecideWrite = async (write: CloudConnectorWriteClient, decision: 'approve' | 'reject') => {
    await runWriteBrokerConfirm({
      write,
      brokerAction: decision,
      path: '/v1/org/connectors/writes/decide',
      buildBody: ctx => ({
        writeId: ctx.record.writeId,
        decision,
        expectedBindingDigest: ctx.record.bindingDigest,
        expectedResourceId: ctx.record.resourceId,
        expectedRecordId: ctx.record.recordId,
        expectedFieldId: ctx.record.fieldId,
        expectedFieldName: ctx.record.fieldName,
        expectedProposedValueSha256: ctx.record.proposedValueSha256,
        expectedAudience: ctx.record.audience,
      }),
      buildConfirmation: ctx => ({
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
      }),
      successNoticeKey: decision === 'approve' ? 'cloudConnApprovedNotice' : 'cloudConnRejectedNotice',
    })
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
      setErrorMessage(extractErrorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  const handleReconcileWrite = async (
    write: CloudConnectorWriteClient,
    outcome: 'confirmed_applied' | 'confirmed_not_applied_cancel' | 'confirmed_not_applied_retry',
  ) => {
    const reason = reconcileReasons[write.writeId]?.trim() || t('cloudConnReconcileDefaultReason')
    await runWriteBrokerConfirm({
      write,
      brokerAction: 'reconcile',
      path: '/v1/org/connectors/writes/reconcile',
      buildBody: ctx => ({
        writeId: ctx.record.writeId,
        expectedBindingDigest: ctx.record.bindingDigest,
        outcome,
        reason,
      }),
      buildConfirmation: ctx => ({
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
      }),
      successNoticeKey: 'cloudConnReconciledNotice',
    })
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

      {isAdmin && readiness && (
        <div className={css.manualSection} data-testid="connector-live-disable-section">
          <div className={css.metaRow}>
            <h5>{t('cloudConnDisableHeading')}</h5>
            <span className={css.monoMeta} data-testid="connector-auth-seq">
              {`${t('cloudActiveConnectorsSeq')}: ${readiness.connectorAuthSeq}`}
            </span>
          </div>
          {!readiness.activeEmployeeGrants || effectiveConnectorGrants.length === 0 ? (
            <p className={css.hint} data-testid="connector-live-grants-empty">{t('cloudActiveConnectorsNone')}</p>
          ) : (() => {
            const activeEmpId = readiness.activeEmployeeGrants.employeeId
            return (
              <ul className={css.issueList} data-testid="connector-live-grants-list">
                {effectiveConnectorGrants.map(entry => (
                  <li key={`${entry.audience}:${entry.resourceId}:${entry.operation}`} className={css.metaRow}>
                    <span>
                      {`${t(entry.audience === 'private' ? 'cloudInboxAudiencePrivate' : 'cloudInboxAudienceGroup')} · ${entry.resourceId} · ${entry.operation}`}
                    </span>
                    <button
                      type="button"
                      disabled={busy}
                      data-testid={`connector-disable-cap-${entry.resourceId}-${entry.operation}-${entry.audience}`}
                      onClick={() => void handleDisableConnectorCapability(activeEmpId, readiness.connectorAuthSeq, entry)}
                    >
                      {t('cloudActiveConnectorsDisableBtn')}
                    </button>
                  </li>
                ))}
              </ul>
            )
          })()}
          {readiness.disabledCapabilities.length > 0 && (
            <ul className={css.issueList} data-testid="connector-disabled-caps-list">
              {readiness.disabledCapabilities.map(item => (
                <li key={`${item.employeeId}:${item.resourceId}:${item.operation}:${item.audience}`}>
                  {`${t('cloudActiveCapabilitiesDisabledBadge')} · ${item.employeeId} · ${item.resourceId} · ${item.operation} · ${item.audience} (#${item.disabledAtSeq})`}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {isAdmin && resources.some(r => r.status === 'active') && (
        <div className={css.manualSection} data-testid="connector-credential-form">
          <h5>{t('cloudConnCredHeading')}</h5>
          <p className={css.hint}>{t('cloudConnCredHint')}</p>
          <div className={css.fields}>
            <label className={css.field}>
              <span>{t('cloudConnCredResourceLabel')}</span>
              <select
                value={credResourceId}
                data-testid="connector-cred-resource-select"
                onChange={(e) => { setCredResourceId(e.target.value) }}
              >
                {resources.filter(r => r.status === 'active').map(res => (
                  <option key={res.resourceId} value={res.resourceId}>{res.label} ({res.resourceId})</option>
                ))}
              </select>
            </label>
            {credAuthMode === 'delegated_user_token' ? (
              <>
                <label className={css.field}>
                  <span>{t('cloudConnCredMemberIdLabel')}</span>
                  <input type="text" value={credMemberId} data-testid="connector-cred-member-id" onChange={(e) => { setCredMemberId(e.target.value) }} />
                </label>
                <label className={css.field}>
                  <span>{t('cloudConnCredOpenIdLabel')}</span>
                  <input type="text" value={credOpenId} data-testid="connector-cred-open-id" onChange={(e) => { setCredOpenId(e.target.value) }} />
                </label>
                <label className={css.field}>
                  <span>{t('cloudConnCredTokenTypeLabel')}</span>
                  <input type="text" value={credTokenType} data-testid="connector-cred-token-type" onChange={(e) => { setCredTokenType(e.target.value) }} />
                </label>
                <label className={css.checkboxRow}>
                  <input type="checkbox" checked={credScopeRead} data-testid="connector-cred-scope-read" onChange={(e) => { setCredScopeRead(e.target.checked) }} />
                  <span>{t('cloudConnCredScopeReadLabel')}</span>
                </label>
                <label className={css.checkboxRow}>
                  <input type="checkbox" checked={credScopeWrite} data-testid="connector-cred-scope-write" onChange={(e) => { setCredScopeWrite(e.target.checked) }} />
                  <span>{t('cloudConnCredScopeWriteLabel')}</span>
                </label>
              </>
            ) : (
              <label className={css.field}>
                <span>{t('cloudConnGatewayUrlLabel')}</span>
                <input type="url" value={credGatewayUrl} data-testid="connector-cred-gateway-url" onChange={(e) => { setCredGatewayUrl(e.target.value) }} />
              </label>
            )}
            <label className={css.field}>
              <span>{t('cloudConnCredTokenValueLabel')}</span>
              <input
                type="password"
                autoComplete="new-password"
                value={credTokenValue}
                data-testid="connector-cred-token-value"
                onChange={(e) => { setCredTokenValue(e.target.value) }}
              />
            </label>
            <label className={css.field}>
              <span>{t('cloudConnCredExpiresHoursLabel')}</span>
              <input type="text" value={credExpiresHours} data-testid="connector-cred-expires-hours" onChange={(e) => { setCredExpiresHours(e.target.value) }} />
            </label>
          </div>
          <div className={css.actions}>
            <button
              type="button"
              disabled={busy || !credResourceId.trim() || !credTokenValue.trim()}
              data-testid="connector-cred-bind-btn"
              onClick={() => void handleBindCredential()}
            >
              {t('cloudConnCredBindBtn')}
            </button>
            <button
              type="button"
              disabled={busy || !credResourceId.trim()}
              data-testid="connector-cred-revoke-btn"
              onClick={() => void handleRevokeCredential()}
            >
              {t('cloudConnCredRevokeBtn')}
            </button>
          </div>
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

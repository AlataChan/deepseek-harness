/** Active cloud employee public web capability status and SSH-verified immediate disable controls. */
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { useRef, useState } from 'react'
import {
  disableConnectorCapabilityResultClientSchema,
  disableEmployeeCapabilityResultClientSchema,
  type CapabilityAudienceClient,
  type CloudCapabilityStatusClient,
  type CloudOrgConnectionSummary,
  type CloudPhaseDReadinessClient,
  type OptionalWebCapabilityClient,
} from '../cloud-publish-schema.ts'
import type { ImLocaleKey } from './locales.ts'
import type {
  AdminIsolationStatusClient,
  NativeAdminBrokerClient,
  RedactedAdminSessionClient,
} from './native-broker.ts'
import css from './ImSettings.module.css'

type Translate = (key: ImLocaleKey) => string

/**
 * Display the active single-employee revision's per-audience effective public web capabilities
 * and allow an SSH-verified administrator to immediately disable any `(capability, audience)`
 * through native OS confirmation bound to the observed `authorizationSeq` and an idempotent `operationId`.
 *
 * @param props - Live capability status, org state, native broker, admin session resolver, and refresh hook.
 * @returns Active capability control section, or `null` when unavailable.
 */
export function CloudActiveCapabilitiesSection({
  capabilityStatus,
  phaseDReadiness,
  orgStatus,
  broker,
  isolation,
  adminSession,
  ensureAdminSession,
  onAdminSessionInvalidated,
  onRefreshStatus,
  t,
}: {
  capabilityStatus: CloudCapabilityStatusClient | null
  phaseDReadiness?: CloudPhaseDReadinessClient | null | undefined
  orgStatus: CloudOrgConnectionSummary | null
  broker: NativeAdminBrokerClient
  isolation: AdminIsolationStatusClient | null
  adminSession: RedactedAdminSessionClient | null
  ensureAdminSession?: (() => Promise<RedactedAdminSessionClient | null>) | undefined
  onAdminSessionInvalidated: () => void
  onRefreshStatus: () => Promise<void>
  t: Translate
}) {
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const pendingOpRef = useRef<{ readonly key: string; readonly operationId: string } | null>(null)

  if (!capabilityStatus) return null
  const active = capabilityStatus.activeRevision
  const employeeId = active.sourceKind === 'employee' ? active.targetId : null
  const isolated = isolation?.isolated === true
  const canActAsAdmin = isolated && Boolean(adminSession || ensureAdminSession)
  const effectiveEntries: { readonly audience: CapabilityAudienceClient; readonly capability: OptionalWebCapabilityClient }[] = [
    ...active.effectiveCapabilities.private.effective.map(capability => ({ audience: 'private' as const, capability })),
    ...active.effectiveCapabilities.group.effective.map(capability => ({ audience: 'group' as const, capability })),
  ]
  const activeConnectorGrants = phaseDReadiness?.activeEmployeeGrants ?? null
  const connectorEffectiveEntries: {
    readonly audience: CapabilityAudienceClient
    readonly resourceId: string
    readonly operation: 'read_record' | 'update_field'
  }[] = activeConnectorGrants
    ? [
      ...activeConnectorGrants.private.flatMap(grant => [
        ...(grant.readRecord ? [{ audience: 'private' as const, resourceId: grant.resourceId, operation: 'read_record' as const }] : []),
        ...(grant.updateField ? [{ audience: 'private' as const, resourceId: grant.resourceId, operation: 'update_field' as const }] : []),
      ]),
      ...activeConnectorGrants.group.flatMap(grant => [
        ...(grant.readRecord ? [{ audience: 'group' as const, resourceId: grant.resourceId, operation: 'read_record' as const }] : []),
        ...(grant.updateField ? [{ audience: 'group' as const, resourceId: grant.resourceId, operation: 'update_field' as const }] : []),
      ]),
    ]
    : []

  const handleDisableConnector = async (
    targetEmployeeId: string,
    resourceId: string,
    operation: 'read_record' | 'update_field',
    audience: CapabilityAudienceClient,
  ) => {
    if (!phaseDReadiness) return
    const opKey = `conn:${targetEmployeeId}:${resourceId}:${operation}:${audience}:${phaseDReadiness.connectorAuthSeq}`
    if (pendingOpRef.current?.key !== opKey) {
      pendingOpRef.current = { key: opKey, operationId: `op-conn-disable-${randomUUID()}` }
    }
    const operationId = pendingOpRef.current.operationId
    setBusyKey(`conn:${resourceId}:${operation}:${audience}`)
    setNotice(null)
    setErrorMsg(null)
    try {
      const session = adminSession ?? (ensureAdminSession ? await ensureAdminSession() : null)
      if (!session) {
        setErrorMsg(t('cloudInboxSessionExpiredNote'))
        return
      }
      const res = await broker.privilegedRequest({
        tenantId: session.tenantId,
        endpointUrl: session.endpointUrl,
        ...(orgStatus?.caCertPem ? { caCertPem: orgStatus.caCertPem } : {}),
        ...(orgStatus?.serverCertSha256 ? { serverCertSha256: orgStatus.serverCertSha256 } : {}),
        path: '/v1/admin/connectors/capabilities/disable',
        body: {
          employeeId: targetEmployeeId,
          resourceId,
          operation,
          audience,
          expectedConnectorAuthSeq: phaseDReadiness.connectorAuthSeq,
          operationId,
          reason: `Desktop admin disabled connector ${resourceId}:${operation} (${audience})`,
        },
        confirmation: {
          action: 'disable_connector_capability',
          organizationName: orgStatus?.organizationName ?? capabilityStatus.tenantId,
          requestId: operationId,
          candidateRevisionId: `${targetEmployeeId}:${resourceId}:${operation}:${audience}`,
          audienceSummary: `${targetEmployeeId} · ${resourceId} · ${operation} · ${audience}`,
        },
      })
      if (res.statusCode === 401 || res.statusCode === 403) {
        onAdminSessionInvalidated()
        setErrorMsg(t('cloudInboxSessionExpiredNote'))
        return
      }
      if (res.statusCode !== 200) {
        throw new Error(typeof res.body === 'object' && res.body !== null && 'message' in res.body
          ? String(res.body.message)
          : t('cloudActionError'))
      }
      const parsed = disableConnectorCapabilityResultClientSchema.parse(res.body)
      pendingOpRef.current = null
      setNotice(
        `${t(parsed.idempotentReplay ? 'cloudActiveConnectorsDisableIdempotent' : 'cloudActiveConnectorsDisableSuccess')} #${parsed.connectorAuthSeq}`,
      )
      await onRefreshStatus()
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : t('cloudActionError'))
    } finally {
      setBusyKey(null)
    }
  }

  const handleDisable = async (capability: OptionalWebCapabilityClient, audience: CapabilityAudienceClient) => {
    if (!employeeId) return
    const opKey = `${employeeId}:${capability}:${audience}:${capabilityStatus.authorizationSeq}`
    if (pendingOpRef.current?.key !== opKey) {
      pendingOpRef.current = { key: opKey, operationId: `op-disable-${randomUUID()}` }
    }
    const operationId = pendingOpRef.current.operationId
    setBusyKey(`${capability}:${audience}`)
    setNotice(null)
    setErrorMsg(null)
    try {
      const session = adminSession ?? (ensureAdminSession ? await ensureAdminSession() : null)
      if (!session) {
        setErrorMsg(t('cloudInboxSessionExpiredNote'))
        return
      }
      const res = await broker.privilegedRequest({
        tenantId: session.tenantId,
        endpointUrl: session.endpointUrl,
        ...(orgStatus?.caCertPem ? { caCertPem: orgStatus.caCertPem } : {}),
        ...(orgStatus?.serverCertSha256 ? { serverCertSha256: orgStatus.serverCertSha256 } : {}),
        path: '/v1/admin/deployments/capabilities/disable',
        body: {
          employeeId,
          capability,
          audience,
          expectedAuthorizationSeq: capabilityStatus.authorizationSeq,
          operationId,
          reason: `Desktop admin disabled ${capability} (${audience})`,
        },
        confirmation: {
          action: 'disable_employee_capability',
          organizationName: orgStatus?.organizationName ?? capabilityStatus.tenantId,
          requestId: operationId,
          candidateRevisionId: `${employeeId}:${capability}:${audience}`,
          audienceSummary: `${employeeId} · ${capability} · ${audience}`,
        },
      })
      if (res.statusCode === 401 || res.statusCode === 403) {
        onAdminSessionInvalidated()
        setErrorMsg(t('cloudInboxSessionExpiredNote'))
        return
      }
      if (res.statusCode !== 200) {
        throw new Error(typeof res.body === 'object' && res.body !== null && 'message' in res.body
          ? String(res.body.message)
          : t('cloudActionError'))
      }
      const parsed = disableEmployeeCapabilityResultClientSchema.parse(res.body)
      pendingOpRef.current = null
      setNotice(
        `${t(parsed.idempotentReplay ? 'cloudActiveCapabilitiesDisableIdempotent' : 'cloudActiveCapabilitiesDisableSuccess')} #${parsed.authorizationSeq}`,
      )
      await onRefreshStatus()
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : t('cloudActionError'))
    } finally {
      setBusyKey(null)
    }
  }

  return (
    <section className={css.manualSection} data-testid="cloud-active-capabilities-section">
      <div className={css.metaRow}>
        <h4>{t('cloudActiveCapabilitiesTitle')}</h4>
        <span className={css.monoMeta} data-testid="cloud-active-capabilities-seq">
          {`${t('cloudActiveCapabilitiesSeq')}: ${capabilityStatus.authorizationSeq}`}
        </span>
        <button
          type="button"
          disabled={busyKey !== null}
          data-testid="cloud-active-capabilities-refresh-btn"
          onClick={() => void onRefreshStatus()}
        >
          {t('cloudActiveCapabilitiesRefresh')}
        </button>
      </div>
      {employeeId && (
        <p className={css.monoMeta}>
          {`${active.targetName ?? employeeId} (${active.revisionId} · #${active.generation})`}
        </p>
      )}
      {!employeeId && active.sourceKind === 'workflow' && active.workflowTarget && (
        <p className={css.monoMeta} data-testid="cloud-active-workflow-target">
          {`${t('cloudActiveCapabilitiesWorkflowTarget')}: ${active.workflowTarget.workflowId}@${active.workflowTarget.workflowVersion} (${active.revisionId} · #${active.generation})`}
        </p>
      )}
      {effectiveEntries.length === 0 ? (
        <p className={css.hint}>{t('cloudActiveCapabilitiesNoActiveWeb')}</p>
      ) : (
        <ul className={css.issueList}>
          {effectiveEntries.map(({ audience, capability }) => (
            <li key={`${audience}:${capability}`} className={css.metaRow}>
              <span>
                {`${t(audience === 'private' ? 'cloudInboxAudiencePrivate' : 'cloudInboxAudienceGroup')} · ${capability}`}
              </span>
              {employeeId && (
                <button
                  type="button"
                  disabled={busyKey !== null || !canActAsAdmin}
                  data-testid={`cloud-disable-capability-${capability}-${audience}`}
                  onClick={() => void handleDisable(capability, audience)}
                >
                  {t('cloudActiveCapabilitiesDisableBtn')}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {capabilityStatus.disabledCapabilities.length > 0 && (
        <ul className={css.issueList} data-testid="cloud-disabled-capabilities-list">
          {capabilityStatus.disabledCapabilities.map(item => (
            <li key={`${item.employeeId}:${item.capability}:${item.audience}`}>
              {`${t('cloudActiveCapabilitiesDisabledBadge')} · ${item.employeeId} · ${item.capability} · ${item.audience} (#${item.disabledAtSeq})`}
            </li>
          ))}
        </ul>
      )}
      {phaseDReadiness && (
        <div className={css.manualSection} data-testid="cloud-active-connectors-section">
          <div className={css.metaRow}>
            <h5>{t('cloudActiveConnectorsTitle')}</h5>
            <span className={css.monoMeta} data-testid="cloud-active-connectors-seq">
              {`${t('cloudActiveConnectorsSeq')}: ${phaseDReadiness.connectorAuthSeq}`}
            </span>
          </div>
          {connectorEffectiveEntries.length === 0 ? (
            <p className={css.hint} data-testid="cloud-active-connectors-empty">{t('cloudActiveConnectorsNone')}</p>
          ) : (
            <ul className={css.issueList} data-testid="cloud-active-connectors-list">
              {connectorEffectiveEntries.map(({ audience, resourceId, operation }) => (
                <li key={`${audience}:${resourceId}:${operation}`} className={css.metaRow}>
                  <span>
                    {`${t(audience === 'private' ? 'cloudInboxAudiencePrivate' : 'cloudInboxAudienceGroup')} · ${resourceId} · ${operation}`}
                  </span>
                  {activeConnectorGrants && (
                    <button
                      type="button"
                      disabled={busyKey !== null || !canActAsAdmin}
                      data-testid={`cloud-disable-connector-${resourceId}-${operation}-${audience}`}
                      onClick={() => void handleDisableConnector(activeConnectorGrants.employeeId, resourceId, operation, audience)}
                    >
                      {t('cloudActiveConnectorsDisableBtn')}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {phaseDReadiness.disabledCapabilities.length > 0 && (
            <ul className={css.issueList} data-testid="cloud-disabled-connectors-list">
              {phaseDReadiness.disabledCapabilities.map(item => (
                <li key={`${item.employeeId}:${item.resourceId}:${item.operation}:${item.audience}`}>
                  {`${t('cloudActiveCapabilitiesDisabledBadge')} · ${item.employeeId} · ${item.resourceId} · ${item.operation} · ${item.audience} (#${item.disabledAtSeq})`}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {notice && <div className={css.notice} role="status" data-testid="cloud-disable-capability-notice">{notice}</div>}
      {errorMsg && <div className={css.notice} role="alert">{errorMsg}</div>}
    </section>
  )
}

/**
 * Authenticated Desktop section for Phase C tenant-owned cloud schedules, stop conditions,
 * separate execution vs delivery status inspection, and operator reconciliation of uncertain sends.
 *
 * Read operations use the enrolled organization device; all create/stop/trigger/reconcile
 * mutations travel strictly through the OS-isolated native admin broker with native confirmation.
 *
 * @module @deepseek-ai/dsh-experimental-desktop-im/client/CloudSchedulesSection
 */

import { useCallback, useEffect, useState } from 'react'
import {
  cloudProjectAgentIdentityClientSchema,
  cloudTenantScheduleCeilingsClientSchema,
  type CloudOrgConnectionSummary,
  type CloudPhaseCReadinessClient,
  type CloudProjectAgentIdentityClient,
  type CloudScheduleClient,
  type CloudScheduleOccurrenceClient,
  type CloudTenantScheduleCeilingsClient,
} from '../cloud-publish-schema.ts'
import type {
  AdminConfirmationSpecClient,
  NativeAdminBrokerClient,
  RedactedAdminSessionClient,
} from './native-broker.ts'
import type { ImLocaleKey } from './locales.ts'
import css from './ImSettings.module.css'

type Translate = (key: ImLocaleKey) => string

/** Companion read operations for Phase C schedules and occurrences. */
export interface CloudSchedulesActions {
  listSchedules(this: void, filter?: {
    readonly projectCode?: string | undefined
    readonly state?: 'active' | 'paused' | 'stopped' | 'completed' | undefined
  }): Promise<readonly CloudScheduleClient[]>
  listOccurrences(this: void, filter?: {
    readonly scheduleRuleId?: string | undefined
    readonly projectCode?: string | undefined
    readonly deliveryStatus?: 'pending' | 'sent' | 'platform_accepted' | 'uncertain' | 'suppressed' | 'failed' | undefined
  }): Promise<readonly CloudScheduleOccurrenceClient[]>
}

function scheduleStateKey(state: CloudScheduleClient['state']): ImLocaleKey {
  switch (state) {
    case 'active': return 'cloudSchedulesStateActive'
    case 'paused': return 'cloudSchedulesStatePaused'
    case 'suspended': return 'cloudSchedulesStateSuspended'
    case 'stopped': return 'cloudSchedulesStateStopped'
    case 'completed': return 'cloudSchedulesStateCompleted'
  }
}

function identityStatusKey(status: CloudProjectAgentIdentityClient['effectiveStatus']): ImLocaleKey {
  switch (status) {
    case 'active': return 'cloudSchedulesIdentityStatusActive'
    case 'renewal_required': return 'cloudSchedulesIdentityStatusRenewal'
    case 'disabled': return 'cloudSchedulesIdentityStatusDisabled'
    case 'revoked': return 'cloudSchedulesIdentityStatusRevoked'
  }
}

function executionKey(status: CloudScheduleOccurrenceClient['executionStatus']): ImLocaleKey {
  switch (status) {
    case 'admitted': return 'cloudSchedulesExecAdmitted'
    case 'completed': return 'cloudSchedulesExecCompleted'
    case 'failed': return 'cloudSchedulesExecFailed'
    case 'skipped_stopped': return 'cloudSchedulesExecSkipped'
  }
}

function deliveryKey(status: CloudScheduleOccurrenceClient['deliveryStatus']): ImLocaleKey {
  switch (status) {
    case 'pending': return 'cloudSchedulesDelivPending'
    case 'sending': return 'cloudSchedulesDelivSending'
    case 'sent': return 'cloudSchedulesDelivSent'
    case 'platform_accepted': return 'cloudSchedulesDelivAccepted'
    case 'uncertain': return 'cloudSchedulesDelivUncertain'
    case 'suppressed': return 'cloudSchedulesDelivSuppressed'
    case 'failed': return 'cloudSchedulesDelivFailed'
  }
}

/**
 * Render Phase C cloud schedules, stop-condition controls, and uncertain delivery reconciliation.
 *
 * @param props - Organization summary, truthful Phase C readiness, companion actions, native broker, and locale.
 * @returns Accessible schedules management panel.
 */
export function CloudSchedulesSection({
  orgStatus,
  phaseCReadiness,
  actions,
  broker,
  ensureAdminSession,
  t,
}: {
  orgStatus: CloudOrgConnectionSummary | null
  phaseCReadiness: CloudPhaseCReadinessClient | null
  actions: CloudSchedulesActions
  broker: NativeAdminBrokerClient
  ensureAdminSession: () => Promise<RedactedAdminSessionClient | null>
  t: Translate
}) {
  const [schedules, setSchedules] = useState<readonly CloudScheduleClient[]>([])
  const [occurrences, setOccurrences] = useState<readonly CloudScheduleOccurrenceClient[]>([])
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const [projectCode, setProjectCode] = useState(orgStatus?.authorizedProjects[0] ?? 'proj-a')
  const [title, setTitle] = useState('')
  const [prompt, setPrompt] = useState('')
  const [cronExpr, setCronExpr] = useState('0 9 * * *')
  const [channel, setChannel] = useState<'feishu' | 'dingtalk'>('feishu')
  const [destinationType, setDestinationType] = useState<'p2p' | 'group'>('p2p')
  const [appId, setAppId] = useState('')
  const [enterpriseId, setEnterpriseId] = useState('')
  const [personKey, setPersonKey] = useState('')
  const [destinationChatId, setDestinationChatId] = useState('')
  const [maxRunsText, setMaxRunsText] = useState('')
  const [stopOnFailure, setStopOnFailure] = useState(false)

  // P2 SSH-verified host-admin governance state (ceilings & dedicated project agent execution identities)
  const [govLoaded, setGovLoaded] = useState(false)
  const [ceilings, setCeilings] = useState<CloudTenantScheduleCeilingsClient | null>(null)
  const [identities, setIdentities] = useState<readonly CloudProjectAgentIdentityClient[]>([])
  const [ceilEnabled, setCeilEnabled] = useState(true)
  const [ceilMaxProj, setCeilMaxProj] = useState('10')
  const [ceilMaxTenant, setCeilMaxTenant] = useState('50')
  const [ceilMinInterval, setCeilMinInterval] = useState('60')
  const [ceilMaxSteps, setCeilMaxSteps] = useState('12')
  const [ceilMaxRetries, setCeilMaxRetries] = useState('2')
  const [ceilMaxConsecFail, setCeilMaxConsecFail] = useState('3')
  const [ceilMaxTokensRun, setCeilMaxTokensRun] = useState('32000')
  const [ceilMaxTokensSched, setCeilMaxTokensSched] = useState('500000')
  const [ceilMaxTokensDaily, setCeilMaxTokensDaily] = useState('1000000')
  const [idProjectCode, setIdProjectCode] = useState(orgStatus?.authorizedProjects[0] ?? 'proj-a')
  const [idDisplayName, setIdDisplayName] = useState('')
  const [idAllowedTools, setIdAllowedTools] = useState('project_plan_query,project_plan_mutate,project_kb_retrieve,project_kb_read')
  const [idAllowedTargets, setIdAllowedTargets] = useState('')
  const [idExpiryHours, setIdExpiryHours] = useState('720')

  const isAdmin = orgStatus?.role === 'admin' && orgStatus.nativeAdminDevice === true
  const schedulerQualified = phaseCReadiness?.scheduling.qualified ?? false

  const refresh = useCallback(async () => {
    if (!orgStatus?.connected) return
    setBusy(true)
    setErrorMsg(null)
    try {
      const [scheds, occs] = await Promise.all([
        actions.listSchedules(),
        actions.listOccurrences(),
      ])
      setSchedules(scheds)
      setOccurrences(occs)
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : t('cloudActionError'))
    } finally {
      setBusy(false)
    }
  }, [actions, orgStatus?.connected, t])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const callPrivileged = async (
    path: string,
    body: Record<string, unknown>,
    action: AdminConfirmationSpecClient['action'],
    requestId: string,
    audienceSummary: string,
  ): Promise<void> => {
    if (!orgStatus?.tenantId || !orgStatus.endpointUrl) return
    const session = await ensureAdminSession()
    if (!session) throw new Error(t('cloudDingTalkVerifyAdmin'))
    const res = await broker.privilegedRequest({
      tenantId: orgStatus.tenantId,
      endpointUrl: orgStatus.endpointUrl,
      caCertPem: orgStatus.caCertPem ?? undefined,
      serverCertSha256: orgStatus.serverCertSha256 ?? undefined,
      path,
      body,
      confirmation: {
        action,
        organizationName: orgStatus.organizationName ?? session.organizationName,
        requestId,
        audienceSummary,
      },
    })
    if (res.statusCode !== 200) {
      const message = typeof res.body === 'object' && res.body !== null && 'message' in res.body && typeof res.body.message === 'string'
        ? res.body.message
        : t('cloudActionError')
      throw new Error(message)
    }
  }

  const callAdminRead = async (path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (!orgStatus?.tenantId || !orgStatus.endpointUrl) return {}
    const session = await ensureAdminSession()
    if (!session) throw new Error(t('cloudDingTalkVerifyAdmin'))
    const res = await broker.adminApiRequest({
      tenantId: orgStatus.tenantId,
      endpointUrl: orgStatus.endpointUrl,
      caCertPem: orgStatus.caCertPem ?? undefined,
      serverCertSha256: orgStatus.serverCertSha256 ?? undefined,
      path,
      body,
    })
    if (res.statusCode !== 200) {
      const message = typeof res.body === 'object' && res.body !== null && 'message' in res.body && typeof res.body.message === 'string'
        ? res.body.message
        : t('cloudActionError')
      throw new Error(message)
    }
    return typeof res.body === 'object' && res.body !== null ? res.body as Record<string, unknown> : {}
  }

  const applyCeilingsForm = (next: CloudTenantScheduleCeilingsClient): void => {
    setCeilings(next)
    setCeilEnabled(next.projectSchedulingEnabled)
    setCeilMaxProj(String(next.maxActiveSchedulesPerProject))
    setCeilMaxTenant(String(next.maxActiveSchedulesPerTenant))
    setCeilMinInterval(String(next.minIntervalSeconds))
    setCeilMaxSteps(String(next.maxStepsPerRun))
    setCeilMaxRetries(String(next.maxRetriesPerOccurrence))
    setCeilMaxConsecFail(String(next.maxConsecutiveFailures))
    setCeilMaxTokensRun(String(next.maxTokensPerRun))
    setCeilMaxTokensSched(String(next.maxTokensPerScheduleTotal))
    setCeilMaxTokensDaily(String(next.maxTokensPerProjectDaily))
  }

  const refreshAdminGovernance = async (): Promise<void> => {
    setBusy(true)
    setErrorMsg(null)
    try {
      const [ceilRes, idRes] = await Promise.all([
        callAdminRead('/v1/admin/schedules/ceilings/get', {}),
        callAdminRead('/v1/admin/schedules/identities/list', {}),
      ])
      if ('ceilings' in ceilRes) {
        applyCeilingsForm(cloudTenantScheduleCeilingsClientSchema.parse(ceilRes.ceilings))
      }
      if ('identities' in idRes && Array.isArray(idRes.identities)) {
        setIdentities(idRes.identities.map(item => cloudProjectAgentIdentityClientSchema.parse(item)))
      }
      setGovLoaded(true)
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : t('cloudActionError'))
    } finally {
      setBusy(false)
    }
  }

  const handleSaveCeilings = async (): Promise<void> => {
    setBusy(true)
    setErrorMsg(null)
    setNotice(null)
    try {
      const body: Record<string, unknown> = {
        projectSchedulingEnabled: ceilEnabled,
        maxActiveSchedulesPerProject: Number.parseInt(ceilMaxProj, 10),
        maxActiveSchedulesPerTenant: Number.parseInt(ceilMaxTenant, 10),
        minIntervalSeconds: Number.parseInt(ceilMinInterval, 10),
        maxStepsPerRun: Number.parseInt(ceilMaxSteps, 10),
        maxRetriesPerOccurrence: Number.parseInt(ceilMaxRetries, 10),
        maxConsecutiveFailures: Number.parseInt(ceilMaxConsecFail, 10),
        maxTokensPerRun: Number.parseInt(ceilMaxTokensRun, 10),
        maxTokensPerScheduleTotal: Number.parseInt(ceilMaxTokensSched, 10),
        maxTokensPerProjectDaily: Number.parseInt(ceilMaxTokensDaily, 10),
        allowedChannels: ceilings?.allowedChannels ?? ['feishu', 'dingtalk'],
      }
      await callPrivileged(
        '/v1/admin/schedules/ceilings/set',
        body,
        'set_schedule_ceilings',
        orgStatus?.tenantId ?? 'tenant',
        `enabled=${String(ceilEnabled)} · minInterval=${ceilMinInterval}s · maxTokensRun=${ceilMaxTokensRun}`,
      )
      setNotice(t('cloudSchedulesCeilingsSavedNotice'))
      await refreshAdminGovernance()
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : t('cloudActionError'))
    } finally {
      setBusy(false)
    }
  }

  const handleProvisionIdentity = async (): Promise<void> => {
    setBusy(true)
    setErrorMsg(null)
    setNotice(null)
    try {
      const tools = idAllowedTools.split(',').map(s => s.trim()).filter(Boolean)
      const targets = idAllowedTargets.split(',').map(s => s.trim()).filter(Boolean)
      const hours = Math.max(1, Number.parseInt(idExpiryHours, 10) || 720)
      const delegationExpiresAt = new Date(Date.now() + hours * 3_600_000).toISOString()
      await callPrivileged(
        '/v1/admin/schedules/identities/provision',
        {
          projectCode: idProjectCode.trim(),
          displayName: idDisplayName.trim(),
          allowedTools: tools,
          allowedChannels: ['feishu', 'dingtalk'],
          allowedTargetIds: targets.length > 0 ? targets : null,
          delegationExpiresAt,
        },
        'provision_project_identity',
        idProjectCode.trim(),
        `${idProjectCode.trim()} · ${idDisplayName.trim()}`,
      )
      setIdDisplayName('')
      setNotice(t('cloudSchedulesIdentityProvisionedNotice'))
      await refreshAdminGovernance()
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : t('cloudActionError'))
    } finally {
      setBusy(false)
    }
  }

  const handleIdentityLifecycle = async (
    identity: CloudProjectAgentIdentityClient,
    kind: 'rotate' | 'renew' | 'disable' | 'enable' | 'revoke',
  ): Promise<void> => {
    setBusy(true)
    setErrorMsg(null)
    setNotice(null)
    try {
      const actionMap: Record<typeof kind, AdminConfirmationSpecClient['action']> = {
        rotate: 'rotate_project_identity',
        renew: 'renew_project_identity',
        disable: 'disable_project_identity',
        enable: 'enable_project_identity',
        revoke: 'revoke_project_identity',
      }
      const body: Record<string, unknown> = {
        identityId: identity.identityId,
        ...(kind === 'renew' ? { delegationExpiresAt: new Date(Date.now() + 30 * 24 * 3_600_000).toISOString() } : {}),
        ...(kind === 'disable' || kind === 'revoke' ? { reason: `${kind} from Desktop host-admin settings` } : {}),
      }
      await callPrivileged(
        `/v1/admin/schedules/identities/${kind}`,
        body,
        actionMap[kind],
        identity.identityId,
        `${identity.projectCode} · ${identity.displayName} (${kind})`,
      )
      setNotice(t('cloudSchedulesIdentityUpdatedNotice'))
      await refreshAdminGovernance()
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : t('cloudActionError'))
    } finally {
      setBusy(false)
    }
  }

  const handleEmergencyDisable = async (rule: CloudScheduleClient): Promise<void> => {
    setBusy(true)
    setErrorMsg(null)
    setNotice(null)
    try {
      await callPrivileged(
        '/v1/admin/schedules/emergency-disable',
        { scheduleRuleId: rule.scheduleRuleId, reason: 'Emergency disabled by host admin from Desktop' },
        'emergency_disable_schedule',
        rule.scheduleRuleId,
        `${rule.projectCode} · ${rule.title}`,
      )
      setNotice(t('cloudSchedulesEmergencyDisabledNotice'))
      await refresh()
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : t('cloudActionError'))
    } finally {
      setBusy(false)
    }
  }

  const handleCreate = async () => {
    setBusy(true)
    setErrorMsg(null)
    setNotice(null)
    try {
      const parsedMaxRuns = maxRunsText.trim() !== '' ? Number.parseInt(maxRunsText.trim(), 10) : null
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
      await callPrivileged(
        '/v1/admin/schedules/create',
        {
          projectCode: projectCode.trim(),
          title: title.trim(),
          prompt: prompt.trim(),
          timing: { kind: 'cron', cron: { expression: cronExpr.trim(), time_zone: tz } },
          clientTimeZone: tz,
          recipient: {
            channel,
            appId: appId.trim(),
            enterpriseId: enterpriseId.trim(),
            personKey: personKey.trim(),
            memberId: null,
            destinationChatId: destinationChatId.trim(),
            destinationType,
          },
          stopCondition: {
            maxRuns: parsedMaxRuns !== null && Number.isInteger(parsedMaxRuns) && parsedMaxRuns > 0 ? parsedMaxRuns : null,
            endAt: null,
            stopOnFailure,
          },
        },
        'create_cloud_schedule',
        projectCode.trim(),
        `${projectCode.trim()} · ${title.trim()} · ${channel}`,
      )
      setTitle('')
      setPrompt('')
      setNotice(t('cloudSchedulesCreatedNotice'))
      await refresh()
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : t('cloudActionError'))
    } finally {
      setBusy(false)
    }
  }

  const handleStop = async (rule: CloudScheduleClient) => {
    setBusy(true)
    setErrorMsg(null)
    setNotice(null)
    try {
      await callPrivileged(
        '/v1/admin/schedules/stop',
        { scheduleRuleId: rule.scheduleRuleId, reason: 'Stopped from Desktop' },
        'stop_cloud_schedule',
        rule.scheduleRuleId,
        `${rule.title} (${rule.scheduleRuleId})`,
      )
      setNotice(t('cloudSchedulesStoppedNotice'))
      await refresh()
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : t('cloudActionError'))
    } finally {
      setBusy(false)
    }
  }

  const handleTrigger = async (rule: CloudScheduleClient) => {
    setBusy(true)
    setErrorMsg(null)
    setNotice(null)
    try {
      await callPrivileged(
        '/v1/admin/schedules/trigger',
        { scheduleRuleId: rule.scheduleRuleId },
        'trigger_cloud_schedule',
        rule.scheduleRuleId,
        `${rule.title} (${rule.scheduleRuleId})`,
      )
      setNotice(t('cloudSchedulesTriggeredNotice'))
      await refresh()
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : t('cloudActionError'))
    } finally {
      setBusy(false)
    }
  }

  const handleReconcile = async (
    occ: CloudScheduleOccurrenceClient,
    action: 'confirm_delivered' | 'mark_failed' | 'confirm_recipient_receipt',
  ) => {
    setBusy(true)
    setErrorMsg(null)
    setNotice(null)
    try {
      await callPrivileged(
        '/v1/admin/schedules/reconcile',
        { occurrenceKey: occ.occurrenceKey, action },
        'reconcile_cloud_schedule',
        occ.occurrenceKey,
        `${occ.occurrenceKey} (${action})`,
      )
      setNotice(t('cloudSchedulesReconciledNotice'))
      await refresh()
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : t('cloudActionError'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className={css.panel} data-testid="cloud-schedules-section">
      <h4>{t('cloudSchedulesHeading')}</h4>
      <p className={css.hint}>{t('cloudSchedulesIntro')}</p>
      <div className={css.monoMeta} data-testid="cloud-schedules-readiness">
        {schedulerQualified ? t('cloudPhaseCSchedulerReady') : t('cloudPhaseCSchedulerUnqualified')}
      </div>
      <div className={css.actions}>
        <button type="button" className={css.button} disabled={busy} onClick={() => { void refresh() }} data-testid="cloud-schedules-refresh-btn">
          {t('cloudSchedulesRefreshBtn')}
        </button>
      </div>
      {notice && <p role="status" className={css.notice}>{notice}</p>}
      {errorMsg && <p role="alert" className={css.warningBox}>{errorMsg}</p>}
      {!schedulerQualified && <p className={css.hint}>{t('cloudSchedulesUnavailable')}</p>}

      {isAdmin && schedulerQualified && (
        <div className={css.manualSection} data-testid="cloud-schedules-create-form">
          <h5>{t('cloudSchedulesCreateHeading')}</h5>
          <div className={css.fields}>
            <label className={css.field}>
              <span>{t('cloudSchedulesProjectLabel')}</span>
              <input value={projectCode} onChange={(e) => { setProjectCode(e.target.value) }} disabled={busy} data-testid="cloud-sched-project" />
            </label>
            <label className={css.field}>
              <span>{t('cloudSchedulesTitleLabel')}</span>
              <input value={title} onChange={(e) => { setTitle(e.target.value) }} disabled={busy} data-testid="cloud-sched-title" />
            </label>
            <label className={css.field}>
              <span>{t('cloudSchedulesPromptLabel')}</span>
              <textarea rows={2} value={prompt} onChange={(e) => { setPrompt(e.target.value) }} disabled={busy} data-testid="cloud-sched-prompt" />
            </label>
            <label className={css.field}>
              <span>{t('cloudSchedulesCronLabel')}</span>
              <input value={cronExpr} onChange={(e) => { setCronExpr(e.target.value) }} disabled={busy} data-testid="cloud-sched-cron" />
            </label>
            <label className={css.field}>
              <span>{t('cloudSchedulesChannelLabel')}</span>
              <select
                value={channel}
                onChange={(e) => { setChannel(e.target.value === 'dingtalk' ? 'dingtalk' : 'feishu') }}
                disabled={busy}
                data-testid="cloud-sched-channel"
              >
                <option value="feishu">{t('cloudSchedulesChannelFeishu')}</option>
                <option value="dingtalk">{t('cloudSchedulesChannelDingTalk')}</option>
              </select>
            </label>
            <label className={css.field}>
              <span>{t('cloudSchedulesDestTypeLabel')}</span>
              <select
                value={destinationType}
                onChange={(e) => { setDestinationType(e.target.value === 'group' ? 'group' : 'p2p') }}
                disabled={busy}
                data-testid="cloud-sched-dest-type"
              >
                <option value="p2p">{t('cloudSchedulesDestTypeDm')}</option>
                <option value="group">{t('cloudSchedulesDestTypeGroup')}</option>
              </select>
            </label>
            <label className={css.field}>
              <span>{t('cloudSchedulesAppIdLabel')}</span>
              <input value={appId} onChange={(e) => { setAppId(e.target.value) }} disabled={busy} data-testid="cloud-sched-app-id" />
            </label>
            <label className={css.field}>
              <span>{t('cloudSchedulesEnterpriseIdLabel')}</span>
              <input
                value={enterpriseId}
                onChange={(e) => { setEnterpriseId(e.target.value) }}
                disabled={busy}
                data-testid="cloud-sched-enterprise-id"
              />
            </label>
            <label className={css.field}>
              <span>{t('cloudSchedulesPersonKeyLabel')}</span>
              <input
                value={personKey}
                onChange={(e) => { setPersonKey(e.target.value) }}
                disabled={busy}
                data-testid="cloud-sched-person-key"
              />
            </label>
            <label className={css.field}>
              <span>{t('cloudSchedulesDestChatIdLabel')}</span>
              <input
                value={destinationChatId}
                onChange={(e) => { setDestinationChatId(e.target.value) }}
                disabled={busy}
                data-testid="cloud-sched-dest-chat"
              />
            </label>
            <label className={css.field}>
              <span>{t('cloudSchedulesMaxRunsLabel')}</span>
              <input
                value={maxRunsText}
                onChange={(e) => { setMaxRunsText(e.target.value) }}
                disabled={busy}
                data-testid="cloud-sched-max-runs"
              />
            </label>
            <label className={css.checkboxRow}>
              <input
                type="checkbox"
                checked={stopOnFailure}
                onChange={(e) => { setStopOnFailure(e.target.checked) }}
                disabled={busy}
              />
              <span>{t('cloudSchedulesStopOnFailureLabel')}</span>
            </label>
          </div>
          <button
            type="button"
            className={css.button}
            disabled={
              busy
              || !title.trim()
              || !prompt.trim()
              || !appId.trim()
              || !enterpriseId.trim()
              || !personKey.trim()
              || !destinationChatId.trim()
            }
            onClick={() => { void handleCreate() }}
            data-testid="cloud-sched-create-btn"
          >
            {t('cloudSchedulesCreateBtn')}
          </button>
        </div>
      )}

      <div data-testid="cloud-schedules-list">
        {schedules.length === 0 ? (
          <p className={css.hint}>{t('cloudSchedulesEmpty')}</p>
        ) : (
          schedules.map(rule => (
            <div key={rule.scheduleRuleId} className={css.fileRow} data-testid={`cloud-schedule-row-${rule.scheduleRuleId}`}>
              <div>
                <strong>{rule.title}</strong>
                <div className={css.monoMeta}>
                  {`${rule.projectCode} · ${rule.recipient.channel} · ${rule.recipient.destinationType} · ${t(scheduleStateKey(rule.state))} · ${t('cloudSchedulesRunsLabel')} ${rule.runCount}${rule.stopCondition.maxRuns !== null ? `/${rule.stopCondition.maxRuns}` : ''}`}
                </div>
              </div>
              {isAdmin && rule.state === 'active' && (
                <div className={css.actions}>
                  <button type="button" className={css.button} disabled={busy} onClick={() => { void handleTrigger(rule) }} data-testid={`cloud-sched-trigger-${rule.scheduleRuleId}`}>
                    {t('cloudSchedulesTriggerBtn')}
                  </button>
                  <button type="button" className={css.button} disabled={busy} onClick={() => { void handleStop(rule) }} data-testid={`cloud-sched-stop-${rule.scheduleRuleId}`}>
                    {t('cloudSchedulesStopBtn')}
                  </button>
                  <button type="button" className={css.button} disabled={busy} onClick={() => { void handleEmergencyDisable(rule) }} data-testid={`cloud-sched-emergency-${rule.scheduleRuleId}`}>
                    {t('cloudSchedulesEmergencyDisableBtn')}
                  </button>
                </div>
              )}
            </div>
          ))
        )}
      </div>

      <div className={css.manualSection} data-testid="cloud-schedule-occurrences-list">
        <h5>{t('cloudSchedulesOccurrencesHeading')}</h5>
        {occurrences.length === 0 ? (
          <p className={css.hint}>{t('cloudSchedulesOccurrencesEmpty')}</p>
        ) : (
          occurrences.map(occ => (
            <div key={occ.occurrenceKey} className={css.fileRow} data-testid={`cloud-occ-row-${occ.occurrenceKey}`}>
              <div>
                <div className={css.monoMeta}>
                  {`${occ.occurrenceAt} · ${occ.deliveryChannel} · ${t(executionKey(occ.executionStatus))} · ${t(deliveryKey(occ.deliveryStatus))}`}
                </div>
                {occ.reason && <div className={css.monoMeta}>{occ.reason}</div>}
              </div>
              {isAdmin && occ.deliveryStatus === 'uncertain' && (
                <div className={css.actions}>
                  <button type="button" className={css.button} disabled={busy} onClick={() => { void handleReconcile(occ, 'confirm_delivered') }} data-testid={`cloud-occ-confirm-${occ.occurrenceKey}`}>
                    {t('cloudSchedulesReconcileDeliveredBtn')}
                  </button>
                  <button type="button" className={css.button} disabled={busy} onClick={() => { void handleReconcile(occ, 'mark_failed') }} data-testid={`cloud-occ-fail-${occ.occurrenceKey}`}>
                    {t('cloudSchedulesReconcileFailedBtn')}
                  </button>
                </div>
              )}
              {isAdmin && occ.deliveryStatus === 'platform_accepted' && (
                <div className={css.actions}>
                  <button type="button" className={css.button} disabled={busy} onClick={() => { void handleReconcile(occ, 'confirm_recipient_receipt') }} data-testid={`cloud-occ-receipt-${occ.occurrenceKey}`}>
                    {t('cloudSchedulesReconcileRecipientBtn')}
                  </button>
                </div>
              )}
            </div>
          ))
        )}
      </div>
      {isAdmin && (
        <div className={css.manualSection} data-testid="cloud-schedules-admin-governance">
          <h5>{t('cloudSchedulesAdminGovHeading')}</h5>
          <div className={css.actions}>
            <button
              type="button"
              className={css.button}
              disabled={busy}
              onClick={() => { void refreshAdminGovernance() }}
              data-testid="cloud-schedules-gov-load-btn"
            >
              {t('cloudSchedulesAdminGovLoadBtn')}
            </button>
          </div>
          {govLoaded && (
            <>
              <div className={css.manualSection} data-testid="cloud-schedules-ceilings-panel">
                <h5>{t('cloudSchedulesCeilingsHeading')}</h5>
                <div className={css.fields}>
                  <label className={css.checkboxRow}>
                    <input
                      type="checkbox"
                      checked={ceilEnabled}
                      onChange={(e) => { setCeilEnabled(e.target.checked) }}
                      disabled={busy}
                      data-testid="cloud-ceilings-enabled-checkbox"
                    />
                    <span>{t('cloudSchedulesCeilingsEnabledLabel')}</span>
                  </label>
                  <label className={css.field}>
                    <span>{t('cloudSchedulesCeilingsMaxProjLabel')}</span>
                    <input value={ceilMaxProj} onChange={(e) => { setCeilMaxProj(e.target.value) }} disabled={busy} data-testid="cloud-ceilings-max-proj" />
                  </label>
                  <label className={css.field}>
                    <span>{t('cloudSchedulesCeilingsMaxTenantLabel')}</span>
                    <input value={ceilMaxTenant} onChange={(e) => { setCeilMaxTenant(e.target.value) }} disabled={busy} data-testid="cloud-ceilings-max-tenant" />
                  </label>
                  <label className={css.field}>
                    <span>{t('cloudSchedulesCeilingsMinIntervalLabel')}</span>
                    <input value={ceilMinInterval} onChange={(e) => { setCeilMinInterval(e.target.value) }} disabled={busy} data-testid="cloud-ceilings-min-interval" />
                  </label>
                  <label className={css.field}>
                    <span>{t('cloudSchedulesCeilingsMaxStepsLabel')}</span>
                    <input value={ceilMaxSteps} onChange={(e) => { setCeilMaxSteps(e.target.value) }} disabled={busy} data-testid="cloud-ceilings-max-steps" />
                  </label>
                  <label className={css.field}>
                    <span>{t('cloudSchedulesCeilingsMaxRetriesLabel')}</span>
                    <input value={ceilMaxRetries} onChange={(e) => { setCeilMaxRetries(e.target.value) }} disabled={busy} data-testid="cloud-ceilings-max-retries" />
                  </label>
                  <label className={css.field}>
                    <span>{t('cloudSchedulesCeilingsMaxConsecFailLabel')}</span>
                    <input value={ceilMaxConsecFail} onChange={(e) => { setCeilMaxConsecFail(e.target.value) }} disabled={busy} data-testid="cloud-ceilings-max-consec-fail" />
                  </label>
                  <label className={css.field}>
                    <span>{t('cloudSchedulesCeilingsMaxTokensRunLabel')}</span>
                    <input value={ceilMaxTokensRun} onChange={(e) => { setCeilMaxTokensRun(e.target.value) }} disabled={busy} data-testid="cloud-ceilings-max-tokens-run" />
                  </label>
                  <label className={css.field}>
                    <span>{t('cloudSchedulesCeilingsMaxTokensSchedLabel')}</span>
                    <input value={ceilMaxTokensSched} onChange={(e) => { setCeilMaxTokensSched(e.target.value) }} disabled={busy} data-testid="cloud-ceilings-max-tokens-sched" />
                  </label>
                  <label className={css.field}>
                    <span>{t('cloudSchedulesCeilingsMaxTokensDailyLabel')}</span>
                    <input value={ceilMaxTokensDaily} onChange={(e) => { setCeilMaxTokensDaily(e.target.value) }} disabled={busy} data-testid="cloud-ceilings-max-tokens-daily" />
                  </label>
                </div>
                <button
                  type="button"
                  className={css.button}
                  disabled={busy}
                  onClick={() => { void handleSaveCeilings() }}
                  data-testid="cloud-ceilings-save-btn"
                >
                  {t('cloudSchedulesCeilingsSaveBtn')}
                </button>
              </div>

              <div className={css.manualSection} data-testid="cloud-schedules-identities-panel">
                <h5>{t('cloudSchedulesIdentitiesHeading')}</h5>
                <div className={css.fields}>
                  <label className={css.field}>
                    <span>{t('cloudSchedulesIdentityProjectLabel')}</span>
                    <input value={idProjectCode} onChange={(e) => { setIdProjectCode(e.target.value) }} disabled={busy} data-testid="cloud-identity-project" />
                  </label>
                  <label className={css.field}>
                    <span>{t('cloudSchedulesIdentityNameLabel')}</span>
                    <input value={idDisplayName} onChange={(e) => { setIdDisplayName(e.target.value) }} disabled={busy} data-testid="cloud-identity-name" />
                  </label>
                  <label className={css.field}>
                    <span>{t('cloudSchedulesIdentityToolsLabel')}</span>
                    <input value={idAllowedTools} onChange={(e) => { setIdAllowedTools(e.target.value) }} disabled={busy} data-testid="cloud-identity-tools" />
                  </label>
                  <label className={css.field}>
                    <span>{t('cloudSchedulesIdentityTargetsLabel')}</span>
                    <input value={idAllowedTargets} onChange={(e) => { setIdAllowedTargets(e.target.value) }} disabled={busy} data-testid="cloud-identity-targets" />
                  </label>
                  <label className={css.field}>
                    <span>{t('cloudSchedulesIdentityExpiryHoursLabel')}</span>
                    <input value={idExpiryHours} onChange={(e) => { setIdExpiryHours(e.target.value) }} disabled={busy} data-testid="cloud-identity-expiry-hours" />
                  </label>
                </div>
                <button
                  type="button"
                  className={css.button}
                  disabled={busy || !idProjectCode.trim() || !idDisplayName.trim()}
                  onClick={() => { void handleProvisionIdentity() }}
                  data-testid="cloud-identity-provision-btn"
                >
                  {t('cloudSchedulesIdentityProvisionBtn')}
                </button>

                {identities.length === 0 ? (
                  <p className={css.hint}>{t('cloudSchedulesIdentitiesEmpty')}</p>
                ) : (
                  identities.map(identity => (
                    <div key={identity.identityId} className={css.fileRow} data-testid={`cloud-identity-row-${identity.identityId}`}>
                      <div>
                        <strong>{`${identity.projectCode} · ${identity.displayName}`}</strong>
                        <div className={css.monoMeta}>
                          {`${t(identityStatusKey(identity.effectiveStatus))} · ${t('cloudSchedulesIdentityHostAdminNo')} · ${t('cloudSchedulesIdentityGenLabel')} ${identity.rotationGeneration} · ${identity.delegationExpiresAt}`}
                        </div>
                        <div className={css.monoMeta}>
                          {`${identity.acl.allowedTools.join(', ')} · ${identity.acl.allowedChannels.join('/')}`}
                        </div>
                      </div>
                      <div className={css.actions}>
                        {identity.status !== 'revoked' && (
                          <>
                            <button type="button" className={css.button} disabled={busy} onClick={() => { void handleIdentityLifecycle(identity, 'rotate') }} data-testid={`cloud-identity-rotate-${identity.identityId}`}>
                              {t('cloudSchedulesIdentityRotateBtn')}
                            </button>
                            <button type="button" className={css.button} disabled={busy} onClick={() => { void handleIdentityLifecycle(identity, 'renew') }} data-testid={`cloud-identity-renew-${identity.identityId}`}>
                              {t('cloudSchedulesIdentityRenewBtn')}
                            </button>
                          </>
                        )}
                        {identity.status === 'active' && (
                          <button type="button" className={css.button} disabled={busy} onClick={() => { void handleIdentityLifecycle(identity, 'disable') }} data-testid={`cloud-identity-disable-${identity.identityId}`}>
                            {t('cloudSchedulesIdentityDisableBtn')}
                          </button>
                        )}
                        {identity.status === 'disabled' && (
                          <button type="button" className={css.button} disabled={busy} onClick={() => { void handleIdentityLifecycle(identity, 'enable') }} data-testid={`cloud-identity-enable-${identity.identityId}`}>
                            {t('cloudSchedulesIdentityEnableBtn')}
                          </button>
                        )}
                        {identity.status !== 'revoked' && (
                          <button type="button" className={css.button} disabled={busy} onClick={() => { void handleIdentityLifecycle(identity, 'revoke') }} data-testid={`cloud-identity-revoke-${identity.identityId}`}>
                            {t('cloudSchedulesIdentityRevokeBtn')}
                          </button>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  )
}

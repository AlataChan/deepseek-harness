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
import type {
  CloudOrgConnectionSummary,
  CloudPhaseCReadinessClient,
  CloudScheduleClient,
  CloudScheduleOccurrenceClient,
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
    case 'stopped': return 'cloudSchedulesStateStopped'
    case 'completed': return 'cloudSchedulesStateCompleted'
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
    </section>
  )
}

/**
 * Right-rail Schedules panel for joined Cloud Project Workspaces.
 *
 * Displays the dedicated least-privilege project agent execution identity ACL &
 * lifecycle status, host-configured tenant ceilings, project schedules, and
 * execution/delivery history to all authorized project members.
 *
 * Designated project managers can create, pause/resume, trigger, stop, and
 * reconcile project schedules through single-use Ed25519 `actionProof` + OS
 * native confirmation (`confirmProjectSchedule`) without ever touching SSH or
 * Linux host-admin sessions. Ordinary members see strictly read-only views.
 *
 * @module @deepseek-ai/dsh-experimental-desktop-project-workspace/client/CloudProjectSchedulesRail
 */

import { useState } from 'react'
import clsx from 'clsx'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type {
  CloudProjectAgentIdentityView,
  CloudProjectScheduleActionKind,
  CloudProjectScheduleBrokerPrepared,
  CloudProjectScheduleOccurrenceView,
  CloudProjectSchedulesOverview,
  CloudProjectScheduleView,
} from '@deepseek-ai/dsh-experimental-project-workspace/client'
import type { CloudProjectWorkbenchOps } from './rpc-client.ts'
import css from './ProjectWorkbench.module.css'

/** Minimal typed bridge to the Tauri native broker's `confirmProjectSchedule` path. */
export interface ProjectScheduleNativeBroker {
  confirmProjectSchedule?(args: {
    readonly endpointUrl: string
    readonly caCertPem: string
    readonly serverCertSha256: string
    readonly actionProof: CloudProjectScheduleBrokerPrepared['actionProof']
    readonly path: CloudProjectScheduleBrokerPrepared['path']
    readonly body: Readonly<Record<string, unknown>>
    readonly confirmation: {
      readonly action: CloudProjectScheduleActionKind
      readonly organizationName: string
      readonly projectCode: string
      readonly targetId: string
      readonly bindingDigest: string
      readonly audienceSummary: string
    }
  }): Promise<{ readonly statusCode: number; readonly body: unknown }>
}

/** Props accepted by {@link CloudProjectSchedulesRail}. */
export interface CloudProjectSchedulesRailProps {
  readonly projectCode: string
  readonly isDesignatedManager: boolean
  readonly schedulesOverview: CloudProjectSchedulesOverview | undefined
  readonly locked: boolean
  readonly cloudOps: CloudProjectWorkbenchOps
  readonly onRefresh: () => Promise<void>
  readonly onNotice: (text: string) => void
  readonly nativeBroker?: ProjectScheduleNativeBroker | undefined
  readonly t: TranslateNS<'desktop-project-workspace'>
}

function getWindowProjectScheduleBroker(): ProjectScheduleNativeBroker | undefined {
  const win = globalThis as { __DSH_ADMIN_BROKER__?: ProjectScheduleNativeBroker }
  return win.__DSH_ADMIN_BROKER__
}

function identityStatusLabel(
  status: CloudProjectAgentIdentityView['effectiveStatus'],
  t: TranslateNS<'desktop-project-workspace'>,
): string {
  switch (status) {
    case 'active': return t('cloud.schedules.identityStatus.active')
    case 'renewal_required': return t('cloud.schedules.identityStatus.renewal_required')
    case 'disabled': return t('cloud.schedules.identityStatus.disabled')
    case 'revoked': return t('cloud.schedules.identityStatus.revoked')
  }
}

function scheduleStateLabel(
  state: CloudProjectScheduleView['state'],
  t: TranslateNS<'desktop-project-workspace'>,
): string {
  switch (state) {
    case 'active': return t('cloud.schedules.state.active')
    case 'paused': return t('cloud.schedules.state.paused')
    case 'suspended': return t('cloud.schedules.state.suspended')
    case 'stopped': return t('cloud.schedules.state.stopped')
    case 'completed': return t('cloud.schedules.state.completed')
  }
}

function occurrenceExecLabel(
  status: CloudProjectScheduleOccurrenceView['executionStatus'],
  t: TranslateNS<'desktop-project-workspace'>,
): string {
  switch (status) {
    case 'admitted': return t('cloud.schedules.exec.admitted')
    case 'completed': return t('cloud.schedules.exec.completed')
    case 'failed': return t('cloud.schedules.exec.failed')
    case 'skipped_stopped': return t('cloud.schedules.exec.skipped_stopped')
  }
}

function occurrenceDeliveryLabel(
  status: CloudProjectScheduleOccurrenceView['deliveryStatus'],
  t: TranslateNS<'desktop-project-workspace'>,
): string {
  switch (status) {
    case 'pending': return t('cloud.schedules.delivery.pending')
    case 'sending': return t('cloud.schedules.delivery.sending')
    case 'sent': return t('cloud.schedules.delivery.sent')
    case 'platform_accepted': return t('cloud.schedules.delivery.platform_accepted')
    case 'uncertain': return t('cloud.schedules.delivery.uncertain')
    case 'suppressed': return t('cloud.schedules.delivery.suppressed')
    case 'failed': return t('cloud.schedules.delivery.failed')
  }
}

function receiptKindLabel(
  kind: CloudProjectScheduleOccurrenceView['deliveryReceiptKind'],
  t: TranslateNS<'desktop-project-workspace'>,
): string {
  switch (kind) {
    case 'none': return t('cloud.schedules.receipt.none')
    case 'platform_message_id': return t('cloud.schedules.receipt.platform_message_id')
    case 'platform_accepted': return t('cloud.schedules.receipt.platform_accepted')
    case 'recipient_confirmed': return t('cloud.schedules.receipt.recipient_confirmed')
  }
}

/**
 * Render the project schedules, visible identity ACL/lifecycle, tenant ceilings,
 * execution history, and designated-manager native-confirmed controls inside the right rail.
 * @param props - Project schedules read model, role flag, ops, and optional native broker.
 * @returns Right-rail Schedules panel element.
 */
export function CloudProjectSchedulesRail({
  projectCode,
  isDesignatedManager,
  schedulesOverview,
  locked,
  cloudOps,
  onRefresh,
  onNotice,
  nativeBroker,
  t,
}: CloudProjectSchedulesRailProps) {
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [dispatchId, setDispatchId] = useState('')
  const [title, setTitle] = useState('')
  const [prompt, setPrompt] = useState('')
  const [intervalSeconds, setIntervalSeconds] = useState('300')
  const [channel, setChannel] = useState<'feishu' | 'dingtalk'>('feishu')
  const [destinationType, setDestinationType] = useState<'p2p' | 'group'>('group')
  const [appId, setAppId] = useState('')
  const [enterpriseId, setEnterpriseId] = useState('')
  const [personKey, setPersonKey] = useState('')
  const [destinationChatId, setDestinationChatId] = useState('')
  const [maxRunsText, setMaxRunsText] = useState('')

  const runConfirmedManagerAction = async (
    action: CloudProjectScheduleActionKind,
    payload: Readonly<Record<string, unknown>>,
    audienceSummary: string,
    successNotice: string,
  ): Promise<void> => {
    if (!cloudOps.prepareProjectScheduleBroker) {
      setActionError(t('cloud.schedules.brokerUnavailable'))
      return
    }
    const broker = nativeBroker ?? getWindowProjectScheduleBroker()
    if (!broker?.confirmProjectSchedule) {
      setActionError(t('cloud.schedules.nativeConfirmRequired'))
      return
    }
    setBusy(true)
    setActionError(null)
    try {
      const prepared = await cloudOps.prepareProjectScheduleBroker({
        projectCode,
        action,
        payload,
      })
      const response = await broker.confirmProjectSchedule({
        endpointUrl: prepared.endpointUrl,
        caCertPem: prepared.caCertPem,
        serverCertSha256: prepared.serverCertSha256,
        actionProof: prepared.actionProof,
        path: prepared.path,
        body: prepared.body,
        confirmation: {
          action,
          organizationName: prepared.organizationName,
          projectCode,
          targetId: prepared.targetId,
          bindingDigest: prepared.bindingDigest,
          audienceSummary,
        },
      })
      if (response.statusCode !== 200) {
        const message = typeof response.body === 'object'
          && response.body !== null
          && 'message' in response.body
          && typeof response.body.message === 'string'
          ? response.body.message
          : t('cloud.schedules.httpError', { status: response.statusCode })
        throw new Error(message)
      }
      onNotice(successNotice)
      await onRefresh()
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setActionError(t('error.generic', { message }))
    } finally {
      setBusy(false)
    }
  }

  const handleCreateSchedule = async (): Promise<void> => {
    const parsedInterval = Math.max(60, Number.parseInt(intervalSeconds.trim(), 10) || 300)
    const parsedMaxRuns = maxRunsText.trim().length > 0 ? Number.parseInt(maxRunsText.trim(), 10) : null
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
    await runConfirmedManagerAction(
      'create_project_schedule',
      {
        dispatchId: dispatchId.trim(),
        title: title.trim(),
        prompt: prompt.trim(),
        timing: { kind: 'every', every_seconds: parsedInterval },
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
          stopOnFailure: false,
        },
      },
      `${dispatchId.trim()} · ${title.trim()} · ${channel}/${destinationType}`,
      t('cloud.schedules.createdNotice'),
    )
    setDispatchId('')
    setTitle('')
    setPrompt('')
  }

  const identity = schedulesOverview?.identity ?? null
  const ceilings = schedulesOverview?.ceilings
  const schedules = schedulesOverview?.schedules ?? []
  const occurrences = schedulesOverview?.occurrences ?? []
  const disabled = locked || busy

  return (
    <div className={css.railBody} data-testid="cloud-project-schedules-panel">
      {actionError !== null && (
        <div className={css.noticeError} role="alert" data-testid="cloud-project-schedules-error">
          <span>{actionError}</span>
        </div>
      )}

      {schedulesOverview === undefined ? (
        <div className={css.muted} data-testid="cloud-project-schedules-unsupported">
          {t('cloud.schedules.unavailable')}
        </div>
      ) : (
        <>
          {/* Dedicated Project Agent Execution Identity & Visible ACL */}
          <div className={css.section} data-testid="cloud-project-identity-card">
            <div className={css.sectionHeader}>
              <span className={css.sectionTitle}>{t('cloud.schedules.identityHeading')}</span>
              {identity !== null && (
                <span className={css.badge} data-testid="cloud-project-identity-status">
                  {identityStatusLabel(identity.effectiveStatus, t)}
                </span>
              )}
            </div>
            {identity === null ? (
              <div className={css.muted}>{t('cloud.schedules.identityMissing')}</div>
            ) : (
              <>
                <div>{identity.displayName}</div>
                <div className={css.row}>
                  <span className={css.badge} data-testid="cloud-project-identity-least-priv">
                    {t('cloud.schedules.identityNonHostAdmin')}
                  </span>
                  <span className={css.badge}>
                    {t('cloud.schedules.identityGen', { gen: identity.rotationGeneration })}
                  </span>
                </div>
                <div className={css.muted}>
                  {t('cloud.schedules.identityTools', { tools: identity.acl.allowedTools.join(', ') || '-' })}
                </div>
                <div className={css.muted}>
                  {t('cloud.schedules.identityChannels', { channels: identity.acl.allowedChannels.join(', ') || '-' })}
                </div>
                <div className={css.muted}>
                  {t('cloud.schedules.identityExpiry', { expiry: identity.delegationExpiresAt })}
                </div>
              </>
            )}
          </div>

          {/* Host-Configured Tenant Ceilings (Read-only in Project Space) */}
          {ceilings !== undefined && (
            <div className={css.section} data-testid="cloud-project-ceilings-summary">
              <div className={css.sectionHeader}>
                <span className={css.sectionTitle}>{t('cloud.schedules.ceilingsHeading')}</span>
                <span className={css.badge}>
                  {schedulesOverview.dispatcherEnabled && ceilings.projectSchedulingEnabled
                    ? t('cloud.schedules.dispatcherEnabled')
                    : t('cloud.schedules.dispatcherDisabled')}
                </span>
              </div>
              <div className={css.muted}>
                {t('cloud.schedules.ceilingsSummary', {
                  maxProj: ceilings.maxActiveSchedulesPerProject,
                  minInterval: ceilings.minIntervalSeconds,
                  maxSteps: ceilings.maxStepsPerRun,
                  maxTokensRun: ceilings.maxTokensPerRun,
                })}
              </div>
            </div>
          )}

          {/* Read-only notice for ordinary members */}
          {!isDesignatedManager && (
            <div className={css.muted} data-testid="cloud-project-schedules-readonly-notice">
              {t('cloud.schedules.readOnlyMemberNotice')}
            </div>
          )}

          {/* Designated Manager Create Form */}
          {isDesignatedManager && (
            <div className={css.section} data-testid="cloud-project-schedule-create-form">
              <span className={css.sectionTitle}>{t('cloud.schedules.createHeading')}</span>
              <input
                className={css.input}
                placeholder={t('cloud.schedules.dispatchIdPlaceholder')}
                value={dispatchId}
                disabled={disabled}
                onChange={(e) => { setDispatchId(e.target.value) }}
                data-testid="cloud-proj-sched-dispatch-id"
              />
              <input
                className={css.input}
                placeholder={t('cloud.schedules.titlePlaceholder')}
                value={title}
                disabled={disabled}
                onChange={(e) => { setTitle(e.target.value) }}
                data-testid="cloud-proj-sched-title"
              />
              <textarea
                className={css.textarea}
                rows={2}
                placeholder={t('cloud.schedules.promptPlaceholder')}
                value={prompt}
                disabled={disabled}
                onChange={(e) => { setPrompt(e.target.value) }}
                data-testid="cloud-proj-sched-prompt"
              />
              <div className={css.row}>
                <input
                  className={css.input}
                  placeholder={t('cloud.schedules.intervalPlaceholder')}
                  value={intervalSeconds}
                  disabled={disabled}
                  onChange={(e) => { setIntervalSeconds(e.target.value) }}
                  data-testid="cloud-proj-sched-interval"
                />
                <input
                  className={css.input}
                  placeholder={t('cloud.schedules.maxRunsPlaceholder')}
                  value={maxRunsText}
                  disabled={disabled}
                  onChange={(e) => { setMaxRunsText(e.target.value) }}
                  data-testid="cloud-proj-sched-max-runs"
                />
              </div>
              <div className={css.row}>
                <select
                  className={css.select}
                  value={channel}
                  disabled={disabled}
                  onChange={(e) => { setChannel(e.target.value === 'dingtalk' ? 'dingtalk' : 'feishu') }}
                  data-testid="cloud-proj-sched-channel"
                >
                  <option value="feishu">{t('cloud.channel.feishu')}</option>
                  <option value="dingtalk">{t('cloud.channel.dingtalk')}</option>
                </select>
                <select
                  className={css.select}
                  value={destinationType}
                  disabled={disabled}
                  onChange={(e) => { setDestinationType(e.target.value === 'p2p' ? 'p2p' : 'group') }}
                  data-testid="cloud-proj-sched-dest-type"
                >
                  <option value="group">{t('cloud.schedules.destGroup')}</option>
                  <option value="p2p">{t('cloud.schedules.destDm')}</option>
                </select>
              </div>
              <input
                className={css.input}
                placeholder={t('cloud.schedules.appIdPlaceholder')}
                value={appId}
                disabled={disabled}
                onChange={(e) => { setAppId(e.target.value) }}
                data-testid="cloud-proj-sched-app-id"
              />
              <input
                className={css.input}
                placeholder={t('cloud.schedules.enterpriseIdPlaceholder')}
                value={enterpriseId}
                disabled={disabled}
                onChange={(e) => { setEnterpriseId(e.target.value) }}
                data-testid="cloud-proj-sched-enterprise-id"
              />
              <input
                className={css.input}
                placeholder={t('cloud.schedules.personKeyPlaceholder')}
                value={personKey}
                disabled={disabled}
                onChange={(e) => { setPersonKey(e.target.value) }}
                data-testid="cloud-proj-sched-person-key"
              />
              <input
                className={css.input}
                placeholder={t('cloud.schedules.destChatPlaceholder')}
                value={destinationChatId}
                disabled={disabled}
                onChange={(e) => { setDestinationChatId(e.target.value) }}
                data-testid="cloud-proj-sched-dest-chat"
              />
              <button
                type="button"
                className={clsx(css.btn, css.btnPrimary)}
                disabled={
                  disabled
                  || !dispatchId.trim()
                  || !title.trim()
                  || !prompt.trim()
                  || !appId.trim()
                  || !enterpriseId.trim()
                  || !personKey.trim()
                  || !destinationChatId.trim()
                }
                onClick={() => { void handleCreateSchedule() }}
                data-testid="cloud-proj-sched-create-btn"
              >
                {t('cloud.schedules.createBtn')}
              </button>
            </div>
          )}

          {/* Active & Historical Project Schedules */}
          <div className={css.section} data-testid="cloud-project-schedules-list">
            <span className={css.sectionTitle}>
              {t('cloud.schedules.listHeading')} ({schedules.length})
            </span>
            {schedules.length === 0 ? (
              <div className={css.muted}>{t('cloud.schedules.empty')}</div>
            ) : (
              <div className={css.list}>
                {schedules.map(rule => (
                  <div
                    key={rule.scheduleRuleId}
                    className={css.listItem}
                    data-testid={`cloud-proj-sched-row-${rule.scheduleRuleId}`}
                  >
                    <div>
                      <div>{rule.title}</div>
                      <div className={css.muted}>
                        {`${rule.dispatchId ?? rule.scheduleRuleId} · ${rule.recipient.channel}/${rule.recipient.destinationType}`}
                      </div>
                      <div className={css.row}>
                        <span className={css.badge}>{scheduleStateLabel(rule.state, t)}</span>
                        {rule.circuitBreakerState !== undefined && rule.circuitBreakerState !== 'closed' && (
                          <span className={clsx(css.badge, css.badgePrivate)}>
                            {rule.circuitBreakerState}
                          </span>
                        )}
                        <span className={css.muted}>
                          {t('cloud.schedules.runsAndTokens', {
                            runs: rule.runCount,
                            tokens: rule.totalTokensUsed ?? 0,
                          })}
                        </span>
                      </div>
                      {rule.stopReason !== null && (
                        <div className={css.muted}>{rule.stopReason}</div>
                      )}
                    </div>
                    {isDesignatedManager && (rule.state === 'active' || rule.state === 'paused') && (
                      <div className={css.row}>
                        <button
                          type="button"
                          className={css.btn}
                          disabled={disabled}
                          data-testid={`cloud-proj-sched-toggle-${rule.scheduleRuleId}`}
                          onClick={() => {
                            const nextState = rule.state === 'active' ? 'paused' : 'active'
                            void runConfirmedManagerAction(
                              'update_project_schedule',
                              { scheduleRuleId: rule.scheduleRuleId, state: nextState },
                              `${rule.title} -> ${nextState}`,
                              t('cloud.schedules.updatedNotice'),
                            )
                          }}
                        >
                          {rule.state === 'active' ? t('cloud.schedules.pauseBtn') : t('cloud.schedules.resumeBtn')}
                        </button>
                        {rule.state === 'active' && (
                          <button
                            type="button"
                            className={css.btn}
                            disabled={disabled}
                            data-testid={`cloud-proj-sched-trigger-${rule.scheduleRuleId}`}
                            onClick={() => {
                              void runConfirmedManagerAction(
                                'trigger_project_schedule',
                                { scheduleRuleId: rule.scheduleRuleId },
                                `${rule.title} (${rule.scheduleRuleId})`,
                                t('cloud.schedules.triggeredNotice'),
                              )
                            }}
                          >
                            {t('cloud.schedules.triggerBtn')}
                          </button>
                        )}
                        <button
                          type="button"
                          className={clsx(css.btn, css.btnDanger)}
                          disabled={disabled}
                          data-testid={`cloud-proj-sched-stop-${rule.scheduleRuleId}`}
                          onClick={() => {
                            void runConfirmedManagerAction(
                              'stop_project_schedule',
                              { scheduleRuleId: rule.scheduleRuleId, reason: 'Stopped by designated project manager' },
                              `${rule.title} (${rule.scheduleRuleId})`,
                              t('cloud.schedules.stoppedNotice'),
                            )
                          }}
                        >
                          {t('cloud.schedules.stopBtn')}
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Execution & Delivery Occurrence History */}
          <div className={css.section} data-testid="cloud-project-occurrences-list">
            <span className={css.sectionTitle}>
              {t('cloud.schedules.occurrencesHeading')} ({occurrences.length})
            </span>
            {occurrences.length === 0 ? (
              <div className={css.muted}>{t('cloud.schedules.occurrencesEmpty')}</div>
            ) : (
              <div className={css.list}>
                {occurrences.map((occ) => {
                  const isRecipientDrift = occ.deliveryStatus === 'suppressed'
                    && (occ.reason ?? '').toLowerCase().includes('recipient')
                  return (
                    <div
                      key={occ.occurrenceKey}
                      className={css.listItem}
                      data-testid={`cloud-proj-occ-row-${occ.occurrenceKey}`}
                    >
                      <div>
                        <div className={css.muted}>
                          {`${occ.occurrenceAt} · ${occ.deliveryChannel}`}
                        </div>
                        <div className={css.row}>
                          <span className={css.badge}>{occurrenceExecLabel(occ.executionStatus, t)}</span>
                          <span className={css.badge}>{occurrenceDeliveryLabel(occ.deliveryStatus, t)}</span>
                          <span className={css.badge}>{receiptKindLabel(occ.deliveryReceiptKind, t)}</span>
                        </div>
                        {(occ.stepsUsed !== undefined || occ.tokensUsed !== undefined) && (
                          <div className={css.muted}>
                            {t('cloud.schedules.occMetrics', {
                              steps: occ.stepsUsed ?? 0,
                              tokens: occ.tokensUsed ?? 0,
                              attempts: occ.attemptCount ?? 1,
                            })}
                          </div>
                        )}
                        {occ.reason !== null && <div className={css.muted}>{occ.reason}</div>}
                      </div>
                      {isDesignatedManager && occ.deliveryStatus === 'uncertain' && (
                        <div className={css.row}>
                          <button
                            type="button"
                            className={css.btn}
                            disabled={disabled}
                            data-testid={`cloud-proj-occ-confirm-${occ.occurrenceKey}`}
                            onClick={() => {
                              void runConfirmedManagerAction(
                                'reconcile_project_schedule',
                                { occurrenceKey: occ.occurrenceKey, action: 'confirm_delivered' },
                                `${occ.occurrenceKey} (confirm_delivered)`,
                                t('cloud.schedules.reconciledNotice'),
                              )
                            }}
                          >
                            {t('cloud.schedules.confirmDeliveredBtn')}
                          </button>
                          <button
                            type="button"
                            className={clsx(css.btn, css.btnDanger)}
                            disabled={disabled}
                            data-testid={`cloud-proj-occ-fail-${occ.occurrenceKey}`}
                            onClick={() => {
                              void runConfirmedManagerAction(
                                'reconcile_project_schedule',
                                { occurrenceKey: occ.occurrenceKey, action: 'mark_failed' },
                                `${occ.occurrenceKey} (mark_failed)`,
                                t('cloud.schedules.reconciledNotice'),
                              )
                            }}
                          >
                            {t('cloud.schedules.markFailedBtn')}
                          </button>
                        </div>
                      )}
                      {isDesignatedManager && occ.deliveryStatus === 'platform_accepted' && (
                        <button
                          type="button"
                          className={css.btn}
                          disabled={disabled}
                          data-testid={`cloud-proj-occ-receipt-${occ.occurrenceKey}`}
                          onClick={() => {
                            void runConfirmedManagerAction(
                              'reconcile_project_schedule',
                              { occurrenceKey: occ.occurrenceKey, action: 'confirm_recipient_receipt' },
                              `${occ.occurrenceKey} (confirm_recipient_receipt)`,
                              t('cloud.schedules.reconciledNotice'),
                            )
                          }}
                        >
                          {t('cloud.schedules.confirmReceiptBtn')}
                        </button>
                      )}
                      {isDesignatedManager && isRecipientDrift && (
                        <button
                          type="button"
                          className={css.btn}
                          disabled={disabled}
                          data-testid={`cloud-proj-occ-reapprove-${occ.occurrenceKey}`}
                          onClick={() => {
                            void runConfirmedManagerAction(
                              'reconcile_project_schedule',
                              { occurrenceKey: occ.occurrenceKey, action: 'reapprove_recipient_drift' },
                              `${occ.occurrenceKey} (reapprove_recipient_drift)`,
                              t('cloud.schedules.reconciledNotice'),
                            )
                          }}
                        >
                          {t('cloud.schedules.reapproveDriftBtn')}
                        </button>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}

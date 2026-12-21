/**
 * Right-rail Schedules panel for joined Cloud Project Workspaces.
 *
 * Displays the dedicated least-privilege project agent execution identity ACL &
 * lifecycle status, host-configured tenant ceilings, project schedules, and
 * execution/delivery history to all authorized project members.
 *
 * Designated project managers can create, modify (timing/prompt/target/budget),
 * rebind recipients (including suspended recipient-drift schedules), pause/resume,
 * trigger, stop, and reconcile project schedules through single-use Ed25519
 * `actionProof` + OS native confirmation (`confirmProjectSchedule`) without ever
 * touching SSH or Linux host-admin sessions. Ordinary members see strictly read-only views.
 *
 * @module @deepseek-ai/dsh-experimental-desktop-project-workspace/client/CloudProjectSchedulesRail
 */

import { useState } from 'react'
import clsx from 'clsx'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type {
  CloudJsonObject,
  CloudProjectAgentIdentityView,
  CloudProjectAuthorizedMember,
  CloudProjectPublishedTarget,
  CloudProjectScheduleActionKind,
  CloudProjectScheduleBrokerPrepared,
  CloudProjectScheduleOccurrenceView,
  CloudProjectSchedulesOverview,
  CloudProjectScheduleTimingView,
  CloudProjectScheduleView,
  CloudTenantScheduleCeilingsView,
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
  readonly targets?: readonly CloudProjectPublishedTarget[] | undefined
  readonly authorizedMembers?: readonly CloudProjectAuthorizedMember[] | undefined
  readonly locked: boolean
  readonly cloudOps: CloudProjectWorkbenchOps
  readonly onRefresh: () => Promise<void>
  readonly onNotice: (text: string) => void
  readonly nativeBroker?: ProjectScheduleNativeBroker | undefined
  readonly t: TranslateNS<'desktop-project-workspace'>
}

type TimingKindChoice = 'every' | 'cron' | 'at'

interface ScheduleFormDraft {
  readonly title: string
  readonly prompt: string
  readonly targetId: string
  readonly timingKind: TimingKindChoice
  readonly intervalSeconds: string
  readonly cronExpression: string
  readonly atTimestamp: string
  readonly maxRunsText: string
  readonly channel: 'feishu' | 'dingtalk'
  readonly destinationType: 'p2p' | 'group'
  readonly memberId: string
  readonly appId: string
  readonly enterpriseId: string
  readonly personKey: string
  readonly destinationChatId: string
  readonly maxStepsPerRun: string
  readonly maxRetriesPerOccurrence: string
  readonly maxConsecutiveFailures: string
  readonly maxTokensPerRun: string
  readonly maxTokensPerScheduleTotal: string
  readonly state: 'active' | 'paused'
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

function extractTimingFields(timing: CloudProjectScheduleTimingView): {
  readonly timingKind: TimingKindChoice
  readonly intervalSeconds: string
  readonly cronExpression: string
  readonly atTimestamp: string
} {
  if (timing.kind === 'cron') {
    return { timingKind: 'cron', intervalSeconds: '300', cronExpression: timing.cron.expression, atTimestamp: '' }
  }
  if (timing.kind === 'at') {
    const rawAt = typeof timing.at === 'string'
      ? timing.at
      : 'date_time' in timing.at
        ? timing.at.date_time
        : `${timing.at.date}T${timing.at.time}`
    return { timingKind: 'at', intervalSeconds: '300', cronExpression: '0 9 * * 1-5', atTimestamp: rawAt }
  }
  if (timing.kind === 'every') {
    return {
      timingKind: 'every',
      intervalSeconds: String(timing.every_seconds),
      cronExpression: '0 9 * * 1-5',
      atTimestamp: '',
    }
  }
  return { timingKind: 'every', intervalSeconds: '300', cronExpression: '0 9 * * 1-5', atTimestamp: '' }
}

function makeEditDraftFromRule(
  rule: CloudProjectScheduleView,
  ceilings: CloudTenantScheduleCeilingsView,
): ScheduleFormDraft {
  const timingFields = extractTimingFields(rule.timing)
  return {
    title: rule.title,
    prompt: rule.prompt,
    targetId: rule.targetId ?? rule.employeeId,
    ...timingFields,
    maxRunsText: rule.stopCondition.maxRuns !== null ? String(rule.stopCondition.maxRuns) : '',
    channel: rule.recipient.channel,
    destinationType: rule.recipient.destinationType,
    memberId: rule.recipient.memberId ?? '',
    appId: rule.recipient.appId,
    enterpriseId: rule.recipient.enterpriseId,
    personKey: rule.recipient.personKey,
    destinationChatId: rule.recipient.destinationChatId,
    maxStepsPerRun: String(rule.budget?.maxStepsPerRun ?? Math.min(8, ceilings.maxStepsPerRun)),
    maxRetriesPerOccurrence: String(rule.budget?.maxRetriesPerOccurrence ?? Math.min(2, ceilings.maxRetriesPerOccurrence)),
    maxConsecutiveFailures: String(rule.budget?.maxConsecutiveFailures ?? Math.min(3, ceilings.maxConsecutiveFailures)),
    maxTokensPerRun: String(rule.budget?.maxTokensPerRun ?? Math.min(12000, ceilings.maxTokensPerRun)),
    maxTokensPerScheduleTotal: String(
      rule.budget?.maxTokensPerScheduleTotal ?? Math.min(100000, ceilings.maxTokensPerScheduleTotal),
    ),
    state: rule.state === 'paused' ? 'paused' : 'active',
  }
}

function optionalTrimmedTargetField(targetId: string): CloudJsonObject {
  const trimmed = targetId.trim()
  return trimmed.length > 0 ? { targetId: trimmed } : {}
}

function parseStrictInt(raw: string): number | null {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const num = Number.parseInt(trimmed, 10)
  return Number.isSafeInteger(num) ? num : null
}

function buildValidatedTimingAndBudget(
  draft: {
    readonly timingKind: TimingKindChoice
    readonly intervalSeconds: string
    readonly cronExpression: string
    readonly atTimestamp: string
    readonly channel: 'feishu' | 'dingtalk'
    readonly maxStepsPerRun: string
    readonly maxRetriesPerOccurrence: string
    readonly maxConsecutiveFailures: string
    readonly maxTokensPerRun: string
    readonly maxTokensPerScheduleTotal: string
  },
  tz: string,
  ceilings: CloudTenantScheduleCeilingsView,
  t: TranslateNS<'desktop-project-workspace'>,
):
  | {
    readonly ok: true
    readonly timing: CloudJsonObject
    readonly budget: CloudJsonObject
  }
  | { readonly ok: false; readonly error: string } {
  const minInterval = ceilings.minIntervalSeconds
  let timing: CloudJsonObject
  if (draft.timingKind === 'every') {
    const parsedInterval = draft.intervalSeconds.trim().length > 0
      ? (parseStrictInt(draft.intervalSeconds) ?? Math.max(minInterval, 300))
      : Math.max(minInterval, 300)
    if (parsedInterval < minInterval) {
      return { ok: false, error: t('cloud.schedules.validationIntervalMin', { min: minInterval }) }
    }
    timing = { kind: 'every', every_seconds: parsedInterval }
  } else if (draft.timingKind === 'cron') {
    const expr = draft.cronExpression.trim()
    if (expr.length === 0) {
      return { ok: false, error: t('cloud.schedules.validationCronRequired') }
    }
    timing = { kind: 'cron', cron: { expression: expr, time_zone: tz } }
  } else {
    const atVal = draft.atTimestamp.trim()
    if (atVal.length === 0 || !Number.isFinite(Date.parse(atVal))) {
      return { ok: false, error: t('cloud.schedules.validationAtRequired') }
    }
    timing = { kind: 'at', at: atVal }
  }

  if (!ceilings.allowedChannels.includes(draft.channel)) {
    return { ok: false, error: t('cloud.schedules.validationChannelDisallowed', { channel: draft.channel }) }
  }

  const maxStepsCeil = ceilings.maxStepsPerRun
  const maxRetriesCeil = ceilings.maxRetriesPerOccurrence
  const maxFailuresCeil = ceilings.maxConsecutiveFailures
  const maxTokRunCeil = ceilings.maxTokensPerRun
  const maxTokTotalCeil = ceilings.maxTokensPerScheduleTotal

  const steps = draft.maxStepsPerRun.trim().length > 0
    ? parseStrictInt(draft.maxStepsPerRun)
    : Math.min(8, maxStepsCeil)
  if (steps === null || steps < 1 || steps > maxStepsCeil) {
    return {
      ok: false,
      error: t('cloud.schedules.validationBudgetRange', {
        field: t('cloud.schedules.budgetFieldSteps'),
        min: 1,
        max: maxStepsCeil,
      }),
    }
  }

  const retries = draft.maxRetriesPerOccurrence.trim().length > 0
    ? parseStrictInt(draft.maxRetriesPerOccurrence)
    : Math.min(2, maxRetriesCeil)
  if (retries === null || retries < 0 || retries > maxRetriesCeil) {
    return {
      ok: false,
      error: t('cloud.schedules.validationBudgetRange', {
        field: t('cloud.schedules.budgetFieldRetries'),
        min: 0,
        max: maxRetriesCeil,
      }),
    }
  }

  const failures = draft.maxConsecutiveFailures.trim().length > 0
    ? parseStrictInt(draft.maxConsecutiveFailures)
    : Math.min(3, maxFailuresCeil)
  if (failures === null || failures < 1 || failures > maxFailuresCeil) {
    return {
      ok: false,
      error: t('cloud.schedules.validationBudgetRange', {
        field: t('cloud.schedules.budgetFieldFailures'),
        min: 1,
        max: maxFailuresCeil,
      }),
    }
  }

  const tokensRun = draft.maxTokensPerRun.trim().length > 0
    ? parseStrictInt(draft.maxTokensPerRun)
    : Math.min(12000, maxTokRunCeil)
  if (tokensRun === null || tokensRun < 100 || tokensRun > maxTokRunCeil) {
    return {
      ok: false,
      error: t('cloud.schedules.validationBudgetRange', {
        field: t('cloud.schedules.budgetFieldTokensRun'),
        min: 100,
        max: maxTokRunCeil,
      }),
    }
  }

  const tokensTotal = draft.maxTokensPerScheduleTotal.trim().length > 0
    ? parseStrictInt(draft.maxTokensPerScheduleTotal)
    : Math.min(100000, maxTokTotalCeil)
  if (tokensTotal === null || tokensTotal < 1000 || tokensTotal > maxTokTotalCeil) {
    return {
      ok: false,
      error: t('cloud.schedules.validationBudgetRange', {
        field: t('cloud.schedules.budgetFieldTokensTotal'),
        min: 1000,
        max: maxTokTotalCeil,
      }),
    }
  }

  return {
    ok: true,
    timing,
    budget: {
      maxStepsPerRun: steps,
      maxRetriesPerOccurrence: retries,
      maxConsecutiveFailures: failures,
      maxTokensPerRun: tokensRun,
      maxTokensPerScheduleTotal: tokensTotal,
    },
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
  targets = [],
  authorizedMembers = [],
  locked,
  cloudOps,
  onRefresh,
  onNotice,
  nativeBroker,
  t,
}: CloudProjectSchedulesRailProps) {
  const identity = schedulesOverview?.identity ?? null
  const activeTargets = targets.filter((target) => {
    if (target.status !== 'active') return false
    if (identity?.acl.allowedTargetIds !== null && identity?.acl.allowedTargetIds !== undefined) {
      return identity.acl.allowedTargetIds.includes(target.publishedTargetId)
    }
    return true
  })

  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [dispatchId, setDispatchId] = useState('')
  const [title, setTitle] = useState('')
  const [prompt, setPrompt] = useState('')
  const [targetId, setTargetId] = useState('')
  const [timingKind, setTimingKind] = useState<TimingKindChoice>('every')
  const [intervalSeconds, setIntervalSeconds] = useState('300')
  const [cronExpression, setCronExpression] = useState('0 9 * * 1-5')
  const [atTimestamp, setAtTimestamp] = useState('')
  const [channel, setChannel] = useState<'feishu' | 'dingtalk'>('feishu')
  const [destinationType, setDestinationType] = useState<'p2p' | 'group'>('group')
  const [memberId, setMemberId] = useState('')
  const [appId, setAppId] = useState('')
  const [enterpriseId, setEnterpriseId] = useState('')
  const [personKey, setPersonKey] = useState('')
  const [destinationChatId, setDestinationChatId] = useState('')
  const [maxRunsText, setMaxRunsText] = useState('')
  const [budgetSteps, setBudgetSteps] = useState('')
  const [budgetRetries, setBudgetRetries] = useState('')
  const [budgetFailures, setBudgetFailures] = useState('')
  const [budgetTokensRun, setBudgetTokensRun] = useState('')
  const [budgetTokensTotal, setBudgetTokensTotal] = useState('')
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState<ScheduleFormDraft | null>(null)

  const runConfirmedManagerAction = async (
    action: CloudProjectScheduleActionKind,
    payload: CloudJsonObject,
    audienceSummary: string,
    successNotice: string,
  ): Promise<boolean> => {
    if (!cloudOps.prepareProjectScheduleBroker) {
      setActionError(t('cloud.schedules.brokerUnavailable'))
      return false
    }
    const broker = nativeBroker ?? getWindowProjectScheduleBroker()
    if (!broker?.confirmProjectSchedule) {
      setActionError(t('cloud.schedules.nativeConfirmRequired'))
      return false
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
      return true
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      setActionError(t('error.generic', { message }))
      return false
    } finally {
      setBusy(false)
    }
  }

  const handleCreateSchedule = async (
    ceilings: CloudTenantScheduleCeilingsView,
  ): Promise<void> => {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    const validated = buildValidatedTimingAndBudget(
      {
        timingKind,
        intervalSeconds,
        cronExpression,
        atTimestamp,
        channel,
        maxStepsPerRun: budgetSteps,
        maxRetriesPerOccurrence: budgetRetries,
        maxConsecutiveFailures: budgetFailures,
        maxTokensPerRun: budgetTokensRun,
        maxTokensPerScheduleTotal: budgetTokensTotal,
      },
      tz,
      ceilings,
      t,
    )
    if (!validated.ok) {
      setActionError(validated.error)
      return
    }
    const parsedMaxRuns = maxRunsText.trim().length > 0 ? parseStrictInt(maxRunsText) : null
    const trimmedMemberId = memberId.trim()
    const succeeded = await runConfirmedManagerAction(
      'create_project_schedule',
      {
        dispatchId: dispatchId.trim(),
        ...optionalTrimmedTargetField(targetId),
        title: title.trim(),
        prompt: prompt.trim(),
        timing: validated.timing,
        clientTimeZone: tz,
        recipient: {
          channel,
          appId: appId.trim(),
          enterpriseId: enterpriseId.trim(),
          personKey: personKey.trim(),
          memberId: trimmedMemberId.length > 0 ? trimmedMemberId : null,
          destinationChatId: destinationChatId.trim(),
          destinationType,
        },
        stopCondition: {
          maxRuns: parsedMaxRuns !== null && parsedMaxRuns > 0 ? parsedMaxRuns : null,
          endAt: null,
          stopOnFailure: false,
        },
        budget: validated.budget,
      },
      `${dispatchId.trim()} · ${title.trim()} · ${channel}/${destinationType}`,
      t('cloud.schedules.createdNotice'),
    )
    if (succeeded) {
      setDispatchId('')
      setTitle('')
      setPrompt('')
    }
  }

  const handleSaveEditSchedule = async (
    rule: CloudProjectScheduleView,
    draft: ScheduleFormDraft,
    ceilings: CloudTenantScheduleCeilingsView,
  ): Promise<void> => {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    const validated = buildValidatedTimingAndBudget(draft, tz, ceilings, t)
    if (!validated.ok) {
      setActionError(validated.error)
      return
    }
    const parsedMaxRuns = draft.maxRunsText.trim().length > 0 ? parseStrictInt(draft.maxRunsText) : null
    const trimmedMemberId = draft.memberId.trim()
    const succeeded = await runConfirmedManagerAction(
      'update_project_schedule',
      {
        scheduleRuleId: rule.scheduleRuleId,
        ...optionalTrimmedTargetField(draft.targetId),
        title: draft.title.trim(),
        prompt: draft.prompt.trim(),
        timing: validated.timing,
        clientTimeZone: tz,
        recipient: {
          channel: draft.channel,
          appId: draft.appId.trim(),
          enterpriseId: draft.enterpriseId.trim(),
          personKey: draft.personKey.trim(),
          memberId: trimmedMemberId.length > 0 ? trimmedMemberId : null,
          destinationChatId: draft.destinationChatId.trim(),
          destinationType: draft.destinationType,
        },
        stopCondition: {
          maxRuns: parsedMaxRuns !== null && parsedMaxRuns > 0 ? parsedMaxRuns : null,
          endAt: rule.stopCondition.endAt,
          stopOnFailure: rule.stopCondition.stopOnFailure,
        },
        budget: validated.budget,
        state: draft.state,
      },
      `${draft.title.trim()} · ${draft.channel}/${draft.destinationType} -> ${draft.state}`,
      t('cloud.schedules.updatedNotice'),
    )
    if (succeeded) {
      setEditingRuleId(null)
      setEditDraft(null)
    }
  }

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
          <div className={css.section} data-testid="cloud-project-ceilings-summary">
            <div className={css.sectionHeader}>
              <span className={css.sectionTitle}>{t('cloud.schedules.ceilingsHeading')}</span>
              <span className={css.badge}>
                {schedulesOverview.dispatcherEnabled && schedulesOverview.ceilings.projectSchedulingEnabled
                  ? t('cloud.schedules.dispatcherEnabled')
                  : t('cloud.schedules.dispatcherDisabled')}
              </span>
            </div>
            <div className={css.muted}>
              {t('cloud.schedules.ceilingsSummary', {
                maxProj: schedulesOverview.ceilings.maxActiveSchedulesPerProject,
                minInterval: schedulesOverview.ceilings.minIntervalSeconds,
                maxSteps: schedulesOverview.ceilings.maxStepsPerRun,
                maxTokensRun: schedulesOverview.ceilings.maxTokensPerRun,
              })}
            </div>
          </div>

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
              <select
                className={css.select}
                aria-label={t('cloud.schedules.targetLabel')}
                value={targetId}
                disabled={disabled}
                onChange={(e) => { setTargetId(e.target.value) }}
                data-testid="cloud-proj-sched-target"
              >
                <option value="">{t('cloud.schedules.targetDefault')}</option>
                {activeTargets.map(target => (
                  <option key={target.publishedTargetId} value={target.publishedTargetId}>
                    {`${target.name} (${target.publishedTargetId})`}
                  </option>
                ))}
              </select>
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
                <select
                  className={css.select}
                  value={timingKind}
                  disabled={disabled}
                  onChange={(e) => {
                    const next = e.target.value
                    setTimingKind(next === 'cron' ? 'cron' : next === 'at' ? 'at' : 'every')
                  }}
                  data-testid="cloud-proj-sched-timing-kind"
                >
                  <option value="every">{t('cloud.schedules.timingKindEvery')}</option>
                  <option value="cron">{t('cloud.schedules.timingKindCron')}</option>
                  <option value="at">{t('cloud.schedules.timingKindAt')}</option>
                </select>
                {timingKind === 'every' ? (
                  <input
                    className={css.input}
                    placeholder={t('cloud.schedules.intervalPlaceholder')}
                    value={intervalSeconds}
                    disabled={disabled}
                    onChange={(e) => { setIntervalSeconds(e.target.value) }}
                    data-testid="cloud-proj-sched-interval"
                  />
                ) : timingKind === 'cron' ? (
                  <input
                    className={css.input}
                    placeholder={t('cloud.schedules.cronPlaceholder')}
                    value={cronExpression}
                    disabled={disabled}
                    onChange={(e) => { setCronExpression(e.target.value) }}
                    data-testid="cloud-proj-sched-cron"
                  />
                ) : (
                  <input
                    className={css.input}
                    placeholder={t('cloud.schedules.atPlaceholder')}
                    value={atTimestamp}
                    disabled={disabled}
                    onChange={(e) => { setAtTimestamp(e.target.value) }}
                    data-testid="cloud-proj-sched-at"
                  />
                )}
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
              {authorizedMembers.length > 0 && (
                <select
                  className={css.select}
                  value={memberId}
                  disabled={disabled}
                  onChange={(e) => { setMemberId(e.target.value) }}
                  data-testid="cloud-proj-sched-member-id"
                >
                  <option value="">{t('cloud.schedules.memberOptional')}</option>
                  {authorizedMembers.map(member => (
                    <option key={member.memberId} value={member.memberId}>
                      {`${member.displayName} (${member.memberId})`}
                    </option>
                  ))}
                </select>
              )}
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
              <div className={css.muted}>{t('cloud.schedules.budgetHeading')}</div>
              <div className={css.row}>
                <input
                  className={css.input}
                  placeholder={t('cloud.schedules.budgetStepsPlaceholder', { max: schedulesOverview.ceilings.maxStepsPerRun })}
                  value={budgetSteps}
                  disabled={disabled}
                  onChange={(e) => { setBudgetSteps(e.target.value) }}
                  data-testid="cloud-proj-sched-budget-steps"
                />
                <input
                  className={css.input}
                  placeholder={t('cloud.schedules.budgetRetriesPlaceholder', { max: schedulesOverview.ceilings.maxRetriesPerOccurrence })}
                  value={budgetRetries}
                  disabled={disabled}
                  onChange={(e) => { setBudgetRetries(e.target.value) }}
                  data-testid="cloud-proj-sched-budget-retries"
                />
              </div>
              <div className={css.row}>
                <input
                  className={css.input}
                  placeholder={t('cloud.schedules.budgetFailuresPlaceholder', { max: schedulesOverview.ceilings.maxConsecutiveFailures })}
                  value={budgetFailures}
                  disabled={disabled}
                  onChange={(e) => { setBudgetFailures(e.target.value) }}
                  data-testid="cloud-proj-sched-budget-failures"
                />
                <input
                  className={css.input}
                  placeholder={t('cloud.schedules.budgetTokensRunPlaceholder', { max: schedulesOverview.ceilings.maxTokensPerRun })}
                  value={budgetTokensRun}
                  disabled={disabled}
                  onChange={(e) => { setBudgetTokensRun(e.target.value) }}
                  data-testid="cloud-proj-sched-budget-tokens-run"
                />
              </div>
              <input
                className={css.input}
                placeholder={t('cloud.schedules.budgetTokensTotalPlaceholder', { max: schedulesOverview.ceilings.maxTokensPerScheduleTotal })}
                value={budgetTokensTotal}
                disabled={disabled}
                onChange={(e) => { setBudgetTokensTotal(e.target.value) }}
                data-testid="cloud-proj-sched-budget-tokens-total"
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
                onClick={() => { void handleCreateSchedule(schedulesOverview.ceilings) }}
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
                {schedules.map((rule) => {
                  const canEditOrRebind = isDesignatedManager && (
                    rule.state === 'active'
                    || rule.state === 'paused'
                    || (
                      rule.state === 'suspended'
                      && (rule.circuitBreakerState === undefined || rule.circuitBreakerState === 'closed')
                    )
                  )
                  const isEditingThis = editingRuleId === rule.scheduleRuleId && editDraft !== null
                  return (
                    <div
                      key={rule.scheduleRuleId}
                      className={css.listItem}
                      data-testid={`cloud-proj-sched-row-${rule.scheduleRuleId}`}
                    >
                      <div>
                        <div>{rule.title}</div>
                        <div className={css.muted}>
                          {`${rule.dispatchId ?? rule.scheduleRuleId} · ${rule.targetId ?? rule.employeeId} · ${rule.recipient.channel}/${rule.recipient.destinationType}`}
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
                        {rule.budget !== undefined && (
                          <div className={css.muted}>
                            {t('cloud.schedules.budgetSummary', {
                              steps: rule.budget.maxStepsPerRun,
                              retries: rule.budget.maxRetriesPerOccurrence,
                              tokensRun: rule.budget.maxTokensPerRun,
                              tokensTotal: rule.budget.maxTokensPerScheduleTotal,
                            })}
                          </div>
                        )}
                        {rule.stopReason !== null && (
                          <div className={css.muted}>{rule.stopReason}</div>
                        )}
                      </div>
                      {isDesignatedManager && (rule.state === 'active' || rule.state === 'paused' || canEditOrRebind) && (
                        <div className={css.row}>
                          {canEditOrRebind && (
                            <button
                              type="button"
                              className={css.btn}
                              disabled={disabled}
                              data-testid={`cloud-proj-sched-edit-${rule.scheduleRuleId}`}
                              onClick={() => {
                                if (isEditingThis) {
                                  setEditingRuleId(null)
                                  setEditDraft(null)
                                } else {
                                  setActionError(null)
                                  setEditingRuleId(rule.scheduleRuleId)
                                  setEditDraft(makeEditDraftFromRule(rule, schedulesOverview.ceilings))
                                }
                              }}
                            >
                              {rule.state === 'suspended' ? t('cloud.schedules.rebindResumeBtn') : t('cloud.schedules.editBtn')}
                            </button>
                          )}
                          {(rule.state === 'active' || rule.state === 'paused') && (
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
                          )}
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
                          {(rule.state === 'active' || rule.state === 'paused') && (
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
                          )}
                        </div>
                      )}
                      {editingRuleId === rule.scheduleRuleId && editDraft !== null && (
                        <div
                          className={css.section}
                          data-testid={`cloud-proj-sched-edit-form-${rule.scheduleRuleId}`}
                        >
                          <span className={css.sectionTitle}>{t('cloud.schedules.editHeading')}</span>
                          <input
                            className={css.input}
                            placeholder={t('cloud.schedules.titlePlaceholder')}
                            value={editDraft.title}
                            disabled={disabled}
                            onChange={(e) => { setEditDraft({ ...editDraft, title: e.target.value }) }}
                            data-testid={`cloud-proj-sched-edit-title-${rule.scheduleRuleId}`}
                          />
                          <select
                            className={css.select}
                            aria-label={t('cloud.schedules.targetLabel')}
                            value={editDraft.targetId}
                            disabled={disabled}
                            onChange={(e) => { setEditDraft({ ...editDraft, targetId: e.target.value }) }}
                            data-testid={`cloud-proj-sched-edit-target-${rule.scheduleRuleId}`}
                          >
                            {!activeTargets.some(tgt => tgt.publishedTargetId === editDraft.targetId) && editDraft.targetId.length > 0 && (
                              <option value={editDraft.targetId}>{editDraft.targetId}</option>
                            )}
                            {activeTargets.map(target => (
                              <option key={target.publishedTargetId} value={target.publishedTargetId}>
                                {`${target.name} (${target.publishedTargetId})`}
                              </option>
                            ))}
                          </select>
                          <textarea
                            className={css.textarea}
                            rows={2}
                            placeholder={t('cloud.schedules.promptPlaceholder')}
                            value={editDraft.prompt}
                            disabled={disabled}
                            onChange={(e) => { setEditDraft({ ...editDraft, prompt: e.target.value }) }}
                            data-testid={`cloud-proj-sched-edit-prompt-${rule.scheduleRuleId}`}
                          />
                          <div className={css.row}>
                            <select
                              className={css.select}
                              value={editDraft.timingKind}
                              disabled={disabled}
                              onChange={(e) => {
                                const next = e.target.value
                                setEditDraft({
                                  ...editDraft,
                                  timingKind: next === 'cron' ? 'cron' : next === 'at' ? 'at' : 'every',
                                })
                              }}
                              data-testid={`cloud-proj-sched-edit-timing-kind-${rule.scheduleRuleId}`}
                            >
                              <option value="every">{t('cloud.schedules.timingKindEvery')}</option>
                              <option value="cron">{t('cloud.schedules.timingKindCron')}</option>
                              <option value="at">{t('cloud.schedules.timingKindAt')}</option>
                            </select>
                            {editDraft.timingKind === 'every' ? (
                              <input
                                className={css.input}
                                placeholder={t('cloud.schedules.intervalPlaceholder')}
                                value={editDraft.intervalSeconds}
                                disabled={disabled}
                                onChange={(e) => { setEditDraft({ ...editDraft, intervalSeconds: e.target.value }) }}
                                data-testid={`cloud-proj-sched-edit-interval-${rule.scheduleRuleId}`}
                              />
                            ) : editDraft.timingKind === 'cron' ? (
                              <input
                                className={css.input}
                                placeholder={t('cloud.schedules.cronPlaceholder')}
                                value={editDraft.cronExpression}
                                disabled={disabled}
                                onChange={(e) => { setEditDraft({ ...editDraft, cronExpression: e.target.value }) }}
                                data-testid={`cloud-proj-sched-edit-cron-${rule.scheduleRuleId}`}
                              />
                            ) : (
                              <input
                                className={css.input}
                                placeholder={t('cloud.schedules.atPlaceholder')}
                                value={editDraft.atTimestamp}
                                disabled={disabled}
                                onChange={(e) => { setEditDraft({ ...editDraft, atTimestamp: e.target.value }) }}
                                data-testid={`cloud-proj-sched-edit-at-${rule.scheduleRuleId}`}
                              />
                            )}
                          </div>
                          <div className={css.row}>
                            <select
                              className={css.select}
                              value={editDraft.channel}
                              disabled={disabled}
                              onChange={(e) => {
                                setEditDraft({
                                  ...editDraft,
                                  channel: e.target.value === 'dingtalk' ? 'dingtalk' : 'feishu',
                                })
                              }}
                              data-testid={`cloud-proj-sched-edit-channel-${rule.scheduleRuleId}`}
                            >
                              <option value="feishu">{t('cloud.channel.feishu')}</option>
                              <option value="dingtalk">{t('cloud.channel.dingtalk')}</option>
                            </select>
                            <select
                              className={css.select}
                              value={editDraft.destinationType}
                              disabled={disabled}
                              onChange={(e) => {
                                setEditDraft({
                                  ...editDraft,
                                  destinationType: e.target.value === 'p2p' ? 'p2p' : 'group',
                                })
                              }}
                              data-testid={`cloud-proj-sched-edit-dest-type-${rule.scheduleRuleId}`}
                            >
                              <option value="group">{t('cloud.schedules.destGroup')}</option>
                              <option value="p2p">{t('cloud.schedules.destDm')}</option>
                            </select>
                          </div>
                          {authorizedMembers.length > 0 && (
                            <select
                              className={css.select}
                              value={editDraft.memberId}
                              disabled={disabled}
                              onChange={(e) => { setEditDraft({ ...editDraft, memberId: e.target.value }) }}
                              data-testid={`cloud-proj-sched-edit-member-id-${rule.scheduleRuleId}`}
                            >
                              <option value="">{t('cloud.schedules.memberOptional')}</option>
                              {authorizedMembers.map(member => (
                                <option key={member.memberId} value={member.memberId}>
                                  {`${member.displayName} (${member.memberId})`}
                                </option>
                              ))}
                            </select>
                          )}
                          <input
                            className={css.input}
                            placeholder={t('cloud.schedules.appIdPlaceholder')}
                            value={editDraft.appId}
                            disabled={disabled}
                            onChange={(e) => { setEditDraft({ ...editDraft, appId: e.target.value }) }}
                            data-testid={`cloud-proj-sched-edit-app-id-${rule.scheduleRuleId}`}
                          />
                          <input
                            className={css.input}
                            placeholder={t('cloud.schedules.enterpriseIdPlaceholder')}
                            value={editDraft.enterpriseId}
                            disabled={disabled}
                            onChange={(e) => { setEditDraft({ ...editDraft, enterpriseId: e.target.value }) }}
                            data-testid={`cloud-proj-sched-edit-enterprise-id-${rule.scheduleRuleId}`}
                          />
                          <input
                            className={css.input}
                            placeholder={t('cloud.schedules.personKeyPlaceholder')}
                            value={editDraft.personKey}
                            disabled={disabled}
                            onChange={(e) => { setEditDraft({ ...editDraft, personKey: e.target.value }) }}
                            data-testid={`cloud-proj-sched-edit-person-key-${rule.scheduleRuleId}`}
                          />
                          <input
                            className={css.input}
                            placeholder={t('cloud.schedules.destChatPlaceholder')}
                            value={editDraft.destinationChatId}
                            disabled={disabled}
                            onChange={(e) => { setEditDraft({ ...editDraft, destinationChatId: e.target.value }) }}
                            data-testid={`cloud-proj-sched-edit-dest-chat-${rule.scheduleRuleId}`}
                          />
                          <div className={css.row}>
                            <input
                              className={css.input}
                              placeholder={t('cloud.schedules.budgetStepsPlaceholder', { max: schedulesOverview.ceilings.maxStepsPerRun })}
                              value={editDraft.maxStepsPerRun}
                              disabled={disabled}
                              onChange={(e) => { setEditDraft({ ...editDraft, maxStepsPerRun: e.target.value }) }}
                              data-testid={`cloud-proj-sched-edit-budget-steps-${rule.scheduleRuleId}`}
                            />
                            <input
                              className={css.input}
                              placeholder={t('cloud.schedules.budgetRetriesPlaceholder', { max: schedulesOverview.ceilings.maxRetriesPerOccurrence })}
                              value={editDraft.maxRetriesPerOccurrence}
                              disabled={disabled}
                              onChange={(e) => { setEditDraft({ ...editDraft, maxRetriesPerOccurrence: e.target.value }) }}
                              data-testid={`cloud-proj-sched-edit-budget-retries-${rule.scheduleRuleId}`}
                            />
                          </div>
                          <div className={css.row}>
                            <input
                              className={css.input}
                              placeholder={t('cloud.schedules.budgetFailuresPlaceholder', { max: schedulesOverview.ceilings.maxConsecutiveFailures })}
                              value={editDraft.maxConsecutiveFailures}
                              disabled={disabled}
                              onChange={(e) => { setEditDraft({ ...editDraft, maxConsecutiveFailures: e.target.value }) }}
                              data-testid={`cloud-proj-sched-edit-budget-failures-${rule.scheduleRuleId}`}
                            />
                            <input
                              className={css.input}
                              placeholder={t('cloud.schedules.budgetTokensRunPlaceholder', { max: schedulesOverview.ceilings.maxTokensPerRun })}
                              value={editDraft.maxTokensPerRun}
                              disabled={disabled}
                              onChange={(e) => { setEditDraft({ ...editDraft, maxTokensPerRun: e.target.value }) }}
                              data-testid={`cloud-proj-sched-edit-budget-tokens-run-${rule.scheduleRuleId}`}
                            />
                          </div>
                          <input
                            className={css.input}
                            placeholder={t('cloud.schedules.budgetTokensTotalPlaceholder', { max: schedulesOverview.ceilings.maxTokensPerScheduleTotal })}
                            value={editDraft.maxTokensPerScheduleTotal}
                            disabled={disabled}
                            onChange={(e) => { setEditDraft({ ...editDraft, maxTokensPerScheduleTotal: e.target.value }) }}
                            data-testid={`cloud-proj-sched-edit-budget-tokens-total-${rule.scheduleRuleId}`}
                          />
                          <div className={css.row}>
                            <button
                              type="button"
                              className={clsx(css.btn, css.btnPrimary)}
                              disabled={
                                disabled
                                || !editDraft.title.trim()
                                || !editDraft.prompt.trim()
                                || !editDraft.appId.trim()
                                || !editDraft.enterpriseId.trim()
                                || !editDraft.personKey.trim()
                                || !editDraft.destinationChatId.trim()
                              }
                              data-testid={`cloud-proj-sched-edit-save-${rule.scheduleRuleId}`}
                              onClick={() => { void handleSaveEditSchedule(rule, editDraft, schedulesOverview.ceilings) }}
                            >
                              {t('cloud.schedules.saveEditBtn')}
                            </button>
                            <button
                              type="button"
                              className={css.btn}
                              disabled={disabled}
                              data-testid={`cloud-proj-sched-edit-cancel-${rule.scheduleRuleId}`}
                              onClick={() => {
                                setEditingRuleId(null)
                                setEditDraft(null)
                              }}
                            >
                              {t('cloud.schedules.cancelEditBtn')}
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

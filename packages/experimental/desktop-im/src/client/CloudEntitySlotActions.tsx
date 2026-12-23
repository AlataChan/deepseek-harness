/**
 * Decoupled cross-plugin Client UI slot contributions for requesting or initiating
 * cloud publication directly from an employee detail drawer (`assistants.detail.actions`)
 * or supported standing team header (`assistants.team.header.actions`).
 *
 * Imports nothing from `@deepseek-ai/dsh-experimental-client-ui-assistants` so both
 * plugins load, reload, and dispose independently through `ctx.slots`.
 *
 * @module @deepseek-ai/dsh-experimental-desktop-im/client/CloudEntitySlotActions
 */

import { useEffect, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-experimental-client-ui-assistants/types'
import type {
  CloudAudienceScope,
  CloudCapabilityStatusClient,
  CloudOrgConnectionSummary,
  CloudPhaseCReadinessClient,
  CloudPublishDraft,
  CloudPublicationInboxResult,
  PublishCandidate,
} from '../cloud-publish-schema.ts'
import type { SharedEmployeeSummary } from '../types.ts'
import { CloudReleaseReviewForm, type CloudReleaseReviewActions } from './CloudReleaseReviewForm.tsx'
import type { SharedEmployeeActions } from './SharedEmployeeDirectory.tsx'
import type { ImLocaleKey, NS } from './locales.ts'
import css from './ImSettings.module.css'

/** Host operations injected into the cross-plugin cloud publish entry buttons. */
export interface CloudEntitySlotInjected {
  readonly direct?: {
    shared: SharedEmployeeActions
    candidates: (signal?: AbortSignal) => Promise<readonly PublishCandidate[]>
    review: CloudReleaseReviewActions
  } | undefined
  readonly getOrgStatus: (signal?: AbortSignal) => Promise<CloudOrgConnectionSummary>
  readonly listRequests: () => Promise<CloudPublicationInboxResult>
  readonly saveDraft: (draft: CloudPublishDraft) => Promise<CloudOrgConnectionSummary>
  readonly onDraftSaved?: (() => void) | undefined
}

const SUPPORTED_STANDING_TEMPLATES = new Set(['document', 'case', 'comms'])

const SETTINGS_TRIGGER_RE = /^(Settings|设置)$/
const ACCOUNT_MENU_TRIGGER_RE = /^(Account menu|账号菜单)$/
const IM_SECTION_FALLBACK_RE = /^(IM 接入|IM integrations)$/

function isImSectionButton(btn: HTMLButtonElement, imSectionLabel: string): boolean {
  const aria = (btn.getAttribute('aria-label') ?? '').trim()
  const text = btn.textContent.trim()
  return aria === imSectionLabel
    || text === imSectionLabel
    || IM_SECTION_FALLBACK_RE.test(aria)
    || IM_SECTION_FALLBACK_RE.test(text)
}

function findSettingsDialog(imSectionLabel: string): Element | null {
  const shortcutDialog = document.querySelector('[data-shortcut-modal="settings"]')
  if (shortcutDialog) return shortcutDialog
  const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'))
  return dialogs.find(dialog =>
    Array.from(dialog.querySelectorAll<HTMLButtonElement>('button'))
      .some(btn => isImSectionButton(btn, imSectionLabel)),
  ) ?? null
}

function selectImSectionInDialog(imSectionLabel: string): boolean {
  const dialog = findSettingsDialog(imSectionLabel)
  if (!dialog) return false
  const navButtons = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button'))
  const imNav = navButtons.find(btn => !btn.disabled && isImSectionButton(btn, imSectionLabel))
  if (!imNav) return false
  if (imNav.getAttribute('aria-current') !== 'true') {
    imNav.click()
  }
  return true
}

function isOutsideOverlay(btn: HTMLButtonElement): boolean {
  if (btn.disabled) return false
  if (btn.dataset.testid === 'desktop-settings-open' || btn.classList.contains('dsh-settings-open')) return false
  if (btn.closest('[data-testid="desktop-settings-layer"]') || btn.closest('[role="dialog"]')) return false
  return true
}

function pollForImSection(imSectionLabel: string, clickMenuItemFirst: boolean): void {
  let attempts = 0
  let clickedMenuItem = !clickMenuItemFirst
  const step = () => {
    if (!clickedMenuItem) {
      const items = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
      const settingsItem = items.find(el => SETTINGS_TRIGGER_RE.test(el.textContent.trim()))
      if (settingsItem) {
        settingsItem.click()
        clickedMenuItem = true
      }
    }
    if (selectImSectionInDialog(imSectionLabel)) return
    attempts += 1
    if (attempts < 25) {
      setTimeout(step, 20)
    }
  }
  setTimeout(step, 20)
}

function openCloudSettingsBestEffort(imSectionLabel: string): void {
  if (typeof document === 'undefined') return
  if (selectImSectionInDialog(imSectionLabel)) return

  const candidates = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).filter((btn) => {
    if (!isOutsideOverlay(btn)) return false
    const aria = (btn.getAttribute('aria-label') ?? '').trim()
    const text = btn.textContent.trim()
    return SETTINGS_TRIGGER_RE.test(aria) || SETTINGS_TRIGGER_RE.test(text)
  })
  const settingsBtn = candidates.find(btn => btn.getAttribute('aria-haspopup') === 'dialog') ?? candidates[0]
  if (settingsBtn) {
    settingsBtn.click()
    if (!selectImSectionInDialog(imSectionLabel)) {
      pollForImSection(imSectionLabel, false)
    }
    return
  }

  const accountMenuBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((btn) => {
    if (!isOutsideOverlay(btn) || btn.getAttribute('aria-haspopup') !== 'menu') return false
    const aria = (btn.getAttribute('aria-label') ?? '').trim()
    return ACCOUNT_MENU_TRIGGER_RE.test(aria)
  })
  if (accountMenuBtn) {
    accountMenuBtn.click()
    pollForImSection(imSectionLabel, true)
  }
}

function CloudPublishEntityEntry({
  sourceKind,
  sourceId,
  sourceName,
  getOrgStatus,
  listRequests,
  saveDraft,
  onDraftSaved,
  t,
}: {
  sourceKind: 'employee' | 'standing_team'
  sourceId: string
  sourceName: string
  getOrgStatus: CloudEntitySlotInjected['getOrgStatus']
  listRequests: CloudEntitySlotInjected['listRequests']
  saveDraft: CloudEntitySlotInjected['saveDraft']
  onDraftSaved?: (() => void) | undefined
  t: (key: ImLocaleKey) => string
}) {
  const [orgStatus, setOrgStatus] = useState<CloudOrgConnectionSummary | null>(null)
  const [entityStatus, setEntityStatus] = useState<'none' | 'pending' | 'published_no_feishu'>('none')
  const [saving, setSaving] = useState(false)
  const [draftSavedNotice, setDraftSavedNotice] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    const isAborted = () => controller.signal.aborted
    void (async () => {
      try {
        const status = await getOrgStatus(controller.signal)
        if (isAborted()) return
        setOrgStatus(status)
        if (!status.connected) {
          setEntityStatus('none')
          return
        }
        const inbox = await listRequests()
        if (isAborted()) return
        const matching = inbox.requests.filter(req => req.targetId === sourceId)
        if (matching.some(req => req.status === 'pending' || req.status === 'approved')) {
          setEntityStatus('pending')
        } else if (matching.some(req => req.status === 'activated')) {
          setEntityStatus('published_no_feishu')
        } else {
          setEntityStatus('none')
        }
      } catch {
        // Keep the entry usable even when offline or disconnected from Linux.
      }
    })()
    return () => {
      controller.abort()
    }
  }, [getOrgStatus, listRequests, sourceId])

  const handlePublishClick = async () => {
    setSaving(true)
    setErrorMsg(null)
    try {
      const updated = await saveDraft({
        sourceKind,
        sourceId,
        sourceName,
        selectedRelativePaths: [],
        audienceScope: 'narrow',
        savedAt: new Date().toISOString(),
      })
      setOrgStatus(updated)
      setDraftSavedNotice(true)
      onDraftSaved?.()
      openCloudSettingsBestEffort(t('nav'))
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : t('cloudActionError'))
    } finally {
      setSaving(false)
    }
  }

  const isAdmin = orgStatus?.connected === true && orgStatus.role === 'admin'
  const buttonLabel = isAdmin ? t('cloudSlotPublishToCloud') : t('cloudSlotRequestPublish')
  const testId = sourceKind === 'employee'
    ? `cloud-slot-publish-employee-${sourceId}`
    : `cloud-slot-publish-team-${sourceId}`

  return (
    <div className={css.actions} data-testid={`cloud-slot-entry-${sourceKind}`}>
      {entityStatus === 'pending' && (
        <span className={css.badge} data-testid="cloud-slot-status-pending">
          {t('cloudSlotBadgePending')}
        </span>
      )}
      {entityStatus === 'published_no_feishu' && (
        <span className={css.badge} data-testid="cloud-slot-status-published">
          {t('cloudSlotBadgePublishedNoFeishu')}
        </span>
      )}
      <Button variant="primary"
        type="button"
        disabled={saving}
        data-testid={testId}
        onClick={() => void handlePublishClick()}
      >
        {buttonLabel}
      </Button>
      {draftSavedNotice && (
        <span className={css.hint} role="status" data-testid="cloud-slot-draft-saved">
          {t('cloudSlotDraftSaved')}
        </span>
      )}
      {errorMsg && <span className={css.hint} role="alert">{errorMsg}</span>}
    </div>
  )
}

function audienceLocaleKey(scope: CloudAudienceScope): ImLocaleKey {
  if (scope === 'organization_wide') return 'cloudSlotAudienceOrg'
  if (scope === 'project_members') return 'cloudSlotAudienceProject'
  return 'cloudSlotAudienceNarrow'
}

interface ConsolidatedEmployeeOrgRelease {
  readonly org: CloudOrgConnectionSummary
  readonly deployed: SharedEmployeeSummary | null
  readonly directPublishEnabled: boolean
  readonly audienceScope: CloudAudienceScope
  readonly capabilityStatus: CloudCapabilityStatusClient | null
  readonly phaseCReadiness: CloudPhaseCReadinessClient | null
  readonly candidate: PublishCandidate | null
}

/**
 * Slot contribution rendered inside the employee detail drawer (`assistants.detail.actions`).
 *
 * Consolidates existing `desktopIm/*` release state (active online revision vs local draft,
 * audience, policy mode, and available organization channels) without introducing a second
 * publication store.
 *
 * @param props - Employee identity from slot owner, injected desktop-im operations, and locale.
 * @returns Cloud publish entry button, consolidated org status, and live status badge.
 */
export function EmployeeCloudPublishSlot({
  profileId,
  profileName,
  revision,
  direct,
  getOrgStatus,
  listRequests,
  saveDraft,
  onDraftSaved,
  t,
}: PropsRuntime<'assistants.detail.actions'> & PropsLocale<typeof NS> & CloudEntitySlotInjected) {
  const [summary, setSummary] = useState<ConsolidatedEmployeeOrgRelease | null>(null)
  useEffect(() => {
    const life = new AbortController()
    const isAborted = () => life.signal.aborted
    setSummary(null)
    if (direct) void (async () => {
      const org = await getOrgStatus(life.signal)
      if (!org.connected || isAborted()) return
      const [catalog, inbox, capabilityStatus, phaseCReadiness, choices] = await Promise.all([
        direct.shared.list(life.signal).catch(() => null),
        listRequests().catch(() => null),
        direct.review.getCapabilityStatus?.(life.signal).catch(() => null) ?? Promise.resolve(null),
        direct.review.getPhaseCReadiness?.(life.signal).catch(() => null) ?? Promise.resolve(null),
        direct.candidates(life.signal).catch(() => [] as readonly PublishCandidate[]),
      ])
      const deployed = catalog?.employees.find(row => row.employeeId === profileId) ?? null
      const matchingReq = inbox?.requests.find(req => req.targetId === profileId)
      const activeAudience = capabilityStatus?.activeRevision.targetId === profileId
        ? capabilityStatus.activeRevision.audienceScope
        : null
      const audienceScope: CloudAudienceScope = activeAudience ?? matchingReq?.audienceScope ?? 'narrow'
      const candidate = choices.find(row => row.kind === 'employee' && row.id === profileId && row.revision === revision) ?? null
      if (!isAborted()) {
        setSummary({
          org,
          deployed,
          directPublishEnabled: catalog?.directPublishEnabled === true,
          audienceScope,
          capabilityStatus,
          phaseCReadiness,
          candidate,
        })
      }
    })().catch(() => { /* Offline or older servers retain the existing approval entry. */ })
    return () => { life.abort() }
  }, [profileId, revision, direct, getOrgStatus, listRequests])

  const orgSummaryCard = summary ? (() => {
    const { org, deployed, directPublishEnabled, audienceScope, capabilityStatus, phaseCReadiness } = summary
    const revoked = capabilityStatus !== null
      && capabilityStatus.activeRevision.targetId === profileId
      && capabilityStatus.disabledCapabilities.length > 0
    const draftDiverged = deployed !== null && deployed.sourceRevision !== revision
    const canPublishDirectly = directPublishEnabled || org.role === 'admin'
    const feishuReady = phaseCReadiness ? phaseCReadiness.channels.feishu.textDmQualified : false
    const dingtalkReady = phaseCReadiness ? phaseCReadiness.channels.dingtalk.textDmQualified : false
    const formatRev = (n: number) => t('cloudSlotRevisionTag').replace('{n}', String(n))
    return (
      <div className={css.section} data-testid="employee-org-release-summary">
        <span className={css.badge}>{t('cloudSlotOrgSummaryTitle')}</span>
        <div className={css.hint} data-testid="employee-org-revision-status">
          {deployed ? (
            <>
              <span>
                {`${t('cloudSlotActiveRevision')}: ${deployed.revisionId} (${formatRev(deployed.sourceRevision)})`}
              </span>
              {' · '}
              <span>{`${t('cloudSlotLocalRevision')}: ${formatRev(revision)}`}</span>
            </>
          ) : (
            <span>{`${t('cloudSlotNotDeployed')} (${formatRev(revision)})`}</span>
          )}
        </div>
        {draftDiverged && (
          <span className={css.badge} data-testid="employee-org-draft-diverged">
            {t('cloudSlotDraftDiverged')}
          </span>
        )}
        <div className={css.actions} data-testid="employee-org-policy-mode">
          <span className={css.badge}>
            {t('cloudSlotAudienceLabel')}: {t(audienceLocaleKey(audienceScope))}
          </span>
          <span className={css.badge}>
            {canPublishDirectly ? t('cloudSlotPolicyDirect') : t('cloudSlotPolicyApproval')}
          </span>
        </div>
        <div className={css.actions} data-testid="employee-org-channels">
          <span className={css.badge}>
            {t('cloudSlotChannelsLabel')}: {feishuReady ? t('cloudSlotChannelFeishuReady') : t('cloudSlotChannelFeishuOff')}
          </span>
          <span className={css.badge}>
            {dingtalkReady ? t('cloudSlotChannelDingTalkReady') : t('cloudSlotChannelDingTalkOff')}
          </span>
          {revoked && (
            <span className={css.badge} data-testid="employee-org-revoked-badge">
              {t('cloudSlotEmployeeRevoked')}
            </span>
          )}
        </div>
        <span className={css.hint}>{t('cloudSlotTemplateBoundaryHint')}</span>
      </div>
    )
  })() : null

  if (
    direct &&
    summary &&
    summary.directPublishEnabled &&
    summary.candidate?.id === profileId &&
    summary.candidate.revision === revision
  ) {
    return <>
      {orgSummaryCard}
      <div className={css.section}>
        <CloudReleaseReviewForm
          key={`${profileId}:${String(revision)}`}
          employeeDetail
          candidates={[summary.candidate]}
          capabilities={summary.org.capabilities}
          orgStatus={summary.org}
          actions={direct.review}
          publishDirect={(...args) => direct.shared.publish(...args)}
          t={t}
        />
      </div>
    </>
  }

  return (
    <>
      {orgSummaryCard}
      <CloudPublishEntityEntry
        sourceKind="employee"
        sourceId={profileId}
        sourceName={profileName}
        getOrgStatus={getOrgStatus}
        listRequests={listRequests}
        saveDraft={saveDraft}
        onDraftSaved={onDraftSaved}
        t={t}
      />
    </>
  )
}

/**
 * Slot contribution rendered in a standing team header (`assistants.team.header.actions`).
 *
 * @param props - Standing team identity from slot owner, injected desktop-im operations, and locale.
 * @returns Cloud publish entry button and live status badge for supported standing teams, or null.
 */
export function StandingTeamCloudPublishSlot({
  teamId,
  teamName,
  templateId,
  getOrgStatus,
  listRequests,
  saveDraft,
  onDraftSaved,
  t,
}: PropsRuntime<'assistants.team.header.actions'> & PropsLocale<typeof NS> & CloudEntitySlotInjected) {
  if (templateId !== undefined && !SUPPORTED_STANDING_TEMPLATES.has(templateId)) {
    return null
  }
  return (
    <CloudPublishEntityEntry
      sourceKind="standing_team"
      sourceId={teamId}
      sourceName={teamName}
      getOrgStatus={getOrgStatus}
      listRequests={listRequests}
      saveDraft={saveDraft}
      onDraftSaved={onDraftSaved}
      t={t}
    />
  )
}

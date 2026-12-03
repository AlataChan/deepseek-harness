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
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  CloudOrgConnectionSummary,
  CloudPublishDraft,
  CloudPublicationInboxResult,
} from '../cloud-publish-schema.ts'
import type { ImLocaleKey, NS } from './locales.ts'
import css from './ImSettings.module.css'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'assistants.detail.actions': {
      kind: 'list'
      scope: 'root'
      owner: {
        readonly profileId: string
        readonly profileName: string
        readonly revision: number
      }
    }
    'assistants.team.header.actions': {
      kind: 'list'
      scope: 'root'
      owner: {
        readonly teamId: string
        readonly teamName: string
        readonly revision: number
        readonly templateId?: string | undefined
        readonly sharedWorkspaceId?: string | undefined
      }
    }
  }
}

/** Host operations injected into the cross-plugin cloud publish entry buttons. */
export interface CloudEntitySlotInjected {
  readonly getOrgStatus: (signal?: AbortSignal) => Promise<CloudOrgConnectionSummary>
  readonly listRequests: () => Promise<CloudPublicationInboxResult>
  readonly saveDraft: (draft: CloudPublishDraft) => Promise<CloudOrgConnectionSummary>
  readonly onDraftSaved?: (() => void) | undefined
}

const SUPPORTED_STANDING_TEMPLATES = new Set(['document', 'case', 'comms'])

function openCloudSettingsBestEffort(): void {
  if (typeof document === 'undefined') return
  const buttons = Array.from(document.querySelectorAll('button'))
  const settingsBtn = buttons.find((btn) => {
    if (btn.dataset.testid === 'desktop-settings-open' || btn.classList.contains('dsh-settings-open')) return false
    if (btn.closest('[data-testid="desktop-settings-layer"]')) return false
    const label = `${btn.getAttribute('aria-label') ?? ''} ${btn.textContent ?? ''}`.trim()
    return /^(Settings|设置)$/.test(label)
  })
  if (settingsBtn) {
    settingsBtn.click()
    setTimeout(() => {
      const navButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'))
      const imNav = navButtons.find((btn) => {
        const text = (btn.textContent ?? '').trim()
        return /^(IM 接入|IM integrations)$/.test(text)
      })
      imNav?.click()
    }, 60)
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
    let active = true
    void (async () => {
      try {
        const status = await getOrgStatus(controller.signal)
        if (!active) return
        setOrgStatus(status)
        if (!status.connected) {
          setEntityStatus('none')
          return
        }
        const inbox = await listRequests()
        if (!active) return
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
      active = false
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
      openCloudSettingsBestEffort()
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
      <button
        type="button"
        disabled={saving}
        data-testid={testId}
        onClick={() => void handlePublishClick()}
      >
        {buttonLabel}
      </button>
      {draftSavedNotice && (
        <span className={css.hint} role="status" data-testid="cloud-slot-draft-saved">
          {t('cloudSlotDraftSaved')}
        </span>
      )}
      {errorMsg && <span className={css.hint} role="alert">{errorMsg}</span>}
    </div>
  )
}

/**
 * Slot contribution rendered inside the employee detail drawer (`assistants.detail.actions`).
 *
 * @param props - Employee identity from slot owner, injected desktop-im operations, and locale.
 * @returns Cloud publish entry button and live status badge for the selected employee.
 */
export function EmployeeCloudPublishSlot({
  profileId,
  profileName,
  getOrgStatus,
  listRequests,
  saveDraft,
  onDraftSaved,
  t,
}: PropsRuntime<'assistants.detail.actions'> & PropsLocale<typeof NS> & CloudEntitySlotInjected) {
  return (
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

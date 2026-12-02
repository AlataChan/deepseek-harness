/**
 * Portal modal dialog presenting Web Operation readiness, lazy first-use preparation
 * with cancellation/retry, and the two constrained task templates (Public Info
 * Collection and Prepare Application Draft Local).
 * @module @deepseek-ai/dsh-experimental-desktop-browser/client/BrowserOperationModal
 */

import { useEffect, useId, useState } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import {
  Button,
  IconCloseOutlineRegular,
  IconGlobeOutlineRegular,
  StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { DesktopBrowserStatus } from '../types.ts'
import { useBrowserSource, type BrowserSource } from './browser-source.ts'
import {
  buildTemplatePrompt,
  formatTransferProgress,
  NS,
  type DesktopBrowserKey,
} from './locales.ts'
import type { LaunchBrowserTaskResult } from './session-launch.ts'
import css from './BrowserOperationModal.module.css'

/** Inject props supplied by `registerUi` to `BrowserOperationModal`. */
export interface BrowserOperationModalInjected {
  readonly source: BrowserSource
  readonly onSubmitPrompt: (promptText: string) => Promise<LaunchBrowserTaskResult>
}

/** Combined props for {@link BrowserOperationModal}. */
export type BrowserOperationModalProps = BrowserOperationModalInjected & PropsLocale<typeof NS>

function statusBadgeKey(status: DesktopBrowserStatus | null): DesktopBrowserKey {
  switch (status?.stage) {
    case 'ready': return 'status.ready'
    case 'checking': return 'status.checking'
    case 'preparing': return 'status.preparing'
    case 'failed': return 'status.failed'
    case 'canceled': return 'status.canceled'
    case 'conflict': return 'status.conflict'
    case 'unsupported': return 'status.unsupported'
    default: return 'status.notReady'
  }
}

function statusDetailText(
  status: DesktopBrowserStatus | null,
  error: string | null,
  t: (key: DesktopBrowserKey, params?: Record<string, string>) => string,
): string {
  if (status === null) return t('status.detail.notReady')
  const platform = `${status.platform}-${status.arch}`
  switch (status.stage) {
    case 'unsupported':
      return t('status.detail.unsupported', { platform })
    case 'conflict':
      return status.conflictReason ?? t('status.detail.conflict')
    case 'checking':
      return t('status.detail.checking')
    case 'preparing':
      return status.downloadedBytes > 0
        ? t('status.detail.preparingBytes', {
          progress: formatTransferProgress(status.downloadedBytes, status.totalBytes),
        })
        : t('status.detail.preparing')
    case 'ready':
      return t('status.detail.ready', { platform })
    case 'failed':
      return t('status.detail.failed', { detail: error ?? status.message })
    case 'canceled':
      return t('status.detail.canceled')
    default:
      return t('status.detail.notReady')
  }
}

/**
 * Render the body-portaled Web Operation dialog when open.
 * @param props - Shared source controller, submission handler, and namespace translator.
 * @returns Portal dialog element, or null when closed.
 */
export function BrowserOperationModal({ source, onSubmitPrompt, t }: BrowserOperationModalProps) {
  const state = useBrowserSource(source, snap => snap)
  const [notice, setNotice] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const headingId = useId()
  const topicId = useId()
  const regionId = useId()
  const dateRangeId = useId()
  const urlsId = useId()
  const portalUrlId = useId()
  const projectNameId = useId()
  const materialsId = useId()

  useEffect(() => {
    if (!state.modalOpen) return undefined
    setNotice(null)
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        source.closeModal()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [source, state.modalOpen])

  if (!state.modalOpen || typeof document === 'undefined') return null

  const { status, error, draft } = state
  const unsupported = status?.stage === 'unsupported'
  const conflict = status?.stage === 'conflict'
  const blockedByPlatformOrConflict = unsupported || conflict
  const busyPreparing = status?.stage === 'checking' || status?.stage === 'preparing'
  const canPrepare = !blockedByPlatformOrConflict && status?.stage !== 'ready' && !busyPreparing

  const handleStart = async (): Promise<void> => {
    if (blockedByPlatformOrConflict) {
      setNotice(t(unsupported ? 'notice.unsupportedPlatform' : 'notice.providerConflict'))
      return
    }
    if (draft.template === 'public-collect') {
      if (draft.topic.trim() === '' && draft.urls.trim() === '') {
        setNotice(t('notice.topicRequired'))
        return
      }
    } else if (draft.projectName.trim() === '' && draft.portalUrl.trim() === '') {
      setNotice(t('notice.portalOrProjectRequired'))
      return
    }

    setNotice(null)
    setSubmitting(true)
    try {
      const prompt = buildTemplatePrompt(draft, t)
      const outcome = await onSubmitPrompt(prompt)
      if (!outcome.ok) {
        setNotice(t(outcome.reasonKey, outcome.detail === undefined ? undefined : { detail: outcome.detail }))
        return
      }
      source.resetDraft()
      source.closeModal()
    } finally {
      setSubmitting(false)
    }
  }

  return createPortal(
    <div
      className={css.backdrop}
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) source.closeModal()
      }}
    >
      <div
        className={css.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        data-desktop-browser-modal=""
        data-stage={status?.stage ?? 'not_ready'}
      >
        <div className={css.header}>
          <div className={css.titleGroup}>
            <div className={css.titleRow}>
              <IconGlobeOutlineRegular size={16} />
              <h2 id={headingId} className={css.title}>{t('modal.title')}</h2>
              <span
                className={clsx(
                  css.badge,
                  status?.stage === 'ready' && css.badgeReady,
                  (status?.stage === 'failed' || status?.stage === 'conflict') && css.badgeError,
                  (status?.stage === 'not_ready' || status?.stage === 'canceled' || status?.stage === 'unsupported') && css.badgeWarn,
                )}
                data-desktop-browser-stage={status?.stage ?? 'not_ready'}
              >
                {busyPreparing ? <StateDot state="ongoing" /> : null}
                <span>{t(statusBadgeKey(status))}</span>
              </span>
            </div>
            <p className={css.subtitle}>{t('modal.subtitle')}</p>
          </div>
          <button
            type="button"
            className={css.closeButton}
            aria-label={t('modal.close')}
            onClick={() => { source.closeModal() }}
          >
            <IconCloseOutlineRegular size={16} />
          </button>
        </div>

        <div className={css.content}>
          <div className={css.statusCard}>
            <div className={css.statusRow}>
              <p className={css.statusText}>{statusDetailText(status, error, t)}</p>
              {busyPreparing ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => { void source.cancelPrepare() }}
                >
                  {t('action.cancel')}
                </Button>
              ) : canPrepare ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => { void source.prepare() }}
                >
                  {t(status?.stage === 'failed' || status?.stage === 'canceled' ? 'action.retry' : 'action.prepare')}
                </Button>
              ) : null}
            </div>
          </div>

          <div className={css.tabs} role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={draft.template === 'public-collect'}
              className={clsx(css.tabButton, draft.template === 'public-collect' && css.tabButtonActive)}
              onClick={() => {
                setNotice(null)
                source.updateDraft({ template: 'public-collect' })
              }}
            >
              <div className={css.tabHeader}>
                <span className={css.tabTitle}>{t('template.publicCollect.title')}</span>
                <span className={css.tabBadge}>{t('template.publicCollect.badge')}</span>
              </div>
              <p className={css.tabDesc}>{t('template.publicCollect.desc')}</p>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={draft.template === 'local-draft'}
              className={clsx(css.tabButton, draft.template === 'local-draft' && css.tabButtonActive)}
              onClick={() => {
                setNotice(null)
                source.updateDraft({ template: 'local-draft' })
              }}
            >
              <div className={css.tabHeader}>
                <span className={css.tabTitle}>{t('template.localDraft.title')}</span>
                <span className={css.tabBadge}>{t('template.localDraft.badge')}</span>
              </div>
              <p className={css.tabDesc}>{t('template.localDraft.desc')}</p>
            </button>
          </div>

          <div className={css.form}>
            {draft.template === 'public-collect' ? (
              <>
                <div className={css.field}>
                  <label className={css.label} htmlFor={topicId}>{t('template.publicCollect.topicLabel')}</label>
                  <input
                    id={topicId}
                    className={css.input}
                    value={draft.topic}
                    placeholder={t('template.publicCollect.topicPlaceholder')}
                    disabled={blockedByPlatformOrConflict}
                    onChange={(event) => { source.updateDraft({ topic: event.target.value }) }}
                  />
                </div>
                <div className={css.fieldGrid}>
                  <div className={css.field}>
                    <label className={css.label} htmlFor={regionId}>{t('template.publicCollect.regionLabel')}</label>
                    <input
                      id={regionId}
                      className={css.input}
                      value={draft.region}
                      placeholder={t('template.publicCollect.regionPlaceholder')}
                      disabled={blockedByPlatformOrConflict}
                      onChange={(event) => { source.updateDraft({ region: event.target.value }) }}
                    />
                  </div>
                  <div className={css.field}>
                    <label className={css.label} htmlFor={dateRangeId}>{t('template.publicCollect.dateRangeLabel')}</label>
                    <input
                      id={dateRangeId}
                      className={css.input}
                      value={draft.dateRange}
                      placeholder={t('template.publicCollect.dateRangePlaceholder')}
                      disabled={blockedByPlatformOrConflict}
                      onChange={(event) => { source.updateDraft({ dateRange: event.target.value }) }}
                    />
                  </div>
                </div>
                <div className={css.field}>
                  <label className={css.label} htmlFor={urlsId}>{t('template.publicCollect.urlsLabel')}</label>
                  <textarea
                    id={urlsId}
                    className={css.textarea}
                    value={draft.urls}
                    placeholder={t('template.publicCollect.urlsPlaceholder')}
                    disabled={blockedByPlatformOrConflict}
                    onChange={(event) => { source.updateDraft({ urls: event.target.value }) }}
                  />
                </div>
                <p className={css.disclaimer}>{t('modal.localDisclaimer')}</p>
              </>
            ) : (
              <>
                <div className={css.field}>
                  <label className={css.label} htmlFor={projectNameId}>{t('template.localDraft.projectLabel')}</label>
                  <input
                    id={projectNameId}
                    className={css.input}
                    value={draft.projectName}
                    placeholder={t('template.localDraft.projectPlaceholder')}
                    disabled={blockedByPlatformOrConflict}
                    onChange={(event) => { source.updateDraft({ projectName: event.target.value }) }}
                  />
                </div>
                <div className={css.field}>
                  <label className={css.label} htmlFor={portalUrlId}>{t('template.localDraft.portalLabel')}</label>
                  <input
                    id={portalUrlId}
                    className={css.input}
                    value={draft.portalUrl}
                    placeholder={t('template.localDraft.portalPlaceholder')}
                    disabled={blockedByPlatformOrConflict}
                    onChange={(event) => { source.updateDraft({ portalUrl: event.target.value }) }}
                  />
                </div>
                <div className={css.field}>
                  <label className={css.label} htmlFor={materialsId}>{t('template.localDraft.materialsLabel')}</label>
                  <textarea
                    id={materialsId}
                    className={css.textarea}
                    value={draft.materials}
                    placeholder={t('template.localDraft.materialsPlaceholder')}
                    disabled={blockedByPlatformOrConflict}
                    onChange={(event) => { source.updateDraft({ materials: event.target.value }) }}
                  />
                </div>
                <p className={css.disclaimer}>{t('template.localDraft.boundary')}</p>
              </>
            )}
          </div>

          {notice === null ? null : <p className={css.notice} role="status">{notice}</p>}
        </div>

        <div className={css.footer}>
          <Button variant="ghost" size="sm" onClick={() => { source.closeModal() }}>
            {t('action.close')}
          </Button>
          <button
            type="button"
            className={css.primaryBtn}
            disabled={blockedByPlatformOrConflict || submitting}
            onClick={() => { void handleStart() }}
          >
            {t('action.start')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}

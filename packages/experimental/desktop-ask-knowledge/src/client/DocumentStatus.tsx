/**
 * Component for displaying document retention, searchability, and extraction progress.
 * @module @deepseek-ai/dsh-experimental-desktop-ask-knowledge/client/DocumentStatus
 */

import { useRef, useState } from 'react'
import type { AskKnowledgeKey } from './locales.ts'
import css from './DocumentStatus.module.css'

function cx(...parts: readonly (string | false | undefined)[]): string {
  return parts.filter((part): part is string => typeof part === 'string' && part.length > 0).join(' ')
}

/** State of one document in the library. */
export interface DocumentStatusItem {
  readonly libraryId?: string
  readonly planHash?: string
  readonly error?: string
  readonly id: string
  readonly filename: string
  readonly revisionId?: string
  readonly conversionStatus?: string
  readonly originalAvailable: boolean
  readonly textAvailable?: boolean
  readonly searchable: boolean
  readonly stage?: string
  readonly status: 'active' | 'completed' | 'failed' | 'paused' | 'queued' | 'retained' | 'cancelled'
  readonly totalChunks?: number
  readonly completedChunks?: number
  readonly tokensUsed?: number
  readonly usageKnown?: boolean
  readonly retryRequired?: boolean
  readonly chunksWithoutPages?: number
  readonly wikiReady?: boolean
  readonly estimatedTokens?: number
  readonly budgetApproved?: boolean
  readonly uncertainOutcome?: 'replay'
  readonly needsOcrPage?: number
}

/** Props for DocumentStatus. */
export interface DocumentStatusProps {
  readonly item: DocumentStatusItem
  readonly t: (key: AskKnowledgeKey) => string
  readonly onOpenOriginal?: ((item: DocumentStatusItem) => void | Promise<void>) | undefined
  readonly onViewText?: ((item: DocumentStatusItem) => void | Promise<void>) | undefined
  readonly onViewSources?: ((item: DocumentStatusItem) => void | Promise<void>) | undefined
  readonly onRetry?: ((item: DocumentStatusItem) => void | Promise<void>) | undefined
  readonly onResume?: ((item: DocumentStatusItem) => void | Promise<void>) | undefined
  readonly onCancel?: ((item: DocumentStatusItem) => void | Promise<void>) | undefined
  readonly onApproveBudget?: ((item: DocumentStatusItem) => void | Promise<void>) | undefined
  readonly onDelete?: ((item: DocumentStatusItem) => void | Promise<void>) | undefined
}

/**
 * Determine whether a document needs operator attention (approval, retry, pause, or uncertain reply).
 * @param item - document status item.
 * @returns true when the document requires attention.
 */
export function documentNeedsAttention(item: DocumentStatusItem): boolean {
  return item.status === 'failed'
    || item.status === 'paused'
    || item.stage === 'uncertain'
    || item.stage === 'awaiting_approval'
    || item.retryRequired === true
}

/**
 * Render one document card with clean status hierarchy and lifecycle controls.
 * @param props - document status item and callbacks.
 * @returns rendered document status card.
 */
export function DocumentStatus({
  item,
  t,
  onOpenOriginal,
  onViewText,
  onViewSources,
  onRetry,
  onResume,
  onCancel,
  onApproveBudget,
  onDelete,
}: DocumentStatusProps) {
  const pending = useRef(new Set<string>())
  const [pendingActions, setPendingActions] = useState<ReadonlySet<string>>(new Set())
  const [actionError, setActionError] = useState<string>()
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const paidBusy = ['approve', 'resume', 'retry', 'cancel', 'delete'].some(action => pendingActions.has(action))
  const runAction = (
    kind: string,
    action: ((target: DocumentStatusItem) => void | Promise<void>) | undefined,
    target = item,
  ) => {
    if (!action || pending.current.has(kind) ||
      (kind !== 'cancel' && ['approve', 'resume', 'retry'].includes(kind) &&
        ['approve', 'resume', 'retry', 'cancel'].some(value => pending.current.has(value)))) return
    pending.current.add(kind)
    setPendingActions(new Set(pending.current))
    setActionError(undefined)
    const finish = () => { pending.current.delete(kind); setPendingActions(new Set(pending.current)) }
    const failed = (error: unknown) => { setActionError(error instanceof Error ? error.message : t('error.docsFailed')) }
    try {
      const result = action(target)
      if (result === undefined) finish()
      else void result.catch(failed).finally(finish)
    } catch (error) { failed(error); finish() }
  }
  const isOriginalSaved = item.originalAvailable
  const showProgress = typeof item.totalChunks === 'number' && typeof item.completedChunks === 'number' && item.totalChunks > 0
  const progressPct = showProgress
    ? Math.min(100, Math.max(0, Math.round(((item.completedChunks ?? 0) / (item.totalChunks ?? 1)) * 100)))
    : 0
  const progressText = showProgress
    ? t('docs.searchableWithProgress')
      .replace('{completed}', String(item.completedChunks))
      .replace('{total}', String(item.totalChunks))
    : t('docs.textSearchable')

  const estimateText = t(item.budgetApproved ? 'docs.approvedEstimate' : 'docs.estimate')
    .replace('{tokens}', (item.estimatedTokens ?? 0).toLocaleString())
    .replace('{chunks}', String(item.totalChunks ?? 0))
  const ocrText = typeof item.needsOcrPage === 'number'
    ? t('docs.partialNeedsOcr').replace('{page}', String(item.needsOcrPage))
    : undefined

  const isFailed = item.status === 'failed'
  const isAttention = documentNeedsAttention(item)
  const isHealthy = item.status === 'completed' && item.wikiReady === true
  const isRunning = item.status === 'active' || item.status === 'queued'

  const dotClass = isFailed
    ? css.dotError
    : isAttention
      ? css.dotWarn
      : isRunning
        ? css.dotActive
        : isHealthy
          ? css.dotSuccess
          : css.dotNeutral

  return (
    <div
      className={cx(
        css.card,
        isFailed ? css.cardError : isAttention && css.cardAttention,
      )}
      data-testid={`doc-${item.id}`}
      aria-busy={pendingActions.size > 0}
    >
      <div className={css.header}>
        <div className={css.titleWrap}>
          <span className={cx(css.dot, dotClass)} aria-hidden />
          <span className={css.filename} title={item.filename}>{item.filename}</span>
        </div>
        <div className={css.primaryStatus}>
          {isRunning && (
            <span className={css.badgeActive}>
              {t(item.stage === 'conversion' ? 'docs.statusConverting' : 'docs.statusEnriching')}
            </span>
          )}
          {item.status === 'paused' && (
            <span className={css.badgeWarning}>
              {t(item.stage === 'awaiting_approval' ? 'docs.statusAwaitingApproval' : 'docs.statusPaused')}
            </span>
          )}
          {item.status === 'failed' && (
            <span className={css.badgeError}>{t('docs.statusFailed')}</span>
          )}
          {item.status === 'completed' && (
            <span className={item.wikiReady === true ? css.badgeSuccess : css.badgeWarning}>
              {t(item.wikiReady === true ? 'docs.statusCompleted' : 'docs.statusWikiIncomplete')}
            </span>
          )}
        </div>
      </div>

      <div className={css.badges}>
        {isOriginalSaved ? (
          <span className={css.metaChipOk}>{t('docs.originalSaved')}</span>
        ) : (
          <span className={css.badgeWarning}>{t('docs.originalUnavailable')}</span>
        )}

        {item.searchable && (
          <span className={css.metaChip}>{progressText}</span>
        )}

        {['partial', 'needs_ocr', 'unknown'].includes(item.conversionStatus ?? '') && (
          <span className={css.badgeWarning}>{t('docs.partialConversion')}</span>
        )}

        {ocrText !== undefined && (
          <span className={css.badgeWarning}>{ocrText}</span>
        )}
      </div>

      {isRunning && showProgress && (
        <div className={css.progressTrack} aria-hidden>
          <div className={css.progressFill} style={{ width: `${String(progressPct)}%` }} />
        </div>
      )}

      {(item.estimatedTokens !== undefined && item.estimatedTokens > 0)
        || item.tokensUsed !== undefined
        || (item.chunksWithoutPages ?? 0) > 0
        || item.retryRequired
        || item.stage === 'uncertain'
        || Boolean(item.error)
        || Boolean(actionError && actionError !== item.error)
        || item.status === 'cancelled'
        ? (
          <div className={css.notes}>
            {item.estimatedTokens !== undefined && item.estimatedTokens > 0 && (
              <p className={css.note}>{estimateText}</p>
            )}
            {item.tokensUsed !== undefined && (
              <p className={css.note}>
                {t(item.usageKnown === false ? 'docs.usagePartial' : 'docs.usage')
                  .replace('{tokens}', item.tokensUsed.toLocaleString())}
              </p>
            )}
            {(item.chunksWithoutPages ?? 0) > 0 && (
              <p className={css.note}>
                {t('docs.chunksWithoutPages').replace('{chunks}', String(item.chunksWithoutPages))}
              </p>
            )}
            {item.retryRequired && <p className={css.noteWarn}>{t('docs.retryRequired')}</p>}
            {item.stage === 'uncertain' && (
              <p className={css.noteAlert} role="alert">{t('docs.uncertainWarning')}</p>
            )}
            {item.error && <p className={css.noteAlert} role="alert">{item.error}</p>}
            {actionError && actionError !== item.error && (
              <p className={css.noteAlert} role="alert">{actionError}</p>
            )}
            {item.status === 'cancelled' && <p className={css.note}>{t('docs.statusCancelled')}</p>}
          </div>
        )
        : null}

      <div className={css.actions}>
        {isOriginalSaved && onOpenOriginal !== undefined && (
          <button
            type="button"
            className={css.button}
            disabled={pendingActions.has('original')}
            onClick={() => { runAction('original', onOpenOriginal) }}
          >
            {t('docs.openOriginal')}
          </button>
        )}

        {(item.textAvailable ?? item.searchable) && onViewText !== undefined && (
          <button
            type="button"
            className={css.button}
            disabled={pendingActions.has('text')}
            onClick={() => { runAction('text', onViewText) }}
          >
            {t('docs.viewExtracted')}
          </button>
        )}

        {onViewSources !== undefined && (
          <button
            type="button"
            className={css.button}
            disabled={pendingActions.has('sources')}
            onClick={() => { runAction('sources', onViewSources) }}
          >
            {t('docs.viewSources')}
          </button>
        )}

        {(item.status === 'failed' || (item.status === 'paused' && item.stage !== 'uncertain' && !!item.error)) && onRetry !== undefined && (
          <button
            type="button"
            className={css.buttonAccent}
            disabled={paidBusy}
            onClick={() => { runAction('retry', onRetry) }}
          >
            {t('docs.retryStage')}
          </button>
        )}

        {item.status === 'paused' && !item.retryRequired && item.stage !== 'uncertain' && item.budgetApproved && onResume !== undefined && (
          <button
            type="button"
            className={css.buttonAccent}
            disabled={paidBusy}
            onClick={() => { runAction('resume', onResume) }}
          >
            {t('docs.resumeExtraction')}
          </button>
        )}

        {item.stage === 'uncertain' && item.planHash && onResume !== undefined && (
          <button
            type="button"
            className={css.buttonPrimary}
            disabled={paidBusy}
            onClick={() => { runAction('resume', onResume, { ...item, uncertainOutcome: 'replay' }) }}
          >
            {t('docs.replayUncertain')}
          </button>
        )}

        {(item.status === 'active' || item.status === 'queued' || item.status === 'paused') && onCancel !== undefined && (
          <button
            type="button"
            className={css.buttonDanger}
            disabled={pendingActions.has('cancel')}
            onClick={() => { runAction('cancel', onCancel) }}
          >
            {t('docs.cancelProcessing')}
          </button>
        )}

        {(item.estimatedTokens ?? 0) > 0 && item.planHash !== undefined && item.stage !== 'uncertain' && item.status === 'paused' && item.stage === 'awaiting_approval' && !item.budgetApproved && onApproveBudget !== undefined && (
          <button
            type="button"
            className={css.buttonPrimary}
            disabled={paidBusy}
            onClick={() => { runAction('approve', onApproveBudget) }}
          >
            {t('docs.approveBudget')}
          </button>
        )}

        {onDelete !== undefined && (confirmingDelete
          ? (
            <>
              <button
                type="button"
                className={css.buttonDanger}
                disabled={pendingActions.has('delete')}
                onClick={() => {
                  runAction('delete', async (target) => {
                    try {
                      await onDelete(target)
                    } finally {
                      setConfirmingDelete(false)
                    }
                  })
                }}
              >
                {t('docs.confirmDeleteDocument')}
              </button>
              <button
                type="button"
                className={css.button}
                disabled={pendingActions.has('delete')}
                onClick={() => { setConfirmingDelete(false) }}
              >
                {t('docs.cancelDeleteDocument')}
              </button>
            </>
          )
          : (
            <button
              type="button"
              className={css.buttonDanger}
              disabled={pendingActions.has('delete')}
              onClick={() => { setConfirmingDelete(true) }}
            >
              {t('docs.deleteDocument')}
            </button>
          ))}
      </div>
    </div>
  )
}

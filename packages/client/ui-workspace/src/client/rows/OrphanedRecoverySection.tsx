/** Standalone orphaned unresolved Recovery list rendered inside the local history sidebar. */

import { useEffect, useRef, useState } from 'react'
import type {
  SessionReadRecoveryActionsRequest,
  SessionReadRecoveryActionsValue,
  SessionRecoveryActionItem,
  SessionRunRecoveryCheckRequest,
  SessionRunRecoveryCheckValue,
} from '@deepseek-ai/dsh-api-session-controller/types'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import css from './WorkspaceBrowser.module.css'

/** Props for the standalone orphaned Recovery section inside WorkspaceBrowser. */
export interface OrphanedRecoverySectionProps {
  readonly refreshKey: string
  readonly readRecoveryActions: (
    request: SessionReadRecoveryActionsRequest,
    signal?: AbortSignal,
  ) => Promise<RemoteResult<SessionReadRecoveryActionsValue>>
  readonly runRecoveryCheck?: ((
    request: SessionRunRecoveryCheckRequest,
    signal?: AbortSignal,
  ) => Promise<RemoteResult<SessionRunRecoveryCheckValue>>) | undefined
  readonly t: TranslateNS<'workspace'>
}

function localizedCheckResult(
  result: SessionRunRecoveryCheckValue,
  t: TranslateNS<'workspace'>,
): string {
  switch (result.status) {
    case 'checked':
      return result.empty ? t('recovery.result.empty') : t('recovery.result.filled')
    case 'manual-inspection':
      return t('recovery.result.manualInspection')
    case 'cancelled':
      return t('recovery.result.cancelled')
    case 'unavailable':
      return t('recovery.result.unavailable')
    /* v8 ignore next 2 -- closed SessionRunRecoveryCheckValue union */
    default: return assertNever(result)
  }
}

function recoveryActionKey(action: Pick<SessionRecoveryActionItem, 'sessionId' | 'actionId'>): string {
  return `${action.sessionId}:${action.actionId}`
}

/**
 * Render standalone unresolved local assistance records whose session logs are absent.
 * Never fabricates a transcript and renders nothing when unavailable or empty.
 * @param props - invalidation refresh key, non-activating Recovery remotes, and workspace locale translator.
 * @returns compact localized Recovery section, or null when unavailable or empty.
 */
export function OrphanedRecoverySection({
  refreshKey, readRecoveryActions, runRecoveryCheck, t,
}: OrphanedRecoverySectionProps) {
  const [actions, setActions] = useState<readonly SessionRecoveryActionItem[]>([])
  const [checkingKey, setCheckingKey] = useState<string | null>(null)
  const [results, setResults] = useState<Readonly<Record<string, SessionRunRecoveryCheckValue>>>({})
  const checkAbort = useRef<AbortController | null>(null)
  const checkingKeyRef = useRef<string | null>(null)

  useEffect(() => () => {
    checkAbort.current?.abort()
    checkAbort.current = null
    checkingKeyRef.current = null
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    const applyRefreshed = (nextActions: readonly SessionRecoveryActionItem[]): void => {
      setActions(nextActions)
      const eligibleKeys = new Set(
        nextActions.filter(item => item.recoveryEligible).map(item => recoveryActionKey(item)),
      )
      setResults((current) => {
        const next: Record<string, SessionRunRecoveryCheckValue> = {}
        for (const [key, value] of Object.entries(current)) {
          if (eligibleKeys.has(key)) next[key] = value
        }
        return next
      })
      if (checkingKeyRef.current !== null && !eligibleKeys.has(checkingKeyRef.current)) {
        checkAbort.current?.abort()
        checkAbort.current = null
        checkingKeyRef.current = null
        setCheckingKey(null)
      }
    }
    void readRecoveryActions({ kind: 'orphaned' }, controller.signal).then(
      (response) => {
        if (controller.signal.aborted) return
        if (!response.ok || response.value.status !== 'ok') {
          applyRefreshed([])
          return
        }
        applyRefreshed(response.value.actions.filter(item => item.outcome === 'unresolved'))
      },
      () => {
        if (!controller.signal.aborted) applyRefreshed([])
      },
    )
    return () => {
      controller.abort()
    }
  }, [readRecoveryActions, refreshKey])

  if (actions.length === 0) return null

  const triggerCheck = (
    action: SessionRecoveryActionItem,
    check: NonNullable<OrphanedRecoverySectionProps['runRecoveryCheck']>,
  ): void => {
    const key = recoveryActionKey(action)
    checkAbort.current?.abort()
    const controller = new AbortController()
    checkAbort.current = controller
    checkingKeyRef.current = key
    setCheckingKey(key)
    void check({ sessionId: action.sessionId, actionId: action.actionId }, controller.signal).then(
      (response) => {
        if (checkAbort.current !== controller) return
        checkAbort.current = null
        checkingKeyRef.current = null
        setCheckingKey(null)
        const outcome: SessionRunRecoveryCheckValue = response.ok
          ? response.value
          : { status: 'unavailable' }
        setResults(current => ({ ...current, [key]: outcome }))
      },
      () => {
        if (checkAbort.current !== controller) return
        checkAbort.current = null
        checkingKeyRef.current = null
        setCheckingKey(null)
        setResults(current => ({ ...current, [key]: { status: 'unavailable' } }))
      },
    )
  }

  return (
    <section className={css.orphanedRecovery} aria-label={t('recovery.orphaned.title')} data-orphaned-recovery="">
      <div className={css.orphanedRecoveryTitle}>{t('recovery.orphaned.title')}</div>
      <div className={css.orphanedRecoveryHint}>{t('recovery.orphaned.hint')}</div>
      <div className={css.orphanedRecoveryList}>
        {actions.map((action) => {
          const key = recoveryActionKey(action)
          const busy = checkingKey === key
          const checkOutcome = results[key]
          return (
            <div key={key} className={css.orphanedRecoveryRow} data-orphaned-recovery-action={action.actionId}>
              <div className={css.orphanedRecoveryField}>{action.fieldLabel}</div>
              <div className={css.orphanedRecoveryOutcome}>{t('recovery.outcome.unresolved')}</div>
              {checkOutcome !== undefined && (
                <div className={css.orphanedRecoveryResult} role="status">
                  {localizedCheckResult(checkOutcome, t)}
                </div>
              )}
              {action.recoveryEligible && runRecoveryCheck !== undefined && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={checkingKey !== null}
                  onClick={() => { triggerCheck(action, runRecoveryCheck) }}
                >
                  {busy ? t('recovery.checking') : t('recovery.check')}
                </Button>
              )}
            </div>
          )
        })}
      </div>
    </section>
  )
}

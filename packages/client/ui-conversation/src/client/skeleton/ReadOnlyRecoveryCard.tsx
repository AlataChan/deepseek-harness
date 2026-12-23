/** Localized read-only session Recovery list gated strictly by Host eligibility. */

import { useEffect, useRef, useState } from 'react'
import type {
  SessionReadRecoveryActionsRequest,
  SessionReadRecoveryActionsValue,
  SessionRecoveryActionItem,
  SessionRecoveryActionOutcome,
  SessionRunRecoveryCheckRequest,
  SessionRunRecoveryCheckValue,
} from '@deepseek-ai/dsh-api-session-controller/types'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import css from './ConversationRoot.module.css'

/** Props for the session-scoped read-only Recovery action card. */
export interface ReadOnlyRecoveryCardProps {
  readonly sessionId: SessionId
  readonly refreshKey?: string | undefined
  readonly readRecoveryActions: (
    request: SessionReadRecoveryActionsRequest,
    signal?: AbortSignal,
  ) => Promise<RemoteResult<SessionReadRecoveryActionsValue>>
  readonly runRecoveryCheck?: ((
    request: SessionRunRecoveryCheckRequest,
    signal?: AbortSignal,
  ) => Promise<RemoteResult<SessionRunRecoveryCheckValue>>) | undefined
  readonly t: TranslateNS<'conversation'>
}

function localizedOutcome(
  outcome: SessionRecoveryActionOutcome,
  t: TranslateNS<'conversation'>,
): string {
  switch (outcome) {
    case 'verified': return t('recovery.outcome.verified')
    case 'verified-cancelled': return t('recovery.outcome.verifiedCancelled')
    case 'verified-unavailable': return t('recovery.outcome.verifiedUnavailable')
    case 'not-submitted': return t('recovery.outcome.notSubmitted')
    case 'requires-user-click': return t('recovery.outcome.requiresUserClick')
    case 'rejected': return t('recovery.outcome.rejected')
    case 'unresolved': return t('recovery.outcome.unresolved')
    /* v8 ignore next 2 -- closed SessionRecoveryActionOutcome union */
    default: return assertNever(outcome)
  }
}

function localizedCheckResult(
  result: SessionRunRecoveryCheckValue,
  t: TranslateNS<'conversation'>,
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

function sessionActionKey(sessionId: SessionId, actionId: string): string {
  return `${sessionId}:${actionId}`
}

/**
 * Render reconciled local assistance action outcomes for a read-only Session.
 * Renders nothing when the local assistance service is absent, unavailable, or empty.
 * @param props - target session id, optional invalidation refresh key, non-activating Recovery remotes, and locale translator.
 * @returns compact localized Recovery card, or null when unavailable or empty.
 */
export function ReadOnlyRecoveryCard({
  sessionId, refreshKey = '0', readRecoveryActions, runRecoveryCheck, t,
}: ReadOnlyRecoveryCardProps) {
  const [actions, setActions] = useState<readonly SessionRecoveryActionItem[]>([])
  const [checkingKey, setCheckingKey] = useState<string | null>(null)
  const [results, setResults] = useState<Readonly<Record<string, SessionRunRecoveryCheckValue>>>({})
  const checkAbort = useRef<AbortController | null>(null)
  const checkingKeyRef = useRef<string | null>(null)

  useEffect(() => {
    setActions([])
    setResults({})
    checkAbort.current?.abort()
    checkAbort.current = null
    checkingKeyRef.current = null
    setCheckingKey(null)
    return () => {
      checkAbort.current?.abort()
      checkAbort.current = null
      checkingKeyRef.current = null
    }
  }, [sessionId])

  useEffect(() => {
    const controller = new AbortController()
    const applyRefreshed = (nextActions: readonly SessionRecoveryActionItem[]): void => {
      setActions(nextActions)
      const eligibleKeys = new Set(
        nextActions
          .filter(item => item.outcome === 'unresolved' && item.recoveryEligible)
          .map(item => sessionActionKey(sessionId, item.actionId)),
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
    void readRecoveryActions({ kind: 'session', sessionId }, controller.signal).then(
      (response) => {
        if (controller.signal.aborted) return
        if (!response.ok || response.value.status !== 'ok') {
          applyRefreshed([])
          return
        }
        applyRefreshed(response.value.actions)
      },
      () => {
        if (!controller.signal.aborted) applyRefreshed([])
      },
    )
    return () => {
      controller.abort()
    }
  }, [sessionId, readRecoveryActions, refreshKey])

  if (actions.length === 0) return null

  const triggerCheck = (
    action: SessionRecoveryActionItem,
    check: NonNullable<ReadOnlyRecoveryCardProps['runRecoveryCheck']>,
  ): void => {
    const key = sessionActionKey(sessionId, action.actionId)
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
    <section className={css.recoveryCard} aria-label={t('recovery.heading')} data-readonly-recovery="">
      <div className={css.recoveryList}>
        {actions.map((action) => {
          const key = sessionActionKey(sessionId, action.actionId)
          const busy = checkingKey === key
          const checkOutcome = results[key]
          return (
            <div key={key} className={css.recoveryRow} data-recovery-action={action.actionId}>
              <div className={css.recoverySummary}>
                <span className={css.recoveryField}>{action.fieldLabel}</span>
                <span className={css.recoveryOutcome}>{localizedOutcome(action.outcome, t)}</span>
                {checkOutcome !== undefined && (
                  <span className={css.recoveryCheckResult} role="status">
                    {localizedCheckResult(checkOutcome, t)}
                  </span>
                )}
              </div>
              {action.outcome === 'unresolved' && action.recoveryEligible && runRecoveryCheck !== undefined && (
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

/**
 * Composer dock entry: the hung knowledge library, plus the documents picked
 * for this session. Renders as the standalone strip above the composer card;
 * offers changing or clearing the library binding.
 */

import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { useState } from 'react'
import { documentLabel } from './LibraryPicker.tsx'
import css from './AskKnowledgeDock.module.css'

/** One modern document marked as a focus hint for a bound Session. */
export interface SelectedKnowledgeDocument {
  readonly id: string
  readonly name: string
}

/** One focused-document entry stored per Session: modern item or legacy raw path. */
export type AskKnowledgeSelectionItem = string | SelectedKnowledgeDocument

/** Documents picked in one picker gesture, keyed by Session id. */
export type AskKnowledgeSelection = Record<string, readonly AskKnowledgeSelectionItem[] | undefined>

function selectionName(item: AskKnowledgeSelectionItem): string {
  return typeof item === 'string' ? documentLabel(item) : item.name
}

/** Actions and sources the dock needs. */
export interface AskKnowledgeDockInjected {
  /** Reopen the library picker to change the hung library. */
  openPicker: () => void
  /** Clear the library binding for the session that owns this dock. */
  detach: (sessionId: SessionId) => Promise<boolean>
  hooks: {
    /** Documents picked through the picker, keyed by Session id. */
    askKnowledgeSelection: SnapshotStore<AskKnowledgeSelection>
  }
}

/** Dock props: input-zone owner share, injected actions, and locale. */
export type AskKnowledgeDockProps =
  PropsRuntime<'conversation.input.dock'>
  & InjectFace<AskKnowledgeDockInjected>
  & PropsLocale<'desktop-ask-knowledge'>

/**
 * Render the knowledge dock while this Session has a hung library.
 * @param props - owner share, injected actions and selection source, locale.
 * @returns the dock strip, or null while unbound.
 */
export function AskKnowledgeDock({
  useProjection, useAskKnowledgeSelection, sessionId, openPicker, detach, t,
}: AskKnowledgeDockProps) {
  const binding = useProjection('askKnowledgeBinding')
  const picked = useAskKnowledgeSelection(next => next[String(sessionId)])
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  if (binding == null) return null
  const clearBinding = async () => {
    setPending(true)
    setFailed(false)
    try {
      setFailed(!await detach(sessionId))
    } catch {
      // Transport failures use the same feedback as a rejected detach.
      setFailed(true)
    } finally {
      setPending(false)
    }
  }
  const [first, ...rest] = picked ?? []
  const docs = first === undefined
    ? undefined
    : rest.length === 0
      ? t('dock.docsOne', { name: selectionName(first) })
      : t('dock.docsMany', { name: selectionName(first), count: rest.length })
  return (
    <div className={css.dock}>
      <div className={css.bar}>
        <span className={css.label}>{t('dock.title')}</span>
        <span className={css.name}>{binding.displayName}</span>
        {docs === undefined ? null : <span className={css.docs}>{docs}</span>}
        <button type="button" className={css.action} disabled={pending} onClick={() => {
          setFailed(false)
          openPicker()
        }}>
          {t('dock.change')}
        </button>
        <button type="button" className={css.action} disabled={pending} onClick={() => void clearBinding()}>
          {t('dock.detach')}
        </button>
      </div>
      {failed ? <div className={css.error} role="alert">{t('dock.detachFailed')}</div> : null}
    </div>
  )
}

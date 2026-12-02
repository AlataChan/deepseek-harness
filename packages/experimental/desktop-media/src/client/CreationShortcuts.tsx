/**
 * Hero capability entries for media creation: Make Video (`desktop-media.video`),
 * Video Workbench (`desktop-media.workbench`), Make Voiceover (`desktop-media.speech`),
 * and Clone Voice (`desktop-media.clone`). Each entry renders as either a pinned
 * Hero card or an overflow menu row; the clone dialog clips as a body portal sheet.
 */

import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { createPortal } from 'react-dom'
import {
  IconMicrophoneOutlineRegular,
  IconPlayOutlineRegular,
  IconSparkleRegular,
  MenuItemButton,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { MediaKey } from './locales.ts'
import { MINIMAX_API_KEY_NAME } from './MinimaxKeyCard.tsx'
import type { MediaCredentialsRemotes, MediaSessionRemotes } from './remotes.ts'
import {
  encodeMediaBytes, importedCloneDraft, isCloneAudioName, readCloneFile,
} from './VoicePicker.tsx'
import { setWorksOpen } from './works-state.ts'
import css from './CreationShortcuts.module.css'

/** Single creation action hosted by one `conversation.hero.capabilities.item` entry. */
export type MediaCreationAction = 'video' | 'workbench' | 'speech' | 'clone'

/** Actions the creation entries need from their registrant. */
export interface CreationShortcutsInjected {
  remotes?: MediaSessionRemotes | undefined
  credentials?: MediaCredentialsRemotes | undefined
  sessionId?: SessionId | undefined
  workspaceId?: string | undefined
  /** Open the unified main-window Video Workbench panel. */
  openWorkbench?: (() => void) | undefined
  /** Narrow this entry to one action; omitted renders all menu rows together. */
  action?: MediaCreationAction | undefined
}

/** Full props of the Hero media creation entries. */
export type CreationShortcutsProps =
  PropsRuntime<'conversation.hero.capabilities.item'>
  & InjectFace<CreationShortcutsInjected>
  & { t: (key: MediaKey) => string }

/**
 * Take the first file from a native picker event.
 * @param event - change or input from the file control.
 * @returns the chosen file, or undefined when the dialog closed empty.
 */
export function fileFromPicker(event: ChangeEvent<HTMLInputElement>): File | undefined {
  return event.target.files?.[0]
}

const ACTION_COPY: Record<MediaCreationAction, {
  readonly id: string
  readonly labelKey: MediaKey
  readonly hintKey: MediaKey
}> = {
  video: { id: 'desktop-media.video', labelKey: 'shortcut.video', hintKey: 'shortcut.videoHint' },
  workbench: { id: 'desktop-media.workbench', labelKey: 'shortcut.workbench', hintKey: 'shortcut.workbenchHint' },
  speech: { id: 'desktop-media.speech', labelKey: 'shortcut.speech', hintKey: 'shortcut.speechHint' },
  clone: { id: 'desktop-media.clone', labelKey: 'shortcut.clone', hintKey: 'shortcut.cloneHint' },
}

function actionIcon(action: MediaCreationAction, size: number) {
  switch (action) {
    case 'video': return <IconPlayOutlineRegular size={size} />
    case 'workbench': return <IconPlayOutlineRegular size={size} />
    case 'speech': return <IconMicrophoneOutlineRegular size={size} />
    case 'clone': return <IconSparkleRegular size={size} />
  }
}

/**
 * Render one creation action (or all legacy rows when `action` is omitted).
 * @param props - session input actions, remotes, presentation mode, menu close seat, and locale.
 * @returns the card/row entry and, for clone, its hidden picker and consent dialog.
 */
export function CreationShortcuts({
  inputActions, sessionId, remotes, credentials, workspaceId, openWorkbench, action,
  close: closeMenu, presentation = 'row', inert = false, onRequestWorkspace, t,
}: CreationShortcutsProps) {
  const [file, setFile] = useState<File | undefined>()
  const [authorized, setAuthorized] = useState(false)
  const [speakerIsUser, setSpeakerIsUser] = useState(true)
  const [error, setError] = useState<string | undefined>()
  const [notice, setNotice] = useState<string | undefined>()
  const [saving, setSaving] = useState(false)
  const [workbenchEnabled, setWorkbenchEnabled] = useState(true)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const hasWorkbenchCapability = remotes?.videoProject !== undefined || openWorkbench !== undefined
  const checkWorkbench = (action === undefined || action === 'workbench') && hasWorkbenchCapability
  useEffect(() => {
    if (!checkWorkbench || remotes === undefined) return
    let active = true
    void remotes.mediaRuntimeStatus().then((res) => {
      if (active && res.ok && res.value.workbenchEnabled === false) {
        setWorkbenchEnabled(false)
      }
    })
    return () => { active = false }
  }, [checkWorkbench, remotes])
  const blocked = async (): Promise<string | undefined> => {
    if (inputActions === undefined) return t('preflight.noSession')
    if (remotes === undefined) return t('preflight.unavailable')
    const runtime = await remotes.mediaRuntimeStatus()
    if (!runtime.ok || !runtime.value.ready) return t('works.runtimeMissing')
    if (credentials === undefined) return t('preflight.keyMissing')
    const described = await credentials.describe([MINIMAX_API_KEY_NAME])
    if (!described.ok || described.value[MINIMAX_API_KEY_NAME]?.configured !== true) {
      return t('preflight.keyMissing')
    }
    return undefined
  }
  const send = async (kind: 'video' | 'speech'): Promise<void> => {
    if (inert) {
      closeMenu()
      onRequestWorkspace?.()
      return
    }
    if (inputActions === undefined) {
      setNotice(t('preflight.noSession'))
      return
    }
    const reason = kind === 'speech' ? await blocked() : undefined
    if (reason !== undefined) {
      setNotice(reason)
      return
    }
    setNotice(undefined)
    const draft = kind === 'video'
      ? `/conversation-media-creation /octopus-shortform-story-gates ${t('prompt.video')}`
      : t('prompt.speech')
    inputActions.setDraft(draft)
    inputActions.submit()
    closeMenu()
  }
  const triggerClone = (): void => {
    if (inert) {
      closeMenu()
      onRequestWorkspace?.()
      return
    }
    fileInputRef.current?.click()
  }
  const choose = (event: ChangeEvent<HTMLInputElement>): void => {
    const next = fileFromPicker(event)
    event.target.value = ''
    if (next === undefined) return
    void blocked().then((reason) => {
      if (reason !== undefined) {
        setNotice(reason)
        return
      }
      setNotice(undefined)
      setFile(next)
      setAuthorized(false)
      setError(isCloneAudioName(next.name) ? undefined : t('voice.badFile'))
    })
  }
  const close = (): void => {
    setFile(undefined)
    setAuthorized(false)
    setError(undefined)
    setSaving(false)
  }
  const dismiss = (): void => {
    close()
    closeMenu()
  }
  const confirm = async (): Promise<void> => {
    if (file === undefined || !authorized || saving) return
    if (!isCloneAudioName(file.name)) {
      setError(t('voice.badFile'))
      return
    }
    if (sessionId === undefined || remotes === undefined || inputActions === undefined) {
      setError(t('voice.importFailed'))
      return
    }
    const actions = inputActions
    setSaving(true)
    let encoded: string
    try {
      encoded = encodeMediaBytes(await readCloneFile(file))
    } catch {
      setSaving(false)
      setError(t('voice.readFailed'))
      return
    }
    const result = await remotes.importMediaBytes({
      filename: file.name,
      bytes: encoded,
      sessionId,
      ...workspaceId === undefined ? {} : { workspaceId },
    })
    setSaving(false)
    if (!result.ok) {
      const message = result.error.message.trim()
      setError(message === '' ? t('voice.importFailed') : message)
      return
    }
    actions.setDraft(importedCloneDraft(
      t('voice.imported'),
      result.value.artifactId,
      file.name,
      t(speakerIsUser ? 'voice.speakerIsUser' : 'voice.speakerAuthorized'),
    ))
    actions.submit()
    dismiss()
  }

  const triggerWorkbench = (): void => {
    if (openWorkbench !== undefined) {
      openWorkbench()
    } else {
      setWorksOpen(true, 'project')
    }
    closeMenu()
  }

  const runAction = (kind: MediaCreationAction): void => {
    if (kind === 'workbench') triggerWorkbench()
    else if (kind === 'clone') triggerClone()
    else void send(kind)
  }

  const workbenchAvailable = workbenchEnabled && (remotes?.videoProject !== undefined || openWorkbench !== undefined)

  const renderEntry = (kind: MediaCreationAction) => {
    if (kind === 'workbench' && !workbenchAvailable) return null
    const meta = ACTION_COPY[kind]
    if (presentation === 'card') {
      return (
        <button
          key={kind}
          type="button"
          data-capability-card-button=""
          data-capability-id={meta.id}
          onClick={() => { runAction(kind) }}
        >
          <span data-capability-card-head="">
            {actionIcon(kind, 15)}
            <span data-capability-card-title="">{t(meta.labelKey)}</span>
          </span>
          <span data-capability-card-hint="">{t(meta.hintKey)}</span>
        </button>
      )
    }
    return (
      <MenuItemButton
        key={kind}
        icon={actionIcon(kind, 14)}
        onSelect={() => { runAction(kind) }}
      >
        {t(meta.labelKey)}
      </MenuItemButton>
    )
  }

  const actionsToRender: readonly MediaCreationAction[] =
    action === undefined ? ['video', 'workbench', 'speech', 'clone'] : [action]
  const includesClone = actionsToRender.includes('clone')

  return (
    <>
      {actionsToRender.map(renderEntry)}
      {notice === undefined ? null : <p className={css.notice} role="alert">{notice}</p>}
      {includesClone && (
        <input
          ref={fileInputRef}
          type="file"
          hidden
          aria-label={t('shortcut.clone')}
          onChange={choose}
          onInput={choose}
        />
      )}
      {includesClone && file !== undefined && typeof document !== 'undefined'
        ? createPortal(
          <div className={css.sheetOverlay} role="presentation">
            <section className={css.sheet} role="dialog" aria-label={t('shortcut.clone')}>
              <h2>{t('shortcut.clone')}</h2>
              <p>{file.name}</p>
              <label>
                <input
                  type="checkbox"
                  checked={authorized}
                  onChange={(event) => { setAuthorized(event.target.checked) }}
                />
                {t('voice.consent')}
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={speakerIsUser}
                  onChange={(event) => { setSpeakerIsUser(event.target.checked) }}
                />
                {t('voice.speakerIsUser')}
              </label>
              {error === undefined ? null : <p role="alert">{error}</p>}
              <div className={css.sheetActions}>
                <button type="button" onClick={dismiss}>{t('voice.cancel')}</button>
                <button type="button" disabled={saving} onClick={() => { void confirm() }}>
                  {t('voice.confirm')}
                </button>
              </div>
            </section>
          </div>,
          document.body,
        )
        : null}
    </>
  )
}

/**
 * Models-page footer for video and speech credentials.
 */

import { useEffect, useState, type FormEvent } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { NS } from './locales.ts'
import { ArkRouteFields } from './ArkRouteFields.tsx'
import type { ArkSettingsRemotes, MediaCredentialsRemotes } from './remotes.ts'
import css from './MinimaxKeyCard.module.css'

/** Credential reference the Host media transport resolves. */
export const MINIMAX_API_KEY_NAME = 'MINIMAX_API_KEY'

/** Ark credential reference used for Seedance video. */
export const ARK_API_KEY_NAME = 'ARK_API_KEY'

/** Actions injected by the browser plugin. */
export interface MinimaxKeyCardInjected {
  credentials?: MediaCredentialsRemotes | undefined
  provider?: 'minimax' | 'seedance'
  settings?: ArkSettingsRemotes
}

/** Full props of the MiniMax key card. */
export type MinimaxKeyCardProps = MinimaxKeyCardInjected & PropsLocale<typeof NS>

/**
 * Read the credentials namespace when the composition mounts it. Each Remote
 * namespace is a service of its own (`remote.credentials`), so an optional read
 * goes through the global store: the inject-gated property proxy rejects names
 * the caller did not declare.
 * @param ctx - client context.
 * @returns the remotes, or undefined when that namespace is absent.
 */
export function mediaCredentialsOf(ctx: ClientContext): MediaCredentialsRemotes | undefined {
  const credentials = ctx.get('remote.credentials') as MediaCredentialsRemotes | undefined
  if (credentials?.describe === undefined || credentials.set === undefined) return undefined
  return credentials
}

/**
 * Render one provider key field for conversation media.
 * @param props - credentials remotes and locale.
 * @returns the Models footer card.
 */
export function MinimaxKeyCard({ credentials, provider = 'minimax', settings, t }: MinimaxKeyCardProps) {
  const isArk = provider === 'seedance'
  const credentialName = isArk ? ARK_API_KEY_NAME : MINIMAX_API_KEY_NAME
  const name = `desktop-media-${provider}`
  const [draft, setDraft] = useState('')
  const [configured, setConfigured] = useState(false)
  const [writable, setWritable] = useState(true)
  const [error, setError] = useState<string | undefined>()
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (credentials === undefined) {
      setWritable(false)
      setError(t('settings.saveFailed'))
      return
    }
    let cancelled = false
    void credentials.describe([credentialName]).then((result) => {
      if (cancelled) return
      if (!result.ok) {
        setError(t('settings.saveFailed'))
        return
      }
      const info = result.value[credentialName]
      setConfigured(info?.configured ?? false)
      setWritable(info?.writable ?? true)
      setError(undefined)
    })
    return () => { cancelled = true }
  }, [credentialName, credentials, t])

  const onSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const value = draft.trim()
    if (value === '') {
      setError(t('settings.blank'))
      return
    }
    if (credentials === undefined || !writable || saving) return
    setSaving(true)
    void credentials.set(credentialName, value).then((result) => {
      setSaving(false)
      if (!result.ok) {
        const message = result.error.message.trim()
        setError(message === '' ? t('settings.saveFailed') : message)
        return
      }
      setDraft('')
      setConfigured(true)
      setError(undefined)
    })
  }

  return (
    <section className={css.card} aria-labelledby={`${name}-title`}>
      <h2 id={`${name}-title`} className={css.title}>{t(isArk ? 'settings.arkTitle' : 'settings.title')}</h2>
      <p className={css.description}>{t(isArk ? 'settings.arkDescription' : 'settings.description')}</p>
      <p className={css.status} data-configured={configured || undefined}>
        {configured ? t('settings.configured') : t('settings.missing')}
      </p>
      {!writable && <p className={css.locked}>{t('settings.locked')}</p>}
      <form className={css.form} onSubmit={onSubmit}>
        <label className={css.label} htmlFor={`${name}-key`}>{t('settings.apiKey')}</label>
        <input
          id={`${name}-key`}
          className={css.input}
          type="password"
          autoComplete="off"
          disabled={!writable}
          value={draft}
          onChange={(event) => { setDraft(event.target.value) }}
        />
        <p className={css.hint}>{t(isArk ? 'settings.arkHint' : 'settings.hint')}</p>
        <button type="submit" className={css.save} disabled={!writable || saving}>
          {t(isArk ? 'settings.arkKeySave' : 'settings.save')}
        </button>
      </form>
      {isArk && settings !== undefined && <ArkRouteFields settings={settings} t={t} />}
      {error !== undefined && <p className={css.error} role="alert">{error}</p>}
    </section>
  )
}

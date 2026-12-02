/** Settings form for the Ark API address and video model selection. */

import { useEffect, useState, type FormEvent } from 'react'
import type { SettingsNamespaceView } from '@deepseek-ai/dsh-api-remotes/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { SEEDANCE_BASE_URL, SEEDANCE_MODEL, SEEDANCE_TARGET_PATTERN, seedanceBaseUrl } from '../seedance-route.ts'
import { NS } from './locales.ts'
import type { ArkSettingsRemotes } from './remotes.ts'
import css from './MinimaxKeyCard.module.css'

const namespace = 'desktop-media'

function fromSettings(view: SettingsNamespaceView) {
  const config = view.value
  const fields = config && typeof config === 'object' && !Array.isArray(config) ? config : {}
  return {
    baseUrl: typeof fields.seedanceBaseUrl === 'string' ? fields.seedanceBaseUrl : SEEDANCE_BASE_URL,
    model: typeof fields.seedanceModel === 'string' ? fields.seedanceModel : SEEDANCE_MODEL,
    revision: view.revision,
  }
}

/**
 * Render and save Ark routing fields separately from the credential.
 * @param props - settings remote and localized labels.
 * @returns Ark routing form.
 */
export function ArkRouteFields({ settings, t }: PropsLocale<typeof NS> & { settings: ArkSettingsRemotes }) {
  const [form, setForm] = useState<ReturnType<typeof fromSettings>>()
  const [error, setError] = useState<string>()
  const [saved, setSaved] = useState(false)
  const [saving, setSaving] = useState(false)
  const [reload, setReload] = useState(0)

  useEffect(() => {
    let cancelled = false
    void settings.describe().then((result) => {
      if (cancelled) return
      const view = result.ok && result.value.namespaces.find(row => row.ns === namespace)
      if (!view || !result.ok || !result.value.writable) {
        setError(t('settings.arkRouteUnavailable'))
        return
      }
      setForm(fromSettings(view))
    })
    return () => { cancelled = true }
  }, [settings, t, reload])

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (!form || saving) return
    setSaved(false)
    const baseUrl = seedanceBaseUrl(form.baseUrl)
    const model = form.model.trim()
    if (baseUrl === undefined || !SEEDANCE_TARGET_PATTERN.test(model)) {
      setError(t(baseUrl === undefined ? 'settings.arkInvalidUrl' : 'settings.arkInvalidModel'))
      return
    }
    setError(undefined)
    setSaving(true)
    void settings.mutate(namespace, [
      { op: 'set', path: ['seedanceBaseUrl'], value: baseUrl },
      { op: 'set', path: ['seedanceModel'], value: model },
    ], form.revision).then((result) => {
      setSaving(false)
      if (!result.ok) {
        if (result.error.code === 'settings/conflict') {
          setReload(value => value + 1)
          setError(t('settings.arkRouteConflict'))
        } else {
          setError(t('settings.arkRouteSaveFailed'))
        }
        return
      }
      setForm(fromSettings(result.value))
      setSaved(true)
    })
  }

  return (
    <form className={css.form} onSubmit={submit}>
      <label className={css.label} htmlFor="desktop-media-ark-url">{t('settings.arkUrl')}</label>
      <input id="desktop-media-ark-url" className={css.input} type="url" disabled={!form || saving}
        value={form?.baseUrl ?? ''} onChange={(event) => {
          if (form) setForm({ ...form, baseUrl: event.target.value })
          setSaved(false)
        }} />
      <label className={css.label} htmlFor="desktop-media-ark-model">{t('settings.arkModel')}</label>
      <input id="desktop-media-ark-model" className={css.input} type="text" disabled={!form || saving}
        value={form?.model ?? ''} onChange={(event) => {
          if (form) setForm({ ...form, model: event.target.value })
          setSaved(false)
        }} />
      <p className={css.hint}>{t('settings.arkRouteHint')}</p>
      <button type="submit" className={css.save} disabled={!form || saving}>{t('settings.arkRouteSave')}</button>
      {saved && <p className={css.status} role="status">{t('settings.arkRouteSaved')}</p>}
      {error !== undefined && <p className={css.error} role="alert">{error}</p>}
    </form>
  )
}

/** Desktop settings section with independently managed channel forms. */
import { useEffect, useId, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { ConnectionConfig, ImChannel, ImSnapshot } from '../schema.ts'
import type { ImLocaleKey } from './locales.ts'
import css from './ImSettings.module.css'

/** Browser-safe configuration operations injected by the Client plugin. */
export interface ImSettingsActions {
  pickDirectory(this: void): Promise<string | null>
  list(this: void, signal?: AbortSignal): Promise<ImSnapshot[]>
  providers(this: void, signal?: AbortSignal): Promise<string[]>
  models(this: void, provider: string, signal?: AbortSignal): Promise<string[]>
  save(this: void, channel: ImChannel, config: ConnectionConfig, secret: string): Promise<ImSnapshot>
  test(this: void, channel: ImChannel): Promise<ImSnapshot>
  setEnabled(this: void, channel: ImChannel, enabled: boolean): Promise<ImSnapshot>
}
/** Section injection, separate from locale/runtime props. */
export interface ImSettingsInjected { actions: ImSettingsActions }
type Translation = (key: ImLocaleKey) => string
const failureKeys = { startup: 'failureStartup', delivery: 'failureDelivery', storage: 'failureStorage', shutdown: 'failureShutdown' } as const
const blank: ConnectionConfig = { appId: '', tenantId: '', chatId: '', senderId: '', cwd: '', provider: '', model: '' }

/**
 * Render the platform setup and connection controls.
 * @param props - Registered settings actions and locale.
 * @returns Two accessible channel forms.
 */
export function ImSettings({ actions, t }: ImSettingsInjected & PropsLocale<'desktop-im'>) {
  const [rows, setRows] = useState<ImSnapshot[]>()
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    const lifetime = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async () => {
      try {
        const result = await actions.list(lifetime.signal)
        if (!lifetime.signal.aborted) { setRows(result); setFailed(false) }
      } catch (_error) { if (!lifetime.signal.aborted) setFailed(true) }
      if (!lifetime.signal.aborted) timer = setTimeout(() => { void refresh() }, 3000)
    }
    void refresh()
    return () => { lifetime.abort(); clearTimeout(timer) }
  }, [actions, retry])
  return <section className={css.section}>
    <h2>{t('title')}</h2><p>{t('intro')}</p>
    {failed && <div role="alert">{t('failed')} <button onClick={() =>{  setRetry(value => value + 1) }}>{t('retry')}</button></div>}
    {!rows && !failed && <div role="status" aria-label={t('loading')} className={css.spinner} />}
    {rows?.map(row => <ChannelCard key={row.channel} row={row} actions={actions} t={t}
      onChange={(updated) => {
        setRows(previous => previous?.map(item => item.channel === updated.channel ? updated : item))
      }} />)}
  </section>
}

function ChannelCard({ row, actions, t, onChange }: {
  row: ImSnapshot
  actions: ImSettingsActions
  t: Translation
  onChange(this: void, row: ImSnapshot): void
}) {
  const id = useId()
  const [draft, setDraft] = useState<ConnectionConfig>(() => row.config ?? { ...blank })
  const [secret, setSecret] = useState('')
  const [providers, setProviders] = useState<string[]>([])
  const [models, setModels] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const dirty = secret !== '' || JSON.stringify(draft) !== JSON.stringify(row.config ?? blank)
  useEffect(() => {
    const lifetime = new AbortController()
    void actions.providers(lifetime.signal)
      .then((value) => { if (!lifetime.signal.aborted) setProviders(value) })
      .catch(() => { if (!lifetime.signal.aborted) setError(true) })
    return () =>{  lifetime.abort() }
  }, [actions])
  useEffect(() => {
    const lifetime = new AbortController()
    setModels([])
    if (draft.provider) {
      void actions.models(draft.provider, lifetime.signal)
        .then((value) => { if (!lifetime.signal.aborted) setModels(value) })
        .catch(() => { /* Providers may support explicit IDs without a catalog. */ })
    }
    return () =>{  lifetime.abort() }
  }, [actions, draft.provider])
  const run = async (operation: () => Promise<ImSnapshot>, success: ImLocaleKey) => {
    setBusy(true); setError(false)
    try { const updated = await operation(); onChange(updated); if (success === 'saved') { setSecret(''); setDraft(updated.config ?? { ...blank }) } }
    catch (_error) { setError(true) }
    finally { setBusy(false) }
  }
  const chooseWorkspace = async () => {
    setBusy(true); setError(false)
    try {
      const path = await actions.pickDirectory()
      if (path !== null) setDraft(previous => ({ ...previous, cwd: path }))
    } catch (_error) { setError(true) }
    finally { setBusy(false) }
  }
  const isFeishu = row.channel === 'feishu'
  const textFields: readonly {
    readonly field: 'appId' | 'tenantId' | 'chatId' | 'senderId' | 'cwd'
    readonly key: ImLocaleKey
    readonly helpKey: ImLocaleKey
  }[] = [
    { field: 'appId', key: isFeishu ? 'appIdFeishu' : 'appIdDingtalk', helpKey: isFeishu ? 'appIdHelpFeishu' : 'appIdHelpDingtalk' },
    { field: 'tenantId', key: 'tenantId', helpKey: isFeishu ? 'tenantIdHelpFeishu' : 'tenantIdHelpDingtalk' },
    { field: 'chatId', key: 'chatId', helpKey: isFeishu ? 'chatIdHelpFeishu' : 'chatIdHelpDingtalk' },
    { field: 'senderId', key: 'senderId', helpKey: isFeishu ? 'senderIdHelpFeishu' : 'senderIdHelpDingtalk' },
    { field: 'cwd', key: 'cwd', helpKey: 'cwdHelp' },
  ]
  const secretKey: ImLocaleKey = isFeishu ? 'secretFeishu' : 'secretDingtalk'
  const secretHelpKey: ImLocaleKey = row.secretConfigured
    ? (isFeishu ? 'secretSavedHelpFeishu' : 'secretSavedHelpDingtalk')
    : (isFeishu ? 'secretHelpFeishu' : 'secretHelpDingtalk')
  return <article className={css.card}>
    <header><h3>{t(row.channel)}</h3><span role="status" data-phase={row.phase}>{t(row.phase)}</span></header>
    <p>{t(isFeishu ? 'setupFeishu' : 'setupDingtalk')}</p>
    <p>{t('permissions')}</p>
    <form onSubmit={(event) => { event.preventDefault(); void run(() => actions.save(row.channel, draft, secret), 'saved') }}>
      <fieldset disabled={busy} className={css.fields}>
        {textFields.map(({ field, key, helpKey }) => (
          <div key={field} className={css.field}>
            <label htmlFor={`${id}-${field}`}>{t(key)}</label>
            <input
              id={`${id}-${field}`}
              aria-describedby={`${id}-${field}-help`}
              required
              value={draft[field]}
              onChange={(event) => { setDraft({ ...draft, [field]: event.target.value }) }}
            />
            <small id={`${id}-${field}-help`} className={css.hint}>{t(helpKey)}</small>
          </div>
        ))}
        <div className={css.field}>
          <label htmlFor={`${id}-secret`}>{t(secretKey)}</label>
          <input
            id={`${id}-secret`}
            aria-describedby={`${id}-secret-help`}
            type="password"
            autoComplete="new-password"
            required={!row.secretConfigured}
            value={secret}
            placeholder={row.secretConfigured ? t('secretSaved') : ''}
            onChange={(event) => { setSecret(event.target.value) }}
          />
          <small id={`${id}-secret-help`} className={css.hint}>{t(secretHelpKey)}</small>
        </div>
        <div className={css.field}>
          <label htmlFor={`${id}-provider`}>{t('provider')}</label>
          <select
            id={`${id}-provider`}
            aria-describedby={`${id}-provider-help`}
            required
            value={draft.provider}
            onChange={(event) => { setDraft({ ...draft, provider: event.target.value, model: '' }) }}
          >
            <option value="">{t('choose')}</option>
            {providers.map(provider => <option key={provider} value={provider}>{provider}</option>)}
          </select>
          <small id={`${id}-provider-help`} className={css.hint}>{t('providerHelp')}</small>
        </div>
        <div className={css.field}>
          <label htmlFor={`${id}-model`}>{t('model')}</label>
          <input
            id={`${id}-model`}
            aria-describedby={`${id}-model-help`}
            list={`${id}-models`}
            required
            value={draft.model}
            onChange={(event) => { setDraft({ ...draft, model: event.target.value }) }}
          />
          <datalist id={`${id}-models`}>{models.map(model => <option key={model} value={model} />)}</datalist>
          <small id={`${id}-model-help`} className={css.hint}>{t('modelHelp')}</small>
        </div>
        <div className={css.actions}>
          <button type="button" onClick={() => { void chooseWorkspace() }}>{t('browse')}</button>
          <button type="submit" disabled={!dirty}>{t('save')}</button>
          <button
            type="button"
            aria-describedby={`${id}-test-help`}
            disabled={dirty || !row.config || row.enabled || row.phase === 'connected'}
            onClick={() => void run(() => actions.test(row.channel), 'tested')}
          >
            {t('test')}
          </button>
          <button type="button" disabled={(!row.enabled && dirty) || !row.config} onClick={() => void run(() => actions.setEnabled(row.channel, !row.enabled), row.enabled ? 'disabled' : 'enabled')}>{t(row.enabled ? 'disable' : 'enable')}</button>
        </div>
        <small id={`${id}-test-help`} className={`${css.full} ${css.hint}`}>{t('testNote')}</small>
      </fieldset>
    </form>
    <p>{t('approval')}</p>
    {(error || row.error) && <p role="alert">{t(row.error ? failureKeys[row.error] : 'failed')}</p>}
  </article>
}

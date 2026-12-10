/** Registered administrator controls for the resident's official DeepSeek model. */
import { useState } from 'react'
import type { ImLocaleKey } from './locales.ts'
import type { NativeAdminBrokerClient, RedactedAdminSessionClient, SavedLinuxConnection } from './native-broker.ts'
import css from './ImSettings.module.css'

type Translate = (key: ImLocaleKey) => string

function failureText(error: unknown, t: Translate): string {
  const code = error instanceof Error ? error.message : String(error)
  if (code.includes('ADMIN_CONFIRMATION_CANCELLED')) return t('cloudModelCancelled')
  if (code.includes('ADMIN_SESSION_REQUIRED')) return t('cloudModelSignIn')
  if (code.includes('provider_401') || code.includes('provider_403') || code.includes('missing_or_invalid_key')) return t('cloudModelInvalidKey')
  if (code.includes('provider_402') || code.includes('provider_429')) return t('cloudModelBilling')
  if (code.includes('unsupported_') || code.includes('configuration_conflict')) return t('cloudModelUnsupported')
  if (code.includes('restored_previous_configuration')) return t('cloudModelRestored')
  if (code.includes('recovery_required')) return t('cloudModelRecovery')
  return t('cloudModelFailed')
}

/**
 * Prompt native macOS for a key or test the Linux service's current credential.
 *
 * @param props - Authenticated organization, advertised model routes and native broker.
 * @returns Administrator model configuration controls.
 */
export function CloudModelSettings({ connection, routes, broker, ensureAdminSession, t, busy, run, onSuccess }: {
  connection: SavedLinuxConnection
  routes: readonly { provider: string; model: string }[]
  broker: NativeAdminBrokerClient
  ensureAdminSession?: (() => Promise<RedactedAdminSessionClient | null>) | undefined
  t: Translate
  busy: boolean
  run: (work: () => Promise<void>) => Promise<void>
  onSuccess: (notice: string) => void
}) {
  const models = routes.filter(r => r.provider === 'deepseek-official').map(r => r.model)
  const [selected, setSelected] = useState('')
  const model = models.includes(selected) ? selected : models[0]
  const execute = (action: 'configure' | 'test') => run(async () => {
    if (!model) throw new Error(t('cloudModelUnsupported'))
    if (ensureAdminSession) {
      const session = await ensureAdminSession()
      if (!session) throw new Error(t('cloudModelSignIn'))
    }
    try {
      await broker.cloudModel({ action, model, connection })
    } catch (error) {
      throw new Error(failureText(error, t))
    }
    onSuccess(t(action === 'configure' ? 'cloudModelSaved' : 'cloudModelTested'))
  })
  return <section className={css.manualSection} data-testid="cloud-model-settings">
    <h4>{t('cloudModelHeading')}</h4>
    {model ? <>
      <p>{t('cloudModelExplanation')}</p>
      {models.length > 1
        ? <label>{t('cloudModelRoute')} <select value={model} disabled={busy} onChange={(e) => { setSelected(e.target.value) }}>
          {models.map(id => <option key={id} value={id}>{id}</option>)}
        </select></label>
        : <p>{t('cloudModelRoute')} · {model}</p>}
      <div className={css.actions}>
        <button type="button" disabled={busy} onClick={() => void execute('configure')}>{t('cloudModelConfigure')}</button>
        <button type="button" disabled={busy} onClick={() => void execute('test')}>{t('cloudModelTest')}</button>
      </div>
    </> : <p>{t('cloudModelUnsupported')}</p>}
  </section>
}

/** Registered administrator controls for the Linux resident's independent public web search credential. */
import { useState } from 'react'
import type { CloudWebReadinessSnapshotClient } from '../cloud-publish-schema.ts'
import type { ImLocaleKey } from './locales.ts'
import type {
  CloudWebSearchStatusClient,
  NativeAdminBrokerClient,
  RedactedAdminSessionClient,
  SavedLinuxConnection,
} from './native-broker.ts'
import css from './ImSettings.module.css'

type Translate = (key: ImLocaleKey) => string

function failureText(error: unknown, t: Translate): string {
  const code = error instanceof Error ? error.message : String(error)
  if (code.includes('ADMIN_CONFIRMATION_CANCELLED')) return t('cloudModelCancelled')
  if (code.includes('ADMIN_SESSION_REQUIRED')) return t('cloudModelSignIn')
  if (code.includes('provider_401') || code.includes('provider_403') || code.includes('missing_or_invalid_key')) {
    return t('cloudWebSearchInvalidKey')
  }
  if (code.includes('provider_402') || code.includes('provider_429')) return t('cloudModelBilling')
  if (code.includes('unsupported_') || code.includes('configuration_conflict')) return t('cloudModelUnsupported')
  if (code.includes('restored_previous_configuration')) return t('cloudModelRestored')
  if (code.includes('recovery_required')) return t('cloudModelRecovery')
  return t('cloudWebSearchFailed')
}

/**
 * Display separate credential presence and last authenticated probe status for Linux public web search,
 * and let a verified administrator provision, rotate, or test the independent Search API key via native broker.
 *
 * @param props - Saved Linux connection, live readiness snapshot, native broker, and localized translation helper.
 * @returns Administrator public web search credential controls.
 */
export function CloudWebSearchSettings({
  connection,
  webReadiness,
  broker,
  ensureAdminSession,
  onReadinessUpdated,
  t,
  busy,
  run,
  onSuccess,
}: {
  connection: SavedLinuxConnection
  webReadiness?: CloudWebReadinessSnapshotClient | null | undefined
  broker: NativeAdminBrokerClient
  ensureAdminSession?: (() => Promise<RedactedAdminSessionClient | null>) | undefined
  onReadinessUpdated?: (() => Promise<void>) | undefined
  t: Translate
  busy: boolean
  run: (work: () => Promise<void>) => Promise<void>
  onSuccess: (notice: string) => void
}) {
  const [brokerReceipt, setBrokerReceipt] = useState<CloudWebSearchStatusClient | null>(null)
  const credentialPresent = brokerReceipt?.credentialPresent ?? webReadiness?.search.credentialPresent ?? false
  const lastProbe = brokerReceipt?.lastProbe ?? webReadiness?.search.lastProbe ?? null
  const fetchReady = webReadiness?.fetch.ready ?? false

  const execute = (action: 'configure' | 'rotate' | 'test') => run(async () => {
    if (ensureAdminSession) {
      const session = await ensureAdminSession()
      if (!session) throw new Error(t('cloudModelSignIn'))
    }
    let receipt: CloudWebSearchStatusClient
    try {
      receipt = await broker.cloudWebSearch({ action, connection })
    } catch (error) {
      throw new Error(failureText(error, t))
    }
    setBrokerReceipt(receipt)
    await onReadinessUpdated?.()
    onSuccess(t(
      action === 'configure'
        ? 'cloudWebSearchSaved'
        : action === 'rotate'
          ? 'cloudWebSearchRotated'
          : 'cloudWebSearchTested',
    ))
  })

  return (
    <section className={css.manualSection} data-testid="cloud-web-search-settings">
      <h4>{t('cloudWebSearchHeading')}</h4>
      <p>{t('cloudWebSearchExplanation')}</p>
      <div className={css.metaRow}>
        <span className={css.badge} data-testid="cloud-web-search-credential-status">
          {t(credentialPresent ? 'cloudWebSearchCredPresent' : 'cloudWebSearchCredMissing')}
        </span>
        <span className={css.badge} data-testid="cloud-web-fetch-readiness-status">
          {t(fetchReady ? 'cloudWebFetchReady' : 'cloudWebFetchUnavailable')}
        </span>
      </div>
      <p className={css.hint} data-testid="cloud-web-search-last-probe">
        {lastProbe === null
          ? t('cloudWebSearchLastProbeNone')
          : `${t(lastProbe.ok ? 'cloudWebSearchLastProbeOk' : 'cloudWebSearchLastProbeFailed')} ${lastProbe.code} (${lastProbe.checkedAt})`}
      </p>
      <div className={css.actions}>
        <button
          type="button"
          disabled={busy}
          data-testid="cloud-web-search-configure-btn"
          onClick={() => void execute('configure')}
        >
          {t('cloudWebSearchConfigure')}
        </button>
        {credentialPresent && (
          <button
            type="button"
            disabled={busy}
            data-testid="cloud-web-search-rotate-btn"
            onClick={() => void execute('rotate')}
          >
            {t('cloudWebSearchRotate')}
          </button>
        )}
        <button
          type="button"
          disabled={busy || !credentialPresent}
          data-testid="cloud-web-search-test-btn"
          onClick={() => void execute('test')}
        >
          {t('cloudWebSearchTest')}
        </button>
      </div>
    </section>
  )
}

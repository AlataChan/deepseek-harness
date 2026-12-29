/** Desktop settings section with independently managed channel forms and local guided pairing. */
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { renderSVG } from 'uqr'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  BeginFeishuQrInput,
  BeginPairingInput,
  ConfirmPairingInput,
  ConnectionConfig,
  FeishuDomain,
  ImChannel,
  ImPairingIdentity,
  ImSnapshot,
  RetryFeishuPendingInput,
} from '../schema.ts'
import type { ImLocaleKey } from './locales.ts'
import { ResidentPublishPanel, type ResidentCloudActions } from './ResidentPublishPanel.tsx'
import css from './ImSettings.module.css'

/** One-scan Feishu/Lark QR onboarding RPC operations injected by the Client plugin. */
export interface FeishuQrActions {
  begin(this: void, input: BeginFeishuQrInput): Promise<ImSnapshot>
  cancel(this: void, attemptId?: string): Promise<ImSnapshot>
  retryPending(this: void, input?: RetryFeishuPendingInput): Promise<ImSnapshot>
  discardPending(this: void): Promise<ImSnapshot>
}

/** Browser-safe configuration operations injected by the Client plugin. */
export interface ImSettingsActions {
  pickDirectory(this: void): Promise<string | null>
  list(this: void, signal?: AbortSignal): Promise<ImSnapshot[]>
  providers(this: void, signal?: AbortSignal): Promise<string[]>
  models(this: void, provider: string, signal?: AbortSignal): Promise<string[]>
  save(this: void, channel: ImChannel, config: ConnectionConfig, secret: string): Promise<ImSnapshot>
  test(this: void, channel: ImChannel): Promise<ImSnapshot>
  setEnabled(this: void, channel: ImChannel, enabled: boolean): Promise<ImSnapshot>
  beginPairing(this: void, channel: ImChannel, input: BeginPairingInput): Promise<ImSnapshot>
  cancelPairing(this: void, channel: ImChannel, attemptId?: string): Promise<ImSnapshot>
  confirmPairing(this: void, channel: ImChannel, input: ConfirmPairingInput): Promise<ImSnapshot>
  feishuQr?: FeishuQrActions | undefined
  participantRoomStatus?(this: void, signal?: AbortSignal): Promise<{ readonly configured: boolean }>
  cloud?: ResidentCloudActions | undefined
}
/** Browser-safe failure categories surfaced when loading IM settings fails. */
export type ImLoadFailure = 'ownership-busy' | 'bootstrap-failed' | 'timeout' | 'failed'

/** Typed error surfaced when a workspace directory fails the 0700 privacy preflight before QR creation. */
export class WorkspacePermissionsError extends Error {
  /**
   * @param cwd - Canonical workspace directory path.
   * @param modeOctal - Observed POSIX permission bits in octal string form.
   */
  constructor(readonly cwd: string, readonly modeOctal: string) {
    super('Workspace folder permissions must be owner-only (0700)')
    this.name = 'WorkspacePermissionsError'
  }
}

/** Safe typed error carrying a closed failure category from the Client RPC layer. */
export class DesktopImActionError extends Error {
  /**
   * @param reason - Redacted failure category mapped to localized copy.
   */
  constructor(readonly reason: ImLoadFailure) {
    super('Desktop IM operation failed')
  }
}

/** User-actionable Feishu/Lark QR onboarding refusals reported by structured Host error codes. */
export type FeishuQrFailure = 'provider-unconfigured' | 'pending-exists' | 'pairing-active' | 'network'

/** Localized toast and inline alert copy for each {@link FeishuQrFailure}. */
export const feishuQrFailureKeys: Readonly<Record<FeishuQrFailure, ImLocaleKey>> = {
  'provider-unconfigured': 'feishuQrErrorProviderUnconfigured',
  'pending-exists': 'feishuQrErrorPendingExists',
  'pairing-active': 'feishuQrErrorPairingActive',
  network: 'feishuQrErrorNetwork',
}

/** Typed Client error for a structured, user-actionable Feishu/Lark QR onboarding refusal. */
export class FeishuQrActionError extends Error {
  /**
   * @param reason - Closed refusal category mapped to localized copy.
   */
  constructor(readonly reason: FeishuQrFailure) {
    super('Feishu QR onboarding was refused')
    this.name = 'FeishuQrActionError'
  }
}

/** Section injection, separate from locale/runtime props. */
export interface ImSettingsInjected { actions: ImSettingsActions }
type Translation = (key: ImLocaleKey) => string
const failureKeys = { startup: 'failureStartup', delivery: 'failureDelivery', storage: 'failureStorage', shutdown: 'failureShutdown' } as const
const loadFailureKeys: Record<ImLoadFailure, ImLocaleKey> = {
  'ownership-busy': 'loadOwnershipBusy',
  'bootstrap-failed': 'loadBootstrapFailed',
  timeout: 'loadTimeout',
  failed: 'failed',
}
const blank: ConnectionConfig = { appId: '', tenantId: '', chatId: '', senderId: '', cwd: '', provider: '', model: '' }

function sameConfig(left: ConnectionConfig | null, right: ConnectionConfig | null): boolean {
  return JSON.stringify(left ?? blank) === JSON.stringify(right ?? blank)
}

/** Merge edited execution settings onto the saved binding so identity and region always come from `saved`. */
function withExecutionSettings(saved: ConnectionConfig, draft: ConnectionConfig): ConnectionConfig {
  return {
    appId: saved.appId,
    tenantId: saved.tenantId,
    chatId: saved.chatId,
    senderId: saved.senderId,
    cwd: draft.cwd.trim(),
    provider: draft.provider.trim(),
    model: draft.model.trim(),
    ...(saved.domain === 'lark' ? { domain: 'lark' as const } : {}),
  }
}

/**
 * Render the platform setup, default guided pairing flow, manual fallback, and connection controls.
 * @param props - Registered settings actions and locale.
 * @returns Two accessible channel forms.
 */
export function ImSettings({ actions, t }: ImSettingsInjected & PropsLocale<'desktop-im'>) {
  const [rows, setRows] = useState<ImSnapshot[]>()
  const [loadFailure, setLoadFailure] = useState<ImLoadFailure | null>(null)
  const [retry, setRetry] = useState(0)
  const [residentConfigured, setResidentConfigured] = useState(false)
  const listening = rows?.some(row => (
    row.pairing?.status === 'listening'
    || row.feishuQr?.status === 'polling'
    || row.feishuQr?.status === 'activating'
    || row.feishuQr?.status === 'awaiting_first_dm'
  )) === true
  const listeningRef = useRef(false)
  listeningRef.current = listening

  useEffect(() => {
    if (!actions.participantRoomStatus) return
    const lifetime = new AbortController()
    void actions.participantRoomStatus(lifetime.signal)
      .then((status) => { if (!lifetime.signal.aborted) setResidentConfigured(status.configured) })
      .catch(() => { /* Resident room status is optional in local-only compositions. */ })
    return () => { lifetime.abort() }
  }, [actions])

  useEffect(() => {
    const lifetime = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async () => {
      try {
        const result = await actions.list(lifetime.signal)
        if (!lifetime.signal.aborted) { setRows(result); setLoadFailure(null) }
      } catch (error) {
        if (!lifetime.signal.aborted) {
          setLoadFailure(error instanceof DesktopImActionError ? error.reason : 'failed')
        }
      }
      if (!lifetime.signal.aborted) {
        timer = setTimeout(() => { void refresh() }, listeningRef.current ? 1000 : 3000)
      }
    }
    void refresh()
    return () => { lifetime.abort(); clearTimeout(timer) }
  }, [actions, retry])

  // When pairing starts listening, trigger a shorter 1s poll cycle without immediately overwriting fresh local state.
  useEffect(() => {
    if (!listening) return
    const lifetime = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = () => {
      timer = setTimeout(async () => {
        try {
          const result = await actions.list(lifetime.signal)
          if (!lifetime.signal.aborted) { setRows(result); setLoadFailure(null) }
        } catch (_error) {
          // Main refresh loop reports persistent failures.
        }
        if (!lifetime.signal.aborted) poll()
      }, 1000)
    }
    poll()
    return () => { lifetime.abort(); clearTimeout(timer) }
  }, [actions, listening])

  return <section className={css.section}>
    <h2>{t('title')}</h2>
    <p>{t('intro')}</p>
    <div className={css.notice} role="note">
      <p>{t('residentNotice')}</p>
      {residentConfigured && <p role="status">{t('residentConfigured')}</p>}
    </div>
    {loadFailure !== null && (
      <div role="alert">
        {t(loadFailureKeys[loadFailure])}{' '}
        <button type="button" onClick={() => { setLoadFailure(null); setRetry(value => value + 1) }}>{t('retry')}</button>
      </div>
    )}
    {!rows && loadFailure === null && <div role="status" aria-label={t('loading')} className={css.spinner} />}
    {rows?.map(row => <ChannelCard key={row.channel} row={row} actions={actions} t={t}
      onChange={(updated) => {
        setRows(previous => previous?.map(item => item.channel === updated.channel ? updated : item))
      }} />)}
    {rows && actions.cloud && <ResidentPublishPanel actions={actions.cloud} localDingTalk={rows.find(row => row.channel === 'dingtalk')} t={t} />}
  </section>
}

function IdentitySummary({ identity, appKey, t }: {
  identity: ImPairingIdentity
  appKey: ImLocaleKey
  t: Translation
}) {
  return <dl className={css.bindingList}>
    <div><dt>{t(appKey)}</dt><dd>{identity.appId}</dd></div>
    <div><dt>{t('tenantId')}</dt><dd>{identity.tenantId}</dd></div>
    <div><dt>{t('chatId')}</dt><dd>{identity.chatId}</dd></div>
    <div><dt>{t('senderId')}</dt><dd>{identity.senderId}</dd></div>
  </dl>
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
  const [expectedChatId, setExpectedChatId] = useState('')
  const [providers, setProviders] = useState<string[]>([])
  const [models, setModels] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [errorKey, setErrorKey] = useState<ImLocaleKey | null>(null)
  const [copied, setCopied] = useState(false)
  const [repairing, setRepairing] = useState(false)
  const [manualOpen, setManualOpen] = useState(false)
  const [workspacePermFix, setWorkspacePermFix] = useState<{
    readonly modeOctal: string
    readonly action: 'begin' | 'repair' | 'retry'
  } | null>(null)

  const isFeishu = row.channel === 'feishu'
  const qrActions = isFeishu ? actions.feishuQr : undefined
  const qr = isFeishu ? row.feishuQr : undefined
  const qrActive = qr?.status === 'polling' || qr?.status === 'activating' || qr?.status === 'awaiting_first_dm'
  const qrHasPending = qr !== undefined && (
    qr.status === 'scope_missing'
    || qr.status === 'awaiting_first_dm'
    || (qr.status === 'failed' && qr.appId !== null)
  )
  const qrSvgDataUrl = useMemo(() => {
    if (!qr?.qrUrl) return null
    const svg = renderSVG(qr.qrUrl, { ecc: 'M', border: 2 })
    return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
  }, [qr?.qrUrl])

  const pairing = row.pairing
  const pairingListening = pairing?.status === 'listening'
  const activeCode = pairingListening ? pairing.code : null
  const matchedIdentity = pairing?.status === 'matched' ? pairing.detected : null
  const pairingMatched = matchedIdentity !== null
  const pairingShutdownFailed = pairing?.error === 'shutdown'
  const pairingBlocksRuntime = pairingListening || pairingShutdownFailed
  const guidedVisible = qrActions !== undefined
    ? (repairing || pairing !== undefined || manualOpen)
    : (row.config === null || repairing || pairing !== undefined)
  const guidedCollapsedInDetails = qrActions !== undefined && !guidedVisible && row.config === null

  const activeAttemptRef = useRef<string | undefined>(undefined)
  activeAttemptRef.current = pairing !== undefined && (pairingListening || pairingMatched) ? pairing.attemptId : undefined

  const cancelPairingRef = useRef(actions.cancelPairing)
  cancelPairingRef.current = actions.cancelPairing
  const channelRef = useRef(row.channel)
  channelRef.current = row.channel

  useEffect(() => () => {
    const activeAttempt = activeAttemptRef.current
    if (activeAttempt !== undefined) {
      void cancelPairingRef.current(channelRef.current, activeAttempt).catch(() => undefined)
    }
  }, [])

  const dirty = secret !== '' || JSON.stringify(draft) !== JSON.stringify(row.config ?? blank)
  const executionDirty = row.config !== null && (
    draft.cwd.trim() !== row.config.cwd
    || draft.provider.trim() !== row.config.provider
    || draft.model.trim() !== row.config.model
  )

  // Adopt Host-side config changes (QR promotion, another window, re-pair) unless the operator has unsaved edits.
  const syncedConfigRef = useRef<ConnectionConfig | null>(row.config)
  useEffect(() => {
    const previous = syncedConfigRef.current
    if (sameConfig(previous, row.config)) return
    syncedConfigRef.current = row.config
    const next = row.config
    setDraft(current => (previous === null && next !== null) || sameConfig(current, previous)
      ? (next === null ? { ...blank } : { ...next })
      : current)
  }, [row.config])

  useEffect(() => {
    const lifetime = new AbortController()
    void actions.providers(lifetime.signal)
      .then((value) => { if (!lifetime.signal.aborted) setProviders(value) })
      .catch(() => { if (!lifetime.signal.aborted) setErrorKey('failed') })
    return () => { lifetime.abort() }
  }, [actions])

  useEffect(() => {
    const lifetime = new AbortController()
    setModels([])
    if (draft.provider) {
      void actions.models(draft.provider, lifetime.signal)
        .then((value) => { if (!lifetime.signal.aborted) setModels(value) })
        .catch(() => { /* Providers may support explicit IDs without a catalog. */ })
    }
    return () => { lifetime.abort() }
  }, [actions, draft.provider])

  const run = async (
    operation: () => Promise<ImSnapshot>,
    mode: 'saved' | 'confirmed' | 'other',
    permAction?: 'begin' | 'repair' | 'retry',
  ) => {
    setBusy(true); setErrorKey(null); setWorkspacePermFix(null)
    try {
      const updated = await operation()
      onChange(updated)
      if (mode === 'saved' || mode === 'confirmed') {
        setSecret('')
        setExpectedChatId('')
        setCopied(false)
        setRepairing(false)
        syncedConfigRef.current = updated.config
        setDraft(updated.config ?? { ...blank })
      }
    } catch (caught) {
      if (caught instanceof WorkspacePermissionsError && permAction !== undefined) {
        setWorkspacePermFix({ modeOctal: caught.modeOctal, action: permAction })
      } else {
        setErrorKey(caught instanceof FeishuQrActionError ? feishuQrFailureKeys[caught.reason] : 'failed')
      }
      try {
        const refreshed = await actions.list()
        const current = refreshed.find(item => item.channel === row.channel)
        if (current) onChange(current)
      } catch (_refreshError) {
        // Primary failure alert is already shown.
      }
    } finally {
      setBusy(false)
    }
  }

  const chooseWorkspace = async () => {
    setBusy(true); setErrorKey(null)
    try {
      const path = await actions.pickDirectory()
      if (path !== null) setDraft(previous => ({ ...previous, cwd: path }))
    } catch (_error) { setErrorKey('failed') }
    finally { setBusy(false) }
  }

  const copyCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
    } catch (_error) {
      setCopied(false)
    }
  }

  const appKey: ImLocaleKey = isFeishu ? 'appIdFeishu' : 'appIdDingtalk'
  const appHelpKey: ImLocaleKey = isFeishu ? 'appIdHelpFeishu' : 'appIdHelpDingtalk'
  const secretKey: ImLocaleKey = isFeishu ? 'secretFeishu' : 'secretDingtalk'
  const phaseLabelKey: ImLocaleKey = row.phase === 'connected' && isFeishu && qrActions !== undefined
    ? (row.inboundVerified === true ? 'connectedVerifiedInbound' : 'connectedSocketOnly')
    : row.phase
  const canStartQr = qrActions !== undefined && !busy && !qrActive && !pairingBlocksRuntime
  const qrDraftOverrides = {
    ...(draft.cwd.trim() !== '' ? { cwd: draft.cwd.trim() } : {}),
    ...(draft.provider.trim() !== '' ? { provider: draft.provider.trim() } : {}),
    ...(draft.model.trim() !== '' ? { model: draft.model.trim() } : {}),
  }
  const sameSavedApp = row.secretConfigured && row.config !== null && draft.appId.trim() === row.config.appId
  const changedSavedApp = row.secretConfigured && row.config !== null && draft.appId.trim() !== row.config.appId
  const canReuseSavedSecretForManual = row.secretConfigured && (row.config === null || draft.appId.trim() === row.config.appId)
  const secretRequiredForPairing = !sameSavedApp
  const secretRequiredForManual = !canReuseSavedSecretForManual
  const secretReusable = manualOpen ? canReuseSavedSecretForManual : sameSavedApp
  const secretHelpKey: ImLocaleKey = secretReusable
    ? (isFeishu ? 'secretSavedHelpFeishu' : 'secretSavedHelpDingtalk')
    : changedSavedApp
      ? (isFeishu ? 'secretNewAppFeishu' : 'secretNewAppDingtalk')
      : (isFeishu ? 'secretHelpFeishu' : 'secretHelpDingtalk')

  const manualIdentityFields: readonly {
    readonly field: 'tenantId' | 'chatId' | 'senderId'
    readonly key: ImLocaleKey
    readonly helpKey: ImLocaleKey
  }[] = [
    { field: 'tenantId', key: 'tenantId', helpKey: isFeishu ? 'tenantIdHelpFeishu' : 'tenantIdHelpDingtalk' },
    { field: 'chatId', key: 'chatId', helpKey: isFeishu ? 'chatIdHelpFeishu' : 'chatIdHelpDingtalk' },
    { field: 'senderId', key: 'senderId', helpKey: isFeishu ? 'senderIdHelpFeishu' : 'senderIdHelpDingtalk' },
  ]

  const canBeginPairing = !busy && !row.enabled && !pairingShutdownFailed
    && draft.appId.trim() !== '' && (secret.trim() !== '' || sameSavedApp)
  const canConfirmPairing = !busy && !row.enabled && !pairingShutdownFailed && pairingMatched
    && draft.cwd.trim() !== '' && draft.provider.trim() !== '' && draft.model.trim() !== ''

  const renderCredentialFields = () => (
    <>
      <div className={css.field}>
        <label htmlFor={`${id}-appId`}>{t(appKey)}</label>
        <input
          id={`${id}-appId`}
          aria-describedby={`${id}-appId-help`}
          required
          value={draft.appId}
          onChange={(event) => { setDraft({ ...draft, appId: event.target.value }) }}
        />
        <small id={`${id}-appId-help`} className={css.hint}>{t(appHelpKey)}</small>
      </div>
      <div className={css.field}>
        <label htmlFor={`${id}-secret`}>{t(secretKey)}</label>
        <input
          id={`${id}-secret`}
          aria-describedby={`${id}-secret-help`}
          type="password"
          autoComplete="new-password"
          required={manualOpen ? secretRequiredForManual : secretRequiredForPairing}
          value={secret}
          placeholder={secretReusable ? t('secretSaved') : ''}
          onChange={(event) => { setSecret(event.target.value) }}
        />
        <small id={`${id}-secret-help`} className={css.hint}>{t(secretHelpKey)}</small>
      </div>
      {isFeishu && (
        <div className={css.field}>
          <label htmlFor={`${id}-domain`}>{t('feishuDomain')}</label>
          <select
            id={`${id}-domain`}
            aria-describedby={`${id}-domain-help`}
            value={draft.domain ?? 'feishu'}
            onChange={(event) => {
              const selected = event.target.value as FeishuDomain
              setDraft({ ...draft, ...(selected === 'lark' ? { domain: 'lark' } : { domain: undefined }) })
            }}
          >
            <option value="feishu">{t('feishuDomainChina')}</option>
            <option value="lark">{t('feishuDomainLark')}</option>
          </select>
          <small id={`${id}-domain-help`} className={css.hint}>{t('feishuDomainHelp')}</small>
        </div>
      )}
    </>
  )

  return <article className={css.card}>
    <header>
      <h3>{t(row.channel)}</h3>
      <span role="status" data-phase={row.phase}>{t(phaseLabelKey)}</span>
    </header>
    <p>{t(isFeishu && qrActions !== undefined ? 'feishuQrIntro' : isFeishu ? 'setupFeishu' : 'setupDingtalk')}</p>
    <p>{t('permissions')}</p>

    {qrActions !== undefined && (
      <div className={css.panel}>
        <h4>{t('feishuQrTitle')}</h4>
        <div className={css.actions}>
          {!qrHasPending && (
            <button
              type="button"
              disabled={!canStartQr}
              onClick={() => {
                void run(
                  () => qrActions.begin(qrDraftOverrides),
                  'other',
                  'begin',
                )
              }}
            >
              {t(row.config !== null ? 'feishuQrShowNew' : 'feishuQrStart')}
            </button>
          )}
          {qrActive && (
            <button
              type="button"
              disabled={busy}
              onClick={() => { void run(() => qrActions.cancel(qr.attemptId), 'other') }}
            >
              {t('feishuQrCancel')}
            </button>
          )}
        </div>
        {row.config === null && !qrActive && !qrHasPending && (
          <small className={css.hint}>{t('feishuQrZeroConfigHint')}</small>
        )}

        {workspacePermFix !== null && (
          <div className={css.warningBox} role="alert">
            <strong>{t('feishuQrWorkspaceFixTitle')}</strong>
            <p>{`${t('feishuQrWorkspaceFixHint')} (${workspacePermFix.modeOctal})`}</p>
            <div className={css.actions}>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  const pendingAction = workspacePermFix.action
                  if (pendingAction === 'retry') {
                    void run(
                      () => qrActions.retryPending({
                        ...qrDraftOverrides,
                        fixWorkspacePermissions: true,
                      }),
                      'other',
                      'retry',
                    )
                  } else {
                    void run(
                      () => qrActions.begin({
                        ...qrDraftOverrides,
                        fixWorkspacePermissions: true,
                        ...(pendingAction === 'repair' ? { repairPendingApp: true } : {}),
                      }),
                      'other',
                      pendingAction,
                    )
                  }
                }}
              >
                {t('feishuQrWorkspaceFixAction')}
              </button>
            </div>
          </div>
        )}

        {qr?.status === 'polling' && qr.qrUrl !== null && (
          <div className={css.qrWrap} role="status">
            {qrSvgDataUrl !== null && (
              <img className={css.qrImage} src={qrSvgDataUrl} alt={t('feishuQrAlt')} />
            )}
            <div className={css.qrMeta}>
              <p>{t('feishuQrPolling')}</p>
              <a className={css.qrLink} href={qr.qrUrl} target="_blank" rel="noreferrer">
                {t('feishuQrOpenBrowser')}
              </a>
              {qr.expiresAt !== null && (
                <small className={css.hint}>{`${t('pairingExpiresAt')}: ${qr.expiresAt}`}</small>
              )}
            </div>
          </div>
        )}

        {qr?.status === 'activating' && <p role="status">{t('feishuQrActivating')}</p>}

        {qr?.status === 'awaiting_first_dm' && (
          <div className={css.panel} role="status">
            <p>{t('feishuQrAwaitingFirstDm')}</p>
            {qr.pairingCode !== null && (() => {
              const code = qr.pairingCode
              return (
                <>
                  <p>{t('feishuQrAwaitingCodeHint')}</p>
                  <div className={css.codeRow}>
                    <code className={css.codeBox}>{code}</code>
                    <button type="button" onClick={() => { void copyCode(code) }}>
                      {t(copied ? 'copiedCode' : 'copyCode')}
                    </button>
                  </div>
                </>
              )
            })()}
          </div>
        )}

        {qrHasPending && (
          <div className={css.warningBox} role="status">
            <strong>{t(qr.status === 'scope_missing' ? 'feishuQrScopeMissingTitle' : 'feishuQrPendingTitle')}</strong>
            <p>{t(qr.status === 'scope_missing' ? 'feishuQrScopeMissingHint' : 'feishuQrPendingHint')}</p>
            {qr.botName !== null && <small className={css.hint}>{`${t('feishuQrBotName')}: ${qr.botName}`}</small>}
            {qr.appId !== null && <small className={css.monoMeta}>{`${t('appIdFeishu')}: ${qr.appId}`}</small>}
            {qr.missingScopes.length > 0 && (
              <div className={css.scopeChips}>
                {qr.missingScopes.map(scope => <span key={scope} className={css.badge}>{scope}</span>)}
              </div>
            )}
            {qr.missingScopes.length === 0 && qr.ungrantedRequestedScopes.length > 0 && (
              <>
                <small className={css.hint}>{t('feishuQrOptionalScopesNote')}</small>
                <div className={css.scopeChips}>
                  {qr.ungrantedRequestedScopes.map(scope => <span key={scope} className={css.badge}>{scope}</span>)}
                </div>
              </>
            )}
            <div className={css.actions}>
              {qr.status === 'scope_missing' ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    void run(
                      () => qrActions.begin({
                        ...qrDraftOverrides,
                        repairPendingApp: true,
                      }),
                      'other',
                      'repair',
                    )
                  }}
                >
                  {t('feishuQrRepairScopes')}
                </button>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    void run(
                      () => qrActions.retryPending({
                        ...(draft.cwd.trim() !== '' ? { cwd: draft.cwd } : {}),
                        ...(draft.provider.trim() !== '' ? { provider: draft.provider } : {}),
                        ...(draft.model.trim() !== '' ? { model: draft.model } : {}),
                      }),
                      'other',
                      'retry',
                    )
                  }}
                >
                  {t('feishuQrRetryActivation')}
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => { void run(() => qrActions.discardPending(), 'other') }}
              >
                {t('feishuQrDiscardPending')}
              </button>
            </div>
          </div>
        )}

        {qr?.status === 'cancelled' && (
          <p role="status">{t(qr.cancelledMayHaveCreatedApp ? 'feishuQrCancelledMayExist' : 'feishuQrCancelled')}</p>
        )}
        {qr?.status === 'expired' && <p role="alert">{t('feishuQrExpired')}</p>}
        {qr?.status === 'failed' && qr.appId === null && (
          <p role="alert">
            {t(qr.error === 'rejected'
              ? 'feishuQrRejected'
              : qr.cancelledMayHaveCreatedApp
                ? 'feishuQrCancelledMayExist'
                : 'feishuQrFailed')}
          </p>
        )}
      </div>
    )}

    {row.config !== null && (
      <div className={css.panel}>
        <h4>{t('savedBindingTitle')}</h4>
        <IdentitySummary identity={row.config} appKey={appKey} t={t} />
        <div className={css.actions}>
          <button
            type="button"
            disabled={busy || row.enabled || pairingShutdownFailed}
            onClick={() => {
              setDraft(row.config ?? { ...blank })
              setSecret('')
              setExpectedChatId('')
              setRepairing(true)
            }}
          >
            {t('rePair')}
          </button>
        </div>
        {row.enabled && <small className={css.hint}>{t('disableToRepair')}</small>}
      </div>
    )}

    <form onSubmit={(event) => { event.preventDefault(); void run(() => actions.save(row.channel, draft, secret), 'saved') }}>
      <fieldset disabled={busy} className={css.fields}>
        {(guidedVisible || guidedCollapsedInDetails) && (() => {
          const guidedBody = (
            <div className={`${css.full} ${css.panel}`}>
              <h4>{t('guidedTitle')}</h4>
              <p>{t('guidedIntro')}</p>
              <div className={css.fields}>
                {renderCredentialFields()}
                <div className={css.field}>
                  <label htmlFor={`${id}-expectedChatId`}>{t('expectedChatId')}</label>
                  <input
                    id={`${id}-expectedChatId`}
                    aria-describedby={`${id}-expectedChatId-help`}
                    value={expectedChatId}
                    onChange={(event) => { setExpectedChatId(event.target.value) }}
                  />
                  <small id={`${id}-expectedChatId-help`} className={css.hint}>
                    {t(isFeishu ? 'expectedChatIdHelpFeishu' : 'expectedChatIdHelpDingtalk')}
                  </small>
                </div>
              </div>
              <div className={css.actions}>
                <button
                  type="button"
                  disabled={!canBeginPairing}
                  onClick={() => {
                    setCopied(false)
                    void run(
                      () => actions.beginPairing(row.channel, {
                        appId: draft.appId,
                        secret,
                        ...(expectedChatId.trim() === '' ? {} : { expectedChatId: expectedChatId.trim() }),
                        ...(isFeishu && draft.domain === 'lark' ? { domain: 'lark' } : {}),
                      }),
                      'other',
                    )
                  }}
                >
                  {t('generateCode')}
                </button>
                {(pairingListening || pairingMatched || pairingShutdownFailed) && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setCopied(false)
                      void run(() => actions.cancelPairing(row.channel, pairing?.attemptId), 'other')
                    }}
                  >
                    {t('cancelPairing')}
                  </button>
                )}
              </div>
              {row.enabled && <small className={css.hint}>{t('disableToRepair')}</small>}

              {activeCode !== null && pairing !== undefined && (
                <div className={css.panel} role="status">
                  <p>{t('pairingListening')}</p>
                  <p>{t('pairingSendHint')}</p>
                  <div className={css.codeRow}>
                    <code className={css.codeBox}>{activeCode}</code>
                    <button type="button" onClick={() => { void copyCode(activeCode) }}>
                      {t(copied ? 'copiedCode' : 'copyCode')}
                    </button>
                  </div>
                  <small className={css.hint}>{`${t('pairingExpiresAt')}: ${pairing.expiresAt}`}</small>
                </div>
              )}

              {matchedIdentity !== null && pairing !== undefined && (
                <div className={css.panel} role="status">
                  <h4>{t('pairingMatchedTitle')}</h4>
                  <p>{t('pairingMatchedHint')}</p>
                  <IdentitySummary identity={matchedIdentity} appKey={appKey} t={t} />
                  <small className={css.hint}>{`${t('pairingExpiresAt')}: ${pairing.expiresAt}`}</small>
                  <div className={css.actions}>
                    <button
                      type="button"
                      disabled={!canConfirmPairing}
                      onClick={() => {
                        void run(
                          () => actions.confirmPairing(row.channel, {
                            attemptId: pairing.attemptId,
                            cwd: draft.cwd,
                            provider: draft.provider,
                            model: draft.model,
                          }),
                          'confirmed',
                        )
                      }}
                    >
                      {t('confirmBinding')}
                    </button>
                  </div>
                </div>
              )}

              {pairingShutdownFailed && <p role="alert">{t('pairingShutdownFailed')}</p>}
              {!pairingShutdownFailed && pairing?.status === 'expired' && <p role="alert">{t('pairingExpired')}</p>}
              {!pairingShutdownFailed && pairing?.status === 'cancelled' && <p role="status">{t('pairingCancelled')}</p>}
              {!pairingShutdownFailed && pairing?.status === 'failed' && <p role="alert">{t('pairingFailed')}</p>}
            </div>
          )
          return guidedCollapsedInDetails
            ? <details className={`${css.full} ${css.attachments}`}><summary>{t('feishuLegacyPairingDisclosure')}</summary>{guidedBody}</details>
            : guidedBody
        })()}

        <div className={`${css.full} ${css.panel}`}>
          <h4>{t('localExecutionTitle')}</h4>
          <div className={css.fields}>
            <div className={css.field}>
              <label htmlFor={`${id}-cwd`}>{t('cwd')}</label>
              <input
                id={`${id}-cwd`}
                aria-describedby={`${id}-cwd-help`}
                placeholder={isFeishu && qrActions !== undefined ? t('cwdPlaceholderStandalone') : undefined}
                required={manualOpen || !isFeishu || qrActions === undefined}
                value={draft.cwd}
                onChange={(event) => { setDraft({ ...draft, cwd: event.target.value }) }}
              />
              <small id={`${id}-cwd-help`} className={css.hint}>{t('cwdHelp')}</small>
            </div>
            <div className={css.field}>
              <label htmlFor={`${id}-provider`}>{t('provider')}</label>
              <select
                id={`${id}-provider`}
                aria-describedby={`${id}-provider-help`}
                required={manualOpen || !isFeishu || qrActions === undefined}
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
                required={manualOpen || !isFeishu || qrActions === undefined}
                value={draft.model}
                onChange={(event) => { setDraft({ ...draft, model: event.target.value }) }}
              />
              <datalist id={`${id}-models`}>{models.map(model => <option key={model} value={model} />)}</datalist>
              <small id={`${id}-model-help`} className={css.hint}>{t('modelHelp')}</small>
            </div>
            <div className={css.actions}>
              <button type="button" onClick={() => { void chooseWorkspace() }}>{t('browse')}</button>
              {row.config !== null && !manualOpen && (
                <button
                  type="button"
                  disabled={
                    !executionDirty || busy || pairingBlocksRuntime
                    || draft.cwd.trim() === '' || draft.provider.trim() === '' || draft.model.trim() === ''
                  }
                  onClick={() => {
                    const saved = row.config
                    if (saved === null) return
                    const wasEnabled = row.enabled
                    const applied = withExecutionSettings(saved, draft)
                    void run(async () => {
                      const result = await actions.save(row.channel, applied, '')
                      return wasEnabled ? actions.setEnabled(row.channel, true) : result
                    }, 'saved')
                  }}
                >
                  {t('applyExecutionSettings')}
                </button>
              )}
            </div>
          </div>
        </div>

        <div className={`${css.full} ${css.manualSection}`}>
          <div className={css.actions}>
            <button
              type="button"
              aria-expanded={manualOpen}
              onClick={() => { setManualOpen(previous => !previous) }}
            >
              {t('manualToggle')}
            </button>
          </div>
          {manualOpen && (
            <div className={css.panel}>
              <p>{t('manualIntro')}</p>
              <div className={css.fields}>
                {!guidedVisible && renderCredentialFields()}
                {manualIdentityFields.map(({ field, key, helpKey }) => (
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
                <div className={css.actions}>
                  <button
                    type="submit"
                    disabled={!dirty || pairingBlocksRuntime || (secretRequiredForManual && secret.trim() === '')}
                  >
                    {t('save')}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        <div className={css.actions}>
          <button
            type="button"
            aria-describedby={`${id}-test-help`}
            disabled={dirty || !row.config || row.enabled || row.phase === 'connected' || pairingBlocksRuntime}
            onClick={() => void run(() => actions.test(row.channel), 'other')}
          >
            {t('test')}
          </button>
          <button
            type="button"
            disabled={(!row.enabled && (dirty || pairingBlocksRuntime)) || !row.config}
            onClick={() => void run(() => actions.setEnabled(row.channel, !row.enabled), 'other')}
          >
            {t(row.enabled ? 'disable' : 'enable')}
          </button>
        </div>
        <small id={`${id}-test-help`} className={`${css.full} ${css.hint}`}>{t('testNote')}</small>
      </fieldset>
    </form>
    <p>{t('approval')}</p>
    {(errorKey !== null || row.error) && (
      <p role="alert">
        {t(errorKey !== null && errorKey !== 'failed' ? errorKey : row.error ? failureKeys[row.error] : 'failed')}
      </p>
    )}
  </article>
}

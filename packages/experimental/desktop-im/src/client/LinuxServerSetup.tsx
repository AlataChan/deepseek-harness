/** Native macOS setup and saved-server recovery for an existing or new Linux organization. */
import { useState } from 'react'
import type { ImLocaleKey } from './locales.ts'
import type {
  LinuxBootstrapIdentity,
  LinuxDiscovery,
  LinuxEnrollment,
  NativeAdminBrokerClient,
  SavedLinuxConnectionStateClient,
  SavedLinuxConnectionStatusClient,
  SshHostKeyProbeClient,
} from './native-broker.ts'
import css from './ImSettings.module.css'

function setupError(error: unknown, t: (key: ImLocaleKey) => string): string {
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes('LINUX_PACKAGE_SELECTION_CANCELLED') || message.includes('SSH_KEY_SELECTION_CANCELLED')) return ''
  if (message.includes('OFFLINE_LINUX_PACKAGE_INVALID')) return t('cloudLinuxOfflineInvalid')
  if (/Permission denied \(publickey/.test(message)) return t('cloudLinuxLoginDenied')
  if (/sudo: .*password is required|not in the sudoers|not allowed to execute/i.test(message)) return t('cloudLinuxSudoDenied')
  if (message.includes('SSH_IDENTITY_PERMISSIONS')) return t('cloudLinuxKeyPermissions')
  if (message.includes('FIRST_ADMIN_ALREADY_REGISTERED')) return t('cloudLinuxOtherDevice')
  if (message.includes('HTTPS_ORGANIZATION_MISMATCH')) return t('cloudLinuxServiceMismatch')
  return message
}

function savedStateLabel(state: SavedLinuxConnectionStateClient, t: (key: ImLocaleKey) => string): string {
  switch (state) {
    case 'connected': return t('cloudConnStateConnected')
    case 'reconnecting': return t('cloudConnStateReconnecting')
    case 'service_unavailable': return t('cloudConnStateServiceUnavailable')
    case 'disconnected': return t('cloudConnStateDisconnected')
    case 'device_revoked': return t('cloudConnStateDeviceRevoked')
    case 'trust_changed': return t('cloudConnStateTrustChanged')
    case 'key_unavailable': return t('cloudConnStateKeyUnavailable')
  }
}

function savedStateHint(state: SavedLinuxConnectionStateClient, t: (key: ImLocaleKey) => string): string | null {
  switch (state) {
    case 'connected': return null
    case 'reconnecting': return t('cloudConnReconnectingHint')
    case 'service_unavailable': return t('cloudConnServiceUnavailableHint')
    case 'disconnected': return t('cloudConnDisconnectedHint')
    case 'device_revoked': return t('cloudConnDeviceRevokedHint')
    case 'trust_changed': return t('cloudConnTrustChangedHint')
    case 'key_unavailable': return t('cloudConnKeyUnavailableHint')
  }
}

/**
 * Display the saved Linux server with targeted recovery and offline update controls,
 * or inspect a new Linux machine before presenting supported administrator actions.
 *
 * @param props - Native broker, isolation status, optional saved connection, recovery callbacks, and locale.
 * @returns Saved server management card and collapsible server discovery/setup workflow.
 */
export function LinuxServerSetup({
  broker,
  isolated,
  savedConnection,
  onSavedConnectionChange,
  onReconnectSaved,
  onEnrolled,
  onInvite,
  t,
}: {
  broker: NativeAdminBrokerClient
  isolated: boolean
  savedConnection?: SavedLinuxConnectionStatusClient | null | undefined
  onSavedConnectionChange?: ((status: SavedLinuxConnectionStatusClient | null) => void) | undefined
  onReconnectSaved?: (() => Promise<void>) | undefined
  onEnrolled: (result: LinuxEnrollment) => Promise<void>
  onInvite: () => void
  t: (key: ImLocaleKey) => string
}) {
  const [address, setAddress] = useState('')
  const [portText, setPortText] = useState('22')
  const [identity, setIdentity] = useState<LinuxBootstrapIdentity | null>(null)
  const [probe, setProbe] = useState<SshHostKeyProbeClient | null>(null)
  const [server, setServer] = useState<LinuxDiscovery | null>(null)
  const [org, setOrg] = useState('')
  const [completed, setCompleted] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [manualOpen, setManualOpen] = useState(false)

  const addressMatch = /^([A-Za-z0-9_][A-Za-z0-9_.-]*)@([A-Za-z0-9][A-Za-z0-9.-]*|\[[a-fA-F0-9:]+\])$/.exec(address.trim())
  const sshUser = addressMatch?.[1] ?? ''
  const host = (addressMatch?.[2] ?? '').replace(/^\[|\]$/g, '')
  const port = Number(portText)
  const validPort = /^\d+$/.test(portText) && port >= 1 && port <= 65535
  const reset = () => {
    setProbe(null)
    setServer(null)
    setOrg('')
    setCompleted(false)
    setNotice('')
    setError('')
  }
  const run = async (perform: () => Promise<void>) => {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await perform()
    } catch (err) {
      setError(setupError(err, t))
    } finally {
      setBusy(false)
    }
  }
  const discover = async () => {
    if (!identity || !host || !sshUser || !validPort) return
    const found = await broker.discoverLinux({ host, port, sshUser, keyId: identity.keyId })
    setServer(found)
    setOrg(found.state === 'new' ? found.organizationName ?? '' : '')
  }
  const check = () => run(async () => {
    reset()
    const result = await broker.probeSshHostKey(host, port)
    setProbe(result)
    if (result.status === 'matched') await discover()
  })

  const openManualWithSavedHost = () => {
    if (savedConnection) {
      setAddress(`${savedConnection.sshUser}@${savedConnection.host}`)
      setPortText(String(savedConnection.port))
    }
    setManualOpen(true)
  }

  const savedRef = savedConnection
    ? {
      tenantId: savedConnection.tenantId,
      endpointUrl: savedConnection.endpointUrl,
      serverCertSha256: savedConnection.serverCertSha256,
    }
    : null

  const discoveryForm = (
    <>
      <p className={css.hint}>{t('cloudLinuxIntro')}</p>
      <div className={css.fields}>
        <label>
          <span>{t('cloudLinuxAddress')}</span>
          <input value={address} placeholder={t('cloudLinuxAddressExample')} disabled={busy}
            onChange={(e) => { reset(); setAddress(e.target.value) }} />
        </label>
        <label>
          <span>{t('cloudAdminSshPort')}</span>
          <input type="number" min={1} max={65535} value={portText} disabled={busy}
            onChange={(e) => { reset(); setPortText(e.target.value) }} />
        </label>
      </div>
      <div className={css.actions}>
        <button type="button" disabled={busy || !isolated} onClick={() => void run(async () => {
          const chosen = await broker.pickBootstrapIdentity()
          if (chosen) { reset(); setIdentity(chosen) }
        })}>{t('cloudLinuxChooseKey')}</button>
        {identity && <span>{identity.name}</span>}
        <button type="button" disabled={busy || !isolated || !validPort || !host || !identity}
          onClick={() => void check()}>{t('cloudLinuxCheck')}</button>
      </div>
      {probe?.status === 'new_host' && (
        <div className={css.notice}>
          <span>{t('cloudLinuxVerifyHost')}</span>
          <code>{probe.fingerprintSha256}</code>
          <button type="button" disabled={busy || !isolated} onClick={() => void run(async () => {
            const trusted = await broker.trustSshHostKey({ host, port, publicKeyLine: probe.publicKeyLine,
              expectedFingerprintSha256: probe.fingerprintSha256 })
            setProbe(trusted)
            if (trusted.status === 'matched') await discover()
          })}>{t('cloudAdminSshTrustHost')}</button>
        </div>
      )}
      {probe?.status === 'mismatch' && <div role="alert" className={css.warningBox}>{t('cloudAdminSshHostKeyMismatch')}</div>}
      {server?.state === 'installed' && (
        <div className={css.notice}>
          <strong>{server.organizationName} · {t('cloudLinuxHealthy')}</strong>
          <span>{t('cloudLinuxFirstAdmin')} {server.firstAdminMemberId} · {t(server.enrolled || completed ? 'cloudLinuxClaimed' : 'cloudLinuxWaiting')}</span>
          {completed ? (
            <>
              <strong role="status">{t('cloudLinuxAdminReady')}</strong>
              <button type="button" onClick={onInvite}>{t('cloudAdminCreateInviteTitle')}</button>
            </>
          ) : server.enrolled && !server.canResume ? (
            <span>{t('cloudLinuxOtherDevice')}</span>
          ) : server.hardwareRequired ? (
            <span>{t('cloudLinuxHardwareRequired')}</span>
          ) : (
            <button type="button" disabled={busy || !isolated} onClick={() => void run(async () => {
              const result = await broker.enrollLinux({ connectionId: server.connectionId })
              await onEnrolled(result)
              setCompleted(true)
            })}>{t(server.enrolled ? 'cloudLinuxUnlock' : 'cloudLinuxEnroll')}</button>
          )}
        </div>
      )}
      {server && (
        <div className={css.notice}>
          {server.state === 'legacy' && (
            <>
              <strong>{server.organizationName}</strong>
              <span>{t('cloudLinuxFirstAdmin')} {server.firstAdminMemberId}</span>
            </>
          )}
          {server.state !== 'installed' && <p>{t(server.state === 'new' ? 'cloudLinuxInstallPrompt' : 'cloudLinuxUpgradePrompt')}</p>}
          {server.state === 'new' && <label>
            <span>{t('cloudSshOrgName')}</span>
            <input value={org} disabled={busy} readOnly={Boolean(server.organizationName)} onChange={(e) => { setOrg(e.target.value) }} />
          </label>}
          <button type="button" disabled={busy || !isolated || (server.state === 'new' && !org.trim())}
            onClick={() => void run(async () => {
              await broker.installLinux({
                connectionId: server.connectionId, organizationName: server.state === 'new' ? org.trim() : server.organizationName,
              })
              setServer(null)
              await discover()
            })}>{t(server.state === 'new' ? 'cloudLinuxInstall' : 'cloudLinuxUpgrade')}</button>
        </div>
      )}
    </>
  )

  return (
    <section className={css.panel} data-testid="linux-server-setup">
      <h4>{t('cloudLinuxTitle')}</h4>

      {savedConnection && savedRef && (
        <div className={css.notice} data-testid="saved-linux-server-card">
          <div className={css.metaRow}>
            <strong>{`${t('cloudConnSavedServerHeading')} · ${savedConnection.organizationName}`}</strong>
            <span className={css.badge} data-testid="saved-linux-server-state">
              {savedStateLabel(savedConnection.state, t)}
            </span>
          </div>
          <span className={css.monoMeta}>
            {`${savedConnection.sshUser}@${savedConnection.host}:${savedConnection.port}${savedConnection.keyName ? ` · ${savedConnection.keyName}` : ''}`}
          </span>
          <span className={css.hint} data-testid="saved-linux-admin-session-state">
            {t(savedConnection.adminSessionActive ? 'cloudConnAdminActive' : 'cloudConnAdminExpired')}
          </span>
          {savedStateHint(savedConnection.state, t) && (
            <p className={css.hint}>{savedStateHint(savedConnection.state, t)}</p>
          )}
          <div className={css.actions}>
            {(savedConnection.state === 'disconnected'
              || savedConnection.state === 'reconnecting'
              || savedConnection.state === 'service_unavailable') && (
              <button
                type="button"
                disabled={busy}
                data-testid="saved-linux-reconnect-btn"
                onClick={() => void run(async () => {
                  if (onReconnectSaved) {
                    await onReconnectSaved()
                  } else {
                    const updated = await broker.reconnectSavedLinux(savedRef)
                    onSavedConnectionChange?.(updated)
                  }
                })}
              >
                {t('cloudConnReconnectBtn')}
              </button>
            )}
            {savedConnection.state === 'key_unavailable' && (
              <button
                type="button"
                disabled={busy || !isolated}
                data-testid="saved-linux-update-key-btn"
                onClick={() => void run(async () => {
                  const updated = await broker.updateSavedLinuxKey(savedRef)
                  onSavedConnectionChange?.(updated)
                })}
              >
                {t('cloudConnUpdateKeyBtn')}
              </button>
            )}
            {savedConnection.state === 'trust_changed' && (
              <button
                type="button"
                disabled={busy || !isolated}
                data-testid="saved-linux-reverify-trust-btn"
                onClick={openManualWithSavedHost}
              >
                {t('cloudConnReverifyTrustBtn')}
              </button>
            )}
            {savedConnection.state === 'device_revoked' && (
              <button
                type="button"
                disabled={busy || !isolated}
                data-testid="saved-linux-reenroll-btn"
                onClick={openManualWithSavedHost}
              >
                {t('cloudConnReenrollBtn')}
              </button>
            )}
            {savedConnection.state === 'connected' && (
              <>
                <button
                  type="button"
                  disabled={busy || !isolated}
                  data-testid="saved-linux-upgrade-btn"
                  onClick={() => void run(async () => {
                    await broker.installSavedLinux(savedRef)
                    const updated = await broker.savedLinuxStatus({ connection: savedRef, reconnect: true })
                    onSavedConnectionChange?.(updated)
                    setNotice(t('cloudActionSuccess'))
                  })}
                >
                  {t('cloudConnUpdateServerBtn')}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  data-testid="saved-linux-recheck-btn"
                  onClick={() => void run(async () => {
                    const updated = await broker.savedLinuxStatus({ connection: savedRef, reconnect: true })
                    onSavedConnectionChange?.(updated)
                  })}
                >
                  {t('cloudConnRetryCheckBtn')}
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {savedConnection ? (
        <details open={manualOpen} onToggle={(event) => { setManualOpen(event.currentTarget.open) }}>
          <summary>{t('cloudConnNewServerSummary')}</summary>
          {discoveryForm}
        </details>
      ) : discoveryForm}

      {busy && <span role="status">{t('cloudLinuxWorking')}</span>}
      {notice && <div role="status" className={css.notice}>{notice}</div>}
      {error && <div role="alert" className={css.warningBox}>{error}</div>}
    </section>
  )
}

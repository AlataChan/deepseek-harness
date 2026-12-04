/** Native macOS setup of an existing or new Linux organization from a selected SSH identity. */
import { useState } from 'react'
import type { ImLocaleKey } from './locales.ts'
import type {
  LinuxBootstrapIdentity, LinuxDiscovery, LinuxEnrollment, NativeAdminBrokerClient, SshHostKeyProbeClient,
} from './native-broker.ts'
import css from './ImSettings.module.css'

function setupError(error: unknown, t: (key: ImLocaleKey) => string): string {
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes('LINUX_PACKAGE_SELECTION_CANCELLED')) return ''
  if (message.includes('OFFLINE_LINUX_PACKAGE_INVALID')) return t('cloudLinuxOfflineInvalid')
  if (/Permission denied \(publickey/.test(message)) return t('cloudLinuxLoginDenied')
  if (/sudo: .*password is required|not in the sudoers|not allowed to execute/i.test(message)) return t('cloudLinuxSudoDenied')
  if (message.includes('SSH_IDENTITY_PERMISSIONS')) return t('cloudLinuxKeyPermissions')
  if (message.includes('FIRST_ADMIN_ALREADY_REGISTERED')) return t('cloudLinuxOtherDevice')
  if (message.includes('HTTPS_ORGANIZATION_MISMATCH')) return t('cloudLinuxServiceMismatch')
  return message
}

/**
 * Check the selected machine before presenting the action supported by its installation.
 * @param props - Native broker, administrator isolation status, completed-enrollment handler and locale.
 * @returns Server selection, host confirmation, discovery and administrator actions.
 */
export function LinuxServerSetup({ broker, isolated, onEnrolled, onInvite, t }: {
  broker: NativeAdminBrokerClient
  isolated: boolean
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
  const [error, setError] = useState('')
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
    setError('')
  }
  const run = async (perform: () => Promise<void>) => {
    setBusy(true)
    setError('')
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
  return (
    <section className={css.panel} data-testid="linux-server-setup">
      <h4>{t('cloudLinuxTitle')}</h4>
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
      {server && server.state !== 'installed' && (
        <div className={css.notice}>
          {server.state === 'legacy' && (
            <>
              <strong>{server.organizationName}</strong>
              <span>{t('cloudLinuxFirstAdmin')} {server.firstAdminMemberId}</span>
            </>
          )}
          <p>{t(server.state === 'new' ? 'cloudLinuxInstallPrompt' : 'cloudLinuxUpgradePrompt')}</p>
          {server.state === 'new' && <label>
            <span>{t('cloudSshOrgName')}</span>
            <input value={org} disabled={busy} readOnly={Boolean(server.organizationName)} onChange={e => setOrg(e.target.value)} />
          </label>}
          <button type="button" disabled={busy || !isolated || (server.state === 'new' && !org.trim())}
            onClick={() => void run(async () => {
              await broker.installLinux({
                connectionId: server.connectionId, organizationName: server.state === 'legacy' ? server.organizationName : org.trim(),
              })
              setServer(null)
              await discover()
            })}>{t(server.state === 'new' ? 'cloudLinuxInstall' : 'cloudLinuxUpgrade')}</button>
        </div>
      )}
      {busy && <span role="status">{t('cloudLinuxWorking')}</span>}
      {error && <div role="alert" className={css.warningBox}>{error}</div>}
    </section>
  )
}

/**
 * Organization connection (no Feishu required), administrator SSH verification,
 * member invitation management, and guided restricted SSH Linux installation wizard.
 *
 * Privileged operations route exclusively through the OS-isolated native desktop
 * administrator broker (`NativeAdminBrokerClient`) and fail closed when isolation
 * is unavailable.
 *
 * @module @deepseek-ai/dsh-experimental-desktop-im/client/CloudOrgOnboardingSection
 */

import { useState } from 'react'
import { z } from 'zod'
import {
  cloudOrgDeviceClientSchema,
  cloudOrgMemberClientSchema,
  linuxCapabilitiesClientSchema,
  type CloudAdminChallengeBeginResult,
  type CloudCapabilityStatusClient,
  type CloudFirstAdminBeginInput,
  type CloudFirstAdminBeginResult,
  type CloudInviteClaimInput,
  type CloudInviteClaimResult,
  type CloudInviteInspectInput,
  type CloudInviteInspectResult,
  type CloudOrgConnectionSummary,
  type CloudSaveFirstAdminDeviceInput,
} from '../cloud-publish-schema.ts'
import type {
  AdminIsolationStatusClient,
  LinuxEnrollment,
  NativeAdminBrokerClient,
  RedactedAdminSessionClient,
  SavedLinuxConnectionStateClient,
  SavedLinuxConnectionStatusClient,
  SshHostKeyProbeClient,
} from './native-broker.ts'
import { decodeMemberInvitation, encodeMemberInvitation, memberEndpointSchema, type MemberEndpoint } from '../member-invitation.ts'
import type { ImLocaleKey } from './locales.ts'
import css from './ImSettings.module.css'
import { CloudModelSettings } from './CloudModelSettings.tsx'
import { CloudWebSearchSettings } from './CloudWebSearchSettings.tsx'
import { LinuxServerSetup } from './LinuxServerSetup.tsx'

type Translation = (key: ImLocaleKey) => string

/** Companion-side organization onboarding operations (never hold AdminSession tokens). */
export interface CloudOrgCompanionActions {
  probeMemberEndpoint(this: void, input: MemberEndpoint): Promise<boolean>
  getOrgStatus(this: void, signal?: AbortSignal): Promise<CloudOrgConnectionSummary>
  inspectInvite(this: void, input: CloudInviteInspectInput): Promise<CloudInviteInspectResult>
  claimInvite(this: void, input: CloudInviteClaimInput): Promise<CloudInviteClaimResult>
  completeInvite(this: void, enrollmentId?: string): Promise<CloudOrgConnectionSummary>
  beginFirstAdmin(this: void, input: CloudFirstAdminBeginInput): Promise<CloudFirstAdminBeginResult>
  saveFirstAdminDevice(this: void, input: CloudSaveFirstAdminDeviceInput): Promise<CloudOrgConnectionSummary>
  beginAdminChallenge(this: void): Promise<CloudAdminChallengeBeginResult>
  revokeOwnDevice(this: void, reason?: string): Promise<CloudOrgConnectionSummary>
  disconnectOrg(this: void): Promise<CloudOrgConnectionSummary>
  clearDraft(this: void): Promise<CloudOrgConnectionSummary>
}

const firstAdminEnrollmentPayloadSchema = z.object({
  tenantId: z.string().min(1),
  organizationName: z.string().min(1),
  member: cloudOrgMemberClientSchema,
  device: cloudOrgDeviceClientSchema,
  deviceToken: z.string().min(1),
  capabilities: linuxCapabilitiesClientSchema,
})

const createInviteResponseSchema = z.object({
  inviteCode: z.string().min(4),
})

function adminResponseError(message: string, status: number, body: unknown): Error {
  const code = z.object({ code: z.string().regex(/^[A-Z0-9_]{1,64}$/) }).safeParse(body)
  return new Error(code.success ? `${message} (HTTP ${status}, ${code.data.code})` : `${message} (HTTP ${status})`)
}

/**
 * Render the organization onboarding panel or the guided SSH Linux installer tab.
 *
 * @param props - Mode (`connect` | `install`), companion actions, native broker, isolation & org state, and callbacks.
 * @returns Accessible onboarding or SSH installation view.
 */
export function CloudOrgOnboardingSection({
  mode,
  actions,
  broker,
  isolation,
  orgStatus,
  capabilityStatus,
  onRefreshCapabilityStatus,
  savedConnection,
  adminSession,
  ensureAdminSession,
  onOrgStatusChange,
  onSavedConnectionChange,
  onAdminSessionChange,
  onResumeDraft,
  onJumpToConnect,
  onOpenInstallTab,
  t,
}: {
  mode: 'connect' | 'install'
  actions: CloudOrgCompanionActions
  broker: NativeAdminBrokerClient
  isolation: AdminIsolationStatusClient | null
  orgStatus: CloudOrgConnectionSummary | null
  capabilityStatus?: CloudCapabilityStatusClient | null | undefined
  onRefreshCapabilityStatus?: (() => Promise<void>) | undefined
  savedConnection?: SavedLinuxConnectionStatusClient | null | undefined
  adminSession: RedactedAdminSessionClient | null
  ensureAdminSession?: (() => Promise<RedactedAdminSessionClient | null>) | undefined
  onOrgStatusChange: (next: CloudOrgConnectionSummary) => void
  onSavedConnectionChange?: ((next: SavedLinuxConnectionStatusClient | null) => void) | undefined
  onAdminSessionChange: (next: RedactedAdminSessionClient | null) => void
  onResumeDraft: () => void
  onJumpToConnect: () => void
  onOpenInstallTab?: (() => void) | undefined
  t: Translation
}) {
  const [endpointUrl, setEndpointUrl] = useState(orgStatus?.endpointUrl ?? '')
  const [certPin, setCertPin] = useState(orgStatus?.serverCertSha256 ?? '')
  const [caCertPem, setCaCertPem] = useState(orgStatus?.caCertPem ?? '')
  const [inviteCode, setInviteCode] = useState('')
  const [deviceLabel, setDeviceLabel] = useState('')
  const [inspectedInvite, setInspectedInvite] = useState<CloudInviteInspectResult | null>(null)

  const [sshHost, setSshHost] = useState('')
  const [sshPort, setSshPort] = useState('22')
  const [sshUser, setSshUser] = useState('')
  const [sshMemberId, setSshMemberId] = useState(orgStatus?.memberId ?? '')
  const [sshIdentityPath, setSshIdentityPath] = useState('')
  const [hostKeyProbe, setHostKeyProbe] = useState<SshHostKeyProbeClient | null>(null)

  const [grantId, setGrantId] = useState('')
  const [bundleSource, setBundleSource] = useState('')
  const [manifestSha256, setManifestSha256] = useState('')
  const [installOrgName, setInstallOrgName] = useState('')
  const [installFirstAdmin, setInstallFirstAdmin] = useState('')
  const [installSummary, setInstallSummary] = useState<string | null>(null)

  const [memberAddress, setMemberAddress] = useState('')
  const [customTrust, setCustomTrust] = useState(false)
  const [memberPin, setMemberPin] = useState('')
  const [memberCa, setMemberCa] = useState('')
  const [inviteMemberId, setInviteMemberId] = useState('')
  const [inviteDisplayName, setInviteDisplayName] = useState('')
  const [inviteProject, setInviteProject] = useState(orgStatus?.capabilities?.authorizedProjects[0] ?? '')
  const [generatedInvite, setGeneratedInvite] = useState<string | null>(null)

  const [confirmEnrollId, setConfirmEnrollId] = useState('')
  const [confirmCode, setConfirmCode] = useState('')

  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const [feedbackArea, setFeedbackArea] = useState<'panel' | 'invites'>('panel')
  const feedback = errorMsg ? <div className={css.notice} role="alert">{errorMsg}</div>
    : notice ? <div className={css.notice} role="status">{notice}</div> : null

  const isolated = isolation?.isolated === true
  const isolationMessage = isolation === null
    ? t('cloudIsolationChecking')
    : t(isolated ? 'cloudIsolationOk' : 'cloudIsolationUnavailable')
  const effectiveEndpoint = endpointUrl.trim() || orgStatus?.endpointUrl || ''
  const effectiveCaPem = caCertPem.trim() || orgStatus?.caCertPem || ''
  const effectiveCertPin = certPin.trim() || orgStatus?.serverCertSha256 || ''

  const memberDestination = memberEndpointSchema.safeParse({
    endpointUrl: memberAddress.trim() || adminSession?.endpointUrl || '',
    serverCertSha256: customTrust ? memberPin : orgStatus?.serverCertSha256,
    ...(customTrust ? (memberCa.trim() ? { caCertPem: memberCa.trim() } : {})
      : orgStatus?.caCertPem ? { caCertPem: orgStatus.caCertPem } : {}),
  })
  const imported = decodeMemberInvitation(inviteCode)
  const inviteInput = imported === 'invalid' ? null : imported ?? {
    endpointUrl: effectiveEndpoint, inviteCode: inviteCode.trim(),
    ...(effectiveCaPem ? { caCertPem: effectiveCaPem } : {}),
    ...(effectiveCertPin ? { serverCertSha256: effectiveCertPin } : {}),
  }

  const run = async (work: () => Promise<void>, area: typeof feedbackArea = 'panel') => {
    setFeedbackArea(area)
    setBusy(true)
    setNotice(null)
    setErrorMsg(null)
    try {
      await work()
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : t('cloudActionError'))
    } finally {
      setBusy(false)
    }
  }

  const parsedSshPort = () => {
    const n = Number(sshPort.trim())
    return Number.isInteger(n) && n > 0 && n <= 65535 ? n : 22
  }

  const probeHostKey = () => run(async () => {
    const res = await broker.probeSshHostKey(sshHost.trim(), parsedSshPort())
    setHostKeyProbe(res)
    if (res.status === 'mismatch') {
      setErrorMsg(t('cloudAdminSshHostKeyMismatch'))
    } else if (res.status === 'matched') {
      setNotice(`${t('cloudAdminSshHostKeyMatched')} ${res.fingerprintSha256}`)
    }
  })

  const trustHostKey = () => run(async () => {
    if (!hostKeyProbe) return
    const res = await broker.trustSshHostKey({
      host: hostKeyProbe.host,
      port: hostKeyProbe.port,
      publicKeyLine: hostKeyProbe.publicKeyLine,
      expectedFingerprintSha256: hostKeyProbe.fingerprintSha256,
    })
    setHostKeyProbe(res)
    setNotice(`${t('cloudAdminSshHostKeyMatched')} ${res.fingerprintSha256}`)
  })

  const savedLinux = orgStatus?.nativeAdminDevice && orgStatus.tenantId && orgStatus.endpointUrl && orgStatus.serverCertSha256
    ? { tenantId: orgStatus.tenantId, endpointUrl: orgStatus.endpointUrl, serverCertSha256: orgStatus.serverCertSha256 }
    : savedConnection
      ? { tenantId: savedConnection.tenantId, endpointUrl: savedConnection.endpointUrl, serverCertSha256: savedConnection.serverCertSha256 }
      : null
  const orgReachable = Boolean(
    orgStatus?.connected
    && (!orgStatus.nativeAdminDevice || !savedConnection || savedConnection.state === 'connected'),
  )
  const savedStateBadge = (state: SavedLinuxConnectionStateClient): ImLocaleKey => {
    switch (state) {
      case 'connected': return 'cloudConnStateConnected'
      case 'reconnecting': return 'cloudConnStateReconnecting'
      case 'service_unavailable': return 'cloudConnStateServiceUnavailable'
      case 'disconnected': return 'cloudConnStateDisconnected'
      case 'device_revoked': return 'cloudConnStateDeviceRevoked'
      case 'trust_changed': return 'cloudConnStateTrustChanged'
      case 'key_unavailable': return 'cloudConnStateKeyUnavailable'
    }
  }
  const savedStateDetail = (state: SavedLinuxConnectionStateClient): ImLocaleKey | null => {
    switch (state) {
      case 'connected': return null
      case 'reconnecting': return 'cloudConnReconnectingHint'
      case 'service_unavailable': return 'cloudConnServiceUnavailableHint'
      case 'disconnected': return 'cloudConnDisconnectedHint'
      case 'device_revoked': return 'cloudConnDeviceRevokedHint'
      case 'trust_changed': return 'cloudConnTrustChangedHint'
      case 'key_unavailable': return 'cloudConnKeyUnavailableHint'
    }
  }
  const acceptNativeEnrollment = async ({ session, enrollment, endpointUrl, caCertPem, serverCertSha256 }: LinuxEnrollment) => {
    const saved = await actions.saveFirstAdminDevice({
      source: 'native_ssh_bootstrap',
      endpointUrl, caCertPem, serverCertSha256,
      tenantId: session.tenantId, memberId: session.memberId, deviceId: session.deviceId,
      publicKeyFingerprint: enrollment.device.publicKeyFingerprint, deviceToken: enrollment.deviceToken,
    })
    setEndpointUrl(endpointUrl)
    setCaCertPem(caCertPem)
    setCertPin(serverCertSha256)
    setInviteProject(saved.authorizedProjects[0] ?? '')
    onOrgStatusChange(saved)
    onAdminSessionChange(session)
    const refreshed = await broker.savedLinuxStatus({
      connection: { tenantId: session.tenantId, endpointUrl, serverCertSha256 },
      reconnect: false,
    }).catch(() => null)
    if (refreshed) onSavedConnectionChange?.(refreshed)
  }
  const reconnectSavedConnection = async () => {
    if (!savedLinux) return
    const updated = await broker.reconnectSavedLinux(savedLinux)
    onSavedConnectionChange?.(updated)
    if (updated.state === 'connected' && !orgStatus?.connected) {
      await acceptNativeEnrollment(await broker.resumeSavedLinux(savedLinux))
    }
  }
  const resolveSessionForAdminAction = async (): Promise<RedactedAdminSessionClient> => {
    if (adminSession) return adminSession
    if (ensureAdminSession) {
      const resumed = await ensureAdminSession()
      if (resumed) return resumed
    }
    throw new Error(t('cloudInboxSessionExpiredNote'))
  }

  if (mode === 'install') {
    const hostKeyBlocked = hostKeyProbe?.status === 'mismatch'
    return (
      <div className={css.panel} data-testid="cloud-ssh-install-panel">
        <LinuxServerSetup
          broker={broker}
          isolated={isolated}
          savedConnection={savedConnection}
          onSavedConnectionChange={onSavedConnectionChange}
          onReconnectSaved={reconnectSavedConnection}
          t={t}
          onInvite={onJumpToConnect}
          onEnrolled={acceptNativeEnrollment}
        />

        {!isolated && (
          <div className={css.warningBox} role="alert" data-testid="ssh-install-isolation-unavailable">
            <strong>{isolationMessage}</strong>
            {isolation?.reason && <span>{isolation.reason}</span>}
            <span>{t('cloudSshFallbackGuidance')}</span>
          </div>
        )}

        <details>
          <summary>{t('cloudLinuxAdvanced')}</summary>
          <p className={css.hint}>{t('cloudSshInstallIntro')}</p>
          <div className={css.fields}>
            <label>
              <span>{t('cloudAdminSshHost')}</span>
              <input value={sshHost} onChange={e => setSshHost(e.target.value)} disabled={busy} />
            </label>
            <label>
              <span>{t('cloudAdminSshPort')}</span>
              <input value={sshPort} onChange={e => setSshPort(e.target.value)} disabled={busy} />
            </label>
            <label>
              <span>{t('cloudAdminSshUser')}</span>
              <input value={sshUser} onChange={e => setSshUser(e.target.value)} disabled={busy} />
            </label>
            <label>
              <span>{t('cloudAdminSshIdentityPath')}</span>
              <input value={sshIdentityPath} onChange={e => setSshIdentityPath(e.target.value)} disabled={busy} />
            </label>
            <label>
              <span>{t('cloudSshGrantId')}</span>
              <input value={grantId} onChange={e => setGrantId(e.target.value)} disabled={busy || !isolated} />
            </label>
            <label>
              <span>{t('cloudSshBundleSource')}</span>
              <input value={bundleSource} onChange={e => setBundleSource(e.target.value)} disabled={busy || !isolated} />
            </label>
            <label>
              <span>{t('cloudSshManifestSha256')}</span>
              <input value={manifestSha256} onChange={e => setManifestSha256(e.target.value)} disabled={busy || !isolated} />
            </label>
            <label>
              <span>{t('cloudSshOrgName')}</span>
              <input value={installOrgName} onChange={e => setInstallOrgName(e.target.value)} disabled={busy || !isolated} />
            </label>
            <label>
              <span>{t('cloudSshFirstAdminId')}</span>
              <input value={installFirstAdmin} onChange={e => setInstallFirstAdmin(e.target.value)} disabled={busy || !isolated} />
            </label>
          </div>

          <div className={css.actions}>
            <button type="button" disabled={busy || !isolated || !sshHost.trim()} onClick={() => void probeHostKey()}>
              {t('cloudAdminSshProbeHost')}
            </button>
            {hostKeyProbe?.status === 'new_host' && (
              <button type="button" disabled={busy || !isolated} onClick={() => void trustHostKey()}>
                {t('cloudAdminSshTrustHost')}
              </button>
            )}
            <button
              type="button"
              disabled={
                busy || !isolated || hostKeyBlocked || hostKeyProbe?.status !== 'matched'
              || !sshUser.trim() || !grantId.trim() || !bundleSource.trim()
              || !manifestSha256.trim() || !installOrgName.trim() || !installFirstAdmin.trim()
              }
              onClick={() => void run(async () => {
                const res = await broker.sshInstall({
                  host: sshHost.trim(),
                  port: parsedSshPort(),
                  sshUser: sshUser.trim(),
                  ...(sshIdentityPath.trim() ? { identityPath: sshIdentityPath.trim() } : {}),
                  grantId: grantId.trim(),
                  bundleSource: bundleSource.trim(),
                  manifestSha256: manifestSha256.trim(),
                  organizationName: installOrgName.trim(),
                  firstAdminMemberId: installFirstAdmin.trim(),
                  verifyHttpsAfterClose: true,
                })
                const summary = res.deploySummary
                if (typeof summary.endpointUrl === 'string') setEndpointUrl(summary.endpointUrl)
                if (typeof summary.caCertPem === 'string') setCaCertPem(summary.caCertPem)
                if (typeof summary.serverCertSha256 === 'string') setCertPin(summary.serverCertSha256)
                if (typeof summary.firstAdminMemberId === 'string') setSshMemberId(summary.firstAdminMemberId)
                setInstallSummary(t('cloudSshInstallDone'))
                setNotice(t('cloudSshInstallDone'))
              })}
            >
              {t('cloudSshRunInstall')}
            </button>
          </div>

          {hostKeyProbe && (
            <div className={hostKeyProbe.status === 'mismatch' ? css.warningBox : css.notice} data-testid="ssh-host-key-status">
              <span>
                {hostKeyProbe.status === 'new_host' && `${t('cloudAdminSshHostKeyNew')} ${hostKeyProbe.fingerprintSha256}`}
                {hostKeyProbe.status === 'matched' && `${t('cloudAdminSshHostKeyMatched')} ${hostKeyProbe.fingerprintSha256}`}
                {hostKeyProbe.status === 'mismatch' && `${t('cloudAdminSshHostKeyMismatch')} (${hostKeyProbe.fingerprintSha256})`}
              </span>
            </div>
          )}

          {installSummary && (
            <div className={css.notice}>
              <span>{installSummary}</span>
              <div className={css.actions}>
                <button type="button" onClick={onJumpToConnect}>{t('cloudAdminFirstEnroll')}</button>
              </div>
            </div>
          )}
        </details>
        {notice && !installSummary && <div className={css.notice} role="status">{notice}</div>}
        {errorMsg && <div className={css.notice} role="alert">{errorMsg}</div>}
      </div>
    )
  }

  return (
    <div className={css.panel} data-testid="cloud-org-onboarding-panel">
      {savedConnection && savedLinux && (
        <div
          className={savedConnection.state === 'connected' ? css.notice : css.warningBox}
          data-testid="cloud-saved-connection-banner"
        >
          <div className={css.metaRow}>
            <strong>{`${t('cloudConnStatusHeading')} · ${savedConnection.organizationName}`}</strong>
            <span className={css.badge} data-testid="cloud-transport-health-badge">
              {t(savedStateBadge(savedConnection.state))}
            </span>
          </div>
          <span className={css.monoMeta}>
            {`${savedConnection.sshUser}@${savedConnection.host}:${savedConnection.port}${savedConnection.keyName ? ` · ${savedConnection.keyName}` : ''}`}
          </span>
          <span className={css.hint} data-testid="cloud-admin-auth-status">
            {t(adminSession || savedConnection.adminSessionActive ? 'cloudConnAdminActive' : 'cloudConnAdminExpired')}
          </span>
          {(() => {
            const detailKey = savedStateDetail(savedConnection.state)
            return detailKey ? <p className={css.hint}>{t(detailKey)}</p> : null
          })()}
          <div className={css.actions}>
            {(savedConnection.state === 'disconnected'
              || savedConnection.state === 'reconnecting'
              || savedConnection.state === 'service_unavailable') && (
              <button
                type="button"
                disabled={busy}
                data-testid="cloud-saved-reconnect-btn"
                onClick={() => void run(reconnectSavedConnection)}
              >
                {t('cloudConnReconnectBtn')}
              </button>
            )}
            {savedConnection.state === 'key_unavailable' && (
              <button
                type="button"
                disabled={busy || !isolated}
                data-testid="cloud-saved-update-key-btn"
                onClick={() => void run(async () => {
                  const updated = await broker.updateSavedLinuxKey(savedLinux)
                  onSavedConnectionChange?.(updated)
                })}
              >
                {t('cloudConnUpdateKeyBtn')}
              </button>
            )}
            {(savedConnection.state === 'trust_changed' || savedConnection.state === 'device_revoked') && onOpenInstallTab && (
              <button
                type="button"
                disabled={busy}
                data-testid="cloud-saved-open-recovery-btn"
                onClick={onOpenInstallTab}
              >
                {t(savedConnection.state === 'trust_changed' ? 'cloudConnReverifyTrustBtn' : 'cloudConnReenrollBtn')}
              </button>
            )}
            {savedConnection.state === 'connected' && !adminSession && isolated && (
              <button
                type="button"
                disabled={busy}
                data-testid="cloud-saved-verify-admin-btn"
                onClick={() => void run(async () => {
                  await acceptNativeEnrollment(await broker.resumeSavedLinux(savedLinux))
                })}
              >
                {t('cloudLinuxUnlock')}
              </button>
            )}
          </div>
        </div>
      )}
      {isolated && savedLinux && (adminSession || (orgReachable && Boolean(ensureAdminSession))) && (
        <>
          <CloudModelSettings
            connection={savedLinux}
            routes={orgStatus?.capabilities?.availableModelRoutes ?? []}
            broker={broker}
            ensureAdminSession={ensureAdminSession}
            t={t}
            busy={busy}
            run={run}
            onSuccess={setNotice}
          />
          <CloudWebSearchSettings
            connection={savedLinux}
            webReadiness={capabilityStatus?.webReadiness ?? null}
            broker={broker}
            ensureAdminSession={ensureAdminSession}
            onReadinessUpdated={onRefreshCapabilityStatus}
            t={t}
            busy={busy}
            run={run}
            onSuccess={setNotice}
          />
        </>
      )}
      {adminSession && isolated && effectiveCaPem && effectiveCertPin && (
        <div className={css.manualSection} data-testid="cloud-admin-invite-controls">
          <h4>{t('cloudAdminCreateInviteTitle')}</h4>
          <label><span>{t('cloudMemberEndpointLabel')}</span>
            <input value={memberAddress} placeholder={adminSession?.endpointUrl ?? effectiveEndpoint} disabled={busy}
              onChange={(e) => { setMemberAddress(e.target.value); setGeneratedInvite(null) }} />
          </label>
          <label><input type="checkbox" disabled={busy} checked={customTrust}
            onChange={(e) => { setCustomTrust(e.target.checked); setGeneratedInvite(null) }} /> {t('cloudMemberEndpointCustomTrust')}</label>
          {customTrust && <div className={css.fields}>
            <label><span>{t('cloudMemberEndpointPin')}</span><input value={memberPin} disabled={busy}
              onChange={(e) => { setMemberPin(e.target.value); setGeneratedInvite(null) }} /></label>
            <label><span>{t('cloudCaCertPem')}</span><textarea value={memberCa} disabled={busy}
              onChange={(e) => { setMemberCa(e.target.value); setGeneratedInvite(null) }} /></label>
          </div>}
          {!memberDestination.success && <p className={css.hint}>{t('cloudMemberEndpointGuidance')}</p>}
          <div className={css.fields}>
            <label>
              <span>{t('cloudAdminInviteMemberId')}</span>
              <input value={inviteMemberId} onChange={e => setInviteMemberId(e.target.value)} disabled={busy} />
            </label>
            <label>
              <span>{t('cloudAdminInviteDisplayName')}</span>
              <input value={inviteDisplayName} onChange={e => setInviteDisplayName(e.target.value)} disabled={busy} />
            </label>
            <label>
              <span>{t('cloudAdminInviteProjects')}</span>
              <input value={inviteProject} onChange={e => setInviteProject(e.target.value)} disabled={busy} />
            </label>
          </div>
          <div className={css.actions}>
            <button
              type="button"
              disabled={busy || !memberDestination.success || !inviteMemberId.trim() || !inviteDisplayName.trim() || !inviteProject.trim()}
              onClick={() => void run(async () => {
                setGeneratedInvite(null)
                const active = await resolveSessionForAdminAction()
                if (!memberDestination.success || !await actions.probeMemberEndpoint(memberDestination.data)) {
                  throw new Error(t('cloudMemberEndpointVerification'))
                }
                const res = await broker.adminApiRequest({
                  tenantId: active.tenantId,
                  endpointUrl: active.endpointUrl,
                  caCertPem: effectiveCaPem,
                  serverCertSha256: effectiveCertPin,
                  path: '/v1/org/invites/create',
                  body: {
                    intendedMemberId: inviteMemberId.trim(),
                    intendedDisplayName: inviteDisplayName.trim(),
                    authorizedProjects: [inviteProject.trim()],
                  },
                })
                if (res.statusCode !== 200) throw adminResponseError(t('cloudInviteCreateFailed'), res.statusCode, res.body)
                const parsed = createInviteResponseSchema.parse(res.body)
                setGeneratedInvite(encodeMemberInvitation({ ...memberDestination.data, inviteCode: parsed.inviteCode }))
                setNotice(t('cloudActionSuccess'))
              }, 'invites')}
            >
              {t('cloudAdminCreateInviteBtn')}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void run(async () => {
                const active = await resolveSessionForAdminAction()
                const res = await broker.adminApiRequest({
                  tenantId: active.tenantId,
                  endpointUrl: active.endpointUrl,
                  caCertPem: effectiveCaPem,
                  serverCertSha256: effectiveCertPin,
                  path: '/v1/org/notifications/test-dm',
                  body: {},
                })
                if (res.statusCode !== 200) throw adminResponseError(t('cloudTestDmFailed'), res.statusCode, res.body)
                const receipt = z.object({ status: z.enum(['sent', 'unbound', 'ineligible', 'uncertain', 'failed']) }).safeParse(res.body)
                if (!receipt.success || receipt.data.status === 'failed') throw new Error(t('cloudTestDmFailed'))
                if (receipt.data.status === 'uncertain') throw new Error(t('cloudTestDmUncertain'))
                if (receipt.data.status !== 'sent') throw new Error(t('cloudTestDmUnbound'))
                setNotice(t('cloudTestDmSent'))
              }, 'invites')}
            >
              {t('cloudAdminSendTestDm')}
            </button>
          </div>
          {generatedInvite && (
            <div className={css.notice}>
              <span>{t('cloudAdminGeneratedInvite')}</span>
              <textarea rows={2} readOnly aria-label={t('cloudAdminGeneratedInvite')} value={generatedInvite} onFocus={e => e.currentTarget.select()} />
              <button type="button" onClick={() => void run(async () => {
                await navigator.clipboard.writeText(generatedInvite)
                setNotice(t('copiedCode'))
              }, 'invites')}>{t('copyCode')}</button>
            </div>
          )}

          <h4>{t('cloudAdminConfirmMemberTitle')}</h4>
          <div className={css.fields}>
            <label>
              <span>{t('cloudAdminConfirmEnrollmentId')}</span>
              <input value={confirmEnrollId} onChange={e => setConfirmEnrollId(e.target.value)} disabled={busy} />
            </label>
            <label>
              <span>{t('cloudAdminConfirmCode')}</span>
              <input value={confirmCode} onChange={e => setConfirmCode(e.target.value)} disabled={busy} />
            </label>
          </div>
          <div className={css.actions}>
            <button
              type="button"
              disabled={busy || !confirmEnrollId.trim() || !confirmCode.trim()}
              onClick={() => void run(async () => {
                const active = await resolveSessionForAdminAction()
                const res = await broker.adminApiRequest({
                  tenantId: active.tenantId,
                  endpointUrl: active.endpointUrl,
                  caCertPem: effectiveCaPem,
                  serverCertSha256: effectiveCertPin,
                  path: '/v1/org/invites/confirm',
                  body: {
                    enrollmentId: confirmEnrollId.trim(),
                    verificationCode: confirmCode.trim(),
                  },
                })
                if (res.statusCode !== 200) throw adminResponseError(t('cloudInviteConfirmFailed'), res.statusCode, res.body)
                setConfirmEnrollId('')
                setConfirmCode('')
                setNotice(t('cloudActionSuccess'))
              }, 'invites')}
            >
              {t('cloudAdminConfirmMemberBtn')}
            </button>
          </div>
          {feedbackArea === 'invites' && feedback}
        </div>
      )}
      <h4>{t('cloudOrgConnectTitle')}</h4>
      <p className={css.hint}>{t('cloudOrgConnectIntro')}</p>

      <div className={isolated ? css.notice : css.warningBox} data-testid="cloud-isolation-banner">
        <span>{isolationMessage}</span>
        {!isolated && isolation?.reason && <span>{isolation.reason}</span>}
      </div>

      {orgStatus?.draft && (
        <div className={css.notice} data-testid="cloud-saved-draft-banner">
          <span>{`${t('cloudOrgDraftBanner')} ${orgStatus.draft.sourceName}`}</span>
          <div className={css.actions}>
            {orgStatus.connected && (
              <button type="button" onClick={onResumeDraft}>{t('cloudOrgResumeDraft')}</button>
            )}
            <button type="button" disabled={busy} onClick={() => void run(async () => {
              onOrgStatusChange(await actions.clearDraft())
            })}
            >
              {t('cloudOrgDiscardDraft')}
            </button>
          </div>
        </div>
      )}

      {orgStatus?.connected && (
        <div className={css.notice} data-testid="cloud-org-connected-summary">
          <div className={css.metaRow}>
            <strong>
              {orgReachable
                ? t('cloudOrgConnectedBadge')
                : savedConnection
                  ? t(savedStateBadge(savedConnection.state))
                  : t('cloudConnStateReconnecting')}
            </strong>
            <span>{orgStatus.organizationName ?? orgStatus.tenantId}</span>
            <span className={css.badge}>
              {orgStatus.role === 'admin' ? t('cloudOrgRoleAdmin') : t('cloudOrgRoleMember')}
            </span>
            <span>{orgStatus.displayName ?? orgStatus.memberId}</span>
          </div>
          {savedLinux && !adminSession && !savedConnection && (
            <button type="button" disabled={busy || !isolated}
              onClick={() => void run(async () => {
                await acceptNativeEnrollment(await broker.resumeSavedLinux(savedLinux))
              })}>{t('cloudLinuxUnlock')}</button>
          )}
          {orgStatus.publicKeyFingerprint && (
            <span className={css.monoMeta}>
              {`${t('cloudOrgDeviceFingerprint')}: ${orgStatus.publicKeyFingerprint.slice(0, 16)}…`}
            </span>
          )}
          <div className={css.actions}>
            <button type="button" disabled={busy} onClick={() => void run(async () => {
              const next = await actions.revokeOwnDevice('user_revoked_from_desktop')
              if (savedLinux) await broker.disconnectSavedLinux(savedLinux)
              await broker.clearSession(orgStatus.tenantId ?? undefined)
              onAdminSessionChange(null)
              onOrgStatusChange(next)
              if (savedLinux) {
                const updated = await broker.savedLinuxStatus({ connection: savedLinux, reconnect: false }).catch(() => null)
                onSavedConnectionChange?.(updated)
              }
              setNotice(t('cloudActionSuccess'))
            })}
            >
              {t('cloudOrgRevokeOwnDevice')}
            </button>
            <button type="button" disabled={busy} onClick={() => void run(async () => {
              const next = await actions.disconnectOrg()
              if (savedLinux) await broker.disconnectSavedLinux(savedLinux)
              await broker.clearSession(orgStatus.tenantId ?? undefined)
              onAdminSessionChange(null)
              onOrgStatusChange(next)
              if (savedLinux) {
                const updated = await broker.savedLinuxStatus({ connection: savedLinux, reconnect: false }).catch(() => null)
                onSavedConnectionChange?.(updated)
              }
            })}
            >
              {t('cloudOrgDisconnect')}
            </button>
          </div>
        </div>
      )}

      {!imported && <details><summary>{t('cloudPortableInviteManual')}</summary>
        <div className={css.fields}>
          <label>
            <span>{t('cloudEndpointUrl')}</span>
            <input value={endpointUrl} onChange={(e) => { setEndpointUrl(e.target.value); setInspectedInvite(null) }} disabled={busy} />
          </label>
          <label>
            <span>{t('cloudCertPin')}</span>
            <input value={certPin} onChange={(e) => { setCertPin(e.target.value); setInspectedInvite(null) }} disabled={busy} />
          </label>
          <label className={css.full}>
            <span>{t('cloudCaCertPem')}</span>
            <textarea rows={2} value={caCertPem}
              onChange={(e) => { setCaCertPem(e.target.value); setInspectedInvite(null) }} disabled={busy} />
          </label>
        </div></details>}
      <div className={css.fields}>
        <label>
          <span>{t('cloudOrgInviteCode')}</span>
          <input
            value={inviteCode}
            onChange={(e) => { setInviteCode(e.target.value); setInspectedInvite(null) }}
            disabled={busy}
            data-testid="cloud-invite-code-input"
          />
        </label>
        <label>
          <span>{t('cloudOrgDeviceLabel')}</span>
          <input value={deviceLabel} onChange={e => setDeviceLabel(e.target.value)} disabled={busy} />
        </label>
      </div>

      <div className={css.actions}>
        <button
          type="button"
          disabled={busy || !inviteInput?.inviteCode || !inviteInput.endpointUrl}
          onClick={() => void run(async () => {
            if (!inviteInput) return
            const inspected = await actions.inspectInvite(inviteInput)
            setInspectedInvite(inspected)
          })}
        >
          {t('cloudOrgInspectInvite')}
        </button>
        <button
          type="button"
          disabled={busy || !inviteInput?.inviteCode || !inviteInput.endpointUrl || inspectedInvite?.status !== 'pending' || orgStatus?.connected}
          onClick={() => void run(async () => {
            if (!inviteInput) return
            const claimed = await actions.claimInvite({
              ...inviteInput,
              ...(deviceLabel.trim() ? { deviceLabel: deviceLabel.trim() } : {}),
            })
            onOrgStatusChange(claimed.status)
            setNotice(t('cloudOrgVerificationCodePrompt'))
          })}
        >
          {t('cloudOrgClaimInvite')}
        </button>
      </div>

      {imported === 'invalid' && <div className={css.notice} role="alert">{t('cloudPortableInviteInvalid')}</div>}
      {inspectedInvite && (
        <div className={css.notice} data-testid="cloud-verified-invite-card">
          <strong>{t('cloudOrgVerifiedInviteTitle')}</strong>
          <dl className={css.bindingList}>
            <div><dt>{t('cloudOrgNameLabel')}</dt><dd>{inspectedInvite.organizationName}</dd></div>
            <div><dt>{t('cloudOrgIntendedMemberLabel')}</dt><dd>{`${inspectedInvite.intendedDisplayName} (${inspectedInvite.intendedMemberId})`}</dd></div>
            <div><dt>{t('cloudOrgAuthorizedProjectsLabel')}</dt><dd>{inspectedInvite.authorizedProjects.join(', ')}</dd></div>
            <div><dt>{t('cloudOrgInviteStatusLabel')}</dt><dd>{inspectedInvite.status}</dd></div>
            <div><dt>{t('cloudOrgExpiresAtLabel')}</dt><dd>{inspectedInvite.expiresAt}</dd></div>
          </dl>
        </div>
      )}

      {orgStatus?.pendingEnrollment && (
        <div className={css.notice} data-testid="cloud-pending-enrollment-box">
          <span>{t('cloudOrgVerificationCodePrompt')}</span>
          <div className={css.codeRow}>
            <code className={css.codeBox}>{orgStatus.pendingEnrollment.verificationCode}</code>
            <span className={css.monoMeta}>{orgStatus.pendingEnrollment.enrollmentId}</span>
            <button type="button" disabled={busy} onClick={() => void run(async () => {
              const completed = await actions.completeInvite(orgStatus.pendingEnrollment?.enrollmentId)
              onOrgStatusChange(completed)
              setNotice(t('cloudOrgConnectedBadge'))
            })}
            >
              {t('cloudOrgCompleteInvite')}
            </button>
          </div>
        </div>
      )}

      <div className={css.manualSection}>
        <h4>{t('cloudAdminSshTitle')}</h4>
        <p className={css.hint}>{t('cloudAdminSshIntro')}</p>

        <div className={css.notice} data-testid="cloud-admin-session-status">
          <span>
            {adminSession
              ? `${t('cloudAdminSessionActive')} ${adminSession.expiresAt} (${adminSession.memberId})`
              : isolated ? t('cloudAdminSessionInactive') : isolationMessage}
          </span>
        </div>

        <div className={css.fields}>
          <label>
            <span>{t('cloudAdminSshHost')}</span>
            <input value={sshHost} onChange={e => setSshHost(e.target.value)} disabled={busy} />
          </label>
          <label>
            <span>{t('cloudAdminSshPort')}</span>
            <input value={sshPort} onChange={e => setSshPort(e.target.value)} disabled={busy} />
          </label>
          <label>
            <span>{t('cloudAdminSshUser')}</span>
            <input value={sshUser} onChange={e => setSshUser(e.target.value)} disabled={busy} />
          </label>
          <label>
            <span>{t('cloudAdminSshMemberId')}</span>
            <input value={sshMemberId} onChange={e => setSshMemberId(e.target.value)} disabled={busy} />
          </label>
          <label>
            <span>{t('cloudAdminSshIdentityPath')}</span>
            <input value={sshIdentityPath} onChange={e => setSshIdentityPath(e.target.value)} disabled={busy} />
          </label>
        </div>

        <div className={css.actions}>
          <button type="button" disabled={busy || !isolated || !sshHost.trim()} onClick={() => void probeHostKey()}>
            {t('cloudAdminSshProbeHost')}
          </button>
          {hostKeyProbe?.status === 'new_host' && (
            <button type="button" disabled={busy || !isolated} onClick={() => void trustHostKey()}>
              {t('cloudAdminSshTrustHost')}
            </button>
          )}
          <button
            type="button"
            disabled={
              busy || !isolated || !effectiveEndpoint || !effectiveCaPem || !effectiveCertPin
              || !sshHost.trim() || !sshUser.trim() || !sshMemberId.trim()
              || hostKeyProbe?.status === 'mismatch'
            }
            onClick={() => void run(async () => {
              const begun = await actions.beginFirstAdmin({
                endpointUrl: effectiveEndpoint,
                caCertPem: effectiveCaPem,
                serverCertSha256: effectiveCertPin,
                memberId: sshMemberId.trim(),
                ...(deviceLabel.trim() ? { deviceLabel: deviceLabel.trim() } : {}),
              })
              await broker.sshVerifyChallenge({
                host: sshHost.trim(),
                port: parsedSshPort(),
                sshUser: sshUser.trim(),
                ...(sshIdentityPath.trim() ? { identityPath: sshIdentityPath.trim() } : {}),
                tenantId: begun.tenantId,
                challengeId: begun.challengeId,
                nonce: begun.nonce,
                memberId: begun.memberId,
                deviceId: begun.deviceId,
                publicKeyFingerprint: begun.publicKeyFingerprint,
              })
              const exchanged = await broker.exchangeAdminSession({
                endpointUrl: begun.endpointUrl,
                caCertPem: effectiveCaPem,
                serverCertSha256: effectiveCertPin,
                mode: 'first_admin',
                body: {
                  enrollmentId: begun.enrollmentId,
                  challengeId: begun.challengeId,
                  signatureBase64: begun.signatureBase64,
                },
              })
              const payload = firstAdminEnrollmentPayloadSchema.parse(exchanged.enrollment)
              const saved = await actions.saveFirstAdminDevice({
                enrollmentId: begun.enrollmentId,
                tenantId: payload.tenantId,
                organizationName: payload.organizationName,
                member: payload.member,
                device: payload.device,
                deviceToken: payload.deviceToken,
                capabilities: payload.capabilities,
              })
              onOrgStatusChange(saved)
              onAdminSessionChange(exchanged.session)
              setNotice(t('cloudActionSuccess'))
            })}
          >
            {t('cloudAdminFirstEnroll')}
          </button>
          <button
            type="button"
            disabled={
              busy || !isolated || !orgStatus?.connected
              || !effectiveCaPem || !effectiveCertPin
              || !sshHost.trim() || !sshUser.trim()
              || hostKeyProbe?.status === 'mismatch'
            }
            onClick={() => void run(async () => {
              const begun = await actions.beginAdminChallenge()
              await broker.sshVerifyChallenge({
                host: sshHost.trim(),
                port: parsedSshPort(),
                sshUser: sshUser.trim(),
                ...(sshIdentityPath.trim() ? { identityPath: sshIdentityPath.trim() } : {}),
                tenantId: begun.tenantId,
                challengeId: begun.challengeId,
                nonce: begun.nonce,
                memberId: begun.memberId,
                deviceId: begun.deviceId,
                publicKeyFingerprint: begun.publicKeyFingerprint,
              })
              const exchanged = await broker.exchangeAdminSession({
                endpointUrl: begun.endpointUrl,
                caCertPem: effectiveCaPem,
                serverCertSha256: effectiveCertPin,
                mode: 'exchange',
                deviceToken: begun.deviceToken,
                body: {
                  challengeId: begun.challengeId,
                  signatureBase64: begun.signatureBase64,
                },
              })
              onAdminSessionChange(exchanged.session)
              setNotice(t('cloudActionSuccess'))
            })}
          >
            {t('cloudAdminVerifySession')}
          </button>
          {adminSession && (
            <button type="button" disabled={busy} onClick={() => void run(async () => {
              await broker.clearSession(adminSession.tenantId)
              onAdminSessionChange(null)
            })}
            >
              {t('cloudAdminClearSession')}
            </button>
          )}
        </div>


      </div>

      {feedbackArea === 'panel' && feedback}
    </div>
  )
}

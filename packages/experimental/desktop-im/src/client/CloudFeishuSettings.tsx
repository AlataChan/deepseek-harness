/**
 * Registered administrator controls for Linux cloud Feishu ingress setup,
 * credential rotation, status testing, and guided pilot participant DM access grants.
 *
 * @module @deepseek-ai/dsh-experimental-desktop-im/client/CloudFeishuSettings
 */

import { useEffect, useState } from 'react'
import type {
  CloudFeishuParticipantClient,
  CloudInspectResult,
  CloudOrgConnectionSummary,
  CloudParticipantChallengeClient,
  ResidentAdminStatus,
} from '../cloud-publish-schema.ts'
import type { ImLocaleKey } from './locales.ts'
import type {
  CloudFeishuStatusClient,
  NativeAdminBrokerClient,
  RedactedAdminSessionClient,
  SavedLinuxConnection,
} from './native-broker.ts'
import { createNativeFeishuActions, type FeishuOwnershipActions } from './native-feishu.ts'
import css from './ImSettings.module.css'

type Translate = (key: ImLocaleKey) => string

function mapFeishuFailure(error: unknown, t: Translate): { readonly text: string; readonly versionMismatch: boolean } {
  const code = error instanceof Error ? error.message : String(error)
  if (code.includes('ADMIN_CONFIRMATION_CANCELLED')) {
    return { text: t('cloudFeishuErrCancelled'), versionMismatch: false }
  }
  if (code.includes('ADMIN_SESSION_REQUIRED')) {
    return { text: t('cloudFeishuVerifyAdmin'), versionMismatch: false }
  }
  if (code.includes('version_mismatch')) {
    return { text: t('cloudFeishuErrVersionMismatch'), versionMismatch: true }
  }
  if (code.includes('restored_previous_configuration')) {
    if (code.includes('feishu_event_permissions')) {
      return { text: `${t('cloudFeishuErrRestored')} ${t('cloudFeishuErrPermissions')}`, versionMismatch: false }
    }
    if (code.includes('invalid_credentials')) {
      return { text: `${t('cloudFeishuErrRestored')} ${t('cloudFeishuErrInvalidCreds')}`, versionMismatch: false }
    }
    return { text: t('cloudFeishuErrRestored'), versionMismatch: false }
  }
  if (code.includes('invalid_credentials') || code.includes('invalid_domain')) {
    return { text: t('cloudFeishuErrInvalidCreds'), versionMismatch: false }
  }
  if (code.includes('feishu_event_permissions')) {
    return { text: t('cloudFeishuErrPermissions'), versionMismatch: false }
  }
  if (code.includes('ssh_privilege_unavailable')) {
    return { text: t('cloudFeishuErrSshPrivilege'), versionMismatch: false }
  }
  if (code.includes('listener_ownership_conflict')) {
    return { text: t('cloudFeishuErrOwnershipConflict'), versionMismatch: false }
  }
  if (code.includes('uncertain_apply')) {
    return { text: t('cloudFeishuErrUncertain'), versionMismatch: false }
  }
  if (code.includes('recovery_required')) {
    return { text: t('cloudFeishuErrRecovery'), versionMismatch: false }
  }
  if (code.includes('not_configured')) {
    return { text: t('cloudFeishuErrNotConfigured'), versionMismatch: false }
  }
  return { text: t('cloudFeishuErrGeneric'), versionMismatch: false }
}

function websocketLabel(
  ws: 'connected' | 'connecting' | 'disconnected' | 'stopped' | 'not_configured' | 'unknown' | undefined,
  t: Translate,
): string {
  switch (ws) {
    case 'connected': return t('cloudFeishuStateOk')
    case 'connecting': return t('cloudFeishuStateConnecting')
    case 'not_configured': return t('cloudFeishuStateMissing')
    case 'disconnected':
    case 'stopped':
    case 'unknown':
    case undefined:
      return t('cloudFeishuStateFailed')
  }
}

/**
 * Administrator controls to configure, repair/rotate, and test cloud Feishu ingress on Linux.
 * App Secret is never collected in WebView state; it is prompted exclusively by native macOS.
 *
 * @param props - Saved Linux connection, org metadata, live inspect state, ownership interlocks, and handlers.
 * @returns Cloud Feishu ingress configuration card.
 */
export function CloudFeishuSettings({
  connection,
  orgStatus,
  inspectData,
  localStatus,
  broker,
  isolated,
  busy,
  ensureAdminSession,
  ownership,
  onTransferLocalOwnership,
  onCompleted,
  onOpenServerUpdate,
  t,
}: {
  connection: SavedLinuxConnection
  orgStatus: CloudOrgConnectionSummary
  inspectData: CloudInspectResult | null
  localStatus: ResidentAdminStatus | null
  broker: NativeAdminBrokerClient
  isolated: boolean
  busy: boolean
  ensureAdminSession: () => Promise<RedactedAdminSessionClient | null>
  ownership: FeishuOwnershipActions
  onTransferLocalOwnership: (appId: string) => Promise<void>
  onCompleted: (result: CloudFeishuStatusClient, session: RedactedAdminSessionClient) => Promise<void>
  onOpenServerUpdate: () => void
  t: Translate
}) {
  const configuredAppId = inspectData?.feishuListener.configuredAppId ?? ''
  const [appId, setAppId] = useState(configuredAppId)
  const [domain, setDomain] = useState<'https://open.feishu.cn' | 'https://open.larksuite.com'>('https://open.feishu.cn')
  const [lastResult, setLastResult] = useState<CloudFeishuStatusClient | null>(null)
  const [working, setWorking] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [needsServerUpdate, setNeedsServerUpdate] = useState(false)

  useEffect(() => {
    if (configuredAppId && !appId) {
      setAppId(configuredAppId)
    }
  }, [configuredAppId, appId])

  const trimmedAppId = appId.trim()
  const effectiveAppId = trimmedAppId || configuredAppId
  const localOwnsApp = effectiveAppId !== ''
    && localStatus?.localFeishuAppId === effectiveAppId
    && (localStatus.localFeishuEnabled || localStatus.localFeishuPairingActive)
  const hasConfiguredIngress = lastResult?.configured ?? Boolean(configuredAppId)

  const displayedCreds = lastResult
    ? (lastResult.credentials === 'verified' ? t('cloudFeishuStateOk') : t('cloudFeishuStateMissing'))
    : configuredAppId
      ? t('cloudFeishuStateOk')
      : t('cloudFeishuStateMissing')
  const displayedPlatform = lastResult
    ? (lastResult.platformConnectivity === 'verified' ? t('cloudFeishuStateOk') : t('cloudFeishuStateMissing'))
    : inspectData?.feishuListener.verification === 'verified' && inspectData.feishuListener.listenerState === 'active'
      ? t('cloudFeishuStateOk')
      : t('cloudFeishuStateMissing')
  const displayedWs = lastResult
    ? websocketLabel(lastResult.websocket, t)
    : inspectData?.feishuListener.websocketState
      ? websocketLabel(inspectData.feishuListener.websocketState, t)
      : inspectData?.feishuListener.listenerState === 'active'
        ? t('cloudFeishuStateOk')
        : t('cloudFeishuStateMissing')
  const displayedRoute = lastResult
    ? (lastResult.configured
      ? t(lastResult.routeReadiness === 'ready' ? 'cloudFeishuStateOk' : 'cloudFeishuStateFailed')
      : t('cloudFeishuStateMissing'))
    : inspectData?.feishuListener.verification === 'verified'
      ? t('cloudFeishuStateOk')
      : t('cloudFeishuStateFailed')
  const displayedBot = lastResult?.botOpenId ?? inspectData?.feishuListener.botOpenId ?? '—'

  const execute = async (action: 'test' | 'configure' | 'rotate') => {
    setWorking(true)
    setNotice(null)
    setErrorText(null)
    setNeedsServerUpdate(false)
    try {
      const session = await ensureAdminSession()
      if (!session) {
        setErrorText(t('cloudFeishuVerifyAdmin'))
        return
      }
      const feishuActions = createNativeFeishuActions(broker, session, orgStatus, ownership)
      const result = await feishuActions.manageCloudFeishu({
        action,
        ...(effectiveAppId ? { appId: effectiveAppId } : {}),
        domain,
      })
      setLastResult(result)
      if (result.appId !== null) setAppId(result.appId)
      await onCompleted(result, session)
      if (!result.configured) {
        setNotice(t('cloudFeishuErrNotConfigured'))
        return
      }
      if (action === 'test' && (result.websocket !== 'connected' || result.routeReadiness !== 'ready')) {
        setNotice(t('cloudFeishuTestNotReady'))
        return
      }
      setNotice(t(
        action === 'configure'
          ? 'cloudFeishuConfiguredNotice'
          : action === 'rotate'
            ? 'cloudFeishuRotatedNotice'
            : 'cloudFeishuTestedNotice',
      ))
    } catch (error) {
      const mapped = mapFeishuFailure(error, t)
      setErrorText(mapped.text)
      setNeedsServerUpdate(mapped.versionMismatch)
    } finally {
      setWorking(false)
    }
  }

  const disabled = busy || working || !isolated

  return (
    <section className={css.panel} data-testid="cloud-feishu-admin-section">
      <h4>{t('cloudFeishuAdminHeading')}</h4>
      <p className={css.hint}>{t('cloudFeishuAdminIntro')}</p>
      <dl className={css.bindingList} data-testid="cloud-feishu-status-summary">
        <div>
          <dt>{t('cloudFeishuAdminOrgLabel')}</dt>
          <dd>{`${orgStatus.organizationName ?? connection.tenantId} (${connection.tenantId})`}</dd>
        </div>
        <div>
          <dt>{t('cloudFeishuStatusCredentials')}</dt>
          <dd>{displayedCreds}</dd>
        </div>
        <div>
          <dt>{t('cloudFeishuStatusPlatform')}</dt>
          <dd>{displayedPlatform}</dd>
        </div>
        <div>
          <dt>{t('cloudFeishuStatusWebsocket')}</dt>
          <dd>{displayedWs}</dd>
        </div>
        <div>
          <dt>{t('cloudFeishuStatusRoute')}</dt>
          <dd>{displayedRoute}</dd>
        </div>
        <div>
          <dt>{t('cloudFeishuStatusBot')}</dt>
          <dd>{displayedBot}</dd>
        </div>
      </dl>

      <div className={css.fields}>
        <label>
          <span>{t('cloudBindingAppId')}</span>
          <input
            value={appId}
            disabled={disabled}
            onChange={(event) => { setAppId(event.target.value) }}
            data-testid="cloud-feishu-app-id-input"
          />
        </label>
        <label>
          <span>{t('cloudFeishuAdminDomainLabel')}</span>
          <select
            value={domain}
            disabled={disabled}
            onChange={(event) => {
              const value = event.target.value
              if (value === 'https://open.feishu.cn' || value === 'https://open.larksuite.com') {
                setDomain(value)
              }
            }}
            data-testid="cloud-feishu-domain-select"
          >
            <option value="https://open.feishu.cn">{t('cloudFeishuDomainCn')}</option>
            <option value="https://open.larksuite.com">{t('cloudFeishuDomainIntl')}</option>
          </select>
        </label>
      </div>

      {localOwnsApp && (
        <div className={css.warningBox} role="status" data-testid="cloud-feishu-local-conflict">
          <span>{t('cloudOwnershipLocalActive')}</span>
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              setWorking(true)
              setErrorText(null)
              void onTransferLocalOwnership(effectiveAppId)
                .then(() => { setNotice(t('cloudActionSuccess')) })
                .catch((err: unknown) => { setErrorText(err instanceof Error ? err.message : t('cloudActionError')) })
                .finally(() => { setWorking(false) })
            }}
          >
            {t('cloudTransferOwnership')}
          </button>
        </div>
      )}

      <div className={css.actions}>
        <button
          type="button"
          disabled={disabled || !trimmedAppId || localOwnsApp}
          onClick={() => void execute('configure')}
          data-testid="cloud-feishu-configure-btn"
        >
          {t('cloudFeishuAdminConfigureBtn')}
        </button>
        {hasConfiguredIngress && (
          <button
            type="button"
            disabled={disabled || !effectiveAppId || localOwnsApp}
            onClick={() => void execute('rotate')}
            data-testid="cloud-feishu-rotate-btn"
          >
            {t('cloudFeishuAdminRotateBtn')}
          </button>
        )}
        <button
          type="button"
          disabled={disabled}
          onClick={() => void execute('test')}
          data-testid="cloud-feishu-test-btn"
        >
          {t('cloudFeishuAdminTestBtn')}
        </button>
      </div>

      {notice && <p role="status" data-testid="cloud-feishu-admin-notice">{notice}</p>}
      {errorText && (
        <div className={css.warningBox} role="alert" data-testid="cloud-feishu-admin-error">
          <span>{errorText}</span>
          {needsServerUpdate && (
            <button type="button" onClick={onOpenServerUpdate} data-testid="cloud-feishu-open-update-btn">
              {t('cloudFeishuErrOpenUpdateBtn')}
            </button>
          )}
        </div>
      )}
    </section>
  )
}

/**
 * Guided 1:1 private-DM verification and per-user Feishu access grant management for pilot users.
 *
 * @param props - Organization metadata, live inspect state, broker, ownership interlocks, and selection callbacks.
 * @returns Participant verification and grant list panel.
 */
export function CloudFeishuParticipantsSection({
  orgStatus,
  inspectData,
  projectCode,
  appId,
  broker,
  isolated,
  busy,
  ensureAdminSession,
  ownership,
  onInspectUpdated,
  onSelectForGroupBinding,
  t,
}: {
  orgStatus: CloudOrgConnectionSummary
  inspectData: CloudInspectResult | null
  projectCode: string
  appId: string
  broker: NativeAdminBrokerClient
  isolated: boolean
  busy: boolean
  ensureAdminSession: () => Promise<RedactedAdminSessionClient | null>
  ownership: FeishuOwnershipActions
  onInspectUpdated: (snapshot: CloudInspectResult) => void
  onSelectForGroupBinding: (participant: CloudFeishuParticipantClient) => void
  t: Translate
}) {
  const [label, setLabel] = useState('')
  const [activeChallenge, setActiveChallenge] = useState<CloudParticipantChallengeClient | null>(null)
  const [challengeCode, setChallengeCode] = useState<string | null>(null)
  const [working, setWorking] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [errorText, setErrorText] = useState<string | null>(null)

  const effectiveAppId = appId.trim() || inspectData?.feishuListener.configuredAppId || ''
  const effectiveProject = projectCode.trim() || orgStatus.authorizedProjects[0] || ''
  const participants = inspectData?.participants ?? []
  const disabled = busy || working || !isolated

  const runWithAdmin = async (work: (actions: ReturnType<typeof createNativeFeishuActions>) => Promise<void>) => {
    setWorking(true)
    setNotice(null)
    setErrorText(null)
    try {
      const session = await ensureAdminSession()
      if (!session) {
        setErrorText(t('cloudFeishuVerifyAdmin'))
        return
      }
      const feishuActions = createNativeFeishuActions(broker, session, orgStatus, ownership)
      await work(feishuActions)
    } catch (error) {
      setErrorText(error instanceof Error && error.message.trim() !== '' ? error.message : t('cloudActionError'))
    } finally {
      setWorking(false)
    }
  }

  return (
    <section className={css.panel} data-testid="cloud-feishu-participants-section">
      <h4>{t('cloudParticipantsHeading')}</h4>
      <p className={css.hint}>{t('cloudParticipantsIntro')}</p>

      <div className={css.fields}>
        <label>
          <span>{t('cloudParticipantLabelField')}</span>
          <input
            value={label}
            placeholder={t('cloudParticipantLabelPlaceholder')}
            disabled={disabled}
            onChange={(event) => { setLabel(event.target.value) }}
            data-testid="cloud-participant-label-input"
          />
        </label>
      </div>

      <div className={css.actions}>
        <button
          type="button"
          disabled={disabled || !effectiveAppId || !effectiveProject || !label.trim()}
          data-testid="cloud-participant-begin-btn"
          onClick={() => void runWithAdmin(async (feishuActions) => {
            const started = await feishuActions.beginParticipantVerification({
              appId: effectiveAppId,
              projectCode: effectiveProject,
              label: label.trim(),
            })
            setActiveChallenge(started.challenge)
            setChallengeCode(started.code)
          })}
        >
          {t('cloudParticipantBeginBtn')}
        </button>

        {activeChallenge && (activeChallenge.status === 'pending' || activeChallenge.status === 'captured') && (
          <>
            <button
              type="button"
              disabled={disabled}
              data-testid="cloud-participant-poll-btn"
              onClick={() => void runWithAdmin(async (feishuActions) => {
                const updated = await feishuActions.getParticipantVerificationStatus(activeChallenge.challengeId)
                setActiveChallenge(updated)
              })}
            >
              {t('cloudParticipantPollBtn')}
            </button>
            <button
              type="button"
              disabled={disabled}
              data-testid="cloud-participant-cancel-btn"
              onClick={() => void runWithAdmin(async (feishuActions) => {
                const cancelled = await feishuActions.cancelParticipantVerification(activeChallenge.challengeId)
                setActiveChallenge(cancelled)
                setChallengeCode(null)
              })}
            >
              {t('cloudParticipantCancelBtn')}
            </button>
          </>
        )}
      </div>

      {challengeCode && activeChallenge?.status === 'pending' && (
        <div className={css.notice} role="status" data-testid="cloud-participant-code-box">
          <p>{t('cloudParticipantCodePrompt')}</p>
          <code className={css.codeBox}>{challengeCode}</code>
        </div>
      )}

      {activeChallenge?.status === 'captured' && activeChallenge.capturedPerson && activeChallenge.capturedChatId && (
        <div className={css.notice} role="status" data-testid="cloud-participant-captured-box">
          <dl className={css.bindingList}>
            <div>
              <dt>{t('cloudParticipantCapturedLabel')}</dt>
              <dd>{`${activeChallenge.label} · ${activeChallenge.capturedPerson.value} · ${activeChallenge.capturedChatId}`}</dd>
            </div>
          </dl>
          <div className={css.actions}>
            <button
              type="button"
              disabled={disabled}
              data-testid="cloud-participant-confirm-btn"
              onClick={() => void runWithAdmin(async (feishuActions) => {
                const confirmed = await feishuActions.confirmParticipantGrant({
                  challengeId: activeChallenge.challengeId,
                })
                setActiveChallenge(confirmed.challenge)
                setChallengeCode(null)
                setLabel('')
                onInspectUpdated(await feishuActions.inspect())
                setNotice(t('cloudParticipantGrantSuccess'))
              })}
            >
              {t('cloudParticipantConfirmBtn')}
            </button>
          </div>
        </div>
      )}

      {participants.length === 0
        ? <small className={css.hint}>{t('cloudParticipantEmpty')}</small>
        : (
          <ul className={css.issueList} data-testid="cloud-participant-list">
            {participants.map(participant => (
              <li key={participant.grantId} data-testid={`cloud-participant-row-${participant.grantId}`}>
                <span>
                  {`${participant.label} (${participant.person.value} · ${participant.dmChatId}) · ${t(
                    participant.status === 'active' ? 'cloudParticipantActiveBadge' : 'cloudParticipantRevokedBadge',
                  )}`}
                </span>
                {participant.status === 'active' && (
                  <span className={css.actions}>
                    <button
                      type="button"
                      disabled={disabled}
                      data-testid={`cloud-participant-use-group-${participant.grantId}`}
                      onClick={() => { onSelectForGroupBinding(participant) }}
                    >
                      {t('cloudParticipantUseForGroupBtn')}
                    </button>
                    <button
                      type="button"
                      disabled={disabled}
                      data-testid={`cloud-participant-revoke-${participant.grantId}`}
                      onClick={() => void runWithAdmin(async (feishuActions) => {
                        await feishuActions.revokeParticipantGrant({
                          grantId: participant.grantId,
                          label: participant.label,
                          reason: 'revoked_from_desktop',
                        })
                        onInspectUpdated(await feishuActions.inspect())
                        setNotice(t('cloudParticipantRevokeSuccess'))
                      })}
                    >
                      {t('cloudParticipantRevokeBtn')}
                    </button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}

      {notice && <p role="status" data-testid="cloud-participant-notice">{notice}</p>}
      {errorText && <p role="alert" data-testid="cloud-participant-error">{errorText}</p>}
    </section>
  )
}

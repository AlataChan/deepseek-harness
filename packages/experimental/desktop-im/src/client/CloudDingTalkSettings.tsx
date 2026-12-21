/** Desktop administrator controls for Linux DingTalk Stream onboarding, route policy, and member/group challenges. */
import { useCallback, useEffect, useState } from 'react'
import type { ImSnapshot } from '../types.ts'
import type {
  CloudDingTalkOrgStatusClient,
  CloudOrgConnectionSummary,
  CloudPhaseCReadinessClient,
} from '../cloud-publish-schema.ts'
import type { ImLocaleKey } from './locales.ts'
import type {
  AdminConfirmationSpecClient,
  CloudDingTalkStatusClient,
  NativeAdminBrokerClient,
  RedactedAdminSessionClient,
  SavedLinuxConnection,
} from './native-broker.ts'
import css from './ImSettings.module.css'

type Translate = (key: ImLocaleKey) => string

const fields = [
  ['clientId', 'cloudDingTalkClientId'],
  ['corpId', 'cloudDingTalkCorpId'],
  ['senderId', 'cloudDingTalkSenderId'],
  ['conversationId', 'cloudDingTalkConversationId'],
  ['robotCode', 'cloudDingTalkRobotCode'],
] as const

const initial = { clientId: '', corpId: '', senderId: '', conversationId: '', robotCode: '' }

function failureKey(error: unknown): ImLocaleKey {
  const code = error instanceof Error ? error.message : String(error)
  if (code.includes('ADMIN_CONFIRMATION_CANCELLED')) return 'cloudDingTalkCancelled'
  if (code.includes('ADMIN_SESSION_REQUIRED')) return 'cloudDingTalkVerifyAdmin'
  if (code.includes('restored_previous_configuration')) return 'cloudDingTalkRestored'
  if (code.includes('version_mismatch')) return 'cloudDingTalkUpdateRequired'
  if (code.includes('invalid_credentials')) return 'cloudDingTalkInvalid'
  if (code.includes('listener_ownership_conflict')) return 'cloudDingTalkLocalConflict'
  if (code.includes('ssh_privilege_unavailable')) return 'cloudDingTalkSshPrivilege'
  if (code.includes('uncertain_apply')) return 'cloudDingTalkUncertain'
  return 'cloudDingTalkFailed'
}

interface PendingChallengeView {
  readonly challengeId: string
  readonly verificationCode: string
  readonly instruction: string
  readonly status: string
  readonly capturedSummary: string | null
}

/**
 * Present DingTalk Stream onboarding, route qualification toggles, challenge-bound member
 * authorization, and bound group routes on the saved Linux server.
 *
 * @param props - Connection, broker, administrator verification, optional org status/readiness, and locale.
 * @returns Cloud DingTalk administration section.
 */
export function CloudDingTalkSettings({
  connection,
  broker,
  available,
  busy,
  localDingTalk,
  orgStatus,
  phaseCReadiness,
  getDingTalkOrgStatus,
  ensureAdminSession,
  onOpenServerUpdate,
  t,
}: {
  connection: SavedLinuxConnection
  broker: NativeAdminBrokerClient
  available: boolean
  busy: boolean
  localDingTalk?: ImSnapshot | undefined
  orgStatus?: CloudOrgConnectionSummary | null | undefined
  phaseCReadiness?: CloudPhaseCReadinessClient | null | undefined
  getDingTalkOrgStatus?: (() => Promise<CloudDingTalkOrgStatusClient>) | undefined
  ensureAdminSession: () => Promise<RedactedAdminSessionClient | null>
  onOpenServerUpdate: () => void
  t: Translate
}) {
  const [binding, setBinding] = useState(initial)
  const [allowGroupOriginalReply, setAllowGroupOriginalReply] = useState(false)
  const [proactiveDeliveryEnabled, setProactiveDeliveryEnabled] = useState(false)
  const [working, setWorking] = useState(false)
  const [result, setResult] = useState<CloudDingTalkStatusClient | null>(null)
  const [orgDtStatus, setOrgDtStatus] = useState<CloudDingTalkOrgStatusClient | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [errorKey, setErrorKey] = useState<ImLocaleKey | null>(null)
  const [errorDetail, setErrorDetail] = useState<string | null>(null)

  const [memberProject, setMemberProject] = useState(orgStatus?.authorizedProjects[0] ?? 'proj-a')
  const [memberLabel, setMemberLabel] = useState('')
  const [memberIdOpt, setMemberIdOpt] = useState('')
  const [memberChallenge, setMemberChallenge] = useState<PendingChallengeView | null>(null)

  const [groupProject, setGroupProject] = useState(orgStatus?.authorizedProjects[0] ?? 'proj-a')
  const [groupPolicy, setGroupPolicy] = useState<'dm_only' | 'group_reply'>('dm_only')
  const [groupChallenge, setGroupChallenge] = useState<PendingChallengeView | null>(null)

  const clientId = binding.clientId.trim()
  const corpId = binding.corpId.trim()
  const senderId = binding.senderId.trim()
  const conversationId = binding.conversationId.trim()
  const robotCode = binding.robotCode.trim()
  const localConfig = localDingTalk?.config
  const localPairing = localDingTalk?.pairing
  const localOwnsApp = clientId !== '' && (
    (localConfig?.appId === clientId && (localDingTalk?.enabled === true || localDingTalk?.phase === 'connecting' || localDingTalk?.phase === 'connected'))
    || (localPairing?.appId === clientId && (localPairing.status === 'listening' || localPairing.status === 'matched'))
  )
  const disabled = !available || busy || working
  const partialLegacyIds = (senderId !== '') !== (conversationId !== '')

  const refreshOrgDingTalk = useCallback(async () => {
    if (!getDingTalkOrgStatus) return
    try {
      const next = await getDingTalkOrgStatus()
      setOrgDtStatus(next)
      if (next.routeConfig) {
        const cfg = next.routeConfig
        setBinding(curr => ({
          ...curr,
          clientId: curr.clientId || cfg.clientId,
          corpId: curr.corpId || cfg.corpId,
          robotCode: curr.robotCode || cfg.robotCode || '',
        }))
        setAllowGroupOriginalReply(cfg.allowGroupOriginalReply)
        setProactiveDeliveryEnabled(cfg.proactiveDeliveryQualified)
      }
    } catch {
      // Non-fatal on older Linux hosts without Phase C DingTalk org routes.
    }
  }, [getDingTalkOrgStatus])

  useEffect(() => {
    void refreshOrgDingTalk()
  }, [refreshOrgDingTalk])

  const execute = async (action: 'test' | 'configure') => {
    setWorking(true)
    setErrorKey(null)
    setErrorDetail(null)
    setNotice(null)
    try {
      const session = await ensureAdminSession()
      if (!session) {
        setErrorKey('cloudDingTalkVerifyAdmin')
        return
      }
      const receipt = await broker.cloudDingTalk(action === 'test'
        ? { action, connection }
        : {
          action,
          connection,
          clientId,
          corpId,
          ...(senderId !== '' && conversationId !== '' ? { senderId, conversationId } : {}),
          ...(allowGroupOriginalReply ? { allowGroupOriginalReply: true } : {}),
          ...(proactiveDeliveryEnabled ? { proactiveDeliveryEnabled: true } : {}),
          ...(robotCode !== '' ? { robotCode } : {}),
        })
      setResult(receipt)
      setBinding(curr => ({
        clientId: receipt.clientId ?? curr.clientId,
        corpId: receipt.corpId ?? curr.corpId,
        senderId: receipt.senderId ?? curr.senderId,
        conversationId: receipt.conversationId ?? curr.conversationId,
        robotCode: receipt.robotCode ?? curr.robotCode,
      }))
      setAllowGroupOriginalReply(receipt.allowGroupOriginalReply)
      setProactiveDeliveryEnabled(receipt.proactiveDeliveryEnabled)
      await refreshOrgDingTalk()
    } catch (error) {
      setErrorKey(failureKey(error))
    } finally {
      setWorking(false)
    }
  }

  const callBrokerAdmin = async (path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const session = await ensureAdminSession()
    if (!session) throw new Error('ADMIN_SESSION_REQUIRED')
    const res = await broker.adminApiRequest({
      tenantId: connection.tenantId,
      endpointUrl: connection.endpointUrl,
      caCertPem: orgStatus?.caCertPem ?? undefined,
      serverCertSha256: connection.serverCertSha256,
      path,
      body,
    })
    if (res.statusCode !== 200) {
      const msg = typeof res.body === 'object' && res.body !== null && 'message' in res.body && typeof res.body.message === 'string'
        ? res.body.message
        : t('cloudDingTalkFailed')
      throw new Error(msg)
    }
    return typeof res.body === 'object' && res.body !== null ? res.body as Record<string, unknown> : {}
  }

  const callBrokerPrivileged = async (
    path: string,
    body: Record<string, unknown>,
    action: AdminConfirmationSpecClient['action'],
    requestId: string,
    audienceSummary: string,
  ): Promise<Record<string, unknown>> => {
    const session = await ensureAdminSession()
    if (!session) throw new Error('ADMIN_SESSION_REQUIRED')
    const res = await broker.privilegedRequest({
      tenantId: connection.tenantId,
      endpointUrl: connection.endpointUrl,
      caCertPem: orgStatus?.caCertPem ?? undefined,
      serverCertSha256: connection.serverCertSha256,
      path,
      body,
      confirmation: {
        action,
        organizationName: orgStatus?.organizationName ?? session.organizationName,
        requestId,
        audienceSummary,
      },
    })
    if (res.statusCode !== 200) {
      const msg = typeof res.body === 'object' && res.body !== null && 'message' in res.body && typeof res.body.message === 'string'
        ? res.body.message
        : t('cloudDingTalkFailed')
      throw new Error(msg)
    }
    return typeof res.body === 'object' && res.body !== null ? res.body as Record<string, unknown> : {}
  }

  const handleSaveRoutePolicy = async () => {
    setWorking(true)
    setErrorKey(null)
    setErrorDetail(null)
    setNotice(null)
    try {
      await callBrokerPrivileged(
        '/v1/admin/dingtalk/route/configure',
        {
          clientId,
          corpId,
          enabled: true,
          allowGroupOriginalReply,
          proactiveDeliveryQualified: proactiveDeliveryEnabled,
          robotCode: robotCode !== '' ? robotCode : null,
        },
        'configure_dingtalk_route',
        clientId,
        `${clientId} · ${corpId}`,
      )
      setNotice(t('cloudDingTalkRouteSavedNotice'))
      await refreshOrgDingTalk()
    } catch (error) {
      setErrorDetail(error instanceof Error ? error.message : t('cloudDingTalkFailed'))
    } finally {
      setWorking(false)
    }
  }

  const handleBeginMemberChallenge = async () => {
    setWorking(true)
    setErrorDetail(null)
    try {
      const res = await callBrokerAdmin('/v1/admin/dingtalk/participants/begin', {
        projectCode: memberProject.trim(),
        label: memberLabel.trim(),
        ...(memberIdOpt.trim() !== '' ? { memberId: memberIdOpt.trim() } : {}),
      })
      const ch = res.challenge as { challengeId: string; status: string }
      setMemberChallenge({
        challengeId: ch.challengeId,
        verificationCode: typeof res.verificationCode === 'string' ? res.verificationCode : '',
        instruction: typeof res.instruction === 'string' ? res.instruction : '',
        status: ch.status,
        capturedSummary: null,
      })
    } catch (error) {
      setErrorDetail(error instanceof Error ? error.message : t('cloudDingTalkFailed'))
    } finally {
      setWorking(false)
    }
  }

  const handlePollMemberChallenge = async () => {
    if (!memberChallenge) return
    setWorking(true)
    setErrorDetail(null)
    try {
      const res = await callBrokerAdmin('/v1/admin/dingtalk/participants/status', {
        challengeId: memberChallenge.challengeId,
      })
      const ch = res.challenge as {
        status: string
        capturedSenderId?: string | null
        capturedConversationId?: string | null
      }
      setMemberChallenge(prev => prev ? {
        ...prev,
        status: ch.status,
        capturedSummary: ch.capturedSenderId ? `${ch.capturedSenderId} · ${ch.capturedConversationId ?? ''}` : null,
      } : null)
    } catch (error) {
      setErrorDetail(error instanceof Error ? error.message : t('cloudDingTalkFailed'))
    } finally {
      setWorking(false)
    }
  }

  const handleConfirmMemberChallenge = async () => {
    if (!memberChallenge) return
    setWorking(true)
    setErrorDetail(null)
    try {
      await callBrokerPrivileged(
        '/v1/admin/dingtalk/participants/confirm',
        { challengeId: memberChallenge.challengeId },
        'grant_dingtalk_participant',
        memberChallenge.challengeId,
        memberChallenge.capturedSummary ?? memberChallenge.challengeId,
      )
      setMemberChallenge(null)
      setMemberLabel('')
      await refreshOrgDingTalk()
    } catch (error) {
      setErrorDetail(error instanceof Error ? error.message : t('cloudDingTalkFailed'))
    } finally {
      setWorking(false)
    }
  }

  const handleRevokeMember = async (grantId: string, label: string) => {
    setWorking(true)
    setErrorDetail(null)
    try {
      await callBrokerPrivileged(
        '/v1/admin/dingtalk/participants/revoke',
        { grantId },
        'revoke_dingtalk_participant',
        grantId,
        label,
      )
      await refreshOrgDingTalk()
    } catch (error) {
      setErrorDetail(error instanceof Error ? error.message : t('cloudDingTalkFailed'))
    } finally {
      setWorking(false)
    }
  }

  const handleBeginGroupChallenge = async () => {
    setWorking(true)
    setErrorDetail(null)
    try {
      const res = await callBrokerAdmin('/v1/admin/dingtalk/group-binding/begin', {
        projectCode: groupProject.trim(),
        recipientPolicy: groupPolicy,
        groupReadable: false,
      })
      const ch = res.challenge as { challengeId: string; status: string }
      setGroupChallenge({
        challengeId: ch.challengeId,
        verificationCode: typeof res.verificationCode === 'string' ? res.verificationCode : '',
        instruction: typeof res.instruction === 'string' ? res.instruction : '',
        status: ch.status,
        capturedSummary: null,
      })
    } catch (error) {
      setErrorDetail(error instanceof Error ? error.message : t('cloudDingTalkFailed'))
    } finally {
      setWorking(false)
    }
  }

  const handlePollGroupChallenge = async () => {
    if (!groupChallenge) return
    setWorking(true)
    setErrorDetail(null)
    try {
      const res = await callBrokerAdmin('/v1/admin/dingtalk/group-binding/status', {
        challengeId: groupChallenge.challengeId,
      })
      const ch = res.challenge as { status: string; capturedConversationId?: string | null }
      setGroupChallenge(prev => prev ? {
        ...prev,
        status: ch.status,
        capturedSummary: ch.capturedConversationId ?? null,
      } : null)
    } catch (error) {
      setErrorDetail(error instanceof Error ? error.message : t('cloudDingTalkFailed'))
    } finally {
      setWorking(false)
    }
  }

  const handleConfirmGroupChallenge = async () => {
    if (!groupChallenge) return
    setWorking(true)
    setErrorDetail(null)
    try {
      await callBrokerPrivileged(
        '/v1/admin/dingtalk/group-binding/confirm',
        { challengeId: groupChallenge.challengeId },
        'confirm_dingtalk_group',
        groupChallenge.challengeId,
        groupChallenge.capturedSummary ?? groupChallenge.challengeId,
      )
      setGroupChallenge(null)
      await refreshOrgDingTalk()
    } catch (error) {
      setErrorDetail(error instanceof Error ? error.message : t('cloudDingTalkFailed'))
    } finally {
      setWorking(false)
    }
  }

  const handleRevokeGroup = async (routeId: string, conversationId: string) => {
    setWorking(true)
    setErrorDetail(null)
    try {
      await callBrokerPrivileged(
        '/v1/admin/dingtalk/group-binding/revoke',
        { routeId },
        'revoke_dingtalk_group',
        routeId,
        conversationId,
      )
      await refreshOrgDingTalk()
    } catch (error) {
      setErrorDetail(error instanceof Error ? error.message : t('cloudDingTalkFailed'))
    } finally {
      setWorking(false)
    }
  }

  const dtReadiness = phaseCReadiness?.channels.dingtalk
  const hasActiveDmGrantForGroupProject = Boolean(
    orgDtStatus?.participants.some(
      grant => grant.status === 'active' && grant.projectCode === groupProject.trim(),
    ),
  )
  const statusKey = result?.listenerState === 'active' || orgDtStatus?.listenerState === 'active'
    ? 'cloudDingTalkReady'
    : (result?.configured === true || Boolean(orgDtStatus?.routeConfig)) ? 'cloudDingTalkStopped' : 'cloudDingTalkNotConfigured'

  return (
    <section className={css.panel} data-testid="cloud-dingtalk-admin-section">
      <h4>{t('cloudDingTalkHeading')}</h4>
      <p className={css.hint}>{t('cloudDingTalkIntro')}</p>
      <p className={css.hint}>{t('cloudDingTalkModeOrgHint')}</p>

      <div className={css.manualSection} data-testid="cloud-dingtalk-feature-qualification">
        <h5>{t('cloudDingTalkFeatureHeading')}</h5>
        <div className={css.monoMeta}>
          {`${t('cloudDingTalkFeatureDm')} ${dtReadiness?.textDmQualified ? t('cloudDingTalkQualified') : t('cloudDingTalkNotQualified')}`}
        </div>
        <div className={css.monoMeta}>
          {`${t('cloudDingTalkFeatureGroup')} ${dtReadiness?.groupOriginalReplyQualified ? t('cloudDingTalkQualified') : t('cloudDingTalkNotQualified')}`}
        </div>
        <div className={css.monoMeta}>
          {`${t('cloudDingTalkFeatureProactive')} ${dtReadiness?.proactiveDeliveryQualified ? t('cloudDingTalkQualified') : t('cloudDingTalkNotQualified')}`}
        </div>
        <div className={css.monoMeta}>{t('cloudDingTalkFeatureAttachments')}</div>
        <div className={css.monoMeta}>{t('cloudDingTalkFeatureCards')}</div>
      </div>

      <div className={css.fields}>
        {fields.map(([field, label]) => (
          <label key={field} className={css.field}>
            <span>{t(label)}</span>
            <input
              value={binding[field]}
              disabled={working}
              onChange={(event) => {
                const value = event.target.value
                setBinding(current => ({ ...current, [field]: value }))
              }}
            />
          </label>
        ))}
        <label className={css.checkboxRow}>
          <input
            type="checkbox"
            checked={allowGroupOriginalReply}
            disabled={working}
            onChange={(e) => { setAllowGroupOriginalReply(e.target.checked) }}
            data-testid="cloud-dingtalk-allow-group-checkbox"
          />
          <span>{t('cloudDingTalkAllowGroupReply')}</span>
        </label>
        <label className={css.checkboxRow}>
          <input
            type="checkbox"
            checked={proactiveDeliveryEnabled}
            disabled={working}
            onChange={(e) => { setProactiveDeliveryEnabled(e.target.checked) }}
            data-testid="cloud-dingtalk-proactive-checkbox"
          />
          <span>{t('cloudDingTalkProactiveEnabled')}</span>
        </label>
      </div>
      <div className={css.actions}>
        {localConfig && (
          <button type="button" disabled={working} onClick={() => {
            setBinding(curr => ({
              ...curr,
              clientId: localConfig.appId,
              corpId: localConfig.tenantId,
              senderId: localConfig.senderId,
              conversationId: localConfig.chatId,
            }))
          }}>
            {t('cloudDingTalkCopyLocal')}
          </button>
        )}
        <button
          type="button"
          disabled={disabled || localOwnsApp || clientId === '' || corpId === '' || partialLegacyIds}
          onClick={() => void execute('configure')}
        >
          {t('cloudDingTalkConfigure')}
        </button>
        <button
          type="button"
          disabled={disabled || clientId === '' || corpId === ''}
          onClick={() => void handleSaveRoutePolicy()}
          data-testid="cloud-dingtalk-save-route-btn"
        >
          {t('cloudDingTalkSaveRouteBtn')}
        </button>
        <button type="button" disabled={disabled} onClick={() => void execute('test')}>
          {t('cloudDingTalkTest')}
        </button>
      </div>
      {!available && <p className={css.hint}>{t('cloudDingTalkVerifyAdmin')}</p>}
      {localOwnsApp && <p className={css.warningBox} role="status">{t('cloudDingTalkLocalConflict')}</p>}
      {notice && <p role="status" className={css.notice}>{notice}</p>}
      {(result || orgDtStatus) && <p role="status">{t(statusKey)}</p>}
      {errorKey && (
        <div role="alert">
          <p>{t(errorKey)}</p>
          {errorKey === 'cloudDingTalkUpdateRequired' && (
            <button type="button" onClick={onOpenServerUpdate}>{t('cloudFeishuErrOpenUpdateBtn')}</button>
          )}
        </div>
      )}
      {errorDetail && <p role="alert" className={css.warningBox}>{errorDetail}</p>}

      {orgDtStatus && (
        <>
          <div className={css.manualSection} data-testid="cloud-dingtalk-members-section">
            <h5>{t('cloudDingTalkMembersHeading')}</h5>
            <div className={css.fields}>
              <label className={css.field}>
                <span>{t('cloudDingTalkMemberProject')}</span>
                <input value={memberProject} onChange={(e) => { setMemberProject(e.target.value) }} disabled={working} />
              </label>
              <label className={css.field}>
                <span>{t('cloudDingTalkMemberLabel')}</span>
                <input value={memberLabel} onChange={(e) => { setMemberLabel(e.target.value) }} disabled={working} />
              </label>
              <label className={css.field}>
                <span>{t('cloudDingTalkMemberIdOpt')}</span>
                <input value={memberIdOpt} onChange={(e) => { setMemberIdOpt(e.target.value) }} disabled={working} />
              </label>
            </div>
            <div className={css.actions}>
              <button
                type="button"
                className={css.button}
                disabled={disabled || !memberLabel.trim() || !memberProject.trim()}
                onClick={() => void handleBeginMemberChallenge()}
                data-testid="cloud-dingtalk-member-begin-btn"
              >
                {t('cloudDingTalkMemberBeginBtn')}
              </button>
            </div>
            {memberChallenge && (
              <div className={css.notice} data-testid="cloud-dingtalk-member-challenge-box">
                <div className={css.monoMeta}>{memberChallenge.instruction}</div>
                <div className={css.monoMeta}>{`${memberChallenge.status}${memberChallenge.capturedSummary ? ` · ${memberChallenge.capturedSummary}` : ''}`}</div>
                <div className={css.actions}>
                  <button type="button" className={css.button} disabled={working} onClick={() => void handlePollMemberChallenge()}>
                    {t('cloudDingTalkMemberPollBtn')}
                  </button>
                  {memberChallenge.status === 'captured' && (
                    <button type="button" className={css.button} disabled={working} onClick={() => void handleConfirmMemberChallenge()}>
                      {t('cloudDingTalkMemberConfirmBtn')}
                    </button>
                  )}
                </div>
              </div>
            )}
            {orgDtStatus.participants.length === 0 ? (
              <p className={css.hint}>{t('cloudDingTalkMemberEmpty')}</p>
            ) : (
              orgDtStatus.participants.map(grant => (
                <div key={grant.grantId} className={css.fileRow} data-testid={`cloud-dingtalk-grant-${grant.grantId}`}>
                  <div>
                    <strong>{grant.label}</strong>
                    <div className={css.monoMeta}>
                      {`${grant.projectCode} · ${grant.senderId} · ${grant.conversationId} · ${grant.status}`}
                    </div>
                  </div>
                  {grant.status === 'active' && (
                    <button
                      type="button"
                      className={css.button}
                      disabled={working}
                      onClick={() => void handleRevokeMember(grant.grantId, grant.label)}
                    >
                      {t('cloudDingTalkMemberRevokeBtn')}
                    </button>
                  )}
                </div>
              ))
            )}
          </div>

          <div className={css.manualSection} data-testid="cloud-dingtalk-groups-section">
            <h5>{t('cloudDingTalkGroupsHeading')}</h5>
            <div className={css.fields}>
              <label className={css.field}>
                <span>{t('cloudDingTalkMemberProject')}</span>
                <input value={groupProject} onChange={(e) => { setGroupProject(e.target.value) }} disabled={working} />
              </label>
              <label className={css.field}>
                <span>{t('cloudDingTalkGroupPolicyLabel')}</span>
                <select
                  value={groupPolicy}
                  onChange={(e) => { setGroupPolicy(e.target.value === 'group_reply' ? 'group_reply' : 'dm_only') }}
                  disabled={working}
                >
                  <option value="dm_only">{t('cloudDingTalkGroupPolicyDmOnly')}</option>
                  <option value="group_reply">{t('cloudDingTalkGroupPolicyGroupReply')}</option>
                </select>
              </label>
            </div>
            <div className={css.actions}>
              <button
                type="button"
                className={css.button}
                disabled={disabled || !groupProject.trim() || !hasActiveDmGrantForGroupProject}
                onClick={() => void handleBeginGroupChallenge()}
                data-testid="cloud-dingtalk-group-begin-btn"
              >
                {t('cloudDingTalkGroupBeginBtn')}
              </button>
            </div>
            {!hasActiveDmGrantForGroupProject && (
              <p className={css.hint} data-testid="cloud-dingtalk-dm-prereq-notice">
                {t('cloudDingTalkGroupDmPrereqNotice')}
              </p>
            )}
            {groupChallenge && (
              <div className={css.notice} data-testid="cloud-dingtalk-group-challenge-box">
                <div className={css.monoMeta}>{groupChallenge.instruction}</div>
                <div className={css.monoMeta}>{`${groupChallenge.status}${groupChallenge.capturedSummary ? ` · ${groupChallenge.capturedSummary}` : ''}`}</div>
                <div className={css.actions}>
                  <button type="button" className={css.button} disabled={working} onClick={() => void handlePollGroupChallenge()}>
                    {t('cloudDingTalkMemberPollBtn')}
                  </button>
                  {groupChallenge.status === 'captured' && (
                    <button type="button" className={css.button} disabled={working} onClick={() => void handleConfirmGroupChallenge()}>
                      {t('cloudDingTalkGroupConfirmBtn')}
                    </button>
                  )}
                </div>
              </div>
            )}
            {orgDtStatus.groupRoutes.length === 0 ? (
              <p className={css.hint}>{t('cloudDingTalkGroupEmpty')}</p>
            ) : (
              orgDtStatus.groupRoutes.map(route => (
                <div key={route.routeId} className={css.fileRow} data-testid={`cloud-dingtalk-group-${route.routeId}`}>
                  <div>
                    <strong>{route.conversationId}</strong>
                    <div className={css.monoMeta}>
                      {`${route.projectCode} · ${route.recipientPolicy} · ${route.enabled ? 'active' : 'disabled'}`}
                    </div>
                  </div>
                  {route.enabled && (
                    <button
                      type="button"
                      className={css.button}
                      disabled={working}
                      onClick={() => void handleRevokeGroup(route.routeId, route.conversationId)}
                    >
                      {t('cloudDingTalkGroupRevokeBtn')}
                    </button>
                  )}
                </div>
              ))
            )}
          </div>
        </>
      )}
    </section>
  )
}

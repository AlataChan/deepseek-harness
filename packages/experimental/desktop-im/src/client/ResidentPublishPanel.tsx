/**
 * User-accessible Desktop Settings panel for connecting to a Linux resident service,
 * preflighting a real locally authored employee or standing team, validating independently
 * on Linux, staging/activating/rolling back revisions, and binding Feishu group routes.
 */

import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import type {
  CloudActivateInput,
  CloudActivateResult,
  CloudCapabilityStatusClient,
  CloudDingTalkOrgStatusClient,
  CloudFeishuParticipantClient,
  CloudGroupBindingBeginInput,
  CloudGroupBindingBeginResult,
  CloudGroupBindingConfirmInput,
  CloudGroupBindingConfirmResult,
  CloudGroupChallengeClient,
  CloudInspectResult,
  CloudOrgConnectionSummary,
  CloudPhaseCReadinessClient,
  CloudPhaseDReadinessClient,
  CloudPreflightInput,
  CloudPreflightResult,
  CloudReleaseOwnershipResult,
  CloudRollbackInput,
  CloudStageInput,
  CloudStageResult,
  CloudValidationReportClient,
  PublishCandidate,
  ResidentAdminEndpointInput,
  ResidentAdminEnrollInput,
  ResidentAdminStatus,
} from '../cloud-publish-schema.ts'
import {
  CloudOrgOnboardingSection,
  type CloudOrgCompanionActions,
} from './CloudOrgOnboardingSection.tsx'
import {
  CloudFeishuParticipantsSection,
  CloudFeishuSettings,
} from './CloudFeishuSettings.tsx'
import { CloudDingTalkSettings } from './CloudDingTalkSettings.tsx'
import type { ImSnapshot } from '../types.ts'
import {
  CloudReleaseReviewForm,
  type CloudReleaseReviewActions,
} from './CloudReleaseReviewForm.tsx'
import {
  CloudApprovalInboxSection,
  type CloudInboxCompanionActions,
} from './CloudApprovalInboxSection.tsx'
import {
  CloudTasksArtifactsSection,
  type CloudTasksArtifactsActions,
} from './CloudTasksArtifactsSection.tsx'
import {
  CloudSchedulesSection,
  type CloudSchedulesActions,
} from './CloudSchedulesSection.tsx'
import {
  CloudProjectPublicationInboxSection,
  countPendingProjectPublications,
  type CloudProjectPublicationInboxActions,
} from './CloudProjectPublicationInboxSection.tsx'
import {
  CloudConnectorsSection,
  countAttentionConnectorWrites,
  type CloudConnectorsActions,
} from './CloudConnectorsSection.tsx'
import {
  createWindowNativeAdminBroker,
  type AdminIsolationStatusClient,
  type CloudFeishuStatusClient,
  type NativeAdminBrokerClient,
  type RedactedAdminSessionClient,
  type SavedLinuxConnectionStateClient,
  type SavedLinuxConnectionStatusClient,
} from './native-broker.ts'
import type { SharedEmployeeActions } from './SharedEmployeeDirectory.tsx'
import { createNativeFeishuActions, type FeishuOwnershipActions } from './native-feishu.ts'
import type { ImLocaleKey } from './locales.ts'
import css from './ImSettings.module.css'

/** Browser-safe remote operations for Linux resident administration and cloud publishing. */
export interface ResidentCloudActions {
  shared?: SharedEmployeeActions | undefined
  pickDirectory(this: void): Promise<string | null>
  getCapabilityStatus?(this: void, signal?: AbortSignal): Promise<CloudCapabilityStatusClient | null>
  getPhaseCReadiness?(this: void, signal?: AbortSignal): Promise<CloudPhaseCReadinessClient | null>
  getPhaseDReadiness?(this: void, signal?: AbortSignal): Promise<CloudPhaseDReadinessClient | null>
  getDingTalkStatus?(this: void, signal?: AbortSignal): Promise<CloudDingTalkOrgStatusClient>
  getStatus(this: void, signal?: AbortSignal): Promise<ResidentAdminStatus>
  configureEndpoint(this: void, input: ResidentAdminEndpointInput): Promise<ResidentAdminStatus>
  probeServer(this: void): Promise<{ readonly protocolVersion: number; readonly status: ResidentAdminStatus }>
  enroll(this: void, input: ResidentAdminEnrollInput): Promise<ResidentAdminStatus>
  rotateToken(this: void, label?: string): Promise<ResidentAdminStatus>
  listCandidates(this: void, signal?: AbortSignal): Promise<readonly PublishCandidate[]>
  preflight(this: void, input: CloudPreflightInput): Promise<CloudPreflightResult>
  validateOnServer(this: void, input: CloudPreflightInput): Promise<{
    readonly desktopPreflight: CloudValidationReportClient
    readonly linuxValidation: CloudValidationReportClient
  }>
  stage(this: void, input: CloudStageInput): Promise<CloudStageResult>
  activate(this: void, input: CloudActivateInput): Promise<CloudActivateResult>
  rollback(this: void, input: CloudRollbackInput): Promise<CloudActivateResult>
  inspect(this: void): Promise<CloudInspectResult>
  transferLocalOwnership(this: void, appId: string): Promise<ResidentAdminStatus>
  releaseCloudOwnership(this: void, appId: string, releaseRequestId?: string): Promise<CloudReleaseOwnershipResult>
  beginGroupBinding(this: void, input: CloudGroupBindingBeginInput): Promise<CloudGroupBindingBeginResult>
  getGroupBindingStatus(this: void, challengeId: string): Promise<CloudGroupChallengeClient>
  confirmGroupBinding(this: void, input: CloudGroupBindingConfirmInput): Promise<CloudGroupBindingConfirmResult>
  cancelGroupBinding(this: void, challengeId: string): Promise<CloudGroupChallengeClient>
  nativeFeishuOwnership?: FeishuOwnershipActions | undefined
  /** Optional v2 organization onboarding actions (no Feishu required). */
  org?: CloudOrgCompanionActions | undefined
  /** Optional v2 interactive file picker & member publication request actions. */
  review?: CloudReleaseReviewActions | undefined
  /** Optional v2 server-backed approval inbox actions. */
  inbox?: CloudInboxCompanionActions | undefined
  /** Optional Phase B enrolled-device cloud tasks, artifacts, and local continuation actions. */
  tasks?: CloudTasksArtifactsActions | undefined
  /** Optional Phase C enrolled-device schedule inspection actions. */
  schedules?: CloudSchedulesActions | undefined
  /** Optional Phase B separate non-host project-owner publication inbox actions. */
  projectPublications?: CloudProjectPublicationInboxActions | undefined
  /** Optional Phase D institution-authorized business connector enrollment, preview, and write inbox actions. */
  connectors?: CloudConnectorsActions | undefined
  /** Optional injectable native administrator broker (defaults to Tauri `window.__DSH_ADMIN_BROKER__`). */
  broker?: NativeAdminBrokerClient | undefined
}

type Translation = (key: ImLocaleKey) => string

/**
 * Render the Settings → IM → Resident team service & Cloud Publishing panel.
 *
 * @param props - Injected cloud actions and localized dictionary function.
 * @returns Accessible section covering enrollment, preflight, Linux validation, activation, and Feishu group binding.
 */
export function ResidentPublishPanel({ actions, localDingTalk, t }: {
  actions: ResidentCloudActions
  localDingTalk?: ImSnapshot | undefined
  t: Translation
}) {
  const id = useId()
  const [status, setStatus] = useState<ResidentAdminStatus | null>(null)
  const [capabilityStatus, setCapabilityStatus] = useState<CloudCapabilityStatusClient | null>(null)
  const [phaseCReadiness, setPhaseCReadiness] = useState<CloudPhaseCReadinessClient | null>(null)
  const [phaseDReadiness, setPhaseDReadiness] = useState<CloudPhaseDReadinessClient | null>(null)
  const [connectorAttentionCount, setConnectorAttentionCount] = useState<number>(0)
  const [candidates, setCandidates] = useState<readonly PublishCandidate[]>([])
  const [inspectData, setInspectData] = useState<CloudInspectResult | null>(null)

  const [endpointUrl, setEndpointUrl] = useState('')
  const [certPin, setCertPin] = useState('')
  const [caCertPem, setCaCertPem] = useState('')
  const [bootstrapSecret, setBootstrapSecret] = useState('')

  const [selectedKey, setSelectedKey] = useState('')
  const [workspaceDir, setWorkspaceDir] = useState('')
  const [selectedFilesText, setSelectedFilesText] = useState('guidelines.md')
  const [guidelinesFile, setGuidelinesFile] = useState('guidelines.md')
  const [projectCode, setProjectCode] = useState('')
  const [modelProvider, setModelProvider] = useState('deepseek-official')
  const [modelId, setModelId] = useState('deepseek-chat')
  const [modelCredentialRef, setModelCredentialRef] = useState('')
  const [stripLocalOnly, setStripLocalOnly] = useState(false)
  const [groupReadable, setGroupReadable] = useState(false)

  const [preflightResult, setPreflightResult] = useState<CloudPreflightResult | null>(null)
  const [linuxValidation, setLinuxValidation] = useState<CloudValidationReportClient | null>(null)
  const [stagedResult, setStagedResult] = useState<CloudStageResult | null>(null)

  const [bindingAppId, setBindingAppId] = useState('')
  const [bindingTenantId, setBindingTenantId] = useState('')
  const [bindingSenderId, setBindingSenderId] = useState('')
  const [bindingBotOpenId, setBindingBotOpenId] = useState('')
  const [bindingPolicy, setBindingPolicy] = useState<CloudGroupBindingConfirmInput['recipientPolicy']>('group_notice_and_dm')
  const [bindingApproverId, setBindingApproverId] = useState('')
  const [activeChallenge, setActiveChallenge] = useState<CloudGroupChallengeClient | null>(null)
  const [challengeCode, setChallengeCode] = useState<string | null>(null)

  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const hasV2OrgFlow = Boolean(actions.org && actions.review && actions.inbox)
  const [activeTab, setActiveTab] = useState<
    'connect' | 'install' | 'review' | 'inbox' | 'tasks' | 'schedules' | 'projectPub' | 'connectors' | 'feishu' | 'dingtalk'
  >(
    hasV2OrgFlow ? 'connect' : 'feishu',
  )
  const [projectPubPendingCount, setProjectPubPendingCount] = useState<number>(0)
  const [orgStatus, setOrgStatus] = useState<CloudOrgConnectionSummary | null>(null)
  const [savedConnection, setSavedConnection] = useState<SavedLinuxConnectionStatusClient | null>(null)
  const [savedConnectionLoaded, setSavedConnectionLoaded] = useState(false)
  const [isolation, setIsolation] = useState<AdminIsolationStatusClient | null>(null)
  const [cachedAdminSession, setAdminSession] = useState<RedactedAdminSessionClient | null>(null)
  const adminSession = cachedAdminSession && Date.parse(cachedAdminSession.expiresAt) > Date.now() ? cachedAdminSession : null
  const [directTenant, setDirectTenant] = useState<string | null>(null)
  const savedLinuxRef = useMemo(() => {
    if (orgStatus?.nativeAdminDevice && orgStatus.tenantId && orgStatus.endpointUrl && orgStatus.serverCertSha256) {
      return {
        tenantId: orgStatus.tenantId,
        endpointUrl: orgStatus.endpointUrl,
        serverCertSha256: orgStatus.serverCertSha256,
      }
    }
    if (savedConnection) {
      return {
        tenantId: savedConnection.tenantId,
        endpointUrl: savedConnection.endpointUrl,
        serverCertSha256: savedConnection.serverCertSha256,
      }
    }
    return null
  }, [orgStatus, savedConnection])
  const orgReachable = Boolean(
    orgStatus?.connected
    && (!orgStatus.nativeAdminDevice || (savedConnectionLoaded && (savedConnection === null || savedConnection.state === 'connected'))),
  )
  useEffect(() => {
    const controller = new AbortController()
    const tenantId = orgStatus?.tenantId
    setDirectTenant(null)
    if (orgReachable && tenantId && actions.shared && activeTab === 'review') void actions.shared.list(controller.signal)
      .then((catalog) => { if (!controller.signal.aborted && catalog.directPublishEnabled) setDirectTenant(tenantId) })
      .catch(() => { /* Review submission remains available on legacy deployments. */ })
    return () =>{  controller.abort() }
  }, [actions.shared, orgReachable, orgStatus?.tenantId, activeTab])
  const [pendingCount, setPendingCount] = useState<number>(0)
  const broker = useMemo(() => actions.broker ?? createWindowNativeAdminBroker(), [actions.broker])

  const ensureAdminSession = useCallback(async (): Promise<RedactedAdminSessionClient | null> => {
    if (
      adminSession
      && orgStatus?.tenantId === adminSession.tenantId
      && (orgStatus.memberId === null || orgStatus.memberId === adminSession.memberId)
      && (orgStatus.deviceId === null || orgStatus.deviceId === adminSession.deviceId)
      && orgStatus.endpointUrl === adminSession.endpointUrl
    ) {
      return adminSession
    }
    if (!isolation?.isolated || !orgStatus?.nativeAdminDevice || !savedLinuxRef || !orgReachable) {
      return null
    }
    const resumed = await broker.resumeSavedLinux(savedLinuxRef)
    if (actions.org) {
      const persisted = await actions.org.saveFirstAdminDevice({
        source: 'native_ssh_bootstrap',
        endpointUrl: resumed.endpointUrl,
        caCertPem: resumed.caCertPem,
        serverCertSha256: resumed.serverCertSha256,
        tenantId: resumed.session.tenantId,
        memberId: resumed.session.memberId,
        deviceId: resumed.session.deviceId,
        publicKeyFingerprint: resumed.enrollment.device.publicKeyFingerprint,
        deviceToken: resumed.enrollment.deviceToken,
      })
      setOrgStatus(persisted)
    }
    setAdminSession(resumed.session)
    const refreshed = await broker.savedLinuxStatus({ connection: savedLinuxRef, reconnect: false }).catch(() => null)
    if (refreshed) setSavedConnection(refreshed)
    return resumed.session
  }, [adminSession, orgStatus, isolation, savedLinuxRef, orgReachable, broker, actions.org])

  useEffect(() => {
    if (!hasV2OrgFlow || !actions.org || !actions.inbox) return
    const lifetime = new AbortController()
    const isAborted = (): boolean => lifetime.signal.aborted
    const orgActions = actions.org
    const inboxActions = actions.inbox
    void broker.isolationStatus().then((loadedIsolation) => {
      if (!lifetime.signal.aborted) setIsolation(loadedIsolation)
    })
    void orgActions.getOrgStatus(lifetime.signal).then(async (loadedOrg) => {
      if (lifetime.signal.aborted) return
      setOrgStatus(loadedOrg)
      const savedQuery = loadedOrg.nativeAdminDevice
        && loadedOrg.tenantId
        && loadedOrg.endpointUrl
        && loadedOrg.serverCertSha256
        ? {
          connection: {
            tenantId: loadedOrg.tenantId,
            endpointUrl: loadedOrg.endpointUrl,
            serverCertSha256: loadedOrg.serverCertSha256,
          },
          reconnect: false,
        }
        : { reconnect: false }
      const liveSaved = await broker.savedLinuxStatus(savedQuery).catch(() => null)
      if (lifetime.signal.aborted) return
      setSavedConnection(liveSaved)
      setSavedConnectionLoaded(true)
      const reachableNow = Boolean(
        loadedOrg.connected
        && (!loadedOrg.nativeAdminDevice || liveSaved === null || liveSaved.state === 'connected'),
      )
      if (reachableNow && loadedOrg.draft) {
        setActiveTab('review')
      }
      if (reachableNow && loadedOrg.tenantId) {
        const sess = await broker.sessionStatus(loadedOrg.tenantId).catch(() => null)
        if (!lifetime.signal.aborted) setAdminSession(sess)
        const inboxRes = await inboxActions.listRequests({ status: 'pending' }).catch(() => null)
        if (!lifetime.signal.aborted && inboxRes) setPendingCount(inboxRes.pendingCount)
        if (actions.projectPublications) {
          const projectPubs = await actions.projectPublications.listPublications().catch(() => null)
          if (!isAborted() && projectPubs) {
            setProjectPubPendingCount(countPendingProjectPublications(projectPubs))
          }
        }
        if (actions.getCapabilityStatus) {
          const capRes = await actions.getCapabilityStatus(lifetime.signal).catch(() => null)
          if (!lifetime.signal.aborted) setCapabilityStatus(capRes)
        }
        if (actions.getPhaseCReadiness) {
          const readinessRes = await actions.getPhaseCReadiness(lifetime.signal).catch(() => null)
          if (!isAborted()) setPhaseCReadiness(readinessRes)
        }
        if (actions.getPhaseDReadiness) {
          const phaseDRes = await actions.getPhaseDReadiness(lifetime.signal).catch(() => null)
          if (!isAborted()) setPhaseDReadiness(phaseDRes)
        }
        if (actions.connectors) {
          const connWrites = await actions.connectors.listWrites().catch(() => null)
          if (!isAborted() && connWrites) {
            setConnectorAttentionCount(countAttentionConnectorWrites(connWrites))
          }
        }
      } else {
        setProjectPubPendingCount(0)
        setConnectorAttentionCount(0)
      }
    }).catch(() => {
      if (!lifetime.signal.aborted) setSavedConnectionLoaded(true)
    })
    return () => { lifetime.abort() }
  }, [actions, broker, hasV2OrgFlow])

  const refreshCapabilityStatus = useCallback(async () => {
    if (actions.getCapabilityStatus) {
      const next = await actions.getCapabilityStatus().catch(() => null)
      setCapabilityStatus(next)
    }
    if (actions.getPhaseCReadiness) {
      const readiness = await actions.getPhaseCReadiness().catch(() => null)
      setPhaseCReadiness(readiness)
    }
    if (actions.getPhaseDReadiness) {
      const phaseD = await actions.getPhaseDReadiness().catch(() => null)
      setPhaseDReadiness(phaseD)
    }
  }, [actions])

  useEffect(() => {
    if (!hasV2OrgFlow || !savedConnectionLoaded) return
    const queryConn = savedLinuxRef ?? undefined
    let active = true
    const pollSaved = (forceReconnect: boolean) => {
      void broker.savedLinuxStatus({ ...(queryConn ? { connection: queryConn } : {}), reconnect: forceReconnect })
        .then((next) => {
          if (!active) return
          if (next) setSavedConnection(next)
        })
        .catch(() => undefined)
    }
    const onWake = () => {
      if (document.visibilityState === 'hidden') return
      const shouldReconnect = savedConnection?.state === 'reconnecting'
        || savedConnection?.state === 'service_unavailable'
      pollSaved(shouldReconnect)
    }
    window.addEventListener('online', onWake)
    window.addEventListener('focus', onWake)
    document.addEventListener('visibilitychange', onWake)
    let timer: ReturnType<typeof setTimeout> | undefined
    if (savedConnection?.state === 'reconnecting' || savedConnection?.state === 'service_unavailable') {
      const waitMs = Math.max(2000, Math.min(savedConnection.nextRetryInMs ?? 5000, 30_000))
      timer = setTimeout(() =>{  pollSaved(false) }, waitMs)
    }
    return () => {
      active = false
      if (timer !== undefined) clearTimeout(timer)
      window.removeEventListener('online', onWake)
      window.removeEventListener('focus', onWake)
      document.removeEventListener('visibilitychange', onWake)
    }
  }, [hasV2OrgFlow, savedConnectionLoaded, savedLinuxRef, savedConnection?.state, savedConnection?.nextRetryInMs, broker])

  useEffect(() => {
    const lifetime = new AbortController()
    void Promise.all([
      actions.getStatus(lifetime.signal),
      actions.listCandidates(lifetime.signal),
    ]).then(([loadedStatus, loadedCandidates]) => {
      if (lifetime.signal.aborted) return
      setStatus(loadedStatus)
      if (loadedStatus.endpointUrl) setEndpointUrl(loadedStatus.endpointUrl)
      if (loadedStatus.capabilities?.authorizedProjects[0] && !projectCode) {
        setProjectCode(loadedStatus.capabilities.authorizedProjects[0])
      }
      if (loadedStatus.capabilities?.provisionedModelCredentialRefs[0] && !modelCredentialRef) {
        setModelCredentialRef(loadedStatus.capabilities.provisionedModelCredentialRefs[0])
      }
      if (loadedStatus.capabilities?.availableModelRoutes[0]) {
        setModelProvider(loadedStatus.capabilities.availableModelRoutes[0].provider)
        setModelId(loadedStatus.capabilities.availableModelRoutes[0].model)
      }
      setCandidates(loadedCandidates)
      if (loadedCandidates[0] && !selectedKey) {
        setSelectedKey(`${loadedCandidates[0].kind}:${loadedCandidates[0].id}`)
      }
    }).catch(() => {
      if (!lifetime.signal.aborted) setErrorMessage(t('cloudActionError'))
    })
    return () => { lifetime.abort() }
  }, [actions])

  useEffect(() => {
    if (!hasV2OrgFlow || !orgStatus?.connected || !orgStatus.tenantId) return
    let cancelled = false
    void broker.sessionStatus(orgStatus.tenantId)
      .then((sess) => { if (!cancelled) setAdminSession(sess) })
      .catch(() => { if (!cancelled) setAdminSession(null) })
    return () => { cancelled = true }
  }, [hasV2OrgFlow, orgStatus?.connected, orgStatus?.tenantId, broker])

  useEffect(() => {
    if (!cachedAdminSession) return
    const expiresAt = Date.parse(cachedAdminSession.expiresAt)
    let timer: ReturnType<typeof setTimeout> | undefined
    const checkExpiration = () => {
      clearTimeout(timer)
      const remaining = expiresAt - Date.now()
      if (!(remaining > 0)) {
        setAdminSession(current => current === cachedAdminSession ? null : current)
      } else {
        timer = setTimeout(checkExpiration, Math.min(remaining, 2_147_483_647))
      }
    }
    checkExpiration()
    window.addEventListener('focus', checkExpiration)
    document.addEventListener('visibilitychange', checkExpiration)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('focus', checkExpiration)
      document.removeEventListener('visibilitychange', checkExpiration)
    }
  }, [cachedAdminSession])

  const nativeFeishu = useMemo(() => orgReachable && orgStatus?.role === 'admin' &&
    isolation?.isolated && actions.nativeFeishuOwnership && adminSession &&
    adminSession.tenantId === orgStatus.tenantId && adminSession.memberId === orgStatus.memberId &&
    adminSession.deviceId === orgStatus.deviceId && adminSession.endpointUrl === orgStatus.endpointUrl
    ? createNativeFeishuActions(broker, adminSession, orgStatus, actions.nativeFeishuOwnership)
    : null, [orgReachable, orgStatus, isolation, actions.nativeFeishuOwnership, adminSession, broker])
  const isNativeOrgDevice = Boolean(orgStatus?.nativeAdminDevice || savedConnection)
  const showLegacySetup = !nativeFeishu && !isNativeOrgDevice && (!orgStatus?.connected || status?.enrolled || !hasV2OrgFlow)
  const feishu = nativeFeishu ?? actions
  useEffect(() => {
    if (!nativeFeishu || activeTab !== 'feishu') return
    let active = true
    setInspectData(null)
    setActiveChallenge(null)
    setChallengeCode(null)
    setErrorMessage(null)
    void nativeFeishu.inspect().then((snapshot) => {
      if (!active) return
      setInspectData(snapshot)
      setBindingAppId(snapshot.feishuListener.configuredAppId ?? '')
      if (snapshot.feishuListener.botOpenId) {
        setBindingBotOpenId(snapshot.feishuListener.botOpenId)
      }
    }).catch((error: unknown) => {
      if (active) setErrorMessage(error instanceof Error ? error.message : t('cloudActionError'))
    })
    return () => { active = false }
  }, [nativeFeishu, activeTab])
  const selectedCandidate = candidates.find(item => `${item.kind}:${item.id}` === selectedKey) ?? candidates[0] ?? null

  const runAction = async (work: () => Promise<void>) => {
    setBusy(true)
    setErrorMessage(null)
    setNotice(null)
    try {
      await work()
    } catch (error) {
      setErrorMessage(error instanceof Error && error.message.trim() !== '' ? error.message : t('cloudActionError'))
    } finally {
      setBusy(false)
    }
  }

  const buildPreflightInput = (): CloudPreflightInput => {
    if (!selectedCandidate) throw new Error(t('cloudCandidateEmpty'))
    const relativePaths = selectedFilesText
      .split(/[\n,]/)
      .map(item => item.trim())
      .filter(Boolean)
    return {
      sourceKind: selectedCandidate.kind,
      sourceId: selectedCandidate.id,
      workspaceDir: workspaceDir.trim(),
      selectedRelativePaths: relativePaths,
      ...(groupReadable ? { groupReadablePaths: relativePaths } : {}),
      guidelinesFile: guidelinesFile.trim(),
      ...(status?.tenantId ? { tenantId: status.tenantId } : {}),
      projectCode: projectCode.trim(),
      defaultModelRoute: { provider: modelProvider.trim(), model: modelId.trim() },
      defaultModelCredentialRef: modelCredentialRef.trim(),
      stripLocalOnlyCapabilities: stripLocalOnly,
      desiredAudience: {
        dmMode: 'verified_grant_only',
        groupReadable,
        groupDeliveryPolicy: bindingPolicy === 'group_reply' ? 'group_notice_and_dm' : bindingPolicy,
        ...(bindingApproverId.trim() !== '' && bindingAppId.trim() !== '' && bindingTenantId.trim() !== ''
          ? {
            approvers: [{
              provider: 'feishu' as const,
              appId: bindingAppId.trim(),
              tenantId: bindingTenantId.trim(),
              family: 'open_id' as const,
              value: bindingApproverId.trim(),
            }],
          }
          : {}),
      },
    }
  }

  const localOwnsBindingApp = bindingAppId.trim() !== ''
    && status?.localFeishuAppId === bindingAppId.trim()
    && (status.localFeishuEnabled || status.localFeishuPairingActive)

  const activeRevisionId = inspectData?.active.activeRevisionId ?? null
  const activeRevisionRecord = inspectData?.revisions.find(rev => rev.revisionId === activeRevisionId) ?? null
  const hasActiveCloudAdmission = activeRevisionRecord?.ingressEnabled === true
    || (inspectData?.routes.some(route => route.enabled && route.disabledAt === null) ?? false)
  const releaseTargetAppId = bindingAppId.trim()
    || inspectData?.routes.find(route => route.enabled && route.disabledAt === null)?.appId
    || inspectData?.feishuListener.configuredAppId
    || Object.keys(status?.transferredApps ?? {})[0]
    || ''
  const cloudListenerKey: ImLocaleKey | null = inspectData === null
    ? null
    : inspectData.feishuListener.verification !== 'verified'
      ? 'cloudListenerUnreachable'
      : inspectData.feishuListener.listenerState === 'active'
        ? 'cloudListenerActive'
        : 'cloudListenerStopped'
  const rollbackTargets = (inspectData?.revisions ?? []).filter(
    rev => rev.revisionId !== activeRevisionId && (rev.status === 'superseded' || rev.status === 'staged'),
  )

  const savedConnectionBadgeKey = (state: SavedLinuxConnectionStateClient): ImLocaleKey => {
    switch (state) {
      case 'connected': return 'cloudOrgConnectedBadge'
      case 'reconnecting': return 'cloudConnStateReconnecting'
      case 'service_unavailable': return 'cloudConnStateServiceUnavailable'
      case 'disconnected': return 'cloudConnStateDisconnected'
      case 'device_revoked': return 'cloudConnStateDeviceRevoked'
      case 'trust_changed': return 'cloudConnStateTrustChanged'
      case 'key_unavailable': return 'cloudConnStateKeyUnavailable'
    }
  }
  const statusBadgeKey: ImLocaleKey = savedConnection
    ? (savedConnection.state === 'connected' && !orgStatus?.connected
      ? 'cloudConnStateDisconnected'
      : savedConnectionBadgeKey(savedConnection.state))
    : orgStatus?.connected && orgStatus.nativeAdminDevice && !savedConnectionLoaded
      ? 'cloudConnStateReconnecting'
      : orgReachable
        ? 'cloudOrgConnectedBadge'
        : status?.enrolled
          ? 'cloudStatusConnected'
          : status?.configured
            ? 'cloudStatusConfigured'
            : 'cloudStatusUnconfigured'

  return (
    <article className={css.card} aria-label={t('cloudSectionTitle')}>
      <header>
        <h3>{t('cloudSectionTitle')}</h3>
        <span role="status">{t(statusBadgeKey)}</span>
      </header>
      <p>{t('cloudSectionIntro')}</p>

      {hasV2OrgFlow && (
        <div className={css.tabBar} role="tablist" data-testid="cloud-v2-tabbar">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'connect'}
            className={`${css.tabBtn} ${activeTab === 'connect' ? css.tabActive : ''}`}
            onClick={() =>{  setActiveTab('connect') }}
            data-testid="cloud-tab-connect"
          >
            {t('cloudTabConnectOrg')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'install'}
            className={`${css.tabBtn} ${activeTab === 'install' ? css.tabActive : ''}`}
            onClick={() =>{  setActiveTab('install') }}
            data-testid="cloud-tab-install"
          >
            {t('cloudTabInstallLinux')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'review'}
            className={`${css.tabBtn} ${activeTab === 'review' ? css.tabActive : ''}`}
            onClick={() =>{  setActiveTab('review') }}
            data-testid="cloud-tab-review"
          >
            {t('cloudTabReviewSubmit')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'inbox'}
            className={`${css.tabBtn} ${activeTab === 'inbox' ? css.tabActive : ''}`}
            onClick={() =>{  setActiveTab('inbox') }}
            data-testid="cloud-tab-inbox"
          >
            <span>{t('cloudTabApprovalInbox')}</span>
            {pendingCount > 0 && (
              <span className={css.badge} data-testid="cloud-tab-pending-badge">{pendingCount}</span>
            )}
          </button>
          {actions.tasks && (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'tasks'}
              className={`${css.tabBtn} ${activeTab === 'tasks' ? css.tabActive : ''}`}
              onClick={() => { setActiveTab('tasks') }}
              data-testid="cloud-tab-tasks"
            >
              {t('cloudTabTasksArtifacts')}
            </button>
          )}
          {actions.schedules && (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'schedules'}
              className={`${css.tabBtn} ${activeTab === 'schedules' ? css.tabActive : ''}`}
              onClick={() => { setActiveTab('schedules') }}
              data-testid="cloud-tab-schedules"
            >
              {t('cloudTabSchedules')}
            </button>
          )}
          {actions.projectPublications && (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'projectPub'}
              className={`${css.tabBtn} ${activeTab === 'projectPub' ? css.tabActive : ''}`}
              onClick={() => { setActiveTab('projectPub') }}
              data-testid="cloud-tab-project-pub"
            >
              <span>{t('cloudTabProjectPubInbox')}</span>
              {projectPubPendingCount > 0 && (
                <span className={css.badge} data-testid="cloud-tab-project-pub-badge">{projectPubPendingCount}</span>
              )}
            </button>
          )}
          {actions.connectors && (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'connectors'}
              className={`${css.tabBtn} ${activeTab === 'connectors' ? css.tabActive : ''}`}
              onClick={() => { setActiveTab('connectors') }}
              data-testid="cloud-tab-connectors"
            >
              <span>{t('cloudTabConnectors')}</span>
              {connectorAttentionCount > 0 && (
                <span className={css.badge} data-testid="cloud-tab-connectors-badge">{connectorAttentionCount}</span>
              )}
            </button>
          )}
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'feishu'}
            className={`${css.tabBtn} ${activeTab === 'feishu' ? css.tabActive : ''}`}
            onClick={() =>{  setActiveTab('feishu') }}
            data-testid="cloud-tab-feishu"
          >
            {t('cloudTabFeishuAdvanced')}
          </button>
          {orgStatus?.role === 'admin' && orgStatus.nativeAdminDevice && (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'dingtalk'}
              className={`${css.tabBtn} ${activeTab === 'dingtalk' ? css.tabActive : ''}`}
              onClick={() => { setActiveTab('dingtalk') }}
              data-testid="cloud-tab-dingtalk"
            >
              {t('cloudTabDingTalk')}
            </button>
          )}
        </div>
      )}

      {phaseCReadiness && (
        <div className={css.hint} data-testid="cloud-phase-c-readiness">
          <strong>{t('cloudPhaseCReadinessHeading')}</strong>
          {' · '}
          <span>
            {phaseCReadiness.scheduling.qualified
              ? t('cloudPhaseCSchedulerReady')
              : t('cloudPhaseCSchedulerUnqualified')}
          </span>
          {' · '}
          <span>
            {phaseCReadiness.standingTeams.qualified
              ? t('cloudPhaseCTeamsReady')
              : t('cloudPhaseCTeamsUnqualified')}
          </span>
          {' · '}
          <span>
            {phaseCReadiness.workflows.qualified
              ? t('cloudPhaseCWorkflowsReady')
              : t('cloudPhaseCWorkflowsUnqualified')}
          </span>
        </div>
      )}

      {activeTab === 'dingtalk' && orgStatus?.role === 'admin' && orgStatus.nativeAdminDevice && savedLinuxRef && (
        <CloudDingTalkSettings
          connection={savedLinuxRef}
          broker={broker}
          busy={busy}
          available={orgReachable && isolation?.isolated === true}
          localDingTalk={localDingTalk}
          orgStatus={orgStatus}
          phaseCReadiness={phaseCReadiness}
          getDingTalkOrgStatus={actions.getDingTalkStatus}
          ensureAdminSession={ensureAdminSession}
          onOpenServerUpdate={() => { setActiveTab('install') }}
          t={t}
        />
      )}

      {hasV2OrgFlow && actions.org && (activeTab === 'connect' || activeTab === 'install') && (
        <CloudOrgOnboardingSection
          mode={activeTab}
          actions={actions.org}
          broker={broker}
          isolation={isolation}
          orgStatus={orgStatus}
          capabilityStatus={capabilityStatus}
          onRefreshCapabilityStatus={refreshCapabilityStatus}
          savedConnection={savedConnection}
          adminSession={adminSession}
          ensureAdminSession={ensureAdminSession}
          onOrgStatusChange={setOrgStatus}
          onSavedConnectionChange={setSavedConnection}
          onAdminSessionChange={setAdminSession}
          onResumeDraft={() =>{  setActiveTab('review') }}
          onJumpToConnect={() =>{  setActiveTab('connect') }}
          onOpenInstallTab={() =>{  setActiveTab('install') }}
          t={t}
        />
      )}

      {hasV2OrgFlow && actions.review && activeTab === 'review' && (
        <CloudReleaseReviewForm
          candidates={candidates}
          capabilities={orgStatus?.capabilities ?? status?.capabilities ?? null}
          orgStatus={orgStatus}
          capabilityStatus={capabilityStatus}
          phaseCReadiness={phaseCReadiness}
          phaseDReadiness={phaseDReadiness}
          actions={actions.review}
          publishDirect={directTenant && directTenant === orgStatus?.tenantId ? actions.shared?.publish : undefined}
          onConnect={() => { setActiveTab('connect') }}
          onSubmitted={(result) => {
            if (!result.idempotentReplay) setPendingCount(prev => prev + 1)
          }}
          t={t}
        />
      )}

      {hasV2OrgFlow && actions.inbox && activeTab === 'inbox' && (
        <CloudApprovalInboxSection
          orgStatus={orgStatus}
          savedConnection={savedConnection}
          capabilityStatus={capabilityStatus}
          phaseDReadiness={phaseDReadiness}
          onRefreshCapabilityStatus={refreshCapabilityStatus}
          broker={broker}
          isolation={isolation}
          adminSession={adminSession}
          ensureAdminSession={ensureAdminSession}
          actions={actions.inbox}
          onConnectFeishu={() => { setActiveTab('feishu') }}
          onAdminSessionInvalidated={() =>{  setAdminSession(null) }}
          onRequestUpdated={setPendingCount}
          t={t}
        />
      )}

      {hasV2OrgFlow && actions.tasks && activeTab === 'tasks' && (
        <CloudTasksArtifactsSection
          orgStatus={orgStatus}
          actions={actions.tasks}
          onPublicationRequested={() => { setProjectPubPendingCount(prev => prev + 1) }}
          t={t}
        />
      )}

      {hasV2OrgFlow && actions.schedules && activeTab === 'schedules' && (
        <CloudSchedulesSection
          orgStatus={orgStatus}
          phaseCReadiness={phaseCReadiness}
          actions={actions.schedules}
          broker={broker}
          ensureAdminSession={ensureAdminSession}
          t={t}
        />
      )}

      {hasV2OrgFlow && actions.projectPublications && activeTab === 'projectPub' && (
        <CloudProjectPublicationInboxSection
          orgStatus={orgStatus}
          isolation={isolation}
          broker={broker}
          actions={actions.projectPublications}
          onPendingCountChange={setProjectPubPendingCount}
          t={t}
        />
      )}

      {hasV2OrgFlow && actions.connectors && activeTab === 'connectors' && (
        <CloudConnectorsSection
          orgStatus={orgStatus}
          isolation={isolation}
          broker={broker}
          adminSession={adminSession}
          ensureAdminSession={ensureAdminSession}
          onAdminSessionInvalidated={() => { setAdminSession(null) }}
          actions={actions.connectors}
          onAttentionCountChange={setConnectorAttentionCount}
          onReadinessChange={setPhaseDReadiness}
          t={t}
        />
      )}

      {(!hasV2OrgFlow || activeTab === 'feishu') && (
        <>
          {/* Step 1: Connect and enroll Linux resident service */}
          {showLegacySetup && <div className={css.panel}>
            <h4>{t('cloudEndpointTitle')}</h4>
            <div className={css.fields}>
              <div className={css.field}>
                <label htmlFor={`${id}-endpointUrl`}>{t('cloudEndpointUrl')}</label>
                <input
                  id={`${id}-endpointUrl`}
                  value={endpointUrl}
                  onChange={(event) => { setEndpointUrl(event.target.value) }}
                />
              </div>
              <div className={css.field}>
                <label htmlFor={`${id}-certPin`}>{t('cloudCertPin')}</label>
                <input
                  id={`${id}-certPin`}
                  value={certPin}
                  onChange={(event) => { setCertPin(event.target.value) }}
                />
              </div>
              <div className={css.field}>
                <label htmlFor={`${id}-caCertPem`}>{t('cloudCaCertPem')}</label>
                <textarea
                  id={`${id}-caCertPem`}
                  rows={2}
                  value={caCertPem}
                  onChange={(event) => { setCaCertPem(event.target.value) }}
                />
              </div>
              <div className={css.field}>
                <label htmlFor={`${id}-bootstrapSecret`}>{t('cloudBootstrapSecret')}</label>
                <input
                  id={`${id}-bootstrapSecret`}
                  type="password"
                  autoComplete="new-password"
                  value={bootstrapSecret}
                  onChange={(event) => { setBootstrapSecret(event.target.value) }}
                />
              </div>
              <div className={css.actions}>
                <button
                  type="button"
                  disabled={busy || endpointUrl.trim() === ''}
                  onClick={() => {
                    void runAction(async () => {
                      const updated = await actions.configureEndpoint({
                        endpointUrl: endpointUrl.trim(),
                        ...(certPin.trim() !== '' ? { serverCertSha256: certPin.trim() } : {}),
                        ...(caCertPem.trim() !== '' ? { caCertPem: caCertPem.trim() } : {}),
                      })
                      setStatus(updated)
                      setNotice(t('cloudActionSuccess'))
                    })
                  }}
                >
                  {t('cloudSaveEndpoint')}
                </button>
                <button
                  type="button"
                  disabled={busy || !status?.configured}
                  onClick={() => {
                    void runAction(async () => {
                      const probed = await actions.probeServer()
                      setStatus(probed.status)
                      const caps = probed.status.capabilities
                      if (caps?.authorizedProjects[0] && !projectCode) setProjectCode(caps.authorizedProjects[0])
                      if (caps?.provisionedModelCredentialRefs[0] && !modelCredentialRef) {
                        setModelCredentialRef(caps.provisionedModelCredentialRefs[0])
                      }
                      setNotice(t('cloudActionSuccess'))
                    })
                  }}
                >
                  {t('cloudProbeServer')}
                </button>
                <button
                  type="button"
                  disabled={busy || !status?.configured || bootstrapSecret.trim() === ''}
                  onClick={() => {
                    void runAction(async () => {
                      const updated = await actions.enroll({ bootstrapSecret: bootstrapSecret.trim() })
                      setStatus(updated)
                      setBootstrapSecret('')
                      const inspected = await actions.inspect()
                      setInspectData(inspected)
                      if (inspected.capabilities.authorizedProjects[0] && !projectCode) {
                        setProjectCode(inspected.capabilities.authorizedProjects[0])
                      }
                      if (inspected.capabilities.provisionedModelCredentialRefs[0] && !modelCredentialRef) {
                        setModelCredentialRef(inspected.capabilities.provisionedModelCredentialRefs[0])
                      }
                      setNotice(t('cloudActionSuccess'))
                    })
                  }}
                >
                  {t('cloudEnroll')}
                </button>
                <button
                  type="button"
                  disabled={busy || !status?.enrolled}
                  onClick={() => {
                    void runAction(async () => {
                      const updated = await actions.rotateToken()
                      setStatus(updated)
                      setNotice(t('cloudActionSuccess'))
                    })
                  }}
                >
                  {t('cloudRotateToken')}
                </button>
                <button
                  type="button"
                  disabled={busy || !status?.enrolled}
                  onClick={() => {
                    void runAction(async () => {
                      const inspected = await actions.inspect()
                      setInspectData(inspected)
                      setStatus(await actions.getStatus())
                      setNotice(t('cloudActionSuccess'))
                    })
                  }}
                >
                  {t('cloudRefreshInspect')}
                </button>
              </div>
            </div>

            {(status?.tenantId || inspectData) && (
              <dl className={css.bindingList}>
                {status?.negotiatedProtocolVersion !== null && status?.negotiatedProtocolVersion !== undefined && (
                  <div><dt>{t('cloudProtocolVersion')}</dt><dd>{String(status.negotiatedProtocolVersion)}</dd></div>
                )}
                {status?.tenantId && (
                  <div><dt>{t('cloudTenantId')}</dt><dd>{status.tenantId}</dd></div>
                )}
                {inspectData && (
                  <div><dt>{t('cloudActiveRevision')}</dt><dd>{inspectData.active.activeRevisionId}</dd></div>
                )}
                {inspectData && (
                  <div><dt>{t('cloudGeneration')}</dt><dd>{String(inspectData.active.generation)}</dd></div>
                )}
                {status?.capabilities && status.capabilities.provisionedModelCredentialRefs.length > 0 && (
                  <div>
                    <dt>{t('cloudProvisionedCreds')}</dt>
                    <dd>{status.capabilities.provisionedModelCredentialRefs.join(', ')}</dd>
                  </div>
                )}
              </dl>
            )}
          </div>}

          {/* Step 2: Derive manifest, preflight locally, validate independently on Linux, stage & activate */}
          {showLegacySetup && <div className={css.panel}>
            <h4>{t('cloudPreflightTitle')}</h4>
            <div className={css.fields}>
              <div className={css.field}>
                <label htmlFor={`${id}-candidate`}>{t('cloudCandidateLabel')}</label>
                <select
                  id={`${id}-candidate`}
                  value={selectedCandidate ? `${selectedCandidate.kind}:${selectedCandidate.id}` : ''}
                  onChange={(event) => {
                    setSelectedKey(event.target.value)
                    setPreflightResult(null)
                    setLinuxValidation(null)
                    setStagedResult(null)
                  }}
                >
                  {candidates.length === 0 && <option value="">{t('cloudCandidateEmpty')}</option>}
                  {candidates.map(item => (
                    <option key={`${item.kind}:${item.id}`} value={`${item.kind}:${item.id}`}>
                      {`${item.kind === 'employee' ? t('cloudCandidateEmployee') : t('cloudCandidateTeam')} · ${item.name}${item.rosterSupported ? '' : ` (${t('cloudCandidateUnsupportedRoster')})`}`}
                    </option>
                  ))}
                </select>
              </div>
              <div className={css.field}>
                <label htmlFor={`${id}-workspaceDir`}>{t('cloudWorkspaceDir')}</label>
                <input
                  id={`${id}-workspaceDir`}
                  value={workspaceDir}
                  onChange={(event) => { setWorkspaceDir(event.target.value) }}
                />
              </div>
              <div className={css.actions}>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    void runAction(async () => {
                      const chosen = await actions.pickDirectory()
                      if (chosen !== null) setWorkspaceDir(chosen)
                    })
                  }}
                >
                  {t('browse')}
                </button>
              </div>
              <div className={css.field}>
                <label htmlFor={`${id}-files`}>{t('cloudFilesLabel')}</label>
                <input
                  id={`${id}-files`}
                  value={selectedFilesText}
                  onChange={(event) => { setSelectedFilesText(event.target.value) }}
                />
              </div>
              <div className={css.field}>
                <label htmlFor={`${id}-guidelines`}>{t('cloudGuidelinesFile')}</label>
                <input
                  id={`${id}-guidelines`}
                  value={guidelinesFile}
                  onChange={(event) => { setGuidelinesFile(event.target.value) }}
                />
              </div>
              <div className={css.field}>
                <label htmlFor={`${id}-projectCode`}>{t('cloudProjectCode')}</label>
                <input
                  id={`${id}-projectCode`}
                  value={projectCode}
                  onChange={(event) => { setProjectCode(event.target.value) }}
                />
              </div>
              <div className={css.field}>
                <label htmlFor={`${id}-modelProvider`}>{t('cloudModelProvider')}</label>
                <input
                  id={`${id}-modelProvider`}
                  value={modelProvider}
                  onChange={(event) => { setModelProvider(event.target.value) }}
                />
              </div>
              <div className={css.field}>
                <label htmlFor={`${id}-modelId`}>{t('cloudModelId')}</label>
                <input
                  id={`${id}-modelId`}
                  value={modelId}
                  onChange={(event) => { setModelId(event.target.value) }}
                />
              </div>
              <div className={css.field}>
                <label htmlFor={`${id}-credRef`}>{t('cloudModelCredentialRef')}</label>
                <input
                  id={`${id}-credRef`}
                  value={modelCredentialRef}
                  onChange={(event) => { setModelCredentialRef(event.target.value) }}
                />
              </div>
              <div className={`${css.full} ${css.checkboxRow}`}>
                <input
                  id={`${id}-stripLocal`}
                  type="checkbox"
                  checked={stripLocalOnly}
                  onChange={(event) => { setStripLocalOnly(event.target.checked) }}
                />
                <label htmlFor={`${id}-stripLocal`}>{t('cloudStripLocalOnly')}</label>
              </div>
              <div className={`${css.full} ${css.checkboxRow}`}>
                <input
                  id={`${id}-groupReadable`}
                  type="checkbox"
                  checked={groupReadable}
                  onChange={(event) => { setGroupReadable(event.target.checked) }}
                />
                <label htmlFor={`${id}-groupReadable`}>{t('cloudGroupReadable')}</label>
              </div>
              <div className={css.actions}>
                <button
                  type="button"
                  disabled={busy || !selectedCandidate || workspaceDir.trim() === '' || projectCode.trim() === ''}
                  onClick={() => {
                    void runAction(async () => {
                      const res = await actions.preflight(buildPreflightInput())
                      setPreflightResult(res)
                      setLinuxValidation(null)
                    })
                  }}
                >
                  {t('cloudRunPreflight')}
                </button>
                <button
                  type="button"
                  disabled={busy || !status?.enrolled || !selectedCandidate || workspaceDir.trim() === '' || projectCode.trim() === ''}
                  onClick={() => {
                    void runAction(async () => {
                      const res = await actions.validateOnServer(buildPreflightInput())
                      setLinuxValidation(res.linuxValidation)
                    })
                  }}
                >
                  {t('cloudValidateLinux')}
                </button>
                <button
                  type="button"
                  disabled={busy || !status?.enrolled || !selectedCandidate || workspaceDir.trim() === '' || projectCode.trim() === ''}
                  onClick={() => {
                    void runAction(async () => {
                      const res = await actions.stage(buildPreflightInput())
                      setStagedResult(res)
                      setLinuxValidation(res.validation)
                      setInspectData(await actions.inspect())
                      setNotice(t('cloudActionSuccess'))
                    })
                  }}
                >
                  {t('cloudStageRevision')}
                </button>
                <button
                  type="button"
                  disabled={busy || !status?.enrolled || !stagedResult || !activeRevisionId}
                  onClick={() => {
                    void runAction(async () => {
                      if (!stagedResult || !activeRevisionId) return
                      try {
                        await actions.activate({
                          revisionId: stagedResult.revision.revisionId,
                          expectedActiveRevisionId: activeRevisionId,
                        })
                        setInspectData(await actions.inspect())
                        setNotice(t('cloudActionSuccess'))
                      } finally {
                        await actions.getStatus().then(setStatus).catch(() => undefined)
                      }
                    })
                  }}
                >
                  {t('cloudActivateRevision')}
                </button>
              </div>
            </div>

            <small className={css.hint}>{t(hasActiveCloudAdmission ? 'cloudIngressPreservedNotice' : 'cloudIngressDisabledNotice')}</small>

            {preflightResult && (
              <div className={css.panel} role="status">
                <p>{t(preflightResult.validation.ok ? 'cloudPreflightPassed' : 'cloudPreflightFailed')}</p>
                <dl className={css.bindingList}>
                  <div><dt>{t('cloudManifestDigest')}</dt><dd>{preflightResult.validation.manifestDigest}</dd></div>
                  <div>
                    <dt>{t('cloudIncludedFiles')}</dt>
                    <dd>{preflightResult.validation.includedFiles.map(file => `${file.relativePath} (${file.bytes}B)`).join(', ')}</dd>
                  </div>
                </dl>
                {preflightResult.validation.issues.length > 0 && (
                  <ul className={css.issueList}>
                    {preflightResult.validation.issues.map((issue, idx) => (
                      <li key={`${issue.code}-${idx}`}>
                        {`${issue.code}${issue.seatId ? ` [${issue.seatId}]` : ''}: ${issue.message} — ${issue.remediation}`}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {linuxValidation && (
              <div className={css.panel} role="status">
                <p>{t(linuxValidation.ok ? 'cloudLinuxValidationPassed' : 'cloudLinuxValidationFailed')}</p>
                <dl className={css.bindingList}>
                  <div><dt>{t('cloudManifestDigest')}</dt><dd>{linuxValidation.manifestDigest}</dd></div>
                  {stagedResult && (
                    <div>
                      <dt>{t('cloudStagedRevision')}</dt>
                      <dd>{`${stagedResult.revision.revisionId} (${stagedResult.revision.snapshotVersion ?? '-'})`}</dd>
                    </div>
                  )}
                </dl>
                {linuxValidation.issues.length > 0 && (
                  <ul className={css.issueList}>
                    {linuxValidation.issues.map((issue, idx) => (
                      <li key={`linux-${issue.code}-${idx}`}>
                        {`${issue.code}${issue.seatId ? ` [${issue.seatId}]` : ''}: ${issue.message} — ${issue.remediation}`}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {rollbackTargets.length > 0 && activeRevisionId && (
              <div className={css.actions}>
                {rollbackTargets.map(rev => (
                  <button
                    key={rev.revisionId}
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      void runAction(async () => {
                        try {
                          await actions.rollback({
                            targetRevisionId: rev.revisionId,
                            expectedActiveRevisionId: activeRevisionId,
                          })
                          setInspectData(await actions.inspect())
                          setNotice(t('cloudActionSuccess'))
                        } finally {
                          await actions.getStatus().then(setStatus).catch(() => undefined)
                        }
                      })
                    }}
                  >
                    {`${t('cloudRollbackRevision')}: ${rev.revisionId}`}
                  </button>
                ))}
              </div>
            )}
          </div>}

          {hasV2OrgFlow && orgStatus?.connected && orgStatus.role === 'admin' && orgStatus.nativeAdminDevice && savedLinuxRef && actions.nativeFeishuOwnership && orgReachable && (
            <>
              <CloudFeishuSettings
                connection={savedLinuxRef}
                orgStatus={orgStatus}
                inspectData={inspectData}
                localStatus={status}
                broker={broker}
                isolated={isolation?.isolated === true}
                busy={busy}
                ensureAdminSession={ensureAdminSession}
                ownership={actions.nativeFeishuOwnership}
                onTransferLocalOwnership={async (targetAppId: string) => {
                  const updated = await actions.transferLocalOwnership(targetAppId)
                  setStatus(updated)
                }}
                onCompleted={async (result: CloudFeishuStatusClient, verifiedSession: RedactedAdminSessionClient) => {
                  setBindingAppId(result.appId ?? '')
                  setBindingBotOpenId(result.botOpenId ?? '')
                  const ownership = actions.nativeFeishuOwnership
                  if (ownership) {
                    const refreshedActions = createNativeFeishuActions(broker, verifiedSession, orgStatus, ownership)
                    const snapshot = await refreshedActions.inspect().catch(() => null)
                    if (snapshot) {
                      setInspectData(snapshot)
                      if (snapshot.feishuListener.configuredAppId) setBindingAppId(snapshot.feishuListener.configuredAppId)
                      if (snapshot.feishuListener.botOpenId) setBindingBotOpenId(snapshot.feishuListener.botOpenId)
                    }
                  }
                  await actions.getStatus().then(setStatus).catch(() => undefined)
                }}
                onOpenServerUpdate={() => { setActiveTab('install') }}
                t={t}
              />
              <CloudFeishuParticipantsSection
                orgStatus={orgStatus}
                inspectData={inspectData}
                projectCode={activeRevisionRecord?.projectCode ?? orgStatus.authorizedProjects[0] ?? projectCode}
                appId={bindingAppId}
                broker={broker}
                isolated={isolation?.isolated === true}
                busy={busy}
                ensureAdminSession={ensureAdminSession}
                ownership={actions.nativeFeishuOwnership}
                onInspectUpdated={(snapshot) => { setInspectData(snapshot) }}
                onSelectForGroupBinding={(participant: CloudFeishuParticipantClient) => {
                  setBindingAppId(participant.appId)
                  setBindingTenantId(participant.person.tenantId)
                  setBindingSenderId(participant.person.value)
                  if (inspectData?.feishuListener.botOpenId) {
                    setBindingBotOpenId(inspectData.feishuListener.botOpenId)
                  }
                }}
                t={t}
              />
            </>
          )}
          {hasV2OrgFlow && orgStatus?.connected && !nativeFeishu && !status?.enrolled && (
            <div className={css.notice}>
              <p>{t('cloudFeishuVerifyAdmin')}</p>
              <div className={css.actions}>
                {orgStatus.nativeAdminDevice && savedLinuxRef && orgReachable && isolation?.isolated && (
                  <button
                    type="button"
                    disabled={busy}
                    data-testid="cloud-feishu-verify-in-context-btn"
                    onClick={() => void runAction(async () => {
                      await ensureAdminSession()
                    })}
                  >
                    {t('cloudConnVerifyInContextBtn')}
                  </button>
                )}
                <button type="button" onClick={() => { setActiveTab('connect') }}>{t('cloudTabConnectOrg')}</button>
              </div>
            </div>
          )}
          {/* Step 3: Guided Feishu group route binding */}
          <div className={css.panel}>
            <h4>{t('cloudBindingTitle')}</h4>
            {nativeFeishu && (
              <div className={css.notice}>
                {(!inspectData?.feishuListener.configuredAppId || inspectData.feishuListener.verification !== 'verified') &&
                  <p>{t('cloudFeishuNeedsBot')}</p>}
                {inspectData && !activeRevisionRecord && <p>{t('cloudFeishuNeedsRelease')}</p>}
                <button type="button" disabled={busy} onClick={() => void runAction(async () => {
                  const snapshot = await nativeFeishu.inspect()
                  setInspectData(snapshot)
                  setBindingAppId(snapshot.feishuListener.configuredAppId ?? '')
                  if (snapshot.feishuListener.botOpenId) {
                    setBindingBotOpenId(snapshot.feishuListener.botOpenId)
                  }
                })}>{t('cloudRefreshInspect')}</button>
              </div>
            )}
            {bindingAppId.trim() !== '' && (
              <p role="status">{t(localOwnsBindingApp ? 'cloudOwnershipLocalActive' : 'cloudOwnershipLocalStopped')}</p>
            )}
            {cloudListenerKey !== null && (
              <p role="status">{t(cloudListenerKey)}</p>
            )}
            <div className={css.fields}>
              <div className={css.field}>
                <label htmlFor={`${id}-bindAppId`}>{t('cloudBindingAppId')}</label>
                <input
                  id={`${id}-bindAppId`}
                  readOnly={Boolean(nativeFeishu)}
                  value={bindingAppId}
                  onChange={(event) => { setBindingAppId(event.target.value) }}
                />
              </div>
              <div className={css.field}>
                <label htmlFor={`${id}-bindTenantId`}>{t('cloudBindingTenantId')}</label>
                <input
                  id={`${id}-bindTenantId`}
                  value={bindingTenantId}
                  onChange={(event) => { setBindingTenantId(event.target.value) }}
                />
              </div>
              <div className={css.field}>
                <label htmlFor={`${id}-bindSenderId`}>{t('cloudBindingSenderId')}</label>
                <input
                  id={`${id}-bindSenderId`}
                  value={bindingSenderId}
                  onChange={(event) => { setBindingSenderId(event.target.value) }}
                />
              </div>
              <div className={css.field}>
                <label htmlFor={`${id}-bindBotOpenId`}>{t('cloudBindingBotOpenId')}</label>
                <input
                  id={`${id}-bindBotOpenId`}
                  value={bindingBotOpenId}
                  onChange={(event) => { setBindingBotOpenId(event.target.value) }}
                />
              </div>
              <div className={css.field}>
                <label htmlFor={`${id}-bindPolicy`}>{t('cloudBindingPolicy')}</label>
                <select
                  id={`${id}-bindPolicy`}
                  value={bindingPolicy}
                  onChange={(event) => {
                    const value = event.target.value
                    if (value === 'dm_only' || value === 'group_notice_and_dm' || value === 'approved_snapshot_to_group' || value === 'group_reply') {
                      setBindingPolicy(value)
                    }
                  }}
                >
                  <option value="group_notice_and_dm">{t('cloudPolicyGroupNoticeAndDm')}</option>
                  <option value="group_reply">{t('cloudPolicyGroupReply')}</option>
                  <option value="dm_only">{t('cloudPolicyDmOnly')}</option>
                  <option value="approved_snapshot_to_group">{t('cloudPolicyApprovedGroup')}</option>
                </select>
              </div>
              {bindingPolicy === 'group_reply' && <small className={css.hint}>{t('cloudPolicyGroupReplyHint')}</small>}
              <div className={css.field}>
                <label htmlFor={`${id}-bindApprover`}>{t('cloudBindingApproverId')}</label>
                <input
                  id={`${id}-bindApprover`}
                  value={bindingApproverId}
                  onChange={(event) => { setBindingApproverId(event.target.value) }}
                />
              </div>
              <small className={css.hint}>{t('cloudApproversManifestNotice')}</small>
              <div className={css.actions}>
                {localOwnsBindingApp && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      void runAction(async () => {
                        const updated = await actions.transferLocalOwnership(bindingAppId.trim())
                        setStatus(updated)
                        setNotice(t('cloudActionSuccess'))
                      })
                    }}
                  >
                    {t('cloudTransferOwnership')}
                  </button>
                )}
                {(nativeFeishu || status?.enrolled) && releaseTargetAppId !== '' && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      void runAction(async () => {
                        const released = await feishu.releaseCloudOwnership(releaseTargetAppId)
                        setStatus(released.status)
                        setActiveChallenge(null)
                        setChallengeCode(null)
                        setInspectData(await feishu.inspect())
                        setNotice(t('cloudReleaseSuccess'))
                      })
                    }}
                  >
                    {t('cloudReleaseOwnership')}
                  </button>
                )}
                <button
                  type="button"
                  disabled={
                    busy
                || (!nativeFeishu && !status?.enrolled)
                || (Boolean(nativeFeishu) && (!activeRevisionRecord || inspectData?.feishuListener.verification !== 'verified'))
                || !activeRevisionId
                || localOwnsBindingApp
                || bindingAppId.trim() === ''
                || bindingTenantId.trim() === ''
                || bindingSenderId.trim() === ''
                || !(nativeFeishu ? activeRevisionRecord?.projectCode : projectCode.trim())
                  }
                  onClick={() => {
                    void runAction(async () => {
                      if (!activeRevisionId) return
                      try {
                        const started = await feishu.beginGroupBinding({
                          appId: bindingAppId.trim(),
                          projectCode: activeRevisionRecord?.projectCode ?? projectCode.trim(),
                          targetRevisionId: activeRevisionId,
                          authorizedSender: {
                            provider: 'feishu',
                            appId: bindingAppId.trim(),
                            tenantId: bindingTenantId.trim(),
                            family: 'open_id',
                            value: bindingSenderId.trim(),
                          },
                        })
                        setActiveChallenge(started.challenge)
                        setChallengeCode(started.code)
                        setInspectData(await feishu.inspect())
                      } finally {
                        await actions.getStatus().then(setStatus).catch(() => undefined)
                      }
                    })
                  }}
                >
                  {t('cloudBeginGroupBinding')}
                </button>
                {activeChallenge && (activeChallenge.status === 'pending' || activeChallenge.status === 'captured') && (
                  <>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        void runAction(async () => {
                          const updated = await feishu.getGroupBindingStatus(activeChallenge.challengeId)
                          setActiveChallenge(updated)
                        })
                      }}
                    >
                      {t('cloudPollGroupBinding')}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        void runAction(async () => {
                          const cancelled = await feishu.cancelGroupBinding(activeChallenge.challengeId)
                          setActiveChallenge(cancelled)
                          setChallengeCode(null)
                        })
                      }}
                    >
                      {t('cloudCancelGroupBinding')}
                    </button>
                  </>
                )}
              </div>
            </div>

            {challengeCode && activeChallenge?.status === 'pending' && (
              <div className={css.panel} role="status">
                <p>{t('cloudGroupChallengePrompt')}</p>
                <code className={css.codeBox}>{challengeCode}</code>
              </div>
            )}

            {activeChallenge?.status === 'captured' && activeChallenge.capturedChatId && (
              <div className={css.panel} role="status">
                <dl className={css.bindingList}>
                  <div><dt>{t('cloudCapturedGroupChat')}</dt><dd>{activeChallenge.capturedChatId}</dd></div>
                </dl>
                <div className={css.actions}>
                  <button
                    type="button"
                    disabled={busy || bindingBotOpenId.trim() === '' || localOwnsBindingApp}
                    onClick={() => {
                      void runAction(async () => {
                        const approvers = bindingApproverId.trim() === ''
                          ? []
                          : [{
                            provider: 'feishu' as const,
                            appId: bindingAppId.trim(),
                            tenantId: bindingTenantId.trim(),
                            family: 'open_id' as const,
                            value: bindingApproverId.trim(),
                          }]
                        try {
                          const confirmed = await feishu.confirmGroupBinding({
                            challengeId: activeChallenge.challengeId,
                            appId: bindingAppId.trim(),
                            botOpenId: bindingBotOpenId.trim(),
                            recipientPolicy: bindingPolicy,
                            groupReadable,
                            approvers,
                          })
                          setActiveChallenge(confirmed.challenge)
                          setChallengeCode(null)
                          setInspectData(await feishu.inspect())
                          setNotice(t('cloudActionSuccess'))
                        } finally {
                          await actions.getStatus().then(setStatus).catch(() => undefined)
                        }
                      })
                    }}
                  >
                    {t('cloudConfirmGroupBinding')}
                  </button>
                </div>
              </div>
            )}

            {inspectData && inspectData.routes.length > 0 && (
              <div className={css.panel}>
                <h4>{t('cloudBoundRoutesTitle')}</h4>
                <ul className={css.issueList}>
                  {inspectData.routes.map(route => (
                    <li key={route.routeId}>
                      {`${route.appId} / ${route.chatId} → ${route.revisionId} (${route.recipientPolicy === 'group_reply' ? t('cloudPolicyGroupReply') : route.recipientPolicy}${route.enabled && route.disabledAt === null ? '' : `, ${t('cloudRouteDisabled')}`})`}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          {notice && <p role="status">{notice}</p>}
          {errorMessage && <p role="alert">{errorMessage}</p>}
        </>
      )}
    </article>
  )
}

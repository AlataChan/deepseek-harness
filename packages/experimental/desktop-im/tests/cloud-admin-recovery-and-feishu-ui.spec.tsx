// @vitest-environment jsdom
/**
 * Mounted Desktop UI regressions for Lane 1 (saved Linux connection recovery,
 * independent transport/admin states, in-context verification, unknown-outcome write reconciliation)
 * and Lane 2 (cloud Feishu ingress configuration/rotation/error mapping and guided pilot participant grants).
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ResidentPublishPanel, type ResidentCloudActions } from '../src/client/ResidentPublishPanel.tsx'
import { SharedEmployeeDirectoryEntry, type SharedEmployeeActions } from '../src/client/SharedEmployeeDirectory.tsx'
import { createWindowNativeAdminBroker } from '../src/client/native-broker.ts'
import type {
  CloudFeishuParticipantClient,
  CloudInspectResult,
  CloudOrgConnectionSummary,
  CloudParticipantChallengeClient,
  CloudPublicationRequestClient,
  ResidentAdminStatus,
} from '../src/cloud-publish-schema.ts'
import type {
  CloudFeishuAction,
  NativeAdminBrokerClient,
  RedactedAdminSessionClient,
  SavedLinuxConnectionStatusClient,
} from '../src/client/native-broker.ts'
import type { ImSnapshot } from '../src/types.ts'
import { en, zh, type ImLocaleKey } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const CERT_PIN = 'a'.repeat(64)
const MANIFEST_DIGEST = 'b'.repeat(64)
const BASE_CONNECTION = {
  tenantId: 'tenant-eco',
  endpointUrl: 'https://127.0.0.1:8444',
  serverCertSha256: CERT_PIN,
} as const

const linuxFeishuReady = {
  ok: true as const,
  configured: true,
  appId: 'cli_pilot_999',
  botOpenId: 'ou_bot_cloud_01',
  botName: '小绿鲸助手',
  credentials: 'verified' as const,
  platformConnectivity: 'verified' as const,
  websocket: 'connected' as const,
  routeReadiness: 'ready' as const,
  listenerState: 'active' as const,
  standaloneReconciled: true,
  rolledBack: false as const,
}

function makeSavedStatus(overrides: Partial<SavedLinuxConnectionStatusClient> = {}): SavedLinuxConnectionStatusClient {
  return {
    tenantId: 'tenant-eco',
    organizationName: '绿水公益基金会',
    endpointUrl: 'https://127.0.0.1:8444',
    serverCertSha256: CERT_PIN,
    firstAdminMemberId: 'admin-alice',
    host: 'cloud.ngo.example',
    port: 22,
    sshUser: 'ubuntu',
    keyName: 'eco-admin.pem',
    state: 'connected',
    reasonCode: null,
    recoveryAction: null,
    disconnected: false,
    tunnelAlive: true,
    serviceReachable: true,
    adminSessionActive: true,
    adminSessionExpiresAt: '2099-01-01T00:00:00.000Z',
    inFlight: false,
    nextRetryInMs: null,
    lastCheckedAtMs: Date.now(),
    ...overrides,
  }
}

function makeAdminSession(overrides: Partial<RedactedAdminSessionClient> = {}): RedactedAdminSessionClient {
  return {
    sessionId: '33333333-3333-4333-8333-333333333333',
    tenantId: 'tenant-eco',
    organizationName: '绿水公益基金会',
    memberId: 'admin-alice',
    deviceId: '44444444-4444-4444-8444-444444444444',
    endpointUrl: 'https://127.0.0.1:8444',
    expiresAt: '2099-01-01T00:00:00.000Z',
    grantGeneration: 1,
    registerGeneration: 1,
    ...overrides,
  }
}

function makeOrgSummary(overrides: Partial<CloudOrgConnectionSummary> = {}): CloudOrgConnectionSummary {
  return {
    nativeAdminDevice: true,
    configured: true,
    connected: true,
    endpointUrl: 'https://127.0.0.1:8444',
    caCertPem: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
    serverCertSha256: CERT_PIN,
    tenantId: 'tenant-eco',
    organizationName: '绿水公益基金会',
    memberId: 'admin-alice',
    displayName: '林管理员',
    role: 'admin',
    deviceId: '44444444-4444-4444-8444-444444444444',
    deviceLabel: 'Admin Mac',
    publicKeyFingerprint: 'c'.repeat(64),
    authorizedProjects: ['proj-river'],
    negotiatedProtocolVersion: 1,
    capabilities: {
      protocolVersions: [1],
      manifestVersions: [1],
      runtimeVersion: '0.2.1-alpha.1',
      platform: 'linux',
      tenantId: 'tenant-eco',
      installedTools: ['read', 'write'],
      installedSkills: [],
      supportedStandingTeams: ['document'],
      availableModelRoutes: [{ provider: 'deepseek-official', model: 'deepseek-chat' }],
      provisionedModelCredentialRefs: ['cred-ds'],
      authorizedProjects: ['proj-river'],
      limits: {
        maxFiles: 64,
        maxFileBytes: 1_048_576,
        maxTotalBytes: 8_388_608,
        maxPromptChars: 65_536,
      },
    },
    pendingEnrollment: null,
    draft: null,
    ...overrides,
  }
}

function makeInspect(overrides: Partial<CloudInspectResult> = {}): CloudInspectResult {
  return {
    tenantId: 'tenant-eco',
    capabilities: makeOrgSummary().capabilities!,
    active: {
      id: 'current',
      tenantId: 'tenant-eco',
      activeRevisionId: 'rev-1',
      generation: 1,
      previousRevisionId: null,
      previousGeneration: null,
      pendingActivation: null,
      releasedFeishuApps: {},
      updatedAt: '2026-12-09T00:00:00.000Z',
    },
    revisions: [{
      revisionId: 'rev-1',
      tenantId: 'tenant-eco',
      projectCode: 'proj-river',
      uploadRequestId: 'up-1',
      manifestDigest: MANIFEST_DIGEST,
      manifest: null,
      snapshotVersion: '1',
      snapshotPath: '/var/lib/dsh-im/tenants/eco/revisions/rev-1',
      status: 'active',
      generation: 1,
      ingressEnabled: true,
      createdAt: '2026-12-09T00:00:00.000Z',
      activatedAt: '2026-12-09T00:00:00.000Z',
      supersededAt: null,
      createdByTokenId: 'tok-1',
      lastActivationRequestId: 'act-1',
      lastError: null,
    }],
    routes: [],
    activeChallenges: [],
    feishuListener: {
      verification: 'verified',
      configuredAppId: 'cli_cloud_pilot',
      botOpenId: 'ou_bot_cloud_01',
      websocketState: 'connected',
      listenerState: 'active',
      ingressEnabled: true,
      releasedApps: {},
    },
    participants: [],
    participantChallenges: [],
    auditLog: [],
    ...overrides,
  }
}

function makePendingRequest(): CloudPublicationRequestClient {
  return {
    requestId: 'req-pilot-01',
    tenantId: 'tenant-eco',
    organizationName: '绿水公益基金会',
    projectCode: 'proj-river',
    sourceKind: 'employee',
    sourceId: 'emp-river',
    targetName: '流域巡护专员',
    authorMemberId: 'mem-bob',
    authorDisplayName: '王干事',
    authorDeviceId: '55555555-5555-4555-8555-555555555555',
    candidateRevisionId: 'rev-2',
    baseActiveRevisionId: 'rev-1',
    manifestDigest: MANIFEST_DIGEST,
    requestedAudienceDigest: 'd'.repeat(64),
    audienceScope: 'narrow',
    status: 'pending',
    diffSummary: {
      filesAdded: ['guidelines.md'],
      filesChanged: [],
      filesRemoved: [],
      toolsAdded: ['read'],
      toolsRemoved: [],
      previousAudienceSummary: '无',
      requestedAudienceSummary: '仅授权试点成员',
    },
    decisionByMemberId: null,
    decisionAt: null,
    decisionReason: null,
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    notifications: [],
  }
}

function createFixture(options?: {
  org?: Partial<CloudOrgConnectionSummary>
  saved?: SavedLinuxConnectionStatusClient | null
  session?: RedactedAdminSessionClient | null
  localStatus?: Partial<ResidentAdminStatus>
  inspect?: CloudInspectResult
}) {
  let orgState = makeOrgSummary(options?.org)
  let savedState: SavedLinuxConnectionStatusClient | null = options && 'saved' in options
    ? options.saved ?? null
    : makeSavedStatus()
  let sessionState: RedactedAdminSessionClient | null = options && 'session' in options
    ? options.session ?? null
    : makeAdminSession()
  let inspectState: CloudInspectResult = options?.inspect ?? makeInspect()
  let localState: ResidentAdminStatus = {
    configured: false,
    enrolled: false,
    endpointUrl: null,
    tenantId: null,
    tokenId: null,
    negotiatedProtocolVersion: null,
    capabilities: null,
    localFeishuAppId: null,
    localFeishuEnabled: false,
    localFeishuPairingActive: false,
    transferredApps: {},
    ...options?.localStatus,
  }
  let requestState = makePendingRequest()

  const resumeSavedLinux = vi.fn(async () => {
    sessionState = makeAdminSession()
    orgState = makeOrgSummary({ connected: true })
    savedState = makeSavedStatus({ state: 'connected', disconnected: false, adminSessionActive: true })
    return {
      session: sessionState,
      endpointUrl: BASE_CONNECTION.endpointUrl,
      caCertPem: orgState.caCertPem!,
      serverCertSha256: CERT_PIN,
      enrollment: {
        device: { publicKeyFingerprint: 'c'.repeat(64) },
        deviceToken: 'dsh-dev.dev-mac.token',
      },
    }
  })

  const broker: NativeAdminBrokerClient = {
    cloudModel: vi.fn(async () => {}),
    cloudDingTalk: vi.fn(async () => { throw new Error('DingTalk stub unavailable') }),
    cloudFeishu: vi.fn(async (args: CloudFeishuAction) => ({
      ...linuxFeishuReady,
      appId: args.appId ?? 'cli_cloud_pilot',
    })),
    savedLinuxStatus: vi.fn(async () => savedState),
    reconnectSavedLinux: vi.fn(async () => {
      savedState = makeSavedStatus({ state: 'connected', disconnected: false, adminSessionActive: Boolean(sessionState) })
      return savedState
    }),
    updateSavedLinuxKey: vi.fn(async () => {
      savedState = makeSavedStatus({ state: 'connected', keyName: 'new-key.pem', adminSessionActive: Boolean(sessionState) })
      return savedState
    }),
    installSavedLinux: vi.fn(async () => undefined),
    resumeSavedLinux,
    disconnectSavedLinux: vi.fn(async () => {
      savedState = makeSavedStatus({
        state: 'disconnected',
        disconnected: true,
        tunnelAlive: false,
        serviceReachable: false,
        adminSessionActive: false,
        adminSessionExpiresAt: null,
        reasonCode: 'SAVED_CONNECTION_DISCONNECTED',
        recoveryAction: 'reconnect',
      })
      sessionState = null
    }),
    pickBootstrapIdentity: vi.fn(async () => ({ keyId: 'k1', name: 'eco-admin.pem' })),
    discoverLinux: vi.fn(async () => { throw new Error('unused') }),
    installLinux: vi.fn(async () => undefined),
    enrollLinux: vi.fn(async () => { throw new Error('unused') }),
    isolationStatus: vi.fn(async () => ({
      isolated: true,
      platform: 'macos',
      mechanism: 'macos_native_broker',
      code: null,
      reason: null,
      verifiedPeerPid: 1234,
    })),
    sessionStatus: vi.fn(async () => sessionState),
    clearSession: vi.fn(async () => { sessionState = null }),
    probeSshHostKey: vi.fn(async () => { throw new Error('unused') }),
    trustSshHostKey: vi.fn(async () => { throw new Error('unused') }),
    sshVerifyChallenge: vi.fn(async () => { throw new Error('unused') }),
    exchangeAdminSession: vi.fn(async () => { throw new Error('unused') }),
    privilegedRequest: vi.fn(async (args: Parameters<NativeAdminBrokerClient['privilegedRequest']>[0]) => {
      if (args.path === '/v1/org/requests/decide') {
        requestState = { ...requestState, status: 'activated' }
        return { statusCode: 200, body: { request: requestState } }
      }
      return { statusCode: 200, body: {} }
    }),
    adminApiRequest: vi.fn(async (args: Parameters<NativeAdminBrokerClient['adminApiRequest']>[0]) => {
      if (args.path === '/v1/admin/deployments/inspect') {
        return { statusCode: 200, body: inspectState }
      }
      return { statusCode: 200, body: {} }
    }),
    confirmProjectPublication: vi.fn(async () => ({ statusCode: 200, body: {} })),
    sshInstall: vi.fn(async () => { throw new Error('unused') }),
  }

  const actions: ResidentCloudActions = {
    broker,
    getStatus: vi.fn(async () => localState),
    listCandidates: vi.fn(async () => []),
    configureEndpoint: vi.fn(async () => localState),
    probeServer: vi.fn(async () => localState),
    enroll: vi.fn(async () => localState),
    rotateToken: vi.fn(async () => localState),
    inspect: vi.fn(async () => inspectState),
    preflight: vi.fn(async () => { throw new Error('unused') }),
    validateOnServer: vi.fn(async () => { throw new Error('unused') }),
    stage: vi.fn(async () => { throw new Error('unused') }),
    activate: vi.fn(async () => { throw new Error('unused') }),
    rollback: vi.fn(async () => { throw new Error('unused') }),
    transferLocalOwnership: vi.fn(async (appId: string) => {
      localState = {
        ...localState,
        localFeishuEnabled: false,
        localFeishuPairingActive: false,
        transferredApps: { ...localState.transferredApps, [appId]: { recordedAt: '2026-12-09T00:00:00.000Z', localStoppedConfirmedAt: '2026-12-09T00:00:00.000Z' } },
      }
      return localState
    }),
    releaseCloudOwnership: vi.fn(async () => { throw new Error('unused') }),
    beginGroupBinding: vi.fn(async () => { throw new Error('unused') }),
    getGroupBindingStatus: vi.fn(async () => { throw new Error('unused') }),
    confirmGroupBinding: vi.fn(async () => { throw new Error('unused') }),
    cancelGroupBinding: vi.fn(async () => { throw new Error('unused') }),
    nativeFeishuOwnership: {
      claim: vi.fn(async (appId: string) => {
        localState = {
          ...localState,
          localFeishuEnabled: false,
          localFeishuPairingActive: false,
          transferredApps: { ...localState.transferredApps, [appId]: { recordedAt: '2026-12-09T00:00:00.000Z', localStoppedConfirmedAt: '2026-12-09T00:00:00.000Z' } },
        }
        return localState
      }),
      recordRelease: vi.fn(async () => localState),
    },
    org: {
      getOrgStatus: vi.fn(async () => orgState),
      inspectInvite: vi.fn(async () => { throw new Error('unused') }),
      beginInvite: vi.fn(async () => { throw new Error('unused') }),
      completeInvite: vi.fn(async () => orgState),
      beginFirstAdmin: vi.fn(async () => { throw new Error('unused') }),
      saveFirstAdminDevice: vi.fn(async () => {
        orgState = makeOrgSummary({ connected: true })
        return orgState
      }),
      beginAdminSessionChallenge: vi.fn(async () => { throw new Error('unused') }),
      probeMemberEndpoint: vi.fn(async () => true),
      revokeOwnDevice: vi.fn(async () => {
        orgState = makeOrgSummary({ connected: false })
        return orgState
      }),
      disconnectOrg: vi.fn(async () => {
        orgState = makeOrgSummary({ connected: false })
        return orgState
      }),
      clearDraft: vi.fn(async () => orgState),
    },
    review: {
      pickWorkspaceFolder: vi.fn(async () => null),
      scanWorkspaceFolder: vi.fn(async () => { throw new Error('unused') }),
      submitRequest: vi.fn(async () => { throw new Error('unused') }),
    },
    inbox: {
      listRequests: vi.fn(async () => ({
        tenantId: 'tenant-eco',
        organizationName: '绿水公益基金会',
        isHostAdmin: true,
        pendingCount: requestState.status === 'pending' ? 1 : 0,
        totalCount: 1,
        requests: [requestState],
      })),
      getRequest: vi.fn(async () => requestState),
    },
  }

  return {
    actions,
    broker,
    setSaved: (next: SavedLinuxConnectionStatusClient | null) => { savedState = next },
    setInspect: (next: CloudInspectResult) => { inspectState = next },
    setRequest: (next: CloudPublicationRequestClient) => { requestState = next },
    setOrg: (next: CloudOrgConnectionSummary) => { orgState = next },
  }
}

describe('Lane 1: saved Linux connection recovery, targeted recovery, and in-context verification', () => {
  it('restores saved enrollment on cold start, collapses new-server form, and never falsely shows Connected when offline or service_unavailable', async () => {
    const t = (key: ImLocaleKey) => zh[key]
    const fixture = createFixture({
      saved: makeSavedStatus({
        state: 'reconnecting',
        tunnelAlive: false,
        serviceReachable: false,
        adminSessionActive: false,
        adminSessionExpiresAt: null,
        nextRetryInMs: 4000,
      }),
      session: null,
    })

    render(<ResidentPublishPanel actions={fixture.actions} t={t} />)

    // While reconnecting, header and banner MUST NOT claim Connected.
    await waitFor(() => {
      expect(screen.getByTestId('cloud-transport-health-badge').textContent).toBe(zh.cloudConnStateReconnecting)
    })
    expect(screen.queryByText(zh.cloudOrgConnectedBadge)).toBeNull()

    // Service comes up on SSH forward but Linux resident is restarting -> service_unavailable, still NOT Connected.
    fixture.setSaved(makeSavedStatus({
      state: 'service_unavailable',
      tunnelAlive: true,
      serviceReachable: false,
      adminSessionActive: false,
      adminSessionExpiresAt: null,
    }))
    fireEvent(window, new Event('online'))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-transport-health-badge').textContent).toBe(zh.cloudConnStateServiceUnavailable)
    })
    expect(screen.queryByText(zh.cloudOrgConnectedBadge)).toBeNull()

    // Linux service recovers -> transitions cleanly to Connected while keeping admin session state independent.
    fixture.setSaved(makeSavedStatus({
      state: 'connected',
      tunnelAlive: true,
      serviceReachable: true,
      adminSessionActive: false,
      adminSessionExpiresAt: null,
    }))
    fireEvent(window, new Event('focus'))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-transport-health-badge').textContent).toBe(zh.cloudConnStateConnected)
    })
    expect(screen.getByTestId('cloud-admin-auth-status').textContent).toBe(zh.cloudConnAdminExpired)

    // Opening "Connect my Linux server" shows the saved server card, NOT a repeated blank setup form.
    fireEvent.click(screen.getByTestId('cloud-tab-install'))
    const savedCard = await screen.findByTestId('saved-linux-server-card')
    expect(savedCard.textContent).toContain('ubuntu@cloud.ngo.example:22')
    expect(savedCard.textContent).toContain('eco-admin.pem')
    const details = screen.getByTestId('linux-server-setup').querySelector('details')
    expect(details?.open).toBe(false)
  })

  it('persists explicit disconnect across relaunch and restores saved connection on one-click Reconnect', async () => {
    const t = (key: ImLocaleKey) => zh[key]
    const fixture = createFixture({
      saved: makeSavedStatus({ state: 'service_unavailable', tunnelAlive: true, serviceReachable: false }),
    })

    const view = render(<ResidentPublishPanel actions={fixture.actions} t={t} />)
    await screen.findByTestId('cloud-saved-connection-banner')

    // Disconnect even while service is unreachable MUST still persist disconnectSavedLinux!
    fireEvent.click(screen.getByRole('button', { name: zh.cloudOrgDisconnect }))
    await waitFor(() => {
      expect(fixture.broker.disconnectSavedLinux).toHaveBeenCalledExactlyOnceWith(BASE_CONNECTION)
    })

    // Simulated Desktop relaunch: orgStatus is disconnected, savedLinuxStatus returns persisted disconnected record.
    view.unmount()
    render(<ResidentPublishPanel actions={fixture.actions} t={t} />)
    await waitFor(() => {
      expect(screen.getByTestId('cloud-transport-health-badge').textContent).toBe(zh.cloudConnStateDisconnected)
    })

    // User clicks one-click Reconnect -> calls reconnectSavedLinux and resumes enrollment cleanly.
    fireEvent.click(screen.getByTestId('cloud-saved-reconnect-btn'))
    await waitFor(() => {
      expect(fixture.broker.reconnectSavedLinux).toHaveBeenCalledExactlyOnceWith(BASE_CONNECTION)
      expect(fixture.broker.resumeSavedLinux).toHaveBeenCalledExactlyOnceWith(BASE_CONNECTION)
      expect(screen.getByTestId('cloud-transport-health-badge').textContent).toBe(zh.cloudConnStateConnected)
    })
  })

  it('surfaces targeted Desktop recovery controls for key_unavailable, trust_changed, and device_revoked', async () => {
    const t = (key: ImLocaleKey) => en[key]

    // 1. Key unavailable -> native key replacement button updates saved key.
    const keyFix = createFixture({
      saved: makeSavedStatus({
        state: 'key_unavailable',
        reasonCode: 'SSH_IDENTITY_PERMISSIONS',
        recoveryAction: 'update_key',
        tunnelAlive: false,
        serviceReachable: false,
      }),
    })
    const v1 = render(<ResidentPublishPanel actions={keyFix.actions} t={t} />)
    const updateBtn = await screen.findByTestId('cloud-saved-update-key-btn')
    fireEvent.click(updateBtn)
    await waitFor(() => {
      expect(keyFix.broker.updateSavedLinuxKey).toHaveBeenCalledExactlyOnceWith(BASE_CONNECTION)
      expect(screen.getByTestId('cloud-transport-health-badge').textContent).toBe(en.cloudConnStateConnected)
    })
    v1.unmount()

    // 2. Trust changed -> offers targeted trust re-verification instead of auto-retrying.
    const trustFix = createFixture({
      saved: makeSavedStatus({
        state: 'trust_changed',
        reasonCode: 'HOST_KEY_MISMATCH',
        recoveryAction: 'reverify_trust',
        tunnelAlive: false,
        serviceReachable: false,
      }),
    })
    const v2 = render(<ResidentPublishPanel actions={trustFix.actions} t={t} />)
    expect((await screen.findByTestId('cloud-transport-health-badge')).textContent).toBe(en.cloudConnStateTrustChanged)
    expect(screen.getByTestId('cloud-saved-open-recovery-btn').textContent).toBe(en.cloudConnReverifyTrustBtn)
    v2.unmount()

    // 3. Revoked device -> offers re-registration instead of false Connected state.
    const revFix = createFixture({
      saved: makeSavedStatus({
        state: 'device_revoked',
        reasonCode: 'DEVICE_REVOKED',
        recoveryAction: 'reenroll',
        tunnelAlive: true,
        serviceReachable: true,
        adminSessionActive: false,
        adminSessionExpiresAt: null,
      }),
      session: null,
    })
    render(<ResidentPublishPanel actions={revFix.actions} t={t} />)
    expect((await screen.findByTestId('cloud-transport-health-badge')).textContent).toBe(en.cloudConnStateDeviceRevoked)
    expect(screen.getByTestId('cloud-saved-open-recovery-btn').textContent).toBe(en.cloudConnReenrollBtn)
  })

  it('verifies an expired admin session in context on Pending approvals, resumes approval, and reconciles uncertain writes', async () => {
    const t = (key: ImLocaleKey) => zh[key]
    const fixture = createFixture({
      saved: makeSavedStatus({ state: 'connected', adminSessionActive: false, adminSessionExpiresAt: null }),
      session: null,
    })

    render(<ResidentPublishPanel actions={fixture.actions} t={t} />)
    await screen.findByTestId('cloud-saved-connection-banner')
    fireEvent.click(screen.getByTestId('cloud-tab-inbox'))

    const approveBtn = await screen.findByTestId('cloud-inbox-approve-activate-btn') as HTMLButtonElement
    expect(approveBtn.disabled).toBe(false)
    expect(screen.getByTestId('cloud-inbox-session-warning').textContent).toBe(zh.cloudInboxVerifyInContextHint)

    // First attempt: simulates transport disconnect with unknown write outcome while server actually activated!
    vi.mocked(fixture.broker.privilegedRequest).mockRejectedValueOnce(new Error('TLS_TRANSPORT_ERROR: socket hang up'))
    fixture.setRequest({ ...makePendingRequest(), status: 'activated' })
    fireEvent.click(approveBtn)

    await waitFor(() => {
      // Verified existing saved device in context first, then resumed privilegedRequest, then reconciled!
      expect(fixture.broker.resumeSavedLinux).toHaveBeenCalledExactlyOnceWith(BASE_CONNECTION)
      expect(fixture.broker.privilegedRequest).toHaveBeenCalledTimes(1)
      expect(fixture.actions.inbox!.getRequest).toHaveBeenCalledWith('req-pilot-01')
      expect(screen.getByText(zh.cloudWriteUncertainReconciled)).toBeTruthy()
    })
  })

  it('verifies an expired admin session in context from Shared Employees before toggling policy', async () => {
    const t = (key: ImLocaleKey) => zh[key]
    const fixture = createFixture({ session: null })
    const shared: SharedEmployeeActions = {
      list: vi.fn(async () => ({
        tenantId: 'tenant-eco',
        directPublishEnabled: false,
        employees: [{
          employeeId: 'emp-1',
          revisionId: 'rev-1',
          name: '流域巡护专员',
          ownerMemberId: 'admin-alice',
          updatedAt: '2026-12-09T00:00:00.000Z',
        }],
      })),
      publish: vi.fn(async () => { throw new Error('unused') }),
      chats: vi.fn(async () => ({ conversations: [] })),
      read: vi.fn(async () => { throw new Error('unused') }),
      send: vi.fn(async () => { throw new Error('unused') }),
    }

    render(
      <SharedEmployeeDirectoryEntry
        getOrgStatus={fixture.actions.org!.getOrgStatus}
        shared={shared}
        broker={fixture.broker}
        t={t}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: zh.sharedDirectory }))
    const enableBtn = await screen.findByRole('button', { name: zh.sharedPolicyOn })
    fireEvent.click(enableBtn)

    await waitFor(() => {
      expect(fixture.broker.resumeSavedLinux).toHaveBeenCalledExactlyOnceWith(BASE_CONNECTION)
      expect(fixture.broker.privilegedRequest).toHaveBeenCalledWith(expect.objectContaining({
        path: '/v1/org/employees/policy',
        body: { enabled: true },
      }))
    })
  })
})

describe('Lane 2: cloud Feishu administration, error routing, and guided pilot participant grants', () => {
  it('tests and configures cloud DingTalk from a registered Mac without exposing its secret in the renderer', async () => {
    const fixture = createFixture({
      saved: makeSavedStatus({ state: 'connected', adminSessionActive: false, adminSessionExpiresAt: null }),
      session: null,
    })
    const credentials = { clientId: 'ding-app', corpId: 'ding-corp', senderId: 'sender-1', conversationId: 'cid-test' }
    const cloudDingTalk = vi.fn()
      .mockResolvedValueOnce({ ok: true, configured: false, clientId: null, corpId: null, senderId: null, conversationId: null,
        credentials: 'missing', listenerState: 'not_configured', rolledBack: false })
      .mockResolvedValueOnce({ ok: true, configured: true, ...credentials,
        credentials: 'verified', listenerState: 'active', rolledBack: false })
    vi.stubGlobal('__DSH_ADMIN_BROKER__', { cloudDingTalk })
    vi.mocked(fixture.broker.cloudDingTalk).mockImplementation(createWindowNativeAdminBroker().cloudDingTalk)
    render(<ResidentPublishPanel actions={fixture.actions} t={key => zh[key]} />)

    fireEvent.click(await screen.findByTestId('cloud-tab-dingtalk'))
    const settings = await screen.findByTestId('cloud-dingtalk-admin-section')
    const configure = within(settings).getByRole('button', { name: zh.cloudDingTalkConfigure })
    expect(configure).toHaveProperty('disabled', true)
    expect(settings.querySelector('input[type="password"]')).toBeNull()
    fireEvent.click(within(settings).getByRole('button', { name: zh.cloudDingTalkTest }))

    await within(settings).findByText(zh.cloudDingTalkNotConfigured)
    expect(fixture.broker.resumeSavedLinux).toHaveBeenCalledExactlyOnceWith(BASE_CONNECTION)
    expect(cloudDingTalk).toHaveBeenNthCalledWith(1, { connection: BASE_CONNECTION, action: 'test' })

    fireEvent.change(within(settings).getByLabelText(zh.cloudDingTalkClientId), { target: { value: credentials.clientId } })
    fireEvent.change(within(settings).getByLabelText(zh.cloudDingTalkCorpId), { target: { value: credentials.corpId } })
    fireEvent.change(within(settings).getByLabelText(zh.cloudDingTalkSenderId), { target: { value: credentials.senderId } })
    fireEvent.change(within(settings).getByLabelText(zh.cloudDingTalkConversationId), { target: { value: credentials.conversationId } })
    fireEvent.click(configure)
    await within(settings).findByText(zh.cloudDingTalkReady)
    expect(cloudDingTalk).toHaveBeenNthCalledWith(2, { connection: BASE_CONNECTION, action: 'configure', ...credentials })
    expect(fixture.broker.cloudFeishu).not.toHaveBeenCalled()
  })

  it('reuses local DingTalk verified IDs and prevents a second listener for that application', async () => {
    const fixture = createFixture()
    const localDingTalk: ImSnapshot = {
      channel: 'dingtalk', enabled: true, secretConfigured: true, phase: 'connected', error: null,
      config: {
        appId: 'ding-app', tenantId: 'ding-corp', senderId: '$:sender-1', chatId: 'cid+same/==',
        cwd: '/workspace', provider: 'deepseek-official', model: 'deepseek-chat',
      },
    }
    const t = (key: ImLocaleKey) => zh[key]
    const { rerender } = render(<ResidentPublishPanel actions={fixture.actions} localDingTalk={localDingTalk} t={t} />)
    fireEvent.click(await screen.findByTestId('cloud-tab-dingtalk'))
    const settings = await screen.findByTestId('cloud-dingtalk-admin-section')
    fireEvent.click(within(settings).getByRole('button', { name: zh.cloudDingTalkCopyLocal }))
    expect(within(settings).getByLabelText(zh.cloudDingTalkConversationId)).toHaveProperty('value', 'cid+same/==')
    expect(within(settings).getByText(zh.cloudDingTalkLocalConflict)).toBeTruthy()
    const configure = within(settings).getByRole('button', { name: zh.cloudDingTalkConfigure })
    expect(configure).toHaveProperty('disabled', true)

    rerender(<ResidentPublishPanel actions={fixture.actions} localDingTalk={{
      ...localDingTalk, enabled: false, phase: 'off',
    }} t={t} />)
    expect(configure).toHaveProperty('disabled', false)
  })

  it('never leaks legacy Bootstrap Secret UI for native devices, blocks local listener conflict, configures/rotates Feishu without secret inputs, and maps version_mismatch to Linux update', async () => {
    const t = (key: ImLocaleKey) => zh[key]
    const fixture = createFixture({
      saved: makeSavedStatus({ state: 'connected', adminSessionActive: false, adminSessionExpiresAt: null }),
      session: null,
      localStatus: {
        localFeishuAppId: 'cli_pilot_999',
        localFeishuEnabled: true,
        localFeishuPairingActive: false,
      },
      inspect: makeInspect({
        feishuListener: {
          verification: 'unreachable',
          configuredAppId: null,
          botOpenId: null,
          websocketState: 'stopped',
          listenerState: 'not_configured',
          ingressEnabled: false,
          releasedApps: {},
        },
      }),
    })

    render(<ResidentPublishPanel actions={fixture.actions} t={t} />)
    await screen.findByTestId('cloud-saved-connection-banner')
    fireEvent.click(screen.getByTestId('cloud-tab-feishu'))

    // Native device MUST NOT fall back to legacy Bootstrap Secret form even when admin session is expired!
    const feishuSection = await screen.findByTestId('cloud-feishu-admin-section')
    expect(screen.queryByText(zh.cloudBootstrapSecret)).toBeNull()
    expect(feishuSection.querySelector('input[type="password"]')).toBeNull()

    // Enter App ID owned by local Desktop -> local ownership interlock blocks configure until transferred!
    const appIdInput = screen.getByTestId('cloud-feishu-app-id-input') as HTMLInputElement
    fireEvent.change(appIdInput, { target: { value: 'cli_pilot_999' } })
    const conflictBox = await screen.findByTestId('cloud-feishu-local-conflict')
    expect(screen.getByTestId<HTMLButtonElement>('cloud-feishu-configure-btn').disabled).toBe(true)

    fireEvent.click(within(conflictBox).getByRole('button', { name: zh.cloudTransferOwnership }))
    await waitFor(() => {
      expect(fixture.actions.transferLocalOwnership).toHaveBeenCalledExactlyOnceWith('cli_pilot_999')
      expect(screen.getByTestId<HTMLButtonElement>('cloud-feishu-configure-btn').disabled).toBe(false)
    })

    vi.stubGlobal('__DSH_ADMIN_BROKER__', { cloudFeishu: async () => linuxFeishuReady })
    vi.mocked(fixture.broker.cloudFeishu).mockImplementation(createWindowNativeAdminBroker().cloudFeishu)

    // Exercise the native client's parser against the Linux helper's success response.
    fixture.setInspect(makeInspect({
      feishuListener: {
        verification: 'verified',
        configuredAppId: 'cli_pilot_999',
        botOpenId: 'ou_bot_cloud_01',
        websocketState: 'connected',
        listenerState: 'active',
        ingressEnabled: true,
        releasedApps: {},
      },
    }))
    fireEvent.click(screen.getByTestId('cloud-feishu-configure-btn'))
    await waitFor(() => {
      expect(fixture.broker.resumeSavedLinux).toHaveBeenCalledExactlyOnceWith(BASE_CONNECTION)
      expect(fixture.broker.cloudFeishu).toHaveBeenCalledWith({
        connection: BASE_CONNECTION,
        action: 'configure',
        appId: 'cli_pilot_999',
        domain: 'https://open.feishu.cn',
      })
      expect(screen.getByTestId('cloud-feishu-admin-notice').textContent).toBe(zh.cloudFeishuConfiguredNotice)
    })
    // Resolved bot_open_id and App ID are reflected immediately in status summary and group binding form.
    expect(screen.getByTestId('cloud-feishu-status-summary').textContent).toContain('ou_bot_cloud_01')

    // Actionable error checks: permissions error, rolled-back error, uncertain apply, and version_mismatch -> update tab!
    vi.mocked(fixture.broker.cloudFeishu).mockRejectedValueOnce(new Error('feishu_event_permissions'))
    fireEvent.click(screen.getByTestId('cloud-feishu-rotate-btn'))
    expect((await screen.findByTestId('cloud-feishu-admin-error')).textContent).toContain(zh.cloudFeishuErrPermissions)

    vi.mocked(fixture.broker.cloudFeishu).mockRejectedValueOnce(new Error('restored_previous_configuration:websocket_unavailable'))
    fireEvent.click(screen.getByTestId('cloud-feishu-rotate-btn'))
    expect((await screen.findByTestId('cloud-feishu-admin-error')).textContent).toContain(zh.cloudFeishuErrRestored)

    vi.mocked(fixture.broker.cloudFeishu).mockRejectedValueOnce(new Error('uncertain_apply'))
    fireEvent.click(screen.getByTestId('cloud-feishu-test-btn'))
    expect((await screen.findByTestId('cloud-feishu-admin-error')).textContent).toContain(zh.cloudFeishuErrUncertain)

    vi.mocked(fixture.broker.cloudFeishu).mockRejectedValueOnce(new Error('version_mismatch'))
    fireEvent.click(screen.getByTestId('cloud-feishu-test-btn'))
    const updateRouteBtn = await screen.findByTestId('cloud-feishu-open-update-btn')
    fireEvent.click(updateRouteBtn)

    // Clicking "Open Linux server update" switches directly to the saved server upgrade action!
    const upgradeBtn = await screen.findByTestId('saved-linux-upgrade-btn')
    fireEvent.click(upgradeBtn)
    await waitFor(() => {
      expect(fixture.broker.installSavedLinux).toHaveBeenCalledExactlyOnceWith(BASE_CONNECTION)
    })
  })

  it('reports an unconfigured Linux listener and keeps the App ID draft when testing', async () => {
    const fixture = createFixture({
      inspect: makeInspect({
        feishuListener: {
          verification: 'unreachable',
          configuredAppId: null,
          botOpenId: null,
          websocketState: 'stopped',
          listenerState: 'not_configured',
          ingressEnabled: false,
          releasedApps: {},
        },
      }),
    })
    vi.stubGlobal('__DSH_ADMIN_BROKER__', {
      cloudFeishu: async () => ({
        ok: true,
        configured: false,
        appId: null,
        botOpenId: null,
        botName: null,
        credentials: 'missing',
        platformConnectivity: 'not_checked',
        websocket: 'not_configured',
        routeReadiness: 'standalone',
        listenerState: 'not_configured',
        standaloneReconciled: false,
        rolledBack: false,
      }),
    })
    vi.mocked(fixture.broker.cloudFeishu).mockImplementation(createWindowNativeAdminBroker().cloudFeishu)

    render(<ResidentPublishPanel actions={fixture.actions} t={key => zh[key]} />)
    await screen.findByTestId('cloud-saved-connection-banner')
    fireEvent.click(screen.getByTestId('cloud-tab-feishu'))
    const appIdField = await screen.findByTestId<HTMLInputElement>('cloud-feishu-app-id-input')
    fireEvent.change(appIdField, { target: { value: 'cli_draft' } })
    fireEvent.click(screen.getByTestId('cloud-feishu-test-btn'))

    expect((await screen.findByTestId('cloud-feishu-admin-notice')).textContent).toBe(zh.cloudFeishuErrNotConfigured)
    expect(appIdField.value).toBe('cli_draft')
    expect(screen.queryByTestId('cloud-feishu-admin-error')).toBeNull()

    vi.stubGlobal('__DSH_ADMIN_BROKER__', {
      cloudFeishu: async () => ({
        ...linuxFeishuReady,
        websocket: 'connecting',
        routeReadiness: 'needs_reconcile',
      }),
    })
    fireEvent.click(screen.getByTestId('cloud-feishu-test-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-feishu-admin-notice').textContent).toBe(zh.cloudFeishuTestNotReady)
    })
  })

  it('guides pilot participant 1:1 DM verification, confirms per-user grant with native confirmation, populates group binding, and revokes access', async () => {
    const t = (key: ImLocaleKey) => zh[key]
    const challengeId = '11111111-1111-4111-8111-111111111111'
    const grantId = '22222222-2222-4222-8222-222222222222'
    const pendingChallenge: CloudParticipantChallengeClient = {
      challengeId,
      tenantId: 'tenant-eco',
      appId: 'cli_cloud_pilot',
      projectCode: 'proj-river',
      label: '试点成员 A',
      memberId: null,
      status: 'pending',
      expiresAt: '2099-01-01T00:00:00.000Z',
      capturedChatId: null,
      capturedPerson: null,
      capturedAt: null,
      confirmedAt: null,
      createdAt: '2026-12-09T00:00:00.000Z',
    }
    const capturedChallenge: CloudParticipantChallengeClient = {
      ...pendingChallenge,
      status: 'captured',
      capturedChatId: 'oc_dm_pilot_a',
      capturedPerson: {
        provider: 'feishu',
        appId: 'cli_cloud_pilot',
        tenantId: 'feishu_org_1',
        family: 'open_id',
        value: 'ou_pilot_a',
      },
      capturedAt: '2026-12-09T00:01:00.000Z',
    }
    const activeParticipant: CloudFeishuParticipantClient = {
      grantId,
      tenantId: 'tenant-eco',
      appId: 'cli_cloud_pilot',
      projectCode: 'proj-river',
      label: '试点成员 A',
      memberId: null,
      person: capturedChallenge.capturedPerson!,
      dmChatId: 'oc_dm_pilot_a',
      bindingKey: 'feishu:cli_cloud_pilot:feishu_org_1:oc_dm_pilot_a:ou_pilot_a',
      status: 'active',
      grantedByTokenId: 'tok-1',
      grantedAt: '2026-12-09T00:02:00.000Z',
      revokedAt: null,
      revokedByTokenId: null,
      revokedReason: null,
    }

    const fixture = createFixture()
    let currentInspect = makeInspect()
    vi.mocked(fixture.broker.adminApiRequest).mockImplementation(async (args) => {
      if (args.path === '/v1/admin/deployments/inspect') return { statusCode: 200, body: currentInspect }
      if (args.path === '/v1/admin/feishu/participants/begin') {
        return { statusCode: 200, body: { challenge: pendingChallenge, code: 'OCTOPUS-DM-TEST1234' } }
      }
      if (args.path === '/v1/admin/feishu/participants/status') {
        return { statusCode: 200, body: { challenge: capturedChallenge } }
      }
      return { statusCode: 200, body: {} }
    })
    vi.mocked(fixture.broker.privilegedRequest).mockImplementation(async (args) => {
      if (args.path === '/v1/admin/feishu/participants/confirm') {
        currentInspect = makeInspect({ participants: [activeParticipant] })
        return {
          statusCode: 200,
          body: { participant: activeParticipant, challenge: { ...capturedChallenge, status: 'confirmed' } },
        }
      }
      if (args.path === '/v1/admin/feishu/participants/revoke') {
        const revoked: CloudFeishuParticipantClient = {
          ...activeParticipant,
          status: 'revoked',
          revokedAt: '2026-12-09T00:05:00.000Z',
          revokedReason: 'revoked_from_desktop',
        }
        currentInspect = makeInspect({ participants: [revoked] })
        return { statusCode: 200, body: { participant: revoked } }
      }
      return { statusCode: 200, body: {} }
    })

    render(<ResidentPublishPanel actions={fixture.actions} t={t} />)
    await screen.findByTestId('cloud-saved-connection-banner')
    fireEvent.click(screen.getByTestId('cloud-tab-feishu'))

    const labelInput = await screen.findByTestId('cloud-participant-label-input')
    fireEvent.change(labelInput, { target: { value: '试点成员 A' } })
    fireEvent.click(screen.getByTestId('cloud-participant-begin-btn'))

    expect((await screen.findByTestId('cloud-participant-code-box')).textContent).toContain('OCTOPUS-DM-TEST1234')

    fireEvent.click(screen.getByTestId('cloud-participant-poll-btn'))
    expect((await screen.findByTestId('cloud-participant-captured-box')).textContent).toContain('ou_pilot_a')

    fireEvent.click(screen.getByTestId('cloud-participant-confirm-btn'))
    await waitFor(() => {
      const confirmCall = vi.mocked(fixture.broker.privilegedRequest).mock.calls
        .find(([call]) => call.path === '/v1/admin/feishu/participants/confirm')?.[0]
      expect(confirmCall?.confirmation.action).toBe('grant_feishu_participant')
      expect(confirmCall?.confirmation.requestId).toBe(challengeId)
      expect(screen.getByTestId(`cloud-participant-row-${grantId}`).textContent).toContain(zh.cloudParticipantActiveBadge)
    })

    // Selecting the verified participant auto-fills group binding tenant & claimant open_id!
    fireEvent.click(screen.getByTestId(`cloud-participant-use-group-${grantId}`))
    expect(screen.getByLabelText<HTMLInputElement>(zh.cloudBindingTenantId).value).toBe('feishu_org_1')
    expect(screen.getByLabelText<HTMLInputElement>(zh.cloudBindingSenderId).value).toBe('ou_pilot_a')

    // Revoking participant triggers native confirmation and updates row to Revoked.
    fireEvent.click(screen.getByTestId(`cloud-participant-revoke-${grantId}`))
    await waitFor(() => {
      const revokeCall = vi.mocked(fixture.broker.privilegedRequest).mock.calls
        .find(([call]) => call.path === '/v1/admin/feishu/participants/revoke')?.[0]
      expect(revokeCall?.confirmation.action).toBe('revoke_feishu_participant')
      expect(revokeCall?.confirmation.requestId).toBe(grantId)
      expect(screen.getByTestId(`cloud-participant-row-${grantId}`).textContent).toContain(zh.cloudParticipantRevokedBadge)
    })
  })
})

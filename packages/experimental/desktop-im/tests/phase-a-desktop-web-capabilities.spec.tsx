// @vitest-environment jsdom
/**
 * Phase A Desktop UI verification for public web capability selection, standing-team/legacy
 * gating, direct-publish blocking, per-audience effective capability diffs in approval inbox,
 * separate credential presence vs last probe display in web search settings, and SSH-verified
 * immediate disable with observed authorizationSeq and idempotent operationId.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CloudReleaseReviewForm, type CloudReleaseReviewActions } from '../src/client/CloudReleaseReviewForm.tsx'
import { CloudApprovalInboxSection, type CloudInboxCompanionActions } from '../src/client/CloudApprovalInboxSection.tsx'
import { CloudWebSearchSettings } from '../src/client/CloudWebSearchSettings.tsx'
import { CloudActiveCapabilitiesSection } from '../src/client/CloudActiveCapabilitiesSection.tsx'
import { en, zh, type ImLocaleKey } from '../src/client/locales.ts'
import type {
  CloudCapabilityStatusClient,
  CloudOrgConnectionSummary,
  CloudPublicationRequestClient,
  LinuxCapabilitiesSnapshot,
  PublishCandidate,
} from '../src/cloud-publish-schema.ts'
import type { NativeAdminBrokerClient } from '../src/client/native-broker.ts'

afterEach(cleanup)

const tZh = (key: ImLocaleKey) => zh[key]
const tEn = (key: ImLocaleKey) => en[key]

function makeMockBroker(overrides: Partial<NativeAdminBrokerClient> = {}): NativeAdminBrokerClient {
  const unsupported = (): Promise<never> => Promise.reject(new Error('unexpected broker call in test'))
  return {
    cloudModel: unsupported,
    cloudWebSearch: unsupported,
    cloudFeishu: unsupported,
    cloudDingTalk: unsupported,
    savedLinuxStatus: unsupported,
    reconnectSavedLinux: unsupported,
    updateSavedLinuxKey: unsupported,
    installSavedLinux: unsupported,
    resumeSavedLinux: unsupported,
    disconnectSavedLinux: unsupported,
    pickBootstrapIdentity: unsupported,
    discoverLinux: unsupported,
    installLinux: unsupported,
    enrollLinux: unsupported,
    isolationStatus: unsupported,
    sessionStatus: unsupported,
    clearSession: unsupported,
    probeSshHostKey: unsupported,
    trustSshHostKey: unsupported,
    sshVerifyChallenge: unsupported,
    exchangeAdminSession: unsupported,
    privilegedRequest: unsupported,
    adminApiRequest: unsupported,
    confirmProjectPublication: unsupported,
    sshInstall: unsupported,
    ...overrides,
  }
}

const V3_CAPABILITIES: LinuxCapabilitiesSnapshot = {
  protocolVersions: [1],
  manifestVersions: [1, 2, 3],
  runtimeVersion: '0.2.1-alpha.1',
  tenantId: 'tenant-a',
  platform: 'linux',
  installedTools: ['ask_user_question', 'read', 'write', 'edit', 'web_search', 'web_fetch'],
  installedSkills: [],
  supportedStandingTeams: [],
  availableModelRoutes: [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
  provisionedModelCredentialRefs: ['cred-deepseek-prod'],
  authorizedProjects: ['proj-a'],
  limits: { maxFiles: 64, maxFileBytes: 2_097_152, maxTotalBytes: 8_388_608, maxPromptChars: 32_768 },
}

const ORG_STATUS: CloudOrgConnectionSummary = {
  configured: true,
  connected: true,
  endpointUrl: 'https://127.0.0.1:8444',
  caCertPem: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
  serverCertSha256: 'a'.repeat(64),
  tenantId: 'tenant-a',
  organizationName: 'Octopus NGO',
  memberId: 'admin-1',
  displayName: 'Host Admin',
  role: 'admin',
  deviceId: '11111111-1111-4111-8111-111111111111',
  deviceLabel: 'Admin Mac',
  publicKeyFingerprint: 'b'.repeat(64),
  authorizedProjects: ['proj-a'],
  negotiatedProtocolVersion: 1,
  capabilities: V3_CAPABILITIES,
  pendingEnrollment: null,
  draft: null,
}

const EMPLOYEE_CANDIDATE: PublishCandidate = {
  kind: 'employee',
  id: 'emp-web-1',
  name: 'Public Researcher',
  description: 'Single employee',
  revision: 2,
  rosterTemplate: null,
  rosterSupported: true,
  seatCount: 1,
  seats: [{
    seatId: 'emp-web-1',
    name: 'Public Researcher',
    role: 'lead',
    responsibility: 'Research public updates',
    modelRoute: { provider: 'deepseek-official', model: 'deepseek-flash' },
    hasLocalOnlyCapabilities: false,
    localOnlyDependencies: [],
  }],
}

const TEAM_CANDIDATE: PublishCandidate = {
  kind: 'standing_team',
  id: 'team-doc-1',
  name: 'Document Squad',
  description: 'Standing team',
  revision: 1,
  rosterTemplate: 'document',
  rosterSupported: true,
  seatCount: 1,
  seats: [{
    seatId: 'lead',
    name: 'Lead',
    role: 'lead',
    responsibility: 'Lead',
    modelRoute: { provider: 'deepseek-official', model: 'deepseek-flash' },
    hasLocalOnlyCapabilities: false,
    localOnlyDependencies: [],
  }],
}

const CAPABILITY_STATUS: CloudCapabilityStatusClient = {
  version: 1,
  tenantId: 'tenant-a',
  authorizationSeq: 12,
  webReadiness: {
    search: {
      capability: 'search',
      toolRegistered: true,
      ready: true,
      providerId: 'deepseek-search-api',
      configuredProviderId: 'deepseek-search-api',
      registered: true,
      configured: true,
      credentialRequired: true,
      credentialPresent: true,
      credentialRef: 'DEEPSEEK_WEB_SEARCH_API_KEY',
      code: null,
      reason: null,
      lastProbe: {
        ok: true,
        checkedAt: '2026-12-13T12:00:00Z',
        providerId: 'deepseek-search-api',
        code: 'OK',
      },
    },
    fetch: {
      capability: 'fetch',
      toolRegistered: true,
      ready: true,
      providerId: 'http',
      configuredProviderId: 'http',
      registered: true,
      configured: true,
      credentialRequired: false,
      credentialPresent: true,
      credentialRef: null,
      code: null,
      reason: null,
      lastProbe: null,
    },
    groupWebGrantsSupported: true,
  },
  activeRevision: {
    revisionId: 'rev-3',
    generation: 4,
    sourceKind: 'employee',
    targetId: 'emp-web-1',
    targetName: 'Public Researcher',
    approvedAtSeq: 10,
    audienceScope: 'narrow',
    effectiveCapabilities: {
      private: {
        requested: ['web_search', 'web_fetch'],
        effective: ['web_search', 'web_fetch'],
        masked: [],
        unavailable: [],
        restoreRequested: [],
      },
      group: {
        requested: [],
        effective: [],
        masked: [],
        unavailable: [],
        restoreRequested: [],
      },
    },
  },
  disabledCapabilities: [],
}

describe('Phase A Desktop UI controls', () => {
  it('gates optional web capabilities to single-employee reviewed publication, disables direct publish, and respects provider/v3 readiness', async () => {
    const preflight = vi.fn()
    const validateOnServer = vi.fn()
    const submitPublicationRequest = vi.fn()
    const publishDirect = vi.fn()
    const reviewActions: CloudReleaseReviewActions = {
      pickDirectory: vi.fn(),
      listWorkspaceFiles: vi.fn(),
      preflight,
      validateOnServer,
      submitPublicationRequest,
    }

    // 1. Single employee with ready providers: shows independent private & default-off group checkboxes.
    const { rerender } = render(
      <CloudReleaseReviewForm
        candidates={[EMPLOYEE_CANDIDATE, TEAM_CANDIDATE]}
        capabilities={V3_CAPABILITIES}
        orgStatus={ORG_STATUS}
        capabilityStatus={CAPABILITY_STATUS}
        actions={reviewActions}
        publishDirect={publishDirect}
        t={tZh}
      />,
    )
    expect(screen.getByTestId('review-web-capabilities-section')).toBeTruthy()
    const privSearch = screen.getByTestId<HTMLInputElement>('review-web-private-search')
    const privFetch = screen.getByTestId<HTMLInputElement>('review-web-private-fetch')
    const grpSearch = screen.getByTestId<HTMLInputElement>('review-web-group-search')
    const grpFetch = screen.getByTestId<HTMLInputElement>('review-web-group-fetch')
    expect(privSearch.disabled).toBe(false)
    expect(privFetch.disabled).toBe(false)
    expect(grpSearch.checked).toBe(false)
    expect(grpFetch.checked).toBe(false)

    // Checking web_search disables direct publish and shows guidance pointing to reviewed publication!
    fireEvent.click(privSearch)
    expect(screen.getByTestId('review-web-direct-blocked')).toBeTruthy()
    expect(screen.getByTestId<HTMLButtonElement>('review-publish-everyone').disabled).toBe(true)

    // Switching candidate to standing_team hides optional web capability controls completely!
    fireEvent.change(screen.getByTestId('review-candidate-select'), { target: { value: 'standing_team:team-doc-1' } })
    expect(screen.queryByTestId('review-web-capabilities-section')).toBeNull()

    // 2. Old Linux server (manifestVersions [1, 2]) disables web choices and shows upgrade notice!
    fireEvent.change(screen.getByTestId('review-candidate-select'), { target: { value: 'employee:emp-web-1' } })
    rerender(
      <CloudReleaseReviewForm
        candidates={[EMPLOYEE_CANDIDATE]}
        capabilities={{ ...V3_CAPABILITIES, manifestVersions: [1, 2] }}
        orgStatus={ORG_STATUS}
        capabilityStatus={CAPABILITY_STATUS}
        actions={reviewActions}
        t={tEn}
      />,
    )
    expect(screen.getByTestId('review-web-unsupported-server')).toBeTruthy()
    expect(screen.getByTestId<HTMLInputElement>('review-web-private-search').disabled).toBe(true)
    expect(screen.getByTestId<HTMLInputElement>('review-web-private-fetch').disabled).toBe(true)

    // 3. Previously disabled capability shows explicit restoration checkbox when selected!
    rerender(
      <CloudReleaseReviewForm
        candidates={[EMPLOYEE_CANDIDATE]}
        capabilities={V3_CAPABILITIES}
        orgStatus={ORG_STATUS}
        capabilityStatus={{
          ...CAPABILITY_STATUS,
          disabledCapabilities: [{
            employeeId: 'emp-web-1',
            capability: 'web_search',
            audience: 'private',
            disabledAtSeq: 12,
            operationId: 'op-1',
            disabledByMemberId: 'admin-1',
            disabledAt: '2026-12-13T12:00:00Z',
            reason: 'stop',
          }],
        }}
        actions={reviewActions}
        t={tZh}
      />,
    )
    fireEvent.click(screen.getByTestId('review-web-private-search'))
    expect(screen.getByTestId('review-web-restore-private-search')).toBeTruthy()
  })

  it('renders per-audience effective capability diffs in CloudApprovalInboxSection and invokes SSH-verified immediate disable with native confirmation', async () => {
    const req: CloudPublicationRequestClient = {
      requestId: 'req-cap-1',
      submissionRequestId: 'sub-cap-1',
      tenantId: 'tenant-a',
      organizationName: 'Octopus NGO',
      projectCode: 'proj-a',
      sourceKind: 'employee',
      targetId: 'emp-web-1',
      targetName: 'Public Researcher',
      authorMemberId: 'member-1',
      authorDisplayName: 'Alice',
      authorDeviceId: '22222222-2222-4222-8222-222222222222',
      candidateRevisionId: 'rev-4',
      manifestDigest: 'c'.repeat(64),
      fileDigests: {},
      audienceScope: 'narrow',
      requestedAudience: {
        dmMode: 'verified_grant_only',
        groupReadable: false,
        groupDeliveryPolicy: 'dm_only',
        approvers: [],
        readers: [],
      },
      requestedAudienceDigest: 'd'.repeat(64),
      organizationWideConfirmed: false,
      baseActiveRevisionId: 'rev-3',
      diffSummary: {
        filesAdded: [],
        filesRemoved: [],
        filesChanged: [],
        toolsAdded: ['web_search'],
        toolsRemoved: [],
        audienceChanged: false,
        previousAudienceSummary: 'narrow',
        requestedAudienceSummary: 'narrow',
        capabilityDiffs: {
          private: {
            audience: 'private',
            previousEffective: [],
            requested: ['web_search'],
            available: ['web_search', 'web_fetch'],
            effective: ['web_search'],
            added: ['web_search'],
            removed: [],
            masked: [],
            restoreRequested: ['web_search'],
          },
          group: {
            audience: 'group',
            previousEffective: [],
            requested: [],
            available: ['web_search', 'web_fetch'],
            effective: [],
            added: [],
            removed: [],
            masked: [],
            restoreRequested: [],
          },
        },
      },
      status: 'pending',
      decision: null,
      activation: null,
      notifications: [],
      createdAt: '2026-12-13T12:00:00Z',
      updatedAt: '2026-12-13T12:00:00Z',
    }
    const inboxActions: CloudInboxCompanionActions = {
      listRequests: vi.fn().mockResolvedValue({
        tenantId: 'tenant-a',
        organizationName: 'Octopus NGO',
        isHostAdmin: true,
        pendingCount: 1,
        totalCount: 1,
        requests: [req],
      }),
      getRequest: vi.fn().mockResolvedValue(req),
    }
    const privilegedRequest = vi.fn<NativeAdminBrokerClient['privilegedRequest']>().mockResolvedValue({
      statusCode: 200,
      body: {
        alreadyApplied: false,
        idempotentReplay: false,
        authorizationSeq: 13,
        record: {
          employeeId: 'emp-web-1',
          capability: 'web_search',
          audience: 'private',
          disabledAtSeq: 13,
          operationId: 'op-disable-x',
          disabledByMemberId: 'admin-1',
          disabledAt: '2026-12-13T12:05:00Z',
          reason: 'stop',
        },
      },
    })
    const broker = makeMockBroker({ privilegedRequest })
    const onRefreshCapabilityStatus = vi.fn().mockResolvedValue(undefined)

    render(
      <CloudApprovalInboxSection
        orgStatus={ORG_STATUS}
        capabilityStatus={CAPABILITY_STATUS}
        onRefreshCapabilityStatus={onRefreshCapabilityStatus}
        broker={broker}
        isolation={{ isolated: true, platform: 'macos', mechanism: 'local-auth' }}
        adminSession={{
          sessionId: 'sess-1',
          tenantId: 'tenant-a',
          organizationName: 'Octopus NGO',
          memberId: 'admin-1',
          deviceId: '11111111-1111-4111-8111-111111111111',
          endpointUrl: 'https://127.0.0.1:8444',
          expiresAt: '2026-12-13T13:00:00Z',
          grantGeneration: 1,
          registerGeneration: 1,
        }}
        actions={inboxActions}
        onAdminSessionInvalidated={vi.fn()}
        t={tZh}
      />,
    )

    // Verify per-audience capability diffs render in inbox detail!
    await waitFor(() => {
      expect(screen.getByTestId('cloud-inbox-capability-diffs')).toBeTruthy()
    })
    expect(screen.getByTestId('cloud-inbox-capability-diff-private').textContent).toContain('web_search')
    expect(screen.getByTestId('cloud-inbox-capability-diff-group').textContent).toContain('无')

    // Click Immediate Disable for active employee's private web_search!
    fireEvent.click(screen.getByTestId('cloud-disable-capability-web_search-private'))
    await waitFor(() => {
      expect(privilegedRequest).toHaveBeenCalledTimes(1)
    })
    const call = privilegedRequest.mock.calls[0]?.[0]
    expect(call).toBeDefined()
    if (!call) throw new Error('expected privilegedRequest call')
    expect(call.path).toBe('/v1/admin/deployments/capabilities/disable')
    expect(call.body).toMatchObject({
      employeeId: 'emp-web-1',
      capability: 'web_search',
      audience: 'private',
      expectedAuthorizationSeq: 12,
    })
    expect(typeof call.body.operationId).toBe('string')
    expect(call.confirmation).toMatchObject({
      action: 'disable_employee_capability',
      requestId: call.body.operationId,
      candidateRevisionId: 'emp-web-1:web_search:private',
    })
    expect(screen.getByTestId('cloud-disable-capability-notice').textContent).toContain('#13')
    expect(onRefreshCapabilityStatus).toHaveBeenCalled()
  })

  it('displays credential presence separately from last probe in CloudWebSearchSettings and routes configure/rotate/test through native broker', async () => {
    const cloudWebSearch = vi.fn().mockResolvedValue({
      providerId: 'deepseek-search-api',
      credentialPresent: true,
      tested: true,
      lastProbe: {
        ok: true,
        checkedAt: '2026-12-13T12:10:00Z',
        providerId: 'deepseek-search-api',
        code: 'OK',
      },
    })
    const broker = makeMockBroker({ cloudWebSearch })
    const onSuccess = vi.fn()
    const run = async (work: () => Promise<void>) => { await work() }

    render(
      <CloudWebSearchSettings
        connection={{
          tenantId: 'tenant-a',
          endpointUrl: 'https://127.0.0.1:8444',
          serverCertSha256: 'a'.repeat(64),
        }}
        webReadiness={{
          ...CAPABILITY_STATUS.webReadiness,
          search: {
            ...CAPABILITY_STATUS.webReadiness.search,
            credentialPresent: true,
            lastProbe: {
              ok: false,
              checkedAt: '2026-12-13T11:00:00Z',
              providerId: 'deepseek-search-api',
              code: 'provider_401',
            },
          },
        }}
        broker={broker}
        t={tZh}
        busy={false}
        run={run}
        onSuccess={onSuccess}
      />,
    )

    expect(screen.getByTestId('cloud-web-search-credential-status').textContent).toContain(zh.cloudWebSearchCredPresent)
    expect(screen.getByTestId('cloud-web-search-last-probe').textContent).toContain('provider_401')
    expect(screen.getByTestId('cloud-web-fetch-readiness-status').textContent).toContain(zh.cloudWebFetchReady)

    fireEvent.click(screen.getByTestId('cloud-web-search-rotate-btn'))
    await waitFor(() => {
      expect(cloudWebSearch).toHaveBeenCalledWith({
        action: 'rotate',
        connection: {
          tenantId: 'tenant-a',
          endpointUrl: 'https://127.0.0.1:8444',
          serverCertSha256: 'a'.repeat(64),
        },
      })
    })
    expect(onSuccess).toHaveBeenCalledWith(zh.cloudWebSearchRotated)
    expect(screen.getByTestId('cloud-web-search-last-probe').textContent).toContain('OK')
  })

  it('keeps CloudActiveCapabilitiesSection disable buttons disabled without OS isolation', () => {
    render(
      <CloudActiveCapabilitiesSection
        capabilityStatus={CAPABILITY_STATUS}
        orgStatus={ORG_STATUS}
        broker={makeMockBroker()}
        isolation={{ isolated: false, platform: 'web', code: 'ISOLATION_UNAVAILABLE' }}
        adminSession={null}
        onAdminSessionInvalidated={vi.fn()}
        onRefreshStatus={vi.fn().mockResolvedValue(undefined)}
        t={tEn}
      />,
    )
    expect(screen.getByTestId<HTMLButtonElement>('cloud-disable-capability-web_search-private').disabled).toBe(true)
  })
})

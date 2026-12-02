// @vitest-environment jsdom
/**
 * Desktop v2 UI verification for organization onboarding (no Feishu),
 * interactive file picker & upload preview, automatic single-choice inventory,
 * narrowest default audience + explicit org-wide confirmation, local-only Cua warnings,
 * server-backed durable inbox (`云端管理 → 待审批`), exact request-ID lookup,
 * native broker confirmation binding, host-key mismatch stop, and fail-closed isolation.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ResidentPublishPanel, type ResidentCloudActions } from '../src/client/ResidentPublishPanel.tsx'
import { zh, en, type ImLocaleKey } from '../src/client/locales.ts'
import type { NativeAdminBrokerClient } from '../src/client/native-broker.ts'
import type {
  CloudOrgConnectionSummary,
  CloudPublicationRequestClient,
  PublishCandidate,
  ResidentAdminStatus,
} from '../src/cloud-publish-schema.ts'

afterEach(cleanup)

const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)
const REQ_ID = 'REQ-20261202-001'

function makeFixture(options: { isolated?: boolean; withSession?: boolean } = {}) {
  const isolated = options.isolated ?? true
  const withSession = options.withSession ?? true
  const capabilities = {
    protocolVersions: [1],
    manifestVersions: [1],
    runtimeVersion: '0.2.1-alpha.1',
    tenantId: 'tenant-eco',
    platform: 'linux' as const,
    installedTools: ['ask_user_question', 'read', 'write', 'edit'],
    installedSkills: [],
    supportedStandingTeams: ['document', 'case', 'comms'] as ('document' | 'case' | 'comms')[],
    availableModelRoutes: [{ provider: 'deepseek-official', model: 'deepseek-chat' }],
    provisionedModelCredentialRefs: ['cred-deepseek-eco'],
    authorizedProjects: ['proj-river'],
    limits: { maxFiles: 64, maxFileBytes: 2_097_152, maxTotalBytes: 8_388_608, maxPromptChars: 32_768 },
  }

  let orgState: CloudOrgConnectionSummary = {
    configured: true,
    connected: false,
    endpointUrl: 'https://127.0.0.1:8444',
    caCertPem: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
    serverCertSha256: SHA_A,
    tenantId: 'tenant-eco',
    organizationName: null,
    memberId: null,
    displayName: null,
    role: null,
    deviceId: null,
    deviceLabel: null,
    publicKeyFingerprint: null,
    authorizedProjects: [],
    negotiatedProtocolVersion: 1,
    capabilities,
    pendingEnrollment: null,
    draft: {
      sourceKind: 'employee',
      sourceId: 'emp-river',
      sourceName: '巡河专员',
      savedAt: '2026-12-02T00:00:00.000Z',
    },
  }

  const baseRequest: CloudPublicationRequestClient = {
    requestId: REQ_ID,
    submissionRequestId: 'sub-1',
    tenantId: 'tenant-eco',
    organizationName: '绿水公益基金会',
    projectCode: 'proj-river',
    sourceKind: 'employee',
    targetId: 'emp-river',
    targetName: '巡河专员',
    authorMemberId: 'mem-bob',
    authorDisplayName: '王博',
    authorDeviceId: '11111111-1111-4111-8111-111111111111',
    candidateRevisionId: 'rev-1',
    manifestDigest: SHA_A,
    fileDigests: { 'guidelines.md': SHA_B },
    audienceScope: 'narrow',
    requestedAudience: {
      dmMode: 'verified_grant_only',
      groupReadable: false,
      groupDeliveryPolicy: 'dm_only',
      approvers: [],
      readers: [],
    },
    requestedAudienceDigest: SHA_B,
    organizationWideConfirmed: false,
    baseActiveRevisionId: 'rev-0',
    diffSummary: {
      filesAdded: ['guidelines.md'],
      filesRemoved: [],
      filesChanged: [],
      toolsAdded: ['read'],
      toolsRemoved: ['desktop-operation'],
      audienceChanged: false,
      previousAudienceSummary: 'narrow',
      requestedAudienceSummary: 'narrow (proj-river)',
    },
    status: 'pending',
    decision: null,
    activation: null,
    notifications: [{
      notificationId: 'notif-1',
      eventKind: 'approval_requested',
      recipientMemberId: 'admin-alice',
      recipientDisplayName: '李艾',
      recipientRole: 'admin',
      recipientFeishuPerson: null,
      providerIdempotencyKey: '22222222-2222-4222-8222-222222222222',
      summary: {
        requestId: REQ_ID,
        applicantName: '王博',
        employeeName: '巡河专员',
        revisionId: 'rev-1',
        requestedAudienceSummary: 'narrow',
        desktopInboxPath: '云端管理 → 待审批',
      },
      status: 'unbound',
      attempts: 1,
      nextAttemptAt: null,
      lastAttemptAt: '2026-12-02T00:01:00.000Z',
      lastError: null,
      providerMessageId: null,
      resolvedChatId: null,
      createdAt: '2026-12-02T00:00:30.000Z',
      sentAt: null,
    }],
    createdAt: '2026-12-02T00:00:30.000Z',
    updatedAt: '2026-12-02T00:00:30.000Z',
  }

  let currentReq = baseRequest

  const privilegedSpy = vi.fn(async () => {
    currentReq = { ...currentReq, status: 'activated' }
    return { statusCode: 200, body: { alreadyDecided: false, request: currentReq } }
  })

  const probeHostSpy = vi.fn(async (host: string, port?: number) => ({
    status: 'mismatch' as const,
    code: 'HOST_KEY_MISMATCH',
    host,
    port: port ?? 22,
    keyType: 'ssh-ed25519',
    publicKeyLine: `${host} ssh-ed25519 AAAA`,
    fingerprintSha256: 'SHA256:TAMPEREDKEY',
    expectedFingerprintSha256: 'SHA256:PINNEDKEY',
  }))

  const broker: NativeAdminBrokerClient = {
    isolationStatus: vi.fn(async () => ({
      isolated,
      platform: isolated ? 'macos' : 'web',
      mechanism: isolated ? 'macos_native_broker_local_peerpid_and_osascript' : null,
      code: isolated ? null : 'ISOLATION_UNAVAILABLE',
      reason: isolated ? null : 'Unavailable',
      verifiedPeerPid: isolated ? 12345 : null,
    })),
    sessionStatus: vi.fn(async () => (withSession
      ? {
        sessionId: '33333333-3333-4333-8333-333333333333',
        tenantId: 'tenant-eco',
        organizationName: '绿水公益基金会',
        memberId: 'admin-alice',
        deviceId: '44444444-4444-4444-8444-444444444444',
        endpointUrl: 'https://127.0.0.1:8444',
        expiresAt: '2099-01-01T00:00:00.000Z',
        grantGeneration: 1,
        registerGeneration: 1,
      }
      : null)),
    clearSession: vi.fn(async () => undefined),
    probeSshHostKey: probeHostSpy,
    trustSshHostKey: vi.fn(async () => { throw new Error('HOST_KEY_MISMATCH') }),
    sshVerifyChallenge: vi.fn(async () => { throw new Error('unused') }),
    exchangeAdminSession: vi.fn(async () => { throw new Error('unused') }),
    privilegedRequest: privilegedSpy,
    adminApiRequest: vi.fn(async () => ({ statusCode: 200, body: {} })),
    sshInstall: vi.fn(async () => { throw new Error('unused') }),
  }

  const candidates: PublishCandidate[] = [{
    kind: 'employee',
    id: 'emp-river',
    name: '巡河专员',
    description: '整理巡河记录',
    revision: 1,
    rosterTemplate: null,
    rosterSupported: true,
    seatCount: 1,
    seats: [{
      seatId: 'lead',
      name: '巡河专员',
      role: 'lead',
      responsibility: '整理巡河记录',
      modelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
      hasLocalOnlyCapabilities: true,
      localOnlyDependencies: ['tool:desktop-operation'],
    }],
  }]

  const submitSpy = vi.fn(async () => ({
    request: currentReq,
    revision: {
      revisionId: 'rev-1',
      tenantId: 'tenant-eco',
      projectCode: 'proj-river',
      uploadRequestId: 'sub-1',
      manifestDigest: SHA_A,
      manifest: null,
      snapshotVersion: null,
      snapshotPath: null,
      status: 'staged' as const,
      generation: 0,
      ingressEnabled: false,
      createdAt: '2026-12-02T00:00:30.000Z',
      activatedAt: null,
      supersededAt: null,
      createdByTokenId: 'mem-bob',
      lastActivationRequestId: null,
      lastError: null,
    },
    validation: {
      ok: true,
      checkedBy: 'linux-runtime' as const,
      protocolVersion: 1,
      manifestDigest: SHA_A,
      resolvedDispatchTarget: { kind: 'agent' as const, assistantId: 'emp-river' },
      issues: [],
      seatSummaries: [],
      includedFiles: [{ relativePath: 'guidelines.md', bytes: 64, sha256: SHA_B, groupReadable: false }],
      totalBytes: 64,
    },
    idempotentReplay: false,
  }))

  const legacyStatus: ResidentAdminStatus = {
    configured: true,
    enrolled: false,
    endpointUrl: 'https://127.0.0.1:8444',
    tenantId: 'tenant-eco',
    tokenId: null,
    negotiatedProtocolVersion: 1,
    capabilities,
    localFeishuAppId: null,
    localFeishuEnabled: false,
    localFeishuPairingActive: false,
    transferredApps: {},
  }

  const actions: ResidentCloudActions = {
    pickDirectory: vi.fn(async () => '/tmp/river-ws'),
    getStatus: vi.fn(async () => legacyStatus),
    configureEndpoint: vi.fn(async () => legacyStatus),
    probeServer: vi.fn(async () => ({ protocolVersion: 1, status: legacyStatus })),
    enroll: vi.fn(async () => legacyStatus),
    rotateToken: vi.fn(async () => legacyStatus),
    listCandidates: vi.fn(async () => candidates),
    preflight: vi.fn(async () => { throw new Error('unused') }),
    validateOnServer: vi.fn(async () => { throw new Error('unused') }),
    stage: vi.fn(async () => { throw new Error('unused') }),
    activate: vi.fn(async () => { throw new Error('unused') }),
    rollback: vi.fn(async () => { throw new Error('unused') }),
    inspect: vi.fn(async () => { throw new Error('unused') }),
    transferLocalOwnership: vi.fn(async () => legacyStatus),
    releaseCloudOwnership: vi.fn(async () => { throw new Error('unused') }),
    beginGroupBinding: vi.fn(async () => { throw new Error('unused') }),
    getGroupBindingStatus: vi.fn(async () => { throw new Error('unused') }),
    confirmGroupBinding: vi.fn(async () => { throw new Error('unused') }),
    cancelGroupBinding: vi.fn(async () => { throw new Error('unused') }),
    broker,
    org: {
      getOrgStatus: vi.fn(async () => orgState),
      inspectInvite: vi.fn(async () => ({
        inviteId: '55555555-5555-4555-8555-555555555555',
        tenantId: 'tenant-eco',
        organizationName: '绿水公益基金会',
        intendedMemberId: 'mem-bob',
        intendedDisplayName: '王博',
        authorizedProjects: ['proj-river'],
        status: 'pending' as const,
        expiresAt: '2099-01-01T00:00:00.000Z',
      })),
      claimInvite: vi.fn(async () => {
        const pending = {
          enrollmentId: '66666666-6666-4666-8666-666666666666',
          tenantId: 'tenant-eco',
          organizationName: '绿水公益基金会',
          intendedMemberId: 'mem-bob',
          intendedDisplayName: '王博',
          deviceId: '77777777-7777-4777-8777-777777777777',
          verificationCode: 'ECO-7788-9900',
          expiresAt: '2099-01-01T00:00:00.000Z',
        }
        orgState = { ...orgState, pendingEnrollment: pending }
        return { enrollment: pending, status: orgState }
      }),
      completeInvite: vi.fn(async () => {
        orgState = {
          ...orgState,
          connected: true,
          organizationName: '绿水公益基金会',
          memberId: 'mem-bob',
          displayName: '王博',
          role: 'member',
          deviceId: '77777777-7777-4777-8777-777777777777',
          deviceLabel: 'Bob Mac',
          publicKeyFingerprint: SHA_B,
          authorizedProjects: ['proj-river'],
          pendingEnrollment: null,
        }
        return orgState
      }),
      beginFirstAdmin: vi.fn(async () => { throw new Error('unused') }),
      saveFirstAdminDevice: vi.fn(async () => orgState),
      beginAdminChallenge: vi.fn(async () => { throw new Error('unused') }),
      revokeOwnDevice: vi.fn(async () => ({ ...orgState, connected: false })),
      disconnectOrg: vi.fn(async () => ({ ...orgState, connected: false })),
      clearDraft: vi.fn(async () => ({ ...orgState, draft: null })),
    },
    review: {
      pickDirectory: vi.fn(async () => '/tmp/river-ws'),
      listWorkspaceFiles: vi.fn(async () => ({
        workspaceDir: '/tmp/river-ws',
        truncated: false,
        files: [
          { relativePath: 'guidelines.md', bytes: 64, sha256: SHA_B, selectable: true },
          { relativePath: 'escape.md', bytes: 0, sha256: null, selectable: false, reason: 'symlink_not_allowed' },
          { relativePath: 'photo.bin', bytes: 512, sha256: null, selectable: false, reason: 'binary_file_not_supported' },
        ],
      })),
      preflight: vi.fn(async () => { throw new Error('unused') }),
      validateOnServer: vi.fn(async () => { throw new Error('unused') }),
      submitPublicationRequest: submitSpy,
    },
    inbox: {
      listRequests: vi.fn(async () => ({
        tenantId: 'tenant-eco',
        organizationName: '绿水公益基金会',
        isHostAdmin: true,
        pendingCount: currentReq.status === 'pending' ? 1 : 0,
        totalCount: 1,
        requests: [currentReq],
      })),
      getRequest: vi.fn(async () => currentReq),
    },
  }

  return { actions, submitSpy, privilegedSpy, probeHostSpy }
}

describe('Desktop v2 Cloud Onboarding, Interactive File Picker, Audience Guard, and Isolated Approval Inbox UI', () => {
  it('verifies invite identity before joining, runs checkbox file picker & org-wide guard, and approves via native broker (zh)', async () => {
    const t = (key: ImLocaleKey) => zh[key]
    const { actions, submitSpy, privilegedSpy, probeHostSpy } = makeFixture({ isolated: true, withSession: true })
    render(<ResidentPublishPanel actions={actions} t={t} />)

    await waitFor(() => expect(screen.getByTestId('cloud-v2-tabbar')).toBeTruthy())
    expect(screen.getByTestId('cloud-saved-draft-banner').textContent).toContain('巡河专员')

    // 1. Inspect invite before joining -> displays verified org name & member identity!
    fireEvent.change(screen.getByTestId('cloud-invite-code-input'), { target: { value: 'INV-ECO-1234' } })
    fireEvent.click(screen.getByText(zh.cloudOrgInspectInvite))
    await waitFor(() => expect(screen.getByTestId('cloud-verified-invite-card')).toBeTruthy())
    expect(screen.getByTestId('cloud-verified-invite-card').textContent).toContain('绿水公益基金会')
    expect(screen.getByTestId('cloud-verified-invite-card').textContent).toContain('王博')

    // 2. Claim -> shows verification code -> complete join -> resume draft to review tab!
    fireEvent.click(screen.getByText(zh.cloudOrgClaimInvite))
    await waitFor(() => expect(screen.getByTestId('cloud-pending-enrollment-box').textContent).toContain('ECO-7788-9900'))
    fireEvent.click(screen.getByText(zh.cloudOrgCompleteInvite))
    await waitFor(() => expect(screen.getByTestId('cloud-org-connected-summary')).toBeTruthy())

    fireEvent.click(screen.getByText(zh.cloudOrgResumeDraft))
    await waitFor(() => expect(screen.getByTestId('cloud-release-review-form')).toBeTruthy())

    // 3. Auto single-choice inventory dropdowns selected; local-only Cua capability warning shown!
    expect((screen.getByTestId('review-project-select') as HTMLSelectElement).value).toBe('proj-river')
    expect((screen.getByTestId('review-credential-select') as HTMLSelectElement).value).toBe('cred-deepseek-eco')
    expect(screen.getByTestId('review-local-only-warning').textContent).toContain('desktop-operation')

    // 4. Interactive file picker scans workspace & flags symlinks/binary files!
    fireEvent.click(screen.getByText(zh.browse))
    await waitFor(() => expect(screen.getByTestId('review-upload-preview')).toBeTruthy())
    expect(screen.getByTestId('review-file-picker').textContent).toContain(zh.cloudReviewFileReasonSymlink)
    expect(screen.getByTestId('review-file-picker').textContent).toContain(zh.cloudReviewFileReasonBinary)

    // 5. Narrowest default audience; organization_wide disables submit until explicit confirmation checked!
    const audienceSelect = screen.getByTestId('review-audience-select') as HTMLSelectElement
    expect(audienceSelect.value).toBe('narrow')
    fireEvent.change(audienceSelect, { target: { value: 'organization_wide' } })
    const submitBtn = screen.getByTestId('review-submit-request-btn') as HTMLButtonElement
    expect(submitBtn.disabled).toBe(true)
    fireEvent.click(screen.getByTestId('review-org-wide-confirm'))
    expect(submitBtn.disabled).toBe(false)

    // Submit publication request -> displays request ID & increments inbox badge!
    fireEvent.click(submitBtn)
    await waitFor(() => expect(screen.getByTestId('review-submitted-result').textContent).toContain(REQ_ID))
    expect(submitSpy).toHaveBeenCalledTimes(1)

    // 6. Switch to server-backed approval inbox (`待审批`) -> request-ID lookup + diff + native broker approval!
    fireEvent.click(screen.getByTestId('cloud-tab-inbox'))
    await waitFor(() => expect(screen.getByTestId('cloud-inbox-detail')).toBeTruthy())
    expect(screen.getByTestId('cloud-inbox-detail').textContent).toContain('guidelines.md')
    expect(screen.getByTestId('cloud-inbox-detail').textContent).toContain(zh.cloudNotifUnbound)

    fireEvent.change(screen.getByTestId('cloud-inbox-lookup-input'), { target: { value: REQ_ID } })
    fireEvent.click(screen.getByText(zh.cloudInboxLookupBtn))
    await waitFor(() => expect(screen.getByTestId('cloud-inbox-approve-activate-btn')).toBeTruthy())

    fireEvent.click(screen.getByTestId('cloud-inbox-approve-activate-btn'))
    await waitFor(() => expect(privilegedSpy).toHaveBeenCalledTimes(1))
    expect(privilegedSpy.mock.calls[0]?.[0]).toMatchObject({
      path: '/v1/org/requests/decide',
      confirmation: {
        action: 'approve_publication',
        organizationName: '绿水公益基金会',
        requestId: REQ_ID,
        candidateRevisionId: 'rev-1',
        manifestDigest: SHA_A,
      },
    })
    await waitFor(() => expect(screen.getByText(zh.cloudReviewPublishedNoFeishu)).toBeTruthy())

    // 7. SSH install wizard stops hard on HOST_KEY_MISMATCH!
    fireEvent.click(screen.getByTestId('cloud-tab-install'))
    await waitFor(() => expect(screen.getByTestId('cloud-ssh-install-panel')).toBeTruthy())
    const hostInput = screen.getByLabelText(zh.cloudAdminSshHost)
    fireEvent.change(hostInput, { target: { value: '192.0.2.55' } })
    fireEvent.click(screen.getByText(zh.cloudAdminSshProbeHost))
    await waitFor(() => expect(probeHostSpy).toHaveBeenCalledWith('192.0.2.55', 22))
    await waitFor(() => expect(screen.getByTestId('ssh-host-key-status').textContent).toContain(zh.cloudAdminSshHostKeyMismatch))
    expect((screen.getByText(zh.cloudSshRunInstall) as HTMLButtonElement).disabled).toBe(true)
  })

  it('fails closed when OS-level isolation is unavailable while keeping invite connection available (en)', async () => {
    const t = (key: ImLocaleKey) => en[key]
    const { actions } = makeFixture({ isolated: false, withSession: false })
    render(<ResidentPublishPanel actions={actions} t={t} />)

    await waitFor(() => expect(screen.getByTestId('cloud-isolation-banner')).toBeTruthy())
    expect(screen.getByTestId('cloud-isolation-banner').textContent).toContain(en.cloudIsolationUnavailable)

    // Invite inspection input stays enabled even without OS admin isolation!
    expect((screen.getByTestId('cloud-invite-code-input') as HTMLInputElement).disabled).toBe(false)

    // SSH install wizard fails closed with manual IT fallback instructions!
    fireEvent.click(screen.getByTestId('cloud-tab-install'))
    await waitFor(() => expect(screen.getByTestId('ssh-install-isolation-unavailable')).toBeTruthy())
    expect(screen.getByTestId('ssh-install-isolation-unavailable').textContent).toContain(en.cloudSshFallbackGuidance)
    expect((screen.getByText(en.cloudSshRunInstall) as HTMLButtonElement).disabled).toBe(true)
  })
})

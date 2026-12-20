// @vitest-environment jsdom
/**
 * Desktop v2 UI verification for organization onboarding (no Feishu),
 * interactive file picker & upload preview, automatic single-choice inventory,
 * narrowest default audience + explicit org-wide confirmation, local-only Cua warnings,
 * server-backed durable inbox (`云端管理 → 待审批`), exact request-ID lookup,
 * native broker confirmation binding, host-key mismatch stop, and fail-closed isolation.
 */

import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ResidentPublishPanel, type ResidentCloudActions } from '../src/client/ResidentPublishPanel.tsx'
import { CloudReleaseReviewForm, CloudReviewedFilesMismatchError } from '../src/client/CloudReleaseReviewForm.tsx'
import { CloudApprovalInboxSection } from '../src/client/CloudApprovalInboxSection.tsx'
import { SharedEmployeeDirectoryEntry, type SharedEmployeeActions } from '../src/client/SharedEmployeeDirectory.tsx'
import { EmployeeCloudPublishSlot, StandingTeamCloudPublishSlot } from '../src/client/CloudEntitySlotActions.tsx'
import { zh, en, type ImLocaleKey } from '../src/client/locales.ts'
import type { NativeAdminBrokerClient } from '../src/client/native-broker.ts'
import type {
  CloudOrgConnectionSummary,
  CloudInspectResult,
  CloudGroupChallengeClient,
  CloudPreflightInput,
  CloudPublicationRequestSubmitInput,
  CloudPreflightResult,
  CloudValidationReportClient,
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
    cloudModel: vi.fn(async () => {}),
    cloudDingTalk: vi.fn(async () => { throw new Error('DingTalk stub unavailable') }),
    cloudFeishu: vi.fn(async () => ({
      ok: true as const,
      action: 'test' as const,
      appId: 'cli_cloud_app_1',
      domain: 'https://open.feishu.cn',
      botOpenId: 'ou_bot_cloud_1',
      botName: 'Eco Bot',
      credentials: 'configured' as const,
      platformConnectivity: 'verified' as const,
      websocket: 'connected' as const,
      routeReadiness: 'ready' as const,
      listenerState: 'active' as const,
    })),
    savedLinuxStatus: vi.fn(async () => null),
    reconnectSavedLinux: vi.fn(async () => { throw new Error('No saved connection') }),
    updateSavedLinuxKey: vi.fn(async () => { throw new Error('No saved connection') }),
    installSavedLinux: vi.fn(async () => undefined),
    resumeSavedLinux: vi.fn(async () => { throw new Error('No saved connection') }),
    disconnectSavedLinux: vi.fn(async () => undefined),
    pickBootstrapIdentity: vi.fn(async () => ({ keyId: 'selected-key', name: 'organization.pem' })),
    discoverLinux: vi.fn(async () => { throw new Error('Discovery unavailable') }),
    installLinux: vi.fn(async () => { throw new Error('Installation unavailable') }),
    enrollLinux: vi.fn(async () => { throw new Error('Enrollment unavailable') }),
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
    confirmProjectPublication: vi.fn(async () => ({ statusCode: 200, body: {} })),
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

  const linuxValidation: CloudValidationReportClient = {
    ok: true,
    checkedBy: 'linux-runtime' as const,
    protocolVersion: 1,
    manifestDigest: SHA_A,
    resolvedDispatchTarget: { kind: 'agent' as const, assistantId: 'emp-river' },
    issues: [],
    seatSummaries: [],
    includedFiles: [{ relativePath: 'guidelines.md', bytes: 64, sha256: SHA_B, groupReadable: false }],
    totalBytes: 64,
  }
  const desktopPreflight = { ...linuxValidation, checkedBy: 'desktop-preflight' as const }
  const preflight = vi.fn(async (input: CloudPreflightInput): Promise<CloudPreflightResult> => ({
    manifest: {
      manifestVersion: 1, protocolVersion: 1, tenantId: capabilities.tenantId, projectCode: input.projectCode,
      sourceKind: 'employee', guidelinesFile: input.guidelinesFile ?? '',
      dispatchTarget: { kind: 'agent', assistantId: 'emp-river' },
      target: { id: 'emp-river', name: '巡河专员', sourceRevision: 1 },
      seats: [{
        seatId: 'lead', sourceProfileId: 'emp-river', role: 'lead', name: '巡河专员', responsibility: '整理巡河记录',
        prompt: '整理巡河记录', modelRoute: capabilities.availableModelRoutes[0], modelCredentialRef: 'cred-deepseek-eco',
        requiredTools: [], requiredSkills: [],
      }], files: [], desiredAudience: {
        dmMode: 'verified_grant_only', groupReadable: false, groupDeliveryPolicy: 'dm_only', approvers: [], readers: [],
      },
    },
    validation: desktopPreflight, remediatedItems: [], inventorySource: 'live-linux',
  }))
  const validateOnServer = vi.fn(async (_input: CloudPreflightInput) => ({ desktopPreflight, linuxValidation }))
  const submitSpy = vi.fn(async (_input: CloudPublicationRequestSubmitInput) => ({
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
    validation: linuxValidation,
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
      probeMemberEndpoint: vi.fn(async () => true),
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
      preflight,
      validateOnServer,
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

  return { actions, submitSpy, privilegedSpy, probeHostSpy, preflight, validateOnServer }
}

describe('Desktop v2 Cloud Onboarding, Interactive File Picker, Audience Guard, and Isolated Approval Inbox UI', () => {
  it('publishes a member-owned employee directly from the detail drawer with only checked files', async () => {
    const { actions, submitSpy } = makeFixture()
    const org = { ...await actions.org!.getOrgStatus(), connected: true, role: 'member' as const, authorizedProjects: ['proj-river'] }
    const employee = { employeeId: 's1', name: '巡河专员', ownerMemberId: 'bob', sourceRevision: 1, revisionId: 'r1', updatedAt: '2026-12-04T12:00:00Z' }
    const publish = vi.fn(async () => ({ employee }))
    const shared: SharedEmployeeActions = {
      list: async () => ({ directPublishEnabled: true, employees: [] }), publish,
      chats: vi.fn(), read: vi.fn(), send: vi.fn(),
    }
    render(<EmployeeCloudPublishSlot profileId="emp-river" profileName={employee.name} revision={1}
      getOrgStatus={async () => org} listRequests={actions.inbox!.listRequests} saveDraft={vi.fn()}
      direct={{ shared, candidates: actions.listCandidates, review: actions.review! }} t={key => zh[key]} />)
    const button = await screen.findByText(zh.sharedPublish)
    fireEvent.click(screen.getByText(zh.cloudStripLocalOnly))
    expect(screen.queryByTestId('review-audience-select')).toBeNull()
    expect(screen.queryByTestId('review-org-wide-confirm')).toBeNull()
    fireEvent.click(button)
    await screen.findByText(zh.sharedPublished)
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({
      sourceId: 'emp-river', workspaceDir: '', selectedRelativePaths: [], reviewedFiles: [],
      expectedManifestDigest: SHA_A, audienceScope: 'organization_wide', organizationWideConfirmed: true,
    }))
    expect(submitSpy).not.toHaveBeenCalled()
    fireEvent.change(screen.getByTestId('review-workspace-input'), { target: { value: '/ws/river' } })
    fireEvent.click(screen.getByTestId('review-scan-files-btn'))
    const file = await screen.findByLabelText(/guidelines.md/)
    fireEvent.click(file)
    fireEvent.click(button)
    await waitFor(() => expect(publish).toHaveBeenCalledTimes(2))
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({
      selectedRelativePaths: ['guidelines.md'], reviewedFiles: [expect.objectContaining({ relativePath: 'guidelines.md' })],
    }))
  })

  it('enables direct publishing once and withdraws only the administrator-confirmed employee revision', async () => {
    const { actions } = makeFixture()
    const broker = actions.broker!
    const session = (await broker.sessionStatus('tenant-eco'))!
    const org = { ...await actions.org!.getOrgStatus(), connected: true, role: 'admin' as const,
      tenantId: session.tenantId, memberId: session.memberId, deviceId: session.deviceId }
    const employee = { employeeId: 'emp-a', revisionId: 'rev1', name: '共享员工',
      ownerMemberId: 'bob', sourceRevision: 1, updatedAt: '2026-12-04T12:00:00Z' }
    const catalog = { directPublishEnabled: false, employees: [employee] }
    const shared: SharedEmployeeActions = {
      list: vi.fn(async () => ({ ...catalog })), publish: vi.fn(), chats: vi.fn(), read: vi.fn(), send: vi.fn(),
    }
    vi.mocked(broker.privilegedRequest).mockImplementation(async (input) => {
      if (input.path.endsWith('/policy')) catalog.directPublishEnabled = true
      else catalog.employees = []
      return { statusCode: 200, body: {} }
    })
    render(<SharedEmployeeDirectoryEntry shared={shared} getOrgStatus={async () => org} broker={broker} t={key => zh[key]} />)
    fireEvent.click(screen.getByText(zh.sharedDirectory))
    fireEvent.click(await screen.findByText(zh.sharedPolicyOn))
    await screen.findByText(zh.sharedPolicyOff)
    expect(broker.privilegedRequest).toHaveBeenCalledWith(expect.objectContaining({
      path: '/v1/org/employees/policy', body: { enabled: true },
      confirmation: expect.objectContaining({ action: 'enable_direct_publish', organizationName: session.organizationName }),
    }))
    fireEvent.click(screen.getByText(zh.sharedUnpublish))
    await screen.findByText(zh.sharedEmpty)
    expect(broker.privilegedRequest).toHaveBeenLastCalledWith(expect.objectContaining({
      path: '/v1/org/employees/unpublish', body: { employeeId: 'emp-a', revisionId: 'rev1' },
      confirmation: expect.objectContaining({ action: 'unpublish_employee', requestId: 'emp-a', candidateRevisionId: 'rev1' }),
    }))
  })

  it('opens a shared employee from the directory, recovers an uncertain turn with the same ID, and loads private history', async () => {
    const { actions } = makeFixture()
    const org = { ...await actions.org!.getOrgStatus(), connected: true, role: 'member' as const }
    const employee = { employeeId: 's1', name: '机构共享测试员工', ownerMemberId: 'alice', sourceRevision: 1, revisionId: 'r1', updatedAt: '2026-12-04T12:00:00Z' }
    const conversationId = '4a4138bc-6fac-4d0a-a9da-049c8c707469'
    const transcript = { conversationId, employeeId: employee.employeeId, revisionId: 'r1',
      messages: [{ role: 'user' as const, text: '你好' }, { role: 'assistant' as const, text: '云端回复' }] }
    const send = vi.fn<SharedEmployeeActions['send']>().mockRejectedValueOnce(new Error('connection interrupted')).mockResolvedValue(transcript)
    const shared: SharedEmployeeActions = {
      list: async () => ({ directPublishEnabled: true, employees: [employee] }), publish: vi.fn(), send,
      chats: async () => ({ conversations: [{ ...employee, conversationId, title: '你好' }] }), read: vi.fn(async () => transcript),
    }
    render(<SharedEmployeeDirectoryEntry shared={shared} getOrgStatus={async () => org} broker={actions.broker!} t={key => zh[key]} />)
    fireEvent.click(screen.getByText(zh.sharedDirectory))
    fireEvent.click(await screen.findByText(zh.sharedStart))
    expect(screen.queryByText(zh.sharedUnpublish)).toBeNull()
    fireEvent.change(screen.getByLabelText(zh.sharedQuestion), { target: { value: '你好' } })
    fireEvent.click(screen.getByText(zh.sharedSend))
    await screen.findByText('connection interrupted')
    fireEvent.click(screen.getByText(zh.sharedSend))
    await screen.findByText('云端回复')
    expect(send.mock.calls[0]![0]).toEqual(send.mock.calls[1]![0])
    expect(send.mock.calls[0]![0]).toMatchObject({ employeeId: 's1', text: '你好' })
    fireEvent.change(screen.getByLabelText(zh.sharedChats), { target: { value: '' } })
    await waitFor(() => expect(screen.queryByText('云端回复')).toBeNull())
    fireEvent.change(screen.getByLabelText(zh.sharedChats), { target: { value: conversationId } })
    await screen.findByText('云端回复')
    expect(shared.read).toHaveBeenCalledWith({ employeeId: 's1', conversationId })
  })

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
    expect(screen.queryByTestId('review-project-select')).toBeNull()
    expect(screen.queryByTestId('review-credential-select')).toBeNull()
    expect(screen.queryByTestId('review-model-select')).toBeNull()
    fireEvent.click(screen.getByText(zh.cloudStripLocalOnly))
    expect(screen.getByTestId('review-local-only-warning').textContent).toContain('desktop-operation')

    // 4. Interactive file picker scans workspace & flags symlinks/binary files!
    fireEvent.click(screen.getByText(zh.cloudReviewAttachmentFolder))
    fireEvent.click(screen.getByTestId('review-pick-folder'))
    await screen.findByText('guidelines.md')
    expect(screen.queryByTestId('review-upload-preview')).toBeNull()
    fireEvent.click(screen.getByText('guidelines.md'))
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

    // Submit publication request -> sends exact reviewed file digests, displays request ID & increments inbox badge!
    fireEvent.click(submitBtn)
    await waitFor(() => expect(screen.getByTestId('review-submitted-result').textContent).toContain(REQ_ID))
    expect(submitSpy).toHaveBeenCalledTimes(1)
    expect(submitSpy.mock.calls[0]?.[0]).toMatchObject({
      workspaceDir: '/tmp/river-ws',
      selectedRelativePaths: ['guidelines.md'],
      reviewedFiles: [{ relativePath: 'guidelines.md', bytes: 64, sha256: SHA_B }],
    })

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

    fireEvent.click(screen.getByTestId('review-connect-feishu-btn'))
    expect(screen.getByTestId('cloud-tab-feishu').getAttribute('aria-selected')).toBe('true')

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

  it('submits the reviewed employee without workspace files, confirms local-only removal and automatically checks both hosts', async () => {
    const { actions, preflight, validateOnServer, submitSpy } = makeFixture()
    const org = await actions.org!.getOrgStatus()
    const review = actions.review!
    render(<CloudReleaseReviewForm
      candidates={await actions.listCandidates()} capabilities={org.capabilities}
      orgStatus={{ ...org, connected: true, authorizedProjects: ['proj-river'] }}
      actions={review} onSubmitted={vi.fn()} t={key => zh[key]}
    />)

    expect(screen.getByTestId('review-attachments').hasAttribute('open')).toBe(false)
    expect(screen.getByRole('combobox', { name: zh.cloudCandidateLabel }).textContent).toContain('巡河专员')
    expect(screen.getByText(zh.cloudReviewNoLocalFiles)).toBeTruthy()
    expect(screen.queryByRole('checkbox', { name: zh.cloudGroupReadable })).toBeNull()
    expect(screen.getByText(zh.cloudGroupFilesHint)).toBeTruthy()
    const submit = screen.getByTestId('review-submit-request-btn')
    expect(submit).toHaveProperty('disabled', true)
    fireEvent.click(screen.getByText(zh.cloudStripLocalOnly))
    fireEvent.click(submit)
    await screen.findByTestId('review-submitted-result')
    expect(review.listWorkspaceFiles).not.toHaveBeenCalled()
    expect(preflight).toHaveBeenCalledTimes(1)
    expect(validateOnServer).toHaveBeenCalledWith(preflight.mock.calls[0][0])
    expect(submitSpy.mock.calls[0][0].submissionRequestId).toEqual(expect.any(String))
    expect(submitSpy.mock.calls[0][0]).toMatchObject({
      ...preflight.mock.calls[0][0], expectedManifestDigest: SHA_A, audienceScope: 'narrow',
      organizationWideConfirmed: false,
    })
    expect(preflight.mock.calls[0][0]).toMatchObject({
      sourceId: 'emp-river', sourceKind: 'employee', selectedRelativePaths: [], reviewedFiles: [],
      workspaceDir: '', guidelinesFile: '', projectCode: 'proj-river', defaultModelCredentialRef: 'cred-deepseek-eco',
      defaultModelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
      desiredAudience: { groupReadable: false, groupDeliveryPolicy: 'dm_only' }, stripLocalOnlyCapabilities: true,
    })
    expect(submit).toHaveProperty('disabled', true)
  })

  it('requires genuine inventory choices and stops before submission on local or Linux validation failures', async () => {
    const { actions, preflight, validateOnServer, submitSpy } = makeFixture()
    const org = await actions.org!.getOrgStatus()
    const caps = org.capabilities!
    const candidates = await actions.listCandidates()
    const props = {
      candidates, orgStatus: { ...org, connected: true, authorizedProjects: ['proj-river', 'proj-lake'] },
      actions: actions.review!, onSubmitted: vi.fn(), t: (key: ImLocaleKey) => en[key],
    }
    const { rerender } = render(<CloudReleaseReviewForm {...props} capabilities={{
      ...caps, authorizedProjects: ['proj-river', 'proj-lake', 'ungranted'], provisionedModelCredentialRefs: ['cred-a', 'cred-b'],
      availableModelRoutes: [...caps.availableModelRoutes, { provider: 'example', model: 'model-b' }],
    }} />)
    fireEvent.click(screen.getByText(en.cloudStripLocalOnly))
    const submit = screen.getByTestId('review-submit-request-btn')
    expect(submit).toHaveProperty('disabled', true)
    expect(screen.queryByRole('option', { name: 'ungranted' })).toBeNull()
    fireEvent.change(screen.getByTestId('review-project-select'), { target: { value: 'proj-lake' } })
    fireEvent.change(screen.getByTestId('review-model-select'), { target: { value: 'example::model-b' } })
    fireEvent.change(screen.getByTestId('review-credential-select'), { target: { value: 'cred-b' } })
    const issue = { severity: 'error' as const, code: 'invalid_target', message: 'Target unavailable', remediation: 'Refresh the target.' }
    const localImpl = preflight.getMockImplementation()!
    preflight.mockImplementationOnce(async (input) => {
      const result = await localImpl(input)
      return { ...result, validation: { ...result.validation, ok: false, issues: [issue] } }
    })
    fireEvent.click(submit)
    await screen.findByText(/Refresh the target/)
    expect(validateOnServer).not.toHaveBeenCalled()
    expect(submitSpy).not.toHaveBeenCalled()
    const linuxImpl = validateOnServer.getMockImplementation()!
    validateOnServer.mockImplementationOnce(async (input) => {
      const result = await linuxImpl(input)
      return { ...result, linuxValidation: { ...result.linuxValidation, ok: false, issues: [issue] } }
    })
    fireEvent.click(submit)
    await screen.findByText(en.cloudLinuxValidationFailed)
    expect(validateOnServer).toHaveBeenCalledWith(expect.objectContaining({
      projectCode: 'proj-lake', defaultModelRoute: { provider: 'example', model: 'model-b' }, defaultModelCredentialRef: 'cred-b',
      seatOverrides: { lead: { modelRoute: { provider: 'example', model: 'model-b' } } },
    }))
    expect(submitSpy).not.toHaveBeenCalled()
    rerender(<CloudReleaseReviewForm {...props} capabilities={{ ...caps, provisionedModelCredentialRefs: [] }} />)
    expect(submit).toHaveProperty('disabled', true)
    expect(screen.getByText(en.cloudReviewMissingInventory)).toBeTruthy()
  })

  it('keeps available team seat models and maps unavailable models to the chosen cloud route', async () => {
    const { actions, preflight } = makeFixture()
    const [employee] = await actions.listCandidates()
    const org = await actions.org!.getOrgStatus()
    const lead = employee.seats[0]
    const authored = { provider: 'cloud', model: 'authored' }
    const fallback = { provider: 'cloud', model: 'available' }
    const team: PublishCandidate = {
      ...employee, kind: 'standing_team', id: 'document-team', seatCount: 2,
      seats: [{ ...lead, modelRoute: authored, localOnlyDependencies: [] },
        { ...lead, seatId: 'writer', role: 'seat', modelRoute: { provider: 'offline', model: 'local' }, localOnlyDependencies: [] }],
    }
    render(<CloudReleaseReviewForm candidates={[team]}
      capabilities={{ ...org.capabilities!, availableModelRoutes: [authored, fallback] }}
      orgStatus={{ ...org, connected: true, draft: null, authorizedProjects: ['proj-river'] }}
      actions={actions.review!} onSubmitted={vi.fn()} t={key => en[key]} />)
    fireEvent.change(screen.getByLabelText(en.cloudReviewTeamFallback), { target: { value: 'cloud::available' } })
    fireEvent.click(screen.getByTestId('review-submit-request-btn'))
    await waitFor(() => { expect(preflight).toHaveBeenCalledTimes(1) })
    expect(preflight.mock.calls[0][0]).toMatchObject({
      sourceId: team.id, sourceKind: 'standing_team', seatOverrides: {
        lead: { modelRoute: authored }, writer: { modelRoute: fallback },
      },
    })
  })

  it('uses the registered Mac to inspect and bind a configured bot with local ownership checks and native confirmation', async () => {
    const { actions, submitSpy } = makeFixture()
    const broker = actions.broker!
    const session = (await broker.sessionStatus('tenant-eco'))!
    const org = { ...(await actions.org!.getOrgStatus()), connected: true, role: 'admin' as const,
      memberId: session.memberId, deviceId: session.deviceId, organizationName: session.organizationName, draft: null,
      authorizedProjects: ['proj-river'] }
    vi.mocked(actions.org!.getOrgStatus).mockResolvedValue(org)
    const legacy = await actions.getStatus()
    const { revision } = await submitSpy.getMockImplementation()!({
      sourceKind: 'employee', sourceId: 'emp-river', workspaceDir: '', selectedRelativePaths: [], reviewedFiles: [],
      projectCode: 'proj-river', guidelinesFile: '', defaultModelRoute: { provider: 'example', model: 'demo' }, defaultModelCredentialRef: 'cred-a',
    })
    const appId = 'cli_river'
    const snapshot: CloudInspectResult = {
      tenantId: session.tenantId, capabilities: org.capabilities!,
      active: { id: 'current', tenantId: session.tenantId, activeRevisionId: revision.revisionId, generation: 1,
        previousRevisionId: null, previousGeneration: null, pendingActivation: null, releasedFeishuApps: {},
        updatedAt: revision.createdAt },
      revisions: [{ ...revision, status: 'active', generation: 1 }], activeChallenges: [], routes: [], auditLog: [],
      feishuListener: { verification: 'verified', configuredAppId: appId, listenerState: 'stopped', ingressEnabled: false, releasedApps: {} },
    }
    const challenge: CloudGroupChallengeClient = {
      challengeId: 'ce88c843-1d11-499d-a43d-975eead2d134', tenantId: session.tenantId, appId,
      projectCode: revision.projectCode, targetRevisionId: revision.revisionId, status: 'pending',
      authorizedSender: { provider: 'feishu', appId, family: 'open_id', tenantId: 'org-a', value: 'ou-admin' },
      expiresAt: '2099-12-01T00:00:00Z', createdAt: revision.createdAt, capturedChatId: null, capturedAt: null, confirmedAt: null,
    }
    const captured = { ...challenge, status: 'captured', capturedChatId: 'oc_group', capturedAt: revision.createdAt }
    const claim = vi.fn(async () => legacy)
    const recordRelease = vi.fn(async () => legacy)
    actions.nativeFeishuOwnership = { claim, recordRelease }
    vi.mocked(broker.adminApiRequest).mockImplementation(async ({ path }) => {
      if (path === '/v1/admin/deployments/inspect') return { statusCode: 200, body: snapshot }
      if (path.endsWith('/begin')) return { statusCode: 200, body: { challenge, code: 'GROUP-012345' } }
      if (path.endsWith('/status')) return { statusCode: 200, body: { challenge: captured } }
      throw new Error(path)
    })
    vi.mocked(broker.privilegedRequest).mockImplementation(async ({ path }) => {
      if (path.endsWith('/release')) return { statusCode: 200, body: { appId, released: true, releasedAt: revision.createdAt, listenerStopped: true } }
      if (path.endsWith('/confirm')) return {
        statusCode: 200, body: { challenge: { ...captured, status: 'confirmed', confirmedAt: revision.createdAt },
          route: { routeId: 'r1', tenantId: session.tenantId, appId, projectCode: revision.projectCode, revisionId: revision.revisionId,
            generation: 1, chatId: captured.capturedChatId, botOpenId: 'ou-bot', recipientPolicy: 'group_reply',
            groupReadable: false, approvers: [], enabled: true, confirmedByTokenId: 'token-1', confirmedAt: revision.createdAt, disabledAt: null } },
      }
      throw new Error(path)
    })
    render(<ResidentPublishPanel actions={actions} t={key => en[key]} />)
    await screen.findByTestId('cloud-org-connected-summary')
    fireEvent.click(screen.getByTestId('cloud-tab-feishu'))
    await waitFor(() => { expect(screen.getByLabelText(en.cloudBindingAppId)).toHaveProperty('value', appId) })
    expect(screen.queryByText(en.cloudEndpointTitle)).toBeNull()
    fireEvent.change(screen.getByLabelText(en.cloudBindingTenantId), { target: { value: 'org-a' } })
    fireEvent.change(screen.getByLabelText(en.cloudBindingSenderId), { target: { value: 'ou-admin' } })
    fireEvent.change(screen.getByLabelText(en.cloudBindingBotOpenId), { target: { value: 'ou-bot' } })
    fireEvent.change(screen.getByLabelText(en.cloudBindingPolicy), { target: { value: 'group_reply' } })
    expect(screen.getByLabelText(en.cloudBindingPolicy)).toHaveProperty('value', 'group_reply')
    fireEvent.click(screen.getByText(en.cloudBeginGroupBinding))
    await screen.findByText('GROUP-012345')
    expect(claim).toHaveBeenCalledWith(appId)
    expect(actions.beginGroupBinding).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText(en.cloudPollGroupBinding))
    await screen.findByText(captured.capturedChatId)
    fireEvent.click(screen.getByText(en.cloudConfirmGroupBinding))
    await waitFor(() => { expect(claim).toHaveBeenCalledTimes(2) })
    expect(vi.mocked(broker.privilegedRequest).mock.calls[0][0]).toMatchObject({
      path: '/v1/admin/feishu/group-binding/confirm',
      body: { challengeId: challenge.challengeId, botOpenId: 'ou-bot', recipientPolicy: 'group_reply', groupReadable: false, approvers: [] },
      confirmation: { action: 'confirm_group_binding', requestId: challenge.challengeId, candidateRevisionId: revision.revisionId },
    })
    await waitFor(() => { expect(screen.getByText(en.cloudReleaseOwnership)).toHaveProperty('disabled', false) })
    fireEvent.click(screen.getByText(en.cloudReleaseOwnership))
    await waitFor(() => { expect(recordRelease).toHaveBeenCalledWith(appId, {
      released: true, releasedAt: revision.createdAt, listenerStopped: true,
    }) })
  })

  it('uses the chosen SSH file, discovers the existing organization and opens real invite controls after enrollment', async () => {
    const { actions } = makeFixture()
    const broker = actions.broker!
    const matched = {
      host: 'organization.example', port: 22, status: 'matched' as const, keyType: 'ssh-ed25519',
      publicKeyLine: 'organization.example ssh-ed25519 AAAA', fingerprintSha256: 'SHA256:fixture',
    }
    const session = (await broker.sessionStatus('tenant-eco'))!
    vi.mocked(broker.probeSshHostKey).mockResolvedValue({ ...matched, status: 'new_host' })
    vi.mocked(broker.trustSshHostKey).mockResolvedValue(matched)
    vi.mocked(broker.discoverLinux).mockResolvedValue({
      state: 'installed', connectionId: 'connection', tenantId: session.tenantId, organizationName: session.organizationName,
      firstAdminMemberId: session.memberId, enrolled: false, hardwareRequired: false,
    })
    vi.mocked(broker.enrollLinux).mockRejectedValueOnce(new Error('macOS confirmation cancelled')).mockResolvedValue({
      session, endpointUrl: session.endpointUrl, caCertPem: 'CERT', serverCertSha256: SHA_A,
      enrollment: { deviceToken: 'ordinary-device-token', device: { publicKeyFingerprint: SHA_B } },
    })
    render(<ResidentPublishPanel actions={actions} t={key => zh[key]} />)
    fireEvent.click(screen.getByTestId('cloud-tab-install'))
    fireEvent.change(screen.getByLabelText(zh.cloudLinuxAddress), { target: { value: 'ubuntu@organization.example' } })
    await waitFor(() => expect(screen.getByRole('button', { name: zh.cloudLinuxChooseKey })).toHaveProperty('disabled', false))
    fireEvent.click(screen.getByText(zh.cloudLinuxChooseKey))
    await screen.findByText('organization.pem')
    fireEvent.click(screen.getByText(zh.cloudLinuxCheck))
    await screen.findByText(zh.cloudLinuxVerifyHost)
    expect(broker.discoverLinux).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: zh.cloudAdminSshTrustHost }))
    await screen.findByText(session.organizationName + ' · ' + zh.cloudLinuxHealthy)
    expect(broker.discoverLinux).toHaveBeenCalledWith({ host: matched.host, port: 22, sshUser: 'ubuntu', keyId: 'selected-key' })
    expect(screen.queryByText(zh.cloudLinuxInstall)).toBeNull()
    fireEvent.click(screen.getByText(zh.cloudLinuxEnroll))
    await screen.findByText('macOS confirmation cancelled')
    expect(screen.queryByText(zh.cloudLinuxAdminReady)).toBeNull()
    fireEvent.click(screen.getByText(zh.cloudLinuxEnroll))
    await screen.findByText(zh.cloudLinuxAdminReady)
    expect(actions.org!.saveFirstAdminDevice).toHaveBeenCalledWith(expect.objectContaining({
      source: 'native_ssh_bootstrap', deviceToken: 'ordinary-device-token', deviceId: session.deviceId,
    }))
    fireEvent.click(screen.getByRole('button', { name: zh.cloudAdminCreateInviteTitle }))
    expect(await screen.findByTestId('cloud-admin-invite-controls')).toBeTruthy()
    expect(broker.installLinux).not.toHaveBeenCalled()
  })

  it('only installs after confirmation on a new host and checks the service again', async () => {
    const { actions } = makeFixture()
    const broker = actions.broker!
    vi.mocked(broker.probeSshHostKey).mockResolvedValue({
      host: 'new.example', port: 22, status: 'matched', keyType: 'ssh-ed25519',
      publicKeyLine: 'new.example ssh-ed25519 AAAA', fingerprintSha256: 'SHA256:fixture',
    })
    vi.mocked(broker.discoverLinux).mockResolvedValueOnce({ state: 'new', connectionId: 'fresh' })
      .mockResolvedValue({ state: 'installed', connectionId: 'installed', organizationName: 'Test org', firstAdminMemberId: 'first-admin',
        tenantId: 'tenant-a', enrolled: false, hardwareRequired: false })
    vi.mocked(broker.installLinux)
      .mockRejectedValueOnce(new Error('LINUX_PACKAGE_SELECTION_CANCELLED'))
      .mockRejectedValueOnce(new Error('OFFLINE_LINUX_PACKAGE_INVALID: invalid signature'))
      .mockResolvedValue(undefined)
    render(<ResidentPublishPanel actions={actions} t={key => en[key]} />)
    fireEvent.click(screen.getByTestId('cloud-tab-install'))
    fireEvent.change(screen.getByLabelText(en.cloudLinuxAddress), { target: { value: 'ubuntu@new.example' } })
    await waitFor(() => expect(screen.getByText(en.cloudLinuxChooseKey)).toHaveProperty('disabled', false))
    fireEvent.click(screen.getByText(en.cloudLinuxChooseKey))
    await screen.findByText('organization.pem')
    fireEvent.click(screen.getByText(en.cloudLinuxCheck))
    const install = await screen.findByText(en.cloudLinuxInstall)
    expect(install).toHaveProperty('disabled', true)
    expect(broker.installLinux).not.toHaveBeenCalled()
    fireEvent.change(within(screen.getByTestId('linux-server-setup')).getByRole('textbox', { name: en.cloudSshOrgName }), { target: { value: 'Test org' } })
    fireEvent.click(install)
    await waitFor(() => expect(install).toHaveProperty('disabled', false))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(broker.discoverLinux).toHaveBeenCalledTimes(1)
    fireEvent.click(install)
    await screen.findByText(en.cloudLinuxOfflineInvalid)
    expect(broker.discoverLinux).toHaveBeenCalledTimes(1)
    fireEvent.click(install)
    await screen.findByText(en.cloudLinuxEnroll)
    expect(broker.installLinux).toHaveBeenLastCalledWith({ connectionId: 'fresh', organizationName: 'Test org' })
    expect(broker.discoverLinux).toHaveBeenCalledTimes(2)
    expect(broker.enrollLinux).not.toHaveBeenCalled()
  })

  it.each(['legacy', 'installed'] as const)('updates the %s service while preserving the discovered organization', async (state) => {
    const { actions } = makeFixture()
    const broker = actions.broker!
    vi.mocked(broker.probeSshHostKey).mockResolvedValue({
      host: 'old.example', port: 22, status: 'matched', keyType: 'ssh-ed25519',
      publicKeyLine: 'old.example ssh-ed25519 AAAA', fingerprintSha256: 'SHA256:fixture',
    })
    vi.mocked(broker.discoverLinux).mockResolvedValueOnce({
      state, connectionId: 'old', organizationName: 'Existing org', firstAdminMemberId: 'existing-admin',
      tenantId: 'tenant-original', enrolled: true, canResume: false, hardwareRequired: false,
    }).mockResolvedValue({
      state: 'installed', connectionId: 'updated', organizationName: 'Existing org', firstAdminMemberId: 'existing-admin',
      tenantId: 'tenant-original', enrolled: true, canResume: false, hardwareRequired: false,
    })
    vi.mocked(broker.installLinux).mockResolvedValue(undefined)
    render(<ResidentPublishPanel actions={actions} t={key => en[key]} />)
    fireEvent.click(screen.getByTestId('cloud-tab-install'))
    fireEvent.change(screen.getByLabelText(en.cloudLinuxAddress), { target: { value: 'ubuntu@old.example' } })
    await waitFor(() => expect(screen.getByText(en.cloudLinuxChooseKey)).toHaveProperty('disabled', false))
    fireEvent.click(screen.getByText(en.cloudLinuxChooseKey))
    await screen.findByText('organization.pem')
    fireEvent.click(screen.getByText(en.cloudLinuxCheck))
    await screen.findByText(state === 'legacy' ? 'Existing org' : `Existing org · ${en.cloudLinuxHealthy}`)
    expect(broker.installLinux).not.toHaveBeenCalled()
    expect(screen.queryByText(en.cloudLinuxInstall)).toBeNull()
    fireEvent.click(screen.getByText(en.cloudLinuxUpgrade))
    await screen.findByText(en.cloudLinuxOtherDevice)
    await waitFor(() => expect(broker.installLinux).toHaveBeenCalledExactlyOnceWith({ connectionId: 'old', organizationName: 'Existing org' }))
    expect(screen.queryByText(en.cloudLinuxUnlock)).toBeNull()
    expect(broker.enrollLinux).not.toHaveBeenCalled()
  })

  it('unlocks a previously registered administrator without picking the server SSH key again', async () => {
    const { actions } = makeFixture()
    const broker = actions.broker!
    const session = (await broker.sessionStatus('tenant-eco'))!
    const base = await actions.org!.getOrgStatus()
    const status = { ...base, connected: true, role: 'admin' as const, nativeAdminDevice: true as const,
      organizationName: session.organizationName, memberId: session.memberId, deviceId: session.deviceId, draft: null }
    vi.mocked(actions.org!.getOrgStatus).mockResolvedValue(status)
    vi.mocked(actions.org!.saveFirstAdminDevice).mockResolvedValue(status)
    vi.mocked(broker.sessionStatus).mockResolvedValue(null)
    vi.mocked(broker.resumeSavedLinux).mockResolvedValue({
      session, endpointUrl: session.endpointUrl, caCertPem: 'CERT', serverCertSha256: SHA_A,
      enrollment: { deviceToken: 'ordinary-device-token', device: { publicKeyFingerprint: SHA_B } },
    })
    render(<ResidentPublishPanel actions={actions} t={key => en[key]} />)
    const unlock = await screen.findByText(en.cloudLinuxUnlock)
    fireEvent.click(unlock)
    await screen.findByTestId('cloud-admin-invite-controls')
    const connection = { tenantId: session.tenantId, endpointUrl: session.endpointUrl, serverCertSha256: SHA_A }
    expect(broker.resumeSavedLinux).toHaveBeenCalledExactlyOnceWith(connection)
    expect(broker.pickBootstrapIdentity).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText(en.cloudOrgDisconnect))
    await waitFor(() => expect(broker.disconnectSavedLinux).toHaveBeenCalledExactlyOnceWith(connection))
  })

  it('generates a portable invitation only after checking the member endpoint and imports it on a second desktop', async () => {
    const { actions } = makeFixture()
    const org = actions.org!
    const base = await org.getOrgStatus()
    vi.mocked(org.getOrgStatus).mockResolvedValue({ ...base, connected: true, role: 'admin', nativeAdminDevice: true, draft: null })
    vi.mocked(actions.broker!.adminApiRequest).mockResolvedValue({ statusCode: 200, body: { inviteCode: 'SAMPLE-INVITE' } })
    vi.mocked(org.probeMemberEndpoint).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const author = render(<ResidentPublishPanel actions={actions} t={key => en[key]} />)
    const controls = within(await screen.findByTestId('cloud-admin-invite-controls'))
    fireEvent.change(controls.getByLabelText(en.cloudAdminInviteMemberId), { target: { value: 'reader' } })
    fireEvent.change(controls.getByLabelText(en.cloudAdminInviteDisplayName), { target: { value: 'Reader' } })
    fireEvent.change(controls.getByLabelText(en.cloudAdminInviteProjects), { target: { value: 'proj-river' } })
    const create = controls.getByRole('button', { name: en.cloudAdminCreateInviteBtn })
    expect(create).toHaveProperty('disabled', true)
    const endpointUrl = 'https://members.example.org'
    fireEvent.change(controls.getByLabelText(en.cloudMemberEndpointLabel), { target: { value: endpointUrl } })
    fireEvent.click(create)
    await controls.findByText(en.cloudMemberEndpointVerification)
    expect(actions.broker!.adminApiRequest).not.toHaveBeenCalled()
    fireEvent.click(create)
    const exported = await controls.findByRole('textbox', { name: en.cloudAdminGeneratedInvite })
    if (!(exported instanceof HTMLTextAreaElement)) throw new Error('Expected a copyable invitation')
    const portable = exported.value
    author.unmount()

    const guest = makeFixture({ withSession: false }).actions
    render(<ResidentPublishPanel actions={guest} t={key => en[key]} />)
    const code = await screen.findByTestId('cloud-invite-code-input')
    fireEvent.change(code, { target: { value: portable } })
    expect(screen.getByText(en.cloudOrgClaimInvite)).toHaveProperty('disabled', true)
    fireEvent.click(screen.getByText(en.cloudOrgInspectInvite))
    await screen.findByTestId('cloud-verified-invite-card')
    fireEvent.click(screen.getByText(en.cloudOrgClaimInvite))
    await screen.findByTestId('cloud-pending-enrollment-box')
    const details = { endpointUrl, serverCertSha256: SHA_A, caCertPem: base.caCertPem, inviteCode: 'SAMPLE-INVITE' }
    expect(guest.org!.inspectInvite).toHaveBeenCalledWith(details)
    expect(guest.org!.claimInvite).toHaveBeenCalledWith(details)
  })

  it('reports the Feishu test delivery separately from administrator sign-in and publication approval', async () => {
    const { actions } = makeFixture({ isolated: true, withSession: true })
    const broker = actions.broker!
    const base = await actions.org!.getOrgStatus()
    vi.mocked(actions.org!.getOrgStatus).mockResolvedValue({ ...base, connected: true, role: 'admin', nativeAdminDevice: true, draft: null })
    vi.mocked(broker.adminApiRequest)
      .mockResolvedValueOnce({ statusCode: 500, body: { code: 'INTERNAL_ERROR' } })
      .mockResolvedValueOnce({ statusCode: 200, body: { status: 'unbound' } })
      .mockResolvedValueOnce({ statusCode: 200, body: { status: 'sent' } })
    render(<ResidentPublishPanel actions={actions} t={key => en[key]} />)
    const inviteControls = await screen.findByTestId('cloud-admin-invite-controls')
    const send = within(inviteControls).getByRole('button', { name: en.cloudAdminSendTestDm })
    fireEvent.click(send)
    await within(inviteControls).findByText(en.cloudTestDmFailed, { exact: false })
    fireEvent.click(send)
    await screen.findByText(en.cloudTestDmUnbound)
    fireEvent.click(send)
    await screen.findByText(en.cloudTestDmSent)
  })

  it('sends only the route and enrolled server to the native model prompt', async () => {
    const { actions } = makeFixture()
    const broker = actions.broker!
    const base = await actions.org!.getOrgStatus()
    vi.mocked(actions.org!.getOrgStatus).mockResolvedValue({ ...base, connected: true, role: 'admin', nativeAdminDevice: true, draft: null })
    render(<ResidentPublishPanel actions={actions} t={key => en[key]} />)
    fireEvent.click(await screen.findByRole('button', { name: en.cloudModelConfigure }))
    await screen.findByText(en.cloudModelSaved)
    const connection = { tenantId: base.tenantId, endpointUrl: base.endpointUrl, serverCertSha256: base.serverCertSha256 }
    expect(broker.cloudModel).toHaveBeenCalledExactlyOnceWith({ action: 'configure', model: 'deepseek-chat', connection })
    vi.mocked(broker.cloudModel).mockRejectedValueOnce(new Error('provider_401'))
    fireEvent.click(screen.getByRole('button', { name: en.cloudModelTest }))
    await screen.findByText(en.cloudModelInvalidKey)
  })

  it('offers renewal as soon as an open administrator session expires and when returning to a suspended window', async () => {
    const { actions } = makeFixture()
    const broker = actions.broker!
    const session = (await broker.sessionStatus('tenant-eco'))!
    const base = await actions.org!.getOrgStatus()
    vi.mocked(actions.org!.getOrgStatus).mockResolvedValue({
      ...base, connected: true, role: 'admin', nativeAdminDevice: true, tenantId: session.tenantId,
      organizationName: session.organizationName, memberId: session.memberId, deviceId: session.deviceId, draft: null,
    })
    vi.useFakeTimers()
    try {
      const start = Date.now()
      vi.mocked(broker.sessionStatus).mockResolvedValue({ ...session, expiresAt: new Date(start + 10_000).toISOString() })
      await act(async () => { render(<ResidentPublishPanel actions={actions} t={key => en[key]} />) })
      expect(screen.getByTestId('cloud-admin-invite-controls')).toBeTruthy()
      await act(async () => { vi.advanceTimersByTime(10_000) })
      expect(screen.queryByTestId('cloud-admin-invite-controls')).toBeNull()
      expect(screen.getByText(en.cloudLinuxUnlock)).toBeTruthy()
      cleanup()
      vi.setSystemTime(start)
      await act(async () => { render(<ResidentPublishPanel actions={actions} t={key => en[key]} />) })
      expect(screen.getByTestId('cloud-admin-invite-controls')).toBeTruthy()
      vi.setSystemTime(start + 20_000)
      fireEvent.focus(window)
      expect(screen.queryByTestId('cloud-admin-invite-controls')).toBeNull()
      expect(screen.getByText(en.cloudLinuxUnlock)).toBeTruthy()
    } finally {
      cleanup()
      vi.useRealTimers()
    }
  })

  it('fails closed when OS-level isolation is unavailable while keeping invite connection available (en)', async () => {
    const t = (key: ImLocaleKey) => en[key]
    const { actions } = makeFixture({ isolated: false, withSession: false })
    render(<ResidentPublishPanel actions={actions} t={t} />)

    await waitFor(() => expect(screen.getByTestId('cloud-isolation-banner').textContent).toContain(en.cloudIsolationUnavailable))
    const keyPath = screen.getByLabelText(en.cloudAdminSshIdentityPath) as HTMLInputElement
    expect(keyPath.disabled).toBe(false)
    fireEvent.change(keyPath, { target: { value: '/Users/me/.ssh/id_ed25519_sk' } })
    expect(keyPath.value).toBe('/Users/me/.ssh/id_ed25519_sk')
    fireEvent.change(screen.getByLabelText(en.cloudAdminSshHost), { target: { value: 'example.test' } })
    expect((screen.getByText(en.cloudAdminSshProbeHost) as HTMLButtonElement).disabled).toBe(true)

    // Invite inspection input stays enabled even without OS admin isolation!
    expect((screen.getByTestId('cloud-invite-code-input') as HTMLInputElement).disabled).toBe(false)

    // SSH install wizard fails closed with manual IT fallback instructions!
    fireEvent.click(screen.getByTestId('cloud-tab-install'))
    await waitFor(() => expect(screen.getByTestId('ssh-install-isolation-unavailable')).toBeTruthy())
    expect(screen.getByTestId('ssh-install-isolation-unavailable').textContent).toContain(en.cloudSshFallbackGuidance)
    expect((screen.getByText(en.cloudSshRunInstall) as HTMLButtonElement).disabled).toBe(true)
  })

  it('uses the native isolation result when the organization status request fails', async () => {
    const { actions } = makeFixture({ isolated: true, withSession: false })
    vi.mocked(actions.org!.getOrgStatus).mockRejectedValue(new Error('organization unavailable'))
    render(<ResidentPublishPanel actions={actions} t={key => en[key]} />)
    await waitFor(() => expect(screen.getByTestId('cloud-isolation-banner').textContent).toContain(en.cloudIsolationOk))
    fireEvent.change(screen.getByLabelText(en.cloudAdminSshHost), { target: { value: 'example.test' } })
    expect((screen.getByText(en.cloudAdminSshProbeHost) as HTMLButtonElement).disabled).toBe(false)
  })

  it('invalidates file selection across Dir A vs Dir B with same filename, draft, superseded scans, and byte changes', async () => {
    const t = (key: ImLocaleKey) => zh[key]
    const SHA_DIR_A = '1'.repeat(64)
    const SHA_DIR_B = '2'.repeat(64)
    const SHA_DIR_B_MUTATED = '3'.repeat(64)
    let dirBHash = SHA_DIR_B
    let resolveSlowDirA: ((value: {
      workspaceDir: string
      truncated: boolean
      files: { relativePath: string; bytes: number; sha256: string; selectable: boolean }[]
    }) => void) | null = null
    let slowNextDirA = false

    const submitSpy = vi.fn(async (_input: CloudPublicationRequestSubmitInput): Promise<never> => {
      throw new Error('should not upload stale bytes')
    })
    const listFilesSpy = vi.fn(async (dir: string) => {
      if (dir === '/ws/dir-a') {
        const result = {
          workspaceDir: '/ws/dir-a',
          truncated: false,
          files: [{ relativePath: 'guidelines.md', bytes: 120, sha256: SHA_DIR_A, selectable: true }],
        }
        if (slowNextDirA) {
          slowNextDirA = false
          return await new Promise<typeof result>((resolve) => { resolveSlowDirA = resolve })
        }
        return result
      }
      return {
        workspaceDir: '/ws/dir-b',
        truncated: false,
        files: [{ relativePath: 'guidelines.md', bytes: 240, sha256: dirBHash, selectable: true }],
      }
    })

    const { actions, preflight, validateOnServer: validateOnServerSpy } = makeFixture({ isolated: true, withSession: true })
    const baseOrg = await actions.org?.getOrgStatus()
    if (!baseOrg) throw new Error('missing base org')
    const orgConnected: CloudOrgConnectionSummary = {
      ...baseOrg,
      connected: true,
      organizationName: '绿水公益基金会',
      memberId: 'mem-bob',
      displayName: '王博',
      role: 'member',
      authorizedProjects: ['proj-river'],
      draft: {
        sourceKind: 'employee',
        sourceId: 'emp-river',
        sourceName: '巡河专员',
        workspaceDir: '/ws/dir-a',
        selectedRelativePaths: ['guidelines.md'],
        audienceScope: 'narrow',
        savedAt: '2026-12-02T00:00:00.000Z',
      },
    }
    const candidates = await actions.listCandidates()
    const status = await actions.getStatus()

    render(
      <CloudReleaseReviewForm
        candidates={candidates}
        capabilities={status.capabilities}
        orgStatus={orgConnected}
        actions={{
          pickDirectory: vi.fn(async () => '/ws/dir-b'),
          listWorkspaceFiles: listFilesSpy,
          preflight,
          validateOnServer: validateOnServerSpy,
          submitPublicationRequest: submitSpy,
        }}
        onSubmitted={vi.fn()}
        t={t}
      />,
    )

    // 1. Persisted draft MUST start with Submit disabled until its exact workspace is freshly scanned!
    const submitBtn = screen.getByTestId('review-submit-request-btn') as HTMLButtonElement
    expect(submitBtn.disabled).toBe(true)
    expect(screen.getByTestId('review-scan-required')).toBeTruthy()

    fireEvent.click(screen.getByText(zh.cloudStripLocalOnly))

    // 2. Scan Dir A -> preview bound to Dir A (`111111111111`) and Submit enabled.
    fireEvent.click(screen.getByTestId('review-scan-files-btn'))
    await waitFor(() => expect(screen.getByTestId('review-upload-preview')).toBeTruthy())
    expect(screen.getByTestId('review-file-picker').textContent).toContain('111111111111')
    expect(submitBtn.disabled).toBe(false)

    // 3. Change workspaceDir Dir A -> Dir B: immediately clears selection/preview & disables Submit!
    fireEvent.change(screen.getByTestId('review-workspace-input'), { target: { value: '/ws/dir-b' } })
    expect(submitBtn.disabled).toBe(true)
    expect(screen.queryByTestId('review-upload-preview')).toBeNull()
    expect(screen.getByTestId('review-scan-required')).toBeTruthy()

    // 4. Out-of-order async scans: slow Dir A scan resolves AFTER Dir B scan -> stale Dir A discarded!
    slowNextDirA = true
    fireEvent.change(screen.getByTestId('review-workspace-input'), { target: { value: '/ws/dir-a' } })
    fireEvent.click(screen.getByTestId('review-scan-files-btn'))
    await waitFor(() => expect(resolveSlowDirA).not.toBeNull())

    fireEvent.change(screen.getByTestId('review-workspace-input'), { target: { value: '/ws/dir-b' } })
    fireEvent.click(screen.getByTestId('review-scan-files-btn'))
    await waitFor(() => expect(screen.getByTestId('review-file-picker').textContent).toContain('222222222222'))

    resolveSlowDirA?.({
      workspaceDir: '/ws/dir-a',
      truncated: false,
      files: [{ relativePath: 'guidelines.md', bytes: 120, sha256: SHA_DIR_A, selectable: true }],
    })
    await new Promise(resolveWait => setTimeout(resolveWait, 20))
    expect(screen.getByTestId('review-file-picker').textContent).toContain('222222222222')
    expect(screen.getByTestId('review-file-picker').textContent).not.toContain('111111111111')

    fireEvent.click(screen.getByText('guidelines.md'))

    const shareFiles = screen.getByRole('checkbox', { name: zh.cloudGroupReadable })
    fireEvent.click(shareFiles)
    expect(shareFiles).toHaveProperty('checked', true)

    // 5. Mutate Dir B `guidelines.md` bytes BEFORE Submit -> refuses stale upload, refreshes preview!
    dirBHash = SHA_DIR_B_MUTATED
    fireEvent.click(submitBtn)
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain(zh.cloudReviewFilesChangedRescan))
    expect(submitSpy).not.toHaveBeenCalled()
    expect(screen.getByTestId('review-file-picker').textContent).toContain('333333333333')

    // 6. Race-window mutation AFTER client pre-scan passes -> Host rejects with CloudReviewedFilesMismatchError -> UI refreshes preview!
    const SHA_DIR_B_RACE = '4'.repeat(64)
    submitSpy.mockImplementationOnce(async () => {
      dirBHash = SHA_DIR_B_RACE
      throw new CloudReviewedFilesMismatchError('Reviewed file guidelines.md changed since preview')
    })
    fireEvent.click(submitBtn)
    await waitFor(() => { expect(submitSpy).toHaveBeenCalledTimes(1) })
    expect(submitSpy.mock.calls[0]?.[0]).toMatchObject({
      workspaceDir: '/ws/dir-b',
      selectedRelativePaths: ['guidelines.md'],
      groupReadablePaths: ['guidelines.md'],
      reviewedFiles: [{ relativePath: 'guidelines.md', bytes: 240, sha256: SHA_DIR_B_MUTATED }],
    })
    await waitFor(() => { expect(screen.getByTestId('review-file-picker').textContent).toContain('444444444444') })
    expect(screen.getByRole('alert').textContent).toContain(zh.cloudReviewFilesChangedRescan)

    // 7. Server validation button also passes exact reviewedFiles and refreshes on Host mismatch!
    const SHA_DIR_B_VALIDATE_RACE = '5'.repeat(64)
    validateOnServerSpy.mockImplementationOnce(async () => {
      dirBHash = SHA_DIR_B_VALIDATE_RACE
      throw new CloudReviewedFilesMismatchError('Reviewed file guidelines.md changed since preview')
    })
    fireEvent.click(submitBtn)
    await waitFor(() => { expect(validateOnServerSpy).toHaveBeenCalledTimes(2) })
    expect(validateOnServerSpy.mock.calls[1]?.[0]).toMatchObject({
      workspaceDir: '/ws/dir-b',
      selectedRelativePaths: ['guidelines.md'],
      reviewedFiles: [{ relativePath: 'guidelines.md', bytes: 240, sha256: SHA_DIR_B_RACE }],
    })
    await waitFor(() => { expect(screen.getByTestId('review-file-picker').textContent).toContain('555555555555') })
    expect(screen.getByRole('alert').textContent).toContain(zh.cloudReviewFilesChangedRescan)
  })

  it('shows the approved request after route preparation fails during approve and activate', async () => {
    const { actions } = makeFixture({ isolated: true, withSession: true })
    const { inbox, broker, org } = actions
    if (!inbox || !broker || !org) throw new Error('missing approval fixture')
    let request = await inbox.getRequest(REQ_ID)
    const initial = await inbox.listRequests()
    const listRequests = vi.fn(async () => request.status === 'pending'
      ? initial : { ...initial, requests: [], pendingCount: 0, totalCount: 0 })
    const privilegedRequest = vi.fn(async () => {
      request = { ...request, status: 'approved' }
      return { statusCode: 503, body: { code: 'INGRESS_PREPARE_FAILED' } }
    })
    render(<CloudApprovalInboxSection
      orgStatus={{ ...await org.getOrgStatus(), connected: true }}
      broker={{ ...broker, privilegedRequest }}
      isolation={await broker.isolationStatus()}
      adminSession={await broker.sessionStatus('tenant-eco')}
      actions={{ listRequests, getRequest: async () => request }}
      onAdminSessionInvalidated={() => {}}
      t={key => zh[key]}
    />)
    fireEvent.click(await screen.findByTestId('cloud-inbox-approve-activate-btn'))
    expect(await screen.findByText(zh.cloudActivationIngressUnavailable)).toBeTruthy()
    expect(screen.getByTestId('cloud-inbox-activate-approved-btn')).toBeTruthy()
    expect(screen.queryByTestId('cloud-inbox-approve-activate-btn')).toBeNull()
    expect(screen.getByTestId('cloud-inbox-pending-count').textContent).toContain('0')
    expect(privilegedRequest).toHaveBeenCalledTimes(1)
  })

  it('completes pending -> approve only -> approved -> activate lifecycle and handles revoked session', async () => {
    const t = (key: ImLocaleKey) => zh[key]
    const { actions } = makeFixture({ isolated: true, withSession: true })
    const initialInbox = await actions.inbox?.listRequests()
    let req = initialInbox?.requests[0]
    expect(req).toBeTruthy()
    if (!req) return

    let failNextActivateWith403 = false
    const invalidatedSpy = vi.fn()
    const brokerPrivileged = vi.fn(async (args: { path: string; body: Record<string, unknown>; confirmation: unknown }) => {
      if (args.path === '/v1/org/requests/decide') {
        req = { ...req, status: 'approved' }
        return { statusCode: 200, body: { alreadyDecided: false, request: req } }
      }
      if (args.path === '/v1/org/requests/activate') {
        if (failNextActivateWith403) {
          failNextActivateWith403 = false
          return { statusCode: 403, body: { code: 'ADMIN_GRANT_REVOKED', message: 'revoked' } }
        }
        req = { ...req, status: 'activated' }
        return { statusCode: 200, body: { idempotentReplay: false, request: req } }
      }
      throw new Error(`unexpected path ${args.path}`)
    })

    const baseBroker = actions.broker
    const baseOrg = await actions.org?.getOrgStatus()
    if (!baseBroker || !baseOrg) throw new Error('missing fixture broker/org')
    const broker: NativeAdminBrokerClient = {
      pickBootstrapIdentity: vi.fn(async () => ({ keyId: 'selected-key', name: 'organization.pem' })),
      discoverLinux: vi.fn(async () => { throw new Error('Discovery unavailable') }),
      installLinux: vi.fn(async () => { throw new Error('Installation unavailable') }),
      enrollLinux: vi.fn(async () => { throw new Error('Enrollment unavailable') }), ...baseBroker, privilegedRequest: brokerPrivileged }
    const orgConnected: CloudOrgConnectionSummary = {
      ...baseOrg,
      connected: true,
      organizationName: '绿水公益基金会',
      memberId: 'admin-alice',
      role: 'admin',
      authorizedProjects: ['proj-river'],
    }
    const session = await broker.sessionStatus('tenant-eco')
    const isolation = await broker.isolationStatus()

    const inboxActions = {
      listRequests: vi.fn(async () => ({
        tenantId: 'tenant-eco',
        organizationName: '绿水公益基金会',
        isHostAdmin: true,
        pendingCount: req.status === 'pending' ? 1 : 0,
        totalCount: 1,
        requests: [req],
      })),
      getRequest: vi.fn(async () => req),
    }

    render(
      <CloudApprovalInboxSection
        orgStatus={orgConnected}
        broker={broker}
        isolation={isolation}
        adminSession={session}
        actions={inboxActions}
        onAdminSessionInvalidated={invalidatedSpy}
        t={t}
      />,
    )

    // 1. Approve only -> status transitions from `pending` to `approved`, showing Activate button!
    await waitFor(() => expect(screen.getByTestId('cloud-inbox-approve-only-btn')).toBeTruthy())
    fireEvent.click(screen.getByTestId('cloud-inbox-approve-only-btn'))
    await waitFor(() => expect(screen.getByTestId('cloud-inbox-activate-approved-btn')).toBeTruthy())
    expect(brokerPrivileged.mock.calls[0]?.[0]).toMatchObject({
      path: '/v1/org/requests/decide',
      body: { decision: 'approve', autoActivate: false },
    })

    // 2. Stale/revoked session on Activate -> calls onAdminSessionInvalidated, keeps request `approved`!
    failNextActivateWith403 = true
    fireEvent.click(screen.getByTestId('cloud-inbox-activate-approved-btn'))
    await waitFor(() => expect(invalidatedSpy).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('alert').textContent).toContain(zh.cloudInboxSessionExpiredNote)

    expect(brokerPrivileged.mock.calls[0]?.[0].body).not.toHaveProperty('enableIngress')
    // 3. Re-verified Activate -> `/v1/org/requests/activate` with `activate_revision` confirmation -> `activated`!
    fireEvent.click(screen.getByTestId('cloud-inbox-activate-approved-btn'))
    await waitFor(() => expect(screen.getByTestId('cloud-inbox-rollback-btn')).toBeTruthy())
    expect(brokerPrivileged.mock.calls[2]?.[0]).toMatchObject({
      path: '/v1/org/requests/activate',
      body: { requestId: REQ_ID },
      confirmation: {
        action: 'activate_revision',
        organizationName: '绿水公益基金会',
        requestId: REQ_ID,
        candidateRevisionId: 'rev-1',
        manifestDigest: SHA_A,
      },
    })
    expect(brokerPrivileged.mock.calls[2]?.[0].body).not.toHaveProperty('enableIngress')
    expect(screen.getByText(zh.cloudReviewPublishedNoFeishu)).toBeTruthy()
  })

  it('renders decoupled employee & standing-team publish slots, saves drafts offline, and hides unsupported teams', async () => {
    const t = (key: ImLocaleKey) => zh[key]
    const savedDrafts: unknown[] = []
    const disconnectedOrg: CloudOrgConnectionSummary = {
      configured: false,
      connected: false,
      endpointUrl: null,
      caCertPem: null,
      serverCertSha256: null,
      tenantId: null,
      organizationName: null,
      memberId: null,
      displayName: null,
      role: null,
      deviceId: null,
      deviceLabel: null,
      publicKeyFingerprint: null,
      authorizedProjects: [],
      negotiatedProtocolVersion: null,
      capabilities: null,
      pendingEnrollment: null,
      draft: null,
    }
    const saveDraftSpy = vi.fn(async (draft: CloudOrgConnectionSummary['draft']) => {
      savedDrafts.push(draft)
      return { ...disconnectedOrg, draft }
    })

    // 1. Employee slot while disconnected -> saves employee draft cleanly!
    const empView = render(
      <EmployeeCloudPublishSlot
        profileId="emp-river"
        profileName="巡河专员"
        revision={1}
        getOrgStatus={vi.fn(async () => disconnectedOrg)}
        listRequests={vi.fn(async () => ({
          tenantId: 'tenant-eco',
          organizationName: '绿水公益基金会',
          isHostAdmin: false,
          pendingCount: 0,
          totalCount: 0,
          requests: [],
        }))}
        saveDraft={saveDraftSpy}
        t={t}
      />,
    )
    fireEvent.click(screen.getByTestId('cloud-slot-publish-employee-emp-river'))
    await waitFor(() => expect(screen.getByTestId('cloud-slot-draft-saved')).toBeTruthy())
    expect(savedDrafts[0]).toMatchObject({ sourceKind: 'employee', sourceId: 'emp-river', sourceName: '巡河专员' })
    empView.unmount()

    // 2. Supported standing team (`document`) renders button & badge; unsupported template returns null!
    const connectedOrg: CloudOrgConnectionSummary = { ...disconnectedOrg, connected: true, role: 'admin' }
    const { actions } = makeFixture({ isolated: true, withSession: true })
    const pendingReq = (await actions.inbox?.listRequests())?.requests[0]
    const teamView = render(
      <>
        <StandingTeamCloudPublishSlot
          teamId="team-doc"
          teamName="公文团队"
          revision={2}
          templateId="document"
          getOrgStatus={vi.fn(async () => connectedOrg)}
          listRequests={vi.fn(async () => ({
            tenantId: 'tenant-eco',
            organizationName: '绿水公益基金会',
            isHostAdmin: true,
            pendingCount: 1,
            totalCount: 1,
            requests: pendingReq ? [{ ...pendingReq, targetId: 'team-doc', sourceKind: 'standing_team' as const }] : [],
          }))}
          saveDraft={saveDraftSpy}
          t={t}
        />
        <StandingTeamCloudPublishSlot
          teamId="team-custom-unsupported"
          teamName="未支持模板"
          revision={1}
          templateId="unsupported-custom"
          getOrgStatus={vi.fn(async () => connectedOrg)}
          listRequests={vi.fn(async () => ({
            tenantId: 'tenant-eco',
            organizationName: '绿水公益基金会',
            isHostAdmin: true,
            pendingCount: 0,
            totalCount: 0,
            requests: [],
          }))}
          saveDraft={saveDraftSpy}
          t={t}
        />
      </>,
    )
    await waitFor(() => expect(screen.getByTestId('cloud-slot-status-pending')).toBeTruthy())
    expect(screen.getByTestId('cloud-slot-publish-team-team-doc').textContent).toContain(zh.cloudSlotPublishToCloud)
    expect(screen.queryByTestId('cloud-slot-publish-team-team-custom-unsupported')).toBeNull()
    fireEvent.click(screen.getByTestId('cloud-slot-publish-team-team-doc'))
    await waitFor(() => expect(savedDrafts.length).toBe(2))
    expect(savedDrafts[1]).toMatchObject({ sourceKind: 'standing_team', sourceId: 'team-doc', sourceName: '公文团队' })
    teamView.unmount()
  })

  it('opens Settings -> IM on the right tab across expanded en/zh sidebars for connected member/admin and disconnected flows', async () => {
    function makeSlotShellActions(initialOrg: CloudOrgConnectionSummary) {
      const { actions } = makeFixture({ isolated: true, withSession: true })
      let liveOrg: CloudOrgConnectionSummary = { ...initialOrg }
      const candidates: PublishCandidate[] = [
        {
          kind: 'employee',
          id: 'emp-river',
          name: 'River Steward',
          description: 'River inspection profile',
          revision: 1,
          rosterTemplate: null,
          rosterSupported: true,
          seatCount: 1,
          seats: [{
            seatId: 'lead',
            name: 'River Steward',
            role: 'lead',
            responsibility: 'Inspect river notes',
            modelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
            hasLocalOnlyCapabilities: false,
            localOnlyDependencies: [],
          }],
        },
        {
          kind: 'standing_team',
          id: 'team-doc',
          name: '公文团队',
          description: '公文协作团队',
          revision: 2,
          rosterTemplate: 'document',
          rosterSupported: true,
          seatCount: 1,
          seats: [{
            seatId: 'lead',
            name: '主笔',
            role: 'lead',
            responsibility: '起草公文',
            modelRoute: { provider: 'deepseek-official', model: 'deepseek-chat' },
            hasLocalOnlyCapabilities: false,
            localOnlyDependencies: [],
          }],
        },
      ]
      const shellActions: ResidentCloudActions = {
        ...actions,
        listCandidates: vi.fn(async () => candidates),
        org: {
          ...actions.org!,
          getOrgStatus: vi.fn(async () => liveOrg),
        },
      }
      const saveDraft = vi.fn(async (draft: CloudOrgConnectionSummary['draft']) => {
        liveOrg = { ...liveOrg, draft }
        return liveOrg
      })
      return { shellActions, saveDraft }
    }

    function ExpandedSidebarShell({
      locale,
      settingsLabel,
      generalLabel,
      imNavLabel,
      nativeDecoySpy,
      shellActions,
      t,
      children,
    }: {
      locale: 'en' | 'zh'
      settingsLabel: string
      generalLabel: string
      imNavLabel: string
      nativeDecoySpy: () => void
      shellActions: ResidentCloudActions
      t: (key: ImLocaleKey) => string
      children: React.ReactNode
    }) {
      const [settingsOpen, setSettingsOpen] = useState(false)
      const [section, setSection] = useState<'general' | 'desktop-im'>('general')
      return (
        <div data-locale={locale}>
          <button
            type="button"
            data-testid="desktop-settings-open"
            className="dsh-settings-open"
            onClick={nativeDecoySpy}
          >
            {settingsLabel}
          </button>
          <aside>
            <button
              type="button"
              aria-label={settingsLabel}
              aria-haspopup="dialog"
              aria-expanded={settingsOpen}
              onClick={() => setSettingsOpen(true)}
            >
              <span>{settingsLabel}</span>
            </button>
          </aside>
          <div role="dialog" aria-label="Assistant Details">
            {children}
          </div>
          {settingsOpen && (
            <div data-shortcut-modal="settings" role="dialog" aria-modal="true">
              <nav>
                <button
                  type="button"
                  aria-current={section === 'general' ? 'true' : undefined}
                  onClick={() => setSection('general')}
                >
                  {generalLabel}
                </button>
                <button
                  type="button"
                  aria-current={section === 'desktop-im' ? 'true' : undefined}
                  onClick={() => setSection('desktop-im')}
                >
                  {imNavLabel}
                </button>
              </nav>
              {section === 'desktop-im' && <ResidentPublishPanel actions={shellActions} t={t} />}
            </div>
          )}
        </div>
      )
    }

    const baseFixture = makeFixture({ isolated: true, withSession: true })
    const sampleReq = (await baseFixture.actions.inbox!.listRequests()).requests[0]!
    const baseOrg = await baseFixture.actions.org!.getOrgStatus()

    // Case 1: Expanded English sidebar + connected member + pending request -> Review tab preselected on employee.
    const tEn = (key: ImLocaleKey) => en[key]
    const enDecoySpy = vi.fn()
    const memberConnectedOrg: CloudOrgConnectionSummary = {
      ...baseOrg,
      connected: true,
      organizationName: 'Green River NGO',
      memberId: 'mem-bob',
      displayName: 'Bob',
      role: 'member',
      authorizedProjects: ['proj-river'],
      draft: null,
    }
    const { shellActions: memberActions, saveDraft: memberSaveDraft } = makeSlotShellActions(memberConnectedOrg)
    const enView = render(
      <ExpandedSidebarShell
        locale="en"
        settingsLabel="Settings"
        generalLabel="General"
        imNavLabel={en.nav}
        nativeDecoySpy={enDecoySpy}
        shellActions={memberActions}
        t={tEn}
      >
        <EmployeeCloudPublishSlot
          profileId="emp-river"
          profileName="River Steward"
          revision={1}
          getOrgStatus={memberActions.org!.getOrgStatus}
          listRequests={vi.fn(async () => ({
            tenantId: 'tenant-eco',
            organizationName: 'Green River NGO',
            isHostAdmin: false,
            pendingCount: 1,
            totalCount: 1,
            requests: [{ ...sampleReq, targetId: 'emp-river', status: 'pending' as const }],
          }))}
          saveDraft={memberSaveDraft}
          t={tEn}
        />
      </ExpandedSidebarShell>,
    )

    await waitFor(() => expect(screen.getByTestId('cloud-slot-status-pending').textContent).toBe(en.cloudSlotBadgePending))
    const empBtn = screen.getByTestId('cloud-slot-publish-employee-emp-river')
    expect(empBtn.textContent).toBe(en.cloudSlotRequestPublish)
    expect(empBtn.textContent).not.toBe(en.cloudSlotPublishToCloud)

    fireEvent.click(empBtn)
    await waitFor(() => {
      const dialog = document.querySelector('[data-shortcut-modal="settings"]')
      expect(dialog).toBeTruthy()
      expect(dialog?.querySelector('nav button[aria-current="true"]')?.textContent).toBe(en.nav)
      expect(screen.getByTestId('cloud-tab-review').getAttribute('aria-selected')).toBe('true')
      expect(screen.getByTestId('cloud-release-review-form')).toBeTruthy()
      expect((screen.getByTestId('review-candidate-select') as HTMLSelectElement).value).toBe('employee:emp-river')
    })
    expect(enDecoySpy).not.toHaveBeenCalled()
    enView.unmount()

    // Case 2: Expanded Chinese sidebar + connected admin + activated standing team -> Review tab preselected on team.
    const tZh = (key: ImLocaleKey) => zh[key]
    const zhAdminDecoySpy = vi.fn()
    const adminConnectedOrg: CloudOrgConnectionSummary = {
      ...baseOrg,
      connected: true,
      organizationName: '绿水公益基金会',
      memberId: 'mem-admin',
      displayName: '林青',
      role: 'admin',
      authorizedProjects: ['proj-river'],
      draft: null,
    }
    const { shellActions: adminActions, saveDraft: adminSaveDraft } = makeSlotShellActions(adminConnectedOrg)
    const zhAdminView = render(
      <ExpandedSidebarShell
        locale="zh"
        settingsLabel="设置"
        generalLabel="通用"
        imNavLabel={zh.nav}
        nativeDecoySpy={zhAdminDecoySpy}
        shellActions={adminActions}
        t={tZh}
      >
        <StandingTeamCloudPublishSlot
          teamId="team-doc"
          teamName="公文团队"
          revision={2}
          templateId="document"
          getOrgStatus={adminActions.org!.getOrgStatus}
          listRequests={vi.fn(async () => ({
            tenantId: 'tenant-eco',
            organizationName: '绿水公益基金会',
            isHostAdmin: true,
            pendingCount: 0,
            totalCount: 1,
            requests: [{ ...sampleReq, targetId: 'team-doc', sourceKind: 'standing_team' as const, status: 'activated' as const }],
          }))}
          saveDraft={adminSaveDraft}
          t={tZh}
        />
      </ExpandedSidebarShell>,
    )

    await waitFor(() => expect(screen.getByTestId('cloud-slot-status-published').textContent).toBe(zh.cloudSlotBadgePublishedNoFeishu))
    const teamBtn = screen.getByTestId('cloud-slot-publish-team-team-doc')
    expect(teamBtn.textContent).toBe(zh.cloudSlotPublishToCloud)
    expect(teamBtn.textContent).not.toBe(zh.cloudSlotRequestPublish)

    fireEvent.click(teamBtn)
    await waitFor(() => {
      const dialog = document.querySelector('[data-shortcut-modal="settings"]')
      expect(dialog).toBeTruthy()
      expect(dialog?.querySelector('nav button[aria-current="true"]')?.textContent).toBe(zh.nav)
      expect(screen.getByTestId('cloud-tab-review').getAttribute('aria-selected')).toBe('true')
      expect(screen.getByTestId('cloud-release-review-form')).toBeTruthy()
      expect((screen.getByTestId('review-candidate-select') as HTMLSelectElement).value).toBe('standing_team:team-doc')
    })
    expect(zhAdminDecoySpy).not.toHaveBeenCalled()
    zhAdminView.unmount()

    // Case 3: Expanded Chinese sidebar + disconnected org -> Connect tab selected with saved draft banner.
    const zhOfflineDecoySpy = vi.fn()
    const offlineOrg: CloudOrgConnectionSummary = {
      ...baseOrg,
      connected: false,
      role: null,
      draft: null,
    }
    const { shellActions: offlineActions, saveDraft: offlineSaveDraft } = makeSlotShellActions(offlineOrg)
    const zhOfflineView = render(
      <ExpandedSidebarShell
        locale="zh"
        settingsLabel="设置"
        generalLabel="通用"
        imNavLabel={zh.nav}
        nativeDecoySpy={zhOfflineDecoySpy}
        shellActions={offlineActions}
        t={tZh}
      >
        <EmployeeCloudPublishSlot
          profileId="emp-river"
          profileName="巡河专员"
          revision={1}
          getOrgStatus={offlineActions.org!.getOrgStatus}
          listRequests={vi.fn(async () => ({
            tenantId: 'tenant-eco',
            organizationName: '绿水公益基金会',
            isHostAdmin: false,
            pendingCount: 0,
            totalCount: 0,
            requests: [],
          }))}
          saveDraft={offlineSaveDraft}
          t={tZh}
        />
      </ExpandedSidebarShell>,
    )

    fireEvent.click(screen.getByTestId('cloud-slot-publish-employee-emp-river'))
    await waitFor(() => {
      const dialog = document.querySelector('[data-shortcut-modal="settings"]')
      expect(dialog).toBeTruthy()
      expect(dialog?.querySelector('nav button[aria-current="true"]')?.textContent).toBe(zh.nav)
      expect(screen.getByTestId('cloud-tab-connect').getAttribute('aria-selected')).toBe('true')
      expect(screen.getByTestId('cloud-saved-draft-banner').textContent).toContain('巡河专员')
    })
    expect(zhOfflineDecoySpy).not.toHaveBeenCalled()
    zhOfflineView.unmount()
  })
})

// @vitest-environment jsdom
/**
 * Phase B Desktop Client UI verification:
 * - `CloudReleaseReviewForm`: per-file `groupReadablePaths` checkboxes and `enableProjectMaterialTools` toggle.
 * - `CloudTasksArtifactsSection`: task progress, attachment badges, digest-verified local folder import with
 *   `CloudContinuationReference` notice, and private-to-group publication request submission.
 * - `CloudProjectPublicationInboxSection`: designated non-host manager approval and uncertain reconciliation
 *   routed EXCLUSIVELY through `broker.confirmProjectPublication` (never `broker.privilegedRequest`) without
 *   requiring an SSH host-admin session!
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply as applyDesktopImClient } from '../src/client/index.ts'
import { CloudReleaseReviewForm, type CloudReleaseReviewActions } from '../src/client/CloudReleaseReviewForm.tsx'
import { CloudTasksArtifactsSection, type CloudTasksArtifactsActions } from '../src/client/CloudTasksArtifactsSection.tsx'
import { CloudProjectPublicationInboxSection, type CloudProjectPublicationInboxActions } from '../src/client/CloudProjectPublicationInboxSection.tsx'
import { DesktopImActionError, type ImSettingsActions } from '../src/client/ImSettings.tsx'
import { en, zh, type ImLocaleKey } from '../src/client/locales.ts'
import type {
  CloudAuthorizedTaskClient,
  CloudContinuationRecordClient,
  CloudOrgConnectionSummary,
  CloudProjectPublicationBrokerContext,
  CloudProjectPublicationRecordClient,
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

const CAPABILITIES: NonNullable<CloudOrgConnectionSummary['capabilities']> = {
  protocolVersions: [1],
  manifestVersions: [1, 2, 3],
  runtimeVersion: '0.2.1-alpha.1',
  tenantId: 'tenant-b',
  platform: 'linux',
  installedTools: ['ask_user_question', 'read', 'write', 'edit', 'project_material_search', 'save_task_deliverable'],
  installedSkills: [],
  supportedStandingTeams: [],
  availableModelRoutes: [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
  provisionedModelCredentialRefs: ['cred-deepseek-prod'],
  authorizedProjects: ['proj-b'],
  limits: { maxFiles: 64, maxFileBytes: 2_097_152, maxTotalBytes: 8_388_608, maxPromptChars: 32_768 },
}

const MEMBER_ORG_STATUS: CloudOrgConnectionSummary = {
  configured: true,
  connected: true,
  endpointUrl: 'https://127.0.0.1:8444',
  caCertPem: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
  serverCertSha256: 'a'.repeat(64),
  tenantId: 'tenant-b',
  organizationName: 'Octopus Phase B NGO',
  memberId: 'bob-manager',
  displayName: 'Bob Manager',
  role: 'member',
  deviceId: '11111111-1111-4111-8111-111111111111',
  deviceLabel: 'Bob Mac',
  publicKeyFingerprint: 'b'.repeat(64),
  authorizedProjects: ['proj-b'],
  negotiatedProtocolVersion: 1,
  capabilities: CAPABILITIES,
  pendingEnrollment: null,
  draft: null,
}

const EMPLOYEE_CANDIDATE: PublishCandidate = {
  kind: 'employee',
  id: 'emp-b-1',
  name: 'River Phase B Assistant',
  description: 'Search approved files and prepare deliverables.',
  revision: 1,
  rosterTemplate: null,
  rosterSupported: true,
  seatCount: 1,
  seats: [{
    seatId: 'emp-b-1',
    name: 'River Phase B Assistant',
    role: 'lead',
    responsibility: 'Search approved files and prepare deliverables.',
    modelRoute: { provider: 'deepseek-official', model: 'deepseek-flash' },
    hasLocalOnlyCapabilities: false,
    localOnlyDependencies: [],
  }],
}

const SAMPLE_TASK: CloudAuthorizedTaskClient = {
  taskId: 'task-ui-1',
  deliveryKey: 'del-ui-1',
  tenantId: 'tenant-b',
  projectCode: 'proj-b',
  employeeId: 'emp-b-1',
  revisionId: 'rev-b-1',
  generation: 1,
  snapshotVersion: 'v1',
  title: 'Prepare river water report',
  originAudience: 'private',
  boundGroupChatId: null,
  recipientPolicy: 'dm_only',
  executionStatus: 'completed',
  deliveryStatus: 'sent',
  deliveryMessageId: 'om_dm_1',
  deliveryDestination: 'oc_dm_alice',
  resultText: 'Completed report citing guidelines.md.',
  resultSha256: 'c'.repeat(64),
  sourceRefs: ['guidelines.md'],
  hasPrivateAttachments: false,
  accessMode: 'owner_private',
  attachments: [
    {
      attachmentId: 'att-ui-1',
      fileName: 'field-notes.pdf',
      declaredKind: 'pdf',
      verifiedKind: 'pdf',
      rawBytes: 4096,
      status: 'parsed',
      reason: null,
    },
  ],
  artifacts: [
    {
      artifactId: '22222222-2222-4222-8222-222222222222',
      taskId: 'task-ui-1',
      projectCode: 'proj-b',
      employeeId: 'emp-b-1',
      revisionId: 'rev-b-1',
      snapshotVersion: 'v1',
      version: 1,
      versionLabel: 'v1',
      kind: 'report',
      title: 'Monthly River Report',
      fileName: 'river-report.md',
      mimeType: 'text/markdown',
      bytes: 1024,
      sha256: 'd'.repeat(64),
      originAudience: 'private',
      sourceRefs: ['guidelines.md'],
      approvedGroupChatIds: [],
      createdAt: '2026-12-14T10:00:00.000Z',
    },
  ],
  createdAt: '2026-12-14T10:00:00.000Z',
  updatedAt: '2026-12-14T10:01:00.000Z',
  completedAt: '2026-12-14T10:01:00.000Z',
}

const SAMPLE_PUBLICATION: CloudProjectPublicationRecordClient = {
  publicationId: '33333333-3333-4333-8333-333333333333',
  clientRequestId: 'req-ui-1',
  bindingDigest: 'e'.repeat(64),
  idempotencyKey: 'ppub_1234567890',
  tenantId: 'tenant-b',
  projectCode: 'proj-b',
  employeeId: 'emp-b-1',
  taskId: 'task-ui-1',
  deliveryKey: 'del-ui-1',
  revisionId: 'rev-b-1',
  generation: 1,
  sourceSnapshotVersion: 'v1',
  payloadKind: 'artifact_version',
  summaryText: 'River water quality summary',
  summarySha256: 'f'.repeat(64),
  artifactId: '22222222-2222-4222-8222-222222222222',
  artifactVersion: 1,
  artifactFileName: 'river-report.md',
  artifactSha256: 'd'.repeat(64),
  artifactBytes: 1024,
  artifactKind: 'report',
  sourceRefs: ['guidelines.md'],
  destinationChatId: 'oc_group_b',
  destinationRouteId: 'route-b',
  destinationAppId: 'cli_b',
  destinationFeishuTenantId: 'org_b',
  requesterMemberId: 'alice-owner',
  requesterPersonKey: 'feishu:cli_b:org_b:open_id:ou_alice',
  designatedApprovers: [
    {
      personKey: 'feishu:cli_b:org_b:open_id:ou_bob',
      appId: 'cli_b',
      tenantId: 'org_b',
      family: 'open_id',
      value: 'ou_bob',
      resolvedMemberId: 'bob-manager',
    },
  ],
  state: 'pending_approval',
  expiresAt: '2026-12-14T11:00:00.000Z',
  decidedAt: null,
  decidedByMemberId: null,
  decidedByPersonKey: null,
  decisionSurface: null,
  decisionReason: null,
  feishuCard: null,
  sendAttempts: 0,
  lastAttemptAt: null,
  sentAt: null,
  platformMessageId: null,
  denialCode: null,
  lastError: null,
  settlement: null,
  createdAt: '2026-12-14T10:02:00.000Z',
  updatedAt: '2026-12-14T10:02:00.000Z',
  viewerRole: 'manager',
}

describe('Phase B Desktop Client UI components', () => {
  it('CloudReleaseReviewForm forwards per-file groupReadablePaths and enableProjectMaterialTools on reviewed submission', async () => {
    const submitPublicationRequest = vi.fn().mockResolvedValue({
      request: {
        requestId: 'req-1',
        candidateRevisionId: 'rev-1',
        manifestDigest: 'a'.repeat(64),
        requestedAudienceDigest: 'b'.repeat(64),
        audienceScope: 'narrow',
        status: 'pending',
      },
      deduplicated: false,
    })
    const actions: CloudReleaseReviewActions = {
      pickDirectory: vi.fn().mockResolvedValue('/tmp/ws-b'),
      listWorkspaceFiles: vi.fn().mockResolvedValue({
        workspaceDir: '/tmp/ws-b',
        files: [
          { relativePath: 'guidelines.md', bytes: 120, sha256: '1'.repeat(64), selectable: true },
          { relativePath: 'private-donors.md', bytes: 80, sha256: '2'.repeat(64), selectable: true },
        ],
      }),
      preflight: vi.fn().mockResolvedValue({
        manifest: { target: { sourceRevision: 1 } },
        validation: { ok: true, issues: [], manifestDigest: 'a'.repeat(64) },
        localOnlyDependencies: [],
      }),
      validateOnServer: vi.fn().mockResolvedValue({
        desktopPreflight: { ok: true, issues: [], manifestDigest: 'a'.repeat(64) },
        linuxValidation: { ok: true, issues: [], manifestDigest: 'a'.repeat(64) },
      }),
      submitPublicationRequest,
      getCapabilityStatus: vi.fn().mockResolvedValue(null),
    }

    render(
      <CloudReleaseReviewForm
        candidates={[EMPLOYEE_CANDIDATE]}
        capabilities={CAPABILITIES}
        orgStatus={MEMBER_ORG_STATUS}
        actions={actions}
        t={tEn}
      />,
    )

    // Scan workspace, then select BOTH guidelines.md and private-donors.md in the scanned file list.
    fireEvent.change(screen.getByTestId('review-workspace-input'), { target: { value: '/tmp/ws-b' } })
    fireEvent.click(screen.getByTestId('review-scan-files-btn'))
    await waitFor(() => {
      expect(screen.getByText('guidelines.md')).toBeTruthy()
      expect(screen.getByText('private-donors.md')).toBeTruthy()
    })
    fireEvent.click(screen.getByText('guidelines.md'))
    fireEvent.click(screen.getByText('private-donors.md'))
    await waitFor(() => {
      expect(screen.getByTestId('review-group-readable-toggle')).toBeTruthy()
    })

    // Enable group-readable files, then UNCHECK private-donors.md so ONLY guidelines.md is group-readable!
    fireEvent.click(screen.getByTestId('review-group-readable-toggle'))
    await waitFor(() => {
      expect(screen.getByTestId('review-group-readable-file-private-donors.md')).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId('review-group-readable-file-private-donors.md'))

    // Enable Phase B project material + deliverable tools.
    fireEvent.click(screen.getByTestId('review-project-material-tools-toggle'))

    fireEvent.click(screen.getByTestId('review-submit-request-btn'))
    await waitFor(() => {
      expect(submitPublicationRequest).toHaveBeenCalledTimes(1)
    })
    const submittedArg = submitPublicationRequest.mock.calls[0]?.[0] as Record<string, unknown>
    expect(submittedArg.enableProjectMaterialTools).toBe(true)
    expect(submittedArg.groupReadablePaths).toEqual(['guidelines.md'])
  })

  it('CloudTasksArtifactsSection imports artifacts, starts usable local continuations surviving unmount/remount, suppresses success on continuation failure, and requests group publication', async () => {
    const firstArt = SAMPLE_TASK.artifacts[0]
    if (!firstArt) throw new Error('expected sample artifact')
    const continuationId = '44444444-4444-4444-8444-444444444444'
    const persistedStore: CloudContinuationRecordClient[] = []
    const importedRecord: CloudContinuationRecordClient = {
      schemaVersion: 1,
      continuationId,
      tenantId: 'tenant-b',
      projectCode: 'proj-b',
      taskId: SAMPLE_TASK.taskId,
      revisionId: 'rev-b-1',
      generation: 1,
      snapshotVersion: 'v1',
      artifactId: firstArt.artifactId,
      version: 1,
      versionLabel: 'v1',
      kind: 'report',
      title: firstArt.title,
      fileName: 'river-report.md',
      mimeType: 'text/markdown',
      bytes: 1024,
      sha256: firstArt.sha256,
      sourceRefs: ['guidelines.md'],
      importedPath: '/tmp/local-project/river-report.md',
      importedAt: '2026-12-14T10:05:00.000Z',
      localWorkspaceId: null,
      localSessionId: null,
      localSessionTitle: null,
      localLinkedAt: null,
      importedFileAvailable: true,
      localSessionAvailable: false,
    }
    const linkedRecord: CloudContinuationRecordClient = {
      ...importedRecord,
      localWorkspaceId: 'ws-local-project',
      localSessionId: 'session-local-cont-1',
      localSessionTitle: `${firstArt.title} (v1) · ${SAMPLE_TASK.taskId}`,
      localLinkedAt: '2026-12-14T10:05:01.000Z',
      localSessionAvailable: true,
    }

    // 1. Fail-closed check: if startLocalContinuation fails, NO visible success card or notice appears!
    const failActions: CloudTasksArtifactsActions = {
      pickDirectory: vi.fn().mockResolvedValue('/tmp/local-project'),
      listTasks: vi.fn().mockResolvedValue([SAMPLE_TASK]),
      getTask: vi.fn().mockResolvedValue(SAMPLE_TASK),
      listArtifacts: vi.fn().mockResolvedValue(SAMPLE_TASK.artifacts),
      importArtifact: vi.fn().mockResolvedValue(importedRecord),
      listContinuations: vi.fn().mockImplementation(async () => [...persistedStore]),
      startLocalContinuation: vi.fn().mockRejectedValue(new Error('Workspace unavailable')),
      requestProjectPublication: vi.fn().mockResolvedValue({ record: SAMPLE_PUBLICATION, idempotentReplay: false }),
    }
    const firstRender = render(
      <CloudTasksArtifactsSection orgStatus={MEMBER_ORG_STATUS} actions={failActions} t={tZh} />,
    )
    await waitFor(() => {
      expect(screen.getByTestId(`cloud-artifact-import-${firstArt.artifactId}`)).toBeTruthy()
    })
    fireEvent.change(screen.getByTestId('cloud-tasks-target-dir'), { target: { value: '/tmp/local-project' } })
    fireEvent.click(screen.getByTestId(`cloud-artifact-import-${firstArt.artifactId}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-tasks-error').textContent).toContain('Workspace unavailable')
    })
    expect(screen.queryByTestId('cloud-tasks-notice')).toBeNull()
    expect(screen.queryByTestId('cloud-tasks-continuation-card')).toBeNull()
    firstRender.unmount()

    // 2. Normal usable flow: importArtifact + startLocalContinuation succeeds -> shows continuation card and persists across remount.
    const importArtifact = vi.fn().mockImplementation(async () => {
      persistedStore.splice(0, persistedStore.length, importedRecord)
      return importedRecord
    })
    const startLocalContinuation = vi.fn().mockImplementation(async () => {
      persistedStore.splice(0, persistedStore.length, linkedRecord)
      return linkedRecord
    })
    const requestProjectPublication = vi.fn().mockResolvedValue({ record: SAMPLE_PUBLICATION, idempotentReplay: false })
    const onPublicationRequested = vi.fn()
    const actions: CloudTasksArtifactsActions = {
      pickDirectory: vi.fn().mockResolvedValue('/tmp/local-project'),
      listTasks: vi.fn().mockResolvedValue([SAMPLE_TASK]),
      getTask: vi.fn().mockResolvedValue(SAMPLE_TASK),
      listArtifacts: vi.fn().mockResolvedValue(SAMPLE_TASK.artifacts),
      importArtifact,
      listContinuations: vi.fn().mockImplementation(async () => [...persistedStore]),
      startLocalContinuation,
      requestProjectPublication,
    }

    const secondRender = render(
      <CloudTasksArtifactsSection
        orgStatus={MEMBER_ORG_STATUS}
        actions={actions}
        onPublicationRequested={onPublicationRequested}
        t={tZh}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId(`cloud-task-card-${SAMPLE_TASK.taskId}`)).toBeTruthy()
      expect(screen.getByText(/river-report\.md/)).toBeTruthy()
      expect(screen.getByText(/field-notes\.pdf/)).toBeTruthy()
    })

    fireEvent.change(screen.getByTestId('cloud-tasks-target-dir'), { target: { value: '/tmp/local-project' } })
    fireEvent.click(screen.getByTestId(`cloud-artifact-import-${firstArt.artifactId}`))
    await waitFor(() => {
      expect(importArtifact).toHaveBeenCalledWith(expect.objectContaining({
        taskId: 'task-ui-1',
        artifactId: firstArt.artifactId,
        version: 1,
        expectedSha256: firstArt.sha256,
        targetDirectory: '/tmp/local-project',
      }))
      expect(startLocalContinuation).toHaveBeenCalledWith(continuationId)
      expect(screen.getByTestId('cloud-tasks-continuation-card').textContent).toContain('session-local-cont-1')
      expect(screen.getByTestId(`cloud-continuation-row-${continuationId}`)).toBeTruthy()
    })

    // Enter destination bound group chat ID and request artifact publication!
    fireEvent.change(screen.getByTestId('cloud-tasks-pub-dest-chat'), { target: { value: 'oc_group_b' } })
    fireEvent.click(screen.getByTestId(`cloud-artifact-publish-${firstArt.artifactId}`))
    await waitFor(() => {
      expect(requestProjectPublication).toHaveBeenCalledWith(expect.objectContaining({
        taskId: 'task-ui-1',
        destinationChatId: 'oc_group_b',
        payloadKind: 'artifact_version',
        artifactId: firstArt.artifactId,
        artifactVersion: 1,
      }))
      expect(onPublicationRequested).toHaveBeenCalledWith(SAMPLE_PUBLICATION)
    })

    // Simulate unmount (closing Settings / reload) and remount: durable continuation survives and can be reopened!
    secondRender.unmount()
    render(<CloudTasksArtifactsSection orgStatus={MEMBER_ORG_STATUS} actions={actions} t={tZh} />)
    await waitFor(() => {
      expect(screen.getByTestId(`cloud-continuation-row-${continuationId}`).textContent).toContain('session-local-cont-1')
    })
    fireEvent.click(screen.getByTestId(`cloud-continuation-open-${continuationId}`))
    await waitFor(() => {
      expect(startLocalContinuation).toHaveBeenCalledTimes(2)
    })
  })

  it('CloudProjectPublicationInboxSection routes non-host manager approval exclusively through broker.confirmProjectPublication with signed actionProof (zero deviceToken, never privilegedRequest)', async () => {
    const privilegedRequest = vi.fn().mockRejectedValue(new Error('Host admin broker must NEVER be used for project publications'))
    const confirmProjectPublication = vi.fn().mockResolvedValue({
      statusCode: 200,
      body: JSON.stringify({ record: { ...SAMPLE_PUBLICATION, state: 'approved_queued' } }),
    })
    const actionProof = {
      challengeId: '55555555-5555-4555-8555-555555555555',
      deviceId: '66666666-6666-4666-8666-666666666666',
      signatureBase64: 'AAAA',
      expiresAt: '2026-12-14T10:12:00.000Z',
    }
    const brokerCtx: CloudProjectPublicationBrokerContext = {
      record: SAMPLE_PUBLICATION,
      organizationName: 'Octopus Phase B NGO',
      endpointUrl: MEMBER_ORG_STATUS.endpointUrl!,
      caCertPem: MEMBER_ORG_STATUS.caCertPem,
      serverCertSha256: MEMBER_ORG_STATUS.serverCertSha256,
      actionProof,
    }
    const prepareBroker = vi.fn().mockResolvedValue(brokerCtx)
    const dispatchPublication = vi.fn().mockResolvedValue({
      record: { ...SAMPLE_PUBLICATION, state: 'sent', platformMessageId: 'om_sent_1' },
    })
    const actions: CloudProjectPublicationInboxActions = {
      listPublications: vi.fn().mockResolvedValue([SAMPLE_PUBLICATION]),
      getPublication: vi.fn().mockResolvedValue(SAMPLE_PUBLICATION),
      prepareBroker,
      dispatchPublication,
    }
    const broker = makeMockBroker({ privilegedRequest, confirmProjectPublication })

    render(
      <CloudProjectPublicationInboxSection
        orgStatus={MEMBER_ORG_STATUS}
        isolation={{ isolated: true, hasActiveSession: false, session: null, brokerAvailable: true, nativeConfirmationAvailable: true }}
        broker={broker}
        actions={actions}
        t={tEn}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId(`cloud-project-pub-approve-dispatch-${SAMPLE_PUBLICATION.publicationId}`)).toBeTruthy()
    })

    // Note: hasActiveSession is FALSE (Bob is NOT a host admin!), yet approval succeeds via confirmProjectPublication with actionProof!
    fireEvent.click(screen.getByTestId(`cloud-project-pub-approve-dispatch-${SAMPLE_PUBLICATION.publicationId}`))
    await waitFor(() => {
      expect(prepareBroker).toHaveBeenCalledWith({
        publicationId: SAMPLE_PUBLICATION.publicationId,
        action: 'approve',
      })
      expect(confirmProjectPublication).toHaveBeenCalledTimes(1)
      expect(dispatchPublication).toHaveBeenCalledWith(SAMPLE_PUBLICATION.publicationId)
    })
    expect(privilegedRequest).not.toHaveBeenCalled()
    const callArg = confirmProjectPublication.mock.calls[0]?.[0] as Record<string, unknown>
    expect('deviceToken' in callArg).toBe(false)
    expect(JSON.stringify(callArg)).not.toContain('dsh-dev.')
    expect(callArg.actionProof).toEqual(actionProof)
    expect(callArg.path).toBe('/v1/org/project-publications/decide')
    expect(callArg.body).toMatchObject({
      publicationId: SAMPLE_PUBLICATION.publicationId,
      decision: 'approve',
      expectedTaskId: SAMPLE_PUBLICATION.taskId,
      expectedRevisionId: SAMPLE_PUBLICATION.revisionId,
      expectedDestinationChatId: SAMPLE_PUBLICATION.destinationChatId,
      expectedBindingDigest: SAMPLE_PUBLICATION.bindingDigest,
      expectedArtifactId: SAMPLE_PUBLICATION.artifactId,
      expectedArtifactVersion: 1,
      expectedArtifactSha256: SAMPLE_PUBLICATION.artifactSha256,
      actionProof: {
        challengeId: actionProof.challengeId,
        deviceId: actionProof.deviceId,
        signatureBase64: actionProof.signatureBase64,
      },
    })
  })

  it('CloudProjectPublicationInboxSection separates approval_suspended from approved suspended records', async () => {
    const preApprovalSuspended: CloudProjectPublicationRecordClient = {
      ...SAMPLE_PUBLICATION,
      publicationId: '77777777-7777-4777-8777-777777777777',
      state: 'approval_suspended',
      decidedAt: null,
      decidedByMemberId: null,
      decidedByPersonKey: null,
      decisionSurface: null,
      approval: null,
      denialCode: 'AUDIENCE_UNRESOLVED',
      lastError: 'membership coverage is unresolved',
      viewerRole: 'manager',
    }
    const postApprovalSuspended: CloudProjectPublicationRecordClient = {
      ...SAMPLE_PUBLICATION,
      publicationId: '88888888-8888-4888-8888-888888888888',
      state: 'suspended',
      decidedAt: '2026-12-14T10:02:00.000Z',
      decidedByMemberId: 'bob-manager',
      decidedByPersonKey: 'feishu:cli_b:org_b:open_id:ou_bob',
      decisionSurface: 'desktop_broker',
      approval: {
        decision: 'approve',
        bindingDigest: SAMPLE_PUBLICATION.bindingDigest,
        taskId: SAMPLE_PUBLICATION.taskId,
        revisionId: SAMPLE_PUBLICATION.revisionId,
        destinationChatId: SAMPLE_PUBLICATION.destinationChatId,
        destinationRouteId: SAMPLE_PUBLICATION.destinationRouteId,
        payloadKind: SAMPLE_PUBLICATION.payloadKind,
        summarySha256: SAMPLE_PUBLICATION.summarySha256,
        artifactId: SAMPLE_PUBLICATION.artifactId,
        artifactVersion: SAMPLE_PUBLICATION.artifactVersion,
        artifactSha256: SAMPLE_PUBLICATION.artifactSha256,
        approvedByMemberId: 'bob-manager',
        approvedByPersonKey: 'feishu:cli_b:org_b:open_id:ou_bob',
        surface: 'desktop_broker',
        approvedAt: '2026-12-14T10:02:00.000Z',
        approvedAudienceMemberKeys: ['feishu:cli_b:org_b:open_id:ou_alice', 'feishu:cli_b:org_b:open_id:ou_bob'],
        approvedAudienceDigest: 'a'.repeat(64),
      },
      denialCode: 'AUDIENCE_CHANGED',
      lastError: 'Live group membership changed since manager approval (1 removed); dispatch suspended',
      viewerRole: 'manager',
    }
    const pendingCounts: number[] = []
    const actions: CloudProjectPublicationInboxActions = {
      listPublications: vi.fn().mockResolvedValue([preApprovalSuspended, postApprovalSuspended]),
      getPublication: vi.fn().mockResolvedValue(preApprovalSuspended),
      prepareBroker: vi.fn(),
      dispatchPublication: vi.fn(),
    }

    render(
      <CloudProjectPublicationInboxSection
        orgStatus={MEMBER_ORG_STATUS}
        isolation={{ isolated: true, hasActiveSession: false, session: null, brokerAvailable: true, nativeConfirmationAvailable: true }}
        broker={makeMockBroker()}
        actions={actions}
        onPendingCountChange={count => pendingCounts.push(count)}
        t={tEn}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId(`cloud-project-pub-approve-dispatch-${preApprovalSuspended.publicationId}`)).toBeTruthy()
      expect(screen.getByTestId(`cloud-project-pub-dispatch-${postApprovalSuspended.publicationId}`)).toBeTruthy()
    })
    expect(screen.queryByTestId(`cloud-project-pub-dispatch-${preApprovalSuspended.publicationId}`)).toBeNull()
    expect(screen.queryByTestId(`cloud-project-pub-approve-dispatch-${postApprovalSuspended.publicationId}`)).toBeNull()
    expect(pendingCounts.at(-1)).toBe(1)
  })

  it('CloudProjectPublicationInboxSection refreshes to approval_suspended and displays actionable server message on non-200 decide, with filter, fallback, and recovery controls', async () => {
    const pubId = SAMPLE_PUBLICATION.publicationId
    const pendingRec: CloudProjectPublicationRecordClient = {
      ...SAMPLE_PUBLICATION,
      state: 'pending_approval',
      decidedAt: null,
      decidedByMemberId: null,
      decidedByPersonKey: null,
      decisionSurface: null,
      approval: null,
      denialCode: null,
      lastError: null,
      viewerRole: 'manager',
    }
    const suspendedRec: CloudProjectPublicationRecordClient = {
      ...pendingRec,
      state: 'approval_suspended',
      denialCode: 'AUDIENCE_UNRESOLVED',
      lastError: 'membership coverage is unresolved',
    }
    const sentRec: CloudProjectPublicationRecordClient = {
      ...pendingRec,
      state: 'sent',
      decidedAt: '2026-12-14T10:05:00.000Z',
      decidedByMemberId: 'bob-manager',
      decidedByPersonKey: 'feishu:cli_b:org_b:open_id:ou_bob',
      decisionSurface: 'desktop_broker',
      platformMessageId: 'om_sent_recovered_1',
    }

    let currentRecord: CloudProjectPublicationRecordClient = pendingRec
    const listPublications = vi.fn().mockImplementation(async (filter?: { readonly state?: string | undefined }) => {
      if (filter?.state && filter.state !== currentRecord.state) return []
      return [currentRecord]
    })
    const actionProof = {
      challengeId: '55555555-5555-4555-8555-555555555555',
      deviceId: '66666666-6666-4666-8666-666666666666',
      signatureBase64: 'AAAA',
      expiresAt: '2026-12-14T10:12:00.000Z',
    }
    const prepareBroker = vi.fn().mockImplementation(async () => ({
      record: currentRecord,
      organizationName: 'Octopus Phase B NGO',
      endpointUrl: MEMBER_ORG_STATUS.endpointUrl!,
      caCertPem: MEMBER_ORG_STATUS.caCertPem,
      serverCertSha256: MEMBER_ORG_STATUS.serverCertSha256,
      actionProof,
    }))
    const dispatchPublication = vi.fn().mockImplementation(async () => {
      currentRecord = sentRec
      return { record: sentRec }
    })
    const confirmProjectPublication = vi.fn()
      // 1. Live server 403 AUDIENCE_UNRESOLVED with `{ code, message, record }` (exact ResidentAdminTlsServer payload).
      .mockImplementationOnce(async () => {
        currentRecord = suspendedRec
        return {
          statusCode: 403,
          body: {
            code: 'AUDIENCE_UNRESOLVED',
            message: 'membership coverage is unresolved',
            record: suspendedRec,
          },
        }
      })
      // 2. Blank server message falls back to localized cloudActionError while keeping code + HTTP status.
      .mockResolvedValueOnce({
        statusCode: 500,
        body: { code: 'INTERNAL_FAILURE', message: '   ' },
      })
      // 3. Unstructured plain text falls back to localized cloudActionError + HTTP status.
      .mockResolvedValueOnce({
        statusCode: 502,
        body: 'upstream gateway error',
      })
      // 4. Subsequent approval succeeds once audience recovers.
      .mockImplementationOnce(async () => ({
        statusCode: 200,
        body: { record: { ...sentRec, state: 'approved_queued' } },
      }))

    const actions: CloudProjectPublicationInboxActions = {
      listPublications,
      getPublication: vi.fn().mockImplementation(async () => currentRecord),
      prepareBroker,
      dispatchPublication,
    }
    const broker = makeMockBroker({ confirmProjectPublication })

    render(
      <CloudProjectPublicationInboxSection
        orgStatus={MEMBER_ORG_STATUS}
        isolation={{ isolated: true, hasActiveSession: false, session: null, brokerAvailable: true, nativeConfirmationAvailable: true }}
        broker={broker}
        actions={actions}
        t={tEn}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId(`cloud-project-pub-card-${pubId}`).textContent).toContain(en.cloudProjPubStatePending)
    })

    // 1. Failed approval transitions card immediately to approval_suspended and displays server message.
    fireEvent.click(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pubId}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-error').textContent).toBe(
        'AUDIENCE_UNRESOLVED: membership coverage is unresolved (HTTP 403)',
      )
      expect(screen.getByTestId(`cloud-project-pub-card-${pubId}`).textContent).toContain(en.cloudProjPubStateApprovalSuspended)
      expect(screen.getByTestId(`cloud-project-pub-card-${pubId}`).textContent).toContain(
        'AUDIENCE_UNRESOLVED: membership coverage is unresolved',
      )
    })
    expect(dispatchPublication).not.toHaveBeenCalled()
    expect(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pubId}`)).toBeTruthy()
    expect(screen.queryByTestId(`cloud-project-pub-dispatch-${pubId}`)).toBeNull()

    // 2. Selecting approval_suspended in the filter dropdown requests `{ state: 'approval_suspended' }` and shows the card;
    //    switching back to All sends `undefined`.
    fireEvent.change(screen.getByTestId('cloud-project-pub-filter'), { target: { value: 'approval_suspended' } })
    await waitFor(() => {
      expect(listPublications).toHaveBeenLastCalledWith({ state: 'approval_suspended' })
      expect(screen.getByTestId(`cloud-project-pub-card-${pubId}`).textContent).toContain(en.cloudProjPubStateApprovalSuspended)
    })
    fireEvent.change(screen.getByTestId('cloud-project-pub-filter'), { target: { value: '' } })
    await waitFor(() => {
      expect(listPublications).toHaveBeenLastCalledWith(undefined)
    })

    // 3. Blank server message and non-JSON body both preserve localized fallback copy.
    fireEvent.click(screen.getByTestId(`cloud-project-pub-approve-only-${pubId}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-error').textContent).toBe(
        `INTERNAL_FAILURE: ${en.cloudActionError} (HTTP 500)`,
      )
    })
    fireEvent.click(screen.getByTestId(`cloud-project-pub-reject-${pubId}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-error').textContent).toBe(`${en.cloudActionError} (HTTP 502)`)
    })

    // 4. Ordinary success control clears error, dispatches, and refreshes card to Sent.
    fireEvent.click(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pubId}`))
    await waitFor(() => {
      expect(dispatchPublication).toHaveBeenCalledWith(pubId)
      expect(screen.queryByTestId('cloud-project-pub-error')).toBeNull()
      expect(screen.getByTestId(`cloud-project-pub-card-${pubId}`).textContent).toContain(en.cloudProjPubStateSent)
    })
  })

  it('CloudProjectPublicationInboxSection refreshes on prepareBroker server rejections, preserves primary error when reload fails, and skips redundant reload on local cancellation/config errors', async () => {
    const pubId = SAMPLE_PUBLICATION.publicationId
    const pendingRec: CloudProjectPublicationRecordClient = {
      ...SAMPLE_PUBLICATION,
      state: 'pending_approval',
      decidedAt: null,
      decidedByMemberId: null,
      decidedByPersonKey: null,
      decisionSurface: null,
      approval: null,
      denialCode: null,
      lastError: null,
      viewerRole: 'manager',
    }
    const expiredRec: CloudProjectPublicationRecordClient = {
      ...pendingRec,
      state: 'expired',
      denialCode: 'PUBLICATION_EXPIRED',
      lastError: 'Publication approval request expired before confirmation',
    }
    const uncertainRec: CloudProjectPublicationRecordClient = {
      ...pendingRec,
      state: 'uncertain',
      decidedAt: '2026-12-14T10:02:00.000Z',
      decidedByMemberId: 'bob-manager',
      decidedByPersonKey: 'feishu:cli_b:org_b:open_id:ou_bob',
      decisionSurface: 'desktop_broker',
    }
    const suppressedRec: CloudProjectPublicationRecordClient = {
      ...uncertainRec,
      state: 'suppressed',
    }

    let currentRecord: CloudProjectPublicationRecordClient = pendingRec
    let failNextList = false
    const listPublications = vi.fn().mockImplementation(async (filter?: { readonly state?: string | undefined }) => {
      if (failNextList) {
        failNextList = false
        throw new Error('Transient list fetch outage')
      }
      if (filter?.state && filter.state !== currentRecord.state) return []
      return [currentRecord]
    })
    const actionProof = {
      challengeId: '55555555-5555-4555-8555-555555555555',
      deviceId: '66666666-6666-4666-8666-666666666666',
      signatureBase64: 'AAAA',
      expiresAt: '2026-12-14T10:12:00.000Z',
    }
    const prepareBroker = vi.fn()
      // 1. User cancellation test: prepare succeeds, then broker throws PROJECT_PUBLICATION_CONFIRMATION_CANCELLED.
      .mockResolvedValueOnce({
        record: pendingRec,
        organizationName: 'Octopus Phase B NGO',
        endpointUrl: MEMBER_ORG_STATUS.endpointUrl!,
        caCertPem: MEMBER_ORG_STATUS.caCertPem,
        serverCertSha256: MEMBER_ORG_STATUS.serverCertSha256,
        actionProof,
      })
      // 2. Local config error (desktopIm/cloud-not-configured) skips redundant reload.
      .mockRejectedValueOnce(new RemoteError('desktopIm/cloud-not-configured', 'Pinned Linux TLS trust anchor is required', {}))
      // 3. Transport error (statusCode 0) skips redundant reload.
      .mockRejectedValueOnce(new RemoteError('desktopIm/cloud-admin-rejected', 'connect ECONNREFUSED', {
        code: 'TRANSPORT_ERROR',
        statusCode: 0,
      }))
      // 4. Primary error preserved even when follow-up reload fails.
      .mockImplementationOnce(async () => {
        failNextList = true
        throw new RemoteError('desktopIm/cloud-admin-rejected', 'PUBLICATION_EXPIRED: Publication approval request has expired', {
          code: 'PUBLICATION_EXPIRED',
          statusCode: 409,
        })
      })
      // 5. Server expiry on prepareBroker reloads inbox -> card updates from Pending to Expired.
      .mockImplementationOnce(async () => {
        currentRecord = expiredRec
        throw new RemoteError('desktopIm/cloud-admin-rejected', 'PUBLICATION_EXPIRED: Publication approval request has expired', {
          code: 'PUBLICATION_EXPIRED',
          statusCode: 409,
        })
      })
      // 6. Concurrent reconciliation on prepareBroker under 'uncertain' filter removes stale card cleanly.
      .mockImplementationOnce(async () => {
        currentRecord = suppressedRec
        throw new RemoteError(
          'desktopIm/cloud-admin-rejected',
          'INVALID_STATE_TRANSITION: Only \'uncertain\' publications can be reconciled; got \'suppressed\'',
          { code: 'INVALID_STATE_TRANSITION', statusCode: 409 },
        )
      })

    const confirmProjectPublication = vi.fn().mockRejectedValueOnce(
      'PROJECT_PUBLICATION_CONFIRMATION_CANCELLED: designated manager cancelled the native confirmation prompt',
    )
    const dispatchPublication = vi.fn()
    const pendingCounts: number[] = []
    const actions: CloudProjectPublicationInboxActions = {
      listPublications,
      getPublication: vi.fn().mockImplementation(async () => currentRecord),
      prepareBroker,
      dispatchPublication,
    }

    render(
      <CloudProjectPublicationInboxSection
        orgStatus={MEMBER_ORG_STATUS}
        isolation={{ isolated: true, hasActiveSession: false, session: null, brokerAvailable: true, nativeConfirmationAvailable: true }}
        broker={makeMockBroker({ confirmProjectPublication })}
        actions={actions}
        onPendingCountChange={count => pendingCounts.push(count)}
        t={tEn}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pubId}`)).toBeTruthy()
    })
    const callsAfterMount = listPublications.mock.calls.length

    // 1. Native prompt cancellation preserves card and avoids redundant reload.
    fireEvent.click(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pubId}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-error').textContent).toContain('PROJECT_PUBLICATION_CONFIRMATION_CANCELLED')
    })
    expect(listPublications).toHaveBeenCalledTimes(callsAfterMount)
    expect(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pubId}`)).toBeTruthy()

    // 2. Local config error avoids redundant reload.
    fireEvent.click(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pubId}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-error').textContent).toContain('Pinned Linux TLS trust anchor is required')
    })
    expect(listPublications).toHaveBeenCalledTimes(callsAfterMount)

    // 3. Transport failure avoids redundant reload.
    fireEvent.click(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pubId}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-error').textContent).toContain('connect ECONNREFUSED')
    })
    expect(listPublications).toHaveBeenCalledTimes(callsAfterMount)

    // 4. Server rejection on prepareBroker attempts reload and preserves original primary error if reload throws.
    fireEvent.click(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pubId}`))
    await waitFor(() => {
      expect(listPublications).toHaveBeenCalledTimes(callsAfterMount + 1)
      expect(screen.getByTestId('cloud-project-pub-error').textContent).toBe(
        'PUBLICATION_EXPIRED: Publication approval request has expired',
      )
    })

    // 5. Server expiry on prepareBroker reloads inbox -> card transitions to Expired with no action buttons.
    fireEvent.click(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pubId}`))
    await waitFor(() => {
      expect(screen.getByTestId(`cloud-project-pub-card-${pubId}`).textContent).toContain(en.cloudProjPubStateExpired)
      expect(screen.queryByTestId(`cloud-project-pub-approve-dispatch-${pubId}`)).toBeNull()
      expect(screen.queryByTestId(`cloud-project-pub-dispatch-${pubId}`)).toBeNull()
    })
    expect(pendingCounts.at(-1)).toBe(0)
    expect(dispatchPublication).not.toHaveBeenCalled()

    // 6. Filtered 'uncertain' view: concurrent settlement before challenge reloads filtered list and clears stale card.
    currentRecord = uncertainRec
    fireEvent.change(screen.getByTestId('cloud-project-pub-filter'), { target: { value: 'uncertain' } })
    await waitFor(() => {
      expect(screen.getByTestId(`cloud-project-pub-reconcile-retry-${pubId}`)).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId(`cloud-project-pub-reconcile-retry-${pubId}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-error').textContent).toContain('INVALID_STATE_TRANSITION')
      expect(screen.getByTestId('cloud-project-pub-empty')).toBeTruthy()
      expect(screen.queryByTestId(`cloud-project-pub-reconcile-retry-${pubId}`)).toBeNull()
    })
    expect(pendingCounts.at(-1)).toBe(0)
    expect(confirmProjectPublication).toHaveBeenCalledTimes(1)
  })

  it('preserves Tauri string broker diagnostics, stage-aware timeout reload boundaries, and org-wide pending badge across filters', async () => {
    const pendingPub: CloudProjectPublicationRecordClient = {
      ...SAMPLE_PUBLICATION,
      publicationId: 'pub-b123-pending',
      state: 'pending_approval',
      viewerRole: 'manager',
    }
    const approvedPub: CloudProjectPublicationRecordClient = {
      ...SAMPLE_PUBLICATION,
      publicationId: 'pub-b123-approved',
      state: 'approved_queued',
      decidedAt: '2026-12-14T10:02:00.000Z',
      decidedByPersonKey: 'feishu:cli_desk_b:org_desk_b:open_id:ou_bob_mgr',
      approval: {
        decision: 'approve',
        decidedAt: '2026-12-14T10:02:00.000Z',
        decidedByPersonKey: 'feishu:cli_desk_b:org_desk_b:open_id:ou_bob_mgr',
        decidedByMemberId: 'bob-manager',
        decidedByDeviceId: '66666666-6666-4666-8666-666666666666',
        channel: 'desktop_native',
        reason: null,
        approvedTaskId: SAMPLE_PUBLICATION.taskId,
        approvedRevisionId: SAMPLE_PUBLICATION.revisionId,
        approvedDestinationChatId: SAMPLE_PUBLICATION.destinationChatId,
        approvedBindingDigest: SAMPLE_PUBLICATION.bindingDigest,
        approvedAudience: ['feishu:cli_desk_b:org_desk_b:open_id:ou_alice'],
        approvedAudienceSha256: 'c'.repeat(64),
        approvedPayloadKind: 'text_summary',
        approvedSummarySha256: SAMPLE_PUBLICATION.summarySha256,
        approvedArtifactId: null,
        approvedArtifactVersion: null,
        approvedArtifactSha256: null,
      },
      viewerRole: 'manager',
    }
    const sentPub: CloudProjectPublicationRecordClient = {
      ...SAMPLE_PUBLICATION,
      publicationId: 'pub-b123-sent',
      state: 'sent',
      platformMessageId: 'om_sent_b123',
      viewerRole: 'manager',
    }
    const uncertainPub: CloudProjectPublicationRecordClient = {
      ...SAMPLE_PUBLICATION,
      publicationId: 'pub-b123-uncertain',
      state: 'uncertain',
      viewerRole: 'manager',
    }

    let serverRecords: readonly CloudProjectPublicationRecordClient[] = [pendingPub, approvedPub, sentPub, uncertainPub]
    const listPublications = vi.fn().mockImplementation(async (filter?: { readonly state?: string | undefined }) => {
      if (filter?.state) return serverRecords.filter(r => r.state === filter.state)
      return serverRecords
    })
    const actionProof = {
      challengeId: '55555555-5555-4555-8555-555555555555',
      deviceId: '66666666-6666-4666-8666-666666666666',
      signatureBase64: 'AAAA',
      expiresAt: '2026-12-14T10:12:00.000Z',
    }
    const prepareBroker = vi.fn()
      // 1. DesktopImActionError('timeout') on prepareBroker -> pre-mutation, skips reload.
      .mockRejectedValueOnce(new DesktopImActionError('timeout'))
      // 2. Blank string broker rejection -> fallback copy AND reloads (unclassifiable).
      .mockResolvedValueOnce({
        record: pendingPub,
        organizationName: 'Octopus Phase B NGO',
        endpointUrl: MEMBER_ORG_STATUS.endpointUrl!,
        caCertPem: MEMBER_ORG_STATUS.caCertPem,
        serverCertSha256: MEMBER_ORG_STATUS.serverCertSha256,
        actionProof,
      })
      // 3. Reconcile TLS_TIMEOUT bare string -> preserves string AND reloads!
      .mockResolvedValueOnce({
        record: uncertainPub,
        organizationName: 'Octopus Phase B NGO',
        endpointUrl: MEMBER_ORG_STATUS.endpointUrl!,
        caCertPem: MEMBER_ORG_STATUS.caCertPem,
        serverCertSha256: MEMBER_ORG_STATUS.serverCertSha256,
        actionProof,
      })
    const confirmProjectPublication = vi.fn()
      .mockRejectedValueOnce('   ')
      .mockImplementationOnce(async () => {
        serverRecords = [pendingPub, approvedPub, sentPub, { ...uncertainPub, state: 'suppressed' }]
        return new Promise<never>((_resolve, reject) => {
          // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Tauri 2 IPC rejects with a bare Rust String.
          reject('TLS_TIMEOUT: request timed out')
        })
      })
    const dispatchPublication = vi.fn().mockImplementationOnce(async () => {
      serverRecords = [pendingPub, { ...approvedPub, state: 'sent', platformMessageId: 'om_late_1' }, sentPub, uncertainPub]
      throw new DesktopImActionError('timeout')
    })

    const pendingCounts: number[] = []
    const actions: CloudProjectPublicationInboxActions = {
      listPublications,
      getPublication: vi.fn().mockResolvedValue(pendingPub),
      prepareBroker,
      dispatchPublication,
    }

    render(
      <CloudProjectPublicationInboxSection
        orgStatus={MEMBER_ORG_STATUS}
        isolation={{ isolated: true, hasActiveSession: false, session: null, brokerAvailable: true, nativeConfirmationAvailable: true }}
        broker={makeMockBroker({ confirmProjectPublication })}
        actions={actions}
        onPendingCountChange={count => pendingCounts.push(count)}
        t={tEn}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pendingPub.publicationId}`)).toBeTruthy()
      expect(pendingCounts.at(-1)).toBe(2)
    })

    // 1. Pre-mutation DesktopImActionError('timeout') on prepareBroker skips redundant reload.
    const callsAfterMount = listPublications.mock.calls.length
    fireEvent.click(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pendingPub.publicationId}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-error').textContent).toBe('Desktop IM operation failed')
    })
    expect(listPublications).toHaveBeenCalledTimes(callsAfterMount)

    // 2. Blank Tauri string rejection uses localized fallback AND reloads inbox (unclassifiable).
    fireEvent.click(screen.getByTestId(`cloud-project-pub-approve-dispatch-${pendingPub.publicationId}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-error').textContent).toBe(en.cloudActionError)
      expect(listPublications).toHaveBeenCalledTimes(callsAfterMount + 1)
    })

    // 3. Mutation-stage DesktopImActionError('timeout') on dispatchExisting MUST reload inbox to Sent!
    fireEvent.click(screen.getByTestId(`cloud-project-pub-dispatch-${approvedPub.publicationId}`))
    await waitFor(() => {
      expect(screen.getByTestId(`cloud-project-pub-card-${approvedPub.publicationId}`).textContent).toContain(
        en.cloudProjPubStateSent,
      )
      expect(screen.queryByTestId(`cloud-project-pub-dispatch-${approvedPub.publicationId}`)).toBeNull()
    })

    // 4. Switching filter to 'sent' keeps org-wide pendingCount === 2 (pendingPub + uncertainPub)!
    fireEvent.change(screen.getByTestId('cloud-project-pub-filter'), { target: { value: 'sent' } })
    await waitFor(() => {
      expect(screen.getByTestId(`cloud-project-pub-card-${sentPub.publicationId}`)).toBeTruthy()
      expect(screen.queryByTestId(`cloud-project-pub-card-${pendingPub.publicationId}`)).toBeNull()
      expect(pendingCounts.at(-1)).toBe(2)
    })

    // 5. Post-confirmation TLS_TIMEOUT bare string on reconcile preserves string AND reloads to Suppressed (pendingCount -> 1)!
    fireEvent.change(screen.getByTestId('cloud-project-pub-filter'), { target: { value: '' } })
    await waitFor(() => {
      expect(screen.getByTestId(`cloud-project-pub-reconcile-retry-${uncertainPub.publicationId}`)).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId(`cloud-project-pub-reconcile-retry-${uncertainPub.publicationId}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-error').textContent).toBe('TLS_TIMEOUT: request timed out')
      expect(screen.getByTestId(`cloud-project-pub-card-${uncertainPub.publicationId}`).textContent).toContain(
        en.cloudProjPubStateSuppressed,
      )
      expect(pendingCounts.at(-1)).toBe(1)
    })
  })

  it('CloudProjectPublicationInboxSection renders handoff and renewed disclosure reviews in EN and ZH, routes approvals exclusively through broker.confirmProjectPublication without Feishu dispatch, and displays approval metadata and active disclosure ID', async () => {
    const handoffDigest = 'a'.repeat(64)
    const disclosureDigest = 'b'.repeat(64)
    const handoffPending: CloudProjectPublicationRecordClient = {
      ...SAMPLE_PUBLICATION,
      publicationId: '44444444-4444-4444-8444-444444444444',
      clientRequestId: 'handoff:hnd-ui-1',
      bindingDigest: handoffDigest,
      projectCode: 'proj-alpha',
      employeeId: 'project-handoff',
      taskId: 'handoff:hnd-ui-1',
      deliveryKey: 'handoff:hnd-ui-1',
      revisionId: 'handoff-rev:hnd-ui-1',
      payloadKind: 'text_summary',
      summaryText: 'Redacted quarterly brief for proj-beta',
      summarySha256: handoffDigest,
      artifactId: null,
      artifactVersion: null,
      artifactFileName: null,
      artifactSha256: null,
      artifactBytes: null,
      artifactKind: null,
      sourceRefs: ['materials/brief.md', 'handoff:hnd-ui-1'],
      destinationChatId: 'project:proj-beta',
      destinationRouteId: 'handoff:proj-beta:project_members',
      state: 'pending_approval',
      approval: null,
      viewerRole: 'manager',
    }
    const disclosurePending: CloudProjectPublicationRecordClient = {
      ...SAMPLE_PUBLICATION,
      publicationId: '55555555-5555-4555-8555-555555555555',
      clientRequestId: 'disclosure:rev-appr-ui01',
      bindingDigest: disclosureDigest,
      projectCode: 'proj-alpha',
      employeeId: 'project-disclosure',
      taskId: 'disclosure:rev-appr-ui01',
      deliveryKey: 'disclosure:rev-appr-ui01',
      revisionId: 'disclosure-rev:rev-appr-ui01',
      payloadKind: 'text_summary',
      summaryText: 'Renewed disclosure review (organization_wide) · source: guidelines.md',
      summarySha256: disclosureDigest,
      artifactId: null,
      artifactVersion: null,
      artifactFileName: null,
      artifactSha256: null,
      artifactBytes: null,
      artifactKind: null,
      sourceRefs: ['guidelines.md', 'disclosure:rev-appr-ui01'],
      destinationChatId: 'audience:organization_wide',
      destinationRouteId: 'disclosure:proj-alpha:organization_wide',
      state: 'pending_approval',
      approval: null,
      viewerRole: 'manager',
    }

    let currentRecords: CloudProjectPublicationRecordClient[] = [handoffPending, disclosurePending]
    const dispatchPublication = vi.fn()
    const confirmProjectPublication = vi.fn().mockImplementation(async (args: { readonly body: Record<string, unknown> }) => {
      const pubId = String(args.body.publicationId)
      currentRecords = currentRecords.map((item) => {
        if (item.publicationId !== pubId) return item
        return {
          ...item,
          state: 'sent',
          decidedAt: '2026-12-20T10:00:00.000Z',
          decidedByMemberId: 'carol',
          decidedByPersonKey: 'member:carol',
          decisionSurface: 'desktop_broker',
          sentAt: '2026-12-20T10:00:00.000Z',
          approval: {
            decision: 'approve',
            bindingDigest: item.bindingDigest,
            taskId: item.taskId,
            revisionId: item.revisionId,
            destinationChatId: item.destinationChatId,
            destinationRouteId: item.destinationRouteId,
            payloadKind: item.payloadKind,
            summarySha256: item.summarySha256,
            artifactId: null,
            artifactVersion: null,
            artifactSha256: null,
            approvedByMemberId: 'carol',
            approvedByPersonKey: 'member:carol',
            surface: 'desktop_broker',
            approvedAt: '2026-12-20T10:00:00.000Z',
            approvedAudienceMemberKeys: ['member:dave'],
            approvedAudienceDigest: 'c'.repeat(64),
          },
        }
      })
      return { statusCode: 200, body: { record: currentRecords.find(r => r.publicationId === pubId) } }
    })
    const actions: CloudProjectPublicationInboxActions = {
      listPublications: vi.fn().mockImplementation(async () => currentRecords),
      getPublication: vi.fn().mockImplementation(async (id: string) => currentRecords.find(r => r.publicationId === id)!),
      dispatchPublication,
      prepareBroker: vi.fn().mockImplementation(async (input: { readonly publicationId: string }) => {
        const record = currentRecords.find(r => r.publicationId === input.publicationId)!
        const ctx: CloudProjectPublicationBrokerContext = {
          record,
          organizationName: 'Octopus Phase B NGO',
          endpointUrl: 'https://127.0.0.1:8444',
          caCertPem: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
          serverCertSha256: 'a'.repeat(64),
          actionProof: {
            deviceId: '11111111-1111-4111-8111-111111111111',
            challengeId: '66666666-6666-4666-8666-666666666666',
            signatureBase64: 'c2lnbmF0dXJlLWRlbW8tMTIzNDU2Nzg5MA==',
            expiresAt: '2099-01-01T00:00:00.000Z',
          },
        }
        return ctx
      }),
    }

    // 1. Mount in Chinese locale and approve the handoff via native broker confirmation.
    const { rerender } = render(
      <CloudProjectPublicationInboxSection
        orgStatus={MEMBER_ORG_STATUS}
        isolation={{ isolated: true, hasActiveSession: false, session: null, brokerAvailable: true, nativeConfirmationAvailable: true }}
        broker={makeMockBroker({ confirmProjectPublication })}
        actions={actions}
        t={tZh}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId(`cloud-project-pub-card-${handoffPending.publicationId}`).textContent).toContain(zh.cloudProjPubKindHandoff)
      expect(screen.getByTestId(`cloud-project-pub-card-${disclosurePending.publicationId}`).textContent).toContain(zh.cloudProjPubKindDisclosure)
    })
    expect(screen.queryByTestId(`cloud-project-pub-approve-dispatch-${handoffPending.publicationId}`)).toBeNull()
    expect(screen.getByTestId(`cloud-project-pub-approve-only-${handoffPending.publicationId}`).textContent).toBe(zh.cloudProjPubApproveHandoffBtn)

    fireEvent.click(screen.getByTestId(`cloud-project-pub-approve-only-${handoffPending.publicationId}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-notice').textContent).toBe(zh.cloudProjPubHandoffApprovedNotice)
      expect(screen.getByTestId(`cloud-project-pub-approval-${handoffPending.publicationId}`).textContent).toContain('carol')
      expect(screen.getByTestId(`cloud-project-pub-card-${handoffPending.publicationId}`).textContent).toContain(zh.cloudProjPubStateHandoffDelivered)
    })
    const handoffCall = confirmProjectPublication.mock.calls[0]?.[0] as {
      readonly path?: string
      readonly confirmation?: { readonly audienceScope?: string; readonly destinationChatId?: string }
    } | undefined
    expect(handoffCall?.path).toBe('/v1/org/project-publications/decide')
    expect(handoffCall?.confirmation?.audienceScope).toBe('project_members')
    expect(handoffCall?.confirmation?.destinationChatId).toBe('project:proj-beta')
    expect(dispatchPublication).not.toHaveBeenCalled()

    // 2. Rerender in English locale and approve the renewed disclosure review -> displays active approvalId!
    rerender(
      <CloudProjectPublicationInboxSection
        orgStatus={MEMBER_ORG_STATUS}
        isolation={{ isolated: true, hasActiveSession: false, session: null, brokerAvailable: true, nativeConfirmationAvailable: true }}
        broker={makeMockBroker({ confirmProjectPublication })}
        actions={actions}
        t={tEn}
      />,
    )
    await waitFor(() => {
      const btn = screen.getByTestId<HTMLButtonElement>(`cloud-project-pub-approve-only-${disclosurePending.publicationId}`)
      expect(btn.textContent).toBe(en.cloudProjPubApproveDisclosureBtn)
      expect(btn.disabled).toBe(false)
    })
    fireEvent.click(screen.getByTestId(`cloud-project-pub-approve-only-${disclosurePending.publicationId}`))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-pub-notice').textContent).toBe(en.cloudProjPubDisclosureApprovedNotice)
      expect(screen.getByTestId(`cloud-project-pub-disclosure-id-${disclosurePending.publicationId}`).textContent).toContain('rev-appr-ui01')
      expect(screen.getByTestId(`cloud-project-pub-card-${disclosurePending.publicationId}`).textContent).toContain(en.cloudProjPubStateDisclosureApproved)
    })
    const disclosureCall = confirmProjectPublication.mock.calls[1]?.[0] as {
      readonly path?: string
      readonly confirmation?: { readonly audienceScope?: string; readonly destinationChatId?: string }
    } | undefined
    expect(disclosureCall?.path).toBe('/v1/org/project-publications/decide')
    expect(disclosureCall?.confirmation?.audienceScope).toBe('organization_wide')
    expect(disclosureCall?.confirmation?.destinationChatId).toBe('audience:organization_wide')
    expect(dispatchPublication).not.toHaveBeenCalled()
  })

  it('dispatches dsh:cloud-enrollment-changed when Settings completes enrollment, device revocation, or disconnect', async () => {
    const ctx = new Context()
    await ctx.plugin(SlotRegistry)
    const slots = ctx.get('slots') as SlotRegistry
    const locale = new LocaleRuntime(ctx)
    locale.setLocale('en')
    ctx.provide('locale', locale)
    const rpcCall = vi.fn(async (_route: string, method: string) => {
      if (method === 'desktopIm/enrollResidentAdmin') {
        return {
          ok: true as const,
          value: {
            configured: true,
            enrolled: true,
            endpointUrl: 'https://127.0.0.1:8444',
            tenantId: 'tenant-b',
            tokenId: 'tok-1',
            negotiatedProtocolVersion: 1,
            capabilities: CAPABILITIES,
            localFeishuAppId: null,
            localFeishuEnabled: false,
            localFeishuPairingActive: false,
            transferredApps: {},
          },
        }
      }
      return { ok: true as const, value: MEMBER_ORG_STATUS }
    })
    ctx.provide('connection', { isLoopback: true, rpc: { call: rpcCall } } as never)
    ctx.provide('uiWorkspace', { startSession: vi.fn(), openSession: vi.fn(), pickDirectory: vi.fn(async () => null) } as never)

    slots.register({
      name: 'root',
      children: {
        'settings.section': { kind: 'list', scope: 'root' },
        'shell.overlay': { kind: 'list', scope: 'root' },
      },
    } as never, () => null)
    await ctx.plugin({ inject: ['slots', 'locale', 'connection', 'uiWorkspace'], apply: applyDesktopImClient })
    const entry = slots.entries('settings.section')[0]
    if (entry?.inject === undefined) throw new Error('expected settings.section registration with inject')
    const injected = entry.inject() as { readonly actions: ImSettingsActions }

    let events = 0
    const onChanged = () => { events += 1 }
    window.addEventListener('dsh:cloud-enrollment-changed', onChanged)
    try {
      await injected.actions.cloud.enroll({
        endpointUrl: 'https://127.0.0.1:8444',
        bootstrapToken: 'tok-1',
        caCertPem: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
        serverCertSha256: 'a'.repeat(64),
        deviceName: 'Mac',
      })
      await injected.actions.cloud.org.completeInvite('enr-1')
      await injected.actions.cloud.org.saveFirstAdminDevice({
        endpointUrl: 'https://127.0.0.1:8444',
        caCertPem: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
        serverCertSha256: 'a'.repeat(64),
        tenantId: 'tenant-b',
        organizationName: 'Octopus Phase B NGO',
        memberId: 'bob-manager',
        role: 'admin',
        deviceId: 'dev-1',
        deviceToken: 'dsh-dev.tok',
        deviceSigningPublicKeyPem: '-----BEGIN PUBLIC KEY-----\nTEST\n-----END PUBLIC KEY-----',
        deviceSigningPrivateKeyPem: '-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----',
      })
      await injected.actions.cloud.org.revokeOwnDevice('done')
      await injected.actions.cloud.org.disconnectOrg()
      expect(events).toBe(5)
    } finally {
      window.removeEventListener('dsh:cloud-enrollment-changed', onChanged)
      await ctx.fiber.dispose()
    }
  })
})

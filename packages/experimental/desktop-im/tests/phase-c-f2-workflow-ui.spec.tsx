// @vitest-environment jsdom
/**
 * Client-side Phase C Finding F2 regression tests:
 * - Mounted `CloudReleaseReviewForm` selects a server-advertised v4 workflow target,
 *   blocks direct publishing, submits exact `{ sourceKind: 'workflow', workflowTarget }`
 *   through preflight, server validation, and publication submission.
 * - Mounted `CloudActiveCapabilitiesSection` displays an active v4 workflow target clearly.
 * - Mounted `CloudReleaseReviewForm` against an incompatible v1–v3 server renders the upgrade
 *   notice and refuses to silently downgrade a saved workflow draft into an `employee` release.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CloudReleaseReviewForm, type CloudReleaseReviewActions } from '../src/client/CloudReleaseReviewForm.tsx'
import { CloudActiveCapabilitiesSection } from '../src/client/CloudActiveCapabilitiesSection.tsx'
import { en, type ImLocaleKey } from '../src/client/locales.ts'
import type {
  CloudCapabilityStatusClient,
  CloudOrgConnectionSummary,
  CloudPhaseCReadinessClient,
  CloudPreflightInput,
  CloudPublicationRequestSubmitInput,
  LinuxCapabilitiesSnapshot,
  PublishCandidate,
} from '../src/cloud-publish-schema.ts'
import type { NativeAdminBrokerClient } from '../src/client/native-broker.ts'

afterEach(cleanup)

const tEn = (key: ImLocaleKey) => en[key]

const CANDIDATE: PublishCandidate = {
  kind: 'employee',
  id: 'emp-qinghe-workflow-1',
  name: 'Qinghe Checklist Coordinator',
  description: 'Run the Qinghe application checklist declarative workflow.',
  revision: 2,
  rosterTemplate: null,
  rosterSupported: true,
  seatCount: 1,
  seats: [{
    seatId: 'lead',
    name: 'Qinghe Checklist Coordinator',
    role: 'lead',
    responsibility: 'Run the Qinghe application checklist declarative workflow.',
    modelRoute: { provider: 'deepseek-official', model: 'deepseek-flash' },
    hasLocalOnlyCapabilities: false,
    localOnlyDependencies: [],
  }],
}

const V4_CAPS: LinuxCapabilitiesSnapshot = {
  protocolVersions: [1],
  manifestVersions: [1, 2, 3, 4],
  runtimeVersion: '0.2.1-alpha.1',
  tenantId: 'tenant-f2',
  platform: 'linux',
  installedTools: ['ask_user_question', 'read', 'write', 'edit', 'web_search', 'web_fetch'],
  installedSkills: [],
  supportedStandingTeams: ['document', 'case', 'comms'],
  availableModelRoutes: [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
  provisionedModelCredentialRefs: ['cred-deepseek-prod'],
  authorizedProjects: ['proj-qinghe'],
  limits: { maxFiles: 32, maxFileBytes: 512_000, maxTotalBytes: 2_000_000, maxPromptChars: 32_000 },
}

const ORG_STATUS: CloudOrgConnectionSummary = {
  configured: true,
  connected: true,
  endpointUrl: 'https://127.0.0.1:8444',
  caCertPem: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
  serverCertSha256: 'a'.repeat(64),
  tenantId: 'tenant-f2',
  organizationName: 'Qinghe F2 Org',
  memberId: 'admin-f2',
  displayName: 'Carol Admin',
  role: 'admin',
  deviceId: '11111111-1111-4111-8111-111111111111',
  deviceLabel: 'Carol Mac',
  publicKeyFingerprint: 'b'.repeat(64),
  authorizedProjects: ['proj-qinghe'],
  negotiatedProtocolVersion: 1,
  capabilities: V4_CAPS,
  pendingEnrollment: null,
  draft: null,
}

const V4_READINESS: CloudPhaseCReadinessClient = {
  version: 1,
  tenantId: 'tenant-f2',
  scheduling: {
    mounted: true,
    qualified: true,
    dispatcherId: 'im-cloud-schedule',
    activeScheduleCount: 0,
    uncertainOccurrenceCount: 0,
  },
  standingTeams: {
    provisionerMounted: true,
    toolsMounted: true,
    qualified: true,
    supportedTeams: ['document', 'case', 'comms'],
  },
  workflows: {
    mounted: true,
    qualified: true,
    supportedWorkflows: [{
      workflowId: 'qinghe-application-checklist',
      workflowVersion: '1.0.0',
      title: '清河申请材料核查流',
      titleEn: 'Application checklist workflow',
    }],
  },
  channels: {
    feishu: {
      configured: false,
      listenerState: 'not_configured',
      textDmQualified: false,
      groupReplyQualified: false,
      proactiveDeliveryQualified: false,
      attachmentsQualified: false,
      approvalCardsQualified: false,
    },
    dingtalk: {
      configured: false,
      clientId: null,
      corpId: null,
      listenerState: 'not_configured',
      textDmQualified: false,
      groupOriginalReplyQualified: false,
      proactiveDeliveryQualified: false,
      attachmentsStatus: 'pending_qualification',
      approvalCardsStatus: 'desktop_fallback_only',
      activeParticipantCount: 0,
      boundGroupCount: 0,
    },
  },
  activeTarget: {
    revisionId: 'rev-wf-1',
    generation: 2,
    sourceKind: 'workflow',
    dispatchKind: 'flow',
    targetId: 'qinghe-application-checklist@1.0.0',
    targetName: CANDIDATE.name,
    workflowId: 'qinghe-application-checklist',
    workflowVersion: '1.0.0',
  },
}

const ACTIVE_WORKFLOW_CAPABILITY_STATUS: CloudCapabilityStatusClient = {
  version: 1,
  tenantId: 'tenant-f2',
  authorizationSeq: 3,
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
      lastProbe: null,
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
    groupWebGrantsSupported: false,
  },
  activeRevision: {
    revisionId: 'rev-wf-1',
    generation: 2,
    sourceKind: 'workflow',
    workflowTarget: { workflowId: 'qinghe-application-checklist', workflowVersion: '1.0.0' },
    targetId: 'qinghe-application-checklist@1.0.0',
    targetName: CANDIDATE.name,
    approvedAtSeq: 3,
    audienceScope: 'narrow',
    effectiveCapabilities: {
      private: { requested: [], effective: [], masked: [], unavailable: [], restoreRequested: [] },
      group: { requested: [], effective: [], masked: [], unavailable: [], restoreRequested: [] },
    },
  },
  disabledCapabilities: [],
}

function makeStubBroker(): NativeAdminBrokerClient {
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
  }
}

describe('Phase C Finding F2: Mounted Desktop workflow release & active status UI', () => {
  it('selects a server-advertised v4 workflow, blocks direct publish, submits workflowTarget, and renders active workflow target', async () => {
    const digest = 'f'.repeat(64)
    const preflightCalls: CloudPreflightInput[] = []
    const submitCalls: CloudPublicationRequestSubmitInput[] = []
    const publishDirect = vi.fn()
    const onSubmitted = vi.fn()

    const actions: CloudReleaseReviewActions = {
      pickDirectory: () => Promise.resolve(null),
      listWorkspaceFiles: () => Promise.resolve({
        workspaceDir: '',
        files: [],
        limits: V4_CAPS.limits,
      }),
      preflight: (input) => {
        preflightCalls.push(input)
        return Promise.resolve({
          manifest: {
            manifestVersion: 4,
            protocolVersion: 1,
            tenantId: 'tenant-f2',
            projectCode: 'proj-qinghe',
            guidelinesFile: '',
            sourceKind: 'workflow',
            dispatchTarget: {
              kind: 'flow',
              workflowId: 'qinghe-application-checklist',
              workflowVersion: '1.0.0',
            },
            target: {
              id: 'qinghe-application-checklist@1.0.0',
              name: CANDIDATE.name,
              sourceRevision: CANDIDATE.revision,
            },
            seats: [{
              seatId: 'lead',
              sourceProfileId: CANDIDATE.id,
              role: 'lead',
              name: CANDIDATE.name,
              responsibility: CANDIDATE.description,
              prompt: CANDIDATE.description,
              modelRoute: { provider: 'deepseek-official', model: 'deepseek-flash' },
              modelCredentialRef: 'cred-deepseek-prod',
              requiredTools: ['read', 'ask_user_question'],
              requiredSkills: [],
            }],
            files: [],
            desiredAudience: {
              dmMode: 'verified_grant_only',
              groupReadable: false,
              groupDeliveryPolicy: 'dm_only',
              approvers: [],
              readers: [],
            },
          },
          validation: {
            ok: true,
            checkedBy: 'desktop-preflight',
            protocolVersion: 1,
            manifestDigest: digest,
            resolvedDispatchTarget: {
              kind: 'flow',
              workflowId: 'qinghe-application-checklist',
              workflowVersion: '1.0.0',
            },
            issues: [],
            seatSummaries: [{
              seatId: 'lead',
              name: CANDIDATE.name,
              role: 'lead',
              modelRoute: { provider: 'deepseek-official', model: 'deepseek-flash' },
              modelCredentialRef: 'cred-deepseek-prod',
              compatible: true,
              issueCount: 0,
            }],
            includedFiles: [],
            totalBytes: 0,
          },
          remediatedItems: [],
          inventorySource: 'live-linux',
        })
      },
      validateOnServer: () => Promise.resolve({
        desktopPreflight: {
          ok: true,
          checkedBy: 'desktop-preflight',
          protocolVersion: 1,
          manifestDigest: digest,
          resolvedDispatchTarget: {
            kind: 'flow',
            workflowId: 'qinghe-application-checklist',
            workflowVersion: '1.0.0',
          },
          issues: [],
          seatSummaries: [],
          includedFiles: [],
          totalBytes: 0,
        },
        linuxValidation: {
          ok: true,
          checkedBy: 'linux-runtime',
          protocolVersion: 1,
          manifestDigest: digest,
          resolvedDispatchTarget: {
            kind: 'flow',
            workflowId: 'qinghe-application-checklist',
            workflowVersion: '1.0.0',
          },
          issues: [],
          seatSummaries: [],
          includedFiles: [],
          totalBytes: 0,
        },
      }),
      submitPublicationRequest: (input) => {
        submitCalls.push(input)
        return Promise.resolve({
          idempotentReplay: false,
          request: {
            requestId: '33333333-3333-4333-8333-333333333333',
            submissionRequestId: '44444444-4444-4444-8444-444444444444',
            tenantId: 'tenant-f2',
            organizationName: 'Qinghe F2 Org',
            projectCode: 'proj-qinghe',
            authorMemberId: 'admin-f2',
            authorDisplayName: 'Carol Admin',
            authorDeviceId: ORG_STATUS.deviceId ?? '11111111-1111-4111-8111-111111111111',
            sourceKind: 'workflow',
            targetName: CANDIDATE.name,
            candidateRevisionId: 'rev-wf-1',
            manifestDigest: digest,
            baseActiveRevisionId: 'rev-seed-0',
            audienceScope: 'narrow',
            organizationWideConfirmed: false,
            requestedAudienceDigest: 'e'.repeat(64),
            diffSummary: {
              filesAdded: [],
              filesChanged: [],
              filesRemoved: [],
              toolsAdded: [],
              toolsRemoved: [],
              previousAudienceSummary: 'none',
              requestedAudienceSummary: 'narrow',
            },
            status: 'pending',
            notifications: [],
            decision: null,
            createdAt: '2026-12-15T00:00:00.000Z',
            updatedAt: '2026-12-15T00:00:00.000Z',
          },
          revision: {
            revisionId: 'rev-wf-1',
            tenantId: 'tenant-f2',
            projectCode: 'proj-qinghe',
            uploadRequestId: 'up-1',
            manifestDigest: digest,
            manifest: null,
            snapshotVersion: null,
            snapshotPath: null,
            status: 'staged',
            generation: 2,
            ingressEnabled: false,
            createdAt: '2026-12-15T00:00:00.000Z',
            activatedAt: null,
            supersededAt: null,
            createdByTokenId: 'tok-1',
            lastActivationRequestId: null,
            lastError: null,
          },
          validation: {
            ok: true,
            checkedBy: 'linux-runtime',
            protocolVersion: 1,
            manifestDigest: digest,
            resolvedDispatchTarget: {
              kind: 'flow',
              workflowId: 'qinghe-application-checklist',
              workflowVersion: '1.0.0',
            },
            issues: [],
            seatSummaries: [],
            includedFiles: [],
            totalBytes: 0,
          },
        })
      },
    }

    render(
      <CloudReleaseReviewForm
        candidates={[CANDIDATE]}
        capabilities={V4_CAPS}
        orgStatus={ORG_STATUS}
        capabilityStatus={ACTIVE_WORKFLOW_CAPABILITY_STATUS}
        phaseCReadiness={V4_READINESS}
        publishDirect={publishDirect}
        onSubmitted={onSubmitted}
        actions={actions}
        t={tEn}
      />,
    )

    fireEvent.change(screen.getByTestId('review-workflow-select'), {
      target: { value: 'qinghe-application-checklist@1.0.0' },
    })
    expect(screen.getByTestId('review-publish-everyone').hasAttribute('disabled')).toBe(true)
    expect(screen.getByTestId('review-workflow-direct-blocked')).toBeTruthy()

    fireEvent.click(screen.getByTestId('review-submit-request-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('review-submitted-result')).toBeTruthy()
    })

    expect(publishDirect).not.toHaveBeenCalled()
    expect(preflightCalls[0]?.sourceKind).toBe('workflow')
    expect(preflightCalls[0]?.workflowTarget).toEqual({
      workflowId: 'qinghe-application-checklist',
      workflowVersion: '1.0.0',
    })
    expect(submitCalls[0]?.sourceKind).toBe('workflow')
    expect(submitCalls[0]?.workflowTarget).toEqual({
      workflowId: 'qinghe-application-checklist',
      workflowVersion: '1.0.0',
    })

    // Active capabilities section shows the negotiated workflow target cleanly.
    cleanup()
    render(
      <CloudActiveCapabilitiesSection
        capabilityStatus={ACTIVE_WORKFLOW_CAPABILITY_STATUS}
        orgStatus={ORG_STATUS}
        broker={makeStubBroker()}
        isolation={null}
        adminSession={null}
        onAdminSessionInvalidated={vi.fn()}
        onRefreshStatus={() => Promise.resolve()}
        t={tEn}
      />,
    )
    expect(screen.getByTestId('cloud-active-workflow-target').textContent).toContain('qinghe-application-checklist@1.0.0')
  })

  it('shows server incompatibility notice and refuses to degrade a saved workflow draft on v1-v3 servers', () => {
    const legacyCaps: LinuxCapabilitiesSnapshot = { ...V4_CAPS, manifestVersions: [1, 2, 3] }
    const orgWithWorkflowDraft: CloudOrgConnectionSummary = {
      ...ORG_STATUS,
      capabilities: legacyCaps,
      draft: {
        sourceKind: 'workflow',
        sourceId: CANDIDATE.id,
        sourceName: CANDIDATE.name,
        workflowTarget: { workflowId: 'qinghe-application-checklist', workflowVersion: '1.0.0' },
        savedAt: '2026-12-15T00:00:00.000Z',
      },
    }
    const actions: CloudReleaseReviewActions = {
      pickDirectory: () => Promise.resolve(null),
      listWorkspaceFiles: () => Promise.resolve({ workspaceDir: '', files: [], limits: V4_CAPS.limits }),
      preflight: () => Promise.reject(new Error('should not preflight incompatible draft')),
      validateOnServer: () => Promise.reject(new Error('should not validate incompatible draft')),
      submitPublicationRequest: () => Promise.reject(new Error('should not submit incompatible draft')),
    }

    render(
      <CloudReleaseReviewForm
        candidates={[CANDIDATE]}
        capabilities={legacyCaps}
        orgStatus={orgWithWorkflowDraft}
        capabilityStatus={null}
        phaseCReadiness={null}
        actions={actions}
        t={tEn}
      />,
    )

    expect(screen.getByTestId('review-workflow-unsupported-server')).toBeTruthy()
    expect(screen.getByTestId('review-submit-request-btn').hasAttribute('disabled')).toBe(true)
  })
})

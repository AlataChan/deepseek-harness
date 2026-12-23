// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { EmployeeCloudPublishSlot, type CloudEntitySlotInjected } from '../src/client/CloudEntitySlotActions.tsx'
import { en, zh, type ImLocaleKey } from '../src/client/locales.ts'
import type {
  CloudCapabilityStatusClient,
  CloudOrgConnectionSummary,
  CloudPhaseCReadinessClient,
  CloudPublicationInboxResult,
  PublishCandidate,
} from '../src/cloud-publish-schema.ts'

const tZh = (key: ImLocaleKey): string => zh[key]
const tEn = (key: ImLocaleKey): string => en[key]

afterEach(() => {
  cleanup()
})

function connectedOrg(role: 'admin' | 'member'): CloudOrgConnectionSummary {
  return {
    connected: true,
    organizationName: 'Qinghe NGO',
    organizationId: 'org-qinghe',
    tenantId: 'org-qinghe',
    memberId: 'mem-1',
    role,
    endpointUrl: 'https://cloud.example.org',
    draft: null,
    capabilities: {
      models: [],
      channels: ['feishu', 'dingtalk'],
      features: [],
      projects: [],
    },
  } as never
}

function makePhaseCReadiness(feishuReady: boolean, dingtalkReady: boolean): CloudPhaseCReadinessClient {
  return {
    version: 1,
    tenantId: 'org-qinghe',
    scheduling: { mounted: true, qualified: true, dispatcherId: 'sched', activeScheduleCount: 0, uncertainOccurrenceCount: 0 },
    standingTeams: { provisionerMounted: true, toolsMounted: true, qualified: true, supportedTeams: ['document'] },
    workflows: { mounted: false, qualified: false, supportedWorkflows: [] },
    channels: {
      feishu: {
        configured: feishuReady,
        listenerState: feishuReady ? 'active' : 'not_configured',
        textDmQualified: feishuReady,
        groupReplyQualified: feishuReady,
        proactiveDeliveryQualified: feishuReady,
        attachmentsQualified: feishuReady,
        approvalCardsQualified: feishuReady,
      },
      dingtalk: {
        configured: dingtalkReady,
        clientId: dingtalkReady ? 'dt-client' : null,
        corpId: dingtalkReady ? 'dt-corp' : null,
        listenerState: dingtalkReady ? 'active' : 'not_configured',
        textDmQualified: dingtalkReady,
        groupOriginalReplyQualified: dingtalkReady,
        proactiveDeliveryQualified: dingtalkReady,
        attachmentsStatus: 'pending_qualification',
        approvalCardsStatus: 'desktop_fallback_only',
        activeParticipantCount: 0,
        boundGroupCount: 0,
      },
    },
    activeTarget: {
      revisionId: 'rev-online-01',
      generation: 1,
      sourceKind: 'employee',
      dispatchKind: 'agent',
      targetId: 'asst-linxi',
      targetName: '林溪',
      workflowId: null,
      workflowVersion: null,
    },
  }
}

describe('P2 EmployeeCloudPublishSlot consolidated desktopIm release view', () => {
  it('shows active deployed revision vs local draft divergence, audience, approval policy, and channel readiness without a second store', async () => {
    const inbox: CloudPublicationInboxResult = {
      requests: [{
        requestId: 'req-1',
        targetKind: 'employee',
        targetId: 'asst-linxi',
        targetName: '林溪',
        audienceScope: 'project_members',
        status: 'activated',
        createdAt: '2026-12-20T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
      }],
    } as never

    const capStatus: CloudCapabilityStatusClient = {
      version: 1,
      tenantId: 'org-qinghe',
      authorizationSeq: 3,
      webReadiness: {} as never,
      activeRevision: {
        revisionId: 'rev-online-01',
        generation: 1,
        sourceKind: 'employee',
        targetId: 'asst-linxi',
        targetName: '林溪',
        approvedAtSeq: 2,
        audienceScope: 'project_members',
        effectiveCapabilities: { private: {} as never, group: {} as never },
      },
      disabledCapabilities: [{} as never],
    }

    const injected: CloudEntitySlotInjected = {
      direct: {
        shared: {
          list: vi.fn(async () => ({
            directPublishEnabled: false,
            employees: [{
              employeeId: 'asst-linxi',
              name: '林溪',
              ownerMemberId: 'mem-1',
              revisionId: 'rev-online-01',
              sourceRevision: 2,
              updatedAt: '2026-12-20T00:00:00.000Z',
            }],
          })),
          publish: vi.fn(),
          chats: vi.fn(),
          readChat: vi.fn(),
          send: vi.fn(),
        },
        candidates: vi.fn(async (): Promise<readonly PublishCandidate[]> => []),
        review: {
          pickDirectory: vi.fn(async () => null),
          getCapabilityStatus: vi.fn(async () => capStatus),
          getPhaseCReadiness: vi.fn(async () => makePhaseCReadiness(true, false)),
          listWorkspaceFiles: vi.fn(),
          preflight: vi.fn(),
          validateOnServer: vi.fn(),
          submitPublicationRequest: vi.fn(),
        },
      },
      getOrgStatus: vi.fn(async () => connectedOrg('member')),
      listRequests: vi.fn(async () => inbox),
      saveDraft: vi.fn(),
    }

    const runtimeProps = {
      profileId: 'asst-linxi',
      profileName: '林溪',
      revision: 4,
    } as PropsRuntime<'assistants.detail.actions'>

    render(
      <EmployeeCloudPublishSlot
        {...runtimeProps}
        {...injected}
        t={tZh}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('employee-org-release-summary')).toBeTruthy()
    })

    expect(screen.getByTestId('employee-org-revision-status').textContent).toContain('rev-online-01')
    expect(screen.getByTestId('employee-org-revision-status').textContent).toContain('v2')
    expect(screen.getByTestId('employee-org-revision-status').textContent).toContain('v4')
    expect(screen.getByTestId('employee-org-draft-diverged').textContent).toContain(zh.cloudSlotDraftDiverged)
    expect(screen.getByTestId('employee-org-policy-mode').textContent).toContain(zh.cloudSlotAudienceProject)
    expect(screen.getByTestId('employee-org-policy-mode').textContent).toContain(zh.cloudSlotPolicyApproval)
    expect(screen.getByTestId('employee-org-channels').textContent).toContain(zh.cloudSlotChannelFeishuReady)
    expect(screen.getByTestId('employee-org-channels').textContent).toContain(zh.cloudSlotChannelDingTalkOff)
    expect(screen.getByTestId('employee-org-revoked-badge').textContent).toContain(zh.cloudSlotEmployeeRevoked)
    expect(screen.getByTestId('employee-org-release-summary').textContent).toContain(zh.cloudSlotTemplateBoundaryHint)
    expect(screen.getByTestId('cloud-slot-publish-employee-asst-linxi')).toBeTruthy()
  })

  it('shows direct publication policy when organization enables direct publishing and preserves disconnected flow', async () => {
    const injected: CloudEntitySlotInjected = {
      direct: {
        shared: {
          list: vi.fn(async () => ({
            directPublishEnabled: true,
            employees: [],
          })),
          publish: vi.fn(),
          chats: vi.fn(),
          readChat: vi.fn(),
          send: vi.fn(),
        },
        candidates: vi.fn(async (): Promise<readonly PublishCandidate[]> => []),
        review: {
          pickDirectory: vi.fn(async () => null),
          getCapabilityStatus: vi.fn(async () => null),
          getPhaseCReadiness: vi.fn(async () => makePhaseCReadiness(true, true)),
          listWorkspaceFiles: vi.fn(),
          preflight: vi.fn(),
          validateOnServer: vi.fn(),
          submitPublicationRequest: vi.fn(),
        },
      },
      getOrgStatus: vi.fn(async () => connectedOrg('member')),
      listRequests: vi.fn(async () => ({ requests: [] }) as never),
      saveDraft: vi.fn(),
    }

    const runtimeProps = {
      profileId: 'asst-new',
      profileName: 'New Employee',
      revision: 1,
    } as PropsRuntime<'assistants.detail.actions'>

    render(
      <EmployeeCloudPublishSlot
        {...runtimeProps}
        {...injected}
        t={tEn}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('employee-org-release-summary')).toBeTruthy()
    })
    expect(screen.getByTestId('employee-org-revision-status').textContent).toContain(en.cloudSlotNotDeployed)
    expect(screen.getByTestId('employee-org-policy-mode').textContent).toContain(en.cloudSlotPolicyDirect)
    expect(screen.getByTestId('employee-org-channels').textContent).toContain(en.cloudSlotChannelDingTalkReady)
  })
})

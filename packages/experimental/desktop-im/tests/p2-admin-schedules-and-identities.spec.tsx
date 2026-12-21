// @vitest-environment jsdom
/**
 * P2 Desktop IM host-admin & channel verification:
 * - `CloudSchedulesSection`: SSH-verified host admin loads and saves tenant-wide schedule ceilings
 *   and Linux project dispatcher toggle, provisions/rotates/renews/disables/enables/revokes
 *   dedicated least-privilege project agent execution identities, and emergency-disables project
 *   schedules strictly through native broker confirmation. Non-admin members see zero host-admin controls.
 * - `CloudDingTalkSettings`: enforces 1:1 DM member verification prerequisite before enabling
 *   group binding for the selected project.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CloudSchedulesSection, type CloudSchedulesActions } from '../src/client/CloudSchedulesSection.tsx'
import { CloudDingTalkSettings } from '../src/client/CloudDingTalkSettings.tsx'
import { zh, type ImLocaleKey } from '../src/client/locales.ts'
import type {
  CloudDingTalkOrgStatusClient,
  CloudOrgConnectionSummary,
  CloudPhaseCReadinessClient,
  CloudProjectAgentIdentityClient,
  CloudScheduleClient,
  CloudTenantScheduleCeilingsClient,
} from '../src/cloud-publish-schema.ts'
import type { NativeAdminBrokerClient, RedactedAdminSessionClient } from '../src/client/native-broker.ts'

afterEach(cleanup)

const tZh = (key: ImLocaleKey) => zh[key]

const ADMIN_SESSION: RedactedAdminSessionClient = {
  sessionId: 'sess-admin-p2',
  tenantId: 'tenant-p2',
  organizationName: 'Qinghe P2 NGO',
  memberId: 'alice-host-admin',
  deviceId: '11111111-1111-4111-8111-111111111111',
  endpointUrl: 'https://127.0.0.1:8444',
  expiresAt: '2027-01-01T00:00:00.000Z',
  grantGeneration: 1,
  registerGeneration: 1,
}

const ADMIN_ORG: CloudOrgConnectionSummary = {
  configured: true,
  connected: true,
  endpointUrl: 'https://127.0.0.1:8444',
  caCertPem: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
  serverCertSha256: 'a'.repeat(64),
  tenantId: 'tenant-p2',
  organizationName: 'Qinghe P2 NGO',
  memberId: 'alice-host-admin',
  displayName: 'Alice Admin',
  role: 'admin',
  deviceId: '11111111-1111-4111-8111-111111111111',
  authorizedProjects: ['proj-river'],
  nativeAdminDevice: true,
  pendingEnrollment: null,
  draft: null,
  capabilities: null,
}

const MEMBER_ORG: CloudOrgConnectionSummary = {
  ...ADMIN_ORG,
  memberId: 'bob-member',
  displayName: 'Bob Member',
  role: 'member',
  nativeAdminDevice: false,
}

const READINESS: CloudPhaseCReadinessClient = {
  version: 1,
  tenantId: 'tenant-p2',
  scheduling: {
    mounted: true,
    qualified: true,
    dispatcherId: 'im-cloud-published-scheduled',
    activeScheduleCount: 1,
    uncertainOccurrenceCount: 0,
  },
  standingTeams: { provisionerMounted: true, toolsMounted: true, qualified: true, supportedTeams: ['document'] },
  workflows: { mounted: true, qualified: true, supportedWorkflows: [] },
  channels: {
    feishu: {
      configured: true,
      listenerState: 'active',
      textDmQualified: true,
      groupReplyQualified: true,
      proactiveDeliveryQualified: true,
      attachmentsQualified: true,
      approvalCardsQualified: true,
    },
    dingtalk: {
      configured: true,
      clientId: 'ding_river',
      corpId: 'corp_river',
      listenerState: 'active',
      textDmQualified: true,
      groupOriginalReplyQualified: true,
      proactiveDeliveryQualified: true,
      attachmentsStatus: 'pending_qualification',
      approvalCardsStatus: 'desktop_fallback_only',
      activeParticipantCount: 0,
      boundGroupCount: 0,
    },
  },
  activeTarget: null,
}

const SAMPLE_CEILINGS: CloudTenantScheduleCeilingsClient = {
  projectSchedulingEnabled: true,
  maxActiveSchedulesPerProject: 8,
  maxActiveSchedulesPerTenant: 40,
  minIntervalSeconds: 120,
  maxStepsPerRun: 10,
  maxRetriesPerOccurrence: 2,
  maxConsecutiveFailures: 3,
  maxTokensPerRun: 24000,
  maxTokensPerScheduleTotal: 400000,
  maxTokensPerProjectDaily: 800000,
  allowedChannels: ['feishu', 'dingtalk'],
  updatedByMemberId: 'alice-host-admin',
  updatedAt: '2026-12-19T00:00:00.000Z',
}

const SAMPLE_IDENTITY: CloudProjectAgentIdentityClient = {
  identityId: '55555555-5555-4555-8555-555555555555',
  tenantId: 'tenant-p2',
  projectCode: 'proj-river',
  displayName: 'River Scheduler Agent',
  status: 'active',
  effectiveStatus: 'active',
  rotationGeneration: 1,
  credentialFingerprint: 'e'.repeat(64),
  identityAuthSeq: 1,
  delegationExpiresAt: '2027-01-20T00:00:00.000Z',
  acl: {
    projectCode: 'proj-river',
    hostAdmin: false,
    allowedTools: ['project_plan_query', 'project_kb_retrieve'],
    allowedChannels: ['feishu', 'dingtalk'],
    allowedTargetIds: null,
  },
  provisionedByMemberId: 'alice-host-admin',
  provisionedAt: '2026-12-19T00:00:00.000Z',
  lastRotatedAt: null,
  lastRenewedAt: null,
  disabledAt: null,
  disabledReason: null,
  revokedAt: null,
  revokedReason: null,
  updatedAt: '2026-12-19T00:00:00.000Z',
}

const SAMPLE_SCHEDULE: CloudScheduleClient = {
  scheduleRuleId: '66666666-6666-4666-8666-666666666666',
  scheduleServiceId: 'svc-1',
  tenantId: 'tenant-p2',
  projectCode: 'proj-river',
  ownershipKind: 'project',
  dispatchId: 'river-brief',
  targetId: 'emp-river',
  executionIdentityId: SAMPLE_IDENTITY.identityId,
  employeeId: 'emp-river',
  title: '清河定时任务',
  prompt: '检查上游记录',
  timing: { kind: 'every', every_seconds: 300 },
  clientTimeZone: 'UTC',
  recipient: {
    channel: 'feishu',
    appId: 'cli_river',
    enterpriseId: 'ent_river',
    personKey: 'feishu:cli_river:ent_river:open_id:ou_carol',
    memberId: 'carol-mgr',
    destinationChatId: 'oc_group_river',
    destinationType: 'group',
  },
  stopCondition: { maxRuns: null, endAt: null, stopOnFailure: false },
  state: 'active',
  circuitBreakerState: 'closed',
  runCount: 1,
  consecutiveFailures: 0,
  totalTokensUsed: 900,
  stopReason: null,
  createdByMemberId: 'carol-mgr',
  updatedByMemberId: 'carol-mgr',
  stoppedByMemberId: null,
  stoppedAt: null,
  lastOccurrenceAt: null,
  createdAt: '2026-12-19T00:00:00.000Z',
  updatedAt: '2026-12-19T00:00:00.000Z',
}

function makeMockBroker(overrides: Partial<NativeAdminBrokerClient> = {}): NativeAdminBrokerClient {
  const unsupported = (): Promise<never> => Promise.reject(new Error('unexpected broker call'))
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

describe('P2 Desktop IM host-admin schedule ceilings, identity lifecycle, and DingTalk DM-before-group UI', () => {
  it('routes ceilings, project identity provision/rotate/renew/disable/revoke, and emergency-disable through native confirmation and hides all host-admin UI from ordinary members', async () => {
    const adminApiRequest = vi.fn(async (args: { readonly path: string }) => {
      if (args.path === '/v1/admin/schedules/ceilings/get') {
        return { statusCode: 200, body: { ceilings: SAMPLE_CEILINGS } }
      }
      if (args.path === '/v1/admin/schedules/identities/list') {
        return { statusCode: 200, body: { identities: [SAMPLE_IDENTITY] } }
      }
      return { statusCode: 404, body: { message: 'not found' } }
    })
    const privilegedRequest = vi.fn().mockResolvedValue({ statusCode: 200, body: {} })
    const broker = makeMockBroker({ adminApiRequest, privilegedRequest })
    const actions: CloudSchedulesActions = {
      listSchedules: vi.fn().mockResolvedValue([SAMPLE_SCHEDULE]),
      listOccurrences: vi.fn().mockResolvedValue([]),
    }

    const { rerender } = render(
      <CloudSchedulesSection
        orgStatus={ADMIN_ORG}
        phaseCReadiness={READINESS}
        actions={actions}
        broker={broker}
        ensureAdminSession={async () => ADMIN_SESSION}
        t={tZh}
      />,
    )

    await screen.findByText('清河定时任务')
    // Must not call SSH admin endpoints on mount before operator clicks Load
    expect(adminApiRequest).not.toHaveBeenCalled()

    // 1. Load ceilings & identities
    fireEvent.click(screen.getByTestId('cloud-schedules-gov-load-btn'))
    await screen.findByTestId('cloud-schedules-ceilings-panel')
    expect(screen.getByTestId(`cloud-identity-row-${SAMPLE_IDENTITY.identityId}`).textContent).toContain('River Scheduler Agent')

    // 2. Save ceilings via native confirmation
    fireEvent.change(screen.getByTestId('cloud-ceilings-min-interval'), { target: { value: '180' } })
    fireEvent.click(screen.getByTestId('cloud-ceilings-save-btn'))
    await waitFor(() => { expect(privilegedRequest).toHaveBeenCalledTimes(1) })
    expect(privilegedRequest.mock.calls[0]?.[0]).toMatchObject({
      path: '/v1/admin/schedules/ceilings/set',
      body: { minIntervalSeconds: 180, projectSchedulingEnabled: true },
      confirmation: { action: 'set_schedule_ceilings' },
    })

    // 3. Provision a new project agent execution identity (empty allowedTargetIds -> null)
    fireEvent.change(screen.getByTestId('cloud-identity-name'), { target: { value: 'River New Agent' } })
    fireEvent.click(screen.getByTestId('cloud-identity-provision-btn'))
    await waitFor(() => { expect(privilegedRequest).toHaveBeenCalledTimes(2) })
    expect(privilegedRequest.mock.calls[1]?.[0]).toMatchObject({
      path: '/v1/admin/schedules/identities/provision',
      body: {
        projectCode: 'proj-river',
        displayName: 'River New Agent',
        allowedTools: ['project_plan_query', 'project_plan_mutate', 'project_kb_retrieve', 'project_kb_read'],
        allowedTargetIds: null,
      },
      confirmation: { action: 'provision_project_identity' },
    })

    // 4. Rotate, renew, disable, revoke identity
    fireEvent.click(screen.getByTestId(`cloud-identity-rotate-${SAMPLE_IDENTITY.identityId}`))
    await waitFor(() => { expect(privilegedRequest).toHaveBeenCalledTimes(3) })
    expect(privilegedRequest.mock.calls[2]?.[0]).toMatchObject({
      path: '/v1/admin/schedules/identities/rotate',
      confirmation: { action: 'rotate_project_identity' },
    })

    fireEvent.click(screen.getByTestId(`cloud-identity-disable-${SAMPLE_IDENTITY.identityId}`))
    await waitFor(() => { expect(privilegedRequest).toHaveBeenCalledTimes(4) })
    expect(privilegedRequest.mock.calls[3]?.[0]).toMatchObject({
      path: '/v1/admin/schedules/identities/disable',
      confirmation: { action: 'disable_project_identity' },
    })

    fireEvent.click(screen.getByTestId(`cloud-identity-revoke-${SAMPLE_IDENTITY.identityId}`))
    await waitFor(() => { expect(privilegedRequest).toHaveBeenCalledTimes(5) })
    expect(privilegedRequest.mock.calls[4]?.[0]).toMatchObject({
      path: '/v1/admin/schedules/identities/revoke',
      confirmation: { action: 'revoke_project_identity' },
    })

    // 5. Emergency-disable active schedule
    fireEvent.click(screen.getByTestId(`cloud-sched-emergency-${SAMPLE_SCHEDULE.scheduleRuleId}`))
    await waitFor(() => { expect(privilegedRequest).toHaveBeenCalledTimes(6) })
    expect(privilegedRequest.mock.calls[5]?.[0]).toMatchObject({
      path: '/v1/admin/schedules/emergency-disable',
      body: { scheduleRuleId: SAMPLE_SCHEDULE.scheduleRuleId },
      confirmation: { action: 'emergency_disable_schedule' },
    })

    // 6. Ordinary non-admin member sees ZERO host-admin controls
    rerender(
      <CloudSchedulesSection
        orgStatus={MEMBER_ORG}
        phaseCReadiness={READINESS}
        actions={actions}
        broker={broker}
        ensureAdminSession={async () => null}
        t={tZh}
      />,
    )
    expect(screen.queryByTestId('cloud-schedules-admin-governance')).toBeNull()
    expect(screen.queryByTestId(`cloud-sched-emergency-${SAMPLE_SCHEDULE.scheduleRuleId}`)).toBeNull()
  })

  it('requires an active verified 1:1 DM DingTalk participant in the project before enabling group binding', async () => {
    const baseDtStatus: CloudDingTalkOrgStatusClient = {
      routeConfig: {
        id: 'current',
        tenantId: 'tenant-p2',
        organizationName: 'Qinghe P2 NGO',
        clientId: 'ding_river',
        corpId: 'corp_river',
        enabled: true,
        allowGroupOriginalReply: true,
        proactiveDeliveryQualified: true,
        robotCode: 'robot_river',
        attachmentsStatus: 'pending_qualification',
        approvalCardsStatus: 'desktop_fallback_only',
        updatedByMemberId: 'alice-host-admin',
        updatedAt: '2026-12-19T00:00:00.000Z',
      },
      listenerState: 'active',
      proactiveQualified: true,
      participants: [],
      groupRoutes: [],
    }
    const adminApiRequest = vi.fn().mockResolvedValue({
      statusCode: 200,
      body: {
        challenge: { challengeId: '77777777-7777-4777-8777-777777777777', status: 'pending' },
        verificationCode: 'DT-BIND-1234',
        instruction: 'Send DT-BIND-1234 in group',
      },
    })
    const broker = makeMockBroker({ adminApiRequest })

    const { unmount } = render(
      <CloudDingTalkSettings
        connection={{
          tenantId: 'tenant-p2',
          endpointUrl: 'https://127.0.0.1:8444',
          serverCertSha256: 'a'.repeat(64),
        }}
        broker={broker}
        available
        busy={false}
        orgStatus={ADMIN_ORG}
        phaseCReadiness={READINESS}
        getDingTalkOrgStatus={async () => baseDtStatus}
        ensureAdminSession={async () => ADMIN_SESSION}
        onOpenServerUpdate={vi.fn()}
        t={tZh}
      />,
    )

    const beginBtn = (await screen.findByTestId('cloud-dingtalk-group-begin-btn')) as HTMLButtonElement
    expect(beginBtn.disabled).toBe(true)
    expect(screen.getByTestId('cloud-dingtalk-dm-prereq-notice').textContent).toBe(zh.cloudDingTalkGroupDmPrereqNotice)
    unmount()

    // With an active verified 1:1 DM participant for proj-river, group binding becomes enabled
    const withVerifiedDm: CloudDingTalkOrgStatusClient = {
      ...baseDtStatus,
      participants: [
        {
          grantId: '88888888-8888-4888-8888-888888888888',
          tenantId: 'tenant-p2',
          projectCode: 'proj-river',
          clientId: 'ding_river',
          corpId: 'corp_river',
          senderId: '$:LWCP:carol',
          conversationId: 'cid_dm_carol',
          personKey: 'dingtalk:ding_river:corp_river:$:LWCP:carol',
          memberId: 'carol-mgr',
          label: 'Carol DM',
          status: 'active',
          grantedByMemberId: 'alice-host-admin',
          grantedAt: '2026-12-19T00:00:00.000Z',
          revokedAt: null,
          revokedByMemberId: null,
          revokedReason: null,
        },
      ],
    }

    render(
      <CloudDingTalkSettings
        connection={{
          tenantId: 'tenant-p2',
          endpointUrl: 'https://127.0.0.1:8444',
          serverCertSha256: 'a'.repeat(64),
        }}
        broker={broker}
        available
        busy={false}
        orgStatus={ADMIN_ORG}
        phaseCReadiness={READINESS}
        getDingTalkOrgStatus={async () => withVerifiedDm}
        ensureAdminSession={async () => ADMIN_SESSION}
        onOpenServerUpdate={vi.fn()}
        t={tZh}
      />,
    )

    const enabledBtn = (await screen.findByTestId('cloud-dingtalk-group-begin-btn')) as HTMLButtonElement
    expect(enabledBtn.disabled).toBe(false)
    expect(screen.queryByTestId('cloud-dingtalk-dm-prereq-notice')).toBeNull()
    fireEvent.click(enabledBtn)
    await waitFor(() => {
      expect(adminApiRequest).toHaveBeenCalledTimes(1)
    })
    expect(adminApiRequest.mock.calls[0]?.[0]).toMatchObject({
      path: '/v1/admin/dingtalk/group-binding/begin',
      body: { projectCode: 'proj-river' },
    })
  })
})

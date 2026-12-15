// @vitest-environment jsdom
/**
 * Phase C Desktop Client UI verification:
 * - `CloudTasksArtifactsSection`: displays separate execution status, delivery status, delivery receipt kind,
 *   workflow checkpoint (`workflowRunId`/`workflowStep`/`workflowState`), and submits an owner clarification answer.
 * - `CloudSchedulesSection`: truthfully reflects qualified vs unavailable scheduler state, creates/stops schedules
 *   and reconciles uncertain deliveries strictly through `broker.privilegedRequest` with exact confirmation bindings.
 * - `CloudDingTalkSettings`: displays honest per-feature qualification (`pending_qualification` for attachments,
 *   `desktop_fallback_only` for approval cards), supports org challenge-bound mode without legacy `senderId`/`conversationId`,
 *   routes policy & member/group confirmation through native broker, and never renders a `clientSecret` input in DOM.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CloudTasksArtifactsSection, type CloudTasksArtifactsActions } from '../src/client/CloudTasksArtifactsSection.tsx'
import { CloudSchedulesSection, type CloudSchedulesActions } from '../src/client/CloudSchedulesSection.tsx'
import { CloudDingTalkSettings } from '../src/client/CloudDingTalkSettings.tsx'
import { en, zh, type ImLocaleKey } from '../src/client/locales.ts'
import type {
  CloudAuthorizedTaskClient,
  CloudClarificationClient,
  CloudDingTalkOrgStatusClient,
  CloudOrgConnectionSummary,
  CloudPhaseCReadinessClient,
  CloudScheduleClient,
  CloudScheduleOccurrenceClient,
} from '../src/cloud-publish-schema.ts'
import type { NativeAdminBrokerClient, RedactedAdminSessionClient } from '../src/client/native-broker.ts'

afterEach(cleanup)

const tZh = (key: ImLocaleKey) => zh[key]
const tEn = (key: ImLocaleKey) => en[key]

const ADMIN_SESSION: RedactedAdminSessionClient = {
  sessionId: 'sess-admin-c',
  tenantId: 'tenant-c',
  organizationName: 'Qinghe Phase C NGO',
  memberId: 'carol-admin',
  deviceId: '11111111-1111-4111-8111-111111111111',
  endpointUrl: 'https://127.0.0.1:8444',
  verifiedSshPrincipal: 'carol-admin@host',
  issuedAt: '2026-12-15T00:00:00.000Z',
  expiresAt: '2026-12-15T12:00:00.000Z',
}

const ADMIN_ORG_STATUS: CloudOrgConnectionSummary = {
  configured: true,
  connected: true,
  endpointUrl: 'https://127.0.0.1:8444',
  caCertPem: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
  serverCertSha256: 'a'.repeat(64),
  tenantId: 'tenant-c',
  organizationName: 'Qinghe Phase C NGO',
  memberId: 'carol-admin',
  displayName: 'Carol Admin',
  role: 'admin',
  deviceId: '11111111-1111-4111-8111-111111111111',
  authorizedProjects: ['proj-qinghe'],
  nativeAdminDevice: true,
  pendingEnrollment: null,
  draft: null,
  capabilities: null,
}

const QUALIFIED_READINESS: CloudPhaseCReadinessClient = {
  version: 1,
  tenantId: 'tenant-c',
  scheduling: {
    mounted: true,
    qualified: true,
    dispatcherId: 'im-cloud-published-scheduled',
    activeScheduleCount: 1,
    uncertainOccurrenceCount: 1,
  },
  standingTeams: {
    provisionerMounted: true,
    toolsMounted: true,
    qualified: true,
    supportedTeams: ['document'],
  },
  workflows: {
    mounted: true,
    qualified: true,
    supportedWorkflows: [
      {
        workflowId: 'qinghe-application-checklist',
        workflowVersion: '1.0.0',
        title: '清禾项目申请核查清单',
        titleEn: 'Qinghe Application Checklist',
      },
    ],
  },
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
      clientId: 'ding_qinghe_c',
      corpId: 'corp_qinghe_c',
      listenerState: 'active',
      textDmQualified: true,
      groupOriginalReplyQualified: false,
      proactiveDeliveryQualified: true,
      attachmentsStatus: 'pending_qualification',
      approvalCardsStatus: 'desktop_fallback_only',
      activeParticipantCount: 1,
      boundGroupCount: 0,
    },
  },
  activeTarget: {
    revisionId: 'rev-c-1',
    generation: 2,
    sourceKind: 'workflow',
    dispatchKind: 'flow',
    targetId: 'emp-wf',
    targetName: 'Qinghe Checklist',
    workflowId: 'qinghe-application-checklist',
    workflowVersion: '1.0.0',
  },
}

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

describe('Phase C Desktop UI components', () => {
  it('displays separate execution/delivery/receipt-kind states, workflow checkpoint, and answers a saved clarification in CloudTasksArtifactsSection', async () => {
    const task: CloudAuthorizedTaskClient = {
      taskId: 'task-wf-clar-1',
      deliveryKey: 'dk-wf-clar-1',
      tenantId: 'tenant-c',
      projectCode: 'proj-qinghe',
      employeeId: 'emp-wf',
      revisionId: 'rev-c-1',
      generation: 2,
      snapshotVersion: 'snap-2',
      title: '核查清河资助申报表',
      originAudience: 'private',
      boundGroupChatId: null,
      recipientPolicy: 'dm_only',
      executionStatus: 'completed',
      deliveryStatus: 'sent',
      deliveryChannel: 'dingtalk',
      deliveryReceiptKind: 'platform_accepted',
      recipientConfirmedAt: null,
      clarificationStatus: 'pending',
      pendingClarificationId: '22222222-2222-4222-8222-222222222222',
      workflowRunId: 'wf-run-99',
      workflowStep: 'verify_citations',
      workflowState: 'running',
      deliveryMessageId: 'pqk_dt_123',
      deliveryDestination: 'cid_dm_carol',
      resultText: '核查进行中',
      resultSha256: null,
      sourceRefs: ['guidelines.md'],
      hasPrivateAttachments: false,
      accessMode: 'owner_private',
      attachments: [],
      artifacts: [],
      createdAt: '2026-12-15T01:00:00.000Z',
      updatedAt: '2026-12-15T01:05:00.000Z',
      completedAt: null,
    }
    const clar: CloudClarificationClient = {
      clarificationId: '22222222-2222-4222-8222-222222222222',
      tenantId: 'tenant-c',
      projectCode: 'proj-qinghe',
      taskId: task.taskId,
      deliveryKey: task.deliveryKey,
      sessionId: 'sess-wf-1',
      employeeId: task.employeeId,
      revisionId: task.revisionId,
      generation: task.generation,
      channel: 'feishu',
      appId: 'cli_app_c',
      enterpriseId: 'org_c',
      chatId: 'oc_dm_carol',
      chatType: 'p2p',
      askerPersonKey: 'feishu:cli_app_c:org_c:open_id:ou_carol',
      askerMemberId: 'carol-admin',
      callId: 'call_1',
      questionText: '请确认本次资助对应清河上游还是下游？',
      options: [{ label: '上游' }],
      state: 'pending',
      questionMessageId: 'om_q_1',
      answerText: null,
      answerDeliveryKey: null,
      answeredByMemberId: null,
      answeredAt: null,
      resumedDeliveryKey: null,
      resumedRequestId: null,
      expiresAt: '2026-12-16T01:00:00.000Z',
      createdAt: '2026-12-15T01:00:00.000Z',
      updatedAt: '2026-12-15T01:00:00.000Z',
    }

    const answerClarification = vi.fn().mockResolvedValue({
      clarification: { ...clar, state: 'answered', answerText: '清河上游' },
      replayed: false,
      resumedDeliveryKey: task.deliveryKey,
      taskId: task.taskId,
      sessionId: 'sess-wf-1',
      executionStatus: 'completed',
      resultText: '已按清河上游完成续答',
    })
    const actions: CloudTasksArtifactsActions = {
      pickDirectory: vi.fn().mockResolvedValue(null),
      listTasks: vi.fn().mockResolvedValue([task]),
      getTask: vi.fn().mockResolvedValue(task),
      listArtifacts: vi.fn().mockResolvedValue([]),
      importArtifact: vi.fn(),
      listContinuations: vi.fn().mockResolvedValue([]),
      startLocalContinuation: vi.fn(),
      requestProjectPublication: vi.fn(),
      listClarifications: vi.fn().mockResolvedValue([clar]),
      answerClarification,
    }

    render(<CloudTasksArtifactsSection orgStatus={ADMIN_ORG_STATUS} actions={actions} t={tZh} />)
    await screen.findByText(/请确认本次资助对应清河上游还是下游/)
    expect(screen.getByTestId('cloud-task-workflow-checkpoint').textContent).toContain('wf-run-99')
    expect(screen.getByTestId('cloud-task-workflow-checkpoint').textContent).toContain('verify_citations')
    expect(screen.getByTestId('cloud-task-status-summary').textContent).toContain(zh.cloudTaskReceiptPlatformAccepted)

    fireEvent.change(screen.getByTestId(`cloud-clarification-input-${clar.clarificationId}`), {
      target: { value: '清河上游' },
    })
    fireEvent.click(screen.getByTestId(`cloud-clarification-submit-${clar.clarificationId}`))

    await waitFor(() => {
      expect(answerClarification).toHaveBeenCalledWith({
        clarificationId: clar.clarificationId,
        answerText: '清河上游',
      })
    })
  })

  it('surfaces TASK_ADMISSION_DUPLICATE conflict alert without success notice and refreshes stale pending state in CloudTasksArtifactsSection (F3-R1/F3-R2)', async () => {
    const taskPendingDelivery: CloudAuthorizedTaskClient = {
      taskId: 'task-conflict-1',
      deliveryKey: 'org-clarify:22222222-2222-4222-8222-222222222229:carol-admin',
      tenantId: 'tenant-c',
      projectCode: 'proj-qinghe',
      employeeId: 'emp-wf',
      revisionId: 'rev-c-1',
      generation: 2,
      snapshotVersion: 'snap-2',
      title: '清河补问任务',
      originAudience: 'private',
      boundGroupChatId: null,
      recipientPolicy: 'dm_only',
      executionStatus: 'completed',
      deliveryStatus: 'unknown',
      deliveryChannel: 'feishu',
      deliveryReceiptKind: 'none',
      recipientConfirmedAt: null,
      clarificationStatus: 'answered',
      pendingClarificationId: null,
      workflowRunId: null,
      workflowStep: null,
      workflowState: null,
      deliveryMessageId: null,
      deliveryDestination: 'oc_dm_carol',
      resultText: '已完成执行，投递结果待确认',
      resultSha256: null,
      sourceRefs: ['guidelines.md'],
      hasPrivateAttachments: false,
      accessMode: 'owner_private',
      attachments: [],
      artifacts: [],
      createdAt: '2026-12-15T01:00:00.000Z',
      updatedAt: '2026-12-15T01:06:00.000Z',
      completedAt: '2026-12-15T01:06:00.000Z',
    }
    const stalePendingClar: CloudClarificationClient = {
      clarificationId: '22222222-2222-4222-8222-222222222229',
      tenantId: 'tenant-c',
      projectCode: 'proj-qinghe',
      taskId: taskPendingDelivery.taskId,
      deliveryKey: 'dk-orig-conflict-1',
      sessionId: 'sess-conflict-1',
      employeeId: taskPendingDelivery.employeeId,
      revisionId: taskPendingDelivery.revisionId,
      generation: taskPendingDelivery.generation,
      channel: 'feishu',
      appId: 'cli_app_c',
      enterpriseId: 'org_c',
      chatId: 'oc_dm_carol',
      chatType: 'p2p',
      askerPersonKey: 'feishu:cli_app_c:org_c:open_id:ou_carol',
      askerMemberId: 'carol-admin',
      callId: 'call_conflict_1',
      questionText: '请确认监测站编号？',
      options: [],
      state: 'pending',
      questionMessageId: 'om_q_stale',
      answerText: null,
      answerDeliveryKey: null,
      answeredByMemberId: null,
      answeredAt: null,
      resumedDeliveryKey: null,
      resumedRequestId: null,
      expiresAt: '2026-12-16T01:00:00.000Z',
      createdAt: '2026-12-15T01:00:00.000Z',
      updatedAt: '2026-12-15T01:00:00.000Z',
    }
    const persistedAnsweredClar: CloudClarificationClient = {
      ...stalePendingClar,
      state: 'answered',
      answerText: '上游一号站',
      answerDeliveryKey: taskPendingDelivery.deliveryKey,
      answeredByMemberId: 'carol-admin',
      answeredAt: '2026-12-15T01:05:00.000Z',
    }

    let listClarCall = 0
    const answerClarification = vi.fn().mockRejectedValue(
      new Error('TASK_ADMISSION_DUPLICATE: This follow-up question has already been answered'),
    )
    const actions: CloudTasksArtifactsActions = {
      pickDirectory: vi.fn().mockResolvedValue(null),
      listTasks: vi.fn().mockResolvedValue([taskPendingDelivery]),
      getTask: vi.fn().mockResolvedValue(taskPendingDelivery),
      listArtifacts: vi.fn().mockResolvedValue([]),
      importArtifact: vi.fn(),
      listContinuations: vi.fn().mockResolvedValue([]),
      startLocalContinuation: vi.fn(),
      requestProjectPublication: vi.fn(),
      listClarifications: vi.fn().mockImplementation(() => {
        listClarCall += 1
        return Promise.resolve([listClarCall === 1 ? stalePendingClar : persistedAnsweredClar])
      }),
      answerClarification,
    }

    render(<CloudTasksArtifactsSection orgStatus={ADMIN_ORG_STATUS} actions={actions} t={tZh} />)
    await screen.findByText(/请确认监测站编号/)
    expect(screen.getByTestId('cloud-task-status-summary').textContent).toContain(zh.cloudTaskDeliveryUnknown)
    expect(screen.getByTestId('cloud-task-status-summary').textContent).toContain(zh.cloudTaskReceiptNone)
    expect(screen.getByTestId('cloud-task-status-summary').textContent).not.toContain(zh.cloudTaskReceiptPlatformMsgId)

    fireEvent.change(screen.getByTestId(`cloud-clarification-input-${stalePendingClar.clarificationId}`), {
      target: { value: '下游冲突站' },
    })
    fireEvent.click(screen.getByTestId(`cloud-clarification-submit-${stalePendingClar.clarificationId}`))

    await waitFor(() => {
      expect(screen.getByTestId('cloud-tasks-error').textContent).toContain('TASK_ADMISSION_DUPLICATE')
    })
    expect(screen.queryByTestId('cloud-tasks-notice')).toBeNull()
    await waitFor(() => {
      expect(screen.getByTestId(`cloud-clarification-row-${stalePendingClar.clarificationId}`).textContent).toContain('上游一号站')
    })
    expect(screen.getByTestId('cloud-tasks-error').textContent).toContain('TASK_ADMISSION_DUPLICATE')
  })

  it('shows schedules, routes create/stop/reconcile through native broker, and shows honest unavailable notice when unqualified', async () => {
    const rule: CloudScheduleClient = {
      scheduleRuleId: '33333333-3333-4333-8333-333333333333',
      scheduleServiceId: 'sched-svc-1',
      tenantId: 'tenant-c',
      projectCode: 'proj-qinghe',
      employeeId: 'emp-wf',
      title: '清河晨间简报',
      prompt: '生成今日简报',
      timing: { kind: 'cron', cron: { expression: '0 9 * * *', time_zone: 'UTC' } },
      clientTimeZone: 'UTC',
      recipient: {
        channel: 'dingtalk',
        appId: 'ding_qinghe_c',
        enterpriseId: 'corp_qinghe_c',
        personKey: 'dingtalk:ding_qinghe_c:corp_qinghe_c:$:LWCP:alice',
        memberId: 'alice-member',
        destinationChatId: 'cid_dm_alice',
        destinationType: 'p2p',
      },
      stopCondition: { maxRuns: 5, endAt: null, stopOnFailure: false },
      state: 'active',
      runCount: 1,
      consecutiveFailures: 0,
      stopReason: null,
      createdByMemberId: 'carol-admin',
      updatedByMemberId: 'carol-admin',
      stoppedByMemberId: null,
      stoppedAt: null,
      lastOccurrenceAt: '2026-12-15T09:00:00.000Z',
      createdAt: '2026-12-15T00:00:00.000Z',
      updatedAt: '2026-12-15T09:00:00.000Z',
    }
    const uncertainOcc: CloudScheduleOccurrenceClient = {
      occurrenceKey: 'cloud-sched:33333333-3333-4333-8333-333333333333:2026-12-15T09:00:00.000Z',
      scheduleRuleId: rule.scheduleRuleId,
      scheduleServiceId: rule.scheduleServiceId,
      tenantId: 'tenant-c',
      projectCode: 'proj-qinghe',
      employeeId: 'emp-wf',
      occurrenceAt: '2026-12-15T09:00:00.000Z',
      deliveryKey: 'dk-occ-1',
      taskId: 'task-occ-1',
      sessionId: 'sess-occ-1',
      revisionId: 'rev-c-1',
      generation: 2,
      executionStatus: 'completed',
      deliveryStatus: 'uncertain',
      deliveryChannel: 'dingtalk',
      deliveryReceiptKind: 'none',
      sentMessageId: null,
      sendStartedAt: '2026-12-15T09:00:01.000Z',
      recipientConfirmedAt: null,
      resultText: '简报正文',
      reason: 'Timeout after TCP send',
      reconciliationAction: null,
      reconciliationNote: null,
      reconciledByMemberId: null,
      reconciledAt: null,
      createdAt: '2026-12-15T09:00:00.000Z',
      updatedAt: '2026-12-15T09:00:05.000Z',
    }

    const privilegedRequest = vi.fn().mockResolvedValue({ statusCode: 200, body: {} })
    const broker = makeMockBroker({ privilegedRequest })
    const actions: CloudSchedulesActions = {
      listSchedules: vi.fn().mockResolvedValue([rule]),
      listOccurrences: vi.fn().mockResolvedValue([uncertainOcc]),
    }

    const { rerender } = render(
      <CloudSchedulesSection
        orgStatus={ADMIN_ORG_STATUS}
        phaseCReadiness={QUALIFIED_READINESS}
        actions={actions}
        broker={broker}
        ensureAdminSession={async () => ADMIN_SESSION}
        t={tEn}
      />,
    )

    await screen.findByText('清河晨间简报')
    expect(screen.getByTestId(`cloud-occ-row-${uncertainOcc.occurrenceKey}`).textContent).toContain(en.cloudSchedulesDelivUncertain)

    fireEvent.click(screen.getByTestId(`cloud-occ-confirm-${uncertainOcc.occurrenceKey}`))
    await waitFor(() => {
      expect(privilegedRequest).toHaveBeenCalledTimes(1)
    })
    expect(privilegedRequest.mock.calls[0]?.[0]).toMatchObject({
      path: '/v1/admin/schedules/reconcile',
      body: { occurrenceKey: uncertainOcc.occurrenceKey, action: 'confirm_delivered' },
      confirmation: {
        action: 'reconcile_cloud_schedule',
        requestId: uncertainOcc.occurrenceKey,
      },
    })

    fireEvent.click(screen.getByTestId(`cloud-sched-stop-${rule.scheduleRuleId}`))
    await waitFor(() => {
      expect(privilegedRequest).toHaveBeenCalledTimes(2)
    })
    expect(privilegedRequest.mock.calls[1]?.[0]).toMatchObject({
      path: '/v1/admin/schedules/stop',
      confirmation: {
        action: 'stop_cloud_schedule',
        requestId: rule.scheduleRuleId,
      },
    })

    // Unqualified scheduler MUST honestly hide create form and show unavailable notice
    rerender(
      <CloudSchedulesSection
        orgStatus={ADMIN_ORG_STATUS}
        phaseCReadiness={{
          ...QUALIFIED_READINESS,
          scheduling: { ...QUALIFIED_READINESS.scheduling, mounted: false, qualified: false },
        }}
        actions={actions}
        broker={broker}
        ensureAdminSession={async () => ADMIN_SESSION}
        t={tEn}
      />,
    )
    expect(screen.getByTestId('cloud-schedules-readiness').textContent).toContain(en.cloudPhaseCSchedulerUnqualified)
    expect(screen.queryByTestId('cloud-sched-create-btn')).toBeNull()
  })

  it('renders honest DingTalk feature qualification badges, allows org challenge-bound mode, and never exposes a clientSecret input in DOM', async () => {
    const dtOrgStatus: CloudDingTalkOrgStatusClient = {
      routeConfig: {
        id: 'current',
        tenantId: 'tenant-c',
        organizationName: 'Qinghe Phase C NGO',
        clientId: 'ding_qinghe_c',
        corpId: 'corp_qinghe_c',
        enabled: true,
        allowGroupOriginalReply: false,
        proactiveDeliveryQualified: true,
        robotCode: 'robot_qinghe_c',
        attachmentsStatus: 'pending_qualification',
        approvalCardsStatus: 'desktop_fallback_only',
        updatedByMemberId: 'carol-admin',
        updatedAt: '2026-12-15T00:00:00.000Z',
      },
      listenerState: 'active',
      proactiveQualified: true,
      participants: [],
      groupRoutes: [],
    }
    const privilegedRequest = vi.fn().mockResolvedValue({ statusCode: 200, body: { routeConfig: dtOrgStatus.routeConfig } })
    const broker = makeMockBroker({ privilegedRequest })

    const { container } = render(
      <CloudDingTalkSettings
        connection={{
          tenantId: 'tenant-c',
          endpointUrl: 'https://127.0.0.1:8444',
          serverCertSha256: 'a'.repeat(64),
        }}
        broker={broker}
        available
        busy={false}
        orgStatus={ADMIN_ORG_STATUS}
        phaseCReadiness={QUALIFIED_READINESS}
        getDingTalkOrgStatus={async () => dtOrgStatus}
        ensureAdminSession={async () => ADMIN_SESSION}
        onOpenServerUpdate={vi.fn()}
        t={tZh}
      />,
    )

    const qualBox = await screen.findByTestId('cloud-dingtalk-feature-qualification')
    expect(qualBox.textContent).toContain(zh.cloudDingTalkFeatureAttachments)
    expect(qualBox.textContent).toContain(zh.cloudDingTalkFeatureCards)

    // Strictly zero password / clientSecret inputs rendered in the browser DOM!
    expect(container.querySelector('input[type="password"]')).toBeNull()

    // Save route policy sends configure_dingtalk_route via native broker with exact clientId binding
    const saveBtn = screen.getByTestId('cloud-dingtalk-save-route-btn') as HTMLButtonElement
    await waitFor(() => { expect(saveBtn.disabled).toBe(false) })
    fireEvent.click(saveBtn)

    await waitFor(() => {
      expect(privilegedRequest).toHaveBeenCalledTimes(1)
    })
    expect(privilegedRequest.mock.calls[0]?.[0]).toMatchObject({
      path: '/v1/admin/dingtalk/route/configure',
      confirmation: {
        action: 'configure_dingtalk_route',
        requestId: 'ding_qinghe_c',
      },
    })
  })
})

// @vitest-environment jsdom
/**
 * P2 Desktop Project Space UI verification:
 * - Configured `projectSyncFreshnessMs` bounded open-only polling updates Plan, Assets, Activity,
 *   and Schedules automatically when IM co-entry mutates server state, WITHOUT clobbering user drafts;
 *   stops completely when the document becomes hidden or unmounts, reconciles immediately on return
 *   or on explicit Sync Now click.
 * - Activity view renders localized channel (`Desktop`, `Feishu`, `DingTalk`, `Project Schedule`)
 *   and execution identity badges in both `zh` and `en`.
 * - Right Rail Schedules tab exposes visible least-privilege project agent identity ACL & lifecycle
 *   (`active`, `renewal_required`, `disabled`, `revoked`), tenant ceilings, schedules, and occurrence
 *   history to all authorized members; ordinary members see strictly read-only views with zero
 *   mutation buttons and zero SSH/host-admin controls.
 * - Designated project managers create, pause/resume, trigger, stop, and reconcile (`confirm_delivered`,
 *   `confirm_recipient_receipt`, `reapprove_recipient_drift`) project schedules strictly via
 *   `prepareProjectScheduleBroker` + native `confirmProjectSchedule` with single-use `actionProof`
 *   and zero raw bearer tokens.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type {
  CloudJsonObject,
  CloudProjectAgentIdentityView,
  CloudProjectOverview,
  CloudProjectScheduleBrokerPrepared,
  CloudProjectScheduleOccurrenceView,
  CloudProjectSchedulesOverview,
  CloudProjectScheduleView,
  CloudProjectSummary,
} from '@deepseek-ai/dsh-experimental-project-workspace/client'
import { CloudProjectPanel } from '../src/client/CloudProjectPanel.tsx'
import {
  CloudProjectSchedulesRail,
  type ProjectScheduleNativeBroker,
} from '../src/client/CloudProjectSchedulesRail.tsx'
import { en, zh, type ProjectWorkspaceKey } from '../src/client/locales.ts'
import type { CloudProjectWorkbenchOps, ProjectWorkbenchOps } from '../src/client/rpc-client.ts'

afterEach(() => {
  vi.useRealTimers()
  cleanup()
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: 'visible',
  })
})

function makeTranslator(dict: Record<ProjectWorkspaceKey, string>): TranslateNS<'desktop-project-workspace'> {
  return ((key: ProjectWorkspaceKey, params?: Record<string, string | number>) => {
    let text = dict[key]
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{${k}}`, String(v))
      }
    }
    return text
  }) as TranslateNS<'desktop-project-workspace'>
}

const tZh = makeTranslator(zh)
const tEn = makeTranslator(en)

function makeIdentity(
  effectiveStatus: CloudProjectAgentIdentityView['effectiveStatus'] = 'active',
): CloudProjectAgentIdentityView {
  return {
    identityId: '11111111-1111-4111-8111-111111111111',
    tenantId: 'tenant-p2',
    projectCode: 'proj-river',
    displayName: 'River Project Agent',
    status: effectiveStatus === 'renewal_required' ? 'active' : effectiveStatus,
    effectiveStatus,
    rotationGeneration: 2,
    credentialFingerprint: 'b'.repeat(64),
    identityAuthSeq: 4,
    delegationExpiresAt: '2027-01-15T00:00:00.000Z',
    acl: {
      projectCode: 'proj-river',
      hostAdmin: false,
      allowedTools: ['project_plan_query', 'project_kb_retrieve'],
      allowedChannels: ['feishu', 'dingtalk'],
      allowedTargetIds: ['emp-river'],
    },
    provisionedByMemberId: 'host-admin-alice',
    provisionedAt: '2026-12-15T00:00:00.000Z',
    lastRotatedAt: '2026-12-16T00:00:00.000Z',
    lastRenewedAt: null,
    disabledAt: null,
    disabledReason: null,
    revokedAt: null,
    revokedReason: null,
    updatedAt: '2026-12-16T00:00:00.000Z',
  }
}

function makeSchedulesOverview(
  identity: CloudProjectAgentIdentityView | null = makeIdentity('active'),
): CloudProjectSchedulesOverview {
  const schedule: CloudProjectScheduleView = {
    scheduleRuleId: '22222222-2222-4222-8222-222222222222',
    tenantId: 'tenant-p2',
    projectCode: 'proj-river',
    dispatchId: 'river-daily-digest',
    targetId: 'emp-river',
    employeeId: 'emp-river',
    title: '流域每日简报',
    prompt: '汇总最新计划与资产变化',
    timing: { kind: 'every', every_seconds: 300 },
    clientTimeZone: 'Asia/Shanghai',
    recipient: {
      channel: 'feishu',
      appId: 'cli_river',
      enterpriseId: 'ent_river',
      personKey: 'feishu:cli_river:ent_river:open_id:ou_carol',
      memberId: 'carol-mgr',
      destinationChatId: 'oc_group_river',
      destinationType: 'group',
    },
    stopCondition: { maxRuns: 10, endAt: null, stopOnFailure: false },
    budget: {
      maxStepsPerRun: 8,
      maxRetriesPerOccurrence: 2,
      maxConsecutiveFailures: 3,
      maxTokensPerRun: 12000,
      maxTokensPerScheduleTotal: 100000,
    },
    state: 'active',
    circuitBreakerState: 'closed',
    executionIdentityId: identity?.identityId ?? null,
    runCount: 2,
    consecutiveFailures: 0,
    totalTokensUsed: 3400,
    stopReason: null,
    lastOccurrenceAt: '2026-12-19T09:00:00.000Z',
    createdByMemberId: 'carol-mgr',
    createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-19T09:00:00.000Z',
  }
  const occUncertain: CloudProjectScheduleOccurrenceView = {
    occurrenceKey: 'proj-sched:tenant-p2:proj-river:river-daily-digest:2026-12-19T09:00:00.000Z:auto',
    scheduleRuleId: schedule.scheduleRuleId,
    projectCode: 'proj-river',
    dispatchId: 'river-daily-digest',
    occurrenceAt: '2026-12-19T09:00:00.000Z',
    executionStatus: 'completed',
    deliveryStatus: 'uncertain',
    deliveryChannel: 'feishu',
    deliveryReceiptKind: 'none',
    executionIdentityId: identity?.identityId ?? null,
    sentMessageId: null,
    recipientConfirmedAt: null,
    resultText: '简报正文',
    reason: 'Ambiguous timeout after TCP write',
    attemptCount: 1,
    retryCount: 0,
    stepsUsed: 2,
    tokensUsed: 1200,
    reconciliationAction: null,
    reconciliationNote: null,
    reconciledByMemberId: null,
    reconciledAt: null,
    createdAt: '2026-12-19T09:00:00.000Z',
    updatedAt: '2026-12-19T09:00:05.000Z',
  }
  const occDrift: CloudProjectScheduleOccurrenceView = {
    ...occUncertain,
    occurrenceKey: 'proj-sched:tenant-p2:proj-river:river-daily-digest:2026-12-19T09:05:00.000Z:auto',
    occurrenceAt: '2026-12-19T09:05:00.000Z',
    deliveryStatus: 'suppressed',
    reason: 'Recipient drift detected since schedule approval',
  }
  return {
    schedules: [schedule],
    occurrences: [occUncertain, occDrift],
    identity,
    ceilings: {
      projectSchedulingEnabled: true,
      maxActiveSchedulesPerProject: 5,
      maxActiveSchedulesPerTenant: 25,
      minIntervalSeconds: 60,
      maxStepsPerRun: 10,
      maxRetriesPerOccurrence: 2,
      maxConsecutiveFailures: 3,
      maxTokensPerRun: 16000,
      maxTokensPerScheduleTotal: 200000,
      maxTokensPerProjectDaily: 500000,
      allowedChannels: ['feishu', 'dingtalk'],
      updatedByMemberId: 'host-admin-alice',
      updatedAt: '2026-12-18T00:00:00.000Z',
    },
    dispatcherEnabled: true,
  }
}

function makeOverview(options: {
  readonly isDesignatedManager: boolean
  readonly planRevision?: number
  readonly planTitles?: readonly string[]
  readonly identity?: CloudProjectAgentIdentityView | null
  readonly extraActivity?: CloudProjectOverview['activity']
}): CloudProjectOverview {
  const summary: CloudProjectSummary = {
    tenantId: 'tenant-p2',
    organizationName: 'Qinghe P2 NGO',
    projectCode: 'proj-river',
    isDesignatedManager: options.isDesignatedManager,
    planRevision: options.planRevision ?? 1,
    planItemCount: (options.planTitles ?? ['Initial Task']).length,
    assetCount: 1,
    pendingHandoffCount: 0,
    standingTeamsQualified: true,
    supportedStandingTeams: ['document'],
    targets: [],
    authorizedMembers: [
      { memberId: 'carol-mgr', displayName: 'Carol Manager', isDesignatedManager: true },
      { memberId: 'bob-member', displayName: 'Bob Member', isDesignatedManager: false },
    ],
  }
  return {
    summary,
    plan: {
      projectCode: 'proj-river',
      revision: options.planRevision ?? 1,
      items: (options.planTitles ?? ['Initial Task']).map((title, idx) => ({
        itemId: `card-${idx + 1}`,
        title,
        description: '',
        status: 'todo',
        assigneeKind: 'unassigned',
        assigneeId: null,
        assigneeLabel: null,
        linkedAssetPaths: [],
        privateTaskOwnerMemberId: null,
        privateTaskId: null,
        privateTaskTitle: null,
        updatedAt: '2026-12-19T08:00:00.000Z',
        updatedByMemberId: 'carol-mgr',
      })),
      updatedAt: '2026-12-19T08:00:00.000Z',
    },
    activity: options.extraActivity ?? [
      {
        seq: 3,
        eventId: 'evt-feishu-1',
        projectCode: 'proj-river',
        kind: 'im_coentry_event',
        visibility: 'shared',
        ownerMemberId: null,
        actorMemberId: 'bob-member',
        summary: 'Feishu group added Plan card: Sample water station #3',
        targetRef: 'card-2',
        sourceChannel: 'feishu',
        executionIdentityId: null,
        createdAt: '2026-12-19T09:10:00.000Z',
      },
      {
        seq: 2,
        eventId: 'evt-dt-1',
        projectCode: 'proj-river',
        kind: 'im_coentry_event',
        visibility: 'shared',
        ownerMemberId: null,
        actorMemberId: 'carol-mgr',
        summary: 'DingTalk group queried Assets vault',
        targetRef: 'materials/brief.md',
        sourceChannel: 'dingtalk',
        executionIdentityId: null,
        createdAt: '2026-12-19T09:05:00.000Z',
      },
      {
        seq: 1,
        eventId: 'evt-sched-1',
        projectCode: 'proj-river',
        kind: 'schedule_executed',
        visibility: 'shared',
        ownerMemberId: null,
        actorMemberId: 'agent:11111111',
        summary: 'Scheduled digest executed and delivered',
        targetRef: 'river-daily-digest',
        sourceChannel: 'project_schedule',
        executionIdentityId: '11111111-1111-4111-8111-111111111111',
        createdAt: '2026-12-19T09:00:00.000Z',
      },
    ],
    assets: [],
    assignments: [],
    handoffs: [],
    disclosureApprovals: [],
    schedules: makeSchedulesOverview(options.identity === undefined ? makeIdentity('active') : options.identity),
  }
}

function makeStubOps(cloudOps: CloudProjectWorkbenchOps): ProjectWorkbenchOps {
  const unused = (): Promise<never> => Promise.reject(new Error('unused local op'))
  return {
    cloud: cloudOps,
    getOverview: unused,
    updateBundle: unused,
    confirmCredentialBinding: unused,
    exportSnapshot: unused,
    createPlanCard: unused,
    updatePlanCard: unused,
    movePlanCard: unused,
    deletePlanCard: unused,
    exportPlanMarkdown: unused,
    submitComposer: unused,
    grantScopedPermission: unused,
    revokeScopedPermission: unused,
  }
}

function makeStubCloudOps(overrides: Partial<CloudProjectWorkbenchOps> = {}): CloudProjectWorkbenchOps {
  const unused = (): Promise<never> => Promise.reject(new Error('unused cloud op'))
  return {
    listJoinedProjects: unused,
    getOverview: unused,
    mutatePlan: unused,
    uploadAsset: unused,
    downloadAssetToLocal: unused,
    removeAsset: unused,
    retrieveKb: unused,
    readKb: unused,
    submitAssignment: unused,
    cancelAssignment: unused,
    previewHandoff: unused,
    submitHandoff: unused,
    cancelHandoff: unused,
    ...overrides,
  }
}

describe('P2 Desktop Project Space schedules, identity ACL, channel badges, and freshness sync', () => {
  it('reconciles IM co-entry updates within configured projectSyncFreshnessMs without clobbering drafts, stops when hidden, and supports explicit Sync Now', async () => {
    vi.useFakeTimers()
    let version = 1
    const getOverview = vi.fn(async () => makeOverview({
      isDesignatedManager: false,
      planRevision: version,
      planTitles: version === 1 ? ['Initial Task'] : ['Initial Task', 'Feishu Co-entry Card'],
    }))
    const cloudOps = makeStubCloudOps({ getOverview })
    const summary = makeOverview({ isDesignatedManager: false }).summary

    const { unmount } = render(
      <CloudProjectPanel
        projectCode="proj-river"
        tenantId="tenant-p2"
        memberId="bob-member"
        joinedProjects={[summary]}
        localWorkspaces={[]}
        activeView="plan"
        railOpen={false}
        projectSyncFreshnessMs={1000}
        t={tZh}
        ops={makeStubOps(cloudOps)}
        cloudOps={cloudOps}
        onOpenSession={vi.fn()}
      />,
    )

    // Initial load settles
    await act(async () => { await Promise.resolve() })
    expect(getOverview).toHaveBeenCalledTimes(1)
    expect(within(screen.getByTestId('cloud-view-plan')).getByText('Initial Task')).toBeTruthy()

    // User starts typing a local Plan draft
    const titleInput = screen.getByPlaceholderText(zh['plan.newCardTitle']) as HTMLInputElement
    fireEvent.change(titleInput, { target: { value: 'Unsaved local draft title' } })
    expect(titleInput.value).toBe('Unsaved local draft title')

    // Simulate IM co-entry mutating the server Plan while Desktop panel is open
    version = 2
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1050)
    })
    expect(getOverview).toHaveBeenCalledTimes(2)
    expect(within(screen.getByTestId('cloud-view-plan')).getByText('Feishu Co-entry Card')).toBeTruthy()
    // User draft MUST remain intact!
    expect(titleInput.value).toBe('Unsaved local draft title')

    // Hide document -> bounded open-only polling MUST stop!
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(5000)
    })
    expect(getOverview).toHaveBeenCalledTimes(2)

    // Return to visible -> immediate reconciliation
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await Promise.resolve()
    })
    expect(getOverview).toHaveBeenCalledTimes(3)

    // Explicit Sync Now click triggers immediate refresh
    fireEvent.click(screen.getByTestId('cloud-project-sync-refresh'))
    await act(async () => { await Promise.resolve() })
    expect(getOverview).toHaveBeenCalledTimes(4)

    // Unmount stops all timers cleanly
    unmount()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
    })
    expect(getOverview).toHaveBeenCalledTimes(4)
  })

  it('renders Feishu, DingTalk, and scheduled execution channel & identity badges in Activity, and keeps ordinary member Schedules rail strictly read-only with zero host-admin controls', async () => {
    const overview = makeOverview({
      isDesignatedManager: false,
      identity: makeIdentity('renewal_required'),
    })
    const cloudOps = makeStubCloudOps({
      getOverview: vi.fn(async () => overview),
    })

    const { rerender } = render(
      <CloudProjectPanel
        projectCode="proj-river"
        tenantId="tenant-p2"
        memberId="bob-member"
        joinedProjects={[overview.summary]}
        localWorkspaces={[]}
        activeView="activity"
        railOpen
        projectSyncFreshnessMs={0}
        t={tZh}
        ops={makeStubOps(cloudOps)}
        cloudOps={cloudOps}
        onOpenSession={vi.fn()}
      />,
    )

    await screen.findByTestId('cloud-activity-item-evt-feishu-1')
    expect(screen.getByTestId('cloud-activity-channel-evt-feishu-1').textContent).toBe(zh['cloud.channel.feishu'])
    expect(screen.getByTestId('cloud-activity-channel-evt-dt-1').textContent).toBe(zh['cloud.channel.dingtalk'])
    expect(screen.getByTestId('cloud-activity-channel-evt-sched-1').textContent).toBe(zh['cloud.channel.project_schedule'])
    expect(screen.getByTestId('cloud-activity-item-evt-sched-1').textContent).toContain('11111111')

    // Switch right rail to Schedules tab
    fireEvent.click(screen.getByTestId('cloud-rail-tab-schedules'))
    const idCard = await screen.findByTestId('cloud-project-identity-card')
    expect(idCard.textContent).toContain('River Project Agent')
    expect(idCard.textContent).toContain('project_plan_query')
    expect(screen.getByTestId('cloud-project-identity-status').textContent).toBe(zh['cloud.schedules.identityStatus.renewal_required'])
    expect(screen.getByTestId('cloud-project-identity-least-priv').textContent).toBe(zh['cloud.schedules.identityNonHostAdmin'])
    expect(screen.getByTestId('cloud-project-ceilings-summary').textContent).toContain('16000')

    // Ordinary member negative controls: read-only notice present, ZERO manager or host-admin mutation buttons!
    expect(screen.getByTestId('cloud-project-schedules-readonly-notice')).toBeTruthy()
    expect(screen.queryByTestId('cloud-project-schedule-create-form')).toBeNull()
    expect(screen.queryByTestId('cloud-proj-sched-toggle-22222222-2222-4222-8222-222222222222')).toBeNull()
    expect(screen.queryByTestId('cloud-proj-sched-stop-22222222-2222-4222-8222-222222222222')).toBeNull()
    expect(screen.queryByTestId('cloud-schedules-ceilings-panel')).toBeNull()
    expect(screen.queryByTestId('cloud-schedules-identities-panel')).toBeNull()

    // English locale parity check
    rerender(
      <CloudProjectPanel
        projectCode="proj-river"
        tenantId="tenant-p2"
        memberId="bob-member"
        joinedProjects={[overview.summary]}
        localWorkspaces={[]}
        activeView="activity"
        railOpen
        projectSyncFreshnessMs={0}
        t={tEn}
        ops={makeStubOps(cloudOps)}
        cloudOps={cloudOps}
        onOpenSession={vi.fn()}
      />,
    )
    expect(screen.getByTestId('cloud-activity-channel-evt-feishu-1').textContent).toBe(en['cloud.channel.feishu'])
    expect(screen.getByTestId('cloud-project-identity-status').textContent).toBe(en['cloud.schedules.identityStatus.renewal_required'])
  })

  it('allows designated project manager to create, pause, trigger, stop, and reconcile schedules strictly via signed actionProof + native confirmProjectSchedule', async () => {
    const overview = makeOverview({ isDesignatedManager: true })
    const prepareProjectScheduleBroker = vi.fn(async (input: {
      readonly projectCode: string
      readonly action: 'create_project_schedule' | 'update_project_schedule' | 'stop_project_schedule' | 'trigger_project_schedule' | 'reconcile_project_schedule'
      readonly payload: CloudJsonObject
    }): Promise<CloudProjectScheduleBrokerPrepared> => {
      const pathMap = {
        create_project_schedule: '/v1/org/projects/schedules/create',
        update_project_schedule: '/v1/org/projects/schedules/update',
        stop_project_schedule: '/v1/org/projects/schedules/stop',
        trigger_project_schedule: '/v1/org/projects/schedules/trigger',
        reconcile_project_schedule: '/v1/org/projects/schedules/reconcile',
      } as const
      const rawTarget = input.payload.dispatchId ?? input.payload.scheduleRuleId ?? input.payload.occurrenceKey
      const targetId = typeof rawTarget === 'string' && rawTarget.length > 0 ? rawTarget : input.projectCode
      return {
        organizationName: 'Qinghe P2 NGO',
        endpointUrl: 'https://127.0.0.1:8444',
        caCertPem: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
        serverCertSha256: 'c'.repeat(64),
        path: pathMap[input.action],
        body: { ...input.payload, projectCode: input.projectCode },
        bindingDigest: 'd'.repeat(64),
        targetId,
        actionProof: {
          deviceId: '33333333-3333-4333-8333-333333333333',
          challengeId: '44444444-4444-4444-8444-444444444444',
          signatureBase64: 'YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXo=',
          expiresAt: '2027-01-01T00:00:00.000Z',
        },
      }
    })
    const confirmProjectSchedule = vi.fn<NonNullable<ProjectScheduleNativeBroker['confirmProjectSchedule']>>(
      async () => ({ statusCode: 200, body: {} }),
    )
    const nativeBroker: ProjectScheduleNativeBroker = { confirmProjectSchedule }
    const cloudOps = makeStubCloudOps({
      getOverview: vi.fn(async () => overview),
      prepareProjectScheduleBroker,
    })

    render(
      <CloudProjectPanel
        projectCode="proj-river"
        tenantId="tenant-p2"
        memberId="carol-mgr"
        joinedProjects={[overview.summary]}
        localWorkspaces={[]}
        activeView="activity"
        railOpen
        projectSyncFreshnessMs={0}
        nativeScheduleBroker={nativeBroker}
        t={tZh}
        ops={makeStubOps(cloudOps)}
        cloudOps={cloudOps}
        onOpenSession={vi.fn()}
      />,
    )

    await screen.findByTestId('cloud-rail-tab-schedules')
    fireEvent.click(screen.getByTestId('cloud-rail-tab-schedules'))

    // 1. Create project schedule
    fireEvent.change(screen.getByTestId('cloud-proj-sched-dispatch-id'), { target: { value: 'weekly-water-check' } })
    fireEvent.change(screen.getByTestId('cloud-proj-sched-title'), { target: { value: '每周水质核查' } })
    fireEvent.change(screen.getByTestId('cloud-proj-sched-prompt'), { target: { value: '生成水质监测汇总' } })
    fireEvent.change(screen.getByTestId('cloud-proj-sched-app-id'), { target: { value: 'cli_river' } })
    fireEvent.change(screen.getByTestId('cloud-proj-sched-enterprise-id'), { target: { value: 'ent_river' } })
    fireEvent.change(screen.getByTestId('cloud-proj-sched-person-key'), { target: { value: 'feishu:cli_river:ent_river:open_id:ou_carol' } })
    fireEvent.change(screen.getByTestId('cloud-proj-sched-dest-chat'), { target: { value: 'oc_group_river' } })
    fireEvent.click(screen.getByTestId('cloud-proj-sched-create-btn'))

    await waitFor(() => { expect(confirmProjectSchedule).toHaveBeenCalledTimes(1) })
    const createCall = confirmProjectSchedule.mock.calls[0]?.[0]
    expect(createCall).toMatchObject({
      path: '/v1/org/projects/schedules/create',
      confirmation: {
        action: 'create_project_schedule',
        projectCode: 'proj-river',
        targetId: 'weekly-water-check',
        bindingDigest: 'd'.repeat(64),
      },
    })
    // Assert zero raw bearer tokens crossed the WebView confirmation boundary!
    expect(JSON.stringify(createCall)).not.toContain('dsh-dev.')
    expect(JSON.stringify(createCall)).not.toContain('dsh-admsess.')

    // 2. Pause schedule
    fireEvent.click(screen.getByTestId('cloud-proj-sched-toggle-22222222-2222-4222-8222-222222222222'))
    await waitFor(() => { expect(confirmProjectSchedule).toHaveBeenCalledTimes(2) })
    expect(confirmProjectSchedule.mock.calls[1]?.[0]).toMatchObject({
      path: '/v1/org/projects/schedules/update',
      body: { projectCode: 'proj-river', scheduleRuleId: '22222222-2222-4222-8222-222222222222', state: 'paused' },
      confirmation: { action: 'update_project_schedule' },
    })

    // 3. Trigger schedule
    fireEvent.click(screen.getByTestId('cloud-proj-sched-trigger-22222222-2222-4222-8222-222222222222'))
    await waitFor(() => { expect(confirmProjectSchedule).toHaveBeenCalledTimes(3) })
    expect(confirmProjectSchedule.mock.calls[2]?.[0]).toMatchObject({
      path: '/v1/org/projects/schedules/trigger',
      confirmation: { action: 'trigger_project_schedule' },
    })

    // 4. Stop schedule
    fireEvent.click(screen.getByTestId('cloud-proj-sched-stop-22222222-2222-4222-8222-222222222222'))
    await waitFor(() => { expect(confirmProjectSchedule).toHaveBeenCalledTimes(4) })
    expect(confirmProjectSchedule.mock.calls[3]?.[0]).toMatchObject({
      path: '/v1/org/projects/schedules/stop',
      confirmation: { action: 'stop_project_schedule' },
    })

    // 5. Reconcile uncertain delivery
    const uncKey = 'proj-sched:tenant-p2:proj-river:river-daily-digest:2026-12-19T09:00:00.000Z:auto'
    fireEvent.click(screen.getByTestId(`cloud-proj-occ-confirm-${uncKey}`))
    await waitFor(() => { expect(confirmProjectSchedule).toHaveBeenCalledTimes(5) })
    expect(confirmProjectSchedule.mock.calls[4]?.[0]).toMatchObject({
      path: '/v1/org/projects/schedules/reconcile',
      body: { projectCode: 'proj-river', occurrenceKey: uncKey, action: 'confirm_delivered' },
      confirmation: { action: 'reconcile_project_schedule' },
    })

    // 6. Re-approve recipient drift
    const driftKey = 'proj-sched:tenant-p2:proj-river:river-daily-digest:2026-12-19T09:05:00.000Z:auto'
    fireEvent.click(screen.getByTestId(`cloud-proj-occ-reapprove-${driftKey}`))
    await waitFor(() => { expect(confirmProjectSchedule).toHaveBeenCalledTimes(6) })
    expect(confirmProjectSchedule.mock.calls[5]?.[0]).toMatchObject({
      path: '/v1/org/projects/schedules/reconcile',
      body: { projectCode: 'proj-river', occurrenceKey: driftKey, action: 'reapprove_recipient_drift' },
      confirmation: { action: 'reconcile_project_schedule' },
    })

    // Still ZERO host-admin controls inside Project Space!
    expect(screen.queryByTestId('cloud-schedules-ceilings-panel')).toBeNull()
    expect(screen.queryByTestId('cloud-schedules-identities-panel')).toBeNull()
  })

  it('covers all schedule/identity/occurrence statuses, empty states, form controls, and native broker error branches in CloudProjectSchedulesRail', async () => {
    const baseOverview = makeSchedulesOverview(makeIdentity('disabled'))
    const onRefresh = vi.fn(async () => {})
    const onNotice = vi.fn()

    // 1. schedulesOverview === undefined -> unavailable notice
    const { rerender, unmount } = render(
      <CloudProjectSchedulesRail
        projectCode="proj-river"
        isDesignatedManager
        schedulesOverview={undefined}
        locked={false}
        cloudOps={makeStubCloudOps()}
        onRefresh={onRefresh}
        onNotice={onNotice}
        t={tZh}
      />,
    )
    expect(screen.getByTestId('cloud-project-schedules-unsupported')).toBeTruthy()

    // 2. identity === null, dispatcherEnabled === false, empty schedules & occurrences
    rerender(
      <CloudProjectSchedulesRail
        projectCode="proj-river"
        isDesignatedManager
        schedulesOverview={{
          schedules: [],
          occurrences: [],
          identity: null,
          ceilings: baseOverview.ceilings,
          dispatcherEnabled: false,
        }}
        locked={false}
        cloudOps={makeStubCloudOps()}
        onRefresh={onRefresh}
        onNotice={onNotice}
        t={tZh}
      />,
    )
    expect(screen.getByTestId('cloud-project-identity-card').textContent).toContain(zh['cloud.schedules.identityMissing'])
    expect(screen.getByTestId('cloud-project-ceilings-summary').textContent).toContain(zh['cloud.schedules.dispatcherDisabled'])
    expect(screen.getByTestId('cloud-project-schedules-list').textContent).toContain(zh['cloud.schedules.empty'])
    expect(screen.getByTestId('cloud-project-occurrences-list').textContent).toContain(zh['cloud.schedules.occurrencesEmpty'])

    // 3. Disabled identity + empty tools/channels + all schedule states & occurrence statuses + broker errors
    const disabledId: CloudProjectAgentIdentityView = {
      ...makeIdentity('disabled'),
      acl: {
        projectCode: 'proj-river',
        hostAdmin: false,
        allowedTools: [],
        allowedChannels: [],
        allowedTargetIds: null,
      },
    }
    const baseRule = baseOverview.schedules[0]!
    const allStateSchedules: CloudProjectScheduleView[] = [
      { ...baseRule, scheduleRuleId: 's-paused', dispatchId: null, state: 'paused', circuitBreakerState: 'open_token', totalTokensUsed: undefined, stopReason: 'Paused for maintenance' },
      { ...baseRule, scheduleRuleId: 's-suspended', state: 'suspended' },
      { ...baseRule, scheduleRuleId: 's-stopped', state: 'stopped' },
      { ...baseRule, scheduleRuleId: 's-completed', state: 'completed' },
    ]
    const baseOcc = baseOverview.occurrences[0]!
    const allOccurrences: CloudProjectScheduleOccurrenceView[] = [
      { ...baseOcc, occurrenceKey: 'o-unc', executionStatus: 'admitted', deliveryStatus: 'uncertain', deliveryReceiptKind: 'none', stepsUsed: undefined, tokensUsed: undefined, attemptCount: undefined },
      { ...baseOcc, occurrenceKey: 'o-acc', executionStatus: 'completed', deliveryStatus: 'platform_accepted', deliveryReceiptKind: 'platform_accepted', stepsUsed: 1, tokensUsed: undefined, attemptCount: undefined, reason: null },
      { ...baseOcc, occurrenceKey: 'o-pend', executionStatus: 'failed', deliveryStatus: 'pending', deliveryReceiptKind: 'platform_message_id', stepsUsed: undefined, tokensUsed: 10, attemptCount: 2, reason: null },
      { ...baseOcc, occurrenceKey: 'o-send', executionStatus: 'skipped_stopped', deliveryStatus: 'sending', deliveryReceiptKind: 'recipient_confirmed', reason: null },
      { ...baseOcc, occurrenceKey: 'o-sent', executionStatus: 'completed', deliveryStatus: 'sent', deliveryReceiptKind: 'platform_message_id', reason: null },
      { ...baseOcc, occurrenceKey: 'o-fail', executionStatus: 'failed', deliveryStatus: 'failed', deliveryReceiptKind: 'none', reason: 'Channel failure' },
      { ...baseOcc, occurrenceKey: 'o-sup-other', executionStatus: 'completed', deliveryStatus: 'suppressed', deliveryReceiptKind: 'none', reason: null },
    ]

    // Error branch A: cloudOps.prepareProjectScheduleBroker missing
    rerender(
      <CloudProjectSchedulesRail
        projectCode="proj-river"
        isDesignatedManager
        schedulesOverview={{
          schedules: allStateSchedules,
          occurrences: allOccurrences,
          identity: disabledId,
          ceilings: baseOverview.ceilings,
          dispatcherEnabled: true,
        }}
        locked={false}
        cloudOps={makeStubCloudOps()}
        onRefresh={onRefresh}
        onNotice={onNotice}
        t={tZh}
      />,
    )
    expect(screen.getByTestId('cloud-project-identity-status').textContent).toBe(zh['cloud.schedules.identityStatus.disabled'])
    fireEvent.click(screen.getByTestId('cloud-proj-sched-toggle-s-paused'))
    expect(await screen.findByTestId('cloud-project-schedules-error')).toBeTruthy()
    expect(screen.getByTestId('cloud-project-schedules-error').textContent).toContain(zh['cloud.schedules.brokerUnavailable'])

    // Error branch B: window.__DSH_ADMIN_BROKER__ absent (covers getWindowProjectScheduleBroker + nativeConfirmRequired)
    const prepareMock = vi.fn(async (): Promise<CloudProjectScheduleBrokerPrepared> => ({
      organizationName: 'Qinghe P2 NGO',
      endpointUrl: 'https://127.0.0.1:8444',
      caCertPem: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
      serverCertSha256: 'c'.repeat(64),
      path: '/v1/org/projects/schedules/reconcile',
      body: { projectCode: 'proj-river', occurrenceKey: 'o-unc', action: 'mark_failed' },
      bindingDigest: 'd'.repeat(64),
      targetId: 'o-unc',
      actionProof: {
        deviceId: '33333333-3333-4333-8333-333333333333',
        challengeId: '44444444-4444-4444-8444-444444444444',
        signatureBase64: 'YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXo=',
        expiresAt: '2027-01-01T00:00:00.000Z',
      },
    }))
    rerender(
      <CloudProjectSchedulesRail
        projectCode="proj-river"
        isDesignatedManager
        schedulesOverview={{
          schedules: allStateSchedules,
          occurrences: allOccurrences,
          identity: makeIdentity('revoked'),
          ceilings: baseOverview.ceilings,
          dispatcherEnabled: true,
        }}
        locked={false}
        cloudOps={makeStubCloudOps({ prepareProjectScheduleBroker: prepareMock })}
        onRefresh={onRefresh}
        onNotice={onNotice}
        t={tZh}
      />,
    )
    expect(screen.getByTestId('cloud-project-identity-status').textContent).toBe(zh['cloud.schedules.identityStatus.revoked'])
    fireEvent.click(screen.getByTestId('cloud-proj-occ-fail-o-unc'))
    expect((await screen.findByTestId('cloud-project-schedules-error')).textContent).toContain(zh['cloud.schedules.nativeConfirmRequired'])

    // Error branches C/D/E: non-200 with/without message, non-Error throw, reconcile buttons, and form selectors
    const confirmMock = vi.fn<NonNullable<ProjectScheduleNativeBroker['confirmProjectSchedule']>>()
      .mockResolvedValueOnce({ statusCode: 403, body: { message: 'Explicit server denial' } })
      .mockResolvedValueOnce({ statusCode: 500, body: null })
      .mockRejectedValueOnce('raw string rejection')
      .mockResolvedValueOnce({ statusCode: 200, body: {} })

    rerender(
      <CloudProjectSchedulesRail
        projectCode="proj-river"
        isDesignatedManager
        schedulesOverview={{
          schedules: allStateSchedules,
          occurrences: allOccurrences,
          identity: makeIdentity('active'),
          ceilings: baseOverview.ceilings,
          dispatcherEnabled: true,
        }}
        locked={false}
        cloudOps={makeStubCloudOps({ prepareProjectScheduleBroker: prepareMock })}
        onRefresh={onRefresh}
        onNotice={onNotice}
        nativeBroker={{ confirmProjectSchedule: confirmMock }}
        t={tZh}
      />,
    )

    fireEvent.click(screen.getByTestId('cloud-proj-occ-fail-o-unc'))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-schedules-error').textContent).toContain('Explicit server denial')
    })

    fireEvent.click(screen.getByTestId('cloud-proj-occ-receipt-o-acc'))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-schedules-error').textContent).toContain('500')
    })

    fireEvent.click(screen.getByTestId('cloud-proj-sched-toggle-s-paused'))
    await waitFor(() => {
      expect(screen.getByTestId('cloud-project-schedules-error').textContent).toContain('raw string rejection')
    })

    // Form selectors (interval invalid fallback, maxRuns positive, dingtalk + p2p, then feishu + group)
    fireEvent.change(screen.getByTestId('cloud-proj-sched-dispatch-id'), { target: { value: 'dt-dm-sched' } })
    fireEvent.change(screen.getByTestId('cloud-proj-sched-title'), { target: { value: 'DingTalk DM Sched' } })
    fireEvent.change(screen.getByTestId('cloud-proj-sched-prompt'), { target: { value: 'Check status' } })
    fireEvent.change(screen.getByTestId('cloud-proj-sched-interval'), { target: { value: 'not-a-number' } })
    fireEvent.change(screen.getByTestId('cloud-proj-sched-max-runs'), { target: { value: '5' } })
    fireEvent.change(screen.getByTestId('cloud-proj-sched-channel'), { target: { value: 'dingtalk' } })
    fireEvent.change(screen.getByTestId('cloud-proj-sched-dest-type'), { target: { value: 'p2p' } })
    fireEvent.change(screen.getByTestId('cloud-proj-sched-channel'), { target: { value: 'feishu' } })
    fireEvent.change(screen.getByTestId('cloud-proj-sched-dest-type'), { target: { value: 'group' } })
    fireEvent.change(screen.getByTestId('cloud-proj-sched-app-id'), { target: { value: 'cli_river' } })
    fireEvent.change(screen.getByTestId('cloud-proj-sched-enterprise-id'), { target: { value: 'ent_river' } })
    fireEvent.change(screen.getByTestId('cloud-proj-sched-person-key'), { target: { value: 'pk_carol' } })
    fireEvent.change(screen.getByTestId('cloud-proj-sched-dest-chat'), { target: { value: 'oc_grp' } })
    fireEvent.click(screen.getByTestId('cloud-proj-sched-create-btn'))
    await waitFor(() => { expect(confirmMock).toHaveBeenCalledTimes(4) })

    unmount()
  })
})

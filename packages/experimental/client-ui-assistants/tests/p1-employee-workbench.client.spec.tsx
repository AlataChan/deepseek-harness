// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import {
  AssistantConversationId,
  AssistantProfileId,
  type AssistantProfile,
  type CreateEmployeeScheduleRequest,
  type EmployeeScheduleItemView,
  type EmployeeSchedulePreview,
  type EmployeeWorkbenchSnapshot,
  type PreviewEmployeeScheduleRequest,
} from '@deepseek-ai/dsh-experimental-assistant-registry/types'
import { SessionId } from '@deepseek-ai/dsh-session'
import { AssistantDetailDrawer } from '../src/client/AssistantDetailDrawer.tsx'
import { EmployeeWorkbenchPanel, WORKBENCH_POLL_INTERVAL_MS } from '../src/client/EmployeeWorkbenchPanel.tsx'
import { en, zh } from '../src/client/locales.ts'
import { registerUi, type AssistantClientOps } from '../src/client/mount.ts'

const tZh = makeTranslate(zh)
const tEn = makeTranslate(en)
const contexts: Context[] = []

afterEach(async () => {
  vi.useRealTimers()
  cleanup()
  localStorage.clear()
  for (const ctx of contexts.splice(0)) {
    await ctx.fiber.dispose()
  }
})

function sampleProfile(overrides?: Partial<AssistantProfile>): AssistantProfile {
  return {
    id: AssistantProfileId('asst-p1-linxi'),
    name: '林溪',
    responsibility: '整理项目记录，起草周报',
    instructions: '整理事实要点',
    defaultModel: { provider: 'deepseek', model: 'deepseek-chat' },
    revision: 2,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  }
}

function sampleSnapshot(overrides?: Partial<EmployeeWorkbenchSnapshot>): EmployeeWorkbenchSnapshot {
  const profileId = overrides?.profileId ?? AssistantProfileId('asst-p1-linxi')
  return {
    profileId,
    fetchedAt: Date.now(),
    dispatchSuspended: false,
    pendingConfirmations: [
      {
        id: 'dec-1',
        kind: 'clarification',
        sessionId: SessionId('sess-clarify'),
        question: '是否纳入上周线下活动数据？',
        choicesCount: 2,
        createdAtUtc: '2026-12-23T01:00:00.000Z',
        expiresAtUtc: '2026-12-30T01:00:00.000Z',
        suspended: false,
      },
      {
        id: 'apr-1',
        kind: 'tool_approval',
        sessionId: SessionId('sess-approve'),
        toolName: 'shell_exec',
        reason: '需要执行导出脚本',
        askedAt: 200,
      },
    ],
    activeTasks: [
      {
        sessionId: SessionId('sess-running'),
        conversationId: AssistantConversationId('conv-run'),
        title: '周报汇总中',
        updatedAt: 300,
        cwd: '/projects/qinghe',
      },
    ],
    recentResults: [
      {
        sessionId: SessionId('sess-done'),
        conversationId: AssistantConversationId('conv-done'),
        title: '上周周报初稿',
        updatedAt: 250,
        cwd: '/projects/qinghe',
        source: 'conversation',
      },
    ],
    schedules: [
      {
        scheduleId: 'sched-1',
        profileId,
        title: '周五周报',
        prompt: '汇总本周项目进展',
        kind: 'weekly',
        status: 'active',
        timeZone: 'Asia/Shanghai',
        nextRunAt: '2026-12-25T09:00:00.000Z',
        workspacePath: '/projects/qinghe',
        destinationKind: 'new_once',
        updatedAt: 'rev-1',
      },
    ],
    access: {
      profileId,
      effectiveAllowedPaths: ['/projects/qinghe'],
      effectiveAllowedTools: ['read_file', 'write_file'],
      effectiveDisallowedTools: [],
      allowTerminal: false,
      allowSubagents: true,
      workspaceSessionBound: false,
      sessionTools: [],
      sessionSkills: [],
      skillsState: 'pre_launch_unverified',
      channels: [
        {
          channel: 'feishu',
          status: 'connected_not_routed',
          connected: true,
          routed: false,
          authorized: false,
          localSingleUserConnected: true,
        },
        {
          channel: 'dingtalk',
          status: 'authorized',
          connected: true,
          routed: true,
          authorized: true,
          routeOrigin: 'local_profile_binding',
        },
        {
          channel: 'wechat',
          status: 'deferred',
          connected: false,
          routed: false,
          authorized: false,
        },
      ],
    },
    orgHandoffs: [],
    ...overrides,
  }
}

describe('AI Employee P1 Workbench UI', () => {
  it('defaults drawer to settings tab (preserving actions slot) and switches to workbench with ordered sections', async () => {
    const profile = sampleProfile()
    const snapshot = sampleSnapshot({ profileId: profile.id })
    const loadWorkbench = vi.fn(async () => snapshot)
    const onOpenSession = vi.fn()
    const onClose = vi.fn()

    render(
      <AssistantDetailDrawer
        isOpen
        variant="directory"
        onClose={onClose}
        profile={profile}
        renderActions={() => <button type="button">发布为共享员工</button>}
        loadWorkbench={loadWorkbench}
        onOpenSession={onOpenSession}
        t={tZh}
      />,
    )

    // Defaults to Settings tab and keeps assistant-detail-actions-slot intact without calling workbench loader yet.
    expect(screen.getByTestId('assistant-detail-actions-slot')).toBeTruthy()
    expect(screen.getByTestId('employee-tab-settings').getAttribute('aria-selected')).toBe('true')
    expect(loadWorkbench).not.toHaveBeenCalled()

    // Switch to Workbench tab.
    fireEvent.click(screen.getByTestId('employee-tab-workbench'))
    await waitFor(() => {
      expect(screen.getByTestId('employee-workbench')).toBeTruthy()
    })

    // Confirm section order: confirmations -> active tasks -> recent results -> schedules -> access.
    const root = screen.getByTestId('employee-workbench')
    const sections = [...root.querySelectorAll('section[data-testid^="workbench-section-"]')]
      .map(el => el.getAttribute('data-testid'))
    expect(sections).toEqual([
      'workbench-section-confirmations',
      'workbench-section-active-tasks',
      'workbench-section-recent-results',
      'workbench-section-schedules',
      'workbench-section-access',
    ])

    // Durable clarification and live tool approval are visibly distinct.
    expect(screen.getByTestId('workbench-confirmation-clarification').textContent).toContain(zh.workbenchConfirmationClarification)
    expect(screen.getByTestId('workbench-confirmation-tool_approval').textContent).toContain(zh.workbenchConfirmationToolApproval)

    // Clicking an active confirmation rechecks fresh workbench, closes drawer, and opens its session.
    fireEvent.click(screen.getByTestId('workbench-open-confirmation-dec-1'))
    await waitFor(() => {
      expect(onOpenSession).toHaveBeenCalledWith(SessionId('sess-clarify'))
      expect(onClose).toHaveBeenCalled()
    })
  })

  it('prevents double-submission when clicking a stale confirmation that was resolved before action', async () => {
    const profile = sampleProfile()
    const initial = sampleSnapshot({ profileId: profile.id })
    const resolved = sampleSnapshot({ profileId: profile.id, pendingConfirmations: [] })
    const loadWorkbench = vi.fn()
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(resolved)
    const onOpenSession = vi.fn()

    render(
      <EmployeeWorkbenchPanel
        profileId={profile.id}
        loadWorkbench={loadWorkbench}
        onOpenSession={onOpenSession}
        t={tZh}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('workbench-open-confirmation-dec-1')).toBeTruthy()
    })

    fireEvent.click(screen.getByTestId('workbench-open-confirmation-dec-1'))
    await waitFor(() => {
      expect(screen.getByTestId('workbench-item-resolved-notice').textContent).toContain(zh.workbenchItemAlreadyResolved)
    })
    expect(onOpenSession).not.toHaveBeenCalled()
    expect(screen.queryByTestId('workbench-open-confirmation-dec-1')).toBeNull()
  })

  it('retains last confirmed snapshot as stale on refresh error and recovers on retry', async () => {
    const profile = sampleProfile()
    const first = sampleSnapshot({ profileId: profile.id })
    const second = sampleSnapshot({
      profileId: profile.id,
      recentResults: [{ sessionId: SessionId('sess-new'), title: '最新成果', updatedAt: 900, source: 'conversation' }],
    })
    const loadWorkbench = vi.fn()
      .mockResolvedValueOnce(first)
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce(second)

    render(
      <EmployeeWorkbenchPanel
        profileId={profile.id}
        loadWorkbench={loadWorkbench}
        t={tZh}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText('上周周报初稿')).toBeTruthy()
    })

    // Manual refresh fails -> keeps prior confirmed data and marks stale.
    fireEvent.click(screen.getByTestId('workbench-refresh-button'))
    await waitFor(() => {
      expect(screen.getByTestId('workbench-stale-banner')).toBeTruthy()
    })
    expect(screen.getByText('上周周报初稿')).toBeTruthy()

    // Retry recovers and clears stale banner.
    fireEvent.click(screen.getByTestId('workbench-retry-button'))
    await waitFor(() => {
      expect(screen.queryByTestId('workbench-stale-banner')).toBeNull()
      expect(screen.getByText('最新成果')).toBeTruthy()
    })
  })

  it('shows initial error state with working retry when first load fails', async () => {
    const profile = sampleProfile()
    const loadWorkbench = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(sampleSnapshot({ profileId: profile.id }))

    render(
      <EmployeeWorkbenchPanel
        profileId={profile.id}
        loadWorkbench={loadWorkbench}
        t={tEn}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('employee-workbench-error')).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId('workbench-retry-button'))
    await waitFor(() => {
      expect(screen.getByTestId('employee-workbench')).toBeTruthy()
    })
  })

  it('stops periodic refresh immediately when switching back to settings tab or closing drawer', async () => {
    vi.useFakeTimers()
    const profile = sampleProfile()
    const loadWorkbench = vi.fn(async () => sampleSnapshot({ profileId: profile.id }))

    const { rerender } = render(
      <AssistantDetailDrawer
        isOpen
        variant="directory"
        onClose={vi.fn()}
        profile={profile}
        loadWorkbench={loadWorkbench}
        initialTab="workbench"
        t={tZh}
      />,
    )

    await act(async () => {
      await Promise.resolve()
    })
    expect(loadWorkbench).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(WORKBENCH_POLL_INTERVAL_MS)
    })
    expect(loadWorkbench).toHaveBeenCalledTimes(2)

    // Switch back to settings tab -> polling stops.
    fireEvent.click(screen.getByTestId('employee-tab-settings'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WORKBENCH_POLL_INTERVAL_MS * 3)
    })
    expect(loadWorkbench).toHaveBeenCalledTimes(2)

    // Switch back to workbench, then close drawer -> polling stops again.
    fireEvent.click(screen.getByTestId('employee-tab-workbench'))
    await act(async () => {
      await Promise.resolve()
    })
    expect(loadWorkbench).toHaveBeenCalledTimes(3)

    rerender(
      <AssistantDetailDrawer
        isOpen={false}
        variant="directory"
        onClose={vi.fn()}
        profile={profile}
        loadWorkbench={loadWorkbench}
        initialTab="workbench"
        t={tZh}
      />,
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WORKBENCH_POLL_INTERVAL_MS * 3)
    })
    expect(loadWorkbench).toHaveBeenCalledTimes(3)
  })

  it('requires preview before enabling a schedule, invalidates preview on edit, and supports pause/resume/delete & uncertain badges', async () => {
    const profile = sampleProfile()
    const schedules: EmployeeScheduleItemView[] = [
      {
        scheduleId: 'sched-uncertain',
        profileId: profile.id,
        title: '晨会简报',
        prompt: '输出晨会简报',
        kind: 'daily',
        status: 'active',
        timeZone: 'Asia/Shanghai',
        nextRunAt: '2026-12-24T01:00:00.000Z',
        destinationKind: 'new_once',
        lastOutcome: 'uncertain',
        updatedAt: 'u-1',
      },
    ]
    const loadWorkbench = vi.fn(async () => sampleSnapshot({
      profileId: profile.id,
      dispatchSuspended: true,
      schedules: [...schedules],
    }))
    const onPreviewSchedule = vi.fn(async (req: PreviewEmployeeScheduleRequest): Promise<EmployeeSchedulePreview> => ({
      profileId: req.profileId,
      employeeName: profile.name,
      title: req.title,
      timeZone: 'timeZone' in req.timing ? req.timing.timeZone : 'UTC',
      nextRunAt: '2026-12-24T01:00:00.000Z',
      executionLocation: { kind: 'local_desktop', workspacePath: req.workspacePath },
      destination: {
        kind: req.destinationKind ?? 'new_once',
        employeeId: req.profileId,
        employeeName: profile.name,
      },
    }))
    const onCreateSchedule = vi.fn(async (req: CreateEmployeeScheduleRequest): Promise<EmployeeScheduleItemView> => {
      const created: EmployeeScheduleItemView = {
        scheduleId: 'sched-created',
        profileId: req.profileId,
        title: req.title,
        prompt: req.prompt,
        kind: req.timing.kind,
        status: 'active',
        timeZone: 'timeZone' in req.timing ? req.timing.timeZone : 'UTC',
        nextRunAt: '2026-12-24T01:00:00.000Z',
        workspacePath: req.workspacePath,
        destinationKind: req.destinationKind ?? 'new_once',
        updatedAt: 'u-2',
      }
      schedules.push(created)
      return created
    })
    const onSetScheduleActive = vi.fn(async (_pid, scheduleId: string, active: boolean) => {
      const idx = schedules.findIndex(s => s.scheduleId === scheduleId)
      const next: EmployeeScheduleItemView = { ...schedules[idx]!, status: active ? 'active' : 'paused' }
      schedules[idx] = next
      return next
    })
    const onDeleteSchedule = vi.fn(async (_pid, scheduleId: string) => {
      const idx = schedules.findIndex(s => s.scheduleId === scheduleId)
      if (idx >= 0) schedules.splice(idx, 1)
    })

    render(
      <EmployeeWorkbenchPanel
        profileId={profile.id}
        loadWorkbench={loadWorkbench}
        onPreviewSchedule={onPreviewSchedule}
        onCreateSchedule={onCreateSchedule}
        onSetScheduleActive={onSetScheduleActive}
        onDeleteSchedule={onDeleteSchedule}
        t={tZh}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('workbench-dispatch-suspended')).toBeTruthy()
      expect(screen.getByTestId('schedule-uncertain-badge')).toBeTruthy()
    })

    // Open schedule form: confirm button stays disabled until previewed.
    fireEvent.click(screen.getByTestId('workbench-new-schedule-toggle'))
    expect(screen.getByTestId('schedule-confirm-button').hasAttribute('disabled')).toBe(true)

    fireEvent.change(screen.getByTestId('schedule-title-input'), { target: { value: '每日进度整理' } })
    fireEvent.change(screen.getByTestId('schedule-prompt-input'), { target: { value: '整理今日更新' } })
    fireEvent.change(screen.getByTestId('schedule-frequency-select'), { target: { value: 'weekly' } })
    fireEvent.change(screen.getByTestId('schedule-weekday-select'), { target: { value: '5' } })
    fireEvent.change(screen.getByTestId('schedule-workspace-input'), { target: { value: '/projects/qinghe' } })
    fireEvent.change(screen.getByTestId('schedule-destination-select'), { target: { value: 'new' } })

    fireEvent.click(screen.getByTestId('schedule-preview-button'))
    await waitFor(() => {
      expect(screen.getByTestId('schedule-preview-card')).toBeTruthy()
      expect(screen.getByTestId('schedule-confirm-button').hasAttribute('disabled')).toBe(false)
    })

    // Editing any field invalidates the preview and disables Confirm & Enable again.
    fireEvent.change(screen.getByTestId('schedule-title-input'), { target: { value: '每周五进度整理' } })
    expect(screen.queryByTestId('schedule-preview-card')).toBeNull()
    expect(screen.getByTestId('schedule-confirm-button').hasAttribute('disabled')).toBe(true)

    // Re-preview and confirm.
    fireEvent.click(screen.getByTestId('schedule-preview-button'))
    await waitFor(() => {
      expect(screen.getByTestId('schedule-preview-card')).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId('schedule-confirm-button'))
    await waitFor(() => {
      expect(onCreateSchedule).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId('workbench-schedule-sched-created')).toBeTruthy()
    })

    // Pause and delete schedule.
    fireEvent.click(screen.getByTestId('schedule-toggle-sched-uncertain'))
    await waitFor(() => {
      expect(onSetScheduleActive).toHaveBeenCalledWith(profile.id, 'sched-uncertain', false, 'u-1')
    })

    fireEvent.click(screen.getByTestId('schedule-delete-sched-uncertain'))
    await waitFor(() => {
      expect(onDeleteSchedule).toHaveBeenCalledWith(profile.id, 'sched-uncertain', 'u-1')
      expect(screen.queryByTestId('workbench-schedule-sched-uncertain')).toBeNull()
    })
  })

  it('renders pre-launch vs verified skills and separates Feishu, DingTalk, and deferred WeChat states', async () => {
    const profile = sampleProfile()
    const preLaunch = sampleSnapshot({ profileId: profile.id })
    const postLaunch = sampleSnapshot({
      profileId: profile.id,
      access: {
        ...preLaunch.access,
        workspaceSessionBound: true,
        skillsState: 'ready',
        sessionTools: ['read_file', 'grep'],
        sessionSkills: [
          { name: 'ask-data', description: 'Table query' },
          { name: 'weekly-report', description: 'Weekly report' },
        ],
      },
    })
    const loadWorkbench = vi.fn()
      .mockResolvedValueOnce(preLaunch)
      .mockResolvedValueOnce(postLaunch)

    render(
      <EmployeeWorkbenchPanel
        profileId={profile.id}
        loadWorkbench={loadWorkbench}
        t={tZh}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('workbench-access-skills').textContent).toContain(zh.workbenchSkillsPreLaunchNotice)
    })

    // Feishu connected but not routed/authorized; DingTalk authorized; WeChat deferred.
    const feishu = screen.getByTestId('workbench-channel-feishu').textContent ?? ''
    expect(feishu).toContain(zh.workbenchChannelConnected)
    expect(feishu).toContain(zh.workbenchChannelNotRouted)
    expect(feishu).toContain(zh.workbenchChannelNotAuthorized)

    const dingtalk = screen.getByTestId('workbench-channel-dingtalk').textContent ?? ''
    expect(dingtalk).toContain(zh.workbenchChannelConnected)
    expect(dingtalk).toContain(zh.workbenchChannelRouted)
    expect(dingtalk).toContain(zh.workbenchChannelAuthorized)

    const wechat = screen.getByTestId('workbench-channel-wechat').textContent ?? ''
    expect(wechat).toContain(zh.workbenchChannelDeferred)

    // Refresh into verified bound session state.
    fireEvent.click(screen.getByTestId('workbench-refresh-button'))
    await waitFor(() => {
      expect(screen.getByTestId('workbench-access-skills').textContent).toContain('ask-data')
      expect(screen.getByTestId('workbench-access-skills').textContent).toContain('weekly-report')
    })
  })

  it('wires P1 workbench and schedule Remote methods through registerUi into directory and header slots', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    const registeredSlots: Array<{ name: string; inject: (...args: never[]) => unknown }> = []
    ctx.provide('locale', {
      register: () => () => {},
      bind: () => tZh,
    } as never)
    const openSession = vi.fn()
    ctx.provide('layout', { selectPanel: vi.fn() } as never)
    ctx.provide('uiWorkspace', { openSession, pickDirectory: vi.fn() } as never)
    ctx.provide('sessions', {
      list: createSnapshotStore<SessionListState>({
        phase: 'ready',
        ids: [],
        byId: {},
        projectionsBySession: {},
      }),
    } as never)
    ctx.provide('workspaces', {
      list: createSnapshotStore<WorkspaceSnapshot>({
        items: [],
        archivedSessionIds: [],
        pinnedSessionIds: [],
        state: 'idle',
        phase: 'ready',
        error: null,
      }),
    } as never)
    ctx.provide('slots', {
      inject: (_name: string, fn: () => unknown) => { fn(); return () => {} },
      register: (meta: { name: string; inject: (...args: never[]) => unknown }) => {
        registeredSlots.push(meta)
        return () => {}
      },
    } as never)

    const snapshot = sampleSnapshot()
    const ops: AssistantClientOps = {
      getEmployeeWorkbench: vi.fn(async () => snapshot),
      previewEmployeeSchedule: vi.fn(async (): Promise<EmployeeSchedulePreview> => ({
        profileId: snapshot.profileId,
        employeeName: '林溪',
        title: 'Daily',
        timeZone: 'UTC',
        nextRunAt: '2026-12-24T09:00:00.000Z',
        executionLocation: { kind: 'local_desktop' },
        destination: { kind: 'new_once', employeeId: snapshot.profileId, employeeName: '林溪' },
      })),
      createEmployeeSchedule: vi.fn(async () => snapshot.schedules[0]!),
      setEmployeeScheduleActive: vi.fn(async () => snapshot.schedules[0]!),
      deleteEmployeeSchedule: vi.fn(async () => {}),
    }

    registerUi(ctx, ops)

    const mainSlot = registeredSlots.find(s => s.name === 'main')
    const headerSlot = registeredSlots.find(s => s.name === 'conversation.session.header.actions')
    expect(mainSlot).toBeTruthy()
    expect(headerSlot).toBeTruthy()

    const mainInjected = mainSlot!.inject() as {
      loadWorkbench?: (id: AssistantProfileId) => Promise<EmployeeWorkbenchSnapshot>
      onPreviewSchedule?: (req: PreviewEmployeeScheduleRequest) => Promise<EmployeeSchedulePreview>
      onOpenSession?: (sessionId: SessionId) => void
    }
    expect(await mainInjected.loadWorkbench?.(snapshot.profileId)).toEqual(snapshot)
    mainInjected.onOpenSession?.(SessionId('sess-open'))
    expect(openSession).toHaveBeenCalledWith(SessionId('sess-open'))
  })

  it('handles one-shot schedule inputs, schedule errors, empty sections, and task/result navigation', async () => {
    const profile = sampleProfile()
    const onOpenSession = vi.fn()
    const onPreviewSchedule = vi.fn(async () => {
      throw new Error('invalid time')
    })
    const onSetScheduleActive = vi.fn(async () => {
      throw new Error('toggle failed')
    })
    const onDeleteSchedule = vi.fn(async () => {
      throw new Error('delete failed')
    })
    const snapshot = sampleSnapshot({
      profileId: profile.id,
      access: {
        ...sampleSnapshot().access,
        effectiveAllowedPaths: null,
        effectiveAllowedTools: null,
        allowTerminal: true,
        allowSubagents: false,
        skillsState: 'ready',
        sessionSkills: [],
        channels: [
          { channel: 'feishu', status: 'disconnected', connected: false, routed: false, authorized: false },
          { channel: 'wechat', status: 'deferred', connected: false, routed: false, authorized: false },
        ],
      },
    })

    render(
      <EmployeeWorkbenchPanel
        profileId={profile.id}
        loadWorkbench={vi.fn(async () => snapshot)}
        onPreviewSchedule={onPreviewSchedule}
        onCreateSchedule={vi.fn(async () => snapshot.schedules[0]!)}
        onSetScheduleActive={onSetScheduleActive}
        onDeleteSchedule={onDeleteSchedule}
        onOpenSession={onOpenSession}
        t={tZh}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('employee-workbench')).toBeTruthy()
    })

    // Click open-session buttons on active task & recent result.
    const openButtons = screen.getAllByText(zh.workbenchOpenSession)
    fireEvent.click(openButtons[0]!)
    fireEvent.click(openButtons[1]!)
    expect(onOpenSession).toHaveBeenCalledWith(SessionId('sess-running'))
    expect(onOpenSession).toHaveBeenCalledWith(SessionId('sess-done'))

    // Exercise one-shot date/time/timezone fields and error paths.
    fireEvent.click(screen.getByTestId('workbench-new-schedule-toggle'))
    fireEvent.change(screen.getByTestId('schedule-title-input'), { target: { value: '一次性检查' } })
    fireEvent.change(screen.getByTestId('schedule-prompt-input'), { target: { value: '核查数据' } })
    fireEvent.change(screen.getByTestId('schedule-frequency-select'), { target: { value: 'at' } })
    fireEvent.change(screen.getByTestId('schedule-date-input'), { target: { value: '2026-12-30' } })
    fireEvent.change(screen.getByTestId('schedule-time-input'), { target: { value: '10:30' } })
    fireEvent.change(screen.getByTestId('schedule-timezone-input'), { target: { value: 'Asia/Shanghai' } })
    fireEvent.click(screen.getByTestId('schedule-preview-button'))
    await waitFor(() => {
      expect(screen.getByText('invalid time')).toBeTruthy()
    })

    fireEvent.click(screen.getByTestId('schedule-toggle-sched-1'))
    await waitFor(() => {
      expect(screen.getByText(zh.operationFailed)).toBeTruthy()
    })
    fireEvent.click(screen.getByTestId('schedule-delete-sched-1'))
    await waitFor(() => {
      expect(onDeleteSchedule).toHaveBeenCalledTimes(1)
    })
  })
})

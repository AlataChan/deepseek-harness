// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import {
  AssistantProfileId,
  type EmployeeOrgHandoffRecord,
  type EmployeeWorkbenchSnapshot,
} from '@deepseek-ai/dsh-experimental-assistant-registry/types'
import { EmployeeWorkbenchPanel } from '../src/client/EmployeeWorkbenchPanel.tsx'
import { zh } from '../src/client/locales.ts'

const tZh = makeTranslate(zh)

afterEach(() => {
  cleanup()
})

describe('AI Employee P2 Workbench Organization Handoff Share Controls', () => {
  it('requires explicit share or withhold choice on completed org handoffs and updates state after action', async () => {
    const profileId = AssistantProfileId('asst-p2-linxi')
    let handoff: EmployeeOrgHandoffRecord = {
      handoffId: 'hnd-ui-1',
      organizationId: 'org-qinghe',
      requester: { memberId: 'member-alice' },
      assignee: { memberId: 'member-bob', employeeId: profileId },
      task: '整理第四季度项目成果',
      permittedInputs: [{ label: 'brief.md' }],
      resultDestination: { kind: 'project_publication', destinationId: 'project:proj-beta', projectCode: 'proj-beta' },
      deliveryKey: 'handoff:hnd-ui-1',
      state: 'completed_pending_share_choice',
      shareChoice: 'pending_choice',
      resultSummary: '三项核心成果已整理完成。',
      createdAt: 100,
      updatedAt: 200,
    }

    const loadWorkbench = vi.fn(async (): Promise<EmployeeWorkbenchSnapshot> => ({
      profileId,
      fetchedAt: Date.now(),
      dispatchSuspended: false,
      pendingConfirmations: [],
      activeTasks: [],
      recentResults: [],
      schedules: [],
      access: {
        profileId,
        effectiveAllowedTools: null,
        effectiveDisallowedTools: [],
        effectiveAllowedPaths: null,
        allowTerminal: true,
        allowSubagents: true,
        workspaceSessionBound: false,
        sessionTools: [],
        sessionSkills: [],
        skillsState: 'pre_launch_unverified',
        channels: [],
      },
      orgHandoffs: [handoff],
    }))

    const onResolveOrgHandoffShare = vi.fn(async (handoffId: string, choice: 'share' | 'withhold', orgId: string) => {
      handoff = {
        ...handoff,
        state: choice === 'share' ? 'delivered' : 'withheld',
        shareChoice: choice === 'share' ? 'explicitly_shared' : 'withheld',
      }
      expect(handoffId).toBe('hnd-ui-1')
      expect(orgId).toBe('org-qinghe')
      return { record: handoff, duplicateSuppressed: false }
    })

    render(
      <EmployeeWorkbenchPanel
        profileId={profileId}
        loadWorkbench={loadWorkbench}
        onResolveOrgHandoffShare={onResolveOrgHandoffShare}
        t={tZh}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('workbench-section-org-handoffs')).toBeTruthy()
    })
    expect(screen.getByTestId('workbench-handoff-hnd-ui-1').textContent).toContain('member-alice')
    expect(screen.getByTestId('workbench-handoff-hnd-ui-1').textContent).toContain('project:proj-beta')

    fireEvent.click(screen.getByTestId('handoff-share-hnd-ui-1'))
    await waitFor(() => {
      expect(onResolveOrgHandoffShare).toHaveBeenCalledWith('hnd-ui-1', 'share', 'org-qinghe')
      expect(screen.getByTestId('workbench-handoff-hnd-ui-1').textContent).toContain(zh.workbenchHandoffStateDelivered)
    })
    expect(screen.queryByTestId('handoff-share-hnd-ui-1')).toBeNull()
  })
})

// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { TeamView } from '@deepseek-ai/dsh-experimental-agent-team/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { TeamTopology, teamRoomCopy, type TeamTopologyCopy } from '../src/client/TeamTopology.tsx'
import type { TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team/client'
import { en, zh } from '../src/client/locales.ts'

const copy: TeamTopologyCopy = {
  settledTitle: zh.teamCompletedTitle, settledHint: zh.teamIdleHint,
  title: zh.topology, hint: zh.topologyHint, show: zh.topologyShow, hide: zh.topologyHide,
  empty: zh.topologyEmpty, edgeMessage: zh.topologyEdgeMessage, edgeTask: zh.topologyEdgeTask,
  leadRole: zh.topologyLead, workerRole: zh.topologyWorker, activityTitle: zh.topologyActivity,
  progress: (done, total) => `${done}/${total}`,
  themeTitle: zh.roomTheme, themeLabel: theme => ({ coastal: zh.roomCoastal, daylight: zh.roomDaylight, night: zh.roomNight })[theme],
  details: zh.roomMemberDetails, tasks: zh.roomMemberTasks, noTasks: zh.roomMemberNoTasks,
  motionReduce: zh.motionReduce, motionFull: zh.motionFull, memberStatus: key => zh[key],
  nextRoute: zh.squadNextRoute, lastActualRoute: zh.squadActualRoute, unknownRoute: zh.squadRouteUnknown,
}
const view: TeamView = {
  members: [
    { id: 'lead' as SessionId, name: 'lead', role: 'lead', status: 'inactive', diagnostics: [] },
    { id: 'writer' as SessionId, name: 'writer', role: 'teammate', status: 'running', diagnostics: [] },
  ],
  tasks: [], interactions: [],
}
const message = { id: 'message-1', from: 'lead', to: 'writer', kind: 'message' as const }

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  sessionStorage.clear()
})
afterEach(() => { cleanup(); vi.useRealTimers() })

it('updates built-in seat labels on locale change and keeps an unmarked member name', () => {
  const team: TeamView = {
    ...view,
    members: [
      { ...view.members[0]!, institutionSeat: 'lead' },
      { ...view.members[1]!, name: 'metric-checker', institutionSeat: 'metric-checker' },
      { ...view.members[1]!, id: 'reviewer' as SessionId, name: 'reviewer' },
    ],
    interactions: [{ ...message, to: 'metric-checker' }],
  }
  const { getByRole, rerender } = render(<TeamTopology view={team} copy={teamRoomCopy(makeTranslate(zh))} />)
  getByRole('button', { name: /^主控 ·/u })
  const seat = getByRole('button', { name: /^指标核对员 ·/u })
  fireEvent.click(seat)
  expect(seat.getAttribute('aria-pressed')).toBe('true')
  getByRole('button', { name: /^reviewer ·/u })

  rerender(<TeamTopology view={team} copy={teamRoomCopy(makeTranslate(en))} />)
  expect(getByRole('button', { name: /^Metric checker ·/u }).getAttribute('aria-pressed')).toBe('true')
  getByRole('button', { name: /^Lead ·/u })
  getByRole('button', { name: /^reviewer ·/u })
})

it('shows current running activity on open without animating historical messages or idle members', () => {
  const { container } = render(<TeamTopology view={{ ...view, interactions: [message] }} copy={copy} />)
  expect(container.querySelector('[data-status="running"]')?.className).toContain('topologyNodeActive')
  expect(container.querySelector('[data-status="inactive"]')?.className).not.toContain('topologyNodeActive')
  expect(container.querySelector('animateMotion')).toBeNull()
  expect(container.querySelector('[data-edge-kind="message"] > path')?.getAttribute('d')).toContain(' C ')
  expect(container.querySelector('[data-edge-kind="message"] > path')?.getAttribute('marker-end')).toContain('-message)')
})

it('keeps new message motion across a normal refresh and clears it at the bounded deadline', () => {
  const { container, rerender } = render(<TeamTopology view={view} copy={copy} />)
  rerender(<TeamTopology view={{ ...view, interactions: [message] }} copy={copy} />)
  expect(container.querySelector('animateMotion')).not.toBeNull()
  act(() => { vi.advanceTimersByTime(1500) })
  rerender(<TeamTopology view={{ ...view, interactions: [{ ...message }] }} copy={copy} />)
  expect(container.querySelector('animateMotion')).not.toBeNull()
  act(() => { vi.advanceTimersByTime(1100) })
  rerender(<TeamTopology view={{ ...view, interactions: [{ ...message }] }} copy={copy} />)
  expect(container.querySelector('animateMotion')).toBeNull()
})

it('briefly highlights an observed task completion and leaves past completions static', () => {
  const task = {
    id: 'sample-task' as TeamTaskId, revision: 1, subject: 'Sample task', description: '',
    status: 'in_progress' as const, blockedBy: [], writeScopes: [], ownerName: 'lead',
    ready: true, writeScopeWarnings: [],
  }
  const active = { ...view, tasks: [task] }
  const completed = { ...view, tasks: [{ ...task, revision: 2, status: 'completed' as const }] }
  const { container, rerender, unmount } = render(<TeamTopology view={active} copy={copy} />)
  const lead = container.querySelector('[data-role="lead"]')
  expect(lead?.querySelector('[data-room-activity="working"]')).not.toBeNull()
  rerender(<TeamTopology view={completed} copy={copy} />)
  expect(lead?.querySelector('[data-room-activity="completed"][data-room-recent]')).not.toBeNull()
  act(() => { vi.advanceTimersByTime(2300) })
  expect(lead?.querySelector('[data-room-recent]')).toBeNull()
  expect(lead?.querySelector('[data-room-activity="completed"]')).not.toBeNull()
  unmount()
  const reopened = render(<TeamTopology view={completed} copy={copy} />)
  expect(reopened.container.querySelector('[data-room-recent]')).toBeNull()
})

it('reduces motion immediately while retaining the visible running state', () => {
  const { container, rerender, getByRole } = render(<TeamTopology view={view} copy={copy} />)
  rerender(<TeamTopology view={{ ...view, interactions: [message] }} copy={copy} />)
  fireEvent.click(getByRole('button', { name: zh.motionReduce }))
  expect(container.querySelector('animateMotion')).toBeNull()
  expect(container.querySelector('section')?.dataset.reduceMotion).toBe('true')
  expect(container.querySelector('[data-status="running"]')?.className).toContain('topologyNodeActive')
})

it('keeps task dependencies static and releases its message timer when unmounted', () => {
  const { container, rerender, unmount } = render(<TeamTopology view={view} copy={copy} />)
  const baselineTimers = vi.getTimerCount()
  rerender(<TeamTopology view={{ ...view, interactions: [{ ...message, kind: 'task-dep' }] }} copy={copy} />)
  expect(container.querySelector('animateMotion')).toBeNull()
  unmount()
  expect(vi.getTimerCount()).toBe(baselineTimers)
})

it('uses the same character for each seat, member details and recent handoffs in every scene', () => {
  const { container, getByRole } = render(<TeamTopology view={{ ...view, interactions: [message] }} copy={copy} />)
  const artOf = (id: string): (string | null)[] => [...container.querySelectorAll(`[data-portrait-member-id="${id}"]`)]
    .map(element => element.getAttribute('data-room-character'))
  fireEvent.click(getByRole('button', { name: /^writer/ }))
  expect(artOf('lead')).toEqual(['host', 'host'])
  expect(artOf('writer')).toEqual(['curl', 'curl', 'curl'])
  const roomSeats = () => [...container.querySelectorAll('[data-room-seat]')].map(seat => ({
    position: seat.getAttribute('style'),
    pose: seat.querySelector('img')?.getAttribute('data-room-pose'),
    src: seat.querySelector('img')?.getAttribute('src'),
  }))
  const coastalSeats = roomSeats()
  expect(coastalSeats.map(seat => seat.pose)).toEqual(['coordinator', 'roundtable'])
  for (const theme of ['coastal', 'daylight', 'night']) {
    fireEvent.change(getByRole('combobox', { name: copy.themeTitle }), { target: { value: theme } })
    expect(artOf('writer')).toEqual(['curl', 'curl', 'curl'])
    expect(roomSeats()).toEqual(coastalSeats)
    expect(container.textContent).not.toContain('主理人')
  }
})

it('separates idle members from completed tasks and never marks a live team settled', () => {
  const done = { id: 'done' as TeamTaskId, revision: 1, subject: 'Done', description: '', status: 'completed' as const, blockedBy: [], writeScopes: [], writeScopeWarnings: [], ready: false }
  const idle = { ...view, members: view.members.map(member => ({ ...member, status: 'inactive' as const })), tasks: [done] }
  const { container, rerender, getByText, queryByText } = render(<TeamTopology view={idle} copy={copy} />)
  expect(getByText(zh.teamCompletedTitle)).toBeTruthy()
  expect(container.querySelectorAll('[data-state="idle"]')).toHaveLength(2)
  expect(container.querySelector('animateMotion')).toBeNull()
  rerender(<TeamTopology view={{ ...view, tasks: [done] }} copy={copy} />)
  expect(queryByText(zh.teamCompletedTitle)).toBeNull()
  rerender(<TeamTopology view={{ ...idle, tasks: [{ ...done, status: 'deleted' }] }} copy={copy} />)
  expect(queryByText(zh.teamCompletedTitle)).toBeNull()
  expect(container.querySelector('progress')).toBeNull()
})

it('seats the real roster and preserves each seat through reordering, renaming, joining and reopening', () => {
  const scientist = { ...view.members[1]!, id: 'scientist-id' as SessionId, name: 'researcher', description: '核对实验资料' }
  const roster = { ...view, members: [...view.members, scientist] }
  const { container, rerender, unmount } = render(<TeamTopology view={roster} copy={copy} />)
  const seat = (id: string) => container.querySelector(`[data-member-id="${id}"]`)
  expect(container.querySelectorAll('[data-room-seat]')).toHaveLength(3)
  const scientistSeat = seat(scientist.id)?.getAttribute('data-seat-index')
  expect(scientistSeat).toBeTruthy()
  const body = seat(scientist.id)?.querySelector('img')?.getAttribute('src')
  const newcomer = { ...scientist, id: 'newcomer' as SessionId, name: 'budget-reviewer' }
  rerender(<TeamTopology view={{ ...roster, members: [newcomer, { ...scientist, name: 'lab-reviewer' }, ...view.members.toReversed()] }} copy={copy} />)
  expect(seat(scientist.id)?.getAttribute('data-seat-index')).toBe(scientistSeat)
  expect(seat(scientist.id)?.textContent).toContain('lab-reviewer')
  expect(seat(scientist.id)?.querySelector('img')?.getAttribute('src')).toBe(body)
  fireEvent.click(seat(scientist.id)!)
  expect(container.querySelector('[data-room-details]')?.textContent).toContain(scientist.description)
  expect(container.querySelectorAll('[data-room-seat]')).toHaveLength(4)
  unmount()
  const reopened = render(<TeamTopology view={{ ...roster, members: [...roster.members].reverse() }} copy={copy} />)
  expect(reopened.container.querySelector(`[data-member-id="${scientist.id}"]`)?.getAttribute('data-seat-index')).toBe(scientistSeat)
})

it('expands table space for a larger roster and frees removed seats without moving remaining members', () => {
  const members = Array.from({ length: 12 }, (_, i) => ({ ...view.members[1]!, id: `worker-${i}` as SessionId, name: `worker-${i}` }))
  const { container, rerender } = render(<TeamTopology view={{ ...view, members: [view.members[0]!, ...members] }} copy={copy} />)
  expect(container.querySelectorAll('[data-room-seat]')).toHaveLength(13)
  const firstTable = [...container.querySelectorAll('[data-room-seat]')].slice(0, 6)
  expect(firstTable.map(seat => seat.querySelector('[data-room-character]')?.getAttribute('data-room-character')))
    .toEqual(['host', 'curl', 'bob', 'suit', 'glasses', 'hat'])
  expect(container.querySelectorAll('[data-room-table]')).toHaveLength(3)
  const original = container.querySelector('[data-member-id="worker-9"]')?.getAttribute('data-seat-index')
  rerender(<TeamTopology view={{ ...view, members: [view.members[0]!, ...members.slice(1)] }} copy={copy} />)
  expect(container.querySelector('[data-member-id="worker-0"]')).toBeNull()
  expect(container.querySelector('[data-member-id="worker-9"]')?.getAttribute('data-seat-index')).toBe(original)
  rerender(<TeamTopology view={{ members: [], tasks: [], interactions: [] }} copy={copy} />)
  expect(container.querySelectorAll('[data-room-seat]')).toHaveLength(0)
  expect(container.textContent).toContain(copy.empty)
})

it('renders only recent valid interaction routes and never repeats labels over the room', () => {
  const history = Array.from({ length: 20 }, (_, i) => ({ ...message, id: `message-${i}` }))
  const { container } = render(<TeamTopology view={{ ...view, interactions: [...history, { ...message, id: 'missing', to: 'absent-member' }] }} copy={copy} />)
  expect(container.querySelectorAll('[data-edge-kind="message"]')).toHaveLength(3)
  expect(container.querySelector('svg text')).toBeNull()
  expect(container.querySelector('animateMotion')).toBeNull()
})

it('ignores malformed stored seating rather than duplicating a real member', () => {
  sessionStorage.setItem('dsh.client.agent-team.seats:lead', JSON.stringify(['lead', 'writer', 'writer']))
  const { container } = render(<TeamTopology view={view} copy={copy} />)
  expect(container.querySelectorAll('[data-room-seat]')).toHaveLength(2)
  expect(container.querySelectorAll('[data-member-id="writer"]')).toHaveLength(1)
})

it('keeps the selected real member and seat while changing room scenes, including after reopening', () => {
  const { container, getByRole, unmount } = render(<TeamTopology view={view} copy={copy} />)
  const original = container.querySelector('[data-room-table]')?.getAttribute('src')
  fireEvent.click(getByRole('button', { name: /^writer/ }))
  fireEvent.change(getByRole('combobox', { name: zh.roomTheme }), { target: { value: 'night' } })
  expect(container.querySelector('[data-room-theme]')?.getAttribute('data-room-theme')).toBe('night')
  expect(container.querySelector('[data-room-table]')?.getAttribute('src')).not.toBe(original)
  expect(getByRole('button', { name: /^writer/ }).getAttribute('aria-pressed')).toBe('true')
  expect(container.querySelector('[data-room-details]')?.textContent).toContain('writer')
  unmount()
  expect(render(<TeamTopology view={view} copy={copy} />).container.querySelector('[data-room-theme="night"]')).not.toBeNull()
})

it('keeps the main-table whale mascot visible across all three room scenes (coastal, daylight, night)', () => {
  const { container, getByRole } = render(<TeamTopology view={view} copy={copy} />)
  const select = getByRole('combobox', { name: zh.roomTheme })
  for (const scene of ['coastal', 'daylight', 'night'] as const) {
    fireEvent.change(select, { target: { value: scene } })
    expect(container.querySelector('[data-room-theme]')?.getAttribute('data-room-theme')).toBe(scene)
    const mascots = container.querySelectorAll('[data-room-mascot]')
    expect(mascots).toHaveLength(1)
    expect(mascots[0]?.getAttribute('src')).toBeTruthy()
  }
})

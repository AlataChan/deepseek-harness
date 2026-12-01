// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type { InstitutionSquadView } from '@deepseek-ai/dsh-experimental-agent-team/client'
import { makeTranslate, RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import {
  InstitutionSquads, parseRoute, squadInitial, type InstitutionSquadsInjected, type InstitutionSquadsProps,
} from '../src/client/InstitutionSquads.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
})

const WORKSPACE = 'ws-1' as WorkspaceId
const LEAD = 'squad-lead' as SessionId

const documentSquad: InstitutionSquadView = {
  id: 'document',
  displayName: '文书组',
  displayNameEn: 'Document squad',
  established: false,
  seats: [
    { name: 'archivist', title: '资料员', titleEn: 'Archivist', duty: 'duty' },
    { name: 'drafter', title: '文书员', titleEn: 'Drafter', duty: 'duty' },
  ],
}

const catalog = {
  default: { provider: 'mock', model: 'mock' },
  routableProviders: ['mock'],
  groups: [{ id: 'mock', name: 'Mock', models: [{ id: 'fast', name: 'Fast' }] }],
  failures: [],
}

function remoteOk<T>(value: T) {
  return Promise.resolve({ ok: true as const, value })
}

function props(overrides: Partial<InstitutionSquadsInjected> & {
  workspaceId?: WorkspaceId | undefined
  rows?: InstitutionSquadView[]
} = {}): InstitutionSquadsProps {
  const rows = overrides.rows ?? [documentSquad, {
    ...documentSquad,
    id: 'case' as const,
    displayName: '案例组',
    displayNameEn: 'Case squad',
  }, {
    ...documentSquad,
    id: 'comms' as const,
    displayName: '传播部',
    displayNameEn: 'Comms squad',
  }]
  const injected: InstitutionSquadsInjected = {
    list: overrides.list ?? (() => remoteOk(rows)),
    updateSeat: overrides.updateSeat ?? (request => remoteOk(rows.map(row => (
      row.id === request.squadId
        ? {
          ...row,
          seats: row.seats.map(seat => seat.name === request.name
            ? {
              ...seat,
              ...request.provider === undefined ? {} : { provider: request.provider },
              ...request.model === undefined ? {} : { model: request.model },
            }
            : seat),
        }
        : row
    )))),
    models: overrides.models ?? (() => remoteOk(catalog)),
    startTask: overrides.startTask ?? (() => remoteOk({
      sessionId: LEAD,
      squadId: 'document' as const,
      members: [],
    })),
    ...(overrides.openSquad === undefined ? {} : { openSquad: overrides.openSquad }),
    ...(overrides.storage === undefined ? {} : { storage: overrides.storage }),
    openSession: overrides.openSession ?? vi.fn(),
  }
  return {
    t: makeTranslate(zh),
    ...overrides.workspaceId === undefined && !('workspaceId' in overrides)
      ? { workspaceId: WORKSPACE }
      : overrides.workspaceId === undefined ? {} : { workspaceId: overrides.workspaceId },
    ...injected,
  } as InstitutionSquadsProps
}

describe('InstitutionSquads', () => {
  it('starts a temporary task without a selected workspace', async () => {
    const startTask = vi.fn(() => remoteOk({ sessionId: LEAD, squadId: 'document' as const, members: [] }))
    const openSession = vi.fn()
    render(<InstitutionSquads {...props({ workspaceId: undefined, startTask, openSession })} />)
    await waitFor(() => { expect(screen.getByText('文书组')).toBeTruthy() })
    expect(screen.getByText('案例组')).toBeTruthy()
    expect(screen.getByText('传播部')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('文书组'))
    await waitFor(() => { expect(openSession).toHaveBeenCalledWith(LEAD) })
    expect(startTask).toHaveBeenCalledWith({ squadId: 'document' })
  })

  it('opens a separate task every time the same squad is selected', async () => {
    const next = 'next-task' as SessionId
    const startTask = vi.fn<InstitutionSquadsInjected['startTask']>()
      .mockImplementationOnce(() => remoteOk({ sessionId: LEAD, squadId: 'document', members: [] }))
      .mockImplementationOnce(() => remoteOk({ sessionId: next, squadId: 'document', members: [] }))
    const openSession = vi.fn()
    render(<InstitutionSquads {...props({ startTask, openSession })} />)
    await waitFor(() => { expect(screen.getByLabelText('文书组')).toBeTruthy() })
    fireEvent.click(screen.getByLabelText('文书组'))
    await waitFor(() => { expect(openSession).toHaveBeenCalledWith(LEAD) })
    fireEvent.click(screen.getByLabelText('文书组'))
    await waitFor(() => { expect(openSession).toHaveBeenLastCalledWith(next) })
    expect(startTask).toHaveBeenCalledTimes(2)
    expect(startTask).toHaveBeenLastCalledWith({ squadId: 'document', workspaceId: WORKSPACE })
  })

  it('writes a seat model into the catalog from the expanded roster', async () => {
    const updateSeat = vi.fn((request: { name: string }) => remoteOk([{
      ...documentSquad,
      seats: documentSquad.seats.map(seat => seat.name === request.name
        ? { ...seat, provider: 'mock', model: 'fast' }
        : seat),
    }]))
    render(<InstitutionSquads {...props({ updateSeat, rows: [documentSquad] })} />)
    await waitFor(() => { expect(screen.getByText('编制座位')).toBeTruthy() })
    fireEvent.click(screen.getByText('编制座位'))
    fireEvent.click(screen.getByText('编制座位'))
    fireEvent.click(screen.getByText('编制座位'))
    const select = screen.getAllByRole('combobox')[0]
    fireEvent.change(select!, { target: { value: 'fast' } })
    fireEvent.change(select!, { target: { value: ':solo' } })
    fireEvent.change(select!, { target: { value: '' } })
    fireEvent.change(select!, { target: { value: 'mock:fast' } })
    await waitFor(() => { expect(updateSeat).toHaveBeenCalledWith({
      squadId: 'document',
      name: 'archivist',
      workspaceId: WORKSPACE,
      provider: 'mock',
      model: 'fast',
    }) })
  })

  it('surfaces a list failure and returns ? for an empty avatar', async () => {
    render(<InstitutionSquads {...props({
      list: () => Promise.resolve({
        ok: false as const,
        error: new RemoteError('gateway/internal', 'offline', {}),
      }),
    })} />)
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('offline') })
    expect(squadInitial('')).toBe('?')
    expect(squadInitial('文书组')).toBe('文')
    expect(parseRoute('')).toEqual({})
    expect(parseRoute('fast')).toEqual({ model: 'fast' })
    expect(parseRoute(':solo')).toEqual({ model: ':solo' })
    expect(parseRoute('mock:fast')).toEqual({ provider: 'mock', model: 'fast' })
  })

  it('surfaces task creation and seat-update failures', async () => {
    const remoteFailure = render(<InstitutionSquads {...props({
      startTask: () => Promise.resolve({
        ok: false as const,
        error: new RemoteError('gateway/internal', 'task failed', {}),
      }),
    })} />)
    await waitFor(() => { expect(screen.getByLabelText('文书组')).toBeTruthy() })
    fireEvent.click(screen.getByLabelText('文书组'))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('task failed') })
    remoteFailure.unmount()

    const thrown = render(<InstitutionSquads {...props({
      startTask: () => Promise.reject(new Error('create failed')),
    })} />)
    await waitFor(() => { expect(screen.getByLabelText('文书组')).toBeTruthy() })
    fireEvent.click(screen.getByLabelText('文书组'))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('create failed') })
    thrown.unmount()

    const thrownText = render(<InstitutionSquads {...props({
      startTask: () => Promise.reject('bare-reject'),
    })} />)
    await waitFor(() => { expect(screen.getByLabelText('文书组')).toBeTruthy() })
    fireEvent.click(screen.getByLabelText('文书组'))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('bare-reject') })
    thrownText.unmount()

    const updateFail = render(<InstitutionSquads {...props({
      rows: [documentSquad],
      models: () => Promise.resolve({
        ok: false as const,
        error: new RemoteError('gateway/internal', 'models failed', {}),
      }),
      updateSeat: () => Promise.resolve({
        ok: false as const,
        error: new RemoteError('gateway/internal', 'seat failed', {}),
      }),
    })} />)
    await waitFor(() => { expect(screen.getByText('编制座位')).toBeTruthy() })
    fireEvent.click(screen.getByText('编制座位'))
    fireEvent.change(screen.getAllByRole('combobox')[0]!, { target: { value: 'fast' } })
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('seat failed') })
    fireEvent.change(screen.getAllByRole('combobox')[0]!, { target: { value: '' } })
    updateFail.unmount()
  })

  it('ignores a second dispatch while the first is in flight', async () => {
    const gate = Promise.withResolvers<Awaited<ReturnType<InstitutionSquadsInjected['startTask']>>>()
    const startTask = vi.fn(() => gate.promise)
    const openSession = vi.fn()
    render(<InstitutionSquads {...props({ startTask, openSession })} />)
    await waitFor(() => { expect(screen.getByLabelText('文书组')).toBeTruthy() })
    const dispatchButton = screen.getAllByRole('button', { name: '派新任务 →' })[0]!
    fireEvent.click(dispatchButton)
    await waitFor(() => { expect(screen.getByText('正在创建任务…')).toBeTruthy() })
    fireEvent.click(dispatchButton)
    fireEvent.click(screen.getByLabelText('文书组'))
    expect(startTask).toHaveBeenCalledTimes(1)
    gate.resolve({ ok: true, value: { sessionId: LEAD, squadId: 'document', members: [] } })
    await waitFor(() => { expect(openSession).toHaveBeenCalledWith(LEAD) })
  })

  it('keeps seat settings visible and starts a task despite historical workspace mismatch', async () => {
    const startTask = vi.fn(() => remoteOk({ sessionId: LEAD, squadId: 'case' as const, members: [] }))
    const openSession = vi.fn()
    const rows: InstitutionSquadView[] = [
      {
        id: 'document',
        displayName: '文书组',
        displayNameEn: 'Document squad',
        established: true,
        leadSessionId: LEAD,
        adoptedTeamId: 'team-doc',
        adoptionStatus: 'active',
        boundWorkspacePath: '/ws/a',
        boundWorkspaceTitle: '项目 A',
        workspaceAllowed: true,
        seats: [
          {
            name: 'archivist',
            title: '资料员',
            titleEn: 'Archivist',
            duty: 'duty',
            nextRoute: { provider: 'mock', model: 'fast' },
          },
          {
            name: 'drafter',
            title: '文书员',
            titleEn: 'Drafter',
            duty: 'duty',
            mode: 'fixed',
            provider: 'legacy-provider',
            model: 'removed-model',
            nextRoute: { provider: 'legacy-provider', model: 'removed-model' },
            lastActualRoute: { provider: 'freellmapi', model: 'auto' },
          },
        ],
      },
      {
        id: 'case',
        displayName: '案例组',
        displayNameEn: 'Case squad',
        established: true,
        leadSessionId: 'lead-case' as SessionId,
        boundWorkspacePath: '/ws/b',
        boundWorkspaceTitle: '其他项目 B',
        workspaceAllowed: false,
        seats: [{ name: 'notetaker', title: '记录整理员', titleEn: 'Notetaker', duty: 'duty' }],
      },
    ]
    render(<InstitutionSquads {...props({ rows, startTask, openSession })} />)
    await waitFor(() => { expect(screen.getByText('文书组')).toBeTruthy() })
    expect(screen.getByText('常设小队（2 支在编）')).toBeTruthy()
    expect(screen.queryByText(/该小队绑定于其他工作区/)).toBeNull()

    fireEvent.click(screen.getAllByText('编制座位')[0]!)
    const combos = screen.getAllByRole('combobox')
    expect((combos[0] as HTMLSelectElement).value).toBe('')
    expect((combos[1] as HTMLSelectElement).value).toBe('legacy-provider:removed-model')
    expect(screen.getByText(/未知/)).toBeTruthy()
    expect(screen.getByText(/freellmapi \/ auto/)).toBeTruthy()

    fireEvent.click(screen.getAllByRole('button', { name: '派新任务 →' })[1]!)
    await waitFor(() => { expect(startTask).toHaveBeenCalledWith({ squadId: 'case', workspaceId: WORKSPACE }) })
    expect(openSession).toHaveBeenCalledWith(LEAD)
  })

  it('persists fold state, renders seat-ordered portraits, and routes 进入现场 through Host openSquad', async () => {
    const store = new Map<string, string>()
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value) },
    }
    const openSquad = vi.fn()
      .mockResolvedValueOnce({ ok: false as const, error: new RemoteError('gateway/internal', 'TEAM_WORKSPACE_UNVERIFIED: wrong workspace', {}) })
      .mockResolvedValueOnce({ ok: true as const, value: { sessionId: LEAD, squadId: 'document' as const } })
    const openSession = vi.fn()
    const rows: InstitutionSquadView[] = [{
      id: 'document',
      displayName: '文书组',
      displayNameEn: 'Document squad',
      established: true,
      leadSessionId: LEAD,
      seats: [
        { name: 'archivist', title: '资料员', titleEn: 'Archivist', duty: 'duty' },
        { name: 'drafter', title: '文书员', titleEn: 'Drafter', duty: 'duty' },
        { name: 'metric-checker', title: '指标核对员', titleEn: 'Metric checker', duty: 'duty' },
        { name: 'reviewer', title: '审核员', titleEn: 'Reviewer', duty: 'duty' },
      ],
    }]

    const view = render(<InstitutionSquads {...props({ rows, openSquad, openSession, storage })} />)
    await waitFor(() => { expect(screen.getByText('常设小队（1 支在编）')).toBeTruthy() })

    // Seat-ordered TeamAvatar portraits match room slot characters 1..4: curl, bob, suit, glasses.
    const portraits = Array.from(view.container.querySelectorAll('[data-squad-roster="document"] img[data-room-character]'))
      .map(img => img.getAttribute('data-room-character'))
    expect(portraits).toEqual(['curl', 'bob', 'suit', 'glasses'])

    // 进入现场 defers workspace authority to Host openSquad: rejects cleanly on error, opens on ok.
    fireEvent.click(screen.getByRole('button', { name: '进入现场' }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('TEAM_WORKSPACE_UNVERIFIED') })
    expect(openSession).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '进入现场' }))
    await waitFor(() => { expect(openSession).toHaveBeenCalledWith(LEAD) })

    // Fold toggle persists dsh.agent-team.squads-folded.v1 and survives remount.
    const foldButton = screen.getByRole('button', { name: '收起小队' })
    expect(foldButton.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(foldButton)
    expect(store.get('dsh.agent-team.squads-folded.v1')).toBe('1')
    expect(screen.queryByText('文书组')).toBeNull()
    expect(screen.getByRole('button', { name: '展开小队' }).getAttribute('aria-expanded')).toBe('false')

    view.unmount()
    render(<InstitutionSquads {...props({ rows, openSquad, openSession, storage })} />)
    await waitFor(() => { expect(screen.getByText('常设小队（1 支在编）')).toBeTruthy() })
    expect(screen.queryByText('文书组')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '展开小队' }))
    expect(store.get('dsh.agent-team.squads-folded.v1')).toBe('0')
    expect(screen.getByText('文书组')).toBeTruthy()
  })

  it('uses authoritative activeRoster order, appearance, and Team Room seats while keeping configured previews for unstarted squads', async () => {
    const revId = 'session-rev' as SessionId
    const draftId = 'session-draft' as SessionId
    const archId = 'session-arch' as SessionId
    const leadId = 'session-doc-lead' as SessionId
    sessionStorage.setItem(
      `dsh.client.agent-team.seats:${leadId}`,
      JSON.stringify([leadId, revId, draftId, archId]),
    )
    const rows: InstitutionSquadView[] = [
      {
        id: 'document',
        displayName: '文书组',
        displayNameEn: 'Document squad',
        established: true,
        leadSessionId: leadId,
        workspaceAllowed: true,
        // Live order differs from static catalog order (reviewer -> drafter -> archivist),
        // reviewer/archivist carry non-default customized avatars, and only 3 seats are active.
        activeRoster: [
          { id: leadId, name: 'lead', role: 'lead', institutionSeat: 'lead' },
          {
            id: revId,
            name: 'reviewer',
            role: 'teammate',
            institutionSeat: 'reviewer',
            appearance: { id: 'profile-rev' as never, avatar: 'character:hat' },
          },
          {
            id: draftId,
            name: 'drafter',
            role: 'teammate',
            institutionSeat: 'drafter',
          },
          {
            id: archId,
            name: 'archivist',
            role: 'teammate',
            institutionSeat: 'archivist',
            appearance: { id: 'profile-arch' as never, avatar: 'character:host' },
          },
        ],
        seats: [
          { name: 'archivist', title: '资料员', titleEn: 'Archivist', duty: 'duty' },
          { name: 'drafter', title: '文书员', titleEn: 'Drafter', duty: 'duty' },
          { name: 'metric-checker', title: '指标核对员', titleEn: 'Metric checker', duty: 'duty' },
          { name: 'reviewer', title: '审核员', titleEn: 'Reviewer', duty: 'duty' },
        ],
      },
      {
        id: 'case',
        displayName: '案例组',
        displayNameEn: 'Case squad',
        established: false,
        seats: [
          { name: 'notetaker', title: '记录整理员', titleEn: 'Notetaker', duty: 'duty' },
          { name: 'redactor', title: '脱敏员', titleEn: 'Redactor', duty: 'duty' },
        ],
      },
    ]

    const view = render(<InstitutionSquads {...props({ rows })} />)
    await waitFor(() => { expect(screen.getByText('文书组')).toBeTruthy() })

    // Established squad derives active count (3, not 4) and renders live order, real IDs, and custom avatars.
    const docCard = view.container.querySelector('[data-squad-card="document"]')!
    expect(docCard.textContent).toContain('3 个座位')
    const docSeats = Array.from(docCard.querySelectorAll('[data-squad-seat]')).map(node => ({
      seat: node.getAttribute('data-squad-seat'),
      memberId: node.querySelector('img')?.getAttribute('data-portrait-member-id'),
      character: node.querySelector('img')?.getAttribute('data-room-character'),
    }))
    expect(docSeats).toEqual([
      { seat: 'reviewer', memberId: revId, character: 'hat' },
      { seat: 'drafter', memberId: draftId, character: 'bob' },
      { seat: 'archivist', memberId: archId, character: 'host' },
    ])

    // Unstarted squad without activeRoster keeps configured preview.
    const caseCard = view.container.querySelector('[data-squad-card="case"]')!
    expect(caseCard.textContent).toContain('2 个座位')
    const caseCharacters = Array.from(caseCard.querySelectorAll('img[data-room-character]'))
      .map(img => img.getAttribute('data-room-character'))
    expect(caseCharacters).toEqual(['curl', 'bob'])
    sessionStorage.clear()
  })

  it('shows zero active seats and no preview portraits for an established authorized squad with an empty activeRoster', async () => {
    const leadId = 'session-all-retired-lead' as SessionId
    const rows: InstitutionSquadView[] = [
      {
        id: 'document',
        displayName: '文书组',
        displayNameEn: 'Document squad',
        established: true,
        leadSessionId: leadId,
        workspaceAllowed: true,
        activeRoster: [
          { id: leadId, name: 'lead', role: 'lead', institutionSeat: 'lead' },
        ],
        seats: [
          { name: 'archivist', title: '资料员', titleEn: 'Archivist', duty: 'duty' },
          { name: 'drafter', title: '文书员', titleEn: 'Drafter', duty: 'duty' },
          { name: 'metric-checker', title: '指标核对员', titleEn: 'Metric checker', duty: 'duty' },
          { name: 'reviewer', title: '审核员', titleEn: 'Reviewer', duty: 'duty' },
        ],
      },
      {
        id: 'case',
        displayName: '案例组',
        displayNameEn: 'Case squad',
        established: false,
        seats: [
          { name: 'notetaker', title: '记录整理员', titleEn: 'Notetaker', duty: 'duty' },
          { name: 'redactor', title: '脱敏员', titleEn: 'Redactor', duty: 'duty' },
        ],
      },
    ]

    const view = render(<InstitutionSquads {...props({ rows })} />)
    await waitFor(() => { expect(screen.getByText('文书组')).toBeTruthy() })

    // Established all-retired squad does NOT revert to the 4-seat configured preview.
    const docCard = view.container.querySelector('[data-squad-card="document"]')!
    expect(docCard.textContent).toContain('0 个座位')
    expect(docCard.querySelector('[data-squad-roster="document"]')).toBeNull()
    expect(docCard.querySelectorAll('img[data-room-character]')).toHaveLength(0)

    // Genuinely unstarted squad still shows its configured preview.
    const caseCard = view.container.querySelector('[data-squad-card="case"]')!
    expect(caseCard.textContent).toContain('2 个座位')
    expect(Array.from(caseCard.querySelectorAll('img[data-room-character]'))
      .map(img => img.getAttribute('data-room-character'))).toEqual(['curl', 'bob'])
  })

  it('defaults unset seats to 跟随协调员, offers per-seat and team-level legacy recovery, forwards sourceSessionId, and opens 编制座位 on route rejection', async () => {
    const legacyRow: InstitutionSquadView = {
      id: 'document',
      displayName: '文书组',
      displayNameEn: 'Document squad',
      established: false,
      seats: [
        {
          name: 'archivist',
          title: '资料员',
          titleEn: 'Archivist',
          duty: 'duty',
          legacyRouteOverride: true,
          provider: 'legacy-prov',
          model: 'stale-403',
          catalogRoute: { provider: 'legacy-prov', model: 'stale-403' },
        },
        {
          name: 'drafter',
          title: '文书员',
          titleEn: 'Drafter',
          duty: 'duty',
          mode: 'fixed',
          provider: 'mock',
          model: 'fast',
          nextRoute: { provider: 'mock', model: 'fast', reasoningEffort: 'high' },
        },
        {
          name: 'metric-checker',
          title: '指标核对员',
          titleEn: 'Metric checker',
          duty: 'duty',
          mode: 'follow_coordinator',
        },
      ],
    }

    const updateSeat = vi.fn((request: { squadId: string; name: string; mode?: string }) => remoteOk([{
      ...legacyRow,
      seats: legacyRow.seats.map(seat => (
        seat.name === request.name && request.mode === 'follow_coordinator'
          ? { name: seat.name, title: seat.title, titleEn: seat.titleEn, duty: seat.duty, mode: 'follow_coordinator' as const }
          : seat
      )),
    }]))
    const startTask = vi.fn<InstitutionSquadsInjected['startTask']>()
      .mockResolvedValueOnce({
        ok: false,
        error: new RemoteError(
          'gateway/internal',
          'Unavailable seat route(s) for squad "document": archivist (资料员) [legacy-prov/stale-403]',
          {},
        ),
      })
      .mockResolvedValueOnce({
        ok: true,
        value: { sessionId: LEAD, squadId: 'document', members: [] },
      })
    const openSession = vi.fn()
    const homeSession = 'home-blank-session' as SessionId

    const view = render(
      <InstitutionSquads
        {...props({ rows: [legacyRow], updateSeat, startTask, openSession })}
        sessionId={homeSession}
      />,
    )
    await waitFor(() => { expect(screen.getByText('文书组')).toBeTruthy() })

    // 1. Clicking 派新任务 forwards sourceSessionId and auto-expands 编制座位 when route pre-flight rejects.
    fireEvent.click(screen.getByRole('button', { name: '派新任务 →' }))
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('archivist')
    })
    expect(startTask).toHaveBeenCalledWith({
      squadId: 'document',
      workspaceId: WORKSPACE,
      sourceSessionId: homeSession,
    })

    // 编制座位 auto-expanded showing legacy badge, unavailable hint, reasoningEffort, and recovery buttons.
    expect(screen.getByText('旧保存路线')).toBeTruthy()
    expect(screen.getByText(/mock \/ fast \(high\)/)).toBeTruthy()
    const resetAllBtn = view.container.querySelector('[data-squad-reset-follow="document"]') as HTMLButtonElement
    expect(resetAllBtn).not.toBeNull()
    expect(view.container.querySelector('[data-seat-reset-follow="archivist"]')).not.toBeNull()
    expect(view.container.querySelector('[data-seat-reset-follow="metric-checker"]')).toBeNull()

    // 2. Per-seat recovery button sends explicit follow_coordinator update.
    fireEvent.click(view.container.querySelector('[data-seat-reset-follow="archivist"]')!)
    await waitFor(() => {
      expect(updateSeat).toHaveBeenCalledWith({
        squadId: 'document',
        name: 'archivist',
        mode: 'follow_coordinator',
        workspaceId: WORKSPACE,
      })
    })

    // 3. Team-level recovery button resets remaining overridden seat (`drafter`) without touching already-following seats.
    updateSeat.mockClear()
    fireEvent.click(view.container.querySelector('[data-squad-reset-follow="document"]')!)
    await waitFor(() => {
      expect(updateSeat).toHaveBeenCalledTimes(1)
      expect(updateSeat).toHaveBeenCalledWith({
        squadId: 'document',
        name: 'drafter',
        mode: 'follow_coordinator',
        workspaceId: WORKSPACE,
      })
    })
  })
})

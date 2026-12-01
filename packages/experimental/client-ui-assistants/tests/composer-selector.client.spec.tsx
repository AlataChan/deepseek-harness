// @vitest-environment jsdom
/** Composer mode selector (`普通对话 | AI员工 | 常设团队`) on conversation.input.dock. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { SessionId } from '@deepseek-ai/dsh-session'
import { AssistantProfileId, TeamDefinitionId, type AssistantProfile, type TeamDefinition } from '@deepseek-ai/dsh-experimental-assistant-registry/types'
import { AssistantComposerSelector } from '../src/client/AssistantComposerSelector.tsx'
import { zh } from '../src/client/locales.ts'

const profile: AssistantProfile = { id: AssistantProfileId('writer'), name: '文书助理', responsibility: '写作', revision: 1, createdAt: 1, updatedAt: 1 }
const team: TeamDefinition = { id: TeamDefinitionId('writers'), name: '文书组', coordinatorProfileId: profile.id,
  seatIds: [], revision: 1, createdAt: 1, updatedAt: 1 }
const sid = SessionId('current')
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks() })

function fixture(identity: { profile?: AssistantProfile; team?: TeamDefinition } = { profile }) {
  const state = createSnapshotStore({ blank: true, running: false })
  return {
    t: makeTranslate(zh),
    sessionId: sid,
    sessionState: state,
    changes: { subscribe: (_fn: () => void) => () => {}, getSnapshot: () => 0 },
    loadProfiles: vi.fn(async () => [profile]),
    loadTeams: vi.fn(async () => [team]),
    loadIdentity: vi.fn(async () => identity),
    onStartChat: vi.fn(async () => {}),
    onOpenTeam: vi.fn(),
    onUseOrdinary: vi.fn(async () => {}),
    onManage: vi.fn(),
  }
}

describe('Composer mode pills (`普通对话 | AI员工 | 常设团队`)', () => {
  it('renders the three mode pills and hides duplicate right-hand summary in ordinary mode', async () => {
    const props = fixture({})
    render(<AssistantComposerSelector {...props} />)
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '普通对话' }).getAttribute('aria-pressed')).toBe('true')
    })
    expect(screen.getByRole('button', { name: 'AI员工' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '常设团队' })).toBeTruthy()
    expect(screen.queryByTestId('selector-current-name')).toBeNull()
    expect(screen.queryByText('展开头像')).toBeNull()
  })

  it('opens the chosen standing team from the 常设团队 menu and keeps Host-confirmed identity distinct', async () => {
    const props = fixture({ profile })
    render(<AssistantComposerSelector {...props} />)
    expect((await screen.findByTestId('selector-current-name')).textContent).toContain(profile.name)
    fireEvent.click(screen.getByRole('button', { name: '常设团队' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: team.name }))
    await waitFor(() => { expect(props.onOpenTeam).toHaveBeenCalledExactlyOnceWith(team.id) })
    expect(screen.getByTestId('selector-current-name').textContent).toContain(profile.name)
    expect(props.onStartChat).not.toHaveBeenCalled()
  })

  it('keeps the selected identity visible when changing AI employee fails', async () => {
    const props = fixture({ profile })
    props.onStartChat.mockRejectedValueOnce(new Error('Binding failed'))
    render(<AssistantComposerSelector {...props} />)
    await screen.findByTestId('selector-current-name')
    fireEvent.click(screen.getByRole('button', { name: 'AI员工' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: profile.name }))
    await waitFor(() => { expect(screen.getByRole('alert')).toBeTruthy() })
    expect(screen.getByTestId('selector-current-name').textContent).toContain(profile.name)
  })
})

describe('Selector lifecycle guards', () => {
  it('leaves ordinary mode unselected until Host identity resolves and does not wait for a stalled directory', async () => {
    const props = fixture({ profile })
    let resolve!: (value: { profile: AssistantProfile }) => void
    props.loadIdentity.mockImplementationOnce(() => new Promise((done) => { resolve = done }))
    props.loadTeams.mockImplementationOnce(() => new Promise(() => {}))
    render(<AssistantComposerSelector {...props} />)
    expect(screen.getByRole('button', { name: zh.selectorOrdinary }).getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByRole('button', { name: zh.selectorOrdinary }).hasAttribute('disabled')).toBe(true)
    resolve({ profile })
    await waitFor(() => { expect(screen.getByTestId('selector-current-name').textContent).toContain(profile.name) })
  })

  it('does not list archived or deleted assistants and teams', async () => {
    const props = fixture({ profile })
    props.loadProfiles.mockResolvedValue([profile, { ...profile, id: AssistantProfileId('archived'), name: 'Archived', archivedAt: 1 }])
    props.loadTeams.mockResolvedValue([team, { ...team, id: TeamDefinitionId('deleted'), name: 'Deleted', deletedAt: 1 }])
    render(<AssistantComposerSelector {...props} />)
    await waitFor(() => { expect(screen.getByTestId('selector-current-name').textContent).toContain(profile.name) })
    fireEvent.click(screen.getByRole('button', { name: 'AI员工' }))
    expect(screen.queryByRole('menuitem', { name: 'Archived' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '常设团队' }))
    expect(screen.queryByRole('menuitem', { name: 'Deleted' })).toBeNull()
  })

  it('disables identity-changing actions while a Session is running', async () => {
    const props = fixture({ profile })
    props.sessionState.set({ blank: false, running: true })
    render(<AssistantComposerSelector {...props} />)
    await waitFor(() => { expect(screen.getByTestId('selector-current-name').textContent).toContain(profile.name) })
    expect(screen.getByRole('button', { name: 'AI员工' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('button', { name: zh.startOrdinaryConversation }).hasAttribute('disabled')).toBe(true)
    expect(props.onStartChat).not.toHaveBeenCalled()
  })
})

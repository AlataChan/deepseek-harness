// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  AssistantProfileId,
  TeamDefinitionId,
  TeamSeatId,
  type AssistantProfile,
  type InstitutionSquadInspection,
  type TeamDefinition,
  type TeamSeat,
} from '@deepseek-ai/dsh-experimental-assistant-registry'
import { AssistantDirectory } from '../src/client/AssistantDirectory.tsx'
import { StandingTeamDock } from '../src/client/StandingTeamDock.tsx'
import { TeamEditorModal } from '../src/client/TeamEditorModal.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
})

describe('Institution unified directory, follow-coordinator editor, and failure propagation UI', () => {
  it('renders the three built-in squads cleanly without duplicates across adopted, adoptable, repair-needed, and unprovisioned states', async () => {
    const coordProfile: AssistantProfile = {
      id: AssistantProfileId('p-coord'),
      name: '文书协调员',
      responsibility: '统筹文书工作',
      revision: 1,
      defaultModel: { provider: 'mock', model: 'coord-m' },
      createdAt: 1,
      updatedAt: 1,
    }
    const adoptedTeam: TeamDefinition = {
      id: TeamDefinitionId('team-doc-1'),
      name: '文书组',
      coordinatorProfileId: coordProfile.id,
      leadSessionId: SessionId('lead-doc'),
      sharedWorkspaceId: 'ws-a',
      templateOrigin: 'document',
      seatIds: [],
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    }
    const inspections: InstitutionSquadInspection[] = [
      {
        squadId: 'document',
        displayName: '文书组',
        classification: 'adopted',
        reasons: [],
        leadSessionId: SessionId('lead-doc'),
        leadWorkspacePath: '/proj/alpha',
        leadWorkspaceTitle: '项目 Alpha',
        adoptedTeamId: adoptedTeam.id,
        adoptionStatus: 'active',
        seats: [],
      },
      {
        squadId: 'case',
        displayName: '案例组',
        classification: 'adoptable',
        reasons: [],
        leadSessionId: SessionId('lead-case'),
        leadWorkspacePath: '/proj/beta',
        leadWorkspaceTitle: '项目 Beta',
        seats: [
          {
            name: 'notetaker',
            title: '记录整理员',
            effectiveRoute: { provider: 'openrouter', model: 'next-b' },
            descriptorRoute: { provider: 'freellmapi', model: 'auto' },
            lastActualRoute: { provider: 'freellmapi', model: 'auto' },
            catalogRoute: { provider: 'openrouter', model: 'other' },
            pendingCatalogDiffers: true,
          },
        ],
      },
      {
        squadId: 'comms',
        displayName: '传播部',
        classification: 'unprovisioned',
        reasons: [],
        seats: [],
      },
    ]

    const onAdoptSquad = vi.fn(async () => {})
    const onCreateTeam = vi.fn(async () => {})
    render(
      <AssistantDirectory
        t={makeTranslate(zh)}
        usePanelInfo={() => { throw new Error('unused') }}
        useSessions={() => { throw new Error('unused') }}
        useSessionStatus={() => { throw new Error('unused') }}
        useSessionRetainInfo={() => { throw new Error('unused') }}
        useWorkspaces={() => { throw new Error('unused') }}
        useResource={() => { throw new Error('unused') }}
        loadProfiles={async () => [coordProfile]}
        loadTeams={async () => [adoptedTeam]}
        loadSeats={async () => []}
        loadModels={async () => [{ id: 'coord-m', name: 'coord-m', provider: 'mock' }]}
        loadInstitutionInspections={async () => inspections}
        onAdoptSquad={onAdoptSquad}
        onCreateTeam={onCreateTeam}
        onCreateProfile={async () => {}}
        onStartChat={async () => {}}
        onArchiveProfile={async () => {}}
        onUpdateProfile={async () => coordProfile}
      />,
    )

    await waitFor(() => { expect(screen.getByText('项目 Alpha', { exact: false })).toBeTruthy() })
    // 'document' is already adopted so it appears only once (no duplicate institution-squad-document card).
    expect(screen.queryByTestId('institution-squad-document')).toBeNull()
    expect(screen.getByText('已纳管')).toBeTruthy()

    // 'case' is adoptable: displays effective next route vs actual route comparison and explicit Adopt button.
    const caseCard = screen.getByTestId('institution-squad-case')
    expect(caseCard.textContent).toContain('openrouter/next-b')
    expect(caseCard.textContent).toContain('freellmapi/auto')
    expect(caseCard.textContent).toContain('freellmapi/auto')
    expect(caseCard.textContent).toContain('旧名册待比对: openrouter/other')
    fireEvent.click(screen.getByTestId('adopt-squad-case'))
    await waitFor(() => { expect(onAdoptSquad).toHaveBeenCalledWith('case') })

    // 'comms' is unprovisioned and offers Create from Template.
    expect(screen.getByTestId('institution-squad-comms')).toBeTruthy()
    expect(screen.getByTestId('create-template-comms')).toBeTruthy()
  })

  it('saves follow_coordinator route mode cleanly from TeamEditorModal and renders separate next/actual routes and 429 failure in StandingTeamDock', async () => {
    const coordProfile: AssistantProfile = {
      id: AssistantProfileId('p-coord'),
      name: '协调员',
      responsibility: '统筹',
      revision: 1,
      defaultModel: { provider: 'mock', model: 'lead-m' },
      createdAt: 1,
      updatedAt: 1,
    }
    const seatProfile: AssistantProfile = {
      id: AssistantProfileId('p-archivist'),
      name: '资料员',
      responsibility: '收材料',
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    }
    const team: TeamDefinition = {
      id: TeamDefinitionId('team-1'),
      name: '文书组',
      coordinatorProfileId: coordProfile.id,
      leadSessionId: SessionId('lead-1'),
      seatIds: [TeamSeatId('s-archivist')],
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    }
    const seat: TeamSeat = {
      id: TeamSeatId('s-archivist'),
      teamId: team.id,
      profileId: seatProfile.id,
      role: 'teammate',
      name: 'archivist',
      duty: '收材料',
      title: '资料员',
      routeMode: 'fixed',
      modelOverride: { provider: 'mock', model: 'seat-m' },
      runtimeInstances: [SessionId('child-1')],
      activeInstanceId: SessionId('child-1'),
      createdAt: 1,
      updatedAt: 1,
    }
    const onUpdateSeat = vi.fn(async () => {})
    const onSave = vi.fn(async () => {})
    const onClose = vi.fn()

    render(
      <TeamEditorModal
        t={makeTranslate(zh)}
        isOpen
        team={team}
        seats={[seat]}
        profiles={[coordProfile, seatProfile]}
        models={[
          { id: 'lead-m', name: 'lead-m', provider: 'mock' },
          { id: 'seat-m', name: 'seat-m', provider: 'mock' },
        ]}
        onClose={onClose}
        onSave={onSave}
        onUpdateSeat={onUpdateSeat}
      />,
    )

    fireEvent.change(screen.getByTestId('seat-model-select-archivist'), {
      target: { value: '__follow_coordinator__' },
    })
    fireEvent.click(screen.getByTestId('edit-team-save'))
    await waitFor(() => {
      expect(onUpdateSeat).toHaveBeenCalledWith(seat.id, {
        routeMode: 'follow_coordinator',
        modelOverride: null,
      })
    })
    cleanup()

    const followingSeat: TeamSeat = { ...seat, routeMode: 'follow_coordinator', modelOverride: undefined }
    render(
      <StandingTeamDock
        open
        team={team}
        seats={[followingSeat]}
        profiles={[coordProfile, seatProfile]}
        t={makeTranslate(zh)}
        onClose={vi.fn()}
        loadLiveView={async () => ({
          members: [
            {
              id: SessionId('lead-1'),
              name: 'lead',
              role: 'lead',
              status: 'inactive',
              nextRoute: { provider: 'mock', model: 'lead-m' },
              lastActualRoute: { provider: 'mock', model: 'lead-m' },
              diagnostics: [],
            },
            {
              id: SessionId('child-1'),
              name: 'archivist',
              role: 'teammate',
              status: 'inactive',
              nextRoute: { provider: 'mock', model: 'lead-m', source: 'follow_coordinator' },
              lastActualRoute: { provider: 'old', model: 'throttled', source: 'request-header' },
              execution: {
                phase: 'failed',
                turn: 2,
                error: { code: 'RATE_LIMIT', status: 429, message: 'Too many requests' },
              },
              result: {
                outcome: 'failed',
                code: 'RATE_LIMIT',
                status: 429,
                summary: '429 RATE_LIMIT: Too many requests',
              },
              diagnostics: ['429 RATE_LIMIT: Too many requests'],
            },
          ],
          tasks: [],
          interactions: [],
        })}
      />,
    )

    await waitFor(() => { expect(screen.getAllByRole('alert').length).toBeGreaterThan(0) })
    expect(screen.getAllByText(/mock \/ lead-m/).length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText(/old \/ throttled/)).toBeTruthy()
    expect(screen.getAllByText(/429 RATE_LIMIT: Too many requests/).length).toBeGreaterThan(0)
  })
})

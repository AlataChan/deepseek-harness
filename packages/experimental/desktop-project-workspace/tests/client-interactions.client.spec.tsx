// @vitest-environment jsdom
/**
 * Comprehensive mounted React interaction & edge-case tests for the Desktop
 * Project Space client modules (`ProjectPanelIcon`, `client/index`, `rpc-client`,
 * `RightConfigRail`, `PersistentComposer`, and `ProjectWorkbench`).
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactElement } from 'react'
import { Context } from '@deepseek-ai/cordis'
import type { IWorkspaces, WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { createSlotRenderer } from '@deepseek-ai/dsh-client-ui-renderer/src/client/scoped-slots.tsx'
import type { PropsRenderSlots, ScopedStandardSourceBinding, SlotScopeAdapter } from '@deepseek-ai/dsh-client-ui-slots'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  PROJECT_MENTION_ALIASES,
  ProjectActivityId,
  ProjectPlanCardId,
  parseProjectMentions,
} from '@deepseek-ai/dsh-experimental-project-workspace/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type { ProjectWorkspaceOverview } from '../src/remote-types.ts'
import {
  COMPOSER_MENTION_ALIASES,
  PersistentComposer,
  parseDraftMentions,
} from '../src/client/PersistentComposer.tsx'
import { nextGrantClockDelayMs } from '../src/client/grant-expiry.ts'
import { RightConfigRail } from '../src/client/RightConfigRail.tsx'
import {
  apply as applyProjectWorkspaceClient,
  createProjectWorkbenchOps,
  en,
  zh,
  formatLocalizedMentionToken,
  PROJECT_WORKSPACE_PANEL_ID,
  ProjectPanelIcon,
  ProjectWorkbenchRpcError,
  type ProjectWorkbenchOps,
} from '../src/client/index.ts'

afterEach(() => {
  cleanup()
})

function must<T>(value: T | undefined, label = 'item'): T {
  if (value === undefined) throw new Error(`Expected ${label} to be defined`)
  return value
}

function makeWs(id: string, title: string, path: string): WorkspaceView {
  return {
    workspaceId: brandString<WorkspaceId>(id),
    path,
    title,
    sessionIds: [],
    createdAt: '2026-12-17T00:00:00.000Z',
    updatedAt: '2026-12-17T00:00:00.000Z',
  }
}

function makeRichOverview(workspaceId: string, overrides?: Partial<ProjectWorkspaceOverview>): ProjectWorkspaceOverview {
  const wsId = brandString<WorkspaceId>(workspaceId)
  const sharedCard = {
    cardId: ProjectPlanCardId('card-1'),
    workspaceId: wsId,
    revision: 1,
    title: 'Alpha Card',
    description: 'Alpha description',
    status: 'todo' as const,
    priority: 'high' as const,
    position: 0,
    assigneeKind: 'unassigned' as const,
    assigneeId: null,
    assigneeLabel: null,
    isPrivate: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  }
  const privateCard = {
    cardId: ProjectPlanCardId('card-2'),
    workspaceId: wsId,
    revision: 2,
    title: 'Private Card',
    description: '',
    status: 'in_progress' as const,
    priority: 'low' as const,
    position: 0,
    assigneeKind: 'unassigned' as const,
    assigneeId: null,
    assigneeLabel: null,
    isPrivate: true,
    createdAt: 1_700_000_000_100,
    updatedAt: 1_700_000_000_100,
  }
  return {
    bundle: {
      workspaceId: wsId,
      title: 'Workspace One',
      workspacePath: '/tmp/ws-one',
      revision: 1,
      instructions: 'Initial instructions',
      knowledgeLibraryIds: ['lib-a', 'lib-missing-meta'],
      standingTeamId: null,
      skillNames: ['skill-a'],
      credentialRefs: [
        { kind: 'ref', identifier: 'EXISTING_REF', label: 'Existing Label', confirmedAt: 1 },
        { kind: 'key', identifier: 'provider/no-label', confirmedAt: 2 },
      ],
      planExportEnabled: true,
      planExportDigest: 'sha256:1',
      planExportRevision: 1,
      updatedAt: 1_700_000_000_000,
    },
    plan: {
      workspaceId: wsId,
      boardRevision: 2,
      audience: 'local-owner',
      planExportEnabled: true,
      planExportDigest: 'sha256:1',
      planExportRevision: 1,
      cards: [sharedCard, privateCard],
    },
    sharedPlan: {
      workspaceId: wsId,
      boardRevision: 2,
      audience: 'shared',
      planExportEnabled: true,
      planExportDigest: 'sha256:1',
      planExportRevision: 1,
      cards: [sharedCard],
    },
    activity: [
      {
        activityId: ProjectActivityId('act-1'),
        workspaceId: wsId,
        kind: 'plan_card_created',
        actor: 'local-owner',
        summary: 'Public act',
        isPrivate: false,
        createdAt: 1_700_000_000_000,
      },
      {
        activityId: ProjectActivityId('act-2'),
        workspaceId: wsId,
        kind: 'plan_card_created',
        actor: 'local-owner',
        summary: 'Private act',
        isPrivate: true,
        createdAt: 1_700_000_000_100,
      },
    ],
    sharedActivity: [
      {
        activityId: ProjectActivityId('act-1'),
        workspaceId: wsId,
        kind: 'plan_card_created',
        actor: 'local-owner',
        summary: 'Public act',
        isPrivate: false,
        createdAt: 1_700_000_000_000,
      },
    ],
    sessions: [
      {
        sessionId: SessionId('sess-shared'),
        workspaceId: wsId,
        title: 'Shared Session',
        isPrivate: false,
        bundleRevision: 1,
        createdAt: 1_700_000_000_000,
      },
      {
        sessionId: SessionId('sess-private'),
        workspaceId: wsId,
        title: 'Private Session',
        isPrivate: true,
        bundleRevision: 1,
        createdAt: 1_700_000_000_100,
      },
    ],
    sharedSessions: [
      {
        sessionId: SessionId('sess-shared'),
        workspaceId: wsId,
        title: 'Shared Session',
        isPrivate: false,
        bundleRevision: 1,
        createdAt: 1_700_000_000_000,
      },
    ],
    workspaceFiles: [
      { relativePath: 'docs', name: 'docs', kind: 'directory' },
      { relativePath: 'README.md', name: 'README.md', kind: 'file' },
    ],
    availableLibraries: [
      { id: 'lib-a', displayName: 'Library Alpha', documentCount: 3 },
      { id: 'lib-b', displayName: 'Library Beta', documentCount: 1 },
    ],
    availableTeams: [
      { id: 'document', name: 'Doc Squad', description: 'Docs' },
    ],
    availableSkills: [
      { name: 'skill-a', description: 'Skill A' },
      { name: 'skill-b', description: 'Skill B' },
    ],
    activeGrants: [
      {
        grantId: 'grant-ws',
        scope: 'workspace',
        mode: 'workspace-write',
        capabilities: ['filesystem'],
        workspaceId: wsId,
        grantedAt: Date.now() - 10_000,
        expiresAt: Date.now() + 900_000,
      },
      {
        grantId: 'grant-task',
        scope: 'task',
        mode: 'workspace-write',
        capabilities: ['command'],
        workspaceId: wsId,
        sessionId: SessionId('sess-shared'),
        grantedAt: Date.now() - 10_000,
        expiresAt: Date.now() + 900_000,
      },
    ],
    ...overrides,
  }
}

type FrameSlots = PropsRenderSlots<'main' | 'sidebar.panellist' | 'shell.overlay'>

function HostFrame({ renderSlot }: FrameSlots) {
  return (
    <div>
      {renderSlot('main', {}, { entryKey: PROJECT_WORKSPACE_PANEL_ID })}
    </div>
  )
}

function mountClient(options: {
  readonly locale?: 'en' | 'zh'
  readonly workspaces?: WorkspaceView[]
  readonly ops?: Partial<ProjectWorkbenchOps>
  readonly pickDirectory?: () => Promise<string | null>
  readonly createWorkspace?: (input: { readonly path: string }) => Promise<WorkspaceView>
  readonly openSession?: (id: SessionId) => void
} = {}) {
  const ctx = new Context()
  const locale = new LocaleRuntime(ctx)
  locale.setLocale(options.locale ?? 'en')
  ctx.provide('locale', locale)
  const slots = new SlotRegistry(ctx)
  slots.installLocale(locale)
  slots.install(createSlotRenderer())
  const emptyBinding: ScopedStandardSourceBinding = { key: '', ctx, hooks: {}, keyedHooks: {}, props: {} }
  const emptySource = { getSnapshot: () => emptyBinding, subscribe: () => () => {} }
  const scopeAdapter: SlotScopeAdapter = {
    current: emptySource,
    bindingSource: () => emptySource,
    renderArea: (_c, p) => p.children,
  }
  slots.installScope('session', scopeAdapter)

  const wsItems = options.workspaces ?? [makeWs('ws-1', 'Workspace One', '/tmp/ws-one')]
  const wsStore = createSnapshotStore<WorkspaceSnapshot>({
    items: wsItems,
    archivedSessionIds: [],
    pinnedSessionIds: [],
    state: 'idle',
    phase: 'ready',
    error: null,
  })
  const createWorkspace = vi.fn(options.createWorkspace ?? (async ({ path }: { path: string }) => makeWs('ws-picked', 'Picked WS', path)))
  const pickDirectory = vi.fn(options.pickDirectory ?? (async () => null))
  const openSession = vi.fn(options.openSession ?? (() => {}))

  const workspaces: IWorkspaces = {
    list: wsStore,
    create: createWorkspace,
    initializeDefault: vi.fn(async () => undefined),
    rename: vi.fn(async () => wsItems[0] ?? makeWs('ws-1', 'Workspace One', '/tmp/ws-one')),
    delete: vi.fn(async () => {}),
    insertBefore: vi.fn(async () => {}),
    archiveSession: vi.fn(async () => {}),
    unarchiveSession: vi.fn(async () => {}),
    pinSession: vi.fn(async () => {}),
    unpinSession: vi.fn(async () => {}),
    insertSessionBefore: vi.fn(async () => wsItems[0] ?? makeWs('ws-1', 'Workspace One', '/tmp/ws-one')),
  }
  const uiWorkspace = { openSession, pickDirectory } as Pick<UiWorkspace, 'openSession' | 'pickDirectory'> as UiWorkspace
  const connection = { rpc: { call: vi.fn() } } as Pick<ConnectionHandle, 'rpc'> as ConnectionHandle

  ctx.provide('connection', connection)
  ctx.provide('workspaces', workspaces)
  ctx.provide('uiWorkspace', uiWorkspace)
  slots.register({
    name: 'root',
    children: {
      main: { kind: 'keyed', scope: 'root' },
      'sidebar.panellist': { kind: 'list', scope: 'root' },
      'shell.overlay': { kind: 'list', scope: 'root' },
    },
  }, HostFrame)

  const defaultOverview = makeRichOverview('ws-1')
  const fullOps: ProjectWorkbenchOps = {
    getOverview: vi.fn(async (id: string) => makeRichOverview(id)),
    updateBundle: vi.fn(async () => defaultOverview.bundle),
    confirmCredentialBinding: vi.fn(async (input: { kind: 'key' | 'ref'; identifier: string; label?: string }) => ({
      kind: input.kind,
      identifier: input.identifier,
      ...input.label === undefined ? {} : { label: input.label },
      confirmedAt: 99,
    })),
    exportSnapshot: vi.fn(async () => ({
      workspaceId: defaultOverview.bundle.workspaceId,
      title: defaultOverview.bundle.title,
      revision: 1,
      instructions: '',
      knowledgeLibraryIds: [],
      standingTeamId: null,
      skillNames: [],
      planCards: [],
    })),
    createPlanCard: vi.fn(async () => ({ card: must(defaultOverview.plan.cards[0]), boardRevision: 3 })),
    updatePlanCard: vi.fn(async () => ({ card: must(defaultOverview.plan.cards[0]), boardRevision: 3 })),
    movePlanCard: vi.fn(async () => ({ card: must(defaultOverview.plan.cards[0]), boardRevision: 3 })),
    deletePlanCard: vi.fn(async () => ({ boardRevision: 3 })),
    exportPlanMarkdown: vi.fn(async () => ({
      status: 'exported' as const,
      filePath: '/tmp/ws-one/PROJECT_PLAN.md',
      digest: 'sha256:2',
      boardRevision: 2,
    })),
    submitComposer: vi.fn(async () => ({
      sessionId: SessionId('sess-shared'),
      createdSession: false,
      binding: {
        workspaceId: defaultOverview.bundle.workspaceId,
        projectTitle: 'Workspace One',
        bundleRevision: 1,
        instructions: '',
        knowledgeLibraries: [],
        skills: [],
        approvedCredentialRefs: [],
        isPrivate: false,
        boundAt: 1,
      },
      resolvedMentions: [],
      dispatched: true,
    })),
    grantScopedPermission: vi.fn(async () => must(defaultOverview.activeGrants[0])),
    revokeScopedPermission: vi.fn(async () => ({ revoked: true as const })),
    ...options.ops,
  }

  applyProjectWorkspaceClient(ctx, { ops: fullOps })
  return { ctx, locale, slots, wsStore, fullOps, pickDirectory, createWorkspace, openSession }
}

describe('Client icon, RPC client, and client entry wiring', () => {
  it('renders ProjectPanelIcon active/inactive states and tests all 12 createProjectWorkbenchOps endpoints + error detail shapes', async () => {
    const { rerender } = render(<ProjectPanelIcon size={16} active={false} />)
    rerender(<ProjectPanelIcon size={16} active />)

    expect(formatLocalizedMentionToken('asset', 'my file.md', 'en')).toBe('@asset:"my file.md"')
    expect(formatLocalizedMentionToken('todo', 'card-1', 'zh')).toBe('@待办:card-1')

    const callSpy = vi.fn(async (_path: string, endpoint: string) => ({ ok: true as const, value: { endpoint } }))
    const connection = { rpc: { call: callSpy } } as Pick<ConnectionHandle, 'rpc'> as ConnectionHandle
    const ops = createProjectWorkbenchOps(connection)

    await ops.getOverview('ws-1')
    await ops.updateBundle({ workspaceId: 'ws-1', expectedRevision: 0 })
    await ops.confirmCredentialBinding({ workspaceId: 'ws-1', kind: 'ref', identifier: 'A' })
    await ops.exportSnapshot('ws-1')
    await ops.createPlanCard({ workspaceId: 'ws-1', expectedRevision: 0, title: 'T' })
    await ops.updatePlanCard({ workspaceId: 'ws-1', cardId: 'c1', expectedRevision: 1 })
    await ops.movePlanCard({ workspaceId: 'ws-1', cardId: 'c1', expectedRevision: 1, status: 'done' })
    await ops.deletePlanCard({ workspaceId: 'ws-1', cardId: 'c1', expectedRevision: 1 })
    await ops.exportPlanMarkdown({ workspaceId: 'ws-1' })
    await ops.submitComposer({ workspaceId: 'ws-1', prompt: 'hi' })
    await ops.grantScopedPermission({ scope: 'workspace', workspaceId: 'ws-1', mode: 'workspace-write', capabilities: ['filesystem'], ttlMs: 1000 })
    await ops.revokeScopedPermission('g-1')
    expect(callSpy).toHaveBeenCalledTimes(12)

    // Error details: details.code, details.projectCode, and empty details.
    const errConn = (details: object) => ({
      rpc: {
        call: async () => ({ ok: false as const, error: { code: 'E_RPC', message: 'boom', details } }),
      },
    }) as Pick<ConnectionHandle, 'rpc'> as ConnectionHandle

    await expect(createProjectWorkbenchOps(errConn({ code: 'REVISION_CONFLICT' })).getOverview('ws-1')).rejects.toMatchObject({
      code: 'E_RPC',
      projectCode: 'REVISION_CONFLICT',
    })
    await expect(createProjectWorkbenchOps(errConn({ projectCode: 'LEGACY_CODE' })).getOverview('ws-1')).rejects.toMatchObject({
      projectCode: 'LEGACY_CODE',
    })
    await expect(createProjectWorkbenchOps(errConn({})).getOverview('ws-1')).rejects.toMatchObject({
      projectCode: undefined,
    })
  })

  it('covers empty workspace state, add-folder null/created/error, workspace deletion fallback, and sidebar label callback', async () => {
    let pickResult: string | null = null
    let throwPick: unknown
    const { slots, wsStore, pickDirectory, createWorkspace, openSession } = mountClient({
      workspaces: [],
      pickDirectory: async () => {
        if (throwPick !== undefined) {
          const err = throwPick
          throwPick = undefined
          throw err
        }
        return pickResult
      },
    })

    // Sidebar panellist label() callback works.
    const panellistEntry = slots.entries('sidebar.panellist').find(e => e.options.id === PROJECT_WORKSPACE_PANEL_ID)
    const label = panellistEntry?.options.label
    expect(typeof label === 'function' ? label() : label).toBe(en.panelTitle)

    render(slots.renderSlot('root', {}) as ReactElement)
    expect(screen.getByText(en.noWorkspacesTitle)).toBeTruthy()

    // Add folder when picker cancelled (returns null) -> no-op.
    const addButtons = screen.getAllByRole('button', { name: en.addFolder })
    fireEvent.click(must(addButtons[0]))
    await waitFor(() => { expect(pickDirectory).toHaveBeenCalledTimes(1) })
    expect(createWorkspace).not.toHaveBeenCalled()

    // Add folder throws non-Error string -> error banner.
    throwPick = 'picker crashed'
    fireEvent.click(must(addButtons[1]))
    await waitFor(() => { expect(screen.getByText(en['error.generic'].replace('{message}', 'picker crashed'))).toBeTruthy() })

    // Add folder returns real path -> creates workspace and switches to it.
    pickResult = '/tmp/picked-dir'
    fireEvent.click(must(addButtons[0]))
    await waitFor(() => { expect(createWorkspace).toHaveBeenCalledWith({ path: '/tmp/picked-dir' }) })

    // Publish workspace list with two workspaces, then remove the active one -> auto-selects remaining, then clear all -> empty state!
    const wsA = makeWs('ws-picked', 'Picked WS', '/tmp/picked-dir')
    const wsB = makeWs('ws-fallback', 'Fallback WS', '/tmp/fallback-dir')
    act(() => {
      wsStore.set({ ...wsStore.getSnapshot(), items: [wsA, wsB] })
    })
    await waitFor(() => { expect(screen.getByTestId('project-view-plan')).toBeTruthy() })

    // Open session from Tasks tab exercises client/index onOpenSession -> uiWorkspace.openSession!
    fireEvent.click(screen.getByRole('tab', { name: en['nav.tasks'] }))
    fireEvent.click(must(screen.getAllByRole('button', { name: en['tasks.openSession'] })[0]))
    expect(openSession).toHaveBeenCalledWith(SessionId('sess-shared'))

    // Remove ws-picked -> automatically falls back to ws-fallback.
    act(() => {
      wsStore.set({ ...wsStore.getSnapshot(), items: [wsB] })
    })
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLSelectElement>(en.workspaceLabel).value).toBe('ws-fallback')
    })

    // Remove all workspaces -> returns cleanly to empty state.
    act(() => {
      wsStore.set({ ...wsStore.getSnapshot(), items: [] })
    })
    await waitFor(() => {
      expect(screen.getByText(en.noWorkspacesTitle)).toBeTruthy()
    })
  })
})

describe('RightConfigRail, PersistentComposer, and ProjectWorkbench full UI interactions', { timeout: 20_000 }, () => {
  it('exercises all 5 RightConfigRail tabs, validation, save true/false, and mention insertion', async () => {
    let saveResult = false
    let confirmResult = false
    const updateBundle = vi.fn(async () => {
      if (!saveResult) throw new Error('save rejected')
      return makeRichOverview('ws-1').bundle
    })
    const confirmCredentialBinding = vi.fn(async () => {
      if (!confirmResult) throw new Error('confirm rejected')
      return { kind: 'ref' as const, identifier: 'NEW_REF', confirmedAt: 1 }
    })
    const { slots } = mountClient({
      ops: { updateBundle, confirmCredentialBinding },
    })
    render(slots.renderSlot('root', {}) as ReactElement)
    await waitFor(() => { expect(screen.getByTestId('project-config-rail')).toBeTruthy() })

    const rail = screen.getByTestId('project-config-rail')

    // 1. Instructions: edit & save (fail then succeed).
    fireEvent.change(within(rail).getByLabelText(en['rail.tabInstructions']), { target: { value: 'New rules' } })
    fireEvent.click(within(rail).getByRole('button', { name: en['rail.save'] }))
    await waitFor(() => { expect(updateBundle).toHaveBeenCalledTimes(1) })

    saveResult = true
    fireEvent.click(within(rail).getByRole('button', { name: en['rail.save'] }))
    await waitFor(() => { expect(within(rail).getByText(en['rail.saved'])).toBeTruthy() })

    // 2. Connectors: remove existing ref (fail & succeed), add without checkbox -> local error,
    // add with confirm fail, add with confirm & save (with/without label, key & ref, replacing existing).
    fireEvent.click(within(rail).getByRole('tab', { name: en['rail.tabConnectors'] }))
    saveResult = false
    fireEvent.click(must(within(rail).getAllByRole('button', { name: en['rail.connectorRemove'] })[0]))
    await waitFor(() => { expect(updateBundle).toHaveBeenCalledTimes(3) })
    saveResult = true
    fireEvent.click(must(within(rail).getAllByRole('button', { name: en['rail.connectorRemove'] })[0]))
    await waitFor(() => { expect(within(rail).getByText(en['rail.saved'])).toBeTruthy() })

    const kindSelect = within(rail).getByLabelText(en['rail.tabConnectors'])
    fireEvent.change(kindSelect, { target: { value: 'key' } })
    fireEvent.change(kindSelect, { target: { value: 'ref' } })
    const idInput = within(rail).getByPlaceholderText(en['rail.connectorIdPlaceholder'])
    const labelInput = within(rail).getByPlaceholderText(en['rail.connectorLabelPlaceholder'])
    fireEvent.change(idInput, { target: { value: 'EXISTING_REF' } })
    fireEvent.click(within(rail).getByRole('button', { name: en['rail.connectorAdd'] }))
    expect(within(rail).getByText(en['rail.connectorConfirmRequired'])).toBeTruthy()

    const confirmBox = within(rail).getByLabelText(en['rail.connectorConfirm'])
    fireEvent.click(confirmBox)
    // confirmCredentialBinding fails -> returns early without calling updateBundle.
    confirmResult = false
    fireEvent.click(within(rail).getByRole('button', { name: en['rail.connectorAdd'] }))
    await waitFor(() => { expect(confirmCredentialBinding).toHaveBeenCalledTimes(1) })

    // confirm succeeds & save fails -> keeps form values.
    confirmResult = true
    saveResult = false
    fireEvent.click(within(rail).getByRole('button', { name: en['rail.connectorAdd'] }))
    await waitFor(() => { expect(confirmCredentialBinding).toHaveBeenCalledTimes(2) })

    // confirm succeeds & save succeeds (with label).
    saveResult = true
    fireEvent.change(labelInput, { target: { value: 'My Label' } })
    fireEvent.click(within(rail).getByRole('button', { name: en['rail.connectorAdd'] }))
    await waitFor(() => { expect(within(rail).getByText(en['rail.saved'])).toBeTruthy() })

    // 3. Teams: select team -> save (fail & succeed), select empty -> save null, insert mention!
    fireEvent.click(within(rail).getByRole('tab', { name: en['rail.tabTeams'] }))
    const teamSelect = within(rail).getByLabelText(en['rail.tabTeams'])
    fireEvent.change(teamSelect, { target: { value: 'document' } })
    saveResult = false
    fireEvent.click(within(rail).getByRole('button', { name: en['rail.save'] }))
    await waitFor(() => { expect(updateBundle).toHaveBeenCalled() })
    saveResult = true
    fireEvent.click(within(rail).getByRole('button', { name: en['rail.save'] }))
    await waitFor(() => { expect(within(rail).getByText(en['rail.saved'])).toBeTruthy() })
    fireEvent.change(teamSelect, { target: { value: '' } })
    fireEvent.click(within(rail).getByRole('button', { name: en['rail.save'] }))
    await waitFor(() => { expect(within(rail).getByText(en['rail.saved'])).toBeTruthy() })
    fireEvent.click(within(rail).getByRole('button', { name: en['rail.teamInsert'] }))
    expect(screen.getByTestId<HTMLTextAreaElement>('project-composer-input').value).toContain('@expert:document')

    // 4. Skills: toggle checkbox off & on, insert mention, save (fail & succeed).
    fireEvent.click(within(rail).getByRole('tab', { name: en['rail.tabSkills'] }))
    const skillBoxes = within(rail).getAllByRole<HTMLInputElement>('checkbox')
    fireEvent.click(must(skillBoxes[0])) // remove skill-a
    fireEvent.click(must(skillBoxes[1])) // add skill-b
    fireEvent.click(must(within(rail).getAllByRole('button', { name: en['rail.skillInsert'] })[0]))
    saveResult = false
    fireEvent.click(within(rail).getByRole('button', { name: en['rail.save'] }))
    await waitFor(() => { expect(updateBundle).toHaveBeenCalled() })
    saveResult = true
    fireEvent.click(within(rail).getByRole('button', { name: en['rail.save'] }))
    await waitFor(() => { expect(within(rail).getByText(en['rail.saved'])).toBeTruthy() })

    // 5. Schedules tab -> offline P0 notice.
    fireEvent.click(within(rail).getByRole('tab', { name: en['rail.tabSchedules'] }))
    expect(within(rail).getByText(en['rail.schedulesOfflineTitle'])).toBeTruthy()
  })

  it('exercises PersistentComposer keyboard/suggestion/grant/session controls and all four ProjectWorkbench views + empty states + error/stale paths', async () => {
    let exportStatus: 'exported' | 'reconciled' | 'external-edit-detected' = 'exported'
    let failGetOverview: unknown
    const openSession = vi.fn()
    const overviewMap = new Map<string, ProjectWorkspaceOverview>([
      ['ws-1', makeRichOverview('ws-1')],
      ['ws-empty', makeRichOverview('ws-empty', {
        bundle: {
          ...makeRichOverview('ws-empty').bundle,
          knowledgeLibraryIds: [],
          credentialRefs: [],
          planExportEnabled: false,
        },
        plan: { ...makeRichOverview('ws-empty').plan, cards: [] },
        sharedPlan: { ...makeRichOverview('ws-empty').sharedPlan, cards: [] },
        activity: [],
        sharedActivity: [],
        sessions: [],
        sharedSessions: [],
        workspaceFiles: [],
        availableSkills: [],
        activeGrants: [],
      })],
    ])

    let slowResolve: (() => void) | undefined
    const getOverview = vi.fn(async (id: string) => {
      if (failGetOverview !== undefined) {
        const err = failGetOverview
        failGetOverview = undefined
        throw err
      }
      return overviewMap.get(id) ?? makeRichOverview(id)
    })
    const updateBundle = vi.fn(async () => {
      if (slowResolve !== undefined) {
        await new Promise<void>((r) => { slowResolve = r })
      }
      return makeRichOverview('ws-1').bundle
    })
    const exportPlanMarkdown = vi.fn(async ({ mode }: { mode?: string }) => {
      if (exportStatus === 'external-edit-detected') {
        return {
          status: 'external-edit-detected' as const,
          filePath: '/tmp/ws-1/PROJECT_PLAN.md',
          digest: 'd1',
          boardRevision: 2,
          expectedDigest: 'd0',
          externalDigest: 'd1',
        }
      }
      return {
        status: mode === 'reconcile' ? 'reconciled' as const : 'exported' as const,
        filePath: '/tmp/ws-1/PROJECT_PLAN.md',
        digest: 'd2',
        boardRevision: 2,
      }
    })
    const movePlanCard = vi.fn(async () => ({ card: must(makeRichOverview('ws-1').plan.cards[0]), boardRevision: 3 }))
    const updatePlanCard = vi.fn(async () => ({ card: must(makeRichOverview('ws-1').plan.cards[0]), boardRevision: 3 }))
    const deletePlanCard = vi.fn(async () => ({ boardRevision: 3 }))
    const createPlanCard = vi.fn(async () => ({ card: must(makeRichOverview('ws-1').plan.cards[0]), boardRevision: 3 }))
    const grantScopedPermission = vi.fn(async () => must(makeRichOverview('ws-1').activeGrants[0]))
    const revokeScopedPermission = vi.fn(async () => ({ revoked: true as const }))
    const submitComposer = vi.fn(async () => ({
      sessionId: SessionId('sess-shared'),
      createdSession: false,
      binding: {
        workspaceId: brandString<WorkspaceId>('ws-1'),
        projectTitle: 'Workspace One',
        bundleRevision: 1,
        instructions: '',
        knowledgeLibraries: [],
        skills: [],
        approvedCredentialRefs: [],
        isPrivate: false,
        boundAt: 1,
      },
      resolvedMentions: [],
      dispatched: true,
    }))

    const { slots } = mountClient({
      workspaces: [
        makeWs('ws-1', 'Workspace One', '/tmp/ws-one'),
        makeWs('ws-empty', 'Empty Workspace', '/tmp/ws-empty'),
      ],
      openSession,
      ops: {
        getOverview,
        updateBundle,
        exportPlanMarkdown,
        movePlanCard,
        updatePlanCard,
        deletePlanCard,
        createPlanCard,
        grantScopedPermission,
        revokeScopedPermission,
        submitComposer,
      },
    })
    render(slots.renderSlot('root', {}) as ReactElement)
    await waitFor(() => { expect(screen.getByTestId('project-plan-table')).toBeTruthy() })

    // Header: selecting same workspace is a no-op; reload button reloads; rail toggle hides & shows rail.
    const wsSelect = screen.getByLabelText<HTMLSelectElement>(en.workspaceLabel)
    fireEvent.change(wsSelect, { target: { value: 'ws-1' } })
    fireEvent.click(screen.getByRole('button', { name: en.reload }))
    await waitFor(() => { expect(getOverview).toHaveBeenCalledTimes(2) })
    fireEvent.click(screen.getByTestId('toggle-config-rail'))
    expect(screen.queryByTestId('project-config-rail')).toBeNull()
    fireEvent.click(screen.getByTestId('toggle-config-rail'))
    expect(screen.getByTestId('project-config-rail')).toBeTruthy()

    // Plan view: toggle export checkbox, run export (exported -> conflict -> reconcile -> overwrite).
    fireEvent.click(screen.getByLabelText(en['plan.exportToggle']))
    await waitFor(() => { expect(updateBundle).toHaveBeenCalled() })
    fireEvent.click(screen.getByRole('button', { name: en['plan.exportRun'] }))
    await waitFor(() => { expect(screen.getByText(en['plan.exportWritten'])).toBeTruthy() })

    exportStatus = 'external-edit-detected'
    fireEvent.click(screen.getByRole('button', { name: en['plan.exportRun'] }))
    await waitFor(() => { expect(screen.getByTestId('project-export-conflict')).toBeTruthy() })

    exportStatus = 'reconciled'
    fireEvent.click(screen.getByRole('button', { name: en['plan.exportReconcile'] }))
    await waitFor(() => { expect(screen.getByText(en['plan.exportReconciled'])).toBeTruthy() })

    exportStatus = 'external-edit-detected'
    fireEvent.click(screen.getByRole('button', { name: en['plan.exportRun'] }))
    await waitFor(() => { expect(screen.getByTestId('project-export-conflict')).toBeTruthy() })
    exportStatus = 'exported'
    fireEvent.click(screen.getByRole('button', { name: en['plan.exportOverwrite'] }))
    await waitFor(() => { expect(screen.getByText(en['plan.exportWritten'])).toBeTruthy() })

    // Plan create form: fill title, desc, status, priority, private, submit.
    fireEvent.change(screen.getByPlaceholderText(en['plan.newCardTitle']), { target: { value: 'New Card' } })
    fireEvent.change(screen.getByPlaceholderText(en['plan.newCardDesc']), { target: { value: 'Card details' } })
    fireEvent.change(screen.getByLabelText(en['plan.colStatus']), { target: { value: 'review' } })
    fireEvent.change(screen.getByLabelText(en['plan.colPriority']), { target: { value: 'high' } })
    fireEvent.click(screen.getByLabelText(en['plan.privateToggle']))
    fireEvent.click(screen.getByRole('button', { name: en['plan.addCard'] }))
    await waitFor(() => { expect(createPlanCard).toHaveBeenCalled() })

    // Plan table row actions: move to SAME status (no-op), move to new status,
    // insert mention (into empty & non-empty draft), toggle privacy, delete.
    const table = screen.getByTestId('project-plan-table')
    const cardStatusSelect = within(table).getByLabelText('Alpha Card')
    fireEvent.change(cardStatusSelect, { target: { value: 'todo' } })
    expect(movePlanCard).not.toHaveBeenCalled()
    fireEvent.change(cardStatusSelect, { target: { value: 'done' } })
    await waitFor(() => { expect(movePlanCard).toHaveBeenCalledTimes(1) })
    fireEvent.click(must(within(table).getAllByRole('button', { name: en['plan.insertMention'] })[0]))
    fireEvent.click(must(within(table).getAllByRole('button', { name: en['plan.insertMention'] })[1]))
    fireEvent.click(must(within(table).getAllByRole('button', { name: en['plan.togglePrivacy'] })[0]))
    await waitFor(() => { expect(updatePlanCard).toHaveBeenCalled() })
    fireEvent.click(must(within(table).getAllByRole('button', { name: en['plan.deleteCard'] })[0]))
    await waitFor(() => { expect(deletePlanCard).toHaveBeenCalled() })

    // Switch Plan to Kanban and move card + insert mention + toggle audience buttons on Plan & Activity & Tasks.
    fireEvent.click(screen.getByRole('button', { name: en['plan.viewKanban'] }))
    const kanban = screen.getByTestId('project-plan-kanban')
    fireEvent.change(within(kanban).getByLabelText('Alpha Card'), { target: { value: 'review' } })
    await waitFor(() => { expect(movePlanCard).toHaveBeenCalledTimes(2) })
    fireEvent.click(must(within(kanban).getAllByRole('button', { name: en['plan.insertMention'] })[0]))
    fireEvent.click(screen.getByRole('button', { name: en['plan.viewTable'] }))
    fireEvent.click(screen.getByRole('button', { name: en['audience.shared'] }))
    fireEvent.click(screen.getByRole('button', { name: en['audience.local'] }))

    // Activity view: local & shared audience toggles.
    fireEvent.click(screen.getByRole('tab', { name: en['nav.activity'] }))
    fireEvent.click(screen.getByRole('button', { name: en['audience.shared'] }))
    fireEvent.click(screen.getByRole('button', { name: en['audience.local'] }))

    // Tasks view: audience toggles, grant form (default fs-only workspace grant, then task scope cmd-only grant, invalid TTL 0, revoke).
    fireEvent.click(screen.getByRole('tab', { name: en['nav.tasks'] }))
    const grantsSection = screen.getByTestId('project-scoped-grants')
    // Submit once with default fs=true, cmd=false workspace scope!
    fireEvent.click(within(grantsSection).getByRole('button', { name: en['tasks.grantSubmit'] }))
    await waitFor(() => { expect(grantScopedPermission).toHaveBeenCalledTimes(1) })
    fireEvent.change(within(grantsSection).getByLabelText(en['tasks.grantScope']), { target: { value: 'task' } })
    const taskSessSel = within(grantsSection).getByLabelText(en['tasks.grantSession'])
    fireEvent.change(taskSessSel, { target: { value: 'sess-shared' } })
    fireEvent.click(within(grantsSection).getByLabelText(en['tasks.grantCapFs'])) // uncheck fs
    fireEvent.click(within(grantsSection).getByLabelText(en['tasks.grantCapCmd'])) // check cmd
    fireEvent.change(within(grantsSection).getByLabelText(en['tasks.grantTtl']), { target: { value: '0' } })
    fireEvent.click(within(grantsSection).getByRole('button', { name: en['tasks.grantSubmit'] }))
    expect(grantScopedPermission).toHaveBeenCalledTimes(1)
    fireEvent.change(within(grantsSection).getByLabelText(en['tasks.grantTtl']), { target: { value: '10' } })
    fireEvent.click(within(grantsSection).getByRole('button', { name: en['tasks.grantSubmit'] }))
    await waitFor(() => { expect(grantScopedPermission).toHaveBeenCalledTimes(2) })
    fireEvent.change(within(grantsSection).getByLabelText(en['tasks.grantScope']), { target: { value: 'workspace' } })
    fireEvent.click(within(grantsSection).getByRole('button', { name: en['tasks.grantSubmit'] }))
    await waitFor(() => { expect(grantScopedPermission).toHaveBeenCalledTimes(3) })
    fireEvent.click(must(within(grantsSection).getAllByRole('button', { name: en['tasks.grantRevoke'] })[0]))
    await waitFor(() => { expect(revokeScopedPermission).toHaveBeenCalledTimes(1) })

    // Assets view: bind library (fail then succeed), move up/down, mention library, detach library, mention file!
    fireEvent.click(screen.getByRole('tab', { name: en['nav.assets'] }))
    const assetsSection = screen.getByTestId('project-view-assets')
    fireEvent.change(within(assetsSection).getByLabelText(en['assets.librariesHeading']), { target: { value: 'lib-b' } })
    const bindBtn = within(assetsSection).getByRole<HTMLButtonElement>('button', { name: en['assets.libraryBind'] })
    await waitFor(() => { expect(bindBtn.disabled).toBe(false) })
    updateBundle.mockRejectedValueOnce(new ProjectWorkbenchRpcError('conflict', 'RPC', 'REVISION_CONFLICT'))
    fireEvent.click(bindBtn)
    await waitFor(() => { expect(screen.getByTestId('project-revision-conflict')).toBeTruthy() })
    // Click Reload inside conflict banner!
    fireEvent.click(within(screen.getByTestId('project-revision-conflict')).getByRole('button', { name: en.reload }))
    await waitFor(() => { expect(screen.queryByTestId('project-revision-conflict')).toBeNull() })

    await waitFor(() => { expect(bindBtn.disabled).toBe(false) })
    fireEvent.click(bindBtn)
    await waitFor(() => { expect(bindBtn.disabled).toBe(true) }) // selectedLibraryToAdd cleared on success
    const moveDownBtn = must(within(assetsSection).getAllByRole<HTMLButtonElement>('button', { name: en['assets.libraryMoveDown'] })[0])
    await waitFor(() => { expect(moveDownBtn.disabled).toBe(false) })
    fireEvent.click(moveDownBtn)
    const moveUpBtn = must(within(assetsSection).getAllByRole<HTMLButtonElement>('button', { name: en['assets.libraryMoveUp'] })[1])
    await waitFor(() => { expect(moveUpBtn.disabled).toBe(false) })
    fireEvent.click(moveUpBtn)
    fireEvent.click(must(within(assetsSection).getAllByRole('button', { name: en['assets.libraryMention'] })[0]))
    const detachBtn = must(within(assetsSection).getAllByRole<HTMLButtonElement>('button', { name: en['assets.libraryDetach'] })[0])
    await waitFor(() => { expect(detachBtn.disabled).toBe(false) })
    fireEvent.click(detachBtn)
    await waitFor(() => { expect(detachBtn.disabled).toBe(false) })
    fireEvent.click(screen.getByRole('button', { name: en['assets.fileMention'] }))

    // PersistentComposer: @ empty query, Escape dismiss, Dismiss button, applySuggestion,
    // Ctrl+Enter submit, Open latest session, inline grant popover (scope, fs/cmd, invalid TTL 0, valid task grant).
    const composerInput = screen.getByTestId<HTMLTextAreaElement>('project-composer-input')
    fireEvent.change(composerInput, { target: { value: '@' } })
    expect(screen.getByTestId('project-mention-suggestions')).toBeTruthy()
    fireEvent.keyDown(composerInput, { key: 'Escape' })
    expect(screen.queryByTestId('project-mention-suggestions')).toBeNull()
    fireEvent.keyDown(composerInput, { key: 'Escape' }) // Escape when already dismissed

    fireEvent.change(composerInput, { target: { value: '@asset:' } })
    const suggestions = screen.getByTestId('project-mention-suggestions')
    fireEvent.click(within(suggestions).getByRole('button', { name: en['composer.dismissSuggestions'] }))
    expect(screen.queryByTestId('project-mention-suggestions')).toBeNull()

    fireEvent.change(composerInput, { target: { value: '@README' } })
    fireEvent.click(must(within(screen.getByTestId('project-mention-suggestions')).getAllByRole('option')[0]))
    expect(composerInput.value).toContain('@asset:README.md ')

    // CJK-adjacent and full-width punctuation prefixes also open the suggestion popup and preserve leading text;
    // ordinary ASCII email tokens do not open suggestions.
    fireEvent.change(composerInput, { target: { value: 'user@README' } })
    expect(screen.queryByTestId('project-mention-suggestions')).toBeNull()
    fireEvent.change(composerInput, { target: { value: '请看@README' } })
    fireEvent.click(must(within(screen.getByTestId('project-mention-suggestions')).getAllByRole('option')[0]))
    expect(composerInput.value).toBe('请看@asset:README.md ')

    // Select sess-shared, submit via Ctrl+Enter, click Open latest session, then switch to Shared Preview & submit new shared task!
    const targetSelect = screen.getByLabelText<HTMLSelectElement>(en['composer.targetSession'])
    fireEvent.change(targetSelect, { target: { value: 'sess-shared' } })
    fireEvent.keyDown(composerInput, { key: 'Enter', ctrlKey: true })
    await waitFor(() => { expect(submitComposer).toHaveBeenCalledTimes(1) })
    fireEvent.click(screen.getByRole('button', { name: en['composer.openLatestSession'] }))
    expect(openSession).toHaveBeenCalledWith(SessionId('sess-shared'))

    // Switch to Plan -> Shared Preview (checks visibleLastSessionId under 'shared' & submits new shared session with isPrivate=false!).
    fireEvent.click(screen.getByRole('tab', { name: en['nav.plan'] }))
    fireEvent.click(screen.getByRole('button', { name: en['audience.shared'] }))
    expect(screen.getByRole('button', { name: en['composer.openLatestSession'] })).toBeTruthy()
    fireEvent.change(targetSelect, { target: { value: '' } })
    fireEvent.change(composerInput, { target: { value: 'Shared preview new task' } })
    fireEvent.click(screen.getByTestId('project-composer-send'))
    await waitFor(() => { expect(submitComposer).toHaveBeenCalledTimes(2) })
    fireEvent.click(screen.getByRole('button', { name: en['audience.local'] }))
    fireEvent.change(targetSelect, { target: { value: 'sess-shared' } })
    fireEvent.click(screen.getByRole('tab', { name: en['nav.assets'] }))

    // Composer inline grants popover: toggle task scope, uncheck fs, check cmd, invalid TTL 0 -> no-op, valid TTL -> submits!
    fireEvent.click(screen.getByTestId('composer-grants-toggle'))
    const pop = screen.getByTestId('project-composer-grants-popover')
    fireEvent.change(within(pop).getByLabelText(en['tasks.grantScope']), { target: { value: 'task' } })
    fireEvent.change(within(pop).getByLabelText(en['tasks.grantScope']), { target: { value: 'workspace' } })
    fireEvent.change(within(pop).getByLabelText(en['tasks.grantScope']), { target: { value: 'task' } })
    fireEvent.click(within(pop).getByLabelText(en['tasks.grantCapFs']))
    fireEvent.click(within(pop).getByLabelText(en['tasks.grantCapCmd']))
    fireEvent.change(within(pop).getByLabelText(en['tasks.grantTtl']), { target: { value: '0' } })
    fireEvent.click(screen.getByTestId('composer-grant-submit'))
    fireEvent.change(within(pop).getByLabelText(en['tasks.grantTtl']), { target: { value: '5' } })
    fireEvent.click(screen.getByTestId('composer-grant-submit'))
    await waitFor(() => { expect(grantScopedPermission).toHaveBeenCalledTimes(4) })

    // Composer submit error (plain Error & non-Error), plus stale workspace switch mid-flight!
    submitComposer.mockRejectedValueOnce(new Error('submit fail'))
    fireEvent.change(composerInput, { target: { value: 'Trigger submit error' } })
    fireEvent.click(screen.getByTestId('project-composer-send'))
    await waitFor(() => { expect(screen.getByText(en['error.generic'].replace('{message}', 'submit fail'))).toBeTruthy() })

    // Start a slow submit & slow bundle save, switch to ws-empty BEFORE they resolve -> stale completions & errors ignored!
    let finishSlowSubmit: (() => void) | undefined
    submitComposer.mockImplementationOnce(() => new Promise((resolve) => {
      finishSlowSubmit = () => {
        resolve({
          sessionId: SessionId('sess-late'),
          createdSession: false,
          binding: {
            workspaceId: brandString<WorkspaceId>('ws-1'),
            projectTitle: 'Workspace One',
            bundleRevision: 1,
            instructions: '',
            knowledgeLibraries: [],
            skills: [],
            approvedCredentialRefs: [],
            isPrivate: false,
            boundAt: 1,
          },
          resolvedMentions: [],
          dispatched: true,
        })
      }
    }))
    let resolveSlowSave: ((val: ProjectWorkspaceOverview['bundle']) => void) | undefined
    updateBundle.mockImplementationOnce(() => new Promise((res) => { resolveSlowSave = res }))
    fireEvent.click(screen.getByTestId('project-composer-send'))
    fireEvent.click(within(screen.getByTestId('project-config-rail')).getByRole('button', { name: en['rail.save'] }))

    // Also kick off a stale rejecting op by switching workspace AFTER clicking Save, then settle both!
    fireEvent.change(wsSelect, { target: { value: 'ws-empty' } })
    await act(async () => {
      finishSlowSubmit?.()
      resolveSlowSave?.(makeRichOverview('ws-1').bundle)
      await Promise.resolve()
    })
    await waitFor(() => { expect(screen.getByText(en['assets.librariesEmpty'])).toBeTruthy() })
    // Also exercise stale rejected op ignored by handleError.
    let rejectSlowOp: ((err: unknown) => void) | undefined
    updateBundle.mockImplementationOnce(() => new Promise((_res, rej) => { rejectSlowOp = rej }))
    fireEvent.click(within(screen.getByTestId('project-config-rail')).getByRole('button', { name: en['rail.save'] }))
    fireEvent.change(wsSelect, { target: { value: 'ws-1' } })
    await act(async () => {
      rejectSlowOp?.(new Error('stale error ignored'))
      await Promise.resolve()
    })
    fireEvent.change(wsSelect, { target: { value: 'ws-empty' } })
    await waitFor(() => { expect(screen.getByText(en['assets.librariesEmpty'])).toBeTruthy() })
    expect(screen.getByText(en['assets.filesEmpty'])).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: en['nav.plan'] }))
    expect(screen.getByText(en['plan.empty'])).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: en['nav.activity'] }))
    expect(screen.getByText(en['activity.empty'])).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: en['nav.tasks'] }))
    expect(screen.getByText(en['tasks.sessionsEmpty'])).toBeTruthy()
    expect(screen.getByText(en['tasks.grantsEmpty'])).toBeTruthy()
    fireEvent.click(screen.getByTestId('composer-grants-toggle'))
    expect(within(screen.getByTestId('project-composer-grants-popover')).getByText(en['tasks.grantsEmpty'])).toBeTruthy()
    const rail = screen.getByTestId('project-config-rail')
    fireEvent.click(within(rail).getByRole('tab', { name: en['rail.tabConnectors'] }))
    expect(within(rail).getByText(en['rail.connectorsEmpty'])).toBeTruthy()
    fireEvent.click(within(rail).getByRole('tab', { name: en['rail.tabSkills'] }))
    expect(within(rail).getByText(en['rail.skillsEmpty'])).toBeTruthy()

    // Test loadOverview throwing Error and non-Error, plus aborted rejection ignored cleanly!
    failGetOverview = new Error('load failed')
    fireEvent.click(screen.getByRole('button', { name: en.reload }))
    await waitFor(() => { expect(screen.getByText(en['error.generic'].replace('{message}', 'load failed'))).toBeTruthy() })
    failGetOverview = 'load string error'
    fireEvent.click(screen.getByRole('button', { name: en.reload }))
    await waitFor(() => { expect(screen.getByText(en['error.generic'].replace('{message}', 'load string error'))).toBeTruthy() })

    let rejectAbortedLoad: ((err: unknown) => void) | undefined
    getOverview.mockImplementationOnce(() => new Promise((_res, rej) => { rejectAbortedLoad = rej }))
    fireEvent.change(wsSelect, { target: { value: 'ws-1' } })
    fireEvent.change(wsSelect, { target: { value: 'ws-empty' } })
    await act(async () => {
      rejectAbortedLoad?.(new Error('aborted load'))
      await Promise.resolve()
    })
  })

  it('preserves dirty RightConfigRail drafts across REVISION_CONFLICT reload, parses all 34 bilingual aliases and curly quotes, localizes grants, and exposes darwin frame clearance', async () => {
    // 1. P2-NEW-2: 100% parity between PersistentComposer aliases/parser and PROJECT_MENTION_ALIASES / parseProjectMentions.
    expect(COMPOSER_MENTION_ALIASES).toEqual(PROJECT_MENTION_ALIASES)
    const sample = '@file:notes.md @文件:spec.md @task:card-1 @任务:card-2 @team:document @团队:comms @资产:“topics.md” @待办:“Private Card” @asset:"escaped \\"doc\\".md" @unknown:skip @asset:""'
    expect(parseDraftMentions(sample).map(m => ({
      kind: m.kind,
      target: m.target,
      canonicalToken: m.canonicalToken,
    }))).toEqual(parseProjectMentions(sample).map(m => ({
      kind: m.kind,
      target: m.target,
      canonicalToken: m.canonicalToken,
    })))
    expect(parseDraftMentions('@资产:“topics.md”')[0]).toEqual({
      kind: 'asset',
      target: 'topics.md',
      canonicalToken: '@asset:topics.md',
    })

    // 2. P2-NEW-3: CSS uses box-sizing, --dsh-frame-top-clearance, --dsh-frame-leading-clearance, and narrow responsive stacking.
    const cssSource = readFileSync(
      resolve(process.cwd(), 'packages/experimental/desktop-project-workspace/src/client/ProjectWorkbench.module.css'),
      'utf8',
    )
    expect(cssSource).toContain('box-sizing: border-box;')
    expect(cssSource).toContain('var(--dsh-frame-top-clearance')
    expect(cssSource).toContain('var(--dsh-frame-leading-clearance')
    expect(cssSource).toContain('@media (max-width: 760px)')

    // 3. P2-NEW-1 + localized zh grants + private task grant hiding in Shared Preview.
    let currentRev = 1
    let serverInstructions = 'Server v1 instructions'
    const makeOverview = (rev: number, instructions: string): ProjectWorkspaceOverview => {
      const base = makeRichOverview('ws-1')
      return {
        ...base,
        bundle: {
          ...base.bundle,
          revision: rev,
          instructions,
        },
        activeGrants: [
          {
            grantId: 'g-ws-zh',
            scope: 'workspace',
            mode: 'workspace-write',
            capabilities: ['filesystem', 'command'],
            workspaceId: brandString<WorkspaceId>('ws-1'),
            grantedAt: Date.now() - 10_000,
            expiresAt: Date.now() + 15 * 60_000,
          },
          {
            grantId: 'g-task-priv',
            scope: 'task',
            mode: 'workspace-write',
            capabilities: ['filesystem'],
            workspaceId: brandString<WorkspaceId>('ws-1'),
            sessionId: SessionId('sess-private'),
            grantedAt: Date.now() - 10_000,
            expiresAt: Date.now() + 20 * 60_000,
          },
          {
            grantId: 'g-task-orphan',
            scope: 'task',
            mode: 'workspace-write',
            capabilities: ['command'],
            workspaceId: brandString<WorkspaceId>('ws-1'),
            sessionId: SessionId('sess-unlisted'),
            grantedAt: Date.now() - 10_000,
            expiresAt: Date.now() + 25 * 60_000,
          },
        ],
      }
    }
    const getOverview = vi.fn(async () => makeOverview(currentRev, serverInstructions))
    const updateBundle = vi.fn(async (input: { expectedRevision: number; instructions?: string }) => {
      if (input.expectedRevision < currentRev) {
        throw new ProjectWorkbenchRpcError('conflict', 'RPC', 'REVISION_CONFLICT')
      }
      currentRev += 1
      if (input.instructions !== undefined) serverInstructions = input.instructions
      return makeOverview(currentRev, serverInstructions).bundle
    })

    const { slots } = mountClient({
      locale: 'zh',
      workspaces: [
        makeWs('ws-1', '测试项目', '/tmp/ws-zh'),
        makeWs('ws-2', '第二个项目', '/tmp/ws-zh-2'),
      ],
      ops: {
        getOverview: vi.fn(async (workspaceId: string) => {
          if (workspaceId === 'ws-2') {
            const ov = makeOverview(1, 'Workspace 2 instructions')
            return {
              ...ov,
              bundle: { ...ov.bundle, workspaceId: brandString<WorkspaceId>('ws-2'), standingTeamId: 'team-b' },
            }
          }
          return getOverview()
        }),
        updateBundle,
      },
    })
    render(slots.renderSlot('root', {}) as ReactElement)
    await waitFor(() => { expect(screen.getByTestId('project-workbench')).toBeTruthy() })

    // Header carries data-window-drag for native macOS drag behavior.
    const headerEl = screen.getByTestId('project-workbench').querySelector('header')
    expect(headerEl?.hasAttribute('data-window-drag')).toBe(true)

    // Edit instructions draft while server advances concurrently -> conflict -> click Reload -> unsaved draft MUST survive!
    const rail = screen.getByTestId('project-config-rail')
    const instructionsBox = within(rail).getByLabelText<HTMLTextAreaElement>(zh['rail.tabInstructions'])
    fireEvent.change(instructionsBox, { target: { value: 'Unsaved local draft v2' } })
    currentRev = 2
    serverInstructions = 'Concurrent remote edit'
    fireEvent.click(within(rail).getByRole('button', { name: zh['rail.save'] }))
    await waitFor(() => { expect(screen.getByTestId('project-revision-conflict')).toBeTruthy() })
    fireEvent.click(within(screen.getByTestId('project-revision-conflict')).getByRole('button', { name: zh.reload }))
    await waitFor(() => { expect(screen.queryByTestId('project-revision-conflict')).toBeNull() })
    // Unsaved draft survived reload!
    expect(instructionsBox.value).toBe('Unsaved local draft v2')
    // Retry Save succeeds against the reloaded revision (2 -> 3)!
    fireEvent.click(within(rail).getByRole('button', { name: zh['rail.save'] }))
    await waitFor(() => { expect(within(rail).getByText(zh['rail.saved'])).toBeTruthy() })
    expect(serverInstructions).toBe('Unsaved local draft v2')

    // Composer live preview recognizes @file: and Chinese curly quotes @资产:“topics.md”, and skips empty quoted targets.
    const composer = screen.getByTestId<HTMLTextAreaElement>('project-composer-input')
    fireEvent.change(composer, { target: { value: '@file:README.md @资产:“topics.md” @asset:"" @资产:“   ”' } })
    expect(screen.getByText('@asset:README.md')).toBeTruthy()
    expect(screen.getByText('@asset:topics.md')).toBeTruthy()
    expect(parseDraftMentions('@asset:"" @资产:“   ”')).toEqual([])

    // Tasks view & Composer popover render localized Chinese capability labels & expiry, and hide private task grant in Shared Preview.
    fireEvent.click(screen.getByRole('tab', { name: zh['nav.tasks'] }))
    const grantsSection = screen.getByTestId('project-scoped-grants')
    expect(within(grantsSection).getByText(`${zh['tasks.grantCapFs']} / ${zh['tasks.grantCapCmd']}`)).toBeTruthy()
    expect(within(grantsSection).getByText('Private Session')).toBeTruthy()
    expect(within(grantsSection).getByText('sess-unlisted')).toBeTruthy()
    expect(grantsSection.textContent).toContain('约剩')
    expect(grantsSection.textContent).not.toContain('filesystem')
    // Open composer popover in local-owner view -> switch to Shared Preview -> hides private task grants!
    fireEvent.click(screen.getByTestId('composer-grants-toggle'))
    const composerPop = screen.getByTestId('project-composer-grants-popover')
    expect(composerPop.textContent).toContain('约剩')
    expect(within(composerPop).getByText('Private Session')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh['audience.shared'] }))
    expect(within(grantsSection).queryByText('Private Session')).toBeNull()
    expect(within(composerPop).queryByText('Private Session')).toBeNull()

    // Switching workspaces clears unsaved rail drafts so edits never leak across projects.
    const wsSelect = screen.getByLabelText<HTMLSelectElement>(zh.workspaceLabel)
    fireEvent.change(instructionsBox, { target: { value: 'Dirty ws-1 draft' } })
    fireEvent.change(wsSelect, { target: { value: 'ws-2' } })
    await waitFor(() => {
      const nextRail = screen.getByTestId('project-config-rail')
      expect(within(nextRail).getByLabelText<HTMLTextAreaElement>(zh['rail.tabInstructions']).value).toBe('Workspace 2 instructions')
    })

    // Direct RightConfigRail workspace swap without unmounting also resets dirty drafts and handles null/non-null standingTeamId.
    cleanup()
    const baseOverview = makeRichOverview('ws-1')
    const railHandlers = {
      t: ((key: keyof typeof zh) => zh[key]) as Parameters<typeof RightConfigRail>[0]['t'],
      activeTab: 'instructions' as const,
      busy: false,
      onSelectTab: vi.fn(),
      onSaveBundle: vi.fn(async () => true),
      onConfirmCredential: vi.fn(async () => true),
      onInsertMention: vi.fn(),
    }
    const { rerender: rerenderRail } = render(
      <RightConfigRail overview={baseOverview} {...railHandlers} />,
    )
    const directBox = screen.getByLabelText<HTMLTextAreaElement>(zh['rail.tabInstructions'])
    fireEvent.change(directBox, { target: { value: 'Unsaved direct draft' } })
    rerenderRail(
      <RightConfigRail
        overview={{
          ...baseOverview,
          bundle: {
            ...baseOverview.bundle,
            workspaceId: brandString<WorkspaceId>('ws-2'),
            instructions: 'WS2 direct',
            standingTeamId: 'document',
          },
        }}
        {...railHandlers}
      />,
    )
    expect(directBox.value).toBe('WS2 direct')
    rerenderRail(
      <RightConfigRail
        overview={{
          ...baseOverview,
          bundle: {
            ...baseOverview.bundle,
            workspaceId: brandString<WorkspaceId>('ws-3'),
            instructions: 'WS3 direct',
            standingTeamId: null,
          },
        }}
        {...railHandlers}
      />,
    )
    expect(directBox.value).toBe('WS3 direct')
  })

  it.each(['zh', 'en'] as const)(
    'reactively counts down and expires grants across Tasks view and composer popover without reload, preserves drafts across workspace switches, respects privacy filtering, and leaks zero timers (%s)',
    async (locale) => {
      const copy = locale === 'zh' ? zh : en
      vi.useFakeTimers()
      try {
        const baseNow = 1_800_000_000_000
        vi.setSystemTime(baseNow)

        const ws1Id = brandString<WorkspaceId>('ws-exp-1')
        const ws1Base = makeRichOverview('ws-exp-1')
        const ws2Base = makeRichOverview('ws-exp-2')

        const ws1Overview: ProjectWorkspaceOverview = {
          ...ws1Base,
          activeGrants: [
            {
              grantId: 'g-short-9500',
              scope: 'workspace',
              mode: 'workspace-write',
              capabilities: ['filesystem'],
              workspaceId: ws1Id,
              grantedAt: baseNow,
              expiresAt: baseNow + 9_500,
            },
            {
              grantId: 'g-priv-125s',
              scope: 'task',
              mode: 'workspace-write',
              capabilities: ['command'],
              workspaceId: ws1Id,
              sessionId: SessionId('sess-private'),
              grantedAt: baseNow,
              expiresAt: baseNow + 125_000,
            },
          ],
        }
        const ws2Overview: ProjectWorkspaceOverview = {
          ...ws2Base,
          activeGrants: [],
        }

        const getOverview = vi.fn(async (workspaceId: string) =>
          workspaceId === 'ws-exp-2' ? ws2Overview : ws1Overview,
        )
        const { slots } = mountClient({
          locale,
          workspaces: [
            makeWs('ws-exp-1', 'Expiry WS 1', '/tmp/ws-exp-1'),
            makeWs('ws-exp-2', 'Expiry WS 2', '/tmp/ws-exp-2'),
          ],
          ops: { getOverview },
        })

        const view = render(slots.renderSlot('root', {}) as ReactElement)
        await act(async () => {
          await Promise.resolve()
          await Promise.resolve()
        })
        expect(screen.getByTestId('project-workbench')).toBeTruthy()
        expect(getOverview).toHaveBeenCalledTimes(1)

        // While Plan view is active and composer grants popover is closed (summary-only mode),
        // only a single expiry timeout is scheduled (no 1-second polling ticks!).
        expect(nextGrantClockDelayMs(ws1Overview.activeGrants, baseNow, false)).toBe(9_515)
        expect(nextGrantClockDelayMs(ws1Overview.activeGrants, baseNow, true)).toBe(515)
        expect(nextGrantClockDelayMs([{ ...ws1Overview.activeGrants[1]!, expiresAt: baseNow + 125_000 }], baseNow, true)).toBe(5_015)
        expect(nextGrantClockDelayMs([], baseNow, true)).toBeNull()
        expect(screen.getByTestId('composer-grants-toggle').textContent)
          .toBe(copy['composer.grantsToggle'].replace('{count}', '2'))

        // Save a composer draft on ws-exp-1 so we verify draft retention across timers & workspace switches.
        const composerInput = screen.getByTestId<HTMLTextAreaElement>('project-composer-input')
        fireEvent.change(composerInput, { target: { value: 'Keep this draft across expiry' } })

        // Open Tasks view AND inline composer grants popover simultaneously.
        fireEvent.click(screen.getByRole('tab', { name: copy['nav.tasks'] }))
        fireEvent.click(screen.getByTestId('composer-grants-toggle'))

        const tasksSection = screen.getByTestId('project-scoped-grants')
        const popover = screen.getByTestId('project-composer-grants-popover')
        // 9.5s grant displays accurate seconds (10s), NOT "~1 min left" / "约剩 1 分钟"!
        const expected10s = locale === 'zh' ? '剩余 10 秒' : '10s left'
        const expected3m = locale === 'zh' ? '约剩 3 分钟' : '~3 min left'
        expect(tasksSection.textContent).toContain(expected10s)
        expect(popover.textContent).toContain(expected10s)
        expect(tasksSection.textContent).toContain(expected3m)
        expect(within(popover).getByTestId('composer-revoke-g-short-9500')).toBeTruthy()

        // Privacy filtering in Shared Preview hides the private task grant in BOTH surfaces!
        fireEvent.click(screen.getByRole('button', { name: copy['audience.shared'] }))
        expect(screen.getByTestId('composer-grants-toggle').textContent)
          .toBe(copy['composer.grantsToggle'].replace('{count}', '1'))
        expect(within(popover).queryByTestId('composer-revoke-g-priv-125s')).toBeNull()
        expect(within(tasksSection).queryByText('Private Session')).toBeNull()

        // Advance 4.6s -> seconds countdown updates reactively (now ~5s left).
        await act(async () => {
          vi.advanceTimersByTime(4_600)
        })
        const expected5s = locale === 'zh' ? '剩余 5 秒' : '5s left'
        expect(tasksSection.textContent).toContain(expected5s)
        expect(popover.textContent).toContain(expected5s)

        // Advance past the 9.5s deadline (+ 2.5s = 12s total) with ZERO Reload clicks!
        await act(async () => {
          vi.advanceTimersByTime(7_400)
        })
        // Both Tasks view and inline composer popover clear the expired 9.5s grant reactively; no extra getOverview RPC!
        expect(getOverview).toHaveBeenCalledTimes(1)
        expect(screen.getByTestId('composer-grants-toggle').textContent)
          .toBe(copy['composer.grantsToggle'].replace('{count}', '0'))
        expect(within(tasksSection).queryAllByRole('button', { name: copy['tasks.grantRevoke'] })).toHaveLength(0)
        expect(within(popover).queryByTestId('composer-revoke-g-short-9500')).toBeNull()
        expect(tasksSection.textContent).toContain(copy['tasks.grantsEmpty'])
        expect(popover.textContent).toContain(copy['tasks.grantsEmpty'])
        expect(composerInput.value).toBe('Keep this draft across expiry')

        // Switch back to Local view: the 125s grant is still active (~2 min left), then ordinary rerender after
        // advancing system time past 125s drops it immediately!
        fireEvent.click(screen.getByRole('button', { name: copy['audience.local'] }))
        expect(screen.getByTestId('composer-grants-toggle').textContent)
          .toBe(copy['composer.grantsToggle'].replace('{count}', '1'))
        vi.setSystemTime(baseNow + 126_000)
        fireEvent.change(composerInput, { target: { value: 'Keep this draft across expiry!' } })
        expect(screen.getByTestId('composer-grants-toggle').textContent)
          .toBe(copy['composer.grantsToggle'].replace('{count}', '0'))
        expect(within(popover).queryByTestId('composer-revoke-g-priv-125s')).toBeNull()

        // Switch back to an active grant on ws-exp-1, then switch workspace to ws-exp-2 (0 grants):
        // ws-exp-1 timers cancel cleanly (0 timers on ws-exp-2!), drafts remain isolated, and unmount leaves 0 timers!
        vi.setSystemTime(baseNow)
        const wsSelect = screen.getByLabelText<HTMLSelectElement>(copy.workspaceLabel)
        fireEvent.change(wsSelect, { target: { value: 'ws-exp-2' } })
        await act(async () => {
          await Promise.resolve()
          await Promise.resolve()
        })
        expect(vi.getTimerCount()).toBe(0)
        expect(screen.getByTestId<HTMLTextAreaElement>('project-composer-input').value).toBe('')

        // Switch back to ws-exp-1 -> draft survived and timer re-arms, then unmount -> 0 leaked timers!
        fireEvent.change(wsSelect, { target: { value: 'ws-exp-1' } })
        await act(async () => {
          await Promise.resolve()
          await Promise.resolve()
        })
        expect(screen.getByTestId<HTMLTextAreaElement>('project-composer-input').value)
          .toBe('Keep this draft across expiry!')
        expect(vi.getTimerCount()).toBeGreaterThan(0)
        view.unmount()
        expect(vi.getTimerCount()).toBe(0)

        // Standalone PersistentComposer (without parent-supplied `now` or `grantsOpen`) also expires reactively!
        const tStandalone = ((key: keyof typeof copy, params?: Record<string, string>) => {
          let text: string = copy[key]
          for (const [k, v] of Object.entries(params ?? {})) {
            text = text.replaceAll(`{${k}}`, v)
          }
          return text
        }) as Parameters<typeof PersistentComposer>[0]['t']
        const standalone = render(
          <PersistentComposer
            overview={ws1Overview}
            audience="shared"
            locale={locale}
            t={tStandalone}
            draft=""
            isPrivate={false}
            targetSessionId=""
            sending={false}
            busy={false}
            lastSessionId={null}
            onDraftChange={() => {}}
            onPrivateChange={() => {}}
            onTargetSessionChange={() => {}}
            onSubmit={async () => {}}
            onOpenSession={() => {}}
            onQuickGrant={async () => {}}
            onRevokeGrant={async () => {}}
          />,
        )
        fireEvent.click(screen.getByTestId('composer-grants-toggle'))
        expect(screen.getByTestId('composer-revoke-g-short-9500')).toBeTruthy()
        await act(async () => {
          vi.advanceTimersByTime(10_000)
        })
        expect(screen.queryByTestId('composer-revoke-g-short-9500')).toBeNull()
        standalone.unmount()
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    },
  )
})

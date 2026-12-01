// @vitest-environment jsdom
/**
 * Mounted-UI integration: the registered renderer over the real SlotCore.
 * These properties assert the reactivity contract the cached inject faces
 * must satisfy — component-owned fetch state, real template/seat/profile
 * operations, and the served model catalog.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionBinding, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { createSlotRenderer } from '@deepseek-ai/dsh-client-ui-renderer/src/client/scoped-slots.tsx'
import type { PropsRenderSlots, SlotScopeAdapter, ScopedStandardSourceBinding } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  AssistantConversationId,
  AssistantProfileId,
  MemoryEntryId,
  TeamDefinitionId,
  TeamSeatId,
  type AssistantConversation,
  type AssistantProfile,
  type MemoryEntry,
  type TeamDefinition,
  type TeamSeat,
  type UpdateAssistantProfileOptions,
} from '@deepseek-ai/dsh-experimental-assistant-registry'
import { mountAssistantsUi, PANEL_ID, type AssistantClientOps } from '../src/client/mount.ts'
import { zh } from '../src/client/locales.ts'

const SESSION = 'session-assistants-1' as SessionId

const testProfile: AssistantProfile = {
  id: AssistantProfileId('asst-writer'),
  name: '文案助手',
  responsibility: '负责撰写宣传文案与总结报告',
  instructions: '请使用专业、简洁的中文回复',
  revision: 1,
  defaultModel: { provider: 'deepseek', model: 'deepseek-chat' },
  createdAt: 1000,
  updatedAt: 1000,
}

const testConversation: AssistantConversation = {
  id: AssistantConversationId('asst-conv-1'),
  profileId: testProfile.id,
  rootSessionId: SESSION,
  createdAt: 2000,
  updatedAt: 2000,
}

const testTeam: TeamDefinition = {
  id: TeamDefinitionId('team-doc-1'),
  name: '文书处理专项团队',
  description: '负责机构重要公文与文书编撰',
  coordinatorProfileId: testProfile.id,
  templateOrigin: 'document',
  seatIds: [TeamSeatId('seat-drafter'), TeamSeatId('seat-reviewer')],
  revision: 3,
  createdAt: 2000,
  updatedAt: 2000,
}

const testSeats: readonly TeamSeat[] = [
  {
    id: TeamSeatId('seat-drafter'),
    teamId: testTeam.id,
    profileId: testProfile.id,
    role: 'teammate',
    name: 'drafter',
    duty: '撰写起草文稿',
    title: '文书撰写员',
    runtimeInstances: [],
    createdAt: 2000,
    updatedAt: 2000,
  },
  {
    id: TeamSeatId('seat-reviewer'),
    teamId: testTeam.id,
    profileId: testProfile.id,
    role: 'teammate',
    name: 'reviewer',
    duty: '审核校验事实与文字',
    title: '文书审核员',
    runtimeInstances: [],
    createdAt: 2000,
    updatedAt: 2000,
  },
]

const testModels = [
  { id: 'deepseek-chat', name: 'DeepSeek Chat', provider: 'deepseek' },
  { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', provider: 'deepseek' },
]

const catalog: ModelCatalog = {
  default: { provider: 'deepseek', model: 'deepseek-chat' },
  routableProviders: ['deepseek'],
  groups: [{
    id: 'deepseek',
    name: 'DeepSeek',
    models: [
      { id: 'deepseek-chat', name: 'DeepSeek Chat' },
      { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
    ],
  }],
  failures: [],
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const contexts: Context[] = []

afterEach(async () => {
  cleanup()
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  vi.restoreAllMocks()
})

type FrameSlots = PropsRenderSlots<
  | 'main'
  | 'sidebar.panellist'
  | 'conversation.hero.agentTeam.card'
  | 'conversation.session.header.actions'
  | 'conversation.input.dock'
>

/**
 * Mount the assistants UI into a real slot registry and render the root frame
 * with the directory and the bound session header.
 * @param ops - assistant operation doubles.
 * @param remote - optional Client remote namespaces (the model catalog path).
 * @returns the rendered view and its slot registry.
 */
async function mountBench(
  ops: AssistantClientOps,
  remote?: {
    session?: { modelCatalog: () => Promise<{ ok: true; value: ModelCatalog }> }
    assistants?: { listTeams: (includeArchived: boolean) => Promise<{ ok: true; value: readonly TeamDefinition[] }> }
  },
) {
  const ctx = new Context()
  contexts.push(ctx)
  const locale = new LocaleRuntime(ctx)
  locale.setLocale('zh')
  ctx.provide('locale', locale)
  if (remote !== undefined) ctx.provide('remote', {
    ...remote,
    assistants: remote.assistants ? {
      getConversationBySession: async () => ({ ok: true, value: undefined }),
      getTeamActivity: async () => ({ ok: true, value: undefined }),
      ...remote.assistants,
    } : undefined,
  })

  const slots = new SlotRegistry(ctx)
  slots.installLocale(locale)
  slots.install(createSlotRenderer())

  const binding: ScopedStandardSourceBinding = {
    key: SESSION,
    ctx,
    hooks: {},
    keyedHooks: {},
    props: {},
  }
  const source = {
    getSnapshot: () => binding,
    subscribe: () => () => {},
  }
  const adapter: SlotScopeAdapter = {
    current: source,
    bindingSource: () => source,
    renderArea: (current, props) => current.key === undefined ? (props.empty?.() ?? null) : props.children,
  }
  slots.installScope('session', adapter)

  const reference: SessionReference = {
    sessionId: SESSION,
    binding: { sessionId: SESSION, ctx } as SessionBinding,
    ready: Promise.resolve({ sessionId: SESSION, ctx } as SessionBinding),
    release: () => {},
    [Symbol.dispose]: () => {},
  }

  slots.register({
    name: 'root',
    children: {
      'main': { kind: 'keyed', scope: 'root' },
      'sidebar.panellist': { kind: 'list', scope: 'root' },
      'conversation.hero.agentTeam.card': { kind: 'list', scope: 'root' },
      'conversation.session.header.actions': { kind: 'list', scope: 'session' },
      'conversation.input.dock': { kind: 'list', scope: 'session' },
    },
  }, ({ renderSlot, SessionProvider }: FrameSlots) => (
    <>
      <div data-testid="directory">{renderSlot('main', {}, { entryKey: PANEL_ID })}</div>
      <SessionProvider session={reference}>
        {renderSlot('conversation.session.header.actions', {})}
      </SessionProvider>
    </>
  ))

  await mountAssistantsUi(ctx, ops)
  const view = render(<>{slots.renderSlot('root', {})}</>)
  return { ctx, slots, view }
}

describe('mounted assistants UI reactivity', () => {
  it('loads archived teams explicitly so management can delete them', async () => {
    const listTeams = vi.fn(async (includeArchived: boolean) => {
      if (includeArchived === undefined) throw new Error('assistants/listTeams expected 1 argument(s), got 0')
      return { ok: true as const, value: [] }
    })
    await mountBench({ listProfiles: async () => [testProfile], getAvailableModels: async () => [] },
      { assistants: { listTeams } })
    expect(await screen.findByText(testProfile.name)).toBeTruthy()
    expect(listTeams).toHaveBeenCalledWith(true)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps the create draft and reports unavailable mutation capability', async () => {
    await mountBench({ listProfiles: async () => [], listTeams: async () => [], getAvailableModels: async () => [] })
    fireEvent.click(screen.getByText(zh.newAssistant))
    fireEvent.change(screen.getByLabelText(zh.name), { target: { value: 'Keep unavailable draft' } })
    fireEvent.click(screen.getByText(zh.save))
    expect((await screen.findByRole('alert')).textContent).toContain(zh.operationFailed)
    expect((screen.getByLabelText(zh.name) as HTMLInputElement).value).toBe('Keep unavailable draft')
  })

  it('fills a cold-mounted directory after the profile loader resolves', async () => {
    const profiles = deferred<readonly AssistantProfile[]>()
    await mountBench({
      listProfiles: () => profiles.promise,
      listTeams: async () => [],
      listSeats: async () => [],
      getAvailableModels: async () => [],
    })

    expect(screen.getByText(zh.loadingProfiles)).toBeTruthy()
    expect(screen.queryByText(testProfile.name)).toBeNull()

    await act(async () => { profiles.resolve([testProfile]) })

    expect(screen.getByText(testProfile.name)).toBeTruthy()
    expect(screen.queryByText(zh.empty)).toBeNull()
  })

  it('fills a bound session header after the conversation loader resolves', async () => {
    const conversations = deferred<AssistantConversation | undefined>()
    const getProfile = vi.fn(async () => testProfile)
    const getConversationBySession = vi.fn(() => conversations.promise)
    await mountBench({
      listProfiles: async () => [],
      listTeams: async () => [],
      listSeats: async () => [],
      getConversationBySession,
      getProfile,
    })

    expect(screen.queryByText(testProfile.name)).toBeNull()

    await act(async () => { conversations.resolve(testConversation) })

    expect(screen.getByText(testProfile.name)).toBeTruthy()
    expect(getConversationBySession).toHaveBeenCalledWith(SESSION)
    expect(getProfile).toHaveBeenCalledWith(testProfile.id)
  })

  it('shows a profile created from the form without remounting', async () => {
    const created: AssistantProfile[] = []
    const createProfile = vi.fn(async (options: { name: string; responsibility: string }) => {
      const profile: AssistantProfile = {
        ...testProfile,
        id: AssistantProfileId('asst-created'),
        name: options.name,
        responsibility: options.responsibility,
      }
      created.push(profile)
      return profile
    })
    await mountBench({
      listProfiles: async () => [...created],
      createProfile,
      listTeams: async () => [],
      listSeats: async () => [],
      getAvailableModels: async () => [],
    })

    expect(await screen.findByText(zh.empty)).toBeTruthy()
    fireEvent.click(screen.getByText(zh.newAssistant))
    fireEvent.change(screen.getByLabelText(zh.name), { target: { value: '新助手' } })
    fireEvent.change(screen.getByLabelText(zh.responsibility), { target: { value: '新职责' } })
    fireEvent.click(screen.getByText(zh.save))

    expect(await screen.findByText('新助手')).toBeTruthy()
    expect(screen.queryByText(zh.empty)).toBeNull()
    expect(createProfile).toHaveBeenCalledWith({
      name: '新助手',
      responsibility: '新职责',
      instructions: undefined,
    })
  })
})

describe('mounted assistants operations', () => {
  it('creates all teams through templates including a coordinator for blank teams', async () => {
    const createTeamFromTemplate = vi.fn(async () => ({ team: testTeam, seats: testSeats }))
    const createTeam = vi.fn(async () => testTeam)
    await mountBench({
      listProfiles: async () => [testProfile],
      listTeams: async () => [],
      listSeats: async () => [],
      getAvailableModels: async () => testModels,
      createTeamFromTemplate,
      createTeam,
    })

    await screen.findByText(testProfile.name)
    fireEvent.click(screen.getByText(zh.newTeam))
    fireEvent.click(screen.getByTestId('template-document'))
    fireEvent.change(screen.getByTestId('team-name-input'), { target: { value: '文书小队' } })
    fireEvent.click(screen.getByTestId('create-team-submit'))

    await vi.waitFor(() => {
      expect(createTeamFromTemplate).toHaveBeenCalledWith('document', {
        coordinatorProfileId: testProfile.id,
        name: '文书小队',
      })
    })
    expect(createTeam).not.toHaveBeenCalled()
    await vi.waitFor(() => {
      expect(screen.queryByTestId('team-name-input')).toBeNull()
    })

    fireEvent.click(screen.getByText(zh.newTeam))
    fireEvent.click(screen.getByTestId('template-blank'))
    fireEvent.change(screen.getByTestId('team-name-input'), { target: { value: '空白小队' } })
    fireEvent.click(screen.getByTestId('create-team-submit'))

    await vi.waitFor(() => {
      expect(createTeamFromTemplate).toHaveBeenCalledWith('blank', {
        name: '空白小队',
        coordinatorProfileId: testProfile.id,
      })
    })
    expect(createTeamFromTemplate).toHaveBeenCalledTimes(2)
    expect(createTeam).not.toHaveBeenCalled()
  })

  it('applies seat duty and model edits through updateSeat with the served provider', async () => {
    const updateSeat = vi.fn(async () => testSeats[0]!)
    const updateTeam = vi.fn(async () => testTeam)
    await mountBench({
      listProfiles: async () => [testProfile],
      listTeams: async () => [testTeam],
      listSeats: async () => testSeats,
      getAvailableModels: async () => testModels,
      updateSeat,
      updateTeam,
    })

    await screen.findByText(testProfile.name)
    // The profile card renders first; the team card owns the second details action.
    fireEvent.click(screen.getAllByText(zh.details)[1]!)
    fireEvent.click(screen.getByTestId('edit-team-button'))
    fireEvent.change(screen.getByTestId('edit-team-name-input'), { target: { value: '改名团队' } })
    fireEvent.change(screen.getByTestId('seat-duty-input-drafter'), { target: { value: '起草与润色' } })
    fireEvent.change(screen.getByTestId('seat-model-select-drafter'), { target: { value: 'deepseek:deepseek-reasoner' } })
    fireEvent.click(screen.getByTestId('edit-team-save'))

    await vi.waitFor(() => {
      expect(updateSeat).toHaveBeenCalledWith(TeamSeatId('seat-drafter'), {
        duty: '起草与润色',
        modelOverride: { provider: 'deepseek', model: 'deepseek-reasoner' },
      })
    })
    expect(updateSeat).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => {
      expect(updateTeam).toHaveBeenCalledWith(testTeam.id, testTeam.revision, { name: '改名团队' })
    })
  })

  it('serves the model picker from the session-controller catalog when no override is provided', async () => {
    await mountBench(
      {
        listProfiles: async () => [testProfile],
        listTeams: async () => [testTeam],
        listSeats: async () => testSeats,
      },
      { session: { modelCatalog: async () => ({ ok: true, value: catalog }) } },
    )

    await screen.findByText(testProfile.name)
    fireEvent.click(screen.getAllByText(zh.details)[1]!)
    fireEvent.click(screen.getByTestId('edit-team-button'))

    const select = screen.getByTestId('seat-model-select-drafter')
    expect(select.textContent).toContain('deepseek / DeepSeek Chat')
    expect(select.textContent).toContain('deepseek / DeepSeek Reasoner')
  })

  it('opens the profile drawer from details and saves the profile default model', async () => {
    const updateProfile = vi.fn(async (
      _id: AssistantProfileId,
      options: UpdateAssistantProfileOptions,
    ): Promise<AssistantProfile> => ({
      ...testProfile,
      ...options.defaultModel === undefined ? {} : { defaultModel: options.defaultModel },
    }))
    await mountBench({
      listProfiles: async () => [testProfile],
      listTeams: async () => [],
      listSeats: async () => [],
      getAvailableModels: async () => testModels,
      updateProfile,
    })

    fireEvent.click(await screen.findByText(zh.details))
    expect(screen.getByText(zh.drawerTitle)).toBeTruthy()
    expect(screen.getAllByText(testProfile.responsibility).length).toBeGreaterThan(0)

    fireEvent.change(screen.getByTestId('profile-model-select'), { target: { value: 'deepseek:deepseek-reasoner' } })

    await vi.waitFor(() => {
      expect(updateProfile).toHaveBeenCalledWith(testProfile.id, {
        defaultModel: { provider: 'deepseek', model: 'deepseek-reasoner' },
      })
    })
  })

  it('mounts MemoryPanel in profile detail drawer and team view memory tab through real slot renderer', async () => {
    const memoryEntry: MemoryEntry = {
      id: MemoryEntryId('mem-1'),
      scope: { kind: 'profile', profileId: testProfile.id },
      text: '助手专属记忆片段',
      revision: 1,
      createdAt: 1000,
      updatedAt: 1000,
    }
    const teamMemoryEntry: MemoryEntry = {
      id: MemoryEntryId('mem-team-1'),
      scope: { kind: 'team', teamId: testTeam.id },
      text: '团队共享记忆片段',
      revision: 1,
      createdAt: 1000,
      updatedAt: 1000,
    }
    const saveMemory = vi.fn(async (scope, text) => ({
      id: MemoryEntryId('mem-new'),
      scope,
      text,
      revision: 1,
      createdAt: 2000,
      updatedAt: 2000,
    }))

    await mountBench({
      listProfiles: async () => [testProfile],
      listTeams: async () => [testTeam],
      listSeats: async () => testSeats,
      getAvailableModels: async () => testModels,
      listMemory: async (scope) => {
        if (scope.kind === 'profile') return [memoryEntry]
        if (scope.kind === 'team') return [teamMemoryEntry]
        return []
      },
      saveMemory,
    })

    // 1. Profile drawer test
    fireEvent.click((await screen.findAllByText(zh.details))[0]!)
    expect(await screen.findByText('助手专属记忆片段')).toBeTruthy()
    expect(screen.getByTestId('memory-panel')).toBeTruthy()

    // Add new memory in profile drawer
    const input = screen.getByPlaceholderText(zh.memoryPlaceholder)
    fireEvent.change(input, { target: { value: '新加的个人记忆' } })
    fireEvent.click(screen.getByText(zh.addMemory))
    await vi.waitFor(() => {
      expect(saveMemory).toHaveBeenCalledWith({ kind: 'profile', profileId: testProfile.id }, '新加的个人记忆')
    })

    // Close drawer
    fireEvent.click(screen.getByText('✕'))

    // 2. Team view test
    fireEvent.click((await screen.findAllByText(zh.details))[1]!)
    expect(screen.getByTestId('tab-memory')).toBeTruthy()
    fireEvent.click(screen.getByTestId('tab-memory'))
    expect(await screen.findByText('团队共享记忆片段')).toBeTruthy()
  })
})


describe('Mounted management deletion', () => {
  it('confirms a team deletion through mounted operations and refreshes the team list', async () => {
    let teams: readonly TeamDefinition[] = [testTeam]
    const remove = vi.fn(async () => { teams = [] })
    await mountBench({ listProfiles: async () => [testProfile], listTeams: async () => teams,
      listSeats: async () => testSeats, getAvailableModels: async () => [], deleteTeam: remove })
    fireEvent.click(await screen.findByTestId(`delete-team-${testTeam.id}`))
    expect(remove).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('confirm-entity-delete'))
    await vi.waitFor(() => { expect(remove).toHaveBeenCalledExactlyOnceWith(testTeam.id, testTeam.revision) })
    await vi.waitFor(() => { expect(screen.queryByTestId(`delete-team-${testTeam.id}`)).toBeNull() })
  })

  it('reuses cached profiles immediately on warm directory remount through the public mount entry and coalesces concurrent reads', async () => {
    let calls = 0
    let pendingRevalidation: ReturnType<typeof deferred<readonly AssistantProfile[]>> | undefined
    const listProfiles = vi.fn(() => {
      calls += 1
      if (calls === 1) return Promise.resolve([testProfile])
      pendingRevalidation = deferred<readonly AssistantProfile[]>()
      return pendingRevalidation.promise
    })

    const ctx = new Context()
    ctx.provide('sessions', { list: createSnapshotStore({ ids: [], byId: {} }) })
    ctx.provide('workspaces', { list: createSnapshotStore({ items: [] }) })
    ctx.provide('layout', { selectPanel: vi.fn() })
    ctx.provide('uiWorkspace', { openSession: vi.fn(), pickDirectory: vi.fn() })
    ctx.provide('locale', {
      register: () => () => {},
      bind: () => (key: string) => (zh as Record<string, string>)[key] ?? key,
    })
    interface SlotMeta { name: string; key?: string; id?: string; inject?: () => Record<string, unknown> }
    const registered = new Map<string, { meta: SlotMeta; component: React.ComponentType<Record<string, unknown>> }>()
    ctx.provide('slots', {
      inject: (_name: string, factory: () => () => void) => factory(),
      register: (meta: SlotMeta, component: React.ComponentType<Record<string, unknown>>) => {
        const key = `${meta.name}:${meta.key ?? meta.id ?? ''}`
        registered.set(key, { meta, component })
        return () => { registered.delete(key) }
      },
    })

    const dispose = await mountAssistantsUi(ctx, {
      listProfiles,
      listTeams: async () => [],
      listSeats: async () => [],
      getAvailableModels: async () => [],
    })
    try {
      expect(registered.has('sidebar.panellist:assistants')).toBe(true)
      const mainSlot = registered.get('main:assistants')!
      const injected = (mainSlot.meta['inject'] as () => Record<string, unknown>)()
      const Directory = mainSlot.component

      // Cold mount loads profiles once.
      const first = render(<Directory {...injected} t={(k: string) => (zh as Record<string, string>)[k] ?? k} />)
      expect(await screen.findByText(testProfile.name)).toBeTruthy()
      first.unmount()

      // Warm remount renders cached employee immediately even while background revalidation stays pending.
      const second = render(<Directory {...injected} t={(k: string) => (zh as Record<string, string>)[k] ?? k} />)
      expect(screen.getByText(testProfile.name)).toBeTruthy()
      expect(screen.queryByText(zh.loadingProfiles)).toBeNull()

      // Concurrent profile read shares the in-flight promise rather than firing a duplicate RPC.
      const coalesced = (injected['loadProfiles'] as () => Promise<readonly AssistantProfile[]>)()
      expect(listProfiles).toHaveBeenCalledTimes(2)
      await act(async () => { pendingRevalidation!.resolve([testProfile]) })
      expect(await coalesced).toEqual([testProfile])
      second.unmount()
    } finally {
      await dispose()
      await ctx.fiber.dispose()
    }
  })

  it('refreshes the model picker after the authoritative provider catalog changes between warm directory remounts', async () => {
    let profileCalls = 0
    let pendingRevalidation: ReturnType<typeof deferred<readonly AssistantProfile[]>> | undefined
    const listProfiles = vi.fn(() => {
      profileCalls += 1
      if (profileCalls === 1) return Promise.resolve([testProfile])
      pendingRevalidation = deferred<readonly AssistantProfile[]>()
      return pendingRevalidation.promise
    })

    let activeCatalog: ModelCatalog = catalog
    const modelCatalog = vi.fn(async () => ({ ok: true as const, value: activeCatalog }))

    const { slots, view: firstVisit } = await mountBench(
      {
        listProfiles,
        listTeams: async () => [testTeam],
        listSeats: async () => testSeats,
        updateProfile: async () => testProfile,
        updateTeam: async () => testTeam,
      },
      { session: { modelCatalog } },
    )

    // First visit populates the warm profile/team cache and loads the initial model catalog.
    fireEvent.click((await screen.findAllByText(zh.details))[0]!)
    await vi.waitFor(() => {
      const select = screen.getByTestId('profile-model-select').textContent
      expect(select).toContain('DeepSeek Chat')
      expect(select).toContain('DeepSeek Reasoner')
    })
    firstVisit.unmount()

    // Provider settings change while the user is away from AI Employees.
    activeCatalog = {
      default: { provider: 'deepseek', model: 'deepseek-chat' },
      routableProviders: ['deepseek'],
      groups: [{
        id: 'deepseek',
        name: 'DeepSeek',
        models: [
          { id: 'deepseek-chat', name: 'DeepSeek Chat' },
          { id: 'current-flash', name: 'Current Flash' },
        ],
      }],
      failures: [],
    }

    // Warm revisit renders cached employees immediately while revalidating profiles in background,
    // and opening the profile drawer fetches the authoritative new model catalog.
    const secondVisit = render(<>{slots.renderSlot('root', {})}</>)
    expect(screen.getByText(testProfile.name)).toBeTruthy()
    expect(screen.queryByText(zh.loadingProfiles)).toBeNull()
    fireEvent.click(screen.getAllByText(zh.details)[0]!)
    await vi.waitFor(() => {
      const select = screen.getByTestId('profile-model-select').textContent
      expect(select).toContain('Current Flash')
      expect(select).not.toContain('DeepSeek Reasoner')
    })
    await act(async () => { pendingRevalidation!.resolve([testProfile]) })

    // Close profile drawer and enter team view, let its initial fetch settle, then change catalog before opening the team editor.
    fireEvent.click(screen.getByLabelText(zh.cancel))
    fireEvent.click(screen.getAllByText(zh.details)[1]!)
    expect(await screen.findByTestId('edit-team-button')).toBeTruthy()
    await act(async () => {})
    activeCatalog = {
      default: { provider: 'deepseek', model: 'deepseek-chat' },
      routableProviders: ['deepseek'],
      groups: [{
        id: 'deepseek',
        name: 'DeepSeek',
        models: [
          { id: 'deepseek-chat', name: 'DeepSeek Chat' },
          { id: 'next-ultra', name: 'Next Ultra' },
        ],
      }],
      failures: [],
    }
    fireEvent.click(screen.getByTestId('edit-team-button'))
    await vi.waitFor(() => {
      const select = screen.getByTestId('seat-model-select-drafter').textContent
      expect(select).toContain('Next Ultra')
      expect(select).not.toContain('Current Flash')
    })
    secondVisit.unmount()
  })

  it('coalesces concurrent model reads, cleans up after errors, and isolates invalidated in-flight reads', async () => {
    const firstPending = deferred<{ ok: true; value: ModelCatalog }>()
    const secondPending = deferred<{ ok: true; value: ModelCatalog }>()
    const updatedCatalog: ModelCatalog = {
      default: { provider: 'deepseek', model: 'current-flash' },
      routableProviders: ['deepseek'],
      groups: [{
        id: 'deepseek',
        name: 'DeepSeek',
        models: [{ id: 'current-flash', name: 'Current Flash' }],
      }],
      failures: [],
    }
    let catalogAttempt = 0
    const modelCatalog = vi.fn(() => {
      catalogAttempt += 1
      if (catalogAttempt === 1) return firstPending.promise
      if (catalogAttempt === 2) return secondPending.promise
      if (catalogAttempt === 3) return Promise.reject(new Error('catalog offline'))
      return Promise.resolve({ ok: true as const, value: updatedCatalog })
    })

    const ctx = new Context()
    contexts.push(ctx)
    const locale = new LocaleRuntime(ctx)
    locale.setLocale('zh')
    ctx.provide('locale', locale)
    ctx.provide('remote', { session: { modelCatalog } })
    interface SlotMeta { name: string; key?: string; id?: string; inject?: () => Record<string, unknown> }
    const registered = new Map<string, { meta: SlotMeta; component: React.ComponentType<Record<string, unknown>> }>()
    ctx.provide('slots', {
      inject: (_name: string, factory: () => () => void) => factory(),
      register: (meta: SlotMeta, component: React.ComponentType<Record<string, unknown>>) => {
        registered.set(`${meta.name}:${meta.key ?? meta.id ?? ''}`, { meta, component })
        return () => { registered.delete(`${meta.name}:${meta.key ?? meta.id ?? ''}`) }
      },
    })

    const dispose = await mountAssistantsUi(ctx, {
      listProfiles: async () => [testProfile],
      listTeams: async () => [],
      listSeats: async () => [],
      updateProfile: async () => testProfile,
    })
    try {
      const injected = (registered.get('main:assistants')!.meta['inject'] as () => Record<string, unknown>)()
      const loadModels = injected['loadModels'] as () => Promise<readonly { id: string; name: string; provider: string }[]>
      const onUpdateProfile = injected['onUpdateProfile'] as (
        id: AssistantProfileId,
        opt: UpdateAssistantProfileOptions,
      ) => Promise<AssistantProfile | undefined>

      // Concurrent reads share one in-flight request.
      const r1 = loadModels()
      const r2 = loadModels()
      expect(modelCatalog).toHaveBeenCalledTimes(1)

      // A catalog invalidation clears in-flight ownership so the next read fetches freshly.
      await onUpdateProfile(testProfile.id, { responsibility: 'updated' })
      const r3 = loadModels()
      const r4 = loadModels()
      expect(modelCatalog).toHaveBeenCalledTimes(2)

      // Late completion of the superseded read must neither poison any cache nor clear r3/r4's in-flight slot.
      firstPending.resolve({ ok: true, value: catalog })
      expect((await r1).map(m => m.name)).toContain('DeepSeek Reasoner')
      expect((await r2).map(m => m.name)).toContain('DeepSeek Reasoner')
      const r5 = loadModels()
      expect(modelCatalog).toHaveBeenCalledTimes(2)

      secondPending.resolve({ ok: true, value: updatedCatalog })
      expect(await r3).toEqual([{ id: 'current-flash', name: 'Current Flash', provider: 'deepseek' }])
      expect(await r4).toEqual([{ id: 'current-flash', name: 'Current Flash', provider: 'deepseek' }])
      expect(await r5).toEqual([{ id: 'current-flash', name: 'Current Flash', provider: 'deepseek' }])

      // Errors clear the in-flight slot so a follow-up read recovers cleanly.
      await expect(loadModels()).rejects.toThrow('catalog offline')
      expect(await loadModels()).toEqual([{ id: 'current-flash', name: 'Current Flash', provider: 'deepseek' }])
      expect(modelCatalog).toHaveBeenCalledTimes(4)
    } finally {
      await dispose()
    }
  })

  it('refreshes models when reopening a bound-session Details drawer after settings changes and fences superseded responses', async () => {
    const conversationWithOverride: AssistantConversation = {
      ...testConversation,
      modelOverride: { provider: 'deepseek', model: 'legacy-override' },
    }
    const catalogV1: ModelCatalog = {
      default: { provider: 'deepseek', model: 'deepseek-chat' },
      routableProviders: ['deepseek'],
      groups: [{
        id: 'deepseek',
        name: 'DeepSeek',
        models: [
          { id: 'deepseek-chat', name: 'DeepSeek Chat' },
          { id: 'removed-reasoner', name: 'Removed Reasoner' },
          { id: 'legacy-override', name: 'Legacy Override' },
        ],
      }],
      failures: [],
    }
    const catalogV2: ModelCatalog = {
      default: { provider: 'deepseek', model: 'deepseek-chat' },
      routableProviders: ['deepseek'],
      groups: [{
        id: 'deepseek',
        name: 'DeepSeek',
        models: [
          { id: 'deepseek-chat', name: 'DeepSeek Chat' },
          { id: 'current-flash', name: 'Current Flash' },
        ],
      }],
      failures: [],
    }
    const queuedResponses: Array<() => Promise<{ ok: true; value: ModelCatalog }>> = []
    const reopenStale = deferred<{ ok: true; value: ModelCatalog }>()
    const reopenFresh = deferred<{ ok: true; value: ModelCatalog }>()
    const reopenError = deferred<{ ok: true; value: ModelCatalog }>()
    const reopenRecovered = deferred<{ ok: true; value: ModelCatalog }>()
    const modelCatalog = vi.fn(() => {
      const next = queuedResponses.shift()
      if (next) return next()
      return Promise.resolve({ ok: true as const, value: catalogV1 })
    })

    await mountBench(
      {
        listProfiles: async () => [],
        listTeams: async () => [],
        listSeats: async () => [],
        getConversationBySession: async () => conversationWithOverride,
        getProfile: async () => testProfile,
        updateProfile: async () => testProfile,
        setConversationModelOverride: async () => conversationWithOverride,
        clearConversationModelOverride: async () => testConversation,
      },
      { session: { modelCatalog } },
    )

    // Wait for both bound-session header and directory initial mounts to settle.
    expect(await screen.findByText(testProfile.name)).toBeTruthy()
    expect(await screen.findByText(zh.empty)).toBeTruthy()
    await act(async () => {})
    const baseCalls = modelCatalog.mock.calls.length
    expect(baseCalls).toBeGreaterThanOrEqual(1)

    // First open of bound-session Details drawer fetches fresh catalog.
    fireEvent.click(screen.getByText(zh.details))
    await vi.waitFor(() => {
      expect(modelCatalog).toHaveBeenCalledTimes(baseCalls + 1)
      expect(screen.getByTestId('profile-model-select').textContent).toContain('Removed Reasoner')
    })

    // Close drawer, settings change on Host, reopen drawer -> must fetch again instead of making zero calls.
    queuedResponses.push(
      () => reopenStale.promise,
      () => reopenFresh.promise,
      () => reopenError.promise,
      () => reopenRecovered.promise,
    )
    fireEvent.click(screen.getByLabelText(zh.cancel))
    fireEvent.click(screen.getByText(zh.details))
    expect(modelCatalog).toHaveBeenCalledTimes(baseCalls + 2)
    // While awaiting the fresh catalog, only model selects are disabled so stale routes cannot be chosen.
    const duringStaleReopen = screen.getByTestId('profile-model-select') as HTMLSelectElement
    expect(duringStaleReopen.disabled).toBe(true)
    expect(duringStaleReopen.getAttribute('aria-busy')).toBe('true')
    expect((screen.getAllByRole('combobox')[1] as HTMLSelectElement).disabled).toBe(true)
    expect((screen.getByLabelText(zh.cancel) as HTMLButtonElement).disabled).toBe(false)

    // Close while previous reopen request is still pending and reopen -> starts fresher call without coalescing.
    fireEvent.click(screen.getByLabelText(zh.cancel))
    fireEvent.click(screen.getByText(zh.details))
    expect(modelCatalog).toHaveBeenCalledTimes(baseCalls + 3)
    const duringFreshReopen = screen.getByTestId('profile-model-select') as HTMLSelectElement
    expect(duringFreshReopen.disabled).toBe(true)
    expect((screen.getAllByRole('combobox')[1] as HTMLSelectElement).disabled).toBe(true)

    // Resolve newer reopen first with updated catalog where both removed-reasoner and legacy-override were removed.
    await act(async () => { reopenFresh.resolve({ ok: true, value: catalogV2 }) })
    await vi.waitFor(() => {
      const profileSelect = screen.getByTestId('profile-model-select') as HTMLSelectElement
      expect(profileSelect.disabled).toBe(false)
      expect(profileSelect.textContent).toContain('Current Flash')
      expect(profileSelect.textContent).not.toContain('Removed Reasoner')
      expect(profileSelect.textContent).not.toContain('Legacy Override')
    })
    const selects = screen.getAllByRole('combobox')
    const conversationSelect = selects[1] as HTMLSelectElement
    expect(conversationSelect.disabled).toBe(false)
    expect(conversationSelect.textContent).toContain('Current Flash')
    expect(conversationSelect.textContent).not.toContain('Removed Reasoner')
    expect(conversationSelect.textContent).toContain('deepseek / legacy-override')
    expect(conversationSelect.textContent).toContain(zh.modelUnavailable)

    // Late resolution of superseded reopen must be fenced and must not restore removed models.
    await act(async () => { reopenStale.resolve({ ok: true, value: catalogV1 }) })
    expect(screen.getByTestId('profile-model-select').textContent).toContain('Current Flash')
    expect(screen.getByTestId('profile-model-select').textContent).not.toContain('Removed Reasoner')

    // Failure on reopen disables model pickers, clears stale catalog options without false unavailable labels, and supports inline retry.
    fireEvent.click(screen.getByLabelText(zh.cancel))
    fireEvent.click(screen.getByText(zh.details))
    expect(modelCatalog).toHaveBeenCalledTimes(baseCalls + 4)
    expect((screen.getByTestId('profile-model-select') as HTMLSelectElement).disabled).toBe(true)
    await act(async () => { reopenError.reject(new Error('catalog offline')) })
    expect(await screen.findByRole('alert')).toBeTruthy()
    const failedProfileSelect = screen.getByTestId('profile-model-select') as HTMLSelectElement
    const failedConversationSelect = screen.getAllByRole('combobox')[1] as HTMLSelectElement
    expect(failedProfileSelect.disabled).toBe(true)
    expect(failedProfileSelect.textContent).not.toContain('Current Flash')
    expect(failedProfileSelect.textContent).not.toContain('Removed Reasoner')
    expect(failedProfileSelect.textContent).not.toContain(zh.modelUnavailable)
    expect(failedConversationSelect.disabled).toBe(true)
    expect(failedConversationSelect.textContent).not.toContain('Current Flash')
    expect(failedConversationSelect.textContent).not.toContain(zh.modelUnavailable)

    fireEvent.click(screen.getByTestId('retry-models-button'))
    expect(modelCatalog).toHaveBeenCalledTimes(baseCalls + 5)
    expect((screen.getByTestId('profile-model-select') as HTMLSelectElement).disabled).toBe(true)
    await act(async () => { reopenRecovered.resolve({ ok: true, value: catalogV2 }) })
    await vi.waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull()
      const recovered = screen.getByTestId('profile-model-select') as HTMLSelectElement
      expect(recovered.disabled).toBe(false)
      expect(recovered.textContent).toContain('Current Flash')
      expect(screen.getAllByRole('combobox')[1]!.textContent).toContain(zh.modelUnavailable)
    })
  })

  it('does not coalesce foreground model control open onto an older pending directory refresh and fences late stale responses', async () => {
    const staleCatalog: ModelCatalog = {
      default: { provider: 'deepseek', model: 'deepseek-chat' },
      routableProviders: ['deepseek'],
      groups: [{
        id: 'deepseek',
        name: 'DeepSeek',
        models: [
          { id: 'deepseek-chat', name: 'DeepSeek Chat' },
          { id: 'removed-reasoner', name: 'Removed Reasoner' },
        ],
      }],
      failures: [],
    }
    const freshProfileCatalog: ModelCatalog = {
      default: { provider: 'deepseek', model: 'deepseek-chat' },
      routableProviders: ['deepseek'],
      groups: [{
        id: 'deepseek',
        name: 'DeepSeek',
        models: [
          { id: 'deepseek-chat', name: 'DeepSeek Chat' },
          { id: 'current-flash', name: 'Current Flash' },
        ],
      }],
      failures: [],
    }
    const freshTeamCatalog: ModelCatalog = {
      default: { provider: 'deepseek', model: 'deepseek-chat' },
      routableProviders: ['deepseek'],
      groups: [{
        id: 'deepseek',
        name: 'DeepSeek',
        models: [
          { id: 'deepseek-chat', name: 'DeepSeek Chat' },
          { id: 'next-ultra', name: 'Next Ultra' },
        ],
      }],
      failures: [],
    }

    const pendingBackground = deferred<{ ok: true; value: ModelCatalog }>()
    const pendingProfileOpen = deferred<{ ok: true; value: ModelCatalog }>()
    const pendingTeamViewOpen = deferred<{ ok: true; value: ModelCatalog }>()
    const pendingTeamEditorOpen = deferred<{ ok: true; value: ModelCatalog }>()
    const pendingTeamEditorFail = deferred<{ ok: true; value: ModelCatalog }>()
    const pendingTeamEditorRetry = deferred<{ ok: true; value: ModelCatalog }>()
    let catalogCall = 0
    const modelCatalog = vi.fn(() => {
      catalogCall += 1
      if (catalogCall === 1) return pendingBackground.promise
      if (catalogCall === 2) return pendingProfileOpen.promise
      if (catalogCall === 3) return pendingTeamViewOpen.promise
      if (catalogCall === 4) return pendingTeamEditorOpen.promise
      if (catalogCall === 5) return pendingTeamEditorFail.promise
      return pendingTeamEditorRetry.promise
    })

    const seatsWithRemoved: readonly TeamSeat[] = [
      {
        ...testSeats[0]!,
        modelOverride: { provider: 'deepseek', model: 'removed-reasoner' },
      },
      testSeats[1]!,
    ]

    const { view } = await mountBench(
      {
        listProfiles: async () => [testProfile],
        listTeams: async () => [testTeam],
        listSeats: async () => seatsWithRemoved,
        getConversationBySession: async () => undefined,
        updateProfile: async () => testProfile,
        updateTeam: async () => testTeam,
      },
      { session: { modelCatalog } },
    )

    // Directory entry starts background catalog request (#1) and keeps it pending while the first list renders immediately.
    expect(await screen.findByText(testProfile.name)).toBeTruthy()
    await vi.waitFor(() => { expect(modelCatalog).toHaveBeenCalledTimes(1) })

    // Settings change while #1 is still pending; opening Profile Details must NOT coalesce onto #1
    // and disables only the model select until #2 succeeds without falsely labeling the persisted route unavailable.
    fireEvent.click(screen.getAllByText(zh.details)[0]!)
    expect(modelCatalog).toHaveBeenCalledTimes(2)
    const pendingProfileSelect = screen.getByTestId('profile-model-select') as HTMLSelectElement
    expect(pendingProfileSelect.disabled).toBe(true)
    expect(pendingProfileSelect.textContent).not.toContain('Removed Reasoner')
    expect(pendingProfileSelect.textContent).not.toContain(zh.modelUnavailable)
    expect((screen.getByLabelText(zh.cancel) as HTMLButtonElement).disabled).toBe(false)

    // Resolve foreground #2 first, then let older background #1 settle late.
    await act(async () => { pendingProfileOpen.resolve({ ok: true, value: freshProfileCatalog }) })
    await vi.waitFor(() => {
      const select = screen.getByTestId('profile-model-select') as HTMLSelectElement
      expect(select.disabled).toBe(false)
      expect(select.textContent).toContain('Current Flash')
      expect(select.textContent).not.toContain('Removed Reasoner')
    })
    await act(async () => { pendingBackground.resolve({ ok: true, value: staleCatalog }) })
    expect(screen.getByTestId('profile-model-select').textContent).toContain('Current Flash')
    expect(screen.getByTestId('profile-model-select').textContent).not.toContain('Removed Reasoner')

    // Close Profile Details, open Team View (#3 pending), change settings, then open Team Editor (#4 fresh).
    fireEvent.click(screen.getByLabelText(zh.cancel))
    fireEvent.click(screen.getAllByText(zh.details)[1]!)
    expect(await screen.findByTestId('edit-team-button')).toBeTruthy()
    expect(modelCatalog).toHaveBeenCalledTimes(3)

    fireEvent.click(screen.getByTestId('edit-team-button'))
    expect(modelCatalog).toHaveBeenCalledTimes(4)
    // Before #4 resolves, seat model selects are disabled while non-model team fields stay editable.
    expect((screen.getByTestId('seat-model-select-drafter') as HTMLSelectElement).disabled).toBe(true)
    expect((screen.getByTestId('seat-model-select-reviewer') as HTMLSelectElement).disabled).toBe(true)
    expect((screen.getByTestId('edit-team-name-input') as HTMLInputElement).disabled).toBe(false)
    expect((screen.getByTestId('seat-duty-input-drafter') as HTMLInputElement).disabled).toBe(false)

    await act(async () => { pendingTeamEditorOpen.resolve({ ok: true, value: freshTeamCatalog }) })
    await vi.waitFor(() => {
      const drafterSelect = screen.getByTestId('seat-model-select-drafter') as HTMLSelectElement
      expect(drafterSelect.disabled).toBe(false)
      expect(drafterSelect.textContent).toContain('Next Ultra')
      expect(drafterSelect.textContent).not.toContain('Current Flash')
      // Established removed seat override stays visible only with compatibility unavailable label.
      expect(drafterSelect.textContent).toContain('deepseek / removed-reasoner')
      expect(drafterSelect.textContent).toContain(zh.modelUnavailable)
      // Unselected seat does not offer removed models.
      const reviewerSelect = screen.getByTestId('seat-model-select-reviewer') as HTMLSelectElement
      expect(reviewerSelect.disabled).toBe(false)
      expect(reviewerSelect.textContent).toContain('Next Ultra')
      expect(reviewerSelect.textContent).not.toContain('removed-reasoner')
    })

    // Late resolution of #3 must not overwrite #4.
    await act(async () => { pendingTeamViewOpen.resolve({ ok: true, value: freshProfileCatalog }) })
    expect(screen.getByTestId('seat-model-select-drafter').textContent).toContain('Next Ultra')
    expect(screen.getByTestId('seat-model-select-drafter').textContent).not.toContain('Current Flash')

    // Reopening Team Editor with a failing catalog fetch keeps non-model fields usable, clears stale options,
    // avoids false unavailable labels on error, and recovers via inline retry.
    fireEvent.click(screen.getByTestId('edit-team-cancel'))
    fireEvent.click(screen.getByTestId('edit-team-button'))
    expect(modelCatalog).toHaveBeenCalledTimes(5)
    expect((screen.getByTestId('seat-model-select-drafter') as HTMLSelectElement).disabled).toBe(true)
    await act(async () => { pendingTeamEditorFail.reject(new Error('team catalog offline')) })
    expect(await screen.findByTestId('retry-models-button')).toBeTruthy()
    const failedDrafter = screen.getByTestId('seat-model-select-drafter') as HTMLSelectElement
    const failedReviewer = screen.getByTestId('seat-model-select-reviewer') as HTMLSelectElement
    expect(failedDrafter.disabled).toBe(true)
    expect(failedDrafter.textContent).not.toContain('Next Ultra')
    expect(failedDrafter.textContent).not.toContain(zh.modelUnavailable)
    expect(failedReviewer.disabled).toBe(true)
    expect(failedReviewer.textContent).not.toContain('Next Ultra')
    expect((screen.getByTestId('edit-team-name-input') as HTMLInputElement).disabled).toBe(false)

    fireEvent.click(screen.getByTestId('retry-models-button'))
    expect(modelCatalog).toHaveBeenCalledTimes(6)
    expect((screen.getByTestId('seat-model-select-drafter') as HTMLSelectElement).disabled).toBe(true)
    await act(async () => { pendingTeamEditorRetry.resolve({ ok: true, value: freshTeamCatalog }) })
    await vi.waitFor(() => {
      const recoveredDrafter = screen.getByTestId('seat-model-select-drafter') as HTMLSelectElement
      expect(recoveredDrafter.disabled).toBe(false)
      expect(recoveredDrafter.textContent).toContain('Next Ultra')
      expect(recoveredDrafter.textContent).toContain(zh.modelUnavailable)
    })
    view.unmount()
  })

  it('requires a current successful read before showing empty on warm revisit from cached empty or archived-only snapshots while preserving populated rows and retry recovery', async () => {
    const archivedProfile: AssistantProfile = {
      ...testProfile,
      id: AssistantProfileId('asst-archived'),
      name: '归档助手',
      archivedAt: 5000,
    }
    const visit2Profiles = deferred<readonly AssistantProfile[]>()
    const visit3Profiles = deferred<readonly AssistantProfile[]>()
    const visit4Profiles = deferred<readonly AssistantProfile[]>()
    const visit4Retry = deferred<readonly AssistantProfile[]>()
    const visit5Fail = deferred<readonly AssistantProfile[]>()
    const visit5Retry = deferred<readonly AssistantProfile[]>()
    let call = 0
    const listProfiles = vi.fn(() => {
      call += 1
      if (call === 1) return Promise.resolve([] as readonly AssistantProfile[])
      if (call === 2) return visit2Profiles.promise
      if (call === 3) return visit3Profiles.promise
      if (call === 4) return visit4Profiles.promise
      if (call === 5) return visit4Retry.promise
      if (call === 6) return visit5Fail.promise
      return visit5Retry.promise
    })

    const { slots, view: visit1 } = await mountBench({
      listProfiles,
      listTeams: async () => [],
      listSeats: async () => [],
      getAvailableModels: async () => [],
    })

    // Visit 1 settles empty and caches [].
    expect(await screen.findByText(zh.empty)).toBeTruthy()
    visit1.unmount()

    // Visit 2 (warm remount from cached []): must NOT show empty while current read is pending.
    const visit2 = render(<>{slots.renderSlot('root', {})}</>)
    expect(screen.getByText(zh.loadingProfiles)).toBeTruthy()
    expect(screen.queryByText(zh.empty)).toBeNull()
    await act(async () => { visit2Profiles.resolve([testProfile]) })
    expect(screen.getByText(testProfile.name)).toBeTruthy()
    expect(screen.queryByText(zh.empty)).toBeNull()
    visit2.unmount()

    // Visit 3 (warm remount from cached populated [testProfile]): renders cached row immediately.
    const visit3 = render(<>{slots.renderSlot('root', {})}</>)
    expect(screen.getByText(testProfile.name)).toBeTruthy()
    expect(screen.queryByText(zh.loadingProfiles)).toBeNull()
    expect(screen.queryByText(zh.empty)).toBeNull()
    // Revalidation returns only an archived profile -> verified empty under default filter.
    await act(async () => { visit3Profiles.resolve([archivedProfile]) })
    expect(screen.getByText(zh.empty)).toBeTruthy()
    visit3.unmount()

    // Visit 4 (warm remount from cached archived-only snapshot): active filter is empty while pending.
    const visit4 = render(<>{slots.renderSlot('root', {})}</>)
    expect(screen.getByText(zh.loadingProfiles)).toBeTruthy()
    expect(screen.queryByText(zh.empty)).toBeNull()

    // Enabling showArchived reveals the cached archived row immediately while revalidation stays pending.
    const showArchivedToggle = screen.getByLabelText(zh.showArchived)
    fireEvent.click(showArchivedToggle)
    expect(screen.getByText(archivedProfile.name)).toBeTruthy()
    expect(screen.queryByText(zh.loadingProfiles)).toBeNull()
    expect(screen.queryByText(zh.empty)).toBeNull()

    // Disabling showArchived while still pending returns to loading (never unverified empty).
    fireEvent.click(showArchivedToggle)
    expect(screen.getByText(zh.loadingProfiles)).toBeTruthy()
    expect(screen.queryByText(zh.empty)).toBeNull()

    // Failing the current read shows retryable error and never empty.
    await act(async () => { visit4Profiles.reject(new Error('profiles rpc failed')) })
    expect((await screen.findByRole('alert')).textContent).toContain('profiles rpc failed')
    expect(screen.queryByText(zh.empty)).toBeNull()
    expect(screen.queryByText(zh.loadingProfiles)).toBeNull()

    // Retrying shows loading while pending, then verified empty when current read resolves with only archived rows.
    fireEvent.click(screen.getByRole('button', { name: zh.selectorRetry }))
    expect(screen.getByText(zh.loadingProfiles)).toBeTruthy()
    expect(screen.queryByText(zh.empty)).toBeNull()
    await act(async () => { visit4Retry.resolve([]) })
    expect(screen.getByText(zh.empty)).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    visit4.unmount()

    // Visit 5 (warm remount from cached [] where read fails and retry returns a real employee).
    const visit5 = render(<>{slots.renderSlot('root', {})}</>)
    expect(screen.getByText(zh.loadingProfiles)).toBeTruthy()
    expect(screen.queryByText(zh.empty)).toBeNull()
    await act(async () => { visit5Fail.reject(new Error('temporary outage')) })
    expect((await screen.findByRole('alert')).textContent).toContain('temporary outage')
    expect(screen.queryByText(zh.empty)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: zh.selectorRetry }))
    expect(screen.getByText(zh.loadingProfiles)).toBeTruthy()
    expect(screen.queryByText(zh.empty)).toBeNull()
    await act(async () => { visit5Retry.resolve([testProfile]) })
    expect(screen.getByText(testProfile.name)).toBeTruthy()
    expect(screen.queryByText(zh.empty)).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    visit5.unmount()
  })
})

import { Context, Service } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { TeamMemberView as TeamRosterMember, TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team/client'
import type {} from '@deepseek-ai/dsh-experimental-agent-team/remote'
import { RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { InstitutionSquads, type InstitutionSquadsInjected } from '../src/client/InstitutionSquads.tsx'
import { TeamAction, type TeamActionInjected } from '../src/client/TeamAction.tsx'
import { inject, mountAgentTeamUi } from '../src/client/mount.ts'
import { apply as nodeApply } from '../src/index.ts'

const SESSION = 'team-session' as SessionId
const CHILD = 'team-child' as SessionId
const TASK_ID = 'task-1' as TeamTaskId
const REMOTE: TypertRemoteContribution = {
  package: '@deepseek-ai/dsh-experimental-agent-team',
  descriptors: [],
}

async function bench(options: {
  addressed?: boolean
  conflict?: boolean
  registrationFailure?: boolean
  remoteFailure?: 'view' | 'update'
  refreshGate?: Promise<void>
  room?: boolean
} = {}) {
  const ctx = new Context()
  const calls: { method: string; args: unknown[] }[] = []
  const answer = <T>(method: string, value: T) => (...args: unknown[]) => {
    calls.push({ method, args })
    return Promise.resolve({ ok: true as const, value })
  }
  const task = {
    id: 'task-1',
    revision: 1, subject: 'Task', description: 'Description', status: 'pending' as const,
    blockedBy: [], writeScopes: [], ready: true, writeScopeWarnings: [],
  }
  class RemoteService extends Service {
    readonly disposeMount = vi.fn(() => Promise.resolve())
    readonly mount = vi.fn((_contribution: unknown) => Promise.resolve(this.disposeMount))

    constructor(serviceCtx: Context) {
      super(serviceCtx, 'remote')
    }

    $mount(contribution: unknown): Promise<() => Promise<void>> {
      return this.mount(contribution)
    }
  }
  const remote = new RemoteService(ctx)
  const failure = {
    ok: false as const,
    error: new RemoteError('gateway/internal', 'offline', {}),
  }
  const view = {
    members: [{
      id: SESSION, name: 'lead', role: 'lead' as const, status: 'inactive' as const, diagnostics: [],
    }], tasks: [task],
  }
  ctx.provide('remote.agentTeams', {
    view: (...args: unknown[]) => {
      calls.push({ method: 'agentTeams/view', args })
      return Promise.resolve(options.remoteFailure === 'view'
        ? failure
        : { ok: true as const, value: view })
    },
    createTask: answer('agentTeams/createTask', task),
    updateTask: (...args: unknown[]) => {
      calls.push({ method: 'agentTeams/updateTask', args })
      if (options.remoteFailure === 'update') return Promise.resolve(failure)
      return Promise.resolve(options.conflict
        ? {
          ok: true as const,
          value: {
            ok: false as const,
            error: {
              code: 'team-task-conflict' as const,
              message: 'stale',
            },
          },
        }
        : { ok: true as const, value: { ok: true as const, value: { ...task, revision: 2 } } })
    },
    readHtmlPreview: answer('agentTeams/readHtmlPreview', {
      path: '/proj/out.html',
      html: '<!doctype html><title>ok</title>',
    }),
    listInstitutionSquads: answer('agentTeams/listInstitutionSquads', []),
    updateInstitutionSeat: answer('agentTeams/updateInstitutionSeat', []),
    ensureInstitutionSquad: answer('agentTeams/ensureInstitutionSquad', {
      sessionId: SESSION, squadId: 'document', members: [],
    }),
  })
  if (options.room === true) {
    const connectionId = '6f1c3c2e-0c1a-4b2e-9d4a-6b7c8d9e0f1a'
    ctx.provide('remote.imParticipantRoom', {
      begin: () => {
        calls.push({ method: 'imParticipantRoom/begin', args: [] })
        return Promise.resolve({
          ok: true as const,
          value: { connectionId, code: 'pair-code', expiresAt: '2026-11-28T00:10:00.000Z' },
        })
      },
      read: (id: string, taskId?: string) => {
        calls.push({ method: 'imParticipantRoom/read', args: taskId === undefined ? [id] : [id, taskId] })
        return Promise.resolve(taskId === undefined
          ? { ok: true as const, value: { kind: 'unpaired' as const } }
          : {
            ok: true as const,
            value: {
              kind: 'ready' as const,
              tasks: [{ taskId, title: '材料甲', projectCode: 'project-a' }],
              view: {
                taskId, title: '材料甲', state: 'completed', resultText: '甲完成',
                lead: { model: 'lead-model', sessionId: 'lead-session' },
                seats: [{ name: 'archivist', model: 'seat-model', sessionId: null }],
              },
            },
          })
      },
    })
  }
  ctx.provide('remote.session', {
    openWorkspacePath: answer('session/openWorkspacePath', { opened: true as const }),
    rename: answer('session/rename', { title: '文书组' }),
    modelCatalog: answer('session/modelCatalog', {
      default: { provider: 'mock', model: 'mock' },
      routableProviders: ['mock'],
      groups: [],
      failures: [],
    }),
  })
  const navigation: unknown[] = []
  let current = options.addressed === true ? CHILD : SESSION
  ctx.provide('uiWorkspace', {
    openSession: (target: SessionId | object) => {
      navigation.push(typeof target === 'string' ? ['open-session', target] : ['open', target])
    },
  } as never)
  ctx.provide('sessions', {
    subagentAddress: (id: SessionId) => options.addressed === true && id === CHILD
      ? {
        parentSessionId: SESSION,
        childSessionId: CHILD,
        mode: 'continuable' as const,
      }
      : undefined,
    refreshProjections: (id: SessionId) => {
      navigation.push(['refresh', id])
      return options.refreshGate ?? Promise.resolve()
    },
    retainInfo: (id: SessionId) => ({
      getSnapshot: () => ({
        referenceCount: id === current ? 1 : 0,
        retainedBy: id === current ? { mainView: 1 } : {},
      }),
      subscribe: () => () => {},
    }),
    create: () => Promise.resolve(SESSION),
  })
  ctx.provide('locale', new LocaleRuntime(ctx))
  await ctx.plugin(SlotRegistry).await()
  const collapseHeader = ctx.slots.register({
    name: 'root',
    children: {
      'conversation.session.header.actions': { kind: 'list', scope: 'session' },
      'conversation.hero.agentTeam': { kind: 'single', scope: 'root' },
    },
  } as never, () => null)
  if (options.registrationFailure === true) {
    vi.spyOn(ctx.slots, 'inject').mockImplementationOnce(() => { throw new Error('slot registration failed') })
  }
  const fiber = options.registrationFailure === true
    ? ctx.plugin({ apply() {} })
    : ctx.plugin({ inject: [...inject], apply: clientCtx => mountAgentTeamUi(clientCtx, REMOTE) })
  const activation: Promise<unknown> = options.registrationFailure === true
    ? mountAgentTeamUi(ctx, REMOTE).catch((error: unknown) => error)
    : fiber.await()
  if (options.registrationFailure !== true) {
    await activation
  } else {
    await fiber.await()
  }
  const entry = () => ctx.slots.entries('conversation.session.header.actions')
    .find(candidate => candidate.component === TeamAction)
  const hero = () => ctx.slots.entries('conversation.hero.agentTeam')
    .find(candidate => candidate.component === InstitutionSquads)
  return {
    ctx,
    fiber,
    activation,
    calls,
    navigation,
    remote,
    entry,
    hero,
    collapseHeader,
    select: (sessionId: SessionId) => { current = sessionId },
  }
}

describe('ui-team browser plugin', () => {
  it('reads the participant room from the header entry by connection id only', async () => {
    const b = await bench({ room: true })
    const actions = (b.entry()!.inject as unknown as () => TeamActionInjected)()
    expect(actions.participantRoom).toBeDefined()
    const unpaired = await actions.participantRoom!.read()
    expect(unpaired).toMatchObject({ kind: 'pairing', code: 'pair-code' })
    const taskId = '6f1c3c2e-0c1a-4b2e-9d4a-6b7c8d9e0f1b'
    const ready = await actions.participantRoom!.read(taskId)
    expect(ready).toMatchObject({ kind: 'ready', selectedId: taskId, resultText: '甲完成' })
    expect(b.calls.map(call => call.method)).toEqual([
      'imParticipantRoom/begin', 'imParticipantRoom/read', 'imParticipantRoom/read',
    ])
    expect(b.calls[0]?.args).toEqual([])
    expect(b.calls[1]?.args).toEqual(['6f1c3c2e-0c1a-4b2e-9d4a-6b7c8d9e0f1a'])
    expect(b.calls[2]?.args).toEqual(['6f1c3c2e-0c1a-4b2e-9d4a-6b7c8d9e0f1a', taskId])
    expect(JSON.stringify(b.calls)).not.toMatch(/person|operator|cookie|sessionId/)
    const closed = await bench()
    const missing = closed.entry()!.inject!({} as never)
    const missingRoom = missing.participantRoom
    expect(typeof missingRoom === 'object' && missingRoom !== null && 'read' in missingRoom && typeof missingRoom.read === 'function').toBe(true)
    if (typeof missingRoom === 'object' && missingRoom !== null && 'read' in missingRoom && typeof missingRoom.read === 'function') {
      expect(await missingRoom.read()).toEqual({ kind: 'denied' })
    }
    await b.fiber.dispose()
    await closed.fiber.dispose()
  })

  it('registers one disposable header action with RPC-backed task operations', async () => {
    const b = await bench()
    expect(inject).toEqual(['sessions', 'remote', 'remote.session', 'slots', 'locale', 'uiWorkspace'])
    expect(b.entry()).toMatchObject({
      options: { id: 'agent-team', order: 10 },
      locale: 'agent-team',
    })
    expect(b.remote.mount).toHaveBeenCalledOnce()
    expect(b.remote.mount).toHaveBeenCalledWith(REMOTE)
    const actions = (b.entry()!.inject as unknown as () => TeamActionInjected)()
    expect((await actions.load(SESSION)).ok).toBe(true)
    expect((await actions.createTask(SESSION, {
      subject: 'Task', description: 'Description', blockedBy: [], writeScopes: [],
    })).ok).toBe(true)
    expect((await actions.updateTask(SESSION, {
      taskId: TASK_ID, expectedRevision: 1, action: 'complete',
    })).ok).toBe(true)
    expect((await actions.updateTask(SESSION, {
      taskId: TASK_ID, expectedRevision: 2, action: 'reassign', owner: 'worker',
    })).ok).toBe(true)
    expect(b.calls.map(call => call.method)).toEqual([
      'agentTeams/view', 'agentTeams/createTask', 'agentTeams/updateTask', 'agentTeams/updateTask',
    ])
    expect(b.calls.at(-1)?.args[1]).toMatchObject({ owner: 'worker' })

    await actions.openTeammate(SESSION, {
      id: SESSION,
      name: 'lead',
      role: 'lead',
      status: 'inactive',
      diagnostics: [],
    })
    expect(b.navigation).toEqual([])

    await b.fiber.dispose()
    expect(b.entry()).toBeUndefined()
    expect(b.remote.disposeMount).toHaveBeenCalledOnce()
  })

  it('unmounts the Remote contribution when later Client registration fails', async () => {
    const b = await bench({ registrationFailure: true })
    await expect(b.activation).resolves.toMatchObject({ message: 'slot registration failed' })
    expect(b.remote.mount).toHaveBeenCalledOnce()
    expect(b.remote.disposeMount).toHaveBeenCalledOnce()
  })

  it('returns the generated task business result without a Client transport wrapper', async () => {
    const b = await bench({ conflict: true })
    const actions = (b.entry()!.inject as unknown as () => TeamActionInjected)()
    await expect(actions.updateTask(SESSION, {
      taskId: TASK_ID, expectedRevision: 1, action: 'delete',
    })).resolves.toEqual({
      ok: true,
      value: {
        ok: false,
        error: { code: 'team-task-conflict', message: 'stale' },
      },
    })
  })

  it('returns Remote carrier failures unchanged', async () => {
    const view = await bench({ remoteFailure: 'view' })
    const viewActions = (view.entry()!.inject as unknown as () => TeamActionInjected)()
    await expect(viewActions.load(SESSION)).resolves.toMatchObject({
      ok: false,
      error: { code: 'gateway/internal', message: 'offline' },
    })

    const update = await bench({ remoteFailure: 'update' })
    const updateActions = (update.entry()!.inject as unknown as () => TeamActionInjected)()
    await expect(updateActions.updateTask(SESSION, {
      taskId: TASK_ID, expectedRevision: 1, action: 'delete',
    })).resolves.toMatchObject({
      ok: false,
      error: { code: 'gateway/internal', message: 'offline' },
    })
  })

  it('refreshes the descriptor catalog before opening a continuable teammate address', async () => {
    const b = await bench()
    const actions = (b.entry()!.inject as unknown as () => TeamActionInjected)()
    const member: TeamRosterMember = {
      id: CHILD,
      name: 'worker',
      role: 'teammate',
      status: 'inactive',
      diagnostics: [],
    }
    await actions.openTeammate(SESSION, member)
    expect(b.navigation).toEqual([
      ['refresh', SESSION],
      ['open', {
        parentSessionId: SESSION,
        childSessionId: CHILD,
        mode: 'continuable',
      }],
    ])
  })

  it('routes Team actions from an addressed teammate conversation back through its Lead', async () => {
    const b = await bench({ addressed: true })
    const actions = (b.entry()!.inject as unknown as () => TeamActionInjected)()
    await actions.load(CHILD)
    await actions.openTeammate(CHILD, {
      id: CHILD,
      name: 'worker',
      role: 'teammate',
      status: 'inactive',
      diagnostics: [],
    })
    expect(b.calls[0]).toEqual({ method: 'agentTeams/view', args: [SESSION] })
    expect(b.navigation).toEqual([
      ['refresh', SESSION],
      ['open', {
        parentSessionId: SESSION,
        childSessionId: CHILD,
        mode: 'continuable',
      }],
    ])
  })

  it('does not open a teammate after navigation switches during catalog refresh', async () => {
    const refresh = Promise.withResolvers<undefined>()
    const b = await bench({ refreshGate: refresh.promise })
    const actions = (b.entry()!.inject as unknown as () => TeamActionInjected)()
    const opening = actions.openTeammate(SESSION, {
      id: CHILD,
      name: 'worker',
      role: 'teammate',
      status: 'inactive',
      diagnostics: [],
    })
    expect(b.navigation).toEqual([['refresh', SESSION]])
    b.select('other-session' as SessionId)
    refresh.resolve(undefined)
    await opening
    expect(b.navigation).toEqual([['refresh', SESSION]])
  })

  it('re-registers after the conversation header slot is collapsed and declared again', async () => {
    const b = await bench()
    expect(b.entry()).toBeDefined()
    b.collapseHeader()
    expect(b.entry()).toBeUndefined()
    b.ctx.slots.register({
      name: 'root',
      children: { 'conversation.session.header.actions': { kind: 'list', scope: 'session' } },
    } as never, () => null)
    await Promise.resolve()
    expect(b.entry()).toBeDefined()
  })

  it('registers the hero institution row and opens a created Lead', async () => {
    const b = await bench()
    expect(b.hero()).toBeDefined()
    const actions = (b.hero()!.inject as unknown as () => InstitutionSquadsInjected)()
    expect((await actions.list()).ok).toBe(true)
    expect((await actions.updateSeat({ squadId: 'document', name: 'archivist', model: 'fast' })).ok).toBe(true)
    expect((await actions.models()).ok).toBe(true)
    const created = await actions.createSession('ws' as never)
    await actions.renameSession(created, '文书组')
    await actions.ensure(created, { squadId: 'document' })
    actions.openSession(created)
    const header = b.entry()!.inject!({} as never)
    expect(typeof header.readHtmlPreview).toBe('function')
    expect(typeof header.openWorkspacePath).toBe('function')
    if (typeof header.readHtmlPreview === 'function') await header.readHtmlPreview(SESSION, 'notes/out.html')
    if (typeof header.openWorkspacePath === 'function') await header.openWorkspacePath('/proj/out.html')
    expect(b.calls.map(call => call.method)).toEqual(expect.arrayContaining([
      'agentTeams/listInstitutionSquads',
      'agentTeams/updateInstitutionSeat',
      'session/modelCatalog',
      'session/rename',
      'agentTeams/ensureInstitutionSquad',
      'agentTeams/readHtmlPreview',
      'session/openWorkspacePath',
    ]))
    expect(b.navigation).toContainEqual(['open-session', SESSION])
  })

  it('keeps the node half inert', () => {
    expect(() => { nodeApply() }).not.toThrow()
  })
})

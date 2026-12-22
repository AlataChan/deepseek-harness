/**
 * End-to-end Schedule creation, retarget, tool, and legacy delivery controls
 * against real production AgentPresetRegistry, SessionController, ScheduleService,
 * and ToolSchedule over private inert fixtures and deterministic fake timers.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { ApiSessionAgentController } from '@deepseek-ai/dsh-api-session-controller/src/agent.ts'
import { SessionCommandController } from '@deepseek-ai/dsh-api-session-controller/src/commands.ts'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import { SessionId, SESSION_FORMAT_VERSION, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import { SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { MemoryMediaPool, MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import AgentDefaultModel from '../../../core/agent-default-model/src/index.ts'
import AgentPresetRegistry from '../../../preset/agent-preset-registry/src/index.ts'
import { liveConfig } from '../../../settings/settings/tests/live-config.ts'
import { testSessionPersistence } from '../../../api/session-controller/tests/test-remote.ts'
import * as ToolSchedule from '../../tool-schedule/src/index.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ScheduleService, { ScheduleId, type ScheduleCreateRequest } from '../src/index.ts'
import { scheduleTaskSchema } from '../src/storage.ts'

const STD = 'standard'
const ADV = 'desktop-operation'
const ASSIST = 'desktop-assist'

class ObservationQuery extends SessionQueryEngine {
  async searchSessions(): Promise<never> { throw new Error('Search is outside this fixture') }
  async searchEvents(): Promise<never> { throw new Error('Search is outside this fixture') }
}

const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  try {
    for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
    for (const root of roots.splice(0)) await rm(root, { force: true, recursive: true })
  } finally {
    vi.restoreAllMocks()
    vi.useRealTimers()
  }
})

async function bootRealServices(options: { defaultPreset?: string } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'schedule-reserved-'))
  roots.push(cwd)

  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(new Date('2026-12-01T00:00:00Z'))

  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Loader)
  await ctx.plugin(Storage)
  const backend = new MemoryStorageBackend(new MemoryMediaPool())
  ctx.effect(() => ctx.storage.backend.register('fixture', backend))
  ctx.effect(() => async () => { await backend.close() })
  const facility = new DomainFacility(ctx, { backend: 'fixture' })
  ctx.effect(() => {
    const unmount = ctx.storage.mount('domain', facility)
    ctx.provide('storageDomain', facility)
    return async () => { await facility.closeAll(); unmount() }
  })
  await mountAgentLoopTestDependencies(ctx)

  const persisted = new Map<SessionId, { readonly header: SessionHeader; readonly events: SessionEvent[] }>()
  ctx.on('session/flush', async () => {})
  const adapted = testSessionPersistence(ctx, {
    list: () => Promise.resolve([...persisted.values()].map(item => item.header)),
    stat: (id: SessionId) => {
      const entry = persisted.get(id)
      if (entry === undefined) return Promise.resolve(undefined)
      return Promise.resolve({
        header: entry.header,
        revision: SessionPersistenceRevision(`mem:${id}`),
        eventCount: entry.events.length,
      })
    },
    inspect: (id: SessionId) => {
      const entry = persisted.get(id)
      return Promise.resolve(entry === undefined ? undefined : { meta: entry.header, events: entry.events })
    },
  })
  ctx.provide('sessionPersistence', {
    ...adapted,
    create: async (header: SessionHeader) => {
      const record = { header, events: [] as SessionEvent[] }
      persisted.set(header.id, record)
      return {
        id: header.id,
        header,
        access: 'write',
        cursor: -1,
        append: (event: SessionEvent) => { record.events.push(event) },
        flush: async () => true,
        close: async () => {},
        [Symbol.asyncDispose]: async () => {},
      }
    },
  } as never)

  await ctx.plugin(ObservationQuery)
  await ctx.plugin(AgentDefaultModel, { provider: 'inert', model: 'inert' })
  await mountAgentLoopTestHarness(ctx)

  ctx.provide('typert', {
    lookups: { configure: () => () => {} },
    contexts: { configureHost: () => () => {} },
    remotes: { register: () => () => {} },
  } as never)

  const liveRegistry = await liveConfig(ctx, AgentPresetRegistry, { default: options.defaultPreset ?? STD })
  for (const id of [STD, ADV, ASSIST]) {
    await ctx.agentPresets.register({ id, plugins: [] })
  }

  ctx.provide('attachments', {
    admitPromptContent: async (content: readonly { type: 'text'; text: string }[]) => [...content],
  } as never)
  ctx.provide('fileUploads', {
    resolve: () => undefined,
    bindPrompt: () => ({ commit: () => {}, [Symbol.dispose]: () => {} }),
    retirePrompt: () => {},
  } as never)

  const agents = new ApiSessionAgentController(ctx)
  const commands = new SessionCommandController(ctx, agents, cwd)
  const deliveries: Array<{ readonly id: SessionId; readonly preset: string | undefined; readonly source: string }> = []
  const resolveAgent = vi.fn(async (id: SessionId) => {
    const resolved = await agents.resolveAgent(id)
    if ('agent' in resolved) {
      vi.spyOn(resolved.agent, 'followup').mockImplementation((message) => {
        deliveries.push({
          id,
          preset: ctx.agentPresets.composedPreset(resolved.agent.ctx),
          source: message.source.kind,
        })
      })
    }
    return resolved
  })
  const create = vi.fn(commands.create.bind(commands))
  ctx.provide('sessionController', {
    create,
    resolveAgent,
    prompt: commands.prompt.bind(commands),
  } as never)

  await ctx.plugin(ScheduleService, {})
  return { ctx, cwd, persisted, liveRegistry, agents, commands, create, resolveAgent, deliveries }
}

function seedColdSession(
  persisted: Map<SessionId, { readonly header: SessionHeader; readonly events: SessionEvent[] }>,
  cwd: string,
  id: SessionId,
  preset: string,
): void {
  const header: SessionHeader = {
    version: SESSION_FORMAT_VERSION,
    id,
    createdAt: Date.now(),
    isSeeded: false,
    ...(preset === ASSIST ? { agentPreset: ASSIST } : { cwd, agentPreset: preset }),
  }
  persisted.set(id, { header, events: [] })
}

const after60 = (target: NonNullable<ScheduleCreateRequest['target']>): ScheduleCreateRequest => ({
  title: 'Inert reminder',
  prompt: 'Inert prompt',
  timing: { kind: 'after', after_seconds: 60 },
  target,
})

describe('Central Schedule reserved destination guard with real production services', () => {
  it.each(['new', 'new_once', 'edit', 'existing-cold', 'existing-live', 'tool'] as const)(
    'rejects reserved destination before storage on %s without writes, orphan events, or Agent creation',
    async (route) => {
      const { ctx, cwd, persisted, create, deliveries } = await bootRealServices()
      const changed = vi.fn()
      ctx.on('schedule/changed', changed)
      const reservedTarget = { kind: route === 'new' ? 'new' as const : 'new_once' as const, create: { cwd, agentPreset: ASSIST } }

      if (route === 'new' || route === 'new_once') {
        await expect(ctx.schedule.remoteCreate(after60(reservedTarget))).rejects.toMatchObject({
          code: 'schedule/input-invalid',
          details: { code: 'invalid_rule' },
        })
        expect(await ctx.schedule.catalog()).toEqual([])
      } else if (route === 'edit') {
        const task = await ctx.schedule.remoteCreate(after60({ kind: 'new_once', create: { cwd, agentPreset: STD } }))
        changed.mockClear()
        await expect(ctx.schedule.edit({
          id: task.id,
          action: 'update',
          expectedUpdatedAt: task.updatedAt ?? null,
          patch: { target: reservedTarget },
        })).rejects.toMatchObject({ code: 'invalid_rule' })
        expect(await ctx.schedule.view({ id: task.id })).toEqual(task)
        expect(await ctx.schedule.catalog()).toHaveLength(1)
      } else if (route === 'existing-cold') {
        const coldId = SessionId('stored-reserved')
        seedColdSession(persisted, cwd, coldId, ASSIST)
        await expect(ctx.schedule.remoteCreate(after60({ kind: 'session', sessionId: coldId }))).rejects.toMatchObject({
          code: 'schedule/input-invalid',
          details: { code: 'invalid_rule' },
        })
        expect(await ctx.schedule.catalog()).toEqual([])
        expect(ctx.agents.get(coldId)).toBeUndefined()
      } else if (route === 'existing-live') {
        const liveId = SessionId('live-reserved')
        const handle = await ctx.agents.create({ sessionId: liveId, meta: { agentPreset: ASSIST } })
        try {
          await expect(ctx.schedule.remoteCreate(after60({ kind: 'session', sessionId: liveId }))).rejects.toMatchObject({
            code: 'schedule/input-invalid',
            details: { code: 'invalid_rule' },
          })
          expect(await ctx.schedule.catalog()).toEqual([])
        } finally {
          await handle.dispose()
        }
      } else {
        // Scoped schedule_create tool rejects reserved target cleanly AND agentless execution stays blocked.
        const actorHandle = await ctx.agents.create({
          sessionId: SessionId('ordinary-actor'),
          meta: { cwd, agentPreset: STD },
          setup: async (agentCtx) => { await ctx.agentPresets.mount(agentCtx, STD) },
        })
        try {
          await actorHandle.agent.ctx.plugin(ToolSchedule)
          const agentless = await ctx.tools.execute({
            name: 'schedule_create',
            arguments: after60(reservedTarget),
            callId: ToolCallId('agentless-call'),
            signal: new AbortController().signal,
          })
          expect(agentless.isError).toBe(true)

          const toolRes = await ctx.tools.execute({
            name: 'schedule_create',
            arguments: after60(reservedTarget),
            callId: ToolCallId('tool-call'),
            signal: new AbortController().signal,
            agent: actorHandle.agent,
          })
          expect(toolRes).toMatchObject({ isError: false, value: { code: 'invalid_rule' } })
          expect(await ctx.schedule.catalog()).toEqual([])
        } finally {
          await actorHandle.dispose()
        }
      }

      expect(changed).not.toHaveBeenCalled()
      expect(create).not.toHaveBeenCalled()
      expect(deliveries).toEqual([])
    },
  )

  it('preserves delivery refusal for legacy saved reserved rows and omitted mutable defaults flipped to reserved', async () => {
    const { ctx, cwd, persisted, liveRegistry, create, deliveries } = await bootRealServices()

    // 1. Omitted creation preset remains accepted at creation even if saved default is reserved,
    //    and is refused at delivery by real SessionController.
    await liveRegistry.update({ selectedDefault: ASSIST })
    const implicitTask = await ctx.schedule.remoteCreate(after60({ kind: 'new_once', create: { cwd } }))
    expect(implicitTask.status).toBe('active')
    await expect(ctx.schedule.run({ id: implicitTask.id })).rejects.toThrow(/reserved/)
    expect(deliveries).toEqual([])
    expect((await ctx.schedule.view({ id: implicitTask.id }))).not.toHaveProperty('lastDelivery')

    // 2. Legacy saved rows directly in the schedule domain targeting a reserved new_once preset and a cold reserved session
    //    both fail at delivery with zero followups and zero Agent activation.
    const coldReservedId = SessionId('legacy-cold-reserved')
    seedColdSession(persisted, cwd, coldReservedId, ASSIST)
    const domain = ctx.storageDomain.get('schedule')!
    const tasks = domain.table('tasks')
    const legacyNewId = ScheduleId('legacy-reserved-new')
    const legacyColdTaskId = ScheduleId('legacy-reserved-session')
    const createdAt = '2026-12-01T00:00:00.000Z'
    const scheduledAt = '2026-12-01T00:01:00.000Z'
    await tasks.put(legacyNewId, scheduleTaskSchema.parse({
      record: { id: legacyNewId, kind: 'after', title: 'Legacy new', prompt: 'Inert', afterSeconds: 60, scheduledAt },
      target: { kind: 'new_once', sessionId: SessionId('legacy-new-sid'), create: { cwd, agentPreset: ASSIST } },
      status: 'active',
      createdAt,
      updatedAt: createdAt,
      involvedSessionIds: [SessionId('legacy-new-sid')],
      deliveryHistory: { records: [], earlierRecordsUnavailable: false },
    }))
    await tasks.put(legacyColdTaskId, scheduleTaskSchema.parse({
      record: { id: legacyColdTaskId, kind: 'after', title: 'Legacy cold', prompt: 'Inert', afterSeconds: 60, scheduledAt },
      target: { kind: 'session', sessionId: coldReservedId },
      status: 'active',
      createdAt,
      updatedAt: createdAt,
      involvedSessionIds: [coldReservedId],
      deliveryHistory: { records: [], earlierRecordsUnavailable: false },
    }))

    await expect(ctx.schedule.run({ id: legacyNewId })).rejects.toThrow(/read-only|reserved/)
    await expect(ctx.schedule.run({ id: legacyColdTaskId })).rejects.toThrow(/read-only|reserved|not found/)
    expect(deliveries).toEqual([])
    expect(ctx.agents.get(SessionId('legacy-new-sid'))).toBeUndefined()
    expect(ctx.agents.get(coldReservedId)).toBeUndefined()
    expect(create).toHaveBeenCalled()
  })

  it('allows standard, advanced desktop-operation, and omitted default ordinary schedules to create, retarget, and deliver on deterministic clock', async () => {
    const { ctx, cwd, deliveries } = await bootRealServices()

    const stdTask = await ctx.schedule.remoteCreate(after60({ kind: 'new_once', create: { cwd, agentPreset: STD } }))
    const advTask = await ctx.schedule.remoteCreate(after60({ kind: 'new', create: { cwd, agentPreset: ADV } }))
    const implicitTask = await ctx.schedule.remoteCreate(after60({ kind: 'new_once', create: { cwd } }))

    expect(stdTask.status).toBe('active')
    expect(advTask.status).toBe('active')
    expect(implicitTask.status).toBe('active')

    // Retargeting between ordinary presets succeeds.
    const retargeted = await ctx.schedule.edit({
      id: stdTask.id,
      action: 'update',
      expectedUpdatedAt: stdTask.updatedAt ?? null,
      patch: { target: { kind: 'new_once', create: { cwd, agentPreset: ADV } } },
    })
    expect(retargeted).toMatchObject({ id: stdTask.id, target: { kind: 'new_once', create: { agentPreset: ADV } } })

    // Advance deterministic fake clock to deliver all three ordinary tasks.
    await vi.advanceTimersByTimeAsync(60_000)
    await expect.poll(() => deliveries.length).toBe(3)
    expect(deliveries.map(d => d.source)).toEqual(['schedule', 'schedule', 'schedule'])
    expect(deliveries.map(d => d.preset).sort()).toEqual([ADV, ADV, STD])
  })
})

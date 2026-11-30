/** Fault-path lifecycle tests for dual root session projection acquisition and teardown. */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentService from '@deepseek-ai/dsh-subagent'
import * as SubagentFork from '@deepseek-ai/dsh-subagent-fork-in-process'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import TeamService, { memberExecutionProjectionDefinition, teamProjectionDefinition } from '../src/index.ts'
import { TestSessionQuery } from './test-session-query.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function createHostContext() {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-team-proj-lifecycle-'))
  roots.push(storageRoot)
  await ctx.plugin(JsonlSessionPersistence, { root: storageRoot })
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentService)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  await ctx.plugin(SubagentFork, { providerName: 'fork' })
  return { ctx, catalogPath: join(storageRoot, 'institution-squads.json') }
}

interface ProjectionFaultOptions {
  readonly failExecutionRegister?: Error
  readonly failExecutionDispose?: Error
  readonly failTeamDispose?: Error
}

function installProjectionFaults(ctx: Context, options: ProjectionFaultOptions) {
  const realRegister = ctx.root.sessionProjections.register.bind(ctx.root.sessionProjections)
  const counters = { teamDisposeCalls: 0, executionDisposeCalls: 0 }
  const loggerErrors: unknown[] = []
  vi.spyOn(ctx.logger, 'error').mockImplementation((...args: unknown[]) => {
    loggerErrors.push(...args)
  })

  type RegisterFn = typeof ctx.root.sessionProjections.register
  vi.spyOn(ctx.root.sessionProjections, 'register').mockImplementation(async (
    definition: Parameters<RegisterFn>[0],
  ): ReturnType<RegisterFn> => {
    if (definition.key === memberExecutionProjectionDefinition.key && options.failExecutionRegister !== undefined) {
      throw options.failExecutionRegister
    }
    const handle = await realRegister(definition)
    const realDispose = handle.dispose.bind(handle)
    if (definition.key === memberExecutionProjectionDefinition.key) {
      return {
        ...handle,
        async dispose() {
          counters.executionDisposeCalls += 1
          await realDispose()
          if (options.failExecutionDispose !== undefined) throw options.failExecutionDispose
        },
      }
    }
    if (definition.key === teamProjectionDefinition.key) {
      return {
        ...handle,
        async dispose() {
          counters.teamDisposeCalls += 1
          await realDispose()
          if (options.failTeamDispose !== undefined) throw options.failTeamDispose
        },
      }
    }
    return handle
  })

  return { realRegister, counters, loggerErrors }
}

describe('TeamService dual projection lifecycle fault paths', () => {
  it('disposes the first projection and surfaces the original error when member-execution registration rejects', async () => {
    const { ctx, catalogPath } = await createHostContext()
    const registerFailure = new Error('member-execution registration boom')
    const { realRegister, counters, loggerErrors } = installProjectionFaults(ctx, {
      failExecutionRegister: registerFailure,
    })

    const fiber = ctx.plugin(TeamService, { institutionCatalogPath: catalogPath })
    await vi.waitFor(() => {
      expect(counters.teamDisposeCalls).toBe(1)
      expect(loggerErrors).toContain(registerFailure)
    })

    // Re-registering teamProjectionDefinition succeeds only if the first registration was truly released.
    const freshHandle = await realRegister(teamProjectionDefinition)
    await freshHandle.dispose()
    await fiber.dispose()
    await ctx.fiber.dispose()
  })

  it('surfaces both registration and rollback disposal errors in an AggregateError on double fault', async () => {
    const { ctx, catalogPath } = await createHostContext()
    const registerFailure = new Error('member-execution registration boom')
    const rollbackFailure = new Error('team rollback dispose boom')
    const { loggerErrors } = installProjectionFaults(ctx, {
      failExecutionRegister: registerFailure,
      failTeamDispose: rollbackFailure,
    })

    const fiber = ctx.plugin(TeamService, { institutionCatalogPath: catalogPath })
    await vi.waitFor(() => {
      const aggregate = loggerErrors.find((item): item is AggregateError => item instanceof AggregateError)
      expect(aggregate).toBeDefined()
      expect(aggregate?.errors).toEqual([registerFailure, rollbackFailure])
    })

    await fiber.dispose()
    await ctx.fiber.dispose()
  })

  it('still disposes the team projection and surfaces the original error when execution-handle disposal rejects', async () => {
    const { ctx, catalogPath } = await createHostContext()
    const executionDisposeFailure = new Error('execution handle dispose boom')
    const { realRegister, counters, loggerErrors } = installProjectionFaults(ctx, {
      failExecutionDispose: executionDisposeFailure,
    })

    const fiber = ctx.plugin(TeamService, { institutionCatalogPath: catalogPath })
    await fiber.inertia
    await fiber.dispose()

    expect(counters.executionDisposeCalls).toBe(1)
    expect(counters.teamDisposeCalls).toBe(1)
    expect(loggerErrors).toContain(executionDisposeFailure)

    // Both projections were released cleanly from the root registry.
    const freshTeam = await realRegister(teamProjectionDefinition)
    const freshExec = await realRegister(memberExecutionProjectionDefinition)
    await freshExec.dispose()
    await freshTeam.dispose()
    await ctx.fiber.dispose()
  })

  it('disposes both handles and surfaces an AggregateError when both projection disposals reject', async () => {
    const { ctx, catalogPath } = await createHostContext()
    const executionDisposeFailure = new Error('execution handle dispose boom')
    const teamDisposeFailure = new Error('team handle dispose boom')
    const { counters, loggerErrors } = installProjectionFaults(ctx, {
      failExecutionDispose: executionDisposeFailure,
      failTeamDispose: teamDisposeFailure,
    })

    const fiber = ctx.plugin(TeamService, { institutionCatalogPath: catalogPath })
    await fiber.inertia
    await fiber.dispose()

    expect(counters.executionDisposeCalls).toBe(1)
    expect(counters.teamDisposeCalls).toBe(1)
    const aggregate = loggerErrors.find((item): item is AggregateError => item instanceof AggregateError)
    expect(aggregate).toBeDefined()
    expect(aggregate?.errors).toEqual([executionDisposeFailure, teamDisposeFailure])
    await ctx.fiber.dispose()
  })
})

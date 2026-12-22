/**
 * Supplemental admission and read-only history policy coverage for AgentPresetRegistry:
 * - Built-in reserved preset (`desktop-assist`) denial across all generic operations when no custom guard is registered
 * - Custom reserved-preset guard registration, replacement safety on stale disposers, and admission control
 * - Read-only cold history policy lookup (`undefined` vs registered) and stale-disposer isolation
 */
import type { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, describe, expect, it } from 'vitest'
import type { ReadOnlyHistoryPolicy } from '../src/index.ts'
import { agentOn, contribution, declare, harness } from './harness.ts'

const contexts: Context[] = []

afterEach(async () => {
  while (contexts.length > 0) {
    await contexts.pop()!.fiber.dispose()
  }
})

async function setup(): Promise<Context> {
  const ctx = await harness()
  contexts.push(ctx)
  return ctx
}

describe('reserved preset admission guards and read-only history policies', () => {
  it('refuses built-in reserved preset desktop-assist on every generic operation even without an explicit guard', async () => {
    const ctx = await setup()
    await declare(ctx, contribution('standard'))
    const agent = await agentOn(ctx, 'regular-agent')
    const scope = createScope(ctx, {})

    await expect(ctx.agentPresets.resolve('desktop-assist')).rejects.toSatisfy(
      (err: unknown) => err instanceof RemoteError && err.code === 'agent-preset/reserved',
    )
    await expect(ctx.agentPresets.mount(scope.ctx, 'desktop-assist')).rejects.toSatisfy(
      (err: unknown) => err instanceof RemoteError && err.code === 'agent-preset/reserved',
    )
    await expect(ctx.agentPresets.recompose(agent.ctx, 'desktop-assist')).rejects.toSatisfy(
      (err: unknown) => err instanceof RemoteError && err.code === 'agent-preset/reserved',
    )
    await expect(ctx.agentPresets.select(agent, 'desktop-assist')).rejects.toSatisfy(
      (err: unknown) => err instanceof RemoteError && err.code === 'agent-preset/reserved',
    )
    await expect(ctx.agentPresets.acquireScope('desktop-assist')).rejects.toSatisfy(
      (err: unknown) => err instanceof RemoteError && err.code === 'agent-preset/reserved',
    )

    await scope.dispose()
  })

  it('enforces custom reserved-preset guards including child composeFrom and ignores stale disposers after replacement', async () => {
    const ctx = await setup()
    await declare(ctx, { ...contribution('standard'), id: 'desktop-assist', listed: false })

    let allowAdmission = true
    const observedOps: string[] = []
    const disposeFirst = ctx.agentPresets.registerReservedPresetGuard('desktop-assist', (operation) => {
      observedOps.push(`first:${operation}`)
      if (!allowAdmission) {
        throw new RemoteError('agent-preset/reserved', `denied by first guard: ${operation}`, {
          agentPreset: 'desktop-assist',
          operation,
        })
      }
    })

    const parentScope = createScope(ctx, {})
    await ctx.agentPresets.mount(parentScope.ctx, 'desktop-assist')
    expect(observedOps).toContain('first:mount')

    // Flipping the active first guard to deny must actually refuse operations before replacement.
    allowAdmission = false
    await expect(ctx.agentPresets.resolve('desktop-assist')).rejects.toSatisfy(
      (err: unknown) => err instanceof RemoteError
        && err.code === 'agent-preset/reserved'
        && err.message === 'denied by first guard: resolve',
    )
    expect(observedOps).toContain('first:resolve')

    // Replace guard before calling first disposer; stale disposer must NOT remove the replacement guard.
    const disposeSecond = ctx.agentPresets.registerReservedPresetGuard('desktop-assist', (operation) => {
      observedOps.push(`second:${operation}`)
      if (operation === 'composeFrom') {
        throw new RemoteError('agent-preset/reserved', 'child inheritance blocked', {
          agentPreset: 'desktop-assist',
          operation,
        })
      }
    })
    disposeFirst()

    const childScope = createScope(ctx, {})
    expect(() => ctx.agentPresets.composeFrom(childScope.ctx, parentScope.ctx)).toThrow('child inheritance blocked')
    expect(observedOps).toContain('second:composeFrom')

    // Disposing the active guard reverts to built-in reserved preset enforcement.
    disposeSecond()
    await expect(ctx.agentPresets.resolve('desktop-assist')).rejects.toSatisfy(
      (err: unknown) => err instanceof RemoteError && err.code === 'agent-preset/reserved',
    )

    await childScope.dispose()
    await parentScope.dispose()
  })

  it('looks up read-only cold history policies safely for undefined and replaced registrations', async () => {
    const ctx = await setup()
    expect(ctx.agentPresets.readOnlyHistoryPolicyFor(undefined)).toBeUndefined()
    expect(ctx.agentPresets.readOnlyHistoryPolicyFor('desktop-assist')).toBeUndefined()

    const policyOne: ReadOnlyHistoryPolicy = {
      evaluateHeader: () => ({ visible: false, readOnly: true }),
    }
    const policyTwo: ReadOnlyHistoryPolicy = {
      evaluateHeader: () => ({ visible: true, readOnly: true, displayTitle: 'Assist run' }),
    }

    const disposeOne = ctx.agentPresets.registerReadOnlyHistoryPolicy('desktop-assist', policyOne)
    expect(ctx.agentPresets.readOnlyHistoryPolicyFor('desktop-assist')).toBe(policyOne)

    const disposeTwo = ctx.agentPresets.registerReadOnlyHistoryPolicy('desktop-assist', policyTwo)
    // Stale disposer must not clobber the newer policy.
    disposeOne()
    expect(ctx.agentPresets.readOnlyHistoryPolicyFor('desktop-assist')).toBe(policyTwo)

    disposeTwo()
    expect(ctx.agentPresets.readOnlyHistoryPolicyFor('desktop-assist')).toBeUndefined()
  })
})

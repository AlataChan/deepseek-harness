import { mkdtempSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as SubagentFork from '@deepseek-ai/dsh-subagent-fork-in-process'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import SubagentRuntime, { type SubagentRunEndInfo } from '../src/index.ts'
import { TestSessionQuery } from './test-session-query.ts'

class ScriptedAdapter extends LlmAdapter {
  readonly calls: Array<{ sessionId: string | undefined; text: string }> = []
  private gates = new Map<string, Promise<void>>()

  holdWhen(needle: string, gate: Promise<void>): void {
    this.gates.set(needle, gate)
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const text = options.messages
      .filter(m => m.role === 'user')
      .flatMap(m => m.content.flatMap(b => (b.type === 'text' ? [b.text] : [])))
      .join('\n')
    this.calls.push({ sessionId: options.sessionId, text })
    for (const [needle, gate] of this.gates) {
      if (text.includes(needle)) await gate
    }
    const reply = `ok:${text.slice(0, 20)}`
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: reply }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

async function setup(adapter: ScriptedAdapter) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-subagent-suppress-'))
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  await ctx.plugin(SubagentFork, { providerName: 'fork' })
  ctx.llm.registerAdapter(['mock'], adapter)
  const parentHandle = await ctx.agents.create({
    sessionId: SessionId(randomUUID()),
    meta: { cwd: root },
    agentOptions: { provider: 'mock', model: 'mock-flash' },
  })
  cleanups.push(async () => {
    await parentHandle.dispose()
    await ctx.fiber.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  return { ctx, parent: parentHandle.agent }
}

describe('suppressInitialSettlementNotice on continuable subagents', () => {
  it('suppresses initial standby settlement notice without breaking subagent/end or post-admission cold-resume notices', async () => {
    const adapter = new ScriptedAdapter()
    const { ctx, parent } = await setup(adapter)
    const ended: SubagentRunEndInfo[] = []
    ctx.on('subagent/end', (info) => { ended.push(info) })

    const started = await ctx.subagents.startContinuable({
      provider: 'spawn',
      label: 'standby seat',
      suppressInitialSettlementNotice: true,
      request: {
        parent,
        prompt: [{ type: 'text', text: 'standby-init' }],
      },
      signal: AbortSignal.timeout(5000),
    })

    // Initial standby turn completes and settles cleanly without waking the parent.
    await vi.waitFor(() => {
      expect(ended.some(info => info.id === started.childId)).toBe(true)
      expect(ctx.agents.get(started.childId)).toBeUndefined()
    })
    await parent.whenIdle()
    expect(adapter.calls.filter(c => c.sessionId === parent.id)).toHaveLength(0)
    expect(parent.session.snapshotEvents().filter(e => e.type === 'user/message')).toHaveLength(0)

    // Cold-resuming the child via sendMessage notifies the parent normally upon settlement.
    await ctx.subagents.sendMessage(parent, started.childId, [{ type: 'text', text: 'real-work' }], {
      signal: AbortSignal.timeout(5000),
    })
    await vi.waitFor(() => {
      const parentCalls = adapter.calls.filter(c => c.sessionId === parent.id)
      expect(parentCalls.length).toBeGreaterThanOrEqual(1)
      expect(parentCalls[0]?.text).toContain('Background subagent')
    })
    await parent.whenIdle()
  })

  it('clears initial suppression if a follow-up delivery arrives while the initial activation is still resident', async () => {
    const adapter = new ScriptedAdapter()
    const initGate = Promise.withResolvers<undefined>()
    adapter.holdWhen('standby-resident', initGate.promise)
    const { ctx, parent } = await setup(adapter)

    const started = await ctx.subagents.startContinuable({
      provider: 'spawn',
      label: 'resident standby seat',
      suppressInitialSettlementNotice: true,
      request: {
        parent,
        prompt: [{ type: 'text', text: 'standby-resident' }],
      },
      signal: AbortSignal.timeout(5000),
    })

    await vi.waitFor(() => {
      expect(adapter.calls.some(c => c.sessionId === started.childId && c.text.includes('standby-resident'))).toBe(true)
    })
    // Deliver a follow-up while the child is still live in its initial Activation epoch.
    await ctx.subagents.sendMessage(parent, started.childId, [{ type: 'text', text: 'follow-up-work' }], {
      signal: AbortSignal.timeout(5000),
    })
    initGate.resolve(undefined)

    // Settlement after the follow-up MUST wake the parent normally.
    await vi.waitFor(() => {
      const parentCalls = adapter.calls.filter(c => c.sessionId === parent.id)
      expect(parentCalls.length).toBeGreaterThanOrEqual(1)
      expect(parentCalls[0]?.text).toContain('Background subagent')
    })
    await parent.whenIdle()
  })

  it('keeps default settlement notification when suppressInitialSettlementNotice is omitted', async () => {
    const adapter = new ScriptedAdapter()
    const { ctx, parent } = await setup(adapter)

    await ctx.subagents.startContinuable({
      provider: 'spawn',
      label: 'default child',
      request: {
        parent,
        prompt: [{ type: 'text', text: 'default-init' }],
      },
      signal: AbortSignal.timeout(5000),
    })

    await vi.waitFor(() => {
      const parentCalls = adapter.calls.filter(c => c.sessionId === parent.id)
      expect(parentCalls.length).toBeGreaterThanOrEqual(1)
      expect(parentCalls[0]?.text).toContain('Background subagent')
    })
    await parent.whenIdle()
  })
})

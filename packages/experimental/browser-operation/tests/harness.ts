/**
 * Shared test harness helpers for `packages/experimental/browser-operation/tests`.
 * @module tests/harness
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import { unsupportedInbox } from '@deepseek-ai/dsh-agent-loop-testkit'
import AttachmentLocal from '@deepseek-ai/dsh-attachment-local'
import BrowserUseRegistry from '@deepseek-ai/dsh-browser-use'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'

export interface TestHostFixture {
  readonly ctx: Context
  readonly tempDir: string
  createAgent: (id: string, modelOptions?: { provider?: string; model?: string }) => Promise<{
    agent: Agent
    dispose: () => Promise<void>
  }>
  dispose: () => Promise<void>
}

export async function createTestHost(options: { withAttachments?: boolean } = {}): Promise<TestHostFixture> {
  const tempDir = await mkdtemp(join(tmpdir(), 'dsh-bo-test-'))
  const ctx = new Context()
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(BrowserUseRegistry)
  await ctx.plugin(SystemPrompt, { personaPrefix: '' })
  await ctx.plugin(Tools, { mode: 'native' })
  if (options.withAttachments) {
    await ctx.plugin(AttachmentLocal, { dshHome: join(tempDir, 'dsh-home') })
  }

  const createAgent = async (id: string, modelOptions: { provider?: string; model?: string } = {}) => {
    const fiber = ctx.plugin(() => {})
    const session = Session.create(SessionId(id))
    const agent: Agent = {
      model: { current: () => undefined, select: () => {}, origin: () => null },
      id: session.id,
      session,
      ctx: fiber.ctx,
      options: modelOptions,
      status: 'idle',
      inbox: unsupportedInbox(),
      send() {},
      followup() {},
      inject() {},
      cancel() {},
      steer: () => ({ outcome: Promise.resolve({ status: 'rejected' as const }) }),
      runMaintenance: task => task(new AbortController().signal),
      whenIdle: () => Promise.resolve(undefined),
    }
    const unregister = ctx.agents.register(agent)
    await unregister
    return {
      agent,
      async dispose() {
        await fiber.dispose()
        await unregister()
      },
    }
  }

  return {
    ctx,
    tempDir,
    createAgent,
    async dispose() {
      await ctx.fiber.dispose()
      await rm(tempDir, { recursive: true, force: true })
    },
  }
}

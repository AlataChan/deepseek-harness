/** Keyless real-Agent, JSONL and SQLite integration fixture. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { mountDirectoryFixture } from '@deepseek-ai/dsh-working-directory-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import { IngressStorage, TenantReceiptStorage, ingressDomainSpec, tenantReceiptDomainSpec } from '../src/storage.ts'
import { parseOperatorId, parseTargetTenantId } from '../src/types.ts'
import { TenantRuntimeService, type AgentSessionProvider, type PrivateRouteServices, type TeamSessionHooks } from '../src/runtime-service.ts'
import type { TaskAuthority } from '../src/task-authority.ts'
import type { TeamExecution } from '../src/team-execution.ts'

/** Adapter whose optional blocking mode waits for real Agent cancellation. */
class FixtureAdapter extends LlmAdapter {
  calls = 0
  constructor(private readonly block: boolean) { super() }
  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls++
    if (this.block && !options.signal?.aborted) {
      await new Promise<void>(resolve => options.signal?.addEventListener('abort', () =>{  resolve() }, { once: true }))
      options.signal?.throwIfAborted()
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'public final reply' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'public final reply' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/** Optional private-route and standing-team services. Both team fields are set together. */
export interface ServiceFixtureExtras {
  readonly tasks?: TaskAuthority
  readonly routes?: PrivateRouteServices
  readonly teams?: TeamExecution
  readonly teamHooks?: TeamSessionHooks
}

/**
 * @param block - Whether the model waits for cancellation.
 * @param toolsMode - Tool presentation mode for native and nested dispatch controls.
 * @param attach - Adds the private route or standing team after storage is open.
 * @returns Owned fixture with real persistence and idempotent teardown.
 */
export async function createServiceFixture(
  block = false,
  toolsMode: 'native' | 'ptc' = 'native',
  attach?: (parts: { facility: DomainFacility; directory: string }) => Promise<ServiceFixtureExtras>,
) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-im-service-'))
  const ctx = new Context()
  let sqlite: SqliteStorageBackend | undefined
  const handles = new Map<string, AgentHandle>()
  const settlementWaiters = new Set<() => void>()
  const notifyReceiptSettled = () => {
    for (const resolve of settlementWaiters) resolve()
    settlementWaiters.clear()
  }
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    notifyReceiptSettled()
    for (const handle of handles.values()) handle.agent.cancel({ kind: 'user' })
    for (const handle of handles.values()) await handle.dispose()
    await ctx.fiber.dispose()
    await sqlite?.close()
    await rm(directory, { recursive: true, force: true })
  }
  try {
    await mountAgentLoopTestDependencies(ctx, { tools: { mode: toolsMode } })
    if (toolsMode === 'ptc') await mountDirectoryFixture(ctx, directory)
    await ctx.plugin(JsonlSessionPersistence, { root: join(directory, 'sessions'), compression: 'none' })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(Storage)
    sqlite = new SqliteStorageBackend({ path: join(directory, 'im.sqlite'), journalMode: 'wal' })
    ctx.storage.backend.register('sqlite', sqlite)
    const facility = new DomainFacility(ctx, { backend: 'sqlite', routes: {} })
    const ingress = new IngressStorage(await facility.open(ingressDomainSpec))
    const receipts = new TenantReceiptStorage(await facility.open(tenantReceiptDomainSpec))
    const originalMarkCompleted = receipts.markCompleted.bind(receipts)
    receipts.markCompleted = async (...args) => {
      const record = await originalMarkCompleted(...args)
      notifyReceiptSettled()
      return record
    }
    const originalMarkFailed = receipts.markFailed.bind(receipts)
    receipts.markFailed = async (...args) => {
      const record = await originalMarkFailed(...args)
      notifyReceiptSettled()
      return record
    }
    const originalMarkCancelled = receipts.markCancelled.bind(receipts)
    receipts.markCancelled = async (...args) => {
      const record = await originalMarkCancelled(...args)
      notifyReceiptSettled()
      return record
    }
    const adapter = new FixtureAdapter(block)
    ctx.llm.registerAdapter(['fixture'], adapter)
    const operatorId = parseOperatorId('operator-a')
    const provider: AgentSessionProvider = {
      async getOrCreateAgent(conversationKey, _operator, signal, reservedSessionId, executionCwd) {
        signal.throwIfAborted()
        let handle = handles.get(conversationKey)
        if (!handle) {
          handle = await ctx.agents.create({
            sessionId: reservedSessionId ?? SessionId(randomUUID()), meta: { cwd: executionCwd ?? directory },
            agentOptions: { provider: 'fixture', model: 'fixture' }, signal,
          })
          handles.set(conversationKey, handle)
        } else if (reservedSessionId !== undefined && handle.agent.session.id !== reservedSessionId) {
          throw new Error('reserved session mismatch')
        }
        return handle.agent
      },
      async readSessionLog(id) {
        if (!Array.from(handles.values()).some(handle => handle.agent.session.id === id)) return undefined
        if (!await ctx.sessionPersistence.stat(id)) return undefined
        const stored = await ctx.sessionPersistence.open(id, 'read')
        try { return { id, events: (await stored.read(0, 5000)).events } } finally { await stored.close() }
      },
      async flushSessions() {
        for (const handle of handles.values()) await this.flushSession(handle.agent.session.id)
      },
      async flushSession(sessionId) {
        const handle = [...handles.values()].find(item => item.agent.session.id === sessionId)
        if (!handle) throw new Error(`Failed to flush session '${sessionId}': session is not owned`)
        const flushed = await ctx.sessions.flush(handle.agent.session)
        if (!flushed) throw new Error(`Failed to flush session '${sessionId}' to persistent storage`)
      },
    }
    const extras = attach ? await attach({ facility, directory }) : {}
    const runtime = new TenantRuntimeService({ tenantId: parseTargetTenantId('runtime-a'), operatorIds: [operatorId], shutdownTimeoutMs: 1000, maxActiveDeliveries: 1 }, receipts, provider,
      extras.tasks, extras.routes, extras.teams, extras.teamHooks)
    const waitRuntimeTurnSettled = async (): Promise<void> => {
      const liveHandles = [...handles.values()]
      if (liveHandles.length > 0) {
        await Promise.all(liveHandles.map(handle => handle.agent.whenIdle()))
      }
      if (runtime.hasOpenReceipt() && !closed) {
        await new Promise<void>((resolve) => {
          if (!runtime.hasOpenReceipt() || closed) { resolve(); return }
          settlementWaiters.add(resolve)
        })
      }
      // Yield one turn so TenantRuntimeService.finishDelivery's finally clears activeAgents.
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    return { ctx, directory, adapter, ingress, receipts, runtime, provider, handles, operatorId, facility, waitRuntimeTurnSettled, close }
  } catch (error) {
    await close()
    throw error
  }
}

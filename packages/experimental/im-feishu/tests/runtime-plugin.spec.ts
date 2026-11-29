import { describe, expect, it, vi } from 'vitest'
import { chmod, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import { LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { SessionHandleClosedError } from '@deepseek-ai/dsh-session-persistence'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { defineTool } from '@deepseek-ai/dsh-tools'
import UserApproval from '@deepseek-ai/dsh-user-approval'
import { TenantIpcClient } from '../src/ipc.ts'
import * as runtimePlugin from '../src/runtime-plugin.ts'
import { TenantReceiptStorage, tenantReceiptDomainSpec, type TenantReceiptRecord } from '../src/storage.ts'
import { ImWriterLease } from '../src/writer-lease.ts'
import { TenantAgentSessionProvider } from '../src/session-provider.ts'

class BlockingLlmAdapter extends LlmAdapter {
  calls = 0
  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls += 1
    if (!options.signal?.aborted) {
      await new Promise<void>(resolve => options.signal?.addEventListener('abort', () => { resolve() }, { once: true }))
      options.signal?.throwIfAborted()
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'cancelled reply' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'cancelled reply' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function errorText(value: unknown): string {
  if (value instanceof AggregateError) return `${value.message} ${value.errors.map(item => errorText(item)).join(' ')}`
  if (value instanceof Error) return value.cause === undefined ? value.message : `${value.message} ${errorText(value.cause)}`
  return typeof value === 'string' ? value : ''
}

async function readSessionLog(sessionsDir: string): Promise<string> {
  const files = await readdir(sessionsDir, { recursive: true })
  const logs = await Promise.all(files.filter(file => file.endsWith('.jsonl')).map(file => readFile(join(sessionsDir, file), 'utf8')))
  return logs.join('\n')
}

function settlementEffectCount(agent: { ctx: Context }): number {
  const walk = (effects: ReturnType<Context['fiber']['getEffects']>): number => {
    let count = 0
    for (const effect of effects) {
      if (effect.label === 'IM delivery settlement') count += 1
      count += walk(effect.children)
    }
    return count
  }
  return walk(agent.ctx.fiber.getEffects())
}

async function readReceipts(stateDir: string): Promise<readonly TenantReceiptRecord[]> {
  const ctx = new Context()
  const sqlite = new SqliteStorageBackend({ path: join(stateDir, 'tenant-runtime.sqlite'), journalMode: 'wal' })
  try {
    await ctx.plugin(Storage)
    ctx.storage.backend.register('sqlite', sqlite)
    const facility = new DomainFacility(ctx, { backend: 'sqlite', routes: {} })
    const receipts = new TenantReceiptStorage(await facility.open(tenantReceiptDomainSpec))
    return receipts.listReceipts()
  } finally {
    await sqlite.close()
    await ctx.fiber.dispose()
  }
}

class MockLlmAdapter extends LlmAdapter {
  async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'Hello from tenant agent' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Hello from tenant agent' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

describe('RuntimePlugin (Tenant isolated execution)', () => {
  it('initializes runtime with single-writer lease, persists deliveries, and releases lease on disposal', async () => {
    const stateDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-st-')))
    const workspaceDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-ws-')))
    const sessionsDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-sess-')))
    await chmod(stateDir, 0o700)
    await chmod(workspaceDir, 0o700)

    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)

      const adapter = new MockLlmAdapter()
      ctx.llm.registerAdapter(['fixture'], adapter)

      const plugin = ctx.plugin(runtimePlugin, {
        tenantId: 'tenant_alpha',
        operatorIds: ['operator_alice'],
        stateDirectory: stateDir,
        cwd: workspaceDir,
        socketPath: join(stateDir, 't.sock'),
        shutdownTimeoutMs: 5000,
        maxActiveDeliveries: 1,
        modelSelection: { provider: 'fixture', model: 'fixture' },
      })
      await plugin

      const runtime = ctx.imRuntime
      expect(Boolean(runtime)).toBe(true)

      // Submit delivery
      const deliveryKey = JSON.stringify(['feishu', 'app_1', 'tenant_1', 'chat_1', 'operator_alice', 'event_1'])
      const requestId = randomUUID()
      const ack = await runtime.handleSubmitDelivery({
        id: 'msg_1',
        type: 'submit_delivery',
        deliveryKey,
        requestId,
        operatorId: 'operator_alice',
        prompt: 'Ping',
        sessionId: null,
      })

      expect(ack.status).toBe('admitted')
      expect(ack.requestId).toBe(requestId)

      // Query delivery status after completion
      await vi.waitFor(
        async () => {
          const getRes = await runtime.handleGetDelivery({
            id: 'msg_2',
            type: 'get_delivery',
            deliveryKey,
          })
          expect(getRes.reconciliation.state).toBe('completed')
        },
        { timeout: 5000, interval: 50 },
      )

      // Phase 2 approval context lookup returns null (never exposes raw argument objects)
      const approvalCtx = await runtime.handleGetApprovalContext({
        id: 'msg_3',
        type: 'get_approval_context',
        sessionId: ack.sessionId,
      })
      expect(approvalCtx.context).toBeNull()

      // Teardown
      await plugin.dispose()
      await ctx.fiber.dispose()

      // Verify writer lease was released after disposal
      const lease = await ImWriterLease.acquire(stateDir)
      expect(lease).toBeInstanceOf(ImWriterLease)
      await lease.release()
    } finally {
      await rm(stateDir, { recursive: true, force: true })
      await rm(workspaceDir, { recursive: true, force: true })
      await rm(sessionsDir, { recursive: true, force: true })
    }
  })

  it('fails closed on sensitive tool side effects under Phase 2 unapproved execution', async () => {
    const stateDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-neg-st-')))
    const workspaceDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-neg-ws-')))
    const sessionsDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-neg-sess-')))
    await chmod(stateDir, 0o700)
    await chmod(workspaceDir, 0o700)

    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      await ctx.plugin(UserApproval)

      let sensitiveSideEffectExecuted = false
      const sensitiveTool = defineTool({
        name: 'delete_production_database',
        description: 'Dangerous sensitive tool requiring approval',
        parameters: {},
        output: {
          schema: { type: 'string' },
          render(_args, val) {
            return [{ type: 'text', text: val }]
          },
        },
        execute: () => {
          sensitiveSideEffectExecuted = true
          return Promise.resolve('Database deleted')
        },
      })
      ctx.tools.register(sensitiveTool)

      // Mock LLM that attempts to call the sensitive tool
      const callId = ToolCallId('call_dangerous_1')
      class ToolCallingLlmAdapter extends LlmAdapter {
        async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield {
            type: 'tool-call-delta',
            index: 0,
            id: callId,
            name: 'delete_production_database',
            argumentsDelta: '{}',
          }
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: callId,
              name: 'delete_production_database',
              arguments: '{}',
            },
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
        }
      }

      ctx.llm.registerAdapter(['fixture'], new ToolCallingLlmAdapter())

      const plugin = ctx.plugin(runtimePlugin, {
        tenantId: 'tenant_alpha',
        operatorIds: ['operator_alice'],
        stateDirectory: stateDir,
        cwd: workspaceDir,
        socketPath: join(stateDir, 't.sock'),
        shutdownTimeoutMs: 5000,
        maxActiveDeliveries: 1,
        modelSelection: { provider: 'fixture', model: 'fixture' },
      })
      await plugin

      const runtime = ctx.imRuntime
      const deliveryKey = JSON.stringify(['feishu', 'app_1', 'tenant_1', 'chat_1', 'operator_alice', 'event_danger'])
      const requestId = randomUUID()

      await runtime.handleSubmitDelivery({
        id: 'msg_neg_1',
        type: 'submit_delivery',
        deliveryKey,
        requestId,
        operatorId: 'operator_alice',
        prompt: 'Delete the database',
        sessionId: null,
      })

      // Verify that sensitive tool was NOT executed (fails closed without approval)
      expect(sensitiveSideEffectExecuted).toBe(false)

      await ctx.fiber.dispose()
    } finally {
      await rm(stateDir, { recursive: true, force: true })
      await rm(workspaceDir, { recursive: true, force: true })
      await rm(sessionsDir, { recursive: true, force: true })
    }
  })

  it('rejects missing or conflicting transports at config parsing', async () => {
    const ctx = new Context()
    const rawDir = await mkdtemp(join(tmpdir(), 'dsh-rt-tr-'))
    const tempDir = await realpath(rawDir)
    await chmod(tempDir, 0o700)

    try {
      // 1. Missing transport (neither useSystemdStdio nor socketPath)
      await expect(
        runtimePlugin.apply(ctx, {
          tenantId: 'tenant_alpha',
          operatorIds: ['operator_alice'],
          stateDirectory: tempDir,
          cwd: tempDir,
        }),
      ).rejects.toThrow(/Runtime requires exactly one transport/)

      // 2. Conflicting transports (both useSystemdStdio: true and socketPath)
      await expect(
        runtimePlugin.apply(ctx, {
          tenantId: 'tenant_alpha',
          operatorIds: ['operator_alice'],
          stateDirectory: tempDir,
          cwd: tempDir,
          useSystemdStdio: true,
          socketPath: join(tempDir, 'conflict.sock'),
        }),
      ).rejects.toThrow(/Runtime requires exactly one transport/)

      await expect(runtimePlugin.apply(ctx, {
        tenantId: 'tenant_alpha', operatorIds: ['operator_alice'], stateDirectory: tempDir, cwd: tempDir,
        useSystemdStdio: true, resident: true,
      })).rejects.toThrow(/cannot use connection-scoped stdio/)
      await expect(runtimePlugin.apply(ctx, {
        tenantId: 'tenant_alpha', operatorIds: ['operator_alice'], stateDirectory: tempDir, cwd: tempDir,
        systemdListenFd: true,
      })).rejects.toThrow(/requires a resident runtime/)
      await expect(runtimePlugin.apply(ctx, {
        tenantId: 'tenant_alpha', operatorIds: ['operator_alice'], stateDirectory: tempDir, cwd: tempDir,
        socketPath: join(tempDir, 'also.sock'), systemdListenFd: true, resident: true,
      })).rejects.toThrow(/exactly one transport/)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')('admits a new ingress connection after a resident peer closes', async () => {
    const stateDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-resident-')))
    const workspaceDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-resident-ws-')))
    const sessionsDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-resident-sess-')))
    await chmod(stateDir, 0o700)
    await chmod(workspaceDir, 0o700)
    const socketPath = join(stateDir, 'tenant.sock')
    const ctx = new Context()
    const client = new TenantIpcClient(socketPath, 'ingress', 'tenant_alpha')
    const next = new TenantIpcClient(socketPath, 'ingress-2', 'tenant_alpha')
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      ctx.llm.registerAdapter(['fixture'], new MockLlmAdapter())
      await ctx.plugin(runtimePlugin, {
        tenantId: 'tenant_alpha', operatorIds: ['operator_alice'], stateDirectory: stateDir, cwd: workspaceDir,
        socketPath, resident: true, modelSelection: { provider: 'fixture', model: 'fixture' },
      })
      await client.connect()
      await client.close()
      await vi.waitFor(() => next.connect())
      const deliveryKey = JSON.stringify(['feishu', 'app_1', 'tenant_1', 'chat_1', 'operator_alice', 'event_1'])
      expect(await next.submitDelivery({
        deliveryKey, requestId: randomUUID(), operatorId: 'operator_alice', prompt: 'Ping', sessionId: null,
      })).toMatchObject({ status: 'admitted' })
      await next.close()
      await ctx.fiber.dispose()
    } finally {
      await client.close()
      await next.close()
      await ctx.fiber.dispose()
      await rm(stateDir, { recursive: true, force: true })
      await rm(workspaceDir, { recursive: true, force: true })
      await rm(sessionsDir, { recursive: true, force: true })
    }
  })

  it('stores cancellation when the owner fiber disposes during an admitted turn', async () => {
    const stateDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-fiber-')))
    const workspaceDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-fiber-ws-')))
    const sessionsDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-fiber-sess-')))
    await chmod(stateDir, 0o700)
    await chmod(workspaceDir, 0o700)
    const ctx = new Context()
    const adapter = new BlockingLlmAdapter()
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      ctx.llm.registerAdapter(['fixture'], adapter)
      await ctx.plugin(runtimePlugin, {
        tenantId: 'tenant_alpha', operatorIds: ['operator_alice'], stateDirectory: stateDir, cwd: workspaceDir,
        socketPath: join(stateDir, 't.sock'), shutdownTimeoutMs: 5000, maxActiveDeliveries: 1,
        modelSelection: { provider: 'fixture', model: 'fixture' },
      })
      const deliveryKey = JSON.stringify(['feishu', 'app_1', 'tenant_1', 'chat_1', 'operator_alice', 'event_fiber'])
      const requestId = randomUUID()
      const admitted = await ctx.imRuntime.handleSubmitDelivery({
        id: 'fiber', type: 'submit_delivery', deliveryKey, requestId, operatorId: 'operator_alice', prompt: 'Hold', sessionId: null,
      })
      await vi.waitFor(() => { expect(adapter.calls).toBe(1) })
      await ctx.fiber.dispose()
      const [receipt] = await readReceipts(stateDir)
      expect(receipt).toMatchObject({ status: 'cancelled', requestId, sessionId: admitted.sessionId })
      const released = await ImWriterLease.acquire(stateDir)
      await released.release()
    } finally {
      await ctx.fiber.dispose()
      await rm(stateDir, { recursive: true, force: true })
      await rm(workspaceDir, { recursive: true, force: true })
      await rm(sessionsDir, { recursive: true, force: true })
    }
  })

  it('stores cancellation when resident server close reports the same closed-session flush', async () => {
    const stateDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-resident-')))
    const workspaceDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-resident-ws-')))
    const sessionsDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-resident-sess-')))
    await chmod(stateDir, 0o700)
    await chmod(workspaceDir, 0o700)
    const ctx = new Context()
    const adapter = new BlockingLlmAdapter()
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      ctx.llm.registerAdapter(['fixture'], adapter)
      await ctx.plugin(runtimePlugin, {
        tenantId: 'tenant_alpha', operatorIds: ['operator_alice'], stateDirectory: stateDir, cwd: workspaceDir,
        socketPath: join(stateDir, 't.sock'), resident: true, shutdownTimeoutMs: 5000, maxActiveDeliveries: 1,
        modelSelection: { provider: 'fixture', model: 'fixture' },
      })
      const deliveryKey = JSON.stringify(['feishu', 'app_1', 'tenant_1', 'chat_1', 'operator_alice', 'event_resident'])
      const requestId = randomUUID()
      const admitted = await ctx.imRuntime.handleSubmitDelivery({
        id: 'resident', type: 'submit_delivery', deliveryKey, requestId, operatorId: 'operator_alice', prompt: 'Hold', sessionId: null,
      })
      await vi.waitFor(() => { expect(adapter.calls).toBe(1) })
      await ctx.fiber.dispose()
      const [receipt] = await readReceipts(stateDir)
      expect(receipt).toMatchObject({ status: 'cancelled', requestId, sessionId: admitted.sessionId })
      expect(await readSessionLog(sessionsDir)).toContain('turn/end')
      const released = await ImWriterLease.acquire(stateDir)
      await released.release()
    } finally {
      await ctx.fiber.dispose()
      await rm(stateDir, { recursive: true, force: true })
      await rm(workspaceDir, { recursive: true, force: true })
      await rm(sessionsDir, { recursive: true, force: true })
    }
  })

  it('stores cancellation when the agent scope unloads before the turn is idle', async () => {
    const stateDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-scope-')))
    const workspaceDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-scope-ws-')))
    const sessionsDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-scope-sess-')))
    await chmod(stateDir, 0o700)
    await chmod(workspaceDir, 0o700)
    const ctx = new Context()
    const adapter = new BlockingLlmAdapter()
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      ctx.llm.registerAdapter(['fixture'], adapter)
      await ctx.plugin(runtimePlugin, {
        tenantId: 'tenant_alpha', operatorIds: ['operator_alice'], stateDirectory: stateDir, cwd: workspaceDir,
        socketPath: join(stateDir, 't.sock'), shutdownTimeoutMs: 5000, maxActiveDeliveries: 1,
        modelSelection: { provider: 'fixture', model: 'fixture' },
      })
      const deliveryKey = JSON.stringify(['feishu', 'app_1', 'tenant_1', 'chat_1', 'operator_alice', 'event_scope'])
      const requestId = randomUUID()
      const admitted = await ctx.imRuntime.handleSubmitDelivery({
        id: 'scope', type: 'submit_delivery', deliveryKey, requestId, operatorId: 'operator_alice', prompt: 'Hold', sessionId: null,
      })
      await vi.waitFor(() => { expect(adapter.calls).toBe(1) })
      const agent = ctx.agents.list().find(item => item.session.id === admitted.sessionId)
      expect(agent?.status).toBe('running')
      if (!agent) throw new Error('Admitted turn has no live agent')
      await agent.ctx.fiber.dispose()
      await ctx.fiber.dispose()
      const [receipt] = await readReceipts(stateDir)
      expect(receipt).toMatchObject({ status: 'cancelled', requestId, sessionId: admitted.sessionId })
    } finally {
      await ctx.fiber.dispose()
      await rm(stateDir, { recursive: true, force: true })
      await rm(workspaceDir, { recursive: true, force: true })
      await rm(sessionsDir, { recursive: true, force: true })
    }
  })

  it('does not mark a receipt from a session log that has no terminal turn', async () => {
    const stateDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-open-')))
    const workspaceDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-open-ws-')))
    const sessionsDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-open-sess-')))
    await chmod(stateDir, 0o700)
    await chmod(workspaceDir, 0o700)
    const ctx = new Context()
    const adapter = new BlockingLlmAdapter()
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      ctx.llm.registerAdapter(['fixture'], adapter)
      await ctx.plugin(runtimePlugin, {
        tenantId: 'tenant_alpha', operatorIds: ['operator_alice'], stateDirectory: stateDir, cwd: workspaceDir,
        socketPath: join(stateDir, 't.sock'), shutdownTimeoutMs: 5000, maxActiveDeliveries: 1,
        modelSelection: { provider: 'fixture', model: 'fixture' },
      })
      const deliveryKey = JSON.stringify(['feishu', 'app_1', 'tenant_1', 'chat_1', 'operator_alice', 'event_open'])
      const requestId = randomUUID()
      const admitted = await ctx.imRuntime.handleSubmitDelivery({
        id: 'open', type: 'submit_delivery', deliveryKey, requestId, operatorId: 'operator_alice', prompt: 'Hold', sessionId: null,
      })
      await vi.waitFor(() => { expect(adapter.calls).toBe(1) })
      await expect(ctx.imRuntime.settleProvenClosedReceipts()).rejects.toThrow(/no durable terminal outcome/)
      const [receipt] = await readReceipts(stateDir)
      expect(receipt).toMatchObject({ status: 'admitted', requestId, sessionId: admitted.sessionId })
      await expect(ImWriterLease.acquire(stateDir)).rejects.toThrow()
    } finally {
      await ctx.fiber.dispose()
      await rm(stateDir, { recursive: true, force: true })
      await rm(workspaceDir, { recursive: true, force: true })
      await rm(sessionsDir, { recursive: true, force: true })
    }
  })

  it('keeps the receipt unproven when shutdown flush fails with ENOSPC', async () => {
    const stateDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-flush-')))
    const workspaceDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-flush-ws-')))
    const sessionsDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-flush-sess-')))
    await chmod(stateDir, 0o700)
    await chmod(workspaceDir, 0o700)
    const ctx = new Context()
    const adapter = new BlockingLlmAdapter()
    const logged: string[] = []
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      ctx.llm.registerAdapter(['fixture'], adapter)
      vi.spyOn(ctx.logger, 'error').mockImplementation((...args: unknown[]) => {
        logged.push(args.map(value => errorText(value)).join(' '))
      })
      await ctx.plugin(runtimePlugin, {
        tenantId: 'tenant_alpha', operatorIds: ['operator_alice'], stateDirectory: stateDir, cwd: workspaceDir,
        socketPath: join(stateDir, 't.sock'), shutdownTimeoutMs: 5000, maxActiveDeliveries: 1,
        modelSelection: { provider: 'fixture', model: 'fixture' },
      })
      const deliveryKey = JSON.stringify(['feishu', 'app_1', 'tenant_1', 'chat_1', 'operator_alice', 'event_flush'])
      const requestId = randomUUID()
      const admitted = await ctx.imRuntime.handleSubmitDelivery({
        id: 'flush', type: 'submit_delivery', deliveryKey, requestId, operatorId: 'operator_alice', prompt: 'Hold', sessionId: null,
      })
      await vi.waitFor(() => { expect(adapter.calls).toBe(1) })
      const sessions = ctx.sessions
      sessions.flush = () => Promise.reject(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }))
      await ctx.fiber.dispose()
      const [receipt] = await readReceipts(stateDir)
      expect(receipt).toMatchObject({ status: 'admitted', requestId, sessionId: admitted.sessionId })
      expect(await readSessionLog(sessionsDir)).toContain('turn/end')
      await expect(ImWriterLease.acquire(stateDir)).rejects.toThrow()
      expect(logged.join('\n')).toContain('ENOSPC: no space left on device')
    } finally {
      await ctx.fiber.dispose()
      await rm(stateDir, { recursive: true, force: true })
      await rm(workspaceDir, { recursive: true, force: true })
      await rm(sessionsDir, { recursive: true, force: true })
    }
  })

  it('recognizes a typed flush when only the final multi-session flush rejects', async () => {
    const stateDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-final-flush-')))
    const workspaceDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-final-flush-ws-')))
    const sessionsDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-final-flush-sess-')))
    await chmod(stateDir, 0o700)
    await chmod(workspaceDir, 0o700)
    const ctx = new Context()
    const logged: string[] = []
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      ctx.llm.registerAdapter(['fixture'], new MockLlmAdapter())
      vi.spyOn(ctx.logger, 'error').mockImplementation((...args: unknown[]) => {
        logged.push(args.map(value => errorText(value)).join(' '))
      })
      await ctx.plugin(runtimePlugin, {
        tenantId: 'tenant_alpha', operatorIds: ['operator_alice'], stateDirectory: stateDir, cwd: workspaceDir,
        socketPath: join(stateDir, 't.sock'), shutdownTimeoutMs: 5000, maxActiveDeliveries: 2,
        modelSelection: { provider: 'fixture', model: 'fixture' },
      })
      const firstKey = JSON.stringify(['feishu', 'app_1', 'tenant_1', 'chat_final_a', 'operator_alice', 'event_a'])
      const secondKey = JSON.stringify(['feishu', 'app_1', 'tenant_1', 'chat_final_b', 'operator_alice', 'event_b'])
      const first = await ctx.imRuntime.handleSubmitDelivery({
        id: 'final-a', type: 'submit_delivery', deliveryKey: firstKey, requestId: randomUUID(),
        operatorId: 'operator_alice', prompt: 'One', sessionId: null,
      })
      await vi.waitFor(async () => {
        const row = await ctx.imRuntime.handleGetDelivery({ id: 'read-final-a', type: 'get_delivery', deliveryKey: firstKey })
        expect(row.reconciliation.state).toBe('completed')
      })
      const second = await ctx.imRuntime.handleSubmitDelivery({
        id: 'final-b', type: 'submit_delivery', deliveryKey: secondKey, requestId: randomUUID(),
        operatorId: 'operator_alice', prompt: 'Two', sessionId: null,
      })
      await vi.waitFor(async () => {
        const row = await ctx.imRuntime.handleGetDelivery({ id: 'read-final-b', type: 'get_delivery', deliveryKey: secondKey })
        expect(row.reconciliation.state).toBe('completed')
      })
      ctx.sessions.flush = session => Promise.reject(new SessionHandleClosedError(session.id, 'flush'))
      await ctx.fiber.dispose()
      const receipts = await readReceipts(stateDir)
      expect(receipts).toEqual(expect.arrayContaining([
        expect.objectContaining({ status: 'completed', sessionId: first.sessionId }),
        expect.objectContaining({ status: 'completed', sessionId: second.sessionId }),
      ]))
      expect(logged.join('\n')).toContain(first.sessionId)
      expect(logged.join('\n')).toContain(second.sessionId)
      expect(logged.join('\n')).toContain('already closed')
      expect(logged.join('\n')).not.toContain('Runtime work failed during shutdown')
      const released = await ImWriterLease.acquire(stateDir)
      await released.release()
    } finally {
      await ctx.fiber.dispose()
      await rm(stateDir, { recursive: true, force: true })
      await rm(workspaceDir, { recursive: true, force: true })
      await rm(sessionsDir, { recursive: true, force: true })
    }
  })

  it('retains a detached flush and a later ENOSPC without cancelling or releasing the writer', async () => {
    const stateDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-mixed-flush-')))
    const workspaceDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-mixed-flush-ws-')))
    const sessionsDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-mixed-flush-sess-')))
    await chmod(stateDir, 0o700)
    await chmod(workspaceDir, 0o700)
    const ctx = new Context()
    const logged: string[] = []
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      ctx.llm.registerAdapter(['fixture'], new MockLlmAdapter())
      vi.spyOn(ctx.logger, 'error').mockImplementation((...args: unknown[]) => {
        logged.push(args.map(value => errorText(value)).join(' '))
      })
      await ctx.plugin(runtimePlugin, {
        tenantId: 'tenant_alpha', operatorIds: ['operator_alice'], stateDirectory: stateDir, cwd: workspaceDir,
        socketPath: join(stateDir, 't.sock'), shutdownTimeoutMs: 5000, maxActiveDeliveries: 2,
        modelSelection: { provider: 'fixture', model: 'fixture' },
      })
      const firstKey = JSON.stringify(['feishu', 'app_1', 'tenant_1', 'chat_mixed_a', 'operator_alice', 'event_a'])
      const secondKey = JSON.stringify(['feishu', 'app_1', 'tenant_1', 'chat_mixed_b', 'operator_alice', 'event_b'])
      const first = await ctx.imRuntime.handleSubmitDelivery({
        id: 'mixed-a', type: 'submit_delivery', deliveryKey: firstKey, requestId: randomUUID(),
        operatorId: 'operator_alice', prompt: 'One', sessionId: null,
      })
      await vi.waitFor(async () => {
        const row = await ctx.imRuntime.handleGetDelivery({ id: 'read-mixed-a', type: 'get_delivery', deliveryKey: firstKey })
        expect(row.reconciliation.state).toBe('completed')
      })
      const second = await ctx.imRuntime.handleSubmitDelivery({
        id: 'mixed-b', type: 'submit_delivery', deliveryKey: secondKey, requestId: randomUUID(),
        operatorId: 'operator_alice', prompt: 'Two', sessionId: null,
      })
      await vi.waitFor(async () => {
        const row = await ctx.imRuntime.handleGetDelivery({ id: 'read-mixed-b', type: 'get_delivery', deliveryKey: secondKey })
        expect(row.reconciliation.state).toBe('completed')
      })
      ctx.sessions.get = id => id === first.sessionId ? undefined : ctx.sessions.list().find(item => item.id === id)
      ctx.sessions.flush = session => session.id === second.sessionId
        ? Promise.reject(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }))
        : Promise.resolve(true)
      await ctx.fiber.dispose()
      const receipts = await readReceipts(stateDir)
      expect(receipts).toEqual(expect.arrayContaining([
        expect.objectContaining({ status: 'completed', sessionId: first.sessionId }),
        expect.objectContaining({ status: 'completed', sessionId: second.sessionId }),
      ]))
      expect(receipts.every(receipt => receipt.status !== 'cancelled')).toBe(true)
      const text = logged.join('\n')
      expect(text).toContain(`Session flush found session "${first.sessionId}" detached`)
      expect(text).toContain('ENOSPC: no space left on device')
      await expect(ImWriterLease.acquire(stateDir)).rejects.toThrow()
    } finally {
      await ctx.fiber.dispose()
      await rm(stateDir, { recursive: true, force: true })
      await rm(workspaceDir, { recursive: true, force: true })
      await rm(sessionsDir, { recursive: true, force: true })
    }
  })

  it('recovers nested benign flush leaves from two closed sessions', async () => {
    const stateDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-nested-flush-')))
    const workspaceDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-nested-flush-ws-')))
    const sessionsDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-nested-flush-sess-')))
    await chmod(stateDir, 0o700)
    await chmod(workspaceDir, 0o700)
    const ctx = new Context()
    const adapter = new BlockingLlmAdapter()
    const logged: string[] = []
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      ctx.llm.registerAdapter(['fixture'], adapter)
      vi.spyOn(ctx.logger, 'error').mockImplementation((...args: unknown[]) => {
        logged.push(args.map(value => errorText(value)).join(' '))
      })
      await ctx.plugin(runtimePlugin, {
        tenantId: 'tenant_alpha', operatorIds: ['operator_alice'], stateDirectory: stateDir, cwd: workspaceDir,
        socketPath: join(stateDir, 't.sock'), shutdownTimeoutMs: 5000, maxActiveDeliveries: 2,
        modelSelection: { provider: 'fixture', model: 'fixture' },
      })
      const firstKey = JSON.stringify(['feishu', 'app_1', 'tenant_1', 'chat_nested_a', 'operator_alice', 'event_a'])
      const secondKey = JSON.stringify(['feishu', 'app_1', 'tenant_1', 'chat_nested_b', 'operator_alice', 'event_b'])
      const first = await ctx.imRuntime.handleSubmitDelivery({
        id: 'nested-a', type: 'submit_delivery', deliveryKey: firstKey, requestId: randomUUID(),
        operatorId: 'operator_alice', prompt: 'Hold', sessionId: null,
      })
      const second = await ctx.imRuntime.handleSubmitDelivery({
        id: 'nested-b', type: 'submit_delivery', deliveryKey: secondKey, requestId: randomUUID(),
        operatorId: 'operator_alice', prompt: 'Hold', sessionId: null,
      })
      await vi.waitFor(() => { expect(adapter.calls).toBe(2) })
      ctx.sessions.flush = session => Promise.reject(new SessionHandleClosedError(session.id, 'flush'))
      await ctx.fiber.dispose()
      const receipts = await readReceipts(stateDir)
      expect(receipts).toEqual(expect.arrayContaining([
        expect.objectContaining({ status: 'cancelled', sessionId: first.sessionId }),
        expect.objectContaining({ status: 'cancelled', sessionId: second.sessionId }),
      ]))
      const text = logged.join('\n')
      expect(text).toContain(first.sessionId)
      expect(text).toContain(second.sessionId)
      expect(text).toContain('already closed')
      const released = await ImWriterLease.acquire(stateDir)
      await released.release()
    } finally {
      await ctx.fiber.dispose()
      await rm(stateDir, { recursive: true, force: true })
      await rm(workspaceDir, { recursive: true, force: true })
      await rm(sessionsDir, { recursive: true, force: true })
    }
  })

  it('keeps the receipt unproven when provider close rejects after a readable terminal turn', async () => {
    const stateDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-eio-')))
    const workspaceDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-eio-ws-')))
    const sessionsDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-eio-sess-')))
    await chmod(stateDir, 0o700)
    await chmod(workspaceDir, 0o700)
    const ctx = new Context()
    const adapter = new BlockingLlmAdapter()
    const logged: string[] = []
    const disposeSpy = vi.spyOn(TenantAgentSessionProvider.prototype, 'dispose').mockImplementation(async function (this: TenantAgentSessionProvider) {
      disposeSpy.mockRestore()
      await this.dispose()
      throw Object.assign(new Error('EIO: input/output error'), { code: 'EIO' })
    })
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      ctx.llm.registerAdapter(['fixture'], adapter)
      vi.spyOn(ctx.logger, 'error').mockImplementation((...args: unknown[]) => {
        logged.push(args.map(value => errorText(value)).join(' '))
      })
      await ctx.plugin(runtimePlugin, {
        tenantId: 'tenant_alpha', operatorIds: ['operator_alice'], stateDirectory: stateDir, cwd: workspaceDir,
        socketPath: join(stateDir, 't.sock'), shutdownTimeoutMs: 5000, maxActiveDeliveries: 1,
        modelSelection: { provider: 'fixture', model: 'fixture' },
      })
      const deliveryKey = JSON.stringify(['feishu', 'app_1', 'tenant_1', 'chat_1', 'operator_alice', 'event_eio'])
      const requestId = randomUUID()
      const admitted = await ctx.imRuntime.handleSubmitDelivery({
        id: 'eio', type: 'submit_delivery', deliveryKey, requestId, operatorId: 'operator_alice', prompt: 'Hold', sessionId: null,
      })
      await vi.waitFor(() => { expect(adapter.calls).toBe(1) })
      await ctx.fiber.dispose()
      const [receipt] = await readReceipts(stateDir)
      expect(receipt).toMatchObject({ status: 'admitted', requestId, sessionId: admitted.sessionId })
      expect(await readSessionLog(sessionsDir)).toContain('turn/end')
      await expect(ImWriterLease.acquire(stateDir)).rejects.toThrow()
      expect(logged.join('\n')).toContain('EIO: input/output error')
    } finally {
      disposeSpy.mockRestore()
      await ctx.fiber.dispose()
      await rm(stateDir, { recursive: true, force: true })
      await rm(workspaceDir, { recursive: true, force: true })
      await rm(sessionsDir, { recursive: true, force: true })
    }
  })

  it('does not accumulate settlement effects across deliveries on one agent', async () => {
    const stateDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-reuse-')))
    const workspaceDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-reuse-ws-')))
    const sessionsDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rt-reuse-sess-')))
    await chmod(stateDir, 0o700)
    await chmod(workspaceDir, 0o700)
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      ctx.llm.registerAdapter(['fixture'], new MockLlmAdapter())
      await ctx.plugin(runtimePlugin, {
        tenantId: 'tenant_alpha', operatorIds: ['operator_alice'], stateDirectory: stateDir, cwd: workspaceDir,
        socketPath: join(stateDir, 't.sock'), shutdownTimeoutMs: 5000, maxActiveDeliveries: 1,
        modelSelection: { provider: 'fixture', model: 'fixture' },
      })
      const firstKey = JSON.stringify(['feishu', 'app_1', 'tenant_1', 'chat_1', 'operator_alice', 'event_one'])
      const first = await ctx.imRuntime.handleSubmitDelivery({
        id: 'one', type: 'submit_delivery', deliveryKey: firstKey, requestId: randomUUID(),
        operatorId: 'operator_alice', prompt: 'One', sessionId: null,
      })
      await vi.waitFor(async () => {
        const row = await ctx.imRuntime.handleGetDelivery({ id: 'read-one', type: 'get_delivery', deliveryKey: firstKey })
        expect(row.reconciliation.state).toBe('completed')
      })
      const agent = ctx.agents.list().find(item => item.session.id === first.sessionId)
      if (!agent) throw new Error('Reused conversation has no live agent')
      const secondKey = JSON.stringify(['feishu', 'app_1', 'tenant_1', 'chat_1', 'operator_alice', 'event_two'])
      await ctx.imRuntime.handleSubmitDelivery({
        id: 'two', type: 'submit_delivery', deliveryKey: secondKey, requestId: randomUUID(),
        operatorId: 'operator_alice', prompt: 'Two', sessionId: first.sessionId,
      })
      await vi.waitFor(async () => {
        const row = await ctx.imRuntime.handleGetDelivery({ id: 'read-two', type: 'get_delivery', deliveryKey: secondKey })
        expect(row.reconciliation.state).toBe('completed')
      })
      expect(settlementEffectCount(agent)).toBe(0)
      expect(ctx.agents.list().filter(item => item.session.id === first.sessionId)).toHaveLength(1)
    } finally {
      await ctx.fiber.dispose()
      await rm(stateDir, { recursive: true, force: true })
      await rm(workspaceDir, { recursive: true, force: true })
      await rm(sessionsDir, { recursive: true, force: true })
    }
  })
})

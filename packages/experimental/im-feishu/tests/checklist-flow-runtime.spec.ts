/**
 * End-to-end `im-runtime` integration tests for opt-in M3 Qinghe checklist Flow:
 * verifies `TaskAuthority` grant reuse, pinned snapshot confinement, crash recovery via
 * `resumePendingFlows()` with zero extra LLM calls, and grant revocation on resume.
 */
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import type {} from '@deepseek-ai/dsh-experimental-agent-flow/plugin'
import * as runtimePlugin from '../src/runtime-plugin.ts'
import { encodeIngressDeliveryKey } from '../src/delivery-identity.ts'
import { TenantReceiptStorage, tenantReceiptDomainSpec } from '../src/storage.ts'
import { TaskAuthority, taskDomainSpec } from '../src/task-authority.ts'
import { parseOperatorId } from '../src/types.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function createRuntimeWorkspace() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-im-flow-rt-')))
  tempDirs.push(root)
  const stateDir = join(root, 'state')
  const workspaceDir = join(root, 'workspace')
  const sessionsDir = join(root, 'sessions')
  const sourceDir = join(root, 'source')
  const publishDir = join(root, 'publish')
  for (const dir of [stateDir, workspaceDir, sessionsDir, sourceDir, publishDir]) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await chmod(dir, 0o700)
  }
  const guidelines = '# 清禾申报指南\n- 须提交项目申报书及预算说明。\n'
  const proposal = '# 清禾生态项目申报书\n已完成项目目标和预算说明编写。\n'
  await writeFile(join(sourceDir, 'guidelines.md'), guidelines, 'utf8')
  await writeFile(join(sourceDir, 'proposal.md'), proposal, 'utf8')
  const guidelinesSha = createHash('sha256').update(guidelines).digest('hex')
  const proposalSha = createHash('sha256').update(proposal).digest('hex')
  return { root, stateDir, workspaceDir, sessionsDir, sourceDir, publishDir, guidelinesSha, proposalSha }
}

const PERSON = {
  provider: 'feishu' as const,
  appId: 'app-qinghe',
  tenantId: 'org-qinghe',
  family: 'open_id' as const,
  value: 'ou_owner_qinghe',
}

function registerAssistantCatalog(ctx: Context): void {
  const conversations = new Map<string, string>()
  ctx.provide('assistants' as keyof Context, {
    getProfile: async (id: string) => id === 'assistant-qinghe' ? { id, name: 'Qinghe' } : undefined,
    getConversationBySession: async (sessionId: string) => conversations.get(sessionId) ? { sessionId } : undefined,
    createConversation: async (profileId: string, sessionId: string) => {
      conversations.set(sessionId, profileId)
    },
  } as never)
}

function createMockTextAdapter(replyText: string, onCall: () => void): LlmAdapter {
  class MockChecklistAdapter extends LlmAdapter {
    async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
      onCall()
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: replyText }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: replyText } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  return new MockChecklistAdapter()
}

describe('im-runtime opt-in Qinghe checklist Flow', () => {
  it('runs Qinghe checklist Flow on im-runtime and returns verified cited checklist via get_delivery', async () => {
    const ws = await createRuntimeWorkspace()
    let llmCalls = 0
    const analysisJson = JSON.stringify({
      summary: '清禾生态项目申报书与指南一致，所有引用均已核对。',
      items: [
        {
          id: 'C-1',
          requirement: '须提交项目申报书及预算说明',
          status: 'present',
          notes: '已核对申报书正文。',
          citations: [
            { path: 'guidelines.md', quote: '须提交项目申报书及预算说明。', sha256: ws.guidelinesSha },
            { path: 'proposal.md', quote: '已完成项目目标和预算说明编写。', sha256: ws.proposalSha },
          ],
        },
      ],
      missingMaterials: [],
    })

    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(JsonlSessionPersistence, { root: ws.sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      registerAssistantCatalog(ctx)
      ctx.llm.registerAdapter(['fixture'], createMockTextAdapter(analysisJson, () => { llmCalls += 1 }))

      await ctx.plugin(runtimePlugin, {
        tenantId: 'tenant-qinghe',
        operatorIds: ['op-qinghe'],
        stateDirectory: ws.stateDir,
        cwd: ws.workspaceDir,
        inProcess: true,
        shutdownTimeoutMs: 5000,
        maxActiveDeliveries: 1,
        modelSelection: { provider: 'fixture', model: 'fixture' },
        assistant: { assistantId: 'assistant-qinghe', chatId: 'chat-qinghe', projectCode: 'qinghe-2026', person: PERSON },
        project: {
          projectCode: 'qinghe-2026',
          sourcePath: ws.sourceDir,
          publishRoot: ws.publishDir,
          guidelinesFile: 'guidelines.md',
          owners: [PERSON],
          readers: [],
        },
        checklistFlow: {
          enabled: true,
          executor: 'agent',
          maxSnapshotFiles: 32,
          maxSnapshotFileBytes: 128 * 1024,
          maxExcerptChars: 4000,
        },
      })

      const refreshKey = encodeIngressDeliveryKey({
        provider: 'feishu',
        appId: 'app-qinghe',
        tenantId: 'org-qinghe',
        chatId: 'chat-qinghe',
        chatType: 'p2p',
        senderId: 'ou_owner_qinghe',
        senderIds: { open_id: 'ou_owner_qinghe' },
        eventId: 'evt-refresh-001',
      })
      const refreshAck = await ctx.imRuntime.handleRouteCommand({
        id: 'req-refresh',
        type: 'route_command',
        deliveryKey: refreshKey,
        requestId: randomUUID(),
        operatorId: 'op-qinghe',
        command: 'refresh',
      })
      expect(refreshAck.status).toBe('completed')

      const deliveryKey = encodeIngressDeliveryKey({
        provider: 'feishu',
        appId: 'app-qinghe',
        tenantId: 'org-qinghe',
        chatId: 'chat-qinghe',
        chatType: 'p2p',
        senderId: 'ou_owner_qinghe',
        senderIds: { open_id: 'ou_owner_qinghe' },
        eventId: 'evt-flow-001',
      })
      const ack = await ctx.imRuntime.handleSubmitDelivery({
        id: 'req-1',
        type: 'submit_delivery',
        deliveryKey,
        requestId: randomUUID(),
        operatorId: 'op-qinghe',
        sessionId: null,
        prompt: 'im-op:new\n请为清禾生态项目生成申报材料核对清单',
      })
      expect(ack.status).toBe('admitted')

      // Poll get_delivery until flow completes
      let replyText = ''
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const res = await ctx.imRuntime.handleGetDelivery({ id: `poll-${attempt}`, type: 'get_delivery', deliveryKey })
        if (res.reconciliation.state === 'completed') {
          replyText = res.reconciliation.resultText ?? ''
          break
        }
        await new Promise(resolve => setTimeout(resolve, 40))
      }
      expect(llmCalls).toBe(1)
      expect(replyText).toContain('qinghe-application-checklist@1.0.0')
      expect(replyText).toContain('VERIFIED (2 verified, 0 rejected)')
      expect(ctx.agentFlow?.store.findByDeliveryKey(deliveryKey)?.state).toBe('completed')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('recovers the receipt-admitted / before-run-pin crash gap via M3 Flow without settling as plain agent work', async () => {
    const ws = await createRuntimeWorkspace()
    let llmCalls = 0
    const analysisJson = JSON.stringify({
      summary: '崩溃发生在 receipt 写入后、Flow run 固定前；重启后仍经由 M3 Flow 完成一次。',
      items: [
        {
          id: 'R-1',
          requirement: '须提交项目申报书及预算说明',
          status: 'present',
          notes: '已核对。',
          citations: [
            { path: 'guidelines.md', quote: '须提交项目申报书及预算说明。', sha256: ws.guidelinesSha },
            { path: 'proposal.md', quote: '已完成项目目标和预算说明编写。', sha256: ws.proposalSha },
          ],
        },
      ],
      missingMaterials: [],
    })

    const deliveryKey = encodeIngressDeliveryKey({
      provider: 'feishu',
      appId: 'app-qinghe',
      tenantId: 'org-qinghe',
      chatId: 'chat-qinghe',
      chatType: 'p2p',
      senderId: 'ou_owner_qinghe',
      senderIds: { open_id: 'ou_owner_qinghe' },
      eventId: 'evt-flow-before-pin',
    })

    const baseConfig = {
      tenantId: 'tenant-qinghe',
      operatorIds: ['op-qinghe'],
      stateDirectory: ws.stateDir,
      cwd: ws.workspaceDir,
      inProcess: true,
      shutdownTimeoutMs: 5000,
      maxActiveDeliveries: 1,
      modelSelection: { provider: 'fixture', model: 'fixture' },
      assistant: { assistantId: 'assistant-qinghe', chatId: 'chat-qinghe', projectCode: 'qinghe-2026', person: PERSON },
      project: {
        projectCode: 'qinghe-2026',
        sourcePath: ws.sourceDir,
        publishRoot: ws.publishDir,
        guidelinesFile: 'guidelines.md',
        owners: [PERSON],
        readers: [],
      },
      checklistFlow: {
        enabled: true,
        executor: 'agent' as const,
        maxSnapshotFiles: 32,
        maxSnapshotFileBytes: 128 * 1024,
        maxExcerptChars: 4000,
      },
    }

    // Boot 1 (persisted pre-pin crash state): commit snapshot v1, reserve TaskRecord, and persist an
    // `admitted` receipt in `tenant-runtime.sqlite` with ZERO rows in `agent_flow`, then close cleanly
    // (mirroring an OS SIGKILL between receipt admission and Flow run pinning where the kernel drops flock).
    const ctx1 = new Context()
    const sqlite1 = new SqliteStorageBackend({ path: join(ws.stateDir, 'tenant-runtime.sqlite'), journalMode: 'wal' })
    try {
      await ctx1.plugin(Storage)
      ctx1.storage.backend.register('sqlite:seed-gap', sqlite1)
      const facility1 = new DomainFacility(ctx1, { backend: 'sqlite:seed-gap', routes: {} })
      const receipts1 = new TenantReceiptStorage(await facility1.open(tenantReceiptDomainSpec))
      const tasks1 = await TaskAuthority.open(
        await facility1.open(taskDomainSpec),
        baseConfig.assistant,
        baseConfig.project,
      )
      const refreshKey = encodeIngressDeliveryKey({
        provider: 'feishu', appId: 'app-qinghe', tenantId: 'org-qinghe',
        chatId: 'chat-qinghe', chatType: 'p2p', senderId: 'ou_owner_qinghe',
        senderIds: { open_id: 'ou_owner_qinghe' }, eventId: 'evt-refresh-gap',
      })
      const refreshed = await tasks1.execute({
        operation: 'refresh', deliveryKey: refreshKey, requestId: randomUUID(), prompt: 'im-op:refresh',
        person: PERSON, assistantId: 'assistant-qinghe', projectCode: 'qinghe-2026', audienceChatId: 'chat-qinghe',
      })
      expect(refreshed.kind).toBe('refresh')
      const reqId = randomUUID()
      const reserved = await tasks1.execute({
        operation: 'new', deliveryKey, requestId: reqId,
        prompt: '核对清禾材料（receipt 后 run-pin 前崩溃）',
        person: PERSON, assistantId: 'assistant-qinghe', projectCode: 'qinghe-2026', audienceChatId: 'chat-qinghe',
      })
      expect(reserved.kind).toBe('reserved')
      if (reserved.kind !== 'reserved') return
      await receipts1.recordAdmitting({
        deliveryKey,
        sessionId: reserved.task.sessionId,
        requestId: reqId,
        operatorId: parseOperatorId('op-qinghe'),
        executionMode: 'checklist_flow',
      })
      await receipts1.markAdmitted(deliveryKey)
    } finally {
      await sqlite1.close()
      await ctx1.fiber.dispose()
    }

    // Boot 2: full runtimePlugin startup over the same stateDirectory -> resumePendingFlows() MUST pin & complete M3 Flow ONCE!
    const ctx2 = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx2)
      await ctx2.plugin(JsonlSessionPersistence, { root: ws.sessionsDir, compression: 'none' })
      await ctx2.plugin(AgentLoop, { agents: [] })
      await ctx2.plugin(Storage)
      registerAssistantCatalog(ctx2)
      ctx2.llm.registerAdapter(['fixture'], createMockTextAdapter(analysisJson, () => { llmCalls += 1 }))
      await ctx2.plugin(runtimePlugin, baseConfig)

      let replyText = ''
      for (let attempt = 0; attempt < 60; attempt += 1) {
        const res = await ctx2.imRuntime.handleGetDelivery({ id: `poll-gap-${attempt}`, type: 'get_delivery', deliveryKey })
        if (res.reconciliation.state === 'completed') {
          replyText = res.reconciliation.resultText ?? ''
          break
        }
        await new Promise(resolve => setTimeout(resolve, 40))
      }
      expect(llmCalls).toBe(1)
      expect(replyText).toContain('qinghe-application-checklist@1.0.0')
      expect(replyText).toContain('VERIFIED (2 verified, 0 rejected)')
      expect(ctx2.agentFlow?.store.findByDeliveryKey(deliveryKey)?.state).toBe('completed')
    } finally {
      await ctx2.fiber.dispose()
    }
  })

  it('preserves legacy M2 unfinished task reconciliation with zero Flow or model replay when M3 is enabled after crash', async () => {
    const ws = await createRuntimeWorkspace()
    let llmCalls = 0
    const deliveryKey = encodeIngressDeliveryKey({
      provider: 'feishu',
      appId: 'app-qinghe',
      tenantId: 'org-qinghe',
      chatId: 'chat-qinghe',
      chatType: 'p2p',
      senderId: 'ou_owner_qinghe',
      senderIds: { open_id: 'ou_owner_qinghe' },
      eventId: 'evt-legacy-m2-unfinished',
    })
    const baseConfig = {
      tenantId: 'tenant-qinghe',
      operatorIds: ['op-qinghe'],
      stateDirectory: ws.stateDir,
      cwd: ws.workspaceDir,
      inProcess: true,
      shutdownTimeoutMs: 5000,
      maxActiveDeliveries: 1,
      modelSelection: { provider: 'fixture', model: 'fixture' },
      assistant: { assistantId: 'assistant-qinghe', chatId: 'chat-qinghe', projectCode: 'qinghe-2026', person: PERSON },
      project: {
        projectCode: 'qinghe-2026',
        sourcePath: ws.sourceDir,
        publishRoot: ws.publishDir,
        guidelinesFile: 'guidelines.md',
        owners: [PERSON],
        readers: [],
      },
      checklistFlow: {
        enabled: true,
        executor: 'agent' as const,
        maxSnapshotFiles: 32,
        maxSnapshotFileBytes: 128 * 1024,
        maxExcerptChars: 4000,
      },
    }

    // Seed exact legacy M2 state: TaskRecord + admitted receipt WITHOUT `executionMode` (absent on pre-M3 rows).
    const ctx1 = new Context()
    const sqlite1 = new SqliteStorageBackend({ path: join(ws.stateDir, 'tenant-runtime.sqlite'), journalMode: 'wal' })
    try {
      await ctx1.plugin(Storage)
      ctx1.storage.backend.register('sqlite:seed-m2', sqlite1)
      const facility1 = new DomainFacility(ctx1, { backend: 'sqlite:seed-m2', routes: {} })
      const receipts1 = new TenantReceiptStorage(await facility1.open(tenantReceiptDomainSpec))
      const tasks1 = await TaskAuthority.open(
        await facility1.open(taskDomainSpec),
        baseConfig.assistant,
        baseConfig.project,
      )
      const refreshKey = encodeIngressDeliveryKey({
        provider: 'feishu', appId: 'app-qinghe', tenantId: 'org-qinghe',
        chatId: 'chat-qinghe', chatType: 'p2p', senderId: 'ou_owner_qinghe',
        senderIds: { open_id: 'ou_owner_qinghe' }, eventId: 'evt-refresh-m2',
      })
      await tasks1.execute({
        operation: 'refresh', deliveryKey: refreshKey, requestId: randomUUID(), prompt: 'im-op:refresh',
        person: PERSON, assistantId: 'assistant-qinghe', projectCode: 'qinghe-2026', audienceChatId: 'chat-qinghe',
      })
      const reqId = randomUUID()
      const reserved = await tasks1.execute({
        operation: 'new', deliveryKey, requestId: reqId,
        prompt: '旧版 M2 未完成的清单任务',
        person: PERSON, assistantId: 'assistant-qinghe', projectCode: 'qinghe-2026', audienceChatId: 'chat-qinghe',
      })
      expect(reserved.kind).toBe('reserved')
      if (reserved.kind !== 'reserved') return
      await receipts1.recordAdmitting({
        deliveryKey,
        sessionId: reserved.task.sessionId,
        requestId: reqId,
        operatorId: parseOperatorId('op-qinghe'),
      })
      await receipts1.markAdmitted(deliveryKey)
    } finally {
      await sqlite1.close()
      await ctx1.fiber.dispose()
    }

    // Restart with M3 enabled: legacy M2 receipt MUST NOT launch a Flow run or call the model!
    const ctx2 = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx2)
      await ctx2.plugin(JsonlSessionPersistence, { root: ws.sessionsDir, compression: 'none' })
      await ctx2.plugin(AgentLoop, { agents: [] })
      await ctx2.plugin(Storage)
      registerAssistantCatalog(ctx2)
      ctx2.llm.registerAdapter(['fixture'], createMockTextAdapter('should-never-run', () => { llmCalls += 1 }))
      await ctx2.plugin(runtimePlugin, baseConfig)

      await new Promise(resolve => setTimeout(resolve, 120))
      expect(llmCalls).toBe(0)
      expect(ctx2.agentFlow?.store.findByDeliveryKey(deliveryKey)).toBeUndefined()
      const reconciled = await ctx2.imRuntime.handleGetDelivery({ id: 'poll-m2', type: 'get_delivery', deliveryKey })
      expect(reconciled.reconciliation.state).toBe('unknown')
      expect(llmCalls).toBe(0)
    } finally {
      await ctx2.fiber.dispose()
    }
  })

  it('fails loud on im-runtime startup when checklistFlow executor=workflow-engine is configured without WorkflowEngine', async () => {
    const ws = await createRuntimeWorkspace()
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(JsonlSessionPersistence, { root: ws.sessionsDir, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      registerAssistantCatalog(ctx)
      await expect(ctx.plugin(runtimePlugin, {
        tenantId: 'tenant-qinghe',
        operatorIds: ['op-qinghe'],
        stateDirectory: ws.stateDir,
        cwd: ws.workspaceDir,
        inProcess: true,
        shutdownTimeoutMs: 5000,
        maxActiveDeliveries: 1,
        modelSelection: { provider: 'fixture', model: 'fixture' },
        assistant: { assistantId: 'assistant-qinghe', chatId: 'chat-qinghe', projectCode: 'qinghe-2026', person: PERSON },
        project: {
          projectCode: 'qinghe-2026',
          sourcePath: ws.sourceDir,
          publishRoot: ws.publishDir,
          guidelinesFile: 'guidelines.md',
          owners: [PERSON],
          readers: [],
        },
        checklistFlow: {
          enabled: true,
          executor: 'workflow-engine',
        },
      })).rejects.toThrow(/ctx\.workflowEngine is unavailable/)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

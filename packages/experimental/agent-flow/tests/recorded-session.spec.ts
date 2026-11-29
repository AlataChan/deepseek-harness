/**
 * Keyless recorded-session evidence for M3 Qinghe checklist Flow:
 * proves that ALL model-visible inputs — including Step 0 `snapshot_inventory` results reused
 * from disk after a crash/restart — are persisted verbatim inside standard `user/message` /
 * `assistant/message` JSONL Session records with zero new `SessionEventMap` types or `agent-loop` changes.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import {
  AgentFlowStore,
  QINGHE_CHECKLIST_WORKFLOW_ID,
  QINGHE_CHECKLIST_WORKFLOW_VERSION,
  QingheChecklistFlowRunner,
  agentFlowDomainSpec,
  parseFlowRunId,
  type FlowCrashObserver,
} from '../src/index.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function findJsonlFiles(dir: string): Promise<string[]> {
  const results: string[] = []
  const walk = async (current: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) results.push(full)
    }
  }
  await walk(dir)
  return results
}

describe('Qinghe checklist Flow keyless recorded-session evidence', () => {
  it('reconstructs reused Step 0 snapshot_inventory and Step 1 output purely from standard Session JSONL events', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-flow-recorded-')))
    tempDirs.push(root)
    const snapshotPath = join(root, 'snapshot-v1')
    const runOutDir = join(root, 'run-out')
    const dbPath = join(root, 'flow.sqlite')
    const sessionRoot = join(root, 'sessions')
    await mkdir(snapshotPath, { recursive: true, mode: 0o700 })
    await mkdir(runOutDir, { recursive: true, mode: 0o700 })
    await mkdir(sessionRoot, { recursive: true, mode: 0o700 })

    const guidelines = '# 清禾申报指南\n- 申报表须盖章并附预算明细。\n'
    const proposal = '# 清禾社区读书角申请表\n已附预算明细，待补盖章扫描件。\n'
    await writeFile(join(snapshotPath, 'guidelines.md'), guidelines, 'utf8')
    await writeFile(join(snapshotPath, 'proposal.md'), proposal, 'utf8')
    await writeFile(join(snapshotPath, 'manifest.json'), JSON.stringify({
      projectCode: 'qinghe-recorded',
      version: 'v1',
      guidelinesFile: 'guidelines.md',
    }), 'utf8')
    const guidelinesSha = createHash('sha256').update(guidelines).digest('hex')

    const recordedReply = JSON.stringify({
      summary: '已核对清禾社区读书角申请表：预算明细齐全，缺少盖章扫描件。',
      items: [
        {
          id: 'QH-1',
          requirement: '申报表须盖章并附预算明细',
          status: 'needs_clarification',
          notes: '预算明细已附，尚待补交盖章扫描件。',
          citations: [
            { path: 'guidelines.md', quote: '申报表须盖章并附预算明细。', sha256: guidelinesSha },
            { path: 'proposal.md', quote: '已附预算明细，待补盖章扫描件。' },
          ],
        },
      ],
      missingMaterials: ['盖章版申报表扫描件'],
    })

    const runId = parseFlowRunId('flow-recorded-001')
    const config = {
      executor: 'agent' as const,
      maxSnapshotFiles: 32,
      maxSnapshotFileBytes: 128 * 1024,
      maxExcerptChars: 4000,
    }
    const authority = { checkGrant: async () => ({ allowed: true as const }) }

    const buildContext = async () => {
      const ctx = new Context()
      class RecordedAdapter extends LlmAdapter {
        async *stream(_req: GenerateOptions): AsyncIterable<StreamChunk> {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: recordedReply }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: recordedReply } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(JsonlSessionPersistence, { root: sessionRoot, compression: 'none' })
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Storage)
      ctx.llm.registerAdapter(['recorded-mock'], new RecordedAdapter())
      const sqlite = new SqliteStorageBackend({ path: dbPath, journalMode: 'wal' })
      const unregister = ctx.storage.backend.register('sqlite:recorded', sqlite)
      const facility = new DomainFacility(ctx, { backend: 'sqlite:recorded', routes: {} })
      const store = new AgentFlowStore(await facility.open(agentFlowDomainSpec))
      return { ctx, sqlite, store, unregister }
    }

    // Step A: Crash immediately after Step 0 writes 01-snapshot-inventory.json and BEFORE Step 0 SQLite checkpoint.
    const first = await buildContext()
    try {
      const handle = await first.ctx.agents.create({
        sessionId: SessionId(`recorded-1-${randomUUID()}`),
        meta: { cwd: runOutDir },
        agentOptions: { provider: 'recorded-mock', model: 'recorded-model' },
      })
      const agent = handle.agent
      const crashAfterStep0: FlowCrashObserver = {
        async onBeforeCheckpointCommit(event) {
          if (event.stepIndex === 0) {
            await first.sqlite.close()
            throw new Error('CRASH_AFTER_STEP0_ARTIFACT')
          }
        },
      }
      const runner = new QingheChecklistFlowRunner(first.ctx, first.store, authority, config, crashAfterStep0)
      await expect(runner.start({
        runId,
        deliveryKey: 'delivery-recorded-001',
        taskId: 'task-recorded-001',
        projectCode: 'qinghe-recorded',
        snapshotVersion: 'v1',
        snapshotPath,
        guidelinesFile: 'guidelines.md',
        runOutDir,
        personKey: 'feishu:user-recorded',
        prompt: '请生成清禾社区读书角申报核对清单',
        agent,
      })).rejects.toThrow()
      await handle.dispose()
    } finally {
      await first.ctx.fiber.dispose()
    }

    // Step B: Resume after restart -> Step 0 reuses durable artifact -> Step 1 logs reused Step 0 JSON in standard user/message!
    const second = await buildContext()
    try {
      const handle = await second.ctx.agents.create({
        sessionId: SessionId(`recorded-2-${randomUUID()}`),
        meta: { cwd: runOutDir },
        agentOptions: { provider: 'recorded-mock', model: 'recorded-model' },
      })
      const agent = handle.agent
      const runner = new QingheChecklistFlowRunner(second.ctx, second.store, authority, config)
      const outcome = await runner.resume({ runId, agent })
      expect(outcome.status).toBe('completed')
      if (outcome.status !== 'completed') return
      expect(outcome.steps[0]?.reusedDurableResult).toBe(true)
      expect(outcome.citationCheck.verified).toBe(true)
      await second.ctx.sessions.flush(agent.session)
      await handle.dispose()
    } finally {
      await second.sqlite.close()
      second.unregister()
      await second.ctx.fiber.dispose()
    }

    // Step C: Inspect raw JSONL Session log directly on disk to prove model-visible <=> logged with standard event types only!
    const jsonlFiles = await findJsonlFiles(sessionRoot)
    expect(jsonlFiles.length).toBeGreaterThan(0)
    const allEvents: Array<{ readonly type?: string; readonly data?: unknown }> = []
    for (const file of jsonlFiles) {
      const lines = (await readFile(file, 'utf8')).trim().split('\n').filter(Boolean)
      for (const line of lines) {
        allEvents.push(JSON.parse(line) as { readonly type?: string; readonly data?: unknown })
      }
    }

    // Verify ZERO custom Flow event types leaked into SessionEventMap
    const eventTypes = new Set(allEvents.map(e => e.type).filter((t): t is string => typeof t === 'string'))
    for (const type of eventTypes) {
      expect(type.startsWith('flow/')).toBe(false)
    }

    const userMessages = allEvents
      .filter(e => e.type === 'user/message')
      .map(e => JSON.stringify(e.data))
    const matchingUserMessage = userMessages.find(raw =>
      raw.includes(`${QINGHE_CHECKLIST_WORKFLOW_ID}@${QINGHE_CHECKLIST_WORKFLOW_VERSION}`)
      && raw.includes('step0ReusedDurableResult=true')
      && raw.includes(guidelinesSha)
      && raw.includes('申报表须盖章并附预算明细。'),
    )
    expect(matchingUserMessage).toBeDefined()

    const assistantMessages = allEvents
      .filter(e => e.type === 'assistant/message')
      .map(e => JSON.stringify(e.data))
    expect(assistantMessages.some(raw => raw.includes('QH-1') && raw.includes('盖章版申报表扫描件'))).toBe(true)
  })
})

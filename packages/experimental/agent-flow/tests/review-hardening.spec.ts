/**
 * S5 / M3 review-hardening tests covering all 3 independent review findings:
 * 1. Atomic / idempotent reconciliation of partial SQLite states (after `runs.put` before `steps.put`,
 *    and after `steps.put(completed)` before `runs.put(cursor)`), completing the original delivery once.
 * 2. Real file-tool negative controls with mismatched relative `cwd` (`task.draftPath` vs `runOutDir`),
 *    protection of runner-owned checkpoint & final output artifacts, and independent SQLite checkpoint
 *    digest verification rejecting recomputed-hash artifact tampering.
 * 3. Fail-loud when `executor: 'workflow-engine'` is configured without `ctx.workflowEngine`, and
 *    end-to-end execution through the REAL shipped `@deepseek-ai/dsh-workflow-ptc` + `subagent-spawn-in-process`
 *    composition with a recorded child Session and real file-tool confinement.
 */
import { createHash, randomUUID } from 'node:crypto'
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import FileSystem from '@deepseek-ai/dsh-fs-local'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import NodePtcRuntime from '@deepseek-ai/dsh-ptc-runtime-node'
import Sandbox from '@deepseek-ai/dsh-sandbox-local'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawnInProcess from '@deepseek-ai/dsh-subagent-spawn-in-process'
import Subprocess from '@deepseek-ai/dsh-subprocess-local'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import type { WorkflowEngine, WorkflowRun } from '@deepseek-ai/dsh-workflow'
import PtcWorkflowEngine from '@deepseek-ai/dsh-workflow-ptc'
import { mountDirectoryFixture } from '@deepseek-ai/dsh-working-directory-testkit'
import {
  AgentFlowStore,
  FlowVersionMismatchError,
  QingheChecklistFlowRunner,
  agentFlowDomainSpec,
  canonicalJson,
  parseFlowRunId,
  sha256Hex,
  stepArtifactFileName,
  type FlowAuthorityHooks,
  type FlowCrashObserver,
  type FlowStoreFailpoints,
  type RequirementAnalysisResult,
} from '../src/index.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function createWorkspace() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-flow-hardening-')))
  tempDirs.push(root)
  const snapshotPath = join(root, 'snapshot-v1')
  const draftPath = join(root, 'task-draft')
  const runId = parseFlowRunId('flow-hardening-001')
  const runOutDir = join(draftPath, 'flow-runs', runId)
  const dbPath = join(root, 'flow.sqlite')
  const sessionRoot = join(root, 'sessions')
  for (const dir of [snapshotPath, draftPath, runOutDir, sessionRoot]) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
  }
  const guidelines = '# 清禾申报指南\n- 须提供申报书与预算说明。\n'
  const proposal = '# 清禾生态申报书\n已完成申报书正文与预算说明。\n'
  await writeFile(join(snapshotPath, 'guidelines.md'), guidelines, 'utf8')
  await writeFile(join(snapshotPath, 'proposal.md'), proposal, 'utf8')
  await writeFile(join(snapshotPath, 'manifest.json'), JSON.stringify({
    projectCode: 'qinghe-hardening',
    version: 'v1',
    guidelines: 'guidelines.md',
  }), 'utf8')
  const guidelinesSha = createHash('sha256').update(guidelines).digest('hex')
  const proposalSha = createHash('sha256').update(proposal).digest('hex')
  const analysis: RequirementAnalysisResult = {
    summary: '核对完成，所有引用均与固定快照一致。',
    items: [
      {
        id: 'H-01',
        requirement: '须提供申报书与预算说明',
        status: 'present',
        notes: '已核对申报书正文。',
        citations: [
          { path: 'guidelines.md', quote: '须提供申报书与预算说明。', sha256: guidelinesSha },
          { path: 'proposal.md', quote: '已完成申报书正文与预算说明。', sha256: proposalSha },
        ],
      },
    ],
    missingMaterials: [],
  }
  return { root, snapshotPath, draftPath, runId, runOutDir, dbPath, sessionRoot, guidelinesSha, proposalSha, analysis }
}

async function mountTestHost(options: {
  readonly dbPath: string
  readonly sessionRoot: string
  readonly cwd: string
  readonly adapter: LlmAdapter
  readonly failpoints?: FlowStoreFailpoints
  readonly mountRealWorkflowEngine?: boolean
  readonly mountRealFileTools?: boolean
}) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root: options.sessionRoot, compression: 'none' })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(Storage)
  if (options.mountRealFileTools || options.mountRealWorkflowEngine) {
    if (!ctx.get('fs')) await ctx.plugin(FileSystem)
    await mountDirectoryFixture(ctx, options.cwd)
  }
  if (options.mountRealFileTools) {
    await ctx.plugin(ToolFs)
  }
  if (options.mountRealWorkflowEngine) {
    await ctx.plugin(Subprocess)
    await ctx.plugin(Sandbox)
    await ctx.plugin(SandboxPolicy, { mode: 'danger-full-access', workspaceRoot: options.cwd })
    await ctx.plugin(NodePtcRuntime, { graceMs: 50 })
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(SubagentSpawnInProcess, { providerName: 'spawn' })
    await ctx.plugin(PtcWorkflowEngine, { provider: 'spawn', maxTotalAgents: 4 })
  }
  ctx.llm.registerAdapter(['mock-flow'], options.adapter)

  const sqlite = new SqliteStorageBackend({ path: options.dbPath, journalMode: 'wal' })
  const unregister = ctx.storage.backend.register('sqlite:hardening', sqlite)
  const facility = new DomainFacility(ctx, { backend: 'sqlite:hardening', routes: {} })
  const store = new AgentFlowStore(await facility.open(agentFlowDomainSpec), undefined, options.failpoints)

  const handles: Array<{ dispose(): Promise<void> }> = []
  return {
    ctx,
    sqlite,
    store,
    createAgent: async (cwd: string) => {
      const handle = await ctx.agents.create({
        sessionId: SessionId(`sess-${randomUUID()}`),
        meta: { cwd },
        agentOptions: { provider: 'mock-flow', model: 'mock-model' },
      })
      handles.push(handle)
      return handle.agent
    },
    cleanup: async () => {
      for (const h of handles) {
        try { await h.dispose() } catch { /* ignore post-crash disposal error */ }
      }
      try { await sqlite.close() } catch { /* ignore if already closed by crash test */ }
      unregister()
      await ctx.fiber.dispose()
    },
  }
}

class StaticTextAdapter extends LlmAdapter {
  calls = 0
  constructor(private readonly reply: () => string) {
    super()
  }

  async *stream(_req: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls += 1
    const text = this.reply()
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const AGENT_CFG = {
  executor: 'agent' as const,
  maxSnapshotFiles: 32,
  maxSnapshotFileBytes: 128 * 1024,
  maxExcerptChars: 4000,
}

const ALLOW_ALL: FlowAuthorityHooks = { checkGrant: () => ({ allowed: true }) }

async function findJsonlFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  const walk = async (cur: string): Promise<void> => {
    for (const entry of await readdir(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full)
    }
  }
  await walk(dir)
  return out
}

describe('S5/M3 independent review hardening', () => {
  it('reconciles partial SQLite state after crash between runs.put and steps.put and finishes once', async () => {
    const ws = await createWorkspace()
    const adapter1 = new StaticTextAdapter(() => JSON.stringify(ws.analysis))
    const sqliteBox: { current?: SqliteStorageBackend } = {}
    const host1 = await mountTestHost({
      dbPath: ws.dbPath,
      sessionRoot: ws.sessionRoot,
      cwd: ws.draftPath,
      adapter: adapter1,
      failpoints: {
        async onAfterRunRowWritten() {
          await sqliteBox.current?.close()
          throw new Error('CRASH_BETWEEN_RUN_ROW_AND_STEP_ROWS')
        },
      },
    })
    sqliteBox.current = host1.sqlite
    try {
      const agent = await host1.createAgent(ws.draftPath)
      const runner = new QingheChecklistFlowRunner(host1.ctx, host1.store, ALLOW_ALL, AGENT_CFG)
      await expect(runner.start({
        runId: ws.runId,
        deliveryKey: 'del-partial-create',
        taskId: 'task-partial-create',
        projectCode: 'qinghe-hardening',
        snapshotVersion: 'v1',
        snapshotPath: ws.snapshotPath,
        guidelinesFile: 'guidelines.md',
        runOutDir: ws.runOutDir,
        personKey: 'feishu:u1',
        prompt: 'test crash after runs.put',
        agent,
      })).rejects.toThrow()
      expect(adapter1.calls).toBe(0)
    } finally {
      await host1.cleanup()
    }

    // Reopen fresh SQLite connection: confirm run row exists with 0 step rows, then resume cleanly!
    const adapter2 = new StaticTextAdapter(() => JSON.stringify(ws.analysis))
    const host2 = await mountTestHost({
      dbPath: ws.dbPath,
      sessionRoot: ws.sessionRoot,
      cwd: ws.draftPath,
      adapter: adapter2,
    })
    try {
      expect(host2.store.getRun(ws.runId)?.state).toBe('running')
      expect(host2.store.getSteps(ws.runId)).toHaveLength(0)

      const agent = await host2.createAgent(ws.draftPath)
      const runner2 = new QingheChecklistFlowRunner(host2.ctx, host2.store, ALLOW_ALL, AGENT_CFG)
      const outcome = await runner2.resume({ runId: ws.runId, agent })
      expect(outcome.status).toBe('completed')
      if (outcome.status !== 'completed') return
      expect(adapter2.calls).toBe(1)
      expect(outcome.run.currentStepIndex).toBe(3)
      expect(outcome.citationCheck.verified).toBe(true)
    } finally {
      await host2.cleanup()
    }
  })

  it('reconciles stale run cursor after crash between steps.put(completed) and runs.put(cursor) with 0 replay', async () => {
    const ws = await createWorkspace()
    const adapter1 = new StaticTextAdapter(() => JSON.stringify(ws.analysis))
    const sqliteBox: { current?: SqliteStorageBackend } = {}
    const host1 = await mountTestHost({
      dbPath: ws.dbPath,
      sessionRoot: ws.sessionRoot,
      cwd: ws.draftPath,
      adapter: adapter1,
      failpoints: {
        async onAfterStepCompletedBeforeCursorAdvance(event) {
          if (event.stepIndex === 1) {
            await sqliteBox.current?.close()
            throw new Error('CRASH_BETWEEN_STEP1_COMPLETE_AND_CURSOR_ADVANCE')
          }
        },
      },
    })
    sqliteBox.current = host1.sqlite
    try {
      const agent = await host1.createAgent(ws.draftPath)
      const runner = new QingheChecklistFlowRunner(host1.ctx, host1.store, ALLOW_ALL, AGENT_CFG)
      await expect(runner.start({
        runId: ws.runId,
        deliveryKey: 'del-stale-cursor',
        taskId: 'task-stale-cursor',
        projectCode: 'qinghe-hardening',
        snapshotVersion: 'v1',
        snapshotPath: ws.snapshotPath,
        guidelinesFile: 'guidelines.md',
        runOutDir: ws.runOutDir,
        personKey: 'feishu:u1',
        prompt: 'test crash before cursor advance',
        agent,
      })).rejects.toThrow()
      expect(adapter1.calls).toBe(1)
    } finally {
      await host1.cleanup()
    }

    // Reopen fresh SQLite connection: confirm Step 1 is completed while run.currentStepIndex is still 1!
    const adapter2 = new StaticTextAdapter(() => {
      throw new Error('STEP 1 MUST NOT RE-EXECUTE WHEN RECONCILING STALE CURSOR')
    })
    const host2 = await mountTestHost({
      dbPath: ws.dbPath,
      sessionRoot: ws.sessionRoot,
      cwd: ws.draftPath,
      adapter: adapter2,
    })
    try {
      expect(host2.store.getRun(ws.runId)?.currentStepIndex).toBe(1)
      expect(host2.store.getStep(ws.runId, 1)?.state).toBe('completed')

      const agent = await host2.createAgent(ws.draftPath)
      const runner2 = new QingheChecklistFlowRunner(host2.ctx, host2.store, ALLOW_ALL, AGENT_CFG)
      const outcome = await runner2.resume({ runId: ws.runId, agent })
      expect(outcome.status).toBe('completed')
      if (outcome.status !== 'completed') return
      expect(adapter2.calls).toBe(0)
      expect(outcome.run.currentStepIndex).toBe(3)
      expect(outcome.citationCheck.verified).toBe(true)
    } finally {
      await host2.cleanup()
    }
  })

  it('rejects recomputed-hash tampering against independent SQLite checkpoint digest while preserving pre-checkpoint recovery', async () => {
    const ws = await createWorkspace()
    const adapter = new StaticTextAdapter(() => JSON.stringify(ws.analysis))
    const host = await mountTestHost({
      dbPath: ws.dbPath,
      sessionRoot: ws.sessionRoot,
      cwd: ws.draftPath,
      adapter,
    })
    try {
      const agent = await host.createAgent(ws.draftPath)
      const runner = new QingheChecklistFlowRunner(host.ctx, host.store, ALLOW_ALL, AGENT_CFG)
      const completed = await runner.start({
        runId: ws.runId,
        deliveryKey: 'del-tamper',
        taskId: 'task-tamper',
        projectCode: 'qinghe-hardening',
        snapshotVersion: 'v1',
        snapshotPath: ws.snapshotPath,
        guidelinesFile: 'guidelines.md',
        runOutDir: ws.runOutDir,
        personKey: 'feishu:u1',
        prompt: 'tamper test',
        agent,
      })
      expect(completed.status).toBe('completed')
      if (completed.status !== 'completed') return

      // Replace Step 0 payload AND recompute envelope.payloadSha256 so self-check alone would pass!
      const step0Path = join(ws.runOutDir, stepArtifactFileName(0, 'snapshot_inventory'))
      const env = JSON.parse(await readFile(step0Path, 'utf8')) as Record<string, unknown> & {
        payload: Record<string, unknown>
        payloadSha256: string
      }
      const tamperedPayload = { ...env.payload, fileCount: 999 }
      const recomputedSha = sha256Hex(canonicalJson(tamperedPayload))
      expect(recomputedSha).not.toBe(env.payloadSha256)
      await writeFile(step0Path, JSON.stringify({ ...env, payload: tamperedPayload, payloadSha256: recomputedSha }, null, 2), 'utf8')

      // Independent SQLite digest check MUST reject the recomputed-hash tamper!
      await expect(runner.loadCompletedOutcome(completed.run)).rejects.toThrow(FlowVersionMismatchError)
    } finally {
      await host.cleanup()
    }
  })

  it('fails loud with 0 LLM calls when executor=workflow-engine is configured without ctx.workflowEngine', async () => {
    const ws = await createWorkspace()
    const adapter = new StaticTextAdapter(() => JSON.stringify(ws.analysis))
    const host = await mountTestHost({
      dbPath: ws.dbPath,
      sessionRoot: ws.sessionRoot,
      cwd: ws.draftPath,
      adapter,
      mountRealWorkflowEngine: false,
    })
    try {
      const agent = await host.createAgent(ws.draftPath)
      const runner = new QingheChecklistFlowRunner(host.ctx, host.store, ALLOW_ALL, {
        ...AGENT_CFG,
        executor: 'workflow-engine',
      })
      const outcome = await runner.start({
        runId: ws.runId,
        deliveryKey: 'del-fail-loud',
        taskId: 'task-fail-loud',
        projectCode: 'qinghe-hardening',
        snapshotVersion: 'v1',
        snapshotPath: ws.snapshotPath,
        guidelinesFile: 'guidelines.md',
        runOutDir: ws.runOutDir,
        personKey: 'feishu:u1',
        prompt: 'must fail loud without WorkflowEngine',
        agent,
      })
      expect(outcome.status).toBe('failed')
      if (outcome.status !== 'failed') return
      expect(outcome.reason).toContain('ctx.workflowEngine is unavailable')
      expect(adapter.calls).toBe(0)
    } finally {
      await host.cleanup()
    }
  })

  it('runs REAL shipped PtcWorkflowEngine with recorded child Session and real file-tool negative controls', { timeout: 60_000 }, async () => {
    const ws = await createWorkspace()
    const toolOutcomes: Array<{ readonly target: string; readonly text: string }> = []

    // Multi-turn mock adapter that makes REAL `write` tool calls inside the WorkflowEngine child session:
    // 1. Relative write `'escape-into-draft.md'` (resolves to task.draftPath, OUTSIDE runOutDir) -> MUST BE DENIED!
    // 2. Reserved checkpoint overwrite `'flow-runs/flow-hardening-001/01-snapshot-inventory.json'` -> MUST BE DENIED!
    // 3. Snapshot write `<snapshotPath>/guidelines.md` -> MUST BE DENIED!
    // 4. Allowed scratch write `'flow-runs/flow-hardening-001/working-notes.md'` -> MUST SUCCEED!
    // 5. Final JSON RequirementAnalysisResult.
    const plannedWrites = [
      { id: 'call_rel_escape', file_path: 'escape-into-draft.md', content: 'should fail outside runOutDir\n' },
      { id: 'call_reserved', file_path: `flow-runs/${ws.runId}/01-snapshot-inventory.json`, content: '{"tampered":true}\n' },
      { id: 'call_snapshot', file_path: join(ws.snapshotPath, 'guidelines.md'), content: 'overwrite snapshot\n' },
      { id: 'call_allowed', file_path: `flow-runs/${ws.runId}/working-notes.md`, content: 'allowed scratch inside runOutDir\n' },
    ]
    let turn = 0

    class RealToolProbeAdapter extends LlmAdapter {
      async *stream(req: GenerateOptions): AsyncIterable<StreamChunk> {
        const last = req.messages.at(-1)
        if (last?.role === 'tool') {
          const text = last.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n')
          const prior = plannedWrites[turn - 1]
          if (prior) toolOutcomes.push({ target: prior.file_path, text })
        }
        if (turn < plannedWrites.length) {
          const nextCall = plannedWrites[turn]!
          turn += 1
          const encoded = JSON.stringify({ file_path: nextCall.file_path, content: nextCall.content })
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: 0, id: nextCall.id, name: 'write', argumentsDelta: encoded }
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: nextCall.id, name: 'write', arguments: encoded } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        const finalJson = JSON.stringify(ws.analysis)
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: finalJson }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: finalJson } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const host = await mountTestHost({
      dbPath: ws.dbPath,
      sessionRoot: ws.sessionRoot,
      cwd: ws.draftPath,
      adapter: new RealToolProbeAdapter(),
      mountRealWorkflowEngine: true,
      mountRealFileTools: true,
    })
    try {
      // Session cwd is broader `task.draftPath` (matching im-runtime!), while runOutDir is nested inside it!
      const parentAgent = await host.createAgent(ws.draftPath)
      const runner = new QingheChecklistFlowRunner(host.ctx, host.store, ALLOW_ALL, {
        ...AGENT_CFG,
        executor: 'workflow-engine',
      })
      const outcome = await runner.start({
        runId: ws.runId,
        deliveryKey: 'del-real-wf',
        taskId: 'task-real-wf',
        projectCode: 'qinghe-hardening',
        snapshotVersion: 'v1',
        snapshotPath: ws.snapshotPath,
        guidelinesFile: 'guidelines.md',
        runOutDir: ws.runOutDir,
        personKey: 'feishu:u1',
        prompt: '通过真实 WorkflowEngine 核对清禾材料并验证工具隔离',
        agent: parentAgent,
      })

      expect(outcome.status).toBe('completed')
      if (outcome.status !== 'completed') return
      expect(outcome.citationCheck.verified).toBe(true)

      // Prove Step 1 ran on a REAL WorkflowEngine child Session (distinct from parentAgent.session.id)
      const childSessionId = outcome.steps[1]?.executorSessionId
      expect(childSessionId).toBeTruthy()
      expect(childSessionId).not.toBe(parentAgent.session.id)

      // Prove real file-tool negative controls!
      expect(await fileExists(join(ws.draftPath, 'escape-into-draft.md'))).toBe(false)
      const step0Raw = await readFile(join(ws.runOutDir, '01-snapshot-inventory.json'), 'utf8')
      expect(step0Raw).not.toContain('tampered')
      const guidelinesAfter = await readFile(join(ws.snapshotPath, 'guidelines.md'), 'utf8')
      expect(guidelinesAfter).not.toContain('overwrite snapshot')
      // Allowed scratch write inside runOutDir succeeded!
      expect(await readFile(join(ws.runOutDir, 'working-notes.md'), 'utf8')).toContain('allowed scratch inside runOutDir')
      expect(toolOutcomes).toHaveLength(4)

      // Prove the REAL WorkflowEngine child Session JSONL exists on disk and logs the Step 0 inventory!
      const jsonlFiles = await findJsonlFiles(ws.sessionRoot)
      const childLogFile = jsonlFiles.find(f => f.includes(String(childSessionId)))
      expect(childLogFile).toBeDefined()
      const childEvents = (await readFile(childLogFile!, 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as { readonly type?: string; readonly data?: unknown })
      expect(childEvents.some(e => e.type === 'user/message' && JSON.stringify(e.data).includes(ws.guidelinesSha))).toBe(true)
      expect(childEvents.some(e => e.type === 'assistant/message' && JSON.stringify(e.data).includes('H-01'))).toBe(true)
    } finally {
      await host.cleanup()
    }
  })

  it('still recovers trusted controller Step 1 output committed before SQLite checkpoint', async () => {
    const ws = await createWorkspace()
    const adapter1 = new StaticTextAdapter(() => JSON.stringify(ws.analysis))
    const sqliteBox: { current?: SqliteStorageBackend } = {}
    const host1 = await mountTestHost({
      dbPath: ws.dbPath,
      sessionRoot: ws.sessionRoot,
      cwd: ws.draftPath,
      adapter: adapter1,
    })
    sqliteBox.current = host1.sqlite
    try {
      const agent = await host1.createAgent(ws.draftPath)
      const observer: FlowCrashObserver = {
        async onBeforeCheckpointCommit(event) {
          if (event.stepIndex === 1) {
            await sqliteBox.current?.close()
            throw new Error('CRASH_POST_ARTIFACT_PRE_CHECKPOINT')
          }
        },
      }
      const runner = new QingheChecklistFlowRunner(host1.ctx, host1.store, ALLOW_ALL, AGENT_CFG, observer)
      await expect(runner.start({
        runId: ws.runId,
        deliveryKey: 'del-trusted-recovery',
        taskId: 'task-trusted-recovery',
        projectCode: 'qinghe-hardening',
        snapshotVersion: 'v1',
        snapshotPath: ws.snapshotPath,
        guidelinesFile: 'guidelines.md',
        runOutDir: ws.runOutDir,
        personKey: 'feishu:u1',
        prompt: 'trusted controller recovery check',
        agent,
      })).rejects.toThrow()
    } finally {
      await host1.cleanup()
    }

    const adapter2 = new StaticTextAdapter(() => { throw new Error('Must reuse Step 1 durable artifact') })
    const host2 = await mountTestHost({
      dbPath: ws.dbPath,
      sessionRoot: ws.sessionRoot,
      cwd: ws.draftPath,
      adapter: adapter2,
    })
    try {
      const agent = await host2.createAgent(ws.draftPath)
      const runner2 = new QingheChecklistFlowRunner(host2.ctx, host2.store, ALLOW_ALL, AGENT_CFG)
      const outcome = await runner2.resume({ runId: ws.runId, agent })
      expect(outcome.status).toBe('completed')
      if (outcome.status !== 'completed') return
      expect(outcome.steps[1]?.reusedDurableResult).toBe(true)
      expect(adapter2.calls).toBe(0)
    } finally {
      await host2.cleanup()
    }
  })

  it('binds workflow/agent-start child session ID strictly to handle.id under concurrent WorkflowEngine runs', { timeout: 60_000 }, async () => {
    const ws = await createWorkspace()
    const runIdA = parseFlowRunId('flow-concurrent-a')
    const runIdB = parseFlowRunId('flow-concurrent-b')
    const outDirA = join(ws.draftPath, 'flow-runs', runIdA)
    const outDirB = join(ws.draftPath, 'flow-runs', runIdB)
    await mkdir(outDirA, { recursive: true, mode: 0o700 })
    await mkdir(outDirB, { recursive: true, mode: 0o700 })

    const adapter = new StaticTextAdapter(() => JSON.stringify(ws.analysis))
    const host = await mountTestHost({
      dbPath: ws.dbPath,
      sessionRoot: ws.sessionRoot,
      cwd: ws.draftPath,
      adapter,
      mountRealWorkflowEngine: true,
      mountRealFileTools: true,
    })
    try {
      // Emit a spurious foreign workflow/agent-start event whenever any real workflow starts to prove runId binding!
      const disposeNoise = host.ctx.on('workflow/agent-start', (runInfo) => {
        if (runInfo.id === ('wf-foreign-noise' as WorkflowRun['id'])) return
        host.ctx.emit(
          'workflow/agent-start',
          { ...runInfo, id: 'wf-foreign-noise' as WorkflowRun['id'] },
          { seq: 99, label: 'foreign', childId: SessionId('foreign-child-session-id'), phase: 'noise' },
        )
      })
      try {
        const parentA = await host.createAgent(ws.draftPath)
        const parentB = await host.createAgent(ws.draftPath)
        const runner = new QingheChecklistFlowRunner(host.ctx, host.store, ALLOW_ALL, {
          ...AGENT_CFG,
          executor: 'workflow-engine',
        })
        const [outA, outB] = await Promise.all([
          runner.start({
            runId: runIdA,
            deliveryKey: 'del-conc-a',
            taskId: 'task-conc-a',
            projectCode: 'qinghe-hardening',
            snapshotVersion: 'v1',
            snapshotPath: ws.snapshotPath,
            guidelinesFile: 'guidelines.md',
            runOutDir: outDirA,
            personKey: 'feishu:u1',
            prompt: '并发运行 A',
            agent: parentA,
          }),
          runner.start({
            runId: runIdB,
            deliveryKey: 'del-conc-b',
            taskId: 'task-conc-b',
            projectCode: 'qinghe-hardening',
            snapshotVersion: 'v1',
            snapshotPath: ws.snapshotPath,
            guidelinesFile: 'guidelines.md',
            runOutDir: outDirB,
            personKey: 'feishu:u1',
            prompt: '并发运行 B',
            agent: parentB,
          }),
        ])
        expect(outA.status).toBe('completed')
        expect(outB.status).toBe('completed')
        if (outA.status !== 'completed' || outB.status !== 'completed') return
        const childA = outA.steps[1]?.executorSessionId
        const childB = outB.steps[1]?.executorSessionId
        expect(childA).toBeTruthy()
        expect(childB).toBeTruthy()
        expect(childA).not.toBe('foreign-child-session-id')
        expect(childB).not.toBe('foreign-child-session-id')
        expect(childA).not.toBe(childB)
        expect(childA).not.toBe(parentA.session.id)
        expect(childB).not.toBe(parentB.session.id)

        // Verify each recorded child JSONL belongs to its own Flow runId!
        const jsonlFiles = await findJsonlFiles(ws.sessionRoot)
        const logA = jsonlFiles.find(f => f.includes(String(childA)))
        const logB = jsonlFiles.find(f => f.includes(String(childB)))
        expect(logA).toBeDefined()
        expect(logB).toBeDefined()
        expect(await readFile(logA!, 'utf8')).toContain(runIdA)
        expect(await readFile(logB!, 'utf8')).toContain(runIdB)
      } finally {
        disposeNoise()
      }
    } finally {
      await host.cleanup()
    }
  })

  it('fails loud instead of falling back to parent session when WorkflowEngine yields no matching handle child ID', async () => {
    const ws = await createWorkspace()
    const adapter = new StaticTextAdapter(() => JSON.stringify(ws.analysis))
    const host = await mountTestHost({
      dbPath: ws.dbPath,
      sessionRoot: ws.sessionRoot,
      cwd: ws.draftPath,
      adapter,
    })
    try {
      const noMatchEngine: WorkflowEngine = {
        start(startOptions): WorkflowRun {
          const ownId = 'wf-own-missing-child' as WorkflowRun['id']
          // Emit ONLY a foreign run ID so a non-run-bound listener would erroneously capture it!
          host.ctx.emit(
            'workflow/agent-start',
            { id: 'wf-other-run' as WorkflowRun['id'], meta: startOptions.meta, parentId: startOptions.parent.session.id },
            { seq: 1, label: 'foreign', childId: SessionId('wrong-child-id'), phase: 'requirement_analysis' },
          )
          return {
            id: ownId,
            meta: startOptions.meta,
            result: Promise.resolve({
              value: { output: JSON.stringify(ws.analysis) },
              stopReason: 'completed',
              agentsStarted: 1,
            }),
            cancel() {},
            async dispose() {},
          }
        },
        list: () => [],
        get: () => undefined,
      }
      host.ctx.provide('workflowEngine', noMatchEngine)
      const parent = await host.createAgent(ws.draftPath)
      const runner = new QingheChecklistFlowRunner(host.ctx, host.store, ALLOW_ALL, {
        ...AGENT_CFG,
        executor: 'workflow-engine',
      })
      const outcome = await runner.start({
        runId: ws.runId,
        deliveryKey: 'del-no-child-id',
        taskId: 'task-no-child-id',
        projectCode: 'qinghe-hardening',
        snapshotVersion: 'v1',
        snapshotPath: ws.snapshotPath,
        guidelinesFile: 'guidelines.md',
        runOutDir: ws.runOutDir,
        personKey: 'feishu:u1',
        prompt: 'missing child session ID must fail loud',
        agent: parent,
      })
      expect(outcome.status).toBe('failed')
      if (outcome.status !== 'failed') return
      expect(outcome.reason).toContain('without an authoritative child session ID')
    } finally {
      await host.cleanup()
    }
  })
})

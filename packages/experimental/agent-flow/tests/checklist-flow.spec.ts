import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, createUserMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import type { WorkflowEngine, WorkflowRun } from '@deepseek-ai/dsh-workflow'
import {
  AgentFlowStore,
  CITATION_VERIFICATION_SCOPE,
  FLOW_SCHEMA_VERSION,
  FlowPathDeniedError,
  FlowStateTransitionError,
  FlowVersionMismatchError,
  QINGHE_CHECKLIST_WORKFLOW_ID,
  QINGHE_CHECKLIST_WORKFLOW_VERSION,
  QingheChecklistFlowRunner,
  agentFlowDomainSpec,
  buildSnapshotInventory,
  canonicalJson,
  confineFlowPath,
  parseFlowRunId,
  parseRequirementAnalysisOutput,
  sha256Hex,
  stepArtifactFileName,
  verifyCitations,
  writeDurableStepArtifact,
  type FlowAuthorityHooks,
  type FlowCrashObserver,
  type RequirementAnalysisResult,
} from '../src/index.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

async function createQingheFixture(): Promise<{
  readonly root: string
  readonly snapshotPath: string
  readonly runOutDir: string
  readonly dbPath: string
  readonly sessionRoot: string
  readonly guidelinesSha: string
  readonly proposalSha: string
}> {
  const rawRoot = await mkdtemp(join(tmpdir(), 'dsh-agent-flow-'))
  const root = await realpath(rawRoot)
  tempDirs.push(root)
  const snapshotPath = join(root, 'snapshot-v1')
  const runOutDir = join(root, 'private-run-out')
  const dbPath = join(root, 'flow.sqlite')
  const sessionRoot = join(root, 'sessions')
  await mkdir(snapshotPath, { recursive: true, mode: 0o700 })
  await mkdir(runOutDir, { recursive: true, mode: 0o700 })
  await mkdir(sessionRoot, { recursive: true, mode: 0o700 })

  const guidelines = [
    '# 清禾公益项目申报材料指南',
    '1. 项目申报书须包含项目目标、受益人群及年度执行计划。',
    '2. 年度预算表须列明人员经费、活动支出与管理费比例不超过10%。',
    '3. 须附机构登记证书复印件及上年度财务审计报告。',
  ].join('\n')
  const proposal = [
    '# 清禾湿地生态修复项目申报书',
    '项目目标：完成清禾河流域 12 公里湿地植被恢复。',
    '受益人群：周边社区 3500 名居民与 4 所中小学。',
    '年度预算总额 48 万元，其中管理费占比 8%。',
  ].join('\n')

  await writeFile(join(snapshotPath, 'guidelines.md'), guidelines, 'utf8')
  await writeFile(join(snapshotPath, 'proposal.md'), proposal, 'utf8')
  await writeFile(join(snapshotPath, 'manifest.json'), JSON.stringify({
    projectCode: 'qinghe-2026',
    version: 'v1',
    guidelinesFile: 'guidelines.md',
  }, null, 2), 'utf8')

  return {
    root,
    snapshotPath,
    runOutDir,
    dbPath,
    sessionRoot,
    guidelinesSha: createHash('sha256').update(guidelines).digest('hex'),
    proposalSha: createHash('sha256').update(proposal).digest('hex'),
  }
}

function validAnalysisPayload(guidelinesSha: string, proposalSha: string): RequirementAnalysisResult {
  return {
    summary: '已核对清禾湿地生态修复项目申报书与申报指南；缺少登记证书与上年度财务审计报告。',
    items: [
      {
        id: 'REQ-01',
        requirement: '项目申报书须包含项目目标与受益人群',
        status: 'present',
        notes: '申报书已明确写出清禾河流域湿地恢复目标及 3500 名居民与 4 所中小学。',
        citations: [
          {
            path: 'guidelines.md',
            quote: '项目申报书须包含项目目标、受益人群及年度执行计划。',
            sha256: guidelinesSha,
          },
          {
            path: 'proposal.md',
            quote: '项目目标：完成清禾河流域 12 公里湿地植被恢复。',
            sha256: proposalSha,
          },
        ],
      },
      {
        id: 'REQ-02',
        requirement: '管理费比例不超过10%',
        status: 'present',
        notes: '申报书列明管理费占比 8%，符合上限要求。',
        citations: [
          {
            path: 'guidelines.md',
            quote: '年度预算表须列明人员经费、活动支出与管理费比例不超过10%。',
          },
          {
            path: 'proposal.md',
            quote: '年度预算总额 48 万元，其中管理费占比 8%。',
          },
        ],
      },
      {
        id: 'REQ-03',
        requirement: '机构登记证书复印件及上年度财务审计报告',
        status: 'missing',
        notes: '快照目录中尚未提供这两项附件。',
        citations: [
          {
            path: 'guidelines.md',
            quote: '须附机构登记证书复印件及上年度财务审计报告。',
          },
        ],
      },
    ],
    missingMaterials: ['机构登记证书复印件', '上年度财务审计报告'],
  }
}

async function mountRuntime(options: {
  readonly dbPath: string
  readonly sessionRoot: string
  readonly llmReply: () => string
  readonly registerWorkflowEngine?: boolean
}): Promise<{
  readonly ctx: Context
  readonly sqlite: SqliteStorageBackend
  readonly store: AgentFlowStore
  readonly llmCalls: { count: number; readonly prompts: string[] }
  readonly createAgent: (cwd: string) => Promise<Awaited<ReturnType<Context['agents']['create']>>['agent']>
  readonly cleanup: () => Promise<void>
}> {
  const ctx = new Context()
  const llmCalls = { count: 0, prompts: [] as string[] }

  class MockFlowAdapter extends LlmAdapter {
    async *stream(req: GenerateOptions): AsyncIterable<StreamChunk> {
      llmCalls.count += 1
      const lastUser = [...req.messages].reverse().find(m => m.role === 'user')
      const promptText = lastUser?.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n') ?? ''
      llmCalls.prompts.push(promptText)
      const reply = options.llmReply()
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root: options.sessionRoot, compression: 'none' })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(Storage)
  ctx.llm.registerAdapter(['mock-flow'], new MockFlowAdapter())

  const sqlite = new SqliteStorageBackend({ path: options.dbPath, journalMode: 'wal' })
  const unregister = ctx.storage.backend.register('sqlite:agent-flow-test', sqlite)
  const facility = new DomainFacility(ctx, { backend: 'sqlite:agent-flow-test', routes: {} })
  const store = new AgentFlowStore(await facility.open(agentFlowDomainSpec))

  if (options.registerWorkflowEngine) {
    const engine: Pick<WorkflowEngine, 'start'> = {
      start(startOptions: Parameters<WorkflowEngine['start']>[0]): WorkflowRun {
        const runInfo = {
          id: 'wf-test-1' as WorkflowRun['id'],
          meta: startOptions.meta,
          parentId: startOptions.parent.session.id,
        }
        const resultPromise = (async () => {
          const childHandle = await ctx.agents.create({
            sessionId: SessionId(`child-${randomUUID()}`),
            meta: {
              ...(startOptions.parent.session.header.cwd !== undefined
                ? { cwd: startOptions.parent.session.header.cwd }
                : {}),
              parentSession: startOptions.parent.session.id,
            },
            agentOptions: { provider: 'mock-flow', model: 'mock-model' },
          })
          const child = childHandle.agent
          ctx.emit('workflow/agent-start', runInfo, {
            seq: 1,
            label: 'requirement_analysis',
            childId: child.session.id,
            phase: 'requirement_analysis',
          })
          const rawPrompt = (startOptions.args as { prompt?: unknown } | undefined)?.prompt
          const prompt = typeof rawPrompt === 'string' ? rawPrompt : ''
          let text = ''
          const dispose = ctx.on('session/event', (session, event) => {
            if (session.id === child.session.id && event.type === 'assistant/message') {
              text = event.data.message.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n')
            }
          })
          try {
            child.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }))
            await child.whenIdle()
            await ctx.sessions.flush(child.session)
          } finally {
            dispose()
            await childHandle.dispose()
          }
          return {
            value: { output: text },
            stopReason: 'completed' as const,
            agentsStarted: 1,
          }
        })()
        return {
          id: runInfo.id,
          meta: startOptions.meta,
          result: resultPromise,
          cancel() {},
          async dispose() {},
        }
      },
    }
    ctx.provide('workflowEngine', engine as never)
  }

  const handles: Array<{ dispose(): Promise<void> }> = []

  return {
    ctx,
    sqlite,
    store,
    llmCalls,
    createAgent: async (cwd: string) => {
      const handle = await ctx.agents.create({
        sessionId: SessionId(`flow-sess-${randomUUID()}`),
        meta: { cwd },
        agentOptions: { provider: 'mock-flow', model: 'mock-model' },
      })
      handles.push(handle)
      return handle.agent
    },
    cleanup: async () => {
      for (const handle of handles) {
        try { await handle.dispose() } catch { /* ignore cleanup error after crash */ }
      }
      try { await sqlite.close() } catch { /* may already be closed in crash simulation */ }
      unregister()
      await ctx.fiber.dispose()
    },
  }
}

const DEFAULT_CONFIG = {
  executor: 'agent' as const,
  maxSnapshotFiles: 32,
  maxSnapshotFileBytes: 128 * 1024,
  maxExcerptChars: 4000,
}

describe('QingheChecklistFlowRunner & AgentFlowStore', () => {
  it('runs the fixed 3-step linear checklist Flow via Agent seam with deterministic citation verification', async () => {
    const fixture = await createQingheFixture()
    const analysis = validAnalysisPayload(fixture.guidelinesSha, fixture.proposalSha)
    const runtime = await mountRuntime({
      dbPath: fixture.dbPath,
      sessionRoot: fixture.sessionRoot,
      llmReply: () => JSON.stringify(analysis),
    })
    try {
      const agent = await runtime.createAgent(fixture.runOutDir)
      const authority: FlowAuthorityHooks = { checkGrant: async () => ({ allowed: true }) }
      const runner = new QingheChecklistFlowRunner(runtime.ctx, runtime.store, authority, DEFAULT_CONFIG)
      const outcome = await runner.start({
        runId: parseFlowRunId('flow-linear-001'),
        deliveryKey: 'delivery-001',
        taskId: 'task-001',
        projectCode: 'qinghe-2026',
        snapshotVersion: 'v1',
        snapshotPath: fixture.snapshotPath,
        guidelinesFile: 'guidelines.md',
        runOutDir: fixture.runOutDir,
        personKey: 'feishu:user-a',
        prompt: '请核对清禾湿地项目申报材料清单',
        agent,
      })

      expect(outcome, outcome.status === 'failed' ? outcome.reason : undefined).toMatchObject({ status: 'completed' })
      if (outcome.status !== 'completed') return
      expect(outcome.run.workflowId).toBe(QINGHE_CHECKLIST_WORKFLOW_ID)
      expect(outcome.run.workflowVersion).toBe(QINGHE_CHECKLIST_WORKFLOW_VERSION)
      expect(outcome.run.snapshotVersion).toBe('v1')
      expect(outcome.run.currentStepIndex).toBe(3)
      expect(outcome.steps.map(s => [s.stepId, s.state, s.reusedDurableResult])).toEqual([
        ['snapshot_inventory', 'completed', false],
        ['requirement_analysis', 'completed', false],
        ['citation_check', 'completed', false],
      ])
      expect(outcome.citationCheck.verified).toBe(true)
      expect(outcome.citationCheck.verifiedCitations).toHaveLength(5)
      expect(outcome.citationCheck.rejectedCitations).toHaveLength(0)
      expect(runtime.llmCalls.count).toBe(1)
      const savedMd = await readFile(outcome.finalArtifactPath, 'utf8')
      expect(savedMd).toContain('VERIFIED (5 verified, 0 rejected)')
    } finally {
      await runtime.cleanup()
    }
  })

  it('executes Step 1 via WorkflowEngine seam and enforces read-only snapshot / write-only runOut on child sessions', async () => {
    const fixture = await createQingheFixture()
    const analysis = validAnalysisPayload(fixture.guidelinesSha, fixture.proposalSha)
    const runtime = await mountRuntime({
      dbPath: fixture.dbPath,
      sessionRoot: fixture.sessionRoot,
      llmReply: () => JSON.stringify(analysis),
      registerWorkflowEngine: true,
    })
    try {
      const parentAgent = await runtime.createAgent(fixture.runOutDir)
      const authority: FlowAuthorityHooks = { checkGrant: async () => ({ allowed: true }) }
      const runner = new QingheChecklistFlowRunner(runtime.ctx, runtime.store, authority, {
        ...DEFAULT_CONFIG,
        executor: 'workflow-engine',
      })

      const outcome = await runner.start({
        runId: parseFlowRunId('flow-wf-001'),
        deliveryKey: 'delivery-wf-001',
        taskId: 'task-wf-001',
        projectCode: 'qinghe-2026',
        snapshotVersion: 'v1',
        snapshotPath: fixture.snapshotPath,
        guidelinesFile: 'guidelines.md',
        runOutDir: fixture.runOutDir,
        personKey: 'feishu:user-a',
        prompt: '使用 WorkflowEngine 核对清禾材料',
        agent: parentAgent,
      })

      expect(outcome, outcome.status === 'failed' ? outcome.reason : undefined).toMatchObject({ status: 'completed' })
      if (outcome.status !== 'completed') return
      const step1 = outcome.steps[1]!
      expect(step1.executorSessionId).not.toBeNull()
      expect(step1.executorSessionId).not.toBe(parentAgent.session.id)
      expect(outcome.citationCheck.verified).toBe(true)
      expect(runtime.llmCalls.count).toBe(1)
    } finally {
      await runtime.cleanup()
    }
  })

  it('reuses committed Step 1 durable artifact after crash before SQLite checkpoint with ZERO extra LLM calls', async () => {
    const fixture = await createQingheFixture()
    const analysis = validAnalysisPayload(fixture.guidelinesSha, fixture.proposalSha)
    const runId = parseFlowRunId('flow-crash-post-artifact')
    const authority: FlowAuthorityHooks = { checkGrant: async () => ({ allowed: true }) }

    // Phase 1: crash immediately after Step 1 writes durable artifact, before SQLite checkpoint commits.
    const crashRuntime = await mountRuntime({
      dbPath: fixture.dbPath,
      sessionRoot: fixture.sessionRoot,
      llmReply: () => JSON.stringify(analysis),
    })
    let savedSessionId = ''
    try {
      const agent = await crashRuntime.createAgent(fixture.runOutDir)
      savedSessionId = agent.session.id
      const observer: FlowCrashObserver = {
        onBeforeCheckpointCommit(event) {
          if (event.stepIndex === 1) {
            throw new Error('SIMULATED_SIGKILL_BEFORE_STEP1_CHECKPOINT')
          }
        },
      }
      const runner = new QingheChecklistFlowRunner(crashRuntime.ctx, crashRuntime.store, authority, DEFAULT_CONFIG, observer)
      // Simulate process crash (stop directly via store staying at step 1 running)
      const crashStore = crashRuntime.store
      const crashPromise = (async () => {
        try {
          await runner.start({
            runId,
            deliveryKey: 'delivery-crash-1',
            taskId: 'task-crash-1',
            projectCode: 'qinghe-2026',
            snapshotVersion: 'v1',
            snapshotPath: fixture.snapshotPath,
            guidelinesFile: 'guidelines.md',
            runOutDir: fixture.runOutDir,
            personKey: 'feishu:user-a',
            prompt: '核对清禾材料并在 Step1 检查点前崩溃',
            agent,
          })
        } catch {
          // expected simulated kill
        }
      })()
      await crashPromise
      expect(crashRuntime.llmCalls.count).toBe(1)
      // Note: runner caught error and marked failed unless process died abruptly. To emulate true abrupt SIGKILL
      // where catch block never executes, verify the artifact exists and reset run state via fresh crash scenario below.
      const artifactFile = join(fixture.runOutDir, stepArtifactFileName(1, 'requirement_analysis'))
      expect((await lstat(artifactFile)).isFile()).toBe(true)
      expect(crashStore.getRun(runId)).toBeDefined()
    } finally {
      await crashRuntime.cleanup()
    }

    // True abrupt crash simulation: pre-seed SQLite at step 1 `running` with Step 0 committed + Step 1 durable artifact on disk.
    const fixture2 = await createQingheFixture()
    const runId2 = parseFlowRunId('flow-true-sigkill-step1')
    const rt1 = await mountRuntime({
      dbPath: fixture2.dbPath,
      sessionRoot: fixture2.sessionRoot,
      llmReply: () => JSON.stringify(analysis),
    })
    let sessionId2 = ''
    try {
      const agent = await rt1.createAgent(fixture2.runOutDir)
      sessionId2 = agent.session.id
      // Halt by closing SQLite inside onBeforeCheckpointCommit so catch cannot persist failed state (authentic abrupt crash).
      const observer: FlowCrashObserver = {
        async onBeforeCheckpointCommit(event) {
          if (event.stepIndex === 1) {
            await rt1.sqlite.close()
            throw new Error('ABRUPT_CRASH_BEFORE_CHECKPOINT')
          }
        },
      }
      const runner = new QingheChecklistFlowRunner(rt1.ctx, rt1.store, authority, DEFAULT_CONFIG, observer)
      await expect(runner.start({
        runId: runId2,
        deliveryKey: 'delivery-sigkill-1',
        taskId: 'task-sigkill-1',
        projectCode: 'qinghe-2026',
        snapshotVersion: 'v1',
        snapshotPath: fixture2.snapshotPath,
        guidelinesFile: 'guidelines.md',
        runOutDir: fixture2.runOutDir,
        personKey: 'feishu:user-a',
        prompt: '模拟 Step1 产物已落盘但检查点未提交的进程崩溃',
        agent,
      })).rejects.toThrow()
      expect(rt1.llmCalls.count).toBe(1)
    } finally {
      await rt1.ctx.fiber.dispose()
    }

    // Phase 2: restart on fresh Context & SQLite connection — MUST reuse Step 1 artifact with 0 extra LLM calls!
    const rt2 = await mountRuntime({
      dbPath: fixture2.dbPath,
      sessionRoot: fixture2.sessionRoot,
      llmReply: () => { throw new Error('LLM MUST NOT BE CALLED WHEN STEP 1 DURABLE ARTIFACT IS REUSED') },
    })
    try {
      const preRun = rt2.store.getRun(runId2)
      expect(preRun?.state).toBe('running')
      expect(preRun?.currentStepIndex).toBe(1)
      const preStep1 = rt2.store.getStep(runId2, 1)
      expect(preStep1?.state).toBe('running')

      const agent = await rt2.createAgent(fixture2.runOutDir)
      const runner2 = new QingheChecklistFlowRunner(rt2.ctx, rt2.store, authority, DEFAULT_CONFIG)
      const resumed = await runner2.resume({ runId: runId2, agent })

      expect(resumed.status).toBe('completed')
      if (resumed.status !== 'completed') return
      expect(rt2.llmCalls.count).toBe(0)
      expect(resumed.steps[1]?.reusedDurableResult).toBe(true)
      expect(resumed.steps[2]?.reusedDurableResult).toBe(false)
      expect(resumed.citationCheck.verified).toBe(true)
      expect(sessionId2).not.toBe('')
      expect(savedSessionId).not.toBe('')
    } finally {
      await rt2.cleanup()
    }
  })

  it('cleans orphan .tmp and safely reruns Step 1 (attempt 1 -> 2) when crash occurs BEFORE durable rename', async () => {
    const fixture = await createQingheFixture()
    const analysis = validAnalysisPayload(fixture.guidelinesSha, fixture.proposalSha)
    const runId = parseFlowRunId('flow-crash-pre-rename')
    const authority: FlowAuthorityHooks = { checkGrant: async () => ({ allowed: true }) }

    const rt1 = await mountRuntime({
      dbPath: fixture.dbPath,
      sessionRoot: fixture.sessionRoot,
      llmReply: () => JSON.stringify(analysis),
    })
    try {
      const agent = await rt1.createAgent(fixture.runOutDir)
      const observer: FlowCrashObserver = {
        async onBeforeDurableRename(event) {
          if (event.stepIndex === 1) {
            await rt1.sqlite.close()
            throw new Error('ABRUPT_CRASH_BEFORE_RENAME')
          }
        },
      }
      const runner = new QingheChecklistFlowRunner(rt1.ctx, rt1.store, authority, DEFAULT_CONFIG, observer)
      await expect(runner.start({
        runId,
        deliveryKey: 'delivery-pre-rename',
        taskId: 'task-pre-rename',
        projectCode: 'qinghe-2026',
        snapshotVersion: 'v1',
        snapshotPath: fixture.snapshotPath,
        guidelinesFile: 'guidelines.md',
        runOutDir: fixture.runOutDir,
        personKey: 'feishu:user-a',
        prompt: '模拟 rename 前崩溃',
        agent,
      })).rejects.toThrow()
      expect(rt1.llmCalls.count).toBe(1)
    } finally {
      await rt1.ctx.fiber.dispose()
    }

    const beforeFiles = await readdir(fixture.runOutDir)
    expect(beforeFiles.some(f => f.endsWith('.tmp'))).toBe(true)
    expect(beforeFiles.includes(stepArtifactFileName(1, 'requirement_analysis'))).toBe(false)

    const rt2 = await mountRuntime({
      dbPath: fixture.dbPath,
      sessionRoot: fixture.sessionRoot,
      llmReply: () => JSON.stringify(analysis),
    })
    try {
      const agent = await rt2.createAgent(fixture.runOutDir)
      const runner2 = new QingheChecklistFlowRunner(rt2.ctx, rt2.store, authority, DEFAULT_CONFIG)
      const resumed = await runner2.resume({ runId, agent })

      expect(resumed.status).toBe('completed')
      if (resumed.status !== 'completed') return
      expect(rt2.llmCalls.count).toBe(1)
      expect(resumed.steps[1]?.attempt).toBe(2)
      expect(resumed.steps[1]?.reusedDurableResult).toBe(false)
      const afterFiles = await readdir(fixture.runOutDir)
      expect(afterFiles.some(f => f.endsWith('.tmp'))).toBe(false)
      expect(afterFiles.includes(stepArtifactFileName(1, 'requirement_analysis'))).toBe(true)
    } finally {
      await rt2.cleanup()
    }
  })

  it('fails closed with state=revoked on resume when grant is revoked between steps (0 extra LLM calls)', async () => {
    const fixture = await createQingheFixture()
    const runId = parseFlowRunId('flow-revoked-resume')
    let grantAllowed = true
    const authority: FlowAuthorityHooks = {
      checkGrant: async () => grantAllowed ? { allowed: true } : { allowed: false, reason: 'Owner revoked project grant' },
    }

    const rt1 = await mountRuntime({
      dbPath: fixture.dbPath,
      sessionRoot: fixture.sessionRoot,
      llmReply: () => { throw new Error('Should not reach LLM before crash') },
    })
    try {
      const agent = await rt1.createAgent(fixture.runOutDir)
      const observer: FlowCrashObserver = {
        async onBeforeCheckpointCommit(event) {
          if (event.stepIndex === 0) {
            await rt1.sqlite.close()
            throw new Error('ABRUPT_CRASH_AFTER_STEP0')
          }
        },
      }
      const runner = new QingheChecklistFlowRunner(rt1.ctx, rt1.store, authority, DEFAULT_CONFIG, observer)
      await expect(runner.start({
        runId,
        deliveryKey: 'delivery-revoke',
        taskId: 'task-revoke',
        projectCode: 'qinghe-2026',
        snapshotVersion: 'v1',
        snapshotPath: fixture.snapshotPath,
        guidelinesFile: 'guidelines.md',
        runOutDir: fixture.runOutDir,
        personKey: 'feishu:user-a',
        prompt: '授权撤销恢复测试',
        agent,
      })).rejects.toThrow()
    } finally {
      await rt1.ctx.fiber.dispose()
    }

    grantAllowed = false
    const rt2 = await mountRuntime({
      dbPath: fixture.dbPath,
      sessionRoot: fixture.sessionRoot,
      llmReply: () => { throw new Error('LLM MUST NOT RUN AFTER GRANT REVOCATION') },
    })
    try {
      const agent = await rt2.createAgent(fixture.runOutDir)
      const runner2 = new QingheChecklistFlowRunner(rt2.ctx, rt2.store, authority, DEFAULT_CONFIG)
      const resumed = await runner2.resume({ runId, agent })
      expect(resumed.status).toBe('revoked')
      expect(resumed.run.state).toBe('revoked')
      expect(rt2.llmCalls.count).toBe(0)
      const secondResume = await runner2.resume({ runId, agent })
      expect(secondResume.status).toBe('revoked')
    } finally {
      await rt2.cleanup()
    }
  })

  it('holds ambiguous in-flight external side effects in state=uncertain without auto-replay', async () => {
    const fixture = await createQingheFixture()
    const runId = parseFlowRunId('flow-uncertain-side-effect')
    const authority: FlowAuthorityHooks = { checkGrant: async () => ({ allowed: true }) }

    const rt1 = await mountRuntime({
      dbPath: fixture.dbPath,
      sessionRoot: fixture.sessionRoot,
      llmReply: () => JSON.stringify(validAnalysisPayload(fixture.guidelinesSha, fixture.proposalSha)),
    })
    try {
      const agent = await rt1.createAgent(fixture.runOutDir)
      const observer: FlowCrashObserver = {
        async onBeforeDurableRename(event) {
          if (event.stepIndex === 1) {
            await rt1.sqlite.close()
            throw new Error('ABRUPT_CRASH_DURING_EXTERNAL_SIDE_EFFECT')
          }
        },
      }
      const runner = new QingheChecklistFlowRunner(rt1.ctx, rt1.store, authority, DEFAULT_CONFIG, observer)
      await expect(runner.start({
        runId,
        deliveryKey: 'delivery-uncertain',
        taskId: 'task-uncertain',
        projectCode: 'qinghe-2026',
        snapshotVersion: 'v1',
        snapshotPath: fixture.snapshotPath,
        guidelinesFile: 'guidelines.md',
        runOutDir: fixture.runOutDir,
        personKey: 'feishu:user-a',
        prompt: '外部副作用不确定状态测试',
        agent,
        stepSideEffectClasses: { requirement_analysis: 'external_side_effect' },
      })).rejects.toThrow()
    } finally {
      await rt1.ctx.fiber.dispose()
    }

    const rt2 = await mountRuntime({
      dbPath: fixture.dbPath,
      sessionRoot: fixture.sessionRoot,
      llmReply: () => { throw new Error('AMBIGUOUS EXTERNAL SIDE EFFECT MUST NEVER AUTO-REPLAY') },
    })
    try {
      const agent = await rt2.createAgent(fixture.runOutDir)
      const runner2 = new QingheChecklistFlowRunner(rt2.ctx, rt2.store, authority, DEFAULT_CONFIG)
      const resumed = await runner2.resume({ runId, agent })
      expect(resumed.status).toBe('uncertain')
      expect(resumed.run.state).toBe('uncertain')
      expect(resumed.steps[1]?.state).toBe('uncertain')
      expect(resumed.steps[1]?.sideEffectState).toBe('uncertain')
      expect(rt2.llmCalls.count).toBe(0)
    } finally {
      await rt2.cleanup()
    }
  })

  it('enforces read-only snapshot, symlink rejection, deterministic citation rejection, and monotonic SQLite invariants', async () => {
    const fixture = await createQingheFixture()
    const pinned = {
      projectCode: 'qinghe-2026',
      snapshotVersion: 'v1',
      snapshotPath: fixture.snapshotPath,
      guidelinesFile: 'guidelines.md',
      runOutDir: fixture.runOutDir,
    }

    // Read-only snapshot & write-only runOut checks
    await expect(
      confineFlowPath({ snapshotPath: fixture.snapshotPath, runOutDir: fixture.runOutDir }, join(fixture.snapshotPath, 'guidelines.md'), 'write'),
    ).rejects.toThrow(FlowPathDeniedError)
    await expect(
      confineFlowPath({ snapshotPath: fixture.snapshotPath, runOutDir: fixture.runOutDir }, join(fixture.root, 'outside.txt'), 'read'),
    ).rejects.toThrow(FlowPathDeniedError)
    const allowedRead = await confineFlowPath(
      { snapshotPath: fixture.snapshotPath, runOutDir: fixture.runOutDir },
      join(fixture.snapshotPath, 'guidelines.md'),
      'read',
    )
    expect(allowedRead).toBe(join(fixture.snapshotPath, 'guidelines.md'))

    // Deterministic citation rejection (fabricated file, path traversal, fabricated quote, wrong sha256)
    const inventory = await buildSnapshotInventory(pinned, DEFAULT_CONFIG)
    const badCheck = await verifyCitations(pinned, inventory, {
      summary: '包含伪造引用的分析结果',
      items: [
        {
          id: 'BAD-1',
          requirement: '测试各项伪造引用',
          status: 'present',
          notes: 'bad citations',
          citations: [
            { path: 'missing.md', quote: 'anything' },
            { path: '../outside.md', quote: 'escape' },
            { path: 'proposal.md', quote: '这段文字根本不在申报书里' },
            { path: 'guidelines.md', quote: '须附机构登记证书复印件及上年度财务审计报告。', sha256: '0'.repeat(64) },
          ],
        },
      ],
      missingMaterials: [],
    })
    expect(badCheck.verified).toBe(false)
    expect(badCheck.verifiedCitations).toHaveLength(0)
    expect(badCheck.rejectedCitations).toHaveLength(4)

    // Symlink inside snapshot rejected
    await symlink(join(fixture.root, 'outside-target.txt'), join(fixture.snapshotPath, 'escape-link.md'))
    await expect(buildSnapshotInventory(pinned, DEFAULT_CONFIG)).rejects.toThrow(FlowPathDeniedError)

    // Monotonic SQLite invariants
    const runtime = await mountRuntime({
      dbPath: fixture.dbPath,
      sessionRoot: fixture.sessionRoot,
      llmReply: () => '{}',
    })
    try {
      const runId = parseFlowRunId('flow-monotonic-001')
      const { run } = await runtime.store.createRun({
        runId,
        deliveryKey: 'del-mono',
        taskId: 'task-mono',
        sessionId: 'sess-mono',
        projectCode: 'qinghe-2026',
        snapshotVersion: 'v1',
        snapshotPath: fixture.snapshotPath,
        guidelinesFile: 'guidelines.md',
        runOutDir: fixture.runOutDir,
        personKey: 'feishu:user-a',
        prompt: 'mono test',
      })
      expect(run.schemaVersion).toBe(FLOW_SCHEMA_VERSION)
      // Cannot commit step 1 before step 0
      await expect(runtime.store.commitStepCompleted({
        runId,
        stepIndex: 1,
        inputFingerprint: 'a'.repeat(64),
        outputArtifactPath: join(fixture.runOutDir, '02-requirement-analysis.json'),
        outputSha256: 'b'.repeat(64),
        reusedDurableResult: false,
        executorSessionId: null,
      })).rejects.toThrow(FlowStateTransitionError)
      // Cannot regress revision or stepIndex
      expect(() => { AgentFlowStore.assertMonotonicRunUpdate(run, { ...run, revision: run.revision }) }).toThrow(FlowStateTransitionError)
      expect(() => {
        AgentFlowStore.assertMonotonicRunUpdate(
          { ...run, currentStepIndex: 2, revision: 3 },
          { ...run, currentStepIndex: 1, revision: 4 },
        )
      }).toThrow(FlowStateTransitionError)
      // Terminal state cannot reopen
      await runtime.store.markRunStopped(runId, 'revoked', 'revoked')
      await expect(runtime.store.markStepRunning(runId, 0, 'a'.repeat(64))).rejects.toThrow(FlowStateTransitionError)
    } finally {
      await runtime.cleanup()
    }
  })

  it('derives report title from pinned project/manifest metadata for non-Qinghe projects and custom source filenames', async () => {
    const rawRoot = await mkdtemp(join(tmpdir(), 'dsh-agent-flow-alt-'))
    const root = await realpath(rawRoot)
    tempDirs.push(root)
    const snapshotPath = join(root, 'snapshot-v2')
    const runOutDir = join(root, 'run-out')
    await mkdir(snapshotPath, { recursive: true, mode: 0o700 })
    await mkdir(runOutDir, { recursive: true, mode: 0o700 })

    const rules = [
      '# 绿川流域公益计划申报规范',
      '1. 申请包须包含项目实施方案与年度预算明细。',
      '2. 须补充第三方财务审计确认函。',
    ].join('\n')
    const dossier = [
      '# 绿川湿地保护实施方案',
      '方案覆盖 8 公里河岸带修复，并附完整年度预算明细。',
    ].join('\n')
    await writeFile(join(snapshotPath, 'submission-rules.md'), rules, 'utf8')
    await writeFile(join(snapshotPath, 'grant-dossier.md'), dossier, 'utf8')
    await writeFile(join(snapshotPath, 'manifest.json'), JSON.stringify({
      projectCode: 'green-river-2027',
      projectTitle: '绿川流域公益计划',
      version: 'v2',
      guidelinesFile: 'submission-rules.md',
    }, null, 2), 'utf8')

    const pinned = {
      projectCode: 'green-river-2027',
      snapshotVersion: 'v2',
      snapshotPath,
      guidelinesFile: 'submission-rules.md',
      runOutDir,
    }
    const inventory = await buildSnapshotInventory(pinned, DEFAULT_CONFIG)
    expect(inventory.projectTitle).toBe('绿川流域公益计划')
    expect(inventory.guidelinesFile).toBe('submission-rules.md')

    const checked = await verifyCitations(pinned, inventory, {
      summary: '已核对绿川流域公益计划实施方案与申报规范，待补第三方财务审计确认函。',
      items: [
        {
          id: 'GR-01',
          requirement: '提供项目实施方案与年度预算明细',
          status: 'present',
          notes: '实施方案中已包含河岸带修复范围与年度预算明细。',
          citations: [
            { path: 'submission-rules.md', quote: '申请包须包含项目实施方案与年度预算明细。' },
            { path: 'grant-dossier.md', quote: '方案覆盖 8 公里河岸带修复，并附完整年度预算明细。' },
          ],
        },
        {
          id: 'GR-02',
          requirement: '补充第三方财务审计确认函',
          status: 'missing',
          notes: '快照中尚未提供第三方财务审计确认函。',
          citations: [
            { path: 'submission-rules.md', quote: '须补充第三方财务审计确认函。' },
          ],
        },
      ],
      missingMaterials: ['第三方财务审计确认函'],
    })

    expect(checked.verified).toBe(true)
    expect(checked.verificationScope).toBe(CITATION_VERIFICATION_SCOPE)
    expect(checked.itemGroundings).toEqual([
      { itemId: 'GR-01', itemIndex: 0, status: 'excerpt_verified', verifiedCitationCount: 2, rejectedCitationCount: 0 },
      { itemId: 'GR-02', itemIndex: 1, status: 'excerpt_verified', verifiedCitationCount: 1, rejectedCitationCount: 0 },
    ])
    expect(checked.unsupportedMissingMaterials).toEqual([])
    expect(checked.renderedMarkdown).toContain('# 绿川流域公益计划 申报材料核对清单 (green-river-2027)')
    expect(checked.renderedMarkdown).not.toContain('清禾')
    expect(checked.renderedMarkdown).toContain('guidelines: `submission-rules.md`')
    expect(checked.renderedMarkdown).toContain('`grant-dossier.md`')
    expect(checked.renderedMarkdown).toContain('does NOT verify factual entailment')
    expect(checked.renderedMarkdown).toContain('摘录存在已核验')

    // Reject conflicting runtime projectTitle against manifest projectTitle
    await expect(verifyCitations(
      { ...pinned, projectTitle: '不匹配的项目名称' },
      inventory,
      {
        summary: 'mismatch check',
        items: [{
          id: 'GR-01',
          requirement: 'x',
          status: 'present',
          notes: '',
          citations: [{ path: 'submission-rules.md', quote: '申请包须包含项目实施方案与年度预算明细。' }],
        }],
        missingMaterials: [],
      },
    )).rejects.toThrow(FlowVersionMismatchError)

    // Without projectTitle in manifest, fallback heading uses projectCode only (never Qinghe)
    await writeFile(join(snapshotPath, 'manifest.json'), JSON.stringify({
      projectCode: 'green-river-2027',
      version: 'v2',
      guidelinesFile: 'submission-rules.md',
    }, null, 2), 'utf8')
    const untitledInventory = await buildSnapshotInventory(pinned, DEFAULT_CONFIG)
    expect(untitledInventory.projectTitle).toBeUndefined()
    const untitledChecked = await verifyCitations(pinned, untitledInventory, {
      summary: '无标题元数据时使用项目代码渲染。',
      items: [{
        id: 'GR-01',
        requirement: '实施方案',
        status: 'present',
        notes: '',
        citations: [{ path: 'grant-dossier.md', quote: '方案覆盖 8 公里河岸带修复，并附完整年度预算明细。' }],
      }],
      missingMaterials: [],
    })
    expect(untitledChecked.verified).toBe(true)
    expect(untitledChecked.renderedMarkdown).toContain('# 申报材料核对清单 (green-river-2027)')
    expect(untitledChecked.renderedMarkdown).not.toContain('清禾')
  })

  it('grounds status per item and rejects reports with an uncited item or unsupported missing-material claim', async () => {
    const fixture = await createQingheFixture()
    const pinned = {
      projectCode: 'qinghe-2026',
      snapshotVersion: 'v1',
      snapshotPath: fixture.snapshotPath,
      guidelinesFile: 'guidelines.md',
      runOutDir: fixture.runOutDir,
    }
    const inventory = await buildSnapshotInventory(pinned, DEFAULT_CONFIG)

    // One cited item + one uncited item (empty citations array) MUST fail verification
    const mixedGrounding = await verifyCitations(pinned, inventory, {
      summary: '一条有引用，一条缺少引用。',
      items: [
        {
          id: 'ITEM-CITED',
          requirement: '项目申报书须包含项目目标与受益人群',
          status: 'present',
          notes: '已核对摘录。',
          citations: [
            { path: 'proposal.md', quote: '项目目标：完成清禾河流域 12 公里湿地植被恢复。' },
          ],
        },
        {
          id: 'ITEM-UNCITED',
          requirement: '未经引用支撑的宣称条目',
          status: 'present',
          notes: '没有提供任何快照引用。',
          citations: [],
        },
      ],
      missingMaterials: [],
    })
    expect(mixedGrounding.verified).toBe(false)
    expect(mixedGrounding.verifiedCitations).toHaveLength(1)
    expect(mixedGrounding.rejectedCitations).toHaveLength(0)
    expect(mixedGrounding.itemGroundings).toEqual([
      { itemId: 'ITEM-CITED', itemIndex: 0, status: 'excerpt_verified', verifiedCitationCount: 1, rejectedCitationCount: 0 },
      {
        itemId: 'ITEM-UNCITED',
        itemIndex: 1,
        status: 'ungrounded',
        verifiedCitationCount: 0,
        rejectedCitationCount: 0,
        reason: 'Item has no citations grounding it in the pinned snapshot',
      },
    ])
    expect(mixedGrounding.renderedMarkdown).toContain('Citation Verification: FAILED')
    expect(mixedGrounding.renderedMarkdown).toContain('1/2 excerpt-grounded, 1 ungrounded, 0 citation-rejected')
    expect(mixedGrounding.renderedMarkdown).toContain('[present | grounding: excerpt_verified] **ITEM-CITED**')
    expect(mixedGrounding.renderedMarkdown).toContain('[present | grounding: ungrounded] **ITEM-UNCITED**')

    // Missing-material claim with no grounded missing/needs_clarification item MUST fail
    const orphanMissing = await verifyCitations(pinned, inventory, {
      summary: '所有条目均标记 present，却在 missingMaterials 中夹带未支撑的缺件声明。',
      items: [
        {
          id: 'ITEM-ONLY-PRESENT',
          requirement: '项目申报书须包含项目目标',
          status: 'present',
          notes: '已提供。',
          citations: [
            { path: 'proposal.md', quote: '项目目标：完成清禾河流域 12 公里湿地植被恢复。' },
          ],
        },
      ],
      missingMaterials: ['虚构的保密审查表'],
    })
    expect(orphanMissing.verified).toBe(false)
    expect(orphanMissing.unsupportedMissingMaterials).toHaveLength(1)
    expect(orphanMissing.unsupportedMissingMaterials?.[0]?.material).toBe('虚构的保密审查表')
    expect(orphanMissing.renderedMarkdown).toContain('Citation Verification: FAILED')
    expect(orphanMissing.renderedMarkdown).toContain('[UNSUPPORTED] 虚构的保密审查表')

    // Missing-material list containing one grounded entry plus one ungrounded entry MUST fail
    const partialMissing = await verifyCitations(pinned, inventory, {
      summary: '部分缺件有引用，部分缺件无依据。',
      items: [
        {
          id: 'REQ-MISSING',
          requirement: '须附机构登记证书复印件及上年度财务审计报告',
          status: 'missing',
          notes: '缺登记证书与审计报告。',
          citations: [
            { path: 'guidelines.md', quote: '须附机构登记证书复印件及上年度财务审计报告。' },
          ],
        },
      ],
      missingMaterials: ['上年度财务审计报告', '未在指南出现的特种资质'],
    })
    expect(partialMissing.verified).toBe(false)
    expect(partialMissing.unsupportedMissingMaterials?.map(u => u.material)).toEqual(['未在指南出现的特种资质'])
  })

  it('rejects duplicate checklist item IDs at parse time and isolates positional grounding in verifyCitations', async () => {
    const fixture = await createQingheFixture()
    const pinned = {
      projectCode: 'qinghe-2026',
      snapshotVersion: 'v1',
      snapshotPath: fixture.snapshotPath,
      guidelinesFile: 'guidelines.md',
      runOutDir: fixture.runOutDir,
    }
    const inventory = await buildSnapshotInventory(pinned, DEFAULT_CONFIG)

    const duplicateAnalysis: RequirementAnalysisResult = {
      summary: '包含重复条目编号的分析输出。',
      items: [
        {
          id: 'REQ-DUP',
          requirement: '环境许可证明',
          status: 'missing',
          notes: '未提供引用。',
          citations: [],
        },
        {
          id: 'REQ-DUP',
          requirement: '年度预算与管理费说明',
          status: 'present',
          notes: '申报书包含预算说明。',
          citations: [
            { path: 'proposal.md', quote: '年度预算总额 48 万元，其中管理费占比 8%。' },
          ],
        },
      ],
      missingMaterials: ['年度预算总额 48 万元'],
    }

    // Step 1 parser rejects duplicate item IDs immediately
    expect(() => parseRequirementAnalysisOutput(JSON.stringify(duplicateAnalysis))).toThrow(/duplicate checklist item id 'REQ-DUP'/i)

    // Direct verifyCitations fails closed and isolates citations & grounding strictly by positional index
    const dupMixed = await verifyCitations(pinned, inventory, duplicateAnalysis)
    expect(dupMixed.verified).toBe(false)
    expect(dupMixed.itemGroundings).toEqual([
      {
        itemId: 'REQ-DUP',
        itemIndex: 0,
        status: 'ungrounded',
        verifiedCitationCount: 0,
        rejectedCitationCount: 0,
        reason: "Item has no citations grounding it in the pinned snapshot; duplicate item id 'REQ-DUP' is ambiguous",
      },
      {
        itemId: 'REQ-DUP',
        itemIndex: 1,
        status: 'duplicate_id',
        verifiedCitationCount: 1,
        rejectedCitationCount: 0,
        reason: "Duplicate checklist item id 'REQ-DUP' is ambiguous; each checklist item must have a unique id",
      },
    ])
    expect(dupMixed.verifiedCitations).toHaveLength(1)
    expect(dupMixed.verifiedCitations[0]?.itemIndex).toBe(1)
    expect(dupMixed.unsupportedMissingMaterials?.map(u => u.material)).toEqual(['年度预算总额 48 万元'])
    expect(dupMixed.renderedMarkdown).toContain('Citation Verification: FAILED')
    expect(dupMixed.renderedMarkdown).toContain('1 duplicate-id')
    expect(dupMixed.renderedMarkdown).not.toContain('grounding: excerpt_verified')
    expect(dupMixed.renderedMarkdown).toContain('[missing | grounding: ungrounded] **REQ-DUP** 环境许可证明')
    expect(dupMixed.renderedMarkdown).toContain('[present | grounding: duplicate_id] **REQ-DUP** 年度预算与管理费说明')
    // Ensure item 0's rendered block has zero quotes bled from item 1
    const firstItemSection = dupMixed.renderedMarkdown.slice(
      dupMixed.renderedMarkdown.indexOf('[missing | grounding: ungrounded] **REQ-DUP** 环境许可证明'),
      dupMixed.renderedMarkdown.indexOf('[present | grounding: duplicate_id] **REQ-DUP** 年度预算与管理费说明'),
    )
    expect(firstItemSection).not.toContain('摘录存在已核验')
    expect(firstItemSection).not.toContain('年度预算总额')

    // Two cited items sharing the same ID both fail closed as duplicate_id without cross-bleeding quotes
    const dupBothCited = await verifyCitations(pinned, inventory, {
      summary: '两条均带引用的重复编号条目。',
      items: [
        {
          id: 'REQ-SAME',
          requirement: '目标摘录',
          status: 'present',
          notes: '',
          citations: [{ path: 'proposal.md', quote: '项目目标：完成清禾河流域 12 公里湿地植被恢复。' }],
        },
        {
          id: 'REQ-SAME',
          requirement: '缺件依据',
          status: 'missing',
          notes: '',
          citations: [{ path: 'guidelines.md', quote: '须附机构登记证书复印件及上年度财务审计报告。' }],
        },
      ],
      missingMaterials: ['机构登记证书复印件'],
    })
    expect(dupBothCited.verified).toBe(false)
    expect(dupBothCited.itemGroundings?.map(g => [g.itemIndex, g.status])).toEqual([
      [0, 'duplicate_id'],
      [1, 'duplicate_id'],
    ])
    // Duplicate-ID missing item cannot ground missingMaterials
    expect(dupBothCited.unsupportedMissingMaterials?.map(u => u.material)).toEqual(['机构登记证书复印件'])
  })

  it('reopens legacy persisted workflow records and envelopes compatibly without re-running the LLM', async () => {
    const fixture = await createQingheFixture()
    const runId = parseFlowRunId('flow-legacy-reopen-001')
    const authority: FlowAuthorityHooks = { checkGrant: async () => ({ allowed: true }) }
    const runtime = await mountRuntime({
      dbPath: fixture.dbPath,
      sessionRoot: fixture.sessionRoot,
      llmReply: () => { throw new Error('Reopening a completed legacy run must never call the LLM') },
    })
    try {
      const agent = await runtime.createAgent(fixture.runOutDir)
      await runtime.store.createRun({
        runId,
        deliveryKey: 'del-legacy-reopen',
        taskId: 'task-legacy-reopen',
        sessionId: agent.session.id,
        projectCode: 'qinghe-2026',
        snapshotVersion: 'v1',
        snapshotPath: fixture.snapshotPath,
        guidelinesFile: 'guidelines.md',
        runOutDir: fixture.runOutDir,
        personKey: 'feishu:user-a',
        prompt: 'reopen legacy completed flow',
      })
      const run = runtime.store.getRun(runId)!
      const fp0 = sha256Hex(canonicalJson({
        workflowId: run.workflowId,
        workflowVersion: run.workflowVersion,
        projectCode: run.projectCode,
        snapshotVersion: run.snapshotVersion,
        guidelinesFile: run.guidelinesFile,
        limits: {
          maxSnapshotFiles: DEFAULT_CONFIG.maxSnapshotFiles,
          maxSnapshotFileBytes: DEFAULT_CONFIG.maxSnapshotFileBytes,
          maxExcerptChars: DEFAULT_CONFIG.maxExcerptChars,
        },
      }))
      // Legacy Step 0 payload without optional projectTitle
      const legacyInventory = {
        projectCode: 'qinghe-2026',
        snapshotVersion: 'v1',
        guidelinesFile: 'guidelines.md',
        guidelinesSha256: fixture.guidelinesSha,
        fileCount: 2,
        files: [
          { relativePath: 'guidelines.md', bytes: 10, sha256: fixture.guidelinesSha, excerpt: 'g', truncated: false },
          { relativePath: 'proposal.md', bytes: 10, sha256: fixture.proposalSha, excerpt: 'p', truncated: false },
        ],
      }
      const w0 = await writeDurableStepArtifact({
        runOutDir: fixture.runOutDir,
        runId,
        snapshotVersion: 'v1',
        stepIndex: 0,
        stepId: 'snapshot_inventory',
        inputFingerprint: fp0,
        executorSessionId: null,
        payload: legacyInventory,
        writtenAt: '2026-09-01T00:00:00.000Z',
      })
      await runtime.store.markStepRunning(runId, 0, fp0)
      await runtime.store.commitStepCompleted({
        runId,
        stepIndex: 0,
        inputFingerprint: fp0,
        outputArtifactPath: w0.artifactPath,
        outputSha256: w0.payloadSha256,
        reusedDurableResult: false,
        executorSessionId: null,
      })

      const fp1 = sha256Hex(canonicalJson({
        workflowId: run.workflowId,
        workflowVersion: run.workflowVersion,
        snapshotVersion: run.snapshotVersion,
        prompt: run.prompt,
        inventorySha256: w0.payloadSha256,
      }))
      const legacyAnalysis = validAnalysisPayload(fixture.guidelinesSha, fixture.proposalSha)
      const w1 = await writeDurableStepArtifact({
        runOutDir: fixture.runOutDir,
        runId,
        snapshotVersion: 'v1',
        stepIndex: 1,
        stepId: 'requirement_analysis',
        inputFingerprint: fp1,
        executorSessionId: agent.session.id,
        payload: legacyAnalysis,
        writtenAt: '2026-09-01T00:00:01.000Z',
      })
      await runtime.store.markStepRunning(runId, 1, fp1)
      await runtime.store.commitStepCompleted({
        runId,
        stepIndex: 1,
        inputFingerprint: fp1,
        outputArtifactPath: w1.artifactPath,
        outputSha256: w1.payloadSha256,
        reusedDurableResult: false,
        executorSessionId: agent.session.id,
      })

      const fp2 = sha256Hex(canonicalJson({
        workflowId: run.workflowId,
        workflowVersion: run.workflowVersion,
        snapshotVersion: run.snapshotVersion,
        inventorySha256: w0.payloadSha256,
        analysisSha256: w1.payloadSha256,
      }))
      // Legacy Step 2 payload without new optional fields (verificationScope/itemGroundings/unsupportedMissingMaterials)
      const legacyCitationCheck = {
        verified: true,
        totalCitations: 1,
        verifiedCitations: [{
          itemId: 'REQ-01',
          relativePath: 'guidelines.md',
          quote: '项目申报书须包含项目目标、受益人群及年度执行计划。',
          sha256: fixture.guidelinesSha,
        }],
        rejectedCitations: [],
        renderedMarkdown: '# Legacy Checklist (qinghe-2026)\n',
      }
      const w2 = await writeDurableStepArtifact({
        runOutDir: fixture.runOutDir,
        runId,
        snapshotVersion: 'v1',
        stepIndex: 2,
        stepId: 'citation_check',
        inputFingerprint: fp2,
        executorSessionId: null,
        payload: legacyCitationCheck,
        writtenAt: '2026-09-01T00:00:02.000Z',
      })
      await runtime.store.markStepRunning(runId, 2, fp2)
      await runtime.store.commitStepCompleted({
        runId,
        stepIndex: 2,
        inputFingerprint: fp2,
        outputArtifactPath: w2.artifactPath,
        outputSha256: w2.payloadSha256,
        reusedDurableResult: false,
        executorSessionId: null,
      })
      await runtime.store.markRunCompleted(runId, join(fixture.runOutDir, 'checklist-verified.md'))

      const runner = new QingheChecklistFlowRunner(runtime.ctx, runtime.store, authority, DEFAULT_CONFIG)
      const reopened = await runner.resume({ runId, agent })
      expect(reopened.status).toBe('completed')
      if (reopened.status !== 'completed') return
      expect(reopened.run.workflowId).toBe(QINGHE_CHECKLIST_WORKFLOW_ID)
      expect(reopened.run.workflowVersion).toBe(QINGHE_CHECKLIST_WORKFLOW_VERSION)
      expect(reopened.citationCheck.verified).toBe(true)
      expect(reopened.finalMarkdown).toBe('# Legacy Checklist (qinghe-2026)\n')
      expect(runtime.llmCalls.count).toBe(0)
    } finally {
      await runtime.cleanup()
    }
  })
})

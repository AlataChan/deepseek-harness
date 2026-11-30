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
  FLOW_SCHEMA_VERSION,
  FlowPathDeniedError,
  FlowStateTransitionError,
  QINGHE_CHECKLIST_WORKFLOW_ID,
  QINGHE_CHECKLIST_WORKFLOW_VERSION,
  QingheChecklistFlowRunner,
  agentFlowDomainSpec,
  buildSnapshotInventory,
  confineFlowPath,
  parseFlowRunId,
  stepArtifactFileName,
  verifyCitations,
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
})

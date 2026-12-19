import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ReasoningEffortId, ToolCallId } from '@deepseek-ai/dsh-llm'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import SubagentService from '@deepseek-ai/dsh-subagent'
import * as SubagentFork from '@deepseek-ai/dsh-subagent-fork-in-process'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import * as ToolSubagentControl from '@deepseek-ai/dsh-tool-subagent-control'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import TeamService from '../../agent-team/src/index.ts'
import * as toolTeam from '../src/index.ts'

const SIGNAL = new AbortController().signal
const ALLOWED_MODELS = [{ provider: 'alpha', model: 'fast-model' }]
const TOOL_NAMES = [
  'spawn_teammate',
  'send_message',
  'list_agents',
  'wait_agent',
  'interrupt_agent',
  'propose_action',
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
].sort()

const roots: string[] = []
let callNumber = 0

/** Session query implementation whose search faces are outside these tests. */
class TestSessionQuery extends SessionQueryEngine {
  override searchSessions(): Promise<never> {
    return Promise.reject(new Error('session search is not configured in this test'))
  }

  override searchEvents(): Promise<never> {
    return Promise.reject(new Error('event search is not configured in this test'))
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function setup(script: ConstructorParameters<typeof MockAdapter>[0], legacyControl = false) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-tool-team-'))
  roots.push(storageRoot)
  await ctx.plugin(JsonlSessionPersistence, { root: storageRoot })
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentService)
  if (legacyControl) await ctx.plugin(ToolSubagentControl)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  await ctx.plugin(SubagentFork, { providerName: 'fork' })
  await ctx.plugin(UserQuestionService)
  await ctx.plugin(TeamService)
  const fiber = await ctx.plugin(toolTeam)
  const adapter = new MockAdapter(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  const lead = await ctx.agentLoop.create(SessionId('tool-team-lead'), { provider: 'mock', model: 'mock' })
  return { ctx, lead, fiber }
}

function execute(
  ctx: Context,
  agent: Agent | undefined,
  name: string,
  args: unknown,
  signal: AbortSignal = SIGNAL,
) {
  return ctx.tools.execute({
    callId: ToolCallId(`team-call-${++callNumber}`),
    name,
    arguments: args,
    signal,
    ...agent === undefined ? {} : { agent },
  })
}

function text(result: Awaited<ReturnType<typeof execute>>): string {
  return result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
}

function spawnedChildId(result: Awaited<ReturnType<typeof execute>>): SessionId {
  const raw = text(result)
  const parsed: unknown = JSON.parse(raw)
  if (typeof parsed !== 'object' || parsed === null || !('member' in parsed)) {
    throw new Error(`spawn_teammate result has no member: ${raw}`)
  }
  const member = parsed.member
  if (typeof member !== 'object' || member === null || !('id' in member) || typeof member.id !== 'string') {
    throw new Error(`spawn_teammate result has no member id: ${raw}`)
  }
  return SessionId(member.id)
}

async function assembly(ctx: Context, agent: Agent) {
  const scope = scopeOf(agent.ctx)
  if (scope === undefined) throw new Error('expected Agent scope')
  return ctx.systemPrompt.assemble({ scope })
}

async function spawnSchemaProperties(ctx: Context, agent: Agent): Promise<Record<string, unknown>> {
  const schema = (await assembly(ctx, agent)).tools.find(candidate => candidate.name === 'spawn_teammate')
  const properties = (schema?.parameters as { properties?: Record<string, unknown> } | undefined)?.properties
  if (properties === undefined) throw new Error('spawn_teammate schema has no properties')
  return properties
}

async function waitRunning(ctx: Context, id: SessionId): Promise<Agent> {
  return vi.waitFor(() => {
    const child = ctx.agents.get(id)
    expect(child?.status).toBe('running')
    return child!
  }, { timeout: 5_000 })
}

async function waitNoAgent(ctx: Context, id: SessionId): Promise<void> {
  await vi.waitFor(() => { expect(ctx.agents.get(id)).toBeUndefined() }, { timeout: 5_000 })
}

describe('dsh-tool-team', () => {
  it('installs the complete scoped schema and shared-checkout policy for roots and teammates', async () => {
    const { ctx, lead } = await setup(['hang'])
    const leadAssembly = await assembly(ctx, lead)
    expect(leadAssembly.tools.map(schema => schema.name).filter(name => TOOL_NAMES.includes(name)).sort())
      .toEqual(TOOL_NAMES)
    const leadPrompt = renderPrompt(leadAssembly)
    expect(leadPrompt).toContain('create teammates only when the user explicitly asks')
    expect(leadPrompt).toContain('FS_STALE_VERSION')
    expect(leadPrompt).toContain('Bash, formatters, code generators, and scripts are not fully protected')
    expect(leadPrompt).toContain('Task readiness never starts an owner')
    expect(leadPrompt).toContain('returns noProgress immediately')
    expect(leadPrompt).toContain('Your Team role is lead')
    expect(leadPrompt).toContain('回复和思考过程一律用中文')
    expect(leadPrompt).toContain('不要向用户追问每个工种的文件路径')

    const spawned = await execute(ctx, lead, 'spawn_teammate', {
      name: 'tool-worker',
      description: 'exercise scoped tools',
      prompt: 'stay available',
    })
    if (spawned.isError) throw new Error(text(spawned))
    const childId = spawnedChildId(spawned)
    const child = await waitRunning(ctx, childId)
    const childAssembly = await assembly(ctx, child)
    expect(childAssembly.tools.map(schema => schema.name).filter(name => TOOL_NAMES.includes(name)).sort())
      .toEqual(TOOL_NAMES)
    expect(renderPrompt(childAssembly)).toContain('Your Team role is teammate; your Team name is tool-worker')
    const initialPrompt = child.session.snapshotEvents().find(event => event.type === 'user/message'
      && event.data.source.kind === 'user')
    expect(initialPrompt?.type === 'user/message'
      ? initialPrompt.data.content.flatMap(block => block.type === 'text' ? [block.text] : [])
      : []).toEqual(['<system-reminder>\nYou are teammate "tool-worker".\nYour Team Lead is named "lead".\nUse list_agents({}) to find your teammates and their names.\nTo message your Team Lead, use send_message({ target: "lead", message: "..." }).\nTo message another teammate, use send_message({ target: "<teammate name>", message: "..." }).\n</system-reminder>\n\n', 'stay available'])

    const denied = await execute(ctx, child, 'spawn_teammate', {
      name: 'nested', description: 'not allowed', prompt: 'no',
    })
    expect(denied.isError).toBe(true)
    expect(text(denied)).toContain('only the Team Lead')
    await execute(ctx, lead, 'interrupt_agent', { target: 'tool-worker' })
    await vi.waitFor(() => { expect(ctx.agents.get(childId)).toBeUndefined() }, { timeout: 5_000 })
  })

  it('returns actionable no-progress output and renders structured wait cancellation', async () => {
    const inactiveSetup = await setup([textResponse('worker done')])
    const inactiveSpawn = await execute(inactiveSetup.ctx, inactiveSetup.lead, 'spawn_teammate', {
      name: 'inactive-worker', description: 'finish immediately', prompt: 'finish',
    })
    const inactiveId = spawnedChildId(inactiveSpawn)
    await waitNoAgent(inactiveSetup.ctx, inactiveId)
    const noProgress = await execute(inactiveSetup.ctx, inactiveSetup.lead, 'wait_agent', { timeout_ms: 3_600_000 })
    expect(noProgress.isError).toBe(false)
    expect(JSON.parse(text(noProgress))).toEqual({
      timedOut: false,
      noProgress: {
        reason: 'no-active-peer',
        message: 'No other Team member is running or provisioning. wait_agent cannot make progress or wake inactive teammates. Re-list with list_agents and team_task_list, then use send_message to wake each required inactive teammate before waiting again.',
      },
    })
    for (const timeout_ms of [9_999, 3_600_001, Number.MAX_SAFE_INTEGER + 1]) {
      const invalid = await execute(inactiveSetup.ctx, inactiveSetup.lead, 'wait_agent', { timeout_ms })
      expect(invalid.isError).toBe(true)
      expect(text(invalid)).toContain('timeoutMs must be an integer from 10000 through 3600000')
    }

    const activeSetup = await setup(['hang'])
    const activeSpawn = await execute(activeSetup.ctx, activeSetup.lead, 'spawn_teammate', {
      name: 'active-worker', description: 'stay active', prompt: 'wait',
    })
    const activeId = spawnedChildId(activeSpawn)
    await waitRunning(activeSetup.ctx, activeId)
    const controller = new AbortController()
    const waiting = execute(activeSetup.ctx, activeSetup.lead, 'wait_agent', { timeout_ms: 10_000 }, controller.signal)
    await new Promise(resolve => setTimeout(resolve, 0))
    controller.abort({ kind: 'user' })
    const aborted = await waiting
    expect(aborted.isError).toBe(true)
    expect(text(aborted)).toBe("Error: wait_agent aborted: { kind: 'user' }")
    await execute(activeSetup.ctx, activeSetup.lead, 'interrupt_agent', { target: 'active-worker' })
    await waitNoAgent(activeSetup.ctx, activeId)
  })

  it('adapts roster, mailbox, wait, and task CAS operations to canonical JSON', async () => {
    const { ctx, lead } = await setup(['hang', textResponse('lead received wakeup')])
    const spawned = await execute(ctx, lead, 'spawn_teammate', {
      name: 'json-worker', description: 'json worker', prompt: 'wait', context: 'fresh',
    })
    const childId = spawnedChildId(spawned)
    const child = await waitRunning(ctx, childId)

    const roster = await execute(ctx, child, 'list_agents', {})
    expect(JSON.parse(text(roster))).toMatchObject([
      { name: 'lead', role: 'lead' },
      { name: 'json-worker', role: 'teammate' },
    ])
    // Every Team result reaches the model as compact JSON: indentation would
    // spend tokens on every roster, task, and receipt without adding meaning.
    expect(text(roster)).toBe(JSON.stringify(JSON.parse(text(roster))))
    const peer = await execute(ctx, child, 'send_message', { target: 'lead', message: 'progress report' })
    expect(peer.isError).toBe(false)
    expect(JSON.parse(text(peer))).toMatchObject({ status: 'accepted' })
    const followup = await execute(ctx, child, 'send_message', { target: 'lead', message: 'review the report' })
    expect(followup.isError).toBe(false)
    expect(JSON.parse(text(followup))).toMatchObject({ status: 'accepted' })
    await lead.whenIdle()

    const created = await execute(ctx, lead, 'team_task_create', {
      subject: 'tool task',
      description: 'created through tool',
      blocked_by: [],
      write_scopes: ['src/team'],
    })
    const task = JSON.parse(text(created)) as { id: string; revision: number }
    const listed = await execute(ctx, child, 'team_task_list', { ready: true, limit: 1 })
    expect(JSON.parse(text(listed))).toMatchObject({ tasks: [{ id: task.id, ready: true }] })
    const read = await execute(ctx, child, 'team_task_get', { task_id: task.id })
    expect(JSON.parse(text(read))).toMatchObject({ id: task.id, revision: 1 })
    const claimed = await execute(ctx, child, 'team_task_update', {
      task_id: task.id,
      expected_revision: task.revision,
      action: 'claim',
    })
    expect(JSON.parse(text(claimed))).toMatchObject({ status: 'in_progress', ownerName: 'json-worker' })
    const stale = await execute(ctx, lead, 'team_task_update', {
      task_id: task.id,
      expected_revision: task.revision,
      action: 'delete',
    })
    expect(stale.isError).toBe(true)
    expect(text(stale)).toContain('stale team task')

    const wait = execute(ctx, lead, 'wait_agent', { timeout_ms: 10_000 })
    const completedCall = new Promise<Awaited<ReturnType<typeof execute>>>((resolve, reject) => {
      setTimeout(() => {
        void execute(ctx, child, 'team_task_update', {
          task_id: task.id,
          expected_revision: 2,
          action: 'complete',
        }).then(resolve, reject)
      }, 0)
    })
    await expect(wait).resolves.toMatchObject({ isError: false })
    expect((await completedCall).isError).toBe(false)

    const childInterrupt = await execute(ctx, child, 'interrupt_agent', { target: 'json-worker' })
    expect(childInterrupt.isError).toBe(true)
    await execute(ctx, lead, 'interrupt_agent', { target: 'json-worker' })
    await vi.waitFor(() => { expect(ctx.agents.get(childId)).toBeUndefined() }, { timeout: 5_000 })
  })

  it('asks the human to review a proposed action and returns approval with the action', async () => {
    const { ctx, lead } = await setup([])
    const ask = vi.spyOn(ctx.userQuestions, 'ask').mockResolvedValue({
      answers: [{ id: 'propose-action', selected: ['Execute'] }],
    })

    const proposed = await execute(ctx, lead, 'propose_action', {
      action_kind: 'patch',
      description: 'Apply worker patch',
      content: 'diff --git a/file b/file',
    })

    expect(proposed.isError).toBe(false)
    expect(ask).toHaveBeenCalledWith({
      agent: lead,
      questions: [{
        id: 'propose-action',
        question: 'Approve patch from worker output?',
        detail: '**patch**: Apply worker patch\n\n```diff\ndiff --git a/file b/file\n```',
        options: [
          { label: 'Execute', description: 'Approve and let the Lead proceed.' },
          { label: 'Reject', description: 'Decline this action.' },
        ],
        intent: { kind: 'plan-review', approve: 'Execute' },
      }],
    })
    expect(JSON.parse(text(proposed))).toEqual({
      approved: true,
      action: { kind: 'patch', description: 'Apply worker patch', diff: 'diff --git a/file b/file' },
    })
  })

  it('returns false when the human rejects a proposed action', async () => {
    const { ctx, lead } = await setup([])
    vi.spyOn(ctx.userQuestions, 'ask').mockResolvedValue({
      answers: [{ id: 'propose-action', selected: ['Reject'] }],
    })

    const proposed = await execute(ctx, lead, 'propose_action', {
      action_kind: 'command',
      description: 'Run verification',
      content: 'pnpm run typecheck',
    })

    expect(proposed.isError).toBe(false)
    expect(JSON.parse(text(proposed))).toEqual({
      approved: false,
      action: { kind: 'command', description: 'Run verification', command: 'pnpm run typecheck' },
    })
  })

  it('rejects proposed actions from non-Lead callers', async () => {
    const { ctx, lead } = await setup(['hang'])
    const ask = vi.spyOn(ctx.userQuestions, 'ask').mockResolvedValue({
      answers: [{ id: 'propose-action', selected: ['Execute'] }],
    })
    const spawned = await execute(ctx, lead, 'spawn_teammate', {
      name: 'proposal-worker', description: 'proposal worker', prompt: 'wait',
    })
    const childId = spawnedChildId(spawned)
    const child = await waitRunning(ctx, childId)

    const proposed = await execute(ctx, child, 'propose_action', {
      action_kind: 'followup',
      description: 'Continue work',
      content: 'finish the task',
    })

    expect(proposed.isError).toBe(true)
    if (!proposed.isError) throw new Error('expected propose_action to reject non-Lead caller')
    expect(proposed.error.info).toMatchObject({ name: 'TeamError', code: 'TEAM_LEAD_REQUIRED' })
    expect(ask).not.toHaveBeenCalled()
    await execute(ctx, lead, 'interrupt_agent', { target: 'proposal-worker' })
    await waitNoAgent(ctx, childId)
  })

  it('passes authorized child model selections to fresh teammates', async () => {
    const { ctx, lead } = await setup(['hang'])
    ctx.llm.registerAdapter(['alpha'], new MockAdapter([textResponse('routed done')], {
      efforts: [{ id: ReasoningEffortId('medium'), name: 'Medium' }],
      defaultEffort: ReasoningEffortId('medium'),
    }))
    const startContinuable = vi.spyOn(ctx.subagents, 'startContinuable')
    lead.session.append('subagent/model-selection-policy', { allowedModels: ALLOWED_MODELS })

    const properties = await spawnSchemaProperties(ctx, lead)
    expect(properties['provider']).toBeDefined()
    expect(properties['model']).toBeDefined()
    expect(properties['reasoning_effort']).toBeDefined()

    const spawned = await execute(ctx, lead, 'spawn_teammate', {
      name: 'routed-worker',
      description: 'routed worker',
      prompt: 'stay active',
      provider: 'alpha',
      model: 'fast-model',
      reasoning_effort: 'medium',
    })
    expect(spawned.isError).toBe(false)
    const [startSpec] = startContinuable.mock.calls[0] ?? []
    expect(startSpec?.request.agentOptions).toEqual({
      provider: 'alpha',
      model: 'fast-model',
      reasoningEffort: 'medium',
    })
  })

  it('rejects fork model selections and unauthorized fresh routes', async () => {
    const { ctx, lead } = await setup(['hang'])
    ctx.llm.registerAdapter(['alpha'], new MockAdapter(['hang']))
    lead.session.append('subagent/model-selection-policy', { allowedModels: ALLOWED_MODELS })

    const fork = await execute(ctx, lead, 'spawn_teammate', {
      name: 'fork-routed',
      description: 'fork routed',
      prompt: 'stay active',
      context: 'fork',
      provider: 'alpha',
      model: 'fast-model',
    })
    expect(fork.isError).toBe(true)
    expect(text(fork)).toContain('agentOptions are not allowed for fork teammates')

    const unauthorized = await execute(ctx, lead, 'spawn_teammate', {
      name: 'blocked-route',
      description: 'blocked route',
      prompt: 'stay active',
      provider: 'alpha',
      model: 'other-model',
    })
    expect(unauthorized.isError).toBe(true)
    expect(text(unauthorized)).toContain('is not allowed for this Session')
  })

  it('adapts optional task filters, mutations, pagination, and default waiting', async () => {
    const { ctx, lead } = await setup(['hang'])
    const spawned = await execute(ctx, lead, 'spawn_teammate', {
      name: 'fork-worker', description: 'fork worker', prompt: 'stay active', context: 'fork',
    })
    const childId = spawnedChildId(spawned)
    await waitRunning(ctx, childId)

    const firstResult = await execute(ctx, lead, 'team_task_create', {
      subject: 'first', description: 'first task',
    })
    const secondResult = await execute(ctx, lead, 'team_task_create', {
      subject: 'second', description: 'second task',
    })
    const first = JSON.parse(text(firstResult)) as { id: string; revision: number }
    const second = JSON.parse(text(secondResult)) as { id: string; revision: number }
    const claimed = await execute(ctx, lead, 'team_task_update', {
      task_id: first.id, expected_revision: first.revision, action: 'claim',
    })
    const claim = JSON.parse(text(claimed)) as { revision: number }

    expect(JSON.parse(text(await execute(ctx, lead, 'team_task_list', {
      status: 'in_progress', owner: 'lead', cursor: 0, limit: 1,
    })))).toMatchObject({ tasks: [{ id: first.id }] })
    expect(JSON.parse(text(await execute(ctx, lead, 'team_task_list', {
      owner: 'unowned', limit: 1,
    })))).toMatchObject({ tasks: [{ id: second.id }] })
    expect(JSON.parse(text(await execute(ctx, lead, 'team_task_list', {
      cursor: 0, limit: 1,
    })))).toMatchObject({ nextCursor: 1 })
    expect(JSON.parse(text(await execute(ctx, lead, 'team_task_list', {
      cursor: 1,
    })))).not.toHaveProperty('nextCursor')
    expect((await execute(ctx, lead, 'team_task_list', { cursor: -1 })).isError).toBe(true)
    expect((await execute(ctx, lead, 'team_task_list', { limit: 101 })).isError).toBe(true)

    const edited = await execute(ctx, lead, 'team_task_update', {
      task_id: first.id,
      expected_revision: claim.revision,
      action: 'edit',
      subject: 'edited',
      description: 'edited description',
      write_scopes: ['src/team'],
    })
    const edit = JSON.parse(text(edited)) as { revision: number }
    const dependencies = await execute(ctx, lead, 'team_task_update', {
      task_id: first.id,
      expected_revision: edit.revision,
      action: 'set_dependencies',
      blocked_by: [second.id],
    })
    expect(dependencies.isError).toBe(false)
    const dependency = JSON.parse(text(dependencies)) as { revision: number }
    expect((await execute(ctx, lead, 'team_task_update', {
      task_id: first.id,
      expected_revision: dependency.revision,
      action: 'reassign',
      owner: 'fork-worker',
    })).isError).toBe(true)

    const wait = execute(ctx, lead, 'wait_agent', {})
    const wake = new Promise<Awaited<ReturnType<typeof execute>>>((resolve, reject) => {
      setTimeout(() => {
        void execute(ctx, lead, 'team_task_create', {
          subject: 'wake', description: 'wake default wait',
        }).then(resolve, reject)
      }, 0)
    })
    expect((await wait).isError).toBe(false)
    expect((await wake).isError).toBe(false)

    await execute(ctx, lead, 'interrupt_agent', { target: 'fork-worker' })
    await vi.waitFor(() => { expect(ctx.agents.get(childId)).toBeUndefined() }, { timeout: 5_000 })
  })

  it('removes and reinstalls every scoped registration across plugin HMR without stopping the child', async () => {
    const { ctx, lead, fiber } = await setup(['hang'])
    const spawned = await execute(ctx, lead, 'spawn_teammate', {
      name: 'hmr-worker', description: 'hmr worker', prompt: 'wait',
    })
    const childId = spawnedChildId(spawned)
    const child = await waitRunning(ctx, childId)

    await fiber.dispose()
    expect((await assembly(ctx, lead)).tools.map(schema => schema.name).some(name => TOOL_NAMES.includes(name))).toBe(false)
    expect((await assembly(ctx, child)).tools.map(schema => schema.name).some(name => TOOL_NAMES.includes(name))).toBe(false)
    expect(ctx.agents.get(childId)).toBe(child)

    const replacement = await ctx.plugin(toolTeam)
    expect((await assembly(ctx, lead)).tools.map(schema => schema.name).filter(name => TOOL_NAMES.includes(name)).sort())
      .toEqual(TOOL_NAMES)
    expect((await assembly(ctx, child)).tools.map(schema => schema.name).filter(name => TOOL_NAMES.includes(name)).sort())
      .toEqual(TOOL_NAMES)
    await execute(ctx, lead, 'interrupt_agent', { target: 'hmr-worker' })
    await vi.waitFor(() => { expect(ctx.agents.get(childId)).toBeUndefined() }, { timeout: 5_000 })
    await replacement.dispose()
  })

  it('shadows legacy global control names only inside Team member scopes', async () => {
    const { ctx, lead, fiber } = await setup([], true)
    const teamSchema = (await assembly(ctx, lead)).tools.find(schema => schema.name === 'send_message')
    expect(JSON.stringify(teamSchema)).toContain('target')
    expect(JSON.stringify(teamSchema)).not.toContain('subagent_id')

    await fiber.dispose()
    const legacySchema = (await assembly(ctx, lead)).tools.find(schema => schema.name === 'send_message')
    expect(JSON.stringify(legacySchema)).toContain('agent_id')
  })

  it.each([1, 10])('rolls back foreign mounts when registration %i unloads the tool owner', async (cancelAt) => {
    const { ctx, lead, fiber } = await setup([])
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await fiber.dispose()
    const owner = await ctx.plugin(Object.assign(function toolOwner() {}, { inject: toolTeam.inject }))
    let unloading: Promise<void> | undefined
    let mounted = 0
    const stop = ctx.on('tools/change', () => {
      const count = ctx.tools.schemas(lead).filter(schema => TOOL_NAMES.includes(schema.name)).length
      if (unloading !== undefined || count < cancelAt) return
      mounted = count
      unloading = owner.dispose()
    })
    try {
      await expect(toolTeam.apply(owner.ctx)).resolves.toBeUndefined()
      expect(mounted).toBe(cancelAt)
      expect(unloading).toBeDefined()
      await unloading
      const assembled = await assembly(ctx, lead)
      expect(assembled.tools.filter(schema => TOOL_NAMES.includes(schema.name))).toEqual([])
      expect(renderPrompt(assembled)).not.toContain('Your Team role is lead')
      expect(ctx.agents.get(lead.id)).toBe(lead)
    } finally {
      stop()
      await owner.dispose()
    }
  })

  it('rolls back partial scoped installation after a same-scope collision', async () => {
    const { ctx, lead, fiber } = await setup([])
    await fiber.dispose()
    lead.ctx.tools.register(defineContentToolFixture({
      name: 'spawn_teammate',
      description: 'intentional collision',
      parameters: {},
      async execute() { return [{ type: 'text', text: 'collision' }] },
    }))

    await expect(ctx.plugin(toolTeam)).rejects.toThrow(/already registered/u)
    const assembled = await assembly(ctx, lead)
    expect(assembled.tools.filter(schema => TOOL_NAMES.includes(schema.name)).map(schema => schema.name))
      .toEqual(['spawn_teammate'])
    expect(renderPrompt(assembled)).not.toContain('Your Team role is lead')
  })

  it('resolves direct-apply defaults without Loader schema normalization', async () => {
    const { ctx, lead, fiber } = await setup([textResponse('ordinary child')])
    await fiber.dispose()
    await toolTeam.apply(ctx, {})
    expect((await assembly(ctx, lead)).tools.map(schema => schema.name).filter(name => TOOL_NAMES.includes(name)).sort())
      .toEqual(TOOL_NAMES)
    const ordinary = await ctx.subagents.startContinuable({
      provider: 'spawn',
      label: 'ordinary child',
      request: { prompt: [{ type: 'text', text: 'finish' }], parent: lead },
      signal: SIGNAL,
    })
    await vi.waitFor(() => { expect(ctx.agents.get(ordinary.childId)).toBeUndefined() }, { timeout: 5_000 })
  })

  it('reinstalls Team scope before a cold-resumed teammate request', async () => {
    const { ctx, lead } = await setup([textResponse('first'), 'hang'])
    const spawned = await execute(ctx, lead, 'spawn_teammate', {
      name: 'cold-worker', description: 'cold worker', prompt: 'finish once',
    })
    const childId = spawnedChildId(spawned)
    await vi.waitFor(() => { expect(ctx.agents.get(childId)).toBeUndefined() }, { timeout: 5_000 })

    await ctx.agentTeams.sendMessage(lead, {
      target: 'cold-worker',
      content: [{ type: 'text', text: 'resume with Team scope' }],
      signal: SIGNAL,
    })
    const resumed = await waitRunning(ctx, childId)
    expect((await assembly(ctx, resumed)).tools.map(schema => schema.name)
      .filter(name => TOOL_NAMES.includes(name)).sort()).toEqual(TOOL_NAMES)
    expect(renderPrompt(await assembly(ctx, resumed))).toContain('Your Team role is teammate; your Team name is cold-worker')
    await execute(ctx, lead, 'interrupt_agent', { target: 'cold-worker' })
    await vi.waitFor(() => { expect(ctx.agents.get(childId)).toBeUndefined() }, { timeout: 5_000 })
  })

  it('fails safely without a calling Agent and has the function-plugin export shape', async () => {
    const { ctx } = await setup([])
    const result = await execute(ctx, undefined, 'list_agents', {})
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('unknown tool "list_agents"')
    expect('default' in toolTeam).toBe(false)
    expect(toolTeam.name).toBe('tool-agent-team')
    expect(toolTeam.inject).toEqual(['agents', 'agentTeams', 'tools', 'systemPrompt', 'sessionProjections', 'userQuestions'])
  })

  it('uses configured fresh and fork provider names', async () => {
    const { ctx, lead, fiber } = await setup([textResponse('custom')])
    await fiber.dispose()
    await ctx.plugin(SubagentSpawn, { providerName: 'team-fresh' })
    await ctx.plugin(toolTeam, { freshProvider: 'team-fresh', forkProvider: 'fork' })
    const result = await execute(ctx, lead, 'spawn_teammate', {
      name: 'custom-provider', description: 'custom provider', prompt: 'go',
    })
    expect(result.isError).toBe(false)
    const childId = spawnedChildId(result)
    await vi.waitFor(() => { expect(ctx.agents.get(childId)).toBeUndefined() }, { timeout: 5_000 })
    expect(ctx.agentTeams.listMembers(lead)[1]).toMatchObject({ provider: 'team-fresh' })
  })

  it('enforces requirePolicyApproval and agent-teams/scoped-tools-policy allowlists', async () => {
    const { ctx, fiber } = await setup([])
    await fiber.dispose()
    await ctx.plugin(toolTeam, { requirePolicyApproval: true })

    // Without a policy listener approving, fail closed: zero team tools or team policy prompt.
    const unapproved = await ctx.agentLoop.create(SessionId('unapproved-agent'), { provider: 'mock', model: 'mock' })
    const unapprovedAssembly = await assembly(ctx, unapproved)
    expect(unapprovedAssembly.tools.map(schema => schema.name).filter(name => TOOL_NAMES.includes(name))).toEqual([])
    expect(renderPrompt(unapprovedAssembly)).not.toContain('Agent Teams is available in this session')

    // Policy listener can explicitly deny or approve a restricted subset.
    const disposePolicy = ctx.on('agent-teams/scoped-tools-policy', (agent) => {
      if (agent.session.id === SessionId('denied-agent')) return { enabled: false }
      if (agent.session.id === SessionId('restricted-lead')) {
        return { enabled: true, allowedTools: new Set(['send_message', 'list_agents', 'team_task_list']) }
      }
      return undefined
    })
    onTestFinished(() => { disposePolicy() })

    const denied = await ctx.agentLoop.create(SessionId('denied-agent'), { provider: 'mock', model: 'mock' })
    expect((await assembly(ctx, denied)).tools.map(schema => schema.name).filter(name => TOOL_NAMES.includes(name))).toEqual([])

    const restricted = await ctx.agentLoop.create(SessionId('restricted-lead'), { provider: 'mock', model: 'mock' })
    const restrictedAssembly = await assembly(ctx, restricted)
    expect(restrictedAssembly.tools.map(schema => schema.name).filter(name => TOOL_NAMES.includes(name)).sort())
      .toEqual(['list_agents', 'send_message', 'team_task_list'])
    expect(renderPrompt(restrictedAssembly)).toContain('Your Team role is lead')
  })

  it('excludes ordinary multi-step foreground subagents from Team scope while preserving ordinary user forks as independent leads', async () => {
    const { ctx, lead } = await setup([
      toolCallResponse('call-sub-1', 'echo_step', { value: 'step-one-ok' }),
      textResponse('step-two-finished'),
    ])
    ctx.tools.register(defineContentToolFixture({
      name: 'echo_step',
      description: 'Echoes one test value',
      parameters: { value: { type: 'string' } },
      async execute(input) {
        return [{ type: 'text', text: String((input as { value?: string }).value ?? '') }]
      },
    }))

    // 1. Real multi-step ordinary foreground subagent (origin: 'subagent', NOT in Team roster)
    // must NOT receive Team tools/policy at agent/created and must complete Step 1 + Step 2 without TEAM_NOT_MEMBER.
    const run = await ctx.subagents.start('spawn', {
      parent: lead,
      label: 'ordinary-worker',
      prompt: [{ type: 'text', text: 'Call echo_step then summarize' }],
      signal: SIGNAL,
    })
    const result = await run.result
    expect(result.stopReason).toBe('completed')
    expect(result.output).toEqual([{ type: 'text', text: 'step-two-finished' }])
    await run.dispose()

    // 2. Delegation-depth child (even without origin) is also excluded from Team membership.
    const depthHandle = await ctx.agentLoop.createAgent(ctx, {
      sessionId: SessionId('delegation-depth-only-child'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { parentSession: lead.id, delegationDepth: 1 },
    })
    onTestFinished(async () => { await depthHandle.dispose() })
    expect(ctx.agentTeams.tryMembership(depthHandle.agent)).toBeUndefined()
    expect((await assembly(ctx, depthHandle.agent)).tools.map(schema => schema.name).filter(name => TOOL_NAMES.includes(name)))
      .toEqual([])

    // 3. Ordinary user fork (parentSession set, isSeeded: true, origin/delegationDepth unset) remains a valid Team lead.
    const forkHandle = await ctx.agentLoop.createAgent(ctx, {
      sessionId: SessionId('ordinary-user-fork'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { parentSession: lead.id, isSeeded: true },
      seed: [{ type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } }],
      inheritedEventCount: SessionLogOffset(1),
    })
    onTestFinished(async () => { await forkHandle.dispose() })
    expect(ctx.agentTeams.tryMembership(forkHandle.agent)).toMatchObject({ role: 'lead', name: 'lead' })
    expect((await assembly(ctx, forkHandle.agent)).tools.map(schema => schema.name).filter(name => TOOL_NAMES.includes(name)).sort())
      .toEqual(TOOL_NAMES)
  })
})

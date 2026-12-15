/** Scoped model-facing tools for the opt-in Agent Teams runtime. */

import { FiberState, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AgentOptions } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { standingLeadPrompt, TeamError, TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team'
import type { ProposedAction, TeamMemberView } from '@deepseek-ai/dsh-experimental-agent-team'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { InferValue, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { AskUserQuestionRequest } from '@deepseek-ai/dsh-user-questions'
import {
  assertAllowedModelSelection,
  hasDelegationModelRequest,
  requestedAgentOptions,
  subagentModelSelectionPolicy,
  subagentModelSelectionProjectionDefinition,
} from '@deepseek-ai/dsh-tool-subagent'
import type { DelegationModelRequest } from '@deepseek-ai/dsh-tool-subagent'

/** Cordis plugin name. */
export const name = 'tool-agent-team'
/** Services required by the Team tool plugin. */
export const inject = ['agents', 'agentTeams', 'tools', 'systemPrompt', 'sessionProjections', 'userQuestions']

/** Scoped Team tool admission decision for one newly created Agent. */
export interface TeamScopedToolsPolicy {
  /** Whether Team policy prompt and Team tools are installed in this Agent scope. */
  readonly enabled: boolean
  /** Optional explicit allowlist restricting which Team tools are registered in this Agent scope. */
  readonly allowedTools?: ReadonlySet<string> | undefined
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Decide whether and which scoped Team tools may be installed on one Agent.
     * @mode bail
     * @param agent - Newly created Agent candidate.
     */
    'agent-teams/scoped-tools-policy'(agent: Agent): TeamScopedToolsPolicy | undefined
  }
}

/** Tool routing configuration. */
export interface Config {
  /** Continuable-subagent provider used for fresh teammates. */
  readonly freshProvider?: string
  /** Continuable-subagent provider used for completed-prefix fork teammates. */
  readonly forkProvider?: string
  /**
   * When true, scoped Team tools and policy prompts are installed only when an
   * `'agent-teams/scoped-tools-policy'` listener explicitly approves the Agent.
   */
  readonly requirePolicyApproval?: boolean
}

/** Loader schema for the opt-in Team tool plugin. */
export const Config: z<Config> = z.object({
  freshProvider: z.string().default('spawn'),
  forkProvider: z.string().default('fork'),
  requirePolicyApproval: z.boolean().default(false),
})

/** Model-facing collaboration guidance shared by Lead and teammates. */
const POLICY = `Agent Teams is available in this session, but create teammates only when the user explicitly asks to use Agent Teams or teammates.

The Team Lead and all teammates share the same working directory and filesystem. Edits are immediately visible to every member. Split write work into disjoint scopes, record expected write scopes on shared tasks, and use task dependencies when work must be ordered. Write-scope overlap is advisory, not a lock.

Prefer read/edit/write for file changes. If a file operation returns FS_STALE_VERSION, read the current file, rebase your intended change onto the new content, and retry. Bash, formatters, code generators, and scripts are not fully protected by the filesystem version guard; coordinate them explicitly and have the Lead review the final diff and run tests.

send_message steers a running target at its nearest step boundary, starts an idle target, and cold-resumes an inactive teammate. A delivered peer item starts with its stable message id and sender name. A successful send is already durable even when its result says queued; do not resend it. Shared-task workflow is list, get, claim with the current revision, perform the work, then complete. Task readiness never starts an owner. Before wait_agent, use list_agents and make sure another required member is running or provisioning; use send_message first when the required member is inactive. wait_agent observes only changes after that call starts, never wakes a member, and returns noProgress immediately when no other member can produce a change. Re-list after wakeup or timeout. The Lead must wait for required teammates before giving the final answer.

回复和思考过程一律用中文，除非用户本轮明确改用其他语言。不要向用户追问每个工种的文件路径；材料由用户贴进本会话。禁止编造成效数字。`

const ACTIVE_WAIT_STATUSES: ReadonlySet<TeamMemberView['status']> = new Set(['running', 'provisioning'])
const NO_ACTIVE_PEER_MESSAGE = 'No other Team member is running or provisioning. wait_agent cannot make progress or wake inactive teammates. Re-list with list_agents and team_task_list, then use send_message to wake each required inactive teammate before waiting again.'

/**
 * One roster row, matching `TeamMemberView`. The Lead pseudo-row omits the
 * teammate-only provisioning fields, so only identity, role, status, and
 * diagnostics are required.
 */
const ROUTE_INFO_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    provider: { type: 'string', required: true },
    model: { type: 'string', required: true },
    reasoningEffort: { type: 'string' },
    source: { type: 'string' },
  },
} as const

const EXECUTION_ERROR_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    code: { type: 'string' },
    status: { type: 'integer' },
    message: { type: 'string', required: true },
  },
} as const

const MEMBER_EXECUTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    phase: {
      type: 'string',
      required: true,
      enum: ['unprovisioned', 'provisioning', 'idle', 'queued', 'received', 'running', 'completed', 'failed'],
    },
    turn: { type: 'integer' },
    messageId: { type: 'string' },
    error: EXECUTION_ERROR_SCHEMA,
  },
} as const

const MEMBER_VIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    name: { type: 'string', required: true },
    role: { type: 'string', required: true, enum: ['lead', 'teammate'] },
    status: { type: 'string', required: true, enum: ['running', 'idle', 'inactive', 'provisioning', 'failed'] },
    description: { type: 'string' },
    provider: { type: 'string' },
    context: { type: 'string', enum: ['fresh', 'fork'] },
    model: { type: 'string' },
    nextRoute: ROUTE_INFO_SCHEMA,
    lastActualRoute: ROUTE_INFO_SCHEMA,
    execution: MEMBER_EXECUTION_SCHEMA,
    diagnostics: { type: 'array', required: true, items: { type: 'string' } },
    result: {
      type: 'object',
      additionalProperties: false,
      properties: {
        outcome: { type: 'string', required: true, enum: ['completed', 'failed'] },
        summary: { type: 'string' },
        code: { type: 'string' },
        status: { type: 'integer' },
      },
    },
  },
} as const

/** One shared task, matching the public `TeamTaskView`. */
const TASK_VIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    revision: { type: 'integer', required: true },
    subject: { type: 'string', required: true },
    description: { type: 'string', required: true },
    status: { type: 'string', required: true, enum: ['pending', 'in_progress', 'completed', 'deleted'] },
    ownerName: { type: 'string' },
    blockedBy: { type: 'array', required: true, items: { type: 'string' } },
    writeScopes: { type: 'array', required: true, items: { type: 'string' } },
    ready: { type: 'boolean', required: true },
    writeScopeWarnings: { type: 'array', required: true, items: { type: 'string' } },
  },
} as const

const SPAWN_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    member: { ...MEMBER_VIEW_SCHEMA, required: true },
  },
} as const

const MEMBER_LIST_VALUE_SCHEMA = { type: 'array', items: MEMBER_VIEW_SCHEMA } as const

const SEND_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    messageId: { type: 'string', required: true },
    status: { type: 'string', required: true, enum: ['accepted', 'queued'] },
    roundId: { type: 'string' },
    slotId: { type: 'string' },
    attemptId: { type: 'string' },
  },
} as const

/** `noProgress` is present only on the model-only shortcut that skips the wait. */
const WAIT_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    timedOut: { type: 'boolean', required: true },
    noProgress: {
      type: 'object',
      additionalProperties: false,
      properties: {
        reason: { type: 'string', required: true, const: 'no-active-peer' },
        message: { type: 'string', required: true },
      },
    },
  },
} as const

const INTERRUPT_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    previousStatus: { type: 'string', required: true, enum: ['running', 'idle', 'inactive'] },
  },
} as const

const PROPOSE_ACTION_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    approved: { type: 'boolean', required: true },
    action: {
      type: 'object',
      required: true,
      additionalProperties: false,
      properties: {
        kind: { type: 'string', required: true, enum: ['patch', 'command', 'followup'] },
        description: { type: 'string', required: true },
        diff: { type: 'string' },
        command: { type: 'string' },
        prompt: { type: 'string' },
      },
    },
  },
} as const

const TASK_LIST_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    tasks: { type: 'array', required: true, items: TASK_VIEW_SCHEMA },
    nextCursor: { type: 'integer' },
  },
} as const

/**
 * Declare one canonical output schema with compact model-facing JSON. Every
 * Team result is a fixed record, so the declared schema is what makes the
 * compiler check `execute` against the value the model is promised.
 * @param schema - canonical value schema for one tool.
 * @returns the `output` declaration accepted by {@link defineTool}.
 */
function jsonOutput<const S extends ValueSchemaSpec>(schema: S): {
  schema: S
  render: (args: unknown, value: InferValue<S>) => [{ type: 'text'; text: string }]
} {
  return {
    schema,
    render: (_args: unknown, value: InferValue<S>) => [{ type: 'text', text: JSON.stringify(value) }],
  }
}

/** Recover the exact caller guaranteed by Agent-scoped tool discovery. */
function callingAgent(agent: Agent | undefined, toolName: string): Agent {
  /* v8 ignore next 2 -- Team tools are registered only in an exact Agent scope, so discovery supplies this carrier. */
  if (agent === undefined) throw new Error(`${toolName} requires a calling Agent`)
  return agent
}

function buildProposedAction(args: {
  action_kind: 'patch' | 'command' | 'followup'
  description: string
  content: string
}): ProposedAction {
  switch (args.action_kind) {
    case 'patch': return { kind: 'patch', description: args.description, diff: args.content }
    case 'command': return { kind: 'command', description: args.description, command: args.content }
    case 'followup': return { kind: 'followup', description: args.description, prompt: args.content }
  }
}

function buildApprovalRequest(action: ProposedAction, agent: Agent): AskUserQuestionRequest {
  return {
    questions: [{
      id: 'propose-action',
      question: `Approve ${action.kind} from worker output?`,
      detail: formatActionForReview(action),
      options: [
        { label: 'Execute', description: 'Approve and let the Lead proceed.' },
        { label: 'Reject', description: 'Decline this action.' },
      ],
      intent: { kind: 'plan-review', approve: 'Execute' },
    }],
    agent,
  }
}

function formatActionForReview(action: ProposedAction): string {
  const header = `**${action.kind}**: ${action.description}\n\n`
  switch (action.kind) {
    case 'patch': return `${header}\`\`\`diff\n${action.diff}\n\`\`\``
    case 'command': return `${header}\`\`\`bash\n${action.command}\n\`\`\``
    case 'followup': return `${header}${action.prompt}`
  }
}

/** Register the admitted Team tool set in one exact Agent scope. */
function install(
  agent: Agent, scoped: Context, teamCtx: Context, config: Required<Config>,
  policyReader: Parameters<typeof subagentModelSelectionPolicy>[0],
  allowedTools?: ReadonlySet<string>,
): () => void {
  const disposers: Array<() => unknown> = []
  const interrupted = new Error('Team tool owner unloaded during scoped installation')
  const register = (disposer: () => unknown): void => {
    disposers.push(disposer)
    // Foreign registrations may synchronously unload this plugin before their
    // disposer is returned; retain that disposer before rolling the mount back.
    if (teamCtx.fiber.uid === null || teamCtx.fiber.state === FiberState.UNLOADING) throw interrupted
  }
  const allow = (toolName: string): boolean => allowedTools === undefined || allowedTools.has(toolName)
  try {
    register(scoped.systemPrompt.section({
      name: `team:policy:${agent.id}`,
      order: scoped.systemPrompt.getSectionOrder('TEAM_POLICY'),
      text: () => {
        const membership = teamCtx.agentTeams.membership(agent)
        const standing = teamCtx.agentTeams.standingSquadFor(agent)
        const standingBlock = standing === undefined ? '' : `\n\n${standingLeadPrompt(standing)}`
        return `${POLICY}${standingBlock}\n\nYour Team role is ${membership.role}; your Team name is ${membership.name}; Team id is ${membership.id}.`
      },
    }))

    if (allow('spawn_teammate')) register(scoped.tools.register(defineTool({
      name: 'spawn_teammate',
      description: 'Create one named, durable teammate. Only the Team Lead may call this tool.',
      parameters: {
        name: { type: 'string', required: true, description: 'Unique lower-kebab-case teammate name.' },
        description: { type: 'string', required: true, description: 'Short description of the delegated responsibility.' },
        prompt: { type: 'string', required: true, description: 'Complete initial task for the teammate.' },
        context: {
          type: 'string',
          enum: ['fresh', 'fork'],
          description: 'fresh starts without Lead history; fork inherits completed Lead turns. Defaults to fresh.',
        },
        provider: {
          type: 'string',
          description: 'Child LLM provider id. Must be supplied together with model. Requires the Lead Session to have a model-selection policy.',
        },
        model: {
          type: 'string',
          description: 'Child LLM model id. Must be supplied together with provider. Requires the Lead Session to have a model-selection policy.',
        },
        reasoning_effort: {
          type: 'string',
          description: 'Child reasoning effort override. Requires the Lead Session to have a model-selection policy.',
        },
      },
      output: jsonOutput(SPAWN_VALUE_SCHEMA),
      async execute(args, exec) {
        const agent = callingAgent(exec.agent, 'spawn_teammate')
        const context = args.context ?? 'fresh'
        const modelRequest: DelegationModelRequest = {
          ...args.provider === undefined ? {} : { provider: args.provider },
          ...args.model === undefined ? {} : { model: args.model },
          ...args.reasoning_effort === undefined ? {} : { reasoning_effort: ReasoningEffortId(args.reasoning_effort) },
        }
        if (context === 'fork' && hasDelegationModelRequest(modelRequest)) {
          throw new TeamError(
            'agentOptions are not allowed for fork teammates; fork inherits the Lead provider and model for KV-cache prefix reuse',
            'TEAM_FORK_NO_ROUTE_OVERRIDE',
          )
        }
        const policy = subagentModelSelectionPolicy(policyReader, agent.session)
        const enabled = policy !== undefined
        const agentOptions: AgentOptions | undefined = requestedAgentOptions(agent.options, undefined, modelRequest, enabled)
        assertAllowedModelSelection(
          policy !== undefined ? { routes: policy } : undefined,
          agent.options,
          agentOptions,
          modelRequest,
        )
        return await teamCtx.agentTeams.spawnTeammate(agent, {
          name: args.name,
          description: args.description,
          prompt: [
            { type: 'text', text: `<system-reminder>
You are teammate "${args.name.trim()}".
Your Team Lead is named "lead".
Use list_agents({}) to find your teammates and their names.
To message your Team Lead, use send_message({ target: "lead", message: "..." }).
To message another teammate, use send_message({ target: "<teammate name>", message: "..." }).
</system-reminder>

` },
            { type: 'text', text: args.prompt },
          ],
          context,
          provider: context === 'fork' ? config.forkProvider : config.freshProvider,
          signal: exec.signal,
          ...agentOptions !== undefined ? { agentOptions } : {},
        })
      },
    })))

    if (allow('send_message')) register(scoped.tools.register(defineTool({
      name: 'send_message',
      description: 'Send one durable message to another Team member. A running target receives it at the nearest step boundary; an idle target starts a turn; an inactive teammate cold-resumes.',
      parameters: {
        target: { type: 'string', required: true, description: 'Team member name, or lead.' },
        message: { type: 'string', required: true, description: 'Self-contained message for the target.' },
      },
      output: jsonOutput(SEND_VALUE_SCHEMA),
      async execute(args, exec) {
        const res = await teamCtx.agentTeams.sendMessage(callingAgent(exec.agent, 'send_message'), {
          target: args.target,
          content: [{ type: 'text', text: args.message }],
          signal: exec.signal,
        })
        return {
          status: res.status,
          messageId: res.messageId,
          ...(res.roundId === undefined ? {} : { roundId: res.roundId }),
          ...(res.slotId === undefined ? {} : { slotId: res.slotId }),
          ...(res.attemptId === undefined ? {} : { attemptId: res.attemptId }),
        }
      },
    })))

    if (allow('list_agents')) register(scoped.tools.register(defineTool({
      name: 'list_agents',
      description: 'List the Lead and every durable teammate with current runtime status.',
      parameters: {},
      output: jsonOutput(MEMBER_LIST_VALUE_SCHEMA),
      async execute(_args, exec) {
        const caller = callingAgent(exec.agent, 'list_agents')
        await teamCtx.agentTeams.warmColdProjections(caller)
        return teamCtx.agentTeams.listMembers(caller)
      },
    })))

    if (allow('wait_agent')) register(scoped.tools.register(defineTool({
      name: 'wait_agent',
      description: 'Wait for the next teammate status, mailbox, or shared-task change after this call starts. This never wakes inactive members and returns noProgress immediately when no other member is running or provisioning. Re-list after wakeup or timeout instead of polling.',
      parameters: {
        timeout_ms: {
          type: 'integer',
          description: 'Wait duration in milliseconds, from 10000 through 3600000. Defaults to 30000.',
        },
      },
      output: jsonOutput(WAIT_VALUE_SCHEMA),
      async execute(args, exec) {
        const caller = callingAgent(exec.agent, 'wait_agent')
        const timeoutMs = args.timeout_ms ?? 30_000
        // Preserve TeamService's authoritative timeout validation before the
        // model-only no-progress shortcut.
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 10_000 || timeoutMs > 3_600_000) {
          return await teamCtx.agentTeams.waitForChange(caller, timeoutMs, exec.signal)
        }
        // The active-peer read and waiter registration must remain one synchronous
        // span; awaiting between them can lose the only peer-status edge.
        const hasActivePeer = teamCtx.agentTeams.listMembers(caller).some(member =>
          member.id !== caller.id && (
            ACTIVE_WAIT_STATUSES.has(member.status)
            || member.execution?.phase === 'queued'
            || member.execution?.phase === 'received'
          ))
        if (!hasActivePeer) {
          return {
            timedOut: false,
            noProgress: {
              reason: 'no-active-peer' as const,
              message: NO_ACTIVE_PEER_MESSAGE,
            },
          }
        }
        return await teamCtx.agentTeams.waitForChange(caller, timeoutMs, exec.signal)
      },
    })))

    if (allow('interrupt_agent')) register(scoped.tools.register(defineTool({
      name: 'interrupt_agent',
      description: 'Interrupt one teammate\'s current turn while preserving its pending inbox. Team Lead only.',
      parameters: {
        target: { type: 'string', required: true, description: 'Teammate name.' },
      },
      output: jsonOutput(INTERRUPT_VALUE_SCHEMA),
      async execute(args, exec) {
        return Promise.resolve(teamCtx.agentTeams.interrupt(
          callingAgent(exec.agent, 'interrupt_agent'),
          args.target,
        ))
      },
    })))

    if (allow('propose_action')) register(scoped.tools.register(defineTool({
      name: 'propose_action',
      description: 'Propose worker output for human approval before execution. Team Lead only. Use when a teammate produced a patch, command, or follow-up task that should be reviewed before applying.',
      parameters: {
        action_kind: {
          type: 'string', required: true,
          enum: ['patch', 'command', 'followup'],
          description: 'Type of action: patch (a diff to apply), command (a shell command to run), or followup (a follow-up task prompt).',
        },
        description: { type: 'string', required: true, description: 'What this action does and why it should be approved.' },
        content: { type: 'string', required: true, description: 'The patch diff, shell command, or follow-up prompt content.' },
      },
      output: jsonOutput(PROPOSE_ACTION_VALUE_SCHEMA),
      async execute(args, exec) {
        const agent = callingAgent(exec.agent, 'propose_action')
        const membership = teamCtx.agentTeams.membership(agent)
        if (membership.role !== 'lead') {
          throw new TeamError('only the Team Lead can propose actions for review', 'TEAM_LEAD_REQUIRED')
        }
        const action = buildProposedAction(args)
        const answer = await teamCtx.userQuestions.ask(buildApprovalRequest(action, agent))
        const approved = (answer.answers[0]?.selected ?? []).includes('Execute')
        return { approved, action }
      },
    })))

    if (allow('team_task_create')) register(scoped.tools.register(defineTool({
      name: 'team_task_create',
      description: 'Create one unowned pending task on the shared Team task board.',
      parameters: {
        subject: { type: 'string', required: true, description: 'Concise task title.' },
        description: { type: 'string', required: true, description: 'Complete task details and acceptance criteria.' },
        blocked_by: { type: 'array', items: { type: 'string' }, description: 'Task ids that must complete first.' },
        write_scopes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Advisory workspace-relative file or directory prefixes this task expects to modify.',
        },
      },
      output: jsonOutput(TASK_VIEW_SCHEMA),
      async execute(args, exec) {
        return await teamCtx.agentTeams.createTask(callingAgent(exec.agent, 'team_task_create'), {
          subject: args.subject,
          description: args.description,
          ...args.blocked_by === undefined ? {} : { blockedBy: args.blocked_by.map(TeamTaskId) },
          ...args.write_scopes === undefined ? {} : { writeScopes: args.write_scopes },
        })
      },
    })))

    if (allow('team_task_list')) register(scoped.tools.register(defineTool({
      name: 'team_task_list',
      description: 'List shared tasks, including readiness, owner, revision, blockers, and write-scope warnings.',
      parameters: {
        status: {
          type: 'string',
          enum: ['pending', 'in_progress', 'completed'],
          description: 'Optional exact status filter.',
        },
        owner: { type: 'string', description: 'Optional member-name filter; use unowned for tasks without an owner.' },
        ready: { type: 'boolean', description: 'Optional readiness filter.' },
        cursor: { type: 'integer', description: 'Zero-based result offset. Defaults to 0.' },
        limit: { type: 'integer', description: 'Number of rows, 1 through 100. Defaults to 50.' },
      },
      output: jsonOutput(TASK_LIST_VALUE_SCHEMA),
      execute(args, exec) {
        const status = args.status
        const filtered = teamCtx.agentTeams.listTasks(callingAgent(exec.agent, 'team_task_list')).filter(task =>
          (status === undefined || task.status === status)
          && (args.owner === undefined || (args.owner === 'unowned' ? task.ownerName === undefined : task.ownerName === args.owner))
          && (args.ready === undefined || task.ready === args.ready))
        const cursor = args.cursor ?? 0
        const limit = args.limit ?? 50
        if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error('cursor must be a non-negative safe integer')
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('limit must be an integer from 1 through 100')
        return Promise.resolve({
          tasks: filtered.slice(cursor, cursor + limit),
          ...(cursor + limit < filtered.length ? { nextCursor: cursor + limit } : {}),
        })
      },
    })))

    if (allow('team_task_get')) register(scoped.tools.register(defineTool({
      name: 'team_task_get',
      description: 'Read the complete latest value of one shared task before changing or executing it.',
      parameters: {
        task_id: { type: 'string', required: true, description: 'Shared task id.' },
      },
      output: jsonOutput(TASK_VIEW_SCHEMA),
      async execute(args, exec) {
        return Promise.resolve(teamCtx.agentTeams.getTask(
          callingAgent(exec.agent, 'team_task_get'),
          TeamTaskId(args.task_id),
        ))
      },
    })))

    if (allow('team_task_update')) register(scoped.tools.register(defineTool({
      name: 'team_task_update',
      description: 'Compare-and-set a shared task action using the latest revision from team_task_get or team_task_list.',
      parameters: {
        task_id: { type: 'string', required: true, description: 'Shared task id.' },
        expected_revision: { type: 'integer', required: true, description: 'Current task revision used as the CAS precondition.' },
        action: {
          type: 'string',
          required: true,
          enum: ['claim', 'release', 'edit', 'set_dependencies', 'complete', 'reopen', 'reassign', 'delete'],
          description: 'Task transition to apply.',
        },
        subject: { type: 'string', description: 'Replacement title for edit.' },
        description: { type: 'string', description: 'Replacement details for edit.' },
        blocked_by: { type: 'array', items: { type: 'string' }, description: 'Complete blocker list for set_dependencies.' },
        write_scopes: { type: 'array', items: { type: 'string' }, description: 'Replacement advisory write scopes for edit.' },
        owner: { type: 'string', description: 'Member name for Lead-only reassign; omit to unassign.' },
      },
      output: jsonOutput(TASK_VIEW_SCHEMA),
      async execute(args, exec) {
        return await teamCtx.agentTeams.updateTask(callingAgent(exec.agent, 'team_task_update'), {
          taskId: TeamTaskId(args.task_id),
          expectedRevision: args.expected_revision,
          action: args.action,
          ...args.subject === undefined ? {} : { subject: args.subject },
          ...args.description === undefined ? {} : { description: args.description },
          ...args.blocked_by === undefined ? {} : { blockedBy: args.blocked_by.map(TeamTaskId) },
          ...args.write_scopes === undefined ? {} : { writeScopes: args.write_scopes },
          ...args.owner === undefined ? {} : { owner: args.owner },
        })
      },
    })))
  } catch (error: unknown) {
    for (const dispose of disposers.splice(0).reverse()) void dispose()
    if (error !== interrupted) throw error
  }
  return () => {
    for (const dispose of disposers.splice(0).reverse()) void dispose()
  }
}

/**
 * Install Team tools in live and subsequently published Team member scopes.
 * Disposed or unloading owners publish no tools; reentrant unload rolls back foreign mounts.
 * @param ctx - plugin context that owns aggregate cleanup across Agent scopes.
 * @param config - fresh and fork delegation providers.
 * @returns after current Team scopes have been installed or activation was cancelled.
 */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  const resolved: Required<Config> = {
    freshProvider: config.freshProvider ?? 'spawn',
    forkProvider: config.forkProvider ?? 'fork',
    requirePolicyApproval: config.requirePolicyApproval ?? false,
  }
  const policyReader = await ctx.sessionProjections.register(subagentModelSelectionProjectionDefinition)
  if (ctx.fiber.uid === null || ctx.fiber.state === FiberState.UNLOADING) return
  const installed = new Map<Agent['id'], () => void>()
  const installing = new Set<Agent['id']>()
  const canInstall = (): boolean => ctx.fiber.uid !== null && ctx.fiber.state !== FiberState.UNLOADING
  // Agent-owned registrations outlive this plugin unless its cleanup owns them
  // before the first foreign registration can emit a reentrant notification.
  ctx.effect(() => () => {
    const disposers = [...installed.values()]
    installed.clear()
    for (const dispose of disposers) dispose()
  }, 'tool-team.scopedTools()')
  const maybeInstall = (agent: Agent): void => {
    if (!canInstall() || installed.has(agent.id) || installing.has(agent.id)
      || ctx.agentTeams.tryMembership(agent) === undefined) return
    const policy = ctx.bail('agent-teams/scoped-tools-policy', agent)
    if (policy !== undefined) {
      if (!policy.enabled) return
    } else if (resolved.requirePolicyApproval) {
      return
    }
    installing.add(agent.id)
    try {
      const dispose = install(agent, agent.ctx, ctx, resolved, policyReader, policy?.allowedTools)
      if (canInstall()) installed.set(agent.id, dispose)
      else dispose()
    } finally {
      installing.delete(agent.id)
    }
  }
  ctx.on('agent/created', ({ agent }) => { maybeInstall(agent) })
  ctx.on('agent/disposed', ({ agent }) => {
    const dispose = installed.get(agent.id)
    installed.delete(agent.id)
    dispose?.()
  })
  for (const agent of ctx.agents.list()) maybeInstall(agent)
}

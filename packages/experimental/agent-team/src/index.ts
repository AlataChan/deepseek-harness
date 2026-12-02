/** Agent Teams service façade over roster, mailbox, task, and runtime lifecycle owners. */

import { readFile } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve as resolvePath } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-fs'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-session-persistence'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { TeamActivity } from './activity.ts'
import { TeamAttribution } from './attribution.ts'
import { errorMessage, TeamError } from './error.ts'
import { TeamJournal } from './journal.ts'
import { TeamRuntimeLifecycle } from './lifecycle.ts'
import { TeamMailbox } from './mailbox.ts'
import {
  formatProviderFailureSummary,
  memberExecutionProjectionDefinition,
  sanitizeProviderFailure,
  type MemberExecutionState,
} from './member-execution.ts'
import { readPersistedSession } from './persisted.ts'
import { teamProjectionDefinition, type TeamProjectionState } from './projection.ts'
import { TeamRoster } from './roster.ts'
import type { TeamMembership } from './roster.ts'
import { TeamTaskBoard } from './task-board.ts'
import { projectTaskView } from './task-view.ts'
import { teamInteractions } from './interactions.ts'
import { TeamId, TeamTaskId } from './types.ts'
import type {
  Config,
  CreateTeamTaskRequest,
  EnsureInstitutionSquadRequest,
  EnsureInstitutionSquadResult,
  InstitutionSquadId,
  InstitutionSquadRosterMember,
  InstitutionSquadView,
  OpenInstitutionSquadRequest,
  OpenInstitutionSquadResult,
  ReadHtmlPreviewRequest,
  ReadHtmlPreviewResult,
  SendTeamMessageRequest,
  SendTeamMessageResult,
  SpawnTeammateRequest,
  SpawnTeammateResult,
  StartInstitutionTaskRequest,
  TeamMemberView,
  TeamProfileAppearance,
  TeamRouteInfo,
  TeamTaskMutationResult,
  TeamTaskView,
  TeamView,
  TeamWaitResult,
  UpdateInstitutionSeatRequest,
  UpdateTeamTaskRequest,
} from './types.ts'
import {
  applySeatUpdate,
  canonicalWorkspacePath,
  InstitutionCatalog,
  INSTITUTION_SQUADS,
  projectInstitutionSquad,
  requireInstitutionSeat,
  requireInstitutionSquad,
  resolveInstitutionCatalogPath,
  resolveTaskSeatBindings,
  standingSeatPrompt,
  type InstitutionGovernanceProvider,
  type InstitutionSeatBinding,
  type InstitutionSquadDefinition,
  type InstitutionCatalogFile,
  type ProjectInstitutionSquadContext,
} from './institution.ts'

export type * from './types.ts'
export type { TeamMembership } from './roster.ts'
export { TeamId, TeamMessageId, TeamTaskId } from './types.ts'
export { TeamError } from './error.ts'
export { memberExecutionProjectionDefinition, type MemberExecutionState } from './member-execution.ts'
export { teamProjectionDefinition, type TeamProjectionState } from './projection.ts'
export {
  canonicalWorkspacePath,
  INSTITUTION_SQUAD_IDS,
  INSTITUTION_SQUADS,
  resolveInstitutionCatalogPath,
  standingLeadPrompt,
  standingSeatPrompt,
  requireInstitutionSquad,
  requireInstitutionSeat,
} from './institution.ts'
export type {
  InstitutionCatalogFile,
  InstitutionGovernanceProvider,
  InstitutionSquadDefinition,
  ProjectInstitutionSquadContext,
} from './institution.ts'
export { formatProviderFailureSummary, sanitizeProviderFailure }
export { readPersistedSession } from './persisted.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    agentTeams: TeamService
  }

  interface Events {
    /**
     * Resolve the optional profile appearance for a Team member shown in the client.
     * @mode bail
     * @param id - member Session identity.
     */
    'agent-teams/profile-appearance'(id: SessionId): TeamProfileAppearance | undefined
  }
}

const DEFAULT_MAX_MEMBERS = 8
const DEFAULT_MAX_TASKS = 256
const DEFAULT_MAX_PENDING_MESSAGES = 64
const DEFAULT_MAX_MESSAGE_BYTES = 65_536
const DEFAULT_DISPOSAL_TIMEOUT_MS = 5_000
/** Upper bound for dock Archify HTML previews (2 MiB). */
const MAX_HTML_PREVIEW_BYTES = 2 * 1024 * 1024

/** Validate one positive safe-integer deployment limit. */
function positiveLimit(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TeamError(`${name} must be a positive safe integer`, 'TEAM_INVALID_CONFIG')
  }
  return value
}

/** Return true when the latest recorded `model/selection` on a session is an explicit user override. */
function hasExplicitModelSelection(session: Session): boolean {
  // oxlint-disable-next-line typescript/no-deprecated -- Scanning attached session suffix for explicit model/selection origin.
  const events = session.snapshotEvents(session.inheritedEventCount)
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type === 'model/selection') {
      return event.data.origin !== 'inherited'
    }
  }
  return false
}

/** Agent Teams service backed by the exact live Lead Session log. */
export class TeamService extends TypertRemoteService {
  static inject = ['agents', 'sessions', 'sessionPersistence', 'sessionProjections', 'subagents']

  static Config: z<Config> = z.object({
    maxMembers: z.number().step(1).min(1).default(DEFAULT_MAX_MEMBERS),
    maxTasks: z.number().step(1).min(1).default(DEFAULT_MAX_TASKS),
    maxPendingMessagesPerMember: z.number().step(1).min(1).default(DEFAULT_MAX_PENDING_MESSAGES),
    maxMessageBytes: z.number().step(1).min(1).default(DEFAULT_MAX_MESSAGE_BYTES),
    disposalTimeoutMs: z.number().step(1).min(1).default(DEFAULT_DISPOSAL_TIMEOUT_MS),
    institutionCatalogPath: z.string().default(''),
    institutionFreshProvider: z.string().default('spawn'),
  })

  /** Validated deployment limits used by every Team operation. */
  private readonly config: Required<Config>
  private readonly institutionCatalog: InstitutionCatalog
  private readonly institutionFreshProvider: string
  private standingLeadBySession = new Map<string, InstitutionSquadId>()
  private readonly taskSquadBySession = new Map<string, InstitutionSquadId>()
  private readonly catalogSeats = new Map<
    InstitutionSquadId,
    Readonly<Record<string, InstitutionSeatBinding>>
  >()
  private readonly taskSeatBindings = new Map<
    string,
    Readonly<Record<string, InstitutionSeatBinding>>
  >()
  private readonly initialCatalogLoad: Promise<void>

  private readonly activity: TeamActivity
  private readonly lifecycle: TeamRuntimeLifecycle
  private readonly attribution: TeamAttribution
  private readonly journal: TeamJournal
  private readonly roster: TeamRoster
  private readonly mailbox: TeamMailbox
  private readonly tasks: TeamTaskBoard
  private teamProjection: ProjectionHandle<TeamProjectionState> | undefined
  private memberExecutionProjection: ProjectionHandle<MemberExecutionState> | undefined
  private readonly runtimeLifecycleEffect: PromiseLike<unknown>
  private governanceProvider: InstitutionGovernanceProvider | undefined

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'agentTeams')
    this.config = {
      maxMembers: positiveLimit('maxMembers', config.maxMembers ?? DEFAULT_MAX_MEMBERS),
      maxTasks: positiveLimit('maxTasks', config.maxTasks ?? DEFAULT_MAX_TASKS),
      maxPendingMessagesPerMember: positiveLimit(
        'maxPendingMessagesPerMember',
        config.maxPendingMessagesPerMember ?? DEFAULT_MAX_PENDING_MESSAGES,
      ),
      maxMessageBytes: positiveLimit('maxMessageBytes', config.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES),
      disposalTimeoutMs: positiveLimit('disposalTimeoutMs', config.disposalTimeoutMs ?? DEFAULT_DISPOSAL_TIMEOUT_MS),
      institutionCatalogPath: config.institutionCatalogPath ?? '',
      institutionFreshProvider: config.institutionFreshProvider ?? 'spawn',
    }
    this.institutionFreshProvider = this.config.institutionFreshProvider
    this.institutionCatalog = new InstitutionCatalog(resolveInstitutionCatalogPath(this.config.institutionCatalogPath))

    this.activity = new TeamActivity()
    this.lifecycle = new TeamRuntimeLifecycle(this.config.disposalTimeoutMs)
    this.journal = new TeamJournal(ctx, (root) => {
      this.activity.notify(TeamId(root.id))
    }, root => this.teamProjection?.stateOf(root.session))
    this.roster = new TeamRoster(ctx, this.journal, this.lifecycle, this.config.maxMembers, {
      readExecution: session => this.memberExecutionProjection?.stateOf(session),
      onColdWarmed: (teamId) => { this.activity.notify(teamId) },
      resolveMember: (sessionId, role, root) => this.resolveRosterMember(sessionId, role, root),
    })
    this.attribution = new TeamAttribution(this.roster)
    this.mailbox = new TeamMailbox(
      ctx,
      this.journal,
      this.roster,
      this.lifecycle,
      this.config.maxPendingMessagesPerMember,
      this.config.maxMessageBytes,
    )
    this.tasks = new TeamTaskBoard(this.journal, this.config.maxTasks)

    ctx.on('session/event', (session, event) => {
      this.mailbox.observeSessionEvent(session, event)
      if (event.type === 'team/message/delivered') {
        this.roster.invalidateCold(event.data.targetId)
      } else if (
        event.type === 'turn/start'
        || event.type === 'turn/end'
        || event.type === 'user/message'
        || event.type === 'request/header'
        || event.type === 'model/selection'
      ) {
        this.roster.invalidateCold(session.id)
      }
      if (event.type === 'model/selection' || event.type === 'request/header') {
        const liveLead = this.ctx.agents.get(session.id)
        if (liveLead !== undefined && this.standingSquadFor(liveLead) !== undefined) {
          this.syncLeadFollowingTeammates(liveLead)
        }
      } else if (event.type === 'turn/end') {
        const liveChild = this.ctx.agents.get(session.id)
        if (liveChild !== undefined) {
          const membership = this.roster.tryMembership(liveChild)
          if (membership?.role === 'teammate') {
            this.syncFollowCoordinatorSeat(membership.root, liveChild, membership.name, true)
          }
        }
      }
    })
    ctx.on('fs/observed', (target, observation, actor, operation) => {
      this.attribution.observe(target, observation, actor, operation)
    })
    ctx.on('fs/error-remedy', (request, next) => {
      const enriched = this.attribution.remedy(request)
      return Promise.resolve(enriched === undefined ? next() : enriched)
    })
    ctx.on('agent/created', ({ agent }) => {
      const membership = this.roster.tryMembership(agent)
      if (membership?.role === 'teammate') {
        this.syncFollowCoordinatorSeat(membership.root, agent, membership.name)
      }
      this.scheduleRecovery(agent)
    })
    ctx.on('agent/status', ({ agent }) => {
      const membership = this.roster.tryMembership(agent)
      if (membership !== undefined) {
        if (membership.role === 'teammate' && agent.status === 'idle') {
          this.syncFollowCoordinatorSeat(membership.root, agent, membership.name)
        }
        this.activity.notify(membership.id)
      }
    })
    this.runtimeLifecycleEffect = ctx.effect(async () => {
      const handle = await ctx.root.sessionProjections.register(teamProjectionDefinition)
      let memberExecutionHandle: ProjectionHandle<MemberExecutionState>
      try {
        memberExecutionHandle = await ctx.root.sessionProjections.register(memberExecutionProjectionDefinition)
      } catch (registerError: unknown) {
        try {
          await handle.dispose()
        } catch (disposeError: unknown) {
          throw new AggregateError(
            [registerError, disposeError],
            'Failed to release team projection after member-execution registration failure',
          )
        }
        throw registerError
      }
      this.teamProjection = handle
      this.memberExecutionProjection = memberExecutionHandle
      return async () => {
        const errors: unknown[] = []
        try {
          await this.disposeRuntime()
        } catch (error: unknown) {
          errors.push(error)
        }
        this.memberExecutionProjection = undefined
        this.teamProjection = undefined
        try {
          await memberExecutionHandle.dispose()
        } catch (error: unknown) {
          errors.push(error)
        }
        try {
          await handle.dispose()
        } catch (error: unknown) {
          errors.push(error)
        }
        if (errors.length === 1) throw errors[0]
        if (errors.length > 1) throw new AggregateError(errors, 'Failed to dispose Agent Teams runtime lifecycle')
      }
    }, 'agentTeams.runtimeLifecycle()')
    for (const agent of ctx.agents.list()) this.scheduleRecovery(agent)
    this.initialCatalogLoad = this.institutionCatalog.read().then(
      (file) => {
        this.rememberStandingLeads(file)
      },
      () => {
        // Absent or invalid catalog: listInstitutionSquads is the loud path.
      },
    )
  }

  /**
   * Await dual root projection registration and initial catalog hydration so cold
   * restarts know standing/task Leads before first resume.
   */
  protected async [Service.init](): Promise<void> {
    await Promise.all([this.runtimeLifecycleEffect, this.initialCatalogLoad])
  }

  /**
   * Return the baked-in squad for a task or historical Lead Agent.
   * @param agent - exact live Agent.
   * @returns the squad, or `undefined` for an ordinary Agent.
   */
  standingSquadFor(agent: Agent): InstitutionSquadDefinition | undefined {
    const id = this.taskSquadBySession.get(agent.session.id) ?? this.standingLeadBySession.get(agent.session.id)
    return id === undefined ? undefined : requireInstitutionSquad(id)
  }

  private rememberStandingLeads(file: Awaited<ReturnType<InstitutionCatalog['read']>>): void {
    this.taskSquadBySession.clear()
    for (const [sessionId, squadId] of Object.entries(file.taskSquads ?? {})) {
      this.taskSquadBySession.set(sessionId, squadId)
    }
    this.taskSeatBindings.clear()
    for (const [sessionId, seats] of Object.entries(file.taskSeats ?? {})) {
      this.taskSeatBindings.set(sessionId, seats)
    }
    this.standingLeadBySession.clear()
    this.catalogSeats.clear()
    for (const squad of INSTITUTION_SQUADS) {
      const lead = file.leads[squad.id]
      if (lead !== undefined) this.standingLeadBySession.set(lead, squad.id)
      const seats = file.seats[squad.id]
      if (seats !== undefined) this.catalogSeats.set(squad.id, seats)
    }
  }

  /**
   * Register the host governance provider used to project adopted teams and authorize workspace-scoped operations.
   * @param provider - governance provider implemented by assistant-registry.
   * @returns disposer unregistering the provider when it is still active.
   */
  registerInstitutionGovernance(provider: InstitutionGovernanceProvider): () => void {
    this.governanceProvider = provider
    return () => {
      if (this.governanceProvider === provider) {
        this.governanceProvider = undefined
      }
    }
  }

  /**
   * Warm execution and descriptor projections once for unloaded teammates of this caller's Team.
   * @param agent - exact live Team member.
   */
  async warmColdProjections(agent: Agent): Promise<void> {
    await this.roster.warmColdProjections(this.roster.membership(agent).root)
  }

  /**
   * Resolve one exact live Agent's Team role.
   * @param agent - exact live Agent used as the authority credential.
   * @returns its root, Team identity, role, and model-facing name.
   */
  membership(agent: Agent): TeamMembership {
    return this.roster.membership(agent)
  }

  /**
   * List the runtime-enriched roster visible to one Team member.
   * @param agent - exact live Team member.
   * @returns Lead and teammate rows in creation order.
   */
  listMembers(agent: Agent): TeamMemberView[] {
    return this.roster.list(this.roster.membership(agent))
  }

  /**
   * Create one named, continuable direct child of the Team Lead.
   * @param caller - exact live Lead Agent.
   * @param request - immutable name, description, prompt, context mode, provider, and cancellation.
   * @returns the active roster row.
   */
  async spawnTeammate(caller: Agent, request: SpawnTeammateRequest): Promise<SpawnTeammateResult> {
    return await this.roster.spawn(caller, request)
  }

  /**
   * Queue one durable peer message, then attempt immediate delivery.
   * @param caller - exact live sending Team member.
   * @param request - target name, content, and pre-queue cancellation.
   * @returns durable message identity and immediate-delivery observation.
   */
  async sendMessage(caller: Agent, request: SendTeamMessageRequest): Promise<SendTeamMessageResult> {
    return await this.mailbox.send(caller, request)
  }

  /**
   * Cancel an unstarted queued message for one slot from this Lead's mailbox.
   * @param caller - exact live Team member.
   * @param roundId - group round identity.
   * @param slotId - slot identity.
   * @returns true if an unstarted queued message was cancelled.
   */
  async cancelQueuedSlot(caller: Agent, roundId: string, slotId: string): Promise<boolean> {
    const membership = this.roster.membership(caller)
    return await this.mailbox.cancelQueuedSlot(membership.root, roundId, slotId)
  }

  /**
   * Create one unowned pending task in the Team Lead log.
   * @param caller - exact live Team member creating the task.
   * @param request - task text, blockers, and advisory write scopes.
   * @returns the revision-one task view.
   */
  async createTask(caller: Agent, request: CreateTeamTaskRequest): Promise<TeamTaskView> {
    return await this.tasks.create(this.roster.membership(caller), request)
  }

  /**
   * Return one task, including a deleted tombstone.
   * @param caller - exact live Team member reading the task.
   * @param id - Team-local task identity.
   * @returns the latest task value and derived readiness diagnostics.
   */
  getTask(caller: Agent, id: TeamTaskId): TeamTaskView {
    return this.tasks.get(this.roster.membership(caller), id)
  }

  /**
   * List current non-deleted tasks in numeric creation order.
   * @param caller - exact live Team member reading the board.
   * @returns detached current task views.
   */
  listTasks(caller: Agent): TeamTaskView[] {
    return this.tasks.list(this.roster.membership(caller))
  }

  /**
   * Compare-and-set one authorized task transition.
   * @param caller - exact live Team member authorizing the mutation.
   * @param request - task identity, expected revision, action, and action fields.
   * @returns the committed next task revision.
   */
  async updateTask(caller: Agent, request: UpdateTeamTaskRequest): Promise<TeamTaskView> {
    return await this.tasks.update(caller, this.roster.membership(caller), request)
  }

  /**
   * Wait for the next Team-domain or member-status change.
   * @param caller - exact live Team member waiting for activity.
   * @param timeoutMs - bounded wait duration from ten seconds through one hour.
   * @param signal - caller cancellation for the wait only.
   * @returns one observed change or a timeout result.
   */
  async waitForChange(caller: Agent, timeoutMs: number, signal: AbortSignal): Promise<TeamWaitResult> {
    const membership = this.roster.membership(caller)
    return await this.activity.wait(membership.id, timeoutMs, signal)
  }

  /**
   * Interrupt one live teammate turn without clearing its pending inbox.
   * @param caller - exact live Lead Agent.
   * @param targetName - durable teammate name.
   * @returns the target status sampled before cancellation.
   */
  interrupt(caller: Agent, targetName: string): { previousStatus: 'running' | 'idle' | 'inactive' } {
    return this.roster.interrupt(caller, targetName)
  }

  /**
   * Resolve a caller without throwing, used by scoped-tool installation and observers.
   * @param agent - candidate exact live Agent.
   * @returns Team membership, or undefined for non-Team subagents and stale identities.
   */
  tryMembership(agent: Agent): TeamMembership | undefined {
    return this.roster.tryMembership(agent)
  }

  /**
   * Read the current roster and non-deleted task board through the generated Remote API.
   * @param agent - exact live Team member used as the authority credential.
   * @returns detached current roster and task views.
   */
  @Remote('view')
  remoteView(agent: Agent): TeamView {
    const root = this.roster.membership(agent).root
    const squad = this.standingSquadFor(root)
    const members = this.listMembers(agent).map((member) => {
      const appearance = this.ctx.bail('agent-teams/profile-appearance', member.id)
      const seat = squad === undefined
        ? undefined
        : member.role === 'lead' ? 'lead' : squad.seats.find(candidate => candidate.name === member.name)?.name
      return {
        ...member,
        ...(appearance === undefined ? {} : { appearance }),
        ...(seat === undefined ? {} : { institutionSeat: seat }),
      }
    })
    const tasks = this.listTasks(agent)
    const state = this.journal.state(root)
    return {
      members,
      tasks,
      interactions: teamInteractions(state, members, tasks),
    }
  }

  /**
   * Create one shared task through the generated Remote API.
   * @param agent - exact live Team member creating the task.
   * @param request - task text, blockers, and advisory write scopes.
   * @returns the revision-one task or a typed Team rejection.
   */
  @Remote('createTask')
  remoteCreateTask(agent: Agent, request: CreateTeamTaskRequest): Promise<TeamTaskMutationResult> {
    return this.taskMutationResult(this.createTask(agent, request))
  }

  /**
   * Apply one task mutation and preserve Team rejections as business results.
   * @param agent - exact live Team member authorizing the mutation.
   * @param request - task identity, expected revision, action, and action fields.
   * @returns the committed task or a typed Team rejection.
   */
  @Remote('updateTask')
  remoteUpdateTask(agent: Agent, request: UpdateTeamTaskRequest): Promise<TeamTaskMutationResult> {
    return this.taskMutationResult(this.updateTask(agent, request))
  }

  /**
   * List the three institution squads and their current Lead bindings.
   * Stale Lead Session ids are dropped from the catalog when persistence no longer has them.
   * @returns detached squad rows in product order.
   */
  @Remote('listInstitutionSquads')
  async remoteListInstitutionSquads(): Promise<InstitutionSquadView[]> {
    return await this.listInstitutionSquads()
  }

  /**
   * List institution squads annotated with workspace authorization for the active project.
   * @param request - optional active workspace identity.
   * @returns detached squad rows with workspace/adoption governance fields.
   */
  @Remote('listInstitutionSquadsForWorkspace')
  async remoteListInstitutionSquadsForWorkspace(
    request: { readonly workspaceId?: string },
  ): Promise<InstitutionSquadView[]> {
    return await this.listInstitutionSquads(request.workspaceId)
  }

  /**
   * Authorize and resolve the Lead Session for opening or dispatching a bound institution squad.
   * Rejects cross-workspace, unverified-workspace, and repair-needed squads.
   * @param request - target squad slug and optional caller workspace identity.
   * @returns authorized Lead Session identity and canonical workspace path.
   */
  @Remote('openInstitutionSquad')
  async remoteOpenInstitutionSquad(request: OpenInstitutionSquadRequest): Promise<OpenInstitutionSquadResult> {
    return await this.openInstitutionSquad(request)
  }

  /**
   * Persist one seat's complete route or `follow_coordinator` mode in the institution catalog
   * and propagate to any active adopted team.
   * @param request - squad, seat name, mode/route, and optional caller workspace identity.
   * @returns the refreshed squad list.
   */
  @Remote('updateInstitutionSeat')
  async remoteUpdateInstitutionSeat(request: UpdateInstitutionSeatRequest): Promise<InstitutionSquadView[]> {
    const squad = requireInstitutionSquad(request.squadId)
    requireInstitutionSeat(squad, request.name)
    const preview = applySeatUpdate(await this.institutionCatalog.read(), request)
    const nextBinding = preview.seats[squad.id]?.[request.name]
    if (
      nextBinding !== undefined
      && nextBinding.mode !== 'follow_coordinator'
      && nextBinding.provider !== undefined
      && nextBinding.model !== undefined
    ) {
      await this.validateConfiguredSeatRoutes(squad, { [request.name]: nextBinding })
    }
    if (this.governanceProvider?.authorizeSeatUpdate !== undefined) {
      await this.governanceProvider.authorizeSeatUpdate(request)
    }
    const updated = await this.institutionCatalog.update(file => applySeatUpdate(file, request))
    this.rememberStandingLeads(updated)
    const standingLeadId = updated.leads[squad.id]
    if (standingLeadId !== undefined) {
      const liveLead = this.ctx.agents.get(SessionId(standingLeadId))
      if (liveLead !== undefined) this.syncLeadFollowingTeammates(liveLead)
    }
    return await this.listInstitutionSquads(request.workspaceId)
  }

  /**
   * Bind or continue the historical Lead and spawn any missing seats.
   * @param agent - exact live Lead Agent for the historical binding.
   * @param request - squad slug and optional seat-route overrides applied before spawn.
   * @returns the bound Session and the current roster.
   */
  @Remote('ensureInstitutionSquad')
  async remoteEnsureInstitutionSquad(agent: Agent, request: EnsureInstitutionSquadRequest): Promise<EnsureInstitutionSquadResult> {
    return await this.ensureInstitutionSquad(agent, request)
  }

  /**
   * Read one `.html` / `.htm` file for the Team dock sandboxed preview.
   * Paths resolve against the Lead session cwd when relative; absolute paths
   * must stay under that cwd when the Lead has one.
   * @param agent - exact live Team member used as the authority credential.
   * @param request - path to the HTML file.
   * @returns absolute path and UTF-8 HTML body.
   */
  @Remote('readHtmlPreview')
  async remoteReadHtmlPreview(agent: Agent, request: ReadHtmlPreviewRequest): Promise<ReadHtmlPreviewResult> {
    const membership = this.roster.membership(agent)
    const raw = request.path.trim()
    if (raw === '') {
      throw new TeamError('HTML preview path is required', 'TEAM_INVALID_TARGET')
    }
    const cwd = membership.root.session.header.cwd
    const absolute = isAbsolute(raw)
      ? resolvePath(raw)
      : cwd === undefined
        ? (() => {
          throw new TeamError('relative HTML preview paths need a Lead session cwd', 'TEAM_INVALID_TARGET')
        })()
        : resolvePath(cwd, raw)
    const ext = extname(absolute).toLowerCase()
    if (ext !== '.html' && ext !== '.htm') {
      throw new TeamError('HTML preview path must end in .html or .htm', 'TEAM_INVALID_TARGET')
    }
    if (cwd !== undefined) {
      const rel = relative(cwd, absolute)
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
        throw new TeamError('HTML preview path must stay under the Lead session cwd', 'TEAM_INVALID_TARGET')
      }
    }
    let html: string
    try {
      html = await readFile(absolute, 'utf8')
    } catch (error: unknown) {
      throw new TeamError(`HTML preview could not be read: ${errorMessage(error)}`, 'TEAM_INVALID_TARGET', { cause: error })
    }
    if (Buffer.byteLength(html, 'utf8') > MAX_HTML_PREVIEW_BYTES) {
      throw new TeamError(`HTML preview exceeds ${MAX_HTML_PREVIEW_BYTES} bytes`, 'TEAM_INVALID_TARGET')
    }
    return { path: absolute, html }
  }

  /** Preserve Team task rejections while allowing unexpected failures to reject the Remote call. */
  private async taskMutationResult(operation: Promise<TeamTaskView>): Promise<TeamTaskMutationResult> {
    try {
      return { ok: true, value: await operation }
    } catch (error) {
      if (!(error instanceof TeamError)) throw error
      return {
        ok: false,
        error: {
          code: error.code === 'TEAM_TASK_STALE_REVISION' ? 'team-task-conflict' : 'team-rejected',
          message: error.message,
        },
      }
    }
  }

  /**
   * List institution squads after dropping Lead bindings whose Sessions are gone.
   * Reads persisted/cold projections without mutating sessions or calling models.
   * @param workspaceId - optional active workspace identifier for host authorization flags.
   * @returns detached squad rows in product order.
   */
  async listInstitutionSquads(workspaceId?: string): Promise<InstitutionSquadView[]> {
    const file = await this.dropMissingLeads()
    this.rememberStandingLeads(file)
    return await Promise.all(INSTITUTION_SQUADS.map(async (squad) => {
      const leadId = file.leads[squad.id]
      const nextRoutes: Record<string, TeamRouteInfo | undefined> = {}
      const actualRoutes: Record<string, TeamRouteInfo | undefined> = {}
      const runtimeRoster: InstitutionSquadRosterMember[] = []
      const nonActiveRuntimeIds = new Set<string>()
      let boundWorkspacePath: string | undefined
      if (leadId !== undefined) {
        const live = this.ctx.agents.get(SessionId(leadId))
        if (live !== undefined) {
          await this.roster.warmColdProjections(live)
          boundWorkspacePath = live.session.header.cwd
          for (const member of this.listMembers(live)) {
            if (member.role === 'lead') {
              runtimeRoster.push({
                id: member.id,
                name: member.name,
                role: 'lead',
                institutionSeat: 'lead',
                ...(member.appearance === undefined ? {} : { appearance: member.appearance }),
              })
              continue
            }
            if (member.nextRoute !== undefined) nextRoutes[member.name] = member.nextRoute
            if (member.lastActualRoute !== undefined) actualRoutes[member.name] = member.lastActualRoute
            if (member.status === 'failed' || member.status === 'provisioning') {
              nonActiveRuntimeIds.add(member.id)
              continue
            }
            const seat = squad.seats.find(candidate => candidate.name === member.name)?.name
            runtimeRoster.push({
              id: member.id,
              name: member.name,
              role: 'teammate',
              ...(seat === undefined ? {} : { institutionSeat: seat }),
              ...(member.appearance === undefined ? {} : { appearance: member.appearance }),
            })
          }
        } else {
          const persistedLead = await this.ctx.sessionPersistence.stat(SessionId(leadId)) !== undefined
            ? await readPersistedSession(this.ctx.sessionPersistence, SessionId(leadId), this.lifecycle.signal)
            : undefined
          if (persistedLead !== undefined) {
            boundWorkspacePath = persistedLead.header.cwd
            runtimeRoster.push({
              id: leadId,
              name: 'lead',
              role: 'lead',
              institutionSeat: 'lead',
            })
            let teamState = teamProjectionDefinition.init(persistedLead.header)
            for (const event of persistedLead.events) {
              teamState = teamProjectionDefinition.apply(teamState, event)
            }
            for (const member of teamState.members) {
              const coldRoutes = await this.roster.readColdRouteSnapshot(member.id)
              if (coldRoutes.nextRoute !== undefined) nextRoutes[member.name] = coldRoutes.nextRoute
              if (coldRoutes.lastActualRoute !== undefined) actualRoutes[member.name] = coldRoutes.lastActualRoute
              if (member.phase !== 'active') {
                nonActiveRuntimeIds.add(member.id)
                continue
              }
              const seat = squad.seats.find(candidate => candidate.name === member.name)?.name
              runtimeRoster.push({
                id: member.id,
                name: member.name,
                role: 'teammate',
                ...(seat === undefined ? {} : { institutionSeat: seat }),
              })
            }
          }
        }
      }
      const gov = await this.governanceProvider?.projectSquad?.(squad.id, workspaceId)
      let activeRoster: InstitutionSquadRosterMember[] | undefined
      if (leadId !== undefined && workspaceId !== undefined && gov?.workspaceAllowed === true) {
        const inactive = new Set(gov.inactiveMemberIds ?? [])
        const retiredNames = new Set(gov.retiredSeatNames ?? [])
        const activeByName = gov.activeInstanceBySeatName
        const resolved: InstitutionSquadRosterMember[] = []
        const seenIds = new Set<string>()
        const seenNames = new Set<string>()
        for (const member of runtimeRoster) {
          if (member.role === 'teammate') {
            if (inactive.has(member.id) || retiredNames.has(member.name)) continue
            if (activeByName !== undefined && Object.hasOwn(activeByName, member.name)) {
              if (activeByName[member.name] !== member.id) continue
            }
          }
          const appearance = this.ctx.bail('agent-teams/profile-appearance', SessionId(member.id))
            ?? member.appearance
            ?? (member.role === 'lead' ? gov.leadAppearance : gov.seatAppearances?.[member.name])
          seenIds.add(member.id)
          if (member.role === 'teammate') seenNames.add(member.name)
          resolved.push({
            ...member,
            ...(appearance === undefined ? {} : { appearance }),
          })
        }
        for (const adopted of gov.activeRoster ?? []) {
          if (adopted.role === 'lead') {
            if (resolved.some(member => member.role === 'lead')) continue
            resolved.unshift(adopted)
            seenIds.add(adopted.id)
            continue
          }
          if (
            inactive.has(adopted.id)
            || nonActiveRuntimeIds.has(adopted.id)
            || seenIds.has(adopted.id)
            || seenNames.has(adopted.name)
          ) continue
          seenIds.add(adopted.id)
          seenNames.add(adopted.name)
          resolved.push(adopted)
        }
        // Always emit the authoritative workspace-scoped roster for an established,
        // authorized squad (even when zero active teammates remain) so Home distinguishes
        // an empty active roster from an unstarted configured preview.
        activeRoster = resolved
      }
      const mergedContext: ProjectInstitutionSquadContext = {
        nextRoutes: { ...nextRoutes, ...gov?.nextRoutes },
        actualRoutes: { ...actualRoutes, ...gov?.actualRoutes },
        ...(gov?.catalogRoutes === undefined ? {} : { catalogRoutes: gov.catalogRoutes }),
        ...(gov?.seatModes === undefined ? {} : { seatModes: gov.seatModes }),
        ...(gov?.adoptedTeamId === undefined ? {} : { adoptedTeamId: gov.adoptedTeamId }),
        ...(gov?.adoptionStatus === undefined ? {} : { adoptionStatus: gov.adoptionStatus }),
        ...(gov?.boundWorkspacePath !== undefined
          ? { boundWorkspacePath: gov.boundWorkspacePath }
          : boundWorkspacePath !== undefined
            ? { boundWorkspacePath }
            : {}),
        ...(gov?.boundWorkspaceTitle === undefined ? {} : { boundWorkspaceTitle: gov.boundWorkspaceTitle }),
        ...(gov?.workspaceAllowed === undefined ? {} : { workspaceAllowed: gov.workspaceAllowed }),
        ...(gov?.repairReasons === undefined ? {} : { repairReasons: gov.repairReasons }),
        ...(activeRoster === undefined ? {} : { activeRoster }),
      }
      return projectInstitutionSquad(squad, file, mergedContext)
    }))
  }

  /**
   * Authorize and return the bound Lead Session for opening or dispatching an institution squad.
   * @param request - target squad slug and optional caller workspace identifier.
   * @returns authorized Lead Session identity and workspace path.
   */
  async openInstitutionSquad(request: OpenInstitutionSquadRequest): Promise<OpenInstitutionSquadResult> {
    const squad = requireInstitutionSquad(request.squadId)
    await this.dropMissingLeads()
    if (request.workspaceId === undefined || request.workspaceId.trim() === '') {
      throw new TeamError('workspaceId is required to open an institution squad', 'TEAM_WORKSPACE_UNVERIFIED')
    }
    if (this.governanceProvider?.authorizeOpen !== undefined) {
      return await this.governanceProvider.authorizeOpen(squad.id, request.workspaceId)
    }
    throw new TeamError('workspace ownership cannot be verified without governance service', 'TEAM_WORKSPACE_UNVERIFIED')
  }

  /**
   * Create a task with a new Lead and roster in the selected workspace or a private temporary directory.
   * @param request - squad and optional registered workspace.
   * @returns the new team session and provisioned roster.
   */
  @Remote('startInstitutionTask')
  async startInstitutionTask(request: StartInstitutionTaskRequest): Promise<EnsureInstitutionSquadResult> {
    const squad = requireInstitutionSquad(request.squadId)
    const governance = this.governanceProvider
    if (governance?.createTaskSession === undefined) {
      throw new TeamError('institution task session creation is unavailable', 'TEAM_WORKSPACE_UNVERIFIED')
    }
    const current = await this.institutionCatalog.read()
    const savedSeats = await governance.taskSeatBindings?.(squad.id)
    const bindings = { ...current.seats[squad.id], ...savedSeats }
    const resolvedBindings = resolveTaskSeatBindings(squad, bindings)
    await this.validateConfiguredSeatRoutes(squad, resolvedBindings)
    const lead = await governance.createTaskSession(request.workspaceId, request.sourceSessionId)
    const updated = await this.institutionCatalog.update(file => ({
      ...file,
      taskSquads: { ...file.taskSquads, [lead.session.id]: squad.id },
      taskSeats: { ...file.taskSeats, [lead.session.id]: resolvedBindings },
    }))
    this.rememberStandingLeads(updated)
    await this.provisionInstitutionSeats(lead, squad, resolvedBindings)
    return { sessionId: lead.session.id, squadId: squad.id, members: this.listMembers(lead) }
  }

  /**
   * Execute an operation inside the serialized institution catalog write chain.
   * @param action - async callback receiving the current catalog file inside the write lock.
   * @returns result of the callback.
   */
  async transactInstitutionCatalog<T>(
    action: (
      current: InstitutionCatalogFile,
    ) => Promise<{ next?: InstitutionCatalogFile; result: T }> | { next?: InstitutionCatalogFile; result: T },
  ): Promise<T> {
    return await this.institutionCatalog.transact(action)
  }

  /**
   * Read the current institution catalog file directly.
   * @returns current catalog content.
   */
  async readInstitutionCatalog(): Promise<InstitutionCatalogFile> {
    return await this.institutionCatalog.read()
  }

  /**
   * Bind the caller as the standing Lead and spawn seats that are not yet on the roster.
   * Refuses rebinding when another live/persisted Lead already owns the squad or the caller owns a different squad,
   * and enforces workspace consistency.
   * @param caller - exact live Lead Agent.
   * @param request - squad slug and optional workspace/seat-route constraints.
   * @returns the bound Session and roster.
   */
  async ensureInstitutionSquad(caller: Agent, request: EnsureInstitutionSquadRequest): Promise<EnsureInstitutionSquadResult> {
    const squad = requireInstitutionSquad(request.squadId)
    const membership = this.membership(caller)
    if (membership.role !== 'lead') {
      throw new TeamError('only the Team Lead can provision institution seats', 'TEAM_LEAD_REQUIRED')
    }
    if (request.workspacePath !== undefined) {
      const callerCwd = caller.session.header.cwd
      if (callerCwd === undefined) {
        throw new TeamError('standing Lead session has no workspace directory to verify', 'TEAM_WORKSPACE_MISMATCH')
      }
      const [expectedPath, actualPath] = await Promise.all([
        canonicalWorkspacePath(request.workspacePath),
        canonicalWorkspacePath(callerCwd),
      ])
      if (expectedPath !== actualPath) {
        throw new TeamError(
          `squad "${squad.id}" belongs to workspace "${actualPath}" and cannot be ensured from "${expectedPath}"`,
          'TEAM_WORKSPACE_MISMATCH',
        )
      }
    }
    if (this.governanceProvider?.authorizeEnsure !== undefined) {
      await this.governanceProvider.authorizeEnsure(caller, squad.id, request.workspaceId, request.workspacePath)
    }
    const existingNames = new Set(
      this.listMembers(caller)
        .filter(member => member.role === 'teammate')
        .map(member => member.name),
    )
    const previewFile = await this.institutionCatalog.read()
    let previewUpdated = previewFile
    if (request.seats !== undefined) {
      for (const seat of request.seats) {
        requireInstitutionSeat(squad, seat.name)
        previewUpdated = applySeatUpdate(previewUpdated, {
          squadId: squad.id,
          name: seat.name,
          ...(seat.mode === undefined ? {} : { mode: seat.mode }),
          ...(seat.provider === undefined ? {} : { provider: seat.provider }),
          ...(seat.model === undefined ? {} : { model: seat.model }),
        })
      }
    }
    await this.validateConfiguredSeatRoutes(squad, previewUpdated.seats[squad.id] ?? {}, existingNames)
    const catalog = await this.institutionCatalog.transact(async (current) => {
      if (current.taskSquads?.[caller.session.id] !== undefined) {
        throw new TeamError('a task session cannot replace the historical Lead', 'TEAM_INSTITUTION_REBIND_FORBIDDEN')
      }
      const existingLead = current.leads[squad.id]
      if (existingLead !== undefined && existingLead !== caller.session.id) {
        const snapshot = await this.ctx.sessionPersistence.stat(SessionId(existingLead))
        if (snapshot !== undefined) {
          throw new TeamError(
            `institution squad "${squad.id}" is already bound to session "${existingLead}" and cannot be rebound to "${caller.session.id}"`,
            'TEAM_INSTITUTION_REBIND_FORBIDDEN',
          )
        }
      }
      for (const other of INSTITUTION_SQUADS) {
        if (other.id === squad.id) continue
        if (current.leads[other.id] === caller.session.id) {
          throw new TeamError(
            `session "${caller.session.id}" is already bound as Lead for institution squad "${other.id}"`,
            'TEAM_INSTITUTION_REBIND_FORBIDDEN',
          )
        }
      }
      let updated = current
      if (request.seats !== undefined) {
        for (const seat of request.seats) {
          requireInstitutionSeat(squad, seat.name)
          updated = applySeatUpdate(updated, {
            squadId: squad.id,
            name: seat.name,
            ...(seat.mode === undefined ? {} : { mode: seat.mode }),
            ...(seat.provider === undefined ? {} : { provider: seat.provider }),
            ...(seat.model === undefined ? {} : { model: seat.model }),
          })
        }
      }
      const next: InstitutionCatalogFile = {
        ...updated,
        leads: { ...updated.leads, [squad.id]: caller.session.id },
      }
      return { next, result: next }
    })
    this.rememberStandingLeads(catalog)
    await this.provisionInstitutionSeats(caller, squad, catalog.seats[squad.id] ?? {})
    return { sessionId: caller.session.id, squadId: squad.id, members: this.listMembers(caller) }
  }

  private async provisionInstitutionSeats(
    caller: Agent,
    squad: InstitutionSquadDefinition,
    bindings: NonNullable<InstitutionCatalogFile['seats'][InstitutionSquadId]>,
  ): Promise<void> {
    const existing = new Set(
      this.listMembers(caller)
        .filter(member => member.role === 'teammate')
        .map(member => member.name),
    )
    const leadSelection = this.resolveLeadSelection(caller)
    for (const seat of squad.seats) {
      if (existing.has(seat.name)) continue
      const binding = bindings[seat.name]
      const followLead =
        binding === undefined
        || binding.mode === 'follow_coordinator'
        || (binding.provider === undefined && binding.model === undefined)
      const agentOptions: AgentOptions | undefined = followLead
        ? leadSelection !== undefined
          ? {
            provider: leadSelection.provider,
            model: leadSelection.model,
            ...(leadSelection.reasoningEffort === undefined
              ? {}
              : { reasoningEffort: leadSelection.reasoningEffort }),
          }
          : undefined
        : binding.provider !== undefined && binding.model !== undefined
          ? {
            provider: binding.provider,
            model: binding.model,
            ...(binding.reasoningEffort === undefined
              ? {}
              : { reasoningEffort: ReasoningEffortId(binding.reasoningEffort) }),
          }
          : undefined
      await this.spawnTeammate(caller, {
        name: seat.name,
        description: `${seat.title}：${seat.duty}`,
        prompt: [{ type: 'text', text: standingSeatPrompt(squad, seat) }],
        context: 'fresh',
        provider: this.institutionFreshProvider,
        ...(agentOptions === undefined ? {} : { agentOptions }),
        signal: this.lifecycle.signal,
      })
    }
  }

  private resolveLeadSelection(lead: Agent): {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: ReasoningEffortId
  } | undefined {
    const current = lead.model.current()
    if (current !== undefined) {
      return {
        provider: current.provider,
        model: current.model,
        ...(current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort }),
      }
    }
    const headerConfig = lead.session.requestHeader()?.config
    if (headerConfig !== undefined) {
      return {
        provider: headerConfig.provider,
        model: headerConfig.model,
        ...(headerConfig.reasoningEffort === undefined ? {} : { reasoningEffort: headerConfig.reasoningEffort }),
      }
    }
    if (lead.options.provider !== undefined && lead.options.model !== undefined) {
      return {
        provider: lead.options.provider,
        model: lead.options.model,
        ...(lead.options.reasoningEffort === undefined ? {} : { reasoningEffort: lead.options.reasoningEffort }),
      }
    }
    return undefined
  }

  private isSeatFollowingCoordinator(root: Agent, seatName: string): boolean {
    const squad = this.standingSquadFor(root)
    if (squad === undefined) return false
    if (this.taskSquadBySession.has(root.session.id)) {
      const taskBindings = this.taskSeatBindings.get(root.session.id)
      // Pre-change task sessions (persisted before per-task `taskSeats`) stay
      // conservative instead of reading the mutable squad template after restart.
      if (taskBindings === undefined) return false
      const binding = taskBindings[seatName]
      if (binding === undefined) return false
      if (binding.mode === 'follow_coordinator') return true
      return binding.mode === undefined && binding.provider === undefined && binding.model === undefined
    }
    const bindings = this.catalogSeats.get(squad.id)
    const binding = bindings?.[seatName]
    if (binding === undefined) return true
    if (binding.mode === 'follow_coordinator') return true
    return binding.provider === undefined && binding.model === undefined
  }

  private syncFollowCoordinatorSeat(
    root: Agent,
    child: Agent,
    seatName: string,
    afterTurnEnd: boolean = false,
  ): void {
    if (!afterTurnEnd && child.status === 'running') return
    if (this.governanceProvider?.resolveMemberRoute?.(child.id, 'teammate', root)?.nextRoute !== undefined) return
    if (!this.isSeatFollowingCoordinator(root, seatName)) return
    if (child.model.origin() === 'explicit') return
    const leadSelection = this.resolveLeadSelection(root)
    if (leadSelection === undefined) return
    child.model.select(leadSelection, 'inherited')
  }

  private syncLeadFollowingTeammates(root: Agent): void {
    if (this.standingSquadFor(root) === undefined) return
    const membership = this.roster.tryMembership(root)
    if (membership?.role !== 'lead') return
    for (const member of this.journal.state(root).members) {
      if (member.phase !== 'active') continue
      const child = this.ctx.agents.get(member.id)
      if (child !== undefined && child.status !== 'running') {
        this.syncFollowCoordinatorSeat(root, child, member.name)
      }
    }
    this.activity.notify(TeamId(root.id))
  }

  private resolveRosterMember(
    sessionId: SessionId,
    role: 'lead' | 'teammate',
    root: Agent,
  ): {
    readonly nextRoute?: TeamRouteInfo
    readonly appearance?: TeamProfileAppearance
  } | undefined {
    const gov = this.governanceProvider?.resolveMemberRoute?.(sessionId, role, root)
    if (gov?.nextRoute !== undefined || role !== 'teammate') return gov
    if (this.standingSquadFor(root) === undefined) return gov
    const member = this.journal.state(root).members.find(candidate => candidate.id === sessionId)
    if (member === undefined || !this.isSeatFollowingCoordinator(root, member.name)) return gov
    const live = this.ctx.agents.get(sessionId)
    if (live?.model.origin() === 'explicit') return gov
    const session = live?.session ?? this.ctx.sessions.get(sessionId)
    if (session !== undefined && hasExplicitModelSelection(session)) return gov
    const leadSel = this.resolveLeadSelection(root)
    if (leadSel === undefined) return gov
    return {
      ...(gov === undefined ? {} : gov),
      nextRoute: {
        provider: leadSel.provider,
        model: leadSel.model,
        ...(leadSel.reasoningEffort === undefined ? {} : { reasoningEffort: String(leadSel.reasoningEffort) }),
        source: 'follow_coordinator',
      },
    }
  }

  private async validateConfiguredSeatRoutes(
    squad: InstitutionSquadDefinition,
    bindings: NonNullable<InstitutionCatalogFile['seats'][InstitutionSquadId]>,
    skipNames?: ReadonlySet<string>,
  ): Promise<void> {
    const llm = this.ctx.get('llm')
    if (llm === undefined) return
    const configurableProviders = new Set(llm.listConfigurableProviders().map(item => item.provider))
    const advertisedCache = new Map<string, readonly { readonly id: string }[]>()
    const failures: string[] = []
    for (const seat of squad.seats) {
      if (skipNames?.has(seat.name)) continue
      const binding = bindings[seat.name]
      if (
        binding === undefined
        || binding.mode === 'follow_coordinator'
        || (binding.provider === undefined && binding.model === undefined)
      ) {
        continue
      }
      if (binding.provider === undefined || binding.model === undefined) {
        failures.push(`${seat.name} (${seat.title}): incomplete route`)
        continue
      }
      const routeText = `${binding.provider}/${binding.model}`
      const callConfig: LlmCallConfig = {
        provider: binding.provider,
        model: binding.model,
        ...(binding.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: ReasoningEffortId(binding.reasoningEffort) }),
      }
      try {
        await llm.resolveCallConfig(callConfig, this.lifecycle.signal)
      } catch (error: unknown) {
        failures.push(`${seat.name} (${seat.title}) [${routeText}]: ${errorMessage(error)}`)
        continue
      }
      try {
        let advertised = advertisedCache.get(binding.provider)
        if (advertised === undefined) {
          advertised = await llm.listModels(binding.provider)
          advertisedCache.set(binding.provider, advertised)
        }
        const requiresCatalogMatch = configurableProviders.has(binding.provider) || advertised.length > 0
        if (requiresCatalogMatch && !advertised.some(candidate => candidate.id === binding.model)) {
          failures.push(`${seat.name} (${seat.title}) [${routeText}]: model is not currently available`)
        }
      } catch (error: unknown) {
        failures.push(`${seat.name} (${seat.title}) [${routeText}]: ${errorMessage(error)}`)
      }
    }
    if (failures.length > 0) {
      throw new TeamError(
        `Unavailable seat route(s) for squad "${squad.id}": ${failures.join('; ')}. Open 编制座位 (Roster seats) to reset affected seats to 跟随协调员 (Follow coordinator) or choose an available model.`,
        'TEAM_ROUTE_UNAVAILABLE',
      )
    }
  }

  /**
   * Spawn missing seats on a Lead that was reserved for one task.
   * This does not write the institution catalog Lead, so the next task can use a fresh Lead.
   * @param caller - exact live Lead Agent for this task.
   * @param request - squad, reserved seat routes, and optional per-seat progress callback.
   * @returns Seat names and the session ids the harness assigned.
   */
  async provisionReservedRoster(
    caller: Agent,
    request: {
      readonly squadId: InstitutionSquadId
      readonly seats: readonly {
        readonly name: string
        readonly provider: string
        readonly model: string
        readonly prompt?: string | undefined
      }[]
      readonly onSeatSpawned?: (seat: { readonly name: string; readonly sessionId: string }) => Promise<void> | void
    },
  ): Promise<readonly { readonly name: string; readonly sessionId: string }[]> {
    const squad = requireInstitutionSquad(request.squadId)
    const membership = this.membership(caller)
    if (membership.role !== 'lead') {
      throw new TeamError('only the Team Lead can provision institution seats', 'TEAM_LEAD_REQUIRED')
    }
    const spawned: { name: string; sessionId: string }[] = []
    for (const seat of request.seats) {
      const definition = requireInstitutionSeat(squad, seat.name)
      const current = this.listMembers(caller).find(member => member.role === 'teammate' && member.name === seat.name)
      if (current) {
        if (current.status === 'failed') {
          throw new TeamError(`seat "${seat.name}" failed during prior provisioning`, 'TEAM_PROVISIONING_CONFLICT')
        }
        const entry = { name: seat.name, sessionId: current.id }
        await request.onSeatSpawned?.(entry)
        spawned.push(entry)
        continue
      }
      const seatPrompt = seat.prompt !== undefined && seat.prompt.trim() !== ''
        ? `${standingSeatPrompt(squad, definition)}\n\nPublished seat instructions:\n${seat.prompt.trim()}`
        : standingSeatPrompt(squad, definition)
      const result = await this.spawnTeammate(caller, {
        name: seat.name,
        description: `${definition.title}：${definition.duty}`,
        prompt: [{ type: 'text', text: seatPrompt }],
        context: 'fresh',
        provider: this.institutionFreshProvider,
        agentOptions: { provider: seat.provider, model: seat.model },
        suppressInitialSettlementNotice: true,
        signal: this.lifecycle.signal,
      })
      const entry = { name: seat.name, sessionId: result.member.id }
      await request.onSeatSpawned?.(entry)
      spawned.push(entry)
    }
    return spawned
  }

  /**
   * Project one task's Team room without loading, resuming, or mutating an unloaded Lead session.
   * Uses the live view when the Lead is active and folds the persisted log in read-only mode otherwise.
   * @param leadSessionId - Reserved Lead session id for one team task.
   * @returns Projected roster, task board, and thin interaction edges, or undefined when the Lead log is absent.
   */
  async readPersistedTeamView(leadSessionId: SessionId): Promise<TeamView | undefined> {
    const live = this.ctx.agents.get(leadSessionId)
    if (live !== undefined) return this.remoteView(live)
    const stat = await this.ctx.sessionPersistence.stat(leadSessionId)
    if (stat === undefined) return undefined
    const persisted = await readPersistedSession(this.ctx.sessionPersistence, leadSessionId, this.lifecycle.signal)
    let state = teamProjectionDefinition.init(persisted.header)
    for (const event of persisted.events) {
      state = teamProjectionDefinition.apply(state, event)
    }
    if (state.failure !== undefined) return undefined
    const members: TeamMemberView[] = [
      { id: leadSessionId, name: 'lead', role: 'lead', status: 'inactive', diagnostics: [] },
      ...state.members.map((member): TeamMemberView => ({
        id: member.id,
        name: member.name,
        role: 'teammate',
        status: member.phase === 'failed' ? 'failed' : member.phase === 'provisioning' ? 'provisioning' : 'inactive',
        description: member.description,
        provider: member.provider,
        context: member.context,
        ...(member.model === undefined ? {} : { model: member.model }),
        diagnostics: member.error === undefined ? [] : [member.error],
      })),
    ]
    const tasks = state.tasks
      .filter(task => task.status !== 'deleted')
      .map(task => projectTaskView(state, task))
    return {
      members,
      tasks,
      interactions: teamInteractions(state, members, tasks),
    }
  }

  /** Drop catalog Lead ids whose persisted Session no longer exists. */
  private async dropMissingLeads(): Promise<Awaited<ReturnType<InstitutionCatalog['read']>>> {
    const file = await this.institutionCatalog.read()
    let nextLeads = { ...file.leads }
    let changed = false
    for (const id of INSTITUTION_SQUADS.map(squad => squad.id)) {
      const leadId = nextLeads[id]
      if (leadId === undefined) continue
      const snapshot = await this.ctx.sessionPersistence.stat(SessionId(leadId))
      if (snapshot === undefined) {
        nextLeads = Object.fromEntries(Object.entries(nextLeads).filter(([key]) => key !== id))
        changed = true
      }
    }
    if (!changed) return file
    return await this.institutionCatalog.update(current => ({
      ...current,
      leads: nextLeads,
    }))
  }

  /** Queue one contained recovery pass after publication has unwound. */
  private scheduleRecovery(agent: Agent): void {
    queueMicrotask(() => {
      if (this.lifecycle.disposed) return
      void this.recoverFor(agent).catch((error: unknown) => {
        if (this.lifecycle.disposed) return
        this.ctx.logger.warn(`Agent Teams recovery for "${agent.id}" failed: ${errorMessage(error)}`)
      })
    })
  }

  /** Reconcile roster provisioning before retrying that member's pending mailbox. */
  private async recoverFor(agent: Agent): Promise<void> {
    await this.roster.recoverFor(agent, this.lifecycle.signal)
    if (this.roster.tryMembership(agent)?.role === 'lead') {
      await this.roster.warmColdProjections(agent)
    }
    await this.mailbox.recoverFor(agent, this.lifecycle.signal)
  }

  /** Stop Team-owned live branches and release every waiter before service disposal completes. */
  private async disposeRuntime(): Promise<void> {
    this.lifecycle.close()
    this.activity.close()
    this.attribution.clear()

    const failures: unknown[] = []
    await this.lifecycle.settle(this.roster.pendingCreations(), failures)
    await this.lifecycle.settle(this.mailbox.pendingDispatches(), failures)
    for (const [root, childIds] of this.roster.liveChildrenByRoot()) {
      try {
        await this.roster.stopTeammates(root, childIds)
      } catch (error: unknown) {
        failures.push(error)
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Agent Teams runtime disposal failed')
  }
}

export default TeamService

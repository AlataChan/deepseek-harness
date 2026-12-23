# Agent Teams

English | [中文](agent-team.zh.md)

Types shared by the experimental implicit-root Team domain, model tools, and host adapters. The [Agent Teams Agent Note](../../.agents/notes/implemented/feature/2026-08-05-agent-teams.md) owns identity, mailbox, task, and shared-checkout decisions; this page records the literal durable forms from [`packages/experimental/agent-team/src/types.ts`](../../packages/experimental/agent-team/src/types.ts).

## Identity and roster

`TeamId` is the root `SessionId` under a distinct [brand](core.md#branded-ids). `TeamTaskId` is Team-local and monotonically allocated as `task-<n>`; `TeamMessageId` is globally random. A teammate's Session id remains its persistent identity, while `name` is an immutable model/UI label.

```ts type-equiv
/** Whole durable value written on every teammate lifecycle change. */
interface TeamMemberSnapshot {
  readonly id: SessionId
  readonly name: string
  readonly description: string
  readonly provider: string
  readonly context: 'fresh' | 'fork'
  readonly phase: TeamMemberPhase
  /** Child LLM model id when known; retained so inactive roster rows do not invent the Lead route. */
  readonly model?: string
  readonly error?: string
}
```

Every member starts in `provisioning` and reaches exactly one terminal roster phase, `active` or `failed`. Runtime `running`/`idle`/`inactive` status is derived separately and never rewrites this record.

Three institution squads are Host catalog rows, not Team events. `InstitutionSquadView` is the list row; `leadSessionId` is the standing Lead. A new topic is a prompt on that Session.

```ts type-equiv
/** One institution squad on the Host catalog. */
interface InstitutionSquadView {
  readonly id: InstitutionSquadId
  /** Chinese display name used as the default Session title. */
  readonly displayName: string
  /** English display name. */
  readonly displayNameEn: string
  /** Standing Lead Session when the squad has been provisioned and the log still exists. */
  readonly leadSessionId?: SessionId
  /** True when {@link leadSessionId} is set and the Session is still persisted. */
  readonly established: boolean
  /** Managed team definition identifier when adopted. */
  readonly adoptedTeamId?: string
  /** Adoption status when an adoption record exists. */
  readonly adoptionStatus?: 'active' | 'repair_needed' | 'superseded'
  /** Canonical workspace directory owning the bound Lead session, if known. */
  readonly boundWorkspacePath?: string
  /** Display title of the owning workspace, if known in workspaceRegistry. */
  readonly boundWorkspaceTitle?: string
  /** Whether the requested workspace is authorized to open/dispatch this squad. */
  readonly workspaceAllowed?: boolean
  /** Repair reasons when adoption or binding requires repair. */
  readonly repairReasons?: readonly string[]
  /** Authoritative workspace-scoped active roster in live/adopted order when established and authorized. */
  readonly activeRoster?: readonly InstitutionSquadRosterMember[]
  readonly seats: readonly InstitutionSeatView[]
}
```

## Durable mailbox

The Lead Session first stores the complete queued message. A target receipt is acknowledged only after its pending inbox item or recorded user message is durable, leaving queued-minus-delivered as the recovery mailbox.

```ts type-equiv
/** One peer message retained until its target Session records it. */
interface TeamMessageSnapshot {
  readonly id: TeamMessageId
  readonly senderId: SessionId
  readonly senderName: string
  readonly targetId: SessionId
  readonly content: ContentBlock[]
  readonly roundId?: string | undefined
  readonly slotId?: string | undefined
  readonly attemptId?: string | undefined
}
```

Every message attempts Steer delivery. A running target receives it at the nearest step boundary, an idle target starts a turn, and an inactive teammate cold-resumes. Scheduling is not stored in the durable record because callers cannot select another mode.

The target Session keeps message identity and sender attribution on both the pending inbox item and the eventual user message. Folding that source across inbox and history is the target-side de-duplication key; the model-visible framing repeats the id and sender.

```ts type-equiv
/** Source retained by the target Session for durable mailbox de-duplication. */
interface TeamMessageSource {
  readonly kind: 'team-message'
  readonly teamId: TeamId
  readonly messageId: TeamMessageId
  readonly senderId: SessionId
  readonly senderName: string
  readonly roundId?: string | undefined
  readonly slotId?: string | undefined
  readonly attemptId?: string | undefined
}
```

## Shared task DAG

Every task event stores a complete snapshot. `revision` is the compare-and-set value and increments by one per mutation. `blockedBy` edges must name non-deleted tasks and keep the graph acyclic. `writeScopes` are normalized advisory path prefixes rather than locks.

```ts type-equiv
/** Whole durable task snapshot; every mutation increments {@link revision}. */
interface TeamTaskSnapshot {
  readonly id: TeamTaskId
  readonly revision: number
  readonly subject: string
  readonly description: string
  readonly status: TeamTaskStatus
  readonly ownerId?: SessionId
  readonly blockedBy: TeamTaskId[]
  readonly writeScopes: string[]
}
```

`pending` is unstarted or released, `in_progress` carries an owner, `completed` satisfies blockers, and `deleted` is a retained tombstone. Views add owner name, readiness, and write-scope overlap warnings without changing the durable snapshot.

## Replay

`foldTeam()` replays one root Session into the roster, task board, and queued-minus-delivered mailbox that every Team operation reads. It selects records by `TeamId`, so events inherited by an ordinary fork retain the ancestor id and never enter the new root's state. Session event `seq` and `time` remain the ordering and timing record; Team snapshots do not duplicate them. Roster and task reads reach callers as views; pending mail stays internal to delivery and recovery. The package [README](../../packages/experimental/agent-team/README.md) owns operation, authorization, recovery, and limit behavior.

Listeners on the `agent-teams/scoped-tools-policy` bail event may return a `TeamScopedToolsPolicy` to control whether and which scoped team tools are mounted on a newly created Agent.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxagentteams--teamservice"></a>

### `ctx.agentTeams` — `TeamService`

Agent Teams service backed by the exact live Lead Session log.

```ts cordis-catalog
/**
 * Return the baked-in squad for a task or historical Lead Agent.
 * @param agent - exact live Agent.
 * @returns the squad, or `undefined` for an ordinary Agent.
 */
standingSquadFor(agent: Agent): InstitutionSquadDefinition | undefined

/**
 * Register the host governance provider used to project adopted teams and authorize workspace-scoped operations.
 * @param provider - governance provider implemented by assistant-registry.
 * @returns disposer unregistering the provider when it is still active.
 */
registerInstitutionGovernance(provider: InstitutionGovernanceProvider): () => void

/**
 * Warm execution and descriptor projections once for unloaded teammates of this caller's Team.
 * @param agent - exact live Team member.
 */
async warmColdProjections(agent: Agent): Promise<void>

/**
 * Resolve one exact live Agent's Team role.
 * @param agent - exact live Agent used as the authority credential.
 * @returns its root, Team identity, role, and model-facing name.
 */
membership(agent: Agent): TeamMembership

/**
 * List the runtime-enriched roster visible to one Team member.
 * @param agent - exact live Team member.
 * @returns Lead and teammate rows in creation order.
 */
listMembers(agent: Agent): TeamMemberView[]

/**
 * Create one named, continuable direct child of the Team Lead.
 * @param caller - exact live Lead Agent.
 * @param request - immutable name, description, prompt, context mode, provider, and cancellation.
 * @returns the active roster row.
 */
async spawnTeammate(caller: Agent, request: SpawnTeammateRequest): Promise<SpawnTeammateResult>

/**
 * Queue one durable peer message, then attempt immediate delivery.
 * @param caller - exact live sending Team member.
 * @param request - target name, content, and pre-queue cancellation.
 * @returns durable message identity and immediate-delivery observation.
 */
async sendMessage(caller: Agent, request: SendTeamMessageRequest): Promise<SendTeamMessageResult>

/**
 * Cancel an unstarted queued message for one slot from this Lead's mailbox.
 * @param caller - exact live Team member.
 * @param roundId - group round identity.
 * @param slotId - slot identity.
 * @returns true if an unstarted queued message was cancelled.
 */
async cancelQueuedSlot(caller: Agent, roundId: string, slotId: string): Promise<boolean>

/**
 * Create one unowned pending task in the Team Lead log.
 * @param caller - exact live Team member creating the task.
 * @param request - task text, blockers, and advisory write scopes.
 * @returns the revision-one task view.
 */
async createTask(caller: Agent, request: CreateTeamTaskRequest): Promise<TeamTaskView>

/**
 * Return one task, including a deleted tombstone.
 * @param caller - exact live Team member reading the task.
 * @param id - Team-local task identity.
 * @returns the latest task value and derived readiness diagnostics.
 */
getTask(caller: Agent, id: TeamTaskId): TeamTaskView

/**
 * List current non-deleted tasks in numeric creation order.
 * @param caller - exact live Team member reading the board.
 * @returns detached current task views.
 */
listTasks(caller: Agent): TeamTaskView[]

/**
 * Compare-and-set one authorized task transition.
 * @param caller - exact live Team member authorizing the mutation.
 * @param request - task identity, expected revision, action, and action fields.
 * @returns the committed next task revision.
 */
async updateTask(caller: Agent, request: UpdateTeamTaskRequest): Promise<TeamTaskView>

/**
 * Wait for the next Team-domain or member-status change.
 * @param caller - exact live Team member waiting for activity.
 * @param timeoutMs - bounded wait duration from ten seconds through one hour.
 * @param signal - caller cancellation for the wait only.
 * @returns one observed change or a timeout result.
 */
async waitForChange(caller: Agent, timeoutMs: number, signal: AbortSignal): Promise<TeamWaitResult>

/**
 * Interrupt one live teammate turn without clearing its pending inbox.
 * @param caller - exact live Lead Agent.
 * @param targetName - durable teammate name.
 * @returns the target status sampled before cancellation.
 */
interrupt(caller: Agent, targetName: string): { previousStatus: 'running' | 'idle' | 'inactive' }

/**
 * Resolve a caller without throwing, used by scoped-tool installation and observers.
 * @param agent - candidate exact live Agent.
 * @returns Team membership, or undefined for non-Team subagents and stale identities.
 */
tryMembership(agent: Agent): TeamMembership | undefined

/**
 * Read the current roster and non-deleted task board through the generated Remote API.
 * @param agent - exact live Team member used as the authority credential.
 * @returns detached current roster and task views.
 */
@Remote('view') remoteView(agent: Agent): TeamView

/**
 * Create one shared task through the generated Remote API.
 * @param agent - exact live Team member creating the task.
 * @param request - task text, blockers, and advisory write scopes.
 * @returns the revision-one task or a typed Team rejection.
 */
@Remote('createTask') remoteCreateTask(agent: Agent, request: CreateTeamTaskRequest): Promise<TeamTaskMutationResult>

/**
 * Apply one task mutation and preserve Team rejections as business results.
 * @param agent - exact live Team member authorizing the mutation.
 * @param request - task identity, expected revision, action, and action fields.
 * @returns the committed task or a typed Team rejection.
 */
@Remote('updateTask') remoteUpdateTask(agent: Agent, request: UpdateTeamTaskRequest): Promise<TeamTaskMutationResult>

/**
 * List the three institution squads and their current Lead bindings.
 * Stale Lead Session ids are dropped from the catalog when persistence no longer has them.
 * @returns detached squad rows in product order.
 */
@Remote('listInstitutionSquads') async remoteListInstitutionSquads(): Promise<InstitutionSquadView[]>

/**
 * List institution squads annotated with workspace authorization for the active project.
 * @param request - optional active workspace identity.
 * @returns detached squad rows with workspace/adoption governance fields.
 */
@Remote('listInstitutionSquadsForWorkspace') async remoteListInstitutionSquadsForWorkspace( request: { readonly workspaceId?: string }, ): Promise<InstitutionSquadView[]>

/**
 * Authorize and resolve the Lead Session for opening or dispatching a bound institution squad.
 * Rejects cross-workspace, unverified-workspace, and repair-needed squads.
 * @param request - target squad slug and optional caller workspace identity.
 * @returns authorized Lead Session identity and canonical workspace path.
 */
@Remote('openInstitutionSquad') async remoteOpenInstitutionSquad(request: OpenInstitutionSquadRequest): Promise<OpenInstitutionSquadResult>

/**
 * Persist one seat's complete route or `follow_coordinator` mode in the institution catalog
 * and propagate to any active adopted team.
 * @param request - squad, seat name, mode/route, and optional caller workspace identity.
 * @returns the refreshed squad list.
 */
@Remote('updateInstitutionSeat') async remoteUpdateInstitutionSeat(request: UpdateInstitutionSeatRequest): Promise<InstitutionSquadView[]>

/**
 * Bind or continue the historical Lead and spawn any missing seats.
 * @param agent - exact live Lead Agent for the historical binding.
 * @param request - squad slug and optional seat-route overrides applied before spawn.
 * @returns the bound Session and the current roster.
 */
@Remote('ensureInstitutionSquad') async remoteEnsureInstitutionSquad(agent: Agent, request: EnsureInstitutionSquadRequest): Promise<EnsureInstitutionSquadResult>

/**
 * Read one `.html` / `.htm` file for the Team dock sandboxed preview.
 * Paths resolve against the Lead session cwd when relative; absolute paths
 * must stay under that cwd when the Lead has one.
 * @param agent - exact live Team member used as the authority credential.
 * @param request - path to the HTML file.
 * @returns absolute path and UTF-8 HTML body.
 */
@Remote('readHtmlPreview') async remoteReadHtmlPreview(agent: Agent, request: ReadHtmlPreviewRequest): Promise<ReadHtmlPreviewResult>

/**
 * List institution squads after dropping Lead bindings whose Sessions are gone.
 * Reads persisted/cold projections without mutating sessions or calling models.
 * @param workspaceId - optional active workspace identifier for host authorization flags.
 * @returns detached squad rows in product order.
 */
async listInstitutionSquads(workspaceId?: string): Promise<InstitutionSquadView[]>

/**
 * Authorize and return the bound Lead Session for opening or dispatching an institution squad.
 * @param request - target squad slug and optional caller workspace identifier.
 * @returns authorized Lead Session identity and workspace path.
 */
async openInstitutionSquad(request: OpenInstitutionSquadRequest): Promise<OpenInstitutionSquadResult>

/**
 * Create a task with a new Lead and roster in the selected workspace or a private temporary directory.
 * @param request - squad and optional registered workspace.
 * @returns the new team session and provisioned roster.
 */
@Remote('startInstitutionTask') async startInstitutionTask(request: StartInstitutionTaskRequest): Promise<EnsureInstitutionSquadResult>

/**
 * Execute an operation inside the serialized institution catalog write chain.
 * @param action - async callback receiving the current catalog file inside the write lock.
 * @returns result of the callback.
 */
async transactInstitutionCatalog<T>( action: ( current: InstitutionCatalogFile, ) => Promise<{ next?: InstitutionCatalogFile; result: T }> | { next?: InstitutionCatalogFile; result: T }, ): Promise<T>

/**
 * Read the current institution catalog file directly.
 * @returns current catalog content.
 */
async readInstitutionCatalog(): Promise<InstitutionCatalogFile>

/**
 * Bind the caller as the standing Lead and spawn seats that are not yet on the roster.
 * Refuses rebinding when another live/persisted Lead already owns the squad or the caller owns a different squad,
 * and enforces workspace consistency.
 * @param caller - exact live Lead Agent.
 * @param request - squad slug and optional workspace/seat-route constraints.
 * @returns the bound Session and roster.
 */
async ensureInstitutionSquad(caller: Agent, request: EnsureInstitutionSquadRequest): Promise<EnsureInstitutionSquadResult>

/**
 * Spawn missing seats on a Lead that was reserved for one task.
 * This does not write the institution catalog Lead, so the next task can use a fresh Lead.
 * @param caller - exact live Lead Agent for this task.
 * @param request - squad, reserved seat routes, and optional per-seat progress callback.
 * @returns Seat names and the session ids the harness assigned.
 */
async provisionReservedRoster( caller: Agent, request: { readonly squadId: InstitutionSquadId readonly seats: readonly { readonly name: string readonly provider: string readonly model: string readonly prompt?: string | undefined }[] readonly onSeatSpawned?: (seat: { readonly name: string; readonly sessionId: string }) => Promise<void> | void }, ): Promise<readonly { readonly name: string; readonly sessionId: string }[]>

/**
 * Project one task's Team room without loading, resuming, or mutating an unloaded Lead session.
 * Uses the live view when the Lead is active and folds the persisted log in read-only mode otherwise.
 * @param leadSessionId - Reserved Lead session id for one team task.
 * @returns Projected roster, task board, and thin interaction edges, or undefined when the Lead log is absent.
 */
async readPersistedTeamView(leadSessionId: SessionId): Promise<TeamView | undefined>
```

Types: [Agent](core.md) · [SessionId](core.md)

Source: [`packages/experimental/agent-team/src/index.ts`](../../packages/experimental/agent-team/src/index.ts)

<a id="ctxassistants--assistantservice"></a>

### `ctx.assistants` — `AssistantService`

Service managing persistent assistant profiles, conversation bindings, scoped model routing, and lifecycle states.

```ts cordis-catalog
/**
 * Whether composer predictions are currently enabled via live volatile getter or boolean.
 * @returns true if enabled.
 */
isComposerPredictionsEnabled(): boolean

/**
 * Whether scheduled employee dispatches are currently suspended via runtime toggle or config.
 * @returns true when scheduled employee dispatches are suspended.
 */
isScheduleDispatchSuspended(): boolean

/**
 * Toggle scheduled employee dispatch suspension without deleting schedules or pending confirmations.
 * @param suspended - true to suppress scheduled dispatches; false to resume normal dispatch.
 * @returns resolved promise after toggling suspension state.
 */
@Remote('setScheduleDispatchSuspended') setScheduleDispatchSuspended(suspended: boolean): Promise<void>

/**
 * Resolve configured explicit local IM profile bindings.
 * @returns explicit Feishu/DingTalk profile bindings when configured.
 */
getLocalImProfileBindings(): Partial<Record<'feishu' | 'dingtalk', AssistantProfileId>>

/**
 * Initializes and opens the persistent catalog if available in the current context.
 * @param options - optional catalog open options.
 * @returns opened catalog or undefined if storageDomain is absent.
 */
async initCatalog(options: AssistantCatalogOptions = {}): Promise<AssistantCatalog | undefined>

/**
 * Attaches an authoritative persistent catalog to the service.
 * @param catalog - persistent catalog instance.
 */
attachCatalog(catalog: AssistantCatalog): void

/**
 * Initializes in-memory state from the attached persistent catalog.
 */
loadFromCatalog(): void

/**
 * Validate a proposed model selection against the served LLM catalog.
 * Rejects immediately if the provider or model is unavailable or incompatible.
 * @param model - model selection to validate.
 * @param signal - optional cancellation signal.
 * @returns resolved call config if valid.
 */
async validateRoute(model: AssistantModelSelection | ModelSelection, signal?: AbortSignal): Promise<LlmCallConfig>

/**
 * Whether the given session is bound to an assistant profile or team seat.
 * @param sessionId - target session identifier.
 * @returns true if the session is bound to an assistant profile or team seat.
 */
isAssistantBound(sessionId: SessionId | string): boolean

/**
 * Whether the given session belongs to a retired team seat.
 * @param sessionId - target session identifier.
 * @returns true if session is bound to a retired seat.
 */
isSessionRetired(sessionId: SessionId | string): boolean

/**
 * Synchronously retrieve an assistant conversation binding by its root session identifier.
 * @param sessionId - root session identifier.
 * @returns conversation binding if found.
 */
getConversationBySessionSync(sessionId: SessionId | string): AssistantConversation | undefined

/**
 * Synchronously look up a seat by session ID across live mappings and catalog history.
 * @param sessionId - session identifier.
 * @returns team seat if found.
 */
getSeatBySessionSync(sessionId: SessionId | string): TeamSeat | undefined

/**
 * Synchronously resolve the team ID associated with a session, if any.
 * @param sessionId - session identifier.
 * @returns team definition ID or undefined.
 */
getTeamIdBySessionSync(sessionId: SessionId | string): TeamDefinitionId | undefined

/**
 * Resolves the effective route for a session according to precedence:
 * explicit conversation override -> seat mode (`fixed` | `follow_coordinator` | `profile`) -> profile default.
 * Never silently falls back across missing/incomplete routes when `fixed` or `follow_coordinator` is active.
 * @param sessionId - session identifier.
 * @returns resolved route snapshot with source revisions, or undefined.
 */
resolveEffectiveRoute(sessionId: SessionId | string): CapturedRoute | undefined

/**
 * Resolve the coordinator's current effective route for `follow_coordinator` seats.
 * Checks conversation/explicit Lead session selection -> live Lead Agent options ->
 * coordinator seat override -> coordinator profile default -> cached persisted Lead route.
 * @param team - standing team definition whose coordinator route is resolved.
 * @returns resolved model route selection, or `undefined` when unavailable.
 */
resolveCoordinatorRoute(team: TeamDefinition): AssistantModelSelection | undefined

/**
 * Synchronize loaded idle `follow_coordinator` seats after a Lead or coordinator route change.
 * @param teamId - team identifier whose following seats should refresh.
 */
syncFollowCoordinatorSeats(teamId: TeamDefinitionId): void

/**
 * Verify before executing a step that an assistant-bound session has a complete, available route
 * matching its resolved/pinned selection. Never permits silent fallback.
 * @param sessionId - target session identifier.
 * @param _step - current step number within the turn.
 * @param modelSelection - selection captured by agent-loop for this step.
 * @param signal - step cancellation signal.
 */
async verifyStepRoute( sessionId: SessionId | string, _step: number, modelSelection: { readonly provider: string; readonly model: string }, signal?: AbortSignal, ): Promise<void>

/**
 * Verify at LLM request time that the resolved call configuration still matches the turn's expected route.
 * @param sessionId - target session identifier.
 * @param resolved - resolved call configuration passed downstream.
 */
verifyRequestRoute(sessionId: SessionId | string, resolved: { readonly provider: string; readonly model: string }): void

/**
 * Stores the captured route snapshot for an in-flight request.
 * @param sessionId - target session identifier.
 * @param captured - immutable captured route snapshot.
 */
captureRouteForRequest(sessionId: SessionId | string, captured: CapturedRoute): void

/**
 * Retrieves the captured route snapshot for an in-flight request.
 * @param sessionId - target session identifier.
 * @returns captured route snapshot if present.
 */
getCapturedRoute(sessionId: SessionId | string): CapturedRoute | undefined

/**
 * Clears the captured route snapshot for a session.
 * @param sessionId - target session identifier.
 */
clearCapturedRoute(sessionId: SessionId | string): void

/**
 * Records user messages entering the step for capability inspection.
 * @param sessionId - target session identifier.
 * @param messages - step user messages to record.
 */
recordStepMessages(sessionId: SessionId | string, messages: readonly UserMessage[]): void

/**
 * Checks whether the current step or session history carries images.
 * @param sessionId - session identifier.
 * @param session - live Session instance.
 * @returns true if any message carries image content.
 */
requestCarriesImages(sessionId: SessionId | string, session: Session): boolean

/**
 * Synchronously retrieve a team definition by identifier.
 * @param id - team definition identifier.
 * @returns team definition if found.
 */
getTeamSync(id: TeamDefinitionId): TeamDefinition | undefined

/**
 * Synchronously retrieve a team seat by identifier.
 * @param id - team seat identifier.
 * @returns team seat if found.
 */
getSeatSync(id: TeamSeatId): TeamSeat | undefined

/**
 * Compute effective capabilities for a session via strict intersection of deployment, conversation,
 * profile, team, and seat policies. Role or duty text can never widen permissions.
 * @param sessionId - target session identifier.
 * @returns effective capabilities policy.
 */
getEffectiveCapabilities(sessionId: SessionId | string): EffectiveCapabilities

/**
 * List the sessions one binding may read: a private conversation reads only itself; a team member
 * reads its team's lead and seat instances.
 * @param sessionId - caller session identifier.
 * @returns permitted sessions, or undefined when the caller has no assistant binding.
 */
allowedSessionsFor(sessionId: SessionId | string): readonly SessionId[] | undefined

/**
 * Authorize one session-history target for a calling session.
 * Providers and tool guards consult this authority; a provider that cannot enforce the restriction
 * must mark the capability unavailable instead of claiming isolation.
 * @param callerSessionId - caller session identifier.
 * @param targetSessionId - referenced session identifier.
 * @returns true when permitted, false when denied, undefined when the caller has no session scope.
 */
authorizeSessionSource(callerSessionId: SessionId | string, targetSessionId: SessionId | string): boolean | undefined

/**
 * Bind a runtime session identifier to a team seat.
 * @param seatId - target seat identifier.
 * @param sessionId - runtime session identifier.
 */
async bindSeatSession(seatId: TeamSeatId, sessionId: SessionId): Promise<void>

/**
 * Set or clear a team seat's model override.
 * @param seatId - team seat identifier.
 * @param model - model selection override.
 * @param revision - optional checkpoint revision.
 * @returns updated team seat if found.
 */
async setSeatModelOverride( seatId: TeamSeatId, model?: AssistantModelSelection | ModelSelection, revision?: number, ): Promise<TeamSeat | undefined>

/**
 * Bind a session to a team seat for seat-level routing.
 * @param sessionId - session identifier.
 * @param seatId - team seat identifier.
 */
bindSessionToSeat(sessionId: SessionId | string, seatId: TeamSeatId): void

/**
 * List all non-archived assistant profiles, or all profiles including archived ones.
 * @param includeArchived - whether to include archived profiles.
 * @returns list of matching assistant profiles.
 */
async listProfiles(includeArchived: boolean = false): Promise<readonly AssistantProfile[]>

/**
 * Retrieve an assistant profile by identifier.
 * @param id - profile identifier.
 * @returns profile if found, otherwise undefined.
 */
async getProfile(id: AssistantProfileId): Promise<AssistantProfile | undefined>

/**
 * Synchronously retrieve an assistant profile by identifier.
 * @param id - profile identifier.
 * @returns profile if found, otherwise undefined.
 */
getProfileSync(id: AssistantProfileId): AssistantProfile | undefined

/**
 * Resolve the profile behind one session's binding: its private conversation first, then its team seat.
 * @param sessionId - session identifier.
 * @returns bound profile if the session belongs to an assistant conversation or a team seat.
 */
getBoundProfileSync(sessionId: SessionId | string): AssistantProfile | undefined

/**
 * Create a new persistent assistant profile.
 * @param options - creation options.
 * @returns the created assistant profile.
 */
async createProfile(options: CreateAssistantProfileOptions): Promise<AssistantProfile>

/**
 * Update an existing assistant profile.
 * @param id - profile identifier.
 * @param options - updated fields.
 * @param expectedRevision - optional expected revision guard.
 * @returns updated assistant profile.
 */
async updateProfile( id: AssistantProfileId, options: UpdateAssistantProfileOptions, expectedRevision?: number, ): Promise<AssistantProfile>

/**
 * Soft-archive an assistant profile.
 * @param id - profile identifier.
 */
async archiveProfile(id: AssistantProfileId): Promise<void>

/**
 * Unarchive an assistant profile.
 * @param id - profile identifier.
 */
async unarchiveProfile(id: AssistantProfileId): Promise<void>

/**
 * Reject execution during lifecycle changes or after irreversible deletion.
 * @param sessionId - Session about to assemble or execute a model request.
 */
assertSessionUsable(sessionId: SessionId): void

/**
 * Unbind only an idle, pristine private Session; historical conversations keep their identity.
 * @param sessionId - live blank Session whose assistant selection is cancelled.
 */
@Remote('clearConversationBinding') async clearConversationBinding(sessionId: SessionId): Promise<void>

/**
 * Permanently remove reusable assistant configuration while retaining historical Session logs.
 * @param id - confirmed profile identifier.
 * @param expectedRevision - revision displayed at confirmation.
 */
@Remote('deleteProfile') async deleteProfile(id: AssistantProfileId, expectedRevision: number): Promise<void>

/**
 * Permanently remove team configuration after all owned work has stopped.
 * @param id - confirmed team identifier.
 * @param expectedRevision - revision displayed at confirmation.
 */
@Remote('deleteTeam') async deleteTeam(id: TeamDefinitionId, expectedRevision: number): Promise<void>

/**
 * List conversations associated with an assistant profile, or all conversations.
 * @param profileId - optional profile identifier filter.
 * @param includeArchived - whether to include archived conversations (defaults to false).
 * @returns list of matching conversation bindings.
 */
async listConversations(profileId?: AssistantProfileId, includeArchived: boolean = false): Promise<readonly AssistantConversation[]>

/**
 * Retrieve an assistant conversation binding by its identifier.
 * @param id - conversation binding identifier.
 * @returns conversation binding if found.
 */
async getConversation(id: AssistantConversationId): Promise<AssistantConversation | undefined>

/**
 * Retrieve an assistant conversation binding by its root session identifier.
 * @param sessionId - root session identifier.
 * @returns conversation binding if found.
 */
async getConversationBySession(sessionId: SessionId): Promise<AssistantConversation | undefined>

/**
 * Create an assistant conversation binding for a root session, or allocate a fresh session.
 * If rootSessionId is omitted, allocates a fresh session through the official SessionController.
 * @param profileId - assistant profile identifier.
 * @param rootSessionIdOrOptions - session identifier or creation options.
 * @param options - optional binding parameters if rootSessionId was passed as second argument.
 * @returns created conversation binding.
 */
async createConversation( profileId: AssistantProfileId, rootSessionIdOrOptions?: SessionId | CreateAssistantConversationOptions, options?: CreateAssistantConversationOptions, ): Promise<AssistantConversation>

/**
 * Start a new topic (allocating a fresh root session) for an assistant profile.
 * @param profileId - assistant profile identifier.
 * @param options - optional creation options.
 * @returns newly created assistant conversation binding.
 */
async startNewTopic(profileId: AssistantProfileId, options: CreateAssistantConversationOptions = {}): Promise<AssistantConversation>

/**
 * Set or update explicit conversation-scoped model override.
 * @param id - conversation identifier.
 * @param model - model selection override.
 * @param checkpoint - optional replay sequence checkpoint.
 * @returns updated conversation binding.
 */
async setConversationModelOverride( id: AssistantConversationId, model?: AssistantModelSelection, checkpoint?: number, ): Promise<AssistantConversation>

/**
 * Atomically clear conversation-scoped model override and advance replay checkpoint.
 * @param id - conversation identifier.
 * @param checkpoint - optional explicit sequence checkpoint.
 * @returns updated conversation binding inheriting from profile/seat.
 */
async clearConversationModelOverride(id: AssistantConversationId, checkpoint?: number): Promise<AssistantConversation>

/**
 * Soft-archive an assistant conversation binding record.
 * @param id - conversation identifier.
 * @returns archived conversation binding.
 */
async archiveConversation(id: AssistantConversationId): Promise<AssistantConversation>

/**
 * Seed conversation model override from durable explicit model/selection events.
 * Inherited sync events are not pins. An omitted origin is explicit. Only events strictly newer than modelCheckpoint are eligible.
 * @param id - conversation identifier.
 * @param persistence - optional session persistence instance (defaults to ctx.sessionPersistence).
 * @param signal - optional cancellation signal.
 * @returns conversation binding with updated override if eligible events were found.
 */
async seedConversationFromPersistence( id: AssistantConversationId, persistence?: SessionPersistence, signal?: AbortSignal, ): Promise<AssistantConversation>

/**
 * List all permitted session identifiers for active conversations of a profile, or all profiles.
 * Excludes archived conversations and conversations whose profile is archived.
 * @param profileId - optional profile identifier filter.
 * @param includeArchived - whether to include archived conversations and profiles.
 * @returns array of permitted SessionId instances.
 */
async listPermittedSessions(profileId?: AssistantProfileId, includeArchived: boolean = false): Promise<readonly SessionId[]>

/**
 * Synchronizes the effective route to SessionController's in-memory selection reference
 * if SessionController is available and the session is active.
 * @param sessionId - target session identifier.
 */
syncAgentSelection(sessionId: SessionId | string): void

/**
 * Clears assembled selection on the agent's installed selection reference
 * to prevent duplicate or false switch notices from the official listener.
 * @param sessionId - target session identifier.
 */
clearAssembledSelection(sessionId: SessionId | string): void

/**
 * Submit a prompt through the assistant submission operation.
 *
 * Ordering and admission invariants (Step S5):
 * 1. Resolves effective route for the session.
 * 2. Validates route against served catalog (throws immediately if unavailable/invalid).
 * 3. Validates modality: if prompt carries images, verifies effective route has 'image' input modality.
 *    Rejects visibly before admission with UNSUPPORTED_CONTENT if not.
 * 4. Synchronizes effective route to agent selection controller.
 * 5. Delegates to official SessionController.prompt.
 *
 * @param request - prompt request.
 * @param signal - optional cancellation signal.
 * @returns acknowledgement from SessionController.
 */
async submitPrompt(request: SessionPromptRequest, signal?: AbortSignal): Promise<SessionPromptValue>

/**
 * List team definitions with optional archived filter.
 * @param includeArchived - whether to include archived teams (defaults to false).
 * @returns list of team definitions.
 */
async listTeams(includeArchived: boolean = false): Promise<readonly TeamDefinition[]>

/**
 * Retrieve a team definition by identifier.
 * @param id - team definition identifier.
 * @returns team definition if found.
 */
async getTeam(id: TeamDefinitionId): Promise<TeamDefinition | undefined>

/**
 * Read the current live team activity without restoring dormant sessions.
 * @param teamId - saved team identifier.
 * @returns current roster, tasks, and interactions, or undefined when dormant.
 */
@Remote('getTeamActivity') async getTeamActivity(teamId: TeamDefinitionId): Promise<AgentTeamView | undefined>

/**
 * Create a new team definition record.
 * @param options - creation options.
 * @returns created team definition.
 */
async createTeam(options: CreateTeamDefinitionOptions): Promise<TeamDefinition>

/**
 * Update an existing team definition record with CAS revision check.
 * @param id - team definition identifier.
 * @param expectedRevision - expected revision for CAS update.
 * @param options - update options.
 * @returns updated team definition.
 */
async updateTeam(id: TeamDefinitionId, expectedRevision: number, options: UpdateTeamDefinitionOptions): Promise<TeamDefinition>

/**
 * Soft-archive a team definition record.
 * @param id - team definition identifier.
 * @returns archived team definition.
 */
async archiveTeam(id: TeamDefinitionId): Promise<TeamDefinition>

/**
 * Create a new team seat record.
 * @param options - creation options.
 * @returns created team seat.
 */
async createSeat(options: CreateTeamSeatOptions): Promise<TeamSeat>

/**
 * Retrieve a team seat by identifier.
 * @param id - team seat identifier.
 * @returns team seat if found.
 */
async getSeat(id: TeamSeatId): Promise<TeamSeat | undefined>

/**
 * Synchronously list all seats belonging to a team.
 * @param teamId - team definition identifier.
 * @returns list of team seats.
 */
listSeatsSync(teamId: TeamDefinitionId): readonly TeamSeat[]

/**
 * List all seats belonging to a team.
 * @param teamId - team definition identifier.
 * @returns list of team seats.
 */
async listSeats(teamId: TeamDefinitionId): Promise<readonly TeamSeat[]>

/**
 * Update an existing team seat.
 * @param id - team seat identifier.
 * @param options - update options.
 * @returns updated team seat.
 */
async updateSeat(id: TeamSeatId, options: UpdateTeamSeatOptions): Promise<TeamSeat>

/**
 * Retire a team seat.
 * Prevents future routing to this seat while preserving history.
 * @param id - team seat identifier.
 * @param options - optional retirement options (e.g. force).
 * @returns retired team seat.
 */
@Remote('seat_retire') async retireSeat(id: TeamSeatId, options?: RetireSeatOptions): Promise<TeamSeat>

/**
 * Replace a failed runtime instance on a seat with a fresh instance name.
 * Reserves the new name permanently before any spawn, requires a real runtime spawn through the team's
 * live lead, applies the seat's effective route at spawn, and preserves the failed instance's history.
 * A denied or failed spawn propagates; it is never replaced by an unrelated root session.
 * @param seatId - target seat identifier.
 * @param newInstanceName - fresh instance name.
 * @returns updated team seat.
 */
@Remote('seat_replace_instance') async replaceSeatInstance(seatId: TeamSeatId, newInstanceName: SessionId | string): Promise<TeamSeat>

/**
 * Retrieve capacity accounting for a team, separating live occupancy from history.
 * @param teamId - team definition identifier.
 * @param maxCapacity - optional team capacity ceiling (defaults to 10).
 * @returns capacity accounting metrics.
 */
@Remote('team_capacity') async getCapacityAccounting(teamId: TeamDefinitionId, maxCapacity?: number): Promise<TeamCapacityAccounting>

/**
 * Create an editable independent team definition and seats copied from a template.
 * @param templateId - template identifier ('blank', 'document', 'case', 'comms').
 * @param options - creation options.
 * @returns created team and seats.
 */
async createTeamFromTemplate( templateId: TeamTemplateOrigin, options: { coordinatorProfileId: AssistantProfileId name?: string avatar?: string description?: string sharedWorkspaceId?: string }, ): Promise<{ team: TeamDefinition; seats: readonly TeamSeat[] }>

/**
 * Provision a team and all its non-retired seats into live runtime sessions.
 * Coordinator binds to the lead session; teammates are spawned as fresh instances.
 * Legacy empty rosters receive their coordinator seat only when explicitly provisioned.
 *
 * The operation is committed to the provisioning ledger before any session allocation, checkpoints
 * the coordinator and every seat allocation, and resumes by operation identity after a crash. A
 * changed seat set starts a new operation; a divergent payload for the same identity is a conflict.
 * @param teamId - team definition identifier.
 * @param options - optional signal or context.
 * @returns provisioned team and seat instance sessions.
 */
async provisionTeam( teamId: TeamDefinitionId, options?: { signal?: AbortSignal }, ): Promise<{ team: TeamDefinition coordinatorSessionId: SessionId seatInstances: Record<string, SessionId> }>

/**
 * Dispatch a user prompt to a team's coordinator following coordinator-first dispatch.
 * Blocks un-adopted/partial teams, repair-needed teams, and cross-workspace dispatch attempts.
 * @param teamId - team definition identifier.
 * @param request - prompt request.
 * @param signal - optional cancellation signal.
 * @param workspaceOptions - optional caller workspace verification fields.
 * @returns prompt execution result.
 */
async dispatchCoordinator( teamId: TeamDefinitionId, request: SessionPromptRequest, signal?: AbortSignal, workspaceOptions?: { readonly workspaceId?: string | undefined; readonly workspacePath?: string | undefined }, ): Promise<SessionPromptValue>

/**
 * List all non-archived assistant profiles through the generated Remote API.
 * @param includeArchived - whether to include archived profiles.
 * @returns list of assistant profiles.
 */
@Remote('listProfiles') async remoteListProfiles(includeArchived?: boolean): Promise<readonly AssistantProfile[]>

/**
 * Retrieve an assistant profile by identifier through the generated Remote API.
 * @param id - profile identifier.
 * @returns assistant profile if found.
 */
@Remote('getProfile') async remoteGetProfile(id: AssistantProfileId): Promise<AssistantProfile | undefined>

/**
 * Create a new persistent assistant profile through the generated Remote API.
 * @param options - profile creation options.
 * @returns created assistant profile.
 */
@Remote('createProfile') async remoteCreateProfile(options: CreateAssistantProfileOptions): Promise<AssistantProfile>

/**
 * Update an existing assistant profile through the generated Remote API.
 * @param id - profile identifier.
 * @param options - updated fields.
 * @param expectedRevision - optional expected revision for concurrency control.
 * @returns updated assistant profile.
 */
@Remote('updateProfile') async remoteUpdateProfile( id: AssistantProfileId, options: UpdateAssistantProfileOptions, expectedRevision?: number, ): Promise<AssistantProfile>

/**
 * Update one team seat's duty or model override through the generated Remote API.
 * @param id - team seat identifier.
 * @param options - seat fields to update; `modelOverride: null` clears the override to inherit.
 * @returns updated team seat.
 */
@Remote('updateSeat') async remoteUpdateSeat( id: TeamSeatId, options: { readonly duty?: string | undefined readonly routeMode?: TeamSeatRouteMode | null | undefined readonly modelOverride?: AssistantModelSelection | null | undefined }, ): Promise<TeamSeat>

/**
 * Soft-archive an assistant profile through the generated Remote API.
 * @param id - profile identifier.
 */
@Remote('archiveProfile') async remoteArchiveProfile(id: AssistantProfileId): Promise<void>

/**
 * Unarchive an assistant profile through the generated Remote API.
 * @param id - profile identifier.
 */
@Remote('unarchiveProfile') async remoteUnarchiveProfile(id: AssistantProfileId): Promise<void>

/**
 * List conversations associated with an assistant profile through the generated Remote API.
 * @param profileId - optional profile identifier filter.
 * @param includeArchived - whether to include archived conversations.
 * @returns list of matching conversation bindings.
 */
@Remote('listConversations') async remoteListConversations(profileId?: AssistantProfileId, includeArchived?: boolean): Promise<readonly AssistantConversation[]>

/**
 * Retrieve an assistant conversation binding by identifier through the generated Remote API.
 * @param id - conversation binding identifier.
 * @returns conversation binding if found.
 */
@Remote('getConversation') async remoteGetConversation(id: AssistantConversationId): Promise<AssistantConversation | undefined>

/**
 * Retrieve an assistant conversation binding by its root session identifier through the generated Remote API.
 * @param sessionId - root session identifier.
 * @returns conversation binding if found.
 */
@Remote('getConversationBySession') async remoteGetConversationBySession(sessionId: SessionId): Promise<AssistantConversation | undefined>

/**
 * Create an assistant conversation binding through the generated Remote API.
 * @param profileId - assistant profile identifier.
 * @param options - creation options.
 * @returns created conversation binding.
 */
@Remote('createConversation') async remoteCreateConversation( profileId: AssistantProfileId, options?: CreateAssistantConversationOptions, ): Promise<AssistantConversation>

/**
 * Start a new topic for an assistant profile through the generated Remote API.
 * @param profileId - assistant profile identifier.
 * @param options - optional creation options.
 * @returns newly created conversation binding.
 */
@Remote('startNewTopic') async remoteStartNewTopic(profileId: AssistantProfileId, options?: CreateAssistantConversationOptions): Promise<AssistantConversation>

/**
 * Set or update explicit conversation-scoped model override through the generated Remote API.
 * @param id - conversation identifier.
 * @param model - model selection override.
 * @returns updated conversation binding.
 */
@Remote('setConversationModelOverride') async remoteSetConversationModelOverride(id: AssistantConversationId, model?: AssistantModelSelection): Promise<AssistantConversation>

/**
 * Clear explicit conversation-scoped model override through the generated Remote API.
 * @param id - conversation identifier.
 * @returns updated conversation binding.
 */
@Remote('clearConversationModelOverride') async remoteClearConversationModelOverride(id: AssistantConversationId): Promise<AssistantConversation>

/**
 * List all team definitions through the generated Remote API.
 * @param includeArchived - whether to include archived teams.
 * @returns list of team definitions.
 */
@Remote('listTeams') async remoteListTeams(includeArchived?: boolean): Promise<readonly TeamDefinition[]>

/**
 * Resolve the saved team owning a live or historical runtime Session.
 * @param sessionId - composer Session identifier.
 * @returns its owning saved team, if bound.
 */
@Remote('getTeamBySession') async getTeamBySession(sessionId: SessionId): Promise<TeamDefinition | undefined>

/**
 * Retrieve a team definition by identifier through the generated Remote API.
 * @param id - team definition identifier.
 * @returns team definition if found.
 */
@Remote('getTeam') async remoteGetTeam(id: TeamDefinitionId): Promise<TeamDefinition | undefined>

/**
 * Create a new team definition through the generated Remote API.
 * @param options - creation options.
 * @returns created team definition.
 */
@Remote('createTeam') async remoteCreateTeam(options: CreateTeamDefinitionOptions): Promise<TeamDefinition>

/**
 * Update an existing team definition through the generated Remote API.
 * @param id - team definition identifier.
 * @param expectedRevision - expected revision for CAS update.
 * @param options - updated fields.
 * @returns updated team definition.
 */
@Remote('updateTeam') async remoteUpdateTeam(id: TeamDefinitionId, expectedRevision: number, options: UpdateTeamDefinitionOptions): Promise<TeamDefinition>

/**
 * Soft-archive a team definition through the generated Remote API.
 * @param id - team definition identifier.
 * @returns archived team definition.
 */
@Remote('archiveTeam') async remoteArchiveTeam(id: TeamDefinitionId): Promise<TeamDefinition>

/**
 * List all seats belonging to a team through the generated Remote API.
 * @param teamId - team definition identifier.
 * @returns list of team seats.
 */
@Remote('listSeats') async remoteListSeats(teamId: TeamDefinitionId): Promise<readonly TeamSeat[]>

/**
 * Retrieve a team seat by identifier through the generated Remote API.
 * @param id - team seat identifier.
 * @returns team seat if found.
 */
@Remote('getSeat') async remoteGetSeat(id: TeamSeatId): Promise<TeamSeat | undefined>

/**
 * Create a team definition and seats from a template through the generated Remote API.
 * @param templateId - template identifier.
 * @param options - template instantiation options.
 * @returns created team definition and seats.
 */
@Remote('createTeamFromTemplate') async remoteCreateTeamFromTemplate( templateId: TeamTemplateOrigin, options: { coordinatorProfileId: AssistantProfileId name?: string avatar?: string description?: string sharedWorkspaceId?: string }, ): Promise<{ team: TeamDefinition; seats: readonly TeamSeat[] }>

/**
 * Synchronously look up an adoption record by squad identifier.
 * @param squadId - squad identifier.
 * @returns adoption record if present.
 */
getAdoptionSync(squadId: string): InstitutionAdoptionRecord | undefined

/**
 * Synchronously look up an adoption record by lead session identifier.
 * @param leadSessionId - lead session identifier.
 * @returns adoption record if present.
 */
getAdoptionByLeadSessionSync(leadSessionId: SessionId): InstitutionAdoptionRecord | undefined

/**
 * Synchronously list all institution adoption records.
 * @returns list of adoption records.
 */
listAdoptionsSync(): readonly InstitutionAdoptionRecord[]

/**
 * Look up an institution squad adoption record by squad identifier.
 * @param squadId - squad identifier ('document' | 'case' | 'comms').
 * @returns adoption record if found.
 */
@Remote('institution_adoption_get') getAdoption(squadId: 'document' | 'case' | 'comms'): Promise<InstitutionAdoptionRecord | undefined>

/**
 * List all committed institution squad adoption records.
 * @returns list of adoption records.
 */
@Remote('institution_adoption_list') listAdoptions(): Promise<readonly InstitutionAdoptionRecord[]>

/**
 * Stage 0 read-only inspection of all three baked-in institution squads.
 * Never starts or resumes sessions, writes session logs, or invokes models.
 * @returns per-squad inspection reports with classifications and route evidence.
 */
@Remote('institution_squads_inspect') async inspectInstitutionSquads(): Promise<readonly InstitutionSquadInspection[]>

/**
 * Public RPC entrypoint for adopting an institution squad.
 * Requires explicit registered workspace identity matching the squad's Lead session before mutation.
 * @param options - adoption parameters including caller `expectedWorkspaceId`.
 * @returns committed adoption record and created/recovered team definition.
 */
@Remote('institution_adoption_adopt') async remoteAdoptInstitutionSquad( options: AdoptInstitutionSquadOptions, ): Promise<{ adoption: InstitutionAdoptionRecord; team: TeamDefinition }>

/**
 * Trusted internal adoption helper allowing headless/test fixtures without registered workspaces
 * while validating child routes, workspace consistency, and explicit workspace constraints when supplied.
 * @param options - adoption parameters and optional crash hook for fault-injection tests.
 * @returns committed adoption record and created/recovered team definition.
 */
async adoptInstitutionSquad( options: InternalAdoptInstitutionSquadOptions, ): Promise<{ adoption: InstitutionAdoptionRecord; team: TeamDefinition }>

/**
 * Validate an existing adoption record against the current legacy institution catalog.
 * If the legacy writer changed the lead binding, transitions adoption status to 'repair_needed'.
 * @param squadId - squad identifier.
 * @returns updated adoption record.
 */
@Remote('institution_adoption_validate') async validateAdoptionState(squadId: 'document' | 'case' | 'comms'): Promise<InstitutionAdoptionRecord>

/**
 * Public RPC entrypoint for repairing a diverged or partial institution squad adoption.
 * Requires explicit registered workspace identity matching both the Lead session and bound team before mutation.
 * @param options - repair parameters including caller `expectedWorkspaceId`.
 * @returns repaired adoption record.
 */
@Remote('institution_adoption_repair') async remoteRepairInstitutionAdoption(options: RepairInstitutionAdoptionOptions): Promise<InstitutionAdoptionRecord>

/**
 * Trusted internal repair helper for a diverged or partial institution squad adoption.
 * Runs inside the legacy catalog's serialized write chain, re-validates the repaired lead and every
 * child descriptor, and re-reads the legacy binding after its write: a concurrent legacy writer that
 * moves the lead again leaves the record in 'repair_needed' instead of silently diverging.
 * @param options - repair options.
 * @returns repaired adoption record.
 */
async repairInstitutionAdoption(options: RepairInstitutionAdoptionOptions): Promise<InstitutionAdoptionRecord>

/**
 * Provision a team into runtime sessions through the generated Remote API.
 * @param teamId - team definition identifier.
 * @returns provisioned team and seat instance sessions.
 */
@Remote('provisionTeam') async remoteProvisionTeam( teamId: TeamDefinitionId, ): Promise<{ team: TeamDefinition; coordinatorSessionId: SessionId; seatInstances: Record<string, SessionId> }>

/**
 * Dispatch a user prompt to a team's coordinator through the generated Remote API.
 * @param teamId - team definition identifier.
 * @param request - session prompt request.
 * @param workspaceOptions - optional caller workspace verification fields.
 * @returns prompt execution result.
 */
@Remote('dispatchCoordinator') async remoteDispatchCoordinator( teamId: TeamDefinitionId, request: SessionPromptRequest, workspaceOptions?: { readonly workspaceId?: string | undefined; readonly workspacePath?: string | undefined }, ): Promise<SessionPromptValue>

/**
 * Save a persistent memory entry for a profile or team scope.
 * @param scope - memory scope.
 * @param text - memory content text.
 * @param options - optional source session and author options.
 * @returns saved memory entry.
 */
@Remote('saveMemory') async saveMemory(scope: MemoryScope, text: string, options?: SaveMemoryOptions): Promise<MemoryEntry>

/**
 * Update an existing memory entry with CAS revision check.
 * @param id - memory entry identifier.
 * @param expectedRevision - expected revision for CAS.
 * @param text - updated memory text.
 * @returns updated memory entry.
 */
@Remote('updateMemory') async updateMemory(id: MemoryEntryId, expectedRevision: number, text: string): Promise<MemoryEntry>

/**
 * Mark a memory entry as removed (tombstone) with optional CAS revision check.
 * @param id - memory entry identifier.
 * @param expectedRevision - optional expected revision.
 * @returns removed memory entry.
 */
@Remote('removeMemory') async removeMemory(id: MemoryEntryId, expectedRevision?: number): Promise<MemoryEntry>

/**
 * Archive a memory entry with optional CAS revision check.
 * @param id - memory entry identifier.
 * @param expectedRevision - optional expected revision.
 * @returns archived memory entry.
 */
@Remote('archiveMemory') async archiveMemory(id: MemoryEntryId, expectedRevision?: number): Promise<MemoryEntry>

/**
 * Unarchive a memory entry with optional CAS revision check.
 * @param id - memory entry identifier.
 * @param expectedRevision - optional expected revision.
 * @returns unarchived memory entry.
 */
@Remote('unarchiveMemory') async unarchiveMemory(id: MemoryEntryId, expectedRevision?: number): Promise<MemoryEntry>

/**
 * Grant access to a profile-scoped memory entry to a specific team.
 * @param id - memory entry identifier.
 * @param teamId - recipient team identifier.
 * @param expectedRevision - optional expected revision.
 * @returns updated memory entry.
 */
@Remote('grantMemory') async grantMemory(id: MemoryEntryId, teamId: TeamDefinitionId, expectedRevision?: number): Promise<MemoryEntry>

/**
 * Revoke a team grant from a profile-scoped memory entry.
 * @param id - memory entry identifier.
 * @param teamId - team identifier to revoke.
 * @param expectedRevision - optional expected revision.
 * @returns updated memory entry.
 */
@Remote('revokeMemoryGrant') async revokeMemoryGrant(id: MemoryEntryId, teamId: TeamDefinitionId, expectedRevision?: number): Promise<MemoryEntry>

/**
 * Get a memory entry by identifier.
 * @param id - memory entry identifier.
 * @returns memory entry or undefined.
 */
@Remote('getMemory') async getMemory(id: MemoryEntryId): Promise<MemoryEntry | undefined>

/**
 * Synchronous memory lookup.
 * @param id - memory entry identifier.
 * @returns memory entry or undefined.
 */
getMemorySync(id: MemoryEntryId): MemoryEntry | undefined

/**
 * List memory entries matching a scope.
 * @param scope - memory scope.
 * @param options - filter options.
 * @returns readonly array of memory entries.
 */
@Remote('listMemory') async listMemory(scope: MemoryScope, options?: ListMemoryOptions): Promise<readonly MemoryEntry[]>

/**
 * Synchronous memory list for prompt injection and local lookups.
 * @param scope - memory scope.
 * @param options - filter options.
 * @returns readonly array of memory entries.
 */
listMemorySync(scope: MemoryScope, options: ListMemoryOptions = {}): readonly MemoryEntry[]

/**
 * List profile memories granted to a specific team synchronously.
 * @param teamId - recipient team identifier.
 * @param profileId - optional profile filter.
 * @returns readonly array of granted profile memories.
 */
listGrantedProfileMemoriesSync(teamId: TeamDefinitionId, profileId?: AssistantProfileId): readonly MemoryEntry[]

/**
 * Recall active memory entries matching a query.
 * @param scope - memory scope.
 * @param query - optional search string.
 * @returns matching active memory entries.
 */
@Remote('recallMemory') async recallMemory(scope: MemoryScope, query?: string): Promise<readonly MemoryEntry[]>

/**
 * Synchronous recall for prompt injection and local search.
 * @param scope - memory scope.
 * @param query - optional search string.
 * @returns matching active memory entries.
 */
recallMemorySync(scope: MemoryScope, query?: string): readonly MemoryEntry[]

/**
 * Promote a team-scoped memory entry into an assistant's private profile memory.
 * Requires explicit owner authorization; team members cannot promote unilaterally.
 * @param teamMemoryId - id of the team memory entry.
 * @param targetProfileId - profile receiving the promoted memory.
 * @param authorized - whether this promotion is authorized by the owner.
 * @returns newly created profile memory entry.
 */
@Remote('promoteTeamMemoryToProfile') async promoteTeamMemoryToProfile( teamMemoryId: MemoryEntryId, targetProfileId: AssistantProfileId, authorized: boolean, ): Promise<MemoryEntry>

/**
 * Acquire exclusive execution ownership over a session for a slot.
 * @param params - round, slot, attempt, session, and owner details.
 * @returns established or existing re-entrant ownership token.
 */
acquireExecutionOwnership(params: AcquireOwnershipParams): ExecutionOwnershipToken

/**
 * Release execution ownership for a session.
 * @param tokenOrSessionId - token or target session identifier.
 * @returns true if an active token was removed.
 */
releaseExecutionOwnership(tokenOrSessionId: string | ExecutionOwnershipToken | SessionId): boolean

/**
 * Look up the currently active ownership token for a session.
 * @param sessionId - target session identity.
 * @returns active token or undefined.
 */
getExecutionOwnership(sessionId: SessionId): ExecutionOwnershipToken | undefined

/**
 * Retrieve all recorded conflicts for a session.
 * @param sessionId - target session identity.
 * @returns list of detected conflicts.
 */
getOwnershipConflicts(sessionId: SessionId): readonly ForeignOwnershipConflict[]

/**
 * Whether any conflicts have been recorded for a session.
 * @param sessionId - target session identity.
 * @returns true if conflicts exist.
 */
hasOwnershipConflict(sessionId: SessionId): boolean

/**
 * Clear all recorded conflicts for a session.
 * @param sessionId - target session identity.
 */
clearOwnershipConflicts(sessionId: SessionId): void

/**
 * Hold a slot input in the fork-owned queue before the slot starts.
 * @param params - round, slot, attempt, session, and payload.
 * @returns the created queued slot entry.
 */
enqueueSlotInput<T>(params: EnqueueSlotInputParams<T>): QueuedSlotInput<T>

/**
 * Start execution for a queued slot, acquiring ownership and transitioning to active.
 * @param roundId - group round identity.
 * @param slotId - slot identity.
 * @param options - optional owner and delegation details.
 * @returns the activated input and newly established ownership token.
 */
startSlot( roundId: string, slotId: string, options?: { ownerId?: string; delegationChain?: readonly string[] }, ): { input: QueuedSlotInput; token: ExecutionOwnershipToken }

/**
 * Cancel a slot. If unstarted in queue, removes only that slot input.
 * If actively executing, interrupts only that slot's work and releases ownership.
 * @param roundId - group round identity.
 * @param slotId - slot identity.
 * @param reason - optional cancellation reason.
 * @returns result stating whether cancellation occurred and whether the slot was active.
 */
cancelSlot(roundId: string, slotId: string, reason?: string): CancelSlotResult

/**
 * Mark a slot execution as completed or failed, releasing its ownership.
 * @param roundId - group round identity.
 * @param slotId - slot identity.
 * @param error - optional failure error string.
 */
completeSlot(roundId: string, slotId: string, error?: string): void

/**
 * List all queued slot inputs, optionally filtered by round.
 * @param roundId - optional round filter.
 * @returns list of queued slot inputs.
 */
listQueuedSlotInputs(roundId?: string): readonly QueuedSlotInput[]

/**
 * Validate submission to a session, detecting foreign ownership and recording conflict if violated.
 * @param sessionId - target session identity.
 * @param callerInfo - candidate caller identity and token.
 * @returns validation result with error details if forbidden.
 */
validateSubmission( sessionId: SessionId, callerInfo?: { token?: string | undefined; callerId?: string | undefined; path?: string | undefined }, ): { allowed: boolean; conflict?: ForeignOwnershipConflict }

/**
 * Create a new group discussion room.
 * @param options - discussion creation options.
 * @returns newly created discussion.
 */
@Remote('createDiscussion') async createDiscussion(options: CreateGroupDiscussionOptions): Promise<GroupDiscussion>

/**
 * Get an existing group discussion by id.
 * @param id - discussion identifier.
 * @returns discussion or undefined.
 */
getDiscussion(id: GroupDiscussionId): GroupDiscussion | undefined

/**
 * List all discussions belonging to a team.
 * @param teamId - team definition identifier.
 * @returns array of discussions.
 */
listDiscussions(teamId: TeamDefinitionId): readonly GroupDiscussion[]

/**
 * List all discussions belonging to a team via Typert Remote.
 * @param teamId - team definition identifier.
 * @returns array of discussions.
 */
@Remote('listDiscussions') remoteListDiscussions(teamId: TeamDefinitionId): Promise<readonly GroupDiscussion[]>

/**
 * Schedule a new group round according to coordinator-first and explicit-recipient rules.
 * @param options - round scheduling options.
 * @returns newly scheduled group round journal entry.
 */
@Remote('scheduleRound') async scheduleRound(options: ScheduleRoundOptions): Promise<GroupRoundJournalEntry>

/**
 * Execute a scheduled group round with committed cursors and bounds.
 * @param roundId - identifier of round to execute.
 * @param options - execution options.
 * @returns completed or terminated round record.
 */
async executeRound(roundId: GroupRoundId, options?: ExecuteRoundOptions): Promise<GroupRoundJournalEntry>

/**
 * Execute owned seat work using the production executor over RPC.
 * @param roundId - admitted round identity.
 * @param signal - caller cancellation for the owned execution.
 * @returns terminal or explicitly uncertain round record.
 */
@Remote('executeRound') async remoteExecuteRound(roundId: GroupRoundId, signal?: AbortSignal): Promise<GroupRoundJournalEntry>

/**
 * Start owned execution without occupying a serialized desktop RPC channel.
 * Poll getRound for completion; cancelRound stops owned work. Execution errors
 * remain visible through getRound until an explicit start retries recovery.
 * @param roundId - durably admitted round identity.
 * @returns retained admission record; execution may still be pending or active.
 */
@Remote('startRound') startRound(roundId: GroupRoundId): Promise<GroupRoundJournalEntry>

/**
 * Read an admitted round and its durable slot checkpoints.
 * @param roundId - admitted round identity.
 * @returns retained round record when present.
 */
@Remote('getRound') getRound(roundId: GroupRoundId): Promise<GroupRoundJournalEntry | undefined>

/**
 * Query the public transcript with scope authorization, pagination, and source attribution.
 * @param options - query options.
 * @returns paginated transcript result.
 */
@Remote('queryPublicTranscript') async queryPublicTranscript(options: QueryPublicTranscriptOptions): Promise<QueryPublicTranscriptResult>

/**
 * Cancel an in-progress or pending group round.
 * @param roundId - round identifier.
 * @param reason - cancellation reason.
 * @returns updated round journal entry.
 */
@Remote('cancelRound') async cancelRound(roundId: GroupRoundId, reason?: string): Promise<GroupRoundJournalEntry>

/**
 * Publish a committed but not-yet-posted reply during crash recovery.
 * @param roundId - round identifier.
 * @param slotId - slot identifier.
 * @returns committed public message.
 */
async publishCommittedReply(roundId: GroupRoundId, slotId: RoundSlotId): Promise<GroupTranscriptMessage>

/**
 * Set durable read cursor for a logical conversation or discussion.
 * @param conversationId - conversation or discussion identifier.
 * @param lastReadSeq - highest event sequence number read.
 * @param windowId - optional window identifier.
 * @returns updated read cursor record.
 */
@Remote('setReadCursor') async setReadCursor(conversationId: string, lastReadSeq: number, windowId?: string): Promise<ReadCursorRecord>

/**
 * Get durable read cursor for a conversation or discussion.
 * @param conversationId - conversation or discussion identifier.
 * @returns read cursor record or undefined.
 */
getReadCursor(conversationId: string): ReadCursorRecord | undefined

/**
 * Get durable read cursor via Typert Remote.
 * @param conversationId - conversation or discussion identifier.
 * @returns read cursor record or undefined.
 */
@Remote('getReadCursor') remoteGetReadCursor(conversationId: string): Promise<ReadCursorRecord | undefined>

/**
 * Calculate unread event count for a conversation.
 * @param conversationId - conversation identifier.
 * @param latestSeq - latest known event sequence number.
 * @returns unread count.
 */
getUnreadCount(conversationId: string, latestSeq: number): number

/**
 * Search events across permitted sessions with stable author attribution.
 * @param request - query parameters.
 * @param auth - scope authorization parameters.
 * @returns matched event hits with stable attribution.
 */
async searchEventsScoped( request: { query: string; limit?: number }, auth: ScopedQueryAuthorization, ): Promise<readonly ScopedSessionEventHit[]>

/**
 * Observe a session within authorized scope boundaries.
 * @param sessionId - target session identifier.
 * @param auth - scope authorization parameters.
 * @returns session observation handle.
 */
async observeSessionScoped(sessionId: SessionId, auth: ScopedQueryAuthorization): Promise<unknown>

/**
 * Record an auxiliary inference call (e.g. title, review, prediction).
 * @param record - auxiliary usage record.
 * @returns void promise.
 */
@Remote('recordAuxiliaryUsage') async recordAuxiliaryUsage(record: AuxiliaryUsageRecord): Promise<void>

/**
 * Aggregate usage over sessions or bindings according to request criteria.
 * @param request - aggregation request.
 * @returns array of binding usage summaries.
 */
@Remote('aggregateUsage') async aggregateUsage(request: AggregateUsageRequest): Promise<readonly BindingUsageSummary[]>

/**
 * Perform bounded per-turn memory review.
 * Filters out secrets and system instructions, deduplicates against existing memories in scope,
 * adds accepted entries to the catalog, and accounts for auxiliary inference usage.
 * @param request - review turn request parameters.
 * @returns review result containing candidate, added, and rejected entries.
 */
@Remote('reviewTurn') async reviewTurn(request: ReviewTurnRequest): Promise<ReviewTurnResult>

/**
 * Return one bounded tool-free prediction for an eligible completed turn.
 * Reuse a matching suggestion started from the live reply when available.
 * Authoritatively checks session existence, usability, scope, idle state, and latest completed turn.
 * Disregards remote client-supplied context text; reconstructs context canonically on Host.
 * Single-flights equivalent requests across windows.
 * Bounded by maxPredictionTokens and predictionTimeoutMs. Accounts for auxiliary usage.
 * Records auxiliary evidence without adding a conversation turn or public reply.
 * Desktop consumers use streamComposerPrediction to keep the carrier available.
 * @param request - composer prediction request parameters.
 * @param signal - cancellation for the auxiliary model request.
 * @returns composer prediction result or null if disabled / ineligible / failed.
 */
@Remote('predictComposer') async predictComposer(request: ComposerPredictionRequest, signal?: AbortSignal): Promise<ComposerPredictionResult | null>

/**
 * Prepare bounded completed-turn text for the active composer.
 * Supports ordinary chats, assistants, and team coordinators.
 * @param sessionId - active composer session.
 * @returns context for the latest successful completed turn, or null when ineligible.
 */
@Remote('getComposerContext') async getComposerContext(sessionId: SessionId): Promise<ComposerPredictionContext | null>

/**
 * Deliver one prediction without holding the desktop unary request queue.
 * @param request - prediction identity and current draft.
 * @param signal - stream lifetime; closing the stream releases this subscriber.
 * @returns one completed prediction or null, then closes.
 */
@Remote({ mode: 'stream' }) async *streamComposerPrediction(request: ComposerPredictionRequest, signal: AbortSignal): AsyncIterable<ComposerPredictionResult | null>

/**
 * Read one employee schedule binding synchronously from catalog or memory.
 * @param scheduleId - durable schedule identifier.
 * @returns binding record if present.
 */
getScheduleBindingSync(scheduleId: string): EmployeeScheduleBinding | undefined

/**
 * List employee schedule bindings synchronously.
 * @param profileId - optional owning profile filter.
 * @returns durable schedule bindings.
 */
listScheduleBindingsSync(profileId?: AssistantProfileId): readonly EmployeeScheduleBinding[]

/**
 * Persist one employee schedule binding.
 * @param binding - binding record to store.
 * @returns saved binding record.
 */
async putScheduleBinding(binding: EmployeeScheduleBinding): Promise<EmployeeScheduleBinding>

/**
 * Delete one employee schedule binding.
 * @param scheduleId - durable schedule identifier.
 */
async deleteScheduleBinding(scheduleId: string): Promise<void>

/**
 * Read one scheduled occurrence claim synchronously.
 * @param key - composite `(scheduleId, occurrenceAt)` key.
 * @returns occurrence claim record if present.
 */
getScheduleOccurrenceClaimSync(key: string): EmployeeScheduleOccurrenceClaim | undefined

/**
 * List scheduled occurrence claims synchronously.
 * @param filter - optional schedule, profile, or state filter.
 * @returns matching occurrence claims.
 */
listScheduleOccurrenceClaimsSync(filter?: { readonly scheduleId?: string | undefined readonly profileId?: AssistantProfileId | undefined readonly state?: EmployeeScheduleOccurrenceState | undefined }): readonly EmployeeScheduleOccurrenceClaim[]

/**
 * Atomically claim one scheduled occurrence before executing side effects.
 * @param claim - occurrence claim record.
 * @returns whether the claim succeeded or the existing claim that won.
 */
async claimScheduleOccurrence(claim: EmployeeScheduleOccurrenceClaim): Promise< | { readonly claimed: true; readonly record: EmployeeScheduleOccurrenceClaim } | { readonly claimed: false; readonly existing: EmployeeScheduleOccurrenceClaim } >

/**
 * Settle one previously claimed scheduled occurrence.
 * @param key - composite `(scheduleId, occurrenceAt)` key.
 * @param patch - terminal state and metadata.
 * @returns updated claim record.
 */
async settleScheduleOccurrence( key: string, patch: { readonly state: Exclude<EmployeeScheduleOccurrenceState, 'claimed'> readonly reason?: string | undefined readonly targetSessionId?: SessionId | undefined readonly receiptReported?: boolean | undefined readonly settledAt?: number | undefined }, ): Promise<EmployeeScheduleOccurrenceClaim>

/**
 * Read the cold-safe workbench snapshot (confirmations, active tasks, results, schedules, access)
 * for one AI employee without starting or resuming any dormant session.
 * @param profileId - target employee profile identifier.
 * @returns employee workbench snapshot.
 */
@Remote('getEmployeeWorkbench') async getEmployeeWorkbench(profileId: AssistantProfileId): Promise<EmployeeWorkbenchSnapshot>

/**
 * Preview one proposed employee schedule before saving.
 * @param request - proposed schedule configuration.
 * @returns normalized preview with time zone, next run, execution location, and destination.
 */
@Remote('previewEmployeeSchedule') async previewEmployeeSchedule(request: PreviewEmployeeScheduleRequest): Promise<EmployeeSchedulePreview>

/**
 * Create one durable employee-bound schedule backed by ScheduleService.
 * @param request - schedule creation options.
 * @returns created schedule view.
 */
@Remote('createEmployeeSchedule') async createEmployeeSchedule(request: CreateEmployeeScheduleRequest): Promise<EmployeeScheduleItemView>

/**
 * Pause or resume one employee-bound schedule.
 * @param profileId - owning employee profile identifier.
 * @param scheduleId - durable schedule identifier.
 * @param active - true to resume, false to pause.
 * @param expectedUpdatedAt - optional optimistic revision token.
 * @returns updated schedule view.
 */
@Remote('setEmployeeScheduleActive') async setEmployeeScheduleActive( profileId: AssistantProfileId, scheduleId: string, active: boolean, expectedUpdatedAt?: string | null, ): Promise<EmployeeScheduleItemView>

/**
 * Delete one employee-bound schedule and its durable binding.
 * @param profileId - owning employee profile identifier.
 * @param scheduleId - durable schedule identifier.
 * @param expectedUpdatedAt - optional optimistic revision token.
 */
@Remote('deleteEmployeeSchedule') async deleteEmployeeSchedule( profileId: AssistantProfileId, scheduleId: string, expectedUpdatedAt?: string | null, ): Promise<void>

/**
 * Execute one due scheduled occurrence through the durable claim-before-dispatch ledger.
 * @param context - occurrence context from ScheduleService.
 * @param signal - optional cancellation signal.
 * @param crashHook - optional crash checkpoint for recovery tests.
 * @returns delivery receipt or honest non-delivery outcome.
 */
async dispatchScheduledOccurrence( context: EmployeeScheduleDispatchContext, signal?: AbortSignal, crashHook?: ScheduleDispatchCrashHook, ): Promise<EmployeeScheduleDispatchResult>

/**
 * Reconcile interrupted in-flight scheduled occurrence claims after startup or reload.
 */
async reconcileScheduleOccurrences(): Promise<void>

/**
 * Read one cross-member organization handoff record synchronously.
 * @param handoffId - handoff identifier.
 * @returns handoff record if present.
 */
getOrgHandoffSync(handoffId: string): EmployeeOrgHandoffRecord | undefined

/**
 * List cross-member organization handoffs synchronously.
 * @param profileId - optional requester or assignee profile filter.
 * @returns matching handoff records sorted newest-updated first.
 */
listOrgHandoffsSync(profileId?: AssistantProfileId): readonly EmployeeOrgHandoffRecord[]

/**
 * Persist or update one cross-member organization handoff record.
 * @param record - handoff record to persist.
 * @returns persisted handoff record.
 */
async putOrgHandoff(record: EmployeeOrgHandoffRecord): Promise<EmployeeOrgHandoffRecord>

/**
 * Export one employee profile as a sanitized shareable template without private memory,
 * credentials, or local workspace folder access.
 * @param profileId - source employee profile identifier.
 * @returns sanitized shareable employee template.
 */
@Remote('exportEmployeeTemplate') async exportEmployeeTemplate(profileId: AssistantProfileId): Promise<SanitizedEmployeeTemplate>

/**
 * Create one cross-member organization handoff with handoff-time access validation.
 * @param request - handoff requester, assignee, task, permitted inputs, and destination.
 * @returns persisted handoff record.
 */
@Remote('createEmployeeOrgHandoff') async createEmployeeOrgHandoff(request: CreateEmployeeOrgHandoffRequest): Promise<EmployeeOrgHandoffRecord>

/**
 * Record one completed organization handoff result awaiting explicit share choice.
 * @param handoffId - handoff identifier.
 * @param resultSummary - sanitized result summary.
 * @param callerOrganizationId - caller organization ID for isolation enforcement.
 * @returns updated handoff record awaiting share choice.
 */
@Remote('recordEmployeeOrgHandoffResult') async recordEmployeeOrgHandoffResult( handoffId: string, resultSummary: string, callerOrganizationId: string, ): Promise<EmployeeOrgHandoffRecord>

/**
 * Resolve the explicit result-sharing choice (`share` or `withhold`) with delivery-time
 * access recheck and at-most-once delivery on retries.
 * @param handoffId - handoff identifier.
 * @param choice - explicit choice to share or withhold the result.
 * @param callerOrganizationId - caller organization ID for isolation enforcement.
 * @returns updated handoff record and duplicate-suppression flag.
 */
@Remote('resolveEmployeeOrgHandoffShare') async resolveEmployeeOrgHandoffShare( handoffId: string, choice: 'share' | 'withhold', callerOrganizationId: string, ): Promise<ResolveEmployeeOrgHandoffShareResult>

/**
 * Flush in-memory cursors and round journal to disk and close catalog if held.
 */
async dispose(): Promise<void>
```

Types: [LlmCallConfig](llm-streaming.md) · [ModelSelection](core.md) · [Session](session.md) · [SessionId](core.md) · [SessionPersistence](persistence.md) · [SessionPromptRequest](session.md) · [SessionPromptValue](session.md) · [UserMessage](session.md)

Source: [`packages/experimental/assistant-registry/src/index.ts`](../../packages/experimental/assistant-registry/src/index.ts)

<a id="ctxdesktopproductlibrary--desktopproductlibrary"></a>

### `ctx.desktopProductLibrary` — `DesktopProductLibrary`

`productLibrary` Remote namespace; active only in the desktop composition (`desktopStartup`).

```ts cordis-catalog
/**
 * Run one named Product Library operation against the pinned Open Artifact Host route.
 * Enforces `timeoutMs` and caller cancellation across waiting for headers, reading/disposing
 * the body, and local viewer handoff even when the route ignores `Request.signal`. Late route
 * answers are discarded without delivering success or opening a viewer. Mutating operations
 * are never auto-retried, and a timeout or cancellation does not imply the daemon rolled back
 * a write it already accepted before cutoff.
 * @param request - operation and its operation-specific fields.
 * @param signal - Client cancellation or Remote contribution disposal.
 * @returns the route status, content type and bounded body.
 */
@Remote async request(request: ProductLibraryRequest, signal: AbortSignal): Promise<ProductLibraryResponse>
```

Source: [`packages/experimental/desktop-product-library/src/index.ts`](../../packages/experimental/desktop-product-library/src/index.ts)

<a id="agent-teams-events"></a>

### `agent-teams/*` events

<a id="agent-teamsprofile-appearance--bail"></a>

#### `agent-teams/profile-appearance` — bail

Resolve the optional profile appearance for a Team member shown in the client.

```ts cordis-catalog
/**
 * Resolve the optional profile appearance for a Team member shown in the client.
 * @mode bail
 * @param id - member Session identity.
 */
'agent-teams/profile-appearance'(id: SessionId): TeamProfileAppearance | undefined
```

Types: [SessionId](core.md)

Source: [`packages/experimental/agent-team/src/index.ts`](../../packages/experimental/agent-team/src/index.ts)

<a id="agent-teamsscoped-tools-policy--bail"></a>

#### `agent-teams/scoped-tools-policy` — bail

Decide whether and which scoped Team tools may be installed on one Agent.

```ts cordis-catalog
/**
 * Decide whether and which scoped Team tools may be installed on one Agent.
 * @mode bail
 * @param agent - Newly created Agent candidate.
 */
'agent-teams/scoped-tools-policy'(agent: { readonly session: { readonly id: string; readonly header: { readonly parentSession?: string } } }): { readonly enabled: boolean readonly allowedTools?: ReadonlySet<string> | undefined } | undefined
```

Source: [`packages/experimental/im-feishu/src/runtime-plugin.ts`](../../packages/experimental/im-feishu/src/runtime-plugin.ts)

<a id="agent-teamsscoped-tools-policy--bail"></a>

#### `agent-teams/scoped-tools-policy` — bail

Decide whether and which scoped Team tools may be installed on one Agent.

```ts cordis-catalog
/**
 * Decide whether and which scoped Team tools may be installed on one Agent.
 * @mode bail
 * @param agent - Newly created Agent candidate.
 */
'agent-teams/scoped-tools-policy'(agent: Agent): TeamScopedToolsPolicy | undefined
```

Types: [Agent](core.md)

Source: [`packages/experimental/tool-agent-team/src/index.ts`](../../packages/experimental/tool-agent-team/src/index.ts)
<!-- END GENERATED cordis-surface -->

`ComposerPredictionContext` contains the successful completed turn event sequence (`asOfSeq`) and at most ten user/assistant text blocks (`recentTexts`), each limited to 500 characters. The Host prepares this value for an eligible persistent-assistant composer; the Client does not derive turn identity from draft revisions. Auxiliary request and outcome events retain the exact model input and deduplicated billing without creating a conversation turn.

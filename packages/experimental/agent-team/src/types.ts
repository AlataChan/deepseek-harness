/** Public Agent Teams identities, durable records, and service request values. */

import type { Branded } from '@deepseek-ai/dsh-brand'
import type { AgentOptions } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Identifies the implicit team rooted at one top-level Session. */
export type TeamId = Branded<'TeamId'>

/**
 * Brand one root Session identity as its implicit Team identity.
 * @param id - Root Session identity.
 * @returns the same string branded as a Team identity.
 */
export function TeamId(id: SessionId | string): TeamId {
  return id as TeamId
}

/** Stable identifier for one task in a Team. */
export type TeamTaskId = Branded<'TeamTaskId'>

/**
 * Brand a validated task id.
 * @param id - Team-local task identity.
 * @returns the same string branded as a Team task identity.
 */
export function TeamTaskId(id: string): TeamTaskId {
  return id as TeamTaskId
}

/** Stable identifier for one durable peer message. */
export type TeamMessageId = Branded<'TeamMessageId'>

/**
 * Brand a generated peer-message id.
 * @param id - Durable mailbox message identity.
 * @returns the same string branded as a Team message identity.
 */
export function TeamMessageId(id: string): TeamMessageId {
  return id as TeamMessageId
}

/** Durable teammate lifecycle. */
export type TeamMemberPhase = 'provisioning' | 'active' | 'failed'

/** Durable summary of a teammate's final output, derived from the worker session. */
export interface TeamMemberResult {
  /** Settlement outcome derived from the durable member edge and live session. */
  readonly outcome: 'completed' | 'failed'
  /** Last assistant text summary, truncated to a bounded length. */
  readonly summary?: string
  /** Machine error code when outcome is failed. */
  readonly code?: string
  /** HTTP status code when outcome is failed (for example 429). */
  readonly status?: number
}

/** Provider/model route metadata exposed on Team members and institution seats. */
export interface TeamRouteInfo {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
  readonly source?: string
}

/** Explicit execution phase distinguishing delivery, running, failure, and completion. */
export type TeamMemberExecutionPhase =
  | 'unprovisioned'
  | 'provisioning'
  | 'idle'
  | 'queued'
  | 'received'
  | 'running'
  | 'completed'
  | 'failed'

/** Turn-scoped execution state for one Team member. */
export interface TeamMemberExecutionView {
  readonly phase: TeamMemberExecutionPhase
  readonly turn?: number
  readonly messageId?: string
  readonly error?: {
    readonly code?: string
    readonly status?: number
    readonly message: string
  }
}

/** Whole durable value written on every teammate lifecycle change. */
export interface TeamMemberSnapshot {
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

/** Optional presentation data from a profile associated with a running Team session. */
export interface TeamProfileAppearance {
  readonly id: Branded<'AssistantProfileId'>
  readonly avatar?: string
}

/** Current runtime-enriched roster row. */
export interface TeamMemberView {
  readonly id: SessionId
  readonly name: string
  readonly role: 'lead' | 'teammate'
  /** Built-in institution seat key for localized display. */
  readonly institutionSeat?: string
  readonly status: 'running' | 'inactive' | 'provisioning' | 'failed'
  readonly description?: string
  readonly appearance?: TeamProfileAppearance
  readonly provider?: string
  readonly context?: 'fresh' | 'fork'
  readonly model?: string
  /** Next route that will be used on the member's next request, when resolvable. */
  readonly nextRoute?: TeamRouteInfo
  /** Last actual provider/model recorded in a Session request/header, if any. */
  readonly lastActualRoute?: TeamRouteInfo
  /** Turn-scoped delivery/execution/failure/completion status. */
  readonly execution?: TeamMemberExecutionView
  readonly diagnostics: string[]
  /** Durable worker result summary; absent while running, provisioning, or before first observation. */
  readonly result?: TeamMemberResult
}

/** Worker output the Lead proposes for human-reviewed execution. */
export type ProposedAction =
  | { readonly kind: 'patch'; readonly description: string; readonly diff: string }
  | { readonly kind: 'command'; readonly description: string; readonly command: string }
  | { readonly kind: 'followup'; readonly description: string; readonly prompt: string }

/** Durable task lifecycle. */
export type TeamTaskStatus = 'pending' | 'in_progress' | 'completed' | 'deleted'

/** Whole durable task snapshot; every mutation increments {@link revision}. */
export interface TeamTaskSnapshot {
  readonly id: TeamTaskId
  readonly revision: number
  readonly subject: string
  readonly description: string
  readonly status: TeamTaskStatus
  readonly ownerId?: SessionId
  readonly blockedBy: TeamTaskId[]
  readonly writeScopes: string[]
}

/** Runtime-enriched task view returned to tools and hosts. */
export interface TeamTaskView {
  readonly id: TeamTaskId
  readonly revision: number
  readonly subject: string
  readonly description: string
  readonly status: TeamTaskStatus
  readonly blockedBy: TeamTaskId[]
  readonly writeScopes: string[]
  readonly ownerName?: string
  readonly ready: boolean
  readonly writeScopeWarnings: string[]
}

/** Point-in-time roster and task-board projection returned to browser clients. */
export interface TeamView {
  readonly members: TeamMemberView[]
  readonly tasks: TeamTaskView[]
  /**
   * Thin interaction edges for the Team panel topology: mailbox hops (pending
   * and delivered) and owner-to-owner task dependencies. No message bodies.
   */
  readonly interactions: TeamInteractionEdge[]
}

/** Request to load one Archify (or other) HTML file for the Team dock preview. */
export interface ReadHtmlPreviewRequest {
  /** Absolute path, or path relative to the Lead session cwd. */
  readonly path: string
}

/** UTF-8 HTML body for a sandboxed dock iframe preview. */
export interface ReadHtmlPreviewResult {
  /** Absolute path that was read. */
  readonly path: string
  /** File contents (capped by the Host). */
  readonly html: string
}

/** Kind of one topology edge projected for the live Team graph. */
export type TeamInteractionKind = 'message' | 'task-dep'

/**
 * One authored interaction edge. `from` / `to` are durable teammate names
 * (`lead` for the Lead). Identifiers stay stable across refreshes so the Client
 * can flash new edges without storing message content.
 */
export interface TeamInteractionEdge {
  readonly id: string
  readonly from: string
  readonly to: string
  readonly kind: TeamInteractionKind
}

/** One peer message retained until its target Session records it. */
export interface TeamMessageSnapshot {
  readonly id: TeamMessageId
  readonly senderId: SessionId
  readonly senderName: string
  readonly targetId: SessionId
  readonly content: ContentBlock[]
  readonly roundId?: string | undefined
  readonly slotId?: string | undefined
  readonly attemptId?: string | undefined
}

/** Source retained by the target Session for durable mailbox de-duplication. */
export interface TeamMessageSource {
  readonly kind: 'team-message'
  readonly teamId: TeamId
  readonly messageId: TeamMessageId
  readonly senderId: SessionId
  readonly senderName: string
  readonly roundId?: string | undefined
  readonly slotId?: string | undefined
  readonly attemptId?: string | undefined
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'team-message': TeamMessageSource
  }
}

/** Team-service deployment limits. */
export interface Config {
  /** Maximum immutable teammate names retained by one Team. */
  readonly maxMembers?: number
  /** Maximum non-deleted tasks retained by one Team. */
  readonly maxTasks?: number
  /** Maximum queued-minus-delivered messages for one target member. */
  readonly maxPendingMessagesPerMember?: number
  /** Maximum UTF-8 bytes in one complete sender-framed delivery. */
  readonly maxMessageBytes?: number
  /** Maximum milliseconds allowed for Team-owned runtime disposal. */
  readonly disposalTimeoutMs?: number
  /**
   * Absolute path of the institution-squad catalog JSON.
   * Empty or omitted uses `$DSH_HOME/institution-squads.json`.
   */
  readonly institutionCatalogPath?: string
  /** Continuable-subagent provider used when the Host provisions standing seats. */
  readonly institutionFreshProvider?: string
}

/** Fixed institution-squad slug. The three squads are product constants. */
export type InstitutionSquadId = 'document' | 'case' | 'comms'

/** Route mode for an institution seat selector. */
export type InstitutionSeatRouteMode = 'fixed' | 'follow_coordinator'

/** One seat in an institution squad, as shown to the Client. */
export interface InstitutionSeatView {
  /** Immutable lower-kebab teammate name. */
  readonly name: string
  /** Chinese role title stored in the 编制. */
  readonly title: string
  /** English role title stored in the 编制. */
  readonly titleEn: string
  /** Standing duty text used as the spawn description. */
  readonly duty: string
  /** Explicit route mode when known (`follow_coordinator` or `fixed`). */
  readonly mode?: InstitutionSeatRouteMode
  /** True when the catalog holds a saved `provider`+`model` entry without an explicit `mode`. */
  readonly legacyRouteOverride?: boolean
  /** Seat provider override from the adopted seat or coherent catalog/effective route. */
  readonly provider?: string
  /** Seat model override from the adopted seat or coherent catalog/effective route. */
  readonly model?: string
  /** Next route that will be used on the seat's next turn, when resolvable. */
  readonly nextRoute?: TeamRouteInfo
  /** Last actual provider/model recorded in the seat session's request/header. */
  readonly lastActualRoute?: TeamRouteInfo
  /** Pending or historical route stored in the legacy institution catalog, if any. */
  readonly catalogRoute?: TeamRouteInfo
}

/** One authoritative workspace-scoped member shown on an established standing squad card. */
export interface InstitutionSquadRosterMember {
  /** Stable room seat identity (runtime SessionId when provisioned, or active seat identity). */
  readonly id: string
  /** Durable teammate name or `'lead'` for the squad coordinator. */
  readonly name: string
  /** Role matching Team Room seat assignment (`lead` occupies slot 0). */
  readonly role: 'lead' | 'teammate'
  /** Built-in institution seat key for localized display when applicable. */
  readonly institutionSeat?: string
  /** Profile appearance resolved by governance/registry so Home matches Team Room. */
  readonly appearance?: TeamProfileAppearance
}

/** One institution squad on the Host catalog. */
export interface InstitutionSquadView {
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

/** Request to persist one seat's model route in the institution catalog (or adopted team). */
export interface UpdateInstitutionSeatRequest {
  readonly squadId: InstitutionSquadId
  readonly name: string
  readonly mode?: InstitutionSeatRouteMode
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: string
  readonly workspaceId?: string
}

/** Request to provision missing seats on the caller's Lead Session. */
export interface EnsureInstitutionSquadRequest {
  readonly squadId: InstitutionSquadId
  readonly workspaceId?: string
  readonly workspacePath?: string
  readonly seats?: readonly {
    readonly name: string
    readonly mode?: InstitutionSeatRouteMode
    readonly provider?: string
    readonly model?: string
  }[]
}

/** Request to create a fresh task session from an institution squad. */
export interface StartInstitutionTaskRequest {
  readonly squadId: InstitutionSquadId
  readonly workspaceId?: string
  /** Optional blank Hero Session id whose active model selection should seed the new Lead. */
  readonly sourceSessionId?: SessionId
}

/** Request to authorize opening a historical institution squad in a workspace. */
export interface OpenInstitutionSquadRequest {
  readonly squadId: InstitutionSquadId
  readonly workspaceId?: string
}

/** Authorized result allowing a client to open the bound Lead session. */
export interface OpenInstitutionSquadResult {
  readonly sessionId: SessionId
  readonly squadId: InstitutionSquadId
  readonly teamId?: string
  readonly boundWorkspacePath?: string
}

/** Result identifying a squad's task session and its provisioned roster. */
export interface EnsureInstitutionSquadResult {
  readonly sessionId: SessionId
  readonly squadId: InstitutionSquadId
  readonly members: readonly TeamMemberView[]
}

/** Input for creating one durable teammate. */
export interface SpawnTeammateRequest {
  readonly name: string
  readonly description: string
  readonly prompt: ContentBlock[]
  readonly context: 'fresh' | 'fork'
  readonly provider: string
  /**
   * Optional child provider, model, reasoning-effort overrides. Passed to startContinuable;
   * the subagent descriptor owns the durable route for cold resume.
   */
  readonly agentOptions?: AgentOptions
  /**
   * Suppress the parent `subagent-settled` wake if the initial standby
   * activation settles without receiving a follow-up message.
   */
  readonly suppressInitialSettlementNotice?: boolean
  readonly signal: AbortSignal
}

/** Result after one teammate reaches a durable active or failed edge. */
export interface SpawnTeammateResult {
  readonly member: TeamMemberView
}

/** Input for one durable peer message. */
export interface SendTeamMessageRequest {
  readonly target: string
  readonly content: ContentBlock[]
  readonly signal: AbortSignal
  readonly roundId?: string | undefined
  readonly slotId?: string | undefined
  readonly attemptId?: string | undefined
}

/** Result after a peer message enters the durable mailbox. */
export interface SendTeamMessageResult {
  readonly messageId: TeamMessageId
  readonly status: 'accepted' | 'queued'
  readonly roundId?: string | undefined
  readonly slotId?: string | undefined
  readonly attemptId?: string | undefined
}

/** Input for creating one shared task. */
export interface CreateTeamTaskRequest {
  readonly subject: string
  readonly description: string
  readonly blockedBy?: readonly TeamTaskId[]
  readonly writeScopes?: readonly string[]
}

/** Supported task mutation actions. */
export type TeamTaskAction =
  | 'claim'
  | 'release'
  | 'edit'
  | 'set_dependencies'
  | 'complete'
  | 'reopen'
  | 'reassign'
  | 'delete'

/** Compare-and-set mutation of one shared task. */
export interface UpdateTeamTaskRequest {
  readonly taskId: TeamTaskId
  readonly expectedRevision: number
  readonly action: TeamTaskAction
  readonly subject?: string
  readonly description?: string
  readonly blockedBy?: readonly TeamTaskId[]
  readonly writeScopes?: readonly string[]
  readonly owner?: string
}

/** Browser task mutation result with stale revisions kept distinct from other Team rejections. */
export type TeamTaskMutationResult =
  | { readonly ok: true; readonly value: TeamTaskView }
  | {
    readonly ok: false
    readonly error: {
      readonly code: 'team-task-conflict' | 'team-rejected'
      readonly message: string
    }
  }

/** Result of waiting for Team activity. */
export interface TeamWaitResult {
  readonly timedOut: boolean
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Whole teammate lifecycle value, stored only in the Team Lead Session. */
    'team/member': { version: 2; teamId: TeamId; member: TeamMemberSnapshot }
    /** Whole shared-task value, stored only in the Team Lead Session. */
    'team/task': { version: 2; teamId: TeamId; task: TeamTaskSnapshot }
    /** Durable mailbox enqueue, stored before delivery is attempted. */
    'team/message/queued': { version: 2; teamId: TeamId; message: TeamMessageSnapshot }
    /** Durable acknowledgement that the target Session recorded the message. */
    'team/message/delivered': {
      version: 2
      teamId: TeamId
      messageId: TeamMessageId
      targetId: SessionId
      roundId?: string | undefined
      slotId?: string | undefined
      attemptId?: string | undefined
    }
  }
}

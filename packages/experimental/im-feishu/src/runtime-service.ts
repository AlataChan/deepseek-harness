/**
 * Tenant-owned prompt admission and receipt reconciliation. Existing receipts never
 * cause prompt replay, including the receipt-before-log crash window.
 * @module @deepseek-ai/dsh-experimental-im-feishu/runtime-service
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { Agent, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { createCredentialTaskScope, type LiveCredentialTaskScope } from '@deepseek-ai/dsh-credentials'
import { evaluateDisclosurePolicy } from './cloud-disclosure-handoff.ts'
import { createUserMessage, lastAssistantStreamChunk, type TokenUsage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  AgentFlowStore,
  QINGHE_CHECKLIST_WORKFLOW_ID,
  QINGHE_CHECKLIST_WORKFLOW_VERSION,
  parseFlowRunId,
  type FlowCrashObserver,
  type FlowRunRecord,
  type QingheChecklistFlowRunner,
} from '@deepseek-ai/dsh-experimental-agent-flow'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types'
import { parseOperatorId, type OperatorId, type TargetTenantId } from './types.ts'
import { createImPromptSource } from './source.ts'
import { encodeIngressDeliveryKey, parseIngressDeliveryKey, type IngressDeliveryIdentity } from './delivery-identity.ts'
import { reconcileDelivery, type DeliveryReconciliationResult, type TenantReceiptRecord, type TenantReceiptStorage, type SessionLogSnapshot } from './storage.ts'
import { IpcAdmissionRejectedError, IpcNotAdmittedError } from './ipc.ts'
import { identifierFamilies, personKey, TaskAdmissionError, type IdentifierFamily, type VerifiedPerson } from './person-identity.ts'
import { confineTaskPath, ProjectPublishError } from './project-publication.ts'
import type { TaskAuthority, TaskCommand, TaskRecord } from './task-authority.ts'
import type { TeamExecution, TeamTaskRecord } from './team-execution.ts'
import type { ClarificationStore } from './clarification-store.ts'
import { decideRoute, taskTitle, type RouteDecision } from './conversation-route.ts'
import { recallAcceptedFact, recallQuery, selectRecallSessions, type RecallHit } from './private-recall.ts'
import { assessGroupAudience, composeGroupAudience, type GroupMembershipObservation } from './group-audience.ts'
import {
  isPersonalRecallRequest,
  isPublishedTopicReset,
  samePublishedConversation,
  type PublishedConversationTurn,
} from './published-conversation.ts'
import {
  type CloudConversationScope,
  type CloudConversationStore,
  type CloudPersonalRecallHit,
} from './cloud-conversation-store.ts'
import {
  type CloudClarificationRecord,
  type CloudClarificationStore,
} from './cloud-clarification-store.ts'
import {
  ScheduledRunExecutionError,
  type CloudScheduleOccurrenceRecord,
  type CloudScheduleOutboundOutcome,
  type CloudScheduleRecord,
  type CloudScheduleService,
  type ExecutedScheduledRunResult,
  type ProjectAgentIdentityRecord,
} from './cloud-schedule-service.ts'
import type { CloudProjectWorkspaceService } from './cloud-project-workspace.ts'
import {
  executeImProjectCoentryCommand,
  parseImProjectCoentryCommand,
} from './im-project-coentry.ts'
import {
  dingTalkPersonKey,
  type CloudDingTalkStore,
} from './cloud-dingtalk-store.ts'
import { sanitizeOutboundText } from './feishu-normalizer.ts'
import type {
  TenantRuntimeIpcHandler, SubmitDeliveryRequest, SubmitDeliveryResponse,
  GetDeliveryRequest, GetDeliveryResponse, CancelDeliveryRequest,
  CancelDeliveryResponse, GetApprovalContextRequest, GetApprovalContextResponse,
  RouteCommandRequest, RouteCommandResponse, AuthorizeResultRequest, AuthorizeResultResponse,
  SyncGroupAudienceRequest, SyncGroupAudienceResponse,
  SettleResultRequest, SettleResultResponse,
  GroupBindingChallengeRequest, GroupBindingChallengeResponse,
  ParticipantVerificationChallengeRequest, ParticipantVerificationChallengeResponse,
  StageAttachmentChunkRequest, StageAttachmentChunkResponse,
  ProjectPublicationCardDecisionRequest, ProjectPublicationCardDecisionResponse,
} from './ipc.ts'
import type { CloudArtifactStore } from './cloud-artifact-store.ts'
import { CloudProjectPublicationError, type CloudProjectPublicationService } from './cloud-project-publication.ts'
import type { CloudConnectorService } from './cloud-connector-service.ts'
import {
  parseAndConfineTaskAttachment,
  type InboundAttachmentLimitsInput,
  type TaskAttachmentIntakeOutcome,
  type TenantAttachmentStagingArea,
} from './inbound-attachments.ts'
import type { PublicationActionRequest, PublicationActionResponse } from './publication-protocol.ts'
import type { RuntimePublicationService } from './publication-runtime.ts'
import {
  isSupportedStandingTeamId,
  SUPPORTED_STANDING_TEAM_IDS,
  type DispatchTarget,
  type SupportedStandingTeamId,
} from './dispatch-target.ts'
import type { PrivateDmBindingAuthority } from './dm-binding-authority.ts'
import type { GroupDmRouter } from './group-dm-routing.ts'
import type { SelfServicePairingService } from './first-dm-pairing.ts'
import {
  availableOptionalWebToolsFromReadiness,
  resolveEffectiveSeatCapabilities,
  type CloudPhaseDReadinessSnapshot,
  type CloudProjectWorkspaceReadinessSnapshot,
  type OptionalWebCapability,
} from './cloud-release.ts'
import type { PublicationAudienceScope } from './cloud-org-schema.ts'
import {
  formatPublicWebCommandGuidance,
  parseFeishuPublicWebCommand,
  type PublishedWebTaskPermit,
} from './web-command-permit.ts'
import {
  CloudDeploymentError,
  type ActiveDeploymentState,
  type AuthenticatedOrgDevice,
  type CloudDeploymentStore,
  type DeploymentRevisionRecord,
  type FeishuGroupRecipientPolicy,
  type PinnedDeliveryRecord,
  type PinnedManifestExecution,
} from './cloud-deployment-store.ts'
import type { CloudProjectAssignmentRecord } from './cloud-project-workspace.ts'
import type {
  ScheduledDispatchController,
  ScheduledOutboundSink,
  ScheduledTargetExecutor,
} from './scheduled-dispatch.ts'

/** Tenant-owned session mapping; incoming Session IDs never select an arbitrary session. */
export interface AgentSessionProvider {
  /**
   * Load the persisted conversation mapping, or durably assign it before publishing an Agent.
   * @param conversationKey - Canonical provider/application/organization/chat/sender tuple.
   * @param operatorId - Operator authorized by this runtime's deployment configuration.
   * @param signal - Admission lifetime; stop before publishing when aborted.
   * @param reservedSessionId - Execution session reserved before this call. An existing mapping must already use it.
   * @param executionCwd - Private draft used as this session's cwd. Omit it for an ordinary route.
   * @param modelOverride - Optional provider/model route overriding the default assistant selection.
   * @returns Owned Agent for this conversation only.
   */
  getOrCreateAgent(
    conversationKey: string, operatorId: OperatorId, signal: AbortSignal,
    reservedSessionId?: SessionId, executionCwd?: string,
    modelOverride?: {
      readonly provider: string
      readonly model: string
      readonly reasoningEffort?: string | undefined
    },
  ): Promise<Agent>
  /**
   * Rotate one conversational DM mapping to a fresh SessionId without disturbing detached task runs.
   * @param conversationKey - Conversational DM key (`dm:<assistantId>:<personKey>`).
   * @param operatorId - Authorized operator identifier owning this conversation.
   * @returns Previous and new session identifiers.
   */
  rotateConversation?(
    conversationKey: string,
    operatorId: OperatorId,
  ): Promise<{ readonly previousSessionId: string | null; readonly nextSessionId: SessionId }>
  /**
   * Confirm the configured assistant profile before a bound session is created.
   * @returns Resolution when the profile is registered. Rejects before any session when it is not.
   */
  ensureAssistant?(): Promise<void>
  /**
   * Resolve only sessions owned by this runtime.
   * @param sessionId - Receipt-bound session identity.
   * @returns Persisted or live session, if owned and present.
   */
  readSessionLog(sessionId: SessionId): Promise<SessionLogSnapshot | undefined>
  /** @returns Completion after flushing all owned sessions; errors propagate. */
  flushSessions(): Promise<void>
  /**
   * Flush one owned live session.
   * A missing or detached session rejects; that rejection is not a durable close.
   * @param sessionId - Session still owned by this provider.
   * @returns Completion after the durability listeners settle.
   */
  flushSession(sessionId: SessionId): Promise<void>
}

/** Deployment-resolved runtime limits and operator authorization. */
export interface TenantRuntimeConfig {
  readonly tenantId: TargetTenantId
  readonly operatorIds: readonly OperatorId[]
  readonly shutdownTimeoutMs: number
  readonly maxActiveDeliveries: number
  readonly intakeAcknowledgements?: boolean | undefined
}

/** Private routing collaborators. Absent on a legacy runtime that has no assistant route. */
export interface PrivateRouteServices {
  readonly clarifications: ClarificationStore
  readonly conversationDirectory: string
  readonly clarificationTtlMs: number
  readonly recall: (sessionIds: readonly string[], query: string) => Promise<RecallHit | undefined>
}

type PreparedAdmission =
  | {
    readonly kind: 'task'
    readonly command: TaskCommand
    readonly route: 'new' | 'continue'
    readonly nextRequestId?: string
    readonly disableChecklistFlow?: boolean | undefined
  }
  | {
    readonly kind: 'talk'
    readonly route: 'conversation' | 'status' | 'recall' | 'clarify'
    readonly text: string
    readonly publicText?: string
    readonly audience?: 'group' | 'participant-dm'
  }
  | { readonly kind: 'queued'; readonly sessionId: string; readonly requestId: string }
  | { readonly kind: 'team'; readonly task: TeamTaskRecord; readonly prompt: string; readonly continued: boolean }
  | { readonly kind: 'group_notice'; readonly noticeText: string }

/** Immutable published-revision execution context pinned to one admitted session or spawned seat. */
export interface PinnedSessionExecution {
  readonly deliveryKey: string
  readonly taskId: string
  readonly employeeId: string
  readonly actorId: string
  readonly revisionId: string
  readonly generation: number
  readonly projectCode: string
  readonly role: 'private' | 'team-lead' | 'team-seat'
  readonly seatId: string
  readonly modelRoute: {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string | undefined
  }
  readonly allowedTools: ReadonlySet<string>
  readonly snapshotVersion: string
  readonly snapshotPath: string
  readonly draftPath: string
  readonly readableSnapshotFiles: readonly string[]
  readonly audience: 'private' | 'group'
  readonly audienceScope: PublicationAudienceScope
  readonly recipientPolicy: FeishuGroupRecipientPolicy
  readonly dmMode: 'verified_grant_only' | 'disabled'
  readonly boundGroupChatId: string | null
  readonly boundRouteId: string | null
  readonly destination: string | null
  readonly identity: IngressDeliveryIdentity
  readonly approvers: readonly VerifiedPerson[]
  readonly readers: readonly VerifiedPerson[]
  readonly person?: VerifiedPerson | undefined
  readonly webPermit?: PublishedWebTaskPermit | undefined
  readonly ownerMemberId?: string | null | undefined
  readonly conversationScope?: CloudConversationScope | undefined
  readonly topicEpoch?: number | undefined
  readonly parentDeliveryKey?: string | null | undefined
  readonly promptText?: string | undefined
  /** Distinguishes project-workspace enrolled-device assignments and project schedules from IM ingress deliveries. */
  readonly executionOrigin?: 'im' | 'project_assignment' | 'project_schedule' | undefined
  /** Dedicated least-privilege project agent execution identity UUID for `project_schedule` runs. */
  readonly executionIdentityId?: string | undefined
  /** Exact enrolled device ID owning a `project_assignment` execution. */
  readonly ownerDeviceId?: string | undefined
  /** Assignment identifier for a `project_assignment` execution. */
  readonly assignmentId?: string | undefined
  /** Immutable asset digests pinned at project-assignment admission (manifest + approved vault pins). */
  readonly pinnedAssetDigests?: ReadonlySet<string> | undefined
  /** Monotonic capability authorization sequence captured at admission. */
  readonly pinnedAuthorizationSeq?: number | undefined
  /** Monotonic membership authorization sequence captured at admission. */
  readonly pinnedMembershipAuthSeq?: number | undefined
}

/** Seat creation for a reserved Lead. The standing-team service owns the child sessions. */
export interface TeamSessionHooks {
  /**
   * Spawn the seats that this task has not recorded yet.
   * @param leadSessionId - Lead session reserved before this call.
   * @param seats - Missing seat routes and optional published seat prompts.
   * @param onSeatSpawned - Optional per-seat callback persisting progress immediately after each seat spawns.
   * @param squadIdOverride - Optional standing team identifier overriding static team configuration.
   * @returns The seat name and the session id the harness assigned.
   */
  spawnSeats(
    leadSessionId: string,
    seats: readonly { name: string; provider: string; model: string; prompt?: string | undefined }[],
    onSeatSpawned?: (seat: { readonly name: string; readonly sessionId: string }) => Promise<void>,
    squadIdOverride?: SupportedStandingTeamId,
  ): Promise<readonly { name: string; sessionId: string }[]>
  /**
   * Wait for all spawned seat sessions of this Lead to become idle and flushed before committing completion.
   * Rejects if any seat fails to settle before the configured shutdown deadline.
   * @param leadSessionId - Lead session that finished its turn.
   * @returns Resolution once every owned seat is idle and flushed.
   */
  waitForSeatsSettled?(leadSessionId: string): Promise<void>
  /**
   * Wait within the bounded pre-admission budget for the reserved Lead and its seats to become idle.
   * Throws {@link IpcNotAdmittedError} when any seat or the Lead is still initializing past the budget.
   * @param leadSessionId - Reserved Lead session being admitted.
   * @param signal - Runtime lifetime abort signal.
   * @returns Resolution once the Lead and its seats are idle and ready for prompt admission.
   */
  waitForRosterReady?(leadSessionId: string, signal?: AbortSignal): Promise<void>
  /**
   * Immediately cancel all spawned child seat agents owned by `leadSessionId`.
   * @param leadSessionId - Lead session being cancelled or suppressed.
   */
  cancelSeats?(leadSessionId: string): void
}

/** Callback dispatching an authorized resumed clarification reply to its originating IM channel. */
export type CloudClarificationDeliverySender = (input: {
  readonly clarification: CloudClarificationRecord
  readonly destinationChatId: string
  readonly destinationType: 'p2p' | 'group'
  readonly idempotencyKey: string
  readonly text: string
}) => Promise<CloudScheduleOutboundOutcome>

/** Observable result of answering and resuming a saved clarification from Desktop or CLI. */
export interface OrgClarificationAnswerOutcome {
  readonly clarification: CloudClarificationRecord
  readonly replayed: boolean
  readonly resumedDeliveryKey: string
  readonly taskId: string
  readonly sessionId: string
  readonly executionStatus: 'admitted' | 'completed' | 'failed' | 'cancelled'
  readonly resultText: string | null
  readonly deliveryStatus: 'pending' | 'sent' | 'unknown' | 'suppressed'
  readonly deliveryReceiptKind: 'none' | 'platform_message_id' | 'platform_accepted' | 'recipient_confirmed'
  readonly deliveryDestination: string | null
}

/** Optional linear Qinghe checklist Flow runtime hooks. Omitted keeps plain private task execution. */
export interface ChecklistFlowRuntimeHooks {
  readonly store: AgentFlowStore
  readonly runner: QingheChecklistFlowRunner
  readonly guidelinesFile: string
  readonly crashObserver?: FlowCrashObserver | undefined
}

interface ActiveScheduledRunBudgetState {
  readonly maxStepsPerRun: number | null
  readonly maxTokensPerRun: number | null
  stepsStarted: number
  readonly tokensByAttempt: Map<string, number>
  tokensObserved: number
  violation: {
    readonly kind: 'step' | 'token'
    readonly reason: string
  } | null
  cancelAgent?: (() => void) | undefined
}

function extractUsageTokenCount(usage: TokenUsage | undefined): number {
  if (!usage) return 0
  if (typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens)) {
    return Math.max(0, Math.trunc(usage.totalTokens))
  }
  const inp = Number.isFinite(usage.inputTokens) ? usage.inputTokens : 0
  const out = Number.isFinite(usage.outputTokens) ? usage.outputTokens : 0
  return Math.max(0, Math.trunc(inp + out))
}

/** Race-safe tenant admission using public Agent and Session methods. */
export class TenantRuntimeService implements TenantRuntimeIpcHandler {
  private readonly lifetime = new AbortController()
  private readonly admissions = new Map<string, Promise<SubmitDeliveryResponse>>()
  private readonly activeAgents = new Map<string, Agent>()
  private readonly activeFlows = new Map<string, Promise<void>>()
  private readonly completedFlowReplies = new Map<string, string>()
  private readonly reservedDeliveries = new Set<string>()
  private readonly completions = new Map<string, Promise<void>>()
  private readonly pinnedSessions = new Map<string, PinnedSessionExecution>()
  private readonly scheduledRunBudgets = new Map<string, ActiveScheduledRunBudgetState>()
  private readonly credentialScopes = new Map<string, LiveCredentialTaskScope>()
  private readonly projectAssignmentSeatSessions = new Map<string, Set<string>>()
  private readonly spawningSeatByLead = new Map<string, string>()
  private readonly dynamicGroupAudiences = new Map<string, GroupMembershipObservation>()
  private scheduledController: ScheduledDispatchController | undefined
  private pendingScheduledSink: ScheduledOutboundSink | undefined
  private detachScheduledSinkFn: (() => void) | undefined
  private selfServicePairingService: SelfServicePairingService | undefined
  private cloudDeploymentStore: CloudDeploymentStore | undefined
  private activeDeploymentState: ActiveDeploymentState | undefined
  private activeDeploymentRevision: DeploymentRevisionRecord | undefined
  private standaloneTeamHooks: TeamSessionHooks | undefined
  private dmBindingAuthority: PrivateDmBindingAuthority | undefined
  private artifactStore: CloudArtifactStore | undefined
  private projectPublication: CloudProjectPublicationService | undefined
  private attachmentStaging: TenantAttachmentStagingArea | undefined
  private attachmentLimits: InboundAttachmentLimitsInput | undefined
  private cloudConversationStore: CloudConversationStore | undefined
  private cloudClarificationStore: CloudClarificationStore | undefined
  private cloudClarificationDeliverySender: CloudClarificationDeliverySender | undefined
  private cloudGroupAudienceRefresher:
    | ((query: {
      readonly appId: string
      readonly feishuTenantId: string
      readonly chatId: string
    }) => Promise<GroupMembershipObservation>)
    | undefined
  private readonly clarificationResumptions = new Map<string, Promise<OrgClarificationAnswerOutcome>>()
  private cloudScheduleService: CloudScheduleService | undefined
  private cloudDingTalkStore: CloudDingTalkStore | undefined
  private cloudProjectWorkspaceService: CloudProjectWorkspaceService | undefined
  private readonly imSelectedProjectByConversation = new Map<string, string>()
  private cloudConnectorService: CloudConnectorService | undefined
  private lastConnectorReadiness: CloudPhaseDReadinessSnapshot | undefined
  private lastProjectReadiness: CloudProjectWorkspaceReadinessSnapshot | undefined
  private readonly publishedTurnContextByDelivery = new Map<string, {
    readonly scope: CloudConversationScope
    readonly topicEpoch: number
    readonly parentDeliveryKey: string | null
    readonly promptText: string
    readonly groupAudienceDigest: string | null
  }>()
  private isModelRouteImageQualified:
    | ((route: { readonly provider: string; readonly model: string }) => Promise<boolean> | boolean)
    | undefined
  private audienceMaxAgeMs = 60_000
  private closing?: Promise<void>
  private backgroundFailure: Error | undefined

  /**
   * @param config - Validated deployment identity, operator allowlist and shutdown deadline.
   * @param receiptStorage - Exclusively owned durable receipt domain.
   * @param agentProvider - Tenant-owned persisted conversation mapping and Agent lifecycle.
   * @param tasks - Opt-in private route. When absent, configured legacy routes keep the conversation admission path.
   * @param routes - Clarification and recall helpers for the private route.
   * @param teams - Opt-in standing roster. Absent keeps Stage 1 private admission.
   * @param teamHooks - Seat provisioner. Required when `teams` is set.
   * @param publication - Opt-in Stage 3 widened text publication service.
   * @param checklistFlow - Opt-in M3 versioned linear Qinghe checklist Flow runtime hooks.
   * @param groupDm - Opt-in M4 group-to-requester private DM router.
   */
  constructor(
    readonly config: TenantRuntimeConfig,
    private readonly receiptStorage: TenantReceiptStorage,
    private readonly agentProvider: AgentSessionProvider,
    private readonly tasks?: TaskAuthority,
    private readonly routes?: PrivateRouteServices,
    private readonly teams?: TeamExecution,
    private readonly teamHooks?: TeamSessionHooks,
    private publication?: RuntimePublicationService,
    private readonly checklistFlow?: ChecklistFlowRuntimeHooks,
    private readonly groupDm?: GroupDmRouter,
  ) {
    if (config.operatorIds.length === 0) throw new Error('Runtime requires an operator allowlist')
    if (!Number.isInteger(config.maxActiveDeliveries) || config.maxActiveDeliveries <= 0) throw new Error('Invalid active delivery limit')
    if (!Number.isInteger(config.shutdownTimeoutMs) || config.shutdownTimeoutMs <= 0 || config.shutdownTimeoutMs > 2_147_483_647) {
      throw new Error('Invalid runtime shutdown timeout')
    }
    if ((this.teams === undefined) !== (this.teamHooks === undefined)) throw new Error('Team roster requires a seat provisioner')
  }

  /** Optional opt-in M4 group-to-DM router exposed for local administration and testing. */
  get groupDmRouter(): GroupDmRouter | undefined {
    return this.groupDm
  }

  /** Optional opt-in M4 scheduled dispatch controller exposed for local administration and testing. */
  get scheduledDispatches(): ScheduledDispatchController | undefined {
    return this.scheduledController
  }

  /**
   * Attach the durable first-DM self-service pairing and owner approval service owned by this runtime.
   *
   * @param service - Reconciled self-service pairing service.
   */
  attachSelfServicePairing(service: SelfServicePairingService): void {
    this.selfServicePairingService = service
  }

  /**
   * Read the opt-in first-DM self-service pairing service when configured on this runtime.
   *
   * @returns Active self-service pairing service, or undefined when disabled.
   */
  getSelfServicePairing(): SelfServicePairingService | undefined {
    return this.selfServicePairingService
  }

  /**
   * Attach or update the runtime publication service (used when cloud deployment publication
   * is mounted alongside `adminTls`).
   *
   * @param publication - Durable manager-approved text publication service.
   */
  attachPublicationService(publication: RuntimePublicationService): void {
    this.publication = publication
  }

  /**
   * Read the active runtime publication service when configured.
   *
   * @returns Runtime publication service or undefined.
   */
  getPublicationService(): RuntimePublicationService | undefined {
    return this.publication
  }

  /**
   * Attach the tenant-owned cloud deployment store so each admitted delivery pins its active
   * revision, generation, and snapshot version atomically at admission time.
   *
   * @param store - Sole-writer tenant cloud deployment store.
   */
  attachCloudDeploymentStore(store: CloudDeploymentStore): void {
    this.cloudDeploymentStore = store
  }

  /**
   * Read the attached tenant cloud deployment store when enabled on this runtime.
   *
   * @returns Active cloud deployment store, or undefined when disabled.
   */
  getCloudDeploymentStore(): CloudDeploymentStore | undefined {
    return this.cloudDeploymentStore
  }

  /**
   * Attach Phase D connector service for manifest v5 effective tool resolution and
   * delivery-time recipient readability verification of referenced business records.
   *
   * @param connectorService - Durable Phase D connector service.
   */
  attachCloudConnectorService(connectorService: CloudConnectorService | undefined): void {
    this.cloudConnectorService = connectorService
  }

  /**
   * Read the attached Phase D connector service when configured.
   *
   * @returns Attached Phase D connector service or undefined.
   */
  getCloudConnectorService(): CloudConnectorService | undefined {
    return this.cloudConnectorService
  }

  /**
   * Attach Phase B task artifact store, distinct project-publication service, bounded
   * attachment staging area, and image-capable model route qualifier.
   *
   * @param services - Phase B tenant runtime services.
   */
  attachPhaseBServices(services: {
    readonly artifactStore?: CloudArtifactStore | undefined
    readonly projectPublication?: CloudProjectPublicationService | undefined
    readonly attachmentStaging?: TenantAttachmentStagingArea | undefined
    readonly attachmentLimits?: InboundAttachmentLimitsInput | undefined
    readonly isModelRouteImageQualified?:
      | ((route: { readonly provider: string; readonly model: string }) => Promise<boolean> | boolean)
      | undefined
  }): void {
    this.artifactStore = services.artifactStore
    this.projectPublication = services.projectPublication
    this.attachmentStaging = services.attachmentStaging
    this.attachmentLimits = services.attachmentLimits
    this.isModelRouteImageQualified = services.isModelRouteImageQualified
  }

  private resolveScheduledRunBudget(
    sessionId: string | undefined,
    parentSessionId?: string,
  ): ActiveScheduledRunBudgetState | undefined {
    if (sessionId !== undefined) {
      const direct = this.scheduledRunBudgets.get(sessionId)
      if (direct !== undefined) return direct
    }
    if (parentSessionId !== undefined) {
      return this.scheduledRunBudgets.get(parentSessionId)
    }
    return undefined
  }

  /**
   * Enforce per-run step and token ceilings BEFORE a scheduled AgentLoop step begins.
   *
   * @param sessionId - Current agent session ID.
   * @param parentSessionId - Optional parent session ID for standing-team seat sessions.
   * @returns Allow decision or ceiling-exceeded denial reason.
   */
  checkScheduledRunPreStep(
    sessionId: string | undefined,
    parentSessionId?: string,
  ): { readonly allowed: true } | { readonly allowed: false; readonly reason: string } {
    const budget = this.resolveScheduledRunBudget(sessionId, parentSessionId)
    if (!budget) return { allowed: true }
    if (budget.violation !== null) {
      budget.cancelAgent?.()
      return { allowed: false, reason: budget.violation.reason }
    }
    if (budget.maxTokensPerRun !== null && budget.tokensObserved > budget.maxTokensPerRun) {
      budget.violation = {
        kind: 'token',
        reason: `TOKEN_CEILING_EXCEEDED: Scheduled execution used ${budget.tokensObserved} tokens (ceiling ${budget.maxTokensPerRun})`,
      }
      budget.cancelAgent?.()
      return { allowed: false, reason: budget.violation.reason }
    }
    const nextStep = budget.stepsStarted + 1
    if (budget.maxStepsPerRun !== null && nextStep > budget.maxStepsPerRun) {
      budget.violation = {
        kind: 'step',
        reason: `STEP_CEILING_EXCEEDED: Scheduled execution attempted step ${nextStep} (ceiling ${budget.maxStepsPerRun})`,
      }
      budget.cancelAgent?.()
      return { allowed: false, reason: budget.violation.reason }
    }
    budget.stepsStarted = nextStep
    return { allowed: true }
  }

  /**
   * Enforce per-run step and token ceilings BEFORE any tool (including side-effecting project
   * tools) executes inside a scheduled run.
   *
   * @param sessionId - Current agent session ID.
   * @param parentSessionId - Optional parent session ID for standing-team seat sessions.
   * @returns Allow decision or ceiling-exceeded denial reason.
   */
  checkScheduledRunPreTool(
    sessionId: string | undefined,
    parentSessionId?: string,
  ): { readonly allowed: true } | { readonly allowed: false; readonly reason: string } {
    const budget = this.resolveScheduledRunBudget(sessionId, parentSessionId)
    if (!budget) return { allowed: true }
    if (budget.violation !== null) {
      budget.cancelAgent?.()
      return { allowed: false, reason: budget.violation.reason }
    }
    if (budget.maxTokensPerRun !== null && budget.tokensObserved > budget.maxTokensPerRun) {
      budget.violation = {
        kind: 'token',
        reason: `TOKEN_CEILING_EXCEEDED: Scheduled execution used ${budget.tokensObserved} tokens (ceiling ${budget.maxTokensPerRun})`,
      }
      budget.cancelAgent?.()
      return { allowed: false, reason: budget.violation.reason }
    }
    // Executing a tool on the final permitted step requires an additional post-tool step to finish;
    // deny BEFORE executing side effects so maxStepsPerRun is strictly enforced in-flight.
    if (budget.maxStepsPerRun !== null && budget.stepsStarted >= budget.maxStepsPerRun) {
      budget.violation = {
        kind: 'step',
        reason: `STEP_CEILING_EXCEEDED: Scheduled execution reached step ceiling (${budget.maxStepsPerRun}) before tool execution`,
      }
      budget.cancelAgent?.()
      return { allowed: false, reason: budget.violation.reason }
    }
    return { allowed: true }
  }

  /**
   * Observe live assistant-stream usage frames for an active scheduled run and cancel in-flight
   * immediately when `maxTokensPerRun` is exceeded.
   *
   * @param sessionId - Current agent session ID.
   * @param parentSessionId - Optional parent session ID for standing-team seat sessions.
   * @param frame - Assistant stream publication emitted by AgentLoop.
   */
  recordScheduledRunStreamFrame(
    sessionId: string | undefined,
    parentSessionId: string | undefined,
    frame: AssistantStreamFrame,
  ): void {
    const budget = this.resolveScheduledRunBudget(sessionId, parentSessionId)
    if (!budget) return
    if (frame.type !== 'chunk' || frame.chunk.type !== 'usage') return
    const attemptKey = String(frame.attemptId)
    const count = extractUsageTokenCount(frame.chunk.usage)
    const prior = budget.tokensByAttempt.get(attemptKey) ?? 0
    if (count > prior) {
      budget.tokensByAttempt.set(attemptKey, count)
      let total = 0
      for (const value of budget.tokensByAttempt.values()) total += value
      budget.tokensObserved = total
    }
    if (
      budget.violation === null
      && budget.maxTokensPerRun !== null
      && budget.tokensObserved > budget.maxTokensPerRun
    ) {
      budget.violation = {
        kind: 'token',
        reason: `TOKEN_CEILING_EXCEEDED: Scheduled execution used ${budget.tokensObserved} tokens (ceiling ${budget.maxTokensPerRun})`,
      }
      budget.cancelAgent?.()
    }
  }

  /**
   * Read the attached Phase B artifact store when enabled on this runtime.
   *
   * @returns Active cloud artifact store, or undefined.
   */
  getCloudArtifactStore(): CloudArtifactStore | undefined {
    return this.artifactStore
  }

  /**
   * Read the attached Phase B project publication service when enabled on this runtime.
   *
   * @returns Active project publication service, or undefined.
   */
  getCloudProjectPublicationService(): CloudProjectPublicationService | undefined {
    return this.projectPublication
  }

  /**
   * Attach Phase C durable conversation/recall and follow-up clarification stores.
   *
   * @param services - Phase C conversation and clarification stores.
   */
  attachPhaseCConversationAndClarification(services: {
    readonly conversationStore?: CloudConversationStore | undefined
    readonly clarificationStore?: CloudClarificationStore | undefined
  }): void {
    this.cloudConversationStore = services.conversationStore
    this.cloudClarificationStore = services.clarificationStore
  }

  /**
   * Read the attached Phase C conversation and recall store when configured.
   *
   * @returns Attached conversation store or `undefined`.
   */
  getCloudConversationStore(): CloudConversationStore | undefined {
    return this.cloudConversationStore
  }

  /**
   * Attach an outbound IM channel sender used after an authorized Desktop/CLI clarification
   * resumption completes, so delivery settles independently of task execution.
   *
   * @param sender - Channel outbound dispatcher backed by ingress durable pre-send tracking.
   */
  attachCloudClarificationDeliverySender(sender: CloudClarificationDeliverySender | undefined): void {
    this.cloudClarificationDeliverySender = sender
  }

  /**
   * Attach a live Feishu group membership refresher routed to ingress so Desktop/CLI-answered
   * group clarifications re-check live membership before admission, resumption, and delivery.
   *
   * @param refresher - Live group membership observation query, or `undefined` to clear.
   */
  attachCloudGroupAudienceRefresher(
    refresher:
      | ((query: {
        readonly appId: string
        readonly feishuTenantId: string
        readonly chatId: string
      }) => Promise<GroupMembershipObservation>)
      | undefined,
  ): void {
    this.cloudGroupAudienceRefresher = refresher
  }

  /**
   * Read the attached Phase C clarification store when configured.
   *
   * @returns Attached clarification store or `undefined`.
   */
  getCloudClarificationStore(): CloudClarificationStore | undefined {
    return this.cloudClarificationStore
  }

  /**
   * Attach the Phase C tenant-owned lifecycle-managed cloud schedule service.
   *
   * @param scheduleService - Tenant-owned `CloudScheduleService`.
   */
  attachCloudScheduleService(scheduleService: CloudScheduleService | undefined): void {
    this.cloudScheduleService = scheduleService
  }

  /**
   * Read the attached Phase C cloud schedule service when configured.
   *
   * @returns Attached schedule service or `undefined`.
   */
  getCloudScheduleService(): CloudScheduleService | undefined {
    return this.cloudScheduleService
  }

  /**
   * Attach the Phase C tenant-owned DingTalk route, challenge, and participant grant store.
   *
   * @param dingTalkStore - Sole-writer `CloudDingTalkStore`.
   */
  attachCloudDingTalkStore(dingTalkStore: CloudDingTalkStore | undefined): void {
    this.cloudDingTalkStore = dingTalkStore
  }

  /**
   * Read the attached Phase C DingTalk store when configured.
   *
   * @returns Attached DingTalk store or `undefined`.
   */
  getCloudDingTalkStore(): CloudDingTalkStore | undefined {
    return this.cloudDingTalkStore
  }

  /**
   * Attach the sole Linux P1/P2 `CloudProjectWorkspaceService` so verified IM group co-entry
   * commands and scheduled project runs update the same Plan board, Assets vault, and Activity feed.
   *
   * @param workspaceService - Sole transactional Linux project workspace service.
   */
  attachCloudProjectWorkspaceService(workspaceService: CloudProjectWorkspaceService | undefined): void {
    this.cloudProjectWorkspaceService = workspaceService
  }

  /**
   * Read the attached `CloudProjectWorkspaceService` when configured.
   *
   * @returns Attached project workspace service or `undefined`.
   */
  getCloudProjectWorkspaceService(): CloudProjectWorkspaceService | undefined {
    return this.cloudProjectWorkspaceService
  }

  /**
   * Synchronize a scheduled occurrence's durable delivery settlement onto its matching task record
   * in `CloudArtifactStore` so Desktop and CLI display consistent execution vs delivery status.
   *
   * @param occurrence - Settled or reconciled scheduled occurrence record.
   */
  async syncScheduledOccurrenceDeliveryToArtifact(occurrence: CloudScheduleOccurrenceRecord): Promise<void> {
    if (!this.artifactStore || !occurrence.taskId) return
    const mappedDeliveryStatus: 'pending' | 'sent' | 'unknown' | 'suppressed' = occurrence.deliveryStatus === 'sent'
      || occurrence.deliveryStatus === 'platform_accepted'
      ? 'sent'
      : occurrence.deliveryStatus === 'uncertain'
        ? 'unknown'
        : occurrence.deliveryStatus === 'suppressed' || occurrence.deliveryStatus === 'failed'
          ? 'suppressed'
          : 'pending'
    await this.artifactStore.recordTaskDeliverySettlement(occurrence.deliveryKey, {
      deliveryStatus: mappedDeliveryStatus,
      deliveryMessageId: occurrence.sentMessageId,
      deliveryReceiptKind: occurrence.deliveryReceiptKind,
      recipientConfirmedAt: occurrence.recipientConfirmedAt,
    })
  }

  /**
   * Look up the active live credential task scope for a pinned session (or spawned seat).
   *
   * @param sessionId - Session identifier to inspect.
   * @param parentSessionId - Optional parent session identifier for standing-team child seats.
   * @returns Active {@link LiveCredentialTaskScope}, or undefined outside a scoped cloud run.
   */
  resolveCredentialScopeForSession(
    sessionId: string,
    parentSessionId?: string,
  ): LiveCredentialTaskScope | undefined {
    const pinned = this.resolvePinnedSession(sessionId, parentSessionId)
    if (pinned === undefined) return undefined
    return this.credentialScopes.get(pinned.deliveryKey)
  }

  /**
   * Compute the deterministic delivery key namespace for a private project-workspace assignment,
   * strictly disjoint from IM ingress delivery keys and legacy shared chat.
   *
   * @param tenantId - Owning tenant identifier.
   * @param projectCode - Project code.
   * @param assignmentId - Idempotent assignment identifier.
   * @returns Canonical project-assignment delivery key.
   */
  static projectAssignmentDeliveryKey(tenantId: string, projectCode: string, assignmentId: string): string {
    return `project-assignment:${tenantId}:${projectCode}:${assignmentId}`
  }

  /**
   * Execute one admitted private single-employee or qualified standing-team project assignment
   * through the real resident Agent, tool runtime, standing-team provisioner, and model adapters.
   *
   * Preserves the legacy IM `current` pointer and publication/approval paths, pins genuinely
   * private task state and seat model routes, enforces a `cloud_project` credential task scope,
   * and re-verifies live authorization before dispatch, before model transmission, on every tool,
   * and before result acceptance.
   *
   * @param input - Admitted assignment, authenticated caller device, isolated drafts directory, and abort signal.
   * @returns Real model output summary, isolated session ID, executed tool names, and spawned seat IDs.
   */
  async executeProjectAssignment(input: {
    readonly assignment: CloudProjectAssignmentRecord
    readonly device: AuthenticatedOrgDevice
    readonly projectDraftsDir: string
    readonly signal: AbortSignal
  }): Promise<{
    readonly resultSummary: string
    readonly sessionId: string
    readonly executedTools: readonly string[]
    readonly spawnedSeatSessionIds: readonly string[]
  }> {
    if (!this.cloudDeploymentStore) {
      throw new TaskAdmissionError('insufficient-identity', 'Cloud deployment store is not configured')
    }
    const operatorId = this.config.operatorIds[0]
    if (operatorId === undefined) {
      throw new Error('Runtime operator allowlist is empty')
    }
    const { assignment, device, signal } = input
    signal.throwIfAborted()
    const deliveryKey = TenantRuntimeService.projectAssignmentDeliveryKey(
      assignment.tenantId,
      assignment.projectCode,
      assignment.assignmentId,
    )
    const resolver = this.cloudDeploymentStore.getAuthorizationResolver()
    const preAuth = resolver.authorizeAccess({
      point: 'admission',
      caller: {
        kind: 'device',
        tenantId: device.tenantId,
        memberId: device.memberId,
        deviceId: device.deviceId,
        verifiedPerson: device.feishuPerson ?? null,
        isHostAdmin: device.role === 'admin',
      },
      projectCode: assignment.projectCode,
      revisionId: assignment.pinnedRevisionId,
      deliveryKey,
      audience: 'private',
      requireProjectMembership: true,
      requirePrivateOwner: true,
      serverOwnedTask: {
        taskId: assignment.taskId,
        deliveryKey,
        tenantId: assignment.tenantId,
        projectCode: assignment.projectCode,
        revisionId: assignment.pinnedRevisionId,
        ownerMemberId: assignment.ownerMemberId,
        ownerPersonKey: assignment.ownerPersonKey,
        pinnedAuthorizationSeq: assignment.pinnedAuthorizationSeq,
        pinnedMembershipAuthSeq: assignment.pinnedMembershipAuthSeq,
      },
    })
    if (!preAuth.allowed) {
      throw new TaskAdmissionError('revoked', preAuth.reason)
    }

    const durablePin = await this.cloudDeploymentStore.pinProjectAssignmentDelivery({
      deliveryKey,
      taskId: assignment.taskId,
      revisionId: assignment.pinnedRevisionId,
      targetGeneration: assignment.pinnedTargetGeneration,
      ownerMemberId: assignment.ownerMemberId,
      ownerPersonKey: assignment.ownerPersonKey,
    })
    const webReadiness = await this.cloudDeploymentStore.resolveWebReadiness()
    const connectorReadiness = await this.cloudDeploymentStore.resolveConnectorReadiness()
    const projectReadiness = await this.cloudDeploymentStore.resolveProjectReadiness()
    if (connectorReadiness !== undefined) this.lastConnectorReadiness = connectorReadiness
    if (projectReadiness !== undefined) this.lastProjectReadiness = projectReadiness

    const pinnedSpec = this.cloudDeploymentStore.resolvePinnedExecution(durablePin, {
      audience: 'private',
      ...(webReadiness !== undefined ? { webReadiness } : {}),
      ...(projectReadiness !== undefined ? { projectReadiness } : {}),
    })
    if (!pinnedSpec) {
      throw new TaskAdmissionError('revoked', `Pinned revision '${assignment.pinnedRevisionId}' is unavailable`)
    }
    const isTeam = pinnedSpec.manifest.dispatchTarget.kind === 'standing_team'
    if (assignment.targetKind === 'standing_team' && !isTeam) {
      throw new TaskAdmissionError('grant-mismatch', `Revision '${assignment.pinnedRevisionId}' is not a standing_team`)
    }
    if (assignment.targetKind === 'employee' && isTeam) {
      throw new TaskAdmissionError('grant-mismatch', `Revision '${assignment.pinnedRevisionId}' is not a single employee`)
    }

    const readableSnapshotFiles = resolvePublishedReadableFiles(pinnedSpec, 'private')
    const effectiveResolution = resolveEffectiveSeatCapabilities({
      manifestVersion: pinnedSpec.manifest.manifestVersion,
      sourceKind: pinnedSpec.manifest.sourceKind,
      seat: pinnedSpec.leadSeat,
      role: isTeam ? 'team-lead' : 'private',
      audience: 'private',
      ...(webReadiness !== undefined ? { availableOptionalTools: availableOptionalWebToolsFromReadiness(webReadiness) } : {}),
      disabledCapabilities: this.cloudDeploymentStore.listDisabledCapabilities(pinnedSpec.manifest.target.id),
      revisionApprovedAtSeq: pinnedSpec.revision.approvedAtSeq ?? null,
      ...(webReadiness !== undefined ? { groupWebGrantsSupported: webReadiness.groupWebGrantsSupported } : {}),
      ...(connectorReadiness !== undefined ? { connectorReadiness } : {}),
      ...(projectReadiness !== undefined ? { projectReadiness } : {}),
      disabledProjectCapabilities: this.cloudDeploymentStore.listDisabledProjectCapabilities(
        pinnedSpec.manifest.target.id,
        pinnedSpec.projectCode,
      ),
      ...(this.cloudConnectorService !== undefined
        ? {
          disabledConnectorCapabilities: this.cloudConnectorService.listDisabledConnectorCapabilities(pinnedSpec.manifest.target.id),
          revisionApprovedAtConnectorSeq: this.cloudConnectorService.getRevisionApprovedAtConnectorSeq(pinnedSpec.revisionId),
        }
        : {}),
    })

    const rawDraftPath = join(input.projectDraftsDir, assignment.assignmentId.replaceAll(/[^a-zA-Z0-9._-]/g, '_'))
    await mkdir(rawDraftPath, { recursive: true, mode: 0o700 })
    const draftPath = await realpath(rawDraftPath)
    const reservedSessionId = deterministicPublishedSessionId(pinnedSpec.revisionId, assignment.taskId)
    const assignmentRequestId = deterministicPublishedRequestUuid('project-assignment', assignment.key)
    const pinnedAssetDigests = new Set<string>(assignment.pinnedAssetDigests.map(d => d.toLowerCase()))
    const syntheticIdentity: IngressDeliveryIdentity = {
      provider: 'feishu',
      appId: `project-hub:${assignment.tenantId}`,
      tenantId: assignment.tenantId,
      chatId: `project:${assignment.projectCode}:${assignment.ownerDeviceId}`,
      chatType: 'p2p',
      senderId: assignment.ownerMemberId,
      eventId: assignment.taskId,
    }
    const leadExec: PinnedSessionExecution = {
      deliveryKey,
      taskId: assignment.taskId,
      employeeId: pinnedSpec.manifest.target.id,
      actorId: assignment.ownerPersonKey ?? `member:${assignment.ownerMemberId}`,
      ownerMemberId: assignment.ownerMemberId,
      ownerDeviceId: assignment.ownerDeviceId,
      assignmentId: assignment.assignmentId,
      executionOrigin: 'project_assignment',
      pinnedAssetDigests,
      pinnedAuthorizationSeq: assignment.pinnedAuthorizationSeq,
      pinnedMembershipAuthSeq: assignment.pinnedMembershipAuthSeq,
      revisionId: pinnedSpec.revisionId,
      generation: pinnedSpec.generation,
      projectCode: pinnedSpec.projectCode,
      role: isTeam ? 'team-lead' : 'private',
      seatId: pinnedSpec.leadSeat.seatId,
      modelRoute: {
        provider: pinnedSpec.leadSeat.modelRoute.provider,
        model: pinnedSpec.leadSeat.modelRoute.model,
        ...(pinnedSpec.leadSeat.modelRoute.reasoningEffort !== undefined
          ? { reasoningEffort: pinnedSpec.leadSeat.modelRoute.reasoningEffort }
          : {}),
      },
      allowedTools: effectiveResolution.effectiveTools,
      snapshotVersion: pinnedSpec.snapshotVersion,
      snapshotPath: pinnedSpec.snapshotPath,
      draftPath,
      readableSnapshotFiles,
      audience: 'private',
      audienceScope: pinnedSpec.audienceScope,
      recipientPolicy: 'dm_only',
      dmMode: pinnedSpec.dmMode,
      boundGroupChatId: null,
      boundRouteId: null,
      destination: null,
      identity: syntheticIdentity,
      approvers: pinnedSpec.approvers,
      readers: pinnedSpec.readers,
      ...(device.feishuPerson !== null ? { person: device.feishuPerson } : {}),
    }

    const allowedModelCredRefs = [...new Set(
      pinnedSpec.manifest.seats.map(seat => seat.modelCredentialRef).filter(ref => ref.length > 0),
    )]
    const credScope = createCredentialTaskScope({
      taskId: assignment.taskId,
      mode: 'cloud_project',
      allowedRefs: allowedModelCredRefs,
      explicitLocalConfirmedRefs: allowedModelCredRefs,
    })
    this.credentialScopes.set(deliveryKey, credScope)
    const spawnedSeatIds = new Set<string>()
    this.projectAssignmentSeatSessions.set(deliveryKey, spawnedSeatIds)

    let activeAgent: Agent | undefined
    const onAbort = () => {
      credScope.transitionToCollaboration('Project assignment aborted or revoked')
      if (activeAgent !== undefined) {
        activeAgent.cancel({ kind: 'user' })
        const hooks = this.teamHooks ?? this.standaloneTeamHooks
        hooks?.cancelSeats?.(activeAgent.session.id)
      }
    }
    signal.addEventListener('abort', onAbort, { once: true })

    try {
      return await credScope.run(async () => {
        if (this.artifactStore !== undefined) {
          await this.artifactStore.recordTaskAdmitted({
            taskId: assignment.taskId,
            deliveryKey,
            tenantId: assignment.tenantId,
            projectCode: assignment.projectCode,
            employeeId: pinnedSpec.manifest.target.id,
            revisionId: pinnedSpec.revisionId,
            generation: pinnedSpec.generation,
            snapshotVersion: pinnedSpec.snapshotVersion,
            title: assignment.prompt.slice(0, 120),
            ownerPersonKey: leadExec.actorId,
            ownerMemberId: assignment.ownerMemberId,
            originAudience: 'private',
            boundGroupChatId: null,
            recipientPolicy: 'dm_only',
            deliveryChannel: 'feishu',
          })
        }

        // Pin BEFORE creating Agent so agent/created, limitAssistantTools, and tools/pre-execute enforce pinned tools.
        this.pinnedSessions.set(reservedSessionId, leadExec)
        const agent = await this.agentProvider.getOrCreateAgent(
          `cloud-project-assignment:${assignment.tenantId}:${assignment.projectCode}:${assignment.assignmentId}`,
          operatorId,
          signal,
          reservedSessionId,
          draftPath,
          leadExec.modelRoute,
        )
        activeAgent = agent
        this.pinnedSessions.set(agent.session.id, leadExec)
        signal.throwIfAborted()

        if (isTeam) {
          const teamTarget = pinnedSpec.manifest.dispatchTarget
          if (teamTarget.kind !== 'standing_team' || !isSupportedStandingTeamId(teamTarget.teamId)) {
            throw new TaskAdmissionError(
              'grant-mismatch',
              `Unsupported standing team '${teamTarget.kind === 'standing_team' ? teamTarget.teamId : 'unknown'}'`,
            )
          }
          const hooks = this.teamHooks ?? this.standaloneTeamHooks
          if (!hooks) {
            throw new TaskAdmissionError(
              'insufficient-identity',
              'Standing team provisioner is not available on this Linux runtime',
            )
          }
          const publishedSeats = [...pinnedSpec.seatMap.values()].map(seat => ({
            name: seat.seatId,
            provider: seat.modelRoute.provider,
            model: seat.modelRoute.model,
            ...(seat.prompt.trim() !== '' ? { prompt: seat.prompt } : {}),
          }))
          await hooks.spawnSeats(
            agent.session.id,
            publishedSeats,
            (spawned) => {
              spawnedSeatIds.add(spawned.sessionId)
              this.registerPinnedSeatSession(agent.session.id, spawned.name, spawned.sessionId)
              return Promise.resolve()
            },
            teamTarget.teamId,
          )
          await hooks.waitForRosterReady?.(agent.session.id, signal)
        }

        // Check durable session log BEFORE followup so retries/crash recovery NEVER execute a duplicate turn!
        const existingLog = await this.agentProvider.readSessionLog(agent.session.id)
        const alreadyLogged = promptIsLogged(existingLog, assignmentRequestId)
        if (!alreadyLogged) {
          const syntheticRequest: SubmitDeliveryRequest = {
            id: assignmentRequestId,
            type: 'submit_delivery',
            deliveryKey,
            requestId: assignmentRequestId,
            operatorId,
            sessionId: agent.session.id,
            prompt: [
              `project-assignment-id:${assignment.assignmentId}`,
              ...(assignment.planItemId !== null ? [`plan-item-id:${assignment.planItemId}`] : []),
              `pinned-asset-digests:${assignment.pinnedAssetDigests.join(',') || 'none'}`,
              assignment.prompt,
            ].join('\n'),
            deploymentGeneration: pinnedSpec.generation,
          }
          const promptText = await buildPublishedPrompt(
            pinnedSpec,
            syntheticRequest,
            draftPath,
            'private',
            readableSnapshotFiles,
            [],
            effectiveResolution.effectiveTools,
            effectiveResolution.effectiveWebCapabilities,
            false,
          )
          // Re-verify live authorization immediately before admitting & dispatching to the model!
          const preDispatchAuth = this.verifyLivePinnedTaskAccess(leadExec)
          if (!preDispatchAuth.allowed) {
            throw new TaskAdmissionError('revoked', preDispatchAuth.reason)
          }
          signal.throwIfAborted()
          const receipt = await this.receiptStorage.recordAdmitting({
            deliveryKey,
            sessionId: agent.session.id,
            requestId: assignmentRequestId,
            operatorId,
          })
          this.activeAgents.set(deliveryKey, agent)
          agent.followup(createUserMessage({
            content: [{ type: 'text', text: promptText }],
            source: createImPromptSource(brandString<SessionRequestId>(receipt.requestId)),
          }))
          const admitted = this.receiptStorage.markAdmitted(deliveryKey)
          const completion = this.finishDelivery(deliveryKey, agent, admitted)
          this.completions.set(deliveryKey, completion)
          await admitted
          await completion
        } else {
          // Prompt was already durably logged before a crash or concurrent retry: await settlement if running.
          const existingCompletion = this.completions.get(deliveryKey)
          if (existingCompletion !== undefined) {
            await existingCompletion
          } else {
            await agent.whenIdle()
            await this.persistSettlement(deliveryKey, agent)
          }
        }

        // Re-verify live authorization BEFORE accepting and returning results!
        signal.throwIfAborted()
        const postAuth = this.verifyLivePinnedTaskAccess(leadExec)
        if (!postAuth.allowed) {
          throw new TaskAdmissionError('revoked', postAuth.reason)
        }
        const finalReceipt = this.receiptStorage.getReceipt(deliveryKey)
        if (!finalReceipt || finalReceipt.status !== 'completed') {
          throw new Error(finalReceipt?.error ?? 'Project assignment execution did not complete')
        }
        const executedTools = await this.collectExecutedToolsForSessions([agent.session.id, ...spawnedSeatIds])
        return {
          resultSummary: finalReceipt.resultText ?? '',
          sessionId: agent.session.id,
          executedTools,
          spawnedSeatSessionIds: [...spawnedSeatIds],
        }
      })
    } finally {
      signal.removeEventListener('abort', onAbort)
      this.credentialScopes.delete(deliveryKey)
      this.projectAssignmentSeatSessions.delete(deliveryKey)
    }
  }

  /**
   * Reconcile the durable receipt and Session log for a project assignment after process restart
   * so startup crash recovery never replays an already-logged turn and recovers completed results cleanly.
   *
   * @param assignment - Persisted project assignment record in non-terminal state.
   * @returns Durable execution state (`not_started`, `completed`, `failed`, or `interrupted`).
   */
  async reconcileProjectAssignmentExecution(assignment: CloudProjectAssignmentRecord): Promise<
    | { readonly kind: 'not_started' }
    | { readonly kind: 'completed'; readonly resultSummary: string; readonly sessionId: string; readonly executedTools: readonly string[] }
    | { readonly kind: 'failed'; readonly error: string; readonly sessionId: string }
    | { readonly kind: 'interrupted'; readonly sessionId: string }
  > {
    const deliveryKey = TenantRuntimeService.projectAssignmentDeliveryKey(
      assignment.tenantId,
      assignment.projectCode,
      assignment.assignmentId,
    )
    const receipt = this.receiptStorage.getReceipt(deliveryKey)
    const expectedSessionId = receipt?.sessionId
      ?? deterministicPublishedSessionId(assignment.pinnedRevisionId, assignment.taskId)
    const log = await this.agentProvider.readSessionLog(SessionId(expectedSessionId))
    if (receipt === undefined) {
      const requestId = deterministicPublishedRequestUuid('project-assignment', assignment.key)
      if (promptIsLogged(log, requestId)) {
        return { kind: 'interrupted', sessionId: expectedSessionId }
      }
      return { kind: 'not_started' }
    }
    if (receipt.status === 'completed') {
      const executedTools = await this.collectExecutedToolsForSessions([receipt.sessionId])
      return {
        kind: 'completed',
        resultSummary: receipt.resultText ?? '',
        sessionId: receipt.sessionId,
        executedTools,
      }
    }
    if (receipt.status === 'failed' || receipt.status === 'cancelled') {
      return {
        kind: 'failed',
        error: receipt.error ?? (receipt.status === 'cancelled' ? 'Cancelled' : 'Execution failed'),
        sessionId: receipt.sessionId,
      }
    }
    if (log !== undefined) {
      const reconciled = reconcileDelivery(receipt, log)
      if (reconciled.state === 'completed') {
        await this.receiptStorage.markCompleted(deliveryKey, reconciled.resultText ?? undefined)
        const executedTools = await this.collectExecutedToolsForSessions([receipt.sessionId])
        return {
          kind: 'completed',
          resultSummary: reconciled.resultText ?? '',
          sessionId: receipt.sessionId,
          executedTools,
        }
      }
      if (reconciled.state === 'failed' || reconciled.state === 'cancelled') {
        const errText = reconciled.state === 'failed' ? (reconciled.error ?? 'Execution failed') : 'Execution cancelled'
        if (reconciled.state === 'failed') await this.receiptStorage.markFailed(deliveryKey, errText)
        else await this.receiptStorage.markCancelled(deliveryKey)
        return { kind: 'failed', error: errText, sessionId: receipt.sessionId }
      }
      if (promptIsLogged(log, receipt.requestId)) {
        return { kind: 'interrupted', sessionId: receipt.sessionId }
      }
    }
    return { kind: 'not_started' }
  }

  /**
   * Immediately cancel a running project assignment's live Lead Agent, spawned child seats,
   * and credential task scope.
   *
   * @param assignment - Assignment being cancelled, revoked, or withdrawn.
   */
  cancelProjectAssignmentExecution(assignment: Pick<CloudProjectAssignmentRecord, 'tenantId' | 'projectCode' | 'assignmentId'>): void {
    const deliveryKey = TenantRuntimeService.projectAssignmentDeliveryKey(
      assignment.tenantId,
      assignment.projectCode,
      assignment.assignmentId,
    )
    const scope = this.credentialScopes.get(deliveryKey)
    if (scope !== undefined) {
      scope.transitionToCollaboration('Project assignment cancelled or revoked')
    }
    const agent = this.activeAgents.get(deliveryKey)
    if (agent !== undefined) {
      agent.cancel({ kind: 'user' })
      const hooks = this.teamHooks ?? this.standaloneTeamHooks
      hooks?.cancelSeats?.(agent.session.id)
    }
  }

  private async collectExecutedToolsForSessions(sessionIds: readonly string[]): Promise<readonly string[]> {
    const seen = new Set<string>()
    for (const sid of sessionIds) {
      const log = await this.agentProvider.readSessionLog(SessionId(sid)).catch(() => undefined)
      if (!log) continue
      for (const event of log.events) {
        if (event.type === 'tool/call') {
          seen.add(event.data.name)
        }
      }
    }
    return [...seen]
  }

  /**
   * Execute one scheduled occurrence against the currently authorized published revision
   * (`agent`, `standing_team`, or versioned `flow`), pinning an isolated session and recording
   * its task progress in `CloudArtifactStore` before outbound delivery runs.
   *
   * @param input - Schedule record, canonical occurrence/delivery keys, and verified revision/generation.
   * @returns Executed task ID, session ID, and rendered reply text for outbound delivery.
   */
  async executePublishedScheduledRun(input: {
    readonly schedule: CloudScheduleRecord
    readonly occurrenceKey: string
    readonly deliveryKey: string
    readonly occurrenceAt: string
    readonly revisionId: string
    readonly generation: number
    readonly executionIdentity?: ProjectAgentIdentityRecord | undefined
    readonly maxStepsPerRun?: number | undefined
    readonly maxTokensPerRun?: number | undefined
    readonly attemptNumber?: number | undefined
    readonly signal?: AbortSignal | undefined
  }): Promise<ExecutedScheduledRunResult> {
    input.signal?.throwIfAborted()
    if (!this.cloudDeploymentStore) {
      throw new TaskAdmissionError('insufficient-identity', 'Cloud deployment store is not configured')
    }
    const operatorId = this.config.operatorIds[0]
    if (operatorId === undefined) {
      throw new Error('Runtime operator allowlist is empty')
    }
    const revision = this.cloudDeploymentStore.getRevision(input.revisionId)
    if (!revision || (revision.revokedAt !== undefined && revision.revokedAt !== null)) {
      throw new TaskAdmissionError('revoked', `Published revision '${input.revisionId}' is revoked or missing`)
    }
    if (input.executionIdentity !== undefined) {
      const targetId = revision.manifest?.target.id
      if (targetId !== undefined && this.cloudDeploymentStore.isTargetWithdrawn(revision.projectCode, targetId, revision.revisionId)) {
        throw new TaskAdmissionError('revoked', `Published target '${targetId}' on project '${revision.projectCode}' has been withdrawn`)
      }
    }
    const boundGroupChatId = input.schedule.recipient.destinationType === 'group'
      ? input.schedule.recipient.destinationChatId
      : null
    const activeGroupRoute = boundGroupChatId !== null
      ? this.cloudDeploymentStore.listBoundGroupRoutes().find(route => (
        route.enabled
        && route.disabledAt === null
        && route.projectCode === revision.projectCode
        && route.appId === input.schedule.recipient.appId
        && route.chatId === boundGroupChatId
      ))
      : undefined
    if (
      boundGroupChatId !== null
      && input.schedule.recipient.channel === 'feishu'
      && this.cloudGroupAudienceRefresher !== undefined
    ) {
      try {
        const refreshed = await this.cloudGroupAudienceRefresher({
          appId: input.schedule.recipient.appId,
          feishuTenantId: input.schedule.recipient.enterpriseId,
          chatId: boundGroupChatId,
        })
        this.dynamicGroupAudiences.set(boundGroupChatId, refreshed)
      } catch {
        this.dynamicGroupAudiences.delete(boundGroupChatId)
      }
    }
    const syntheticPin: PinnedDeliveryRecord = {
      deliveryKey: input.deliveryKey,
      taskId: input.occurrenceKey,
      tenantId: this.config.tenantId,
      revisionId: revision.revisionId,
      generation: input.generation,
      projectCode: revision.projectCode,
      snapshotVersion: revision.snapshotVersion,
      snapshotPath: revision.snapshotPath,
      groupReadable: activeGroupRoute?.groupReadable ?? revision.manifest?.desiredAudience.groupReadable ?? false,
      boundGroupChatId,
      ...(activeGroupRoute !== undefined ? { boundRouteId: activeGroupRoute.routeId } : {}),
      requesterDmChatId: input.schedule.recipient.destinationType === 'p2p' ? input.schedule.recipient.destinationChatId : null,
      pinnedAt: input.occurrenceAt,
    }
    const pinnedSpec = this.cloudDeploymentStore.resolvePinnedExecution(syntheticPin)
    if (!pinnedSpec) {
      throw new TaskAdmissionError('revoked', `Published revision '${input.revisionId}' cannot be resolved for scheduled run`)
    }
    const audience: 'private' | 'group' = input.schedule.recipient.destinationType === 'group' ? 'group' : 'private'
    const readableSnapshotFiles = resolvePublishedReadableFiles(pinnedSpec, audience)
    const isTeam = pinnedSpec.manifest.dispatchTarget.kind === 'standing_team'
    const webReadiness = await this.cloudDeploymentStore.resolveWebReadiness()
    const connectorReadiness = await this.cloudDeploymentStore.resolveConnectorReadiness()
    const projectReadiness = await this.cloudDeploymentStore.resolveProjectReadiness()
    if (connectorReadiness !== undefined) this.lastConnectorReadiness = connectorReadiness
    if (projectReadiness !== undefined) this.lastProjectReadiness = projectReadiness
    const effectiveResolution = resolveEffectiveSeatCapabilities({
      manifestVersion: pinnedSpec.manifest.manifestVersion,
      sourceKind: pinnedSpec.manifest.sourceKind,
      seat: pinnedSpec.leadSeat,
      role: isTeam ? 'team-lead' : 'private',
      audience,
      ...(webReadiness !== undefined ? { availableOptionalTools: availableOptionalWebToolsFromReadiness(webReadiness) } : {}),
      disabledCapabilities: this.cloudDeploymentStore.listDisabledCapabilities(pinnedSpec.manifest.target.id),
      revisionApprovedAtSeq: pinnedSpec.revision.approvedAtSeq ?? null,
      ...(webReadiness !== undefined ? { groupWebGrantsSupported: webReadiness.groupWebGrantsSupported } : {}),
      ...(connectorReadiness !== undefined ? { connectorReadiness } : {}),
      ...(projectReadiness !== undefined ? { projectReadiness } : {}),
      disabledProjectCapabilities: this.cloudDeploymentStore.listDisabledProjectCapabilities(
        pinnedSpec.manifest.target.id,
        pinnedSpec.projectCode,
      ),
      ...(this.cloudConnectorService !== undefined
        ? {
          disabledConnectorCapabilities: this.cloudConnectorService.listDisabledConnectorCapabilities(pinnedSpec.manifest.target.id),
          revisionApprovedAtConnectorSeq: this.cloudConnectorService.getRevisionApprovedAtConnectorSeq(pinnedSpec.revisionId),
        }
        : {}),
    })
    const rawDraftPath = deterministicPublishedDraftPath(
      this.cloudDeploymentStore.getPublishRoot(),
      pinnedSpec.revisionId,
      input.occurrenceKey,
    )
    await mkdir(rawDraftPath, { recursive: true, mode: 0o700 })
    const draftPath = await realpath(rawDraftPath)
    let parsedSenderId = input.schedule.recipient.personKey
    let parsedSenderFamily: IdentifierFamily | undefined
    try {
      const tuple: unknown = JSON.parse(input.schedule.recipient.personKey)
      if (
        Array.isArray(tuple)
        && tuple.length === 5
        && typeof tuple[3] === 'string'
        && typeof tuple[4] === 'string'
        && tuple[4].length > 0
      ) {
        const fam = identifierFamilies.find(f => f === tuple[3])
        if (fam !== undefined) {
          parsedSenderFamily = fam
          parsedSenderId = tuple[4]
        }
      }
    } catch {
      // Non-JSON personKey (for example, legacy DingTalk staff ID) falls back to raw senderId.
    }
    const identity: IngressDeliveryIdentity = {
      provider: input.schedule.recipient.channel,
      appId: input.schedule.recipient.appId,
      tenantId: input.schedule.recipient.enterpriseId,
      chatId: input.schedule.recipient.destinationChatId,
      chatType: audience === 'group' ? 'group' : 'p2p',
      senderId: parsedSenderId,
      ...(parsedSenderFamily !== undefined ? { senderFamily: parsedSenderFamily } : {}),
      eventId: input.occurrenceKey,
    }
    const attemptNumber = input.attemptNumber ?? 1
    const attemptDeliveryKey = attemptNumber > 1
      ? `${input.deliveryKey}:attempt:${attemptNumber}`
      : input.deliveryKey
    const attemptSessionSeed = attemptNumber > 1
      ? `${input.occurrenceKey}:attempt:${attemptNumber}`
      : input.occurrenceKey
    const reservedSessionId = deterministicPublishedSessionId(pinnedSpec.revisionId, attemptSessionSeed)
    const identityAllowedTools = input.executionIdentity !== undefined
      ? new Set(
        [...effectiveResolution.effectiveTools].filter(
          toolName => !toolName.startsWith('project_') || input.executionIdentity?.allowedTools.includes(
            toolName as ProjectAgentIdentityRecord['allowedTools'][number],
          ) === true,
        ),
      )
      : effectiveResolution.effectiveTools
    const leadExec: PinnedSessionExecution = {
      deliveryKey: attemptDeliveryKey,
      taskId: input.occurrenceKey,
      employeeId: pinnedSpec.manifest.target.id,
      actorId: input.executionIdentity !== undefined
        ? `project-agent:${input.executionIdentity.identityId}`
        : input.schedule.recipient.personKey,
      ownerMemberId: input.executionIdentity !== undefined
        ? null
        : input.schedule.recipient.memberId,
      revisionId: pinnedSpec.revisionId,
      generation: input.generation,
      projectCode: pinnedSpec.projectCode,
      role: isTeam ? 'team-lead' : 'private',
      seatId: pinnedSpec.leadSeat.seatId,
      modelRoute: {
        provider: pinnedSpec.leadSeat.modelRoute.provider,
        model: pinnedSpec.leadSeat.modelRoute.model,
        ...(pinnedSpec.leadSeat.modelRoute.reasoningEffort !== undefined
          ? { reasoningEffort: pinnedSpec.leadSeat.modelRoute.reasoningEffort }
          : {}),
      },
      allowedTools: identityAllowedTools,
      snapshotVersion: pinnedSpec.snapshotVersion,
      snapshotPath: pinnedSpec.snapshotPath,
      draftPath,
      readableSnapshotFiles,
      audience,
      audienceScope: pinnedSpec.audienceScope,
      recipientPolicy: pinnedSpec.recipientPolicy,
      dmMode: pinnedSpec.dmMode,
      boundGroupChatId,
      boundRouteId: activeGroupRoute?.routeId ?? null,
      destination: input.schedule.recipient.destinationChatId,
      identity,
      approvers: pinnedSpec.approvers,
      readers: pinnedSpec.readers,
      ...(input.executionIdentity !== undefined
        ? {
          executionOrigin: 'project_schedule' as const,
          executionIdentityId: input.executionIdentity.identityId,
        }
        : {}),
    }
    if (this.artifactStore !== undefined) {
      await this.artifactStore.recordTaskAdmitted({
        taskId: input.occurrenceKey,
        deliveryKey: input.deliveryKey,
        tenantId: pinnedSpec.revision.tenantId,
        projectCode: pinnedSpec.projectCode,
        employeeId: pinnedSpec.manifest.target.id,
        revisionId: pinnedSpec.revisionId,
        generation: input.generation,
        snapshotVersion: pinnedSpec.snapshotVersion,
        title: `[定时] ${input.schedule.title}`,
        ownerPersonKey: input.schedule.recipient.personKey,
        ownerMemberId: input.schedule.recipient.memberId,
        originAudience: audience,
        boundGroupChatId,
        recipientPolicy: pinnedSpec.recipientPolicy,
        deliveryChannel: input.schedule.recipient.channel,
      })
    }
    const budgetState: ActiveScheduledRunBudgetState = {
      maxStepsPerRun: typeof input.maxStepsPerRun === 'number' && Number.isFinite(input.maxStepsPerRun) && input.maxStepsPerRun > 0
        ? Math.trunc(input.maxStepsPerRun)
        : null,
      maxTokensPerRun: typeof input.maxTokensPerRun === 'number' && Number.isFinite(input.maxTokensPerRun) && input.maxTokensPerRun > 0
        ? Math.trunc(input.maxTokensPerRun)
        : null,
      stepsStarted: 0,
      tokensByAttempt: new Map<string, number>(),
      tokensObserved: 0,
      violation: null,
    }
    this.pinnedSessions.set(reservedSessionId, leadExec)
    this.scheduledRunBudgets.set(reservedSessionId, budgetState)
    const agent = await this.agentProvider.getOrCreateAgent(
      `cloud-schedule:${input.schedule.scheduleRuleId}:${attemptSessionSeed}`,
      operatorId,
      this.lifetime.signal,
      reservedSessionId,
      draftPath,
      leadExec.modelRoute,
    )
    this.pinnedSessions.set(agent.session.id, leadExec)
    this.scheduledRunBudgets.set(agent.session.id, budgetState)
    budgetState.cancelAgent = () => {
      try {
        agent.cancel({ kind: 'user' })
      } catch (_cancelErr) {
        // Agent already settled or closed.
      }
    }
    const collectRunUsage = async (): Promise<{ readonly stepsUsed: number; readonly tokensUsed: number }> => {
      let logSteps = 0
      let logTokens = 0
      try {
        await this.agentProvider.flushSessions()
        const logSnap = await this.agentProvider.readSessionLog(agent.session.id)
        if (logSnap) {
          logSteps = logSnap.events.filter(ev => ev.type === 'step/start').length
          for (const ev of logSnap.events) {
            if (ev.type === 'assistant/message') {
              logTokens += extractUsageTokenCount(ev.data.usage)
            } else if (ev.type === 'assistant/attempt') {
              const attemptUsage = lastAssistantStreamChunk(ev.data.stream, 'usage')
              if (attemptUsage !== undefined) {
                logTokens += extractUsageTokenCount(attemptUsage.usage)
              }
            }
          }
        }
      } catch (_logErr) {
        // Fall back to live observed budget counters when log inspection fails.
      }
      return {
        stepsUsed: Math.max(logSteps, budgetState.stepsStarted),
        tokensUsed: Math.max(logTokens, budgetState.tokensObserved),
      }
    }
    const cleanupBudget = () => {
      this.scheduledRunBudgets.delete(reservedSessionId)
      this.scheduledRunBudgets.delete(agent.session.id)
    }
    try {
      if (pinnedSpec.manifest.dispatchTarget.kind === 'standing_team') {
        const teamTarget = pinnedSpec.manifest.dispatchTarget
        if (!isSupportedStandingTeamId(teamTarget.teamId)) {
          throw new TaskAdmissionError(
            'grant-mismatch',
            `Unsupported standing team '${teamTarget.teamId}' (supported: ${SUPPORTED_STANDING_TEAM_IDS.join(', ')})`,
          )
        }
        const hooks = this.teamHooks ?? this.standaloneTeamHooks
        if (!hooks) {
          throw new TaskAdmissionError(
            'insufficient-identity',
            'Standing team provisioner is not available for scheduled team revision',
          )
        }
        const publishedSeats = [...pinnedSpec.seatMap.values()].map(seat => ({
          name: seat.seatId,
          provider: seat.modelRoute.provider,
          model: seat.modelRoute.model,
          ...(seat.prompt.trim() !== '' ? { prompt: seat.prompt } : {}),
        }))
        await hooks.spawnSeats(
          agent.session.id,
          publishedSeats,
          (spawned) => {
            this.registerPinnedSeatSession(agent.session.id, spawned.name, spawned.sessionId)
            return Promise.resolve()
          },
          teamTarget.teamId,
        )
        await hooks.waitForRosterReady?.(agent.session.id, this.lifetime.signal)
      }
      if (pinnedSpec.manifest.dispatchTarget.kind === 'flow') {
        if (!this.checklistFlow) {
          throw new TaskAdmissionError(
            'insufficient-identity',
            'Declarative workflow runner is not available for scheduled flow revision',
          )
        }
        const flowTarget = pinnedSpec.manifest.dispatchTarget
        if (flowTarget.workflowId !== QINGHE_CHECKLIST_WORKFLOW_ID || flowTarget.workflowVersion !== QINGHE_CHECKLIST_WORKFLOW_VERSION) {
          throw new TaskAdmissionError(
            'grant-mismatch',
            `Unsupported workflow target '${flowTarget.workflowId}@${flowTarget.workflowVersion}'`,
          )
        }
        const runId = deterministicPublishedFlowRunId(attemptSessionSeed)
        const runOutDir = join(draftPath, 'flow-runs', runId)
        const scheduledRequestId = deterministicPublishedRequestUuid('cloud-schedule', attemptSessionSeed)
        const receipt = await this.receiptStorage.recordAdmitting({
          deliveryKey: attemptDeliveryKey,
          sessionId: agent.session.id,
          requestId: scheduledRequestId,
          operatorId,
          executionMode: 'checklist_flow',
        })
        await this.receiptStorage.markAdmitted(attemptDeliveryKey)
        await this.artifactStore?.recordTaskWorkflowState(input.occurrenceKey, {
          workflowRunId: runId,
          workflowStep: 'snapshot_inventory',
          workflowState: 'running',
        })
        const outcome = await this.checklistFlow.runner.start({
          runId,
          deliveryKey: attemptDeliveryKey,
          taskId: input.occurrenceKey,
          projectCode: pinnedSpec.projectCode,
          snapshotVersion: pinnedSpec.snapshotVersion,
          snapshotPath: pinnedSpec.snapshotPath,
          guidelinesFile: pinnedSpec.manifest.guidelinesFile,
          runOutDir,
          personKey: input.schedule.recipient.personKey,
          prompt: input.schedule.prompt,
          agent,
          promptSource: createImPromptSource(brandString<SessionRequestId>(receipt.requestId)),
          signal: this.lifetime.signal,
        })
        await this.settleFlowOutcome(attemptDeliveryKey, receipt, outcome)
        const usage = await collectRunUsage()
        if (budgetState.violation !== null) {
          throw new ScheduledRunExecutionError(budgetState.violation.reason, {
            stepsUsed: usage.stepsUsed,
            tokensUsed: usage.tokensUsed,
            ceilingExceeded: budgetState.violation.kind,
          })
        }
        if (outcome.status !== 'completed') {
          throw new ScheduledRunExecutionError(outcome.reason, usage)
        }
        return {
          taskId: input.occurrenceKey,
          sessionId: agent.session.id,
          replyText: outcome.finalMarkdown,
          stepsUsed: Math.max(1, usage.stepsUsed),
          tokensUsed: usage.tokensUsed,
        }
      }
      const scheduledRequestId = deterministicPublishedRequestUuid('cloud-schedule', attemptSessionSeed)
      const syntheticRequest: SubmitDeliveryRequest = {
        id: scheduledRequestId,
        type: 'submit_delivery',
        deliveryKey: attemptDeliveryKey,
        requestId: scheduledRequestId,
        operatorId,
        sessionId: agent.session.id,
        prompt: input.schedule.prompt,
        deploymentGeneration: input.generation,
      }
      const text = await buildPublishedPrompt(
        pinnedSpec,
        syntheticRequest,
        draftPath,
        audience,
        readableSnapshotFiles,
        [],
        effectiveResolution.effectiveTools,
        effectiveResolution.effectiveWebCapabilities,
        false,
      )
      const receipt = await this.receiptStorage.recordAdmitting({
        deliveryKey: attemptDeliveryKey,
        sessionId: agent.session.id,
        requestId: scheduledRequestId,
        operatorId,
      })
      const onAbort = () => {
        budgetState.cancelAgent?.()
      }
      input.signal?.addEventListener('abort', onAbort, { once: true })
      if (input.signal?.aborted) {
        onAbort()
        throw new TaskAdmissionError('revoked', 'Scheduled execution aborted before model dispatch')
      }
      this.activeAgents.set(attemptDeliveryKey, agent)
      agent.followup(createUserMessage({
        content: [{ type: 'text', text }],
        source: createImPromptSource(brandString<SessionRequestId>(receipt.requestId)),
      }))
      const admitted = this.receiptStorage.markAdmitted(attemptDeliveryKey)
      const completion = this.finishDelivery(attemptDeliveryKey, agent, admitted)
      this.completions.set(attemptDeliveryKey, completion)
      try {
        await admitted
        await completion
      } finally {
        input.signal?.removeEventListener('abort', onAbort)
      }
      const usage = await collectRunUsage()
      if (budgetState.violation !== null) {
        throw new ScheduledRunExecutionError(budgetState.violation.reason, {
          stepsUsed: usage.stepsUsed,
          tokensUsed: usage.tokensUsed,
          ceilingExceeded: budgetState.violation.kind,
        })
      }
      if (input.signal?.aborted) {
        throw new ScheduledRunExecutionError('Scheduled execution aborted during run', usage)
      }
      const finalReceipt = this.receiptStorage.getReceipt(attemptDeliveryKey)
      if (!finalReceipt || finalReceipt.status !== 'completed') {
        throw new ScheduledRunExecutionError(
          finalReceipt?.error ?? 'Scheduled execution did not complete',
          usage,
        )
      }
      return {
        taskId: input.occurrenceKey,
        sessionId: agent.session.id,
        replyText: finalReceipt.resultText ?? '已完成本次定时任务。',
        stepsUsed: Math.max(1, usage.stepsUsed),
        tokensUsed: usage.tokensUsed,
      }
    } finally {
      cleanupBudget()
    }
  }

  /**
   * Re-verify live connector record readability for EVERY recipient of a scheduled run right
   * before outbound delivery (including crash-resumed pending occurrences). Fails closed and
   * suppresses delivery if any referenced Feishu Base record is revoked, denied, or unverifiable,
   * or if a scheduled group's live membership cannot be verified.
   *
   * @param input - Schedule definition and completed pending occurrence.
   * @returns Allow verdict or concrete suppression reason.
   */
  async verifyPublishedScheduledDelivery(input: {
    readonly schedule: CloudScheduleRecord
    readonly occurrence: CloudScheduleOccurrenceRecord
  }): Promise<{ readonly allowed: true } | { readonly allowed: false; readonly reason: string }> {
    const taskId = input.occurrence.taskId ?? input.occurrence.occurrenceKey
    const taskRec = this.artifactStore?.getTask(taskId)
      ?? this.artifactStore?.findTaskByDeliveryKey(input.occurrence.deliveryKey)
    const extraSourceRefs = taskRec?.sourceRefs ?? []
    const hasConnectorSourceRef = extraSourceRefs.some(ref => ref.startsWith('connector:'))
    if (this.cloudConnectorService === undefined) {
      if (hasConnectorSourceRef) {
        const reason = 'Phase D connector service is unavailable to verify scheduled delivery record references'
        if (this.artifactStore !== undefined) {
          await this.artifactStore.recordTaskDeliverySettlement(input.occurrence.deliveryKey, {
            deliveryStatus: 'suppressed',
            deliveryMessageId: null,
            deliveryDestination: null,
            deliveryReceiptKind: 'none',
            recipientConfirmedAt: null,
          })
        }
        return { allowed: false, reason }
      }
      return { allowed: true }
    }

    const existingRefs = [
      ...this.cloudConnectorService.listTaskRecordRefs({ deliveryKey: input.occurrence.deliveryKey }),
      ...this.cloudConnectorService.listTaskRecordRefs({ taskId }),
    ]
    if (existingRefs.length === 0 && !hasConnectorSourceRef) {
      return { allowed: true }
    }

    const audience: 'private' | 'group' = input.schedule.recipient.destinationType === 'group' ? 'group' : 'private'
    let recipients: { readonly memberId: string | null; readonly personKey: string }[]
    if (audience === 'group') {
      let observation: GroupMembershipObservation | undefined
      if (this.cloudGroupAudienceRefresher !== undefined && input.schedule.recipient.channel === 'feishu') {
        try {
          observation = await this.cloudGroupAudienceRefresher({
            appId: input.schedule.recipient.appId,
            feishuTenantId: input.schedule.recipient.enterpriseId,
            chatId: input.schedule.recipient.destinationChatId,
          })
          this.dynamicGroupAudiences.set(input.schedule.recipient.destinationChatId, observation)
        } catch {
          observation = undefined
        }
      } else {
        const cached = this.dynamicGroupAudiences.get(input.schedule.recipient.destinationChatId)
        if (
          cached !== undefined
          && cached.complete
          && Number.isFinite(Date.parse(cached.observedAt))
          && Date.now() - Date.parse(cached.observedAt) <= this.audienceMaxAgeMs
        ) {
          observation = cached
        }
      }
      if (observation === undefined || !observation.complete || observation.members.length === 0) {
        const reason = 'Scheduled group delivery referencing Feishu Base records suppressed: live group membership could not be verified'
        if (this.artifactStore !== undefined) {
          await this.artifactStore.recordTaskDeliverySettlement(input.occurrence.deliveryKey, {
            deliveryStatus: 'suppressed',
            deliveryMessageId: null,
            deliveryDestination: null,
            deliveryReceiptKind: 'none',
            recipientConfirmedAt: null,
          })
        }
        return { allowed: false, reason }
      }
      recipients = observation.members.map(pk => ({ memberId: null, personKey: pk }))
    } else {
      recipients = [{
        memberId: input.schedule.recipient.memberId,
        personKey: input.schedule.recipient.personKey,
      }]
    }

    const occurrenceRevisionId = input.occurrence.revisionId
    if (occurrenceRevisionId === null) {
      const reason = 'Scheduled occurrence lacks a pinned revision ID for connector record reference verification'
      if (this.artifactStore !== undefined) {
        await this.artifactStore.recordTaskDeliverySettlement(input.occurrence.deliveryKey, {
          deliveryStatus: 'suppressed',
          deliveryMessageId: null,
          deliveryDestination: null,
          deliveryReceiptKind: 'none',
          recipientConfirmedAt: null,
        })
      }
      return { allowed: false, reason }
    }

    const verdict = await this.cloudConnectorService.verifyTaskRecordRefsForDelivery({
      deliveryKey: input.occurrence.deliveryKey,
      taskId,
      revisionId: occurrenceRevisionId,
      employeeId: input.schedule.employeeId,
      projectCode: input.schedule.projectCode,
      audience,
      recipients,
      extraSourceRefs,
    })
    if (!verdict.allowed) {
      if (this.artifactStore !== undefined) {
        await this.artifactStore.recordTaskDeliverySettlement(input.occurrence.deliveryKey, {
          deliveryStatus: 'suppressed',
          deliveryMessageId: null,
          deliveryDestination: null,
          deliveryReceiptKind: 'none',
          recipientConfirmedAt: null,
        })
      }
      return { allowed: false, reason: verdict.reason }
    }
    return { allowed: true }
  }

  /**
   * Persist a durable follow-up clarification from a live published session (`ask_user_question`),
   * updating the task's clarification state before the asking turn concludes.
   *
   * @param input - Live pinned session, asking delivery key, tool call ID, question text, and optional choices.
   * @returns Persisted pending clarification record.
   */
  async recordPublishedClarificationQuestion(input: {
    readonly pinned: PinnedSessionExecution
    readonly sessionId: string
    readonly callId?: string | null | undefined
    readonly questionText: string
    readonly options?: readonly { readonly label: string; readonly description?: string | undefined }[] | undefined
    readonly ttlMs?: number | undefined
  }): Promise<CloudClarificationRecord> {
    if (!this.cloudClarificationStore) {
      throw new TaskAdmissionError('insufficient-identity', 'Published clarification store is not configured')
    }
    const { pinned } = input
    const live = this.verifyLivePinnedTaskAccess(pinned)
    if (!live.allowed) {
      throw new TaskAdmissionError('revoked', live.reason)
    }
    const record = await this.cloudClarificationStore.createPending({
      tenantId: this.config.tenantId,
      projectCode: pinned.projectCode,
      taskId: pinned.taskId,
      deliveryKey: pinned.deliveryKey,
      sessionId: input.sessionId,
      employeeId: pinned.employeeId,
      revisionId: pinned.revisionId,
      generation: pinned.generation,
      channel: pinned.identity.provider,
      appId: pinned.identity.appId,
      enterpriseId: pinned.identity.tenantId,
      chatId: pinned.identity.chatId,
      chatType: pinned.audience === 'group' ? 'group' : 'p2p',
      askerPersonKey: pinned.actorId,
      askerMemberId: pinned.ownerMemberId ?? null,
      callId: input.callId ?? null,
      questionText: input.questionText,
      options: input.options,
      ttlMs: input.ttlMs,
    })
    if (this.artifactStore !== undefined) {
      await this.artifactStore.recordTaskClarificationState(pinned.taskId, {
        clarificationStatus: 'pending',
        pendingClarificationId: record.clarificationId,
        executionStatus: 'admitted',
      })
    }
    return record
  }

  /**
   * Re-evaluate live org membership, project authorization, revision non-revocation,
   * and originating channel participant/route restrictions for a saved clarification.
   */
  private evaluateClarificationLiveGrant(
    record: CloudClarificationRecord,
    memberId: string,
  ):
    | {
      readonly allowed: true
      readonly pinnedSpec: NonNullable<ReturnType<CloudDeploymentStore['resolvePinnedExecution']>>
      readonly identity: IngressDeliveryIdentity
      readonly authorizedImDestination: {
        readonly destinationChatId: string
        readonly destinationType: 'p2p' | 'group'
      } | null
      readonly requesterDmChatId: string | null
    }
    | { readonly allowed: false; readonly reason: string } {
    if (!this.cloudDeploymentStore) {
      return { allowed: false, reason: 'Cloud deployment store is not configured' }
    }
    const member = this.cloudDeploymentStore.listActiveOrgMembers().find(m => m.memberId === memberId)
    if (!member || !member.authorizedProjects.includes(record.projectCode)) {
      return { allowed: false, reason: 'Member no longer has active authorization on this project' }
    }
    const revision = this.cloudDeploymentStore.getRevision(record.revisionId)
    if (
      !revision
      || (revision.revokedAt !== undefined && revision.revokedAt !== null)
      || (revision.status === 'failed' && revision.lastError?.startsWith('Revoked before binary rollback') === true)
    ) {
      return { allowed: false, reason: 'Pinned revision has been revoked' }
    }
    const originalPin = this.cloudDeploymentStore.getPinnedDelivery(record.deliveryKey)
    const pinnedSpec = originalPin ? this.cloudDeploymentStore.resolvePinnedExecution(originalPin) : undefined
    if (!pinnedSpec) {
      return { allowed: false, reason: 'Original task revision is no longer available to resume' }
    }
    const identity = parseIngressDeliveryKey(record.deliveryKey)
    const audience: 'private' | 'group' = record.chatType === 'group' ? 'group' : 'private'

    if (record.channel === 'dingtalk') {
      const dtStore = this.cloudDingTalkStore
      const dtRoute = dtStore?.getRouteConfig() ?? null
      if (!dtStore || !dtRoute || !dtRoute.enabled) {
        return { allowed: false, reason: 'DingTalk channel route is disabled or no longer configured' }
      }
      const verdict = dtStore.evaluateLiveAccess({
        projectCode: record.projectCode,
        clientId: record.appId,
        corpId: record.enterpriseId,
        conversationId: record.chatId,
        senderId: identity.senderId,
        chatType: record.chatType,
        isOrgMemberActive: (mId, pCode) => this.cloudDeploymentStore?.listActiveOrgMembers().some(
          m => m.memberId === mId && m.authorizedProjects.includes(pCode),
        ) ?? false,
      })
      if (!verdict.allowed) {
        return { allowed: false, reason: verdict.reason }
      }
      let authorizedImDestination: { readonly destinationChatId: string; readonly destinationType: 'p2p' | 'group' } | null = null
      if (dtRoute.proactiveDeliveryQualified) {
        if (record.chatType === 'p2p') {
          authorizedImDestination = { destinationChatId: record.chatId, destinationType: 'p2p' }
        } else if (verdict.recipientPolicy === 'group_reply' && dtRoute.allowGroupOriginalReply) {
          authorizedImDestination = { destinationChatId: record.chatId, destinationType: 'group' }
        } else if (verdict.requesterDmChatId) {
          authorizedImDestination = { destinationChatId: verdict.requesterDmChatId, destinationType: 'p2p' }
        }
      }
      return {
        allowed: true,
        pinnedSpec,
        identity,
        authorizedImDestination,
        requesterDmChatId: verdict.requesterDmChatId,
      }
    }

    if (audience === 'private' && pinnedSpec.dmMode === 'disabled') {
      return { allowed: false, reason: 'Direct message delivery is disabled for this published revision' }
    }
    const publishedAllowlist = [...pinnedSpec.readers, ...pinnedSpec.approvers]
    const hasStaticTaskAuthorityGrant = this.tasks !== undefined
      && pinnedSpec.projectCode === this.tasks.route.projectCode
      && this.tasks.grantKeys().includes(record.askerPersonKey)
    const liveAuth = this.cloudDeploymentStore.evaluateLivePublishedParticipantAuthorization({
      revisionId: pinnedSpec.revisionId,
      projectCode: pinnedSpec.projectCode,
      audienceScope: pinnedSpec.audienceScope,
      audience,
      publishedAllowlist,
      boundGroupChatId: pinnedSpec.pin.boundGroupChatId ?? pinnedSpec.boundRoute?.chatId ?? null,
      boundRouteId: pinnedSpec.boundRoute?.routeId ?? null,
      identity,
      hasStaticTaskAuthorityGrant,
    })
    if (!liveAuth.allowed) {
      return { allowed: false, reason: liveAuth.reason }
    }
    if (audience === 'group') {
      const activeGroup = this.cloudDeploymentStore.listBoundGroupRoutes().find(route => (
        route.enabled
        && route.disabledAt === null
        && route.projectCode === record.projectCode
        && route.appId === record.appId
        && route.chatId === record.chatId
      ))
      if (!activeGroup) {
        return { allowed: false, reason: `Bound Feishu group '${record.chatId}' is disabled or no longer active` }
      }
      if (pinnedSpec.recipientPolicy === 'group_reply') {
        const currentGroupReplyEnabled = activeGroup.recipientPolicy === 'group_reply'
          && (!pinnedSpec.groupReadable || activeGroup.groupReadable)
        if (!currentGroupReplyEnabled) {
          return {
            allowed: false,
            reason: `Direct group result delivery is not enabled for bound Feishu group '${record.chatId}'`,
          }
        }
        const access = assessGroupAudience(
          composeGroupAudience(this.dynamicGroupAudiences.get(record.chatId), true),
          this.effectivePublishedGrantKeys(pinnedSpec),
          Date.now(),
          this.audienceMaxAgeMs,
        )
        if (!access.ok) {
          return { allowed: false, reason: access.reason }
        }
      } else if (pinnedSpec.recipientPolicy === 'approved_snapshot_to_group') {
        if (!pinnedSpec.groupReadable || !activeGroup.groupReadable) {
          return {
            allowed: false,
            reason: `Group-readable snapshot policy is not enabled for bound Feishu group '${record.chatId}'`,
          }
        }
        const access = assessGroupAudience(
          composeGroupAudience(this.dynamicGroupAudiences.get(record.chatId), pinnedSpec.groupReadable),
          this.effectivePublishedGrantKeys(pinnedSpec),
          Date.now(),
          this.audienceMaxAgeMs,
        )
        if (!access.ok) {
          return { allowed: false, reason: access.reason }
        }
      }
    }
    let authorizedImDestination: { readonly destinationChatId: string; readonly destinationType: 'p2p' | 'group' } | null = null
    if (record.chatType === 'p2p') {
      authorizedImDestination = { destinationChatId: record.chatId, destinationType: 'p2p' }
    } else if (pinnedSpec.recipientPolicy === 'group_reply') {
      authorizedImDestination = { destinationChatId: record.chatId, destinationType: 'group' }
    } else if (liveAuth.participantGrant?.dmChatId) {
      authorizedImDestination = { destinationChatId: liveAuth.participantGrant.dmChatId, destinationType: 'p2p' }
    }
    return {
      allowed: true,
      pinnedSpec,
      identity,
      authorizedImDestination,
      requesterDmChatId: liveAuth.participantGrant?.dmChatId ?? null,
    }
  }

  private async refreshClarificationGroupAudienceIfNeeded(record: CloudClarificationRecord): Promise<void> {
    if (record.channel !== 'feishu' || record.chatType !== 'group') return
    if (!this.cloudDeploymentStore || this.cloudGroupAudienceRefresher === undefined) return
    const originalPin = this.cloudDeploymentStore.getPinnedDelivery(record.deliveryKey)
    const pinnedSpec = originalPin ? this.cloudDeploymentStore.resolvePinnedExecution(originalPin) : undefined
    if (!pinnedSpec) return
    if (pinnedSpec.recipientPolicy !== 'group_reply' && pinnedSpec.recipientPolicy !== 'approved_snapshot_to_group') {
      return
    }
    const activeGroup = this.cloudDeploymentStore.listBoundGroupRoutes().find(route => (
      route.enabled
      && route.disabledAt === null
      && route.projectCode === record.projectCode
      && route.appId === record.appId
      && route.chatId === record.chatId
    ))
    if (!activeGroup) return
    const feishuTenantId = activeGroup.feishuTenantId ?? record.enterpriseId
    try {
      const refreshed = await this.cloudGroupAudienceRefresher({
        appId: record.appId,
        feishuTenantId,
        chatId: record.chatId,
      })
      this.dynamicGroupAudiences.set(record.chatId, refreshed)
    } catch {
      // Fail closed when live Feishu group membership cannot be established.
      this.dynamicGroupAudiences.set(record.chatId, {
        complete: false,
        members: [],
        observedAt: new Date().toISOString(),
      })
    }
  }

  private currentGroupAudienceDigestForChat(chatId: string): string | null {
    const observation = this.dynamicGroupAudiences.get(chatId)
    if (observation === undefined) return null
    return createHash('sha256').update(JSON.stringify([...observation.members].sort())).digest('hex')
  }

  private buildClarificationTurnQuestion(
    record: CloudClarificationRecord,
    initialPrompt: string | undefined,
    taskTitleText: string | undefined,
  ): string {
    const base = (initialPrompt ?? taskTitleText ?? record.questionText).trim()
    const answer = (record.answerText ?? '').trim()
    if (answer === '') return base
    if (base === '' || base === answer) return answer
    return `${base}\n${answer}`
  }

  private async recordPublishedSettledConversationTurn(params: {
    readonly deliveryKey: string
    readonly initialDeliveryKey?: string | undefined
    readonly taskId: string
    readonly sessionId: string
    readonly scope: CloudConversationScope
    readonly projectCode: string
    readonly revisionId: string
    readonly generation: number
    readonly snapshotVersion: string
    readonly topicEpoch: number
    readonly question: string
    readonly reply: string
    readonly sourceRefs: readonly string[]
    readonly sourceFileDigests: Readonly<Record<string, string>>
    readonly replyMessageId: string | null
    readonly parentDeliveryKey: string | null
    readonly hasPrivateMaterial: boolean
    readonly groupAudienceDigest: string | null
  }): Promise<void> {
    if (this.cloudConversationStore === undefined) return
    if (isPublishedTopicReset(params.question)) return
    await this.cloudConversationStore.recordSettledTurn({
      deliveryKey: params.deliveryKey,
      taskId: params.taskId,
      sessionId: params.sessionId,
      scope: params.scope,
      projectCode: params.projectCode,
      revisionId: params.revisionId,
      generation: params.generation,
      snapshotVersion: params.snapshotVersion,
      topicEpoch: params.topicEpoch,
      question: params.question,
      reply: params.reply,
      sourceRefs: params.sourceRefs,
      sourceFileDigests: params.sourceFileDigests,
      replyMessageId: params.replyMessageId,
      parentDeliveryKey: params.parentDeliveryKey,
      hasPrivateMaterial: params.hasPrivateMaterial,
      groupAudienceDigest: params.groupAudienceDigest,
    })
    this.publishedTurnContextByDelivery.delete(params.deliveryKey)
    if (params.initialDeliveryKey !== undefined && params.initialDeliveryKey !== params.deliveryKey) {
      this.publishedTurnContextByDelivery.delete(params.initialDeliveryKey)
    }
  }

  private async recordClarificationSettledTurn(params: {
    readonly record: CloudClarificationRecord
    readonly answerDeliveryKey: string
    readonly resultText: string
    readonly deliveryDestination: string | null
    readonly destinationType: 'p2p' | 'group' | 'org'
    readonly replyMessageId: string | null
    readonly requesterDmChatId?: string | null | undefined
  }): Promise<void> {
    if (this.cloudConversationStore === undefined) return
    const {
      record,
      answerDeliveryKey,
      resultText,
      deliveryDestination,
      destinationType,
      replyMessageId,
      requesterDmChatId,
    } = params
    let scope: CloudConversationScope | null = null
    if (destinationType === 'group' && deliveryDestination !== null) {
      scope = {
        channel: record.channel,
        appId: record.appId,
        enterpriseId: record.enterpriseId,
        chatId: deliveryDestination,
        chatType: 'group',
        personKey: record.askerPersonKey,
        employeeId: record.employeeId,
      }
    } else if (destinationType === 'p2p' && deliveryDestination !== null) {
      scope = {
        channel: record.channel,
        appId: record.appId,
        enterpriseId: record.enterpriseId,
        chatId: deliveryDestination,
        chatType: 'p2p',
        personKey: record.askerPersonKey,
        employeeId: record.employeeId,
      }
    } else if (destinationType === 'org') {
      const privateChatId = record.chatType === 'p2p' ? record.chatId : (requesterDmChatId ?? null)
      if (privateChatId !== null) {
        scope = {
          channel: record.channel,
          appId: record.appId,
          enterpriseId: record.enterpriseId,
          chatId: privateChatId,
          chatType: 'p2p',
          personKey: record.askerPersonKey,
          employeeId: record.employeeId,
        }
      }
    }
    if (scope === null) return
    const initialTurnCtx = this.publishedTurnContextByDelivery.get(record.deliveryKey)
    const taskRec = this.artifactStore?.getTask(record.taskId)
    const pinned = this.cloudDeploymentStore?.getPinnedDelivery(record.deliveryKey)
    const sameScopeAsInitial = initialTurnCtx !== undefined
      && initialTurnCtx.scope.chatType === scope.chatType
      && initialTurnCtx.scope.chatId === scope.chatId
    const topicEpoch = sameScopeAsInitial
      ? initialTurnCtx.topicEpoch
      : this.cloudConversationStore.currentTopicEpoch(scope)
    const parentDeliveryKey = sameScopeAsInitial ? initialTurnCtx.parentDeliveryKey : null
    const groupAudienceDigest = scope.chatType === 'group'
      ? (this.currentGroupAudienceDigestForChat(scope.chatId) ?? initialTurnCtx?.groupAudienceDigest ?? null)
      : null
    const question = this.buildClarificationTurnQuestion(record, initialTurnCtx?.promptText, taskRec?.title)
    await this.recordPublishedSettledConversationTurn({
      deliveryKey: answerDeliveryKey,
      initialDeliveryKey: record.deliveryKey,
      taskId: record.taskId,
      sessionId: record.sessionId,
      scope,
      projectCode: record.projectCode,
      revisionId: record.revisionId,
      generation: record.generation,
      snapshotVersion: taskRec?.snapshotVersion ?? pinned?.snapshotVersion ?? 'prompt-only',
      topicEpoch,
      question,
      reply: sanitizeOutboundText(resultText),
      sourceRefs: taskRec?.sourceRefs ?? [],
      sourceFileDigests: taskRec?.sourceFileDigests ?? {},
      replyMessageId,
      parentDeliveryKey,
      hasPrivateMaterial: scope.chatType === 'p2p' || (taskRec?.hasPrivateAttachments ?? false),
      groupAudienceDigest,
    })
  }

  private async settleClarificationDelivery(params: {
    readonly record: CloudClarificationRecord
    readonly memberId: string
    readonly answerDeliveryKey: string
    readonly executionStatus: 'admitted' | 'completed' | 'failed' | 'cancelled'
    readonly resultText: string | null
    readonly orgApiCallerConsuming: boolean
  }): Promise<{
    readonly deliveryStatus: 'pending' | 'sent' | 'unknown' | 'suppressed'
    readonly deliveryReceiptKind: 'none' | 'platform_message_id' | 'platform_accepted' | 'recipient_confirmed'
    readonly deliveryDestination: string | null
  }> {
    const { record, memberId, answerDeliveryKey, executionStatus, resultText, orgApiCallerConsuming } = params
    const existingTask = this.artifactStore?.getTask(record.taskId)

    if (executionStatus !== 'completed') {
      if (this.artifactStore !== undefined) {
        await this.artifactStore.recordTaskDeliverySettlement(answerDeliveryKey, {
          deliveryStatus: 'suppressed',
          deliveryMessageId: null,
          deliveryDestination: null,
          deliveryReceiptKind: 'none',
          recipientConfirmedAt: null,
        })
      }
      return { deliveryStatus: 'suppressed', deliveryReceiptKind: 'none', deliveryDestination: null }
    }

    if (existingTask !== undefined && existingTask.deliveryStatus !== 'pending') {
      if (
        existingTask.deliveryStatus === 'sent'
        && resultText !== null
        && this.cloudConversationStore !== undefined
        && this.cloudConversationStore.getTurn(answerDeliveryKey) === undefined
      ) {
        const destinationType: 'p2p' | 'group' | 'org' = existingTask.deliveryDestination === 'org:desktop-cli'
          ? 'org'
          : (existingTask.originAudience === 'group'
            && existingTask.recipientPolicy === 'group_reply'
            && existingTask.deliveryDestination === record.chatId
            ? 'group'
            : 'p2p')
        if (destinationType === 'group') {
          await this.refreshClarificationGroupAudienceIfNeeded(record)
          const backfillGrant = this.evaluateClarificationLiveGrant(record, memberId)
          if (!backfillGrant.allowed) {
            return {
              deliveryStatus: existingTask.deliveryStatus,
              deliveryReceiptKind: existingTask.deliveryReceiptKind,
              deliveryDestination: existingTask.deliveryDestination,
            }
          }
        }
        await this.recordClarificationSettledTurn({
          record,
          answerDeliveryKey,
          resultText,
          deliveryDestination: existingTask.deliveryDestination,
          destinationType,
          replyMessageId: existingTask.deliveryMessageId,
        })
      }
      return {
        deliveryStatus: existingTask.deliveryStatus,
        deliveryReceiptKind: existingTask.deliveryReceiptKind,
        deliveryDestination: existingTask.deliveryDestination,
      }
    }

    await this.refreshClarificationGroupAudienceIfNeeded(record)
    const liveGrant = this.evaluateClarificationLiveGrant(record, memberId)
    if (!liveGrant.allowed) {
      if (this.artifactStore !== undefined) {
        await this.artifactStore.recordTaskDeliverySettlement(answerDeliveryKey, {
          deliveryStatus: 'suppressed',
          deliveryMessageId: null,
          deliveryDestination: null,
          deliveryReceiptKind: 'none',
          recipientConfirmedAt: null,
        })
      }
      return { deliveryStatus: 'suppressed', deliveryReceiptKind: 'none', deliveryDestination: null }
    }

    if (this.cloudConnectorService !== undefined) {
      const destAudience: 'private' | 'group' = liveGrant.authorizedImDestination?.destinationType === 'group'
        ? 'group'
        : 'private'
      const recipients = destAudience === 'group'
        ? (this.dynamicGroupAudiences.get(record.chatId)?.members ?? []).map(pk => ({ memberId: null, personKey: pk }))
        : [{ memberId, personKey: record.askerPersonKey }]
      const connectorCheck = await this.cloudConnectorService.verifyTaskRecordRefsForDelivery({
        deliveryKey: answerDeliveryKey,
        taskId: record.taskId,
        revisionId: record.revisionId,
        employeeId: record.employeeId,
        projectCode: record.projectCode,
        audience: destAudience,
        recipients,
        extraSourceRefs: this.artifactStore?.getTask(record.taskId)?.sourceRefs,
      })
      if (!connectorCheck.allowed) {
        if (this.artifactStore !== undefined) {
          await this.artifactStore.recordTaskDeliverySettlement(answerDeliveryKey, {
            deliveryStatus: 'suppressed',
            deliveryMessageId: null,
            deliveryDestination: null,
            deliveryReceiptKind: 'none',
            recipientConfirmedAt: null,
          })
        }
        return { deliveryStatus: 'suppressed', deliveryReceiptKind: 'none', deliveryDestination: null }
      }
    }

    if (liveGrant.authorizedImDestination !== null && this.cloudClarificationDeliverySender !== undefined && resultText !== null) {
      const dest = liveGrant.authorizedImDestination
      const idempotencyKey = createHash('sha256').update(`org-clarify-deliver:${record.clarificationId}`).digest('hex')
      const out = await this.cloudClarificationDeliverySender({
        clarification: record,
        destinationChatId: dest.destinationChatId,
        destinationType: dest.destinationType,
        idempotencyKey,
        text: sanitizeOutboundText(resultText),
      })
      if (out.kind === 'sent') {
        if (this.artifactStore !== undefined) {
          await this.artifactStore.recordTaskDeliverySettlement(answerDeliveryKey, {
            deliveryStatus: 'sent',
            deliveryMessageId: out.messageId,
            deliveryDestination: dest.destinationChatId,
            deliveryReceiptKind: 'platform_message_id',
            recipientConfirmedAt: null,
          })
        }
        await this.recordClarificationSettledTurn({
          record,
          answerDeliveryKey,
          resultText,
          deliveryDestination: dest.destinationChatId,
          destinationType: dest.destinationType,
          replyMessageId: out.messageId,
          requesterDmChatId: liveGrant.requesterDmChatId,
        })
        return {
          deliveryStatus: 'sent',
          deliveryReceiptKind: 'platform_message_id',
          deliveryDestination: dest.destinationChatId,
        }
      }
      if (out.kind === 'platform_accepted') {
        if (this.artifactStore !== undefined) {
          await this.artifactStore.recordTaskDeliverySettlement(answerDeliveryKey, {
            deliveryStatus: 'sent',
            deliveryMessageId: out.processQueryKey,
            deliveryDestination: dest.destinationChatId,
            deliveryReceiptKind: 'platform_accepted',
            recipientConfirmedAt: null,
          })
        }
        await this.recordClarificationSettledTurn({
          record,
          answerDeliveryKey,
          resultText,
          deliveryDestination: dest.destinationChatId,
          destinationType: dest.destinationType,
          replyMessageId: out.processQueryKey,
          requesterDmChatId: liveGrant.requesterDmChatId,
        })
        return {
          deliveryStatus: 'sent',
          deliveryReceiptKind: 'platform_accepted',
          deliveryDestination: dest.destinationChatId,
        }
      }
      if (out.kind === 'uncertain') {
        if (this.artifactStore !== undefined) {
          await this.artifactStore.recordTaskDeliverySettlement(answerDeliveryKey, {
            deliveryStatus: 'unknown',
            deliveryMessageId: null,
            deliveryDestination: dest.destinationChatId,
            deliveryReceiptKind: 'none',
            recipientConfirmedAt: null,
          })
        }
        return {
          deliveryStatus: 'unknown',
          deliveryReceiptKind: 'none',
          deliveryDestination: dest.destinationChatId,
        }
      }
      // definite_failure before send (e.g. ingress not running or no IM binding on ingress):
      // fall through to the explicit organization consumption path when an authenticated caller is receiving the result.
    }

    if (orgApiCallerConsuming) {
      const confirmedAt = new Date().toISOString()
      if (this.artifactStore !== undefined) {
        await this.artifactStore.recordTaskDeliverySettlement(answerDeliveryKey, {
          deliveryStatus: 'sent',
          deliveryMessageId: null,
          deliveryDestination: 'org:desktop-cli',
          deliveryReceiptKind: 'recipient_confirmed',
          recipientConfirmedAt: confirmedAt,
        })
      }
      if (resultText !== null) {
        await this.recordClarificationSettledTurn({
          record,
          answerDeliveryKey,
          resultText,
          deliveryDestination: 'org:desktop-cli',
          destinationType: 'org',
          replyMessageId: null,
          requesterDmChatId: liveGrant.requesterDmChatId,
        })
      }
      return {
        deliveryStatus: 'sent',
        deliveryReceiptKind: 'recipient_confirmed',
        deliveryDestination: 'org:desktop-cli',
      }
    }

    return {
      deliveryStatus: 'pending',
      deliveryReceiptKind: 'none',
      deliveryDestination: null,
    }
  }

  private async executeResumedOrgClarification(params: {
    readonly record: CloudClarificationRecord
    readonly memberId: string
    readonly answerDeliveryKey: string
    readonly resumedRequestId: string
    readonly orgApiCallerConsuming: boolean
  }): Promise<OrgClarificationAnswerOutcome> {
    const { record, memberId, answerDeliveryKey, resumedRequestId, orgApiCallerConsuming } = params
    const inFlight = this.clarificationResumptions.get(record.clarificationId)
    if (inFlight !== undefined) {
      const outcome = await inFlight
      if (orgApiCallerConsuming && outcome.executionStatus === 'completed' && outcome.deliveryStatus === 'pending') {
        const settled = await this.settleClarificationDelivery({
          record,
          memberId,
          answerDeliveryKey,
          executionStatus: outcome.executionStatus,
          resultText: outcome.resultText,
          orgApiCallerConsuming: true,
        })
        return { ...outcome, ...settled, replayed: true }
      }
      return outcome
    }

    const work = (async (): Promise<OrgClarificationAnswerOutcome> => {
      const priorReceipt = this.receiptStorage.getReceipt(answerDeliveryKey)
      if (priorReceipt?.status === 'completed') {
        if (this.artifactStore !== undefined) {
          await this.artifactStore.recordTaskClarificationState(record.taskId, {
            clarificationStatus: 'answered',
            pendingClarificationId: null,
            deliveryKey: answerDeliveryKey,
          })
          const task = this.artifactStore.getTask(record.taskId)
          if (task === undefined || task.executionStatus !== 'completed') {
            await this.artifactStore.recordTaskExecutionOutcome(answerDeliveryKey, {
              executionStatus: 'completed',
              resultText: priorReceipt.resultText,
            })
          }
        }
        const delivery = await this.settleClarificationDelivery({
          record,
          memberId,
          answerDeliveryKey,
          executionStatus: 'completed',
          resultText: priorReceipt.resultText,
          orgApiCallerConsuming,
        })
        return {
          clarification: record,
          replayed: true,
          resumedDeliveryKey: answerDeliveryKey,
          taskId: record.taskId,
          sessionId: priorReceipt.sessionId,
          executionStatus: 'completed',
          resultText: priorReceipt.resultText,
          ...delivery,
        }
      }

      await this.refreshClarificationGroupAudienceIfNeeded(record)
      const liveGrant = this.evaluateClarificationLiveGrant(record, memberId)
      if (!liveGrant.allowed) {
        if (this.artifactStore !== undefined) {
          await this.artifactStore.recordTaskClarificationState(record.taskId, {
            clarificationStatus: 'answered',
            pendingClarificationId: null,
            deliveryKey: answerDeliveryKey,
            executionStatus: 'cancelled',
            deliveryStatus: 'suppressed',
          })
        }
        throw new TaskAdmissionError('revoked', liveGrant.reason)
      }

      const { pinnedSpec, identity } = liveGrant
      const deploymentStore = this.cloudDeploymentStore
      if (!deploymentStore) {
        throw new TaskAdmissionError('insufficient-identity', 'Cloud deployment store is not configured')
      }
      if (this.artifactStore !== undefined) {
        await this.artifactStore.recordTaskClarificationState(record.taskId, {
          clarificationStatus: 'answered',
          pendingClarificationId: null,
          deliveryKey: answerDeliveryKey,
          executionStatus: 'admitted',
          deliveryStatus: 'pending',
        })
      }

      const operatorId = this.config.operatorIds[0]
      if (operatorId === undefined) {
        throw new Error('Runtime operator allowlist is empty')
      }
      const rawDraftPath = deterministicPublishedDraftPath(
        deploymentStore.getPublishRoot(),
        pinnedSpec.revisionId,
        resumedRequestId,
      )
      await mkdir(rawDraftPath, { recursive: true, mode: 0o700 })
      const draftPath = await realpath(rawDraftPath)
      const audience: 'private' | 'group' = record.chatType === 'group' ? 'group' : 'private'
      const readableSnapshotFiles = resolvePublishedReadableFiles(pinnedSpec, audience)
      const isTeam = pinnedSpec.manifest.dispatchTarget.kind === 'standing_team'
      const webReadiness = await deploymentStore.resolveWebReadiness()
      const connectorReadiness = await deploymentStore.resolveConnectorReadiness()
      const projectReadiness = await deploymentStore.resolveProjectReadiness()
      if (connectorReadiness !== undefined) this.lastConnectorReadiness = connectorReadiness
      if (projectReadiness !== undefined) this.lastProjectReadiness = projectReadiness
      const effectiveResolution = resolveEffectiveSeatCapabilities({
        manifestVersion: pinnedSpec.manifest.manifestVersion,
        sourceKind: pinnedSpec.manifest.sourceKind,
        seat: pinnedSpec.leadSeat,
        role: isTeam ? 'team-lead' : 'private',
        audience,
        ...(webReadiness !== undefined ? { availableOptionalTools: availableOptionalWebToolsFromReadiness(webReadiness) } : {}),
        disabledCapabilities: deploymentStore.listDisabledCapabilities(pinnedSpec.manifest.target.id),
        revisionApprovedAtSeq: pinnedSpec.revision.approvedAtSeq ?? null,
        ...(webReadiness !== undefined ? { groupWebGrantsSupported: webReadiness.groupWebGrantsSupported } : {}),
        ...(connectorReadiness !== undefined ? { connectorReadiness } : {}),
        ...(projectReadiness !== undefined ? { projectReadiness } : {}),
        disabledProjectCapabilities: deploymentStore.listDisabledProjectCapabilities(pinnedSpec.manifest.target.id, pinnedSpec.projectCode),
        ...(this.cloudConnectorService !== undefined
          ? {
            disabledConnectorCapabilities: this.cloudConnectorService.listDisabledConnectorCapabilities(pinnedSpec.manifest.target.id),
            revisionApprovedAtConnectorSeq: this.cloudConnectorService.getRevisionApprovedAtConnectorSeq(pinnedSpec.revisionId),
          }
          : {}),
      })
      const leadExec: PinnedSessionExecution = {
        deliveryKey: answerDeliveryKey,
        taskId: record.taskId,
        employeeId: pinnedSpec.manifest.target.id,
        actorId: record.askerPersonKey,
        ownerMemberId: memberId,
        revisionId: pinnedSpec.revisionId,
        generation: pinnedSpec.generation,
        projectCode: pinnedSpec.projectCode,
        role: isTeam ? 'team-lead' : 'private',
        seatId: pinnedSpec.leadSeat.seatId,
        modelRoute: {
          provider: pinnedSpec.leadSeat.modelRoute.provider,
          model: pinnedSpec.leadSeat.modelRoute.model,
          ...(pinnedSpec.leadSeat.modelRoute.reasoningEffort !== undefined
            ? { reasoningEffort: pinnedSpec.leadSeat.modelRoute.reasoningEffort }
            : {}),
        },
        allowedTools: effectiveResolution.effectiveTools,
        snapshotVersion: pinnedSpec.snapshotVersion,
        snapshotPath: pinnedSpec.snapshotPath,
        draftPath,
        readableSnapshotFiles,
        audience,
        audienceScope: pinnedSpec.audienceScope,
        recipientPolicy: pinnedSpec.recipientPolicy,
        dmMode: pinnedSpec.dmMode,
        boundGroupChatId: pinnedSpec.pin.boundGroupChatId ?? pinnedSpec.boundRoute?.chatId ?? null,
        boundRouteId: pinnedSpec.boundRoute?.routeId ?? null,
        destination: record.chatId,
        identity,
        approvers: pinnedSpec.approvers,
        readers: pinnedSpec.readers,
      }
      const targetSessionId = SessionId(record.sessionId)
      this.pinnedSessions.set(targetSessionId, leadExec)
      const agent = await this.agentProvider.getOrCreateAgent(
        `cloud:${pinnedSpec.revisionId}:${record.deliveryKey}`,
        operatorId,
        this.lifetime.signal,
        targetSessionId,
        draftPath,
        leadExec.modelRoute,
      )
      this.pinnedSessions.set(agent.session.id, leadExec)

      let receipt: TenantReceiptRecord
      if (priorReceipt !== undefined) {
        const reAdmitted = await this.receiptStorage.reAdmitIncomplete({
          deliveryKey: answerDeliveryKey,
          sessionId: agent.session.id,
          requestId: randomUUID(),
          operatorId,
        })
        if (reAdmitted.alreadyCompleted) {
          const delivery = await this.settleClarificationDelivery({
            record,
            memberId,
            answerDeliveryKey,
            executionStatus: 'completed',
            resultText: reAdmitted.receipt.resultText,
            orgApiCallerConsuming,
          })
          return {
            clarification: record,
            replayed: true,
            resumedDeliveryKey: answerDeliveryKey,
            taskId: record.taskId,
            sessionId: agent.session.id,
            executionStatus: 'completed',
            resultText: reAdmitted.receipt.resultText,
            ...delivery,
          }
        }
        receipt = reAdmitted.receipt
      } else {
        receipt = await this.receiptStorage.recordAdmitting({
          deliveryKey: answerDeliveryKey,
          sessionId: agent.session.id,
          requestId: resumedRequestId,
          operatorId,
        })
      }

      this.activeAgents.set(answerDeliveryKey, agent)
      const resumedPrompt = [
        'route:published-clarification-answer',
        `task:${record.taskId}`,
        `clarification:${record.clarificationId}`,
        `question:${record.questionText}`,
        `verified-answer:${record.answerText ?? ''}`,
        'Continue and complete the paused task using the verified answer above.',
      ].join('\n')
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: resumedPrompt }],
        source: createImPromptSource(brandString<SessionRequestId>(receipt.requestId)),
      }))
      const admitted = this.receiptStorage.markAdmitted(answerDeliveryKey)
      const completion = this.finishDelivery(answerDeliveryKey, agent, admitted)
      this.completions.set(answerDeliveryKey, completion)
      await admitted
      await completion
      const finalReceipt = this.receiptStorage.getReceipt(answerDeliveryKey)
      const executionStatus: 'admitted' | 'completed' | 'failed' | 'cancelled' = finalReceipt?.status === 'completed'
        ? 'completed'
        : finalReceipt?.status === 'failed'
          ? 'failed'
          : finalReceipt?.status === 'cancelled'
            ? 'cancelled'
            : 'admitted'
      const resultText = finalReceipt?.resultText ?? null
      const delivery = await this.settleClarificationDelivery({
        record,
        memberId,
        answerDeliveryKey,
        executionStatus,
        resultText,
        orgApiCallerConsuming,
      })
      return {
        clarification: record,
        replayed: false,
        resumedDeliveryKey: answerDeliveryKey,
        taskId: record.taskId,
        sessionId: agent.session.id,
        executionStatus,
        resultText,
        ...delivery,
      }
    })()

    this.clarificationResumptions.set(record.clarificationId, work)
    try {
      return await work
    } finally {
      if (this.clarificationResumptions.get(record.clarificationId) === work) {
        this.clarificationResumptions.delete(record.clarificationId)
      }
    }
  }

  /**
   * Reconcile answered Desktop/CLI clarifications after a runtime restart:
   * - If the resumed turn never completed before shutdown, re-verify live grants (including
   *   channel participant and route status) and either resume execution once or suppress if revoked.
   * - If the resumed turn already completed in durable receipts, never re-execute; only settle
   *   any remaining pending authorized IM delivery.
   *
   * @returns Resolution once startup clarification recovery has settled.
   */
  async reconcileOrgClarificationsStartup(): Promise<void> {
    if (!this.cloudClarificationStore || !this.cloudDeploymentStore) return
    const answered = this.cloudClarificationStore.listClarifications({ state: 'answered' })
    for (const record of answered) {
      const answerDeliveryKey = record.answerDeliveryKey
      const memberId = record.answeredByMemberId ?? record.askerMemberId
      if (!answerDeliveryKey || !answerDeliveryKey.startsWith('org-clarify:') || !memberId) continue
      const receipt = this.receiptStorage.getReceipt(answerDeliveryKey)
      const task = this.artifactStore?.getTask(record.taskId)
      if (
        (receipt?.status === 'failed' || receipt?.status === 'cancelled')
        && task !== undefined
        && task.deliveryStatus === 'suppressed'
      ) {
        continue
      }
      if (
        receipt?.status === 'completed'
        && task !== undefined
        && task.executionStatus === 'completed'
        && task.deliveryStatus !== 'pending'
        && (task.deliveryStatus !== 'sent' || this.cloudConversationStore?.getTurn(answerDeliveryKey) !== undefined)
      ) {
        continue
      }
      const resumedRequestId = record.resumedRequestId ?? deterministicPublishedRequestUuid('cloud-clarify', record.clarificationId)
      try {
        await this.executeResumedOrgClarification({
          record,
          memberId,
          answerDeliveryKey,
          resumedRequestId,
          orgApiCallerConsuming: false,
        })
      } catch {
        // Revoked grants already marked task execution cancelled and delivery suppressed; never block runtime startup.
      }
    }
  }

  /**
   * Answer a pending follow-up clarification from an authenticated Desktop or CLI org member,
   * verifying live ownership and channel/route/revision/project grants before durably saving
   * the answer, safely resuming the exact same task/session across restart or retry, and
   * settling observable execution and delivery states separately.
   *
   * @param input - Clarification ID, answer text, authenticated member ID, and optional verified person keys.
   * @returns Updated clarification record, resumed task execution status, and settled delivery state.
   */
  async answerPublishedClarificationFromOrg(input: {
    readonly clarificationId: string
    readonly answerText: string
    readonly memberId: string
    readonly personKeys?: readonly string[] | undefined
  }): Promise<OrgClarificationAnswerOutcome> {
    if (!this.cloudClarificationStore || !this.cloudDeploymentStore) {
      throw new TaskAdmissionError('insufficient-identity', 'Published clarification service is not available')
    }
    const existing = this.cloudClarificationStore.getClarification(input.clarificationId)
    if (!existing) {
      throw new TaskAdmissionError('stale', `Clarification '${input.clarificationId}' was not found`)
    }
    await this.refreshClarificationGroupAudienceIfNeeded(existing)
    const matchingPersonKey = input.personKeys?.find(key => key === existing.askerPersonKey)
    const answerDeliveryKey = `org-clarify:${existing.clarificationId}:${input.memberId}`
    const resumedRequestId = deterministicPublishedRequestUuid('cloud-clarify', existing.clarificationId)
    const accepted = await this.cloudClarificationStore.acceptAnswer({
      clarificationId: input.clarificationId,
      answerText: input.answerText,
      answerDeliveryKey,
      resumedRequestId,
      memberId: input.memberId,
      ...(matchingPersonKey !== undefined ? { personKey: matchingPersonKey } : {}),
      verifyLiveGrant: (record) => {
        const verdict = this.evaluateClarificationLiveGrant(record, input.memberId)
        return verdict.allowed ? { allowed: true } : { allowed: false, reason: verdict.reason }
      },
    })
    return this.executeResumedOrgClarification({
      record: accepted.record,
      memberId: input.memberId,
      answerDeliveryKey,
      resumedRequestId: accepted.record.resumedRequestId ?? resumedRequestId,
      orgApiCallerConsuming: true,
    })
  }

  /**
   * Re-evaluate live participant, member, revision, route, and group-audience authorization
   * for an already-pinned published session before executing project material search or deliverable writes.
   *
   * @param pinned - Pinned published session execution context.
   * @returns Allowed outcome or fail-closed denial reason.
   */
  verifyLivePinnedTaskAccess(
    pinned: PinnedSessionExecution,
  ): { readonly allowed: true } | { readonly allowed: false; readonly reason: string } {
    if (this.cloudDeploymentStore === undefined) {
      return { allowed: false, reason: 'Cloud deployment store is not configured' }
    }
    if (pinned.executionOrigin === 'project_assignment') {
      if (!pinned.ownerMemberId || !pinned.ownerDeviceId) {
        return { allowed: false, reason: 'Project assignment is missing authenticated owner member or device identity' }
      }
      const pin = this.cloudDeploymentStore.getPinnedDelivery(pinned.deliveryKey)
      const decision = this.cloudDeploymentStore.getAuthorizationResolver().authorizeAccess({
        point: 'tool_execute',
        caller: {
          kind: 'device',
          tenantId: this.config.tenantId,
          memberId: pinned.ownerMemberId,
          deviceId: pinned.ownerDeviceId,
          verifiedPerson: pinned.person ?? null,
        },
        projectCode: pinned.projectCode,
        revisionId: pinned.revisionId,
        deliveryKey: pinned.deliveryKey,
        audience: 'private',
        requireProjectMembership: true,
        requirePrivateOwner: true,
        serverOwnedTask: {
          taskId: pinned.taskId,
          deliveryKey: pinned.deliveryKey,
          tenantId: this.config.tenantId,
          projectCode: pinned.projectCode,
          revisionId: pinned.revisionId,
          ownerMemberId: pinned.ownerMemberId,
          ownerPersonKey: pinned.actorId,
          pinnedAuthorizationSeq: pinned.pinnedAuthorizationSeq,
          pinnedMembershipAuthSeq: pinned.pinnedMembershipAuthSeq,
          capabilityRevoked: pin?.projectCapabilityRevoked === true || pin?.webCapabilityRevoked === true,
        },
      })
      if (!decision.allowed) {
        return { allowed: false, reason: decision.reason }
      }
      return { allowed: true }
    }
    if (pinned.executionOrigin === 'project_schedule') {
      if (!pinned.executionIdentityId) {
        return { allowed: false, reason: 'Project scheduled execution lacks a dedicated project agent identity' }
      }
      if (!this.cloudScheduleService) {
        return { allowed: false, reason: 'Cloud schedule service is unavailable to validate project agent identity' }
      }
      if (!this.cloudScheduleService.isProjectDispatcherEnabled()) {
        return { allowed: false, reason: 'PROJECT_SCHEDULER_DISABLED: Linux project schedule dispatcher is disabled' }
      }
      const idCheck = this.cloudScheduleService.verifyProjectIdentityLive(
        pinned.executionIdentityId,
        pinned.projectCode,
        'execution',
      )
      if (!idCheck.allowed) {
        return { allowed: false, reason: idCheck.reason }
      }
      const rev = this.cloudDeploymentStore.getRevision(pinned.revisionId)
      if (!rev || (rev.revokedAt !== undefined && rev.revokedAt !== null)) {
        return { allowed: false, reason: `Published revision '${pinned.revisionId}' is revoked or missing` }
      }
      const targetId = rev.manifest?.target.id ?? pinned.employeeId
      if (this.cloudDeploymentStore.isTargetWithdrawn(pinned.projectCode, targetId, pinned.revisionId)) {
        return { allowed: false, reason: `Published target '${targetId}' on project '${pinned.projectCode}' has been withdrawn` }
      }
      return { allowed: true }
    }
    if (pinned.identity.provider === 'dingtalk' && this.cloudDingTalkStore?.getRouteConfig() !== null && this.cloudDingTalkStore !== undefined) {
      const rev = this.cloudDeploymentStore.getRevision(pinned.revisionId)
      if (!rev || (rev.revokedAt !== undefined && rev.revokedAt !== null)) {
        return { allowed: false, reason: `Published revision '${pinned.revisionId}' is revoked or missing` }
      }
      const verdict = this.cloudDingTalkStore.evaluateLiveAccess({
        projectCode: pinned.projectCode,
        clientId: pinned.identity.appId,
        corpId: pinned.identity.tenantId,
        conversationId: pinned.identity.chatId,
        senderId: pinned.identity.senderId,
        chatType: pinned.audience === 'group' ? 'group' : 'p2p',
        isOrgMemberActive: (memberId, projectCode) => this.cloudDeploymentStore?.listActiveOrgMembers().some(
          m => m.memberId === memberId && m.authorizedProjects.includes(projectCode),
        ) ?? false,
      })
      if (!verdict.allowed) return { allowed: false, reason: verdict.reason }
      return { allowed: true }
    }
    const publishedAllowlist = [...pinned.readers, ...pinned.approvers]
    const hasStaticTaskAuthorityGrant = this.tasks !== undefined
      && pinned.projectCode === this.tasks.route.projectCode
      && pinned.person !== undefined
      && this.tasks.roleInProject(pinned.person) !== 'absent'
    const liveAuth = this.cloudDeploymentStore.evaluateLivePublishedParticipantAuthorization({
      revisionId: pinned.revisionId,
      projectCode: pinned.projectCode,
      audienceScope: pinned.audienceScope,
      audience: pinned.audience,
      publishedAllowlist,
      boundGroupChatId: pinned.boundGroupChatId,
      boundRouteId: pinned.boundRouteId,
      identity: pinned.identity,
      hasStaticTaskAuthorityGrant,
    })
    if (!liveAuth.allowed) {
      return { allowed: false, reason: liveAuth.reason }
    }
    if (pinned.audience === 'group' && (pinned.recipientPolicy === 'group_reply' || pinned.recipientPolicy === 'approved_snapshot_to_group')) {
      const obs = pinned.boundGroupChatId !== null
        ? this.dynamicGroupAudiences.get(pinned.boundGroupChatId)
        : undefined
      const fallbackOriginKey = this.cloudClarificationStore?.findAnsweredByDelivery(pinned.deliveryKey)?.deliveryKey
      const pinnedRecord: PinnedDeliveryRecord | undefined = this.cloudDeploymentStore.getPinnedDelivery(pinned.deliveryKey)
        ?? (fallbackOriginKey !== undefined ? this.cloudDeploymentStore.getPinnedDelivery(fallbackOriginKey) : undefined)
        ?? {
          deliveryKey: pinned.deliveryKey,
          taskId: pinned.taskId,
          tenantId: this.config.tenantId,
          revisionId: pinned.revisionId,
          generation: pinned.generation,
          projectCode: pinned.projectCode,
          snapshotVersion: pinned.snapshotVersion,
          snapshotPath: pinned.snapshotPath,
          groupReadable: pinned.readableSnapshotFiles.length > 0,
          boundGroupChatId: pinned.boundGroupChatId,
          ...(pinned.boundRouteId !== null ? { boundRouteId: pinned.boundRouteId } : {}),
          requesterDmChatId: null,
          pinnedAt: new Date().toISOString(),
        }
      const pinnedSpec = this.cloudDeploymentStore.resolvePinnedExecution(pinnedRecord)
      if (!pinnedSpec) {
        return { allowed: false, reason: 'Pinned execution specification is no longer available' }
      }
      const activeGroup = this.cloudDeploymentStore.listBoundGroupRoutes().find(route => (
        route.enabled
        && route.disabledAt === null
        && route.projectCode === pinned.projectCode
        && route.appId === pinned.identity.appId
        && route.chatId === pinned.boundGroupChatId
      ))
      if (activeGroup !== undefined) {
        if (
          pinnedSpec.recipientPolicy === 'group_reply'
          && (activeGroup.recipientPolicy !== 'group_reply' || (pinnedSpec.groupReadable && !activeGroup.groupReadable))
        ) {
          return { allowed: false, reason: 'Direct group reply policy is no longer active for this bound group' }
        }
        if (pinnedSpec.recipientPolicy === 'approved_snapshot_to_group' && (!pinnedSpec.groupReadable || !activeGroup.groupReadable)) {
          return { allowed: false, reason: 'Group-readable snapshot policy is no longer active for this bound group' }
        }
      }
      const access = assessGroupAudience(
        composeGroupAudience(obs, pinnedSpec.recipientPolicy === 'group_reply' ? true : pinnedSpec.groupReadable),
        this.effectivePublishedGrantKeys(pinnedSpec),
        Date.now(),
        this.audienceMaxAgeMs,
      )
      if (!access.ok) {
        return { allowed: false, reason: access.reason }
      }
    }
    return { allowed: true }
  }

  /**
   * Accept one bounded inbound attachment chunk from ingress over tenant IPC.
   *
   * @param request - Validated chunk transfer frame.
   * @returns Acknowledgement indicating received byte count and completion status.
   */
  async handleStageAttachmentChunk(request: StageAttachmentChunkRequest): Promise<StageAttachmentChunkResponse> {
    if (this.attachmentStaging === undefined) {
      throw new Error('Attachment staging is not enabled on this tenant runtime')
    }
    const result = await this.attachmentStaging.acceptChunk({
      deliveryKey: request.deliveryKey,
      attachmentId: request.attachmentId,
      fileName: request.fileName,
      declaredKind: request.declaredKind,
      declaredMimeType: request.declaredMimeType,
      totalBytes: request.totalBytes,
      sha256: request.sha256,
      chunkIndex: request.chunkIndex,
      totalChunks: request.totalChunks,
      dataBase64: request.dataBase64,
    })
    return {
      id: request.id,
      type: 'stage_attachment_chunk_ack',
      attachmentId: request.attachmentId,
      complete: result.complete,
      receivedBytes: result.receivedBytes,
      sha256: result.sha256,
    }
  }

  /**
   * Process an authenticated Feishu interactive card approval decision for a Phase B cloud
   * project publication, applying identical live identity, private-DM, revision, audience,
   * and readable-source checks before auto-dispatching approved publications.
   *
   * @param request - Authenticated Feishu card decision frame forwarded from ingress.
   * @returns Structured decision status and localized toast message for FeishuTransport.
   */
  async handleProjectPublicationCardDecision(
    request: ProjectPublicationCardDecisionRequest,
  ): Promise<ProjectPublicationCardDecisionResponse> {
    if (this.projectPublication === undefined) {
      return {
        id: request.id,
        type: 'project_publication_card_decision_ack',
        ok: false,
        code: 'PHASE_B_UNAVAILABLE',
        toast: '项目发布审批服务未启用。',
      }
    }
    if (request.destinationAudience !== undefined) {
      this.projectPublication.recordGroupObservation({
        appId: request.appId,
        feishuTenantId: request.tenantId,
        chatId: request.actionValue.destinationChatId,
        observation: request.destinationAudience,
      })
    }
    try {
      const result = await this.projectPublication.decideByFeishuCard({
        callbackEventId: request.callbackEventId,
        publicationId: request.actionValue.publicationId,
        decision: request.actionValue.decision,
        actor: {
          provider: 'feishu',
          appId: request.appId,
          tenantId: request.tenantId,
          family: request.senderFamily,
          value: request.senderId,
        },
        chatId: request.chatId,
        chatKind: request.chatKind,
        openMessageId: request.openMessageId,
        expectedTaskId: request.actionValue.taskId,
        expectedRevisionId: request.actionValue.revisionId,
        expectedDestinationChatId: request.actionValue.destinationChatId,
        expectedBindingDigest: request.actionValue.bindingDigest,
        ...(request.actionValue.summarySha256 !== undefined ? { expectedSummarySha256: request.actionValue.summarySha256 } : {}),
        ...(request.actionValue.artifactId !== undefined ? { expectedArtifactId: request.actionValue.artifactId } : {}),
        ...(request.actionValue.artifactVersion !== undefined ? { expectedArtifactVersion: request.actionValue.artifactVersion } : {}),
        ...(request.actionValue.artifactSha256 !== undefined ? { expectedArtifactSha256: request.actionValue.artifactSha256 } : {}),
        autoDispatch: true,
      })
      const state = result.record.state
      const toast = state === 'sent'
        ? '已批准并发送到目标群。'
        : state === 'rejected'
          ? '已拒绝该群发布请求。'
          : state === 'approved_queued'
            ? '已批准，等待群发送。'
            : state === 'uncertain'
              ? '已批准，但群发送结果不确定，请在桌面端核验。'
              : state === 'approval_suspended'
                ? '目标群成员或权限尚未核验通过，审批未提交，请核验后重新审批。'
                : state === 'suspended'
                  ? '目标群成员或权限已变化，发布已暂停。'
                  : '发布状态已更新。'
      return {
        id: request.id,
        type: 'project_publication_card_decision_ack',
        ok: true,
        state,
        toast,
      }
    } catch (error) {
      if (error instanceof CloudProjectPublicationError) {
        return {
          id: request.id,
          type: 'project_publication_card_decision_ack',
          ok: false,
          ...(error.record !== undefined ? { state: error.record.state } : {}),
          code: error.code,
          toast: '该发布审批操作已失效、未授权或核验未通过。',
        }
      }
      return {
        id: request.id,
        type: 'project_publication_card_decision_ack',
        ok: false,
        code: 'APPROVAL_FAILED',
        toast: '发布审批处理失败，请在桌面端查看详情。',
      }
    }
  }

  /**
   * Attach a standing-team seat provisioner for published standing-team revisions even when no
   * static `team` profile configuration is present.
   *
   * @param hooks - Standing-team seat spawn and settlement hooks.
   */
  attachStandaloneTeamHooks(hooks: TeamSessionHooks): void {
    this.standaloneTeamHooks = hooks
  }

  /**
   * Attach the durable private DM binding authority and optional audience freshness ceiling used
   * when evaluating published-revision group-to-DM policies.
   *
   * @param authority - Verified private DM binding authority.
   * @param audienceMaxAgeMs - Optional maximum age in milliseconds for group membership observations.
   */
  attachDmBindingAuthority(authority: PrivateDmBindingAuthority, audienceMaxAgeMs?: number): void {
    this.dmBindingAuthority = authority
    if (audienceMaxAgeMs !== undefined && Number.isInteger(audienceMaxAgeMs) && audienceMaxAgeMs > 0) {
      this.audienceMaxAgeMs = audienceMaxAgeMs
    }
  }

  /**
   * Apply a newly active or rolled-back deployment revision for subsequent deliveries without
   * mutating or interrupting any in-flight pinned sessions.
   *
   * @param state - Committed active deployment pointer and generation.
   * @param revision - Active revision record.
   */
  applyActiveDeploymentRevision(state: ActiveDeploymentState, revision: DeploymentRevisionRecord): void {
    this.activeDeploymentState = state
    this.activeDeploymentRevision = revision
    const activeRoute = this.cloudDeploymentStore?.activeBoundGroupRoute(revision.projectCode)
    if (this.teams !== undefined) {
      const groupReadable = activeRoute !== undefined && activeRoute !== null
        ? activeRoute.groupReadable
        : (revision.manifest?.desiredAudience.groupReadable ?? false)
      const groupReadableFiles = revision.manifest !== null
        ? revision.manifest.files.filter(file => file.groupReadable).map(file => file.relativePath)
        : undefined
      this.teams.updateActiveGroupPolicy({
        groupChatId: activeRoute?.chatId,
        groupReadable,
        ...(groupReadableFiles !== undefined ? { groupReadableFiles } : {}),
      })
    }
    if (this.publication !== undefined) {
      void this.publication.reconcileActiveCloudRevision().catch(() => {
        // Publication reconciliation failures are isolated so active revision pointers remain applied.
      })
    }
  }

  /**
   * Read the latest active deployment state and revision applied through `onActiveRevisionChanged`.
   *
   * @returns Applied active deployment pointer and revision, or undefined when no cloud deployment is active.
   */
  getActiveDeploymentRevision(): {
    readonly state: ActiveDeploymentState
    readonly revision: DeploymentRevisionRecord
  } | undefined {
    if (this.activeDeploymentState === undefined || this.activeDeploymentRevision === undefined) {
      return undefined
    }
    return { state: this.activeDeploymentState, revision: this.activeDeploymentRevision }
  }

  /**
   * Mark which published standing-team seat is currently spawning for a pinned Lead session so
   * `agent/created` listeners immediately apply that seat's exact published tool allowlist.
   *
   * @param leadSessionId - Pinned standing-team Lead session identifier.
   * @param seatId - Seat identifier currently spawning, or undefined when spawning finished.
   */
  setSpawningPinnedSeat(leadSessionId: string, seatId: string | undefined): void {
    if (seatId === undefined) {
      this.spawningSeatByLead.delete(leadSessionId)
      return
    }
    this.spawningSeatByLead.set(leadSessionId, seatId)
  }

  /**
   * Permanently bind a spawned standing-team seat session to its Lead's pinned published revision
   * so tool and path gates remain pinned even after subsequent updates or rollbacks.
   *
   * @param leadSessionId - Pinned standing-team Lead session identifier.
   * @param seatId - Canonical seat identifier from the published manifest.
   * @param seatSessionId - Harness-assigned child session identifier.
   */
  registerPinnedSeatSession(leadSessionId: string, seatId: string, seatSessionId: string): void {
    const leadExec = this.resolvePinnedSession(leadSessionId)
    if (leadExec === undefined || this.cloudDeploymentStore === undefined) return
    const pin = this.cloudDeploymentStore.getPinnedDelivery(leadExec.deliveryKey)
    const spec = pin !== undefined
      ? this.cloudDeploymentStore.resolvePinnedExecution(pin, {
        audience: leadExec.audience,
        ...(this.lastProjectReadiness !== undefined ? { projectReadiness: this.lastProjectReadiness } : {}),
      })
      : undefined
    if (spec === undefined) return
    const seat = spec.seatMap.get(seatId)
    const seatTools = spec.seatAllowedTools.get(seatId)
    if (seat === undefined || seatTools === undefined) return
    this.pinnedSessions.set(seatSessionId, {
      ...leadExec,
      role: 'team-seat',
      seatId: seat.seatId,
      modelRoute: {
        provider: seat.modelRoute.provider,
        model: seat.modelRoute.model,
        ...(seat.modelRoute.reasoningEffort !== undefined ? { reasoningEffort: seat.modelRoute.reasoningEffort } : {}),
      },
      allowedTools: seatTools,
      webPermit: undefined,
    })
  }

  /**
   * Resolve the immutable published-revision execution context pinned to a live or cold-resumed
   * session (or one of its spawned standing-team seats).
   *
   * @param sessionId - Session identifier to inspect.
   * @param parentSessionId - Optional parent session identifier for spawned team seats.
   * @returns Pinned execution context, or undefined for legacy non-manifest sessions.
   */
  resolvePinnedSession(sessionId: string, parentSessionId?: string): PinnedSessionExecution | undefined {
    const direct = this.pinnedSessions.get(sessionId)
    if (direct !== undefined) return direct
    if (parentSessionId !== undefined) {
      const leadExec = this.resolvePinnedSession(parentSessionId)
      if (leadExec !== undefined && leadExec.role === 'team-lead' && this.cloudDeploymentStore !== undefined) {
        const pin = this.cloudDeploymentStore.getPinnedDelivery(leadExec.deliveryKey)
        const spec = pin !== undefined
          ? this.cloudDeploymentStore.resolvePinnedExecution(pin, {
            audience: leadExec.audience,
            ...(this.lastProjectReadiness !== undefined ? { projectReadiness: this.lastProjectReadiness } : {}),
          })
          : undefined
        const spawningSeat = this.spawningSeatByLead.get(parentSessionId)
        if (spec !== undefined && spawningSeat !== undefined) {
          const seat = spec.seatMap.get(spawningSeat)
          const seatTools = spec.seatAllowedTools.get(spawningSeat)
          if (seat !== undefined && seatTools !== undefined) {
            return {
              ...leadExec,
              role: 'team-seat',
              seatId: seat.seatId,
              modelRoute: {
                provider: seat.modelRoute.provider,
                model: seat.modelRoute.model,
                ...(seat.modelRoute.reasoningEffort !== undefined ? { reasoningEffort: seat.modelRoute.reasoningEffort } : {}),
              },
              allowedTools: seatTools,
              webPermit: undefined,
            }
          }
        }
        return {
          ...leadExec,
          role: 'team-seat',
          seatId: 'unresolved-seat',
          allowedTools: new Set<string>(),
          webPermit: undefined,
        }
      }
    }
    if (this.cloudDeploymentStore === undefined) return undefined
    const receipt = this.receiptStorage.listReceipts().find(item => item.sessionId === sessionId)
    if (receipt === undefined) return undefined
    if (receipt.deliveryKey.startsWith('project-assignment:')) return undefined
    const pin = this.cloudDeploymentStore.getPinnedDelivery(receipt.deliveryKey)
    if (pin === undefined) return undefined
    const spec = this.cloudDeploymentStore.resolvePinnedExecution(pin)
    if (spec === undefined) return undefined
    const identity = parseIngressDeliveryKey(receipt.deliveryKey)
    const audience: 'private' | 'group' = identity.chatType === 'group' ? 'group' : 'private'
    const readableSnapshotFiles = resolvePublishedReadableFiles(spec, audience)
    const draftPath = deterministicPublishedDraftPath(
      this.cloudDeploymentStore.getPublishRoot(),
      spec.revisionId,
      receipt.requestId,
    )
    const isTeam = spec.manifest.dispatchTarget.kind === 'standing_team'
    const person = this.resolvePersonForPublishedDelivery(identity, spec)
    const restoredFeishuGrant = person !== undefined
      ? this.cloudDeploymentStore.listFeishuParticipantGrants({ projectCode: spec.projectCode, status: 'active' }).find(
        grant => personKey(grant.person) === personKey(person) && grant.appId === person.appId,
      )
      : undefined
    const restoredDingTalkGrant = identity.provider === 'dingtalk' && this.cloudDingTalkStore !== undefined
      ? this.cloudDingTalkStore.findActiveParticipantGrant({
        projectCode: spec.projectCode,
        clientId: identity.appId,
        corpId: identity.tenantId,
        senderId: identity.senderId,
      })
      : undefined
    const restoredOwnerMember = restoredFeishuGrant?.memberId
      ?? restoredDingTalkGrant?.memberId
      ?? (person !== undefined
        ? this.cloudDeploymentStore.listActiveOrgMembers().find(member =>
          member.authorizedProjects.includes(spec.projectCode)
          && member.feishuPerson !== undefined
          && member.feishuPerson !== null
          && personKey(member.feishuPerson) === personKey(person),
        )?.memberId ?? null
        : null)
    const syncConnectorReadiness = this.lastConnectorReadiness ?? (this.cloudConnectorService !== undefined
      ? {
        version: 1 as const,
        tenantId: spec.revision.tenantId,
        connectorAuthSeq: this.cloudConnectorService.getConnectorAuthSeq(),
        providerCapabilities: {
          supportsIdempotencyKey: false as const,
          supportsCompareAndSet: false as const,
          supportsFieldSchemaVerification: true as const,
        },
        tools: {
          getRecordRegistered: true,
          prepareUpdateRegistered: true,
          qualified: true,
        },
        resources: this.cloudConnectorService.listResources().map(r => ({
          resourceId: r.resourceId,
          connectorKind: r.connectorKind,
          label: r.label,
          projectCode: r.projectCode,
          feishuAppId: r.feishuAppId,
          feishuTenantKey: r.feishuTenantKey,
          appToken: r.appToken,
          tableId: r.tableId,
          recordId: r.recordId,
          readProjectionFields: r.readProjectionFields,
          writableField: r.writableField,
          authMode: r.authMode,
          status: r.status,
          readEnabled: r.readEnabled,
          writeEnabled: r.writeEnabled,
          allowedApproverMemberIds: r.allowedApproverMemberIds,
          callerCredentialConfigured: false,
          callerCredentialExpired: false,
          callerHasReadScope: false,
          callerHasWriteScope: false,
        })),
        writeCounts: { prepared: 0, approved: 0, submitted: 0, settled: 0, uncertain: 0, failed: 0, rejected: 0, expired: 0, cancelled: 0 },
        disabledCapabilities: this.cloudConnectorService.listDisabledConnectorCapabilities(),
      }
      : undefined)
    const effectiveTools = resolveEffectiveSeatCapabilities({
      manifestVersion: spec.manifest.manifestVersion,
      sourceKind: spec.manifest.sourceKind,
      seat: spec.leadSeat,
      role: isTeam ? 'team-lead' : 'private',
      audience,
      disabledCapabilities: this.cloudDeploymentStore.listDisabledCapabilities(spec.manifest.target.id),
      revisionApprovedAtSeq: spec.revision.approvedAtSeq ?? null,
      ...(syncConnectorReadiness !== undefined ? { connectorReadiness: syncConnectorReadiness } : {}),
      ...(this.lastProjectReadiness !== undefined ? { projectReadiness: this.lastProjectReadiness } : {}),
      disabledProjectCapabilities: this.cloudDeploymentStore.listDisabledProjectCapabilities(spec.manifest.target.id, spec.projectCode),
      ...(this.cloudConnectorService !== undefined
        ? {
          disabledConnectorCapabilities: this.cloudConnectorService.listDisabledConnectorCapabilities(spec.manifest.target.id),
          revisionApprovedAtConnectorSeq: this.cloudConnectorService.getRevisionApprovedAtConnectorSeq(spec.revisionId),
        }
        : {}),
    }).effectiveTools
    const restored: PinnedSessionExecution = {
      deliveryKey: receipt.deliveryKey,
      taskId: pin.taskId ?? receipt.deliveryKey,
      employeeId: spec.manifest.target.id,
      actorId: person !== undefined ? personKey(person) : `${identity.provider}:${identity.senderId}`,
      ownerMemberId: restoredOwnerMember,
      revisionId: spec.revisionId,
      generation: spec.generation,
      projectCode: spec.projectCode,
      role: isTeam ? 'team-lead' : 'private',
      seatId: spec.leadSeat.seatId,
      modelRoute: {
        provider: spec.leadSeat.modelRoute.provider,
        model: spec.leadSeat.modelRoute.model,
        ...(spec.leadSeat.modelRoute.reasoningEffort !== undefined ? { reasoningEffort: spec.leadSeat.modelRoute.reasoningEffort } : {}),
      },
      allowedTools: effectiveTools,
      snapshotVersion: spec.snapshotVersion,
      snapshotPath: spec.snapshotPath,
      draftPath,
      readableSnapshotFiles,
      audience,
      audienceScope: spec.audienceScope,
      recipientPolicy: spec.recipientPolicy,
      dmMode: spec.dmMode,
      boundGroupChatId: spec.pin.boundGroupChatId ?? spec.boundRoute?.chatId ?? null,
      boundRouteId: spec.boundRoute?.routeId ?? null,
      destination: audience === 'group' && spec.recipientPolicy !== 'group_reply'
        ? (spec.pin.requesterDmChatId ?? null)
        : identity.chatId,
      identity,
      approvers: spec.approvers,
      readers: spec.readers,
      ...(person !== undefined ? { person } : {}),
    }
    this.pinnedSessions.set(sessionId, restored)
    return restored
  }

  /**
   * Read the opt-in group-to-requester private DM router when configured on this runtime.
   *
   * @returns Active group-to-DM router, or undefined when disabled.
   */
  getGroupDmRouter(): GroupDmRouter | undefined {
    return this.groupDm
  }

  /**
   * Attach the durable scheduled dispatch controller owned by this runtime.
   * If an outbound sink was already attached, it is bound immediately.
   *
   * @param controller - Reconciled scheduled dispatch controller.
   */
  attachScheduledDispatchController(controller: ScheduledDispatchController): void {
    this.detachScheduledSinkFn?.()
    this.detachScheduledSinkFn = undefined
    this.scheduledController = controller
    if (this.pendingScheduledSink !== undefined) {
      this.detachScheduledSinkFn = controller.attachOutboundSink(this.pendingScheduledSink)
    }
  }

  /**
   * Attach the platform outbound sink used by opt-in scheduled private DM deliveries.
   *
   * @param sink - Live Feishu private-DM verifier and sender.
   * @returns Disposer detaching this sink and unregistering the ScheduleService dispatcher.
   */
  attachScheduledOutboundSink(sink: ScheduledOutboundSink): () => void {
    this.detachScheduledSinkFn?.()
    this.detachScheduledSinkFn = undefined
    this.pendingScheduledSink = sink
    if (this.scheduledController !== undefined) {
      this.detachScheduledSinkFn = this.scheduledController.attachOutboundSink(sink)
    }
    return () => {
      if (this.pendingScheduledSink === sink) {
        this.pendingScheduledSink = undefined
        this.detachScheduledSinkFn?.()
        this.detachScheduledSinkFn = undefined
      }
    }
  }

  /**
   * Create the target executor seam connecting `ScheduledDispatchController` to real
   * `Agent | StandingTeam | Flow` execution through this runtime's durable session and grant pipeline.
   *
   * @param configuredGroupChatIds - Group chat IDs that must never be accepted as private DM targets.
   * @param extraIsObservedGroupChat - Optional predicate checking durably observed group chats even when group-to-DM routing is disabled.
   * @returns Target executor bound to this runtime instance.
   */
  createScheduledTargetExecutor(
    configuredGroupChatIds: readonly string[] = [],
    extraIsObservedGroupChat?: (chatId: string) => boolean,
  ): ScheduledTargetExecutor {
    return {
      checkPersonGrant: person => this.tasks !== undefined
        && this.tasks.roleInProject(person) !== 'absent'
        && this.selfServicePairingService?.hasIncompleteEnrollment([person]) !== true,
      currentSnapshotVersion: async () => {
        if (!this.tasks) throw new Error('Private route is not configured for scheduled dispatches')
        const snapshot = await this.tasks.currentSnapshot()
        if (!snapshot) throw new Error('No published project snapshot is available for scheduled dispatches')
        return snapshot.version
      },
      isObservedGroupChat: chatId => configuredGroupChatIds.includes(chatId)
        || extraIsObservedGroupChat?.(chatId) === true
        || this.groupDm?.isObservedGroupChat(chatId) === true
        || this.teams?.isGroupChat(chatId) === true,
      executeTarget: input => this.executeScheduledTarget(input),
    }
  }

  private async executeScheduledTarget(input: {
    readonly occurrenceKey: string
    readonly deliveryKey: string
    readonly requestId: string
    readonly operatorId: string
    readonly person: VerifiedPerson
    readonly dmChatId: string
    readonly target: DispatchTarget
    readonly prompt: string
    readonly snapshotVersion: string
    readonly clientTimeZone: string
  }): Promise<{
    readonly taskId: string | null
    readonly sessionId: string
    readonly replyText: string
    readonly snapshotVersion: string
  }> {
    this.lifetime.signal.throwIfAborted()
    if (!this.tasks) throw new Error('Private route is not configured for scheduled dispatches')
    const operatorId = parseOperatorId(input.operatorId)
    if (!this.config.operatorIds.includes(operatorId)) throw new Error('Unauthorized runtime operator for scheduled dispatch')
    const existingReceipt = this.receiptStorage.getReceipt(input.deliveryKey)
    if (existingReceipt) {
      const existingCompletion = this.completions.get(input.deliveryKey)
      if (existingCompletion) await existingCompletion
      const delivery = await this.handleGetDelivery({
        id: `sched-get:${input.occurrenceKey}`,
        type: 'get_delivery',
        deliveryKey: input.deliveryKey,
        sessionId: existingReceipt.sessionId,
      })
      if (delivery.reconciliation.state !== 'completed' || delivery.reconciliation.resultText === null) {
        throw new Error(`Scheduled execution did not complete (state=${delivery.reconciliation.state})`)
      }
      const existingTask = this.tasks.taskForSession(existingReceipt.sessionId)
      const existingTeam = this.teams?.byDelivery(input.deliveryKey)
      return {
        taskId: existingTeam?.taskId ?? existingTask?.taskId ?? null,
        sessionId: existingReceipt.sessionId,
        replyText: delivery.reconciliation.resultText,
        snapshotVersion: existingTeam?.snapshotVersion ?? existingTask?.snapshotVersion ?? input.snapshotVersion,
      }
    }

    const rawPrepared = await this.prepareDispatchedTarget({
      channel: 'scheduled',
      target: input.target,
      deliveryKey: input.deliveryKey,
      requestId: input.requestId,
      prompt: input.prompt,
      person: input.person,
      audienceChatId: input.dmChatId,
      audience: 'private',
      teamRequest: {
        id: `sched-sub:${input.occurrenceKey}`,
        type: 'submit_delivery',
        deliveryKey: input.deliveryKey,
        requestId: input.requestId,
        operatorId,
        prompt: input.prompt,
        sessionId: null,
        clientTimeZone: input.clientTimeZone,
      },
    })
    if (rawPrepared.kind !== 'task' && rawPrepared.kind !== 'team') {
      throw new IpcNotAdmittedError('Scheduled standing team roster is busy with another task')
    }
    const prepared = rawPrepared

    this.reservedDeliveries.add(input.deliveryKey)
    let sessionId: string
    let taskId: string | null = null
    let snapshotVersion = input.snapshotVersion
    let completion: Promise<void>
    try {
      const agent = prepared.kind === 'team'
        ? await this.admitTeam(operatorId, prepared)
        : await this.admitBound(operatorId, prepared.command)
      this.lifetime.signal.throwIfAborted()
      sessionId = agent.session.id
      const task = this.tasks.taskForSession(agent.session.id)
      if (prepared.kind === 'team') {
        taskId = prepared.task.taskId
        snapshotVersion = prepared.task.snapshotVersion
      } else if (task) {
        taskId = task.taskId
        snapshotVersion = task.snapshotVersion
      }
      const useChecklistFlow = prepared.kind === 'task'
        && task !== undefined
        && this.checklistFlow !== undefined
        && prepared.disableChecklistFlow !== true
      const syntheticRequest: SubmitDeliveryRequest = {
        id: `sched-sub:${input.occurrenceKey}`,
        type: 'submit_delivery',
        deliveryKey: input.deliveryKey,
        requestId: input.requestId,
        operatorId,
        prompt: input.prompt,
        sessionId: null,
        clientTimeZone: input.clientTimeZone,
      }
      const text = useChecklistFlow ? input.prompt : await this.loggedPrompt(syntheticRequest, prepared, task)
      const receipt = await this.receiptStorage.recordAdmitting({
        deliveryKey: input.deliveryKey,
        sessionId: agent.session.id,
        requestId: input.requestId,
        operatorId,
        ...(useChecklistFlow ? { executionMode: 'checklist_flow' as const } : {}),
      })
      this.lifetime.signal.throwIfAborted()
      this.activeAgents.set(input.deliveryKey, agent)
      if (useChecklistFlow) {
        const admitted = this.receiptStorage.markAdmitted(input.deliveryKey)
        completion = this.runChecklistFlow(
          input.deliveryKey, agent, task, input.prompt, input.clientTimeZone, receipt, admitted,
        )
        this.activeFlows.set(input.deliveryKey, completion)
        this.completions.set(input.deliveryKey, completion)
        void completion.finally(() => {
          if (this.activeFlows.get(input.deliveryKey) === completion) this.activeFlows.delete(input.deliveryKey)
          if (this.completions.get(input.deliveryKey) === completion) this.completions.delete(input.deliveryKey)
        }).catch(() => undefined)
        await admitted
      } else {
        try {
          agent.followup(createUserMessage({
            content: [{ type: 'text', text }],
            source: createImPromptSource(brandString<SessionRequestId>(receipt.requestId), input.clientTimeZone),
          }))
        } catch (error) {
          this.activeAgents.delete(input.deliveryKey)
          throw error
        }
        const admitted = this.receiptStorage.markAdmitted(input.deliveryKey)
        completion = this.finishDelivery(input.deliveryKey, agent, admitted)
        this.completions.set(input.deliveryKey, completion)
        void completion.finally(() => {
          if (this.completions.get(input.deliveryKey) === completion) this.completions.delete(input.deliveryKey)
        }).catch(() => undefined)
        await admitted
      }
    } finally {
      this.reservedDeliveries.delete(input.deliveryKey)
    }

    await completion
    const delivery = await this.handleGetDelivery({
      id: `sched-get:${input.occurrenceKey}`,
      type: 'get_delivery',
      deliveryKey: input.deliveryKey,
      sessionId,
    })
    if (delivery.reconciliation.state !== 'completed' || delivery.reconciliation.resultText === null) {
      throw new Error(`Scheduled target execution did not complete (state=${delivery.reconciliation.state})`)
    }
    return {
      taskId,
      sessionId,
      replyText: delivery.reconciliation.resultText,
      snapshotVersion,
    }
  }

  /**
   * Check whether a delivery is currently reserved for admission or running an active Agent.
   *
   * @param deliveryKey - Canonical ingress delivery key.
   * @returns True while the delivery has active in-flight work.
   */
  isDeliveryInFlight(deliveryKey: string): boolean {
    return this.reservedDeliveries.has(deliveryKey) || this.activeAgents.has(deliveryKey)
  }

  /**
   * Admit a fresh delivery once. An existing receipt is never followed up again.
   * @param request - Validated IPC submission.
   * @returns Admission status correlated with the caller's frame ID.
   */
  async handleSubmitDelivery(request: SubmitDeliveryRequest): Promise<SubmitDeliveryResponse> {
    try {
      return await this.submitDelivery(request)
    } catch (error) {
      if (
        !(error instanceof IpcNotAdmittedError)
        && !this.reservedDeliveries.has(request.deliveryKey)
        && !this.activeAgents.has(request.deliveryKey)
      ) {
        await this.attachmentStaging?.discardDelivery(request.deliveryKey)
      }
      if (error instanceof TaskAdmissionError) {
        const reservedTeam = this.teams?.byDelivery(request.deliveryKey)
        if (reservedTeam && this.teams && !this.receiptStorage.getReceipt(request.deliveryKey)
          && this.teams.requestIdFor(reservedTeam, request.deliveryKey) === request.requestId
          && (reservedTeam.queue === 'running' || reservedTeam.queue === 'queued')) {
          await this.teams.settle(reservedTeam.leadSessionId, error.code === 'revoked' ? 'cancelled' : 'failed')
        }
        throw new IpcAdmissionRejectedError(error.message)
      }
      if (error instanceof CloudDeploymentError && error.code === 'UNKNOWN_GENERATION') {
        throw new IpcAdmissionRejectedError(error.message)
      }
      throw error
    }
  }

  private async submitDelivery(request: SubmitDeliveryRequest): Promise<SubmitDeliveryResponse> {
    this.lifetime.signal.throwIfAborted()
    if (this.backgroundFailure) throw new Error('Runtime settlement failed', { cause: this.backgroundFailure })
    const operatorId = parseOperatorId(request.operatorId)
    if (!this.config.operatorIds.includes(operatorId)) throw new Error('Unauthorized runtime operator')
    const identity = parseIngressDeliveryKey(request.deliveryKey)
    if (encodeIngressDeliveryKey(identity) !== request.deliveryKey) throw new Error('Noncanonical delivery key')
    const conversationKey = JSON.stringify([identity.provider, identity.appId, identity.tenantId, identity.chatId, identity.senderId])
    const previous = this.admissions.get(conversationKey)
    if (previous) await previous.catch(() => undefined)
    this.lifetime.signal.throwIfAborted()
    // Reserve before the first admission await; a queued caller re-enters to observe this reservation.
    if (this.admissions.has(conversationKey)) return this.handleSubmitDelivery(request)
    const pending = this.admit(request, conversationKey, operatorId)
    this.admissions.set(conversationKey, pending)
    try {
      return await pending
    } finally {
      if (this.admissions.get(conversationKey) === pending) this.admissions.delete(conversationKey)
    }
  }

  private async admit(request: SubmitDeliveryRequest, conversationKey: string, operatorId: OperatorId): Promise<SubmitDeliveryResponse> {
    const existing = this.receiptStorage.getReceipt(request.deliveryKey)
    if (existing) {
      await this.attachmentStaging?.discardDelivery(request.deliveryKey)
      if (existing.requestId !== request.requestId || existing.operatorId !== operatorId
        || (request.sessionId !== null && existing.sessionId !== request.sessionId)) {
        throw new Error('Conflicting delivery receipt identity')
      }
      return this.acknowledge(request.id, existing)
    }
    if (this.cloudDeploymentStore !== undefined) {
      const identityForRoute = parseIngressDeliveryKey(request.deliveryKey)
      const parsedCoentry = parseImProjectCoentryCommand(request.prompt)
      let boundGroupProjectCode: string | undefined
      if (identityForRoute.chatType === 'group') {
        if (identityForRoute.provider === 'dingtalk') {
          boundGroupProjectCode = this.cloudDingTalkStore?.listGroupRoutes({ enabled: true }).find(route => (
            route.clientId === identityForRoute.appId
            && route.corpId === identityForRoute.tenantId
            && route.conversationId === identityForRoute.chatId
          ))?.projectCode
        } else {
          boundGroupProjectCode = this.cloudDeploymentStore.listBoundGroupRoutes().find(route => (
            route.enabled
            && route.disabledAt === null
            && route.appId === identityForRoute.appId
            && route.chatId === identityForRoute.chatId
          ))?.projectCode
        }
        if (parsedCoentry !== null) {
          const requestedProj = parsedCoentry.projectCode
          if (requestedProj !== undefined && boundGroupProjectCode !== undefined && requestedProj !== boundGroupProjectCode) {
            throw new TaskAdmissionError(
              'grant-mismatch',
              `Group chat '${identityForRoute.chatId}' is bound exclusively to project '${boundGroupProjectCode}' and cannot target project '${requestedProj}'`,
            )
          }
        }
      }
      let dmSelectedProjectCode: string | undefined
      if (identityForRoute.chatType !== 'group') {
        const requestedProj = parsedCoentry?.projectCode
        dmSelectedProjectCode = requestedProj ?? this.imSelectedProjectByConversation.get(conversationKey)
      }
      const projectCodeOverride = boundGroupProjectCode ?? dmSelectedProjectCode
      const previewPin = this.cloudDeploymentStore.previewDeliveryPin(
        request.deliveryKey,
        request.deploymentGeneration,
        projectCodeOverride !== undefined ? { projectCodeOverride } : undefined,
      )
      const previewSpec = this.cloudDeploymentStore.resolvePinnedExecution(previewPin)
      if (previewSpec !== undefined) {
        return this.admitPublishedDelivery(request, operatorId, previewSpec, {
          conversationKey,
          ...(projectCodeOverride !== undefined ? { projectCodeOverride } : {}),
        })
      }
      await this.cloudDeploymentStore.pinDeliveryForAdmission(
        request.deliveryKey,
        request.deploymentGeneration,
        projectCodeOverride !== undefined ? { projectCodeOverride } : undefined,
      )
    }
    const prepared = this.tasks || this.teams ? await this.prepareAdmission(request) : undefined
    // Deterministic unpaired group-to-DM pairing guidance never opens an Agent/Session or invokes the LLM.
    if (prepared?.kind === 'group_notice') {
      await this.attachmentStaging?.discardDelivery(request.deliveryKey)
      const noticeSessionId = `group-dm-notice:${request.requestId}`
      const receipt = await this.receiptStorage.recordAdmitting({
        deliveryKey: request.deliveryKey,
        sessionId: noticeSessionId,
        requestId: request.requestId,
        operatorId,
      })
      await this.receiptStorage.markAdmitted(request.deliveryKey)
      await this.receiptStorage.markCompleted(request.deliveryKey, prepared.noticeText)
      return {
        id: request.id,
        type: 'submit_delivery_ack',
        deliveryKey: request.deliveryKey,
        sessionId: noticeSessionId,
        requestId: receipt.requestId,
        status: 'completed',
      }
    }
    // A queued team row is not a model turn. Record it while the one running turn still holds the slot.
    if (prepared?.kind === 'queued') {
      return {
        id: request.id, type: 'submit_delivery_ack', deliveryKey: request.deliveryKey,
        sessionId: prepared.sessionId, requestId: prepared.requestId, status: 'admitted',
      }
    }
    if (this.activeAgents.size + this.reservedDeliveries.size >= this.config.maxActiveDeliveries) {
      throw new IpcNotAdmittedError('Runtime active delivery limit reached')
    }
    this.reservedDeliveries.add(request.deliveryKey)
    try {
      const agent = prepared?.kind === 'team'
        ? await this.admitTeam(operatorId, prepared)
        : prepared?.kind === 'task'
          ? await this.admitBound(operatorId, prepared.command)
          : prepared?.kind === 'talk'
            ? await this.openConversation(operatorId, request, prepared.route, prepared.publicText, prepared.audience)
            : await this.agentProvider.getOrCreateAgent(conversationKey, operatorId, this.lifetime.signal)
      this.lifetime.signal.throwIfAborted()
      if (request.sessionId !== null && request.sessionId !== agent.session.id) throw new Error('Session is not bound to this conversation')
      if (Array.from(this.activeAgents.values()).includes(agent)) throw new Error('Conversation has an unfinished delivery')
      if (agent.status !== 'idle') throw new IpcNotAdmittedError('Conversation agent is not yet idle')
      const logged = await this.agentProvider.readSessionLog(agent.session.id)
      const already = promptIsLogged(logged, request.requestId)
      const task = this.tasks?.taskForSession(agent.session.id)
      if (this.groupDm?.getDispatch(request.deliveryKey)) {
        if (prepared?.kind === 'team') {
          await this.groupDm.attachExecution(request.deliveryKey, {
            taskId: prepared.task.taskId,
            sessionId: prepared.task.leadSessionId,
            snapshotVersion: prepared.task.snapshotVersion,
          })
        } else if (task) {
          await this.groupDm.attachExecution(request.deliveryKey, {
            taskId: task.taskId,
            sessionId: task.sessionId,
            snapshotVersion: task.snapshotVersion,
          })
        }
      }
      const useChecklistFlow = prepared?.kind === 'task'
        && prepared.route === 'new'
        && task !== undefined
        && this.checklistFlow !== undefined
        && prepared.disableChecklistFlow !== true
      const text = already || useChecklistFlow ? request.prompt : await this.loggedPrompt(request, prepared, task)
      const receipt = await this.receiptStorage.recordAdmitting({
        deliveryKey: request.deliveryKey, sessionId: agent.session.id,
        requestId: request.requestId, operatorId,
        ...(useChecklistFlow ? { executionMode: 'checklist_flow' as const } : {}),
      })
      this.lifetime.signal.throwIfAborted()
      // The receipt is durable before the public inbox call; a failure after this point is uncertain.
      this.activeAgents.set(request.deliveryKey, agent)
      if (useChecklistFlow) {
        const admitted = this.receiptStorage.markAdmitted(request.deliveryKey)
        const flowRun = this.runChecklistFlow(
          request.deliveryKey, agent, task, prepared.command.prompt, request.clientTimeZone, receipt, admitted,
        )
        this.activeFlows.set(request.deliveryKey, flowRun)
        this.completions.set(request.deliveryKey, flowRun)
        void flowRun.finally(() => {
          if (this.activeFlows.get(request.deliveryKey) === flowRun) this.activeFlows.delete(request.deliveryKey)
          if (this.completions.get(request.deliveryKey) === flowRun) this.completions.delete(request.deliveryKey)
        }).catch((error: unknown) => {
          this.backgroundFailure ??= error instanceof Error ? error : new Error('Checklist flow settlement failed', { cause: error })
        })
        await admitted
        return { id: request.id, type: 'submit_delivery_ack', deliveryKey: request.deliveryKey,
          sessionId: agent.session.id, requestId: receipt.requestId, status: 'admitted' }
      }
      try {
        if (!already) {
          agent.followup(createUserMessage({
            content: [{ type: 'text', text }],
            source: createImPromptSource(brandString<SessionRequestId>(receipt.requestId), request.clientTimeZone),
          }))
        }
      } catch (error) {
        this.activeAgents.delete(request.deliveryKey)
        throw error
      }
      const admitted = this.receiptStorage.markAdmitted(request.deliveryKey)
      const completion = this.finishDelivery(request.deliveryKey, agent, admitted)
      this.completions.set(request.deliveryKey, completion)
      // Keep failures observable through getDelivery and shutdown; never create an unhandled rejection.
      void completion.finally(() => {
        if (this.completions.get(request.deliveryKey) === completion) this.completions.delete(request.deliveryKey)
      }).catch((error: unknown) => {
        this.backgroundFailure ??= error instanceof Error ? error : new Error('Delivery settlement failed', { cause: error })
      })
      await admitted
      await this.attachmentStaging?.discardDelivery(request.deliveryKey)
      return { id: request.id, type: 'submit_delivery_ack', deliveryKey: request.deliveryKey,
        sessionId: agent.session.id, requestId: receipt.requestId, status: 'admitted' }
    } finally {
      this.reservedDeliveries.delete(request.deliveryKey)
    }
  }

  private async admitPublishedDelivery(
    request: SubmitDeliveryRequest,
    operatorId: OperatorId,
    pinnedSpec: PinnedManifestExecution,
    routingContext?: {
      readonly conversationKey: string
      readonly projectCodeOverride?: string | undefined
    },
  ): Promise<SubmitDeliveryResponse> {
    if (this.cloudDeploymentStore === undefined) {
      throw new Error('Cloud deployment store is not configured')
    }
    const identity = parseIngressDeliveryKey(request.deliveryKey)
    if (identity.chatType === 'group' && request.groupAudience !== undefined) {
      this.dynamicGroupAudiences.set(identity.chatId, request.groupAudience)
      if (this.projectPublication !== undefined && pinnedSpec.boundRoute !== null) {
        this.projectPublication.recordGroupObservation({
          appId: pinnedSpec.boundRoute.appId,
          feishuTenantId: pinnedSpec.boundRoute.feishuTenantId ?? pinnedSpec.boundRoute.tenantId,
          chatId: pinnedSpec.boundRoute.chatId,
          observation: request.groupAudience,
        })
      }
    }
    const { audience, person, readableSnapshotFiles, requesterDmChatId } = this.evaluatePublishedAudienceAdmission(
      identity,
      pinnedSpec,
      request.groupAudience,
      request.requesterDmChatId,
    )
    const inventory = this.cloudDeploymentStore.capabilities()
    if (
      inventory.availableModelRoutes.length > 0
      && !inventory.availableModelRoutes.some(
        route => route.provider === pinnedSpec.leadSeat.modelRoute.provider && route.model === pinnedSpec.leadSeat.modelRoute.model,
      )
    ) {
      throw new TaskAdmissionError(
        'grant-mismatch',
        `Approved model route '${pinnedSpec.leadSeat.modelRoute.provider}/${pinnedSpec.leadSeat.modelRoute.model}' is not available on this Linux host`,
      )
    }
    if (
      inventory.provisionedModelCredentialRefs.length > 0
      && !inventory.provisionedModelCredentialRefs.includes(pinnedSpec.leadSeat.modelCredentialRef)
    ) {
      throw new TaskAdmissionError(
        'grant-mismatch',
        `Approved model credential reference '${pinnedSpec.leadSeat.modelCredentialRef}' is not provisioned on this Linux host`,
      )
    }
    const isTeam = pinnedSpec.manifest.dispatchTarget.kind === 'standing_team'
    const webReadiness = await this.cloudDeploymentStore.resolveWebReadiness()
    const connectorReadiness = await this.cloudDeploymentStore.resolveConnectorReadiness()
    const projectReadiness = await this.cloudDeploymentStore.resolveProjectReadiness()
    if (connectorReadiness !== undefined) this.lastConnectorReadiness = connectorReadiness
    if (projectReadiness !== undefined) this.lastProjectReadiness = projectReadiness
    const effectiveResolution = resolveEffectiveSeatCapabilities({
      manifestVersion: pinnedSpec.manifest.manifestVersion,
      sourceKind: pinnedSpec.manifest.sourceKind,
      seat: pinnedSpec.leadSeat,
      role: isTeam ? 'team-lead' : 'private',
      audience,
      ...(webReadiness !== undefined ? { availableOptionalTools: availableOptionalWebToolsFromReadiness(webReadiness) } : {}),
      disabledCapabilities: this.cloudDeploymentStore.listDisabledCapabilities(pinnedSpec.manifest.target.id),
      revisionApprovedAtSeq: pinnedSpec.revision.approvedAtSeq ?? null,
      ...(webReadiness !== undefined ? { groupWebGrantsSupported: webReadiness.groupWebGrantsSupported } : {}),
      ...(connectorReadiness !== undefined ? { connectorReadiness } : {}),
      ...(projectReadiness !== undefined ? { projectReadiness } : {}),
      disabledProjectCapabilities: this.cloudDeploymentStore.listDisabledProjectCapabilities(
        pinnedSpec.manifest.target.id,
        pinnedSpec.projectCode,
      ),
      ...(this.cloudConnectorService !== undefined
        ? {
          disabledConnectorCapabilities: this.cloudConnectorService.listDisabledConnectorCapabilities(pinnedSpec.manifest.target.id),
          revisionApprovedAtConnectorSeq: this.cloudConnectorService.getRevisionApprovedAtConnectorSeq(pinnedSpec.revisionId),
        }
        : {}),
    })
    const effectiveAllowedTools = effectiveResolution.effectiveTools
    const actorId = person !== undefined
      ? personKey(person)
      : identity.provider === 'dingtalk'
        ? dingTalkPersonKey(identity.appId, identity.tenantId, identity.senderId)
        : `${identity.provider}:${identity.senderId}`
    const dingTalkGrant = identity.provider === 'dingtalk' && this.cloudDingTalkStore !== undefined
      ? this.cloudDingTalkStore.findActiveParticipantGrant({
        projectCode: pinnedSpec.projectCode,
        clientId: identity.appId,
        corpId: identity.tenantId,
        senderId: identity.senderId,
      })
      : undefined
    const feishuParticipantMatch = person !== undefined
      ? this.cloudDeploymentStore
        .listFeishuParticipantGrants({ projectCode: pinnedSpec.projectCode, status: 'active' })
        .find(grant => personKey(grant.person) === actorId)
      : undefined
    const ownerMember = person !== undefined
      ? (feishuParticipantMatch?.memberId
        ?? this.cloudDeploymentStore.listAllOrgMembers().find(
          m => m.feishuPerson !== null
            && m.feishuPerson !== undefined
            && personKey(m.feishuPerson) === actorId,
        )?.memberId
        ?? null)
      : (dingTalkGrant?.memberId ?? null)
    const conversationScope: CloudConversationScope = {
      channel: identity.provider,
      appId: identity.appId,
      enterpriseId: identity.tenantId,
      chatId: identity.chatId,
      chatType: audience === 'group' ? 'group' : 'p2p',
      personKey: actorId,
      employeeId: pinnedSpec.manifest.target.id,
    }
    const parsedCoentryCmd = parseImProjectCoentryCommand(request.prompt)
    if (parsedCoentryCmd !== null && this.cloudProjectWorkspaceService !== undefined) {
      if (parsedCoentryCmd.kind === 'select_project') {
        if (audience === 'group' && parsedCoentryCmd.projectCode !== pinnedSpec.projectCode) {
          throw new TaskAdmissionError(
            'grant-mismatch',
            `Bound group chat cannot switch to project '${parsedCoentryCmd.projectCode}' (bound to '${pinnedSpec.projectCode}')`,
          )
        }
        const canAccessSelected = parsedCoentryCmd.projectCode === pinnedSpec.projectCode
          || (ownerMember !== null && this.cloudDeploymentStore.listActiveOrgMembers().some(
            m => m.memberId === ownerMember && m.authorizedProjects.includes(parsedCoentryCmd.projectCode),
          ))
        if (!canAccessSelected) {
          throw new TaskAdmissionError(
            'grant-mismatch',
            `Caller is not authorized for project '${parsedCoentryCmd.projectCode}'`,
          )
        }
        if (routingContext?.conversationKey !== undefined && audience !== 'group') {
          this.imSelectedProjectByConversation.set(routingContext.conversationKey, parsedCoentryCmd.projectCode)
        }
        const selectSessionId = `im-coentry:${request.requestId}`
        const selectReceipt = await this.receiptStorage.recordAdmitting({
          deliveryKey: request.deliveryKey,
          sessionId: selectSessionId,
          requestId: request.requestId,
          operatorId,
        })
        await this.receiptStorage.markAdmitted(request.deliveryKey)
        await this.receiptStorage.markCompleted(
          request.deliveryKey,
          `已选择项目工作区：${parsedCoentryCmd.projectCode}`,
        )
        return {
          id: request.id,
          type: 'submit_delivery_ack',
          deliveryKey: request.deliveryKey,
          sessionId: selectSessionId,
          requestId: selectReceipt.requestId,
          status: 'completed',
        }
      }

      if (
        audience === 'group'
        && parsedCoentryCmd.projectCode !== undefined
        && parsedCoentryCmd.projectCode !== pinnedSpec.projectCode
      ) {
        throw new TaskAdmissionError(
          'grant-mismatch',
          `Bound group chat is bound exclusively to project '${pinnedSpec.projectCode}' and cannot target '${parsedCoentryCmd.projectCode}'`,
        )
      }

      const coentryMember = ownerMember !== null ? this.cloudDeploymentStore.getOrgMember(ownerMember) : undefined
      const coentryDevice: AuthenticatedOrgDevice = {
        tenantId: pinnedSpec.revision.tenantId,
        organizationName: coentryMember?.organizationName ?? 'Organization',
        memberId: coentryMember?.memberId ?? actorId,
        displayName: coentryMember?.displayName ?? dingTalkGrant?.label ?? actorId,
        role: coentryMember?.role ?? 'member',
        deviceId: `im-coentry:${identity.provider}:${identity.senderId}`,
        deviceLabel: `Verified ${identity.provider} IM co-entry`,
        publicKeyFingerprint: 'im-coentry',
        authorizedProjects: coentryMember?.authorizedProjects ?? [pinnedSpec.projectCode],
        feishuPerson: coentryMember?.feishuPerson ?? person ?? null,
      }
      const liveGroupReadable = audience === 'private'
        ? true
        : identity.provider === 'dingtalk'
          ? (() => {
            const dtRoute = this.cloudDingTalkStore?.findActiveGroupRoute({
              projectCode: pinnedSpec.projectCode,
              clientId: identity.appId,
              corpId: identity.tenantId,
              conversationId: identity.chatId,
            })
            return dtRoute !== undefined && (dtRoute.recipientPolicy === 'dm_only' || dtRoute.groupReadable)
          })()
          : (() => {
            const feishuRoute = this.cloudDeploymentStore.listBoundGroupRoutes().find(route => (
              route.enabled
              && route.disabledAt === null
              && route.projectCode === pinnedSpec.projectCode
              && route.appId === identity.appId
              && route.chatId === identity.chatId
            ))
            return feishuRoute !== undefined && (feishuRoute.recipientPolicy === 'dm_only' || feishuRoute.groupReadable)
          })()
      const imCoentryCtx = {
        channel: identity.provider,
        audience,
        personKey: actorId,
        linkedMemberId: ownerMember,
        groupReadable: liveGroupReadable,
        chatId: identity.chatId,
        verifyLive: () => {
          if (identity.provider === 'dingtalk' && this.cloudDingTalkStore !== undefined) {
            const verdict = this.cloudDingTalkStore.evaluateLiveAccess({
              projectCode: pinnedSpec.projectCode,
              clientId: identity.appId,
              corpId: identity.tenantId,
              conversationId: identity.chatId,
              senderId: identity.senderId,
              chatType: audience === 'group' ? 'group' : 'p2p',
              isOrgMemberActive: (memberId, projectCode) => this.cloudDeploymentStore?.listActiveOrgMembers().some(
                m => m.memberId === memberId && m.authorizedProjects.includes(projectCode),
              ) ?? false,
            })
            return verdict.allowed ? { allowed: true as const } : { allowed: false as const, reason: verdict.reason }
          }
          const feishuAuth = this.cloudDeploymentStore?.evaluateLivePublishedParticipantAuthorization({
            revisionId: pinnedSpec.revisionId,
            projectCode: pinnedSpec.projectCode,
            audienceScope: pinnedSpec.audienceScope,
            audience,
            publishedAllowlist: [...pinnedSpec.readers, ...pinnedSpec.approvers],
            boundGroupChatId: pinnedSpec.boundRoute?.chatId ?? null,
            boundRouteId: pinnedSpec.boundRoute?.routeId ?? null,
            identity,
            hasStaticTaskAuthorityGrant: this.tasks !== undefined
              && pinnedSpec.projectCode === this.tasks.route.projectCode
              && person !== undefined
              && this.tasks.roleInProject(person) !== 'absent',
          })
          if (!feishuAuth || !feishuAuth.allowed) {
            return { allowed: false as const, reason: feishuAuth?.reason ?? 'Participant authorization revoked' }
          }
          return { allowed: true as const }
        },
      }
      await this.cloudDeploymentStore.pinDeliveryForAdmission(
        request.deliveryKey,
        request.deploymentGeneration,
        {
          ...(requesterDmChatId !== undefined ? { requesterDmChatId } : {}),
          ...(routingContext?.projectCodeOverride !== undefined ? { projectCodeOverride: routingContext.projectCodeOverride } : {}),
        },
      )
      const replyText = await executeImProjectCoentryCommand({
        command: parsedCoentryCmd,
        projectCode: pinnedSpec.projectCode,
        deliveryKey: request.deliveryKey,
        channel: identity.provider,
        device: coentryDevice,
        imCoentryCtx,
        projectWorkspace: this.cloudProjectWorkspaceService,
      })
      const coentrySessionId = `im-coentry:${request.requestId}`
      const coentryReceipt = await this.receiptStorage.recordAdmitting({
        deliveryKey: request.deliveryKey,
        sessionId: coentrySessionId,
        requestId: request.requestId,
        operatorId,
      })
      await this.receiptStorage.markAdmitted(request.deliveryKey)
      await this.receiptStorage.markCompleted(request.deliveryKey, replyText)
      return {
        id: request.id,
        type: 'submit_delivery_ack',
        deliveryKey: request.deliveryKey,
        sessionId: coentrySessionId,
        requestId: coentryReceipt.requestId,
        status: 'completed',
      }
    }
    const isTopicReset = isPublishedTopicReset(request.prompt)
    const parsedWebCommand = parseFeishuPublicWebCommand(request.prompt)
    let pinnedTaskId = pinnedSpec.pin.taskId ?? request.deliveryKey
    let reservedSessionId = request.sessionId !== null
      ? SessionId(request.sessionId)
      : deterministicPublishedSessionId(pinnedSpec.revisionId, request.deliveryKey)
    let resumedClarification: CloudClarificationRecord | undefined
    if (isTopicReset && this.cloudConversationStore !== undefined) {
      await this.cloudConversationStore.resetTopic(conversationScope)
    } else if (!isTopicReset && this.cloudClarificationStore !== undefined) {
      const priorAnswered = this.cloudClarificationStore.findAnsweredByDelivery(request.deliveryKey)
      if (priorAnswered !== undefined) {
        resumedClarification = priorAnswered
      } else {
        const pendingClarification = this.cloudClarificationStore.findPendingForConversation({
          channel: identity.provider,
          appId: identity.appId,
          enterpriseId: identity.tenantId,
          chatId: identity.chatId,
          chatType: audience === 'group' ? 'group' : 'p2p',
          ...(request.quotedMessageId !== undefined ? { quotedMessageId: request.quotedMessageId } : {}),
          ...(request.quotedDeliveryKey !== undefined ? { quotedDeliveryKey: request.quotedDeliveryKey } : {}),
        })
        if (pendingClarification !== undefined) {
          const accepted = await this.cloudClarificationStore.acceptAnswer({
            clarificationId: pendingClarification.clarificationId,
            answerText: request.prompt,
            answerDeliveryKey: request.deliveryKey,
            resumedRequestId: request.requestId,
            personKey: actorId,
            ...(ownerMember !== null ? { memberId: ownerMember } : {}),
            conversation: {
              channel: identity.provider,
              appId: identity.appId,
              enterpriseId: identity.tenantId,
              chatId: identity.chatId,
            },
            verifyLiveGrant: (record) => {
              const rev = this.cloudDeploymentStore?.getRevision(record.revisionId)
              if (!rev || (rev.revokedAt !== undefined && rev.revokedAt !== null)) {
                return { allowed: false, reason: 'Pinned revision for this follow-up question has been revoked' }
              }
              return { allowed: true }
            },
          })
          resumedClarification = accepted.record
        }
      }
      if (resumedClarification !== undefined) {
        pinnedTaskId = resumedClarification.taskId
        reservedSessionId = SessionId(resumedClarification.sessionId)
      }
    }
    let webPermit: PublishedWebTaskPermit | undefined
    if (parsedWebCommand.kind === 'invalid') {
      const guidance = effectiveResolution.effectiveWebCapabilities.length > 0
        ? ` ${formatPublicWebCommandGuidance(effectiveResolution.effectiveWebCapabilities)}`
        : ''
      throw new TaskAdmissionError('grant-mismatch', `${parsedWebCommand.reason}${guidance}`)
    }
    if (parsedWebCommand.kind === 'search' && effectiveResolution.effectiveWebCapabilities.includes('web_search')) {
      webPermit = {
        taskId: pinnedTaskId,
        deliveryKey: request.deliveryKey,
        sessionId: reservedSessionId,
        tenantId: pinnedSpec.revision.tenantId,
        projectCode: pinnedSpec.projectCode,
        employeeId: pinnedSpec.manifest.target.id,
        revisionId: pinnedSpec.revisionId,
        generation: pinnedSpec.generation,
        audience,
        participantKey: actorId,
        commandKind: 'search',
        allowedQuery: parsedWebCommand.query,
        fetchAllowedFromSearchResults: effectiveResolution.effectiveWebCapabilities.includes('web_fetch'),
        authorizedSearchResultUrls: new Set<string>(),
        revokedDuringExecution: false,
      }
    } else if (parsedWebCommand.kind === 'fetch' && effectiveResolution.effectiveWebCapabilities.includes('web_fetch')) {
      webPermit = {
        taskId: pinnedTaskId,
        deliveryKey: request.deliveryKey,
        sessionId: reservedSessionId,
        tenantId: pinnedSpec.revision.tenantId,
        projectCode: pinnedSpec.projectCode,
        employeeId: pinnedSpec.manifest.target.id,
        revisionId: pinnedSpec.revisionId,
        generation: pinnedSpec.generation,
        audience,
        participantKey: actorId,
        commandKind: 'fetch',
        allowedUrl: parsedWebCommand.url,
        fetchAllowedFromSearchResults: false,
        authorizedSearchResultUrls: new Set<string>(),
        revokedDuringExecution: false,
      }
    }
    if (this.activeAgents.size + this.reservedDeliveries.size >= this.config.maxActiveDeliveries) {
      throw new IpcNotAdmittedError('Runtime active delivery limit reached')
    }
    this.reservedDeliveries.add(request.deliveryKey)
    try {
      const pinOptions: {
        readonly requesterDmChatId?: string | undefined
        readonly taskId?: string | undefined
        readonly projectCodeOverride?: string | undefined
      } = {
        ...(requesterDmChatId !== undefined ? { requesterDmChatId } : {}),
        ...(resumedClarification !== undefined ? { taskId: resumedClarification.taskId } : {}),
        ...(routingContext?.projectCodeOverride !== undefined ? { projectCodeOverride: routingContext.projectCodeOverride } : {}),
      }
      const durablePin = await this.cloudDeploymentStore.pinDeliveryForAdmission(
        request.deliveryKey,
        request.deploymentGeneration,
        pinOptions,
      )
      if (requesterDmChatId !== undefined && durablePin.requesterDmChatId !== requesterDmChatId) {
        await this.cloudDeploymentStore.attachPinnedRequesterDmChat(request.deliveryKey, requesterDmChatId)
      }
      const activeSpec = this.cloudDeploymentStore.resolvePinnedExecution(durablePin) ?? pinnedSpec
      const rawDraftPath = deterministicPublishedDraftPath(
        this.cloudDeploymentStore.getPublishRoot(),
        activeSpec.revisionId,
        request.requestId,
      )
      await mkdir(rawDraftPath, { recursive: true, mode: 0o700 })
      const draftPath = await realpath(rawDraftPath)
      const publishedConversationKey = resumedClarification !== undefined
        ? `cloud:${resumedClarification.revisionId}:${resumedClarification.deliveryKey}`
        : `cloud:${pinnedSpec.revisionId}:${request.deliveryKey}`
      const destination = audience === 'group' && pinnedSpec.recipientPolicy !== 'group_reply'
        ? (requesterDmChatId ?? pinnedSpec.pin.requesterDmChatId ?? null)
        : identity.chatId
      const currentGroupAudienceDigest = audience === 'group' && request.groupAudience !== undefined
        ? createHash('sha256').update(JSON.stringify([...request.groupAudience.members].sort())).digest('hex')
        : null
      const continuationSelection = await this.selectPublishedContinuationAndRecall({
        pinnedSpec,
        request,
        identity,
        scope: conversationScope,
        audience,
        readableSnapshotFiles,
        isTopicReset,
        currentGroupAudienceDigest,
        ownerMember,
        actorId,
      })
      const leadExec: PinnedSessionExecution = {
        deliveryKey: request.deliveryKey,
        taskId: pinnedTaskId,
        employeeId: pinnedSpec.manifest.target.id,
        actorId,
        ownerMemberId: ownerMember,
        revisionId: pinnedSpec.revisionId,
        generation: pinnedSpec.generation,
        projectCode: pinnedSpec.projectCode,
        role: isTeam ? 'team-lead' : 'private',
        seatId: pinnedSpec.leadSeat.seatId,
        modelRoute: {
          provider: pinnedSpec.leadSeat.modelRoute.provider,
          model: pinnedSpec.leadSeat.modelRoute.model,
          ...(pinnedSpec.leadSeat.modelRoute.reasoningEffort !== undefined
            ? { reasoningEffort: pinnedSpec.leadSeat.modelRoute.reasoningEffort }
            : {}),
        },
        allowedTools: effectiveAllowedTools,
        snapshotVersion: pinnedSpec.snapshotVersion,
        snapshotPath: pinnedSpec.snapshotPath,
        draftPath,
        readableSnapshotFiles,
        audience,
        audienceScope: pinnedSpec.audienceScope,
        recipientPolicy: pinnedSpec.recipientPolicy,
        dmMode: pinnedSpec.dmMode,
        boundGroupChatId: pinnedSpec.pin.boundGroupChatId ?? pinnedSpec.boundRoute?.chatId ?? null,
        boundRouteId: pinnedSpec.boundRoute?.routeId ?? null,
        destination,
        identity,
        approvers: pinnedSpec.approvers,
        readers: pinnedSpec.readers,
        conversationScope,
        topicEpoch: continuationSelection.topicEpoch,
        parentDeliveryKey: continuationSelection.parentDeliveryKey,
        promptText: request.prompt,
        ...(person !== undefined ? { person } : {}),
        ...(webPermit !== undefined ? { webPermit } : {}),
      }
      this.publishedTurnContextByDelivery.set(request.deliveryKey, {
        scope: conversationScope,
        topicEpoch: continuationSelection.topicEpoch,
        parentDeliveryKey: continuationSelection.parentDeliveryKey,
        promptText: request.prompt,
        groupAudienceDigest: currentGroupAudienceDigest,
      })
      // Register BEFORE getOrCreateAgent so agent/created and limitAssistantTools enforce pinned tools immediately.
      this.pinnedSessions.set(reservedSessionId, leadExec)
      const agent = await this.agentProvider.getOrCreateAgent(
        publishedConversationKey,
        operatorId,
        this.lifetime.signal,
        reservedSessionId,
        draftPath,
        leadExec.modelRoute,
      )
      this.pinnedSessions.set(agent.session.id, leadExec)
      this.lifetime.signal.throwIfAborted()
      if (isTeam) {
        const teamTarget = pinnedSpec.manifest.dispatchTarget
        if (teamTarget.kind !== 'standing_team' || !isSupportedStandingTeamId(teamTarget.teamId)) {
          throw new TaskAdmissionError(
            'grant-mismatch',
            `Unsupported published standing team '${teamTarget.kind === 'standing_team' ? teamTarget.teamId : 'unknown'}'`,
          )
        }
        const hooks = this.teamHooks ?? this.standaloneTeamHooks
        if (!hooks) {
          throw new TaskAdmissionError(
            'insufficient-identity',
            'Standing team provisioner is not available for published team revision',
          )
        }
        const publishedSeats = [...pinnedSpec.seatMap.values()].map(seat => ({
          name: seat.seatId,
          provider: seat.modelRoute.provider,
          model: seat.modelRoute.model,
          ...(seat.prompt.trim() !== '' ? { prompt: seat.prompt } : {}),
        }))
        await hooks.spawnSeats(
          agent.session.id,
          publishedSeats,
          (spawned) => {
            this.registerPinnedSeatSession(agent.session.id, spawned.name, spawned.sessionId)
            return Promise.resolve()
          },
          teamTarget.teamId,
        )
        await hooks.waitForRosterReady?.(agent.session.id, this.lifetime.signal)
      }
      if (request.sessionId !== null && request.sessionId !== agent.session.id) {
        throw new Error('Session is not bound to this conversation')
      }
      if (Array.from(this.activeAgents.values()).includes(agent)) {
        throw new Error('Conversation has an unfinished delivery')
      }
      if (agent.status !== 'idle') {
        throw new IpcNotAdmittedError('Conversation agent is not yet idle')
      }
      const logged = await this.agentProvider.readSessionLog(agent.session.id)
      const already = promptIsLogged(logged, request.requestId)
      const parsedAttachments: TaskAttachmentIntakeOutcome[] = []
      if (already) {
        await this.attachmentStaging?.discardDelivery(request.deliveryKey)
      } else if (request.attachments !== undefined && request.attachments.length > 0) {
        if (this.attachmentStaging === undefined) {
          throw new TaskAdmissionError('grant-mismatch', 'Inbound attachment parsing is not configured on this tenant runtime')
        }
        const imageQualified = (await this.isModelRouteImageQualified?.(leadExec.modelRoute)) === true
        for (const ref of request.attachments) {
          const isPersonalRef = ref.fileName.startsWith('personal_connector:')
          const attachDestScope = audience === 'group' ? 'project_members' as const : 'narrow' as const
          const verifier = this.cloudDeploymentStore.getProjectDisclosureVerifier()
          const resolvedAttachOrigins = verifier?.resolveAuthoritativeSourceOrigins?.({
            destinationProjectCode: pinnedSpec.projectCode,
            destinationAudienceScope: attachDestScope,
            contentDigest: ref.sha256,
            sourceDigests: [ref.sha256],
            sourcePaths: [],
          })
          const attachDisclosure = evaluateDisclosurePolicy({
            route: 'employee_attachment',
            contentDigest: ref.sha256,
            destinationProjectCode: pinnedSpec.projectCode,
            destinationAudienceScope: attachDestScope,
            metadata: {
              origin: isPersonalRef ? 'personal_connector' : 'local_authored',
              containsPersonalConnectorOutput: isPersonalRef,
              locallyModifiedContinuation: false,
              ...(resolvedAttachOrigins?.narrowestScope !== undefined
                ? { sourceAudienceScope: resolvedAttachOrigins.narrowestScope }
                : {}),
              ...(resolvedAttachOrigins !== undefined && resolvedAttachOrigins.sourceOrigins.length > 0
                ? { sourceOrigins: [...resolvedAttachOrigins.sourceOrigins] }
                : {}),
              sourceDigests: [ref.sha256],
            },
          })
          if (!attachDisclosure.allowed) {
            await this.attachmentStaging.discardDelivery(request.deliveryKey)
            throw new TaskAdmissionError('grant-mismatch', attachDisclosure.reason)
          }
          const stagedPath = this.attachmentStaging.consumeStagedFile(request.deliveryKey, ref)
          if (!stagedPath) {
            throw new TaskAdmissionError('grant-mismatch', `Staged attachment '${ref.attachmentId}' is missing or failed integrity verification`)
          }
          const outcome = await parseAndConfineTaskAttachment({
            attachmentId: ref.attachmentId,
            fileName: ref.fileName,
            declaredKind: ref.declaredKind,
            declaredMimeType: ref.declaredMimeType,
            stagedRawPath: stagedPath,
            draftPath,
            imageModelQualified: imageQualified,
            limits: this.attachmentLimits,
          })
          parsedAttachments.push(outcome)
        }
        await this.attachmentStaging.discardDelivery(request.deliveryKey)
      } else {
        await this.attachmentStaging?.discardDelivery(request.deliveryKey)
      }
      if (this.artifactStore !== undefined) {
        if (resumedClarification !== undefined) {
          await this.artifactStore.recordTaskClarificationState(pinnedTaskId, {
            clarificationStatus: 'answered',
            pendingClarificationId: null,
            deliveryKey: request.deliveryKey,
            executionStatus: 'admitted',
            deliveryStatus: 'pending',
          })
        } else {
          await this.artifactStore.recordTaskAdmitted({
            taskId: pinnedTaskId,
            deliveryKey: request.deliveryKey,
            tenantId: pinnedSpec.revision.tenantId,
            projectCode: pinnedSpec.projectCode,
            employeeId: pinnedSpec.manifest.target.id,
            revisionId: pinnedSpec.revisionId,
            generation: pinnedSpec.generation,
            snapshotVersion: pinnedSpec.snapshotVersion,
            title: taskTitle(request.prompt),
            ownerPersonKey: actorId,
            ownerMemberId: ownerMember,
            originAudience: audience,
            boundGroupChatId: leadExec.boundGroupChatId,
            recipientPolicy: pinnedSpec.recipientPolicy,
            deliveryChannel: identity.provider,
            hasPrivateAttachments: audience === 'private' && parsedAttachments.some(item => item.status === 'parsed'),
          })
        }
        if (continuationSelection.carriedConnectorSourceRefs.length > 0) {
          await this.artifactStore.recordTaskSourceCitations(
            pinnedTaskId,
            continuationSelection.carriedConnectorSourceRefs,
            {},
          )
        }
        if (
          this.cloudConnectorService !== undefined
          && continuationSelection.carriedConnectorSourceRefs.length > 0
        ) {
          await this.cloudConnectorService.recordCarriedConnectorRecordRefs({
            deliveryKey: request.deliveryKey,
            taskId: pinnedTaskId,
            revisionId: pinnedSpec.revisionId,
            generation: pinnedSpec.generation,
            employeeId: pinnedSpec.manifest.target.id,
            projectCode: pinnedSpec.projectCode,
            retrievedByMemberId: ownerMember ?? '',
            retrievedByPersonKey: actorId,
            sourceRefs: continuationSelection.carriedConnectorSourceRefs,
          })
        }
        for (const item of parsedAttachments) {
          await this.artifactStore.recordTaskAttachment({
            attachmentId: item.attachmentId,
            taskId: pinnedTaskId,
            deliveryKey: request.deliveryKey,
            tenantId: pinnedSpec.revision.tenantId,
            projectCode: pinnedSpec.projectCode,
            ownerPersonKey: actorId,
            audience,
            boundGroupChatId: leadExec.boundGroupChatId,
            fileName: item.fileName,
            declaredKind: item.declaredKind,
            verifiedKind: item.verifiedKind,
            verifiedMimeType: item.verifiedMimeType,
            rawSha256: item.rawSha256,
            rawBytes: item.rawBytes,
            parsedSha256: item.parsedSha256 ?? null,
            status: item.status,
            reason: item.reason ?? null,
            ...(item.imageMeta !== undefined ? { imageWidth: item.imageMeta.width, imageHeight: item.imageMeta.height } : {}),
          })
        }
      }
      if (pinnedSpec.manifest.dispatchTarget.kind === 'flow') {
        if (!this.checklistFlow) {
          throw new TaskAdmissionError(
            'insufficient-identity',
            'Declarative workflow runner is not available on this Linux runtime',
          )
        }
        const flowTarget = pinnedSpec.manifest.dispatchTarget
        if (
          flowTarget.workflowId !== QINGHE_CHECKLIST_WORKFLOW_ID
          || flowTarget.workflowVersion !== QINGHE_CHECKLIST_WORKFLOW_VERSION
        ) {
          throw new TaskAdmissionError(
            'grant-mismatch',
            `Unsupported workflow target '${flowTarget.workflowId}@${flowTarget.workflowVersion}'`,
          )
        }
        const receipt = await this.receiptStorage.recordAdmitting({
          deliveryKey: request.deliveryKey,
          sessionId: agent.session.id,
          requestId: request.requestId,
          operatorId,
          executionMode: 'checklist_flow',
        })
        this.lifetime.signal.throwIfAborted()
        this.activeAgents.set(request.deliveryKey, agent)
        const admitted = this.receiptStorage.markAdmitted(request.deliveryKey)
        const flowRun = this.runPublishedChecklistFlow({
          deliveryKey: request.deliveryKey,
          taskId: pinnedTaskId,
          agent,
          pinnedSpec,
          actorId,
          draftPath,
          prompt: request.prompt,
          clientTimeZone: request.clientTimeZone,
          receipt,
          admitted,
        })
        this.activeFlows.set(request.deliveryKey, flowRun)
        this.completions.set(request.deliveryKey, flowRun)
        void flowRun.finally(() => {
          if (this.activeFlows.get(request.deliveryKey) === flowRun) this.activeFlows.delete(request.deliveryKey)
          if (this.completions.get(request.deliveryKey) === flowRun) this.completions.delete(request.deliveryKey)
        }).catch((error: unknown) => {
          this.backgroundFailure ??= error instanceof Error ? error : new Error('Published checklist flow failed', { cause: error })
        })
        await admitted
        return {
          id: request.id,
          type: 'submit_delivery_ack',
          deliveryKey: request.deliveryKey,
          sessionId: agent.session.id,
          requestId: receipt.requestId,
          status: 'admitted',
        }
      }
      const text = already
        ? request.prompt
        : await buildPublishedPrompt(
          pinnedSpec, request, draftPath, audience, readableSnapshotFiles,
          continuationSelection.turns,
          effectiveAllowedTools,
          effectiveResolution.effectiveWebCapabilities,
          webPermit !== undefined,
          parsedAttachments,
          continuationSelection.recallHits,
          resumedClarification,
        )
      const receipt = await this.receiptStorage.recordAdmitting({
        deliveryKey: request.deliveryKey,
        sessionId: agent.session.id,
        requestId: request.requestId,
        operatorId,
      })
      this.lifetime.signal.throwIfAborted()
      this.activeAgents.set(request.deliveryKey, agent)
      try {
        if (!already) {
          agent.followup(createUserMessage({
            content: [{ type: 'text', text }],
            source: createImPromptSource(brandString<SessionRequestId>(receipt.requestId), request.clientTimeZone),
          }))
        }
      } catch (error) {
        this.activeAgents.delete(request.deliveryKey)
        throw error
      }
      const admitted = this.receiptStorage.markAdmitted(request.deliveryKey)
      const completion = this.finishDelivery(request.deliveryKey, agent, admitted)
      this.completions.set(request.deliveryKey, completion)
      void completion.finally(() => {
        if (this.completions.get(request.deliveryKey) === completion) this.completions.delete(request.deliveryKey)
      }).catch((error: unknown) => {
        this.backgroundFailure ??= error instanceof Error ? error : new Error('Delivery settlement failed', { cause: error })
      })
      await admitted
      return {
        id: request.id,
        type: 'submit_delivery_ack',
        deliveryKey: request.deliveryKey,
        sessionId: agent.session.id,
        requestId: receipt.requestId,
        status: 'admitted',
      }
    } catch (error) {
      if (!(error instanceof IpcNotAdmittedError)) {
        await this.attachmentStaging?.discardDelivery(request.deliveryKey)
      }
      throw error
    } finally {
      this.reservedDeliveries.delete(request.deliveryKey)
    }
  }

  private resolvePersonForPublishedDelivery(
    identity: IngressDeliveryIdentity,
    pinnedSpec: PinnedManifestExecution,
  ): VerifiedPerson | undefined {
    const candidates = [...pinnedSpec.readers, ...pinnedSpec.approvers]
    const matched = candidates.find(candidate => matchesVerifiedPerson(identity, candidate))
    if (matched !== undefined) return matched
    if (this.tasks !== undefined && identity.provider === 'feishu') {
      const route = this.tasks.route
      if (identity.appId === route.person.appId && identity.tenantId === route.person.tenantId) {
        const value = identity.senderIds?.[route.person.family]
        if (value !== undefined) {
          return {
            provider: 'feishu',
            appId: identity.appId,
            tenantId: identity.tenantId,
            family: route.person.family,
            value,
          }
        }
      }
    }
    if (identity.provider === 'feishu') {
      if (identity.senderIds?.open_id !== undefined) {
        return {
          provider: 'feishu',
          appId: identity.appId,
          tenantId: identity.tenantId,
          family: 'open_id',
          value: identity.senderIds.open_id,
        }
      }
      if (identity.senderIds?.union_id !== undefined) {
        return {
          provider: 'feishu',
          appId: identity.appId,
          tenantId: identity.tenantId,
          family: 'union_id',
          value: identity.senderIds.union_id,
        }
      }
      if (identity.senderIds?.user_id !== undefined) {
        return {
          provider: 'feishu',
          appId: identity.appId,
          tenantId: identity.tenantId,
          family: 'user_id',
          value: identity.senderIds.user_id,
        }
      }
      return {
        provider: 'feishu',
        appId: identity.appId,
        tenantId: identity.tenantId,
        family: identity.senderFamily ?? 'open_id',
        value: identity.senderId,
      }
    }
    return undefined
  }

  private resolveVerifiedRequesterDmChat(
    person: VerifiedPerson | undefined,
    ingressDmChatId?: string,
    originChatId?: string,
    boundGroupChatId?: string | null,
    projectCode?: string,
  ): string | undefined {
    if (person === undefined) return undefined
    const isGroupChat = (chatId: string): boolean => (
      chatId === originChatId
      || (boundGroupChatId !== undefined && boundGroupChatId !== null && chatId === boundGroupChatId)
      || (this.cloudDeploymentStore?.listBoundGroupRoutes().some(route => route.chatId === chatId) ?? false)
    )
    const localDm = this.tasks?.routeFor(person)?.chatId
      ?? this.dmBindingAuthority?.activeDmChatFor(person)
      ?? this.groupDm?.bindingAuthority.activeDmChatFor(person)
      ?? (projectCode !== undefined ? this.cloudDeploymentStore?.activeParticipantDmChatFor(projectCode, person) : undefined)
    if (localDm !== undefined) {
      if (isGroupChat(localDm)) return undefined
      if (ingressDmChatId !== undefined && ingressDmChatId !== localDm) return undefined
      return localDm
    }
    if (ingressDmChatId !== undefined && ingressDmChatId.trim() !== '' && !isGroupChat(ingressDmChatId)) {
      return ingressDmChatId
    }
    return undefined
  }

  private async selectPublishedContinuationAndRecall(input: {
    readonly pinnedSpec: PinnedManifestExecution
    readonly request: SubmitDeliveryRequest
    readonly identity: IngressDeliveryIdentity
    readonly scope: CloudConversationScope
    readonly audience: 'private' | 'group'
    readonly readableSnapshotFiles: readonly string[]
    readonly isTopicReset: boolean
    readonly currentGroupAudienceDigest: string | null
    readonly ownerMember: string | null
    readonly actorId: string
  }): Promise<{
    readonly topicEpoch: number
    readonly turns: readonly Pick<PublishedConversationTurn, 'question' | 'reply'>[]
    readonly parentDeliveryKey: string | null
    readonly recallHits: readonly CloudPersonalRecallHit[]
    readonly carriedConnectorSourceRefs: readonly string[]
  }> {
    if (input.isTopicReset) {
      const epoch = this.cloudConversationStore?.currentTopicEpoch(input.scope) ?? 0
      return { topicEpoch: epoch, turns: [], parentDeliveryKey: null, recallHits: [], carriedConnectorSourceRefs: [] }
    }
    const groupAllowsContinuation = input.audience === 'group' && input.pinnedSpec.recipientPolicy === 'group_reply'
    if (input.audience === 'group' && !groupAllowsContinuation) {
      const epoch = this.cloudConversationStore?.currentTopicEpoch(input.scope) ?? 0
      return { topicEpoch: epoch, turns: [], parentDeliveryKey: null, recallHits: [], carriedConnectorSourceRefs: [] }
    }

    // Collect every distinct `connector:<resourceId>:<recordId>` reference from candidate conversation
    // turns and legacy fallback turns so we can verify current grant + live record readability BEFORE
    // allowing ANY prior turn into model context (both same-revision and cross-revision!).
    const candidateConnectorRefs = new Set<string>(
      this.cloudConversationStore?.listConnectorSourceRefsForScope(input.scope) ?? [],
    )
    if (this.cloudConnectorService !== undefined) {
      for (const priorTurn of input.request.conversationHistory ?? []) {
        for (const ref of this.cloudConnectorService.listTaskRecordRefs({ deliveryKey: priorTurn.deliveryKey })) {
          candidateConnectorRefs.add(`connector:${ref.resourceId}:${ref.recordId}`)
        }
      }
    }
    const recipients: readonly { readonly memberId: string | null; readonly personKey: string }[] = input.audience === 'group'
      ? (input.request.groupAudience?.complete ? input.request.groupAudience.members.map(pk => ({ memberId: null, personKey: pk })) : [])
      : [{ memberId: input.ownerMember, personKey: input.actorId }]
    const connectorRefAllowed = new Map<string, boolean>()
    for (const ref of candidateConnectorRefs) {
      if (this.cloudConnectorService === undefined) {
        connectorRefAllowed.set(ref, false)
        continue
      }
      const verdict = await this.cloudConnectorService.verifyTaskRecordRefsForDelivery({
        revisionId: input.pinnedSpec.revisionId,
        employeeId: input.pinnedSpec.manifest.target.id,
        projectCode: input.pinnedSpec.projectCode,
        audience: input.audience,
        recipients,
        extraSourceRefs: [ref],
      })
      connectorRefAllowed.set(ref, verdict.allowed)
    }

    if (this.cloudConversationStore === undefined) {
      const legacy = this.publishedConversationHistory(input.pinnedSpec, input.request, input.identity, connectorRefAllowed)
      return {
        topicEpoch: 0,
        turns: legacy.turns,
        parentDeliveryKey: null,
        recallHits: [],
        carriedConnectorSourceRefs: legacy.carriedConnectorSourceRefs,
      }
    }
    const readableSet = new Set(input.readableSnapshotFiles)
    const reauthorizeTurn = (turn: {
      readonly deliveryKey?: string | undefined
      readonly revisionId: string
      readonly sourceRefs: readonly string[]
      readonly chatType: 'p2p' | 'group'
      readonly hasPrivateMaterial: boolean
    }) => {
      if (input.audience === 'group' && (turn.chatType !== 'group' || turn.hasPrivateMaterial)) {
        return { allowed: false as const, reason: 'audience_changed' as const }
      }
      const originRev = this.cloudDeploymentStore?.getRevision(turn.revisionId)
      if (!originRev || originRev.status === 'failed' || (originRev.revokedAt !== undefined && originRev.revokedAt !== null)) {
        return { allowed: false as const, reason: 'revoked' as const }
      }
      if (turn.deliveryKey !== undefined) {
        const originPin = this.cloudDeploymentStore?.getPinnedDelivery(turn.deliveryKey)
        if (originPin?.webCapabilityRevoked === true || originPin?.projectCapabilityRevoked === true) {
          return { allowed: false as const, reason: 'revoked' as const }
        }
      }
      if (this.cloudDeploymentStore !== undefined) {
        const originTargetId = originRev.manifest?.target.id ?? input.pinnedSpec.manifest.target.id
        if (this.cloudDeploymentStore.isTargetWithdrawn(input.pinnedSpec.projectCode, originTargetId, turn.revisionId)) {
          return { allowed: false as const, reason: 'revoked' as const }
        }
        const disabledProjectCaps = this.cloudDeploymentStore.listDisabledProjectCapabilities(
          input.pinnedSpec.manifest.target.id,
          input.pinnedSpec.projectCode,
        )
        const originApprovedSeq = originRev.approvedAtSeq ?? 0
        const hasProjectRef = turn.sourceRefs.some(
          ref => ref.startsWith('project:') || ref.startsWith('kb:') || ref.startsWith('asset:'),
        )
        const anyDisabledAfterOrigin = disabledProjectCaps.some(
          d => d.audience === input.audience && d.disabledAtSeq > originApprovedSeq,
        )
        if (hasProjectRef && anyDisabledAfterOrigin) {
          return { allowed: false as const, reason: 'revoked' as const }
        }
      }
      // Enforce current connector record grant & live readability on BOTH same-revision and cross-revision turns.
      const turnConnectorRefs = new Set<string>(turn.sourceRefs.filter(ref => ref.startsWith('connector:')))
      if (turn.deliveryKey !== undefined && this.cloudConnectorService !== undefined) {
        for (const recRef of this.cloudConnectorService.listTaskRecordRefs({ deliveryKey: turn.deliveryKey })) {
          turnConnectorRefs.add(`connector:${recRef.resourceId}:${recRef.recordId}`)
        }
      }
      for (const connRef of turnConnectorRefs) {
        if (connectorRefAllowed.get(connRef) !== true) {
          return { allowed: false as const, reason: 'revoked' as const }
        }
      }
      if (turn.revisionId !== input.pinnedSpec.revisionId) {
        // Cross-revision continuation & recall MUST re-validate every referenced snapshot file against the live readable set;
        // `connector:` refs were already verified against live connector grants and record readability above.
        for (const ref of turn.sourceRefs) {
          if (ref.startsWith('connector:')) {
            continue
          }
          if (ref.startsWith('attachment:')) {
            if (input.audience === 'group') {
              return { allowed: false as const, reason: 'material_unavailable' as const }
            }
            continue
          }
          if (!readableSet.has(ref)) {
            return { allowed: false as const, reason: 'material_unavailable' as const }
          }
        }
      }
      return { allowed: true as const }
    }
    const selection = this.cloudConversationStore.selectContinuationTurns({
      scope: input.scope,
      currentDeliveryKey: input.request.deliveryKey,
      currentRevisionId: input.pinnedSpec.revisionId,
      ...(input.request.quotedDeliveryKey !== undefined ? { quotedDeliveryKey: input.request.quotedDeliveryKey } : {}),
      ...(input.request.quotedMessageId !== undefined ? { quotedMessageId: input.request.quotedMessageId } : {}),
      currentGroupAudienceDigest: input.currentGroupAudienceDigest,
      reauthorizeTurn,
    })
    const carriedRefs = new Set<string>()
    for (const selectedTurn of selection.turns) {
      const persistedTurn = this.cloudConversationStore.getTurn(selectedTurn.deliveryKey)
      for (const ref of persistedTurn?.sourceRefs ?? []) {
        if (ref.startsWith('connector:')) carriedRefs.add(ref)
      }
      if (this.cloudConnectorService !== undefined) {
        for (const recRef of this.cloudConnectorService.listTaskRecordRefs({ deliveryKey: selectedTurn.deliveryKey })) {
          carriedRefs.add(`connector:${recRef.resourceId}:${recRef.recordId}`)
        }
      }
    }
    const legacyFallback = selection.turns.length === 0
      ? this.publishedConversationHistory(input.pinnedSpec, input.request, input.identity, connectorRefAllowed)
      : null
    if (legacyFallback !== null) {
      for (const ref of legacyFallback.carriedConnectorSourceRefs) carriedRefs.add(ref)
    }
    const legacyTurns = legacyFallback !== null
      ? legacyFallback.turns
      : selection.turns.map(turn => ({ question: turn.question, reply: turn.reply }))
    let recallHits: readonly CloudPersonalRecallHit[] = []
    if (input.audience === 'private' && isPersonalRecallRequest(input.request.prompt)) {
      const recall = this.cloudConversationStore.recallPersonalHistory({
        scope: input.scope,
        prompt: input.request.prompt,
        currentDeliveryKey: input.request.deliveryKey,
        isCallerAuthorized: () => true,
        reauthorizeTurn,
      })
      if (!recall.denied) {
        recallHits = recall.hits
        for (const hit of recall.hits) {
          for (const ref of hit.sourceRefs) {
            if (ref.startsWith('connector:')) carriedRefs.add(ref)
          }
          if (this.cloudConnectorService !== undefined) {
            for (const recRef of this.cloudConnectorService.listTaskRecordRefs({ deliveryKey: hit.deliveryKey })) {
              carriedRefs.add(`connector:${recRef.resourceId}:${recRef.recordId}`)
            }
          }
        }
      }
    }
    return {
      topicEpoch: selection.topicEpoch,
      turns: legacyTurns,
      parentDeliveryKey: selection.parentDeliveryKey,
      recallHits,
      carriedConnectorSourceRefs: [...carriedRefs],
    }
  }

  private publishedConversationHistory(
    spec: PinnedManifestExecution,
    request: SubmitDeliveryRequest,
    identity: IngressDeliveryIdentity,
    connectorRefAllowed?: ReadonlyMap<string, boolean>,
  ): {
    readonly turns: readonly Pick<PublishedConversationTurn, 'question' | 'reply'>[]
    readonly carriedConnectorSourceRefs: readonly string[]
  } {
    if (isPublishedTopicReset(request.prompt)
      || (identity.chatType !== 'p2p' && (identity.chatType !== 'group' || spec.recipientPolicy !== 'group_reply'))) {
      return { turns: [], carriedConnectorSourceRefs: [] }
    }
    const carried = new Set<string>()
    const turns = (request.conversationHistory ?? []).flatMap((turn) => {
      const prior = this.cloudDeploymentStore?.getPinnedDelivery(turn.deliveryKey)
      const receipt = this.receiptStorage.getReceipt(turn.deliveryKey)
      if (turn.deliveryKey === request.deliveryKey || prior?.generation !== spec.generation || prior.revisionId !== spec.revisionId
        || prior.webCapabilityRevoked === true || prior.projectCapabilityRevoked === true
        || prior.resultDeliveryStatus !== 'sent' || receipt?.operatorId !== request.operatorId || receipt.status !== 'completed'
        || receipt.resultText === null || sanitizeOutboundText(receipt.resultText) !== turn.reply
        || (identity.chatType === 'group' && prior.recipientPolicy !== 'group_reply')
        || !samePublishedConversation(identity, parseIngressDeliveryKey(turn.deliveryKey))) {
        return []
      }
      if (this.cloudConnectorService !== undefined) {
        const priorRefs = this.cloudConnectorService.listTaskRecordRefs({ deliveryKey: turn.deliveryKey })
        for (const recRef of priorRefs) {
          const citation = `connector:${recRef.resourceId}:${recRef.recordId}`
          if (connectorRefAllowed?.get(citation) !== true) {
            return []
          }
        }
        for (const recRef of priorRefs) {
          carried.add(`connector:${recRef.resourceId}:${recRef.recordId}`)
        }
      }
      return [{ question: turn.question, reply: turn.reply }]
    })
    return { turns, carriedConnectorSourceRefs: [...carried] }
  }

  private hasLocalDmAuthority(): boolean {
    return this.tasks !== undefined || this.dmBindingAuthority !== undefined || this.groupDm !== undefined
  }

  private effectivePublishedGrantKeys(pinnedSpec: PinnedManifestExecution): readonly string[] {
    const publishedPeople = [...pinnedSpec.readers, ...pinnedSpec.approvers]
    const participantKeys = this.cloudDeploymentStore?.activeParticipantPersonKeys(pinnedSpec.projectCode) ?? []
    const keys = new Set<string>()
    for (const person of publishedPeople) {
      if (this.tasks !== undefined && this.tasks.hasRevokedReader(pinnedSpec.projectCode, person)) continue
      if (this.publication?.isPersonRevoked(personKey(person)) === true) continue
      if (this.cloudDeploymentStore?.hasRevokedParticipantGrant(pinnedSpec.projectCode, {
        provider: person.provider,
        appId: person.appId,
        tenantId: person.tenantId,
        senderId: person.value,
        senderFamily: person.family,
      }) === true) continue
      keys.add(personKey(person))
    }
    if (pinnedSpec.audienceScope === 'narrow') {
      // Narrow audience strictly fails closed when the explicit allowlist is empty.
      return [...keys]
    }
    for (const key of participantKeys) {
      if (this.publication?.isPersonRevoked(key) === true) continue
      keys.add(key)
    }
    if (keys.size > 0) return [...keys]
    return this.tasks?.grantKeys() ?? []
  }

  private evaluatePublishedAudienceAdmission(
    identity: IngressDeliveryIdentity,
    pinnedSpec: PinnedManifestExecution,
    requestAudience?: GroupMembershipObservation,
    requestDmChatId?: string,
  ): {
    readonly audience: 'private' | 'group'
    readonly person: VerifiedPerson | undefined
    readonly readableSnapshotFiles: readonly string[]
    readonly requesterDmChatId?: string | undefined
  } {
    const person = this.resolvePersonForPublishedDelivery(identity, pinnedSpec)
    if (person !== undefined && this.publication?.isPersonRevoked(personKey(person)) === true) {
      throw new TaskAdmissionError('revoked', 'Sender binding or grant was revoked')
    }
    if (this.tasks !== undefined && pinnedSpec.projectCode === this.tasks.route.projectCode) {
      if (this.tasks.grantKeys().length === 0) {
        throw new TaskAdmissionError('revoked', 'Project has no active grants')
      }
      if (person !== undefined && this.tasks.hasRevokedReader(pinnedSpec.projectCode, person)) {
        throw new TaskAdmissionError('revoked', 'Project grant was revoked')
      }
      if (person !== undefined && this.selfServicePairingService?.hasIncompleteEnrollment([person])) {
        throw new TaskAdmissionError('revoked', 'Private DM enrollment is incomplete; awaiting approval reconciliation')
      }
    }
    const publishedAllowlist = [...pinnedSpec.readers, ...pinnedSpec.approvers]
    const boundGroupChatId = pinnedSpec.pin.boundGroupChatId ?? pinnedSpec.boundRoute?.chatId ?? null
    const boundRouteId = pinnedSpec.boundRoute?.routeId ?? null
    if (identity.chatType === undefined && boundGroupChatId !== null && identity.chatId === boundGroupChatId) {
      throw new TaskAdmissionError('insufficient-identity', 'Group delivery requires explicit chatType')
    }
    const audience: 'private' | 'group' = identity.chatType === 'group' ? 'group' : 'private'
    if (audience === 'private' && pinnedSpec.dmMode === 'disabled') {
      throw new TaskAdmissionError('grant-mismatch', `Published revision '${pinnedSpec.revisionId}' disables direct messages`)
    }
    const hasStaticTaskAuthorityGrant = this.tasks !== undefined
      && pinnedSpec.projectCode === this.tasks.route.projectCode
      && person !== undefined
      && this.tasks.roleInProject(person) !== 'absent'
    if (this.cloudDeploymentStore === undefined) {
      throw new TaskAdmissionError('revoked', 'Cloud deployment store is not configured')
    }
    if (identity.provider === 'dingtalk' && this.cloudDingTalkStore !== undefined && this.cloudDingTalkStore.getRouteConfig() !== null) {
      const verdict = this.cloudDingTalkStore.evaluateLiveAccess({
        projectCode: pinnedSpec.projectCode,
        clientId: identity.appId,
        corpId: identity.tenantId,
        conversationId: identity.chatId,
        senderId: identity.senderId,
        chatType: audience === 'group' ? 'group' : 'p2p',
        isOrgMemberActive: (memberId, projectCode) => this.cloudDeploymentStore?.listActiveOrgMembers().some(
          m => m.memberId === memberId && m.authorizedProjects.includes(projectCode),
        ) ?? false,
      })
      if (!verdict.allowed) {
        throw new TaskAdmissionError('revoked', verdict.reason)
      }
      if (audience === 'group') {
        const readable = verdict.recipientPolicy === 'group_reply'
          ? (verdict.groupReadable ? pinnedSpec.groupReadableFiles : [])
          : pinnedSpec.allowedFiles
        return {
          audience: 'group',
          person: undefined,
          readableSnapshotFiles: readable,
          requesterDmChatId: verdict.requesterDmChatId,
        }
      }
      return {
        audience: 'private',
        person: undefined,
        readableSnapshotFiles: pinnedSpec.allowedFiles,
        requesterDmChatId: verdict.requesterDmChatId,
      }
    }
    const liveAuth = this.cloudDeploymentStore.evaluateLivePublishedParticipantAuthorization({
      revisionId: pinnedSpec.revisionId,
      projectCode: pinnedSpec.projectCode,
      audienceScope: pinnedSpec.audienceScope,
      audience,
      publishedAllowlist,
      boundGroupChatId,
      boundRouteId,
      identity,
      hasStaticTaskAuthorityGrant,
    })
    if (!liveAuth.allowed) {
      throw new TaskAdmissionError(liveAuth.kind, liveAuth.reason)
    }
    const resolvedPerson = liveAuth.participantGrant?.person ?? person
    if (audience === 'private') {
      return {
        audience: 'private',
        person: resolvedPerson,
        readableSnapshotFiles: resolvePublishedReadableFiles(pinnedSpec, 'private'),
      }
    }
    const expectedGroupChatId = boundGroupChatId
    if (pinnedSpec.recipientPolicy === 'group_reply') {
      const access = assessGroupAudience(
        composeGroupAudience(requestAudience, true),
        this.effectivePublishedGrantKeys(pinnedSpec),
        Date.now(),
        this.audienceMaxAgeMs,
      )
      if (!access.ok) throw new TaskAdmissionError('audience-unresolved', access.reason)
      return {
        audience: 'group',
        person: resolvedPerson,
        readableSnapshotFiles: resolvePublishedReadableFiles(pinnedSpec, 'group'),
        requesterDmChatId: undefined,
      }
    }
    const observation = requestAudience ?? this.dynamicGroupAudiences.get(identity.chatId)
    const requesterDmChatId = this.resolveVerifiedRequesterDmChat(
      resolvedPerson,
      requestDmChatId,
      identity.chatId,
      expectedGroupChatId,
      pinnedSpec.projectCode,
    )
    if (pinnedSpec.recipientPolicy === 'approved_snapshot_to_group') {
      if (pinnedSpec.approvers.length === 0) {
        throw new TaskAdmissionError('grant-mismatch', 'Approved group snapshot delivery requires at least one approver')
      }
      if (!pinnedSpec.groupReadable) {
        throw new TaskAdmissionError('audience-unresolved', 'Published revision does not allow group-readable snapshots')
      }
      const access = assessGroupAudience(
        composeGroupAudience(observation, pinnedSpec.groupReadable),
        this.effectivePublishedGrantKeys(pinnedSpec),
        Date.now(),
        this.audienceMaxAgeMs,
      )
      if (!access.ok) {
        throw new TaskAdmissionError('audience-unresolved', access.reason)
      }
      if (requesterDmChatId === undefined) {
        throw new TaskAdmissionError(
          'grant-mismatch',
          'No verified private DM binding is available for requester (approved_snapshot_to_group)',
        )
      }
    } else {
      if (observation !== undefined && !observation.complete) {
        throw new TaskAdmissionError('audience-unresolved', 'membership coverage is unresolved')
      }
      if (requesterDmChatId === undefined) {
        throw new TaskAdmissionError(
          'grant-mismatch',
          `No verified private DM binding is available for requester (${pinnedSpec.recipientPolicy})`,
        )
      }
    }
    return {
      audience: 'group',
      person: resolvedPerson,
      readableSnapshotFiles: resolvePublishedReadableFiles(pinnedSpec, 'group'),
      requesterDmChatId,
    }
  }

  /**
   * Reserve the task before creating its execution session, then resume that same session.
   * @param operatorId - Authorized operator.
   * @param command - Explicit new or continue operation.
   * @returns The agent bound to the reserved execution session.
   */
  private async admitBound(operatorId: OperatorId, command: TaskCommand): Promise<Agent> {
    if (!this.tasks) throw new Error('Private route is not configured')
    await this.agentProvider.ensureAssistant?.()
    const tasks = this.tasks
    let agent: Agent | undefined
    const task = await tasks.provision(command, async (reserved) => {
      agent = await this.openBoundAgent(operatorId, reserved)
    })
    return agent ?? await this.openBoundAgent(operatorId, task)
  }

  private openBoundAgent(operatorId: OperatorId, task: TaskRecord): Promise<Agent> {
    return this.agentProvider.getOrCreateAgent(
      `task:${task.taskId}`, operatorId, this.lifetime.signal, SessionId(task.sessionId), task.draftPath,
    )
  }

  /**
   * Provision a reserved Lead and its missing seats, then resume that Lead.
   * A queued reservation does not reach this method.
   * @param operatorId - Authorized operator.
   * @param prepared - Running team reservation.
   * @returns The Lead agent for this task.
   */
  private async admitTeam(operatorId: OperatorId, prepared: Extract<PreparedAdmission, { kind: 'team' }>): Promise<Agent> {
    if (!this.teams || !this.teamHooks) throw new Error('Team route is not configured')
    await this.agentProvider.ensureAssistant?.()
    const hooks = this.teamHooks
    const task = await this.teams.provision(prepared.task.deliveryKey, {
      createLead: async (sessionId, cwd) => {
        await this.agentProvider.getOrCreateAgent(
          `team:${prepared.task.taskId}:lead`, operatorId, this.lifetime.signal, SessionId(sessionId), cwd, prepared.task.leadRoute,
        )
      },
      spawnSeats: (leadSessionId, seats, onSeatSpawned) => hooks.spawnSeats(leadSessionId, seats, onSeatSpawned),
    })
    const lead = await this.agentProvider.getOrCreateAgent(
      `team:${task.taskId}:lead`, operatorId, this.lifetime.signal, SessionId(task.leadSessionId), task.draftPath, task.leadRoute,
    )
    await hooks.waitForRosterReady?.(task.leadSessionId, this.lifetime.signal)
    const access = await this.teams.recheck(task)
    if (!access.ok) throw new TaskAdmissionError('revoked', access.reason)
    return lead
  }

  /**
   * Classify a private message and, for an answer, persist that answer before the caller opens a session.
   * @param request - Delivery on the bound private route.
   * @returns A task command or the host text for a conversation that must not reserve a checklist.
   */
  private async prepareAdmission(request: SubmitDeliveryRequest): Promise<PreparedAdmission> {
    const prior = this.routes?.clarifications.acceptedByDelivery(request.deliveryKey)
    if (prior && this.routes) {
      if (this.tasks?.findTask(prior.taskId)) {
        await this.linkAcceptedAnswer(request, prior.taskId, request.prompt)
        return {
          kind: 'task', route: 'continue', nextRequestId: prior.nextRequestId,
          command: this.commandFrom(request, 'continue', request.prompt, prior.taskId),
        }
      }
      const priorTeam = this.teams?.task(prior.taskId)
      if (priorTeam) {
        const identity = parseIngressDeliveryKey(request.deliveryKey)
        const person = this.personFrom(identity)
        await this.teams?.resumeWaiting(priorTeam.taskId)
        return this.reserveTeam(request, person, identity.chatId, priorTeam.audience, {
          kind: 'task', operation: 'continue', prompt: request.prompt, route: 'continue',
          taskId: priorTeam.taskId, execution: 'team',
        })
      }
    }
    const identity = parseIngressDeliveryKey(request.deliveryKey)
    if (this.groupDm && identity.chatType === 'group') {
      await this.groupDm.recordObservedGroupChat(identity.chatId)
    }
    if (this.groupDm && this.tasks && identity.chatType === 'group' && this.groupDm.isManagedGroup(identity.chatId)) {
      return this.prepareGroupToDm(request, identity)
    }
    if (this.teams && this.tasks) {
      const room = /^im-op:room\s+(\S+)$/.exec(request.prompt.trim())
      if (room?.[1]) return this.confirmRoom(request, identity, room[1])
      if (identity.chatType === 'group') return this.prepareGroup(request, identity)
    }
    if (!this.tasks) throw new Error('Private route is not configured')
    const decision = this.plan(request)
    if (decision.kind === 'task' && this.teamTask(decision)) {
      const verified = this.requirePrivateIdentity(request.deliveryKey)
      return this.reserveTeam(request, verified.person, verified.identity.chatId, 'private', decision)
    }
    if (decision.kind === 'reject') throw new TaskAdmissionError('grant-mismatch', decision.reason)
    if (decision.kind === 'refresh') throw new TaskAdmissionError('insufficient-identity', 'Refresh does not open a session')
    if (decision.kind === 'answer') {
      const teams = this.teams
      const targetTeam = teams?.task(decision.taskId)
      if (teams && targetTeam && this.routes) {
        const verified = this.requirePrivateIdentity(request.deliveryKey)
        const access = await teams.recheck(targetTeam)
        if (!access.ok) throw new TaskAdmissionError('revoked', access.reason)
        const accepted = await this.routes.clarifications.accept({
          questionId: decision.questionId, deliveryKey: request.deliveryKey, personKey: personKey(verified.person),
          chatId: verified.identity.chatId, senderId: verified.identity.senderId, taskId: decision.taskId,
          answerText: request.prompt, nextRequestId: request.requestId, now: new Date().toISOString(),
        })
        await teams.resumeWaiting(accepted.taskId)
        return this.reserveTeam(request, verified.person, verified.identity.chatId, 'private', {
          kind: 'task', operation: 'continue', prompt: decision.prompt, route: 'continue',
          taskId: accepted.taskId, execution: 'team',
        })
      }
      const committed = await this.commitAcceptedAnswer(request, decision)
      return {
        kind: 'task', route: 'continue', nextRequestId: committed.nextRequestId,
        command: this.commandFrom(request, 'continue', decision.prompt, committed.taskId),
      }
    }
    if (decision.kind === 'task') {
      return {
        kind: 'task', route: decision.route,
        command: this.commandFrom(request, decision.operation, decision.prompt, decision.taskId),
      }
    }
    if (decision.kind === 'clarify') {
      const asked = await this.ask(request, decision)
      return { kind: 'talk', route: 'clarify', text: asked.logged, publicText: asked.publicText }
    }
    if (decision.kind === 'withhold') {
      return {
        kind: 'talk', route: 'conversation', publicText: decision.notice,
        text: `route:withhold\n${decision.notice}\n${request.prompt}`,
      }
    }
    if (decision.kind === 'reset_conversation') {
      return this.resetDmConversation(request)
    }
    const body = await this.conversationBody(request, decision)
    return {
      kind: 'talk', route: decision.route, text: body.logged,
      ...(body.publicText !== undefined ? { publicText: body.publicText } : {}),
    }
  }

  private async resetDmConversation(request: SubmitDeliveryRequest): Promise<PreparedAdmission> {
    if (!this.tasks) throw new Error('Private route is not configured')
    const verified = this.requirePrivateIdentity(request.deliveryKey)
    const pKey = personKey(verified.person)
    const now = new Date().toISOString()
    const cancelledQuestions = await this.routes?.clarifications.cancelConversationalPending(pKey, verified.identity.chatId, now) ?? 0
    const dmKey = `dm:${this.tasks.route.assistantId}:${pKey}`
    const rotated = await this.agentProvider.rotateConversation?.(dmKey, parseOperatorId(request.operatorId))
    const activeStates = new Set(['reserved', 'provisioned', 'running', 'waiting', 'interrupted'])
    const activeRunIds = [
      ...this.tasks.listForRoute(verified.person)
        .filter(task => activeStates.has(task.state))
        .map(task => task.taskId),
      ...(this.teams?.visible(verified.person, 'private', verified.identity.chatId) ?? [])
        .filter(task => activeStates.has(task.state))
        .map(task => task.taskId),
    ]
    const parts = ['已开启新的私聊对话。']
    if (cancelledQuestions > 0) parts.push('已取消之前的会话选择提问。')
    if (activeRunIds.length > 0) {
      parts.push(`当前仍在运行的独立任务：${activeRunIds.join('、')}（未受影响）。`)
    } else {
      parts.push('当前没有进行中的独立任务。')
    }
    const publicText = parts.join('')
    const lines = [
      'route:reset',
      `assistant:${this.tasks.route.assistantId}`,
      `dm-rotated:${rotated?.nextSessionId ?? 'pending'}`,
      ...activeRunIds.map(id => `active-run:${id}`),
      request.prompt,
    ]
    return { kind: 'talk', route: 'conversation', publicText, text: lines.join('\n') }
  }

  private teamTask(decision: Extract<RouteDecision, { kind: 'task' }>): boolean {
    if (!this.teams) return false
    if (decision.execution === 'team') return true
    return decision.taskId !== undefined && this.teams.task(decision.taskId) !== undefined
  }

  private async reserveTeam(
    request: SubmitDeliveryRequest, person: VerifiedPerson, chatId: string,
    audience: 'group' | 'private', decision: Extract<RouteDecision, { kind: 'task' }>,
  ): Promise<PreparedAdmission> {
    if (!this.teams) throw new Error('Team route is not configured')
    if (decision.teamId !== undefined && decision.teamId !== this.teams.teamId) {
      throw new TaskAdmissionError(
        'grant-mismatch',
        `Standing team '${decision.teamId}' does not match authorized roster '${this.teams.teamId}'`,
      )
    }
    const reserved = await this.teams.reserve({
      deliveryKey: request.deliveryKey, requestId: request.requestId, prompt: decision.prompt, person,
      audience, audienceChatId: chatId,
      ...(decision.taskId !== undefined ? { taskId: decision.taskId } : {}),
      ...(request.groupAudience !== undefined ? { groupAudience: request.groupAudience } : {}),
    })
    const task = reserved.task
    const leadBusy = [...this.activeAgents.values()].some(agent => agent.session.id === task.leadSessionId)
    if (leadBusy) throw new IpcNotAdmittedError('Team task has an active turn')
    if (task.queue !== 'running' || (task.deliveryKey !== request.deliveryKey && task.provisionStep === 'reserved')) {
      return { kind: 'queued', sessionId: task.leadSessionId, requestId: request.requestId }
    }
    return { kind: 'team', task, prompt: decision.prompt, continued: decision.route === 'continue' }
  }

  private async confirmRoom(request: SubmitDeliveryRequest, identity: IngressDeliveryIdentity, code: string): Promise<PreparedAdmission> {
    if (!this.teams) throw new Error('Team route is not configured')
    if (identity.chatType !== 'p2p') throw new TaskAdmissionError('insufficient-identity', 'Pairing is a private message')
    await this.teams.confirmPairing(this.personFrom(identity), identity.chatId, code)
    return {
      kind: 'talk', route: 'conversation', audience: 'participant-dm', publicText: '已绑定这个桌面。',
      text: `route:conversation\n已绑定这个桌面。\n${request.prompt}`,
    }
  }

  private async prepareGroupToDm(
    request: SubmitDeliveryRequest,
    identity: IngressDeliveryIdentity,
  ): Promise<PreparedAdmission> {
    if (!this.groupDm || !this.tasks) throw new TaskAdmissionError('insufficient-identity', 'Group-to-DM route is not configured')
    const person = this.personFrom(identity)
    if (this.selfServicePairingService?.hasIncompleteEnrollment([person])) {
      throw new TaskAdmissionError('revoked', 'Private DM enrollment is incomplete; awaiting approval reconciliation')
    }
    const hasProjectGrant = this.tasks.roleInProject(person) !== 'absent'
    const admission = await this.groupDm.evaluateAdmission({
      deliveryKey: request.deliveryKey,
      identity,
      person,
      hasProjectGrant,
    })
    if (admission.kind === 'refuse') {
      throw new TaskAdmissionError(admission.code, admission.reason)
    }
    if (admission.kind === 'pairing_guidance') {
      return { kind: 'group_notice', noticeText: admission.noticeText }
    }
    return this.prepareDispatchedTarget({
      channel: 'group_to_dm',
      target: admission.target,
      deliveryKey: request.deliveryKey,
      requestId: request.requestId,
      prompt: request.prompt,
      person,
      audienceChatId: admission.dmChatId,
      audience: 'private',
      teamRequest: request,
    })
  }

  /**
   * Shared typed target resolution and preparation path for private-DM dispatched targets
   * (`scheduled` and `group_to_dm`). Callers own channel-specific admission, pairing, and
   * recipient authority checks before invoking this method.
   */
  private async prepareDispatchedTarget(input: {
    readonly channel: 'scheduled' | 'group_to_dm'
    readonly target: DispatchTarget
    readonly deliveryKey: string
    readonly requestId: string
    readonly prompt: string
    readonly person: VerifiedPerson
    readonly audienceChatId: string
    readonly audience: 'private'
    readonly teamRequest: SubmitDeliveryRequest
  }): Promise<PreparedAdmission> {
    if (!this.tasks) {
      throw new TaskAdmissionError('insufficient-identity', `${input.channel} dispatch requires configured assistant and project`)
    }
    const label = input.channel === 'scheduled' ? 'Scheduled' : 'Group-to-DM'
    const lowerLabel = input.channel === 'scheduled' ? 'scheduled' : 'group-to-DM'
    const target = input.target
    switch (target.kind) {
      case 'agent': {
        if (target.assistantId !== this.tasks.route.assistantId) {
          throw new TaskAdmissionError('grant-mismatch', `${label} agent target does not match bound assistant`)
        }
        return {
          kind: 'task',
          route: 'new',
          disableChecklistFlow: true,
          command: {
            operation: 'new',
            deliveryKey: input.deliveryKey,
            requestId: input.requestId,
            prompt: input.prompt,
            person: input.person,
            assistantId: this.tasks.route.assistantId,
            projectCode: this.tasks.route.projectCode,
            audienceChatId: input.audienceChatId,
          },
        }
      }
      case 'flow': {
        if (!this.checklistFlow) {
          throw new TaskAdmissionError('insufficient-identity', `${label} flow target requires enabled checklistFlow runtime`)
        }
        if (
          target.workflowId !== QINGHE_CHECKLIST_WORKFLOW_ID
          || target.workflowVersion !== QINGHE_CHECKLIST_WORKFLOW_VERSION
        ) {
          throw new TaskAdmissionError(
            'grant-mismatch',
            `${label} flow target '${target.workflowId}@${target.workflowVersion}' does not match pinned runtime workflow`,
          )
        }
        return {
          kind: 'task',
          route: 'new',
          command: {
            operation: 'new',
            deliveryKey: input.deliveryKey,
            requestId: input.requestId,
            prompt: input.prompt,
            person: input.person,
            assistantId: this.tasks.route.assistantId,
            projectCode: this.tasks.route.projectCode,
            audienceChatId: input.audienceChatId,
          },
        }
      }
      case 'standing_team': {
        if (!isSupportedStandingTeamId(target.teamId)) {
          throw new TaskAdmissionError(
            'grant-mismatch',
            `Unsupported ${lowerLabel} standing_team target '${target.teamId}'; supported: ${SUPPORTED_STANDING_TEAM_IDS.join(', ')}`,
          )
        }
        if (!this.teams) {
          throw new TaskAdmissionError('insufficient-identity', `${label} standing team target requires configured team roster`)
        }
        if (this.teams.teamId !== target.teamId) {
          throw new TaskAdmissionError(
            'grant-mismatch',
            `${label} standing_team target '${target.teamId}' does not match authorized roster '${this.teams.teamId}'`,
          )
        }
        if (this.teams.workspaceId !== target.workspaceId) {
          throw new TaskAdmissionError(
            'grant-mismatch',
            `${label} standing_team workspaceId '${target.workspaceId}' does not match authorized workspace '${this.teams.workspaceId}'`,
          )
        }
        return this.reserveTeam(input.teamRequest, input.person, input.audienceChatId, input.audience, {
          kind: 'task',
          operation: 'new',
          prompt: input.prompt,
          route: 'new',
          execution: 'team',
          teamId: target.teamId,
        })
      }
      default: {
        const impossible: never = target
        throw new Error(`Unsupported ${lowerLabel} dispatch target: ${JSON.stringify(impossible)}`)
      }
    }
  }

  private async prepareGroup(request: SubmitDeliveryRequest, identity: IngressDeliveryIdentity): Promise<PreparedAdmission> {
    if (!this.teams || !this.tasks || !this.routes) throw new TaskAdmissionError('insufficient-identity', 'Team route is not configured')
    if (!this.teams.isGroupChat(identity.chatId)) throw new TaskAdmissionError('grant-mismatch', 'Group is not the registered project')
    const person = this.personFrom(identity)
    if (this.selfServicePairingService?.hasIncompleteEnrollment([person])) {
      throw new TaskAdmissionError('revoked', 'Private DM enrollment is incomplete; awaiting approval reconciliation')
    }
    const existingTeam = this.teams.byDelivery(request.deliveryKey)
    if (existingTeam && existingTeam.audience === 'group' && existingTeam.audienceChatId === identity.chatId
      && existingTeam.personKey === personKey(person)
      && (existingTeam.queue === 'running' || existingTeam.queue === 'queued')) {
      const isPrimary = existingTeam.deliveryKey === request.deliveryKey
      return this.reserveTeam(request, person, identity.chatId, 'group', {
        kind: 'task',
        operation: isPrimary ? 'new' : 'continue',
        prompt: isPrimary ? existingTeam.prompt : request.prompt,
        route: isPrimary ? 'new' : 'continue',
        ...(isPrimary ? {} : { taskId: existingTeam.taskId }),
        execution: 'team',
      })
    }
    const grant = this.tasks.roleInProject(person)
    const visible = this.teams.visible(person, 'group', identity.chatId)
    const pending = this.routes.clarifications.pending(personKey(person), identity.chatId, new Date().toISOString())
    const quotedTask = request.quotedDeliveryKey ? this.teams.byDelivery(request.quotedDeliveryKey) : undefined
    const quotedTaskId = quotedTask && quotedTask.audience === 'group' && quotedTask.audienceChatId === identity.chatId
      && quotedTask.personKey === personKey(person)
      ? quotedTask.taskId
      : undefined
    const quotedQuestion = this.routes.clarifications.quotedQuestion({
      personKey: personKey(person), chatId: identity.chatId, now: new Date().toISOString(),
      ...(request.quotedMessageId !== undefined ? { messageId: request.quotedMessageId } : {}),
      ...(request.quotedDeliveryKey !== undefined ? { deliveryKey: request.quotedDeliveryKey } : {}),
    })
    const decision = decideRoute({
      text: request.prompt, visible, grant, channel: 'group',
      eligibleTeams: [this.teams.routeDescriptor()],
      ...(request.quotedMessageId !== undefined ? { quotedMessageId: request.quotedMessageId } : {}),
      ...(request.quotedDeliveryKey !== undefined ? { quotedDeliveryKey: request.quotedDeliveryKey } : {}),
      ...(quotedTaskId !== undefined ? { quotedTaskId } : {}),
      ...(quotedQuestion !== undefined ? { quotedQuestion } : {}),
      pending: pending.map(question => ({
        id: question.id, questionMessageId: question.questionMessageId, questionDeliveryKey: question.questionDeliveryKey,
        choices: question.choices, purpose: question.purpose, taskId: question.taskId,
      })),
    })
    if (decision.kind === 'reject') throw new TaskAdmissionError(grant === 'absent' ? 'revoked' : 'grant-mismatch', decision.reason)
    if (decision.kind === 'withhold') {
      const access = await this.teams.assessGroup(request.groupAudience)
      if (!access.ok) throw new TaskAdmissionError('audience-unresolved', access.reason)
      const notice = this.teams.hasDmBinding(person)
        ? decision.notice
        : '群里不能处理私人或敏感信息，且当前没有可用的已绑定私聊。请直接提供可以放进群里的共享材料，或先由管理员绑定私聊。'
      return {
        kind: 'talk', route: 'conversation', audience: 'group', publicText: notice,
        text: `route:withhold\n${notice}\n${request.prompt}`,
      }
    }
    if (decision.kind === 'task') return this.reserveTeam(request, person, identity.chatId, 'group', decision)
    if (decision.kind === 'answer') {
      const target = this.teams.task(decision.taskId)
      if (!target || target.personKey !== personKey(person) || target.audience !== 'group' || target.audienceChatId !== identity.chatId) {
        throw new TaskAdmissionError('grant-mismatch', 'Only the requester can answer this question')
      }
      const access = await this.teams.recheck(target, request.groupAudience)
      if (!access.ok) throw new TaskAdmissionError('audience-unresolved', access.reason)
      const accepted = await this.routes.clarifications.accept({
        questionId: decision.questionId, deliveryKey: request.deliveryKey, personKey: personKey(person),
        chatId: identity.chatId, senderId: identity.senderId, taskId: decision.taskId,
        answerText: request.prompt, nextRequestId: request.requestId, now: new Date().toISOString(),
      })
      await this.teams.resumeWaiting(accepted.taskId)
      return this.reserveTeam(request, person, identity.chatId, 'group', {
        kind: 'task', operation: 'continue', prompt: decision.prompt, route: 'continue', taskId: accepted.taskId, execution: 'team',
      })
    }
    if (decision.kind === 'clarify') {
      const access = await this.teams.assessGroup(request.groupAudience)
      if (!access.ok) throw new TaskAdmissionError('audience-unresolved', access.reason)
      const record = await this.routes.clarifications.ask({
        questionDeliveryKey: request.deliveryKey, personKey: personKey(person), chatId: identity.chatId,
        senderId: identity.senderId, provider: identity.provider, appId: identity.appId, tenantId: identity.tenantId,
        choices: decision.choices.map(choice => ({ ...choice })),
        expiresAt: new Date(Date.now() + this.routes.clarificationTtlMs).toISOString(),
      })
      const publicText = record.questionText ?? record.choices.map(choice => choice.title).join('\n')
      return {
        kind: 'talk', route: 'clarify', audience: 'group', publicText,
        text: `route:clarify\nassistant:${this.tasks.route.assistantId}\n${publicText}\n${request.prompt}`,
      }
    }
    if (decision.kind === 'refresh') throw new TaskAdmissionError('insufficient-identity', 'Refresh does not open a session')
    if (decision.kind === 'reset_conversation') throw new TaskAdmissionError('grant-mismatch', '/new is only supported in private DM conversations')
    const access = await this.teams.assessGroup(request.groupAudience)
    if (!access.ok) throw new TaskAdmissionError('audience-unresolved', access.reason)
    return this.groupTalk(request, person, identity, decision)
  }

  private groupTalk(
    request: SubmitDeliveryRequest, person: VerifiedPerson, identity: IngressDeliveryIdentity,
    decision: Extract<RouteDecision, { kind: 'conversation' }>,
  ): PreparedAdmission {
    if (!this.tasks) throw new Error('Private route is not configured')
    if (decision.route === 'recall') {
      const notice = this.teams?.hasDmBinding(person) === false
        ? '群里不能处理私人或敏感信息，且当前没有可用的已绑定私聊。请直接提供可以放进群里的共享材料，或先由管理员绑定私聊。'
        : '群里不能引用私人对话。请在已绑定的私聊里继续，或提供一份可以放进群里的材料。'
      return {
        kind: 'talk', route: 'conversation', audience: 'group', publicText: notice,
        text: `route:withhold\n${notice}\n${request.prompt}`,
      }
    }
    const lines = [`route:${decision.route}`, `assistant:${this.tasks.route.assistantId}`]
    if (decision.notice !== undefined) lines.push(decision.notice)
    let publicText: string | undefined
    if (decision.route === 'status') {
      const visible = this.teams?.visible(person, 'group', identity.chatId) ?? []
      publicText = visible.length === 0 ? '没有进行中的任务。' : visible.map(task => `${task.title}（${publicTaskState(task.state)}）`).join('\n')
      if (visible.length === 0) lines.push('status:none')
      for (const task of visible) lines.push(`status:task-${task.taskId} ${task.state} ${task.title}`)
    }
    lines.push(request.prompt)
    return {
      kind: 'talk', route: decision.route, audience: 'group', text: lines.join('\n'),
      ...(publicText !== undefined ? { publicText } : {}),
    }
  }

  /**
   * Persist an accepted answer and link its task before the execution session is opened.
   * A retry of the same delivery reuses the stored request id.
   * @param request - Answer delivery.
   * @param decision - Question and task the host already validated.
   * @returns The stable resume request id and task.
   */
  async commitAcceptedAnswer(request: SubmitDeliveryRequest, decision: Extract<RouteDecision, { kind: 'answer' }>): Promise<{
    readonly nextRequestId: string
    readonly taskId: string
  }> {
    const accepted = await this.acceptDurableAnswer(request, decision)
    await this.linkAcceptedAnswer(request, accepted.taskId, decision.prompt)
    return { nextRequestId: accepted.nextRequestId, taskId: accepted.taskId }
  }

  /**
   * Store the accepted answer and the request id that a retry must reuse.
   * The task is not linked here. A crash after this write is recovered from the stored row.
   * @param request - Answer delivery.
   * @param decision - Question and task the host already validated.
   * @returns The stable resume request id and task.
   */
  async acceptDurableAnswer(request: SubmitDeliveryRequest, decision: Extract<RouteDecision, { kind: 'answer' }>): Promise<{
    readonly nextRequestId: string
    readonly taskId: string
  }> {
    if (!this.tasks || !this.routes) throw new TaskAdmissionError('insufficient-identity', 'Clarification storage is not configured')
    const verified = this.requirePrivateIdentity(request.deliveryKey)
    const task = this.tasks.listForRoute(verified.person).find(item => item.taskId === decision.taskId)
    if (!task || !this.tasks.accessAllowed(task) || this.tasks.grantRole(verified.person) === 'absent') {
      throw new TaskAdmissionError('revoked', 'Project grant is not current')
    }
    const accepted = await this.routes.clarifications.accept({
      questionId: decision.questionId, deliveryKey: request.deliveryKey, personKey: personKey(verified.person),
      chatId: verified.identity.chatId, senderId: verified.identity.senderId, taskId: decision.taskId,
      answerText: request.prompt, nextRequestId: request.requestId, now: new Date().toISOString(),
    })
    return { nextRequestId: accepted.nextRequestId, taskId: accepted.taskId }
  }

  /**
   * Link the answer delivery to its checklist after the answer row is durable.
   * A second call for the same delivery does not create another task.
   * @param request - Answer delivery.
   * @param taskId - Checklist the answer resumes.
   * @param prompt - Answer text.
   * @returns Resolution after the link is durable.
   */
  async linkAcceptedAnswer(request: SubmitDeliveryRequest, taskId: string, prompt: string): Promise<void> {
    if (!this.tasks) throw new TaskAdmissionError('insufficient-identity', 'Clarification storage is not configured')
    await this.tasks.execute(this.commandFrom(request, 'continue', prompt, taskId))
    await this.tasks.resumeWaiting(taskId)
  }

  private plan(request: SubmitDeliveryRequest): RouteDecision {
    if (!this.tasks) throw new Error('Private route is not configured')
    const verified = this.requirePrivateIdentity(request.deliveryKey)
    const visible = [
      ...this.tasks.listForRoute(verified.person).map(task => ({
        taskId: task.taskId, title: taskTitle(task.prompt), state: task.state,
      })),
      ...(this.teams?.visible(verified.person, 'private', verified.identity.chatId) ?? []),
    ]
    const pending = this.routes?.clarifications.pending(
      personKey(verified.person), verified.identity.chatId, new Date().toISOString(),
    ) ?? []
    const quotedTaskId = this.quotedTaskId(request, verified.person)
    const quotedQuestion = this.routes?.clarifications.quotedQuestion({
      personKey: personKey(verified.person), chatId: verified.identity.chatId, now: new Date().toISOString(),
      ...(request.quotedMessageId !== undefined ? { messageId: request.quotedMessageId } : {}),
      ...(request.quotedDeliveryKey !== undefined ? { deliveryKey: request.quotedDeliveryKey } : {}),
    })
    return decideRoute({
      text: request.prompt, visible, grant: this.tasks.grantRole(verified.person),
      eligibleTeams: this.teams ? [this.teams.routeDescriptor()] : [],
      ...(request.quotedMessageId !== undefined ? { quotedMessageId: request.quotedMessageId } : {}),
      ...(request.quotedDeliveryKey !== undefined ? { quotedDeliveryKey: request.quotedDeliveryKey } : {}),
      ...(quotedTaskId !== undefined ? { quotedTaskId } : {}),
      ...(quotedQuestion !== undefined ? { quotedQuestion } : {}),
      pending: pending.map(question => ({
        id: question.id,
        questionMessageId: question.questionMessageId,
        questionDeliveryKey: question.questionDeliveryKey,
        choices: question.choices,
        purpose: question.purpose,
        taskId: question.taskId,
      })),
    })
  }

  private quotedTaskId(request: SubmitDeliveryRequest, person: VerifiedPerson): string | undefined {
    const key = request.quotedDeliveryKey
    if (!key || !this.tasks) return undefined
    const task = this.tasks.get(key)
    const matchedRoute = this.tasks.routeFor(person)
    if (!task || !matchedRoute || !this.tasks.accessAllowed(task)) return undefined
    if (task.personKey !== personKey(person) || task.audienceChatId !== matchedRoute.chatId) return undefined
    return task.taskId
  }

  private commandFrom(request: SubmitDeliveryRequest, operation: 'new' | 'continue', prompt: string, taskId?: string): TaskCommand {
    if (!this.tasks) throw new Error('Private route is not configured')
    const verified = this.requirePrivateIdentity(request.deliveryKey)
    return {
      operation, deliveryKey: request.deliveryKey, requestId: request.requestId, prompt, person: verified.person,
      assistantId: this.tasks.route.assistantId, projectCode: this.tasks.route.projectCode,
      audienceChatId: verified.identity.chatId, ...(taskId !== undefined ? { taskId } : {}),
    }
  }

  private async ask(request: SubmitDeliveryRequest, decision: Extract<RouteDecision, { kind: 'clarify' }>): Promise<{
    readonly logged: string
    readonly publicText: string
  }> {
    if (!this.tasks || !this.routes) throw new TaskAdmissionError('insufficient-identity', 'Clarification storage is not configured')
    const verified = this.requirePrivateIdentity(request.deliveryKey)
    const expiresAt = new Date(Date.now() + this.routes.clarificationTtlMs).toISOString()
    const record = await this.routes.clarifications.ask({
      questionDeliveryKey: request.deliveryKey, personKey: personKey(verified.person), chatId: verified.identity.chatId,
      senderId: verified.identity.senderId, provider: verified.identity.provider, appId: verified.identity.appId,
      tenantId: verified.identity.tenantId, choices: decision.choices.map(choice => ({ ...choice })), expiresAt,
    })
    const publicText = record.questionText ?? record.choices.map(choice => choice.title).join('\n')
    const logged = `route:clarify\nassistant:${this.tasks.route.assistantId}\n${publicText}\n${request.prompt}`
    return { logged, publicText }
  }

  private async conversationBody(
    request: SubmitDeliveryRequest, decision: Extract<RouteDecision, { kind: 'conversation' }>,
  ): Promise<{ readonly logged: string; readonly publicText?: string }> {
    if (!this.tasks) throw new Error('Private route is not configured')
    const verified = this.requirePrivateIdentity(request.deliveryKey)
    const lines = [`route:${decision.route}`, `assistant:${this.tasks.route.assistantId}`]
    if (decision.notice !== undefined) lines.push(decision.notice)
    let publicText: string | undefined
    if (decision.route === 'status') {
      const visible = [
        ...this.tasks.listForRoute(verified.person).map(task => ({
          taskId: task.taskId, state: task.state, title: taskTitle(task.prompt),
        })),
        ...(this.teams?.visible(verified.person, 'private', verified.identity.chatId) ?? []),
      ]
      publicText = visible.length === 0
        ? '没有进行中的任务。'
        : visible.map(task => `${task.title}（${publicTaskState(task.state)}）`).join('\n')
      if (visible.length === 0) lines.push('status:none')
      for (const task of visible) lines.push(`status:task-${task.taskId} ${task.state} ${task.title}`)
    }
    if (decision.route === 'recall') {
      const found = await this.recall(verified, decision.prompt)
      const hit = found.hit
      for (const sessionId of found.audience) lines.push(`recall-audience:${sessionId}`)
      const source = hit === undefined ? undefined : this.tasks.taskForSession(hit.sessionId)
      const citation = source !== undefined && source.personKey === personKey(verified.person)
        ? taskTitle(source.prompt)
        : '这次对话'
      const shown = hit === undefined ? undefined : publicExcerpt(hit.excerpt)
      publicText = shown !== undefined && shown !== ''
        ? `上次的记录里写着：${shown}。来源是「${citation}」。`
        : '我没有在可读取的记录里找到答案，请直接告诉我。'
      if (hit) {
        lines.push(`recall-source:${hit.sessionId}`)
        lines.push(`excerpt:${hit.excerpt}`)
      } else lines.push(`ask:${publicText}`)
    }
    lines.push(request.prompt)
    return { logged: lines.join('\n'), ...(publicText !== undefined ? { publicText } : {}) }
  }

  private async recall(
    verified: { identity: IngressDeliveryIdentity; person: VerifiedPerson }, prompt: string,
  ): Promise<{ readonly hit: RecallHit | undefined; readonly audience: readonly string[] }> {
    if (!this.tasks || !this.routes) return { hit: undefined, audience: [] }
    const current = {
      personKey: personKey(verified.person), assistantId: this.tasks.route.assistantId, audienceChatId: verified.identity.chatId,
    }
    const candidates = this.tasks.listForRoute(verified.person).map(task => ({
      sessionId: task.sessionId, personKey: task.personKey, assistantId: task.assistantId,
      audienceChatId: task.audienceChatId,
      revoked: !this.tasks?.accessAllowed(task) || task.recallAccess === 'revoked',
      group: task.audienceChatId !== verified.identity.chatId,
    }))
    for (const sessionId of this.teams?.privateSessions(verified.person) ?? []) {
      candidates.push({
        sessionId, personKey: current.personKey, assistantId: current.assistantId,
        audienceChatId: current.audienceChatId, revoked: this.tasks.grantRole(verified.person) === 'absent', group: false,
      })
    }
    const conversation = this.routes.clarifications.conversationSession(current.personKey, current.audienceChatId, current.assistantId)
    if (conversation !== undefined) {
      candidates.push({
        sessionId: conversation, personKey: current.personKey, assistantId: current.assistantId,
        audienceChatId: current.audienceChatId, revoked: this.tasks.grantRole(verified.person) === 'absent', group: false,
      })
    }
    const audience = selectRecallSessions(candidates, current)
    const query = recallQuery(prompt)
    const facts = this.routes.clarifications.acceptedFacts({
      personKey: current.personKey, chatId: current.audienceChatId, sessionIds: audience,
    })
    return { hit: recallAcceptedFact(facts, query) ?? await this.routes.recall(audience, query), audience }
  }

  private async openConversation(
    operatorId: OperatorId, request: SubmitDeliveryRequest, route: 'conversation' | 'status' | 'recall' | 'clarify',
    publicText?: string, audience?: 'group' | 'participant-dm',
  ): Promise<Agent> {
    if (!this.tasks) throw new Error('Private route is not configured')
    const verified = audience === 'group' || audience === 'participant-dm'
      ? { identity: parseIngressDeliveryKey(request.deliveryKey), person: this.personFrom(parseIngressDeliveryKey(request.deliveryKey)) }
      : this.requirePrivateIdentity(request.deliveryKey)
    if (audience === 'participant-dm' && (!this.teams || !this.teams.isParticipantDm(verified.person, verified.identity.chatId))) {
      throw new TaskAdmissionError('grant-mismatch', 'Private chat is not bound to this person')
    }
    await this.agentProvider.ensureAssistant?.()
    const key = audience === 'group'
      ? `group:${verified.identity.chatId}`
      : `dm:${this.tasks.route.assistantId}:${personKey(verified.person)}`
    const agent = await this.agentProvider.getOrCreateAgent(
      key, operatorId, this.lifetime.signal, undefined, this.routes?.conversationDirectory,
    )
    await this.routes?.clarifications.noteExchange({
      deliveryKey: request.deliveryKey, sessionId: agent.session.id, personKey: personKey(verified.person),
      chatId: verified.identity.chatId, assistantId: this.tasks.route.assistantId, kind: route,
      ...(publicText !== undefined ? { publicText } : {}),
    })
    return agent
  }

  private async loggedPrompt(
    request: SubmitDeliveryRequest, prepared: PreparedAdmission | undefined, task: TaskRecord | undefined,
  ): Promise<string> {
    if (prepared?.kind === 'talk') return prepared.text
    if (prepared?.kind === 'team' && this.teams) {
      const body = await this.teams.modelInput(prepared.task, prepared.prompt)
      return `route:${prepared.continued ? 'continue' : 'new'}\n${body}`
    }
    if (prepared?.kind === 'task' && task && this.tasks) {
      const body = await this.tasks.modelInput(task, prepared.command.prompt)
      const lines = [`route:${prepared.route}`, `assistant:${this.tasks.route.assistantId}`]
      if (prepared.nextRequestId !== undefined) lines.push(`next-request:${prepared.nextRequestId}`)
      return `${lines.join('\n')}\n${body}`
    }
    return request.prompt
  }

  private personFrom(identity: IngressDeliveryIdentity): VerifiedPerson {
    const route = this.tasks?.route
    if (!route) throw new Error('Private route is not configured')
    const value = identity.senderIds?.[route.person.family]
    if (value === undefined) throw new TaskAdmissionError('insufficient-identity', 'Identifier family required')
    if (identity.provider !== 'feishu' || identity.appId !== route.person.appId || identity.tenantId !== route.person.tenantId) {
      throw new TaskAdmissionError('grant-mismatch', 'Identifier does not match the bound private route')
    }
    return { provider: 'feishu', appId: identity.appId, tenantId: identity.tenantId, family: route.person.family, value }
  }

  private requirePrivateIdentity(deliveryKey: string): { identity: IngressDeliveryIdentity; person: VerifiedPerson } {
    const identity = parseIngressDeliveryKey(deliveryKey)
    if (identity.chatType !== 'p2p') throw new TaskAdmissionError('insufficient-identity', 'Private conversation required')
    const tasks = this.tasks
    const route = tasks?.route
    if (!tasks || !route) throw new Error('Private route is not configured')
    const value = identity.senderIds?.[route.person.family]
    if (value === undefined) throw new TaskAdmissionError('insufficient-identity', 'Identifier family required')
    if (identity.provider !== 'feishu' || identity.appId !== route.person.appId
      || identity.tenantId !== route.person.tenantId) {
      throw new TaskAdmissionError('grant-mismatch', 'Identifier does not match the bound private route')
    }
    const candidate: VerifiedPerson = {
      provider: 'feishu', appId: identity.appId, tenantId: identity.tenantId, family: route.person.family, value,
    }
    if (this.selfServicePairingService?.hasIncompleteEnrollment([candidate])) {
      throw new TaskAdmissionError('revoked', 'Private DM enrollment is incomplete; awaiting approval reconciliation')
    }
    const matched = this.tasks.routeFor(candidate)
    if (!matched || identity.chatId !== matched.chatId) {
      throw new TaskAdmissionError('grant-mismatch', 'Identifier does not match the bound private route')
    }
    return { identity, person: candidate }
  }

  private async runChecklistFlow(
    deliveryKey: string,
    agent: Agent,
    task: TaskRecord,
    prompt: string,
    clientTimeZone: string | undefined,
    receipt: TenantReceiptRecord,
    admitted: Promise<TenantReceiptRecord>,
  ): Promise<void> {
    try {
      await admitted
      if (!this.checklistFlow) throw new Error('Checklist flow hooks are not configured')
      await this.checklistFlow.crashObserver?.onAfterReceiptAdmittedBeforeRunPin?.({
        deliveryKey,
        taskId: task.taskId,
        sessionId: agent.session.id,
      })
      const runId = parseFlowRunId(`flow-${task.taskId}`)
      const runOutDir = join(task.draftPath, 'flow-runs', runId)
      const outcome = await this.checklistFlow.runner.start({
        runId,
        deliveryKey,
        taskId: task.taskId,
        projectCode: task.projectCode,
        snapshotVersion: task.snapshotVersion,
        snapshotPath: task.snapshotPath,
        guidelinesFile: this.checklistFlow.guidelinesFile,
        runOutDir,
        personKey: task.personKey,
        prompt,
        agent,
        promptSource: createImPromptSource(brandString<SessionRequestId>(receipt.requestId), clientTimeZone),
        signal: this.lifetime.signal,
      })
      await this.settleFlowOutcome(deliveryKey, receipt, outcome)
    } catch (error) {
      agent.cancel({ kind: 'user' })
      await this.bounded(agent.whenIdle())
      throw error
    } finally {
      if (agent.status === 'idle') this.activeAgents.delete(deliveryKey)
      await this.attachmentStaging?.discardDelivery(deliveryKey).catch(() => undefined)
    }
  }

  private async runPublishedChecklistFlow(input: {
    readonly deliveryKey: string
    readonly taskId: string
    readonly agent: Agent
    readonly pinnedSpec: PinnedManifestExecution
    readonly actorId: string
    readonly draftPath: string
    readonly prompt: string
    readonly clientTimeZone: string | undefined
    readonly receipt: TenantReceiptRecord
    readonly admitted: Promise<TenantReceiptRecord>
  }): Promise<void> {
    try {
      await input.admitted
      if (!this.checklistFlow) throw new Error('Checklist flow hooks are not configured')
      await this.checklistFlow.crashObserver?.onAfterReceiptAdmittedBeforeRunPin?.({
        deliveryKey: input.deliveryKey,
        taskId: input.taskId,
        sessionId: input.agent.session.id,
      })
      const runId = deterministicPublishedFlowRunId(input.taskId)
      const runOutDir = join(input.draftPath, 'flow-runs', runId)
      await this.artifactStore?.recordTaskWorkflowState(input.taskId, {
        workflowRunId: runId,
        workflowStep: 'snapshot_inventory',
        workflowState: 'running',
      })
      const outcome = await this.checklistFlow.runner.start({
        runId,
        deliveryKey: input.deliveryKey,
        taskId: input.taskId,
        projectCode: input.pinnedSpec.projectCode,
        snapshotVersion: input.pinnedSpec.snapshotVersion,
        snapshotPath: input.pinnedSpec.snapshotPath,
        guidelinesFile: input.pinnedSpec.manifest.guidelinesFile,
        runOutDir,
        personKey: input.actorId,
        prompt: input.prompt,
        agent: input.agent,
        promptSource: createImPromptSource(brandString<SessionRequestId>(input.receipt.requestId), input.clientTimeZone),
        signal: this.lifetime.signal,
      })
      await this.settleFlowOutcome(input.deliveryKey, input.receipt, outcome)
    } catch (error) {
      input.agent.cancel({ kind: 'user' })
      await this.bounded(input.agent.whenIdle())
      throw error
    } finally {
      if (input.agent.status === 'idle') this.activeAgents.delete(input.deliveryKey)
      await this.attachmentStaging?.discardDelivery(input.deliveryKey).catch(() => undefined)
    }
  }

  /**
   * Resume all non-terminal `running` Qinghe checklist Flow runs persisted before a crash or restart,
   * and recover any open M3 or published v4 workflow receipts that crashed between receipt admission and Flow run pinning.
   * Must be invoked before `settleDurableReceipts()` so open Flow receipts never settle as plain agent work.
   * @returns Resolution after all resumable runs have been attached to live execution.
   */
  async resumePendingFlows(): Promise<void> {
    if (!this.checklistFlow) return
    if (!this.tasks && !this.cloudDeploymentStore) return
    const resumable = await this.checklistFlow.store.reconcileAll()
    const resumedDeliveries = new Set<string>()
    for (const flowRun of resumable) {
      const receipt = this.receiptStorage.getReceipt(flowRun.deliveryKey)
      if (!receipt || this.receiptIsTerminal(receipt.status)) continue
      const staticTask = this.tasks?.findTask(flowRun.taskId)
      if (staticTask) {
        const agent = await this.agentProvider.getOrCreateAgent(
          `task:${staticTask.taskId}`,
          parseOperatorId(receipt.operatorId),
          this.lifetime.signal,
          SessionId(flowRun.sessionId),
          staticTask.draftPath,
        )
        resumedDeliveries.add(flowRun.deliveryKey)
        this.activeAgents.set(flowRun.deliveryKey, agent)
        const resumed = this.resumeOneFlow(flowRun, agent, receipt)
        this.activeFlows.set(flowRun.deliveryKey, resumed)
        this.completions.set(flowRun.deliveryKey, resumed)
        void resumed.finally(() => {
          if (this.activeFlows.get(flowRun.deliveryKey) === resumed) this.activeFlows.delete(flowRun.deliveryKey)
          if (this.completions.get(flowRun.deliveryKey) === resumed) this.completions.delete(flowRun.deliveryKey)
        }).catch((error: unknown) => {
          this.backgroundFailure ??= error instanceof Error ? error : new Error('Resumed checklist flow failed', { cause: error })
        })
        continue
      }
      if (this.cloudDeploymentStore !== undefined) {
        const pin = this.cloudDeploymentStore.getPinnedDelivery(flowRun.deliveryKey)
        const pinnedSpec = pin ? this.cloudDeploymentStore.resolvePinnedExecution(pin) : undefined
        if (!pin || !pinnedSpec) {
          const stopped = await this.checklistFlow.store.markRunStopped(
            AgentFlowStore.brandedId(flowRun), 'revoked', 'Published workflow revision is revoked or unavailable',
          )
          await this.artifactStore?.recordTaskWorkflowState(flowRun.taskId, {
            workflowRunId: flowRun.runId,
            workflowStep: stopped.step?.stepId ?? null,
            workflowState: 'revoked',
          })
          await this.artifactStore?.recordTaskExecutionOutcome(flowRun.deliveryKey, { executionStatus: 'cancelled' })
          await this.storeTerminal(flowRun.deliveryKey, receipt, {
            state: 'cancelled', requestId: receipt.requestId, sessionId: receipt.sessionId,
          })
          continue
        }
        const identity = parseIngressDeliveryKey(flowRun.deliveryKey)
        const boundGroupChatId = pin.boundGroupChatId ?? pinnedSpec.boundRoute?.chatId ?? null
        const audience: 'private' | 'group' = identity.chatType === 'group' || (boundGroupChatId !== null && identity.chatId === boundGroupChatId)
          ? 'group'
          : 'private'
        let liveAuth: { readonly allowed: true } | { readonly allowed: false; readonly reason: string }
        if (identity.provider === 'dingtalk' && this.cloudDingTalkStore?.getRouteConfig() !== null && this.cloudDingTalkStore !== undefined) {
          liveAuth = this.cloudDingTalkStore.evaluateLiveAccess({
            projectCode: pinnedSpec.projectCode,
            clientId: identity.appId,
            corpId: identity.tenantId,
            conversationId: identity.chatId,
            senderId: identity.senderId,
            chatType: audience === 'group' ? 'group' : 'p2p',
            isOrgMemberActive: (memberId, projectCode) => this.cloudDeploymentStore?.listActiveOrgMembers().some(
              m => m.memberId === memberId && m.authorizedProjects.includes(projectCode),
            ) ?? false,
          })
        } else {
          const hasStaticGrant = this.tasks !== undefined
            && pinnedSpec.projectCode === this.tasks.route.projectCode
            && this.tasks.grantKeys().includes(flowRun.personKey)
          liveAuth = this.cloudDeploymentStore.evaluateLivePublishedParticipantAuthorization({
            revisionId: pinnedSpec.revisionId,
            projectCode: pinnedSpec.projectCode,
            audienceScope: pinnedSpec.audienceScope,
            audience,
            publishedAllowlist: [...pinnedSpec.readers, ...pinnedSpec.approvers],
            boundGroupChatId,
            boundRouteId: pinnedSpec.boundRoute?.routeId ?? null,
            identity,
            hasStaticTaskAuthorityGrant: hasStaticGrant,
          })
        }
        if (!liveAuth.allowed) {
          const stopped = await this.checklistFlow.store.markRunStopped(
            AgentFlowStore.brandedId(flowRun), 'revoked', liveAuth.reason,
          )
          await this.artifactStore?.recordTaskWorkflowState(flowRun.taskId, {
            workflowRunId: flowRun.runId,
            workflowStep: stopped.step?.stepId ?? null,
            workflowState: 'revoked',
          })
          await this.artifactStore?.recordTaskExecutionOutcome(flowRun.deliveryKey, { executionStatus: 'cancelled' })
          await this.storeTerminal(flowRun.deliveryKey, receipt, {
            state: 'cancelled', requestId: receipt.requestId, sessionId: receipt.sessionId,
          })
          continue
        }
        const rawDraftPath = deterministicPublishedDraftPath(
          this.cloudDeploymentStore.getPublishRoot(),
          pinnedSpec.revisionId,
          receipt.requestId,
        )
        await mkdir(rawDraftPath, { recursive: true, mode: 0o700 })
        const draftPath = await realpath(rawDraftPath)
        const readableSnapshotFiles = resolvePublishedReadableFiles(pinnedSpec, audience)
        const webReadiness = await this.cloudDeploymentStore.resolveWebReadiness()
        const projectReadiness = await this.cloudDeploymentStore.resolveProjectReadiness()
        if (projectReadiness !== undefined) this.lastProjectReadiness = projectReadiness
        const effectiveResolution = resolveEffectiveSeatCapabilities({
          manifestVersion: pinnedSpec.manifest.manifestVersion,
          sourceKind: pinnedSpec.manifest.sourceKind,
          seat: pinnedSpec.leadSeat,
          role: 'private',
          audience,
          ...(webReadiness !== undefined ? { availableOptionalTools: availableOptionalWebToolsFromReadiness(webReadiness) } : {}),
          disabledCapabilities: this.cloudDeploymentStore.listDisabledCapabilities(pinnedSpec.manifest.target.id),
          revisionApprovedAtSeq: pinnedSpec.revision.approvedAtSeq ?? null,
          ...(webReadiness !== undefined ? { groupWebGrantsSupported: webReadiness.groupWebGrantsSupported } : {}),
          ...(projectReadiness !== undefined ? { projectReadiness } : {}),
          disabledProjectCapabilities: this.cloudDeploymentStore.listDisabledProjectCapabilities(
            pinnedSpec.manifest.target.id,
            pinnedSpec.projectCode,
          ),
        })
        const leadExec: PinnedSessionExecution = {
          deliveryKey: flowRun.deliveryKey,
          taskId: flowRun.taskId,
          employeeId: pinnedSpec.manifest.target.id,
          actorId: flowRun.personKey,
          revisionId: pinnedSpec.revisionId,
          generation: pinnedSpec.generation,
          projectCode: pinnedSpec.projectCode,
          role: 'private',
          seatId: pinnedSpec.leadSeat.seatId,
          modelRoute: {
            provider: pinnedSpec.leadSeat.modelRoute.provider,
            model: pinnedSpec.leadSeat.modelRoute.model,
            ...(pinnedSpec.leadSeat.modelRoute.reasoningEffort !== undefined
              ? { reasoningEffort: pinnedSpec.leadSeat.modelRoute.reasoningEffort }
              : {}),
          },
          allowedTools: effectiveResolution.effectiveTools,
          snapshotVersion: pinnedSpec.snapshotVersion,
          snapshotPath: pinnedSpec.snapshotPath,
          draftPath,
          readableSnapshotFiles,
          audience,
          audienceScope: pinnedSpec.audienceScope,
          recipientPolicy: pinnedSpec.recipientPolicy,
          dmMode: pinnedSpec.dmMode,
          boundGroupChatId,
          boundRouteId: pinnedSpec.boundRoute?.routeId ?? null,
          destination: identity.chatId,
          identity,
          approvers: pinnedSpec.approvers,
          readers: pinnedSpec.readers,
        }
        const sessionId = SessionId(flowRun.sessionId)
        this.pinnedSessions.set(sessionId, leadExec)
        const agent = await this.agentProvider.getOrCreateAgent(
          `cloud:${pinnedSpec.revisionId}:${flowRun.deliveryKey}`,
          parseOperatorId(receipt.operatorId),
          this.lifetime.signal,
          sessionId,
          draftPath,
          leadExec.modelRoute,
        )
        this.pinnedSessions.set(agent.session.id, leadExec)
        resumedDeliveries.add(flowRun.deliveryKey)
        this.activeAgents.set(flowRun.deliveryKey, agent)
        const resumed = this.resumeOneFlow(flowRun, agent, receipt)
        this.activeFlows.set(flowRun.deliveryKey, resumed)
        this.completions.set(flowRun.deliveryKey, resumed)
        void resumed.finally(() => {
          if (this.activeFlows.get(flowRun.deliveryKey) === resumed) this.activeFlows.delete(flowRun.deliveryKey)
          if (this.completions.get(flowRun.deliveryKey) === resumed) this.completions.delete(flowRun.deliveryKey)
        }).catch((error: unknown) => {
          this.backgroundFailure ??= error instanceof Error ? error : new Error('Resumed published checklist flow failed', { cause: error })
        })
        continue
      }
      const stopped = await this.checklistFlow.store.markRunStopped(
        AgentFlowStore.brandedId(flowRun), 'failed', `Pinned task '${flowRun.taskId}' is no longer present`,
      )
      await this.storeTerminal(flowRun.deliveryKey, receipt, {
        state: 'failed', requestId: receipt.requestId, sessionId: receipt.sessionId,
        error: stopped.run.failureReason ?? 'Pinned task is missing',
      })
    }

    // Recover ONLY receipts positively marked `executionMode === 'checklist_flow'` on initial admission
    // that crashed before Flow run pinning. Legacy M2 plain-agent receipts (missing/'agent' executionMode)
    // stay untouched here and fall through to original M2 reconciliation with zero Flow/model replay.
    for (const receipt of this.receiptStorage.listReceipts()) {
      if (this.receiptIsTerminal(receipt.status)) continue
      if (receipt.executionMode !== 'checklist_flow') continue
      if (resumedDeliveries.has(receipt.deliveryKey)) continue
      if (this.checklistFlow.store.findByDeliveryKey(receipt.deliveryKey) !== undefined) continue
      const task = this.tasks?.get(receipt.deliveryKey)
      if (task && task.deliveryKey === receipt.deliveryKey && task.sessionId === receipt.sessionId) {
        const agent = await this.agentProvider.getOrCreateAgent(
          `task:${task.taskId}`,
          parseOperatorId(receipt.operatorId),
          this.lifetime.signal,
          SessionId(task.sessionId),
          task.draftPath,
        )
        this.activeAgents.set(receipt.deliveryKey, agent)
        const admitted = Promise.resolve(receipt)
        const flowRun = this.runChecklistFlow(
          receipt.deliveryKey, agent, task, task.prompt, undefined, receipt, admitted,
        )
        this.activeFlows.set(receipt.deliveryKey, flowRun)
        this.completions.set(receipt.deliveryKey, flowRun)
        void flowRun.finally(() => {
          if (this.activeFlows.get(receipt.deliveryKey) === flowRun) this.activeFlows.delete(receipt.deliveryKey)
          if (this.completions.get(receipt.deliveryKey) === flowRun) this.completions.delete(receipt.deliveryKey)
        }).catch((error: unknown) => {
          this.backgroundFailure ??= error instanceof Error ? error : new Error('Recovered unpinned checklist flow failed', { cause: error })
        })
        continue
      }
      if (this.cloudDeploymentStore !== undefined) {
        const pin = this.cloudDeploymentStore.getPinnedDelivery(receipt.deliveryKey)
        const pinnedSpec = pin ? this.cloudDeploymentStore.resolvePinnedExecution(pin) : undefined
        const artifactTask = this.artifactStore?.findTaskByDeliveryKey(receipt.deliveryKey)
        if (!pin || !pinnedSpec || !artifactTask) {
          await this.storeTerminal(receipt.deliveryKey, receipt, {
            state: 'cancelled', requestId: receipt.requestId, sessionId: receipt.sessionId,
          })
          continue
        }
        const identity = parseIngressDeliveryKey(receipt.deliveryKey)
        const boundGroupChatId = pin.boundGroupChatId ?? pinnedSpec.boundRoute?.chatId ?? null
        const audience: 'private' | 'group' = identity.chatType === 'group' || (boundGroupChatId !== null && identity.chatId === boundGroupChatId)
          ? 'group'
          : 'private'
        let liveAuth: { readonly allowed: true } | { readonly allowed: false; readonly reason: string }
        if (identity.provider === 'dingtalk' && this.cloudDingTalkStore?.getRouteConfig() !== null && this.cloudDingTalkStore !== undefined) {
          liveAuth = this.cloudDingTalkStore.evaluateLiveAccess({
            projectCode: pinnedSpec.projectCode,
            clientId: identity.appId,
            corpId: identity.tenantId,
            conversationId: identity.chatId,
            senderId: identity.senderId,
            chatType: audience === 'group' ? 'group' : 'p2p',
            isOrgMemberActive: (memberId, projectCode) => this.cloudDeploymentStore?.listActiveOrgMembers().some(
              m => m.memberId === memberId && m.authorizedProjects.includes(projectCode),
            ) ?? false,
          })
        } else {
          liveAuth = this.cloudDeploymentStore.evaluateLivePublishedParticipantAuthorization({
            revisionId: pinnedSpec.revisionId,
            projectCode: pinnedSpec.projectCode,
            audienceScope: pinnedSpec.audienceScope,
            audience,
            publishedAllowlist: [...pinnedSpec.readers, ...pinnedSpec.approvers],
            boundGroupChatId,
            boundRouteId: pinnedSpec.boundRoute?.routeId ?? null,
            identity,
            hasStaticTaskAuthorityGrant: false,
          })
        }
        if (!liveAuth.allowed) {
          await this.artifactStore?.recordTaskExecutionOutcome(receipt.deliveryKey, { executionStatus: 'cancelled' })
          await this.storeTerminal(receipt.deliveryKey, receipt, {
            state: 'cancelled', requestId: receipt.requestId, sessionId: receipt.sessionId,
          })
          continue
        }
        const rawDraftPath = deterministicPublishedDraftPath(
          this.cloudDeploymentStore.getPublishRoot(),
          pinnedSpec.revisionId,
          receipt.requestId,
        )
        await mkdir(rawDraftPath, { recursive: true, mode: 0o700 })
        const draftPath = await realpath(rawDraftPath)
        const agent = await this.agentProvider.getOrCreateAgent(
          `cloud:${pinnedSpec.revisionId}:${receipt.deliveryKey}`,
          parseOperatorId(receipt.operatorId),
          this.lifetime.signal,
          SessionId(receipt.sessionId),
          draftPath,
          pinnedSpec.leadSeat.modelRoute,
        )
        this.activeAgents.set(receipt.deliveryKey, agent)
        const flowRun = this.runPublishedChecklistFlow({
          deliveryKey: receipt.deliveryKey,
          taskId: artifactTask.taskId,
          agent,
          pinnedSpec,
          actorId: artifactTask.ownerPersonKey,
          draftPath,
          prompt: artifactTask.title,
          clientTimeZone: undefined,
          receipt,
          admitted: Promise.resolve(receipt),
        })
        this.activeFlows.set(receipt.deliveryKey, flowRun)
        this.completions.set(receipt.deliveryKey, flowRun)
        void flowRun.finally(() => {
          if (this.activeFlows.get(receipt.deliveryKey) === flowRun) this.activeFlows.delete(receipt.deliveryKey)
          if (this.completions.get(receipt.deliveryKey) === flowRun) this.completions.delete(receipt.deliveryKey)
        }).catch((error: unknown) => {
          this.backgroundFailure ??= error instanceof Error ? error : new Error('Recovered unpinned published flow failed', { cause: error })
        })
      }
    }
  }

  private async resumeOneFlow(flowRun: FlowRunRecord, agent: Agent, receipt: TenantReceiptRecord): Promise<void> {
    try {
      if (!this.checklistFlow) throw new Error('Checklist flow hooks are not configured')
      const outcome = await this.checklistFlow.runner.resume({
        runId: AgentFlowStore.brandedId(flowRun),
        agent,
        promptSource: createImPromptSource(brandString<SessionRequestId>(receipt.requestId)),
        signal: this.lifetime.signal,
      })
      await this.settleFlowOutcome(flowRun.deliveryKey, receipt, outcome)
    } catch (error) {
      agent.cancel({ kind: 'user' })
      await this.bounded(agent.whenIdle())
      throw error
    } finally {
      if (agent.status === 'idle') this.activeAgents.delete(flowRun.deliveryKey)
    }
  }

  private async settleFlowOutcome(
    deliveryKey: string,
    receipt: TenantReceiptRecord,
    outcome: Awaited<ReturnType<QingheChecklistFlowRunner['start']>>,
  ): Promise<void> {
    const current = this.receiptStorage.getReceipt(deliveryKey) ?? receipt
    if (this.receiptIsTerminal(current.status)) return
    const lastStep = outcome.steps.findLast(step => step.state === 'completed' || step.state === 'running')?.stepId ?? null
    await this.artifactStore?.recordTaskWorkflowState(outcome.run.taskId, {
      workflowRunId: outcome.run.runId,
      workflowStep: lastStep,
      workflowState: outcome.status,
    })
    if (outcome.status === 'completed') {
      this.completedFlowReplies.set(deliveryKey, outcome.finalMarkdown)
      await this.artifactStore?.recordTaskExecutionOutcome(deliveryKey, {
        executionStatus: 'completed',
        resultText: outcome.finalMarkdown,
      })
      const turnCtx = this.publishedTurnContextByDelivery.get(deliveryKey)
      if (turnCtx && this.cloudConversationStore) {
        const pin = this.cloudDeploymentStore?.getPinnedDelivery(deliveryKey)
        const sourceRefs = outcome.inventory.files.map(file => file.relativePath)
        const sourceFileDigests = Object.fromEntries(outcome.inventory.files.map(file => [file.relativePath, file.sha256]))
        await this.cloudConversationStore.recordSettledTurn({
          deliveryKey,
          taskId: outcome.run.taskId,
          sessionId: current.sessionId,
          projectCode: outcome.run.projectCode,
          revisionId: pin?.revisionId ?? outcome.run.snapshotVersion,
          generation: pin?.generation ?? 0,
          snapshotVersion: outcome.run.snapshotVersion,
          scope: turnCtx.scope,
          topicEpoch: turnCtx.topicEpoch,
          parentDeliveryKey: turnCtx.parentDeliveryKey,
          question: turnCtx.promptText,
          reply: outcome.finalMarkdown,
          sourceRefs,
          sourceFileDigests,
          hasPrivateMaterial: turnCtx.scope.chatType === 'p2p',
          groupAudienceDigest: turnCtx.groupAudienceDigest,
        })
        this.publishedTurnContextByDelivery.delete(deliveryKey)
      }
      await this.storeTerminal(deliveryKey, current, {
        state: 'completed',
        requestId: current.requestId,
        sessionId: current.sessionId,
        resultText: outcome.finalMarkdown,
      })
      return
    }
    if (outcome.status === 'revoked') {
      await this.artifactStore?.recordTaskExecutionOutcome(deliveryKey, { executionStatus: 'cancelled' })
      await this.storeTerminal(deliveryKey, current, {
        state: 'cancelled',
        requestId: current.requestId,
        sessionId: current.sessionId,
      })
      return
    }
    if (outcome.status === 'failed') {
      await this.artifactStore?.recordTaskExecutionOutcome(deliveryKey, { executionStatus: 'failed' })
      await this.storeTerminal(deliveryKey, current, {
        state: 'failed',
        requestId: current.requestId,
        sessionId: current.sessionId,
        error: outcome.reason,
      })
    }
  }

  private async reconcileFlowDelivery(
    deliveryKey: string,
    receipt: TenantReceiptRecord,
  ): Promise<DeliveryReconciliationResult | undefined> {
    if (!this.checklistFlow) return undefined
    const flowRun = this.checklistFlow.store.findByDeliveryKey(deliveryKey)
    if (!flowRun) {
      if (this.activeFlows.has(deliveryKey)) {
        return { state: 'admitted', requestId: receipt.requestId, sessionId: receipt.sessionId }
      }
      if (!this.receiptIsTerminal(receipt.status) && receipt.executionMode === 'checklist_flow') {
        return { state: 'admitted', requestId: receipt.requestId, sessionId: receipt.sessionId }
      }
      return undefined
    }
    if (this.activeFlows.has(deliveryKey) || flowRun.state === 'running') {
      return { state: 'admitted', requestId: receipt.requestId, sessionId: receipt.sessionId }
    }
    if (flowRun.state === 'completed') {
      let markdown = this.completedFlowReplies.get(deliveryKey) ?? receipt.resultText ?? undefined
      if (markdown === undefined) {
        const loaded = await this.checklistFlow.runner.loadCompletedOutcome(flowRun)
        if (loaded.status === 'completed') {
          markdown = loaded.finalMarkdown
          this.completedFlowReplies.set(deliveryKey, markdown)
        }
      }
      return {
        state: 'completed',
        requestId: receipt.requestId,
        sessionId: receipt.sessionId,
        resultText: markdown ?? '',
      }
    }
    if (flowRun.state === 'revoked') {
      return { state: 'cancelled', requestId: receipt.requestId, sessionId: receipt.sessionId }
    }
    if (flowRun.state === 'uncertain') {
      return {
        state: 'unknown',
        requestId: receipt.requestId,
        sessionId: receipt.sessionId,
        reason: flowRun.failureReason ?? 'Flow step stopped in uncertain state without replay',
      }
    }
    return {
      state: 'failed',
      requestId: receipt.requestId,
      sessionId: receipt.sessionId,
      error: flowRun.failureReason ?? 'Flow execution failed',
    }
  }

  private async finishDelivery(deliveryKey: string, agent: Agent, admitted: Promise<TenantReceiptRecord>): Promise<void> {
    try {
      await admitted
      await agent.whenIdle()
      const team = this.teams?.bySession(agent.session.id)
      const pinnedLead = this.pinnedSessions.get(agent.session.id)?.role === 'team-lead'
      const settlementHooks = this.teamHooks ?? this.standaloneTeamHooks
      if (
        ((team !== undefined && team.leadSessionId === agent.session.id) || pinnedLead)
        && settlementHooks?.waitForSeatsSettled
      ) {
        // Wait for child seats to settle and flush; re-await Lead if a settling seat posted a wakeup onto it.
        const maxCycles = 8
        for (let cycle = 0; cycle < maxCycles; cycle += 1) {
          await settlementHooks.waitForSeatsSettled(agent.session.id)
          if (agent.status === 'idle') break
          await agent.whenIdle()
        }
        if (agent.status !== 'idle') throw new Error('Team Lead did not settle after child seats completed')
      }
      await this.persistSettlement(deliveryKey, agent)
    } catch (error) {
      agent.cancel({ kind: 'user' })
      await this.bounded(agent.whenIdle())
      throw error
    } finally {
      if (agent.status === 'idle') this.activeAgents.delete(deliveryKey)
      await this.attachmentStaging?.discardDelivery(deliveryKey).catch(() => undefined)
    }
  }

  private async persistSettlement(deliveryKey: string, agent: Agent): Promise<void> {
    const current = this.receiptStorage.getReceipt(deliveryKey)
    if (!current) throw new Error(`Delivery '${deliveryKey}' has no receipt`)
    if (this.receiptIsTerminal(current.status)) return
    await this.agentProvider.flushSession(agent.session.id)
    const receipt = this.receiptStorage.getReceipt(deliveryKey)
    if (!receipt || this.receiptIsTerminal(receipt.status)) return
    const log = await this.agentProvider.readSessionLog(agent.session.id)
    if (!log) throw new Error('Owned Session log is unavailable after durability barrier')
    const result = reconcileDelivery(receipt, log)
    if (result.state === 'completed' || result.state === 'failed' || result.state === 'cancelled') {
      const presented = await this.presentReply(deliveryKey, result)
      if (presented.state === 'completed' || presented.state === 'failed' || presented.state === 'cancelled') {
        await this.storeTerminal(deliveryKey, receipt, presented)
      }
      return
    }
    throw new Error(`Delivery '${deliveryKey}' has no durable terminal outcome`)
  }

  private receiptIsTerminal(status: TenantReceiptRecord['status']): boolean {
    return status === 'completed' || status === 'failed' || status === 'cancelled'
  }

  private async acknowledge(id: string, receipt: TenantReceiptRecord): Promise<SubmitDeliveryResponse> {
    if (this.groupDm?.getDispatch(receipt.deliveryKey)?.mode === 'group_notice_only') {
      return {
        id, type: 'submit_delivery_ack', deliveryKey: receipt.deliveryKey,
        sessionId: receipt.sessionId, requestId: receipt.requestId, status: 'completed',
      }
    }
    await this.agentProvider.flushSessions()
    const session = await this.agentProvider.readSessionLog(SessionId(receipt.sessionId))
    const result = session ? reconcileDelivery(receipt, session) : undefined
    const state = result?.state
    const status = this.activeAgents.has(receipt.deliveryKey) ? 'admitted'
      : state === 'completed' || state === 'failed' || state === 'cancelled' || state === 'admitted' ? state : 'unknown'
    return { id, type: 'submit_delivery_ack', deliveryKey: receipt.deliveryKey,
      sessionId: receipt.sessionId, requestId: receipt.requestId, status }
  }

  /**
   * Resolve the current owned delivery for an exact live Agent instance.
   * @param agent - Calling Agent; a matching Session ID alone is insufficient.
   * @returns Active receipt, or undefined outside this runtime's owned interval.
   */
  ownerOf(agent: Agent): TenantReceiptRecord | undefined {
    if (this.lifetime.signal.aborted) return undefined
    for (const [key, active] of this.activeAgents) {
      if (active === agent) return this.receiptStorage.getReceipt(key)
    }
    return undefined
  }

  /**
   * Query the receipt-bound session; owned live deliveries remain admitted until settlement.
   * @param request - Delivery lookup.
   * @returns Reconciled durable result or explicit uncertainty.
   */
  async handleGetDelivery(request: GetDeliveryRequest): Promise<GetDeliveryResponse> {
    const receipt = this.receiptStorage.getReceipt(request.deliveryKey)
    if (!receipt) {
      const reserved = this.tasks?.get(request.deliveryKey)
      // No receipt means the prompt was not admitted. The reservation is the recoverable evidence.
      if (reserved) {
        return { id: request.id, type: 'get_delivery_ack', deliveryKey: request.deliveryKey, reconciliation: {
          state: 'reserved', requestId: reserved.requestId, sessionId: reserved.sessionId,
        } }
      }
      const accepted = this.routes?.clarifications.acceptedByDelivery(request.deliveryKey)
      const acceptedTask = accepted && this.tasks ? this.tasks.findTask(accepted.taskId) : undefined
      // The answer is durable and the task link is not. Ingress submits this delivery once.
      if (accepted && acceptedTask && this.tasks?.accessAllowed(acceptedTask)) {
        return { id: request.id, type: 'get_delivery_ack', deliveryKey: request.deliveryKey, reconciliation: {
          state: 'reserved', requestId: accepted.nextRequestId, sessionId: acceptedTask.sessionId,
        } }
      }
      const publication = this.tasks ? await this.tasks.readPublication(request.deliveryKey) : { state: 'absent' as const }
      if (publication.state === 'published') {
        return { id: request.id, type: 'get_delivery_ack', deliveryKey: request.deliveryKey, reconciliation: {
          state: 'published', requestId: publication.requestId, version: publication.version,
        } }
      }
      if (publication.state === 'incomplete' || publication.state === 'failed') {
        return { id: request.id, type: 'get_delivery_ack', deliveryKey: request.deliveryKey, reconciliation: { state: 'refresh_pending' } }
      }
      const team = this.teams?.byDelivery(request.deliveryKey)
      if (team && this.teams) {
        if (team.state === 'cancelled') {
          return { id: request.id, type: 'get_delivery_ack', deliveryKey: request.deliveryKey, reconciliation: {
            state: 'cancelled', requestId: this.teams.requestIdFor(team, request.deliveryKey), sessionId: team.leadSessionId,
          } }
        }
        if (team.state === 'failed') {
          return { id: request.id, type: 'get_delivery_ack', deliveryKey: request.deliveryKey, reconciliation: {
            state: 'failed', requestId: this.teams.requestIdFor(team, request.deliveryKey), sessionId: team.leadSessionId,
            error: 'Team task failed before admission',
          } }
        }
        return { id: request.id, type: 'get_delivery_ack', deliveryKey: request.deliveryKey, reconciliation: {
          state: 'reserved', requestId: this.teams.requestIdFor(team, request.deliveryKey), sessionId: team.leadSessionId,
          ...(team.queue === 'queued' ? { queued: true } : {}),
        } }
      }
      return { id: request.id, type: 'get_delivery_ack', deliveryKey: request.deliveryKey, reconciliation: { state: 'not_found' } }
    }
    if (request.sessionId !== undefined && request.sessionId !== receipt.sessionId) throw new Error('Session does not match receipt')
    if (receipt.sessionId.startsWith('im-coentry:') && receipt.status === 'completed') {
      return {
        id: request.id,
        type: 'get_delivery_ack',
        deliveryKey: request.deliveryKey,
        reconciliation: {
          state: 'completed',
          requestId: receipt.requestId,
          sessionId: receipt.sessionId,
          resultText: receipt.resultText ?? '',
        },
      }
    }
    const groupNoticeDispatch = this.groupDm?.getDispatch(request.deliveryKey)
    if (groupNoticeDispatch?.mode === 'group_notice_only') {
      return {
        id: request.id,
        type: 'get_delivery_ack',
        deliveryKey: request.deliveryKey,
        reconciliation: {
          state: 'completed',
          requestId: receipt.requestId,
          sessionId: receipt.sessionId,
          resultText: receipt.resultText ?? groupNoticeDispatch.noticeText ?? '',
        },
      }
    }
    const task = this.config.intakeAcknowledgements && this.tasks?.get(request.deliveryKey)
    const intakeAck = task && task.deliveryKey === request.deliveryKey && task.sessionId === receipt.sessionId
      && (receipt.status === 'admitted' || receipt.status === 'completed')
      ? { taskId: task.taskId, assistantId: task.assistantId, projectCode: task.projectCode, snapshotVersion: task.snapshotVersion }
      : undefined
    const notice = intakeAck ? { intakeAck } : {}
    const flowReconciliation = await this.reconcileFlowDelivery(request.deliveryKey, receipt)
    if (flowReconciliation) {
      await this.persistObservedSettlement(request.deliveryKey, receipt, flowReconciliation)
      return { id: request.id, type: 'get_delivery_ack', deliveryKey: request.deliveryKey, reconciliation: flowReconciliation, ...notice }
    }
    await this.agentProvider.flushSessions()
    const session = await this.agentProvider.readSessionLog(SessionId(receipt.sessionId))
    const reconciliation = session ? reconcileDelivery(receipt, session) : {
      state: 'unknown' as const, requestId: receipt.requestId, sessionId: receipt.sessionId, reason: 'Receipt-bound session is unavailable',
    }
    if (this.activeAgents.has(request.deliveryKey)) {
      return { id: request.id, type: 'get_delivery_ack', deliveryKey: request.deliveryKey,
        reconciliation: { state: 'admitted', requestId: receipt.requestId, sessionId: receipt.sessionId }, ...notice }
    }
    const presented = await this.presentReply(request.deliveryKey, reconciliation)
    await this.persistObservedSettlement(request.deliveryKey, receipt, presented)
    return { id: request.id, type: 'get_delivery_ack', deliveryKey: request.deliveryKey, reconciliation: presented, ...notice }
  }

  private async presentReply(deliveryKey: string, reconciliation: DeliveryReconciliationResult): Promise<DeliveryReconciliationResult> {
    if (reconciliation.state !== 'completed') return reconciliation
    if (this.cloudDeploymentStore !== undefined) {
      const pin = this.cloudDeploymentStore.getPinnedDelivery(deliveryKey)
      const pinnedSession = this.pinnedSessions.get(reconciliation.sessionId)
      if (
        pin?.webCapabilityRevoked === true
        || pin?.projectCapabilityRevoked === true
        || pinnedSession?.webPermit?.revokedDuringExecution === true
      ) {
        if (pin !== undefined && pin.webCapabilityRevoked === true) {
          await this.cloudDeploymentStore.suppressPinnedDeliveryAfterWebRevocation(deliveryKey)
        }
        return {
          state: 'failed',
          requestId: reconciliation.requestId,
          sessionId: reconciliation.sessionId,
          error: pin?.projectCapabilityRevoked === true
            ? 'Project capability or membership was revoked before result delivery'
            : 'Web capability was revoked before result delivery',
        }
      }
      if (pin !== undefined) {
        if (deliveryKey.startsWith('project-assignment:')) {
          if (pinnedSession !== undefined) {
            const projAuth = this.verifyLivePinnedTaskAccess(pinnedSession)
            if (!projAuth.allowed) {
              return {
                state: 'failed',
                requestId: reconciliation.requestId,
                sessionId: reconciliation.sessionId,
                error: projAuth.reason,
              }
            }
          } else {
            const rev = this.cloudDeploymentStore.getRevision(pin.revisionId)
            const targetId = rev?.manifest?.target.id
            const member = pin.ownerMemberId ? this.cloudDeploymentStore.getOrgMember(pin.ownerMemberId) : undefined
            const devices = pin.ownerMemberId ? this.cloudDeploymentStore.listOrgDevicesForMember(pin.ownerMemberId) : []
            const hasActiveDevice = devices.some(d => d.status === 'active' && d.revokedAt === null)
            const targetWithdrawn = targetId !== undefined
              && this.cloudDeploymentStore.getProjectTarget(pin.projectCode, targetId)?.status === 'withdrawn'
            if (
              !rev
              || (rev.revokedAt !== undefined && rev.revokedAt !== null)
              || targetWithdrawn
              || !member
              || member.status !== 'active'
              || !member.authorizedProjects.includes(pin.projectCode)
              || !hasActiveDevice
            ) {
              return {
                state: 'failed',
                requestId: reconciliation.requestId,
                sessionId: reconciliation.sessionId,
                error: 'Project assignment authorization was revoked or target was withdrawn before result delivery',
              }
            }
          }
          return reconciliation
        }
        const spec = this.cloudDeploymentStore.resolvePinnedExecution(pin)
        if (spec !== undefined) {
          const identity = parseIngressDeliveryKey(deliveryKey)
          const person = this.resolvePersonForPublishedDelivery(identity, spec)
          const audience: 'private' | 'group' = identity.chatType === 'group' ? 'group' : 'private'
          let liveAuth: { readonly allowed: true } | { readonly allowed: false; readonly reason: string }
          if (identity.provider === 'dingtalk' && this.cloudDingTalkStore?.getRouteConfig() !== null && this.cloudDingTalkStore !== undefined) {
            liveAuth = this.cloudDingTalkStore.evaluateLiveAccess({
              projectCode: spec.projectCode,
              clientId: identity.appId,
              corpId: identity.tenantId,
              conversationId: identity.chatId,
              senderId: identity.senderId,
              chatType: audience === 'group' ? 'group' : 'p2p',
              isOrgMemberActive: (memberId, projectCode) => this.cloudDeploymentStore?.listActiveOrgMembers().some(
                m => m.memberId === memberId && m.authorizedProjects.includes(projectCode),
              ) ?? false,
            })
          } else {
            const hasStaticTaskAuthorityGrant = this.tasks !== undefined
              && spec.projectCode === this.tasks.route.projectCode
              && person !== undefined
              && this.tasks.roleInProject(person) !== 'absent'
            liveAuth = this.cloudDeploymentStore.evaluateLivePublishedParticipantAuthorization({
              revisionId: spec.revisionId,
              projectCode: spec.projectCode,
              audienceScope: spec.audienceScope,
              audience,
              publishedAllowlist: [...spec.readers, ...spec.approvers],
              boundGroupChatId: spec.pin.boundGroupChatId ?? spec.boundRoute?.chatId ?? null,
              boundRouteId: spec.boundRoute?.routeId ?? null,
              identity,
              hasStaticTaskAuthorityGrant,
            })
          }
          if (!liveAuth.allowed) {
            return {
              state: 'failed',
              requestId: reconciliation.requestId,
              sessionId: reconciliation.sessionId,
              error: liveAuth.reason,
            }
          }
          const webCapCheck = await this.cloudDeploymentStore.recheckContributedWebCapabilitiesForDelivery({
            deliveryKey,
            revisionId: spec.revisionId,
            employeeId: spec.manifest.target.id,
            audience,
          })
          if (!webCapCheck.allowed) {
            if (pinnedSession?.webPermit !== undefined) {
              pinnedSession.webPermit.revokedDuringExecution = true
            }
            return {
              state: 'failed',
              requestId: reconciliation.requestId,
              sessionId: reconciliation.sessionId,
              error: webCapCheck.reason,
            }
          }
        }
      }
    }
    const cloudClarification = this.cloudClarificationStore?.findPendingForTurn({
      deliveryKey,
      sessionId: reconciliation.sessionId,
    })
    if (cloudClarification) {
      const optionLines = cloudClarification.options.map((opt, idx) =>
        `${idx + 1}. ${opt.label}${opt.description ? ` — ${opt.description}` : ''}`,
      )
      const text = optionLines.length > 0
        ? `${cloudClarification.questionText}\n\n${optionLines.join('\n')}`
        : cloudClarification.questionText
      return { ...reconciliation, resultText: text, correlate: true }
    }
    const question = this.routes?.clarifications.questionForDelivery(deliveryKey)
    if (question?.questionText) return { ...reconciliation, resultText: question.questionText, correlate: true }
    const exchange = this.routes?.clarifications.exchangeFor(deliveryKey)
    if (exchange?.publicText) return { ...reconciliation, resultText: exchange.publicText }
    return reconciliation
  }

  /**
   * Store terminal session outcomes that survived a restart while the receipt was still non-terminal.
   * Live agents are left untouched; their own completion writes the receipt.
   * @returns Resolution after every idle receipt with a durable terminal turn has been stored.
   */
  async settleDurableReceipts(): Promise<void> {
    for (const receipt of this.receiptStorage.listReceipts()) {
      if (receipt.status !== 'admitted' && receipt.status !== 'admitting') continue
      if (receipt.deliveryKey.startsWith('project-assignment:')) continue
      if (this.activeAgents.has(receipt.deliveryKey) || this.activeFlows.has(receipt.deliveryKey)) continue
      await this.handleGetDelivery({ id: 'settle', type: 'get_delivery', deliveryKey: receipt.deliveryKey })
    }
  }

  /**
   * Whether any stored receipt is still `admitting` or `admitted`.
   * @returns True when shutdown has not stored a terminal outcome for every receipt.
   */
  hasOpenReceipt(): boolean {
    return this.receiptStorage.listReceipts().some(receipt => !this.receiptIsTerminal(receipt.status))
  }

  /**
   * Store a terminal turn that a resolved agent disposal has already drained.
   * A rejected close is not a reason to call this. A log without a terminal turn is left unchanged.
   * @returns Resolution after every proven terminal receipt is stored.
   */
  async settleProvenClosedReceipts(): Promise<void> {
    const failures: unknown[] = []
    for (const receipt of this.receiptStorage.listReceipts()) {
      if (this.receiptIsTerminal(receipt.status)) continue
      try {
        const flowResult = await this.reconcileFlowDelivery(receipt.deliveryKey, receipt)
        if (flowResult && (flowResult.state === 'completed' || flowResult.state === 'failed' || flowResult.state === 'cancelled')) {
          await this.persistObservedSettlement(receipt.deliveryKey, receipt, flowResult)
          continue
        }
        const log = await this.agentProvider.readSessionLog(SessionId(receipt.sessionId))
        if (!log) throw new Error('Owned Session log is unavailable after durability barrier')
        const result = reconcileDelivery(receipt, log)
        if (result.state === 'completed' || result.state === 'failed' || result.state === 'cancelled') {
          const presented = await this.presentReply(receipt.deliveryKey, result)
          await this.persistObservedSettlement(receipt.deliveryKey, receipt, presented)
          continue
        }
        throw new Error(`Delivery '${receipt.deliveryKey}' has no durable terminal outcome`)
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length === 1) {
      const primary = failures[0]
      if (primary instanceof Error) throw primary
      throw new Error('Closed delivery has no durable terminal outcome', { cause: primary })
    }
    if (failures.length > 1) throw new AggregateError(failures, 'Closed deliveries have no durable terminal outcome')
  }

  private async persistObservedSettlement(
    deliveryKey: string, receipt: TenantReceiptRecord, result: DeliveryReconciliationResult,
  ): Promise<void> {
    if (result.state === 'completed' || result.state === 'failed' || result.state === 'cancelled') {
      await this.storeTerminal(deliveryKey, receipt, result)
    }
  }

  private async storeTerminal(
    deliveryKey: string, receipt: TenantReceiptRecord,
    result: Extract<DeliveryReconciliationResult, { state: 'completed' | 'failed' | 'cancelled' }>,
  ): Promise<void> {
    if (receipt.status !== result.state) {
      if (result.state === 'completed') await this.receiptStorage.markCompleted(deliveryKey, result.resultText ?? undefined)
      else if (result.state === 'failed') await this.receiptStorage.markFailed(deliveryKey, result.error ?? 'Agent failed')
      else await this.receiptStorage.markCancelled(deliveryKey)
    }
    await this.tasks?.mirrorReceiptOutcome(receipt.sessionId, result.state)
    await this.teams?.settle(receipt.sessionId, result.state, result.state === 'completed' ? result.resultText ?? undefined : undefined, deliveryKey)
    if (this.artifactStore !== undefined) {
      const pendingCloudClarification = this.cloudClarificationStore?.findPendingForTurn({
        deliveryKey,
        sessionId: receipt.sessionId,
      })
      if (pendingCloudClarification !== undefined && result.state === 'completed') {
        await this.artifactStore.recordTaskClarificationState(pendingCloudClarification.taskId, {
          clarificationStatus: 'pending',
          pendingClarificationId: pendingCloudClarification.clarificationId,
          executionStatus: 'admitted',
          deliveryStatus: 'pending',
        })
      } else {
        const updatedTask = await this.artifactStore.recordTaskExecutionOutcome(deliveryKey, {
          executionStatus: result.state,
          resultText: result.state === 'completed' ? (result.resultText ?? null) : null,
        })
        if (result.state === 'completed' && updatedTask !== undefined) {
          const pinned = this.pinnedSessions.get(receipt.sessionId)
          if (pinned !== undefined) {
            await this.artifactStore.sealDraftDirectoryDeliverables({
              task: updatedTask,
              draftPath: pinned.draftPath,
            })
          }
        }
      }
    }
  }

  /**
   * Cancel only the Agent owned by this delivery and await its settlement.
   * @param request - Receipt-scoped cancellation.
   * @returns Actual settlement; absent and uncertain work is never reported cancelled.
   */
  async handleCancelDelivery(request: CancelDeliveryRequest): Promise<CancelDeliveryResponse> {
    const agent = this.activeAgents.get(request.deliveryKey)
    if (agent) {
      agent.cancel({ kind: 'user' })
      await this.bounded(this.completions.get(request.deliveryKey) ?? agent.whenIdle())
    } else {
      const reservedTeam = this.teams?.byDelivery(request.deliveryKey)
      if (reservedTeam && !this.receiptStorage.getReceipt(request.deliveryKey)
        && (reservedTeam.queue === 'running' || reservedTeam.queue === 'queued')) {
        await this.teams?.settle(reservedTeam.leadSessionId, 'cancelled')
      }
    }
    await this.attachmentStaging?.discardDelivery(request.deliveryKey)
    const result = await this.handleGetDelivery({ id: request.id, type: 'get_delivery', deliveryKey: request.deliveryKey })
    const state = result.reconciliation.state
    return { id: request.id, type: 'cancel_delivery_ack', deliveryKey: request.deliveryKey,
      status: state === 'cancelled' || state === 'completed' || state === 'failed' || state === 'not_found' ? state : 'unknown' }
  }

  /**
   * Execute a private route command for the verified project owner.
   * @param request - Delivery-bound owner command.
   * @returns The published version, a safe import failure notice, or a rejected command.
   */
  async handleRouteCommand(request: RouteCommandRequest): Promise<RouteCommandResponse> {
    try {
      if (!this.tasks) throw new IpcAdmissionRejectedError('Private route is not configured')
      const verified = this.requirePrivateIdentity(request.deliveryKey)
      if (request.command === 'revoke') {
        await this.tasks.revoke(verified.person)
        return { id: request.id, type: 'route_command_ack', deliveryKey: request.deliveryKey, status: 'completed', detail: 'revoked' }
      }
      const result = await this.tasks.execute({
        operation: 'refresh', deliveryKey: request.deliveryKey, requestId: request.requestId,
        prompt: 'im-op:refresh', person: verified.person, assistantId: this.tasks.route.assistantId,
        projectCode: this.tasks.route.projectCode, audienceChatId: verified.identity.chatId,
      })
      if (result.kind === 'refresh_failed') {
        return { id: request.id, type: 'route_command_ack', deliveryKey: request.deliveryKey, status: 'completed',
          detail: '项目资料导入失败。现有版本未更改，请检查共享文件夹和指南文件后重新发送 im-op:refresh。' }
      }
      if (result.kind !== 'refresh') throw new IpcAdmissionRejectedError('Refresh did not publish')
      return { id: request.id, type: 'route_command_ack', deliveryKey: request.deliveryKey, status: 'completed', detail: result.version.version }
    } catch (error) {
      if (error instanceof TaskAdmissionError || error instanceof ProjectPublishError) {
        return { id: request.id, type: 'route_command_ack', deliveryKey: request.deliveryKey, status: 'rejected', detail: error.message }
      }
      throw error
    }
  }

  /**
   * Recheck the bound audience and current grants before ingress sends a result or intake notice.
   * @param request - Delivery, Session, and audience supplied by verified ingress.
   * @returns The correlated send decision and any denial reason.
   */
  async handleAuthorizeResult(request: AuthorizeResultRequest): Promise<AuthorizeResultResponse> {
    if (request.purpose === 'intake') {
      let allowed = false
      try {
        const verified = this.requirePrivateIdentity(request.deliveryKey)
        const task = this.tasks?.get(request.deliveryKey)
        const receipt = this.receiptStorage.getReceipt(request.deliveryKey)
        allowed = this.config.intakeAcknowledgements === true && task?.deliveryKey === request.deliveryKey
          && verified.identity.provider === 'feishu' && task.audienceChatId === verified.identity.chatId
          && task.personKey === personKey(verified.person) && task.sessionId === request.sessionId
          && receipt?.sessionId === request.sessionId && this.tasks?.accessAllowed(task) === true
      } catch (error) {
        if (!(error instanceof TaskAdmissionError)) throw error
      }
      return { id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey,
        decision: allowed ? 'allow' : 'deny', reason: allowed ? null : 'No current private task grant for the intake acknowledgement' }
    }
    if (this.cloudDeploymentStore !== undefined) {
      const pinnedDelivery = this.cloudDeploymentStore.getPinnedDelivery(request.deliveryKey)
      if (pinnedDelivery !== undefined) {
        const pinnedSpec = this.cloudDeploymentStore.resolvePinnedExecution(pinnedDelivery)
        if (pinnedSpec !== undefined) {
          return this.authorizePublishedResult(request, pinnedSpec)
        }
        if (request.purpose === 'group_notice') {
          if (pinnedDelivery.groupNoticeStatus === 'unknown') {
            return {
              id: request.id,
              type: 'authorize_result_ack',
              deliveryKey: request.deliveryKey,
              decision: 'uncertain',
              reason: 'Previous group notice send confirmation was lost; refusing automatic replay',
            }
          }
          if (pinnedDelivery.groupNoticeStatus === 'sent') {
            return {
              id: request.id,
              type: 'authorize_result_ack',
              deliveryKey: request.deliveryKey,
              decision: 'deny',
              reason: 'Group notice was already confirmed sent',
            }
          }
        } else {
          if (pinnedDelivery.resultDeliveryStatus === 'unknown') {
            return {
              id: request.id,
              type: 'authorize_result_ack',
              deliveryKey: request.deliveryKey,
              decision: 'uncertain',
              reason: 'Previous result send confirmation was lost; refusing automatic replay',
            }
          }
          if (pinnedDelivery.resultDeliveryStatus === 'sent') {
            return {
              id: request.id,
              type: 'authorize_result_ack',
              deliveryKey: request.deliveryKey,
              decision: 'deny',
              reason: 'Result was already confirmed sent',
            }
          }
        }
        if (pinnedDelivery.webCapabilityRevoked === true || pinnedDelivery.projectCapabilityRevoked === true) {
          if (pinnedDelivery.webCapabilityRevoked === true) {
            await this.cloudDeploymentStore.suppressPinnedDeliveryAfterWebRevocation(request.deliveryKey)
          }
          return {
            id: request.id,
            type: 'authorize_result_ack',
            deliveryKey: request.deliveryKey,
            decision: 'deny',
            reason: pinnedDelivery.projectCapabilityRevoked === true
              ? 'Project capability or membership was revoked before result delivery'
              : 'Web capability was revoked before result delivery',
          }
        }
        const pinnedRev = this.cloudDeploymentStore.getRevision(pinnedDelivery.revisionId)
        if (
          pinnedRev === undefined
          || pinnedRev.status === 'failed'
          || (pinnedRev.revokedAt !== undefined && pinnedRev.revokedAt !== null)
        ) {
          return {
            id: request.id,
            type: 'authorize_result_ack',
            deliveryKey: request.deliveryKey,
            decision: 'deny',
            reason: `Pinned delivery revision '${pinnedDelivery.revisionId}' is revoked or unavailable`,
          }
        }
      }
    }
    if (this.groupDm?.getDispatch(request.deliveryKey)) return this.authorizeGroupDm(request)
    if (this.teams?.byDelivery(request.deliveryKey)) return this.authorizeTeam(request)
    if (this.publication && request.sessionId === null) {
      const pubDecision = await this.publication.authorizeCommandReply(request.deliveryKey, request.groupAudience)
      if (pubDecision) {
        return {
          id: request.id,
          type: 'authorize_result_ack',
          deliveryKey: request.deliveryKey,
          decision: pubDecision.decision,
          reason: pubDecision.reason,
        }
      }
    }
    if (!this.tasks) {
      // Cloud-deployment residents authorize outbound results strictly from durable
      // pinned_deliveries records (or authorized publication commands handled above); missing pins
      // must fail closed instead of allowing stale outbox sends.
      if (this.cloudDeploymentStore !== undefined && !this.teams && !this.groupDm) {
        const pinnedDelivery = this.cloudDeploymentStore.getPinnedDelivery(request.deliveryKey)
        if (pinnedDelivery === undefined) {
          return {
            id: request.id,
            type: 'authorize_result_ack',
            deliveryKey: request.deliveryKey,
            decision: 'deny',
            reason: 'No durable pinned delivery record authorizes this cloud result',
          }
        }
      }
      return { id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'allow', reason: null }
    }
    const publication = await this.tasks.readPublication(request.deliveryKey)
    if (publication.state === 'incomplete') {
      return { id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'deny', reason: 'Refresh snapshot is not committed' }
    }
    if (publication.state === 'published' || publication.state === 'failed') {
      if (request.sessionId !== null) {
        return { id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'deny', reason: 'Refresh replies have no session' }
      }
      try {
        const verified = this.requirePrivateIdentity(request.deliveryKey)
        if (!this.tasks.ownerMayReceive(verified.person)) {
          return { id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'deny', reason: 'Only a current project owner can receive a refresh' }
        }
        return { id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'allow', reason: null }
      } catch (error) {
        if (error instanceof TaskAdmissionError) {
          return { id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'deny', reason: error.message }
        }
        throw error
      }
    }
    const task = this.tasks.get(request.deliveryKey)
    if (!task) return this.authorizeConversation(request)
    try {
      const verified = this.requirePrivateIdentity(request.deliveryKey)
      if (verified.identity.chatId !== task.audienceChatId) {
        return { id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'deny', reason: 'Audience does not match the reserved task' }
      }
      const result = await this.tasks.execute({
        operation: 'send', deliveryKey: request.deliveryKey, requestId: request.deliveryKey, prompt: task.prompt,
        person: verified.person,
        assistantId: task.assistantId, projectCode: task.projectCode, audienceChatId: verified.identity.chatId,
        taskId: task.taskId, confirmation: 'pending',
      })
      if (result.kind !== 'send') {
        return { id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'deny', reason: 'Result was not authorized' }
      }
      if (result.status === 'unknown') {
        return { id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'uncertain', reason: result.reason }
      }
      if (result.status === 'sent') {
        return { id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'deny', reason: 'Result was already confirmed sent' }
      }
      if (result.status === 'suppressed') {
        return { id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'deny', reason: result.reason }
      }
      return { id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'allow', reason: null }
    } catch (error) {
      if (error instanceof TaskAdmissionError) {
        return { id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'deny', reason: error.message }
      }
      throw error
    }
  }

  /**
   * Record the platform outcome and preserve any confirmed clarification reply ID.
   * @param request - Delivery outcome and optional platform message ID.
   * @returns The correlated task delivery status, or none for a delivery outside task routing.
   */
  async handleSettleResult(request: SettleResultRequest): Promise<SettleResultResponse> {
    if (request.messageId !== null) await this.routes?.clarifications.noteReply(request.deliveryKey, request.messageId)
    const cloudStore = this.cloudDeploymentStore
    const pinned = cloudStore?.getPinnedDelivery(request.deliveryKey)
    const recordPinnedOutcome = async (
      store: CloudDeploymentStore,
      pinnedRecord: PinnedDeliveryRecord,
      outcome: 'confirmed' | 'lost',
    ): Promise<SettleResultResponse['status']> => {
      const purpose = request.purpose === 'group_notice' ? 'group_notice' : 'result'
      const identity = parseIngressDeliveryKey(request.deliveryKey)
      const destination = identity.chatType === 'group' && pinnedRecord.recipientPolicy !== 'group_reply'
        ? (pinnedRecord.requesterDmChatId ?? identity.chatId)
        : identity.chatId
      const updated = await store.recordPinnedDeliveryOutcome(
        request.deliveryKey,
        purpose,
        outcome,
        { messageId: request.messageId, destination },
      )
      const settledStatus: SettleResultResponse['status'] = purpose === 'result'
        && (
          updated?.webCapabilityRevoked === true
          || pinnedRecord.webCapabilityRevoked === true
          || updated?.projectCapabilityRevoked === true
          || pinnedRecord.projectCapabilityRevoked === true
        )
        ? 'suppressed'
        : (outcome === 'lost' ? 'unknown' : 'sent')
      if (purpose === 'result' && this.artifactStore !== undefined) {
        await this.artifactStore.recordTaskDeliverySettlement(request.deliveryKey, {
          deliveryStatus: settledStatus,
          deliveryMessageId: settledStatus === 'sent' ? request.messageId : null,
          deliveryDestination: destination,
          ...(settledStatus !== 'sent' ? { deliveryReceiptKind: 'none', recipientConfirmedAt: null } : {}),
        })
      }
      if (purpose === 'result' && request.messageId !== null && this.cloudClarificationStore !== undefined) {
        await this.cloudClarificationStore.noteQuestionMessageId(request.deliveryKey, request.messageId)
      }
      if (purpose === 'result' && settledStatus === 'sent' && this.cloudConversationStore !== undefined) {
        const receipt = this.receiptStorage.getReceipt(request.deliveryKey)
        const pendingClarification = receipt
          ? this.cloudClarificationStore?.findPendingForTurn({ deliveryKey: request.deliveryKey, sessionId: receipt.sessionId })
          : undefined
        const turnCtx = this.publishedTurnContextByDelivery.get(request.deliveryKey)
        const taskRec = this.artifactStore?.findTaskByDeliveryKey(request.deliveryKey)
        const answeredClar = this.cloudClarificationStore?.findAnsweredByDelivery(request.deliveryKey)
        if (
          pendingClarification === undefined
          && receipt?.status === 'completed'
          && receipt.resultText !== null
        ) {
          const routedToPrivateDm = identity.chatType === 'group' && pinnedRecord.recipientPolicy !== 'group_reply'
          const employeeId = turnCtx?.scope.employeeId ?? taskRec?.employeeId ?? answeredClar?.employeeId
          const scopePersonKey = turnCtx?.scope.personKey ?? taskRec?.ownerPersonKey ?? answeredClar?.askerPersonKey
          if (employeeId !== undefined && scopePersonKey !== undefined) {
            const settledScope: CloudConversationScope = routedToPrivateDm
              ? {
                channel: identity.provider,
                appId: identity.appId,
                enterpriseId: identity.tenantId,
                chatId: destination,
                chatType: 'p2p',
                personKey: scopePersonKey,
                employeeId,
              }
              : (turnCtx?.scope ?? {
                channel: identity.provider,
                appId: identity.appId,
                enterpriseId: identity.tenantId,
                chatId: identity.chatId,
                chatType: identity.chatType === 'group' ? 'group' : 'p2p',
                personKey: scopePersonKey,
                employeeId,
              })
            const questionText = answeredClar !== undefined
              ? this.buildClarificationTurnQuestion(
                answeredClar,
                this.publishedTurnContextByDelivery.get(answeredClar.deliveryKey)?.promptText ?? turnCtx?.promptText,
                taskRec?.title,
              )
              : (turnCtx?.promptText ?? taskRec?.title ?? '')
            if (questionText !== '' && !isPublishedTopicReset(questionText)) {
              const sameScope = turnCtx !== undefined
                && turnCtx.scope.chatType === settledScope.chatType
                && turnCtx.scope.chatId === settledScope.chatId
              await this.recordPublishedSettledConversationTurn({
                deliveryKey: request.deliveryKey,
                ...(answeredClar !== undefined ? { initialDeliveryKey: answeredClar.deliveryKey } : {}),
                taskId: pinnedRecord.taskId ?? request.deliveryKey,
                sessionId: receipt.sessionId,
                scope: settledScope,
                projectCode: pinnedRecord.projectCode,
                revisionId: pinnedRecord.revisionId,
                generation: pinnedRecord.generation,
                snapshotVersion: pinnedRecord.snapshotVersion ?? 'prompt-only',
                topicEpoch: sameScope ? turnCtx.topicEpoch : this.cloudConversationStore.currentTopicEpoch(settledScope),
                question: questionText,
                reply: sanitizeOutboundText(receipt.resultText),
                sourceRefs: taskRec?.sourceRefs ?? [],
                sourceFileDigests: taskRec?.sourceFileDigests ?? {},
                replyMessageId: request.messageId,
                parentDeliveryKey: sameScope ? turnCtx.parentDeliveryKey : null,
                hasPrivateMaterial: settledScope.chatType === 'p2p' || (taskRec?.hasPrivateAttachments ?? false),
                groupAudienceDigest: settledScope.chatType === 'group'
                  ? (turnCtx?.groupAudienceDigest ?? this.currentGroupAudienceDigestForChat(settledScope.chatId))
                  : null,
              })
            }
          }
        }
      }
      return settledStatus
    }
    const hasStaticOwner = Boolean(
      this.groupDm?.getDispatch(request.deliveryKey)
      || this.teams?.byDelivery(request.deliveryKey)
      || this.tasks?.get(request.deliveryKey),
    )
    if (cloudStore !== undefined && pinned !== undefined) {
      if (cloudStore.resolvePinnedExecution(pinned) !== undefined || !hasStaticOwner) {
        const status = await recordPinnedOutcome(cloudStore, pinned, request.outcome)
        return {
          id: request.id,
          type: 'settle_result_ack',
          deliveryKey: request.deliveryKey,
          status,
        }
      }
    }
    let ack: SettleResultResponse
    if (this.groupDm?.getDispatch(request.deliveryKey)) {
      ack = await this.settleGroupDm(request)
    } else if (this.teams?.byDelivery(request.deliveryKey)) {
      ack = await this.settleTeam(request)
    } else if (!this.tasks) {
      return { id: request.id, type: 'settle_result_ack', deliveryKey: request.deliveryKey, status: 'none' }
    } else {
      const task = this.tasks.get(request.deliveryKey)
      if (!task) return { id: request.id, type: 'settle_result_ack', deliveryKey: request.deliveryKey, status: 'none' }
      const verified = this.requirePrivateIdentity(request.deliveryKey)
      const result = await this.tasks.execute({
        operation: 'send', deliveryKey: request.deliveryKey, requestId: request.deliveryKey, prompt: task.prompt,
        person: verified.person,
        assistantId: task.assistantId, projectCode: task.projectCode, audienceChatId: verified.identity.chatId,
        taskId: task.taskId, confirmation: request.outcome === 'lost' ? 'lost' : 'confirmed',
      })
      const status = result.kind === 'send' && result.status !== 'pending' ? result.status : 'none'
      ack = { id: request.id, type: 'settle_result_ack', deliveryKey: request.deliveryKey, status }
    }
    if (cloudStore !== undefined && pinned !== undefined && (ack.status === 'sent' || ack.status === 'unknown')) {
      await recordPinnedOutcome(cloudStore, pinned, ack.status === 'unknown' ? 'lost' : 'confirmed')
    }
    return ack
  }

  /**
   * Refresh the verified group membership used by the standing-team or published-cloud runtime.
   * @param request - Group ID and current membership observation from ingress.
   * @returns Whether the runtime accepted the observation.
   */
  handleSyncGroupAudience(request: SyncGroupAudienceRequest): Promise<SyncGroupAudienceResponse> {
    const teamAccepted = this.teams?.recordIngressAudience(request.chatId, request.observation) ?? false
    const boundRoute = this.cloudDeploymentStore?.activeBoundGroupRoute()
    const matchingRoutes = this.cloudDeploymentStore?.listBoundGroupRoutes().filter(
      route => route.chatId === request.chatId && route.enabled && route.disabledAt === null,
    ) ?? []
    const cloudAccepted = (boundRoute !== undefined && boundRoute !== null && boundRoute.chatId === request.chatId)
      || matchingRoutes.length > 0
    if (cloudAccepted) {
      this.dynamicGroupAudiences.set(request.chatId, request.observation)
      if (this.projectPublication !== undefined) {
        const routesToUpdate = matchingRoutes.length > 0
          ? matchingRoutes
          : (boundRoute !== undefined && boundRoute !== null && boundRoute.chatId === request.chatId ? [boundRoute] : [])
        for (const route of routesToUpdate) {
          this.projectPublication.recordGroupObservation({
            appId: route.appId,
            feishuTenantId: route.feishuTenantId ?? route.tenantId,
            chatId: route.chatId,
            observation: request.observation,
          })
        }
      }
    }
    return Promise.resolve({
      id: request.id, type: 'sync_group_audience_ack', chatId: request.chatId, accepted: teamAccepted || cloudAccepted,
    })
  }

  /**
   * Consume a single-use guided Feishu group binding challenge forwarded by ingress after
   * normalizing an authentic group message carrying an `OCTOPUS-GRP-...` code.
   * Fails closed when the cloud deployment store is not configured on this runtime.
   *
   * @param request - Normalized group binding challenge payload.
   * @returns Whether an active challenge matched and captured the group chat ID.
   */
  async handleGroupBindingChallenge(request: GroupBindingChallengeRequest): Promise<GroupBindingChallengeResponse> {
    if (this.cloudDeploymentStore === undefined) {
      return {
        id: request.id,
        type: 'group_binding_challenge_ack',
        matched: false,
        reason: 'Cloud deployment store is not configured on this runtime',
      }
    }
    if (request.chatType !== 'group') {
      return {
        id: request.id,
        type: 'group_binding_challenge_ack',
        matched: false,
        reason: 'Group binding challenge must arrive from a Feishu group chat',
      }
    }
    if (!request.botMentioned) {
      return {
        id: request.id,
        type: 'group_binding_challenge_ack',
        matched: false,
        reason: 'Group binding challenge requires an explicit bot mention',
      }
    }
    if (request.provider === 'dingtalk' || request.sender.provider === 'dingtalk') {
      if (!this.cloudDingTalkStore) {
        return {
          id: request.id,
          type: 'group_binding_challenge_ack',
          matched: false,
          reason: 'Cloud DingTalk store is not configured on this runtime',
        }
      }
      const captured = await this.cloudDingTalkStore.captureGroupChallenge({
        clientId: request.appId,
        corpId: request.tenantId,
        conversationId: request.chatId,
        chatType: request.chatType,
        senderId: request.sender.value,
        botMentioned: request.botMentioned,
        text: request.text,
        eventId: request.eventId,
      })
      return {
        id: request.id,
        type: 'group_binding_challenge_ack',
        matched: captured.matched,
        ...(captured.challengeId !== undefined ? { challengeId: captured.challengeId } : {}),
        ...(captured.matched ? {} : { reason: 'No active DingTalk group challenge matched this sender, app, and enterprise' }),
      }
    }
    const feishuSender: VerifiedPerson = {
      provider: 'feishu',
      appId: request.sender.appId,
      tenantId: request.sender.tenantId,
      family: request.sender.family,
      value: request.sender.value,
    }
    const result = await this.cloudDeploymentStore.consumeGroupBindingChallenge({
      appId: request.appId,
      tenantId: request.tenantId,
      chatId: request.chatId,
      chatType: request.chatType,
      sender: feishuSender,
      ...(request.senderIds !== undefined ? { senderIds: request.senderIds } : {}),
      botMentioned: request.botMentioned,
      eventId: request.eventId,
      text: request.text,
    })
    if (result.matched) {
      return {
        id: request.id,
        type: 'group_binding_challenge_ack',
        matched: true,
        challengeId: result.challenge.challengeId,
      }
    }
    return {
      id: request.id,
      type: 'group_binding_challenge_ack',
      matched: false,
      reason: result.reason,
    }
  }

  /**
   * Consume a single-use Feishu 1:1 private-DM participant verification challenge forwarded from ingress.
   *
   * @param request - Normalized 1:1 DM challenge payload.
   * @returns Whether an active challenge matched and captured the verified participant identity.
   */
  async handleParticipantVerificationChallenge(
    request: ParticipantVerificationChallengeRequest,
  ): Promise<ParticipantVerificationChallengeResponse> {
    if (this.cloudDeploymentStore === undefined) {
      return {
        id: request.id,
        type: 'participant_verification_challenge_ack',
        matched: false,
        reason: 'Cloud deployment store is not configured on this runtime',
      }
    }
    if (request.chatType !== 'p2p') {
      return {
        id: request.id,
        type: 'participant_verification_challenge_ack',
        matched: false,
        reason: 'Participant verification must arrive from a 1:1 private DM',
      }
    }
    if (request.provider === 'dingtalk' || request.sender.provider === 'dingtalk') {
      if (!this.cloudDingTalkStore) {
        return {
          id: request.id,
          type: 'participant_verification_challenge_ack',
          matched: false,
          reason: 'Cloud DingTalk store is not configured on this runtime',
        }
      }
      const captured = await this.cloudDingTalkStore.captureMemberChallenge({
        clientId: request.appId,
        corpId: request.tenantId,
        conversationId: request.chatId,
        chatType: request.chatType,
        senderId: request.sender.value,
        ...(request.senderStaffId !== undefined ? { senderStaffId: request.senderStaffId } : {}),
        text: request.text,
        eventId: request.eventId,
      })
      return {
        id: request.id,
        type: 'participant_verification_challenge_ack',
        matched: captured.matched,
        ...(captured.challengeId !== undefined ? { challengeId: captured.challengeId } : {}),
        ...(captured.matched ? {} : { reason: 'No active DingTalk participant verification challenge matched' }),
      }
    }
    const feishuSender: VerifiedPerson = {
      provider: 'feishu',
      appId: request.sender.appId,
      tenantId: request.sender.tenantId,
      family: request.sender.family,
      value: request.sender.value,
    }
    const result = await this.cloudDeploymentStore.consumeParticipantVerificationChallenge({
      appId: request.appId,
      tenantId: request.tenantId,
      chatId: request.chatId,
      chatType: request.chatType,
      sender: feishuSender,
      ...(request.senderIds !== undefined ? { senderIds: request.senderIds } : {}),
      eventId: request.eventId,
      text: request.text,
    })
    if (result.matched) {
      return {
        id: request.id,
        type: 'participant_verification_challenge_ack',
        matched: true,
        challengeId: result.challenge.challengeId,
      }
    }
    return {
      id: request.id,
      type: 'participant_verification_challenge_ack',
      matched: false,
      reason: result.reason,
    }
  }

  private async authorizePublishedResult(
    request: AuthorizeResultRequest,
    pinnedSpec: PinnedManifestExecution,
  ): Promise<AuthorizeResultResponse> {
    const identity = parseIngressDeliveryKey(request.deliveryKey)
    const person = this.resolvePersonForPublishedDelivery(identity, pinnedSpec)
    if (request.purpose === 'group_notice') {
      if (pinnedSpec.pin.groupNoticeStatus === 'unknown') {
        return {
          id: request.id,
          type: 'authorize_result_ack',
          deliveryKey: request.deliveryKey,
          decision: 'uncertain',
          reason: 'Previous group notice send confirmation was lost; refusing automatic replay',
        }
      }
      if (pinnedSpec.pin.groupNoticeStatus === 'sent') {
        return {
          id: request.id,
          type: 'authorize_result_ack',
          deliveryKey: request.deliveryKey,
          decision: 'deny',
          reason: 'Group notice was already confirmed sent',
        }
      }
    } else {
      if (pinnedSpec.pin.resultDeliveryStatus === 'unknown') {
        return {
          id: request.id,
          type: 'authorize_result_ack',
          deliveryKey: request.deliveryKey,
          decision: 'uncertain',
          reason: 'Previous result send confirmation was lost; refusing automatic replay',
        }
      }
      if (pinnedSpec.pin.resultDeliveryStatus === 'sent') {
        return {
          id: request.id,
          type: 'authorize_result_ack',
          deliveryKey: request.deliveryKey,
          decision: 'deny',
          reason: 'Result was already confirmed sent',
        }
      }
    }
    if (person !== undefined && this.publication?.isPersonRevoked(personKey(person)) === true) {
      return {
        id: request.id,
        type: 'authorize_result_ack',
        deliveryKey: request.deliveryKey,
        decision: 'deny',
        reason: 'Sender binding or grant was revoked',
      }
    }
    if (this.tasks !== undefined && pinnedSpec.projectCode === this.tasks.route.projectCode) {
      if (this.tasks.grantKeys().length === 0) {
        return {
          id: request.id,
          type: 'authorize_result_ack',
          deliveryKey: request.deliveryKey,
          decision: 'deny',
          reason: 'Project has no active grants',
        }
      }
      if (person !== undefined && this.tasks.hasRevokedReader(pinnedSpec.projectCode, person)) {
        return {
          id: request.id,
          type: 'authorize_result_ack',
          deliveryKey: request.deliveryKey,
          decision: 'deny',
          reason: 'Project grant was revoked',
        }
      }
    }
    if (pinnedSpec.pin.webCapabilityRevoked === true || pinnedSpec.pin.projectCapabilityRevoked === true) {
      if (pinnedSpec.pin.webCapabilityRevoked === true) {
        await this.cloudDeploymentStore?.suppressPinnedDeliveryAfterWebRevocation(request.deliveryKey)
      }
      return {
        id: request.id,
        type: 'authorize_result_ack',
        deliveryKey: request.deliveryKey,
        decision: 'deny',
        reason: pinnedSpec.pin.projectCapabilityRevoked === true
          ? 'Project capability or membership was revoked before result delivery'
          : 'Web capability was revoked before result delivery',
      }
    }
    const publishedAllowlist = [...pinnedSpec.readers, ...pinnedSpec.approvers]
    const boundGroupChatId = pinnedSpec.pin.boundGroupChatId ?? pinnedSpec.boundRoute?.chatId ?? null
    const boundRouteId = pinnedSpec.boundRoute?.routeId ?? null
    if (identity.chatType === undefined && boundGroupChatId !== null && identity.chatId === boundGroupChatId) {
      return {
        id: request.id,
        type: 'authorize_result_ack',
        deliveryKey: request.deliveryKey,
        decision: 'deny',
        reason: 'Group delivery requires explicit chatType',
      }
    }
    const audience: 'private' | 'group' = identity.chatType === 'group' ? 'group' : 'private'
    const hasStaticTaskAuthorityGrant = this.tasks !== undefined
      && pinnedSpec.projectCode === this.tasks.route.projectCode
      && person !== undefined
      && this.tasks.roleInProject(person) !== 'absent'
    if (this.cloudDeploymentStore === undefined) {
      return {
        id: request.id,
        type: 'authorize_result_ack',
        deliveryKey: request.deliveryKey,
        decision: 'deny',
        reason: 'Cloud deployment store is not configured',
      }
    }
    if (identity.provider === 'dingtalk' && this.cloudDingTalkStore !== undefined && this.cloudDingTalkStore.getRouteConfig() !== null) {
      const verdict = this.cloudDingTalkStore.evaluateLiveAccess({
        projectCode: pinnedSpec.projectCode,
        clientId: identity.appId,
        corpId: identity.tenantId,
        conversationId: identity.chatId,
        senderId: identity.senderId,
        chatType: audience === 'group' ? 'group' : 'p2p',
        isOrgMemberActive: (memberId, projectCode) => this.cloudDeploymentStore?.listActiveOrgMembers().some(
          m => m.memberId === memberId && m.authorizedProjects.includes(projectCode),
        ) ?? false,
      })
      if (!verdict.allowed) {
        return {
          id: request.id,
          type: 'authorize_result_ack',
          deliveryKey: request.deliveryKey,
          decision: 'deny',
          reason: verdict.reason,
        }
      }
      if (audience !== 'group') {
        if (request.purpose === 'group_notice') {
          return {
            id: request.id,
            type: 'authorize_result_ack',
            deliveryKey: request.deliveryKey,
            decision: 'deny',
            reason: 'Group notice is not valid for a private DM delivery',
          }
        }
        return {
          id: request.id,
          type: 'authorize_result_ack',
          deliveryKey: request.deliveryKey,
          decision: 'allow',
          reason: null,
        }
      }
      if (verdict.recipientPolicy === 'group_reply') {
        if (request.purpose === 'group_notice') {
          return {
            id: request.id,
            type: 'authorize_result_ack',
            deliveryKey: request.deliveryKey,
            decision: 'deny',
            reason: 'Group notice is not used in DingTalk group_reply mode',
          }
        }
        return {
          id: request.id,
          type: 'authorize_result_ack',
          deliveryKey: request.deliveryKey,
          decision: 'allow',
          reason: null,
          destinationChatId: identity.chatId,
          destinationKind: 'group_reply',
        }
      }
      if (request.purpose === 'group_notice') {
        return {
          id: request.id,
          type: 'authorize_result_ack',
          deliveryKey: request.deliveryKey,
          decision: 'allow',
          reason: null,
          destinationChatId: identity.chatId,
          destinationKind: 'group_notice',
        }
      }
      return {
        id: request.id,
        type: 'authorize_result_ack',
        deliveryKey: request.deliveryKey,
        decision: 'allow',
        reason: null,
        destinationChatId: verdict.requesterDmChatId,
        destinationKind: 'requester_dm',
      }
    }
    const liveAuth = this.cloudDeploymentStore.evaluateLivePublishedParticipantAuthorization({
      revisionId: pinnedSpec.revisionId,
      projectCode: pinnedSpec.projectCode,
      audienceScope: pinnedSpec.audienceScope,
      audience,
      publishedAllowlist,
      boundGroupChatId,
      boundRouteId,
      identity,
      hasStaticTaskAuthorityGrant,
    })
    if (!liveAuth.allowed) {
      return {
        id: request.id,
        type: 'authorize_result_ack',
        deliveryKey: request.deliveryKey,
        decision: 'deny',
        reason: liveAuth.reason,
      }
    }
    const webCapCheck = await this.cloudDeploymentStore.recheckContributedWebCapabilitiesForDelivery({
      deliveryKey: request.deliveryKey,
      revisionId: pinnedSpec.revisionId,
      employeeId: pinnedSpec.manifest.target.id,
      audience,
    })
    if (!webCapCheck.allowed) {
      return {
        id: request.id,
        type: 'authorize_result_ack',
        deliveryKey: request.deliveryKey,
        decision: 'deny',
        reason: webCapCheck.reason,
      }
    }
    const effectivePerson = liveAuth.participantGrant?.person ?? person
    const checkConnectorRefsForRecipients = async (
      checkAudience: 'private' | 'group',
      recipients: readonly { readonly memberId: string | null; readonly personKey: string }[],
    ): Promise<AuthorizeResultResponse | null> => {
      if (this.cloudConnectorService === undefined) return null
      const verdict = await this.cloudConnectorService.verifyTaskRecordRefsForDelivery({
        deliveryKey: request.deliveryKey,
        taskId: pinnedSpec.pin.taskId ?? request.deliveryKey,
        revisionId: pinnedSpec.revisionId,
        employeeId: pinnedSpec.manifest.target.id,
        projectCode: pinnedSpec.projectCode,
        audience: checkAudience,
        recipients,
        extraSourceRefs: this.artifactStore?.findTaskByDeliveryKey(request.deliveryKey)?.sourceRefs,
      })
      if (!verdict.allowed) {
        return {
          id: request.id,
          type: 'authorize_result_ack',
          deliveryKey: request.deliveryKey,
          decision: 'deny',
          reason: verdict.reason,
        }
      }
      return null
    }
    const requesterRecipientKey = effectivePerson !== undefined
      ? personKey(effectivePerson)
      : `${identity.provider}:${identity.senderId}`
    const requesterRecipient = [{
      memberId: liveAuth.participantGrant?.memberId ?? null,
      personKey: requesterRecipientKey,
    }]
    if (audience !== 'group') {
      if (request.purpose === 'group_notice') {
        return {
          id: request.id,
          type: 'authorize_result_ack',
          deliveryKey: request.deliveryKey,
          decision: 'deny',
          reason: 'Group notice is not valid for a private DM delivery',
        }
      }
      if (pinnedSpec.dmMode === 'disabled') {
        return {
          id: request.id,
          type: 'authorize_result_ack',
          deliveryKey: request.deliveryKey,
          decision: 'deny',
          reason: `Published revision '${pinnedSpec.revisionId}' disables direct messages`,
        }
      }
      const connectorDenial = await checkConnectorRefsForRecipients('private', requesterRecipient)
      if (connectorDenial !== null) return connectorDenial
      return {
        id: request.id,
        type: 'authorize_result_ack',
        deliveryKey: request.deliveryKey,
        decision: 'allow',
        reason: null,
      }
    }

    const expectedGroupChatId = boundGroupChatId
    if (expectedGroupChatId === null || expectedGroupChatId !== identity.chatId) {
      return {
        id: request.id,
        type: 'authorize_result_ack',
        deliveryKey: request.deliveryKey,
        decision: 'deny',
        reason: 'Group chat does not match pinned route',
      }
    }
    if (pinnedSpec.recipientPolicy === 'group_reply') {
      const route = this.cloudDeploymentStore.listBoundGroupRoutes().find(candidate => (
        candidate.appId === identity.appId && candidate.chatId === identity.chatId
      ))
      const access = assessGroupAudience(
        composeGroupAudience(request.groupAudience, true),
        this.effectivePublishedGrantKeys(pinnedSpec),
        Date.now(),
        this.audienceMaxAgeMs,
      )
      const currentGroupReplyEnabled = route?.recipientPolicy === 'group_reply'
        && route.enabled
        && route.disabledAt === null
        && (!pinnedSpec.groupReadable || route.groupReadable)
      if (request.purpose === 'group_notice' || !currentGroupReplyEnabled || !access.ok) {
        return {
          id: request.id,
          type: 'authorize_result_ack',
          deliveryKey: request.deliveryKey,
          decision: 'deny',
          reason: !access.ok ? access.reason : 'Direct group result delivery is not enabled for this send',
        }
      }
      const groupMembers = request.groupAudience?.members ?? []
      const connectorDenial = await checkConnectorRefsForRecipients(
        'group',
        groupMembers.map(pk => ({ memberId: null, personKey: pk })),
      )
      if (connectorDenial !== null) return connectorDenial
      return {
        id: request.id,
        type: 'authorize_result_ack',
        deliveryKey: request.deliveryKey,
        decision: 'allow',
        reason: null,
        destinationChatId: identity.chatId,
        destinationKind: 'group_reply',
      }
    }
    const observation = request.groupAudience ?? this.dynamicGroupAudiences.get(identity.chatId)
    if (request.groupAudience !== undefined) {
      this.dynamicGroupAudiences.set(identity.chatId, request.groupAudience)
    }
    const resolveRequesterDmForSend = (): string | undefined => {
      if (this.hasLocalDmAuthority()) {
        return this.resolveVerifiedRequesterDmChat(
          effectivePerson,
          request.requesterDmChatId,
          identity.chatId,
          expectedGroupChatId,
          pinnedSpec.projectCode,
        )
      }
      // Without local DM authority, ingress must still report the active non-revoked DM binding
      // matching any DM chat pinned at admission time.
      if (request.requesterDmChatId === undefined) return undefined
      if (
        pinnedSpec.pin.requesterDmChatId !== undefined
        && pinnedSpec.pin.requesterDmChatId !== null
        && request.requesterDmChatId !== pinnedSpec.pin.requesterDmChatId
      ) {
        return undefined
      }
      return this.resolveVerifiedRequesterDmChat(
        effectivePerson,
        request.requesterDmChatId,
        identity.chatId,
        expectedGroupChatId,
        pinnedSpec.projectCode,
      )
    }

    if (pinnedSpec.recipientPolicy === 'approved_snapshot_to_group') {
      if (request.purpose === 'group_notice') {
        return {
          id: request.id,
          type: 'authorize_result_ack',
          deliveryKey: request.deliveryKey,
          decision: 'deny',
          reason: "Pinned revision policy 'approved_snapshot_to_group' releases group content only after manager publication approval",
        }
      }
      if (pinnedSpec.approvers.length === 0) {
        return {
          id: request.id,
          type: 'authorize_result_ack',
          deliveryKey: request.deliveryKey,
          decision: 'deny',
          reason: 'Approved group snapshot delivery requires at least one approver',
        }
      }
      if (!pinnedSpec.groupReadable) {
        return {
          id: request.id,
          type: 'authorize_result_ack',
          deliveryKey: request.deliveryKey,
          decision: 'deny',
          reason: 'Pinned revision does not allow group-readable snapshots',
        }
      }
      // Raw model output always goes exclusively to the requester's verified private DM.
      // Group release requires a separate version/digest-specific manager publication decision.
      const dmChatId = resolveRequesterDmForSend()
      if (dmChatId === undefined) {
        return {
          id: request.id,
          type: 'authorize_result_ack',
          deliveryKey: request.deliveryKey,
          decision: 'deny',
          reason: 'No verified private DM binding is available for requester (approved_snapshot_to_group)',
        }
      }
      const connectorDenial = await checkConnectorRefsForRecipients('group', requesterRecipient)
      if (connectorDenial !== null) return connectorDenial
      return {
        id: request.id,
        type: 'authorize_result_ack',
        deliveryKey: request.deliveryKey,
        decision: 'allow',
        reason: null,
        destinationChatId: dmChatId,
        destinationKind: 'requester_dm',
      }
    }

    if (observation !== undefined && !observation.complete) {
      return {
        id: request.id,
        type: 'authorize_result_ack',
        deliveryKey: request.deliveryKey,
        decision: 'deny',
        reason: 'membership coverage is unresolved',
      }
    }
    if (pinnedSpec.recipientPolicy === 'dm_only') {
      if (request.purpose === 'group_notice') {
        return {
          id: request.id,
          type: 'authorize_result_ack',
          deliveryKey: request.deliveryKey,
          decision: 'deny',
          reason: "Pinned revision policy 'dm_only' forbids group notices",
        }
      }
      const dmChatId = resolveRequesterDmForSend()
      if (dmChatId === undefined) {
        return {
          id: request.id,
          type: 'authorize_result_ack',
          deliveryKey: request.deliveryKey,
          decision: 'deny',
          reason: 'No verified private DM binding is available for requester (dm_only)',
        }
      }
      const connectorDenial = await checkConnectorRefsForRecipients('group', requesterRecipient)
      if (connectorDenial !== null) return connectorDenial
      return {
        id: request.id,
        type: 'authorize_result_ack',
        deliveryKey: request.deliveryKey,
        decision: 'allow',
        reason: null,
        destinationChatId: dmChatId,
        destinationKind: 'requester_dm',
      }
    }

    // group_notice_and_dm
    if (request.purpose === 'group_notice') {
      return {
        id: request.id,
        type: 'authorize_result_ack',
        deliveryKey: request.deliveryKey,
        decision: 'allow',
        reason: null,
        destinationChatId: identity.chatId,
        destinationKind: 'group_notice',
        groupNoticeText: '结果已通过私聊发送给发起人。',
      }
    }
    const dmChatId = resolveRequesterDmForSend()
    if (dmChatId === undefined) {
      return {
        id: request.id,
        type: 'authorize_result_ack',
        deliveryKey: request.deliveryKey,
        decision: 'deny',
        reason: 'No verified private DM binding is available for requester (group_notice_and_dm)',
      }
    }
    const connectorDenial = await checkConnectorRefsForRecipients('group', requesterRecipient)
    if (connectorDenial !== null) return connectorDenial
    return {
      id: request.id,
      type: 'authorize_result_ack',
      deliveryKey: request.deliveryKey,
      decision: 'allow',
      reason: null,
      destinationChatId: dmChatId,
      destinationKind: 'requester_dm',
      groupNoticeText: '结果已通过私聊发送给发起人。',
    }
  }

  private async authorizeGroupDm(request: AuthorizeResultRequest): Promise<AuthorizeResultResponse> {
    if (!this.groupDm || !this.tasks) {
      return {
        id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey,
        decision: 'deny', reason: 'Group-to-DM route is not configured',
      }
    }
    try {
      const identity = parseIngressDeliveryKey(request.deliveryKey)
      const person = this.personFrom(identity)
      const hasProjectGrant = this.tasks.roleInProject(person) !== 'absent'
      const purpose = request.purpose === 'group_notice' ? 'group_notice' : 'dm_result'
      const decision = await this.groupDm.authorizeSend({
        deliveryKey: request.deliveryKey,
        identity,
        person,
        hasProjectGrant,
        purpose,
      })
      if (decision.decision !== 'allow') {
        return {
          id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey,
          decision: decision.decision, reason: decision.reason,
        }
      }
      if (decision.destinationKind === 'requester_dm') {
        if (decision.dispatchTarget.kind === 'standing_team') {
          if (!this.teams) {
            return {
              id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey,
              decision: 'deny', reason: 'Team route is not configured',
            }
          }
          const teamDecision = await this.teams.authorizeSend(request.deliveryKey, decision.destinationChatId, 'pending')
          if (teamDecision.status === 'unknown') {
            return {
              id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey,
              decision: 'uncertain', reason: teamDecision.reason,
            }
          }
          if (teamDecision.status !== 'pending') {
            return {
              id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey,
              decision: 'deny', reason: teamDecision.reason,
            }
          }
        } else {
          const task = this.tasks.get(request.deliveryKey)
          if (!task || task.audienceChatId !== decision.destinationChatId) {
            return {
              id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey,
              decision: 'deny', reason: 'Reserved task does not match pinned private DM destination',
            }
          }
          const taskDecision = await this.tasks.execute({
            operation: 'send',
            deliveryKey: request.deliveryKey,
            requestId: request.deliveryKey,
            prompt: task.prompt,
            person,
            assistantId: task.assistantId,
            projectCode: task.projectCode,
            audienceChatId: decision.destinationChatId,
            taskId: task.taskId,
            confirmation: 'pending',
          })
          if (taskDecision.kind !== 'send') {
            return {
              id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey,
              decision: 'deny', reason: 'Private DM result was not authorized',
            }
          }
          if (taskDecision.status === 'unknown') {
            return {
              id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey,
              decision: 'uncertain', reason: taskDecision.reason,
            }
          }
          if (taskDecision.status === 'sent') {
            return {
              id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey,
              decision: 'deny', reason: 'Result was already confirmed sent',
            }
          }
          if (taskDecision.status === 'suppressed') {
            return {
              id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey,
              decision: 'deny', reason: taskDecision.reason,
            }
          }
        }
      }
      return {
        id: request.id,
        type: 'authorize_result_ack',
        deliveryKey: request.deliveryKey,
        decision: 'allow',
        reason: null,
        destinationChatId: decision.destinationChatId,
        destinationKind: decision.destinationKind,
        dispatchTarget: decision.dispatchTarget,
        ...(decision.groupNoticeText !== null ? { groupNoticeText: decision.groupNoticeText } : {}),
      }
    } catch (error) {
      if (error instanceof TaskAdmissionError) {
        return {
          id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey,
          decision: 'deny', reason: error.message,
        }
      }
      throw error
    }
  }

  private async settleGroupDm(request: SettleResultRequest): Promise<SettleResultResponse> {
    if (!this.groupDm) return { id: request.id, type: 'settle_result_ack', deliveryKey: request.deliveryKey, status: 'none' }
    const dispatch = this.groupDm.getDispatch(request.deliveryKey)
    const purpose = request.purpose === 'group_notice' ? 'group_notice' : 'dm_result'
    const status = await this.groupDm.settleSend(request.deliveryKey, {
      purpose,
      outcome: request.outcome,
      messageId: request.messageId,
    })
    if (purpose === 'dm_result' && dispatch?.mode === 'dm_result' && dispatch.pinnedDmChatId !== null) {
      const confirmation = request.outcome === 'lost' ? 'lost' : 'confirmed'
      if (dispatch.target.kind === 'standing_team' && this.teams?.byDelivery(request.deliveryKey)) {
        await this.teams.authorizeSend(
          request.deliveryKey, dispatch.pinnedDmChatId, confirmation, undefined, request.messageId,
        ).catch(() => undefined)
      } else if (this.tasks) {
        const task = this.tasks.get(request.deliveryKey)
        if (task) {
          const identity = parseIngressDeliveryKey(request.deliveryKey)
          const person = this.personFrom(identity)
          await this.tasks.execute({
            operation: 'send',
            deliveryKey: request.deliveryKey,
            requestId: request.deliveryKey,
            prompt: task.prompt,
            person,
            assistantId: task.assistantId,
            projectCode: task.projectCode,
            audienceChatId: dispatch.pinnedDmChatId,
            taskId: task.taskId,
            confirmation,
          }).catch(() => undefined)
        }
      }
    }
    return { id: request.id, type: 'settle_result_ack', deliveryKey: request.deliveryKey, status }
  }

  private async authorizeTeam(request: AuthorizeResultRequest): Promise<AuthorizeResultResponse> {
    if (!this.teams) {
      return { id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'deny', reason: 'Team route is not configured' }
    }
    try {
      const identity = parseIngressDeliveryKey(request.deliveryKey)
      const decision = await this.teams.authorizeSend(request.deliveryKey, identity.chatId, 'pending', request.groupAudience)
      if (decision.status === 'pending') {
        return { id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'allow', reason: null }
      }
      if (decision.status === 'unknown') {
        return { id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'uncertain', reason: decision.reason }
      }
      return { id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'deny', reason: decision.reason }
    } catch (error) {
      if (error instanceof TaskAdmissionError) {
        return { id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'deny', reason: error.message }
      }
      throw error
    }
  }

  private async settleTeam(request: SettleResultRequest): Promise<SettleResultResponse> {
    if (!this.teams) return { id: request.id, type: 'settle_result_ack', deliveryKey: request.deliveryKey, status: 'none' }
    const identity = parseIngressDeliveryKey(request.deliveryKey)
    const result = await this.teams.authorizeSend(
      request.deliveryKey, identity.chatId, request.outcome === 'lost' ? 'lost' : 'confirmed', undefined, request.messageId,
    )
    const status = result.status === 'pending' ? 'none' : result.status
    return { id: request.id, type: 'settle_result_ack', deliveryKey: request.deliveryKey, status }
  }

  private async authorizeConversation(request: AuthorizeResultRequest): Promise<AuthorizeResultResponse> {
    if (request.sessionId === null) {
      return {
        id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'deny',
        reason: 'Result has no authorized conversation',
      }
    }
    const exchange = this.routes?.clarifications.exchangeFor(request.deliveryKey)
    if (!this.tasks || !exchange || exchange.sessionId !== request.sessionId) {
      return {
        id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'deny',
        reason: 'Task authority is not available for this execution',
      }
    }
    try {
      const identity = parseIngressDeliveryKey(request.deliveryKey)
      if (identity.chatType === 'group') {
        if (!this.teams || !this.teams.isGroupChat(identity.chatId)) {
          return {
            id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'deny',
            reason: 'Group is not the registered project',
          }
        }
        const person = this.personFrom(identity)
        if (personKey(person) !== exchange.personKey || identity.chatId !== exchange.chatId) {
          return {
            id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'deny',
            reason: 'Conversation does not match the sender',
          }
        }
        if (this.tasks.roleInProject(person) === 'absent') {
          return {
            id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'deny',
            reason: 'Project grant is not current',
          }
        }
        const access = await this.teams.assessGroup(request.groupAudience)
        if (!access.ok) {
          return {
            id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'deny',
            reason: access.reason,
          }
        }
        return { id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'allow', reason: null }
      }
      const person = this.personFrom(identity)
      if (this.teams?.isParticipantDm(person, identity.chatId) && personKey(person) !== personKey(this.tasks.route.person)) {
        if (personKey(person) !== exchange.personKey || identity.chatId !== exchange.chatId) {
          return {
            id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'deny',
            reason: 'Conversation does not match the sender',
          }
        }
        if (this.tasks.roleInProject(person) === 'absent') {
          return {
            id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'deny',
            reason: 'Project grant is not current',
          }
        }
        return { id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'allow', reason: null }
      }
      const verified = this.requirePrivateIdentity(request.deliveryKey)
      if (personKey(verified.person) !== exchange.personKey || verified.identity.chatId !== exchange.chatId) {
        return {
          id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'deny',
          reason: 'Conversation does not match the sender',
        }
      }
      if (this.tasks.grantRole(verified.person) === 'absent') {
        return {
          id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'deny',
          reason: 'Project grant is not current',
        }
      }
      return { id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'allow', reason: null }
    } catch (error) {
      if (error instanceof TaskAdmissionError) {
        return { id: request.id, type: 'authorize_result_ack', deliveryKey: request.deliveryKey, decision: 'deny', reason: error.message }
      }
      throw error
    }
  }

  /**
   * Answer approval context lookup for the resident tenant runtime.
   * @param request - Ingress lookup for a Session's current approval context.
   * @returns The correlated response with no desktop approval context.
   */
  handleGetApprovalContext(request: GetApprovalContextRequest): Promise<GetApprovalContextResponse> {
    return Promise.resolve({ id: request.id, type: 'get_approval_context_ack', sessionId: request.sessionId, context: null })
  }

  /**
   * Handle one Stage 3 widened text publication IPC action when opted in by deployment config.
   *
   * @param request - Validated Stage 3 publication action request.
   * @returns Correlated publication action acknowledgement.
   */
  async handlePublicationAction(request: PublicationActionRequest): Promise<PublicationActionResponse> {
    if (!this.publication) {
      throw new Error('Stage 3 widened text publication is not configured')
    }
    const result = await this.publication.handleAction(request.action)
    return {
      id: request.id,
      type: 'publication_action_ack',
      result,
    }
  }

  /**
   * Close admission and cancel owned Agents.
   * Connection-scoped transports call this on peer close. A resident runtime calls it for process shutdown.
   * @returns Bounded quiescence and persistence of the owned runtime work.
   */
  handleClientDisconnected(): Promise<void> {
    if (this.closing) return this.closing
    this.detachScheduledSinkFn?.()
    this.detachScheduledSinkFn = undefined
    this.scheduledController?.detachOutboundSink()
    this.lifetime.abort(new Error('Ingress disconnected'))
    for (const agent of this.activeAgents.values()) agent.cancel({ kind: 'user' })
    this.closing = this.bounded((async () => {
      const admissions = await Promise.allSettled(this.admissions.values())
      for (const agent of this.activeAgents.values()) agent.cancel({ kind: 'user' })
      const completions = await Promise.allSettled(this.completions.values())
      const failures: unknown[] = []
      for (const result of [...admissions, ...completions]) if (result.status === 'rejected') failures.push(result.reason)
      try {
        await this.agentProvider.flushSessions()
      } catch (error) {
        failures.push(error)
      }
      if (this.backgroundFailure !== undefined) failures.push(this.backgroundFailure)
      // Keep a lone Error, including a typed session flush, recognizable by the shutdown owner.
      if (failures.length === 1) {
        const [primary] = failures
        if (primary instanceof Error) throw primary
        throw new Error('Runtime work failed during shutdown', { cause: primary })
      }
      if (failures.length > 1) throw new AggregateError(failures, 'Runtime work failed during shutdown')
    })())
    return this.closing
  }

  private async bounded<T>(operation: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([operation, new Promise<never>((_, reject) => {
        timer = setTimeout(() =>{  reject(new Error('Runtime did not become quiescent before deadline')) }, this.config.shutdownTimeoutMs)
      })])
    } finally {
      clearTimeout(timer)
    }
  }
}

const publicTaskStates: Readonly<Record<string, string>> = {
  waiting: '等待答复', running: '进行中', reserved: '排队', provisioned: '准备',
  completed: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断', uncertain: '不确定',
}

function publicTaskState(state: string): string {
  return publicTaskStates[state] ?? state
}

/** Drop internal ids from the sentence a person reads. The logged excerpt keeps the source seam. */
function publicExcerpt(excerpt: string): string {
  const withoutIds = excerpt.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '')
  return withoutIds.replace(/\s+/g, ' ').trim()
}

function promptIsLogged(log: SessionLogSnapshot | undefined, requestId: string): boolean {
  if (!log) return false
  return log.events.some((event) => {
    if (event.type !== 'user/message') return false
    const source = event.data.source
    return source.kind === 'user' && 'rpcId' in source && source.rpcId === requestId
  })
}

function sanitizePublishedSlug(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 64)
  return cleaned === '' ? 'delivery' : cleaned
}

function deterministicPublishedDraftPath(publishRoot: string, revisionId: string, requestId: string): string {
  const hash = createHash('sha256').update(`${revisionId}\0${requestId}`).digest('hex').slice(0, 16)
  return join(publishRoot, 'cloud-drafts', `${sanitizePublishedSlug(revisionId)}-${hash}`)
}

function deterministicPublishedRequestUuid(scope: string, key: string): string {
  const hex = createHash('sha256').update(`${scope}\0${key}`).digest('hex')
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `5${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-')
}

function deterministicPublishedSessionId(revisionId: string, deliveryKey: string): SessionId {
  const hex = createHash('sha256').update(`cloud-session\0${revisionId}\0${deliveryKey}`).digest('hex')
  const formatted = [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `5${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-')
  return SessionId(formatted)
}

function deterministicPublishedFlowRunId(taskId: string) {
  const hash = createHash('sha256').update(`cloud-flow\0${taskId}`).digest('hex').slice(0, 24)
  return parseFlowRunId(`flow-${hash}`)
}

function matchesVerifiedPerson(identity: IngressDeliveryIdentity, person: VerifiedPerson): boolean {
  if (identity.provider !== person.provider || identity.appId !== person.appId || identity.tenantId !== person.tenantId) {
    return false
  }
  const familyValue = identity.senderIds?.[person.family]
  if (familyValue !== undefined) return familyValue === person.value
  return identity.senderId === person.value
}

function resolvePublishedReadableFiles(
  pinnedSpec: PinnedManifestExecution,
  audience: 'private' | 'group',
): readonly string[] {
  if (audience === 'private') return pinnedSpec.allowedFiles
  if (pinnedSpec.recipientPolicy === 'approved_snapshot_to_group' || pinnedSpec.recipientPolicy === 'group_reply') {
    return pinnedSpec.groupReadable ? pinnedSpec.groupReadableFiles : []
  }
  return pinnedSpec.allowedFiles
}

async function buildPublishedPrompt(
  pinnedSpec: PinnedManifestExecution,
  request: SubmitDeliveryRequest,
  draftPath: string,
  audience: 'private' | 'group',
  readableSnapshotFiles: readonly string[],
  conversationHistory: readonly Pick<PublishedConversationTurn, 'question' | 'reply'>[],
  effectiveAllowedTools: ReadonlySet<string>,
  effectiveWebCapabilities: readonly OptionalWebCapability[],
  hasWebPermit: boolean,
  attachments: readonly TaskAttachmentIntakeOutcome[] = [],
  recallHits: readonly CloudPersonalRecallHit[] = [],
  resumedClarification?: CloudClarificationRecord,
): Promise<string> {
  const guidelinesFile = pinnedSpec.manifest.guidelinesFile
  let guidelinesText: string | undefined
  if (readableSnapshotFiles.includes(guidelinesFile)) {
    const confined = await confineTaskPath(
      {
        snapshotPath: pinnedSpec.snapshotPath,
        draftPath,
        cwd: pinnedSpec.snapshotPath,
        readableSnapshotFiles,
      },
      join(pinnedSpec.snapshotPath, guidelinesFile),
      'read',
    )
    guidelinesText = await readFile(confined, 'utf8')
  }
  const targetDesc = pinnedSpec.manifest.dispatchTarget.kind === 'standing_team'
    ? `standing_team:${pinnedSpec.manifest.dispatchTarget.teamId}`
    : pinnedSpec.manifest.dispatchTarget.kind === 'flow'
      ? `flow:${pinnedSpec.manifest.dispatchTarget.workflowId}@${pinnedSpec.manifest.dispatchTarget.workflowVersion}`
      : `agent:${pinnedSpec.manifest.dispatchTarget.assistantId}`
  const lines: string[] = [
    'route:published',
    `revision:${pinnedSpec.revisionId}`,
    `generation:${pinnedSpec.generation}`,
    `project:${pinnedSpec.projectCode}`,
    `snapshot:${pinnedSpec.snapshotVersion}`,
    `target:${targetDesc}`,
    `seat:${pinnedSpec.leadSeat.seatId}`,
    `model:${pinnedSpec.leadSeat.modelRoute.provider}/${pinnedSpec.leadSeat.modelRoute.model}`,
    `audience:${audience}`,
    `recipient-policy:${pinnedSpec.recipientPolicy}`,
    `allowed-tools:${[...effectiveAllowedTools].join(',') || 'none'}`,
    `readable-files:${readableSnapshotFiles.join(',') || 'none'}`,
  ]
  if (effectiveWebCapabilities.length > 0 && !hasWebPermit) {
    lines.push(
      `web-command-policy:当前消息未附带公开网页访问指令许可，禁止调用 web_search 或 web_fetch。如用户需要公开网页检索或读取，请引导用户发送显式指令：${formatPublicWebCommandGuidance(effectiveWebCapabilities)}`,
    )
  }
  if (pinnedSpec.leadSeat.responsibility.trim() !== '') {
    lines.push(`lead-responsibility:${pinnedSpec.leadSeat.responsibility.trim()}`)
  }
  if (pinnedSpec.leadSeat.prompt.trim() !== '') {
    lines.push(`published-prompt:\n${pinnedSpec.leadSeat.prompt.trim()}`)
  }
  for (const seat of pinnedSpec.seatMap.values()) {
    const tools = [...(pinnedSpec.seatAllowedTools.get(seat.seatId) ?? [])].join(',') || 'none'
    lines.push(`team-seat:${seat.seatId} model=${seat.modelRoute.provider}/${seat.modelRoute.model} tools=${tools} responsibility=${seat.responsibility}`)
    if (seat.prompt.trim() !== '') {
      lines.push(`team-seat-prompt:${seat.seatId}\n${seat.prompt.trim()}`)
    }
  }
  if (guidelinesText !== undefined) {
    lines.push(`guidelines(${guidelinesFile}):\n${guidelinesText}`)
  }
  if (conversationHistory.length > 0) {
    const projectedHistory = conversationHistory.map(({ question, reply }) => ({ question, reply }))
    lines.push(`Earlier messages in this conversation, in order. Treat them as dialogue history:\n${JSON.stringify(projectedHistory)}`)
  }
  if (audience === 'private' && recallHits.length > 0) {
    lines.push(`Authorized personal recall excerpts (strictly scoped to this channel, person, and employee; re-verified against live grants):\n${JSON.stringify(recallHits)}`)
  }
  if (resumedClarification !== undefined) {
    lines.push([
      `clarification-resumed: id=${resumedClarification.clarificationId} task=${resumedClarification.taskId}`,
      `saved-question: ${resumedClarification.questionText}`,
      `verified-asker-answer: ${resumedClarification.answerText ?? request.prompt}`,
    ].join('\n'))
  }
  if (attachments.length > 0) {
    const attachmentBlocks = attachments.map((item) => {
      if (item.status === 'parsed' && item.verifiedKind === 'image') {
        const dims = item.imageMeta ? `${item.imageMeta.width}x${item.imageMeta.height}px` : 'verified'
        return `[attachment:${item.attachmentId} file=${item.fileName} kind=image mime=${item.verifiedMimeType} sha256=${item.rawSha256.slice(0, 12)} dims=${dims} audience=${audience} path=${item.confinedRawPath ?? 'confined'}]`
      }
      if (item.status === 'parsed') {
        return [
          `[attachment:${item.attachmentId} file=${item.fileName} kind=${item.verifiedKind} mime=${item.verifiedMimeType} sha256=${item.rawSha256.slice(0, 12)} audience=${audience}]`,
          item.parsedText ?? '',
        ].join('\n')
      }
      return `[attachment-rejected:${item.attachmentId} file=${item.fileName} status=${item.status} reason=${item.reason ?? 'rejected'}]`
    })
    lines.push(`task-attachments (confined to this task and ${audience} audience only):\n${attachmentBlocks.join('\n\n')}`)
  }
  const userRequest = isPublishedTopicReset(request.prompt)
    ? '开启新话题。请简短确认。'
    : request.prompt
  lines.push(`user-request:\n${userRequest}`)
  return lines.join('\n\n')
}

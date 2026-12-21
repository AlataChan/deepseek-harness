/** Tenant process lifetime: durable sessions, receipt reconciliation and one explicit IPC transport. */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import { DomainFacility, type Domain } from '@deepseek-ai/dsh-storage-domain'
import { SqliteStorageBackend } from '@deepseek-ai/dsh-storage-sqlite'
import type {} from '@deepseek-ai/dsh-cmdline'
import type {} from '@deepseek-ai/dsh-session-persistence'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-experimental-agent-flow/plugin'
import {
  agentFlowDomainSpec,
  AgentFlowStore,
  checklistFlowConfigSchema,
  confineFlowPath,
  FlowPathDeniedError,
  QINGHE_CHECKLIST_WORKFLOW_ID,
  QINGHE_CHECKLIST_WORKFLOW_VERSION,
  QingheChecklistFlowRunner,
  type FlowAuthorityHooks,
} from '@deepseek-ai/dsh-experimental-agent-flow'
import { SessionId } from '@deepseek-ai/dsh-session'
import { identifierFamilies, personKey, TaskAdmissionError } from './person-identity.ts'
import { ClarificationStore, clarificationDomainSpec } from './clarification-store.ts'
import { linesFromEvents, recallExcerpt } from './private-recall.ts'
import {
  decideTaskTool,
  requestedPaths,
  FEISHU_BASE_GET_RECORD_TOOL,
  FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL,
  OPTIONAL_CONNECTOR_TOOLS,
  OPTIONAL_PROJECT_TOOLS,
  OPTIONAL_WEB_TOOLS,
  PRIVATE_PILOT_TOOLS,
  PROJECT_ASSET_PULL_TOOL,
  PROJECT_ASSET_PUSH_TOOL,
  PROJECT_KB_READ_TOOL,
  PROJECT_KB_RETRIEVE_TOOL,
  PROJECT_MATERIAL_TOOLS,
  PROJECT_PLAN_MUTATE_TOOL,
  PROJECT_PLAN_QUERY_TOOL,
  TEAM_LEAD_PILOT_TOOLS,
  TEAM_SEAT_PILOT_TOOLS,
} from './task-tool-gate.ts'
import {
  PROJECT_MATERIAL_SEARCH_TOOL,
  SAVE_TASK_DELIVERABLE_TOOL,
  hashPinnedSnapshotFile,
  projectMaterialSearchArgsSchema,
  searchPinnedProjectMaterial,
} from './project-material.ts'
import { confineTaskPath } from './project-publication.ts'
import {
  TenantAttachmentStagingArea,
  inboundAttachmentLimitsSchema,
} from './inbound-attachments.ts'
import { UserQuestionError } from '@deepseek-ai/dsh-user-questions'
import {
  CloudArtifactStore,
  artifactKindSchema,
  cloudArtifactsDomainSpec,
} from './cloud-artifact-store.ts'
import {
  CloudConversationStore,
  cloudConversationsDomainSpec,
} from './cloud-conversation-store.ts'
import {
  CloudClarificationStore,
  cloudClarificationsDomainSpec,
} from './cloud-clarification-store.ts'
import {
  CLOUD_SCHEDULE_DISPATCHER_ID,
  CloudScheduleError,
  CloudScheduleService,
  cloudSchedulesDomainSpec,
  type CloudScheduleRuntimeHooks,
} from './cloud-schedule-service.ts'
import {
  CloudDingTalkError,
  CloudDingTalkStore,
  cloudDingTalkDomainSpec,
} from './cloud-dingtalk-store.ts'
import {
  CloudProjectPublicationService,
  cloudProjectPublicationsDomainSpec,
  type ProjectPublicationOutboundSender,
} from './cloud-project-publication.ts'
import {
  CloudConnectorError,
  CloudConnectorService,
  cloudConnectorsDomainSpec,
} from './cloud-connector-service.ts'
import {
  CloudProjectWorkspaceError,
  CloudProjectWorkspaceService,
  cloudProjectWorkspaceDomainSpec,
  cloudProjectWorkspaceLimitsSchema,
  planMutationOpSchema,
  type ProjectEmployeeExecutionContext,
} from './cloud-project-workspace.ts'
import { projectKbWorkerConfigSchema } from './project-kb-worker.ts'
import type { PublicationAudienceScope } from './cloud-org-schema.ts'
import { FeishuBaseCredentialStore } from './feishu-base-credentials.ts'
import {
  FeishuBaseProvider,
  MAX_FEISHU_BASE_TEXT_VALUE_CHARS,
} from './feishu-base-provider.ts'
import type { HttpFetchFn } from './feishu-outbound.ts'
import {
  installResidentWebAdapter,
  inspectResidentWebReadiness,
} from './resident-web-adapter.ts'
import { verifyWebDispatchAgainstPermit } from './web-command-permit.ts'
import { bindFactQuestions } from './fact-question.ts'
import { TaskAuthority, taskDomainSpec } from './task-authority.ts'
import { readAudienceFile } from './group-audience.ts'
import { ProviderRequestGate } from './provider-request-gate.ts'
import { TeamExecution, teamDomainSpec, type TeamRoomProjection, type TeamRosterConfig } from './team-execution.ts'
import { openParticipantRoom } from './participant-room-gateway.ts'
import { ParticipantRoomTlsServer, participantRoomTlsConfigSchema } from './participant-room-tls.ts'
import {
  availableOptionalWebToolsFromReadiness,
  cloudModelRouteSchema,
  cloudSkillRequirementSchema,
  createLinuxCapabilityInventory,
  resolveEffectiveSeatCapabilities,
  SUPPORTED_CLOUD_WORKFLOWS,
  type CloudPhaseCReadinessSnapshot,
  type OptionalProjectTool,
  type OptionalWebCapability,
} from './cloud-release.ts'
import {
  CloudDeploymentStore,
  cloudDeploymentDomainSpec,
  type AuthenticatedOrgDevice,
} from './cloud-deployment-store.ts'
import { parseIngressDeliveryKey } from './delivery-identity.ts'
import {
  ensureCloudDeploymentStoreUpgraded,
  ensureStoreRecoveryLineageInitialized,
} from './store-recovery.ts'
import { SharedEmployeeChat, sharedChatDomain, sharedChatLimitsSchema } from './shared-employee-chat.ts'
import { AdminControlIpcServer } from './admin-register.ts'
import {
  DEFAULT_ADMIN_SESSION_TTL_MS,
  DEFAULT_NOTIFICATION_RETRY_DELAYS_MS,
  DEFAULT_SSH_CHALLENGE_TTL_MS,
  MAX_ADMIN_SESSION_TTL_MS,
  MIN_ADMIN_SESSION_TTL_MS,
} from './cloud-org-schema.ts'
import {
  ResidentAdminTlsServer,
  residentAdminTlsConfigSchema,
} from './admin-tls.ts'
import { IngressRouteIpcClient, IngressRouteIpcError } from './ingress-route-state.ts'
import { TenantReceiptStorage, tenantReceiptDomainSpec } from './storage.ts'
import {
  TenantRuntimeService,
  type ChecklistFlowRuntimeHooks,
  type PinnedSessionExecution,
  type PrivateRouteServices,
  type TeamSessionHooks,
} from './runtime-service.ts'
import { emitFatalDiagnostic } from './fatal-diagnostics.ts'
import { IpcNotAdmittedError, TenantIpcSession, TenantIpcServer, readSystemdListeningFd, type TenantRuntimeIpcHandler,
  DEFAULT_HANDSHAKE_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS, MAX_FRAME_BYTES,
  DEFAULT_MAX_ACTIVE_OPERATIONS, DEFAULT_MAX_BUFFERED_BYTES } from './ipc.ts'
import { ImWriterLease } from './writer-lease.ts'
import { parseOperatorId, parseTargetTenantId } from './types.ts'
import { createTenantAgentSessionProvider, SessionFlushClosedError, SessionFlushDetachedError, type TenantAgentSessionProvider } from './session-provider.ts'
import { ApprovalActionStore, approvalActionDomain, approvalActionConfigSchema } from './approval-actions.ts'
import { TenantApprovalBroker } from './approval-broker.ts'
import { TenantQuestionBroker, questionActionDomain, questionBrokerConfigSchema } from './question-broker.ts'
import { TenantInteractionHandler } from './interaction-handler.ts'
import { RuntimePublicationService, runtimePublicationConfigSchema } from './publication-runtime.ts'
import { textPublicationDomainSpec } from './publication-storage.ts'
import {
  dispatchTargetKey,
  groupToDmConfigSchema,
  isSupportedStandingTeamId,
  SUPPORTED_STANDING_TEAM_IDS,
  validateSeatRoutesForTeam,
  type GroupToDmBindingEntry,
  type SupportedStandingTeamId,
} from './dispatch-target.ts'
import {
  PrivateDmBindingAuthority,
  privateDmBindingDomainSpec,
  type PrivateDmBindingSource,
} from './dm-binding-authority.ts'
import {
  encodePrivateDmBindingKey,
  groupDmDomainSpec,
  GroupDmRouter,
} from './group-dm-routing.ts'
import { firstDmPairingDomainSpec, SelfServicePairingService } from './first-dm-pairing.ts'
import {
  ScheduledDispatchController,
  scheduledDispatchDomainSpec,
  scheduledDispatchesConfigSchema,
} from './scheduled-dispatch.ts'
import type {} from '@deepseek-ai/dsh-schedule'
import { releaseAfterQuiescence } from './shutdown-barrier.ts'

function messageText(message: { readonly content: readonly { readonly type: string; readonly text?: string }[] }): string {
  return message.content.flatMap(block => block.type === 'text' && block.text !== undefined ? [block.text] : []).join('\n')
}

/** Status, task choice, and recall are host text. A checklist or greeting still reaches the model. */
function hostRendered(text: string): boolean {
  return text.startsWith('route:status\n') || text.startsWith('route:recall\n') || text.startsWith('route:clarify\n')
    || text.startsWith('route:withhold\n') || text.startsWith('route:reset\n')
    || text.startsWith('route:conversation\n已绑定这个桌面。')
}

function isBenignSessionFlush(error: unknown): boolean {
  return error instanceof SessionFlushDetachedError || error instanceof SessionFlushClosedError
}

function isOnlyBenignSessionFlush(error: unknown): boolean {
  if (isBenignSessionFlush(error)) return true
  // A generic Error is not opened. Only a nonempty aggregate of benign leaves, including nested aggregates, qualifies.
  return error instanceof AggregateError && error.errors.length > 0 && error.errors.every(isOnlyBenignSessionFlush)
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    imRuntime: TenantRuntimeService
    imRuntimeHandler?: TenantRuntimeIpcHandler
    imCloudDeployment?: CloudDeploymentStore
    imCloudArtifacts?: CloudArtifactStore
    imCloudProjectPublication?: CloudProjectPublicationService
    imCloudConversations?: CloudConversationStore
    imCloudClarifications?: CloudClarificationStore
    imCloudSchedules?: CloudScheduleService
    imCloudDingTalk?: CloudDingTalkStore
    imCloudConnectors?: CloudConnectorService
    imCloudProjectWorkspace?: CloudProjectWorkspaceService
    imConnectorFeishuBaseProvider?: FeishuBaseProvider
    imConnectorFeishuBaseFetch?: HttpFetchFn
    imCloudScheduleSender?: CloudScheduleRuntimeHooks['sendOutboundMessage']
    imCloudProjectScheduleSender?: CloudScheduleRuntimeHooks['sendOutboundMessage']
    imProjectPublicationSender?: ProjectPublicationOutboundSender
    imAdminTlsAddress?: { readonly host: string; readonly port: number }
  }
}

export const name = 'im-runtime'
export const inject = ['agents', 'sessions', 'sessionPersistence', 'storage', 'tools']

/** Optional human interactions; absence leaves the Phase 2 runtime without an IM approval answerer. */
export const runtimeInteractionConfigSchema = z.object({
  approvals: approvalActionConfigSchema, questions: questionBrokerConfigSchema,
  maxTrackedCalls: z.number().int().positive(),
}).strict()
const verifiedPersonConfigSchema = z.object({
  provider: z.literal('feishu'),
  appId: z.string().min(1),
  tenantId: z.string().min(1),
  family: z.enum(identifierFamilies),
  value: z.string().min(1),
}).strict()

/** Explicit runtime identity, private directories, transport and bounded-work settings. */
export const runtimePluginConfigSchema = z.object({
  tenantId: z.string().min(1), operatorIds: z.array(z.string().min(1)).min(1),
  stateDirectory: z.string().min(1), cwd: z.string().min(1),
  workspaceId: z.string().min(1).optional(),
  shutdownTimeoutMs: z.number().int().positive().max(2147483647).default(10000),
  requestTimeoutMs: z.number().int().positive().default(DEFAULT_REQUEST_TIMEOUT_MS),
  handshakeTimeoutMs: z.number().int().positive().default(DEFAULT_HANDSHAKE_TIMEOUT_MS),
  maxFrameBytes: z.number().int().positive().default(MAX_FRAME_BYTES),
  maxActiveOperations: z.number().int().positive().default(DEFAULT_MAX_ACTIVE_OPERATIONS),
  maxBufferedBytes: z.number().int().positive().default(DEFAULT_MAX_BUFFERED_BYTES),
  maxActiveDeliveries: z.number().int().positive().default(1),
  intakeAcknowledgements: z.boolean().default(false),
  clarificationTtlMs: z.number().int().positive().max(2_147_483_647).default(86_400_000),
  maxReconciliationEvents: z.number().int().positive().default(1000),
  socketPath: z.string().min(1).optional(), useSystemdStdio: z.boolean().default(false),
  /** Keep admitted work when the ingress connection closes. Requires a process-owned socket. */
  resident: z.boolean().default(false),
  /** Adopt the single systemd `Accept=no` listening descriptor instead of binding `socketPath`. */
  systemdListenFd: z.boolean().default(false),
  /** Opt-in M1 single-daemon mode: serve co-located `im-gateway` in-process without binding an IPC socket. */
  inProcess: z.boolean().default(false),
  modelSelection: z.object({ provider: z.string().min(1), model: z.string().min(1) }).strict().optional(),
  interactions: runtimeInteractionConfigSchema.optional(),
  assistant: z.object({
    assistantId: z.string().min(1),
    chatId: z.string().min(1),
    projectCode: z.string().min(1),
    person: verifiedPersonConfigSchema,
  }).strict().optional(),
  project: z.object({
    projectCode: z.string().min(1),
    projectTitle: z.string().min(1).optional(),
    sourcePath: z.string().min(1),
    publishRoot: z.string().min(1),
    owners: z.array(verifiedPersonConfigSchema).min(1),
    readers: z.array(verifiedPersonConfigSchema).default([]),
    guidelinesFile: z.string().min(1).default('guidelines.md'),
    groupReadable: z.boolean().optional(),
    groupReadableFiles: z.array(z.string().min(1)).optional(),
  }).strict().optional(),
  team: z.object({
    teamId: z.enum(SUPPORTED_STANDING_TEAM_IDS).default('document'),
    displayName: z.string().min(1).optional(),
    aliases: z.array(z.string().min(1)).optional(),
    workspaceId: z.string().min(1),
    groupChatId: z.string().min(1),
    audienceSource: z.enum(['ingress', 'file']).optional(),
    audiencePath: z.string().min(1).optional(),
    audienceMaxAgeMs: z.number().int().positive().max(2_147_483_647).default(60_000),
    provisionWaitMs: z.number().int().positive().max(2_147_483_647).optional(),
    providerRequestLimit: z.number().int().positive().default(1),
    maxRateLimitRetries: z.number().int().nonnegative().default(2),
    rateLimitRetryDelayMs: z.number().int().nonnegative().default(100),
    leadRoute: z.object({ provider: z.string().min(1), model: z.string().min(1) }).strict(),
    seatRoutes: z.record(z.string().min(1), z.object({ provider: z.string().min(1), model: z.string().min(1) }).strict()),
    participantChats: z.array(z.object({ personKey: z.string().min(1), chatId: z.string().min(1) }).strict()).default([]),
    participantRoomTls: participantRoomTlsConfigSchema.optional(),
  }).strict().superRefine((team, ctx) => {
    const check = validateSeatRoutesForTeam(team.teamId, team.seatRoutes)
    if (!check.ok) {
      ctx.addIssue({ code: 'custom', path: ['seatRoutes'], message: check.reason })
    }
  }).optional(),
  /** Opt-in Stage 3 widened text publication policy; omitted keeps Stage 1/2 defaults unchanged. */
  publication: runtimePublicationConfigSchema.optional(),
  /** Opt-in M3 versioned linear Qinghe checklist Flow; omitted keeps plain private task execution. */
  checklistFlow: checklistFlowConfigSchema.optional(),
  /** Opt-in M4 group-to-requester private DM routing with typed DispatchTarget; omitted keeps existing group defaults. */
  groupToDm: groupToDmConfigSchema.optional(),
  /** Opt-in M4 recurring schedule dispatches bound to typed DispatchTarget; omitted keeps existing schedule defaults. */
  scheduledDispatches: scheduledDispatchesConfigSchema.optional(),
  /** Opt-in separate tenant admin TLS 1.3 listener for cloud publishing, staged revisions, and guided group binding. */
  adminTls: residentAdminTlsConfigSchema.extend({
    sharedChat: sharedChatLimitsSchema.prefault({}),
    bootstrapSecret: z.string().min(16).optional(),
    bootstrapExpiresAt: z.iso.datetime().optional(),
    authorizedProjects: z.array(z.string().min(1)).optional(),
    availableModelRoutes: z.array(cloudModelRouteSchema).optional(),
    provisionedModelCredentialRefs: z.array(z.string().min(1)).optional(),
    installedSkills: z.array(cloudSkillRequirementSchema).optional(),
    ingressRouteSocketPath: z.string().min(1).optional(),
    /** Canonical protected root containing per-tenant route IPC directories (e.g. `/run/dsh-im-routes`). */
    ingressRouteSocketRoot: z.string().min(1).optional(),
    /** Trusted ingress UID owning the per-tenant route IPC directory and socket. */
    ingressRouteTrustedUid: z.number().int().nonnegative().optional(),
    /** Expected tenant GID granted group access (`0660`) to the route IPC socket. */
    ingressRouteTrustedGid: z.number().int().nonnegative().optional(),
    /** Host-owned per-tenant administrator register JSON path (read-only for tenant runtime). */
    adminRegisterPath: z.string().min(1).optional(),
    /** Enforce non-group/world-writable POSIX permissions on `adminRegisterPath`. */
    enforceRegisterPermissions: z.boolean().default(false),
    /** Display name of the organization when no host register has been read yet. */
    organizationName: z.string().min(1).optional(),
    /** Permissioned local Unix socket for host SSH challenge verification and IT revocation fencing. */
    adminControlSocketPath: z.string().min(1).optional(),
    /** POSIX mode (`0o600` or `0o660`) for `adminControlSocketPath`. */
    adminControlSocketMode: z.union([z.literal(0o600), z.literal(0o660)]).default(0o660),
    /** Validated lifetime in milliseconds for short-lived SSH-verified HTTPS administration sessions. */
    adminSessionTtlMs: z.number().int().min(MIN_ADMIN_SESSION_TTL_MS).max(MAX_ADMIN_SESSION_TTL_MS).default(DEFAULT_ADMIN_SESSION_TTL_MS),
    /** Validated lifetime in milliseconds for single-use SSH challenges. */
    sshChallengeTtlMs: z.number().int().min(5_000).max(15 * 60_000).default(DEFAULT_SSH_CHALLENGE_TTL_MS),
    /** Validated bounded retry backoff schedule in milliseconds for pending request notifications. */
    notificationRetryDelaysMs: z.array(z.number().int().min(0).max(3_600_000)).max(16).default([...DEFAULT_NOTIFICATION_RETRY_DELAYS_MS]),
    /** Polling interval in milliseconds for resuming pending/retrying publication notifications. */
    notificationPollIntervalMs: z.number().int().min(100).max(60_000).default(2_000),
    /** Optional path to a non-secret JSON file recording the last authenticated web search probe. */
    webSearchProbeStatusPath: z.string().min(1).optional(),
    /** Optional explicit allowlist of model routes qualified to receive verified image attachments. */
    qualifiedImageModelRoutes: z.array(cloudModelRouteSchema).optional(),
    /** Optional validated byte, count, and timeout limits for Phase B inbound attachment parsing. */
    attachmentLimits: inboundAttachmentLimitsSchema.optional(),
    /** Optional approval lifetime in milliseconds for distinct Phase B project-owner publications. */
    projectPublicationTtlMs: z.number().int().positive().max(86_400_000).optional(),
    /** Optional P1 Linux Project Hub limits and confined headless `octopus-kb` worker settings. */
    projectWorkspace: z.object({
      limits: cloudProjectWorkspaceLimitsSchema.optional(),
      kbWorker: projectKbWorkerConfigSchema.optional(),
      /** Enable P2 project-owned 24x7 schedule dispatch on Linux (also governable live by SSH host admin ceilings). */
      projectSchedulerEnabled: z.boolean().default(true),
    }).strict().optional(),
  }).strict().superRefine((admin, ctx) => {
    const policyFields = [
      admin.ingressRouteSocketRoot,
      admin.ingressRouteTrustedUid,
      admin.ingressRouteTrustedGid,
    ]
    const configuredCount = policyFields.filter(value => value !== undefined).length
    if (configuredCount > 0 && configuredCount < policyFields.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['ingressRouteSocketRoot'],
        message: 'ingressRouteSocketRoot, ingressRouteTrustedUid, and ingressRouteTrustedGid must be configured together',
      })
    }
    if (configuredCount > 0 && admin.ingressRouteSocketPath === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['ingressRouteSocketPath'],
        message: 'Route IPC socket policy fields require ingressRouteSocketPath',
      })
    }
  }).optional(),
}).strict().refine(config => !config.team || (config.assistant !== undefined && config.project !== undefined),
  'Team roster requires an assistant and a project')
  .refine(config => !config.checklistFlow?.enabled || (config.assistant !== undefined && config.project !== undefined),
    'Checklist flow requires assistant and project configuration')
  .refine(config => !config.groupToDm?.enabled || (config.assistant !== undefined && config.project !== undefined),
    'Group-to-DM routing requires assistant and project configuration')
  .refine(config => !config.groupToDm?.enabled || config.groupToDm.target.kind !== 'agent'
    || config.assistant?.assistantId === config.groupToDm.target.assistantId,
  'Group-to-DM agent target assistantId must match configured assistant')
  .refine(config => !config.groupToDm?.enabled || config.groupToDm.target.kind !== 'standing_team'
    || (config.team !== undefined
      && isSupportedStandingTeamId(config.groupToDm.target.teamId)
      && config.team.teamId === config.groupToDm.target.teamId
      && config.team.workspaceId === config.groupToDm.target.workspaceId
      && config.team.groupChatId === config.groupToDm.groupChatId),
  `Group-to-DM standing_team target requires a supported teamId (${SUPPORTED_STANDING_TEAM_IDS.join(', ')}) matching configured team.teamId, workspaceId, and groupChatId`)
  .refine(config => !config.groupToDm?.enabled || config.groupToDm.target.kind !== 'flow'
    || (config.checklistFlow?.enabled === true
      && config.groupToDm.target.workflowId === QINGHE_CHECKLIST_WORKFLOW_ID
      && config.groupToDm.target.workflowVersion === QINGHE_CHECKLIST_WORKFLOW_VERSION),
  'Group-to-DM flow target requires enabled checklistFlow with matching workflowId and workflowVersion')
  .refine(config => !config.scheduledDispatches?.enabled || (config.assistant !== undefined && config.project !== undefined),
    'Scheduled dispatches require assistant and project configuration')
  .refine(config => !config.scheduledDispatches?.enabled || config.scheduledDispatches.rules.every((rule) => {
    if (rule.target.kind === 'agent') return config.assistant?.assistantId === rule.target.assistantId
    if (rule.target.kind === 'standing_team') {
      return config.team !== undefined
        && isSupportedStandingTeamId(rule.target.teamId)
        && config.team.teamId === rule.target.teamId
        && config.team.workspaceId === rule.target.workspaceId
    }
    return config.checklistFlow?.enabled === true
      && rule.target.workflowId === QINGHE_CHECKLIST_WORKFLOW_ID
      && rule.target.workflowVersion === QINGHE_CHECKLIST_WORKFLOW_VERSION
  }), `Scheduled dispatch targets must match configured assistant, enabled checklistFlow, or configured standing team (${SUPPORTED_STANDING_TEAM_IDS.join(', ')})`)
  .refine(config => !config.scheduledDispatches?.enabled || config.scheduledDispatches.rules.every(rule => (
    rule.dmChatId !== config.team?.groupChatId && rule.dmChatId !== config.groupToDm?.groupChatId
  )), 'Scheduled dispatch dmChatId must not equal a configured group chat ID')
  .refine(config => !config.scheduledDispatches?.enabled || config.scheduledDispatches.rules.every(rule => (
    rule.operatorId === undefined || config.operatorIds.includes(rule.operatorId)
  )), 'Scheduled dispatch operatorId must appear in runtime operatorIds')
  .refine(config => !config.publication || (config.assistant !== undefined && config.project !== undefined && config.team !== undefined),
    'Stage 3 publication requires assistant, project, and team configuration')
  .refine(config => !config.team || config.team.audienceSource !== 'file' || config.team.audiencePath !== undefined,
    'File audience source requires audiencePath')
  .refine(config => !config.team || config.team.provisionWaitMs === undefined || config.team.provisionWaitMs < config.requestTimeoutMs,
    'Team provisionWaitMs must be less than requestTimeoutMs')
  .refine(
    config => Number(config.useSystemdStdio) + Number(Boolean(config.socketPath))
      + Number(config.systemdListenFd) + Number(config.inProcess) === 1,
    'Runtime requires exactly one transport: useSystemdStdio, socketPath, systemdListenFd, or inProcess',
  )
  .refine(config => !(config.resident && config.useSystemdStdio), 'Resident runtime cannot use connection-scoped stdio')
  .refine(config => !(config.resident && config.inProcess), 'Resident runtime cannot use in-process transport')
  .refine(config => !config.systemdListenFd || config.resident, 'systemd listening socket requires a resident runtime')
  .refine(config => (config.assistant === undefined) === (config.project === undefined),
    'Private assistant route and project share are configured together')
  .refine(config => config.assistant === undefined || config.project === undefined
    || config.assistant.projectCode === config.project.projectCode,
  'Private assistant project must match the project share')
  .transform(config => ({ ...config, workspaceId: config.workspaceId ?? config.cwd }))
/** Runtime settings before validated default resolution. */
export type RuntimePluginRawConfig = z.input<typeof runtimePluginConfigSchema>
/** Resolved runtime deployment settings. */
export type RuntimePluginConfig = z.output<typeof runtimePluginConfigSchema>

/**
 * Mount the tenant runtime and register cleanup before opening any durable domain.
 * @param ctx - Context owning Agents, Sessions and persistence; stdio requires the actual dsh launcher services.
 * @param rawConfig - Administrator configuration; incoming messages cannot replace these values.
 */
export async function apply(ctx: Context, rawConfig: RuntimePluginRawConfig): Promise<void> {
  const config = runtimePluginConfigSchema.parse(rawConfig)
  if (!ctx.get('sessionPersistence')) throw new Error('IM runtime requires the Session persistence service')
  const appExit = ctx.get('appExit')
  const appReady = ctx.get('appReady')
  if (config.useSystemdStdio && (!appExit || !appReady)) {
    throw new Error('IM stdio runtime requires launcher appExit and appReady services')
  }
  if (config.interactions && (!ctx.get('approval') || !ctx.get('userQuestions') || !ctx.get('tools'))) {
    throw new Error('IM interactions require approval, userQuestions and tools services')
  }
  if (config.checklistFlow?.enabled && config.checklistFlow.executor === 'workflow-engine' && !ctx.get('workflowEngine')) {
    throw new Error("IM runtime checklistFlow executor 'workflow-engine' requires WorkflowEngine, but ctx.workflowEngine is unavailable")
  }
  const scheduleService = config.scheduledDispatches?.enabled
    ? ctx.get('schedule')
    : undefined
  if (config.scheduledDispatches?.enabled && !scheduleService) {
    throw new Error('IM runtime scheduledDispatches requires @deepseek-ai/dsh-schedule, but ctx.schedule is unavailable')
  }
  const lease = await ImWriterLease.acquire(config.stateDirectory)
  let session: TenantIpcSession | undefined
  let server: TenantIpcServer | undefined
  let roomTlsServer: ParticipantRoomTlsServer | undefined
  let adminTlsServer: ResidentAdminTlsServer | undefined
  let adminControlServer: AdminControlIpcServer | undefined
  let notificationWorkerAbort: AbortController | undefined
  let notificationWorkerPromise: Promise<void> | undefined
  let runtime: TenantRuntimeService | undefined
  let scheduledController: ScheduledDispatchController | undefined
  let cloudScheduleService: CloudScheduleService | undefined
  let projectWorkspace: CloudProjectWorkspaceService | undefined
  let provider: TenantAgentSessionProvider | undefined
  let approvals: TenantApprovalBroker | undefined
  let questions: TenantQuestionBroker | undefined
  let sqlite: SqliteStorageBackend | undefined
  let unregisterBackend: (() => void) | undefined
  let closing: Promise<void> | undefined
  const cleanup = (): Promise<void> => {
    if (closing) return closing
    closing = releaseAfterQuiescence(async () => {
      const drains: Promise<unknown>[] = []
      scheduledController?.detachOutboundSink()
      if (cloudScheduleService) drains.push(cloudScheduleService.close())
      if (projectWorkspace) drains.push(projectWorkspace.close())
      if (approvals) drains.push(approvals.close())
      if (questions) drains.push(questions.close())
      if (roomTlsServer) drains.push(roomTlsServer.close())
      if (adminTlsServer) drains.push(adminTlsServer.close())
      if (adminControlServer) drains.push(adminControlServer.close())
      if (notificationWorkerAbort) notificationWorkerAbort.abort()
      if (notificationWorkerPromise) drains.push(notificationWorkerPromise)
      if (session) drains.push(session.close())
      if (server) drains.push(server.close())
      let disconnectError: unknown
      const [drainResults] = await Promise.all([
        Promise.allSettled(drains),
        runtime === undefined ? Promise.resolve() : runtime.handleClientDisconnected().catch((error: unknown) => {
          disconnectError = error
        }),
      ])
      const drainRejections: unknown[] = []
      for (const result of drainResults) if (result.status === 'rejected') drainRejections.push(result.reason)
      let disposeError: unknown
      if (provider) {
        try { await provider.dispose() } catch (error) { disposeError = error }
      }
      const flushFailed = disconnectError !== undefined && !isOnlyBenignSessionFlush(disconnectError)
      // A resident server close awaits this same settlement. That rejection is not a separate transport failure.
      const errors = drainRejections.filter(reason => reason !== disconnectError)
      let settleError: unknown
      // A rejected dispose or a failed flush leaves the readable log unproven.
      if (runtime && disposeError === undefined && !flushFailed && errors.length === 0) {
        try { await runtime.settleProvenClosedReceipts() } catch (error) { settleError = error }
      }
      if (disposeError !== undefined) errors.push(disposeError)
      if (settleError !== undefined) errors.push(settleError)
      if (disconnectError !== undefined) {
        const recovered = disposeError === undefined && settleError === undefined && errors.length === 0
          && isOnlyBenignSessionFlush(disconnectError) && runtime !== undefined && !runtime.hasOpenReceipt()
        if (recovered) ctx.logger.error('IM runtime shutdown settled after a detached session flush', disconnectError)
        else errors.push(disconnectError)
      }
      if (errors.length === 0) return
      // Checkpoint the receipt write. The writer lease stays held while cleanup failed.
      try { await sqlite?.close() } catch (error) { errors.push(error) }
      sqlite = undefined
      if (errors.length === 1) {
        const primary = errors[0]
        throw primary instanceof Error ? primary : new Error('IM tenant did not become quiescent', { cause: primary })
      }
      throw new AggregateError(errors, 'IM tenant did not become quiescent')
    }, async () => {
      const errors: unknown[] = []
      try { await sqlite?.close() } catch (error) { errors.push(error) }
      if (errors.length === 0) {
        try { unregisterBackend?.() } catch (error) { errors.push(error) }
      }
      if (errors.length === 0) {
        try { await lease.release() } catch (error) { errors.push(error) }
      }
      if (errors.length === 1) {
        const primary = errors[0]
        throw primary instanceof Error ? primary : new Error('IM runtime storage cleanup failed', { cause: primary })
      }
      if (errors.length > 1) throw new AggregateError(errors, 'IM runtime storage cleanup failed')
    }, config.shutdownTimeoutMs, 'IM runtime shutdown deadline exceeded', (error) => {
      ctx.logger.error('IM runtime shutdown continued after the deadline', error)
      emitFatalDiagnostic('im-runtime', 'IM runtime shutdown continued after the deadline', error)
    })
    return closing
  }
  ctx.effect(() => cleanup, 'IM tenant ownership')

  try {
    const sqlitePath = join(config.stateDirectory, 'tenant-runtime.sqlite')
    if (config.adminTls !== undefined) {
      await ensureCloudDeploymentStoreUpgraded({
        sqlitePath,
        backupParentDir: join(config.stateDirectory, 'backups'),
        expectedTenantId: config.tenantId,
      })
    }
    sqlite = new SqliteStorageBackend({ path: sqlitePath, journalMode: 'wal' })
    const backendKey = `sqlite:im-tenant:${config.tenantId}`
    unregisterBackend = ctx.storage.backend.register(backendKey, sqlite)
    const facility = new DomainFacility(ctx, { backend: backendKey, routes: {} })
    const receipts = new TenantReceiptStorage(await facility.open(tenantReceiptDomainSpec))
    const limitAgentTools = (agent: Parameters<NonNullable<Parameters<typeof createTenantAgentSessionProvider>[2]['limitAssistantTools']>>[0]): void => {
      const tools = agent.ctx.get('tools')
      const pinned = runtime?.resolvePinnedSession(agent.session.id, agent.session.header.parentSession)
      if (pinned !== undefined) {
        if (tools === undefined) throw new TaskAdmissionError('insufficient-identity', 'Tool registry is not available')
        applyPinnedToolRestrictions(ctx.tools, tools, pinned)
        return
      }
      if (!config.assistant) return
      const allowed = assistantCatalog(ctx)?.getEffectiveCapabilities?.(agent.session.id).allowedTools
      if (tools === undefined) {
        if (allowed !== undefined) throw new TaskAdmissionError('insufficient-identity', 'Tool registry is not available')
        return
      }
      const teamRole = teamExecution?.resolveSessionRole(agent.session.id, agent.session.header.parentSession)?.role
      const globalCeiling: readonly string[] = teamRole === 'team-seat'
        ? ['read', 'write', 'edit']
        : PRIVATE_PILOT_TOOLS
      if (allowed === undefined) {
        if (teamRole !== undefined) tools.restrict({ allow: [...globalCeiling] })
        return
      }
      const intersected = [...allowed].filter(name => globalCeiling.includes(name))
      // Global tools are restricted via tools.restrict(); scoped Team tools are gated by tools.guard() and tools/pre-execute.
      tools.restrict({ allow: intersected })
    }
    provider = await createTenantAgentSessionProvider(ctx, facility, { cwd: config.cwd,
      maxReconciliationEvents: config.maxReconciliationEvents,
      ...(config.modelSelection ? { modelSelection: config.modelSelection } : {}),
      ...(config.assistant ? {
        ensureAssistant: async () => {
          const catalog = assistantCatalog(ctx)
          const profile = catalog ? await catalog.getProfile(config.assistant?.assistantId ?? '') : undefined
          if (!catalog || !profile || profile.deletedAt !== undefined || profile.archivedAt !== undefined) {
            throw new TaskAdmissionError('insufficient-identity', 'Assistant profile is not registered')
          }
        },
        bindAssistant: async (sessionId, cwd) => {
          const catalog = assistantCatalog(ctx)
          const profileId = config.assistant?.assistantId
          if (!catalog || !profileId) throw new TaskAdmissionError('insufficient-identity', 'Assistant profile is not registered')
          const existing = await catalog.getConversationBySession(sessionId)
          if (existing) return
          await catalog.createConversation(profileId, sessionId, { cwd })
        },
        limitAssistantTools: limitAgentTools,
      } : config.adminTls ? {
        limitAssistantTools: limitAgentTools,
      } : {}),
    })
    const expectedDmNamespace = config.assistant
      ? {
        provider: 'feishu' as const,
        appId: config.assistant.person.appId,
        tenantId: config.assistant.person.tenantId,
      }
      : undefined
    const groupDmEnabled = Boolean(config.groupToDm?.enabled && config.assistant && config.project && expectedDmNamespace)
    const scheduledEnabled = Boolean(config.scheduledDispatches?.enabled && config.assistant && config.project && expectedDmNamespace)
    const scheduledFallbackBinding: GroupToDmBindingEntry | undefined = config.assistant
      ? { person: config.assistant.person, dmChatId: config.assistant.chatId }
      : undefined
    let dmBindingAuthority: PrivateDmBindingAuthority | undefined
    let groupDmRouter: GroupDmRouter | undefined
    let scheduledDomain: Domain<typeof scheduledDispatchDomainSpec> | undefined
    let isObservedDmGroupChat: ((chatId: string) => boolean) | undefined

    if ((groupDmEnabled || scheduledEnabled) && expectedDmNamespace) {
      const dmBindingDomain = await facility.open(privateDmBindingDomainSpec)
      const groupDmDomain = await facility.open(groupDmDomainSpec)
      const legacyScheduledDomain = await facility.open(scheduledDispatchDomainSpec)
      if (scheduledEnabled) {
        scheduledDomain = legacyScheduledDomain
      }
      const observedGroups = groupDmDomain.table('observed_groups')
      isObservedDmGroupChat = (chatId: string): boolean => (
        chatId === config.team?.groupChatId
        || chatId === config.groupToDm?.groupChatId
        || observedGroups.get(chatId) !== undefined
      )
      dmBindingAuthority = new PrivateDmBindingAuthority(
        dmBindingDomain.table('bindings'),
        expectedDmNamespace,
        isObservedDmGroupChat,
      )
      await dmBindingAuthority.importLegacyBindings([
        groupDmDomain.table('bindings'),
        legacyScheduledDomain.table('dm_bindings'),
      ])
      if (!scheduledEnabled) {
        await legacyScheduledDomain.close()
      }

      const bindingSources: PrivateDmBindingSource[] = []
      if (groupDmEnabled && config.groupToDm) {
        bindingSources.push({
          sourceLabel: 'Group-to-DM',
          entries: config.groupToDm.privateBindings,
          defaultTargets: [dispatchTargetKey(config.groupToDm.target)],
        })
      }
      if (scheduledEnabled && config.scheduledDispatches) {
        const scheduledTargets = [...new Set(config.scheduledDispatches.rules.map(rule => dispatchTargetKey(rule.target)))]
        const activeGroupBindings = groupDmEnabled && config.groupToDm ? config.groupToDm.privateBindings : []
        const scheduledEntries: GroupToDmBindingEntry[] = [
          ...config.scheduledDispatches.privateBindings,
          ...(scheduledFallbackBinding !== undefined
            && !config.scheduledDispatches.privateBindings.some(entry => encodePrivateDmBindingKey(entry.person)
              === encodePrivateDmBindingKey(scheduledFallbackBinding.person))
            && (() => {
              const groupEntry = activeGroupBindings.find(entry => encodePrivateDmBindingKey(entry.person)
                === encodePrivateDmBindingKey(scheduledFallbackBinding.person))
              return groupEntry === undefined
                || ((groupEntry.revokedAt === undefined || groupEntry.revokedAt === null)
                  && groupEntry.dmChatId === scheduledFallbackBinding.dmChatId)
            })()
            ? [scheduledFallbackBinding]
            : []),
        ]
        bindingSources.push({
          sourceLabel: 'Scheduled dispatches',
          entries: scheduledEntries,
          defaultTargets: scheduledTargets,
        })
      }
      await dmBindingAuthority.reconcileBindingSources(bindingSources)

      if (groupDmEnabled && config.groupToDm) {
        groupDmRouter = await GroupDmRouter.open(
          groupDmDomain,
          config.groupToDm,
          expectedDmNamespace,
          undefined,
          { bindingAuthority: dmBindingAuthority, skipBindingReconciliation: true },
        )
      }
    }
    const resolvedDmBindingAuthority = dmBindingAuthority
    const tasks = config.assistant && config.project
      ? await TaskAuthority.open(
        await facility.open(taskDomainSpec),
        config.assistant,
        config.project,
        config.publication || config.adminTls ? (config.team?.participantChats ?? []) : [],
        {
          reconcileConfiguredGrants: Boolean(config.publication),
          ...(resolvedDmBindingAuthority !== undefined
            ? {
              resolveDynamicDmChat: person => resolvedDmBindingAuthority.activeDmChatFor(person),
            }
            : {}),
        },
      )
      : undefined
    const audienceMode: 'ingress' | 'file' = config.team?.audienceSource ?? (config.team?.audiencePath !== undefined ? 'file' : 'ingress')
    const teamExecution = tasks && config.team && config.assistant && config.project
      ? new TeamExecution(await facility.open(teamDomainSpec), {
        projectCode: config.project.projectCode,
        ...(config.project.projectTitle !== undefined ? { projectTitle: config.project.projectTitle } : {}),
        sourcePath: config.project.sourcePath,
        publishRoot: config.project.publishRoot, owners: config.project.owners, readers: config.project.readers,
        guidelinesFile: config.project.guidelinesFile,
        ...(config.project.groupReadable !== undefined
          ? { groupReadable: config.project.groupReadable }
          : audienceMode === 'ingress' ? { groupReadable: false } : {}),
        ...(config.project.groupReadableFiles !== undefined ? { groupReadableFiles: config.project.groupReadableFiles } : {}),
      }, teamRoster(config.team, personKey(config.assistant.person), config.assistant.chatId, audienceMode),
      () => audienceMode === 'file' && config.team?.audiencePath !== undefined
        ? readAudienceFile(config.team.audiencePath)
        : Promise.resolve(undefined),
      () => tasks.grantKeys(), () => tasks.currentSnapshot(),
      config.team.audienceMaxAgeMs, Date.now,
      leadSessionId => readLiveTeamRoom(ctx, leadSessionId))
      : undefined
    if (config.team && !teamExecution) throw new Error('Team roster requires an assistant and a project')
    if (teamExecution) {
      const boundTeams = teamExecution
      reservedProvisioner(ctx)
      ctx.provide('imParticipantRoom', openParticipantRoom(boundTeams))
      if (config.team?.participantRoomTls) {
        roomTlsServer = new ParticipantRoomTlsServer(config.team.participantRoomTls, boundTeams)
        await roomTlsServer.listen()
      }
    }
    if (teamExecution !== undefined || config.adminTls !== undefined) {
      const boundTeams = teamExecution
      ctx.effect(() => ctx.on('agent-teams/scoped-tools-policy', (agent) => {
        const pinned = runtime?.resolvePinnedSession(agent.session.id, agent.session.header.parentSession)
        if (pinned !== undefined) {
          if (pinned.role === 'team-lead' || pinned.role === 'team-seat') {
            return { enabled: true, allowedTools: pinned.allowedTools }
          }
          return { enabled: false }
        }
        const resolved = boundTeams?.resolveSessionRole(agent.session.id, agent.session.header.parentSession)
        if (resolved !== undefined) {
          return {
            enabled: true,
            allowedTools: new Set<string>(resolved.role === 'team-seat' ? TEAM_SEAT_PILOT_TOOLS : TEAM_LEAD_PILOT_TOOLS),
          }
        }
        return { enabled: false }
      }), 'IM scoped team tool policy gate')
      ctx.effect(() => ctx.on('agent/created', ({ agent }) => {
        const tools = agent.ctx.get('tools')
        if (!tools) return
        const pinned = runtime?.resolvePinnedSession(agent.session.id, agent.session.header.parentSession)
        if (pinned !== undefined) {
          applyPinnedToolRestrictions(ctx.tools, tools, pinned)
          return
        }
        const resolved = boundTeams?.resolveSessionRole(agent.session.id, agent.session.header.parentSession)
        if (!resolved) return
        const globalAllowed: readonly string[] = resolved.role === 'team-seat'
          ? ['read', 'write', 'edit']
          : PRIVATE_PILOT_TOOLS
        const roleAllowed = new Set<string>(resolved.role === 'team-seat' ? TEAM_SEAT_PILOT_TOOLS : TEAM_LEAD_PILOT_TOOLS)
        tools.restrict({ allow: [...globalAllowed] })
        tools.guard(call => (roleAllowed.has(call.name) ? undefined : `Tool ${call.name} is outside the Stage 2 team ceiling`))
      }), 'IM team and published revision tool ceiling')
    }
    let flowStore: AgentFlowStore | undefined
    let liveDeploymentStore: CloudDeploymentStore | undefined
    let liveArtifactStore: CloudArtifactStore | undefined
    let liveDingTalkStore: CloudDingTalkStore | undefined
    let liveConnectorService: CloudConnectorService | undefined
    if (tasks !== undefined || config.adminTls !== undefined) {
      const authority = tasks
      const boundTeams = teamExecution
      ctx.effect(() => ctx.on('agent/pre-step', (payload, next) => {
        const preStepCheck = runtime?.checkScheduledRunPreStep(
          payload.agent.session.id,
          payload.agent.session.header.parentSession,
        )
        if (preStepCheck && !preStepCheck.allowed) {
          return Promise.resolve({ kind: 'reject' as const })
        }
        return next()
      }), 'IM scheduled run step and token ceiling gate')
      ctx.effect(() => ctx.on('agent/assistant-stream', ({ agent, frame }) => {
        runtime?.recordScheduledRunStreamFrame(
          agent.session.id,
          agent.session.header.parentSession,
          frame,
        )
      }), 'IM scheduled run live token usage monitor')
      ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => {
        const sessionId = exec.agent?.session.id
        const parentId = exec.agent?.session.header.parentSession
        const budgetCheck = runtime?.checkScheduledRunPreTool(sessionId, parentId)
        if (budgetCheck && !budgetCheck.allowed) {
          return { kind: 'deny', reason: budgetCheck.reason }
        }
        const pinned = sessionId === undefined ? undefined : runtime?.resolvePinnedSession(sessionId, parentId)
        if (pinned !== undefined) {
          if (authority !== undefined && pinned.projectCode === authority.route.projectCode) {
            if (
              authority.grantKeys().length === 0
              || (pinned.person !== undefined && authority.hasRevokedReader(pinned.projectCode, pinned.person))
            ) {
              return { kind: 'deny', reason: 'Project grant was revoked' }
            }
          }
          if (liveDeploymentStore !== undefined) {
            if (pinned.executionOrigin === 'project_assignment') {
              const projAccess = runtime?.verifyLivePinnedTaskAccess(pinned)
              if (!projAccess || !projAccess.allowed) {
                return { kind: 'deny', reason: projAccess?.reason ?? 'Project assignment authorization denied' }
              }
            } else if (pinned.identity.provider === 'dingtalk' && liveDingTalkStore?.getRouteConfig() !== null && liveDingTalkStore !== undefined) {
              const dtAccess = runtime?.verifyLivePinnedTaskAccess(pinned)
              if (dtAccess && !dtAccess.allowed) {
                return { kind: 'deny', reason: dtAccess.reason }
              }
            } else {
              const hasStaticGrant = authority !== undefined
                && pinned.projectCode === authority.route.projectCode
                && pinned.person !== undefined
                && authority.roleInProject(pinned.person) !== 'absent'
              const liveAuth = liveDeploymentStore.evaluateLivePublishedParticipantAuthorization({
                revisionId: pinned.revisionId,
                projectCode: pinned.projectCode,
                audienceScope: pinned.audienceScope,
                audience: pinned.audience,
                publishedAllowlist: [...pinned.readers, ...pinned.approvers],
                boundGroupChatId: pinned.boundGroupChatId,
                boundRouteId: pinned.boundRouteId,
                identity: pinned.identity,
                hasStaticTaskAuthorityGrant: hasStaticGrant,
              })
              if (!liveAuth.allowed) {
                return { kind: 'deny', reason: liveAuth.reason }
              }
            }
          }
          if (!pinned.allowedTools.has(exec.name)) {
            return { kind: 'deny', reason: `Tool '${exec.name}' is not allowed by pinned revision '${pinned.revisionId}'` }
          }
          const activePublishedFlow = sessionId === undefined
            ? undefined
            : (flowStore?.findBySessionId(sessionId)
              ?? (parentId === undefined ? undefined : flowStore?.findBySessionId(parentId)))
          if (activePublishedFlow && exec.agent) {
            const effectiveCwd = ctx.get('workingDirectory')?.get(exec.agent.session) ?? exec.agent.session.header.cwd
            if (!effectiveCwd) return { kind: 'deny', reason: 'Effective tool working directory is unavailable for Flow session' }
            if (exec.name !== 'read' && exec.name !== 'write' && exec.name !== 'edit') {
              return { kind: 'deny', reason: `Flow run '${activePublishedFlow.runId}' denies tool '${exec.name}'` }
            }
            const rawArgs = typeof exec.arguments === 'object' && exec.arguments !== null
              ? exec.arguments as Record<string, unknown>
              : {}
            const requested: string[] = []
            for (const key of ['file_path', 'path', 'target_file'] as const) {
              if (typeof rawArgs[key] === 'string') requested.push(rawArgs[key])
            }
            for (const key of ['paths', 'files'] as const) {
              const list = rawArgs[key]
              if (Array.isArray(list)) for (const item of list) if (typeof item === 'string') requested.push(item)
            }
            if (requested.length === 0) return { kind: 'deny', reason: 'Flow file tool requires an explicit path' }
            const mode = exec.name === 'read' ? 'read' : 'write'
            try {
              for (const target of requested) {
                await confineFlowPath(
                  {
                    snapshotPath: activePublishedFlow.snapshotPath,
                    runOutDir: activePublishedFlow.runOutDir,
                    cwd: effectiveCwd,
                    protectReservedArtifacts: true,
                  },
                  target,
                  mode,
                )
              }
            } catch (error) {
              if (error instanceof FlowPathDeniedError) return { kind: 'deny', reason: error.message }
              throw error
            }
            return next()
          }
          if (exec.name === 'web_search' || exec.name === 'web_fetch') {
            const capability: OptionalWebCapability = exec.name
            if (pinned.role !== 'private') {
              return { kind: 'deny', reason: `Tool '${exec.name}' is not permitted on standing team revisions` }
            }
            if (liveDeploymentStore !== undefined) {
              const rev = liveDeploymentStore.getRevision(pinned.revisionId)
              const leadSeat = rev?.manifest?.seats.find(s => s.role === 'lead') ?? rev?.manifest?.seats[0]
              const webReadiness = await liveDeploymentStore.resolveWebReadiness()
              if (!rev?.manifest || !leadSeat) {
                return { kind: 'deny', reason: `Pinned revision '${pinned.revisionId}' is no longer available` }
              }
              const liveEffective = resolveEffectiveSeatCapabilities({
                manifestVersion: rev.manifest.manifestVersion,
                sourceKind: rev.manifest.sourceKind,
                seat: leadSeat,
                role: 'private',
                audience: pinned.audience,
                ...(webReadiness !== undefined ? { availableOptionalTools: availableOptionalWebToolsFromReadiness(webReadiness) } : {}),
                disabledCapabilities: liveDeploymentStore.listDisabledCapabilities(pinned.employeeId),
                revisionApprovedAtSeq: rev.approvedAtSeq ?? null,
                ...(webReadiness !== undefined ? { groupWebGrantsSupported: webReadiness.groupWebGrantsSupported } : {}),
              })
              if (!liveEffective.effectiveWebCapabilities.includes(capability)) {
                const masked = liveEffective.maskedWebCapabilities.includes(capability)
                await liveDeploymentStore.recordWebDispatchOutcome({
                  deliveryKey: pinned.deliveryKey,
                  taskId: pinned.taskId,
                  revisionId: pinned.revisionId,
                  generation: pinned.generation,
                  employeeId: pinned.employeeId,
                  actor: pinned.actorId,
                  audience: pinned.audience,
                  capability,
                  outcome: 'denied',
                  reasonCode: masked
                    ? 'CAPABILITY_DISABLED'
                    : 'CAPABILITY_NOT_GRANTED',
                  destination: pinned.destination,
                })
                if (masked) {
                  const contributedCheck = await liveDeploymentStore.recheckContributedWebCapabilitiesForDelivery({
                    deliveryKey: pinned.deliveryKey,
                    revisionId: pinned.revisionId,
                    employeeId: pinned.employeeId,
                    audience: pinned.audience,
                  })
                  if (!contributedCheck.allowed && pinned.webPermit !== undefined) {
                    pinned.webPermit.revokedDuringExecution = true
                  }
                }
                return {
                  kind: 'deny',
                  reason: `Tool '${exec.name}' is no longer authorized for employee '${pinned.employeeId}' (${pinned.audience})`,
                }
              }
            }
            const rawArgs = typeof exec.arguments === 'object' && exec.arguments !== null
              ? exec.arguments as Record<string, unknown>
              : {}
            if (capability === 'web_search') {
              const queries = rawArgs.queries
              if (!Array.isArray(queries) || queries.length !== 1 || typeof queries[0] !== 'string') {
                await liveDeploymentStore?.recordWebDispatchOutcome({
                  deliveryKey: pinned.deliveryKey,
                  taskId: pinned.taskId,
                  revisionId: pinned.revisionId,
                  generation: pinned.generation,
                  employeeId: pinned.employeeId,
                  actor: pinned.actorId,
                  audience: pinned.audience,
                  capability,
                  outcome: 'denied',
                  reasonCode: 'MULTI_QUERY_FORBIDDEN',
                  destination: pinned.destination,
                })
                return { kind: 'deny', reason: 'web_search requires exactly one literal query matching the explicit user command' }
              }
              const permitCheck = verifyWebDispatchAgainstPermit(
                pinned.webPermit,
                'web_search',
                queries[0],
                false,
              )
              if (!permitCheck.allowed) {
                await liveDeploymentStore?.recordWebDispatchOutcome({
                  deliveryKey: pinned.deliveryKey,
                  taskId: pinned.taskId,
                  revisionId: pinned.revisionId,
                  generation: pinned.generation,
                  employeeId: pinned.employeeId,
                  actor: pinned.actorId,
                  audience: pinned.audience,
                  capability,
                  outcome: 'denied',
                  reasonCode: permitCheck.code,
                  destination: pinned.destination,
                })
                return { kind: 'deny', reason: permitCheck.reason }
              }
            } else {
              const rawUrl = rawArgs.url
              if (typeof rawUrl !== 'string') {
                await liveDeploymentStore?.recordWebDispatchOutcome({
                  deliveryKey: pinned.deliveryKey,
                  taskId: pinned.taskId,
                  revisionId: pinned.revisionId,
                  generation: pinned.generation,
                  employeeId: pinned.employeeId,
                  actor: pinned.actorId,
                  audience: pinned.audience,
                  capability,
                  outcome: 'denied',
                  reasonCode: 'INVALID_URL_ARGUMENT',
                  destination: pinned.destination,
                })
                return { kind: 'deny', reason: 'web_fetch requires one literal URL matching the explicit user command or authorized search results' }
              }
              const permitCheck = verifyWebDispatchAgainstPermit(
                pinned.webPermit,
                'web_fetch',
                rawUrl,
                pinned.allowedTools.has('web_fetch'),
              )
              if (!permitCheck.allowed) {
                await liveDeploymentStore?.recordWebDispatchOutcome({
                  deliveryKey: pinned.deliveryKey,
                  taskId: pinned.taskId,
                  revisionId: pinned.revisionId,
                  generation: pinned.generation,
                  employeeId: pinned.employeeId,
                  actor: pinned.actorId,
                  audience: pinned.audience,
                  capability,
                  outcome: 'denied',
                  reasonCode: permitCheck.code,
                  destination: pinned.destination,
                })
                return { kind: 'deny', reason: permitCheck.reason }
              }
            }
          }
          if (exec.name === FEISHU_BASE_GET_RECORD_TOOL || exec.name === FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL) {
            if (pinned.role !== 'private') {
              return { kind: 'deny', reason: `Tool '${exec.name}' is not permitted on standing team revisions` }
            }
            if (liveConnectorService === undefined || liveDeploymentStore === undefined) {
              return { kind: 'deny', reason: 'Phase D connector service is not configured on this runtime' }
            }
            const rev = liveDeploymentStore.getRevision(pinned.revisionId)
            const leadSeat = rev?.manifest?.seats.find(s => s.role === 'lead') ?? rev?.manifest?.seats[0]
            if (!rev?.manifest || !leadSeat) {
              return { kind: 'deny', reason: `Pinned revision '${pinned.revisionId}' is no longer available` }
            }
            const argSchema = exec.name === FEISHU_BASE_GET_RECORD_TOOL
              ? feishuBaseGetRecordToolArgsSchema
              : feishuBasePrepareUpdateToolArgsSchema
            const parsedArgs = argSchema.safeParse(exec.arguments)
            if (!parsedArgs.success) {
              return {
                kind: 'deny',
                reason: `Invalid arguments for '${exec.name}': ${parsedArgs.error.issues[0]?.message ?? 'strict schema rejected unexpected or missing fields'}`,
              }
            }
            const connectorReadiness = await liveDeploymentStore.resolveConnectorReadiness()
            const liveEffective = resolveEffectiveSeatCapabilities({
              manifestVersion: rev.manifest.manifestVersion,
              sourceKind: rev.manifest.sourceKind,
              seat: leadSeat,
              role: 'private',
              audience: pinned.audience,
              ...(connectorReadiness !== undefined ? { connectorReadiness } : {}),
              disabledConnectorCapabilities: liveConnectorService.listDisabledConnectorCapabilities(pinned.employeeId),
              revisionApprovedAtConnectorSeq: liveConnectorService.getRevisionApprovedAtConnectorSeq(pinned.revisionId),
            })
            const matchingGrant = liveEffective.effectiveConnectorGrants.find(g => g.resourceId === parsedArgs.data.resourceId)
            const opAllowed = exec.name === FEISHU_BASE_GET_RECORD_TOOL
              ? matchingGrant?.readRecord === true
              : matchingGrant?.updateField === true
            if (!opAllowed) {
              return {
                kind: 'deny',
                reason: `Tool '${exec.name}' is not currently authorized for resource '${parsedArgs.data.resourceId}' (${pinned.audience})`,
              }
            }
          }
          if ((OPTIONAL_PROJECT_TOOLS as readonly string[]).includes(exec.name)) {
            if (liveDeploymentStore === undefined) {
              return { kind: 'deny', reason: `Tool '${exec.name}' requires an active deployment store` }
            }
            const rev = liveDeploymentStore.getRevision(pinned.revisionId)
            const activeSeat = rev?.manifest?.seats.find(s => s.seatId === pinned.seatId)
              ?? rev?.manifest?.seats.find(s => s.role === 'lead')
              ?? rev?.manifest?.seats[0]
            if (!rev?.manifest || !activeSeat || (rev.revokedAt !== undefined && rev.revokedAt !== null) || rev.status === 'failed') {
              return { kind: 'deny', reason: `Pinned revision '${pinned.revisionId}' is revoked or unavailable` }
            }
            const pinRecord = liveDeploymentStore.getPinnedDelivery(pinned.deliveryKey)
            if (pinRecord?.projectCapabilityRevoked === true || pinRecord?.webCapabilityRevoked === true) {
              return { kind: 'deny', reason: `Project capability was revoked during execution of '${pinned.deliveryKey}'` }
            }
            const projectReadiness = await liveDeploymentStore.resolveProjectReadiness()
            const liveEffective = resolveEffectiveSeatCapabilities({
              manifestVersion: rev.manifest.manifestVersion,
              sourceKind: rev.manifest.sourceKind,
              seat: activeSeat,
              role: pinned.role,
              audience: pinned.audience,
              ...(projectReadiness !== undefined ? { projectReadiness } : {}),
              disabledProjectCapabilities: liveDeploymentStore.listDisabledProjectCapabilities(pinned.employeeId, pinned.projectCode),
              revisionApprovedAtSeq: rev.approvedAtSeq ?? null,
            })
            if (!liveEffective.effectiveProjectCapabilities.includes(exec.name as OptionalProjectTool)) {
              const masked = liveEffective.maskedProjectCapabilities.includes(exec.name as OptionalProjectTool)
              return {
                kind: 'deny',
                reason: masked
                  ? `Project tool '${exec.name}' (${pinned.audience}) is currently disabled for employee '${pinned.employeeId}' in project '${pinned.projectCode}'`
                  : `Project tool '${exec.name}' (${pinned.audience}) is not granted on revision '${pinned.revisionId}'`,
              }
            }
          }
          const decision = await decideTaskTool(
            {
              snapshotPath: pinned.snapshotPath,
              draftPath: pinned.draftPath,
              cwd: pinned.draftPath,
              readableSnapshotFiles: pinned.readableSnapshotFiles,
            },
            exec.name,
            exec.arguments,
            pinned.role,
            pinned.allowedTools,
          )
          if (decision.kind === 'deny') return { kind: 'deny', reason: decision.reason }
          // Record snapshot-relative source citations for every path argument when a pinned task reads approved snapshot files.
          const artifactStore = runtime?.getCloudArtifactStore()
          if (exec.name === 'read' && artifactStore !== undefined) {
            const readCandidates = requestedPaths(exec.arguments)
            if (readCandidates.length > 0) {
              const currentPinned = pinned
              const citedPaths: string[] = []
              const citedDigests: Record<string, string> = {}
              try {
                const canonicalSnap = await realpath(currentPinned.snapshotPath)
                for (const candidatePath of readCandidates) {
                  try {
                    const resolved = await confineTaskPath(
                      {
                        snapshotPath: currentPinned.snapshotPath,
                        draftPath: currentPinned.draftPath,
                        cwd: currentPinned.draftPath,
                        readableSnapshotFiles: currentPinned.readableSnapshotFiles,
                      },
                      candidatePath,
                      'read',
                    )
                    const rel = relative(canonicalSnap, resolved)
                    if (rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel)) {
                      const cited = await hashPinnedSnapshotFile(
                        {
                          snapshotPath: currentPinned.snapshotPath,
                          draftPath: currentPinned.draftPath,
                          cwd: currentPinned.snapshotPath,
                          readableSnapshotFiles: currentPinned.readableSnapshotFiles,
                        },
                        rel,
                      )
                      citedPaths.push(cited.relativePath)
                      citedDigests[cited.relativePath] = cited.fileSha256
                    }
                  } catch {
                    // Path confinement already passed above; ignore non-snapshot draft reads.
                  }
                }
                if (citedPaths.length > 0) {
                  await artifactStore.recordTaskSourceCitations(currentPinned.taskId, citedPaths, citedDigests)
                }
              } catch {
                // Ignore snapshot resolution error after path confinement already succeeded.
              }
            }
          }
          return next()
        }
        if (authority === undefined) return next()
        const task = sessionId === undefined
          ? undefined
          : (authority.taskForSession(sessionId)
            ?? (config.checklistFlow?.enabled && parentId !== undefined ? authority.taskForSession(parentId) : undefined))
        const team = sessionId === undefined ? undefined : boundTeams?.resolveSessionRole(sessionId, parentId)
        if (team && boundTeams) {
          const access = await boundTeams.recheck(team.task)
          if (!access.ok) return { kind: 'deny', reason: access.reason }
          const decision = await decideTaskTool({
            snapshotPath: team.task.snapshotPath, draftPath: team.task.draftPath, cwd: team.task.draftPath,
            ...(team.task.audience === 'group' && team.task.readableSnapshotFiles !== undefined
              ? { readableSnapshotFiles: team.task.readableSnapshotFiles }
              : {}),
          }, exec.name, exec.arguments, team.role)
          if (decision.kind === 'deny') return { kind: 'deny', reason: decision.reason }
          return next()
        }
        if (!task) {
          if (exec.agent) return { kind: 'deny', reason: 'Task authority is not available for this execution' }
          return next()
        }
        if (!authority.accessAllowed(task)) return { kind: 'deny', reason: 'Task grant is not available' }
        const activeFlow = sessionId === undefined
          ? undefined
          : (flowStore?.findBySessionId(sessionId)
            ?? (parentId === undefined ? undefined : flowStore?.findBySessionId(parentId)))
        if (activeFlow && exec.agent) {
          const effectiveCwd = ctx.get('workingDirectory')?.get(exec.agent.session) ?? exec.agent.session.header.cwd
          if (!effectiveCwd) return { kind: 'deny', reason: 'Effective tool working directory is unavailable for Flow session' }
          if (exec.name !== 'read' && exec.name !== 'write' && exec.name !== 'edit') {
            return { kind: 'deny', reason: `Flow run '${activeFlow.runId}' denies tool '${exec.name}'` }
          }
          const rawArgs = typeof exec.arguments === 'object' && exec.arguments !== null
            ? exec.arguments as Record<string, unknown>
            : {}
          const requested: string[] = []
          for (const key of ['file_path', 'path', 'target_file'] as const) {
            if (typeof rawArgs[key] === 'string') requested.push(rawArgs[key])
          }
          for (const key of ['paths', 'files'] as const) {
            const list = rawArgs[key]
            if (Array.isArray(list)) for (const item of list) if (typeof item === 'string') requested.push(item)
          }
          if (requested.length === 0) return { kind: 'deny', reason: 'Flow file tool requires an explicit path' }
          const mode = exec.name === 'read' ? 'read' : 'write'
          try {
            for (const target of requested) {
              await confineFlowPath(
                {
                  snapshotPath: activeFlow.snapshotPath,
                  runOutDir: activeFlow.runOutDir,
                  cwd: effectiveCwd,
                  protectReservedArtifacts: true,
                },
                target,
                mode,
              )
            }
          } catch (error) {
            if (error instanceof FlowPathDeniedError) return { kind: 'deny', reason: error.message }
            throw error
          }
          return next()
        }
        const decision = await decideTaskTool(
          { snapshotPath: task.snapshotPath, draftPath: task.draftPath, cwd: task.draftPath }, exec.name, exec.arguments, 'private',
        )
        if (decision.kind === 'deny') return { kind: 'deny', reason: decision.reason }
        return next()
      }), 'IM task path gate')

      ctx.effect(() => ctx.on('llm/stream', (options, next) => {
        if (options.sessionId === undefined) return next()
        const parentId = ctx.agents.get(options.sessionId)?.session.header.parentSession
        const pinned = runtime?.resolvePinnedSession(options.sessionId, parentId)
        if (pinned === undefined || pinned.executionOrigin !== 'project_assignment') return next()
        const liveAccess = runtime?.verifyLivePinnedTaskAccess(pinned)
        if (!liveAccess || !liveAccess.allowed) {
          throw new TaskAdmissionError(
            'revoked',
            liveAccess?.reason ?? 'Project assignment authorization was revoked before model transmission',
          )
        }
        const scope = runtime?.resolveCredentialScopeForSession(options.sessionId, parentId)
        if (scope === undefined) return next()
        return (async function* () {
          const inner = scope.run(() => next())
          const iterator = scope.run(() => inner[Symbol.asyncIterator]())
          try {
            while (true) {
              if (scope.signal.aborted) {
                throw scope.signal.reason instanceof Error
                  ? scope.signal.reason
                  : new TaskAdmissionError('revoked', 'Project assignment credential scope was aborted')
              }
              const step = await scope.run(() => iterator.next())
              if (step.done) break
              yield step.value
            }
          } finally {
            await scope.run(() => iterator.return?.())
          }
        })()
      }), 'IM project assignment pre-transmission authorization and credential scope gate')

      ctx.effect(() => ctx.on('tools/execute', (exec, next) => {
        const sessionId = exec.agent?.session.id
        const parentId = exec.agent?.session.header.parentSession
        if (sessionId === undefined) return next()
        const scope = runtime?.resolveCredentialScopeForSession(sessionId, parentId)
        if (scope === undefined) return next()
        return scope.run(() => next())
      }), 'IM project assignment tool credential scope gate')
    }
    if (teamExecution && config.team) {
      const gate = new ProviderRequestGate(
        config.team.providerRequestLimit,
        config.team.maxRateLimitRetries,
        config.team.rateLimitRetryDelayMs,
      )
      const bound = teamExecution
      const bypassingGate = new Set<object>()
      ctx.effect(() => ctx.on('llm/stream', (options, next) => {
        if (bypassingGate.has(options)) return next()
        if (options.sessionId === undefined) return next()
        const parentId = ctx.agents.get(options.sessionId)?.session.header.parentSession
        if (bound.resolveSessionRole(options.sessionId, parentId) === undefined) return next()
        let usedNext = false
        return gate.run(() => {
          if (!usedNext) {
            usedNext = true
            return next()
          }
          // Cordis waterfall next() is single-use; bounded pre-output 429 retries re-enter llm.stream directly.
          // Hold the bypass mark across the async iterator lifetime because upstream listeners
          // (such as session-checkpoint-policy) invoke next() after awaiting inside their generator.
          const llm = ctx.get('llm')
          if (!llm) throw new Error('LLM service is unavailable for team rate-limit retry')
          return (async function* () {
            bypassingGate.add(options)
            try {
              yield* llm.stream(options)
            } finally {
              bypassingGate.delete(options)
            }
          })()
        }, options.provider, options.signal)
      }), 'IM team provider bound')
    }
    const clarification = tasks && config.project ? await facility.open(clarificationDomainSpec) : undefined
    const routes = tasks && config.project && clarification
      ? await privateRoutes(ctx, provider, clarification, config.project.publishRoot, config.clarificationTtlMs)
      : undefined
    const spawnStartedAt = new Map<string, number>()
    const configuredProvisionWaitMs = config.team?.provisionWaitMs ?? Math.min(
      config.shutdownTimeoutMs,
      config.requestTimeoutMs > 2000 ? config.requestTimeoutMs - 2000 : Math.max(1, Math.floor(config.requestTimeoutMs / 2)),
    )
    const createTeamHooks = (): TeamSessionHooks => ({
      spawnSeats: async (leadSessionId, seats, onSeatSpawned, squadIdOverride) => {
        const lead = ctx.agents.get(SessionId(leadSessionId))
        if (!lead) throw new TaskAdmissionError('grant-mismatch', 'Reserved Lead is not running')
        spawnStartedAt.set(leadSessionId, Date.now())
        const task = teamExecution?.bySession(leadSessionId)
        const squadId: SupportedStandingTeamId | undefined = squadIdOverride ?? task?.teamId ?? teamExecution?.teamId
        if (squadId === undefined) {
          throw new TaskAdmissionError('grant-mismatch', 'Standing team identifier is unavailable for seat provisioning')
        }
        const provisioner = reservedProvisioner(ctx)
        if (runtime?.resolvePinnedSession(leadSessionId) === undefined) {
          return provisioner.provisionReservedRoster(lead, {
            squadId,
            seats,
            ...(onSeatSpawned !== undefined ? { onSeatSpawned } : {}),
          })
        }
        const spawned: { name: string; sessionId: string }[] = []
        for (const seat of seats) {
          runtime.setSpawningPinnedSeat(leadSessionId, seat.name)
          try {
            const batch = await provisioner.provisionReservedRoster(lead, {
              squadId,
              seats: [seat],
              ...(onSeatSpawned !== undefined ? { onSeatSpawned } : {}),
            })
            spawned.push(...batch)
          } finally {
            runtime.setSpawningPinnedSeat(leadSessionId, undefined)
          }
        }
        return spawned
      },
      waitForRosterReady: async (leadSessionId, signal) => {
        const started = spawnStartedAt.get(leadSessionId)
        spawnStartedAt.delete(leadSessionId)
        const elapsed = started === undefined ? 0 : Math.max(0, Date.now() - started)
        const headroom = config.requestTimeoutMs > 1000
          ? Math.max(50, config.requestTimeoutMs - 1000 - elapsed)
          : Math.max(1, Math.floor(config.requestTimeoutMs / 2))
        const waitMs = Math.min(configuredProvisionWaitMs, headroom)
        const task = teamExecution?.bySession(leadSessionId)
        const recordedSeats = Object.values(task?.seatSessions ?? {}).filter((id): id is string => id !== undefined)
        const settled = await waitForTeamSeatsSettled(ctx, leadSessionId, recordedSeats, waitMs, signal)
        if (!settled) throw new IpcNotAdmittedError('Team roster is still initializing')
      },
      waitForSeatsSettled: async (leadSessionId) => {
        const task = teamExecution?.bySession(leadSessionId)
        const recordedSeats = Object.values(task?.seatSessions ?? {}).filter((id): id is string => id !== undefined)
        const settled = await waitForTeamSeatsSettled(ctx, leadSessionId, recordedSeats, config.shutdownTimeoutMs)
        if (!settled) throw new Error('Team seats did not settle before completion deadline')
        for (const seatId of seatSessionIdsFor(ctx, leadSessionId, recordedSeats)) {
          const seatAgent = ctx.agents.get(SessionId(seatId))
          if (seatAgent !== undefined && ctx.sessions.get(seatAgent.session.id) !== undefined) {
            await ctx.sessions.flush(seatAgent.session)
          }
        }
      },
      cancelSeats: (leadSessionId) => {
        const task = teamExecution?.bySession(leadSessionId)
        const recordedSeats = Object.values(task?.seatSessions ?? {}).filter((id): id is string => id !== undefined)
        for (const seatId of seatSessionIdsFor(ctx, leadSessionId, recordedSeats)) {
          ctx.agents.get(SessionId(seatId))?.cancel({ kind: 'user' })
        }
      },
    })
    const teamHooks: TeamSessionHooks | undefined = teamExecution ? createTeamHooks() : undefined
    let checklistFlowHooks: ChecklistFlowRuntimeHooks | undefined
    if ((config.checklistFlow?.enabled && tasks && config.project) || config.adminTls !== undefined) {
      const crashObserver = ctx.get('agentFlowCrashObserver')
      flowStore = new AgentFlowStore(await facility.open(agentFlowDomainSpec), undefined, crashObserver)
      const boundFlowStore = flowStore
      const flowConfig = config.checklistFlow?.enabled
        ? {
          executor: config.checklistFlow.executor,
          maxSnapshotFiles: config.checklistFlow.maxSnapshotFiles,
          maxSnapshotFileBytes: config.checklistFlow.maxSnapshotFileBytes,
          maxExcerptChars: config.checklistFlow.maxExcerptChars,
        }
        : {
          executor: 'agent' as const,
          maxSnapshotFiles: 64,
          maxSnapshotFileBytes: 256 * 1024,
          maxExcerptChars: 2048,
        }
      const boundTasks = tasks
      const flowAuthority: FlowAuthorityHooks = {
        checkGrant: (run) => {
          const staticTask = boundTasks?.findTask(run.taskId)
          if (staticTask && boundTasks) {
            if (!boundTasks.accessAllowed(staticTask)) {
              return { allowed: false, reason: 'Project grant was revoked for this checklist run' }
            }
            if (staticTask.projectCode !== run.projectCode || staticTask.snapshotVersion !== run.snapshotVersion) {
              return { allowed: false, reason: 'Task project or snapshot version no longer matches pinned Flow run' }
            }
            return { allowed: true }
          }
          if (liveDeploymentStore !== undefined) {
            const pin = liveDeploymentStore.getPinnedDelivery(run.deliveryKey)
            if (!pin) {
              const scheduledTask = liveArtifactStore?.getTask(run.taskId)
              if (scheduledTask) {
                const rev = liveDeploymentStore.getRevision(scheduledTask.revisionId)
                if (!rev || (rev.revokedAt !== undefined && rev.revokedAt !== null)) {
                  return { allowed: false, reason: 'Published workflow revision has been revoked' }
                }
                if (rev.projectCode !== run.projectCode) {
                  return { allowed: false, reason: 'Published workflow project no longer matches pinned Flow run' }
                }
                return { allowed: true }
              }
              return { allowed: false, reason: `Pinned delivery '${run.deliveryKey}' is no longer present` }
            }
            const pinnedSpec = liveDeploymentStore.resolvePinnedExecution(pin)
            if (!pinnedSpec) {
              return { allowed: false, reason: 'Published workflow revision is revoked or unavailable' }
            }
            if (pinnedSpec.projectCode !== run.projectCode) {
              return { allowed: false, reason: 'Published workflow project no longer matches pinned Flow run' }
            }
            const identity = parseIngressDeliveryKey(run.deliveryKey)
            if (identity.provider === 'dingtalk' && liveDingTalkStore?.getRouteConfig() !== null && liveDingTalkStore !== undefined) {
              const dtAuth = liveDingTalkStore.evaluateLiveAccess({
                projectCode: pinnedSpec.projectCode,
                clientId: identity.appId,
                corpId: identity.tenantId,
                conversationId: identity.chatId,
                senderId: identity.senderId,
                chatType: identity.chatType === 'group' ? 'group' : 'p2p',
                isOrgMemberActive: (memberId, projectCode) => liveDeploymentStore?.listActiveOrgMembers().some(
                  m => m.memberId === memberId && m.authorizedProjects.includes(projectCode),
                ) ?? false,
              })
              if (!dtAuth.allowed) return { allowed: false, reason: dtAuth.reason }
              return { allowed: true }
            }
            const boundGroupId = pin.boundGroupChatId ?? pinnedSpec.boundRoute?.chatId ?? null
            const audience: 'private' | 'group' = boundGroupId !== null && identity.chatId === boundGroupId ? 'group' : 'private'
            const hasStaticGrant = boundTasks !== undefined
              && pinnedSpec.projectCode === boundTasks.route.projectCode
              && boundTasks.grantKeys().includes(run.personKey)
            const liveAuth = liveDeploymentStore.evaluateLivePublishedParticipantAuthorization({
              revisionId: pinnedSpec.revisionId,
              projectCode: pinnedSpec.projectCode,
              audienceScope: pinnedSpec.audienceScope,
              audience,
              publishedAllowlist: [...pinnedSpec.readers, ...pinnedSpec.approvers],
              boundGroupChatId: boundGroupId,
              boundRouteId: pinnedSpec.boundRoute?.routeId ?? null,
              identity,
              hasStaticTaskAuthorityGrant: hasStaticGrant,
            })
            if (!liveAuth.allowed) {
              return { allowed: false, reason: liveAuth.reason }
            }
            return { allowed: true }
          }
          return { allowed: false, reason: `Pinned task '${run.taskId}' is no longer present` }
        },
      }
      const flowRunner = new QingheChecklistFlowRunner(
        ctx,
        boundFlowStore,
        flowAuthority,
        flowConfig,
        crashObserver,
      )
      ctx.provide('agentFlow', {
        store: boundFlowStore,
        config: flowConfig,
        createRunner: (authority, observer) => new QingheChecklistFlowRunner(
          ctx, boundFlowStore, authority, flowConfig, observer ?? ctx.get('agentFlowCrashObserver'),
        ),
      })
      checklistFlowHooks = {
        store: boundFlowStore,
        runner: flowRunner,
        guidelinesFile: config.project?.guidelinesFile ?? 'guidelines.md',
        ...(crashObserver !== undefined ? { crashObserver } : {}),
      }
    }
    const service = new TenantRuntimeService({
      tenantId: parseTargetTenantId(config.tenantId),
      operatorIds: config.operatorIds.map(parseOperatorId),
      shutdownTimeoutMs: config.shutdownTimeoutMs,
      maxActiveDeliveries: config.maxActiveDeliveries,
      intakeAcknowledgements: config.intakeAcknowledgements,
    }, receipts, provider, tasks, routes, teamExecution, teamHooks, undefined, checklistFlowHooks, groupDmRouter)
    if (routes && tasks) {
      bindFactQuestions(ctx, tasks, routes.clarifications, config.clarificationTtlMs, agent => service.ownerOf(agent), teamExecution)
      ctx.on('agent/pre-step', (payload, next) => {
        if (!payload.messages.some(message => hostRendered(messageText(message)))) return next()
        for (const message of payload.messages) {
          payload.agent.session.append('user/message', message, { surfaceOp: 'append' })
        }
        return Promise.resolve({ kind: 'enter' as const, messages: [] })
      })
    }
    runtime = service
    if (resolvedDmBindingAuthority !== undefined) {
      service.attachDmBindingAuthority(resolvedDmBindingAuthority, config.team?.audienceMaxAgeMs)
    }
    if (teamExecution === undefined && config.adminTls !== undefined && isReservedProvisioner(ctx.get('agentTeams'))) {
      service.attachStandaloneTeamHooks(createTeamHooks())
    }
    // For non-adminTls profiles, resume interrupted checklist Flows and settle open receipts immediately.
    // When adminTls is configured, defer resume/settlement until CloudDeploymentStore and ArtifactStore are attached.
    if (config.adminTls === undefined) {
      await service.resumePendingFlows()
      await service.settleDurableReceipts()
    }
    if (config.groupToDm?.enabled && config.groupToDm.selfServicePairing && tasks && groupDmRouter) {
      const primaryOperatorId = config.operatorIds[0]
      if (primaryOperatorId === undefined) throw new Error('Self-service pairing requires at least one configured operatorId')
      const pairingService = new SelfServicePairingService({
        domain: await facility.open(firstDmPairingDomainSpec),
        tasks,
        groupDm: groupDmRouter,
        defaultOperatorId: primaryOperatorId,
        targetTenantId: config.tenantId,
        accessRequestTtlMs: config.groupToDm.accessRequestTtlMs,
      })
      service.attachSelfServicePairing(pairingService)
    }
    if (
      config.scheduledDispatches?.enabled
      && scheduleService
      && scheduledDomain
      && config.assistant
      && config.project
      && dmBindingAuthority
    ) {
      const configuredGroupChats = [
        ...(config.team?.groupChatId ? [config.team.groupChatId] : []),
        ...(config.groupToDm?.groupChatId ? [config.groupToDm.groupChatId] : []),
      ]
      const primaryOperatorId = config.operatorIds[0]
      if (primaryOperatorId === undefined) throw new Error('Scheduled dispatches require at least one configured operatorId')
      scheduledController = await ScheduledDispatchController.open({
        domain: scheduledDomain,
        config: config.scheduledDispatches,
        scheduleService,
        executor: service.createScheduledTargetExecutor(configuredGroupChats, isObservedDmGroupChat),
        defaultOperatorId: primaryOperatorId,
        bindingAuthority: dmBindingAuthority,
        skipBindingReconciliation: true,
        fallbackPrivateBinding: scheduledFallbackBinding,
      })
      service.attachScheduledDispatchController(scheduledController)
    }
    let handler: TenantRuntimeIpcHandler = service
    if (config.interactions) {
      approvals = new TenantApprovalBroker(ctx, { ...service.config, maxTrackedCalls: config.interactions.maxTrackedCalls },
        new ApprovalActionStore(await facility.open(approvalActionDomain), config.interactions.approvals), agent => service.ownerOf(agent))
      questions = new TenantQuestionBroker(ctx, await facility.open(questionActionDomain), config.interactions.questions,
        agent => service.ownerOf(agent))
      handler = new TenantInteractionHandler(service, approvals, questions)
    }
    let deploymentStore: CloudDeploymentStore | undefined
    if (config.adminTls) {
      const adminConfig = config.adminTls
      const defaultProject = config.project?.projectCode ?? adminConfig.authorizedProjects?.[0] ?? 'default'
      const authorizedProjects = adminConfig.authorizedProjects && adminConfig.authorizedProjects.length > 0
        ? adminConfig.authorizedProjects
        : [defaultProject]
      const configuredRoutes = adminConfig.availableModelRoutes ?? [
        ...(config.modelSelection ? [config.modelSelection] : []),
        ...(config.team ? [config.team.leadRoute, ...Object.values(config.team.seatRoutes)] : []),
      ]
      const uniqueRoutes = Array.from(
        new Map(configuredRoutes.map(route => [`${route.provider}/${route.model}`, route])).values(),
      )
      const publishRoot = config.project?.publishRoot ?? join(config.stateDirectory, 'deployments', 'snapshots')
      const initialSnapshot = tasks ? await tasks.currentSnapshot() : undefined
      const ingressRouteSocketPolicy = adminConfig.ingressRouteSocketRoot !== undefined
        && adminConfig.ingressRouteTrustedUid !== undefined
        && adminConfig.ingressRouteTrustedGid !== undefined
        ? {
          root: adminConfig.ingressRouteSocketRoot,
          trustedIngressUid: adminConfig.ingressRouteTrustedUid,
          expectedClientGid: adminConfig.ingressRouteTrustedGid,
        }
        : undefined
      const ingressCoordinator = adminConfig.ingressRouteSocketPath !== undefined
        ? new IngressRouteIpcClient(
          adminConfig.ingressRouteSocketPath,
          config.tenantId,
          undefined,
          ingressRouteSocketPolicy,
        )
        : undefined
      let wakeNotificationWorker = (): void => {}
      const projectWorkspaceRef: { current: CloudProjectWorkspaceService | undefined } = { current: undefined }
      let latestWebReadiness = await inspectResidentWebReadiness(ctx, {
        webSearchProbeStatusPath: adminConfig.webSearchProbeStatusPath,
      })
      deploymentStore = await CloudDeploymentStore.open({
        domain: await facility.open(cloudDeploymentDomainSpec),
        stateDirectory: config.stateDirectory,
        publishRoot,
        sqlitePath,
        getInventory: () => {
          const { installedTools, supportedStandingTeams } = resolveRegisteredCloudInventory(ctx, latestWebReadiness)
          return createLinuxCapabilityInventory({
            tenantId: config.tenantId,
            authorizedProjects,
            availableModelRoutes: uniqueRoutes,
            provisionedModelCredentialRefs: adminConfig.provisionedModelCredentialRefs ?? [],
            installedTools,
            supportedStandingTeams,
            workflowsQualified: flowStore !== undefined,
            connectorsQualified: liveConnectorService !== undefined
              && ctx.tools.get(FEISHU_BASE_GET_RECORD_TOOL) !== undefined
              && ctx.tools.get(FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL) !== undefined,
            projectsQualified: projectWorkspaceRef.current !== undefined,
            ...(adminConfig.installedSkills !== undefined ? { installedSkills: adminConfig.installedSkills } : {}),
          })
        },
        getWebReadiness: async () => {
          latestWebReadiness = await inspectResidentWebReadiness(ctx, {
            webSearchProbeStatusPath: adminConfig.webSearchProbeStatusPath,
          })
          return latestWebReadiness
        },
        ...(adminConfig.bootstrapSecret !== undefined && adminConfig.bootstrapExpiresAt !== undefined
          ? {
            bootstrap: {
              secret: adminConfig.bootstrapSecret,
              expiresAt: adminConfig.bootstrapExpiresAt,
              authorizedProjects,
            },
          }
          : {}),
        initialSeed: {
          projectCode: defaultProject,
          ...(initialSnapshot !== undefined
            ? { snapshotVersion: initialSnapshot.version, snapshotPath: initialSnapshot.path }
            : {}),
          ingressEnabled: Boolean(config.assistant || config.team),
        },
        ...(config.operatorIds[0] !== undefined ? { defaultOperatorId: config.operatorIds[0] } : {}),
        ...(ingressCoordinator !== undefined ? { ingressCoordinator } : {}),
        ...(adminConfig.adminRegisterPath !== undefined ? { adminRegisterPath: adminConfig.adminRegisterPath } : {}),
        enforceRegisterPermissions: adminConfig.enforceRegisterPermissions,
        ...(adminConfig.organizationName !== undefined ? { organizationName: adminConfig.organizationName } : {}),
        adminSessionTtlMs: adminConfig.adminSessionTtlMs,
        sshChallengeTtlMs: adminConfig.sshChallengeTtlMs,
        notificationRetryDelaysMs: adminConfig.notificationRetryDelaysMs,
        onPublicationNotificationPending: () => { wakeNotificationWorker() },
        onActiveRevisionChanged: (state, revision) => {
          service.applyActiveDeploymentRevision(state, revision)
        },
        ...(tasks !== undefined
          ? {
            verifyActiveGrants: (projectCode, actorPerson) => {
              if (config.project?.projectCode !== projectCode) {
                return Promise.resolve({ ok: false, reason: `Project '${projectCode}' has no active grant` })
              }
              if (tasks.grantKeys().length === 0) {
                return Promise.resolve({ ok: false, reason: `Project '${projectCode}' has no active grants` })
              }
              if (actorPerson !== undefined && tasks.roleInProject(actorPerson) !== 'owner') {
                return Promise.resolve({ ok: false, reason: 'Platform sender is no longer an authorized project owner' })
              }
              return Promise.resolve({ ok: true })
            },
          }
          : {}),
      })
      liveDeploymentStore = deploymentStore
      await ensureStoreRecoveryLineageInitialized({
        sqlitePath,
        tenantId: config.tenantId,
      })
      service.attachCloudDeploymentStore(deploymentStore)
      const boundDeploymentStore = deploymentStore
      const artifactStore = new CloudArtifactStore(
        await facility.open(cloudArtifactsDomainSpec),
        publishRoot,
      )
      liveArtifactStore = artifactStore
      deploymentStore.attachDurableTaskOwnershipResolver((taskId) => {
        const record = artifactStore.getTask(taskId)
        if (record !== undefined) {
          const pin = boundDeploymentStore.getPinnedDelivery(record.deliveryKey)
          return {
            taskId: record.taskId,
            deliveryKey: record.deliveryKey,
            tenantId: record.tenantId,
            projectCode: record.projectCode,
            revisionId: record.revisionId,
            ownerMemberId: record.ownerMemberId,
            ownerPersonKey: record.ownerPersonKey,
            pinnedAuthorizationSeq: pin?.pinnedAuthorizationSeq,
            pinnedMembershipAuthSeq: pin?.pinnedMembershipAuthSeq,
            capabilityRevoked: pin?.webCapabilityRevoked === true || pin?.projectCapabilityRevoked === true,
          }
        }
        const projAssignment = projectWorkspaceRef.current?.findAssignmentByTaskId(taskId)
        if (projAssignment !== undefined) {
          const deliveryKey = TenantRuntimeService.projectAssignmentDeliveryKey(
            projAssignment.tenantId,
            projAssignment.projectCode,
            projAssignment.assignmentId,
          )
          const pin = boundDeploymentStore.getPinnedDelivery(deliveryKey)
          return {
            taskId: projAssignment.taskId,
            deliveryKey,
            tenantId: projAssignment.tenantId,
            projectCode: projAssignment.projectCode,
            revisionId: projAssignment.pinnedRevisionId,
            ownerMemberId: projAssignment.ownerMemberId,
            ownerPersonKey: projAssignment.ownerPersonKey,
            pinnedAuthorizationSeq: pin?.pinnedAuthorizationSeq ?? projAssignment.pinnedAuthorizationSeq,
            pinnedMembershipAuthSeq: pin?.pinnedMembershipAuthSeq ?? projAssignment.pinnedMembershipAuthSeq,
            capabilityRevoked: pin?.webCapabilityRevoked === true || pin?.projectCapabilityRevoked === true,
          }
        }
        return undefined
      })
      const projectPublication = new CloudProjectPublicationService(
        await facility.open(cloudProjectPublicationsDomainSpec),
        deploymentStore,
        artifactStore,
        undefined,
        {
          ...(adminConfig.projectPublicationTtlMs !== undefined ? { approvalTtlMs: adminConfig.projectPublicationTtlMs } : {}),
          ...(config.team?.audienceMaxAgeMs !== undefined ? { audienceMaxAgeMs: config.team.audienceMaxAgeMs } : {}),
        },
      )
      const detectedBundledKbRoot = (() => {
        if (adminConfig.projectWorkspace?.kbWorker !== undefined) return undefined
        const candidate = resolve(dirname(process.execPath), '..', 'kb-runtime')
        return existsSync(join(candidate, 'usr/bin/python3.11')) && existsSync(join(candidate, 'sidecar/sidecar.py'))
          ? candidate
          : undefined
      })()
      const detectedLandlockRunPath = (() => {
        if (process.platform !== 'linux') return undefined
        const releaseRoot = resolve(dirname(process.execPath), '..')
        const candidates = [
          join(releaseRoot, 'bin', 'landlock-run'),
          join(releaseRoot, `node_modules/@deepseek-ai/node-addon-system-linux-${process.arch}/bin/landlock-run`),
        ]
        return candidates.find(candidate => existsSync(candidate))
      })()
      const resolvedKbWorkerConfig = (() => {
        if (adminConfig.projectWorkspace?.kbWorker !== undefined) {
          return {
            ...adminConfig.projectWorkspace.kbWorker,
            ...(adminConfig.projectWorkspace.kbWorker.landlockRunPath === undefined && detectedLandlockRunPath !== undefined
              ? { landlockRunPath: detectedLandlockRunPath }
              : {}),
          }
        }
        if (detectedBundledKbRoot !== undefined) {
          return {
            kbRuntimeRoot: detectedBundledKbRoot,
            ...(detectedLandlockRunPath !== undefined ? { landlockRunPath: detectedLandlockRunPath } : {}),
          }
        }
        return undefined
      })()
      const getStandingTeamReadiness = () => {
        const qualified = isReservedProvisioner(ctx.get('agentTeams'))
          && ctx.tools.get('read') !== undefined
          && ctx.tools.get('write') !== undefined
          && ctx.tools.get('edit') !== undefined
        return {
          qualified,
          supportedTemplates: qualified ? (['document', 'case', 'comms'] as const) : ([] as const),
        }
      }
      const projectWorkspaceService = new CloudProjectWorkspaceService({
        domain: await facility.open(cloudProjectWorkspaceDomainSpec),
        deploymentStore,
        projectsRoot: join(config.stateDirectory, 'projects'),
        getStandingTeamReadiness,
        assignmentRunner: async (assignment, signal, execCtx) => {
          const llm = ctx.get('llm')
          if (!llm || llm.listProviders().length === 0) {
            throw new CloudProjectWorkspaceError(
              'EXECUTION_RUNTIME_UNAVAILABLE',
              503,
              'No model provider adapter is mounted on this Linux resident runtime',
            )
          }
          const outcome = await service.executeProjectAssignment({
            assignment,
            device: execCtx.device,
            projectDraftsDir: execCtx.projectDraftsDir,
            signal,
          })
          return {
            resultSummary: outcome.resultSummary,
            sessionId: outcome.sessionId,
            executedTools: outcome.executedTools,
          }
        },
        assignmentReconciler: assignment => service.reconcileProjectAssignmentExecution(assignment),
        assignmentCanceller: (assignment) => { service.cancelProjectAssignmentExecution(assignment) },
        handoffReviewInbox: projectPublication,
        artifactStore,
        ...(adminConfig.projectWorkspace?.limits !== undefined ? { limits: adminConfig.projectWorkspace.limits } : {}),
        ...(resolvedKbWorkerConfig !== undefined ? { kbWorker: resolvedKbWorkerConfig } : {}),
      })
      projectWorkspaceRef.current = projectWorkspaceService
      projectWorkspace = projectWorkspaceService
      service.attachCloudProjectWorkspaceService(projectWorkspaceService)
      ctx.effect(
        () => boundDeploymentStore.registerRevocationListener(async (event) => {
          if (event.kind === 'member_removed' && liveDingTalkStore !== undefined) {
            try {
              await liveDingTalkStore.revokeParticipantGrantsForMember(
                event.memberId,
                event.actorMemberId ?? 'admin',
                event.reason !== undefined ? `member_removed: ${event.reason}` : 'member_removed',
              )
            } catch (err: unknown) {
              ctx.logger.warn('Failed to revoke DingTalk participant grants on member removal', err)
            }
          }
          projectWorkspaceService.abortActiveAssignmentsMatching(event)
          if (cloudScheduleService !== undefined) {
            try {
              await cloudScheduleService.handleLiveRevocation(event)
            } catch (err: unknown) {
              ctx.logger.warn('Failed to propagate live revocation to cloud schedule service', err)
            }
          }
        }),
        'IM project assignment and schedule live revocation abort',
      )
      registerResidentProjectWorkspaceTools(
        ctx,
        service,
        deploymentStore,
        projectWorkspaceService,
        artifactStore,
        () => cloudScheduleService,
        () => liveDingTalkStore,
      )
      deploymentStore.attachProjectReadinessHook(() => {
        const regTools = new Set<string>(OPTIONAL_PROJECT_TOOLS.filter(t => ctx.tools.get(t) !== undefined))
        const stReadiness = getStandingTeamReadiness()
        const standingTeamsQualified = stReadiness.qualified
          && hasTeamToolSuite(ctx)
        return projectWorkspaceService.inspectReadiness({
          standingTeamsQualified,
          supportedStandingTeams: standingTeamsQualified ? [...SUPPORTED_STANDING_TEAM_IDS] : [],
          registeredTools: regTools,
        })
      })
      await projectPublication.recoverInterruptedDispatches()
      projectPublication.attachManagerDmVerifier({
        verifyPrivateDm: ({ person, chatId }) => {
          if (boundDeploymentStore.listBoundGroupRoutes().some(route => route.chatId === chatId)) {
            return false
          }
          const authorityDm = resolvedDmBindingAuthority?.activeDmChatFor(person)
          if (authorityDm !== undefined && authorityDm === chatId) return true
          for (const projectCode of authorizedProjects) {
            const boundDm = boundDeploymentStore.activeParticipantDmChatFor(projectCode, person)
            if (boundDm !== undefined && boundDm === chatId) return true
          }
          return false
        },
      })
      const injectedPubSender = ctx.get('imProjectPublicationSender')
      if (injectedPubSender !== undefined) {
        projectPublication.attachOutboundSender(injectedPubSender)
      } else if (ingressCoordinator !== undefined) {
        const routeIpc = ingressCoordinator
        const tenantId = config.tenantId
        projectPublication.attachOutboundSender({
          sendApprovedPublication: async (input) => {
            try {
              return await routeIpc.dispatchProjectPublication({
                tenantId,
                publicationId: input.publicationId,
                idempotencyKey: input.idempotencyKey,
                appId: input.appId,
                feishuTenantId: input.feishuTenantId,
                destinationChatId: input.destinationChatId,
                text: input.text,
              })
            } catch (error) {
              if (error instanceof IngressRouteIpcError && error.phase === 'before_send') {
                return { kind: 'definite_failure', retryable: true, error: error.message }
              }
              return {
                kind: 'uncertain',
                error: error instanceof Error ? error.message : 'Uncertain ingress project publication IPC failure',
              }
            }
          },
        })
        projectPublication.attachAudienceRefresher({
          refreshGroupObservation: ({ appId, feishuTenantId, chatId }) => routeIpc.fetchGroupAudience({
            tenantId,
            appId,
            feishuTenantId,
            chatId,
          }),
        })
        projectPublication.attachApprovalCardSender({
          sendApprovalCard: input => routeIpc.sendProjectPublicationApprovalCard({
            tenantId,
            publicationId: input.publicationId,
            idempotencyKey: input.idempotencyKey,
            appId: input.appId,
            feishuTenantId: input.feishuTenantId,
            approver: input.approver,
            approverMemberId: input.approverMemberId,
            card: input.card,
          }),
        })
      }
      const attachmentStaging = new TenantAttachmentStagingArea(
        join(config.stateDirectory, 'attachment-staging'),
        adminConfig.attachmentLimits,
        { isDeliveryInFlight: dk => service.isDeliveryInFlight(dk) },
      )
      await attachmentStaging.cleanupOrphanedFiles()
      const explicitImageRoutes = new Set(
        (adminConfig.qualifiedImageModelRoutes ?? []).map(route => `${route.provider}/${route.model}`),
      )
      service.attachPhaseBServices({
        artifactStore,
        projectPublication,
        attachmentStaging,
        attachmentLimits: adminConfig.attachmentLimits,
        isModelRouteImageQualified: async (route) => {
          if (explicitImageRoutes.has(`${route.provider}/${route.model}`)) return true
          const llm = ctx.get('llm')
          if (!llm) return false
          try {
            const models = await llm.listModels(route.provider)
            return models.some(model => model.id === route.model && model.inputModalities?.includes('image') === true)
          } catch {
            return false
          }
        },
      })
      registerPhaseBResidentTools(ctx, service, boundDeploymentStore, artifactStore)
      const connectorCredentialStore = new FeishuBaseCredentialStore({
        ctx,
        fallbackDir: join(config.stateDirectory, 'connector-credentials'),
      })
      const injectedConnectorFetch = ctx.get('imConnectorFeishuBaseFetch')
      const connectorProvider = ctx.get('imConnectorFeishuBaseProvider')
        ?? new FeishuBaseProvider({
          ...(injectedConnectorFetch !== undefined ? { fetchFn: injectedConnectorFetch } : {}),
        })
      const cloudConnectorService = new CloudConnectorService(
        await facility.open(cloudConnectorsDomainSpec),
        {
          deploymentStore: boundDeploymentStore,
          credentialStore: connectorCredentialStore,
          provider: connectorProvider,
        },
      )
      await cloudConnectorService.recoverInterruptedWrites()
      liveConnectorService = cloudConnectorService
      boundDeploymentStore.setConnectorHooks({
        getConnectorReadiness: () => cloudConnectorService.buildReadinessSnapshot({
          readToolRegistered: ctx.tools.get(FEISHU_BASE_GET_RECORD_TOOL) !== undefined,
          prepareWriteToolRegistered: ctx.tools.get(FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL) !== undefined,
        }),
        listDisabledConnectorCapabilities: employeeId => cloudConnectorService.listDisabledConnectorCapabilities(employeeId),
        getRevisionApprovedAtConnectorSeq: revisionId => cloudConnectorService.getRevisionApprovedAtConnectorSeq(revisionId),
        getConnectorAuthSeq: () => cloudConnectorService.getConnectorAuthSeq(),
        onRevisionApproved: async (revisionId) => {
          await cloudConnectorService.recordRevisionApproved(revisionId)
        },
      })
      service.attachCloudConnectorService(cloudConnectorService)
      projectPublication.attachCloudConnectorService(cloudConnectorService)
      registerPhaseDConnectorTools(ctx, service, cloudConnectorService, artifactStore)
      const cloudConversationStore = new CloudConversationStore(await facility.open(cloudConversationsDomainSpec))
      const cloudClarificationStore = new CloudClarificationStore(await facility.open(cloudClarificationsDomainSpec))
      const cloudDingTalkStore = new CloudDingTalkStore(
        await facility.open(cloudDingTalkDomainSpec),
        config.tenantId,
        () => boundDeploymentStore.currentOrgState().organizationName,
        projectCode => authorizedProjects.includes(projectCode),
      )
      liveDingTalkStore = cloudDingTalkStore
      service.attachPhaseCConversationAndClarification({
        conversationStore: cloudConversationStore,
        clarificationStore: cloudClarificationStore,
      })
      service.attachCloudDingTalkStore(cloudDingTalkStore)
      projectPublication.attachDingTalkOwnerResolver((memberId, projectCode) => (
        cloudDingTalkStore.listParticipantGrants({ status: 'active' })
          .filter(grant => grant.memberId === memberId && grant.projectCode === projectCode)
          .map(grant => grant.personKey)
      ))
      const mountedScheduleService = ctx.get('schedule')
      cloudScheduleService = new CloudScheduleService(
        await facility.open(cloudSchedulesDomainSpec),
        mountedScheduleService,
        {
          tenantId: config.tenantId,
          isProjectAuthorized: projectCode => authorizedProjects.includes(projectCode),
          activeEmployeeId: () => boundDeploymentStore.currentActiveRevision().manifest?.target.id ?? null,
          resolveProjectTargetId: (projectCode, preferredTargetId) => {
            if (preferredTargetId !== undefined && preferredTargetId !== null) {
              const direct = boundDeploymentStore.getProjectTarget(projectCode, preferredTargetId)
              if (direct !== undefined && direct.status === 'active') return direct.publishedTargetId
              const activeRev = boundDeploymentStore.currentActiveRevision()
              if (
                activeRev.projectCode === projectCode
                && (activeRev.revokedAt === undefined || activeRev.revokedAt === null)
                && activeRev.manifest?.target.id === preferredTargetId
              ) {
                return preferredTargetId
              }
              return null
            }
            const activeTarget = boundDeploymentStore.listProjectTargets(projectCode).find(t => t.status === 'active')
            if (activeTarget !== undefined) return activeTarget.publishedTargetId
            const activeRev = boundDeploymentStore.currentActiveRevision()
            if (activeRev.projectCode === projectCode && (activeRev.revokedAt === undefined || activeRev.revokedAt === null)) {
              return activeRev.manifest?.target.id ?? null
            }
            return null
          },
          checkScheduleTargetLive: (schedule) => {
            const targetKey = schedule.targetId ?? schedule.employeeId
            const projectTarget = boundDeploymentStore.getProjectTarget(schedule.projectCode, targetKey)
            if (projectTarget !== undefined) {
              if (projectTarget.status !== 'active') {
                return {
                  allowed: false,
                  reason: `Published target '${targetKey}' on project '${schedule.projectCode}' has been withdrawn`,
                }
              }
              const targetRev = boundDeploymentStore.getRevision(projectTarget.activeRevisionId)
              if (!targetRev || (targetRev.revokedAt !== undefined && targetRev.revokedAt !== null) || !targetRev.manifest) {
                return {
                  allowed: false,
                  reason: `Published revision '${projectTarget.activeRevisionId}' is revoked or missing`,
                }
              }
              return { allowed: true }
            }
            const activeRev = boundDeploymentStore.currentActiveRevision()
            if ((activeRev.revokedAt !== undefined && activeRev.revokedAt !== null) || !activeRev.manifest) {
              return { allowed: false, reason: 'No active non-revoked published revision is available for scheduled execution' }
            }
            if (activeRev.projectCode !== schedule.projectCode || activeRev.manifest.target.id !== targetKey) {
              return {
                allowed: false,
                reason: `Scheduled target '${targetKey}' on project '${schedule.projectCode}' is no longer active`,
              }
            }
            return { allowed: true }
          },
          resolveRecipientMemberId: (projectCode, recipient) => {
            if (recipient.memberId !== null) return recipient.memberId
            if (recipient.channel === 'dingtalk') {
              const dtMatch = cloudDingTalkStore
                .listParticipantGrants({ projectCode })
                .find(grant => grant.personKey === recipient.personKey && grant.memberId !== null)
              return dtMatch?.memberId ?? null
            }
            const feishuGrantMatch = boundDeploymentStore
              .listFeishuParticipantGrants({ projectCode })
              .find(grant => personKey(grant.person) === recipient.personKey && grant.memberId !== null)
            if (feishuGrantMatch?.memberId !== undefined && feishuGrantMatch.memberId !== null) {
              return feishuGrantMatch.memberId
            }
            const orgMatch = boundDeploymentStore.listAllOrgMembers().find(member => (
              member.feishuPerson !== null
              && member.feishuPerson !== undefined
              && personKey(member.feishuPerson) === recipient.personKey
            ))
            return orgMatch?.memberId ?? null
          },
          getAuthorizationSeqs: () => ({
            authorizationSeq: boundDeploymentStore.currentAuthorizationSeq(),
            membershipAuthSeq: boundDeploymentStore.currentMembershipAuthSeq(),
          }),
          checkRecipientLiveAuthorization: (schedule, checkOptions) => {
            const activeState = boundDeploymentStore.currentActiveState()
            const effectiveRecipient = checkOptions?.recipientOverride ?? schedule.recipient
            const targetKey = schedule.targetId ?? schedule.employeeId
            const projectTarget = boundDeploymentStore.getProjectTarget(schedule.projectCode, targetKey)
            let resolvedRev = boundDeploymentStore.currentActiveRevision()
            let resolvedGen = activeState.generation
            if (projectTarget !== undefined) {
              if (projectTarget.status !== 'active') {
                return {
                  allowed: false,
                  reason: `Published target '${targetKey}' on project '${schedule.projectCode}' has been withdrawn`,
                }
              }
              const targetRev = boundDeploymentStore.getRevision(projectTarget.activeRevisionId)
              if (!targetRev || (targetRev.revokedAt !== undefined && targetRev.revokedAt !== null) || !targetRev.manifest) {
                return { allowed: false, reason: `Published revision '${projectTarget.activeRevisionId}' is revoked or missing` }
              }
              resolvedRev = targetRev
              resolvedGen = projectTarget.generation
            } else {
              if ((resolvedRev.revokedAt !== undefined && resolvedRev.revokedAt !== null) || !resolvedRev.manifest) {
                return { allowed: false, reason: 'No active non-revoked published revision is available for scheduled execution' }
              }
              if (resolvedRev.projectCode !== schedule.projectCode) {
                return {
                  allowed: false,
                  reason: `Active revision belongs to project '${resolvedRev.projectCode}', not '${schedule.projectCode}'`,
                }
              }
              if (resolvedRev.manifest.target.id !== schedule.employeeId) {
                return {
                  allowed: false,
                  reason: `Scheduled employee '${schedule.employeeId}' is no longer the active published employee`,
                }
              }
            }
            const checkLinkedOrgMember = (memberId: string): string | null => {
              const activeMember = boundDeploymentStore.listActiveOrgMembers().find(
                m => m.memberId === memberId && m.authorizedProjects.includes(schedule.projectCode),
              )
              if (!activeMember) {
                return `Member '${memberId}' is no longer authorized on project '${schedule.projectCode}'`
              }
              const memberDevices = boundDeploymentStore.listOrgDevicesForMember(activeMember.memberId)
              if (memberDevices.length > 0 && memberDevices.every(d => d.status !== 'active')) {
                return `All enrolled devices for recipient member '${activeMember.memberId}' have been revoked`
              }
              return null
            }
            if (effectiveRecipient.memberId !== null) {
              const memberDenial = checkLinkedOrgMember(effectiveRecipient.memberId)
              if (memberDenial !== null) {
                return { allowed: false, reason: memberDenial }
              }
            }
            if (effectiveRecipient.channel === 'feishu') {
              if (effectiveRecipient.destinationType === 'group') {
                const activeGroup = boundDeploymentStore.listBoundGroupRoutes().find(route => (
                  route.enabled
                  && route.disabledAt === null
                  && route.projectCode === schedule.projectCode
                  && route.appId === effectiveRecipient.appId
                  && route.chatId === effectiveRecipient.destinationChatId
                ))
                if (!activeGroup) {
                  return { allowed: false, reason: `Bound Feishu group '${effectiveRecipient.destinationChatId}' is no longer active` }
                }
                return { allowed: true, revisionId: resolvedRev.revisionId, generation: resolvedGen }
              }
              const allGrants = boundDeploymentStore.listFeishuParticipantGrants({ projectCode: schedule.projectCode })
              const personGrants = allGrants.filter(grant => personKey(grant.person) === effectiveRecipient.personKey)
              const activeGrant = personGrants.find(grant => (
                grant.status === 'active'
                && grant.appId === effectiveRecipient.appId
                && grant.person.tenantId === effectiveRecipient.enterpriseId
                && grant.dmChatId === effectiveRecipient.destinationChatId
              ))
              if (personGrants.length > 0 && !activeGrant) {
                return { allowed: false, reason: 'Feishu participant grant for this scheduled recipient has been revoked' }
              }
              const linkedFeishuMemberId = activeGrant?.memberId
                ?? boundDeploymentStore.listAllOrgMembers().find(member => (
                  member.feishuPerson !== null
                  && member.feishuPerson !== undefined
                  && personKey(member.feishuPerson) === effectiveRecipient.personKey
                ))?.memberId
                ?? null
              if (linkedFeishuMemberId !== null) {
                const memberDenial = checkLinkedOrgMember(linkedFeishuMemberId)
                if (memberDenial !== null) {
                  return { allowed: false, reason: memberDenial }
                }
              }
              const activeMemberMatch = boundDeploymentStore.listActiveOrgMembers().some(member => (
                member.authorizedProjects.includes(schedule.projectCode)
                && member.feishuPerson !== null
                && member.feishuPerson !== undefined
                && personKey(member.feishuPerson) === effectiveRecipient.personKey
              ))
              const staticMatch = tasks !== undefined
                && tasks.route.projectCode === schedule.projectCode
                && tasks.grantKeys().includes(effectiveRecipient.personKey)
              if (!activeGrant && !activeMemberMatch && !staticMatch) {
                return { allowed: false, reason: 'Scheduled Feishu recipient has no active verified project grant' }
              }
              return { allowed: true, revisionId: resolvedRev.revisionId, generation: resolvedGen }
            }
            const dtRouteConfig = cloudDingTalkStore.getRouteConfig()
            if (!dtRouteConfig || !dtRouteConfig.enabled || !dtRouteConfig.proactiveDeliveryQualified) {
              return {
                allowed: false,
                reason: 'DingTalk scheduled delivery requires a separately qualified DingTalk proactive delivery route',
              }
            }
            if (effectiveRecipient.destinationType === 'group') {
              const dtGroup = cloudDingTalkStore.findActiveGroupRoute({
                projectCode: schedule.projectCode,
                clientId: effectiveRecipient.appId,
                corpId: effectiveRecipient.enterpriseId,
                conversationId: effectiveRecipient.destinationChatId,
              })
              if (!dtGroup) {
                return { allowed: false, reason: `Bound DingTalk group '${effectiveRecipient.destinationChatId}' is no longer active` }
              }
              return { allowed: true, revisionId: resolvedRev.revisionId, generation: resolvedGen }
            }
            const dtGrant = cloudDingTalkStore.findActiveGrantByPersonKey(schedule.projectCode, effectiveRecipient.personKey)
            if (
              !dtGrant
              || dtGrant.clientId !== effectiveRecipient.appId
              || dtGrant.corpId !== effectiveRecipient.enterpriseId
              || dtGrant.conversationId !== effectiveRecipient.destinationChatId
            ) {
              return { allowed: false, reason: 'DingTalk scheduled recipient grant is missing or revoked' }
            }
            if (dtGrant.memberId !== null) {
              const dtMemberDenial = checkLinkedOrgMember(dtGrant.memberId)
              if (dtMemberDenial !== null) {
                return { allowed: false, reason: dtMemberDenial }
              }
            }
            return { allowed: true, revisionId: resolvedRev.revisionId, generation: resolvedGen }
          },
          executeScheduledRun: input => service.executePublishedScheduledRun(input),
          verifyScheduledDelivery: input => service.verifyPublishedScheduledDelivery(input),
          sendOutboundMessage: async ({ schedule, occurrence, text }) => {
            const isProjectOwned = schedule.ownershipKind === 'project_owned'
            const injectedProjectSender = isProjectOwned ? ctx.get('imCloudProjectScheduleSender') : undefined
            const injectedSender = injectedProjectSender ?? ctx.get('imCloudScheduleSender')
            if (injectedSender !== undefined) {
              return injectedSender({ schedule, occurrence, text })
            }
            if (ingressCoordinator !== undefined) {
              try {
                const targetRecip = occurrence.pinnedRecipient ?? schedule.recipient
                if (isProjectOwned) {
                  return await ingressCoordinator.dispatchProjectScheduledDelivery({
                    tenantId: config.tenantId,
                    projectCode: schedule.projectCode,
                    dispatchId: occurrence.dispatchId ?? schedule.dispatchId ?? schedule.scheduleRuleId,
                    occurrenceKey: occurrence.occurrenceKey,
                    executionIdentityId: occurrence.executionIdentityId ?? schedule.executionIdentityId ?? 'unassigned',
                    channel: targetRecip.channel,
                    appId: targetRecip.appId,
                    enterpriseId: targetRecip.enterpriseId,
                    destinationChatId: targetRecip.destinationChatId,
                    destinationType: targetRecip.destinationType,
                    recipientPersonKey: targetRecip.personKey,
                    idempotencyKey: createHash('sha256').update(occurrence.deliveryKey).digest('hex'),
                    text,
                  })
                }
                return await ingressCoordinator.dispatchScheduledDelivery({
                  tenantId: config.tenantId,
                  channel: targetRecip.channel,
                  appId: targetRecip.appId,
                  enterpriseId: targetRecip.enterpriseId,
                  destinationChatId: targetRecip.destinationChatId,
                  destinationType: targetRecip.destinationType,
                  recipientPersonKey: targetRecip.personKey,
                  idempotencyKey: createHash('sha256').update(occurrence.deliveryKey).digest('hex'),
                  text,
                })
              } catch (error) {
                if (error instanceof IngressRouteIpcError && error.phase === 'before_send') {
                  return { kind: 'definite_failure', error: error.message }
                }
                return {
                  kind: 'uncertain',
                  error: error instanceof Error ? error.message : 'Uncertain ingress scheduled delivery IPC failure',
                }
              }
            }
            return { kind: 'definite_failure', error: 'No scheduled outbound sender or ingress route IPC is configured' }
          },
          onOccurrenceUpdated: async (occurrence) => {
            await service.syncScheduledOccurrenceDeliveryToArtifact(occurrence)
            if (
              occurrence.ingressKind === 'project_schedule'
              && (
                occurrence.deliveryStatus === 'sent'
                || occurrence.deliveryStatus === 'platform_accepted'
                || occurrence.deliveryStatus === 'suppressed'
                || occurrence.deliveryStatus === 'failed'
                || occurrence.deliveryStatus === 'uncertain'
              )
            ) {
              const kind = occurrence.deliveryStatus === 'suppressed'
                ? 'schedule_suppressed' as const
                : 'schedule_executed' as const
              await projectWorkspaceService.recordScheduledActivity({
                projectCode: occurrence.projectCode,
                kind,
                executionIdentityId: occurrence.executionIdentityId ?? null,
                dispatchId: occurrence.dispatchId ?? occurrence.scheduleRuleId,
                occurrenceKey: occurrence.occurrenceKey,
                summary: `Project schedule ${occurrence.dispatchId ?? occurrence.scheduleRuleId}: exec=${occurrence.executionStatus}, delivery=${occurrence.deliveryStatus}${occurrence.reason ? ` (${occurrence.reason.slice(0, 140)})` : ''}`,
              }).catch(() => undefined)
            }
          },
        },
        {
          sqlitePath,
          projectDispatcherEnabled: adminConfig.projectWorkspace?.projectSchedulerEnabled ?? true,
        },
      )
      service.attachCloudScheduleService(cloudScheduleService)
      service.attachCloudClarificationDeliverySender(async ({
        clarification,
        destinationChatId,
        destinationType,
        idempotencyKey,
        text,
      }) => {
        if (ingressCoordinator !== undefined) {
          try {
            return await ingressCoordinator.dispatchScheduledDelivery({
              tenantId: config.tenantId,
              channel: clarification.channel,
              appId: clarification.appId,
              enterpriseId: clarification.enterpriseId,
              destinationChatId,
              destinationType,
              recipientPersonKey: clarification.askerPersonKey,
              idempotencyKey,
              text,
            })
          } catch (error) {
            if (error instanceof IngressRouteIpcError && error.phase === 'before_send') {
              return { kind: 'definite_failure', error: error.message }
            }
            return {
              kind: 'uncertain',
              error: error instanceof Error ? error.message : 'Uncertain ingress clarification delivery IPC failure',
            }
          }
        }
        return { kind: 'definite_failure', error: 'No clarification outbound ingress route IPC is configured' }
      })
      service.attachCloudGroupAudienceRefresher(
        ingressCoordinator !== undefined
          ? ({ appId, feishuTenantId, chatId }) => ingressCoordinator.fetchGroupAudience({
            tenantId: config.tenantId,
            appId,
            feishuTenantId,
            chatId,
          })
          : undefined,
      )
      const boundCloudSchedules = cloudScheduleService
      const buildPhaseCReadiness = async (): Promise<CloudPhaseCReadinessSnapshot> => {
        const { supportedStandingTeams } = resolveRegisteredCloudInventory(ctx, latestWebReadiness)
        let listenerStatus: Awaited<ReturnType<IngressRouteIpcClient['inspectListenerStatus']>> | undefined
        if (ingressCoordinator !== undefined) {
          try {
            listenerStatus = await ingressCoordinator.inspectListenerStatus(config.tenantId)
          } catch {
            listenerStatus = undefined
          }
        }
        const activeState = boundDeploymentStore.currentActiveState()
        const activeRev = boundDeploymentStore.currentActiveRevision()
        const dispatchTarget = activeRev.manifest?.dispatchTarget
        const schedules = boundCloudSchedules.listSchedules()
        const occurrences = boundCloudSchedules.listOccurrences()
        const feishuConfigured = listenerStatus?.configuredAppId !== null && listenerStatus?.configuredAppId !== undefined
        const feishuState = listenerStatus?.listenerState ?? 'unknown'
        const dingTalkInfo = listenerStatus?.dingTalk
        const dtRoute = cloudDingTalkStore.getRouteConfig()
        const dtParticipants = cloudDingTalkStore.listParticipantGrants({ status: 'active' })
        const dtGroups = cloudDingTalkStore.listGroupRoutes({ enabled: true })
        const dtConfigured = dtRoute !== null || dingTalkInfo !== undefined
        const dtListenerState: 'active' | 'stopped' | 'not_configured' | 'unknown' = dingTalkInfo !== undefined
          ? (dingTalkInfo.connected ? 'active' : 'stopped')
          : (dtRoute !== null ? (dtRoute.enabled ? 'unknown' : 'stopped') : 'not_configured')
        const dtGroupQualified = Boolean(
          dtRoute?.enabled
          && dtRoute.allowGroupOriginalReply
          && (dingTalkInfo === undefined || dingTalkInfo.allowGroupChat !== false),
        )
        const dtProactiveQualified = Boolean(
          dtRoute?.enabled
          && dtRoute.proactiveDeliveryQualified
          && (dingTalkInfo === undefined || dingTalkInfo.proactiveQualified === true),
        )
        return {
          version: 1,
          tenantId: config.tenantId,
          scheduling: {
            mounted: boundCloudSchedules.isMounted(),
            qualified: boundCloudSchedules.isQualified(),
            dispatcherId: boundCloudSchedules.isQualified() ? CLOUD_SCHEDULE_DISPATCHER_ID : null,
            activeScheduleCount: schedules.filter(item => item.state === 'active').length,
            uncertainOccurrenceCount: occurrences.filter(item => item.deliveryStatus === 'uncertain').length,
          },
          standingTeams: {
            provisionerMounted: isReservedProvisioner(ctx.get('agentTeams')),
            toolsMounted: hasTeamToolSuite(ctx),
            qualified: supportedStandingTeams.length > 0,
            supportedTeams: [...supportedStandingTeams],
          },
          workflows: {
            mounted: flowStore !== undefined,
            qualified: flowStore !== undefined,
            supportedWorkflows: flowStore !== undefined ? [...SUPPORTED_CLOUD_WORKFLOWS] : [],
          },
          channels: {
            feishu: {
              configured: feishuConfigured,
              listenerState: feishuState,
              textDmQualified: feishuConfigured && feishuState === 'active',
              groupReplyQualified: feishuConfigured && feishuState === 'active',
              proactiveDeliveryQualified: feishuConfigured && feishuState === 'active',
              attachmentsQualified: feishuConfigured && feishuState === 'active',
              approvalCardsQualified: feishuConfigured && feishuState === 'active',
            },
            dingtalk: {
              configured: dtConfigured,
              clientId: dtRoute?.clientId ?? dingTalkInfo?.clientId ?? null,
              corpId: dtRoute?.corpId ?? dingTalkInfo?.corpId ?? null,
              listenerState: dtListenerState,
              textDmQualified: Boolean(dtRoute?.enabled) || dingTalkInfo?.connected === true,
              groupOriginalReplyQualified: dtGroupQualified,
              proactiveDeliveryQualified: dtProactiveQualified,
              attachmentsStatus: dtRoute?.attachmentsStatus ?? 'pending_qualification',
              approvalCardsStatus: dtRoute?.approvalCardsStatus ?? 'desktop_fallback_only',
              activeParticipantCount: dtParticipants.length,
              boundGroupCount: dtGroups.length,
            },
          },
          activeTarget: {
            revisionId: activeState.activeRevisionId,
            generation: activeState.generation,
            sourceKind: activeRev.manifest?.sourceKind ?? null,
            dispatchKind: dispatchTarget?.kind ?? null,
            targetId: activeRev.manifest?.target.id ?? null,
            targetName: activeRev.manifest?.target.name ?? null,
            workflowId: dispatchTarget?.kind === 'flow' ? dispatchTarget.workflowId : null,
            workflowVersion: dispatchTarget?.kind === 'flow' ? dispatchTarget.workflowVersion : null,
          },
        }
      }
      ctx.effect(() => ctx.on('user-questions/request', async (request, next) => {
        if (request.agent === undefined) return next()
        const pinned = service.resolvePinnedSession(request.agent.session.id, request.agent.session.header.parentSession)
        if (pinned === undefined) return next()
        if (pinned.role === 'team-seat') {
          throw new UserQuestionError('Team seat sessions cannot ask the requester directly', 'BAD_QUESTION')
        }
        const firstQuestion = request.questions[0]
        if (!firstQuestion) {
          throw new UserQuestionError('A follow-up question requires non-empty question text', 'BAD_QUESTION')
        }
        try {
          await service.recordPublishedClarificationQuestion({
            pinned,
            sessionId: request.agent.session.id,
            callId: request.wait?.callId ?? null,
            questionText: firstQuestion.question,
            options: firstQuestion.options?.map(opt => ({
              label: opt.label,
              ...(opt.description !== undefined ? { description: opt.description } : {}),
            })),
            ttlMs: config.clarificationTtlMs,
          })
        } catch (error) {
          if (error instanceof TaskAdmissionError) {
            throw new UserQuestionError(error.message, 'BAD_QUESTION')
          }
          throw error
        }
        throw new UserQuestionError('The follow-up question has been saved and is waiting for the authorized asker', 'ASK_TIMED_OUT')
      }), 'IM published clarification ask_user_question handler')
      ctx.effect(() => ctx.on('user-questions/timed-pending', (pending, next) => {
        const pinned = service.resolvePinnedSession(pending.agent.session.id, pending.agent.session.header.parentSession)
        if (pinned === undefined) return next()
        const saved = cloudClarificationStore.findPendingForTurn({
          deliveryKey: pinned.deliveryKey,
          sessionId: pending.agent.session.id,
          callId: pending.callId,
        })
        if (saved !== undefined) {
          return Promise.resolve({ concludeTurn: true })
        }
        return next()
      }), 'IM published clarification timed-pending conclusion')
      ctx.effect(() => installResidentWebAdapter(ctx, service, boundDeploymentStore, {
        hasStaticTaskAuthorityGrant: pinned => (
          tasks !== undefined
          && pinned.projectCode === tasks.route.projectCode
          && pinned.person !== undefined
          && tasks.roleInProject(pinned.person) !== 'absent'
        ),
      }), 'IM resident public web provider authorization adapter')
      await deploymentStore.reconcilePendingActivation()
      service.applyActiveDeploymentRevision(
        deploymentStore.currentActiveState(),
        deploymentStore.currentActiveRevision(),
      )
      // Resume interrupted published & static checklist Flows before receipt settlement now that deployment grants are live.
      await service.resumePendingFlows()
      await service.settleDurableReceipts()
      await boundCloudSchedules.reconcileStartup()
      await service.reconcileOrgClarificationsStartup()
      await projectWorkspaceService.reconcilePendingAssignments()
      if (adminConfig.adminControlSocketPath !== undefined) {
        adminControlServer = new AdminControlIpcServer(
          adminConfig.adminControlSocketPath,
          config.tenantId,
          deploymentStore,
          adminConfig.adminControlSocketMode,
        )
        await adminControlServer.listen()
      }
      // Resume durable pending/retrying/uncertain publication notifications immediately after startup and on wakes.
      const boundStore = deploymentStore
      const workerAbort = new AbortController()
      notificationWorkerAbort = workerAbort
      let pendingWake: (() => void) | undefined
      wakeNotificationWorker = () => {
        const resolveWake = pendingWake
        pendingWake = undefined
        resolveWake?.()
      }
      const runNotificationPass = async () => {
        try {
          await boundStore.processPendingNotifications()
        } catch (error) {
          if (!workerAbort.signal.aborted) {
            ctx.logger.warn('Cloud publication notification pass failed', error)
          }
        }
      }
      const isWorkerAborted = () => workerAbort.signal.aborted
      await runNotificationPass()
      notificationWorkerPromise = (async () => {
        while (!isWorkerAborted()) {
          await new Promise<void>((resolveWait) => {
            const timer = setTimeout(() => {
              pendingWake = undefined
              resolveWait()
            }, adminConfig.notificationPollIntervalMs)
            const onAbort = () => {
              clearTimeout(timer)
              pendingWake = undefined
              resolveWait()
            }
            workerAbort.signal.addEventListener('abort', onAbort, { once: true })
            pendingWake = () => {
              clearTimeout(timer)
              workerAbort.signal.removeEventListener('abort', onAbort)
              resolveWait()
            }
          })
          if (isWorkerAborted()) break
          await runNotificationPass()
        }
      })()
      adminTlsServer = new ResidentAdminTlsServer({
        host: adminConfig.host,
        port: adminConfig.port,
        certPath: adminConfig.certPath,
        keyPath: adminConfig.keyPath,
        ...(adminConfig.caPath !== undefined ? { caPath: adminConfig.caPath } : {}),
        requireClientCert: adminConfig.requireClientCert,
        requestTimeoutMs: adminConfig.requestTimeoutMs,
        maxControlBodyBytes: adminConfig.maxControlBodyBytes,
        maxStageBodyBytes: adminConfig.maxStageBodyBytes,
        maxConcurrentRequests: adminConfig.maxConcurrentRequests,
        enrollRateLimitWindowMs: adminConfig.enrollRateLimitWindowMs,
        maxEnrollsPerWindow: adminConfig.maxEnrollsPerWindow,
        mutationRateLimitWindowMs: adminConfig.mutationRateLimitWindowMs,
        maxMutationsPerWindow: adminConfig.maxMutationsPerWindow,
      }, deploymentStore, Date.now, new SharedEmployeeChat(
        await facility.open(sharedChatDomain), deploymentStore, () => ctx.get('llm'), adminConfig.sharedChat, workerAbort.signal,
      ), projectPublication, {
        listClarifications: (device, filter) => {
          const member = boundDeploymentStore.listActiveOrgMembers().find(m => m.memberId === device.memberId)
          if (!member) return []
          const personKeys: string[] = []
          if (member.feishuPerson) personKeys.push(personKey(member.feishuPerson))
          for (const dtGrant of cloudDingTalkStore.listParticipantGrants({ status: 'active' })) {
            if (dtGrant.memberId === member.memberId) personKeys.push(dtGrant.personKey)
          }
          return cloudClarificationStore.listClarifications({
            ...filter,
            allowedProjects: member.authorizedProjects,
            askerMemberId: member.memberId,
            ...(personKeys.length > 0 ? { askerPersonKeys: personKeys } : {}),
          })
        },
        answerClarification: (device, input) => {
          const member = boundDeploymentStore.listActiveOrgMembers().find(m => m.memberId === device.memberId)
          const personKeys: string[] = []
          if (member?.feishuPerson) personKeys.push(personKey(member.feishuPerson))
          for (const dtGrant of cloudDingTalkStore.listParticipantGrants({ status: 'active' })) {
            if (dtGrant.memberId === device.memberId) personKeys.push(dtGrant.personKey)
          }
          return service.answerPublishedClarificationFromOrg({
            clarificationId: input.clarificationId,
            answerText: input.answerText,
            memberId: device.memberId,
            ...(personKeys.length > 0 ? { personKeys } : {}),
          })
        },
        getPhaseCReadiness: () => buildPhaseCReadiness(),
        listSchedules: (device, filter) => {
          const member = boundDeploymentStore.listActiveOrgMembers().find(m => m.memberId === device.memberId)
          if (!member) return []
          return boundCloudSchedules.listSchedules({
            ...filter,
            allowedProjects: member.authorizedProjects,
          })
        },
        getSchedule: (device, scheduleRuleId) => {
          const member = boundDeploymentStore.listActiveOrgMembers().find(m => m.memberId === device.memberId)
          const found = boundCloudSchedules.getSchedule(scheduleRuleId)
          if (!found || !member || !member.authorizedProjects.includes(found.schedule.projectCode)) {
            throw new CloudScheduleError('SCHEDULE_NOT_FOUND', 404, `Schedule '${scheduleRuleId}' was not found`)
          }
          return found
        },
        listScheduleOccurrences: (device, filter) => {
          const member = boundDeploymentStore.listActiveOrgMembers().find(m => m.memberId === device.memberId)
          if (!member) return []
          return boundCloudSchedules.listOccurrences({
            ...filter,
            allowedProjects: member.authorizedProjects,
          })
        },
        createSchedule: (actor, input) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, 'Creating schedules requires an SSH-verified admin session')
          }
          return boundCloudSchedules.createSchedule(input, actor.memberId ?? actor.tokenId)
        },
        updateSchedule: (actor, input) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, 'Updating schedules requires an SSH-verified admin session')
          }
          return boundCloudSchedules.updateSchedule(input, actor.memberId ?? actor.tokenId)
        },
        stopSchedule: (actor, input) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, 'Stopping schedules requires an SSH-verified admin session')
          }
          return boundCloudSchedules.stopSchedule(input.scheduleRuleId, actor.memberId ?? actor.tokenId, input.reason)
        },
        triggerSchedule: (actor, input) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, 'Triggering schedules requires an SSH-verified admin session')
          }
          return boundCloudSchedules.triggerNow(input.scheduleRuleId, input.occurrenceAtOverride)
        },
        reconcileScheduleOccurrence: (actor, input) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, 'Reconciling schedule deliveries requires an SSH-verified admin session')
          }
          return boundCloudSchedules.reconcileOccurrence(input, actor.memberId ?? actor.tokenId)
        },
        getTenantScheduleCeilings: (actor) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, 'Inspecting tenant schedule ceilings requires an SSH-verified admin session')
          }
          return boundCloudSchedules.getTenantCeilings()
        },
        setTenantScheduleCeilings: (actor, input) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, 'Updating tenant schedule ceilings requires an SSH-verified admin session')
          }
          return boundCloudSchedules.setTenantCeilings(input, actor.memberId ?? actor.tokenId)
        },
        listProjectIdentities: (actor) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, 'Listing project agent identities requires an SSH-verified admin session')
          }
          return boundCloudSchedules.listProjectIdentities()
        },
        provisionProjectIdentity: (actor, input) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, 'Provisioning project agent identities requires an SSH-verified admin session')
          }
          return boundCloudSchedules.provisionProjectIdentity(input, actor.memberId ?? actor.tokenId)
        },
        rotateProjectIdentity: (actor, input) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, 'Rotating project agent identities requires an SSH-verified admin session')
          }
          return boundCloudSchedules.rotateProjectIdentity(input, actor.memberId ?? actor.tokenId)
        },
        renewProjectIdentity: (actor, input) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, 'Renewing project agent identities requires an SSH-verified admin session')
          }
          return boundCloudSchedules.renewProjectIdentity(input, actor.memberId ?? actor.tokenId)
        },
        disableProjectIdentity: (actor, input) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, 'Disabling project agent identities requires an SSH-verified admin session')
          }
          return boundCloudSchedules.disableProjectIdentity(input, actor.memberId ?? actor.tokenId)
        },
        enableProjectIdentity: (actor, input) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, 'Enabling project agent identities requires an SSH-verified admin session')
          }
          return boundCloudSchedules.enableProjectIdentity(input, actor.memberId ?? actor.tokenId)
        },
        revokeProjectIdentity: (actor, input) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, 'Revoking project agent identities requires an SSH-verified admin session')
          }
          return boundCloudSchedules.revokeProjectIdentity(input, actor.memberId ?? actor.tokenId)
        },
        emergencyDisableSchedule: (actor, input) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, 'Emergency-disabling schedules requires an SSH-verified admin session')
          }
          return boundCloudSchedules.emergencyDisableSchedule(input.scheduleRuleId, actor.memberId ?? actor.tokenId, input.reason)
        },
        listProjectSchedules: (device, input) => {
          const auth = boundDeploymentStore.getAuthorizationResolver().authorizeAccess({
            point: 'project_read',
            caller: {
              kind: 'device',
              tenantId: device.tenantId,
              memberId: device.memberId,
              deviceId: device.deviceId,
              verifiedPerson: device.feishuPerson ?? null,
              isHostAdmin: device.role === 'admin',
            },
            projectCode: input.projectCode,
            requireProjectMembership: true,
          })
          if (!auth.allowed) {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, auth.reason)
          }
          return {
            schedules: boundCloudSchedules.listSchedules({
              projectCode: input.projectCode,
              ownershipKind: 'project_owned',
              ...(input.state !== undefined ? { state: input.state } : {}),
            }),
            identity: boundCloudSchedules.getProjectIdentity(input.projectCode),
            ceilings: boundCloudSchedules.getTenantCeilings(),
            dispatcherEnabled: boundCloudSchedules.isProjectDispatcherEnabled(),
          }
        },
        getProjectSchedule: (device, input) => {
          const auth = boundDeploymentStore.getAuthorizationResolver().authorizeAccess({
            point: 'project_read',
            caller: {
              kind: 'device',
              tenantId: device.tenantId,
              memberId: device.memberId,
              deviceId: device.deviceId,
              verifiedPerson: device.feishuPerson ?? null,
              isHostAdmin: device.role === 'admin',
            },
            projectCode: input.projectCode,
            requireProjectMembership: true,
          })
          if (!auth.allowed) {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, auth.reason)
          }
          const found = boundCloudSchedules.getSchedule(input.scheduleRuleId)
          if (!found || found.schedule.projectCode !== input.projectCode || found.schedule.ownershipKind !== 'project_owned') {
            throw new CloudScheduleError('SCHEDULE_NOT_FOUND', 404, `Project schedule '${input.scheduleRuleId}' was not found`)
          }
          return {
            ...found,
            identity: boundCloudSchedules.getProjectIdentity(input.projectCode),
          }
        },
        listProjectScheduleOccurrences: (device, input) => {
          const auth = boundDeploymentStore.getAuthorizationResolver().authorizeAccess({
            point: 'project_read',
            caller: {
              kind: 'device',
              tenantId: device.tenantId,
              memberId: device.memberId,
              deviceId: device.deviceId,
              verifiedPerson: device.feishuPerson ?? null,
              isHostAdmin: device.role === 'admin',
            },
            projectCode: input.projectCode,
            requireProjectMembership: true,
          })
          if (!auth.allowed) {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, auth.reason)
          }
          return boundCloudSchedules.listOccurrences({
            projectCode: input.projectCode,
            ...(input.scheduleRuleId !== undefined ? { scheduleRuleId: input.scheduleRuleId } : {}),
            ...(input.deliveryStatus !== undefined ? { deliveryStatus: input.deliveryStatus } : {}),
          })
        },
        getProjectScheduleIdentity: (device, projectCode) => {
          const auth = boundDeploymentStore.getAuthorizationResolver().authorizeAccess({
            point: 'project_read',
            caller: {
              kind: 'device',
              tenantId: device.tenantId,
              memberId: device.memberId,
              deviceId: device.deviceId,
              verifiedPerson: device.feishuPerson ?? null,
              isHostAdmin: device.role === 'admin',
            },
            projectCode,
            requireProjectMembership: true,
          })
          if (!auth.allowed) {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, auth.reason)
          }
          return {
            identity: boundCloudSchedules.getProjectIdentity(projectCode),
            ceilings: boundCloudSchedules.getTenantCeilings(),
            dispatcherEnabled: boundCloudSchedules.isProjectDispatcherEnabled(),
          }
        },
        issueProjectScheduleActionChallenge: (device, input) => {
          const mgr = boundDeploymentStore.getAuthorizationResolver().authorizeProjectManager({
            caller: {
              kind: 'device',
              tenantId: device.tenantId,
              memberId: device.memberId,
              deviceId: device.deviceId,
              verifiedPerson: device.feishuPerson ?? null,
              isHostAdmin: device.role === 'admin',
            },
            projectCode: input.projectCode,
          })
          if (!mgr.allowed) {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, `${mgr.code}: ${mgr.reason}`)
          }
          return boundCloudSchedules.issueProjectScheduleActionChallenge({
            projectCode: input.projectCode,
            memberId: device.memberId,
            deviceId: device.deviceId,
            action: input.action,
            payload: input.payload,
          })
        },
        createProjectSchedule: async (device, devicePublicKeyPem, input, rawPayload) => {
          const mgr = boundDeploymentStore.getAuthorizationResolver().authorizeProjectManager({
            caller: {
              kind: 'device',
              tenantId: device.tenantId,
              memberId: device.memberId,
              deviceId: device.deviceId,
              verifiedPerson: device.feishuPerson ?? null,
              isHostAdmin: device.role === 'admin',
            },
            projectCode: input.projectCode,
          })
          if (!mgr.allowed) {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, `${mgr.code}: ${mgr.reason}`)
          }
          await boundCloudSchedules.verifyAndConsumeProjectScheduleActionProof({
            projectCode: input.projectCode,
            memberId: device.memberId,
            deviceId: device.deviceId,
            devicePublicKeyPem,
            action: 'create_project_schedule',
            payload: rawPayload,
            actionProof: input.actionProof,
          })
          return boundCloudSchedules.createProjectSchedule(input, device.memberId)
        },
        updateProjectSchedule: async (device, devicePublicKeyPem, input, rawPayload) => {
          const mgr = boundDeploymentStore.getAuthorizationResolver().authorizeProjectManager({
            caller: {
              kind: 'device',
              tenantId: device.tenantId,
              memberId: device.memberId,
              deviceId: device.deviceId,
              verifiedPerson: device.feishuPerson ?? null,
              isHostAdmin: device.role === 'admin',
            },
            projectCode: input.projectCode,
          })
          if (!mgr.allowed) {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, `${mgr.code}: ${mgr.reason}`)
          }
          await boundCloudSchedules.verifyAndConsumeProjectScheduleActionProof({
            projectCode: input.projectCode,
            memberId: device.memberId,
            deviceId: device.deviceId,
            devicePublicKeyPem,
            action: 'update_project_schedule',
            payload: rawPayload,
            actionProof: input.actionProof,
          })
          return boundCloudSchedules.updateProjectSchedule(input, device.memberId)
        },
        stopProjectSchedule: async (device, devicePublicKeyPem, input, rawPayload) => {
          const mgr = boundDeploymentStore.getAuthorizationResolver().authorizeProjectManager({
            caller: {
              kind: 'device',
              tenantId: device.tenantId,
              memberId: device.memberId,
              deviceId: device.deviceId,
              verifiedPerson: device.feishuPerson ?? null,
              isHostAdmin: device.role === 'admin',
            },
            projectCode: input.projectCode,
          })
          if (!mgr.allowed) {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, `${mgr.code}: ${mgr.reason}`)
          }
          await boundCloudSchedules.verifyAndConsumeProjectScheduleActionProof({
            projectCode: input.projectCode,
            memberId: device.memberId,
            deviceId: device.deviceId,
            devicePublicKeyPem,
            action: 'stop_project_schedule',
            payload: rawPayload,
            actionProof: input.actionProof,
          })
          return boundCloudSchedules.stopProjectSchedule(input.scheduleRuleId, input.projectCode, device.memberId, input.reason)
        },
        triggerProjectSchedule: async (device, devicePublicKeyPem, input, rawPayload) => {
          const mgr = boundDeploymentStore.getAuthorizationResolver().authorizeProjectManager({
            caller: {
              kind: 'device',
              tenantId: device.tenantId,
              memberId: device.memberId,
              deviceId: device.deviceId,
              verifiedPerson: device.feishuPerson ?? null,
              isHostAdmin: device.role === 'admin',
            },
            projectCode: input.projectCode,
          })
          if (!mgr.allowed) {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, `${mgr.code}: ${mgr.reason}`)
          }
          await boundCloudSchedules.verifyAndConsumeProjectScheduleActionProof({
            projectCode: input.projectCode,
            memberId: device.memberId,
            deviceId: device.deviceId,
            devicePublicKeyPem,
            action: 'trigger_project_schedule',
            payload: rawPayload,
            actionProof: input.actionProof,
          })
          return boundCloudSchedules.triggerProjectScheduleNow(
            input.scheduleRuleId,
            input.projectCode,
            input.occurrenceAtOverride,
          )
        },
        reconcileProjectScheduleOccurrence: async (device, devicePublicKeyPem, input, rawPayload) => {
          const mgr = boundDeploymentStore.getAuthorizationResolver().authorizeProjectManager({
            caller: {
              kind: 'device',
              tenantId: device.tenantId,
              memberId: device.memberId,
              deviceId: device.deviceId,
              verifiedPerson: device.feishuPerson ?? null,
              isHostAdmin: device.role === 'admin',
            },
            projectCode: input.projectCode,
          })
          if (!mgr.allowed) {
            throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, `${mgr.code}: ${mgr.reason}`)
          }
          await boundCloudSchedules.verifyAndConsumeProjectScheduleActionProof({
            projectCode: input.projectCode,
            memberId: device.memberId,
            deviceId: device.deviceId,
            devicePublicKeyPem,
            action: 'reconcile_project_schedule',
            payload: rawPayload,
            actionProof: input.actionProof,
          })
          return boundCloudSchedules.reconcileProjectOccurrence(
            { occurrenceKey: input.occurrenceKey, action: input.action, ...(input.note !== undefined ? { note: input.note } : {}) },
            input.projectCode,
            device.memberId,
          )
        },
        getDingTalkStatus: async (device) => {
          const member = boundDeploymentStore.listActiveOrgMembers().find(m => m.memberId === device.memberId)
          const allowed = new Set(member?.authorizedProjects ?? [])
          const readiness = await buildPhaseCReadiness()
          return {
            routeConfig: cloudDingTalkStore.getRouteConfig(),
            listenerState: readiness.channels.dingtalk.listenerState,
            proactiveQualified: readiness.channels.dingtalk.proactiveDeliveryQualified,
            participants: cloudDingTalkStore.listParticipantGrants().filter(grant => allowed.has(grant.projectCode)),
            groupRoutes: cloudDingTalkStore.listGroupRoutes().filter(route => allowed.has(route.projectCode)),
          }
        },
        configureDingTalkRoute: (actor, input) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudDingTalkError('PROJECT_NOT_AUTHORIZED', 403, 'Configuring DingTalk route requires an SSH-verified admin session')
          }
          return cloudDingTalkStore.configureRoute(input, actor.memberId ?? actor.tokenId)
        },
        beginDingTalkParticipant: (actor, input) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudDingTalkError('PROJECT_NOT_AUTHORIZED', 403, 'DingTalk participant verification requires an SSH-verified admin session')
          }
          return cloudDingTalkStore.beginMemberChallenge(input, actor.memberId ?? actor.tokenId)
        },
        getDingTalkParticipantStatus: (actor, challengeId) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudDingTalkError('PROJECT_NOT_AUTHORIZED', 403, 'DingTalk participant status requires an SSH-verified admin session')
          }
          return cloudDingTalkStore.getMemberChallengeStatus(challengeId)
        },
        cancelDingTalkParticipant: (actor, challengeId) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudDingTalkError('PROJECT_NOT_AUTHORIZED', 403, 'Cancelling DingTalk challenge requires an SSH-verified admin session')
          }
          return cloudDingTalkStore.cancelMemberChallenge(challengeId)
        },
        confirmDingTalkParticipant: async (actor, challengeId) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudDingTalkError('PROJECT_NOT_AUTHORIZED', 403, 'Confirming DingTalk participant requires an SSH-verified admin session')
          }
          const confirmed = await cloudDingTalkStore.confirmMemberChallenge(challengeId, actor.memberId ?? actor.tokenId)
          if (ingressCoordinator !== undefined && config.operatorIds[0] !== undefined) {
            await ingressCoordinator.activateParticipantDmBinding({
              tenantId: config.tenantId,
              operatorId: config.operatorIds[0],
              provider: 'dingtalk',
              appId: confirmed.grant.clientId,
              feishuTenantId: confirmed.grant.corpId,
              dmChatId: confirmed.grant.conversationId,
              senderId: confirmed.grant.senderId,
              senderFamily: 'user_id',
              authorizedAt: confirmed.grant.confirmedAt,
            })
          }
          return confirmed
        },
        revokeDingTalkParticipant: async (actor, input) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudDingTalkError('PROJECT_NOT_AUTHORIZED', 403, 'Revoking DingTalk participant requires an SSH-verified admin session')
          }
          const revoked = await cloudDingTalkStore.revokeMemberGrant(input.grantId, actor.memberId ?? actor.tokenId, input.reason)
          if (ingressCoordinator !== undefined) {
            await ingressCoordinator.revokeParticipantDmBinding({
              tenantId: config.tenantId,
              bindingKey: revoked.bindingKey,
            }).catch(() => undefined)
          }
          return revoked
        },
        beginDingTalkGroupBinding: (actor, input) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudDingTalkError('PROJECT_NOT_AUTHORIZED', 403, 'DingTalk group binding requires an SSH-verified admin session')
          }
          return cloudDingTalkStore.beginGroupChallenge(input, actor.memberId ?? actor.tokenId)
        },
        getDingTalkGroupBindingStatus: (actor, challengeId) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudDingTalkError('PROJECT_NOT_AUTHORIZED', 403, 'DingTalk group challenge status requires an SSH-verified admin session')
          }
          return cloudDingTalkStore.getGroupChallengeStatus(challengeId)
        },
        cancelDingTalkGroupBinding: (actor, challengeId) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudDingTalkError('PROJECT_NOT_AUTHORIZED', 403, 'Cancelling DingTalk group challenge requires an SSH-verified admin session')
          }
          return cloudDingTalkStore.cancelGroupChallenge(challengeId)
        },
        confirmDingTalkGroupBinding: async (actor, challengeId) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudDingTalkError('PROJECT_NOT_AUTHORIZED', 403, 'Confirming DingTalk group binding requires an SSH-verified admin session')
          }
          const confirmed = await cloudDingTalkStore.confirmGroupChallenge(challengeId, actor.memberId ?? actor.tokenId)
          if (ingressCoordinator !== undefined) {
            await ingressCoordinator.syncDingTalkGroupRoute({
              tenantId: config.tenantId,
              action: 'activate',
              routeId: confirmed.route.routeId,
              clientId: confirmed.route.clientId,
              corpId: confirmed.route.corpId,
              conversationId: confirmed.route.conversationId,
              projectCode: confirmed.route.projectCode,
              recipientPolicy: confirmed.route.recipientPolicy,
              groupReadable: confirmed.route.groupReadable,
            })
          }
          return confirmed
        },
        revokeDingTalkGroupRoute: async (actor, routeId) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudDingTalkError('PROJECT_NOT_AUTHORIZED', 403, 'Revoking DingTalk group route requires an SSH-verified admin session')
          }
          const revoked = await cloudDingTalkStore.revokeGroupRoute(routeId, actor.memberId ?? actor.tokenId)
          if (ingressCoordinator !== undefined) {
            await ingressCoordinator.syncDingTalkGroupRoute({
              tenantId: config.tenantId,
              action: 'revoke',
              routeId: revoked.routeId,
              clientId: revoked.clientId,
              corpId: revoked.corpId,
              conversationId: revoked.conversationId,
              projectCode: revoked.projectCode,
              recipientPolicy: revoked.recipientPolicy,
              groupReadable: revoked.groupReadable,
            }).catch(() => undefined)
          }
          return revoked
        },
      }, {
        getPhaseDReadiness: options => cloudConnectorService.buildReadinessSnapshot({
          readToolRegistered: ctx.tools.get(FEISHU_BASE_GET_RECORD_TOOL) !== undefined,
          prepareWriteToolRegistered: ctx.tools.get(FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL) !== undefined,
          callerMemberId: options.callerMemberId,
          authorizedProjects: options.authorizedProjects,
        }),
        listResources: (device, filter) => Promise.resolve(cloudConnectorService.listResources({
          ...(filter.projectCode !== undefined ? { projectCode: filter.projectCode } : {}),
          authorizedProjects: device.authorizedProjects,
        })),
        previewResource: (device, resourceId) => cloudConnectorService.readConfiguredRecord({
          resourceId,
          memberId: device.memberId,
          actorDeviceId: device.deviceId,
        }),
        prepareWrite: (device, input) => cloudConnectorService.prepareWrite({
          resourceId: input.resourceId,
          memberId: device.memberId,
          actorDeviceId: device.deviceId,
          proposedValue: input.proposedValue,
          reason: input.reason,
          clientRequestId: input.clientRequestId,
          audience: input.audience,
        }),
        listWrites: (device, filter) => cloudConnectorService.listWrites({
          ...(filter.projectCode !== undefined ? { projectCode: filter.projectCode } : {}),
          authorizedProjects: device.authorizedProjects,
          ...(filter.resourceId !== undefined ? { resourceId: filter.resourceId } : {}),
          ...(filter.taskId !== undefined ? { taskId: filter.taskId } : {}),
          ...(filter.state !== undefined ? { state: filter.state } : {}),
        }),
        getWrite: async (device, writeId) => {
          const write = await cloudConnectorService.getWrite(writeId)
          if (write === undefined || !device.authorizedProjects.includes(write.projectCode)) {
            throw new CloudConnectorError(404, 'WRITE_NOT_FOUND', `Connector write '${writeId}' does not exist`)
          }
          const audit = cloudConnectorService.listAuditEntries(200).filter(entry => entry.writeId === writeId)
          return { write, audit }
        },
        issueWriteChallenge: (device, input) => cloudConnectorService.issueActionChallenge({
          writeId: input.writeId,
          action: input.action,
          expectedBindingDigest: input.expectedBindingDigest,
          deviceId: device.deviceId,
          memberId: device.memberId,
        }),
        decideWrite: (_device, input) => cloudConnectorService.decideWrite(input),
        executeWrite: (device, input) => cloudConnectorService.executeWrite({
          writeId: input.writeId,
          actorMemberId: device.memberId,
          actorDeviceId: device.deviceId,
          expectedBindingDigest: input.expectedBindingDigest,
        }),
        reconcileWrite: (_device, input) => cloudConnectorService.reconcileWrite(input),
        enrollResource: (actor, input) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudConnectorError(403, 'UNAUTHORIZED_MEMBER', 'Enrolling connector resources requires an SSH-verified admin session')
          }
          if (!actor.authorizedProjects.includes(input.projectCode)) {
            throw new CloudConnectorError(403, 'UNAUTHORIZED_MEMBER', `Administrator is not authorized for project '${input.projectCode}'`)
          }
          return cloudConnectorService.enrollResource(input, actor.memberId ?? actor.tokenId)
        },
        revokeResource: (actor, input) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudConnectorError(403, 'UNAUTHORIZED_MEMBER', 'Revoking connector resources requires an SSH-verified admin session')
          }
          return cloudConnectorService.revokeResource(input.resourceId, actor.memberId ?? actor.tokenId, input.reason)
        },
        disableConnectorCapability: (actor, input) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudConnectorError(403, 'UNAUTHORIZED_MEMBER', 'Disabling connector capabilities requires an SSH-verified admin session')
          }
          return cloudConnectorService.disableConnectorCapability(input, actor.memberId ?? actor.tokenId)
        },
        bindCredential: (actor, input) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudConnectorError(403, 'UNAUTHORIZED_MEMBER', 'Binding connector credentials requires an SSH-verified admin session')
          }
          if (input.kind === 'delegated_user_token') {
            return cloudConnectorService.bindDelegatedUserCredential(input, actor.memberId ?? actor.tokenId)
          }
          return cloudConnectorService.bindGatewayCredential(input, actor.memberId ?? actor.tokenId)
        },
        revokeCredential: (actor, input) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudConnectorError(403, 'UNAUTHORIZED_MEMBER', 'Revoking connector credentials requires an SSH-verified admin session')
          }
          return cloudConnectorService.revokeCredential(input, actor.memberId ?? actor.tokenId)
        },
        listAudit: (actor) => {
          if (actor.authKind !== 'ssh_session') {
            throw new CloudConnectorError(403, 'UNAUTHORIZED_MEMBER', 'Inspecting connector audit requires an SSH-verified admin session')
          }
          return cloudConnectorService.listAuditEntries(100)
        },
      }, projectWorkspaceService)
      const adminAddress = await adminTlsServer.listen()
      ctx.provide('imCloudDeployment', deploymentStore)
      ctx.provide('imCloudArtifacts', artifactStore)
      ctx.provide('imCloudProjectPublication', projectPublication)
      ctx.provide('imCloudConversations', cloudConversationStore)
      ctx.provide('imCloudClarifications', cloudClarificationStore)
      ctx.provide('imCloudSchedules', boundCloudSchedules)
      ctx.provide('imCloudDingTalk', cloudDingTalkStore)
      ctx.provide('imCloudConnectors', cloudConnectorService)
      ctx.provide('imCloudProjectWorkspace', projectWorkspaceService)
      ctx.provide('imAdminTlsAddress', adminAddress)
    }
    if ((config.publication !== undefined && tasks !== undefined && teamExecution !== undefined) || deploymentStore !== undefined) {
      const publicationService = new RuntimePublicationService({
        tenantId: parseTargetTenantId(config.tenantId),
        domain: await facility.open(textPublicationDomainSpec),
        ...(config.publication !== undefined ? { config: config.publication } : {}),
        ...(tasks !== undefined ? { tasks } : {}),
        ...(teamExecution !== undefined ? { teams: teamExecution } : {}),
        ...(deploymentStore !== undefined ? { cloudDeployment: deploymentStore } : {}),
        receipts,
        ...(resolvedDmBindingAuthority !== undefined ? { dmBindingAuthority: resolvedDmBindingAuthority } : {}),
      })
      await publicationService.reconcileStartup()
      service.attachPublicationService(publicationService)
    }
    const ipcConfig = { expectedTenantId: config.tenantId, expectedWorkspaceId: config.workspaceId,
      handshakeTimeoutMs: config.handshakeTimeoutMs,
      operationTimeoutMs: config.requestTimeoutMs, shutdownTimeoutMs: config.shutdownTimeoutMs,
      maxFrameBytes: config.maxFrameBytes, maxActiveOperations: config.maxActiveOperations,
      maxBufferedBytes: config.maxBufferedBytes }
    if (config.useSystemdStdio && appExit && appReady) {
      let exitActive = true
      let cancelReady = (): void => {}
      ctx.effect(() => () => { exitActive = false; cancelReady() }, 'IM stdio completion exit')
      session = new TenantIpcSession(process.stdin, process.stdout, ipcConfig, handler,
        () => service.handleClientDisconnected())
      void session.done.then(() => {
        if (exitActive) cancelReady = appReady.onReady(() => { appExit(0) })
      }, (error: unknown) => {
        ctx.logger.error('IM runtime transport shutdown failed', error)
        emitFatalDiagnostic('im-runtime', 'IM runtime transport shutdown failed', error)
        if (exitActive) cancelReady = appReady.onReady(() => { appExit(1) })
      })
    } else if (config.systemdListenFd) {
      // The descriptor is already the protected listening socket; this process must not rebind it.
      server = new TenantIpcServer({ ...ipcConfig, listeningFd: readSystemdListeningFd(), releaseOnDisconnect: true }, undefined, handler)
      await server.listen()
    } else if (config.socketPath) {
      server = new TenantIpcServer({ ...ipcConfig, socketPath: config.socketPath,
        ...(config.resident ? { releaseOnDisconnect: true } : {}) }, undefined, handler)
      await server.listen()
    }
    // Provide imRuntimeHandler before imRuntime so plugins injecting imRuntime observe the interaction handler on activation.
    ctx.provide('imRuntimeHandler', handler)
    ctx.provide('imRuntime', service)
  } catch (error) {
    emitFatalDiagnostic('im-runtime', 'IM runtime startup failed', error)
    try { await cleanup() } catch (cleanupError) { throw new AggregateError([error, cleanupError], 'IM runtime startup failed') }
    throw error
  }
}

function teamRoster(
  team: {
    readonly teamId: SupportedStandingTeamId
    readonly displayName?: string | undefined
    readonly aliases?: readonly string[] | undefined
    readonly workspaceId: string
    readonly groupChatId: string
    readonly leadRoute: TeamRosterConfig['leadRoute']
    readonly seatRoutes: TeamRosterConfig['seatRoutes']
    readonly participantChats: TeamRosterConfig['participantChats']
  },
  boundPerson: string, chatId: string, audienceMode: 'ingress' | 'file',
): TeamRosterConfig {
  return {
    teamId: team.teamId,
    ...(team.displayName !== undefined ? { displayName: team.displayName } : {}),
    ...(team.aliases !== undefined ? { aliases: team.aliases } : {}),
    workspaceId: team.workspaceId, groupChatId: team.groupChatId, leadRoute: team.leadRoute,
    seatRoutes: team.seatRoutes, boundDm: { personKey: boundPerson, chatId },
    participantChats: team.participantChats, audienceMode,
  }
}

function applyPinnedToolRestrictions(
  rootTools: Context['tools'],
  tools: Context['tools'],
  pinned: PinnedSessionExecution,
): void {
  const globalCeiling: readonly string[] = pinned.role === 'team-seat'
    ? ['read', 'write', 'edit', ...PROJECT_MATERIAL_TOOLS, ...OPTIONAL_PROJECT_TOOLS]
    : pinned.role === 'team-lead'
      ? [...PRIVATE_PILOT_TOOLS, ...PROJECT_MATERIAL_TOOLS, ...OPTIONAL_PROJECT_TOOLS]
      : [...PRIVATE_PILOT_TOOLS, ...OPTIONAL_WEB_TOOLS, ...PROJECT_MATERIAL_TOOLS, ...OPTIONAL_CONNECTOR_TOOLS, ...OPTIONAL_PROJECT_TOOLS]
  const globalAllowed = [...pinned.allowedTools].filter(
    name => globalCeiling.includes(name) && rootTools.get(name) !== undefined,
  )
  if (globalAllowed.length > 0 || rootTools.schemas().length > 0) {
    tools.restrict({ allow: globalAllowed })
  }
  tools.guard(call => (
    pinned.allowedTools.has(call.name)
      ? undefined
      : `Tool ${call.name} is not allowed by pinned revision '${pinned.revisionId}'`
  ))
}

function hasTeamToolSuite(ctx: Context): boolean {
  if (TEAM_LEAD_PILOT_TOOLS.every(toolName => ctx.tools.get(toolName) !== undefined)) return true
  for (const runtime of ctx.registry.values()) {
    if (runtime.name === 'tool-agent-team' && runtime.fibers.length > 0) return true
  }
  return false
}

function resolveRegisteredCloudInventory(
  ctx: Context,
  webReadiness: Awaited<ReturnType<typeof inspectResidentWebReadiness>>,
): {
  readonly installedTools: readonly string[]
  readonly supportedStandingTeams: readonly SupportedStandingTeamId[]
} {
  const installed = new Set<string>()
  for (const toolName of PRIVATE_PILOT_TOOLS) {
    if (ctx.tools.get(toolName) !== undefined) installed.add(toolName)
  }
  for (const toolName of PROJECT_MATERIAL_TOOLS) {
    if (ctx.tools.get(toolName) !== undefined) installed.add(toolName)
  }
  for (const toolName of OPTIONAL_CONNECTOR_TOOLS) {
    if (ctx.tools.get(toolName) !== undefined) installed.add(toolName)
  }
  for (const toolName of OPTIONAL_PROJECT_TOOLS) {
    if (ctx.tools.get(toolName) !== undefined) installed.add(toolName)
  }
  if (ctx.tools.get('web_search') !== undefined && webReadiness.search.ready) {
    installed.add('web_search')
  }
  if (ctx.tools.get('web_fetch') !== undefined && webReadiness.fetch.ready) {
    installed.add('web_fetch')
  }
  const hasFileBasics = installed.has('read') && installed.has('write') && installed.has('edit')
  const teamQualified = isReservedProvisioner(ctx.get('agentTeams')) && hasFileBasics && hasTeamToolSuite(ctx)
  if (teamQualified) {
    for (const toolName of TEAM_LEAD_PILOT_TOOLS) installed.add(toolName)
    for (const toolName of TEAM_SEAT_PILOT_TOOLS) installed.add(toolName)
  } else {
    for (const toolName of [...TEAM_LEAD_PILOT_TOOLS, ...TEAM_SEAT_PILOT_TOOLS]) {
      if (ctx.tools.get(toolName) !== undefined) installed.add(toolName)
    }
  }
  return {
    installedTools: [...installed],
    supportedStandingTeams: teamQualified ? [...SUPPORTED_STANDING_TEAM_IDS] : [],
  }
}

interface ReservedProvisioner {
  provisionReservedRoster(
    caller: NonNullable<ReturnType<Context['agents']['get']>>,
    request: {
      readonly squadId: SupportedStandingTeamId
      readonly seats: readonly {
        readonly name: string
        readonly provider: string
        readonly model: string
        readonly prompt?: string | undefined
      }[]
      readonly onSeatSpawned?: (seat: { readonly name: string; readonly sessionId: string }) => Promise<void>
    },
  ): Promise<readonly { readonly name: string; readonly sessionId: string }[]>
  readPersistedTeamView?(leadSessionId: ReturnType<typeof SessionId>): Promise<TeamRoomProjection | undefined>
  listMembers?(caller: NonNullable<ReturnType<Context['agents']['get']>>): readonly {
    readonly id: string
    readonly role: 'lead' | 'teammate'
    readonly status: 'running' | 'inactive' | 'provisioning' | 'failed'
  }[]
}

async function readLiveTeamRoom(ctx: Context, leadSessionId: string): Promise<TeamRoomProjection | undefined> {
  const value: unknown = ctx.get('agentTeams')
  if (!isReservedProvisioner(value) || typeof value.readPersistedTeamView !== 'function') return undefined
  return value.readPersistedTeamView(SessionId(leadSessionId))
}

function reservedProvisioner(ctx: Context): ReservedProvisioner {
  const value: unknown = ctx.get('agentTeams')
  if (!isReservedProvisioner(value)) throw new Error('Standing team provisioner is not available')
  return value
}

function seatSessionIdsFor(ctx: Context, leadSessionId: string, recordedSeatIds: readonly string[]): string[] {
  const ids = new Set<string>(recordedSeatIds)
  for (const agent of ctx.agents.list()) {
    if (agent.session.header.parentSession === leadSessionId) ids.add(agent.session.id)
  }
  return [...ids]
}

async function waitForTeamSeatsSettled(
  ctx: Context,
  leadSessionId: string,
  recordedSeatIds: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  let stableChecks = 0
  while (true) {
    signal?.throwIfAborted()
    const seatIds = seatSessionIdsFor(ctx, leadSessionId, recordedSeatIds)
    const agentsIdle = seatIds.every((id) => {
      const agent = ctx.agents.get(SessionId(id))
      return agent === undefined || agent.status === 'idle'
    })
    const lead = ctx.agents.get(SessionId(leadSessionId))
    const teamService: unknown = ctx.get('agentTeams')
    const members = lead !== undefined && isReservedProvisioner(teamService) && typeof teamService.listMembers === 'function'
      ? teamService.listMembers(lead)
      : []
    const membersSettled = !members.some(member => member.role === 'teammate'
      && (member.status === 'running' || member.status === 'provisioning'))
    const leadIdle = lead === undefined || lead.status === 'idle'
    if (agentsIdle && membersSettled && leadIdle) {
      stableChecks += 1
      if (stableChecks >= 2) return true
    } else {
      stableChecks = 0
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) return false
    await delay(Math.min(25, remaining), undefined, signal ? { signal } : undefined)
  }
}

function isReservedProvisioner(value: unknown): value is ReservedProvisioner {
  return typeof value === 'object' && value !== null && 'provisionReservedRoster' in value
    && typeof value.provisionReservedRoster === 'function'
}

async function privateRoutes(
  ctx: Context, provider: TenantAgentSessionProvider, domain: Domain<typeof clarificationDomainSpec>,
  publishRoot: string, clarificationTtlMs: number,
): Promise<PrivateRouteServices> {
  const conversationDirectory = join(publishRoot, 'conversations')
  await mkdir(conversationDirectory, { recursive: true, mode: 0o700 })
  const clarifications = new ClarificationStore(domain)
  return {
    clarifications, conversationDirectory, clarificationTtlMs,
    recall: (sessionIds, query) => recallExcerpt(sessionIds, query, async (sessionId) => {
      const log = await provider.readSessionLog(SessionId(sessionId))
      return log ? linesFromEvents(log.events) : []
    }, sessionEventSearch(ctx)),
  }
}

interface EventSearch {
  searchEvents(request: {
    sessionId: ReturnType<typeof SessionId>
    query: string
    limit: number
  }): Promise<unknown>
}

function sessionEventSearch(ctx: Context): ((sessionId: string, query: string) => Promise<string | undefined>) | undefined {
  const value: unknown = ctx.get('sessionQuery')
  if (!isEventSearch(value)) return undefined
  return async (sessionId, query) => snippetOf(await value.searchEvents({
    sessionId: SessionId(sessionId), query, limit: 1,
  }))
}

function isEventSearch(value: unknown): value is EventSearch {
  return typeof value === 'object' && value !== null && 'searchEvents' in value && typeof value.searchEvents === 'function'
}

function snippetOf(page: unknown): string | undefined {
  if (typeof page !== 'object' || page === null || !('items' in page) || !Array.isArray(page.items)) return undefined
  const first: unknown = page.items[0]
  if (typeof first !== 'object' || first === null || !('snippet' in first) || typeof first.snippet !== 'string') return undefined
  return first.snippet.slice(0, 180)
}

/** Profile lookup used to select the configured assistant. The registry plugin supplies the service. */
interface AssistantCatalog {
  /** Loads the catalog before returning. A sync lookup can miss a profile that is already on disk. */
  getProfile(id: string): Promise<{ readonly deletedAt?: number; readonly archivedAt?: number } | undefined>
  getConversationBySession(sessionId: string): Promise<{ readonly profileId: string } | undefined>
  createConversation(profileId: string, rootSessionId: string, options?: { readonly cwd?: string }): Promise<unknown>
  /** Effective tool allow-list for one bound session. Absent when this catalog does not publish one. */
  getEffectiveCapabilities?(sessionId: string): { readonly allowedTools?: ReadonlySet<string> | undefined }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Present when the assistant registry plugin is loaded. */
    assistants?: AssistantCatalog
  }
  interface Events {
    /**
     * Decide whether and which scoped Team tools may be installed on one Agent.
     * @mode bail
     * @param agent - Newly created Agent candidate.
     */
    'agent-teams/scoped-tools-policy'(agent: {
      readonly session: { readonly id: string; readonly header: { readonly parentSession?: string } }
    }): {
      readonly enabled: boolean
      readonly allowedTools?: ReadonlySet<string> | undefined
    } | undefined
  }
}

function assistantCatalog(ctx: Context): AssistantCatalog | undefined {
  // The registry is optional. Injecting it would stop a profile that does not load the plugin.
  const value: unknown = ctx.get('assistants')
  return isAssistantCatalog(value) ? value : undefined
}

function isAssistantCatalog(value: unknown): value is AssistantCatalog {
  return typeof value === 'object' && value !== null
    && 'getProfile' in value && 'getConversationBySession' in value && 'createConversation' in value
}

const saveDeliverableArgsSchema = z.object({
  kind: artifactKindSchema,
  title: z.string().trim().min(1).max(256),
  fileName: z.string().trim().min(1).max(200),
  content: z.string(),
  mimeType: z.string().trim().min(1).max(128).optional(),
  sourceRefs: z.array(z.string().trim().min(1).max(512)).max(64).optional(),
}).strict()

function registerPhaseBResidentTools(
  ctx: Context,
  service: TenantRuntimeService,
  deploymentStore: CloudDeploymentStore,
  artifactStore: CloudArtifactStore,
): void {
  const resolvePinnedForExec = (
    exec: {
      readonly agent?: {
        readonly session: { readonly id: string; readonly header: { readonly parentSession?: string } }
      } | undefined
    },
  ): PinnedSessionExecution => {
    const sessionId = exec.agent?.session.id
    const parentId = exec.agent?.session.header.parentSession
    const pinned = sessionId !== undefined ? service.resolvePinnedSession(sessionId, parentId) : undefined
    if (!pinned) {
      throw new TaskAdmissionError('insufficient-identity', 'No pinned published session found for this tool call')
    }
    return pinned
  }

  ctx.effect(() => ctx.tools.register(defineTool({
    name: PROJECT_MATERIAL_SEARCH_TOOL,
    description: 'Search only the approved, readable pinned project material for this task after verifying current grants. Returns file SHA-256 digests and exact line references.',
    parameters: {
      query: {
        type: 'string',
        required: true,
        description: 'Search keywords or phrase to locate inside approved project material.',
      },
      maxResults: {
        type: 'number',
        description: 'Maximum matched excerpts to return (1-20).',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const pinned = resolvePinnedForExec(exec)
      const parsed = projectMaterialSearchArgsSchema.parse(args)
      const revision = deploymentStore.getRevision(pinned.revisionId)
      const expectedDigests = new Map<string, string>(
        (revision?.manifest?.files ?? []).map(file => [file.relativePath, file.sha256]),
      )
      const result = await searchPinnedProjectMaterial({
        paths: {
          snapshotPath: pinned.snapshotPath,
          draftPath: pinned.draftPath,
          cwd: pinned.snapshotPath,
          readableSnapshotFiles: pinned.readableSnapshotFiles,
        },
        projectCode: pinned.projectCode,
        snapshotVersion: pinned.snapshotVersion,
        audience: pinned.audience,
        query: parsed.query,
        maxResults: parsed.maxResults,
        expectedFileDigests: expectedDigests,
        verifyLiveAccess: () => Promise.resolve(service.verifyLivePinnedTaskAccess(pinned)),
      })
      if (result.citedFiles.length > 0) {
        const digestMap: Record<string, string> = {}
        for (const cited of result.citedFiles) {
          digestMap[cited.relativePath] = cited.fileSha256
        }
        await artifactStore.recordTaskSourceCitations(
          pinned.taskId,
          result.citedFiles.map(item => item.relativePath),
          digestMap,
        )
      }
      return JSON.stringify(result, null, 2)
    },
  })), 'IM resident project_material_search tool')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: SAVE_TASK_DELIVERABLE_TOOL,
    description: 'Create and seal an immutable versioned draft, report, checklist, or table deliverable attributed to this task and revision.',
    parameters: {
      kind: {
        type: 'string',
        required: true,
        description: 'Deliverable kind: draft, report, checklist, or table.',
      },
      title: {
        type: 'string',
        required: true,
        description: 'Human-readable deliverable title.',
      },
      fileName: {
        type: 'string',
        required: true,
        description: 'Safe output filename inside the private task draft (e.g., report.md, checklist.md, summary.csv).',
      },
      content: {
        type: 'string',
        required: true,
        description: 'UTF-8 deliverable body.',
      },
      mimeType: {
        type: 'string',
        description: 'Optional MIME type (defaults from file extension).',
      },
      sourceRefs: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional snapshot-relative project files cited by this deliverable.',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const pinned = resolvePinnedForExec(exec)
      const access = service.verifyLivePinnedTaskAccess(pinned)
      if (!access.allowed) {
        throw new TaskAdmissionError('revoked', access.reason)
      }
      const parsed = saveDeliverableArgsSchema.parse(args)
      const confinedDest = await confineTaskPath(
        {
          snapshotPath: pinned.snapshotPath,
          draftPath: pinned.draftPath,
          cwd: pinned.draftPath,
          readableSnapshotFiles: pinned.readableSnapshotFiles,
        },
        parsed.fileName,
        'write',
      )
      const bytes = Buffer.from(parsed.content, 'utf8')
      await writeFile(confinedDest, bytes, { mode: 0o600 })
      const taskRecord = artifactStore.getTask(pinned.taskId)
      const combinedSourceRefs = [...new Set([
        ...(taskRecord?.sourceRefs ?? []),
        ...(parsed.sourceRefs ?? []),
      ])]
      const mimeType = parsed.mimeType ?? (
        parsed.fileName.toLowerCase().endsWith('.csv')
          ? 'text/csv'
          : parsed.fileName.toLowerCase().endsWith('.md')
            ? 'text/markdown'
            : 'text/plain'
      )
      const sealed = await artifactStore.sealArtifactVersion({
        tenantId: deploymentStore.currentActiveState().tenantId,
        projectCode: pinned.projectCode,
        taskId: pinned.taskId,
        deliveryKey: pinned.deliveryKey,
        employeeId: pinned.employeeId,
        revisionId: pinned.revisionId,
        generation: pinned.generation,
        snapshotVersion: pinned.snapshotVersion,
        kind: parsed.kind,
        title: parsed.title,
        fileName: parsed.fileName,
        mimeType,
        content: bytes,
        ownerPersonKey: pinned.actorId,
        ownerMemberId: taskRecord?.ownerMemberId ?? null,
        originAudience: pinned.audience,
        boundGroupChatId: pinned.boundGroupChatId,
        sourceRefs: combinedSourceRefs,
        hasPrivateAttachments: taskRecord?.hasPrivateAttachments ?? false,
        sourceAudienceScope: pinned.audienceScope,
      })
      return JSON.stringify({
        artifactId: sealed.artifactId,
        version: sealed.version,
        versionLabel: sealed.versionLabel,
        kind: sealed.kind,
        title: sealed.title,
        fileName: sealed.fileName,
        bytes: sealed.bytes,
        sha256: sealed.sha256,
        sourceRefs: sealed.sourceRefs,
      }, null, 2)
    },
  })), 'IM resident save_task_deliverable tool')
}

const feishuBaseGetRecordToolArgsSchema = z.object({
  resourceId: z.string().trim().min(1).max(128),
}).strict()

const feishuBasePrepareUpdateToolArgsSchema = z.object({
  resourceId: z.string().trim().min(1).max(128),
  proposedValue: z.string().max(MAX_FEISHU_BASE_TEXT_VALUE_CHARS),
  reason: z.string().trim().max(512).optional(),
}).strict()

function registerPhaseDConnectorTools(
  ctx: Context,
  service: TenantRuntimeService,
  connectorService: CloudConnectorService,
  artifactStore: CloudArtifactStore,
): void {
  const resolvePinnedForExec = (exec: {
    readonly sessionId?: string | undefined
    readonly agent?: {
      readonly session: {
        readonly id: string
        readonly header: { readonly parentSession?: string | undefined }
      }
    } | undefined
  }) => {
    const sid = exec.agent?.session.id ?? exec.sessionId
    const parentSid = exec.agent?.session.header.parentSession
    const pinned = sid !== undefined ? service.resolvePinnedSession(sid, parentSid) : undefined
    if (pinned === undefined) {
      throw new TaskAdmissionError('insufficient-identity', 'Feishu Base connector tools require a live published task session')
    }
    if (pinned.role !== 'private') {
      throw new TaskAdmissionError('grant-mismatch', 'Feishu Base connector tools are restricted to single-employee sessions')
    }
    if (pinned.ownerMemberId === null || pinned.ownerMemberId === undefined) {
      throw new TaskAdmissionError('insufficient-identity', 'Feishu Base connector tools require an authenticated organization member with a verified Feishu binding')
    }
    return { pinned, memberId: pinned.ownerMemberId }
  }

  ctx.effect(() => ctx.tools.register(defineTool({
    name: FEISHU_BASE_GET_RECORD_TOOL,
    description: 'Read one institution-enrolled Feishu Base test record using the configured field projection and the caller’s delegated permissions.',
    parameters: {
      resourceId: {
        type: 'string',
        required: true,
        description: 'Logical identifier of the enrolled Feishu Base resource authorized for this employee.',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const { pinned, memberId } = resolvePinnedForExec(exec)
      const access = service.verifyLivePinnedTaskAccess(pinned)
      if (!access.allowed) {
        throw new TaskAdmissionError('revoked', access.reason)
      }
      const parsed = feishuBaseGetRecordToolArgsSchema.parse(args)
      const result = await connectorService.readConfiguredRecord({
        resourceId: parsed.resourceId,
        memberId,
        taskContext: {
          deliveryKey: pinned.deliveryKey,
          taskId: pinned.taskId,
          revisionId: pinned.revisionId,
          generation: pinned.generation,
          employeeId: pinned.employeeId,
          projectCode: pinned.projectCode,
          audience: pinned.audience,
          memberId,
          personKey: pinned.actorId,
        },
        assertBeforeAccept: () => {
          const liveAccess = service.verifyLivePinnedTaskAccess(pinned)
          if (!liveAccess.allowed) {
            throw new TaskAdmissionError('revoked', liveAccess.reason)
          }
        },
      })
      if (result.recordRef !== null) {
        const refCitation = `connector:${result.resourceId}:${result.recordId}`
        await artifactStore.recordTaskSourceCitations(
          pinned.taskId,
          [refCitation],
          { [refCitation]: result.recordDigest },
        )
      }
      return JSON.stringify({
        resourceId: result.resourceId,
        label: result.label,
        recordId: result.recordId,
        fields: result.projectedFields,
        recordRef: result.recordRef,
      }, null, 2)
    },
  })), 'IM resident feishu_base_get_record tool')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL,
    description: 'Prepare and preview a controlled update to the single configured writable plain-text marker field on an enrolled Feishu Base record. Never mutates directly; requires Desktop approval before execution.',
    parameters: {
      resourceId: {
        type: 'string',
        required: true,
        description: 'Logical identifier of the enrolled Feishu Base resource authorized for write preparation.',
      },
      proposedValue: {
        type: 'string',
        required: true,
        description: 'Proposed plain-text value for the single configured writable marker field.',
      },
      reason: {
        type: 'string',
        description: 'Optional concise reason shown to the designated approver in Desktop.',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const { pinned, memberId } = resolvePinnedForExec(exec)
      const access = service.verifyLivePinnedTaskAccess(pinned)
      if (!access.allowed) {
        throw new TaskAdmissionError('revoked', access.reason)
      }
      const parsed = feishuBasePrepareUpdateToolArgsSchema.parse(args)
      const prepared = await connectorService.prepareWrite({
        resourceId: parsed.resourceId,
        memberId,
        proposedValue: parsed.proposedValue,
        reason: parsed.reason,
        taskContext: {
          deliveryKey: pinned.deliveryKey,
          taskId: pinned.taskId,
          revisionId: pinned.revisionId,
          generation: pinned.generation,
          employeeId: pinned.employeeId,
          projectCode: pinned.projectCode,
          audience: pinned.audience,
          memberId,
          personKey: pinned.actorId,
        },
        assertBeforeAccept: () => {
          const liveAccess = service.verifyLivePinnedTaskAccess(pinned)
          if (!liveAccess.allowed) {
            throw new TaskAdmissionError('revoked', liveAccess.reason)
          }
        },
      })
      return JSON.stringify({
        writeId: prepared.writeId,
        state: prepared.state,
        approvalRequired: true,
        bindingDigest: prepared.bindingDigest,
        resourceId: prepared.resourceId,
        recordId: prepared.recordId,
        writableField: {
          fieldId: prepared.fieldId,
          fieldName: prepared.fieldName,
        },
        currentValue: prepared.preview.currentFieldValue,
        proposedValue: prepared.proposedValue,
        expiresAt: prepared.expiresAt,
      }, null, 2)
    },
  })), 'IM resident feishu_base_prepare_record_update tool')
}

function registerResidentProjectWorkspaceTools(
  ctx: Context,
  service: TenantRuntimeService,
  deploymentStore: CloudDeploymentStore,
  projectWorkspace: CloudProjectWorkspaceService,
  artifactStore: CloudArtifactStore,
  getScheduleService?: () => CloudScheduleService | undefined,
  getDingTalkStore?: () => CloudDingTalkStore | undefined,
): void {
  const assertPostToolLiveAccess = (pinned: PinnedSessionExecution): void => {
    const postAccess = service.verifyLivePinnedTaskAccess(pinned)
    if (!postAccess.allowed) {
      throw new TaskAdmissionError('revoked', postAccess.reason)
    }
  }

  const resolvePinnedProjectExec = (exec: {
    readonly sessionId?: string | undefined
    readonly agent?: {
      readonly session: {
        readonly id: string
        readonly header: { readonly parentSession?: string | undefined }
      }
    } | undefined
  }): {
    readonly pinned: PinnedSessionExecution
    readonly device: AuthenticatedOrgDevice
    readonly employeeCtx: ProjectEmployeeExecutionContext
  } => {
    const sid = exec.agent?.session.id ?? exec.sessionId
    const parentSid = exec.agent?.session.header.parentSession
    if (!sid) {
      throw new TaskAdmissionError('insufficient-identity', 'Project workspace tools require an active pinned session')
    }
    const pinned = service.resolvePinnedSession(sid, parentSid)
    if (!pinned) {
      throw new TaskAdmissionError('insufficient-identity', 'Project workspace tools are only available to pinned published tasks')
    }
    const liveAccess = service.verifyLivePinnedTaskAccess(pinned)
    if (!liveAccess.allowed) {
      throw new TaskAdmissionError('revoked', liveAccess.reason)
    }
    const rev = deploymentStore.getRevision(pinned.revisionId)
    const seat = rev?.manifest?.seats.find(s => s.seatId === pinned.seatId) ?? rev?.manifest?.seats[0]
    const seatPinnedDigests = Object.values(seat?.projectGrants?.pinnedAssetDigests ?? {})
    const manifestFileDigests = (rev?.manifest?.files ?? []).map(f => f.sha256)
    const pinnedAssetDigests = new Set<string>(
      (pinned.pinnedAssetDigests !== undefined
        ? [...pinned.pinnedAssetDigests, ...seatPinnedDigests]
        : [...manifestFileDigests, ...seatPinnedDigests]
      ).map(d => d.toLowerCase()),
    )

    // Dedicated least-privilege project agent identity path for 24x7 project schedules
    // (continues running even after the human creator is removed; immediately blocked if identity is disabled/revoked).
    if (pinned.executionOrigin === 'project_schedule' && pinned.executionIdentityId !== undefined) {
      const schedSvc = getScheduleService?.()
      const idCheck = schedSvc?.verifyProjectIdentityLive(pinned.executionIdentityId, pinned.projectCode, 'execution')
      if (!idCheck || !idCheck.allowed) {
        throw new TaskAdmissionError('revoked', idCheck?.reason ?? 'Project agent execution identity is unavailable')
      }
      const identity = idCheck.identity
      return {
        pinned,
        device: {
          tenantId: identity.tenantId,
          organizationName: deploymentStore.currentOrgState().organizationName,
          memberId: `project-agent:${identity.identityId}`,
          displayName: identity.displayName,
          role: 'member',
          deviceId: `project-agent-identity:${identity.identityId}`,
          deviceLabel: identity.displayName,
          publicKeyFingerprint: identity.credentialFingerprint,
          authorizedProjects: [identity.projectCode],
          feishuPerson: null,
        },
        employeeCtx: {
          revisionId: pinned.revisionId,
          audience: pinned.audience,
          seatId: pinned.seatId,
          pinnedAssetDigests,
          sourceChannel: 'project_schedule',
          executionIdentity: {
            identityId: identity.identityId,
            tenantId: identity.tenantId,
            projectCode: identity.projectCode,
            allowedTools: new Set(identity.allowedTools),
            verifyLive: () => {
              const live = schedSvc?.verifyProjectIdentityLive(identity.identityId, pinned.projectCode, 'execution')
              if (!live || !live.allowed) {
                return { allowed: false, reason: live?.reason ?? 'Project agent execution identity is no longer active' }
              }
              return { allowed: true }
            },
          },
        },
      }
    }

    // Verified DingTalk IM participant co-entry path (does not require an enrolled Desktop device).
    if (pinned.identity.provider === 'dingtalk') {
      const dtStore = getDingTalkStore?.()
      const linkedMember = pinned.ownerMemberId
        ? deploymentStore.getOrgMember(pinned.ownerMemberId)
        : undefined
      if (linkedMember !== undefined && linkedMember.status !== 'active') {
        throw new TaskAdmissionError('revoked', `Organization member '${linkedMember.memberId}' is not active`)
      }
      return {
        pinned,
        device: {
          tenantId: deploymentStore.currentOrgState().tenantId,
          organizationName: linkedMember?.organizationName ?? deploymentStore.currentOrgState().organizationName,
          memberId: linkedMember?.memberId ?? pinned.actorId,
          displayName: linkedMember?.displayName ?? pinned.actorId,
          role: linkedMember?.role ?? 'member',
          deviceId: `im-session:dingtalk:${pinned.identity.senderId}`,
          deviceLabel: 'Verified DingTalk IM Session',
          publicKeyFingerprint: 'im-session-dingtalk',
          authorizedProjects: linkedMember?.authorizedProjects ?? [pinned.projectCode],
          feishuPerson: linkedMember?.feishuPerson ?? null,
        },
        employeeCtx: {
          revisionId: pinned.revisionId,
          audience: pinned.audience,
          seatId: pinned.seatId,
          pinnedAssetDigests,
          sourceChannel: 'dingtalk',
          imChannelParticipant: {
            channel: 'dingtalk',
            personKey: pinned.actorId,
            linkedMemberId: pinned.ownerMemberId ?? null,
            verifyLive: () => {
              if (!dtStore) return { allowed: false, reason: 'DingTalk channel store is unavailable' }
              const verdict = dtStore.evaluateLiveAccess({
                projectCode: pinned.projectCode,
                clientId: pinned.identity.appId,
                corpId: pinned.identity.tenantId,
                conversationId: pinned.identity.chatId,
                senderId: pinned.identity.senderId,
                chatType: pinned.audience === 'group' ? 'group' : 'p2p',
                isOrgMemberActive: (mid, pCode) => deploymentStore.listActiveOrgMembers().some(
                  m => m.memberId === mid && m.authorizedProjects.includes(pCode),
                ),
              })
              return verdict.allowed ? { allowed: true } : { allowed: false, reason: verdict.reason }
            },
          },
        },
      }
    }

    const memberId = pinned.ownerMemberId
    if (!memberId) {
      throw new TaskAdmissionError('grant-mismatch', 'Project workspace tools require an enrolled organization member identity')
    }
    const member = deploymentStore.getOrgMember(memberId)
    if (!member || member.status !== 'active') {
      throw new TaskAdmissionError('revoked', `Organization member '${memberId}' is not active`)
    }
    const activeDevice = pinned.ownerDeviceId !== undefined
      ? (() => {
        const bound = deploymentStore.getOrgDevice(pinned.ownerDeviceId)
        return bound !== undefined && bound.memberId === memberId && bound.status === 'active' && bound.revokedAt === null
          ? bound
          : undefined
      })()
      : deploymentStore.listOrgDevicesForMember(memberId).find(d => d.status === 'active' && d.revokedAt === null)
    if (!activeDevice && pinned.executionOrigin === 'project_assignment') {
      throw new TaskAdmissionError('revoked', `Member '${memberId}' has no active enrolled device`)
    }
    if (!activeDevice && pinned.person === undefined) {
      throw new TaskAdmissionError('revoked', `Member '${memberId}' has no active enrolled device or verified IM identity`)
    }
    return {
      pinned,
      device: {
        tenantId: member.tenantId,
        organizationName: member.organizationName,
        memberId: member.memberId,
        displayName: member.displayName,
        role: member.role,
        deviceId: activeDevice?.deviceId ?? `im-session:${member.memberId}`,
        deviceLabel: activeDevice?.label ?? 'Verified IM Session',
        publicKeyFingerprint: activeDevice?.publicKeyFingerprint ?? 'im-session',
        authorizedProjects: member.authorizedProjects,
        feishuPerson: member.feishuPerson ?? pinned.person ?? null,
      },
      employeeCtx: {
        revisionId: pinned.revisionId,
        audience: pinned.audience,
        seatId: pinned.seatId,
        pinnedAssetDigests,
        ...(pinned.executionOrigin !== 'project_assignment' ? { sourceChannel: 'feishu' as const } : {}),
        ...(!activeDevice && pinned.person !== undefined
          ? {
            imChannelParticipant: {
              channel: 'feishu' as const,
              personKey: pinned.actorId,
              linkedMemberId: member.memberId,
              verifyLive: () => {
                const post = service.verifyLivePinnedTaskAccess(pinned)
                return post.allowed ? { allowed: true } : { allowed: false, reason: post.reason }
              },
            },
          }
          : {}),
      },
    }
  }

  ctx.effect(() => ctx.tools.register(defineTool({
    name: PROJECT_PLAN_QUERY_TOOL,
    description: 'Query the authoritative project Plan board items for the active project.',
    parameters: {
      status: { type: 'string', description: 'Optional status filter: todo, in_progress, blocked, review, or done.' },
      assigneeId: { type: 'string', description: 'Optional assignee identifier filter.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    isConcurrencySafe: () => true,
    execute(args, exec) {
      const { pinned, device, employeeCtx } = resolvePinnedProjectExec(exec)
      const parsed = z.object({
        status: z.enum(['todo', 'in_progress', 'blocked', 'review', 'done']).optional(),
        assigneeId: z.string().min(1).optional(),
      }).strict().parse(args)
      const result = projectWorkspace.queryPlan(device, {
        projectCode: pinned.projectCode,
        ...parsed,
        employeeCtx,
      })
      assertPostToolLiveAccess(pinned)
      return Promise.resolve(JSON.stringify(result, null, 2))
    },
  })), 'IM resident project_plan_query tool')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: PROJECT_PLAN_MUTATE_TOOL,
    description: 'Apply an optimistic-concurrency mutation to the project Plan board using expectedRevision.',
    parameters: {
      expectedRevision: { type: 'number', required: true, description: 'Expected current Plan revision integer.' },
      operationId: { type: 'string', required: true, description: 'Idempotent operation identifier.' },
      operationsJson: { type: 'string', required: true, description: 'JSON array of Plan mutation operations.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const { pinned, device, employeeCtx } = resolvePinnedProjectExec(exec)
      const parsed = z.object({
        expectedRevision: z.number().int().nonnegative(),
        operationId: z.string().min(1).max(128),
        operationsJson: z.string().min(2),
      }).strict().parse(args)
      const ops = z.array(planMutationOpSchema).min(1).max(100).parse(JSON.parse(parsed.operationsJson))
      const res = await projectWorkspace.mutatePlan(device, {
        projectCode: pinned.projectCode,
        expectedRevision: parsed.expectedRevision,
        operationId: parsed.operationId,
        operations: ops,
        employeeCtx,
      })
      assertPostToolLiveAccess(pinned)
      return JSON.stringify(res, null, 2)
    },
  })), 'IM resident project_plan_mutate tool')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: PROJECT_KB_RETRIEVE_TOOL,
    description: 'Search the confined project Knowledge Base using explicit raw or all layer intersected with pinned snapshot assets.',
    parameters: {
      query: { type: 'string', required: true, description: 'Search query text.' },
      layer: { type: 'string', description: 'Explicit search layer: raw or all (default raw).' },
      limit: { type: 'number', description: 'Optional maximum hit count.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const { pinned, device, employeeCtx } = resolvePinnedProjectExec(exec)
      const parsed = z.object({
        query: z.string().min(1).max(512),
        layer: z.enum(['raw', 'all']).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      }).strict().parse(args)
      const res = await projectWorkspace.retrieveKb(device, {
        projectCode: pinned.projectCode,
        ...parsed,
        employeeCtx,
      })
      assertPostToolLiveAccess(pinned)
      if (res.hits.length > 0) {
        const digestMap: Record<string, string> = {}
        const paths: string[] = []
        for (const hit of res.hits) {
          paths.push(hit.path)
          digestMap[hit.path] = hit.sourceDigest
        }
        await artifactStore.recordTaskSourceCitations(pinned.taskId, paths, digestMap).catch(() => undefined)
      }
      return JSON.stringify(res, null, 2)
    },
  })), 'IM resident project_kb_retrieve tool')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: PROJECT_KB_READ_TOOL,
    description: 'Read a source-verified passage or document from the confined project Knowledge Base.',
    parameters: {
      path: { type: 'string', description: 'Verified raw relative path inside the KB vault.' },
      passageId: { type: 'string', description: 'Verified passage ID returned by project_kb_retrieve.' },
      maxChars: { type: 'number', description: 'Optional max character excerpt limit.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const { pinned, device, employeeCtx } = resolvePinnedProjectExec(exec)
      const parsed = z.object({
        path: z.string().min(1).max(256).optional(),
        passageId: z.string().min(1).max(256).optional(),
        maxChars: z.number().int().min(256).max(64_000).optional(),
      }).strict().parse(args)
      const res = await projectWorkspace.readKbSource(device, {
        projectCode: pinned.projectCode,
        ...parsed,
        employeeCtx,
      })
      assertPostToolLiveAccess(pinned)
      await artifactStore.recordTaskSourceCitations(
        pinned.taskId,
        [res.path],
        { [res.path]: res.sourceDigest },
      ).catch(() => undefined)
      return JSON.stringify(res, null, 2)
    },
  })), 'IM resident project_kb_read tool')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: PROJECT_ASSET_PULL_TOOL,
    description: 'List or pull an approved immutable asset from the pinned project snapshot.',
    parameters: {
      relativePath: { type: 'string', description: 'Optional relative asset path to read; omitted lists pinned assets.' },
      offset: { type: 'number', description: 'Optional byte offset when pulling a file chunk.' },
      length: { type: 'number', description: 'Optional chunk byte length.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const { pinned, device, employeeCtx } = resolvePinnedProjectExec(exec)
      const parsed = z.object({
        relativePath: z.string().min(1).max(256).optional(),
        offset: z.number().int().nonnegative().optional(),
        length: z.number().int().positive().max(512 * 1024).optional(),
      }).strict().parse(args)
      if (parsed.relativePath === undefined) {
        const listed = projectWorkspace.listAssets(device, { projectCode: pinned.projectCode, employeeCtx })
        assertPostToolLiveAccess(pinned)
        return JSON.stringify({ assets: listed }, null, 2)
      }
      const chunk = await projectWorkspace.downloadAssetChunk(device, {
        projectCode: pinned.projectCode,
        relativePath: parsed.relativePath,
        offset: parsed.offset ?? 0,
        length: parsed.length,
        employeeCtx,
      })
      assertPostToolLiveAccess(pinned)
      await artifactStore.recordTaskSourceCitations(
        pinned.taskId,
        [chunk.relativePath],
        { [chunk.relativePath]: chunk.sha256 },
      ).catch(() => undefined)
      return JSON.stringify(chunk, null, 2)
    },
  })), 'IM resident project_asset_pull tool')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: PROJECT_ASSET_PUSH_TOOL,
    description: 'Atomically push a UTF-8 asset into the project vault via expectedBaseDigest CAS and server-derived disclosure verification.',
    parameters: {
      relativePath: { type: 'string', required: true, description: 'Safe vault relative path (e.g., reports/summary.md).' },
      mediaType: { type: 'string', required: true, description: 'MIME media type (e.g., text/markdown).' },
      content: { type: 'string', required: true, description: 'UTF-8 content to upload.' },
      expectedBaseDigest: { type: 'string', description: 'Expected prior SHA-256 hex digest, or omitted for a new file.' },
      operationId: { type: 'string', description: 'Optional idempotent operation identifier.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const { pinned, device, employeeCtx } = resolvePinnedProjectExec(exec)
      const parsed = z.object({
        relativePath: z.string().min(1).max(256),
        mediaType: z.string().min(1).max(128),
        content: z.string(),
        expectedBaseDigest: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
        operationId: z.string().min(1).max(128).optional(),
      }).strict().parse(args)
      const bytes = Buffer.from(parsed.content, 'utf8')
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      const expectedBaseDigest = parsed.expectedBaseDigest ?? null
      // Derive disclosure metadata strictly from server-owned task/revision/source state — NEVER from untrusted model JSON!
      const taskRecord = artifactStore.getTask(pinned.taskId)
      const sourceDigests = [...new Set([
        ...Object.values(taskRecord?.sourceFileDigests ?? {}),
        ...employeeCtx.pinnedAssetDigests,
      ])].filter(d => /^[0-9a-f]{64}$/.test(d))
      const hasPersonalOrPrivateTaint = taskRecord?.hasPrivateAttachments === true
        || (taskRecord?.sourceRefs ?? []).some(ref => ref.startsWith('personal_connector:') || ref.startsWith('attachment:'))
      const effectiveSourceAudience: PublicationAudienceScope = pinned.audienceScope
      const disclosure = {
        origin: sourceDigests.length > 0 ? ('derived_mixed' as const) : ('published_employee_output' as const),
        containsPersonalConnectorOutput: hasPersonalOrPrivateTaint,
        locallyModifiedContinuation: expectedBaseDigest !== null && expectedBaseDigest !== sha256 && effectiveSourceAudience === 'narrow',
        sourceAudienceScope: effectiveSourceAudience,
        sourceOrigins: [{ projectCode: pinned.projectCode, audienceScope: effectiveSourceAudience }],
        sourceDigests,
      }
      const upload = await projectWorkspace.beginAssetUpload(device, {
        projectCode: pinned.projectCode,
        relativePath: parsed.relativePath,
        mediaType: parsed.mediaType,
        expectedByteLength: bytes.length,
        expectedSha256: sha256,
        expectedBaseDigest,
        destinationAudienceScope: 'project_members',
        disclosure,
        employeeCtx,
      })
      await projectWorkspace.uploadAssetChunk(device, {
        projectCode: pinned.projectCode,
        uploadId: upload.uploadId,
        offset: 0,
        dataBase64: bytes.toString('base64'),
        employeeCtx,
      })
      const committed = await projectWorkspace.commitAssetUpload(device, {
        projectCode: pinned.projectCode,
        uploadId: upload.uploadId,
        expectedBaseDigest,
        operationId: parsed.operationId ?? `tool-push-${randomUUID().slice(0, 10)}`,
        employeeCtx,
      })
      assertPostToolLiveAccess(pinned)
      return JSON.stringify(committed, null, 2)
    },
  })), 'IM resident project_asset_push tool')
}

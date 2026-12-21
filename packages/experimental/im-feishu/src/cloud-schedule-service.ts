/**
 * Tenant-owned and project-owned lifecycle-managed cloud scheduler, dedicated project
 * agent execution identity store, tenant schedule ceilings, and uncertain-delivery
 * reconciliation service for published cloud employees, standing teams, and workflows.
 *
 * Persists schedule create, update, pause, stop, emergency disablement, stop conditions,
 * step/retry/token budgets, circuit breakers, dedicated least-privilege project agent
 * identities, tenant schedule ceilings, single-use manager action challenges, and
 * per-occurrence idempotency/delivery records in one SQLite domain (`im_cloud_schedules`,
 * schema v2, backward-compatible read of v1 with atomic `units.version` advancement on v2
 * writes). Registers on the single mounted `@deepseek-ai/dsh-schedule` service so no
 * occurrence is ever dispatched through two schedulers.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/cloud-schedule-service
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { defineDomain, domainTable, type Domain, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import { MessageId } from '@deepseek-ai/dsh-llm/brand'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  ScheduleId,
  type ScheduleOccurrenceDispatchContext,
  type ScheduleOccurrenceDispatchResult,
  type ScheduleService,
  type ScheduleTiming,
} from '@deepseek-ai/dsh-schedule'
import { verifyDeviceKeySignature } from './cloud-org-schema.ts'
import { scheduledTimingSchema } from './scheduled-dispatch.ts'
import { cloudConversationChannelSchema } from './cloud-conversation-store.ts'

/** SQLite storage domain name for Phase C and P2 cloud schedules, identities, and occurrences. */
export const CLOUD_SCHEDULES_DOMAIN_NAME = 'im_cloud_schedules'

/** Legacy Phase C schema version for `im_cloud_schedules`. */
export const CLOUD_SCHEDULES_SCHEMA_V1 = 1

/** P2 schema version for `im_cloud_schedules` adding project agent identities, ceilings, and budgets. */
export const CLOUD_SCHEDULES_SCHEMA_V2 = 2

/** Current monotonic schema version for `im_cloud_schedules`. */
export const CLOUD_SCHEDULES_SCHEMA_VERSION = CLOUD_SCHEDULES_SCHEMA_V2

/** Dispatcher identifier registered with `@deepseek-ai/dsh-schedule` for Phase C tenant-admin schedules. */
export const CLOUD_SCHEDULE_DISPATCHER_ID = 'im-cloud-published-scheduled'

/** Dispatcher identifier registered with `@deepseek-ai/dsh-schedule` for P2 project-owned schedules. */
export const PROJECT_SCHEDULE_DISPATCHER_ID = 'im-cloud-project-scheduled'

/** Least-privilege project tool set permitted on dedicated project agent execution identities. */
export const PROJECT_AGENT_IDENTITY_ALLOWED_TOOLS = [
  'project_plan_query',
  'project_plan_mutate',
  'project_kb_retrieve',
  'project_kb_read',
  'project_asset_pull',
  'project_asset_push',
  'project_material_search',
  'save_task_deliverable',
] as const

/** One least-privilege tool name selectable for a dedicated project agent execution identity. */
export type ProjectAgentIdentityAllowedTool = (typeof PROJECT_AGENT_IDENTITY_ALLOWED_TOOLS)[number]

/** Validated default TTL for dedicated project agent identity delegation (30 days). */
export const DEFAULT_PROJECT_IDENTITY_DELEGATION_TTL_MS = 30 * 24 * 60 * 60_000

/** Validated default TTL for single-use designated manager schedule action challenges (5 minutes). */
export const DEFAULT_SCHEDULE_ACTION_CHALLENGE_TTL_MS = 5 * 60_000

const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const DISPATCH_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/

/** Validated recipient destination bound to one cloud schedule. */
export const cloudScheduleRecipientSchema = z.object({
  channel: cloudConversationChannelSchema,
  appId: z.string().trim().min(1).max(256),
  enterpriseId: z.string().trim().min(1).max(256),
  personKey: z.string().trim().min(1).max(512),
  memberId: z.string().trim().min(1).max(128).nullable().default(null),
  destinationChatId: z.string().trim().min(1).max(256),
  destinationType: z.enum(['p2p', 'group']).default('p2p'),
}).strict()

/** Bound schedule recipient. */
export type CloudScheduleRecipient = z.infer<typeof cloudScheduleRecipientSchema>

/** Declarative stop conditions evaluated before firing and after each run. */
export const cloudScheduleStopConditionSchema = z.object({
  maxRuns: z.number().int().positive().max(10_000).nullable().default(null),
  endAt: z.iso.datetime().nullable().default(null),
  stopOnFailure: z.boolean().default(false),
}).strict()

/** Declarative stop conditions for one cloud schedule. */
export type CloudScheduleStopCondition = z.infer<typeof cloudScheduleStopConditionSchema>

/** Per-schedule step, retry, consecutive-failure, and token ceilings enforced within tenant limits. */
export const cloudScheduleBudgetSchema = z.object({
  maxStepsPerRun: z.number().int().min(1).max(200).default(20),
  maxRetriesPerOccurrence: z.number().int().min(0).max(10).default(0),
  maxConsecutiveFailures: z.number().int().min(1).max(50).default(3),
  maxTokensPerRun: z.number().int().min(256).max(1_000_000).default(32_000),
  maxTokensPerScheduleTotal: z.number().int().min(1_000).max(100_000_000).default(500_000),
}).strict()

/** Per-schedule execution budget configuration. */
export type CloudScheduleBudget = z.infer<typeof cloudScheduleBudgetSchema>

/** Input for configuring per-schedule step/retry/token budgets. */
export type CloudScheduleBudgetInput = z.input<typeof cloudScheduleBudgetSchema>

/** Default per-schedule budget for legacy tenant-admin schedules (single attempt unless overridden). */
export const DEFAULT_LEGACY_SCHEDULE_BUDGET: CloudScheduleBudget = {
  maxStepsPerRun: 20,
  maxRetriesPerOccurrence: 0,
  maxConsecutiveFailures: 50,
  maxTokensPerRun: 1_000_000,
  maxTokensPerScheduleTotal: 100_000_000,
}

/** Default per-schedule budget for P2 project-owned schedules. */
export const DEFAULT_PROJECT_SCHEDULE_BUDGET: CloudScheduleBudget = {
  maxStepsPerRun: 20,
  maxRetriesPerOccurrence: 1,
  maxConsecutiveFailures: 3,
  maxTokensPerRun: 32_000,
  maxTokensPerScheduleTotal: 500_000,
}

/** Durable host-administrator tenant-wide schedule ceilings and Linux project dispatcher enablement. */
export const tenantScheduleCeilingsSchema = z.object({
  id: z.literal('current'),
  tenantId: z.string().min(1),
  projectSchedulingEnabled: z.boolean().default(true),
  maxActiveSchedulesPerProject: z.number().int().min(1).max(100).default(10),
  maxActiveSchedulesPerTenant: z.number().int().min(1).max(500).default(50),
  minIntervalSeconds: z.number().int().min(60).max(86_400).default(60),
  maxStepsPerRun: z.number().int().min(1).max(200).default(20),
  maxRetriesPerOccurrence: z.number().int().min(0).max(10).default(2),
  maxConsecutiveFailures: z.number().int().min(1).max(50).default(3),
  maxTokensPerRun: z.number().int().min(256).max(1_000_000).default(32_000),
  maxTokensPerScheduleTotal: z.number().int().min(1_000).max(100_000_000).default(500_000),
  maxTokensPerProjectDaily: z.number().int().min(1_000).max(500_000_000).default(2_000_000),
  allowedChannels: z.array(cloudConversationChannelSchema).min(1).default(['feishu', 'dingtalk']),
  updatedByMemberId: z.string().min(1),
  updatedAt: z.iso.datetime(),
}).strict()

/** Persisted host-administrator tenant-wide schedule ceilings record. */
export type TenantScheduleCeilingsRecord = z.infer<typeof tenantScheduleCeilingsSchema>

/** Input schema for SSH-verified host administrators updating tenant schedule ceilings. */
export const updateTenantScheduleCeilingsInputSchema = z.object({
  projectSchedulingEnabled: z.boolean().optional(),
  maxActiveSchedulesPerProject: z.number().int().min(1).max(100).optional(),
  maxActiveSchedulesPerTenant: z.number().int().min(1).max(500).optional(),
  minIntervalSeconds: z.number().int().min(60).max(86_400).optional(),
  maxStepsPerRun: z.number().int().min(1).max(200).optional(),
  maxRetriesPerOccurrence: z.number().int().min(0).max(10).optional(),
  maxConsecutiveFailures: z.number().int().min(1).max(50).optional(),
  maxTokensPerRun: z.number().int().min(256).max(1_000_000).optional(),
  maxTokensPerScheduleTotal: z.number().int().min(1_000).max(100_000_000).optional(),
  maxTokensPerProjectDaily: z.number().int().min(1_000).max(500_000_000).optional(),
  allowedChannels: z.array(cloudConversationChannelSchema).min(1).optional(),
}).strict()

/** Input for updating host-administrator tenant schedule ceilings. */
export type UpdateTenantScheduleCeilingsInput = z.infer<typeof updateTenantScheduleCeilingsInputSchema>

/** Stored lifecycle state of a dedicated project agent execution identity. */
export const projectAgentIdentityStoredStatusSchema = z.enum(['active', 'disabled', 'revoked'])

/** Effective visible lifecycle status of a dedicated project agent execution identity (includes computed expiry). */
export const projectAgentIdentityEffectiveStatusSchema = z.enum([
  'active',
  'renewal_required',
  'disabled',
  'revoked',
])

/** Effective visible lifecycle status of a dedicated project agent execution identity. */
export type ProjectAgentIdentityEffectiveStatus = z.infer<typeof projectAgentIdentityEffectiveStatusSchema>

/** Durable dedicated least-privilege project agent execution identity record. */
export const projectAgentIdentityRecordSchema = z.object({
  identityId: z.uuid(),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1).max(128),
  displayName: z.string().min(1).max(128),
  hostAdmin: z.literal(false),
  status: projectAgentIdentityStoredStatusSchema,
  rotationGeneration: z.number().int().positive(),
  credentialFingerprint: z.string().regex(SHA256_HEX_RE),
  identityAuthSeq: z.number().int().positive(),
  allowedTools: z.array(z.enum(PROJECT_AGENT_IDENTITY_ALLOWED_TOOLS)).default([]),
  allowedChannels: z.array(cloudConversationChannelSchema).min(1).default(['feishu', 'dingtalk']),
  allowedTargetIds: z.array(z.string().trim().min(1).max(128)).nullable().default(null),
  delegationExpiresAt: z.iso.datetime(),
  provisionedByMemberId: z.string().min(1),
  provisionedAt: z.iso.datetime(),
  lastRotatedByMemberId: z.string().min(1).nullable().default(null),
  lastRotatedAt: z.iso.datetime().nullable().default(null),
  lastRenewedByMemberId: z.string().min(1).nullable().default(null),
  lastRenewedAt: z.iso.datetime().nullable().default(null),
  disabledByMemberId: z.string().min(1).nullable().default(null),
  disabledAt: z.iso.datetime().nullable().default(null),
  disabledReason: z.string().max(512).nullable().default(null),
  revokedByMemberId: z.string().min(1).nullable().default(null),
  revokedAt: z.iso.datetime().nullable().default(null),
  revokedReason: z.string().max(512).nullable().default(null),
  updatedAt: z.iso.datetime(),
}).strict()

/** Durable dedicated project agent execution identity record. */
export type ProjectAgentIdentityRecord = z.infer<typeof projectAgentIdentityRecordSchema>

/** Public visible ACL and lifecycle status view exposed to authorized project members and managers. */
export const publicProjectAgentIdentityViewSchema = z.object({
  identityId: z.uuid(),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  displayName: z.string().min(1),
  status: projectAgentIdentityStoredStatusSchema,
  effectiveStatus: projectAgentIdentityEffectiveStatusSchema,
  rotationGeneration: z.number().int().positive(),
  credentialFingerprint: z.string().regex(SHA256_HEX_RE),
  identityAuthSeq: z.number().int().positive(),
  delegationExpiresAt: z.iso.datetime(),
  acl: z.object({
    projectCode: z.string().min(1),
    hostAdmin: z.literal(false),
    allowedTools: z.array(z.enum(PROJECT_AGENT_IDENTITY_ALLOWED_TOOLS)),
    allowedChannels: z.array(cloudConversationChannelSchema),
    allowedTargetIds: z.array(z.string().min(1)).nullable(),
  }).strict(),
  provisionedByMemberId: z.string().min(1),
  provisionedAt: z.iso.datetime(),
  lastRotatedAt: z.iso.datetime().nullable(),
  lastRenewedAt: z.iso.datetime().nullable(),
  disabledAt: z.iso.datetime().nullable(),
  disabledReason: z.string().nullable(),
  revokedAt: z.iso.datetime().nullable(),
  revokedReason: z.string().nullable(),
  updatedAt: z.iso.datetime(),
}).strict()

/** Public visible ACL and lifecycle view of a project agent execution identity. */
export type PublicProjectAgentIdentityView = z.infer<typeof publicProjectAgentIdentityViewSchema>

/** Input schema for SSH-verified host administrators provisioning a dedicated project agent identity. */
export const provisionProjectIdentityInputSchema = z.object({
  projectCode: z.string().trim().min(1).max(128),
  displayName: z.string().trim().min(1).max(128).optional(),
  allowedTools: z.array(z.enum(PROJECT_AGENT_IDENTITY_ALLOWED_TOOLS)).default([
    'project_plan_query',
    'project_plan_mutate',
    'project_kb_retrieve',
    'project_kb_read',
    'project_asset_pull',
    'project_asset_push',
  ]),
  allowedChannels: z.array(cloudConversationChannelSchema).min(1).default(['feishu', 'dingtalk']),
  allowedTargetIds: z.array(z.string().trim().min(1).max(128)).min(1).nullable().default(null),
  delegationTtlMs: z.number().int().min(1_000).max(365 * 24 * 60 * 60_000).optional(),
  delegationExpiresAt: z.iso.datetime().optional(),
}).strict()

/** Input for provisioning a dedicated project agent execution identity. */
export type ProvisionProjectIdentityInput = z.input<typeof provisionProjectIdentityInputSchema>

/** Input schema for rotating a dedicated project agent identity's credential generation. */
export const rotateProjectIdentityInputSchema = z.object({
  identityId: z.uuid(),
  reason: z.string().trim().max(512).optional(),
}).strict()

/** Input for rotating a project agent identity. */
export type RotateProjectIdentityInput = z.infer<typeof rotateProjectIdentityInputSchema>

/** Input schema for renewing a dedicated project agent identity's delegation expiry. */
export const renewProjectIdentityInputSchema = z.object({
  identityId: z.uuid(),
  delegationTtlMs: z.number().int().min(1_000).max(365 * 24 * 60 * 60_000).optional(),
  delegationExpiresAt: z.iso.datetime().optional(),
}).strict()

/** Input for renewing a project agent identity delegation. */
export type RenewProjectIdentityInput = z.infer<typeof renewProjectIdentityInputSchema>

/** Input schema for disabling, enabling, or revoking a dedicated project agent identity. */
export const projectIdentityLifecycleMutationSchema = z.object({
  identityId: z.uuid(),
  reason: z.string().trim().max(512).optional(),
}).strict()

/** Input for disabling, enabling, or revoking a project agent identity. */
export type ProjectIdentityLifecycleMutationInput = z.infer<typeof projectIdentityLifecycleMutationSchema>

/** Ownership kind separating Phase C tenant-admin schedules from P2 project-owned schedules. */
export const cloudScheduleOwnershipKindSchema = z.enum(['tenant_admin', 'project_owned'])

/** Strict P1 / Phase C v1 schedule state enum (without P2 `suspended`). */
export const cloudScheduleStateV1Schema = z.enum(['active', 'paused', 'stopped', 'completed'])

/** Strict P1 / Phase C v1 cloud schedule record schema for lossless controlled rollback projection. */
export const cloudScheduleRecordV1Schema = z.object({
  scheduleRuleId: z.uuid(),
  scheduleServiceId: z.string().min(1).nullable(),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  employeeId: z.string().min(1),
  title: z.string().min(1).max(120),
  prompt: z.string().min(1).max(8000),
  timing: scheduledTimingSchema,
  clientTimeZone: z.string().min(1).default('UTC'),
  recipient: cloudScheduleRecipientSchema,
  stopCondition: cloudScheduleStopConditionSchema,
  state: cloudScheduleStateV1Schema,
  runCount: z.number().int().nonnegative(),
  consecutiveFailures: z.number().int().nonnegative(),
  stopReason: z.string().max(512).nullable(),
  createdByMemberId: z.string().min(1),
  updatedByMemberId: z.string().min(1),
  stoppedByMemberId: z.string().min(1).nullable(),
  stoppedAt: z.iso.datetime().nullable(),
  lastOccurrenceAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
}).strict()

/** Circuit-breaker state tracked durably per schedule across restarts. */
export const cloudScheduleCircuitBreakerStateSchema = z.enum(['closed', 'open_retry', 'open_token'])

/** Lifecycle state of a tenant-owned or project-owned cloud schedule. */
export const cloudScheduleStateSchema = z.enum(['active', 'paused', 'suspended', 'stopped', 'completed'])

/** One cloud schedule lifecycle state. */
export type CloudScheduleState = z.infer<typeof cloudScheduleStateSchema>

/** Durable cloud schedule definition stored in `im_cloud_schedules` (v1 & v2 compatible). */
export const cloudScheduleRecordSchema = z.object({
  scheduleRuleId: z.uuid(),
  scheduleServiceId: z.string().min(1).nullable(),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  employeeId: z.string().min(1),
  title: z.string().min(1).max(120),
  prompt: z.string().min(1).max(8000),
  timing: scheduledTimingSchema,
  clientTimeZone: z.string().min(1).default('UTC'),
  recipient: cloudScheduleRecipientSchema,
  stopCondition: cloudScheduleStopConditionSchema,
  state: cloudScheduleStateSchema,
  runCount: z.number().int().nonnegative(),
  consecutiveFailures: z.number().int().nonnegative(),
  stopReason: z.string().max(512).nullable(),
  createdByMemberId: z.string().min(1),
  updatedByMemberId: z.string().min(1),
  stoppedByMemberId: z.string().min(1).nullable(),
  stoppedAt: z.iso.datetime().nullable(),
  lastOccurrenceAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  ownershipKind: cloudScheduleOwnershipKindSchema.optional(),
  dispatchId: z.string().min(1).max(128).optional(),
  executionIdentityId: z.uuid().nullable().optional(),
  targetId: z.string().min(1).max(128).nullable().optional(),
  budget: cloudScheduleBudgetSchema.optional(),
  totalTokensUsed: z.number().int().nonnegative().optional(),
  totalRetriesUsed: z.number().int().nonnegative().optional(),
  circuitBreakerState: cloudScheduleCircuitBreakerStateSchema.optional(),
  circuitBreakerReason: z.string().max(512).nullable().optional(),
  pinnedAuthorizationSeq: z.number().int().nonnegative().nullable().optional(),
  pinnedMembershipAuthSeq: z.number().int().nonnegative().nullable().optional(),
  pinnedIdentityAuthSeq: z.number().int().nonnegative().nullable().optional(),
  pinnedRecipientFingerprint: z.string().regex(SHA256_HEX_RE).nullable().optional(),
  recipientRevision: z.number().int().positive().optional(),
}).strict()

/** Persisted cloud schedule record. */
export type CloudScheduleRecord = z.infer<typeof cloudScheduleRecordSchema>

/** Execution status of one scheduled occurrence (strictly separate from delivery status). */
export const cloudScheduleExecutionStatusSchema = z.enum([
  'admitted',
  'completed',
  'failed',
  'skipped_stopped',
])

/** Outbound delivery status of one scheduled occurrence. */
export const cloudScheduleDeliveryStatusSchema = z.enum([
  'pending',
  'sending',
  'sent',
  'platform_accepted',
  'uncertain',
  'suppressed',
  'failed',
])

/** Durable receipt evidence distinguishing platform acceptance from verified recipient receipt. */
export const cloudScheduleReceiptKindSchema = z.enum([
  'none',
  'platform_message_id',
  'platform_accepted',
  'recipient_confirmed',
])

/** Strict P1 / Phase C v1 occurrence record schema for lossless controlled rollback projection. */
export const cloudScheduleOccurrenceRecordV1Schema = z.object({
  occurrenceKey: z.string().min(1),
  scheduleRuleId: z.uuid(),
  scheduleServiceId: z.string().min(1).nullable(),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  employeeId: z.string().min(1),
  occurrenceAt: z.string().min(1),
  deliveryKey: z.string().min(1),
  taskId: z.string().min(1).nullable(),
  sessionId: z.string().min(1).nullable(),
  revisionId: z.string().min(1).nullable(),
  generation: z.number().int().nonnegative().nullable(),
  executionStatus: cloudScheduleExecutionStatusSchema,
  deliveryStatus: cloudScheduleDeliveryStatusSchema,
  deliveryChannel: cloudConversationChannelSchema,
  deliveryReceiptKind: cloudScheduleReceiptKindSchema,
  sentMessageId: z.string().min(1).nullable(),
  sendStartedAt: z.iso.datetime().nullable().default(null),
  recipientConfirmedAt: z.iso.datetime().nullable(),
  resultText: z.string().nullable(),
  reason: z.string().max(1024).nullable(),
  reconciliationAction: z.enum(['confirm_delivered', 'mark_failed', 'confirm_recipient_receipt']).nullable(),
  reconciliationNote: z.string().max(512).nullable(),
  reconciledByMemberId: z.string().min(1).nullable(),
  reconciledAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
}).strict()

/** Action kinds accepted during occurrence reconciliation. */
export const cloudScheduleReconciliationActionSchema = z.enum([
  'confirm_delivered',
  'mark_failed',
  'confirm_recipient_receipt',
  'reapprove_recipient_drift',
])

/** Durable occurrence record guaranteeing single delivery and holding uncertain sends without auto-replay. */
export const cloudScheduleOccurrenceRecordSchema = z.object({
  occurrenceKey: z.string().min(1),
  scheduleRuleId: z.uuid(),
  scheduleServiceId: z.string().min(1).nullable(),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  employeeId: z.string().min(1),
  occurrenceAt: z.string().min(1),
  deliveryKey: z.string().min(1),
  taskId: z.string().min(1).nullable(),
  sessionId: z.string().min(1).nullable(),
  revisionId: z.string().min(1).nullable(),
  generation: z.number().int().nonnegative().nullable(),
  executionStatus: cloudScheduleExecutionStatusSchema,
  deliveryStatus: cloudScheduleDeliveryStatusSchema,
  deliveryChannel: cloudConversationChannelSchema,
  deliveryReceiptKind: cloudScheduleReceiptKindSchema,
  sentMessageId: z.string().min(1).nullable(),
  sendStartedAt: z.iso.datetime().nullable().default(null),
  recipientConfirmedAt: z.iso.datetime().nullable(),
  resultText: z.string().nullable(),
  reason: z.string().max(1024).nullable(),
  reconciliationAction: cloudScheduleReconciliationActionSchema.nullable(),
  reconciliationNote: z.string().max(512).nullable(),
  reconciledByMemberId: z.string().min(1).nullable(),
  reconciledAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  dispatchId: z.string().min(1).max(128).nullable().optional(),
  executionIdentityId: z.uuid().nullable().optional(),
  pinnedIdentityAuthSeq: z.number().int().nonnegative().nullable().optional(),
  pinnedAuthorizationSeq: z.number().int().nonnegative().nullable().optional(),
  pinnedMembershipAuthSeq: z.number().int().nonnegative().nullable().optional(),
  pinnedRecipient: cloudScheduleRecipientSchema.nullable().optional(),
  pinnedRecipientRevision: z.number().int().positive().nullable().optional(),
  pinnedRecipientFingerprint: z.string().regex(SHA256_HEX_RE).nullable().optional(),
  attemptCount: z.number().int().nonnegative().optional(),
  retryCount: z.number().int().nonnegative().optional(),
  stepsUsed: z.number().int().nonnegative().optional(),
  tokensUsed: z.number().int().nonnegative().optional(),
  reapprovedRecipientAt: z.iso.datetime().nullable().optional(),
  reapprovedByMemberId: z.string().min(1).nullable().optional(),
  ingressKind: z.enum(['standard', 'project_schedule']).optional(),
}).strict()

/** Persisted scheduled occurrence record. */
export type CloudScheduleOccurrenceRecord = z.infer<typeof cloudScheduleOccurrenceRecordSchema>

/** Action types supported by designated project manager native-confirmed `actionProof`. */
export const projectScheduleActionKindSchema = z.enum([
  'create_project_schedule',
  'update_project_schedule',
  'stop_project_schedule',
  'trigger_project_schedule',
  'reconcile_project_schedule',
])

/** Action kind for designated project manager schedule mutations. */
export type ProjectScheduleActionKind = z.infer<typeof projectScheduleActionKindSchema>

/** Single-use Ed25519 action-bound proof signed by an enrolled designated project manager device. */
export const projectScheduleActionProofSchema = z.object({
  deviceId: z.string().trim().min(1).max(128),
  challengeId: z.uuid(),
  signatureBase64: z.string().trim().min(16).max(512),
}).strict()

/** Action-bound device signature proof for designated project manager schedule mutations. */
export type ProjectScheduleActionProof = z.infer<typeof projectScheduleActionProofSchema>

/** Durable single-use challenge binding a designated project manager action to its exact digest. */
export const projectScheduleActionChallengeRecordSchema = z.object({
  challengeId: z.uuid(),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  memberId: z.string().min(1),
  deviceId: z.string().min(1),
  action: projectScheduleActionKindSchema,
  bindingDigest: z.string().regex(SHA256_HEX_RE),
  nonce: z.string().min(16),
  payloadToSign: z.string().min(1),
  status: z.enum(['pending', 'consumed', 'expired']),
  expiresAt: z.iso.datetime(),
  consumedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
}).strict()

/** Durable single-use manager schedule action challenge record. */
export type ProjectScheduleActionChallengeRecord = z.infer<typeof projectScheduleActionChallengeRecordSchema>

/** Versioned SQLite domain specification for `im_cloud_schedules` (v2 with v1 compatibility). */
export const cloudSchedulesDomainSpec = defineDomain({
  name: CLOUD_SCHEDULES_DOMAIN_NAME,
  version: CLOUD_SCHEDULES_SCHEMA_VERSION,
  compatibleVersions: [CLOUD_SCHEDULES_SCHEMA_V1],
  tables: {
    schedules: domainTable<string, CloudScheduleRecord>(cloudScheduleRecordSchema),
    occurrences: domainTable<string, CloudScheduleOccurrenceRecord>(cloudScheduleOccurrenceRecordSchema),
    identities: domainTable<string, ProjectAgentIdentityRecord>(projectAgentIdentityRecordSchema),
    tenant_ceilings: domainTable<string, TenantScheduleCeilingsRecord>(tenantScheduleCeilingsSchema),
    action_challenges: domainTable<string, ProjectScheduleActionChallengeRecord>(
      projectScheduleActionChallengeRecordSchema,
    ),
  },
})

/** Input schema for creating a tenant-owned Phase C cloud schedule (SSH-verified host admin). */
export const createCloudScheduleInputSchema = z.object({
  projectCode: z.string().trim().min(1).max(128),
  employeeId: z.string().trim().min(1).max(128).optional(),
  title: z.string().trim().min(1).max(120),
  prompt: z.string().trim().min(1).max(8000),
  timing: scheduledTimingSchema,
  clientTimeZone: z.string().trim().min(1).max(128).default('UTC'),
  recipient: cloudScheduleRecipientSchema,
  stopCondition: cloudScheduleStopConditionSchema.default({ maxRuns: null, endAt: null, stopOnFailure: false }),
}).strict()

/** Input for creating a Phase C tenant-owned cloud schedule. */
export type CreateCloudScheduleInput = z.input<typeof createCloudScheduleInputSchema>

/** Input schema for creating a P2 project-owned schedule (designated project manager within ceilings). */
export const createProjectScheduleInputSchema = z.object({
  projectCode: z.string().trim().min(1).max(128),
  dispatchId: z.string().trim().regex(DISPATCH_ID_RE, 'dispatchId must match ^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$'),
  targetId: z.string().trim().min(1).max(128).optional(),
  title: z.string().trim().min(1).max(120),
  prompt: z.string().trim().min(1).max(8000),
  timing: scheduledTimingSchema,
  clientTimeZone: z.string().trim().min(1).max(128).default('UTC'),
  recipient: cloudScheduleRecipientSchema,
  stopCondition: cloudScheduleStopConditionSchema.default({ maxRuns: null, endAt: null, stopOnFailure: false }),
  budget: cloudScheduleBudgetSchema.default(DEFAULT_PROJECT_SCHEDULE_BUDGET),
  actionProof: projectScheduleActionProofSchema.optional(),
}).strict()

/** Input for creating a P2 project-owned schedule. */
export type CreateProjectScheduleInput = z.input<typeof createProjectScheduleInputSchema>

/** Input schema for modifying an existing Phase C cloud schedule. */
export const updateCloudScheduleInputSchema = z.object({
  scheduleRuleId: z.uuid(),
  title: z.string().trim().min(1).max(120).optional(),
  prompt: z.string().trim().min(1).max(8000).optional(),
  timing: scheduledTimingSchema.optional(),
  clientTimeZone: z.string().trim().min(1).max(128).optional(),
  recipient: cloudScheduleRecipientSchema.optional(),
  stopCondition: cloudScheduleStopConditionSchema.optional(),
  state: z.enum(['active', 'paused']).optional(),
}).strict()

/** Input for updating a Phase C cloud schedule. */
export type UpdateCloudScheduleInput = z.input<typeof updateCloudScheduleInputSchema>

/** Input schema for modifying a P2 project-owned schedule (designated project manager). */
export const updateProjectScheduleInputSchema = z.object({
  projectCode: z.string().trim().min(1).max(128),
  scheduleRuleId: z.uuid(),
  targetId: z.string().trim().min(1).max(128).optional(),
  title: z.string().trim().min(1).max(120).optional(),
  prompt: z.string().trim().min(1).max(8000).optional(),
  timing: scheduledTimingSchema.optional(),
  clientTimeZone: z.string().trim().min(1).max(128).optional(),
  recipient: cloudScheduleRecipientSchema.optional(),
  stopCondition: cloudScheduleStopConditionSchema.optional(),
  budget: cloudScheduleBudgetSchema.optional(),
  state: z.enum(['active', 'paused']).optional(),
  actionProof: projectScheduleActionProofSchema.optional(),
}).strict()

/** Input for updating a P2 project-owned schedule. */
export type UpdateProjectScheduleInput = z.input<typeof updateProjectScheduleInputSchema>

/** Input schema for reconciling an uncertain, platform-accepted, or recipient-drifted occurrence. */
export const reconcileCloudScheduleOccurrenceInputSchema = z.object({
  occurrenceKey: z.string().trim().min(1).max(256),
  action: cloudScheduleReconciliationActionSchema,
  note: z.string().trim().max(512).optional(),
}).strict()

/** Input for operator or designated project manager reconciliation of a scheduled occurrence. */
export type ReconcileCloudScheduleOccurrenceInput = z.infer<typeof reconcileCloudScheduleOccurrenceInputSchema>

/** Closed error codes raised by {@link CloudScheduleService}. */
export type CloudScheduleErrorCode =
  | 'SCHEDULER_UNAVAILABLE'
  | 'PROJECT_SCHEDULER_DISABLED'
  | 'SCHEDULE_NOT_FOUND'
  | 'OCCURRENCE_NOT_FOUND'
  | 'SCHEDULE_ALREADY_STOPPED'
  | 'SCHEDULE_EXECUTION_PENDING'
  | 'INVALID_RECONCILIATION_STATE'
  | 'RECIPIENT_NOT_AUTHORIZED'
  | 'PROJECT_NOT_AUTHORIZED'
  | 'HOST_ADMIN_NOT_MANAGER'
  | 'NOT_DESIGNATED_MANAGER'
  | 'INVALID_SCHEDULE_INPUT'
  | 'DISPATCH_ID_CONFLICT'
  | 'CEILING_EXCEEDED'
  | 'IDENTITY_NOT_PROVISIONED'
  | 'IDENTITY_NOT_FOUND'
  | 'IDENTITY_DISABLED'
  | 'IDENTITY_REVOKED'
  | 'IDENTITY_DELEGATION_EXPIRED'
  | 'TARGET_NOT_AUTHORIZED'
  | 'RECIPIENT_DRIFT_REJECTED'
  | 'PROOF_REQUIRED'
  | 'PROOF_INVALID'
  | 'PROOF_EXPIRED'
  | 'PROOF_REPLAYED'
  | 'STORE_VERSION_NEWER'

/** Typed error with HTTP status code raised by {@link CloudScheduleService}. */
export class CloudScheduleError extends Error {
  /**
   * @param code - Closed schedule error code.
   * @param statusCode - HTTP status code for TLS admin responses.
   * @param message - Safe diagnostic message.
   */
  constructor(
    readonly code: CloudScheduleErrorCode,
    readonly statusCode: number,
    message: string,
  ) {
    super(message)
    this.name = 'CloudScheduleError'
  }
}

/** Outbound send outcome distinguishing Feishu message ID, DingTalk platform acceptance, uncertain loss, and definite failure. */
export type CloudScheduleOutboundOutcome =
  | { readonly kind: 'sent'; readonly messageId: string }
  | { readonly kind: 'platform_accepted'; readonly processQueryKey: string | null }
  | { readonly kind: 'uncertain'; readonly error: string }
  | { readonly kind: 'definite_failure'; readonly error: string }

/** Error thrown by a failed scheduled run while preserving observed step and token usage. */
export class ScheduledRunExecutionError extends Error {
  constructor(
    message: string,
    readonly usage: {
      readonly stepsUsed: number
      readonly tokensUsed: number
      readonly ceilingExceeded?: 'step' | 'token' | undefined
    },
    options?: { readonly cause?: unknown },
  ) {
    super(message, options)
    this.name = 'ScheduledRunExecutionError'
  }
}

/** Result returned by `executeScheduledRun` including optional step and token accounting. */
export interface ExecutedScheduledRunResult {
  readonly taskId: string
  readonly sessionId: string
  readonly replyText: string
  readonly stepsUsed?: number | undefined
  readonly tokensUsed?: number | undefined
}

/** Live authorization, execution, and outbound delivery hooks injected by the resident runtime. */
export interface CloudScheduleRuntimeHooks {
  readonly tenantId: string
  readonly isProjectAuthorized: (projectCode: string) => boolean
  readonly activeEmployeeId: () => string | null
  readonly resolveProjectTargetId?: ((projectCode: string, preferredTargetId?: string | null) => string | null) | undefined
  readonly checkScheduleTargetLive?: ((
    schedule: CloudScheduleRecord,
  ) => { readonly allowed: true } | { readonly allowed: false; readonly reason: string }) | undefined
  readonly resolveRecipientMemberId?: ((projectCode: string, recipient: CloudScheduleRecipient) => string | null) | undefined
  readonly getAuthorizationSeqs?: (() => { readonly authorizationSeq: number; readonly membershipAuthSeq: number }) | undefined
  readonly checkRecipientLiveAuthorization: (
    schedule: CloudScheduleRecord,
    options?: {
      readonly recipientOverride?: CloudScheduleRecipient | undefined
      readonly executionIdentity?: ProjectAgentIdentityRecord | undefined
      readonly phase?: 'admission' | 'execution' | 'delivery' | undefined
    },
  ) => { readonly allowed: true; readonly revisionId: string; readonly generation: number }
    | { readonly allowed: false; readonly reason: string }
  readonly executeScheduledRun: (input: {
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
  }) => Promise<ExecutedScheduledRunResult>
  readonly verifyScheduledDelivery?: ((input: {
    readonly schedule: CloudScheduleRecord
    readonly occurrence: CloudScheduleOccurrenceRecord
  }) => Promise<{ readonly allowed: true } | { readonly allowed: false; readonly reason: string }>) | undefined
  readonly sendOutboundMessage: (input: {
    readonly schedule: CloudScheduleRecord
    readonly occurrence: CloudScheduleOccurrenceRecord
    readonly text: string
  }) => Promise<CloudScheduleOutboundOutcome>
  readonly onOccurrenceUpdated?: ((occurrence: CloudScheduleOccurrenceRecord) => Promise<void> | void) | undefined
}

/** Live revocation or withdrawal event routed into {@link CloudScheduleService.handleLiveRevocation}. */
export type CloudScheduleLiveRevocationEvent =
  | { readonly kind: 'project_revoked'; readonly projectCode: string; readonly reason?: string | undefined }
  | { readonly kind: 'target_withdrawn'; readonly projectCode: string; readonly targetId: string; readonly revisionId?: string | undefined }
  | { readonly kind: 'revision_revoked'; readonly projectCode: string; readonly revisionId: string }
  | { readonly kind: 'member_removed'; readonly memberId: string }
  | { readonly kind: 'device_revoked'; readonly memberId: string; readonly deviceId: string }
  | { readonly kind: 'capability_disabled'; readonly employeeId: string; readonly projectCode?: string | undefined }

function canonicalizeOccurrenceAt(occurrenceAt: string): string {
  const parsed = Date.parse(occurrenceAt)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : occurrenceAt
}

/**
 * Compute the canonical idempotent occurrence key for one Phase C tenant-admin cloud schedule firing.
 *
 * @param scheduleRuleId - Durable schedule rule UUID.
 * @param occurrenceAt - Canonical ISO timestamp of the firing.
 * @param manual - Whether triggered manually rather than by timer.
 * @returns Stable occurrence key preventing duplicate execution or delivery.
 */
export function encodeCloudScheduleOccurrenceKey(
  scheduleRuleId: string,
  occurrenceAt: string,
  manual: boolean,
): string {
  const canonicalAt = canonicalizeOccurrenceAt(occurrenceAt)
  return manual
    ? `cloud-sched-manual:${scheduleRuleId}:${canonicalAt}`
    : `cloud-sched:${scheduleRuleId}:${canonicalAt}`
}

/**
 * Compute the canonical project-scoped idempotent occurrence key for one P2 project-owned schedule firing:
 * `(tenantId, projectCode, dispatchId, occurrenceAt, manual)`.
 *
 * @param tenantId - Owning tenant identifier.
 * @param projectCode - Project code within the tenant.
 * @param dispatchId - Tenant-unique dispatch identifier.
 * @param occurrenceAt - Canonical ISO timestamp of the firing.
 * @param manual - Whether triggered manually rather than by timer.
 * @returns Deterministic project-scoped occurrence key preventing duplicate execution or delivery.
 */
export function encodeProjectScheduleOccurrenceKey(
  tenantId: string,
  projectCode: string,
  dispatchId: string,
  occurrenceAt: string,
  manual: boolean,
): string {
  const canonicalAt = canonicalizeOccurrenceAt(occurrenceAt)
  return `project-sched:${tenantId}:${projectCode}:${dispatchId}:${canonicalAt}:${manual ? 'manual' : 'timer'}`
}

/**
 * Compute a deterministic SHA-256 fingerprint for a schedule recipient tuple to detect recipient drift.
 *
 * @param recipient - Bound schedule recipient.
 * @returns Lowercase 64-character hex SHA-256 fingerprint.
 */
export function computeScheduleRecipientFingerprint(recipient: CloudScheduleRecipient): string {
  return createHash('sha256').update(JSON.stringify([
    recipient.channel,
    recipient.appId,
    recipient.enterpriseId,
    recipient.personKey,
    recipient.memberId ?? null,
    recipient.destinationChatId,
    recipient.destinationType,
  ])).digest('hex')
}

function stableCanonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => stableCanonicalJson(item)).join(',')}]`
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryVal]) => entryVal !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableCanonicalJson(v)}`).join(',')}}`
}

/**
 * Compute the exact action-binding SHA-256 digest verified by Ed25519 `actionProof` and native OS
 * confirmation prompts for designated project manager schedule mutations.
 *
 * @param input - Tenant, project, action kind, and exact canonical action payload (excluding `actionProof`).
 * @returns Lowercase 64-character hex SHA-256 binding digest.
 */
export function computeProjectScheduleActionBindingDigest(input: {
  readonly tenantId: string
  readonly projectCode: string
  readonly action: ProjectScheduleActionKind
  readonly payload: Readonly<Record<string, unknown>>
}): string {
  const filtered: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(input.payload)) {
    if (key === 'actionProof' || val === undefined) continue
    filtered[key] = val
  }
  return createHash('sha256').update(stableCanonicalJson({
    domain: 'octopus.project.schedule.action.v1',
    tenantId: input.tenantId,
    projectCode: input.projectCode,
    action: input.action,
    payload: filtered,
  })).digest('hex')
}

/**
 * Compute the effective visible lifecycle status of a dedicated project agent execution identity.
 *
 * @param identity - Stored identity record.
 * @param nowMs - Reference epoch timestamp in milliseconds.
 * @returns Visible lifecycle status (`active`, `renewal_required`, `disabled`, or `revoked`).
 */
export function resolveProjectIdentityLifecycleStatus(
  identity: ProjectAgentIdentityRecord,
  nowMs: number = Date.now(),
): ProjectAgentIdentityEffectiveStatus {
  if (identity.status === 'revoked') return 'revoked'
  if (identity.status === 'disabled') return 'disabled'
  const expiresMs = Date.parse(identity.delegationExpiresAt)
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
    return 'renewal_required'
  }
  return 'active'
}

/**
 * Project a durable {@link ProjectAgentIdentityRecord} into its redacted public ACL and lifecycle view.
 *
 * @param identity - Stored project agent identity record.
 * @param nowMs - Reference timestamp for computing delegation expiry.
 * @returns Redacted public identity view with visible ACL and effective lifecycle status.
 */
export function toPublicProjectAgentIdentityView(
  identity: ProjectAgentIdentityRecord,
  nowMs: number = Date.now(),
): PublicProjectAgentIdentityView {
  return {
    identityId: identity.identityId,
    tenantId: identity.tenantId,
    projectCode: identity.projectCode,
    displayName: identity.displayName,
    status: identity.status,
    effectiveStatus: resolveProjectIdentityLifecycleStatus(identity, nowMs),
    rotationGeneration: identity.rotationGeneration,
    credentialFingerprint: identity.credentialFingerprint,
    identityAuthSeq: identity.identityAuthSeq,
    delegationExpiresAt: identity.delegationExpiresAt,
    acl: {
      projectCode: identity.projectCode,
      hostAdmin: false,
      allowedTools: [...identity.allowedTools],
      allowedChannels: [...identity.allowedChannels],
      allowedTargetIds: identity.allowedTargetIds === null ? null : [...identity.allowedTargetIds],
    },
    provisionedByMemberId: identity.provisionedByMemberId,
    provisionedAt: identity.provisionedAt,
    lastRotatedAt: identity.lastRotatedAt,
    lastRenewedAt: identity.lastRenewedAt,
    disabledAt: identity.disabledAt,
    disabledReason: identity.disabledReason,
    revokedAt: identity.revokedAt,
    revokedReason: identity.revokedReason,
    updatedAt: identity.updatedAt,
  }
}

/**
 * Atomically advance the `im_cloud_schedules` SQLite `units.version` stamp from v1 to v2.
 * Ensures downgraded v1 binaries fail closed after any v2 migration, identity, ceiling, or
 * project-schedule record is persisted.
 *
 * @param sqlitePath - Absolute SQLite database path.
 * @param targetVersion - Target schema version (defaults to {@link CLOUD_SCHEDULES_SCHEMA_VERSION}).
 * @returns Previous and resulting schema version.
 */
export function ensureCloudScheduleStoreUpgraded(
  sqlitePath: string,
  targetVersion: number = CLOUD_SCHEDULES_SCHEMA_VERSION,
): { readonly previousVersion: number | null; readonly currentVersion: number | null; readonly upgraded: boolean } {
  if (sqlitePath === ':memory:') {
    return { previousVersion: targetVersion, currentVersion: targetVersion, upgraded: false }
  }
  const db = new DatabaseSync(sqlitePath, { timeout: 5000 })
  try {
    db.exec('BEGIN IMMEDIATE')
    try {
      const tableExists = db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'units'",
      ).get() as { readonly name: string } | undefined
      if (!tableExists) {
        db.exec('COMMIT')
        return { previousVersion: null, currentVersion: null, upgraded: false }
      }
      const row = db.prepare('SELECT version FROM units WHERE name = ?').get(CLOUD_SCHEDULES_DOMAIN_NAME) as
        | { readonly version: number }
        | undefined
      if (row === undefined) {
        db.exec('COMMIT')
        return { previousVersion: null, currentVersion: null, upgraded: false }
      }
      if (row.version > targetVersion) {
        db.exec('ROLLBACK')
        throw new CloudScheduleError(
          'STORE_VERSION_NEWER',
          503,
          `Cloud schedule store schema v${row.version} is newer than supported v${targetVersion}`,
        )
      }
      if (row.version < targetVersion) {
        db.prepare('UPDATE units SET version = ? WHERE name = ? AND version < ?').run(
          targetVersion,
          CLOUD_SCHEDULES_DOMAIN_NAME,
          targetVersion,
        )
        db.exec('COMMIT')
        return { previousVersion: row.version, currentVersion: targetVersion, upgraded: true }
      }
      db.exec('COMMIT')
      return { previousVersion: row.version, currentVersion: row.version, upgraded: false }
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // Already rolled back or committed.
      }
      throw error
    }
  } finally {
    db.close()
  }
}

function formatCloudScheduledBody(schedule: CloudScheduleRecord, occurrenceAt: string, replyText: string): string {
  const header = schedule.ownershipKind === 'project_owned'
    ? [
      `[项目定时任务] ${schedule.title}`,
      `项目：${schedule.projectCode} · 调度：${schedule.dispatchId ?? schedule.scheduleRuleId}`,
      `触发时间：${occurrenceAt}`,
    ]
    : [
      `[定时任务] ${schedule.title}`,
      `触发时间：${occurrenceAt}`,
    ]
  return [...header, '', replyText].join('\n')
}

function validateTimingAgainstMinInterval(timing: ScheduleTiming, minIntervalSeconds: number): void {
  if (timing.kind === 'every' && timing.every_seconds < minIntervalSeconds) {
    throw new CloudScheduleError(
      'CEILING_EXCEEDED',
      403,
      `Schedule interval (${timing.every_seconds}s) is below tenant minimum (${minIntervalSeconds}s)`,
    )
  }
  if (timing.kind === 'after' && timing.after_seconds < minIntervalSeconds) {
    throw new CloudScheduleError(
      'CEILING_EXCEEDED',
      403,
      `Schedule delay (${timing.after_seconds}s) is below tenant minimum (${minIntervalSeconds}s)`,
    )
  }
}

function validateBudgetAgainstCeilings(budget: CloudScheduleBudget, ceilings: TenantScheduleCeilingsRecord): void {
  if (budget.maxStepsPerRun > ceilings.maxStepsPerRun) {
    throw new CloudScheduleError(
      'CEILING_EXCEEDED',
      403,
      `Requested maxStepsPerRun (${budget.maxStepsPerRun}) exceeds tenant ceiling (${ceilings.maxStepsPerRun})`,
    )
  }
  if (budget.maxRetriesPerOccurrence > ceilings.maxRetriesPerOccurrence) {
    throw new CloudScheduleError(
      'CEILING_EXCEEDED',
      403,
      `Requested maxRetriesPerOccurrence (${budget.maxRetriesPerOccurrence}) exceeds tenant ceiling (${ceilings.maxRetriesPerOccurrence})`,
    )
  }
  if (budget.maxConsecutiveFailures > ceilings.maxConsecutiveFailures) {
    throw new CloudScheduleError(
      'CEILING_EXCEEDED',
      403,
      `Requested maxConsecutiveFailures (${budget.maxConsecutiveFailures}) exceeds tenant ceiling (${ceilings.maxConsecutiveFailures})`,
    )
  }
  if (budget.maxTokensPerRun > ceilings.maxTokensPerRun) {
    throw new CloudScheduleError(
      'CEILING_EXCEEDED',
      403,
      `Requested maxTokensPerRun (${budget.maxTokensPerRun}) exceeds tenant ceiling (${ceilings.maxTokensPerRun})`,
    )
  }
  if (budget.maxTokensPerScheduleTotal > ceilings.maxTokensPerScheduleTotal) {
    throw new CloudScheduleError(
      'CEILING_EXCEEDED',
      403,
      `Requested maxTokensPerScheduleTotal (${budget.maxTokensPerScheduleTotal}) exceeds tenant ceiling (${ceilings.maxTokensPerScheduleTotal})`,
    )
  }
}

function defaultTenantCeilings(tenantId: string, nowIso: string, projectSchedulingEnabled: boolean): TenantScheduleCeilingsRecord {
  return {
    id: 'current',
    tenantId,
    projectSchedulingEnabled,
    maxActiveSchedulesPerProject: 10,
    maxActiveSchedulesPerTenant: 50,
    minIntervalSeconds: 60,
    maxStepsPerRun: 20,
    maxRetriesPerOccurrence: 2,
    maxConsecutiveFailures: 3,
    maxTokensPerRun: 32_000,
    maxTokensPerScheduleTotal: 500_000,
    maxTokensPerProjectDaily: 2_000_000,
    allowedChannels: ['feishu', 'dingtalk'],
    updatedByMemberId: 'system-default',
    updatedAt: nowIso,
  }
}

function stampKvTableWrites<K extends string, V>(table: KvTable<K, V>, stamp: () => void): KvTable<K, V> {
  return {
    get: key => table.get(key),
    entries: () => table.entries(),
    keys: () => table.keys(),
    get size() {
      return table.size
    },
    put: async (key, value) => {
      stamp()
      return table.put(key, value)
    },
    delete: key => table.delete(key),
    update: async (key, fn) => {
      stamp()
      return table.update(key, fn)
    },
  }
}

/**
 * Sole-writer lifecycle-managed cloud scheduler bound to the single mounted `@deepseek-ai/dsh-schedule`
 * instance, supporting both Phase C tenant-admin schedules and P2 project-owned schedules under
 * dedicated least-privilege project agent execution identities.
 */
export class CloudScheduleService {
  private readonly schedules: KvTable<string, CloudScheduleRecord>
  private readonly occurrences: KvTable<string, CloudScheduleOccurrenceRecord>
  private readonly identities: KvTable<string, ProjectAgentIdentityRecord>
  private readonly tenantCeilings: KvTable<string, TenantScheduleCeilingsRecord>
  private readonly actionChallenges: KvTable<string, ProjectScheduleActionChallengeRecord>
  private readonly ruleIdByServiceId = new Map<string, string>()
  private readonly inFlight = new Map<string, Promise<CloudScheduleOccurrenceRecord>>()
  private readonly ruleChains = new Map<string, Promise<unknown>>()
  private readonly activeExecutionsByRuleId = new Map<string, Set<string>>()
  private readonly activeAbortControllers = new Map<string, AbortController>()
  private readonly activeSchedulerDispatchCountByServiceId = new Map<string, number>()
  private readonly lastHandledOccurrenceKeyByRuleId = new Map<string, string>()
  private unregisterDispatcher: (() => void) | undefined
  private unregisterProjectDispatcher: (() => void) | undefined
  private closing = false
  private schemaStampedToV2 = false
  private readonly now: () => Date
  private readonly sqlitePath: string | undefined
  private readonly configProjectDispatcherEnabled: boolean

  /**
   * @param domain - Open `im_cloud_schedules` storage domain under the tenant writer lease.
   * @param scheduleService - Mounted `@deepseek-ai/dsh-schedule` service (optional; when absent scheduling reports unqualified).
   * @param hooks - Runtime authorization, execution, and outbound dispatch hooks.
   * @param options - Optional deterministic clock, SQLite path for atomic v2 version stamping, and dispatcher enablement config.
   */
  constructor(
    domain: Domain<typeof cloudSchedulesDomainSpec>,
    private readonly scheduleService: ScheduleService | undefined,
    private readonly hooks: CloudScheduleRuntimeHooks,
    options: {
      readonly now?: (() => Date) | undefined
      readonly sqlitePath?: string | undefined
      readonly projectDispatcherEnabled?: boolean | undefined
    } = {},
  ) {
    const stamp = () => { this.stampV2SchemaIfNeeded() }
    this.schedules = stampKvTableWrites(domain.table('schedules'), stamp)
    this.occurrences = stampKvTableWrites(domain.table('occurrences'), stamp)
    this.identities = stampKvTableWrites(domain.table('identities'), stamp)
    this.tenantCeilings = stampKvTableWrites(domain.table('tenant_ceilings'), stamp)
    this.actionChallenges = stampKvTableWrites(domain.table('action_challenges'), stamp)
    this.now = options.now ?? (() => new Date())
    this.sqlitePath = options.sqlitePath
    this.configProjectDispatcherEnabled = options.projectDispatcherEnabled ?? true
  }

  /**
   * Whether the underlying `@deepseek-ai/dsh-schedule` service is mounted and attached.
   *
   * @returns `true` when `scheduleService` is attached.
   */
  isMounted(): boolean {
    return this.scheduleService !== undefined
  }

  /**
   * Whether the dispatcher is mounted and actively registered for occurrence execution.
   *
   * @returns `true` when the service is mounted and the dispatcher is registered.
   */
  isQualified(): boolean {
    return this.scheduleService !== undefined && this.unregisterDispatcher !== undefined
  }

  /**
   * Whether P2 project-owned schedule dispatch is both mounted, registered, and enabled by
   * runtime configuration and persisted host-administrator tenant ceilings.
   *
   * @returns `true` when project-owned schedule execution is active and allowed.
   */
  isProjectDispatcherEnabled(): boolean {
    if (!this.configProjectDispatcherEnabled) return false
    if (this.scheduleService === undefined || this.unregisterProjectDispatcher === undefined) return false
    return this.getTenantCeilings().projectSchedulingEnabled
  }

  private stampV2SchemaIfNeeded(): void {
    if (this.schemaStampedToV2 || this.sqlitePath === undefined || this.sqlitePath === ':memory:') return
    ensureCloudScheduleStoreUpgraded(this.sqlitePath, CLOUD_SCHEDULES_SCHEMA_VERSION)
    this.schemaStampedToV2 = true
  }

  /**
   * Read the effective host-administrator tenant-wide schedule ceilings.
   *
   * @returns Persisted tenant ceilings or validated defaults.
   */
  getTenantCeilings(): TenantScheduleCeilingsRecord {
    const stored = this.tenantCeilings.get('current')
    if (stored) {
      return {
        ...stored,
        projectSchedulingEnabled: this.configProjectDispatcherEnabled && stored.projectSchedulingEnabled,
      }
    }
    return defaultTenantCeilings(
      this.hooks.tenantId,
      this.now().toISOString(),
      this.configProjectDispatcherEnabled,
    )
  }

  /**
   * Update host-administrator tenant-wide schedule ceilings and Linux project dispatcher enablement.
   * Caller MUST already be verified as an SSH-authenticated host administrator.
   *
   * @param rawInput - Partial ceiling updates.
   * @param actorMemberId - SSH-verified host administrator member ID.
   * @returns Persisted tenant ceilings record.
   */
  async setTenantCeilings(
    rawInput: UpdateTenantScheduleCeilingsInput,
    actorMemberId: string,
  ): Promise<TenantScheduleCeilingsRecord> {
    const parsed = updateTenantScheduleCeilingsInputSchema.safeParse(rawInput)
    if (!parsed.success) {
      throw new CloudScheduleError(
        'INVALID_SCHEDULE_INPUT',
        400,
        parsed.error.issues[0]?.message ?? 'Invalid tenant schedule ceilings input',
      )
    }
    const existing = this.tenantCeilings.get('current')
      ?? defaultTenantCeilings(this.hooks.tenantId, this.now().toISOString(), this.configProjectDispatcherEnabled)
    const nowIso = this.now().toISOString()
    const next: TenantScheduleCeilingsRecord = {
      id: 'current',
      tenantId: this.hooks.tenantId,
      projectSchedulingEnabled: parsed.data.projectSchedulingEnabled ?? existing.projectSchedulingEnabled,
      maxActiveSchedulesPerProject: parsed.data.maxActiveSchedulesPerProject ?? existing.maxActiveSchedulesPerProject,
      maxActiveSchedulesPerTenant: parsed.data.maxActiveSchedulesPerTenant ?? existing.maxActiveSchedulesPerTenant,
      minIntervalSeconds: parsed.data.minIntervalSeconds ?? existing.minIntervalSeconds,
      maxStepsPerRun: parsed.data.maxStepsPerRun ?? existing.maxStepsPerRun,
      maxRetriesPerOccurrence: parsed.data.maxRetriesPerOccurrence ?? existing.maxRetriesPerOccurrence,
      maxConsecutiveFailures: parsed.data.maxConsecutiveFailures ?? existing.maxConsecutiveFailures,
      maxTokensPerRun: parsed.data.maxTokensPerRun ?? existing.maxTokensPerRun,
      maxTokensPerScheduleTotal: parsed.data.maxTokensPerScheduleTotal ?? existing.maxTokensPerScheduleTotal,
      maxTokensPerProjectDaily: parsed.data.maxTokensPerProjectDaily ?? existing.maxTokensPerProjectDaily,
      allowedChannels: parsed.data.allowedChannels ?? existing.allowedChannels,
      updatedByMemberId: actorMemberId,
      updatedAt: nowIso,
    }
    this.stampV2SchemaIfNeeded()
    await this.tenantCeilings.put('current', next)
    if (!next.projectSchedulingEnabled) {
      this.abortActiveProjectExecutions()
    }
    return this.getTenantCeilings()
  }

  private nextIdentityAuthSeq(): number {
    let maxSeq = 0
    for (const [, identity] of this.identities.entries()) {
      if (identity.identityAuthSeq > maxSeq) maxSeq = identity.identityAuthSeq
    }
    return maxSeq + 1
  }

  /**
   * Provision a new dedicated least-privilege project agent execution identity for `projectCode`.
   * Caller MUST be an SSH-verified host administrator. Automatically supersedes any older active
   * identity for the same project only if none is active, or rejects if an active/disabled identity
   * already exists (rotate/renew/revoke the existing identity explicitly instead).
   *
   * @param rawInput - Project code, display name, visible least-privilege ACL, and delegation expiry.
   * @param actorMemberId - SSH-verified host administrator member ID.
   * @returns Redacted public view of the newly provisioned identity.
   */
  async provisionProjectIdentity(
    rawInput: ProvisionProjectIdentityInput,
    actorMemberId: string,
  ): Promise<PublicProjectAgentIdentityView> {
    const parsed = provisionProjectIdentityInputSchema.safeParse(rawInput)
    if (!parsed.success) {
      throw new CloudScheduleError(
        'INVALID_SCHEDULE_INPUT',
        400,
        parsed.error.issues[0]?.message ?? 'Invalid project agent identity input',
      )
    }
    const input = parsed.data
    if (!this.hooks.isProjectAuthorized(input.projectCode)) {
      throw new CloudScheduleError(
        'PROJECT_NOT_AUTHORIZED',
        403,
        `Project '${input.projectCode}' is not authorized on this tenant`,
      )
    }
    const existingNonRevoked = this.findLatestIdentityRecordForProject(input.projectCode, { includeRevoked: false })
    if (existingNonRevoked !== undefined) {
      throw new CloudScheduleError(
        'INVALID_SCHEDULE_INPUT',
        409,
        `Project '${input.projectCode}' already has a non-revoked agent identity '${existingNonRevoked.identityId}'; rotate, renew, or revoke it first`,
      )
    }
    const nowMs = this.now().getTime()
    const nowIso = new Date(nowMs).toISOString()
    const delegationExpiresAt = input.delegationExpiresAt
      ?? new Date(nowMs + (input.delegationTtlMs ?? DEFAULT_PROJECT_IDENTITY_DELEGATION_TTL_MS)).toISOString()
    if (!Number.isFinite(Date.parse(delegationExpiresAt)) || Date.parse(delegationExpiresAt) <= nowMs) {
      throw new CloudScheduleError(
        'INVALID_SCHEDULE_INPUT',
        400,
        'Project agent identity delegationExpiresAt must be in the future',
      )
    }
    const identityId = randomUUID()
    const credentialFingerprint = createHash('sha256')
      .update(`${this.hooks.tenantId}:${input.projectCode}:${identityId}:gen1:${randomBytes(32).toString('hex')}`)
      .digest('hex')
    const record: ProjectAgentIdentityRecord = {
      identityId,
      tenantId: this.hooks.tenantId,
      projectCode: input.projectCode,
      displayName: input.displayName ?? `Project Agent (${input.projectCode})`,
      hostAdmin: false,
      status: 'active',
      rotationGeneration: 1,
      credentialFingerprint,
      identityAuthSeq: this.nextIdentityAuthSeq(),
      allowedTools: [...new Set(input.allowedTools)],
      allowedChannels: [...new Set(input.allowedChannels)],
      allowedTargetIds: input.allowedTargetIds === null ? null : [...new Set(input.allowedTargetIds)],
      delegationExpiresAt,
      provisionedByMemberId: actorMemberId,
      provisionedAt: nowIso,
      lastRotatedByMemberId: null,
      lastRotatedAt: null,
      lastRenewedByMemberId: null,
      lastRenewedAt: null,
      disabledByMemberId: null,
      disabledAt: null,
      disabledReason: null,
      revokedByMemberId: null,
      revokedAt: null,
      revokedReason: null,
      updatedAt: nowIso,
    }
    this.stampV2SchemaIfNeeded()
    await this.identities.put(record.identityId, record)
    return toPublicProjectAgentIdentityView(record, nowMs)
  }

  /**
   * Rotate a dedicated project agent execution identity's credential generation without revoking it.
   * Caller MUST be an SSH-verified host administrator.
   *
   * @param rawInput - Identity UUID and optional audit reason.
   * @param actorMemberId - SSH-verified host administrator member ID.
   * @returns Updated public identity view.
   */
  async rotateProjectIdentity(
    rawInput: RotateProjectIdentityInput,
    actorMemberId: string,
  ): Promise<PublicProjectAgentIdentityView> {
    const parsed = rotateProjectIdentityInputSchema.safeParse(rawInput)
    if (!parsed.success) {
      throw new CloudScheduleError('INVALID_SCHEDULE_INPUT', 400, 'Valid identityId is required to rotate identity')
    }
    const existing = this.identities.get(parsed.data.identityId)
    if (!existing) {
      throw new CloudScheduleError('IDENTITY_NOT_FOUND', 404, `Project agent identity '${parsed.data.identityId}' was not found`)
    }
    if (existing.status === 'revoked') {
      throw new CloudScheduleError('IDENTITY_REVOKED', 409, `Revoked project agent identity '${existing.identityId}' cannot be rotated`)
    }
    const nowMs = this.now().getTime()
    const nowIso = new Date(nowMs).toISOString()
    const nextGeneration = existing.rotationGeneration + 1
    const nextFingerprint = createHash('sha256')
      .update(`${existing.tenantId}:${existing.projectCode}:${existing.identityId}:gen${nextGeneration}:${randomBytes(32).toString('hex')}`)
      .digest('hex')
    const updated: ProjectAgentIdentityRecord = {
      ...existing,
      rotationGeneration: nextGeneration,
      credentialFingerprint: nextFingerprint,
      identityAuthSeq: this.nextIdentityAuthSeq(),
      lastRotatedByMemberId: actorMemberId,
      lastRotatedAt: nowIso,
      updatedAt: nowIso,
    }
    this.stampV2SchemaIfNeeded()
    await this.identities.put(updated.identityId, updated)
    return toPublicProjectAgentIdentityView(updated, nowMs)
  }

  /**
   * Renew a dedicated project agent execution identity's delegation expiry.
   * Caller MUST be an SSH-verified host administrator.
   *
   * @param rawInput - Identity UUID and new `delegationExpiresAt` or `delegationTtlMs`.
   * @param actorMemberId - SSH-verified host administrator member ID.
   * @returns Updated public identity view.
   */
  async renewProjectIdentity(
    rawInput: RenewProjectIdentityInput,
    actorMemberId: string,
  ): Promise<PublicProjectAgentIdentityView> {
    const parsed = renewProjectIdentityInputSchema.safeParse(rawInput)
    if (!parsed.success) {
      throw new CloudScheduleError('INVALID_SCHEDULE_INPUT', 400, 'Valid identityId is required to renew delegation')
    }
    const existing = this.identities.get(parsed.data.identityId)
    if (!existing) {
      throw new CloudScheduleError('IDENTITY_NOT_FOUND', 404, `Project agent identity '${parsed.data.identityId}' was not found`)
    }
    if (existing.status === 'revoked') {
      throw new CloudScheduleError('IDENTITY_REVOKED', 409, `Revoked project agent identity '${existing.identityId}' cannot be renewed`)
    }
    const nowMs = this.now().getTime()
    const nowIso = new Date(nowMs).toISOString()
    const nextExpiresAt = parsed.data.delegationExpiresAt
      ?? new Date(nowMs + (parsed.data.delegationTtlMs ?? DEFAULT_PROJECT_IDENTITY_DELEGATION_TTL_MS)).toISOString()
    if (!Number.isFinite(Date.parse(nextExpiresAt)) || Date.parse(nextExpiresAt) <= nowMs) {
      throw new CloudScheduleError('INVALID_SCHEDULE_INPUT', 400, 'Renewed delegationExpiresAt must be in the future')
    }
    const updated: ProjectAgentIdentityRecord = {
      ...existing,
      delegationExpiresAt: nextExpiresAt,
      identityAuthSeq: this.nextIdentityAuthSeq(),
      lastRenewedByMemberId: actorMemberId,
      lastRenewedAt: nowIso,
      updatedAt: nowIso,
    }
    this.stampV2SchemaIfNeeded()
    await this.identities.put(updated.identityId, updated)
    return toPublicProjectAgentIdentityView(updated, nowMs)
  }

  /**
   * Independently disable a dedicated project agent execution identity.
   * Immediately blocks admission, execution, delivery, outstanding occurrences, and restart
   * recovery even when the project, target, and recipients remain authorized.
   * Caller MUST be an SSH-verified host administrator.
   *
   * @param rawInput - Identity UUID and optional disable reason.
   * @param actorMemberId - SSH-verified host administrator member ID.
   * @returns Updated public identity view.
   */
  async disableProjectIdentity(
    rawInput: ProjectIdentityLifecycleMutationInput,
    actorMemberId: string,
  ): Promise<PublicProjectAgentIdentityView> {
    const parsed = projectIdentityLifecycleMutationSchema.safeParse(rawInput)
    if (!parsed.success) {
      throw new CloudScheduleError('INVALID_SCHEDULE_INPUT', 400, 'Valid identityId is required to disable identity')
    }
    const existing = this.identities.get(parsed.data.identityId)
    if (!existing) {
      throw new CloudScheduleError('IDENTITY_NOT_FOUND', 404, `Project agent identity '${parsed.data.identityId}' was not found`)
    }
    if (existing.status === 'revoked') {
      throw new CloudScheduleError('IDENTITY_REVOKED', 409, `Project agent identity '${existing.identityId}' is already permanently revoked`)
    }
    const nowMs = this.now().getTime()
    const nowIso = new Date(nowMs).toISOString()
    const updated: ProjectAgentIdentityRecord = {
      ...existing,
      status: 'disabled',
      identityAuthSeq: this.nextIdentityAuthSeq(),
      disabledByMemberId: actorMemberId,
      disabledAt: nowIso,
      disabledReason: parsed.data.reason?.trim() || 'Disabled by host administrator',
      updatedAt: nowIso,
    }
    this.stampV2SchemaIfNeeded()
    await this.identities.put(updated.identityId, updated)
    this.abortActiveExecutionsForIdentity(updated.identityId)
    await this.suppressOutstandingPendingOccurrencesForIdentity(
      updated.identityId,
      `IDENTITY_DISABLED: ${updated.disabledReason}`,
    )
    return toPublicProjectAgentIdentityView(updated, nowMs)
  }

  /**
   * Re-enable a previously disabled (never revoked) project agent execution identity.
   * Caller MUST be an SSH-verified host administrator.
   *
   * @param rawInput - Identity UUID.
   * @param actorMemberId - SSH-verified host administrator member ID.
   * @returns Updated public identity view.
   */
  async enableProjectIdentity(
    rawInput: ProjectIdentityLifecycleMutationInput,
    actorMemberId: string,
  ): Promise<PublicProjectAgentIdentityView> {
    void actorMemberId
    const parsed = projectIdentityLifecycleMutationSchema.safeParse(rawInput)
    if (!parsed.success) {
      throw new CloudScheduleError('INVALID_SCHEDULE_INPUT', 400, 'Valid identityId is required to enable identity')
    }
    const existing = this.identities.get(parsed.data.identityId)
    if (!existing) {
      throw new CloudScheduleError('IDENTITY_NOT_FOUND', 404, `Project agent identity '${parsed.data.identityId}' was not found`)
    }
    if (existing.status === 'revoked') {
      throw new CloudScheduleError('IDENTITY_REVOKED', 409, `Revoked project agent identity '${existing.identityId}' cannot be re-enabled`)
    }
    const nowMs = this.now().getTime()
    const nowIso = new Date(nowMs).toISOString()
    const updated: ProjectAgentIdentityRecord = {
      ...existing,
      status: 'active',
      identityAuthSeq: this.nextIdentityAuthSeq(),
      disabledByMemberId: null,
      disabledAt: null,
      disabledReason: null,
      updatedAt: nowIso,
    }
    this.stampV2SchemaIfNeeded()
    await this.identities.put(updated.identityId, updated)
    return toPublicProjectAgentIdentityView(updated, nowMs)
  }

  /**
   * Permanently revoke a dedicated project agent execution identity.
   * Immediately blocks admission, execution, delivery, outstanding occurrences, and restart
   * recovery even when the project, target, and recipients remain authorized.
   * Caller MUST be an SSH-verified host administrator.
   *
   * @param rawInput - Identity UUID and optional revocation reason.
   * @param actorMemberId - SSH-verified host administrator member ID.
   * @returns Updated public identity view.
   */
  async revokeProjectIdentity(
    rawInput: ProjectIdentityLifecycleMutationInput,
    actorMemberId: string,
  ): Promise<PublicProjectAgentIdentityView> {
    const parsed = projectIdentityLifecycleMutationSchema.safeParse(rawInput)
    if (!parsed.success) {
      throw new CloudScheduleError('INVALID_SCHEDULE_INPUT', 400, 'Valid identityId is required to revoke identity')
    }
    const existing = this.identities.get(parsed.data.identityId)
    if (!existing) {
      throw new CloudScheduleError('IDENTITY_NOT_FOUND', 404, `Project agent identity '${parsed.data.identityId}' was not found`)
    }
    if (existing.status === 'revoked') {
      return toPublicProjectAgentIdentityView(existing, this.now().getTime())
    }
    const nowMs = this.now().getTime()
    const nowIso = new Date(nowMs).toISOString()
    const updated: ProjectAgentIdentityRecord = {
      ...existing,
      status: 'revoked',
      identityAuthSeq: this.nextIdentityAuthSeq(),
      revokedByMemberId: actorMemberId,
      revokedAt: nowIso,
      revokedReason: parsed.data.reason?.trim() || 'Revoked by host administrator',
      updatedAt: nowIso,
    }
    this.stampV2SchemaIfNeeded()
    await this.identities.put(updated.identityId, updated)
    this.abortActiveExecutionsForIdentity(updated.identityId)
    await this.suppressOutstandingPendingOccurrencesForIdentity(
      updated.identityId,
      `IDENTITY_REVOKED: ${updated.revokedReason}`,
    )
    return toPublicProjectAgentIdentityView(updated, nowMs)
  }

  /**
   * Read the raw stored identity record by exact `identityId` (used internally and by resident tool gate).
   *
   * @param identityId - Dedicated project agent identity UUID.
   * @returns Stored record or undefined.
   */
  getProjectIdentityRecordById(identityId: string): ProjectAgentIdentityRecord | undefined {
    return this.identities.get(identityId)
  }

  private findLatestIdentityRecordForProject(
    projectCode: string,
    options: { readonly includeRevoked: boolean },
  ): ProjectAgentIdentityRecord | undefined {
    let best: ProjectAgentIdentityRecord | undefined
    for (const [, record] of this.identities.entries()) {
      if (record.projectCode !== projectCode) continue
      if (!options.includeRevoked && record.status === 'revoked') continue
      if (best === undefined || record.identityAuthSeq > best.identityAuthSeq) {
        best = record
      }
    }
    return best
  }

  /**
   * Read the current visible project agent execution identity (ACL + lifecycle status) for `projectCode`.
   * Prefers non-revoked identities, falling back to the latest revoked identity so callers see
   * revoked lifecycle status clearly.
   *
   * @param projectCode - Target project code.
   * @returns Public identity view, or `null` if no identity has been provisioned yet.
   */
  getProjectIdentity(projectCode: string): PublicProjectAgentIdentityView | null {
    const activeOrDisabled = this.findLatestIdentityRecordForProject(projectCode, { includeRevoked: false })
    const resolved = activeOrDisabled ?? this.findLatestIdentityRecordForProject(projectCode, { includeRevoked: true })
    if (!resolved) return null
    return toPublicProjectAgentIdentityView(resolved, this.now().getTime())
  }

  /**
   * List all provisioned dedicated project agent execution identities (optionally filtered to allowed projects).
   *
   * @param allowedProjects - Optional allowlist of authorized project codes.
   * @returns Public identity views ordered newest auth sequence first.
   */
  listProjectIdentities(allowedProjects?: readonly string[]): readonly PublicProjectAgentIdentityView[] {
    const allowedSet = allowedProjects !== undefined ? new Set(allowedProjects) : undefined
    const nowMs = this.now().getTime()
    return [...this.identities.entries()]
      .map(([, rec]) => rec)
      .filter(rec => allowedSet === undefined || allowedSet.has(rec.projectCode))
      .sort((a, b) => b.identityAuthSeq - a.identityAuthSeq)
      .map(rec => toPublicProjectAgentIdentityView(rec, nowMs))
  }

  /**
   * Verify whether a dedicated project agent execution identity is live and permitted to execute
   * or deliver an occurrence.
   *
   * @param identityId - Dedicated project agent identity UUID.
   * @param projectCode - Expected project code.
   * @param phase - Lifecycle check point (`admission`, `execution`, or `delivery`).
   * @returns Live identity record when allowed, or structured denial code and message.
   */
  verifyProjectIdentityLive(
    identityId: string,
    projectCode: string,
    phase: 'admission' | 'execution' | 'delivery',
  ):
    | { readonly allowed: true; readonly identity: ProjectAgentIdentityRecord }
    | { readonly allowed: false; readonly code: CloudScheduleErrorCode; readonly reason: string } {
    const identity = this.identities.get(identityId)
    if (!identity) {
      return {
        allowed: false,
        code: 'IDENTITY_NOT_FOUND',
        reason: `Project agent execution identity '${identityId}' was not found`,
      }
    }
    if (identity.projectCode !== projectCode) {
      return {
        allowed: false,
        code: 'PROJECT_NOT_AUTHORIZED',
        reason: `Project agent identity '${identityId}' belongs to project '${identity.projectCode}', not '${projectCode}'`,
      }
    }
    if (identity.status === 'revoked') {
      return {
        allowed: false,
        code: 'IDENTITY_REVOKED',
        reason: `IDENTITY_REVOKED: Project agent execution identity '${identityId}' has been revoked${identity.revokedReason ? ` (${identity.revokedReason})` : ''}`,
      }
    }
    if (identity.status === 'disabled') {
      return {
        allowed: false,
        code: 'IDENTITY_DISABLED',
        reason: `IDENTITY_DISABLED: Project agent execution identity '${identityId}' is disabled${identity.disabledReason ? ` (${identity.disabledReason})` : ''}`,
      }
    }
    if (phase === 'admission') {
      const expiresMs = Date.parse(identity.delegationExpiresAt)
      if (!Number.isFinite(expiresMs) || expiresMs <= this.now().getTime()) {
        return {
          allowed: false,
          code: 'IDENTITY_DELEGATION_EXPIRED',
          reason: `IDENTITY_DELEGATION_EXPIRED: Project agent identity '${identityId}' delegation expired at ${identity.delegationExpiresAt}; host-administrator renewal required`,
        }
      }
    }
    return { allowed: true, identity }
  }

  /**
   * Issue a single-use, short-lived, binding-digest-locked challenge for an enrolled designated
   * project manager device to sign with its Ed25519 key (`actionProof`).
   *
   * @param input - Project, manager member/device IDs, action kind, and exact action payload.
   * @returns Challenge metadata, canonical `payloadToSign`, and computed `bindingDigest`.
   */
  async issueProjectScheduleActionChallenge(input: {
    readonly projectCode: string
    readonly memberId: string
    readonly deviceId: string
    readonly action: ProjectScheduleActionKind
    readonly payload: Readonly<Record<string, unknown>>
    readonly ttlMs?: number | undefined
  }): Promise<{
    readonly challengeId: string
    readonly bindingDigest: string
    readonly payloadToSign: string
    readonly expiresAt: string
  }> {
    const nowMs = this.now().getTime()
    const ttlMs = Math.min(Math.max(input.ttlMs ?? DEFAULT_SCHEDULE_ACTION_CHALLENGE_TTL_MS, 5_000), 900_000)
    const challengeId = randomUUID()
    const nonce = randomBytes(16).toString('hex')
    const bindingDigest = computeProjectScheduleActionBindingDigest({
      tenantId: this.hooks.tenantId,
      projectCode: input.projectCode,
      action: input.action,
      payload: input.payload,
    })
    const expiresAt = new Date(nowMs + ttlMs).toISOString()
    const payloadToSign = [
      'dsh-project-schedule-action-v1',
      this.hooks.tenantId,
      input.projectCode,
      input.memberId,
      input.deviceId,
      challengeId,
      input.action,
      bindingDigest,
      nonce,
      expiresAt,
    ].join('\n')
    const record: ProjectScheduleActionChallengeRecord = {
      challengeId,
      tenantId: this.hooks.tenantId,
      projectCode: input.projectCode,
      memberId: input.memberId,
      deviceId: input.deviceId,
      action: input.action,
      bindingDigest,
      nonce,
      payloadToSign,
      status: 'pending',
      expiresAt,
      consumedAt: null,
      createdAt: new Date(nowMs).toISOString(),
    }
    this.stampV2SchemaIfNeeded()
    await this.actionChallenges.put(challengeId, record)
    return { challengeId, bindingDigest, payloadToSign, expiresAt }
  }

  /**
   * Verify and atomically consume a single-use Ed25519 `actionProof` signed by an enrolled
   * designated project manager device, bound to exact tenant, project, actor, action, and payload digest.
   *
   * @param input - Expected actor, device public key PEM, action, payload, and supplied `actionProof`.
   */
  async verifyAndConsumeProjectScheduleActionProof(input: {
    readonly projectCode: string
    readonly memberId: string
    readonly deviceId: string
    readonly devicePublicKeyPem: string
    readonly action: ProjectScheduleActionKind
    readonly payload: Readonly<Record<string, unknown>>
    readonly actionProof: ProjectScheduleActionProof | undefined
  }): Promise<void> {
    if (!input.actionProof) {
      throw new CloudScheduleError(
        'PROOF_REQUIRED',
        403,
        'Project schedule mutation requires a signed single-use Ed25519 actionProof',
      )
    }
    const challenge = this.actionChallenges.get(input.actionProof.challengeId)
    if (!challenge) {
      throw new CloudScheduleError('PROOF_INVALID', 403, 'Unknown project schedule action challenge')
    }
    if (challenge.status === 'consumed') {
      throw new CloudScheduleError('PROOF_REPLAYED', 409, 'Project schedule actionProof has already been consumed')
    }
    const nowMs = this.now().getTime()
    if (challenge.status === 'expired' || Date.parse(challenge.expiresAt) <= nowMs) {
      if (challenge.status !== 'expired') {
        await this.actionChallenges.put(challenge.challengeId, { ...challenge, status: 'expired' })
      }
      throw new CloudScheduleError('PROOF_EXPIRED', 410, 'Project schedule actionProof challenge has expired')
    }
    if (
      challenge.tenantId !== this.hooks.tenantId
      || challenge.projectCode !== input.projectCode
      || challenge.memberId !== input.memberId
      || challenge.deviceId !== input.deviceId
      || input.actionProof.deviceId !== input.deviceId
      || challenge.action !== input.action
    ) {
      throw new CloudScheduleError('PROOF_INVALID', 403, 'Project schedule actionProof does not match caller, project, or action')
    }
    const expectedDigest = computeProjectScheduleActionBindingDigest({
      tenantId: this.hooks.tenantId,
      projectCode: input.projectCode,
      action: input.action,
      payload: input.payload,
    })
    if (challenge.bindingDigest !== expectedDigest) {
      throw new CloudScheduleError('PROOF_INVALID', 403, 'Project schedule actionProof binding digest does not match request payload')
    }
    const verified = verifyDeviceKeySignature(
      input.devicePublicKeyPem,
      challenge.payloadToSign,
      input.actionProof.signatureBase64,
    )
    if (!verified) {
      throw new CloudScheduleError('PROOF_INVALID', 403, 'Project schedule actionProof cryptographic signature verification failed')
    }
    await this.actionChallenges.put(challenge.challengeId, {
      ...challenge,
      status: 'consumed',
      consumedAt: new Date(nowMs).toISOString(),
    })
  }

  /**
   * Register both the Phase C tenant-admin dispatcher and the P2 project-schedule dispatcher on
   * the ONE mounted `ScheduleService`, reconcile all persisted schedules, and settle any occurrence
   * whose execution completed before a crash without duplicating execution or auto-replaying
   * uncertain sends.
   */
  async reconcileStartup(): Promise<void> {
    // Always settle any in-flight 'sending' occurrences conservatively to 'uncertain' on startup
    // (even if the scheduler is currently unmounted) so an interrupted non-idempotent send never replays.
    for (const [, occurrence] of this.occurrences.entries()) {
      if (
        occurrence.deliveryStatus === 'sending'
        || (occurrence.executionStatus === 'completed' && occurrence.deliveryStatus === 'pending' && occurrence.sendStartedAt !== null)
      ) {
        const uncertain: CloudScheduleOccurrenceRecord = {
          ...occurrence,
          deliveryStatus: 'uncertain',
          reason: 'Process restarted while scheduled outbound delivery was in flight; manual reconciliation required',
          updatedAt: this.now().toISOString(),
        }
        await this.occurrences.put(uncertain.occurrenceKey, uncertain)
        await this.hooks.onOccurrenceUpdated?.(uncertain)
      }
    }

    // Reconcile durable rule accounting from persisted terminal occurrences BEFORE checking
    // ScheduleService mount status, pre-send delivery, or registering timers so any partial
    // write (terminal occurrence persisted before schedule update) recovers idempotently.
    for (const [scheduleRuleId] of this.schedules.entries()) {
      await this.withRuleLock(scheduleRuleId, () => this.reconcileRuleAccountingLocked(scheduleRuleId))
    }

    if (this.scheduleService === undefined) return
    this.unregisterDispatcher?.()
    this.unregisterDispatcher = undefined
    this.unregisterProjectDispatcher?.()
    this.unregisterProjectDispatcher = undefined

    const nowMs = this.now().getTime()
    const nowIso = new Date(nowMs).toISOString()

    for (const [, schedule] of this.schedules.entries()) {
      let current = schedule
      // Evaluate persisted stop conditions, project authorization, and live target/revision validity
      // on startup so expired, withdrawn, or revoked schedules never re-arm timers after restart.
      if (current.state === 'active' || current.state === 'paused') {
        const stopReason = current.state === 'active'
          ? this.evaluateStopConditionReason(current, nowMs)
          : null
        if (stopReason !== null) {
          current = {
            ...current,
            state: 'completed',
            stopReason,
            stoppedAt: nowIso,
            updatedAt: nowIso,
          }
          await this.schedules.put(current.scheduleRuleId, current)
        } else if (current.ownershipKind === 'project_owned' && !this.hooks.isProjectAuthorized(current.projectCode)) {
          current = {
            ...current,
            state: 'suspended',
            stopReason: 'Project authorization revoked before startup reconciliation',
            stoppedAt: nowIso,
            updatedAt: nowIso,
          }
          await this.schedules.put(current.scheduleRuleId, current)
        } else if (current.ownershipKind === 'project_owned' && this.hooks.checkScheduleTargetLive !== undefined) {
          const targetCheck = this.hooks.checkScheduleTargetLive(current)
          if (!targetCheck.allowed) {
            current = {
              ...current,
              state: 'suspended',
              stopReason: `Target or revision unavailable on startup: ${targetCheck.reason}`,
              stoppedAt: nowIso,
              updatedAt: nowIso,
            }
            await this.schedules.put(current.scheduleRuleId, current)
          }
        }
      }

      const dispatcherId = current.ownershipKind === 'project_owned'
        ? PROJECT_SCHEDULE_DISPATCHER_ID
        : CLOUD_SCHEDULE_DISPATCHER_ID

      if (current.scheduleServiceId !== null) {
        const existing = await this.scheduleService.view({ id: ScheduleId(current.scheduleServiceId) })
        if (!('code' in existing)) {
          this.ruleIdByServiceId.set(current.scheduleServiceId, current.scheduleRuleId)
          const shouldBeActive = current.state === 'active'
          if ((existing.status === 'active') !== shouldBeActive) {
            await this.scheduleService.edit({
              id: ScheduleId(current.scheduleServiceId),
              action: 'update',
              patch: { active: shouldBeActive },
            })
          }
          continue
        }
      }

      if (current.state === 'active') {
        const created = await this.scheduleService.create({
          title: current.title,
          prompt: current.prompt,
          timing: current.timing,
          target: { kind: 'new' },
          dispatcherId,
        })
        this.ruleIdByServiceId.set(created.id, current.scheduleRuleId)
        await this.schedules.put(current.scheduleRuleId, {
          ...current,
          scheduleServiceId: created.id,
          updatedAt: nowIso,
        })
      }
    }

    // Deliver only genuinely pre-send completed occurrences (sendStartedAt === null) after startup
    // before registering occurrence dispatchers so any completion deactivates the underlying task
    // before due timers wake. Pre-send revalidation inside deliverCompletedOccurrence blocks any
    // disabled/revoked project identity, revoked project/target/recipient, or recipient drift!
    for (const [, occurrence] of this.occurrences.entries()) {
      if (occurrence.executionStatus === 'completed' && occurrence.deliveryStatus === 'pending' && occurrence.sendStartedAt === null) {
        const schedule = this.schedules.get(occurrence.scheduleRuleId)
        if (!schedule) continue
        await this.runExclusiveOccurrence(
          occurrence.occurrenceKey,
          () => this.deliverCompletedOccurrence(schedule, occurrence),
        )
      }
    }

    this.unregisterDispatcher = this.scheduleService.registerOccurrenceDispatcher(
      CLOUD_SCHEDULE_DISPATCHER_ID,
      (context, signal) => this.handleOccurrence(context, signal),
    )
    this.unregisterProjectDispatcher = this.scheduleService.registerOccurrenceDispatcher(
      PROJECT_SCHEDULE_DISPATCHER_ID,
      (context, signal) => this.handleOccurrence(context, signal),
    )
  }

  /**
   * Detach both dispatchers cleanly on runtime teardown, abort any in-flight scheduled runs,
   * and wait for active occurrence claims and rule chains to reach quiescence.
   */
  async close(): Promise<void> {
    this.closing = true
    this.unregisterDispatcher?.()
    this.unregisterDispatcher = undefined
    this.unregisterProjectDispatcher?.()
    this.unregisterProjectDispatcher = undefined
    for (const controller of this.activeAbortControllers.values()) {
      controller.abort()
    }
    this.activeAbortControllers.clear()
    if (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight.values()])
    }
    if (this.ruleChains.size > 0) {
      await Promise.allSettled([...this.ruleChains.values()])
    }
  }

  /**
   * Handle live project revocation, target withdrawal, revision revocation, or member removal.
   *
   * - Project revocation / target withdrawal immediately suspends affected project schedules,
   *   aborts active executions, and deactivates them in `ScheduleService`.
   * - Member removal preserves active project-owned schedules created by that member (running
   *   under the dedicated project agent identity) while immediately aborting/suppressing any
   *   in-flight delivery addressed to the removed member!
   *
   * @param event - Live revocation event emitted by `CloudDeploymentStore`.
   */
  async handleLiveRevocation(event: CloudScheduleLiveRevocationEvent): Promise<void> {
    if (event.kind === 'member_removed') {
      for (const [occurrenceKey, controller] of [...this.activeAbortControllers.entries()]) {
        const occurrence = this.occurrences.get(occurrenceKey)
        if (!occurrence) continue
        const recipient = occurrence.pinnedRecipient
        if (!recipient) continue
        const linkedMemberId = recipient.memberId
          ?? this.hooks.resolveRecipientMemberId?.(occurrence.projectCode, recipient)
          ?? null
        if (linkedMemberId === event.memberId) {
          controller.abort()
          continue
        }
        const sched = this.schedules.get(occurrence.scheduleRuleId)
        if (sched !== undefined) {
          const liveCheck = this.hooks.checkRecipientLiveAuthorization(sched, {
            recipientOverride: recipient,
            phase: 'delivery',
          })
          if (!liveCheck.allowed) {
            controller.abort()
          }
        }
      }
      return
    }
    if (event.kind === 'device_revoked') {
      for (const [occurrenceKey, controller] of [...this.activeAbortControllers.entries()]) {
        const occurrence = this.occurrences.get(occurrenceKey)
        if (!occurrence?.pinnedRecipient) continue
        const recipient = occurrence.pinnedRecipient
        const linkedMemberId = recipient.memberId
          ?? this.hooks.resolveRecipientMemberId?.(occurrence.projectCode, recipient)
          ?? null
        if (linkedMemberId !== event.memberId) continue
        const sched = this.schedules.get(occurrence.scheduleRuleId)
        if (sched !== undefined) {
          const liveCheck = this.hooks.checkRecipientLiveAuthorization(sched, {
            recipientOverride: recipient,
            phase: 'delivery',
          })
          if (!liveCheck.allowed) {
            controller.abort()
          }
        }
      }
      return
    }
    if (event.kind === 'capability_disabled') {
      for (const [, occurrence] of this.occurrences.entries()) {
        if (
          occurrence.employeeId === event.employeeId
          && (event.projectCode === undefined || occurrence.projectCode === event.projectCode)
        ) {
          this.activeAbortControllers.get(occurrence.occurrenceKey)?.abort()
        }
      }
      return
    }
    if (event.kind === 'revision_revoked') {
      for (const [, occurrence] of this.occurrences.entries()) {
        if (occurrence.revisionId === event.revisionId) {
          this.activeAbortControllers.get(occurrence.occurrenceKey)?.abort()
        }
      }
      for (const [, schedule] of this.schedules.entries()) {
        if (schedule.projectCode !== event.projectCode || schedule.state !== 'active') continue
        const check = this.hooks.checkRecipientLiveAuthorization(schedule, { phase: 'admission' })
        if (!check.allowed) {
          await this.suspendScheduleInternal(schedule.scheduleRuleId, `Revision '${event.revisionId}' revoked: ${check.reason}`)
        }
      }
      return
    }
    if (event.kind === 'project_revoked') {
      for (const [, schedule] of this.schedules.entries()) {
        if (schedule.projectCode !== event.projectCode) continue
        if (schedule.state === 'active' || schedule.state === 'paused') {
          await this.suspendScheduleInternal(
            schedule.scheduleRuleId,
            event.reason ?? `Project '${event.projectCode}' authorization revoked`,
          )
        }
      }
      for (const [, occurrence] of this.occurrences.entries()) {
        if (occurrence.projectCode === event.projectCode) {
          this.activeAbortControllers.get(occurrence.occurrenceKey)?.abort()
        }
      }
      return
    }
    // target_withdrawn
    for (const [, schedule] of this.schedules.entries()) {
      if (schedule.projectCode !== event.projectCode) continue
      const matchesTarget = schedule.targetId === event.targetId || schedule.employeeId === event.targetId
      if (!matchesTarget) continue
      if (schedule.state === 'active' || schedule.state === 'paused') {
        await this.suspendScheduleInternal(
          schedule.scheduleRuleId,
          `Published target '${event.targetId}' on project '${event.projectCode}' was withdrawn`,
        )
      }
    }
    for (const [, occurrence] of this.occurrences.entries()) {
      if (occurrence.projectCode === event.projectCode && occurrence.employeeId === event.targetId) {
        this.activeAbortControllers.get(occurrence.occurrenceKey)?.abort()
      }
    }
  }

  private async suspendScheduleInternal(scheduleRuleId: string, reason: string): Promise<CloudScheduleRecord | null> {
    const result = await this.withRuleLock(scheduleRuleId, async () => {
      const stored = this.schedules.get(scheduleRuleId)
      if (!stored) return null
      if (stored.state === 'stopped' || stored.state === 'completed') return stored
      const nowIso = this.now().toISOString()
      const suspended: CloudScheduleRecord = {
        ...stored,
        state: 'suspended',
        stopReason: reason.slice(0, 512),
        updatedAt: nowIso,
      }
      this.stampV2SchemaIfNeeded()
      await this.schedules.put(suspended.scheduleRuleId, suspended)
      return suspended
    })
    if (result) {
      await this.deactivateInScheduleService(result.scheduleServiceId)
    }
    return result
  }

  /**
   * Emergency-disable any project-owned or tenant-owned schedule as an SSH-verified host administrator.
   *
   * @param scheduleRuleId - Schedule UUID.
   * @param actorMemberId - SSH-verified host administrator member ID.
   * @param reason - Emergency disablement reason.
   * @returns Updated suspended schedule record.
   */
  async emergencyDisableSchedule(
    scheduleRuleId: string,
    actorMemberId: string,
    reason?: string,
  ): Promise<CloudScheduleRecord> {
    const updated = await this.withRuleLock(scheduleRuleId, async () => {
      const stored = this.schedules.get(scheduleRuleId)
      if (!stored) {
        throw new CloudScheduleError('SCHEDULE_NOT_FOUND', 404, `Schedule '${scheduleRuleId}' was not found`)
      }
      const nowIso = this.now().toISOString()
      const suspended: CloudScheduleRecord = {
        ...stored,
        state: 'suspended',
        stopReason: reason?.trim() || 'Emergency disabled by host administrator',
        stoppedByMemberId: actorMemberId,
        stoppedAt: nowIso,
        updatedByMemberId: actorMemberId,
        updatedAt: nowIso,
      }
      this.stampV2SchemaIfNeeded()
      await this.schedules.put(suspended.scheduleRuleId, suspended)
      return suspended
    })
    for (const [, occurrence] of this.occurrences.entries()) {
      if (occurrence.scheduleRuleId === scheduleRuleId) {
        this.activeAbortControllers.get(occurrence.occurrenceKey)?.abort()
      }
    }
    await this.deactivateInScheduleService(updated.scheduleServiceId)
    return updated
  }

  private assertUniqueDispatchId(dispatchId: string, excludeScheduleRuleId?: string): void {
    for (const [, existing] of this.schedules.entries()) {
      if (excludeScheduleRuleId !== undefined && existing.scheduleRuleId === excludeScheduleRuleId) continue
      const existingDispatchId = existing.dispatchId ?? existing.scheduleRuleId
      if (existingDispatchId === dispatchId) {
        throw new CloudScheduleError(
          'DISPATCH_ID_CONFLICT',
          409,
          `Dispatch ID '${dispatchId}' is already registered on this tenant`,
        )
      }
    }
  }

  private assertActiveScheduleCeilings(projectCode: string, ceilings: TenantScheduleCeilingsRecord, excludeRuleId?: string): void {
    let projectActive = 0
    let tenantActive = 0
    for (const [, existing] of this.schedules.entries()) {
      if (excludeRuleId !== undefined && existing.scheduleRuleId === excludeRuleId) continue
      if (existing.state !== 'active') continue
      tenantActive += 1
      if (existing.projectCode === projectCode) projectActive += 1
    }
    if (projectActive >= ceilings.maxActiveSchedulesPerProject) {
      throw new CloudScheduleError(
        'CEILING_EXCEEDED',
        403,
        `Project '${projectCode}' reached maximum active schedules ceiling (${ceilings.maxActiveSchedulesPerProject})`,
      )
    }
    if (tenantActive >= ceilings.maxActiveSchedulesPerTenant) {
      throw new CloudScheduleError(
        'CEILING_EXCEEDED',
        403,
        `Tenant reached maximum active schedules ceiling (${ceilings.maxActiveSchedulesPerTenant})`,
      )
    }
  }

  /**
   * Create and persist a new P2 project-owned schedule bound to the project's dedicated
   * least-privilege project agent execution identity and validated within host-administrator
   * tenant ceilings. Caller MUST already be verified as a designated project manager for `projectCode`.
   *
   * @param rawInput - Unvalidated create request with tenant-unique `dispatchId` and budget.
   * @param actorMemberId - Authenticated designated project manager member ID.
   * @returns Persisted project-owned schedule record.
   */
  async createProjectSchedule(
    rawInput: CreateProjectScheduleInput,
    actorMemberId: string,
  ): Promise<CloudScheduleRecord> {
    if (!this.scheduleService) {
      throw new CloudScheduleError('SCHEDULER_UNAVAILABLE', 503, 'Scheduler service is not mounted on this Linux runtime')
    }
    const ceilings = this.getTenantCeilings()
    if (!ceilings.projectSchedulingEnabled) {
      throw new CloudScheduleError(
        'PROJECT_SCHEDULER_DISABLED',
        503,
        'Linux project schedule dispatcher is disabled by host administrator ceilings',
      )
    }
    const parsed = createProjectScheduleInputSchema.safeParse(rawInput)
    if (!parsed.success) {
      throw new CloudScheduleError('INVALID_SCHEDULE_INPUT', 400, parsed.error.issues[0]?.message ?? 'Invalid project schedule input')
    }
    const input = parsed.data
    if (!this.hooks.isProjectAuthorized(input.projectCode)) {
      throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, `Project '${input.projectCode}' is not authorized on this tenant`)
    }
    this.assertUniqueDispatchId(input.dispatchId)
    this.assertActiveScheduleCeilings(input.projectCode, ceilings)
    validateTimingAgainstMinInterval(input.timing, ceilings.minIntervalSeconds)
    validateBudgetAgainstCeilings(input.budget, ceilings)
    if (!ceilings.allowedChannels.includes(input.recipient.channel)) {
      throw new CloudScheduleError(
        'CEILING_EXCEEDED',
        403,
        `Channel '${input.recipient.channel}' is not permitted by tenant schedule ceilings`,
      )
    }
    const identityRec = this.findLatestIdentityRecordForProject(input.projectCode, { includeRevoked: false })
    if (!identityRec) {
      throw new CloudScheduleError(
        'IDENTITY_NOT_PROVISIONED',
        409,
        `Project '${input.projectCode}' has no provisioned project agent execution identity; ask a host administrator to provision one first`,
      )
    }
    const idCheck = this.verifyProjectIdentityLive(identityRec.identityId, input.projectCode, 'admission')
    if (!idCheck.allowed) {
      throw new CloudScheduleError(idCheck.code, 403, idCheck.reason)
    }
    if (!identityRec.allowedChannels.includes(input.recipient.channel)) {
      throw new CloudScheduleError(
        'RECIPIENT_NOT_AUTHORIZED',
        403,
        `Project agent identity '${identityRec.identityId}' ACL does not allow channel '${input.recipient.channel}'`,
      )
    }
    const resolvedTargetId = this.hooks.resolveProjectTargetId?.(input.projectCode, input.targetId)
      ?? input.targetId
      ?? this.hooks.activeEmployeeId()
    if (!resolvedTargetId) {
      throw new CloudScheduleError('TARGET_NOT_AUTHORIZED', 400, `No active published target is available for project '${input.projectCode}'`)
    }
    if (identityRec.allowedTargetIds !== null && !identityRec.allowedTargetIds.includes(resolvedTargetId)) {
      throw new CloudScheduleError(
        'TARGET_NOT_AUTHORIZED',
        403,
        `Project agent identity '${identityRec.identityId}' ACL does not allow target '${resolvedTargetId}'`,
      )
    }

    const nowIso = this.now().toISOString()
    const scheduleRuleId = randomUUID()
    const seqs = this.hooks.getAuthorizationSeqs?.()
    const recipientFingerprint = computeScheduleRecipientFingerprint(input.recipient)
    const draft: CloudScheduleRecord = {
      scheduleRuleId,
      scheduleServiceId: null,
      tenantId: this.hooks.tenantId,
      projectCode: input.projectCode,
      employeeId: resolvedTargetId,
      targetId: resolvedTargetId,
      title: input.title,
      prompt: input.prompt,
      timing: input.timing,
      clientTimeZone: input.clientTimeZone,
      recipient: input.recipient,
      stopCondition: input.stopCondition,
      state: 'active',
      runCount: 0,
      consecutiveFailures: 0,
      stopReason: null,
      createdByMemberId: actorMemberId,
      updatedByMemberId: actorMemberId,
      stoppedByMemberId: null,
      stoppedAt: null,
      lastOccurrenceAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      ownershipKind: 'project_owned',
      dispatchId: input.dispatchId,
      executionIdentityId: identityRec.identityId,
      budget: input.budget,
      totalTokensUsed: 0,
      totalRetriesUsed: 0,
      circuitBreakerState: 'closed',
      circuitBreakerReason: null,
      pinnedAuthorizationSeq: seqs?.authorizationSeq ?? null,
      pinnedMembershipAuthSeq: seqs?.membershipAuthSeq ?? null,
      pinnedIdentityAuthSeq: identityRec.identityAuthSeq,
      pinnedRecipientFingerprint: recipientFingerprint,
      recipientRevision: 1,
    }
    const auth = this.hooks.checkRecipientLiveAuthorization(draft, {
      executionIdentity: identityRec,
      phase: 'admission',
    })
    if (!auth.allowed) {
      throw new CloudScheduleError('RECIPIENT_NOT_AUTHORIZED', 403, auth.reason)
    }
    const created = await this.scheduleService.create({
      title: draft.title,
      prompt: draft.prompt,
      timing: draft.timing,
      target: { kind: 'new' },
      dispatcherId: PROJECT_SCHEDULE_DISPATCHER_ID,
    })
    const record: CloudScheduleRecord = {
      ...draft,
      scheduleServiceId: created.id,
    }
    this.stampV2SchemaIfNeeded()
    this.ruleIdByServiceId.set(created.id, record.scheduleRuleId)
    await this.schedules.put(record.scheduleRuleId, record)
    return record
  }

  /**
   * Modify an existing P2 project-owned schedule's timing, prompt, recipient, stop conditions,
   * budget (within tenant ceilings), or active/paused state. Updating the recipient increments
   * `recipientRevision` and updates `pinnedRecipientFingerprint`, causing any already-admitted
   * occurrence to be rejected on recipient drift unless explicitly re-approved.
   *
   * @param rawInput - Unvalidated project schedule update request.
   * @param actorMemberId - Authenticated designated project manager member ID.
   * @returns Updated durable schedule record.
   */
  async updateProjectSchedule(
    rawInput: UpdateProjectScheduleInput,
    actorMemberId: string,
  ): Promise<CloudScheduleRecord> {
    if (!this.scheduleService) {
      throw new CloudScheduleError('SCHEDULER_UNAVAILABLE', 503, 'Scheduler service is not mounted on this Linux runtime')
    }
    const parsed = updateProjectScheduleInputSchema.safeParse(rawInput)
    if (!parsed.success) {
      throw new CloudScheduleError('INVALID_SCHEDULE_INPUT', 400, parsed.error.issues[0]?.message ?? 'Invalid project schedule update')
    }
    const input = parsed.data
    const storedExisting = this.schedules.get(input.scheduleRuleId)
    if (!storedExisting || storedExisting.projectCode !== input.projectCode || storedExisting.ownershipKind !== 'project_owned') {
      throw new CloudScheduleError('SCHEDULE_NOT_FOUND', 404, `Project schedule '${input.scheduleRuleId}' was not found in project '${input.projectCode}'`)
    }
    const ceilings = this.getTenantCeilings()
    if (!ceilings.projectSchedulingEnabled) {
      throw new CloudScheduleError('PROJECT_SCHEDULER_DISABLED', 503, 'Linux project schedule dispatcher is disabled by host administrator ceilings')
    }
    const existing = this.projectScheduleRecord(storedExisting).record
    const isRecoverableSuspended = existing.state === 'suspended'
      && existing.stoppedByMemberId === null
      && (existing.circuitBreakerState ?? 'closed') === 'closed'
    if (existing.state === 'stopped' || existing.state === 'completed' || (existing.state === 'suspended' && !isRecoverableSuspended)) {
      const healed = await this.withRuleLock(input.scheduleRuleId, () => this.reconcileRuleAccountingLocked(input.scheduleRuleId))
      await this.deactivateInScheduleService(healed.deactivateServiceId)
      throw new CloudScheduleError('SCHEDULE_ALREADY_STOPPED', 409, `Schedule '${existing.scheduleRuleId}' is already ${existing.state}`)
    }
    const nextTiming = input.timing ?? existing.timing
    const nextBudget = input.budget ?? existing.budget ?? DEFAULT_PROJECT_SCHEDULE_BUDGET
    const nextRecipient = input.recipient ?? existing.recipient
    validateTimingAgainstMinInterval(nextTiming, ceilings.minIntervalSeconds)
    validateBudgetAgainstCeilings(nextBudget, ceilings)
    if (!ceilings.allowedChannels.includes(nextRecipient.channel)) {
      throw new CloudScheduleError('CEILING_EXCEEDED', 403, `Channel '${nextRecipient.channel}' is not permitted by tenant schedule ceilings`)
    }
    const nextState: 'active' | 'paused' = input.state ?? (existing.state === 'suspended' ? 'active' : existing.state)
    if (nextState === 'active' && existing.state !== 'active') {
      this.assertActiveScheduleCeilings(existing.projectCode, ceilings, existing.scheduleRuleId)
    }
    const identityId = existing.executionIdentityId ?? null
    if (identityId === null) {
      throw new CloudScheduleError('IDENTITY_NOT_PROVISIONED', 409, 'Project schedule lacks a bound project agent identity')
    }
    const idCheck = this.verifyProjectIdentityLive(identityId, existing.projectCode, 'admission')
    if (!idCheck.allowed) {
      throw new CloudScheduleError(idCheck.code, 403, idCheck.reason)
    }
    if (!idCheck.identity.allowedChannels.includes(nextRecipient.channel)) {
      throw new CloudScheduleError('RECIPIENT_NOT_AUTHORIZED', 403, `Project agent identity ACL does not allow channel '${nextRecipient.channel}'`)
    }
    let resolvedTargetId = existing.targetId ?? existing.employeeId
    if (input.targetId !== undefined) {
      const candidateTarget = this.hooks.resolveProjectTargetId
        ? this.hooks.resolveProjectTargetId(existing.projectCode, input.targetId)
        : input.targetId
      if (candidateTarget === null) {
        throw new CloudScheduleError(
          'INVALID_SCHEDULE_INPUT',
          404,
          `Published target '${input.targetId}' is not active in project '${existing.projectCode}'`,
        )
      }
      if (
        idCheck.identity.allowedTargetIds !== null
        && !idCheck.identity.allowedTargetIds.includes(candidateTarget)
      ) {
        throw new CloudScheduleError(
          'TARGET_NOT_AUTHORIZED',
          403,
          `Project agent identity ACL does not permit target '${candidateTarget}'`,
        )
      }
      resolvedTargetId = candidateTarget
    }
    const nextRecipientFingerprint = computeScheduleRecipientFingerprint(nextRecipient)
    const oldRecipientFingerprint = existing.pinnedRecipientFingerprint ?? computeScheduleRecipientFingerprint(existing.recipient)
    const recipientChanged = nextRecipientFingerprint !== oldRecipientFingerprint
    const clearingSuspended = existing.state === 'suspended'

    const preview: CloudScheduleRecord = {
      ...existing,
      targetId: resolvedTargetId,
      employeeId: resolvedTargetId,
      title: input.title ?? existing.title,
      prompt: input.prompt ?? existing.prompt,
      timing: nextTiming,
      clientTimeZone: input.clientTimeZone ?? existing.clientTimeZone,
      recipient: nextRecipient,
      stopCondition: input.stopCondition ?? existing.stopCondition,
      budget: nextBudget,
      state: nextState,
      ...(clearingSuspended ? { stopReason: null, stoppedAt: null } : {}),
      pinnedRecipientFingerprint: nextRecipientFingerprint,
      recipientRevision: recipientChanged ? (existing.recipientRevision ?? 1) + 1 : (existing.recipientRevision ?? 1),
      updatedByMemberId: actorMemberId,
      updatedAt: this.now().toISOString(),
    }
    if (preview.state === 'active') {
      const auth = this.hooks.checkRecipientLiveAuthorization(preview, {
        executionIdentity: idCheck.identity,
        phase: 'admission',
      })
      if (!auth.allowed) {
        throw new CloudScheduleError('RECIPIENT_NOT_AUTHORIZED', 403, auth.reason)
      }
    }
    let nextScheduleServiceId = existing.scheduleServiceId
    if (nextScheduleServiceId !== null) {
      const viewExisting = await this.scheduleService.view({ id: ScheduleId(nextScheduleServiceId) })
      if (!('code' in viewExisting)) {
        await this.scheduleService.edit({
          id: ScheduleId(nextScheduleServiceId),
          action: 'update',
          patch: {
            title: preview.title,
            prompt: preview.prompt,
            timing: preview.timing,
            active: preview.state === 'active',
          },
        })
      } else if (preview.state === 'active') {
        const created = await this.scheduleService.create({
          title: preview.title,
          prompt: preview.prompt,
          timing: preview.timing,
          target: { kind: 'new' },
          dispatcherId: PROJECT_SCHEDULE_DISPATCHER_ID,
        })
        nextScheduleServiceId = created.id
        this.ruleIdByServiceId.set(created.id, existing.scheduleRuleId)
      }
    } else if (preview.state === 'active') {
      const created = await this.scheduleService.create({
        title: preview.title,
        prompt: preview.prompt,
        timing: preview.timing,
        target: { kind: 'new' },
        dispatcherId: PROJECT_SCHEDULE_DISPATCHER_ID,
      })
      nextScheduleServiceId = created.id
      this.ruleIdByServiceId.set(created.id, existing.scheduleRuleId)
    }
    const merged = await this.withRuleLock(input.scheduleRuleId, async () => {
      const reconciled = await this.reconcileRuleAccountingLocked(input.scheduleRuleId)
      const latest = reconciled.schedule
      if (!latest) {
        throw new CloudScheduleError('SCHEDULE_NOT_FOUND', 404, `Schedule '${input.scheduleRuleId}' was not found`)
      }
      const latestRecoverableSuspended = latest.state === 'suspended'
        && latest.stoppedByMemberId === null
        && (latest.circuitBreakerState ?? 'closed') === 'closed'
      if (latest.state === 'stopped' || latest.state === 'completed' || (latest.state === 'suspended' && !latestRecoverableSuspended)) {
        return { status: 'already_stopped' as const, latest }
      }
      const latestOldFp = latest.pinnedRecipientFingerprint ?? computeScheduleRecipientFingerprint(latest.recipient)
      const latestRecipChanged = nextRecipientFingerprint !== latestOldFp
      const updated: CloudScheduleRecord = {
        ...latest,
        scheduleServiceId: nextScheduleServiceId,
        targetId: resolvedTargetId,
        employeeId: resolvedTargetId,
        title: input.title ?? latest.title,
        prompt: input.prompt ?? latest.prompt,
        timing: nextTiming,
        clientTimeZone: input.clientTimeZone ?? latest.clientTimeZone,
        recipient: nextRecipient,
        stopCondition: input.stopCondition ?? latest.stopCondition,
        budget: nextBudget,
        state: nextState,
        ...(latest.state === 'suspended' ? { stopReason: null, stoppedAt: null } : {}),
        pinnedRecipientFingerprint: nextRecipientFingerprint,
        recipientRevision: latestRecipChanged ? (latest.recipientRevision ?? 1) + 1 : (latest.recipientRevision ?? 1),
        updatedByMemberId: actorMemberId,
        updatedAt: this.now().toISOString(),
      }
      this.stampV2SchemaIfNeeded()
      await this.schedules.put(updated.scheduleRuleId, updated)
      return { status: 'updated' as const, updated }
    })
    if (merged.status === 'already_stopped') {
      await this.deactivateInScheduleService(merged.latest.scheduleServiceId)
      throw new CloudScheduleError('SCHEDULE_ALREADY_STOPPED', 409, `Schedule '${merged.latest.scheduleRuleId}' is already ${merged.latest.state}`)
    }
    return merged.updated
  }

  /**
   * Stop a P2 project-owned schedule as a designated project manager.
   *
   * @param scheduleRuleId - Schedule UUID.
   * @param projectCode - Project code verified for the designated project manager.
   * @param actorMemberId - Designated project manager member ID.
   * @param reason - Optional stop reason.
   * @returns Stopped schedule record.
   */
  async stopProjectSchedule(
    scheduleRuleId: string,
    projectCode: string,
    actorMemberId: string,
    reason?: string,
  ): Promise<CloudScheduleRecord> {
    const existing = this.schedules.get(scheduleRuleId)
    if (!existing || existing.projectCode !== projectCode || existing.ownershipKind !== 'project_owned') {
      throw new CloudScheduleError('SCHEDULE_NOT_FOUND', 404, `Project schedule '${scheduleRuleId}' was not found in project '${projectCode}'`)
    }
    this.stampV2SchemaIfNeeded()
    return this.stopSchedule(scheduleRuleId, actorMemberId, reason ?? 'Stopped by designated project manager')
  }

  /**
   * Manually trigger a P2 project-owned schedule occurrence as a designated project manager.
   *
   * @param scheduleRuleId - Schedule UUID.
   * @param projectCode - Project code verified for the designated project manager.
   * @param occurrenceAtOverride - Optional canonical ISO timestamp for deterministic idempotency tests.
   * @returns Persisted occurrence record after execution and delivery or suppression/hold.
   */
  async triggerProjectScheduleNow(
    scheduleRuleId: string,
    projectCode: string,
    occurrenceAtOverride?: string,
  ): Promise<CloudScheduleOccurrenceRecord> {
    const existing = this.schedules.get(scheduleRuleId)
    if (!existing || existing.projectCode !== projectCode || existing.ownershipKind !== 'project_owned') {
      throw new CloudScheduleError('SCHEDULE_NOT_FOUND', 404, `Project schedule '${scheduleRuleId}' was not found in project '${projectCode}'`)
    }
    return this.triggerNow(scheduleRuleId, occurrenceAtOverride)
  }

  /**
   * Reconcile an uncertain, platform-accepted, or recipient-drifted occurrence for a P2 project-owned
   * schedule as a designated project manager.
   *
   * @param rawInput - Occurrence key, action, and optional note.
   * @param projectCode - Project code verified for the designated project manager.
   * @param actorMemberId - Designated project manager member ID.
   * @returns Updated occurrence and schedule records.
   */
  async reconcileProjectOccurrence(
    rawInput: ReconcileCloudScheduleOccurrenceInput,
    projectCode: string,
    actorMemberId: string,
  ): Promise<{
    readonly occurrence: CloudScheduleOccurrenceRecord
    readonly schedule: CloudScheduleRecord | null
  }> {
    const parsed = reconcileCloudScheduleOccurrenceInputSchema.safeParse(rawInput)
    if (!parsed.success) {
      throw new CloudScheduleError('INVALID_SCHEDULE_INPUT', 400, parsed.error.issues[0]?.message ?? 'Invalid reconciliation input')
    }
    const existing = this.occurrences.get(parsed.data.occurrenceKey)
    if (!existing || existing.projectCode !== projectCode) {
      throw new CloudScheduleError('OCCURRENCE_NOT_FOUND', 404, `Occurrence '${parsed.data.occurrenceKey}' was not found in project '${projectCode}'`)
    }
    const schedule = this.schedules.get(existing.scheduleRuleId)
    if (!schedule || schedule.ownershipKind !== 'project_owned') {
      throw new CloudScheduleError('SCHEDULE_NOT_FOUND', 404, `Project schedule '${existing.scheduleRuleId}' was not found`)
    }
    this.stampV2SchemaIfNeeded()
    return this.reconcileOccurrence(parsed.data, actorMemberId)
  }

  /**
   * Create and persist a new Phase C tenant-owned cloud schedule bound to a recipient and stop conditions.
   *
   * @param rawInput - Unvalidated create request.
   * @param actorMemberId - Authenticated SSH-verified host administrator member ID.
   * @returns Persisted schedule record.
   */
  async createSchedule(rawInput: CreateCloudScheduleInput, actorMemberId: string): Promise<CloudScheduleRecord> {
    if (!this.scheduleService) {
      throw new CloudScheduleError('SCHEDULER_UNAVAILABLE', 503, 'Scheduler service is not mounted on this Linux runtime')
    }
    const parsed = createCloudScheduleInputSchema.safeParse(rawInput)
    if (!parsed.success) {
      throw new CloudScheduleError('INVALID_SCHEDULE_INPUT', 400, parsed.error.issues[0]?.message ?? 'Invalid schedule input')
    }
    const input = parsed.data
    if (!this.hooks.isProjectAuthorized(input.projectCode)) {
      throw new CloudScheduleError('PROJECT_NOT_AUTHORIZED', 403, `Project '${input.projectCode}' is not authorized on this tenant`)
    }
    const employeeId = input.employeeId ?? this.hooks.activeEmployeeId()
    if (!employeeId) {
      throw new CloudScheduleError('INVALID_SCHEDULE_INPUT', 400, 'No active published employee is available for this schedule')
    }
    const nowIso = this.now().toISOString()
    const scheduleRuleId = randomUUID()
    const draft: CloudScheduleRecord = {
      scheduleRuleId,
      scheduleServiceId: null,
      tenantId: this.hooks.tenantId,
      projectCode: input.projectCode,
      employeeId,
      title: input.title,
      prompt: input.prompt,
      timing: input.timing,
      clientTimeZone: input.clientTimeZone,
      recipient: input.recipient,
      stopCondition: input.stopCondition,
      state: 'active',
      runCount: 0,
      consecutiveFailures: 0,
      stopReason: null,
      createdByMemberId: actorMemberId,
      updatedByMemberId: actorMemberId,
      stoppedByMemberId: null,
      stoppedAt: null,
      lastOccurrenceAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      ownershipKind: 'tenant_admin',
      dispatchId: scheduleRuleId,
      executionIdentityId: null,
      targetId: null,
      budget: DEFAULT_LEGACY_SCHEDULE_BUDGET,
      totalTokensUsed: 0,
      totalRetriesUsed: 0,
      circuitBreakerState: 'closed',
      circuitBreakerReason: null,
      pinnedAuthorizationSeq: null,
      pinnedMembershipAuthSeq: null,
      pinnedIdentityAuthSeq: null,
      pinnedRecipientFingerprint: computeScheduleRecipientFingerprint(input.recipient),
      recipientRevision: 1,
    }
    const auth = this.hooks.checkRecipientLiveAuthorization(draft, { phase: 'admission' })
    if (!auth.allowed) {
      throw new CloudScheduleError('RECIPIENT_NOT_AUTHORIZED', 403, auth.reason)
    }
    const created = await this.scheduleService.create({
      title: draft.title,
      prompt: draft.prompt,
      timing: draft.timing,
      target: { kind: 'new' },
      dispatcherId: CLOUD_SCHEDULE_DISPATCHER_ID,
    })
    const record: CloudScheduleRecord = {
      ...draft,
      scheduleServiceId: created.id,
    }
    this.ruleIdByServiceId.set(created.id, record.scheduleRuleId)
    await this.schedules.put(record.scheduleRuleId, record)
    return record
  }

  /**
   * Modify an existing Phase C cloud schedule's timing, prompt, recipient, stop conditions, or active/paused state.
   * Stopped, suspended, or completed schedules cannot be silently reactivated through update.
   *
   * @param rawInput - Unvalidated update request.
   * @param actorMemberId - Authenticated administrator member ID.
   * @returns Updated durable schedule record.
   */
  async updateSchedule(rawInput: UpdateCloudScheduleInput, actorMemberId: string): Promise<CloudScheduleRecord> {
    if (!this.scheduleService) {
      throw new CloudScheduleError('SCHEDULER_UNAVAILABLE', 503, 'Scheduler service is not mounted on this Linux runtime')
    }
    const parsed = updateCloudScheduleInputSchema.safeParse(rawInput)
    if (!parsed.success) {
      throw new CloudScheduleError('INVALID_SCHEDULE_INPUT', 400, parsed.error.issues[0]?.message ?? 'Invalid schedule update')
    }
    const input = parsed.data
    const storedExisting = this.schedules.get(input.scheduleRuleId)
    if (!storedExisting) {
      throw new CloudScheduleError('SCHEDULE_NOT_FOUND', 404, `Schedule '${input.scheduleRuleId}' was not found`)
    }
    const existing = this.projectScheduleRecord(storedExisting).record
    if (existing.state === 'stopped' || existing.state === 'completed' || existing.state === 'suspended') {
      const healed = await this.withRuleLock(input.scheduleRuleId, () => this.reconcileRuleAccountingLocked(input.scheduleRuleId))
      await this.deactivateInScheduleService(healed.deactivateServiceId)
      throw new CloudScheduleError('SCHEDULE_ALREADY_STOPPED', 409, `Schedule '${existing.scheduleRuleId}' is already ${existing.state}`)
    }
    const nowIso = this.now().toISOString()
    const nextRecipient = input.recipient ?? existing.recipient
    const nextRecipFp = computeScheduleRecipientFingerprint(nextRecipient)
    const oldRecipFp = existing.pinnedRecipientFingerprint ?? computeScheduleRecipientFingerprint(existing.recipient)
    const recipientChanged = nextRecipFp !== oldRecipFp
    const next: CloudScheduleRecord = {
      ...existing,
      title: input.title ?? existing.title,
      prompt: input.prompt ?? existing.prompt,
      timing: input.timing ?? existing.timing,
      clientTimeZone: input.clientTimeZone ?? existing.clientTimeZone,
      recipient: nextRecipient,
      stopCondition: input.stopCondition ?? existing.stopCondition,
      state: input.state ?? existing.state,
      pinnedRecipientFingerprint: nextRecipFp,
      recipientRevision: recipientChanged ? (existing.recipientRevision ?? 1) + 1 : (existing.recipientRevision ?? 1),
      updatedByMemberId: actorMemberId,
      updatedAt: nowIso,
    }
    if (next.state === 'active') {
      const auth = this.hooks.checkRecipientLiveAuthorization(next, { phase: 'admission' })
      if (!auth.allowed) {
        throw new CloudScheduleError('RECIPIENT_NOT_AUTHORIZED', 403, auth.reason)
      }
    }
    if (existing.scheduleServiceId !== null) {
      await this.scheduleService.edit({
        id: ScheduleId(existing.scheduleServiceId),
        action: 'update',
        patch: {
          title: next.title,
          prompt: next.prompt,
          timing: next.timing,
          active: next.state === 'active',
        },
      })
    }
    const merged = await this.withRuleLock(input.scheduleRuleId, async () => {
      const reconciled = await this.reconcileRuleAccountingLocked(input.scheduleRuleId)
      const latest = reconciled.schedule
      if (!latest) {
        throw new CloudScheduleError('SCHEDULE_NOT_FOUND', 404, `Schedule '${input.scheduleRuleId}' was not found`)
      }
      if (latest.state === 'stopped' || latest.state === 'completed' || latest.state === 'suspended') {
        return {
          status: 'already_stopped' as const,
          latest,
        }
      }
      const latestOldFp = latest.pinnedRecipientFingerprint ?? computeScheduleRecipientFingerprint(latest.recipient)
      const latestRecipChanged = nextRecipFp !== latestOldFp
      const updated: CloudScheduleRecord = {
        ...latest,
        title: input.title ?? latest.title,
        prompt: input.prompt ?? latest.prompt,
        timing: input.timing ?? latest.timing,
        clientTimeZone: input.clientTimeZone ?? latest.clientTimeZone,
        recipient: nextRecipient,
        stopCondition: input.stopCondition ?? latest.stopCondition,
        state: input.state ?? latest.state,
        pinnedRecipientFingerprint: nextRecipFp,
        recipientRevision: latestRecipChanged ? (latest.recipientRevision ?? 1) + 1 : (latest.recipientRevision ?? 1),
        updatedByMemberId: actorMemberId,
        updatedAt: this.now().toISOString(),
      }
      await this.schedules.put(updated.scheduleRuleId, updated)
      return {
        status: 'updated' as const,
        updated,
      }
    })
    if (merged.status === 'already_stopped') {
      await this.deactivateInScheduleService(merged.latest.scheduleServiceId)
      throw new CloudScheduleError(
        'SCHEDULE_ALREADY_STOPPED',
        409,
        `Schedule '${merged.latest.scheduleRuleId}' is already ${merged.latest.state}`,
      )
    }
    return merged.updated
  }

  /**
   * Permanently stop a cloud schedule, persisting the stop state before deactivating `ScheduleService`
   * so no further executions or deliveries occur even after a restart.
   *
   * @param scheduleRuleId - Schedule UUID.
   * @param actorMemberId - Authenticated administrator or designated manager member ID.
   * @param reason - Optional stop reason recorded in tenant state.
   * @returns Updated stopped schedule record.
   */
  async stopSchedule(scheduleRuleId: string, actorMemberId: string, reason?: string): Promise<CloudScheduleRecord> {
    const stopped = await this.withRuleLock(scheduleRuleId, async () => {
      const stored = this.schedules.get(scheduleRuleId)
      if (!stored) {
        throw new CloudScheduleError('SCHEDULE_NOT_FOUND', 404, `Schedule '${scheduleRuleId}' was not found`)
      }
      const existing = this.projectScheduleRecord(stored).record
      const nowIso = this.now().toISOString()
      const record: CloudScheduleRecord = {
        ...existing,
        state: 'stopped',
        stopReason: reason?.trim() || 'Stopped by administrator',
        stoppedByMemberId: actorMemberId,
        stoppedAt: existing.stoppedAt ?? nowIso,
        updatedByMemberId: actorMemberId,
        updatedAt: nowIso,
      }
      await this.schedules.put(record.scheduleRuleId, record)
      return record
    })
    for (const [, occurrence] of this.occurrences.entries()) {
      if (occurrence.scheduleRuleId === scheduleRuleId) {
        this.activeAbortControllers.get(occurrence.occurrenceKey)?.abort()
      }
    }
    await this.deactivateInScheduleService(stopped.scheduleServiceId)
    return stopped
  }

  /**
   * Compute the canonical occurrence key for a schedule (project-scoped for `project_owned`,
   * rule-scoped for legacy `tenant_admin`).
   *
   * @param schedule - Persisted schedule record.
   * @param occurrenceAt - Canonical ISO timestamp of the firing.
   * @param manual - Whether triggered manually rather than by timer.
   * @returns Canonical deduplication key.
   */
  encodeOccurrenceKeyForSchedule(schedule: CloudScheduleRecord, occurrenceAt: string, manual: boolean): string {
    if (schedule.ownershipKind === 'project_owned') {
      return encodeProjectScheduleOccurrenceKey(
        schedule.tenantId,
        schedule.projectCode,
        schedule.dispatchId ?? schedule.scheduleRuleId,
        occurrenceAt,
        manual,
      )
    }
    return encodeCloudScheduleOccurrenceKey(schedule.scheduleRuleId, occurrenceAt, manual)
  }

  /**
   * Manually trigger an occurrence for an active schedule.
   *
   * @param scheduleRuleId - Schedule UUID.
   * @param occurrenceAtOverride - Optional canonical ISO timestamp for deterministic idempotency tests.
   * @returns Persisted occurrence record after execution and delivery or hold.
   */
  async triggerNow(scheduleRuleId: string, occurrenceAtOverride?: string): Promise<CloudScheduleOccurrenceRecord> {
    const schedule = this.schedules.get(scheduleRuleId)
    if (!schedule) {
      throw new CloudScheduleError('SCHEDULE_NOT_FOUND', 404, `Schedule '${scheduleRuleId}' was not found`)
    }
    if (schedule.scheduleServiceId && occurrenceAtOverride === undefined && this.scheduleService !== undefined) {
      const runResult = await this.scheduleService.run({ id: ScheduleId(schedule.scheduleServiceId) })
      if (!('code' in runResult)) {
        const handledKey = this.lastHandledOccurrenceKeyByRuleId.get(scheduleRuleId)
        const handled = handledKey !== undefined ? this.occurrences.get(handledKey) : undefined
        if (handled) return handled
        const latest = this.listOccurrences({ scheduleRuleId })[0]
        if (latest) return latest
      } else if (runResult.code === 'schedule_execution_pending') {
        throw new CloudScheduleError('SCHEDULE_EXECUTION_PENDING', 409, `Schedule '${scheduleRuleId}' already has an active run`)
      }
    }
    const occurrenceAt = canonicalizeOccurrenceAt(occurrenceAtOverride ?? this.now().toISOString())
    const occurrenceKey = this.encodeOccurrenceKeyForSchedule(schedule, occurrenceAt, true)
    return this.runExclusiveOccurrence(
      occurrenceKey,
      () => this.processOccurrence(schedule, {
        occurrenceAt,
        manual: true,
      }, occurrenceKey),
    )
  }

  /**
   * Explicitly reconcile an `uncertain` occurrence, independently confirm recipient receipt on
   * a `platform_accepted` / `sent` occurrence, or explicitly re-approve delivery after recipient drift.
   * Uncertain deliveries are never auto-replayed.
   *
   * @param rawInput - Occurrence key, reconciliation action, and optional operator/manager note.
   * @param actorMemberId - Authenticated administrator or designated manager member ID.
   * @returns Updated occurrence record and refreshed schedule record.
   */
  async reconcileOccurrence(
    rawInput: ReconcileCloudScheduleOccurrenceInput,
    actorMemberId: string,
  ): Promise<{
    readonly occurrence: CloudScheduleOccurrenceRecord
    readonly schedule: CloudScheduleRecord | null
  }> {
    const parsed = reconcileCloudScheduleOccurrenceInputSchema.safeParse(rawInput)
    if (!parsed.success) {
      throw new CloudScheduleError('INVALID_SCHEDULE_INPUT', 400, parsed.error.issues[0]?.message ?? 'Invalid reconciliation input')
    }
    const input = parsed.data
    const initialExisting = this.occurrences.get(input.occurrenceKey)
    if (!initialExisting) {
      throw new CloudScheduleError('OCCURRENCE_NOT_FOUND', 404, `Occurrence '${input.occurrenceKey}' was not found`)
    }
    if (this.inFlight.has(initialExisting.occurrenceKey)) {
      throw new CloudScheduleError(
        'INVALID_RECONCILIATION_STATE',
        409,
        `Occurrence '${initialExisting.occurrenceKey}' is currently in flight and cannot be reconciled yet`,
      )
    }

    if (input.action === 'reapprove_recipient_drift') {
      const prepared = await this.withRuleLock(initialExisting.scheduleRuleId, async () => {
        const existing = this.occurrences.get(input.occurrenceKey)
        if (!existing) {
          throw new CloudScheduleError('OCCURRENCE_NOT_FOUND', 404, `Occurrence '${input.occurrenceKey}' was not found`)
        }
        const liveSchedule = this.schedules.get(existing.scheduleRuleId)
        if (!liveSchedule) {
          throw new CloudScheduleError('SCHEDULE_NOT_FOUND', 404, `Schedule '${existing.scheduleRuleId}' was not found`)
        }
        if (
          existing.executionStatus !== 'completed'
          || existing.deliveryStatus !== 'suppressed'
          || existing.sendStartedAt !== null
          || !(existing.reason?.includes('RECIPIENT_DRIFT_REJECTED') ?? false)
        ) {
          throw new CloudScheduleError(
            'INVALID_RECONCILIATION_STATE',
            409,
            `Occurrence '${existing.occurrenceKey}' is not suppressed for recipient drift with an unsent result`,
          )
        }
        if (liveSchedule.state !== 'active') {
          throw new CloudScheduleError(
            'SCHEDULE_ALREADY_STOPPED',
            409,
            `Cannot re-approve delivery while schedule '${liveSchedule.scheduleRuleId}' is '${liveSchedule.state}'`,
          )
        }
        const nowIso = this.now().toISOString()
        const newFp = liveSchedule.pinnedRecipientFingerprint ?? computeScheduleRecipientFingerprint(liveSchedule.recipient)
        const reapproved: CloudScheduleOccurrenceRecord = {
          ...existing,
          deliveryStatus: 'pending',
          deliveryChannel: liveSchedule.recipient.channel,
          pinnedRecipient: liveSchedule.recipient,
          pinnedRecipientRevision: liveSchedule.recipientRevision,
          pinnedRecipientFingerprint: newFp,
          reapprovedRecipientAt: nowIso,
          reapprovedByMemberId: actorMemberId,
          reconciliationAction: 'reapprove_recipient_drift',
          reconciliationNote: input.note ?? null,
          reconciledByMemberId: actorMemberId,
          reconciledAt: nowIso,
          reason: null,
          updatedAt: nowIso,
        }
        this.stampV2SchemaIfNeeded()
        await this.occurrences.put(reapproved.occurrenceKey, reapproved)
        return { reapproved, liveSchedule }
      })
      const delivered = await this.runExclusiveOccurrence(
        prepared.reapproved.occurrenceKey,
        () => this.deliverCompletedOccurrence(prepared.liveSchedule, prepared.reapproved),
      )
      const latestSchedule = this.schedules.get(prepared.liveSchedule.scheduleRuleId) ?? null
      return { occurrence: delivered, schedule: latestSchedule }
    }

    const settled = await this.withRuleLock(initialExisting.scheduleRuleId, async () => {
      await this.reconcileRuleAccountingLocked(initialExisting.scheduleRuleId)
      const existing = this.occurrences.get(input.occurrenceKey)
      if (!existing) {
        throw new CloudScheduleError('OCCURRENCE_NOT_FOUND', 404, `Occurrence '${input.occurrenceKey}' was not found`)
      }
      if (this.inFlight.has(existing.occurrenceKey)) {
        throw new CloudScheduleError(
          'INVALID_RECONCILIATION_STATE',
          409,
          `Occurrence '${existing.occurrenceKey}' is currently in flight and cannot be reconciled yet`,
        )
      }
      if (input.action === 'confirm_recipient_receipt') {
        if (existing.deliveryStatus !== 'sent' && existing.deliveryStatus !== 'platform_accepted') {
          throw new CloudScheduleError(
            'INVALID_RECONCILIATION_STATE',
            409,
            `Cannot confirm recipient receipt while deliveryStatus is '${existing.deliveryStatus}'`,
          )
        }
        const nowIso = this.now().toISOString()
        const updated: CloudScheduleOccurrenceRecord = {
          ...existing,
          deliveryStatus: 'sent',
          deliveryReceiptKind: 'recipient_confirmed',
          recipientConfirmedAt: nowIso,
          reconciliationAction: 'confirm_recipient_receipt',
          reconciliationNote: input.note ?? null,
          reconciledByMemberId: actorMemberId,
          reconciledAt: nowIso,
          updatedAt: nowIso,
        }
        await this.occurrences.put(updated.occurrenceKey, updated)
        const reconciled = await this.reconcileRuleAccountingLocked(existing.scheduleRuleId)
        return {
          occurrence: updated,
          schedule: reconciled.schedule,
          deactivateServiceId: reconciled.deactivateServiceId,
        }
      }

      if (existing.deliveryStatus !== 'uncertain') {
        throw new CloudScheduleError(
          'INVALID_RECONCILIATION_STATE',
          409,
          `Occurrence '${existing.occurrenceKey}' is '${existing.deliveryStatus}', not 'uncertain'`,
        )
      }
      const settledAt = this.nextMonotonicSettledAt(existing.scheduleRuleId)
      if (input.action === 'confirm_delivered') {
        const updated: CloudScheduleOccurrenceRecord = {
          ...existing,
          deliveryStatus: 'sent',
          deliveryReceiptKind: 'recipient_confirmed',
          recipientConfirmedAt: settledAt,
          reconciliationAction: 'confirm_delivered',
          reconciliationNote: input.note ?? null,
          reconciledByMemberId: actorMemberId,
          reconciledAt: settledAt,
          updatedAt: settledAt,
        }
        await this.occurrences.put(updated.occurrenceKey, updated)
        const counted = await this.reconcileRuleAccountingLocked(existing.scheduleRuleId)
        return {
          occurrence: updated,
          schedule: counted.schedule,
          deactivateServiceId: counted.deactivateServiceId,
        }
      }
      const updated: CloudScheduleOccurrenceRecord = {
        ...existing,
        deliveryStatus: 'failed',
        reconciliationAction: 'mark_failed',
        reconciliationNote: input.note ?? null,
        reconciledByMemberId: actorMemberId,
        reconciledAt: settledAt,
        updatedAt: settledAt,
      }
      await this.occurrences.put(updated.occurrenceKey, updated)
      const failed = await this.reconcileRuleAccountingLocked(existing.scheduleRuleId)
      return {
        occurrence: updated,
        schedule: failed.schedule,
        deactivateServiceId: failed.deactivateServiceId,
      }
    })
    await this.hooks.onOccurrenceUpdated?.(settled.occurrence)
    await this.deactivateInScheduleService(settled.deactivateServiceId)
    return { occurrence: settled.occurrence, schedule: settled.schedule }
  }

  /**
   * List durable cloud schedules filtered by project, ownership kind, or state.
   *
   * @param filter - Optional project, allowedProjects, ownershipKind, or state filter.
   * @returns Matching schedules ordered newest first.
   */
  listSchedules(filter: {
    readonly projectCode?: string | undefined
    readonly state?: CloudScheduleState | undefined
    readonly ownershipKind?: 'tenant_admin' | 'project_owned' | undefined
    readonly allowedProjects?: readonly string[] | undefined
  } = {}): readonly CloudScheduleRecord[] {
    const allowedSet = filter.allowedProjects ? new Set(filter.allowedProjects) : undefined
    return [...this.schedules.entries()]
      .map(([, record]) => this.projectScheduleRecord(record).record)
      .filter((record) => {
        if (filter.projectCode !== undefined && record.projectCode !== filter.projectCode) return false
        if (filter.state !== undefined && record.state !== filter.state) return false
        if (filter.ownershipKind !== undefined && (record.ownershipKind ?? 'tenant_admin') !== filter.ownershipKind) return false
        if (allowedSet !== undefined && !allowedSet.has(record.projectCode)) return false
        return true
      })
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  }

  /**
   * Read one durable cloud schedule and its recent occurrences.
   *
   * @param scheduleRuleId - Schedule UUID.
   * @returns Schedule record and occurrences, or undefined if not found.
   */
  getSchedule(scheduleRuleId: string): {
    readonly schedule: CloudScheduleRecord
    readonly occurrences: readonly CloudScheduleOccurrenceRecord[]
  } | undefined {
    const stored = this.schedules.get(scheduleRuleId)
    if (!stored) return undefined
    return {
      schedule: this.projectScheduleRecord(stored).record,
      occurrences: this.listOccurrences({ scheduleRuleId }),
    }
  }

  /**
   * List durable scheduled occurrences filtered by schedule, project, or delivery status.
   *
   * @param filter - Optional filtering criteria.
   * @returns Matching occurrences ordered newest first.
   */
  listOccurrences(filter: {
    readonly scheduleRuleId?: string | undefined
    readonly projectCode?: string | undefined
    readonly deliveryStatus?: CloudScheduleOccurrenceRecord['deliveryStatus'] | undefined
    readonly allowedProjects?: readonly string[] | undefined
  } = {}): readonly CloudScheduleOccurrenceRecord[] {
    const allowedSet = filter.allowedProjects ? new Set(filter.allowedProjects) : undefined
    return [...this.occurrences.entries()]
      .map(([, record]) => record)
      .filter((record) => {
        if (filter.scheduleRuleId !== undefined && record.scheduleRuleId !== filter.scheduleRuleId) return false
        if (filter.projectCode !== undefined && record.projectCode !== filter.projectCode) return false
        if (filter.deliveryStatus !== undefined && record.deliveryStatus !== filter.deliveryStatus) return false
        if (allowedSet !== undefined && !allowedSet.has(record.projectCode)) return false
        return true
      })
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  }

  /**
   * Handle one occurrence dispatched by `@deepseek-ai/dsh-schedule` (either Phase C tenant-admin
   * or P2 project-owned dispatcher). Guaranteed idempotent per canonical occurrence key across
   * retries and restarts.
   *
   * @param context - Occurrence context from `ScheduleService`.
   * @param signal - Optional abort signal.
   * @returns Settlement result reported back to `ScheduleService`.
   */
  async handleOccurrence(
    context: ScheduleOccurrenceDispatchContext,
    signal?: AbortSignal,
  ): Promise<ScheduleOccurrenceDispatchResult> {
    signal?.throwIfAborted()
    const scheduleRuleId = this.ruleIdByServiceId.get(context.scheduleId)
    if (scheduleRuleId === undefined) {
      return { outcome: 'suppressed', reason: `No cloud schedule bound to '${context.scheduleId}'`, nextStatus: 'ended' }
    }
    const schedule = this.schedules.get(scheduleRuleId)
    if (!schedule) {
      return { outcome: 'suppressed', reason: `Cloud schedule '${scheduleRuleId}' was removed`, nextStatus: 'ended' }
    }
    const occurrenceAt = canonicalizeOccurrenceAt(context.occurrenceAt)
    const occurrenceKey = this.encodeOccurrenceKeyForSchedule(schedule, occurrenceAt, context.manual)
    const prevCount = this.activeSchedulerDispatchCountByServiceId.get(context.scheduleId) ?? 0
    this.activeSchedulerDispatchCountByServiceId.set(context.scheduleId, prevCount + 1)
    try {
      const settled = await this.runExclusiveOccurrence(
        occurrenceKey,
        () => this.processOccurrence(schedule, { occurrenceAt, manual: context.manual }, occurrenceKey),
      )
      this.lastHandledOccurrenceKeyByRuleId.set(scheduleRuleId, settled.occurrenceKey)
      const storedLive = this.schedules.get(scheduleRuleId)
      const liveState = storedLive ? this.projectScheduleRecord(storedLive).record.state : schedule.state
      return toScheduleServiceOutcome(settled, liveState)
    } finally {
      const currentCount = this.activeSchedulerDispatchCountByServiceId.get(context.scheduleId) ?? 1
      if (currentCount <= 1) this.activeSchedulerDispatchCountByServiceId.delete(context.scheduleId)
      else this.activeSchedulerDispatchCountByServiceId.set(context.scheduleId, currentCount - 1)
    }
  }

  private runExclusiveOccurrence(
    occurrenceKey: string,
    work: () => Promise<CloudScheduleOccurrenceRecord>,
  ): Promise<CloudScheduleOccurrenceRecord> {
    const active = this.inFlight.get(occurrenceKey)
    if (active) return active
    let releaseGate!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve
    })
    const promise = gate
      .then(() => work())
      .finally(() => {
        if (this.inFlight.get(occurrenceKey) === promise) {
          this.inFlight.delete(occurrenceKey)
        }
      })
    this.inFlight.set(occurrenceKey, promise)
    releaseGate()
    return promise
  }

  private withRuleLock<T>(scheduleRuleId: string, work: () => Promise<T>): Promise<T> {
    const prev = this.ruleChains.get(scheduleRuleId) ?? Promise.resolve()
    const next = prev.then(work, work)
    const tail = next.then(() => undefined, () => undefined)
    this.ruleChains.set(scheduleRuleId, tail)
    void tail.finally(() => {
      if (this.ruleChains.get(scheduleRuleId) === tail) {
        this.ruleChains.delete(scheduleRuleId)
      }
    })
    return next
  }

  private markActiveExecution(scheduleRuleId: string, occurrenceKey: string): void {
    let active = this.activeExecutionsByRuleId.get(scheduleRuleId)
    if (!active) {
      active = new Set<string>()
      this.activeExecutionsByRuleId.set(scheduleRuleId, active)
    }
    active.add(occurrenceKey)
  }

  private clearActiveExecution(scheduleRuleId: string, occurrenceKey: string): void {
    const active = this.activeExecutionsByRuleId.get(scheduleRuleId)
    if (!active) return
    active.delete(occurrenceKey)
    if (active.size === 0) this.activeExecutionsByRuleId.delete(scheduleRuleId)
  }

  private abortActiveExecutionsForIdentity(identityId: string): void {
    for (const [, occurrence] of this.occurrences.entries()) {
      if (occurrence.executionIdentityId === identityId) {
        this.activeAbortControllers.get(occurrence.occurrenceKey)?.abort()
      }
    }
  }

  private abortActiveProjectExecutions(): void {
    for (const [, occurrence] of this.occurrences.entries()) {
      if (occurrence.ingressKind === 'project_schedule') {
        this.activeAbortControllers.get(occurrence.occurrenceKey)?.abort()
      }
    }
  }

  private async suppressOutstandingPendingOccurrencesForIdentity(identityId: string, reason: string): Promise<void> {
    const matchingKeys: string[] = []
    for (const [, occurrence] of this.occurrences.entries()) {
      if (
        occurrence.executionIdentityId === identityId
        && occurrence.deliveryStatus === 'pending'
        && occurrence.sendStartedAt === null
      ) {
        matchingKeys.push(occurrence.occurrenceKey)
      }
    }
    for (const key of matchingKeys) {
      const occ = this.occurrences.get(key)
      if (!occ) continue
      const updated = await this.withRuleLock(occ.scheduleRuleId, async () => {
        const latest = this.occurrences.get(key)
        if (!latest || latest.deliveryStatus !== 'pending' || latest.sendStartedAt !== null) return null
        const suppressed: CloudScheduleOccurrenceRecord = {
          ...latest,
          deliveryStatus: 'suppressed',
          reason: reason.slice(0, 1024),
          updatedAt: this.now().toISOString(),
        }
        await this.occurrences.put(suppressed.occurrenceKey, suppressed)
        return suppressed
      })
      if (updated) await this.hooks.onOccurrenceUpdated?.(updated)
    }
  }

  private countReservedCapacityForRule(scheduleRuleId: string, excludeOccurrenceKey?: string): number {
    const reservedKeys = new Set<string>()
    for (const [, occurrence] of this.occurrences.entries()) {
      if (occurrence.scheduleRuleId !== scheduleRuleId) continue
      if (occurrence.occurrenceKey === excludeOccurrenceKey) continue
      if (
        occurrence.deliveryStatus === 'sending'
        || occurrence.deliveryStatus === 'uncertain'
        || (occurrence.executionStatus === 'completed' && occurrence.deliveryStatus === 'pending' && occurrence.sendStartedAt !== null)
      ) {
        reservedKeys.add(occurrence.occurrenceKey)
      }
    }
    const activeExecs = this.activeExecutionsByRuleId.get(scheduleRuleId)
    if (activeExecs) {
      for (const key of activeExecs) {
        if (key !== excludeOccurrenceKey) reservedKeys.add(key)
      }
    }
    return reservedKeys.size
  }

  private computeProjectDailyTokensUsed(projectCode: string, nowIso: string): number {
    const dayPrefix = nowIso.slice(0, 10)
    let total = 0
    for (const [, occ] of this.occurrences.entries()) {
      if (occ.projectCode !== projectCode) continue
      if (occ.createdAt.slice(0, 10) !== dayPrefix) continue
      total += occ.tokensUsed ?? 0
    }
    return total
  }

  private evaluateStopConditionReason(schedule: CloudScheduleRecord, atMs: number): string | null {
    if (schedule.stopCondition.maxRuns !== null && schedule.runCount >= schedule.stopCondition.maxRuns) {
      return `Reached maxRuns limit (${schedule.stopCondition.maxRuns})`
    }
    if (schedule.stopCondition.endAt !== null && atMs > Date.parse(schedule.stopCondition.endAt)) {
      return `Passed scheduled endAt (${schedule.stopCondition.endAt})`
    }
    return null
  }

  private evaluateAdmissionLimit(
    schedule: CloudScheduleRecord,
    atMs: number,
    excludeOccurrenceKey?: string,
  ):
    | { readonly kind: 'allowed' }
    | { readonly kind: 'complete'; readonly reason: string }
    | { readonly kind: 'reserved'; readonly reason: string } {
    const hardStop = this.evaluateStopConditionReason(schedule, atMs)
    if (hardStop !== null) {
      return { kind: 'complete', reason: hardStop }
    }
    if (schedule.stopCondition.maxRuns !== null) {
      const reserved = this.countReservedCapacityForRule(schedule.scheduleRuleId, excludeOccurrenceKey)
      if (schedule.runCount + reserved >= schedule.stopCondition.maxRuns) {
        return {
          kind: 'reserved',
          reason: `Schedule maxRuns limit (${schedule.stopCondition.maxRuns}) is currently reserved by ${reserved} in-flight or uncertain occurrence(s)`,
        }
      }
    }
    return { kind: 'allowed' }
  }

  private checkRecipientDrift(
    liveSchedule: CloudScheduleRecord,
    occurrence: CloudScheduleOccurrenceRecord,
  ): string | null {
    if ((occurrence.reapprovedRecipientAt ?? null) !== null) return null
    const liveFp = liveSchedule.pinnedRecipientFingerprint ?? computeScheduleRecipientFingerprint(liveSchedule.recipient)
    const occFp = occurrence.pinnedRecipientFingerprint ?? null
    if (occFp !== null && occFp !== liveFp) {
      return 'RECIPIENT_DRIFT_REJECTED: Schedule recipient changed after occurrence admission; explicit re-approval is required before delivery'
    }
    const occRev = occurrence.pinnedRecipientRevision ?? null
    if (occRev !== null && occRev !== (liveSchedule.recipientRevision ?? 1)) {
      return 'RECIPIENT_DRIFT_REJECTED: Schedule recipient revision changed after occurrence admission; explicit re-approval is required before delivery'
    }
    return null
  }

  private async processOccurrence(
    schedule: CloudScheduleRecord,
    context: { readonly occurrenceAt: string; readonly manual: boolean },
    occurrenceKey: string,
  ): Promise<CloudScheduleOccurrenceRecord> {
    const admission = await this.withRuleLock(schedule.scheduleRuleId, async () => {
      const reconciled = await this.reconcileRuleAccountingLocked(schedule.scheduleRuleId)
      const existing = this.occurrences.get(occurrenceKey)
      if (existing !== undefined) {
        if (existing.deliveryStatus === 'sending') {
          const uncertain: CloudScheduleOccurrenceRecord = {
            ...existing,
            deliveryStatus: 'uncertain',
            reason: 'Scheduled outbound delivery was already in flight before retry; manual reconciliation required',
            updatedAt: this.now().toISOString(),
          }
          await this.occurrences.put(uncertain.occurrenceKey, uncertain)
          return {
            action: 'return' as const,
            record: uncertain,
            notifyUpdated: true,
            deactivateServiceId: reconciled.deactivateServiceId,
          }
        }
        if (existing.deliveryStatus !== 'pending') {
          return {
            action: 'return' as const,
            record: existing,
            notifyUpdated: false,
            deactivateServiceId: reconciled.deactivateServiceId,
          }
        }
        if (existing.sendStartedAt !== null) {
          const uncertain: CloudScheduleOccurrenceRecord = {
            ...existing,
            deliveryStatus: 'uncertain',
            reason: 'Scheduled outbound delivery had already started before retry; manual reconciliation required',
            updatedAt: this.now().toISOString(),
          }
          await this.occurrences.put(uncertain.occurrenceKey, uncertain)
          return {
            action: 'return' as const,
            record: uncertain,
            notifyUpdated: true,
            deactivateServiceId: reconciled.deactivateServiceId,
          }
        }
        if (existing.executionStatus === 'completed') {
          return {
            action: 'deliver' as const,
            record: existing,
            deactivateServiceId: reconciled.deactivateServiceId,
          }
        }
      }

      const nowIso = this.now().toISOString()
      const occMs = Date.parse(context.occurrenceAt)
      const checkMs = Number.isFinite(occMs) ? occMs : this.now().getTime()
      const liveSchedule = reconciled.schedule ?? this.schedules.get(schedule.scheduleRuleId) ?? schedule
      const isProjectOwned = liveSchedule.ownershipKind === 'project_owned'
      const dispatchId = liveSchedule.dispatchId ?? liveSchedule.scheduleRuleId
      const deliveryKey = isProjectOwned
        ? JSON.stringify([
          'project-schedule',
          liveSchedule.tenantId,
          liveSchedule.projectCode,
          dispatchId,
          liveSchedule.recipient.channel,
          liveSchedule.recipient.appId,
          liveSchedule.recipient.enterpriseId,
          liveSchedule.recipient.destinationChatId,
          liveSchedule.recipient.personKey,
          occurrenceKey,
        ])
        : JSON.stringify([
          liveSchedule.recipient.channel,
          liveSchedule.recipient.appId,
          liveSchedule.recipient.enterpriseId,
          liveSchedule.recipient.destinationChatId,
          liveSchedule.recipient.personKey,
          occurrenceKey,
        ])

      if (liveSchedule.state !== 'active') {
        const skipped = await this.persistSkippedOccurrence(liveSchedule, context, occurrenceKey, deliveryKey, `Schedule is ${liveSchedule.state}`)
        return {
          action: 'return' as const,
          record: skipped,
          notifyUpdated: false,
          deactivateServiceId: reconciled.deactivateServiceId ?? liveSchedule.scheduleServiceId,
        }
      }

      const ceilings = this.getTenantCeilings()
      if (isProjectOwned) {
        if (!ceilings.projectSchedulingEnabled) {
          const skipped = await this.persistSkippedOccurrence(
            liveSchedule,
            context,
            occurrenceKey,
            deliveryKey,
            'PROJECT_SCHEDULER_DISABLED: Linux project schedule dispatcher is disabled by host administrator',
          )
          return {
            action: 'return' as const,
            record: skipped,
            notifyUpdated: false,
            deactivateServiceId: reconciled.deactivateServiceId,
          }
        }
        if (!this.hooks.isProjectAuthorized(liveSchedule.projectCode)) {
          const suspended = await this.suspendScheduleLocked(
            liveSchedule,
            `Project '${liveSchedule.projectCode}' authorization revoked`,
          )
          const skipped = await this.persistSkippedOccurrence(
            suspended.schedule,
            context,
            occurrenceKey,
            deliveryKey,
            suspended.schedule.stopReason ?? 'Project authorization revoked',
          )
          return {
            action: 'return' as const,
            record: skipped,
            notifyUpdated: false,
            deactivateServiceId: suspended.deactivateServiceId,
          }
        }
        if ((liveSchedule.circuitBreakerState ?? 'closed') !== 'closed') {
          const skipped = await this.persistSkippedOccurrence(
            liveSchedule,
            context,
            occurrenceKey,
            deliveryKey,
            liveSchedule.circuitBreakerReason ?? `Circuit breaker is ${liveSchedule.circuitBreakerState ?? 'open'}`,
          )
          return {
            action: 'return' as const,
            record: skipped,
            notifyUpdated: false,
            deactivateServiceId: reconciled.deactivateServiceId ?? liveSchedule.scheduleServiceId,
          }
        }
        const budget = liveSchedule.budget ?? DEFAULT_PROJECT_SCHEDULE_BUDGET
        const effectiveScheduleTokenCap = Math.min(budget.maxTokensPerScheduleTotal, ceilings.maxTokensPerScheduleTotal)
        if ((liveSchedule.totalTokensUsed ?? 0) >= effectiveScheduleTokenCap) {
          const tripped = await this.tripCircuitBreakerLocked(
            liveSchedule,
            'open_token',
            `TOKEN_CIRCUIT_BREAKER_OPEN: Schedule consumed ${liveSchedule.totalTokensUsed} tokens (limit ${effectiveScheduleTokenCap})`,
          )
          const skipped = await this.persistSkippedOccurrence(
            tripped.schedule,
            context,
            occurrenceKey,
            deliveryKey,
            tripped.schedule.circuitBreakerReason ?? 'Token circuit breaker tripped',
          )
          return {
            action: 'return' as const,
            record: skipped,
            notifyUpdated: false,
            deactivateServiceId: tripped.deactivateServiceId,
          }
        }
        const dailyTokens = this.computeProjectDailyTokensUsed(liveSchedule.projectCode, nowIso)
        if (dailyTokens >= ceilings.maxTokensPerProjectDaily) {
          const tripped = await this.tripCircuitBreakerLocked(
            liveSchedule,
            'open_token',
            `TOKEN_CIRCUIT_BREAKER_OPEN: Project '${liveSchedule.projectCode}' consumed ${dailyTokens} daily tokens (limit ${ceilings.maxTokensPerProjectDaily})`,
          )
          const skipped = await this.persistSkippedOccurrence(
            tripped.schedule,
            context,
            occurrenceKey,
            deliveryKey,
            tripped.schedule.circuitBreakerReason ?? 'Project daily token circuit breaker tripped',
          )
          return {
            action: 'return' as const,
            record: skipped,
            notifyUpdated: false,
            deactivateServiceId: tripped.deactivateServiceId,
          }
        }
      }

      const limit = this.evaluateAdmissionLimit(liveSchedule, checkMs, occurrenceKey)
      if (limit.kind === 'complete') {
        const completed = await this.completeScheduleByConditionLocked(liveSchedule, limit.reason)
        const skipped = await this.persistSkippedOccurrence(completed.schedule, context, occurrenceKey, deliveryKey, limit.reason)
        return {
          action: 'return' as const,
          record: skipped,
          notifyUpdated: false,
          deactivateServiceId: completed.deactivateServiceId,
        }
      }
      if (limit.kind === 'reserved') {
        const skipped = await this.persistSkippedOccurrence(liveSchedule, context, occurrenceKey, deliveryKey, limit.reason)
        return {
          action: 'return' as const,
          record: skipped,
          notifyUpdated: false,
          deactivateServiceId: reconciled.deactivateServiceId,
        }
      }

      let resolvedIdentity: ProjectAgentIdentityRecord | undefined
      if (isProjectOwned) {
        const execId = liveSchedule.executionIdentityId ?? null
        if (execId === null) {
          const skipped = await this.persistSkippedOccurrence(
            liveSchedule,
            context,
            occurrenceKey,
            deliveryKey,
            'IDENTITY_NOT_PROVISIONED: Project schedule has no dedicated project agent execution identity',
          )
          return {
            action: 'return' as const,
            record: skipped,
            notifyUpdated: false,
            deactivateServiceId: reconciled.deactivateServiceId,
          }
        }
        const idCheck = this.verifyProjectIdentityLive(execId, liveSchedule.projectCode, 'admission')
        if (!idCheck.allowed) {
          const skipped = await this.persistSkippedOccurrence(
            liveSchedule,
            context,
            occurrenceKey,
            deliveryKey,
            idCheck.reason,
          )
          return {
            action: 'return' as const,
            record: skipped,
            notifyUpdated: false,
            deactivateServiceId: reconciled.deactivateServiceId,
          }
        }
        if (!idCheck.identity.allowedChannels.includes(liveSchedule.recipient.channel)) {
          const skipped = await this.persistSkippedOccurrence(
            liveSchedule,
            context,
            occurrenceKey,
            deliveryKey,
            `Project agent identity '${idCheck.identity.identityId}' ACL forbids channel '${liveSchedule.recipient.channel}'`,
          )
          return {
            action: 'return' as const,
            record: skipped,
            notifyUpdated: false,
            deactivateServiceId: reconciled.deactivateServiceId,
          }
        }
        resolvedIdentity = idCheck.identity
      }

      const auth = this.hooks.checkRecipientLiveAuthorization(liveSchedule, {
        executionIdentity: resolvedIdentity,
        phase: 'admission',
      })
      if (!auth.allowed) {
        const suppressed = await this.persistSkippedOccurrence(liveSchedule, context, occurrenceKey, deliveryKey, auth.reason)
        return {
          action: 'return' as const,
          record: suppressed,
          notifyUpdated: false,
          deactivateServiceId: reconciled.deactivateServiceId,
        }
      }

      const seqs = this.hooks.getAuthorizationSeqs?.()
      const recipientFp = liveSchedule.pinnedRecipientFingerprint ?? computeScheduleRecipientFingerprint(liveSchedule.recipient)
      const admitted: CloudScheduleOccurrenceRecord = {
        occurrenceKey,
        scheduleRuleId: liveSchedule.scheduleRuleId,
        scheduleServiceId: liveSchedule.scheduleServiceId,
        tenantId: liveSchedule.tenantId,
        projectCode: liveSchedule.projectCode,
        employeeId: liveSchedule.employeeId,
        occurrenceAt: context.occurrenceAt,
        deliveryKey,
        taskId: null,
        sessionId: null,
        revisionId: auth.revisionId,
        generation: auth.generation,
        executionStatus: 'admitted',
        deliveryStatus: 'pending',
        deliveryChannel: liveSchedule.recipient.channel,
        deliveryReceiptKind: 'none',
        sentMessageId: null,
        sendStartedAt: null,
        recipientConfirmedAt: null,
        resultText: null,
        reason: null,
        reconciliationAction: null,
        reconciliationNote: null,
        reconciledByMemberId: null,
        reconciledAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
        dispatchId: isProjectOwned ? dispatchId : null,
        executionIdentityId: resolvedIdentity?.identityId ?? null,
        pinnedIdentityAuthSeq: resolvedIdentity?.identityAuthSeq ?? null,
        pinnedAuthorizationSeq: seqs?.authorizationSeq ?? null,
        pinnedMembershipAuthSeq: seqs?.membershipAuthSeq ?? null,
        pinnedRecipient: liveSchedule.recipient,
        pinnedRecipientRevision: liveSchedule.recipientRevision,
        pinnedRecipientFingerprint: recipientFp,
        attemptCount: 1,
        retryCount: 0,
        stepsUsed: 0,
        tokensUsed: 0,
        reapprovedRecipientAt: null,
        reapprovedByMemberId: null,
        ingressKind: isProjectOwned ? 'project_schedule' : 'standard',
      }
      if (isProjectOwned) this.stampV2SchemaIfNeeded()
      await this.occurrences.put(occurrenceKey, admitted)
      this.markActiveExecution(liveSchedule.scheduleRuleId, occurrenceKey)
      return {
        action: 'execute' as const,
        liveSchedule,
        auth,
        admitted,
        deliveryKey,
        resolvedIdentity,
      }
    })

    if (admission.action === 'return') {
      if (admission.notifyUpdated) await this.hooks.onOccurrenceUpdated?.(admission.record)
      await this.deactivateInScheduleService(admission.deactivateServiceId)
      return admission.record
    }
    if (admission.action === 'deliver') {
      await this.deactivateInScheduleService(admission.deactivateServiceId)
      return this.deliverCompletedOccurrence(schedule, admission.record)
    }

    const { liveSchedule, auth, deliveryKey } = admission
    let currentOccurrence = admission.admitted
    const isProjectOwned = liveSchedule.ownershipKind === 'project_owned'
    const abortController = new AbortController()
    this.activeAbortControllers.set(occurrenceKey, abortController)

    try {
      const ceilings = this.getTenantCeilings()
      const budget = liveSchedule.budget ?? DEFAULT_LEGACY_SCHEDULE_BUDGET
      const maxRetries = isProjectOwned
        ? Math.min(budget.maxRetriesPerOccurrence, ceilings.maxRetriesPerOccurrence)
        : 0
      const maxStepsPerRun = Math.min(budget.maxStepsPerRun, ceilings.maxStepsPerRun)
      const maxTokensPerRun = Math.min(budget.maxTokensPerRun, ceilings.maxTokensPerRun)

      let executed: ExecutedScheduledRunResult | undefined
      let accumulatedTokens = 0
      let accumulatedSteps = 0

      for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
        // Revalidate live authorization immediately BEFORE execution and BEFORE every retry!
        const latestSchedule = this.schedules.get(liveSchedule.scheduleRuleId) ?? liveSchedule
        const preExecDenial = this.revalidateBeforeExecutionOrRetry(latestSchedule, currentOccurrence)
        if (preExecDenial !== null) {
          const suppressedResult = await this.withRuleLock(liveSchedule.scheduleRuleId, async () => {
            this.clearActiveExecution(liveSchedule.scheduleRuleId, occurrenceKey)
            const suppressed: CloudScheduleOccurrenceRecord = {
              ...currentOccurrence,
              executionStatus: 'skipped_stopped',
              deliveryStatus: 'suppressed',
              attemptCount: attempt,
              retryCount: attempt - 1,
              stepsUsed: accumulatedSteps,
              tokensUsed: accumulatedTokens,
              reason: preExecDenial,
              updatedAt: this.now().toISOString(),
            }
            await this.occurrences.put(occurrenceKey, suppressed)
            const recorded = await this.reconcileRuleAccountingLocked(liveSchedule.scheduleRuleId)
            return { suppressed, deactivateServiceId: recorded.deactivateServiceId }
          })
          await this.hooks.onOccurrenceUpdated?.(suppressedResult.suppressed)
          await this.deactivateInScheduleService(suppressedResult.deactivateServiceId)
          return suppressedResult.suppressed
        }

        if (attempt > 1) {
          currentOccurrence = {
            ...currentOccurrence,
            attemptCount: attempt,
            retryCount: attempt - 1,
            stepsUsed: accumulatedSteps,
            tokensUsed: accumulatedTokens,
            updatedAt: this.now().toISOString(),
          }
          await this.occurrences.put(occurrenceKey, currentOccurrence)
        }

        const liveIdentityId = currentOccurrence.executionIdentityId ?? null
        const liveIdentity = liveIdentityId !== null
          ? this.identities.get(liveIdentityId)
          : undefined

        try {
          const runResult = await this.hooks.executeScheduledRun({
            schedule: latestSchedule,
            occurrenceKey,
            deliveryKey,
            occurrenceAt: context.occurrenceAt,
            revisionId: auth.revisionId,
            generation: auth.generation,
            ...(liveIdentity !== undefined ? { executionIdentity: liveIdentity } : {}),
            maxStepsPerRun,
            maxTokensPerRun,
            attemptNumber: attempt,
            signal: abortController.signal,
          })
          const runSteps = Math.max(0, Math.trunc(runResult.stepsUsed ?? 1))
          const runTokens = Math.max(0, Math.trunc(runResult.tokensUsed ?? 0))
          accumulatedSteps += runSteps
          accumulatedTokens += runTokens

          if (isProjectOwned && runSteps > maxStepsPerRun) {
            throw new CloudScheduleError(
              'CEILING_EXCEEDED',
              403,
              `STEP_CEILING_EXCEEDED: Scheduled execution used ${runSteps} steps (ceiling ${maxStepsPerRun})`,
            )
          }
          if (isProjectOwned && runTokens > maxTokensPerRun) {
            throw new CloudScheduleError(
              'CEILING_EXCEEDED',
              403,
              `TOKEN_CEILING_EXCEEDED: Scheduled execution used ${runTokens} tokens (ceiling ${maxTokensPerRun})`,
            )
          }
          executed = runResult
          currentOccurrence = {
            ...currentOccurrence,
            attemptCount: attempt,
            retryCount: attempt - 1,
            stepsUsed: accumulatedSteps,
            tokensUsed: accumulatedTokens,
          }
          break
        } catch (error) {
          if (error instanceof ScheduledRunExecutionError) {
            accumulatedSteps += Math.max(0, Math.trunc(error.usage.stepsUsed))
            accumulatedTokens += Math.max(0, Math.trunc(error.usage.tokensUsed))
          } else if (typeof error === 'object' && error !== null) {
            const maybeSteps = (error as { readonly stepsUsed?: unknown }).stepsUsed
            const maybeTokens = (error as { readonly tokensUsed?: unknown }).tokensUsed
            if (typeof maybeSteps === 'number' && Number.isFinite(maybeSteps)) {
              accumulatedSteps += Math.max(0, Math.trunc(maybeSteps))
            }
            if (typeof maybeTokens === 'number' && Number.isFinite(maybeTokens)) {
              accumulatedTokens += Math.max(0, Math.trunc(maybeTokens))
            }
          }
          const effectiveMaxTokensPerSchedule = Math.min(
            budget.maxTokensPerScheduleTotal,
            ceilings.maxTokensPerScheduleTotal,
          )
          const exceededInFlight = error instanceof ScheduledRunExecutionError
            && error.usage.ceilingExceeded !== undefined
          const tokenBudgetExhausted = isProjectOwned && (
            accumulatedTokens >= maxTokensPerRun
            || (liveSchedule.totalTokensUsed ?? 0) + accumulatedTokens >= effectiveMaxTokensPerSchedule
          )
          const isNonRetryable = error instanceof CloudScheduleError
            || exceededInFlight
            || tokenBudgetExhausted
            || abortController.signal.aborted
            || attempt > maxRetries
          if (!isNonRetryable) {
            continue
          }
          const reason = error instanceof Error ? error.message : 'Scheduled execution failed'
          const postFailDenial = this.revalidateBeforeExecutionOrRetry(
            this.schedules.get(liveSchedule.scheduleRuleId) ?? liveSchedule,
            currentOccurrence,
          )
          const failureResult = await this.withRuleLock(liveSchedule.scheduleRuleId, async () => {
            this.clearActiveExecution(liveSchedule.scheduleRuleId, occurrenceKey)
            const settledAt = this.nextMonotonicSettledAt(liveSchedule.scheduleRuleId)
            const isSuppressedByRevocation = postFailDenial !== null && abortController.signal.aborted
            const failed: CloudScheduleOccurrenceRecord = {
              ...currentOccurrence,
              executionStatus: isSuppressedByRevocation ? 'skipped_stopped' : 'failed',
              deliveryStatus: isSuppressedByRevocation ? 'suppressed' : 'failed',
              attemptCount: attempt,
              retryCount: attempt - 1,
              stepsUsed: accumulatedSteps,
              tokensUsed: accumulatedTokens,
              reason: isSuppressedByRevocation ? postFailDenial : reason.slice(0, 1024),
              updatedAt: settledAt,
            }
            await this.occurrences.put(occurrenceKey, failed)
            const recorded = await this.reconcileRuleAccountingLocked(liveSchedule.scheduleRuleId)
            return { failed, deactivateServiceId: recorded.deactivateServiceId }
          })
          await this.hooks.onOccurrenceUpdated?.(failureResult.failed)
          await this.deactivateInScheduleService(failureResult.deactivateServiceId)
          return failureResult.failed
        }
      }

      if (executed === undefined) {
        throw new Error('Scheduled execution produced no outcome')
      }

      const completedExecution: CloudScheduleOccurrenceRecord = {
        ...currentOccurrence,
        taskId: executed.taskId,
        sessionId: executed.sessionId,
        executionStatus: 'completed',
        resultText: executed.replyText,
        updatedAt: this.now().toISOString(),
      }
      await this.occurrences.put(occurrenceKey, completedExecution)
      return await this.deliverCompletedOccurrence(liveSchedule, completedExecution)
    } finally {
      this.activeAbortControllers.delete(occurrenceKey)
      this.clearActiveExecution(liveSchedule.scheduleRuleId, occurrenceKey)
    }
  }

  private revalidateBeforeExecutionOrRetry(
    liveSchedule: CloudScheduleRecord,
    occurrence: CloudScheduleOccurrenceRecord,
  ): string | null {
    if (liveSchedule.state !== 'active') {
      return `Schedule transitioned to '${liveSchedule.state}' before execution`
    }
    const isProjectOwned = liveSchedule.ownershipKind === 'project_owned'
    if (isProjectOwned) {
      const ceilings = this.getTenantCeilings()
      if (!ceilings.projectSchedulingEnabled) {
        return 'PROJECT_SCHEDULER_DISABLED: Linux project schedule dispatcher was disabled before execution'
      }
      if (!this.hooks.isProjectAuthorized(liveSchedule.projectCode)) {
        return `Project '${liveSchedule.projectCode}' authorization was revoked before execution`
      }
      const occExecIdentityId = occurrence.executionIdentityId ?? null
      if (occExecIdentityId === null) {
        return 'IDENTITY_NOT_PROVISIONED: Project schedule occurrence lacks execution identity'
      }
      const idCheck = this.verifyProjectIdentityLive(occExecIdentityId, liveSchedule.projectCode, 'execution')
      if (!idCheck.allowed) {
        return idCheck.reason
      }
      const drift = this.checkRecipientDrift(liveSchedule, occurrence)
      if (drift !== null) return drift
      const auth = this.hooks.checkRecipientLiveAuthorization(liveSchedule, {
        recipientOverride: occurrence.pinnedRecipient ?? liveSchedule.recipient,
        executionIdentity: idCheck.identity,
        phase: 'execution',
      })
      if (!auth.allowed) return auth.reason
    } else {
      const drift = this.checkRecipientDrift(liveSchedule, occurrence)
      if (drift !== null) return drift
      const auth = this.hooks.checkRecipientLiveAuthorization(liveSchedule, {
        recipientOverride: occurrence.pinnedRecipient ?? liveSchedule.recipient,
        phase: 'execution',
      })
      if (!auth.allowed) return auth.reason
    }
    return null
  }

  private async deliverCompletedOccurrence(
    schedule: CloudScheduleRecord,
    occurrence: CloudScheduleOccurrenceRecord,
  ): Promise<CloudScheduleOccurrenceRecord> {
    if (this.hooks.verifyScheduledDelivery !== undefined) {
      const preDeliveryCheck = await this.hooks.verifyScheduledDelivery({ schedule, occurrence })
      if (!preDeliveryCheck.allowed) {
        const suppressedResult = await this.withRuleLock(schedule.scheduleRuleId, async () => {
          const reconciled = await this.reconcileRuleAccountingLocked(schedule.scheduleRuleId)
          const liveSchedule = reconciled.schedule ?? this.schedules.get(schedule.scheduleRuleId) ?? schedule
          const currentOccurrence = this.occurrences.get(occurrence.occurrenceKey) ?? occurrence
          if (currentOccurrence.deliveryStatus !== 'pending') {
            this.clearActiveExecution(liveSchedule.scheduleRuleId, currentOccurrence.occurrenceKey)
            return {
              record: currentOccurrence,
              notifyUpdated: false,
              deactivateServiceId: reconciled.deactivateServiceId,
            }
          }
          const nowIso = this.now().toISOString()
          this.clearActiveExecution(liveSchedule.scheduleRuleId, currentOccurrence.occurrenceKey)
          const suppressed: CloudScheduleOccurrenceRecord = {
            ...currentOccurrence,
            deliveryStatus: 'suppressed',
            reason: preDeliveryCheck.reason,
            updatedAt: nowIso,
          }
          await this.occurrences.put(suppressed.occurrenceKey, suppressed)
          return {
            record: suppressed,
            notifyUpdated: true,
            deactivateServiceId: reconciled.deactivateServiceId,
          }
        })
        if (suppressedResult.notifyUpdated) await this.hooks.onOccurrenceUpdated?.(suppressedResult.record)
        await this.deactivateInScheduleService(suppressedResult.deactivateServiceId)
        return suppressedResult.record
      }
    }

    const preSend = await this.withRuleLock(schedule.scheduleRuleId, async () => {
      const reconciled = await this.reconcileRuleAccountingLocked(schedule.scheduleRuleId)
      const liveSchedule = reconciled.schedule ?? this.schedules.get(schedule.scheduleRuleId) ?? schedule
      const currentOccurrence = this.occurrences.get(occurrence.occurrenceKey) ?? occurrence
      const nowIso = this.now().toISOString()
      if (currentOccurrence.deliveryStatus === 'sending' || currentOccurrence.sendStartedAt !== null) {
        this.clearActiveExecution(liveSchedule.scheduleRuleId, currentOccurrence.occurrenceKey)
        const uncertain: CloudScheduleOccurrenceRecord = {
          ...currentOccurrence,
          deliveryStatus: 'uncertain',
          reason: 'Scheduled outbound delivery had already started; refusing automatic replay',
          updatedAt: nowIso,
        }
        await this.occurrences.put(uncertain.occurrenceKey, uncertain)
        return {
          action: 'return' as const,
          record: uncertain,
          notifyUpdated: true,
          deactivateServiceId: reconciled.deactivateServiceId,
        }
      }
      if (currentOccurrence.deliveryStatus !== 'pending') {
        this.clearActiveExecution(liveSchedule.scheduleRuleId, currentOccurrence.occurrenceKey)
        return {
          action: 'return' as const,
          record: currentOccurrence,
          notifyUpdated: false,
          deactivateServiceId: reconciled.deactivateServiceId,
        }
      }
      if (liveSchedule.state !== 'active') {
        this.clearActiveExecution(liveSchedule.scheduleRuleId, currentOccurrence.occurrenceKey)
        const suppressed: CloudScheduleOccurrenceRecord = {
          ...currentOccurrence,
          deliveryStatus: 'suppressed',
          reason: `Schedule transitioned to '${liveSchedule.state}' before outbound delivery`,
          updatedAt: nowIso,
        }
        await this.occurrences.put(suppressed.occurrenceKey, suppressed)
        return {
          action: 'return' as const,
          record: suppressed,
          notifyUpdated: true,
          deactivateServiceId: reconciled.deactivateServiceId ?? liveSchedule.scheduleServiceId,
        }
      }

      // Enforce dedicated project agent identity & dispatcher enablement at delivery (including restart recovery).
      let liveIdentity: ProjectAgentIdentityRecord | undefined
      if (liveSchedule.ownershipKind === 'project_owned') {
        const ceilings = this.getTenantCeilings()
        if (!ceilings.projectSchedulingEnabled) {
          this.clearActiveExecution(liveSchedule.scheduleRuleId, currentOccurrence.occurrenceKey)
          const suppressed: CloudScheduleOccurrenceRecord = {
            ...currentOccurrence,
            deliveryStatus: 'suppressed',
            reason: 'PROJECT_SCHEDULER_DISABLED: Linux project schedule dispatcher is disabled before delivery',
            updatedAt: nowIso,
          }
          await this.occurrences.put(suppressed.occurrenceKey, suppressed)
          return {
            action: 'return' as const,
            record: suppressed,
            notifyUpdated: true,
            deactivateServiceId: reconciled.deactivateServiceId,
          }
        }
        if (!this.hooks.isProjectAuthorized(liveSchedule.projectCode)) {
          this.clearActiveExecution(liveSchedule.scheduleRuleId, currentOccurrence.occurrenceKey)
          const suspended = await this.suspendScheduleLocked(
            liveSchedule,
            `Project '${liveSchedule.projectCode}' authorization revoked before delivery`,
          )
          const suppressed: CloudScheduleOccurrenceRecord = {
            ...currentOccurrence,
            deliveryStatus: 'suppressed',
            reason: suspended.schedule.stopReason ?? 'Project authorization revoked before delivery',
            updatedAt: nowIso,
          }
          await this.occurrences.put(suppressed.occurrenceKey, suppressed)
          return {
            action: 'return' as const,
            record: suppressed,
            notifyUpdated: true,
            deactivateServiceId: suspended.deactivateServiceId,
          }
        }
        const identityIdToCheck = currentOccurrence.executionIdentityId ?? liveSchedule.executionIdentityId ?? null
        if (identityIdToCheck === null) {
          this.clearActiveExecution(liveSchedule.scheduleRuleId, currentOccurrence.occurrenceKey)
          const suppressed: CloudScheduleOccurrenceRecord = {
            ...currentOccurrence,
            deliveryStatus: 'suppressed',
            reason: 'IDENTITY_NOT_PROVISIONED: Project schedule occurrence lacks execution identity at delivery',
            updatedAt: nowIso,
          }
          await this.occurrences.put(suppressed.occurrenceKey, suppressed)
          return {
            action: 'return' as const,
            record: suppressed,
            notifyUpdated: true,
            deactivateServiceId: reconciled.deactivateServiceId,
          }
        }
        const idCheck = this.verifyProjectIdentityLive(identityIdToCheck, liveSchedule.projectCode, 'delivery')
        if (!idCheck.allowed) {
          this.clearActiveExecution(liveSchedule.scheduleRuleId, currentOccurrence.occurrenceKey)
          const suppressed: CloudScheduleOccurrenceRecord = {
            ...currentOccurrence,
            deliveryStatus: 'suppressed',
            reason: idCheck.reason,
            updatedAt: nowIso,
          }
          await this.occurrences.put(suppressed.occurrenceKey, suppressed)
          return {
            action: 'return' as const,
            record: suppressed,
            notifyUpdated: true,
            deactivateServiceId: reconciled.deactivateServiceId,
          }
        }
        liveIdentity = idCheck.identity
      }

      // Enforce recipient-drift rejection on already admitted occurrences unless explicitly re-approved!
      const driftReason = this.checkRecipientDrift(liveSchedule, currentOccurrence)
      if (driftReason !== null) {
        this.clearActiveExecution(liveSchedule.scheduleRuleId, currentOccurrence.occurrenceKey)
        const suppressed: CloudScheduleOccurrenceRecord = {
          ...currentOccurrence,
          deliveryStatus: 'suppressed',
          reason: driftReason,
          updatedAt: nowIso,
        }
        await this.occurrences.put(suppressed.occurrenceKey, suppressed)
        return {
          action: 'return' as const,
          record: suppressed,
          notifyUpdated: true,
          deactivateServiceId: reconciled.deactivateServiceId,
        }
      }

      const occMs = Date.parse(currentOccurrence.occurrenceAt)
      const checkMs = Number.isFinite(occMs) ? occMs : this.now().getTime()
      const limit = this.evaluateAdmissionLimit(liveSchedule, checkMs, currentOccurrence.occurrenceKey)
      if (limit.kind === 'complete') {
        this.clearActiveExecution(liveSchedule.scheduleRuleId, currentOccurrence.occurrenceKey)
        const completed = await this.completeScheduleByConditionLocked(liveSchedule, limit.reason)
        const suppressed: CloudScheduleOccurrenceRecord = {
          ...currentOccurrence,
          deliveryStatus: 'suppressed',
          reason: limit.reason,
          updatedAt: nowIso,
        }
        await this.occurrences.put(suppressed.occurrenceKey, suppressed)
        return {
          action: 'return' as const,
          record: suppressed,
          notifyUpdated: true,
          deactivateServiceId: completed.deactivateServiceId,
        }
      }
      if (limit.kind === 'reserved') {
        this.clearActiveExecution(liveSchedule.scheduleRuleId, currentOccurrence.occurrenceKey)
        const suppressed: CloudScheduleOccurrenceRecord = {
          ...currentOccurrence,
          deliveryStatus: 'suppressed',
          reason: limit.reason,
          updatedAt: nowIso,
        }
        await this.occurrences.put(suppressed.occurrenceKey, suppressed)
        return {
          action: 'return' as const,
          record: suppressed,
          notifyUpdated: true,
          deactivateServiceId: reconciled.deactivateServiceId,
        }
      }

      const liveAuth = this.hooks.checkRecipientLiveAuthorization(liveSchedule, {
        recipientOverride: currentOccurrence.pinnedRecipient ?? liveSchedule.recipient,
        executionIdentity: liveIdentity,
        phase: 'delivery',
      })
      if (!liveAuth.allowed) {
        this.clearActiveExecution(liveSchedule.scheduleRuleId, currentOccurrence.occurrenceKey)
        const suppressed: CloudScheduleOccurrenceRecord = {
          ...currentOccurrence,
          deliveryStatus: 'suppressed',
          reason: liveAuth.reason,
          updatedAt: nowIso,
        }
        await this.occurrences.put(suppressed.occurrenceKey, suppressed)
        return {
          action: 'return' as const,
          record: suppressed,
          notifyUpdated: true,
          deactivateServiceId: reconciled.deactivateServiceId,
        }
      }

      const body = formatCloudScheduledBody(liveSchedule, currentOccurrence.occurrenceAt, currentOccurrence.resultText ?? '')
      // Persist durable pre-send intent BEFORE any network call and inside the per-rule lock so
      // concurrent distinct occurrences observe the reserved capacity and a mid-send crash never replays.
      const sending: CloudScheduleOccurrenceRecord = {
        ...currentOccurrence,
        deliveryStatus: 'sending',
        sendStartedAt: nowIso,
        reason: null,
        updatedAt: nowIso,
      }
      await this.occurrences.put(sending.occurrenceKey, sending)
      this.clearActiveExecution(liveSchedule.scheduleRuleId, currentOccurrence.occurrenceKey)
      return {
        action: 'send' as const,
        liveSchedule,
        sending,
        body,
      }
    })

    if (preSend.action === 'return') {
      if (preSend.notifyUpdated) await this.hooks.onOccurrenceUpdated?.(preSend.record)
      await this.deactivateInScheduleService(preSend.deactivateServiceId)
      return preSend.record
    }

    const { liveSchedule, sending, body } = preSend
    await this.hooks.onOccurrenceUpdated?.(sending)

    let outcome: CloudScheduleOutboundOutcome
    try {
      outcome = await this.hooks.sendOutboundMessage({
        schedule: liveSchedule,
        occurrence: sending,
        text: body,
      })
    } catch (error) {
      outcome = {
        kind: 'uncertain',
        error: error instanceof Error ? error.message : 'Uncertain scheduled outbound send failure',
      }
    }

    const settled = await this.withRuleLock(liveSchedule.scheduleRuleId, async () => {
      const settledAt = this.nextMonotonicSettledAt(liveSchedule.scheduleRuleId)
      if (outcome.kind === 'sent') {
        const sent: CloudScheduleOccurrenceRecord = {
          ...sending,
          deliveryStatus: 'sent',
          deliveryReceiptKind: 'platform_message_id',
          sentMessageId: outcome.messageId,
          reason: null,
          updatedAt: settledAt,
        }
        await this.occurrences.put(sent.occurrenceKey, sent)
        const counted = await this.reconcileRuleAccountingLocked(liveSchedule.scheduleRuleId)
        return { record: sent, deactivateServiceId: counted.deactivateServiceId }
      }
      if (outcome.kind === 'platform_accepted') {
        const accepted: CloudScheduleOccurrenceRecord = {
          ...sending,
          deliveryStatus: 'platform_accepted',
          deliveryReceiptKind: 'platform_accepted',
          sentMessageId: outcome.processQueryKey,
          reason: null,
          updatedAt: settledAt,
        }
        await this.occurrences.put(accepted.occurrenceKey, accepted)
        const counted = await this.reconcileRuleAccountingLocked(liveSchedule.scheduleRuleId)
        return { record: accepted, deactivateServiceId: counted.deactivateServiceId }
      }
      if (outcome.kind === 'uncertain') {
        const uncertain: CloudScheduleOccurrenceRecord = {
          ...sending,
          deliveryStatus: 'uncertain',
          reason: outcome.error,
          updatedAt: settledAt,
        }
        await this.occurrences.put(uncertain.occurrenceKey, uncertain)
        return { record: uncertain, deactivateServiceId: null as string | null }
      }
      const failed: CloudScheduleOccurrenceRecord = {
        ...sending,
        deliveryStatus: 'failed',
        reason: outcome.error,
        updatedAt: settledAt,
      }
      await this.occurrences.put(failed.occurrenceKey, failed)
      const recorded = await this.reconcileRuleAccountingLocked(liveSchedule.scheduleRuleId)
      return { record: failed, deactivateServiceId: recorded.deactivateServiceId }
    })

    await this.hooks.onOccurrenceUpdated?.(settled.record)
    await this.deactivateInScheduleService(settled.deactivateServiceId)
    return settled.record
  }

  private async persistSkippedOccurrence(
    schedule: CloudScheduleRecord,
    context: { readonly occurrenceAt: string; readonly manual: boolean },
    occurrenceKey: string,
    deliveryKey: string,
    reason: string,
  ): Promise<CloudScheduleOccurrenceRecord> {
    const nowIso = this.now().toISOString()
    const isProjectOwned = schedule.ownershipKind === 'project_owned'
    const record: CloudScheduleOccurrenceRecord = {
      occurrenceKey,
      scheduleRuleId: schedule.scheduleRuleId,
      scheduleServiceId: schedule.scheduleServiceId,
      tenantId: schedule.tenantId,
      projectCode: schedule.projectCode,
      employeeId: schedule.employeeId,
      occurrenceAt: context.occurrenceAt,
      deliveryKey,
      taskId: null,
      sessionId: null,
      revisionId: null,
      generation: null,
      executionStatus: 'skipped_stopped',
      deliveryStatus: 'suppressed',
      deliveryChannel: schedule.recipient.channel,
      deliveryReceiptKind: 'none',
      sentMessageId: null,
      sendStartedAt: null,
      recipientConfirmedAt: null,
      resultText: null,
      reason: reason.slice(0, 1024),
      reconciliationAction: null,
      reconciliationNote: null,
      reconciledByMemberId: null,
      reconciledAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      dispatchId: isProjectOwned ? (schedule.dispatchId ?? schedule.scheduleRuleId) : null,
      executionIdentityId: schedule.executionIdentityId,
      pinnedIdentityAuthSeq: schedule.pinnedIdentityAuthSeq,
      pinnedAuthorizationSeq: schedule.pinnedAuthorizationSeq,
      pinnedMembershipAuthSeq: schedule.pinnedMembershipAuthSeq,
      pinnedRecipient: schedule.recipient,
      pinnedRecipientRevision: schedule.recipientRevision,
      pinnedRecipientFingerprint: schedule.pinnedRecipientFingerprint ?? computeScheduleRecipientFingerprint(schedule.recipient),
      attemptCount: 0,
      retryCount: 0,
      stepsUsed: 0,
      tokensUsed: 0,
      reapprovedRecipientAt: null,
      reapprovedByMemberId: null,
      ingressKind: isProjectOwned ? 'project_schedule' : 'standard',
    }
    if (isProjectOwned) this.stampV2SchemaIfNeeded()
    await this.occurrences.put(occurrenceKey, record)
    return record
  }

  private effectiveSettlementTimestamp(occurrence: CloudScheduleOccurrenceRecord): string {
    if (occurrence.reconciliationAction === 'confirm_recipient_receipt') {
      return occurrence.sendStartedAt ?? occurrence.createdAt
    }
    return occurrence.reconciledAt ?? occurrence.updatedAt
  }

  private nextMonotonicSettledAt(scheduleRuleId: string): string {
    let maxMs = this.now().getTime()
    for (const [, occurrence] of this.occurrences.entries()) {
      if (occurrence.scheduleRuleId !== scheduleRuleId) continue
      if (
        occurrence.deliveryStatus === 'sent'
        || occurrence.deliveryStatus === 'platform_accepted'
        || occurrence.deliveryStatus === 'failed'
      ) {
        const ts = Date.parse(this.effectiveSettlementTimestamp(occurrence))
        if (Number.isFinite(ts) && ts >= maxMs) {
          maxMs = ts + 1
        }
      }
    }
    return new Date(maxMs).toISOString()
  }

  private projectScheduleRecord(schedule: CloudScheduleRecord): {
    readonly record: CloudScheduleRecord
    readonly changed: boolean
    readonly transitionedToCompleted: boolean
  } {
    const terminalOutcomes: CloudScheduleOccurrenceRecord[] = []
    let deliveredCount = 0
    let totalTokens = 0
    let totalRetries = 0
    let latestDeliveredOccurrenceAt = schedule.lastOccurrenceAt
    let latestDeliveredSettledAt: string | null = null

    for (const [, occurrence] of this.occurrences.entries()) {
      if (occurrence.scheduleRuleId !== schedule.scheduleRuleId) continue
      totalTokens += occurrence.tokensUsed ?? 0
      totalRetries += occurrence.retryCount ?? 0
      if (occurrence.deliveryStatus === 'sent' || occurrence.deliveryStatus === 'platform_accepted') {
        deliveredCount += 1
        terminalOutcomes.push(occurrence)
        const settledAt = this.effectiveSettlementTimestamp(occurrence)
        if (latestDeliveredSettledAt === null || settledAt >= latestDeliveredSettledAt) {
          latestDeliveredSettledAt = settledAt
          latestDeliveredOccurrenceAt = occurrence.occurrenceAt
        }
      } else if (occurrence.deliveryStatus === 'failed') {
        terminalOutcomes.push(occurrence)
      }
    }

    terminalOutcomes.sort((left, right) => {
      const settledCmp = this.effectiveSettlementTimestamp(left).localeCompare(this.effectiveSettlementTimestamp(right))
      if (settledCmp !== 0) return settledCmp
      const createdCmp = left.createdAt.localeCompare(right.createdAt)
      if (createdCmp !== 0) return createdCmp
      return left.occurrenceKey.localeCompare(right.occurrenceKey)
    })

    let trailingFailures = 0
    let latestFailure: CloudScheduleOccurrenceRecord | null = null
    for (let index = terminalOutcomes.length - 1; index >= 0; index -= 1) {
      const entry = terminalOutcomes[index]
      if (entry === undefined) continue
      if (entry.deliveryStatus === 'failed') {
        trailingFailures += 1
        if (latestFailure === null) latestFailure = entry
      } else {
        break
      }
    }

    const nextRunCount = Math.max(schedule.runCount, deliveredCount)
    const nextTotalTokens = Math.max(schedule.totalTokensUsed ?? 0, totalTokens)
    const nextTotalRetries = Math.max(schedule.totalRetriesUsed ?? 0, totalRetries)
    const nextConsecutiveFailures = terminalOutcomes.length > 0
      ? trailingFailures
      : schedule.consecutiveFailures

    let nextState = schedule.state
    let nextStopReason = schedule.stopReason
    let nextStoppedAt = schedule.stoppedAt
    let nextBreakerState = schedule.circuitBreakerState ?? 'closed'
    let nextBreakerReason = schedule.circuitBreakerReason ?? null
    let transitionedToCompleted = false

    const ceilings = this.getTenantCeilings()
    const isProjectOwned = schedule.ownershipKind === 'project_owned'
    const budget = schedule.budget ?? DEFAULT_LEGACY_SCHEDULE_BUDGET
    const effectiveMaxConsecutiveFailures = Math.min(
      budget.maxConsecutiveFailures,
      ceilings.maxConsecutiveFailures,
    )
    const effectiveMaxTokensPerSchedule = Math.min(
      budget.maxTokensPerScheduleTotal,
      ceilings.maxTokensPerScheduleTotal,
    )

    if (nextState === 'active') {
      if (schedule.stopCondition.maxRuns !== null && nextRunCount >= schedule.stopCondition.maxRuns) {
        nextState = 'completed'
        nextStopReason = `Reached maxRuns limit (${schedule.stopCondition.maxRuns})`
        nextStoppedAt = latestDeliveredSettledAt ?? this.now().toISOString()
        transitionedToCompleted = true
      } else if (isProjectOwned && nextTotalTokens >= effectiveMaxTokensPerSchedule) {
        nextState = 'suspended'
        nextBreakerState = 'open_token'
        nextBreakerReason = `TOKEN_CIRCUIT_BREAKER_OPEN: Schedule consumed ${nextTotalTokens} tokens (limit ${effectiveMaxTokensPerSchedule})`
        nextStopReason = nextBreakerReason
        nextStoppedAt = this.now().toISOString()
      } else if (isProjectOwned && trailingFailures >= effectiveMaxConsecutiveFailures) {
        nextState = 'suspended'
        nextBreakerState = 'open_retry'
        nextBreakerReason = `RETRY_CIRCUIT_BREAKER_OPEN: Schedule reached ${trailingFailures} consecutive failures (limit ${effectiveMaxConsecutiveFailures})`
        nextStopReason = nextBreakerReason
        nextStoppedAt = latestFailure ? this.effectiveSettlementTimestamp(latestFailure) : this.now().toISOString()
      } else if (
        schedule.stopCondition.stopOnFailure
        && latestFailure !== null
        && trailingFailures > 0
        && (
          trailingFailures > schedule.consecutiveFailures
          || this.effectiveSettlementTimestamp(latestFailure) >= schedule.updatedAt
        )
      ) {
        const failReason = latestFailure.reconciliationAction === 'mark_failed'
          ? (latestFailure.reconciliationNote ?? 'Marked failed during operator reconciliation')
          : (latestFailure.reason ?? 'Scheduled occurrence failed')
        nextState = 'completed'
        nextStopReason = `Stopped after failure: ${failReason.slice(0, 200)}`
        nextStoppedAt = this.effectiveSettlementTimestamp(latestFailure)
        transitionedToCompleted = true
      }
    }

    const changed = nextRunCount !== schedule.runCount
      || nextTotalTokens !== (schedule.totalTokensUsed ?? 0)
      || nextTotalRetries !== (schedule.totalRetriesUsed ?? 0)
      || nextConsecutiveFailures !== schedule.consecutiveFailures
      || latestDeliveredOccurrenceAt !== schedule.lastOccurrenceAt
      || nextState !== schedule.state
      || nextStopReason !== schedule.stopReason
      || nextStoppedAt !== schedule.stoppedAt
      || nextBreakerState !== (schedule.circuitBreakerState ?? 'closed')
      || nextBreakerReason !== (schedule.circuitBreakerReason ?? null)

    if (!changed) {
      return { record: schedule, changed: false, transitionedToCompleted: false }
    }

    const nextUpdatedAt = nextStoppedAt !== null && nextStoppedAt > schedule.updatedAt
      ? nextStoppedAt
      : this.now().toISOString()

    return {
      record: {
        ...schedule,
        runCount: nextRunCount,
        totalTokensUsed: nextTotalTokens,
        totalRetriesUsed: nextTotalRetries,
        consecutiveFailures: nextConsecutiveFailures,
        lastOccurrenceAt: latestDeliveredOccurrenceAt,
        state: nextState,
        stopReason: nextStopReason,
        stoppedAt: nextStoppedAt,
        circuitBreakerState: nextBreakerState,
        circuitBreakerReason: nextBreakerReason,
        updatedAt: nextUpdatedAt,
      },
      changed: true,
      transitionedToCompleted,
    }
  }

  private async reconcileRuleAccountingLocked(
    scheduleRuleId: string,
  ): Promise<{ readonly schedule: CloudScheduleRecord | null; readonly deactivateServiceId: string | null }> {
    const existing = this.schedules.get(scheduleRuleId)
    if (!existing) return { schedule: null, deactivateServiceId: null }
    const projected = this.projectScheduleRecord(existing)
    if (projected.changed) {
      await this.schedules.put(projected.record.scheduleRuleId, projected.record)
    }
    return {
      schedule: projected.record,
      deactivateServiceId: (
        projected.record.state === 'completed'
        || projected.record.state === 'stopped'
        || projected.record.state === 'suspended'
      )
        ? projected.record.scheduleServiceId
        : null,
    }
  }

  private async deactivateInScheduleService(scheduleServiceId: string | null): Promise<void> {
    if (this.closing || this.scheduleService === undefined || scheduleServiceId === null) return
    // When running inside ScheduleService's own serialized dispatch for this task, return `nextStatus: 'ended'`
    // from `handleOccurrence` instead of queuing a re-entrant `edit` behind the active FIFO slot.
    if ((this.activeSchedulerDispatchCountByServiceId.get(scheduleServiceId) ?? 0) > 0) return
    const live = await this.scheduleService.view({ id: ScheduleId(scheduleServiceId) })
    if (!('code' in live) && live.status === 'active') {
      await this.scheduleService.edit({
        id: ScheduleId(scheduleServiceId),
        action: 'update',
        patch: { active: false },
      })
    }
  }

  private async completeScheduleByConditionLocked(
    schedule: CloudScheduleRecord,
    stopReason: string,
  ): Promise<{ readonly schedule: CloudScheduleRecord; readonly deactivateServiceId: string | null }> {
    const nowIso = this.now().toISOString()
    const completed: CloudScheduleRecord = {
      ...schedule,
      state: 'completed',
      stopReason,
      stoppedAt: nowIso,
      updatedAt: nowIso,
    }
    await this.schedules.put(completed.scheduleRuleId, completed)
    return {
      schedule: completed,
      deactivateServiceId: completed.scheduleServiceId,
    }
  }

  private async suspendScheduleLocked(
    schedule: CloudScheduleRecord,
    stopReason: string,
  ): Promise<{ readonly schedule: CloudScheduleRecord; readonly deactivateServiceId: string | null }> {
    const nowIso = this.now().toISOString()
    const suspended: CloudScheduleRecord = {
      ...schedule,
      state: 'suspended',
      stopReason: stopReason.slice(0, 512),
      updatedAt: nowIso,
    }
    this.stampV2SchemaIfNeeded()
    await this.schedules.put(suspended.scheduleRuleId, suspended)
    return {
      schedule: suspended,
      deactivateServiceId: suspended.scheduleServiceId,
    }
  }

  private async tripCircuitBreakerLocked(
    schedule: CloudScheduleRecord,
    breakerState: 'open_retry' | 'open_token',
    reason: string,
  ): Promise<{ readonly schedule: CloudScheduleRecord; readonly deactivateServiceId: string | null }> {
    const nowIso = this.now().toISOString()
    const tripped: CloudScheduleRecord = {
      ...schedule,
      state: 'suspended',
      circuitBreakerState: breakerState,
      circuitBreakerReason: reason.slice(0, 512),
      stopReason: reason.slice(0, 512),
      stoppedAt: nowIso,
      updatedAt: nowIso,
    }
    this.stampV2SchemaIfNeeded()
    await this.schedules.put(tripped.scheduleRuleId, tripped)
    return {
      schedule: tripped,
      deactivateServiceId: tripped.scheduleServiceId,
    }
  }
}

function toScheduleNextStatus(state: CloudScheduleState | undefined): 'paused' | 'ended' | undefined {
  if (state === 'completed' || state === 'stopped' || state === 'suspended') return 'ended'
  if (state === 'paused') return 'paused'
  return undefined
}

function toScheduleServiceOutcome(
  record: CloudScheduleOccurrenceRecord,
  scheduleState?: CloudScheduleState,
): ScheduleOccurrenceDispatchResult {
  const nextStatus = toScheduleNextStatus(scheduleState)
  const nextStatusPatch = nextStatus !== undefined ? { nextStatus } : {}
  const sessionId = record.sessionId ? SessionId(record.sessionId) : undefined
  if (record.deliveryStatus === 'sent' || record.deliveryStatus === 'platform_accepted') {
    const messageRef = record.sentMessageId ?? `accepted:${record.occurrenceKey}`
    if (sessionId !== undefined) {
      return {
        outcome: 'delivered',
        messageId: MessageId(messageRef),
        targetSessionId: sessionId,
        ...nextStatusPatch,
      }
    }
  }
  if (record.deliveryStatus === 'suppressed') {
    return {
      outcome: 'suppressed',
      reason: record.reason ?? 'Scheduled delivery suppressed',
      ...(sessionId !== undefined ? { targetSessionId: sessionId } : {}),
      ...nextStatusPatch,
    }
  }
  if (record.deliveryStatus === 'failed') {
    return {
      outcome: 'failed',
      reason: record.reason ?? 'Scheduled delivery failed',
      ...(sessionId !== undefined ? { targetSessionId: sessionId } : {}),
      ...nextStatusPatch,
    }
  }
  return {
    outcome: 'uncertain',
    reason: record.reason ?? 'Scheduled delivery status is uncertain; awaiting operator reconciliation',
    ...(sessionId !== undefined ? { targetSessionId: sessionId } : {}),
    ...nextStatusPatch,
  }
}

export type { ScheduleTiming }

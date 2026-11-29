/**
 * Branded identifiers, durable record schemas, deterministic approval/retry identity helpers,
 * and typed integration ports for Stage 3 manager-approved widened text publication.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/publication-types
 */

import { createHash } from 'node:crypto'
import { z } from 'zod'
import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import {
  parseFeishuAppId,
  parseFeishuChatId,
  parseFeishuSenderId,
  parseFeishuTenantId,
  parseTargetTenantId,
  type FeishuAppId,
  type FeishuChatId,
  type FeishuSenderId,
  type FeishuTenantId,
  type TargetTenantId,
} from './types.ts'

/** Branded identifier for one durable widened-publication record. */
export type PublicationId = Branded<'ImPublicationId'>

/** Branded opaque server-generated identifier for one single-use manager approval prompt. */
export type PublicationApprovalId = Branded<'ImPublicationApprovalId'>

/** Branded identifier for an IM task producing the candidate summary. */
export type PublicationTaskId = Branded<'ImPublicationTaskId'>

/** Branded identifier for an organization project code. */
export type ProjectCode = Branded<'ImProjectCode'>

/** Branded immutable version identifier for a task summary output. */
export type ResultVersion = Branded<'ImResultVersion'>

/** Branded immutable version identifier for a pinned project source snapshot. */
export type SnapshotVersion = Branded<'ImSnapshotVersion'>

/** Branded internal person identifier decoupled from any single chat ID. */
export type PublicationPersonId = Branded<'ImPublicationPersonId'>

/** Branded stable idempotency key bound to verified manager, task, version, destination, and text. */
export type PublicationIdempotencyKey = Branded<'ImPublicationIdempotencyKey'>

/** Branded stable idempotency key bound to one manager approval prompt delivery. */
export type PublicationPromptIdempotencyKey = Branded<'ImPublicationPromptIdempotencyKey'>

/** Verified Feishu sender identifier family preserved alongside the raw sender ID. */
export type SenderIdFamily = 'open_id' | 'user_id' | 'union_id'

/** Supported conversation kind for destinations and approval channels. */
export type PublicationChatKind = 'group' | 'dm'

/**
 * Parse and brand a non-empty publication identifier.
 *
 * @param value - Raw publication identifier string.
 * @returns The branded PublicationId.
 */
export function parsePublicationId(value: string): PublicationId {
  if (value.trim() === '') throw new TypeError('PublicationId cannot be empty')
  return brandString<PublicationId>(value)
}

/**
 * Parse and brand a non-empty publication approval identifier.
 *
 * @param value - Raw approval identifier string.
 * @returns The branded PublicationApprovalId.
 */
export function parsePublicationApprovalId(value: string): PublicationApprovalId {
  if (value.trim() === '') throw new TypeError('PublicationApprovalId cannot be empty')
  return brandString<PublicationApprovalId>(value)
}

/**
 * Parse and brand a non-empty task identifier.
 *
 * @param value - Raw task identifier string.
 * @returns The branded PublicationTaskId.
 */
export function parsePublicationTaskId(value: string): PublicationTaskId {
  if (value.trim() === '') throw new TypeError('PublicationTaskId cannot be empty')
  return brandString<PublicationTaskId>(value)
}

/**
 * Parse and brand a non-empty project code.
 *
 * @param value - Raw project code string.
 * @returns The branded ProjectCode.
 */
export function parseProjectCode(value: string): ProjectCode {
  if (value.trim() === '') throw new TypeError('ProjectCode cannot be empty')
  return brandString<ProjectCode>(value)
}

/**
 * Parse and brand a non-empty task result version string.
 *
 * @param value - Raw result version string.
 * @returns The branded ResultVersion.
 */
export function parseResultVersion(value: string): ResultVersion {
  if (value.trim() === '') throw new TypeError('ResultVersion cannot be empty')
  return brandString<ResultVersion>(value)
}

/**
 * Parse and brand a non-empty pinned project snapshot version string.
 *
 * @param value - Raw snapshot version string.
 * @returns The branded SnapshotVersion.
 */
export function parseSnapshotVersion(value: string): SnapshotVersion {
  if (value.trim() === '') throw new TypeError('SnapshotVersion cannot be empty')
  return brandString<SnapshotVersion>(value)
}

/**
 * Parse and brand a non-empty internal person identifier.
 *
 * @param value - Raw internal person identifier string.
 * @returns The branded PublicationPersonId.
 */
export function parsePublicationPersonId(value: string): PublicationPersonId {
  if (value.trim() === '') throw new TypeError('PublicationPersonId cannot be empty')
  return brandString<PublicationPersonId>(value)
}

/**
 * Parse and brand a non-empty publication idempotency key.
 *
 * @param value - Raw idempotency key string.
 * @returns The branded PublicationIdempotencyKey.
 */
export function parsePublicationIdempotencyKey(value: string): PublicationIdempotencyKey {
  if (value.trim() === '') throw new TypeError('PublicationIdempotencyKey cannot be empty')
  return brandString<PublicationIdempotencyKey>(value)
}

/**
 * Parse and brand a non-empty approval prompt idempotency key.
 *
 * @param value - Raw prompt idempotency key string.
 * @returns The branded PublicationPromptIdempotencyKey.
 */
export function parsePublicationPromptIdempotencyKey(value: string): PublicationPromptIdempotencyKey {
  if (value.trim() === '') throw new TypeError('PublicationPromptIdempotencyKey cannot be empty')
  return brandString<PublicationPromptIdempotencyKey>(value)
}

/**
 * Encode an injective canonical lookup key for a verified Feishu person decoupled from any chat ID.
 *
 * @param identity - Verified provider, application, tenant, sender ID family, and sender ID.
 * @returns Canonical JSON 5-tuple string uniquely naming the platform sender.
 */
export function encodePublicationPersonKey(identity: {
  readonly provider: 'feishu'
  readonly appId: FeishuAppId
  readonly tenantId: FeishuTenantId
  readonly senderFamily: SenderIdFamily
  readonly senderId: FeishuSenderId
}): string {
  return JSON.stringify([
    identity.provider,
    identity.appId,
    identity.tenantId,
    identity.senderFamily,
    identity.senderId,
  ])
}

/**
 * Compute the lowercase hex SHA-256 digest of an exact UTF-8 text summary.
 *
 * @param summaryText - Exact immutable text summary.
 * @returns 64-character lowercase hexadecimal SHA-256 digest.
 */
export function hashSummaryText(summaryText: string): string {
  return createHash('sha256').update(summaryText, 'utf8').digest('hex')
}

/**
 * Construct a verified person value with its canonical personKey derived from the platform tuple.
 *
 * @param input - Authenticated person identity fields; displayName is display-only.
 * @returns A validated VerifiedPerson record.
 */
export function createVerifiedPerson(input: {
  readonly personId: PublicationPersonId
  readonly provider: 'feishu'
  readonly appId: FeishuAppId
  readonly tenantId: FeishuTenantId
  readonly senderFamily: SenderIdFamily
  readonly senderId: FeishuSenderId
  readonly displayName?: string | undefined
}): VerifiedPerson {
  const personKey = encodePublicationPersonKey(input)
  return verifiedPersonSchema.parse({
    ...input,
    personKey,
  })
}

const nonEmptyTrimmed = z.string().refine(value => value.trim().length > 0, 'Value cannot be empty')
const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, 'Must be a 64-character lowercase SHA-256 hex digest')
const idempotencyKeyFormatSchema = z.string().regex(/^pub_[0-9a-f]{40}$/, 'Must match pub_<40 hex chars>')
const promptIdempotencyKeyFormatSchema = z.string().regex(/^prm_[0-9a-f]{40}$/, 'Must match prm_<40 hex chars>')

/** Zod schema validating a Feishu sender identifier family. */
export const senderIdFamilySchema = z.enum(['open_id', 'user_id', 'union_id'])

/** Zod schema validating a conversation kind. */
export const publicationChatKindSchema = z.enum(['group', 'dm'])

/** Zod schema validating an authenticated person identity bound to provider, app, tenant, family, and sender ID. */
export const verifiedPersonSchema = z.object({
  personId: nonEmptyTrimmed.transform(parsePublicationPersonId),
  provider: z.literal('feishu'),
  appId: nonEmptyTrimmed.transform(parseFeishuAppId),
  tenantId: nonEmptyTrimmed.transform(parseFeishuTenantId),
  senderFamily: senderIdFamilySchema,
  senderId: nonEmptyTrimmed.transform(parseFeishuSenderId),
  personKey: nonEmptyTrimmed,
  displayName: z.string().min(1).optional(),
}).strict().refine(
  person => person.personKey === encodePublicationPersonKey(person),
  'Verified personKey must match its complete platform identity tuple',
)

/** Verified platform person identity; displayName is non-authoritative presentation metadata. */
export type VerifiedPerson = z.infer<typeof verifiedPersonSchema>

/** Zod schema validating an exact conversation destination or origin. */
export const publicationDestinationSchema = z.object({
  chatId: nonEmptyTrimmed.transform(parseFeishuChatId),
  chatKind: publicationChatKindSchema,
  label: z.string().min(1).optional(),
}).strict()

/** Exact conversation identity for publication delivery or task origin. */
export type PublicationDestination = z.infer<typeof publicationDestinationSchema>

/** Durable delivery lifecycle for sending the manager approval prompt card. */
export const approvalPromptStateSchema = z.enum([
  'pending',
  'in_flight',
  'sent',
  'retry_pending',
  'uncertain',
  'failed',
])

/** Lifecycle state of delivering the manager approval prompt card. */
export type ApprovalPromptState = z.infer<typeof approvalPromptStateSchema>

/** Zod schema validating where the single-use manager approval prompt is delivered and tracked. */
export const approvalChannelBindingSchema = z.object({
  chatId: nonEmptyTrimmed.transform(parseFeishuChatId),
  chatKind: publicationChatKindSchema,
  promptState: approvalPromptStateSchema,
  promptIdempotencyKey: promptIdempotencyKeyFormatSchema.transform(parsePublicationPromptIdempotencyKey),
  promptAttempts: z.number().int().nonnegative(),
  promptLastAttemptAt: z.number().int().nonnegative().nullable(),
  promptLastError: z.string().nullable(),
  openMessageId: nonEmptyTrimmed.nullable(),
  publishedAt: z.number().int().nonnegative().nullable(),
}).strict().superRefine((channel, ctx) => {
  if (channel.promptState === 'sent' && channel.openMessageId === null) {
    ctx.addIssue({
      code: 'custom',
      path: ['openMessageId'],
      message: 'Sent approval prompt requires a non-null openMessageId',
    })
  }
  if (channel.promptState !== 'sent' && channel.openMessageId !== null) {
    ctx.addIssue({
      code: 'custom',
      path: ['promptState'],
      message: 'Only sent approval prompts may hold an openMessageId',
    })
  }
})

/** Exact chat, durable send claim, and bound message identity for a manager approval prompt. */
export type ApprovalChannelBinding = z.infer<typeof approvalChannelBindingSchema>

/**
 * Derive a deterministic 44-character stable idempotency key for delivering one manager approval prompt.
 *
 * @param input - Approval identifier, publication binding digest, and exact approval chat identity.
 * @returns Branded stable PublicationPromptIdempotencyKey (`prm_<40 hex chars>`).
 */
export function deriveApprovalPromptIdempotencyKey(input: {
  readonly approvalId: PublicationApprovalId
  readonly approvalBindingDigest: string
  readonly chatId: FeishuChatId
  readonly chatKind: PublicationChatKind
}): PublicationPromptIdempotencyKey {
  const digest = createHash('sha256')
    .update(JSON.stringify([
      'dsh-stage3-prompt-v1',
      input.approvalId,
      input.approvalBindingDigest,
      input.chatId,
      input.chatKind,
    ]), 'utf8')
    .digest('hex')
  return parsePublicationPromptIdempotencyKey(`prm_${digest.slice(0, 40)}`)
}

/** Inputs binding approval identity and stable retry idempotency key. */
export interface PublicationBindingIdentity {
  readonly provider: 'feishu'
  readonly appId: FeishuAppId
  readonly tenantId: FeishuTenantId
  readonly targetTenantId: TargetTenantId
  readonly managerPersonKey: string
  readonly projectCode: ProjectCode
  readonly taskId: PublicationTaskId
  readonly resultVersion: ResultVersion
  readonly sourceSnapshotVersion: SnapshotVersion
  readonly destination: PublicationDestination
  readonly summarySha256: string
}

/**
 * Derive the immutable SHA-256 binding digest tying an approval and retry sequence to
 * the verified manager, task, result version, snapshot version, exact destination, and immutable text.
 *
 * @param identity - Canonical publication identity fields.
 * @returns 64-character lowercase hexadecimal SHA-256 digest.
 */
export function derivePublicationBindingDigest(identity: PublicationBindingIdentity): string {
  const tuple = JSON.stringify([
    'dsh-stage3-text-pub-v1',
    identity.provider,
    identity.appId,
    identity.tenantId,
    identity.targetTenantId,
    identity.managerPersonKey,
    identity.projectCode,
    identity.taskId,
    identity.resultVersion,
    identity.sourceSnapshotVersion,
    identity.destination.chatId,
    identity.destination.chatKind,
    identity.summarySha256,
  ])
  return createHash('sha256').update(tuple, 'utf8').digest('hex')
}

/**
 * Derive a deterministic 44-character stable idempotency key from the exact publication binding.
 * Fits within Feishu's 50-character message UUID ceiling and remains identical across retries.
 *
 * @param identity - Canonical publication identity fields.
 * @returns Branded stable PublicationIdempotencyKey (`pub_<40 hex chars>`).
 */
export function derivePublicationIdempotencyKey(identity: PublicationBindingIdentity): PublicationIdempotencyKey {
  const digest = derivePublicationBindingDigest(identity)
  return parsePublicationIdempotencyKey(`pub_${digest.slice(0, 40)}`)
}

/**
 * Encode the injective lookup key for deduplicating active publication records sharing one binding.
 *
 * @param identity - Canonical publication identity fields.
 * @returns Canonical JSON string key.
 */
export function encodePublicationScopeKey(identity: PublicationBindingIdentity): string {
  return JSON.stringify([
    identity.provider,
    identity.appId,
    identity.tenantId,
    identity.targetTenantId,
    identity.managerPersonKey,
    identity.projectCode,
    identity.taskId,
    identity.resultVersion,
    identity.sourceSnapshotVersion,
    identity.destination.chatId,
    identity.destination.chatKind,
    identity.summarySha256,
  ])
}

/** Closed set of fail-closed denial codes emitted by policy evaluation, callbacks, and dispatch. */
export const publicationDenialCodeSchema = z.enum([
  'file_recipient_access_unverified',
  'requester_not_authorized',
  'requester_revoked',
  'approver_lacks_manager_grant',
  'approver_mismatch',
  'manager_revoked',
  'destination_not_allowed',
  'destination_revoked',
  'destination_changed',
  'summary_invalid',
  'summary_changed',
  'version_changed',
  'task_unavailable',
  'audience_incomplete',
  'audience_empty',
  'audience_ungranted_member',
  'audience_unverified_member',
  'audience_check_failed',
  'source_unreadable',
  'source_check_failed',
  'approval_not_found',
  'approval_expired',
  'approval_card_not_published',
  'approval_channel_unauthorized',
  'callback_replayed',
  'callback_message_mismatch',
  'cross_group_replay',
  'tenant_or_app_mismatch',
  'invalid_state_transition',
  'max_attempts_exhausted',
  'operator_cancelled',
])

/** Fail-closed denial code naming the exact authorization, integrity, or callback failure. */
export type PublicationDenialCode = z.infer<typeof publicationDenialCodeSchema>

/** Durable publication lifecycle states distinguishing queued, retryable, uncertain, and terminal outcomes. */
export const publicationStateSchema = z.enum([
  'pending_approval',
  'rejected',
  'expired',
  'approved_queued',
  'in_flight',
  'retry_pending',
  'uncertain',
  'sent',
  'suppressed',
  'failed',
])

/** Lifecycle state of a manager-approved widened text publication record. */
export type PublicationState = z.infer<typeof publicationStateSchema>

/** Bounded audit entry recording durable state transitions and denial reasons. */
export const publicationAuditEntrySchema = z.object({
  at: z.number().int().nonnegative(),
  event: nonEmptyTrimmed,
  actorPersonKey: nonEmptyTrimmed.nullable(),
  code: publicationDenialCodeSchema.nullable(),
  detail: z.string().min(1),
}).strict()

/** One append-only audit entry stored on a publication record. */
export type PublicationAuditEntry = z.infer<typeof publicationAuditEntrySchema>

/** Explicit operator settlement recorded when resolving an uncertain outbound send. */
export const publicationSettlementSchema = z.object({
  outcome: z.enum(['confirmed_sent', 'confirmed_not_sent_retry', 'confirmed_not_sent_cancel']),
  settledBy: verifiedPersonSchema,
  settledAt: z.number().int().nonnegative(),
  reason: nonEmptyTrimmed,
  platformMessageId: nonEmptyTrimmed.nullable(),
}).strict()

/** Recorded resolution of an uncertain outbound delivery attempt. */
export type PublicationSettlement = z.infer<typeof publicationSettlementSchema>

/** Zod schema validating one consumed single-use approval callback receipt embedded atomically on a publication record. */
export const consumedCallbackRecordSchema = z.object({
  callbackEventId: nonEmptyTrimmed,
  publicationId: nonEmptyTrimmed.transform(parsePublicationId),
  approvalId: nonEmptyTrimmed.transform(parsePublicationApprovalId),
  actorPersonKey: nonEmptyTrimmed,
  decision: z.enum(['approve', 'reject']),
  consumedAt: z.number().int().nonnegative(),
}).strict()

/** Durable single-use callback receipt preventing same- and cross-publication replay across restarts. */
export type ConsumedCallbackRecord = z.infer<typeof consumedCallbackRecordSchema>

const APPROVED_DECISION_STATES: ReadonlySet<PublicationState> = new Set([
  'approved_queued',
  'in_flight',
  'retry_pending',
  'uncertain',
  'sent',
  'failed',
])

/** Zod schema validating one durable manager-approved text publication record. */
export const textPublicationRecordSchema = z.object({
  publicationId: nonEmptyTrimmed.transform(parsePublicationId),
  approvalId: nonEmptyTrimmed.transform(parsePublicationApprovalId),
  scopeKey: nonEmptyTrimmed,
  provider: z.literal('feishu'),
  appId: nonEmptyTrimmed.transform(parseFeishuAppId),
  tenantId: nonEmptyTrimmed.transform(parseFeishuTenantId),
  targetTenantId: nonEmptyTrimmed.transform(parseTargetTenantId),
  projectCode: nonEmptyTrimmed.transform(parseProjectCode),
  taskId: nonEmptyTrimmed.transform(parsePublicationTaskId),
  resultVersion: nonEmptyTrimmed.transform(parseResultVersion),
  sourceSnapshotVersion: nonEmptyTrimmed.transform(parseSnapshotVersion),
  sourceRefs: z.array(nonEmptyTrimmed),
  contentKind: z.literal('text_summary'),
  summaryText: nonEmptyTrimmed,
  summarySha256: sha256HexSchema,
  originConversation: publicationDestinationSchema,
  destination: publicationDestinationSchema,
  requester: verifiedPersonSchema,
  designatedManager: verifiedPersonSchema,
  approvalChannel: approvalChannelBindingSchema,
  approvalBindingDigest: sha256HexSchema,
  idempotencyKey: idempotencyKeyFormatSchema.transform(parsePublicationIdempotencyKey),
  state: publicationStateSchema,
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  approvedAt: z.number().int().nonnegative().nullable(),
  approvalReceipt: consumedCallbackRecordSchema.nullable(),
  attempts: z.number().int().nonnegative(),
  lastAttemptAt: z.number().int().nonnegative().nullable(),
  sentAt: z.number().int().nonnegative().nullable(),
  platformMessageId: nonEmptyTrimmed.nullable(),
  denialCode: publicationDenialCodeSchema.nullable(),
  lastError: z.string().nullable(),
  settlement: publicationSettlementSchema.nullable(),
  auditTrail: z.array(publicationAuditEntrySchema),
}).strict().superRefine((record, ctx) => {
  const receipt = record.approvalReceipt
  if (receipt !== null) {
    if (receipt.publicationId !== record.publicationId || receipt.approvalId !== record.approvalId) {
      ctx.addIssue({
        code: 'custom',
        path: ['approvalReceipt'],
        message: 'approvalReceipt must match its owning publicationId and approvalId',
      })
    }
    if (record.state === 'pending_approval' || record.state === 'expired') {
      ctx.addIssue({
        code: 'custom',
        path: ['approvalReceipt'],
        message: `State ${record.state} cannot hold a consumed approvalReceipt`,
      })
    }
  }
  if (APPROVED_DECISION_STATES.has(record.state) && receipt?.decision !== 'approve') {
    ctx.addIssue({
      code: 'custom',
      path: ['approvalReceipt'],
      message: `State ${record.state} requires an approve approvalReceipt`,
    })
  }
  if (record.state === 'rejected' && receipt?.decision !== 'reject') {
    ctx.addIssue({
      code: 'custom',
      path: ['approvalReceipt'],
      message: 'State rejected requires a reject approvalReceipt',
    })
  }
})

/** Durable publication record stored in the Stage 3 text publication domain. */
export type TextPublicationRecord = z.infer<typeof textPublicationRecordSchema>

/** Validated deployment configuration for Stage 3 text publication limits and lifetimes. */
export const textPublicationConfigSchema = z.object({
  maxRecords: z.number().int().positive(),
  maxPendingApprovals: z.number().int().positive(),
  approvalTtlMs: z.number().int().positive().max(2_147_483_647),
  maxSummaryBytes: z.number().int().positive().max(30_000),
  maxSendAttempts: z.number().int().positive(),
  maxAuditEntries: z.number().int().positive(),
}).strict()

/** Deployment-configured bounds for Stage 3 manager-approved text publication. */
export type TextPublicationConfig = z.infer<typeof textPublicationConfigSchema>

/**
 * Candidate publication payload submitted to policy evaluation.
 * Only `text_summary` is eligible in the scoped text workflow; `file` requests always fail closed
 * until separate per-recipient file-access verification is implemented and qualified.
 */
export type PublicationContentRequest =
  | {
    readonly kind: 'text_summary'
    readonly text: string
  }
  | {
    readonly kind: 'file'
    readonly fileId: string
    readonly fileName: string
    readonly fileSha256: string
    readonly recipientAccessVerified?: boolean | undefined
  }

/** Live task summary snapshot resolved from the task authority before request, approval, and send. */
export interface LiveTaskPublicationSnapshot {
  readonly targetTenantId: TargetTenantId
  readonly projectCode: ProjectCode
  readonly taskId: PublicationTaskId
  readonly resultVersion: ResultVersion
  readonly sourceSnapshotVersion: SnapshotVersion
  readonly publishable: boolean
  readonly summaryText: string
  readonly summarySha256: string
  readonly sourceRefs: readonly string[]
  readonly originConversation: PublicationDestination
  readonly requesterPersonKey: string
}

/** One member returned by the live platform roster query for a destination conversation. */
export interface DestinationMember {
  readonly kind: 'user' | 'bot' | 'unknown'
  readonly provider: 'feishu'
  readonly appId: FeishuAppId
  readonly tenantId: FeishuTenantId
  readonly senderFamily: SenderIdFamily
  readonly senderId: FeishuSenderId
}

/** Complete or partial platform audience snapshot returned for a destination conversation. */
export interface DestinationAudienceSnapshot {
  readonly destination: PublicationDestination
  readonly complete: boolean
  readonly ownBotSenderId: FeishuSenderId
  readonly members: readonly DestinationMember[]
  readonly fetchedAt: number
}

/** Input passed to the source-readability authority before request, approval, and send. */
export interface SourceReadabilityInput {
  readonly projectCode: ProjectCode
  readonly taskId: PublicationTaskId
  readonly sourceSnapshotVersion: SnapshotVersion
  readonly sourceRefs: readonly string[]
  readonly destination: PublicationDestination
}

/** Result returned by the source-readability authority. */
export interface SourceReadabilityResult {
  readonly readable: boolean
  readonly unreadableRefs: readonly string[]
  readonly reason?: string | undefined
}

/** Explicit grant directory port connected to the multi-person principal and role store. */
export interface PublicationGrantDirectory {
  /**
   * Check whether a verified person binding is currently active and unrevoked.
   *
   * @param person - Verified person identity.
   * @returns True only when the person binding is currently active.
   */
  isPersonActive(person: VerifiedPerson): Promise<boolean>

  /**
   * Check whether a person holds a current grant to request widened publication for a task and destination.
   *
   * @param input - Requester, project, task, and target destination.
   * @returns True only when the requester is currently permitted to request publication.
   */
  canRequestPublication(input: {
    readonly requester: VerifiedPerson
    readonly projectCode: ProjectCode
    readonly taskId: PublicationTaskId
    readonly destination: PublicationDestination
  }): Promise<boolean>

  /**
   * Check whether a verified person currently holds a manager publication grant for the project and destination.
   *
   * @param input - Candidate manager, project code, and target destination.
   * @returns True only when the person currently holds a manager widening grant.
   */
  hasManagerPublicationGrant(input: {
    readonly manager: VerifiedPerson
    readonly projectCode: ProjectCode
    readonly destination: PublicationDestination
  }): Promise<boolean>

  /**
   * Verify that `chatId` is currently an active private DM exclusively owned by `manager`
   * under the exact `(provider, appId, tenantId)` namespace.
   *
   * @param input - Verified manager, app, tenant, and candidate private chat ID.
   * @returns True only when the chat is currently verified as this manager's private DM.
   */
  verifyManagerPrivateDm(input: {
    readonly manager: VerifiedPerson
    readonly appId: FeishuAppId
    readonly tenantId: FeishuTenantId
    readonly chatId: FeishuChatId
  }): Promise<boolean>

  /**
   * Check whether the destination chat remains bound and active for widened publication in this project.
   *
   * @param input - Application, tenant, project code, and destination conversation.
   * @returns True only when the destination binding is currently active.
   */
  isDestinationActive(input: {
    readonly appId: FeishuAppId
    readonly tenantId: FeishuTenantId
    readonly projectCode: ProjectCode
    readonly destination: PublicationDestination
  }): Promise<boolean>

  /**
   * Check whether one live human member of the destination conversation currently holds read access
   * for the project and destination publication audience.
   *
   * @param input - Destination member, project code, and target destination.
   * @returns True only when the member currently holds the required audience read grant.
   */
  hasAudienceReadGrant(input: {
    readonly member: DestinationMember
    readonly projectCode: ProjectCode
    readonly destination: PublicationDestination
  }): Promise<boolean>
}

/** Explicit task authority port resolving current publishable task summary state. */
export interface PublicationTaskReader {
  /**
   * Read the current durable summary snapshot for a task and result version.
   *
   * @param input - Tenant, project, task ID, and result version to inspect.
   * @returns Current task summary snapshot, or undefined if absent.
   */
  readTaskSummary(input: {
    readonly targetTenantId: TargetTenantId
    readonly projectCode: ProjectCode
    readonly taskId: PublicationTaskId
    readonly resultVersion: ResultVersion
  }): Promise<LiveTaskPublicationSnapshot | undefined>
}

/** Explicit platform audience port resolving complete live destination membership. */
export interface PublicationAudienceResolver {
  /**
   * Fetch live membership for the target destination conversation.
   *
   * @param input - Application, tenant, and destination conversation.
   * @returns Membership snapshot including pagination completeness flag and own bot open_id.
   */
  resolveDestinationAudience(input: {
    readonly appId: FeishuAppId
    readonly tenantId: FeishuTenantId
    readonly destination: PublicationDestination
  }): Promise<DestinationAudienceSnapshot>
}

/** Explicit source-readability port confirming cited snapshot inputs stay approved for the destination. */
export interface PublicationSourceReadabilityChecker {
  /**
   * Verify that the pinned snapshot version and every cited source remain readable for the destination audience.
   *
   * @param input - Project, task, snapshot version, cited refs, and destination.
   * @returns Readability status and any unreadable source references.
   */
  checkSourceReadability(input: SourceReadabilityInput): Promise<SourceReadabilityResult>
}

/** Exact immutable outbound payload passed to the platform text sender. */
export interface TextPublicationSendRequest {
  readonly publicationId: PublicationId
  readonly idempotencyKey: PublicationIdempotencyKey
  readonly appId: FeishuAppId
  readonly tenantId: FeishuTenantId
  readonly destination: PublicationDestination
  readonly text: string
  readonly summarySha256: string
  readonly taskId: PublicationTaskId
  readonly resultVersion: ResultVersion
  readonly attempt: number
}

/** Normalized outbound send outcome separating confirmed, definite non-delivered, and uncertain results. */
export type TextPublicationSendOutcome =
  | {
    readonly kind: 'sent'
    readonly platformMessageId: string
  }
  | {
    readonly kind: 'definite_failure'
    readonly retryable: boolean
    readonly error: string
    readonly code?: number | undefined
  }
  | {
    readonly kind: 'uncertain'
    readonly error: string
  }

/** Explicit outbound text delivery port carrying the stable idempotency key. */
export interface PublicationTextSender {
  /**
   * Deliver one approved immutable text summary to its exact destination.
   *
   * @param request - Exact destination, immutable text, digest, and stable idempotency key.
   * @returns Confirmed platform message ID, definite pre-delivery failure, or uncertain outcome.
   */
  sendText(request: TextPublicationSendRequest): Promise<TextPublicationSendOutcome>
}

/**
 * Optional external lock port serializing pre-send rechecks and dispatch claims against
 * live grant or binding revocations (for example, the ingress binding operation lock).
 */
export interface PublicationSendSerializer {
  /**
   * Execute a critical section exclusively for one serialization scope.
   *
   * @param scopeKey - Scope key identifying the guarded publication or binding domain.
   * @param work - Async critical section to run without concurrent revocation interleaving.
   * @returns Resolution of the critical section.
   */
  runExclusive<T>(scopeKey: string, work: () => Promise<T>): Promise<T>
}

/** Authenticated platform callback submitted when a manager acts on an approval prompt. */
export interface ManagerApprovalCallback {
  readonly callbackEventId: string
  readonly approvalId: PublicationApprovalId
  readonly provider: 'feishu'
  readonly appId: FeishuAppId
  readonly tenantId: FeishuTenantId
  readonly chatId: FeishuChatId
  readonly chatKind: PublicationChatKind
  readonly openMessageId: string
  readonly actor: VerifiedPerson
  readonly decision: 'approve' | 'reject'
  readonly taskId: PublicationTaskId
  readonly resultVersion: ResultVersion
  readonly destination: PublicationDestination
  readonly summarySha256: string
  readonly approvalBindingDigest: string
}

/**
 * Distinct Phase B project-owner publication service and live enrolled-device read/download
 * authorization coordinator.
 *
 * Separates project-result private-to-group publication completely from SSH-authenticated
 * employee deployment approval:
 * - Task owners submit exact private-to-group release requests (sanitized text digest or exact
 *   immutable artifact version + SHA-256) targeting a bound group route.
 * - Designated managers are resolved from verified Feishu bindings matching the published
 *   revision's approver list and active project authorization — granting zero host admin access
 *   and rejecting undesignated host administrators.
 * - Both Desktop enrolled-device + native broker confirmation and optional Feishu approval cards
 *   consume the same single-use durable record after identical live route, audience, and
 *   readable-source checks.
 * - Pre-dispatch re-evaluation suspends or suppresses delivery if group membership or grants
 *   changed, and uncertain sends require explicit durable reconciliation.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/cloud-project-publication
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { defineDomain, domainTable, type Domain, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import {
  CloudArtifactStore,
  type ArtifactDownloadChunkResult,
  type CloudArtifactVersionRecord,
  type CloudTaskProgressRecord,
  type PublicArtifactVersionView,
  type PublicTaskAttachmentView,
} from './cloud-artifact-store.ts'
import type {
  AuthenticatedOrgDevice,
  BoundFeishuGroupRoute,
  CloudDeploymentStore,
  DeploymentRevisionRecord,
} from './cloud-deployment-store.ts'
import { verifyDeviceKeySignature, type PublicationAudienceScope } from './cloud-org-schema.ts'
import { sanitizeOutboundText } from './feishu-normalizer.ts'
import { FeishuAmbiguousTimeoutError, FeishuOutboundError } from './feishu-outbound.ts'
import { assessGroupAudience, composeGroupAudience, type GroupMembershipObservation } from './group-audience.ts'
import { identifierFamilies, personKey, type VerifiedPerson } from './person-identity.ts'
import { readSnapshotManifest } from './project-publication.ts'
import type { TextPublicationSendOutcome } from './publication-types.ts'
import type { CloudConnectorService } from './cloud-connector-service.ts'
import { evaluateDisclosurePolicy, type HandoffExportPackage } from './cloud-disclosure-handoff.ts'

const SHA256_HEX_RE = /^[0-9a-f]{64}$/

/** SQLite storage domain name for Phase B project-result publications. */
export const CLOUD_PROJECT_PUBLICATIONS_DOMAIN_NAME = 'im_cloud_project_publications'

/** Current schema version for `im_cloud_project_publications`. */
export const CLOUD_PROJECT_PUBLICATIONS_SCHEMA_VERSION = 1

/** Default approval TTL in milliseconds (15 minutes). */
export const DEFAULT_PROJECT_PUBLICATION_TTL_MS = 15 * 60_000

/** Default maximum sanitized UTF-8 summary text bytes for project publications. */
export const DEFAULT_MAX_PROJECT_PUBLICATION_SUMMARY_BYTES = 8192

/** Default maximum age of a group membership observation before failing closed (60 seconds). */
export const DEFAULT_PROJECT_PUBLICATION_AUDIENCE_MAX_AGE_MS = 60_000

/** Lifecycle states for one distinct project-owner publication request. */
export const projectPublicationStateSchema = z.enum([
  'pending_approval',
  'approval_suspended',
  'approved_queued',
  'sending',
  'sent',
  'uncertain',
  'suspended',
  'suppressed',
  'rejected',
  'expired',
  'failed',
])

/** Lifecycle state of a project-owner publication request. */
export type ProjectPublicationState = z.infer<typeof projectPublicationStateSchema>

/** Closed denial and error codes for project publication and authorized read operations. */
export const projectPublicationDenialCodeSchema = z.enum([
  'UNAUTHORIZED_MEMBER',
  'MISSING_VERIFIED_FEISHU_BINDING',
  'NOT_TASK_OWNER',
  'NOT_DESIGNATED_MANAGER',
  'HOST_ADMIN_NOT_MANAGER',
  'TASK_NOT_FOUND',
  'TASK_NOT_COMPLETED',
  'ARTIFACT_NOT_FOUND',
  'ARTIFACT_DIGEST_MISMATCH',
  'SUMMARY_INVALID',
  'DESTINATION_NOT_BOUND',
  'DESTINATION_NOT_GROUP_READABLE',
  'REVISION_REVOKED',
  'REQUESTER_REVOKED',
  'MANAGER_REVOKED',
  'AUDIENCE_UNRESOLVED',
  'AUDIENCE_UNGRANTED_MEMBER',
  'AUDIENCE_CHANGED',
  'SOURCE_EVIDENCE_MISSING',
  'SOURCE_UNREADABLE',
  'PUBLICATION_NOT_FOUND',
  'PUBLICATION_EXPIRED',
  'BINDING_MISMATCH',
  'INVALID_STATE_TRANSITION',
  'CALLBACK_REPLAYED',
  'APPROVAL_CHANNEL_UNAUTHORIZED',
  'PRIVATE_DELIVERY_UNCONFIRMED',
  'ACCESS_DENIED',
  'SENDER_UNAVAILABLE',
  'PROOF_REQUIRED',
  'PROOF_INVALID',
  'PROOF_EXPIRED',
  'PROOF_REPLAYED',
  'UNSUPPORTED_MANIFEST_VERSION',
])

/** Closed denial code returned by {@link CloudProjectPublicationService}. */
export type ProjectPublicationDenialCode = z.infer<typeof projectPublicationDenialCodeSchema>

const designatedApproverRefSchema = z.object({
  personKey: z.string().min(1),
  appId: z.string().min(1),
  tenantId: z.string().min(1),
  family: z.enum(identifierFamilies),
  value: z.string().min(1),
  resolvedMemberId: z.string().min(1).nullable(),
}).strict()

const feishuCardRefSchema = z.object({
  chatId: z.string().min(1),
  openMessageId: z.string().min(1),
  publishedAt: z.iso.datetime(),
}).strict()

const settlementRecordSchema = z.object({
  outcome: z.enum(['confirmed_sent', 'confirmed_not_sent_retry', 'confirmed_not_sent_cancel']),
  settledByMemberId: z.string().min(1).nullable(),
  settledByPersonKey: z.string().min(1),
  settledAt: z.iso.datetime(),
  reason: z.string().min(1).max(512),
  platformMessageId: z.string().min(1).nullable(),
}).strict()

/** Durable affirmative manager approval record bound to immutable publication coordinates and canonical group audience. */
export const projectPublicationApprovalSchema = z.object({
  decision: z.literal('approve'),
  bindingDigest: z.string().regex(SHA256_HEX_RE),
  taskId: z.string().min(1),
  revisionId: z.string().min(1),
  destinationChatId: z.string().min(1),
  destinationRouteId: z.string().min(1),
  payloadKind: z.enum(['text_summary', 'artifact_version']),
  summarySha256: z.string().regex(SHA256_HEX_RE),
  artifactId: z.uuid().nullable(),
  artifactVersion: z.number().int().positive().nullable(),
  artifactSha256: z.string().regex(SHA256_HEX_RE).nullable(),
  approvedByMemberId: z.string().min(1),
  approvedByPersonKey: z.string().min(1),
  surface: z.enum(['desktop_broker', 'feishu_card']),
  approvedAt: z.iso.datetime(),
  approvedAudienceMemberKeys: z.array(z.string().min(1)).min(1),
  approvedAudienceDigest: z.string().regex(SHA256_HEX_RE),
}).strict()

/** Durable affirmative manager approval record attached when an approval succeeds. */
export type ProjectPublicationApprovalRecord = z.infer<typeof projectPublicationApprovalSchema>

/** Durable record for one private-to-group project publication request. */
export const cloudProjectPublicationRecordSchema = z.object({
  publicationId: z.uuid(),
  clientRequestId: z.string().min(1).max(128),
  bindingDigest: z.string().regex(SHA256_HEX_RE),
  idempotencyKey: z.string().min(1).max(50),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  employeeId: z.string().min(1),
  taskId: z.string().min(1),
  deliveryKey: z.string().min(1),
  revisionId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  sourceSnapshotVersion: z.string().min(1),
  payloadKind: z.enum(['text_summary', 'artifact_version']),
  summaryText: z.string().min(1),
  summarySha256: z.string().regex(SHA256_HEX_RE),
  artifactId: z.uuid().nullable(),
  artifactVersion: z.number().int().positive().nullable(),
  artifactFileName: z.string().min(1).nullable(),
  artifactSha256: z.string().regex(SHA256_HEX_RE).nullable(),
  artifactBytes: z.number().int().nonnegative().nullable(),
  artifactKind: z.enum(['draft', 'report', 'checklist', 'table']).nullable(),
  sourceRefs: z.array(z.string().min(1)).min(1),
  destinationChatId: z.string().min(1),
  destinationRouteId: z.string().min(1),
  destinationAppId: z.string().min(1),
  destinationFeishuTenantId: z.string().min(1),
  requesterMemberId: z.string().min(1).nullable(),
  requesterPersonKey: z.string().min(1),
  designatedApprovers: z.array(designatedApproverRefSchema).min(1),
  state: projectPublicationStateSchema,
  expiresAt: z.iso.datetime(),
  decidedAt: z.iso.datetime().nullable(),
  decidedByMemberId: z.string().min(1).nullable(),
  decidedByPersonKey: z.string().min(1).nullable(),
  decisionSurface: z.enum(['desktop_broker', 'feishu_card']).nullable(),
  decisionReason: z.string().max(512).nullable(),
  approval: projectPublicationApprovalSchema.nullable().optional(),
  feishuCard: feishuCardRefSchema.nullable(),
  sendAttempts: z.number().int().nonnegative(),
  lastAttemptAt: z.iso.datetime().nullable(),
  sentAt: z.iso.datetime().nullable(),
  platformMessageId: z.string().min(1).nullable(),
  denialCode: projectPublicationDenialCodeSchema.nullable(),
  lastError: z.string().max(512).nullable(),
  settlement: settlementRecordSchema.nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
}).strict()

/** Durable project publication record. */
export type CloudProjectPublicationRecord = z.infer<typeof cloudProjectPublicationRecordSchema>

const consumedCardCallbackSchema = z.object({
  callbackEventId: z.string().min(1),
  publicationId: z.uuid(),
  consumedAt: z.iso.datetime(),
}).strict()

/** Redacted administrative audit entry for project publication lifecycle actions. */
export const projectPublicationAuditEntrySchema = z.object({
  id: z.string().min(1),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  publicationId: z.string().min(1),
  taskId: z.string().min(1),
  revisionId: z.string().min(1),
  actorMemberId: z.string().min(1).nullable(),
  actorPersonKey: z.string().min(1).nullable(),
  surface: z.enum(['desktop_broker', 'feishu_card', 'cli_request', 'system_dispatch']),
  action: z.enum(['request', 'approve', 'reject', 'dispatch', 'suspend', 'suppress', 'reconcile', 'expire']),
  outcome: z.enum(['allowed', 'denied', 'sent', 'uncertain', 'failed']),
  reasonCode: z.string().min(1).nullable(),
  destinationChatId: z.string().min(1),
  platformMessageId: z.string().min(1).nullable(),
  at: z.iso.datetime(),
}).strict()

/** Redacted audit record (omits summary text, prompts, and credentials). */
export type ProjectPublicationAuditEntry = z.infer<typeof projectPublicationAuditEntrySchema>

/** Versioned storage domain specification for `im_cloud_project_publications`. */
export const cloudProjectPublicationsDomainSpec = defineDomain({
  name: CLOUD_PROJECT_PUBLICATIONS_DOMAIN_NAME,
  version: CLOUD_PROJECT_PUBLICATIONS_SCHEMA_VERSION,
  tables: {
    publications: domainTable<string, CloudProjectPublicationRecord>(cloudProjectPublicationRecordSchema),
    consumed_callbacks: domainTable<string, z.infer<typeof consumedCardCallbackSchema>>(consumedCardCallbackSchema),
    audit_log: domainTable<string, ProjectPublicationAuditEntry>(projectPublicationAuditEntrySchema),
  },
})

/** Outbound group sender callback injected by the tenant runtime / ingress notification bridge. */
export interface ProjectPublicationOutboundSender {
  sendApprovedPublication(input: {
    readonly publicationId: string
    readonly idempotencyKey: string
    readonly appId: string
    readonly feishuTenantId: string
    readonly destinationChatId: string
    readonly text: string
    readonly summarySha256: string
    readonly taskId: string
    readonly revisionId: string
    readonly artifactId: string | null
    readonly artifactVersion: number | null
    readonly artifactSha256: string | null
  }): Promise<TextPublicationSendOutcome>
}

/** Optional live group membership observation reader scoped to `(appId, feishuTenantId, chatId)`. */
export interface GroupAudienceObservationReader {
  getGroupObservation(input: {
    readonly appId: string
    readonly feishuTenantId: string
    readonly chatId: string
  }): GroupMembershipObservation | undefined
}

/** Optional live group membership refresher querying ingress immediately before exposure or dispatch. */
export interface GroupAudienceRefresher {
  refreshGroupObservation(input: {
    readonly appId: string
    readonly feishuTenantId: string
    readonly chatId: string
  }): Promise<GroupMembershipObservation>
}

/** Optional best-effort Feishu approval card publisher targeting a designated manager's verified private DM. */
export interface ProjectPublicationApprovalCardSender {
  sendApprovalCard(input: {
    readonly publicationId: string
    readonly idempotencyKey: string
    readonly appId: string
    readonly feishuTenantId: string
    readonly approver: VerifiedPerson
    readonly approverMemberId: string
    readonly card: Readonly<Record<string, unknown>>
  }): Promise<{ readonly chatId: string; readonly openMessageId: string } | null>
}

/** Optional verified private DM ownership checker used by the Feishu card confirmation surface. */
export interface ManagerPrivateDmVerifier {
  verifyPrivateDm(input: {
    readonly person: VerifiedPerson
    readonly chatId: string
  }): boolean
}

/** Input for registering a renewed disclosure or explicit audience release review in the single inbox. */
export interface CloudProjectDisclosureReviewInput {
  readonly approvalId: string
  readonly tenantId: string
  readonly projectCode: string
  readonly destinationProjectCode?: string | null | undefined
  readonly boundDigest: string
  readonly destinationAudienceScope: PublicationAudienceScope
  readonly sourcePath?: string | null | undefined
  readonly reason?: string | null | undefined
}

/**
 * Delegate attached by `CloudProjectWorkspaceService` so the single manager review inbox
 * validates live handoff/disclosure eligibility at challenge time and commits the durable
 * workspace review state inside `decideByEnrolledManager`.
 */
export interface CloudProjectWorkspaceReviewDelegate {
  verifyInboxReviewEligible(
    managerDevice: AuthenticatedOrgDevice,
    input: {
      readonly record: CloudProjectPublicationRecord
      readonly action: 'approve' | 'reject'
    },
  ): Promise<void>
  commitInboxReviewDecision(
    managerDevice: AuthenticatedOrgDevice,
    input: {
      readonly record: CloudProjectPublicationRecord
      readonly decision: 'approve' | 'reject'
      readonly reason?: string | undefined
    },
  ): Promise<{
    readonly approvedAudienceMemberKeys: readonly string[]
  }>
}

/**
 * Determine whether a durable publication record is a manifest `v6` project-workspace review item
 * (`handoff:<handoffId>` or `disclosure:<approvalId>`) routed through the single manager inbox.
 *
 * @param record - Durable publication record or minimal object carrying `deliveryKey`.
 * @returns True when `deliveryKey` starts with `handoff:` or `disclosure:`.
 */
export function isProjectWorkspaceReviewRecord(record: Pick<CloudProjectPublicationRecord, 'deliveryKey'>): boolean {
  return record.deliveryKey.startsWith('handoff:') || record.deliveryKey.startsWith('disclosure:')
}

/** Default TTL for single-use action-bound project publication confirmation challenges (2 minutes). */
export const DEFAULT_PROJECT_PUBLICATION_CHALLENGE_TTL_MS = 120_000

/** Action-bound Feishu Card 2.0 callback value for Phase B cloud project publications. */
export const cloudProjectPublicationCardActionSchema = z.object({
  kind: z.literal('cloud_project_publication_approval'),
  publicationId: z.uuid(),
  taskId: z.string().min(1),
  revisionId: z.string().min(1),
  destinationChatId: z.string().min(1),
  bindingDigest: z.string().regex(SHA256_HEX_RE),
  decision: z.enum(['approve', 'reject']),
  summarySha256: z.string().regex(SHA256_HEX_RE).optional(),
  artifactId: z.uuid().nullable().optional(),
  artifactVersion: z.number().int().positive().nullable().optional(),
  artifactSha256: z.string().regex(SHA256_HEX_RE).nullable().optional(),
}).strict()

/** Parsed Phase B cloud project publication Feishu card callback action value. */
export type CloudProjectPublicationCardActionValue = z.infer<typeof cloudProjectPublicationCardActionSchema>

/**
 * Determine whether an untrusted Feishu card action value belongs to Phase B cloud project publications.
 *
 * @param value - Untrusted `action.value` object from Feishu card callback.
 * @returns True when `kind === 'cloud_project_publication_approval'`.
 */
export function isCloudProjectPublicationCardAction(value: unknown): boolean {
  return typeof value === 'object'
    && value !== null
    && 'kind' in value
    && (value as { readonly kind?: unknown }).kind === 'cloud_project_publication_approval'
}

/**
 * Build a bounded Feishu Card 2.0 approval prompt for a designated manager's private DM.
 *
 * @param record - Pending durable project publication record.
 * @returns Bounded Card 2.0 JSON payload with pinned approve/reject buttons.
 */
export function buildCloudProjectPublicationApprovalCard(
  record: CloudProjectPublicationRecord,
): Readonly<Record<string, unknown>> {
  const preview = record.summaryText.length > 400
    ? `${record.summaryText.slice(0, 400)}…`
    : record.summaryText
  const materialLine = record.payloadKind === 'artifact_version' && record.artifactFileName && record.artifactVersion
    ? `交付物：${record.artifactFileName} (v${record.artifactVersion}, sha256:${record.artifactSha256?.slice(0, 12) ?? ''})`
    : `文本摘要 (sha256:${record.summarySha256.slice(0, 12)})`
  const baseValue = {
    kind: 'cloud_project_publication_approval' as const,
    publicationId: record.publicationId,
    taskId: record.taskId,
    revisionId: record.revisionId,
    destinationChatId: record.destinationChatId,
    bindingDigest: record.bindingDigest,
    summarySha256: record.summarySha256,
    ...(record.artifactId !== null ? { artifactId: record.artifactId } : {}),
    ...(record.artifactVersion !== null ? { artifactVersion: record.artifactVersion } : {}),
    ...(record.artifactSha256 !== null ? { artifactSha256: record.artifactSha256 } : {}),
  }
  return {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: false },
    header: {
      template: 'blue',
      title: { tag: 'plain_text', content: '项目成果群发布审批确认' },
    },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: [
            `**项目**：${record.projectCode} · **任务**：${record.taskId}`,
            `**版本**：${record.revisionId} · **目标群**：${record.destinationChatId}`,
            `**发布内容**：${materialLine}`,
            `**可核验来源**：${record.sourceRefs.join(', ')}`,
            `**绑定摘要**：\`${record.bindingDigest.slice(0, 16)}\``,
            '',
            preview,
          ].join('\n'),
        },
        {
          tag: 'column_set',
          columns: [
            {
              tag: 'column',
              width: 'auto',
              elements: [{
                tag: 'button',
                type: 'primary',
                text: { tag: 'plain_text', content: '批准并发送到群' },
                value: { ...baseValue, decision: 'approve' },
              }],
            },
            {
              tag: 'column',
              width: 'auto',
              elements: [{
                tag: 'button',
                type: 'danger',
                text: { tag: 'plain_text', content: '拒绝发布' },
                value: { ...baseValue, decision: 'reject' },
              }],
            },
          ],
        },
      ],
    },
  }
}

/** Server-verifiable Ed25519/P-256 device proof bound to one single-use confirmation challenge and exact action. */
export const projectPublicationActionProofSchema = z.object({
  deviceId: z.uuid(),
  challengeId: z.uuid(),
  signatureBase64: z.string().min(16).max(1024),
}).strict()

/** Action-bound cryptographic device proof for project publication decide/reconcile operations. */
export type ProjectPublicationActionProof = z.infer<typeof projectPublicationActionProofSchema>

/** Server-issued single-use confirmation challenge returned by `/v1/org/project-publications/challenge`. */
export interface ProjectPublicationActionChallenge {
  readonly challengeId: string
  readonly deviceId: string
  readonly nonce: string
  readonly expiresAt: string
  readonly proofPayload: string
}

/** Input accepted when requesting a single-use action-bound project publication confirmation challenge. */
export interface IssueProjectPublicationChallengeInput {
  readonly publicationId: string
  readonly action: 'approve' | 'reject' | 'reconcile'
  readonly expectedTaskId: string
  readonly expectedRevisionId: string
  readonly expectedDestinationChatId: string
  readonly expectedBindingDigest: string
  readonly expectedSummarySha256?: string | undefined
  readonly expectedArtifactId?: string | null | undefined
  readonly expectedArtifactVersion?: number | null | undefined
  readonly expectedArtifactSha256?: string | null | undefined
  readonly reconcileOutcome?: 'confirmed_sent' | 'confirmed_not_sent_retry' | 'confirmed_not_sent_cancel' | undefined
  readonly platformMessageId?: string | null | undefined
}

/**
 * Derive the canonical signing payload for one server-verifiable project publication action challenge.
 *
 * @param fields - Actor, device, publication, pinning, action, reconciliation, and challenge nonce fields.
 * @returns Canonical UTF-8 payload string signed by the enrolled device's registered private key.
 */
export function computeProjectPublicationActionProofPayload(fields: {
  readonly tenantId: string
  readonly projectCode: string
  readonly publicationId: string
  readonly taskId: string
  readonly revisionId: string
  readonly destinationChatId: string
  readonly bindingDigest: string
  readonly summarySha256: string
  readonly artifactId: string | null
  readonly artifactVersion: number | null
  readonly artifactSha256: string | null
  readonly actorMemberId: string
  readonly actorDeviceId: string
  readonly action: 'approve' | 'reject' | 'reconcile'
  readonly reconcileOutcome: 'confirmed_sent' | 'confirmed_not_sent_retry' | 'confirmed_not_sent_cancel' | null
  readonly platformMessageId: string | null
  readonly challengeId: string
  readonly nonce: string
}): string {
  return JSON.stringify([
    'octopus-project-pub-action-proof-v1',
    fields.tenantId,
    fields.projectCode,
    fields.publicationId,
    fields.taskId,
    fields.revisionId,
    fields.destinationChatId,
    fields.bindingDigest,
    fields.summarySha256,
    fields.artifactId,
    fields.artifactVersion,
    fields.artifactSha256,
    fields.actorMemberId,
    fields.actorDeviceId,
    fields.action,
    fields.reconcileOutcome,
    fields.platformMessageId,
    fields.challengeId,
    fields.nonce,
  ])
}

/** Configuration bounds for {@link CloudProjectPublicationService}. */
export interface CloudProjectPublicationOptions {
  readonly approvalTtlMs?: number | undefined
  readonly challengeTtlMs?: number | undefined
  readonly maxSummaryBytes?: number | undefined
  readonly audienceMaxAgeMs?: number | undefined
  readonly now?: (() => Date) | undefined
}

/** Typed failure thrown by {@link CloudProjectPublicationService}. */
export class CloudProjectPublicationError extends Error {
  /**
   * @param code - Closed denial code.
   * @param statusCode - Suggested HTTP status code (`400`, `403`, `404`, `409`).
   * @param message - Safe diagnostic explanation.
   * @param record - Optional durable publication record reflecting updated state.
   */
  constructor(
    readonly code: ProjectPublicationDenialCode,
    readonly statusCode: number,
    message: string,
    readonly record?: CloudProjectPublicationRecord,
  ) {
    super(message)
    this.name = 'CloudProjectPublicationError'
  }
}

/** Authorized view of one cloud task returned to an enrolled device. */
export interface AuthorizedCloudTaskView {
  readonly taskId: string
  readonly deliveryKey: string
  readonly tenantId: string
  readonly projectCode: string
  readonly employeeId: string
  readonly revisionId: string
  readonly generation: number
  readonly snapshotVersion: string
  readonly title: string
  readonly originAudience: 'private' | 'group'
  readonly boundGroupChatId: string | null
  readonly recipientPolicy: CloudTaskProgressRecord['recipientPolicy']
  readonly executionStatus: CloudTaskProgressRecord['executionStatus']
  readonly deliveryStatus: CloudTaskProgressRecord['deliveryStatus']
  readonly deliveryChannel: CloudTaskProgressRecord['deliveryChannel']
  readonly deliveryReceiptKind: CloudTaskProgressRecord['deliveryReceiptKind']
  readonly recipientConfirmedAt: string | null
  readonly clarificationStatus: CloudTaskProgressRecord['clarificationStatus']
  readonly pendingClarificationId: string | null
  readonly workflowRunId: string | null
  readonly workflowStep: string | null
  readonly workflowState: CloudTaskProgressRecord['workflowState']
  readonly deliveryMessageId: string | null
  readonly deliveryDestination: string | null
  readonly resultText: string | null
  readonly resultSha256: string | null
  readonly sourceRefs: readonly string[]
  readonly hasPrivateAttachments: boolean
  readonly accessMode: 'owner_private' | 'approved_group'
  readonly attachments: readonly PublicTaskAttachmentView[]
  readonly artifacts: readonly PublicArtifactVersionView[]
  readonly createdAt: string
  readonly updatedAt: string
  readonly completedAt: string | null
}

/** Request payload for submitting a private-to-group project publication request. */
export interface SubmitProjectPublicationInput {
  readonly clientRequestId: string
  readonly taskId: string
  readonly destinationChatId: string
  readonly payloadKind: 'text_summary' | 'artifact_version'
  readonly summaryText?: string | undefined
  readonly artifactId?: string | undefined
  readonly artifactVersion?: number | undefined
}

/** Request payload for a designated manager approving or rejecting via enrolled device + native broker. */
export interface DecideProjectPublicationInput {
  readonly publicationId: string
  readonly decision: 'approve' | 'reject'
  readonly expectedTaskId: string
  readonly expectedRevisionId: string
  readonly expectedDestinationChatId: string
  readonly expectedBindingDigest: string
  readonly expectedSummarySha256?: string | undefined
  readonly expectedArtifactId?: string | null | undefined
  readonly expectedArtifactVersion?: number | null | undefined
  readonly expectedArtifactSha256?: string | null | undefined
  readonly reason?: string | undefined
  readonly autoDispatch?: boolean | undefined
  readonly actionProof?: ProjectPublicationActionProof | undefined
}

/** Input for an authenticated Feishu interactive card confirmation callback. */
export interface FeishuCardProjectPublicationDecisionInput {
  readonly callbackEventId: string
  readonly publicationId: string
  readonly decision: 'approve' | 'reject'
  readonly actor: VerifiedPerson
  readonly chatId: string
  readonly chatKind: 'dm' | 'group'
  readonly openMessageId: string
  readonly expectedTaskId: string
  readonly expectedRevisionId: string
  readonly expectedDestinationChatId: string
  readonly expectedBindingDigest: string
  readonly expectedSummarySha256?: string | undefined
  readonly expectedArtifactId?: string | null | undefined
  readonly expectedArtifactVersion?: number | null | undefined
  readonly expectedArtifactSha256?: string | null | undefined
  readonly reason?: string | undefined
  readonly autoDispatch?: boolean | undefined
}

/** Input for reconciling an uncertain delivery or re-checking a suspended publication. */
export interface ReconcileProjectPublicationInput {
  readonly publicationId: string
  readonly outcome: 'confirmed_sent' | 'confirmed_not_sent_retry' | 'confirmed_not_sent_cancel'
  readonly reason: string
  readonly platformMessageId?: string | null | undefined
  readonly expectedTaskId?: string | undefined
  readonly expectedRevisionId?: string | undefined
  readonly expectedDestinationChatId?: string | undefined
  readonly expectedBindingDigest?: string | undefined
  readonly expectedSummarySha256?: string | undefined
  readonly expectedArtifactId?: string | null | undefined
  readonly expectedArtifactVersion?: number | null | undefined
  readonly expectedArtifactSha256?: string | null | undefined
  readonly actionProof?: ProjectPublicationActionProof | undefined
}

/**
 * Derive the canonical cryptographic binding digest pinning a project publication request
 * to exact task, revision, snapshot, destination, payload, and source references.
 *
 * @param fields - Immutable binding components.
 * @returns 64-character lowercase SHA-256 hex digest.
 */
export function computeProjectPublicationBindingDigest(fields: {
  readonly tenantId: string
  readonly projectCode: string
  readonly taskId: string
  readonly revisionId: string
  readonly sourceSnapshotVersion: string
  readonly destinationChatId: string
  readonly payloadKind: 'text_summary' | 'artifact_version'
  readonly summarySha256: string
  readonly artifactId: string | null
  readonly artifactVersion: number | null
  readonly artifactSha256: string | null
  readonly sourceRefs: readonly string[]
}): string {
  const canonical = JSON.stringify([
    'octopus-project-pub-v1',
    fields.tenantId,
    fields.projectCode,
    fields.taskId,
    fields.revisionId,
    fields.sourceSnapshotVersion,
    fields.destinationChatId,
    fields.payloadKind,
    fields.summarySha256,
    fields.artifactId,
    fields.artifactVersion,
    fields.artifactSha256,
    [...fields.sourceRefs],
  ])
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

function derivePublicationIdempotencyKey(bindingDigest: string): string {
  return `ppub-${bindingDigest.slice(0, 40)}`
}

/**
 * Canonicalize an authoritative group membership list into a sorted, deduplicated
 * array of non-empty member keys for order-independent comparison.
 *
 * @param members - Raw group member person keys.
 * @returns Sorted unique non-empty member keys.
 */
export function canonicalizeGroupAudienceMembers(members: readonly string[]): readonly string[] {
  return [...new Set(members.filter(member => member.trim().length > 0))].sort()
}

/**
 * Derive the canonical SHA-256 digest over an already-canonicalized group audience member list.
 *
 * @param canonicalMembers - Sorted unique non-empty group member person keys.
 * @returns 64-character lowercase SHA-256 hex digest.
 */
export function computeApprovedAudienceDigest(canonicalMembers: readonly string[]): string {
  return createHash('sha256')
    .update(JSON.stringify(['octopus-project-pub-audience-v1', ...canonicalMembers]), 'utf8')
    .digest('hex')
}

function hashText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function matchesPerson(a: VerifiedPerson, b: VerifiedPerson): boolean {
  return a.appId === b.appId
    && a.tenantId === b.tenantId
    && a.family === b.family
    && a.value === b.value
}

function isRevisionRevokedOrUnavailable(revision: DeploymentRevisionRecord | undefined): boolean {
  if (!revision) return true
  return (revision.revokedAt !== undefined && revision.revokedAt !== null) || revision.status === 'failed'
}

function deriveApprovedGroupTitle(summaryText: string): string {
  const firstLine = summaryText
    .split(/\r?\n/u)
    .map(line => line.trim())
    .find(line => line.length > 0) ?? 'Approved group publication'
  return firstLine.length > 120 ? `${firstLine.slice(0, 119)}…` : firstLine
}

interface StoredActionChallenge {
  readonly challengeId: string
  readonly nonce: string
  readonly expiresAt: string
  readonly proofPayload: string
  readonly tenantId: string
  readonly projectCode: string
  readonly publicationId: string
  readonly taskId: string
  readonly revisionId: string
  readonly destinationChatId: string
  readonly bindingDigest: string
  readonly summarySha256: string
  readonly artifactId: string | null
  readonly artifactVersion: number | null
  readonly artifactSha256: string | null
  readonly actorMemberId: string
  readonly actorDeviceId: string
  readonly action: 'approve' | 'reject' | 'reconcile'
  readonly reconcileOutcome: 'confirmed_sent' | 'confirmed_not_sent_retry' | 'confirmed_not_sent_cancel' | null
  readonly platformMessageId: string | null
}

const MAX_ACTIVE_ACTION_CHALLENGES = 512
const MAX_CONSUMED_ACTION_CHALLENGES = 2048

function normalizeSendError(error: unknown): TextPublicationSendOutcome {
  if (error instanceof FeishuAmbiguousTimeoutError) {
    return { kind: 'uncertain', error: error.message }
  }
  if (error instanceof FeishuOutboundError) {
    return { kind: 'definite_failure', retryable: error.code === 429, error: error.message, code: error.code }
  }
  return {
    kind: 'uncertain',
    error: `Unexpected outbound error; delivery status is uncertain: ${error instanceof Error ? error.message : String(error)}`,
  }
}

/**
 * Distinct project-owner publication and enrolled-device progress/artifact authorization service.
 */
export class CloudProjectPublicationService {
  private readonly publicationsTable: KvTable<string, CloudProjectPublicationRecord>
  private readonly consumedCallbacksTable: KvTable<string, z.infer<typeof consumedCardCallbackSchema>>
  private readonly auditLogTable: KvTable<string, ProjectPublicationAuditEntry>
  private readonly approvalTtlMs: number
  private readonly challengeTtlMs: number
  private readonly maxSummaryBytes: number
  private readonly audienceMaxAgeMs: number
  private readonly now: () => Date
  private readonly observations = new Map<string, GroupMembershipObservation>()
  private readonly actionChallenges = new Map<string, StoredActionChallenge>()
  private readonly consumedChallengeIds = new Set<string>()
  private sender: ProjectPublicationOutboundSender | undefined
  private dmVerifier: ManagerPrivateDmVerifier | undefined
  private audienceRefresher: GroupAudienceRefresher | undefined
  private approvalCardSender: ProjectPublicationApprovalCardSender | undefined
  private dingTalkOwnerResolver: ((memberId: string, projectCode: string) => readonly string[]) | undefined
  private cloudConnectorService: CloudConnectorService | undefined
  private projectWorkspaceDelegate: CloudProjectWorkspaceReviewDelegate | undefined
  private serialTail: Promise<unknown> = Promise.resolve()

  /**
   * @param domain - Open `im_cloud_project_publications` storage domain.
   * @param deploymentStore - Cloud deployment & organization membership authority.
   * @param artifactStore - Immutable artifact and task progress store.
   * @param audienceReader - Optional live group membership observation reader.
   * @param options - Validated TTL, summary size, and audience freshness settings.
   */
  constructor(
    domain: Domain<typeof cloudProjectPublicationsDomainSpec>,
    private readonly deploymentStore: CloudDeploymentStore,
    private readonly artifactStore: CloudArtifactStore,
    private readonly audienceReader?: GroupAudienceObservationReader,
    options: CloudProjectPublicationOptions = {},
  ) {
    this.publicationsTable = domain.table('publications')
    this.consumedCallbacksTable = domain.table('consumed_callbacks')
    this.auditLogTable = domain.table('audit_log')
    this.approvalTtlMs = options.approvalTtlMs ?? DEFAULT_PROJECT_PUBLICATION_TTL_MS
    this.challengeTtlMs = options.challengeTtlMs ?? DEFAULT_PROJECT_PUBLICATION_CHALLENGE_TTL_MS
    this.maxSummaryBytes = options.maxSummaryBytes ?? DEFAULT_MAX_PROJECT_PUBLICATION_SUMMARY_BYTES
    this.audienceMaxAgeMs = options.audienceMaxAgeMs ?? DEFAULT_PROJECT_PUBLICATION_AUDIENCE_MAX_AGE_MS
    this.now = options.now ?? (() => new Date())
  }

  /**
   * Attach or replace the outbound group sender used when dispatching approved project publications.
   *
   * @param sender - Outbound sender returning exact `platformMessageId`, deterministic failure, or uncertain outcome.
   */
  attachOutboundSender(sender: ProjectPublicationOutboundSender | undefined): void {
    this.sender = sender
  }

  /**
   * Attach an optional verified private DM ownership checker for the Feishu card confirmation surface.
   *
   * @param verifier - Verifier confirming a chat ID is the designated manager's active private DM.
   */
  attachManagerDmVerifier(verifier: ManagerPrivateDmVerifier | undefined): void {
    this.dmVerifier = verifier
  }

  /**
   * Attach Phase D connector service so private-to-group publications recheck live recipient
   * readability of every referenced Feishu Base record before approval and dispatch.
   *
   * @param connectorService - Durable Phase D connector service.
   */
  attachCloudConnectorService(connectorService: CloudConnectorService | undefined): void {
    this.cloudConnectorService = connectorService
  }

  /**
   * Attach a live resolver returning active non-revoked DingTalk `personKey` values bound to an
   * organization member on a project, enabling DingTalk-owned task owners to observe their own
   * task execution/delivery state from Desktop and CLI without requiring a Feishu identity.
   *
   * @param resolver - Live DingTalk participant key resolver.
   */
  attachDingTalkOwnerResolver(
    resolver: ((memberId: string, projectCode: string) => readonly string[]) | undefined,
  ): void {
    this.dingTalkOwnerResolver = resolver
  }

  /**
   * Attach an optional live group-membership refresher invoked over ingress route IPC before
   * group exposure or actual outbound dispatch.
   *
   * @param refresher - Live group observation fetcher, or undefined to clear.
   */
  attachAudienceRefresher(refresher: GroupAudienceRefresher | undefined): void {
    this.audienceRefresher = refresher
  }

  /**
   * Attach an optional best-effort Feishu approval card publisher targeting a designated manager's
   * verified private DM when new publication requests are submitted.
   *
   * @param sender - Approval card sender, or undefined to clear.
   */
  attachApprovalCardSender(sender: ProjectPublicationApprovalCardSender | undefined): void {
    this.approvalCardSender = sender
  }

  /**
   * Attach or replace the `CloudProjectWorkspaceService` delegate responsible for live validation
   * and durable commit of `handoff:*` and `disclosure:*` items in this single manager inbox.
   *
   * @param delegate - Project workspace review delegate, or undefined to clear.
   */
  attachProjectWorkspaceReviewDelegate(delegate: CloudProjectWorkspaceReviewDelegate | undefined): void {
    this.projectWorkspaceDelegate = delegate
  }

  /**
   * Return the durable cloud artifact store bound to this publication service so the sibling
   * project workspace service can enforce private task deliverable disclosure ceilings.
   *
   * @returns Bound {@link CloudArtifactStore}.
   */
  getArtifactStore(): CloudArtifactStore {
    return this.artifactStore
  }

  /**
   * Store a fresh authoritative Feishu group membership observation scoped to `(appId, feishuTenantId, chatId)`.
   *
   * @param input - App ID, Feishu tenant ID, group chat ID, and authoritative observation from ingress.
   */
  recordGroupObservation(input: {
    readonly appId: string
    readonly feishuTenantId: string
    readonly chatId: string
    readonly observation: GroupMembershipObservation
  }): void {
    const key = `${input.appId}\0${input.feishuTenantId}\0${input.chatId}`
    this.observations.set(key, input.observation)
  }

  /**
   * Clear a cached group observation (for example, when a route is disabled or released).
   *
   * @param appId - Feishu App ID.
   * @param feishuTenantId - Feishu tenant key.
   * @param chatId - Bound group chat ID.
   */
  clearGroupObservation(appId: string, feishuTenantId: string, chatId: string): void {
    this.observations.delete(`${appId}\0${feishuTenantId}\0${chatId}`)
  }

  private getScopedObservation(appId: string, feishuTenantId: string, chatId: string): GroupMembershipObservation | undefined {
    const fromReader = this.audienceReader?.getGroupObservation({ appId, feishuTenantId, chatId })
    const fromLocal = this.observations.get(`${appId}\0${feishuTenantId}\0${chatId}`)
    if (fromReader && fromLocal) {
      return Date.parse(fromReader.observedAt) >= Date.parse(fromLocal.observedAt) ? fromReader : fromLocal
    }
    return fromReader ?? fromLocal
  }

  /**
   * Resolve an active enrolled member's verified, non-revoked Feishu identities for a project.
   * Fails closed if the member is removed, lacks project access, or has a revoked Feishu binding.
   *
   * @param device - Authenticated enrolled organization device.
   * @param projectCode - Target project code.
   * @returns Verified active Feishu person identities owned by `device.memberId`.
   */
  resolveVerifiedFeishuPersonsForMember(
    device: AuthenticatedOrgDevice,
    projectCode: string,
  ): readonly VerifiedPerson[] {
    if (!device.authorizedProjects.includes(projectCode)) return []
    const member = this.deploymentStore.getOrgMember(device.memberId)
    if (
      !member
      || member.status !== 'active'
      || member.removedAt !== null
      || !member.authorizedProjects.includes(projectCode)
      || this.deploymentStore.hasAllDevicesRevoked(device.memberId)
    ) {
      return []
    }
    const found: VerifiedPerson[] = []
    const seen = new Set<string>()
    const pushIfActive = (person: VerifiedPerson) => {
      if (this.deploymentStore.hasRevokedParticipantGrant(projectCode, {
        provider: person.provider,
        appId: person.appId,
        tenantId: person.tenantId,
        senderId: person.value,
        senderFamily: person.family,
      })) {
        return
      }
      const key = personKey(person)
      if (!seen.has(key)) {
        seen.add(key)
        found.push(person)
      }
    }
    if (member.feishuPerson) {
      pushIfActive(member.feishuPerson)
    }
    for (const grant of this.deploymentStore.listFeishuParticipantGrants({ projectCode, status: 'active' })) {
      if (grant.memberId === device.memberId || (member.feishuPerson && matchesPerson(grant.person, member.feishuPerson))) {
        pushIfActive(grant.person)
      }
    }
    return found
  }

  private isPersonLinkedToRemovedOrDeviceRevokedMember(projectCode: string, person: VerifiedPerson): boolean {
    const allMembers = this.deploymentStore.listAllOrgMembers()
    for (const member of allMembers) {
      if (member.feishuPerson && matchesPerson(member.feishuPerson, person)) {
        if (member.status !== 'active' || member.removedAt !== null) return true
        if (this.deploymentStore.hasAllDevicesRevoked(member.memberId)) return true
      }
    }
    const grants = this.deploymentStore.listFeishuParticipantGrants({ projectCode })
    for (const grant of grants) {
      if (!matchesPerson(grant.person, person) || grant.memberId === null) continue
      const member = this.deploymentStore.getOrgMember(grant.memberId)
      if (!member || member.status !== 'active' || member.removedAt !== null) return true
      if (this.deploymentStore.hasAllDevicesRevoked(member.memberId)) return true
    }
    return false
  }

  private resolveEffectiveAudienceScope(
    revision: DeploymentRevisionRecord,
    deliveryKey?: string,
  ): PublicationAudienceScope {
    const pinned = deliveryKey !== undefined ? this.deploymentStore.getPinnedDelivery(deliveryKey) : undefined
    const generationRecord = pinned !== undefined ? this.deploymentStore.getGenerationRecord(pinned.generation) : undefined
    return pinned?.audienceScope
      ?? generationRecord?.audienceScope
      ?? revision.audienceScope
      ?? ((revision.manifest?.desiredAudience.readers.length ?? 0) > 0
        || (revision.manifest?.desiredAudience.approvers.length ?? 0) > 0
        ? 'narrow'
        : 'project_members')
  }

  private resolveDesignatedApproversForRevision(
    revision: DeploymentRevisionRecord,
    route: BoundFeishuGroupRoute,
  ): readonly {
    readonly person: VerifiedPerson
    readonly personKey: string
    readonly resolvedMemberId: string | null
  }[] {
    const rawApprovers: readonly VerifiedPerson[] = revision.manifest !== null
      ? revision.manifest.desiredAudience.approvers
      : route.approvers
    const members = this.deploymentStore.listActiveOrgMembers()
    const grants = this.deploymentStore.listFeishuParticipantGrants({ projectCode: revision.projectCode, status: 'active' })
    const out: Array<{ readonly person: VerifiedPerson; readonly personKey: string; readonly resolvedMemberId: string | null }> = []
    const seen = new Set<string>()

    for (const approver of rawApprovers) {
      if (approver.appId !== route.appId || approver.tenantId !== route.feishuTenantId) continue
      if (this.deploymentStore.hasRevokedParticipantGrant(revision.projectCode, {
        provider: approver.provider,
        appId: approver.appId,
        tenantId: approver.tenantId,
        senderId: approver.value,
        senderFamily: approver.family,
      })) continue
      if (this.isPersonLinkedToRemovedOrDeviceRevokedMember(revision.projectCode, approver)) continue
      const key = personKey(approver)
      if (seen.has(key)) continue
      seen.add(key)
      let resolvedMemberId: string | null = null
      const matchingGrant = grants.find(g => matchesPerson(g.person, approver) && g.memberId !== null)
      if (matchingGrant?.memberId) {
        const linked = members.find(
          m => m.memberId === matchingGrant.memberId
            && m.authorizedProjects.includes(revision.projectCode)
            && !this.deploymentStore.hasAllDevicesRevoked(m.memberId),
        )
        if (linked) resolvedMemberId = linked.memberId
      }
      if (resolvedMemberId === null) {
        const linked = members.find(
          m => m.authorizedProjects.includes(revision.projectCode)
            && !this.deploymentStore.hasAllDevicesRevoked(m.memberId)
            && m.feishuPerson !== null
            && m.feishuPerson !== undefined
            && matchesPerson(m.feishuPerson, approver),
        )
        if (linked) resolvedMemberId = linked.memberId
      }
      out.push({ person: approver, personKey: key, resolvedMemberId })
    }
    return out
  }

  private isMemberDesignatedManagerFor(
    device: AuthenticatedOrgDevice,
    projectCode: string,
    revision: DeploymentRevisionRecord,
    route: BoundFeishuGroupRoute,
  ):
    | { readonly ok: true; readonly person: VerifiedPerson; readonly personKey: string }
    | { readonly ok: false; readonly code: ProjectPublicationDenialCode; readonly reason: string } {
    const member = this.deploymentStore.getOrgMember(device.memberId)
    if (
      !member
      || member.status !== 'active'
      || member.removedAt !== null
      || !member.authorizedProjects.includes(projectCode)
      || this.deploymentStore.hasAllDevicesRevoked(device.memberId)
    ) {
      return { ok: false, code: 'UNAUTHORIZED_MEMBER', reason: 'Caller is not an active authorized member of this project' }
    }
    const verifiedPersons = this.resolveVerifiedFeishuPersonsForMember(device, projectCode)
    if (verifiedPersons.length === 0) {
      return {
        ok: false,
        code: 'MISSING_VERIFIED_FEISHU_BINDING',
        reason: 'Caller does not have an active verified Feishu identity binding for this project',
      }
    }
    const approvers = this.resolveDesignatedApproversForRevision(revision, route)
    for (const person of verifiedPersons) {
      const matched = approvers.find(candidate => matchesPerson(candidate.person, person))
      if (matched) {
        return { ok: true, person, personKey: matched.personKey }
      }
    }
    const resolverDecision = this.deploymentStore.getAuthorizationResolver().authorizeProjectManager({
      caller: {
        kind: 'device',
        tenantId: device.tenantId,
        memberId: device.memberId,
        deviceId: device.deviceId,
        verifiedPerson: verifiedPersons[0],
        isHostAdmin: device.role === 'admin',
      },
      projectCode,
      revisionId: revision.revisionId,
    })
    if (resolverDecision.allowed && verifiedPersons[0] !== undefined) {
      return { ok: true, person: verifiedPersons[0], personKey: personKey(verifiedPersons[0]) }
    }
    return {
      ok: false,
      code: 'NOT_DESIGNATED_MANAGER',
      reason: resolverDecision.allowed
        ? 'Caller is not a designated Feishu approver for this published revision and bound group'
        : resolverDecision.reason,
    }
  }

  private effectiveGroupGrantKeys(
    revision: DeploymentRevisionRecord,
    route?: BoundFeishuGroupRoute,
    deliveryKey?: string,
  ): readonly string[] {
    const audienceScope = this.resolveEffectiveAudienceScope(revision, deliveryKey)
    const keys = new Set<string>()
    const manifestAudience = revision.manifest?.desiredAudience
    const publishedAllowlist = manifestAudience
      ? [...manifestAudience.readers, ...manifestAudience.approvers]
      : [...(route?.approvers ?? [])]
    const addIfActive = (person: VerifiedPerson) => {
      if (this.deploymentStore.hasRevokedParticipantGrant(revision.projectCode, {
        provider: person.provider,
        appId: person.appId,
        tenantId: person.tenantId,
        senderId: person.value,
        senderFamily: person.family,
      })) return
      if (this.isPersonLinkedToRemovedOrDeviceRevokedMember(revision.projectCode, person)) return
      keys.add(personKey(person))
    }

    for (const person of publishedAllowlist) {
      addIfActive(person)
    }

    if (audienceScope === 'narrow') {
      // Narrow audience fails closed when allowlist is empty (no fallback to arbitrary participant grants).
      return [...keys]
    }

    if (audienceScope === 'project_members') {
      for (const grant of this.deploymentStore.listFeishuParticipantGrants({ projectCode: revision.projectCode, status: 'active' })) {
        addIfActive(grant.person)
      }
      for (const member of this.deploymentStore.listActiveOrgMembers()) {
        if (!member.authorizedProjects.includes(revision.projectCode) || !member.feishuPerson) continue
        if (this.deploymentStore.hasAllDevicesRevoked(member.memberId)) continue
        addIfActive(member.feishuPerson)
      }
      return [...keys]
    }

    // organization_wide
    for (const grant of this.deploymentStore.listFeishuParticipantGrants({ status: 'active' })) {
      addIfActive(grant.person)
    }
    for (const member of this.deploymentStore.listActiveOrgMembers()) {
      if (!member.feishuPerson || this.deploymentStore.hasAllDevicesRevoked(member.memberId)) continue
      addIfActive(member.feishuPerson)
    }
    return [...keys]
  }

  private async evaluateGroupExposureChecks(input: {
    readonly projectCode: string
    readonly revisionId: string
    readonly destinationChatId: string
    readonly sourceRefs: readonly string[]
    readonly hasPrivateAttachments: boolean
    readonly deliveryKey?: string | undefined
    readonly taskId?: string | undefined
    readonly forceRefreshAudience?: boolean | undefined
    readonly requestAudienceCache?: Map<string, GroupMembershipObservation> | undefined
    readonly connectorCheckCaller?: {
      readonly memberId: string
      readonly personKeys: ReadonlySet<string>
    } | undefined
  }): Promise<
    | {
      readonly ok: true
      readonly revision: DeploymentRevisionRecord
      readonly route: BoundFeishuGroupRoute
      readonly observation: GroupMembershipObservation
      readonly grantKeys: readonly string[]
    }
    | {
      readonly ok: false
      readonly code: ProjectPublicationDenialCode
      readonly reason: string
      readonly suspend?: boolean | undefined
    }
  > {
    const revision = this.deploymentStore.getRevision(input.revisionId)
    if (!revision || revision.projectCode !== input.projectCode) {
      return { ok: false, code: 'REVISION_REVOKED', reason: `Revision '${input.revisionId}' was not found for project '${input.projectCode}'` }
    }
    if (isRevisionRevokedOrUnavailable(revision)) {
      return { ok: false, code: 'REVISION_REVOKED', reason: `Revision '${input.revisionId}' was revoked or is no longer active` }
    }
    const activeRev = this.deploymentStore.currentActiveRevision()
    if (activeRev.status === 'failed') {
      return { ok: false, code: 'REVISION_REVOKED', reason: 'Active tenant revision is unavailable' }
    }

    const route = this.deploymentStore.listBoundGroupRoutes().find(
      candidate => candidate.chatId === input.destinationChatId
        && candidate.projectCode === input.projectCode
        && candidate.enabled
        && candidate.disabledAt === null,
    )
    if (!route) {
      return {
        ok: false,
        code: 'DESTINATION_NOT_BOUND',
        reason: `Destination group '${input.destinationChatId}' is not an active bound route for project '${input.projectCode}'`,
      }
    }
    if (!route.groupReadable) {
      return {
        ok: false,
        code: 'DESTINATION_NOT_GROUP_READABLE',
        reason: `Bound group '${input.destinationChatId}' is not approved for group-readable project material`,
      }
    }

    // Readable-source evidence check: fail closed when missing, private-attachment-tainted, or outside groupReadableFiles.
    if (input.hasPrivateAttachments || input.sourceRefs.some(ref => ref.startsWith('attachment:'))) {
      return {
        ok: false,
        code: 'SOURCE_UNREADABLE',
        reason: 'Output cites private inbound attachments that cannot be exposed to the destination group',
      }
    }

    // Unified disclosure policy check for `direct_publication` route before group exposure.
    const hasPersonalConnectorRef = input.sourceRefs.some(ref => ref.startsWith('personal_connector:'))
    const exposureDigest = createHash('sha256')
      .update(JSON.stringify([input.projectCode, input.revisionId, input.destinationChatId, ...input.sourceRefs]))
      .digest('hex')
    const disclosureCheck = evaluateDisclosurePolicy({
      route: 'direct_publication',
      contentDigest: exposureDigest,
      destinationProjectCode: input.projectCode,
      destinationAudienceScope: 'project_members',
      metadata: {
        origin: hasPersonalConnectorRef ? 'personal_connector' : 'published_employee_output',
        containsPersonalConnectorOutput: hasPersonalConnectorRef,
        locallyModifiedContinuation: false,
        sourceAudienceScope: 'project_members',
        sourceOrigins: [{ projectCode: input.projectCode, audienceScope: 'project_members' }],
        sourceDigests: [],
      },
    })
    if (!disclosureCheck.allowed) {
      return {
        ok: false,
        code: 'SOURCE_UNREADABLE',
        reason: disclosureCheck.reason,
      }
    }
    if (input.sourceRefs.length === 0) {
      return {
        ok: false,
        code: 'SOURCE_EVIDENCE_MISSING',
        reason: 'Group exposure is held because verified readable-source evidence is missing',
      }
    }
    if (!revision.snapshotPath) {
      return {
        ok: false,
        code: 'SOURCE_EVIDENCE_MISSING',
        reason: 'Pinned snapshot path is missing; readable-source evidence cannot be verified',
      }
    }
    const connectorRefs = input.sourceRefs.filter(ref => ref.startsWith('connector:'))
    const fileRefs = input.sourceRefs.filter(ref => !ref.startsWith('connector:'))
    if (fileRefs.length > 0) {
      const manifest = await readSnapshotManifest(revision.snapshotPath)
      if (!manifest || !manifest.groupReadable) {
        return {
          ok: false,
          code: 'SOURCE_UNREADABLE',
          reason: 'Pinned snapshot is not approved for group reading',
        }
      }
      const allowedGroupFiles = new Set<string>(
        manifest.groupReadableFiles !== undefined
          ? manifest.groupReadableFiles
          : (revision.manifest?.files.filter(f => f.groupReadable).map(f => f.relativePath) ?? []),
      )
      const unreadable = fileRefs.filter(ref => !allowedGroupFiles.has(ref))
      if (unreadable.length > 0) {
        return {
          ok: false,
          code: 'SOURCE_UNREADABLE',
          reason: `Destination group members cannot read cited source(s): ${unreadable.join(', ')}`,
        }
      }
    } else if (revision.manifest !== null && !revision.manifest.desiredAudience.groupReadable) {
      return {
        ok: false,
        code: 'SOURCE_UNREADABLE',
        reason: 'Pinned revision is not approved for group reading',
      }
    }

    // Complete fresh group membership check scoped strictly to (appId, feishuTenantId, chatId).
    const scopedFeishuTenantId = route.feishuTenantId ?? route.tenantId
    const routeCacheKey = `${route.appId}\0${scopedFeishuTenantId}\0${route.chatId}`
    const nowMs = this.now().getTime()
    let observation: GroupMembershipObservation | undefined
    const cachedForRequest = input.requestAudienceCache?.get(routeCacheKey)
    if (cachedForRequest !== undefined) {
      observation = cachedForRequest
    } else if (this.audienceRefresher !== undefined && input.forceRefreshAudience === true) {
      try {
        const refreshed = await this.audienceRefresher.refreshGroupObservation({
          appId: route.appId,
          feishuTenantId: scopedFeishuTenantId,
          chatId: route.chatId,
        })
        this.recordGroupObservation({
          appId: route.appId,
          feishuTenantId: scopedFeishuTenantId,
          chatId: route.chatId,
          observation: refreshed,
        })
        observation = refreshed
      } catch {
        observation = { complete: false, members: [], observedAt: new Date(nowMs).toISOString() }
        this.recordGroupObservation({
          appId: route.appId,
          feishuTenantId: scopedFeishuTenantId,
          chatId: route.chatId,
          observation,
        })
      }
      input.requestAudienceCache?.set(routeCacheKey, observation)
    } else {
      observation = this.getScopedObservation(route.appId, scopedFeishuTenantId, route.chatId)
      const isStaleOrMissing = !observation
        || !Number.isFinite(Date.parse(observation.observedAt))
        || nowMs - Date.parse(observation.observedAt) > this.audienceMaxAgeMs
      if (this.audienceRefresher !== undefined && isStaleOrMissing) {
        try {
          const refreshed = await this.audienceRefresher.refreshGroupObservation({
            appId: route.appId,
            feishuTenantId: scopedFeishuTenantId,
            chatId: route.chatId,
          })
          this.recordGroupObservation({
            appId: route.appId,
            feishuTenantId: scopedFeishuTenantId,
            chatId: route.chatId,
            observation: refreshed,
          })
          observation = refreshed
        } catch {
          observation = { complete: false, members: [], observedAt: new Date(nowMs).toISOString() }
          this.recordGroupObservation({
            appId: route.appId,
            feishuTenantId: scopedFeishuTenantId,
            chatId: route.chatId,
            observation,
          })
        }
      }
      if (observation !== undefined) {
        input.requestAudienceCache?.set(routeCacheKey, observation)
      }
    }
    if (!observation) {
      return {
        ok: false,
        code: 'AUDIENCE_UNRESOLVED',
        reason: 'Group membership observation is unavailable for this bound group route',
      }
    }
    const grantKeys = this.effectiveGroupGrantKeys(revision, route, input.deliveryKey)
    const access = assessGroupAudience(
      composeGroupAudience(observation, true),
      grantKeys,
      this.now().getTime(),
      this.audienceMaxAgeMs,
    )
    if (!access.ok) {
      const code: ProjectPublicationDenialCode = access.reason.includes('lacks a current project grant')
        ? 'AUDIENCE_UNGRANTED_MEMBER'
        : 'AUDIENCE_UNRESOLVED'
      return { ok: false, code, reason: access.reason }
    }

    const storedTaskConnectorRefs = this.cloudConnectorService !== undefined
      ? [
        ...(input.deliveryKey !== undefined ? this.cloudConnectorService.listTaskRecordRefs({ deliveryKey: input.deliveryKey }) : []),
        ...(input.taskId !== undefined ? this.cloudConnectorService.listTaskRecordRefs({ taskId: input.taskId }) : []),
      ]
      : []
    if (connectorRefs.length > 0 || storedTaskConnectorRefs.length > 0) {
      if (this.cloudConnectorService === undefined || revision.manifest === null) {
        return {
          ok: false,
          code: 'SOURCE_UNREADABLE',
          reason: 'Phase D connector service is unavailable to verify referenced Feishu Base records for group access',
        }
      }
      const liveMembers = canonicalizeGroupAudienceMembers(observation.members)
      const caller = input.connectorCheckCaller
      const recipients = caller !== undefined
        ? liveMembers
          .filter(pk => caller.personKeys.has(pk))
          .map(pk => ({ memberId: caller.memberId, personKey: pk }))
        : liveMembers.map(pk => ({ memberId: null, personKey: pk }))
      const connectorVerdict = await this.cloudConnectorService.verifyTaskRecordRefsForDelivery({
        ...(input.deliveryKey !== undefined ? { deliveryKey: input.deliveryKey } : {}),
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        revisionId: input.revisionId,
        employeeId: revision.manifest.target.id,
        projectCode: input.projectCode,
        audience: 'group',
        recipients,
        extraSourceRefs: connectorRefs,
      })
      if (!connectorVerdict.allowed) {
        return {
          ok: false,
          code: 'SOURCE_UNREADABLE',
          reason: connectorVerdict.reason,
          suspend: connectorVerdict.code === 'CONNECTOR_RECORD_UNVERIFIABLE'
            || connectorVerdict.code === 'RECIPIENT_SCOPE_UNVERIFIABLE',
        }
      }
    }

    return { ok: true, revision, route, observation, grantKeys }
  }

  private verifyPersonNotRevoked(projectCode: string, targetPersonKey: string): boolean {
    const activeGrants = this.deploymentStore.listFeishuParticipantGrants({ projectCode, status: 'active' })
    const revokedGrants = this.deploymentStore.listFeishuParticipantGrants({ projectCode, status: 'revoked' })
    if (revokedGrants.some(g => personKey(g.person) === targetPersonKey)) return false
    for (const member of this.deploymentStore.listAllOrgMembers()) {
      if (member.feishuPerson && personKey(member.feishuPerson) === targetPersonKey) {
        if (member.status !== 'active' || member.removedAt !== null) return false
        if (this.deploymentStore.hasAllDevicesRevoked(member.memberId)) return false
      }
    }
    for (const grant of activeGrants) {
      if (personKey(grant.person) !== targetPersonKey) continue
      if (grant.memberId !== null) {
        const linked = this.deploymentStore.getOrgMember(grant.memberId)
        if (!linked || linked.status !== 'active' || linked.removedAt !== null) return false
        if (this.deploymentStore.hasAllDevicesRevoked(linked.memberId)) return false
      }
      return true
    }
    for (const member of this.deploymentStore.listActiveOrgMembers()) {
      if (
        member.authorizedProjects.includes(projectCode)
        && !this.deploymentStore.hasAllDevicesRevoked(member.memberId)
        && member.feishuPerson
        && personKey(member.feishuPerson) === targetPersonKey
      ) {
        return true
      }
    }
    const activeRev = this.deploymentStore.currentActiveRevision()
    if (!isRevisionRevokedOrUnavailable(activeRev) && activeRev.manifest !== null && activeRev.projectCode === projectCode) {
      const listed = [...activeRev.manifest.desiredAudience.readers, ...activeRev.manifest.desiredAudience.approvers]
      if (listed.some(p => personKey(p) === targetPersonKey)) {
        return true
      }
    }
    return false
  }

  private verifyImmutableBindingIntegrity(record: CloudProjectPublicationRecord): boolean {
    if (isProjectWorkspaceReviewRecord(record)) {
      return SHA256_HEX_RE.test(record.bindingDigest) && record.summarySha256 === record.bindingDigest
    }
    if (hashText(record.summaryText) !== record.summarySha256) return false
    const expectedBindingDigest = computeProjectPublicationBindingDigest({
      tenantId: record.tenantId,
      projectCode: record.projectCode,
      taskId: record.taskId,
      revisionId: record.revisionId,
      sourceSnapshotVersion: record.sourceSnapshotVersion,
      destinationChatId: record.destinationChatId,
      payloadKind: record.payloadKind,
      summarySha256: record.summarySha256,
      artifactId: record.artifactId,
      artifactVersion: record.artifactVersion,
      artifactSha256: record.artifactSha256,
      sourceRefs: record.sourceRefs,
    })
    return expectedBindingDigest === record.bindingDigest
  }

  private hasMatchingApproveAudit(record: CloudProjectPublicationRecord): boolean {
    let sawApprove = false
    for (const [, entry] of this.auditLogTable.entries()) {
      if (entry.publicationId !== record.publicationId) continue
      if (entry.action === 'reject' && entry.outcome === 'allowed') return false
      if (
        entry.action === 'approve'
        && entry.outcome === 'allowed'
        && entry.tenantId === record.tenantId
        && entry.projectCode === record.projectCode
        && entry.taskId === record.taskId
        && entry.revisionId === record.revisionId
        && entry.destinationChatId === record.destinationChatId
        && entry.actorPersonKey !== null
        && entry.actorPersonKey === record.decidedByPersonKey
        && entry.actorMemberId !== null
        && entry.actorMemberId === record.decidedByMemberId
        && entry.surface === record.decisionSurface
      ) {
        sawApprove = true
      }
    }
    return sawApprove
  }

  private verifyDurableApproval(record: CloudProjectPublicationRecord):
    | {
      readonly ok: true
      readonly approvedByMemberId: string
      readonly approvedByPersonKey: string
      readonly surface: 'desktop_broker' | 'feishu_card'
      readonly approvedAt: string
      readonly approvedAudienceMemberKeys: readonly string[] | null
      readonly legacyRecord: boolean
    }
    | {
      readonly ok: false
      readonly reason: string
      readonly isUnapproved: boolean
    } {
    if (record.approval !== undefined && record.approval !== null) {
      const a = record.approval
      if (!this.verifyImmutableBindingIntegrity(record)) {
        return {
          ok: false,
          reason: 'Stored publication content or binding digest failed integrity verification',
          isUnapproved: false,
        }
      }
      if (
        a.bindingDigest !== record.bindingDigest
        || a.taskId !== record.taskId
        || a.revisionId !== record.revisionId
        || a.destinationChatId !== record.destinationChatId
        || a.destinationRouteId !== record.destinationRouteId
        || a.payloadKind !== record.payloadKind
        || a.summarySha256 !== record.summarySha256
        || a.artifactId !== record.artifactId
        || a.artifactVersion !== record.artifactVersion
        || a.artifactSha256 !== record.artifactSha256
      ) {
        return {
          ok: false,
          reason: 'Recorded manager approval does not match the exact immutable publication binding',
          isUnapproved: false,
        }
      }
      if (
        record.decidedAt !== a.approvedAt
        || record.decidedByMemberId !== a.approvedByMemberId
        || record.decidedByPersonKey !== a.approvedByPersonKey
        || record.decisionSurface !== a.surface
        || !Number.isFinite(Date.parse(a.approvedAt))
      ) {
        return {
          ok: false,
          reason: 'Recorded manager approval actor metadata is inconsistent',
          isUnapproved: false,
        }
      }
      if (!record.designatedApprovers.some(approver => approver.personKey === a.approvedByPersonKey)) {
        return {
          ok: false,
          reason: 'Recorded approving actor is not a designated approver on this publication',
          isUnapproved: false,
        }
      }
      const canonical = canonicalizeGroupAudienceMembers(a.approvedAudienceMemberKeys)
      if (
        canonical.length === 0
        || canonical.length !== a.approvedAudienceMemberKeys.length
        || canonical.some((key, index) => key !== a.approvedAudienceMemberKeys[index])
        || computeApprovedAudienceDigest(canonical) !== a.approvedAudienceDigest
      ) {
        return {
          ok: false,
          reason: 'Recorded approved group audience failed canonical digest verification',
          isUnapproved: false,
        }
      }
      return {
        ok: true,
        approvedByMemberId: a.approvedByMemberId,
        approvedByPersonKey: a.approvedByPersonKey,
        surface: a.surface,
        approvedAt: a.approvedAt,
        approvedAudienceMemberKeys: canonical,
        legacyRecord: false,
      }
    }

    if (record.approval === null) {
      return {
        ok: false,
        reason: 'Publication has no recorded affirmative manager approval',
        isUnapproved: true,
      }
    }

    // Pre-existing v1 record (`approval === undefined`): never infer approval from `state` alone.
    if (
      record.decidedAt === null
      || record.decidedByMemberId === null
      || record.decidedByPersonKey === null
      || record.decisionSurface === null
      || !Number.isFinite(Date.parse(record.decidedAt))
    ) {
      return {
        ok: false,
        reason: 'Stored publication has no recorded approving manager',
        isUnapproved: true,
      }
    }
    if (!this.verifyImmutableBindingIntegrity(record)) {
      return {
        ok: false,
        reason: 'Stored legacy publication content or binding digest failed integrity verification',
        isUnapproved: false,
      }
    }
    if (!record.designatedApprovers.some(approver => approver.personKey === record.decidedByPersonKey)) {
      return {
        ok: false,
        reason: 'Stored deciding actor is not a designated approver on this publication',
        isUnapproved: false,
      }
    }
    if (!this.hasMatchingApproveAudit(record)) {
      return {
        ok: false,
        reason: 'Stored legacy publication lacks durable affirmative approval audit evidence',
        isUnapproved: true,
      }
    }
    return {
      ok: true,
      approvedByMemberId: record.decidedByMemberId,
      approvedByPersonKey: record.decidedByPersonKey,
      surface: record.decisionSurface,
      approvedAt: record.decidedAt,
      approvedAudienceMemberKeys: null,
      legacyRecord: true,
    }
  }

  private isLegacyPreApprovalSuspended(record: CloudProjectPublicationRecord): boolean {
    return record.state === 'suspended'
      && (record.approval === undefined || record.approval === null)
      && record.decidedAt === null
      && record.decidedByMemberId === null
      && record.decidedByPersonKey === null
      && record.decisionSurface === null
      && !this.hasMatchingApproveAudit(record)
  }

  private canAcceptManagerDecision(record: CloudProjectPublicationRecord): boolean {
    return record.state === 'pending_approval'
      || record.state === 'approval_suspended'
      || this.isLegacyPreApprovalSuspended(record)
  }

  private presentRecord(raw: CloudProjectPublicationRecord, nowMs: number): CloudProjectPublicationRecord {
    const baseState: ProjectPublicationState = this.isLegacyPreApprovalSuspended(raw)
      ? 'approval_suspended'
      : raw.state
    const effectiveState: ProjectPublicationState = (baseState === 'pending_approval' || baseState === 'approval_suspended')
      && Date.parse(raw.expiresAt) <= nowMs
      ? 'expired'
      : baseState
    return effectiveState === raw.state ? raw : { ...raw, state: effectiveState }
  }

  private async evaluateReadAccessDetailed(
    device: AuthenticatedOrgDevice,
    task: CloudTaskProgressRecord,
    artifact?: CloudArtifactVersionRecord,
    options: {
      readonly requireConfirmedPrivateDelivery?: boolean | undefined
      readonly forceRefreshAudience?: boolean | undefined
      readonly requestAudienceCache?: Map<string, GroupMembershipObservation> | undefined
    } = {},
  ): Promise<
    | {
      readonly allowed: true
      readonly accessMode: 'owner_private'
    }
    | {
      readonly allowed: true
      readonly accessMode: 'approved_group'
      readonly nativeGroupAuthorized: boolean
      readonly authorizedPublications: readonly CloudProjectPublicationRecord[]
    }
    | { readonly allowed: false; readonly code: ProjectPublicationDenialCode; readonly reason: string }
  > {
    const revision = this.deploymentStore.getRevision(task.revisionId)
    if (!revision || revision.projectCode !== task.projectCode || isRevisionRevokedOrUnavailable(revision)) {
      return { allowed: false, code: 'REVISION_REVOKED', reason: 'Task revision is unavailable or revoked' }
    }
    const liveDevice = this.deploymentStore.getOrgDevice(device.deviceId)
    if (!liveDevice || liveDevice.status !== 'active' || liveDevice.revokedAt !== null || liveDevice.memberId !== device.memberId) {
      return { allowed: false, code: 'UNAUTHORIZED_MEMBER', reason: 'Enrolled device has been revoked or does not match caller' }
    }
    const pinned = this.deploymentStore.getPinnedDelivery(task.deliveryKey)
    if (pinned !== undefined && (pinned.webCapabilityRevoked === true || pinned.projectCapabilityRevoked === true)) {
      return { allowed: false, code: 'REQUESTER_REVOKED', reason: 'Task access was suppressed after live capability or membership revocation' }
    }

    if (this.dingTalkOwnerResolver !== undefined && task.ownerPersonKey.startsWith('dingtalk:')) {
      const member = this.deploymentStore.listActiveOrgMembers().find(
        m => m.memberId === device.memberId && m.authorizedProjects.includes(task.projectCode),
      )
      if (!member) {
        return {
          allowed: false,
          code: 'ACCESS_DENIED',
          reason: 'Caller lacks an active project membership',
        }
      }
      const dtKeys = this.dingTalkOwnerResolver(device.memberId, task.projectCode)
      if (!dtKeys.includes(task.ownerPersonKey)) {
        return {
          allowed: false,
          code: 'REQUESTER_REVOKED',
          reason: 'Caller lacks an active non-revoked DingTalk participant grant owning this task',
        }
      }
      if (options.requireConfirmedPrivateDelivery === true && task.originAudience === 'private' && task.deliveryStatus !== 'sent') {
        return {
          allowed: false,
          code: 'PRIVATE_DELIVERY_UNCONFIRMED',
          reason: 'Private task detail or artifact download requires confirmed private delivery to the owner',
        }
      }
      const privateSourceRefs = artifact !== undefined
        ? [...new Set([...task.sourceRefs, ...artifact.sourceRefs])]
        : task.sourceRefs
      if (this.cloudConnectorService !== undefined) {
        const connectorVerdict = await this.cloudConnectorService.verifyTaskRecordRefsForDelivery({
          deliveryKey: task.deliveryKey,
          taskId: task.taskId,
          revisionId: task.revisionId,
          employeeId: task.employeeId,
          projectCode: task.projectCode,
          audience: 'private',
          recipients: [{ memberId: device.memberId, personKey: task.ownerPersonKey }],
          extraSourceRefs: privateSourceRefs,
        })
        if (!connectorVerdict.allowed) {
          return {
            allowed: false,
            code: 'SOURCE_UNREADABLE',
            reason: connectorVerdict.reason,
          }
        }
      } else if (privateSourceRefs.some(ref => ref.startsWith('connector:'))) {
        return {
          allowed: false,
          code: 'SOURCE_UNREADABLE',
          reason: 'Phase D connector service is unavailable to verify referenced records',
        }
      }
      return { allowed: true, accessMode: 'owner_private' }
    }

    const verifiedPersons = this.resolveVerifiedFeishuPersonsForMember(device, task.projectCode)
    if (verifiedPersons.length === 0) {
      return {
        allowed: false,
        code: 'ACCESS_DENIED',
        reason: 'Caller lacks an active project membership or verified Feishu identity',
      }
    }
    const callerKeys = new Set(verifiedPersons.map(p => personKey(p)))

    // Enforce published audienceScope (including narrow allowlist) for every read/download caller.
    const scopeGrantKeys = new Set(this.effectiveGroupGrantKeys(revision, undefined, task.deliveryKey))
    if (![...callerKeys].some(key => scopeGrantKeys.has(key))) {
      return {
        allowed: false,
        code: 'ACCESS_DENIED',
        reason: `Caller is not within published revision '${task.revisionId}' authorized audience scope`,
      }
    }

    // 1. Owner private path: matches exact task owner + live non-revoked grant + live connector readability.
    if (callerKeys.has(task.ownerPersonKey)) {
      if (!this.verifyPersonNotRevoked(task.projectCode, task.ownerPersonKey)) {
        return {
          allowed: false,
          code: 'REQUESTER_REVOKED',
          reason: 'Task owner grant or membership was revoked',
        }
      }
      if (options.requireConfirmedPrivateDelivery === true && task.originAudience === 'private' && task.deliveryStatus !== 'sent') {
        return {
          allowed: false,
          code: 'PRIVATE_DELIVERY_UNCONFIRMED',
          reason: 'Private task detail or artifact download requires confirmed private delivery to the owner',
        }
      }
      const ownerSourceRefs = artifact !== undefined
        ? [...new Set([...task.sourceRefs, ...artifact.sourceRefs])]
        : task.sourceRefs
      if (this.cloudConnectorService !== undefined) {
        const connectorVerdict = await this.cloudConnectorService.verifyTaskRecordRefsForDelivery({
          deliveryKey: task.deliveryKey,
          taskId: task.taskId,
          revisionId: task.revisionId,
          employeeId: task.employeeId,
          projectCode: task.projectCode,
          audience: task.originAudience,
          recipients: [{ memberId: device.memberId, personKey: task.ownerPersonKey }],
          extraSourceRefs: ownerSourceRefs,
        })
        if (!connectorVerdict.allowed) {
          return {
            allowed: false,
            code: 'SOURCE_UNREADABLE',
            reason: connectorVerdict.reason,
          }
        }
      } else if (ownerSourceRefs.some(ref => ref.startsWith('connector:'))) {
        return {
          allowed: false,
          code: 'SOURCE_UNREADABLE',
          reason: 'Phase D connector service is unavailable to verify referenced records',
        }
      }
      return { allowed: true, accessMode: 'owner_private' }
    }

    // 2. Group path: requires either exact recorded publication approval for this artifact's bytes
    //    OR a confirmed native group_reply task with verified group-readable sources, PLUS fresh complete
    //    group membership including the caller and all authorized members under live audienceScope.
    let nativeGroupAuthorized = false
    const authorizedPublications: CloudProjectPublicationRecord[] = []
    const callerConnectorCheck = { memberId: device.memberId, personKeys: callerKeys }

    if (artifact !== undefined) {
      if (
        artifact.originAudience === 'group'
        && task.originAudience === 'group'
        && task.recipientPolicy === 'group_reply'
        && task.deliveryStatus === 'sent'
        && artifact.boundGroupChatId !== null
      ) {
        const check = await this.evaluateGroupExposureChecks({
          projectCode: task.projectCode,
          revisionId: task.revisionId,
          destinationChatId: artifact.boundGroupChatId,
          sourceRefs: artifact.sourceRefs,
          hasPrivateAttachments: task.hasPrivateAttachments,
          deliveryKey: task.deliveryKey,
          taskId: task.taskId,
          forceRefreshAudience: options.forceRefreshAudience,
          requestAudienceCache: options.requestAudienceCache,
          connectorCheckCaller: callerConnectorCheck,
        })
        if (check.ok && check.observation.members.some(memberKey => callerKeys.has(memberKey))) {
          nativeGroupAuthorized = true
        }
      }
      for (const [, pub] of this.publicationsTable.entries()) {
        if (
          pub.taskId !== task.taskId
          || pub.state !== 'sent'
          || pub.payloadKind !== 'artifact_version'
          || pub.artifactId !== artifact.artifactId
          || pub.artifactVersion !== artifact.version
          || pub.artifactSha256 !== artifact.sha256
          || !artifact.approvedGroupChatIds.includes(pub.destinationChatId)
        ) {
          continue
        }
        const approvalCheck = this.verifyDurableApproval(pub)
        if (!approvalCheck.ok) continue
        if (
          approvalCheck.approvedAudienceMemberKeys !== null
          && !approvalCheck.approvedAudienceMemberKeys.some(memberKey => callerKeys.has(memberKey))
        ) {
          continue
        }
        const check = await this.evaluateGroupExposureChecks({
          projectCode: task.projectCode,
          revisionId: task.revisionId,
          destinationChatId: pub.destinationChatId,
          sourceRefs: artifact.sourceRefs.length > 0 ? artifact.sourceRefs : pub.sourceRefs,
          hasPrivateAttachments: task.hasPrivateAttachments,
          deliveryKey: task.deliveryKey,
          taskId: task.taskId,
          forceRefreshAudience: options.forceRefreshAudience,
          requestAudienceCache: options.requestAudienceCache,
          connectorCheckCaller: callerConnectorCheck,
        })
        if (check.ok && check.observation.members.some(memberKey => callerKeys.has(memberKey))) {
          authorizedPublications.push(pub)
        }
      }
    } else {
      if (
        task.originAudience === 'group'
        && task.recipientPolicy === 'group_reply'
        && task.deliveryStatus === 'sent'
        && task.boundGroupChatId !== null
      ) {
        const check = await this.evaluateGroupExposureChecks({
          projectCode: task.projectCode,
          revisionId: task.revisionId,
          destinationChatId: task.boundGroupChatId,
          sourceRefs: task.sourceRefs,
          hasPrivateAttachments: task.hasPrivateAttachments,
          deliveryKey: task.deliveryKey,
          taskId: task.taskId,
          forceRefreshAudience: options.forceRefreshAudience,
          requestAudienceCache: options.requestAudienceCache,
          connectorCheckCaller: callerConnectorCheck,
        })
        if (check.ok && check.observation.members.some(memberKey => callerKeys.has(memberKey))) {
          nativeGroupAuthorized = true
        }
      }
      for (const [, pub] of this.publicationsTable.entries()) {
        if (pub.taskId !== task.taskId || pub.state !== 'sent') continue
        const approvalCheck = this.verifyDurableApproval(pub)
        if (!approvalCheck.ok) continue
        if (
          approvalCheck.approvedAudienceMemberKeys !== null
          && !approvalCheck.approvedAudienceMemberKeys.some(memberKey => callerKeys.has(memberKey))
        ) {
          continue
        }
        const check = await this.evaluateGroupExposureChecks({
          projectCode: task.projectCode,
          revisionId: task.revisionId,
          destinationChatId: pub.destinationChatId,
          sourceRefs: pub.sourceRefs,
          hasPrivateAttachments: task.hasPrivateAttachments,
          deliveryKey: task.deliveryKey,
          taskId: task.taskId,
          forceRefreshAudience: options.forceRefreshAudience,
          requestAudienceCache: options.requestAudienceCache,
          connectorCheckCaller: callerConnectorCheck,
        })
        if (check.ok && check.observation.members.some(memberKey => callerKeys.has(memberKey))) {
          authorizedPublications.push(pub)
        }
      }
    }

    if (nativeGroupAuthorized || authorizedPublications.length > 0) {
      authorizedPublications.sort((a, b) => (b.sentAt ?? b.updatedAt).localeCompare(a.sentAt ?? a.updatedAt))
      return {
        allowed: true,
        accessMode: 'approved_group',
        nativeGroupAuthorized,
        authorizedPublications,
      }
    }

    return {
      allowed: false,
      code: 'ACCESS_DENIED',
      reason: 'Caller is neither the task owner nor an authorized current member of an approved destination group',
    }
  }

  /**
   * Evaluate live read/download authorization for one task or immutable artifact version
   * for an authenticated enrolled organization device.
   *
   * @param device - Authenticated enrolled device.
   * @param task - Target cloud task record.
   * @param artifact - Optional specific artifact version (checked for exact group approval).
   * @param options - Whether private detail/bytes are requested (requires confirmed private delivery).
   * @returns Allowed access mode or fail-closed denial.
   */
  async evaluateEnrolledDeviceReadAccess(
    device: AuthenticatedOrgDevice,
    task: CloudTaskProgressRecord,
    artifact?: CloudArtifactVersionRecord,
    options: {
      readonly requireConfirmedPrivateDelivery?: boolean | undefined
      readonly forceRefreshAudience?: boolean | undefined
    } = {},
  ): Promise<
    | { readonly allowed: true; readonly accessMode: 'owner_private' | 'approved_group' }
    | { readonly allowed: false; readonly code: ProjectPublicationDenialCode; readonly reason: string }
  > {
    const requestAudienceCache = new Map<string, GroupMembershipObservation>()
    const detailed = await this.evaluateReadAccessDetailed(device, task, artifact, {
      requireConfirmedPrivateDelivery: options.requireConfirmedPrivateDelivery,
      forceRefreshAudience: options.forceRefreshAudience ?? true,
      requestAudienceCache,
    })
    if (!detailed.allowed) return detailed
    return { allowed: true, accessMode: detailed.accessMode }
  }

  /**
   * List tasks authorized for an enrolled organization device, omitting unauthorized tasks,
   * private titles, private results, and unapproved artifacts.
   *
   * @param device - Authenticated enrolled device.
   * @param filter - Optional project filter.
   * @returns Authorized task progress views.
   */
  async listAuthorizedTasks(
    device: AuthenticatedOrgDevice,
    filter: { readonly projectCode?: string | undefined } = {},
  ): Promise<readonly AuthorizedCloudTaskView[]> {
    const out: AuthorizedCloudTaskView[] = []
    const requestAudienceCache = new Map<string, GroupMembershipObservation>()
    for (const task of this.artifactStore.listTasks()) {
      if (filter.projectCode && task.projectCode !== filter.projectCode) continue
      const auth = await this.evaluateReadAccessDetailed(device, task, undefined, {
        requireConfirmedPrivateDelivery: false,
        forceRefreshAudience: true,
        requestAudienceCache,
      })
      if (!auth.allowed) continue
      const view = await this.buildAuthorizedTaskView(device, task, auth, requestAudienceCache)
      out.push(view)
    }
    return out
  }

  /**
   * Read one task's progress, attachments metadata, and authorized artifacts for an enrolled device.
   *
   * @param device - Authenticated enrolled device.
   * @param taskId - Task identifier.
   * @returns Authorized task detail view.
   */
  async getAuthorizedTask(device: AuthenticatedOrgDevice, taskId: string): Promise<AuthorizedCloudTaskView> {
    const task = this.artifactStore.getTask(taskId)
    if (!task) {
      throw new CloudProjectPublicationError('TASK_NOT_FOUND', 404, `Task '${taskId}' was not found`)
    }
    const requestAudienceCache = new Map<string, GroupMembershipObservation>()
    const auth = await this.evaluateReadAccessDetailed(device, task, undefined, {
      requireConfirmedPrivateDelivery: false,
      forceRefreshAudience: true,
      requestAudienceCache,
    })
    await this.artifactStore.appendAudit({
      tenantId: task.tenantId,
      projectCode: task.projectCode,
      taskId: task.taskId,
      artifactId: null,
      version: null,
      actorMemberId: device.memberId,
      deviceId: device.deviceId,
      action: 'task_read',
      outcome: auth.allowed ? 'allowed' : 'denied',
      reasonCode: auth.allowed ? null : auth.code,
    })
    if (!auth.allowed) {
      throw new CloudProjectPublicationError(auth.code, 403, auth.reason)
    }
    return this.buildAuthorizedTaskView(device, task, auth, requestAudienceCache)
  }

  private async buildAuthorizedTaskView(
    device: AuthenticatedOrgDevice,
    task: CloudTaskProgressRecord,
    auth:
      | { readonly allowed: true; readonly accessMode: 'owner_private' }
      | {
        readonly allowed: true
        readonly accessMode: 'approved_group'
        readonly nativeGroupAuthorized: boolean
        readonly authorizedPublications: readonly CloudProjectPublicationRecord[]
      },
    requestAudienceCache?: Map<string, GroupMembershipObservation>,
  ): Promise<AuthorizedCloudTaskView> {
    const visibleArtifacts: PublicArtifactVersionView[] = []
    for (const artifact of this.artifactStore.listArtifactsForTask(task.taskId)) {
      const artAuth = await this.evaluateReadAccessDetailed(device, task, artifact, {
        requireConfirmedPrivateDelivery: true,
        forceRefreshAudience: true,
        requestAudienceCache,
      })
      if (artAuth.allowed) {
        visibleArtifacts.push(this.projectArtifactViewForAccess(artifact, artAuth))
      }
    }

    if (auth.accessMode === 'owner_private') {
      const allowPrivateDetail = task.originAudience !== 'private' || task.deliveryStatus === 'sent'
      const attachments = this.artifactStore
        .listAttachmentsForTask(task.taskId)
        .map(item => CloudArtifactStore.toPublicAttachmentView(item))
      return {
        taskId: task.taskId,
        deliveryKey: task.deliveryKey,
        tenantId: task.tenantId,
        projectCode: task.projectCode,
        employeeId: task.employeeId,
        revisionId: task.revisionId,
        generation: task.generation,
        snapshotVersion: task.snapshotVersion,
        title: task.title,
        originAudience: task.originAudience,
        boundGroupChatId: task.boundGroupChatId,
        recipientPolicy: task.recipientPolicy,
        executionStatus: task.executionStatus,
        deliveryStatus: task.deliveryStatus,
        deliveryChannel: task.deliveryChannel,
        deliveryReceiptKind: task.deliveryReceiptKind,
        recipientConfirmedAt: task.recipientConfirmedAt,
        clarificationStatus: task.clarificationStatus,
        pendingClarificationId: task.pendingClarificationId,
        workflowRunId: task.workflowRunId,
        workflowStep: task.workflowStep,
        workflowState: task.workflowState,
        deliveryMessageId: task.deliveryMessageId,
        deliveryDestination: task.deliveryDestination,
        resultText: allowPrivateDetail ? task.resultText : null,
        resultSha256: allowPrivateDetail ? task.resultSha256 : null,
        sourceRefs: task.sourceRefs,
        hasPrivateAttachments: task.hasPrivateAttachments,
        accessMode: 'owner_private',
        attachments,
        artifacts: visibleArtifacts,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        completedAt: task.completedAt,
      }
    }

    // Native group-origin task delivered to a bound group via group_reply.
    if (task.originAudience === 'group' && auth.nativeGroupAuthorized) {
      return {
        taskId: task.taskId,
        deliveryKey: task.deliveryKey,
        tenantId: task.tenantId,
        projectCode: task.projectCode,
        employeeId: task.employeeId,
        revisionId: task.revisionId,
        generation: task.generation,
        snapshotVersion: task.snapshotVersion,
        title: task.title,
        originAudience: task.originAudience,
        boundGroupChatId: task.boundGroupChatId,
        recipientPolicy: task.recipientPolicy,
        executionStatus: task.executionStatus,
        deliveryStatus: task.deliveryStatus,
        deliveryChannel: task.deliveryChannel,
        deliveryReceiptKind: task.deliveryReceiptKind,
        recipientConfirmedAt: task.recipientConfirmedAt,
        clarificationStatus: 'none',
        pendingClarificationId: null,
        workflowRunId: task.workflowRunId,
        workflowStep: task.workflowStep,
        workflowState: task.workflowState,
        deliveryMessageId: task.deliveryMessageId,
        deliveryDestination: task.deliveryDestination,
        resultText: task.resultText,
        resultSha256: task.resultSha256,
        sourceRefs: task.sourceRefs,
        hasPrivateAttachments: false,
        accessMode: 'approved_group',
        attachments: [],
        artifacts: visibleArtifacts,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        completedAt: task.completedAt,
      }
    }

    // Private-origin task projected strictly from approved, sent group publications:
    // never inherit private DM prompt (`task.title`), private DM reply (`task.resultText`),
    // private DM routing metadata, or unapproved source references.
    const latestPub = auth.authorizedPublications[0]
    const latestTextPub = auth.authorizedPublications.find(pub => pub.payloadKind === 'text_summary')
    const latestArtifactPub = auth.authorizedPublications.find(pub => pub.payloadKind === 'artifact_version')
    const latestApprovedArtifact = latestArtifactPub
      ? visibleArtifacts.find(a => a.artifactId === latestArtifactPub.artifactId && a.version === latestArtifactPub.artifactVersion)
      : visibleArtifacts[0]
    const projectedTitle = latestTextPub
      ? deriveApprovedGroupTitle(latestTextPub.summaryText)
      : (latestApprovedArtifact?.title
        ?? latestArtifactPub?.artifactFileName
        ?? (latestPub ? deriveApprovedGroupTitle(latestPub.summaryText) : 'Approved group publication'))
    const projectedSourceRefs = [...new Set([
      ...auth.authorizedPublications.flatMap(pub => pub.sourceRefs),
      ...visibleArtifacts.flatMap(art => art.sourceRefs),
    ])]
    return {
      taskId: task.taskId,
      deliveryKey: latestPub ? `approved-group:${latestPub.publicationId}` : `approved-group:${task.taskId}`,
      tenantId: task.tenantId,
      projectCode: task.projectCode,
      employeeId: task.employeeId,
      revisionId: task.revisionId,
      generation: task.generation,
      snapshotVersion: task.snapshotVersion,
      title: projectedTitle,
      originAudience: task.originAudience,
      boundGroupChatId: latestPub?.destinationChatId ?? task.boundGroupChatId,
      recipientPolicy: task.recipientPolicy,
      executionStatus: task.executionStatus,
      deliveryStatus: latestPub ? 'sent' : task.deliveryStatus,
      deliveryChannel: 'feishu',
      deliveryReceiptKind: latestPub?.platformMessageId ? 'platform_message_id' : (latestPub ? 'platform_accepted' : 'none'),
      recipientConfirmedAt: null,
      clarificationStatus: 'none',
      pendingClarificationId: null,
      workflowRunId: null,
      workflowStep: null,
      workflowState: null,
      deliveryMessageId: latestPub?.platformMessageId ?? null,
      deliveryDestination: latestPub?.destinationChatId ?? null,
      resultText: latestTextPub ? latestTextPub.summaryText : null,
      resultSha256: latestTextPub ? latestTextPub.summarySha256 : null,
      sourceRefs: projectedSourceRefs,
      hasPrivateAttachments: false,
      accessMode: 'approved_group',
      attachments: [],
      artifacts: visibleArtifacts,
      createdAt: task.createdAt,
      updatedAt: latestPub?.updatedAt ?? task.updatedAt,
      completedAt: task.completedAt,
    }
  }

  private projectArtifactViewForAccess(
    artifact: CloudArtifactVersionRecord,
    auth:
      | { readonly allowed: true; readonly accessMode: 'owner_private' }
      | {
        readonly allowed: true
        readonly accessMode: 'approved_group'
        readonly nativeGroupAuthorized: boolean
        readonly authorizedPublications: readonly CloudProjectPublicationRecord[]
      },
  ): PublicArtifactVersionView {
    const view = CloudArtifactStore.toPublicArtifactView(artifact)
    if (auth.accessMode === 'owner_private' || (artifact.originAudience === 'group' && auth.nativeGroupAuthorized)) {
      return view
    }
    const matchingPubs = auth.authorizedPublications.filter(
      pub => pub.payloadKind === 'artifact_version'
        && pub.artifactId === artifact.artifactId
        && pub.artifactVersion === artifact.version,
    )
    const primaryPub = matchingPubs[0] ?? auth.authorizedPublications[0]
    return {
      ...view,
      deliveryKey: primaryPub ? `approved-group:${primaryPub.publicationId}` : `approved-group:${artifact.artifactId}`,
      boundGroupChatId: primaryPub?.destinationChatId ?? view.boundGroupChatId,
      approvedGroupChatIds: matchingPubs.length > 0
        ? [...new Set(matchingPubs.map(pub => pub.destinationChatId))]
        : view.approvedGroupChatIds,
      approvedPublicationIds: matchingPubs.length > 0
        ? matchingPubs.map(pub => pub.publicationId)
        : view.approvedPublicationIds,
    }
  }

  /**
   * List immutable artifact versions authorized for an enrolled device.
   *
   * @param device - Authenticated enrolled device.
   * @param filter - Optional taskId or projectCode filter.
   * @returns Authorized public artifact views.
   */
  async listAuthorizedArtifacts(
    device: AuthenticatedOrgDevice,
    filter: { readonly taskId?: string | undefined; readonly projectCode?: string | undefined } = {},
  ): Promise<readonly PublicArtifactVersionView[]> {
    const candidates = filter.taskId
      ? this.artifactStore.listArtifactsForTask(filter.taskId)
      : this.artifactStore.listAllArtifacts()
    const visible: PublicArtifactVersionView[] = []
    const requestAudienceCache = new Map<string, GroupMembershipObservation>()
    for (const artifact of candidates) {
      if (filter.projectCode && artifact.projectCode !== filter.projectCode) continue
      const task = this.artifactStore.getTask(artifact.taskId)
      if (!task) continue
      const auth = await this.evaluateReadAccessDetailed(device, task, artifact, {
        requireConfirmedPrivateDelivery: true,
        forceRefreshAudience: true,
        requestAudienceCache,
      })
      if (auth.allowed) {
        visible.push(this.projectArtifactViewForAccess(artifact, auth))
      }
    }
    return visible
  }

  /**
   * Read one bounded, digest-verified chunk of an immutable artifact version after re-evaluating
   * live device, member, project, ownership, and fresh group-membership authorization on this exact read.
   *
   * @param device - Authenticated enrolled device.
   * @param input - Exact task, artifact version, expected SHA-256 digest, and chunk range.
   * @returns Bounded base64 chunk with digest metadata.
   */
  async readAuthorizedArtifactChunk(
    device: AuthenticatedOrgDevice,
    input: {
      readonly taskId: string
      readonly artifactId: string
      readonly version: number
      readonly expectedSha256: string
      readonly offset: number
      readonly length: number
    },
  ): Promise<ArtifactDownloadChunkResult> {
    const task = this.artifactStore.getTask(input.taskId)
    const artifact = this.artifactStore.getArtifactVersion(input.artifactId, input.version)
    if (!task || !artifact || artifact.taskId !== task.taskId) {
      throw new CloudProjectPublicationError(
        'ARTIFACT_NOT_FOUND',
        404,
        `Artifact '${input.artifactId}@v${input.version}' for task '${input.taskId}' was not found`,
      )
    }
    const auth = await this.evaluateEnrolledDeviceReadAccess(device, task, artifact, {
      requireConfirmedPrivateDelivery: true,
      forceRefreshAudience: true,
    })
    await this.artifactStore.appendAudit({
      tenantId: task.tenantId,
      projectCode: task.projectCode,
      taskId: task.taskId,
      artifactId: artifact.artifactId,
      version: artifact.version,
      actorMemberId: device.memberId,
      deviceId: device.deviceId,
      action: 'artifact_chunk',
      outcome: auth.allowed ? 'allowed' : 'denied',
      reasonCode: auth.allowed ? null : auth.code,
    })
    if (!auth.allowed) {
      throw new CloudProjectPublicationError(auth.code, 403, auth.reason)
    }
    return this.artifactStore.readVerifiedChunk({
      artifactId: input.artifactId,
      version: input.version,
      expectedSha256: input.expectedSha256,
      offset: input.offset,
      length: input.length,
    })
  }

  /**
   * Submit a private-to-group publication request as the task owner via enrolled device (Desktop or CLI).
   * Validates ownership, exact payload digest, bound group route, complete live audience, and
   * verified readable-source evidence before creating or deduplicating a `pending_approval` record.
   *
   * @param device - Authenticated enrolled organization device of the task owner.
   * @param input - Task, bound destination, and exact text or artifact version payload.
   * @param surface - Requesting surface for redacted audit trail.
   * @returns Created or deduplicated durable project publication record.
   */
  requestPublication(
    device: AuthenticatedOrgDevice,
    input: SubmitProjectPublicationInput,
    surface: 'desktop_broker' | 'cli_request' = 'desktop_broker',
  ): Promise<{ readonly record: CloudProjectPublicationRecord; readonly deduplicated: boolean }> {
    return this.serialized(async () => {
      const task = this.artifactStore.getTask(input.taskId)
      if (!task) {
        throw new CloudProjectPublicationError('TASK_NOT_FOUND', 404, `Task '${input.taskId}' was not found`)
      }
      if (task.executionStatus !== 'completed') {
        throw new CloudProjectPublicationError('TASK_NOT_COMPLETED', 409, `Task '${input.taskId}' is not completed`)
      }
      const verifiedPersons = this.resolveVerifiedFeishuPersonsForMember(device, task.projectCode)
      if (verifiedPersons.length === 0) {
        throw new CloudProjectPublicationError(
          'MISSING_VERIFIED_FEISHU_BINDING',
          403,
          'Caller lacks an active project membership or verified Feishu identity binding',
        )
      }
      const ownerPerson = verifiedPersons.find(p => personKey(p) === task.ownerPersonKey)
      if (!ownerPerson) {
        throw new CloudProjectPublicationError(
          'NOT_TASK_OWNER',
          403,
          'Only the task owner can request private-to-group publication of this task',
        )
      }

      let summaryText: string
      let artifact: CloudArtifactVersionRecord | undefined
      let sourceRefs: readonly string[] = task.sourceRefs

      if (input.payloadKind === 'artifact_version') {
        if (!input.artifactId || !input.artifactVersion) {
          throw new CloudProjectPublicationError(
            'ARTIFACT_NOT_FOUND',
            400,
            'artifactId and artifactVersion are required for artifact_version publication',
          )
        }
        artifact = this.artifactStore.getArtifactVersion(input.artifactId, input.artifactVersion)
        if (!artifact || artifact.taskId !== task.taskId) {
          throw new CloudProjectPublicationError(
            'ARTIFACT_NOT_FOUND',
            404,
            `Artifact '${input.artifactId}@v${input.artifactVersion}' does not belong to task '${task.taskId}'`,
          )
        }
        sourceRefs = artifact.sourceRefs.length > 0 ? artifact.sourceRefs : task.sourceRefs
        const rawCaption = input.summaryText?.trim()
          || `已批准成果发布：${artifact.title} (${artifact.fileName} ${artifact.versionLabel}, sha256:${artifact.sha256.slice(0, 12)})`
        summaryText = sanitizeOutboundText(rawCaption)
      } else {
        const rawText = input.summaryText ?? task.resultText ?? ''
        summaryText = sanitizeOutboundText(rawText)
        if (input.summaryText !== undefined && summaryText !== input.summaryText) {
          throw new CloudProjectPublicationError(
            'SUMMARY_INVALID',
            400,
            'Summary text must already be sanitized so approved bytes match outbound bytes',
          )
        }
      }

      if (summaryText.includes('\0') || summaryText.trim() === '') {
        throw new CloudProjectPublicationError('SUMMARY_INVALID', 400, 'Publication summary text cannot be empty')
      }
      if (Buffer.byteLength(summaryText, 'utf8') > this.maxSummaryBytes) {
        throw new CloudProjectPublicationError('SUMMARY_INVALID', 400, `Summary text exceeds ${this.maxSummaryBytes} bytes`)
      }

      const taskRevision = this.deploymentStore.getRevision(task.revisionId)
      if (!taskRevision || taskRevision.projectCode !== task.projectCode || isRevisionRevokedOrUnavailable(taskRevision)) {
        throw new CloudProjectPublicationError(
          'REVISION_REVOKED',
          403,
          `Revision '${task.revisionId}' was revoked or is no longer active`,
        )
      }

      const exposure = await this.evaluateGroupExposureChecks({
        projectCode: task.projectCode,
        revisionId: task.revisionId,
        destinationChatId: input.destinationChatId,
        sourceRefs,
        hasPrivateAttachments: task.hasPrivateAttachments,
        deliveryKey: task.deliveryKey,
        taskId: task.taskId,
        forceRefreshAudience: true,
      })
      if (!exposure.ok) {
        throw new CloudProjectPublicationError(exposure.code, 403, exposure.reason)
      }

      const approvers = this.resolveDesignatedApproversForRevision(exposure.revision, exposure.route)
      if (approvers.length === 0) {
        throw new CloudProjectPublicationError(
          'NOT_DESIGNATED_MANAGER',
          403,
          'Published revision declares no designated Feishu approvers for this bound group',
        )
      }

      const summarySha256 = hashText(summaryText)
      const bindingDigest = computeProjectPublicationBindingDigest({
        tenantId: task.tenantId,
        projectCode: task.projectCode,
        taskId: task.taskId,
        revisionId: task.revisionId,
        sourceSnapshotVersion: task.snapshotVersion,
        destinationChatId: exposure.route.chatId,
        payloadKind: input.payloadKind,
        summarySha256,
        artifactId: artifact?.artifactId ?? null,
        artifactVersion: artifact?.version ?? null,
        artifactSha256: artifact?.sha256 ?? null,
        sourceRefs,
      })

      const nowMs = this.now().getTime()
      const nowIso = new Date(nowMs).toISOString()

      // Idempotent deduplication by exact clientRequestId or active identical bindingDigest.
      for (const [, existingRaw] of this.publicationsTable.entries()) {
        const existing = this.presentRecord(existingRaw, nowMs)
        if (existing.clientRequestId === input.clientRequestId && existing.requesterPersonKey === task.ownerPersonKey) {
          if (existing.bindingDigest !== bindingDigest) {
            throw new CloudProjectPublicationError(
              'BINDING_MISMATCH',
              409,
              'clientRequestId was already used for a different publication payload',
              existing,
            )
          }
          return { record: existing, deduplicated: true }
        }
        if (
          existing.bindingDigest === bindingDigest
          && existing.requesterPersonKey === task.ownerPersonKey
          && (existing.state === 'pending_approval'
            || existing.state === 'approval_suspended'
            || existing.state === 'approved_queued'
            || existing.state === 'sending'
            || existing.state === 'sent')
          && Date.parse(existing.expiresAt) > nowMs
        ) {
          return { record: existing, deduplicated: true }
        }
      }

      const record: CloudProjectPublicationRecord = {
        publicationId: randomUUID(),
        clientRequestId: input.clientRequestId,
        bindingDigest,
        idempotencyKey: derivePublicationIdempotencyKey(bindingDigest),
        tenantId: task.tenantId,
        projectCode: task.projectCode,
        employeeId: task.employeeId,
        taskId: task.taskId,
        deliveryKey: task.deliveryKey,
        revisionId: task.revisionId,
        generation: task.generation,
        sourceSnapshotVersion: task.snapshotVersion,
        payloadKind: input.payloadKind,
        summaryText,
        summarySha256,
        artifactId: artifact?.artifactId ?? null,
        artifactVersion: artifact?.version ?? null,
        artifactFileName: artifact?.fileName ?? null,
        artifactSha256: artifact?.sha256 ?? null,
        artifactBytes: artifact?.bytes ?? null,
        artifactKind: artifact?.kind ?? null,
        sourceRefs: [...sourceRefs],
        destinationChatId: exposure.route.chatId,
        destinationRouteId: exposure.route.routeId,
        destinationAppId: exposure.route.appId,
        destinationFeishuTenantId: exposure.route.feishuTenantId ?? exposure.route.tenantId,
        requesterMemberId: device.memberId,
        requesterPersonKey: task.ownerPersonKey,
        designatedApprovers: approvers.map(a => ({
          personKey: a.personKey,
          appId: a.person.appId,
          tenantId: a.person.tenantId,
          family: a.person.family,
          value: a.person.value,
          resolvedMemberId: a.resolvedMemberId,
        })),
        state: 'pending_approval',
        expiresAt: new Date(nowMs + this.approvalTtlMs).toISOString(),
        decidedAt: null,
        decidedByMemberId: null,
        decidedByPersonKey: null,
        decisionSurface: null,
        decisionReason: null,
        approval: null,
        feishuCard: null,
        sendAttempts: 0,
        lastAttemptAt: null,
        sentAt: null,
        platformMessageId: null,
        denialCode: null,
        lastError: null,
        settlement: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      }
      let persistedRecord: CloudProjectPublicationRecord = record
      await this.publicationsTable.put(persistedRecord.publicationId, persistedRecord)
      await this.appendAudit({
        tenantId: persistedRecord.tenantId,
        projectCode: persistedRecord.projectCode,
        publicationId: persistedRecord.publicationId,
        taskId: persistedRecord.taskId,
        revisionId: persistedRecord.revisionId,
        actorMemberId: device.memberId,
        actorPersonKey: persistedRecord.requesterPersonKey,
        surface,
        action: 'request',
        outcome: 'allowed',
        reasonCode: null,
        destinationChatId: persistedRecord.destinationChatId,
        platformMessageId: null,
      })
      if (this.approvalCardSender !== undefined) {
        const card = buildCloudProjectPublicationApprovalCard(persistedRecord)
        for (const candidateApprover of approvers) {
          if (candidateApprover.resolvedMemberId === null) continue
          try {
            const sentCard = await this.approvalCardSender.sendApprovalCard({
              publicationId: persistedRecord.publicationId,
              idempotencyKey: `ppub-card-${persistedRecord.bindingDigest.slice(0, 32)}`,
              appId: persistedRecord.destinationAppId,
              feishuTenantId: persistedRecord.destinationFeishuTenantId,
              approver: candidateApprover.person,
              approverMemberId: candidateApprover.resolvedMemberId,
              card,
            })
            if (sentCard !== null && sentCard.chatId.trim() !== '' && sentCard.openMessageId.trim() !== '') {
              const cardIso = this.now().toISOString()
              persistedRecord = {
                ...persistedRecord,
                feishuCard: {
                  chatId: sentCard.chatId,
                  openMessageId: sentCard.openMessageId,
                  publishedAt: cardIso,
                },
                updatedAt: cardIso,
              }
              await this.publicationsTable.put(persistedRecord.publicationId, persistedRecord)
              break
            }
          } catch {
            // Best-effort additional confirmation surface; Desktop native confirmation remains fully functional.
          }
        }
      }
      return { record: persistedRecord, deduplicated: false }
    })
  }

  /**
   * Bind a published Feishu approval card message ID to a pending project publication so
   * Feishu card clicks can serve as an additional confirmation surface.
   *
   * @param input - Publication ID, verified manager DM chat ID, and Feishu open_message_id.
   * @returns Updated project publication record.
   */
  bindFeishuApprovalCard(input: {
    readonly publicationId: string
    readonly chatId: string
    readonly openMessageId: string
  }): Promise<CloudProjectPublicationRecord> {
    return this.serialized(async () => {
      const current = this.publicationsTable.get(input.publicationId)
      if (!current) {
        throw new CloudProjectPublicationError('PUBLICATION_NOT_FOUND', 404, `Publication '${input.publicationId}' was not found`)
      }
      if (!this.canAcceptManagerDecision(current)) {
        throw new CloudProjectPublicationError(
          'INVALID_STATE_TRANSITION',
          409,
          `Cannot bind approval card when publication is in state '${current.state}'`,
          this.presentRecord(current, this.now().getTime()),
        )
      }
      const nowIso = this.now().toISOString()
      const updated: CloudProjectPublicationRecord = {
        ...current,
        feishuCard: {
          chatId: input.chatId,
          openMessageId: input.openMessageId,
          publishedAt: nowIso,
        },
        updatedAt: nowIso,
      }
      await this.publicationsTable.put(updated.publicationId, updated)
      return updated
    })
  }

  /**
   * Register a submitted project handoff package inside this single existing manager review inbox
   * so handoff approvals share the same durable publication review ledger with zero duplicate inbox.
   *
   * @param device - Authenticated enrolled device of the handoff author.
   * @param handoff - Immutable digest-bound handoff package awaiting manager decision.
   * @returns Durable `publicationId` stored in `im_cloud_project_publications`.
   */
  registerHandoffReview(
    device: AuthenticatedOrgDevice,
    handoff: HandoffExportPackage,
  ): Promise<string> {
    return this.serialized(async () => {
      const clientRequestId = `handoff:${handoff.handoffId}`
      for (const [, existing] of this.publicationsTable.entries()) {
        if (existing.clientRequestId === clientRequestId) {
          return existing.publicationId
        }
      }
      const nowIso = this.now().toISOString()
      const expiresAt = new Date(this.now().getTime() + this.approvalTtlMs).toISOString()
      const publicationId = randomUUID()
      const activeManagers = this.deploymentStore.listProjectManagers(handoff.sourceProjectCode)
        .filter(m => m.status === 'active')
      const designatedApprovers = activeManagers.length > 0
        ? activeManagers.map(m => ({
          personKey: `project-manager:${m.memberId}`,
          appId: 'project-workspace',
          tenantId: handoff.tenantId,
          family: 'open_id' as const,
          value: m.memberId,
          resolvedMemberId: m.memberId,
        }))
        : [{
          personKey: `project-manager-pending:${handoff.sourceProjectCode}`,
          appId: 'project-workspace',
          tenantId: handoff.tenantId,
          family: 'open_id' as const,
          value: handoff.sourceProjectCode,
          resolvedMemberId: null,
        }]
      const sourceRefs = [
        ...handoff.selectedDeliverables.map(d => d.relativePath),
        ...handoff.permittedCitations.map(c => c.sourcePath),
        `handoff:${handoff.handoffId}`,
      ]
      const summaryText = handoff.approvedSummary.trim().length > 0
        ? handoff.approvedSummary.slice(0, this.maxSummaryBytes)
        : `Project handoff '${handoff.handoffId}' -> '${handoff.destinationProjectCode}'`
      const record: CloudProjectPublicationRecord = {
        publicationId,
        clientRequestId,
        bindingDigest: handoff.exportDigest,
        idempotencyKey: `hnd-${handoff.exportDigest.slice(0, 32)}`,
        tenantId: handoff.tenantId,
        projectCode: handoff.sourceProjectCode,
        employeeId: 'project-handoff',
        taskId: `handoff:${handoff.handoffId}`,
        deliveryKey: `handoff:${handoff.handoffId}`,
        revisionId: `handoff-rev:${handoff.handoffId}`,
        generation: 0,
        sourceSnapshotVersion: handoff.exportDigest.slice(0, 16),
        payloadKind: 'text_summary',
        summaryText,
        summarySha256: handoff.exportDigest,
        artifactId: null,
        artifactVersion: null,
        artifactFileName: null,
        artifactSha256: null,
        artifactBytes: null,
        artifactKind: null,
        sourceRefs,
        destinationChatId: `project:${handoff.destinationProjectCode}`,
        destinationRouteId: `handoff:${handoff.destinationProjectCode}:${handoff.destinationAudienceScope}`,
        destinationAppId: 'project-workspace',
        destinationFeishuTenantId: handoff.tenantId,
        requesterMemberId: device.memberId,
        requesterPersonKey: device.feishuPerson !== null ? personKey(device.feishuPerson) : `member:${device.memberId}`,
        designatedApprovers,
        state: 'pending_approval',
        expiresAt,
        decidedAt: null,
        decidedByMemberId: null,
        decidedByPersonKey: null,
        decisionSurface: null,
        decisionReason: null,
        approval: null,
        feishuCard: null,
        sendAttempts: 0,
        lastAttemptAt: null,
        sentAt: null,
        platformMessageId: null,
        denialCode: null,
        lastError: null,
        settlement: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      }
      await this.publicationsTable.put(publicationId, record)
      await this.appendAudit({
        tenantId: record.tenantId,
        projectCode: record.projectCode,
        publicationId,
        taskId: record.taskId,
        revisionId: record.revisionId,
        actorMemberId: device.memberId,
        actorPersonKey: record.requesterPersonKey,
        surface: 'desktop_broker',
        action: 'request',
        outcome: 'allowed',
        reasonCode: null,
        destinationChatId: record.destinationChatId,
        platformMessageId: null,
      })
      return publicationId
    })
  }

  /**
   * Register a renewed disclosure or explicit audience release review request in this single
   * manager inbox without creating a parallel approval queue.
   *
   * @param device - Authenticated enrolled device of the requesting project member.
   * @param review - Digest-bound renewed disclosure review parameters.
   * @returns Durable `publicationId` stored in `im_cloud_project_publications`.
   */
  registerDisclosureReview(
    device: AuthenticatedOrgDevice,
    review: CloudProjectDisclosureReviewInput,
  ): Promise<string> {
    return this.serialized(async () => {
      const clientRequestId = `disclosure:${review.approvalId}`
      for (const [, existing] of this.publicationsTable.entries()) {
        if (existing.clientRequestId === clientRequestId) {
          return existing.publicationId
        }
      }
      const nowIso = this.now().toISOString()
      const expiresAt = new Date(this.now().getTime() + this.approvalTtlMs).toISOString()
      const publicationId = randomUUID()
      const activeManagers = this.deploymentStore.listProjectManagers(review.projectCode)
        .filter(m => m.status === 'active')
      const designatedApprovers = activeManagers.length > 0
        ? activeManagers.map(m => ({
          personKey: `project-manager:${m.memberId}`,
          appId: 'project-workspace',
          tenantId: review.tenantId,
          family: 'open_id' as const,
          value: m.memberId,
          resolvedMemberId: m.memberId,
        }))
        : [{
          personKey: `project-manager-pending:${review.projectCode}`,
          appId: 'project-workspace',
          tenantId: review.tenantId,
          family: 'open_id' as const,
          value: review.projectCode,
          resolvedMemberId: null,
        }]
      const safeSourcePath = review.sourcePath?.trim()
      const safeReason = review.reason ? sanitizeOutboundText(review.reason).trim() : ''
      const targetProjectCode = review.destinationProjectCode?.trim() || review.projectCode
      const isCrossProject = targetProjectCode !== review.projectCode
      const summaryParts = [
        isCrossProject
          ? `Cross-project disclosure release (${review.projectCode} -> ${targetProjectCode}, ${review.destinationAudienceScope})`
          : `Renewed disclosure review (${review.destinationAudienceScope})`,
        safeSourcePath ? `source: ${safeSourcePath}` : `digest: ${review.boundDigest.slice(0, 16)}`,
        ...(safeReason.length > 0 ? [`note: ${safeReason}`] : []),
      ]
      const summaryText = summaryParts.join(' · ').slice(0, this.maxSummaryBytes)
      const sourceRefs = [
        ...(safeSourcePath ? [safeSourcePath] : [`digest:${review.boundDigest.slice(0, 16)}`]),
        `disclosure:${review.approvalId}`,
      ]
      const destinationChatId = isCrossProject
        ? `project:${targetProjectCode}:audience:${review.destinationAudienceScope}`
        : `audience:${review.destinationAudienceScope}`
      const destinationRouteId = isCrossProject
        ? `disclosure:${review.projectCode}->${targetProjectCode}:${review.destinationAudienceScope}`
        : `disclosure:${review.projectCode}:${review.destinationAudienceScope}`
      const record: CloudProjectPublicationRecord = {
        publicationId,
        clientRequestId,
        bindingDigest: review.boundDigest,
        idempotencyKey: `dsc-${review.boundDigest.slice(0, 32)}`,
        tenantId: review.tenantId,
        projectCode: review.projectCode,
        employeeId: 'project-disclosure',
        taskId: `disclosure:${review.approvalId}`,
        deliveryKey: `disclosure:${review.approvalId}`,
        revisionId: `disclosure-rev:${review.approvalId}`,
        generation: 0,
        sourceSnapshotVersion: review.boundDigest.slice(0, 16),
        payloadKind: 'text_summary',
        summaryText,
        summarySha256: review.boundDigest,
        artifactId: null,
        artifactVersion: null,
        artifactFileName: null,
        artifactSha256: null,
        artifactBytes: null,
        artifactKind: null,
        sourceRefs,
        destinationChatId,
        destinationRouteId,
        destinationAppId: 'project-workspace',
        destinationFeishuTenantId: review.tenantId,
        requesterMemberId: device.memberId,
        requesterPersonKey: device.feishuPerson !== null ? personKey(device.feishuPerson) : `member:${device.memberId}`,
        designatedApprovers,
        state: 'pending_approval',
        expiresAt,
        decidedAt: null,
        decidedByMemberId: null,
        decidedByPersonKey: null,
        decisionSurface: null,
        decisionReason: null,
        approval: null,
        feishuCard: null,
        sendAttempts: 0,
        lastAttemptAt: null,
        sentAt: null,
        platformMessageId: null,
        denialCode: null,
        lastError: null,
        settlement: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      }
      await this.publicationsTable.put(publicationId, record)
      await this.appendAudit({
        tenantId: record.tenantId,
        projectCode: record.projectCode,
        publicationId,
        taskId: record.taskId,
        revisionId: record.revisionId,
        actorMemberId: device.memberId,
        actorPersonKey: record.requesterPersonKey,
        surface: 'desktop_broker',
        action: 'request',
        outcome: 'allowed',
        reasonCode: null,
        destinationChatId: record.destinationChatId,
        platformMessageId: null,
      })
      return publicationId
    })
  }

  /**
   * Synchronize a handoff or renewed disclosure decision or cancellation into its linked
   * single-inbox publication record.
   *
   * @param publicationId - Linked `publicationId` in `im_cloud_project_publications`.
   * @param input - Outcome (`approved`, `rejected`, or `cancelled`), actor identity, and optional reason.
   */
  syncHandoffReviewDecision(
    publicationId: string,
    input: {
      readonly outcome: 'approved' | 'rejected' | 'cancelled'
      readonly actorMemberId: string
      readonly actorPersonKey: string
      readonly reason?: string | undefined
    },
  ): Promise<void> {
    return this.serialized(async () => {
      const existing = this.publicationsTable.get(publicationId)
      if (!existing || !isProjectWorkspaceReviewRecord(existing)) return
      const nowIso = this.now().toISOString()
      const nextState: ProjectPublicationState = input.outcome === 'approved'
        ? 'sent'
        : input.outcome === 'rejected'
          ? 'rejected'
          : 'suppressed'
      const updated: CloudProjectPublicationRecord = {
        ...existing,
        state: nextState,
        decidedAt: nowIso,
        decidedByMemberId: input.actorMemberId,
        decidedByPersonKey: input.actorPersonKey,
        decisionSurface: 'desktop_broker',
        decisionReason: input.reason?.slice(0, 512) ?? null,
        sentAt: input.outcome === 'approved' ? nowIso : existing.sentAt,
        updatedAt: nowIso,
      }
      await this.publicationsTable.put(publicationId, updated)
      await this.appendAudit({
        tenantId: existing.tenantId,
        projectCode: existing.projectCode,
        publicationId,
        taskId: existing.taskId,
        revisionId: existing.revisionId,
        actorMemberId: input.actorMemberId,
        actorPersonKey: input.actorPersonKey,
        surface: 'desktop_broker',
        action: input.outcome === 'approved' ? 'approve' : input.outcome === 'rejected' ? 'reject' : 'suppress',
        outcome: 'allowed',
        reasonCode: input.reason?.slice(0, 128) ?? null,
        destinationChatId: existing.destinationChatId,
        platformMessageId: null,
      })
    })
  }

  /**
   * Synchronize a renewed disclosure review cancellation or decision into its linked inbox record.
   *
   * @param publicationId - Linked `publicationId` in `im_cloud_project_publications`.
   * @param input - Outcome (`approved`, `rejected`, or `cancelled`), actor identity, and optional reason.
   */
  syncDisclosureReviewDecision(
    publicationId: string,
    input: {
      readonly outcome: 'approved' | 'rejected' | 'cancelled'
      readonly actorMemberId: string
      readonly actorPersonKey: string
      readonly reason?: string | undefined
    },
  ): Promise<void> {
    return this.syncHandoffReviewDecision(publicationId, input)
  }

  /**
   * List project publication requests visible to an enrolled member (either as task owner/requester
   * or as a currently designated manager for the request's project and revision).
   * Never exposes host admin privileges and never leaks unrelated members' requests.
   * Hides manifest `v6` project handoff and renewed disclosure review records unless the caller
   * explicitly negotiates `includeProjectDetails: true`, keeping legacy `v5` clients clean.
   *
   * @param device - Authenticated enrolled organization device.
   * @param filter - Optional status, project, and `includeProjectDetails` negotiation flag.
   * @returns Visible requests and pending manager count.
   */
  listPublicationsForDevice(
    device: AuthenticatedOrgDevice,
    filter: {
      readonly status?: ProjectPublicationState | undefined
      readonly projectCode?: string | undefined
      readonly includeProjectDetails?: boolean | undefined
    } = {},
  ): {
    readonly requests: readonly (CloudProjectPublicationRecord & { readonly viewerRole: 'manager' | 'requester' | 'both' })[]
    readonly pendingManagerCount: number
  } {
    const nowMs = this.now().getTime()
    const visible: Array<CloudProjectPublicationRecord & { readonly viewerRole: 'manager' | 'requester' | 'both' }> = []
    let pendingManagerCount = 0

    for (const [, raw] of this.publicationsTable.entries()) {
      if (filter.projectCode && raw.projectCode !== filter.projectCode) continue
      const record = this.presentRecord(raw, nowMs)

      if (isProjectWorkspaceReviewRecord(record)) {
        if (filter.includeProjectDetails !== true) continue
        const member = this.deploymentStore.getOrgMember(device.memberId)
        if (
          !member
          || member.status !== 'active'
          || member.removedAt !== null
          || !member.authorizedProjects.includes(record.projectCode)
          || this.deploymentStore.hasAllDevicesRevoked(device.memberId)
        ) {
          continue
        }
        const isRequester = record.requesterMemberId === device.memberId
        const isManager = this.deploymentStore.getAuthorizationResolver().authorizeProjectManager({
          caller: {
            kind: 'device',
            tenantId: device.tenantId,
            memberId: device.memberId,
            deviceId: device.deviceId,
            verifiedPerson: device.feishuPerson ?? null,
            isHostAdmin: device.role === 'admin',
          },
          projectCode: record.projectCode,
        }).allowed
        if (!isRequester && !isManager) continue
        if (isManager && (record.state === 'pending_approval' || record.state === 'approval_suspended')) {
          pendingManagerCount += 1
        }
        if (filter.status && record.state !== filter.status) continue
        const viewerRole = isManager && isRequester ? 'both' : isManager ? 'manager' : 'requester'
        visible.push({ ...record, viewerRole })
        continue
      }

      const verifiedPersons = this.resolveVerifiedFeishuPersonsForMember(device, record.projectCode)
      if (verifiedPersons.length === 0) continue
      const callerKeys = new Set(verifiedPersons.map(p => personKey(p)))

      const isRequester = callerKeys.has(record.requesterPersonKey)
      const revision = this.deploymentStore.getRevision(record.revisionId)
      const route = this.deploymentStore.listBoundGroupRoutes().find(r => r.routeId === record.destinationRouteId)
      const managerCheck = revision && route
        ? this.isMemberDesignatedManagerFor(device, record.projectCode, revision, route)
        : { ok: false as const }
      const isManager = managerCheck.ok

      if (!isRequester && !isManager) continue
      if (isManager && (record.state === 'pending_approval' || record.state === 'approval_suspended')) {
        pendingManagerCount += 1
      }
      if (filter.status && record.state !== filter.status) continue
      const viewerRole = isManager && isRequester ? 'both' : isManager ? 'manager' : 'requester'
      visible.push({ ...record, viewerRole })
    }

    visible.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    return { requests: visible, pendingManagerCount }
  }

  /**
   * Read one project publication request for an enrolled requester or designated manager.
   * Rejects legacy `v5` readers (`includeProjectDetails !== true`) accessing `v6` project handoff
   * or renewed disclosure review records with `422 UNSUPPORTED_MANIFEST_VERSION`.
   *
   * @param device - Authenticated enrolled organization device.
   * @param publicationId - Project publication UUID.
   * @param options - Optional `includeProjectDetails` v6 capability negotiation flag.
   * @returns Matching project publication record with viewer role.
   */
  getPublicationForDevice(
    device: AuthenticatedOrgDevice,
    publicationId: string,
    options: { readonly includeProjectDetails?: boolean | undefined } = {},
  ): CloudProjectPublicationRecord & { readonly viewerRole: 'manager' | 'requester' | 'both' } {
    const record = this.publicationsTable.get(publicationId)
    if (!record) {
      throw new CloudProjectPublicationError('PUBLICATION_NOT_FOUND', 404, `Publication '${publicationId}' was not found`)
    }
    const list = this.listPublicationsForDevice(device, {
      projectCode: record.projectCode,
      includeProjectDetails: true,
    })
    const found = list.requests.find(item => item.publicationId === publicationId)
    if (!found) {
      throw new CloudProjectPublicationError(
        'ACCESS_DENIED',
        403,
        'Caller is neither the task owner nor a designated project manager for this publication',
      )
    }
    if (isProjectWorkspaceReviewRecord(found) && options.includeProjectDetails !== true) {
      throw new CloudProjectPublicationError(
        'UNSUPPORTED_MANIFEST_VERSION',
        422,
        'Project handoff and renewed disclosure review records require manifest v6 (includeProjectDetails: true)',
      )
    }
    return found
  }

  /**
   * Issue a single-use, short-lived confirmation challenge bound to one enrolled designated manager
   * device, exact project publication (including `handoff:*` and `disclosure:*` reviews), exact
   * pinning fields, and exact decision or reconciliation action.
   *
   * @param device - Authenticated enrolled organization device of the designated manager.
   * @param input - Pinned publication coordinates and exact intended action.
   * @returns Challenge ID, nonce, expiry, and canonical `proofPayload` to sign with the enrolled device key.
   */
  issueActionChallenge(
    device: AuthenticatedOrgDevice,
    input: IssueProjectPublicationChallengeInput,
  ): Promise<ProjectPublicationActionChallenge> {
    return this.serialized(async () => {
      const current = this.publicationsTable.get(input.publicationId)
      if (!current) {
        throw new CloudProjectPublicationError('PUBLICATION_NOT_FOUND', 404, `Publication '${input.publicationId}' was not found`)
      }
      if (isProjectWorkspaceReviewRecord(current)) {
        if (input.action === 'reconcile') {
          throw new CloudProjectPublicationError(
            'INVALID_STATE_TRANSITION',
            409,
            'Project handoff and disclosure review records do not support delivery reconciliation',
            current,
          )
        }
        if (this.projectWorkspaceDelegate === undefined) {
          throw new CloudProjectPublicationError(
            'DESTINATION_NOT_BOUND',
            403,
            'Project workspace review delegate is unavailable for this inbox',
            current,
          )
        }
        const mgrCheck = this.deploymentStore.getAuthorizationResolver().authorizeProjectManager({
          caller: {
            kind: 'device',
            tenantId: device.tenantId,
            memberId: device.memberId,
            deviceId: device.deviceId,
            verifiedPerson: device.feishuPerson ?? null,
            isHostAdmin: device.role === 'admin',
          },
          projectCode: current.projectCode,
        })
        if (!mgrCheck.allowed) {
          const code: ProjectPublicationDenialCode = mgrCheck.code === 'HOST_ADMIN_NOT_MANAGER'
            ? 'HOST_ADMIN_NOT_MANAGER'
            : 'NOT_DESIGNATED_MANAGER'
          throw new CloudProjectPublicationError(code, 403, mgrCheck.reason, current)
        }
        if (!this.canAcceptManagerDecision(current)) {
          throw new CloudProjectPublicationError(
            'INVALID_STATE_TRANSITION',
            409,
            `Publication is already in state '${current.state}' and cannot be decided again`,
            this.presentRecord(current, this.now().getTime()),
          )
        }
        if (Date.parse(current.expiresAt) <= this.now().getTime()) {
          throw new CloudProjectPublicationError(
            'PUBLICATION_EXPIRED',
            409,
            'Publication approval request has expired',
            this.presentRecord(current, this.now().getTime()),
          )
        }
        if (
          !this.verifyImmutableBindingIntegrity(current)
          || input.expectedTaskId !== current.taskId
          || input.expectedRevisionId !== current.revisionId
          || input.expectedDestinationChatId !== current.destinationChatId
          || input.expectedBindingDigest !== current.bindingDigest
          || (input.expectedSummarySha256 !== undefined && input.expectedSummarySha256 !== current.summarySha256)
          || (input.expectedArtifactId !== undefined && input.expectedArtifactId !== current.artifactId)
          || (input.expectedArtifactVersion !== undefined && input.expectedArtifactVersion !== current.artifactVersion)
          || (input.expectedArtifactSha256 !== undefined && input.expectedArtifactSha256 !== current.artifactSha256)
        ) {
          throw new CloudProjectPublicationError(
            'BINDING_MISMATCH',
            409,
            'Challenge request does not match the exact pinned handoff/disclosure task, revision, digest, or destination',
            current,
          )
        }
        await this.projectWorkspaceDelegate.verifyInboxReviewEligible(device, {
          record: current,
          action: input.action,
        })
      } else {
        const revision = this.deploymentStore.getRevision(current.revisionId)
        const route = this.deploymentStore.listBoundGroupRoutes().find(r => r.routeId === current.destinationRouteId)
        if (!revision || !route) {
          throw new CloudProjectPublicationError('DESTINATION_NOT_BOUND', 403, 'Published revision or bound route is unavailable', current)
        }
        if (isRevisionRevokedOrUnavailable(revision) && (input.action !== 'reconcile' || input.reconcileOutcome === 'confirmed_not_sent_retry')) {
          throw new CloudProjectPublicationError('REVISION_REVOKED', 403, `Revision '${current.revisionId}' was revoked or is no longer active`, current)
        }
        const managerAuth = this.isMemberDesignatedManagerFor(device, current.projectCode, revision, route)
        if (!managerAuth.ok) {
          throw new CloudProjectPublicationError(managerAuth.code, 403, managerAuth.reason, current)
        }
        if (input.action === 'reconcile') {
          if (current.state !== 'uncertain') {
            throw new CloudProjectPublicationError(
              'INVALID_STATE_TRANSITION',
              409,
              `Only 'uncertain' publications can be reconciled; got '${current.state}'`,
              current,
            )
          }
          if (input.reconcileOutcome === undefined) {
            throw new CloudProjectPublicationError('SUMMARY_INVALID', 400, 'reconcileOutcome is required for reconciliation challenges', current)
          }
        } else {
          if (!this.canAcceptManagerDecision(current)) {
            throw new CloudProjectPublicationError(
              'INVALID_STATE_TRANSITION',
              409,
              `Publication is already in state '${current.state}' and cannot be decided again`,
              this.presentRecord(current, this.now().getTime()),
            )
          }
          if (Date.parse(current.expiresAt) <= this.now().getTime()) {
            throw new CloudProjectPublicationError(
              'PUBLICATION_EXPIRED',
              409,
              'Publication approval request has expired',
              this.presentRecord(current, this.now().getTime()),
            )
          }
        }
        if (
          input.expectedTaskId !== current.taskId
          || input.expectedRevisionId !== current.revisionId
          || input.expectedDestinationChatId !== current.destinationChatId
          || input.expectedBindingDigest !== current.bindingDigest
          || (input.expectedSummarySha256 !== undefined && input.expectedSummarySha256 !== current.summarySha256)
          || (input.expectedArtifactId !== undefined && input.expectedArtifactId !== current.artifactId)
          || (input.expectedArtifactVersion !== undefined && input.expectedArtifactVersion !== current.artifactVersion)
          || (input.expectedArtifactSha256 !== undefined && input.expectedArtifactSha256 !== current.artifactSha256)
        ) {
          throw new CloudProjectPublicationError(
            'BINDING_MISMATCH',
            409,
            'Challenge request does not match the exact pinned task, revision, content digest, or destination',
            current,
          )
        }
      }

      const nowMs = this.now().getTime()
      this.pruneActionChallenges(nowMs)
      const challengeId = randomUUID()
      const nonce = randomBytes(24).toString('hex')
      const expiresAt = new Date(nowMs + this.challengeTtlMs).toISOString()
      const normalizedMsgId = input.action === 'reconcile' ? (input.platformMessageId?.trim() || null) : null
      const reconcileOutcome = input.action === 'reconcile' ? (input.reconcileOutcome ?? null) : null
      const proofPayload = computeProjectPublicationActionProofPayload({
        tenantId: current.tenantId,
        projectCode: current.projectCode,
        publicationId: current.publicationId,
        taskId: current.taskId,
        revisionId: current.revisionId,
        destinationChatId: current.destinationChatId,
        bindingDigest: current.bindingDigest,
        summarySha256: current.summarySha256,
        artifactId: current.artifactId,
        artifactVersion: current.artifactVersion,
        artifactSha256: current.artifactSha256,
        actorMemberId: device.memberId,
        actorDeviceId: device.deviceId,
        action: input.action,
        reconcileOutcome,
        platformMessageId: normalizedMsgId,
        challengeId,
        nonce,
      })
      this.actionChallenges.set(challengeId, {
        challengeId,
        nonce,
        expiresAt,
        proofPayload,
        tenantId: current.tenantId,
        projectCode: current.projectCode,
        publicationId: current.publicationId,
        taskId: current.taskId,
        revisionId: current.revisionId,
        destinationChatId: current.destinationChatId,
        bindingDigest: current.bindingDigest,
        summarySha256: current.summarySha256,
        artifactId: current.artifactId,
        artifactVersion: current.artifactVersion,
        artifactSha256: current.artifactSha256,
        actorMemberId: device.memberId,
        actorDeviceId: device.deviceId,
        action: input.action,
        reconcileOutcome,
        platformMessageId: normalizedMsgId,
      })
      return { challengeId, deviceId: device.deviceId, nonce, expiresAt, proofPayload }
    })
  }

  private pruneActionChallenges(nowMs: number): void {
    for (const [id, entry] of this.actionChallenges) {
      if (Date.parse(entry.expiresAt) <= nowMs) {
        this.actionChallenges.delete(id)
      }
    }
    while (this.actionChallenges.size >= MAX_ACTIVE_ACTION_CHALLENGES) {
      const oldest = this.actionChallenges.keys().next().value
      if (oldest === undefined) break
      this.actionChallenges.delete(oldest)
    }
    while (this.consumedChallengeIds.size > MAX_CONSUMED_ACTION_CHALLENGES) {
      const oldest = this.consumedChallengeIds.values().next().value
      if (oldest === undefined) break
      this.consumedChallengeIds.delete(oldest)
    }
  }

  private verifyAndConsumeActionProofLocked(
    device: AuthenticatedOrgDevice,
    current: CloudProjectPublicationRecord,
    input: {
      readonly action: 'approve' | 'reject' | 'reconcile'
      readonly reconcileOutcome?: 'confirmed_sent' | 'confirmed_not_sent_retry' | 'confirmed_not_sent_cancel' | null | undefined
      readonly platformMessageId?: string | null | undefined
      readonly actionProof?: ProjectPublicationActionProof | undefined
    },
  ): void {
    const proof = input.actionProof
    if (!proof) {
      throw new CloudProjectPublicationError(
        'PROOF_REQUIRED',
        403,
        'Server-verifiable action-bound device proof is required to decide or reconcile a project publication',
        current,
      )
    }
    if (proof.deviceId !== device.deviceId) {
      throw new CloudProjectPublicationError(
        'PROOF_INVALID',
        403,
        'Action proof deviceId does not match the authenticated enrolled device',
        current,
      )
    }
    if (this.consumedChallengeIds.has(proof.challengeId)) {
      throw new CloudProjectPublicationError(
        'PROOF_REPLAYED',
        409,
        'Project publication confirmation challenge was already consumed',
        current,
      )
    }
    const challenge = this.actionChallenges.get(proof.challengeId)
    if (!challenge) {
      throw new CloudProjectPublicationError(
        'PROOF_INVALID',
        403,
        'Unknown or unavailable project publication confirmation challenge',
        current,
      )
    }
    const nowMs = this.now().getTime()
    if (Date.parse(challenge.expiresAt) <= nowMs) {
      this.actionChallenges.delete(proof.challengeId)
      throw new CloudProjectPublicationError(
        'PROOF_EXPIRED',
        403,
        'Project publication confirmation challenge has expired',
        current,
      )
    }
    const expectedOutcome = input.action === 'reconcile' ? (input.reconcileOutcome ?? null) : null
    const expectedPlatformMsgId = input.action === 'reconcile' ? (input.platformMessageId?.trim() || null) : null
    if (
      challenge.actorDeviceId !== device.deviceId
      || challenge.actorMemberId !== device.memberId
      || challenge.tenantId !== current.tenantId
      || challenge.projectCode !== current.projectCode
      || challenge.publicationId !== current.publicationId
      || challenge.taskId !== current.taskId
      || challenge.revisionId !== current.revisionId
      || challenge.destinationChatId !== current.destinationChatId
      || challenge.bindingDigest !== current.bindingDigest
      || challenge.summarySha256 !== current.summarySha256
      || challenge.artifactId !== current.artifactId
      || challenge.artifactVersion !== current.artifactVersion
      || challenge.artifactSha256 !== current.artifactSha256
      || challenge.action !== input.action
      || challenge.reconcileOutcome !== expectedOutcome
      || challenge.platformMessageId !== expectedPlatformMsgId
    ) {
      throw new CloudProjectPublicationError(
        'BINDING_MISMATCH',
        403,
        'Action proof challenge does not match the actor, publication, exact action, or pinned content',
        current,
      )
    }
    let livePublicKeyPem: string
    try {
      const live = this.deploymentStore.authenticateActiveDeviceForProof(device.deviceId)
      if (live.device.memberId !== device.memberId) {
        throw new Error('Device member mismatch')
      }
      livePublicKeyPem = live.publicKeyPem
    } catch {
      throw new CloudProjectPublicationError(
        'PROOF_INVALID',
        403,
        'Enrolled device is revoked or unavailable for cryptographic proof verification',
        current,
      )
    }
    if (!verifyDeviceKeySignature(livePublicKeyPem, challenge.proofPayload, proof.signatureBase64)) {
      throw new CloudProjectPublicationError(
        'PROOF_INVALID',
        403,
        'Cryptographic signature verification failed for project publication action proof',
        current,
      )
    }
    this.actionChallenges.delete(proof.challengeId)
    this.consumedChallengeIds.add(proof.challengeId)
    this.pruneActionChallenges(nowMs)
  }

  /**
   * Approve or reject a pending project publication request via enrolled-device operation
   * (invoked by Octopus Desktop after native broker confirmation with server-verifiable proof).
   * Explicitly separates designated project manager approval from host SSH admin privilege:
   * an undesignated host administrator is rejected, while a designated non-host manager succeeds.
   *
   * @param device - Authenticated enrolled organization device of the deciding manager.
   * @param input - Exact pinned publication identifiers, digest assertions, action proof, and decision.
   * @returns Updated durable publication record (and dispatch result if `autoDispatch` ran).
   */
  decideByEnrolledManager(
    device: AuthenticatedOrgDevice,
    input: DecideProjectPublicationInput,
  ): Promise<{ readonly record: CloudProjectPublicationRecord }> {
    return this.serialized(async () => {
      const current = this.publicationsTable.get(input.publicationId)
      if (!current) {
        throw new CloudProjectPublicationError('PUBLICATION_NOT_FOUND', 404, `Publication '${input.publicationId}' was not found`)
      }
      if (isProjectWorkspaceReviewRecord(current)) {
        if (this.projectWorkspaceDelegate === undefined) {
          throw new CloudProjectPublicationError(
            'DESTINATION_NOT_BOUND',
            403,
            'Project workspace review delegate is unavailable for this inbox',
            current,
          )
        }
        const actorPersonKey = device.feishuPerson !== null
          ? personKey(device.feishuPerson)
          : `member:${device.memberId}`
        const mgrCheck = this.deploymentStore.getAuthorizationResolver().authorizeProjectManager({
          caller: {
            kind: 'device',
            tenantId: device.tenantId,
            memberId: device.memberId,
            deviceId: device.deviceId,
            verifiedPerson: device.feishuPerson ?? null,
            isHostAdmin: device.role === 'admin',
          },
          projectCode: current.projectCode,
        })
        if (!mgrCheck.allowed) {
          const code: ProjectPublicationDenialCode = mgrCheck.code === 'HOST_ADMIN_NOT_MANAGER'
            ? 'HOST_ADMIN_NOT_MANAGER'
            : 'NOT_DESIGNATED_MANAGER'
          await this.appendAudit({
            tenantId: current.tenantId,
            projectCode: current.projectCode,
            publicationId: current.publicationId,
            taskId: current.taskId,
            revisionId: current.revisionId,
            actorMemberId: device.memberId,
            actorPersonKey,
            surface: 'desktop_broker',
            action: input.decision,
            outcome: 'denied',
            reasonCode: code,
            destinationChatId: current.destinationChatId,
            platformMessageId: null,
          })
          throw new CloudProjectPublicationError(code, 403, mgrCheck.reason, current)
        }
        const nowMs = this.now().getTime()
        const nowIso = new Date(nowMs).toISOString()
        if (!this.canAcceptManagerDecision(current)) {
          throw new CloudProjectPublicationError(
            'INVALID_STATE_TRANSITION',
            409,
            `Publication is already in state '${current.state}' and cannot be decided again`,
            this.presentRecord(current, nowMs),
          )
        }
        if (Date.parse(current.expiresAt) <= nowMs) {
          const expired: CloudProjectPublicationRecord = {
            ...current,
            state: 'expired',
            approval: null,
            denialCode: 'PUBLICATION_EXPIRED',
            lastError: 'Publication approval request expired before confirmation',
            updatedAt: nowIso,
          }
          await this.publicationsTable.put(expired.publicationId, expired)
          await this.appendAudit({
            tenantId: expired.tenantId,
            projectCode: expired.projectCode,
            publicationId: expired.publicationId,
            taskId: expired.taskId,
            revisionId: expired.revisionId,
            actorMemberId: device.memberId,
            actorPersonKey,
            surface: 'desktop_broker',
            action: 'expire',
            outcome: 'denied',
            reasonCode: 'PUBLICATION_EXPIRED',
            destinationChatId: expired.destinationChatId,
            platformMessageId: null,
          })
          throw new CloudProjectPublicationError('PUBLICATION_EXPIRED', 409, 'Publication approval request has expired', expired)
        }
        if (
          !this.verifyImmutableBindingIntegrity(current)
          || input.expectedTaskId !== current.taskId
          || input.expectedRevisionId !== current.revisionId
          || input.expectedDestinationChatId !== current.destinationChatId
          || input.expectedBindingDigest !== current.bindingDigest
          || (input.expectedSummarySha256 !== undefined && input.expectedSummarySha256 !== current.summarySha256)
          || (input.expectedArtifactId !== undefined && input.expectedArtifactId !== current.artifactId)
          || (input.expectedArtifactVersion !== undefined && input.expectedArtifactVersion !== current.artifactVersion)
          || (input.expectedArtifactSha256 !== undefined && input.expectedArtifactSha256 !== current.artifactSha256)
        ) {
          throw new CloudProjectPublicationError(
            'BINDING_MISMATCH',
            409,
            'Approval payload does not match the exact pinned handoff/disclosure task, revision, digest, or destination',
            this.presentRecord(current, nowMs),
          )
        }
        this.verifyAndConsumeActionProofLocked(device, current, {
          action: input.decision,
          actionProof: input.actionProof,
        })
        let committed: { readonly approvedAudienceMemberKeys: readonly string[] }
        try {
          committed = await this.projectWorkspaceDelegate.commitInboxReviewDecision(device, {
            record: current,
            decision: input.decision,
            reason: input.reason,
          })
        } catch (error) {
          const reasonCode = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
            ? error.code.slice(0, 128)
            : 'REVIEW_COMMIT_FAILED'
          await this.appendAudit({
            tenantId: current.tenantId,
            projectCode: current.projectCode,
            publicationId: current.publicationId,
            taskId: current.taskId,
            revisionId: current.revisionId,
            actorMemberId: device.memberId,
            actorPersonKey,
            surface: 'desktop_broker',
            action: input.decision,
            outcome: 'denied',
            reasonCode,
            destinationChatId: current.destinationChatId,
            platformMessageId: null,
          })
          throw error
        }
        if (input.decision === 'reject') {
          const rejected: CloudProjectPublicationRecord = {
            ...current,
            state: 'rejected',
            decidedAt: nowIso,
            decidedByMemberId: device.memberId,
            decidedByPersonKey: actorPersonKey,
            decisionSurface: 'desktop_broker',
            decisionReason: input.reason?.trim() || 'Rejected by designated project manager',
            approval: null,
            denialCode: null,
            lastError: null,
            updatedAt: nowIso,
          }
          await this.publicationsTable.put(rejected.publicationId, rejected)
          await this.appendAudit({
            tenantId: rejected.tenantId,
            projectCode: rejected.projectCode,
            publicationId: rejected.publicationId,
            taskId: rejected.taskId,
            revisionId: rejected.revisionId,
            actorMemberId: device.memberId,
            actorPersonKey,
            surface: 'desktop_broker',
            action: 'reject',
            outcome: 'allowed',
            reasonCode: null,
            destinationChatId: rejected.destinationChatId,
            platformMessageId: null,
          })
          return { record: rejected }
        }
        const canonicalAudience = canonicalizeGroupAudienceMembers(committed.approvedAudienceMemberKeys)
        const approvedAudience = canonicalAudience.length > 0 ? canonicalAudience : [actorPersonKey]
        const approval: ProjectPublicationApprovalRecord = {
          decision: 'approve',
          bindingDigest: current.bindingDigest,
          taskId: current.taskId,
          revisionId: current.revisionId,
          destinationChatId: current.destinationChatId,
          destinationRouteId: current.destinationRouteId,
          payloadKind: current.payloadKind,
          summarySha256: current.summarySha256,
          artifactId: current.artifactId,
          artifactVersion: current.artifactVersion,
          artifactSha256: current.artifactSha256,
          approvedByMemberId: device.memberId,
          approvedByPersonKey: actorPersonKey,
          surface: 'desktop_broker',
          approvedAt: nowIso,
          approvedAudienceMemberKeys: [...approvedAudience],
          approvedAudienceDigest: computeApprovedAudienceDigest(approvedAudience),
        }
        const approved: CloudProjectPublicationRecord = {
          ...current,
          state: 'sent',
          decidedAt: nowIso,
          decidedByMemberId: device.memberId,
          decidedByPersonKey: actorPersonKey,
          decisionSurface: 'desktop_broker',
          decisionReason: input.reason?.trim() || null,
          approval,
          sentAt: nowIso,
          denialCode: null,
          lastError: null,
          updatedAt: nowIso,
        }
        await this.publicationsTable.put(approved.publicationId, approved)
        await this.appendAudit({
          tenantId: approved.tenantId,
          projectCode: approved.projectCode,
          publicationId: approved.publicationId,
          taskId: approved.taskId,
          revisionId: approved.revisionId,
          actorMemberId: device.memberId,
          actorPersonKey,
          surface: 'desktop_broker',
          action: 'approve',
          outcome: 'allowed',
          reasonCode: null,
          destinationChatId: approved.destinationChatId,
          platformMessageId: null,
        })
        return { record: approved }
      }
      const revision = this.deploymentStore.getRevision(current.revisionId)
      const route = this.deploymentStore.listBoundGroupRoutes().find(r => r.routeId === current.destinationRouteId)
      if (!revision || !route) {
        throw new CloudProjectPublicationError('DESTINATION_NOT_BOUND', 403, 'Published revision or bound route is unavailable', current)
      }
      if (isRevisionRevokedOrUnavailable(revision)) {
        throw new CloudProjectPublicationError('REVISION_REVOKED', 403, `Revision '${current.revisionId}' was revoked or is no longer active`, current)
      }
      const managerAuth = this.isMemberDesignatedManagerFor(device, current.projectCode, revision, route)
      if (!managerAuth.ok) {
        await this.appendAudit({
          tenantId: current.tenantId,
          projectCode: current.projectCode,
          publicationId: current.publicationId,
          taskId: current.taskId,
          revisionId: current.revisionId,
          actorMemberId: device.memberId,
          actorPersonKey: null,
          surface: 'desktop_broker',
          action: input.decision,
          outcome: 'denied',
          reasonCode: managerAuth.code,
          destinationChatId: current.destinationChatId,
          platformMessageId: null,
        })
        throw new CloudProjectPublicationError(managerAuth.code, 403, managerAuth.reason, current)
      }
      this.verifyAndConsumeActionProofLocked(device, current, {
        action: input.decision,
        actionProof: input.actionProof,
      })
      return this.commitManagerDecisionLocked(current, {
        decision: input.decision,
        actorMemberId: device.memberId,
        actorPersonKey: managerAuth.personKey,
        surface: 'desktop_broker',
        expectedTaskId: input.expectedTaskId,
        expectedRevisionId: input.expectedRevisionId,
        expectedDestinationChatId: input.expectedDestinationChatId,
        expectedBindingDigest: input.expectedBindingDigest,
        expectedSummarySha256: input.expectedSummarySha256,
        expectedArtifactId: input.expectedArtifactId,
        expectedArtifactVersion: input.expectedArtifactVersion,
        expectedArtifactSha256: input.expectedArtifactSha256,
        reason: input.reason,
        autoDispatch: input.autoDispatch,
      })
    })
  }

  /**
   * Process an authenticated Feishu interactive card confirmation callback as an additional
   * confirmation surface after enforcing equivalent identity, private-DM, single-use, binding,
   * and live route/audience/source-readability checks.
   *
   * @param input - Authenticated Feishu card callback fields.
   * @returns Updated durable publication record.
   */
  decideByFeishuCard(
    input: FeishuCardProjectPublicationDecisionInput,
  ): Promise<{ readonly record: CloudProjectPublicationRecord }> {
    return this.serialized(async () => {
      if (this.consumedCallbacksTable.get(input.callbackEventId) !== undefined) {
        throw new CloudProjectPublicationError('CALLBACK_REPLAYED', 409, 'Approval card callback was already consumed')
      }
      const current = this.publicationsTable.get(input.publicationId)
      if (!current) {
        throw new CloudProjectPublicationError('PUBLICATION_NOT_FOUND', 404, `Publication '${input.publicationId}' was not found`)
      }
      if (isProjectWorkspaceReviewRecord(current)) {
        throw new CloudProjectPublicationError(
          'APPROVAL_CHANNEL_UNAUTHORIZED',
          403,
          'Project handoff and disclosure review items require enrolled-device confirmation in the single review inbox',
          current,
        )
      }
      if (!current.feishuCard || current.feishuCard.openMessageId !== input.openMessageId || current.feishuCard.chatId !== input.chatId) {
        throw new CloudProjectPublicationError(
          'APPROVAL_CHANNEL_UNAUTHORIZED',
          403,
          'Feishu card callback does not match the bound private approval prompt',
          current,
        )
      }
      if (input.chatKind !== 'dm') {
        throw new CloudProjectPublicationError(
          'APPROVAL_CHANNEL_UNAUTHORIZED',
          403,
          'Feishu card approval must originate from the designated manager private DM',
          current,
        )
      }
      if (this.deploymentStore.listBoundGroupRoutes().some(r => r.chatId === input.chatId)) {
        throw new CloudProjectPublicationError(
          'APPROVAL_CHANNEL_UNAUTHORIZED',
          403,
          'Feishu card approval cannot originate from a bound group chat',
          current,
        )
      }
      const boundDmChat = this.deploymentStore.activeParticipantDmChatFor(current.projectCode, input.actor)
      if (this.dmVerifier !== undefined) {
        if (!this.dmVerifier.verifyPrivateDm({ person: input.actor, chatId: input.chatId })) {
          throw new CloudProjectPublicationError(
            'APPROVAL_CHANNEL_UNAUTHORIZED',
            403,
            'Feishu callback chat is not a verified active private DM for the designated manager',
            current,
          )
        }
        if (boundDmChat !== undefined && boundDmChat !== input.chatId) {
          throw new CloudProjectPublicationError(
            'APPROVAL_CHANNEL_UNAUTHORIZED',
            403,
            'Feishu callback chat does not match the manager registered private DM binding',
            current,
          )
        }
      } else if (boundDmChat === undefined || boundDmChat !== input.chatId) {
        throw new CloudProjectPublicationError(
          'APPROVAL_CHANNEL_UNAUTHORIZED',
          403,
          'Feishu callback chat could not be verified as the designated manager private DM',
          current,
        )
      }
      const revision = this.deploymentStore.getRevision(current.revisionId)
      const route = this.deploymentStore.listBoundGroupRoutes().find(r => r.routeId === current.destinationRouteId)
      if (!revision || !route) {
        throw new CloudProjectPublicationError('DESTINATION_NOT_BOUND', 403, 'Published revision or bound route is unavailable', current)
      }
      if (isRevisionRevokedOrUnavailable(revision)) {
        throw new CloudProjectPublicationError('REVISION_REVOKED', 403, `Revision '${current.revisionId}' was revoked or is no longer active`, current)
      }
      const approvers = this.resolveDesignatedApproversForRevision(revision, route)
      const matchedApprover = approvers.find(candidate => matchesPerson(candidate.person, input.actor))
      if (!matchedApprover || !this.verifyPersonNotRevoked(current.projectCode, matchedApprover.personKey)) {
        throw new CloudProjectPublicationError(
          'NOT_DESIGNATED_MANAGER',
          403,
          'Feishu card actor is not an active designated approver for this project publication',
          current,
        )
      }
      if (matchedApprover.resolvedMemberId === null) {
        throw new CloudProjectPublicationError(
          'MISSING_VERIFIED_FEISHU_BINDING',
          403,
          'Feishu card actor does not resolve to an active registered organization member with project approval rights',
          current,
        )
      }
      const linkedMember = this.deploymentStore.getOrgMember(matchedApprover.resolvedMemberId)
      if (
        !linkedMember
        || linkedMember.status !== 'active'
        || linkedMember.removedAt !== null
        || !linkedMember.authorizedProjects.includes(current.projectCode)
        || this.deploymentStore.hasAllDevicesRevoked(linkedMember.memberId)
      ) {
        throw new CloudProjectPublicationError(
          'MANAGER_REVOKED',
          403,
          'Designated manager no longer retains active project approval rights',
          current,
        )
      }

      try {
        return await this.commitManagerDecisionLocked(current, {
          decision: input.decision,
          actorMemberId: matchedApprover.resolvedMemberId,
          actorPersonKey: matchedApprover.personKey,
          surface: 'feishu_card',
          expectedTaskId: input.expectedTaskId,
          expectedRevisionId: input.expectedRevisionId,
          expectedDestinationChatId: input.expectedDestinationChatId,
          expectedBindingDigest: input.expectedBindingDigest,
          expectedSummarySha256: input.expectedSummarySha256,
          expectedArtifactId: input.expectedArtifactId,
          expectedArtifactVersion: input.expectedArtifactVersion,
          expectedArtifactSha256: input.expectedArtifactSha256,
          reason: input.reason,
          autoDispatch: input.autoDispatch,
        })
      } finally {
        await this.consumedCallbacksTable.put(input.callbackEventId, {
          callbackEventId: input.callbackEventId,
          publicationId: current.publicationId,
          consumedAt: this.now().toISOString(),
        })
      }
    })
  }

  private async commitManagerDecisionLocked(
    current: CloudProjectPublicationRecord,
    input: {
      readonly decision: 'approve' | 'reject'
      readonly actorMemberId: string
      readonly actorPersonKey: string
      readonly surface: 'desktop_broker' | 'feishu_card'
      readonly expectedTaskId: string
      readonly expectedRevisionId: string
      readonly expectedDestinationChatId: string
      readonly expectedBindingDigest: string
      readonly expectedSummarySha256?: string | undefined
      readonly expectedArtifactId?: string | null | undefined
      readonly expectedArtifactVersion?: number | null | undefined
      readonly expectedArtifactSha256?: string | null | undefined
      readonly reason?: string | undefined
      readonly autoDispatch?: boolean | undefined
    },
  ): Promise<{ readonly record: CloudProjectPublicationRecord }> {
    const nowMs = this.now().getTime()
    const nowIso = new Date(nowMs).toISOString()

    if (!this.canAcceptManagerDecision(current)) {
      throw new CloudProjectPublicationError(
        'INVALID_STATE_TRANSITION',
        409,
        `Publication is already in state '${current.state}' and cannot be decided again`,
        this.presentRecord(current, nowMs),
      )
    }
    if (Date.parse(current.expiresAt) <= nowMs) {
      const expired: CloudProjectPublicationRecord = {
        ...current,
        state: 'expired',
        approval: null,
        denialCode: 'PUBLICATION_EXPIRED',
        lastError: 'Publication approval request expired before confirmation',
        updatedAt: nowIso,
      }
      await this.publicationsTable.put(expired.publicationId, expired)
      await this.appendAudit({
        tenantId: expired.tenantId,
        projectCode: expired.projectCode,
        publicationId: expired.publicationId,
        taskId: expired.taskId,
        revisionId: expired.revisionId,
        actorMemberId: input.actorMemberId,
        actorPersonKey: input.actorPersonKey,
        surface: input.surface,
        action: 'expire',
        outcome: 'denied',
        reasonCode: 'PUBLICATION_EXPIRED',
        destinationChatId: expired.destinationChatId,
        platformMessageId: null,
      })
      throw new CloudProjectPublicationError('PUBLICATION_EXPIRED', 409, 'Publication approval request has expired', expired)
    }

    // Strict pinning assertions against exact task, revision, destination, digest, and artifact version.
    if (
      !this.verifyImmutableBindingIntegrity(current)
      || input.expectedTaskId !== current.taskId
      || input.expectedRevisionId !== current.revisionId
      || input.expectedDestinationChatId !== current.destinationChatId
      || input.expectedBindingDigest !== current.bindingDigest
      || (input.expectedSummarySha256 !== undefined && input.expectedSummarySha256 !== current.summarySha256)
      || (input.expectedArtifactId !== undefined && input.expectedArtifactId !== current.artifactId)
      || (input.expectedArtifactVersion !== undefined && input.expectedArtifactVersion !== current.artifactVersion)
      || (input.expectedArtifactSha256 !== undefined && input.expectedArtifactSha256 !== current.artifactSha256)
    ) {
      throw new CloudProjectPublicationError(
        'BINDING_MISMATCH',
        409,
        'Approval payload does not match the exact pinned task, revision, content digest, or destination',
        this.presentRecord(current, nowMs),
      )
    }

    if (input.decision === 'reject') {
      const rejected: CloudProjectPublicationRecord = {
        ...current,
        state: 'rejected',
        decidedAt: nowIso,
        decidedByMemberId: input.actorMemberId,
        decidedByPersonKey: input.actorPersonKey,
        decisionSurface: input.surface,
        decisionReason: input.reason?.trim() || 'Rejected by designated project manager',
        approval: null,
        updatedAt: nowIso,
      }
      await this.publicationsTable.put(rejected.publicationId, rejected)
      await this.appendAudit({
        tenantId: rejected.tenantId,
        projectCode: rejected.projectCode,
        publicationId: rejected.publicationId,
        taskId: rejected.taskId,
        revisionId: rejected.revisionId,
        actorMemberId: input.actorMemberId,
        actorPersonKey: input.actorPersonKey,
        surface: input.surface,
        action: 'reject',
        outcome: 'allowed',
        reasonCode: null,
        destinationChatId: rejected.destinationChatId,
        platformMessageId: null,
      })
      return { record: rejected }
    }

    // Re-verify live task integrity, requester grant, bound route, complete fresh audience, and source readability!
    const liveCheck = await this.verifyLiveDispatchEligibility(current, {
      decidingManagerPersonKey: input.actorPersonKey,
      decidingManagerMemberId: input.actorMemberId,
      requireApprovedAudienceMatch: false,
      forceRefreshAudience: true,
    })
    if (!liveCheck.ok) {
      // Pre-approval suspension stays strictly separate from post-approval `suspended` and commits NO manager approval!
      const failedApprovalState: ProjectPublicationState = liveCheck.suspend ? 'approval_suspended' : 'suppressed'
      const updated: CloudProjectPublicationRecord = {
        ...current,
        state: failedApprovalState,
        decidedAt: null,
        decidedByMemberId: null,
        decidedByPersonKey: null,
        decisionSurface: null,
        decisionReason: null,
        approval: null,
        denialCode: liveCheck.code,
        lastError: liveCheck.reason,
        updatedAt: nowIso,
      }
      await this.publicationsTable.put(updated.publicationId, updated)
      await this.appendAudit({
        tenantId: updated.tenantId,
        projectCode: updated.projectCode,
        publicationId: updated.publicationId,
        taskId: updated.taskId,
        revisionId: updated.revisionId,
        actorMemberId: input.actorMemberId,
        actorPersonKey: input.actorPersonKey,
        surface: input.surface,
        action: liveCheck.suspend ? 'suspend' : 'suppress',
        outcome: 'denied',
        reasonCode: liveCheck.code,
        destinationChatId: updated.destinationChatId,
        platformMessageId: null,
      })
      throw new CloudProjectPublicationError(liveCheck.code, 403, liveCheck.reason, updated)
    }

    const approvedAudienceMemberKeys = canonicalizeGroupAudienceMembers(liveCheck.exposure.observation.members)
    if (approvedAudienceMemberKeys.length === 0) {
      const updated: CloudProjectPublicationRecord = {
        ...current,
        state: 'approval_suspended',
        decidedAt: null,
        decidedByMemberId: null,
        decidedByPersonKey: null,
        decisionSurface: null,
        decisionReason: null,
        approval: null,
        denialCode: 'AUDIENCE_UNRESOLVED',
        lastError: 'Approved group audience cannot be empty',
        updatedAt: nowIso,
      }
      await this.publicationsTable.put(updated.publicationId, updated)
      throw new CloudProjectPublicationError('AUDIENCE_UNRESOLVED', 403, 'Approved group audience cannot be empty', updated)
    }
    const approvedAudienceDigest = computeApprovedAudienceDigest(approvedAudienceMemberKeys)
    const approval: ProjectPublicationApprovalRecord = {
      decision: 'approve',
      bindingDigest: current.bindingDigest,
      taskId: current.taskId,
      revisionId: current.revisionId,
      destinationChatId: current.destinationChatId,
      destinationRouteId: current.destinationRouteId,
      payloadKind: current.payloadKind,
      summarySha256: current.summarySha256,
      artifactId: current.artifactId,
      artifactVersion: current.artifactVersion,
      artifactSha256: current.artifactSha256,
      approvedByMemberId: input.actorMemberId,
      approvedByPersonKey: input.actorPersonKey,
      surface: input.surface,
      approvedAt: nowIso,
      approvedAudienceMemberKeys: [...approvedAudienceMemberKeys],
      approvedAudienceDigest,
    }
    const approved: CloudProjectPublicationRecord = {
      ...current,
      state: 'approved_queued',
      decidedAt: nowIso,
      decidedByMemberId: input.actorMemberId,
      decidedByPersonKey: input.actorPersonKey,
      decisionSurface: input.surface,
      decisionReason: input.reason?.trim() || null,
      approval,
      denialCode: null,
      lastError: null,
      updatedAt: nowIso,
    }
    await this.publicationsTable.put(approved.publicationId, approved)
    await this.appendAudit({
      tenantId: approved.tenantId,
      projectCode: approved.projectCode,
      publicationId: approved.publicationId,
      taskId: approved.taskId,
      revisionId: approved.revisionId,
      actorMemberId: input.actorMemberId,
      actorPersonKey: input.actorPersonKey,
      surface: input.surface,
      action: 'approve',
      outcome: 'allowed',
      reasonCode: null,
      destinationChatId: approved.destinationChatId,
      platformMessageId: null,
    })

    if (input.autoDispatch === true && this.sender !== undefined) {
      const dispatched = await this.dispatchLocked(approved.publicationId)
      return { record: dispatched }
    }
    return { record: approved }
  }

  /**
   * Dispatch one approved project publication after verifying durable affirmative manager approval
   * and re-evaluating ALL live authorization, canonical group membership, and readable-source
   * invariants immediately before send.
   * Refuses unapproved records, suspends if group membership changed or is unresolved, and
   * suppresses if grants, route, source readability, or revision were revoked.
   *
   * @param publicationId - Durable project publication UUID.
   * @returns Updated durable publication record.
   */
  dispatchPublication(publicationId: string): Promise<CloudProjectPublicationRecord> {
    return this.serialized(() => this.dispatchLocked(publicationId))
  }

  private async verifyLiveDispatchEligibility(
    record: CloudProjectPublicationRecord,
    options: {
      readonly decidingManagerPersonKey: string
      readonly decidingManagerMemberId: string
      readonly requireApprovedAudienceMatch: boolean
      readonly approvedAudienceMemberKeys?: readonly string[] | null | undefined
      readonly forceRefreshAudience: boolean
    },
  ): Promise<
    | {
      readonly ok: true
      readonly exposure: {
        readonly revision: DeploymentRevisionRecord
        readonly route: BoundFeishuGroupRoute
        readonly observation: GroupMembershipObservation
        readonly grantKeys: readonly string[]
      }
    }
    | { readonly ok: false; readonly code: ProjectPublicationDenialCode; readonly reason: string; readonly suspend: boolean }
  > {
    if (!this.verifyImmutableBindingIntegrity(record)) {
      return {
        ok: false,
        code: 'BINDING_MISMATCH',
        reason: 'Stored publication content or binding digest failed integrity verification',
        suspend: false,
      }
    }
    const task = this.artifactStore.getTask(record.taskId)
    if (!task || task.executionStatus !== 'completed') {
      return { ok: false, code: 'TASK_NOT_FOUND', reason: 'Underlying task is unavailable', suspend: false }
    }
    if (record.payloadKind === 'artifact_version') {
      if (!record.artifactId || !record.artifactVersion || !record.artifactSha256) {
        return { ok: false, code: 'ARTIFACT_NOT_FOUND', reason: 'Artifact binding fields are missing', suspend: false }
      }
      const artifact = this.artifactStore.getArtifactVersion(record.artifactId, record.artifactVersion)
      if (!artifact || artifact.taskId !== record.taskId || artifact.sha256 !== record.artifactSha256) {
        return { ok: false, code: 'ARTIFACT_DIGEST_MISMATCH', reason: 'Artifact version or digest changed', suspend: false }
      }
    }
    if (!this.verifyPersonNotRevoked(record.projectCode, record.requesterPersonKey)) {
      return { ok: false, code: 'REQUESTER_REVOKED', reason: 'Task owner grant or membership was revoked', suspend: false }
    }
    if (record.requesterMemberId !== null) {
      const reqMember = this.deploymentStore.getOrgMember(record.requesterMemberId)
      if (
        !reqMember
        || reqMember.status !== 'active'
        || reqMember.removedAt !== null
        || !reqMember.authorizedProjects.includes(record.projectCode)
        || this.deploymentStore.hasAllDevicesRevoked(reqMember.memberId)
      ) {
        return { ok: false, code: 'REQUESTER_REVOKED', reason: 'Task owner organization membership was removed', suspend: false }
      }
    }

    // Active designated manager identity and membership are mandatory on every approval and dispatch.
    if (!this.verifyPersonNotRevoked(record.projectCode, options.decidingManagerPersonKey)) {
      return { ok: false, code: 'MANAGER_REVOKED', reason: 'Designated manager grant was revoked', suspend: false }
    }
    const mgrMember = this.deploymentStore.getOrgMember(options.decidingManagerMemberId)
    if (
      !mgrMember
      || mgrMember.status !== 'active'
      || mgrMember.removedAt !== null
      || !mgrMember.authorizedProjects.includes(record.projectCode)
      || this.deploymentStore.hasAllDevicesRevoked(mgrMember.memberId)
    ) {
      return { ok: false, code: 'MANAGER_REVOKED', reason: 'Designated manager membership was removed', suspend: false }
    }

    const exposure = await this.evaluateGroupExposureChecks({
      projectCode: record.projectCode,
      revisionId: record.revisionId,
      destinationChatId: record.destinationChatId,
      sourceRefs: record.sourceRefs,
      hasPrivateAttachments: task.hasPrivateAttachments,
      deliveryKey: record.deliveryKey,
      taskId: record.taskId,
      forceRefreshAudience: options.forceRefreshAudience,
    })
    if (!exposure.ok) {
      const suspend = exposure.suspend === true
        || exposure.code === 'AUDIENCE_UNRESOLVED'
        || exposure.code === 'AUDIENCE_UNGRANTED_MEMBER'
      return { ok: false, code: exposure.code, reason: exposure.reason, suspend }
    }
    const approvers = this.resolveDesignatedApproversForRevision(exposure.revision, exposure.route)
    if (!approvers.some(a => a.personKey === options.decidingManagerPersonKey)) {
      return {
        ok: false,
        code: 'MANAGER_REVOKED',
        reason: 'Deciding actor is no longer listed as a designated approver for this revision',
        suspend: false,
      }
    }

    if (options.requireApprovedAudienceMatch) {
      const approvedMembers = options.approvedAudienceMemberKeys
      if (approvedMembers === undefined || approvedMembers === null || approvedMembers.length === 0) {
        return {
          ok: false,
          code: 'AUDIENCE_UNRESOLVED',
          reason: 'Approved group audience snapshot is unavailable; re-approval is required before dispatch',
          suspend: true,
        }
      }
      const liveCanonical = canonicalizeGroupAudienceMembers(exposure.observation.members)
      const approvedSet = new Set(approvedMembers)
      const liveSet = new Set(liveCanonical)
      const added = liveCanonical.filter(member => !approvedSet.has(member))
      const removed = approvedMembers.filter(member => !liveSet.has(member))
      if (added.length > 0 || removed.length > 0) {
        const changes: string[] = []
        if (added.length > 0) changes.push(`${added.length} added`)
        if (removed.length > 0) changes.push(`${removed.length} removed`)
        return {
          ok: false,
          code: 'AUDIENCE_CHANGED',
          reason: `Live group membership changed since manager approval (${changes.join(', ')}); dispatch suspended`,
          suspend: true,
        }
      }
    }

    return { ok: true, exposure }
  }

  private async dispatchLocked(publicationId: string): Promise<CloudProjectPublicationRecord> {
    const current = this.publicationsTable.get(publicationId)
    if (!current) {
      throw new CloudProjectPublicationError('PUBLICATION_NOT_FOUND', 404, `Publication '${publicationId}' was not found`)
    }
    if (isProjectWorkspaceReviewRecord(current)) {
      if (current.state === 'sent') return current
      throw new CloudProjectPublicationError(
        'INVALID_STATE_TRANSITION',
        409,
        `Project handoff/disclosure review in state '${current.state}' is delivered atomically upon manager approval and cannot be dispatched separately`,
        current,
      )
    }
    if (current.state === 'sent') return current
    if (current.state === 'uncertain') {
      throw new CloudProjectPublicationError(
        'INVALID_STATE_TRANSITION',
        409,
        'Uncertain delivery requires explicit reconciliation before any retry',
        current,
      )
    }
    const durableApproval = this.verifyDurableApproval(current)
    if (!durableApproval.ok) {
      throw new CloudProjectPublicationError(
        durableApproval.isUnapproved ? 'INVALID_STATE_TRANSITION' : 'BINDING_MISMATCH',
        409,
        durableApproval.reason,
        this.presentRecord(current, this.now().getTime()),
      )
    }
    if (current.state !== 'approved_queued' && current.state !== 'suspended') {
      throw new CloudProjectPublicationError(
        'INVALID_STATE_TRANSITION',
        409,
        `Publication in state '${current.state}' cannot be dispatched`,
        current,
      )
    }

    const nowIso = this.now().toISOString()
    const check = await this.verifyLiveDispatchEligibility(current, {
      decidingManagerPersonKey: durableApproval.approvedByPersonKey,
      decidingManagerMemberId: durableApproval.approvedByMemberId,
      requireApprovedAudienceMatch: true,
      approvedAudienceMemberKeys: durableApproval.approvedAudienceMemberKeys,
      forceRefreshAudience: true,
    })
    if (!check.ok) {
      const nextState: ProjectPublicationState = check.suspend ? 'suspended' : 'suppressed'
      const updated: CloudProjectPublicationRecord = {
        ...current,
        state: nextState,
        denialCode: check.code,
        lastError: check.reason,
        updatedAt: nowIso,
      }
      await this.publicationsTable.put(updated.publicationId, updated)
      await this.appendAudit({
        tenantId: updated.tenantId,
        projectCode: updated.projectCode,
        publicationId: updated.publicationId,
        taskId: updated.taskId,
        revisionId: updated.revisionId,
        actorMemberId: updated.decidedByMemberId,
        actorPersonKey: updated.decidedByPersonKey,
        surface: 'system_dispatch',
        action: check.suspend ? 'suspend' : 'suppress',
        outcome: 'denied',
        reasonCode: check.code,
        destinationChatId: updated.destinationChatId,
        platformMessageId: null,
      })
      return updated
    }

    if (!this.sender) {
      throw new CloudProjectPublicationError(
        'SENDER_UNAVAILABLE',
        503,
        'Outbound group sender is not connected to dispatch approved publication',
        current,
      )
    }

    const sending: CloudProjectPublicationRecord = {
      ...current,
      state: 'sending',
      sendAttempts: current.sendAttempts + 1,
      lastAttemptAt: nowIso,
      denialCode: null,
      lastError: null,
      updatedAt: nowIso,
    }
    await this.publicationsTable.put(sending.publicationId, sending)

    let outcome: TextPublicationSendOutcome
    try {
      outcome = await this.sender.sendApprovedPublication({
        publicationId: sending.publicationId,
        idempotencyKey: sending.idempotencyKey,
        appId: sending.destinationAppId,
        feishuTenantId: sending.destinationFeishuTenantId,
        destinationChatId: sending.destinationChatId,
        text: sending.summaryText,
        summarySha256: sending.summarySha256,
        taskId: sending.taskId,
        revisionId: sending.revisionId,
        artifactId: sending.artifactId,
        artifactVersion: sending.artifactVersion,
        artifactSha256: sending.artifactSha256,
      })
    } catch (error) {
      outcome = normalizeSendError(error)
    }

    const doneIso = this.now().toISOString()
    if (outcome.kind === 'sent') {
      const cleanId = outcome.platformMessageId.trim()
      if (cleanId === '') {
        const uncertain: CloudProjectPublicationRecord = {
          ...sending,
          state: 'uncertain',
          lastError: 'Outbound sender reported sent without a non-empty platformMessageId',
          updatedAt: doneIso,
        }
        await this.publicationsTable.put(uncertain.publicationId, uncertain)
        await this.appendAudit({
          tenantId: uncertain.tenantId,
          projectCode: uncertain.projectCode,
          publicationId: uncertain.publicationId,
          taskId: uncertain.taskId,
          revisionId: uncertain.revisionId,
          actorMemberId: uncertain.decidedByMemberId,
          actorPersonKey: uncertain.decidedByPersonKey,
          surface: 'system_dispatch',
          action: 'dispatch',
          outcome: 'uncertain',
          reasonCode: null,
          destinationChatId: uncertain.destinationChatId,
          platformMessageId: null,
        })
        return uncertain
      }
      const sent: CloudProjectPublicationRecord = {
        ...sending,
        state: 'sent',
        sentAt: doneIso,
        platformMessageId: cleanId,
        updatedAt: doneIso,
      }
      await this.publicationsTable.put(sent.publicationId, sent)
      if (sent.payloadKind === 'artifact_version' && sent.artifactId && sent.artifactVersion && sent.artifactSha256) {
        await this.artifactStore.markArtifactApprovedForGroup({
          artifactId: sent.artifactId,
          version: sent.artifactVersion,
          expectedSha256: sent.artifactSha256,
          groupChatId: sent.destinationChatId,
          publicationId: sent.publicationId,
          actorMemberId: sent.decidedByMemberId,
        })
      }
      await this.appendAudit({
        tenantId: sent.tenantId,
        projectCode: sent.projectCode,
        publicationId: sent.publicationId,
        taskId: sent.taskId,
        revisionId: sent.revisionId,
        actorMemberId: sent.decidedByMemberId,
        actorPersonKey: sent.decidedByPersonKey,
        surface: 'system_dispatch',
        action: 'dispatch',
        outcome: 'sent',
        reasonCode: null,
        destinationChatId: sent.destinationChatId,
        platformMessageId: cleanId,
      })
      return sent
    }

    if (outcome.kind === 'uncertain') {
      const uncertain: CloudProjectPublicationRecord = {
        ...sending,
        state: 'uncertain',
        lastError: outcome.error.slice(0, 512),
        updatedAt: doneIso,
      }
      await this.publicationsTable.put(uncertain.publicationId, uncertain)
      await this.appendAudit({
        tenantId: uncertain.tenantId,
        projectCode: uncertain.projectCode,
        publicationId: uncertain.publicationId,
        taskId: uncertain.taskId,
        revisionId: uncertain.revisionId,
        actorMemberId: uncertain.decidedByMemberId,
        actorPersonKey: uncertain.decidedByPersonKey,
        surface: 'system_dispatch',
        action: 'dispatch',
        outcome: 'uncertain',
        reasonCode: null,
        destinationChatId: uncertain.destinationChatId,
        platformMessageId: null,
      })
      return uncertain
    }

    const failed: CloudProjectPublicationRecord = {
      ...sending,
      state: outcome.retryable ? 'approved_queued' : 'failed',
      lastError: outcome.error.slice(0, 512),
      updatedAt: doneIso,
    }
    await this.publicationsTable.put(failed.publicationId, failed)
    await this.appendAudit({
      tenantId: failed.tenantId,
      projectCode: failed.projectCode,
      publicationId: failed.publicationId,
      taskId: failed.taskId,
      revisionId: failed.revisionId,
      actorMemberId: failed.decidedByMemberId,
      actorPersonKey: failed.decidedByPersonKey,
      surface: 'system_dispatch',
      action: 'dispatch',
      outcome: 'failed',
      reasonCode: null,
      destinationChatId: failed.destinationChatId,
      platformMessageId: null,
    })
    return failed
  }

  /**
   * Recover interrupted `sending` records after restart by marking them `uncertain` so no
   * ambiguous send is ever replayed blindly, and normalize any pre-existing unapproved legacy
   * `suspended` records to `approval_suspended` (or `expired`) so they cannot be dispatched
   * without explicit designated-manager authorization.
   *
   * @returns Number of in-flight `sending` records moved to `uncertain`.
   */
  recoverInterruptedDispatches(): Promise<number> {
    return this.serialized(async () => {
      const nowMs = this.now().getTime()
      const nowIso = new Date(nowMs).toISOString()
      let count = 0
      for (const [, record] of this.publicationsTable.entries()) {
        if (record.state === 'sending') {
          const uncertain: CloudProjectPublicationRecord = {
            ...record,
            state: 'uncertain',
            lastError: 'Runtime restarted while outbound group publication was in flight; reconcile before retry',
            updatedAt: nowIso,
          }
          await this.publicationsTable.put(uncertain.publicationId, uncertain)
          count += 1
          continue
        }
        if (this.isLegacyPreApprovalSuspended(record)) {
          const normalized: CloudProjectPublicationRecord = {
            ...record,
            state: Date.parse(record.expiresAt) <= nowMs ? 'expired' : 'approval_suspended',
            approval: null,
            updatedAt: nowIso,
          }
          await this.publicationsTable.put(normalized.publicationId, normalized)
        }
      }
      return count
    })
  }

  /**
   * Explicitly reconcile an `uncertain` delivery as an active designated project manager.
   *
   * @param device - Authenticated enrolled organization device of the designated manager.
   * @param input - Reconciliation outcome, reason, and optional confirmed `platformMessageId`.
   * @returns Reconciled durable publication record.
   */
  reconcileUncertainPublication(
    device: AuthenticatedOrgDevice,
    input: ReconcileProjectPublicationInput,
  ): Promise<{ readonly record: CloudProjectPublicationRecord }> {
    return this.serialized(async () => {
      const current = this.publicationsTable.get(input.publicationId)
      if (!current) {
        throw new CloudProjectPublicationError('PUBLICATION_NOT_FOUND', 404, `Publication '${input.publicationId}' was not found`)
      }
      if (current.state !== 'uncertain') {
        throw new CloudProjectPublicationError(
          'INVALID_STATE_TRANSITION',
          409,
          `Only 'uncertain' publications can be reconciled; got '${current.state}'`,
          current,
        )
      }
      const revision = this.deploymentStore.getRevision(current.revisionId)
      const route = this.deploymentStore.listBoundGroupRoutes().find(r => r.routeId === current.destinationRouteId)
      if (!revision || !route) {
        throw new CloudProjectPublicationError('DESTINATION_NOT_BOUND', 403, 'Published revision or bound route is unavailable', current)
      }
      if (isRevisionRevokedOrUnavailable(revision) && input.outcome === 'confirmed_not_sent_retry') {
        throw new CloudProjectPublicationError('REVISION_REVOKED', 403, `Revision '${current.revisionId}' was revoked and cannot be retried`, current)
      }
      const managerAuth = this.isMemberDesignatedManagerFor(device, current.projectCode, revision, route)
      if (!managerAuth.ok) {
        throw new CloudProjectPublicationError(managerAuth.code, 403, managerAuth.reason, current)
      }
      this.verifyAndConsumeActionProofLocked(device, current, {
        action: 'reconcile',
        reconcileOutcome: input.outcome,
        platformMessageId: input.platformMessageId,
        actionProof: input.actionProof,
      })
      if (
        (input.expectedTaskId !== undefined && input.expectedTaskId !== current.taskId)
        || (input.expectedRevisionId !== undefined && input.expectedRevisionId !== current.revisionId)
        || (input.expectedDestinationChatId !== undefined && input.expectedDestinationChatId !== current.destinationChatId)
        || (input.expectedBindingDigest !== undefined && input.expectedBindingDigest !== current.bindingDigest)
        || (input.expectedSummarySha256 !== undefined && input.expectedSummarySha256 !== current.summarySha256)
        || (input.expectedArtifactId !== undefined && input.expectedArtifactId !== current.artifactId)
        || (input.expectedArtifactVersion !== undefined && input.expectedArtifactVersion !== current.artifactVersion)
        || (input.expectedArtifactSha256 !== undefined && input.expectedArtifactSha256 !== current.artifactSha256)
      ) {
        throw new CloudProjectPublicationError(
          'BINDING_MISMATCH',
          409,
          'Reconciliation payload does not match the exact pinned task, revision, content digest, or destination',
          current,
        )
      }
      if (input.outcome === 'confirmed_sent' || input.outcome === 'confirmed_not_sent_retry') {
        const durableApproval = this.verifyDurableApproval(current)
        if (!durableApproval.ok) {
          throw new CloudProjectPublicationError(
            durableApproval.isUnapproved ? 'INVALID_STATE_TRANSITION' : 'BINDING_MISMATCH',
            409,
            durableApproval.reason,
            current,
          )
        }
      }
      const nowIso = this.now().toISOString()
      const settlement = {
        outcome: input.outcome,
        settledByMemberId: device.memberId,
        settledByPersonKey: managerAuth.personKey,
        settledAt: nowIso,
        reason: input.reason.trim().slice(0, 512) || 'Reconciled by designated manager',
        platformMessageId: input.platformMessageId?.trim() || null,
      } as const

      let updated: CloudProjectPublicationRecord
      if (input.outcome === 'confirmed_sent') {
        if (!settlement.platformMessageId) {
          throw new CloudProjectPublicationError(
            'SUMMARY_INVALID',
            400,
            'platformMessageId is required when settling as confirmed_sent',
            current,
          )
        }
        updated = {
          ...current,
          state: 'sent',
          sentAt: nowIso,
          platformMessageId: settlement.platformMessageId,
          settlement,
          lastError: null,
          updatedAt: nowIso,
        }
        if (updated.payloadKind === 'artifact_version' && updated.artifactId && updated.artifactVersion && updated.artifactSha256) {
          await this.artifactStore.markArtifactApprovedForGroup({
            artifactId: updated.artifactId,
            version: updated.artifactVersion,
            expectedSha256: updated.artifactSha256,
            groupChatId: updated.destinationChatId,
            publicationId: updated.publicationId,
            actorMemberId: device.memberId,
          })
        }
      } else if (input.outcome === 'confirmed_not_sent_retry') {
        updated = {
          ...current,
          state: 'approved_queued',
          settlement,
          lastError: null,
          updatedAt: nowIso,
        }
      } else {
        updated = {
          ...current,
          state: 'suppressed',
          settlement,
          lastError: settlement.reason,
          updatedAt: nowIso,
        }
      }
      await this.publicationsTable.put(updated.publicationId, updated)
      await this.appendAudit({
        tenantId: updated.tenantId,
        projectCode: updated.projectCode,
        publicationId: updated.publicationId,
        taskId: updated.taskId,
        revisionId: updated.revisionId,
        actorMemberId: device.memberId,
        actorPersonKey: managerAuth.personKey,
        surface: 'desktop_broker',
        action: 'reconcile',
        outcome: updated.state === 'sent' ? 'sent' : 'allowed',
        reasonCode: null,
        destinationChatId: updated.destinationChatId,
        platformMessageId: updated.platformMessageId,
      })
      return { record: updated }
    })
  }

  /**
   * List redacted project publication audit log entries newest-first.
   *
   * @returns Redacted audit entries.
   */
  listAuditEntries(): readonly ProjectPublicationAuditEntry[] {
    return [...this.auditLogTable.entries()]
      .map(([, value]) => value)
      .sort((a, b) => b.at.localeCompare(a.at))
  }

  private async appendAudit(entry: Omit<ProjectPublicationAuditEntry, 'id' | 'at'>): Promise<void> {
    const full: ProjectPublicationAuditEntry = {
      ...entry,
      id: randomUUID(),
      at: this.now().toISOString(),
    }
    await this.auditLogTable.put(full.id, full)
  }

  private serialized<T>(work: () => Promise<T> | T): Promise<T> {
    const next = this.serialTail.then(work, work)
    this.serialTail = next.then(() => undefined, () => undefined)
    return next
  }
}

/**
 * Durable Phase B task progress projection, versioned immutable deliverable artifact store,
 * task-scoped attachment records, chunked digest-verified downloads, and live audience authorization.
 *
 * Stored in its own dedicated versioned SQLite domain (`im_cloud_artifacts`, schema v1) beside
 * `im_cloud_deployment` so Phase A `v4 <-> v5` upgrade and binary-rollback recovery remain untouched.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/cloud-artifact-store
 */

import { createHash, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, open, readdir, readFile, realpath, rename } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { defineDomain, domainTable, type Domain, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import {
  evaluateDisclosurePolicy,
  type DisclosureSourceOrigin,
} from './cloud-disclosure-handoff.ts'
import type { PublicationAudienceScope } from './cloud-org-schema.ts'
import { inboundAttachmentKindSchema } from './inbound-attachments.ts'

const SHA256_HEX_RE = /^[0-9a-f]{64}$/

/** SQLite storage domain name for Phase B task progress, attachments, and immutable artifacts. */
export const CLOUD_ARTIFACTS_DOMAIN_NAME = 'im_cloud_artifacts'

/** Current schema version for `im_cloud_artifacts`. */
export const CLOUD_ARTIFACTS_SCHEMA_VERSION = 1

/** Maximum chunk size permitted per authenticated artifact download call (256 KiB). */
export const MAX_ARTIFACT_DOWNLOAD_CHUNK_BYTES = 262_144

/** Default maximum single artifact size sealed from task drafts (16 MiB). */
export const DEFAULT_MAX_ARTIFACT_BYTES = 16 * 1024 * 1024

/** Default maximum number of draft deliverables auto-sealed per task settlement. */
export const DEFAULT_MAX_AUTO_SEALED_ARTIFACTS = 16

/** Deliverable artifact categories produced by Phase B runs. */
export const artifactKindSchema = z.enum(['draft', 'report', 'checklist', 'table'])

/** Deliverable artifact kind. */
export type ArtifactKind = z.infer<typeof artifactKindSchema>

/** Durable task progress, delivery settlement, and source-citation projection for one cloud task. */
export const cloudTaskProgressRecordSchema = z.object({
  taskId: z.string().min(1),
  deliveryKey: z.string().min(1),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  employeeId: z.string().min(1),
  revisionId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  snapshotVersion: z.string().min(1),
  title: z.string().min(1).max(256),
  ownerPersonKey: z.string().min(1),
  ownerMemberId: z.string().min(1).nullable(),
  originAudience: z.enum(['private', 'group']),
  boundGroupChatId: z.string().min(1).nullable(),
  recipientPolicy: z.enum(['dm_only', 'group_notice_and_dm', 'approved_snapshot_to_group', 'group_reply']),
  executionStatus: z.enum(['admitted', 'completed', 'failed', 'cancelled']),
  deliveryStatus: z.enum(['pending', 'sent', 'unknown', 'suppressed']),
  deliveryChannel: z.enum(['feishu', 'dingtalk']).default('feishu'),
  deliveryReceiptKind: z.enum(['none', 'platform_message_id', 'platform_accepted', 'recipient_confirmed']).default('none'),
  recipientConfirmedAt: z.iso.datetime().nullable().default(null),
  clarificationStatus: z.enum(['none', 'pending', 'answered', 'expired', 'cancelled']).default('none'),
  pendingClarificationId: z.string().min(1).nullable().default(null),
  workflowRunId: z.string().min(1).nullable().default(null),
  workflowStep: z.string().min(1).nullable().default(null),
  workflowState: z.enum(['running', 'completed', 'failed', 'revoked', 'uncertain']).nullable().default(null),
  deliveryMessageId: z.string().min(1).nullable(),
  deliveryDestination: z.string().min(1).nullable(),
  resultText: z.string().nullable(),
  resultSha256: z.string().regex(SHA256_HEX_RE).nullable(),
  sourceRefs: z.array(z.string().min(1)).default([]),
  sourceFileDigests: z.record(z.string().min(1), z.string().regex(SHA256_HEX_RE)).default({}),
  hasPrivateAttachments: z.boolean().default(false),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  completedAt: z.iso.datetime().nullable(),
}).strict()

/** Durable task progress record. */
export type CloudTaskProgressRecord = z.infer<typeof cloudTaskProgressRecordSchema>

/** Durable metadata for one parsed or rejected inbound attachment bound strictly to task, owner, and audience. */
export const cloudTaskAttachmentRecordSchema = z.object({
  key: z.string().min(1),
  attachmentId: z.string().min(1),
  taskId: z.string().min(1),
  deliveryKey: z.string().min(1),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  ownerPersonKey: z.string().min(1),
  audience: z.enum(['private', 'group']),
  boundGroupChatId: z.string().min(1).nullable(),
  fileName: z.string().min(1).max(256),
  declaredKind: inboundAttachmentKindSchema,
  verifiedKind: inboundAttachmentKindSchema.nullable(),
  verifiedMimeType: z.string().min(1).nullable(),
  rawSha256: z.string().regex(SHA256_HEX_RE),
  rawBytes: z.number().int().nonnegative(),
  parsedSha256: z.string().regex(SHA256_HEX_RE).nullable(),
  status: z.enum(['parsed', 'rejected_type_mismatch', 'rejected_oversized', 'rejected_unqualified_model', 'parse_failed']),
  reason: z.string().nullable(),
  imageWidth: z.number().int().positive().nullable().optional(),
  imageHeight: z.number().int().positive().nullable().optional(),
  createdAt: z.iso.datetime(),
}).strict()

/** Durable task-scoped attachment metadata record. */
export type CloudTaskAttachmentRecord = z.infer<typeof cloudTaskAttachmentRecordSchema>

/** Durable metadata for one immutable, versioned task deliverable artifact. */
export const cloudArtifactVersionRecordSchema = z.object({
  key: z.string().min(1),
  artifactId: z.uuid(),
  version: z.number().int().positive(),
  versionLabel: z.string().regex(/^v[1-9]\d*$/),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  taskId: z.string().min(1),
  deliveryKey: z.string().min(1),
  employeeId: z.string().min(1),
  revisionId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  snapshotVersion: z.string().min(1),
  kind: artifactKindSchema,
  title: z.string().min(1).max(256),
  fileName: z.string().min(1).max(256),
  mimeType: z.string().min(1).max(256),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(SHA256_HEX_RE),
  ownerPersonKey: z.string().min(1),
  ownerMemberId: z.string().min(1).nullable(),
  originAudience: z.enum(['private', 'group']),
  boundGroupChatId: z.string().min(1).nullable(),
  sourceRefs: z.array(z.string().min(1)).default([]),
  approvedGroupChatIds: z.array(z.string().min(1)).default([]),
  approvedPublicationIds: z.array(z.string().min(1)).default([]),
  storageRelPath: z.string().min(1),
  createdAt: z.iso.datetime(),
}).strict()

/** Durable versioned artifact record. */
export type CloudArtifactVersionRecord = z.infer<typeof cloudArtifactVersionRecordSchema>

/** Redacted audit record for artifact sealing, access, chunk download, and approval events. */
export const cloudArtifactAuditEntrySchema = z.object({
  id: z.string().min(1),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  taskId: z.string().min(1),
  artifactId: z.string().min(1).nullable(),
  version: z.number().int().positive().nullable(),
  actorMemberId: z.string().min(1).nullable(),
  deviceId: z.string().min(1).nullable(),
  action: z.enum(['seal', 'task_read', 'artifact_list', 'artifact_chunk', 'group_approve']),
  outcome: z.enum(['allowed', 'denied']),
  reasonCode: z.string().min(1).nullable(),
  at: z.iso.datetime(),
}).strict()

/** Redacted artifact access audit entry (omits private inputs, prompts, and file bodies). */
export type CloudArtifactAuditEntry = z.infer<typeof cloudArtifactAuditEntrySchema>

/** Versioned storage domain specification for `im_cloud_artifacts`. */
export const cloudArtifactsDomainSpec = defineDomain({
  name: CLOUD_ARTIFACTS_DOMAIN_NAME,
  version: CLOUD_ARTIFACTS_SCHEMA_VERSION,
  tables: {
    task_records: domainTable<string, CloudTaskProgressRecord>(cloudTaskProgressRecordSchema),
    task_attachments: domainTable<string, CloudTaskAttachmentRecord>(cloudTaskAttachmentRecordSchema),
    artifact_versions: domainTable<string, CloudArtifactVersionRecord>(cloudArtifactVersionRecordSchema),
    artifact_audit: domainTable<string, CloudArtifactAuditEntry>(cloudArtifactAuditEntrySchema),
  },
})

/** Redacted public view of one immutable artifact version returned over enrolled-device HTTPS. */
export const publicArtifactVersionViewSchema = cloudArtifactVersionRecordSchema.omit({
  key: true,
  storageRelPath: true,
})

/** Public wire view of one immutable artifact version. */
export type PublicArtifactVersionView = z.infer<typeof publicArtifactVersionViewSchema>

/** Redacted public view of one task attachment record returned over enrolled-device HTTPS. */
export const publicTaskAttachmentViewSchema = cloudTaskAttachmentRecordSchema.omit({
  key: true,
})

/** Public wire view of one task attachment record. */
export type PublicTaskAttachmentView = z.infer<typeof publicTaskAttachmentViewSchema>

/**
 * Derive the authoritative disclosure audience scope for an immutable cloud task deliverable.
 * Private task deliverables stay `'narrow'` until explicitly approved for a bound project group.
 *
 * @param record - Artifact version origin audience and approved group chat list.
 * @returns `'project_members'` when group-originated or group-approved; otherwise `'narrow'`.
 */
export function deriveArtifactSourceAudienceScope(
  record: Pick<CloudArtifactVersionRecord, 'originAudience' | 'approvedGroupChatIds'>,
): PublicationAudienceScope {
  return record.originAudience === 'group' || record.approvedGroupChatIds.length > 0
    ? 'project_members'
    : 'narrow'
}

/** Chunk payload returned by authenticated chunked artifact download. */
export interface ArtifactDownloadChunkResult {
  readonly taskId: string
  readonly artifactId: string
  readonly version: number
  readonly versionLabel: string
  readonly kind: ArtifactKind
  readonly title: string
  readonly fileName: string
  readonly mimeType: string
  readonly totalBytes: number
  readonly sha256: string
  readonly offset: number
  readonly chunkBytes: number
  readonly nextOffset: number
  readonly done: boolean
  readonly chunkSha256: string
  readonly dataBase64: string
  readonly tenantId: string
  readonly projectCode: string
  readonly revisionId: string
  readonly generation: number
  readonly snapshotVersion: string
  readonly sourceRefs: readonly string[]
  /** Authoritative disclosure scope (`narrow` for unapproved private deliverables, `project_members` when group-approved). */
  readonly sourceAudienceScope?: PublicationAudienceScope | undefined
}

/** Closed error codes thrown by {@link CloudArtifactStore}. */
export type CloudArtifactErrorCode =
  | 'ARTIFACT_NOT_FOUND'
  | 'ARTIFACT_DIGEST_MISMATCH'
  | 'ARTIFACT_OVERSIZED'
  | 'ARTIFACT_PATH_UNSAFE'
  | 'INVALID_CHUNK_RANGE'
  | 'TASK_NOT_FOUND'
  | 'PERSONAL_CONNECTOR_OUTPUT_BLOCKED'
  | 'RENEWED_PUBLICATION_REVIEW_REQUIRED'
  | 'AUDIENCE_ESCALATION_BLOCKED'
  | 'UNVERIFIABLE_SOURCE_DIGEST'

/** Typed error raised by {@link CloudArtifactStore}. */
export class CloudArtifactError extends Error {
  /**
   * @param code - Closed artifact error code.
   * @param message - Safe diagnostic message.
   */
  constructor(
    readonly code: CloudArtifactErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'CloudArtifactError'
  }
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

function sanitizeDeliverableFileName(raw: string): string {
  const leaf = basename(raw.replaceAll('\\', '/')).replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (leaf === '' || leaf === '.' || leaf === '..' || leaf.includes('/') || leaf.includes('\\')) {
    throw new CloudArtifactError('ARTIFACT_PATH_UNSAFE', `Unsafe artifact fileName '${raw}'`)
  }
  return leaf.slice(0, 200)
}

function inferDeliverableKindAndMime(fileName: string): { readonly kind: ArtifactKind; readonly mimeType: string } {
  const lower = fileName.toLowerCase()
  const ext = extname(lower)
  if (ext === '.csv') return { kind: 'table', mimeType: 'text/csv' }
  if (ext === '.tsv') return { kind: 'table', mimeType: 'text/tab-separated-values' }
  if (ext === '.json') return { kind: 'report', mimeType: 'application/json' }
  if (lower.includes('checklist') || lower.includes('清单')) {
    return { kind: 'checklist', mimeType: ext === '.md' ? 'text/markdown' : 'text/plain' }
  }
  if (lower.includes('report') || lower.includes('报告') || lower.includes('summary') || lower.includes('brief')) {
    return { kind: 'report', mimeType: ext === '.md' ? 'text/markdown' : 'text/plain' }
  }
  if (ext === '.md') return { kind: 'draft', mimeType: 'text/markdown' }
  return { kind: 'draft', mimeType: 'text/plain' }
}

/**
 * Sole-writer store for Phase B task progress, attachment records, and content-verified immutable artifacts.
 */
export class CloudArtifactStore {
  private readonly taskRecordsTable: KvTable<string, CloudTaskProgressRecord>
  private readonly taskAttachmentsTable: KvTable<string, CloudTaskAttachmentRecord>
  private readonly artifactVersionsTable: KvTable<string, CloudArtifactVersionRecord>
  private readonly artifactAuditTable: KvTable<string, CloudArtifactAuditEntry>
  private readonly artifactsRoot: string
  private readonly maxArtifactBytes: number
  private readonly now: () => Date

  /**
   * @param domain - Open `im_cloud_artifacts` storage domain.
   * @param publishRoot - Tenant publish root; immutable artifact bytes live under `<publishRoot>/artifacts`.
   * @param options - Optional byte ceiling and injectable clock.
   */
  constructor(
    domain: Domain<typeof cloudArtifactsDomainSpec>,
    publishRoot: string,
    options: {
      readonly maxArtifactBytes?: number | undefined
      readonly now?: (() => Date) | undefined
    } = {},
  ) {
    this.taskRecordsTable = domain.table('task_records')
    this.taskAttachmentsTable = domain.table('task_attachments')
    this.artifactVersionsTable = domain.table('artifact_versions')
    this.artifactAuditTable = domain.table('artifact_audit')
    this.artifactsRoot = join(resolve(publishRoot), 'artifacts')
    this.maxArtifactBytes = options.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES
    this.now = options.now ?? (() => new Date())
  }

  /**
   * Create or update a task progress record when a published delivery is admitted.
   *
   * @param input - Initial task metadata pinned at admission.
   * @returns Persisted task progress record.
   */
  async recordTaskAdmitted(input: {
    readonly taskId: string
    readonly deliveryKey: string
    readonly tenantId: string
    readonly projectCode: string
    readonly employeeId: string
    readonly revisionId: string
    readonly generation: number
    readonly snapshotVersion: string
    readonly title: string
    readonly ownerPersonKey: string
    readonly ownerMemberId: string | null
    readonly originAudience: 'private' | 'group'
    readonly boundGroupChatId: string | null
    readonly recipientPolicy: CloudTaskProgressRecord['recipientPolicy']
    readonly deliveryChannel?: 'feishu' | 'dingtalk' | undefined
    readonly initialSourceRefs?: readonly string[] | undefined
    readonly hasPrivateAttachments?: boolean | undefined
  }): Promise<CloudTaskProgressRecord> {
    const nowIso = this.now().toISOString()
    const existing = this.taskRecordsTable.get(input.taskId)
    const mergedRefs = [...new Set([...(existing?.sourceRefs ?? []), ...(input.initialSourceRefs ?? [])])]
    const record: CloudTaskProgressRecord = {
      taskId: input.taskId,
      deliveryKey: input.deliveryKey,
      tenantId: input.tenantId,
      projectCode: input.projectCode,
      employeeId: input.employeeId,
      revisionId: input.revisionId,
      generation: input.generation,
      snapshotVersion: input.snapshotVersion,
      title: input.title.trim().slice(0, 256) || input.taskId,
      ownerPersonKey: input.ownerPersonKey,
      ownerMemberId: input.ownerMemberId ?? existing?.ownerMemberId ?? null,
      originAudience: input.originAudience,
      boundGroupChatId: input.boundGroupChatId,
      recipientPolicy: input.recipientPolicy,
      executionStatus: existing?.executionStatus ?? 'admitted',
      deliveryStatus: existing?.deliveryStatus ?? 'pending',
      deliveryChannel: input.deliveryChannel ?? existing?.deliveryChannel ?? 'feishu',
      deliveryReceiptKind: existing?.deliveryReceiptKind ?? 'none',
      recipientConfirmedAt: existing?.recipientConfirmedAt ?? null,
      clarificationStatus: existing?.clarificationStatus ?? 'none',
      pendingClarificationId: existing?.pendingClarificationId ?? null,
      workflowRunId: existing?.workflowRunId ?? null,
      workflowStep: existing?.workflowStep ?? null,
      workflowState: existing?.workflowState ?? null,
      deliveryMessageId: existing?.deliveryMessageId ?? null,
      deliveryDestination: existing?.deliveryDestination ?? null,
      resultText: existing?.resultText ?? null,
      resultSha256: existing?.resultSha256 ?? null,
      sourceRefs: mergedRefs,
      sourceFileDigests: existing?.sourceFileDigests ?? {},
      hasPrivateAttachments: (existing?.hasPrivateAttachments ?? false) || (input.hasPrivateAttachments ?? false),
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
      completedAt: existing?.completedAt ?? null,
    }
    await this.taskRecordsTable.put(record.taskId, record)
    return record
  }

  /**
   * Append cited snapshot file references and digests read or searched during task execution.
   *
   * @param taskId - Task identifier.
   * @param refs - Snapshot-relative paths or attachment references (`attachment:<id>`).
   * @param fileDigests - Optional map of snapshot-relative file path to verified SHA-256 digest.
   * @returns Updated task progress record, or undefined if the task is unknown.
   */
  async recordTaskSourceCitations(
    taskId: string,
    refs: readonly string[],
    fileDigests?: Readonly<Record<string, string>>,
  ): Promise<CloudTaskProgressRecord | undefined> {
    const existing = this.taskRecordsTable.get(taskId)
    if (!existing) return undefined
    const nextRefs = [...new Set([...existing.sourceRefs, ...refs.filter(r => r.trim() !== '')])]
    const nextDigests = { ...existing.sourceFileDigests, ...(fileDigests ?? {}) }
    const hasPrivateAttachments = existing.hasPrivateAttachments
      || nextRefs.some(ref => ref.startsWith('attachment:'))
    const updated: CloudTaskProgressRecord = {
      ...existing,
      sourceRefs: nextRefs,
      sourceFileDigests: nextDigests,
      hasPrivateAttachments,
      updatedAt: this.now().toISOString(),
    }
    await this.taskRecordsTable.put(taskId, updated)
    return updated
  }

  /**
   * Record a parsed or rejected inbound attachment bound strictly to this task, owner, and audience.
   *
   * @param input - Validated attachment intake metadata.
   * @returns Persisted attachment record.
   */
  async recordTaskAttachment(input: Omit<CloudTaskAttachmentRecord, 'key' | 'createdAt'>): Promise<CloudTaskAttachmentRecord> {
    const record: CloudTaskAttachmentRecord = {
      ...input,
      key: `${input.taskId}:${input.attachmentId}`,
      createdAt: this.now().toISOString(),
    }
    await this.taskAttachmentsTable.put(record.key, record)
    if (input.status === 'parsed' && input.audience === 'private') {
      await this.recordTaskSourceCitations(input.taskId, [`attachment:${input.attachmentId}`])
    }
    return record
  }

  /**
   * Update durable execution outcome (`completed`, `failed`, or `cancelled`) and optional final result text.
   *
   * @param deliveryKey - Delivery key matching the task.
   * @param update - Terminal execution status and optional sanitized result text.
   * @returns Updated task progress record, or undefined if no task matches `deliveryKey`.
   */
  async recordTaskExecutionOutcome(
    deliveryKey: string,
    update: {
      readonly executionStatus: 'completed' | 'failed' | 'cancelled'
      readonly resultText?: string | null | undefined
    },
  ): Promise<CloudTaskProgressRecord | undefined> {
    const existing = this.findTaskByDeliveryKey(deliveryKey)
    if (!existing) return undefined
    const nowIso = this.now().toISOString()
    const resultText = update.resultText !== undefined ? update.resultText : existing.resultText
    const resultSha256 = resultText !== null
      ? createHash('sha256').update(resultText, 'utf8').digest('hex')
      : existing.resultSha256
    const updated: CloudTaskProgressRecord = {
      ...existing,
      executionStatus: update.executionStatus,
      resultText,
      resultSha256,
      updatedAt: nowIso,
      completedAt: existing.completedAt ?? nowIso,
    }
    await this.taskRecordsTable.put(updated.taskId, updated)
    return updated
  }

  /**
   * Record durable outbound delivery settlement (`sent`, `unknown`, or `suppressed`) for one task.
   *
   * @param deliveryKey - Delivery key matching the task.
   * @param settlement - Settlement status, provider message ID, and destination chat ID.
   * @returns Updated task record, or undefined if no task matches.
   */
  async recordTaskDeliverySettlement(
    deliveryKey: string,
    settlement: {
      readonly deliveryStatus: 'pending' | 'sent' | 'unknown' | 'suppressed'
      readonly deliveryMessageId?: string | null | undefined
      readonly deliveryDestination?: string | null | undefined
      readonly deliveryReceiptKind?: CloudTaskProgressRecord['deliveryReceiptKind'] | undefined
      readonly recipientConfirmedAt?: string | null | undefined
    },
  ): Promise<CloudTaskProgressRecord | undefined> {
    const existing = this.findTaskByDeliveryKey(deliveryKey)
    if (!existing) return undefined
    const isNonSent = settlement.deliveryStatus !== 'sent'
    const nextMessageId = isNonSent
      ? null
      : (settlement.deliveryMessageId !== undefined ? settlement.deliveryMessageId : existing.deliveryMessageId)
    const inferredReceiptKind: CloudTaskProgressRecord['deliveryReceiptKind'] = isNonSent
      ? 'none'
      : (settlement.deliveryReceiptKind
        ?? (settlement.recipientConfirmedAt
          ? 'recipient_confirmed'
          : (nextMessageId !== null ? 'platform_message_id' : 'platform_accepted')))
    const nextRecipientConfirmedAt = isNonSent || inferredReceiptKind !== 'recipient_confirmed'
      ? null
      : (settlement.recipientConfirmedAt !== undefined ? settlement.recipientConfirmedAt : existing.recipientConfirmedAt)
    const updated: CloudTaskProgressRecord = {
      ...existing,
      deliveryStatus: settlement.deliveryStatus,
      deliveryMessageId: nextMessageId,
      deliveryDestination: settlement.deliveryDestination !== undefined ? settlement.deliveryDestination : existing.deliveryDestination,
      deliveryReceiptKind: inferredReceiptKind,
      recipientConfirmedAt: nextRecipientConfirmedAt,
      updatedAt: this.now().toISOString(),
    }
    await this.taskRecordsTable.put(updated.taskId, updated)
    return updated
  }

  /**
   * Update the durable clarification state attached to one task without conflating it with delivery status.
   *
   * @param taskId - Task identifier.
   * @param update - Clarification status, optional pending clarification ID, and optional execution/delivery reset on resume.
   * @returns Updated task progress record, or undefined if the task does not exist.
   */
  async recordTaskClarificationState(
    taskId: string,
    update: {
      readonly clarificationStatus: CloudTaskProgressRecord['clarificationStatus']
      readonly pendingClarificationId: string | null
      readonly deliveryKey?: string | undefined
      readonly executionStatus?: CloudTaskProgressRecord['executionStatus'] | undefined
      readonly deliveryStatus?: CloudTaskProgressRecord['deliveryStatus'] | undefined
    },
  ): Promise<CloudTaskProgressRecord | undefined> {
    const existing = this.taskRecordsTable.get(taskId)
    if (!existing) return undefined
    const clearingDeliveryReceipt = update.deliveryStatus !== undefined && update.deliveryStatus !== 'sent'
    const updated: CloudTaskProgressRecord = {
      ...existing,
      ...(update.deliveryKey !== undefined ? { deliveryKey: update.deliveryKey } : {}),
      ...(update.executionStatus !== undefined ? { executionStatus: update.executionStatus } : {}),
      ...(update.deliveryStatus !== undefined ? { deliveryStatus: update.deliveryStatus } : {}),
      ...(clearingDeliveryReceipt
        ? {
          deliveryMessageId: null,
          deliveryDestination: null,
          deliveryReceiptKind: 'none' as const,
          recipientConfirmedAt: null,
        }
        : {}),
      clarificationStatus: update.clarificationStatus,
      pendingClarificationId: update.pendingClarificationId,
      updatedAt: this.now().toISOString(),
    }
    await this.taskRecordsTable.put(updated.taskId, updated)
    return updated
  }

  /**
   * Record durable declarative workflow checkpoint progress on one task.
   *
   * @param taskId - Task identifier.
   * @param update - Workflow run ID, current/last step, and lifecycle state.
   * @returns Updated task progress record, or undefined if the task does not exist.
   */
  async recordTaskWorkflowState(
    taskId: string,
    update: {
      readonly workflowRunId: string | null
      readonly workflowStep: string | null
      readonly workflowState: CloudTaskProgressRecord['workflowState']
    },
  ): Promise<CloudTaskProgressRecord | undefined> {
    const existing = this.taskRecordsTable.get(taskId)
    if (!existing) return undefined
    const updated: CloudTaskProgressRecord = {
      ...existing,
      workflowRunId: update.workflowRunId,
      workflowStep: update.workflowStep,
      workflowState: update.workflowState,
      updatedAt: this.now().toISOString(),
    }
    await this.taskRecordsTable.put(updated.taskId, updated)
    return updated
  }

  /**
   * Independently confirm recipient receipt for a task whose channel only returned platform acceptance.
   *
   * @param taskId - Task identifier.
   * @returns Updated task progress record, or undefined if not found.
   */
  async recordTaskRecipientConfirmed(taskId: string): Promise<CloudTaskProgressRecord | undefined> {
    const existing = this.taskRecordsTable.get(taskId)
    if (!existing) return undefined
    const nowIso = this.now().toISOString()
    const updated: CloudTaskProgressRecord = {
      ...existing,
      deliveryReceiptKind: 'recipient_confirmed',
      recipientConfirmedAt: nowIso,
      updatedAt: nowIso,
    }
    await this.taskRecordsTable.put(updated.taskId, updated)
    return updated
  }

  /**
   * Seal immutable bytes as a new versioned artifact (`v1`, `v2`, ...) attributable to one task and revision.
   * Reuses an existing `artifactId` (incrementing `version`) when updating a named deliverable on the same task.
   *
   * @param input - Task attribution, deliverable metadata, and exact raw bytes.
   * @returns Immutable versioned artifact record.
   */
  async sealArtifactVersion(input: {
    readonly tenantId: string
    readonly projectCode: string
    readonly taskId: string
    readonly deliveryKey: string
    readonly employeeId: string
    readonly revisionId: string
    readonly generation: number
    readonly snapshotVersion: string
    readonly kind: ArtifactKind
    readonly title: string
    readonly fileName: string
    readonly mimeType: string
    readonly content: Buffer
    readonly ownerPersonKey: string
    readonly ownerMemberId: string | null
    readonly originAudience: 'private' | 'group'
    readonly boundGroupChatId: string | null
    readonly sourceRefs: readonly string[]
    readonly hasPrivateAttachments?: boolean | undefined
    readonly sourceAudienceScope?: PublicationAudienceScope | undefined
    readonly sourceOrigins?: readonly DisclosureSourceOrigin[] | undefined
    readonly artifactId?: string | undefined
    readonly actorMemberId?: string | null | undefined
  }): Promise<CloudArtifactVersionRecord> {
    const fileName = sanitizeDeliverableFileName(input.fileName)
    if (input.content.byteLength > this.maxArtifactBytes) {
      throw new CloudArtifactError(
        'ARTIFACT_OVERSIZED',
        `Artifact '${fileName}' (${input.content.byteLength} bytes) exceeds maxArtifactBytes (${this.maxArtifactBytes})`,
      )
    }
    const sha256 = createHash('sha256').update(input.content).digest('hex')
    // Enforce unified disclosure policy on `derived_content` BEFORE sealing deliverable bytes!
    const hasPersonalConnectorRef = input.sourceRefs.some(ref => ref.startsWith('personal_connector:'))
    const effectiveSourceAudience: PublicationAudienceScope | undefined = input.hasPrivateAttachments
      ? 'narrow'
      : input.sourceAudienceScope
    const destinationAudienceScope: PublicationAudienceScope = input.originAudience === 'group'
      ? 'project_members'
      : 'narrow'
    const disclosureDecision = evaluateDisclosurePolicy({
      route: 'derived_content',
      contentDigest: sha256,
      destinationProjectCode: input.projectCode,
      destinationAudienceScope,
      metadata: {
        origin: hasPersonalConnectorRef ? 'personal_connector' : 'derived_mixed',
        containsPersonalConnectorOutput: hasPersonalConnectorRef,
        locallyModifiedContinuation: false,
        ...(effectiveSourceAudience !== undefined ? { sourceAudienceScope: effectiveSourceAudience } : {}),
        ...(input.sourceOrigins !== undefined && input.sourceOrigins.length > 0
          ? { sourceOrigins: [...input.sourceOrigins] }
          : {}),
        sourceDigests: [],
      },
    })
    if (!disclosureDecision.allowed) {
      throw new CloudArtifactError(disclosureDecision.code, disclosureDecision.reason)
    }
    const sameTaskArtifacts = this.listArtifactsForTask(input.taskId)
    const priorForName = input.artifactId !== undefined
      ? sameTaskArtifacts.filter(item => item.artifactId === input.artifactId)
      : sameTaskArtifacts.filter(item => item.fileName === fileName)
    priorForName.sort((a, b) => b.version - a.version)
    const latest = priorForName[0]
    if (latest && latest.sha256 === sha256 && latest.kind === input.kind) {
      return latest
    }

    const artifactId = latest?.artifactId ?? input.artifactId ?? randomUUID()
    const version = (latest?.version ?? 0) + 1
    const versionLabel = `v${version}`
    const taskDirToken = createHash('sha256').update(input.taskId).digest('hex').slice(0, 32)
    const storageRelPath = join(taskDirToken, artifactId, versionLabel, 'payload')
    await mkdir(this.artifactsRoot, { recursive: true, mode: 0o700 })
    const canonicalRoot = await realpath(this.artifactsRoot)
    const destPath = resolve(canonicalRoot, storageRelPath)
    if (!inside(canonicalRoot, destPath)) {
      throw new CloudArtifactError('ARTIFACT_PATH_UNSAFE', 'Artifact storage path escapes artifacts root')
    }
    await mkdir(resolve(destPath, '..'), { recursive: true, mode: 0o700 })
    const tempPath = `${destPath}.${randomUUID()}.tmp`
    const handle = await open(tempPath, 'wx', 0o444)
    try {
      await handle.writeFile(input.content)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(tempPath, destPath)
    await chmod(destPath, 0o444)

    const nowIso = this.now().toISOString()
    const record: CloudArtifactVersionRecord = {
      key: `${artifactId}@${versionLabel}`,
      artifactId,
      version,
      versionLabel,
      tenantId: input.tenantId,
      projectCode: input.projectCode,
      taskId: input.taskId,
      deliveryKey: input.deliveryKey,
      employeeId: input.employeeId,
      revisionId: input.revisionId,
      generation: input.generation,
      snapshotVersion: input.snapshotVersion,
      kind: input.kind,
      title: input.title.trim().slice(0, 256) || fileName,
      fileName,
      mimeType: input.mimeType,
      bytes: input.content.byteLength,
      sha256,
      ownerPersonKey: input.ownerPersonKey,
      ownerMemberId: input.ownerMemberId,
      originAudience: input.originAudience,
      boundGroupChatId: input.boundGroupChatId,
      sourceRefs: [...new Set(input.sourceRefs.filter(ref => ref.trim() !== ''))],
      approvedGroupChatIds: [],
      approvedPublicationIds: [],
      storageRelPath,
      createdAt: nowIso,
    }
    await this.artifactVersionsTable.put(record.key, record)
    await this.appendAudit({
      tenantId: record.tenantId,
      projectCode: record.projectCode,
      taskId: record.taskId,
      artifactId: record.artifactId,
      version: record.version,
      actorMemberId: input.actorMemberId ?? input.ownerMemberId,
      deviceId: null,
      action: 'seal',
      outcome: 'allowed',
      reasonCode: null,
    })
    return record
  }

  /**
   * Scan a task's confined private draft directory at completion and seal any non-hidden regular
   * deliverable files (skipping `.attachments` and symlinks) as immutable versioned artifacts.
   *
   * @param input - Task attribution and canonical draft directory path.
   * @returns Newly sealed or matching immutable artifact records.
   */
  async sealDraftDirectoryDeliverables(input: {
    readonly task: CloudTaskProgressRecord
    readonly draftPath: string
    readonly maxFiles?: number | undefined
  }): Promise<readonly CloudArtifactVersionRecord[]> {
    const canonicalDraft = await realpath(input.draftPath)
    const entries = await readdir(canonicalDraft, { withFileTypes: true }).catch(() => [])
    const maxFiles = input.maxFiles ?? DEFAULT_MAX_AUTO_SEALED_ARTIFACTS
    const sealed: CloudArtifactVersionRecord[] = []

    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (sealed.length >= maxFiles) break
      if (entry.name.startsWith('.')) continue
      const candidate = join(canonicalDraft, entry.name)
      const info = await lstat(candidate).catch(() => undefined)
      if (!info || info.isSymbolicLink() || !info.isFile()) continue
      if (info.size === 0 || info.size > this.maxArtifactBytes) continue
      const bytes = await readFile(candidate)
      const { kind, mimeType } = inferDeliverableKindAndMime(entry.name)
      const record = await this.sealArtifactVersion({
        tenantId: input.task.tenantId,
        projectCode: input.task.projectCode,
        taskId: input.task.taskId,
        deliveryKey: input.task.deliveryKey,
        employeeId: input.task.employeeId,
        revisionId: input.task.revisionId,
        generation: input.task.generation,
        snapshotVersion: input.task.snapshotVersion,
        kind,
        title: entry.name,
        fileName: entry.name,
        mimeType,
        content: bytes,
        ownerPersonKey: input.task.ownerPersonKey,
        ownerMemberId: input.task.ownerMemberId,
        originAudience: input.task.originAudience,
        boundGroupChatId: input.task.boundGroupChatId,
        sourceRefs: input.task.sourceRefs,
      })
      sealed.push(record)
    }
    return sealed
  }

  /**
   * Record durable approval of one exact immutable artifact version and digest for a bound group chat.
   *
   * @param input - Exact artifact ID, version, SHA-256 digest, destination group chat ID, and publication ID.
   * @returns Updated immutable artifact record carrying the group approval binding.
   */
  async markArtifactApprovedForGroup(input: {
    readonly artifactId: string
    readonly version: number
    readonly expectedSha256: string
    readonly groupChatId: string
    readonly publicationId: string
    readonly actorMemberId: string | null
  }): Promise<CloudArtifactVersionRecord> {
    const record = this.getArtifactVersion(input.artifactId, input.version)
    if (!record) {
      throw new CloudArtifactError('ARTIFACT_NOT_FOUND', `Artifact '${input.artifactId}@v${input.version}' was not found`)
    }
    if (record.sha256 !== input.expectedSha256) {
      throw new CloudArtifactError('ARTIFACT_DIGEST_MISMATCH', 'Artifact SHA-256 does not match expected approved digest')
    }
    const updated: CloudArtifactVersionRecord = {
      ...record,
      approvedGroupChatIds: [...new Set([...record.approvedGroupChatIds, input.groupChatId])],
      approvedPublicationIds: [...new Set([...record.approvedPublicationIds, input.publicationId])],
    }
    await this.artifactVersionsTable.put(updated.key, updated)
    await this.appendAudit({
      tenantId: updated.tenantId,
      projectCode: updated.projectCode,
      taskId: updated.taskId,
      artifactId: updated.artifactId,
      version: updated.version,
      actorMemberId: input.actorMemberId,
      deviceId: null,
      action: 'group_approve',
      outcome: 'allowed',
      reasonCode: null,
    })
    return updated
  }

  /**
   * Read one bounded, digest-verified byte chunk from an immutable stored artifact version.
   * Verifies canonical path containment, non-symlink regular file status, and full-file SHA-256
   * against both `record.sha256` and caller-supplied `expectedSha256` before returning any bytes.
   *
   * @param input - Exact artifact version identity, expected digest, and byte range.
   * @returns Bounded base64 chunk, chunk digest, and full artifact metadata.
   */
  async readVerifiedChunk(input: {
    readonly artifactId: string
    readonly version: number
    readonly expectedSha256: string
    readonly offset: number
    readonly length: number
  }): Promise<ArtifactDownloadChunkResult> {
    const record = this.getArtifactVersion(input.artifactId, input.version)
    if (!record) {
      throw new CloudArtifactError('ARTIFACT_NOT_FOUND', `Artifact '${input.artifactId}@v${input.version}' was not found`)
    }
    if (record.sha256 !== input.expectedSha256) {
      throw new CloudArtifactError('ARTIFACT_DIGEST_MISMATCH', 'Requested artifact digest does not match immutable version')
    }
    if (
      !Number.isInteger(input.offset)
      || input.offset < 0
      || input.offset > record.bytes
      || !Number.isInteger(input.length)
      || input.length <= 0
      || input.length > MAX_ARTIFACT_DOWNLOAD_CHUNK_BYTES
    ) {
      throw new CloudArtifactError(
        'INVALID_CHUNK_RANGE',
        `Chunk range offset=${input.offset} length=${input.length} is invalid for bytes=${record.bytes}`,
      )
    }

    const canonicalRoot = await realpath(this.artifactsRoot)
    const fullPath = resolve(canonicalRoot, record.storageRelPath)
    if (!inside(canonicalRoot, fullPath)) {
      throw new CloudArtifactError('ARTIFACT_PATH_UNSAFE', 'Stored artifact path escapes artifacts root')
    }
    const info = await lstat(fullPath).catch(() => undefined)
    if (!info || info.isSymbolicLink() || !info.isFile()) {
      throw new CloudArtifactError('ARTIFACT_NOT_FOUND', 'Stored immutable artifact file is missing or invalid')
    }
    const raw = await readFile(fullPath)
    const actualSha256 = createHash('sha256').update(raw).digest('hex')
    if (raw.byteLength !== record.bytes || actualSha256 !== record.sha256) {
      throw new CloudArtifactError('ARTIFACT_DIGEST_MISMATCH', 'Stored immutable artifact failed SHA-256 integrity verification')
    }
    const end = Math.min(record.bytes, input.offset + input.length)
    const slice = raw.subarray(input.offset, end)
    const chunkSha256 = createHash('sha256').update(slice).digest('hex')
    return {
      taskId: record.taskId,
      artifactId: record.artifactId,
      version: record.version,
      versionLabel: record.versionLabel,
      kind: record.kind,
      title: record.title,
      fileName: record.fileName,
      mimeType: record.mimeType,
      totalBytes: record.bytes,
      sha256: record.sha256,
      offset: input.offset,
      chunkBytes: slice.byteLength,
      nextOffset: end,
      done: end >= record.bytes,
      chunkSha256,
      dataBase64: slice.toString('base64'),
      tenantId: record.tenantId,
      projectCode: record.projectCode,
      revisionId: record.revisionId,
      generation: record.generation,
      snapshotVersion: record.snapshotVersion,
      sourceRefs: record.sourceRefs,
      sourceAudienceScope: deriveArtifactSourceAudienceScope(record),
    }
  }

  /**
   * Append a redacted access/download audit record.
   *
   * @param entry - Redacted audit fields without private bodies or secrets.
   */
  async appendAudit(entry: Omit<CloudArtifactAuditEntry, 'id' | 'at'>): Promise<void> {
    const full: CloudArtifactAuditEntry = {
      ...entry,
      id: randomUUID(),
      at: this.now().toISOString(),
    }
    await this.artifactAuditTable.put(full.id, full)
  }

  /**
   * Read one task progress record by `taskId`.
   *
   * @param taskId - Task identifier.
   * @returns Matching task record, or undefined.
   */
  getTask(taskId: string): CloudTaskProgressRecord | undefined {
    return this.taskRecordsTable.get(taskId)
  }

  /**
   * Find one task progress record by canonical ingress `deliveryKey`.
   *
   * @param deliveryKey - Ingress delivery key.
   * @returns Matching task record, or undefined.
   */
  findTaskByDeliveryKey(deliveryKey: string): CloudTaskProgressRecord | undefined {
    for (const [, record] of this.taskRecordsTable.entries()) {
      if (record.deliveryKey === deliveryKey) return record
    }
    return undefined
  }

  /**
   * List all persisted task progress records sorted newest-first.
   *
   * @returns Ordered task records.
   */
  listTasks(): readonly CloudTaskProgressRecord[] {
    return [...this.taskRecordsTable.entries()]
      .map(([, value]) => value)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  /**
   * List persisted attachment metadata records bound to one task.
   *
   * @param taskId - Task identifier.
   * @returns Task attachment records sorted chronologically.
   */
  listAttachmentsForTask(taskId: string): readonly CloudTaskAttachmentRecord[] {
    return [...this.taskAttachmentsTable.entries()]
      .map(([, value]) => value)
      .filter(item => item.taskId === taskId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  /**
   * Read one immutable artifact version record by exact `artifactId` and `version`.
   *
   * @param artifactId - Artifact UUID.
   * @param version - Positive integer version number.
   * @returns Matching artifact version record, or undefined.
   */
  getArtifactVersion(artifactId: string, version: number): CloudArtifactVersionRecord | undefined {
    return this.artifactVersionsTable.get(`${artifactId}@v${version}`)
  }

  /**
   * List immutable artifact version records for one task sorted newest-first.
   *
   * @param taskId - Task identifier.
   * @returns Artifact versions belonging to `taskId`.
   */
  listArtifactsForTask(taskId: string): readonly CloudArtifactVersionRecord[] {
    return [...this.artifactVersionsTable.entries()]
      .map(([, value]) => value)
      .filter(item => item.taskId === taskId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.version - a.version)
  }

  /**
   * List all immutable artifact version records sorted newest-first.
   *
   * @returns All stored artifact versions.
   */
  listAllArtifacts(): readonly CloudArtifactVersionRecord[] {
    return [...this.artifactVersionsTable.entries()]
      .map(([, value]) => value)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.version - a.version)
  }

  /**
   * List redacted artifact audit entries sorted newest-first.
   *
   * @returns Audit log entries.
   */
  listAuditEntries(): readonly CloudArtifactAuditEntry[] {
    return [...this.artifactAuditTable.entries()]
      .map(([, value]) => value)
      .sort((a, b) => b.at.localeCompare(a.at))
  }

  /**
   * Project an internal artifact record into a wire-safe public view (omitting host filesystem paths).
   *
   * @param record - Internal artifact version record.
   * @returns Wire-safe public artifact view.
   */
  static toPublicArtifactView(record: CloudArtifactVersionRecord): PublicArtifactVersionView {
    const { key: _key, storageRelPath: _rel, ...rest } = record
    return rest
  }

  /**
   * Project an internal task attachment record into a wire-safe public view.
   *
   * @param record - Internal attachment record.
   * @returns Wire-safe attachment view.
   */
  static toPublicAttachmentView(record: CloudTaskAttachmentRecord): PublicTaskAttachmentView {
    const { key: _key, ...rest } = record
    return rest
  }
}

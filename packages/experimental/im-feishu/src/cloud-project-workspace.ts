/**
 * Transactional Linux Project Hub for Core P1:
 * - Independent SQLite domain (`im_cloud_project_workspace` v1)
 * - Isolated per-project confined directory roots (`vault/`, `uploads/`, `kb/`, `drafts/`, `tmp/`)
 * - Transactional Plan CRUD with optimistic `expectedRevision` and idempotent `operationId`
 * - Activity feed that hides private task titles, links, and metadata from shared projections
 * - Immutable digest-addressed Asset Vault with resumable chunked upload/download, SHA-256
 *   verification, live per-chunk and pre-commit reauthorization, and atomic `expectedBaseDigest` CAS
 * - Confined per-project headless `octopus-kb` indexing and visibility-filtered search/read
 * - Unified disclosure policy and digest-bound immutable handoff exports routed through
 *   designated project manager review (reusing the single manager authorization path; no second inbox)
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu
 */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, open, readFile, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { extname, isAbsolute, join, normalize, relative, resolve } from 'node:path'
import { z } from 'zod'
import { defineDomain, domainTable, type Domain, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import { createCredentialTaskScope } from '@deepseek-ai/dsh-credentials'
import type {
  CloudDeploymentStore,
  CloudLiveRevocationEvent,
  AuthenticatedOrgDevice,
  ProjectPublishedTargetView,
} from './cloud-deployment-store.ts'
import type { CloudAuthorizationCaller } from './cloud-auth-resolver.ts'
import { personKey, TaskAdmissionError } from './person-identity.ts'
import {
  PROJECT_ASSET_PULL_TOOL,
  PROJECT_ASSET_PUSH_TOOL,
  PROJECT_KB_READ_TOOL,
  PROJECT_KB_RETRIEVE_TOOL,
  PROJECT_PLAN_MUTATE_TOOL,
  PROJECT_PLAN_QUERY_TOOL,
} from './task-tool-gate.ts'
import {
  resolveEffectiveSeatCapabilities,
  type CapabilityAudience,
  type CloudProjectWorkspaceReadinessSnapshot,
  type OptionalProjectTool,
} from './cloud-release.ts'
import {
  publicationAudienceScopeSchema,
  type PublicationAudienceScope,
} from './cloud-org-schema.ts'
import {
  assertConfinedProjectPath,
  isSupportedProjectKbFile,
  ProjectKbWorker,
  type AuthorizedProjectKbReadResult,
  type AuthorizedProjectKbRetrieveResult,
  type ProjectKbWorkerConfigInput,
} from './project-kb-worker.ts'
import {
  buildHandoffExportPreview,
  computeHandoffExportDigest,
  disclosureMetadataSchema,
  disclosureOriginSchema,
  evaluateDisclosurePolicy,
  handoffAuditEntrySchema,
  handoffCitationItemSchema,
  handoffDeliverableItemSchema,
  handoffExportPackageSchema,
  mergeDisclosureSourceOrigins,
  type DisclosureSourceOrigin,
  type HandoffAuditEntry,
  type HandoffCitationItem,
  type HandoffDeliverableItem,
  type HandoffExportPackage,
} from './cloud-disclosure-handoff.ts'
import {
  deriveArtifactSourceAudienceScope,
  type CloudArtifactStore,
} from './cloud-artifact-store.ts'
import type {
  CloudProjectDisclosureReviewInput,
  CloudProjectPublicationRecord,
  CloudProjectWorkspaceReviewDelegate,
} from './cloud-project-publication.ts'

/** SQLite domain name for the independent P1 Linux Project Hub store. */
export const CLOUD_PROJECT_WORKSPACE_DOMAIN_NAME = 'im_cloud_project_workspace'

/** Current SQLite schema version for the independent P1 Linux Project Hub domain. */
export const CLOUD_PROJECT_WORKSPACE_SCHEMA_VERSION = 1

const PROJECT_CODE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

/** Explicit bounded file extensions accepted into the project asset vault. */
export const SUPPORTED_PROJECT_ASSET_EXTENSIONS = ['.md', '.txt', '.csv', '.json', '.pdf', '.xlsx'] as const

/** Validated resource-limit configuration for {@link CloudProjectWorkspaceService}. */
export const cloudProjectWorkspaceLimitsSchema = z.object({
  maxUploadBytes: z.number().int().min(1024).max(100 * 1024 * 1024).default(25 * 1024 * 1024),
  maxChunkBytes: z.number().int().min(256).max(4 * 1024 * 1024).default(512 * 1024),
  maxConcurrentUploadsPerProject: z.number().int().min(1).max(64).default(8),
  maxAssetsPerProject: z.number().int().min(1).max(10_000).default(2_000),
  maxPlanItemsPerProject: z.number().int().min(1).max(5_000).default(1_000),
}).strict()

/** Input configuration for {@link CloudProjectWorkspaceService} limits. */
export type CloudProjectWorkspaceLimitsInput = z.input<typeof cloudProjectWorkspaceLimitsSchema>

/** Resolved resource limits for {@link CloudProjectWorkspaceService}. */
export type CloudProjectWorkspaceLimits = z.output<typeof cloudProjectWorkspaceLimitsSchema>

/** One transactional project Plan card/item. */
export const cloudProjectPlanItemSchema = z.object({
  itemId: z.string().trim().min(1).max(128),
  title: z.string().trim().min(1).max(256),
  description: z.string().max(4000).default(''),
  status: z.enum(['todo', 'in_progress', 'blocked', 'review', 'done']),
  assigneeKind: z.enum(['unassigned', 'human', 'cloud_employee', 'standing_team']).default('unassigned'),
  assigneeId: z.string().trim().min(1).max(128).nullable().default(null),
  assigneeLabel: z.string().trim().min(1).max(128).nullable().default(null),
  linkedAssetPaths: z.array(z.string().min(1).max(256)).default([]),
  /** Optional server-owned private task metadata — NEVER exposed to other members in shared projections. */
  privateTaskOwnerMemberId: z.string().min(1).max(128).nullable().default(null),
  privateTaskId: z.string().min(1).max(128).nullable().default(null),
  privateTaskTitle: z.string().max(256).nullable().default(null),
  updatedByMemberId: z.string().min(1).max(128),
  updatedAt: z.iso.datetime(),
}).strict()

/** Parsed project Plan card. */
export type CloudProjectPlanItem = z.infer<typeof cloudProjectPlanItemSchema>

/** Persisted per-project Plan state guarded by monotonic `revision`. */
export const cloudProjectPlanStateSchema = z.object({
  projectCode: z.string().regex(PROJECT_CODE_RE),
  tenantId: z.string().min(1).max(128),
  revision: z.number().int().nonnegative(),
  items: z.array(cloudProjectPlanItemSchema),
  updatedAt: z.iso.datetime(),
}).strict()

/** Persisted project Plan state. */
export type CloudProjectPlanState = z.infer<typeof cloudProjectPlanStateSchema>

/** One persisted Plan operation idempotency receipt. */
export const cloudProjectPlanOpRecordSchema = z.object({
  operationId: z.string().min(1).max(128),
  projectCode: z.string().regex(PROJECT_CODE_RE),
  resultingRevision: z.number().int().nonnegative(),
  actorMemberId: z.string().min(1).max(128),
  requestFingerprint: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  committedAt: z.iso.datetime(),
}).strict()

/** One persisted per-project Activity feed entry. */
export const cloudProjectActivityRecordSchema = z.object({
  seq: z.number().int().positive(),
  eventId: z.string().min(1).max(128),
  tenantId: z.string().min(1).max(128),
  projectCode: z.string().regex(PROJECT_CODE_RE),
  kind: z.enum([
    'plan_updated',
    'asset_published',
    'asset_removed',
    'handoff_submitted',
    'handoff_approved',
    'handoff_rejected',
    'handoff_cancelled',
    'private_task_event',
    'schedule_executed',
    'schedule_suppressed',
    'im_coentry_event',
  ]),
  visibility: z.enum(['shared', 'private']),
  ownerMemberId: z.string().min(1).max(128).nullable(),
  actorMemberId: z.string().min(1).max(128),
  summary: z.string().max(512),
  targetRef: z.string().max(256).nullable(),
  createdAt: z.iso.datetime(),
  sourceChannel: z.enum(['desktop', 'feishu', 'dingtalk', 'project_schedule']).optional(),
  executionIdentityId: z.string().min(1).max(128).nullable().optional(),
}).strict()

/** Persisted activity event. */
export type CloudProjectActivityRecord = z.infer<typeof cloudProjectActivityRecordSchema>

/** One immutable version snapshot of a project vault asset. */
export const cloudProjectAssetVersionSchema = z.object({
  versionNumber: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  byteLength: z.number().int().nonnegative(),
  mediaType: z.string().min(1).max(128),
  uploadedByMemberId: z.string().min(1).max(128),
  uploadedByDeviceId: z.string().min(1).max(128),
  disclosureOrigin: disclosureOriginSchema,
  uploadedAt: z.iso.datetime(),
}).strict()

/** Persisted vault asset metadata record with immutable version history. */
export const cloudProjectAssetRecordSchema = z.object({
  assetKey: z.string().min(1).max(400),
  tenantId: z.string().min(1).max(128),
  projectCode: z.string().regex(PROJECT_CODE_RE),
  relativePath: z.string().min(1).max(256),
  status: z.enum(['active', 'source-removed']),
  currentDigest: z.string().regex(/^[0-9a-f]{64}$/),
  currentByteLength: z.number().int().nonnegative(),
  mediaType: z.string().min(1).max(128),
  kbRawRelPath: z.string().min(1).max(256).nullable(),
  kbRawDigest: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
  sourceAudienceScope: publicationAudienceScopeSchema,
  versions: z.array(cloudProjectAssetVersionSchema).min(1),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  removedAt: z.iso.datetime().nullable(),
  removedByMemberId: z.string().min(1).max(128).nullable(),
}).strict()

/** Parsed vault asset record. */
export type CloudProjectAssetRecord = z.infer<typeof cloudProjectAssetRecordSchema>

/** Resumable chunked asset upload staging record. */
export const cloudProjectAssetUploadRecordSchema = z.object({
  uploadId: z.string().min(1).max(128),
  tenantId: z.string().min(1).max(128),
  projectCode: z.string().regex(PROJECT_CODE_RE),
  relativePath: z.string().min(1).max(256),
  mediaType: z.string().min(1).max(128),
  expectedByteLength: z.number().int().positive(),
  expectedSha256: z.string().regex(/^[0-9a-f]{64}$/),
  expectedBaseDigest: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  receivedBytes: z.number().int().nonnegative(),
  destinationAudienceScope: publicationAudienceScopeSchema,
  disclosure: disclosureMetadataSchema,
  authorMemberId: z.string().min(1).max(128),
  authorDeviceId: z.string().min(1).max(128),
  stagingRelPath: z.string().min(1).max(256),
  status: z.enum(['uploading', 'committed', 'aborted']),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
}).strict()

/** Parsed asset upload staging record. */
export type CloudProjectAssetUploadRecord = z.infer<typeof cloudProjectAssetUploadRecordSchema>

/** Idempotency receipt for committed asset uploads. */
export const cloudProjectAssetCommitOpSchema = z.object({
  operationId: z.string().min(1).max(128),
  projectCode: z.string().regex(PROJECT_CODE_RE),
  relativePath: z.string().min(1).max(256),
  committedDigest: z.string().regex(/^[0-9a-f]{64}$/),
  versionNumber: z.number().int().positive(),
  actorMemberId: z.string().min(1).max(128).optional(),
  uploadId: z.string().min(1).max(128).optional(),
  expectedBaseDigest: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
  requestFingerprint: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  committedAt: z.iso.datetime(),
}).strict()

/** Manager-approved or pending renewed publication review record bound to exact content digest. */
export const cloudProjectRenewedApprovalRecordSchema = z.object({
  approvalId: z.string().min(1).max(128),
  tenantId: z.string().min(1).max(128),
  projectCode: z.string().regex(PROJECT_CODE_RE),
  destinationProjectCode: z.string().regex(PROJECT_CODE_RE).nullable().optional(),
  boundDigest: z.string().regex(/^[0-9a-f]{64}$/),
  destinationAudienceScope: publicationAudienceScopeSchema,
  requestedByMemberId: z.string().min(1).max(128).nullable().optional(),
  requestedAt: z.iso.datetime().nullable().optional(),
  sourcePath: z.string().min(1).max(512).nullable().optional(),
  reason: z.string().max(512).nullable().optional(),
  linkedPublicationId: z.string().min(1).max(128).nullable().optional(),
  approvedByMemberId: z.string().min(1).max(128).nullable(),
  approvedAt: z.iso.datetime().nullable(),
  status: z.enum(['active', 'revoked', 'pending_review', 'rejected', 'cancelled']),
}).strict()

/** Durable renewed disclosure / explicit audience release review record. */
export type CloudProjectRenewedApprovalRecord = z.infer<typeof cloudProjectRenewedApprovalRecordSchema>

/** Monotonic activity sequence counter per project. */
export const cloudProjectActivitySeqSchema = z.object({
  projectCode: z.string().regex(PROJECT_CODE_RE),
  lastSeq: z.number().int().nonnegative(),
}).strict()

/** Approved standing team template identifiers eligible for cloud project execution when qualified. */
export const APPROVED_STANDING_TEAM_TEMPLATES = ['document', 'case', 'comms'] as const

/** One approved standing team template identifier. */
export type ApprovedStandingTeamTemplate = (typeof APPROVED_STANDING_TEAM_TEMPLATES)[number]

/** Live standing-team provisioner qualification state supplied by the Linux runtime. */
export interface StandingTeamReadiness {
  readonly qualified: boolean
  readonly supportedTemplates: readonly ApprovedStandingTeamTemplate[]
}

/** Pinned immutable seat and model route recorded at private project-task admission. */
export const pinnedAssignmentSeatSchema = z.object({
  seatId: z.string().min(1).max(128),
  role: z.enum(['lead', 'seat']),
  name: z.string().min(1).max(128),
  modelRoute: z.object({
    provider: z.string().min(1).max(128),
    model: z.string().min(1).max(128),
  }).strict(),
  modelCredentialRef: z.string().min(1).max(128),
}).strict()

/** Durable private project-task assignment record separate from IM delivery keys and tool-free shared chat. */
export const cloudProjectAssignmentRecordSchema = z.object({
  key: z.string().min(1).max(256),
  assignmentId: z.string().trim().min(1).max(128),
  taskId: z.string().min(1).max(128),
  tenantId: z.string().min(1).max(128),
  projectCode: z.string().regex(PROJECT_CODE_RE),
  planItemId: z.string().trim().min(1).max(128).nullable(),
  targetKind: z.enum(['employee', 'standing_team']),
  targetId: z.string().trim().min(1).max(128),
  targetName: z.string().min(1).max(256),
  standingTeamTemplate: z.enum(APPROVED_STANDING_TEAM_TEMPLATES).nullable(),
  pinnedRevisionId: z.string().min(1).max(128),
  pinnedTargetGeneration: z.number().int().nonnegative(),
  pinnedSeats: z.array(pinnedAssignmentSeatSchema).min(1),
  pinnedAssetDigests: z.array(z.string().regex(/^[0-9a-f]{64}$/)),
  pinnedAuthorizationSeq: z.number().int().nonnegative(),
  pinnedMembershipAuthSeq: z.number().int().nonnegative(),
  payloadDigest: z.string().regex(/^[0-9a-f]{64}$/),
  prompt: z.string().min(1).max(32_000),
  ownerMemberId: z.string().min(1).max(128),
  ownerDeviceId: z.string().min(1).max(128),
  ownerPersonKey: z.string().min(1).max(512).nullable(),
  status: z.enum(['pending_admission', 'admitted', 'running', 'completed', 'failed', 'cancelled', 'suppressed']),
  resultSummary: z.string().max(64_000).nullable(),
  errorCode: z.string().max(128).nullable(),
  errorMessage: z.string().max(1024).nullable(),
  /** Isolated resident session identifier produced when the assignment executes. */
  sessionId: z.string().min(1).max(128).nullable().optional(),
  /** Tool names observed in the durable resident session log during execution. */
  executedTools: z.array(z.string().min(1).max(128)).optional(),
  createdAt: z.iso.datetime(),
  admittedAt: z.iso.datetime().nullable(),
  completedAt: z.iso.datetime().nullable(),
  updatedAt: z.iso.datetime(),
}).strict()

/** Durable private project-task assignment record. */
export type CloudProjectAssignmentRecord = z.infer<typeof cloudProjectAssignmentRecordSchema>

/** Authorized active project member summary safe to display in ordinary member Plan assignment UI. */
export interface AuthorizedProjectMemberSummary {
  readonly memberId: string
  readonly displayName: string
  readonly isDesignatedManager: boolean
}

/** Non-SSH joined cloud project summary returned to an enrolled member device. */
export interface JoinedCloudProjectSummary {
  readonly tenantId: string
  readonly organizationName: string
  readonly projectCode: string
  readonly isDesignatedManager: boolean
  readonly planRevision: number
  readonly planItemCount: number
  readonly assetCount: number
  readonly pendingHandoffCount: number
  readonly standingTeamsQualified: boolean
  readonly supportedStandingTeams: readonly ApprovedStandingTeamTemplate[]
  readonly targets: readonly ProjectPublishedTargetView[]
  readonly authorizedMembers: readonly AuthorizedProjectMemberSummary[]
}

/** Context supplied to {@link ProjectAssignmentRunner} for real resident execution. */
export interface ProjectAssignmentExecutionContext {
  readonly device: AuthenticatedOrgDevice
  readonly projectDraftsDir: string
}

/** Result returned by {@link ProjectAssignmentRunner} after real model/tool execution settles. */
export interface ProjectAssignmentExecutionResult {
  readonly resultSummary: string
  readonly sessionId?: string | undefined
  readonly executedTools?: readonly string[] | undefined
}

/** Runtime executor invoked for admitted private cloud project assignments. */
export type ProjectAssignmentRunner = (
  assignment: CloudProjectAssignmentRecord,
  signal: AbortSignal,
  context: ProjectAssignmentExecutionContext,
) => Promise<ProjectAssignmentExecutionResult>

/** Startup reconciler inspecting durable resident session logs for crash recovery without duplicate runs. */
export type ProjectAssignmentReconciler = (
  assignment: CloudProjectAssignmentRecord,
) => Promise<
  | { readonly kind: 'not_started' }
  | {
    readonly kind: 'completed'
    readonly resultSummary: string
    readonly sessionId?: string | undefined
    readonly executedTools?: readonly string[] | undefined
  }
  | { readonly kind: 'failed'; readonly error: string; readonly sessionId?: string | undefined }
  | { readonly kind: 'interrupted'; readonly sessionId?: string | undefined }
>

/** Live cancellation callback aborting active Lead and spawned seat agents for an assignment. */
export type ProjectAssignmentCanceller = (
  assignment: CloudProjectAssignmentRecord,
) => void

/** SQLite domain specification for `im_cloud_project_workspace` v1. */
export const cloudProjectWorkspaceDomainSpec = defineDomain({
  name: CLOUD_PROJECT_WORKSPACE_DOMAIN_NAME,
  version: CLOUD_PROJECT_WORKSPACE_SCHEMA_VERSION,
  compatibleVersions: [],
  tables: {
    plan_states: domainTable<string, CloudProjectPlanState>(cloudProjectPlanStateSchema),
    plan_ops: domainTable<string, z.infer<typeof cloudProjectPlanOpRecordSchema>>(cloudProjectPlanOpRecordSchema),
    activity_seq: domainTable<string, z.infer<typeof cloudProjectActivitySeqSchema>>(cloudProjectActivitySeqSchema),
    activity_events: domainTable<string, CloudProjectActivityRecord>(cloudProjectActivityRecordSchema),
    assets: domainTable<string, CloudProjectAssetRecord>(cloudProjectAssetRecordSchema),
    asset_uploads: domainTable<string, CloudProjectAssetUploadRecord>(cloudProjectAssetUploadRecordSchema),
    asset_commit_ops: domainTable<string, z.infer<typeof cloudProjectAssetCommitOpSchema>>(cloudProjectAssetCommitOpSchema),
    handoffs: domainTable<string, HandoffExportPackage>(handoffExportPackageSchema),
    handoff_audit: domainTable<string, HandoffAuditEntry>(handoffAuditEntrySchema),
    renewed_approvals: domainTable<string, z.infer<typeof cloudProjectRenewedApprovalRecordSchema>>(
      cloudProjectRenewedApprovalRecordSchema,
    ),
    project_assignments: domainTable<string, CloudProjectAssignmentRecord>(cloudProjectAssignmentRecordSchema),
  },
})

/** Structured Plan mutation operations accepted by `mutatePlan`. */
export const planMutationOpSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('add_item'),
    itemId: z.string().trim().min(1).max(128).optional(),
    title: z.string().trim().min(1).max(256),
    description: z.string().max(4000).optional(),
    status: z.enum(['todo', 'in_progress', 'blocked', 'review', 'done']).optional(),
    assigneeKind: z.enum(['unassigned', 'human', 'cloud_employee', 'standing_team']).optional(),
    assigneeId: z.string().trim().min(1).max(128).nullable().optional(),
    assigneeLabel: z.string().trim().min(1).max(128).nullable().optional(),
    linkedAssetPaths: z.array(z.string().min(1).max(256)).optional(),
    privateTaskId: z.string().min(1).max(128).nullable().optional(),
    privateTaskTitle: z.string().max(256).nullable().optional(),
  }).strict(),
  z.object({
    kind: z.literal('update_item'),
    itemId: z.string().trim().min(1).max(128),
    title: z.string().trim().min(1).max(256).optional(),
    description: z.string().max(4000).optional(),
    status: z.enum(['todo', 'in_progress', 'blocked', 'review', 'done']).optional(),
    assigneeKind: z.enum(['unassigned', 'human', 'cloud_employee', 'standing_team']).optional(),
    assigneeId: z.string().trim().min(1).max(128).nullable().optional(),
    assigneeLabel: z.string().trim().min(1).max(128).nullable().optional(),
    linkedAssetPaths: z.array(z.string().min(1).max(256)).optional(),
  }).strict(),
  z.object({
    kind: z.literal('remove_item'),
    itemId: z.string().trim().min(1).max(128),
  }).strict(),
])

/** One Plan mutation operation. */
export type PlanMutationOp = z.infer<typeof planMutationOpSchema>

/** Dedicated project agent execution identity context for scheduled project runs (independent of human creator). */
export interface ProjectAgentExecutionContext {
  readonly identityId: string
  readonly tenantId: string
  readonly projectCode: string
  readonly allowedTools: ReadonlySet<string>
  /** Live recheck confirming identity is active and neither disabled nor revoked. */
  readonly verifyLive: () => { readonly allowed: true } | { readonly allowed: false; readonly reason: string }
}

/** Verified IM channel participant context (Feishu or DingTalk) for live group/DM co-entry. */
export interface VerifiedImChannelExecutionContext {
  readonly channel: 'feishu' | 'dingtalk'
  readonly personKey: string
  readonly linkedMemberId: string | null
  /** Live recheck confirming the IM channel participant grant and route are still active. */
  readonly verifyLive: () => { readonly allowed: true } | { readonly allowed: false; readonly reason: string }
}

/**
 * Verified human IM co-entry context (Feishu or DingTalk DM or bound group), strictly separated
 * from immutable published-employee execution (`ProjectEmployeeExecutionContext`).
 *
 * Human co-entry observes and mutates authorized live shared project Plan, Assets, KB, and
 * Activity subject to live participant, org-member, device, and bound-group audience checks,
 * while employee/model execution ALWAYS enforces `pinnedAssetDigests` and seat tool grants.
 */
export interface ImHumanCoentryContext {
  readonly channel: 'feishu' | 'dingtalk'
  readonly audience: CapabilityAudience
  readonly personKey: string
  readonly linkedMemberId: string | null
  /** Whether a bound group chat is authorized for shared reads (always `true` in verified private DMs). */
  readonly groupReadable: boolean
  /** Optional chat identifier for audit correlation. */
  readonly chatId?: string | undefined
  /** Live recheck confirming the IM channel participant grant and route are still active. */
  readonly verifyLive: () => { readonly allowed: true } | { readonly allowed: false; readonly reason: string }
}

/** Optional employee execution pinning context enforcing snapshot isolation and tool grants. */
export interface ProjectEmployeeExecutionContext {
  readonly revisionId: string
  readonly audience: CapabilityAudience
  /** Optional canonical seat identifier when a standing-team seat executes the tool. */
  readonly seatId?: string | undefined
  /** Immutable snapshot file SHA-256 digests approved on this employee revision. */
  readonly pinnedAssetDigests: ReadonlySet<string>
  /** Optional source channel attributing Plan/Asset/Activity mutations to IM or scheduled execution. */
  readonly sourceChannel?: 'desktop' | 'feishu' | 'dingtalk' | 'project_schedule' | undefined
  /** Optional dedicated project agent execution identity for 24x7 project schedules. */
  readonly executionIdentity?: ProjectAgentExecutionContext | undefined
  /** Optional verified IM participant context (Feishu or DingTalk) for IM co-entry. */
  readonly imChannelParticipant?: VerifiedImChannelExecutionContext | undefined
}

/** Error raised by {@link CloudProjectWorkspaceService} with HTTP status & machine code. */
export class CloudProjectWorkspaceError extends Error {
  constructor(
    readonly code: string,
    readonly statusCode: number,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'CloudProjectWorkspaceError'
  }
}

/** Single-inbox handoff and disclosure review bridge routed through {@link CloudProjectPublicationService}. */
export interface CloudProjectHandoffReviewInbox {
  registerHandoffReview(
    device: AuthenticatedOrgDevice,
    handoff: HandoffExportPackage,
  ): Promise<string>
  registerDisclosureReview?(
    device: AuthenticatedOrgDevice,
    review: CloudProjectDisclosureReviewInput,
  ): Promise<string>
  syncHandoffReviewDecision(
    publicationId: string,
    input: {
      readonly outcome: 'approved' | 'rejected' | 'cancelled'
      readonly actorMemberId: string
      readonly actorPersonKey: string
      readonly reason?: string | undefined
    },
  ): Promise<void>
  syncDisclosureReviewDecision?(
    publicationId: string,
    input: {
      readonly outcome: 'approved' | 'rejected' | 'cancelled'
      readonly actorMemberId: string
      readonly actorPersonKey: string
      readonly reason?: string | undefined
    },
  ): Promise<void>
  attachProjectWorkspaceReviewDelegate?(
    delegate: CloudProjectWorkspaceReviewDelegate | undefined,
  ): void
  getArtifactStore?(): CloudArtifactStore
}

/** Options for creating {@link CloudProjectWorkspaceService}. */
export interface CloudProjectWorkspaceServiceOptions {
  readonly domain: Domain<typeof cloudProjectWorkspaceDomainSpec>
  readonly deploymentStore: CloudDeploymentStore
  /** Base directory where per-project confined roots `<projectsRoot>/<projectCode>/` reside. */
  readonly projectsRoot: string
  /** Optional explicit limits overriding defaults. */
  readonly limits?: CloudProjectWorkspaceLimitsInput | undefined
  /** Optional headless `octopus-kb` worker config or pre-constructed worker. */
  readonly kbWorker?: ProjectKbWorker | ProjectKbWorkerConfigInput | undefined
  /** Optional live standing-team provisioner qualification hook (fail-closed false when omitted). */
  readonly getStandingTeamReadiness?: (() => StandingTeamReadiness) | undefined
  /** Optional runtime executor for admitted private project assignments. */
  readonly assignmentRunner?: ProjectAssignmentRunner | undefined
  /** Optional durable reconciler for startup crash recovery of in-flight assignments. */
  readonly assignmentReconciler?: ProjectAssignmentReconciler | undefined
  /** Optional live agent canceller invoked on owner cancellation, withdrawal, or revocation. */
  readonly assignmentCanceller?: ProjectAssignmentCanceller | undefined
  /** Optional single-inbox publication service handling handoff review records with no duplicate inbox. */
  readonly handoffReviewInbox?: CloudProjectHandoffReviewInbox | undefined
  /** Optional cloud task artifact store consulted for authoritative private-deliverable disclosure ceilings. */
  readonly artifactStore?: CloudArtifactStore | undefined
  /**
   * Explicitly allow admission-only assignment tests without a mounted execution runner.
   * Production runtimes MUST leave this false so missing execution runners fail loud.
   */
  readonly allowAdmissionOnlyForTest?: boolean | undefined
  /** Optional deterministic clock for tests. */
  readonly now?: (() => Date) | undefined
}

function tableValues<V>(table: KvTable<string, V>): V[] {
  const out: V[] = []
  for (const [, value] of table.entries()) out.push(value)
  return out
}

function assertValidProjectCode(projectCode: string): string {
  if (!PROJECT_CODE_RE.test(projectCode) || projectCode === '.' || projectCode === '..') {
    throw new CloudProjectWorkspaceError('INVALID_PROJECT_CODE', 400, `Invalid projectCode '${projectCode}'`)
  }
  return projectCode
}

function normalizeSafeAssetRelPath(rawPath: string): string {
  const trimmed = rawPath.trim().replaceAll('\\', '/')
  if (trimmed.length === 0 || trimmed.includes('\0') || trimmed.startsWith('/') || isAbsolute(trimmed)) {
    throw new CloudProjectWorkspaceError('INVALID_ASSET_PATH', 400, `Unsafe asset path '${rawPath}'`)
  }
  const normalized = normalize(trimmed).replaceAll('\\', '/')
  if (
    normalized === '.'
    || normalized === '..'
    || normalized.startsWith('../')
    || normalized.includes('/../')
    || normalized.startsWith('/')
  ) {
    throw new CloudProjectWorkspaceError('INVALID_ASSET_PATH', 400, `Asset path '${rawPath}' escapes project vault`)
  }
  return normalized
}

function assetRecordKey(projectCode: string, relativePath: string): string {
  return `${projectCode}:${relativePath}`
}

/**
 * Strip private task titles/links from Plan items whenever the viewer is not the server-verified owner.
 */
function redactPlanItemsForViewer(
  items: readonly CloudProjectPlanItem[],
  viewerMemberId: string,
): readonly CloudProjectPlanItem[] {
  return items.map((item) => {
    if (item.privateTaskOwnerMemberId !== null && item.privateTaskOwnerMemberId !== viewerMemberId) {
      return {
        ...item,
        privateTaskOwnerMemberId: null,
        privateTaskId: null,
        privateTaskTitle: null,
      }
    }
    return item
  })
}

/**
 * Sole transactional Linux Project Hub for Plan, Activity, immutable Assets Vault, confined
 * headless `octopus-kb`, and digest-bound handoff exports.
 */
export class CloudProjectWorkspaceService {
  private readonly planStates: KvTable<string, CloudProjectPlanState>
  private readonly planOps: KvTable<string, z.infer<typeof cloudProjectPlanOpRecordSchema>>
  private readonly activitySeq: KvTable<string, z.infer<typeof cloudProjectActivitySeqSchema>>
  private readonly activityEvents: KvTable<string, CloudProjectActivityRecord>
  private readonly assets: KvTable<string, CloudProjectAssetRecord>
  private readonly assetUploads: KvTable<string, CloudProjectAssetUploadRecord>
  private readonly assetCommitOps: KvTable<string, z.infer<typeof cloudProjectAssetCommitOpSchema>>
  private readonly handoffs: KvTable<string, HandoffExportPackage>
  private readonly handoffAudit: KvTable<string, HandoffAuditEntry>
  private readonly renewedApprovals: KvTable<string, z.infer<typeof cloudProjectRenewedApprovalRecordSchema>>
  private readonly assignments: KvTable<string, CloudProjectAssignmentRecord>
  private readonly deploymentStore: CloudDeploymentStore
  private readonly projectsRoot: string
  /** Resolved per-project upload, chunk, and storage limits. */
  readonly limits: CloudProjectWorkspaceLimits
  /** Confined per-project headless `octopus-kb` worker instance. */
  readonly kbWorker: ProjectKbWorker
  private readonly getStandingTeamReadiness: () => StandingTeamReadiness
  private assignmentRunner: ProjectAssignmentRunner | undefined
  private assignmentReconciler: ProjectAssignmentReconciler | undefined
  private assignmentCanceller: ProjectAssignmentCanceller | undefined
  private handoffReviewInbox: CloudProjectHandoffReviewInbox | undefined
  private artifactStore: CloudArtifactStore | undefined
  private lastKbReadiness: { readonly ready: boolean; readonly confinedWorkerReady: boolean } | null = null
  private inFlightKbReadinessProbe: Promise<Awaited<ReturnType<ProjectKbWorker['inspectReadiness']>>> | undefined
  private readonly allowAdmissionOnlyForTest: boolean
  private readonly runningAssignmentControllers = new Map<
    string,
    { readonly controller: AbortController; readonly assignment: CloudProjectAssignmentRecord }
  >()
  private readonly inFlightExecutions = new Map<string, Promise<CloudProjectAssignmentRecord>>()
  private closing = false
  private readonly now: () => Date
  private mutex: Promise<void> = Promise.resolve()

  constructor(options: CloudProjectWorkspaceServiceOptions) {
    this.planStates = options.domain.table('plan_states')
    this.planOps = options.domain.table('plan_ops')
    this.activitySeq = options.domain.table('activity_seq')
    this.activityEvents = options.domain.table('activity_events')
    this.assets = options.domain.table('assets')
    this.assetUploads = options.domain.table('asset_uploads')
    this.assetCommitOps = options.domain.table('asset_commit_ops')
    this.handoffs = options.domain.table('handoffs')
    this.handoffAudit = options.domain.table('handoff_audit')
    this.renewedApprovals = options.domain.table('renewed_approvals')
    this.assignments = options.domain.table('project_assignments')
    this.deploymentStore = options.deploymentStore
    this.projectsRoot = resolve(options.projectsRoot)
    this.limits = cloudProjectWorkspaceLimitsSchema.parse(options.limits ?? {})
    this.kbWorker = options.kbWorker instanceof ProjectKbWorker
      ? options.kbWorker
      : new ProjectKbWorker(options.kbWorker)
    this.getStandingTeamReadiness = options.getStandingTeamReadiness ?? (() => ({ qualified: false, supportedTemplates: [] }))
    this.assignmentRunner = options.assignmentRunner
    this.assignmentReconciler = options.assignmentReconciler
    this.assignmentCanceller = options.assignmentCanceller
    this.handoffReviewInbox = options.handoffReviewInbox
    this.artifactStore = options.artifactStore
    this.allowAdmissionOnlyForTest = options.allowAdmissionOnlyForTest ?? false
    this.now = options.now ?? (() => new Date())
    this.deploymentStore.attachProjectDisclosureVerifier({
      verifyRenewedReviewApproval: (
        projectCode,
        approvalId,
        contentDigest,
        destinationScope,
        destinationProjectCode,
        allowedOriginProjectCodes,
      ) => this.isRenewedApprovalValid(
        projectCode,
        approvalId,
        contentDigest,
        destinationScope,
        destinationProjectCode,
        allowedOriginProjectCodes,
      ),
      verifyExplicitReleaseApproval: (
        sourceProjectCode,
        approvalId,
        contentDigest,
        destinationScope,
        destinationProjectCode,
      ) => this.isExplicitReleaseValid(
        sourceProjectCode,
        approvalId,
        contentDigest,
        destinationScope,
        destinationProjectCode,
      ),
      resolveAuthoritativeSourceAudienceScope: (projectCode, sourceDigests, sourcePaths, claimedScope) =>
        this.resolveAuthoritativeSourceAudienceScope(projectCode, sourceDigests, sourcePaths, claimedScope),
      resolveAuthoritativeSourceOrigins: input => this.resolveAuthoritativeSourceOrigins(input),
    })
    this.wireReviewInboxDelegate()
  }

  /**
   * Attach or replace the cloud task artifact store consulted when deriving authoritative source
   * origins for private and group-approved task deliverables.
   *
   * @param artifactStore - Cloud artifact store instance or undefined.
   */
  setArtifactStore(artifactStore: CloudArtifactStore | undefined): void {
    this.artifactStore = artifactStore
  }

  /**
   * Attach or replace the single-inbox publication service used to register and sync handoff
   * and renewed disclosure reviews.
   *
   * @param inbox - Existing {@link CloudProjectPublicationService} inbox adapter or undefined.
   */
  setHandoffReviewInbox(inbox: CloudProjectHandoffReviewInbox | undefined): void {
    if (this.handoffReviewInbox !== undefined && this.handoffReviewInbox !== inbox) {
      this.handoffReviewInbox.attachProjectWorkspaceReviewDelegate?.(undefined)
    }
    this.handoffReviewInbox = inbox
    this.wireReviewInboxDelegate()
  }

  private wireReviewInboxDelegate(): void {
    this.handoffReviewInbox?.attachProjectWorkspaceReviewDelegate?.({
      verifyInboxReviewEligible: (managerDevice, input) =>
        this.verifyInboxReviewEligible(managerDevice, input),
      commitInboxReviewDecision: (managerDevice, input) =>
        this.commitInboxReviewDecision(managerDevice, input),
    })
  }

  /**
   * Resolve the narrowest server-authoritative source audience scope across referenced vault
   * assets, cloud task deliverables, paths in `projectCode`, and any caller-supplied ceiling.
   *
   * @param projectCode - Project code for relative path lookups.
   * @param sourceDigests - SHA-256 content digests referenced by the candidate payload.
   * @param sourcePaths - Project-relative paths referenced by the candidate payload.
   * @param claimedScope - Optional caller-supplied source audience scope ceiling.
   * @returns Narrowest authoritative source audience scope, or undefined if no ceiling applies.
   */
  resolveAuthoritativeSourceAudienceScope(
    projectCode: string,
    sourceDigests: readonly string[],
    sourcePaths: readonly string[],
    claimedScope?: PublicationAudienceScope,
  ): PublicationAudienceScope | undefined {
    return this.computeAuthoritativeSourceOrigins({
      destinationProjectCode: projectCode,
      destinationAudienceScope: 'organization_wide',
      sourceDigests,
      sourcePaths,
      claimedScope,
    }).narrowestScope
  }

  /**
   * Resolve server-authoritative `(projectCode, audienceScope)` source origins across vault assets,
   * sealed cloud task deliverables, destination paths, and caller-supplied origin metadata.
   *
   * @param input - Destination project/scope, candidate digests, paths, and optional caller claims.
   * @returns Deduplicated authoritative source origins and the narrowest audience scope ceiling.
   */
  resolveAuthoritativeSourceOrigins(input: {
    readonly destinationProjectCode: string
    readonly destinationAudienceScope: PublicationAudienceScope
    readonly contentDigest?: string | undefined
    readonly sourceDigests: readonly string[]
    readonly sourcePaths: readonly string[]
    readonly claimedScope?: PublicationAudienceScope | undefined
    readonly claimedSourceOrigins?: readonly DisclosureSourceOrigin[] | undefined
  }): {
    readonly sourceOrigins: readonly DisclosureSourceOrigin[]
    readonly narrowestScope: PublicationAudienceScope | undefined
  } {
    return this.computeAuthoritativeSourceOrigins(input)
  }

  private computeAuthoritativeSourceOrigins(input: {
    readonly destinationProjectCode: string
    readonly destinationAudienceScope: PublicationAudienceScope
    readonly contentDigest?: string | undefined
    readonly sourceDigests: readonly string[]
    readonly sourcePaths: readonly string[]
    readonly claimedScope?: PublicationAudienceScope | undefined
    readonly claimedSourceOrigins?: readonly DisclosureSourceOrigin[] | undefined
  }): {
    readonly sourceOrigins: readonly DisclosureSourceOrigin[]
    readonly narrowestScope: PublicationAudienceScope | undefined
  } {
    const rank: Record<PublicationAudienceScope, number> = {
      narrow: 1,
      project_members: 2,
      organization_wide: 3,
    }
    const collectedOrigins: DisclosureSourceOrigin[] = [...(input.claimedSourceOrigins ?? [])]
    const allAssets = tableValues(this.assets)
    const tenantId = this.tenantId()
    const resolvedArtifactStore = this.artifactStore ?? this.handoffReviewInbox?.getArtifactStore?.()
    const allArtifacts = resolvedArtifactStore !== undefined
      ? resolvedArtifactStore.listAllArtifacts().filter(item => item.tenantId === tenantId)
      : []

    const pathSet = new Set(input.sourcePaths.filter(p => p.length > 0))
    if (pathSet.size > 0) {
      for (const asset of allAssets) {
        if (asset.projectCode !== input.destinationProjectCode || asset.status !== 'active') continue
        if (
          pathSet.has(asset.relativePath)
          || (asset.kbRawRelPath !== null && pathSet.has(asset.kbRawRelPath))
        ) {
          collectedOrigins.push({
            projectCode: asset.projectCode,
            audienceScope: asset.sourceAudienceScope,
          })
        }
      }
    }

    const uniqueDigests = [...new Set([
      ...(input.contentDigest !== undefined && input.contentDigest.length > 0 ? [input.contentDigest] : []),
      ...input.sourceDigests.filter(d => d.length > 0),
    ])]
    for (const digest of uniqueDigests) {
      const matchedOrigins: Array<{
        readonly projectCode: string
        readonly audienceScope: PublicationAudienceScope
        readonly satisfiesDestLawfully: boolean
      }> = []
      for (const asset of allAssets) {
        const digestMatch = asset.currentDigest === digest
          || asset.versions.some(v => v.sha256 === digest)
          || (typeof asset.kbRawDigest === 'string' && asset.kbRawDigest === digest)
        if (!digestMatch) continue
        matchedOrigins.push({
          projectCode: asset.projectCode,
          audienceScope: asset.sourceAudienceScope,
          satisfiesDestLawfully: asset.projectCode === input.destinationProjectCode && asset.status === 'active',
        })
      }
      for (const artifact of allArtifacts) {
        if (artifact.sha256 !== digest) continue
        const scope = deriveArtifactSourceAudienceScope(artifact)
        matchedOrigins.push({
          projectCode: artifact.projectCode,
          audienceScope: scope,
          satisfiesDestLawfully: artifact.projectCode === input.destinationProjectCode
            && (artifact.originAudience === 'group' || artifact.approvedGroupChatIds.length > 0),
        })
      }
      if (matchedOrigins.length === 0) continue

      let highestActiveDestScope: PublicationAudienceScope | undefined
      for (const match of matchedOrigins) {
        if (!match.satisfiesDestLawfully) continue
        if (highestActiveDestScope === undefined || rank[match.audienceScope] > rank[highestActiveDestScope]) {
          highestActiveDestScope = match.audienceScope
        }
      }
      if (
        highestActiveDestScope !== undefined
        && rank[highestActiveDestScope] >= rank[input.destinationAudienceScope]
      ) {
        collectedOrigins.push({
          projectCode: input.destinationProjectCode,
          audienceScope: highestActiveDestScope,
        })
      } else {
        for (const match of matchedOrigins) {
          collectedOrigins.push({
            projectCode: match.projectCode,
            audienceScope: match.audienceScope,
          })
        }
      }
    }

    const sourceOrigins = mergeDisclosureSourceOrigins(collectedOrigins)
    let narrowestScope: PublicationAudienceScope | undefined = input.claimedScope
    for (const origin of sourceOrigins) {
      if (narrowestScope === undefined || rank[origin.audienceScope] < rank[narrowestScope]) {
        narrowestScope = origin.audienceScope
      }
    }
    return { sourceOrigins, narrowestScope }
  }

  /**
   * Verify that `destinationProjectCode` is a live authorized project in this tenant with at
   * least one active, non-removed member whose devices have not all been revoked.
   * Returns canonical recipient keys (`member:<id>`) for durable approval recording.
   */
  private assertAuthorizedHandoffDestination(destinationProjectCode: string): readonly string[] {
    const safeDst = assertValidProjectCode(destinationProjectCode)
    const inventory = this.deploymentStore.capabilities()
    if (!inventory.authorizedProjects.includes(safeDst)) {
      throw new CloudProjectWorkspaceError(
        'DESTINATION_NOT_BOUND',
        403,
        `Destination project '${safeDst}' is not authorized in this organization runtime`,
      )
    }
    const tenantId = this.tenantId()
    const recipientKeys = this.deploymentStore.listActiveOrgMembers()
      .filter(member => (
        member.status === 'active'
        && member.removedAt === null
        && member.tenantId === tenantId
        && member.authorizedProjects.includes(safeDst)
        && !this.deploymentStore.hasAllDevicesRevoked(member.memberId)
      ))
      .map(member => `member:${member.memberId}`)
      .sort()
    if (recipientKeys.length === 0) {
      throw new CloudProjectWorkspaceError(
        'DESTINATION_NOT_BOUND',
        403,
        `Destination project '${safeDst}' has no live authorized recipients`,
      )
    }
    return recipientKeys
  }

  /**
   * Verify that a submitting requester is still an active non-removed member authorized on
   * `projectCode` with at least one non-revoked device.
   */
  private assertRequesterStillActiveOnProject(memberId: string, projectCode: string): void {
    const member = this.deploymentStore.getOrgMember(memberId)
    if (
      !member
      || member.status !== 'active'
      || member.removedAt !== null
      || member.tenantId !== this.tenantId()
      || !member.authorizedProjects.includes(projectCode)
      || this.deploymentStore.hasAllDevicesRevoked(member.memberId)
    ) {
      throw new CloudProjectWorkspaceError(
        'REQUESTER_REVOKED',
        403,
        `Requesting member '${memberId}' is no longer authorized on project '${projectCode}'`,
      )
    }
  }

  /**
   * Attach or replace the runtime executor used to run admitted private project assignments.
   *
   * @param runner - Assignment execution callback or undefined.
   */
  setAssignmentRunner(runner: ProjectAssignmentRunner | undefined): void {
    this.assignmentRunner = runner
  }

  /**
   * Attach or replace the durable crash-recovery reconciler and live canceller for project assignments.
   *
   * @param hooks - Reconciler and live canceller wired to the resident runtime service.
   */
  setAssignmentRuntimeHooks(hooks: {
    readonly reconciler?: ProjectAssignmentReconciler | undefined
    readonly canceller?: ProjectAssignmentCanceller | undefined
  }): void {
    this.assignmentReconciler = hooks.reconciler
    this.assignmentCanceller = hooks.canceller
  }

  /**
   * Immediately abort any active in-flight project assignments affected by a live revocation,
   * device revocation, member removal, target withdrawal, or capability disablement.
   *
   * @param event - Live revocation or withdrawal event from {@link CloudDeploymentStore}.
   */
  abortActiveAssignmentsMatching(event: CloudLiveRevocationEvent): void {
    for (const entry of [...this.runningAssignmentControllers.values()]) {
      const a = entry.assignment
      const matches = (event.kind === 'target_withdrawn' && a.projectCode === event.projectCode && a.targetId === event.targetId)
        || (event.kind === 'member_removed' && a.ownerMemberId === event.memberId)
        || (event.kind === 'device_revoked' && a.ownerDeviceId === event.deviceId)
        || (event.kind === 'revision_revoked' && a.pinnedRevisionId === event.revisionId)
        || (event.kind === 'capability_disabled' && a.projectCode === event.projectCode && a.targetId === event.employeeId)
      if (!matches) continue
      entry.controller.abort(new CloudProjectWorkspaceError('TARGET_OR_ACCESS_REVOKED', 403, `Aborted due to ${event.kind}`))
      this.assignmentCanceller?.(a)
    }
  }

  private mutate<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutex.then(fn, fn)
    this.mutex = run.then(() => undefined, () => undefined)
    return run
  }

  private nowIso(): string {
    return this.now().toISOString()
  }

  private tenantId(): string {
    return this.deploymentStore.currentActiveState().tenantId
  }

  /**
   * Ensure and return the confined per-project filesystem directories (`root`, `vaultBlobs`,
   * `uploads`, `kb`, `drafts`, `tmp`) strictly beneath `projectsRoot`.
   *
   * @param projectCode - Validated project code.
   * @returns Canonical per-project directory paths.
   */
  async ensureProjectDirectories(projectCode: string): Promise<{
    readonly projectRoot: string
    readonly vaultBlobsDir: string
    readonly uploadsDir: string
    readonly kbRoot: string
    readonly draftsDir: string
    readonly tmpDir: string
  }> {
    const safeCode = assertValidProjectCode(projectCode)
    await mkdir(this.projectsRoot, { recursive: true, mode: 0o700 })
    const canonicalProjectsRoot = await realpath(this.projectsRoot)
    const projectRoot = resolve(canonicalProjectsRoot, safeCode)
    const rel = relative(canonicalProjectsRoot, projectRoot)
    if (rel !== safeCode || rel.includes('..') || isAbsolute(rel)) {
      throw new CloudProjectWorkspaceError('CONFINEMENT_VIOLATION', 403, `Project path '${projectCode}' escapes projects root`)
    }
    const vaultBlobsDir = join(projectRoot, 'vault', 'blobs')
    const uploadsDir = join(projectRoot, 'uploads')
    const kbRoot = join(projectRoot, 'kb')
    const draftsDir = join(projectRoot, 'drafts')
    const tmpDir = join(projectRoot, 'tmp')
    for (const dir of [projectRoot, join(projectRoot, 'vault'), vaultBlobsDir, uploadsDir, kbRoot, draftsDir, tmpDir]) {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await chmod(dir, 0o700).catch(() => undefined)
    }
    return {
      projectRoot: await realpath(projectRoot),
      vaultBlobsDir: await realpath(vaultBlobsDir),
      uploadsDir: await realpath(uploadsDir),
      kbRoot: await realpath(kbRoot),
      draftsDir: await realpath(draftsDir),
      tmpDir: await realpath(tmpDir),
    }
  }

  /**
   * Inspect live non-network readiness of this Linux Project Hub and its confined KB worker.
   *
   * @param options - Registered model tool flags and standing-team qualification status.
   * @returns Verified {@link CloudProjectWorkspaceReadinessSnapshot}.
   */
  async inspectReadiness(options?: {
    readonly standingTeamsQualified?: boolean
    readonly supportedStandingTeams?: readonly ('document' | 'case' | 'comms')[]
    readonly registeredTools?: ReadonlySet<string>
  }): Promise<CloudProjectWorkspaceReadinessSnapshot> {
    const probeDir = join(this.projectsRoot, '.kb-readiness-probe')
    await mkdir(probeDir, { recursive: true, mode: 0o700 })
    let probe = this.inFlightKbReadinessProbe
    if (probe === undefined) {
      probe = this.kbWorker.inspectReadiness(probeDir).finally(() => {
        if (this.inFlightKbReadinessProbe === probe) {
          this.inFlightKbReadinessProbe = undefined
        }
      })
      this.inFlightKbReadinessProbe = probe
    }
    const kbReport = await probe
    const reg = options?.registeredTools
    const hasTool = (name: OptionalProjectTool) => (reg === undefined ? true : reg.has(name))
    const requiresLinuxLandlock = process.platform === 'linux'
      && (kbReport.mode === 'packaged' || this.kbWorker.spec.requireConfinement || this.kbWorker.spec.landlockRunPath !== null)
    const confinedWorkerReady = kbReport.ready && (!requiresLinuxLandlock || (kbReport.landlockEnforced && kbReport.memoryLimitEnforced))
    this.lastKbReadiness = { ready: kbReport.ready, confinedWorkerReady }
    return {
      version: 1,
      tenantId: this.tenantId(),
      planServiceMounted: true,
      vaultServiceMounted: true,
      kbProviderReady: kbReport.ready,
      confinedWorkerReady,
      standingTeamsQualified: options?.standingTeamsQualified ?? false,
      supportedStandingTeams: [...(options?.supportedStandingTeams ?? [])],
      tools: {
        planQueryRegistered: hasTool(PROJECT_PLAN_QUERY_TOOL),
        planMutateRegistered: hasTool(PROJECT_PLAN_MUTATE_TOOL),
        kbRetrieveRegistered: hasTool(PROJECT_KB_RETRIEVE_TOOL),
        kbReadRegistered: hasTool(PROJECT_KB_READ_TOOL),
        assetPullRegistered: hasTool(PROJECT_ASSET_PULL_TOOL),
        assetPushRegistered: hasTool(PROJECT_ASSET_PUSH_TOOL),
      },
      disabledCapabilities: [...this.deploymentStore.listDisabledProjectCapabilities()],
    }
  }

  private authorizeDevice(
    device: AuthenticatedOrgDevice,
    projectCode: string,
    point: 'cached_view' | 'tool_execute' | 'download' | 'asset_push',
    employeeCtx?: ProjectEmployeeExecutionContext,
    requiredProjectTool?: OptionalProjectTool,
    imCoentryCtx?: ImHumanCoentryContext,
  ): void {
    const safeCode = assertValidProjectCode(projectCode)
    if (employeeCtx !== undefined && imCoentryCtx !== undefined) {
      throw new CloudProjectWorkspaceError(
        'INVALID_EXECUTION_CONTEXT',
        400,
        'Cannot combine employeeCtx and imCoentryCtx on the same project workspace operation',
      )
    }
    if (imCoentryCtx !== undefined) {
      if (device.tenantId !== this.tenantId()) {
        throw new CloudProjectWorkspaceError('TENANT_MISMATCH', 403, `Device tenant '${device.tenantId}' does not match '${this.tenantId()}'`)
      }
      const authorizedProjects = this.deploymentStore.capabilities().authorizedProjects
      if (authorizedProjects.length > 0 && !authorizedProjects.includes(safeCode)) {
        throw new CloudProjectWorkspaceError('PROJECT_NOT_AUTHORIZED', 403, `Project '${safeCode}' is not authorized on this tenant`)
      }
      const liveIm = imCoentryCtx.verifyLive()
      if (!liveIm.allowed) {
        throw new CloudProjectWorkspaceError('PARTICIPANT_GRANT_REVOKED', 403, liveIm.reason)
      }
      if (imCoentryCtx.linkedMemberId !== null) {
        const linked = this.deploymentStore.getOrgMember(imCoentryCtx.linkedMemberId)
        if (!linked || linked.tenantId !== this.tenantId() || linked.status !== 'active') {
          throw new CloudProjectWorkspaceError('MEMBER_REMOVED', 403, `Organization member '${imCoentryCtx.linkedMemberId}' has been removed`)
        }
        if (device.memberId !== linked.memberId) {
          throw new CloudProjectWorkspaceError('MEMBER_MISMATCH', 403, 'Verified IM human co-entry member does not match device identity')
        }
        if (!linked.authorizedProjects.includes(safeCode)) {
          throw new CloudProjectWorkspaceError('PROJECT_NOT_AUTHORIZED', 403, `Member '${linked.memberId}' is not authorized for project '${safeCode}'`)
        }
        const memberDevices = this.deploymentStore.listOrgDevicesForMember(linked.memberId)
        if (memberDevices.length > 0 && memberDevices.every(d => d.status !== 'active')) {
          throw new CloudProjectWorkspaceError('DEVICE_REVOKED', 403, `All enrolled devices for member '${linked.memberId}' have been revoked`)
        }
      } else if (!device.authorizedProjects.includes(safeCode)) {
        throw new CloudProjectWorkspaceError('PROJECT_NOT_AUTHORIZED', 403, `Verified IM participant is not authorized for project '${safeCode}'`)
      }
      if (point === 'download' && imCoentryCtx.audience === 'group' && !imCoentryCtx.groupReadable) {
        throw new CloudProjectWorkspaceError(
          'GROUP_READ_DISABLED',
          403,
          'Shared asset downloads are not enabled on this bound group route',
        )
      }
      return
    }
    let seatCheck: Parameters<ReturnType<CloudDeploymentStore['getAuthorizationResolver']>['authorizeAccess']>[0]['seatCheck']
    if (employeeCtx !== undefined) {
      const revision = this.deploymentStore.getRevision(employeeCtx.revisionId)
      if (!revision || !revision.manifest) {
        throw new CloudProjectWorkspaceError('REVISION_NOT_FOUND', 403, `Revision '${employeeCtx.revisionId}' was not found`)
      }
      if (revision.manifest.projectCode !== safeCode) {
        throw new CloudProjectWorkspaceError(
          'PROJECT_NOT_AUTHORIZED',
          403,
          `Revision '${employeeCtx.revisionId}' belongs to project '${revision.manifest.projectCode}', not '${safeCode}'`,
        )
      }
      if (requiredProjectTool !== undefined) {
        const seat = employeeCtx.seatId !== undefined
          ? (revision.manifest.seats.find(s => s.seatId === employeeCtx.seatId) ?? revision.manifest.seats[0])
          : revision.manifest.seats[0]
        if (!seat) {
          throw new CloudProjectWorkspaceError('CAPABILITY_DISABLED', 403, `Revision '${employeeCtx.revisionId}' declares no seats`)
        }
        const role = revision.manifest.sourceKind === 'standing_team'
          ? (seat.role === 'lead' ? 'team-lead' : 'team-seat')
          : 'private'
        const stReadiness = this.getStandingTeamReadiness()
        const kbConfigured = this.kbWorker.spec.mode !== 'unconfigured'
        const requiresLinuxLandlock = process.platform === 'linux'
          && (this.kbWorker.spec.mode === 'packaged' || this.kbWorker.spec.requireConfinement || this.kbWorker.spec.landlockRunPath !== null)
        const kbProviderReady = this.lastKbReadiness !== null ? this.lastKbReadiness.ready : kbConfigured
        const confinedWorkerReady = this.lastKbReadiness !== null
          ? this.lastKbReadiness.confinedWorkerReady
          : (kbConfigured && (!requiresLinuxLandlock || this.kbWorker.spec.landlockRunPath !== null))
        seatCheck = {
          seat,
          role,
          requiredTools: [requiredProjectTool],
          projectReadiness: {
            version: 1,
            tenantId: this.tenantId(),
            planServiceMounted: true,
            vaultServiceMounted: true,
            kbProviderReady,
            confinedWorkerReady,
            standingTeamsQualified: stReadiness.qualified,
            supportedStandingTeams: [...stReadiness.supportedTemplates],
            tools: {
              planQueryRegistered: true,
              planMutateRegistered: true,
              kbRetrieveRegistered: true,
              kbReadRegistered: true,
              assetPullRegistered: true,
              assetPushRegistered: true,
            },
            disabledCapabilities: [...this.deploymentStore.listDisabledProjectCapabilities()],
          },
        }
      }

      // Dedicated least-privilege project agent execution identity path (decoupled from removed human creator).
      if (employeeCtx.executionIdentity !== undefined) {
        const execId = employeeCtx.executionIdentity
        if (execId.tenantId !== this.tenantId() || execId.projectCode !== safeCode) {
          throw new CloudProjectWorkspaceError(
            'PROJECT_NOT_AUTHORIZED',
            403,
            `Project agent identity '${execId.identityId}' is not scoped to project '${safeCode}'`,
          )
        }
        const liveId = execId.verifyLive()
        if (!liveId.allowed) {
          throw new CloudProjectWorkspaceError('IDENTITY_DISABLED', 403, liveId.reason)
        }
        if (requiredProjectTool !== undefined && !execId.allowedTools.has(requiredProjectTool)) {
          throw new CloudProjectWorkspaceError(
            'CAPABILITY_DISABLED',
            403,
            `Project agent identity '${execId.identityId}' ACL does not permit tool '${requiredProjectTool}'`,
          )
        }
        if (revision.revokedAt !== undefined && revision.revokedAt !== null) {
          throw new CloudProjectWorkspaceError('REVISION_REVOKED', 403, `Revision '${revision.revisionId}' has been revoked`)
        }
        const targetId = revision.manifest.target.id
        if (this.deploymentStore.isTargetWithdrawn(safeCode, targetId, revision.revisionId)) {
          throw new CloudProjectWorkspaceError(
            'TARGET_WITHDRAWN',
            403,
            `Published target '${targetId}' on project '${safeCode}' has been withdrawn`,
          )
        }
        if (seatCheck !== undefined && requiredProjectTool !== undefined) {
          const eff = resolveEffectiveSeatCapabilities({
            manifestVersion: revision.manifest.manifestVersion,
            sourceKind: revision.manifest.sourceKind,
            seat: seatCheck.seat,
            role: seatCheck.role,
            audience: employeeCtx.audience,
            revisionApprovedAtSeq: revision.approvedAtSeq ?? null,
            projectReadiness: seatCheck.projectReadiness,
            disabledProjectCapabilities: this.deploymentStore.listDisabledProjectCapabilities(targetId, safeCode),
          })
          if (!eff.effectiveTools.has(requiredProjectTool)) {
            throw new CloudProjectWorkspaceError(
              'CAPABILITY_DISABLED',
              403,
              `Tool '${requiredProjectTool}' is disabled or ungranted on revision '${revision.revisionId}' (${employeeCtx.audience})`,
            )
          }
        }
        return
      }

      // Verified IM channel participant path (Feishu or DingTalk co-entry without requiring an enrolled Desktop device).
      if (employeeCtx.imChannelParticipant !== undefined) {
        const imPart = employeeCtx.imChannelParticipant
        const liveIm = imPart.verifyLive()
        if (!liveIm.allowed) {
          throw new CloudProjectWorkspaceError('PARTICIPANT_GRANT_REVOKED', 403, liveIm.reason)
        }
        if (imPart.linkedMemberId !== null) {
          const linked = this.deploymentStore.getOrgMember(imPart.linkedMemberId)
          if (!linked || linked.status !== 'active') {
            throw new CloudProjectWorkspaceError('MEMBER_REMOVED', 403, `Organization member '${imPart.linkedMemberId}' has been removed`)
          }
          if (!linked.authorizedProjects.includes(safeCode)) {
            throw new CloudProjectWorkspaceError('PROJECT_NOT_AUTHORIZED', 403, `Member '${linked.memberId}' is not authorized for project '${safeCode}'`)
          }
          const memberDevices = this.deploymentStore.listOrgDevicesForMember(linked.memberId)
          if (memberDevices.length > 0 && memberDevices.every(d => d.status !== 'active')) {
            throw new CloudProjectWorkspaceError('DEVICE_REVOKED', 403, `All enrolled devices for member '${linked.memberId}' have been revoked`)
          }
        }
        if (revision.revokedAt !== undefined && revision.revokedAt !== null) {
          throw new CloudProjectWorkspaceError('REVISION_REVOKED', 403, `Revision '${revision.revisionId}' has been revoked`)
        }
        const targetId = revision.manifest.target.id
        if (this.deploymentStore.isTargetWithdrawn(safeCode, targetId, revision.revisionId)) {
          throw new CloudProjectWorkspaceError(
            'TARGET_WITHDRAWN',
            403,
            `Published target '${targetId}' on project '${safeCode}' has been withdrawn`,
          )
        }
        if (seatCheck !== undefined && requiredProjectTool !== undefined) {
          const eff = resolveEffectiveSeatCapabilities({
            manifestVersion: revision.manifest.manifestVersion,
            sourceKind: revision.manifest.sourceKind,
            seat: seatCheck.seat,
            role: seatCheck.role,
            audience: employeeCtx.audience,
            revisionApprovedAtSeq: revision.approvedAtSeq ?? null,
            projectReadiness: seatCheck.projectReadiness,
            disabledProjectCapabilities: this.deploymentStore.listDisabledProjectCapabilities(targetId, safeCode),
          })
          if (!eff.effectiveTools.has(requiredProjectTool)) {
            throw new CloudProjectWorkspaceError(
              'CAPABILITY_DISABLED',
              403,
              `Tool '${requiredProjectTool}' is disabled or ungranted on revision '${revision.revisionId}' (${employeeCtx.audience})`,
            )
          }
        }
        return
      }
    }
    const caller: CloudAuthorizationCaller = {
      kind: 'device',
      tenantId: device.tenantId,
      memberId: device.memberId,
      deviceId: device.deviceId,
      verifiedPerson: device.feishuPerson ?? null,
      isHostAdmin: device.role === 'admin',
    }
    const decision = this.deploymentStore.getAuthorizationResolver().authorizeAccess({
      point,
      caller,
      projectCode: safeCode,
      requireProjectMembership: true,
      ...(employeeCtx !== undefined
        ? {
          revisionId: employeeCtx.revisionId,
          audience: employeeCtx.audience,
          ...(seatCheck !== undefined ? { seatCheck } : {}),
        }
        : {}),
    })
    if (!decision.allowed) {
      throw new CloudProjectWorkspaceError(decision.code, 403, decision.reason)
    }
  }

  private async appendActivityLocked(input: {
    readonly projectCode: string
    readonly kind: CloudProjectActivityRecord['kind']
    readonly visibility: 'shared' | 'private'
    readonly ownerMemberId: string | null
    readonly actorMemberId: string
    readonly summary: string
    readonly targetRef: string | null
    readonly sourceChannel?: 'desktop' | 'feishu' | 'dingtalk' | 'project_schedule' | undefined
    readonly executionIdentityId?: string | null | undefined
  }): Promise<CloudProjectActivityRecord> {
    const prev = this.activitySeq.get(input.projectCode)?.lastSeq ?? 0
    const seq = prev + 1
    await this.activitySeq.put(input.projectCode, { projectCode: input.projectCode, lastSeq: seq })
    const record: CloudProjectActivityRecord = {
      seq,
      eventId: `act-${input.projectCode}-${seq}-${randomUUID().slice(0, 8)}`,
      tenantId: this.tenantId(),
      projectCode: input.projectCode,
      kind: input.kind,
      visibility: input.visibility,
      ownerMemberId: input.ownerMemberId,
      actorMemberId: input.actorMemberId,
      summary: input.summary.slice(0, 512),
      targetRef: input.targetRef,
      createdAt: this.nowIso(),
      ...(input.sourceChannel !== undefined ? { sourceChannel: input.sourceChannel } : {}),
      ...(input.executionIdentityId !== undefined ? { executionIdentityId: input.executionIdentityId } : {}),
    }
    await this.activityEvents.put(`${input.projectCode}:${String(seq).padStart(12, '0')}`, record)
    return record
  }

  private async appendHandoffAuditLocked(input: Omit<HandoffAuditEntry, 'seq' | 'at'>): Promise<HandoffAuditEntry> {
    const existing = tableValues(this.handoffAudit)
    const seq = existing.reduce((max, row) => Math.max(max, row.seq), 0) + 1
    const entry: HandoffAuditEntry = {
      ...input,
      seq,
      at: this.nowIso(),
    }
    await this.handoffAudit.put(String(seq).padStart(12, '0'), entry)
    return entry
  }

  /**
   * Record an activity event for a private task. Private task events are NEVER returned
   * in shared Activity projections to any caller other than `ownerMemberId`.
   *
   * @param input - Private task activity metadata.
   * @returns Persisted activity record.
   */
  recordPrivateTaskActivity(input: {
    readonly projectCode: string
    readonly ownerMemberId: string
    readonly taskId: string
    readonly privateTitle: string
  }): Promise<CloudProjectActivityRecord> {
    const safeCode = assertValidProjectCode(input.projectCode)
    return this.mutate(() => this.appendActivityLocked({
      projectCode: safeCode,
      kind: 'private_task_event',
      visibility: 'private',
      ownerMemberId: input.ownerMemberId,
      actorMemberId: input.ownerMemberId,
      summary: input.privateTitle,
      targetRef: `private-task:${input.taskId}`,
    }))
  }

  /**
   * Record a redacted shared project schedule activity event attributed to the dedicated
   * project agent execution identity (never exposes private prompts or credentials).
   *
   * @param input - Schedule execution or suppression event details.
   * @returns Persisted activity record.
   */
  recordScheduledActivity(input: {
    readonly projectCode: string
    readonly kind: 'schedule_executed' | 'schedule_suppressed'
    readonly executionIdentityId: string | null
    readonly dispatchId: string
    readonly occurrenceKey: string
    readonly summary: string
  }): Promise<CloudProjectActivityRecord> {
    const safeCode = assertValidProjectCode(input.projectCode)
    const actor = input.executionIdentityId !== null
      ? `project-agent:${input.executionIdentityId}`
      : 'cloud-scheduler'
    return this.mutate(() => this.appendActivityLocked({
      projectCode: safeCode,
      kind: input.kind,
      visibility: 'shared',
      ownerMemberId: null,
      actorMemberId: actor,
      summary: input.summary,
      targetRef: `schedule:${input.dispatchId}:${input.occurrenceKey}`,
      sourceChannel: 'project_schedule',
      executionIdentityId: input.executionIdentityId,
    }))
  }

  /**
   * Record a shared IM group/DM co-entry activity event attributed to its verified channel.
   *
   * @param input - Channel, actor, summary, and target reference.
   * @returns Persisted activity record.
   */
  recordImCoentryActivity(input: {
    readonly projectCode: string
    readonly channel: 'feishu' | 'dingtalk'
    readonly actorMemberId: string
    readonly summary: string
    readonly targetRef: string | null
  }): Promise<CloudProjectActivityRecord> {
    const safeCode = assertValidProjectCode(input.projectCode)
    return this.mutate(() => this.appendActivityLocked({
      projectCode: safeCode,
      kind: 'im_coentry_event',
      visibility: 'shared',
      ownerMemberId: null,
      actorMemberId: input.actorMemberId,
      summary: input.summary,
      targetRef: input.targetRef,
      sourceChannel: input.channel,
    }))
  }

  /**
   * Query the authoritative Plan board for a project. Automatically strips private task
   * titles, links, and metadata owned by other members.
   *
   * @param device - Authenticated enrolled member device.
   * @param input - Project code, optional status/assignee filter, and optional employee execution context.
   * @returns Current Plan revision and visible Plan items.
   */
  queryPlan(
    device: AuthenticatedOrgDevice,
    input: {
      readonly projectCode: string
      readonly status?: CloudProjectPlanItem['status'] | undefined
      readonly assigneeId?: string | undefined
      readonly employeeCtx?: ProjectEmployeeExecutionContext | undefined
      readonly imCoentryCtx?: ImHumanCoentryContext | undefined
    },
  ): {
    readonly projectCode: string
    readonly revision: number
    readonly items: readonly CloudProjectPlanItem[]
    readonly updatedAt: string | null
  } {
    const safeCode = assertValidProjectCode(input.projectCode)
    this.authorizeDevice(
      device,
      safeCode,
      input.employeeCtx !== undefined ? 'tool_execute' : 'cached_view',
      input.employeeCtx,
      input.employeeCtx !== undefined ? PROJECT_PLAN_QUERY_TOOL : undefined,
      input.imCoentryCtx,
    )
    const state = this.planStates.get(safeCode)
    const rawItems = state?.items ?? []
    const viewerMemberId = input.imCoentryCtx?.audience === 'group' ? '' : device.memberId
    const visible = redactPlanItemsForViewer(rawItems, viewerMemberId).filter((item) => {
      if (input.status !== undefined && item.status !== input.status) return false
      if (input.assigneeId !== undefined && item.assigneeId !== input.assigneeId) return false
      return true
    })
    return {
      projectCode: safeCode,
      revision: state?.revision ?? 0,
      items: visible,
      updatedAt: state?.updatedAt ?? null,
    }
  }

  /**
   * Apply transactional Plan mutations guarded by optimistic `expectedRevision` and idempotent
   * `operationId` under the sole Linux writer mutex.
   *
   * @param device - Authenticated enrolled member device.
   * @param input - Project code, expected revision, idempotency key, mutations, and optional employee context.
   * @returns Updated Plan state and idempotency flag.
   */
  mutatePlan(
    device: AuthenticatedOrgDevice,
    input: {
      readonly projectCode: string
      readonly expectedRevision: number
      readonly operationId: string
      readonly operations: readonly PlanMutationOp[]
      readonly employeeCtx?: ProjectEmployeeExecutionContext | undefined
      readonly imCoentryCtx?: ImHumanCoentryContext | undefined
    },
  ): Promise<{
    readonly projectCode: string
    readonly revision: number
    readonly items: readonly CloudProjectPlanItem[]
    readonly idempotentReplay: boolean
    readonly updatedAt: string
  }> {
    const safeCode = assertValidProjectCode(input.projectCode)
    const viewerMemberId = input.imCoentryCtx?.audience === 'group' ? '' : device.memberId
    return this.mutate(async () => {
      this.authorizeDevice(
        device,
        safeCode,
        'tool_execute',
        input.employeeCtx,
        input.employeeCtx !== undefined ? PROJECT_PLAN_MUTATE_TOOL : undefined,
        input.imCoentryCtx,
      )
      const parsedOps = input.operations.map(rawOp => planMutationOpSchema.parse(rawOp))
      const requestFingerprint = createHash('sha256').update(JSON.stringify({
        actorMemberId: device.memberId,
        projectCode: safeCode,
        expectedRevision: input.expectedRevision,
        operations: parsedOps,
      })).digest('hex')
      const opKey = `${safeCode}:${device.memberId}:${input.operationId}`
      const legacyOp = this.planOps.get(`${safeCode}:${input.operationId}`)
      const priorOp = this.planOps.get(opKey)
        ?? (legacyOp?.actorMemberId === device.memberId ? legacyOp : undefined)
      if (priorOp !== undefined) {
        if (priorOp.requestFingerprint !== undefined && priorOp.requestFingerprint !== requestFingerprint) {
          throw new CloudProjectWorkspaceError(
            'OPERATION_CONFLICT',
            409,
            `Plan operation '${input.operationId}' was already committed with a different mutation payload`,
          )
        }
        const current = this.planStates.get(safeCode)
        return {
          projectCode: safeCode,
          revision: current?.revision ?? priorOp.resultingRevision,
          items: redactPlanItemsForViewer(current?.items ?? [], viewerMemberId),
          idempotentReplay: true,
          updatedAt: current?.updatedAt ?? priorOp.committedAt,
        }
      }

      const current = this.planStates.get(safeCode) ?? {
        projectCode: safeCode,
        tenantId: this.tenantId(),
        revision: 0,
        items: [],
        updatedAt: this.nowIso(),
      }
      if (current.revision !== input.expectedRevision) {
        throw new CloudProjectWorkspaceError(
          'PLAN_REVISION_CONFLICT',
          409,
          `Project '${safeCode}' plan revision is ${current.revision}, expected ${input.expectedRevision}`,
          { currentRevision: current.revision },
        )
      }

      const nowIso = this.nowIso()
      const nextItems = [...current.items]
      for (const op of parsedOps) {
        if (op.kind === 'add_item') {
          if (nextItems.length >= this.limits.maxPlanItemsPerProject) {
            throw new CloudProjectWorkspaceError('PLAN_LIMIT_EXCEEDED', 422, 'Project plan item limit reached')
          }
          const itemId = op.itemId ?? `plan-${randomUUID().slice(0, 10)}`
          if (nextItems.some(i => i.itemId === itemId)) {
            throw new CloudProjectWorkspaceError('PLAN_ITEM_EXISTS', 409, `Plan item '${itemId}' already exists`)
          }
          nextItems.push({
            itemId,
            title: op.title,
            description: op.description ?? '',
            status: op.status ?? 'todo',
            assigneeKind: op.assigneeKind ?? 'unassigned',
            assigneeId: op.assigneeId ?? null,
            assigneeLabel: op.assigneeLabel ?? null,
            linkedAssetPaths: (op.linkedAssetPaths ?? []).map(normalizeSafeAssetRelPath),
            privateTaskOwnerMemberId: op.privateTaskId ? device.memberId : null,
            privateTaskId: op.privateTaskId ?? null,
            privateTaskTitle: op.privateTaskId ? (op.privateTaskTitle ?? null) : null,
            updatedByMemberId: device.memberId,
            updatedAt: nowIso,
          })
        } else if (op.kind === 'update_item') {
          const idx = nextItems.findIndex(i => i.itemId === op.itemId)
          if (idx < 0) {
            throw new CloudProjectWorkspaceError('PLAN_ITEM_NOT_FOUND', 404, `Plan item '${op.itemId}' was not found`)
          }
          const existing = nextItems[idx]
          if (existing === undefined) {
            throw new CloudProjectWorkspaceError('PLAN_ITEM_NOT_FOUND', 404, `Plan item '${op.itemId}' does not exist`)
          }
          nextItems[idx] = {
            ...existing,
            ...(op.title !== undefined ? { title: op.title } : {}),
            ...(op.description !== undefined ? { description: op.description } : {}),
            ...(op.status !== undefined ? { status: op.status } : {}),
            ...(op.assigneeKind !== undefined ? { assigneeKind: op.assigneeKind } : {}),
            ...(op.assigneeId !== undefined ? { assigneeId: op.assigneeId } : {}),
            ...(op.assigneeLabel !== undefined ? { assigneeLabel: op.assigneeLabel } : {}),
            ...(op.linkedAssetPaths !== undefined ? { linkedAssetPaths: op.linkedAssetPaths.map(normalizeSafeAssetRelPath) } : {}),
            updatedByMemberId: device.memberId,
            updatedAt: nowIso,
          }
        } else {
          const idx = nextItems.findIndex(i => i.itemId === op.itemId)
          if (idx < 0) {
            throw new CloudProjectWorkspaceError('PLAN_ITEM_NOT_FOUND', 404, `Plan item '${op.itemId}' was not found`)
          }
          nextItems.splice(idx, 1)
        }
      }

      const nextRevision = current.revision + 1
      const nextState: CloudProjectPlanState = {
        projectCode: safeCode,
        tenantId: this.tenantId(),
        revision: nextRevision,
        items: nextItems,
        updatedAt: nowIso,
      }
      await this.planStates.put(safeCode, nextState)
      await this.planOps.put(opKey, {
        operationId: input.operationId,
        projectCode: safeCode,
        resultingRevision: nextRevision,
        actorMemberId: device.memberId,
        requestFingerprint,
        committedAt: nowIso,
      })
      await this.appendActivityLocked({
        projectCode: safeCode,
        kind: 'plan_updated',
        visibility: 'shared',
        ownerMemberId: null,
        actorMemberId: device.memberId,
        summary: `Plan updated to revision ${nextRevision} (${input.operations.length} change(s))`,
        targetRef: `plan:rev:${nextRevision}`,
        sourceChannel: input.imCoentryCtx?.channel ?? input.employeeCtx?.sourceChannel ?? 'desktop',
        ...(input.employeeCtx?.executionIdentity !== undefined
          ? { executionIdentityId: input.employeeCtx.executionIdentity.identityId }
          : {}),
      })
      return {
        projectCode: safeCode,
        revision: nextRevision,
        items: redactPlanItemsForViewer(nextItems, viewerMemberId),
        idempotentReplay: false,
        updatedAt: nowIso,
      }
    })
  }

  /**
   * List per-project Activity events visible to `device`. Private task events are strictly
   * hidden from shared Activity projections (`includeOwnPrivate !== true`) and NEVER shown
   * to any member other than their server-verified owner.
   *
   * @param device - Authenticated enrolled member device.
   * @param input - Project code, optional limit, `beforeSeq`, and `includeOwnPrivate` flag.
   * @returns Filtered activity feed ordered newest-first.
   */
  listActivity(
    device: AuthenticatedOrgDevice,
    input: {
      readonly projectCode: string
      readonly limit?: number | undefined
      readonly beforeSeq?: number | undefined
      readonly includeOwnPrivate?: boolean | undefined
      readonly employeeCtx?: ProjectEmployeeExecutionContext | undefined
      readonly imCoentryCtx?: ImHumanCoentryContext | undefined
    },
  ): readonly CloudProjectActivityRecord[] {
    const safeCode = assertValidProjectCode(input.projectCode)
    this.authorizeDevice(device, safeCode, 'cached_view', input.employeeCtx, undefined, input.imCoentryCtx)
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 200)
    const allowOwnPrivate = input.includeOwnPrivate === true && input.imCoentryCtx === undefined
    const rows = tableValues(this.activityEvents)
      .filter((row) => {
        if (row.projectCode !== safeCode) return false
        if (input.beforeSeq !== undefined && row.seq >= input.beforeSeq) return false
        if (row.visibility === 'private') {
          return allowOwnPrivate && row.ownerMemberId === device.memberId
        }
        return true
      })
      .sort((a, b) => b.seq - a.seq)
    return rows.slice(0, limit)
  }

  /**
   * List assets in a project's immutable vault.
   * Enrolled-member direct access and verified human IM co-entry see authorized active project assets
   * (bound groups require `groupReadable` and exclude `narrow` assets); published employee execution
   * intersects strictly with `employeeCtx.pinnedAssetDigests` so newly uploaded files never leak!
   *
   * @param device - Authenticated enrolled member device.
   * @param input - Project code, optional `includeRemoved` flag, and optional employee or IM co-entry context.
   * @returns Visible vault asset records.
   */
  listAssets(
    device: AuthenticatedOrgDevice,
    input: {
      readonly projectCode: string
      readonly includeRemoved?: boolean | undefined
      readonly employeeCtx?: ProjectEmployeeExecutionContext | undefined
      readonly imCoentryCtx?: ImHumanCoentryContext | undefined
    },
  ): readonly CloudProjectAssetRecord[] {
    const safeCode = assertValidProjectCode(input.projectCode)
    this.authorizeDevice(
      device,
      safeCode,
      input.employeeCtx !== undefined ? 'tool_execute' : 'cached_view',
      input.employeeCtx,
      input.employeeCtx !== undefined ? PROJECT_ASSET_PULL_TOOL : undefined,
      input.imCoentryCtx,
    )
    if (input.imCoentryCtx?.audience === 'group' && !input.imCoentryCtx.groupReadable) {
      throw new CloudProjectWorkspaceError(
        'GROUP_READ_DISABLED',
        403,
        'Shared project asset listing is not enabled on this bound group route',
      )
    }
    return tableValues(this.assets)
      .filter((row) => {
        if (row.projectCode !== safeCode) return false
        if (input.includeRemoved !== true && row.status !== 'active') return false
        if (input.employeeCtx !== undefined && !input.employeeCtx.pinnedAssetDigests.has(row.currentDigest)) {
          return false
        }
        if (input.imCoentryCtx?.audience === 'group' && row.sourceAudienceScope === 'narrow') {
          return false
        }
        return true
      })
      .sort((a, b) => a.relativePath.localeCompare(b.relativePath))
  }

  /**
   * Check whether `memberId` is currently an active, non-removed designated project manager on
   * `projectCode` with at least one unrevoked device.
   */
  private isLiveProjectManager(memberId: string, projectCode: string): boolean {
    const tenantId = this.tenantId()
    const member = this.deploymentStore.getOrgMember(memberId)
    if (
      !member
      || member.tenantId !== tenantId
      || member.status !== 'active'
      || member.removedAt !== null
      || !member.authorizedProjects.includes(projectCode)
      || this.deploymentStore.hasAllDevicesRevoked(memberId)
    ) {
      return false
    }
    return this.deploymentStore.listProjectManagers(projectCode).some(
      mgr => mgr.tenantId === tenantId
        && mgr.projectCode === projectCode
        && mgr.memberId === memberId
        && mgr.status === 'active',
    )
  }

  /**
   * Verify whether a renewed publication review approval ID is active, live-manager-approved,
   * bound to `contentDigest`, bound to `destinationProjectCode`, and authorized for `destinationScope`.
   */
  private isRenewedApprovalValid(
    projectCode: string,
    approvalId: string,
    contentDigest: string,
    destinationScope?: PublicationAudienceScope,
    destinationProjectCode?: string,
    allowedOriginProjectCodes?: readonly string[],
  ): boolean {
    const rec = this.renewedApprovals.get(approvalId)
    if (
      rec === undefined
      || rec.status !== 'active'
      || rec.approvedByMemberId === null
      || rec.approvedAt === null
      || rec.boundDigest !== contentDigest
    ) {
      return false
    }
    const projectAllowed = rec.projectCode === projectCode
      || (allowedOriginProjectCodes !== undefined && allowedOriginProjectCodes.includes(rec.projectCode))
    if (!projectAllowed) return false
    const effectiveDestProject = destinationProjectCode ?? projectCode
    const approvedDestProject = rec.destinationProjectCode ?? rec.projectCode
    if (approvedDestProject !== effectiveDestProject) return false
    if (!this.isLiveProjectManager(rec.approvedByMemberId, rec.projectCode)) return false
    if (destinationScope === undefined) return true
    const rank: Record<PublicationAudienceScope, number> = {
      narrow: 1,
      project_members: 2,
      organization_wide: 3,
    }
    return rank[destinationScope] <= rank[rec.destinationAudienceScope]
  }

  /**
   * Verify whether an explicit release approval ID is active, approved by a live designated
   * manager of `sourceProjectCode`, bound to exact `contentDigest`, exact `destinationProjectCode`,
   * and an audience ceiling `>= destinationScope`.
   */
  private isExplicitReleaseValid(
    sourceProjectCode: string,
    approvalId: string,
    contentDigest: string,
    destinationScope: PublicationAudienceScope,
    destinationProjectCode?: string,
  ): boolean {
    const rec = this.renewedApprovals.get(approvalId)
    if (
      rec === undefined
      || rec.status !== 'active'
      || rec.approvedByMemberId === null
      || rec.approvedAt === null
      || rec.projectCode !== sourceProjectCode
      || rec.boundDigest !== contentDigest
    ) {
      return false
    }
    const effectiveDestProject = destinationProjectCode ?? sourceProjectCode
    const approvedDestProject = rec.destinationProjectCode ?? rec.projectCode
    if (approvedDestProject !== effectiveDestProject) return false
    if (!this.isLiveProjectManager(rec.approvedByMemberId, rec.projectCode)) return false
    const rank: Record<PublicationAudienceScope, number> = {
      narrow: 1,
      project_members: 2,
      organization_wide: 3,
    }
    return rank[destinationScope] <= rank[rec.destinationAudienceScope]
  }

  /**
   * Read a persisted handoff package by ID (used by the HTTPS layer when resolving linked inbox items).
   *
   * @param handoffId - Handoff identifier.
   * @returns Stored handoff package, or undefined if not found.
   */
  getHandoffById(handoffId: string): HandoffExportPackage | undefined {
    return this.handoffs.get(handoffId)
  }

  /**
   * Read a persisted renewed disclosure review record by approval ID.
   *
   * @param approvalId - Renewed disclosure review approval identifier.
   * @returns Stored record, or undefined if not found.
   */
  getRenewedDisclosureApprovalById(approvalId: string): CloudProjectRenewedApprovalRecord | undefined {
    return this.renewedApprovals.get(approvalId)
  }

  /**
   * Submit a renewed disclosure or explicit audience release review request into the single
   * manager review inbox (`CloudProjectPublicationService`). The resulting `approvalId` stays
   * `pending_review` (never accepted for disclosure) until a designated project manager approves
   * it with challenge-bound Ed25519 `actionProof` confirmation.
   *
   * @param device - Authenticated enrolled member device authorized on `projectCode`.
   * @param input - Project code, exact 64-hex SHA-256 content digest, target audience scope, and optional context.
   * @returns Created pending review record and linked single-inbox `publicationId`.
   */
  async requestRenewedDisclosureReview(
    device: AuthenticatedOrgDevice,
    input: {
      readonly projectCode: string
      readonly destinationProjectCode?: string | undefined
      readonly boundDigest: string
      readonly destinationAudienceScope: PublicationAudienceScope
      readonly sourcePath?: string | undefined
      readonly reason?: string | undefined
    },
  ): Promise<{
    readonly approval: CloudProjectRenewedApprovalRecord
    readonly publicationId: string | null
  }> {
    const safeCode = assertValidProjectCode(input.projectCode)
    const safeDestCode = input.destinationProjectCode !== undefined
      ? assertValidProjectCode(input.destinationProjectCode)
      : safeCode
    if (!/^[0-9a-f]{64}$/.test(input.boundDigest)) {
      throw new CloudProjectWorkspaceError('INVALID_DIGEST', 400, 'boundDigest must be a 64-char hex SHA-256')
    }
    const safeSourcePath = input.sourcePath !== undefined && input.sourcePath.trim().length > 0
      ? normalizeSafeAssetRelPath(input.sourcePath)
      : null
    const safeReason = input.reason !== undefined && input.reason.trim().length > 0
      ? input.reason.trim().slice(0, 512)
      : null

    const prepared = await this.mutate(async () => {
      this.authorizeDevice(device, safeCode, 'asset_push')
      this.assertAuthorizedHandoffDestination(safeCode)
      if (safeDestCode !== safeCode) {
        this.assertAuthorizedHandoffDestination(safeDestCode)
      }
      const nowIso = this.nowIso()
      const approvalId = `rev-appr-${randomUUID().slice(0, 12)}`
      const record: CloudProjectRenewedApprovalRecord = {
        approvalId,
        tenantId: this.tenantId(),
        projectCode: safeCode,
        destinationProjectCode: safeDestCode,
        boundDigest: input.boundDigest,
        destinationAudienceScope: input.destinationAudienceScope,
        requestedByMemberId: device.memberId,
        requestedAt: nowIso,
        sourcePath: safeSourcePath,
        reason: safeReason,
        linkedPublicationId: null,
        approvedByMemberId: null,
        approvedAt: null,
        status: 'pending_review',
      }
      await this.renewedApprovals.put(approvalId, record)
      return record
    })

    let linkedPublicationId: string | null = null
    if (this.handoffReviewInbox?.registerDisclosureReview !== undefined) {
      try {
        linkedPublicationId = await this.handoffReviewInbox.registerDisclosureReview(device, {
          approvalId: prepared.approvalId,
          tenantId: prepared.tenantId,
          projectCode: prepared.projectCode,
          destinationProjectCode: prepared.destinationProjectCode ?? prepared.projectCode,
          boundDigest: prepared.boundDigest,
          destinationAudienceScope: prepared.destinationAudienceScope,
          sourcePath: prepared.sourcePath ?? null,
          reason: prepared.reason ?? null,
        })
      } catch (error) {
        await this.mutate(async () => {
          const cur = this.renewedApprovals.get(prepared.approvalId)
          if (cur && cur.status === 'pending_review') {
            await this.renewedApprovals.put(prepared.approvalId, { ...cur, status: 'cancelled' })
          }
        })
        throw error
      }
    }

    const finalRecord = await this.mutate(async () => {
      const current = this.renewedApprovals.get(prepared.approvalId) ?? prepared
      const updated: CloudProjectRenewedApprovalRecord = {
        ...current,
        linkedPublicationId,
      }
      await this.renewedApprovals.put(updated.approvalId, updated)
      return updated
    })
    return { approval: finalRecord, publicationId: linkedPublicationId }
  }

  /**
   * Cancel a pending renewed disclosure review request as the requester or a designated manager,
   * and suppress its linked single-inbox record.
   *
   * @param device - Authenticated enrolled device of the requester or designated project manager.
   * @param input - Approval identifier and optional reason.
   * @returns Cancelled renewed disclosure review record.
   */
  async cancelRenewedDisclosureReview(
    device: AuthenticatedOrgDevice,
    input: { readonly approvalId: string; readonly reason?: string | undefined },
  ): Promise<CloudProjectRenewedApprovalRecord> {
    const cancelled = await this.mutate(async () => {
      const existing = this.renewedApprovals.get(input.approvalId)
      if (!existing) {
        throw new CloudProjectWorkspaceError('DISCLOSURE_REVIEW_NOT_FOUND', 404, `Disclosure review '${input.approvalId}' was not found`)
      }
      this.authorizeDevice(device, existing.projectCode, 'cached_view')
      const isRequester = existing.requestedByMemberId === device.memberId
      if (!isRequester) {
        const mgr = this.deploymentStore.getAuthorizationResolver().authorizeProjectManager({
          caller: {
            kind: 'device',
            tenantId: device.tenantId,
            memberId: device.memberId,
            deviceId: device.deviceId,
            verifiedPerson: device.feishuPerson ?? null,
            isHostAdmin: device.role === 'admin',
          },
          projectCode: existing.projectCode,
        })
        if (!mgr.allowed) {
          throw new CloudProjectWorkspaceError('DISCLOSURE_CANCEL_DENIED', 403, 'Only the requester or designated project manager may cancel a disclosure review')
        }
      }
      if (existing.status !== 'pending_review') {
        throw new CloudProjectWorkspaceError('DISCLOSURE_INVALID_STATE', 409, `Cannot cancel disclosure review in state '${existing.status}'`)
      }
      const updated: CloudProjectRenewedApprovalRecord = {
        ...existing,
        status: 'cancelled',
        ...(input.reason?.trim() ? { reason: input.reason.trim().slice(0, 512) } : {}),
      }
      await this.renewedApprovals.put(updated.approvalId, updated)
      return updated
    })
    if (cancelled.linkedPublicationId && this.handoffReviewInbox !== undefined) {
      const syncInput = {
        outcome: 'cancelled' as const,
        actorMemberId: device.memberId,
        actorPersonKey: device.feishuPerson !== null ? personKey(device.feishuPerson) : `member:${device.memberId}`,
        reason: input.reason,
      }
      if (this.handoffReviewInbox.syncDisclosureReviewDecision !== undefined) {
        await this.handoffReviewInbox.syncDisclosureReviewDecision(cancelled.linkedPublicationId, syncInput)
      } else {
        await this.handoffReviewInbox.syncHandoffReviewDecision(cancelled.linkedPublicationId, syncInput)
      }
    }
    return cancelled
  }

  /**
   * List renewed disclosure review records visible to `device` on `projectCode`.
   * Enrolled members see their own requests and approved records requested by them;
   * designated project managers see all requests on the project.
   *
   * @param device - Authenticated enrolled member device.
   * @param projectCode - Project code filter.
   * @returns Visible renewed disclosure review records ordered newest-first.
   */
  listRenewedDisclosureApprovals(
    device: AuthenticatedOrgDevice,
    projectCode: string,
  ): readonly CloudProjectRenewedApprovalRecord[] {
    const safeCode = assertValidProjectCode(projectCode)
    this.authorizeDevice(device, safeCode, 'cached_view')
    const isManager = this.deploymentStore.getAuthorizationResolver().authorizeProjectManager({
      caller: {
        kind: 'device',
        tenantId: device.tenantId,
        memberId: device.memberId,
        deviceId: device.deviceId,
        verifiedPerson: device.feishuPerson ?? null,
        isHostAdmin: device.role === 'admin',
      },
      projectCode: safeCode,
    }).allowed
    return tableValues(this.renewedApprovals)
      .filter((rec) => {
        if (rec.projectCode !== safeCode) return false
        if (isManager) return true
        return rec.requestedByMemberId === device.memberId
      })
      .sort((a, b) => (b.approvedAt ?? b.requestedAt ?? '').localeCompare(a.approvedAt ?? a.requestedAt ?? ''))
  }

  /**
   * Commit a manager decision on a pending renewed disclosure review from the single inbox.
   */
  private commitRenewedDisclosureReviewDecision(
    managerDevice: AuthenticatedOrgDevice,
    input: {
      readonly approvalId: string
      readonly decision: 'approve' | 'reject'
      readonly expectedBoundDigest: string
      readonly reason?: string | undefined
    },
  ): Promise<{
    readonly approval: CloudProjectRenewedApprovalRecord
    readonly approvedAudienceMemberKeys: readonly string[]
  }> {
    return this.mutate(async () => {
      const existing = this.renewedApprovals.get(input.approvalId)
      if (!existing) {
        throw new CloudProjectWorkspaceError('DISCLOSURE_REVIEW_NOT_FOUND', 404, `Disclosure review '${input.approvalId}' was not found`)
      }
      const mgrCheck = this.deploymentStore.getAuthorizationResolver().authorizeProjectManager({
        caller: {
          kind: 'device',
          tenantId: managerDevice.tenantId,
          memberId: managerDevice.memberId,
          deviceId: managerDevice.deviceId,
          verifiedPerson: managerDevice.feishuPerson ?? null,
          isHostAdmin: managerDevice.role === 'admin',
        },
        projectCode: existing.projectCode,
      })
      if (!mgrCheck.allowed) {
        throw new CloudProjectWorkspaceError(mgrCheck.code, 403, mgrCheck.reason)
      }
      if (existing.status !== 'pending_review') {
        throw new CloudProjectWorkspaceError('DISCLOSURE_INVALID_STATE', 409, `Disclosure review '${existing.approvalId}' is '${existing.status}'`)
      }
      if (existing.boundDigest !== input.expectedBoundDigest) {
        throw new CloudProjectWorkspaceError('HANDOFF_BINDING_MISMATCH', 409, 'Disclosure review bound digest mismatch')
      }
      if (input.decision === 'reject') {
        const rejected: CloudProjectRenewedApprovalRecord = {
          ...existing,
          status: 'rejected',
          approvedByMemberId: null,
          approvedAt: null,
          ...(input.reason?.trim() ? { reason: input.reason.trim().slice(0, 512) } : {}),
        }
        await this.renewedApprovals.put(rejected.approvalId, rejected)
        return { approval: rejected, approvedAudienceMemberKeys: [] }
      }
      if (existing.requestedByMemberId) {
        this.assertRequesterStillActiveOnProject(existing.requestedByMemberId, existing.projectCode)
      }
      this.assertAuthorizedHandoffDestination(existing.projectCode)
      const targetProjectCode = existing.destinationProjectCode ?? existing.projectCode
      const audienceKeys = targetProjectCode !== existing.projectCode
        ? this.assertAuthorizedHandoffDestination(targetProjectCode)
        : this.assertAuthorizedHandoffDestination(existing.projectCode)
      const nowIso = this.nowIso()
      const approved: CloudProjectRenewedApprovalRecord = {
        ...existing,
        status: 'active',
        approvedByMemberId: managerDevice.memberId,
        approvedAt: nowIso,
        ...(input.reason?.trim() ? { reason: input.reason.trim().slice(0, 512) } : {}),
      }
      await this.renewedApprovals.put(approved.approvalId, approved)
      return { approval: approved, approvedAudienceMemberKeys: audienceKeys }
    })
  }

  /**
   * Register a manager-approved renewed publication review digest (used internally or in trusted
   * server-side tests; HTTP callers MUST confirm via the single inbox with Ed25519 `actionProof`).
   *
   * @param managerDevice - Authenticated device of a designated project manager (NOT undesignated host admin).
   * @param input - Source project code, optional destination project code, bound SHA-256 digest, and target scope.
   * @returns Persisted approval receipt.
   */
  recordRenewedPublicationReviewApproval(
    managerDevice: AuthenticatedOrgDevice,
    input: {
      readonly projectCode: string
      readonly destinationProjectCode?: string | undefined
      readonly boundDigest: string
      readonly destinationAudienceScope: PublicationAudienceScope
    },
  ): Promise<CloudProjectRenewedApprovalRecord> {
    const safeCode = assertValidProjectCode(input.projectCode)
    const safeDestCode = input.destinationProjectCode !== undefined
      ? assertValidProjectCode(input.destinationProjectCode)
      : safeCode
    return this.mutate(async () => {
      const mgrCheck = this.deploymentStore.getAuthorizationResolver().authorizeProjectManager({
        caller: {
          kind: 'device',
          tenantId: managerDevice.tenantId,
          memberId: managerDevice.memberId,
          deviceId: managerDevice.deviceId,
          verifiedPerson: managerDevice.feishuPerson ?? null,
          isHostAdmin: managerDevice.role === 'admin',
        },
        projectCode: safeCode,
      })
      if (!mgrCheck.allowed) {
        throw new CloudProjectWorkspaceError(mgrCheck.code, 403, mgrCheck.reason)
      }
      if (!/^[0-9a-f]{64}$/.test(input.boundDigest)) {
        throw new CloudProjectWorkspaceError('INVALID_DIGEST', 400, 'boundDigest must be a 64-char hex SHA-256')
      }
      const approvalId = `rev-appr-${randomUUID().slice(0, 12)}`
      const record: CloudProjectRenewedApprovalRecord = {
        approvalId,
        tenantId: this.tenantId(),
        projectCode: safeCode,
        destinationProjectCode: safeDestCode,
        boundDigest: input.boundDigest,
        destinationAudienceScope: input.destinationAudienceScope,
        requestedByMemberId: managerDevice.memberId,
        requestedAt: this.nowIso(),
        sourcePath: null,
        reason: null,
        linkedPublicationId: null,
        approvedByMemberId: managerDevice.memberId,
        approvedAt: this.nowIso(),
        status: 'active',
      }
      await this.renewedApprovals.put(approvalId, record)
      return record
    })
  }

  /**
   * Start a resumable chunked upload into a project's isolated vault. Enforces path safety,
   * explicit converter/asset extension allowlist, size limits, concurrent upload cap, and
   * the unified disclosure policy BEFORE accepting any uploaded bytes!
   *
   * @param device - Authenticated enrolled member device.
   * @param input - Target asset path, expected size/SHA-256, `expectedBaseDigest`, and disclosure metadata.
   * @returns Created upload session record.
   */
  beginAssetUpload(
    device: AuthenticatedOrgDevice,
    input: {
      readonly projectCode: string
      readonly relativePath: string
      readonly mediaType: string
      readonly expectedByteLength: number
      readonly expectedSha256: string
      readonly expectedBaseDigest: string | null
      readonly destinationAudienceScope?: PublicationAudienceScope | undefined
      readonly disclosure?: Record<string, unknown> | undefined
      readonly employeeCtx?: ProjectEmployeeExecutionContext | undefined
      readonly imCoentryCtx?: ImHumanCoentryContext | undefined
    },
  ): Promise<CloudProjectAssetUploadRecord> {
    const safeCode = assertValidProjectCode(input.projectCode)
    const safeRelPath = normalizeSafeAssetRelPath(input.relativePath)
    return this.mutate(async () => {
      this.authorizeDevice(
        device,
        safeCode,
        'asset_push',
        input.employeeCtx,
        input.employeeCtx !== undefined ? PROJECT_ASSET_PUSH_TOOL : undefined,
        input.imCoentryCtx,
      )
      if (input.imCoentryCtx?.audience === 'group') {
        if ((input.destinationAudienceScope ?? 'project_members') === 'organization_wide') {
          throw new CloudProjectWorkspaceError(
            'AUDIENCE_SCOPE_DENIED',
            403,
            'Bound group co-entry cannot push organization_wide assets',
          )
        }
        const existingForGroup = this.assets.get(assetRecordKey(safeCode, safeRelPath))
        if (existingForGroup?.status === 'active' && existingForGroup.sourceAudienceScope === 'narrow') {
          throw new CloudProjectWorkspaceError(
            'AUDIENCE_SCOPE_DENIED',
            403,
            `Bound group co-entry cannot overwrite narrow-audience asset '${safeRelPath}'`,
          )
        }
      }
      const ext = extname(safeRelPath).toLowerCase()
      if (!(SUPPORTED_PROJECT_ASSET_EXTENSIONS as readonly string[]).includes(ext)) {
        throw new CloudProjectWorkspaceError(
          'UNSUPPORTED_ASSET_TYPE',
          422,
          `Asset extension '${ext || '(none)'}' is outside the bounded allowlist (${SUPPORTED_PROJECT_ASSET_EXTENSIONS.join(', ')})`,
        )
      }
      if (
        !Number.isInteger(input.expectedByteLength)
        || input.expectedByteLength <= 0
        || input.expectedByteLength > this.limits.maxUploadBytes
      ) {
        throw new CloudProjectWorkspaceError(
          'UPLOAD_SIZE_EXCEEDED',
          413,
          `Upload size ${input.expectedByteLength} exceeds limit of ${this.limits.maxUploadBytes} bytes`,
        )
      }
      if (!/^[0-9a-f]{64}$/.test(input.expectedSha256)) {
        throw new CloudProjectWorkspaceError('INVALID_DIGEST', 400, 'expectedSha256 must be a 64-char hex SHA-256')
      }

      const activeUploads = tableValues(this.assetUploads).filter(
        u => u.projectCode === safeCode && u.status === 'uploading',
      )
      if (activeUploads.length >= this.limits.maxConcurrentUploadsPerProject) {
        throw new CloudProjectWorkspaceError(
          'CONCURRENT_UPLOAD_LIMIT',
          429,
          `Project '${safeCode}' reached max concurrent upload limit (${this.limits.maxConcurrentUploadsPerProject})`,
        )
      }

      const destinationAudienceScope: PublicationAudienceScope = input.destinationAudienceScope ?? 'project_members'
      const parsedDisclosure = disclosureMetadataSchema.parse({
        origin: 'local_authored',
        ...input.disclosure,
      })
      // Server-side authoritative source origins & audience ceiling across vault assets, private deliverables, & base asset.
      const authoritative = this.computeAuthoritativeSourceOrigins({
        destinationProjectCode: safeCode,
        destinationAudienceScope,
        contentDigest: input.expectedSha256,
        sourceDigests: [
          ...parsedDisclosure.sourceDigests,
          ...(input.expectedBaseDigest !== null ? [input.expectedBaseDigest] : []),
        ],
        sourcePaths: [safeRelPath],
        claimedScope: parsedDisclosure.sourceAudienceScope,
        claimedSourceOrigins: parsedDisclosure.sourceOrigins,
      })
      const disclosure = {
        ...parsedDisclosure,
        ...(authoritative.narrowestScope !== undefined ? { sourceAudienceScope: authoritative.narrowestScope } : {}),
        ...(authoritative.sourceOrigins.length > 0 ? { sourceOrigins: [...authoritative.sourceOrigins] } : {}),
      }
      const allowedOriginProjects = authoritative.sourceOrigins.map(o => o.projectCode)
      const disclosureDecision = evaluateDisclosurePolicy({
        route: 'project_asset_push',
        contentDigest: input.expectedSha256,
        destinationProjectCode: safeCode,
        destinationAudienceScope,
        metadata: disclosure,
        verifyRenewedReviewApproval: (approvalId, digest, scope, destProject) =>
          this.isRenewedApprovalValid(
            safeCode,
            approvalId,
            digest,
            scope ?? destinationAudienceScope,
            destProject ?? safeCode,
            allowedOriginProjects,
          ),
        verifyExplicitReleaseApproval: (approvalId, digest, scope, sourceProject, destProject) =>
          this.isExplicitReleaseValid(
            sourceProject ?? safeCode,
            approvalId,
            digest,
            scope,
            destProject ?? safeCode,
          ),
      })
      if (!disclosureDecision.allowed) {
        throw new CloudProjectWorkspaceError(disclosureDecision.code, 403, disclosureDecision.reason)
      }
      if (disclosure.origin === 'derived_mixed' || disclosure.origin === 'published_employee_output') {
        const derivedDecision = evaluateDisclosurePolicy({
          route: 'derived_content',
          contentDigest: input.expectedSha256,
          destinationProjectCode: safeCode,
          destinationAudienceScope,
          metadata: disclosure,
          verifyRenewedReviewApproval: (approvalId, digest, scope, destProject) =>
            this.isRenewedApprovalValid(
              safeCode,
              approvalId,
              digest,
              scope ?? destinationAudienceScope,
              destProject ?? safeCode,
              allowedOriginProjects,
            ),
          verifyExplicitReleaseApproval: (approvalId, digest, scope, sourceProject, destProject) =>
            this.isExplicitReleaseValid(
              sourceProject ?? safeCode,
              approvalId,
              digest,
              scope,
              destProject ?? safeCode,
            ),
        })
        if (!derivedDecision.allowed) {
          throw new CloudProjectWorkspaceError(derivedDecision.code, 403, derivedDecision.reason)
        }
      }

      const dirs = await this.ensureProjectDirectories(safeCode)
      const uploadId = `upl-${randomUUID()}`
      const stagingRelPath = `uploads/${uploadId}.part`
      const stagingAbsPath = await assertConfinedProjectPath(dirs.projectRoot, stagingRelPath)
      await writeFile(stagingAbsPath, Buffer.alloc(0), { mode: 0o600 })

      const nowIso = this.nowIso()
      const record: CloudProjectAssetUploadRecord = {
        uploadId,
        tenantId: this.tenantId(),
        projectCode: safeCode,
        relativePath: safeRelPath,
        mediaType: input.mediaType.trim() || 'application/octet-stream',
        expectedByteLength: input.expectedByteLength,
        expectedSha256: input.expectedSha256,
        expectedBaseDigest: input.expectedBaseDigest,
        receivedBytes: 0,
        destinationAudienceScope,
        disclosure,
        authorMemberId: device.memberId,
        authorDeviceId: device.deviceId,
        stagingRelPath,
        status: 'uploading',
        createdAt: nowIso,
        updatedAt: nowIso,
      }
      await this.assetUploads.put(uploadId, record)
      return record
    })
  }

  /**
   * Append or resume one bounded chunk for an in-progress upload. Supports resumable retries
   * after interruption and enforces live authorization on every chunk!
   *
   * @param device - Authenticated enrolled member device.
   * @param input - Upload ID, byte offset, base64 chunk bytes, and optional employee context.
   * @returns Updated upload progress record.
   */
  uploadAssetChunk(
    device: AuthenticatedOrgDevice,
    input: {
      readonly projectCode: string
      readonly uploadId: string
      readonly offset: number
      readonly dataBase64: string
      readonly employeeCtx?: ProjectEmployeeExecutionContext | undefined
      readonly imCoentryCtx?: ImHumanCoentryContext | undefined
    },
  ): Promise<CloudProjectAssetUploadRecord> {
    const safeCode = assertValidProjectCode(input.projectCode)
    return this.mutate(async () => {
      this.authorizeDevice(
        device,
        safeCode,
        'asset_push',
        input.employeeCtx,
        input.employeeCtx !== undefined ? PROJECT_ASSET_PUSH_TOOL : undefined,
        input.imCoentryCtx,
      )
      const upload = this.assetUploads.get(input.uploadId)
      if (!upload || upload.projectCode !== safeCode) {
        throw new CloudProjectWorkspaceError('UPLOAD_NOT_FOUND', 404, `Upload '${input.uploadId}' was not found`)
      }
      if (upload.status !== 'uploading') {
        throw new CloudProjectWorkspaceError('UPLOAD_CLOSED', 409, `Upload '${input.uploadId}' is already '${upload.status}'`)
      }
      if (upload.authorMemberId !== device.memberId || upload.authorDeviceId !== device.deviceId) {
        throw new CloudProjectWorkspaceError('UPLOAD_OWNER_MISMATCH', 403, 'Upload belongs to another enrolled device')
      }
      const chunkBytes = Buffer.from(input.dataBase64, 'base64')
      if (chunkBytes.length === 0 || chunkBytes.length > this.limits.maxChunkBytes) {
        throw new CloudProjectWorkspaceError(
          'INVALID_CHUNK_SIZE',
          413,
          `Chunk size ${chunkBytes.length} must be between 1 and ${this.limits.maxChunkBytes} bytes`,
        )
      }
      if (!Number.isInteger(input.offset) || input.offset < 0 || input.offset > upload.receivedBytes) {
        throw new CloudProjectWorkspaceError(
          'CHUNK_OFFSET_OUT_OF_ORDER',
          409,
          `Chunk offset ${input.offset} skips ahead of receivedBytes (${upload.receivedBytes}); resume at offset <= ${upload.receivedBytes}`,
          { receivedBytes: upload.receivedBytes },
        )
      }
      const endOffset = input.offset + chunkBytes.length
      if (endOffset > upload.expectedByteLength) {
        throw new CloudProjectWorkspaceError(
          'UPLOAD_SIZE_EXCEEDED',
          413,
          `Chunk end offset ${endOffset} exceeds expectedByteLength (${upload.expectedByteLength})`,
        )
      }

      const dirs = await this.ensureProjectDirectories(safeCode)
      const stagingAbsPath = await assertConfinedProjectPath(dirs.projectRoot, upload.stagingRelPath)
      const fh = await open(stagingAbsPath, 'r+')
      try {
        await fh.write(chunkBytes, 0, chunkBytes.length, input.offset)
        await fh.sync()
      } finally {
        await fh.close()
      }

      const updated: CloudProjectAssetUploadRecord = {
        ...upload,
        receivedBytes: Math.max(upload.receivedBytes, endOffset),
        updatedAt: this.nowIso(),
      }
      await this.assetUploads.put(upload.uploadId, updated)
      return updated
    })
  }

  /**
   * Atomically finalize a chunked asset upload via `expectedBaseDigest` compare-and-set.
   *
   * Reauthorizes the caller LIVE before committing: if membership, device, project access,
   * or `project_asset_push` capability was revoked after chunk upload, aborts and deletes
   * the staging file with ZERO visible change to the live asset vault!
   *
   * @param device - Authenticated enrolled member device.
   * @param input - Project code, upload ID, `expectedBaseDigest`, idempotency key, and optional employee context.
   * @returns Committed immutable asset record and idempotency flag.
   */
  commitAssetUpload(
    device: AuthenticatedOrgDevice,
    input: {
      readonly projectCode: string
      readonly uploadId: string
      readonly expectedBaseDigest: string | null
      readonly operationId: string
      readonly employeeCtx?: ProjectEmployeeExecutionContext | undefined
      readonly imCoentryCtx?: ImHumanCoentryContext | undefined
    },
  ): Promise<{
    readonly asset: CloudProjectAssetRecord
    readonly idempotentReplay: boolean
    readonly kbIndexed: boolean
  }> {
    const safeCode = assertValidProjectCode(input.projectCode)
    return this.mutate(async () => {
      const upload = this.assetUploads.get(input.uploadId)
      const abortAndCleanupStaging = async (): Promise<void> => {
        if (upload !== undefined && upload.projectCode === safeCode) {
          const dirs = await this.ensureProjectDirectories(safeCode)
          const stagingAbs = await assertConfinedProjectPath(dirs.projectRoot, upload.stagingRelPath).catch(() => null)
          if (stagingAbs !== null) {
            await unlink(stagingAbs).catch(() => undefined)
          }
          if (upload.status === 'uploading') {
            await this.assetUploads.put(upload.uploadId, {
              ...upload,
              status: 'aborted',
              updatedAt: this.nowIso(),
            })
          }
        }
      }

      // 1. LIVE REAUTHORIZATION at final commit (before any vault mutation)!
      try {
        this.authorizeDevice(
          device,
          safeCode,
          'asset_push',
          input.employeeCtx,
          input.employeeCtx !== undefined ? PROJECT_ASSET_PUSH_TOOL : undefined,
          input.imCoentryCtx,
        )
      } catch (error) {
        await abortAndCleanupStaging()
        throw error
      }

      // 2. Verify upload ownership before idempotent commit replay check (never acknowledge another caller's upload).
      if (!upload || upload.projectCode !== safeCode) {
        throw new CloudProjectWorkspaceError('UPLOAD_NOT_FOUND', 404, `Upload '${input.uploadId}' was not found`)
      }
      if (upload.authorMemberId !== device.memberId || upload.authorDeviceId !== device.deviceId) {
        throw new CloudProjectWorkspaceError('UPLOAD_OWNER_MISMATCH', 403, 'Upload belongs to another enrolled device')
      }

      const requestFingerprint = createHash('sha256').update(JSON.stringify({
        actorMemberId: device.memberId,
        projectCode: safeCode,
        relativePath: upload.relativePath,
        expectedSha256: upload.expectedSha256,
        expectedBaseDigest: input.expectedBaseDigest,
        destinationAudienceScope: upload.destinationAudienceScope,
      })).digest('hex')
      const opKey = `${safeCode}:${device.memberId}:${input.operationId}`
      const legacyOp = this.assetCommitOps.get(`${safeCode}:${input.operationId}`)
      const matchesLegacyActor = legacyOp !== undefined
        && (legacyOp.actorMemberId === undefined || legacyOp.actorMemberId === device.memberId)
      const priorOp = this.assetCommitOps.get(opKey) ?? (matchesLegacyActor ? legacyOp : undefined)
      if (priorOp !== undefined) {
        const samePayload = priorOp.relativePath === upload.relativePath
          && priorOp.committedDigest === upload.expectedSha256
          && (priorOp.expectedBaseDigest === undefined || priorOp.expectedBaseDigest === input.expectedBaseDigest)
          && (priorOp.requestFingerprint === undefined || priorOp.requestFingerprint === requestFingerprint)
        if (!samePayload) {
          await abortAndCleanupStaging()
          throw new CloudProjectWorkspaceError(
            'OPERATION_CONFLICT',
            409,
            `Asset commit operation '${input.operationId}' was already committed with a different path, digest, or base version`,
          )
        }
        if (upload.status === 'uploading') {
          await abortAndCleanupStaging()
        }
        const existingAsset = this.assets.get(assetRecordKey(safeCode, priorOp.relativePath))
        if (existingAsset !== undefined) {
          return {
            asset: existingAsset,
            idempotentReplay: true,
            kbIndexed: existingAsset.status === 'active' && existingAsset.kbRawRelPath !== null,
          }
        }
      }

      if (upload.status !== 'uploading') {
        throw new CloudProjectWorkspaceError('UPLOAD_CLOSED', 409, `Upload '${input.uploadId}' is '${upload.status}'`)
      }
      if (upload.expectedBaseDigest !== input.expectedBaseDigest) {
        throw new CloudProjectWorkspaceError(
          'BASE_DIGEST_MISMATCH',
          409,
          'Commit expectedBaseDigest does not match upload session expectedBaseDigest',
        )
      }
      if (upload.receivedBytes !== upload.expectedByteLength) {
        throw new CloudProjectWorkspaceError(
          'UPLOAD_INCOMPLETE',
          409,
          `Upload received ${upload.receivedBytes} of ${upload.expectedByteLength} bytes; resume remaining chunks before commit`,
          { receivedBytes: upload.receivedBytes, expectedByteLength: upload.expectedByteLength },
        )
      }

      // 3. Re-verify unified disclosure policy LIVE before commit!
      const liveAuthoritative = this.computeAuthoritativeSourceOrigins({
        destinationProjectCode: safeCode,
        destinationAudienceScope: upload.destinationAudienceScope,
        contentDigest: upload.expectedSha256,
        sourceDigests: [
          ...upload.disclosure.sourceDigests,
          ...(upload.expectedBaseDigest !== null ? [upload.expectedBaseDigest] : []),
        ],
        sourcePaths: [upload.relativePath],
        claimedScope: upload.disclosure.sourceAudienceScope,
        claimedSourceOrigins: upload.disclosure.sourceOrigins,
      })
      const liveDisclosure = {
        ...upload.disclosure,
        ...(liveAuthoritative.narrowestScope !== undefined ? { sourceAudienceScope: liveAuthoritative.narrowestScope } : {}),
        ...(liveAuthoritative.sourceOrigins.length > 0 ? { sourceOrigins: [...liveAuthoritative.sourceOrigins] } : {}),
      }
      const liveAllowedOriginProjects = liveAuthoritative.sourceOrigins.map(o => o.projectCode)
      const disclosureDecision = evaluateDisclosurePolicy({
        route: 'project_asset_push',
        contentDigest: upload.expectedSha256,
        destinationProjectCode: safeCode,
        destinationAudienceScope: upload.destinationAudienceScope,
        metadata: liveDisclosure,
        verifyRenewedReviewApproval: (approvalId, digest, scope, destProject) =>
          this.isRenewedApprovalValid(
            safeCode,
            approvalId,
            digest,
            scope ?? upload.destinationAudienceScope,
            destProject ?? safeCode,
            liveAllowedOriginProjects,
          ),
        verifyExplicitReleaseApproval: (approvalId, digest, scope, sourceProject, destProject) =>
          this.isExplicitReleaseValid(
            sourceProject ?? safeCode,
            approvalId,
            digest,
            scope,
            destProject ?? safeCode,
          ),
      })
      if (!disclosureDecision.allowed) {
        await abortAndCleanupStaging()
        throw new CloudProjectWorkspaceError(disclosureDecision.code, 403, disclosureDecision.reason)
      }
      if (liveDisclosure.origin === 'derived_mixed' || liveDisclosure.origin === 'published_employee_output') {
        const liveDerivedDecision = evaluateDisclosurePolicy({
          route: 'derived_content',
          contentDigest: upload.expectedSha256,
          destinationProjectCode: safeCode,
          destinationAudienceScope: upload.destinationAudienceScope,
          metadata: liveDisclosure,
          verifyRenewedReviewApproval: (approvalId, digest, scope, destProject) =>
            this.isRenewedApprovalValid(
              safeCode,
              approvalId,
              digest,
              scope ?? upload.destinationAudienceScope,
              destProject ?? safeCode,
              liveAllowedOriginProjects,
            ),
          verifyExplicitReleaseApproval: (approvalId, digest, scope, sourceProject, destProject) =>
            this.isExplicitReleaseValid(
              sourceProject ?? safeCode,
              approvalId,
              digest,
              scope,
              destProject ?? safeCode,
            ),
        })
        if (!liveDerivedDecision.allowed) {
          await abortAndCleanupStaging()
          throw new CloudProjectWorkspaceError(liveDerivedDecision.code, 403, liveDerivedDecision.reason)
        }
      }

      // 4. Verify staged bytes & exact SHA-256 digest!
      const dirs = await this.ensureProjectDirectories(safeCode)
      const stagingAbsPath = await assertConfinedProjectPath(dirs.projectRoot, upload.stagingRelPath)
      const stagedBytes = await readFile(stagingAbsPath)
      if (stagedBytes.length !== upload.expectedByteLength) {
        await abortAndCleanupStaging()
        throw new CloudProjectWorkspaceError('UPLOAD_INCOMPLETE', 409, 'Staged file length does not match expectedByteLength')
      }
      const actualSha256 = createHash('sha256').update(stagedBytes).digest('hex')
      if (actualSha256 !== upload.expectedSha256) {
        await abortAndCleanupStaging()
        throw new CloudProjectWorkspaceError(
          'ASSET_DIGEST_MISMATCH',
          422,
          `Uploaded bytes SHA-256 '${actualSha256}' does not match expectedSha256 '${upload.expectedSha256}'`,
        )
      }

      // 5. Atomic compare-and-set on `expectedBaseDigest`!
      const key = assetRecordKey(safeCode, upload.relativePath)
      const existing = this.assets.get(key)
      const liveBaseDigest = existing !== undefined && existing.status === 'active'
        ? existing.currentDigest
        : null
      if (liveBaseDigest !== input.expectedBaseDigest) {
        await abortAndCleanupStaging()
        throw new CloudProjectWorkspaceError(
          'ASSET_CONFLICT',
          409,
          `Concurrent push conflict on '${upload.relativePath}': expected base digest '${input.expectedBaseDigest ?? 'null'}', current is '${liveBaseDigest ?? 'null'}'`,
          { currentDigest: liveBaseDigest },
        )
      }
      if (existing === undefined) {
        const activeCount = tableValues(this.assets).filter(a => a.projectCode === safeCode && a.status === 'active').length
        if (activeCount >= this.limits.maxAssetsPerProject) {
          await abortAndCleanupStaging()
          throw new CloudProjectWorkspaceError('ASSET_LIMIT_EXCEEDED', 422, 'Project asset limit reached')
        }
      }

      // 6. Write immutable content-addressed blob and optionally ingest into per-project confined KB!
      const blobPath = await assertConfinedProjectPath(dirs.projectRoot, join('vault', 'blobs', actualSha256))
      if (!existsSync(blobPath)) {
        const tmpBlob = join(dirs.tmpDir, `blob-${actualSha256}-${randomUUID().slice(0, 8)}`)
        await writeFile(tmpBlob, stagedBytes, { mode: 0o600 })
        await writeFile(blobPath, stagedBytes, { mode: 0o600 })
        await unlink(tmpBlob).catch(() => undefined)
      }

      const previousKbRawRelPath = existing?.status === 'active' ? existing.kbRawRelPath : null
      let kbRawRelPath: string | null = null
      let kbRawDigest: string | null = null
      let kbIndexed = false
      const kbLibraryId = `project:${safeCode}`
      if (this.kbWorker.spec.mode !== 'unconfigured' && isSupportedProjectKbFile(upload.relativePath)) {
        const ingestSourcePath = join(dirs.tmpDir, upload.relativePath.replaceAll('/', '__'))
        await writeFile(ingestSourcePath, stagedBytes, { mode: 0o600 })
        try {
          const indexed = await this.kbWorker.ingestAndIndexFile({
            projectRoot: dirs.projectRoot,
            projectKbRoot: dirs.kbRoot,
            projectTmpDir: dirs.tmpDir,
            sourceFilePath: ingestSourcePath,
            originalRelativePath: upload.relativePath,
            libraryId: kbLibraryId,
          })
          kbRawRelPath = indexed.rawRelPath
          kbRawDigest = indexed.sourceDigest
          kbIndexed = true
        } finally {
          await unlink(ingestSourcePath).catch(() => undefined)
        }
      }
      if (
        previousKbRawRelPath !== null
        && previousKbRawRelPath !== kbRawRelPath
        && this.kbWorker.spec.mode !== 'unconfigured'
      ) {
        const preserveRawRelPaths = this.collectActiveKbRawPaths(safeCode, upload.relativePath)
        if (kbRawRelPath !== null) preserveRawRelPaths.add(kbRawRelPath)
        if (!preserveRawRelPaths.has(previousKbRawRelPath)) {
          await this.kbWorker.deleteSource({
            projectKbRoot: dirs.kbRoot,
            projectTmpDir: dirs.tmpDir,
            rawRelPath: previousKbRawRelPath,
            libraryId: kbLibraryId,
            preserveRawRelPaths,
          })
        }
      }

      const nowIso = this.nowIso()
      const versionNumber = (existing?.versions.length ?? 0) + 1
      const versionEntry: z.infer<typeof cloudProjectAssetVersionSchema> = {
        versionNumber,
        sha256: actualSha256,
        byteLength: stagedBytes.length,
        mediaType: upload.mediaType,
        uploadedByMemberId: device.memberId,
        uploadedByDeviceId: device.deviceId,
        disclosureOrigin: upload.disclosure.origin,
        uploadedAt: nowIso,
      }
      const committedAsset: CloudProjectAssetRecord = {
        assetKey: key,
        tenantId: this.tenantId(),
        projectCode: safeCode,
        relativePath: upload.relativePath,
        status: 'active',
        currentDigest: actualSha256,
        currentByteLength: stagedBytes.length,
        mediaType: upload.mediaType,
        kbRawRelPath,
        kbRawDigest,
        sourceAudienceScope: upload.destinationAudienceScope,
        versions: [...(existing?.versions ?? []), versionEntry],
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
        removedAt: null,
        removedByMemberId: null,
      }
      await this.assets.put(key, committedAsset)
      await this.assetUploads.put(upload.uploadId, {
        ...upload,
        status: 'committed',
        updatedAt: nowIso,
      })
      await this.assetCommitOps.put(opKey, {
        operationId: input.operationId,
        projectCode: safeCode,
        relativePath: upload.relativePath,
        committedDigest: actualSha256,
        versionNumber,
        actorMemberId: device.memberId,
        uploadId: upload.uploadId,
        expectedBaseDigest: input.expectedBaseDigest,
        requestFingerprint,
        committedAt: nowIso,
      })
      await unlink(stagingAbsPath).catch(() => undefined)
      await this.appendActivityLocked({
        projectCode: safeCode,
        kind: 'asset_published',
        visibility: 'shared',
        ownerMemberId: null,
        actorMemberId: device.memberId,
        summary: `Published asset '${upload.relativePath}' (v${versionNumber})`,
        targetRef: `asset:${upload.relativePath}@${actualSha256.slice(0, 12)}`,
        sourceChannel: input.imCoentryCtx?.channel ?? input.employeeCtx?.sourceChannel ?? 'desktop',
        ...(input.employeeCtx?.executionIdentity !== undefined
          ? { executionIdentityId: input.employeeCtx.executionIdentity.identityId }
          : {}),
      })
      return { asset: committedAsset, idempotentReplay: false, kbIndexed }
    })
  }

  /**
   * Mark an asset `source-removed` in the vault and purge/mark its derivatives in the project's
   * isolated KB vault so neither the removed source nor retained wiki prose can be queried or read.
   *
   * @param device - Authenticated enrolled member device.
   * @param input - Project code, relative asset path, and optional reason.
   * @returns Updated asset record with `status: 'source-removed'`.
   */
  removeAsset(
    device: AuthenticatedOrgDevice,
    input: {
      readonly projectCode: string
      readonly relativePath: string
      readonly reason?: string | undefined
    },
  ): Promise<CloudProjectAssetRecord> {
    const safeCode = assertValidProjectCode(input.projectCode)
    const safeRelPath = normalizeSafeAssetRelPath(input.relativePath)
    return this.mutate(async () => {
      this.authorizeDevice(device, safeCode, 'asset_push')
      const key = assetRecordKey(safeCode, safeRelPath)
      const existing = this.assets.get(key)
      if (!existing) {
        throw new CloudProjectWorkspaceError('ASSET_NOT_FOUND', 404, `Asset '${safeRelPath}' was not found`)
      }
      const nowIso = this.nowIso()
      const updated: CloudProjectAssetRecord = {
        ...existing,
        status: 'source-removed',
        updatedAt: nowIso,
        removedAt: nowIso,
        removedByMemberId: device.memberId,
      }
      await this.assets.put(key, updated)
      if (existing.kbRawRelPath !== null && this.kbWorker.spec.mode !== 'unconfigured') {
        const preserveRawRelPaths = this.collectActiveKbRawPaths(safeCode, safeRelPath)
        if (!preserveRawRelPaths.has(existing.kbRawRelPath)) {
          const dirs = await this.ensureProjectDirectories(safeCode)
          await this.kbWorker.deleteSource({
            projectKbRoot: dirs.kbRoot,
            projectTmpDir: dirs.tmpDir,
            rawRelPath: existing.kbRawRelPath,
            libraryId: `project:${safeCode}`,
            preserveRawRelPaths,
          })
        }
      }
      await this.appendActivityLocked({
        projectCode: safeCode,
        kind: 'asset_removed',
        visibility: 'shared',
        ownerMemberId: null,
        actorMemberId: device.memberId,
        summary: `Removed asset '${safeRelPath}'${input.reason ? `: ${input.reason}` : ''}`,
        targetRef: `asset:${safeRelPath}`,
      })
      return updated
    })
  }

  /**
   * Download one bounded chunk of an immutable vault asset version, enforcing live reauthorization
   * on EVERY chunk so mid-download revocation fails closed immediately!
   *
   * @param device - Authenticated enrolled member device.
   * @param input - Project code, asset path, optional version SHA-256, offset, chunk length, and employee context.
   * @returns Base64 chunk payload, verified full digest, total byte length, next offset, and EOF flag.
   */
  async downloadAssetChunk(
    device: AuthenticatedOrgDevice,
    input: {
      readonly projectCode: string
      readonly relativePath: string
      readonly versionDigest?: string | undefined
      readonly offset: number
      readonly length?: number | undefined
      readonly employeeCtx?: ProjectEmployeeExecutionContext | undefined
      readonly imCoentryCtx?: ImHumanCoentryContext | undefined
    },
  ): Promise<{
    readonly projectCode: string
    readonly relativePath: string
    readonly sha256: string
    readonly mediaType: string
    readonly sourceAudienceScope: PublicationAudienceScope
    readonly offset: number
    readonly totalBytes: number
    readonly dataBase64: string
    readonly nextOffset: number
    readonly eof: boolean
  }> {
    const safeCode = assertValidProjectCode(input.projectCode)
    const safeRelPath = normalizeSafeAssetRelPath(input.relativePath)
    // LIVE REAUTHORIZATION on every chunk!
    this.authorizeDevice(
      device,
      safeCode,
      'download',
      input.employeeCtx,
      input.employeeCtx !== undefined ? PROJECT_ASSET_PULL_TOOL : undefined,
      input.imCoentryCtx,
    )
    const asset = this.assets.get(assetRecordKey(safeCode, safeRelPath))
    if (!asset) {
      throw new CloudProjectWorkspaceError('ASSET_NOT_FOUND', 404, `Asset '${safeRelPath}' was not found`)
    }
    if (asset.status !== 'active') {
      throw new CloudProjectWorkspaceError('ASSET_REMOVED', 403, `Asset '${safeRelPath}' has been removed`)
    }
    if (input.imCoentryCtx?.audience === 'group' && asset.sourceAudienceScope === 'narrow') {
      throw new CloudProjectWorkspaceError(
        'AUDIENCE_SCOPE_DENIED',
        403,
        `Asset '${safeRelPath}' is restricted to narrow audience and cannot be read in a bound group`,
      )
    }
    const targetDigest = input.versionDigest ?? asset.currentDigest
    const version = asset.versions.find(v => v.sha256 === targetDigest)
    if (!version) {
      throw new CloudProjectWorkspaceError('ASSET_VERSION_NOT_FOUND', 404, `Version '${targetDigest}' was not found`)
    }
    if (input.employeeCtx !== undefined && !input.employeeCtx.pinnedAssetDigests.has(version.sha256)) {
      throw new CloudProjectWorkspaceError(
        'ASSET_OUTSIDE_PINNED_SNAPSHOT',
        403,
        `Asset '${safeRelPath}' (${version.sha256.slice(0, 12)}) is outside the employee's pinned snapshot`,
      )
    }
    const offset = Math.max(0, Math.floor(input.offset))
    const length = Math.min(Math.max(1, Math.floor(input.length ?? this.limits.maxChunkBytes)), this.limits.maxChunkBytes)
    const dirs = await this.ensureProjectDirectories(safeCode)
    const blobPath = await assertConfinedProjectPath(dirs.projectRoot, join('vault', 'blobs', version.sha256))
    const blobStat = await stat(blobPath)
    const totalBytes = blobStat.size
    if (offset > totalBytes) {
      throw new CloudProjectWorkspaceError('INVALID_OFFSET', 400, `Offset ${offset} exceeds totalBytes ${totalBytes}`)
    }
    const readLen = Math.min(length, totalBytes - offset)
    const buf = Buffer.alloc(readLen)
    if (readLen > 0) {
      const fh = await open(blobPath, 'r')
      try {
        await fh.read(buf, 0, readLen, offset)
      } finally {
        await fh.close()
      }
    }
    const nextOffset = offset + readLen
    return {
      projectCode: safeCode,
      relativePath: safeRelPath,
      sha256: version.sha256,
      mediaType: version.mediaType,
      sourceAudienceScope: asset.sourceAudienceScope,
      offset,
      totalBytes,
      dataBase64: buf.toString('base64'),
      nextOffset,
      eof: nextOffset >= totalBytes,
    }
  }

  private collectActiveKbRawPaths(projectCode: string, excludeRelativePath?: string): Set<string> {
    const active = new Set<string>()
    for (const asset of tableValues(this.assets)) {
      if (asset.projectCode !== projectCode) continue
      if (asset.status !== 'active' || asset.kbRawRelPath === null) continue
      if (excludeRelativePath !== undefined && asset.relativePath === excludeRelativePath) continue
      active.add(asset.kbRawRelPath)
    }
    return active
  }

  private buildKbVisibilitySets(
    projectCode: string,
    options?: { readonly excludeNarrow?: boolean | undefined },
  ): {
    readonly activeSourceDigestsByRawPath: Map<string, string>
    readonly expectedKbRawDigestsByRawPath: Map<string, string>
    readonly removedSourcePaths: Set<string>
  } {
    const activeSourceDigestsByRawPath = new Map<string, string>()
    const expectedKbRawDigestsByRawPath = new Map<string, string>()
    const removedSourcePaths = new Set<string>()
    const excludeNarrow = options?.excludeNarrow === true
    for (const asset of tableValues(this.assets)) {
      if (asset.projectCode !== projectCode) continue
      if (asset.kbRawRelPath === null) continue
      if (asset.status === 'active' && (!excludeNarrow || asset.sourceAudienceScope !== 'narrow')) {
        activeSourceDigestsByRawPath.set(asset.kbRawRelPath, asset.currentDigest)
        if (typeof asset.kbRawDigest === 'string' && asset.kbRawDigest.length > 0) {
          expectedKbRawDigestsByRawPath.set(asset.kbRawRelPath, asset.kbRawDigest)
        }
      } else {
        removedSourcePaths.add(asset.kbRawRelPath)
        removedSourcePaths.add(asset.relativePath)
      }
    }
    for (const activeRawPath of activeSourceDigestsByRawPath.keys()) {
      removedSourcePaths.delete(activeRawPath)
    }
    return { activeSourceDigestsByRawPath, expectedKbRawDigestsByRawPath, removedSourcePaths }
  }

  /**
   * Search a project's confined headless `octopus-kb` using explicit `layer: 'raw' | 'all'`.
   * Denies unverified wiki prose, `source-removed` derivatives, and (for employee execution)
   * any source outside `employeeCtx.pinnedAssetDigests`.
   *
   * @param device - Authenticated enrolled member device.
   * @param input - Project code, query text, explicit layer (`raw` or `all`), limit, and employee or IM co-entry context.
   * @returns Strictly visibility-filtered retrieval hits and denial counts.
   */
  async retrieveKb(
    device: AuthenticatedOrgDevice,
    input: {
      readonly projectCode: string
      readonly query: string
      readonly layer?: 'raw' | 'all' | undefined
      readonly limit?: number | undefined
      readonly employeeCtx?: ProjectEmployeeExecutionContext | undefined
      readonly imCoentryCtx?: ImHumanCoentryContext | undefined
    },
  ): Promise<AuthorizedProjectKbRetrieveResult> {
    const safeCode = assertValidProjectCode(input.projectCode)
    this.authorizeDevice(
      device,
      safeCode,
      input.employeeCtx !== undefined ? 'tool_execute' : 'cached_view',
      input.employeeCtx,
      input.employeeCtx !== undefined ? PROJECT_KB_RETRIEVE_TOOL : undefined,
      input.imCoentryCtx,
    )
    if (input.imCoentryCtx?.audience === 'group' && !input.imCoentryCtx.groupReadable) {
      throw new CloudProjectWorkspaceError(
        'GROUP_READ_DISABLED',
        403,
        'Shared project KB retrieval is not enabled on this bound group route',
      )
    }
    const dirs = await this.ensureProjectDirectories(safeCode)
    const { activeSourceDigestsByRawPath, expectedKbRawDigestsByRawPath, removedSourcePaths } = this.buildKbVisibilitySets(
      safeCode,
      { excludeNarrow: input.imCoentryCtx?.audience === 'group' },
    )
    return this.kbWorker.retrieve({
      projectKbRoot: dirs.kbRoot,
      projectTmpDir: dirs.tmpDir,
      query: input.query,
      layer: input.layer ?? 'raw',
      limit: input.limit,
      activeSourceDigestsByRawPath,
      expectedKbRawDigestsByRawPath,
      removedSourcePaths,
      pinnedAssetDigests: input.employeeCtx?.pinnedAssetDigests,
    })
  }

  /**
   * Read one verified source document or passage from a project's confined `octopus-kb`.
   *
   * @param device - Authenticated enrolled member device.
   * @param input - Project code, passage ID or raw path, maxChars, and optional employee or IM co-entry context.
   * @returns Authorized source-verified excerpt.
   */
  async readKbSource(
    device: AuthenticatedOrgDevice,
    input: {
      readonly projectCode: string
      readonly path?: string | undefined
      readonly passageId?: string | undefined
      readonly maxChars?: number | undefined
      readonly employeeCtx?: ProjectEmployeeExecutionContext | undefined
      readonly imCoentryCtx?: ImHumanCoentryContext | undefined
    },
  ): Promise<AuthorizedProjectKbReadResult> {
    const safeCode = assertValidProjectCode(input.projectCode)
    this.authorizeDevice(
      device,
      safeCode,
      input.employeeCtx !== undefined ? 'tool_execute' : 'cached_view',
      input.employeeCtx,
      input.employeeCtx !== undefined ? PROJECT_KB_READ_TOOL : undefined,
      input.imCoentryCtx,
    )
    if (input.imCoentryCtx?.audience === 'group' && !input.imCoentryCtx.groupReadable) {
      throw new CloudProjectWorkspaceError(
        'GROUP_READ_DISABLED',
        403,
        'Shared project KB reading is not enabled on this bound group route',
      )
    }
    const dirs = await this.ensureProjectDirectories(safeCode)
    const { activeSourceDigestsByRawPath, expectedKbRawDigestsByRawPath, removedSourcePaths } = this.buildKbVisibilitySets(
      safeCode,
      { excludeNarrow: input.imCoentryCtx?.audience === 'group' },
    )
    return this.kbWorker.readVerifiedSource({
      projectKbRoot: dirs.kbRoot,
      projectTmpDir: dirs.tmpDir,
      path: input.path,
      passageId: input.passageId,
      maxChars: input.maxChars,
      activeSourceDigestsByRawPath,
      expectedKbRawDigestsByRawPath,
      removedSourcePaths,
      pinnedAssetDigests: input.employeeCtx?.pinnedAssetDigests,
    })
  }

  /**
   * Verify that every deliverable & citation in a handoff package matches an exact, active
   * (non-removed) source asset identity (`relativePath` or `kbRawRelPath`) and version digest
   * inside the source project's vault — never conflating distinct paths with identical bytes.
   */
  private verifyHandoffSourcesLive(pkg: HandoffExportPackage): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
    const projectAssetsByPath = new Map<string, CloudProjectAssetRecord>()
    const projectAssetsByKbRawPath = new Map<string, CloudProjectAssetRecord>()
    for (const asset of tableValues(this.assets)) {
      if (asset.projectCode !== pkg.sourceProjectCode) continue
      projectAssetsByPath.set(asset.relativePath, asset)
      if (asset.kbRawRelPath !== null) {
        projectAssetsByKbRawPath.set(asset.kbRawRelPath, asset)
      }
    }
    const assetHasDigest = (asset: CloudProjectAssetRecord, digest: string): boolean => (
      asset.currentDigest === digest
      || asset.versions.some(v => v.sha256 === digest)
      || (typeof asset.kbRawDigest === 'string' && asset.kbRawDigest === digest)
    )
    for (const item of pkg.selectedDeliverables) {
      if (item.origin === 'project_vault') {
        const asset = projectAssetsByPath.get(item.relativePath)
        if (asset === undefined || asset.status !== 'active' || !assetHasDigest(asset, item.sha256)) {
          return { ok: false, reason: `Source asset '${item.relativePath}' (${item.sha256.slice(0, 12)}) is unavailable or removed` }
        }
      } else if (item.origin === 'continuation_artifact') {
        const asset = projectAssetsByPath.get(item.relativePath)
        if (asset !== undefined && asset.status !== 'active') {
          return { ok: false, reason: `Source asset '${item.relativePath}' has been removed` }
        }
      }
    }
    for (const cit of pkg.permittedCitations) {
      const matched = projectAssetsByPath.get(cit.sourcePath) ?? projectAssetsByKbRawPath.get(cit.sourcePath)
      if (matched === undefined || matched.status !== 'active' || !assetHasDigest(matched, cit.sourceDigest)) {
        return { ok: false, reason: `Cited source '${cit.sourcePath}' (${cit.sourceDigest.slice(0, 12)}) is no longer active` }
      }
    }
    return { ok: true }
  }

  /**
   * Build and persist an immutable digest-bound handoff redaction preview.
   * Strips credentials, private local paths, and personal-connector raw outputs; blocks
   * personal-connector deliverables and unapproved locally modified continuation artifacts!
   *
   * @param device - Authenticated enrolled member device.
   * @param input - Source/destination projects, audience, summary, deliverables, and citations.
   * @returns Persisted `preview` handoff export package bound to `exportDigest`.
   */
  previewHandoffExport(
    device: AuthenticatedOrgDevice,
    input: {
      readonly sourceProjectCode: string
      readonly destinationProjectCode: string
      readonly destinationAudienceScope: PublicationAudienceScope
      readonly rawSummary: string
      readonly selectedDeliverables: readonly HandoffDeliverableItem[]
      readonly permittedCitations: readonly HandoffCitationItem[]
      readonly rawPersonalConnectorSnippets?: readonly string[] | undefined
      readonly renewedReviewApprovalId?: string | undefined
      readonly explicitReleaseApprovalId?: string | undefined
      readonly explicitReleaseApprovalIds?: readonly string[] | undefined
    },
  ): Promise<HandoffExportPackage> {
    const srcCode = assertValidProjectCode(input.sourceProjectCode)
    const dstCode = assertValidProjectCode(input.destinationProjectCode)
    return this.mutate(async () => {
      this.authorizeDevice(device, srcCode, 'cached_view')
      this.assertAuthorizedHandoffDestination(dstCode)
      const parsedDeliverables = input.selectedDeliverables.map(item => handoffDeliverableItemSchema.parse(item))
      const parsedCitations = input.permittedCitations.map(item => handoffCitationItemSchema.parse(item))
      const authoritative = this.computeAuthoritativeSourceOrigins({
        destinationProjectCode: srcCode,
        destinationAudienceScope: input.destinationAudienceScope,
        sourceDigests: [
          ...parsedDeliverables.map(d => d.sha256),
          ...parsedCitations.map(c => c.sourceDigest),
        ],
        sourcePaths: [
          ...parsedDeliverables.map(d => d.relativePath),
          ...parsedCitations.map(c => c.sourcePath),
        ],
      })
      const allowedOriginProjects = authoritative.sourceOrigins.map(o => o.projectCode)
      const handoffId = `hnd-${randomUUID().slice(0, 12)}`
      const built = buildHandoffExportPreview({
        handoffId,
        tenantId: this.tenantId(),
        sourceProjectCode: srcCode,
        destinationProjectCode: dstCode,
        destinationAudienceScope: input.destinationAudienceScope,
        authorMemberId: device.memberId,
        authorDeviceId: device.deviceId,
        rawSummary: input.rawSummary,
        selectedDeliverables: parsedDeliverables,
        permittedCitations: parsedCitations,
        rawPersonalConnectorSnippets: input.rawPersonalConnectorSnippets,
        sourceAudienceScope: authoritative.narrowestScope,
        sourceOrigins: authoritative.sourceOrigins,
        explicitReleaseApprovalId: input.explicitReleaseApprovalId,
        explicitReleaseApprovalIds: input.explicitReleaseApprovalIds,
        nowIso: this.nowIso(),
        renewedReviewApprovalId: input.renewedReviewApprovalId,
        verifyRenewedReviewApproval: (approvalId, digest, scope, destProject) =>
          this.isRenewedApprovalValid(
            srcCode,
            approvalId,
            digest,
            scope ?? input.destinationAudienceScope,
            destProject ?? dstCode,
            allowedOriginProjects,
          )
          || this.isRenewedApprovalValid(
            srcCode,
            approvalId,
            digest,
            scope ?? input.destinationAudienceScope,
            srcCode,
            allowedOriginProjects,
          ),
        verifyExplicitReleaseApproval: (approvalId, digest, scope, sourceProject, destProject) =>
          this.isExplicitReleaseValid(
            sourceProject ?? srcCode,
            approvalId,
            digest,
            scope,
            destProject ?? dstCode,
          )
          || (
            (sourceProject ?? srcCode) === srcCode
            && this.isExplicitReleaseValid(srcCode, approvalId, digest, scope, srcCode)
          ),
      })
      if (!built.ok) {
        throw new CloudProjectWorkspaceError(built.code, 403, built.reason)
      }
      const liveSources = this.verifyHandoffSourcesLive(built.pkg)
      if (!liveSources.ok) {
        throw new CloudProjectWorkspaceError('SOURCE_UNAVAILABLE', 403, liveSources.reason)
      }
      await this.handoffs.put(handoffId, built.pkg)
      await this.appendHandoffAuditLocked({
        handoffId,
        tenantId: this.tenantId(),
        sourceProjectCode: srcCode,
        destinationProjectCode: dstCode,
        action: 'preview',
        actorMemberId: device.memberId,
        exportDigest: built.pkg.exportDigest,
        outcome: 'ok',
        reasonCode: null,
      })
      return built.pkg
    })
  }

  /**
   * Confirm and submit a previewed handoff export package into manager review, verifying
   * exact `exportDigest`, exact destination binding, live destination authorization, and
   * live source readability (rejecting any changed digest, unauthorized destination, or removed source).
   *
   * @param device - Authenticated enrolled member device of the handoff author.
   * @param input - Handoff ID, expected `exportDigest`, expected destination project & audience scope.
   * @returns Updated `pending_review` handoff export package.
   */
  async submitHandoffExport(
    device: AuthenticatedOrgDevice,
    input: {
      readonly handoffId: string
      readonly expectedExportDigest: string
      readonly expectedDestinationProjectCode: string
      readonly expectedDestinationAudienceScope: PublicationAudienceScope
      readonly linkedPublicationId?: string | undefined
    },
  ): Promise<HandoffExportPackage> {
    const validated = await this.mutate(async () => {
      const existing = this.handoffs.get(input.handoffId)
      if (!existing) {
        throw new CloudProjectWorkspaceError('HANDOFF_NOT_FOUND', 404, `Handoff '${input.handoffId}' was not found`)
      }
      this.authorizeDevice(device, existing.sourceProjectCode, 'asset_push')
      if (existing.authorMemberId !== device.memberId) {
        throw new CloudProjectWorkspaceError('HANDOFF_OWNER_MISMATCH', 403, 'Only the handoff author may submit it for review')
      }
      if (existing.status !== 'preview') {
        throw new CloudProjectWorkspaceError('HANDOFF_INVALID_STATE', 409, `Handoff '${existing.handoffId}' is '${existing.status}'`)
      }
      const recomputedDigest = computeHandoffExportDigest(existing)
      if (
        existing.exportDigest !== input.expectedExportDigest
        || recomputedDigest !== input.expectedExportDigest
        || existing.destinationProjectCode !== input.expectedDestinationProjectCode
        || existing.destinationAudienceScope !== input.expectedDestinationAudienceScope
      ) {
        await this.appendHandoffAuditLocked({
          handoffId: existing.handoffId,
          tenantId: existing.tenantId,
          sourceProjectCode: existing.sourceProjectCode,
          destinationProjectCode: existing.destinationProjectCode,
          action: 'submit',
          actorMemberId: device.memberId,
          exportDigest: existing.exportDigest,
          outcome: 'denied',
          reasonCode: 'HANDOFF_BINDING_MISMATCH',
        })
        throw new CloudProjectWorkspaceError(
          'HANDOFF_BINDING_MISMATCH',
          409,
          'Handoff export digest or destination changed since preview; regenerate preview before submitting',
        )
      }
      this.assertAuthorizedHandoffDestination(existing.destinationProjectCode)
      const liveSources = this.verifyHandoffSourcesLive(existing)
      if (!liveSources.ok) {
        throw new CloudProjectWorkspaceError('SOURCE_UNAVAILABLE', 403, liveSources.reason)
      }
      return existing
    })

    let linkedPublicationId = input.linkedPublicationId ?? validated.linkedPublicationId
    let registeredInInbox = false
    if (linkedPublicationId === null && this.handoffReviewInbox !== undefined) {
      linkedPublicationId = await this.handoffReviewInbox.registerHandoffReview(device, validated)
      registeredInInbox = true
    }

    try {
      return await this.mutate(async () => {
        const existing = this.handoffs.get(input.handoffId)
        if (!existing) {
          throw new CloudProjectWorkspaceError('HANDOFF_NOT_FOUND', 404, `Handoff '${input.handoffId}' was not found`)
        }
        this.authorizeDevice(device, existing.sourceProjectCode, 'asset_push')
        if (existing.authorMemberId !== device.memberId) {
          throw new CloudProjectWorkspaceError('HANDOFF_OWNER_MISMATCH', 403, 'Only the handoff author may submit it for review')
        }
        if (existing.status !== 'preview') {
          throw new CloudProjectWorkspaceError('HANDOFF_INVALID_STATE', 409, `Handoff '${existing.handoffId}' is '${existing.status}'`)
        }
        this.assertAuthorizedHandoffDestination(existing.destinationProjectCode)
        const liveSources = this.verifyHandoffSourcesLive(existing)
        if (!liveSources.ok) {
          throw new CloudProjectWorkspaceError('SOURCE_UNAVAILABLE', 403, liveSources.reason)
        }
        const nowIso = this.nowIso()
        const updated: HandoffExportPackage = {
          ...existing,
          status: 'pending_review',
          linkedPublicationId,
          updatedAt: nowIso,
        }
        await this.handoffs.put(existing.handoffId, updated)
        await this.appendHandoffAuditLocked({
          handoffId: existing.handoffId,
          tenantId: existing.tenantId,
          sourceProjectCode: existing.sourceProjectCode,
          destinationProjectCode: existing.destinationProjectCode,
          action: 'submit',
          actorMemberId: device.memberId,
          exportDigest: existing.exportDigest,
          outcome: 'ok',
          reasonCode: null,
        })
        await this.appendActivityLocked({
          projectCode: existing.sourceProjectCode,
          kind: 'handoff_submitted',
          visibility: 'shared',
          ownerMemberId: null,
          actorMemberId: device.memberId,
          summary: `Submitted handoff '${existing.handoffId}' to '${existing.destinationProjectCode}' for manager review`,
          targetRef: `handoff:${existing.handoffId}`,
        })
        return updated
      })
    } catch (error) {
      if (registeredInInbox && linkedPublicationId !== null && this.handoffReviewInbox !== undefined) {
        await this.handoffReviewInbox.syncHandoffReviewDecision(linkedPublicationId, {
          outcome: 'cancelled',
          actorMemberId: device.memberId,
          actorPersonKey: device.feishuPerson !== null ? personKey(device.feishuPerson) : `member:${device.memberId}`,
          reason: 'Submission aborted before commit',
        }).catch(() => undefined)
      }
      throw error
    }
  }

  /**
   * Verify live eligibility for a `handoff:*` or `disclosure:*` record when issuing a single-use
   * confirmation challenge in the single manager review inbox.
   */
  private verifyInboxReviewEligible(
    _managerDevice: AuthenticatedOrgDevice,
    input: {
      readonly record: CloudProjectPublicationRecord
      readonly action: 'approve' | 'reject'
    },
  ): Promise<void> {
    return this.mutate(() => {
      if (input.record.deliveryKey.startsWith('handoff:')) {
        const handoffId = input.record.deliveryKey.slice('handoff:'.length)
        const existing = this.handoffs.get(handoffId)
        if (!existing) {
          throw new CloudProjectWorkspaceError('HANDOFF_NOT_FOUND', 404, `Handoff '${handoffId}' was not found`)
        }
        if (existing.status !== 'pending_review') {
          throw new CloudProjectWorkspaceError('HANDOFF_INVALID_STATE', 409, `Handoff '${existing.handoffId}' is '${existing.status}'`)
        }
        if (
          existing.exportDigest !== input.record.bindingDigest
          || existing.sourceProjectCode !== input.record.projectCode
          || `project:${existing.destinationProjectCode}` !== input.record.destinationChatId
        ) {
          throw new CloudProjectWorkspaceError(
            'HANDOFF_BINDING_MISMATCH',
            409,
            'Inbox record binding does not match the submitted immutable handoff package',
          )
        }
        if (input.action === 'approve') {
          this.assertRequesterStillActiveOnProject(existing.authorMemberId, existing.sourceProjectCode)
          this.assertAuthorizedHandoffDestination(existing.destinationProjectCode)
          const liveSources = this.verifyHandoffSourcesLive(existing)
          if (!liveSources.ok) {
            throw new CloudProjectWorkspaceError('SOURCE_UNAVAILABLE', 403, liveSources.reason)
          }
        }
        return Promise.resolve()
      }
      if (input.record.deliveryKey.startsWith('disclosure:')) {
        const approvalId = input.record.deliveryKey.slice('disclosure:'.length)
        const existing = this.renewedApprovals.get(approvalId)
        if (!existing) {
          throw new CloudProjectWorkspaceError('DISCLOSURE_REVIEW_NOT_FOUND', 404, `Disclosure review '${approvalId}' was not found`)
        }
        if (existing.status !== 'pending_review') {
          throw new CloudProjectWorkspaceError('DISCLOSURE_INVALID_STATE', 409, `Disclosure review '${existing.approvalId}' is '${existing.status}'`)
        }
        const expectedDestChatId = (existing.destinationProjectCode && existing.destinationProjectCode !== existing.projectCode)
          ? `project:${existing.destinationProjectCode}:audience:${existing.destinationAudienceScope}`
          : `audience:${existing.destinationAudienceScope}`
        if (
          existing.boundDigest !== input.record.bindingDigest
          || existing.projectCode !== input.record.projectCode
          || expectedDestChatId !== input.record.destinationChatId
        ) {
          throw new CloudProjectWorkspaceError(
            'HANDOFF_BINDING_MISMATCH',
            409,
            'Inbox record binding does not match the pending renewed disclosure review',
          )
        }
        if (input.action === 'approve') {
          if (existing.requestedByMemberId) {
            this.assertRequesterStillActiveOnProject(existing.requestedByMemberId, existing.projectCode)
          }
          this.assertAuthorizedHandoffDestination(existing.projectCode)
          if (existing.destinationProjectCode && existing.destinationProjectCode !== existing.projectCode) {
            this.assertAuthorizedHandoffDestination(existing.destinationProjectCode)
          }
        }
        return Promise.resolve()
      }
      throw new CloudProjectWorkspaceError(
        'DESTINATION_NOT_BOUND',
        403,
        `Unsupported project workspace inbox record '${input.record.deliveryKey}'`,
      )
    })
  }

  /**
   * Atomically commit a challenge-verified manager decision from the single inbox into
   * `handoffs` or `renewed_approvals` without re-entering the inbox lock.
   */
  private async commitInboxReviewDecision(
    managerDevice: AuthenticatedOrgDevice,
    input: {
      readonly record: CloudProjectPublicationRecord
      readonly decision: 'approve' | 'reject'
      readonly reason?: string | undefined
    },
  ): Promise<{ readonly approvedAudienceMemberKeys: readonly string[] }> {
    if (input.record.deliveryKey.startsWith('handoff:')) {
      const handoffId = input.record.deliveryKey.slice('handoff:'.length)
      const existing = this.handoffs.get(handoffId)
      if (!existing) {
        throw new CloudProjectWorkspaceError('HANDOFF_NOT_FOUND', 404, `Handoff '${handoffId}' was not found`)
      }
      const committed = await this.decideHandoffExportInternal(managerDevice, {
        handoffId,
        decision: input.decision,
        expectedExportDigest: input.record.bindingDigest,
        expectedDestinationProjectCode: existing.destinationProjectCode,
        expectedDestinationAudienceScope: existing.destinationAudienceScope,
        reason: input.reason,
        skipInboxSync: true,
      })
      return { approvedAudienceMemberKeys: committed.approvedAudienceMemberKeys }
    }
    if (input.record.deliveryKey.startsWith('disclosure:')) {
      const approvalId = input.record.deliveryKey.slice('disclosure:'.length)
      const committed = await this.commitRenewedDisclosureReviewDecision(managerDevice, {
        approvalId,
        decision: input.decision,
        expectedBoundDigest: input.record.bindingDigest,
        reason: input.reason,
      })
      return { approvedAudienceMemberKeys: committed.approvedAudienceMemberKeys }
    }
    throw new CloudProjectWorkspaceError(
      'DESTINATION_NOT_BOUND',
      403,
      `Unsupported project workspace inbox record '${input.record.deliveryKey}'`,
    )
  }

  /**
   * Approve or reject a `pending_review` handoff export through the existing designated project
   * manager authorization path (strictly rejecting undesignated host admins!).
   * Re-verifies exact `exportDigest`, exact destination, live requester, live destination
   * authorization, and live source readability before approval!
   *
   * @param managerDevice - Authenticated device of a designated project manager.
   * @param input - Handoff ID, decision (`approve` or `reject`), bound digest & destination, and optional reason.
   * @returns Updated handoff package (and approval receipt when approved).
   */
  async decideHandoffExport(
    managerDevice: AuthenticatedOrgDevice,
    input: {
      readonly handoffId: string
      readonly decision: 'approve' | 'reject'
      readonly expectedExportDigest: string
      readonly expectedDestinationProjectCode: string
      readonly expectedDestinationAudienceScope: PublicationAudienceScope
      readonly reason?: string | undefined
    },
  ): Promise<{
    readonly handoff: HandoffExportPackage
    readonly renewedApprovalId: string | null
  }> {
    const result = await this.decideHandoffExportInternal(managerDevice, {
      ...input,
      skipInboxSync: false,
    })
    return {
      handoff: result.handoff,
      renewedApprovalId: result.renewedApprovalId,
    }
  }

  private async decideHandoffExportInternal(
    managerDevice: AuthenticatedOrgDevice,
    input: {
      readonly handoffId: string
      readonly decision: 'approve' | 'reject'
      readonly expectedExportDigest: string
      readonly expectedDestinationProjectCode: string
      readonly expectedDestinationAudienceScope: PublicationAudienceScope
      readonly reason?: string | undefined
      readonly skipInboxSync: boolean
    },
  ): Promise<{
    readonly handoff: HandoffExportPackage
    readonly renewedApprovalId: string | null
    readonly approvedAudienceMemberKeys: readonly string[]
  }> {
    const committed = await this.mutate(async () => {
      const existing = this.handoffs.get(input.handoffId)
      if (!existing) {
        throw new CloudProjectWorkspaceError('HANDOFF_NOT_FOUND', 404, `Handoff '${input.handoffId}' was not found`)
      }
      // Enforce designated project manager separation (undesignated host admin MUST fail closed!).
      const mgrCheck = this.deploymentStore.getAuthorizationResolver().authorizeProjectManager({
        caller: {
          kind: 'device',
          tenantId: managerDevice.tenantId,
          memberId: managerDevice.memberId,
          deviceId: managerDevice.deviceId,
          verifiedPerson: managerDevice.feishuPerson ?? null,
          isHostAdmin: managerDevice.role === 'admin',
        },
        projectCode: existing.sourceProjectCode,
      })
      if (!mgrCheck.allowed) {
        throw new CloudProjectWorkspaceError(mgrCheck.code, 403, mgrCheck.reason)
      }
      if (existing.status !== 'pending_review') {
        throw new CloudProjectWorkspaceError('HANDOFF_INVALID_STATE', 409, `Handoff '${existing.handoffId}' is '${existing.status}'`)
      }
      if (
        existing.exportDigest !== input.expectedExportDigest
        || existing.destinationProjectCode !== input.expectedDestinationProjectCode
        || existing.destinationAudienceScope !== input.expectedDestinationAudienceScope
      ) {
        await this.appendHandoffAuditLocked({
          handoffId: existing.handoffId,
          tenantId: existing.tenantId,
          sourceProjectCode: existing.sourceProjectCode,
          destinationProjectCode: existing.destinationProjectCode,
          action: input.decision === 'approve' ? 'approve' : 'reject',
          actorMemberId: managerDevice.memberId,
          exportDigest: existing.exportDigest,
          outcome: 'denied',
          reasonCode: 'HANDOFF_BINDING_MISMATCH',
        })
        throw new CloudProjectWorkspaceError(
          'HANDOFF_BINDING_MISMATCH',
          409,
          'Handoff approval digest or destination does not match the submitted immutable package',
        )
      }

      const nowIso = this.nowIso()
      if (input.decision === 'reject') {
        const rejected: HandoffExportPackage = {
          ...existing,
          status: 'rejected',
          updatedAt: nowIso,
        }
        await this.handoffs.put(existing.handoffId, rejected)
        await this.appendHandoffAuditLocked({
          handoffId: existing.handoffId,
          tenantId: existing.tenantId,
          sourceProjectCode: existing.sourceProjectCode,
          destinationProjectCode: existing.destinationProjectCode,
          action: 'reject',
          actorMemberId: managerDevice.memberId,
          exportDigest: existing.exportDigest,
          outcome: 'ok',
          reasonCode: input.reason?.slice(0, 128) ?? null,
        })
        await this.appendActivityLocked({
          projectCode: existing.sourceProjectCode,
          kind: 'handoff_rejected',
          visibility: 'shared',
          ownerMemberId: null,
          actorMemberId: managerDevice.memberId,
          summary: `Manager rejected handoff '${existing.handoffId}'`,
          targetRef: `handoff:${existing.handoffId}`,
        })
        return {
          handoff: rejected,
          renewedApprovalId: null,
          approvedAudienceMemberKeys: [] as readonly string[],
          outcome: 'rejected' as const,
        }
      }

      // Re-verify live requester, live destination authorization, and live source readability BEFORE approval & delivery!
      try {
        this.assertRequesterStillActiveOnProject(existing.authorMemberId, existing.sourceProjectCode)
      } catch (error) {
        await this.appendHandoffAuditLocked({
          handoffId: existing.handoffId,
          tenantId: existing.tenantId,
          sourceProjectCode: existing.sourceProjectCode,
          destinationProjectCode: existing.destinationProjectCode,
          action: 'approve',
          actorMemberId: managerDevice.memberId,
          exportDigest: existing.exportDigest,
          outcome: 'denied',
          reasonCode: 'REQUESTER_REVOKED',
        })
        throw error
      }
      let destinationMemberKeys: readonly string[]
      try {
        destinationMemberKeys = this.assertAuthorizedHandoffDestination(existing.destinationProjectCode)
      } catch (error) {
        await this.appendHandoffAuditLocked({
          handoffId: existing.handoffId,
          tenantId: existing.tenantId,
          sourceProjectCode: existing.sourceProjectCode,
          destinationProjectCode: existing.destinationProjectCode,
          action: 'approve',
          actorMemberId: managerDevice.memberId,
          exportDigest: existing.exportDigest,
          outcome: 'denied',
          reasonCode: 'DESTINATION_NOT_BOUND',
        })
        throw error
      }
      const liveSources = this.verifyHandoffSourcesLive(existing)
      if (!liveSources.ok) {
        await this.appendHandoffAuditLocked({
          handoffId: existing.handoffId,
          tenantId: existing.tenantId,
          sourceProjectCode: existing.sourceProjectCode,
          destinationProjectCode: existing.destinationProjectCode,
          action: 'approve',
          actorMemberId: managerDevice.memberId,
          exportDigest: existing.exportDigest,
          outcome: 'denied',
          reasonCode: 'SOURCE_UNAVAILABLE',
        })
        throw new CloudProjectWorkspaceError('SOURCE_UNAVAILABLE', 403, liveSources.reason)
      }

      const delivered: HandoffExportPackage = {
        ...existing,
        status: 'delivered',
        deliveredAt: nowIso,
        updatedAt: nowIso,
      }
      await this.handoffs.put(existing.handoffId, delivered)
      const renewedApprovalId = `hnd-appr-${existing.handoffId}`
      await this.renewedApprovals.put(renewedApprovalId, {
        approvalId: renewedApprovalId,
        tenantId: existing.tenantId,
        projectCode: existing.sourceProjectCode,
        destinationProjectCode: existing.destinationProjectCode,
        boundDigest: existing.exportDigest,
        destinationAudienceScope: existing.destinationAudienceScope,
        requestedByMemberId: existing.authorMemberId,
        requestedAt: existing.createdAt,
        sourcePath: existing.selectedDeliverables[0]?.relativePath ?? null,
        reason: input.reason?.trim() || null,
        linkedPublicationId: existing.linkedPublicationId,
        approvedByMemberId: managerDevice.memberId,
        approvedAt: nowIso,
        status: 'active',
      })
      await this.appendHandoffAuditLocked({
        handoffId: existing.handoffId,
        tenantId: existing.tenantId,
        sourceProjectCode: existing.sourceProjectCode,
        destinationProjectCode: existing.destinationProjectCode,
        action: 'deliver',
        actorMemberId: managerDevice.memberId,
        exportDigest: existing.exportDigest,
        outcome: 'ok',
        reasonCode: null,
      })
      await this.appendActivityLocked({
        projectCode: existing.destinationProjectCode,
        kind: 'handoff_approved',
        visibility: 'shared',
        ownerMemberId: null,
        actorMemberId: managerDevice.memberId,
        summary: `Approved and delivered handoff '${existing.handoffId}'`,
        targetRef: `handoff:${existing.handoffId}`,
      })
      return {
        handoff: delivered,
        renewedApprovalId,
        approvedAudienceMemberKeys: destinationMemberKeys,
        outcome: 'approved' as const,
      }
    })

    if (!input.skipInboxSync && committed.handoff.linkedPublicationId !== null && this.handoffReviewInbox !== undefined) {
      await this.handoffReviewInbox.syncHandoffReviewDecision(committed.handoff.linkedPublicationId, {
        outcome: committed.outcome,
        actorMemberId: managerDevice.memberId,
        actorPersonKey: managerDevice.feishuPerson !== null
          ? personKey(managerDevice.feishuPerson)
          : `member:${managerDevice.memberId}`,
        reason: input.reason,
      })
    }
    return {
      handoff: committed.handoff,
      renewedApprovalId: committed.renewedApprovalId,
      approvedAudienceMemberKeys: committed.approvedAudienceMemberKeys,
    }
  }

  /**
   * Cancel a `preview` or `pending_review` handoff export before delivery.
   *
   * @param device - Authenticated device of the author or a designated project manager.
   * @param input - Handoff ID and optional reason.
   * @returns Cancelled handoff package.
   */
  async cancelHandoffExport(
    device: AuthenticatedOrgDevice,
    input: { readonly handoffId: string; readonly reason?: string | undefined },
  ): Promise<HandoffExportPackage> {
    const cancelled = await this.mutate(async () => {
      const existing = this.handoffs.get(input.handoffId)
      if (!existing) {
        throw new CloudProjectWorkspaceError('HANDOFF_NOT_FOUND', 404, `Handoff '${input.handoffId}' was not found`)
      }
      this.authorizeDevice(device, existing.sourceProjectCode, 'cached_view')
      if (existing.authorMemberId !== device.memberId) {
        const mgr = this.deploymentStore.getAuthorizationResolver().authorizeProjectManager({
          caller: {
            kind: 'device',
            tenantId: device.tenantId,
            memberId: device.memberId,
            deviceId: device.deviceId,
            verifiedPerson: device.feishuPerson ?? null,
            isHostAdmin: device.role === 'admin',
          },
          projectCode: existing.sourceProjectCode,
        })
        if (!mgr.allowed) {
          throw new CloudProjectWorkspaceError('HANDOFF_CANCEL_DENIED', 403, 'Only the author or designated project manager may cancel a handoff')
        }
      }
      if (existing.status !== 'preview' && existing.status !== 'pending_review') {
        throw new CloudProjectWorkspaceError('HANDOFF_INVALID_STATE', 409, `Cannot cancel handoff in state '${existing.status}'`)
      }
      const nowIso = this.nowIso()
      const next: HandoffExportPackage = {
        ...existing,
        status: 'cancelled',
        cancelledAt: nowIso,
        cancelledByMemberId: device.memberId,
        updatedAt: nowIso,
      }
      await this.handoffs.put(existing.handoffId, next)
      await this.appendHandoffAuditLocked({
        handoffId: existing.handoffId,
        tenantId: existing.tenantId,
        sourceProjectCode: existing.sourceProjectCode,
        destinationProjectCode: existing.destinationProjectCode,
        action: 'cancel',
        actorMemberId: device.memberId,
        exportDigest: existing.exportDigest,
        outcome: 'ok',
        reasonCode: input.reason?.slice(0, 128) ?? null,
      })
      await this.appendActivityLocked({
        projectCode: existing.sourceProjectCode,
        kind: 'handoff_cancelled',
        visibility: 'shared',
        ownerMemberId: null,
        actorMemberId: device.memberId,
        summary: `Cancelled handoff '${existing.handoffId}'`,
        targetRef: `handoff:${existing.handoffId}`,
      })
      return next
    })
    if (cancelled.linkedPublicationId !== null && this.handoffReviewInbox !== undefined) {
      await this.handoffReviewInbox.syncHandoffReviewDecision(cancelled.linkedPublicationId, {
        outcome: 'cancelled',
        actorMemberId: device.memberId,
        actorPersonKey: device.feishuPerson !== null
          ? personKey(device.feishuPerson)
          : `member:${device.memberId}`,
        reason: input.reason,
      })
    }
    return cancelled
  }

  /**
   * Read an approved & delivered handoff export package, reauthorizing BOTH the recipient AND
   * live source readability on EVERY read!
   *
   * @param device - Authenticated enrolled recipient device.
   * @param handoffId - Handoff export identifier.
   * @returns Authorized immutable handoff package.
   */
  readHandoffExport(
    device: AuthenticatedOrgDevice,
    handoffId: string,
  ): Promise<HandoffExportPackage> {
    return this.mutate(async () => {
      const existing = this.handoffs.get(handoffId)
      if (!existing) {
        throw new CloudProjectWorkspaceError('HANDOFF_NOT_FOUND', 404, `Handoff '${handoffId}' was not found`)
      }
      if (existing.status !== 'delivered' && existing.status !== 'approved') {
        throw new CloudProjectWorkspaceError('HANDOFF_NOT_DELIVERED', 403, `Handoff '${handoffId}' is not approved for reading`)
      }
      // Reauthorize live recipient membership on destination project!
      try {
        this.authorizeDevice(device, existing.destinationProjectCode, 'cached_view')
      } catch (error) {
        await this.appendHandoffAuditLocked({
          handoffId: existing.handoffId,
          tenantId: existing.tenantId,
          sourceProjectCode: existing.sourceProjectCode,
          destinationProjectCode: existing.destinationProjectCode,
          action: 'read_denied',
          actorMemberId: device.memberId,
          exportDigest: existing.exportDigest,
          outcome: 'denied',
          reasonCode: error instanceof CloudProjectWorkspaceError ? error.code : 'RECIPIENT_DENIED',
        })
        throw error
      }
      // Reauthorize live source readability and disclosure policy on EVERY read!
      const liveSources = this.verifyHandoffSourcesLive(existing)
      if (!liveSources.ok) {
        await this.appendHandoffAuditLocked({
          handoffId: existing.handoffId,
          tenantId: existing.tenantId,
          sourceProjectCode: existing.sourceProjectCode,
          destinationProjectCode: existing.destinationProjectCode,
          action: 'read_denied',
          actorMemberId: device.memberId,
          exportDigest: existing.exportDigest,
          outcome: 'denied',
          reasonCode: 'SOURCE_UNAVAILABLE',
        })
        throw new CloudProjectWorkspaceError('SOURCE_UNAVAILABLE', 403, liveSources.reason)
      }
      const readAuthoritative = this.computeAuthoritativeSourceOrigins({
        destinationProjectCode: existing.sourceProjectCode,
        destinationAudienceScope: existing.destinationAudienceScope,
        sourceDigests: [
          ...existing.selectedDeliverables.map(d => d.sha256),
          ...existing.permittedCitations.map(c => c.sourceDigest),
        ],
        sourcePaths: [
          ...existing.selectedDeliverables.map(d => d.relativePath),
          ...existing.permittedCitations.map(c => c.sourcePath),
        ],
      })
      const readDisclosure = evaluateDisclosurePolicy({
        route: 'handoff_export',
        contentDigest: existing.exportDigest,
        destinationProjectCode: existing.destinationProjectCode,
        destinationAudienceScope: existing.destinationAudienceScope,
        metadata: {
          origin: existing.selectedDeliverables.some(d => d.origin === 'personal_connector' || d.containsPersonalConnectorOutput)
            ? 'personal_connector'
            : 'project_vault',
          containsPersonalConnectorOutput: existing.selectedDeliverables.some(d => d.containsPersonalConnectorOutput),
          locallyModifiedContinuation: false,
          ...(readAuthoritative.narrowestScope !== undefined ? { sourceAudienceScope: readAuthoritative.narrowestScope } : {}),
          ...(readAuthoritative.sourceOrigins.length > 0 ? { sourceOrigins: [...readAuthoritative.sourceOrigins] } : {}),
          explicitReleaseApprovalId: `hnd-appr-${existing.handoffId}`,
          sourceDigests: [
            ...existing.selectedDeliverables.map(d => d.sha256),
            ...existing.permittedCitations.map(c => c.sourceDigest),
          ],
        },
        verifyExplicitReleaseApproval: (approvalId, digest, scope, sourceProject, destProject) =>
          this.isExplicitReleaseValid(
            sourceProject ?? existing.sourceProjectCode,
            approvalId,
            digest,
            scope,
            destProject ?? existing.destinationProjectCode,
          ),
      })
      if (!readDisclosure.allowed) {
        await this.appendHandoffAuditLocked({
          handoffId: existing.handoffId,
          tenantId: existing.tenantId,
          sourceProjectCode: existing.sourceProjectCode,
          destinationProjectCode: existing.destinationProjectCode,
          action: 'read_denied',
          actorMemberId: device.memberId,
          exportDigest: existing.exportDigest,
          outcome: 'denied',
          reasonCode: readDisclosure.code,
        })
        throw new CloudProjectWorkspaceError(readDisclosure.code, 403, readDisclosure.reason)
      }
      await this.appendHandoffAuditLocked({
        handoffId: existing.handoffId,
        tenantId: existing.tenantId,
        sourceProjectCode: existing.sourceProjectCode,
        destinationProjectCode: existing.destinationProjectCode,
        action: 'read_allowed',
        actorMemberId: device.memberId,
        exportDigest: existing.exportDigest,
        outcome: 'ok',
        reasonCode: null,
      })
      return existing
    })
  }

  /**
   * List handoffs visible to `device` for a given project (either as author, designated manager,
   * or authorized destination member for delivered packages).
   *
   * @param device - Authenticated enrolled member device.
   * @param projectCode - Project code filter.
   * @returns Visible handoff packages ordered newest-first.
   */
  listHandoffs(device: AuthenticatedOrgDevice, projectCode: string): readonly HandoffExportPackage[] {
    const safeCode = assertValidProjectCode(projectCode)
    this.authorizeDevice(device, safeCode, 'cached_view')
    const isManager = this.deploymentStore.getAuthorizationResolver().authorizeProjectManager({
      caller: {
        kind: 'device',
        tenantId: device.tenantId,
        memberId: device.memberId,
        deviceId: device.deviceId,
        verifiedPerson: device.feishuPerson ?? null,
        isHostAdmin: device.role === 'admin',
      },
      projectCode: safeCode,
    }).allowed
    return tableValues(this.handoffs)
      .filter((row) => {
        if (row.sourceProjectCode === safeCode) {
          return row.authorMemberId === device.memberId || isManager
        }
        if (row.destinationProjectCode === safeCode) {
          return row.status === 'delivered' || row.status === 'approved'
        }
        return false
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  /**
   * List redacted handoff audit log entries for a project.
   *
   * @param device - Authenticated enrolled member device.
   * @param projectCode - Project code.
   * @returns Redacted audit entries (zero secrets or raw personal data).
   */
  listHandoffAudit(device: AuthenticatedOrgDevice, projectCode: string): readonly HandoffAuditEntry[] {
    const safeCode = assertValidProjectCode(projectCode)
    this.authorizeDevice(device, safeCode, 'cached_view')
    return tableValues(this.handoffAudit)
      .filter(row => row.sourceProjectCode === safeCode || row.destinationProjectCode === safeCode)
      .sort((a, b) => a.seq - b.seq)
  }

  /**
   * Clean up any stale in-progress upload staging file (for tests or administrative maintenance).
   *
   * @param device - Authenticated enrolled member device.
   * @param projectCode - Project code.
   * @param uploadId - Upload session ID.
   */
  async abortAssetUpload(device: AuthenticatedOrgDevice, projectCode: string, uploadId: string): Promise<void> {
    const safeCode = assertValidProjectCode(projectCode)
    await this.mutate(async () => {
      this.authorizeDevice(device, safeCode, 'asset_push')
      const upload = this.assetUploads.get(uploadId)
      if (!upload || upload.projectCode !== safeCode) return
      const dirs = await this.ensureProjectDirectories(safeCode)
      const abs = await assertConfinedProjectPath(dirs.projectRoot, upload.stagingRelPath).catch(() => null)
      if (abs !== null) await rm(abs, { force: true }).catch(() => undefined)
      await this.assetUploads.put(uploadId, { ...upload, status: 'aborted', updatedAt: this.nowIso() })
    })
  }

  /**
   * Discover every joined cloud project authorized for `device` without exposing SSH endpoints
   * or host administrator controls.
   *
   * @param device - Authenticated enrolled member device.
   * @returns Joined cloud project summaries sorted by projectCode.
   */
  listJoinedProjects(device: AuthenticatedOrgDevice): readonly JoinedCloudProjectSummary[] {
    const resolver = this.deploymentStore.getAuthorizationResolver()
    const member = this.deploymentStore.getOrgMember(device.memberId)
    if (!member || member.status !== 'active' || member.tenantId !== device.tenantId) {
      throw new CloudProjectWorkspaceError('MEMBER_REMOVED', 403, `Member '${device.memberId}' is not active`)
    }
    const readiness = this.getStandingTeamReadiness()
    const caller: CloudAuthorizationCaller = {
      kind: 'device',
      tenantId: device.tenantId,
      memberId: device.memberId,
      deviceId: device.deviceId,
      verifiedPerson: device.feishuPerson ?? null,
      isHostAdmin: device.role === 'admin',
    }
    const summaries: JoinedCloudProjectSummary[] = []
    for (const rawProjectCode of [...member.authorizedProjects].sort()) {
      if (!PROJECT_CODE_RE.test(rawProjectCode)) continue
      const access = resolver.authorizeAccess({
        point: 'cached_view',
        caller,
        projectCode: rawProjectCode,
        requireProjectMembership: true,
      })
      if (!access.allowed) continue
      const managerCheck = resolver.authorizeProjectManager({
        caller,
        projectCode: rawProjectCode,
      })
      const plan = this.planStates.get(rawProjectCode)
      const assetCount = tableValues(this.assets).filter(
        a => a.projectCode === rawProjectCode && a.status === 'active',
      ).length
      const pendingHandoffCount = managerCheck.allowed
        ? tableValues(this.handoffs).filter(
          h => h.sourceProjectCode === rawProjectCode && h.status === 'pending_review',
        ).length
        : 0
      const targets = this.deploymentStore.listAuthorizedProjectTargets(device, rawProjectCode)
      const activeManagers = new Set(
        this.deploymentStore.listProjectManagers(rawProjectCode)
          .filter(m => m.status === 'active')
          .map(m => m.memberId),
      )
      const authorizedMembers: AuthorizedProjectMemberSummary[] = this.deploymentStore.listActiveOrgMembers()
        .filter(m => m.authorizedProjects.includes(rawProjectCode))
        .map(m => ({
          memberId: m.memberId,
          displayName: m.displayName,
          isDesignatedManager: activeManagers.has(m.memberId),
        }))
        .sort((a, b) => a.displayName.localeCompare(b.displayName) || a.memberId.localeCompare(b.memberId))
      summaries.push({
        tenantId: member.tenantId,
        organizationName: member.organizationName,
        projectCode: rawProjectCode,
        isDesignatedManager: managerCheck.allowed,
        planRevision: plan?.revision ?? 0,
        planItemCount: plan?.items.length ?? 0,
        assetCount,
        pendingHandoffCount,
        standingTeamsQualified: readiness.qualified,
        supportedStandingTeams: readiness.qualified ? [...readiness.supportedTemplates] : [],
        targets,
        authorizedMembers,
      })
    }
    return summaries
  }

  private computeAssignmentPayloadDigest(input: {
    readonly projectCode: string
    readonly planItemId: string | null
    readonly planCardSnapshot: {
      readonly itemId: string
      readonly title: string
      readonly description: string
    } | null
    readonly targetKind: 'employee' | 'standing_team'
    readonly targetId: string
    readonly standingTeamTemplate: ApprovedStandingTeamTemplate | null
    readonly prompt: string
    readonly pinnedAssetDigests: readonly string[]
  }): string {
    return createHash('sha256').update(JSON.stringify({
      projectCode: input.projectCode,
      planItemId: input.planItemId,
      planCardSnapshot: input.planCardSnapshot,
      targetKind: input.targetKind,
      targetId: input.targetId,
      standingTeamTemplate: input.standingTeamTemplate,
      prompt: input.prompt,
      pinnedAssetDigests: [...input.pinnedAssetDigests].sort(),
    })).digest('hex')
  }

  private findDisabledPrivateProjectCapabilityForRevision(
    projectCode: string,
    targetId: string,
    revisionId: string,
  ): string | null {
    const rev = this.deploymentStore.getRevision(revisionId)
    if (!rev?.manifest) return null
    const disabled = this.deploymentStore.listDisabledProjectCapabilities(targetId, projectCode)
    if (disabled.length === 0) return null
    const revApprovedSeq = rev.approvedAtSeq ?? 0
    for (const seat of rev.manifest.seats) {
      const grants = seat.projectGrants?.private
      if (!grants) continue
      const restore = seat.projectGrants?.restore?.private
      const candidates: readonly {
        readonly tool: OptionalProjectTool
        readonly enabled: boolean
        readonly restored: boolean
      }[] = [
        { tool: PROJECT_PLAN_QUERY_TOOL, enabled: grants.planQuery, restored: restore?.planQuery === true },
        { tool: PROJECT_PLAN_MUTATE_TOOL, enabled: grants.planMutate, restored: restore?.planMutate === true },
        { tool: PROJECT_KB_RETRIEVE_TOOL, enabled: grants.kbRetrieve, restored: restore?.kbRetrieve === true },
        { tool: PROJECT_KB_READ_TOOL, enabled: grants.kbRead, restored: restore?.kbRead === true },
        { tool: PROJECT_ASSET_PULL_TOOL, enabled: grants.assetPull, restored: restore?.assetPull === true },
        { tool: PROJECT_ASSET_PUSH_TOOL, enabled: grants.assetPush, restored: restore?.assetPush === true },
      ]
      for (const cand of candidates) {
        if (!cand.enabled) continue
        const disableRec = disabled.find(rec => rec.capability === cand.tool && rec.audience === 'private')
        if (!disableRec) continue
        if (disableRec.disabledAtSeq > revApprovedSeq || !cand.restored) {
          return cand.tool
        }
      }
    }
    return null
  }

  private async linkAssignmentToPlanItemLocked(
    projectCode: string,
    planItemId: string,
    assignment: CloudProjectAssignmentRecord,
  ): Promise<void> {
    const plan = this.planStates.get(projectCode)
    if (!plan) return
    const idx = plan.items.findIndex(item => item.itemId === planItemId)
    if (idx < 0) return
    const existing = plan.items[idx]
    if (!existing) return
    const nextItems = [...plan.items]
    nextItems[idx] = {
      ...existing,
      assigneeKind: assignment.targetKind === 'standing_team' ? 'standing_team' : 'cloud_employee',
      assigneeId: assignment.targetId,
      assigneeLabel: assignment.targetName,
      privateTaskOwnerMemberId: assignment.ownerMemberId,
      privateTaskId: assignment.taskId,
      privateTaskTitle: assignment.prompt.slice(0, 120),
      updatedAt: this.nowIso(),
      updatedByMemberId: assignment.ownerMemberId,
    }
    await this.planStates.put(projectCode, {
      ...plan,
      revision: plan.revision + 1,
      items: nextItems,
      updatedAt: this.nowIso(),
    })
  }

  /**
   * Admit one private single-employee or qualified standing-team project task idempotently,
   * bound to `(projectCode, assignmentId)` and content digest, strictly separate from IM
   * delivery keys and tool-free shared chat. Returns the durable authorized receipt
   * (`running`/`admitted` for fresh work or matching in-flight retries, or the terminal record
   * for settled replays) immediately without blocking on model execution; callers observe
   * progress and terminal results via {@link getProjectAssignment} or {@link listProjectAssignments}.
   *
   * @param device - Authenticated enrolled member device (server derives owner from this identity).
   * @param input - Assignment parameters, target identity, prompt, and optional pinned asset digests.
   * @param hooks - Optional crash-injection hook between durable pending intent and admission commit.
   * @returns Durable assignment receipt (`running`, `admitted`, or terminal replay) and replay flag.
   */
  async submitProjectAssignment(
    device: AuthenticatedOrgDevice,
    input: {
      readonly projectCode: string
      readonly assignmentId: string
      readonly planItemId?: string | null | undefined
      readonly targetKind: 'employee' | 'standing_team'
      readonly targetId: string
      readonly standingTeamTemplate?: ApprovedStandingTeamTemplate | null | undefined
      readonly prompt: string
      readonly pinnedAssetDigests?: readonly string[] | undefined
      readonly requesterMemberId?: string | undefined
      readonly ownerMemberId?: string | undefined
    },
    hooks?: { readonly onAfterPendingBeforeAdmit?: (() => Promise<void> | void) | undefined },
  ): Promise<{
    readonly assignment: CloudProjectAssignmentRecord
    readonly idempotentReplay: boolean
  }> {
    if (input.requesterMemberId !== undefined || input.ownerMemberId !== undefined) {
      throw new CloudProjectWorkspaceError(
        'FORGED_OWNERSHIP_REJECTED',
        403,
        'Caller-supplied task ownership fields are rejected; ownership is derived strictly by the server',
      )
    }
    const safeCode = assertValidProjectCode(input.projectCode)
    const assignmentId = input.assignmentId.trim()
    if (assignmentId.length === 0 || assignmentId.length > 128) {
      throw new CloudProjectWorkspaceError('INVALID_ASSIGNMENT_ID', 400, 'assignmentId must be 1..128 characters')
    }
    const prompt = input.prompt.trim()
    if (prompt.length === 0 || prompt.length > 32_000) {
      throw new CloudProjectWorkspaceError('INVALID_ASSIGNMENT_PROMPT', 400, 'Assignment prompt must be 1..32000 characters')
    }
    const planItemId = input.planItemId?.trim() ? input.planItemId.trim() : null
    const requestedDigests = [...new Set(input.pinnedAssetDigests ?? [])].sort()

    // Phase 1: Validate live authorization, check idempotent/conflicting assignment, and write durable pending_admission.
    const phase1 = await this.mutate(async () => {
      const caller: CloudAuthorizationCaller = {
        kind: 'device',
        tenantId: device.tenantId,
        memberId: device.memberId,
        deviceId: device.deviceId,
        verifiedPerson: device.feishuPerson ?? null,
        isHostAdmin: device.role === 'admin',
      }
      const resolver = this.deploymentStore.getAuthorizationResolver()
      const baseDecision = resolver.authorizeAccess({
        point: 'admission',
        caller,
        projectCode: safeCode,
        requireProjectMembership: true,
      })
      if (!baseDecision.allowed) {
        throw new CloudProjectWorkspaceError(baseDecision.code, 403, baseDecision.reason)
      }

      const key = `${safeCode}:${assignmentId}`
      const existing = this.assignments.get(key)
      const normalizedTemplate: ApprovedStandingTeamTemplate | null = input.targetKind === 'standing_team'
        ? (input.standingTeamTemplate ?? (
          input.targetId === 'document' || input.targetId === 'case' || input.targetId === 'comms'
            ? input.targetId
            : null
        ))
        : null
      const linkedPlanItem = planItemId !== null
        ? this.planStates.get(safeCode)?.items.find(item => item.itemId === planItemId)
        : undefined
      if (
        linkedPlanItem !== undefined
        && linkedPlanItem.privateTaskOwnerMemberId !== null
        && linkedPlanItem.privateTaskOwnerMemberId !== device.memberId
      ) {
        throw new CloudProjectWorkspaceError(
          'PRIVATE_TASK_OWNER_MISMATCH',
          403,
          `Plan card '${planItemId}' is linked to another member's private task`,
        )
      }
      const planCardSnapshot = linkedPlanItem !== undefined
        ? {
          itemId: linkedPlanItem.itemId,
          title: linkedPlanItem.title,
          description: linkedPlanItem.description,
        }
        : null
      const payloadDigest = this.computeAssignmentPayloadDigest({
        projectCode: safeCode,
        planItemId,
        planCardSnapshot,
        targetKind: input.targetKind,
        targetId: input.targetId,
        standingTeamTemplate: normalizedTemplate,
        prompt,
        pinnedAssetDigests: requestedDigests,
      })

      if (existing !== undefined) {
        if (existing.ownerMemberId !== device.memberId) {
          throw new CloudProjectWorkspaceError(
            'PRIVATE_TASK_OWNER_MISMATCH',
            403,
            `Assignment '${assignmentId}' belongs to another member`,
          )
        }
        const suppressIfActiveLocked = async (code: string, reason: string): Promise<void> => {
          if (existing.status === 'pending_admission' || existing.status === 'admitted' || existing.status === 'running') {
            const activeCtrl = this.runningAssignmentControllers.get(existing.taskId)
            activeCtrl?.controller.abort(new CloudProjectWorkspaceError(code, 403, reason))
            this.assignmentCanceller?.(existing)
            await this.assignments.put(key, {
              ...existing,
              status: 'suppressed',
              resultSummary: null,
              errorCode: code,
              errorMessage: reason.slice(0, 1024),
              updatedAt: this.nowIso(),
            })
          }
        }
        // Reauthorize live access against the EXISTING pinned revision & membership sequence BEFORE
        // checking payload equality or returning any replay (never re-dispatch on a newer revision or revive suppressed runs!).
        const replayAuth = resolver.authorizeAccess({
          point: 'admission',
          caller,
          projectCode: safeCode,
          revisionId: existing.pinnedRevisionId,
          audience: 'private',
          requireProjectMembership: true,
          requirePrivateOwner: true,
          serverOwnedTask: {
            taskId: existing.taskId,
            tenantId: existing.tenantId,
            projectCode: existing.projectCode,
            revisionId: existing.pinnedRevisionId,
            ownerMemberId: existing.ownerMemberId,
            ownerPersonKey: existing.ownerPersonKey,
            pinnedMembershipAuthSeq: existing.pinnedMembershipAuthSeq,
            capabilityRevoked: existing.status === 'suppressed',
          },
        })
        if (!replayAuth.allowed) {
          await suppressIfActiveLocked(replayAuth.code, replayAuth.reason)
          throw new CloudProjectWorkspaceError(replayAuth.code, 403, replayAuth.reason)
        }
        const disabledCap = this.findDisabledPrivateProjectCapabilityForRevision(
          safeCode,
          existing.targetId,
          existing.pinnedRevisionId,
        )
        if (disabledCap !== null) {
          const reason = `Granted capability '${disabledCap}' on revision '${existing.pinnedRevisionId}' has been disabled`
          await suppressIfActiveLocked('CAPABILITY_DISABLED', reason)
          throw new CloudProjectWorkspaceError('CAPABILITY_DISABLED', 403, reason)
        }
        if (existing.targetKind === 'standing_team') {
          const readiness = this.getStandingTeamReadiness()
          if (
            !readiness.qualified
            || existing.standingTeamTemplate === null
            || !readiness.supportedTemplates.includes(existing.standingTeamTemplate)
          ) {
            const reason = `Standing team template '${existing.standingTeamTemplate ?? existing.targetId}' is no longer qualified on this Linux runtime`
            await suppressIfActiveLocked('STANDING_TEAM_NOT_QUALIFIED', reason)
            throw new CloudProjectWorkspaceError('STANDING_TEAM_NOT_QUALIFIED', 403, reason)
          }
        }
        if (existing.payloadDigest !== payloadDigest) {
          throw new CloudProjectWorkspaceError(
            'ASSIGNMENT_PAYLOAD_CONFLICT',
            409,
            `Assignment '${assignmentId}' was already admitted with a different payload or linked Plan card`,
          )
        }
        if (existing.planItemId !== null && linkedPlanItem !== undefined) {
          const expectedAssigneeKind = existing.targetKind === 'standing_team' ? 'standing_team' : 'cloud_employee'
          const linkedToDifferentTask = linkedPlanItem.privateTaskId !== null && linkedPlanItem.privateTaskId !== existing.taskId
          const reassignedAfterLink = existing.status !== 'pending_admission'
            && (linkedPlanItem.assigneeKind !== expectedAssigneeKind || linkedPlanItem.assigneeId !== existing.targetId)
          const reassignedBeforeLink = existing.status === 'pending_admission'
            && linkedPlanItem.assigneeKind !== 'unassigned'
            && (linkedPlanItem.assigneeKind !== expectedAssigneeKind || linkedPlanItem.assigneeId !== existing.targetId)
          if (linkedToDifferentTask || reassignedAfterLink || reassignedBeforeLink) {
            throw new CloudProjectWorkspaceError(
              'ASSIGNMENT_PAYLOAD_CONFLICT',
              409,
              `Linked Plan card '${existing.planItemId}' was reassigned or relinked since assignment '${assignmentId}' was admitted`,
            )
          }
        }
        const existingInFlight = this.inFlightExecutions.get(key)
        if (existingInFlight !== undefined) {
          return { kind: 'replay' as const, assignment: existing }
        }
        if (existing.status === 'pending_admission') {
          const nowIso = this.nowIso()
          const admitted: CloudProjectAssignmentRecord = {
            ...existing,
            status: 'admitted',
            admittedAt: nowIso,
            updatedAt: nowIso,
          }
          await this.assignments.put(key, admitted)
          if (admitted.planItemId !== null) {
            await this.linkAssignmentToPlanItemLocked(safeCode, admitted.planItemId, admitted)
          }
          if (this.assignmentRunner !== undefined) {
            const launched = await this.claimAndLaunchExecutionLocked(admitted, device)
            return { kind: 'replay' as const, assignment: launched.assignment }
          }
          return { kind: 'replay' as const, assignment: admitted }
        }
        if (existing.status === 'admitted' && this.assignmentRunner !== undefined) {
          const launched = await this.claimAndLaunchExecutionLocked(existing, device)
          return { kind: 'replay' as const, assignment: launched.assignment }
        }
        return { kind: 'replay' as const, assignment: existing }
      }

      // Resolve authoritative multi-project target pointer for `(tenantId, projectCode, targetId)`.
      const targetPtr = this.deploymentStore.getProjectTarget(safeCode, input.targetId)
      if (!targetPtr) {
        throw new CloudProjectWorkspaceError(
          'PUBLISHED_TARGET_NOT_FOUND',
          404,
          `No active published target '${input.targetId}' exists in project '${safeCode}'`,
        )
      }
      if (targetPtr.status !== 'active') {
        throw new CloudProjectWorkspaceError(
          'TARGET_WITHDRAWN',
          403,
          `Published target '${input.targetId}' in project '${safeCode}' is withdrawn`,
        )
      }
      const rev = this.deploymentStore.getRevision(targetPtr.activeRevisionId)
      if (!rev || !rev.manifest || (rev.revokedAt !== undefined && rev.revokedAt !== null)) {
        throw new CloudProjectWorkspaceError(
          'REVISION_REVOKED',
          403,
          `Active revision '${targetPtr.activeRevisionId}' for target '${input.targetId}' is unavailable or revoked`,
        )
      }
      if (rev.manifest.projectCode !== safeCode || rev.manifest.target.id !== input.targetId) {
        throw new CloudProjectWorkspaceError(
          'TARGET_MISMATCH',
          422,
          `Revision '${rev.revisionId}' does not match project '${safeCode}' target '${input.targetId}'`,
        )
      }
      if (input.targetKind === 'standing_team') {
        if (rev.manifest.sourceKind !== 'standing_team') {
          throw new CloudProjectWorkspaceError(
            'TARGET_KIND_MISMATCH',
            422,
            `Published target '${input.targetId}' is '${rev.manifest.sourceKind}', not a standing_team`,
          )
        }
        const readiness = this.getStandingTeamReadiness()
        if (
          !readiness.qualified
          || normalizedTemplate === null
          || !readiness.supportedTemplates.includes(normalizedTemplate)
        ) {
          throw new CloudProjectWorkspaceError(
            'STANDING_TEAM_NOT_QUALIFIED',
            422,
            `Standing team template '${normalizedTemplate ?? input.targetId}' is not qualified on this Linux runtime`,
          )
        }
      } else if (rev.manifest.sourceKind !== 'employee') {
        throw new CloudProjectWorkspaceError(
          'TARGET_KIND_MISMATCH',
          422,
          `Published target '${input.targetId}' is '${rev.manifest.sourceKind}', not a single employee`,
        )
      }

      // Authorize caller against the target's active revision using the single shared resolver!
      const revDecision = resolver.authorizeAccess({
        point: 'admission',
        caller,
        projectCode: safeCode,
        revisionId: rev.revisionId,
        audience: 'private',
        requireProjectMembership: true,
      })
      if (!revDecision.allowed) {
        throw new CloudProjectWorkspaceError(revDecision.code, 403, revDecision.reason)
      }

      // Validate any explicitly requested pinned vault digests exist as active assets in this project.
      const activeVaultDigests = new Set(
        tableValues(this.assets)
          .filter(a => a.projectCode === safeCode && a.status === 'active')
          .map(a => a.currentDigest),
      )
      for (const digest of requestedDigests) {
        if (!activeVaultDigests.has(digest)) {
          throw new CloudProjectWorkspaceError(
            'ASSET_DIGEST_NOT_FOUND',
            404,
            `Requested pinned vault digest '${digest}' is not an active asset in project '${safeCode}'`,
          )
        }
      }
      const pinnedAssetDigests = [...new Set([
        ...rev.manifest.files.map(f => f.sha256),
        ...requestedDigests,
      ])].sort()

      const nowIso = this.nowIso()
      const pendingRecord: CloudProjectAssignmentRecord = {
        key,
        assignmentId,
        taskId: `ptask_${randomUUID().replaceAll('-', '').slice(0, 16)}`,
        tenantId: this.tenantId(),
        projectCode: safeCode,
        planItemId,
        targetKind: input.targetKind,
        targetId: input.targetId,
        targetName: rev.manifest.target.name,
        standingTeamTemplate: normalizedTemplate,
        pinnedRevisionId: rev.revisionId,
        pinnedTargetGeneration: targetPtr.generation,
        pinnedSeats: rev.manifest.seats.map(s => ({
          seatId: s.seatId,
          role: s.role,
          name: s.name,
          modelRoute: { ...s.modelRoute },
          modelCredentialRef: s.modelCredentialRef,
        })),
        pinnedAssetDigests,
        pinnedAuthorizationSeq: revDecision.authorizationSeq,
        pinnedMembershipAuthSeq: revDecision.membershipAuthSeq,
        payloadDigest,
        prompt,
        ownerMemberId: device.memberId,
        ownerDeviceId: device.deviceId,
        ownerPersonKey: device.feishuPerson !== null ? personKey(device.feishuPerson) : null,
        status: 'pending_admission',
        resultSummary: null,
        errorCode: null,
        errorMessage: null,
        createdAt: nowIso,
        admittedAt: null,
        completedAt: null,
        updatedAt: nowIso,
      }
      await this.assignments.put(key, pendingRecord)
      return { kind: 'pending' as const, assignment: pendingRecord }
    })

    if (phase1.kind === 'replay') {
      return { assignment: phase1.assignment, idempotentReplay: true }
    }

    if (hooks?.onAfterPendingBeforeAdmit) {
      await hooks.onAfterPendingBeforeAdmit()
    }

    // Phase 2: Reauthorize and atomically commit `pending_admission` -> `admitted` -> `running`,
    // returning the durable receipt immediately while detached execution continues on Linux.
    const phase2 = await this.mutate(async () => {
      const current = this.assignments.get(phase1.assignment.key)
      if (!current) {
        throw new CloudProjectWorkspaceError('ASSIGNMENT_NOT_FOUND', 404, `Assignment '${assignmentId}' disappeared`)
      }
      const caller: CloudAuthorizationCaller = {
        kind: 'device',
        tenantId: device.tenantId,
        memberId: device.memberId,
        deviceId: device.deviceId,
        verifiedPerson: device.feishuPerson ?? null,
        isHostAdmin: device.role === 'admin',
      }
      const recheck = this.deploymentStore.getAuthorizationResolver().authorizeAccess({
        point: 'admission',
        caller,
        projectCode: safeCode,
        revisionId: current.pinnedRevisionId,
        audience: 'private',
        requireProjectMembership: true,
        requirePrivateOwner: true,
        serverOwnedTask: {
          taskId: current.taskId,
          tenantId: current.tenantId,
          projectCode: current.projectCode,
          revisionId: current.pinnedRevisionId,
          ownerMemberId: current.ownerMemberId,
          ownerPersonKey: current.ownerPersonKey,
          pinnedMembershipAuthSeq: current.pinnedMembershipAuthSeq,
        },
      })
      const nowIso = this.nowIso()
      if (!recheck.allowed) {
        if (current.status === 'pending_admission' || current.status === 'admitted' || current.status === 'running') {
          const activeCtrl = this.runningAssignmentControllers.get(current.taskId)
          activeCtrl?.controller.abort(new CloudProjectWorkspaceError(recheck.code, 403, recheck.reason))
          this.assignmentCanceller?.(current)
          const suppressed: CloudProjectAssignmentRecord = {
            ...current,
            status: 'suppressed',
            resultSummary: null,
            errorCode: recheck.code,
            errorMessage: recheck.reason.slice(0, 1024),
            updatedAt: nowIso,
          }
          await this.assignments.put(current.key, suppressed)
        }
        throw new CloudProjectWorkspaceError(recheck.code, 403, recheck.reason)
      }
      const existingInFlight = this.inFlightExecutions.get(current.key)
      if (existingInFlight !== undefined || current.status !== 'pending_admission') {
        return { assignment: current }
      }
      const next: CloudProjectAssignmentRecord = {
        ...current,
        status: 'admitted',
        admittedAt: nowIso,
        updatedAt: nowIso,
      }
      await this.assignments.put(current.key, next)
      if (next.planItemId !== null) {
        await this.linkAssignmentToPlanItemLocked(safeCode, next.planItemId, next)
      }
      await this.appendActivityLocked({
        projectCode: safeCode,
        kind: 'private_task_event',
        visibility: 'private',
        ownerMemberId: next.ownerMemberId,
        actorMemberId: next.ownerMemberId,
        summary: `Admitted private ${next.targetKind} task '${next.targetName}' (${next.taskId})`,
        targetRef: next.taskId,
      })
      if (this.assignmentRunner === undefined) {
        if (!this.allowAdmissionOnlyForTest) {
          const failedNoRunner: CloudProjectAssignmentRecord = {
            ...next,
            status: 'failed',
            errorCode: 'EXECUTION_RUNTIME_UNAVAILABLE',
            errorMessage: 'Resident project execution runner is not mounted on this runtime',
            updatedAt: this.nowIso(),
          }
          await this.assignments.put(next.key, failedNoRunner)
          throw new CloudProjectWorkspaceError(
            'EXECUTION_RUNTIME_UNAVAILABLE',
            503,
            'Resident project execution runner is not mounted on this runtime',
          )
        }
        return { assignment: next }
      }
      const launched = await this.claimAndLaunchExecutionLocked(next, device)
      return { assignment: launched.assignment }
    })

    return { assignment: phase2.assignment, idempotentReplay: false }
  }

  /**
   * Abort active detached assignment executions and wait up to `timeoutMs` for
   * in-flight tasks and queued mutations to settle before backing storage closes.
   *
   * @param timeoutMs - Maximum milliseconds to wait for detached executions to settle.
   * @returns Resolves once in-flight executions settle or the bounded wait expires.
   */
  async close(timeoutMs: number = 500): Promise<void> {
    this.closing = true
    const reason = new CloudProjectWorkspaceError('SERVICE_CLOSING', 503, 'Project workspace service is shutting down')
    for (const [, entry] of [...this.runningAssignmentControllers.entries()]) {
      try {
        entry.controller.abort(reason)
      } catch (_abortError: unknown) {
        // AbortController listeners must not prevent shutting down remaining tasks.
      }
      if (this.assignmentCanceller !== undefined) {
        try {
          this.assignmentCanceller(entry.assignment)
        } catch (_cancelError: unknown) {
          // Best-effort cancellation during service teardown.
        }
      }
    }
    const pending: Promise<unknown>[] = [...this.inFlightExecutions.values(), this.mutex]
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, timeoutMs))
          timer.unref()
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  /**
   * Atomically persist an admitted assignment as `running`, register a single deduplicated
   * detached execution promise in `inFlightExecutions` before releasing `this.mutate`, and
   * return immediately so HTTP callers receive a timely durable receipt.
   */
  private async claimAndLaunchExecutionLocked(
    admitted: CloudProjectAssignmentRecord,
    device: AuthenticatedOrgDevice,
  ): Promise<{ readonly promise: Promise<CloudProjectAssignmentRecord>; readonly assignment: CloudProjectAssignmentRecord }> {
    if (this.closing) {
      return { promise: Promise.resolve(admitted), assignment: admitted }
    }
    const existing = this.inFlightExecutions.get(admitted.key)
    if (existing !== undefined) {
      return { promise: existing, assignment: this.assignments.get(admitted.key) ?? admitted }
    }
    const runner = this.assignmentRunner
    if (runner === undefined) {
      return { promise: Promise.resolve(admitted), assignment: admitted }
    }
    const controller = new AbortController()
    const runningRecord: CloudProjectAssignmentRecord = {
      ...admitted,
      status: 'running',
      updatedAt: this.nowIso(),
    }
    await this.assignments.put(admitted.key, runningRecord)
    this.runningAssignmentControllers.set(admitted.taskId, { controller, assignment: runningRecord })
    const promise = (async (): Promise<CloudProjectAssignmentRecord> => {
      try {
        if (controller.signal.aborted) {
          throw controller.signal.reason instanceof Error
            ? controller.signal.reason
            : new CloudProjectWorkspaceError('TARGET_OR_ACCESS_REVOKED', 403, 'Execution aborted before start')
        }
        const dirs = await this.ensureProjectDirectories(admitted.projectCode)
        const scope = createCredentialTaskScope({
          taskId: admitted.taskId,
          mode: 'cloud_project',
        })
        controller.signal.addEventListener('abort', () => {
          scope.transitionToCollaboration('cloud_project')
        }, { once: true })
        const runOutput = await scope.run(() => runner(runningRecord, controller.signal, {
          device,
          projectDraftsDir: dirs.draftsDir,
        }))
        return await this.mutate(async () => {
          if (this.closing) return this.assignments.get(admitted.key) ?? admitted
          const cur = this.assignments.get(admitted.key)
          if (!cur || cur.status === 'cancelled' || cur.status === 'suppressed') return cur ?? admitted
          const caller: CloudAuthorizationCaller = {
            kind: 'device',
            tenantId: device.tenantId,
            memberId: device.memberId,
            deviceId: device.deviceId,
            verifiedPerson: device.feishuPerson ?? null,
            isHostAdmin: device.role === 'admin',
          }
          const postAuth = this.deploymentStore.getAuthorizationResolver().authorizeAccess({
            point: 'result_delivery',
            caller,
            projectCode: admitted.projectCode,
            revisionId: cur.pinnedRevisionId,
            audience: 'private',
            requireProjectMembership: true,
            requirePrivateOwner: true,
            serverOwnedTask: {
              taskId: cur.taskId,
              tenantId: cur.tenantId,
              projectCode: cur.projectCode,
              revisionId: cur.pinnedRevisionId,
              ownerMemberId: cur.ownerMemberId,
              ownerPersonKey: cur.ownerPersonKey,
              pinnedMembershipAuthSeq: cur.pinnedMembershipAuthSeq,
            },
          })
          const nowIso = this.nowIso()
          if (!postAuth.allowed || controller.signal.aborted) {
            const suppressed: CloudProjectAssignmentRecord = {
              ...cur,
              status: 'suppressed',
              resultSummary: null,
              errorCode: postAuth.allowed ? 'TARGET_OR_ACCESS_REVOKED' : postAuth.code,
              errorMessage: (postAuth.allowed ? 'Execution aborted before result delivery' : postAuth.reason).slice(0, 1024),
              updatedAt: nowIso,
            }
            await this.assignments.put(cur.key, suppressed)
            return suppressed
          }
          const done: CloudProjectAssignmentRecord = {
            ...cur,
            status: 'completed',
            resultSummary: runOutput.resultSummary.slice(0, 64_000),
            ...(runOutput.sessionId !== undefined ? { sessionId: runOutput.sessionId } : {}),
            ...(runOutput.executedTools !== undefined ? { executedTools: [...runOutput.executedTools] } : {}),
            completedAt: nowIso,
            updatedAt: nowIso,
          }
          await this.assignments.put(cur.key, done)
          return done
        })
      } catch (error) {
        return await this.mutate(async () => {
          if (this.closing) return this.assignments.get(admitted.key) ?? admitted
          const cur = this.assignments.get(admitted.key)
          if (!cur || cur.status === 'cancelled' || cur.status === 'suppressed') return cur ?? admitted
          const nowIso = this.nowIso()
          const msg = error instanceof Error ? error.message : String(error)
          const isRevoked = (error instanceof TaskAdmissionError && error.code === 'revoked')
            || (error instanceof CloudProjectWorkspaceError && error.statusCode === 403)
            || controller.signal.aborted
          const postAuth = this.deploymentStore.getAuthorizationResolver().authorizeAccess({
            point: 'result_delivery',
            caller: {
              kind: 'device',
              tenantId: device.tenantId,
              memberId: device.memberId,
              deviceId: device.deviceId,
              verifiedPerson: device.feishuPerson ?? null,
              isHostAdmin: device.role === 'admin',
            },
            projectCode: admitted.projectCode,
            revisionId: cur.pinnedRevisionId,
            audience: 'private',
            requireProjectMembership: true,
            requirePrivateOwner: true,
            serverOwnedTask: {
              taskId: cur.taskId,
              tenantId: cur.tenantId,
              projectCode: cur.projectCode,
              revisionId: cur.pinnedRevisionId,
              ownerMemberId: cur.ownerMemberId,
              ownerPersonKey: cur.ownerPersonKey,
              pinnedMembershipAuthSeq: cur.pinnedMembershipAuthSeq,
            },
          })
          if (!postAuth.allowed || isRevoked) {
            const suppressed: CloudProjectAssignmentRecord = {
              ...cur,
              status: 'suppressed',
              resultSummary: null,
              errorCode: !postAuth.allowed
                ? postAuth.code
                : (error instanceof CloudProjectWorkspaceError ? error.code : 'ACCESS_REVOKED'),
              errorMessage: (!postAuth.allowed ? postAuth.reason : msg).slice(0, 1024),
              updatedAt: nowIso,
            }
            await this.assignments.put(cur.key, suppressed)
            return suppressed
          }
          const code = error instanceof CloudProjectWorkspaceError ? error.code : 'ASSIGNMENT_EXECUTION_FAILED'
          const next: CloudProjectAssignmentRecord = {
            ...cur,
            status: 'failed',
            resultSummary: null,
            errorCode: code,
            errorMessage: msg.slice(0, 1024),
            updatedAt: nowIso,
          }
          await this.assignments.put(cur.key, next)
          return next
        })
      } finally {
        this.runningAssignmentControllers.delete(admitted.taskId)
        this.inFlightExecutions.delete(admitted.key)
      }
    })()
    void promise.catch((error: unknown) => {
      // Teardown/closed-domain write failure on detached background execution must never crash Node.
      void error
    })
    this.inFlightExecutions.set(admitted.key, promise)
    return { promise, assignment: runningRecord }
  }

  /**
   * Deterministically reconcile any `pending_admission`, `admitted`, or interrupted `running`
   * assignments left by a process crash on startup: re-validates live authorization, target
   * non-withdrawal, and standing-team readiness, reconciles already-completed durable session
   * logs without duplicate execution, marks mid-turn crashes deterministically, automatically
   * launches pre-prompt (`not_started`) admitted assignments when the resident runner is mounted
   * (so work continues on Linux without a client retry), and marks unauthorized/revoked tasks
   * `suppressed`.
   *
   * @returns Counts/IDs of reconciled (`admittedIds`), automatically launched (`launchedIds`),
   *   recovered (`completedIds`), failed (`failedIds`), and `suppressedIds`.
   */
  reconcilePendingAssignments(): Promise<{
    readonly admittedIds: readonly string[]
    readonly launchedIds: readonly string[]
    readonly completedIds: readonly string[]
    readonly failedIds: readonly string[]
    readonly suppressedIds: readonly string[]
  }> {
    return this.mutate(async () => {
      const admittedIds: string[] = []
      const launchedIds: string[] = []
      const completedIds: string[] = []
      const failedIds: string[] = []
      const suppressedIds: string[] = []
      const resolver = this.deploymentStore.getAuthorizationResolver()
      const readiness = this.getStandingTeamReadiness()
      for (const rec of tableValues(this.assignments)) {
        if (rec.status !== 'pending_admission' && rec.status !== 'admitted' && rec.status !== 'running') continue
        if (this.inFlightExecutions.has(rec.key)) continue
        const member = this.deploymentStore.getOrgMember(rec.ownerMemberId)
        const device = this.deploymentStore.getOrgDevice(rec.ownerDeviceId)
        const standingTeamUnqualified = rec.targetKind === 'standing_team' && (
          !readiness.qualified
          || rec.standingTeamTemplate === null
          || !readiness.supportedTemplates.includes(rec.standingTeamTemplate)
        )
        const nowIso = this.nowIso()
        const memberOrDeviceInactive = !member
          || !device
          || member.status !== 'active'
          || device.status !== 'active'
          || device.revokedAt !== null
          || device.memberId !== member.memberId
        if (memberOrDeviceInactive || standingTeamUnqualified) {
          await this.assignments.put(rec.key, {
            ...rec,
            status: 'suppressed',
            resultSummary: null,
            errorCode: standingTeamUnqualified ? 'STANDING_TEAM_NOT_QUALIFIED' : 'MEMBER_OR_DEVICE_UNAVAILABLE',
            errorMessage: standingTeamUnqualified
              ? 'Standing team provisioner is not qualified on startup recovery'
              : 'Owner member or enrolled device is no longer active on startup recovery',
            updatedAt: nowIso,
          })
          suppressedIds.push(rec.assignmentId)
          continue
        }
        const decision = resolver.authorizeAccess({
          point: 'admission',
          caller: {
            kind: 'device',
            tenantId: device.tenantId,
            memberId: member.memberId,
            deviceId: device.deviceId,
            verifiedPerson: member.feishuPerson ?? null,
            isHostAdmin: member.role === 'admin',
          },
          projectCode: rec.projectCode,
          revisionId: rec.pinnedRevisionId,
          audience: 'private',
          requireProjectMembership: true,
          requirePrivateOwner: true,
          serverOwnedTask: {
            taskId: rec.taskId,
            tenantId: rec.tenantId,
            projectCode: rec.projectCode,
            revisionId: rec.pinnedRevisionId,
            ownerMemberId: rec.ownerMemberId,
            ownerPersonKey: rec.ownerPersonKey,
            pinnedMembershipAuthSeq: rec.pinnedMembershipAuthSeq,
          },
        })
        const disabledCapOnBoot = this.findDisabledPrivateProjectCapabilityForRevision(
          rec.projectCode,
          rec.targetId,
          rec.pinnedRevisionId,
        )
        if (!decision.allowed || disabledCapOnBoot !== null) {
          const code = !decision.allowed ? decision.code : 'CAPABILITY_DISABLED'
          const reason = !decision.allowed
            ? decision.reason
            : `Granted capability '${disabledCapOnBoot}' on revision '${rec.pinnedRevisionId}' has been disabled`
          await this.assignments.put(rec.key, {
            ...rec,
            status: 'suppressed',
            resultSummary: null,
            errorCode: code,
            errorMessage: reason.slice(0, 1024),
            updatedAt: nowIso,
          })
          suppressedIds.push(rec.assignmentId)
          continue
        }
        if (this.assignmentReconciler !== undefined) {
          const outcome = await this.assignmentReconciler(rec)
          if (outcome.kind === 'completed') {
            await this.assignments.put(rec.key, {
              ...rec,
              status: 'completed',
              resultSummary: outcome.resultSummary.slice(0, 64_000),
              ...(outcome.sessionId !== undefined ? { sessionId: outcome.sessionId } : {}),
              ...(outcome.executedTools !== undefined ? { executedTools: [...outcome.executedTools] } : {}),
              admittedAt: rec.admittedAt ?? nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
            })
            if (rec.planItemId !== null) {
              await this.linkAssignmentToPlanItemLocked(rec.projectCode, rec.planItemId, rec)
            }
            completedIds.push(rec.assignmentId)
            continue
          }
          if (outcome.kind === 'failed') {
            await this.assignments.put(rec.key, {
              ...rec,
              status: 'failed',
              resultSummary: null,
              errorCode: 'ASSIGNMENT_EXECUTION_FAILED',
              errorMessage: outcome.error.slice(0, 1024),
              ...(outcome.sessionId !== undefined ? { sessionId: outcome.sessionId } : {}),
              updatedAt: nowIso,
            })
            failedIds.push(rec.assignmentId)
            continue
          }
          if (outcome.kind === 'interrupted') {
            await this.assignments.put(rec.key, {
              ...rec,
              status: 'failed',
              resultSummary: null,
              errorCode: 'INTERRUPTED_IN_FLIGHT',
              errorMessage: 'Assignment was interrupted after prompt dispatch and will not be auto-replayed',
              ...(outcome.sessionId !== undefined ? { sessionId: outcome.sessionId } : {}),
              updatedAt: nowIso,
            })
            failedIds.push(rec.assignmentId)
            continue
          }
        }
        const committed: CloudProjectAssignmentRecord = rec.status === 'admitted'
          ? rec
          : {
            ...rec,
            status: 'admitted',
            admittedAt: rec.admittedAt ?? nowIso,
            updatedAt: nowIso,
          }
        if (rec.status !== 'admitted') {
          await this.assignments.put(rec.key, committed)
          if (committed.planItemId !== null) {
            await this.linkAssignmentToPlanItemLocked(committed.projectCode, committed.planItemId, committed)
          }
          admittedIds.push(committed.assignmentId)
        }
        if (this.assignmentRunner !== undefined) {
          const recoveredDevice: AuthenticatedOrgDevice = {
            tenantId: member.tenantId,
            organizationName: member.organizationName,
            memberId: member.memberId,
            displayName: member.displayName,
            role: member.role,
            deviceId: device.deviceId,
            deviceLabel: device.label,
            publicKeyFingerprint: device.publicKeyFingerprint,
            authorizedProjects: [...member.authorizedProjects],
            feishuPerson: member.feishuPerson ?? null,
          }
          await this.claimAndLaunchExecutionLocked(committed, recoveredDevice)
          launchedIds.push(committed.assignmentId)
        }
      }
      return { admittedIds, launchedIds, completedIds, failedIds, suppressedIds }
    })
  }

  /**
   * Look up a persisted private project assignment by its durable server-owned `taskId`.
   *
   * @param taskId - Server-owned assignment task identifier (`ptask_...`).
   * @returns Persisted assignment record, or undefined if absent.
   */
  findAssignmentByTaskId(taskId: string): CloudProjectAssignmentRecord | undefined {
    for (const rec of tableValues(this.assignments)) {
      if (rec.taskId === taskId) return rec
    }
    return undefined
  }

  /**
   * List private project assignments strictly owned by `device.memberId` inside `projectCode`.
   *
   * @param device - Authenticated enrolled member device.
   * @param projectCode - Project code.
   * @returns Owner-scoped private assignments sorted newest first.
   */
  listProjectAssignments(
    device: AuthenticatedOrgDevice,
    projectCode: string,
  ): readonly CloudProjectAssignmentRecord[] {
    const safeCode = assertValidProjectCode(projectCode)
    this.authorizeDevice(device, safeCode, 'cached_view')
    return tableValues(this.assignments)
      .filter(a => a.projectCode === safeCode && a.ownerMemberId === device.memberId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.assignmentId.localeCompare(b.assignmentId))
  }

  /**
   * Read one private project assignment after live ownership and revision reauthorization.
   *
   * @param device - Authenticated enrolled member device.
   * @param projectCode - Project code.
   * @param assignmentId - Assignment identifier.
   * @returns Authorized private assignment record.
   */
  getProjectAssignment(
    device: AuthenticatedOrgDevice,
    projectCode: string,
    assignmentId: string,
  ): CloudProjectAssignmentRecord {
    const safeCode = assertValidProjectCode(projectCode)
    this.authorizeDevice(device, safeCode, 'cached_view')
    const rec = this.assignments.get(`${safeCode}:${assignmentId}`)
    if (!rec) {
      throw new CloudProjectWorkspaceError('ASSIGNMENT_NOT_FOUND', 404, `Assignment '${assignmentId}' was not found`)
    }
    const decision = this.deploymentStore.getAuthorizationResolver().authorizeAccess({
      point: 'cached_view',
      caller: {
        kind: 'device',
        tenantId: device.tenantId,
        memberId: device.memberId,
        deviceId: device.deviceId,
        verifiedPerson: device.feishuPerson ?? null,
        isHostAdmin: device.role === 'admin',
      },
      projectCode: safeCode,
      revisionId: rec.pinnedRevisionId,
      audience: 'private',
      requireProjectMembership: true,
      requirePrivateOwner: true,
      serverOwnedTask: {
        taskId: rec.taskId,
        tenantId: rec.tenantId,
        projectCode: rec.projectCode,
        revisionId: rec.pinnedRevisionId,
        ownerMemberId: rec.ownerMemberId,
        ownerPersonKey: rec.ownerPersonKey,
        pinnedMembershipAuthSeq: rec.pinnedMembershipAuthSeq,
        capabilityRevoked: rec.status === 'suppressed',
      },
    })
    if (!decision.allowed) {
      throw new CloudProjectWorkspaceError(decision.code, 403, decision.reason)
    }
    return rec
  }

  /**
   * Cancel one owner-scoped private project assignment and abort any active execution.
   *
   * @param device - Authenticated enrolled member device owning the assignment.
   * @param projectCode - Project code.
   * @param assignmentId - Assignment identifier.
   * @param reason - Optional cancellation reason.
   * @returns Updated cancelled assignment record.
   */
  cancelProjectAssignment(
    device: AuthenticatedOrgDevice,
    projectCode: string,
    assignmentId: string,
    reason?: string,
  ): Promise<CloudProjectAssignmentRecord> {
    const safeCode = assertValidProjectCode(projectCode)
    return this.mutate(async () => {
      this.authorizeDevice(device, safeCode, 'cached_view')
      const key = `${safeCode}:${assignmentId}`
      const rec = this.assignments.get(key)
      if (!rec) {
        throw new CloudProjectWorkspaceError('ASSIGNMENT_NOT_FOUND', 404, `Assignment '${assignmentId}' was not found`)
      }
      if (rec.ownerMemberId !== device.memberId) {
        throw new CloudProjectWorkspaceError('PRIVATE_TASK_OWNER_MISMATCH', 403, 'Only the task owner may cancel this assignment')
      }
      if (
        rec.status === 'completed'
        || rec.status === 'failed'
        || rec.status === 'suppressed'
        || rec.status === 'cancelled'
      ) {
        return rec
      }
      const ctrl = this.runningAssignmentControllers.get(rec.taskId)
      if (ctrl) ctrl.controller.abort(new CloudProjectWorkspaceError('CANCELLED_BY_OWNER', 409, 'Cancelled by owner'))
      this.assignmentCanceller?.(rec)
      const updated: CloudProjectAssignmentRecord = {
        ...rec,
        status: 'cancelled',
        resultSummary: null,
        errorCode: 'CANCELLED_BY_OWNER',
        errorMessage: reason?.trim().slice(0, 512) ?? 'Cancelled by owner',
        updatedAt: this.nowIso(),
      }
      await this.assignments.put(key, updated)
      return updated
    })
  }
}

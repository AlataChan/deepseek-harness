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
import type { CloudDeploymentStore, AuthenticatedOrgDevice } from './cloud-deployment-store.ts'
import type { CloudAuthorizationCaller } from './cloud-auth-resolver.ts'
import {
  PROJECT_ASSET_PULL_TOOL,
  PROJECT_ASSET_PUSH_TOOL,
  PROJECT_KB_READ_TOOL,
  PROJECT_KB_RETRIEVE_TOOL,
  PROJECT_PLAN_MUTATE_TOOL,
  PROJECT_PLAN_QUERY_TOOL,
} from './task-tool-gate.ts'
import type {
  CapabilityAudience,
  CloudProjectWorkspaceReadinessSnapshot,
  OptionalProjectTool,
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
  type HandoffAuditEntry,
  type HandoffCitationItem,
  type HandoffDeliverableItem,
  type HandoffExportPackage,
} from './cloud-disclosure-handoff.ts'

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
  ]),
  visibility: z.enum(['shared', 'private']),
  ownerMemberId: z.string().min(1).max(128).nullable(),
  actorMemberId: z.string().min(1).max(128),
  summary: z.string().max(512),
  targetRef: z.string().max(256).nullable(),
  createdAt: z.iso.datetime(),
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
  committedAt: z.iso.datetime(),
}).strict()

/** Manager-approved renewed publication review record bound to exact content digest. */
export const cloudProjectRenewedApprovalRecordSchema = z.object({
  approvalId: z.string().min(1).max(128),
  tenantId: z.string().min(1).max(128),
  projectCode: z.string().regex(PROJECT_CODE_RE),
  boundDigest: z.string().regex(/^[0-9a-f]{64}$/),
  destinationAudienceScope: publicationAudienceScopeSchema,
  approvedByMemberId: z.string().min(1).max(128),
  approvedAt: z.iso.datetime(),
  status: z.enum(['active', 'revoked']),
}).strict()

/** Monotonic activity sequence counter per project. */
export const cloudProjectActivitySeqSchema = z.object({
  projectCode: z.string().regex(PROJECT_CODE_RE),
  lastSeq: z.number().int().nonnegative(),
}).strict()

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

/** Optional employee execution pinning context enforcing snapshot isolation and tool grants. */
export interface ProjectEmployeeExecutionContext {
  readonly revisionId: string
  readonly audience: CapabilityAudience
  /** Immutable snapshot file SHA-256 digests approved on this employee revision. */
  readonly pinnedAssetDigests: ReadonlySet<string>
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
  private readonly deploymentStore: CloudDeploymentStore
  private readonly projectsRoot: string
  /** Resolved per-project upload, chunk, and storage limits. */
  readonly limits: CloudProjectWorkspaceLimits
  /** Confined per-project headless `octopus-kb` worker instance. */
  readonly kbWorker: ProjectKbWorker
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
    this.deploymentStore = options.deploymentStore
    this.projectsRoot = resolve(options.projectsRoot)
    this.limits = cloudProjectWorkspaceLimitsSchema.parse(options.limits ?? {})
    this.kbWorker = options.kbWorker instanceof ProjectKbWorker
      ? options.kbWorker
      : new ProjectKbWorker(options.kbWorker)
    this.now = options.now ?? (() => new Date())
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
    const kbReport = await this.kbWorker.inspectReadiness(probeDir)
    const reg = options?.registeredTools
    const hasTool = (name: OptionalProjectTool) => (reg === undefined ? true : reg.has(name))
    return {
      version: 1,
      tenantId: this.tenantId(),
      planServiceMounted: true,
      vaultServiceMounted: true,
      kbProviderReady: kbReport.ready,
      confinedWorkerReady: true,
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
  ): void {
    const safeCode = assertValidProjectCode(projectCode)
    const caller: CloudAuthorizationCaller = {
      kind: 'device',
      tenantId: device.tenantId,
      memberId: device.memberId,
      deviceId: device.deviceId,
      verifiedPerson: device.feishuPerson ?? null,
      isHostAdmin: device.role === 'admin',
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
        const seat = revision.manifest.seats[0]
        if (!seat) {
          throw new CloudProjectWorkspaceError('CAPABILITY_DISABLED', 403, `Revision '${employeeCtx.revisionId}' declares no seats`)
        }
        const role = revision.manifest.sourceKind === 'standing_team'
          ? (seat.role === 'lead' ? 'team-lead' : 'team-seat')
          : 'private'
        seatCheck = {
          seat,
          role,
          requiredTools: [requiredProjectTool],
          projectReadiness: {
            version: 1,
            tenantId: this.tenantId(),
            planServiceMounted: true,
            vaultServiceMounted: true,
            kbProviderReady: true,
            confinedWorkerReady: true,
            standingTeamsQualified: false,
            supportedStandingTeams: [],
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
    )
    const state = this.planStates.get(safeCode)
    const rawItems = state?.items ?? []
    const visible = redactPlanItemsForViewer(rawItems, device.memberId).filter((item) => {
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
    },
  ): Promise<{
    readonly projectCode: string
    readonly revision: number
    readonly items: readonly CloudProjectPlanItem[]
    readonly idempotentReplay: boolean
    readonly updatedAt: string
  }> {
    const safeCode = assertValidProjectCode(input.projectCode)
    return this.mutate(async () => {
      this.authorizeDevice(
        device,
        safeCode,
        'tool_execute',
        input.employeeCtx,
        input.employeeCtx !== undefined ? PROJECT_PLAN_MUTATE_TOOL : undefined,
      )
      const opKey = `${safeCode}:${input.operationId}`
      const priorOp = this.planOps.get(opKey)
      if (priorOp !== undefined) {
        const current = this.planStates.get(safeCode)
        return {
          projectCode: safeCode,
          revision: current?.revision ?? priorOp.resultingRevision,
          items: redactPlanItemsForViewer(current?.items ?? [], device.memberId),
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
      for (const rawOp of input.operations) {
        const op = planMutationOpSchema.parse(rawOp)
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
      })
      return {
        projectCode: safeCode,
        revision: nextRevision,
        items: redactPlanItemsForViewer(nextItems, device.memberId),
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
    },
  ): readonly CloudProjectActivityRecord[] {
    const safeCode = assertValidProjectCode(input.projectCode)
    this.authorizeDevice(device, safeCode, 'cached_view')
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 200)
    const rows = tableValues(this.activityEvents)
      .filter((row) => {
        if (row.projectCode !== safeCode) return false
        if (input.beforeSeq !== undefined && row.seq >= input.beforeSeq) return false
        if (row.visibility === 'private') {
          return input.includeOwnPrivate === true && row.ownerMemberId === device.memberId
        }
        return true
      })
      .sort((a, b) => b.seq - a.seq)
    return rows.slice(0, limit)
  }

  /**
   * List assets in a project's immutable vault.
   * Enrolled-member direct access sees all active project assets; published employee execution
   * intersects strictly with `employeeCtx.pinnedAssetDigests` so newly uploaded files never leak!
   *
   * @param device - Authenticated enrolled member device.
   * @param input - Project code, optional `includeRemoved` flag, and optional employee pinning context.
   * @returns Visible vault asset records.
   */
  listAssets(
    device: AuthenticatedOrgDevice,
    input: {
      readonly projectCode: string
      readonly includeRemoved?: boolean | undefined
      readonly employeeCtx?: ProjectEmployeeExecutionContext | undefined
    },
  ): readonly CloudProjectAssetRecord[] {
    const safeCode = assertValidProjectCode(input.projectCode)
    this.authorizeDevice(
      device,
      safeCode,
      input.employeeCtx !== undefined ? 'tool_execute' : 'cached_view',
      input.employeeCtx,
      input.employeeCtx !== undefined ? PROJECT_ASSET_PULL_TOOL : undefined,
    )
    return tableValues(this.assets)
      .filter((row) => {
        if (row.projectCode !== safeCode) return false
        if (input.includeRemoved !== true && row.status !== 'active') return false
        if (input.employeeCtx !== undefined && !input.employeeCtx.pinnedAssetDigests.has(row.currentDigest)) {
          return false
        }
        return true
      })
      .sort((a, b) => a.relativePath.localeCompare(b.relativePath))
  }

  /**
   * Verify whether a renewed publication review approval ID is active and bound to `contentDigest`.
   */
  private isRenewedApprovalValid(projectCode: string, approvalId: string, contentDigest: string): boolean {
    const rec = this.renewedApprovals.get(approvalId)
    return rec !== undefined
      && rec.status === 'active'
      && rec.projectCode === projectCode
      && rec.boundDigest === contentDigest
  }

  private isExplicitReleaseValid(
    projectCode: string,
    approvalId: string,
    destinationScope: PublicationAudienceScope,
  ): boolean {
    const rec = this.renewedApprovals.get(approvalId)
    return rec !== undefined
      && rec.status === 'active'
      && rec.projectCode === projectCode
      && rec.destinationAudienceScope === destinationScope
  }

  /**
   * Register a manager-approved renewed publication review digest (used when designated project
   * manager approves a locally modified continuation artifact or explicit audience release).
   *
   * @param managerDevice - Authenticated device of a designated project manager (NOT undesignated host admin).
   * @param input - Project code, exact bound SHA-256 content digest, and approved destination scope.
   * @returns Persisted approval receipt.
   */
  recordRenewedPublicationReviewApproval(
    managerDevice: AuthenticatedOrgDevice,
    input: {
      readonly projectCode: string
      readonly boundDigest: string
      readonly destinationAudienceScope: PublicationAudienceScope
    },
  ): Promise<z.infer<typeof cloudProjectRenewedApprovalRecordSchema>> {
    const safeCode = assertValidProjectCode(input.projectCode)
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
      const record: z.infer<typeof cloudProjectRenewedApprovalRecordSchema> = {
        approvalId,
        tenantId: this.tenantId(),
        projectCode: safeCode,
        boundDigest: input.boundDigest,
        destinationAudienceScope: input.destinationAudienceScope,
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
      )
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
      const disclosure = disclosureMetadataSchema.parse({
        origin: 'local_authored',
        ...input.disclosure,
      })
      const disclosureDecision = evaluateDisclosurePolicy({
        route: 'project_asset_push',
        contentDigest: input.expectedSha256,
        destinationAudienceScope,
        metadata: disclosure,
        verifyRenewedReviewApproval: (approvalId, digest) => this.isRenewedApprovalValid(safeCode, approvalId, digest),
        verifyExplicitReleaseApproval: (approvalId, scope) => this.isExplicitReleaseValid(safeCode, approvalId, scope),
      })
      if (!disclosureDecision.allowed) {
        throw new CloudProjectWorkspaceError(disclosureDecision.code, 403, disclosureDecision.reason)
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
        )
      } catch (error) {
        await abortAndCleanupStaging()
        throw error
      }

      // 2. Idempotent commit replay check.
      const opKey = `${safeCode}:${input.operationId}`
      const priorOp = this.assetCommitOps.get(opKey)
      if (priorOp !== undefined) {
        const existingAsset = this.assets.get(assetRecordKey(safeCode, priorOp.relativePath))
        if (existingAsset !== undefined) {
          return { asset: existingAsset, idempotentReplay: true, kbIndexed: existingAsset.kbRawRelPath !== null }
        }
      }

      if (!upload || upload.projectCode !== safeCode) {
        throw new CloudProjectWorkspaceError('UPLOAD_NOT_FOUND', 404, `Upload '${input.uploadId}' was not found`)
      }
      if (upload.status !== 'uploading') {
        throw new CloudProjectWorkspaceError('UPLOAD_CLOSED', 409, `Upload '${input.uploadId}' is '${upload.status}'`)
      }
      if (upload.authorMemberId !== device.memberId || upload.authorDeviceId !== device.deviceId) {
        throw new CloudProjectWorkspaceError('UPLOAD_OWNER_MISMATCH', 403, 'Upload belongs to another enrolled device')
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
      const disclosureDecision = evaluateDisclosurePolicy({
        route: 'project_asset_push',
        contentDigest: upload.expectedSha256,
        destinationAudienceScope: upload.destinationAudienceScope,
        metadata: upload.disclosure,
        verifyRenewedReviewApproval: (approvalId, digest) => this.isRenewedApprovalValid(safeCode, approvalId, digest),
        verifyExplicitReleaseApproval: (approvalId, scope) => this.isExplicitReleaseValid(safeCode, approvalId, scope),
      })
      if (!disclosureDecision.allowed) {
        await abortAndCleanupStaging()
        throw new CloudProjectWorkspaceError(disclosureDecision.code, 403, disclosureDecision.reason)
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

      let kbRawRelPath: string | null = existing?.kbRawRelPath ?? null
      let kbIndexed = false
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
          })
          kbRawRelPath = indexed.rawRelPath
          kbIndexed = true
        } finally {
          await unlink(ingestSourcePath).catch(() => undefined)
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
        const dirs = await this.ensureProjectDirectories(safeCode)
        await this.kbWorker.deleteSource({
          projectKbRoot: dirs.kbRoot,
          projectTmpDir: dirs.tmpDir,
          rawRelPath: existing.kbRawRelPath,
        })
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
    },
  ): Promise<{
    readonly projectCode: string
    readonly relativePath: string
    readonly sha256: string
    readonly mediaType: string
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
    )
    const asset = this.assets.get(assetRecordKey(safeCode, safeRelPath))
    if (!asset) {
      throw new CloudProjectWorkspaceError('ASSET_NOT_FOUND', 404, `Asset '${safeRelPath}' was not found`)
    }
    if (asset.status !== 'active') {
      throw new CloudProjectWorkspaceError('ASSET_REMOVED', 403, `Asset '${safeRelPath}' has been removed`)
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
      offset,
      totalBytes,
      dataBase64: buf.toString('base64'),
      nextOffset,
      eof: nextOffset >= totalBytes,
    }
  }

  private buildKbVisibilitySets(projectCode: string): {
    readonly activeSourceDigestsByRawPath: Map<string, string>
    readonly removedSourcePaths: Set<string>
  } {
    const activeSourceDigestsByRawPath = new Map<string, string>()
    const removedSourcePaths = new Set<string>()
    for (const asset of tableValues(this.assets)) {
      if (asset.projectCode !== projectCode) continue
      if (asset.kbRawRelPath === null) continue
      if (asset.status === 'active') {
        activeSourceDigestsByRawPath.set(asset.kbRawRelPath, asset.currentDigest)
      } else {
        removedSourcePaths.add(asset.kbRawRelPath)
        removedSourcePaths.add(asset.relativePath)
      }
    }
    return { activeSourceDigestsByRawPath, removedSourcePaths }
  }

  /**
   * Search a project's confined headless `octopus-kb` using explicit `layer: 'raw' | 'all'`.
   * Denies unverified wiki prose, `source-removed` derivatives, and (for employee execution)
   * any source outside `employeeCtx.pinnedAssetDigests`.
   *
   * @param device - Authenticated enrolled member device.
   * @param input - Project code, query text, explicit layer (`raw` or `all`), limit, and employee context.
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
    },
  ): Promise<AuthorizedProjectKbRetrieveResult> {
    const safeCode = assertValidProjectCode(input.projectCode)
    this.authorizeDevice(
      device,
      safeCode,
      input.employeeCtx !== undefined ? 'tool_execute' : 'cached_view',
      input.employeeCtx,
      input.employeeCtx !== undefined ? PROJECT_KB_RETRIEVE_TOOL : undefined,
    )
    const dirs = await this.ensureProjectDirectories(safeCode)
    const { activeSourceDigestsByRawPath, removedSourcePaths } = this.buildKbVisibilitySets(safeCode)
    return this.kbWorker.retrieve({
      projectKbRoot: dirs.kbRoot,
      projectTmpDir: dirs.tmpDir,
      query: input.query,
      layer: input.layer ?? 'raw',
      limit: input.limit,
      activeSourceDigestsByRawPath,
      removedSourcePaths,
      pinnedAssetDigests: input.employeeCtx?.pinnedAssetDigests,
    })
  }

  /**
   * Read one verified source document or passage from a project's confined `octopus-kb`.
   *
   * @param device - Authenticated enrolled member device.
   * @param input - Project code, passage ID or raw path, maxChars, and optional employee context.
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
    },
  ): Promise<AuthorizedProjectKbReadResult> {
    const safeCode = assertValidProjectCode(input.projectCode)
    this.authorizeDevice(
      device,
      safeCode,
      input.employeeCtx !== undefined ? 'tool_execute' : 'cached_view',
      input.employeeCtx,
      input.employeeCtx !== undefined ? PROJECT_KB_READ_TOOL : undefined,
    )
    const dirs = await this.ensureProjectDirectories(safeCode)
    const { activeSourceDigestsByRawPath, removedSourcePaths } = this.buildKbVisibilitySets(safeCode)
    return this.kbWorker.readVerifiedSource({
      projectKbRoot: dirs.kbRoot,
      projectTmpDir: dirs.tmpDir,
      path: input.path,
      passageId: input.passageId,
      maxChars: input.maxChars,
      activeSourceDigestsByRawPath,
      removedSourcePaths,
      pinnedAssetDigests: input.employeeCtx?.pinnedAssetDigests,
    })
  }

  /**
   * Verify that every deliverable & citation digest in a handoff package is still live and
   * unremoved in the source project's vault.
   */
  private verifyHandoffSourcesLive(pkg: HandoffExportPackage): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
    const activeByDigest = new Set<string>()
    for (const asset of tableValues(this.assets)) {
      if (asset.projectCode === pkg.sourceProjectCode && asset.status === 'active') {
        activeByDigest.add(asset.currentDigest)
        for (const v of asset.versions) activeByDigest.add(v.sha256)
      }
    }
    for (const item of pkg.selectedDeliverables) {
      if (item.origin === 'project_vault' || item.origin === 'continuation_artifact') {
        const asset = this.assets.get(assetRecordKey(pkg.sourceProjectCode, item.relativePath))
        if (asset !== undefined && asset.status !== 'active') {
          return { ok: false, reason: `Source asset '${item.relativePath}' has been removed` }
        }
      }
    }
    for (const cit of pkg.permittedCitations) {
      if (!activeByDigest.has(cit.sourceDigest)) {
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
    },
  ): Promise<HandoffExportPackage> {
    const srcCode = assertValidProjectCode(input.sourceProjectCode)
    const dstCode = assertValidProjectCode(input.destinationProjectCode)
    return this.mutate(async () => {
      this.authorizeDevice(device, srcCode, 'cached_view')
      const parsedDeliverables = input.selectedDeliverables.map(item => handoffDeliverableItemSchema.parse(item))
      const parsedCitations = input.permittedCitations.map(item => handoffCitationItemSchema.parse(item))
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
        nowIso: this.nowIso(),
        renewedReviewApprovalId: input.renewedReviewApprovalId,
        verifyRenewedReviewApproval: (approvalId, digest) => this.isRenewedApprovalValid(srcCode, approvalId, digest),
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
   * exact `exportDigest` and exact destination binding (rejecting any changed digest or destination!).
   *
   * @param device - Authenticated enrolled member device of the handoff author.
   * @param input - Handoff ID, expected `exportDigest`, expected destination project & audience scope.
   * @returns Updated `pending_review` handoff export package.
   */
  submitHandoffExport(
    device: AuthenticatedOrgDevice,
    input: {
      readonly handoffId: string
      readonly expectedExportDigest: string
      readonly expectedDestinationProjectCode: string
      readonly expectedDestinationAudienceScope: PublicationAudienceScope
      readonly linkedPublicationId?: string | undefined
    },
  ): Promise<HandoffExportPackage> {
    return this.mutate(async () => {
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
      const liveSources = this.verifyHandoffSourcesLive(existing)
      if (!liveSources.ok) {
        throw new CloudProjectWorkspaceError('SOURCE_UNAVAILABLE', 403, liveSources.reason)
      }
      const nowIso = this.nowIso()
      const updated: HandoffExportPackage = {
        ...existing,
        status: 'pending_review',
        linkedPublicationId: input.linkedPublicationId ?? existing.linkedPublicationId,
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
  }

  /**
   * Approve or reject a `pending_review` handoff export through the existing designated project
   * manager authorization path (strictly rejecting undesignated host admins!).
   * Re-verifies exact `exportDigest`, exact destination, and live source readability before approval!
   *
   * @param managerDevice - Authenticated device of a designated project manager.
   * @param input - Handoff ID, decision (`approve` or `reject`), bound digest & destination, and optional reason.
   * @returns Updated handoff package (and approval receipt when approved).
   */
  decideHandoffExport(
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
    return this.mutate(async () => {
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
        return { handoff: rejected, renewedApprovalId: null }
      }

      // Re-verify live source readability BEFORE approval & delivery!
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
        projectCode: existing.destinationProjectCode,
        boundDigest: existing.exportDigest,
        destinationAudienceScope: existing.destinationAudienceScope,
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
      return { handoff: delivered, renewedApprovalId }
    })
  }

  /**
   * Cancel a `preview` or `pending_review` handoff export before delivery.
   *
   * @param device - Authenticated device of the author or a designated project manager.
   * @param input - Handoff ID and optional reason.
   * @returns Cancelled handoff package.
   */
  cancelHandoffExport(
    device: AuthenticatedOrgDevice,
    input: { readonly handoffId: string; readonly reason?: string | undefined },
  ): Promise<HandoffExportPackage> {
    return this.mutate(async () => {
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
      const cancelled: HandoffExportPackage = {
        ...existing,
        status: 'cancelled',
        cancelledAt: nowIso,
        cancelledByMemberId: device.memberId,
        updatedAt: nowIso,
      }
      await this.handoffs.put(existing.handoffId, cancelled)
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
      return cancelled
    })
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
      // Reauthorize live source readability on EVERY read!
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
}

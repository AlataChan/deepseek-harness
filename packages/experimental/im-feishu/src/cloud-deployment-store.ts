/**
 * Sole-writer tenant-scoped deployment store for cloud publishing revisions,
 * revocable admin credentials, redacted audit logs, CAS-guarded promotion with
 * ingress preparation/acknowledgement, rollback, and guided Feishu group binding.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/cloud-deployment-store
 */

import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { defineDomain, domainTable, type Domain, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import {
  cloudAudiencePersonSchema,
  cloudReleaseManifestSchema,
  computeCloudReleaseManifestDigest,
  isSafeRelativeReleasePath,
  validateCloudReleaseManifest,
  type CloudAudiencePerson,
  type CloudReleaseManifest,
  type CloudReleaseSeat,
  type CloudReleaseValidationReport,
  type LinuxCapabilityInventory,
} from './cloud-release.ts'
import { identifierFamilies, personKey, type VerifiedPerson } from './person-identity.ts'
import { readSnapshotManifest, type SnapshotManifest } from './project-publication.ts'
import {
  PRIVATE_PILOT_TOOLS,
  TEAM_LEAD_PILOT_TOOLS,
  TEAM_SEAT_PILOT_TOOLS,
} from './task-tool-gate.ts'

/** Schema version for the tenant cloud deployment storage domain. */
export const CLOUD_DEPLOYMENT_SCHEMA_VERSION = 1

/** Storage domain name for tenant-owned deployment records and admin auth. */
export const CLOUD_DEPLOYMENT_DOMAIN_NAME = 'im_cloud_deployment'

const GROUP_CHALLENGE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const GROUP_CHALLENGE_PATTERN = /^OCTOPUS-GRP(?:-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}){4}$/

const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/)

const verifiedPersonStoredSchema = z.object({
  provider: z.literal('feishu'),
  appId: z.string().min(1),
  tenantId: z.string().min(1),
  family: z.enum(identifierFamilies),
  value: z.string().min(1),
}).strict()

const adminAuthRecordSchema = z.object({
  id: z.literal('bootstrap'),
  tenantId: z.string().min(1),
  bootstrapSecretHash: sha256HexSchema,
  bootstrapExpiresAt: z.iso.datetime(),
  bootstrapConsumedAt: z.iso.datetime().nullable(),
  bootstrapConsumedByTokenId: z.uuid().nullable(),
  authorizedProjects: z.array(z.string().min(1)),
  updatedAt: z.iso.datetime(),
}).strict()

/** Durable single-use bootstrap enrollment state. */
export type AdminAuthRecord = z.infer<typeof adminAuthRecordSchema>

const adminTokenRecordSchema = z.object({
  tokenId: z.uuid(),
  tenantId: z.string().min(1),
  label: z.string().min(1).max(128),
  tokenHash: sha256HexSchema,
  authorizedProjects: z.array(z.string().min(1)),
  createdAt: z.iso.datetime(),
  rotatedFromTokenId: z.uuid().nullable(),
  revokedAt: z.iso.datetime().nullable(),
  revokedReason: z.string().min(1).max(256).nullable(),
}).strict()

/** Durable revocable tenant-scoped admin token record (hash only, never plaintext). */
export type AdminTokenRecord = z.infer<typeof adminTokenRecordSchema>

/** Lifecycle states for one immutable deployment revision. */
export const deploymentRevisionStatusSchema = z.enum([
  'staged',
  'preparing_ingress',
  'ingress_prepared',
  'active',
  'superseded',
  'failed',
])

/** Lifecycle state of a tenant deployment revision. */
export type DeploymentRevisionStatus = z.infer<typeof deploymentRevisionStatusSchema>

/** Durable immutable deployment revision record schema. */
export const deploymentRevisionRecordSchema = z.object({
  revisionId: z.string().min(1),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  uploadRequestId: z.string().min(1),
  manifestDigest: sha256HexSchema,
  manifest: cloudReleaseManifestSchema.nullable(),
  snapshotVersion: z.string().min(1).nullable(),
  snapshotPath: z.string().min(1).nullable(),
  status: deploymentRevisionStatusSchema,
  generation: z.number().int().nonnegative(),
  ingressEnabled: z.boolean(),
  createdAt: z.iso.datetime(),
  activatedAt: z.iso.datetime().nullable(),
  supersededAt: z.iso.datetime().nullable(),
  createdByTokenId: z.string().min(1),
  lastActivationRequestId: z.string().min(1).nullable(),
  lastError: z.string().max(512).nullable(),
}).strict()

/** Durable immutable deployment revision record. */
export type DeploymentRevisionRecord = z.infer<typeof deploymentRevisionRecordSchema>

/** Recipient delivery policy confirmed for a bound Feishu group route. */
export const feishuGroupRecipientPolicySchema = z.enum([
  'dm_only',
  'group_notice_and_dm',
  'approved_snapshot_to_group',
])
/** Confirmed recipient delivery policy for a bound Feishu group route. */
export type FeishuGroupRecipientPolicy = z.infer<typeof feishuGroupRecipientPolicySchema>

/** Durable confirmed Feishu group route record bound to a deployment revision. */
export const boundFeishuGroupRouteSchema = z.object({
  routeId: z.string().min(1),
  tenantId: z.string().min(1),
  /** Feishu organization tenant key captured from the authenticated group binding challenge. */
  feishuTenantId: z.string().min(1).optional(),
  /** Authorized runtime operator ID used when ingress admits bound group deliveries. */
  operatorId: z.string().min(1).optional(),
  appId: z.string().min(1),
  projectCode: z.string().min(1),
  revisionId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  chatId: z.string().min(1),
  botOpenId: z.string().min(1),
  recipientPolicy: feishuGroupRecipientPolicySchema,
  groupReadable: z.boolean(),
  approvers: z.array(cloudAudiencePersonSchema),
  enabled: z.boolean(),
  confirmedByTokenId: z.string().min(1),
  confirmedAt: z.iso.datetime(),
  disabledAt: z.iso.datetime().nullable(),
}).strict()

/** Confirmed bound Feishu group route. */
export type BoundFeishuGroupRoute = z.infer<typeof boundFeishuGroupRouteSchema>

/** Durable record of a server-confirmed Feishu App-ID listener release back to Desktop. */
export const releasedFeishuAppRecordSchema = z.object({
  releasedAt: z.iso.datetime(),
  releaseRequestId: z.string().min(1),
  generation: z.number().int().nonnegative(),
}).strict()

/** Durable record proving a Feishu App ID was released on this tenant. */
export type ReleasedFeishuAppRecord = z.infer<typeof releasedFeishuAppRecordSchema>

/** Live-verified Feishu listener ownership snapshot returned by `CloudDeploymentStore.inspect`. */
export const cloudFeishuListenerSnapshotSchema = z.object({
  verification: z.enum(['verified', 'unreachable']),
  configuredAppId: z.string().min(1).nullable(),
  listenerState: z.enum(['active', 'stopped', 'not_configured', 'unknown']),
  ingressEnabled: z.boolean().nullable(),
  releasedApps: z.record(z.string().min(1), releasedFeishuAppRecordSchema),
}).strict()

/** Live-verified Feishu listener ownership snapshot returned to Desktop admin inspection. */
export type CloudFeishuListenerSnapshot = z.infer<typeof cloudFeishuListenerSnapshotSchema>

const pendingActivationRecordSchema = z.object({
  activationRequestId: z.string().min(1),
  targetRevisionId: z.string().min(1),
  expectedActiveRevisionId: z.string().min(1),
  previousGeneration: z.number().int().nonnegative().optional(),
  targetGeneration: z.number().int().positive(),
  enableIngress: z.boolean(),
  kind: z.enum(['revision_activation', 'group_binding', 'feishu_app_release']).optional(),
  groupRoute: boundFeishuGroupRouteSchema.nullable().optional(),
  groupChallengeId: z.uuid().nullable().optional(),
  releaseFeishuAppId: z.string().min(1).nullable().optional(),
  resumeFeishuAppId: z.string().min(1).nullable().optional(),
  actionName: z.string().min(1).optional(),
  phase: z.enum([
    'preparing_ingress',
    'ingress_prepared',
    'pointer_written',
    'ledger_committed',
    'ingress_committed',
  ]),
  startedAt: z.iso.datetime(),
  preparedAt: z.iso.datetime().nullable(),
  actorTokenId: z.string().min(1),
}).strict()

/** Durable in-flight promotion state used to reconcile crashes across every pointer, ledger, and ingress IPC phase. */
export type PendingActivationRecord = z.infer<typeof pendingActivationRecordSchema>

/** Durable active deployment pointer and generation schema. */
export const activeDeploymentStateSchema = z.object({
  id: z.literal('current'),
  tenantId: z.string().min(1),
  activeRevisionId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  previousRevisionId: z.string().min(1).nullable(),
  previousGeneration: z.number().int().nonnegative().nullable(),
  pendingActivation: pendingActivationRecordSchema.nullable(),
  releasedFeishuApps: z.record(z.string().min(1), releasedFeishuAppRecordSchema).default({}),
  updatedAt: z.iso.datetime(),
}).strict()

/** Durable active deployment pointer and generation state. */
export type ActiveDeploymentState = z.infer<typeof activeDeploymentStateSchema>

/** Lifecycle states for a single-use guided Feishu group binding challenge. */
export const groupBindingChallengeStatusSchema = z.enum([
  'pending',
  'captured',
  'confirmed',
  'cancelled',
  'expired',
])

const groupBindingChallengeRecordSchema = z.object({
  challengeId: z.uuid(),
  tenantId: z.string().min(1),
  appId: z.string().min(1),
  projectCode: z.string().min(1),
  targetRevisionId: z.string().min(1),
  authorizedSender: verifiedPersonStoredSchema,
  codeHash: sha256HexSchema,
  status: groupBindingChallengeStatusSchema,
  expiresAt: z.iso.datetime(),
  capturedChatId: z.string().min(1).nullable(),
  capturedAt: z.iso.datetime().nullable(),
  capturedByEventId: z.string().min(1).nullable(),
  confirmedAt: z.iso.datetime().nullable(),
  createdByTokenId: z.string().min(1),
  createdAt: z.iso.datetime(),
}).strict()

/** Durable single-use guided Feishu group binding challenge record (hash only). */
export type GroupBindingChallengeRecord = z.infer<typeof groupBindingChallengeRecordSchema>

/** Redacted deployment and admin audit entry schema. */
export const cloudAuditLogEntrySchema = z.object({
  seq: z.number().int().positive(),
  at: z.iso.datetime(),
  actorTokenId: z.string().min(1).nullable(),
  action: z.string().min(1).max(128),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1).nullable(),
  revisionId: z.string().min(1).nullable(),
  outcome: z.enum(['ok', 'denied', 'conflict', 'failed']),
  detail: z.string().max(512),
}).strict()

/** Redacted deployment and admin audit entry (never stores secrets, codes, or message text). */
export type CloudAuditLogEntry = z.infer<typeof cloudAuditLogEntrySchema>

/** Durable admission pin binding one admitted delivery key to an immutable deployment revision and snapshot. */
export const pinnedDeliveryRecordSchema = z.object({
  deliveryKey: z.string().min(1),
  taskId: z.string().min(1).optional(),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  revisionId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  snapshotVersion: z.string().min(1).nullable(),
  snapshotPath: z.string().min(1).nullable(),
  groupReadable: z.boolean(),
  routeId: z.string().min(1).nullable().optional(),
  boundGroupChatId: z.string().min(1).nullable().optional(),
  recipientPolicy: feishuGroupRecipientPolicySchema.nullable().optional(),
  /** Exact bound Feishu group route frozen at the pinned generation (null when no group route applied). */
  boundRoute: boundFeishuGroupRouteSchema.nullable().optional(),
  /** Verified requester private DM chat ID pinned for group-originated private result delivery. */
  requesterDmChatId: z.string().min(1).nullable().optional(),
  /** Durable send settlement status for the private result delivery (prevents uncertain auto-replay). */
  resultDeliveryStatus: z.enum(['pending', 'sent', 'unknown']).optional(),
  /** Durable send settlement status for any bounded group status notice. */
  groupNoticeStatus: z.enum(['pending', 'sent', 'unknown']).optional(),
  pinnedAt: z.iso.datetime(),
}).strict()

/** Durable admission pin recorded when a delivery enters execution. */
export type PinnedDeliveryRecord = z.infer<typeof pinnedDeliveryRecordSchema>

/** Durable immutable snapshot of the exact revision, route, and policy active at one deployment generation. */
export const deploymentGenerationRecordSchema = z.object({
  generation: z.number().int().nonnegative(),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  revisionId: z.string().min(1),
  snapshotVersion: z.string().min(1).nullable(),
  snapshotPath: z.string().min(1).nullable(),
  ingressEnabled: z.boolean(),
  routeId: z.string().min(1).nullable(),
  boundGroupChatId: z.string().min(1).nullable(),
  recipientPolicy: feishuGroupRecipientPolicySchema.nullable(),
  groupReadable: z.boolean(),
  boundRoute: boundFeishuGroupRouteSchema.nullable(),
  recordedAt: z.iso.datetime(),
}).strict()

/** Durable immutable generation snapshot retained for delayed admission across multiple promotions. */
export type DeploymentGenerationRecord = z.infer<typeof deploymentGenerationRecordSchema>

/** Redacted public view schema for a group binding challenge (never includes secret code or hash). */
export const redactedGroupBindingChallengeSchema = z.object({
  challengeId: z.uuid(),
  tenantId: z.string().min(1),
  appId: z.string().min(1),
  projectCode: z.string().min(1),
  targetRevisionId: z.string().min(1),
  authorizedSender: verifiedPersonStoredSchema,
  status: groupBindingChallengeStatusSchema,
  expiresAt: z.iso.datetime(),
  capturedChatId: z.string().min(1).nullable(),
  capturedAt: z.iso.datetime().nullable(),
  confirmedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
}).strict()

/** Storage domain definition for tenant-owned deployment state. */
export const cloudDeploymentDomainSpec = defineDomain({
  name: CLOUD_DEPLOYMENT_DOMAIN_NAME,
  version: CLOUD_DEPLOYMENT_SCHEMA_VERSION,
  tables: {
    admin_auth: domainTable<string, AdminAuthRecord>(adminAuthRecordSchema),
    admin_tokens: domainTable<string, AdminTokenRecord>(adminTokenRecordSchema),
    revisions: domainTable<string, DeploymentRevisionRecord>(deploymentRevisionRecordSchema),
    active_state: domainTable<string, ActiveDeploymentState>(activeDeploymentStateSchema),
    generations: domainTable<string, DeploymentGenerationRecord>(deploymentGenerationRecordSchema),
    group_challenges: domainTable<string, GroupBindingChallengeRecord>(groupBindingChallengeRecordSchema),
    feishu_routes: domainTable<string, BoundFeishuGroupRoute>(boundFeishuGroupRouteSchema),
    audit_log: domainTable<string, CloudAuditLogEntry>(cloudAuditLogEntrySchema),
    pinned_deliveries: domainTable<string, PinnedDeliveryRecord>(pinnedDeliveryRecordSchema),
  },
})

/** Closed error codes thrown by `CloudDeploymentStore`. */
export type CloudDeploymentErrorCode =
  | 'BOOTSTRAP_INVALID'
  | 'BOOTSTRAP_EXPIRED'
  | 'BOOTSTRAP_USED'
  | 'INVALID_ADMIN_CREDENTIAL'
  | 'ADMIN_TOKEN_REVOKED'
  | 'TENANT_MISMATCH'
  | 'PROJECT_NOT_AUTHORIZED'
  | 'MANIFEST_VALIDATION_FAILED'
  | 'UPLOAD_REQUEST_CONFLICT'
  | 'REVISION_NOT_FOUND'
  | 'REVISION_NOT_ACTIVE'
  | 'REVISION_NOT_ROLLBACK_ELIGIBLE'
  | 'CAS_CONFLICT'
  | 'INGRESS_PREPARE_FAILED'
  | 'ACTIVATION_IN_PROGRESS'
  | 'UNKNOWN_GENERATION'
  | 'CHALLENGE_NOT_FOUND'
  | 'CHALLENGE_INVALID_STATE'
  | 'CHALLENGE_EXPIRED'
  | 'APPROVER_REQUIRED'
  | 'GRANT_REVOKED'

/** Typed operational error carrying a closed code, HTTP status, and optional validation report. */
export class CloudDeploymentError extends Error {
  /**
   * @param code - Closed machine-readable error code.
   * @param statusCode - HTTP status code for the admin TLS API.
   * @param message - Safe non-secret diagnostic message.
   * @param details - Optional structured details such as a validation report or current active revision ID.
   */
  constructor(
    readonly code: CloudDeploymentErrorCode,
    readonly statusCode: number,
    message: string,
    readonly details?: {
      readonly validation?: CloudReleaseValidationReport | undefined
      readonly currentActiveRevisionId?: string | undefined
      readonly currentGeneration?: number | undefined
    },
  ) {
    super(message)
    this.name = 'CloudDeploymentError'
  }
}

/** Command sent from the tenant runtime to ingress to durably stage candidate route/generation state. */
export interface IngressRoutePrepareCommand {
  readonly requestId: string
  readonly tenantId: string
  readonly revisionId: string
  readonly generation: number
  readonly projectCode: string
  readonly ingressEnabled: boolean
  readonly groupRoute: BoundFeishuGroupRoute | null
  readonly releaseFeishuAppId?: string | null | undefined
  readonly resumeFeishuAppId?: string | null | undefined
}

/** Command sent from the tenant runtime to ingress after CAS promotion completes. */
export interface IngressRouteCommitCommand {
  readonly requestId: string
  readonly tenantId: string
  readonly revisionId: string
  readonly generation: number
  readonly previousGeneration: number | null
  readonly ingressEnabled: boolean
  readonly groupRoute: BoundFeishuGroupRoute | null
  readonly releaseFeishuAppId?: string | null | undefined
  readonly resumeFeishuAppId?: string | null | undefined
}

/** Live ingress Feishu listener status reported over route coordination IPC. */
export interface IngressFeishuListenerStatus {
  readonly configuredAppId: string | null
  readonly listenerState: 'active' | 'stopped' | 'not_configured'
  readonly activeIngressEnabled: boolean
  readonly activeGroupRouteChatId: string | null
  readonly releasedApps: Readonly<Record<string, { readonly releasedAt: string; readonly releaseRequestId: string }>>
}

/**
 * Authenticated, idempotent ingress coordination port used by `CloudDeploymentStore`
 * during guarded promotion, rollback, crash reconciliation, group route activation,
 * and server-confirmed Feishu App-ID listener release.
 */
export interface IngressRouteCoordinator {
  /** Durably stage the candidate route/generation at ingress while ingress continues serving the active revision. */
  prepareRoute(command: IngressRoutePrepareCommand): Promise<{ readonly prepared: true; readonly generation: number }>
  /** Promote the previously acknowledged generation on ingress while retaining prior generations for in-flight work. */
  commitRoute(command: IngressRouteCommitCommand): Promise<{
    readonly committed: true
    readonly activeGeneration: number
    readonly listenerStopped?: boolean | undefined
  }>
  /** Query durable ingress preparation/commit state for a request ID when reconciling after a restart. */
  inspectRequest(requestId: string): Promise<{
    readonly prepared: boolean
    readonly committed: boolean
    readonly generation?: number | undefined
  }>
  /** Query live Feishu listener state and durable release flags from ingress. */
  inspectListenerStatus?(tenantId: string): Promise<IngressFeishuListenerStatus>
  /** Clear a durable release flag and resume a suspended Feishu listener for an explicitly re-bound App ID. */
  resumeFeishuApp?(tenantId: string, appId: string): Promise<{ readonly resumed: true }>
}

/** Redacted public view of a group binding challenge (never includes secret code or hash). */
export interface RedactedGroupBindingChallenge {
  readonly challengeId: string
  readonly tenantId: string
  readonly appId: string
  readonly projectCode: string
  readonly targetRevisionId: string
  readonly authorizedSender: VerifiedPerson
  readonly status: GroupBindingChallengeRecord['status']
  readonly expiresAt: string
  readonly capturedChatId: string | null
  readonly capturedAt: string | null
  readonly confirmedAt: string | null
  readonly createdAt: string
}

/** Seed metadata captured from existing static profile configuration on first boot. */
export interface InitialDeploymentSeed {
  readonly projectCode: string
  readonly snapshotVersion?: string | undefined
  readonly snapshotPath?: string | undefined
  readonly ingressEnabled?: boolean | undefined
  readonly manifestDigest?: string | undefined
}

/** Options controlling `CloudDeploymentStore.open`. */
export interface CloudDeploymentStoreOptions {
  /** Durable tenant storage domain (`im_cloud_deployment`). */
  readonly domain: Domain<typeof cloudDeploymentDomainSpec>
  /** Tenant runtime private state directory (used for private upload staging). */
  readonly stateDirectory: string
  /** Project snapshot publish root (immutable `versions/<vN>` directories + `current`). */
  readonly publishRoot: string
  /** Dynamic getter for live Linux capability inventory (installed tools/skills, model routes, credentials, grants). */
  readonly getInventory: () => LinuxCapabilityInventory
  /** Initial expiring single-use bootstrap secret provisioned at install (optional if already enrolled). */
  readonly bootstrap?: {
    readonly secret: string
    readonly expiresAt: string
    readonly authorizedProjects: readonly string[]
  } | undefined
  /** Initial profile settings seeded as `rev-0` when no deployment revision exists yet. */
  readonly initialSeed: InitialDeploymentSeed
  /** Optional default authorized operator ID stamped onto confirmed Feishu group routes. */
  readonly defaultOperatorId?: string | undefined
  /** Optional ingress coordinator bridging durable route preparation/commit over local IPC. */
  readonly ingressCoordinator?: IngressRouteCoordinator | undefined
  /** Optional grant/revocation verifier invoked during rollback and group challenge consumption. */
  readonly verifyActiveGrants?: ((
    projectCode: string,
    actor?: VerifiedPerson,
  ) => Promise<{ readonly ok: boolean; readonly reason?: string | undefined }>) | undefined
  /** Optional observer called after active revision or bound group route changes (promotion, rollback, binding, reconciliation). */
  readonly onActiveRevisionChanged?: ((state: ActiveDeploymentState, revision: DeploymentRevisionRecord) => void) | undefined
  /** Optional deterministic clock for tests. */
  readonly now?: (() => number) | undefined
}

/** Authenticated admin principal derived from a valid revocable bearer token. */
export interface AuthenticatedAdmin {
  readonly tokenId: string
  readonly tenantId: string
  readonly label: string
  readonly authorizedProjects: readonly string[]
}

/** Staged file payload supplied to `stageRevision`. */
export interface StagedFileInput {
  readonly relativePath: string
  readonly content: Buffer
}

/** Optional crash-injection hooks used strictly by Milestone B recovery tests. */
export interface ActivationTestHooks {
  /** Invoked immediately after ingress acknowledges durable prepare and before CAS promotion commits. */
  readonly onAfterPrepareBeforeCommit?: (() => Promise<void> | void) | undefined
  /** Invoked immediately after writing the snapshot current pointer and before committing SQLite ledger rows. */
  readonly onAfterPointerBeforeLedger?: (() => Promise<void> | void) | undefined
  /** Invoked immediately after committing SQLite ledger rows and before calling ingress commitRoute. */
  readonly onAfterLedgerBeforeIngressCommit?: (() => Promise<void> | void) | undefined
  /** Invoked immediately after ingress commitRoute succeeds and before clearing pendingActivation. */
  readonly onAfterIngressCommitBeforeClear?: (() => Promise<void> | void) | undefined
}

/** Resolved immutable execution policy derived from a pinned published cloud revision. */
export interface PinnedManifestExecution {
  readonly pin: PinnedDeliveryRecord
  readonly revisionId: string
  readonly generation: number
  readonly projectCode: string
  readonly revision: DeploymentRevisionRecord
  readonly manifest: CloudReleaseManifest
  readonly boundRoute: BoundFeishuGroupRoute | null
  readonly leadSeat: CloudReleaseSeat
  readonly seatMap: ReadonlyMap<string, CloudReleaseSeat>
  readonly leadAllowedTools: ReadonlySet<string>
  readonly seatAllowedTools: ReadonlyMap<string, ReadonlySet<string>>
  readonly snapshotVersion: string
  readonly snapshotPath: string
  readonly allowedFiles: readonly string[]
  readonly groupReadable: boolean
  readonly groupReadableFiles: readonly string[]
  readonly dmMode: 'verified_grant_only' | 'disabled'
  readonly recipientPolicy: FeishuGroupRecipientPolicy
  readonly approvers: readonly CloudAudiencePerson[]
  readonly readers: readonly CloudAudiencePerson[]
}

/**
 * Compute the exact least-privilege tool allowlist for one published release seat,
 * intersecting its declared tools with the pilot ceiling and subtracting disallowed tools.
 *
 * @param seat - Published seat specification from a verified release manifest.
 * @param role - Execution role (`private`, `team-lead`, or `team-seat`).
 * @returns Effective tool allowlist for that seat.
 */
export function resolvePublishedSeatAllowedTools(
  seat: CloudReleaseSeat,
  role: 'private' | 'team-lead' | 'team-seat',
): ReadonlySet<string> {
  const ceiling: readonly string[] = role === 'team-seat'
    ? TEAM_SEAT_PILOT_TOOLS
    : role === 'team-lead'
      ? TEAM_LEAD_PILOT_TOOLS
      : PRIVATE_PILOT_TOOLS
  const disallowed = new Set(seat.disallowedTools ?? [])
  const base = seat.requiredTools.length > 0
    ? seat.requiredTools.filter(tool => ceiling.includes(tool))
    : [...ceiling]
  return new Set(base.filter(tool => !disallowed.has(tool)))
}

/**
 * Sole-writer tenant deployment store owning bootstrap enrollment, revocable admin tokens,
 * private file staging, immutable snapshot revisions, CAS-guarded promotion, crash reconciliation,
 * rollback, guided Feishu group binding, and redacted audit logging.
 */
export class CloudDeploymentStore {
  private readonly adminAuth: KvTable<string, AdminAuthRecord>
  private readonly adminTokens: KvTable<string, AdminTokenRecord>
  private readonly revisions: KvTable<string, DeploymentRevisionRecord>
  private readonly activeState: KvTable<string, ActiveDeploymentState>
  private readonly generations: KvTable<string, DeploymentGenerationRecord>
  private readonly groupChallenges: KvTable<string, GroupBindingChallengeRecord>
  private readonly feishuRoutes: KvTable<string, BoundFeishuGroupRoute>
  private readonly auditLog: KvTable<string, CloudAuditLogEntry>
  private readonly pinnedDeliveries: KvTable<string, PinnedDeliveryRecord>
  private readonly stateDirectory: string
  private readonly publishRoot: string
  private readonly defaultOperatorId: string | undefined
  private readonly getInventory: () => LinuxCapabilityInventory
  private readonly now: () => number
  private readonly verifyActiveGrants: CloudDeploymentStoreOptions['verifyActiveGrants']
  private readonly onActiveRevisionChanged: CloudDeploymentStoreOptions['onActiveRevisionChanged']
  private ingressCoordinator: IngressRouteCoordinator | undefined
  private chain: Promise<unknown> = Promise.resolve()

  private constructor(options: CloudDeploymentStoreOptions) {
    this.adminAuth = options.domain.table('admin_auth')
    this.adminTokens = options.domain.table('admin_tokens')
    this.revisions = options.domain.table('revisions')
    this.activeState = options.domain.table('active_state')
    this.generations = options.domain.table('generations')
    this.groupChallenges = options.domain.table('group_challenges')
    this.feishuRoutes = options.domain.table('feishu_routes')
    this.auditLog = options.domain.table('audit_log')
    this.pinnedDeliveries = options.domain.table('pinned_deliveries')
    this.stateDirectory = options.stateDirectory
    this.publishRoot = options.publishRoot
    this.defaultOperatorId = options.defaultOperatorId
    this.getInventory = options.getInventory
    this.ingressCoordinator = options.ingressCoordinator
    this.verifyActiveGrants = options.verifyActiveGrants
    this.onActiveRevisionChanged = options.onActiveRevisionChanged
    this.now = options.now ?? Date.now
  }

  /**
   * Open the tenant deployment store, seed `rev-0` on first boot, initialize bootstrap auth if supplied,
   * and expire stale group challenges.
   *
   * @param options - Storage domain, directories, inventory provider, bootstrap secret, and initial seed.
   * @returns Ready `CloudDeploymentStore`.
   */
  static async open(options: CloudDeploymentStoreOptions): Promise<CloudDeploymentStore> {
    const store = new CloudDeploymentStore(options)
    await store.initialize(options.bootstrap, options.initialSeed)
    return store
  }

  /**
   * Attach or replace the ingress route coordinator (for example after IPC wiring initializes).
   *
   * @param coordinator - Authenticated ingress route coordinator.
   */
  setIngressCoordinator(coordinator: IngressRouteCoordinator | undefined): void {
    this.ingressCoordinator = coordinator
  }

  /**
   * Read the project snapshot publish root owned by this deployment store.
   *
   * @returns Absolute publish root directory containing `versions/` and `drafts/`.
   */
  getPublishRoot(): string {
    return this.publishRoot
  }

  /**
   * Read the currently enabled bound Feishu group route for a project (or the active project when omitted).
   *
   * @param projectCode - Optional project code filter.
   * @returns Active enabled Feishu group route, or null when absent.
   */
  activeBoundGroupRoute(projectCode?: string): BoundFeishuGroupRoute | null {
    const targetProject = projectCode ?? this.currentActiveRevision().projectCode
    return this.activeRouteForProject(targetProject)
  }

  /**
   * Return the current Linux capability inventory advertised before enrollment and used for validation.
   *
   * @returns Validated live capability inventory.
   */
  capabilities(): LinuxCapabilityInventory {
    return this.getInventory()
  }

  /**
   * Read the current active deployment state synchronously for admission-time revision pinning.
   *
   * @returns Active deployment state (`activeRevisionId`, `generation`, `previousRevisionId`).
   */
  currentActiveState(): ActiveDeploymentState {
    const current = this.activeState.get('current')
    if (!current) throw new Error('Cloud deployment store is not initialized')
    return current
  }

  /**
   * Read one revision record by ID synchronously.
   *
   * @param revisionId - Revision identifier.
   * @returns Stored revision record or undefined.
   */
  getRevision(revisionId: string): DeploymentRevisionRecord | undefined {
    return this.revisions.get(revisionId)
  }

  /**
   * Read the active revision record synchronously for admission-time resolution.
   *
   * @returns Active revision record.
   */
  currentActiveRevision(): DeploymentRevisionRecord {
    const active = this.currentActiveState()
    const rev = this.revisions.get(active.activeRevisionId)
    if (!rev) throw new Error(`Active deployment revision '${active.activeRevisionId}' is missing`)
    return rev
  }

  /**
   * List all stored Feishu group routes for this tenant (active and disabled).
   *
   * @returns All stored bound Feishu group routes.
   */
  listBoundGroupRoutes(): readonly BoundFeishuGroupRoute[] {
    return tableValues(this.feishuRoutes)
  }

  /**
   * Read the durable immutable generation record for one deployment generation synchronously.
   *
   * @param generation - Deployment generation number.
   * @returns Stored generation snapshot, or undefined when unknown.
   */
  getGenerationRecord(generation: number): DeploymentGenerationRecord | undefined {
    return this.generations.get(String(generation))
  }

  /**
   * Look up a deployment revision matching `(projectCode, snapshotVersion)` synchronously.
   *
   * @param projectCode - Project code.
   * @param snapshotVersion - Snapshot version identifier (e.g. `v1`).
   * @returns Matching deployment revision record, or undefined.
   */
  findRevisionBySnapshotVersion(projectCode: string, snapshotVersion: string): DeploymentRevisionRecord | undefined {
    for (const revision of tableValues(this.revisions)) {
      if (revision.projectCode === projectCode && revision.snapshotVersion === snapshotVersion) {
        return revision
      }
    }
    return undefined
  }

  /**
   * Atomically pin an admitted delivery to either its explicitly carried generation (preserved across
   * multiple promotions until settlement) or the current active deployment generation. Denies any
   * unknown generation without remapping to the active revision. Repeated calls for the same
   * `deliveryKey` return the already-pinned immutable record without moving it to another generation.
   *
   * @param deliveryKey - Canonical ingress delivery key.
   * @param requestedGeneration - Optional deployment generation carried by ingress at admission.
   * @param options - Optional admission metadata such as the verified requester DM chat ID.
   * @returns Durable admission pin binding this delivery to one immutable revision, snapshot, and route policy.
   */
  pinDeliveryForAdmission(
    deliveryKey: string,
    requestedGeneration?: number,
    options?: { readonly requesterDmChatId?: string | undefined },
  ): Promise<PinnedDeliveryRecord> {
    return this.mutate(async () => {
      const existing = this.pinnedDeliveries.get(deliveryKey)
      if (existing) {
        if (requestedGeneration !== undefined && existing.generation !== requestedGeneration) {
          throw new CloudDeploymentError(
            'UNKNOWN_GENERATION',
            409,
            `Delivery '${deliveryKey}' is already pinned to generation ${existing.generation}; cannot remap to generation ${requestedGeneration}`,
            {
              currentActiveRevisionId: this.currentActiveState().activeRevisionId,
              currentGeneration: this.currentActiveState().generation,
            },
          )
        }
        if (
          options?.requesterDmChatId !== undefined
          && (existing.requesterDmChatId === undefined || existing.requesterDmChatId === null)
        ) {
          const updated: PinnedDeliveryRecord = { ...existing, requesterDmChatId: options.requesterDmChatId }
          await this.pinnedDeliveries.put(deliveryKey, updated)
          return updated
        }
        return existing
      }
      const active = this.currentActiveState()
      const targetSnapshot = this.resolveGenerationForAdmission(active, requestedGeneration)
      const revision = this.revisions.get(targetSnapshot.revisionId)
      if (!revision) {
        throw new Error(`Deployment revision '${targetSnapshot.revisionId}' is missing during admission`)
      }
      const route = targetSnapshot.boundRoute
      const recipientPolicy = targetSnapshot.recipientPolicy
        ?? route?.recipientPolicy
        ?? revision.manifest?.desiredAudience.groupDeliveryPolicy
        ?? null
      const groupReadable = targetSnapshot.groupReadable
      const record: PinnedDeliveryRecord = {
        deliveryKey,
        taskId: deterministicPublishedTaskId(deliveryKey),
        tenantId: revision.tenantId,
        projectCode: revision.projectCode,
        revisionId: revision.revisionId,
        generation: targetSnapshot.generation,
        snapshotVersion: targetSnapshot.snapshotVersion,
        snapshotPath: targetSnapshot.snapshotPath,
        groupReadable,
        routeId: targetSnapshot.routeId,
        boundGroupChatId: targetSnapshot.boundGroupChatId,
        recipientPolicy,
        boundRoute: route,
        requesterDmChatId: options?.requesterDmChatId ?? null,
        resultDeliveryStatus: 'pending',
        groupNoticeStatus: 'pending',
        pinnedAt: this.nowIso(),
      }
      await this.pinnedDeliveries.put(deliveryKey, record)
      return record
    })
  }

  /**
   * Look up the immutable revision pin recorded when a delivery was admitted.
   *
   * @param deliveryKey - Canonical ingress delivery key.
   * @returns Pinned delivery record or undefined.
   */
  getPinnedDelivery(deliveryKey: string): PinnedDeliveryRecord | undefined {
    return this.pinnedDeliveries.get(deliveryKey)
  }

  /**
   * List all durable pinned delivery records for this tenant synchronously.
   *
   * @returns Array of pinned delivery records.
   */
  listPinnedDeliveries(): readonly PinnedDeliveryRecord[] {
    return tableValues(this.pinnedDeliveries)
  }

  /**
   * Look up a pinned delivery by its publication task ID or raw delivery key synchronously.
   *
   * @param taskId - Published task identifier (`pubtask-...`) or canonical delivery key.
   * @returns Matching pinned delivery record, or undefined.
   */
  findPinnedDeliveryByTaskId(taskId: string): PinnedDeliveryRecord | undefined {
    const direct = this.pinnedDeliveries.get(taskId)
    if (direct !== undefined) return direct
    for (const pin of tableValues(this.pinnedDeliveries)) {
      if (pin.taskId === taskId) return pin
    }
    return undefined
  }

  /**
   * Persist the verified requester DM chat ID onto an existing pinned delivery when first resolved.
   *
   * @param deliveryKey - Canonical ingress delivery key.
   * @param dmChatId - Verified private DM chat ID for the requester.
   * @returns Updated pinned delivery record, or undefined if absent.
   */
  attachPinnedRequesterDmChat(deliveryKey: string, dmChatId: string): Promise<PinnedDeliveryRecord | undefined> {
    return this.mutate(async () => {
      const existing = this.pinnedDeliveries.get(deliveryKey)
      if (!existing) return undefined
      if (existing.requesterDmChatId === dmChatId) return existing
      const updated: PinnedDeliveryRecord = { ...existing, requesterDmChatId: dmChatId }
      await this.pinnedDeliveries.put(deliveryKey, updated)
      return updated
    })
  }

  /**
   * Durably record the outbound platform settlement outcome (`confirmed` or `lost`) for a pinned
   * published delivery so held uncertain sends survive reconnects and restarts without auto-replay.
   *
   * @param deliveryKey - Canonical ingress delivery key.
   * @param purpose - Whether settling the primary result delivery or a bounded group notice.
   * @param outcome - Confirmed platform delivery or lost/uncertain outcome.
   * @returns Updated pinned delivery record, or undefined when the delivery is not pinned.
   */
  recordPinnedDeliveryOutcome(
    deliveryKey: string,
    purpose: 'result' | 'group_notice',
    outcome: 'confirmed' | 'lost',
  ): Promise<PinnedDeliveryRecord | undefined> {
    return this.mutate(async () => {
      const existing = this.pinnedDeliveries.get(deliveryKey)
      if (!existing) return undefined
      const status = outcome === 'lost' ? 'unknown' : 'sent'
      const updated: PinnedDeliveryRecord = purpose === 'group_notice'
        ? { ...existing, groupNoticeStatus: status }
        : { ...existing, resultDeliveryStatus: status }
      await this.pinnedDeliveries.put(deliveryKey, updated)
      return updated
    })
  }

  /**
   * Resolve the complete immutable manifest execution policy (prompt, model/seat routes, tool allowlists,
   * snapshot files, and recipient policy) for a pinned delivery. Returns `undefined` for seeded `rev-0`
   * deliveries that have no published manifest.
   *
   * @param pin - Durable delivery pin created at admission time.
   * @returns Resolved published execution policy, or undefined when the pinned revision has no manifest.
   */
  resolvePinnedExecution(pin: PinnedDeliveryRecord): PinnedManifestExecution | undefined {
    const revision = this.revisions.get(pin.revisionId)
    if (!revision || revision.manifest === null) return undefined
    if (revision.snapshotVersion === null || revision.snapshotPath === null) {
      throw new Error(`Published revision '${revision.revisionId}' is missing its immutable snapshot directory`)
    }
    const manifest = revision.manifest
    const leadSeat = manifest.seats.find(seat => seat.role === 'lead') ?? manifest.seats[0]
    if (!leadSeat) {
      throw new Error(`Published revision '${revision.revisionId}' contains no seats`)
    }
    const isTeam = manifest.dispatchTarget.kind === 'standing_team'
    const seatMap = new Map<string, CloudReleaseSeat>()
    const seatAllowedTools = new Map<string, ReadonlySet<string>>()
    for (const seat of manifest.seats) {
      if (seat.role === 'seat') {
        seatMap.set(seat.seatId, seat)
        seatAllowedTools.set(seat.seatId, resolvePublishedSeatAllowedTools(seat, 'team-seat'))
      }
    }
    const leadAllowedTools = resolvePublishedSeatAllowedTools(leadSeat, isTeam ? 'team-lead' : 'private')
    const generationRecord = this.generations.get(String(pin.generation))
    const boundRoute = pin.boundRoute !== undefined
      ? pin.boundRoute
      : (generationRecord !== undefined
        ? generationRecord.boundRoute
        : (pin.routeId !== undefined && pin.routeId !== null ? this.feishuRoutes.get(pin.routeId) ?? null : null))
    const recipientPolicy = pin.recipientPolicy ?? boundRoute?.recipientPolicy ?? manifest.desiredAudience.groupDeliveryPolicy
    const groupReadable = pin.groupReadable
    const allowedFiles = manifest.files.map(file => file.relativePath)
    const groupReadableFiles = manifest.files.filter(file => file.groupReadable).map(file => file.relativePath)
    // Published revisions govern group publication approvers solely from the release manifest.
    const approvers = manifest.desiredAudience.approvers
    return {
      pin,
      revisionId: pin.revisionId,
      generation: pin.generation,
      projectCode: pin.projectCode,
      revision,
      manifest,
      boundRoute,
      leadSeat,
      seatMap,
      leadAllowedTools,
      seatAllowedTools,
      snapshotVersion: revision.snapshotVersion,
      snapshotPath: revision.snapshotPath,
      allowedFiles,
      groupReadable,
      groupReadableFiles,
      dmMode: manifest.desiredAudience.dmMode,
      recipientPolicy,
      approvers,
      readers: manifest.desiredAudience.readers,
    }
  }

  /**
   * Reissue a fresh expiring single-use bootstrap secret for operator-local recovery.
   * Existing non-revoked tokens remain valid unless explicitly revoked.
   *
   * @param secret - New single-use bootstrap secret.
   * @param expiresAt - ISO-8601 expiry timestamp.
   * @param authorizedProjects - Projects granted to the next enrolled admin credential.
   * @returns Completion once persisted and audited.
   */
  reissueBootstrapSecret(secret: string, expiresAt: string, authorizedProjects: readonly string[]): Promise<void> {
    return this.mutate(async () => {
      if (secret.trim().length < 16) throw new Error('Bootstrap secret must be at least 16 characters')
      const tenantId = this.getInventory().tenantId
      await this.adminAuth.put('bootstrap', {
        id: 'bootstrap',
        tenantId,
        bootstrapSecretHash: sha256Hex(secret),
        bootstrapExpiresAt: expiresAt,
        bootstrapConsumedAt: null,
        bootstrapConsumedByTokenId: null,
        authorizedProjects: [...authorizedProjects],
        updatedAt: this.nowIso(),
      })
      await this.appendAudit({
        actorTokenId: null,
        action: 'bootstrap_reissued',
        tenantId,
        projectCode: null,
        revisionId: null,
        outcome: 'ok',
        detail: `Reissued expiring bootstrap secret for ${authorizedProjects.length} project(s)`,
      })
    })
  }

  /**
   * Exchange the single-use expiring bootstrap secret for a revocable, tenant-scoped admin bearer credential.
   *
   * @param input - Bootstrap secret and administrator device label.
   * @returns Newly minted token ID, bearer secret (returned once), tenant ID, and authorized projects.
   */
  enrollAdmin(input: {
    readonly bootstrapSecret: string
    readonly label: string
  }): Promise<{
    readonly tokenId: string
    readonly adminToken: string
    readonly tenantId: string
    readonly authorizedProjects: readonly string[]
  }> {
    return this.mutate(async () => {
      const tenantId = this.getInventory().tenantId
      const auth = this.adminAuth.get('bootstrap')
      if (!auth) {
        await this.appendAudit({
          actorTokenId: null, action: 'admin_enroll', tenantId, projectCode: null, revisionId: null,
          outcome: 'denied', detail: 'Bootstrap secret is not provisioned',
        })
        throw new CloudDeploymentError('BOOTSTRAP_INVALID', 401, 'Bootstrap enrollment is not provisioned on this server')
      }
      if (auth.bootstrapConsumedAt !== null) {
        await this.appendAudit({
          actorTokenId: null, action: 'admin_enroll', tenantId, projectCode: null, revisionId: null,
          outcome: 'denied', detail: 'Rejected replay of consumed bootstrap secret',
        })
        throw new CloudDeploymentError('BOOTSTRAP_USED', 401, 'Bootstrap secret was already used; ask the host operator to issue a recovery secret')
      }
      const expiresMs = Date.parse(auth.bootstrapExpiresAt)
      if (!Number.isFinite(expiresMs) || this.now() >= expiresMs) {
        await this.appendAudit({
          actorTokenId: null, action: 'admin_enroll', tenantId, projectCode: null, revisionId: null,
          outcome: 'denied', detail: 'Rejected expired bootstrap secret',
        })
        throw new CloudDeploymentError('BOOTSTRAP_EXPIRED', 401, 'Bootstrap secret has expired; ask the host operator to issue a new secret')
      }
      if (!constantTimeHexEqual(sha256Hex(input.bootstrapSecret), auth.bootstrapSecretHash)) {
        await this.appendAudit({
          actorTokenId: null, action: 'admin_enroll', tenantId, projectCode: null, revisionId: null,
          outcome: 'denied', detail: 'Rejected invalid bootstrap secret',
        })
        throw new CloudDeploymentError('BOOTSTRAP_INVALID', 401, 'Bootstrap secret is invalid')
      }

      const tokenId = randomUUID()
      const secretPart = randomBytes(32).toString('base64url')
      const adminToken = `dsh-adm.${tokenId}.${secretPart}`
      const nowIso = this.nowIso()
      await this.adminTokens.put(tokenId, {
        tokenId,
        tenantId: auth.tenantId,
        label: input.label.trim() || 'Octopus Desktop Admin',
        tokenHash: sha256Hex(secretPart),
        authorizedProjects: [...auth.authorizedProjects],
        createdAt: nowIso,
        rotatedFromTokenId: null,
        revokedAt: null,
        revokedReason: null,
      })
      await this.adminAuth.put('bootstrap', {
        ...auth,
        bootstrapConsumedAt: nowIso,
        bootstrapConsumedByTokenId: tokenId,
        updatedAt: nowIso,
      })
      await this.appendAudit({
        actorTokenId: tokenId, action: 'admin_enroll', tenantId: auth.tenantId, projectCode: null, revisionId: null,
        outcome: 'ok', detail: 'Admin credential enrolled via single-use bootstrap secret',
      })
      return {
        tokenId,
        adminToken,
        tenantId: auth.tenantId,
        authorizedProjects: [...auth.authorizedProjects],
      }
    })
  }

  /**
   * Authenticate a presented admin bearer credential (`dsh-adm.<tokenId>.<secret>`).
   * Rejects participant room tokens, malformed tokens, unknown tokens, and revoked tokens.
   *
   * @param bearerToken - Raw token string without the `Bearer ` prefix.
   * @returns Authenticated tenant-scoped admin principal.
   */
  authenticateAdminToken(bearerToken: string): AuthenticatedAdmin {
    const match = /^dsh-adm\.([0-9a-f-]{36})\.([a-zA-Z0-9_-]{24,256})$/.exec(bearerToken.trim())
    if (!match?.[1] || !match[2] || !z.uuid().safeParse(match[1]).success) {
      throw new CloudDeploymentError('INVALID_ADMIN_CREDENTIAL', 401, 'Valid tenant admin credential is required')
    }
    const tokenId = match[1]
    const secretPart = match[2]
    const record = this.adminTokens.get(tokenId)
    if (!record) {
      throw new CloudDeploymentError('INVALID_ADMIN_CREDENTIAL', 401, 'Admin credential is not recognized')
    }
    if (record.revokedAt !== null) {
      throw new CloudDeploymentError('ADMIN_TOKEN_REVOKED', 401, 'Admin credential has been revoked')
    }
    if (!constantTimeHexEqual(sha256Hex(secretPart), record.tokenHash)) {
      throw new CloudDeploymentError('INVALID_ADMIN_CREDENTIAL', 401, 'Admin credential is invalid')
    }
    const expectedTenant = this.getInventory().tenantId
    if (record.tenantId !== expectedTenant) {
      throw new CloudDeploymentError('TENANT_MISMATCH', 403, 'Admin credential belongs to a different tenant')
    }
    return {
      tokenId: record.tokenId,
      tenantId: record.tenantId,
      label: record.label,
      authorizedProjects: [...record.authorizedProjects],
    }
  }

  /**
   * Rotate an active admin token, issuing a fresh bearer secret and revoking the superseded token.
   *
   * @param actor - Authenticated admin requesting rotation.
   * @param label - Optional replacement label.
   * @returns New token ID and one-time bearer secret.
   */
  rotateAdminToken(actor: AuthenticatedAdmin, label?: string): Promise<{
    readonly tokenId: string
    readonly adminToken: string
    readonly rotatedFromTokenId: string
  }> {
    return this.mutate(async () => {
      const existing = this.adminTokens.get(actor.tokenId)
      if (!existing || existing.revokedAt !== null) {
        throw new CloudDeploymentError('ADMIN_TOKEN_REVOKED', 401, 'Admin credential is no longer active')
      }
      const nextTokenId = randomUUID()
      const secretPart = randomBytes(32).toString('base64url')
      const adminToken = `dsh-adm.${nextTokenId}.${secretPart}`
      const nowIso = this.nowIso()
      await this.adminTokens.put(nextTokenId, {
        tokenId: nextTokenId,
        tenantId: existing.tenantId,
        label: label?.trim() || existing.label,
        tokenHash: sha256Hex(secretPart),
        authorizedProjects: [...existing.authorizedProjects],
        createdAt: nowIso,
        rotatedFromTokenId: existing.tokenId,
        revokedAt: null,
        revokedReason: null,
      })
      await this.adminTokens.put(existing.tokenId, {
        ...existing,
        revokedAt: nowIso,
        revokedReason: 'rotated',
      })
      await this.appendAudit({
        actorTokenId: nextTokenId, action: 'admin_token_rotate', tenantId: existing.tenantId,
        projectCode: null, revisionId: null, outcome: 'ok',
        detail: `Rotated admin token from ${existing.tokenId} to ${nextTokenId}`,
      })
      return { tokenId: nextTokenId, adminToken, rotatedFromTokenId: existing.tokenId }
    })
  }

  /**
   * Explicitly revoke an admin token; revocations persist independently of deployment rollback.
   *
   * @param tokenId - Token ID to revoke.
   * @param reason - Redacted revocation reason.
   * @returns Completion once persisted and audited.
   */
  revokeAdminToken(tokenId: string, reason: string = 'operator_revoked'): Promise<void> {
    return this.mutate(async () => {
      const existing = this.adminTokens.get(tokenId)
      if (!existing) throw new CloudDeploymentError('INVALID_ADMIN_CREDENTIAL', 404, 'Admin token not found')
      if (existing.revokedAt !== null) return
      await this.adminTokens.put(tokenId, {
        ...existing,
        revokedAt: this.nowIso(),
        revokedReason: reason.slice(0, 256),
      })
      await this.appendAudit({
        actorTokenId: null, action: 'admin_token_revoke', tenantId: existing.tenantId,
        projectCode: null, revisionId: null, outcome: 'ok',
        detail: `Revoked admin token ${tokenId} (${reason.slice(0, 64)})`,
      })
    })
  }

  /**
   * Independently validate a portable release manifest against Linux's live inventory and admin authorization
   * without mutating any revision or filesystem state.
   *
   * @param actor - Authenticated tenant admin.
   * @param manifest - Portable release manifest received from Desktop.
   * @returns Structured Linux validation report.
   */
  validateManifest(actor: AuthenticatedAdmin, manifest: CloudReleaseManifest): Promise<CloudReleaseValidationReport> {
    return this.mutate(async () => {
      this.assertTenantAndProject(actor, manifest.tenantId, manifest.projectCode)
      const report = validateCloudReleaseManifest(manifest, {
        checkedBy: 'linux-runtime',
        inventory: this.getInventory(),
        enforceTenantMatch: true,
        enforceProjectGrant: true,
        enforceProvisionedCredentialRefs: true,
      })
      await this.appendAudit({
        actorTokenId: actor.tokenId,
        action: 'deployment_validate',
        tenantId: actor.tenantId,
        projectCode: manifest.projectCode,
        revisionId: null,
        outcome: report.ok ? 'ok' : 'denied',
        detail: report.ok
          ? `Manifest ${report.manifestDigest.slice(0, 12)} passed independent Linux validation`
          : `Manifest ${report.manifestDigest.slice(0, 12)} rejected with ${report.issues.length} issue(s)`,
      })
      return report
    })
  }

  /**
   * Privately stage files, verify complete manifest + byte lengths + SHA-256 digests, and materialize
   * an immutable snapshot revision without activating it.
   *
   * Retrying with the same `uploadRequestId` and identical manifest returns the existing revision idempotently.
   * A failed stage leaves the active revision serving cleanly.
   *
   * @param actor - Authenticated tenant admin.
   * @param input - Persistent upload request ID, portable manifest, and file byte payloads.
   * @returns Staged revision record, validation report, and idempotency flag.
   */
  stageRevision(actor: AuthenticatedAdmin, input: {
    readonly uploadRequestId: string
    readonly manifest: CloudReleaseManifest
    readonly files: readonly StagedFileInput[]
  }): Promise<{
    readonly revision: DeploymentRevisionRecord
    readonly validation: CloudReleaseValidationReport
    readonly idempotentReplay: boolean
  }> {
    return this.mutate(async () => {
      this.assertTenantAndProject(actor, input.manifest.tenantId, input.manifest.projectCode)
      const manifestDigest = computeCloudReleaseManifestDigest(input.manifest)

      // Check idempotent retry by persistent uploadRequestId.
      const existingByRequest = this.findRevisionByUploadRequestId(input.uploadRequestId)
      if (existingByRequest !== undefined) {
        if (existingByRequest.manifestDigest !== manifestDigest || existingByRequest.projectCode !== input.manifest.projectCode) {
          await this.appendAudit({
            actorTokenId: actor.tokenId,
            action: 'deployment_stage',
            tenantId: actor.tenantId,
            projectCode: input.manifest.projectCode,
            revisionId: existingByRequest.revisionId,
            outcome: 'conflict',
            detail: `Conflicting payload for uploadRequestId ${input.uploadRequestId}`,
          })
          throw new CloudDeploymentError(
            'UPLOAD_REQUEST_CONFLICT',
            409,
            `Upload request ID '${input.uploadRequestId}' was already used for a different manifest payload`,
          )
        }
        const replayValidation = validateCloudReleaseManifest(input.manifest, {
          checkedBy: 'linux-runtime',
          inventory: this.getInventory(),
          enforceTenantMatch: true,
          enforceProjectGrant: true,
          enforceProvisionedCredentialRefs: true,
        })
        return { revision: existingByRequest, validation: replayValidation, idempotentReplay: true }
      }

      // Build file buffer map and reject duplicate paths cleanly before touching disk.
      const stagedMap = new Map<string, Buffer>()
      for (const file of input.files) {
        if (!isSafeRelativeReleasePath(file.relativePath) || stagedMap.has(file.relativePath)) {
          const invalidReport = validateCloudReleaseManifest(input.manifest, {
            checkedBy: 'linux-runtime',
            inventory: this.getInventory(),
            stagedFiles: stagedMap,
            enforceTenantMatch: true,
            enforceProjectGrant: true,
            enforceProvisionedCredentialRefs: true,
          })
          throw new CloudDeploymentError(
            'MANIFEST_VALIDATION_FAILED',
            422,
            `Invalid or duplicate staged file path '${file.relativePath}'`,
            { validation: invalidReport },
          )
        }
        stagedMap.set(file.relativePath, file.content)
      }

      const validation = validateCloudReleaseManifest(input.manifest, {
        checkedBy: 'linux-runtime',
        inventory: this.getInventory(),
        stagedFiles: stagedMap,
        enforceTenantMatch: true,
        enforceProjectGrant: true,
        enforceProvisionedCredentialRefs: true,
      })
      if (!validation.ok) {
        await this.appendAudit({
          actorTokenId: actor.tokenId,
          action: 'deployment_stage',
          tenantId: actor.tenantId,
          projectCode: input.manifest.projectCode,
          revisionId: null,
          outcome: 'denied',
          detail: `Rejected stage (${validation.issues.length} validation issue(s))`,
        })
        throw new CloudDeploymentError(
          'MANIFEST_VALIDATION_FAILED',
          422,
          `Release manifest failed independent Linux validation (${validation.issues.length} issue(s))`,
          { validation },
        )
      }

      const revisionNumber = this.nextRevisionNumber()
      const revisionId = `rev-${revisionNumber}`
      const snapshotVersion = await this.nextSnapshotVersion()
      const stagingDir = join(this.stateDirectory, 'deployments', 'staging', `${revisionId}-${randomUUID()}`)
      const versionsRoot = join(this.publishRoot, 'versions')
      const finalSnapshotDir = join(versionsRoot, snapshotVersion)

      await mkdir(stagingDir, { recursive: true, mode: 0o700 })
      try {
        for (const entry of input.manifest.files) {
          const content = stagedMap.get(entry.relativePath)
          if (content === undefined) {
            throw new CloudDeploymentError('MANIFEST_VALIDATION_FAILED', 422, `Missing content for '${entry.relativePath}'`)
          }
          const targetPath = join(stagingDir, ...entry.relativePath.split('/'))
          await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 })
          await writeFile(targetPath, content, { mode: 0o444 })
        }

        const groupReadableFiles = input.manifest.desiredAudience.groupReadable
          ? input.manifest.files.filter(f => f.groupReadable).map(f => f.relativePath)
          : undefined
        const snapshotManifest: SnapshotManifest = {
          version: snapshotVersion,
          projectCode: input.manifest.projectCode,
          ...(input.manifest.projectTitle !== undefined ? { projectTitle: input.manifest.projectTitle } : {}),
          guidelines: input.manifest.guidelinesFile,
          groupReadable: input.manifest.desiredAudience.groupReadable,
          ...(groupReadableFiles !== undefined ? { groupReadableFiles } : {}),
        }
        const manifestHandle = await open(join(stagingDir, 'manifest.json'), 'w', 0o444)
        try {
          await manifestHandle.writeFile(JSON.stringify(snapshotManifest))
          await manifestHandle.sync()
        } finally {
          await manifestHandle.close()
        }

        await mkdir(versionsRoot, { recursive: true, mode: 0o700 })
        await rename(stagingDir, finalSnapshotDir)
        const canonicalSnapshotPath = await realpath(finalSnapshotDir)
        const nowIso = this.nowIso()
        const record: DeploymentRevisionRecord = {
          revisionId,
          tenantId: actor.tenantId,
          projectCode: input.manifest.projectCode,
          uploadRequestId: input.uploadRequestId,
          manifestDigest,
          manifest: input.manifest,
          snapshotVersion,
          snapshotPath: canonicalSnapshotPath,
          status: 'staged',
          generation: 0,
          ingressEnabled: false,
          createdAt: nowIso,
          activatedAt: null,
          supersededAt: null,
          createdByTokenId: actor.tokenId,
          lastActivationRequestId: null,
          lastError: null,
        }
        await this.revisions.put(revisionId, record)
        await this.appendAudit({
          actorTokenId: actor.tokenId,
          action: 'deployment_stage',
          tenantId: actor.tenantId,
          projectCode: input.manifest.projectCode,
          revisionId,
          outcome: 'ok',
          detail: `Staged immutable revision ${revisionId} (${snapshotVersion}, ${input.manifest.files.length} file(s), ingress disabled)`,
        })
        return { revision: record, validation, idempotentReplay: false }
      } catch (error) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
        throw error
      }
    })
  }

  /**
   * Promote a staged verified revision with compare-and-swap against the previous active revision
   * and durable ingress preparation/acknowledgement before commit.
   *
   * Retrying with the same `activationRequestId` after a lost response returns the active revision idempotently.
   *
   * @param actor - Authenticated tenant admin.
   * @param input - Persistent activation request ID, target revision ID, expected active revision ID, and optional ingress enable flag.
   * @param hooks - Optional Milestone B crash-injection hooks; omitted in production.
   * @returns Activated revision, updated active state, and idempotency flag.
   */
  activateRevision(
    actor: AuthenticatedAdmin,
    input: {
      readonly activationRequestId: string
      readonly revisionId: string
      readonly expectedActiveRevisionId: string
      readonly enableIngress?: boolean | undefined
    },
    hooks?: ActivationTestHooks,
  ): Promise<{
    readonly revision: DeploymentRevisionRecord
    readonly active: ActiveDeploymentState
    readonly idempotentReplay: boolean
  }> {
    return this.mutate(async () => {
      const target = this.revisions.get(input.revisionId)
      if (!target) {
        throw new CloudDeploymentError('REVISION_NOT_FOUND', 404, `Revision '${input.revisionId}' does not exist`)
      }
      this.assertTenantAndProject(actor, target.tenantId, target.projectCode)

      const active = this.currentActiveState()
      if (active.pendingActivation !== null) {
        if (active.pendingActivation.activationRequestId === input.activationRequestId) {
          const reconciled = await this.reconcilePendingActivationLocked(hooks)
          if (reconciled.status === 'promoted_prepared' && reconciled.active.activeRevisionId === target.revisionId) {
            const currentRev = this.revisions.get(target.revisionId) ?? target
            return { revision: currentRev, active: reconciled.active, idempotentReplay: true }
          }
          throw new CloudDeploymentError(
            'INGRESS_PREPARE_FAILED',
            503,
            `Interrupted activation '${input.activationRequestId}' was not prepared on ingress and has been aborted`,
            { currentActiveRevisionId: reconciled.active.activeRevisionId, currentGeneration: reconciled.active.generation },
          )
        }
        throw new CloudDeploymentError(
          'ACTIVATION_IN_PROGRESS',
          409,
          `Another activation ('${active.pendingActivation.activationRequestId}') is pending reconciliation`,
          { currentActiveRevisionId: active.activeRevisionId, currentGeneration: active.generation },
        )
      }
      // Idempotent retry when an earlier response was lost after promotion and ingress commit completed.
      if (target.lastActivationRequestId === input.activationRequestId && active.activeRevisionId === target.revisionId) {
        return { revision: target, active, idempotentReplay: true }
      }
      if (active.activeRevisionId !== input.expectedActiveRevisionId) {
        await this.appendAudit({
          actorTokenId: actor.tokenId,
          action: 'deployment_activate',
          tenantId: actor.tenantId,
          projectCode: target.projectCode,
          revisionId: target.revisionId,
          outcome: 'conflict',
          detail: `CAS conflict: expected ${input.expectedActiveRevisionId}, actual ${active.activeRevisionId}`,
        })
        throw new CloudDeploymentError(
          'CAS_CONFLICT',
          409,
          `Active revision changed (expected '${input.expectedActiveRevisionId}', current '${active.activeRevisionId}'); refresh before activating`,
          { currentActiveRevisionId: active.activeRevisionId, currentGeneration: active.generation },
        )
      }
      const currentActiveRev = this.revisions.get(active.activeRevisionId)
      const currentIngressActive = currentActiveRev?.ingressEnabled === true
        || this.activeRouteForProject(target.projectCode) !== null
      const enableIngress = input.enableIngress ?? currentIngressActive
      if (enableIngress && this.ingressCoordinator === undefined) {
        throw new CloudDeploymentError(
          'INGRESS_PREPARE_FAILED',
          503,
          'Cannot enable ingress task admission without an active ingress route coordinator',
          { currentActiveRevisionId: active.activeRevisionId, currentGeneration: active.generation },
        )
      }

      return this.promoteRevisionLocked(actor, target, active, {
        activationRequestId: input.activationRequestId,
        expectedActiveRevisionId: input.expectedActiveRevisionId,
        enableIngress,
        actionName: 'deployment_activate',
      }, hooks)
    })
  }

  /**
   * Roll back future runs to an earlier verified revision with CAS protection.
   * Rechecks current grants, Linux inventory, and revocations; revocations are never undone by rollback.
   * Preserves current active ingress admission when `enableIngress` is omitted.
   *
   * @param actor - Authenticated tenant admin.
   * @param input - Persistent rollback request ID, target prior revision ID, expected active revision ID, and optional ingress flag.
   * @param hooks - Optional crash-injection hooks; omitted in production.
   * @returns Newly active rolled-back revision and updated active state.
   */
  rollbackRevision(actor: AuthenticatedAdmin, input: {
    readonly rollbackRequestId: string
    readonly targetRevisionId: string
    readonly expectedActiveRevisionId: string
    readonly enableIngress?: boolean | undefined
  }, hooks?: ActivationTestHooks): Promise<{
    readonly revision: DeploymentRevisionRecord
    readonly active: ActiveDeploymentState
    readonly idempotentReplay: boolean
  }> {
    return this.mutate(async () => {
      const target = this.revisions.get(input.targetRevisionId)
      if (!target) {
        throw new CloudDeploymentError('REVISION_NOT_FOUND', 404, `Revision '${input.targetRevisionId}' does not exist`)
      }
      this.assertTenantAndProject(actor, target.tenantId, target.projectCode)

      const active = this.currentActiveState()
      if (active.pendingActivation !== null) {
        if (active.pendingActivation.activationRequestId === input.rollbackRequestId) {
          const reconciled = await this.reconcilePendingActivationLocked(hooks)
          if (reconciled.status === 'promoted_prepared' && reconciled.active.activeRevisionId === target.revisionId) {
            const currentRev = this.revisions.get(target.revisionId) ?? target
            return { revision: currentRev, active: reconciled.active, idempotentReplay: true }
          }
          throw new CloudDeploymentError(
            'INGRESS_PREPARE_FAILED',
            503,
            `Interrupted rollback '${input.rollbackRequestId}' was not prepared on ingress and has been aborted`,
            { currentActiveRevisionId: reconciled.active.activeRevisionId, currentGeneration: reconciled.active.generation },
          )
        }
        throw new CloudDeploymentError(
          'ACTIVATION_IN_PROGRESS',
          409,
          `Another activation ('${active.pendingActivation.activationRequestId}') is pending reconciliation`,
          { currentActiveRevisionId: active.activeRevisionId, currentGeneration: active.generation },
        )
      }
      if (target.lastActivationRequestId === input.rollbackRequestId && active.activeRevisionId === target.revisionId) {
        return { revision: target, active, idempotentReplay: true }
      }
      if (target.status !== 'superseded' && target.status !== 'staged') {
        throw new CloudDeploymentError(
          'REVISION_NOT_ROLLBACK_ELIGIBLE',
          409,
          `Revision '${target.revisionId}' (status '${target.status}') cannot be rolled back to`,
        )
      }
      if (active.activeRevisionId !== input.expectedActiveRevisionId) {
        throw new CloudDeploymentError(
          'CAS_CONFLICT',
          409,
          `Active revision changed (expected '${input.expectedActiveRevisionId}', current '${active.activeRevisionId}'); refresh before rolling back`,
          { currentActiveRevisionId: active.activeRevisionId, currentGeneration: active.generation },
        )
      }
      if (this.verifyActiveGrants !== undefined) {
        const grantCheck = await this.verifyActiveGrants(target.projectCode)
        if (!grantCheck.ok) {
          throw new CloudDeploymentError('GRANT_REVOKED', 403, grantCheck.reason ?? 'Current project grants do not allow rollback')
        }
      }
      const currentActiveRev = this.revisions.get(active.activeRevisionId)
      const currentIngressActive = currentActiveRev?.ingressEnabled === true
        || this.activeRouteForProject(target.projectCode) !== null
      const enableIngress = input.enableIngress ?? currentIngressActive
      if (enableIngress && this.ingressCoordinator === undefined) {
        throw new CloudDeploymentError(
          'INGRESS_PREPARE_FAILED',
          503,
          'Cannot roll back with ingress admission enabled without an active ingress route coordinator',
          { currentActiveRevisionId: active.activeRevisionId, currentGeneration: active.generation },
        )
      }

      return this.promoteRevisionLocked(actor, target, active, {
        activationRequestId: input.rollbackRequestId,
        expectedActiveRevisionId: input.expectedActiveRevisionId,
        enableIngress,
        actionName: 'deployment_rollback',
      }, hooks)
    })
  }

  /**
   * Reconcile any interrupted activation or group route binding left in SQLite across every
   * prepare, pointer, ledger, and ingress IPC commit phase (including commit-applied / ack-lost).
   *
   * @returns Outcome describing whether no work was pending, an unprepared activation was aborted, or a prepared activation was promoted.
   */
  /**
   * Reconcile any interrupted `pendingActivation` left behind by a crash during pointer, ledger,
   * or ingress IPC commit phases.
   *
   * @param hooks - Optional fault-injection hooks for crash-recovery testing.
   * @returns Reconciliation outcome and active deployment state.
   */
  reconcilePendingActivation(hooks?: ActivationTestHooks): Promise<{
    readonly status: 'clean' | 'aborted_unprepared' | 'promoted_prepared'
    readonly active: ActiveDeploymentState
  }> {
    return this.mutate(() => this.reconcilePendingActivationLocked(hooks))
  }

  private async reconcilePendingActivationLocked(hooks?: ActivationTestHooks): Promise<{
    readonly status: 'clean' | 'aborted_unprepared' | 'promoted_prepared'
    readonly active: ActiveDeploymentState
  }> {
    const active = this.currentActiveState()
    const pending = active.pendingActivation
    if (!pending) {
      return { status: 'clean', active }
    }
    const target = this.revisions.get(pending.targetRevisionId)
    if (!target) {
      const cleared: ActiveDeploymentState = { ...active, pendingActivation: null, updatedAt: this.nowIso() }
      await this.activeState.put('current', cleared)
      return { status: 'aborted_unprepared', active: cleared }
    }

    if (pending.phase === 'preparing_ingress') {
      let ingressPrepared = false
      if (this.ingressCoordinator !== undefined) {
        const inspected = await this.ingressCoordinator.inspectRequest(pending.activationRequestId)
        ingressPrepared = inspected.prepared || inspected.committed
      }
      if (!ingressPrepared) {
        if ((pending.kind ?? 'revision_activation') === 'revision_activation') {
          await this.revisions.put(target.revisionId, {
            ...target,
            status: target.activatedAt === null ? 'staged' : 'superseded',
            lastError: 'Interrupted before ingress acknowledged durable preparation',
          })
        }
        const cleared: ActiveDeploymentState = { ...active, pendingActivation: null, updatedAt: this.nowIso() }
        await this.activeState.put('current', cleared)
        await this.appendAudit({
          actorTokenId: pending.actorTokenId,
          action: 'deployment_reconcile',
          tenantId: active.tenantId,
          projectCode: target.projectCode,
          revisionId: target.revisionId,
          outcome: 'failed',
          detail: `Reconciled interrupted activation ${pending.activationRequestId}: ingress had not prepared; retained ${active.activeRevisionId}`,
        })
        return { status: 'aborted_unprepared', active: cleared }
      }
      const preparedAt = this.nowIso()
      const preparedPending: PendingActivationRecord = {
        ...pending,
        phase: 'ingress_prepared',
        preparedAt,
      }
      if ((pending.kind ?? 'revision_activation') === 'revision_activation') {
        await this.revisions.put(target.revisionId, { ...target, status: 'ingress_prepared', lastError: null })
      }
      await this.activeState.put('current', { ...active, pendingActivation: preparedPending, updatedAt: preparedAt })
      const promoted = await this.advancePendingActivationLocked(preparedPending, hooks)
      return { status: 'promoted_prepared', active: promoted.active }
    }

    const promoted = await this.advancePendingActivationLocked(pending, hooks)
    return { status: 'promoted_prepared', active: promoted.active }
  }

  /**
   * Start a short-lived single-use guided Feishu group binding challenge scoped to tenant, app,
   * project, target revision, and authorized platform sender.
   *
   * @param actor - Authenticated tenant admin.
   * @param input - App ID, project code, target revision ID, authorized Feishu sender, and optional TTL.
   * @returns Challenge metadata plus the one-time human-copyable verification code.
   */
  beginGroupBinding(actor: AuthenticatedAdmin, input: {
    readonly appId: string
    readonly projectCode: string
    readonly targetRevisionId: string
    readonly authorizedSender: VerifiedPerson
    readonly ttlMs?: number | undefined
  }): Promise<{
    readonly challenge: RedactedGroupBindingChallenge
    readonly code: string
  }> {
    return this.mutate(async () => {
      const target = this.revisions.get(input.targetRevisionId)
      if (!target) {
        throw new CloudDeploymentError('REVISION_NOT_FOUND', 404, `Revision '${input.targetRevisionId}' does not exist`)
      }
      this.assertTenantAndProject(actor, target.tenantId, input.projectCode)
      if (target.projectCode !== input.projectCode) {
        throw new CloudDeploymentError('PROJECT_NOT_AUTHORIZED', 403, 'Target revision belongs to a different project')
      }
      const active = this.currentActiveState()
      if (active.pendingActivation !== null) {
        throw new CloudDeploymentError(
          'ACTIVATION_IN_PROGRESS',
          409,
          `Another deployment transition ('${active.pendingActivation.activationRequestId}') is pending reconciliation`,
          { currentActiveRevisionId: active.activeRevisionId, currentGeneration: active.generation },
        )
      }
      if (target.revisionId !== active.activeRevisionId || target.status !== 'active') {
        throw new CloudDeploymentError(
          'REVISION_NOT_ACTIVE',
          409,
          `Group binding requires the currently active revision ('${active.activeRevisionId}'), not '${target.revisionId}'`,
          { currentActiveRevisionId: active.activeRevisionId, currentGeneration: active.generation },
        )
      }
      if (input.authorizedSender.appId !== input.appId) {
        throw new CloudDeploymentError('CHALLENGE_INVALID_STATE', 400, 'Authorized sender appId must match target Feishu appId')
      }
      await this.expireStaleChallengesLocked()

      if (active.releasedFeishuApps[input.appId] !== undefined) {
        if (this.ingressCoordinator?.resumeFeishuApp === undefined) {
          throw new CloudDeploymentError(
            'INGRESS_PREPARE_FAILED',
            503,
            `Feishu App ID '${input.appId}' is released; an active ingress coordinator is required to resume cloud listening`,
            { currentActiveRevisionId: active.activeRevisionId, currentGeneration: active.generation },
          )
        }
        try {
          await this.ingressCoordinator.resumeFeishuApp(actor.tenantId, input.appId)
        } catch (error) {
          throw new CloudDeploymentError(
            'INGRESS_PREPARE_FAILED',
            503,
            error instanceof Error ? error.message : `Failed to resume Feishu listener for '${input.appId}' on ingress`,
            { currentActiveRevisionId: active.activeRevisionId, currentGeneration: active.generation },
          )
        }
        const remainingReleased = omitRecordKey(active.releasedFeishuApps, input.appId)
        await this.activeState.put('current', {
          ...active,
          releasedFeishuApps: remainingReleased,
          updatedAt: this.nowIso(),
        })
      }

      const ttlMs = Math.min(Math.max(input.ttlMs ?? 300_000, 1_000), 900_000)
      const nowMs = this.now()
      const nowIso = new Date(nowMs).toISOString()
      const expiresAt = new Date(nowMs + ttlMs).toISOString()
      const challengeId = randomUUID()
      const code = generateGroupChallengeCode()

      const record: GroupBindingChallengeRecord = {
        challengeId,
        tenantId: actor.tenantId,
        appId: input.appId,
        projectCode: input.projectCode,
        targetRevisionId: target.revisionId,
        authorizedSender: input.authorizedSender,
        codeHash: sha256Hex(code),
        status: 'pending',
        expiresAt,
        capturedChatId: null,
        capturedAt: null,
        capturedByEventId: null,
        confirmedAt: null,
        createdByTokenId: actor.tokenId,
        createdAt: nowIso,
      }
      await this.groupChallenges.put(challengeId, record)
      await this.appendAudit({
        actorTokenId: actor.tokenId,
        action: 'feishu_group_binding_begin',
        tenantId: actor.tenantId,
        projectCode: input.projectCode,
        revisionId: target.revisionId,
        outcome: 'ok',
        detail: `Started single-use group binding challenge ${challengeId} for app ${input.appId}`,
      })
      return { challenge: redactChallenge(record), code }
    })
  }

  /**
   * Consume an authenticated Feishu group `@bot` mention carrying a single-use group binding code.
   * Atomically rejects wrong chat types, non-bot mentions, wrong senders, wrong apps/tenants,
   * expired/replayed/concurrent challenges, and revoked authority, yielding no route.
   *
   * @param event - Normalized authenticated Feishu message observed by cloud ingress in pairing-only mode.
   * @returns Capture result identifying the matched challenge and normalized group `chatId`, or denial reason.
   */
  consumeGroupBindingChallenge(event: {
    readonly appId: string
    readonly tenantId: string
    readonly chatId: string
    readonly chatType: 'p2p' | 'group'
    readonly sender: VerifiedPerson
    readonly senderIds?: {
      readonly open_id?: string | undefined
      readonly user_id?: string | undefined
      readonly union_id?: string | undefined
    } | undefined
    readonly botMentioned: boolean
    readonly text: string
    readonly eventId: string
  }): Promise<
    | { readonly matched: true; readonly challenge: RedactedGroupBindingChallenge }
    | { readonly matched: false; readonly reason: string }
  > {
    return this.mutate(async () => {
      await this.expireStaleChallengesLocked()
      if (event.chatType !== 'group') {
        return { matched: false, reason: 'Group binding challenge requires a Feishu group chat, not a private DM' }
      }
      if (!event.botMentioned) {
        return { matched: false, reason: 'Group binding challenge requires an explicit bound-bot @mention' }
      }
      const extracted = extractGroupChallengeCode(event.text)
      if (extracted === undefined) {
        return { matched: false, reason: 'Message does not contain a valid single-use group binding code' }
      }
      const candidateHash = sha256Hex(extracted)
      const nowMs = this.now()
      const candidateSenders = new Map<string, VerifiedPerson>()
      candidateSenders.set(personKey(event.sender), event.sender)
      if (event.senderIds !== undefined) {
        for (const family of identifierFamilies) {
          const val = event.senderIds[family]
          if (val !== undefined && val !== '') {
            const p: VerifiedPerson = {
              provider: 'feishu',
              appId: event.appId,
              tenantId: event.tenantId,
              family,
              value: val,
            }
            candidateSenders.set(personKey(p), p)
          }
        }
      }

      for (const record of tableValues(this.groupChallenges)) {
        if (!constantTimeHexEqual(record.codeHash, candidateHash)) continue
        if (record.status !== 'pending') {
          return { matched: false, reason: `Challenge ${record.challengeId} is no longer pending (${record.status})` }
        }
        const currentActive = this.currentActiveState()
        if (record.targetRevisionId !== currentActive.activeRevisionId) {
          return {
            matched: false,
            reason: `Challenge ${record.challengeId} targets inactive revision '${record.targetRevisionId}' (active is '${currentActive.activeRevisionId}')`,
          }
        }
        if (Date.parse(record.expiresAt) <= nowMs) {
          await this.groupChallenges.put(record.challengeId, { ...record, status: 'expired' })
          return { matched: false, reason: 'Group binding challenge has expired' }
        }
        if (record.appId !== event.appId) {
          return { matched: false, reason: 'App ID does not match group binding challenge' }
        }
        if (record.authorizedSender.tenantId !== event.tenantId) {
          return { matched: false, reason: 'Feishu organization tenant does not match group binding challenge' }
        }
        const matchedSender = candidateSenders.get(personKey(record.authorizedSender))
        if (!matchedSender) {
          await this.appendAudit({
            actorTokenId: record.createdByTokenId,
            action: 'feishu_group_binding_capture',
            tenantId: record.tenantId,
            projectCode: record.projectCode,
            revisionId: record.targetRevisionId,
            outcome: 'denied',
            detail: `Rejected wrong group claimant for challenge ${record.challengeId}`,
          })
          return { matched: false, reason: 'Sender is not the authorized platform claimant for this challenge' }
        }
        const creatorToken = this.adminTokens.get(record.createdByTokenId)
        if (!creatorToken || creatorToken.revokedAt !== null) {
          await this.appendAudit({
            actorTokenId: record.createdByTokenId,
            action: 'feishu_group_binding_capture',
            tenantId: record.tenantId,
            projectCode: record.projectCode,
            revisionId: record.targetRevisionId,
            outcome: 'denied',
            detail: `Rejected challenge ${record.challengeId} because admin credential was revoked`,
          })
          return { matched: false, reason: 'Admin authority for this challenge has been revoked' }
        }
        if (this.verifyActiveGrants !== undefined) {
          const grantCheck = await this.verifyActiveGrants(record.projectCode, matchedSender)
          if (!grantCheck.ok) {
            await this.appendAudit({
              actorTokenId: record.createdByTokenId,
              action: 'feishu_group_binding_capture',
              tenantId: record.tenantId,
              projectCode: record.projectCode,
              revisionId: record.targetRevisionId,
              outcome: 'denied',
              detail: `Rejected challenge ${record.challengeId}: sender project grant revoked`,
            })
            return { matched: false, reason: grantCheck.reason ?? 'Sender authority has been revoked' }
          }
        }

        const updated: GroupBindingChallengeRecord = {
          ...record,
          status: 'captured',
          capturedChatId: event.chatId,
          capturedAt: this.nowIso(),
          capturedByEventId: event.eventId,
        }
        await this.groupChallenges.put(record.challengeId, updated)
        await this.appendAudit({
          actorTokenId: record.createdByTokenId,
          action: 'feishu_group_binding_capture',
          tenantId: record.tenantId,
          projectCode: record.projectCode,
          revisionId: record.targetRevisionId,
          outcome: 'ok',
          detail: `Captured normalized group chat ${event.chatId} for challenge ${record.challengeId}`,
        })
        return { matched: true, challenge: redactChallenge(updated) }
      }
      return { matched: false, reason: 'No matching active group binding challenge' }
    })
  }

  /**
   * Read the redacted status of one guided Feishu group binding challenge.
   *
   * @param actor - Authenticated tenant admin.
   * @param challengeId - Challenge UUID.
   * @returns Redacted challenge status.
   */
  getGroupBindingStatus(actor: AuthenticatedAdmin, challengeId: string): Promise<RedactedGroupBindingChallenge> {
    return this.mutate(async () => {
      await this.expireStaleChallengesLocked()
      const record = this.groupChallenges.get(challengeId)
      if (!record) {
        throw new CloudDeploymentError('CHALLENGE_NOT_FOUND', 404, `Group binding challenge '${challengeId}' not found`)
      }
      this.assertTenantAndProject(actor, record.tenantId, record.projectCode)
      return redactChallenge(record)
    })
  }

  /**
   * Confirm a captured Feishu group binding challenge, committing the route with recipient policy
   * and named approvers and activating task admission for that bound group on ingress.
   *
   * @param actor - Authenticated tenant admin.
   * @param input - Challenge ID, bot Open ID, recipient policy, group readability, and named approvers.
   * @param hooks - Optional crash-injection hooks for testing commit-phase recovery.
   * @returns Committed route record and updated challenge status.
   */
  confirmGroupBinding(actor: AuthenticatedAdmin, input: {
    readonly challengeId: string
    readonly botOpenId: string
    readonly recipientPolicy: z.infer<typeof feishuGroupRecipientPolicySchema>
    readonly groupReadable: boolean
    readonly approvers: readonly CloudAudiencePerson[]
  }, hooks?: ActivationTestHooks): Promise<{
    readonly route: BoundFeishuGroupRoute
    readonly challenge: RedactedGroupBindingChallenge
  }> {
    return this.mutate(async () => {
      await this.expireStaleChallengesLocked()
      const record = this.groupChallenges.get(input.challengeId)
      if (!record) {
        throw new CloudDeploymentError('CHALLENGE_NOT_FOUND', 404, `Group binding challenge '${input.challengeId}' not found`)
      }
      this.assertTenantAndProject(actor, record.tenantId, record.projectCode)

      const bindRequestId = `group-bind:${record.challengeId}`
      const active = this.currentActiveState()
      if (active.pendingActivation !== null) {
        if (active.pendingActivation.activationRequestId === bindRequestId) {
          const reconciled = await this.reconcilePendingActivationLocked(hooks)
          const updatedChallenge = this.groupChallenges.get(record.challengeId) ?? record
          const routeId = `${record.appId}:${record.capturedChatId ?? ''}`
          const committedRoute = this.feishuRoutes.get(routeId)
          if (reconciled.status === 'promoted_prepared' && committedRoute !== undefined) {
            return { route: committedRoute, challenge: redactChallenge(updatedChallenge) }
          }
          throw new CloudDeploymentError(
            'INGRESS_PREPARE_FAILED',
            503,
            `Interrupted group route binding '${bindRequestId}' could not be completed`,
            { currentActiveRevisionId: reconciled.active.activeRevisionId, currentGeneration: reconciled.active.generation },
          )
        }
        throw new CloudDeploymentError(
          'ACTIVATION_IN_PROGRESS',
          409,
          `Another activation ('${active.pendingActivation.activationRequestId}') is pending reconciliation`,
          { currentActiveRevisionId: active.activeRevisionId, currentGeneration: active.generation },
        )
      }

      if (record.status === 'expired') {
        throw new CloudDeploymentError('CHALLENGE_EXPIRED', 410, 'Group binding challenge expired before confirmation')
      }
      if (record.status !== 'captured' || record.capturedChatId === null) {
        throw new CloudDeploymentError(
          'CHALLENGE_INVALID_STATE',
          409,
          `Group binding challenge '${record.challengeId}' is '${record.status}' and has not captured a verified group`,
        )
      }
      const revision = this.revisions.get(record.targetRevisionId)
      if (!revision) {
        throw new CloudDeploymentError('REVISION_NOT_FOUND', 404, `Target revision '${record.targetRevisionId}' is missing`)
      }
      if (record.targetRevisionId !== active.activeRevisionId || revision.status !== 'active') {
        throw new CloudDeploymentError(
          'REVISION_NOT_ACTIVE',
          409,
          `Active revision changed from '${record.targetRevisionId}' to '${active.activeRevisionId}'; start a new group binding challenge for '${active.activeRevisionId}'`,
          { currentActiveRevisionId: active.activeRevisionId, currentGeneration: active.generation },
        )
      }
      const effectiveApprovers = revision.manifest !== null
        ? [...revision.manifest.desiredAudience.approvers]
        : [...input.approvers]
      if (input.recipientPolicy === 'approved_snapshot_to_group' && effectiveApprovers.length === 0) {
        throw new CloudDeploymentError(
          'APPROVER_REQUIRED',
          422,
          revision.manifest !== null
            ? 'Publishing approved snapshots to a group requires at least one named approver in the active release manifest'
            : 'Publishing approved snapshots to a group requires at least one named approver',
        )
      }
      if (this.verifyActiveGrants !== undefined) {
        const grantCheck = await this.verifyActiveGrants(record.projectCode, record.authorizedSender)
        if (!grantCheck.ok) {
          throw new CloudDeploymentError('GRANT_REVOKED', 403, grantCheck.reason ?? 'Authorized sender grant was revoked')
        }
      }
      if (this.ingressCoordinator === undefined) {
        throw new CloudDeploymentError(
          'INGRESS_PREPARE_FAILED',
          503,
          'Cannot confirm a Feishu group route without an active ingress route coordinator',
          { currentActiveRevisionId: active.activeRevisionId, currentGeneration: active.generation },
        )
      }

      const nextGeneration = active.generation + 1
      const routeId = `${record.appId}:${record.capturedChatId}`
      const nowIso = this.nowIso()
      const route: BoundFeishuGroupRoute = {
        routeId,
        tenantId: record.tenantId,
        feishuTenantId: record.authorizedSender.tenantId,
        ...(this.defaultOperatorId !== undefined ? { operatorId: this.defaultOperatorId } : {}),
        appId: record.appId,
        projectCode: record.projectCode,
        revisionId: record.targetRevisionId,
        generation: nextGeneration,
        chatId: record.capturedChatId,
        botOpenId: input.botOpenId,
        recipientPolicy: input.recipientPolicy,
        groupReadable: input.groupReadable,
        approvers: effectiveApprovers,
        enabled: true,
        confirmedByTokenId: actor.tokenId,
        confirmedAt: nowIso,
        disabledAt: null,
      }

      const pendingPrepare: PendingActivationRecord = {
        activationRequestId: bindRequestId,
        targetRevisionId: revision.revisionId,
        expectedActiveRevisionId: active.activeRevisionId,
        previousGeneration: active.generation,
        targetGeneration: nextGeneration,
        enableIngress: true,
        kind: 'group_binding',
        groupRoute: route,
        groupChallengeId: record.challengeId,
        resumeFeishuAppId: route.appId,
        actionName: 'feishu_group_binding_confirm',
        phase: 'preparing_ingress',
        startedAt: nowIso,
        preparedAt: null,
        actorTokenId: actor.tokenId,
      }
      await this.activeState.put('current', { ...active, pendingActivation: pendingPrepare, updatedAt: nowIso })

      try {
        await this.ingressCoordinator.prepareRoute({
          requestId: bindRequestId,
          tenantId: record.tenantId,
          revisionId: active.activeRevisionId,
          generation: nextGeneration,
          projectCode: record.projectCode,
          ingressEnabled: true,
          groupRoute: route,
          resumeFeishuAppId: route.appId,
        })
      } catch (error) {
        await this.handlePrepareFailureLocked(actor, revision, active, pendingPrepare, error, 'feishu_group_binding_confirm')
      }

      const preparedAt = this.nowIso()
      const preparedPending: PendingActivationRecord = {
        ...pendingPrepare,
        phase: 'ingress_prepared',
        preparedAt,
      }
      await this.activeState.put('current', { ...active, pendingActivation: preparedPending, updatedAt: preparedAt })
      if (hooks?.onAfterPrepareBeforeCommit !== undefined) {
        await hooks.onAfterPrepareBeforeCommit()
      }

      await this.advancePendingActivationLocked(preparedPending, hooks)
      const confirmedChallenge = this.groupChallenges.get(record.challengeId) ?? {
        ...record,
        status: 'confirmed' as const,
        confirmedAt: this.nowIso(),
      }
      return { route, challenge: redactChallenge(confirmedChallenge) }
    })
  }

  /**
   * Cancel a pending or captured Feishu group binding challenge without activating any route.
   *
   * @param actor - Authenticated tenant admin.
   * @param challengeId - Challenge UUID.
   * @returns Updated cancelled challenge status.
   */
  cancelGroupBinding(actor: AuthenticatedAdmin, challengeId: string): Promise<RedactedGroupBindingChallenge> {
    return this.mutate(async () => {
      const record = this.groupChallenges.get(challengeId)
      if (!record) {
        throw new CloudDeploymentError('CHALLENGE_NOT_FOUND', 404, `Group binding challenge '${challengeId}' not found`)
      }
      this.assertTenantAndProject(actor, record.tenantId, record.projectCode)
      if (record.status === 'confirmed') {
        throw new CloudDeploymentError('CHALLENGE_INVALID_STATE', 409, 'Confirmed group binding challenge cannot be cancelled')
      }
      const updated: GroupBindingChallengeRecord = { ...record, status: 'cancelled' }
      await this.groupChallenges.put(challengeId, updated)
      await this.appendAudit({
        actorTokenId: actor.tokenId,
        action: 'feishu_group_binding_cancel',
        tenantId: record.tenantId,
        projectCode: record.projectCode,
        revisionId: record.targetRevisionId,
        outcome: 'ok',
        detail: `Cancelled group binding challenge ${challengeId} with no active route`,
      })
      return redactChallenge(updated)
    })
  }

  /**
   * Shut down cloud task admission and release ownership of a Feishu App ID back to Desktop.
   * Disables active ingress admission, disables bound routes for the App ID/project, cancels
   * pending/captured group challenges, persists durable release state on both tenant and ingress,
   * and requires live ingress confirmation that the Feishu WebSocket listener stopped.
   *
   * @param actor - Authenticated tenant admin.
   * @param input - Persistent release request ID, Feishu App ID, expected active revision ID, and optional expected generation.
   * @param hooks - Optional crash-injection hooks for testing commit-phase recovery.
   * @returns Server-confirmed listener stop status, release timestamp, and updated deployment state.
   */
  releaseFeishuApp(actor: AuthenticatedAdmin, input: {
    readonly releaseRequestId: string
    readonly appId: string
    readonly expectedActiveRevisionId: string
    readonly expectedGeneration?: number | undefined
  }, hooks?: ActivationTestHooks): Promise<{
    readonly released: true
    readonly appId: string
    readonly listenerStopped: true
    readonly releasedAt: string
    readonly active: ActiveDeploymentState
    readonly revision: DeploymentRevisionRecord
    readonly idempotentReplay: boolean
  }> {
    return this.mutate(async () => {
      const appId = input.appId.trim()
      if (appId === '') {
        throw new CloudDeploymentError('CHALLENGE_INVALID_STATE', 400, 'Feishu App ID is required for listener release')
      }
      const active = this.currentActiveState()
      const activeRev = this.revisions.get(active.activeRevisionId)
      if (!activeRev) {
        throw new CloudDeploymentError('REVISION_NOT_FOUND', 404, `Active revision '${active.activeRevisionId}' is missing`)
      }
      this.assertTenantAndProject(actor, activeRev.tenantId, activeRev.projectCode)

      if (active.pendingActivation !== null) {
        if (
          active.pendingActivation.activationRequestId === input.releaseRequestId
          && active.pendingActivation.kind === 'feishu_app_release'
          && active.pendingActivation.releaseFeishuAppId === appId
        ) {
          const reconciled = await this.reconcilePendingActivationLocked(hooks)
          const releasedRecord = reconciled.active.releasedFeishuApps[appId]
          const currentRev = this.revisions.get(reconciled.active.activeRevisionId) ?? activeRev
          if (reconciled.status === 'promoted_prepared' && releasedRecord !== undefined) {
            return {
              released: true,
              appId,
              listenerStopped: true,
              releasedAt: releasedRecord.releasedAt,
              active: reconciled.active,
              revision: currentRev,
              idempotentReplay: true,
            }
          }
          throw new CloudDeploymentError(
            'INGRESS_PREPARE_FAILED',
            503,
            `Interrupted Feishu App-ID release '${input.releaseRequestId}' was not prepared on ingress and has been aborted`,
            { currentActiveRevisionId: reconciled.active.activeRevisionId, currentGeneration: reconciled.active.generation },
          )
        }
        throw new CloudDeploymentError(
          'ACTIVATION_IN_PROGRESS',
          409,
          `Another deployment transition ('${active.pendingActivation.activationRequestId}') is pending reconciliation`,
          { currentActiveRevisionId: active.activeRevisionId, currentGeneration: active.generation },
        )
      }

      const priorRelease = active.releasedFeishuApps[appId]
      if (priorRelease !== undefined && priorRelease.releaseRequestId === input.releaseRequestId) {
        if (this.ingressCoordinator === undefined) {
          throw new CloudDeploymentError(
            'INGRESS_PREPARE_FAILED',
            503,
            'Cannot verify Feishu App-ID listener release without an active ingress route coordinator',
            { currentActiveRevisionId: active.activeRevisionId, currentGeneration: active.generation },
          )
        }
        if (this.ingressCoordinator.inspectListenerStatus !== undefined) {
          let liveStatus: IngressFeishuListenerStatus
          try {
            liveStatus = await this.ingressCoordinator.inspectListenerStatus(actor.tenantId)
          } catch (error) {
            throw new CloudDeploymentError(
              'INGRESS_PREPARE_FAILED',
              503,
              error instanceof Error ? error.message : 'Unable to verify Feishu listener state on ingress',
              { currentActiveRevisionId: active.activeRevisionId, currentGeneration: active.generation },
            )
          }
          if (liveStatus.configuredAppId === appId && liveStatus.listenerState === 'active') {
            throw new CloudDeploymentError(
              'INGRESS_PREPARE_FAILED',
              503,
              `Feishu listener for '${appId}' is still active on ingress`,
              { currentActiveRevisionId: active.activeRevisionId, currentGeneration: active.generation },
            )
          }
        }
        return {
          released: true,
          appId,
          listenerStopped: true,
          releasedAt: priorRelease.releasedAt,
          active,
          revision: activeRev,
          idempotentReplay: true,
        }
      }

      if (active.activeRevisionId !== input.expectedActiveRevisionId) {
        throw new CloudDeploymentError(
          'CAS_CONFLICT',
          409,
          `Active revision changed (expected '${input.expectedActiveRevisionId}', current '${active.activeRevisionId}'); refresh before releasing`,
          { currentActiveRevisionId: active.activeRevisionId, currentGeneration: active.generation },
        )
      }
      if (input.expectedGeneration !== undefined && active.generation !== input.expectedGeneration) {
        throw new CloudDeploymentError(
          'CAS_CONFLICT',
          409,
          `Active generation changed (expected ${input.expectedGeneration}, current ${active.generation}); refresh before releasing`,
          { currentActiveRevisionId: active.activeRevisionId, currentGeneration: active.generation },
        )
      }
      if (this.ingressCoordinator === undefined) {
        throw new CloudDeploymentError(
          'INGRESS_PREPARE_FAILED',
          503,
          'Cannot release Feishu App-ID listener ownership without an active ingress route coordinator',
          { currentActiveRevisionId: active.activeRevisionId, currentGeneration: active.generation },
        )
      }

      const nextGeneration = active.generation + 1
      const startedAt = this.nowIso()
      const pendingPrepare: PendingActivationRecord = {
        activationRequestId: input.releaseRequestId,
        targetRevisionId: activeRev.revisionId,
        expectedActiveRevisionId: active.activeRevisionId,
        previousGeneration: active.generation,
        targetGeneration: nextGeneration,
        enableIngress: false,
        kind: 'feishu_app_release',
        groupRoute: null,
        groupChallengeId: null,
        releaseFeishuAppId: appId,
        actionName: 'feishu_app_release',
        phase: 'preparing_ingress',
        startedAt,
        preparedAt: null,
        actorTokenId: actor.tokenId,
      }
      await this.activeState.put('current', { ...active, pendingActivation: pendingPrepare, updatedAt: startedAt })

      try {
        await this.ingressCoordinator.prepareRoute({
          requestId: input.releaseRequestId,
          tenantId: activeRev.tenantId,
          revisionId: activeRev.revisionId,
          generation: nextGeneration,
          projectCode: activeRev.projectCode,
          ingressEnabled: false,
          groupRoute: null,
          releaseFeishuAppId: appId,
        })
      } catch (error) {
        await this.handlePrepareFailureLocked(actor, activeRev, active, pendingPrepare, error, 'feishu_app_release')
      }

      const preparedAt = this.nowIso()
      const preparedPending: PendingActivationRecord = {
        ...pendingPrepare,
        phase: 'ingress_prepared',
        preparedAt,
      }
      await this.activeState.put('current', { ...active, pendingActivation: preparedPending, updatedAt: preparedAt })
      if (hooks?.onAfterPrepareBeforeCommit !== undefined) {
        await hooks.onAfterPrepareBeforeCommit()
      }

      const committed = await this.advancePendingActivationLocked(preparedPending, hooks)
      const releasedAt = committed.active.releasedFeishuApps[appId]?.releasedAt ?? this.nowIso()
      return {
        released: true,
        appId,
        listenerStopped: true,
        releasedAt,
        active: committed.active,
        revision: committed.revision,
        idempotentReplay: false,
      }
    })
  }

  /**
   * Inspect active deployment state, revision history, bound Feishu routes, active challenges,
   * live-verified Feishu listener ownership, and recent redacted audit log entries for an authenticated tenant admin.
   *
   * @param actor - Authenticated tenant admin.
   * @returns Redacted operational snapshot of the tenant deployment service.
   */
  inspect(actor: AuthenticatedAdmin): Promise<{
    readonly tenantId: string
    readonly capabilities: LinuxCapabilityInventory
    readonly active: ActiveDeploymentState
    readonly revisions: readonly DeploymentRevisionRecord[]
    readonly routes: readonly BoundFeishuGroupRoute[]
    readonly activeChallenges: readonly RedactedGroupBindingChallenge[]
    readonly feishuListener: CloudFeishuListenerSnapshot
    readonly auditLog: readonly CloudAuditLogEntry[]
  }> {
    return this.mutate(async () => {
      await this.expireStaleChallengesLocked()
      const active = this.currentActiveState()
      const revisions = Array.from(tableValues(this.revisions))
        .filter(rev => rev.tenantId === actor.tenantId && actor.authorizedProjects.includes(rev.projectCode))
        .sort((left, right) => revisionOrder(right.revisionId) - revisionOrder(left.revisionId))
      const routes = Array.from(tableValues(this.feishuRoutes))
        .filter(route => route.tenantId === actor.tenantId && actor.authorizedProjects.includes(route.projectCode))
      const activeChallenges = Array.from(tableValues(this.groupChallenges))
        .filter(c => c.tenantId === actor.tenantId && (c.status === 'pending' || c.status === 'captured'))
        .map(redactChallenge)
      const auditLog = Array.from(tableValues(this.auditLog))
        .sort((left, right) => right.seq - left.seq)
        .slice(0, 50)
      let feishuListener: CloudFeishuListenerSnapshot = {
        verification: 'unreachable',
        configuredAppId: null,
        listenerState: 'unknown',
        ingressEnabled: null,
        releasedApps: { ...active.releasedFeishuApps },
      }
      if (this.ingressCoordinator?.inspectListenerStatus !== undefined) {
        try {
          const live = await this.ingressCoordinator.inspectListenerStatus(actor.tenantId)
          const verifiedReleasedApps = Object.fromEntries(
            Object.entries(active.releasedFeishuApps).filter(([appId]) => (
              live.releasedApps[appId] !== undefined
              && !(live.configuredAppId === appId && live.listenerState === 'active')
            )),
          )
          feishuListener = {
            verification: 'verified',
            configuredAppId: live.configuredAppId,
            listenerState: live.listenerState,
            ingressEnabled: live.activeIngressEnabled,
            releasedApps: verifiedReleasedApps,
          }
        } catch {
          // Ingress coordinator is temporarily unreachable; report verification:'unreachable' so Desktop fails closed.
        }
      }
      return {
        tenantId: actor.tenantId,
        capabilities: this.getInventory(),
        active,
        revisions,
        routes,
        activeChallenges,
        feishuListener,
        auditLog,
      }
    })
  }

  /**
   * List pending group binding challenges scoped to an app (for pairing-only ingress polling).
   * Never returns secret codes.
   *
   * @returns Non-expired pending challenge metadata.
   */
  listPendingChallengeSummaries(): readonly {
    readonly challengeId: string
    readonly tenantId: string
    readonly appId: string
    readonly expiresAt: string
  }[] {
    const nowMs = this.now()
    return Array.from(tableValues(this.groupChallenges))
      .filter(record => record.status === 'pending' && Date.parse(record.expiresAt) > nowMs)
      .map(record => ({
        challengeId: record.challengeId,
        tenantId: record.tenantId,
        appId: record.appId,
        expiresAt: record.expiresAt,
      }))
  }

  private async initialize(
    bootstrap: CloudDeploymentStoreOptions['bootstrap'],
    seed: InitialDeploymentSeed,
  ): Promise<void> {
    const tenantId = this.getInventory().tenantId
    const nowIso = this.nowIso()

    if (bootstrap !== undefined && this.adminAuth.get('bootstrap') === undefined) {
      if (bootstrap.secret.trim().length < 16) {
        throw new Error('Bootstrap secret must be at least 16 characters')
      }
      await this.adminAuth.put('bootstrap', {
        id: 'bootstrap',
        tenantId,
        bootstrapSecretHash: sha256Hex(bootstrap.secret),
        bootstrapExpiresAt: bootstrap.expiresAt,
        bootstrapConsumedAt: null,
        bootstrapConsumedByTokenId: null,
        authorizedProjects: [...bootstrap.authorizedProjects],
        updatedAt: nowIso,
      })
    }

    if (this.activeState.get('current') === undefined) {
      const seedDigest = seed.manifestDigest ?? sha256Hex(JSON.stringify({
        seed: 'profile-initial',
        tenantId,
        projectCode: seed.projectCode,
        snapshotVersion: seed.snapshotVersion ?? null,
      }))
      const initialRev: DeploymentRevisionRecord = {
        revisionId: 'rev-0',
        tenantId,
        projectCode: seed.projectCode,
        uploadRequestId: 'seed-initial-profile',
        manifestDigest: seedDigest,
        manifest: null,
        snapshotVersion: seed.snapshotVersion ?? null,
        snapshotPath: seed.snapshotPath ?? null,
        status: 'active',
        generation: 0,
        ingressEnabled: seed.ingressEnabled ?? false,
        createdAt: nowIso,
        activatedAt: nowIso,
        supersededAt: null,
        createdByTokenId: 'system-seed',
        lastActivationRequestId: 'seed-initial-profile',
        lastError: null,
      }
      await this.revisions.put('rev-0', initialRev)
      await this.generations.put('0', {
        generation: 0,
        tenantId,
        projectCode: seed.projectCode,
        revisionId: 'rev-0',
        snapshotVersion: seed.snapshotVersion ?? null,
        snapshotPath: seed.snapshotPath ?? null,
        ingressEnabled: seed.ingressEnabled ?? false,
        routeId: null,
        boundGroupChatId: null,
        recipientPolicy: null,
        groupReadable: false,
        boundRoute: null,
        recordedAt: nowIso,
      })
      await this.activeState.put('current', {
        id: 'current',
        tenantId,
        activeRevisionId: 'rev-0',
        generation: 0,
        previousRevisionId: null,
        previousGeneration: null,
        pendingActivation: null,
        releasedFeishuApps: {},
        updatedAt: nowIso,
      })
    } else {
      const active = this.activeState.get('current')
      if (active !== undefined && this.generations.get(String(active.generation)) === undefined) {
        const activeRev = this.revisions.get(active.activeRevisionId)
        if (activeRev !== undefined) {
          const activeRoute = activeRev.ingressEnabled ? this.activeRouteForProject(activeRev.projectCode) : null
          await this.generations.put(
            String(active.generation),
            buildGenerationRecord(active.generation, activeRev, activeRev.ingressEnabled, activeRoute, nowIso),
          )
        }
      }
      if (
        active !== undefined
        && active.previousGeneration !== null
        && active.previousRevisionId !== null
        && this.generations.get(String(active.previousGeneration)) === undefined
      ) {
        const prevRev = this.revisions.get(active.previousRevisionId)
        if (prevRev !== undefined) {
          const prevRoute = prevRev.ingressEnabled ? this.activeRouteForProject(prevRev.projectCode) : null
          await this.generations.put(
            String(active.previousGeneration),
            buildGenerationRecord(active.previousGeneration, prevRev, prevRev.ingressEnabled, prevRoute, nowIso),
          )
        }
      }
    }

    await this.expireStaleChallengesLocked()
  }

  private async promoteRevisionLocked(
    actor: AuthenticatedAdmin,
    target: DeploymentRevisionRecord,
    active: ActiveDeploymentState,
    params: {
      readonly activationRequestId: string
      readonly expectedActiveRevisionId: string
      readonly enableIngress: boolean
      readonly actionName: string
    },
    hooks?: ActivationTestHooks,
  ): Promise<{
    readonly revision: DeploymentRevisionRecord
    readonly active: ActiveDeploymentState
    readonly idempotentReplay: boolean
  }> {
    // Re-validate manifest & snapshot on disk before promotion.
    if (target.manifest !== null) {
      const recheck = validateCloudReleaseManifest(target.manifest, {
        checkedBy: 'linux-runtime',
        inventory: this.getInventory(),
        enforceTenantMatch: true,
        enforceProjectGrant: true,
        enforceProvisionedCredentialRefs: true,
      })
      if (!recheck.ok) {
        throw new CloudDeploymentError(
          'MANIFEST_VALIDATION_FAILED',
          422,
          `Revision '${target.revisionId}' no longer passes Linux validation`,
          { validation: recheck },
        )
      }
    }
    if (target.snapshotPath !== null) {
      await readSnapshotManifest(target.snapshotPath)
    }

    const nextGeneration = active.generation + 1
    const startedAt = this.nowIso()
    const activeRouteForProject = this.activeRouteForProject(target.projectCode)
    const effectiveGroupRoute = params.enableIngress && activeRouteForProject !== null
      ? alignRouteForRevision(activeRouteForProject, target, nextGeneration)
      : null
    const pendingPrepare: PendingActivationRecord = {
      activationRequestId: params.activationRequestId,
      targetRevisionId: target.revisionId,
      expectedActiveRevisionId: params.expectedActiveRevisionId,
      previousGeneration: active.generation,
      targetGeneration: nextGeneration,
      enableIngress: params.enableIngress,
      kind: 'revision_activation',
      groupRoute: effectiveGroupRoute,
      groupChallengeId: null,
      ...(params.enableIngress && effectiveGroupRoute !== null ? { resumeFeishuAppId: effectiveGroupRoute.appId } : {}),
      actionName: params.actionName,
      phase: 'preparing_ingress',
      startedAt,
      preparedAt: null,
      actorTokenId: actor.tokenId,
    }
    await this.revisions.put(target.revisionId, { ...target, status: 'preparing_ingress', lastError: null })
    await this.activeState.put('current', { ...active, pendingActivation: pendingPrepare, updatedAt: startedAt })

    if (this.ingressCoordinator !== undefined) {
      try {
        await this.ingressCoordinator.prepareRoute({
          requestId: params.activationRequestId,
          tenantId: target.tenantId,
          revisionId: target.revisionId,
          generation: nextGeneration,
          projectCode: target.projectCode,
          ingressEnabled: params.enableIngress,
          groupRoute: effectiveGroupRoute,
          ...(params.enableIngress && effectiveGroupRoute !== null ? { resumeFeishuAppId: effectiveGroupRoute.appId } : {}),
        })
      } catch (error) {
        await this.handlePrepareFailureLocked(actor, target, active, pendingPrepare, error, params.actionName)
      }
    }

    const preparedAt = this.nowIso()
    const preparedPending: PendingActivationRecord = {
      ...pendingPrepare,
      phase: 'ingress_prepared',
      preparedAt,
    }
    await this.revisions.put(target.revisionId, { ...target, status: 'ingress_prepared', lastError: null })
    await this.activeState.put('current', { ...active, pendingActivation: preparedPending, updatedAt: preparedAt })

    if (hooks?.onAfterPrepareBeforeCommit !== undefined) {
      await hooks.onAfterPrepareBeforeCommit()
    }

    const committed = await this.advancePendingActivationLocked(preparedPending, hooks)
    return { ...committed, idempotentReplay: false }
  }

  private async handlePrepareFailureLocked(
    actor: AuthenticatedAdmin,
    target: DeploymentRevisionRecord,
    active: ActiveDeploymentState,
    pendingPrepare: PendingActivationRecord,
    error: unknown,
    actionName: string,
  ): Promise<never> {
    const message = error instanceof Error ? error.message : 'Ingress durable preparation failed'
    const ipcPhase = typeof error === 'object' && error !== null && 'phase' in error
      ? error.phase
      : undefined
    let definiteUnprepared = ipcPhase === 'before_send'
    let provenPrepared = false
    if (!definiteUnprepared && this.ingressCoordinator !== undefined) {
      try {
        const inspected = await this.ingressCoordinator.inspectRequest(pendingPrepare.activationRequestId)
        if (inspected.prepared || inspected.committed) {
          provenPrepared = true
        } else {
          definiteUnprepared = true
        }
      } catch {
        // Ingress is unreachable after sending prepare_route; keep pendingActivation durably for reconciliation.
      }
    }

    if (definiteUnprepared) {
      if ((pendingPrepare.kind ?? 'revision_activation') === 'revision_activation') {
        await this.revisions.put(target.revisionId, {
          ...target,
          status: target.activatedAt === null ? 'staged' : 'superseded',
          lastError: message.slice(0, 512),
        })
      }
      await this.activeState.put('current', { ...active, pendingActivation: null, updatedAt: this.nowIso() })
      await this.appendAudit({
        actorTokenId: actor.tokenId,
        action: actionName,
        tenantId: target.tenantId,
        projectCode: target.projectCode,
        revisionId: target.revisionId,
        outcome: 'failed',
        detail: `Ingress prepare failed; retained ${active.activeRevisionId} (${message.slice(0, 120)})`,
      })
    } else if (provenPrepared) {
      const preparedAt = this.nowIso()
      const recoveredPending: PendingActivationRecord = {
        ...pendingPrepare,
        phase: 'ingress_prepared',
        preparedAt,
      }
      if ((pendingPrepare.kind ?? 'revision_activation') === 'revision_activation') {
        await this.revisions.put(target.revisionId, { ...target, status: 'ingress_prepared', lastError: message.slice(0, 512) })
      }
      await this.activeState.put('current', { ...active, pendingActivation: recoveredPending, updatedAt: preparedAt })
    }

    throw new CloudDeploymentError(
      'INGRESS_PREPARE_FAILED',
      503,
      `Ingress did not acknowledge durable preparation; previous revision '${active.activeRevisionId}' remains active`,
      { currentActiveRevisionId: active.activeRevisionId, currentGeneration: active.generation },
    )
  }

  private async advancePendingActivationLocked(
    initialPending: PendingActivationRecord,
    hooks?: ActivationTestHooks,
  ): Promise<{
    readonly revision: DeploymentRevisionRecord
    readonly active: ActiveDeploymentState
  }> {
    let pending = initialPending
    const kind = pending.kind ?? 'revision_activation'
    const target = this.revisions.get(pending.targetRevisionId)
    if (!target) {
      throw new Error(`Pending activation target revision '${pending.targetRevisionId}' is missing`)
    }
    const previousGeneration = pending.previousGeneration ?? Math.max(0, pending.targetGeneration - 1)
    const effectiveGroupRoute = pending.groupRoute !== undefined
      ? pending.groupRoute
      : (pending.enableIngress ? this.activeRouteForProject(target.projectCode) : null)

    if (pending.phase === 'ingress_prepared') {
      if (kind === 'revision_activation' && target.snapshotVersion !== null) {
        await writeCurrentSnapshotPointer(this.publishRoot, target.snapshotVersion)
      }
      pending = { ...pending, phase: 'pointer_written' }
      const current = this.currentActiveState()
      await this.activeState.put('current', { ...current, pendingActivation: pending, updatedAt: this.nowIso() })
      if (hooks?.onAfterPointerBeforeLedger !== undefined) {
        await hooks.onAfterPointerBeforeLedger()
      }
    }

    if (pending.phase === 'pointer_written') {
      const nowIso = this.nowIso()
      const current = this.currentActiveState()
      const ledgerPending: PendingActivationRecord = { ...pending, phase: 'ledger_committed' }
      if (kind === 'group_binding') {
        if (!effectiveGroupRoute) {
          throw new Error(`Pending group binding '${pending.activationRequestId}' is missing its route payload`)
        }
        for (const existing of tableValues(this.feishuRoutes)) {
          if (
            existing.projectCode === effectiveGroupRoute.projectCode
            && existing.routeId !== effectiveGroupRoute.routeId
            && existing.enabled
            && existing.disabledAt === null
          ) {
            await this.feishuRoutes.put(existing.routeId, {
              ...existing,
              enabled: false,
              disabledAt: nowIso,
            })
          }
        }
        await this.feishuRoutes.put(effectiveGroupRoute.routeId, effectiveGroupRoute)
        if (pending.groupChallengeId !== undefined && pending.groupChallengeId !== null) {
          const existingChallenge = this.groupChallenges.get(pending.groupChallengeId)
          if (existingChallenge) {
            await this.groupChallenges.put(existingChallenge.challengeId, {
              ...existingChallenge,
              status: 'confirmed',
              confirmedAt: existingChallenge.confirmedAt ?? nowIso,
            })
          }
        }
        await this.revisions.put(target.revisionId, { ...target, ingressEnabled: true })
        const activeRevForGen = this.revisions.get(pending.expectedActiveRevisionId) ?? target
        await this.generations.put(
          String(pending.targetGeneration),
          buildGenerationRecord(pending.targetGeneration, activeRevForGen, true, effectiveGroupRoute, nowIso),
        )
        await this.activeState.put('current', {
          id: 'current',
          tenantId: current.tenantId,
          activeRevisionId: pending.expectedActiveRevisionId,
          generation: pending.targetGeneration,
          previousRevisionId: pending.expectedActiveRevisionId,
          previousGeneration,
          pendingActivation: ledgerPending,
          releasedFeishuApps: omitRecordKey(current.releasedFeishuApps, effectiveGroupRoute.appId),
          updatedAt: nowIso,
        })
      } else if (kind === 'feishu_app_release') {
        const releaseAppId = pending.releaseFeishuAppId
        if (!releaseAppId) {
          throw new Error(`Pending Feishu App-ID release '${pending.activationRequestId}' is missing releaseFeishuAppId`)
        }
        for (const route of tableValues(this.feishuRoutes)) {
          if ((route.appId === releaseAppId || route.projectCode === target.projectCode) && route.enabled && route.disabledAt === null) {
            await this.feishuRoutes.put(route.routeId, {
              ...route,
              enabled: false,
              disabledAt: nowIso,
            })
          }
        }
        for (const challenge of tableValues(this.groupChallenges)) {
          if (challenge.appId === releaseAppId && (challenge.status === 'pending' || challenge.status === 'captured')) {
            await this.groupChallenges.put(challenge.challengeId, {
              ...challenge,
              status: 'cancelled',
            })
          }
        }
        const disabledRev: DeploymentRevisionRecord = {
          ...target,
          status: 'active',
          generation: pending.targetGeneration,
          ingressEnabled: false,
          lastActivationRequestId: pending.activationRequestId,
          lastError: null,
        }
        await this.revisions.put(disabledRev.revisionId, disabledRev)
        await this.generations.put(
          String(pending.targetGeneration),
          buildGenerationRecord(pending.targetGeneration, disabledRev, false, null, nowIso),
        )
        await this.activeState.put('current', {
          id: 'current',
          tenantId: current.tenantId,
          activeRevisionId: disabledRev.revisionId,
          generation: pending.targetGeneration,
          previousRevisionId: pending.expectedActiveRevisionId,
          previousGeneration,
          pendingActivation: ledgerPending,
          releasedFeishuApps: {
            ...current.releasedFeishuApps,
            [releaseAppId]: {
              releasedAt: nowIso,
              releaseRequestId: pending.activationRequestId,
              generation: pending.targetGeneration,
            },
          },
          updatedAt: nowIso,
        })
      } else {
        const previousRev = this.revisions.get(pending.expectedActiveRevisionId)
        if (previousRev !== undefined && previousRev.revisionId !== target.revisionId) {
          await this.revisions.put(previousRev.revisionId, {
            ...previousRev,
            status: 'superseded',
            supersededAt: previousRev.supersededAt ?? nowIso,
          })
        }
        const promotedRev: DeploymentRevisionRecord = {
          ...target,
          status: 'active',
          generation: pending.targetGeneration,
          ingressEnabled: pending.enableIngress,
          activatedAt: nowIso,
          supersededAt: null,
          lastActivationRequestId: pending.activationRequestId,
          lastError: null,
        }
        await this.revisions.put(promotedRev.revisionId, promotedRev)
        if (pending.enableIngress && effectiveGroupRoute !== null) {
          await this.feishuRoutes.put(effectiveGroupRoute.routeId, effectiveGroupRoute)
        } else if (!pending.enableIngress) {
          for (const route of tableValues(this.feishuRoutes)) {
            if (route.projectCode === promotedRev.projectCode && route.enabled && route.disabledAt === null) {
              await this.feishuRoutes.put(route.routeId, {
                ...route,
                enabled: false,
                disabledAt: nowIso,
              })
            }
          }
        }
        await this.generations.put(
          String(pending.targetGeneration),
          buildGenerationRecord(pending.targetGeneration, promotedRev, pending.enableIngress, effectiveGroupRoute, nowIso),
        )
        const nextReleasedApps = !pending.enableIngress
          ? { ...current.releasedFeishuApps }
          : effectiveGroupRoute !== null
            ? omitRecordKey(current.releasedFeishuApps, effectiveGroupRoute.appId)
            : {}
        await this.activeState.put('current', {
          id: 'current',
          tenantId: current.tenantId,
          activeRevisionId: promotedRev.revisionId,
          generation: pending.targetGeneration,
          previousRevisionId: pending.expectedActiveRevisionId,
          previousGeneration,
          pendingActivation: ledgerPending,
          releasedFeishuApps: nextReleasedApps,
          updatedAt: nowIso,
        })
      }
      pending = ledgerPending
      if (hooks?.onAfterLedgerBeforeIngressCommit !== undefined) {
        await hooks.onAfterLedgerBeforeIngressCommit()
      }
    }

    if (pending.phase === 'ledger_committed') {
      if (this.ingressCoordinator !== undefined) {
        const commitRevisionId = kind === 'group_binding' || kind === 'feishu_app_release'
          ? pending.expectedActiveRevisionId
          : target.revisionId
        const commitRes = await this.ingressCoordinator.commitRoute({
          requestId: pending.activationRequestId,
          tenantId: target.tenantId,
          revisionId: commitRevisionId,
          generation: pending.targetGeneration,
          previousGeneration,
          ingressEnabled: pending.enableIngress,
          groupRoute: effectiveGroupRoute,
          ...(pending.releaseFeishuAppId !== undefined ? { releaseFeishuAppId: pending.releaseFeishuAppId } : {}),
          ...(pending.resumeFeishuAppId !== undefined ? { resumeFeishuAppId: pending.resumeFeishuAppId } : {}),
        })
        if (kind === 'feishu_app_release' && commitRes.listenerStopped !== true) {
          throw new CloudDeploymentError(
            'INGRESS_PREPARE_FAILED',
            503,
            'Ingress did not confirm that the Feishu App-ID listener stopped',
            { currentActiveRevisionId: commitRevisionId, currentGeneration: pending.targetGeneration },
          )
        }
      }
      pending = { ...pending, phase: 'ingress_committed' }
      const current = this.currentActiveState()
      await this.activeState.put('current', { ...current, pendingActivation: pending, updatedAt: this.nowIso() })
      if (hooks?.onAfterIngressCommitBeforeClear !== undefined) {
        await hooks.onAfterIngressCommitBeforeClear()
      }
    }

    const nowIso = this.nowIso()
    const current = this.currentActiveState()
    const finalActive: ActiveDeploymentState = {
      ...current,
      pendingActivation: null,
      updatedAt: nowIso,
    }
    await this.activeState.put('current', finalActive)

    const finalRev = this.revisions.get(finalActive.activeRevisionId) ?? target
    const auditAction = pending.actionName ?? 'deployment_reconcile'
    await this.appendAudit({
      actorTokenId: pending.actorTokenId,
      action: auditAction,
      tenantId: finalRev.tenantId,
      projectCode: finalRev.projectCode,
      revisionId: finalRev.revisionId,
      outcome: 'ok',
      detail: kind === 'group_binding' && effectiveGroupRoute !== null
        ? `Confirmed Feishu group route ${effectiveGroupRoute.routeId} (policy: ${effectiveGroupRoute.recipientPolicy}, approvers: ${effectiveGroupRoute.approvers.length})`
        : kind === 'feishu_app_release'
          ? `Released cloud Feishu App ID ${pending.releaseFeishuAppId ?? 'unknown'} at generation ${pending.targetGeneration} (listenerStopped=true, ingressEnabled=false)`
          : `Promoted ${finalRev.revisionId} at generation ${pending.targetGeneration} (previous: ${pending.expectedActiveRevisionId}@${previousGeneration}, ingressEnabled=${String(pending.enableIngress)})`,
    })
    this.onActiveRevisionChanged?.(finalActive, finalRev)
    return { revision: finalRev, active: finalActive }
  }

  private resolveGenerationForAdmission(
    active: ActiveDeploymentState,
    requestedGeneration?: number,
  ): DeploymentGenerationRecord {
    if (requestedGeneration !== undefined) {
      if (!Number.isInteger(requestedGeneration) || requestedGeneration < 0) {
        throw new CloudDeploymentError(
          'UNKNOWN_GENERATION',
          409,
          `Invalid deployment generation '${String(requestedGeneration)}' cannot be admitted (active generation is ${active.generation})`,
          { currentActiveRevisionId: active.activeRevisionId, currentGeneration: active.generation },
        )
      }
      const recorded = this.generations.get(String(requestedGeneration))
      if (recorded !== undefined) return recorded
      const pending = active.pendingActivation
      if (
        pending !== null
        && pending.targetGeneration === requestedGeneration
        && pending.phase !== 'preparing_ingress'
      ) {
        const pendingKind = pending.kind ?? 'revision_activation'
        const revId = pendingKind === 'group_binding' || pendingKind === 'feishu_app_release'
          ? pending.expectedActiveRevisionId
          : pending.targetRevisionId
        const pendingRev = this.revisions.get(revId)
        if (pendingRev !== undefined) {
          const pendingRoute = pending.groupRoute !== undefined
            ? pending.groupRoute
            : (pending.enableIngress ? this.activeRouteForProject(pendingRev.projectCode) : null)
          return buildGenerationRecord(pending.targetGeneration, pendingRev, pending.enableIngress, pendingRoute, this.nowIso())
        }
      }
      throw new CloudDeploymentError(
        'UNKNOWN_GENERATION',
        409,
        `Unknown deployment generation '${requestedGeneration}' cannot be admitted (active generation is ${active.generation})`,
        { currentActiveRevisionId: active.activeRevisionId, currentGeneration: active.generation },
      )
    }
    const currentGen = this.generations.get(String(active.generation))
    if (currentGen !== undefined) return currentGen
    const activeRev = this.revisions.get(active.activeRevisionId)
    if (!activeRev) {
      throw new Error(`Deployment revision '${active.activeRevisionId}' is missing during admission`)
    }
    const route = activeRev.ingressEnabled ? this.activeRouteForProject(activeRev.projectCode) : null
    return buildGenerationRecord(active.generation, activeRev, activeRev.ingressEnabled, route, this.nowIso())
  }

  private activeRouteForProject(projectCode: string): BoundFeishuGroupRoute | null {
    for (const route of tableValues(this.feishuRoutes)) {
      if (route.projectCode === projectCode && route.enabled && route.disabledAt === null) {
        return route
      }
    }
    return null
  }

  private assertTenantAndProject(actor: AuthenticatedAdmin, tenantId: string, projectCode: string): void {
    const expectedTenant = this.getInventory().tenantId
    if (tenantId !== expectedTenant || actor.tenantId !== expectedTenant) {
      throw new CloudDeploymentError('TENANT_MISMATCH', 403, `Tenant '${tenantId}' does not match authorized tenant '${expectedTenant}'`)
    }
    if (!actor.authorizedProjects.includes(projectCode)) {
      throw new CloudDeploymentError('PROJECT_NOT_AUTHORIZED', 403, `Admin credential is not authorized for project '${projectCode}'`)
    }
  }

  private findRevisionByUploadRequestId(uploadRequestId: string): DeploymentRevisionRecord | undefined {
    for (const revision of tableValues(this.revisions)) {
      if (revision.uploadRequestId === uploadRequestId) return revision
    }
    return undefined
  }

  private nextRevisionNumber(): number {
    let max = 0
    for (const revision of tableValues(this.revisions)) {
      const n = revisionOrder(revision.revisionId)
      if (n > max) max = n
    }
    return max + 1
  }

  private async nextSnapshotVersion(): Promise<string> {
    let max = 0
    for (const revision of tableValues(this.revisions)) {
      if (revision.snapshotVersion !== null && /^v[1-9]\d*$/.test(revision.snapshotVersion)) {
        const n = Number(revision.snapshotVersion.slice(1))
        if (n > max) max = n
      }
    }
    try {
      const current = (await readFile(join(this.publishRoot, 'current'), 'utf8')).trim()
      if (/^v[1-9]\d*$/.test(current)) {
        const n = Number(current.slice(1))
        if (n > max) max = n
      }
    } catch {
      // No existing current pointer yet; start at v1.
    }
    return `v${max + 1}`
  }

  private async expireStaleChallengesLocked(): Promise<void> {
    const nowMs = this.now()
    for (const record of tableValues(this.groupChallenges)) {
      if ((record.status === 'pending' || record.status === 'captured') && Date.parse(record.expiresAt) <= nowMs) {
        await this.groupChallenges.put(record.challengeId, { ...record, status: 'expired' })
      }
    }
  }

  private async appendAudit(entry: Omit<CloudAuditLogEntry, 'seq' | 'at'>): Promise<void> {
    let maxSeq = 0
    for (const item of tableValues(this.auditLog)) {
      if (item.seq > maxSeq) maxSeq = item.seq
    }
    const seq = maxSeq + 1
    const key = String(seq).padStart(8, '0')
    await this.auditLog.put(key, {
      ...entry,
      seq,
      at: this.nowIso(),
    })
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString()
  }

  private mutate<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work, work)
    this.chain = next.then(() => undefined, () => undefined)
    return next
  }
}

function tableValues<V>(table: KvTable<string, V>): V[] {
  return Array.from(table.entries(), ([, value]) => value)
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function deterministicPublishedTaskId(deliveryKey: string): string {
  return `pubtask-${sha256Hex(`cloud-task\0${deliveryKey}`).slice(0, 16)}`
}

function alignRouteForRevision(
  existingRoute: BoundFeishuGroupRoute,
  target: DeploymentRevisionRecord,
  targetGeneration: number,
): BoundFeishuGroupRoute {
  if (target.manifest === null) {
    return {
      ...existingRoute,
      revisionId: target.revisionId,
      generation: targetGeneration,
    }
  }
  const desired = target.manifest.desiredAudience
  return {
    ...existingRoute,
    revisionId: target.revisionId,
    generation: targetGeneration,
    groupReadable: desired.groupReadable,
    recipientPolicy: desired.groupDeliveryPolicy,
    approvers: [...desired.approvers],
  }
}

function omitRecordKey<V>(record: Readonly<Record<string, V>>, keyToOmit: string): Record<string, V> {
  const next: Record<string, V> = {}
  for (const [key, value] of Object.entries(record)) {
    if (key !== keyToOmit) next[key] = value
  }
  return next
}

function buildGenerationRecord(
  generation: number,
  revision: DeploymentRevisionRecord,
  ingressEnabled: boolean,
  boundRoute: BoundFeishuGroupRoute | null,
  recordedAt: string,
): DeploymentGenerationRecord {
  const recipientPolicy = boundRoute?.recipientPolicy ?? revision.manifest?.desiredAudience.groupDeliveryPolicy ?? null
  const groupReadable = boundRoute !== null
    ? boundRoute.groupReadable
    : (revision.manifest?.desiredAudience.groupReadable ?? false)
  return {
    generation,
    tenantId: revision.tenantId,
    projectCode: revision.projectCode,
    revisionId: revision.revisionId,
    snapshotVersion: revision.snapshotVersion,
    snapshotPath: revision.snapshotPath,
    ingressEnabled,
    routeId: boundRoute?.routeId ?? null,
    boundGroupChatId: boundRoute?.chatId ?? null,
    recipientPolicy,
    groupReadable,
    boundRoute,
    recordedAt,
  }
}

function constantTimeHexEqual(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, 'hex')
  const rightBuf = Buffer.from(right, 'hex')
  if (leftBuf.length !== rightBuf.length || leftBuf.length === 0) return false
  return timingSafeEqual(leftBuf, rightBuf)
}

function revisionOrder(revisionId: string): number {
  const match = /^rev-(\d+)$/.exec(revisionId)
  return match?.[1] ? Number(match[1]) : 0
}

function generateGroupChallengeCode(): string {
  const groups: string[] = []
  for (let group = 0; group < 4; group++) {
    let part = ''
    for (let i = 0; i < 6; i++) {
      part += GROUP_CHALLENGE_ALPHABET.charAt(randomInt(0, GROUP_CHALLENGE_ALPHABET.length))
    }
    groups.push(part)
  }
  return `OCTOPUS-GRP-${groups.join('-')}`
}

/**
 * Extract an exact single-use guided Feishu group binding code from stripped message text.
 *
 * @param text - Normalized inbound Feishu group message text (with or without bot mention placeholder).
 * @returns Exact challenge code string, or undefined when none is present.
 */
export function extractGroupChallengeCode(text: string): string | undefined {
  const trimmed = text.trim()
  if (GROUP_CHALLENGE_PATTERN.test(trimmed)) return trimmed
  const match = /OCTOPUS-GRP(?:-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}){4}/.exec(trimmed)
  return match?.[0]
}

function redactChallenge(record: GroupBindingChallengeRecord): RedactedGroupBindingChallenge {
  return {
    challengeId: record.challengeId,
    tenantId: record.tenantId,
    appId: record.appId,
    projectCode: record.projectCode,
    targetRevisionId: record.targetRevisionId,
    authorizedSender: record.authorizedSender,
    status: record.status,
    expiresAt: record.expiresAt,
    capturedChatId: record.capturedChatId,
    capturedAt: record.capturedAt,
    confirmedAt: record.confirmedAt,
    createdAt: record.createdAt,
  }
}

async function writeCurrentSnapshotPointer(publishRoot: string, version: string): Promise<void> {
  await mkdir(publishRoot, { recursive: true, mode: 0o700 })
  const tempPath = join(publishRoot, `.current-${randomUUID()}`)
  const handle = await open(tempPath, 'w', 0o600)
  try {
    await handle.writeFile(`${version}\n`, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(tempPath, join(publishRoot, 'current'))
}

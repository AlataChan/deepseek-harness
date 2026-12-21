/**
 * Sole-writer tenant-scoped deployment store for cloud publishing revisions,
 * revocable admin credentials, redacted audit logs, CAS-guarded promotion with
 * ingress preparation/acknowledgement, rollback, and guided Feishu group binding.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/cloud-deployment-store
 */

import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { defineDomain, domainTable, type Domain, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import {
  disclosureMetadataSchema,
  evaluateDisclosurePolicy,
  type DisclosureDenialCode,
  type DisclosureMetadata,
  type DisclosureSourceOrigin,
} from './cloud-disclosure-handoff.ts'
import {
  availableOptionalWebToolsFromReadiness,
  capabilityAudienceSchema,
  capabilityDisableStateSchema,
  cloudAudiencePersonSchema,
  cloudReleaseManifestSchema,
  CLOUD_RELEASE_MANIFEST_V3,
  CLOUD_RELEASE_MANIFEST_V6,
  computeCloudReleaseManifestDigest,
  isSafeRelativeReleasePath,
  manifestRequestsConnectorGrants,
  manifestRequestsOptionalWebGrants,
  manifestRequestsProjectGrants,
  optionalProjectToolSchema,
  optionalWebCapabilitySchema,
  projectCapabilityDisableStateSchema,
  resolveEffectiveSeatCapabilities,
  validateCloudReleaseManifest,
  type CapabilityAudience,
  type CapabilityDisableState,
  type CloudAudiencePerson,
  type CloudPhaseDReadinessSnapshot,
  type CloudProjectWorkspaceReadinessSnapshot,
  type CloudReleaseManifest,
  type CloudReleaseSeat,
  type CloudReleaseValidationReport,
  type CloudWebReadinessSnapshot,
  type ConnectorCapabilityDisableState,
  type LinuxCapabilityInventory,
  type OptionalProjectTool,
  type OptionalWebCapability,
  type ProjectCapabilityDisableState,
} from './cloud-release.ts'
import {
  CloudAuthorizationResolver,
  type DurablePrivateTaskOwnership,
} from './cloud-auth-resolver.ts'
import { sharedEmployeeRecordSchema, type SharedEmployee } from './shared-employee-schema.ts'
import { identifierFamilies, personKey, type VerifiedPerson } from './person-identity.ts'
import { readSnapshotManifest, type SnapshotManifest } from './project-publication.ts'
import {
  AdminRegisterError,
  findActiveAdminByPrincipal,
  findActiveAdminInRegister,
  readTenantAdminRegister,
  type AdminControlHandler,
  type AdminRegisterEntry,
  type FenceAdminRegisterCommand,
  type FirstAdminStatus,
  type TenantAdminRegister,
  type VerifySshChallengeCommand,
} from './admin-register.ts'
import {
  adminSessionRecordSchema,
  adminSshChallengeRecordSchema,
  computeAudienceDigest,
  computePublicKeyFingerprint,
  computePublicationDiffSummary,
  DEFAULT_ADMIN_SESSION_TTL_MS,
  DEFAULT_INVITE_TTL_MS,
  DEFAULT_NOTIFICATION_RETRY_DELAYS_MS,
  DEFAULT_SSH_CHALLENGE_TTL_MS,
  deterministicUuid,
  formatNotificationDmText,
  MAX_ADMIN_SESSION_TTL_MS,
  MIN_ADMIN_SESSION_TTL_MS,
  orgDeviceRecordSchema,
  orgInvitationRecordSchema,
  orgMemberRecordSchema,
  orgStateRecordSchema,
  pendingDeviceEnrollmentRecordSchema,
  publicationAudienceScopeSchema,
  publicationRequestRecordSchema,
  summarizeAudience,
  verifyDeviceKeySignature,
  type AdminSessionRecord,
  type AdminSshChallengeRecord,
  type OrgDeviceRecord,
  type OrgInvitationRecord,
  type OrgMemberRecord,
  type OrgStateRecord,
  type PendingDeviceEnrollmentRecord,
  type PublicationAudienceScope,
  type PublicationRequestRecord,
  type RedactedOrgDevice,
  type RedactedOrgInvitation,
  type RequestNotificationEventKind,
  type RequestNotificationRecord,
} from './cloud-org-schema.ts'

/** Schema version for Phase A–D v5 tenant cloud deployment stores. */
export const CLOUD_DEPLOYMENT_SCHEMA_V5 = 5

/** Schema version for P1 v6 tenant cloud deployment stores (project grants, monotonic membership seq, multi-project targets). */
export const CLOUD_DEPLOYMENT_SCHEMA_V6 = 6

/** Monotonic schema version for the tenant cloud deployment storage domain. */
export const CLOUD_DEPLOYMENT_SCHEMA_VERSION = CLOUD_DEPLOYMENT_SCHEMA_V6

/** Storage domain name for tenant-owned deployment records and admin auth. */
export const CLOUD_DEPLOYMENT_DOMAIN_NAME = 'im_cloud_deployment'

const GROUP_CHALLENGE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const PARTICIPANT_CHALLENGE_PATTERN = /^OCTOPUS-DM(?:-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}){4}$/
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
  /** True after v2 migration disables activation/approval privileges on legacy bearer tokens while retaining history. */
  legacyPrivilegesDisabled: z.boolean().optional(),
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
  requestedByMemberId: z.string().min(1).nullable().optional(),
  requestedAt: z.iso.datetime().nullable().optional(),
  approvedByMemberId: z.string().min(1).nullable().optional(),
  approvedAt: z.iso.datetime().nullable().optional(),
  approvedAtSeq: z.number().int().positive().nullable().optional(),
  revokedAt: z.iso.datetime().nullable().optional(),
  activatedByMemberId: z.string().min(1).nullable().optional(),
  rolledBackByMemberId: z.string().min(1).nullable().optional(),
  rolledBackAt: z.iso.datetime().nullable().optional(),
  audienceScope: publicationAudienceScopeSchema.optional(),
}).strict()

/** Durable immutable deployment revision record. */
export type DeploymentRevisionRecord = z.infer<typeof deploymentRevisionRecordSchema>

/** Recipient delivery policy confirmed for a bound Feishu group route. */
export const feishuGroupRecipientPolicySchema = z.enum([
  'dm_only',
  'group_notice_and_dm',
  'approved_snapshot_to_group',
  'group_reply',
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
  botOpenId: z.string().min(1).nullable().optional(),
  listenerState: z.enum(['active', 'stopped', 'not_configured', 'unknown']),
  websocketState: z.enum(['connected', 'connecting', 'disconnected', 'stopped', 'not_configured', 'unknown']).optional(),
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
  actorMemberId: z.string().min(1).nullable().optional(),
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
  /** Durable send settlement status for the result delivery, including direct group replies. */
  resultDeliveryStatus: z.enum(['pending', 'sent', 'unknown']).optional(),
  /** Durable send settlement status for any bounded group status notice. */
  groupNoticeStatus: z.enum(['pending', 'sent', 'unknown']).optional(),
  /** Published audience scope pinned at admission for private/group authorization rechecks. */
  audienceScope: publicationAudienceScopeSchema.optional(),
  /** Provider message ID correlated when the outbound result settles. */
  resultMessageId: z.string().min(1).nullable().optional(),
  /** Non-secret destination identifier (chat ID) correlated with outbound delivery. */
  resultDestination: z.string().min(1).nullable().optional(),
  /** True when an in-flight web call's capability was revoked and result delivery must be suppressed. */
  webCapabilityRevoked: z.boolean().optional(),
  /** True when an in-flight project capability or grant was revoked and result delivery/context reuse must be suppressed. */
  projectCapabilityRevoked: z.boolean().optional(),
  /** Monotonic capability authorization sequence observed when this delivery was pinned. */
  pinnedAuthorizationSeq: z.number().int().nonnegative().optional(),
  /** Monotonic membership authorization sequence observed when this delivery was pinned. */
  pinnedMembershipAuthSeq: z.number().int().nonnegative().optional(),
  /** Server-derived authenticated owner member ID recorded at admission (never caller-supplied). */
  ownerMemberId: z.string().min(1).nullable().optional(),
  /** Server-derived verified person key recorded at admission. */
  ownerPersonKey: z.string().min(1).nullable().optional(),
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
  audienceScope: publicationAudienceScopeSchema.optional(),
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

const participantVerificationChallengeRecordSchema = z.object({
  challengeId: z.uuid(),
  tenantId: z.string().min(1),
  appId: z.string().min(1),
  projectCode: z.string().min(1),
  label: z.string().min(1).max(128),
  memberId: z.string().min(1).nullable(),
  codeHash: sha256HexSchema,
  status: groupBindingChallengeStatusSchema,
  expiresAt: z.iso.datetime(),
  capturedChatId: z.string().min(1).nullable(),
  capturedPerson: verifiedPersonStoredSchema.nullable(),
  capturedAt: z.iso.datetime().nullable(),
  capturedByEventId: z.string().min(1).nullable(),
  confirmedAt: z.iso.datetime().nullable(),
  createdByTokenId: z.string().min(1),
  createdAt: z.iso.datetime(),
}).strict()

/** Durable single-use Feishu private-DM participant verification challenge (hash only). */
export type ParticipantVerificationChallengeRecord = z.infer<typeof participantVerificationChallengeRecordSchema>

/** Redacted public view schema for a participant private-DM verification challenge. */
export const redactedParticipantChallengeSchema = z.object({
  challengeId: z.uuid(),
  tenantId: z.string().min(1),
  appId: z.string().min(1),
  projectCode: z.string().min(1),
  label: z.string().min(1),
  memberId: z.string().min(1).nullable(),
  status: groupBindingChallengeStatusSchema,
  expiresAt: z.iso.datetime(),
  capturedChatId: z.string().min(1).nullable(),
  capturedPerson: verifiedPersonStoredSchema.nullable(),
  capturedAt: z.iso.datetime().nullable(),
  confirmedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
}).strict()

/** Redacted public view of a participant private-DM verification challenge. */
export type RedactedParticipantChallenge = z.infer<typeof redactedParticipantChallengeSchema>

/** Durable per-user Feishu access grant bound to a verified 1:1 private DM chat. */
export const feishuParticipantGrantRecordSchema = z.object({
  grantId: z.uuid(),
  tenantId: z.string().min(1),
  appId: z.string().min(1),
  projectCode: z.string().min(1),
  label: z.string().min(1).max(128),
  memberId: z.string().min(1).nullable(),
  person: verifiedPersonStoredSchema,
  dmChatId: z.string().min(1),
  bindingKey: z.string().min(1),
  status: z.enum(['active', 'revoked']),
  grantedByTokenId: z.string().min(1),
  grantedAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable(),
  revokedByTokenId: z.string().min(1).nullable(),
  revokedReason: z.string().max(256).nullable(),
}).strict()

/** Durable per-user Feishu access grant bound to a verified 1:1 private DM chat. */
export type FeishuParticipantGrantRecord = z.infer<typeof feishuParticipantGrantRecordSchema>

/** Durable monotonic capability and membership authorization sequence singleton. */
export const capabilityAuthStateRecordSchema = z.object({
  id: z.literal('current'),
  tenantId: z.string().min(1),
  authorizationSeq: z.number().int().nonnegative(),
  membershipAuthSeq: z.number().int().nonnegative().default(0),
  updatedAt: z.iso.datetime(),
}).strict()

/** Durable monotonic capability authorization sequence state. */
export type CapabilityAuthStateRecord = z.infer<typeof capabilityAuthStateRecordSchema>

/** Durable live disablement record for one `(employee, capability, audience)` tuple. */
export const capabilityDisableRecordSchema = capabilityDisableStateSchema.extend({
  key: z.string().min(1),
  tenantId: z.string().min(1),
  disabledByDeviceId: z.uuid().nullable(),
  disabledBySessionId: z.uuid().nullable(),
}).strict()

/** Durable live capability disablement record. */
export type CapabilityDisableRecord = z.infer<typeof capabilityDisableRecordSchema>

/** Durable idempotency ledger entry for `/v1/admin/deployments/capabilities/disable`. */
export const capabilityDisableOpRecordSchema = z.object({
  operationId: z.string().min(1).max(128),
  tenantId: z.string().min(1),
  employeeId: z.string().min(1),
  capability: optionalWebCapabilitySchema,
  audience: capabilityAudienceSchema,
  disabledAtSeq: z.number().int().positive(),
  recordedAt: z.iso.datetime(),
}).strict()

/** Idempotency record for a capability disable operation. */
export type CapabilityDisableOpRecord = z.infer<typeof capabilityDisableOpRecordSchema>

/** Redacted administrative audit record for public web dispatch, denial, and delivery correlation (omits query/URL/prompt/body). */
export const webDispatchAuditRecordSchema = z.object({
  seq: z.number().int().positive(),
  at: z.iso.datetime(),
  tenantId: z.string().min(1),
  employeeId: z.string().min(1),
  revisionId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  taskId: z.string().min(1),
  deliveryKey: z.string().min(1),
  actor: z.string().min(1),
  audience: capabilityAudienceSchema,
  capability: optionalWebCapabilitySchema,
  authorizationSeq: z.number().int().nonnegative(),
  outcome: z.enum(['reserved', 'dispatched', 'denied', 'suppressed_after_revocation', 'failed']),
  reasonCode: z.string().min(1).max(128).nullable(),
  destination: z.string().min(1).max(256).nullable(),
  settlementStatus: z.enum(['pending', 'sent', 'unknown', 'suppressed']).nullable(),
  providerMessageId: z.string().min(1).max(256).nullable(),
}).strict()

/** Redacted administrative web dispatch and delivery correlation record. */
export type WebDispatchAuditRecord = z.infer<typeof webDispatchAuditRecordSchema>

/** Durable record of withdrawn immutable shared-employee publications (keyed by `employeeId`). */
export const withdrawnSharedPublicationRecordSchema = z.object({
  employeeId: z.string().min(1),
  withdrawnRevisionIds: z.array(z.string().min(1)).default([]),
  withdrawnManifestDigests: z.array(sha256HexSchema).default([]),
  updatedAt: z.iso.datetime(),
}).strict()

/** Durable withdrawn immutable shared-employee publication set for one directory identity. */
export type WithdrawnSharedPublicationRecord = z.infer<typeof withdrawnSharedPublicationRecordSchema>

/** Durable live project capability disablement record for one `(employee, projectCode, capability, audience)` tuple. */
export const projectCapabilityDisableRecordSchema = projectCapabilityDisableStateSchema.extend({
  key: z.string().min(1),
  tenantId: z.string().min(1),
  disabledByDeviceId: z.uuid().nullable(),
  disabledBySessionId: z.uuid().nullable(),
}).strict()

/** Durable live project capability disablement record. */
export type ProjectCapabilityDisableRecord = z.infer<typeof projectCapabilityDisableRecordSchema>

/** Durable idempotency ledger entry for `/v1/admin/deployments/project-capabilities/disable`. */
export const projectCapabilityDisableOpRecordSchema = z.object({
  operationId: z.string().min(1).max(128),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  employeeId: z.string().min(1),
  capability: optionalProjectToolSchema,
  audience: capabilityAudienceSchema,
  disabledAtSeq: z.number().int().positive(),
  recordedAt: z.iso.datetime(),
}).strict()

/** Durable idempotency record for a project capability disable operation. */
export type ProjectCapabilityDisableOpRecord = z.infer<typeof projectCapabilityDisableOpRecordSchema>

/** Durable designated project manager record (strictly separate from host administrators). */
export const projectManagerRecordSchema = z.object({
  key: z.string().min(1),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  memberId: z.string().min(1),
  status: z.enum(['active', 'revoked']),
  designatedByMemberId: z.string().min(1),
  designatedAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable(),
  revokedByMemberId: z.string().min(1).nullable(),
  reason: z.string().max(512).nullable(),
}).strict()

/** Durable designated project manager entry. */
export type ProjectManagerRecord = z.infer<typeof projectManagerRecordSchema>

/** Durable multi-project active target pointer keyed by `(tenantId, projectCode, publishedTargetId)`. */
export const projectPublishedTargetRecordSchema = z.object({
  key: z.string().min(1),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  publishedTargetId: z.string().min(1),
  sourceKind: z.enum(['employee', 'standing_team', 'workflow']),
  activeRevisionId: z.string().min(1),
  previousRevisionId: z.string().min(1).nullable(),
  generation: z.number().int().nonnegative(),
  status: z.enum(['active', 'withdrawn']),
  activatedAt: z.iso.datetime(),
  activatedByMemberId: z.string().min(1).nullable(),
  withdrawnAt: z.iso.datetime().nullable(),
  withdrawnByMemberId: z.string().min(1).nullable(),
  withdrawnReason: z.string().max(512).nullable(),
  updatedAt: z.iso.datetime(),
}).strict()

/** Durable multi-project active target record. */
export type ProjectPublishedTargetRecord = z.infer<typeof projectPublishedTargetRecordSchema>

/** Authorized read view of one active or withdrawn published project target including pinned seats. */
export interface ProjectPublishedTargetView {
  readonly tenantId: string
  readonly projectCode: string
  readonly publishedTargetId: string
  readonly name: string
  readonly sourceKind: 'employee' | 'standing_team' | 'workflow'
  readonly standingTeamTemplate: 'document' | 'case' | 'comms' | null
  readonly activeRevisionId: string
  readonly previousRevisionId: string | null
  readonly generation: number
  readonly status: 'active' | 'withdrawn'
  readonly audienceScope: PublicationAudienceScope
  readonly manifestVersion: number
  readonly approvedAtSeq: number | null
  readonly activatedAt: string
  readonly withdrawnAt: string | null
  readonly withdrawnReason: string | null
  readonly seats: readonly {
    readonly seatId: string
    readonly role: 'lead' | 'seat'
    readonly name: string
    readonly responsibility: string
    readonly modelRoute: { readonly provider: string; readonly model: string }
    readonly modelCredentialRef: string
  }[]
  readonly pinnedAssetDigests: readonly string[]
}

/** Storage domain for tenant deployments, organization membership, and the shared employee directory. */
export const cloudDeploymentDomainSpec = defineDomain({
  name: CLOUD_DEPLOYMENT_DOMAIN_NAME,
  version: CLOUD_DEPLOYMENT_SCHEMA_VERSION,
  compatibleVersions: [1, 2, 3, 4, 5],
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
    org_state: domainTable<string, OrgStateRecord>(orgStateRecordSchema),
    org_members: domainTable<string, OrgMemberRecord>(orgMemberRecordSchema),
    org_devices: domainTable<string, OrgDeviceRecord>(orgDeviceRecordSchema),
    org_invitations: domainTable<string, OrgInvitationRecord>(orgInvitationRecordSchema),
    pending_enrollments: domainTable<string, PendingDeviceEnrollmentRecord>(pendingDeviceEnrollmentRecordSchema),
    ssh_challenges: domainTable<string, AdminSshChallengeRecord>(adminSshChallengeRecordSchema),
    admin_sessions: domainTable<string, AdminSessionRecord>(adminSessionRecordSchema),
    shared_settings: domainTable<string, boolean>(z.boolean()),
    shared_employees: domainTable<string, z.infer<typeof sharedEmployeeRecordSchema>>(sharedEmployeeRecordSchema),
    publication_requests: domainTable<string, PublicationRequestRecord>(publicationRequestRecordSchema),
    participant_challenges: domainTable<string, ParticipantVerificationChallengeRecord>(participantVerificationChallengeRecordSchema),
    feishu_participants: domainTable<string, FeishuParticipantGrantRecord>(feishuParticipantGrantRecordSchema),
    capability_auth_state: domainTable<string, CapabilityAuthStateRecord>(capabilityAuthStateRecordSchema),
    capability_disables: domainTable<string, CapabilityDisableRecord>(capabilityDisableRecordSchema),
    capability_disable_ops: domainTable<string, CapabilityDisableOpRecord>(capabilityDisableOpRecordSchema),
    web_dispatch_audit: domainTable<string, WebDispatchAuditRecord>(webDispatchAuditRecordSchema),
    withdrawn_shared_publications: domainTable<string, WithdrawnSharedPublicationRecord>(withdrawnSharedPublicationRecordSchema),
    project_capability_disables: domainTable<string, ProjectCapabilityDisableRecord>(projectCapabilityDisableRecordSchema),
    project_capability_disable_ops: domainTable<string, ProjectCapabilityDisableOpRecord>(projectCapabilityDisableOpRecordSchema),
    project_managers: domainTable<string, ProjectManagerRecord>(projectManagerRecordSchema),
    project_targets: domainTable<string, ProjectPublishedTargetRecord>(projectPublishedTargetRecordSchema),
  },
})

/** Closed error codes thrown by `CloudDeploymentStore`. */
export type CloudDeploymentErrorCode =
  | DisclosureDenialCode
  | 'BOOTSTRAP_INVALID'
  | 'BOOTSTRAP_EXPIRED'
  | 'BOOTSTRAP_USED'
  | 'INVALID_ADMIN_CREDENTIAL'
  | 'ADMIN_TOKEN_REVOKED'
  | 'LEGACY_TOKEN_PRIVILEGES_DISABLED'
  | 'ADMIN_SESSION_REQUIRED'
  | 'ADMIN_SESSION_EXPIRED'
  | 'ADMIN_SESSION_REVOKED'
  | 'ADMIN_GRANT_REVOKED'
  | 'ADMIN_REGISTER_UNAVAILABLE'
  | 'ADMIN_REGISTER_STALE'
  | 'DEPLOYMENT_KEY_DENIED'
  | 'CHALLENGE_REPLAYED'
  | 'CHALLENGE_MISMATCH'
  | 'INVALID_DEVICE_CREDENTIAL'
  | 'DEVICE_REVOKED'
  | 'DEVICE_PROOF_INVALID'
  | 'MEMBER_REMOVED'
  | 'MEMBER_NOT_FOUND'
  | 'ADMIN_REQUIRED'
  | 'INVITE_NOT_FOUND'
  | 'INVITE_EXPIRED'
  | 'INVITE_CONSUMED'
  | 'INVITE_REVOKED'
  | 'ENROLLMENT_NOT_FOUND'
  | 'ENROLLMENT_NOT_CONFIRMED'
  | 'ENROLLMENT_EXPIRED'
  | 'VERIFICATION_CODE_MISMATCH'
  | 'REQUEST_NOT_FOUND'
  | 'CANDIDATE_MISMATCH'
  | 'CANDIDATE_FILES_ALTERED'
  | 'BASE_REVISION_MISMATCH'
  | 'ORGANIZATION_WIDE_CONFIRMATION_REQUIRED'
  | 'REJECTION_REASON_REQUIRED'
  | 'AUDIENCE_DENIED'
  | 'LAST_ADMIN_PROTECTED'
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
  | 'DIRECT_PUBLISH_DISABLED'
  | 'SHARED_EMPLOYEE_UNAVAILABLE'
  | 'APPROVER_REQUIRED'
  | 'GRANT_REVOKED'
  | 'PARTICIPANT_GRANT_NOT_FOUND'
  | 'PARTICIPANT_BINDING_CONFLICT'
  | 'PARTICIPANT_BINDING_REVOKED'
  | 'OPTIONAL_CAPABILITY_REJECTED'
  | 'OPERATION_CONFLICT'
  | 'CAPABILITY_DISABLED'
  | 'FORGED_OWNERSHIP_REJECTED'
  | 'HOST_ADMIN_NOT_MANAGER'
  | 'NOT_DESIGNATED_MANAGER'
  | 'UNSUPPORTED_MANIFEST_VERSION'
  | 'TARGET_NOT_FOUND'
  | 'TARGET_WITHDRAWN'
  | 'STORE_MIGRATION_REQUIRED'
  | 'STORE_VERSION_NEWER'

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
      readonly currentAuthorizationSeq?: number | undefined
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
  readonly botOpenId?: string | null | undefined
  readonly listenerState: 'active' | 'stopped' | 'not_configured'
  readonly websocketState?: 'connected' | 'connecting' | 'disconnected' | 'stopped' | 'not_configured' | undefined
  readonly dingTalk?: {
    readonly clientId: string
    readonly connected: boolean
    readonly corpId?: string | undefined
    readonly allowGroupChat?: boolean | undefined
    readonly proactiveQualified?: boolean | undefined
  } | undefined
  readonly activeIngressEnabled: boolean
  readonly activeGroupRouteChatId: string | null
  readonly releasedApps: Readonly<Record<string, { readonly releasedAt: string; readonly releaseRequestId: string }>>
}

/** Command sent from the tenant runtime to ingress to activate a verified 1:1 participant DM binding. */
export interface IngressParticipantDmBindingCommand {
  readonly tenantId: string
  readonly operatorId: string
  readonly provider?: 'feishu' | 'dingtalk' | undefined
  readonly appId: string
  readonly feishuTenantId: string
  readonly dmChatId: string
  readonly senderId: string
  readonly senderFamily: VerifiedPerson['family']
  readonly authorizedAt: string
}

/** Authenticated tenant-to-ingress private notification dispatch command. */
export interface IngressNotificationDeliveryCommand {
  readonly eventId: string
  readonly tenantId: string
  readonly requestId: string
  readonly recipientMemberId: string
  readonly recipientFeishuPerson: VerifiedPerson | null
  readonly providerIdempotencyKey: string
  readonly eventKind: RequestNotificationEventKind
  readonly text: string
}

/** Delivery outcome returned by ingress for one notification event ID. */
export interface IngressNotificationDeliveryResult {
  readonly eventId: string
  readonly status: 'sent' | 'uncertain' | 'unbound' | 'ineligible' | 'failed'
  readonly retryable?: boolean | undefined
  readonly providerMessageId?: string | null | undefined
  readonly resolvedChatId?: string | null | undefined
  readonly error?: string | null | undefined
}

/** Reconciliation status returned by ingress for a previously uncertain notification send. */
export interface IngressNotificationReconcileResult {
  readonly eventId: string
  readonly status: 'sent' | 'uncertain' | 'not_found'
  readonly providerMessageId?: string | null | undefined
  readonly resolvedChatId?: string | null | undefined
}

/**
 * Authenticated, idempotent ingress coordination port used by `CloudDeploymentStore`
 * during guarded promotion, rollback, crash reconciliation, group route activation,
 * server-confirmed Feishu App-ID listener release, and tenant-scoped private DM alerts.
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
  /** Dispatch a tenant-scoped private DM notification through ingress without exposing Feishu secrets to tenant. */
  deliverNotification?(command: IngressNotificationDeliveryCommand): Promise<IngressNotificationDeliveryResult>
  /** Reconcile an ambiguous prior notification send by provider idempotency key without blind replay. */
  reconcileNotification?(query: {
    readonly tenantId: string
    readonly eventId: string
    readonly providerIdempotencyKey: string
  }): Promise<IngressNotificationReconcileResult>
  /** Persist a verified 1:1 private DM operator binding on ingress for an approved participant. */
  activateParticipantDmBinding?(command: IngressParticipantDmBindingCommand): Promise<{
    readonly status: 'activated' | 'revoked' | 'conflict'
    readonly bindingKey: string
  }>
  /** Revoke a previously granted participant private DM operator binding on ingress. */
  revokeParticipantDmBinding?(command: {
    readonly tenantId: string
    readonly bindingKey: string
  }): Promise<{ readonly revoked: true }>
  /** Dispatch a tenant-owned scheduled outbound delivery via ingress-owned credentials without exposing channel secrets. */
  dispatchScheduledDelivery?(command: {
    readonly tenantId: string
    readonly channel: 'feishu' | 'dingtalk'
    readonly appId: string
    readonly enterpriseId: string
    readonly destinationChatId: string
    readonly destinationType: 'p2p' | 'group'
    readonly recipientPersonKey: string
    readonly idempotencyKey: string
    readonly text: string
  }): Promise<
    | { readonly kind: 'sent'; readonly messageId: string }
    | { readonly kind: 'platform_accepted'; readonly processQueryKey: string | null }
    | { readonly kind: 'uncertain'; readonly error: string }
    | { readonly kind: 'definite_failure'; readonly error: string }
  >
  /** Dispatch a P2 project-owned scheduled outbound delivery via the separate project delivery ingress path. */
  dispatchProjectScheduledDelivery?(command: {
    readonly tenantId: string
    readonly projectCode: string
    readonly dispatchId: string
    readonly occurrenceKey: string
    readonly executionIdentityId: string
    readonly channel: 'feishu' | 'dingtalk'
    readonly appId: string
    readonly enterpriseId: string
    readonly destinationChatId: string
    readonly destinationType: 'p2p' | 'group'
    readonly recipientPersonKey: string
    readonly idempotencyKey: string
    readonly text: string
  }): Promise<
    | { readonly kind: 'sent'; readonly messageId: string }
    | { readonly kind: 'platform_accepted'; readonly processQueryKey: string | null }
    | { readonly kind: 'uncertain'; readonly error: string }
    | { readonly kind: 'definite_failure'; readonly error: string }
  >
  /** Persist or revoke a bound multi-project Feishu group route on ingress without disturbing other projects. */
  syncFeishuGroupRoute?(command: {
    readonly tenantId: string
    readonly action: 'activate' | 'revoke'
    readonly route: BoundFeishuGroupRoute
  }): Promise<{ readonly synced: true }>
  /** Persist or revoke a bound DingTalk group route on ingress without touching Feishu group routes. */
  syncDingTalkGroupRoute?(command: {
    readonly tenantId: string
    readonly action: 'activate' | 'revoke'
    readonly routeId: string
    readonly clientId: string
    readonly corpId: string
    readonly conversationId: string
    readonly projectCode: string
    readonly recipientPolicy: 'dm_only' | 'group_reply'
    readonly groupReadable: boolean
  }): Promise<{ readonly synced: true }>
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
  /** Optional dynamic non-network getter for live Linux web provider readiness. */
  readonly getWebReadiness?: (() => Promise<CloudWebReadinessSnapshot> | CloudWebReadinessSnapshot) | undefined
  /** Optional dynamic getter for live Linux Phase D connector readiness. */
  readonly getConnectorReadiness?: (() => Promise<CloudPhaseDReadinessSnapshot> | CloudPhaseDReadinessSnapshot) | undefined
  /** Optional dynamic getter for live Linux P1 project workspace readiness. */
  readonly getProjectReadiness?:
    | (() => Promise<CloudProjectWorkspaceReadinessSnapshot> | CloudProjectWorkspaceReadinessSnapshot)
    | undefined
  /** Optional SQLite path enabling atomic `units.version` advancement on in-place upgraded stores when v6 writes occur. */
  readonly sqlitePath?: string | undefined
  /** Optional server-owned durable private-task ownership lookup for `/v1/org/deployments/check-access` and shared auth. */
  readonly resolveDurableTaskOwnership?: ((taskId: string) => DurablePrivateTaskOwnership | undefined) | undefined
  /** Optional getter for live Phase D connector disablement records. */
  readonly listDisabledConnectorCapabilities?: ((employeeId?: string) => readonly ConnectorCapabilityDisableState[]) | undefined
  /** Optional getter for a revision's recorded connector approval sequence. */
  readonly getRevisionApprovedAtConnectorSeq?: ((revisionId: string) => number | null) | undefined
  /** Optional getter for the current monotonic connector authorization sequence. */
  readonly getConnectorAuthSeq?: (() => number) | undefined
  /** Optional hook invoked after a publication request is approved (records connector restoration sequence). */
  readonly onRevisionApproved?: ((revisionId: string) => Promise<void> | void) | undefined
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
  /** Host-owned per-tenant administrator register JSON path (read-only for tenant runtime). */
  readonly adminRegisterPath?: string | undefined
  /** Enforce non-group/world-writable POSIX permissions on `adminRegisterPath`. */
  readonly enforceRegisterPermissions?: boolean | undefined
  /** Organization display name when no host register has been read yet. */
  readonly organizationName?: string | undefined
  /** Validated lifetime for short-lived SSH-verified HTTPS administration sessions (1m–60m). */
  readonly adminSessionTtlMs?: number | undefined
  /** Validated lifetime for single-use SSH challenges. */
  readonly sshChallengeTtlMs?: number | undefined
  /** Validated bounded retry backoff schedule in milliseconds for pending request notifications. */
  readonly notificationRetryDelaysMs?: readonly number[] | undefined
  /** Optional wake callback invoked after persisting pending request notifications. */
  readonly onPublicationNotificationPending?: (() => void) | undefined
  /** Optional deterministic clock for tests. */
  readonly now?: (() => number) | undefined
}

/** Authenticated admin principal derived either from a live SSH-verified session or a legacy (disabled) token. */
export interface AuthenticatedAdmin {
  readonly tokenId: string
  readonly tenantId: string
  readonly label: string
  readonly authorizedProjects: readonly string[]
  /** `'ssh_session'` holds live admin authority; `'legacy_bearer'` is retained for audit/denial only. */
  readonly authKind: 'ssh_session' | 'legacy_bearer'
  readonly memberId?: string | undefined
  readonly displayName?: string | undefined
  readonly deviceId?: string | undefined
  readonly sessionId?: string | undefined
  readonly sshPrincipal?: string | undefined
  readonly grantGeneration?: number | undefined
  readonly registerGeneration?: number | undefined
}

/** Authenticated enrolled organization member device derived from `dsh-dev.<deviceId>.<secret>`. */
export interface AuthenticatedOrgDevice {
  readonly tenantId: string
  readonly organizationName: string
  readonly memberId: string
  readonly displayName: string
  readonly role: 'member' | 'admin'
  readonly deviceId: string
  readonly deviceLabel: string
  readonly publicKeyFingerprint: string
  readonly authorizedProjects: readonly string[]
  readonly feishuPerson: VerifiedPerson | null
}

/** Staged file payload supplied to `stageRevision`. */
export interface StagedFileInput {
  readonly relativePath: string
  readonly content: Buffer
  readonly disclosure?: Record<string, unknown> | undefined
}

/**
 * Authoritative project-vault disclosure and renewed-review verifier attached by
 * `CloudProjectWorkspaceService` onto {@link CloudDeploymentStore}.
 */
export interface ProjectDisclosureVerifier {
  verifyRenewedReviewApproval(
    projectCode: string,
    approvalId: string,
    contentDigest: string,
    destinationScope?: PublicationAudienceScope,
    destinationProjectCode?: string,
    allowedOriginProjectCodes?: readonly string[],
  ): boolean
  verifyExplicitReleaseApproval(
    sourceProjectCode: string,
    approvalId: string,
    contentDigest: string,
    destinationScope: PublicationAudienceScope,
    destinationProjectCode?: string,
  ): boolean
  resolveAuthoritativeSourceAudienceScope(
    projectCode: string,
    sourceDigests: readonly string[],
    sourcePaths: readonly string[],
    claimedScope?: PublicationAudienceScope,
  ): PublicationAudienceScope | undefined
  resolveAuthoritativeSourceOrigins?(
    input: {
      readonly destinationProjectCode: string
      readonly destinationAudienceScope: PublicationAudienceScope
      readonly contentDigest?: string | undefined
      readonly sourceDigests: readonly string[]
      readonly sourcePaths: readonly string[]
      readonly claimedScope?: PublicationAudienceScope | undefined
      readonly claimedSourceOrigins?: readonly DisclosureSourceOrigin[] | undefined
    },
  ): {
    readonly sourceOrigins: readonly DisclosureSourceOrigin[]
    readonly narrowestScope: PublicationAudienceScope | undefined
  }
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

/** Live revocation or withdrawal event emitted by {@link CloudDeploymentStore} for immediate in-flight cancellation. */
export type CloudLiveRevocationEvent =
  | { readonly kind: 'target_withdrawn'; readonly projectCode: string; readonly targetId: string; readonly revisionId: string }
  | { readonly kind: 'member_removed'; readonly memberId: string; readonly actorMemberId?: string | undefined; readonly reason?: string | undefined }
  | { readonly kind: 'device_revoked'; readonly memberId: string; readonly deviceId: string }
  | { readonly kind: 'revision_revoked'; readonly projectCode: string; readonly revisionId: string }
  | { readonly kind: 'capability_disabled'; readonly projectCode: string; readonly employeeId: string; readonly capability: string }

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
  readonly audienceScope: PublicationAudienceScope
  readonly approvers: readonly CloudAudiencePerson[]
  readonly readers: readonly CloudAudiencePerson[]
}

/**
 * Compute the exact least-privilege tool allowlist for one published release seat,
 * delegating to the shared effective grant resolution algorithm.
 *
 * @param seat - Published seat specification from a verified release manifest.
 * @param role - Execution role (`private`, `team-lead`, or `team-seat`).
 * @param options - Optional manifest version, source kind, audience, readiness, and disablement state.
 * @returns Effective tool allowlist for that seat.
 */
export function resolvePublishedSeatAllowedTools(
  seat: CloudReleaseSeat,
  role: 'private' | 'team-lead' | 'team-seat',
  options?: {
    readonly manifestVersion?: number | undefined
    readonly sourceKind?: 'employee' | 'standing_team' | 'workflow' | undefined
    readonly audience?: CapabilityAudience | undefined
    readonly availableOptionalTools?: ReadonlySet<OptionalWebCapability> | undefined
    readonly disabledCapabilities?: readonly CapabilityDisableState[] | undefined
    readonly revisionApprovedAtSeq?: number | null | undefined
    readonly groupWebGrantsSupported?: boolean | undefined
    readonly projectReadiness?: CloudProjectWorkspaceReadinessSnapshot | undefined
    readonly disabledProjectCapabilities?: readonly ProjectCapabilityDisableState[] | undefined
  },
): ReadonlySet<string> {
  return resolveEffectiveSeatCapabilities({
    manifestVersion: options?.manifestVersion ?? (
      seat.projectGrants !== undefined
        ? CLOUD_RELEASE_MANIFEST_V6
        : seat.webGrants !== undefined
          ? CLOUD_RELEASE_MANIFEST_V3
          : 2
    ),
    sourceKind: options?.sourceKind ?? (role === 'private' ? 'employee' : 'standing_team'),
    seat,
    role,
    audience: options?.audience ?? 'private',
    ...(options?.availableOptionalTools !== undefined ? { availableOptionalTools: options.availableOptionalTools } : {}),
    ...(options?.disabledCapabilities !== undefined ? { disabledCapabilities: options.disabledCapabilities } : {}),
    ...(options?.revisionApprovedAtSeq !== undefined ? { revisionApprovedAtSeq: options.revisionApprovedAtSeq } : {}),
    ...(options?.groupWebGrantsSupported !== undefined ? { groupWebGrantsSupported: options.groupWebGrantsSupported } : {}),
    ...(options?.projectReadiness !== undefined ? { projectReadiness: options.projectReadiness } : {}),
    ...(options?.disabledProjectCapabilities !== undefined ? { disabledProjectCapabilities: options.disabledProjectCapabilities } : {}),
  }).effectiveTools
}

/**
 * Sole-writer tenant deployment store owning bootstrap enrollment, revocable admin tokens,
 * private file staging, immutable snapshot revisions, CAS-guarded promotion, crash reconciliation,
 * rollback, guided Feishu group binding, and redacted audit logging.
 */
export class CloudDeploymentStore implements AdminControlHandler {
  private readonly adminAuth: KvTable<string, AdminAuthRecord>
  private readonly adminTokens: KvTable<string, AdminTokenRecord>
  private readonly revisions: KvTable<string, DeploymentRevisionRecord>
  private readonly activeState: KvTable<string, ActiveDeploymentState>
  private readonly generations: KvTable<string, DeploymentGenerationRecord>
  private readonly groupChallenges: KvTable<string, GroupBindingChallengeRecord>
  private readonly feishuRoutes: KvTable<string, BoundFeishuGroupRoute>
  private readonly auditLog: KvTable<string, CloudAuditLogEntry>
  private readonly pinnedDeliveries: KvTable<string, PinnedDeliveryRecord>
  private readonly orgState: KvTable<string, OrgStateRecord>
  private readonly orgMembers: KvTable<string, OrgMemberRecord>
  private readonly orgDevices: KvTable<string, OrgDeviceRecord>
  private readonly orgInvitations: KvTable<string, OrgInvitationRecord>
  private readonly pendingEnrollments: KvTable<string, PendingDeviceEnrollmentRecord>
  private readonly sshChallenges: KvTable<string, AdminSshChallengeRecord>
  private readonly adminSessions: KvTable<string, AdminSessionRecord>
  private readonly sharedSettings: KvTable<string, boolean>
  private readonly sharedEmployees: KvTable<string, z.infer<typeof sharedEmployeeRecordSchema>>
  private readonly publicationRequests: KvTable<string, PublicationRequestRecord>
  private readonly participantChallenges: KvTable<string, ParticipantVerificationChallengeRecord>
  private readonly feishuParticipants: KvTable<string, FeishuParticipantGrantRecord>
  private readonly capabilityAuthState: KvTable<string, CapabilityAuthStateRecord>
  private readonly capabilityDisables: KvTable<string, CapabilityDisableRecord>
  private readonly capabilityDisableOps: KvTable<string, CapabilityDisableOpRecord>
  private readonly webDispatchAudit: KvTable<string, WebDispatchAuditRecord>
  private readonly withdrawnSharedPublications: KvTable<string, WithdrawnSharedPublicationRecord>
  private readonly projectCapabilityDisables: KvTable<string, ProjectCapabilityDisableRecord>
  private readonly projectCapabilityDisableOps: KvTable<string, ProjectCapabilityDisableOpRecord>
  private readonly projectManagers: KvTable<string, ProjectManagerRecord>
  private readonly projectTargets: KvTable<string, ProjectPublishedTargetRecord>
  private readonly stateDirectory: string
  private readonly publishRoot: string
  private readonly sqlitePath: string | undefined
  private readonly defaultOperatorId: string | undefined
  private readonly adminRegisterPath: string | undefined
  private readonly enforceRegisterPermissions: boolean
  private readonly fallbackOrganizationName: string
  private readonly adminSessionTtlMs: number
  private readonly sshChallengeTtlMs: number
  private readonly notificationRetryDelaysMs: readonly number[]
  private readonly onPublicationNotificationPending: (() => void) | undefined
  private readonly getInventory: () => LinuxCapabilityInventory
  private readonly getWebReadiness: (() => Promise<CloudWebReadinessSnapshot> | CloudWebReadinessSnapshot) | undefined
  private getConnectorReadiness: (() => Promise<CloudPhaseDReadinessSnapshot> | CloudPhaseDReadinessSnapshot) | undefined
  private getProjectReadinessHook:
    | (() => Promise<CloudProjectWorkspaceReadinessSnapshot> | CloudProjectWorkspaceReadinessSnapshot)
    | undefined
  private projectDisclosureVerifier: ProjectDisclosureVerifier | undefined
  private resolveDurableTaskOwnershipHook: ((taskId: string) => DurablePrivateTaskOwnership | undefined) | undefined
  private schemaStampedToCurrent = false
  private listDisabledConnectorCapabilitiesHook:
    | ((employeeId?: string) => readonly ConnectorCapabilityDisableState[])
    | undefined
  private getRevisionApprovedAtConnectorSeqHook: ((revisionId: string) => number | null) | undefined
  private getConnectorAuthSeqHook: (() => number) | undefined
  private onRevisionApproved: ((revisionId: string) => Promise<void> | void) | undefined
  private readonly now: () => number
  private readonly revocationListeners = new Set<(event: CloudLiveRevocationEvent) => Promise<void> | void>()
  private readonly pendingRevocationEvents: CloudLiveRevocationEvent[] = []
  private inMutation = false

  /**
   * Register a live revocation/withdrawal listener invoked immediately after a revocation
   * or target withdrawal commits so active executions abort without waiting for the next poll.
   *
   * @param listener - Callback notified on committed revocations or withdrawals.
   * @returns Disposer unregistering the listener.
   */
  registerRevocationListener(listener: (event: CloudLiveRevocationEvent) => Promise<void> | void): () => void {
    this.revocationListeners.add(listener)
    return () => {
      this.revocationListeners.delete(listener)
    }
  }

  private emitLiveRevocation(event: CloudLiveRevocationEvent): void {
    if (this.inMutation) {
      this.pendingRevocationEvents.push(event)
      return
    }
    void this.dispatchLiveRevocations([event])
  }

  private async dispatchLiveRevocations(events: readonly CloudLiveRevocationEvent[]): Promise<void> {
    for (const event of events) {
      for (const listener of [...this.revocationListeners]) {
        try {
          await listener(event)
        } catch {
          // Contain listener failures so committed revocations never roll back or starve sibling listeners.
        }
      }
    }
  }
  private readonly verifyActiveGrants: CloudDeploymentStoreOptions['verifyActiveGrants']
  private readonly onActiveRevisionChanged: CloudDeploymentStoreOptions['onActiveRevisionChanged']
  private ingressCoordinator: IngressRouteCoordinator | undefined
  private chain: Promise<unknown> = Promise.resolve()

  private constructor(options: CloudDeploymentStoreOptions) {
    const sessionTtlMs = options.adminSessionTtlMs ?? DEFAULT_ADMIN_SESSION_TTL_MS
    if (
      !Number.isInteger(sessionTtlMs)
      || sessionTtlMs < MIN_ADMIN_SESSION_TTL_MS
      || sessionTtlMs > MAX_ADMIN_SESSION_TTL_MS
    ) {
      throw new Error(
        `adminSessionTtlMs must be an integer between ${MIN_ADMIN_SESSION_TTL_MS} and ${MAX_ADMIN_SESSION_TTL_MS}ms`,
      )
    }
    const challengeTtlMs = options.sshChallengeTtlMs ?? DEFAULT_SSH_CHALLENGE_TTL_MS
    if (!Number.isInteger(challengeTtlMs) || challengeTtlMs < 5_000 || challengeTtlMs > 15 * 60_000) {
      throw new Error('sshChallengeTtlMs must be an integer between 5000 and 900000ms')
    }
    const retryDelays = options.notificationRetryDelaysMs ?? DEFAULT_NOTIFICATION_RETRY_DELAYS_MS
    if (retryDelays.some(ms => !Number.isInteger(ms) || ms < 0 || ms > 3_600_000)) {
      throw new Error('notificationRetryDelaysMs entries must be integers between 0 and 3600000ms')
    }
    this.adminAuth = options.domain.table('admin_auth')
    this.adminTokens = options.domain.table('admin_tokens')
    this.revisions = options.domain.table('revisions')
    this.activeState = options.domain.table('active_state')
    this.generations = options.domain.table('generations')
    this.groupChallenges = options.domain.table('group_challenges')
    this.feishuRoutes = options.domain.table('feishu_routes')
    this.auditLog = options.domain.table('audit_log')
    this.pinnedDeliveries = options.domain.table('pinned_deliveries')
    this.orgState = options.domain.table('org_state')
    this.orgMembers = options.domain.table('org_members')
    this.orgDevices = options.domain.table('org_devices')
    this.orgInvitations = options.domain.table('org_invitations')
    this.pendingEnrollments = options.domain.table('pending_enrollments')
    this.sshChallenges = options.domain.table('ssh_challenges')
    this.adminSessions = options.domain.table('admin_sessions')
    this.sharedSettings = options.domain.table('shared_settings')
    this.sharedEmployees = options.domain.table('shared_employees')
    this.publicationRequests = options.domain.table('publication_requests')
    this.participantChallenges = options.domain.table('participant_challenges')
    this.feishuParticipants = options.domain.table('feishu_participants')
    this.capabilityAuthState = options.domain.table('capability_auth_state')
    this.capabilityDisables = options.domain.table('capability_disables')
    this.capabilityDisableOps = options.domain.table('capability_disable_ops')
    this.webDispatchAudit = options.domain.table('web_dispatch_audit')
    this.withdrawnSharedPublications = options.domain.table('withdrawn_shared_publications')
    this.projectCapabilityDisables = options.domain.table('project_capability_disables')
    this.projectCapabilityDisableOps = options.domain.table('project_capability_disable_ops')
    this.projectManagers = options.domain.table('project_managers')
    this.projectTargets = options.domain.table('project_targets')
    this.stateDirectory = options.stateDirectory
    this.publishRoot = options.publishRoot
    this.sqlitePath = options.sqlitePath
    this.defaultOperatorId = options.defaultOperatorId
    this.adminRegisterPath = options.adminRegisterPath
    this.enforceRegisterPermissions = options.enforceRegisterPermissions ?? false
    this.fallbackOrganizationName = options.organizationName?.trim() || options.getInventory().tenantId
    this.adminSessionTtlMs = sessionTtlMs
    this.sshChallengeTtlMs = challengeTtlMs
    this.notificationRetryDelaysMs = [...retryDelays]
    this.onPublicationNotificationPending = options.onPublicationNotificationPending
    this.getInventory = options.getInventory
    this.getWebReadiness = options.getWebReadiness
    this.getConnectorReadiness = options.getConnectorReadiness
    this.getProjectReadinessHook = options.getProjectReadiness
    this.resolveDurableTaskOwnershipHook = options.resolveDurableTaskOwnership
    this.listDisabledConnectorCapabilitiesHook = options.listDisabledConnectorCapabilities
    this.getRevisionApprovedAtConnectorSeqHook = options.getRevisionApprovedAtConnectorSeq
    this.getConnectorAuthSeqHook = options.getConnectorAuthSeq
    this.onRevisionApproved = options.onRevisionApproved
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
   * Attach Phase D connector readiness and revision-approval hooks after connector service boot.
   *
   * @param hooks - Optional readiness resolver and revision-approved callback.
   */
  setConnectorHooks(hooks: {
    readonly getConnectorReadiness?: (() => Promise<CloudPhaseDReadinessSnapshot> | CloudPhaseDReadinessSnapshot) | undefined
    readonly listDisabledConnectorCapabilities?: ((employeeId?: string) => readonly ConnectorCapabilityDisableState[]) | undefined
    readonly getRevisionApprovedAtConnectorSeq?: ((revisionId: string) => number | null) | undefined
    readonly getConnectorAuthSeq?: (() => number) | undefined
    readonly onRevisionApproved?: ((revisionId: string) => Promise<void> | void) | undefined
  }): void {
    this.getConnectorReadiness = hooks.getConnectorReadiness
    this.listDisabledConnectorCapabilitiesHook = hooks.listDisabledConnectorCapabilities
    this.getRevisionApprovedAtConnectorSeqHook = hooks.getRevisionApprovedAtConnectorSeq
    this.getConnectorAuthSeqHook = hooks.getConnectorAuthSeq
    this.onRevisionApproved = hooks.onRevisionApproved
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
   * Read one stored organization member record synchronously by `memberId`.
   *
   * @param memberId - Registered organization member identifier.
   * @returns Stored organization member record, or undefined.
   */
  getOrgMember(memberId: string): OrgMemberRecord | undefined {
    return this.orgMembers.get(memberId)
  }

  /**
   * Check whether a registered organization member has enrolled devices that are all revoked.
   *
   * @param memberId - Registered organization member identifier.
   * @returns True when at least one device was enrolled and none remain active.
   */
  hasAllDevicesRevoked(memberId: string): boolean {
    const devices = tableValues(this.orgDevices).filter(device => device.memberId === memberId)
    return devices.length > 0 && !devices.some(device => device.status === 'active' && device.revokedAt === null)
  }

  /**
   * List all active organization member records synchronously.
   *
   * @returns Active organization members.
   */
  listActiveOrgMembers(): readonly OrgMemberRecord[] {
    return tableValues(this.orgMembers).filter(member => member.status === 'active')
  }

  /**
   * List all organization member records (active and removed) synchronously.
   *
   * @returns All stored organization members.
   */
  listAllOrgMembers(): readonly OrgMemberRecord[] {
    return tableValues(this.orgMembers)
  }

  /**
   * List stored Feishu participant grants, optionally filtered by project and status.
   *
   * @param filter - Optional projectCode and status filter.
   * @returns Matching Feishu participant grant records.
   */
  listFeishuParticipantGrants(
    filter: { readonly projectCode?: string | undefined; readonly status?: 'active' | 'revoked' | undefined } = {},
  ): readonly FeishuParticipantGrantRecord[] {
    return tableValues(this.feishuParticipants).filter((grant) => {
      if (filter.projectCode !== undefined && grant.projectCode !== filter.projectCode) return false
      if (filter.status !== undefined && grant.status !== filter.status) return false
      return true
    })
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
   * Read-only preview of the admission pin for `deliveryKey` and `requestedGeneration`, enforcing
   * existing-pin generation immutability and `UNKNOWN_GENERATION` checks without writing a
   * `pinnedDeliveries` row.
   *
   * @param deliveryKey - Canonical ingress delivery key.
   * @param requestedGeneration - Optional deployment generation carried by ingress.
   * @param options - Optional pin preview overrides such as a bound project code override.
   * @returns Existing durable pin or read-only candidate pin for authorization and busy pre-checks.
   */
  previewDeliveryPin(
    deliveryKey: string,
    requestedGeneration?: number,
    options?: {
      readonly projectCodeOverride?: string | undefined
    },
  ): PinnedDeliveryRecord {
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
      return existing
    }
    return this.buildDeliveryPinRecord(deliveryKey, requestedGeneration, options)
  }

  private buildDeliveryPinRecord(
    deliveryKey: string,
    requestedGeneration?: number,
    options?: {
      readonly requesterDmChatId?: string | undefined
      readonly taskId?: string | undefined
      readonly ownerMemberId?: string | null | undefined
      readonly ownerPersonKey?: string | null | undefined
      readonly projectCodeOverride?: string | undefined
    },
  ): PinnedDeliveryRecord {
    const active = this.currentActiveState()
    const targetSnapshot = this.resolveGenerationForAdmission(active, requestedGeneration)
    let revision = this.revisions.get(targetSnapshot.revisionId)
    let route = targetSnapshot.boundRoute
    let snapshotVersion = targetSnapshot.snapshotVersion
    let snapshotPath = targetSnapshot.snapshotPath
    let groupReadable = targetSnapshot.groupReadable
    let routeId = targetSnapshot.routeId
    let boundGroupChatId = targetSnapshot.boundGroupChatId
    let recipientPolicy = targetSnapshot.recipientPolicy
      ?? route?.recipientPolicy
      ?? revision?.manifest?.desiredAudience.groupDeliveryPolicy
      ?? null
    let audienceScope: PublicationAudienceScope | undefined = targetSnapshot.audienceScope

    if (
      options?.projectCodeOverride !== undefined
      && revision?.projectCode !== options.projectCodeOverride
    ) {
      const overrideTarget = this.listProjectTargets(options.projectCodeOverride)
        .find(ptr => ptr.status === 'active')
      if (overrideTarget !== undefined) {
        const overrideRev = this.revisions.get(overrideTarget.activeRevisionId)
        if (overrideRev !== undefined && (overrideRev.revokedAt === undefined || overrideRev.revokedAt === null)) {
          revision = overrideRev
          snapshotVersion = overrideRev.snapshotVersion
          snapshotPath = overrideRev.snapshotPath
          const projectRoute = this.activeBoundGroupRoute(options.projectCodeOverride)
          route = projectRoute
          routeId = projectRoute?.routeId ?? null
          boundGroupChatId = projectRoute?.chatId ?? null
          groupReadable = projectRoute?.groupReadable ?? overrideRev.manifest?.desiredAudience.groupReadable ?? false
          recipientPolicy = projectRoute?.recipientPolicy
            ?? overrideRev.manifest?.desiredAudience.groupDeliveryPolicy
            ?? null
          audienceScope = overrideRev.audienceScope
        }
      }
    }

    if (!revision) {
      throw new Error(`Deployment revision '${targetSnapshot.revisionId}' is missing during admission`)
    }
    const resolvedAudienceScope: PublicationAudienceScope = audienceScope
      ?? revision.audienceScope
      ?? ((revision.manifest?.desiredAudience.readers.length ?? 0) > 0
        || (revision.manifest?.desiredAudience.approvers.length ?? 0) > 0
        ? 'narrow'
        : 'project_members')
    return {
      deliveryKey,
      taskId: options?.taskId ?? deterministicPublishedTaskId(deliveryKey),
      tenantId: revision.tenantId,
      projectCode: revision.projectCode,
      revisionId: revision.revisionId,
      generation: targetSnapshot.generation,
      snapshotVersion,
      snapshotPath,
      groupReadable,
      routeId,
      boundGroupChatId,
      recipientPolicy,
      boundRoute: route,
      requesterDmChatId: options?.requesterDmChatId ?? null,
      resultDeliveryStatus: 'pending',
      groupNoticeStatus: 'pending',
      audienceScope: resolvedAudienceScope,
      resultMessageId: null,
      resultDestination: null,
      webCapabilityRevoked: false,
      projectCapabilityRevoked: false,
      pinnedAuthorizationSeq: this.currentAuthorizationSeq(),
      pinnedMembershipAuthSeq: this.currentMembershipAuthSeq(),
      ownerMemberId: options?.ownerMemberId ?? null,
      ownerPersonKey: options?.ownerPersonKey ?? null,
      pinnedAt: this.nowIso(),
    }
  }

  /**
   * Atomically pin an admitted delivery to either its explicitly carried generation (preserved across
   * multiple promotions until settlement) or the current active deployment generation. Denies any
   * unknown generation without remapping to the active revision. Repeated calls for the same
   * `deliveryKey` return the already-pinned immutable record without moving it to another generation.
   *
   * @param deliveryKey - Canonical ingress delivery key.
   * @param requestedGeneration - Optional deployment generation carried by ingress at admission.
   * @param options - Optional admission metadata such as verified requester DM chat ID and server-derived owner identity.
   * @returns Durable admission pin binding this delivery to one immutable revision, snapshot, and route policy.
   */
  pinDeliveryForAdmission(
    deliveryKey: string,
    requestedGeneration?: number,
    options?: {
      readonly requesterDmChatId?: string | undefined
      readonly taskId?: string | undefined
      readonly ownerMemberId?: string | null | undefined
      readonly ownerPersonKey?: string | null | undefined
      readonly projectCodeOverride?: string | undefined
    },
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
      const record = this.buildDeliveryPinRecord(deliveryKey, requestedGeneration, options)
      this.stampCurrentSchemaVersionLocked()
      await this.pinnedDeliveries.put(deliveryKey, record)
      return record
    })
  }

  /**
   * Atomically pin one admitted private project assignment directly to its authoritative
   * multi-project revision and target generation without consulting the legacy IM `current`
   * deployment pointer. Repeated calls for the same `deliveryKey` keep the original pin.
   *
   * @param input - Assignment delivery key, task ID, pinned revision/generation, and server-derived owner identity.
   * @returns Durable admission pin for project-assignment execution and seat spawning.
   */
  pinProjectAssignmentDelivery(input: {
    readonly deliveryKey: string
    readonly taskId: string
    readonly revisionId: string
    readonly targetGeneration: number
    readonly ownerMemberId: string
    readonly ownerPersonKey: string | null
  }): Promise<PinnedDeliveryRecord> {
    return this.mutate(async () => {
      const existing = this.pinnedDeliveries.get(input.deliveryKey)
      if (existing) {
        if (existing.revisionId !== input.revisionId) {
          throw new CloudDeploymentError(
            'CAS_CONFLICT',
            409,
            `Project assignment delivery '${input.deliveryKey}' is already pinned to revision '${existing.revisionId}'; cannot remap to '${input.revisionId}'`,
          )
        }
        return existing
      }
      const revision = this.revisions.get(input.revisionId)
      if (!revision || revision.manifest === null) {
        throw new CloudDeploymentError(
          'REVISION_NOT_FOUND',
          404,
          `Published revision '${input.revisionId}' does not exist for project assignment admission`,
        )
      }
      if (revision.revokedAt !== undefined && revision.revokedAt !== null) {
        throw new CloudDeploymentError(
          'GRANT_REVOKED',
          403,
          `Published revision '${input.revisionId}' has been revoked`,
        )
      }
      if (revision.snapshotVersion === null || revision.snapshotPath === null) {
        throw new CloudDeploymentError(
          'REVISION_NOT_ACTIVE',
          409,
          `Published revision '${input.revisionId}' is missing its immutable snapshot directory`,
        )
      }
      const audienceScope: PublicationAudienceScope = revision.audienceScope
        ?? ((revision.manifest.desiredAudience.readers.length > 0
          || revision.manifest.desiredAudience.approvers.length > 0)
          ? 'narrow'
          : 'project_members')
      const record: PinnedDeliveryRecord = {
        deliveryKey: input.deliveryKey,
        taskId: input.taskId,
        tenantId: revision.tenantId,
        projectCode: revision.projectCode,
        revisionId: revision.revisionId,
        generation: input.targetGeneration,
        snapshotVersion: revision.snapshotVersion,
        snapshotPath: revision.snapshotPath,
        groupReadable: false,
        routeId: null,
        boundGroupChatId: null,
        recipientPolicy: 'dm_only',
        boundRoute: null,
        requesterDmChatId: null,
        resultDeliveryStatus: 'pending',
        groupNoticeStatus: 'pending',
        audienceScope,
        resultMessageId: null,
        resultDestination: null,
        webCapabilityRevoked: false,
        projectCapabilityRevoked: false,
        pinnedAuthorizationSeq: this.currentAuthorizationSeq(),
        pinnedMembershipAuthSeq: this.currentMembershipAuthSeq(),
        ownerMemberId: input.ownerMemberId,
        ownerPersonKey: input.ownerPersonKey,
        pinnedAt: this.nowIso(),
      }
      this.stampCurrentSchemaVersionLocked()
      await this.pinnedDeliveries.put(input.deliveryKey, record)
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
   * @param correlation - Optional Feishu provider message ID and destination recorded on receipt settlement.
   * @returns Updated pinned delivery record, or undefined when the delivery is not pinned.
   */
  recordPinnedDeliveryOutcome(
    deliveryKey: string,
    purpose: 'result' | 'group_notice',
    outcome: 'confirmed' | 'lost',
    correlation?: { readonly messageId?: string | null | undefined; readonly destination?: string | null | undefined },
  ): Promise<PinnedDeliveryRecord | undefined> {
    return this.mutate(async () => {
      const existing = this.pinnedDeliveries.get(deliveryKey)
      if (!existing) return undefined
      if (purpose === 'result' && (existing.webCapabilityRevoked === true || existing.projectCapabilityRevoked === true)) {
        for (const [key, row] of this.webDispatchAudit.entries()) {
          if (row.deliveryKey !== deliveryKey) continue
          if (row.settlementStatus === 'sent' || row.settlementStatus === 'suppressed') continue
          if (row.outcome === 'dispatched' || row.outcome === 'reserved') {
            await this.webDispatchAudit.put(key, {
              ...row,
              outcome: 'suppressed_after_revocation',
              reasonCode: row.reasonCode ?? 'CAPABILITY_DISABLED',
              settlementStatus: 'suppressed',
              providerMessageId: null,
            })
          }
        }
        return existing
      }
      const status = outcome === 'lost' ? 'unknown' : 'sent'
      const updated: PinnedDeliveryRecord = purpose === 'group_notice'
        ? { ...existing, groupNoticeStatus: status }
        : {
          ...existing,
          resultDeliveryStatus: status,
          ...(correlation?.messageId !== undefined ? { resultMessageId: correlation.messageId } : {}),
          ...(correlation?.destination !== undefined ? { resultDestination: correlation.destination } : {}),
        }
      await this.pinnedDeliveries.put(deliveryKey, updated)
      if (purpose === 'result') {
        for (const [key, row] of this.webDispatchAudit.entries()) {
          if (row.deliveryKey !== deliveryKey) continue
          if (row.settlementStatus === 'suppressed') continue
          await this.webDispatchAudit.put(key, {
            ...row,
            settlementStatus: status,
            ...(correlation?.messageId !== undefined && correlation.messageId !== null
              ? { providerMessageId: correlation.messageId }
              : {}),
            ...(correlation?.destination !== undefined && correlation.destination !== null
              ? { destination: correlation.destination }
              : {}),
          })
        }
      }
      return updated
    })
  }

  /**
   * Resolve the complete immutable manifest execution policy (prompt, model/seat routes, tool allowlists,
   * snapshot files, and recipient policy) for a pinned delivery. Returns `undefined` for seeded `rev-0`
   * deliveries that have no published manifest.
   *
   * @param pin - Durable delivery pin created at admission time.
   * @param options - Optional audience and live web readiness overrides for effective tool resolution.
   * @returns Resolved published execution policy, or undefined when the pinned revision has no manifest.
   */
  resolvePinnedExecution(
    pin: PinnedDeliveryRecord,
    options?: {
      readonly audience?: CapabilityAudience | undefined
      readonly webReadiness?: CloudWebReadinessSnapshot | undefined
      readonly projectReadiness?: CloudProjectWorkspaceReadinessSnapshot | undefined
    },
  ): PinnedManifestExecution | undefined {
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
    const audience: CapabilityAudience = options?.audience ?? 'private'
    const availableOptionalTools = options?.webReadiness !== undefined
      ? availableOptionalWebToolsFromReadiness(options.webReadiness)
      : undefined
    const disabledCapabilities = !isTeam
      ? this.listDisabledCapabilities(manifest.target.id)
      : []
    const disabledProjectCapabilities = this.listDisabledProjectCapabilities(manifest.target.id, revision.projectCode)
    const seatMap = new Map<string, CloudReleaseSeat>()
    const seatAllowedTools = new Map<string, ReadonlySet<string>>()
    for (const seat of manifest.seats) {
      if (seat.role === 'seat') {
        seatMap.set(seat.seatId, seat)
        seatAllowedTools.set(seat.seatId, resolvePublishedSeatAllowedTools(seat, 'team-seat', {
          manifestVersion: manifest.manifestVersion,
          sourceKind: manifest.sourceKind,
          audience,
          ...(options?.projectReadiness !== undefined ? { projectReadiness: options.projectReadiness } : {}),
          disabledProjectCapabilities,
          revisionApprovedAtSeq: revision.approvedAtSeq ?? null,
        }))
      }
    }
    const leadAllowedTools = resolvePublishedSeatAllowedTools(leadSeat, isTeam ? 'team-lead' : 'private', {
      manifestVersion: manifest.manifestVersion,
      sourceKind: manifest.sourceKind,
      audience,
      ...(availableOptionalTools !== undefined ? { availableOptionalTools } : {}),
      disabledCapabilities,
      revisionApprovedAtSeq: revision.approvedAtSeq ?? null,
      ...(options?.webReadiness !== undefined ? { groupWebGrantsSupported: options.webReadiness.groupWebGrantsSupported } : {}),
      ...(options?.projectReadiness !== undefined ? { projectReadiness: options.projectReadiness } : {}),
      disabledProjectCapabilities,
    })
    const generationRecord = this.generations.get(String(pin.generation))
    const boundRoute = pin.boundRoute !== undefined
      ? pin.boundRoute
      : (generationRecord !== undefined
        ? generationRecord.boundRoute
        : (pin.routeId !== undefined && pin.routeId !== null ? this.feishuRoutes.get(pin.routeId) ?? null : null))
    const recipientPolicy = pin.recipientPolicy ?? boundRoute?.recipientPolicy ?? manifest.desiredAudience.groupDeliveryPolicy
    const audienceScope: PublicationAudienceScope = pin.audienceScope
      ?? generationRecord?.audienceScope
      ?? revision.audienceScope
      ?? (manifest.desiredAudience.readers.length > 0 || manifest.desiredAudience.approvers.length > 0
        ? 'narrow'
        : 'project_members')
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
      audienceScope,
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
        legacyPrivilegesDisabled: true,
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
      authKind: 'legacy_bearer',
    }
  }

  /**
   * Return all historic legacy admin token records (redacted; token hashes omitted)
   * retained across v1 → v2 schema migration.
   *
   * @returns Historical legacy token metadata records.
   */
  listHistoricalAdminTokens(): readonly Omit<AdminTokenRecord, 'tokenHash'>[] {
    return tableValues(this.adminTokens).map(({ tokenHash: _hash, ...rest }) => rest)
  }

  /**
   * Read the durable singleton organization state (fenced register generation and migration metadata).
   *
   * @returns Current `OrgStateRecord`.
   */
  currentOrgState(): OrgStateRecord {
    const state = this.orgState.get('current')
    if (!state) throw new Error('Organization state is not initialized')
    return state
  }

  /**
   * Look up an enrolled member device record by ID.
   *
   * @param deviceId - Enrolled device identifier.
   * @returns Stored device record, or `undefined` if unknown.
   */
  getOrgDevice(deviceId: string): OrgDeviceRecord | undefined {
    return this.orgDevices.get(deviceId)
  }

  /**
   * List enrolled device records belonging to a specific organization member.
   *
   * @param memberId - Organization member identifier.
   * @returns Enrolled device records owned by `memberId`.
   */
  listOrgDevicesForMember(memberId: string): readonly OrgDeviceRecord[] {
    const tenantId = this.getInventory().tenantId
    return tableValues(this.orgDevices).filter(d => d.tenantId === tenantId && d.memberId === memberId)
  }

  /**
   * Authenticate an enrolled organization member device bearer token (`dsh-dev.<deviceId>.<secret>`).
   * Rejects removed members (invalidating all their devices), revoked single devices (leaving other
   * devices usable), wrong-tenant tokens, legacy tokens, and participant room credentials.
   *
   * @param bearerToken - Raw bearer token string without the `Bearer ` prefix.
   * @returns Authenticated organization device identity.
   */
  authenticateDeviceToken(bearerToken: string): AuthenticatedOrgDevice {
    const match = /^dsh-dev\.([0-9a-f-]{36})\.([a-zA-Z0-9_-]{24,256})$/.exec(bearerToken.trim())
    if (!match?.[1] || !match[2] || !z.uuid().safeParse(match[1]).success) {
      throw new CloudDeploymentError('INVALID_DEVICE_CREDENTIAL', 401, 'Valid enrolled device credential is required')
    }
    const deviceId = match[1]
    const secretPart = match[2]
    const device = this.orgDevices.get(deviceId)
    if (!device) {
      throw new CloudDeploymentError('INVALID_DEVICE_CREDENTIAL', 401, 'Device credential is not recognized')
    }
    if (!constantTimeHexEqual(sha256Hex(secretPart), device.tokenHash)) {
      throw new CloudDeploymentError('INVALID_DEVICE_CREDENTIAL', 401, 'Device credential is invalid')
    }
    const expectedTenant = this.getInventory().tenantId
    if (device.tenantId !== expectedTenant) {
      throw new CloudDeploymentError('TENANT_MISMATCH', 403, 'Device credential belongs to a different organization')
    }
    const member = this.orgMembers.get(device.memberId)
    if (!member || member.tenantId !== expectedTenant) {
      throw new CloudDeploymentError('MEMBER_NOT_FOUND', 401, 'Member account for this device does not exist')
    }
    if (member.status !== 'active') {
      throw new CloudDeploymentError('MEMBER_REMOVED', 403, 'Member account has been removed from this organization')
    }
    if (device.status !== 'active') {
      throw new CloudDeploymentError('DEVICE_REVOKED', 401, 'This device credential has been revoked')
    }
    return {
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
  }

  /**
   * Authenticate an active enrolled device by ID and return its registered public key for
   * server-verifiable cryptographic action proofs (rejects removed members and revoked devices).
   *
   * @param deviceId - Enrolled device UUID.
   * @returns Authenticated organization device identity and registered SPKI public key PEM.
   */
  authenticateActiveDeviceForProof(deviceId: string): {
    readonly device: AuthenticatedOrgDevice
    readonly publicKeyPem: string
  } {
    const trimmed = deviceId.trim()
    if (!z.uuid().safeParse(trimmed).success) {
      throw new CloudDeploymentError('INVALID_DEVICE_CREDENTIAL', 401, 'Valid enrolled device identifier is required')
    }
    const device = this.orgDevices.get(trimmed)
    if (!device) {
      throw new CloudDeploymentError('INVALID_DEVICE_CREDENTIAL', 401, 'Enrolled device is not recognized')
    }
    const expectedTenant = this.getInventory().tenantId
    if (device.tenantId !== expectedTenant) {
      throw new CloudDeploymentError('TENANT_MISMATCH', 403, 'Enrolled device belongs to a different organization')
    }
    const member = this.orgMembers.get(device.memberId)
    if (!member || member.tenantId !== expectedTenant) {
      throw new CloudDeploymentError('MEMBER_NOT_FOUND', 401, 'Member account for this device does not exist')
    }
    if (member.status !== 'active' || member.removedAt !== null) {
      throw new CloudDeploymentError('MEMBER_REMOVED', 403, 'Member account has been removed from this organization')
    }
    if (device.status !== 'active' || device.revokedAt !== null) {
      throw new CloudDeploymentError('DEVICE_REVOKED', 401, 'This device credential has been revoked')
    }
    return {
      device: {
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
      },
      publicKeyPem: device.publicKeyPem,
    }
  }

  /**
   * Authenticate a short-lived, revocable SSH-verified HTTPS administration session token
   * (`dsh-admsess.<sessionId>.<secret>`). Live host-register freshness and grant generation are
   * additionally re-checked inside the sole writer at every privileged decision.
   *
   * @param sessionToken - Raw session token string without `Bearer ` prefix.
   * @param boundDevice - Optional enrolled device context that must match the session's member/device.
   * @returns Authenticated SSH-verified administrator principal.
   */
  authenticateAdminSessionToken(
    sessionToken: string,
    boundDevice?: AuthenticatedOrgDevice,
  ): AuthenticatedAdmin {
    const match = /^dsh-admsess\.([0-9a-f-]{36})\.([a-zA-Z0-9_-]{24,256})$/.exec(sessionToken.trim())
    if (!match?.[1] || !match[2] || !z.uuid().safeParse(match[1]).success) {
      throw new CloudDeploymentError('ADMIN_SESSION_REQUIRED', 401, 'Valid SSH-verified administrator session is required')
    }
    const sessionId = match[1]
    const secretPart = match[2]
    const session = this.adminSessions.get(sessionId)
    if (!session) {
      throw new CloudDeploymentError('ADMIN_SESSION_REQUIRED', 401, 'Administrator session is not recognized')
    }
    if (!constantTimeHexEqual(sha256Hex(secretPart), session.sessionTokenHash)) {
      throw new CloudDeploymentError('ADMIN_SESSION_REQUIRED', 401, 'Administrator session credential is invalid')
    }
    const expectedTenant = this.getInventory().tenantId
    if (session.tenantId !== expectedTenant) {
      throw new CloudDeploymentError('TENANT_MISMATCH', 403, 'Administrator session belongs to a different organization')
    }
    if (session.revokedAt !== null) {
      throw new CloudDeploymentError('ADMIN_SESSION_REVOKED', 403, 'Administrator session has been revoked')
    }
    if (this.now() >= Date.parse(session.expiresAt)) {
      throw new CloudDeploymentError('ADMIN_SESSION_EXPIRED', 401, 'Administrator session has expired; re-verify over SSH')
    }
    if (boundDevice && (boundDevice.memberId !== session.memberId || boundDevice.deviceId !== session.deviceId)) {
      throw new CloudDeploymentError('ADMIN_SESSION_REQUIRED', 403, 'Administrator session does not match authenticated device')
    }
    const member = this.orgMembers.get(session.memberId)
    if (!member || member.status !== 'active') {
      throw new CloudDeploymentError('MEMBER_REMOVED', 403, 'Administrator member account is no longer active')
    }
    const device = this.orgDevices.get(session.deviceId)
    if (!device || device.status !== 'active') {
      throw new CloudDeploymentError('DEVICE_REVOKED', 401, 'Administrator device has been revoked')
    }
    return {
      tokenId: session.sessionId,
      tenantId: session.tenantId,
      label: `${member.displayName} (${device.label})`,
      authorizedProjects: [...session.authorizedProjects],
      authKind: 'ssh_session',
      memberId: session.memberId,
      displayName: member.displayName,
      deviceId: session.deviceId,
      sessionId: session.sessionId,
      sshPrincipal: session.sshPrincipal,
      grantGeneration: session.grantGeneration,
      registerGeneration: session.registerGeneration,
    }
  }

  /**
   * Authenticate any presented admin credential header — distinguishing SSH-verified admin sessions
   * from legacy bearer tokens (which are denied for privileged operations) and member device tokens.
   *
   * @param bearerToken - Raw bearer token presented on an admin route.
   * @returns Authenticated admin principal (tagged by `authKind`).
   */
  authenticateAnyAdminCredential(bearerToken: string): AuthenticatedAdmin {
    const trimmed = bearerToken.trim()
    if (trimmed.startsWith('dsh-admsess.')) {
      return this.authenticateAdminSessionToken(trimmed)
    }
    if (trimmed.startsWith('dsh-dev.')) {
      this.authenticateDeviceToken(trimmed)
      throw new CloudDeploymentError(
        'ADMIN_SESSION_REQUIRED',
        403,
        'Member device credentials cannot perform administration operations; SSH administrator verification is required',
      )
    }
    return this.authenticateAdminToken(trimmed)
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
      await this.assertPrivilegedAdminLocked(actor)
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
      const webReadiness = await this.resolveWebReadiness()
      const connectorReadiness = await this.resolveConnectorReadiness()
      const projectReadiness = await this.resolveProjectReadiness()
      const report = validateCloudReleaseManifest(manifest, {
        checkedBy: 'linux-runtime',
        inventory: this.getInventory(),
        ...(webReadiness !== undefined ? { webReadiness } : {}),
        ...(connectorReadiness !== undefined ? { connectorReadiness } : {}),
        ...(projectReadiness !== undefined ? { projectReadiness } : {}),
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
      if (
        input.manifest.manifestVersion >= CLOUD_RELEASE_MANIFEST_V3
        || manifestRequestsOptionalWebGrants(input.manifest)
        || manifestRequestsConnectorGrants(input.manifest)
        || manifestRequestsProjectGrants(input.manifest)
      ) {
        throw new CloudDeploymentError(
          'OPTIONAL_CAPABILITY_REJECTED',
          422,
          'Optional web, connector, and project capabilities require reviewed publication through an enrolled organization device (/v1/org/requests/submit)',
        )
      }
      return this.stageRevisionLocked(actor, input)
    })
  }

  private async stageRevisionLocked(actor: Pick<AuthenticatedAdmin, 'tenantId' | 'authorizedProjects' | 'tokenId'>, input: {
    readonly uploadRequestId: string
    readonly manifest: CloudReleaseManifest
    readonly files: readonly StagedFileInput[]
    readonly audienceScope?: PublicationAudienceScope | undefined
  }): Promise<{
    readonly revision: DeploymentRevisionRecord
    readonly validation: CloudReleaseValidationReport
    readonly idempotentReplay: boolean
  }> {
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
      const webReadiness = await this.resolveWebReadiness()
      const connectorReadiness = await this.resolveConnectorReadiness()
      const projectReadiness = await this.resolveProjectReadiness()
      const replayValidation = validateCloudReleaseManifest(input.manifest, {
        checkedBy: 'linux-runtime',
        inventory: this.getInventory(),
        ...(webReadiness !== undefined ? { webReadiness } : {}),
        ...(connectorReadiness !== undefined ? { connectorReadiness } : {}),
        ...(projectReadiness !== undefined ? { projectReadiness } : {}),
        enforceTenantMatch: true,
        enforceProjectGrant: true,
        enforceProvisionedCredentialRefs: true,
      })
      return { revision: existingByRequest, validation: replayValidation, idempotentReplay: true }
    }

    const webReadiness = await this.resolveWebReadiness()
    const connectorReadiness = await this.resolveConnectorReadiness()
    const projectReadiness = await this.resolveProjectReadiness()
    // Build file buffer map and reject duplicate paths cleanly before touching disk.
    const stagedMap = new Map<string, Buffer>()
    for (const file of input.files) {
      if (!isSafeRelativeReleasePath(file.relativePath) || stagedMap.has(file.relativePath)) {
        const invalidReport = validateCloudReleaseManifest(input.manifest, {
          checkedBy: 'linux-runtime',
          inventory: this.getInventory(),
          ...(webReadiness !== undefined ? { webReadiness } : {}),
          ...(connectorReadiness !== undefined ? { connectorReadiness } : {}),
          ...(projectReadiness !== undefined ? { projectReadiness } : {}),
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

    // Enforce unified disclosure policy (`employee_attachment`) on every attached release file before staging!
    const stagedDestinationScope: PublicationAudienceScope = input.audienceScope
      ?? (input.manifest.desiredAudience.groupReadable ? 'project_members' : 'narrow')
    const validatedFileDisclosures: Record<string, DisclosureMetadata> = {}
    for (const file of input.files) {
      const fileSha = createHash('sha256').update(file.content).digest('hex')
      const parsedFileMeta = disclosureMetadataSchema.parse({
        origin: 'local_authored',
        ...file.disclosure,
      })
      const resolvedOrigins = this.projectDisclosureVerifier?.resolveAuthoritativeSourceOrigins?.({
        destinationProjectCode: input.manifest.projectCode,
        destinationAudienceScope: stagedDestinationScope,
        contentDigest: fileSha,
        sourceDigests: parsedFileMeta.sourceDigests,
        sourcePaths: [file.relativePath],
        claimedScope: parsedFileMeta.sourceAudienceScope,
        claimedSourceOrigins: parsedFileMeta.sourceOrigins,
      })
      const authoritativeSourceScope = resolvedOrigins !== undefined
        ? resolvedOrigins.narrowestScope
        : (this.projectDisclosureVerifier?.resolveAuthoritativeSourceAudienceScope(
          input.manifest.projectCode,
          [fileSha, ...parsedFileMeta.sourceDigests],
          [file.relativePath],
          parsedFileMeta.sourceAudienceScope,
        ) ?? parsedFileMeta.sourceAudienceScope)
      const authoritativeSourceOrigins = resolvedOrigins?.sourceOrigins ?? parsedFileMeta.sourceOrigins
      const fileMeta: DisclosureMetadata = {
        ...parsedFileMeta,
        ...(authoritativeSourceScope !== undefined ? { sourceAudienceScope: authoritativeSourceScope } : {}),
        ...(authoritativeSourceOrigins !== undefined && authoritativeSourceOrigins.length > 0
          ? { sourceOrigins: [...authoritativeSourceOrigins] }
          : {}),
        ...(parsedFileMeta.renewedReviewApprovalId !== undefined && parsedFileMeta.renewedReviewBoundDigest === undefined
          ? { renewedReviewBoundDigest: fileSha }
          : {}),
      }
      const allowedOriginProjects = fileMeta.sourceOrigins?.map(o => o.projectCode)
      const fileCheck = evaluateDisclosurePolicy({
        route: 'employee_attachment',
        contentDigest: fileSha,
        destinationProjectCode: input.manifest.projectCode,
        destinationAudienceScope: stagedDestinationScope,
        metadata: fileMeta,
        verifyRenewedReviewApproval: (approvalId, digest, scope, destProject) =>
          this.projectDisclosureVerifier?.verifyRenewedReviewApproval(
            input.manifest.projectCode,
            approvalId,
            digest,
            scope ?? stagedDestinationScope,
            destProject ?? input.manifest.projectCode,
            allowedOriginProjects,
          ) ?? false,
        verifyExplicitReleaseApproval: (approvalId, digest, scope, sourceProject, destProject) =>
          this.projectDisclosureVerifier?.verifyExplicitReleaseApproval(
            sourceProject ?? input.manifest.projectCode,
            approvalId,
            digest,
            scope,
            destProject ?? input.manifest.projectCode,
          ) ?? false,
      })
      if (!fileCheck.allowed) {
        await this.appendAudit({
          actorTokenId: actor.tokenId,
          action: 'deployment_stage',
          tenantId: actor.tenantId,
          projectCode: input.manifest.projectCode,
          revisionId: null,
          outcome: 'denied',
          detail: `Disclosure policy denied attached file '${file.relativePath}': ${fileCheck.code}`,
        })
        throw new CloudDeploymentError(fileCheck.code, 403, fileCheck.reason)
      }
      if (
        file.disclosure !== undefined
        || (fileMeta.sourceOrigins !== undefined && fileMeta.sourceOrigins.length > 0)
        || fileMeta.sourceAudienceScope !== undefined
      ) {
        validatedFileDisclosures[file.relativePath] = fileMeta
      }
    }

    const validation = validateCloudReleaseManifest(input.manifest, {
      checkedBy: 'linux-runtime',
      inventory: this.getInventory(),
      ...(webReadiness !== undefined ? { webReadiness } : {}),
      ...(connectorReadiness !== undefined ? { connectorReadiness } : {}),
      ...(projectReadiness !== undefined ? { projectReadiness } : {}),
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
      if (Object.keys(validatedFileDisclosures).length > 0) {
        const disclosuresDir = join(this.stateDirectory, 'deployments', 'disclosures')
        await mkdir(disclosuresDir, { recursive: true, mode: 0o700 })
        await writeFile(
          join(disclosuresDir, `${revisionId}.json`),
          JSON.stringify(validatedFileDisclosures),
          { mode: 0o600 },
        )
      }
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
      await this.assertPrivilegedAdminLocked(actor)
      const target = this.revisions.get(input.revisionId)
      if (!target) {
        throw new CloudDeploymentError('REVISION_NOT_FOUND', 404, `Revision '${input.revisionId}' does not exist`)
      }
      if (
        (target.revokedAt !== undefined && target.revokedAt !== null)
        || (target.status === 'failed' && target.lastError?.startsWith('Revoked before binary rollback') === true)
      ) {
        throw new CloudDeploymentError('GRANT_REVOKED', 403, `Revision '${target.revisionId}' was explicitly revoked and cannot be activated`)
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
      await this.assertPrivilegedAdminLocked(actor)
      const target = this.revisions.get(input.targetRevisionId)
      if (!target) {
        throw new CloudDeploymentError('REVISION_NOT_FOUND', 404, `Revision '${input.targetRevisionId}' does not exist`)
      }
      if (target.revokedAt !== undefined && target.revokedAt !== null) {
        throw new CloudDeploymentError('GRANT_REVOKED', 403, `Revision '${target.revisionId}' was explicitly revoked and cannot be rolled back to`)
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
      await this.assertPrivilegedAdminLocked(actor)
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
      const isProjectTargetActive = this.isRevisionActiveForProjectLocked(input.projectCode, target.revisionId)
      if (!isProjectTargetActive) {
        throw new CloudDeploymentError(
          'REVISION_NOT_ACTIVE',
          409,
          `Group binding requires the currently active revision ('${active.activeRevisionId}') or an active project target revision, not '${target.revisionId}'`,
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
        if (!this.isRevisionActiveForProjectLocked(record.projectCode, record.targetRevisionId)) {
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
        let creatorAuthorityValid = false
        const creatorSession = this.adminSessions.get(record.createdByTokenId)
        if (creatorSession !== undefined) {
          if (creatorSession.revokedAt === null && Date.parse(creatorSession.expiresAt) > nowMs) {
            const creatorMember = this.orgMembers.get(creatorSession.memberId)
            const creatorDevice = this.orgDevices.get(creatorSession.deviceId)
            if (creatorMember?.status === 'active' && creatorDevice?.status === 'active') {
              let register: TenantAdminRegister | undefined
              try {
                register = await this.loadAdminRegisterLocked()
              } catch (_registerError) {
                // Unreadable or stale host register fails closed for group binding capture.
                register = undefined
              }
              const entry = register?.admins.find(a => a.memberId === creatorSession.memberId)
              creatorAuthorityValid = Boolean(
                entry
                && entry.status === 'active'
                && entry.grantGeneration === creatorSession.grantGeneration,
              )
            }
          }
        } else {
          const creatorToken = this.adminTokens.get(record.createdByTokenId)
          creatorAuthorityValid = Boolean(
            creatorToken
            && creatorToken.revokedAt === null
            && creatorToken.legacyPrivilegesDisabled !== true,
          )
        }
        if (!creatorAuthorityValid) {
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
      await this.assertPrivilegedAdminLocked(actor)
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
      const isPrimaryActive = record.targetRevisionId === active.activeRevisionId && revision.status === 'active'
      const isSecondaryProjectActive = !isPrimaryActive
        && this.isRevisionActiveForProjectLocked(record.projectCode, record.targetRevisionId)
      if (!isPrimaryActive && !isSecondaryProjectActive) {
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
      if (input.recipientPolicy === 'group_reply' && revision.manifest === null) {
        throw new CloudDeploymentError('REVISION_NOT_ACTIVE', 409, 'Direct group replies require a published AI employee or standing team')
      }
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

      if (isSecondaryProjectActive && this.ingressCoordinator.syncFeishuGroupRoute !== undefined) {
        await this.ingressCoordinator.syncFeishuGroupRoute({
          tenantId: record.tenantId,
          action: 'activate',
          route,
        })
        for (const existing of tableValues(this.feishuRoutes)) {
          if (
            existing.projectCode === route.projectCode
            && existing.routeId !== route.routeId
            && existing.enabled
            && existing.disabledAt === null
          ) {
            const disabledExisting: BoundFeishuGroupRoute = {
              ...existing,
              enabled: false,
              disabledAt: nowIso,
            }
            await this.feishuRoutes.put(existing.routeId, disabledExisting)
            await this.ingressCoordinator.syncFeishuGroupRoute({
              tenantId: record.tenantId,
              action: 'revoke',
              route: disabledExisting,
            })
          }
        }
        await this.feishuRoutes.put(route.routeId, route)
        const confirmedSecondary: GroupBindingChallengeRecord = {
          ...record,
          status: 'confirmed',
          confirmedAt: nowIso,
        }
        await this.groupChallenges.put(record.challengeId, confirmedSecondary)
        await this.revisions.put(revision.revisionId, { ...revision, ingressEnabled: true })
        await this.appendAudit({
          actorTokenId: actor.tokenId,
          action: 'feishu_group_binding_confirm',
          tenantId: record.tenantId,
          projectCode: record.projectCode,
          revisionId: record.targetRevisionId,
          outcome: 'ok',
          detail: `Bound multi-project Feishu group route ${route.routeId} for project ${record.projectCode}`,
        })
        return { route, challenge: redactChallenge(confirmedSecondary) }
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
      await this.assertPrivilegedAdminLocked(actor)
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
      await this.assertPrivilegedAdminLocked(actor)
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
   * Start a single-use expiring private-DM verification challenge so a pilot Feishu user
   * proves ownership of their 1:1 DM with the bot before the administrator grants access.
   *
   * @param actor - Authenticated tenant admin.
   * @param input - Feishu App ID, project code, display label, optional org member ID, and TTL.
   * @returns Redacted challenge metadata and the single-use code to send in a 1:1 bot DM.
   */
  beginParticipantVerification(actor: AuthenticatedAdmin, input: {
    readonly appId: string
    readonly projectCode: string
    readonly label: string
    readonly memberId?: string | undefined
    readonly ttlMs?: number | undefined
  }): Promise<{
    readonly challenge: RedactedParticipantChallenge
    readonly code: string
  }> {
    return this.mutate(async () => {
      await this.assertPrivilegedAdminLocked(actor)
      await this.expireStaleChallengesLocked()
      this.assertTenantAndProject(actor, actor.tenantId, input.projectCode)
      const active = this.currentActiveState()
      if (active.releasedFeishuApps[input.appId] !== undefined) {
        if (this.ingressCoordinator?.resumeFeishuApp === undefined) {
          throw new CloudDeploymentError(
            'INGRESS_PREPARE_FAILED',
            503,
            `Cannot resume Feishu App ID '${input.appId}' without an active ingress route coordinator`,
          )
        }
        try {
          await this.ingressCoordinator.resumeFeishuApp(actor.tenantId, input.appId)
        } catch (error) {
          throw new CloudDeploymentError(
            'INGRESS_PREPARE_FAILED',
            503,
            error instanceof Error ? error.message : `Failed to resume Feishu listener for '${input.appId}' on ingress`,
          )
        }
        const remainingReleased = omitRecordKey(active.releasedFeishuApps, input.appId)
        await this.activeState.put('current', {
          ...active,
          releasedFeishuApps: remainingReleased,
          updatedAt: this.nowIso(),
        })
      }
      const memberId = input.memberId?.trim() || null
      if (memberId !== null) {
        const existingMember = this.orgMembers.get(memberId)
        if (!existingMember || existingMember.status !== 'active' || existingMember.tenantId !== actor.tenantId) {
          throw new CloudDeploymentError('MEMBER_NOT_FOUND', 404, `Organization member '${memberId}' is not active`)
        }
      }
      const ttlMs = Math.min(Math.max(input.ttlMs ?? 900_000, 1_000), 900_000)
      const nowMs = this.now()
      const nowIso = new Date(nowMs).toISOString()
      const expiresAt = new Date(nowMs + ttlMs).toISOString()
      const challengeId = randomUUID()
      const code = generateParticipantChallengeCode()
      const record: ParticipantVerificationChallengeRecord = {
        challengeId,
        tenantId: actor.tenantId,
        appId: input.appId.trim(),
        projectCode: input.projectCode.trim(),
        label: input.label.trim(),
        memberId,
        codeHash: sha256Hex(code),
        status: 'pending',
        expiresAt,
        capturedChatId: null,
        capturedPerson: null,
        capturedAt: null,
        capturedByEventId: null,
        confirmedAt: null,
        createdByTokenId: actor.tokenId,
        createdAt: nowIso,
      }
      await this.participantChallenges.put(challengeId, record)
      await this.appendAudit({
        actorTokenId: actor.tokenId,
        action: 'feishu_participant_verify_begin',
        tenantId: actor.tenantId,
        projectCode: record.projectCode,
        revisionId: active.activeRevisionId,
        outcome: 'ok',
        detail: `Started single-use private DM verification challenge ${challengeId} for '${record.label}' (${record.appId})`,
      })
      return { challenge: redactParticipantChallenge(record), code }
    })
  }

  /**
   * Read the redacted status of one participant private-DM verification challenge.
   *
   * @param actor - Authenticated tenant admin.
   * @param challengeId - Challenge UUID.
   * @returns Redacted participant verification challenge.
   */
  getParticipantVerificationStatus(actor: AuthenticatedAdmin, challengeId: string): Promise<RedactedParticipantChallenge> {
    return this.mutate(async () => {
      await this.expireStaleChallengesLocked()
      const record = this.participantChallenges.get(challengeId)
      if (!record) {
        throw new CloudDeploymentError('CHALLENGE_NOT_FOUND', 404, `Participant verification challenge '${challengeId}' not found`)
      }
      this.assertTenantAndProject(actor, record.tenantId, record.projectCode)
      return redactParticipantChallenge(record)
    })
  }

  /**
   * Cancel a pending or captured participant private-DM verification challenge.
   *
   * @param actor - Authenticated tenant admin.
   * @param challengeId - Challenge UUID.
   * @returns Updated redacted challenge.
   */
  cancelParticipantVerification(actor: AuthenticatedAdmin, challengeId: string): Promise<RedactedParticipantChallenge> {
    return this.mutate(async () => {
      await this.assertPrivilegedAdminLocked(actor)
      await this.expireStaleChallengesLocked()
      const record = this.participantChallenges.get(challengeId)
      if (!record) {
        throw new CloudDeploymentError('CHALLENGE_NOT_FOUND', 404, `Participant verification challenge '${challengeId}' not found`)
      }
      this.assertTenantAndProject(actor, record.tenantId, record.projectCode)
      if (record.status === 'confirmed' || record.status === 'cancelled' || record.status === 'expired') {
        return redactParticipantChallenge(record)
      }
      const updated: ParticipantVerificationChallengeRecord = { ...record, status: 'cancelled' }
      await this.participantChallenges.put(challengeId, updated)
      await this.appendAudit({
        actorTokenId: actor.tokenId,
        action: 'feishu_participant_verify_cancel',
        tenantId: record.tenantId,
        projectCode: record.projectCode,
        revisionId: this.currentActiveState().activeRevisionId,
        outcome: 'ok',
        detail: `Cancelled participant verification challenge ${challengeId}`,
      })
      return redactParticipantChallenge(updated)
    })
  }

  /**
   * Consume a verified 1:1 Feishu `p2p` message carrying a single-use participant verification code.
   * Captures the sender's verified Feishu identity and DM chat without granting access until the
   * administrator explicitly confirms the grant in Desktop.
   *
   * @param event - Authenticated 1:1 Feishu private DM event forwarded from ingress.
   * @returns Capture result identifying the matched challenge, or denial reason.
   */
  consumeParticipantVerificationChallenge(event: {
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
    readonly text: string
    readonly eventId: string
  }): Promise<
    | { readonly matched: true; readonly challenge: RedactedParticipantChallenge }
    | { readonly matched: false; readonly reason: string }
  > {
    return this.mutate(async () => {
      await this.expireStaleChallengesLocked()
      if (event.chatType !== 'p2p') {
        return { matched: false, reason: 'Participant verification requires a 1:1 private DM with the bot, not a group chat' }
      }
      if (Array.from(tableValues(this.feishuRoutes)).some(route => route.chatId === event.chatId)) {
        return { matched: false, reason: 'Refused participant verification from a bound group chat' }
      }
      const extracted = extractParticipantChallengeCode(event.text)
      if (extracted === undefined) {
        return { matched: false, reason: 'Message does not contain a valid single-use participant verification code' }
      }
      const candidateHash = sha256Hex(extracted)
      const nowMs = this.now()
      const preferredOpenId = event.senderIds?.open_id?.trim()
      const capturedPerson: VerifiedPerson = preferredOpenId
        ? {
          provider: 'feishu',
          appId: event.appId,
          tenantId: event.tenantId,
          family: 'open_id',
          value: preferredOpenId,
        }
        : {
          provider: 'feishu',
          appId: event.appId,
          tenantId: event.tenantId,
          family: event.sender.family,
          value: event.sender.value,
        }
      for (const record of tableValues(this.participantChallenges)) {
        if (!constantTimeHexEqual(record.codeHash, candidateHash)) continue
        if (record.status !== 'pending') {
          return { matched: false, reason: `Participant verification challenge '${record.challengeId}' is already '${record.status}'` }
        }
        if (Date.parse(record.expiresAt) <= nowMs) {
          await this.participantChallenges.put(record.challengeId, { ...record, status: 'expired' })
          return { matched: false, reason: `Participant verification challenge '${record.challengeId}' has expired` }
        }
        if (record.appId !== event.appId) {
          return { matched: false, reason: 'Participant verification challenge belongs to a different Feishu app' }
        }
        const updated: ParticipantVerificationChallengeRecord = {
          ...record,
          status: 'captured',
          capturedChatId: event.chatId,
          capturedPerson,
          capturedAt: new Date(nowMs).toISOString(),
          capturedByEventId: event.eventId,
        }
        await this.participantChallenges.put(record.challengeId, updated)
        await this.appendAudit({
          actorTokenId: null,
          action: 'feishu_participant_verify_capture',
          tenantId: record.tenantId,
          projectCode: record.projectCode,
          revisionId: this.currentActiveState().activeRevisionId,
          outcome: 'ok',
          detail: `Captured verified 1:1 DM for challenge ${record.challengeId} (${capturedPerson.family}:${capturedPerson.value})`,
        })
        return { matched: true, challenge: redactParticipantChallenge(updated) }
      }
      return { matched: false, reason: 'No matching pending participant verification challenge found' }
    })
  }

  /**
   * Confirm a captured participant verification challenge, activating their verified 1:1 DM
   * operator binding on ingress and persisting an explicit per-user Feishu access grant.
   *
   * @param actor - Authenticated tenant administrator with active SSH-verified session.
   * @param input - Captured challenge UUID.
   * @returns Persisted active participant grant and confirmed challenge.
   */
  confirmParticipantGrant(actor: AuthenticatedAdmin, input: {
    readonly challengeId: string
  }): Promise<{
    readonly participant: FeishuParticipantGrantRecord
    readonly challenge: RedactedParticipantChallenge
  }> {
    return this.mutate(async () => {
      await this.assertPrivilegedAdminLocked(actor)
      await this.expireStaleChallengesLocked()
      const record = this.participantChallenges.get(input.challengeId)
      if (!record) {
        throw new CloudDeploymentError('CHALLENGE_NOT_FOUND', 404, `Participant verification challenge '${input.challengeId}' not found`)
      }
      this.assertTenantAndProject(actor, record.tenantId, record.projectCode)
      if (record.status === 'expired') {
        throw new CloudDeploymentError('CHALLENGE_EXPIRED', 410, 'Participant verification challenge expired before confirmation')
      }
      if (record.status !== 'captured' || record.capturedChatId === null || record.capturedPerson === null) {
        throw new CloudDeploymentError(
          'CHALLENGE_INVALID_STATE',
          409,
          `Participant verification challenge '${record.challengeId}' is '${record.status}' and has not captured a verified private DM`,
        )
      }
      if (this.ingressCoordinator?.activateParticipantDmBinding === undefined) {
        throw new CloudDeploymentError(
          'INGRESS_PREPARE_FAILED',
          503,
          'Cannot activate participant private DM binding without an active ingress route coordinator',
        )
      }
      const capturedPerson = record.capturedPerson
      const capturedChatId = record.capturedChatId
      const targetKey = personKey(capturedPerson)
      const existingRows = tableValues(this.feishuParticipants).filter(row => (
        row.tenantId === record.tenantId
        && row.projectCode === record.projectCode
        && personKey(row.person) === targetKey
      ))
      if (existingRows.some(row => row.status === 'revoked')) {
        throw new CloudDeploymentError(
          'PARTICIPANT_BINDING_REVOKED',
          409,
          'Participant Feishu access was previously revoked and cannot be reactivated automatically',
        )
      }
      const operatorId = this.defaultOperatorId ?? 'operator-feishu-a'
      const nowIso = this.nowIso()
      let activated: { readonly status: 'activated' | 'revoked' | 'conflict'; readonly bindingKey: string }
      try {
        activated = await this.ingressCoordinator.activateParticipantDmBinding({
          tenantId: record.tenantId,
          operatorId,
          appId: capturedPerson.appId,
          feishuTenantId: capturedPerson.tenantId,
          dmChatId: capturedChatId,
          senderId: capturedPerson.value,
          senderFamily: capturedPerson.family,
          authorizedAt: nowIso,
        })
      } catch (error) {
        throw new CloudDeploymentError(
          'INGRESS_PREPARE_FAILED',
          503,
          error instanceof Error ? error.message : 'Failed to activate participant private DM binding on ingress',
        )
      }
      if (activated.status === 'revoked') {
        throw new CloudDeploymentError(
          'PARTICIPANT_BINDING_REVOKED',
          409,
          'Participant private DM binding is revoked on ingress',
        )
      }
      if (activated.status === 'conflict') {
        throw new CloudDeploymentError(
          'PARTICIPANT_BINDING_CONFLICT',
          409,
          'Participant already holds an active private DM binding on another chat',
        )
      }
      const activeExisting = existingRows.find(row => row.status === 'active')
      const grant: FeishuParticipantGrantRecord = activeExisting !== undefined
        ? {
          ...activeExisting,
          label: record.label,
          memberId: record.memberId ?? activeExisting.memberId,
          dmChatId: capturedChatId,
          bindingKey: activated.bindingKey,
          grantedByTokenId: actor.tokenId,
          grantedAt: nowIso,
        }
        : {
          grantId: randomUUID(),
          tenantId: record.tenantId,
          appId: capturedPerson.appId,
          projectCode: record.projectCode,
          label: record.label,
          memberId: record.memberId,
          person: capturedPerson,
          dmChatId: capturedChatId,
          bindingKey: activated.bindingKey,
          status: 'active',
          grantedByTokenId: actor.tokenId,
          grantedAt: nowIso,
          revokedAt: null,
          revokedByTokenId: null,
          revokedReason: null,
        }
      const confirmedChallenge: ParticipantVerificationChallengeRecord = {
        ...record,
        status: 'confirmed',
        confirmedAt: nowIso,
      }
      await this.feishuParticipants.put(grant.grantId, grant)
      await this.participantChallenges.put(record.challengeId, confirmedChallenge)
      await this.bumpMembershipAuthSeqLocked(record.tenantId)
      if (record.memberId !== null) {
        const member = this.orgMembers.get(record.memberId)
        if (member && member.status === 'active' && member.tenantId === record.tenantId) {
          await this.orgMembers.put(member.memberId, {
            ...member,
            feishuPerson: capturedPerson,
            updatedAt: nowIso,
          })
        }
      }
      await this.appendAudit({
        actorTokenId: actor.tokenId,
        action: 'feishu_participant_grant_confirm',
        tenantId: record.tenantId,
        projectCode: record.projectCode,
        revisionId: this.currentActiveState().activeRevisionId,
        outcome: 'ok',
        detail: `Granted Feishu participant access ${grant.grantId} to '${grant.label}' (${capturedPerson.family}:${capturedPerson.value})`,
      })
      return { participant: grant, challenge: redactParticipantChallenge(confirmedChallenge) }
    })
  }

  /**
   * Revoke an active per-user Feishu access grant and its verified private DM binding on ingress.
   *
   * @param actor - Authenticated tenant administrator with active SSH-verified session.
   * @param input - Grant UUID and optional audit reason.
   * @returns Revoked participant grant record.
   */
  revokeParticipantGrant(actor: AuthenticatedAdmin, input: {
    readonly grantId: string
    readonly reason?: string | undefined
  }): Promise<{ readonly participant: FeishuParticipantGrantRecord }> {
    return this.mutate(async () => {
      await this.assertPrivilegedAdminLocked(actor)
      const existing = this.feishuParticipants.get(input.grantId)
      if (!existing) {
        throw new CloudDeploymentError('PARTICIPANT_GRANT_NOT_FOUND', 404, `Feishu participant grant '${input.grantId}' not found`)
      }
      this.assertTenantAndProject(actor, existing.tenantId, existing.projectCode)
      if (this.ingressCoordinator?.revokeParticipantDmBinding !== undefined) {
        try {
          await this.ingressCoordinator.revokeParticipantDmBinding({
            tenantId: existing.tenantId,
            bindingKey: existing.bindingKey,
          })
        } catch (error) {
          throw new CloudDeploymentError(
            'INGRESS_PREPARE_FAILED',
            503,
            error instanceof Error ? error.message : 'Failed to revoke participant private DM binding on ingress',
          )
        }
      }
      const nowIso = this.nowIso()
      const revoked: FeishuParticipantGrantRecord = existing.status === 'revoked'
        ? existing
        : {
          ...existing,
          status: 'revoked',
          revokedAt: nowIso,
          revokedByTokenId: actor.tokenId,
          revokedReason: input.reason?.trim() || 'revoked_by_admin',
        }
      await this.feishuParticipants.put(revoked.grantId, revoked)
      if (existing.status !== 'revoked') {
        await this.bumpMembershipAuthSeqLocked(existing.tenantId)
      }
      await this.appendAudit({
        actorTokenId: actor.tokenId,
        action: 'feishu_participant_grant_revoke',
        tenantId: existing.tenantId,
        projectCode: existing.projectCode,
        revisionId: this.currentActiveState().activeRevisionId,
        outcome: 'ok',
        detail: `Revoked Feishu participant access ${revoked.grantId} (${revoked.person.family}:${revoked.person.value})`,
      })
      return { participant: revoked }
    })
  }

  /**
   * Find an active per-user Feishu access grant matching an inbound delivery identity.
   *
   * @param projectCode - Target project code of the active revision.
   * @param identity - Verified inbound Feishu identity.
   * @returns Active participant grant record, or undefined if not granted.
   */
  findActiveParticipantGrant(
    projectCode: string,
    identity: {
      readonly provider: string
      readonly appId: string
      readonly tenantId: string
      readonly senderId: string
      readonly senderFamily?: VerifiedPerson['family'] | undefined
      readonly senderIds?: {
        readonly open_id?: string | undefined
        readonly user_id?: string | undefined
        readonly union_id?: string | undefined
      } | undefined
    },
  ): FeishuParticipantGrantRecord | undefined {
    if (identity.provider !== 'feishu') return undefined
    for (const row of tableValues(this.feishuParticipants)) {
      if (row.status !== 'active' || row.revokedAt !== null) continue
      if (row.projectCode !== projectCode) continue
      if (matchesParticipantIdentity(identity, row.person)) return row
    }
    return undefined
  }

  /**
   * Check whether an inbound Feishu sender holds a revoked participant grant on `projectCode`.
   *
   * @param projectCode - Target project code.
   * @param identity - Verified inbound Feishu identity.
   * @returns True when a matching revoked grant exists.
   */
  hasRevokedParticipantGrant(
    projectCode: string,
    identity: {
      readonly provider: string
      readonly appId: string
      readonly tenantId: string
      readonly senderId: string
      readonly senderFamily?: VerifiedPerson['family'] | undefined
      readonly senderIds?: {
        readonly open_id?: string | undefined
        readonly user_id?: string | undefined
        readonly union_id?: string | undefined
      } | undefined
    },
  ): boolean {
    if (identity.provider !== 'feishu') return false
    for (const row of tableValues(this.feishuParticipants)) {
      if (row.status !== 'revoked') continue
      if (row.projectCode !== projectCode) continue
      if (matchesParticipantIdentity(identity, row.person)) return true
    }
    return false
  }

  /**
   * Look up the verified 1:1 private DM chat ID for an actively granted participant.
   *
   * @param projectCode - Target project code.
   * @param person - Verified Feishu person.
   * @returns Verified 1:1 DM chat ID, or undefined when absent or revoked.
   */
  activeParticipantDmChatFor(projectCode: string, person: VerifiedPerson): string | undefined {
    const target = personKey(person)
    for (const row of tableValues(this.feishuParticipants)) {
      if (row.status === 'active' && row.revokedAt === null && row.projectCode === projectCode && personKey(row.person) === target) {
        return row.dmChatId
      }
    }
    return undefined
  }

  /**
   * List canonical person keys for all actively granted Feishu participants on `projectCode`.
   *
   * @param projectCode - Target project code.
   * @returns Active participant person keys.
   */
  activeParticipantPersonKeys(projectCode: string): readonly string[] {
    const keys = new Set<string>()
    for (const row of tableValues(this.feishuParticipants)) {
      if (row.status === 'active' && row.revokedAt === null && row.projectCode === projectCode) {
        keys.add(personKey(row.person))
      }
    }
    return [...keys]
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
    readonly participants: readonly FeishuParticipantGrantRecord[]
    readonly participantChallenges: readonly RedactedParticipantChallenge[]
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
      const participants = Array.from(tableValues(this.feishuParticipants))
        .filter(p => p.tenantId === actor.tenantId && actor.authorizedProjects.includes(p.projectCode))
        .sort((left, right) => right.grantedAt.localeCompare(left.grantedAt))
      const participantChallenges = Array.from(tableValues(this.participantChallenges))
        .filter(c => c.tenantId === actor.tenantId && actor.authorizedProjects.includes(c.projectCode)
          && (c.status === 'pending' || c.status === 'captured'))
        .map(redactParticipantChallenge)
      const auditLog = Array.from(tableValues(this.auditLog))
        .sort((left, right) => right.seq - left.seq)
        .slice(0, 50)
      let feishuListener: CloudFeishuListenerSnapshot = {
        verification: 'unreachable',
        configuredAppId: null,
        botOpenId: null,
        listenerState: 'unknown',
        websocketState: 'unknown',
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
            ...(live.botOpenId !== undefined ? { botOpenId: live.botOpenId } : {}),
            listenerState: live.listenerState,
            ...(live.websocketState !== undefined ? { websocketState: live.websocketState } : {}),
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
        participants,
        participantChallenges,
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
    if (this.sqlitePath !== undefined && this.sqlitePath !== ':memory:') {
      const db = new DatabaseSync(this.sqlitePath, { readOnly: true, timeout: 5000 })
      try {
        const row = db.prepare('SELECT version FROM units WHERE name = ?').get(CLOUD_DEPLOYMENT_DOMAIN_NAME) as
          | { readonly version: number }
          | undefined
        if (row !== undefined) {
          if (row.version < CLOUD_DEPLOYMENT_SCHEMA_VERSION) {
            throw new CloudDeploymentError(
              'STORE_MIGRATION_REQUIRED',
              503,
              `Cloud deployment store schema v${row.version} requires verified backup and migration via ensureCloudDeploymentStoreUpgraded before opening v${CLOUD_DEPLOYMENT_SCHEMA_VERSION}`,
            )
          }
          if (row.version > CLOUD_DEPLOYMENT_SCHEMA_VERSION) {
            throw new CloudDeploymentError(
              'STORE_VERSION_NEWER',
              503,
              `Cloud deployment store schema v${row.version} is newer than supported v${CLOUD_DEPLOYMENT_SCHEMA_VERSION}`,
            )
          }
          this.schemaStampedToCurrent = true
        }
      } finally {
        db.close()
      }
    }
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

    // Schema v1 -> v2 monotonic migration: disable activation/approval privileges on all legacy bearer tokens
    // while retaining historic token IDs as historical records, and fence any loaded host admin register.
    const existingOrg = this.orgState.get('current')
    const legacyTokens = tableValues(this.adminTokens)
    const disabledIds: string[] = []
    for (const token of legacyTokens) {
      if (token.legacyPrivilegesDisabled !== true) {
        await this.adminTokens.put(token.tokenId, {
          ...token,
          legacyPrivilegesDisabled: true,
        })
        disabledIds.push(token.tokenId)
      }
    }
    let organizationName = existingOrg?.organizationName ?? this.fallbackOrganizationName
    let fencedRegisterGeneration = existingOrg?.fencedRegisterGeneration ?? 0
    let startupRegister: TenantAdminRegister | undefined
    if (this.adminRegisterPath !== undefined) {
      try {
        startupRegister = await readTenantAdminRegister(this.adminRegisterPath, tenantId, {
          minRegisterGeneration: fencedRegisterGeneration > 0 ? fencedRegisterGeneration : undefined,
          enforcePermissions: this.enforceRegisterPermissions,
        })
        organizationName = startupRegister.organizationName
        if (startupRegister.registerGeneration > fencedRegisterGeneration) {
          fencedRegisterGeneration = startupRegister.registerGeneration
        }
      } catch {
        // Register may be provisioned later or unavailable at startup; privileged operations fail closed on live reads.
      }
    }
    const nextMigration = existingOrg?.schemaMigration ?? (disabledIds.length > 0
      ? {
        fromVersion: 1,
        toVersion: 2,
        migratedAt: nowIso,
        legacyTokensDisabledAt: nowIso,
        legacyTokenIdsDisabled: disabledIds,
      }
      : null)
    const nextOrgState: OrgStateRecord = {
      id: 'current',
      tenantId,
      organizationName,
      fencedRegisterGeneration,
      revokedMemberGenerations: existingOrg?.revokedMemberGenerations ?? {},
      revokedMemberSequences: existingOrg?.revokedMemberSequences ?? {},
      revokedMemberProjectFences: existingOrg?.revokedMemberProjectFences ?? {},
      schemaMigration: nextMigration,
      updatedAt: nowIso,
    }
    await this.orgState.put('current', nextOrgState)
    if (disabledIds.length > 0) {
      await this.appendAudit({
        actorTokenId: null,
        action: 'schema_migrate_v2_disable_legacy_tokens',
        tenantId,
        projectCode: null,
        revisionId: null,
        outcome: 'ok',
        detail: `Migrated to schema v2 and disabled privileged ops on ${disabledIds.length} legacy bearer token(s)`,
      })
    }
    if (startupRegister !== undefined) {
      await this.reconcileSessionsAgainstRegisterLocked(startupRegister)
    }
  }

  /**
   * Read and validate the live host administrator register against the tenant's fenced generation.
   */
  private async loadAdminRegisterLocked(): Promise<TenantAdminRegister> {
    if (!this.adminRegisterPath) {
      throw new CloudDeploymentError(
        'ADMIN_REGISTER_UNAVAILABLE',
        503,
        'Host administrator register is not configured for this tenant',
      )
    }
    const tenantId = this.getInventory().tenantId
    const org = this.currentOrgState()
    try {
      const register = await readTenantAdminRegister(this.adminRegisterPath, tenantId, {
        minRegisterGeneration: org.fencedRegisterGeneration > 0 ? org.fencedRegisterGeneration : undefined,
        enforcePermissions: this.enforceRegisterPermissions,
      })
      if (
        register.registerGeneration > org.fencedRegisterGeneration
        || register.organizationName !== org.organizationName
      ) {
        await this.orgState.put('current', {
          ...org,
          organizationName: register.organizationName,
          fencedRegisterGeneration: Math.max(org.fencedRegisterGeneration, register.registerGeneration),
          updatedAt: this.nowIso(),
        })
      }
      return register
    } catch (error) {
      if (error instanceof AdminRegisterError) {
        if (error.code === 'ADMIN_REGISTER_STALE') {
          throw new CloudDeploymentError('ADMIN_REGISTER_STALE', 503, error.message)
        }
        throw new CloudDeploymentError('ADMIN_REGISTER_UNAVAILABLE', 503, error.message)
      }
      throw new CloudDeploymentError(
        'ADMIN_REGISTER_UNAVAILABLE',
        503,
        error instanceof Error ? error.message : 'Unable to read host administrator register',
      )
    }
  }

  /**
   * Enforce live SSH-verified administrator authority inside the serialized tenant writer.
   * Rejects legacy bearer tokens, stale/missing host registers, expired/revoked sessions,
   * revoked devices, removed members, and superseded/revoked host SSH grants.
   */
  private async assertPrivilegedAdminLocked(actor: AuthenticatedAdmin): Promise<{
    readonly register: TenantAdminRegister
    readonly entry: AdminRegisterEntry
    readonly session: AdminSessionRecord
    readonly member: OrgMemberRecord
    readonly device: OrgDeviceRecord
  }> {
    if (actor.authKind !== 'ssh_session' || !actor.sessionId || !actor.memberId || !actor.deviceId) {
      throw new CloudDeploymentError(
        'LEGACY_TOKEN_PRIVILEGES_DISABLED',
        403,
        'Legacy bearer tokens cannot perform activation, approval, rollback, or organization administration; verify a named administrator over SSH',
      )
    }
    const register = await this.loadAdminRegisterLocked()
    const session = this.adminSessions.get(actor.sessionId)
    if (!session) {
      throw new CloudDeploymentError('ADMIN_SESSION_REQUIRED', 401, 'Administrator session is not recognized')
    }
    if (session.revokedAt !== null) {
      throw new CloudDeploymentError('ADMIN_SESSION_REVOKED', 403, 'Administrator session has been revoked')
    }
    if (this.now() >= Date.parse(session.expiresAt)) {
      throw new CloudDeploymentError('ADMIN_SESSION_EXPIRED', 401, 'Administrator session has expired; re-verify over SSH')
    }
    const member = this.orgMembers.get(session.memberId)
    if (!member || member.status !== 'active') {
      throw new CloudDeploymentError('MEMBER_REMOVED', 403, 'Administrator member account is not active')
    }
    const device = this.orgDevices.get(session.deviceId)
    if (!device || device.status !== 'active') {
      throw new CloudDeploymentError('DEVICE_REVOKED', 401, 'Administrator device has been revoked')
    }
    const entry = findActiveAdminInRegister(register, session.memberId)
    const org = this.currentOrgState()
    const fencedMemberGen = org.revokedMemberGenerations[session.memberId]
    if (
      !entry
      || (session.verifiedByServerAdmin && register.firstAdminBootstrapPolicy === 'hardware_required')
      || entry.sshPrincipal !== session.sshPrincipal
      || entry.grantGeneration !== session.grantGeneration
      || (fencedMemberGen !== undefined && session.grantGeneration <= fencedMemberGen)
    ) {
      await this.adminSessions.put(session.sessionId, {
        ...session,
        revokedAt: this.nowIso(),
        revokedReason: 'host_admin_grant_revoked_or_superseded',
      })
      throw new CloudDeploymentError(
        'ADMIN_GRANT_REVOKED',
        403,
        `Administrator SSH grant for '${session.memberId}' is revoked or superseded on this host`,
      )
    }
    return { register, entry, session, member, device }
  }

  private async reconcileSessionsAgainstRegisterLocked(register: TenantAdminRegister): Promise<string[]> {
    const invalidated: string[] = []
    const nowIso = this.nowIso()
    for (const session of tableValues(this.adminSessions)) {
      if (session.revokedAt !== null) continue
      const entry = findActiveAdminInRegister(register, session.memberId)
      if (!entry || entry.grantGeneration !== session.grantGeneration || entry.sshPrincipal !== session.sshPrincipal) {
        await this.adminSessions.put(session.sessionId, {
          ...session,
          revokedAt: nowIso,
          revokedReason: `register_generation_${register.registerGeneration}_reconciled`,
        })
        invalidated.push(session.sessionId)
      }
    }
    return invalidated
  }

  private firstAdminStatusLocked(register: TenantAdminRegister): FirstAdminStatus {
    const initial = register.auditLog.find(row => row.action === 'init')
    const entry = initial && findActiveAdminByPrincipal(register, initial.memberId, initial.sshPrincipal)
    let firstAdminStatus: FirstAdminStatus['firstAdminStatus'] = 'unavailable'
    if (entry && initial.grantGeneration === entry.grantGeneration) {
      firstAdminStatus = register.firstAdminBootstrapPolicy === 'hardware_required' ? 'hardware_required'
        : this.hasFirstAdminDevice(entry.memberId) ? 'claimed' : 'unclaimed'
    }
    return {
      organizationName: register.organizationName, tenantId: register.tenantId,
      firstAdminMemberId: initial?.memberId ?? '', firstAdminStatus,
    }
  }

  private hasFirstAdminDevice(memberId: string): boolean {
    return tableValues(this.orgDevices).some(device => device.memberId === memberId
      && (device.enrolledVia === 'first_admin_ssh' || device.enrolledVia === 'server_admin_bootstrap'))
  }

  /** Return first-device availability to the host's permissioned local control socket.
   * @returns Tenant identity, initial administrator, and current enrollment state.
   */
  firstAdminStatus(): Promise<FirstAdminStatus> {
    return this.mutate(async () => this.firstAdminStatusLocked(await this.loadAdminRegisterLocked()))
  }

  private async authorizeServerBootstrap(
    command: VerifySshChallengeCommand, challenge: AdminSshChallengeRecord, register: TenantAdminRegister,
  ): Promise<void> {
    const status = this.firstAdminStatusLocked(register)
    if (!this.adminRegisterPath || status.firstAdminStatus !== 'unclaimed'
      || status.firstAdminMemberId !== command.memberId || challenge.purpose !== 'first_device_enroll') {
      throw new CloudDeploymentError('ADMIN_REQUIRED', 403, 'Server administrator bootstrap is unavailable')
    }
    // The control socket is group-accessible. Only the register owner can put a grant in this directory.
    const directory = dirname(this.adminRegisterPath)
    const path = join(directory, `bootstrap-${challenge.challengeId}.grant`)
    const expected = sha256Hex(JSON.stringify([command.tenantId, command.challengeId, command.nonce,
      command.memberId, command.deviceId, command.publicKeyFingerprint, register.registerGeneration]))
    try {
      const parent = await lstat(directory)
      const owner = (await lstat(this.adminRegisterPath)).uid
      const file = await lstat(path)
      if (!parent.isDirectory() || parent.uid !== owner || (parent.mode & 0o022) !== 0
        || !file.isFile() || file.uid !== owner || (file.mode & 0o022) !== 0 || file.size !== 67
        || (this.enforceRegisterPermissions && owner !== 0)
        || await readFile(path, 'utf8') !== `${JSON.stringify(expected)}\n`) throw new Error('Grant mismatch')
    } catch {
      throw new CloudDeploymentError('ADMIN_REQUIRED', 403, 'A matching host-owned first-device grant is required')
    }
  }

  /**
   * Handle host-side restricted SSH challenge verification inside the sole writer.
   * Rejects deployment keys, shared logins, wrong principals, wrong members/devices,
   * expired challenges, and nonce replays.
   *
   * @param command - Verified SSH challenge command from `octopus-ssh-admin-verify`.
   * @returns Verification confirmation with effective host grant and register generations.
   */
  verifySshChallenge(command: VerifySshChallengeCommand): Promise<{
    readonly verified: true
    readonly challengeId: string
    readonly memberId: string
    readonly deviceId: string
    readonly grantGeneration: number
    readonly registerGeneration: number
  }> {
    return this.mutate(async () => {
      const tenantId = this.getInventory().tenantId
      if (command.tenantId !== tenantId) {
        throw new CloudDeploymentError('TENANT_MISMATCH', 403, 'SSH challenge belongs to a different organization')
      }
      const serverBootstrap = command.sshKeyKind === 'server_admin_bootstrap'
      if (!serverBootstrap && command.sshKeyKind !== 'admin_personal') {
        await this.appendAudit({
          actorTokenId: null,
          action: 'ssh_challenge_verify',
          tenantId,
          projectCode: null,
          revisionId: null,
          outcome: 'denied',
          detail: `Rejected ${command.sshKeyKind} SSH key for administrator challenge ${command.challengeId}`,
        })
        throw new CloudDeploymentError(
          'DEPLOYMENT_KEY_DENIED',
          403,
          'Deployment keys and shared logins confer no administrator approval or enrollment rights',
        )
      }
      const register = await this.loadAdminRegisterLocked()
      const entry = findActiveAdminByPrincipal(register, command.memberId, command.verifiedSshPrincipal)
      if (!entry) {
        await this.appendAudit({
          actorTokenId: null,
          action: 'ssh_challenge_verify',
          tenantId,
          projectCode: null,
          revisionId: null,
          outcome: 'denied',
          detail: `Rejected SSH principal '${command.verifiedSshPrincipal}' for member '${command.memberId}'`,
        })
        throw new CloudDeploymentError(
          'ADMIN_GRANT_REVOKED',
          403,
          `SSH principal '${command.verifiedSshPrincipal}' is not an active administrator grant for '${command.memberId}'`,
        )
      }
      const challenge = this.sshChallenges.get(command.challengeId)
      if (!challenge) {
        throw new CloudDeploymentError('CHALLENGE_NOT_FOUND', 404, 'SSH verification challenge was not found')
      }
      if (challenge.status === 'verified' || challenge.status === 'consumed') {
        await this.appendAudit({
          actorTokenId: null,
          action: 'ssh_challenge_verify',
          tenantId,
          projectCode: null,
          revisionId: null,
          outcome: 'denied',
          detail: `Rejected replayed SSH challenge ${command.challengeId}`,
        })
        throw new CloudDeploymentError('CHALLENGE_REPLAYED', 409, 'SSH challenge nonce was already used')
      }
      if (challenge.status !== 'pending') {
        throw new CloudDeploymentError('CHALLENGE_INVALID_STATE', 409, `SSH challenge is '${challenge.status}'`)
      }
      if (this.now() >= Date.parse(challenge.expiresAt)) {
        await this.sshChallenges.put(challenge.challengeId, { ...challenge, status: 'expired' })
        throw new CloudDeploymentError('CHALLENGE_EXPIRED', 401, 'SSH verification challenge has expired')
      }
      if (
        challenge.tenantId !== command.tenantId
        || challenge.memberId !== command.memberId
        || challenge.deviceId !== command.deviceId
        || challenge.devicePublicKeyFingerprint !== command.publicKeyFingerprint
        || !constantTimeHexEqual(sha256Hex(command.nonce), challenge.nonceHash)
      ) {
        await this.appendAudit({
          actorTokenId: null,
          action: 'ssh_challenge_verify',
          tenantId,
          projectCode: null,
          revisionId: null,
          outcome: 'denied',
          detail: `SSH challenge ${command.challengeId} failed tenant/member/device/key/nonce binding`,
        })
        throw new CloudDeploymentError(
          'CHALLENGE_MISMATCH',
          403,
          'SSH challenge does not match the bound organization, member, device, key fingerprint, or nonce',
        )
      }
      if (serverBootstrap) await this.authorizeServerBootstrap(command, challenge, register)
      const nowIso = this.nowIso()
      await this.sshChallenges.put(challenge.challengeId, {
        ...challenge,
        ...(serverBootstrap ? { verifiedByServerAdmin: true } : {}),
        status: 'verified',
        verifiedSshPrincipal: entry.sshPrincipal,
        verifiedGrantGeneration: entry.grantGeneration,
        verifiedRegisterGeneration: register.registerGeneration,
        verifiedAt: nowIso,
      })
      await this.appendAudit({
        actorTokenId: null,
        action: 'ssh_challenge_verify',
        tenantId,
        projectCode: null,
        revisionId: null,
        outcome: 'ok',
        detail: `Verified SSH principal '${entry.sshPrincipal}' for ${entry.memberId} device ${challenge.deviceId} (grant gen ${entry.grantGeneration})`,
      })
      return {
        verified: true,
        challengeId: challenge.challengeId,
        memberId: entry.memberId,
        deviceId: challenge.deviceId,
        grantGeneration: entry.grantGeneration,
        registerGeneration: register.registerGeneration,
      }
    })
  }

  /**
   * Synchronously fence an updated host administrator register generation inside the tenant
   * writer queue, immediately invalidating active HTTPS admin sessions and pending challenges
   * for revoked/superseded grants (persisting across restarts).
   *
   * @param command - Register generation and optional revoked member/generation details.
   * @returns Fencing acknowledgement and invalidated session IDs.
   */
  fenceAdminRegister(command: FenceAdminRegisterCommand): Promise<{
    readonly fenced: true
    readonly fencedRegisterGeneration: number
    readonly invalidatedSessionIds: readonly string[]
  }> {
    return this.mutate(async () => {
      const tenantId = this.getInventory().tenantId
      if (command.tenantId !== tenantId) {
        throw new CloudDeploymentError('TENANT_MISMATCH', 403, 'Fence command belongs to a different organization')
      }
      const org = this.currentOrgState()
      const nextFencedGen = Math.max(org.fencedRegisterGeneration, command.registerGeneration)
      const nextRevokedMap: Record<string, number> = { ...org.revokedMemberGenerations }
      if (command.revokedMemberId !== undefined) {
        const prior = nextRevokedMap[command.revokedMemberId] ?? 0
        nextRevokedMap[command.revokedMemberId] = Math.max(prior, command.revokedGrantGeneration ?? Number.MAX_SAFE_INTEGER)
      }
      const nowIso = this.nowIso()
      await this.orgState.put('current', {
        ...org,
        fencedRegisterGeneration: nextFencedGen,
        revokedMemberGenerations: nextRevokedMap,
        updatedAt: nowIso,
      })
      const invalidated: string[] = []
      if (command.revokedMemberId !== undefined) {
        for (const session of tableValues(this.adminSessions)) {
          if (session.revokedAt !== null) continue
          if (
            session.memberId === command.revokedMemberId
            && (command.revokedGrantGeneration === undefined || session.grantGeneration <= command.revokedGrantGeneration)
          ) {
            await this.adminSessions.put(session.sessionId, {
              ...session,
              revokedAt: nowIso,
              revokedReason: `fenced_revocation_gen_${nextFencedGen}`,
            })
            invalidated.push(session.sessionId)
          }
        }
        for (const challenge of tableValues(this.sshChallenges)) {
          if (
            challenge.memberId === command.revokedMemberId
            && (challenge.status === 'pending' || challenge.status === 'verified')
          ) {
            await this.sshChallenges.put(challenge.challengeId, { ...challenge, status: 'rejected' })
          }
        }
      }
      if (this.adminRegisterPath !== undefined) {
        try {
          const register = await readTenantAdminRegister(this.adminRegisterPath, tenantId, {
            minRegisterGeneration: nextFencedGen,
            enforcePermissions: this.enforceRegisterPermissions,
          })
          const extra = await this.reconcileSessionsAgainstRegisterLocked(register)
          invalidated.push(...extra)
        } catch {
          // Even if the file is momentarily unreadable, explicit fence state above remains durably persisted.
        }
      }
      await this.appendAudit({
        actorTokenId: null,
        action: 'admin_register_fenced',
        tenantId,
        projectCode: null,
        revisionId: null,
        outcome: 'ok',
        detail: `Fenced host register generation ${nextFencedGen}; invalidated ${invalidated.length} admin session(s)`,
      })
      return {
        fenced: true,
        fencedRegisterGeneration: nextFencedGen,
        invalidatedSessionIds: invalidated,
      }
    })
  }

  /**
   * Begin first-device enrollment for a host-preassigned administrator before Feishu is configured.
   * Issues a short-lived single-use SSH challenge bound to the exact `(tenantId, memberId, deviceId, publicKeyFingerprint)`.
   *
   * @param input - Host-assigned member ID, desktop device label, and Ed25519 SPKI public key PEM.
   * @returns Enrollment metadata, single-use SSH challenge/nonce, and proof-of-possession challenge.
   */
  beginFirstAdminEnrollment(input: {
    readonly memberId: string
    readonly deviceLabel: string
    readonly publicKeyPem: string
  }): Promise<{
    readonly enrollmentId: string
    readonly tenantId: string
    readonly organizationName: string
    readonly memberId: string
    readonly displayName: string
    readonly deviceId: string
    readonly publicKeyFingerprint: string
    readonly challengeId: string
    readonly nonce: string
    readonly proofChallenge: string
    readonly expiresAt: string
  }> {
    return this.mutate(async () => {
      const register = await this.loadAdminRegisterLocked()
      const entry = findActiveAdminInRegister(register, input.memberId)
      if (!entry) {
        throw new CloudDeploymentError(
          'ADMIN_GRANT_REVOKED',
          403,
          `Member '${input.memberId}' is not an active host-assigned administrator`,
        )
      }
      if (this.hasFirstAdminDevice(entry.memberId)) {
        throw new CloudDeploymentError('CHALLENGE_INVALID_STATE', 409, 'The first administrator device is already enrolled')
      }
      let publicKeyFingerprint: string
      try {
        publicKeyFingerprint = computePublicKeyFingerprint(input.publicKeyPem)
      } catch (error) {
        throw new CloudDeploymentError(
          'DEVICE_PROOF_INVALID',
          400,
          error instanceof Error ? error.message : 'Invalid Ed25519 device public key',
        )
      }
      const nowMs = this.now()
      const nowIso = new Date(nowMs).toISOString()
      const expiresAt = new Date(nowMs + this.sshChallengeTtlMs).toISOString()
      const enrollmentId = randomUUID()
      const deviceId = randomUUID()
      const challengeId = randomUUID()
      const nonce = randomBytes(24).toString('base64url')
      const proofChallenge = randomBytes(24).toString('base64url')
      const verificationCode = generateShortVerificationCode()

      await this.pendingEnrollments.put(enrollmentId, {
        enrollmentId,
        kind: 'first_admin',
        tenantId: register.tenantId,
        organizationName: register.organizationName,
        inviteId: null,
        memberId: entry.memberId,
        displayName: entry.displayName,
        authorizedProjects: [...entry.authorizedProjects],
        deviceId,
        deviceLabel: input.deviceLabel.trim() || 'Octopus Desktop',
        publicKeyPem: input.publicKeyPem,
        publicKeyFingerprint,
        verificationCode,
        proofChallenge,
        confirmationMode: 'ssh_first_admin',
        status: 'awaiting_confirmation',
        confirmedAt: null,
        confirmedByMemberId: null,
        expiresAt,
        createdAt: nowIso,
      })
      await this.sshChallenges.put(challengeId, {
        challengeId,
        nonceHash: sha256Hex(nonce),
        proofChallenge,
        purpose: 'first_device_enroll',
        tenantId: register.tenantId,
        memberId: entry.memberId,
        deviceId,
        devicePublicKeyFingerprint: publicKeyFingerprint,
        enrollmentId,
        status: 'pending',
        verifiedSshPrincipal: null,
        verifiedGrantGeneration: null,
        verifiedRegisterGeneration: null,
        verifiedAt: null,
        consumedAt: null,
        expiresAt,
        createdAt: nowIso,
      })
      await this.appendAudit({
        actorTokenId: null,
        action: 'first_admin_enroll_begin',
        tenantId: register.tenantId,
        projectCode: null,
        revisionId: null,
        outcome: 'ok',
        detail: `Issued first-device SSH challenge ${challengeId} for admin ${entry.memberId} device ${deviceId}`,
      })
      return {
        enrollmentId,
        tenantId: register.tenantId,
        organizationName: register.organizationName,
        memberId: entry.memberId,
        displayName: entry.displayName,
        deviceId,
        publicKeyFingerprint,
        challengeId,
        nonce,
        proofChallenge,
        expiresAt,
      }
    })
  }

  /**
   * Complete first-device administrator enrollment after the restricted SSH challenge helper
   * verified the administrator's SSH principal and Desktop signed the proof-of-possession challenge.
   *
   * @param input - Enrollment ID, verified SSH challenge ID, and Ed25519 signature over `proofChallenge`.
   * @returns Enrolled member/device metadata, persistent device token, and initial short-lived admin session.
   */
  completeFirstAdminEnrollment(input: {
    readonly enrollmentId: string
    readonly challengeId: string
    readonly signatureBase64: string
    readonly deviceSecret?: string | undefined
  }): Promise<{
    readonly tenantId: string
    readonly organizationName: string
    readonly member: OrgMemberRecord
    readonly device: RedactedOrgDevice
    readonly deviceToken: string
    readonly adminSession: {
      readonly sessionId: string
      readonly sessionToken: string
      readonly expiresAt: string
      readonly grantGeneration: number
      readonly registerGeneration: number
    }
  }> {
    return this.mutate(async () => {
      const register = await this.loadAdminRegisterLocked()
      const enrollment = this.pendingEnrollments.get(input.enrollmentId)
      if (!enrollment || enrollment.kind !== 'first_admin') {
        throw new CloudDeploymentError('ENROLLMENT_NOT_FOUND', 404, 'First-administrator enrollment was not found')
      }
      if (enrollment.status !== 'awaiting_confirmation') {
        throw new CloudDeploymentError('CHALLENGE_INVALID_STATE', 409, `Enrollment is '${enrollment.status}'`)
      }
      if (this.now() >= Date.parse(enrollment.expiresAt)) {
        await this.pendingEnrollments.put(enrollment.enrollmentId, { ...enrollment, status: 'expired' })
        throw new CloudDeploymentError('ENROLLMENT_EXPIRED', 410, 'First-administrator enrollment expired')
      }
      const challenge = this.sshChallenges.get(input.challengeId)
      if (!challenge || challenge.enrollmentId !== enrollment.enrollmentId || challenge.purpose !== 'first_device_enroll') {
        throw new CloudDeploymentError('CHALLENGE_MISMATCH', 403, 'SSH challenge does not match this enrollment')
      }
      if (challenge.status === 'consumed') {
        throw new CloudDeploymentError('CHALLENGE_REPLAYED', 409, 'SSH challenge was already consumed')
      }
      if (challenge.status !== 'verified' || !challenge.verifiedSshPrincipal || challenge.verifiedGrantGeneration === null) {
        throw new CloudDeploymentError('ENROLLMENT_NOT_CONFIRMED', 403, 'SSH verification has not completed for this device')
      }
      if (this.now() >= Date.parse(challenge.expiresAt)) {
        await this.sshChallenges.put(challenge.challengeId, { ...challenge, status: 'expired' })
        throw new CloudDeploymentError('CHALLENGE_EXPIRED', 401, 'SSH challenge expired before completion')
      }
      const entry = findActiveAdminByPrincipal(register, enrollment.memberId, challenge.verifiedSshPrincipal)
      if (!entry || entry.grantGeneration !== challenge.verifiedGrantGeneration) {
        throw new CloudDeploymentError('ADMIN_GRANT_REVOKED', 403, 'Host administrator grant changed or was revoked before completion')
      }
      if (this.hasFirstAdminDevice(entry.memberId)) {
        throw new CloudDeploymentError('CHALLENGE_INVALID_STATE', 409, 'The first administrator device is already enrolled')
      }
      if (challenge.verifiedByServerAdmin && this.firstAdminStatusLocked(register).firstAdminStatus !== 'unclaimed') {
        throw new CloudDeploymentError('ADMIN_REQUIRED', 403, 'Server administrator bootstrap is unavailable')
      }
      if (input.deviceSecret !== undefined && !challenge.verifiedByServerAdmin) {
        throw new CloudDeploymentError('DEVICE_PROOF_INVALID', 403, 'Only host-authorized native enrollment supports a precommitted device secret')
      }
      const proof = input.deviceSecret === undefined ? enrollment.proofChallenge : `${enrollment.proofChallenge}:${input.deviceSecret}`
      if (!verifyDeviceKeySignature(enrollment.publicKeyPem, proof, input.signatureBase64)) {
        throw new CloudDeploymentError('DEVICE_PROOF_INVALID', 403, 'Device key proof-of-possession signature is invalid')
      }

      const nowIso = this.nowIso()
      const existingMember = this.orgMembers.get(entry.memberId)
      const member: OrgMemberRecord = {
        memberId: entry.memberId,
        tenantId: register.tenantId,
        organizationName: register.organizationName,
        displayName: entry.displayName,
        role: 'admin',
        authorizedProjects: [...entry.authorizedProjects],
        status: 'active',
        ...(entry.feishuPerson !== undefined
          ? { feishuPerson: entry.feishuPerson }
          : existingMember?.feishuPerson !== undefined ? { feishuPerson: existingMember.feishuPerson } : {}),
        createdAt: existingMember?.createdAt ?? nowIso,
        updatedAt: nowIso,
        removedAt: null,
        removedByMemberId: null,
        removedReason: null,
      }
      const deviceSecret = input.deviceSecret ?? randomBytes(32).toString('base64url')
      const deviceToken = `dsh-dev.${enrollment.deviceId}.${deviceSecret}`
      const device: OrgDeviceRecord = {
        deviceId: enrollment.deviceId,
        tenantId: register.tenantId,
        memberId: entry.memberId,
        label: enrollment.deviceLabel,
        publicKeyPem: enrollment.publicKeyPem,
        publicKeyFingerprint: enrollment.publicKeyFingerprint,
        tokenHash: sha256Hex(deviceSecret),
        status: 'active',
        enrolledVia: challenge.verifiedByServerAdmin ? 'server_admin_bootstrap' : 'first_admin_ssh',
        ...(challenge.verifiedByServerAdmin ? { bootstrapGrantGeneration: entry.grantGeneration } : {}),
        createdAt: nowIso,
        revokedAt: null,
        revokedByMemberId: null,
        revokedReason: null,
      }
      const sessionId = randomUUID()
      const sessionSecret = randomBytes(32).toString('base64url')
      const sessionToken = `dsh-admsess.${sessionId}.${sessionSecret}`
      const sessionExpiresAt = new Date(this.now() + this.adminSessionTtlMs).toISOString()
      const sessionRecord: AdminSessionRecord = {
        ...(challenge.verifiedByServerAdmin ? { verifiedByServerAdmin: true } : {}),
        sessionId,
        sessionTokenHash: sha256Hex(sessionSecret),
        tenantId: register.tenantId,
        memberId: entry.memberId,
        deviceId: device.deviceId,
        sshPrincipal: entry.sshPrincipal,
        grantGeneration: entry.grantGeneration,
        registerGeneration: register.registerGeneration,
        authorizedProjects: [...entry.authorizedProjects],
        issuedAt: nowIso,
        expiresAt: sessionExpiresAt,
        revokedAt: null,
        revokedReason: null,
      }

      await this.sshChallenges.put(challenge.challengeId, { ...challenge, status: 'consumed', consumedAt: nowIso })
      await this.pendingEnrollments.put(enrollment.enrollmentId, {
        ...enrollment,
        status: 'completed',
        confirmedAt: challenge.verifiedAt ?? nowIso,
        confirmedByMemberId: entry.memberId,
      })
      await this.orgMembers.put(member.memberId, member)
      await this.orgDevices.put(device.deviceId, device)
      await this.adminSessions.put(sessionId, sessionRecord)
      await this.appendAudit({
        actorTokenId: sessionId,
        action: 'first_admin_enroll_complete',
        tenantId: register.tenantId,
        projectCode: null,
        revisionId: null,
        outcome: 'ok',
        detail: `Enrolled first administrator ${member.memberId} device ${device.deviceId} via SSH principal '${entry.sshPrincipal}'`,
      })

      const { tokenHash: _hash, ...redactedDevice } = device
      return {
        tenantId: register.tenantId,
        organizationName: register.organizationName,
        member,
        device: redactedDevice,
        deviceToken,
        adminSession: {
          sessionId,
          sessionToken,
          expiresAt: sessionExpiresAt,
          grantGeneration: entry.grantGeneration,
          registerGeneration: register.registerGeneration,
        },
      }
    })
  }

  /**
   * Issue a short-lived single-use SSH challenge for an enrolled administrator device to obtain
   * a fresh short-lived HTTPS administration session.
   *
   * @param device - Authenticated enrolled organization device.
   * @returns Single-use SSH challenge ID, nonce, proof challenge, and expiry.
   */
  beginAdminSessionChallenge(device: AuthenticatedOrgDevice): Promise<{
    readonly challengeId: string
    readonly tenantId: string
    readonly memberId: string
    readonly deviceId: string
    readonly publicKeyFingerprint: string
    readonly nonce: string
    readonly proofChallenge: string
    readonly expiresAt: string
  }> {
    return this.mutate(async () => {
      const register = await this.loadAdminRegisterLocked()
      const entry = findActiveAdminInRegister(register, device.memberId)
      if (!entry) {
        throw new CloudDeploymentError(
          'ADMIN_REQUIRED',
          403,
          `Member '${device.memberId}' does not have an active SSH administrator grant on this host`,
        )
      }
      const storedDevice = this.orgDevices.get(device.deviceId)
      if (!storedDevice || storedDevice.status !== 'active') {
        throw new CloudDeploymentError('DEVICE_REVOKED', 401, 'Device credential has been revoked')
      }
      const nativeDevice = storedDevice.enrolledVia === 'server_admin_bootstrap'
        && storedDevice.bootstrapGrantGeneration === entry.grantGeneration
        && register.firstAdminBootstrapPolicy !== 'hardware_required'
      const nowMs = this.now()
      const nowIso = new Date(nowMs).toISOString()
      const expiresAt = new Date(nowMs + this.sshChallengeTtlMs).toISOString()
      const challengeId = randomUUID()
      const nonce = randomBytes(24).toString('base64url')
      const proofChallenge = randomBytes(24).toString('base64url')
      await this.sshChallenges.put(challengeId, {
        challengeId,
        nonceHash: sha256Hex(nonce),
        proofChallenge,
        purpose: 'admin_session',
        tenantId: register.tenantId,
        memberId: device.memberId,
        deviceId: device.deviceId,
        devicePublicKeyFingerprint: storedDevice.publicKeyFingerprint,
        enrollmentId: null,
        status: nativeDevice ? 'verified' : 'pending',
        verifiedSshPrincipal: nativeDevice ? entry.sshPrincipal : null,
        verifiedGrantGeneration: nativeDevice ? entry.grantGeneration : null,
        verifiedRegisterGeneration: nativeDevice ? register.registerGeneration : null,
        ...(nativeDevice ? { verifiedByServerAdmin: true } : {}),
        verifiedAt: nativeDevice ? nowIso : null,
        consumedAt: null,
        expiresAt,
        createdAt: nowIso,
      })
      return {
        challengeId,
        tenantId: register.tenantId,
        memberId: device.memberId,
        deviceId: device.deviceId,
        publicKeyFingerprint: storedDevice.publicKeyFingerprint,
        nonce,
        proofChallenge,
        expiresAt,
      }
    })
  }

  /**
   * Exchange a host-SSH-verified challenge and device Ed25519 proof for a short-lived,
   * revocable HTTPS administration session bound to `(tenantId, memberId, deviceId, grantGeneration)`.
   *
   * @param device - Authenticated enrolled organization device.
   * @param input - Verified challenge ID and device Ed25519 signature over `proofChallenge`.
   * @returns Short-lived HTTPS admin session credential and metadata.
   */
  exchangeAdminSession(device: AuthenticatedOrgDevice, input: {
    readonly challengeId: string
    readonly signatureBase64: string
  }): Promise<{
    readonly sessionId: string
    readonly sessionToken: string
    readonly tenantId: string
    readonly memberId: string
    readonly deviceId: string
    readonly sshPrincipal: string
    readonly grantGeneration: number
    readonly registerGeneration: number
    readonly expiresAt: string
  }> {
    return this.mutate(async () => {
      const register = await this.loadAdminRegisterLocked()
      const storedDevice = this.orgDevices.get(device.deviceId)
      if (!storedDevice || storedDevice.status !== 'active') {
        throw new CloudDeploymentError('DEVICE_REVOKED', 401, 'Device credential has been revoked')
      }
      const member = this.orgMembers.get(device.memberId)
      if (!member || member.status !== 'active') {
        throw new CloudDeploymentError('MEMBER_REMOVED', 403, 'Member account is no longer active')
      }
      const challenge = this.sshChallenges.get(input.challengeId)
      if (!challenge || challenge.purpose !== 'admin_session') {
        throw new CloudDeploymentError('CHALLENGE_NOT_FOUND', 404, 'Admin session challenge was not found')
      }
      if (challenge.status === 'consumed') {
        throw new CloudDeploymentError('CHALLENGE_REPLAYED', 409, 'Admin session challenge was already consumed')
      }
      if (challenge.status !== 'verified' || !challenge.verifiedSshPrincipal || challenge.verifiedGrantGeneration === null) {
        throw new CloudDeploymentError('ADMIN_SESSION_REQUIRED', 403, 'SSH verification has not completed for this challenge')
      }
      if (
        challenge.tenantId !== device.tenantId
        || challenge.memberId !== device.memberId
        || challenge.deviceId !== device.deviceId
        || challenge.devicePublicKeyFingerprint !== storedDevice.publicKeyFingerprint
      ) {
        throw new CloudDeploymentError('CHALLENGE_MISMATCH', 403, 'Challenge does not match authenticated member and device')
      }
      if (this.now() >= Date.parse(challenge.expiresAt)) {
        await this.sshChallenges.put(challenge.challengeId, { ...challenge, status: 'expired' })
        throw new CloudDeploymentError('CHALLENGE_EXPIRED', 401, 'Admin session challenge expired')
      }
      const entry = findActiveAdminByPrincipal(register, device.memberId, challenge.verifiedSshPrincipal)
      if (!entry || entry.grantGeneration !== challenge.verifiedGrantGeneration) {
        throw new CloudDeploymentError('ADMIN_GRANT_REVOKED', 403, 'Administrator SSH grant was revoked or superseded')
      }
      if (challenge.verifiedByServerAdmin && (register.firstAdminBootstrapPolicy === 'hardware_required'
        || storedDevice.bootstrapGrantGeneration !== entry.grantGeneration)) {
        throw new CloudDeploymentError('ADMIN_REQUIRED', 403, 'Device authentication policy changed')
      }
      if (!verifyDeviceKeySignature(storedDevice.publicKeyPem, challenge.proofChallenge, input.signatureBase64)) {
        throw new CloudDeploymentError('DEVICE_PROOF_INVALID', 403, 'Device key proof signature is invalid')
      }

      const nowIso = this.nowIso()
      const sessionId = randomUUID()
      const sessionSecret = randomBytes(32).toString('base64url')
      const sessionToken = `dsh-admsess.${sessionId}.${sessionSecret}`
      const expiresAt = new Date(this.now() + this.adminSessionTtlMs).toISOString()

      await this.sshChallenges.put(challenge.challengeId, { ...challenge, status: 'consumed', consumedAt: nowIso })
      await this.adminSessions.put(sessionId, {
        ...(challenge.verifiedByServerAdmin ? { verifiedByServerAdmin: true } : {}),
        sessionId,
        sessionTokenHash: sha256Hex(sessionSecret),
        tenantId: register.tenantId,
        memberId: member.memberId,
        deviceId: storedDevice.deviceId,
        sshPrincipal: entry.sshPrincipal,
        grantGeneration: entry.grantGeneration,
        registerGeneration: register.registerGeneration,
        authorizedProjects: [...entry.authorizedProjects],
        issuedAt: nowIso,
        expiresAt,
        revokedAt: null,
        revokedReason: null,
      })
      if (member.role !== 'admin') {
        await this.orgMembers.put(member.memberId, {
          ...member,
          role: 'admin',
          authorizedProjects: [...new Set([...member.authorizedProjects, ...entry.authorizedProjects])],
          updatedAt: nowIso,
        })
      }
      await this.appendAudit({
        actorTokenId: sessionId,
        action: 'admin_session_issued',
        tenantId: register.tenantId,
        projectCode: null,
        revisionId: null,
        outcome: 'ok',
        detail: `Issued short-lived HTTPS admin session for ${member.memberId} device ${storedDevice.deviceId} (grant gen ${entry.grantGeneration})`,
      })
      return {
        sessionId,
        sessionToken,
        tenantId: register.tenantId,
        memberId: member.memberId,
        deviceId: storedDevice.deviceId,
        sshPrincipal: entry.sshPrincipal,
        grantGeneration: entry.grantGeneration,
        registerGeneration: register.registerGeneration,
        expiresAt,
      }
    })
  }

  /**
   * Create a trusted organization invitation for an intended member.
   * Requires an active SSH-verified administrator session.
   *
   * @param actor - Active SSH-verified administrator.
   * @param input - Intended member ID, display name, projects, optional TTL and optional Feishu identity.
   * @returns Redacted invitation metadata and one-time invite code.
   */
  createInvitation(actor: AuthenticatedAdmin, input: {
    readonly intendedMemberId: string
    readonly intendedDisplayName: string
    readonly authorizedProjects: readonly string[]
    readonly ttlMs?: number | undefined
    readonly intendedFeishuPerson?: VerifiedPerson | null | undefined
  }): Promise<{
    readonly invitation: RedactedOrgInvitation
    readonly inviteCode: string
  }> {
    return this.mutate(async () => {
      const { register, entry } = await this.assertPrivilegedAdminLocked(actor)
      for (const projectCode of input.authorizedProjects) {
        if (!entry.authorizedProjects.includes(projectCode)) {
          throw new CloudDeploymentError(
            'PROJECT_NOT_AUTHORIZED',
            403,
            `Administrator is not authorized to invite members to project '${projectCode}'`,
          )
        }
      }
      const ttlMs = input.ttlMs ?? DEFAULT_INVITE_TTL_MS
      if (!Number.isInteger(ttlMs) || ttlMs < 5_000 || ttlMs > 30 * 24 * 60 * 60_000) {
        throw new CloudDeploymentError('CHALLENGE_INVALID_STATE', 400, 'Invitation TTL is out of allowed bounds')
      }
      const nowMs = this.now()
      const nowIso = new Date(nowMs).toISOString()
      const expiresAt = new Date(nowMs + ttlMs).toISOString()
      const inviteId = randomUUID()
      const inviteCode = `oct-inv-${randomBytes(20).toString('base64url')}`
      const record: OrgInvitationRecord = {
        inviteId,
        tenantId: register.tenantId,
        organizationName: register.organizationName,
        inviteCodeHash: sha256Hex(inviteCode),
        intendedMemberId: input.intendedMemberId.trim(),
        intendedDisplayName: input.intendedDisplayName.trim(),
        authorizedProjects: [...input.authorizedProjects],
        ...(input.intendedFeishuPerson !== undefined ? { intendedFeishuPerson: input.intendedFeishuPerson } : {}),
        status: 'pending',
        expiresAt,
        createdByMemberId: entry.memberId,
        createdAt: nowIso,
        consumedAt: null,
        consumedByDeviceId: null,
        revokedAt: null,
      }
      await this.orgInvitations.put(inviteId, record)
      await this.appendAudit({
        actorTokenId: actor.tokenId,
        action: 'org_invite_create',
        tenantId: register.tenantId,
        projectCode: input.authorizedProjects[0] ?? null,
        revisionId: null,
        outcome: 'ok',
        detail: `Created invitation ${inviteId} for member ${record.intendedMemberId}`,
      })
      const { inviteCodeHash: _hash, ...redacted } = record
      return { invitation: redacted, inviteCode }
    })
  }

  /**
   * Inspect a trusted invitation over verified TLS before joining so Desktop can display
   * the verified organization name and intended member identity.
   *
   * @param inviteCode - Invitation secret code presented by Desktop.
   * @returns Verified organization and intended member preview.
   */
  inspectInvitation(inviteCode: string): Promise<{
    readonly inviteId: string
    readonly tenantId: string
    readonly organizationName: string
    readonly intendedMemberId: string
    readonly intendedDisplayName: string
    readonly authorizedProjects: readonly string[]
    readonly status: OrgInvitationRecord['status']
    readonly expiresAt: string
    readonly feishuPairingAvailable: boolean
  }> {
    return this.mutate(async () => {
      const record = await this.findInvitationByCodeLocked(inviteCode)
      if (!record) {
        throw new CloudDeploymentError('INVITE_NOT_FOUND', 404, 'Organization invitation was not found')
      }
      return {
        inviteId: record.inviteId,
        tenantId: record.tenantId,
        organizationName: record.organizationName,
        intendedMemberId: record.intendedMemberId,
        intendedDisplayName: record.intendedDisplayName,
        authorizedProjects: [...record.authorizedProjects],
        status: record.status,
        expiresAt: record.expiresAt,
        feishuPairingAvailable: record.intendedFeishuPerson != null,
      }
    })
  }

  /**
   * Submit a newly generated device public key against an invitation.
   * Does NOT consume the invitation, so a forwarded invite alone can never enroll or
   * displace the intended recipient before out-of-band or Feishu confirmation.
   *
   * @param input - Invite code, device label, and Ed25519 SPKI public key PEM.
   * @returns Pending enrollment record with human verification code and proof challenge.
   */
  claimInvitation(input: {
    readonly inviteCode: string
    readonly deviceLabel: string
    readonly publicKeyPem: string
  }): Promise<{
    readonly enrollmentId: string
    readonly inviteId: string
    readonly tenantId: string
    readonly organizationName: string
    readonly memberId: string
    readonly displayName: string
    readonly deviceId: string
    readonly publicKeyFingerprint: string
    readonly verificationCode: string
    readonly proofChallenge: string
    readonly expiresAt: string
  }> {
    return this.mutate(async () => {
      const invite = await this.findInvitationByCodeLocked(input.inviteCode)
      if (!invite) {
        throw new CloudDeploymentError('INVITE_NOT_FOUND', 404, 'Organization invitation was not found')
      }
      if (invite.status === 'consumed') {
        throw new CloudDeploymentError('INVITE_CONSUMED', 409, 'This invitation has already been used')
      }
      if (invite.status === 'revoked') {
        throw new CloudDeploymentError('INVITE_REVOKED', 403, 'This invitation was revoked')
      }
      if (invite.status === 'expired' || this.now() >= Date.parse(invite.expiresAt)) {
        if (invite.status !== 'expired') {
          await this.orgInvitations.put(invite.inviteId, { ...invite, status: 'expired' })
        }
        throw new CloudDeploymentError('INVITE_EXPIRED', 410, 'This invitation has expired')
      }
      let publicKeyFingerprint: string
      try {
        publicKeyFingerprint = computePublicKeyFingerprint(input.publicKeyPem)
      } catch (error) {
        throw new CloudDeploymentError(
          'DEVICE_PROOF_INVALID',
          400,
          error instanceof Error ? error.message : 'Invalid Ed25519 device public key',
        )
      }
      const nowIso = this.nowIso()
      const enrollmentId = randomUUID()
      const deviceId = randomUUID()
      const verificationCode = generateShortVerificationCode()
      const proofChallenge = randomBytes(24).toString('base64url')
      await this.pendingEnrollments.put(enrollmentId, {
        enrollmentId,
        kind: 'member_invite',
        tenantId: invite.tenantId,
        organizationName: invite.organizationName,
        inviteId: invite.inviteId,
        memberId: invite.intendedMemberId,
        displayName: invite.intendedDisplayName,
        authorizedProjects: [...invite.authorizedProjects],
        deviceId,
        deviceLabel: input.deviceLabel.trim() || 'Octopus Desktop',
        publicKeyPem: input.publicKeyPem,
        publicKeyFingerprint,
        verificationCode,
        proofChallenge,
        confirmationMode: invite.intendedFeishuPerson ? 'feishu_private_pairing' : 'admin_manual_code',
        status: 'awaiting_confirmation',
        confirmedAt: null,
        confirmedByMemberId: null,
        expiresAt: invite.expiresAt,
        createdAt: nowIso,
      })
      return {
        enrollmentId,
        inviteId: invite.inviteId,
        tenantId: invite.tenantId,
        organizationName: invite.organizationName,
        memberId: invite.intendedMemberId,
        displayName: invite.intendedDisplayName,
        deviceId,
        publicKeyFingerprint,
        verificationCode,
        proofChallenge,
        expiresAt: invite.expiresAt,
      }
    })
  }

  /**
   * Approve a pending member device enrollment after verifying the intended recipient
   * and verification code over an independently trusted channel (without Feishu).
   *
   * @param actor - Active SSH-verified administrator.
   * @param input - Pending enrollment ID and exact verification code confirmed out-of-band.
   * @returns Confirmed pending enrollment record.
   */
  confirmMemberEnrollment(actor: AuthenticatedAdmin, input: {
    readonly enrollmentId: string
    readonly verificationCode: string
  }): Promise<PendingDeviceEnrollmentRecord> {
    return this.mutate(async () => {
      const { entry } = await this.assertPrivilegedAdminLocked(actor)
      const enrollment = this.pendingEnrollments.get(input.enrollmentId)
      if (!enrollment || enrollment.kind !== 'member_invite' || !enrollment.inviteId) {
        throw new CloudDeploymentError('ENROLLMENT_NOT_FOUND', 404, 'Pending member enrollment was not found')
      }
      const invite = this.orgInvitations.get(enrollment.inviteId)
      if (!invite || invite.status !== 'pending' || this.now() >= Date.parse(invite.expiresAt)) {
        throw new CloudDeploymentError('INVITE_EXPIRED', 410, 'Associated invitation is no longer active')
      }
      if (enrollment.status !== 'awaiting_confirmation') {
        throw new CloudDeploymentError('CHALLENGE_INVALID_STATE', 409, `Enrollment is already '${enrollment.status}'`)
      }
      if (!constantTimeHexEqual(
        sha256Hex(input.verificationCode.trim().toUpperCase()),
        sha256Hex(enrollment.verificationCode.trim().toUpperCase()),
      )) {
        throw new CloudDeploymentError('VERIFICATION_CODE_MISMATCH', 403, 'Verification code does not match this device')
      }
      const nowIso = this.nowIso()
      const confirmed: PendingDeviceEnrollmentRecord = {
        ...enrollment,
        confirmationMode: 'admin_manual_code',
        status: 'confirmed',
        confirmedAt: nowIso,
        confirmedByMemberId: entry.memberId,
      }
      await this.pendingEnrollments.put(enrollment.enrollmentId, confirmed)
      await this.appendAudit({
        actorTokenId: actor.tokenId,
        action: 'org_enrollment_confirm',
        tenantId: enrollment.tenantId,
        projectCode: enrollment.authorizedProjects[0] ?? null,
        revisionId: null,
        outcome: 'ok',
        detail: `Confirmed device ${enrollment.deviceId} for member ${enrollment.memberId}`,
      })
      return confirmed
    })
  }

  /**
   * Optional Feishu-configured confirmation path: confirm a pending member enrollment when the
   * intended recipient sends their exact verification code over a verified private Feishu DM.
   *
   * @param input - Verified Feishu sender and verification code sent over private DM.
   * @returns Confirmed enrollment record or null when no pending enrollment matches.
   */
  confirmMemberEnrollmentByFeishuDm(input: {
    readonly person: VerifiedPerson
    readonly verificationCode: string
  }): Promise<PendingDeviceEnrollmentRecord | null> {
    return this.mutate(async () => {
      const normalized = input.verificationCode.trim().toUpperCase()
      const nowMs = this.now()
      for (const enrollment of tableValues(this.pendingEnrollments)) {
        if (enrollment.kind !== 'member_invite' || enrollment.status !== 'awaiting_confirmation' || !enrollment.inviteId) {
          continue
        }
        if (nowMs >= Date.parse(enrollment.expiresAt)) continue
        const invite = this.orgInvitations.get(enrollment.inviteId)
        if (!invite || invite.status !== 'pending' || !invite.intendedFeishuPerson) continue
        if (
          personKey(invite.intendedFeishuPerson) === personKey(input.person)
          && invite.intendedFeishuPerson.appId === input.person.appId
          && invite.intendedFeishuPerson.tenantId === input.person.tenantId
          && constantTimeHexEqual(sha256Hex(normalized), sha256Hex(enrollment.verificationCode.toUpperCase()))
        ) {
          const confirmed: PendingDeviceEnrollmentRecord = {
            ...enrollment,
            confirmationMode: 'feishu_private_pairing',
            status: 'confirmed',
            confirmedAt: this.nowIso(),
            confirmedByMemberId: enrollment.memberId,
          }
          await this.pendingEnrollments.put(enrollment.enrollmentId, confirmed)
          return confirmed
        }
      }
      return null
    })
  }

  /**
   * Finalize member device enrollment after confirmation and cryptographic proof of private key
   * possession. Consumes the invitation atomically ONLY when enrollment succeeds, rejecting any
   * competing forwarded-invite enrollment attempts.
   *
   * @param input - Pending enrollment ID and Ed25519 signature over `proofChallenge`.
   * @returns Active member record, redacted device record, and per-device bearer credential.
   */
  completeMemberEnrollment(input: {
    readonly enrollmentId: string
    readonly signatureBase64: string
  }): Promise<{
    readonly tenantId: string
    readonly organizationName: string
    readonly member: OrgMemberRecord
    readonly device: RedactedOrgDevice
    readonly deviceToken: string
  }> {
    return this.mutate(async () => {
      const enrollment = this.pendingEnrollments.get(input.enrollmentId)
      if (!enrollment || enrollment.kind !== 'member_invite' || !enrollment.inviteId) {
        throw new CloudDeploymentError('ENROLLMENT_NOT_FOUND', 404, 'Member enrollment was not found')
      }
      if (this.now() >= Date.parse(enrollment.expiresAt)) {
        await this.pendingEnrollments.put(enrollment.enrollmentId, { ...enrollment, status: 'expired' })
        throw new CloudDeploymentError('ENROLLMENT_EXPIRED', 410, 'Member enrollment has expired')
      }
      if (enrollment.status !== 'confirmed') {
        throw new CloudDeploymentError(
          'ENROLLMENT_NOT_CONFIRMED',
          403,
          'Administrator or verified recipient confirmation is required before completing enrollment',
        )
      }
      const invite = this.orgInvitations.get(enrollment.inviteId)
      if (!invite) {
        throw new CloudDeploymentError('INVITE_NOT_FOUND', 404, 'Associated invitation was not found')
      }
      if (invite.status === 'consumed') {
        throw new CloudDeploymentError('INVITE_CONSUMED', 409, 'Invitation was already consumed by another confirmed device')
      }
      if (invite.status === 'revoked') {
        throw new CloudDeploymentError('INVITE_REVOKED', 403, 'Invitation has been revoked')
      }
      if (invite.status === 'expired' || this.now() >= Date.parse(invite.expiresAt)) {
        await this.orgInvitations.put(invite.inviteId, { ...invite, status: 'expired' })
        throw new CloudDeploymentError('INVITE_EXPIRED', 410, 'Invitation expired before enrollment completed')
      }
      if (!verifyDeviceKeySignature(enrollment.publicKeyPem, enrollment.proofChallenge, input.signatureBase64)) {
        throw new CloudDeploymentError('DEVICE_PROOF_INVALID', 403, 'Device key proof-of-possession signature is invalid')
      }

      const nowIso = this.nowIso()
      const existingMember = this.orgMembers.get(enrollment.memberId)
      const nextMembershipSeq = await this.bumpMembershipAuthSeqLocked(enrollment.tenantId)
      // On re-enrollment after removal, NEVER inherit prior authorizedProjects from the removed record.
      const inheritedProjects = existingMember !== undefined && existingMember.status === 'active'
        ? existingMember.authorizedProjects
        : []
      const member: OrgMemberRecord = {
        memberId: enrollment.memberId,
        tenantId: enrollment.tenantId,
        organizationName: enrollment.organizationName,
        displayName: enrollment.displayName,
        role: existingMember?.role === 'admin' && existingMember.status === 'active' ? 'admin' : 'member',
        authorizedProjects: [
          ...new Set([...inheritedProjects, ...enrollment.authorizedProjects]),
        ],
        status: 'active',
        ...(invite.intendedFeishuPerson !== undefined
          ? { feishuPerson: invite.intendedFeishuPerson }
          : existingMember?.feishuPerson !== undefined ? { feishuPerson: existingMember.feishuPerson } : {}),
        membershipUpdatedAtSeq: nextMembershipSeq,
        createdAt: existingMember?.createdAt ?? nowIso,
        updatedAt: nowIso,
        removedAt: null,
        removedByMemberId: null,
        removedReason: null,
      }
      const deviceSecret = randomBytes(32).toString('base64url')
      const deviceToken = `dsh-dev.${enrollment.deviceId}.${deviceSecret}`
      const device: OrgDeviceRecord = {
        deviceId: enrollment.deviceId,
        tenantId: enrollment.tenantId,
        memberId: enrollment.memberId,
        label: enrollment.deviceLabel,
        publicKeyPem: enrollment.publicKeyPem,
        publicKeyFingerprint: enrollment.publicKeyFingerprint,
        tokenHash: sha256Hex(deviceSecret),
        status: 'active',
        enrolledVia: enrollment.confirmationMode === 'feishu_private_pairing'
          ? 'invite_feishu_confirmed'
          : 'invite_admin_confirmed',
        createdAt: nowIso,
        revokedAt: null,
        revokedByMemberId: null,
        revokedReason: null,
      }

      // Consume the invite atomically only once key proof succeeds, and reject any competing unconfirmed claims.
      await this.orgInvitations.put(invite.inviteId, {
        ...invite,
        status: 'consumed',
        consumedAt: nowIso,
        consumedByDeviceId: device.deviceId,
      })
      for (const other of tableValues(this.pendingEnrollments)) {
        if (other.inviteId === invite.inviteId && other.enrollmentId !== enrollment.enrollmentId && other.status === 'awaiting_confirmation') {
          await this.pendingEnrollments.put(other.enrollmentId, { ...other, status: 'rejected' })
        }
      }
      await this.pendingEnrollments.put(enrollment.enrollmentId, { ...enrollment, status: 'completed' })
      await this.orgMembers.put(member.memberId, member)
      await this.orgDevices.put(device.deviceId, device)
      await this.appendAudit({
        actorTokenId: enrollment.confirmedByMemberId,
        action: 'org_member_enroll_complete',
        tenantId: enrollment.tenantId,
        projectCode: enrollment.authorizedProjects[0] ?? null,
        revisionId: null,
        outcome: 'ok',
        detail: `Completed enrollment of member ${member.memberId} device ${device.deviceId} and consumed invite ${invite.inviteId}`,
      })
      const { tokenHash: _hash, ...redactedDevice } = device
      return {
        tenantId: enrollment.tenantId,
        organizationName: enrollment.organizationName,
        member,
        device: redactedDevice,
        deviceToken,
      }
    })
  }

  /**
   * Allow a member to revoke one of their own lost devices while leaving their other devices usable.
   *
   * @param actor - Authenticated organization device.
   * @param targetDeviceId - Device UUID owned by `actor.memberId`.
   * @param reason - Optional revocation reason.
   * @returns Revoked device record.
   */
  revokeOwnDevice(
    actor: AuthenticatedOrgDevice,
    targetDeviceId: string,
    reason: string = 'member_revoked_own_device',
  ): Promise<RedactedOrgDevice> {
    return this.mutate(async () => {
      const target = this.orgDevices.get(targetDeviceId)
      if (!target || target.tenantId !== actor.tenantId || target.memberId !== actor.memberId) {
        throw new CloudDeploymentError('INVALID_DEVICE_CREDENTIAL', 404, 'Target device was not found for this member')
      }
      return this.revokeDeviceLocked(target, actor.memberId, reason)
    })
  }

  /**
   * Revoke a single device as an SSH-verified administrator while leaving the member's other devices usable.
   *
   * @param actor - Active SSH-verified administrator.
   * @param targetDeviceId - Target device UUID.
   * @param reason - Optional revocation reason.
   * @returns Revoked device record.
   */
  revokeDeviceAsAdmin(
    actor: AuthenticatedAdmin,
    targetDeviceId: string,
    reason: string = 'admin_revoked_device',
  ): Promise<RedactedOrgDevice> {
    return this.mutate(async () => {
      const { entry } = await this.assertPrivilegedAdminLocked(actor)
      const target = this.orgDevices.get(targetDeviceId)
      if (!target || target.tenantId !== actor.tenantId) {
        throw new CloudDeploymentError('INVALID_DEVICE_CREDENTIAL', 404, 'Target device was not found')
      }
      return this.revokeDeviceLocked(target, entry.memberId, reason)
    })
  }

  /**
   * Remove an organization member as an SSH-verified administrator, immediately invalidating ALL of their devices
   * and any active sessions. Active host administrators must be revoked through the host IT register command first.
   *
   * @param actor - Active SSH-verified administrator.
   * @param targetMemberId - Member ID to remove.
   * @param reason - Optional removal reason.
   * @returns Removed member record and list of invalidated device IDs.
   */
  removeMemberAsAdmin(
    actor: AuthenticatedAdmin,
    targetMemberId: string,
    reason: string = 'admin_removed_member',
  ): Promise<{
    readonly member: OrgMemberRecord
    readonly revokedDeviceIds: readonly string[]
  }> {
    return this.mutate(async () => {
      const { register, entry } = await this.assertPrivilegedAdminLocked(actor)
      if (findActiveAdminInRegister(register, targetMemberId)) {
        throw new CloudDeploymentError(
          'LAST_ADMIN_PROTECTED',
          409,
          `Member '${targetMemberId}' holds an active host SSH administrator grant; revoke the host grant first via IT tooling`,
        )
      }
      const member = this.orgMembers.get(targetMemberId)
      if (!member || member.tenantId !== actor.tenantId) {
        throw new CloudDeploymentError('MEMBER_NOT_FOUND', 404, `Member '${targetMemberId}' was not found`)
      }
      const nowIso = this.nowIso()
      const nextMembershipSeq = await this.bumpMembershipAuthSeqLocked(actor.tenantId)
      const priorProjects = [...member.authorizedProjects]
      const updated: OrgMemberRecord = {
        ...member,
        authorizedProjects: [],
        status: 'removed',
        membershipUpdatedAtSeq: nextMembershipSeq,
        updatedAt: nowIso,
        removedAt: nowIso,
        removedByMemberId: entry.memberId,
        removedReason: reason.slice(0, 256),
      }
      await this.orgMembers.put(member.memberId, updated)
      const existingOrgState = this.orgState.get('current')
      if (existingOrgState !== undefined) {
        await this.orgState.put('current', {
          ...existingOrgState,
          revokedMemberSequences: {
            ...existingOrgState.revokedMemberSequences,
            [member.memberId]: nextMembershipSeq,
          },
          revokedMemberProjectFences: {
            ...existingOrgState.revokedMemberProjectFences,
            [member.memberId]: [...new Set([
              ...(existingOrgState.revokedMemberProjectFences[member.memberId] ?? []),
              ...priorProjects,
            ])],
          },
          updatedAt: nowIso,
        })
      }
      const revokedDeviceIds: string[] = []
      for (const device of tableValues(this.orgDevices)) {
        if (device.memberId === member.memberId && device.status === 'active') {
          await this.revokeDeviceLocked(device, entry.memberId, `member_removed: ${reason}`)
          revokedDeviceIds.push(device.deviceId)
        }
      }
      for (const session of tableValues(this.adminSessions)) {
        if (session.memberId === member.memberId && session.revokedAt === null) {
          await this.adminSessions.put(session.sessionId, {
            ...session,
            revokedAt: nowIso,
            revokedReason: `member_removed: ${reason}`,
          })
        }
      }
      // Revoke active Feishu participant grants linked to the removed member so removed project access never lingers.
      for (const grant of tableValues(this.feishuParticipants)) {
        const matchesMember = grant.memberId === member.memberId
          || (member.feishuPerson != null
            && grant.person.appId === member.feishuPerson.appId
            && grant.person.tenantId === member.feishuPerson.tenantId
            && grant.person.family === member.feishuPerson.family
            && grant.person.value === member.feishuPerson.value)
        if (grant.tenantId === actor.tenantId && grant.status === 'active' && matchesMember) {
          await this.feishuParticipants.put(grant.grantId, {
            ...grant,
            status: 'revoked',
            revokedAt: nowIso,
            revokedByTokenId: actor.tokenId,
            revokedReason: `member_removed: ${reason}`.slice(0, 256),
          })
        }
      }
      // Revoke designated project manager status for the removed member.
      for (const mgr of tableValues(this.projectManagers)) {
        if (mgr.tenantId === actor.tenantId && mgr.memberId === member.memberId && mgr.status === 'active') {
          await this.projectManagers.put(mgr.key, {
            ...mgr,
            status: 'revoked',
            revokedAt: nowIso,
            revokedByMemberId: entry.memberId,
            reason: `member_removed: ${reason}`.slice(0, 512),
          })
        }
      }
      // Invalidate stale pending invitations and uncompleted enrollments for the removed member.
      for (const invite of tableValues(this.orgInvitations)) {
        if (invite.tenantId === actor.tenantId && invite.intendedMemberId === member.memberId && invite.status === 'pending') {
          await this.orgInvitations.put(invite.inviteId, {
            ...invite,
            status: 'revoked',
            revokedAt: nowIso,
          })
        }
      }
      for (const pending of tableValues(this.pendingEnrollments)) {
        if (
          pending.tenantId === actor.tenantId
          && pending.memberId === member.memberId
          && (pending.status === 'awaiting_confirmation' || pending.status === 'confirmed')
        ) {
          await this.pendingEnrollments.put(pending.enrollmentId, {
            ...pending,
            status: 'rejected',
          })
        }
      }
      // Invalidate stale pending publication requests authored by the removed member.
      for (const req of tableValues(this.publicationRequests)) {
        if (req.tenantId === actor.tenantId && req.authorMemberId === member.memberId && req.status === 'pending') {
          await this.publicationRequests.put(req.requestId, {
            ...req,
            status: 'rejected',
            decision: {
              outcome: 'rejected',
              decidedByMemberId: entry.memberId,
              decidedByDisplayName: entry.displayName,
              decidedByDeviceId: actor.deviceId ?? randomUUID(),
              decidedBySessionId: actor.sessionId ?? randomUUID(),
              decidedAt: nowIso,
              reason: `Author member '${member.memberId}' was removed before approval`,
              activationRequestId: null,
              boundManifestDigest: req.manifestDigest,
              boundAudienceDigest: req.requestedAudienceDigest,
              boundAudienceScope: req.audienceScope,
            },
            updatedAt: nowIso,
          })
        }
      }
      // Suppress outstanding result delivery and context reuse on pinned deliveries owned by the removed member.
      const memberPersonKey = member.feishuPerson != null ? personKey(member.feishuPerson) : null
      for (const pin of tableValues(this.pinnedDeliveries)) {
        const ownsPin = pin.ownerMemberId === member.memberId
          || (memberPersonKey !== null && pin.ownerPersonKey === memberPersonKey)
        if (pin.tenantId === actor.tenantId && ownsPin && pin.projectCapabilityRevoked !== true) {
          await this.pinnedDeliveries.put(pin.deliveryKey, {
            ...pin,
            projectCapabilityRevoked: true,
          })
        }
      }
      this.stampCurrentSchemaVersionLocked()
      await this.appendAudit({
        actorTokenId: actor.tokenId,
        action: 'org_member_remove',
        tenantId: actor.tenantId,
        projectCode: null,
        revisionId: null,
        outcome: 'ok',
        detail: `Removed member ${member.memberId} and invalidated ${revokedDeviceIds.length} device(s)`,
      })
      this.emitLiveRevocation({
        kind: 'member_removed',
        memberId: member.memberId,
        actorMemberId: entry.memberId,
        reason,
      })
      return { member: updated, revokedDeviceIds }
    })
  }

  /**
   * Resolve historical project codes for a removed organization member so legacy v5 strict
   * clients (whose schema requires non-empty `authorizedProjects`) can parse wire responses
   * without mutating the authoritative empty v6 project set in storage.
   *
   * @param memberId - Removed member identifier.
   * @returns Non-empty project list for legacy v5 wire projection only.
   */
  getLegacyRemovedMemberProjects(memberId: string): readonly string[] {
    const fenced = this.orgState.get('current')?.revokedMemberProjectFences[memberId]
    if (fenced !== undefined && fenced.length > 0) return [...fenced]
    const fallback = this.getInventory().authorizedProjects[0]
    return fallback !== undefined ? [fallback] : ['default']
  }

  /**
   * Read the organization directory scoped to the caller's role (administrators see full roster,
   * pending enrollments, and invitations; regular members see only their own account and devices).
   *
   * @param device - Authenticated organization device.
   * @returns Role-scoped organization directory snapshot.
   */
  listOrgDirectory(device: AuthenticatedOrgDevice): Promise<{
    readonly tenantId: string
    readonly organizationName: string
    readonly isHostAdmin: boolean
    readonly members: readonly OrgMemberRecord[]
    readonly devices: readonly RedactedOrgDevice[]
    readonly pendingEnrollments: readonly PendingDeviceEnrollmentRecord[]
    readonly invitations: readonly RedactedOrgInvitation[]
  }> {
    return this.mutate(async () => {
      let isHostAdmin = false
      if (this.adminRegisterPath !== undefined) {
        try {
          const register = await this.loadAdminRegisterLocked()
          isHostAdmin = findActiveAdminInRegister(register, device.memberId) !== undefined
        } catch {
          isHostAdmin = false
        }
      }
      const redactDevice = ({ tokenHash: _hash, ...rest }: OrgDeviceRecord): RedactedOrgDevice => rest
      const redactInvite = ({ inviteCodeHash: _hash, ...rest }: OrgInvitationRecord): RedactedOrgInvitation => rest
      if (!isHostAdmin) {
        const self = this.orgMembers.get(device.memberId)
        return {
          tenantId: device.tenantId,
          organizationName: device.organizationName,
          isHostAdmin: false,
          members: self ? [self] : [],
          devices: tableValues(this.orgDevices)
            .filter(d => d.memberId === device.memberId)
            .map(redactDevice),
          pendingEnrollments: [],
          invitations: [],
        }
      }
      return {
        tenantId: device.tenantId,
        organizationName: device.organizationName,
        isHostAdmin: true,
        members: tableValues(this.orgMembers),
        devices: tableValues(this.orgDevices).map(redactDevice),
        pendingEnrollments: tableValues(this.pendingEnrollments).filter(e => e.status === 'awaiting_confirmation' || e.status === 'confirmed'),
        invitations: tableValues(this.orgInvitations).map(redactInvite),
      }
    })
  }

  /**
   * Submit an employee or supported standing team revision for cloud approval.
   * Independently validates the manifest and uploaded files, stages an immutable candidate
   * revision, computes file/tool/audience diffs against the base online revision, and persists
   * ONE `PublicationRequestRecord` containing the immutable candidate reference, decision state,
   * and pending administrator notifications before acknowledging the request ID.
   *
   * @param device - Authenticated organization member or administrator device.
   * @param input - Submission request ID, manifest, files, audience scope, and optional base revision.
   * @returns Persisted request record, staged revision, validation report, and idempotency flag.
   */
  submitPublicationRequest(device: AuthenticatedOrgDevice, input: {
    readonly submissionRequestId: string
    readonly manifest: CloudReleaseManifest
    readonly files: readonly StagedFileInput[]
    readonly audienceScope?: PublicationAudienceScope | undefined
    readonly organizationWideConfirmed?: boolean | undefined
    readonly baseActiveRevisionId?: string | undefined
  }): Promise<{
    readonly request: PublicationRequestRecord
    readonly revision: DeploymentRevisionRecord
    readonly validation: CloudReleaseValidationReport
    readonly idempotentReplay: boolean
  }> {
    return this.mutate(async () => {
      const tenantId = this.getInventory().tenantId
      if (input.manifest.tenantId !== tenantId || device.tenantId !== tenantId) {
        throw new CloudDeploymentError('TENANT_MISMATCH', 403, 'Publication request belongs to a different organization')
      }
      if (!device.authorizedProjects.includes(input.manifest.projectCode)) {
        throw new CloudDeploymentError(
          'PROJECT_NOT_AUTHORIZED',
          403,
          `Member '${device.memberId}' is not authorized to submit to project '${input.manifest.projectCode}'`,
        )
      }
      const audienceScope: PublicationAudienceScope = input.audienceScope ?? 'narrow'
      const organizationWideConfirmed = input.organizationWideConfirmed === true
      if (audienceScope === 'organization_wide' && !organizationWideConfirmed) {
        throw new CloudDeploymentError(
          'ORGANIZATION_WIDE_CONFIRMATION_REQUIRED',
          422,
          'Publishing organization-wide requires explicit author confirmation',
        )
      }

      const manifestDigest = computeCloudReleaseManifestDigest(input.manifest)
      const requestedAudienceDigest = computeAudienceDigest(audienceScope, input.manifest.desiredAudience)

      for (const existing of tableValues(this.publicationRequests)) {
        if (existing.submissionRequestId === input.submissionRequestId) {
          if (
            existing.manifestDigest !== manifestDigest
            || existing.requestedAudienceDigest !== requestedAudienceDigest
            || existing.authorMemberId !== device.memberId
          ) {
            throw new CloudDeploymentError(
              'UPLOAD_REQUEST_CONFLICT',
              409,
              `Submission request ID '${input.submissionRequestId}' was already used for a different candidate or audience`,
            )
          }
          const rev = this.revisions.get(existing.candidateRevisionId)
          if (!rev) throw new CloudDeploymentError('REVISION_NOT_FOUND', 404, 'Staged candidate revision is missing')
          const webReadiness = await this.resolveWebReadiness()
          const connectorReadiness = await this.resolveConnectorReadiness()
          const projectReadiness = await this.resolveProjectReadiness()
          const validation = validateCloudReleaseManifest(input.manifest, {
            checkedBy: 'linux-runtime',
            inventory: this.getInventory(),
            ...(webReadiness !== undefined ? { webReadiness } : {}),
            ...(connectorReadiness !== undefined ? { connectorReadiness } : {}),
            ...(projectReadiness !== undefined ? { projectReadiness } : {}),
            enforceTenantMatch: true,
            enforceProjectGrant: true,
            enforceProvisionedCredentialRefs: true,
          })
          return { request: existing, revision: rev, validation, idempotentReplay: true }
        }
      }

      const stageActor: AuthenticatedAdmin = {
        tokenId: `member:${device.memberId}:${device.deviceId}`,
        tenantId: device.tenantId,
        label: device.displayName,
        authorizedProjects: [...device.authorizedProjects],
        authKind: 'ssh_session',
        memberId: device.memberId,
        displayName: device.displayName,
        deviceId: device.deviceId,
      }
      const staged = await this.stageRevisionLocked(stageActor, {
        uploadRequestId: `req:${input.submissionRequestId}`,
        manifest: input.manifest,
        files: input.files,
        audienceScope,
      })

      const nowIso = this.nowIso()
      const updatedRev: DeploymentRevisionRecord = {
        ...staged.revision,
        requestedByMemberId: device.memberId,
        requestedAt: nowIso,
        audienceScope,
      }
      await this.revisions.put(updatedRev.revisionId, updatedRev)
      if (input.manifest.manifestVersion >= CLOUD_RELEASE_MANIFEST_V6) {
        this.stampCurrentSchemaVersionLocked()
      }

      const active = this.currentActiveState()
      const targetKey = `${input.manifest.tenantId}:${input.manifest.projectCode}:${input.manifest.target.id}`
      const existingTarget = this.projectTargets.get(targetKey)
      const currentActiveRev = this.revisions.get(active.activeRevisionId)
      const sameProjectAndTargetAsLegacyActive = currentActiveRev?.projectCode === input.manifest.projectCode
        && currentActiveRev.manifest?.target.id === input.manifest.target.id
      const defaultBaseRevisionId = input.manifest.manifestVersion >= CLOUD_RELEASE_MANIFEST_V6
        ? (existingTarget?.activeRevisionId ?? (sameProjectAndTargetAsLegacyActive ? active.activeRevisionId : 'rev-0'))
        : active.activeRevisionId
      const baseActiveRevisionId = input.baseActiveRevisionId ?? defaultBaseRevisionId
      const baseRevision = this.revisions.get(baseActiveRevisionId) ?? null
      const webReadiness = await this.resolveWebReadiness()
      const connectorReadiness = await this.resolveConnectorReadiness()
      const projectReadiness = await this.resolveProjectReadiness()
      const disabledCapabilities = input.manifest.sourceKind === 'employee'
        ? this.listDisabledCapabilities(input.manifest.target.id)
        : []
      const disabledConnectorCapabilities = input.manifest.sourceKind === 'employee'
        ? (this.listDisabledConnectorCapabilitiesHook?.(input.manifest.target.id)
          ?? connectorReadiness?.disabledCapabilities.filter(item => item.employeeId === input.manifest.target.id)
          ?? [])
        : []
      const disabledProjectCapabilities = this.listDisabledProjectCapabilities(
        input.manifest.target.id,
        input.manifest.projectCode,
      )
      const baseApprovedAtConnectorSeq = baseRevision !== null
        ? (this.getRevisionApprovedAtConnectorSeqHook?.(baseRevision.revisionId) ?? null)
        : null
      const currentConnectorAuthSeq = this.getConnectorAuthSeqHook?.()
        ?? connectorReadiness?.connectorAuthSeq
        ?? 0
      const diffSummary = computePublicationDiffSummary(
        baseRevision?.manifest ?? null,
        input.manifest,
        audienceScope,
        baseRevision?.audienceScope ?? 'narrow',
        {
          ...(webReadiness !== undefined ? { webReadiness } : {}),
          disabledCapabilities,
          baseApprovedAtSeq: baseRevision?.approvedAtSeq ?? null,
          candidateProjectedApprovalSeq: this.currentAuthorizationSeq() + 1,
          ...(connectorReadiness !== undefined ? { connectorReadiness } : {}),
          disabledConnectorCapabilities,
          baseApprovedAtConnectorSeq,
          candidateProjectedConnectorApprovalSeq: currentConnectorAuthSeq + 1,
          ...(projectReadiness !== undefined ? { projectReadiness } : {}),
          disabledProjectCapabilities,
        },
      )

      const fileDigests: Record<string, string> = {}
      for (const file of input.manifest.files) {
        fileDigests[file.relativePath] = file.sha256
      }

      const requestId = `pubreq_${randomUUID().replaceAll('-', '').slice(0, 12)}`
      const requestedAudienceSummary = summarizeAudience(audienceScope, input.manifest.desiredAudience)

      // Build pending administrator reminder notifications embedded inside this single request record.
      const notifications: RequestNotificationRecord[] = []
      let activeAdmins: readonly AdminRegisterEntry[] = []
      if (this.adminRegisterPath !== undefined) {
        try {
          const register = await this.loadAdminRegisterLocked()
          activeAdmins = register.admins.filter(
            admin => admin.status === 'active' && admin.authorizedProjects.includes(input.manifest.projectCode),
          )
        } catch {
          activeAdmins = []
        }
      }
      for (const admin of activeAdmins) {
        const storedMember = this.orgMembers.get(admin.memberId)
        const feishuPerson = admin.feishuPerson ?? storedMember?.feishuPerson ?? null
        notifications.push({
          notificationId: `notif:${requestId}:${admin.memberId}:approval_requested`,
          eventKind: 'approval_requested',
          recipientMemberId: admin.memberId,
          recipientDisplayName: admin.displayName,
          recipientRole: 'admin',
          recipientFeishuPerson: feishuPerson,
          providerIdempotencyKey: deterministicUuid(`${tenantId}:${requestId}:${admin.memberId}:approval_requested`),
          summary: {
            requestId,
            applicantName: device.displayName,
            employeeName: input.manifest.target.name,
            revisionId: updatedRev.revisionId,
            requestedAudienceSummary,
            desktopInboxPath: '云端管理 → 待审批',
          },
          status: 'pending',
          attempts: 0,
          nextAttemptAt: nowIso,
          lastAttemptAt: null,
          lastError: null,
          providerMessageId: null,
          resolvedChatId: null,
          createdAt: nowIso,
          sentAt: null,
        })
      }

      const record: PublicationRequestRecord = {
        requestId,
        submissionRequestId: input.submissionRequestId,
        tenantId,
        organizationName: device.organizationName,
        projectCode: input.manifest.projectCode,
        sourceKind: input.manifest.sourceKind,
        targetId: input.manifest.target.id,
        targetName: input.manifest.target.name,
        authorMemberId: device.memberId,
        authorDisplayName: device.displayName,
        authorDeviceId: device.deviceId,
        candidateRevisionId: updatedRev.revisionId,
        manifestDigest,
        fileDigests,
        audienceScope,
        requestedAudience: input.manifest.desiredAudience,
        requestedAudienceDigest,
        organizationWideConfirmed,
        baseActiveRevisionId,
        diffSummary,
        status: 'pending',
        decision: null,
        activation: null,
        notifications,
        createdAt: nowIso,
        updatedAt: nowIso,
      }
      // Single-record durable write before acknowledging requestId.
      await this.publicationRequests.put(requestId, record)
      await this.appendAudit({
        actorTokenId: `member:${device.memberId}`,
        action: 'publication_request_submit',
        tenantId,
        projectCode: input.manifest.projectCode,
        revisionId: updatedRev.revisionId,
        outcome: 'ok',
        detail: `Submitted request ${requestId} for ${input.manifest.target.name} (${updatedRev.revisionId}, scope=${audienceScope})`,
      })
      if (notifications.length > 0) {
        this.onPublicationNotificationPending?.()
      }
      return { request: record, revision: updatedRev, validation: staged.validation, idempotentReplay: false }
    })
  }

  /**
   * Look up a publication request synchronously by ID for server-side negotiation and policy checks.
   *
   * @param requestId - Publication request ID.
   * @returns Stored publication request record, or undefined if absent.
   */
  getPublicationRequestById(requestId: string): PublicationRequestRecord | undefined {
    return this.publicationRequests.get(requestId)
  }

  /**
   * List publication requests from the server-backed Linux inbox, scoped to the authenticated
   * caller (active host administrators see all organization requests; members see their own).
   *
   * @param device - Authenticated organization device.
   * @param filter - Optional status or request-ID substring filter.
   * @returns Visible publication requests and pending count.
   */
  listPublicationRequests(
    device: AuthenticatedOrgDevice,
    filter?: { readonly status?: PublicationRequestRecord['status'] | undefined; readonly query?: string | undefined },
  ): Promise<{
    readonly pendingCount: number
    readonly isHostAdmin: boolean
    readonly requests: readonly PublicationRequestRecord[]
  }> {
    return this.mutate(async () => {
      let isHostAdmin = false
      if (this.adminRegisterPath !== undefined) {
        try {
          const register = await this.loadAdminRegisterLocked()
          isHostAdmin = findActiveAdminInRegister(register, device.memberId) !== undefined
        } catch {
          isHostAdmin = false
        }
      }
      const all = tableValues(this.publicationRequests)
        .filter(item => isHostAdmin || item.authorMemberId === device.memberId)
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      const pendingCount = all.filter(item => item.status === 'pending').length
      const needle = filter?.query?.trim().toLowerCase() ?? ''
      const filtered = all.filter((item) => {
        if (filter?.status !== undefined && item.status !== filter.status) return false
        if (needle !== '') {
          const haystack = `${item.requestId} ${item.targetName} ${item.authorDisplayName} ${item.candidateRevisionId} ${item.projectCode}`.toLowerCase()
          if (!haystack.includes(needle)) return false
        }
        return true
      })
      return { pendingCount, isHostAdmin, requests: filtered }
    })
  }

  /**
   * Look up one publication request by exact request ID for inbox review.
   *
   * @param device - Authenticated organization device.
   * @param requestId - Publication request ID (for example from a Feishu reminder DM).
   * @returns Matching publication request record.
   */
  getPublicationRequest(device: AuthenticatedOrgDevice, requestId: string): Promise<PublicationRequestRecord> {
    return this.mutate(async () => {
      const record = this.publicationRequests.get(requestId)
      if (!record || record.tenantId !== device.tenantId) {
        throw new CloudDeploymentError('REQUEST_NOT_FOUND', 404, `Publication request '${requestId}' was not found`)
      }
      let isHostAdmin = false
      if (this.adminRegisterPath !== undefined) {
        try {
          const register = await this.loadAdminRegisterLocked()
          isHostAdmin = findActiveAdminInRegister(register, device.memberId) !== undefined
        } catch {
          isHostAdmin = false
        }
      }
      if (!isHostAdmin && record.authorMemberId !== device.memberId) {
        throw new CloudDeploymentError('ADMIN_REQUIRED', 403, 'You do not have permission to view this publication request')
      }
      return record
    })
  }

  /**
   * Approve or reject a pending publication request inside the same sole writer that orders
   * administrator revocations. Re-reads the live host register, device, and session at decision time;
   * conditionally updates a pending request exactly once; returns the stored result to losing
   * concurrent decisions; and when activating, rechecks authority under the writer before committing
   * any active revision change.
   *
   * @param actor - Active SSH-verified administrator.
   * @param input - Exact bound candidate revision, manifest digest, audience digest, and decision.
   * @param hooks - Optional crash/concurrency test hooks.
   * @returns Stored decision result, idempotency/loser flag, and optional activation result.
   */
  async decidePublicationRequest(
    actor: AuthenticatedAdmin,
    input: {
      readonly requestId: string
      readonly decision: 'approve' | 'reject'
      readonly expectedCandidateRevisionId: string
      readonly expectedManifestDigest: string
      readonly expectedAudienceDigest: string
      readonly expectedAudienceScope: PublicationAudienceScope
      readonly expectedBaseActiveRevisionId?: string | undefined
      readonly reason?: string | undefined
      readonly enableIngress?: boolean | undefined
      readonly autoActivate?: boolean | undefined
    },
    hooks?: ActivationTestHooks & { readonly onAfterApproveBeforeActivate?: (() => Promise<void> | void) | undefined },
  ): Promise<{
    readonly alreadyDecided: boolean
    readonly request: PublicationRequestRecord
    readonly active?: ActiveDeploymentState | undefined
    readonly revision?: DeploymentRevisionRecord | undefined
  }> {
    const step1 = await this.mutate(async () => {
      const { entry, session } = await this.assertPrivilegedAdminLocked(actor)
      const record = this.publicationRequests.get(input.requestId)
      if (!record || record.tenantId !== actor.tenantId) {
        throw new CloudDeploymentError('REQUEST_NOT_FOUND', 404, `Publication request '${input.requestId}' was not found`)
      }
      this.assertTenantAndProject(actor, record.tenantId, record.projectCode)

      // Conditionally update a pending request ONCE; a losing concurrent decision returns the stored result.
      if (record.status !== 'pending') {
        return { wonDecision: false as const, request: record }
      }

      if (
        record.candidateRevisionId !== input.expectedCandidateRevisionId
        || record.manifestDigest !== input.expectedManifestDigest
        || record.requestedAudienceDigest !== input.expectedAudienceDigest
        || record.audienceScope !== input.expectedAudienceScope
        || (input.expectedBaseActiveRevisionId !== undefined && record.baseActiveRevisionId !== input.expectedBaseActiveRevisionId)
      ) {
        await this.appendAudit({
          actorTokenId: actor.tokenId,
          action: 'publication_request_decide',
          tenantId: record.tenantId,
          projectCode: record.projectCode,
          revisionId: record.candidateRevisionId,
          outcome: 'conflict',
          detail: `Decision binding mismatch on ${record.requestId} (candidate, files, or audience changed)`,
        })
        throw new CloudDeploymentError(
          'CANDIDATE_MISMATCH',
          409,
          'Approval binding does not match the frozen candidate revision, file digests, or requested audience',
        )
      }

      const nowIso = this.nowIso()
      const authorMember = this.orgMembers.get(record.authorMemberId)
      const authorFeishu = authorMember?.feishuPerson ?? null

      if (input.decision === 'reject') {
        const reason = input.reason?.trim() ?? ''
        if (reason.length === 0) {
          throw new CloudDeploymentError('REJECTION_REASON_REQUIRED', 400, 'Rejecting a publication request requires a reason')
        }
        const rejectNotice: RequestNotificationRecord = {
          notificationId: `notif:${record.requestId}:${record.authorMemberId}:decision_rejected`,
          eventKind: 'decision_rejected',
          recipientMemberId: record.authorMemberId,
          recipientDisplayName: record.authorDisplayName,
          recipientRole: 'author',
          recipientFeishuPerson: authorFeishu,
          providerIdempotencyKey: deterministicUuid(`${record.tenantId}:${record.requestId}:${record.authorMemberId}:decision_rejected`),
          summary: {
            requestId: record.requestId,
            applicantName: record.authorDisplayName,
            employeeName: record.targetName,
            revisionId: record.candidateRevisionId,
            requestedAudienceSummary: record.diffSummary.requestedAudienceSummary,
            desktopInboxPath: '云端管理 → 待审批',
            decisionOutcome: 'rejected',
            decisionReason: reason,
          },
          status: 'pending',
          attempts: 0,
          nextAttemptAt: nowIso,
          lastAttemptAt: null,
          lastError: null,
          providerMessageId: null,
          resolvedChatId: null,
          createdAt: nowIso,
          sentAt: null,
        }
        const rejectedRecord: PublicationRequestRecord = {
          ...record,
          status: 'rejected',
          decision: {
            outcome: 'rejected',
            decidedByMemberId: entry.memberId,
            decidedByDisplayName: entry.displayName,
            decidedByDeviceId: session.deviceId,
            decidedBySessionId: session.sessionId,
            decidedAt: nowIso,
            reason,
            activationRequestId: null,
            boundManifestDigest: record.manifestDigest,
            boundAudienceDigest: record.requestedAudienceDigest,
            boundAudienceScope: record.audienceScope,
          },
          notifications: [...record.notifications, rejectNotice],
          updatedAt: nowIso,
        }
        await this.publicationRequests.put(record.requestId, rejectedRecord)
        await this.appendAudit({
          actorTokenId: actor.tokenId,
          action: 'publication_request_reject',
          tenantId: record.tenantId,
          projectCode: record.projectCode,
          revisionId: record.candidateRevisionId,
          outcome: 'ok',
          detail: `Admin ${entry.memberId} rejected request ${record.requestId}: ${reason.slice(0, 120)}`,
        })
        this.onPublicationNotificationPending?.()
        return { wonDecision: true as const, outcome: 'rejected' as const, request: rejectedRecord }
      }

      // Independent server-side checks before approving: recheck author liveness, base revision, and staged files!
      if (authorMember !== undefined && authorMember.status !== 'active') {
        throw new CloudDeploymentError(
          'MEMBER_REMOVED',
          409,
          `Request author '${record.authorMemberId}' was removed; stale publication request cannot be approved`,
        )
      }
      const candidateRev = this.revisions.get(record.candidateRevisionId)
      if (!candidateRev || !candidateRev.manifest || !candidateRev.snapshotPath) {
        throw new CloudDeploymentError('REVISION_NOT_FOUND', 404, `Candidate revision '${record.candidateRevisionId}' is missing`)
      }
      const active = this.currentActiveState()
      const isMultiProjectV6 = candidateRev.manifest.manifestVersion >= CLOUD_RELEASE_MANIFEST_V6
      const currentTargetKey = `${record.tenantId}:${record.projectCode}:${record.targetId}`
      const currentTargetPtr = this.projectTargets.get(currentTargetKey)
      const currentActiveRev = this.revisions.get(active.activeRevisionId)
      const sameLegacyTarget = currentActiveRev?.projectCode === record.projectCode
        && currentActiveRev.manifest?.target.id === record.targetId
      const expectedOnlineBaseRevId = isMultiProjectV6
        ? (currentTargetPtr?.activeRevisionId ?? (sameLegacyTarget ? active.activeRevisionId : 'rev-0'))
        : active.activeRevisionId
      if (expectedOnlineBaseRevId !== record.baseActiveRevisionId) {
        throw new CloudDeploymentError(
          'BASE_REVISION_MISMATCH',
          409,
          `Online revision changed from '${record.baseActiveRevisionId}' to '${expectedOnlineBaseRevId}'; revise and resubmit`,
          { currentActiveRevisionId: expectedOnlineBaseRevId, currentGeneration: currentTargetPtr?.generation ?? active.generation },
        )
      }
      await this.verifyCandidateFilesUnmodifiedLocked(candidateRev.snapshotPath, record.fileDigests)
      if (this.projectDisclosureVerifier !== undefined) {
        let persistedDisclosures: Record<string, DisclosureMetadata> = {}
        const disclosureSidecarPath = join(this.stateDirectory, 'deployments', 'disclosures', `${candidateRev.revisionId}.json`)
        try {
          const raw = await readFile(disclosureSidecarPath, 'utf8')
          persistedDisclosures = z.record(z.string(), disclosureMetadataSchema).parse(JSON.parse(raw))
        } catch (error: unknown) {
          // Absent sidecar is normal for clean local-authored revisions; fail closed on malformed files.
          const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : ''
          if (code !== 'ENOENT') {
            throw new CloudDeploymentError(
              'UNVERIFIABLE_SOURCE_DIGEST',
              403,
              `Cannot verify staged disclosure metadata for revision '${candidateRev.revisionId}'`,
            )
          }
        }
        for (const [relativePath, fileSha] of Object.entries(record.fileDigests)) {
          const baseMeta = persistedDisclosures[relativePath] ?? disclosureMetadataSchema.parse({ origin: 'local_authored' })
          const liveOrigins = this.projectDisclosureVerifier.resolveAuthoritativeSourceOrigins?.({
            destinationProjectCode: record.projectCode,
            destinationAudienceScope: record.audienceScope,
            contentDigest: fileSha,
            sourceDigests: baseMeta.sourceDigests,
            sourcePaths: [relativePath],
            claimedScope: baseMeta.sourceAudienceScope,
            claimedSourceOrigins: baseMeta.sourceOrigins,
          })
          const liveScope = liveOrigins !== undefined
            ? liveOrigins.narrowestScope
            : (this.projectDisclosureVerifier.resolveAuthoritativeSourceAudienceScope(
              record.projectCode,
              [fileSha, ...baseMeta.sourceDigests],
              [relativePath],
              baseMeta.sourceAudienceScope,
            ) ?? baseMeta.sourceAudienceScope)
          const liveMeta: DisclosureMetadata = {
            ...baseMeta,
            ...(liveScope !== undefined ? { sourceAudienceScope: liveScope } : {}),
            ...(liveOrigins !== undefined && liveOrigins.sourceOrigins.length > 0
              ? { sourceOrigins: [...liveOrigins.sourceOrigins] }
              : {}),
          }
          const allowedOriginProjects = liveMeta.sourceOrigins?.map(o => o.projectCode)
          const liveCheck = evaluateDisclosurePolicy({
            route: 'employee_attachment',
            contentDigest: fileSha,
            destinationProjectCode: record.projectCode,
            destinationAudienceScope: record.audienceScope,
            metadata: liveMeta,
            verifyRenewedReviewApproval: (approvalId, digest, scope, destProject) =>
              this.projectDisclosureVerifier?.verifyRenewedReviewApproval(
                record.projectCode,
                approvalId,
                digest,
                scope ?? record.audienceScope,
                destProject ?? record.projectCode,
                allowedOriginProjects,
              ) ?? false,
            verifyExplicitReleaseApproval: (approvalId, digest, scope, sourceProject, destProject) =>
              this.projectDisclosureVerifier?.verifyExplicitReleaseApproval(
                sourceProject ?? record.projectCode,
                approvalId,
                digest,
                scope,
                destProject ?? record.projectCode,
              ) ?? false,
          })
          if (!liveCheck.allowed) {
            await this.appendAudit({
              actorTokenId: actor.tokenId,
              action: 'publication_request_decide',
              tenantId: record.tenantId,
              projectCode: record.projectCode,
              revisionId: candidateRev.revisionId,
              outcome: 'denied',
              detail: `Live disclosure recheck denied '${relativePath}' at approval: ${liveCheck.code}`,
            })
            throw new CloudDeploymentError(liveCheck.code, 403, liveCheck.reason)
          }
        }
      }
      const webReadiness = await this.resolveWebReadiness()
      const connectorReadiness = await this.resolveConnectorReadiness()
      const projectReadiness = await this.resolveProjectReadiness()
      const recheck = validateCloudReleaseManifest(candidateRev.manifest, {
        checkedBy: 'linux-runtime',
        inventory: this.getInventory(),
        ...(webReadiness !== undefined ? { webReadiness } : {}),
        ...(connectorReadiness !== undefined ? { connectorReadiness } : {}),
        ...(projectReadiness !== undefined ? { projectReadiness } : {}),
        enforceTenantMatch: true,
        enforceProjectGrant: true,
        enforceProvisionedCredentialRefs: true,
      })
      if (!recheck.ok) {
        throw new CloudDeploymentError(
          'MANIFEST_VALIDATION_FAILED',
          422,
          `Candidate '${candidateRev.revisionId}' failed independent Linux validation at approval time`,
          { validation: recheck },
        )
      }

      const approvedAtSeq = await this.bumpAuthorizationSeqLocked(record.tenantId)
      const approvedAtMembershipSeq = this.currentMembershipAuthSeq()
      const activationRequestId = `act-${record.requestId}`
      const approveNotice: RequestNotificationRecord = {
        notificationId: `notif:${record.requestId}:${record.authorMemberId}:decision_approved`,
        eventKind: 'decision_approved',
        recipientMemberId: record.authorMemberId,
        recipientDisplayName: record.authorDisplayName,
        recipientRole: 'author',
        recipientFeishuPerson: authorFeishu,
        providerIdempotencyKey: deterministicUuid(`${record.tenantId}:${record.requestId}:${record.authorMemberId}:decision_approved`),
        summary: {
          requestId: record.requestId,
          applicantName: record.authorDisplayName,
          employeeName: record.targetName,
          revisionId: record.candidateRevisionId,
          requestedAudienceSummary: record.diffSummary.requestedAudienceSummary,
          desktopInboxPath: '云端管理 → 待审批',
          decisionOutcome: 'approved',
        },
        status: 'pending',
        attempts: 0,
        nextAttemptAt: nowIso,
        lastAttemptAt: null,
        lastError: null,
        providerMessageId: null,
        resolvedChatId: null,
        createdAt: nowIso,
        sentAt: null,
      }
      await this.revisions.put(candidateRev.revisionId, {
        ...candidateRev,
        approvedByMemberId: entry.memberId,
        approvedAt: nowIso,
        approvedAtSeq,
      })
      if (this.onRevisionApproved !== undefined) {
        await this.onRevisionApproved(candidateRev.revisionId)
      }
      const approvedRecord: PublicationRequestRecord = {
        ...record,
        status: 'approved',
        decision: {
          outcome: 'approved',
          decidedByMemberId: entry.memberId,
          decidedByDisplayName: entry.displayName,
          decidedByDeviceId: session.deviceId,
          decidedBySessionId: session.sessionId,
          decidedAt: nowIso,
          reason: input.reason?.trim() || null,
          activationRequestId,
          boundManifestDigest: record.manifestDigest,
          boundAudienceDigest: record.requestedAudienceDigest,
          boundAudienceScope: record.audienceScope,
          approvedAtSeq,
          approvedAtMembershipSeq,
        },
        notifications: [...record.notifications, approveNotice],
        updatedAt: nowIso,
      }
      await this.publicationRequests.put(record.requestId, approvedRecord)
      await this.appendAudit({
        actorTokenId: actor.tokenId,
        action: 'publication_request_approve',
        tenantId: record.tenantId,
        projectCode: record.projectCode,
        revisionId: record.candidateRevisionId,
        outcome: 'ok',
        detail: `Admin ${entry.memberId} approved request ${record.requestId} (activation ${activationRequestId})`,
      })
      this.onPublicationNotificationPending?.()
      return { wonDecision: true as const, outcome: 'approved' as const, request: approvedRecord }
    })

    if (!step1.wonDecision) {
      return { alreadyDecided: true, request: step1.request }
    }
    if (step1.outcome === 'rejected' || input.autoActivate === false) {
      return { alreadyDecided: false, request: step1.request }
    }
    if (hooks?.onAfterApproveBeforeActivate) {
      await hooks.onAfterApproveBeforeActivate()
    }
    const activated = await this.activateApprovedRequest(
      actor,
      input.requestId,
      { enableIngress: input.enableIngress },
      hooks,
    )
    return {
      alreadyDecided: false,
      request: activated.request,
      active: activated.active,
      revision: activated.revision,
    }
  }

  /**
   * Activate an already-approved publication request under the sole writer, rechecking live
   * administrator authority, base revision, and candidate file digests BEFORE committing any
   * change to the active revision. Reports activation success or failure separately to the author.
   *
   * @param actor - Active SSH-verified administrator.
   * @param requestId - Approved publication request ID.
   * @param options - Optional ingress enablement flag.
   * @param hooks - Optional crash-injection hooks.
   * @returns Updated request record plus active state and revision on success.
   */
  activateApprovedRequest(
    actor: AuthenticatedAdmin,
    requestId: string,
    options?: { readonly enableIngress?: boolean | undefined },
    hooks?: ActivationTestHooks,
  ): Promise<{
    readonly request: PublicationRequestRecord
    readonly active?: ActiveDeploymentState | undefined
    readonly revision?: DeploymentRevisionRecord | undefined
    readonly idempotentReplay: boolean
  }> {
    return this.mutate(async () => {
      const record = this.publicationRequests.get(requestId)
      if (!record || record.tenantId !== actor.tenantId) {
        throw new CloudDeploymentError('REQUEST_NOT_FOUND', 404, `Publication request '${requestId}' was not found`)
      }
      if (record.status === 'activated') {
        const rev = this.revisions.get(record.candidateRevisionId)
        return { request: record, active: this.currentActiveState(), revision: rev, idempotentReplay: true }
      }
      if (record.status !== 'approved' || !record.decision?.activationRequestId) {
        throw new CloudDeploymentError('CHALLENGE_INVALID_STATE', 409, `Publication request '${requestId}' is '${record.status}' and cannot be activated`)
      }

      const nowIso = this.nowIso()
      const authorMember = this.orgMembers.get(record.authorMemberId)
      const authorFeishu = authorMember?.feishuPerson ?? null
      const activationRequestId = record.decision.activationRequestId

      // Recheck administrator authority under the sole writer BEFORE committing the active revision!
      try {
        await this.assertPrivilegedAdminLocked(actor)
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Administrator authority revoked before activation'
        const failedNotice: RequestNotificationRecord = {
          notificationId: `notif:${record.requestId}:${record.authorMemberId}:activation_failed`,
          eventKind: 'activation_failed',
          recipientMemberId: record.authorMemberId,
          recipientDisplayName: record.authorDisplayName,
          recipientRole: 'author',
          recipientFeishuPerson: authorFeishu,
          providerIdempotencyKey: deterministicUuid(`${record.tenantId}:${record.requestId}:${record.authorMemberId}:activation_failed`),
          summary: {
            requestId: record.requestId,
            applicantName: record.authorDisplayName,
            employeeName: record.targetName,
            revisionId: record.candidateRevisionId,
            requestedAudienceSummary: record.diffSummary.requestedAudienceSummary,
            desktopInboxPath: '云端管理 → 待审批',
            activationOutcome: 'failed',
            activationError: message.slice(0, 512),
          },
          status: 'pending',
          attempts: 0,
          nextAttemptAt: nowIso,
          lastAttemptAt: null,
          lastError: null,
          providerMessageId: null,
          resolvedChatId: null,
          createdAt: nowIso,
          sentAt: null,
        }
        await this.publicationRequests.put(record.requestId, {
          ...record,
          status: 'activation_failed',
          activation: {
            activationRequestId,
            activatedByMemberId: actor.memberId ?? actor.tokenId,
            activatedAt: nowIso,
            outcome: 'failed',
            error: message.slice(0, 512),
            activeRevisionId: null,
            generation: null,
          },
          notifications: [...record.notifications, failedNotice],
          updatedAt: nowIso,
        })
        this.onPublicationNotificationPending?.()
        throw error
      }

      const target = this.revisions.get(record.candidateRevisionId)
      if (!target) {
        throw new CloudDeploymentError('REVISION_NOT_FOUND', 404, `Candidate revision '${record.candidateRevisionId}' is missing`)
      }
      if (target.revokedAt !== undefined && target.revokedAt !== null) {
        throw new CloudDeploymentError('GRANT_REVOKED', 403, `Candidate revision '${target.revisionId}' was revoked before activation`)
      }
      const decidedByMember = this.orgMembers.get(record.decision.decidedByMemberId)
      if (decidedByMember !== undefined && decidedByMember.status !== 'active') {
        throw new CloudDeploymentError(
          'GRANT_REVOKED',
          403,
          `Approving member '${decidedByMember.memberId}' was removed before activation`,
        )
      }
      const active = this.currentActiveState()
      const isMultiProjectV6 = target.manifest !== null && target.manifest.manifestVersion >= CLOUD_RELEASE_MANIFEST_V6
      const targetKey = `${record.tenantId}:${record.projectCode}:${record.targetId}`
      const existingTargetPtr = this.projectTargets.get(targetKey)
      const currentActiveRev = this.revisions.get(active.activeRevisionId)
      const sameLegacyTarget = currentActiveRev?.projectCode === record.projectCode
        && currentActiveRev.manifest?.target.id === record.targetId
      const expectedOnlineBaseRevId = isMultiProjectV6
        ? (existingTargetPtr?.activeRevisionId ?? (sameLegacyTarget ? active.activeRevisionId : 'rev-0'))
        : active.activeRevisionId
      // Recovery: if this activationRequestId already won on the target or active revision, reconcile without double activation!
      if (
        target.lastActivationRequestId === activationRequestId
        && (active.activeRevisionId === target.revisionId || existingTargetPtr?.activeRevisionId === target.revisionId)
      ) {
        const synced: PublicationRequestRecord = {
          ...record,
          status: 'activated',
          activation: record.activation ?? {
            activationRequestId,
            activatedByMemberId: actor.memberId ?? actor.tokenId,
            activatedAt: target.activatedAt ?? nowIso,
            outcome: 'succeeded',
            error: null,
            activeRevisionId: target.revisionId,
            generation: existingTargetPtr?.generation ?? active.generation,
          },
          updatedAt: nowIso,
        }
        await this.publicationRequests.put(record.requestId, synced)
        return { request: synced, active, revision: target, idempotentReplay: true }
      }
      if (expectedOnlineBaseRevId !== record.baseActiveRevisionId) {
        throw new CloudDeploymentError(
          'BASE_REVISION_MISMATCH',
          409,
          `Online revision changed from '${record.baseActiveRevisionId}' to '${expectedOnlineBaseRevId}' before activation`,
          { currentActiveRevisionId: expectedOnlineBaseRevId, currentGeneration: existingTargetPtr?.generation ?? active.generation },
        )
      }
      if (target.snapshotPath !== null) {
        await this.verifyCandidateFilesUnmodifiedLocked(target.snapshotPath, record.fileDigests)
      }

      const currentIngressActive = currentActiveRev?.ingressEnabled === true
        || this.activeRouteForProject(target.projectCode) !== null
      const enableIngress = options?.enableIngress ?? (isMultiProjectV6 ? false : currentIngressActive)
      if (enableIngress && this.ingressCoordinator === undefined) {
        throw new CloudDeploymentError(
          'INGRESS_PREPARE_FAILED',
          503,
          'Cannot enable ingress task admission without an active ingress route coordinator',
          { currentActiveRevisionId: active.activeRevisionId, currentGeneration: active.generation },
        )
      }

      const shouldPromoteLegacySingleActive = !isMultiProjectV6
        || enableIngress
        || active.activeRevisionId === 'rev-0'
        || sameLegacyTarget

      let promoted: {
        readonly active: ActiveDeploymentState
        readonly revision: DeploymentRevisionRecord
        readonly idempotentReplay: boolean
      }
      if (shouldPromoteLegacySingleActive) {
        promoted = await this.promoteRevisionLocked(actor, target, active, {
          activationRequestId,
          expectedActiveRevisionId: active.activeRevisionId,
          enableIngress,
          actionName: 'deployment_activate',
        }, hooks)
      } else {
        // Multi-project target promotion isolated to `(tenantId, projectCode, publishedTargetId)`:
        // supersedes ONLY the prior revision of this same target without disturbing any other
        // project's or target's active revision or the legacy single-IM pointer.
        const nextGen = (existingTargetPtr?.generation ?? 0) + 1
        const priorRevId = existingTargetPtr?.activeRevisionId ?? null
        if (priorRevId !== null && priorRevId !== target.revisionId) {
          const priorRev = this.revisions.get(priorRevId)
          if (priorRev !== undefined && priorRev.status === 'active') {
            await this.revisions.put(priorRevId, {
              ...priorRev,
              status: 'superseded',
              supersededAt: nowIso,
            })
          }
        }
        const activatedRev: DeploymentRevisionRecord = {
          ...target,
          status: 'active',
          generation: nextGen,
          ingressEnabled: false,
          activatedAt: nowIso,
          supersededAt: null,
          lastActivationRequestId: activationRequestId,
          approvedAtSeq: record.decision.approvedAtSeq ?? target.approvedAtSeq ?? this.currentAuthorizationSeq(),
        }
        await this.revisions.put(activatedRev.revisionId, activatedRev)
        await this.appendAudit({
          actorTokenId: actor.tokenId,
          action: 'deployment_activate',
          tenantId: record.tenantId,
          projectCode: record.projectCode,
          revisionId: activatedRev.revisionId,
          outcome: 'ok',
          detail: `Activated multi-project target ${record.projectCode}/${record.targetId} at ${activatedRev.revisionId} (generation ${nextGen})`,
        })
        promoted = { active, revision: activatedRev, idempotentReplay: false }
      }

      // Always maintain the authoritative multi-project target pointer for `(tenantId, projectCode, publishedTargetId)`.
      if (target.manifest !== null) {
        const nextTargetGen = (existingTargetPtr?.generation ?? 0) + 1
        const prevRevId = existingTargetPtr?.activeRevisionId
        const previousRevisionId = prevRevId !== undefined && prevRevId !== promoted.revision.revisionId
          ? prevRevId
          : (existingTargetPtr?.previousRevisionId ?? null)
        await this.projectTargets.put(targetKey, {
          key: targetKey,
          tenantId: record.tenantId,
          projectCode: record.projectCode,
          publishedTargetId: record.targetId,
          sourceKind: record.sourceKind,
          activeRevisionId: promoted.revision.revisionId,
          previousRevisionId,
          generation: nextTargetGen,
          status: 'active',
          activatedAt: promoted.revision.activatedAt ?? nowIso,
          activatedByMemberId: actor.memberId ?? actor.tokenId,
          withdrawnAt: null,
          withdrawnByMemberId: null,
          withdrawnReason: null,
          updatedAt: nowIso,
        })
      }

      const successNotice: RequestNotificationRecord = {
        notificationId: `notif:${record.requestId}:${record.authorMemberId}:activation_succeeded`,
        eventKind: 'activation_succeeded',
        recipientMemberId: record.authorMemberId,
        recipientDisplayName: record.authorDisplayName,
        recipientRole: 'author',
        recipientFeishuPerson: authorFeishu,
        providerIdempotencyKey: deterministicUuid(`${record.tenantId}:${record.requestId}:${record.authorMemberId}:activation_succeeded`),
        summary: {
          requestId: record.requestId,
          applicantName: record.authorDisplayName,
          employeeName: record.targetName,
          revisionId: promoted.revision.revisionId,
          requestedAudienceSummary: record.diffSummary.requestedAudienceSummary,
          desktopInboxPath: '云端管理 → 待审批',
          activationOutcome: 'succeeded',
        },
        status: 'pending',
        attempts: 0,
        nextAttemptAt: nowIso,
        lastAttemptAt: null,
        lastError: null,
        providerMessageId: null,
        resolvedChatId: null,
        createdAt: nowIso,
        sentAt: null,
      }
      const activatedRecord: PublicationRequestRecord = {
        ...record,
        status: 'activated',
        activation: {
          activationRequestId,
          activatedByMemberId: actor.memberId ?? actor.tokenId,
          activatedAt: promoted.revision.activatedAt ?? nowIso,
          outcome: 'succeeded',
          error: null,
          activeRevisionId: promoted.active.activeRevisionId,
          generation: promoted.active.generation,
        },
        notifications: [...record.notifications, successNotice],
        updatedAt: nowIso,
      }
      await this.publicationRequests.put(record.requestId, activatedRecord)
      this.onPublicationNotificationPending?.()
      return {
        request: activatedRecord,
        active: promoted.active,
        revision: promoted.revision,
        idempotentReplay: promoted.idempotentReplay,
      }
    })
  }

  /**
   * Read the complete shared directory for a currently enrolled member device.
   * @param device - Authenticated caller.
   * @returns Direct publication policy and online employees.
   */
  listSharedEmployees(device: AuthenticatedOrgDevice): { directPublishEnabled: boolean; employees: SharedEmployee[] } {
    this.requireSharedMember(device)
    return {
      directPublishEnabled: this.sharedSettings.get('direct_publish') === true,
      employees: tableValues(this.sharedEmployees).filter(record => !record.withdrawn)
        .map(record => record.employee).sort((a, b) => a.name.localeCompare(b.name) || a.employeeId.localeCompare(b.employeeId)),
    }
  }

  /**
   * Change whether active members may publish their own employees directly.
   * @param actor - Live native administrator session.
   * @param enabled - Allow new publications while true.
   * @returns Persisted publishing policy.
   */
  setSharedPublishing(actor: AuthenticatedAdmin, enabled: boolean): Promise<{ directPublishEnabled: boolean }> {
    return this.mutate(async () => {
      await this.assertPrivilegedAdminLocked(actor)
      await this.sharedSettings.put('direct_publish', enabled)
      return { directPublishEnabled: enabled }
    })
  }

  /**
   * Publish an immutable employee snapshot with a member-owned directory pointer.
   * @param device - Authenticated organization device.
   * @param manifest - Selected local employee configuration.
   * @param files - Reviewed file bytes referenced by the manifest.
   * @param disclosure - Optional disclosure metadata checked before publication.
   * @returns Online employee entry.
   */
  publishSharedEmployee(
    device: AuthenticatedOrgDevice,
    manifest: CloudReleaseManifest,
    files: readonly StagedFileInput[],
    disclosure?: Record<string, unknown>,
  ): Promise<{ employee: SharedEmployee }> {
    return this.mutate(async () => {
      const member = this.requireSharedMember(device)
      if (!this.sharedSettings.get('direct_publish')) {
        throw new CloudDeploymentError('DIRECT_PUBLISH_DISABLED', 403, 'Organization direct publishing is disabled')
      }
      this.assertTenantAndProject(member, manifest.tenantId, manifest.projectCode)
      if (manifest.sourceKind !== 'employee') {
        throw new CloudDeploymentError('MANIFEST_VALIDATION_FAILED', 422, 'Only individual employees can be shared directly')
      }
      if (
        manifest.manifestVersion >= CLOUD_RELEASE_MANIFEST_V3
        || manifestRequestsOptionalWebGrants(manifest)
        || manifestRequestsConnectorGrants(manifest)
        || manifestRequestsProjectGrants(manifest)
      ) {
        throw new CloudDeploymentError(
          'OPTIONAL_CAPABILITY_REJECTED',
          422,
          'Direct publishing stays tool-free and rejects optional web, connector, or project grants; submit this employee through reviewed publication instead',
        )
      }
      const employeeId = deterministicUuid(JSON.stringify([member.tenantId, member.memberId, manifest.target.id]))
      const existing = this.sharedEmployees.get(employeeId)
      const digest = computeCloudReleaseManifestDigest(manifest)
      // Enforce unified disclosure policy on every attached file (`employee_attachment`) AND `direct_publication`!
      const fileDigests = files.map(file => ({
        file,
        sha: createHash('sha256').update(file.content).digest('hex'),
      }))
      const verifiedAttachedFileDigests = new Set<string>()
      for (const { file, sha: fileSha } of fileDigests) {
        const parsedFileMeta = disclosureMetadataSchema.parse({
          origin: 'local_authored',
          ...file.disclosure,
        })
        const fileResolvedOrigins = this.projectDisclosureVerifier?.resolveAuthoritativeSourceOrigins?.({
          destinationProjectCode: manifest.projectCode,
          destinationAudienceScope: 'organization_wide',
          contentDigest: fileSha,
          sourceDigests: parsedFileMeta.sourceDigests,
          sourcePaths: [file.relativePath],
          claimedScope: parsedFileMeta.sourceAudienceScope,
          claimedSourceOrigins: parsedFileMeta.sourceOrigins,
        })
        const fileAuthoritativeScope = fileResolvedOrigins !== undefined
          ? fileResolvedOrigins.narrowestScope
          : (this.projectDisclosureVerifier?.resolveAuthoritativeSourceAudienceScope(
            manifest.projectCode,
            [fileSha, ...parsedFileMeta.sourceDigests],
            [file.relativePath],
            parsedFileMeta.sourceAudienceScope,
          ) ?? parsedFileMeta.sourceAudienceScope)
        const fileOrigins = fileResolvedOrigins?.sourceOrigins ?? parsedFileMeta.sourceOrigins
        const fileMeta: DisclosureMetadata = {
          ...parsedFileMeta,
          ...(fileAuthoritativeScope !== undefined ? { sourceAudienceScope: fileAuthoritativeScope } : {}),
          ...(fileOrigins !== undefined && fileOrigins.length > 0 ? { sourceOrigins: [...fileOrigins] } : {}),
          ...(parsedFileMeta.renewedReviewApprovalId !== undefined && parsedFileMeta.renewedReviewBoundDigest === undefined
            ? { renewedReviewBoundDigest: fileSha }
            : {}),
        }
        const fileAllowedOrigins = fileMeta.sourceOrigins?.map(o => o.projectCode)
        const fileDecision = evaluateDisclosurePolicy({
          route: 'employee_attachment',
          contentDigest: fileSha,
          destinationProjectCode: manifest.projectCode,
          destinationAudienceScope: 'organization_wide',
          metadata: fileMeta,
          verifyRenewedReviewApproval: (approvalId, targetDigest, scope, destProject) =>
            this.projectDisclosureVerifier?.verifyRenewedReviewApproval(
              manifest.projectCode,
              approvalId,
              targetDigest,
              scope ?? 'organization_wide',
              destProject ?? manifest.projectCode,
              fileAllowedOrigins,
            ) ?? false,
          verifyExplicitReleaseApproval: (approvalId, targetDigest, scope, sourceProject, destProject) =>
            this.projectDisclosureVerifier?.verifyExplicitReleaseApproval(
              sourceProject ?? manifest.projectCode,
              approvalId,
              targetDigest,
              scope,
              destProject ?? manifest.projectCode,
            ) ?? false,
        })
        if (!fileDecision.allowed) {
          throw new CloudDeploymentError(fileDecision.code, 403, fileDecision.reason)
        }
        verifiedAttachedFileDigests.add(fileSha)
      }

      const parsedDirectMeta = disclosureMetadataSchema.parse({
        origin: 'local_authored',
        ...disclosure,
      })
      const soleFileSha = fileDigests.length === 1 ? fileDigests[0]?.sha : undefined
      const extraDirectDigests = parsedDirectMeta.sourceDigests.filter(d => !verifiedAttachedFileDigests.has(d))
      const directLookupDigests = soleFileSha !== undefined
        ? [...new Set([...parsedDirectMeta.sourceDigests, soleFileSha])]
        : extraDirectDigests
      const directResolvedOrigins = this.projectDisclosureVerifier?.resolveAuthoritativeSourceOrigins?.({
        destinationProjectCode: manifest.projectCode,
        destinationAudienceScope: 'organization_wide',
        sourceDigests: directLookupDigests,
        sourcePaths: soleFileSha !== undefined ? fileDigests.map(item => item.file.relativePath) : [],
        claimedScope: parsedDirectMeta.sourceAudienceScope,
        claimedSourceOrigins: parsedDirectMeta.sourceOrigins,
      })
      const directAuthoritativeSourceScope = directResolvedOrigins !== undefined
        ? directResolvedOrigins.narrowestScope
        : (this.projectDisclosureVerifier?.resolveAuthoritativeSourceAudienceScope(
          manifest.projectCode,
          directLookupDigests,
          soleFileSha !== undefined ? fileDigests.map(item => item.file.relativePath) : [],
          parsedDirectMeta.sourceAudienceScope,
        ) ?? parsedDirectMeta.sourceAudienceScope)
      const directSourceOrigins = directResolvedOrigins?.sourceOrigins ?? parsedDirectMeta.sourceOrigins
      const directAllowedOrigins = directSourceOrigins?.map(o => o.projectCode)
      const directReleaseCandidates = [
        ...(parsedDirectMeta.explicitReleaseApprovalId !== undefined ? [parsedDirectMeta.explicitReleaseApprovalId] : []),
        ...(parsedDirectMeta.explicitReleaseApprovalIds ?? []),
      ]
      const soleFileReleaseMatches = soleFileSha !== undefined && directReleaseCandidates.some((id) => {
        const origins = directSourceOrigins ?? [{ projectCode: manifest.projectCode, audienceScope: 'project_members' as const }]
        return origins.some(o => this.projectDisclosureVerifier?.verifyExplicitReleaseApproval(
          o.projectCode,
          id,
          soleFileSha,
          'organization_wide',
          manifest.projectCode,
        ) === true)
      })
      const directCheckDigest = parsedDirectMeta.renewedReviewBoundDigest !== undefined
        && soleFileSha !== undefined
        && parsedDirectMeta.renewedReviewBoundDigest === soleFileSha
        ? soleFileSha
        : (soleFileSha !== undefined && soleFileReleaseMatches ? soleFileSha : digest)
      const directMeta: DisclosureMetadata = {
        ...parsedDirectMeta,
        ...(directAuthoritativeSourceScope !== undefined ? { sourceAudienceScope: directAuthoritativeSourceScope } : {}),
        ...(directSourceOrigins !== undefined && directSourceOrigins.length > 0
          ? { sourceOrigins: [...directSourceOrigins] }
          : {}),
        ...(parsedDirectMeta.renewedReviewApprovalId !== undefined && parsedDirectMeta.renewedReviewBoundDigest === undefined
          ? {
            renewedReviewBoundDigest:
              soleFileSha !== undefined
                && this.projectDisclosureVerifier?.verifyRenewedReviewApproval(
                  manifest.projectCode,
                  parsedDirectMeta.renewedReviewApprovalId,
                  soleFileSha,
                  'organization_wide',
                  manifest.projectCode,
                  directAllowedOrigins,
                ) === true
                ? soleFileSha
                : digest,
          }
          : {}),
      }
      const effectiveDirectDigest = directMeta.renewedReviewBoundDigest === soleFileSha && soleFileSha !== undefined
        ? soleFileSha
        : directCheckDigest
      const directDecision = evaluateDisclosurePolicy({
        route: 'direct_publication',
        contentDigest: effectiveDirectDigest,
        destinationProjectCode: manifest.projectCode,
        destinationAudienceScope: 'organization_wide',
        metadata: directMeta,
        verifyRenewedReviewApproval: (approvalId, targetDigest, scope, destProject) =>
          (this.projectDisclosureVerifier?.verifyRenewedReviewApproval(
            manifest.projectCode,
            approvalId,
            targetDigest,
            scope ?? 'organization_wide',
            destProject ?? manifest.projectCode,
            directAllowedOrigins,
          ) ?? false)
          || (
            soleFileSha === undefined
            && fileDigests.length > 1
            && fileDigests.some(item => this.projectDisclosureVerifier?.verifyRenewedReviewApproval(
              manifest.projectCode,
              approvalId,
              item.sha,
              scope ?? 'organization_wide',
              destProject ?? manifest.projectCode,
              directAllowedOrigins,
            ) === true)
          ),
        verifyExplicitReleaseApproval: (approvalId, targetDigest, scope, sourceProject, destProject) =>
          this.projectDisclosureVerifier?.verifyExplicitReleaseApproval(
            sourceProject ?? manifest.projectCode,
            approvalId,
            targetDigest,
            scope,
            destProject ?? manifest.projectCode,
          ) ?? false,
      })
      if (!directDecision.allowed) {
        throw new CloudDeploymentError(directDecision.code, 403, directDecision.reason)
      }
      const withdrawnRecord = this.withdrawnSharedPublications.get(employeeId)
      if (withdrawnRecord?.withdrawnManifestDigests.includes(digest)) {
        throw new CloudDeploymentError(
          'CAS_CONFLICT',
          409,
          'This exact shared employee publication was withdrawn and cannot be republished; publish a newer revision',
        )
      }
      const current = existing && this.revisions.get(existing.employee.revisionId)
      if (existing && (manifest.target.sourceRevision < existing.employee.sourceRevision
        || (existing.withdrawn && manifest.target.sourceRevision <= existing.employee.sourceRevision))) {
        throw new CloudDeploymentError('CAS_CONFLICT', 409, 'Publish a newer employee revision')
      }
      if (current?.manifestDigest === digest && existing) return { employee: existing.employee }
      const uploadRequestId = 'shared:' + sha256Hex(JSON.stringify([employeeId, digest]))
      const staged = await this.stageRevisionLocked(
        { ...member, tokenId: 'member:' + member.memberId },
        { uploadRequestId, manifest, files, audienceScope: 'organization_wide' },
      )
      if (!staged.validation.ok) {
        throw new CloudDeploymentError('MANIFEST_VALIDATION_FAILED', 422, 'Linux rejected this revision', { validation: staged.validation })
      }
      if (
        existing?.publishedRevisionIds.includes(staged.revision.revisionId)
        || withdrawnRecord?.withdrawnRevisionIds.includes(staged.revision.revisionId)
      ) {
        throw new CloudDeploymentError('CAS_CONFLICT', 409, 'This revision has already been superseded')
      }
      const employee = {
        employeeId, ownerMemberId: member.memberId, name: manifest.target.name,
        revisionId: staged.revision.revisionId, sourceRevision: manifest.target.sourceRevision, updatedAt: this.nowIso(),
      }
      const previousPins = existing && !existing.withdrawn ? existing.publishedRevisionIds : []
      await this.sharedEmployees.put(employeeId, {
        employee, withdrawn: false, publishedRevisionIds: [...previousPins, employee.revisionId],
      })
      return { employee }
    })
  }

  /**
   * Withdraw the reviewed version from discovery and future turns.
   * @param actor - Live native administrator session.
   * @param employeeId - Organization directory identity.
   * @param revisionId - Expected online revision.
   * @returns Acknowledged withdrawal.
   */
  unpublishSharedEmployee(actor: AuthenticatedAdmin, employeeId: string, revisionId: string): Promise<{ unpublished: true }> {
    return this.mutate(async () => {
      await this.assertPrivilegedAdminLocked(actor)
      const entry = this.sharedEmployees.get(employeeId)
      if (!entry) throw new CloudDeploymentError('SHARED_EMPLOYEE_UNAVAILABLE', 404, 'Unknown shared employee')
      if (entry.employee.revisionId !== revisionId) throw new CloudDeploymentError('CAS_CONFLICT', 409, 'The online revision changed')
      const existingWithdrawn = this.withdrawnSharedPublications.get(employeeId)
      const withdrawnRevIds = new Set<string>(existingWithdrawn?.withdrawnRevisionIds ?? [])
      const withdrawnDigests = new Set<string>(existingWithdrawn?.withdrawnManifestDigests ?? [])
      for (const revId of [...entry.publishedRevisionIds, entry.employee.revisionId]) {
        withdrawnRevIds.add(revId)
        const rev = this.revisions.get(revId)
        if (rev !== undefined) withdrawnDigests.add(rev.manifestDigest)
      }
      await this.withdrawnSharedPublications.put(employeeId, {
        employeeId,
        withdrawnRevisionIds: [...withdrawnRevIds].sort(),
        withdrawnManifestDigests: [...withdrawnDigests].sort(),
        updatedAt: this.nowIso(),
      })
      await this.sharedEmployees.put(employeeId, { ...entry, withdrawn: true })
      return { unpublished: true }
    })
  }

  /**
   * Resolve an online employee and the immutable revision selected for a member's conversation.
   * @param device - Authenticated caller, rechecked against live member and device state.
   * @param employeeId - Organization directory identity.
   * @param revisionId - Existing conversation's pinned revision, omitted when starting a conversation.
   * @returns The selected Linux revision including its private snapshot location.
   */
  resolveSharedEmployee(device: AuthenticatedOrgDevice, employeeId: string, revisionId?: string): DeploymentRevisionRecord {
    this.requireSharedMember(device)
    const entry = this.sharedEmployees.get(employeeId)
    if (!entry || entry.withdrawn || (revisionId && !entry.publishedRevisionIds.includes(revisionId))) {
      throw new CloudDeploymentError('SHARED_EMPLOYEE_UNAVAILABLE', 404, 'The shared employee or revision is unavailable')
    }
    const revision = this.revisions.get(revisionId ?? entry.employee.revisionId)
    if (!revision?.manifest || revision.tenantId !== device.tenantId) {
      throw new CloudDeploymentError('SHARED_EMPLOYEE_UNAVAILABLE', 404, 'The shared employee revision is unavailable')
    }
    return revision
  }

  /**
   * Read the current monotonic capability authorization sequence synchronously.
   *
   * @returns Current non-negative authorization sequence number.
   */
  currentAuthorizationSeq(): number {
    return this.capabilityAuthState.get('current')?.authorizationSeq ?? 0
  }

  /**
   * Read the current monotonic membership authorization sequence synchronously.
   *
   * @returns Current non-negative membership authorization sequence number.
   */
  currentMembershipAuthSeq(): number {
    return this.capabilityAuthState.get('current')?.membershipAuthSeq ?? 0
  }

  private async bumpAuthorizationSeqLocked(tenantId: string): Promise<number> {
    const existing = this.capabilityAuthState.get('current')
    const nextSeq = (existing?.authorizationSeq ?? 0) + 1
    await this.capabilityAuthState.put('current', {
      id: 'current',
      tenantId,
      authorizationSeq: nextSeq,
      membershipAuthSeq: existing?.membershipAuthSeq ?? 0,
      updatedAt: this.nowIso(),
    })
    return nextSeq
  }

  private async bumpMembershipAuthSeqLocked(tenantId: string): Promise<number> {
    const existing = this.capabilityAuthState.get('current')
    const nextMembershipSeq = (existing?.membershipAuthSeq ?? 0) + 1
    await this.capabilityAuthState.put('current', {
      id: 'current',
      tenantId,
      authorizationSeq: existing?.authorizationSeq ?? 0,
      membershipAuthSeq: nextMembershipSeq,
      updatedAt: this.nowIso(),
    })
    this.stampCurrentSchemaVersionLocked()
    return nextMembershipSeq
  }

  private stampCurrentSchemaVersionLocked(): void {
    if (this.schemaStampedToCurrent || this.sqlitePath === undefined || this.sqlitePath === ':memory:') return
    const db = new DatabaseSync(this.sqlitePath, { readOnly: true, timeout: 5000 })
    try {
      const row = db.prepare('SELECT version FROM units WHERE name = ?').get(CLOUD_DEPLOYMENT_DOMAIN_NAME) as
        | { readonly version: number }
        | undefined
      if (row !== undefined && row.version < CLOUD_DEPLOYMENT_SCHEMA_VERSION) {
        throw new CloudDeploymentError(
          'STORE_MIGRATION_REQUIRED',
          503,
          `Refusing to write v${CLOUD_DEPLOYMENT_SCHEMA_VERSION} record into unmigrated schema v${row.version} store; run ensureCloudDeploymentStoreUpgraded first`,
        )
      }
      if (row !== undefined && row.version > CLOUD_DEPLOYMENT_SCHEMA_VERSION) {
        throw new CloudDeploymentError(
          'STORE_VERSION_NEWER',
          503,
          `Cloud deployment store schema v${row.version} is newer than supported v${CLOUD_DEPLOYMENT_SCHEMA_VERSION}`,
        )
      }
      this.schemaStampedToCurrent = true
    } finally {
      db.close()
    }
  }

  /**
   * Attach or replace the dynamic P1 project workspace readiness hook.
   *
   * @param getter - Async/sync readiness provider.
   */
  attachProjectReadinessHook(
    getter: () => Promise<CloudProjectWorkspaceReadinessSnapshot> | CloudProjectWorkspaceReadinessSnapshot,
  ): void {
    this.getProjectReadinessHook = getter
  }

  /**
   * Attach or replace the authoritative project-vault disclosure and renewed-review verifier
   * used during release staging, publication request submission, and direct employee publishing.
   *
   * @param verifier - Project workspace disclosure verifier or undefined.
   */
  attachProjectDisclosureVerifier(verifier: ProjectDisclosureVerifier | undefined): void {
    this.projectDisclosureVerifier = verifier
  }

  /**
   * Return the attached authoritative project disclosure verifier, if mounted.
   *
   * @returns Attached {@link ProjectDisclosureVerifier} or undefined.
   */
  getProjectDisclosureVerifier(): ProjectDisclosureVerifier | undefined {
    return this.projectDisclosureVerifier
  }

  /**
   * Attach a server-owned durable private-task ownership lookup hook (e.g. backed by `CloudArtifactStore`).
   *
   * @param resolver - Synchronous lookup returning durable server-owned task ownership metadata.
   */
  attachDurableTaskOwnershipResolver(
    resolver: (taskId: string) => DurablePrivateTaskOwnership | undefined,
  ): void {
    this.resolveDurableTaskOwnershipHook = resolver
  }

  /**
   * Resolve the live non-network Linux web provider readiness snapshot when configured,
   * or return undefined when no web readiness probe was wired (legacy test harnesses).
   *
   * @returns Non-secret web readiness snapshot or undefined.
   */
  async resolveWebReadiness(): Promise<CloudWebReadinessSnapshot | undefined> {
    if (this.getWebReadiness === undefined) return undefined
    return await this.getWebReadiness()
  }

  /**
   * Resolve the live Phase D connector readiness snapshot when configured.
   *
   * @returns Non-secret Phase D connector readiness snapshot or undefined.
   */
  async resolveConnectorReadiness(): Promise<CloudPhaseDReadinessSnapshot | undefined> {
    if (this.getConnectorReadiness === undefined) return undefined
    return await this.getConnectorReadiness()
  }

  /**
   * Resolve the live P1 project workspace readiness snapshot when configured.
   *
   * @returns Non-secret P1 project workspace readiness snapshot or undefined.
   */
  async resolveProjectReadiness(): Promise<CloudProjectWorkspaceReadinessSnapshot | undefined> {
    if (this.getProjectReadinessHook === undefined) return undefined
    return await this.getProjectReadinessHook()
  }

  /**
   * List durable live P1 project capability disablement records for this tenant,
   * optionally filtered to one employee and/or project.
   *
   * @param employeeId - Optional employee target ID filter.
   * @param projectCode - Optional project code filter.
   * @returns Stored project capability disablement states sorted by `disabledAtSeq`.
   */
  listDisabledProjectCapabilities(
    employeeId?: string,
    projectCode?: string,
  ): readonly ProjectCapabilityDisableState[] {
    return tableValues(this.projectCapabilityDisables)
      .filter(record =>
        (employeeId === undefined || record.employeeId === employeeId)
        && (projectCode === undefined || record.projectCode === projectCode),
      )
      .sort((a, b) => a.disabledAtSeq - b.disabledAtSeq)
      .map(record => ({
        employeeId: record.employeeId,
        projectCode: record.projectCode,
        capability: record.capability,
        audience: record.audience,
        disabledAtSeq: record.disabledAtSeq,
        operationId: record.operationId,
        disabledByMemberId: record.disabledByMemberId,
        disabledAt: record.disabledAt,
        reason: record.reason,
      }))
  }

  /**
   * Immediately disable one manifest v6 project workspace capability for a specific employee,
   * project, and audience. Requires an active SSH-verified administrator session, serializes
   * with dispatch reservations on the deployment store mutex, advances `authorizationSeq`, and
   * suppresses in-flight pinned tasks on that employee/project.
   *
   * @param actor - Active SSH-verified administrator.
   * @param input - Employee ID, project code, capability, audience, expected sequence, and idempotent operation ID.
   * @returns Durable disablement record, idempotency flag, and resulting monotonic sequence.
   */
  disableProjectCapability(actor: AuthenticatedAdmin, input: {
    readonly employeeId: string
    readonly projectCode: string
    readonly capability: OptionalProjectTool
    readonly audience: CapabilityAudience
    readonly expectedAuthorizationSeq: number
    readonly operationId: string
    readonly reason?: string | undefined
  }): Promise<{
    readonly alreadyApplied: boolean
    readonly idempotentReplay: boolean
    readonly authorizationSeq: number
    readonly record: ProjectCapabilityDisableState
  }> {
    return this.mutate(async () => {
      const { entry, session } = await this.assertPrivilegedAdminLocked(actor)
      const tenantId = this.getInventory().tenantId
      this.assertTenantAndProject(actor, tenantId, input.projectCode)
      const existingOp = this.projectCapabilityDisableOps.get(input.operationId)
      if (existingOp !== undefined) {
        if (
          existingOp.tenantId !== tenantId
          || existingOp.projectCode !== input.projectCode
          || existingOp.employeeId !== input.employeeId
          || existingOp.capability !== input.capability
          || existingOp.audience !== input.audience
        ) {
          throw new CloudDeploymentError(
            'OPERATION_CONFLICT',
            409,
            `Project capability disable operationId '${input.operationId}' was already used with different parameters`,
          )
        }
        const key = `${input.projectCode}:${input.employeeId}:${input.capability}:${input.audience}`
        const existingRecord = this.projectCapabilityDisables.get(key)
        return {
          alreadyApplied: true,
          idempotentReplay: true,
          authorizationSeq: this.currentAuthorizationSeq(),
          record: existingRecord
            ? {
              employeeId: existingRecord.employeeId,
              projectCode: existingRecord.projectCode,
              capability: existingRecord.capability,
              audience: existingRecord.audience,
              disabledAtSeq: existingRecord.disabledAtSeq,
              operationId: existingRecord.operationId,
              disabledByMemberId: existingRecord.disabledByMemberId,
              disabledAt: existingRecord.disabledAt,
              reason: existingRecord.reason,
            }
            : {
              employeeId: existingOp.employeeId,
              projectCode: existingOp.projectCode,
              capability: existingOp.capability,
              audience: existingOp.audience,
              disabledAtSeq: existingOp.disabledAtSeq,
              operationId: existingOp.operationId,
              disabledByMemberId: entry.memberId,
              disabledAt: existingOp.recordedAt,
              reason: null,
            },
        }
      }

      const currentSeq = this.currentAuthorizationSeq()
      if (input.expectedAuthorizationSeq !== currentSeq) {
        throw new CloudDeploymentError(
          'CAS_CONFLICT',
          409,
          `Authorization sequence changed (expected ${input.expectedAuthorizationSeq}, current ${currentSeq}); refresh status before disabling`,
          { currentAuthorizationSeq: currentSeq },
        )
      }

      const nextSeq = await this.bumpAuthorizationSeqLocked(tenantId)
      const nowIso = this.nowIso()
      const key = `${input.projectCode}:${input.employeeId}:${input.capability}:${input.audience}`
      const reason = input.reason?.trim() ? input.reason.trim().slice(0, 512) : null
      const record: ProjectCapabilityDisableRecord = {
        key,
        tenantId,
        projectCode: input.projectCode,
        employeeId: input.employeeId,
        capability: input.capability,
        audience: input.audience,
        disabledAtSeq: nextSeq,
        operationId: input.operationId,
        disabledByMemberId: entry.memberId,
        disabledByDeviceId: session.deviceId,
        disabledBySessionId: session.sessionId,
        disabledAt: nowIso,
        reason,
      }
      await this.projectCapabilityDisables.put(key, record)
      await this.projectCapabilityDisableOps.put(input.operationId, {
        operationId: input.operationId,
        tenantId,
        projectCode: input.projectCode,
        employeeId: input.employeeId,
        capability: input.capability,
        audience: input.audience,
        disabledAtSeq: nextSeq,
        recordedAt: nowIso,
      })
      // Suppress outstanding result delivery and context reuse on pinned deliveries for this employee and project.
      for (const pin of tableValues(this.pinnedDeliveries)) {
        if (pin.tenantId !== tenantId || pin.projectCode !== input.projectCode) continue
        const rev = this.revisions.get(pin.revisionId)
        if (rev?.manifest?.target.id === input.employeeId && pin.projectCapabilityRevoked !== true) {
          await this.pinnedDeliveries.put(pin.deliveryKey, {
            ...pin,
            projectCapabilityRevoked: true,
          })
        }
      }
      this.stampCurrentSchemaVersionLocked()
      await this.appendAudit({
        actorTokenId: actor.tokenId,
        action: 'project_capability_disable',
        tenantId,
        projectCode: input.projectCode,
        revisionId: this.currentActiveState().activeRevisionId,
        outcome: 'ok',
        detail: `Disabled project capability ${input.capability} (${input.audience}) for ${input.employeeId} at seq ${nextSeq}`,
      })
      this.emitLiveRevocation({
        kind: 'capability_disabled',
        projectCode: input.projectCode,
        employeeId: input.employeeId,
        capability: input.capability,
      })
      return {
        alreadyApplied: false,
        idempotentReplay: false,
        authorizationSeq: nextSeq,
        record: {
          employeeId: record.employeeId,
          projectCode: record.projectCode,
          capability: record.capability,
          audience: record.audience,
          disabledAtSeq: record.disabledAtSeq,
          operationId: record.operationId,
          disabledByMemberId: record.disabledByMemberId,
          disabledAt: record.disabledAt,
          reason: record.reason,
        },
      }
    })
  }

  /**
   * Designate or revoke explicit project managers for one project.
   * Project manager authority is strictly separate from host administration: host administrators
   * are never implicitly project managers, and project managers gain zero host admin authority.
   *
   * @param actor - Active SSH-verified host administrator.
   * @param input - Project code, member ID, active/revoked status, and optional reason.
   * @returns Persisted project manager record.
   */
  setProjectManager(actor: AuthenticatedAdmin, input: {
    readonly projectCode: string
    readonly memberId: string
    readonly status: 'active' | 'revoked'
    readonly reason?: string | undefined
  }): Promise<ProjectManagerRecord> {
    return this.mutate(async () => {
      const { entry } = await this.assertPrivilegedAdminLocked(actor)
      const tenantId = this.getInventory().tenantId
      this.assertTenantAndProject(actor, tenantId, input.projectCode)
      const member = this.orgMembers.get(input.memberId)
      if (!member || member.tenantId !== tenantId) {
        throw new CloudDeploymentError('MEMBER_NOT_FOUND', 404, `Member '${input.memberId}' was not found`)
      }
      if (input.status === 'active') {
        if (member.status !== 'active') {
          throw new CloudDeploymentError('MEMBER_REMOVED', 409, `Removed member '${input.memberId}' cannot be designated as project manager`)
        }
        if (!member.authorizedProjects.includes(input.projectCode)) {
          throw new CloudDeploymentError('PROJECT_NOT_AUTHORIZED', 403, `Member '${input.memberId}' is not authorized for project '${input.projectCode}'`)
        }
      }
      const nowIso = this.nowIso()
      const key = `${input.projectCode}:${input.memberId}`
      const existing = this.projectManagers.get(key)
      const record: ProjectManagerRecord = {
        key,
        tenantId,
        projectCode: input.projectCode,
        memberId: input.memberId,
        status: input.status,
        designatedByMemberId: existing?.designatedByMemberId ?? entry.memberId,
        designatedAt: existing?.designatedAt ?? nowIso,
        revokedAt: input.status === 'revoked' ? nowIso : null,
        revokedByMemberId: input.status === 'revoked' ? entry.memberId : null,
        reason: input.reason?.trim() ? input.reason.trim().slice(0, 512) : null,
      }
      await this.projectManagers.put(key, record)
      await this.bumpMembershipAuthSeqLocked(tenantId)
      await this.appendAudit({
        actorTokenId: actor.tokenId,
        action: input.status === 'active' ? 'project_manager_designate' : 'project_manager_revoke',
        tenantId,
        projectCode: input.projectCode,
        revisionId: null,
        outcome: 'ok',
        detail: `${input.status === 'active' ? 'Designated' : 'Revoked'} project manager ${input.memberId} for ${input.projectCode}`,
      })
      return record
    })
  }

  /**
   * List designated project manager records for a project (or all projects in this tenant).
   *
   * @param projectCode - Optional project code filter.
   * @returns Matching project manager records.
   */
  listProjectManagers(projectCode?: string): readonly ProjectManagerRecord[] {
    const tenantId = this.getInventory().tenantId
    return tableValues(this.projectManagers).filter(
      record => record.tenantId === tenantId && (projectCode === undefined || record.projectCode === projectCode),
    )
  }

  /**
   * Check whether `revisionId` is currently active for `projectCode` either as the primary tenant
   * active revision or as an active multi-project `ProjectPublishedTargetRecord` pointer.
   */
  private isRevisionActiveForProjectLocked(projectCode: string, revisionId: string): boolean {
    const rev = this.revisions.get(revisionId)
    if (!rev || rev.status !== 'active' || (rev.revokedAt !== undefined && rev.revokedAt !== null)) {
      return false
    }
    const active = this.currentActiveState()
    if (active.activeRevisionId === revisionId && rev.projectCode === projectCode) {
      return true
    }
    const tenantId = this.getInventory().tenantId
    for (const ptr of tableValues(this.projectTargets)) {
      if (
        ptr.tenantId === tenantId
        && ptr.projectCode === projectCode
        && ptr.status === 'active'
        && ptr.activeRevisionId === revisionId
      ) {
        return true
      }
    }
    return false
  }

  /**
   * List all multi-project published target records for this tenant, optionally filtered by project.
   *
   * @param projectCode - Optional project code filter.
   * @returns Durable project published target records.
   */
  listProjectTargets(projectCode?: string): readonly ProjectPublishedTargetRecord[] {
    const tenantId = this.getInventory().tenantId
    return tableValues(this.projectTargets).filter(
      record => record.tenantId === tenantId && (projectCode === undefined || record.projectCode === projectCode),
    )
  }

  /**
   * Look up one authoritative multi-project target pointer by `(projectCode, publishedTargetId)`.
   *
   * @param projectCode - Target project code.
   * @param publishedTargetId - Published employee or standing-team target ID.
   * @returns Stored target pointer or undefined.
   */
  getProjectTarget(projectCode: string, publishedTargetId: string): ProjectPublishedTargetRecord | undefined {
    const tenantId = this.getInventory().tenantId
    return this.projectTargets.get(`${tenantId}:${projectCode}:${publishedTargetId}`)
  }

  /**
   * List published targets authorized for one enrolled member device inside `projectCode`,
   * including pinned seat rosters and asset digests from each target's active revision manifest.
   *
   * @param device - Authenticated enrolled member device.
   * @param projectCode - Target project code.
   * @returns Authorized published target views for the project.
   */
  listAuthorizedProjectTargets(
    device: AuthenticatedOrgDevice,
    projectCode: string,
  ): readonly ProjectPublishedTargetView[] {
    const decision = this.getAuthorizationResolver().authorizeAccess({
      point: 'cached_view',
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
    if (!decision.allowed) {
      throw new CloudDeploymentError('PROJECT_NOT_AUTHORIZED', 403, decision.reason)
    }
    const tenantId = this.getInventory().tenantId
    const out: ProjectPublishedTargetView[] = []
    for (const ptr of tableValues(this.projectTargets)) {
      if (ptr.tenantId !== tenantId || ptr.projectCode !== projectCode) continue
      const rev = this.revisions.get(ptr.activeRevisionId)
      if (!rev || !rev.manifest) continue
      const revRevoked = rev.revokedAt !== undefined && rev.revokedAt !== null
      const standingTemplate = rev.manifest.sourceKind === 'standing_team'
        ? (rev.manifest.target.id === 'document' || rev.manifest.target.id === 'case' || rev.manifest.target.id === 'comms'
          ? rev.manifest.target.id
          : null)
        : null
      out.push({
        tenantId: ptr.tenantId,
        projectCode: ptr.projectCode,
        publishedTargetId: ptr.publishedTargetId,
        name: rev.manifest.target.name,
        sourceKind: ptr.sourceKind,
        standingTeamTemplate: standingTemplate,
        activeRevisionId: ptr.activeRevisionId,
        previousRevisionId: ptr.previousRevisionId,
        generation: ptr.generation,
        status: revRevoked ? 'withdrawn' : ptr.status,
        audienceScope: rev.audienceScope ?? 'narrow',
        manifestVersion: rev.manifest.manifestVersion,
        approvedAtSeq: rev.approvedAtSeq ?? null,
        activatedAt: ptr.activatedAt,
        withdrawnAt: revRevoked ? (rev.revokedAt ?? ptr.withdrawnAt) : ptr.withdrawnAt,
        withdrawnReason: revRevoked ? (ptr.withdrawnReason ?? 'Revision revoked') : ptr.withdrawnReason,
        seats: rev.manifest.seats.map(seat => ({
          seatId: seat.seatId,
          role: seat.role,
          name: seat.name,
          responsibility: seat.responsibility,
          modelRoute: { ...seat.modelRoute },
          modelCredentialRef: seat.modelCredentialRef,
        })),
        pinnedAssetDigests: rev.manifest.files.map(f => f.sha256),
      })
    }
    return out.sort((a, b) => a.publishedTargetId.localeCompare(b.publishedTargetId))
  }

  /**
   * Withdraw one published project target as a designated project manager, immediately blocking
   * new assignments and suppressing tool dispatch, delivery, and context reuse for pinned runs
   * without affecting other projects or targets.
   *
   * @param device - Authenticated enrolled device of a designated project manager.
   * @param input - Target project, publishedTargetId, and withdrawal reason.
   * @returns Updated withdrawn target record.
   */
  withdrawProjectTarget(
    device: AuthenticatedOrgDevice,
    input: {
      readonly projectCode: string
      readonly publishedTargetId: string
      readonly reason: string
    },
  ): Promise<ProjectPublishedTargetRecord> {
    return this.mutate(async () => {
      const tenantId = this.getInventory().tenantId
      const targetKey = `${tenantId}:${input.projectCode}:${input.publishedTargetId}`
      const existing = this.projectTargets.get(targetKey)
      if (!existing) {
        throw new CloudDeploymentError(
          'REVISION_NOT_FOUND',
          404,
          `Published target '${input.publishedTargetId}' was not found in project '${input.projectCode}'`,
        )
      }
      const mgr = this.getAuthorizationResolver().authorizeProjectManager({
        caller: {
          kind: 'device',
          tenantId: device.tenantId,
          memberId: device.memberId,
          deviceId: device.deviceId,
          verifiedPerson: device.feishuPerson ?? null,
          isHostAdmin: device.role === 'admin',
        },
        projectCode: input.projectCode,
        revisionId: existing.activeRevisionId,
      })
      if (!mgr.allowed) {
        throw new CloudDeploymentError('PROJECT_NOT_AUTHORIZED', 403, mgr.reason)
      }
      const nowIso = this.nowIso()
      const updated: ProjectPublishedTargetRecord = {
        ...existing,
        status: 'withdrawn',
        withdrawnAt: nowIso,
        withdrawnByMemberId: device.memberId,
        withdrawnReason: input.reason.trim().slice(0, 512) || 'Withdrawn by designated project manager',
        updatedAt: nowIso,
      }
      await this.projectTargets.put(targetKey, updated)
      // Immediately suppress all admitted pinned deliveries tied to this withdrawn project target.
      for (const pin of tableValues(this.pinnedDeliveries)) {
        if (pin.tenantId !== tenantId || pin.projectCode !== input.projectCode || pin.projectCapabilityRevoked === true) {
          continue
        }
        const pinRev = this.revisions.get(pin.revisionId)
        const matchesTarget = pin.revisionId === existing.activeRevisionId
          || pinRev?.manifest?.target.id === input.publishedTargetId
        if (matchesTarget) {
          await this.pinnedDeliveries.put(pin.deliveryKey, {
            ...pin,
            projectCapabilityRevoked: true,
          })
        }
      }
      await this.bumpAuthorizationSeqLocked(tenantId)
      await this.appendAudit({
        actorTokenId: `member:${device.memberId}:${device.deviceId}`,
        action: 'deployment_rollback',
        tenantId,
        projectCode: input.projectCode,
        revisionId: existing.activeRevisionId,
        outcome: 'ok',
        detail: `Designated manager ${device.memberId} withdrew target ${input.projectCode}/${input.publishedTargetId}: ${updated.withdrawnReason}`,
      })
      this.emitLiveRevocation({
        kind: 'target_withdrawn',
        projectCode: input.projectCode,
        targetId: input.publishedTargetId,
        revisionId: existing.activeRevisionId,
      })
      return updated
    })
  }

  /**
   * Roll back one published project target to a verified prior revision without lifting any
   * active revocations, disabled capabilities, or un-pinning admitted runs.
   *
   * @param device - Authenticated enrolled device of a designated project manager.
   * @param input - Project code, target ID, prior targetRevisionId, expectedActiveRevisionId, and reason.
   * @returns Updated project target record pointing at `targetRevisionId`.
   */
  rollbackProjectTarget(
    device: AuthenticatedOrgDevice,
    input: {
      readonly projectCode: string
      readonly publishedTargetId: string
      readonly targetRevisionId: string
      readonly expectedActiveRevisionId: string
      readonly reason: string
    },
  ): Promise<ProjectPublishedTargetRecord> {
    return this.mutate(async () => {
      const tenantId = this.getInventory().tenantId
      const targetKey = `${tenantId}:${input.projectCode}:${input.publishedTargetId}`
      const existing = this.projectTargets.get(targetKey)
      if (!existing) {
        throw new CloudDeploymentError(
          'REVISION_NOT_FOUND',
          404,
          `Published target '${input.publishedTargetId}' was not found in project '${input.projectCode}'`,
        )
      }
      const mgr = this.getAuthorizationResolver().authorizeProjectManager({
        caller: {
          kind: 'device',
          tenantId: device.tenantId,
          memberId: device.memberId,
          deviceId: device.deviceId,
          verifiedPerson: device.feishuPerson ?? null,
          isHostAdmin: device.role === 'admin',
        },
        projectCode: input.projectCode,
        revisionId: existing.activeRevisionId,
      })
      if (!mgr.allowed) {
        throw new CloudDeploymentError('PROJECT_NOT_AUTHORIZED', 403, mgr.reason)
      }
      if (existing.activeRevisionId !== input.expectedActiveRevisionId) {
        throw new CloudDeploymentError(
          'BASE_REVISION_MISMATCH',
          409,
          `Active target revision is '${existing.activeRevisionId}', not '${input.expectedActiveRevisionId}'`,
        )
      }
      const priorRev = this.revisions.get(input.targetRevisionId)
      if (!priorRev || !priorRev.manifest || priorRev.tenantId !== tenantId || priorRev.projectCode !== input.projectCode) {
        throw new CloudDeploymentError(
          'REVISION_NOT_FOUND',
          404,
          `Rollback target revision '${input.targetRevisionId}' does not exist in project '${input.projectCode}'`,
        )
      }
      if (priorRev.manifest.target.id !== input.publishedTargetId) {
        throw new CloudDeploymentError(
          'MANIFEST_VALIDATION_FAILED',
          422,
          `Revision '${input.targetRevisionId}' belongs to target '${priorRev.manifest.target.id}', not '${input.publishedTargetId}'`,
        )
      }
      if (priorRev.revokedAt !== undefined && priorRev.revokedAt !== null) {
        throw new CloudDeploymentError(
          'GRANT_REVOKED',
          403,
          `Revision '${input.targetRevisionId}' was revoked and cannot be rolled back to`,
        )
      }
      if (priorRev.snapshotPath !== null) {
        const expectedDigests: Record<string, string> = {}
        for (const f of priorRev.manifest.files) expectedDigests[f.relativePath] = f.sha256
        await this.verifyCandidateFilesUnmodifiedLocked(priorRev.snapshotPath, expectedDigests)
      }
      const webReadiness = await this.resolveWebReadiness()
      const connectorReadiness = await this.resolveConnectorReadiness()
      const projectReadiness = await this.resolveProjectReadiness()
      const recheck = validateCloudReleaseManifest(priorRev.manifest, {
        checkedBy: 'linux-runtime',
        inventory: this.getInventory(),
        ...(webReadiness !== undefined ? { webReadiness } : {}),
        ...(connectorReadiness !== undefined ? { connectorReadiness } : {}),
        ...(projectReadiness !== undefined ? { projectReadiness } : {}),
        enforceTenantMatch: true,
        enforceProjectGrant: true,
        enforceProvisionedCredentialRefs: true,
      })
      if (!recheck.ok) {
        throw new CloudDeploymentError(
          'MANIFEST_VALIDATION_FAILED',
          422,
          `Rollback revision '${input.targetRevisionId}' failed live revalidation`,
          { validation: recheck },
        )
      }

      const nowIso = this.nowIso()
      const nextGen = existing.generation + 1
      if (existing.activeRevisionId !== priorRev.revisionId) {
        const oldRev = this.revisions.get(existing.activeRevisionId)
        if (oldRev && oldRev.status === 'active') {
          await this.revisions.put(oldRev.revisionId, {
            ...oldRev,
            status: 'superseded',
            supersededAt: nowIso,
          })
        }
      }
      // Preserve priorRev.approvedAtSeq & approvedAtMembershipSeq so rollback NEVER lifts any newer capability disable or revocation!
      await this.revisions.put(priorRev.revisionId, {
        ...priorRev,
        status: 'active',
        generation: nextGen,
        activatedAt: nowIso,
        supersededAt: null,
      })
      const updated: ProjectPublishedTargetRecord = {
        ...existing,
        activeRevisionId: priorRev.revisionId,
        previousRevisionId: existing.activeRevisionId,
        generation: nextGen,
        status: 'active',
        activatedAt: nowIso,
        activatedByMemberId: device.memberId,
        withdrawnAt: null,
        withdrawnByMemberId: null,
        withdrawnReason: null,
        updatedAt: nowIso,
      }
      await this.projectTargets.put(targetKey, updated)
      await this.appendAudit({
        actorTokenId: `member:${device.memberId}:${device.deviceId}`,
        action: 'deployment_rollback',
        tenantId,
        projectCode: input.projectCode,
        revisionId: priorRev.revisionId,
        outcome: 'ok',
        detail: `Designated manager ${device.memberId} rolled back ${input.projectCode}/${input.publishedTargetId} from ${existing.activeRevisionId} to ${priorRev.revisionId}: ${input.reason.slice(0, 120)}`,
      })
      return updated
    })
  }

  /**
   * Check whether a published project target or shared employee revision has been withdrawn.
   *
   * @param projectCode - Project code.
   * @param targetId - Published employee or standing-team target identifier.
   * @param revisionId - Optional specific revision identifier.
   * @returns True when the target or revision has been withdrawn.
   */
  isTargetWithdrawn(projectCode: string, targetId: string, revisionId?: string): boolean {
    const tenantId = this.getInventory().tenantId
    const target = this.projectTargets.get(`${tenantId}:${projectCode}:${targetId}`)
    if (target !== undefined && target.status === 'withdrawn') return true
    for (const shared of tableValues(this.sharedEmployees)) {
      if (
        shared.withdrawn
        && (shared.employee.employeeId === targetId
          || (revisionId !== undefined && shared.publishedRevisionIds.includes(revisionId)))
      ) {
        return true
      }
    }
    return false
  }

  /**
   * Return the ONE shared server-side authorization resolver backed by this deployment store.
   *
   * @param hooks - Optional static TaskAuthority / revocation hooks for channel runtime paths.
   * @returns Shared {@link CloudAuthorizationResolver}.
   */
  getAuthorizationResolver(hooks?: {
    readonly hasStaticTaskGrant?: ((projectCode: string, person: VerifiedPerson) => boolean) | undefined
    readonly isStaticPersonRevoked?: ((personKeyValue: string) => boolean) | undefined
  }): CloudAuthorizationResolver {
    const tenantId = this.getInventory().tenantId
    return new CloudAuthorizationResolver({
      tenantId,
      getOrgMember: memberId => this.orgMembers.get(memberId),
      listOrgMembers: () => tableValues(this.orgMembers),
      getOrgDevice: deviceId => this.orgDevices.get(deviceId),
      listMemberDevices: memberId => tableValues(this.orgDevices).filter(d => d.memberId === memberId && d.tenantId === tenantId),
      getRevision: revisionId => this.revisions.get(revisionId),
      getEffectiveAudienceScope: (revisionId, deliveryKey) => {
        if (deliveryKey !== undefined) {
          const pin = this.pinnedDeliveries.get(deliveryKey)
          if (pin?.audienceScope !== undefined) return pin.audienceScope
          if (pin !== undefined) {
            const gen = this.generations.get(String(pin.generation))
            if (gen?.audienceScope !== undefined) return gen.audienceScope
          }
        }
        const rev = this.revisions.get(revisionId)
        return rev?.audienceScope ?? 'narrow'
      },
      listParticipantGrants: projectCode => tableValues(this.feishuParticipants).filter(
        g => g.tenantId === tenantId && g.projectCode === projectCode,
      ),
      getCapabilityAuthorizationSeq: () => this.currentAuthorizationSeq(),
      getMembershipAuthorizationSeq: () => this.currentMembershipAuthSeq(),
      getMemberRemovedAtSeq: memberId => this.orgState.get('current')?.revokedMemberSequences[memberId],
      listDisabledWebCapabilities: employeeId => this.listDisabledCapabilities(employeeId),
      listDisabledConnectorCapabilities: employeeId => this.listDisabledConnectorCapabilitiesHook?.(employeeId) ?? [],
      listDisabledProjectCapabilities: (employeeId, projectCode) => this.listDisabledProjectCapabilities(employeeId, projectCode),
      isTargetWithdrawn: (projectCode, targetId, revisionId) => this.isTargetWithdrawn(projectCode, targetId, revisionId),
      isRouteEnabled: (routeId) => {
        const route = this.feishuRoutes.get(routeId)
        return route !== undefined && route.enabled && route.disabledAt === null
      },
      listProjectManagers: projectCode => this.listProjectManagers(projectCode),
      ...(hooks?.hasStaticTaskGrant !== undefined ? { hasStaticTaskGrant: hooks.hasStaticTaskGrant } : {}),
      ...(hooks?.isStaticPersonRevoked !== undefined ? { isStaticPersonRevoked: hooks.isStaticPersonRevoked } : {}),
      ...(this.getRevisionApprovedAtConnectorSeqHook !== undefined
        ? { getRevisionApprovedAtConnectorSeq: this.getRevisionApprovedAtConnectorSeqHook }
        : {}),
    })
  }

  /**
   * List durable live capability disablement records for this tenant, optionally filtered to one employee.
   *
   * @param employeeId - Optional employee target ID filter.
   * @returns Stored capability disablement states sorted by `disabledAtSeq`.
   */
  listDisabledCapabilities(employeeId?: string): readonly CapabilityDisableState[] {
    return tableValues(this.capabilityDisables)
      .filter(record => employeeId === undefined || record.employeeId === employeeId)
      .sort((a, b) => a.disabledAtSeq - b.disabledAtSeq)
      .map(record => ({
        employeeId: record.employeeId,
        capability: record.capability,
        audience: record.audience,
        disabledAtSeq: record.disabledAtSeq,
        operationId: record.operationId,
        disabledByMemberId: record.disabledByMemberId,
        disabledAt: record.disabledAt,
        reason: record.reason,
      }))
  }

  /**
   * Return all redacted web dispatch and delivery correlation audit entries sorted by sequence.
   * Never contains query strings, URLs, prompts, or response bodies.
   *
   * @returns Redacted web dispatch audit records.
   */
  listWebDispatchAudit(): readonly WebDispatchAuditRecord[] {
    return tableValues(this.webDispatchAudit).sort((a, b) => a.seq - b.seq)
  }

  /**
   * Return non-secret public web provider readiness for `/v1/admin/capabilities/readiness`
   * without exposing tenant operational records, employee IDs, or credentials.
   *
   * @returns Versioned non-secret web provider readiness response.
   */
  async getPublicWebReadiness(): Promise<{
    readonly version: 1
    readonly tenantId: string
    readonly webReadiness: CloudWebReadinessSnapshot
  }> {
    const inventory = this.getInventory()
    const webReadiness = (await this.resolveWebReadiness()) ?? buildFallbackWebReadiness(inventory)
    return {
      version: 1,
      tenantId: inventory.tenantId,
      webReadiness,
    }
  }

  /**
   * Return authenticated live capability readiness, active employee effective grants per audience,
   * current monotonic authorization sequence, and active capability disablements.
   *
   * When `options.includeWorkflowDetails` is true (negotiated by manifest v4 clients), preserves
   * `activeRevision.sourceKind === 'workflow'` and attaches `activeRevision.workflowTarget`. Older
   * clients omitting the flag receive the strict Phase A wire fields unchanged.
   *
   * @param options - Optional negotiated wire projection flags.
   * @returns Versioned authenticated capability status payload.
   */
  async getCapabilityStatus(options?: {
    readonly includeWorkflowDetails?: boolean | undefined
    readonly includeProjectDetails?: boolean | undefined
  }): Promise<{
    readonly version: 1
    readonly tenantId: string
    readonly authorizationSeq: number
    readonly membershipAuthSeq?: number
    readonly webReadiness: CloudWebReadinessSnapshot
    readonly projectReadiness?: CloudProjectWorkspaceReadinessSnapshot | null
    readonly activeRevision: {
      readonly revisionId: string
      readonly generation: number
      readonly sourceKind: 'employee' | 'standing_team' | 'workflow' | null
      readonly workflowTarget?: {
        readonly workflowId: string
        readonly workflowVersion: string
      } | null
      readonly targetId: string | null
      readonly targetName: string | null
      readonly approvedAtSeq: number | null
      readonly audienceScope: PublicationAudienceScope | null
      readonly effectiveCapabilities: {
        readonly private: {
          readonly requested: readonly OptionalWebCapability[]
          readonly effective: readonly OptionalWebCapability[]
          readonly masked: readonly OptionalWebCapability[]
          readonly unavailable: readonly OptionalWebCapability[]
          readonly restoreRequested: readonly OptionalWebCapability[]
        }
        readonly group: {
          readonly requested: readonly OptionalWebCapability[]
          readonly effective: readonly OptionalWebCapability[]
          readonly masked: readonly OptionalWebCapability[]
          readonly unavailable: readonly OptionalWebCapability[]
          readonly restoreRequested: readonly OptionalWebCapability[]
        }
      }
      readonly effectiveProjectCapabilities?: {
        readonly private: {
          readonly requested: readonly OptionalProjectTool[]
          readonly effective: readonly OptionalProjectTool[]
          readonly masked: readonly OptionalProjectTool[]
          readonly unavailable: readonly OptionalProjectTool[]
          readonly restoreRequested: readonly OptionalProjectTool[]
        }
        readonly group: {
          readonly requested: readonly OptionalProjectTool[]
          readonly effective: readonly OptionalProjectTool[]
          readonly masked: readonly OptionalProjectTool[]
          readonly unavailable: readonly OptionalProjectTool[]
          readonly restoreRequested: readonly OptionalProjectTool[]
        }
      }
    }
    readonly disabledCapabilities: readonly CapabilityDisableState[]
    readonly disabledProjectCapabilities?: readonly ProjectCapabilityDisableState[]
  }> {
    const includeWorkflowDetails = options?.includeWorkflowDetails === true
    const includeProjectDetails = options?.includeProjectDetails === true
    const inventory = this.getInventory()
    const webReadiness = (await this.resolveWebReadiness()) ?? buildFallbackWebReadiness(inventory)
    const projectReadiness = includeProjectDetails ? (await this.resolveProjectReadiness() ?? null) : undefined
    const activeState = this.currentActiveState()
    const activeRev = this.currentActiveRevision()
    const disabledAll = this.listDisabledCapabilities()
    const disabledProjectAll = includeProjectDetails ? this.listDisabledProjectCapabilities() : undefined
    const manifest = activeRev.manifest
    const leadSeat = manifest?.seats.find(s => s.role === 'lead') ?? manifest?.seats[0]
    const availableOptionalTools = availableOptionalWebToolsFromReadiness(webReadiness)
    const emptyAudience = {
      requested: [] as readonly OptionalWebCapability[],
      effective: [] as readonly OptionalWebCapability[],
      masked: [] as readonly OptionalWebCapability[],
      unavailable: [] as readonly OptionalWebCapability[],
      restoreRequested: [] as readonly OptionalWebCapability[],
    }
    const emptyProjectAudience = {
      requested: [] as readonly OptionalProjectTool[],
      effective: [] as readonly OptionalProjectTool[],
      masked: [] as readonly OptionalProjectTool[],
      unavailable: [] as readonly OptionalProjectTool[],
      restoreRequested: [] as readonly OptionalProjectTool[],
    }
    const resolveFor = (audience: CapabilityAudience) => {
      if (!manifest || !leadSeat || manifest.sourceKind !== 'employee') return emptyAudience
      const res = resolveEffectiveSeatCapabilities({
        manifestVersion: manifest.manifestVersion,
        sourceKind: manifest.sourceKind,
        seat: leadSeat,
        role: 'private',
        audience,
        availableOptionalTools,
        disabledCapabilities: this.listDisabledCapabilities(manifest.target.id),
        revisionApprovedAtSeq: activeRev.approvedAtSeq ?? null,
        groupWebGrantsSupported: webReadiness.groupWebGrantsSupported,
      })
      return {
        requested: res.requestedWebCapabilities,
        effective: res.effectiveWebCapabilities,
        masked: res.maskedWebCapabilities,
        unavailable: res.unavailableWebCapabilities,
        restoreRequested: res.restoreRequestedCapabilities,
      }
    }
    const resolveProjectFor = (audience: CapabilityAudience) => {
      if (!manifest || !leadSeat || (manifest.sourceKind !== 'employee' && manifest.sourceKind !== 'standing_team')) {
        return emptyProjectAudience
      }
      const res = resolveEffectiveSeatCapabilities({
        manifestVersion: manifest.manifestVersion,
        sourceKind: manifest.sourceKind,
        seat: leadSeat,
        role: manifest.sourceKind === 'standing_team' ? 'team-lead' : 'private',
        audience,
        ...(projectReadiness !== null && projectReadiness !== undefined ? { projectReadiness } : {}),
        disabledProjectCapabilities: this.listDisabledProjectCapabilities(manifest.target.id, activeRev.projectCode),
        revisionApprovedAtSeq: activeRev.approvedAtSeq ?? null,
      })
      return {
        requested: res.requestedProjectCapabilities,
        effective: res.effectiveProjectCapabilities,
        masked: res.maskedProjectCapabilities,
        unavailable: res.unavailableProjectCapabilities,
        restoreRequested: res.restoreRequestedProjectCapabilities,
      }
    }
    const sourceKind: 'employee' | 'standing_team' | 'workflow' | null = includeWorkflowDetails
      ? (manifest?.sourceKind ?? null)
      : (manifest?.sourceKind === 'employee' || manifest?.sourceKind === 'standing_team' ? manifest.sourceKind : null)
    const workflowTarget = manifest?.dispatchTarget.kind === 'flow'
      ? { workflowId: manifest.dispatchTarget.workflowId, workflowVersion: manifest.dispatchTarget.workflowVersion }
      : null
    return {
      version: 1,
      tenantId: inventory.tenantId,
      authorizationSeq: this.currentAuthorizationSeq(),
      ...(includeProjectDetails ? { membershipAuthSeq: this.currentMembershipAuthSeq() } : {}),
      webReadiness,
      ...(includeProjectDetails ? { projectReadiness: projectReadiness ?? null } : {}),
      activeRevision: {
        revisionId: activeState.activeRevisionId,
        generation: activeState.generation,
        sourceKind,
        ...(includeWorkflowDetails ? { workflowTarget } : {}),
        targetId: manifest?.target.id ?? null,
        targetName: manifest?.target.name ?? null,
        approvedAtSeq: activeRev.approvedAtSeq ?? null,
        audienceScope: activeRev.audienceScope ?? null,
        effectiveCapabilities: {
          private: resolveFor('private'),
          group: resolveFor('group'),
        },
        ...(includeProjectDetails
          ? {
            effectiveProjectCapabilities: {
              private: resolveProjectFor('private'),
              group: resolveProjectFor('group'),
            },
          }
          : {}),
      },
      disabledCapabilities: disabledAll,
      ...(includeProjectDetails ? { disabledProjectCapabilities: disabledProjectAll ?? [] } : {}),
    }
  }

  /**
   * Immediately disable one optional public web capability for a specific employee and audience.
   * Requires an active SSH-verified administrator session, binds to the observed monotonic
   * authorization sequence and idempotent `operationId`, and masks existing tasks and all
   * revisions approved at or before the resulting sequence (including rollback).
   *
   * @param actor - Active SSH-verified administrator.
   * @param input - Employee ID, capability, audience, observed sequence, idempotent operation ID, and optional reason.
   * @returns Durable disablement record, idempotency flag, and resulting monotonic sequence.
   */
  disableEmployeeCapability(actor: AuthenticatedAdmin, input: {
    readonly employeeId: string
    readonly capability: OptionalWebCapability
    readonly audience: CapabilityAudience
    readonly expectedAuthorizationSeq: number
    readonly operationId: string
    readonly reason?: string | undefined
  }): Promise<{
    readonly alreadyApplied: boolean
    readonly idempotentReplay: boolean
    readonly authorizationSeq: number
    readonly record: CapabilityDisableState
  }> {
    return this.mutate(async () => {
      const { entry, session } = await this.assertPrivilegedAdminLocked(actor)
      const tenantId = this.getInventory().tenantId
      if (actor.tenantId !== tenantId) {
        throw new CloudDeploymentError('TENANT_MISMATCH', 403, 'Administrator belongs to a different tenant')
      }
      const existingOp = this.capabilityDisableOps.get(input.operationId)
      if (existingOp !== undefined) {
        if (
          existingOp.tenantId !== tenantId
          || existingOp.employeeId !== input.employeeId
          || existingOp.capability !== input.capability
          || existingOp.audience !== input.audience
        ) {
          throw new CloudDeploymentError(
            'OPERATION_CONFLICT',
            409,
            `Disable operationId '${input.operationId}' was already used with different parameters`,
          )
        }
        const key = `${input.employeeId}:${input.capability}:${input.audience}`
        const existingRecord = this.capabilityDisables.get(key)
        const seq = this.currentAuthorizationSeq()
        return {
          alreadyApplied: true,
          idempotentReplay: true,
          authorizationSeq: seq,
          record: existingRecord
            ? {
              employeeId: existingRecord.employeeId,
              capability: existingRecord.capability,
              audience: existingRecord.audience,
              disabledAtSeq: existingRecord.disabledAtSeq,
              operationId: existingRecord.operationId,
              disabledByMemberId: existingRecord.disabledByMemberId,
              disabledAt: existingRecord.disabledAt,
              reason: existingRecord.reason,
            }
            : {
              employeeId: existingOp.employeeId,
              capability: existingOp.capability,
              audience: existingOp.audience,
              disabledAtSeq: existingOp.disabledAtSeq,
              operationId: existingOp.operationId,
              disabledByMemberId: entry.memberId,
              disabledAt: existingOp.recordedAt,
              reason: null,
            },
        }
      }

      const currentSeq = this.currentAuthorizationSeq()
      if (input.expectedAuthorizationSeq !== currentSeq) {
        throw new CloudDeploymentError(
          'CAS_CONFLICT',
          409,
          `Authorization sequence changed (expected ${input.expectedAuthorizationSeq}, current ${currentSeq}); refresh status before disabling`,
          { currentAuthorizationSeq: currentSeq },
        )
      }

      const nextSeq = await this.bumpAuthorizationSeqLocked(tenantId)
      const nowIso = this.nowIso()
      const key = `${input.employeeId}:${input.capability}:${input.audience}`
      const reason = input.reason?.trim() ? input.reason.trim().slice(0, 512) : null
      const record: CapabilityDisableRecord = {
        key,
        tenantId,
        employeeId: input.employeeId,
        capability: input.capability,
        audience: input.audience,
        disabledAtSeq: nextSeq,
        operationId: input.operationId,
        disabledByMemberId: entry.memberId,
        disabledByDeviceId: session.deviceId,
        disabledBySessionId: session.sessionId,
        reason,
        disabledAt: nowIso,
      }
      await this.capabilityDisables.put(key, record)
      await this.capabilityDisableOps.put(input.operationId, {
        operationId: input.operationId,
        tenantId,
        employeeId: input.employeeId,
        capability: input.capability,
        audience: input.audience,
        disabledAtSeq: nextSeq,
        recordedAt: nowIso,
      })
      await this.appendAudit({
        actorTokenId: actor.tokenId,
        action: 'capability_disable',
        tenantId,
        projectCode: this.currentActiveRevision().projectCode,
        revisionId: this.currentActiveState().activeRevisionId,
        outcome: 'ok',
        detail: `Disabled ${input.capability} (${input.audience}) on employee ${input.employeeId} at seq ${nextSeq} (op ${input.operationId})`,
      })
      return {
        alreadyApplied: false,
        idempotentReplay: false,
        authorizationSeq: nextSeq,
        record: {
          employeeId: record.employeeId,
          capability: record.capability,
          audience: record.audience,
          disabledAtSeq: record.disabledAtSeq,
          operationId: record.operationId,
          disabledByMemberId: record.disabledByMemberId,
          disabledAt: record.disabledAt,
          reason: record.reason,
        },
      }
    })
  }

  /**
   * Explicitly revoke a revision (distinct from routine superseding). Blocks subsequent
   * admission, tool execution, and delivery for tasks pinned to that revision.
   *
   * @param actor - Active SSH-verified administrator.
   * @param revisionId - Revision identifier to revoke.
   * @param reason - Optional non-secret reason.
   * @returns Updated revision record.
   */
  revokeRevision(actor: AuthenticatedAdmin, revisionId: string, reason?: string): Promise<DeploymentRevisionRecord> {
    return this.mutate(async () => {
      await this.assertPrivilegedAdminLocked(actor)
      const rev = this.revisions.get(revisionId)
      if (!rev) throw new CloudDeploymentError('REVISION_NOT_FOUND', 404, `Revision '${revisionId}' does not exist`)
      this.assertTenantAndProject(actor, rev.tenantId, rev.projectCode)
      if (rev.revokedAt !== undefined && rev.revokedAt !== null) return rev
      const nowIso = this.nowIso()
      const updated: DeploymentRevisionRecord = { ...rev, revokedAt: nowIso }
      await this.revisions.put(revisionId, updated)
      for (const ptr of tableValues(this.projectTargets)) {
        if (ptr.tenantId === rev.tenantId && ptr.activeRevisionId === revisionId && ptr.status !== 'withdrawn') {
          await this.projectTargets.put(ptr.key, {
            ...ptr,
            status: 'withdrawn',
            withdrawnAt: nowIso,
            withdrawnByMemberId: actor.memberId ?? actor.tokenId,
            withdrawnReason: reason?.slice(0, 512) ?? 'Active revision revoked',
            updatedAt: nowIso,
          })
        }
      }
      await this.bumpAuthorizationSeqLocked(rev.tenantId)
      await this.appendAudit({
        actorTokenId: actor.tokenId,
        action: 'revision_revoke',
        tenantId: rev.tenantId,
        projectCode: rev.projectCode,
        revisionId,
        outcome: 'ok',
        detail: `Explicitly revoked revision ${revisionId}${reason ? `: ${reason.slice(0, 120)}` : ''}`,
      })
      this.emitLiveRevocation({
        kind: 'revision_revoked',
        projectCode: rev.projectCode,
        revisionId,
      })
      return updated
    })
  }

  /**
   * Evaluate live participant, member, device, route, revision, and `audienceScope` authorization
   * for private and group published deliveries even when static `TaskAuthority` is absent.
   * An ingress binding alone never authorizes an employee.
   *
   * @param input - Pinned revision, audience scope, inbound Feishu identity, audience kind, and optional static authority grant flag.
   * @returns Allow with optional matched participant grant, or structured denial code and reason.
   */
  evaluateLivePublishedParticipantAuthorization(input: {
    readonly revisionId: string
    readonly projectCode: string
    readonly audienceScope: PublicationAudienceScope
    readonly audience: CapabilityAudience
    readonly publishedAllowlist: readonly CloudAudiencePerson[]
    readonly boundGroupChatId: string | null
    readonly boundRouteId?: string | null | undefined
    readonly identity: {
      readonly provider: string
      readonly appId: string
      readonly tenantId: string
      readonly chatId: string
      readonly chatType?: 'p2p' | 'group' | undefined
      readonly senderId: string
      readonly senderFamily?: VerifiedPerson['family'] | undefined
      readonly senderIds?: {
        readonly open_id?: string | undefined
        readonly user_id?: string | undefined
        readonly union_id?: string | undefined
      } | undefined
    }
    /** True when static `TaskAuthority` exists for this project and grants this sender. */
    readonly hasStaticTaskAuthorityGrant?: boolean | undefined
  }): {
    readonly allowed: true
    readonly participantGrant?: FeishuParticipantGrantRecord | undefined
  } | {
    readonly allowed: false
    readonly kind: 'revoked' | 'grant-mismatch'
    readonly reason: string
  } {
    const rev = this.revisions.get(input.revisionId)
    if (!rev) {
      return { allowed: false, kind: 'revoked', reason: `Pinned revision '${input.revisionId}' is no longer present` }
    }
    if (
      (rev.revokedAt !== undefined && rev.revokedAt !== null)
      || (rev.status === 'failed' && rev.lastError?.startsWith('Revoked before binary rollback') === true)
    ) {
      return { allowed: false, kind: 'revoked', reason: `Revision '${input.revisionId}' was explicitly revoked` }
    }
    const targetId = rev.manifest?.target.id
    if (targetId !== undefined && this.isTargetWithdrawn(input.projectCode, targetId, input.revisionId)) {
      return {
        allowed: false,
        kind: 'revoked',
        reason: `Published target '${targetId}' in project '${input.projectCode}' has been withdrawn`,
      }
    }

    if (input.audience === 'group') {
      if (input.boundGroupChatId === null || input.boundGroupChatId !== input.identity.chatId) {
        return {
          allowed: false,
          kind: 'grant-mismatch',
          reason: `Group '${input.identity.chatId}' is not bound to published revision '${input.revisionId}'`,
        }
      }
      if (input.boundRouteId !== undefined && input.boundRouteId !== null) {
        const liveRoute = this.feishuRoutes.get(input.boundRouteId)
        if (liveRoute !== undefined && (!liveRoute.enabled || liveRoute.disabledAt !== null)) {
          return { allowed: false, kind: 'revoked', reason: `Bound group route '${input.boundRouteId}' is disabled` }
        }
      }
    }

    if (this.hasRevokedParticipantGrant(input.projectCode, input.identity)) {
      return { allowed: false, kind: 'revoked', reason: 'Participant Feishu access grant was revoked' }
    }

    const activeGrant = this.findActiveParticipantGrant(input.projectCode, input.identity)
    const matchedMember = this.findOrgMemberByFeishuIdentity(input.identity, activeGrant?.memberId ?? null)
    if (matchedMember !== undefined) {
      if (matchedMember.status !== 'active' || matchedMember.removedAt !== null) {
        return { allowed: false, kind: 'revoked', reason: `Organization member '${matchedMember.memberId}' was removed` }
      }
      const memberDevices = tableValues(this.orgDevices).filter(d => d.memberId === matchedMember.memberId)
      if (memberDevices.length > 0 && !memberDevices.some(d => d.status === 'active' && d.revokedAt === null)) {
        return { allowed: false, kind: 'revoked', reason: `All enrolled devices for member '${matchedMember.memberId}' were revoked` }
      }
    }

    const inAllowlist = input.publishedAllowlist.some(candidate => matchesParticipantIdentity(input.identity, candidate))
    const hasActiveOrgProjectMembership = matchedMember !== undefined
      && matchedMember.status === 'active'
      && matchedMember.authorizedProjects.includes(input.projectCode)
    const hasActiveOrgMembership = matchedMember !== undefined && matchedMember.status === 'active'
    const hasStaticGrant = input.hasStaticTaskAuthorityGrant === true

    if (input.audienceScope === 'narrow') {
      if (input.publishedAllowlist.length === 0) {
        return {
          allowed: false,
          kind: 'grant-mismatch',
          reason: `Revision '${input.revisionId}' uses narrow audience scope with an empty allowlist; failing closed`,
        }
      }
      if (!inAllowlist) {
        return {
          allowed: false,
          kind: 'grant-mismatch',
          reason: `Sender is not in published revision '${input.revisionId}' narrow allowlist`,
        }
      }
      const isV6Manifest = (rev.manifest?.manifestVersion ?? 1) >= CLOUD_RELEASE_MANIFEST_V6
      const projectUsesParticipantGrants = tableValues(this.feishuParticipants).some(
        row => row.projectCode === input.projectCode,
      )
      if (isV6Manifest || matchedMember !== undefined || projectUsesParticipantGrants) {
        const allowStaticBypass = !isV6Manifest && hasStaticGrant
        if (activeGrant === undefined && !hasActiveOrgProjectMembership && !allowStaticBypass) {
          return {
            allowed: false,
            kind: 'grant-mismatch',
            reason: `Sender lacks an active project participant grant or active project membership for '${input.projectCode}'`,
          }
        }
      }
      return { allowed: true, ...(activeGrant !== undefined ? { participantGrant: activeGrant } : {}) }
    }

    if (input.audienceScope === 'project_members') {
      const isV6Manifest = (rev.manifest?.manifestVersion ?? 1) >= CLOUD_RELEASE_MANIFEST_V6
      const allowStaticBypass = !isV6Manifest && hasStaticGrant
      if (activeGrant !== undefined || hasActiveOrgProjectMembership || allowStaticBypass) {
        return { allowed: true, ...(activeGrant !== undefined ? { participantGrant: activeGrant } : {}) }
      }
      return {
        allowed: false,
        kind: 'grant-mismatch',
        reason: `Sender is not an authorized project member for '${input.projectCode}'`,
      }
    }

    // organization_wide
    const hasAnyActiveTenantGrant = activeGrant !== undefined
      || tableValues(this.feishuParticipants).some(
        row => row.status === 'active' && row.revokedAt === null && matchesParticipantIdentity(input.identity, row.person),
      )
    if (hasAnyActiveTenantGrant || hasActiveOrgMembership || hasStaticGrant || inAllowlist) {
      return { allowed: true, ...(activeGrant !== undefined ? { participantGrant: activeGrant } : {}) }
    }
    return {
      allowed: false,
      kind: 'grant-mismatch',
      reason: 'Sender is not an active organization participant',
    }
  }

  private findOrgMemberByFeishuIdentity(
    identity: {
      readonly provider: string
      readonly appId: string
      readonly tenantId: string
      readonly senderId: string
      readonly senderFamily?: VerifiedPerson['family'] | undefined
      readonly senderIds?: {
        readonly open_id?: string | undefined
        readonly user_id?: string | undefined
        readonly union_id?: string | undefined
      } | undefined
    },
    linkedMemberId: string | null,
  ): OrgMemberRecord | undefined {
    if (linkedMemberId !== null) {
      const byId = this.orgMembers.get(linkedMemberId)
      if (byId !== undefined) return byId
    }
    if (identity.provider !== 'feishu') return undefined
    for (const member of tableValues(this.orgMembers)) {
      if (member.feishuPerson !== undefined && member.feishuPerson !== null
        && matchesParticipantIdentity(identity, member.feishuPerson)) {
        return member
      }
    }
    return undefined
  }

  private async appendWebDispatchAuditLocked(
    entry: Omit<WebDispatchAuditRecord, 'seq' | 'at'>,
  ): Promise<WebDispatchAuditRecord> {
    let maxSeq = 0
    for (const item of tableValues(this.webDispatchAudit)) {
      if (item.seq > maxSeq) maxSeq = item.seq
    }
    const seq = maxSeq + 1
    const record: WebDispatchAuditRecord = {
      seq,
      at: this.nowIso(),
      ...entry,
    }
    await this.webDispatchAudit.put(String(seq).padStart(12, '0'), record)
    return record
  }

  private async evaluateWebCapabilityLocked(input: {
    readonly revisionId: string
    readonly projectCode: string
    readonly employeeId: string
    readonly audience: CapabilityAudience
    readonly capability: OptionalWebCapability
    readonly audienceScope: PublicationAudienceScope
    readonly boundGroupChatId: string | null
    readonly boundRouteId?: string | null | undefined
    readonly identity: {
      readonly provider: string
      readonly appId: string
      readonly tenantId: string
      readonly chatId: string
      readonly chatType?: 'p2p' | 'group' | undefined
      readonly senderId: string
      readonly senderFamily?: VerifiedPerson['family'] | undefined
      readonly senderIds?: {
        readonly open_id?: string | undefined
        readonly user_id?: string | undefined
        readonly union_id?: string | undefined
      } | undefined
    }
    readonly hasStaticTaskAuthorityGrant?: boolean | undefined
  }): Promise<
    | { readonly allowed: true }
    | { readonly allowed: false; readonly code: string; readonly reason: string }
  > {
    const rev = this.revisions.get(input.revisionId)
    if (!rev || rev.manifest === null) {
      return { allowed: false, code: 'REVISION_NOT_FOUND', reason: `Revision '${input.revisionId}' is missing` }
    }
    const participantCheck = this.evaluateLivePublishedParticipantAuthorization({
      revisionId: input.revisionId,
      projectCode: input.projectCode,
      audienceScope: input.audienceScope,
      audience: input.audience,
      publishedAllowlist: [...rev.manifest.desiredAudience.readers, ...rev.manifest.desiredAudience.approvers],
      boundGroupChatId: input.boundGroupChatId,
      boundRouteId: input.boundRouteId,
      identity: input.identity,
      hasStaticTaskAuthorityGrant: input.hasStaticTaskAuthorityGrant,
    })
    if (!participantCheck.allowed) {
      return { allowed: false, code: participantCheck.kind === 'revoked' ? 'GRANT_REVOKED' : 'AUDIENCE_DENIED', reason: participantCheck.reason }
    }
    const leadSeat = rev.manifest.seats.find(s => s.role === 'lead') ?? rev.manifest.seats[0]
    if (!leadSeat) {
      return { allowed: false, code: 'CAPABILITY_DISABLED', reason: 'Published revision has no lead seat' }
    }
    const webReadiness = await this.resolveWebReadiness()
    const availableOptionalTools = webReadiness !== undefined
      ? availableOptionalWebToolsFromReadiness(webReadiness)
      : undefined
    const resolved = resolveEffectiveSeatCapabilities({
      manifestVersion: rev.manifest.manifestVersion,
      sourceKind: rev.manifest.sourceKind,
      seat: leadSeat,
      role: rev.manifest.sourceKind === 'standing_team' ? 'team-lead' : 'private',
      audience: input.audience,
      ...(availableOptionalTools !== undefined ? { availableOptionalTools } : {}),
      disabledCapabilities: this.listDisabledCapabilities(input.employeeId),
      revisionApprovedAtSeq: rev.approvedAtSeq ?? null,
      ...(webReadiness !== undefined ? { groupWebGrantsSupported: webReadiness.groupWebGrantsSupported } : {}),
    })
    if (!resolved.effectiveWebCapabilities.includes(input.capability)) {
      const masked = resolved.maskedWebCapabilities.includes(input.capability)
      return {
        allowed: false,
        code: masked ? 'CAPABILITY_DISABLED' : 'CAPABILITY_NOT_GRANTED',
        reason: masked
          ? `Capability '${input.capability}' (${input.audience}) is disabled for employee '${input.employeeId}'`
          : `Capability '${input.capability}' (${input.audience}) is not effectively granted on revision '${input.revisionId}'`,
      }
    }
    return { allowed: true }
  }

  /**
   * Reserve one public web provider dispatch inside the same durable serialized authorization
   * order as live capability disablement and publication approvals.
   *
   * @param input - Delivery, revision, employee, actor, audience, capability, and live identity facts.
   * @returns Reservation with durable sequence and redacted audit seq, or structured denial.
   */
  reserveWebDispatch(input: {
    readonly deliveryKey: string
    readonly taskId: string
    readonly revisionId: string
    readonly generation: number
    readonly projectCode: string
    readonly employeeId: string
    readonly actor: string
    readonly audience: CapabilityAudience
    readonly capability: OptionalWebCapability
    readonly audienceScope: PublicationAudienceScope
    readonly destination: string | null
    readonly boundGroupChatId: string | null
    readonly boundRouteId?: string | null | undefined
    readonly identity: {
      readonly provider: string
      readonly appId: string
      readonly tenantId: string
      readonly chatId: string
      readonly chatType?: 'p2p' | 'group' | undefined
      readonly senderId: string
      readonly senderFamily?: VerifiedPerson['family'] | undefined
      readonly senderIds?: {
        readonly open_id?: string | undefined
        readonly user_id?: string | undefined
        readonly union_id?: string | undefined
      } | undefined
    }
    readonly hasStaticTaskAuthorityGrant?: boolean | undefined
  }): Promise<
    | { readonly allowed: true; readonly authorizationSeq: number; readonly auditSeq: number }
    | { readonly allowed: false; readonly code: string; readonly reason: string; readonly authorizationSeq: number }
  > {
    return this.mutate(async () => {
      const tenantId = this.getInventory().tenantId
      const check = await this.evaluateWebCapabilityLocked(input)
      if (!check.allowed) {
        const seq = this.currentAuthorizationSeq()
        await this.appendWebDispatchAuditLocked({
          tenantId,
          employeeId: input.employeeId,
          revisionId: input.revisionId,
          generation: input.generation,
          taskId: input.taskId,
          deliveryKey: input.deliveryKey,
          actor: input.actor,
          audience: input.audience,
          capability: input.capability,
          authorizationSeq: seq,
          outcome: 'denied',
          reasonCode: check.code,
          destination: input.destination,
          settlementStatus: null,
          providerMessageId: null,
        })
        return { allowed: false, code: check.code, reason: check.reason, authorizationSeq: seq }
      }
      const currentSeq = this.currentAuthorizationSeq()
      const audit = await this.appendWebDispatchAuditLocked({
        tenantId,
        employeeId: input.employeeId,
        revisionId: input.revisionId,
        generation: input.generation,
        taskId: input.taskId,
        deliveryKey: input.deliveryKey,
        actor: input.actor,
        audience: input.audience,
        capability: input.capability,
        authorizationSeq: currentSeq,
        outcome: 'reserved',
        reasonCode: null,
        destination: input.destination,
        settlementStatus: 'pending',
        providerMessageId: null,
      })
      return { allowed: true, authorizationSeq: currentSeq, auditSeq: audit.seq }
    })
  }

  /**
   * Recheck authorization immediately before sending or retrying a previously reserved web call.
   *
   * @param input - Same authorization tuple plus the reservation's `auditSeq`.
   * @returns Allow if still authorized, otherwise records redacted denial and returns deny.
   */
  recheckWebDispatch(input: {
    readonly deliveryKey: string
    readonly taskId: string
    readonly revisionId: string
    readonly generation: number
    readonly projectCode: string
    readonly employeeId: string
    readonly actor: string
    readonly audience: CapabilityAudience
    readonly capability: OptionalWebCapability
    readonly audienceScope: PublicationAudienceScope
    readonly destination: string | null
    readonly boundGroupChatId: string | null
    readonly boundRouteId?: string | null | undefined
    readonly identity: {
      readonly provider: string
      readonly appId: string
      readonly tenantId: string
      readonly chatId: string
      readonly chatType?: 'p2p' | 'group' | undefined
      readonly senderId: string
      readonly senderFamily?: VerifiedPerson['family'] | undefined
      readonly senderIds?: {
        readonly open_id?: string | undefined
        readonly user_id?: string | undefined
        readonly union_id?: string | undefined
      } | undefined
    }
    readonly hasStaticTaskAuthorityGrant?: boolean | undefined
  }): Promise<{ readonly allowed: true } | { readonly allowed: false; readonly code: string; readonly reason: string }> {
    return this.mutate(async () => {
      const check = await this.evaluateWebCapabilityLocked(input)
      if (!check.allowed) {
        await this.appendWebDispatchAuditLocked({
          tenantId: this.getInventory().tenantId,
          employeeId: input.employeeId,
          revisionId: input.revisionId,
          generation: input.generation,
          taskId: input.taskId,
          deliveryKey: input.deliveryKey,
          actor: input.actor,
          audience: input.audience,
          capability: input.capability,
          authorizationSeq: this.currentAuthorizationSeq(),
          outcome: 'denied',
          reasonCode: check.code,
          destination: input.destination,
          settlementStatus: null,
          providerMessageId: null,
        })
      }
      return check
    })
  }

  /**
   * Recheck authorization after an in-flight provider call settles. If revoked while in flight,
   * marks the pinned delivery and redacted audit record suppressed so results cannot be reused or delivered.
   *
   * @param input - Same authorization tuple plus the reserved `auditSeq`.
   * @returns Whether the provider result may be returned to the model and reused.
   */
  completeWebDispatch(input: {
    readonly auditSeq: number
    readonly deliveryKey: string
    readonly taskId: string
    readonly revisionId: string
    readonly generation: number
    readonly projectCode: string
    readonly employeeId: string
    readonly actor: string
    readonly audience: CapabilityAudience
    readonly capability: OptionalWebCapability
    readonly audienceScope: PublicationAudienceScope
    readonly destination: string | null
    readonly boundGroupChatId: string | null
    readonly boundRouteId?: string | null | undefined
    readonly identity: {
      readonly provider: string
      readonly appId: string
      readonly tenantId: string
      readonly chatId: string
      readonly chatType?: 'p2p' | 'group' | undefined
      readonly senderId: string
      readonly senderFamily?: VerifiedPerson['family'] | undefined
      readonly senderIds?: {
        readonly open_id?: string | undefined
        readonly user_id?: string | undefined
        readonly union_id?: string | undefined
      } | undefined
    }
    readonly hasStaticTaskAuthorityGrant?: boolean | undefined
  }): Promise<
    | { readonly allowed: true }
    | { readonly allowed: false; readonly suppressed: true; readonly code: string; readonly reason: string }
  > {
    return this.mutate(async () => {
      const auditKey = String(input.auditSeq).padStart(12, '0')
      const existingAudit = this.webDispatchAudit.get(auditKey)
      const check = await this.evaluateWebCapabilityLocked(input)
      if (!check.allowed) {
        if (existingAudit !== undefined) {
          await this.webDispatchAudit.put(auditKey, {
            ...existingAudit,
            outcome: 'suppressed_after_revocation',
            reasonCode: check.code,
            settlementStatus: 'suppressed',
          })
        } else {
          await this.appendWebDispatchAuditLocked({
            tenantId: this.getInventory().tenantId,
            employeeId: input.employeeId,
            revisionId: input.revisionId,
            generation: input.generation,
            taskId: input.taskId,
            deliveryKey: input.deliveryKey,
            actor: input.actor,
            audience: input.audience,
            capability: input.capability,
            authorizationSeq: this.currentAuthorizationSeq(),
            outcome: 'suppressed_after_revocation',
            reasonCode: check.code,
            destination: input.destination,
            settlementStatus: 'suppressed',
            providerMessageId: null,
          })
        }
        const pin = this.pinnedDeliveries.get(input.deliveryKey)
        if (pin !== undefined) {
          await this.pinnedDeliveries.put(input.deliveryKey, { ...pin, webCapabilityRevoked: true })
        }
        return { allowed: false, suppressed: true, code: check.code, reason: check.reason }
      }
      if (existingAudit !== undefined) {
        await this.webDispatchAudit.put(auditKey, {
          ...existingAudit,
          outcome: 'dispatched',
          settlementStatus: existingAudit.settlementStatus ?? 'pending',
        })
      }
      return { allowed: true }
    })
  }

  /**
   * Record a redacted provider failure or pre-dispatch denial in `web_dispatch_audit`
   * without storing any query, URL, prompt, or response body.
   *
   * @param input - Redacted dispatch correlation fields and closed reason code.
   */
  recordWebDispatchOutcome(input: {
    readonly auditSeq?: number | undefined
    readonly deliveryKey: string
    readonly taskId: string
    readonly revisionId: string
    readonly generation: number
    readonly employeeId: string
    readonly actor: string
    readonly audience: CapabilityAudience
    readonly capability: OptionalWebCapability
    readonly outcome: 'denied' | 'failed'
    readonly reasonCode: string
    readonly destination: string | null
  }): Promise<void> {
    return this.mutate(async () => {
      if (input.auditSeq !== undefined) {
        const key = String(input.auditSeq).padStart(12, '0')
        const existing = this.webDispatchAudit.get(key)
        if (existing !== undefined) {
          await this.webDispatchAudit.put(key, {
            ...existing,
            outcome: input.outcome,
            reasonCode: input.reasonCode.slice(0, 128),
            settlementStatus: null,
          })
          return
        }
      }
      await this.appendWebDispatchAuditLocked({
        tenantId: this.getInventory().tenantId,
        employeeId: input.employeeId,
        revisionId: input.revisionId,
        generation: input.generation,
        taskId: input.taskId,
        deliveryKey: input.deliveryKey,
        actor: input.actor,
        audience: input.audience,
        capability: input.capability,
        authorizationSeq: this.currentAuthorizationSeq(),
        outcome: input.outcome,
        reasonCode: input.reasonCode.slice(0, 128),
        destination: input.destination,
        settlementStatus: null,
        providerMessageId: null,
      })
    })
  }

  /**
   * Durably mark a pinned delivery as web-revoked and flip any unsettled contributed web dispatch
   * audit rows to `suppressed_after_revocation` / `suppressed` without touching already-sent rows.
   *
   * @param deliveryKey - Canonical ingress delivery key.
   * @param reasonCode - Closed denial/suppression reason code.
   */
  suppressPinnedDeliveryAfterWebRevocation(deliveryKey: string, reasonCode: string = 'CAPABILITY_DISABLED'): Promise<void> {
    return this.mutate(async () => {
      const pin = this.pinnedDeliveries.get(deliveryKey)
      if (pin !== undefined && pin.webCapabilityRevoked !== true) {
        await this.pinnedDeliveries.put(deliveryKey, { ...pin, webCapabilityRevoked: true })
      }
      for (const [key, row] of this.webDispatchAudit.entries()) {
        if (row.deliveryKey !== deliveryKey) continue
        if (row.settlementStatus === 'sent' || row.settlementStatus === 'suppressed') continue
        if (row.outcome === 'dispatched' || row.outcome === 'reserved') {
          await this.webDispatchAudit.put(key, {
            ...row,
            outcome: 'suppressed_after_revocation',
            reasonCode: row.reasonCode ?? reasonCode,
            settlementStatus: 'suppressed',
            providerMessageId: null,
          })
        }
      }
    })
  }

  /**
   * Recheck every web capability that durably contributed to `deliveryKey` (via `web_dispatch_audit`
   * across process restarts) inside the sole-writer authorization order immediately before reply
   * presentation or authorized outbound send. If any contributed capability was disabled or revoked
   * after provider completion, marks the pinned delivery revoked and suppresses its audit rows.
   *
   * @param input - Delivery key, pinned revision, employee, and delivery audience.
   * @returns Allow with checked capabilities, or deny with the revoked capabilities and reason.
   */
  recheckContributedWebCapabilitiesForDelivery(input: {
    readonly deliveryKey: string
    readonly revisionId: string
    readonly employeeId: string
    readonly audience: CapabilityAudience
  }): Promise<
    | { readonly allowed: true; readonly checkedCapabilities: readonly OptionalWebCapability[] }
    | { readonly allowed: false; readonly revokedCapabilities: readonly OptionalWebCapability[]; readonly reason: string }
  > {
    return this.mutate(async () => {
      const pin = this.pinnedDeliveries.get(input.deliveryKey)
      const deliveryRows: Array<readonly [string, WebDispatchAuditRecord]> = []
      const contributedRows: Array<readonly [string, WebDispatchAuditRecord]> = []
      let alreadySuppressed = pin?.webCapabilityRevoked === true
      for (const [key, row] of this.webDispatchAudit.entries()) {
        if (row.deliveryKey !== input.deliveryKey) continue
        deliveryRows.push([key, row])
        if (row.outcome === 'suppressed_after_revocation' || row.settlementStatus === 'suppressed') {
          alreadySuppressed = true
        }
        if ((row.outcome === 'dispatched' || row.outcome === 'reserved') && row.settlementStatus !== 'sent') {
          contributedRows.push([key, row])
        }
      }

      if (alreadySuppressed) {
        if (pin !== undefined && pin.webCapabilityRevoked !== true) {
          await this.pinnedDeliveries.put(input.deliveryKey, { ...pin, webCapabilityRevoked: true })
        }
        const revokedSet = new Set<OptionalWebCapability>()
        for (const [key, row] of contributedRows) {
          revokedSet.add(row.capability)
          if (row.settlementStatus !== 'suppressed' || row.outcome !== 'suppressed_after_revocation') {
            await this.webDispatchAudit.put(key, {
              ...row,
              outcome: 'suppressed_after_revocation',
              reasonCode: row.reasonCode ?? 'CAPABILITY_DISABLED',
              settlementStatus: 'suppressed',
              providerMessageId: null,
            })
          }
        }
        for (const [, row] of deliveryRows) {
          if (row.outcome === 'suppressed_after_revocation' || row.settlementStatus === 'suppressed') {
            revokedSet.add(row.capability)
          }
        }
        return {
          allowed: false,
          revokedCapabilities: [...revokedSet],
          reason: 'Web capability was revoked before result delivery',
        }
      }

      if (contributedRows.length === 0) {
        return { allowed: true, checkedCapabilities: [] }
      }

      const rev = this.revisions.get(input.revisionId)
      const leadSeat = rev?.manifest
        ? (rev.manifest.seats.find(s => s.role === 'lead') ?? rev.manifest.seats[0])
        : undefined
      const revRevoked = rev !== undefined && (
        (rev.revokedAt !== undefined && rev.revokedAt !== null)
        || (rev.status === 'failed' && rev.lastError?.startsWith('Revoked before binary rollback') === true)
      )
      if (!rev || rev.manifest === null || !leadSeat || revRevoked) {
        const reasonCode = revRevoked ? 'REVISION_REVOKED' : 'REVISION_NOT_FOUND'
        const revokedSet = new Set<OptionalWebCapability>()
        for (const [key, row] of contributedRows) {
          revokedSet.add(row.capability)
          await this.webDispatchAudit.put(key, {
            ...row,
            outcome: 'suppressed_after_revocation',
            reasonCode,
            settlementStatus: 'suppressed',
            providerMessageId: null,
          })
        }
        if (pin !== undefined && pin.webCapabilityRevoked !== true) {
          await this.pinnedDeliveries.put(input.deliveryKey, { ...pin, webCapabilityRevoked: true })
        }
        return {
          allowed: false,
          revokedCapabilities: [...revokedSet],
          reason: revRevoked
            ? `Revision '${input.revisionId}' was explicitly revoked before result delivery`
            : `Pinned revision '${input.revisionId}' is no longer available`,
        }
      }

      const webReadiness = await this.resolveWebReadiness()
      const availableOptionalTools = webReadiness !== undefined
        ? availableOptionalWebToolsFromReadiness(webReadiness)
        : undefined
      const resolutionCache = new Map<string, ReturnType<typeof resolveEffectiveSeatCapabilities>>()
      const revokedRowReasons = new Map<string, string>()
      const revokedCaps = new Set<OptionalWebCapability>()
      const checkedCaps = new Set<OptionalWebCapability>()

      for (const [key, row] of contributedRows) {
        checkedCaps.add(row.capability)
        const targetEmployeeId = row.employeeId || input.employeeId
        const targetAudience = row.audience
        const cacheKey = `${targetEmployeeId}:${targetAudience}`
        let resolved = resolutionCache.get(cacheKey)
        if (resolved === undefined) {
          resolved = resolveEffectiveSeatCapabilities({
            manifestVersion: rev.manifest.manifestVersion,
            sourceKind: rev.manifest.sourceKind,
            seat: leadSeat,
            role: rev.manifest.sourceKind === 'standing_team' ? 'team-lead' : 'private',
            audience: targetAudience,
            ...(availableOptionalTools !== undefined ? { availableOptionalTools } : {}),
            disabledCapabilities: this.listDisabledCapabilities(targetEmployeeId),
            revisionApprovedAtSeq: rev.approvedAtSeq ?? null,
            ...(webReadiness !== undefined ? { groupWebGrantsSupported: webReadiness.groupWebGrantsSupported } : {}),
          })
          resolutionCache.set(cacheKey, resolved)
        }
        if (!resolved.effectiveWebCapabilities.includes(row.capability)) {
          revokedCaps.add(row.capability)
          const masked = resolved.maskedWebCapabilities.includes(row.capability)
          revokedRowReasons.set(key, masked ? 'CAPABILITY_DISABLED' : 'CAPABILITY_NOT_GRANTED')
        }
      }

      if (revokedCaps.size > 0) {
        for (const [key, row] of contributedRows) {
          const revokedCode = revokedRowReasons.get(key)
          if (revokedCode !== undefined) {
            await this.webDispatchAudit.put(key, {
              ...row,
              outcome: 'suppressed_after_revocation',
              reasonCode: revokedCode,
              settlementStatus: 'suppressed',
              providerMessageId: null,
            })
          } else {
            await this.webDispatchAudit.put(key, {
              ...row,
              reasonCode: row.reasonCode ?? 'DELIVERY_SUPPRESSED_AFTER_REVOCATION',
              settlementStatus: 'suppressed',
              providerMessageId: null,
            })
          }
        }
        if (pin !== undefined && pin.webCapabilityRevoked !== true) {
          await this.pinnedDeliveries.put(input.deliveryKey, { ...pin, webCapabilityRevoked: true })
        }
        return {
          allowed: false,
          revokedCapabilities: [...revokedCaps],
          reason: `Web capability (${[...revokedCaps].join(', ')}) was revoked before result delivery`,
        }
      }

      return { allowed: true, checkedCapabilities: [...checkedCaps] }
    })
  }

  private requireSharedMember(device: AuthenticatedOrgDevice): OrgMemberRecord {
    const member = this.orgMembers.get(device.memberId)
    const stored = this.orgDevices.get(device.deviceId)
    if (!member || member.status !== 'active' || member.tenantId !== this.getInventory().tenantId || member.tenantId !== device.tenantId) {
      throw new CloudDeploymentError('MEMBER_REMOVED', 403, 'Active organization membership required')
    }
    if (!stored || stored.tenantId !== member.tenantId || stored.memberId !== member.memberId || stored.status !== 'active') {
      throw new CloudDeploymentError('DEVICE_REVOKED', 401, 'Active enrolled device required')
    }
    return member
  }

  /**
   * Enforce approved revision audience rules symmetrically for both regular members and administrators
   * via the ONE shared server-side authorization resolver.
   *
   * Prohibits caller-supplied `requesterMemberId` assertions and display-label matching. Private-task
   * ownership is derived exclusively from durable server-owned task records when `taskId` is supplied.
   *
   * @param memberId - Authenticated organization member ID.
   * @param options - Optional revision ID, authenticated device ID, server-verified `taskId`, or forbidden `requesterMemberId`.
   * @returns Structured allow/deny decision with active revision, audience scope, and denial code.
   */
  authorizeRevisionReader(
    memberId: string,
    options?: {
      readonly revisionId?: string | undefined
      readonly deviceId?: string | undefined
      readonly taskId?: string | undefined
      readonly deliveryKey?: string | undefined
      readonly requesterMemberId?: string | undefined
    },
  ): {
    readonly allowed: boolean
    readonly code?: string | undefined
    readonly reason?: string | undefined
    readonly revisionId: string
    readonly audienceScope: PublicationAudienceScope
  } {
    const active = this.currentActiveState()
    const targetRevId = options?.revisionId ?? active.activeRevisionId
    const targetRev = this.revisions.get(targetRevId)
    const fallbackScope: PublicationAudienceScope = targetRev?.audienceScope ?? 'narrow'
    if (!targetRev) {
      return {
        allowed: false,
        code: 'REVISION_NOT_FOUND',
        reason: 'Target revision does not exist',
        revisionId: targetRevId,
        audienceScope: fallbackScope,
      }
    }
    const tenantId = this.getInventory().tenantId
    const resolvedDeviceId = options?.deviceId
      ?? tableValues(this.orgDevices).find(d => d.tenantId === tenantId && d.memberId === memberId && d.status === 'active')?.deviceId
      ?? tableValues(this.orgDevices).find(d => d.tenantId === tenantId && d.memberId === memberId)?.deviceId
      ?? '__no_enrolled_device__'

    let serverOwnedTask: DurablePrivateTaskOwnership | null | undefined
    if (options?.taskId !== undefined) {
      const fromHook = this.resolveDurableTaskOwnershipHook?.(options.taskId)
      if (fromHook !== undefined) {
        serverOwnedTask = fromHook
      } else {
        const pin = this.findPinnedDeliveryByTaskId(options.taskId)
        serverOwnedTask = pin !== undefined
          ? {
            taskId: pin.taskId ?? options.taskId,
            deliveryKey: pin.deliveryKey,
            tenantId: pin.tenantId,
            projectCode: pin.projectCode,
            revisionId: pin.revisionId,
            ownerMemberId: pin.ownerMemberId ?? null,
            ownerPersonKey: pin.ownerPersonKey ?? null,
            pinnedAuthorizationSeq: pin.pinnedAuthorizationSeq,
            pinnedMembershipAuthSeq: pin.pinnedMembershipAuthSeq,
            capabilityRevoked: pin.webCapabilityRevoked === true || pin.projectCapabilityRevoked === true,
          }
          : null
      }
    }

    const decision = this.getAuthorizationResolver().authorizeAccess({
      point: 'cached_view',
      caller: {
        kind: 'device',
        tenantId,
        memberId,
        deviceId: resolvedDeviceId,
      },
      projectCode: targetRev.projectCode,
      revisionId: targetRev.revisionId,
      ...(options?.deliveryKey !== undefined ? { deliveryKey: options.deliveryKey } : {}),
      ...(options?.requesterMemberId !== undefined
        ? { callerSuppliedRequesterMemberId: options.requesterMemberId }
        : {}),
      ...(serverOwnedTask !== undefined ? { serverOwnedTask } : {}),
      ...(options?.taskId !== undefined ? { requirePrivateOwner: true } : {}),
    })
    if (!decision.allowed) {
      return {
        allowed: false,
        code: decision.code,
        reason: decision.reason,
        revisionId: targetRev.revisionId,
        audienceScope: decision.audienceScope,
      }
    }
    return {
      allowed: true,
      revisionId: targetRev.revisionId,
      audienceScope: decision.audienceScope,
    }
  }

  /**
   * Process all due pending, retrying, and uncertain notifications across persisted
   * `publication_requests` records using the authenticated ingress IPC coordinator.
   * Rechecks recipient eligibility before dispatch, reconciles uncertain sends without blind
   * replay, and persists updated delivery outcomes back into each owning request record.
   *
   * @param coordinatorOverride - Optional override coordinator (defaults to attached ingress coordinator).
   * @returns Summary counts of notifications processed in this pass.
   */
  processPendingNotifications(coordinatorOverride?: IngressRouteCoordinator): Promise<{
    readonly processed: number
    readonly sent: number
    readonly uncertain: number
    readonly unbound: number
    readonly ineligible: number
    readonly retrying: number
    readonly failed: number
  }> {
    return this.mutate(async () => {
      const coordinator = coordinatorOverride ?? this.ingressCoordinator
      const counts = { processed: 0, sent: 0, uncertain: 0, unbound: 0, ineligible: 0, retrying: 0, failed: 0 }
      const nowMs = this.now()
      const nowIso = new Date(nowMs).toISOString()

      let register: TenantAdminRegister | undefined
      if (this.adminRegisterPath !== undefined) {
        try {
          register = await this.loadAdminRegisterLocked()
        } catch {
          register = undefined
        }
      }

      for (const record of tableValues(this.publicationRequests)) {
        let changed = false
        const updatedNotifications: RequestNotificationRecord[] = []
        for (const notification of record.notifications) {
          const isActionable = notification.status === 'pending'
            || notification.status === 'retrying'
            || notification.status === 'uncertain'
          if (!isActionable) {
            updatedNotifications.push(notification)
            continue
          }
          if (notification.nextAttemptAt !== null && Date.parse(notification.nextAttemptAt) > nowMs) {
            updatedNotifications.push(notification)
            continue
          }
          counts.processed += 1
          changed = true

          // Recheck recipient eligibility before any external dispatch!
          const eligible = this.checkNotificationRecipientEligibleLocked(notification, register)
          if (!eligible.ok) {
            counts.ineligible += 1
            updatedNotifications.push({
              ...notification,
              status: 'ineligible',
              nextAttemptAt: null,
              lastAttemptAt: nowIso,
              lastError: eligible.reason,
            })
            continue
          }

          // Reconcile ambiguous sends first — NEVER blindly replay an uncertain external send.
          if (notification.status === 'uncertain') {
            if (coordinator?.reconcileNotification) {
              try {
                const reconciled = await coordinator.reconcileNotification({
                  tenantId: record.tenantId,
                  eventId: notification.notificationId,
                  providerIdempotencyKey: notification.providerIdempotencyKey,
                })
                if (reconciled.status === 'sent') {
                  counts.sent += 1
                  updatedNotifications.push({
                    ...notification,
                    status: 'sent',
                    nextAttemptAt: null,
                    lastAttemptAt: nowIso,
                    lastError: null,
                    providerMessageId: reconciled.providerMessageId ?? notification.providerMessageId,
                    resolvedChatId: reconciled.resolvedChatId ?? notification.resolvedChatId,
                    sentAt: nowIso,
                  })
                  continue
                }
              } catch {
                // Keep uncertain visible for manual reconciliation.
              }
            }
            counts.uncertain += 1
            updatedNotifications.push({
              ...notification,
              status: 'uncertain',
              nextAttemptAt: null,
              lastAttemptAt: nowIso,
            })
            continue
          }

          if (!coordinator?.deliverNotification) {
            counts.unbound += 1
            updatedNotifications.push({
              ...notification,
              status: 'unbound',
              nextAttemptAt: null,
              lastAttemptAt: nowIso,
              lastError: 'Feishu ingress delivery is not configured; review in Desktop inbox',
            })
            continue
          }

          const nextAttempts = notification.attempts + 1
          try {
            const result = await coordinator.deliverNotification({
              eventId: notification.notificationId,
              tenantId: record.tenantId,
              requestId: record.requestId,
              recipientMemberId: notification.recipientMemberId,
              recipientFeishuPerson: eligible.feishuPerson,
              providerIdempotencyKey: notification.providerIdempotencyKey,
              eventKind: notification.eventKind,
              text: formatNotificationDmText(notification.eventKind, notification.summary),
            })
            if (result.status === 'sent') {
              counts.sent += 1
              updatedNotifications.push({
                ...notification,
                status: 'sent',
                attempts: nextAttempts,
                nextAttemptAt: null,
                lastAttemptAt: nowIso,
                lastError: null,
                providerMessageId: result.providerMessageId ?? null,
                resolvedChatId: result.resolvedChatId ?? null,
                sentAt: nowIso,
              })
            } else if (result.status === 'unbound') {
              counts.unbound += 1
              updatedNotifications.push({
                ...notification,
                status: 'unbound',
                attempts: nextAttempts,
                nextAttemptAt: null,
                lastAttemptAt: nowIso,
                lastError: result.error ?? 'Recipient has no verified Feishu private DM binding',
              })
            } else if (result.status === 'ineligible') {
              counts.ineligible += 1
              updatedNotifications.push({
                ...notification,
                status: 'ineligible',
                attempts: nextAttempts,
                nextAttemptAt: null,
                lastAttemptAt: nowIso,
                lastError: result.error ?? 'Recipient is no longer eligible on ingress',
              })
            } else if (result.status === 'uncertain') {
              counts.uncertain += 1
              updatedNotifications.push({
                ...notification,
                status: 'uncertain',
                attempts: nextAttempts,
                nextAttemptAt: null,
                lastAttemptAt: nowIso,
                lastError: result.error ?? 'Delivery outcome uncertain; requires reconciliation',
              })
            } else {
              const retryDelay = this.notificationRetryDelaysMs[nextAttempts - 1]
              if (result.retryable !== false && retryDelay !== undefined) {
                counts.retrying += 1
                updatedNotifications.push({
                  ...notification,
                  status: 'retrying',
                  attempts: nextAttempts,
                  nextAttemptAt: new Date(nowMs + retryDelay).toISOString(),
                  lastAttemptAt: nowIso,
                  lastError: result.error ?? 'Transient Feishu delivery failure',
                })
              } else {
                counts.failed += 1
                updatedNotifications.push({
                  ...notification,
                  status: 'failed',
                  attempts: nextAttempts,
                  nextAttemptAt: null,
                  lastAttemptAt: nowIso,
                  lastError: result.error ?? 'Feishu delivery failed after bounded retries',
                })
              }
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            // IPC after_send errors are ambiguous and MUST NOT blindly replay.
            const isUncertain = typeof error === 'object' && error !== null && 'phase' in error && error.phase === 'after_send'
            if (isUncertain) {
              counts.uncertain += 1
              updatedNotifications.push({
                ...notification,
                status: 'uncertain',
                attempts: nextAttempts,
                nextAttemptAt: null,
                lastAttemptAt: nowIso,
                lastError: message.slice(0, 512),
              })
            } else {
              const retryDelay = this.notificationRetryDelaysMs[nextAttempts - 1]
              if (retryDelay !== undefined) {
                counts.retrying += 1
                updatedNotifications.push({
                  ...notification,
                  status: 'retrying',
                  attempts: nextAttempts,
                  nextAttemptAt: new Date(nowMs + retryDelay).toISOString(),
                  lastAttemptAt: nowIso,
                  lastError: message.slice(0, 512),
                })
              } else {
                counts.failed += 1
                updatedNotifications.push({
                  ...notification,
                  status: 'failed',
                  attempts: nextAttempts,
                  nextAttemptAt: null,
                  lastAttemptAt: nowIso,
                  lastError: message.slice(0, 512),
                })
              }
            }
          }
        }
        if (changed) {
          await this.publicationRequests.put(record.requestId, {
            ...record,
            notifications: updatedNotifications,
            updatedAt: nowIso,
          })
        }
      }
      return counts
    })
  }

  /**
   * Offer the identified administrator a test private DM during setup through the exact same
   * tenant-to-ingress IPC path used for live approval alerts.
   *
   * @param actor - Active SSH-verified administrator.
   * @param coordinatorOverride - Optional override coordinator.
   * @returns Live delivery outcome returned by ingress.
   */
  sendTestAdminDm(
    actor: AuthenticatedAdmin,
    coordinatorOverride?: IngressRouteCoordinator,
  ): Promise<IngressNotificationDeliveryResult> {
    return this.mutate(async () => {
      const { entry, member } = await this.assertPrivilegedAdminLocked(actor)
      const coordinator = coordinatorOverride ?? this.ingressCoordinator
      const testId = `testdm_${randomUUID().replaceAll('-', '').slice(0, 12)}`
      if (!coordinator?.deliverNotification) {
        return {
          eventId: testId,
          status: 'unbound',
          error: 'Feishu ingress delivery is not configured on this server',
        }
      }
      const feishuPerson = entry.feishuPerson ?? member.feishuPerson ?? null
      return coordinator.deliverNotification({
        eventId: testId,
        tenantId: actor.tenantId,
        requestId: testId,
        recipientMemberId: entry.memberId,
        recipientFeishuPerson: feishuPerson,
        providerIdempotencyKey: deterministicUuid(`${actor.tenantId}:${testId}:${entry.memberId}:test_admin_dm`),
        eventKind: 'test_admin_dm',
        text: formatNotificationDmText('test_admin_dm', {
          requestId: testId,
          applicantName: entry.displayName,
          employeeName: 'Octopus Cloud',
          revisionId: this.currentActiveState().activeRevisionId,
          requestedAudienceSummary: 'administrator verification test',
          desktopInboxPath: '云端管理 → 待审批',
        }),
      })
    })
  }

  private checkNotificationRecipientEligibleLocked(
    notification: RequestNotificationRecord,
    register: TenantAdminRegister | undefined,
  ): { readonly ok: true; readonly feishuPerson: VerifiedPerson | null } | { readonly ok: false; readonly reason: string } {
    const member = this.orgMembers.get(notification.recipientMemberId)
    if (member && member.status !== 'active') {
      return { ok: false, reason: `Recipient '${notification.recipientMemberId}' was removed from the organization` }
    }
    if (notification.recipientRole === 'admin') {
      if (!register) {
        return { ok: false, reason: 'Host administrator register unavailable for recipient check' }
      }
      const entry = findActiveAdminInRegister(register, notification.recipientMemberId)
      if (!entry) {
        return { ok: false, reason: `Administrator '${notification.recipientMemberId}' is no longer active in host register` }
      }
      return {
        ok: true,
        feishuPerson: entry.feishuPerson ?? member?.feishuPerson ?? notification.recipientFeishuPerson ?? null,
      }
    }
    if (!member) {
      return { ok: false, reason: `Author '${notification.recipientMemberId}' is not an active member` }
    }
    return {
      ok: true,
      feishuPerson: member.feishuPerson ?? notification.recipientFeishuPerson ?? null,
    }
  }

  private async verifyCandidateFilesUnmodifiedLocked(
    snapshotPath: string,
    expectedDigests: Readonly<Record<string, string>>,
  ): Promise<void> {
    const snapshotReal = await realpath(snapshotPath)
    for (const [relativePath, expectedSha256] of Object.entries(expectedDigests)) {
      const fullPath = join(snapshotReal, relativePath)
      let bytes: Buffer
      try {
        bytes = await readFile(fullPath)
      } catch {
        throw new CloudDeploymentError(
          'CANDIDATE_FILES_ALTERED',
          422,
          `Staged candidate file '${relativePath}' is missing or unreadable`,
        )
      }
      const actual = createHash('sha256').update(bytes).digest('hex')
      if (actual !== expectedSha256) {
        throw new CloudDeploymentError(
          'CANDIDATE_FILES_ALTERED',
          422,
          `Staged candidate file '${relativePath}' digest changed after submission`,
        )
      }
    }
  }

  private async findInvitationByCodeLocked(inviteCode: string): Promise<OrgInvitationRecord | undefined> {
    const targetHash = sha256Hex(inviteCode.trim())
    for (const record of tableValues(this.orgInvitations)) {
      if (constantTimeHexEqual(record.inviteCodeHash, targetHash)) {
        if (record.status === 'pending' && this.now() >= Date.parse(record.expiresAt)) {
          const expired: OrgInvitationRecord = { ...record, status: 'expired' }
          await this.orgInvitations.put(record.inviteId, expired)
          return expired
        }
        return record
      }
    }
    return undefined
  }

  private async revokeDeviceLocked(
    device: OrgDeviceRecord,
    actorMemberId: string,
    reason: string,
  ): Promise<RedactedOrgDevice> {
    const nowIso = this.nowIso()
    const revoked: OrgDeviceRecord = {
      ...device,
      status: 'revoked',
      revokedAt: device.revokedAt ?? nowIso,
      revokedByMemberId: device.revokedByMemberId ?? actorMemberId,
      revokedReason: device.revokedReason ?? reason.slice(0, 256),
    }
    await this.orgDevices.put(device.deviceId, revoked)
    if (device.status !== 'revoked') {
      await this.bumpMembershipAuthSeqLocked(device.tenantId)
    }
    for (const session of tableValues(this.adminSessions)) {
      if (session.deviceId === device.deviceId && session.revokedAt === null) {
        await this.adminSessions.put(session.sessionId, {
          ...session,
          revokedAt: nowIso,
          revokedReason: `device_revoked: ${reason.slice(0, 128)}`,
        })
      }
    }
    await this.appendAudit({
      actorTokenId: actorMemberId,
      action: 'org_device_revoke',
      tenantId: device.tenantId,
      projectCode: null,
      revisionId: null,
      outcome: 'ok',
      detail: `Revoked device ${device.deviceId} for member ${device.memberId}`,
    })
    this.emitLiveRevocation({
      kind: 'device_revoked',
      memberId: device.memberId,
      deviceId: device.deviceId,
    })
    const { tokenHash: _hash, ...redacted } = revoked
    return redacted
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
      const webReadiness = await this.resolveWebReadiness()
      const connectorReadiness = await this.resolveConnectorReadiness()
      const projectReadiness = await this.resolveProjectReadiness()
      const recheck = validateCloudReleaseManifest(target.manifest, {
        checkedBy: 'linux-runtime',
        inventory: this.getInventory(),
        ...(webReadiness !== undefined ? { webReadiness } : {}),
        ...(connectorReadiness !== undefined ? { connectorReadiness } : {}),
        ...(projectReadiness !== undefined ? { projectReadiness } : {}),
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
      actorMemberId: actor.memberId ?? null,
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

    // Recheck live administrator authority immediately before committing any active revision change.
    try {
      await this.assertPrivilegedAdminLocked(actor)
    } catch (error) {
      await this.revisions.put(target.revisionId, {
        ...target,
        status: target.activatedAt === null ? 'staged' : 'superseded',
        lastError: error instanceof Error ? error.message.slice(0, 512) : 'Authority revoked before commit',
      })
      await this.activeState.put('current', { ...active, pendingActivation: null, updatedAt: this.nowIso() })
      throw error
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
          ...(pending.actorMemberId
            ? {
              activatedByMemberId: pending.actorMemberId,
              ...(pending.actionName === 'deployment_rollback'
                ? { rolledBackByMemberId: pending.actorMemberId, rolledBackAt: nowIso }
                : {}),
            }
            : {}),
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

  private assertTenantAndProject(actor: Pick<AuthenticatedAdmin, 'tenantId' | 'authorizedProjects'>, tenantId: string, projectCode: string): void {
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
    try {
      const entries = await readdir(join(this.publishRoot, 'versions'))
      for (const entry of entries) {
        if (/^v[1-9]\d*$/.test(entry)) {
          const n = Number(entry.slice(1))
          if (n > max) max = n
        }
      }
    } catch {
      // Versions directory does not exist yet; start from revision/current state.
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
    for (const record of tableValues(this.participantChallenges)) {
      if ((record.status === 'pending' || record.status === 'captured') && Date.parse(record.expiresAt) <= nowMs) {
        await this.participantChallenges.put(record.challengeId, { ...record, status: 'expired' })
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

  private async mutate<T>(work: () => Promise<T>): Promise<T> {
    let drained: CloudLiveRevocationEvent[] = []
    const run = async (): Promise<T> => {
      this.inMutation = true
      try {
        return await work()
      } finally {
        this.inMutation = false
        if (this.pendingRevocationEvents.length > 0) {
          drained = this.pendingRevocationEvents.splice(0, this.pendingRevocationEvents.length)
        }
      }
    }
    const next = this.chain.then(run, run)
    this.chain = next.then(() => undefined, () => undefined)
    try {
      const result = await next
      if (drained.length > 0) {
        await this.dispatchLiveRevocations(drained)
      }
      return result
    } catch (error) {
      if (drained.length > 0) {
        await this.dispatchLiveRevocations(drained)
      }
      throw error
    }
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
    ...(revision.audienceScope !== undefined ? { audienceScope: revision.audienceScope } : {}),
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

function buildFallbackWebReadiness(inventory: LinuxCapabilityInventory): CloudWebReadinessSnapshot {
  const searchRegistered = inventory.installedTools.includes('web_search')
  const fetchRegistered = inventory.installedTools.includes('web_fetch')
  return {
    search: {
      capability: 'search',
      toolRegistered: searchRegistered,
      ready: false,
      providerId: null,
      configuredProviderId: null,
      registered: false,
      configured: false,
      credentialRequired: true,
      credentialPresent: false,
      credentialRef: null,
      code: 'WEB_PROVIDER_UNAVAILABLE',
      reason: 'Web search runtime readiness probe is not configured',
      lastProbe: null,
    },
    fetch: {
      capability: 'fetch',
      toolRegistered: fetchRegistered,
      ready: false,
      providerId: null,
      configuredProviderId: null,
      registered: false,
      configured: false,
      credentialRequired: false,
      credentialPresent: false,
      credentialRef: null,
      code: 'WEB_PROVIDER_UNAVAILABLE',
      reason: 'Web fetch runtime readiness probe is not configured',
      lastProbe: null,
    },
    groupWebGrantsSupported: true,
  }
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

function generateParticipantChallengeCode(): string {
  const groups: string[] = []
  for (let group = 0; group < 4; group++) {
    let part = ''
    for (let i = 0; i < 6; i++) {
      part += GROUP_CHALLENGE_ALPHABET.charAt(randomInt(0, GROUP_CHALLENGE_ALPHABET.length))
    }
    groups.push(part)
  }
  return `OCTOPUS-DM-${groups.join('-')}`
}

function matchesParticipantIdentity(
  identity: {
    readonly provider: string
    readonly appId: string
    readonly tenantId: string
    readonly senderId: string
    readonly senderFamily?: VerifiedPerson['family'] | undefined
    readonly senderIds?: {
      readonly open_id?: string | undefined
      readonly user_id?: string | undefined
      readonly union_id?: string | undefined
    } | undefined
  },
  person: VerifiedPerson,
): boolean {
  if (identity.provider !== person.provider || identity.appId !== person.appId || identity.tenantId !== person.tenantId) {
    return false
  }
  if (identity.senderIds !== undefined) {
    const byFamily = identity.senderIds[person.family]
    if (byFamily !== undefined && byFamily === person.value) return true
  }
  const family = identity.senderFamily ?? 'open_id'
  return family === person.family && identity.senderId === person.value
}

function generateShortVerificationCode(): string {
  const pick = (count: number) => {
    let out = ''
    for (let i = 0; i < count; i++) {
      out += GROUP_CHALLENGE_ALPHABET.charAt(randomInt(0, GROUP_CHALLENGE_ALPHABET.length))
    }
    return out
  }
  return `${pick(4)}-${pick(4)}`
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

/**
 * Extract an exact single-use guided Feishu participant private-DM verification code from text.
 *
 * @param text - Normalized inbound Feishu 1:1 DM message text.
 * @returns Exact challenge code string, or undefined when none is present.
 */
export function extractParticipantChallengeCode(text: string): string | undefined {
  const trimmed = text.trim()
  if (PARTICIPANT_CHALLENGE_PATTERN.test(trimmed)) return trimmed
  const match = /OCTOPUS-DM(?:-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}){4}/.exec(trimmed)
  return match?.[0]
}

function redactParticipantChallenge(record: ParticipantVerificationChallengeRecord): RedactedParticipantChallenge {
  return {
    challengeId: record.challengeId,
    tenantId: record.tenantId,
    appId: record.appId,
    projectCode: record.projectCode,
    label: record.label,
    memberId: record.memberId,
    status: record.status,
    expiresAt: record.expiresAt,
    capturedChatId: record.capturedChatId,
    capturedPerson: record.capturedPerson,
    capturedAt: record.capturedAt,
    confirmedAt: record.confirmedAt,
    createdAt: record.createdAt,
  }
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

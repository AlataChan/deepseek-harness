/**
 * Schemas and pure cryptographic/diff helpers for organization membership,
 * device proof-of-possession enrollment, SSH administrator verification,
 * short-lived revocable HTTPS admin sessions, immutable publication requests,
 * and single-record durable notification state.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/cloud-org-schema
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto'
import { z } from 'zod'
import {
  CLOUD_RELEASE_MANIFEST_V5,
  CLOUD_RELEASE_MANIFEST_V6,
  availableOptionalProjectToolsFromReadiness,
  availableOptionalWebToolsFromReadiness,
  capabilityAudienceSchema,
  cloudDesiredAudienceSchema,
  optionalProjectToolSchema,
  optionalWebCapabilitySchema,
  resolveEffectiveSeatCapabilities,
  type CapabilityAudience,
  type CapabilityDisableState,
  type CloudDesiredAudience,
  type CloudPhaseDReadinessSnapshot,
  type CloudProjectWorkspaceReadinessSnapshot,
  type CloudReleaseManifest,
  type CloudWebReadinessSnapshot,
  type ConnectorCapabilityDisableState,
  type OptionalProjectTool,
  type OptionalWebCapability,
  type ProjectCapabilityDisableState,
} from './cloud-release.ts'
import { identifierFamilies } from './person-identity.ts'

const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/)

/** Minimum allowed administrator HTTPS session lifetime in milliseconds (1 minute). */
export const MIN_ADMIN_SESSION_TTL_MS = 60_000

/** Default administrator HTTPS session lifetime in milliseconds (15 minutes). */
export const DEFAULT_ADMIN_SESSION_TTL_MS = 15 * 60_000

/** Maximum allowed administrator HTTPS session lifetime in milliseconds (60 minutes). */
export const MAX_ADMIN_SESSION_TTL_MS = 60 * 60_000

/** Default single-use SSH challenge lifetime in milliseconds (3 minutes). */
export const DEFAULT_SSH_CHALLENGE_TTL_MS = 3 * 60_000

/** Default invitation lifetime in milliseconds (24 hours). */
export const DEFAULT_INVITE_TTL_MS = 24 * 60 * 60_000

/** Default bounded notification retry delays in milliseconds. */
export const DEFAULT_NOTIFICATION_RETRY_DELAYS_MS = [2_000, 10_000, 30_000] as const

const orgFeishuPersonSchema = z.object({
  provider: z.literal('feishu'),
  appId: z.string().trim().min(1).max(256),
  tenantId: z.string().trim().min(1).max(256),
  family: z.enum(identifierFamilies),
  value: z.string().trim().min(1).max(256),
}).strict()

/** Durable schema migration record stored when `im_cloud_deployment` upgrades monotonically from v1 to v2. */
export const schemaMigrationRecordSchema = z.object({
  fromVersion: z.number().int().positive(),
  toVersion: z.number().int().positive(),
  migratedAt: z.iso.datetime(),
  legacyTokensDisabledAt: z.iso.datetime(),
  legacyTokenIdsDisabled: z.array(z.string().min(1)),
}).strict()

/** Durable migration metadata for `im_cloud_deployment`. */
export type SchemaMigrationRecord = z.infer<typeof schemaMigrationRecordSchema>

/** Durable singleton state tracking tenant organization name, fenced register generation, and migration status. */
export const orgStateRecordSchema = z.object({
  id: z.literal('current'),
  tenantId: z.string().min(1),
  organizationName: z.string().min(1),
  fencedRegisterGeneration: z.number().int().nonnegative(),
  revokedMemberGenerations: z.record(z.string().min(1), z.number().int().nonnegative()).default({}),
  /** Monotonic membership sequence at which each member was last removed (fencing prior invitations, approvals, and project grants). */
  revokedMemberSequences: z.record(z.string().min(1), z.number().int().nonnegative()).default({}),
  /** Prior project codes fenced when a member was removed so re-enrollment in another project never restores removed access. */
  revokedMemberProjectFences: z.record(z.string().min(1), z.array(z.string().min(1))).default({}),
  schemaMigration: schemaMigrationRecordSchema.nullable(),
  updatedAt: z.iso.datetime(),
}).strict()

/** Singleton organization state record persisted in `im_cloud_deployment`. */
export type OrgStateRecord = z.infer<typeof orgStateRecordSchema>

/** Durable organization member record. Effective admin authority always also requires an active host register entry. */
export const orgMemberRecordSchema = z.object({
  memberId: z.string().trim().min(1).max(128),
  tenantId: z.string().trim().min(1).max(128),
  organizationName: z.string().trim().min(1).max(128),
  displayName: z.string().trim().min(1).max(128),
  role: z.enum(['member', 'admin']),
  authorizedProjects: z.array(z.string().trim().min(1).max(128)),
  status: z.enum(['active', 'removed']),
  feishuPerson: orgFeishuPersonSchema.nullable().optional(),
  membershipUpdatedAtSeq: z.number().int().nonnegative().optional(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  removedAt: z.iso.datetime().nullable(),
  removedByMemberId: z.string().min(1).nullable(),
  removedReason: z.string().max(256).nullable(),
}).strict().refine(
  record => record.status === 'removed' || record.authorizedProjects.length >= 1,
  'Active organization member must hold at least one authorized project',
)

/** Durable organization member record. */
export type OrgMemberRecord = z.infer<typeof orgMemberRecordSchema>

/** Durable enrolled desktop device record bound to one organization member and Ed25519 device key. */
export const orgDeviceRecordSchema = z.object({
  deviceId: z.uuid(),
  tenantId: z.string().trim().min(1).max(128),
  memberId: z.string().trim().min(1).max(128),
  label: z.string().trim().min(1).max(128),
  publicKeyPem: z.string().min(1),
  publicKeyFingerprint: sha256HexSchema,
  tokenHash: sha256HexSchema,
  status: z.enum(['active', 'revoked']),
  bootstrapGrantGeneration: z.number().int().positive().optional(),
  enrolledVia: z.enum(['server_admin_bootstrap', 'first_admin_ssh', 'invite_admin_confirmed', 'invite_feishu_confirmed']),
  createdAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable(),
  revokedByMemberId: z.string().min(1).nullable(),
  revokedReason: z.string().max(256).nullable(),
}).strict()

/** Durable enrolled device record (token hash only, never plaintext bearer token). */
export type OrgDeviceRecord = z.infer<typeof orgDeviceRecordSchema>

/** Redacted public view of an enrolled device (omits tokenHash). */
export const redactedOrgDeviceSchema = orgDeviceRecordSchema.omit({ tokenHash: true })

/** Redacted public view of an enrolled device. */
export type RedactedOrgDevice = z.infer<typeof redactedOrgDeviceSchema>

/** Durable organization member invitation record (invite code hash only). */
export const orgInvitationRecordSchema = z.object({
  inviteId: z.uuid(),
  tenantId: z.string().trim().min(1).max(128),
  organizationName: z.string().trim().min(1).max(128),
  inviteCodeHash: sha256HexSchema,
  intendedMemberId: z.string().trim().min(1).max(128),
  intendedDisplayName: z.string().trim().min(1).max(128),
  authorizedProjects: z.array(z.string().trim().min(1).max(128)).min(1),
  intendedFeishuPerson: orgFeishuPersonSchema.nullable().optional(),
  status: z.enum(['pending', 'consumed', 'revoked', 'expired']),
  expiresAt: z.iso.datetime(),
  createdByMemberId: z.string().trim().min(1).max(128),
  createdAt: z.iso.datetime(),
  consumedAt: z.iso.datetime().nullable(),
  consumedByDeviceId: z.uuid().nullable(),
  revokedAt: z.iso.datetime().nullable(),
}).strict()

/** Durable organization invitation record. */
export type OrgInvitationRecord = z.infer<typeof orgInvitationRecordSchema>

/** Redacted public view of an invitation (omits inviteCodeHash). */
export const redactedOrgInvitationSchema = orgInvitationRecordSchema.omit({ inviteCodeHash: true })

/** Redacted invitation record returned over HTTPS APIs. */
export type RedactedOrgInvitation = z.infer<typeof redactedOrgInvitationSchema>

/** Pending device enrollment awaiting SSH verification (first admin) or out-of-band/Feishu confirmation (member). */
export const pendingDeviceEnrollmentRecordSchema = z.object({
  enrollmentId: z.uuid(),
  kind: z.enum(['first_admin', 'member_invite']),
  tenantId: z.string().trim().min(1).max(128),
  organizationName: z.string().trim().min(1).max(128),
  inviteId: z.uuid().nullable(),
  memberId: z.string().trim().min(1).max(128),
  displayName: z.string().trim().min(1).max(128),
  authorizedProjects: z.array(z.string().trim().min(1).max(128)).min(1),
  deviceId: z.uuid(),
  deviceLabel: z.string().trim().min(1).max(128),
  publicKeyPem: z.string().min(1),
  publicKeyFingerprint: sha256HexSchema,
  verificationCode: z.string().trim().min(6).max(32),
  proofChallenge: z.string().min(16).max(256),
  confirmationMode: z.enum(['ssh_first_admin', 'admin_manual_code', 'feishu_private_pairing']),
  status: z.enum(['awaiting_confirmation', 'confirmed', 'completed', 'rejected', 'expired']),
  confirmedAt: z.iso.datetime().nullable(),
  confirmedByMemberId: z.string().min(1).nullable(),
  expiresAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
}).strict()

/** Pending device enrollment record. */
export type PendingDeviceEnrollmentRecord = z.infer<typeof pendingDeviceEnrollmentRecordSchema>

/** Single-use short-lived SSH administrator verification challenge record (nonce stored hashed). */
export const adminSshChallengeRecordSchema = z.object({
  challengeId: z.uuid(),
  nonceHash: sha256HexSchema,
  proofChallenge: z.string().min(16).max(256),
  purpose: z.enum(['first_device_enroll', 'admin_session']),
  tenantId: z.string().trim().min(1).max(128),
  memberId: z.string().trim().min(1).max(128),
  deviceId: z.uuid(),
  devicePublicKeyFingerprint: sha256HexSchema,
  enrollmentId: z.uuid().nullable(),
  status: z.enum(['pending', 'verified', 'consumed', 'expired', 'rejected']),
  verifiedSshPrincipal: z.string().min(1).nullable(),
  verifiedByServerAdmin: z.literal(true).optional(),
  verifiedGrantGeneration: z.number().int().positive().nullable(),
  verifiedRegisterGeneration: z.number().int().positive().nullable(),
  verifiedAt: z.iso.datetime().nullable(),
  consumedAt: z.iso.datetime().nullable(),
  expiresAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
}).strict()

/** Durable single-use SSH challenge record. */
export type AdminSshChallengeRecord = z.infer<typeof adminSshChallengeRecordSchema>

/** Short-lived, revocable HTTPS administrator session issued after SSH challenge verification. */
export const adminSessionRecordSchema = z.object({
  verifiedByServerAdmin: z.literal(true).optional(),
  sessionId: z.uuid(),
  sessionTokenHash: sha256HexSchema,
  tenantId: z.string().trim().min(1).max(128),
  memberId: z.string().trim().min(1).max(128),
  deviceId: z.uuid(),
  sshPrincipal: z.string().trim().min(1).max(256),
  grantGeneration: z.number().int().positive(),
  registerGeneration: z.number().int().positive(),
  authorizedProjects: z.array(z.string().trim().min(1).max(128)).min(1),
  issuedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable(),
  revokedReason: z.string().max(256).nullable(),
}).strict()

/** Durable short-lived HTTPS admin session record (hash only). */
export type AdminSessionRecord = z.infer<typeof adminSessionRecordSchema>

/** Explicit audience scope tier; narrowest scope is default, organization-wide requires explicit confirmation. */
export const publicationAudienceScopeSchema = z.enum([
  'narrow',
  'project_members',
  'organization_wide',
])

/** Requested audience scope tier for a publication request. */
export type PublicationAudienceScope = z.infer<typeof publicationAudienceScopeSchema>

/** Per-audience effective optional web capability diff shown in Desktop review and approval inbox. */
export const audienceCapabilityDiffSchema = z.object({
  audience: z.enum(['private', 'group']),
  requested: z.array(optionalWebCapabilitySchema),
  available: z.array(optionalWebCapabilitySchema),
  previousEffective: z.array(optionalWebCapabilitySchema),
  effective: z.array(optionalWebCapabilitySchema),
  added: z.array(optionalWebCapabilitySchema),
  removed: z.array(optionalWebCapabilitySchema),
  masked: z.array(optionalWebCapabilitySchema),
  restoreRequested: z.array(optionalWebCapabilitySchema),
}).strict()

/** Per-audience capability diff for one delivery audience (`private` or `group`). */
export type AudienceCapabilityDiff = z.infer<typeof audienceCapabilityDiffSchema>

/** Combined private and group effective capability diffs for a publication request. */
export const publicationCapabilityDiffsSchema = z.object({
  private: audienceCapabilityDiffSchema,
  group: audienceCapabilityDiffSchema,
}).strict()

/** Combined private and group capability diffs. */
export type PublicationCapabilityDiffs = z.infer<typeof publicationCapabilityDiffsSchema>

/** Per-audience Phase D connector capability diff (`<resourceId>:<operation>` tokens). */
export const audienceConnectorCapabilityDiffSchema = z.object({
  audience: capabilityAudienceSchema,
  requested: z.array(z.string().min(1)),
  available: z.array(z.string().min(1)),
  previousEffective: z.array(z.string().min(1)),
  effective: z.array(z.string().min(1)),
  added: z.array(z.string().min(1)),
  removed: z.array(z.string().min(1)),
  masked: z.array(z.string().min(1)),
  restoreRequested: z.array(z.string().min(1)),
}).strict()

/** Per-audience Phase D connector capability diff. */
export type AudienceConnectorCapabilityDiff = z.infer<typeof audienceConnectorCapabilityDiffSchema>

/** Combined private and group Phase D connector capability diffs. */
export const publicationConnectorCapabilityDiffsSchema = z.object({
  private: audienceConnectorCapabilityDiffSchema,
  group: audienceConnectorCapabilityDiffSchema,
}).strict()

/** Combined private and group Phase D connector capability diffs. */
export type PublicationConnectorCapabilityDiffs = z.infer<typeof publicationConnectorCapabilityDiffsSchema>

/** Per-audience P1 manifest v6 project workspace capability diff. */
export const audienceProjectCapabilityDiffSchema = z.object({
  audience: capabilityAudienceSchema,
  requested: z.array(optionalProjectToolSchema),
  available: z.array(optionalProjectToolSchema),
  previousEffective: z.array(optionalProjectToolSchema),
  effective: z.array(optionalProjectToolSchema),
  added: z.array(optionalProjectToolSchema),
  removed: z.array(optionalProjectToolSchema),
  masked: z.array(optionalProjectToolSchema),
  restoreRequested: z.array(optionalProjectToolSchema),
}).strict()

/** Per-audience P1 project capability diff. */
export type AudienceProjectCapabilityDiff = z.infer<typeof audienceProjectCapabilityDiffSchema>

/** Combined private and group P1 manifest v6 project capability diffs. */
export const publicationProjectCapabilityDiffsSchema = z.object({
  private: audienceProjectCapabilityDiffSchema,
  group: audienceProjectCapabilityDiffSchema,
}).strict()

/** Combined private and group P1 project capability diffs. */
export type PublicationProjectCapabilityDiffs = z.infer<typeof publicationProjectCapabilityDiffsSchema>

/** Structured diff shown to the administrator before approving a publication request. */
export const publicationRequestDiffSummarySchema = z.object({
  filesAdded: z.array(z.string().min(1)),
  filesRemoved: z.array(z.string().min(1)),
  filesChanged: z.array(z.string().min(1)),
  toolsAdded: z.array(z.string().min(1)),
  toolsRemoved: z.array(z.string().min(1)),
  audienceChanged: z.boolean(),
  previousAudienceSummary: z.string().min(1),
  requestedAudienceSummary: z.string().min(1),
  capabilityDiffs: publicationCapabilityDiffsSchema.optional(),
  connectorCapabilityDiffs: publicationConnectorCapabilityDiffsSchema.optional(),
  projectCapabilityDiffs: publicationProjectCapabilityDiffsSchema.optional(),
}).strict()

/** Server-computed diff summary comparing a submitted candidate against the online base revision. */
export type PublicationRequestDiffSummary = z.infer<typeof publicationRequestDiffSummarySchema>

/** Notification event categories tracked inside a single publication request record. */
export const requestNotificationEventKindSchema = z.enum([
  'approval_requested',
  'decision_approved',
  'decision_rejected',
  'activation_succeeded',
  'activation_failed',
  'test_admin_dm',
])

/** Notification event category. */
export type RequestNotificationEventKind = z.infer<typeof requestNotificationEventKindSchema>

/** Durable delivery status per request, recipient, and event. */
export const requestNotificationStatusSchema = z.enum([
  'pending',
  'retrying',
  'sent',
  'uncertain',
  'unbound',
  'ineligible',
  'failed',
])

/** Durable notification delivery state. */
export type RequestNotificationStatus = z.infer<typeof requestNotificationStatusSchema>

/** Safe non-secret metadata carried by a private Feishu reminder DM (no files, credentials, or approval authority). */
export const requestNotificationSummarySchema = z.object({
  requestId: z.string().min(1),
  applicantName: z.string().min(1),
  employeeName: z.string().min(1),
  revisionId: z.string().min(1),
  requestedAudienceSummary: z.string().min(1),
  desktopInboxPath: z.string().min(1),
  decisionOutcome: z.enum(['approved', 'rejected']).optional(),
  decisionReason: z.string().max(512).optional(),
  activationOutcome: z.enum(['succeeded', 'failed']).optional(),
  activationError: z.string().max(512).optional(),
}).strict()

/** Safe non-secret summary included in Feishu DM notifications. */
export type RequestNotificationSummary = z.infer<typeof requestNotificationSummarySchema>

/** Durable delivery record embedded inside a publication request record (single-record write). */
export const requestNotificationRecordSchema = z.object({
  notificationId: z.string().min(1),
  eventKind: requestNotificationEventKindSchema,
  recipientMemberId: z.string().min(1),
  recipientDisplayName: z.string().min(1),
  recipientRole: z.enum(['admin', 'author']),
  recipientFeishuPerson: orgFeishuPersonSchema.nullable().optional(),
  providerIdempotencyKey: z.uuid(),
  summary: requestNotificationSummarySchema,
  status: requestNotificationStatusSchema,
  attempts: z.number().int().nonnegative(),
  nextAttemptAt: z.iso.datetime().nullable(),
  lastAttemptAt: z.iso.datetime().nullable(),
  lastError: z.string().max(512).nullable(),
  providerMessageId: z.string().min(1).nullable(),
  resolvedChatId: z.string().min(1).nullable(),
  createdAt: z.iso.datetime(),
  sentAt: z.iso.datetime().nullable(),
}).strict()

/** One per-recipient, per-event notification record embedded inside `PublicationRequestRecord`. */
export type RequestNotificationRecord = z.infer<typeof requestNotificationRecordSchema>

/** Immutable recorded administrator decision bound to exact candidate revision, manifest digest, and audience. */
export const publicationRequestDecisionSchema = z.object({
  outcome: z.enum(['approved', 'rejected']),
  decidedByMemberId: z.string().min(1),
  decidedByDisplayName: z.string().min(1),
  decidedByDeviceId: z.uuid(),
  decidedBySessionId: z.uuid(),
  decidedAt: z.iso.datetime(),
  reason: z.string().max(512).nullable(),
  activationRequestId: z.string().min(1).nullable(),
  boundManifestDigest: sha256HexSchema,
  boundAudienceDigest: sha256HexSchema,
  boundAudienceScope: publicationAudienceScopeSchema,
  approvedAtSeq: z.number().int().positive().nullable().optional(),
  approvedAtMembershipSeq: z.number().int().nonnegative().nullable().optional(),
}).strict()

/** Recorded decision on a publication request. */
export type PublicationRequestDecision = z.infer<typeof publicationRequestDecisionSchema>

/** Recorded activation outcome reported separately from approval decision. */
export const publicationRequestActivationSchema = z.object({
  activationRequestId: z.string().min(1),
  activatedByMemberId: z.string().min(1),
  activatedAt: z.iso.datetime(),
  outcome: z.enum(['succeeded', 'failed']),
  error: z.string().max(512).nullable(),
  activeRevisionId: z.string().min(1).nullable(),
  generation: z.number().int().nonnegative().nullable(),
}).strict()

/** Recorded activation outcome for an approved publication request. */
export type PublicationRequestActivation = z.infer<typeof publicationRequestActivationSchema>

/**
 * Single durable record owning an immutable candidate reference, approval decision,
 * activation outcome, and pending/attempted notifications — persisted in one `storage-domain`
 * `put()` before acknowledging the request ID.
 */
export const publicationRequestRecordSchema = z.object({
  requestId: z.string().min(1),
  submissionRequestId: z.string().min(1),
  tenantId: z.string().min(1),
  organizationName: z.string().min(1),
  projectCode: z.string().min(1),
  sourceKind: z.enum(['employee', 'standing_team', 'workflow']),
  targetId: z.string().min(1),
  targetName: z.string().min(1),
  authorMemberId: z.string().min(1),
  authorDisplayName: z.string().min(1),
  authorDeviceId: z.uuid(),
  candidateRevisionId: z.string().min(1),
  manifestDigest: sha256HexSchema,
  fileDigests: z.record(z.string().min(1), sha256HexSchema),
  audienceScope: publicationAudienceScopeSchema,
  requestedAudience: cloudDesiredAudienceSchema,
  requestedAudienceDigest: sha256HexSchema,
  organizationWideConfirmed: z.boolean(),
  baseActiveRevisionId: z.string().min(1),
  diffSummary: publicationRequestDiffSummarySchema,
  status: z.enum(['pending', 'approved', 'rejected', 'activated', 'activation_failed']),
  decision: publicationRequestDecisionSchema.nullable(),
  activation: publicationRequestActivationSchema.nullable(),
  notifications: z.array(requestNotificationRecordSchema),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
}).strict()

/** Durable publication request record owned by Linux and displayed in the Desktop inbox. */
export type PublicationRequestRecord = z.infer<typeof publicationRequestRecordSchema>

/**
 * Generate a fresh Ed25519 device keypair and its canonical SHA-256 SPKI fingerprint.
 *
 * @returns PEM-encoded public/private keys and 64-char hex public key fingerprint.
 */
export function generateDeviceKeyPair(): {
  readonly publicKeyPem: string
  readonly privateKeyPem: string
  readonly publicKeyFingerprint: string
} {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const publicKeyFingerprint = computePublicKeyFingerprint(publicKeyPem)
  return { publicKeyPem, privateKeyPem, publicKeyFingerprint }
}

/**
 * Validate an Ed25519 or P-256 SPKI public key PEM and compute its deterministic SHA-256 hex fingerprint.
 *
 * @param publicKeyPem - PEM-encoded device SPKI public key.
 * @returns 64-character lowercase SHA-256 hex digest of the DER-encoded SPKI.
 */
export function computePublicKeyFingerprint(publicKeyPem: string): string {
  const key = createPublicKey(publicKeyPem)
  if (key.asymmetricKeyType !== 'ed25519' && !(key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1')) {
    throw new Error('Device public key must be Ed25519 or P-256')
  }
  const der = key.export({ type: 'spki', format: 'der' })
  return createHash('sha256').update(der).digest('hex')
}

/**
 * Sign a server-issued proof-of-possession challenge with a desktop device's Ed25519 private key.
 *
 * @param privateKeyPem - PEM-encoded Ed25519 PKCS#8 private key.
 * @param challenge - Server-issued opaque challenge string.
 * @returns Base64-encoded Ed25519 signature.
 */
export function signDeviceProof(privateKeyPem: string, challenge: string): string {
  const key = createPrivateKey(privateKeyPem)
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error('Device private key must be Ed25519')
  }
  const payload = Buffer.from(`octopus-device-proof-v1:${challenge}`, 'utf8')
  return cryptoSign(null, payload, key).toString('base64')
}

/**
 * Verify a desktop device's Ed25519 or P-256 proof-of-possession signature against its registered public key.
 *
 * @param publicKeyPem - PEM-encoded device SPKI public key.
 * @param challenge - Server-issued opaque challenge string.
 * @param signatureBase64 - Base64-encoded Ed25519 or DER ECDSA signature.
 * @returns True only when the signature cryptographically proves possession of the private key.
 */
export function verifyDeviceKeySignature(
  publicKeyPem: string,
  challenge: string,
  signatureBase64: string,
): boolean {
  try {
    const key = createPublicKey(publicKeyPem)
    const p256 = key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1'
    if (!p256 && key.asymmetricKeyType !== 'ed25519') return false
    const sig = Buffer.from(signatureBase64, 'base64')
    if (!p256 && sig.length !== 64) return false
    const payload = Buffer.from(`octopus-device-proof-v1:${challenge}`, 'utf8')
    return cryptoVerify(p256 ? 'sha256' : null, payload, key, sig)
  } catch {
    return false
  }
}

/**
 * Compute a canonical SHA-256 digest of a requested audience scope and audience policy
 * so approval binds the exact scope, readers, approvers, and group delivery policy.
 *
 * @param scope - Explicit audience tier (`narrow`, `project_members`, `organization_wide`).
 * @param audience - Frozen desired audience policy.
 * @returns 64-character lowercase SHA-256 hex digest.
 */
export function computeAudienceDigest(
  scope: PublicationAudienceScope,
  audience: CloudDesiredAudience,
): string {
  const canonical = {
    scope,
    dmMode: audience.dmMode,
    groupReadable: audience.groupReadable,
    groupDeliveryPolicy: audience.groupDeliveryPolicy,
    desiredGroupLabel: audience.desiredGroupLabel ?? null,
    approvers: [...audience.approvers]
      .map(p => `${p.provider}:${p.appId}:${p.tenantId}:${p.family}:${p.value}`)
      .sort(),
    readers: [...audience.readers]
      .map(p => `${p.provider}:${p.appId}:${p.tenantId}:${p.family}:${p.value}`)
      .sort(),
  }
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')
}

/**
 * Render a human-readable summary of a requested audience scope and delivery policy.
 *
 * @param scope - Audience tier.
 * @param audience - Desired audience specification.
 * @returns Compact non-secret audience summary suitable for inbox review and Feishu reminders.
 */
export function summarizeAudience(
  scope: PublicationAudienceScope,
  audience: CloudDesiredAudience,
): string {
  const scopeLabel = scope === 'organization_wide'
    ? 'organization-wide'
    : scope === 'project_members'
      ? 'project members'
      : 'narrow (explicit readers/requester only)'
  const extras: string[] = [scopeLabel, `dm=${audience.dmMode}`]
  if (audience.groupReadable) extras.push(`group=${audience.groupDeliveryPolicy}`)
  if (audience.readers.length > 0) extras.push(`readers=${audience.readers.length}`)
  if (audience.approvers.length > 0) extras.push(`approvers=${audience.approvers.length}`)
  return extras.join(', ')
}

/** Optional live readiness, approval sequence, and disablement context for computing effective capability diffs. */
export interface PublicationDiffCapabilityContext {
  readonly webReadiness?: CloudWebReadinessSnapshot | undefined
  readonly disabledCapabilities?: readonly CapabilityDisableState[] | undefined
  readonly baseApprovedAtSeq?: number | null | undefined
  /** Projected approval sequence strictly above all current disables for previewing restoration on approval. */
  readonly candidateProjectedApprovalSeq?: number | undefined
  readonly connectorReadiness?: CloudPhaseDReadinessSnapshot | undefined
  readonly disabledConnectorCapabilities?: readonly ConnectorCapabilityDisableState[] | undefined
  readonly baseApprovedAtConnectorSeq?: number | null | undefined
  /** Projected connector approval sequence strictly above all current connector disables for previewing restoration. */
  readonly candidateProjectedConnectorApprovalSeq?: number | undefined
  readonly projectReadiness?: CloudProjectWorkspaceReadinessSnapshot | undefined
  readonly disabledProjectCapabilities?: readonly ProjectCapabilityDisableState[] | undefined
}

function resolveManifestEffectiveToolsForDiff(
  manifest: CloudReleaseManifest | null,
  audience: CapabilityAudience,
  options: {
    readonly availableOptionalTools?: ReadonlySet<OptionalWebCapability> | undefined
    readonly disabledCapabilities?: readonly CapabilityDisableState[] | undefined
    readonly revisionApprovedAtSeq?: number | null | undefined
    readonly groupWebGrantsSupported?: boolean | undefined
    readonly connectorReadiness?: CloudPhaseDReadinessSnapshot | undefined
    readonly disabledConnectorCapabilities?: readonly ConnectorCapabilityDisableState[] | undefined
    readonly revisionApprovedAtConnectorSeq?: number | null | undefined
    readonly projectReadiness?: CloudProjectWorkspaceReadinessSnapshot | undefined
    readonly disabledProjectCapabilities?: readonly ProjectCapabilityDisableState[] | undefined
  },
): {
  readonly allTools: Set<string>
  readonly requested: OptionalWebCapability[]
  readonly effective: OptionalWebCapability[]
  readonly masked: OptionalWebCapability[]
  readonly restoreRequested: OptionalWebCapability[]
  readonly connectorRequested: string[]
  readonly connectorEffective: string[]
  readonly connectorMasked: string[]
  readonly connectorRestoreRequested: string[]
  readonly projectRequested: OptionalProjectTool[]
  readonly projectEffective: OptionalProjectTool[]
  readonly projectMasked: OptionalProjectTool[]
  readonly projectRestoreRequested: OptionalProjectTool[]
} {
  const allTools = new Set<string>()
  const requested = new Set<OptionalWebCapability>()
  const effective = new Set<OptionalWebCapability>()
  const masked = new Set<OptionalWebCapability>()
  const restoreRequested = new Set<OptionalWebCapability>()
  const connectorRequested = new Set<string>()
  const connectorEffective = new Set<string>()
  const connectorMasked = new Set<string>()
  const connectorRestoreRequested = new Set<string>()
  const projectRequested = new Set<OptionalProjectTool>()
  const projectEffective = new Set<OptionalProjectTool>()
  const projectMasked = new Set<OptionalProjectTool>()
  const projectRestoreRequested = new Set<OptionalProjectTool>()
  if (manifest === null) {
    return {
      allTools,
      requested: [],
      effective: [],
      masked: [],
      restoreRequested: [],
      connectorRequested: [],
      connectorEffective: [],
      connectorMasked: [],
      connectorRestoreRequested: [],
      projectRequested: [],
      projectEffective: [],
      projectMasked: [],
      projectRestoreRequested: [],
    }
  }
  const isTeam = manifest.sourceKind === 'standing_team'
  for (const seat of manifest.seats) {
    const role = isTeam
      ? (seat.role === 'lead' ? 'team-lead' : 'team-seat')
      : 'private'
    const resolved = resolveEffectiveSeatCapabilities({
      manifestVersion: manifest.manifestVersion,
      sourceKind: manifest.sourceKind,
      seat,
      role,
      audience,
      ...(options.availableOptionalTools !== undefined ? { availableOptionalTools: options.availableOptionalTools } : {}),
      ...(options.disabledCapabilities !== undefined ? { disabledCapabilities: options.disabledCapabilities } : {}),
      revisionApprovedAtSeq: options.revisionApprovedAtSeq,
      ...(options.groupWebGrantsSupported !== undefined ? { groupWebGrantsSupported: options.groupWebGrantsSupported } : {}),
      ...(options.connectorReadiness !== undefined ? { connectorReadiness: options.connectorReadiness } : {}),
      ...(options.disabledConnectorCapabilities !== undefined
        ? { disabledConnectorCapabilities: options.disabledConnectorCapabilities }
        : {}),
      revisionApprovedAtConnectorSeq: options.revisionApprovedAtConnectorSeq,
      ...(options.projectReadiness !== undefined ? { projectReadiness: options.projectReadiness } : {}),
      ...(options.disabledProjectCapabilities !== undefined
        ? { disabledProjectCapabilities: options.disabledProjectCapabilities }
        : {}),
    })
    for (const tool of resolved.effectiveTools) allTools.add(tool)
    for (const cap of resolved.requestedWebCapabilities) requested.add(cap)
    for (const cap of resolved.effectiveWebCapabilities) effective.add(cap)
    for (const cap of resolved.maskedWebCapabilities) masked.add(cap)
    for (const cap of resolved.restoreRequestedCapabilities) restoreRequested.add(cap)
    for (const cap of resolved.requestedConnectorCapabilities) connectorRequested.add(cap)
    for (const cap of resolved.effectiveConnectorCapabilities) connectorEffective.add(cap)
    for (const cap of resolved.maskedConnectorCapabilities) connectorMasked.add(cap)
    for (const cap of resolved.restoreRequestedConnectorCapabilities) connectorRestoreRequested.add(cap)
    for (const cap of resolved.requestedProjectCapabilities) projectRequested.add(cap)
    for (const cap of resolved.effectiveProjectCapabilities) projectEffective.add(cap)
    for (const cap of resolved.maskedProjectCapabilities) projectMasked.add(cap)
    for (const cap of resolved.restoreRequestedProjectCapabilities) projectRestoreRequested.add(cap)
  }
  return {
    allTools,
    requested: [...requested].sort(),
    effective: [...effective].sort(),
    masked: [...masked].sort(),
    restoreRequested: [...restoreRequested].sort(),
    connectorRequested: [...connectorRequested].sort(),
    connectorEffective: [...connectorEffective].sort(),
    connectorMasked: [...connectorMasked].sort(),
    connectorRestoreRequested: [...connectorRestoreRequested].sort(),
    projectRequested: [...projectRequested].sort(),
    projectEffective: [...projectEffective].sort(),
    projectMasked: [...projectMasked].sort(),
    projectRestoreRequested: [...projectRestoreRequested].sort(),
  }
}

/**
 * Compute per-audience (`private` and `group`) effective manifest v6 project capability diffs
 * using the exact same shared effective grant resolution algorithm.
 *
 * @param baseManifest - Active online manifest (or `null` for seeded `rev-0`).
 * @param candidateManifest - Candidate manifest under review.
 * @param context - Live project readiness, disablement state, and approval sequences.
 * @returns Per-audience project capability diffs for private and group deliveries.
 */
export function computeAudienceProjectCapabilityDiffs(
  baseManifest: CloudReleaseManifest | null,
  candidateManifest: CloudReleaseManifest,
  context: PublicationDiffCapabilityContext = {},
): PublicationProjectCapabilityDiffs {
  const maxDisableSeq = [
    ...(context.disabledCapabilities ?? []),
    ...(context.disabledProjectCapabilities ?? []),
  ].reduce((max, record) => Math.max(max, record.disabledAtSeq), 0)
  const projectedApprovalSeq = context.candidateProjectedApprovalSeq ?? (maxDisableSeq + 1)
  const availableSet = context.projectReadiness !== undefined
    ? availableOptionalProjectToolsFromReadiness(context.projectReadiness)
    : undefined
  const available: OptionalProjectTool[] = availableSet !== undefined ? [...availableSet].sort() : []

  const buildAudience = (audience: CapabilityAudience): AudienceProjectCapabilityDiff => {
    const base = resolveManifestEffectiveToolsForDiff(baseManifest, audience, {
      projectReadiness: context.projectReadiness,
      disabledProjectCapabilities: context.disabledProjectCapabilities,
      revisionApprovedAtSeq: context.baseApprovedAtSeq,
    })
    const next = resolveManifestEffectiveToolsForDiff(candidateManifest, audience, {
      projectReadiness: context.projectReadiness,
      disabledProjectCapabilities: context.disabledProjectCapabilities,
      revisionApprovedAtSeq: projectedApprovalSeq,
    })
    const baseEff = new Set(base.projectEffective)
    const nextEff = new Set(next.projectEffective)
    return {
      audience,
      requested: next.projectRequested,
      available: [...available],
      previousEffective: base.projectEffective,
      effective: next.projectEffective,
      added: next.projectEffective.filter(cap => !baseEff.has(cap)),
      removed: base.projectEffective.filter(cap => !nextEff.has(cap)),
      masked: next.projectMasked,
      restoreRequested: next.projectRestoreRequested,
    }
  }

  return {
    private: buildAudience('private'),
    group: buildAudience('group'),
  }
}

/**
 * Compute per-audience (`private` and `group`) effective Phase D connector capability diffs
 * using the exact same shared effective grant resolution algorithm.
 *
 * @param baseManifest - Active online manifest (or `null` for seeded `rev-0`).
 * @param candidateManifest - Candidate manifest under review.
 * @param context - Live connector readiness, disablement state, and approval sequences.
 * @returns Per-audience connector capability diffs for private and group deliveries.
 */
export function computeAudienceConnectorCapabilityDiffs(
  baseManifest: CloudReleaseManifest | null,
  candidateManifest: CloudReleaseManifest,
  context: PublicationDiffCapabilityContext = {},
): PublicationConnectorCapabilityDiffs {
  const maxConnectorDisableSeq = (context.disabledConnectorCapabilities ?? []).reduce(
    (max, record) => Math.max(max, record.disabledAtSeq),
    0,
  )
  const projectedConnectorApprovalSeq = context.candidateProjectedConnectorApprovalSeq ?? (maxConnectorDisableSeq + 1)
  const availableTokens: string[] = []
  if (context.connectorReadiness !== undefined) {
    for (const res of context.connectorReadiness.resources) {
      if (res.status !== 'active' || res.projectCode !== candidateManifest.projectCode) continue
      if (res.readEnabled && context.connectorReadiness.tools.getRecordRegistered) {
        availableTokens.push(`${res.resourceId}:read_record`)
      }
      if (res.writeEnabled && context.connectorReadiness.tools.prepareUpdateRegistered) {
        availableTokens.push(`${res.resourceId}:update_field`)
      }
    }
  }
  availableTokens.sort()

  const buildAudience = (audience: CapabilityAudience): AudienceConnectorCapabilityDiff => {
    const base = resolveManifestEffectiveToolsForDiff(baseManifest, audience, {
      connectorReadiness: context.connectorReadiness,
      disabledConnectorCapabilities: context.disabledConnectorCapabilities,
      revisionApprovedAtConnectorSeq: context.baseApprovedAtConnectorSeq,
    })
    const next = resolveManifestEffectiveToolsForDiff(candidateManifest, audience, {
      connectorReadiness: context.connectorReadiness,
      disabledConnectorCapabilities: context.disabledConnectorCapabilities,
      revisionApprovedAtConnectorSeq: projectedConnectorApprovalSeq,
    })
    const baseEff = new Set(base.connectorEffective)
    const nextEff = new Set(next.connectorEffective)
    return {
      audience,
      requested: next.connectorRequested,
      available: [...availableTokens],
      previousEffective: base.connectorEffective,
      effective: next.connectorEffective,
      added: next.connectorEffective.filter(cap => !baseEff.has(cap)),
      removed: base.connectorEffective.filter(cap => !nextEff.has(cap)),
      masked: next.connectorMasked,
      restoreRequested: next.connectorRestoreRequested,
    }
  }

  return {
    private: buildAudience('private'),
    group: buildAudience('group'),
  }
}

/**
 * Compute per-audience (`private` and `group`) effective capability diffs using the shared
 * effective grant resolution algorithm.
 *
 * @param baseManifest - Active online manifest (or `null` for seeded `rev-0`).
 * @param candidateManifest - Candidate manifest under review.
 * @param context - Live readiness, disablement state, and approval sequences.
 * @returns Per-audience capability diffs for private and group deliveries.
 */
export function computeAudienceCapabilityDiffs(
  baseManifest: CloudReleaseManifest | null,
  candidateManifest: CloudReleaseManifest,
  context: PublicationDiffCapabilityContext = {},
): PublicationCapabilityDiffs {
  const availableSet = context.webReadiness !== undefined
    ? availableOptionalWebToolsFromReadiness(context.webReadiness)
    : undefined
  const groupSupported = context.webReadiness?.groupWebGrantsSupported ?? true
  const maxDisableSeq = (context.disabledCapabilities ?? []).reduce(
    (max, record) => Math.max(max, record.disabledAtSeq),
    0,
  )
  const projectedApprovalSeq = context.candidateProjectedApprovalSeq ?? (maxDisableSeq + 1)

  const buildAudience = (audience: CapabilityAudience): AudienceCapabilityDiff => {
    const base = resolveManifestEffectiveToolsForDiff(baseManifest, audience, {
      availableOptionalTools: availableSet,
      disabledCapabilities: context.disabledCapabilities,
      revisionApprovedAtSeq: context.baseApprovedAtSeq,
      groupWebGrantsSupported: groupSupported,
    })
    const next = resolveManifestEffectiveToolsForDiff(candidateManifest, audience, {
      availableOptionalTools: availableSet,
      disabledCapabilities: context.disabledCapabilities,
      revisionApprovedAtSeq: projectedApprovalSeq,
      groupWebGrantsSupported: groupSupported,
    })
    const baseEff = new Set(base.effective)
    const nextEff = new Set(next.effective)
    const available: OptionalWebCapability[] = availableSet !== undefined
      ? ([...availableSet].filter(() => audience === 'private' || groupSupported).sort())
      : []
    return {
      audience,
      requested: next.requested,
      available,
      previousEffective: base.effective,
      effective: next.effective,
      added: next.effective.filter(cap => !baseEff.has(cap)),
      removed: base.effective.filter(cap => !nextEff.has(cap)),
      masked: next.masked,
      restoreRequested: next.restoreRequested,
    }
  }

  return {
    private: buildAudience('private'),
    group: buildAudience('group'),
  }
}

/**
 * Compute deterministic file, tool, and audience diffs between an active base manifest
 * and a submitted candidate manifest for administrator approval review.
 *
 * @param baseManifest - Active online manifest (or `null` for seeded `rev-0`).
 * @param candidateManifest - Newly submitted immutable candidate manifest.
 * @param requestedScope - Requested audience scope tier.
 * @param baseScope - Audience scope of the base online revision if known.
 * @param capabilityContext - Optional live readiness and disablement context for effective capability resolution.
 * @returns Structured diff summary for files, tools, audience, and per-audience optional web capabilities.
 */
export function computePublicationDiffSummary(
  baseManifest: CloudReleaseManifest | null,
  candidateManifest: CloudReleaseManifest,
  requestedScope: PublicationAudienceScope,
  baseScope: PublicationAudienceScope = 'narrow',
  capabilityContext?: PublicationDiffCapabilityContext,
): PublicationRequestDiffSummary {
  const baseFiles = new Map((baseManifest?.files ?? []).map(file => [file.relativePath, file.sha256]))
  const nextFiles = new Map(candidateManifest.files.map(file => [file.relativePath, file.sha256]))
  const filesAdded: string[] = []
  const filesRemoved: string[] = []
  const filesChanged: string[] = []
  for (const [path, digest] of nextFiles.entries()) {
    const prev = baseFiles.get(path)
    if (prev === undefined) filesAdded.push(path)
    else if (prev !== digest) filesChanged.push(path)
  }
  for (const path of baseFiles.keys()) {
    if (!nextFiles.has(path)) filesRemoved.push(path)
  }

  const availableSet = capabilityContext?.webReadiness !== undefined
    ? availableOptionalWebToolsFromReadiness(capabilityContext.webReadiness)
    : undefined
  const groupSupported = capabilityContext?.webReadiness?.groupWebGrantsSupported ?? true
  const maxDisableSeq = [
    ...(capabilityContext?.disabledCapabilities ?? []),
    ...(capabilityContext?.disabledProjectCapabilities ?? []),
  ].reduce(
    (max, record) => Math.max(max, record.disabledAtSeq),
    0,
  )
  const projectedApprovalSeq = capabilityContext?.candidateProjectedApprovalSeq ?? (maxDisableSeq + 1)

  const maxConnectorDisableSeq = (capabilityContext?.disabledConnectorCapabilities ?? []).reduce(
    (max, record) => Math.max(max, record.disabledAtSeq),
    0,
  )
  const projectedConnectorApprovalSeq = capabilityContext?.candidateProjectedConnectorApprovalSeq ?? (maxConnectorDisableSeq + 1)

  const basePrivate = resolveManifestEffectiveToolsForDiff(baseManifest, 'private', {
    availableOptionalTools: availableSet,
    disabledCapabilities: capabilityContext?.disabledCapabilities,
    revisionApprovedAtSeq: capabilityContext?.baseApprovedAtSeq,
    groupWebGrantsSupported: groupSupported,
    connectorReadiness: capabilityContext?.connectorReadiness,
    disabledConnectorCapabilities: capabilityContext?.disabledConnectorCapabilities,
    revisionApprovedAtConnectorSeq: capabilityContext?.baseApprovedAtConnectorSeq,
    projectReadiness: capabilityContext?.projectReadiness,
    disabledProjectCapabilities: capabilityContext?.disabledProjectCapabilities,
  })
  const baseGroup = resolveManifestEffectiveToolsForDiff(baseManifest, 'group', {
    availableOptionalTools: availableSet,
    disabledCapabilities: capabilityContext?.disabledCapabilities,
    revisionApprovedAtSeq: capabilityContext?.baseApprovedAtSeq,
    groupWebGrantsSupported: groupSupported,
    connectorReadiness: capabilityContext?.connectorReadiness,
    disabledConnectorCapabilities: capabilityContext?.disabledConnectorCapabilities,
    revisionApprovedAtConnectorSeq: capabilityContext?.baseApprovedAtConnectorSeq,
    projectReadiness: capabilityContext?.projectReadiness,
    disabledProjectCapabilities: capabilityContext?.disabledProjectCapabilities,
  })
  const nextPrivate = resolveManifestEffectiveToolsForDiff(candidateManifest, 'private', {
    availableOptionalTools: availableSet,
    disabledCapabilities: capabilityContext?.disabledCapabilities,
    revisionApprovedAtSeq: projectedApprovalSeq,
    groupWebGrantsSupported: groupSupported,
    connectorReadiness: capabilityContext?.connectorReadiness,
    disabledConnectorCapabilities: capabilityContext?.disabledConnectorCapabilities,
    revisionApprovedAtConnectorSeq: projectedConnectorApprovalSeq,
    projectReadiness: capabilityContext?.projectReadiness,
    disabledProjectCapabilities: capabilityContext?.disabledProjectCapabilities,
  })
  const nextGroup = resolveManifestEffectiveToolsForDiff(candidateManifest, 'group', {
    availableOptionalTools: availableSet,
    disabledCapabilities: capabilityContext?.disabledCapabilities,
    revisionApprovedAtSeq: projectedApprovalSeq,
    groupWebGrantsSupported: groupSupported,
    connectorReadiness: capabilityContext?.connectorReadiness,
    disabledConnectorCapabilities: capabilityContext?.disabledConnectorCapabilities,
    revisionApprovedAtConnectorSeq: projectedConnectorApprovalSeq,
    projectReadiness: capabilityContext?.projectReadiness,
    disabledProjectCapabilities: capabilityContext?.disabledProjectCapabilities,
  })

  const baseTools = new Set<string>([...basePrivate.allTools, ...baseGroup.allTools])
  const nextTools = new Set<string>([...nextPrivate.allTools, ...nextGroup.allTools])
  const toolsAdded = [...nextTools].filter(tool => !baseTools.has(tool)).sort()
  const toolsRemoved = [...baseTools].filter(tool => !nextTools.has(tool)).sort()
  const capabilityDiffs = computeAudienceCapabilityDiffs(baseManifest, candidateManifest, capabilityContext)
  const includeConnectorDiff = candidateManifest.manifestVersion >= CLOUD_RELEASE_MANIFEST_V5
    || (baseManifest !== null && baseManifest.manifestVersion >= CLOUD_RELEASE_MANIFEST_V5)
  const connectorCapabilityDiffs = includeConnectorDiff
    ? computeAudienceConnectorCapabilityDiffs(baseManifest, candidateManifest, capabilityContext)
    : undefined
  const includeProjectDiff = candidateManifest.manifestVersion >= CLOUD_RELEASE_MANIFEST_V6
    || (baseManifest !== null && baseManifest.manifestVersion >= CLOUD_RELEASE_MANIFEST_V6)
  const projectCapabilityDiffs = includeProjectDiff
    ? computeAudienceProjectCapabilityDiffs(baseManifest, candidateManifest, capabilityContext)
    : undefined

  const prevAudience = baseManifest?.desiredAudience ?? {
    dmMode: 'verified_grant_only' as const,
    groupReadable: false,
    groupDeliveryPolicy: 'group_notice_and_dm' as const,
    approvers: [],
    readers: [],
  }
  const previousAudienceSummary = baseManifest
    ? summarizeAudience(baseScope, prevAudience)
    : 'initial baseline (no published audience)'
  const requestedAudienceSummary = summarizeAudience(requestedScope, candidateManifest.desiredAudience)
  const audienceChanged = baseManifest === null
    || computeAudienceDigest(baseScope, prevAudience) !== computeAudienceDigest(requestedScope, candidateManifest.desiredAudience)

  return {
    filesAdded: filesAdded.sort(),
    filesRemoved: filesRemoved.sort(),
    filesChanged: filesChanged.sort(),
    toolsAdded,
    toolsRemoved,
    audienceChanged,
    previousAudienceSummary,
    requestedAudienceSummary,
    capabilityDiffs,
    ...(connectorCapabilityDiffs !== undefined ? { connectorCapabilityDiffs } : {}),
    ...(projectCapabilityDiffs !== undefined ? { projectCapabilityDiffs } : {}),
  }
}

/**
 * Format a safe, non-secret Feishu private reminder DM for an administrator.
 * Never includes source files, credentials, or direct approval links/tokens.
 *
 * @param summary - Non-secret request summary.
 * @returns Plaintext Feishu DM body directing the administrator to Desktop inbox lookup by request ID.
 */
export function formatApprovalAlertDmText(summary: RequestNotificationSummary): string {
  return [
    '[Octopus 云端审批提醒]',
    `申请编号: ${summary.requestId}`,
    `申请人: ${summary.applicantName}`,
    `AI 员工/团队: ${summary.employeeName}`,
    `候选版本: ${summary.revisionId}`,
    `申请使用范围: ${summary.requestedAudienceSummary}`,
    `处理入口: 打开 Octopus Desktop → ${summary.desktopInboxPath}，按申请编号查询并完成 SSH 身份验证后审批。`,
    '（本消息不含资料正文、凭证或审批授权。）',
  ].join('\n')
}

/**
 * Format a safe, non-secret Feishu private status DM for the request author,
 * keeping decision outcomes and activation outcomes clearly separated.
 *
 * @param eventKind - Notification event category.
 * @param summary - Non-secret request summary.
 * @returns Plaintext Feishu DM body.
 */
export function formatNotificationDmText(
  eventKind: RequestNotificationEventKind,
  summary: RequestNotificationSummary,
): string {
  switch (eventKind) {
    case 'approval_requested':
      return formatApprovalAlertDmText(summary)
    case 'decision_approved':
      return [
        '[Octopus 审批结果通知]',
        `申请编号: ${summary.requestId}`,
        `AI 员工/团队: ${summary.employeeName} (${summary.revisionId})`,
        '审批结果: 已批准（激活结果将另行通知）。',
        `查看详情: Octopus Desktop → ${summary.desktopInboxPath}`,
      ].join('\n')
    case 'decision_rejected':
      return [
        '[Octopus 审批结果通知]',
        `申请编号: ${summary.requestId}`,
        `AI 员工/团队: ${summary.employeeName} (${summary.revisionId})`,
        `审批结果: 已驳回${summary.decisionReason ? `，原因：${summary.decisionReason}` : ''}`,
        '当前线上版本保持不变，可在 Desktop 修改后重新提交。',
      ].join('\n')
    case 'activation_succeeded':
      return [
        '[Octopus 云端激活成功]',
        `申请编号: ${summary.requestId}`,
        `AI 员工/团队: ${summary.employeeName}`,
        `已激活版本: ${summary.revisionId}`,
        `生效范围: ${summary.requestedAudienceSummary}`,
      ].join('\n')
    case 'activation_failed':
      return [
        '[Octopus 云端激活失败]',
        `申请编号: ${summary.requestId}`,
        `AI 员工/团队: ${summary.employeeName} (${summary.revisionId})`,
        `失败说明: ${summary.activationError ?? '激活未完成，线上版本保持不变'}`,
      ].join('\n')
    case 'test_admin_dm':
      return [
        '[Octopus 管理员提醒测试]',
        `验证编号: ${summary.requestId}`,
        `接收管理员: ${summary.applicantName}`,
        `桌面审批入口: Octopus Desktop → ${summary.desktopInboxPath}`,
        '此消息用于确认飞书私聊提醒链路已通，不包含审批授权。',
      ].join('\n')
  }
}

/**
 * Derive a deterministic RFC-4122-shaped UUID from a namespace and seed so
 * notification idempotency keys remain stable across restarts and retries.
 *
 * @param seed - Deterministic identity string (e.g. `tenant:requestId:memberId:eventKind`).
 * @returns Valid UUID string suitable for Feishu `uuid` idempotency parameters.
 */
export function deterministicUuid(seed: string): string {
  const bytes = createHash('sha256').update(seed, 'utf8').digest().subarray(0, 16)
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

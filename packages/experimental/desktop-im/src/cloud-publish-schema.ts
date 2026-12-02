/**
 * Browser-safe Zod schemas and wire types for Desktop cloud publishing preflight,
 * Linux resident administration enrollment, staged revisions, and guided Feishu route binding.
 *
 * Contains no Node.js built-ins so both Host and Web Client programs consume it cleanly.
 *
 * @module @deepseek-ai/dsh-experimental-desktop-im/cloud-publish-schema
 */

import { z } from 'zod'

/** Supported Feishu identifier families for verified platform persons. */
export const cloudIdentifierFamilySchema = z.enum(['open_id', 'user_id', 'union_id'])

/** Portable model route reference selected on a seat or advertised by Linux. */
export const cloudModelRouteClientSchema = z.object({
  provider: z.string().trim().min(1).max(128),
  model: z.string().trim().min(1).max(256),
  reasoningEffort: z.string().trim().min(1).max(64).optional(),
}).strict()

/** Portable skill requirement pin. */
export const cloudSkillRequirementClientSchema = z.object({
  id: z.string().trim().min(1).max(128),
  version: z.string().trim().min(1).max(64),
}).strict()

/** Verified Feishu person entry for desired audience, approvers, or group-binding claimant. */
export const cloudFeishuPersonClientSchema = z.object({
  provider: z.literal('feishu'),
  appId: z.string().trim().min(1).max(256),
  tenantId: z.string().trim().min(1).max(256),
  family: cloudIdentifierFamilySchema,
  value: z.string().trim().min(1).max(256),
  label: z.string().trim().min(1).max(128).optional(),
}).strict()

/** Strict https:// URL without credentials, query string, or fragment. */
export const residentAdminEndpointUrlClientSchema = z.url().refine((value) => {
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:'
      && parsed.username === ''
      && parsed.password === ''
      && parsed.search === ''
      && parsed.hash === ''
  } catch {
    return false
  }
}, 'Resident admin endpoint must be a clean https:// URL')

/** Optional 64-char SHA-256 hex certificate fingerprint (colons tolerated). */
export const residentAdminSha256ClientSchema = z.string().min(1)
  .transform(value => value.replaceAll(':', '').trim().toLowerCase())
  .refine(value => /^[0-9a-f]{64}$/.test(value), 'Certificate fingerprint must be a 64-character SHA-256 hex digest')

/** Input to configure the pinned Linux resident admin endpoint. */
export const residentAdminEndpointInputSchema = z.object({
  endpointUrl: residentAdminEndpointUrlClientSchema,
  caCertPem: z.string().min(1).optional(),
  serverCertSha256: residentAdminSha256ClientSchema.optional(),
  timeoutMs: z.number().int().positive().max(60_000).optional(),
}).strict()

/** Input accepted by `DesktopIm.configureResidentAdmin`. */
export type ResidentAdminEndpointInput = z.input<typeof residentAdminEndpointInputSchema>

/** Input to enroll the desktop administrator using a single-use expiring bootstrap secret. */
export const residentAdminEnrollInputSchema = z.object({
  bootstrapSecret: z.string().trim().min(1).max(512),
  label: z.string().trim().min(1).max(128).optional(),
}).strict()

/** Input accepted by `DesktopIm.enrollResidentAdmin`. */
export type ResidentAdminEnrollInput = z.input<typeof residentAdminEnrollInputSchema>

/** Advertised Linux capability inventory received over TLS 1.3. */
export const linuxCapabilitiesClientSchema = z.object({
  protocolVersions: z.array(z.number().int().positive()).min(1),
  manifestVersions: z.array(z.number().int().positive()).min(1),
  runtimeVersion: z.string().min(1),
  tenantId: z.string().min(1),
  platform: z.literal('linux'),
  installedTools: z.array(z.string().min(1)),
  installedSkills: z.array(cloudSkillRequirementClientSchema),
  supportedStandingTeams: z.array(z.enum(['document', 'case', 'comms'])),
  availableModelRoutes: z.array(cloudModelRouteClientSchema),
  provisionedModelCredentialRefs: z.array(z.string().min(1)),
  authorizedProjects: z.array(z.string().min(1)),
  limits: z.object({
    maxFiles: z.number().int().positive(),
    maxFileBytes: z.number().int().positive(),
    maxTotalBytes: z.number().int().positive(),
    maxPromptChars: z.number().int().positive(),
  }).strict(),
}).strict()

/** Browser-safe Linux capability inventory snapshot. */
export type LinuxCapabilitiesSnapshot = z.infer<typeof linuxCapabilitiesClientSchema>

/** Non-secret resident admin enrollment, server capability, and App ID ownership status. */
export const residentAdminStatusSchema = z.object({
  configured: z.boolean(),
  enrolled: z.boolean(),
  endpointUrl: z.string().nullable(),
  tenantId: z.string().nullable(),
  tokenId: z.string().nullable(),
  negotiatedProtocolVersion: z.number().int().positive().nullable(),
  capabilities: linuxCapabilitiesClientSchema.nullable(),
  localFeishuAppId: z.string().nullable(),
  localFeishuEnabled: z.boolean(),
  localFeishuPairingActive: z.boolean(),
  transferredApps: z.record(z.string(), z.object({
    recordedAt: z.string(),
    localStoppedConfirmedAt: z.string().nullable(),
  }).strict()),
}).strict()

/** Non-secret resident admin status returned to the Desktop UI. */
export type ResidentAdminStatus = z.infer<typeof residentAdminStatusSchema>

/** Summary of one seat inside a locally authored publish candidate. */
export const publishCandidateSeatSchema = z.object({
  seatId: z.string().min(1),
  name: z.string().min(1),
  role: z.enum(['lead', 'seat']),
  responsibility: z.string(),
  modelRoute: cloudModelRouteClientSchema.nullable(),
  hasLocalOnlyCapabilities: z.boolean(),
  localOnlyDependencies: z.array(z.string()),
}).strict()

/** One real locally authored employee or standing team discovered from `ctx.assistants`. */
export const publishCandidateSchema = z.object({
  kind: z.enum(['employee', 'standing_team']),
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  revision: z.number().int().positive(),
  rosterTemplate: z.string().nullable(),
  rosterSupported: z.boolean(),
  seatCount: z.number().int().positive(),
  seats: z.array(publishCandidateSeatSchema),
}).strict()

/** Locally authored employee or standing team candidate eligible for preflight. */
export type PublishCandidate = z.infer<typeof publishCandidateSchema>

/** One compatibility or security issue surfaced by desktop preflight or independent Linux validation. */
export const cloudValidationIssueClientSchema = z.object({
  severity: z.enum(['error', 'warning']),
  code: z.string().min(1),
  seatId: z.string().min(1).optional(),
  field: z.string().min(1).optional(),
  dependency: z.string().min(1).optional(),
  message: z.string().min(1),
  remediation: z.string().min(1),
}).strict()

/** One validation issue returned to the Desktop UI. */
export type CloudValidationIssueClient = z.infer<typeof cloudValidationIssueClientSchema>

/** One approved relative file entry returned in preflight/validation reports. */
export const cloudReleaseFileClientSchema = z.object({
  relativePath: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  groupReadable: z.boolean(),
}).strict()

/** Per-seat compatibility summary returned by preflight or Linux validation. */
export const cloudSeatValidationClientSchema = z.object({
  seatId: z.string().min(1),
  name: z.string().min(1),
  role: z.enum(['lead', 'seat']),
  modelRoute: cloudModelRouteClientSchema,
  modelCredentialRef: z.string(),
  compatible: z.boolean(),
  issueCount: z.number().int().nonnegative(),
}).strict()

/** Portable release manifest wire schema accepted on the Desktop Client. */
export const cloudReleaseManifestClientSchema = z.object({
  manifestVersion: z.number().int().positive(),
  protocolVersion: z.number().int().positive(),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  projectTitle: z.string().min(1).optional(),
  guidelinesFile: z.string().min(1),
  sourceKind: z.enum(['employee', 'standing_team']),
  dispatchTarget: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('agent'), assistantId: z.string().min(1) }).strict(),
    z.object({ kind: z.literal('standing_team'), teamId: z.string().min(1), workspaceId: z.string().min(1) }).strict(),
  ]),
  target: z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    description: z.string().optional(),
    sourceRevision: z.number().int().positive(),
    rosterTemplate: z.string().min(1).optional(),
  }).strict(),
  seats: z.array(z.object({
    seatId: z.string().min(1),
    sourceSeatId: z.string().min(1).optional(),
    sourceProfileId: z.string().min(1),
    role: z.enum(['lead', 'seat']),
    name: z.string().min(1),
    responsibility: z.string().min(1),
    prompt: z.string(),
    modelRoute: cloudModelRouteClientSchema,
    modelCredentialRef: z.string(),
    requiredTools: z.array(z.string()),
    requiredSkills: z.array(cloudSkillRequirementClientSchema),
    disallowedTools: z.array(z.string()).optional(),
    allowTerminal: z.boolean().optional(),
    declaredPaths: z.array(z.string()).optional(),
  }).strict()).min(1),
  files: z.array(cloudReleaseFileClientSchema),
  desiredAudience: z.object({
    dmMode: z.enum(['verified_grant_only', 'disabled']),
    groupReadable: z.boolean(),
    groupDeliveryPolicy: z.enum(['dm_only', 'group_notice_and_dm', 'approved_snapshot_to_group']),
    desiredGroupLabel: z.string().min(1).optional(),
    approvers: z.array(cloudFeishuPersonClientSchema),
    readers: z.array(cloudFeishuPersonClientSchema),
  }).strict(),
}).strict()

/** Browser-safe portable release manifest. */
export type CloudReleaseManifestClient = z.infer<typeof cloudReleaseManifestClientSchema>

/** Validation report returned by Desktop preflight or Linux independent validation. */
export const cloudValidationReportClientSchema = z.object({
  ok: z.boolean(),
  checkedBy: z.enum(['desktop-preflight', 'linux-runtime']),
  protocolVersion: z.number().int().positive(),
  manifestDigest: z.string().regex(/^[0-9a-f]{64}$/),
  resolvedDispatchTarget: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('agent'), assistantId: z.string().min(1) }).strict(),
    z.object({ kind: z.literal('standing_team'), teamId: z.string().min(1), workspaceId: z.string().min(1) }).strict(),
  ]).nullable(),
  issues: z.array(cloudValidationIssueClientSchema),
  seatSummaries: z.array(cloudSeatValidationClientSchema),
  includedFiles: z.array(cloudReleaseFileClientSchema),
  totalBytes: z.number().int().nonnegative(),
}).strict()

/** Browser-safe validation report. */
export type CloudValidationReportClient = z.infer<typeof cloudValidationReportClientSchema>

/** Optional per-seat remediation override chosen by the local author. */
export const seatPublishOverrideInputSchema = z.object({
  modelRoute: cloudModelRouteClientSchema.optional(),
  modelCredentialRef: z.string().max(512).optional(),
  stripLocalOnlyCapabilities: z.boolean().optional(),
  requiredTools: z.array(z.string().min(1)).optional(),
  requiredSkills: z.array(cloudSkillRequirementClientSchema).optional(),
}).strict()

/** Input accepted by `DesktopIm.preflightCloudRelease`, `validateCloudReleaseOnServer`, and `stageCloudRelease`. */
export const cloudPreflightInputSchema = z.object({
  sourceKind: z.enum(['employee', 'standing_team']),
  sourceId: z.string().trim().min(1).max(128),
  workspaceDir: z.string().min(1).max(4096),
  selectedRelativePaths: z.array(z.string().min(1).max(512)).max(256),
  groupReadablePaths: z.array(z.string().min(1).max(512)).max(256).optional(),
  guidelinesFile: z.string().min(1).max(512),
  tenantId: z.string().trim().min(1).max(128).optional(),
  projectCode: z.string().trim().min(1).max(128),
  projectTitle: z.string().trim().min(1).max(256).optional(),
  workspaceId: z.string().trim().min(1).max(128).optional(),
  defaultModelRoute: cloudModelRouteClientSchema,
  defaultModelCredentialRef: z.string().max(512),
  extraRequiredSkills: z.array(cloudSkillRequirementClientSchema).max(64).optional(),
  stripLocalOnlyCapabilities: z.boolean().optional(),
  seatOverrides: z.record(z.string().min(1), seatPublishOverrideInputSchema).optional(),
  desiredAudience: z.object({
    dmMode: z.enum(['verified_grant_only', 'disabled']).optional(),
    groupReadable: z.boolean().optional(),
    groupDeliveryPolicy: z.enum(['dm_only', 'group_notice_and_dm', 'approved_snapshot_to_group']).optional(),
    desiredGroupLabel: z.string().trim().min(1).max(128).optional(),
    approvers: z.array(cloudFeishuPersonClientSchema).max(64).optional(),
    readers: z.array(cloudFeishuPersonClientSchema).max(256).optional(),
  }).strict().optional(),
}).strict()

/** Input to derive and preflight a portable release from a locally authored employee or standing team. */
export type CloudPreflightInput = z.input<typeof cloudPreflightInputSchema>

/** Result of desktop preflight derivation. */
export const cloudPreflightResultSchema = z.object({
  manifest: cloudReleaseManifestClientSchema,
  validation: cloudValidationReportClientSchema,
  remediatedItems: z.array(z.object({ seatId: z.string(), removed: z.string() }).strict()),
  inventorySource: z.enum(['live-linux', 'portable-baseline']),
}).strict()

/** Desktop preflight derivation result returned to the UI. */
export type CloudPreflightResult = z.infer<typeof cloudPreflightResultSchema>

/** Input for staging a release revision on the Linux resident service. */
export const cloudStageInputSchema = cloudPreflightInputSchema.extend({
  uploadRequestId: z.string().trim().min(1).max(128).optional(),
}).strict()

/** Input accepted by `DesktopIm.stageCloudRelease`. */
export type CloudStageInput = z.input<typeof cloudStageInputSchema>

/** Redacted deployment revision record returned from Linux. */
export const cloudDeploymentRevisionClientSchema = z.object({
  revisionId: z.string().min(1),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  uploadRequestId: z.string().min(1),
  manifestDigest: z.string().regex(/^[0-9a-f]{64}$/),
  manifest: cloudReleaseManifestClientSchema.nullable(),
  snapshotVersion: z.string().nullable(),
  snapshotPath: z.string().nullable(),
  status: z.enum(['staged', 'preparing_ingress', 'ingress_prepared', 'active', 'superseded', 'failed']),
  generation: z.number().int().nonnegative(),
  ingressEnabled: z.boolean(),
  createdAt: z.string(),
  activatedAt: z.string().nullable(),
  supersededAt: z.string().nullable(),
  createdByTokenId: z.string(),
  lastActivationRequestId: z.string().nullable(),
  lastError: z.string().nullable(),
}).strict()

/** Confirmed Feishu group route record returned to the Desktop UI. */
export const cloudBoundRouteClientSchema = z.object({
  routeId: z.string().min(1),
  tenantId: z.string().min(1),
  feishuTenantId: z.string().min(1).optional(),
  operatorId: z.string().min(1).optional(),
  appId: z.string().min(1),
  projectCode: z.string().min(1),
  revisionId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  chatId: z.string().min(1),
  botOpenId: z.string().min(1),
  recipientPolicy: z.enum(['dm_only', 'group_notice_and_dm', 'approved_snapshot_to_group']),
  groupReadable: z.boolean(),
  approvers: z.array(cloudFeishuPersonClientSchema),
  enabled: z.boolean(),
  confirmedByTokenId: z.string().min(1),
  confirmedAt: z.string(),
  disabledAt: z.string().nullable(),
}).strict()

/** Server-confirmed Feishu App-ID release metadata persisted on Linux. */
export const cloudReleasedFeishuAppClientSchema = z.object({
  releasedAt: z.string(),
  releaseRequestId: z.string().min(1),
  generation: z.number().int().nonnegative(),
}).strict()

/** Live-verified Feishu listener ownership status reported by `inspectResidentService`. */
export const cloudFeishuListenerClientSchema = z.object({
  verification: z.enum(['verified', 'unreachable']),
  configuredAppId: z.string().min(1).nullable(),
  listenerState: z.enum(['active', 'stopped', 'not_configured', 'unknown']),
  ingressEnabled: z.boolean().nullable(),
  releasedApps: z.record(z.string().min(1), cloudReleasedFeishuAppClientSchema),
}).strict()

/** Browser-safe live Feishu listener status snapshot. */
export type CloudFeishuListenerClient = z.infer<typeof cloudFeishuListenerClientSchema>

/** Redacted active deployment state returned from Linux. */
export const cloudActiveStateClientSchema = z.object({
  id: z.literal('current'),
  tenantId: z.string().min(1),
  activeRevisionId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  previousRevisionId: z.string().nullable(),
  previousGeneration: z.number().int().nonnegative().nullable(),
  pendingActivation: z.object({
    activationRequestId: z.string(),
    targetRevisionId: z.string(),
    expectedActiveRevisionId: z.string(),
    previousGeneration: z.number().int().nonnegative().optional(),
    targetGeneration: z.number().int().positive(),
    enableIngress: z.boolean(),
    kind: z.enum(['revision_activation', 'group_binding', 'feishu_app_release']).optional(),
    groupRoute: cloudBoundRouteClientSchema.nullable().optional(),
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
    startedAt: z.string(),
    preparedAt: z.string().nullable(),
    actorTokenId: z.string(),
  }).strict().nullable(),
  releasedFeishuApps: z.record(z.string().min(1), cloudReleasedFeishuAppClientSchema).default({}),
  updatedAt: z.string(),
}).strict()

/** Redacted guided Feishu group binding challenge returned to the Desktop UI. */
export const cloudGroupChallengeClientSchema = z.object({
  challengeId: z.uuid(),
  tenantId: z.string().min(1),
  appId: z.string().min(1),
  projectCode: z.string().min(1),
  targetRevisionId: z.string().min(1),
  authorizedSender: cloudFeishuPersonClientSchema,
  status: z.enum(['pending', 'captured', 'confirmed', 'cancelled', 'expired']),
  expiresAt: z.string(),
  capturedChatId: z.string().nullable(),
  capturedAt: z.string().nullable(),
  confirmedAt: z.string().nullable(),
  createdAt: z.string(),
}).strict()

/** Redacted group binding challenge summary. */
export type CloudGroupChallengeClient = z.infer<typeof cloudGroupChallengeClientSchema>

/** Redacted audit log entry returned by `inspectResidentService`. */
export const cloudAuditEntryClientSchema = z.object({
  seq: z.number().int().positive(),
  at: z.string(),
  actorTokenId: z.string().nullable(),
  action: z.string(),
  tenantId: z.string(),
  projectCode: z.string().nullable(),
  revisionId: z.string().nullable(),
  outcome: z.enum(['ok', 'denied', 'conflict', 'failed']),
  detail: z.string(),
}).strict()

/** Result of staging a revision on Linux. */
export const cloudStageResultSchema = z.object({
  uploadRequestId: z.string().min(1),
  revision: cloudDeploymentRevisionClientSchema,
  validation: cloudValidationReportClientSchema,
  idempotentReplay: z.boolean(),
}).strict()

/** Stage result returned to Desktop UI. */
export type CloudStageResult = z.infer<typeof cloudStageResultSchema>

/** Input for CAS-guarded revision activation. */
export const cloudActivateInputSchema = z.object({
  activationRequestId: z.string().trim().min(1).max(128).optional(),
  revisionId: z.string().trim().min(1).max(128),
  expectedActiveRevisionId: z.string().trim().min(1).max(128),
  enableIngress: z.boolean().optional(),
}).strict()

/** Input accepted by `DesktopIm.activateCloudRelease`. */
export type CloudActivateInput = z.input<typeof cloudActivateInputSchema>

/** Result of CAS-guarded activation or rollback. */
export const cloudActivateResultSchema = z.object({
  revision: cloudDeploymentRevisionClientSchema,
  active: cloudActiveStateClientSchema,
  idempotentReplay: z.boolean(),
}).strict()

/** Activation or rollback result returned to Desktop UI. */
export type CloudActivateResult = z.infer<typeof cloudActivateResultSchema>

/** Input for CAS-guarded rollback to a prior verified revision. */
export const cloudRollbackInputSchema = z.object({
  rollbackRequestId: z.string().trim().min(1).max(128).optional(),
  targetRevisionId: z.string().trim().min(1).max(128),
  expectedActiveRevisionId: z.string().trim().min(1).max(128),
  enableIngress: z.boolean().optional(),
}).strict()

/** Input accepted by `DesktopIm.rollbackCloudRelease`. */
export type CloudRollbackInput = z.input<typeof cloudRollbackInputSchema>

/** Full redacted operational snapshot returned by `DesktopIm.inspectResidentService`. */
export const cloudInspectResultSchema = z.object({
  tenantId: z.string().min(1),
  capabilities: linuxCapabilitiesClientSchema,
  active: cloudActiveStateClientSchema,
  revisions: z.array(cloudDeploymentRevisionClientSchema),
  routes: z.array(cloudBoundRouteClientSchema),
  activeChallenges: z.array(cloudGroupChallengeClientSchema),
  feishuListener: cloudFeishuListenerClientSchema,
  auditLog: z.array(cloudAuditEntryClientSchema),
}).strict()

/** Redacted Linux resident service inspection snapshot. */
export type CloudInspectResult = z.infer<typeof cloudInspectResultSchema>

/** Result returned by `DesktopIm.releaseCloudFeishuOwnership` after server confirms listener stop. */
export const cloudReleaseOwnershipResultSchema = z.object({
  released: z.literal(true),
  appId: z.string().min(1),
  listenerStopped: z.literal(true),
  releasedAt: z.string(),
  status: residentAdminStatusSchema,
  idempotentReplay: z.boolean(),
}).strict()

/** Server-confirmed Feishu App-ID release outcome returned to Desktop UI. */
export type CloudReleaseOwnershipResult = z.infer<typeof cloudReleaseOwnershipResultSchema>

/** Input to begin a single-use guided Feishu group binding challenge. */
export const cloudGroupBindingBeginInputSchema = z.object({
  appId: z.string().trim().min(1).max(256),
  projectCode: z.string().trim().min(1).max(128),
  targetRevisionId: z.string().trim().min(1).max(128),
  authorizedSender: cloudFeishuPersonClientSchema,
  ttlMs: z.number().int().positive().max(900_000).optional(),
}).strict()

/** Input accepted by `DesktopIm.beginResidentGroupBinding`. */
export type CloudGroupBindingBeginInput = z.input<typeof cloudGroupBindingBeginInputSchema>

/** Result of starting a guided Feishu group binding challenge. */
export const cloudGroupBindingBeginResultSchema = z.object({
  challenge: cloudGroupChallengeClientSchema,
  code: z.string().min(1),
}).strict()

/** Result returned when starting a guided Feishu group binding challenge. */
export type CloudGroupBindingBeginResult = z.infer<typeof cloudGroupBindingBeginResultSchema>

/** Input to confirm a captured Feishu group binding challenge. */
export const cloudGroupBindingConfirmInputSchema = z.object({
  challengeId: z.uuid(),
  appId: z.string().trim().min(1).max(256),
  botOpenId: z.string().trim().min(1).max(256),
  recipientPolicy: z.enum(['dm_only', 'group_notice_and_dm', 'approved_snapshot_to_group']),
  groupReadable: z.boolean(),
  approvers: z.array(cloudFeishuPersonClientSchema).max(64),
}).strict()

/** Input accepted by `DesktopIm.confirmResidentGroupBinding`. */
export type CloudGroupBindingConfirmInput = z.input<typeof cloudGroupBindingConfirmInputSchema>

/** Result of confirming a guided Feishu group binding challenge. */
export const cloudGroupBindingConfirmResultSchema = z.object({
  route: cloudBoundRouteClientSchema,
  challenge: cloudGroupChallengeClientSchema,
}).strict()

/** Result returned after confirming a Feishu group route. */
export type CloudGroupBindingConfirmResult = z.infer<typeof cloudGroupBindingConfirmResultSchema>

/** Result returned by `DesktopIm.probeResidentAdmin`. */
export interface CloudProbeResult {
  readonly protocolVersion: number
  readonly capabilities: LinuxCapabilitiesSnapshot
  readonly status: ResidentAdminStatus
}

/** Result returned by `DesktopIm.validateCloudReleaseOnServer`. */
export interface CloudServerValidationResult {
  readonly manifest: CloudReleaseManifestClient
  readonly desktopPreflight: CloudValidationReportClient
  readonly linuxValidation: CloudValidationReportClient
}

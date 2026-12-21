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

/** Closed optional public web capability identifiers in Phase A. */
export const optionalWebCapabilityClientSchema = z.enum(['web_search', 'web_fetch'])

/** Optional public web capability name. */
export type OptionalWebCapabilityClient = z.infer<typeof optionalWebCapabilityClientSchema>

/** Closed audience scope for per-audience web grants and disablement. */
export const capabilityAudienceClientSchema = z.enum(['private', 'group'])

/** Delivery audience targeted by web grants or immediate disablement. */
export type CapabilityAudienceClient = z.infer<typeof capabilityAudienceClientSchema>

/** Independent web search and fetch toggles for one delivery audience. */
export const cloudWebAudienceGrantsClientSchema = z.object({
  search: z.boolean(),
  fetch: z.boolean(),
}).strict()

/** Per-audience web grant toggles. */
export type CloudWebAudienceGrantsClient = z.infer<typeof cloudWebAudienceGrantsClientSchema>

/** Explicit restoration flags for previously disabled capabilities on a freshly submitted revision. */
export const cloudSeatWebRestoreClientSchema = z.object({
  private: cloudWebAudienceGrantsClientSchema.optional(),
  group: cloudWebAudienceGrantsClientSchema.optional(),
}).strict()

/** Explicit manifest v3 per-seat optional web grants with independent private and group switches. */
export const cloudSeatWebGrantsClientSchema = z.object({
  private: cloudWebAudienceGrantsClientSchema,
  group: cloudWebAudienceGrantsClientSchema,
  restore: cloudSeatWebRestoreClientSchema.optional(),
}).strict()

/** Per-seat optional web grant declaration. */
export type CloudSeatWebGrantsClient = z.infer<typeof cloudSeatWebGrantsClientSchema>

/** Non-secret record of the last live authenticated web provider probe. */
export const cloudWebProviderProbeClientSchema = z.object({
  ok: z.boolean(),
  checkedAt: z.string().min(1),
  providerId: z.string().min(1),
  code: z.string().min(1).nullable(),
}).strict()

/** Last recorded live probe status (kept separate from local credential presence). */
export type CloudWebProviderProbeClient = z.infer<typeof cloudWebProviderProbeClientSchema>

/** Non-secret runtime readiness state for one optional web capability. */
export const cloudWebCapabilityReadinessClientSchema = z.object({
  capability: z.enum(['search', 'fetch']),
  toolRegistered: z.boolean(),
  ready: z.boolean(),
  providerId: z.string().min(1).nullable(),
  configuredProviderId: z.string().min(1).nullable(),
  registered: z.boolean(),
  configured: z.boolean(),
  credentialRequired: z.boolean(),
  credentialPresent: z.boolean(),
  credentialRef: z.string().min(1).nullable(),
  code: z.string().min(1).nullable(),
  reason: z.string().nullable(),
  lastProbe: cloudWebProviderProbeClientSchema.nullable(),
}).strict()

/** Non-secret readiness status for search or fetch on the Linux resident. */
export type CloudWebCapabilityReadinessClient = z.infer<typeof cloudWebCapabilityReadinessClientSchema>

/** Combined non-secret search and fetch readiness reported by the Linux resident. */
export const cloudWebReadinessSnapshotClientSchema = z.object({
  search: cloudWebCapabilityReadinessClientSchema,
  fetch: cloudWebCapabilityReadinessClientSchema,
  groupWebGrantsSupported: z.boolean(),
}).strict()

/** Browser-safe snapshot of Linux public web runtime readiness. */
export type CloudWebReadinessSnapshotClient = z.infer<typeof cloudWebReadinessSnapshotClientSchema>

/** Durable immediate capability disablement record for one employee, capability, and audience. */
export const capabilityDisableStateClientSchema = z.object({
  employeeId: z.string().min(1),
  capability: optionalWebCapabilityClientSchema,
  audience: capabilityAudienceClientSchema,
  disabledAtSeq: z.number().int().nonnegative(),
  operationId: z.string().min(1),
  disabledByMemberId: z.string().min(1),
  disabledAt: z.string().min(1),
  reason: z.string().nullable(),
}).strict()

/** Active capability disablement entry returned by Linux. */
export type CapabilityDisableStateClient = z.infer<typeof capabilityDisableStateClientSchema>

const cloudAudienceEffectiveCapabilitiesClientSchema = z.object({
  requested: z.array(optionalWebCapabilityClientSchema),
  effective: z.array(optionalWebCapabilityClientSchema),
  masked: z.array(optionalWebCapabilityClientSchema),
  unavailable: z.array(optionalWebCapabilityClientSchema),
  restoreRequested: z.array(optionalWebCapabilityClientSchema),
}).strict()

/** Exact versioned declarative workflow target selected for a manifest v4 publication. */
export const cloudWorkflowTargetInputSchema = z.object({
  workflowId: z.string().trim().min(1).max(128),
  workflowVersion: z.string().trim().min(1).max(64),
}).strict()

/** Exact versioned declarative workflow target reference. */
export type CloudWorkflowTargetInput = z.infer<typeof cloudWorkflowTargetInputSchema>

/** Authenticated live web readiness, active revision effective capabilities, and disablements. */
export const cloudCapabilityStatusClientSchema = z.object({
  version: z.literal(1),
  tenantId: z.string().min(1),
  authorizationSeq: z.number().int().nonnegative(),
  webReadiness: cloudWebReadinessSnapshotClientSchema,
  activeRevision: z.object({
    revisionId: z.string().min(1),
    generation: z.number().int().nonnegative(),
    sourceKind: z.enum(['employee', 'standing_team', 'workflow']).nullable(),
    workflowTarget: cloudWorkflowTargetInputSchema.nullable().optional(),
    targetId: z.string().min(1).nullable(),
    targetName: z.string().min(1).nullable(),
    approvedAtSeq: z.number().int().nonnegative().nullable(),
    audienceScope: z.enum(['narrow', 'project_members', 'organization_wide']).nullable(),
    effectiveCapabilities: z.object({
      private: cloudAudienceEffectiveCapabilitiesClientSchema,
      group: cloudAudienceEffectiveCapabilitiesClientSchema,
    }).strict(),
  }).strict(),
  disabledCapabilities: z.array(capabilityDisableStateClientSchema),
}).strict()

/** Browser-safe live capability status snapshot from `/v1/org/capabilities/status`. */
export type CloudCapabilityStatusClient = z.infer<typeof cloudCapabilityStatusClientSchema>

/** Recorded result of `POST /v1/admin/deployments/capabilities/disable`. */
export const disableEmployeeCapabilityResultClientSchema = z.object({
  alreadyApplied: z.boolean(),
  idempotentReplay: z.boolean(),
  authorizationSeq: z.number().int().nonnegative(),
  record: capabilityDisableStateClientSchema,
}).strict()

/** Parsed immediate capability disablement outcome. */
export type DisableEmployeeCapabilityResultClient = z.infer<typeof disableEmployeeCapabilityResultClientSchema>

/** Per-audience effective capability diff shown in the Desktop approval inbox. */
export const cloudAudienceCapabilityDiffClientSchema = z.object({
  audience: capabilityAudienceClientSchema,
  previousEffective: z.array(optionalWebCapabilityClientSchema),
  requested: z.array(optionalWebCapabilityClientSchema),
  available: z.array(optionalWebCapabilityClientSchema),
  effective: z.array(optionalWebCapabilityClientSchema),
  added: z.array(optionalWebCapabilityClientSchema),
  removed: z.array(optionalWebCapabilityClientSchema),
  masked: z.array(optionalWebCapabilityClientSchema),
  restoreRequested: z.array(optionalWebCapabilityClientSchema),
}).strict()

/** Per-audience effective capability diff. */
export type CloudAudienceCapabilityDiffClient = z.infer<typeof cloudAudienceCapabilityDiffClientSchema>

/** Private and group effective capability diffs attached to reviewed publication requests. */
export const cloudPublicationCapabilityDiffsClientSchema = z.object({
  private: cloudAudienceCapabilityDiffClientSchema,
  group: cloudAudienceCapabilityDiffClientSchema,
}).strict()

/** Private and group capability diff pair. */
export type CloudPublicationCapabilityDiffsClient = z.infer<typeof cloudPublicationCapabilityDiffsClientSchema>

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
  guidelinesFile: z.string(),
  sourceKind: z.enum(['employee', 'standing_team', 'workflow']),
  dispatchTarget: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('agent'), assistantId: z.string().min(1) }).strict(),
    z.object({ kind: z.literal('standing_team'), teamId: z.string().min(1), workspaceId: z.string().min(1) }).strict(),
    z.object({ kind: z.literal('flow'), workflowId: z.string().min(1), workflowVersion: z.string().min(1) }).strict(),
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
    webGrants: cloudSeatWebGrantsClientSchema.optional(),
    connectorGrants: z.lazy(() => cloudSeatConnectorGrantsClientSchema).optional(),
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
    z.object({ kind: z.literal('flow'), workflowId: z.string().min(1), workflowVersion: z.string().min(1) }).strict(),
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

/** Exact reviewed workspace file digest captured during upload preview before Host submission. */
export const cloudReviewedFileEvidenceSchema = z.object({
  relativePath: z.string().min(1).max(512),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
}).strict()

/** Exact reviewed relative path, byte length, and SHA-256 digest captured during upload preview. */
export type CloudReviewedFileEvidence = z.infer<typeof cloudReviewedFileEvidenceSchema>

/** Input accepted by `DesktopIm.preflightCloudRelease`, `validateCloudReleaseOnServer`, and `stageCloudRelease`. */
export const cloudPreflightInputSchema = z.object({
  sourceKind: z.enum(['employee', 'standing_team', 'workflow']),
  sourceId: z.string().trim().min(1).max(128),
  workflowTarget: cloudWorkflowTargetInputSchema.optional(),
  workspaceDir: z.string().max(4096),
  selectedRelativePaths: z.array(z.string().min(1).max(512)).max(256),
  reviewedFiles: z.array(cloudReviewedFileEvidenceSchema).max(256).optional(),
  groupReadablePaths: z.array(z.string().min(1).max(512)).max(256).optional(),
  guidelinesFile: z.string().max(512),
  tenantId: z.string().trim().min(1).max(128).optional(),
  projectCode: z.string().trim().min(1).max(128),
  projectTitle: z.string().trim().min(1).max(256).optional(),
  workspaceId: z.string().trim().min(1).max(128).optional(),
  defaultModelRoute: cloudModelRouteClientSchema,
  defaultModelCredentialRef: z.string().max(512),
  extraRequiredSkills: z.array(cloudSkillRequirementClientSchema).max(64).optional(),
  stripLocalOnlyCapabilities: z.boolean().optional(),
  webGrants: cloudSeatWebGrantsClientSchema.optional(),
  connectorGrants: z.lazy(() => cloudSeatConnectorGrantsClientSchema).optional(),
  enableProjectMaterialTools: z.boolean().optional(),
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

const cloudFileDisclosureInputSchema = z.object({
  origin: z.enum([
    'project_vault',
    'local_authored',
    'continuation_artifact',
    'personal_connector',
    'published_employee_output',
    'derived_mixed',
  ]).optional(),
  containsPersonalConnectorOutput: z.boolean().optional(),
  locallyModifiedContinuation: z.boolean().optional(),
  sourceAudienceScope: z.enum(['narrow', 'project_members', 'organization_wide']).optional(),
  sourceOrigins: z.array(z.object({
    projectCode: z.string().trim().min(1).max(64),
    audienceScope: z.enum(['narrow', 'project_members', 'organization_wide']),
  }).strict()).max(64).optional(),
  sourceDigests: z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(64).optional(),
  renewedReviewApprovalId: z.string().trim().min(1).max(128).optional(),
  renewedReviewBoundDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  explicitReleaseApprovalId: z.string().trim().min(1).max(128).optional(),
  explicitReleaseApprovalIds: z.array(z.string().trim().min(1).max(128)).max(64).optional(),
}).strict()

/** Input for staging a release revision on the Linux resident service. */
export const cloudStageInputSchema = cloudPreflightInputSchema.extend({
  uploadRequestId: z.string().trim().min(1).max(128).optional(),
  renewedReviewApprovalId: z.string().trim().min(1).max(128).optional(),
  explicitReleaseApprovalId: z.string().trim().min(1).max(128).optional(),
  explicitReleaseApprovalIds: z.array(z.string().trim().min(1).max(128)).max(64).optional(),
  fileDisclosures: z.record(z.string().min(1), cloudFileDisclosureInputSchema).optional(),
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
  requestedByMemberId: z.string().nullable().optional(),
  requestedAt: z.iso.datetime().nullable().optional(),
  approvedByMemberId: z.string().nullable().optional(),
  approvedAt: z.iso.datetime().nullable().optional(),
  approvedBySessionId: z.string().nullable().optional(),
  activatedByMemberId: z.string().nullable().optional(),
  rolledBackByMemberId: z.string().nullable().optional(),
  rolledBackAt: z.iso.datetime().nullable().optional(),
  sourceRequestId: z.string().nullable().optional(),
  audienceScope: z.enum(['narrow', 'project_members', 'organization_wide']).optional(),
  approvedAtSeq: z.number().int().nonnegative().nullable().optional(),
  revokedAt: z.iso.datetime().nullable().optional(),
}).strict()

const cloudGroupRecipientPolicySchema = z.enum(['dm_only', 'group_notice_and_dm', 'approved_snapshot_to_group', 'group_reply'])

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
  recipientPolicy: cloudGroupRecipientPolicySchema,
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
  botOpenId: z.string().min(1).nullable().optional(),
  websocketState: z.enum(['connected', 'connecting', 'disconnected', 'stopped', 'not_configured', 'unknown']).optional(),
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

/** Redacted guided private-DM participant verification challenge returned to the Desktop UI. */
export const cloudParticipantChallengeClientSchema = z.object({
  challengeId: z.uuid(),
  tenantId: z.string().min(1),
  appId: z.string().min(1),
  projectCode: z.string().min(1),
  label: z.string().min(1),
  memberId: z.string().min(1).nullable(),
  status: z.enum(['pending', 'captured', 'confirmed', 'cancelled', 'expired']),
  expiresAt: z.string(),
  capturedChatId: z.string().nullable(),
  capturedPerson: cloudFeishuPersonClientSchema.nullable(),
  capturedAt: z.string().nullable(),
  confirmedAt: z.string().nullable(),
  createdAt: z.string(),
}).strict()

/** Redacted participant verification challenge summary. */
export type CloudParticipantChallengeClient = z.infer<typeof cloudParticipantChallengeClientSchema>

/** Active or revoked Feishu participant access grant bound to a verified private DM chat. */
export const cloudFeishuParticipantClientSchema = z.object({
  grantId: z.uuid(),
  tenantId: z.string().min(1),
  appId: z.string().min(1),
  projectCode: z.string().min(1),
  label: z.string().min(1),
  memberId: z.string().min(1).nullable(),
  person: cloudFeishuPersonClientSchema,
  dmChatId: z.string().min(1),
  bindingKey: z.string().min(1),
  status: z.enum(['active', 'revoked']),
  grantedByTokenId: z.string().min(1),
  grantedAt: z.string(),
  revokedAt: z.string().nullable(),
  revokedByTokenId: z.string().nullable(),
  revokedReason: z.string().nullable(),
}).strict()

/** Feishu participant access grant summary. */
export type CloudFeishuParticipantClient = z.infer<typeof cloudFeishuParticipantClientSchema>

/** Result of starting a guided participant DM verification challenge. */
export const cloudParticipantVerificationBeginResultSchema = z.object({
  challenge: cloudParticipantChallengeClientSchema,
  code: z.string().min(1),
}).strict()

/** Result of confirming a guided participant DM verification challenge. */
export const cloudParticipantGrantConfirmResultSchema = z.object({
  participant: cloudFeishuParticipantClientSchema,
  challenge: cloudParticipantChallengeClientSchema,
}).strict()

/** Result of revoking a Feishu participant access grant. */
export const cloudParticipantGrantRevokeResultSchema = z.object({
  participant: cloudFeishuParticipantClientSchema,
}).strict()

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
  participants: z.array(cloudFeishuParticipantClientSchema).optional(),
  participantChallenges: z.array(cloudParticipantChallengeClientSchema).optional(),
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
  recipientPolicy: cloudGroupRecipientPolicySchema,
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

// ---------------------------------------------------------------------------
// v2 Organization onboarding, member devices, file picker, drafts, and inbox
// ---------------------------------------------------------------------------

/** Organization membership role synchronized from Linux. */
export const cloudOrgRoleSchema = z.enum(['member', 'admin'])

/** Organization membership role. */
export type CloudOrgRole = z.infer<typeof cloudOrgRoleSchema>

/** Publication audience scope (`narrow` by default; `organization_wide` requires explicit confirmation). */
export const cloudAudienceScopeSchema = z.enum(['narrow', 'project_members', 'organization_wide'])

/** Audience scope label. */
export type CloudAudienceScope = z.infer<typeof cloudAudienceScopeSchema>

/** Browser-safe enrolled member summary. */
export const cloudOrgMemberClientSchema = z.object({
  memberId: z.string().min(1),
  tenantId: z.string().min(1),
  organizationName: z.string().min(1),
  displayName: z.string().min(1),
  role: cloudOrgRoleSchema,
  status: z.enum(['active', 'removed']),
  authorizedProjects: z.array(z.string().min(1)),
  feishuPerson: cloudFeishuPersonClientSchema.nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  removedAt: z.string().nullable(),
  removedByMemberId: z.string().nullable(),
  removedReason: z.string().nullable(),
}).strict()

/** Browser-safe enrolled member summary. */
export type CloudOrgMemberClient = z.infer<typeof cloudOrgMemberClientSchema>

/** Browser-safe redacted enrolled device summary. */
export const cloudOrgDeviceClientSchema = z.object({
  deviceId: z.uuid(),
  tenantId: z.string().min(1),
  memberId: z.string().min(1),
  label: z.string().min(1),
  publicKeyPem: z.string().min(1),
  publicKeyFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  status: z.enum(['active', 'revoked']),
  bootstrapGrantGeneration: z.number().int().positive().optional(),
  enrolledVia: z.enum(['server_admin_bootstrap', 'first_admin_ssh', 'invite_admin_confirmed', 'invite_feishu_confirmed']),
  createdAt: z.string(),
  revokedAt: z.string().nullable(),
  revokedByMemberId: z.string().nullable(),
  revokedReason: z.string().nullable(),
}).strict()

/** Browser-safe redacted enrolled device summary. */
export type CloudOrgDeviceClient = z.infer<typeof cloudOrgDeviceClientSchema>

/** Pending member enrollment awaiting admin confirmation of the displayed verification code. */
export const cloudPendingEnrollmentClientSchema = z.object({
  enrollmentId: z.uuid(),
  tenantId: z.string().min(1),
  organizationName: z.string().min(1),
  intendedMemberId: z.string().min(1),
  intendedDisplayName: z.string().min(1),
  deviceId: z.uuid(),
  verificationCode: z.string().min(1),
  expiresAt: z.string(),
}).strict()

/** Pending member enrollment awaiting verification-code confirmation. */
export type CloudPendingEnrollmentClient = z.infer<typeof cloudPendingEnrollmentClientSchema>

/** Saved local publish draft preserved when a user initiates cloud publishing before joining an org. */
export const cloudPublishDraftSchema = z.object({
  sourceKind: z.enum(['employee', 'standing_team', 'workflow']),
  sourceId: z.string().trim().min(1).max(128),
  sourceName: z.string().trim().min(1).max(256),
  workflowTarget: cloudWorkflowTargetInputSchema.optional(),
  workspaceDir: z.string().max(4096).optional(),
  selectedRelativePaths: z.array(z.string().min(1).max(512)).max(256).optional(),
  audienceScope: cloudAudienceScopeSchema.optional(),
  savedAt: z.string(),
}).strict()

/** Saved publish draft resumed after organization enrollment. */
export type CloudPublishDraft = z.infer<typeof cloudPublishDraftSchema>

/** Non-secret organization connection, device identity, and draft state returned to Desktop UI. */
export const cloudOrgConnectionSummarySchema = z.object({
  nativeAdminDevice: z.literal(true).optional(),
  configured: z.boolean(),
  connected: z.boolean(),
  endpointUrl: z.string().nullable(),
  caCertPem: z.string().nullable(),
  serverCertSha256: z.string().nullable(),
  tenantId: z.string().nullable(),
  organizationName: z.string().nullable(),
  memberId: z.string().nullable(),
  displayName: z.string().nullable(),
  role: cloudOrgRoleSchema.nullable(),
  deviceId: z.string().nullable(),
  deviceLabel: z.string().nullable(),
  publicKeyFingerprint: z.string().nullable(),
  authorizedProjects: z.array(z.string().min(1)),
  negotiatedProtocolVersion: z.number().int().positive().nullable(),
  capabilities: linuxCapabilitiesClientSchema.nullable(),
  pendingEnrollment: cloudPendingEnrollmentClientSchema.nullable(),
  draft: cloudPublishDraftSchema.nullable(),
}).strict()

/** Non-secret organization connection summary. */
export type CloudOrgConnectionSummary = z.infer<typeof cloudOrgConnectionSummarySchema>

/** Input to inspect a trusted organization invitation before joining. */
export const cloudInviteInspectInputSchema = z.object({
  endpointUrl: residentAdminEndpointUrlClientSchema.optional(),
  caCertPem: z.string().min(1).optional(),
  serverCertSha256: residentAdminSha256ClientSchema.optional(),
  inviteCode: z.string().trim().min(4).max(256),
}).strict()

/** Input accepted by `DesktopIm.inspectCloudInvite`. */
export type CloudInviteInspectInput = z.input<typeof cloudInviteInspectInputSchema>

/** Verified organization and user identity shown before joining an invitation. */
export const cloudInviteInspectResultSchema = z.object({
  inviteId: z.uuid(),
  tenantId: z.string().min(1),
  organizationName: z.string().min(1),
  intendedMemberId: z.string().min(1),
  intendedDisplayName: z.string().min(1),
  authorizedProjects: z.array(z.string().min(1)),
  status: z.enum(['pending', 'consumed', 'revoked', 'expired']),
  expiresAt: z.string(),
}).strict()

/** Verified invitation inspection result. */
export type CloudInviteInspectResult = z.infer<typeof cloudInviteInspectResultSchema>

/** Input to claim a trusted organization invitation with a fresh per-device Ed25519 key pair. */
export const cloudInviteClaimInputSchema = z.object({
  endpointUrl: residentAdminEndpointUrlClientSchema.optional(),
  caCertPem: z.string().min(1).optional(),
  serverCertSha256: residentAdminSha256ClientSchema.optional(),
  inviteCode: z.string().trim().min(4).max(256),
  deviceLabel: z.string().trim().min(1).max(128).optional(),
}).strict()

/** Input accepted by `DesktopIm.claimCloudInvite`. */
export type CloudInviteClaimInput = z.input<typeof cloudInviteClaimInputSchema>

/** Result of claiming an invitation; displays `verificationCode` for admin confirmation. */
export const cloudInviteClaimResultSchema = z.object({
  enrollment: cloudPendingEnrollmentClientSchema,
  status: cloudOrgConnectionSummarySchema,
}).strict()

/** Invitation claim result. */
export type CloudInviteClaimResult = z.infer<typeof cloudInviteClaimResultSchema>

/** Input to start first-device administrator enrollment (companion generates key & device signature; native broker runs SSH). */
export const cloudFirstAdminBeginInputSchema = z.object({
  endpointUrl: residentAdminEndpointUrlClientSchema.optional(),
  caCertPem: z.string().min(1).optional(),
  serverCertSha256: residentAdminSha256ClientSchema.optional(),
  memberId: z.string().trim().min(1).max(128),
  deviceLabel: z.string().trim().min(1).max(128).optional(),
}).strict()

/** Input accepted by `DesktopIm.beginFirstAdminCloudEnrollment`. */
export type CloudFirstAdminBeginInput = z.input<typeof cloudFirstAdminBeginInputSchema>

/** Output of beginning first-admin enrollment, handed directly to the native Rust admin broker. */
export const cloudFirstAdminBeginResultSchema = z.object({
  enrollmentId: z.uuid(),
  challengeId: z.uuid(),
  nonce: z.string().min(16),
  tenantId: z.string().min(1),
  organizationName: z.string().min(1),
  memberId: z.string().min(1),
  displayName: z.string().min(1),
  deviceId: z.uuid(),
  publicKeyFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  signatureBase64: z.string().min(16),
  expiresAt: z.string(),
  endpointUrl: z.string().min(1),
  caCertPem: z.string().nullable(),
  serverCertSha256: z.string().nullable(),
}).strict()

/** Result handed to the native broker for SSH challenge verification and first-admin exchange. */
export type CloudFirstAdminBeginResult = z.infer<typeof cloudFirstAdminBeginResultSchema>

/** Input to persist ONLY the member device credential after the native broker exchanged the AdminSession into Rust RAM. */
const sshEnrollmentReceiptSchema = z.object({
  enrollmentId: z.uuid(),
  tenantId: z.string().min(1),
  organizationName: z.string().min(1),
  member: cloudOrgMemberClientSchema,
  device: cloudOrgDeviceClientSchema,
  deviceToken: z.string().min(1),
  capabilities: linuxCapabilitiesClientSchema,
}).strict()

/** Receipt used to verify a native device enrollment over pinned TLS before persisting ordinary member access. */
export const cloudSaveFirstAdminDeviceInputSchema = z.union([
  sshEnrollmentReceiptSchema,
  z.object({
    source: z.literal('native_ssh_bootstrap'),
    endpointUrl: residentAdminEndpointUrlClientSchema,
    caCertPem: z.string().min(1),
    serverCertSha256: z.string().regex(/^[0-9a-f]{64}$/i),
    tenantId: z.string().min(1),
    memberId: z.string().min(1),
    deviceId: z.uuid(),
    publicKeyFingerprint: z.string().regex(/^[0-9a-f]{64}$/i),
    deviceToken: z.string().min(1),
  }).strict(),
])

/** Input accepted by `DesktopIm.saveEnrolledFirstAdminDevice`. */
export type CloudSaveFirstAdminDeviceInput = z.input<typeof cloudSaveFirstAdminDeviceInputSchema>

/** Output of beginning an SSH administrator session challenge, handed to the native Rust admin broker. */
export const cloudAdminChallengeBeginResultSchema = z.object({
  challengeId: z.uuid(),
  nonce: z.string().min(16),
  tenantId: z.string().min(1),
  memberId: z.string().min(1),
  deviceId: z.uuid(),
  publicKeyFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  signatureBase64: z.string().min(16),
  deviceToken: z.string().min(1),
  endpointUrl: z.string().min(1),
  caCertPem: z.string().nullable(),
  serverCertSha256: z.string().nullable(),
  expiresAt: z.string(),
}).strict()

/** Result handed to the native broker to obtain an in-memory `AdminSession`. */
export type CloudAdminChallengeBeginResult = z.infer<typeof cloudAdminChallengeBeginResultSchema>

/** One workspace file candidate returned for the interactive file picker and upload preview. */
export const workspaceReleaseFileCandidateSchema = z.object({
  relativePath: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  selectable: z.boolean(),
  reason: z.string().optional(),
}).strict()

/** Workspace file candidate shown in the release file picker. */
export type WorkspaceReleaseFileCandidate = z.infer<typeof workspaceReleaseFileCandidateSchema>

/** Result of scanning a local workspace folder for candidate release files. */
export const workspaceReleaseFileListResultSchema = z.object({
  workspaceDir: z.string().min(1),
  files: z.array(workspaceReleaseFileCandidateSchema),
  truncated: z.boolean(),
}).strict()

/** Workspace file picker scan result. */
export type WorkspaceReleaseFileListResult = z.infer<typeof workspaceReleaseFileListResultSchema>

/** Input for submitting an immutable member publication request into the Linux durable inbox. */
export const cloudPublicationRequestSubmitInputSchema = cloudPreflightInputSchema.extend({
  reviewedFiles: z.array(cloudReviewedFileEvidenceSchema).max(256),
  expectedManifestDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  reusePending: z.boolean().optional(),
  submissionRequestId: z.string().trim().min(1).max(128).optional(),
  audienceScope: cloudAudienceScopeSchema.default('narrow'),
  organizationWideConfirmed: z.boolean().default(false),
  baseActiveRevisionId: z.string().trim().min(1).max(128).optional(),
  renewedReviewApprovalId: z.string().trim().min(1).max(128).optional(),
  explicitReleaseApprovalId: z.string().trim().min(1).max(128).optional(),
  explicitReleaseApprovalIds: z.array(z.string().trim().min(1).max(128)).max(64).optional(),
  fileDisclosures: z.record(z.string().min(1), cloudFileDisclosureInputSchema).optional(),
}).strict()

/** Input accepted by `DesktopIm.submitCloudPublicationRequest`. */
export type CloudPublicationRequestSubmitInput = z.input<typeof cloudPublicationRequestSubmitInputSchema>

/** Safe non-secret notification summary embedded inside each durable notification record. */
export const cloudRequestNotificationSummaryClientSchema = z.object({
  requestId: z.string().min(1),
  applicantName: z.string().min(1),
  employeeName: z.string().min(1),
  revisionId: z.string().min(1),
  requestedAudienceSummary: z.string().min(1),
  desktopInboxPath: z.string().min(1),
  decisionOutcome: z.enum(['approved', 'rejected']).optional(),
  decisionReason: z.string().optional(),
  activationOutcome: z.enum(['succeeded', 'failed']).optional(),
  activationError: z.string().optional(),
}).strict()

/** Durable per-recipient Feishu notification record inside a publication request. */
export const cloudRequestNotificationClientSchema = z.object({
  notificationId: z.string().min(1),
  eventKind: z.enum([
    'approval_requested',
    'decision_approved',
    'decision_rejected',
    'activation_succeeded',
    'activation_failed',
    'test_admin_dm',
  ]),
  recipientMemberId: z.string().min(1),
  recipientDisplayName: z.string().min(1),
  recipientRole: z.enum(['admin', 'author']),
  recipientFeishuPerson: cloudFeishuPersonClientSchema.nullable().optional(),
  providerIdempotencyKey: z.uuid(),
  summary: cloudRequestNotificationSummaryClientSchema,
  status: z.enum(['pending', 'retrying', 'sent', 'uncertain', 'unbound', 'ineligible', 'failed']),
  attempts: z.number().int().nonnegative(),
  nextAttemptAt: z.string().nullable(),
  lastAttemptAt: z.string().nullable(),
  lastError: z.string().nullable(),
  providerMessageId: z.string().nullable(),
  resolvedChatId: z.string().nullable(),
  createdAt: z.string(),
  sentAt: z.string().nullable(),
}).strict()

/** Per-audience Phase D connector capability diff (`<resourceId>:<operation>`). */
export const cloudAudienceConnectorCapabilityDiffClientSchema = z.object({
  audience: capabilityAudienceClientSchema,
  requested: z.array(z.string().min(1)),
  available: z.array(z.string().min(1)),
  previousEffective: z.array(z.string().min(1)),
  effective: z.array(z.string().min(1)),
  added: z.array(z.string().min(1)),
  removed: z.array(z.string().min(1)),
  masked: z.array(z.string().min(1)),
  restoreRequested: z.array(z.string().min(1)),
}).strict()

/** Combined private and group Phase D connector capability diffs. */
export const cloudPublicationConnectorCapabilityDiffsClientSchema = z.object({
  private: cloudAudienceConnectorCapabilityDiffClientSchema,
  group: cloudAudienceConnectorCapabilityDiffClientSchema,
}).strict()

/** Structured diff summary between a candidate revision and the currently active revision. */
export const cloudPublicationDiffSummaryClientSchema = z.object({
  filesAdded: z.array(z.string()),
  filesRemoved: z.array(z.string()),
  filesChanged: z.array(z.string()),
  toolsAdded: z.array(z.string()),
  toolsRemoved: z.array(z.string()),
  audienceChanged: z.boolean(),
  previousAudienceSummary: z.string(),
  requestedAudienceSummary: z.string(),
  capabilityDiffs: cloudPublicationCapabilityDiffsClientSchema.optional(),
  connectorCapabilityDiffs: cloudPublicationConnectorCapabilityDiffsClientSchema.optional(),
}).strict()

/** Server-backed publication request record displayed in Desktop inbox and lookup views. */
export const cloudPublicationRequestClientSchema = z.object({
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
  manifestDigest: z.string().regex(/^[0-9a-f]{64}$/),
  fileDigests: z.record(z.string().min(1), z.string().regex(/^[0-9a-f]{64}$/)),
  audienceScope: cloudAudienceScopeSchema,
  requestedAudience: z.object({
    dmMode: z.enum(['verified_grant_only', 'disabled']),
    groupReadable: z.boolean(),
    groupDeliveryPolicy: z.enum(['dm_only', 'group_notice_and_dm', 'approved_snapshot_to_group']),
    desiredGroupLabel: z.string().min(1).optional(),
    approvers: z.array(cloudFeishuPersonClientSchema),
    readers: z.array(cloudFeishuPersonClientSchema),
  }).strict(),
  requestedAudienceDigest: z.string().regex(/^[0-9a-f]{64}$/),
  organizationWideConfirmed: z.boolean(),
  baseActiveRevisionId: z.string().min(1),
  diffSummary: cloudPublicationDiffSummaryClientSchema,
  status: z.enum(['pending', 'approved', 'rejected', 'activated', 'activation_failed']),
  decision: z.object({
    outcome: z.enum(['approved', 'rejected']),
    decidedByMemberId: z.string().min(1),
    decidedByDisplayName: z.string().min(1),
    decidedByDeviceId: z.uuid(),
    decidedBySessionId: z.uuid(),
    decidedAt: z.string(),
    reason: z.string().nullable(),
    activationRequestId: z.string().nullable(),
    boundManifestDigest: z.string().regex(/^[0-9a-f]{64}$/),
    boundAudienceDigest: z.string().regex(/^[0-9a-f]{64}$/),
    boundAudienceScope: cloudAudienceScopeSchema,
    approvedAtSeq: z.number().int().nonnegative().nullable().optional(),
  }).strict().nullable(),
  activation: z.object({
    activationRequestId: z.string().min(1),
    activatedByMemberId: z.string().min(1),
    activatedAt: z.string(),
    outcome: z.enum(['succeeded', 'failed']),
    error: z.string().nullable(),
    activeRevisionId: z.string().nullable(),
    generation: z.number().int().nonnegative().nullable(),
  }).strict().nullable(),
  notifications: z.array(cloudRequestNotificationClientSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
}).strict()

/** Server-backed publication request record. */
export type CloudPublicationRequestClient = z.infer<typeof cloudPublicationRequestClientSchema>

/** Result of submitting a publication request from Desktop. */
export const cloudPublicationRequestSubmitResultSchema = z.object({
  request: cloudPublicationRequestClientSchema,
  revision: cloudDeploymentRevisionClientSchema,
  validation: cloudValidationReportClientSchema,
  idempotentReplay: z.boolean(),
}).strict()

/** Publication request submission result. */
export type CloudPublicationRequestSubmitResult = z.infer<typeof cloudPublicationRequestSubmitResultSchema>

/** Server-backed inbox snapshot returned to Desktop UI without requiring Feishu. */
export const cloudPublicationInboxResultSchema = z.object({
  tenantId: z.string().min(1),
  organizationName: z.string().nullable(),
  isHostAdmin: z.boolean(),
  pendingCount: z.number().int().nonnegative(),
  totalCount: z.number().int().nonnegative(),
  requests: z.array(cloudPublicationRequestClientSchema),
}).strict()

/** Server-backed publication inbox result. */
export type CloudPublicationInboxResult = z.infer<typeof cloudPublicationInboxResultSchema>

// ---------------------------------------------------------------------------
// Phase B: Authorized cloud tasks, bounded attachments, immutable artifacts,
// local continuation import, and separate project-owner publication inbox
// ---------------------------------------------------------------------------

/** Deliverable kind for immutable versioned cloud artifacts. */
export const cloudArtifactKindClientSchema = z.enum(['draft', 'report', 'checklist', 'table'])

/** Deliverable kind tag. */
export type CloudArtifactKindClient = z.infer<typeof cloudArtifactKindClientSchema>

/** Browser-safe metadata for one bounded inbound task attachment. */
export const cloudTaskAttachmentClientSchema = z.object({
  attachmentId: z.string().min(1),
  taskId: z.string().min(1),
  deliveryKey: z.string().min(1),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  ownerPersonKey: z.string().min(1),
  audience: z.enum(['private', 'group']),
  boundGroupChatId: z.string().min(1).nullable(),
  fileName: z.string().min(1),
  declaredKind: z.enum(['pdf', 'document', 'table', 'image']),
  verifiedKind: z.enum(['pdf', 'document', 'table', 'image']).nullable(),
  verifiedMimeType: z.string().min(1).nullable(),
  rawSha256: z.string().regex(/^[0-9a-f]{64}$/),
  rawBytes: z.number().int().nonnegative(),
  parsedSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  status: z.enum([
    'parsed',
    'rejected_type_mismatch',
    'rejected_oversized',
    'rejected_unqualified_model',
    'parse_failed',
  ]),
  reason: z.string().nullable(),
  imageWidth: z.number().int().positive().nullable().optional(),
  imageHeight: z.number().int().positive().nullable().optional(),
  createdAt: z.string(),
}).strict()

/** Redacted inbound attachment status visible on an authorized cloud task. */
export type CloudTaskAttachmentClient = z.infer<typeof cloudTaskAttachmentClientSchema>

/** Browser-safe immutable versioned artifact metadata. */
export const cloudArtifactVersionClientSchema = z.object({
  artifactId: z.uuid(),
  version: z.number().int().positive(),
  versionLabel: z.string().min(1),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  taskId: z.string().min(1),
  deliveryKey: z.string().min(1),
  employeeId: z.string().min(1),
  revisionId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  snapshotVersion: z.string().min(1),
  kind: cloudArtifactKindClientSchema,
  title: z.string().min(1),
  fileName: z.string().min(1),
  mimeType: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  ownerPersonKey: z.string().min(1),
  ownerMemberId: z.string().min(1).nullable(),
  originAudience: z.enum(['private', 'group']),
  boundGroupChatId: z.string().min(1).nullable(),
  sourceRefs: z.array(z.string().min(1)),
  approvedGroupChatIds: z.array(z.string().min(1)),
  approvedPublicationIds: z.array(z.string().min(1)),
  createdAt: z.string(),
}).strict()

/** Immutable cloud artifact metadata returned to Desktop UI. */
export type CloudArtifactVersionClient = z.infer<typeof cloudArtifactVersionClientSchema>

/** Browser-safe authorized cloud task progress, attachments, and deliverables view. */
export const cloudAuthorizedTaskClientSchema = z.object({
  taskId: z.string().min(1),
  deliveryKey: z.string().min(1),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  employeeId: z.string().min(1),
  revisionId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  snapshotVersion: z.string().min(1),
  title: z.string().min(1),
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
  resultSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  sourceRefs: z.array(z.string().min(1)),
  hasPrivateAttachments: z.boolean(),
  accessMode: z.enum(['owner_private', 'approved_group']),
  attachments: z.array(cloudTaskAttachmentClientSchema),
  artifacts: z.array(cloudArtifactVersionClientSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().nullable(),
}).strict()

/** Authorized cloud task view returned to Desktop UI. */
export type CloudAuthorizedTaskClient = z.infer<typeof cloudAuthorizedTaskClientSchema>

/** Input for digest-verified atomic import of a cloud artifact into a user-owned local folder. */
export const cloudArtifactImportInputSchema = z.object({
  taskId: z.string().trim().min(1).max(128),
  artifactId: z.uuid(),
  version: z.number().int().positive(),
  expectedSha256: z.string().regex(/^[0-9a-f]{64}$/),
  targetDirectory: z.string().trim().min(1).max(4096),
  fileName: z.string().trim().min(1).max(255).optional(),
  collisionPolicy: z.enum(['fail', 'rename', 'overwrite']).default('rename'),
}).strict()

/** Input accepted by `DesktopIm.importCloudArtifact`. */
export type CloudArtifactImportInput = z.input<typeof cloudArtifactImportInputSchema>

/** Durable local continuation reference linking a downloaded cloud artifact without pushing edits back to Linux. */
export const cloudContinuationReferenceClientSchema = z.object({
  schemaVersion: z.literal(1),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  taskId: z.string().min(1),
  revisionId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  snapshotVersion: z.string().min(1),
  artifactId: z.uuid(),
  version: z.number().int().positive(),
  versionLabel: z.string().min(1),
  kind: cloudArtifactKindClientSchema,
  title: z.string().min(1),
  fileName: z.string().min(1),
  mimeType: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  sourceRefs: z.array(z.string().min(1)),
  sourceAudienceScope: cloudAudienceScopeSchema.optional(),
  importedPath: z.string().min(1),
  importedAt: z.string(),
}).strict()

/** Local continuation reference returned after verified cloud artifact import. */
export type CloudContinuationReferenceClient = z.infer<typeof cloudContinuationReferenceClientSchema>

/** Durable local continuation record persisted on Desktop linking an imported artifact and its local session. */
export const cloudContinuationRecordClientSchema = cloudContinuationReferenceClientSchema.extend({
  continuationId: z.uuid(),
  localWorkspaceId: z.string().min(1).nullable().default(null),
  localSessionId: z.string().min(1).nullable().default(null),
  localSessionTitle: z.string().min(1).nullable().default(null),
  localLinkedAt: z.string().nullable().default(null),
  importedFileAvailable: z.boolean().optional(),
  localSessionAvailable: z.boolean().optional(),
}).strict()

/** Persisted local continuation record returned to Desktop UI and surviving reload. */
export type CloudContinuationRecordClient = z.infer<typeof cloudContinuationRecordClientSchema>

/** Input for linking a verified local continuation record to its created or resumed Desktop Workspace and Session. */
export const cloudContinuationLinkInputSchema = z.object({
  continuationId: z.uuid(),
  localWorkspaceId: z.string().trim().min(1).max(256),
  localSessionId: z.string().trim().min(1).max(256),
  localSessionTitle: z.string().trim().min(1).max(160),
}).strict()

/** Input accepted by `DesktopIm.linkCloudContinuationSession`. */
export type CloudContinuationLinkInput = z.input<typeof cloudContinuationLinkInputSchema>

/** Result of digest-verified atomic import of a cloud artifact into Desktop. */
export const cloudArtifactImportResultSchema = cloudContinuationRecordClientSchema

/** Verified local import result returned to Desktop UI. */
export type CloudArtifactImportResult = z.infer<typeof cloudArtifactImportResultSchema>

/** Durable lifecycle state of a project-owner private-to-group publication request. */
export const cloudProjectPublicationStateClientSchema = z.enum([
  'pending_approval',
  'approval_suspended',
  'approved_queued',
  'rejected',
  'expired',
  'sending',
  'sent',
  'uncertain',
  'suspended',
  'suppressed',
  'failed',
])

/** Project-owner publication lifecycle state. */
export type CloudProjectPublicationStateClient = z.infer<typeof cloudProjectPublicationStateClientSchema>

/** Designated project approver entry recorded on a project publication request. */
export const cloudProjectPublicationApproverClientSchema = z.object({
  personKey: z.string().min(1),
  appId: z.string().min(1),
  tenantId: z.string().min(1),
  family: z.enum(['open_id', 'user_id', 'union_id']),
  value: z.string().min(1),
  resolvedMemberId: z.string().min(1).nullable(),
}).strict()

/** Browser-safe durable affirmative manager approval metadata attached once approval succeeds. */
export const cloudProjectPublicationApprovalClientSchema = z.object({
  decision: z.literal('approve'),
  bindingDigest: z.string().regex(/^[0-9a-f]{64}$/),
  taskId: z.string().min(1),
  revisionId: z.string().min(1),
  destinationChatId: z.string().min(1),
  destinationRouteId: z.string().min(1),
  payloadKind: z.enum(['text_summary', 'artifact_version']),
  summarySha256: z.string().regex(/^[0-9a-f]{64}$/),
  artifactId: z.uuid().nullable(),
  artifactVersion: z.number().int().positive().nullable(),
  artifactSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  approvedByMemberId: z.string().min(1),
  approvedByPersonKey: z.string().min(1),
  surface: z.enum(['desktop_broker', 'feishu_card']),
  approvedAt: z.string(),
  approvedAudienceMemberKeys: z.array(z.string().min(1)).min(1),
  approvedAudienceDigest: z.string().regex(/^[0-9a-f]{64}$/),
}).strict()

/** Browser-safe durable project-owner publication record displayed in the separate project publication inbox. */
export const cloudProjectPublicationRecordClientSchema = z.object({
  publicationId: z.uuid(),
  clientRequestId: z.string().min(1),
  bindingDigest: z.string().regex(/^[0-9a-f]{64}$/),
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
  summarySha256: z.string().regex(/^[0-9a-f]{64}$/),
  artifactId: z.uuid().nullable(),
  artifactVersion: z.number().int().positive().nullable(),
  artifactFileName: z.string().min(1).nullable(),
  artifactSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  artifactBytes: z.number().int().nonnegative().nullable(),
  artifactKind: cloudArtifactKindClientSchema.nullable(),
  sourceRefs: z.array(z.string().min(1)),
  destinationChatId: z.string().min(1),
  destinationRouteId: z.string().min(1),
  destinationAppId: z.string().min(1),
  destinationFeishuTenantId: z.string().min(1),
  requesterMemberId: z.string().min(1).nullable(),
  requesterPersonKey: z.string().min(1),
  designatedApprovers: z.array(cloudProjectPublicationApproverClientSchema),
  state: cloudProjectPublicationStateClientSchema,
  expiresAt: z.string(),
  decidedAt: z.string().nullable(),
  decidedByMemberId: z.string().min(1).nullable(),
  decidedByPersonKey: z.string().min(1).nullable(),
  decisionSurface: z.enum(['desktop_broker', 'feishu_card']).nullable(),
  decisionReason: z.string().nullable(),
  approval: cloudProjectPublicationApprovalClientSchema.nullable().optional(),
  feishuCard: z.object({
    chatId: z.string().min(1),
    openMessageId: z.string().min(1),
    publishedAt: z.string(),
  }).strict().nullable(),
  sendAttempts: z.number().int().nonnegative(),
  lastAttemptAt: z.string().nullable(),
  sentAt: z.string().nullable(),
  platformMessageId: z.string().min(1).nullable(),
  denialCode: z.string().min(1).nullable(),
  lastError: z.string().nullable(),
  settlement: z.object({
    outcome: z.enum(['confirmed_sent', 'confirmed_not_sent_retry', 'confirmed_not_sent_cancel']),
    settledByMemberId: z.string().min(1).nullable(),
    settledByPersonKey: z.string().min(1),
    settledAt: z.string(),
    reason: z.string().min(1),
    platformMessageId: z.string().min(1).nullable(),
  }).strict().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  viewerRole: z.enum(['manager', 'requester', 'both']).optional(),
}).strict()

/** Durable project-owner publication record returned to Desktop UI. */
export type CloudProjectPublicationRecordClient = z.infer<typeof cloudProjectPublicationRecordClientSchema>

/** Input for a task owner requesting private-to-group publication through the designated project approver. */
export const cloudProjectPublicationRequestInputSchema = z.object({
  clientRequestId: z.string().trim().min(1).max(128).optional(),
  taskId: z.string().trim().min(1).max(128),
  destinationChatId: z.string().trim().min(1).max(256),
  payloadKind: z.enum(['text_summary', 'artifact_version']),
  summaryText: z.string().min(1).max(32_768).optional(),
  artifactId: z.uuid().optional(),
  artifactVersion: z.number().int().positive().optional(),
}).strict()

/** Input accepted by `DesktopIm.requestCloudProjectPublication`. */
export type CloudProjectPublicationRequestInput = z.input<typeof cloudProjectPublicationRequestInputSchema>

/** Server-verifiable single-use Ed25519 action proof issued for one project publication confirmation (contains zero bearer tokens). */
export const cloudProjectPublicationActionProofClientSchema = z.object({
  deviceId: z.uuid(),
  challengeId: z.uuid(),
  signatureBase64: z.string().min(16).max(1024),
  expiresAt: z.string().min(1),
}).strict()

/** Action-bound device proof passed to `broker.confirmProjectPublication`. */
export type CloudProjectPublicationActionProofClient = z.infer<typeof cloudProjectPublicationActionProofClientSchema>

/** Input for preparing native confirmation context and a single-use action-bound device proof on Host. */
export const cloudProjectPublicationBrokerPrepareInputSchema = z.object({
  publicationId: z.uuid(),
  action: z.enum(['approve', 'reject', 'reconcile']),
  reconcileOutcome: z.enum(['confirmed_sent', 'confirmed_not_sent_retry', 'confirmed_not_sent_cancel']).optional(),
  platformMessageId: z.string().trim().min(1).max(256).nullable().optional(),
}).strict()

/** Input accepted by `DesktopIm.prepareCloudProjectPublicationBroker`. */
export type CloudProjectPublicationBrokerPrepareInput = z.input<typeof cloudProjectPublicationBrokerPrepareInputSchema>

/** Pinned broker context handed to `broker.confirmProjectPublication` (zero long-lived bearer token or private key). */
export const cloudProjectPublicationBrokerContextSchema = z.object({
  record: cloudProjectPublicationRecordClientSchema,
  organizationName: z.string().min(1),
  endpointUrl: residentAdminEndpointUrlClientSchema,
  caCertPem: z.string().min(1),
  serverCertSha256: residentAdminSha256ClientSchema,
  actionProof: cloudProjectPublicationActionProofClientSchema,
}).strict()

/** Broker confirmation context returned by `DesktopIm.prepareCloudProjectPublicationBroker`. */
export type CloudProjectPublicationBrokerContext = z.infer<typeof cloudProjectPublicationBrokerContextSchema>

/** Browser-safe schema for a Phase C durable follow-up clarification question. */
export const cloudClarificationClientSchema = z.object({
  clarificationId: z.uuid(),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  taskId: z.string().min(1),
  deliveryKey: z.string().min(1),
  sessionId: z.string().min(1),
  employeeId: z.string().min(1),
  revisionId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  channel: z.enum(['feishu', 'dingtalk']),
  appId: z.string().min(1),
  enterpriseId: z.string().min(1),
  chatId: z.string().min(1),
  chatType: z.enum(['p2p', 'group']),
  askerPersonKey: z.string().min(1),
  askerMemberId: z.string().min(1).nullable(),
  callId: z.string().min(1).nullable(),
  questionText: z.string().min(1),
  options: z.array(z.object({
    label: z.string().min(1),
    description: z.string().optional(),
  }).strict()).default([]),
  state: z.enum(['pending', 'answered', 'expired', 'cancelled']),
  questionMessageId: z.string().min(1).nullable(),
  answerText: z.string().max(4000).nullable(),
  answerDeliveryKey: z.string().min(1).nullable(),
  answeredByMemberId: z.string().min(1).nullable(),
  answeredAt: z.iso.datetime().nullable(),
  resumedDeliveryKey: z.string().min(1).nullable(),
  resumedRequestId: z.string().min(1).nullable(),
  expiresAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
}).strict()

/** Client-safe representation of a saved follow-up clarification. */
export type CloudClarificationClient = z.infer<typeof cloudClarificationClientSchema>

/** Client-safe result returned after answering a saved follow-up clarification. */
export const cloudClarificationAnswerResultClientSchema = z.object({
  clarification: cloudClarificationClientSchema,
  replayed: z.boolean(),
  resumedDeliveryKey: z.string().min(1),
  taskId: z.string().min(1),
  sessionId: z.string().min(1),
  executionStatus: z.enum(['admitted', 'completed', 'failed', 'cancelled']),
  resultText: z.string().nullable(),
  deliveryStatus: z.enum(['pending', 'sent', 'unknown', 'suppressed']).optional(),
  deliveryReceiptKind: z.enum(['none', 'platform_message_id', 'platform_accepted', 'recipient_confirmed']).optional(),
  deliveryDestination: z.string().min(1).nullable().optional(),
}).strict()

/** Result returned when answering a saved follow-up clarification. */
export type CloudClarificationAnswerResultClient = z.infer<typeof cloudClarificationAnswerResultClientSchema>

/** Browser-safe schema for a tenant-owned or project-owned cloud schedule. */
export const cloudScheduleClientSchema = z.object({
  scheduleRuleId: z.uuid(),
  scheduleServiceId: z.string().min(1).nullable(),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  ownershipKind: z.enum(['tenant', 'project']).optional(),
  dispatchId: z.string().min(1).nullable().optional(),
  targetId: z.string().min(1).nullable().optional(),
  executionIdentityId: z.string().min(1).nullable().optional(),
  employeeId: z.string().min(1),
  title: z.string().min(1),
  prompt: z.string().min(1),
  timing: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('every'), every_seconds: z.number().int().min(60) }).strict(),
    z.object({
      kind: z.literal('daily'),
      daily: z.object({ time: z.string().min(1), time_zone: z.string().min(1) }).strict(),
    }).strict(),
    z.object({
      kind: z.literal('weekly'),
      weekly: z.object({
        time: z.string().min(1),
        time_zone: z.string().min(1),
        weekdays: z.array(z.number().int().min(1).max(7)).min(1),
      }).strict(),
    }).strict(),
    z.object({
      kind: z.literal('cron'),
      cron: z.object({ expression: z.string().min(1), time_zone: z.string().min(1) }).strict(),
    }).strict(),
    z.object({ kind: z.literal('after'), after_seconds: z.number().int().positive() }).strict(),
    z.object({
      kind: z.literal('at'),
      at: z.union([
        z.string().min(1),
        z.object({ date_time: z.string().min(1), time_zone: z.string().min(1) }).strict(),
      ]),
    }).strict(),
  ]),
  clientTimeZone: z.string().min(1),
  recipient: z.object({
    channel: z.enum(['feishu', 'dingtalk']),
    appId: z.string().min(1),
    enterpriseId: z.string().min(1),
    personKey: z.string().min(1),
    memberId: z.string().min(1).nullable(),
    destinationChatId: z.string().min(1),
    destinationType: z.enum(['p2p', 'group']),
  }).strict(),
  recipientRevision: z.string().min(1).nullable().optional(),
  stopCondition: z.object({
    maxRuns: z.number().int().positive().nullable(),
    endAt: z.iso.datetime().nullable(),
    stopOnFailure: z.boolean(),
  }).strict(),
  budget: z.object({
    maxStepsPerRun: z.number().int().positive(),
    maxRetriesPerOccurrence: z.number().int().nonnegative(),
    maxConsecutiveFailures: z.number().int().positive(),
    maxTokensPerRun: z.number().int().positive(),
    maxTokensPerScheduleTotal: z.number().int().positive(),
  }).strict().optional(),
  state: z.enum(['active', 'paused', 'suspended', 'stopped', 'completed']),
  circuitBreakerState: z.enum(['closed', 'open_retry', 'open_token']).optional(),
  runCount: z.number().int().nonnegative(),
  consecutiveFailures: z.number().int().nonnegative(),
  totalTokensUsed: z.number().int().nonnegative().optional(),
  stopReason: z.string().nullable(),
  createdByMemberId: z.string().min(1),
  updatedByMemberId: z.string().min(1),
  stoppedByMemberId: z.string().min(1).nullable(),
  stoppedAt: z.iso.datetime().nullable(),
  lastOccurrenceAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
}).strict()

/** Client-safe view of a durable cloud schedule. */
export type CloudScheduleClient = z.infer<typeof cloudScheduleClientSchema>

/** Browser-safe schema for one scheduled execution & delivery occurrence. */
export const cloudScheduleOccurrenceClientSchema = z.object({
  occurrenceKey: z.string().min(1),
  scheduleRuleId: z.uuid(),
  scheduleServiceId: z.string().min(1).nullable(),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  dispatchId: z.string().min(1).nullable().optional(),
  executionIdentityId: z.string().min(1).nullable().optional(),
  employeeId: z.string().min(1),
  occurrenceAt: z.string().min(1),
  deliveryKey: z.string().min(1),
  taskId: z.string().min(1).nullable(),
  sessionId: z.string().min(1).nullable(),
  revisionId: z.string().min(1).nullable(),
  generation: z.number().int().nonnegative().nullable(),
  executionStatus: z.enum(['admitted', 'completed', 'failed', 'skipped_stopped']),
  deliveryStatus: z.enum(['pending', 'sending', 'sent', 'platform_accepted', 'uncertain', 'suppressed', 'failed']),
  deliveryChannel: z.enum(['feishu', 'dingtalk']),
  deliveryReceiptKind: z.enum(['none', 'platform_message_id', 'platform_accepted', 'recipient_confirmed']),
  ingressKind: z.enum(['tenant_schedule', 'project_schedule']).optional(),
  sentMessageId: z.string().min(1).nullable(),
  sendStartedAt: z.iso.datetime().nullable().default(null),
  recipientConfirmedAt: z.iso.datetime().nullable(),
  resultText: z.string().nullable(),
  reason: z.string().nullable(),
  attemptCount: z.number().int().nonnegative().optional(),
  retryCount: z.number().int().nonnegative().optional(),
  stepsUsed: z.number().int().nonnegative().optional(),
  tokensUsed: z.number().int().nonnegative().optional(),
  reconciliationAction: z.enum(['confirm_delivered', 'mark_failed', 'confirm_recipient_receipt', 'reapprove_recipient_drift']).nullable(),
  reconciliationNote: z.string().nullable(),
  reconciledByMemberId: z.string().min(1).nullable(),
  reconciledAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
}).strict()

/** Client-safe view of one scheduled occurrence. */
export type CloudScheduleOccurrenceClient = z.infer<typeof cloudScheduleOccurrenceClientSchema>

/** Browser-safe schema for a dedicated project agent execution identity (never carries secrets). */
export const cloudProjectAgentIdentityClientSchema = z.object({
  identityId: z.uuid(),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  displayName: z.string().min(1),
  status: z.enum(['active', 'disabled', 'revoked']),
  effectiveStatus: z.enum(['active', 'renewal_required', 'disabled', 'revoked']),
  rotationGeneration: z.number().int().positive(),
  credentialFingerprint: z.string().min(1),
  identityAuthSeq: z.number().int().nonnegative(),
  delegationExpiresAt: z.iso.datetime(),
  acl: z.object({
    projectCode: z.string().min(1),
    hostAdmin: z.literal(false),
    allowedTools: z.array(z.string().min(1)),
    allowedChannels: z.array(z.enum(['feishu', 'dingtalk'])),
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

/** Client-safe view of a dedicated project agent execution identity. */
export type CloudProjectAgentIdentityClient = z.infer<typeof cloudProjectAgentIdentityClientSchema>

/** Browser-safe schema for host-admin tenant-wide schedule ceilings. */
export const cloudTenantScheduleCeilingsClientSchema = z.object({
  projectSchedulingEnabled: z.boolean(),
  maxActiveSchedulesPerProject: z.number().int().positive(),
  maxActiveSchedulesPerTenant: z.number().int().positive(),
  minIntervalSeconds: z.number().int().min(60),
  maxStepsPerRun: z.number().int().positive(),
  maxRetriesPerOccurrence: z.number().int().nonnegative(),
  maxConsecutiveFailures: z.number().int().positive(),
  maxTokensPerRun: z.number().int().positive(),
  maxTokensPerScheduleTotal: z.number().int().positive(),
  maxTokensPerProjectDaily: z.number().int().positive(),
  allowedChannels: z.array(z.enum(['feishu', 'dingtalk'])),
  updatedByMemberId: z.string().min(1),
  updatedAt: z.iso.datetime(),
}).strict()

/** Client-safe view of tenant-wide schedule ceilings. */
export type CloudTenantScheduleCeilingsClient = z.infer<typeof cloudTenantScheduleCeilingsClientSchema>

/** Browser-safe schema for truthful Linux Phase C capability readiness. */
export const cloudPhaseCReadinessClientSchema = z.object({
  version: z.literal(1),
  tenantId: z.string().min(1),
  scheduling: z.object({
    mounted: z.boolean(),
    qualified: z.boolean(),
    dispatcherId: z.string().min(1).nullable(),
    activeScheduleCount: z.number().int().nonnegative(),
    uncertainOccurrenceCount: z.number().int().nonnegative(),
  }).strict(),
  standingTeams: z.object({
    provisionerMounted: z.boolean(),
    toolsMounted: z.boolean(),
    qualified: z.boolean(),
    supportedTeams: z.array(z.enum(['document', 'case', 'comms'])),
  }).strict(),
  workflows: z.object({
    mounted: z.boolean(),
    qualified: z.boolean(),
    supportedWorkflows: z.array(z.object({
      workflowId: z.string().min(1),
      workflowVersion: z.string().min(1),
      title: z.string().min(1),
      titleEn: z.string().min(1),
    }).strict()),
  }).strict(),
  channels: z.object({
    feishu: z.object({
      configured: z.boolean(),
      listenerState: z.enum(['active', 'stopped', 'not_configured', 'unknown']),
      textDmQualified: z.boolean(),
      groupReplyQualified: z.boolean(),
      proactiveDeliveryQualified: z.boolean(),
      attachmentsQualified: z.boolean(),
      approvalCardsQualified: z.boolean(),
    }).strict(),
    dingtalk: z.object({
      configured: z.boolean(),
      clientId: z.string().min(1).nullable(),
      corpId: z.string().min(1).nullable(),
      listenerState: z.enum(['active', 'stopped', 'not_configured', 'unknown']),
      textDmQualified: z.boolean(),
      groupOriginalReplyQualified: z.boolean(),
      proactiveDeliveryQualified: z.boolean(),
      attachmentsStatus: z.enum(['qualified', 'pending_qualification']),
      approvalCardsStatus: z.enum(['qualified', 'desktop_fallback_only']),
      activeParticipantCount: z.number().int().nonnegative(),
      boundGroupCount: z.number().int().nonnegative(),
    }).strict(),
  }).strict(),
  activeTarget: z.object({
    revisionId: z.string().min(1),
    generation: z.number().int().nonnegative(),
    sourceKind: z.enum(['employee', 'standing_team', 'workflow']).nullable(),
    dispatchKind: z.enum(['agent', 'standing_team', 'flow']).nullable(),
    targetId: z.string().min(1).nullable(),
    targetName: z.string().min(1).nullable(),
    workflowId: z.string().min(1).nullable(),
    workflowVersion: z.string().min(1).nullable(),
  }).strict(),
}).strict()

/** Client-safe view of Linux Phase C capability readiness. */
export type CloudPhaseCReadinessClient = z.infer<typeof cloudPhaseCReadinessClientSchema>

/** Browser-safe schema for a verified DingTalk participant grant. */
export const cloudDingTalkParticipantClientSchema = z.object({
  grantId: z.uuid(),
  tenantId: z.string().min(1),
  organizationName: z.string().min(1),
  projectCode: z.string().min(1),
  memberId: z.string().min(1).nullable(),
  label: z.string().min(1),
  clientId: z.string().min(1),
  corpId: z.string().min(1),
  senderId: z.string().min(1),
  senderStaffId: z.string().min(1).nullable(),
  conversationId: z.string().min(1),
  personKey: z.string().min(1),
  bindingKey: z.string().min(1),
  status: z.enum(['active', 'revoked']),
  confirmedByMemberId: z.string().min(1),
  confirmedAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable(),
  revokedByMemberId: z.string().min(1).nullable(),
  revokedReason: z.string().nullable(),
}).strict()

/** Client-safe DingTalk participant grant. */
export type CloudDingTalkParticipantClient = z.infer<typeof cloudDingTalkParticipantClientSchema>

/** Browser-safe schema for a bound DingTalk group route. */
export const cloudDingTalkGroupRouteClientSchema = z.object({
  routeId: z.uuid(),
  tenantId: z.string().min(1),
  organizationName: z.string().min(1),
  projectCode: z.string().min(1),
  clientId: z.string().min(1),
  corpId: z.string().min(1),
  conversationId: z.string().min(1),
  recipientPolicy: z.enum(['dm_only', 'group_reply']),
  groupReadable: z.boolean(),
  enabled: z.boolean(),
  confirmedByMemberId: z.string().min(1),
  confirmedAt: z.iso.datetime(),
  disabledAt: z.iso.datetime().nullable(),
  disabledByMemberId: z.string().min(1).nullable(),
}).strict()

/** Client-safe bound DingTalk group route. */
export type CloudDingTalkGroupRouteClient = z.infer<typeof cloudDingTalkGroupRouteClientSchema>

/** Browser-safe schema for non-secret DingTalk channel status on the tenant. */
export const cloudDingTalkOrgStatusClientSchema = z.object({
  routeConfig: z.object({
    id: z.literal('current'),
    tenantId: z.string().min(1),
    organizationName: z.string().min(1),
    clientId: z.string().min(1),
    corpId: z.string().min(1),
    enabled: z.boolean(),
    allowGroupOriginalReply: z.boolean(),
    proactiveDeliveryQualified: z.boolean(),
    robotCode: z.string().min(1).nullable(),
    attachmentsStatus: z.enum(['qualified', 'pending_qualification']),
    approvalCardsStatus: z.enum(['qualified', 'desktop_fallback_only']),
    updatedByMemberId: z.string().min(1),
    updatedAt: z.iso.datetime(),
  }).strict().nullable(),
  listenerState: z.enum(['active', 'stopped', 'not_configured', 'unknown']),
  proactiveQualified: z.boolean(),
  participants: z.array(cloudDingTalkParticipantClientSchema),
  groupRoutes: z.array(cloudDingTalkGroupRouteClientSchema),
}).strict()

/** Client-safe view of tenant DingTalk channel status, grants, and group routes. */
export type CloudDingTalkOrgStatusClient = z.infer<typeof cloudDingTalkOrgStatusClientSchema>

/** Browser-safe schema for one Feishu Base field binding (`fieldId` + `fieldName`). */
export const cloudConnectorFieldBindingClientSchema = z.object({
  fieldId: z.string().trim().min(1).max(128),
  fieldName: z.string().trim().min(1).max(256),
}).strict()

/** Browser-safe schema for the single writable plain-text marker field. */
export const cloudConnectorWritableFieldClientSchema = z.object({
  fieldId: z.string().trim().min(1).max(128),
  fieldName: z.string().trim().min(1).max(256),
  fieldType: z.literal('text'),
  maxLength: z.number().int().min(1).max(1024).default(256),
}).strict()

/** Browser-safe schema for per-resource Phase D connector grants carried on manifest v5. */
export const cloudSeatConnectorResourceGrantClientSchema = z.object({
  resourceId: z.string().trim().min(1).max(128),
  connectorKind: z.literal('feishu_base'),
  readRecord: z.boolean().default(false),
  updateField: z.boolean().default(false),
}).strict()

/** Browser-safe schema for per-audience Phase D connector grants. */
export const cloudSeatConnectorAudienceGrantsClientSchema = z.object({
  resources: z.array(cloudSeatConnectorResourceGrantClientSchema).max(16).default([]),
}).strict()

/** Browser-safe schema for manifest v5 per-seat connector grants. */
export const cloudSeatConnectorGrantsClientSchema = z.object({
  private: cloudSeatConnectorAudienceGrantsClientSchema.default({ resources: [] }),
  group: cloudSeatConnectorAudienceGrantsClientSchema.default({ resources: [] }),
  restore: z.object({
    private: cloudSeatConnectorAudienceGrantsClientSchema.optional(),
    group: cloudSeatConnectorAudienceGrantsClientSchema.optional(),
  }).strict().optional(),
}).strict()

/** Browser-safe manifest v5 per-seat connector grants. */
export type CloudSeatConnectorGrantsClient = z.infer<typeof cloudSeatConnectorGrantsClientSchema>

/** Browser-safe schema for a live connector capability disablement record. */
export const cloudConnectorDisableStateClientSchema = z.object({
  employeeId: z.string().min(1),
  resourceId: z.string().min(1),
  operation: z.enum(['read_record', 'update_field']),
  audience: z.enum(['private', 'group']),
  disabledAtSeq: z.number().int().positive(),
  operationId: z.string().min(1),
  disabledByMemberId: z.string().min(1),
  disabledAt: z.iso.datetime(),
  reason: z.string().nullable(),
}).strict()

/** Browser-safe schema for an enrolled non-secret Feishu Base connector resource. */
export const cloudConnectorResourceClientSchema = z.object({
  resourceId: z.string().min(1),
  connectorKind: z.literal('feishu_base'),
  label: z.string().min(1),
  projectCode: z.string().min(1),
  feishuAppId: z.string().min(1),
  feishuTenantKey: z.string().min(1),
  appToken: z.string().min(1),
  tableId: z.string().min(1),
  recordId: z.string().min(1),
  readProjectionFields: z.array(cloudConnectorFieldBindingClientSchema).min(1),
  writableField: cloudConnectorWritableFieldClientSchema,
  authMode: z.enum(['delegated_user_token', 'caller_scoped_gateway']),
  gatewayUrl: z.url().nullable().optional(),
  verifyFieldSchema: z.boolean().optional(),
  status: z.enum(['active', 'disabled', 'revoked']),
  readEnabled: z.boolean(),
  writeEnabled: z.boolean(),
  allowedApproverMemberIds: z.array(z.string().min(1)).min(1),
  createdByMemberId: z.string().min(1).optional(),
  createdAt: z.iso.datetime().optional(),
  updatedAt: z.iso.datetime().optional(),
  revokedAt: z.iso.datetime().nullable().optional(),
  revokedByMemberId: z.string().min(1).nullable().optional(),
  revocationSeq: z.number().int().nonnegative().nullable().optional(),
  callerCredentialConfigured: z.boolean().optional(),
  callerCredentialExpired: z.boolean().optional(),
  callerHasReadScope: z.boolean().optional(),
  callerHasWriteScope: z.boolean().optional(),
}).strict()

/** Client-safe enrolled Feishu Base connector resource. */
export type CloudConnectorResourceClient = z.infer<typeof cloudConnectorResourceClientSchema>

/** Browser-safe Phase D capability readiness snapshot. */
export const cloudPhaseDReadinessClientSchema = z.object({
  version: z.literal(1),
  tenantId: z.string().min(1),
  connectorAuthSeq: z.number().int().nonnegative(),
  providerCapabilities: z.object({
    supportsIdempotencyKey: z.literal(false),
    supportsCompareAndSet: z.literal(false),
    supportsFieldSchemaVerification: z.literal(true),
  }).strict(),
  tools: z.object({
    getRecordRegistered: z.boolean(),
    prepareUpdateRegistered: z.boolean(),
    qualified: z.boolean(),
  }).strict(),
  resources: z.array(cloudConnectorResourceClientSchema),
  writeCounts: z.object({
    prepared: z.number().int().nonnegative(),
    approved: z.number().int().nonnegative(),
    submitted: z.number().int().nonnegative(),
    settled: z.number().int().nonnegative(),
    uncertain: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    rejected: z.number().int().nonnegative(),
    expired: z.number().int().nonnegative(),
    cancelled: z.number().int().nonnegative(),
  }).strict(),
  disabledCapabilities: z.array(cloudConnectorDisableStateClientSchema),
  activeEmployeeGrants: z.object({
    employeeId: z.string().min(1),
    employeeName: z.string().min(1).nullable(),
    revisionId: z.string().min(1),
    generation: z.number().int().nonnegative(),
    private: z.array(z.object({
      resourceId: z.string().min(1),
      connectorKind: z.literal('feishu_base'),
      readRecord: z.boolean(),
      updateField: z.boolean(),
    }).strict()),
    group: z.array(z.object({
      resourceId: z.string().min(1),
      connectorKind: z.literal('feishu_base'),
      readRecord: z.boolean(),
      updateField: z.boolean(),
    }).strict()),
  }).strict().nullable().optional(),
}).strict()

/** Strict response schema for `/v1/admin/connectors/capabilities/disable`. */
export const disableConnectorCapabilityResultClientSchema = z.object({
  disabled: cloudConnectorDisableStateClientSchema,
  connectorAuthSeq: z.number().int().nonnegative(),
  idempotentReplay: z.boolean(),
}).strict()

/** Client-safe Phase D readiness snapshot. */
export type CloudPhaseDReadinessClient = z.infer<typeof cloudPhaseDReadinessClientSchema>

/** Browser-safe strictly projected preview of one enrolled Feishu Base record. */
export const cloudConnectorPreviewClientSchema = z.object({
  resourceId: z.string().min(1),
  label: z.string().min(1),
  recordId: z.string().min(1),
  projectedFields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
  recordDigest: z.string().regex(/^[0-9a-f]{64}$/),
  providerRequestId: z.string().min(1).nullable(),
}).strict()

/** Client-safe record preview response. */
export type CloudConnectorPreviewClient = z.infer<typeof cloudConnectorPreviewClientSchema>

/** Browser-safe schema for a durable controlled business write intent. */
export const cloudConnectorWriteStateClientSchema = z.enum([
  'prepared',
  'approved',
  'submitted',
  'settled',
  'uncertain',
  'failed',
  'rejected',
  'expired',
  'cancelled',
])

/** Browser-safe schema for a durable connector write record. */
export const cloudConnectorWriteClientSchema = z.object({
  writeId: z.uuid(),
  clientRequestId: z.string().min(1),
  bindingDigest: z.string().regex(/^[0-9a-f]{64}$/),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  resourceId: z.string().min(1),
  connectorKind: z.literal('feishu_base'),
  operation: z.literal('feishu_base_record_update'),
  feishuAppId: z.string().min(1),
  feishuTenantKey: z.string().min(1),
  appToken: z.string().min(1),
  tableId: z.string().min(1),
  recordId: z.string().min(1),
  fieldId: z.string().min(1),
  fieldName: z.string().min(1),
  proposedValue: z.string(),
  proposedValueSha256: z.string().regex(/^[0-9a-f]{64}$/),
  reason: z.string().nullable(),
  taskId: z.string().nullable(),
  deliveryKey: z.string().nullable(),
  revisionId: z.string().nullable(),
  generation: z.number().int().nonnegative().nullable(),
  employeeId: z.string().nullable(),
  audience: z.enum(['private', 'group']),
  requesterMemberId: z.string().min(1),
  requesterPersonKey: z.string().min(1),
  requesterFeishuOpenId: z.string().min(1),
  preview: z.object({
    projectedFields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).nullable(),
    currentFieldValue: z.string().nullable(),
    proposedFieldValue: z.string(),
    previewReadStatus: z.enum(['captured', 'write_only_no_read_preview', 'read_unavailable']),
    recordDigest: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
    previewedAt: z.iso.datetime(),
  }).strict(),
  state: cloudConnectorWriteStateClientSchema,
  expiresAt: z.iso.datetime(),
  approval: z.object({
    decision: z.literal('approve'),
    bindingDigest: z.string().regex(/^[0-9a-f]{64}$/),
    writeId: z.uuid(),
    resourceId: z.string().min(1),
    operation: z.literal('feishu_base_record_update'),
    feishuAppId: z.string().min(1),
    feishuTenantKey: z.string().min(1),
    appToken: z.string().min(1),
    tableId: z.string().min(1),
    recordId: z.string().min(1),
    fieldId: z.string().min(1),
    fieldName: z.string().min(1),
    proposedValueSha256: z.string().regex(/^[0-9a-f]{64}$/),
    audience: z.enum(['private', 'group']),
    approvedByMemberId: z.string().min(1),
    approvedByPersonKey: z.string().min(1),
    approvedByDeviceId: z.string().min(1),
    surface: z.literal('desktop_broker'),
    approvedAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
  }).strict().nullable(),
  rejectedByMemberId: z.string().nullable(),
  rejectedAt: z.iso.datetime().nullable(),
  decisionReason: z.string().nullable(),
  providerSupportsIdempotency: z.literal(false),
  dispatchAttemptCount: z.number().int().nonnegative(),
  lastDispatchId: z.string().nullable(),
  dispatchedAt: z.iso.datetime().nullable(),
  settledAt: z.iso.datetime().nullable(),
  observedWrittenValue: z.string().nullable(),
  providerRequestId: z.string().nullable(),
  lastErrorCode: z.string().nullable(),
  lastErrorMessage: z.string().nullable(),
  reconciliation: z.object({
    outcome: z.enum(['confirmed_applied', 'confirmed_not_applied_cancel', 'confirmed_not_applied_retry']),
    reconciledByMemberId: z.string().min(1),
    reconciledByPersonKey: z.string().min(1),
    reconciledByDeviceId: z.string().min(1),
    reconciledAt: z.iso.datetime(),
    reason: z.string().min(1),
    observedValueSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  }).strict().nullable(),
  reconciledRetryCount: z.number().int().nonnegative(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
}).strict()

/** Client-safe durable connector write record. */
export type CloudConnectorWriteClient = z.infer<typeof cloudConnectorWriteClientSchema>

/** Input accepted when preparing a new controlled single-field business write from Desktop. */
export const cloudConnectorWritePrepareInputSchema = z.object({
  resourceId: z.string().trim().min(1).max(128),
  proposedValue: z.string().max(1024),
  reason: z.string().trim().max(512).optional(),
  clientRequestId: z.string().trim().min(1).max(128).optional(),
  audience: z.enum(['private', 'group']).optional(),
}).strict()

/** Input for preparing a controlled connector write. */
export type CloudConnectorWritePrepareInput = z.infer<typeof cloudConnectorWritePrepareInputSchema>

/** Input for preparing a signed single-use native broker confirmation context for a connector write. */
export const cloudConnectorWriteBrokerPrepareInputSchema = z.object({
  writeId: z.uuid(),
  action: z.enum(['approve', 'reject', 'reconcile']),
}).strict()

/** Input for preparing native broker confirmation for a connector write. */
export type CloudConnectorWriteBrokerPrepareInput = z.infer<typeof cloudConnectorWriteBrokerPrepareInputSchema>

/** Pinned native broker context handed to `broker.confirmConnectorWrite` (zero raw bearer token or private key). */
export const cloudConnectorWriteBrokerContextSchema = z.object({
  record: cloudConnectorWriteClientSchema,
  organizationName: z.string().min(1),
  endpointUrl: residentAdminEndpointUrlClientSchema,
  caCertPem: z.string().min(1),
  serverCertSha256: residentAdminSha256ClientSchema,
  actionProof: z.object({
    deviceId: z.string().min(1),
    challengeId: z.uuid(),
    signatureBase64: z.string().min(16),
    expiresAt: z.iso.datetime(),
  }).strict(),
}).strict()

/** Client-safe native broker context for confirming connector write decisions or reconciliation. */
export type CloudConnectorWriteBrokerContext = z.infer<typeof cloudConnectorWriteBrokerContextSchema>

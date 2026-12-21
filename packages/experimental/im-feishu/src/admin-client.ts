/**
 * Authenticated TLS 1.3 HTTPS client for the Desktop Host to enroll with and
 * administer a Linux resident service.
 *
 * Enforces TLS 1.3, verified CA PEM and/or pinned leaf certificate SHA-256 fingerprint,
 * and protocol negotiation BEFORE transmitting any bootstrap secret.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/admin-client
 */

import { request as httpsRequest, type RequestOptions } from 'node:https'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { checkServerIdentity } from 'node:tls'
import { z } from 'zod'
import {
  cloudProjectActivityRecordSchema,
  cloudProjectAssetRecordSchema,
  cloudProjectAssetUploadRecordSchema,
  cloudProjectAssignmentRecordSchema,
  cloudProjectPlanItemSchema,
  cloudProjectRenewedApprovalRecordSchema,
  type ApprovedStandingTeamTemplate,
  type CloudProjectActivityRecord,
  type CloudProjectAssetRecord,
  type CloudProjectAssetUploadRecord,
  type CloudProjectAssignmentRecord,
  type CloudProjectPlanItem,
  type CloudProjectRenewedApprovalRecord,
  type JoinedCloudProjectSummary,
  type PlanMutationOp,
} from './cloud-project-workspace.ts'
import {
  handoffAuditEntrySchema,
  handoffExportPackageSchema,
  type DisclosureMetadata,
  type HandoffAuditEntry,
  type HandoffCitationItem,
  type HandoffDeliverableItem,
  type HandoffExportPackage,
} from './cloud-disclosure-handoff.ts'
import type {
  AuthorizedProjectKbReadResult,
  AuthorizedProjectKbRetrieveResult,
} from './project-kb-worker.ts'
import {
  capabilityDisableStateSchema,
  cloudPhaseCReadinessSchema,
  cloudPhaseDReadinessSchema,
  cloudProjectWorkspaceReadinessSchema,
  cloudReleaseValidationReportSchema,
  cloudWebReadinessSnapshotSchema,
  linuxCapabilityInventorySchema,
  negotiateCloudPublishProtocol,
  optionalProjectToolSchema,
  optionalWebCapabilitySchema,
  projectCapabilityDisableStateSchema,
  SUPPORTED_CLOUD_PUBLISH_PROTOCOL_VERSIONS,
  type CapabilityAudience,
  type CloudAudiencePerson,
  type CloudPhaseCReadinessSnapshot,
  type CloudPhaseDReadinessSnapshot,
  type CloudProjectWorkspaceReadinessSnapshot,
  type CloudReleaseManifest,
  type CloudReleaseValidationReport,
  type LinuxCapabilityInventory,
  type OptionalProjectTool,
  type OptionalWebCapability,
} from './cloud-release.ts'
import {
  cloudConnectorAuditEntrySchema,
  cloudConnectorResourceSchema,
  cloudConnectorWriteRecordSchema,
  connectorCapabilityDisableStateSchema,
  type CloudConnectorAuditEntry,
  type CloudConnectorReconcileOutcome,
  type CloudConnectorResourceRecord,
  type CloudConnectorWriteRecord,
  type CloudConnectorWriteState,
  type ConnectorActionProof,
  type ConnectorCapabilityDisableState,
  type ConnectorOperation,
  type EnrollFeishuBaseResourceInput,
} from './cloud-connector-service.ts'
import {
  activeDeploymentStateSchema,
  boundFeishuGroupRouteSchema,
  type FeishuGroupRecipientPolicy,
  cloudAuditLogEntrySchema,
  cloudFeishuListenerSnapshotSchema,
  deploymentRevisionRecordSchema,
  feishuParticipantGrantRecordSchema,
  projectManagerRecordSchema,
  projectPublishedTargetRecordSchema,
  redactedGroupBindingChallengeSchema,
  redactedParticipantChallengeSchema,
  type ActiveDeploymentState,
  type BoundFeishuGroupRoute,
  type CloudAuditLogEntry,
  type CloudFeishuListenerSnapshot,
  type DeploymentRevisionRecord,
  type FeishuParticipantGrantRecord,
  type IngressNotificationDeliveryResult,
  type ProjectManagerRecord,
  type ProjectPublishedTargetRecord,
  type ProjectPublishedTargetView,
  type RedactedGroupBindingChallenge,
  type RedactedParticipantChallenge,
} from './cloud-deployment-store.ts'
import {
  publicCloudClarificationViewSchema,
  type CloudClarificationState,
  type PublicCloudClarificationView,
} from './cloud-clarification-store.ts'
import {
  cloudScheduleOccurrenceRecordSchema,
  cloudScheduleRecordSchema,
  publicProjectAgentIdentityViewSchema,
  tenantScheduleCeilingsSchema,
  type CloudScheduleOccurrenceRecord,
  type CloudScheduleRecord,
  type CloudScheduleState,
  type CreateCloudScheduleInput,
  type CreateProjectScheduleInput,
  type ProjectIdentityLifecycleMutationInput,
  type ProjectScheduleActionKind,
  type ProjectScheduleActionProof,
  type ProvisionProjectIdentityInput,
  type PublicProjectAgentIdentityView,
  type ReconcileCloudScheduleOccurrenceInput,
  type RenewProjectIdentityInput,
  type RotateProjectIdentityInput,
  type TenantScheduleCeilingsRecord,
  type UpdateCloudScheduleInput,
  type UpdateProjectScheduleInput,
  type UpdateTenantScheduleCeilingsInput,
} from './cloud-schedule-service.ts'
import {
  boundDingTalkGroupRouteSchema,
  cloudDingTalkRouteConfigSchema,
  dingTalkParticipantGrantRecordSchema,
  redactedDingTalkGroupChallengeSchema,
  redactedDingTalkParticipantChallengeSchema,
  type BoundDingTalkGroupRoute,
  type CloudDingTalkRouteConfig,
  type ConfigureCloudDingTalkRouteInput,
  type DingTalkGroupRecipientPolicy,
  type DingTalkParticipantGrantRecord,
  type RedactedDingTalkGroupChallenge,
  type RedactedDingTalkParticipantChallenge,
} from './cloud-dingtalk-store.ts'
import {
  artifactKindSchema,
  publicArtifactVersionViewSchema,
  publicTaskAttachmentViewSchema,
  type ArtifactDownloadChunkResult,
  type PublicArtifactVersionView,
} from './cloud-artifact-store.ts'
import {
  cloudProjectPublicationRecordSchema,
  type AuthorizedCloudTaskView,
  type CloudProjectPublicationRecord,
  type DecideProjectPublicationInput,
  type IssueProjectPublicationChallengeInput,
  type ProjectPublicationActionChallenge,
  type ProjectPublicationActionProof,
  type ProjectPublicationState,
  type ReconcileProjectPublicationInput,
  type SubmitProjectPublicationInput,
} from './cloud-project-publication.ts'

import {
  orgMemberRecordSchema,
  pendingDeviceEnrollmentRecordSchema,
  publicationAudienceScopeSchema,
  publicationRequestRecordSchema,
  redactedOrgDeviceSchema,
  redactedOrgInvitationSchema,
  type OrgMemberRecord,
  type PendingDeviceEnrollmentRecord,
  type PublicationAudienceScope,
  type PublicationRequestRecord,
  type RedactedOrgDevice,
  type RedactedOrgInvitation,
} from './cloud-org-schema.ts'
import type { VerifiedPerson } from './person-identity.ts'
import {
  participantRoomEndpointUrlSchema,
  sha256FingerprintSchema,
} from './participant-room-client.ts'

const authorizedCloudTaskViewSchema = z.object({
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
  attachments: z.array(publicTaskAttachmentViewSchema),
  artifacts: z.array(publicArtifactVersionViewSchema),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  completedAt: z.iso.datetime().nullable(),
}).strict()

const artifactDownloadChunkSchema = z.object({
  taskId: z.string().min(1),
  artifactId: z.uuid(),
  version: z.number().int().positive(),
  versionLabel: z.string().min(1),
  kind: artifactKindSchema,
  title: z.string().min(1),
  fileName: z.string().min(1),
  mimeType: z.string().min(1),
  totalBytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  offset: z.number().int().nonnegative(),
  chunkBytes: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative(),
  done: z.boolean(),
  chunkSha256: z.string().regex(/^[0-9a-f]{64}$/),
  dataBase64: z.string(),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  revisionId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  snapshotVersion: z.string().min(1),
  sourceRefs: z.array(z.string().min(1)),
  sourceAudienceScope: publicationAudienceScopeSchema.optional(),
}).strict()

const projectPublicationViewerSchema = cloudProjectPublicationRecordSchema.extend({
  viewerRole: z.enum(['manager', 'requester', 'both']),
}).strict()

const MAX_ADMIN_RESPONSE_BYTES = 4 * 1024 * 1024

/** Validated TLS 1.3 client configuration targeting the Linux resident administration listener. */
export const residentAdminRemoteConfigSchema = z.object({
  endpointUrl: participantRoomEndpointUrlSchema,
  /** Explicit PEM CA or self-signed server certificate trusted for this Linux admin endpoint. */
  caCertPem: z.string().min(1).optional(),
  /** Exact 64-char SHA-256 hex fingerprint pinned against the admin server leaf certificate. */
  serverCertSha256: sha256FingerprintSchema.optional(),
  /** Optional mTLS client certificate PEM. */
  clientCertPem: z.string().min(1).optional(),
  /** Optional mTLS client private key PEM. */
  clientKeyPem: z.string().min(1).optional(),
  timeoutMs: z.number().int().positive().max(60_000).default(15_000),
  chatTimeoutMs: z.number().int().positive().max(600_000).default(180_000),
}).strict().refine(
  config => (config.clientCertPem === undefined) === (config.clientKeyPem === undefined),
  'clientCertPem and clientKeyPem must be supplied together',
)

/** Raw configuration input for `RemoteResidentAdminClient`. */
export type ResidentAdminRemoteRawConfig = z.input<typeof residentAdminRemoteConfigSchema>

/** Resolved configuration for `RemoteResidentAdminClient`. */
export type ResidentAdminRemoteConfig = z.output<typeof residentAdminRemoteConfigSchema>

/** Typed error returned when the Linux admin TLS endpoint rejects a request or fails verification. */
export class ResidentAdminClientError extends Error {
  /**
   * @param statusCode - HTTP status code (0 for TLS/network/pinning failures before HTTP response).
   * @param code - Closed server or transport error code.
   * @param message - Safe diagnostic message.
   * @param body - Optional parsed server error payload (e.g. validation report or current active revision).
   */
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly body?: Readonly<Record<string, unknown>>,
  ) {
    super(message)
    this.name = 'ResidentAdminClientError'
  }
}

/** Result of probing public non-secret web provider readiness. */
export const publicWebReadinessResponseSchema = z.object({
  version: z.literal(1),
  tenantId: z.string().min(1),
  webReadiness: cloudWebReadinessSnapshotSchema,
}).strict()

/** Parsed response from `POST /v1/admin/capabilities/readiness`. */
export type PublicWebReadinessResponse = z.output<typeof publicWebReadinessResponseSchema>

const audienceEffectiveCapabilitySummarySchema = z.object({
  requested: z.array(optionalWebCapabilitySchema),
  effective: z.array(optionalWebCapabilitySchema),
  masked: z.array(optionalWebCapabilitySchema),
  unavailable: z.array(optionalWebCapabilitySchema),
  restoreRequested: z.array(optionalWebCapabilitySchema),
}).strict()

const audienceEffectiveProjectCapabilitySummarySchema = z.object({
  requested: z.array(optionalProjectToolSchema),
  effective: z.array(optionalProjectToolSchema),
  masked: z.array(optionalProjectToolSchema),
  unavailable: z.array(optionalProjectToolSchema),
  restoreRequested: z.array(optionalProjectToolSchema),
}).strict()

/** Result of querying authenticated live capability readiness, effective grants, and disablements. */
export const cloudCapabilityStatusResponseSchema = z.object({
  version: z.literal(1),
  tenantId: z.string().min(1),
  authorizationSeq: z.number().int().nonnegative(),
  membershipAuthSeq: z.number().int().nonnegative().optional(),
  webReadiness: cloudWebReadinessSnapshotSchema,
  projectReadiness: cloudProjectWorkspaceReadinessSchema.nullable().optional(),
  activeRevision: z.object({
    revisionId: z.string().min(1),
    generation: z.number().int().nonnegative(),
    sourceKind: z.enum(['employee', 'standing_team', 'workflow']).nullable(),
    workflowTarget: z.object({
      workflowId: z.string().min(1),
      workflowVersion: z.string().min(1),
    }).strict().nullable().optional(),
    targetId: z.string().min(1).nullable(),
    targetName: z.string().min(1).nullable(),
    approvedAtSeq: z.number().int().nonnegative().nullable(),
    audienceScope: publicationAudienceScopeSchema.nullable(),
    effectiveCapabilities: z.object({
      private: audienceEffectiveCapabilitySummarySchema,
      group: audienceEffectiveCapabilitySummarySchema,
    }).strict(),
    effectiveProjectCapabilities: z.object({
      private: audienceEffectiveProjectCapabilitySummarySchema,
      group: audienceEffectiveProjectCapabilitySummarySchema,
    }).strict().optional(),
  }).strict(),
  disabledCapabilities: z.array(capabilityDisableStateSchema),
  disabledProjectCapabilities: z.array(projectCapabilityDisableStateSchema).optional(),
}).strict()

/** Parsed response from `POST /v1/org/capabilities/status` or `/v1/admin/capabilities/status`. */
export type CloudCapabilityStatusResponse = z.output<typeof cloudCapabilityStatusResponseSchema>

/** Result of immediately disabling one employee project capability for a project and audience. */
export const disableProjectCapabilityResponseSchema = z.object({
  alreadyApplied: z.boolean(),
  idempotentReplay: z.boolean(),
  authorizationSeq: z.number().int().nonnegative(),
  record: projectCapabilityDisableStateSchema,
}).strict()

/** Parsed response from `POST /v1/admin/deployments/project-capabilities/disable`. */
export type DisableProjectCapabilityResponse = z.output<typeof disableProjectCapabilityResponseSchema>

/** Result of immediately disabling one employee web capability for an audience. */
export const disableEmployeeCapabilityResponseSchema = z.object({
  alreadyApplied: z.boolean(),
  idempotentReplay: z.boolean(),
  authorizationSeq: z.number().int().nonnegative(),
  record: capabilityDisableStateSchema,
}).strict()

/** Parsed response from `POST /v1/admin/deployments/capabilities/disable`. */
export type DisableEmployeeCapabilityResponse = z.output<typeof disableEmployeeCapabilityResponseSchema>

/** Result of inspecting Linux resident service status over the admin API. */
export interface ResidentAdminInspectSnapshot {
  readonly tenantId: string
  readonly capabilities: LinuxCapabilityInventory
  readonly active: ActiveDeploymentState
  readonly revisions: readonly DeploymentRevisionRecord[]
  readonly routes: readonly BoundFeishuGroupRoute[]
  readonly activeChallenges: readonly RedactedGroupBindingChallenge[]
  readonly feishuListener: CloudFeishuListenerSnapshot
  readonly participants?: readonly FeishuParticipantGrantRecord[] | undefined
  readonly participantChallenges?: readonly RedactedParticipantChallenge[] | undefined
  readonly auditLog: readonly CloudAuditLogEntry[]
}

/**
 * Authenticated TLS 1.3 client targeting the Linux tenant's `ResidentAdminTlsServer`.
 */
export class RemoteResidentAdminClient {
  private readonly config: ResidentAdminRemoteConfig
  private readonly baseUrl: URL

  /**
   * @param rawConfig - Pinned HTTPS endpoint and TLS verification settings.
   */
  constructor(rawConfig: ResidentAdminRemoteRawConfig) {
    this.config = residentAdminRemoteConfigSchema.parse(rawConfig)
    this.baseUrl = new URL(this.config.endpointUrl)
  }

  /**
   * Probe the server over pinned TLS 1.3 and negotiate protocol versions and capabilities
   * BEFORE transmitting any bootstrap secret.
   *
   * @param clientProtocolVersions - Supported client protocol versions; defaults to this build's versions.
   * @returns Negotiated protocol version and validated Linux capability inventory.
   */
  async probeCapabilities(
    clientProtocolVersions: readonly number[] = SUPPORTED_CLOUD_PUBLISH_PROTOCOL_VERSIONS,
  ): Promise<{
    readonly protocolVersion: number
    readonly capabilities: LinuxCapabilityInventory
    readonly organizationName: string
    readonly serviceInstanceId?: string
  }> {
    const response = await this.postJson('/v1/admin/capabilities', {}, undefined)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Capability probe rejected')
    }
    const rawCapabilities = isRecord(response.body) ? response.body.capabilities : undefined
    const capabilities = linuxCapabilityInventorySchema.parse(rawCapabilities)
    const organizationName = isRecord(response.body) && typeof response.body.organizationName === 'string'
      ? response.body.organizationName
      : capabilities.tenantId
    const negotiated = negotiateCloudPublishProtocol(clientProtocolVersions, capabilities.protocolVersions)
    if (!negotiated.ok) {
      throw new ResidentAdminClientError(426, negotiated.code, negotiated.message, {
        remediation: negotiated.remediation,
      })
    }
    const instanceId = isRecord(response.body) ? z.uuid().safeParse(response.body.serviceInstanceId) : undefined
    return { protocolVersion: negotiated.protocolVersion, capabilities, organizationName,
      ...(instanceId?.success ? { serviceInstanceId: instanceId.data } : {}) }
  }

  /**
   * Probe non-secret web search/fetch runtime readiness without transmitting credentials.
   * Returns `null` when speaking to an older Linux resident service that predates the endpoint.
   *
   * @returns Parsed public web readiness response, or `null` when unsupported (`HTTP 404`).
   */
  async probeWebReadiness(): Promise<PublicWebReadinessResponse | null> {
    const response = await this.postJson('/v1/admin/capabilities/readiness', {}, undefined)
    if (response.statusCode === 404) return null
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Web capability readiness probe rejected')
    }
    return publicWebReadinessResponseSchema.parse(response.body)
  }

  /**
   * Query live web capability readiness, active revision effective grants, monotonic
   * authorization sequence, and active disablements using an enrolled device token.
   * Returns `null` when speaking to an older Linux resident service (`HTTP 404`).
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param options - Optional negotiated wire projection flags (only set `includeWorkflowDetails` for v4 servers).
   * @returns Parsed capability status payload, or `null` when unsupported.
   */
  async getCapabilityStatus(
    deviceToken: string,
    options?: {
      readonly includeWorkflowDetails?: boolean | undefined
      readonly includeProjectDetails?: boolean | undefined
    },
  ): Promise<CloudCapabilityStatusResponse | null> {
    const body = {
      ...(options?.includeWorkflowDetails === true ? { includeWorkflowDetails: true } : {}),
      ...(options?.includeProjectDetails === true ? { includeProjectDetails: true } : {}),
    }
    const response = await this.postJson('/v1/org/capabilities/status', body, `Bearer ${deviceToken}`)
    if (response.statusCode === 404) return null
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Reading organization capability status failed')
    }
    return cloudCapabilityStatusResponseSchema.parse(response.body)
  }

  /**
   * Query live web capability readiness, active revision effective grants, monotonic
   * authorization sequence, and active disablements using an admin session or admin token.
   * Returns `null` when speaking to an older Linux resident service (`HTTP 404`).
   *
   * @param adminToken - Active SSH-verified admin session token or tenant admin token.
   * @param options - Optional negotiated wire projection flags.
   * @returns Parsed capability status payload, or `null` when unsupported.
   */
  async getAdminCapabilityStatus(
    adminToken: string,
    options?: {
      readonly includeWorkflowDetails?: boolean | undefined
      readonly includeProjectDetails?: boolean | undefined
    },
  ): Promise<CloudCapabilityStatusResponse | null> {
    const body = {
      ...(options?.includeWorkflowDetails === true ? { includeWorkflowDetails: true } : {}),
      ...(options?.includeProjectDetails === true ? { includeProjectDetails: true } : {}),
    }
    const response = await this.postJson('/v1/admin/capabilities/status', body, `Bearer ${adminToken}`)
    if (response.statusCode === 404) return null
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Reading admin capability status failed')
    }
    return cloudCapabilityStatusResponseSchema.parse(response.body)
  }

  /**
   * Immediately disable one manifest v6 project workspace capability for an employee, project, and audience.
   *
   * @param adminSessionToken - Active SSH-verified HTTPS administration session token.
   * @param input - Employee ID, project code, capability, audience, expected sequence, and idempotent operation ID.
   * @returns Recorded disablement state, idempotency flags, and resulting authorization sequence.
   */
  async disableProjectCapability(adminSessionToken: string, input: {
    readonly employeeId: string
    readonly projectCode: string
    readonly capability: OptionalProjectTool
    readonly audience: CapabilityAudience
    readonly expectedAuthorizationSeq: number
    readonly operationId: string
    readonly reason?: string | undefined
  }): Promise<DisableProjectCapabilityResponse> {
    const response = await this.postJson(
      '/v1/admin/deployments/project-capabilities/disable',
      input,
      `Bearer ${adminSessionToken}`,
    )
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Disabling project capability failed')
    }
    return disableProjectCapabilityResponseSchema.parse(response.body)
  }

  /**
   * Designate or revoke an explicit project manager for a project (strictly separate from host admins).
   *
   * @param adminSessionToken - Active SSH-verified HTTPS administration session token.
   * @param input - Project code, member ID, active/revoked status, and optional reason.
   * @returns Updated project manager record.
   */
  async setProjectManager(adminSessionToken: string, input: {
    readonly projectCode: string
    readonly memberId: string
    readonly status: 'active' | 'revoked'
    readonly reason?: string | undefined
  }): Promise<ProjectManagerRecord> {
    const response = await this.postJson('/v1/admin/projects/managers/set', input, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Updating designated project manager failed')
    }
    return z.object({ manager: projectManagerRecordSchema }).strict().parse(response.body).manager
  }

  /**
   * List designated project managers visible to an enrolled organization member device.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param projectCode - Optional project code filter.
   * @returns Designated project manager records.
   */
  async listProjectManagers(deviceToken: string, projectCode?: string): Promise<readonly ProjectManagerRecord[]> {
    const response = await this.postJson(
      '/v1/org/projects/managers/list',
      projectCode !== undefined ? { projectCode } : {},
      `Bearer ${deviceToken}`,
    )
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Listing project managers failed')
    }
    return z.object({ managers: z.array(projectManagerRecordSchema) }).strict().parse(response.body).managers
  }

  /**
   * Fetch non-secret P1 project workspace readiness from the Linux resident service.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @returns Validated project workspace readiness snapshot, or `null` when unsupported (`HTTP 404`/`503`).
   */
  async getProjectCapabilities(deviceToken: string): Promise<CloudProjectWorkspaceReadinessSnapshot | null> {
    const response = await this.postJson('/v1/org/projects/capabilities', {}, `Bearer ${deviceToken}`)
    if (response.statusCode === 404 || response.statusCode === 503) return null
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Reading project workspace capabilities failed')
    }
    return cloudProjectWorkspaceReadinessSchema.parse(response.body)
  }

  /**
   * Query the authoritative Linux Project Hub Plan board for a project.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param input - Project code and optional status/assignee filter.
   * @returns Current Plan revision and visible items.
   */
  async queryProjectPlan(deviceToken: string, input: {
    readonly projectCode: string
    readonly status?: CloudProjectPlanItem['status'] | undefined
    readonly assigneeId?: string | undefined
  }): Promise<{
    readonly projectCode: string
    readonly revision: number
    readonly items: readonly CloudProjectPlanItem[]
    readonly updatedAt: string | null
  }> {
    const response = await this.postJson('/v1/org/projects/plan/query', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Querying project plan failed')
    }
    return z.object({
      projectCode: z.string().min(1),
      revision: z.number().int().nonnegative(),
      items: z.array(cloudProjectPlanItemSchema),
      updatedAt: z.iso.datetime().nullable(),
    }).strict().parse(response.body)
  }

  /**
   * Apply transactional Plan mutations guarded by `expectedRevision` and idempotent `operationId`.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param input - Project code, expected revision, operation ID, and mutation list.
   * @returns Updated Plan state and idempotency flag.
   */
  async mutateProjectPlan(deviceToken: string, input: {
    readonly projectCode: string
    readonly expectedRevision: number
    readonly operationId: string
    readonly operations: readonly PlanMutationOp[]
  }): Promise<{
    readonly projectCode: string
    readonly revision: number
    readonly items: readonly CloudProjectPlanItem[]
    readonly idempotentReplay: boolean
    readonly updatedAt: string
  }> {
    const response = await this.postJson('/v1/org/projects/plan/mutate', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Mutating project plan failed')
    }
    return z.object({
      projectCode: z.string().min(1),
      revision: z.number().int().nonnegative(),
      items: z.array(cloudProjectPlanItemSchema),
      idempotentReplay: z.boolean(),
      updatedAt: z.iso.datetime(),
    }).strict().parse(response.body)
  }

  /**
   * List per-project Activity events visible to the enrolled caller.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param input - Project code and optional limit/pagination/own-private flags.
   * @returns Filtered activity events ordered newest-first.
   */
  async listProjectActivity(deviceToken: string, input: {
    readonly projectCode: string
    readonly limit?: number | undefined
    readonly beforeSeq?: number | undefined
    readonly includeOwnPrivate?: boolean | undefined
  }): Promise<readonly CloudProjectActivityRecord[]> {
    const response = await this.postJson('/v1/org/projects/activity/list', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Listing project activity failed')
    }
    return z.object({ events: z.array(cloudProjectActivityRecordSchema) }).strict().parse(response.body).events
  }

  /**
   * List immutable vault assets for a project.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param input - Project code and optional `includeRemoved` flag.
   * @returns Visible vault asset records.
   */
  async listProjectAssets(deviceToken: string, input: {
    readonly projectCode: string
    readonly includeRemoved?: boolean | undefined
  }): Promise<readonly CloudProjectAssetRecord[]> {
    const response = await this.postJson('/v1/org/projects/assets/list', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Listing project assets failed')
    }
    return z.object({ assets: z.array(cloudProjectAssetRecordSchema) }).strict().parse(response.body).assets
  }

  /**
   * Start a resumable chunked upload into a project's immutable vault.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param input - Target asset path, expected byte length, SHA-256, `expectedBaseDigest`, and disclosure metadata.
   * @returns Created upload staging record.
   */
  async beginProjectAssetUpload(deviceToken: string, input: {
    readonly projectCode: string
    readonly relativePath: string
    readonly mediaType: string
    readonly expectedByteLength: number
    readonly expectedSha256: string
    readonly expectedBaseDigest: string | null
    readonly destinationAudienceScope?: PublicationAudienceScope | undefined
    readonly disclosure?: Partial<DisclosureMetadata> | undefined
  }): Promise<CloudProjectAssetUploadRecord> {
    if (
      input.disclosure?.origin === 'personal_connector'
      || input.disclosure?.containsPersonalConnectorOutput === true
    ) {
      throw new ResidentAdminClientError(
        403,
        'PERSONAL_CONNECTOR_OUTPUT_BLOCKED',
        'Personal-connector output cannot cross \'project_asset_push\' and was blocked locally before transfer',
      )
    }
    const response = await this.postJson('/v1/org/projects/assets/upload/begin', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Starting project asset upload failed')
    }
    return z.object({ upload: cloudProjectAssetUploadRecordSchema }).strict().parse(response.body).upload
  }

  /**
   * Upload or resume one bounded chunk for an in-progress vault upload.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param input - Project code, upload ID, byte offset, and base64 chunk bytes.
   * @returns Updated upload progress record.
   */
  async uploadProjectAssetChunk(deviceToken: string, input: {
    readonly projectCode: string
    readonly uploadId: string
    readonly offset: number
    readonly dataBase64: string
  }): Promise<CloudProjectAssetUploadRecord> {
    const response = await this.postJson('/v1/org/projects/assets/upload/chunk', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Uploading project asset chunk failed')
    }
    return z.object({ upload: cloudProjectAssetUploadRecordSchema }).strict().parse(response.body).upload
  }

  /**
   * Atomically commit a completed chunked vault upload via `expectedBaseDigest` CAS.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param input - Project code, upload ID, `expectedBaseDigest`, and idempotent `operationId`.
   * @returns Committed immutable asset record, replay flag, and KB indexing flag.
   */
  async commitProjectAssetUpload(deviceToken: string, input: {
    readonly projectCode: string
    readonly uploadId: string
    readonly expectedBaseDigest: string | null
    readonly operationId: string
  }): Promise<{
    readonly asset: CloudProjectAssetRecord
    readonly idempotentReplay: boolean
    readonly kbIndexed: boolean
  }> {
    const response = await this.postJson('/v1/org/projects/assets/upload/commit', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Committing project asset upload failed')
    }
    return z.object({
      asset: cloudProjectAssetRecordSchema,
      idempotentReplay: z.boolean(),
      kbIndexed: z.boolean(),
    }).strict().parse(response.body)
  }

  /**
   * Download one chunk of an immutable project vault asset.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param input - Project code, asset path, optional version SHA-256, byte offset, and chunk length.
   * @returns Base64 chunk payload, full SHA-256, total size, next offset, and EOF flag.
   */
  async downloadProjectAssetChunk(deviceToken: string, input: {
    readonly projectCode: string
    readonly relativePath: string
    readonly versionDigest?: string | undefined
    readonly offset: number
    readonly length?: number | undefined
  }): Promise<{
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
    const response = await this.postJson('/v1/org/projects/assets/download/chunk', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Downloading project asset chunk failed')
    }
    const parsed = z.object({
      projectCode: z.string().min(1),
      relativePath: z.string().min(1),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      mediaType: z.string().min(1),
      sourceAudienceScope: publicationAudienceScopeSchema.optional(),
      offset: z.number().int().nonnegative(),
      totalBytes: z.number().int().nonnegative(),
      dataBase64: z.string(),
      nextOffset: z.number().int().nonnegative(),
      eof: z.boolean(),
    }).strict().parse(response.body)
    return {
      ...parsed,
      sourceAudienceScope: parsed.sourceAudienceScope ?? 'project_members',
    }
  }

  /**
   * Download an immutable project vault asset in chunks into `destPath`, verifying full SHA-256
   * before atomic rename and immediately discarding any incomplete temporary file on mid-download
   * revocation or verification failure.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param input - Project code, asset path, local destination path, optional version digest & chunk size.
   * @returns Verified downloaded file path, byte length, SHA-256 digest, and authoritative vault `sourceAudienceScope`.
   */
  async downloadProjectAssetToLocal(deviceToken: string, input: {
    readonly projectCode: string
    readonly relativePath: string
    readonly destPath: string
    readonly versionDigest?: string | undefined
    readonly chunkBytes?: number | undefined
    readonly onAfterChunk?: (chunkIndex: number) => Promise<void> | void
  }): Promise<{
    readonly destPath: string
    readonly byteLength: number
    readonly sha256: string
    readonly sourceAudienceScope: PublicationAudienceScope
  }> {
    const dir = dirname(input.destPath)
    await mkdir(dir, { recursive: true })
    const tmpPath = `${input.destPath}.part-${randomUUID().slice(0, 8)}`
    const chunks: Buffer[] = []
    let expectedSha256 = ''
    let resolvedAudienceScope: PublicationAudienceScope = 'project_members'
    let offset = 0
    let chunkIndex = 0
    try {
      while (true) {
        const chunk = await this.downloadProjectAssetChunk(deviceToken, {
          projectCode: input.projectCode,
          relativePath: input.relativePath,
          ...(input.versionDigest !== undefined ? { versionDigest: input.versionDigest } : {}),
          offset,
          ...(input.chunkBytes !== undefined ? { length: input.chunkBytes } : {}),
        })
        if (expectedSha256 === '') {
          expectedSha256 = chunk.sha256
          resolvedAudienceScope = chunk.sourceAudienceScope
        } else if (expectedSha256 !== chunk.sha256) {
          throw new ResidentAdminClientError(409, 'DOWNLOAD_DIGEST_CHANGED', 'Asset version digest changed during download')
        }
        const buf = Buffer.from(chunk.dataBase64, 'base64')
        chunks.push(buf)
        await writeFile(tmpPath, Buffer.concat(chunks), { mode: 0o600 })
        offset = chunk.nextOffset
        if (input.onAfterChunk !== undefined) {
          await input.onAfterChunk(chunkIndex)
        }
        chunkIndex += 1
        if (chunk.eof) break
      }
      const full = Buffer.concat(chunks)
      const actualSha256 = createHash('sha256').update(full).digest('hex')
      if (actualSha256 !== expectedSha256) {
        throw new ResidentAdminClientError(422, 'DOWNLOAD_DIGEST_MISMATCH', 'Downloaded asset SHA-256 verification failed')
      }
      // Live pre-install reauthorization: reject late revocations or asset removals that landed
      // after the final chunk was transferred, before atomically replacing the local destination.
      const finalAuth = await this.downloadProjectAssetChunk(deviceToken, {
        projectCode: input.projectCode,
        relativePath: input.relativePath,
        versionDigest: expectedSha256,
        offset,
        length: 1,
      })
      if (finalAuth.sha256 !== actualSha256) {
        throw new ResidentAdminClientError(409, 'DOWNLOAD_DIGEST_CHANGED', 'Asset version digest changed before local installation')
      }
      resolvedAudienceScope = finalAuth.sourceAudienceScope
      await rename(tmpPath, input.destPath)
      return {
        destPath: input.destPath,
        byteLength: full.length,
        sha256: actualSha256,
        sourceAudienceScope: resolvedAudienceScope,
      }
    } catch (error) {
      await unlink(tmpPath).catch(() => undefined)
      throw error
    }
  }

  /**
   * Mark a project vault asset `source-removed` and invalidate its KB derivatives.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param input - Project code, relative path, and optional reason.
   * @returns Updated asset record.
   */
  async removeProjectAsset(deviceToken: string, input: {
    readonly projectCode: string
    readonly relativePath: string
    readonly reason?: string | undefined
  }): Promise<CloudProjectAssetRecord> {
    const response = await this.postJson('/v1/org/projects/assets/remove', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Removing project asset failed')
    }
    return z.object({ asset: cloudProjectAssetRecordSchema }).strict().parse(response.body).asset
  }

  /**
   * Search a project's confined headless `octopus-kb` using explicit `raw` or `all` layer.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param input - Project code, query text, explicit layer, and optional limit.
   * @returns Strictly visibility-filtered KB hits and denial counters.
   */
  async retrieveProjectKb(deviceToken: string, input: {
    readonly projectCode: string
    readonly query: string
    readonly layer?: 'raw' | 'all' | undefined
    readonly limit?: number | undefined
  }): Promise<AuthorizedProjectKbRetrieveResult> {
    const response = await this.postJson('/v1/org/projects/kb/retrieve', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Searching project KB failed')
    }
    return z.object({
      layer: z.enum(['raw', 'all']),
      hits: z.array(z.object({
        passageId: z.string(),
        path: z.string(),
        text: z.string(),
        verification: z.literal('source-verified'),
        sourceDigest: z.string().regex(/^[0-9a-f]{64}$/),
        score: z.number().nullable(),
        layer: z.enum(['raw', 'wiki']),
      }).strict()),
      deniedUnverifiedCount: z.number().int().nonnegative(),
      deniedRemovedOrUnauthorizedCount: z.number().int().nonnegative(),
    }).strict().parse(response.body)
  }

  /**
   * Read one verified passage or source document from a project's confined `octopus-kb`.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param input - Project code, passage ID or raw path, and optional maxChars.
   * @returns Verified source excerpt.
   */
  async readProjectKb(deviceToken: string, input: {
    readonly projectCode: string
    readonly path?: string | undefined
    readonly passageId?: string | undefined
    readonly maxChars?: number | undefined
  }): Promise<AuthorizedProjectKbReadResult> {
    const response = await this.postJson('/v1/org/projects/kb/read', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Reading project KB source failed')
    }
    return z.object({
      path: z.string(),
      sourceDigest: z.string().regex(/^[0-9a-f]{64}$/),
      text: z.string(),
      verification: z.literal('source-verified'),
      truncated: z.boolean(),
    }).strict().parse(response.body)
  }

  /**
   * Generate a digest-bound redaction preview for a candidate handoff export package.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param input - Candidate handoff fields.
   * @returns Persisted `preview` handoff export package.
   */
  async previewProjectHandoff(deviceToken: string, input: {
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
  }): Promise<HandoffExportPackage> {
    const hasPersonalSnippets = (input.rawPersonalConnectorSnippets ?? []).some(s => s.trim().length > 0)
    const hasPersonalDeliverable = input.selectedDeliverables.some(
      d => d.origin === 'personal_connector' || d.containsPersonalConnectorOutput,
    )
    if (hasPersonalSnippets || hasPersonalDeliverable) {
      throw new ResidentAdminClientError(
        403,
        'PERSONAL_CONNECTOR_OUTPUT_BLOCKED',
        'Personal-connector output cannot cross \'handoff_export\' and was blocked locally before transmission to Linux',
      )
    }
    const { rawPersonalConnectorSnippets: _omitted, ...wirePayload } = input
    const response = await this.postJson('/v1/org/projects/handoff/preview', wirePayload, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Previewing project handoff failed')
    }
    return z.object({ handoff: handoffExportPackageSchema }).strict().parse(response.body).handoff
  }

  /**
   * Submit a previewed handoff export package into manager review, bound to exact digest & destination.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param input - Handoff ID, expected export digest, and expected destination.
   * @returns Updated `pending_review` handoff export package.
   */
  async submitProjectHandoff(deviceToken: string, input: {
    readonly handoffId: string
    readonly expectedExportDigest: string
    readonly expectedDestinationProjectCode: string
    readonly expectedDestinationAudienceScope: PublicationAudienceScope
    readonly linkedPublicationId?: string | undefined
  }): Promise<HandoffExportPackage> {
    const response = await this.postJson('/v1/org/projects/handoff/submit', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Submitting project handoff failed')
    }
    return z.object({ handoff: handoffExportPackageSchema }).strict().parse(response.body).handoff
  }

  /**
   * Approve or reject a pending handoff export as a designated project manager.
   * Requires a server-verifiable single-use Ed25519 `actionProof` issued by
   * `/v1/org/project-publications/challenge`.
   *
   * @param deviceToken - Optional enrolled device bearer token (must match `actionProof.deviceId` if supplied).
   * @param input - Handoff ID, decision, bound digest & destination, `actionProof`, and optional reason.
   * @returns Updated handoff package and optional renewed-approval ID.
   */
  async decideProjectHandoff(deviceToken: string | undefined, input: {
    readonly handoffId: string
    readonly decision: 'approve' | 'reject'
    readonly expectedExportDigest: string
    readonly expectedDestinationProjectCode: string
    readonly expectedDestinationAudienceScope: PublicationAudienceScope
    readonly reason?: string | undefined
    readonly actionProof?: ProjectPublicationActionProof | undefined
  }): Promise<{ readonly handoff: HandoffExportPackage; readonly renewedApprovalId: string | null }> {
    const response = await this.postJson(
      '/v1/org/projects/handoff/decide',
      input,
      deviceToken !== undefined && deviceToken.trim() !== '' ? `Bearer ${deviceToken}` : undefined,
    )
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Deciding project handoff failed')
    }
    return z.object({
      handoff: handoffExportPackageSchema,
      renewedApprovalId: z.string().nullable(),
    }).strict().parse(response.body)
  }

  /**
   * Cancel a preview or pending-review handoff export.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param input - Handoff ID and optional reason.
   * @returns Cancelled handoff package.
   */
  async cancelProjectHandoff(deviceToken: string, input: {
    readonly handoffId: string
    readonly reason?: string | undefined
  }): Promise<HandoffExportPackage> {
    const response = await this.postJson('/v1/org/projects/handoff/cancel', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Cancelling project handoff failed')
    }
    return z.object({ handoff: handoffExportPackageSchema }).strict().parse(response.body).handoff
  }

  /**
   * Read an approved & delivered handoff export (live recipient + source reauthorization on every read).
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param handoffId - Handoff identifier.
   * @returns Authorized immutable handoff package.
   */
  async readProjectHandoff(deviceToken: string, handoffId: string): Promise<HandoffExportPackage> {
    const response = await this.postJson('/v1/org/projects/handoff/read', { handoffId }, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Reading project handoff failed')
    }
    return z.object({ handoff: handoffExportPackageSchema }).strict().parse(response.body).handoff
  }

  /**
   * List handoff exports visible to the caller for a project.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param projectCode - Project code.
   * @returns Visible handoff packages.
   */
  async listProjectHandoffs(deviceToken: string, projectCode: string): Promise<readonly HandoffExportPackage[]> {
    const response = await this.postJson('/v1/org/projects/handoff/list', { projectCode }, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Listing project handoffs failed')
    }
    return z.object({ handoffs: z.array(handoffExportPackageSchema) }).strict().parse(response.body).handoffs
  }

  /**
   * List redacted handoff audit log entries for a project.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param projectCode - Project code.
   * @returns Redacted handoff audit entries.
   */
  async listProjectHandoffAudit(deviceToken: string, projectCode: string): Promise<readonly HandoffAuditEntry[]> {
    const response = await this.postJson('/v1/org/projects/handoff/audit', { projectCode }, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Listing project handoff audit failed')
    }
    return z.object({ audit: z.array(handoffAuditEntrySchema) }).strict().parse(response.body).audit
  }

  /**
   * Request a renewed disclosure or explicit audience release review through the single manager
   * review inbox (`CloudProjectPublicationService`).
   *
   * @param deviceToken - Active enrolled device bearer token of an authorized project member.
   * @param input - Project code, exact 64-hex SHA-256 content digest, target audience scope, and optional context.
   * @returns Pending disclosure review record and linked single-inbox `publicationId`.
   */
  async requestRenewedDisclosureReview(deviceToken: string, input: {
    readonly projectCode: string
    readonly destinationProjectCode?: string | undefined
    readonly boundDigest: string
    readonly destinationAudienceScope: PublicationAudienceScope
    readonly sourcePath?: string | undefined
    readonly reason?: string | undefined
  }): Promise<{
    readonly approval: CloudProjectRenewedApprovalRecord
    readonly publicationId: string | null
  }> {
    const response = await this.postJson('/v1/org/projects/disclosure/request-review', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Requesting renewed disclosure review failed')
    }
    return z.object({
      approval: cloudProjectRenewedApprovalRecordSchema,
      publicationId: z.string().nullable(),
    }).strict().parse(response.body)
  }

  /**
   * Cancel a pending renewed disclosure review request as the requester or a designated manager.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param input - Approval identifier and optional cancellation reason.
   * @returns Cancelled disclosure review record.
   */
  async cancelRenewedDisclosureReview(deviceToken: string, input: {
    readonly approvalId: string
    readonly reason?: string | undefined
  }): Promise<CloudProjectRenewedApprovalRecord> {
    const response = await this.postJson('/v1/org/projects/disclosure/cancel-review', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Cancelling renewed disclosure review failed')
    }
    return z.object({ approval: cloudProjectRenewedApprovalRecordSchema }).strict().parse(response.body).approval
  }

  /**
   * List renewed disclosure review requests and active approvals visible to the caller on a project.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param projectCode - Project code filter.
   * @returns Visible renewed disclosure review records ordered newest-first.
   */
  async listRenewedDisclosureApprovals(
    deviceToken: string,
    projectCode: string,
  ): Promise<readonly CloudProjectRenewedApprovalRecord[]> {
    const response = await this.postJson('/v1/org/projects/disclosure/list', { projectCode }, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Listing renewed disclosure approvals failed')
    }
    return z.object({ approvals: z.array(cloudProjectRenewedApprovalRecordSchema) }).strict().parse(response.body).approvals
  }

  /**
   * Approve a pending renewed disclosure review as a designated project manager using a
   * challenge-bound single-use Ed25519 `actionProof`.
   *
   * @param managerDeviceToken - Optional enrolled device bearer token (must match `actionProof.deviceId` if supplied).
   * @param input - Project code, exact bound SHA-256 digest, target audience scope, `approvalId`, and `actionProof`.
   * @returns Approved renewed-review receipt.
   */
  async approveRenewedDisclosureReview(managerDeviceToken: string | undefined, input: {
    readonly projectCode: string
    readonly destinationProjectCode?: string | undefined
    readonly boundDigest: string
    readonly destinationAudienceScope: PublicationAudienceScope
    readonly approvalId?: string | undefined
    readonly reason?: string | undefined
    readonly actionProof?: ProjectPublicationActionProof | undefined
  }): Promise<CloudProjectRenewedApprovalRecord> {
    const response = await this.postJson(
      '/v1/org/projects/disclosure/approve-review',
      input,
      managerDeviceToken !== undefined && managerDeviceToken.trim() !== '' ? `Bearer ${managerDeviceToken}` : undefined,
    )
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Approving renewed disclosure review failed')
    }
    return z.object({ approval: cloudProjectRenewedApprovalRecordSchema }).strict().parse(response.body).approval
  }

  /**
   * Discover all joined cloud projects authorized for the enrolled member device without exposing SSH or host admin controls.
   *
   * @param deviceToken - Active enrolled member device bearer token.
   * @returns Joined cloud project summaries with active published targets and standing-team readiness.
   */
  async listJoinedCloudProjects(deviceToken: string): Promise<readonly JoinedCloudProjectSummary[]> {
    const response = await this.postJson('/v1/org/projects/joined/list', {}, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Discovering joined cloud projects failed')
    }
    const body = response.body
    if (typeof body !== 'object' || body === null || !('projects' in body) || !Array.isArray(body.projects)) {
      throw this.toError(502, response.body, 'Invalid joined cloud projects response')
    }
    return body.projects as JoinedCloudProjectSummary[]
  }

  /**
   * List published employee and standing-team targets authorized for the device inside one project.
   *
   * @param deviceToken - Active enrolled member device bearer token.
   * @param projectCode - Target project code.
   * @returns Authorized published target views.
   */
  async listProjectPublishedTargets(
    deviceToken: string,
    projectCode: string,
  ): Promise<readonly ProjectPublishedTargetView[]> {
    const response = await this.postJson('/v1/org/projects/targets/list', { projectCode }, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Listing project published targets failed')
    }
    const body = response.body
    if (typeof body !== 'object' || body === null || !('targets' in body) || !Array.isArray(body.targets)) {
      throw this.toError(502, response.body, 'Invalid project targets response')
    }
    return body.targets as ProjectPublishedTargetView[]
  }

  /**
   * Withdraw a published project target as a designated project manager.
   *
   * @param managerDeviceToken - Active enrolled device token of a designated project manager.
   * @param input - Project code, published target ID, and withdrawal reason.
   * @returns Updated withdrawn target record.
   */
  async withdrawProjectTarget(managerDeviceToken: string, input: {
    readonly projectCode: string
    readonly publishedTargetId: string
    readonly reason: string
  }): Promise<ProjectPublishedTargetRecord> {
    const response = await this.postJson('/v1/org/projects/targets/withdraw', input, `Bearer ${managerDeviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Withdrawing project target failed')
    }
    return z.object({ target: projectPublishedTargetRecordSchema }).strict().parse(response.body).target
  }

  /**
   * Roll back a published project target to a verified prior revision as a designated project manager.
   *
   * @param managerDeviceToken - Active enrolled device token of a designated project manager.
   * @param input - Project code, published target ID, target prior revision, expected active revision, and reason.
   * @returns Updated rolled-back target record.
   */
  async rollbackProjectTarget(managerDeviceToken: string, input: {
    readonly projectCode: string
    readonly publishedTargetId: string
    readonly targetRevisionId: string
    readonly expectedActiveRevisionId: string
    readonly reason: string
  }): Promise<ProjectPublishedTargetRecord> {
    const response = await this.postJson('/v1/org/projects/targets/rollback', input, `Bearer ${managerDeviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Rolling back project target failed')
    }
    return z.object({ target: projectPublishedTargetRecordSchema }).strict().parse(response.body).target
  }

  /**
   * Admit one private single-employee or qualified standing-team project task idempotently.
   * Returns a durable authorized receipt (`running`/`admitted` for fresh or in-flight work,
   * or the settled record on replay) immediately without waiting for model execution; poll
   * {@link getProjectAssignment} or {@link listProjectAssignments} for completion.
   *
   * @param deviceToken - Active enrolled member device bearer token.
   * @param input - Project code, idempotent assignment ID, target identity, prompt, and optional pinned vault digests.
   * @returns Durable assignment receipt and idempotent replay flag.
   */
  async submitProjectAssignment(deviceToken: string, input: {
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
  }): Promise<{ readonly assignment: CloudProjectAssignmentRecord; readonly idempotentReplay: boolean }> {
    const response = await this.postJson('/v1/org/projects/assignments/submit', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Submitting project assignment failed')
    }
    return z.object({
      assignment: cloudProjectAssignmentRecordSchema,
      idempotentReplay: z.boolean(),
    }).strict().parse(response.body)
  }

  /**
   * List owner-scoped private project assignments for the authenticated member inside one project.
   *
   * @param deviceToken - Active enrolled member device bearer token.
   * @param projectCode - Target project code.
   * @returns Owner-scoped private assignment records.
   */
  async listProjectAssignments(
    deviceToken: string,
    projectCode: string,
  ): Promise<readonly CloudProjectAssignmentRecord[]> {
    const response = await this.postJson('/v1/org/projects/assignments/list', { projectCode }, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Listing project assignments failed')
    }
    return z.object({ assignments: z.array(cloudProjectAssignmentRecordSchema) }).strict().parse(response.body).assignments
  }

  /**
   * Read one owner-scoped private project assignment after live authorization.
   *
   * @param deviceToken - Active enrolled member device bearer token.
   * @param input - Project code and assignment ID.
   * @returns Authorized private assignment record.
   */
  async getProjectAssignment(deviceToken: string, input: {
    readonly projectCode: string
    readonly assignmentId: string
  }): Promise<CloudProjectAssignmentRecord> {
    const response = await this.postJson('/v1/org/projects/assignments/get', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Reading project assignment failed')
    }
    return z.object({ assignment: cloudProjectAssignmentRecordSchema }).strict().parse(response.body).assignment
  }

  /**
   * Cancel one owner-scoped private project assignment.
   *
   * @param deviceToken - Active enrolled member device bearer token.
   * @param input - Project code, assignment ID, and optional reason.
   * @returns Cancelled assignment record.
   */
  async cancelProjectAssignment(deviceToken: string, input: {
    readonly projectCode: string
    readonly assignmentId: string
    readonly reason?: string | undefined
  }): Promise<CloudProjectAssignmentRecord> {
    const response = await this.postJson('/v1/org/projects/assignments/cancel', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Cancelling project assignment failed')
    }
    return z.object({ assignment: cloudProjectAssignmentRecordSchema }).strict().parse(response.body).assignment
  }

  /**
   * Immediately disable one optional public web capability for a specific employee and audience.
   * Requires an active SSH-verified administrator session.
   *
   * @param adminSessionToken - Active SSH-verified HTTPS administration session token.
   * @param input - Employee ID, capability, audience, observed authorization sequence, idempotent operation ID, and optional reason.
   * @returns Recorded disablement state, idempotency flags, and resulting authorization sequence.
   */
  async disableEmployeeCapability(adminSessionToken: string, input: {
    readonly employeeId: string
    readonly capability: OptionalWebCapability
    readonly audience: CapabilityAudience
    readonly expectedAuthorizationSeq: number
    readonly operationId: string
    readonly reason?: string | undefined
  }): Promise<DisableEmployeeCapabilityResponse> {
    const response = await this.postJson(
      '/v1/admin/deployments/capabilities/disable',
      input,
      `Bearer ${adminSessionToken}`,
    )
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Disabling employee capability failed')
    }
    return disableEmployeeCapabilityResponseSchema.parse(response.body)
  }

  /**
   * Verify server certificate pin, negotiate protocol and capabilities, and only then exchange
   * the single-use bootstrap secret for a revocable tenant-scoped admin token.
   *
   * @param input - Bootstrap secret, optional device label, and optional supported protocol versions.
   * @returns Enrolled admin credential, negotiated protocol version, tenant ID, projects, and capabilities.
   */
  async enroll(input: {
    readonly bootstrapSecret: string
    readonly label?: string | undefined
    readonly clientProtocolVersions?: readonly number[] | undefined
  }): Promise<{
    readonly protocolVersion: number
    readonly tenantId: string
    readonly tokenId: string
    readonly adminToken: string
    readonly authorizedProjects: readonly string[]
    readonly capabilities: LinuxCapabilityInventory
  }> {
    const clientVersions = input.clientProtocolVersions ?? SUPPORTED_CLOUD_PUBLISH_PROTOCOL_VERSIONS
    // Always verify server pin and negotiate protocol BEFORE transmitting the bootstrap secret.
    await this.probeCapabilities(clientVersions)

    const response = await this.postJson('/v1/admin/enroll', {
      bootstrapSecret: input.bootstrapSecret,
      clientProtocolVersions: [...clientVersions],
      label: input.label ?? 'Octopus Desktop Admin',
    }, undefined)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Admin enrollment rejected')
    }
    const schema = z.object({
      protocolVersion: z.number().int().positive(),
      tenantId: z.string().min(1),
      tokenId: z.uuid(),
      adminToken: z.string().min(1),
      authorizedProjects: z.array(z.string().min(1)),
      capabilities: linuxCapabilityInventorySchema,
    }).strict()
    return schema.parse(response.body)
  }

  /**
   * Rotate the active admin bearer token.
   *
   * @param adminToken - Current active admin bearer token.
   * @param label - Optional replacement label.
   * @returns New token ID, new one-time bearer token, and superseded token ID.
   */
  async rotateToken(adminToken: string, label?: string): Promise<{
    readonly tokenId: string
    readonly adminToken: string
    readonly rotatedFromTokenId: string
  }> {
    const response = await this.postJson(
      '/v1/admin/tokens/rotate',
      label === undefined ? {} : { label },
      `Bearer ${adminToken}`,
    )
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Admin token rotation rejected')
    }
    return z.object({
      tokenId: z.uuid(),
      adminToken: z.string().min(1),
      rotatedFromTokenId: z.uuid(),
    }).strict().parse(response.body)
  }

  /**
   * Request independent Linux validation of a portable release manifest without staging or activating.
   *
   * @param adminToken - Active tenant admin bearer token.
   * @param manifest - Portable release manifest derived on Desktop.
   * @returns Independent Linux validation report.
   */
  async validateManifest(adminToken: string, manifest: CloudReleaseManifest): Promise<CloudReleaseValidationReport> {
    const response = await this.postJson('/v1/admin/validate', { manifest }, `Bearer ${adminToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Linux manifest validation request failed')
    }
    const body = isRecord(response.body) ? response.body.validation : undefined
    return cloudReleaseValidationReportSchema.parse(body)
  }

  /**
   * Privately stage a release manifest and its approved file payloads under a persistent upload request ID.
   *
   * @param adminToken - Active tenant admin bearer token.
   * @param input - Upload request ID, manifest, and verified file byte buffers.
   * @returns Staged revision record, validation report, and idempotency flag.
   */
  async stageRevision(adminToken: string, input: {
    readonly uploadRequestId: string
    readonly manifest: CloudReleaseManifest
    readonly files: ReadonlyMap<string, Buffer>
    readonly fileDisclosures?: ReadonlyMap<string, Partial<DisclosureMetadata>> | undefined
    readonly disclosure?: Partial<DisclosureMetadata> | undefined
  }): Promise<{
    readonly revision: DeploymentRevisionRecord
    readonly validation: CloudReleaseValidationReport
    readonly idempotentReplay: boolean
  }> {
    const encodedFiles = Array.from(input.files.entries()).map(([relativePath, buffer]) => {
      const fileDisclosure = input.fileDisclosures?.get(relativePath)
      return {
        relativePath,
        contentBase64: buffer.toString('base64'),
        ...(fileDisclosure !== undefined ? { disclosure: fileDisclosure } : {}),
      }
    })
    const response = await this.postJson('/v1/admin/deployments/stage', {
      uploadRequestId: input.uploadRequestId,
      manifest: input.manifest,
      files: encodedFiles,
      ...(input.disclosure !== undefined ? { disclosure: input.disclosure } : {}),
    }, `Bearer ${adminToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Staging release revision failed')
    }
    const parsed = z.object({
      revision: deploymentRevisionRecordSchema,
      validation: cloudReleaseValidationReportSchema,
      idempotentReplay: z.boolean(),
    }).strict().parse(response.body)
    return parsed
  }

  /**
   * Promote a staged verified revision using compare-and-swap against the expected active revision ID.
   *
   * @param adminToken - Active tenant admin bearer token.
   * @param input - Persistent activation request ID, target revision ID, expected active revision ID, and optional ingress flag.
   * @returns Activated revision record, active state, and idempotency flag.
   */
  async activateRevision(adminToken: string, input: {
    readonly activationRequestId: string
    readonly revisionId: string
    readonly expectedActiveRevisionId: string
    readonly enableIngress?: boolean | undefined
    readonly includeProjectDetails?: boolean | undefined
  }): Promise<{
    readonly revision: DeploymentRevisionRecord
    readonly active: ActiveDeploymentState
    readonly idempotentReplay: boolean
  }> {
    const response = await this.postJson('/v1/admin/deployments/activate', input, `Bearer ${adminToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Activating release revision failed')
    }
    return z.object({
      revision: deploymentRevisionRecordSchema,
      active: activeDeploymentStateSchema,
      idempotentReplay: z.boolean(),
    }).strict().parse(response.body)
  }

  /**
   * Roll back future runs to an earlier verified revision using compare-and-swap.
   *
   * @param adminToken - Active tenant admin bearer token.
   * @param input - Rollback request ID, target revision ID, expected current active revision ID, and optional ingress flag.
   * @returns Activated rolled-back revision, active state, and idempotency flag.
   */
  async rollbackRevision(adminToken: string, input: {
    readonly rollbackRequestId: string
    readonly targetRevisionId: string
    readonly expectedActiveRevisionId: string
    readonly enableIngress?: boolean | undefined
    readonly includeProjectDetails?: boolean | undefined
  }): Promise<{
    readonly revision: DeploymentRevisionRecord
    readonly active: ActiveDeploymentState
    readonly idempotentReplay: boolean
  }> {
    const response = await this.postJson('/v1/admin/deployments/rollback', input, `Bearer ${adminToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Rolling back release revision failed')
    }
    return z.object({
      revision: deploymentRevisionRecordSchema,
      active: activeDeploymentStateSchema,
      idempotentReplay: z.boolean(),
    }).strict().parse(response.body)
  }

  /**
   * Inspect active revision, revision history, bound routes, challenges, live Feishu listener state,
   * and redacted audit log.
   *
   * @param adminToken - Active tenant admin bearer token.
   * @param options - Optional capability-detail and v6 project-detail projection flags.
   * @returns Redacted operational snapshot.
   */
  async inspect(
    adminToken: string,
    options?: {
      readonly includeCapabilityDetails?: boolean | undefined
      readonly includeProjectDetails?: boolean | undefined
    },
  ): Promise<ResidentAdminInspectSnapshot> {
    const payload = {
      ...(options?.includeCapabilityDetails === true ? { includeCapabilityDetails: true } : {}),
      ...(options?.includeProjectDetails === true ? { includeProjectDetails: true } : {}),
    }
    const response = await this.postJson('/v1/admin/deployments/inspect', payload, `Bearer ${adminToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Inspecting resident service failed')
    }
    return z.object({
      tenantId: z.string().min(1),
      capabilities: linuxCapabilityInventorySchema,
      active: activeDeploymentStateSchema,
      revisions: z.array(deploymentRevisionRecordSchema),
      routes: z.array(boundFeishuGroupRouteSchema),
      activeChallenges: z.array(redactedGroupBindingChallengeSchema),
      feishuListener: cloudFeishuListenerSnapshotSchema,
      participants: z.array(feishuParticipantGrantRecordSchema).optional(),
      participantChallenges: z.array(redactedParticipantChallengeSchema).optional(),
      auditLog: z.array(cloudAuditLogEntrySchema),
    }).strict().parse(response.body)
  }

  /**
   * Start a short-lived single-use guided Feishu group binding challenge.
   *
   * @param adminToken - Active tenant admin bearer token.
   * @param input - App ID, project code, target revision ID, authorized Feishu sender, and optional TTL.
   * @returns Challenge metadata and single-use copyable code.
   */
  async beginGroupBinding(adminToken: string, input: {
    readonly appId: string
    readonly projectCode: string
    readonly targetRevisionId: string
    readonly authorizedSender: VerifiedPerson
    readonly ttlMs?: number | undefined
  }): Promise<{ readonly challenge: RedactedGroupBindingChallenge; readonly code: string }> {
    const response = await this.postJson('/v1/admin/feishu/group-binding/begin', input, `Bearer ${adminToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Starting Feishu group binding challenge failed')
    }
    return z.object({
      challenge: redactedGroupBindingChallengeSchema,
      code: z.string().min(1),
    }).strict().parse(response.body)
  }

  /**
   * Read the current redacted status of a guided Feishu group binding challenge.
   *
   * @param adminToken - Active tenant admin bearer token.
   * @param challengeId - Challenge UUID.
   * @returns Updated redacted challenge state.
   */
  async getGroupBindingStatus(adminToken: string, challengeId: string): Promise<RedactedGroupBindingChallenge> {
    const response = await this.postJson('/v1/admin/feishu/group-binding/status', { challengeId }, `Bearer ${adminToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Reading Feishu group binding status failed')
    }
    return z.object({
      challenge: redactedGroupBindingChallengeSchema,
    }).strict().parse(response.body).challenge
  }

  /**
   * Confirm a captured Feishu group binding challenge, enabling task admission for the bound group.
   *
   * @param adminToken - Active tenant admin bearer token.
   * @param input - Challenge ID, bot Open ID, recipient policy, group readability, and named approvers.
   * @returns Committed group route and confirmed challenge.
   */
  async confirmGroupBinding(adminToken: string, input: {
    readonly challengeId: string
    readonly botOpenId: string
    readonly recipientPolicy: FeishuGroupRecipientPolicy
    readonly groupReadable: boolean
    readonly approvers: readonly CloudAudiencePerson[]
  }): Promise<{ readonly route: BoundFeishuGroupRoute; readonly challenge: RedactedGroupBindingChallenge }> {
    const response = await this.postJson('/v1/admin/feishu/group-binding/confirm', input, `Bearer ${adminToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Confirming Feishu group binding failed')
    }
    return z.object({
      route: boundFeishuGroupRouteSchema,
      challenge: redactedGroupBindingChallengeSchema,
    }).strict().parse(response.body)
  }

  /**
   * Cancel a pending or captured Feishu group binding challenge.
   *
   * @param adminToken - Active tenant admin bearer token.
   * @param challengeId - Challenge UUID.
   * @returns Cancelled challenge status.
   */
  async cancelGroupBinding(adminToken: string, challengeId: string): Promise<RedactedGroupBindingChallenge> {
    const response = await this.postJson('/v1/admin/feishu/group-binding/cancel', { challengeId }, `Bearer ${adminToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Cancelling Feishu group binding failed')
    }
    return z.object({
      challenge: redactedGroupBindingChallengeSchema,
    }).strict().parse(response.body).challenge
  }

  /**
   * Begin a single-use guided private-DM participant verification challenge.
   *
   * @param adminToken - Active tenant admin bearer token.
   * @param input - Feishu App ID, project code, participant label, optional member ID, and optional TTL.
   * @returns Redacted challenge record and single-use `OCTOPUS-DM-...` code.
   */
  async beginParticipantVerification(adminToken: string, input: {
    readonly appId: string
    readonly projectCode: string
    readonly label: string
    readonly memberId?: string | undefined
    readonly ttlMs?: number | undefined
  }): Promise<{ readonly challenge: RedactedParticipantChallenge; readonly code: string }> {
    const response = await this.postJson('/v1/admin/feishu/participants/begin', input, `Bearer ${adminToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Beginning Feishu participant verification failed')
    }
    return z.object({
      challenge: redactedParticipantChallengeSchema,
      code: z.string().min(1),
    }).strict().parse(response.body)
  }

  /**
   * Read the current status of a Feishu participant verification challenge.
   *
   * @param adminToken - Active tenant admin bearer token.
   * @param challengeId - Challenge UUID.
   * @returns Redacted challenge status payload.
   */
  async getParticipantVerificationStatus(
    adminToken: string,
    challengeId: string,
  ): Promise<{ readonly challenge: RedactedParticipantChallenge }> {
    const response = await this.postJson('/v1/admin/feishu/participants/status', { challengeId }, `Bearer ${adminToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Fetching Feishu participant verification status failed')
    }
    return z.object({
      challenge: redactedParticipantChallengeSchema,
    }).strict().parse(response.body)
  }

  /**
   * Cancel a pending or captured Feishu participant verification challenge.
   *
   * @param adminToken - Active tenant admin bearer token.
   * @param challengeId - Challenge UUID.
   * @returns Cancelled challenge record.
   */
  async cancelParticipantVerification(
    adminToken: string,
    challengeId: string,
  ): Promise<RedactedParticipantChallenge> {
    const response = await this.postJson('/v1/admin/feishu/participants/cancel', { challengeId }, `Bearer ${adminToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Cancelling Feishu participant verification failed')
    }
    return z.object({
      challenge: redactedParticipantChallengeSchema,
    }).strict().parse(response.body).challenge
  }

  /**
   * Confirm a captured participant verification challenge and activate their private-DM binding and per-user grant.
   *
   * @param adminToken - Active tenant admin bearer token.
   * @param input - Captured challenge UUID.
   * @returns Confirmed participant grant and updated challenge record.
   */
  async confirmParticipantGrant(adminToken: string, input: {
    readonly challengeId: string
  }): Promise<{ readonly participant: FeishuParticipantGrantRecord; readonly challenge: RedactedParticipantChallenge }> {
    const response = await this.postJson('/v1/admin/feishu/participants/confirm', input, `Bearer ${adminToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Confirming Feishu participant access grant failed')
    }
    return z.object({
      participant: feishuParticipantGrantRecordSchema,
      challenge: redactedParticipantChallengeSchema,
    }).strict().parse(response.body)
  }

  /**
   * Revoke an active Feishu participant access grant and remove their ingress private-DM binding.
   *
   * @param adminToken - Active tenant admin bearer token.
   * @param input - Grant UUID and optional revocation reason.
   * @returns Revoked participant grant record.
   */
  async revokeParticipantGrant(adminToken: string, input: {
    readonly grantId: string
    readonly reason?: string | undefined
  }): Promise<{ readonly participant: FeishuParticipantGrantRecord }> {
    const response = await this.postJson('/v1/admin/feishu/participants/revoke', input, `Bearer ${adminToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Revoking Feishu participant access grant failed')
    }
    return z.object({
      participant: feishuParticipantGrantRecordSchema,
    }).strict().parse(response.body)
  }

  /**
   * Shut down cloud task admission and obtain server confirmation that the Feishu App-ID
   * WebSocket listener stopped on ingress before returning ownership to local Desktop.
   *
   * @param adminToken - Active tenant admin bearer token.
   * @param input - Persistent release request ID, Feishu App ID, expected active revision ID, and optional generation.
   * @returns Server-confirmed listener stop status and updated active deployment state.
   */
  async releaseFeishuApp(adminToken: string, input: {
    readonly releaseRequestId: string
    readonly appId: string
    readonly expectedActiveRevisionId: string
    readonly expectedGeneration?: number | undefined
  }): Promise<{
    readonly released: true
    readonly appId: string
    readonly listenerStopped: true
    readonly releasedAt: string
    readonly active: ActiveDeploymentState
    readonly revision: DeploymentRevisionRecord
    readonly idempotentReplay: boolean
  }> {
    const response = await this.postJson('/v1/admin/feishu/release', input, `Bearer ${adminToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Releasing cloud Feishu App-ID listener failed')
    }
    return z.object({
      released: z.literal(true),
      appId: z.string().min(1),
      listenerStopped: z.literal(true),
      releasedAt: z.iso.datetime(),
      active: activeDeploymentStateSchema,
      revision: deploymentRevisionRecordSchema,
      idempotentReplay: z.boolean(),
    }).strict().parse(response.body)
  }

  /**
   * Begin first-device enrollment for a host-preassigned administrator (no Feishu required).
   *
   * @param input - Member ID, device label, Ed25519 public key PEM, and optional supported protocol versions.
   * @returns Enrollment ID, single-use SSH challenge/nonce, and proof-of-possession challenge.
   */
  async beginFirstAdminEnrollment(input: {
    readonly memberId: string
    readonly deviceLabel?: string | undefined
    readonly publicKeyPem: string
    readonly clientProtocolVersions?: readonly number[] | undefined
  }): Promise<{
    readonly protocolVersion: number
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
    readonly capabilities: LinuxCapabilityInventory
  }> {
    const clientVersions = input.clientProtocolVersions ?? SUPPORTED_CLOUD_PUBLISH_PROTOCOL_VERSIONS
    await this.probeCapabilities(clientVersions)
    const response = await this.postJson('/v1/org/enroll/first-admin/begin', {
      memberId: input.memberId,
      deviceLabel: input.deviceLabel ?? 'Octopus Desktop',
      publicKeyPem: input.publicKeyPem,
      clientProtocolVersions: [...clientVersions],
    }, undefined)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'First-administrator enrollment begin failed')
    }
    return z.object({
      protocolVersion: z.number().int().positive(),
      enrollmentId: z.uuid(),
      tenantId: z.string().min(1),
      organizationName: z.string().min(1),
      memberId: z.string().min(1),
      displayName: z.string().min(1),
      deviceId: z.uuid(),
      publicKeyFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
      challengeId: z.uuid(),
      nonce: z.string().min(16),
      proofChallenge: z.string().min(16),
      expiresAt: z.iso.datetime(),
      capabilities: linuxCapabilityInventorySchema,
    }).strict().parse(response.body)
  }

  /**
   * Complete first-device administrator enrollment after restricted SSH verification and device key proof.
   *
   * @param input - Enrollment ID, verified SSH challenge ID, and Ed25519 signature over `proofChallenge`.
   * @returns Enrolled member/device, persistent device token, and initial short-lived admin session.
   */
  async completeFirstAdminEnrollment(input: {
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
    readonly capabilities: LinuxCapabilityInventory
  }> {
    const response = await this.postJson('/v1/org/enroll/first-admin/complete', input, undefined)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'First-administrator enrollment completion failed')
    }
    return z.object({
      tenantId: z.string().min(1),
      organizationName: z.string().min(1),
      member: orgMemberRecordSchema,
      device: redactedOrgDeviceSchema,
      deviceToken: z.string().min(1),
      adminSession: z.object({
        sessionId: z.uuid(),
        sessionToken: z.string().min(1),
        expiresAt: z.iso.datetime(),
        grantGeneration: z.number().int().positive(),
        registerGeneration: z.number().int().positive(),
      }).strict(),
      capabilities: linuxCapabilityInventorySchema,
    }).strict().parse(response.body)
  }

  /**
   * Create a trusted member invitation as an SSH-verified administrator.
   *
   * @param adminSessionToken - Active SSH-verified HTTPS administration session token.
   * @param input - Intended member ID, display name, authorized projects, optional TTL and Feishu identity.
   * @returns Redacted invitation metadata and one-time invite code.
   */
  async createInvitation(adminSessionToken: string, input: {
    readonly intendedMemberId: string
    readonly intendedDisplayName: string
    readonly authorizedProjects: readonly string[]
    readonly ttlMs?: number | undefined
    readonly intendedFeishuPerson?: VerifiedPerson | null | undefined
  }): Promise<{ readonly invitation: RedactedOrgInvitation; readonly inviteCode: string }> {
    const response = await this.postJson('/v1/org/invites/create', input, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Creating organization invitation failed')
    }
    return z.object({
      invitation: redactedOrgInvitationSchema,
      inviteCode: z.string().min(8),
    }).strict().parse(response.body)
  }

  /**
   * Inspect a trusted organization invitation before joining so Desktop displays verified org & user identity.
   *
   * @param inviteCode - Trusted invitation code.
   * @returns Verified organization name, intended member ID/name, projects, status, and expiry.
   */
  async inspectInvitation(inviteCode: string): Promise<{
    readonly inviteId: string
    readonly tenantId: string
    readonly organizationName: string
    readonly intendedMemberId: string
    readonly intendedDisplayName: string
    readonly authorizedProjects: readonly string[]
    readonly status: 'pending' | 'consumed' | 'revoked' | 'expired'
    readonly expiresAt: string
    readonly feishuPairingAvailable: boolean
  }> {
    const response = await this.postJson('/v1/org/invites/inspect', { inviteCode }, undefined)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Inspecting organization invitation failed')
    }
    return z.object({
      inviteId: z.uuid(),
      tenantId: z.string().min(1),
      organizationName: z.string().min(1),
      intendedMemberId: z.string().min(1),
      intendedDisplayName: z.string().min(1),
      authorizedProjects: z.array(z.string().min(1)),
      status: z.enum(['pending', 'consumed', 'revoked', 'expired']),
      expiresAt: z.iso.datetime(),
      feishuPairingAvailable: z.boolean(),
    }).strict().parse(response.body)
  }

  /**
   * Register a generated device key against a trusted invitation without consuming the invite yet.
   *
   * @param input - Invite code, device label, Ed25519 public key PEM, and optional protocol versions.
   * @returns Pending enrollment ID, human verification code, and proof challenge.
   */
  async claimInvitation(input: {
    readonly inviteCode: string
    readonly deviceLabel?: string | undefined
    readonly publicKeyPem: string
    readonly clientProtocolVersions?: readonly number[] | undefined
  }): Promise<{
    readonly protocolVersion: number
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
    const clientVersions = input.clientProtocolVersions ?? SUPPORTED_CLOUD_PUBLISH_PROTOCOL_VERSIONS
    await this.probeCapabilities(clientVersions)
    const response = await this.postJson('/v1/org/invites/claim', {
      inviteCode: input.inviteCode,
      deviceLabel: input.deviceLabel ?? 'Octopus Desktop',
      publicKeyPem: input.publicKeyPem,
      clientProtocolVersions: [...clientVersions],
    }, undefined)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Claiming organization invitation failed')
    }
    return z.object({
      protocolVersion: z.number().int().positive(),
      enrollmentId: z.uuid(),
      inviteId: z.uuid(),
      tenantId: z.string().min(1),
      organizationName: z.string().min(1),
      memberId: z.string().min(1),
      displayName: z.string().min(1),
      deviceId: z.uuid(),
      publicKeyFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
      verificationCode: z.string().min(4),
      proofChallenge: z.string().min(16),
      expiresAt: z.iso.datetime(),
    }).strict().parse(response.body)
  }

  /**
   * Confirm a pending member device enrollment after out-of-band verification of the recipient and code.
   *
   * @param adminSessionToken - Active SSH-verified HTTPS administration session token.
   * @param input - Pending enrollment ID and exact verification code.
   * @returns Confirmed enrollment record.
   */
  async confirmMemberEnrollment(adminSessionToken: string, input: {
    readonly enrollmentId: string
    readonly verificationCode: string
  }): Promise<PendingDeviceEnrollmentRecord> {
    const response = await this.postJson('/v1/org/invites/confirm', input, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Confirming member device enrollment failed')
    }
    return z.object({ enrollment: pendingDeviceEnrollmentRecordSchema }).strict().parse(response.body).enrollment
  }

  /**
   * Complete member device enrollment after confirmation and Ed25519 proof of private key possession.
   *
   * @param input - Pending enrollment ID and Ed25519 signature over `proofChallenge`.
   * @returns Enrolled member, redacted device, persistent device token, and server capabilities.
   */
  async completeMemberEnrollment(input: {
    readonly enrollmentId: string
    readonly signatureBase64: string
  }): Promise<{
    readonly tenantId: string
    readonly organizationName: string
    readonly member: OrgMemberRecord
    readonly device: RedactedOrgDevice
    readonly deviceToken: string
    readonly capabilities: LinuxCapabilityInventory
  }> {
    const response = await this.postJson('/v1/org/invites/complete', input, undefined)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Completing member enrollment failed')
    }
    return z.object({
      tenantId: z.string().min(1),
      organizationName: z.string().min(1),
      member: orgMemberRecordSchema,
      device: redactedOrgDeviceSchema,
      deviceToken: z.string().min(1),
      capabilities: linuxCapabilityInventorySchema,
    }).strict().parse(response.body)
  }

  /**
   * Fetch authenticated member/organization status, live capabilities, and pending inbox count on reconnect.
   *
   * @param deviceToken - Active enrolled device bearer token (`dsh-dev...`).
   * @returns Current organization membership, active revision summary, pending inbox count, and inventory.
   */
  async getOrgStatus(deviceToken: string): Promise<{
    readonly tenantId: string
    readonly organizationName: string
    readonly memberId: string
    readonly displayName: string
    readonly role: 'member' | 'admin'
    readonly isHostAdmin: boolean
    readonly deviceId: string
    readonly deviceLabel: string
    readonly authorizedProjects: readonly string[]
    readonly pendingCount: number
    readonly activeRevisionId: string
    readonly activeGeneration: number
    readonly activeIngressEnabled: boolean
    readonly capabilities: LinuxCapabilityInventory
  }> {
    const response = await this.postJson('/v1/org/status', {}, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Fetching organization status failed')
    }
    return z.object({
      tenantId: z.string().min(1),
      organizationName: z.string().min(1),
      memberId: z.string().min(1),
      displayName: z.string().min(1),
      role: z.enum(['member', 'admin']),
      isHostAdmin: z.boolean(),
      deviceId: z.uuid(),
      deviceLabel: z.string().min(1),
      authorizedProjects: z.array(z.string().min(1)),
      pendingCount: z.number().int().nonnegative(),
      activeRevisionId: z.string().min(1),
      activeGeneration: z.number().int().nonnegative(),
      activeIngressEnabled: z.boolean(),
      capabilities: linuxCapabilityInventorySchema,
    }).strict().parse(response.body)
  }

  /**
   * Fetch the role-scoped organization member, device, pending enrollment, and invitation directory.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @returns Role-scoped directory snapshot.
   */
  async listOrgDirectory(deviceToken: string): Promise<{
    readonly tenantId: string
    readonly organizationName: string
    readonly isHostAdmin: boolean
    readonly members: readonly OrgMemberRecord[]
    readonly devices: readonly RedactedOrgDevice[]
    readonly pendingEnrollments: readonly PendingDeviceEnrollmentRecord[]
    readonly invitations: readonly RedactedOrgInvitation[]
  }> {
    const response = await this.postJson('/v1/org/directory', {}, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Listing organization directory failed')
    }
    return z.object({
      tenantId: z.string().min(1),
      organizationName: z.string().min(1),
      isHostAdmin: z.boolean(),
      members: z.array(orgMemberRecordSchema),
      devices: z.array(redactedOrgDeviceSchema),
      pendingEnrollments: z.array(pendingDeviceEnrollmentRecordSchema),
      invitations: z.array(redactedOrgInvitationSchema),
    }).strict().parse(response.body)
  }

  /**
   * Begin an SSH challenge for an enrolled administrator device to obtain a short-lived admin session.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @returns Single-use SSH challenge parameters.
   */
  async beginAdminSessionChallenge(deviceToken: string): Promise<{
    readonly challengeId: string
    readonly tenantId: string
    readonly memberId: string
    readonly deviceId: string
    readonly publicKeyFingerprint: string
    readonly nonce: string
    readonly proofChallenge: string
    readonly expiresAt: string
  }> {
    const response = await this.postJson('/v1/org/admin-session/begin', {}, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Starting SSH administrator verification challenge failed')
    }
    return z.object({
      challengeId: z.uuid(),
      tenantId: z.string().min(1),
      memberId: z.string().min(1),
      deviceId: z.uuid(),
      publicKeyFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
      nonce: z.string().min(16),
      proofChallenge: z.string().min(16),
      expiresAt: z.iso.datetime(),
    }).strict().parse(response.body)
  }

  /**
   * Exchange a host-SSH-verified challenge and device key signature for a short-lived HTTPS admin session.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param input - Verified challenge ID and Ed25519 signature over `proofChallenge`.
   * @returns Short-lived revocable HTTPS admin session credential.
   */
  async exchangeAdminSession(deviceToken: string, input: {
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
    const response = await this.postJson('/v1/org/admin-session/exchange', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Exchanging SSH challenge for admin session failed')
    }
    return z.object({
      sessionId: z.uuid(),
      sessionToken: z.string().min(1),
      tenantId: z.string().min(1),
      memberId: z.string().min(1),
      deviceId: z.uuid(),
      sshPrincipal: z.string().min(1),
      grantGeneration: z.number().int().positive(),
      registerGeneration: z.number().int().positive(),
      expiresAt: z.iso.datetime(),
    }).strict().parse(response.body)
  }

  /**
   * Revoke one of the authenticated member's own devices while leaving other devices usable.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param deviceId - Target device UUID owned by the authenticated member.
   * @param reason - Optional revocation reason.
   * @returns Revoked device record.
   */
  async revokeOwnDevice(deviceToken: string, deviceId: string, reason?: string): Promise<RedactedOrgDevice> {
    const response = await this.postJson(
      '/v1/org/devices/revoke-self',
      reason === undefined ? { deviceId } : { deviceId, reason },
      `Bearer ${deviceToken}`,
    )
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Revoking own device failed')
    }
    return z.object({ device: redactedOrgDeviceSchema }).strict().parse(response.body).device
  }

  /**
   * Revoke a single device as an SSH-verified administrator.
   *
   * @param adminSessionToken - Active SSH-verified HTTPS administration session token.
   * @param deviceId - Target device UUID.
   * @param reason - Optional revocation reason.
   * @returns Revoked device record.
   */
  async revokeDeviceAsAdmin(adminSessionToken: string, deviceId: string, reason?: string): Promise<RedactedOrgDevice> {
    const response = await this.postJson(
      '/v1/org/devices/revoke',
      reason === undefined ? { deviceId } : { deviceId, reason },
      `Bearer ${adminSessionToken}`,
    )
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Revoking organization device failed')
    }
    return z.object({ device: redactedOrgDeviceSchema }).strict().parse(response.body).device
  }

  /**
   * Remove an organization member as an SSH-verified administrator, invalidating all their devices.
   *
   * @param adminSessionToken - Active SSH-verified HTTPS administration session token.
   * @param memberId - Member ID to remove.
   * @param reason - Optional removal reason.
   * @returns Removed member record and invalidated device IDs.
   */
  async removeMemberAsAdmin(adminSessionToken: string, memberId: string, reason?: string): Promise<{
    readonly member: OrgMemberRecord
    readonly revokedDeviceIds: readonly string[]
  }> {
    const response = await this.postJson(
      '/v1/org/members/remove',
      reason === undefined ? { memberId } : { memberId, reason },
      `Bearer ${adminSessionToken}`,
    )
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Removing organization member failed')
    }
    return z.object({
      member: orgMemberRecordSchema,
      revokedDeviceIds: z.array(z.uuid()),
    }).strict().parse(response.body)
  }

  /**
   * Request independent Linux manifest validation as an enrolled organization member.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param manifest - Portable release manifest.
   * @returns Independent Linux validation report.
   */
  async validateManifestAsMember(deviceToken: string, manifest: CloudReleaseManifest): Promise<CloudReleaseValidationReport> {
    const response = await this.postJson('/v1/org/validate', { manifest }, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Linux manifest validation failed')
    }
    const body = isRecord(response.body) ? response.body.validation : undefined
    return cloudReleaseValidationReportSchema.parse(body)
  }

  /**
   * Submit an employee or supported standing team revision for organization approval.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param input - Submission request ID, manifest, verified file bytes, audience scope, and confirmation flag.
   * @returns Persisted request record, staged revision, validation report, and idempotency flag.
   */
  async submitPublicationRequest(deviceToken: string, input: {
    readonly submissionRequestId: string
    readonly manifest: CloudReleaseManifest
    readonly files: ReadonlyMap<string, Buffer>
    readonly fileDisclosures?: ReadonlyMap<string, Partial<DisclosureMetadata>> | undefined
    readonly audienceScope?: PublicationAudienceScope | undefined
    readonly organizationWideConfirmed?: boolean | undefined
    readonly baseActiveRevisionId?: string | undefined
    readonly includeCapabilityDetails?: boolean | undefined
    readonly includeConnectorDetails?: boolean | undefined
    readonly includeProjectDetails?: boolean | undefined
  }): Promise<{
    readonly request: PublicationRequestRecord
    readonly revision: DeploymentRevisionRecord
    readonly validation: CloudReleaseValidationReport
    readonly idempotentReplay: boolean
  }> {
    const encodedFiles = Array.from(input.files.entries()).map(([relativePath, buffer]) => {
      const fileDisclosure = input.fileDisclosures?.get(relativePath)
      return {
        relativePath,
        contentBase64: buffer.toString('base64'),
        ...(fileDisclosure !== undefined ? { disclosure: fileDisclosure } : {}),
      }
    })
    const response = await this.postJson('/v1/org/requests/submit', {
      submissionRequestId: input.submissionRequestId,
      manifest: input.manifest,
      files: encodedFiles,
      ...(input.audienceScope !== undefined ? { audienceScope: input.audienceScope } : {}),
      ...(input.organizationWideConfirmed !== undefined ? { organizationWideConfirmed: input.organizationWideConfirmed } : {}),
      ...(input.baseActiveRevisionId !== undefined ? { baseActiveRevisionId: input.baseActiveRevisionId } : {}),
      ...(input.includeCapabilityDetails === true ? { includeCapabilityDetails: true } : {}),
      ...(input.includeConnectorDetails === true ? { includeConnectorDetails: true } : {}),
      ...(input.includeProjectDetails === true ? { includeProjectDetails: true } : {}),
    }, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Submitting cloud publication request failed')
    }
    return z.object({
      request: publicationRequestRecordSchema,
      revision: deploymentRevisionRecordSchema,
      validation: cloudReleaseValidationReportSchema,
      idempotentReplay: z.boolean(),
    }).strict().parse(response.body)
  }

  /**
   * List visible publication requests from the server-backed Linux inbox.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param filter - Optional status filter or search query (including request ID lookup).
   * @returns Pending count, host-admin indicator, and matching request records.
   */
  async listPublicationRequests(
    deviceToken: string,
    filter?: {
      readonly status?: PublicationRequestRecord['status'] | undefined
      readonly query?: string | undefined
      readonly includeCapabilityDetails?: boolean | undefined
      readonly includeConnectorDetails?: boolean | undefined
      readonly includeProjectDetails?: boolean | undefined
    },
  ): Promise<{
    readonly pendingCount: number
    readonly isHostAdmin: boolean
    readonly requests: readonly PublicationRequestRecord[]
  }> {
    const response = await this.postJson('/v1/org/requests/list', filter ?? {}, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Listing cloud approval inbox failed')
    }
    return z.object({
      pendingCount: z.number().int().nonnegative(),
      isHostAdmin: z.boolean(),
      requests: z.array(publicationRequestRecordSchema),
    }).strict().parse(response.body)
  }

  /**
   * Fetch one publication request by exact request ID.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param requestId - Exact request ID from the inbox or Feishu reminder DM.
   * @param options - Optional wire projection flags.
   * @returns Publication request record.
   */
  async getPublicationRequest(
    deviceToken: string,
    requestId: string,
    options?: {
      readonly includeCapabilityDetails?: boolean | undefined
      readonly includeConnectorDetails?: boolean | undefined
      readonly includeProjectDetails?: boolean | undefined
    },
  ): Promise<PublicationRequestRecord> {
    const payload = {
      requestId,
      ...(options?.includeCapabilityDetails === true ? { includeCapabilityDetails: true } : {}),
      ...(options?.includeConnectorDetails === true ? { includeConnectorDetails: true } : {}),
      ...(options?.includeProjectDetails === true ? { includeProjectDetails: true } : {}),
    }
    const response = await this.postJson('/v1/org/requests/get', payload, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Looking up publication request failed')
    }
    return z.object({ request: publicationRequestRecordSchema }).strict().parse(response.body).request
  }

  /**
   * Approve or reject a pending publication request bound to its exact candidate revision,
   * manifest digest, and audience using an active SSH-verified admin session.
   *
   * @param adminSessionToken - Active SSH-verified HTTPS administration session token.
   * @param input - Exact bound decision payload.
   * @returns Stored decision result, concurrent loser flag, and optional activation state.
   */
  async decidePublicationRequest(adminSessionToken: string, input: {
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
    readonly includeCapabilityDetails?: boolean | undefined
    readonly includeConnectorDetails?: boolean | undefined
    readonly includeProjectDetails?: boolean | undefined
  }): Promise<{
    readonly alreadyDecided: boolean
    readonly request: PublicationRequestRecord
    readonly active?: ActiveDeploymentState | undefined
    readonly revision?: DeploymentRevisionRecord | undefined
  }> {
    const response = await this.postJson('/v1/org/requests/decide', input, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Recording publication decision failed')
    }
    return z.object({
      alreadyDecided: z.boolean(),
      request: publicationRequestRecordSchema,
      active: activeDeploymentStateSchema.optional(),
      revision: deploymentRevisionRecordSchema.optional(),
    }).strict().parse(response.body)
  }

  /**
   * Activate a previously approved publication request with an active SSH-verified admin session.
   *
   * @param adminSessionToken - Active SSH-verified HTTPS administration session token.
   * @param input - Request ID and optional ingress enable flag.
   * @returns Updated request record, active state, revision, and idempotency flag.
   */
  async activateApprovedRequest(adminSessionToken: string, input: {
    readonly requestId: string
    readonly enableIngress?: boolean | undefined
    readonly includeCapabilityDetails?: boolean | undefined
    readonly includeConnectorDetails?: boolean | undefined
    readonly includeProjectDetails?: boolean | undefined
  }): Promise<{
    readonly request: PublicationRequestRecord
    readonly active?: ActiveDeploymentState | undefined
    readonly revision?: DeploymentRevisionRecord | undefined
    readonly idempotentReplay: boolean
  }> {
    const response = await this.postJson('/v1/org/requests/activate', input, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Activating approved publication request failed')
    }
    return z.object({
      request: publicationRequestRecordSchema,
      active: activeDeploymentStateSchema.optional(),
      revision: deploymentRevisionRecordSchema.optional(),
      idempotentReplay: z.boolean(),
    }).strict().parse(response.body)
  }

  /**
   * Check whether the authenticated member is permitted by the approved audience of a published revision.
   *
   * @param deviceToken - Active enrolled device bearer token.
   * @param input - Optional revision ID, server-verified taskId, deliveryKey, or forbidden requesterMemberId.
   * @returns Allowed revision access summary (throws `ResidentAdminClientError` 403 when denied).
   */
  async checkRevisionAccess(deviceToken: string, input?: {
    readonly revisionId?: string | undefined
    readonly taskId?: string | undefined
    readonly deliveryKey?: string | undefined
    readonly requesterMemberId?: string | undefined
  }): Promise<{
    readonly allowed: true
    readonly revisionId: string
    readonly audienceScope: PublicationAudienceScope
  }> {
    const response = await this.postJson('/v1/org/deployments/check-access', input ?? {}, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Revision audience access denied')
    }
    return z.object({
      access: z.object({
        allowed: z.literal(true),
        revisionId: z.string().min(1),
        audienceScope: publicationAudienceScopeSchema,
      }).strict(),
    }).strict().parse(response.body).access
  }

  /**
   * Trigger a test private Feishu DM reminder to the authenticated administrator during setup.
   *
   * @param adminSessionToken - Active SSH-verified HTTPS administration session token.
   * @returns Live delivery outcome returned by ingress.
   */
  async sendTestAdminDm(adminSessionToken: string): Promise<IngressNotificationDeliveryResult> {
    const response = await this.postJson('/v1/org/notifications/test-dm', {}, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Sending test administrator DM failed')
    }
    return z.object({
      eventId: z.string().min(1),
      status: z.enum(['sent', 'uncertain', 'unbound', 'ineligible', 'failed']),
      retryable: z.boolean().optional(),
      providerMessageId: z.string().min(1).nullable().optional(),
      resolvedChatId: z.string().min(1).nullable().optional(),
      error: z.string().nullable().optional(),
    }).strict().parse(response.body)
  }

  /**
   * List cloud tasks authorized for this enrolled organization device.
   *
   * @param deviceToken - Revocable member device credential.
   * @param filter - Optional projectCode filter.
   * @returns Authorized task progress and artifact summaries.
   */
  async listCloudTasks(
    deviceToken: string,
    filter?: { readonly projectCode?: string | undefined },
  ): Promise<readonly AuthorizedCloudTaskView[]> {
    const response = await this.postJson('/v1/org/tasks/list', filter ?? {}, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Listing authorized cloud tasks failed')
    }
    return z.object({ tasks: z.array(authorizedCloudTaskViewSchema) }).strict().parse(response.body).tasks
  }

  /**
   * Read progress, attachments metadata, and authorized artifacts for one cloud task.
   *
   * @param deviceToken - Revocable member device credential.
   * @param taskId - Task identifier.
   * @returns Authorized task progress view.
   */
  async getCloudTask(deviceToken: string, taskId: string): Promise<AuthorizedCloudTaskView> {
    const response = await this.postJson('/v1/org/tasks/get', { taskId }, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Reading cloud task progress failed')
    }
    return z.object({ task: authorizedCloudTaskViewSchema }).strict().parse(response.body).task
  }

  /**
   * List saved follow-up clarifications visible to this enrolled organization device.
   *
   * @param deviceToken - Revocable member device credential.
   * @param filter - Optional project, task, or state filter.
   * @returns Persisted clarification records ordered newest first.
   */
  async listCloudClarifications(
    deviceToken: string,
    filter?: {
      readonly projectCode?: string | undefined
      readonly taskId?: string | undefined
      readonly state?: CloudClarificationState | undefined
    },
  ): Promise<readonly PublicCloudClarificationView[]> {
    const response = await this.postJson('/v1/org/clarifications/list', filter ?? {}, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Listing saved clarifications failed')
    }
    return z.object({ clarifications: z.array(publicCloudClarificationViewSchema) }).strict().parse(response.body).clarifications
  }

  /**
   * Submit an authenticated answer from the authorized asker to resume a paused cloud task.
   *
   * @param deviceToken - Revocable member device credential.
   * @param input - Clarification ID and bounded answer text.
   * @returns Persisted clarification and resumed task execution outcome.
   */
  async answerCloudClarification(
    deviceToken: string,
    input: { readonly clarificationId: string; readonly answerText: string },
  ): Promise<{
    readonly clarification: PublicCloudClarificationView
    readonly replayed: boolean
    readonly resumedDeliveryKey: string
    readonly taskId: string
    readonly sessionId: string
    readonly executionStatus: 'admitted' | 'completed' | 'failed' | 'cancelled'
    readonly resultText: string | null
    readonly deliveryStatus?: 'pending' | 'sent' | 'unknown' | 'suppressed' | undefined
    readonly deliveryReceiptKind?: 'none' | 'platform_message_id' | 'platform_accepted' | 'recipient_confirmed' | undefined
    readonly deliveryDestination?: string | null | undefined
  }> {
    const response = await this.postJson('/v1/org/clarifications/answer', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Answering saved clarification failed')
    }
    return z.object({
      clarification: publicCloudClarificationViewSchema,
      replayed: z.boolean(),
      resumedDeliveryKey: z.string().min(1),
      taskId: z.string().min(1),
      sessionId: z.string().min(1),
      executionStatus: z.enum(['admitted', 'completed', 'failed', 'cancelled']),
      resultText: z.string().nullable(),
      deliveryStatus: z.enum(['pending', 'sent', 'unknown', 'suppressed']).optional(),
      deliveryReceiptKind: z.enum(['none', 'platform_message_id', 'platform_accepted', 'recipient_confirmed']).optional(),
      deliveryDestination: z.string().min(1).nullable().optional(),
    }).strict().parse(response.body)
  }

  /**
   * List immutable artifact versions authorized for this enrolled organization device.
   *
   * @param deviceToken - Revocable member device credential.
   * @param filter - Optional taskId or projectCode filter.
   * @returns Authorized immutable artifact metadata views.
   */
  async listCloudArtifacts(
    deviceToken: string,
    filter?: { readonly taskId?: string | undefined; readonly projectCode?: string | undefined },
  ): Promise<readonly PublicArtifactVersionView[]> {
    const response = await this.postJson('/v1/org/artifacts/list', filter ?? {}, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Listing authorized artifacts failed')
    }
    return z.object({ artifacts: z.array(publicArtifactVersionViewSchema) }).strict().parse(response.body).artifacts
  }

  /**
   * Download one bounded, digest-verified chunk of an immutable cloud artifact version.
   *
   * @param deviceToken - Revocable member device credential.
   * @param input - Exact task, artifact version, expected SHA-256, and byte range.
   * @returns Bounded base64 chunk with per-chunk and full-file digest metadata.
   */
  async readCloudArtifactChunk(
    deviceToken: string,
    input: {
      readonly taskId: string
      readonly artifactId: string
      readonly version: number
      readonly expectedSha256: string
      readonly offset: number
      readonly length: number
    },
  ): Promise<ArtifactDownloadChunkResult> {
    const response = await this.postJson('/v1/org/artifacts/chunk', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Downloading artifact chunk failed')
    }
    return z.object({ chunk: artifactDownloadChunkSchema }).strict().parse(response.body).chunk
  }

  /**
   * Request private-to-group publication of a completed task's summary text or immutable artifact version.
   *
   * @param deviceToken - Enrolled device credential of the task owner.
   * @param input - Exact task, bound group destination, and text/artifact payload.
   * @param surface - Requesting surface for audit logging.
   * @returns Created or deduplicated durable project publication record.
   */
  async requestProjectPublication(
    deviceToken: string,
    input: SubmitProjectPublicationInput,
    surface: 'desktop_broker' | 'cli_request' = 'desktop_broker',
  ): Promise<{ readonly record: CloudProjectPublicationRecord; readonly deduplicated: boolean }> {
    const response = await this.postJson(
      '/v1/org/project-publications/request',
      { ...input, surface },
      `Bearer ${deviceToken}`,
    )
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Submitting project publication request failed')
    }
    return z.object({
      record: cloudProjectPublicationRecordSchema,
      deduplicated: z.boolean(),
    }).strict().parse(response.body)
  }

  /**
   * List project publication requests visible to this enrolled member (as requester or designated manager).
   *
   * @param deviceToken - Enrolled member device credential.
   * @param filter - Optional status or project filter.
   * @returns Visible requests and pending manager count.
   */
  async listProjectPublications(
    deviceToken: string,
    filter?: {
      readonly status?: ProjectPublicationState | undefined
      readonly projectCode?: string | undefined
      readonly includeProjectDetails?: boolean | undefined
    },
  ): Promise<{
    readonly requests: readonly (CloudProjectPublicationRecord & { readonly viewerRole: 'manager' | 'requester' | 'both' })[]
    readonly pendingManagerCount: number
  }> {
    const payload: Record<string, unknown> = {
      ...(filter?.status !== undefined ? { status: filter.status } : {}),
      ...(filter?.projectCode !== undefined ? { projectCode: filter.projectCode } : {}),
      ...(filter?.includeProjectDetails === true ? { includeProjectDetails: true } : {}),
    }
    const response = await this.postJson(
      '/v1/org/project-publications/list',
      payload,
      `Bearer ${deviceToken}`,
    )
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Listing project publications failed')
    }
    return z.object({
      requests: z.array(projectPublicationViewerSchema),
      pendingManagerCount: z.number().int().nonnegative(),
    }).strict().parse(response.body)
  }

  /**
   * Read one project publication request for an enrolled requester or designated manager.
   *
   * @param deviceToken - Enrolled member device credential.
   * @param publicationId - Project publication UUID.
   * @param options - Optional manifest `v6` project-detail negotiation flag.
   * @returns Matching project publication record and viewer role.
   */
  async getProjectPublication(
    deviceToken: string,
    publicationId: string,
    options?: { readonly includeProjectDetails?: boolean | undefined },
  ): Promise<CloudProjectPublicationRecord & { readonly viewerRole: 'manager' | 'requester' | 'both' }> {
    const response = await this.postJson(
      '/v1/org/project-publications/get',
      {
        publicationId,
        ...(options?.includeProjectDetails === true ? { includeProjectDetails: true } : {}),
      },
      `Bearer ${deviceToken}`,
    )
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Reading project publication failed')
    }
    return z.object({ record: projectPublicationViewerSchema }).strict().parse(response.body).record
  }

  /**
   * Request a single-use, short-lived confirmation challenge bound to the enrolled manager device,
   * exact project publication, and exact decision or reconciliation action.
   *
   * @param deviceToken - Enrolled device credential of the designated project manager.
   * @param input - Pinned publication coordinates and exact intended action.
   * @returns Single-use challenge containing `proofPayload` to sign with the enrolled device key.
   */
  async issueProjectPublicationChallenge(
    deviceToken: string,
    input: IssueProjectPublicationChallengeInput,
  ): Promise<ProjectPublicationActionChallenge> {
    const response = await this.postJson(
      '/v1/org/project-publications/challenge',
      { ...input },
      `Bearer ${deviceToken}`,
    )
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Issuing project publication confirmation challenge failed')
    }
    return z.object({
      challenge: z.object({
        challengeId: z.uuid(),
        deviceId: z.uuid(),
        nonce: z.string().min(1),
        expiresAt: z.iso.datetime(),
        proofPayload: z.string().min(1),
      }).strict(),
    }).strict().parse(response.body).challenge
  }

  /**
   * Submit a designated manager's approval or rejection for a pending project publication.
   * Requires a server-verifiable action-bound `actionProof` in `input`.
   *
   * @param deviceToken - Optional enrolled device credential (must match `actionProof.deviceId` if supplied).
   * @param input - Exact pinned task, revision, destination, digest assertions, and `actionProof`.
   * @returns Updated durable publication record.
   */
  async decideProjectPublication(
    deviceToken: string | undefined,
    input: DecideProjectPublicationInput,
  ): Promise<{ readonly record: CloudProjectPublicationRecord }> {
    const response = await this.postJson(
      '/v1/org/project-publications/decide',
      { ...input },
      deviceToken !== undefined && deviceToken.trim() !== '' ? `Bearer ${deviceToken}` : undefined,
    )
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Project publication decision failed')
    }
    return z.object({ record: cloudProjectPublicationRecordSchema }).strict().parse(response.body)
  }

  /**
   * Trigger dispatch of an approved project publication after live pre-send checks.
   *
   * @param deviceToken - Enrolled device credential of requester or designated manager.
   * @param publicationId - Project publication UUID.
   * @returns Updated durable publication record.
   */
  async dispatchProjectPublication(
    deviceToken: string,
    publicationId: string,
  ): Promise<{ readonly record: CloudProjectPublicationRecord }> {
    const response = await this.postJson(
      '/v1/org/project-publications/dispatch',
      { publicationId },
      `Bearer ${deviceToken}`,
    )
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Dispatching project publication failed')
    }
    return z.object({ record: cloudProjectPublicationRecordSchema }).strict().parse(response.body)
  }

  /**
   * Reconcile an uncertain project publication delivery as an active designated manager.
   * Requires a server-verifiable action-bound `actionProof` in `input`.
   *
   * @param deviceToken - Optional enrolled device credential (must match `actionProof.deviceId` if supplied).
   * @param input - Reconciliation outcome, reason, optional confirmed `platformMessageId`, and `actionProof`.
   * @returns Reconciled durable publication record.
   */
  async reconcileProjectPublication(
    deviceToken: string | undefined,
    input: ReconcileProjectPublicationInput,
  ): Promise<{ readonly record: CloudProjectPublicationRecord }> {
    const response = await this.postJson(
      '/v1/org/project-publications/reconcile',
      { ...input },
      deviceToken !== undefined && deviceToken.trim() !== '' ? `Bearer ${deviceToken}` : undefined,
    )
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Reconciling project publication failed')
    }
    return z.object({ record: cloudProjectPublicationRecordSchema }).strict().parse(response.body)
  }

  /**
   * Read the truthful Phase C capability readiness snapshot as an enrolled organization device.
   *
   * @param deviceToken - Enrolled organization device credential.
   * @returns Verified Linux Phase C capability readiness snapshot.
   */
  async getOrgPhaseCReadiness(deviceToken: string): Promise<CloudPhaseCReadinessSnapshot> {
    const response = await this.postJson('/v1/org/phase-c/capabilities', {}, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Reading Phase C capabilities failed')
    }
    return cloudPhaseCReadinessSchema.parse(response.body)
  }

  /**
   * Read the truthful Phase C capability readiness snapshot using an administrator credential.
   *
   * @param adminCredential - SSH-verified admin session token or legacy admin token.
   * @returns Verified Linux Phase C capability readiness snapshot.
   */
  async getAdminPhaseCReadiness(adminCredential: string): Promise<CloudPhaseCReadinessSnapshot> {
    const response = await this.postJson('/v1/admin/phase-c/capabilities', {}, `Bearer ${adminCredential}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Reading Phase C capabilities failed')
    }
    return cloudPhaseCReadinessSchema.parse(response.body)
  }

  /**
   * List durable cloud schedules visible to the authenticated organization member.
   *
   * @param deviceToken - Enrolled organization device credential.
   * @param filter - Optional project or lifecycle state filter.
   * @returns Matching schedule records.
   */
  async listOrgSchedules(
    deviceToken: string,
    filter: {
      readonly projectCode?: string | undefined
      readonly state?: CloudScheduleState | undefined
    } = {},
  ): Promise<{ readonly schedules: readonly CloudScheduleRecord[] }> {
    const response = await this.postJson('/v1/org/schedules/list', filter, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Listing schedules failed')
    }
    return z.object({ schedules: z.array(cloudScheduleRecordSchema) }).strict().parse(response.body)
  }

  /**
   * Read one cloud schedule and its recent occurrence records.
   *
   * @param deviceToken - Enrolled organization device credential.
   * @param scheduleRuleId - Schedule UUID.
   * @returns Schedule record and ordered occurrence history.
   */
  async getOrgSchedule(
    deviceToken: string,
    scheduleRuleId: string,
  ): Promise<{
    readonly schedule: CloudScheduleRecord
    readonly occurrences: readonly CloudScheduleOccurrenceRecord[]
  }> {
    const response = await this.postJson('/v1/org/schedules/get', { scheduleRuleId }, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Reading schedule detail failed')
    }
    return z.object({
      schedule: cloudScheduleRecordSchema,
      occurrences: z.array(cloudScheduleOccurrenceRecordSchema),
    }).strict().parse(response.body)
  }

  /**
   * List scheduled occurrence records visible to the authenticated organization member.
   *
   * @param deviceToken - Enrolled organization device credential.
   * @param filter - Optional schedule, project, or delivery status filter.
   * @returns Matching scheduled occurrences.
   */
  async listOrgScheduleOccurrences(
    deviceToken: string,
    filter: {
      readonly scheduleRuleId?: string | undefined
      readonly projectCode?: string | undefined
      readonly deliveryStatus?: CloudScheduleOccurrenceRecord['deliveryStatus'] | undefined
    } = {},
  ): Promise<{ readonly occurrences: readonly CloudScheduleOccurrenceRecord[] }> {
    const response = await this.postJson('/v1/org/schedules/occurrences/list', filter, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Listing schedule occurrences failed')
    }
    return z.object({ occurrences: z.array(cloudScheduleOccurrenceRecordSchema) }).strict().parse(response.body)
  }

  /**
   * Create a new tenant-owned cloud schedule using an SSH-verified administrator session.
   *
   * @param adminSessionToken - SSH-verified administrator session token.
   * @param input - Validated schedule definition, recipient, and stop conditions.
   * @returns Persisted schedule record.
   */
  async createSchedule(
    adminSessionToken: string,
    input: CreateCloudScheduleInput,
  ): Promise<{ readonly schedule: CloudScheduleRecord }> {
    const response = await this.postJson('/v1/admin/schedules/create', input, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Creating schedule failed')
    }
    return z.object({ schedule: cloudScheduleRecordSchema }).strict().parse(response.body)
  }

  /**
   * Modify an existing cloud schedule using an SSH-verified administrator session.
   *
   * @param adminSessionToken - SSH-verified administrator session token.
   * @param input - Schedule UUID and fields to update.
   * @returns Updated schedule record.
   */
  async updateSchedule(
    adminSessionToken: string,
    input: UpdateCloudScheduleInput,
  ): Promise<{ readonly schedule: CloudScheduleRecord }> {
    const response = await this.postJson('/v1/admin/schedules/update', input, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Updating schedule failed')
    }
    return z.object({ schedule: cloudScheduleRecordSchema }).strict().parse(response.body)
  }

  /**
   * Permanently stop a cloud schedule using an SSH-verified administrator session.
   *
   * @param adminSessionToken - SSH-verified administrator session token.
   * @param input - Schedule UUID and optional stop reason.
   * @returns Stopped schedule record.
   */
  async stopSchedule(
    adminSessionToken: string,
    input: { readonly scheduleRuleId: string; readonly reason?: string | undefined },
  ): Promise<{ readonly schedule: CloudScheduleRecord }> {
    const response = await this.postJson('/v1/admin/schedules/stop', input, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Stopping schedule failed')
    }
    return z.object({ schedule: cloudScheduleRecordSchema }).strict().parse(response.body)
  }

  /**
   * Manually trigger an active cloud schedule occurrence using an SSH-verified administrator session.
   *
   * @param adminSessionToken - SSH-verified administrator session token.
   * @param input - Schedule UUID and optional deterministic occurrence ISO timestamp.
   * @returns Persisted occurrence record after execution and delivery or hold.
   */
  async triggerSchedule(
    adminSessionToken: string,
    input: { readonly scheduleRuleId: string; readonly occurrenceAtOverride?: string | undefined },
  ): Promise<{ readonly occurrence: CloudScheduleOccurrenceRecord }> {
    const response = await this.postJson(
      '/v1/admin/schedules/trigger',
      input,
      `Bearer ${adminSessionToken}`,
      this.config.chatTimeoutMs,
    )
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Triggering schedule failed')
    }
    return z.object({ occurrence: cloudScheduleOccurrenceRecordSchema }).strict().parse(response.body)
  }

  /**
   * Reconcile an uncertain scheduled delivery (or independently confirm recipient receipt) using an admin session.
   *
   * @param adminSessionToken - SSH-verified administrator session token.
   * @param input - Occurrence key, reconciliation action, and optional operator note.
   * @returns Reconciled occurrence and refreshed schedule record.
   */
  async reconcileScheduleOccurrence(
    adminSessionToken: string,
    input: ReconcileCloudScheduleOccurrenceInput,
  ): Promise<{
    readonly occurrence: CloudScheduleOccurrenceRecord
    readonly schedule: CloudScheduleRecord | null
  }> {
    const response = await this.postJson('/v1/admin/schedules/reconcile', input, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Reconciling scheduled delivery failed')
    }
    return z.object({
      occurrence: cloudScheduleOccurrenceRecordSchema,
      schedule: cloudScheduleRecordSchema.nullable(),
    }).strict().parse(response.body)
  }

  /**
   * Read host-administrator tenant-wide schedule ceilings and project dispatcher enablement.
   *
   * @param adminSessionToken - SSH-verified host administrator session token.
   * @returns Current tenant schedule ceilings record.
   */
  async getTenantScheduleCeilings(
    adminSessionToken: string,
  ): Promise<{ readonly ceilings: TenantScheduleCeilingsRecord }> {
    const response = await this.postJson('/v1/admin/schedules/ceilings/get', {}, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Reading tenant schedule ceilings failed')
    }
    return z.object({ ceilings: tenantScheduleCeilingsSchema }).strict().parse(response.body)
  }

  /**
   * Update host-administrator tenant-wide schedule ceilings and Linux project dispatcher enablement.
   *
   * @param adminSessionToken - SSH-verified host administrator session token.
   * @param input - Partial ceiling and dispatcher updates.
   * @returns Updated tenant schedule ceilings record.
   */
  async setTenantScheduleCeilings(
    adminSessionToken: string,
    input: UpdateTenantScheduleCeilingsInput,
  ): Promise<{ readonly ceilings: TenantScheduleCeilingsRecord }> {
    const response = await this.postJson('/v1/admin/schedules/ceilings/set', input, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Updating tenant schedule ceilings failed')
    }
    return z.object({ ceilings: tenantScheduleCeilingsSchema }).strict().parse(response.body)
  }

  /**
   * List all provisioned dedicated project agent execution identities as an SSH-verified host admin.
   *
   * @param adminSessionToken - SSH-verified host administrator session token.
   * @returns Array of visible project agent identity views.
   */
  async listAdminProjectIdentities(
    adminSessionToken: string,
  ): Promise<{ readonly identities: readonly PublicProjectAgentIdentityView[] }> {
    const response = await this.postJson('/v1/admin/schedules/identities/list', {}, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Listing project agent identities failed')
    }
    return z.object({ identities: z.array(publicProjectAgentIdentityViewSchema) }).strict().parse(response.body)
  }

  /**
   * Provision a dedicated least-privilege project agent execution identity as an SSH-verified host admin.
   *
   * @param adminSessionToken - SSH-verified host administrator session token.
   * @param input - Project code, visible ACL, and delegation expiry.
   * @returns Public view of the newly provisioned identity.
   */
  async provisionProjectIdentity(
    adminSessionToken: string,
    input: ProvisionProjectIdentityInput,
  ): Promise<{ readonly identity: PublicProjectAgentIdentityView }> {
    const response = await this.postJson('/v1/admin/schedules/identities/provision', input, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Provisioning project agent identity failed')
    }
    return z.object({ identity: publicProjectAgentIdentityViewSchema }).strict().parse(response.body)
  }

  /**
   * Rotate a dedicated project agent execution identity credential generation as an SSH-verified host admin.
   *
   * @param adminSessionToken - SSH-verified host administrator session token.
   * @param input - Identity UUID and optional reason.
   * @returns Updated public identity view.
   */
  async rotateProjectIdentity(
    adminSessionToken: string,
    input: RotateProjectIdentityInput,
  ): Promise<{ readonly identity: PublicProjectAgentIdentityView }> {
    const response = await this.postJson('/v1/admin/schedules/identities/rotate', input, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Rotating project agent identity failed')
    }
    return z.object({ identity: publicProjectAgentIdentityViewSchema }).strict().parse(response.body)
  }

  /**
   * Renew a dedicated project agent execution identity delegation expiry as an SSH-verified host admin.
   *
   * @param adminSessionToken - SSH-verified host administrator session token.
   * @param input - Identity UUID and renewed expiry/TTL.
   * @returns Updated public identity view.
   */
  async renewProjectIdentity(
    adminSessionToken: string,
    input: RenewProjectIdentityInput,
  ): Promise<{ readonly identity: PublicProjectAgentIdentityView }> {
    const response = await this.postJson('/v1/admin/schedules/identities/renew', input, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Renewing project agent identity failed')
    }
    return z.object({ identity: publicProjectAgentIdentityViewSchema }).strict().parse(response.body)
  }

  /**
   * Independently disable a dedicated project agent execution identity as an SSH-verified host admin.
   *
   * @param adminSessionToken - SSH-verified host administrator session token.
   * @param input - Identity UUID and optional reason.
   * @returns Updated disabled identity view.
   */
  async disableProjectIdentity(
    adminSessionToken: string,
    input: ProjectIdentityLifecycleMutationInput,
  ): Promise<{ readonly identity: PublicProjectAgentIdentityView }> {
    const response = await this.postJson('/v1/admin/schedules/identities/disable', input, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Disabling project agent identity failed')
    }
    return z.object({ identity: publicProjectAgentIdentityViewSchema }).strict().parse(response.body)
  }

  /**
   * Re-enable a previously disabled (never revoked) project agent identity as an SSH-verified host admin.
   *
   * @param adminSessionToken - SSH-verified host administrator session token.
   * @param input - Identity UUID.
   * @returns Updated active identity view.
   */
  async enableProjectIdentity(
    adminSessionToken: string,
    input: ProjectIdentityLifecycleMutationInput,
  ): Promise<{ readonly identity: PublicProjectAgentIdentityView }> {
    const response = await this.postJson('/v1/admin/schedules/identities/enable', input, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Enabling project agent identity failed')
    }
    return z.object({ identity: publicProjectAgentIdentityViewSchema }).strict().parse(response.body)
  }

  /**
   * Permanently revoke a dedicated project agent execution identity as an SSH-verified host admin.
   *
   * @param adminSessionToken - SSH-verified host administrator session token.
   * @param input - Identity UUID and optional reason.
   * @returns Updated revoked identity view.
   */
  async revokeProjectIdentity(
    adminSessionToken: string,
    input: ProjectIdentityLifecycleMutationInput,
  ): Promise<{ readonly identity: PublicProjectAgentIdentityView }> {
    const response = await this.postJson('/v1/admin/schedules/identities/revoke', input, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Revoking project agent identity failed')
    }
    return z.object({ identity: publicProjectAgentIdentityViewSchema }).strict().parse(response.body)
  }

  /**
   * Emergency-disable any project schedule as an SSH-verified host administrator.
   *
   * @param adminSessionToken - SSH-verified host administrator session token.
   * @param input - Schedule UUID and optional reason.
   * @returns Updated suspended schedule record.
   */
  async emergencyDisableSchedule(
    adminSessionToken: string,
    input: { readonly scheduleRuleId: string; readonly reason?: string | undefined },
  ): Promise<{ readonly schedule: CloudScheduleRecord }> {
    const response = await this.postJson('/v1/admin/schedules/emergency-disable', input, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Emergency-disabling schedule failed')
    }
    return z.object({ schedule: cloudScheduleRecordSchema }).strict().parse(response.body)
  }

  /**
   * List P2 project-owned schedules, dedicated project agent identity, and tenant ceilings for
   * an authorized project member.
   *
   * @param deviceToken - Enrolled organization member device credential.
   * @param input - Target project code and optional state filter.
   * @returns Project schedules, visible identity ACL/status, ceilings, and dispatcher status.
   */
  async listProjectSchedules(
    deviceToken: string,
    input: { readonly projectCode: string; readonly state?: CloudScheduleState | undefined },
  ): Promise<{
    readonly schedules: readonly CloudScheduleRecord[]
    readonly identity: PublicProjectAgentIdentityView | null
    readonly ceilings: TenantScheduleCeilingsRecord
    readonly dispatcherEnabled: boolean
  }> {
    const response = await this.postJson('/v1/org/projects/schedules/list', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Listing project schedules failed')
    }
    return z.object({
      schedules: z.array(cloudScheduleRecordSchema),
      identity: publicProjectAgentIdentityViewSchema.nullable(),
      ceilings: tenantScheduleCeilingsSchema,
      dispatcherEnabled: z.boolean(),
    }).strict().parse(response.body)
  }

  /**
   * Read one P2 project-owned schedule, its occurrence history, and its project agent identity.
   *
   * @param deviceToken - Enrolled organization member device credential.
   * @param input - Project code and schedule UUID.
   * @returns Schedule detail, occurrence history, and project agent identity.
   */
  async getProjectSchedule(
    deviceToken: string,
    input: { readonly projectCode: string; readonly scheduleRuleId: string },
  ): Promise<{
    readonly schedule: CloudScheduleRecord
    readonly occurrences: readonly CloudScheduleOccurrenceRecord[]
    readonly identity: PublicProjectAgentIdentityView | null
  }> {
    const response = await this.postJson('/v1/org/projects/schedules/get', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Reading project schedule detail failed')
    }
    return z.object({
      schedule: cloudScheduleRecordSchema,
      occurrences: z.array(cloudScheduleOccurrenceRecordSchema),
      identity: publicProjectAgentIdentityViewSchema.nullable(),
    }).strict().parse(response.body)
  }

  /**
   * List occurrence execution history for a project's schedules visible to an enrolled member.
   *
   * @param deviceToken - Enrolled organization member device credential.
   * @param input - Project code and optional schedule or delivery status filter.
   * @returns Ordered project schedule occurrence history.
   */
  async listProjectScheduleOccurrences(
    deviceToken: string,
    input: {
      readonly projectCode: string
      readonly scheduleRuleId?: string | undefined
      readonly deliveryStatus?: CloudScheduleOccurrenceRecord['deliveryStatus'] | undefined
    },
  ): Promise<{ readonly occurrences: readonly CloudScheduleOccurrenceRecord[] }> {
    const response = await this.postJson('/v1/org/projects/schedules/occurrences/list', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Listing project schedule occurrences failed')
    }
    return z.object({ occurrences: z.array(cloudScheduleOccurrenceRecordSchema) }).strict().parse(response.body)
  }

  /**
   * Read the visible project agent identity ACL, lifecycle status, and tenant ceilings for a project.
   *
   * @param deviceToken - Enrolled organization member device credential.
   * @param projectCode - Target project code.
   * @returns Project agent identity view, ceilings, and dispatcher enablement.
   */
  async getProjectScheduleIdentity(
    deviceToken: string,
    projectCode: string,
  ): Promise<{
    readonly identity: PublicProjectAgentIdentityView | null
    readonly ceilings: TenantScheduleCeilingsRecord
    readonly dispatcherEnabled: boolean
  }> {
    const response = await this.postJson('/v1/org/projects/schedules/identity/get', { projectCode }, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Reading project schedule identity failed')
    }
    return z.object({
      identity: publicProjectAgentIdentityViewSchema.nullable(),
      ceilings: tenantScheduleCeilingsSchema,
      dispatcherEnabled: z.boolean(),
    }).strict().parse(response.body)
  }

  /**
   * Request a single-use Ed25519 signing challenge for a designated project manager schedule mutation.
   *
   * @param deviceToken - Enrolled designated project manager device credential.
   * @param input - Project code, action kind, and exact canonical payload.
   * @returns Challenge ID, binding digest, canonical `payloadToSign`, and expiry timestamp.
   */
  async requestProjectScheduleActionChallenge(
    deviceToken: string,
    input: {
      readonly projectCode: string
      readonly action: ProjectScheduleActionKind
      readonly payload: Readonly<Record<string, unknown>>
    },
  ): Promise<{
    readonly challengeId: string
    readonly bindingDigest: string
    readonly payloadToSign: string
    readonly expiresAt: string
  }> {
    const response = await this.postJson('/v1/org/projects/schedules/action-challenge', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Requesting project schedule action challenge failed')
    }
    return z.object({
      challengeId: z.uuid(),
      bindingDigest: z.string().regex(/^[0-9a-f]{64}$/),
      payloadToSign: z.string().min(1),
      expiresAt: z.iso.datetime(),
    }).strict().parse(response.body)
  }

  /**
   * Create a P2 project-owned schedule as a designated project manager using a signed single-use `actionProof`.
   *
   * @param deviceToken - Optional enrolled manager device bearer token (must match `actionProof.deviceId` if supplied).
   * @param input - Create payload including `actionProof`.
   * @returns Persisted project-owned schedule record.
   */
  async createProjectSchedule(
    deviceToken: string | undefined,
    input: CreateProjectScheduleInput & { readonly actionProof: ProjectScheduleActionProof },
  ): Promise<{ readonly schedule: CloudScheduleRecord }> {
    const response = await this.postJson(
      '/v1/org/projects/schedules/create',
      input,
      deviceToken !== undefined ? `Bearer ${deviceToken}` : undefined,
    )
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Creating project schedule failed')
    }
    return z.object({ schedule: cloudScheduleRecordSchema }).strict().parse(response.body)
  }

  /**
   * Update a P2 project-owned schedule as a designated project manager using a signed single-use `actionProof`.
   *
   * @param deviceToken - Optional enrolled manager device bearer token.
   * @param input - Update payload including `actionProof`.
   * @returns Updated project-owned schedule record.
   */
  async updateProjectSchedule(
    deviceToken: string | undefined,
    input: UpdateProjectScheduleInput & { readonly actionProof: ProjectScheduleActionProof },
  ): Promise<{ readonly schedule: CloudScheduleRecord }> {
    const response = await this.postJson(
      '/v1/org/projects/schedules/update',
      input,
      deviceToken !== undefined ? `Bearer ${deviceToken}` : undefined,
    )
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Updating project schedule failed')
    }
    return z.object({ schedule: cloudScheduleRecordSchema }).strict().parse(response.body)
  }

  /**
   * Stop a P2 project-owned schedule as a designated project manager using a signed single-use `actionProof`.
   *
   * @param deviceToken - Optional enrolled manager device bearer token.
   * @param input - Project code, schedule UUID, optional reason, and `actionProof`.
   * @returns Stopped project-owned schedule record.
   */
  async stopProjectSchedule(
    deviceToken: string | undefined,
    input: {
      readonly projectCode: string
      readonly scheduleRuleId: string
      readonly reason?: string | undefined
      readonly actionProof: ProjectScheduleActionProof
    },
  ): Promise<{ readonly schedule: CloudScheduleRecord }> {
    const response = await this.postJson(
      '/v1/org/projects/schedules/stop',
      input,
      deviceToken !== undefined ? `Bearer ${deviceToken}` : undefined,
    )
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Stopping project schedule failed')
    }
    return z.object({ schedule: cloudScheduleRecordSchema }).strict().parse(response.body)
  }

  /**
   * Trigger a P2 project-owned schedule occurrence as a designated project manager using `actionProof`.
   *
   * @param deviceToken - Optional enrolled manager device bearer token.
   * @param input - Project code, schedule UUID, optional deterministic occurrence timestamp, and `actionProof`.
   * @returns Persisted occurrence record.
   */
  async triggerProjectSchedule(
    deviceToken: string | undefined,
    input: {
      readonly projectCode: string
      readonly scheduleRuleId: string
      readonly occurrenceAtOverride?: string | undefined
      readonly actionProof: ProjectScheduleActionProof
    },
  ): Promise<{ readonly occurrence: CloudScheduleOccurrenceRecord }> {
    const response = await this.postJson(
      '/v1/org/projects/schedules/trigger',
      input,
      deviceToken !== undefined ? `Bearer ${deviceToken}` : undefined,
      this.config.chatTimeoutMs,
    )
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Triggering project schedule failed')
    }
    return z.object({ occurrence: cloudScheduleOccurrenceRecordSchema }).strict().parse(response.body)
  }

  /**
   * Reconcile an uncertain, platform-accepted, or recipient-drifted project schedule occurrence as a
   * designated project manager using `actionProof`.
   *
   * @param deviceToken - Optional enrolled manager device bearer token.
   * @param input - Project code, occurrence key, action, optional note, and `actionProof`.
   * @returns Updated occurrence and refreshed schedule record.
   */
  async reconcileProjectScheduleOccurrence(
    deviceToken: string | undefined,
    input: ReconcileCloudScheduleOccurrenceInput & {
      readonly projectCode: string
      readonly actionProof: ProjectScheduleActionProof
    },
  ): Promise<{
    readonly occurrence: CloudScheduleOccurrenceRecord
    readonly schedule: CloudScheduleRecord | null
  }> {
    const response = await this.postJson(
      '/v1/org/projects/schedules/reconcile',
      input,
      deviceToken !== undefined ? `Bearer ${deviceToken}` : undefined,
    )
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Reconciling project schedule occurrence failed')
    }
    return z.object({
      occurrence: cloudScheduleOccurrenceRecordSchema,
      schedule: cloudScheduleRecordSchema.nullable(),
    }).strict().parse(response.body)
  }

  /**
   * Read the tenant's non-secret DingTalk route config, live listener state, verified participants,
   * and bound group routes as an enrolled organization device.
   *
   * @param deviceToken - Enrolled organization device credential.
   * @returns DingTalk channel status snapshot.
   */
  async getOrgDingTalkStatus(deviceToken: string): Promise<{
    readonly routeConfig: CloudDingTalkRouteConfig | null
    readonly listenerState: 'active' | 'stopped' | 'not_configured' | 'unknown'
    readonly proactiveQualified: boolean
    readonly participants: readonly DingTalkParticipantGrantRecord[]
    readonly groupRoutes: readonly BoundDingTalkGroupRoute[]
  }> {
    const response = await this.postJson('/v1/org/dingtalk/status', {}, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Reading DingTalk channel status failed')
    }
    return z.object({
      routeConfig: cloudDingTalkRouteConfigSchema.nullable(),
      listenerState: z.enum(['active', 'stopped', 'not_configured', 'unknown']),
      proactiveQualified: z.boolean(),
      participants: z.array(dingTalkParticipantGrantRecordSchema),
      groupRoutes: z.array(boundDingTalkGroupRouteSchema),
    }).strict().parse(response.body)
  }

  /**
   * Configure non-secret DingTalk route settings using an SSH-verified administrator session.
   *
   * @param adminSessionToken - SSH-verified administrator session token.
   * @param input - Non-secret DingTalk route settings (`clientId`, `corpId`, flags).
   * @returns Persisted DingTalk route config.
   */
  async configureDingTalkRoute(
    adminSessionToken: string,
    input: ConfigureCloudDingTalkRouteInput,
  ): Promise<{ readonly routeConfig: CloudDingTalkRouteConfig }> {
    const response = await this.postJson('/v1/admin/dingtalk/route/configure', input, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Configuring DingTalk route failed')
    }
    return z.object({ routeConfig: cloudDingTalkRouteConfigSchema }).strict().parse(response.body)
  }

  /**
   * Begin a single-use 1:1 DM DingTalk member verification challenge using an admin session.
   *
   * @param adminSessionToken - SSH-verified administrator session token.
   * @param input - Project, label, optional org memberId, and optional TTL.
   * @returns Redacted challenge, one-time code, and instruction.
   */
  async beginDingTalkParticipant(
    adminSessionToken: string,
    input: {
      readonly projectCode: string
      readonly label: string
      readonly memberId?: string | undefined
      readonly ttlMs?: number | undefined
    },
  ): Promise<{
    readonly challenge: RedactedDingTalkParticipantChallenge
    readonly verificationCode: string
    readonly instruction: string
  }> {
    const response = await this.postJson('/v1/admin/dingtalk/participants/begin', input, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Starting DingTalk member verification failed')
    }
    return z.object({
      challenge: redactedDingTalkParticipantChallengeSchema,
      verificationCode: z.string().min(1),
      instruction: z.string().min(1),
    }).strict().parse(response.body)
  }

  /**
   * Read the status of a DingTalk member verification challenge using an admin session.
   *
   * @param adminSessionToken - SSH-verified administrator session token.
   * @param challengeId - Challenge UUID.
   * @returns Redacted challenge record.
   */
  async getDingTalkParticipantStatus(
    adminSessionToken: string,
    challengeId: string,
  ): Promise<{ readonly challenge: RedactedDingTalkParticipantChallenge }> {
    const response = await this.postJson('/v1/admin/dingtalk/participants/status', { challengeId }, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Polling DingTalk member verification failed')
    }
    return z.object({ challenge: redactedDingTalkParticipantChallengeSchema }).strict().parse(response.body)
  }

  /**
   * Cancel a pending or captured DingTalk member verification challenge.
   *
   * @param adminSessionToken - SSH-verified administrator session token.
   * @param challengeId - Challenge UUID.
   * @returns Updated challenge record.
   */
  async cancelDingTalkParticipant(
    adminSessionToken: string,
    challengeId: string,
  ): Promise<{ readonly challenge: RedactedDingTalkParticipantChallenge }> {
    const response = await this.postJson('/v1/admin/dingtalk/participants/cancel', { challengeId }, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Cancelling DingTalk member verification failed')
    }
    return z.object({ challenge: redactedDingTalkParticipantChallengeSchema }).strict().parse(response.body)
  }

  /**
   * Confirm a captured DingTalk member verification challenge and activate the participant grant.
   *
   * @param adminSessionToken - SSH-verified administrator session token.
   * @param challengeId - Captured challenge UUID.
   * @returns Activated participant grant and confirmed challenge record.
   */
  async confirmDingTalkParticipant(
    adminSessionToken: string,
    challengeId: string,
  ): Promise<{
    readonly grant: DingTalkParticipantGrantRecord
    readonly challenge: RedactedDingTalkParticipantChallenge
  }> {
    const response = await this.postJson('/v1/admin/dingtalk/participants/confirm', { challengeId }, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Confirming DingTalk participant grant failed')
    }
    return z.object({
      grant: dingTalkParticipantGrantRecordSchema,
      challenge: redactedDingTalkParticipantChallengeSchema,
    }).strict().parse(response.body)
  }

  /**
   * Revoke an active DingTalk participant grant.
   *
   * @param adminSessionToken - SSH-verified administrator session token.
   * @param input - Grant UUID and optional revocation reason.
   * @returns Revoked grant record.
   */
  async revokeDingTalkParticipant(
    adminSessionToken: string,
    input: { readonly grantId: string; readonly reason?: string | undefined },
  ): Promise<{ readonly grant: DingTalkParticipantGrantRecord }> {
    const response = await this.postJson('/v1/admin/dingtalk/participants/revoke', input, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Revoking DingTalk participant grant failed')
    }
    return z.object({ grant: dingTalkParticipantGrantRecordSchema }).strict().parse(response.body)
  }

  /**
   * Begin a single-use DingTalk group binding challenge using an admin session.
   *
   * @param adminSessionToken - SSH-verified administrator session token.
   * @param input - Target project, recipientPolicy, groupReadable flag, and optional TTL.
   * @returns Redacted challenge, one-time code, and instruction.
   */
  async beginDingTalkGroupBinding(
    adminSessionToken: string,
    input: {
      readonly projectCode: string
      readonly recipientPolicy?: DingTalkGroupRecipientPolicy | undefined
      readonly groupReadable?: boolean | undefined
      readonly ttlMs?: number | undefined
    },
  ): Promise<{
    readonly challenge: RedactedDingTalkGroupChallenge
    readonly verificationCode: string
    readonly instruction: string
  }> {
    const response = await this.postJson('/v1/admin/dingtalk/group-binding/begin', input, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Starting DingTalk group binding failed')
    }
    return z.object({
      challenge: redactedDingTalkGroupChallengeSchema,
      verificationCode: z.string().min(1),
      instruction: z.string().min(1),
    }).strict().parse(response.body)
  }

  /**
   * Read the status of a DingTalk group binding challenge.
   *
   * @param adminSessionToken - SSH-verified administrator session token.
   * @param challengeId - Challenge UUID.
   * @returns Redacted challenge record.
   */
  async getDingTalkGroupBindingStatus(
    adminSessionToken: string,
    challengeId: string,
  ): Promise<{ readonly challenge: RedactedDingTalkGroupChallenge }> {
    const response = await this.postJson('/v1/admin/dingtalk/group-binding/status', { challengeId }, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Polling DingTalk group binding failed')
    }
    return z.object({ challenge: redactedDingTalkGroupChallengeSchema }).strict().parse(response.body)
  }

  /**
   * Cancel a pending or captured DingTalk group binding challenge.
   *
   * @param adminSessionToken - SSH-verified administrator session token.
   * @param challengeId - Challenge UUID.
   * @returns Updated challenge record.
   */
  async cancelDingTalkGroupBinding(
    adminSessionToken: string,
    challengeId: string,
  ): Promise<{ readonly challenge: RedactedDingTalkGroupChallenge }> {
    const response = await this.postJson('/v1/admin/dingtalk/group-binding/cancel', { challengeId }, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Cancelling DingTalk group binding failed')
    }
    return z.object({ challenge: redactedDingTalkGroupChallengeSchema }).strict().parse(response.body)
  }

  /**
   * Confirm a captured DingTalk group binding challenge and activate the group route.
   *
   * @param adminSessionToken - SSH-verified administrator session token.
   * @param challengeId - Captured challenge UUID.
   * @returns Active bound group route and confirmed challenge record.
   */
  async confirmDingTalkGroupBinding(
    adminSessionToken: string,
    challengeId: string,
  ): Promise<{
    readonly route: BoundDingTalkGroupRoute
    readonly challenge: RedactedDingTalkGroupChallenge
  }> {
    const response = await this.postJson('/v1/admin/dingtalk/group-binding/confirm', { challengeId }, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Confirming DingTalk group binding failed')
    }
    return z.object({
      route: boundDingTalkGroupRouteSchema,
      challenge: redactedDingTalkGroupChallengeSchema,
    }).strict().parse(response.body)
  }

  /**
   * Disable and revoke an active bound DingTalk group route.
   *
   * @param adminSessionToken - SSH-verified administrator session token.
   * @param routeId - Group route UUID.
   * @returns Disabled group route record.
   */
  async revokeDingTalkGroupRoute(
    adminSessionToken: string,
    routeId: string,
  ): Promise<{ readonly route: BoundDingTalkGroupRoute }> {
    const response = await this.postJson('/v1/admin/dingtalk/group-binding/revoke', { routeId }, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Revoking DingTalk group route failed')
    }
    return z.object({ route: boundDingTalkGroupRouteSchema }).strict().parse(response.body)
  }

  /**
   * Read the Phase D connector readiness snapshot as an enrolled organization device.
   *
   * @param deviceToken - Revocable enrolled device token (`dsh-dev.*`).
   * @returns Versioned Phase D readiness snapshot.
   */
  async getPhaseDReadinessWithDevice(deviceToken: string): Promise<CloudPhaseDReadinessSnapshot> {
    const response = await this.postJson('/v1/org/phase-d/capabilities', {}, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Reading Phase D capabilities failed')
    }
    return cloudPhaseDReadinessSchema.parse(response.body)
  }

  /**
   * Read the Phase D connector readiness snapshot and redacted audit log as an SSH-verified admin.
   *
   * @param adminSessionToken - SSH-verified administrator session token.
   * @returns Phase D readiness snapshot plus redacted audit entries.
   */
  async getPhaseDAdminReadiness(
    adminSessionToken: string,
  ): Promise<CloudPhaseDReadinessSnapshot & { readonly audit: readonly CloudConnectorAuditEntry[] }> {
    const response = await this.postJson('/v1/admin/phase-d/capabilities', {}, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Reading Phase D admin capabilities failed')
    }
    return cloudPhaseDReadinessSchema.extend({
      audit: z.array(cloudConnectorAuditEntrySchema),
    }).strict().parse(response.body)
  }

  /**
   * List enrolled Phase D connector resources visible to this enrolled member device.
   *
   * @param deviceToken - Revocable enrolled device token.
   * @param filter - Optional projectCode filter.
   * @returns Non-secret enrolled connector resources.
   */
  async listConnectorResourcesWithDevice(
    deviceToken: string,
    filter: { readonly projectCode?: string | undefined } = {},
  ): Promise<{ readonly resources: readonly CloudConnectorResourceRecord[] }> {
    const response = await this.postJson('/v1/org/connectors/resources/list', filter, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Listing connector resources failed')
    }
    return z.object({ resources: z.array(cloudConnectorResourceSchema) }).strict().parse(response.body)
  }

  /**
   * Preview one configured enrolled Feishu Base record with strict field projection under caller identity.
   *
   * @param deviceToken - Revocable enrolled device token.
   * @param resourceId - Enrolled connector resource identifier.
   * @returns Strictly projected record fields and digest.
   */
  async previewConnectorResourceWithDevice(
    deviceToken: string,
    resourceId: string,
  ): Promise<{
    readonly resourceId: string
    readonly label: string
    readonly recordId: string
    readonly projectedFields: Readonly<Record<string, string | number | boolean | null>>
    readonly recordDigest: string
    readonly providerRequestId: string | null
  }> {
    const response = await this.postJson('/v1/org/connectors/resources/preview', { resourceId }, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Previewing connector record failed')
    }
    return z.object({
      resourceId: z.string().min(1),
      label: z.string().min(1),
      recordId: z.string().min(1),
      projectedFields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
      recordDigest: z.string().regex(/^[0-9a-f]{64}$/),
      providerRequestId: z.string().min(1).nullable(),
    }).strict().parse(response.body)
  }

  /**
   * Prepare an inert unapproved single-field write intent on an enrolled Feishu Base resource.
   *
   * @param deviceToken - Revocable enrolled device token.
   * @param input - Target resource ID, proposed plain-text marker value, and optional metadata.
   * @returns Persisted `prepared` write record with preview and immutable binding digest.
   */
  async prepareConnectorWriteWithDevice(
    deviceToken: string,
    input: {
      readonly resourceId: string
      readonly proposedValue: string
      readonly reason?: string | undefined
      readonly clientRequestId?: string | undefined
      readonly audience?: 'private' | 'group' | undefined
    },
  ): Promise<{ readonly write: CloudConnectorWriteRecord }> {
    const response = await this.postJson('/v1/org/connectors/writes/prepare', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Preparing connector write failed')
    }
    return z.object({ write: cloudConnectorWriteRecordSchema }).strict().parse(response.body)
  }

  /**
   * List durable connector write intents visible to this enrolled device.
   *
   * @param deviceToken - Revocable enrolled device token.
   * @param filter - Optional project, resource, task, or state filter.
   * @returns Matching durable write records.
   */
  async listConnectorWritesWithDevice(
    deviceToken: string,
    filter: {
      readonly projectCode?: string | undefined
      readonly resourceId?: string | undefined
      readonly taskId?: string | undefined
      readonly state?: CloudConnectorWriteState | undefined
    } = {},
  ): Promise<{ readonly writes: readonly CloudConnectorWriteRecord[] }> {
    const response = await this.postJson('/v1/org/connectors/writes/list', filter, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Listing connector writes failed')
    }
    return z.object({ writes: z.array(cloudConnectorWriteRecordSchema) }).strict().parse(response.body)
  }

  /**
   * Inspect one durable connector write intent and its redacted audit trail.
   *
   * @param deviceToken - Revocable enrolled device token.
   * @param writeId - Connector write UUID.
   * @returns Write record and matching redacted audit entries.
   */
  async getConnectorWriteWithDevice(
    deviceToken: string,
    writeId: string,
  ): Promise<{
    readonly write: CloudConnectorWriteRecord
    readonly audit: readonly CloudConnectorAuditEntry[]
  }> {
    const response = await this.postJson('/v1/org/connectors/writes/get', { writeId }, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Fetching connector write failed')
    }
    return z.object({
      write: cloudConnectorWriteRecordSchema,
      audit: z.array(cloudConnectorAuditEntrySchema),
    }).strict().parse(response.body)
  }

  /**
   * Issue a single-use exact-binding Ed25519 challenge for approving, rejecting, or reconciling a write.
   *
   * @param deviceToken - Revocable enrolled device token.
   * @param input - Write ID, action, and expected immutable binding digest.
   * @returns Challenge payload to sign via the enrolled device key before native confirmation.
   */
  async issueConnectorWriteChallengeWithDevice(
    deviceToken: string,
    input: {
      readonly writeId: string
      readonly action: 'approve' | 'reject' | 'reconcile'
      readonly expectedBindingDigest: string
    },
  ): Promise<{
    readonly challengeId: string
    readonly writeId: string
    readonly action: 'approve' | 'reject' | 'reconcile'
    readonly bindingDigest: string
    readonly canonicalMessage: string
    readonly expiresAt: string
  }> {
    const response = await this.postJson('/v1/org/connectors/writes/challenge', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Issuing connector write challenge failed')
    }
    return z.object({
      challengeId: z.uuid(),
      writeId: z.uuid(),
      action: z.enum(['approve', 'reject', 'reconcile']),
      bindingDigest: z.string().regex(/^[0-9a-f]{64}$/),
      canonicalMessage: z.string().min(1),
      expiresAt: z.iso.datetime(),
    }).strict().parse(response.body)
  }

  /**
   * Submit a signed action-proof decision (`approve` or `reject`) for a prepared connector write.
   *
   * @param input - Decision, immutable expected target/value bindings, and signed `actionProof`.
   * @returns Updated durable write record.
   */
  async decideConnectorWriteWithProof(input: {
    readonly writeId: string
    readonly decision: 'approve' | 'reject'
    readonly expectedBindingDigest: string
    readonly expectedResourceId?: string | undefined
    readonly expectedRecordId?: string | undefined
    readonly expectedFieldId?: string | undefined
    readonly expectedFieldName?: string | undefined
    readonly expectedProposedValueSha256?: string | undefined
    readonly expectedAudience?: 'private' | 'group' | undefined
    readonly reason?: string | undefined
    readonly actionProof: ConnectorActionProof
  }): Promise<{ readonly write: CloudConnectorWriteRecord }> {
    const response = await this.postJson('/v1/org/connectors/writes/decide', input, undefined)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Deciding connector write failed')
    }
    return z.object({ write: cloudConnectorWriteRecordSchema }).strict().parse(response.body)
  }

  /**
   * Execute an already-approved connector write intent after live authorization and freshness rechecks.
   *
   * @param deviceToken - Revocable enrolled device token.
   * @param input - Write ID and optional expected binding digest.
   * @returns Settled, uncertain, or failed write record and idempotency replay flag.
   */
  async executeConnectorWriteWithDevice(
    deviceToken: string,
    input: {
      readonly writeId: string
      readonly expectedBindingDigest?: string | undefined
    },
  ): Promise<{ readonly write: CloudConnectorWriteRecord; readonly idempotentReplay: boolean }> {
    const response = await this.postJson('/v1/org/connectors/writes/execute', input, `Bearer ${deviceToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Executing approved connector write failed')
    }
    return z.object({
      write: cloudConnectorWriteRecordSchema,
      idempotentReplay: z.boolean(),
    }).strict().parse(response.body)
  }

  /**
   * Reconcile an indeterminate (`uncertain`) non-idempotent connector write with signed `actionProof`.
   *
   * @param input - Write ID, binding digest, reconciliation outcome, reason, and signed `actionProof`.
   * @returns Updated reconciled write record.
   */
  async reconcileConnectorWriteWithProof(input: {
    readonly writeId: string
    readonly expectedBindingDigest: string
    readonly outcome: CloudConnectorReconcileOutcome
    readonly reason: string
    readonly observedValue?: string | null | undefined
    readonly actionProof: ConnectorActionProof
  }): Promise<{ readonly write: CloudConnectorWriteRecord }> {
    const response = await this.postJson('/v1/org/connectors/writes/reconcile', input, undefined)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Reconciling uncertain connector write failed')
    }
    return z.object({ write: cloudConnectorWriteRecordSchema }).strict().parse(response.body)
  }

  /**
   * Enroll or update one institution-authorized Feishu Base resource (SSH-verified admin session).
   *
   * @param adminSessionToken - SSH-verified administrator session token.
   * @param input - Non-secret resource coordinates, projection, single writable field, and approvers.
   * @returns Persisted resource record.
   */
  async enrollConnectorResource(
    adminSessionToken: string,
    input: EnrollFeishuBaseResourceInput,
  ): Promise<{ readonly resource: CloudConnectorResourceRecord }> {
    const response = await this.postJson('/v1/admin/connectors/resources/enroll', { ...input }, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Enrolling connector resource failed')
    }
    return z.object({ resource: cloudConnectorResourceSchema }).strict().parse(response.body)
  }

  /**
   * Immediately revoke an enrolled connector resource (SSH-verified admin session).
   *
   * @param adminSessionToken - SSH-verified administrator session token.
   * @param input - Target resource ID and optional reason.
   * @returns Revoked resource record.
   */
  async revokeConnectorResource(
    adminSessionToken: string,
    input: { readonly resourceId: string; readonly reason?: string | undefined },
  ): Promise<{ readonly resource: CloudConnectorResourceRecord }> {
    const response = await this.postJson('/v1/admin/connectors/resources/revoke', input, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Revoking connector resource failed')
    }
    return z.object({ resource: cloudConnectorResourceSchema }).strict().parse(response.body)
  }

  /**
   * Live-disable one `(employeeId, resourceId, operation, audience)` connector capability.
   *
   * @param adminSessionToken - SSH-verified administrator session token.
   * @param input - Employee, resource, operation, audience, expected sequence, and idempotent operationId.
   * @returns Recorded disablement state and new monotonic sequence.
   */
  async disableConnectorCapability(
    adminSessionToken: string,
    input: {
      readonly employeeId: string
      readonly resourceId: string
      readonly operation: ConnectorOperation
      readonly audience: 'private' | 'group'
      readonly expectedConnectorAuthSeq: number
      readonly operationId: string
      readonly reason?: string | undefined
    },
  ): Promise<{
    readonly disabled: ConnectorCapabilityDisableState
    readonly connectorAuthSeq: number
    readonly idempotentReplay: boolean
  }> {
    const response = await this.postJson('/v1/admin/connectors/capabilities/disable', input, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Disabling connector capability failed')
    }
    return z.object({
      disabled: connectorCapabilityDisableStateSchema,
      connectorAuthSeq: z.number().int().nonnegative(),
      idempotentReplay: z.boolean(),
    }).strict().parse(response.body)
  }

  /**
   * Bind a delegated Feishu user token or caller-scoped gateway credential in protected host storage.
   *
   * @param adminSessionToken - SSH-verified administrator session token.
   * @param input - Delegated user token or gateway bearer token payload (stored out-of-band, never echoed).
   * @returns Redacted non-secret credential status summary.
   */
  async bindConnectorCredential(
    adminSessionToken: string,
    input:
      | {
        readonly kind: 'delegated_user_token'
        readonly resourceId: string
        readonly memberId: string
        readonly feishuOpenId: string
        readonly feishuUnionId?: string | null | undefined
        readonly feishuAppId?: string | undefined
        readonly feishuTenantKey?: string | undefined
        readonly tokenType: string
        readonly accessToken: string
        readonly scopes: readonly string[]
        readonly expiresAt: string
      }
      | {
        readonly kind: 'caller_scoped_gateway'
        readonly resourceId: string
        readonly gatewayUrl?: string | undefined
        readonly bearerToken: string
        readonly expiresAt?: string | null | undefined
      },
  ): Promise<{ readonly credential: Readonly<Record<string, unknown>> }> {
    const response = await this.postJson('/v1/admin/connectors/credentials/bind', input, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Binding connector credential failed')
    }
    return z.object({ credential: z.record(z.string(), z.unknown()) }).strict().parse(response.body)
  }

  /**
   * Revoke a delegated user credential or gateway credential from protected host storage.
   *
   * @param adminSessionToken - SSH-verified administrator session token.
   * @param input - Resource ID and optional memberId (omit memberId for gateway credential).
   * @returns Removal flag and bumped `connectorAuthSeq`.
   */
  async revokeConnectorCredential(
    adminSessionToken: string,
    input: { readonly resourceId: string; readonly memberId?: string | null | undefined },
  ): Promise<{ readonly removed: boolean; readonly connectorAuthSeq: number }> {
    const response = await this.postJson('/v1/admin/connectors/credentials/revoke', input, `Bearer ${adminSessionToken}`)
    if (response.statusCode !== 200) {
      throw this.toError(response.statusCode, response.body, 'Revoking connector credential failed')
    }
    return z.object({
      removed: z.boolean(),
      connectorAuthSeq: z.number().int().nonnegative(),
    }).strict().parse(response.body)
  }

  /**
   * Call a shared employee route using the ordinary enrolled device credential.
   * @param deviceToken - Revocable member device credential.
   * @param operation - Member-only action on the catalog or private conversations.
   * @param payload - JSON fields for this action. The caller validates its response.
   * @returns The server's JSON receipt.
   */
  async sharedEmployeeRequest(deviceToken: string,
    operation: 'employees/list' | 'employees/publish' | 'shared/chat/list' | 'shared/chat/read' | 'shared/chat/send',
    payload: Readonly<Record<string, unknown>>,
  ): Promise<unknown> {
    const response = await this.postJson(`/v1/org/${operation}`, payload, `Bearer ${deviceToken}`,
      operation === 'shared/chat/send' ? this.config.chatTimeoutMs : this.config.timeoutMs)
    if (response.statusCode !== 200) {
      if (operation === 'employees/list' && [401, 403, 404].includes(response.statusCode)) {
        const probe = await this.postJson('/v1/admin/capabilities', {}, undefined)
        if (probe.statusCode === 200 && isRecord(probe.body) && probe.body.sharedEmployees !== true) {
          throw new ResidentAdminClientError(426, 'SHARED_EMPLOYEES_UNAVAILABLE', 'Update this organization service to use shared employees')
        }
      }
      throw this.toError(response.statusCode, response.body, 'Shared employee request failed')
    }
    return response.body
  }

  private toError(statusCode: number, body: unknown, fallback: string): ResidentAdminClientError {
    if (isRecord(body)) {
      const code = typeof body.code === 'string' ? body.code : `HTTP_${statusCode}`
      const message = typeof body.message === 'string' ? body.message : fallback
      return new ResidentAdminClientError(statusCode, code, message, body)
    }
    return new ResidentAdminClientError(statusCode, `HTTP_${statusCode}`, `${fallback} (HTTP ${statusCode})`)
  }

  private postJson(
    path: string,
    payload: Readonly<Record<string, unknown>>,
    authorization: string | undefined,
    timeoutMs = this.config.timeoutMs,
  ): Promise<{ readonly statusCode: number; readonly body: unknown }> {
    const url = new URL(path, this.baseUrl)
    const serialized = JSON.stringify(payload)
    const headers: Record<string, string | number> = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(serialized, 'utf8'),
      Accept: 'application/json',
    }
    if (authorization !== undefined) headers.Authorization = authorization

    const expectedSha256 = this.config.serverCertSha256
    const options: RequestOptions = {
      protocol: 'https:',
      hostname: url.hostname,
      port: url.port === '' ? 443 : Number(url.port),
      path: url.pathname,
      method: 'POST',
      headers,
      minVersion: 'TLSv1.3',
      rejectUnauthorized: true,
      ...(this.config.caCertPem !== undefined ? { ca: this.config.caCertPem } : {}),
      ...(this.config.clientCertPem !== undefined && this.config.clientKeyPem !== undefined
        ? { cert: this.config.clientCertPem, key: this.config.clientKeyPem }
        : {}),
      ...(expectedSha256 !== undefined
        ? {
          checkServerIdentity: (hostname, cert) => {
            const standardError = checkServerIdentity(hostname, cert)
            if (standardError) return standardError
            if (cert.raw.length === 0) return new Error('TLS server certificate was unavailable for fingerprint verification')
            const actual = createHash('sha256').update(cert.raw).digest()
            const expected = Buffer.from(expectedSha256, 'hex')
            if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
              return new Error('TLS server certificate fingerprint mismatch')
            }
            return undefined
          },
        }
        : {}),
    }

    return new Promise((resolve, reject) => {
      let settled = false
      const finish = (err: Error | null, result?: { readonly statusCode: number; readonly body: unknown }) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err) reject(err)
        else if (result) resolve(result)
      }

      const req = httpsRequest(options, (res) => {
        const chunks: Buffer[] = []
        let bytes = 0
        res.on('data', (chunk: Buffer | string) => {
          const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
          bytes += buf.byteLength
          if (bytes > MAX_ADMIN_RESPONSE_BYTES) {
            req.destroy()
            finish(new ResidentAdminClientError(0, 'RESPONSE_TOO_LARGE', 'Resident admin response exceeded byte limit'))
            return
          }
          chunks.push(buf)
        })
        res.once('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let body: unknown = null
          if (text.trim() !== '') {
            try {
              body = JSON.parse(text)
            } catch {
              finish(new ResidentAdminClientError(res.statusCode ?? 0, 'INVALID_JSON', 'Resident admin returned malformed JSON'))
              return
            }
          }
          finish(null, { statusCode: res.statusCode ?? 0, body })
        })
        res.once('error', (err) => {
          finish(new ResidentAdminClientError(0, classifyTransportError(err, url.hostname), err.message))
        })
      })

      const timer = setTimeout(() => {
        req.destroy(new ResidentAdminClientError(0, 'TIMEOUT', `Resident admin TLS request timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      req.once('error', (err) => {
        if (err instanceof ResidentAdminClientError) finish(err)
        else finish(new ResidentAdminClientError(0, classifyTransportError(err, url.hostname), err.message))
      })
      req.end(serialized)
    })
  }
}

function classifyTransportError(err: Error, host: string): string {
  if ('code' in err && err.code === 'ECONNREFUSED' && ['127.0.0.1', 'localhost', '[::1]'].includes(host)) return 'LOOPBACK_CONNECTION_REFUSED'
  if (/fingerprint mismatch/i.test(err.message)) return 'TLS_PIN_MISMATCH'
  if (/cert|tls|ssl|self-signed|unable to verify/i.test(err.message)) return 'TLS_VERIFY_FAILED'
  if (/timed out/i.test(err.message)) return 'TIMEOUT'
  return 'TRANSPORT_ERROR'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

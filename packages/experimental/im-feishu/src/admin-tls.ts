/**
 * Separate authenticated TLS 1.3 HTTPS administration server for the Linux tenant runtime.
 *
 * Strictly isolated from the read-only `ParticipantRoomTlsServer`:
 * - ignores host browser cookies and participant room credentials
 * - negotiates protocol version and advertised Linux capabilities before enrollment
 * - exchanges an expiring single-use bootstrap secret for a revocable tenant-scoped admin token
 * - authorizes every write against tenant and project grants
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/admin-tls
 */

import { randomUUID } from 'node:crypto'
import { createServer, type Server as HttpsServer } from 'node:https'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import {
  capabilityAudienceSchema,
  cloudAudiencePersonSchema,
  cloudReleaseManifestSchema,
  detectForbiddenManifestFields,
  isUnrepresentableForLegacyV5Manifest,
  negotiateCloudPublishProtocol,
  optionalProjectToolSchema,
  optionalWebCapabilitySchema,
  type CloudPhaseCReadinessSnapshot,
} from './cloud-release.ts'
import {
  CloudDeploymentError,
  feishuGroupRecipientPolicySchema,
  type AuthenticatedAdmin,
  type AuthenticatedOrgDevice,
  type CloudDeploymentStore,
  type DeploymentRevisionRecord,
} from './cloud-deployment-store.ts'
import { publicationAudienceScopeSchema, type OrgMemberRecord, type PublicationRequestRecord } from './cloud-org-schema.ts'
import { sharedChatListInput, sharedChatReadInput, sharedChatSendInput, SharedChatError, type SharedEmployeeChat } from './shared-employee-chat.ts'
import { identifierFamilies, TaskAdmissionError } from './person-identity.ts'
import {
  CloudArtifactError,
  MAX_ARTIFACT_DOWNLOAD_CHUNK_BYTES,
} from './cloud-artifact-store.ts'
import {
  APPROVED_STANDING_TEAM_TEMPLATES,
  CloudProjectWorkspaceError,
  planMutationOpSchema,
  type CloudProjectWorkspaceService,
} from './cloud-project-workspace.ts'
import {
  disclosureMetadataSchema,
  handoffCitationItemSchema,
  handoffDeliverableItemSchema,
} from './cloud-disclosure-handoff.ts'
import { ProjectKbWorkerError } from './project-kb-worker.ts'
import {
  cloudClarificationStateSchema,
  type CloudClarificationRecord,
  type CloudClarificationState,
} from './cloud-clarification-store.ts'
import {
  CloudScheduleError,
  cloudScheduleDeliveryStatusSchema,
  cloudScheduleStateSchema,
  createCloudScheduleInputSchema,
  createProjectScheduleInputSchema,
  projectIdentityLifecycleMutationSchema,
  projectScheduleActionKindSchema,
  projectScheduleActionProofSchema,
  provisionProjectIdentityInputSchema,
  reconcileCloudScheduleOccurrenceInputSchema,
  renewProjectIdentityInputSchema,
  rotateProjectIdentityInputSchema,
  updateCloudScheduleInputSchema,
  updateProjectScheduleInputSchema,
  updateTenantScheduleCeilingsInputSchema,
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
  CloudDingTalkError,
  configureCloudDingTalkRouteInputSchema,
  dingTalkGroupRecipientPolicySchema,
  type BoundDingTalkGroupRoute,
  type CloudDingTalkRouteConfig,
  type ConfigureCloudDingTalkRouteInput,
  type DingTalkGroupRecipientPolicy,
  type DingTalkParticipantGrantRecord,
  type RedactedDingTalkGroupChallenge,
  type RedactedDingTalkParticipantChallenge,
} from './cloud-dingtalk-store.ts'
import {
  CloudProjectPublicationError,
  projectPublicationActionProofSchema,
  projectPublicationStateSchema,
  type CloudProjectPublicationService,
} from './cloud-project-publication.ts'
import {
  CloudConnectorError,
  cloudConnectorReconcileOutcomeSchema,
  cloudConnectorWriteStateSchema,
  connectorAuthModeSchema,
  connectorOperationSchema,
  type CloudConnectorAuditEntry,
  type CloudConnectorResourceRecord,
  type CloudConnectorWriteRecord,
  type ConnectorActionProof,
  type ConnectorCapabilityDisableState,
  type ConnectorOperation,
  type EnrollFeishuBaseResourceInput,
} from './cloud-connector-service.ts'
import {
  feishuBaseFieldBindingSchema,
  feishuBaseWritableFieldSchema,
  MAX_FEISHU_BASE_TEXT_VALUE_CHARS,
} from './feishu-base-provider.ts'
import type {
  RedactedDelegatedCredentialStatus,
  RedactedGatewayCredentialStatus,
} from './feishu-base-credentials.ts'
import type { CloudPhaseDReadinessSnapshot } from './cloud-release.ts'

/** Validated deployment configuration for the separate Linux tenant admin TLS 1.3 listener. */
export const residentAdminTlsConfigSchema = z.object({
  host: z.string().min(1).default('127.0.0.1'),
  port: z.number().int().min(0).max(65535),
  certPath: z.string().min(1),
  keyPath: z.string().min(1),
  caPath: z.string().min(1).optional(),
  requireClientCert: z.boolean().default(false),
  requestTimeoutMs: z.number().int().positive().max(120_000).default(15_000),
  maxControlBodyBytes: z.number().int().positive().max(2 * 1024 * 1024).default(256 * 1024),
  maxStageBodyBytes: z.number().int().positive().max(64 * 1024 * 1024).default(12 * 1024 * 1024),
  maxConcurrentRequests: z.number().int().positive().max(128).default(16),
  enrollRateLimitWindowMs: z.number().int().positive().default(60_000),
  maxEnrollsPerWindow: z.number().int().positive().default(10),
  mutationRateLimitWindowMs: z.number().int().positive().default(60_000),
  maxMutationsPerWindow: z.number().int().positive().default(120),
  readRateLimitWindowMs: z.number().int().positive().default(60_000),
  maxReadsPerWindow: z.number().int().positive().default(600),
}).strict().refine(
  config => !config.requireClientCert || config.caPath !== undefined,
  'Admin TLS client certificate authentication requires caPath',
)

/** Raw configuration input for `ResidentAdminTlsServer`. */
export type ResidentAdminTlsRawConfig = z.input<typeof residentAdminTlsConfigSchema>

/** Validated configuration for `ResidentAdminTlsServer`. */
export type ResidentAdminTlsConfig = z.output<typeof residentAdminTlsConfigSchema>

const orgTasksListBodySchema = z.object({
  projectCode: z.string().trim().min(1).max(128).optional(),
}).strict()

const orgTaskGetBodySchema = z.object({
  taskId: z.string().trim().min(1).max(256),
}).strict()

const orgArtifactsListBodySchema = z.object({
  taskId: z.string().trim().min(1).max(256).optional(),
  projectCode: z.string().trim().min(1).max(128).optional(),
}).strict()

const orgArtifactChunkBodySchema = z.object({
  taskId: z.string().trim().min(1).max(256),
  artifactId: z.uuid(),
  version: z.number().int().positive(),
  expectedSha256: z.string().regex(/^[0-9a-f]{64}$/),
  offset: z.number().int().nonnegative(),
  length: z.number().int().positive().max(MAX_ARTIFACT_DOWNLOAD_CHUNK_BYTES).default(MAX_ARTIFACT_DOWNLOAD_CHUNK_BYTES),
}).strict()

const orgProjectPubRequestBodySchema = z.object({
  clientRequestId: z.string().trim().min(1).max(128),
  taskId: z.string().trim().min(1).max(256),
  destinationChatId: z.string().trim().min(1).max(256),
  payloadKind: z.enum(['text_summary', 'artifact_version']),
  summaryText: z.string().max(16_384).optional(),
  artifactId: z.uuid().optional(),
  artifactVersion: z.number().int().positive().optional(),
  surface: z.enum(['desktop_broker', 'cli_request']).optional(),
}).strict()

const orgProjectPubListBodySchema = z.object({
  status: projectPublicationStateSchema.optional(),
  projectCode: z.string().trim().min(1).max(128).optional(),
  includeProjectDetails: z.boolean().optional(),
}).strict()

const orgProjectPubGetBodySchema = z.object({
  publicationId: z.uuid(),
  includeProjectDetails: z.boolean().optional(),
}).strict()

const orgProjectPubChallengeBodySchema = z.object({
  publicationId: z.uuid(),
  action: z.enum(['approve', 'reject', 'reconcile']),
  expectedTaskId: z.string().trim().min(1).max(256),
  expectedRevisionId: z.string().trim().min(1).max(128),
  expectedDestinationChatId: z.string().trim().min(1).max(256),
  expectedBindingDigest: z.string().regex(/^[0-9a-f]{64}$/),
  expectedSummarySha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  expectedArtifactId: z.uuid().nullable().optional(),
  expectedArtifactVersion: z.number().int().positive().nullable().optional(),
  expectedArtifactSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
  reconcileOutcome: z.enum(['confirmed_sent', 'confirmed_not_sent_retry', 'confirmed_not_sent_cancel']).optional(),
  platformMessageId: z.string().trim().min(1).max(256).nullable().optional(),
}).strict()

const orgProjectPubDecideBodySchema = z.object({
  publicationId: z.uuid(),
  decision: z.enum(['approve', 'reject']),
  expectedTaskId: z.string().trim().min(1).max(256),
  expectedRevisionId: z.string().trim().min(1).max(128),
  expectedDestinationChatId: z.string().trim().min(1).max(256),
  expectedBindingDigest: z.string().regex(/^[0-9a-f]{64}$/),
  expectedSummarySha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  expectedArtifactId: z.uuid().nullable().optional(),
  expectedArtifactVersion: z.number().int().positive().nullable().optional(),
  expectedArtifactSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
  reason: z.string().max(512).optional(),
  autoDispatch: z.boolean().optional(),
  actionProof: projectPublicationActionProofSchema.optional(),
}).strict()

const orgProjectPubDispatchBodySchema = z.object({
  publicationId: z.uuid(),
}).strict()

const orgProjectPubReconcileBodySchema = z.object({
  publicationId: z.uuid(),
  outcome: z.enum(['confirmed_sent', 'confirmed_not_sent_retry', 'confirmed_not_sent_cancel']),
  reason: z.string().trim().min(1).max(512),
  platformMessageId: z.string().trim().min(1).max(256).nullable().optional(),
  expectedTaskId: z.string().trim().min(1).max(256).optional(),
  expectedRevisionId: z.string().trim().min(1).max(128).optional(),
  expectedDestinationChatId: z.string().trim().min(1).max(256).optional(),
  expectedBindingDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  expectedSummarySha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  expectedArtifactId: z.uuid().nullable().optional(),
  expectedArtifactVersion: z.number().int().positive().nullable().optional(),
  expectedArtifactSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
  actionProof: projectPublicationActionProofSchema.optional(),
}).strict()

const emptyBodySchema = z.object({}).strict()
const capabilityStatusBodySchema = z.object({
  includeWorkflowDetails: z.boolean().optional(),
  includeProjectDetails: z.boolean().optional(),
}).strict()

const enrollBodySchema = z.object({
  bootstrapSecret: z.string().min(1).max(512),
  clientProtocolVersions: z.array(z.number().int().positive()).min(1).max(16),
  label: z.string().trim().min(1).max(128).default('Octopus Desktop Admin'),
}).strict()

const rotateTokenBodySchema = z.object({
  label: z.string().trim().min(1).max(128).optional(),
}).strict()

const validateBodySchema = z.object({
  manifest: z.unknown(),
}).strict()

const stageFileSchema = z.object({
  relativePath: z.string().min(1).max(512),
  contentBase64: z.string(),
  disclosure: disclosureMetadataSchema.partial().optional(),
}).strict()

const stageBodySchema = z.object({
  uploadRequestId: z.string().trim().min(1).max(128),
  manifest: z.unknown(),
  files: z.array(stageFileSchema).max(256),
  disclosure: disclosureMetadataSchema.partial().optional(),
}).strict()

const activateBodySchema = z.object({
  activationRequestId: z.string().trim().min(1).max(128),
  revisionId: z.string().trim().min(1).max(128),
  expectedActiveRevisionId: z.string().trim().min(1).max(128),
  enableIngress: z.boolean().optional(),
  includeProjectDetails: z.boolean().optional(),
}).strict()

const rollbackBodySchema = z.object({
  rollbackRequestId: z.string().trim().min(1).max(128),
  targetRevisionId: z.string().trim().min(1).max(128),
  expectedActiveRevisionId: z.string().trim().min(1).max(128),
  enableIngress: z.boolean().optional(),
  includeProjectDetails: z.boolean().optional(),
}).strict()

const feishuReleaseBodySchema = z.object({
  releaseRequestId: z.string().trim().min(1).max(128),
  appId: z.string().trim().min(1).max(256),
  expectedActiveRevisionId: z.string().trim().min(1).max(128),
  expectedGeneration: z.number().int().nonnegative().optional(),
}).strict()

const verifiedPersonBodySchema = z.object({
  provider: z.literal('feishu'),
  appId: z.string().trim().min(1).max(256),
  tenantId: z.string().trim().min(1).max(256),
  family: z.enum(identifierFamilies),
  value: z.string().trim().min(1).max(256),
}).strict()

const groupBindingBeginBodySchema = z.object({
  appId: z.string().trim().min(1).max(256),
  projectCode: z.string().trim().min(1).max(128),
  targetRevisionId: z.string().trim().min(1).max(128),
  authorizedSender: verifiedPersonBodySchema,
  ttlMs: z.number().int().positive().max(900_000).optional(),
}).strict()

const groupBindingIdBodySchema = z.object({
  challengeId: z.uuid(),
}).strict()

const groupBindingConfirmBodySchema = z.object({
  challengeId: z.uuid(),
  botOpenId: z.string().trim().min(1).max(256),
  recipientPolicy: feishuGroupRecipientPolicySchema,
  groupReadable: z.boolean(),
  approvers: z.array(cloudAudiencePersonSchema).max(64),
}).strict()

const participantVerifyBeginBodySchema = z.object({
  appId: z.string().trim().min(1).max(256),
  projectCode: z.string().trim().min(1).max(128),
  label: z.string().trim().min(1).max(128),
  memberId: z.string().trim().min(1).max(128).optional(),
  ttlMs: z.number().int().positive().max(900_000).optional(),
}).strict()

const participantVerifyIdBodySchema = z.object({
  challengeId: z.uuid(),
}).strict()

const participantRevokeBodySchema = z.object({
  grantId: z.uuid(),
  reason: z.string().trim().min(1).max(256).optional(),
}).strict()

const firstAdminBeginBodySchema = z.object({
  memberId: z.string().trim().min(1).max(128),
  deviceLabel: z.string().trim().min(1).max(128).default('Octopus Desktop'),
  publicKeyPem: z.string().min(32).max(4096),
  clientProtocolVersions: z.array(z.number().int().positive()).min(1).max(16),
}).strict()

const firstAdminCompleteBodySchema = z.object({
  enrollmentId: z.uuid(),
  challengeId: z.uuid(),
  deviceSecret: z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/).optional(),
  signatureBase64: z.string().min(16).max(512),
  includeProjectDetails: z.boolean().optional(),
}).strict()

const inviteCreateBodySchema = z.object({
  intendedMemberId: z.string().trim().min(1).max(128),
  intendedDisplayName: z.string().trim().min(1).max(128),
  authorizedProjects: z.array(z.string().trim().min(1).max(128)).min(1).max(64),
  ttlMs: z.number().int().positive().max(30 * 24 * 60 * 60_000).optional(),
  intendedFeishuPerson: verifiedPersonBodySchema.nullable().optional(),
}).strict()

const inviteInspectBodySchema = z.object({
  inviteCode: z.string().trim().min(8).max(512),
}).strict()

const inviteClaimBodySchema = z.object({
  inviteCode: z.string().trim().min(8).max(512),
  deviceLabel: z.string().trim().min(1).max(128).default('Octopus Desktop'),
  publicKeyPem: z.string().min(32).max(4096),
  clientProtocolVersions: z.array(z.number().int().positive()).min(1).max(16),
}).strict()

const inviteConfirmBodySchema = z.object({
  enrollmentId: z.uuid(),
  verificationCode: z.string().trim().min(4).max(32),
}).strict()

const inviteCompleteBodySchema = z.object({
  enrollmentId: z.uuid(),
  signatureBase64: z.string().min(16).max(512),
  includeProjectDetails: z.boolean().optional(),
}).strict()

const optionalProjectDetailsBodySchema = z.object({
  includeProjectDetails: z.boolean().optional(),
}).strict()

const adminSessionExchangeBodySchema = z.object({
  challengeId: z.uuid(),
  signatureBase64: z.string().min(16).max(512),
}).strict()

const deviceRevokeBodySchema = z.object({
  deviceId: z.uuid(),
  reason: z.string().trim().min(1).max(256).optional(),
}).strict()

const memberRemoveBodySchema = z.object({
  memberId: z.string().trim().min(1).max(128),
  reason: z.string().trim().min(1).max(256).optional(),
  includeProjectDetails: z.boolean().optional(),
}).strict()

const requestSubmitBodySchema = z.object({
  submissionRequestId: z.string().trim().min(1).max(128),
  manifest: z.unknown(),
  files: z.array(stageFileSchema).max(256),
  audienceScope: publicationAudienceScopeSchema.optional(),
  organizationWideConfirmed: z.boolean().optional(),
  baseActiveRevisionId: z.string().trim().min(1).max(128).optional(),
  includeCapabilityDetails: z.boolean().optional(),
  includeConnectorDetails: z.boolean().optional(),
  includeProjectDetails: z.boolean().optional(),
}).strict()

const requestListBodySchema = z.object({
  status: z.enum(['pending', 'approved', 'rejected', 'activated', 'activation_failed']).optional(),
  query: z.string().max(128).optional(),
  includeCapabilityDetails: z.boolean().optional(),
  includeConnectorDetails: z.boolean().optional(),
  includeProjectDetails: z.boolean().optional(),
}).strict()

const requestGetBodySchema = z.object({
  requestId: z.string().trim().min(1).max(128),
  includeCapabilityDetails: z.boolean().optional(),
  includeConnectorDetails: z.boolean().optional(),
  includeProjectDetails: z.boolean().optional(),
}).strict()

const inspectBodySchema = z.object({
  includeCapabilityDetails: z.boolean().optional(),
  includeProjectDetails: z.boolean().optional(),
}).strict()

const capabilityDisableBodySchema = z.object({
  employeeId: z.string().trim().min(1).max(128),
  capability: optionalWebCapabilitySchema,
  audience: capabilityAudienceSchema,
  expectedAuthorizationSeq: z.number().int().nonnegative(),
  operationId: z.string().trim().min(1).max(128),
  reason: z.string().max(512).optional(),
}).strict()

const projectCapabilityDisableBodySchema = z.object({
  employeeId: z.string().trim().min(1).max(128),
  projectCode: z.string().trim().min(1).max(128),
  capability: optionalProjectToolSchema,
  audience: capabilityAudienceSchema,
  expectedAuthorizationSeq: z.number().int().nonnegative(),
  operationId: z.string().trim().min(1).max(128),
  reason: z.string().max(512).optional(),
}).strict()

const projectManagerSetBodySchema = z.object({
  projectCode: z.string().trim().min(1).max(128),
  memberId: z.string().trim().min(1).max(128),
  status: z.enum(['active', 'revoked']),
  reason: z.string().max(512).optional(),
}).strict()

const projectManagerListBodySchema = z.object({
  projectCode: z.string().trim().min(1).max(128).optional(),
}).strict()

const requestDecideBodySchema = z.object({
  requestId: z.string().trim().min(1).max(128),
  decision: z.enum(['approve', 'reject']),
  expectedCandidateRevisionId: z.string().trim().min(1).max(128),
  expectedManifestDigest: z.string().regex(/^[0-9a-f]{64}$/),
  expectedAudienceDigest: z.string().regex(/^[0-9a-f]{64}$/),
  expectedAudienceScope: publicationAudienceScopeSchema,
  expectedBaseActiveRevisionId: z.string().trim().min(1).max(128).optional(),
  reason: z.string().max(512).optional(),
  enableIngress: z.boolean().optional(),
  autoActivate: z.boolean().optional(),
  includeCapabilityDetails: z.boolean().optional(),
  includeConnectorDetails: z.boolean().optional(),
  includeProjectDetails: z.boolean().optional(),
}).strict()

const requestActivateBodySchema = z.object({
  requestId: z.string().trim().min(1).max(128),
  enableIngress: z.boolean().optional(),
  includeCapabilityDetails: z.boolean().optional(),
  includeConnectorDetails: z.boolean().optional(),
  includeProjectDetails: z.boolean().optional(),
}).strict()

const checkAccessBodySchema = z.object({
  revisionId: z.string().trim().min(1).max(128).optional(),
  taskId: z.string().trim().min(1).max(256).optional(),
  deliveryKey: z.string().trim().min(1).max(512).optional(),
  requesterMemberId: z.string().trim().min(1).max(128).optional(),
}).strict()

const orgClarificationsListBodySchema = z.object({
  projectCode: z.string().trim().min(1).max(128).optional(),
  taskId: z.string().trim().min(1).max(256).optional(),
  state: cloudClarificationStateSchema.optional(),
}).strict()

const orgClarificationAnswerBodySchema = z.object({
  clarificationId: z.uuid(),
  answerText: z.string().trim().min(1).max(4000),
}).strict()

const orgSchedulesListBodySchema = z.object({
  projectCode: z.string().trim().min(1).max(128).optional(),
  state: cloudScheduleStateSchema.optional(),
}).strict()

const orgScheduleGetBodySchema = z.object({
  scheduleRuleId: z.uuid(),
}).strict()

const orgScheduleOccurrencesListBodySchema = z.object({
  scheduleRuleId: z.uuid().optional(),
  projectCode: z.string().trim().min(1).max(128).optional(),
  deliveryStatus: cloudScheduleDeliveryStatusSchema.optional(),
}).strict()

const adminScheduleStopBodySchema = z.object({
  scheduleRuleId: z.uuid(),
  reason: z.string().trim().max(512).optional(),
}).strict()

const adminScheduleTriggerBodySchema = z.object({
  scheduleRuleId: z.uuid(),
  occurrenceAtOverride: z.iso.datetime().optional(),
}).strict()

const adminDingTalkParticipantBeginBodySchema = z.object({
  projectCode: z.string().trim().min(1).max(128),
  label: z.string().trim().min(1).max(128),
  memberId: z.string().trim().min(1).max(128).optional(),
  ttlMs: z.number().int().positive().max(900_000).optional(),
}).strict()

const adminDingTalkChallengeIdBodySchema = z.object({
  challengeId: z.uuid(),
}).strict()

const adminDingTalkGrantRevokeBodySchema = z.object({
  grantId: z.uuid(),
  reason: z.string().trim().max(256).optional(),
}).strict()

const adminDingTalkGroupBeginBodySchema = z.object({
  projectCode: z.string().trim().min(1).max(128),
  recipientPolicy: dingTalkGroupRecipientPolicySchema.optional(),
  groupReadable: z.boolean().optional(),
  ttlMs: z.number().int().positive().max(900_000).optional(),
}).strict()

const adminDingTalkGroupRevokeBodySchema = z.object({
  routeId: z.uuid(),
}).strict()

/** Optional Phase C server hooks wired into `ResidentAdminTlsServer`. */
export interface ResidentAdminPhaseCHandlers {
  readonly getPhaseCReadiness?: () => Promise<CloudPhaseCReadinessSnapshot>
  readonly listClarifications?: (
    device: AuthenticatedOrgDevice,
    filter: {
      readonly projectCode?: string | undefined
      readonly taskId?: string | undefined
      readonly state?: CloudClarificationState | undefined
    },
  ) => readonly CloudClarificationRecord[]
  readonly answerClarification?: (
    device: AuthenticatedOrgDevice,
    input: { readonly clarificationId: string; readonly answerText: string },
  ) => Promise<{
    readonly clarification: CloudClarificationRecord
    readonly replayed: boolean
    readonly resumedDeliveryKey: string
    readonly taskId: string
    readonly sessionId: string
    readonly executionStatus: 'admitted' | 'completed' | 'failed' | 'cancelled'
    readonly resultText: string | null
    readonly deliveryStatus?: 'pending' | 'sent' | 'unknown' | 'suppressed' | undefined
    readonly deliveryReceiptKind?: 'none' | 'platform_message_id' | 'platform_accepted' | 'recipient_confirmed' | undefined
    readonly deliveryDestination?: string | null | undefined
  }>
  readonly listSchedules?: (
    device: AuthenticatedOrgDevice,
    filter: {
      readonly projectCode?: string | undefined
      readonly state?: CloudScheduleState | undefined
    },
  ) => readonly CloudScheduleRecord[]
  readonly getSchedule?: (
    device: AuthenticatedOrgDevice,
    scheduleRuleId: string,
  ) => {
    readonly schedule: CloudScheduleRecord
    readonly occurrences: readonly CloudScheduleOccurrenceRecord[]
  }
  readonly listScheduleOccurrences?: (
    device: AuthenticatedOrgDevice,
    filter: {
      readonly scheduleRuleId?: string | undefined
      readonly projectCode?: string | undefined
      readonly deliveryStatus?: CloudScheduleOccurrenceRecord['deliveryStatus'] | undefined
    },
  ) => readonly CloudScheduleOccurrenceRecord[]
  readonly createSchedule?: (
    actor: AuthenticatedAdmin,
    input: CreateCloudScheduleInput,
  ) => Promise<CloudScheduleRecord>
  readonly updateSchedule?: (
    actor: AuthenticatedAdmin,
    input: UpdateCloudScheduleInput,
  ) => Promise<CloudScheduleRecord>
  readonly stopSchedule?: (
    actor: AuthenticatedAdmin,
    input: { readonly scheduleRuleId: string; readonly reason?: string | undefined },
  ) => Promise<CloudScheduleRecord>
  readonly triggerSchedule?: (
    actor: AuthenticatedAdmin,
    input: { readonly scheduleRuleId: string; readonly occurrenceAtOverride?: string | undefined },
  ) => Promise<CloudScheduleOccurrenceRecord>
  readonly reconcileScheduleOccurrence?: (
    actor: AuthenticatedAdmin,
    input: ReconcileCloudScheduleOccurrenceInput,
  ) => Promise<{
    readonly occurrence: CloudScheduleOccurrenceRecord
    readonly schedule: CloudScheduleRecord | null
  }>
  readonly getTenantScheduleCeilings?: (actor: AuthenticatedAdmin) => TenantScheduleCeilingsRecord
  readonly setTenantScheduleCeilings?: (
    actor: AuthenticatedAdmin,
    input: UpdateTenantScheduleCeilingsInput,
  ) => Promise<TenantScheduleCeilingsRecord>
  readonly listProjectIdentities?: (actor: AuthenticatedAdmin) => readonly PublicProjectAgentIdentityView[]
  readonly provisionProjectIdentity?: (
    actor: AuthenticatedAdmin,
    input: ProvisionProjectIdentityInput,
  ) => Promise<PublicProjectAgentIdentityView>
  readonly rotateProjectIdentity?: (
    actor: AuthenticatedAdmin,
    input: RotateProjectIdentityInput,
  ) => Promise<PublicProjectAgentIdentityView>
  readonly renewProjectIdentity?: (
    actor: AuthenticatedAdmin,
    input: RenewProjectIdentityInput,
  ) => Promise<PublicProjectAgentIdentityView>
  readonly disableProjectIdentity?: (
    actor: AuthenticatedAdmin,
    input: ProjectIdentityLifecycleMutationInput,
  ) => Promise<PublicProjectAgentIdentityView>
  readonly enableProjectIdentity?: (
    actor: AuthenticatedAdmin,
    input: ProjectIdentityLifecycleMutationInput,
  ) => Promise<PublicProjectAgentIdentityView>
  readonly revokeProjectIdentity?: (
    actor: AuthenticatedAdmin,
    input: ProjectIdentityLifecycleMutationInput,
  ) => Promise<PublicProjectAgentIdentityView>
  readonly emergencyDisableSchedule?: (
    actor: AuthenticatedAdmin,
    input: { readonly scheduleRuleId: string; readonly reason?: string | undefined },
  ) => Promise<CloudScheduleRecord>
  readonly listProjectSchedules?: (
    device: AuthenticatedOrgDevice,
    input: { readonly projectCode: string; readonly state?: CloudScheduleState | undefined },
  ) => {
    readonly schedules: readonly CloudScheduleRecord[]
    readonly identity: PublicProjectAgentIdentityView | null
    readonly ceilings: TenantScheduleCeilingsRecord
    readonly dispatcherEnabled: boolean
  }
  readonly getProjectSchedule?: (
    device: AuthenticatedOrgDevice,
    input: { readonly projectCode: string; readonly scheduleRuleId: string },
  ) => {
    readonly schedule: CloudScheduleRecord
    readonly occurrences: readonly CloudScheduleOccurrenceRecord[]
    readonly identity: PublicProjectAgentIdentityView | null
  }
  readonly listProjectScheduleOccurrences?: (
    device: AuthenticatedOrgDevice,
    input: {
      readonly projectCode: string
      readonly scheduleRuleId?: string | undefined
      readonly deliveryStatus?: CloudScheduleOccurrenceRecord['deliveryStatus'] | undefined
    },
  ) => readonly CloudScheduleOccurrenceRecord[]
  readonly getProjectScheduleIdentity?: (
    device: AuthenticatedOrgDevice,
    projectCode: string,
  ) => {
    readonly identity: PublicProjectAgentIdentityView | null
    readonly ceilings: TenantScheduleCeilingsRecord
    readonly dispatcherEnabled: boolean
  }
  readonly issueProjectScheduleActionChallenge?: (
    device: AuthenticatedOrgDevice,
    input: {
      readonly projectCode: string
      readonly action: ProjectScheduleActionKind
      readonly payload: Readonly<Record<string, unknown>>
    },
  ) => Promise<{
    readonly challengeId: string
    readonly bindingDigest: string
    readonly payloadToSign: string
    readonly expiresAt: string
  }>
  readonly createProjectSchedule?: (
    device: AuthenticatedOrgDevice,
    devicePublicKeyPem: string,
    input: CreateProjectScheduleInput & { readonly actionProof: ProjectScheduleActionProof },
    rawPayload: Readonly<Record<string, unknown>>,
  ) => Promise<CloudScheduleRecord>
  readonly updateProjectSchedule?: (
    device: AuthenticatedOrgDevice,
    devicePublicKeyPem: string,
    input: UpdateProjectScheduleInput & { readonly actionProof: ProjectScheduleActionProof },
    rawPayload: Readonly<Record<string, unknown>>,
  ) => Promise<CloudScheduleRecord>
  readonly stopProjectSchedule?: (
    device: AuthenticatedOrgDevice,
    devicePublicKeyPem: string,
    input: {
      readonly projectCode: string
      readonly scheduleRuleId: string
      readonly reason?: string | undefined
      readonly actionProof: ProjectScheduleActionProof
    },
    rawPayload: Readonly<Record<string, unknown>>,
  ) => Promise<CloudScheduleRecord>
  readonly triggerProjectSchedule?: (
    device: AuthenticatedOrgDevice,
    devicePublicKeyPem: string,
    input: {
      readonly projectCode: string
      readonly scheduleRuleId: string
      readonly occurrenceAtOverride?: string | undefined
      readonly actionProof: ProjectScheduleActionProof
    },
    rawPayload: Readonly<Record<string, unknown>>,
  ) => Promise<CloudScheduleOccurrenceRecord>
  readonly reconcileProjectScheduleOccurrence?: (
    device: AuthenticatedOrgDevice,
    devicePublicKeyPem: string,
    input: ReconcileCloudScheduleOccurrenceInput & {
      readonly projectCode: string
      readonly actionProof: ProjectScheduleActionProof
    },
    rawPayload: Readonly<Record<string, unknown>>,
  ) => Promise<{
    readonly occurrence: CloudScheduleOccurrenceRecord
    readonly schedule: CloudScheduleRecord | null
  }>
  readonly getDingTalkStatus?: (
    device: AuthenticatedOrgDevice,
  ) => Promise<{
    readonly routeConfig: CloudDingTalkRouteConfig | null
    readonly listenerState: 'active' | 'stopped' | 'not_configured' | 'unknown'
    readonly proactiveQualified: boolean
    readonly participants: readonly DingTalkParticipantGrantRecord[]
    readonly groupRoutes: readonly BoundDingTalkGroupRoute[]
  }>
  readonly configureDingTalkRoute?: (
    actor: AuthenticatedAdmin,
    input: ConfigureCloudDingTalkRouteInput,
  ) => Promise<CloudDingTalkRouteConfig>
  readonly beginDingTalkParticipant?: (
    actor: AuthenticatedAdmin,
    input: {
      readonly projectCode: string
      readonly label: string
      readonly memberId?: string | undefined
      readonly ttlMs?: number | undefined
    },
  ) => Promise<{
    readonly challenge: RedactedDingTalkParticipantChallenge
    readonly verificationCode: string
    readonly instruction: string
  }>
  readonly getDingTalkParticipantStatus?: (
    actor: AuthenticatedAdmin,
    challengeId: string,
  ) => Promise<RedactedDingTalkParticipantChallenge>
  readonly cancelDingTalkParticipant?: (
    actor: AuthenticatedAdmin,
    challengeId: string,
  ) => Promise<RedactedDingTalkParticipantChallenge>
  readonly confirmDingTalkParticipant?: (
    actor: AuthenticatedAdmin,
    challengeId: string,
  ) => Promise<{
    readonly grant: DingTalkParticipantGrantRecord
    readonly challenge: RedactedDingTalkParticipantChallenge
  }>
  readonly revokeDingTalkParticipant?: (
    actor: AuthenticatedAdmin,
    input: { readonly grantId: string; readonly reason?: string | undefined },
  ) => Promise<DingTalkParticipantGrantRecord>
  readonly beginDingTalkGroupBinding?: (
    actor: AuthenticatedAdmin,
    input: {
      readonly projectCode: string
      readonly recipientPolicy?: DingTalkGroupRecipientPolicy | undefined
      readonly groupReadable?: boolean | undefined
      readonly ttlMs?: number | undefined
    },
  ) => Promise<{
    readonly challenge: RedactedDingTalkGroupChallenge
    readonly verificationCode: string
    readonly instruction: string
  }>
  readonly getDingTalkGroupBindingStatus?: (
    actor: AuthenticatedAdmin,
    challengeId: string,
  ) => Promise<RedactedDingTalkGroupChallenge>
  readonly cancelDingTalkGroupBinding?: (
    actor: AuthenticatedAdmin,
    challengeId: string,
  ) => Promise<RedactedDingTalkGroupChallenge>
  readonly confirmDingTalkGroupBinding?: (
    actor: AuthenticatedAdmin,
    challengeId: string,
  ) => Promise<{
    readonly route: BoundDingTalkGroupRoute
    readonly challenge: RedactedDingTalkGroupChallenge
  }>
  readonly revokeDingTalkGroupRoute?: (
    actor: AuthenticatedAdmin,
    routeId: string,
  ) => Promise<BoundDingTalkGroupRoute>
}

const phaseDResourceListBodySchema = z.object({
  projectCode: z.string().trim().min(1).max(128).optional(),
}).strict()

const phaseDResourcePreviewBodySchema = z.object({
  resourceId: z.string().trim().min(1).max(128),
}).strict()

const phaseDWritePrepareBodySchema = z.object({
  resourceId: z.string().trim().min(1).max(128),
  proposedValue: z.string().max(MAX_FEISHU_BASE_TEXT_VALUE_CHARS),
  reason: z.string().trim().max(512).optional(),
  clientRequestId: z.string().trim().min(1).max(128).optional(),
  audience: z.enum(['private', 'group']).optional(),
}).strict()

const phaseDWriteListBodySchema = z.object({
  projectCode: z.string().trim().min(1).max(128).optional(),
  resourceId: z.string().trim().min(1).max(128).optional(),
  taskId: z.string().trim().min(1).max(128).optional(),
  state: cloudConnectorWriteStateSchema.optional(),
}).strict()

const phaseDWriteGetBodySchema = z.object({
  writeId: z.uuid(),
}).strict()

const phaseDWriteChallengeBodySchema = z.object({
  writeId: z.uuid(),
  action: z.enum(['approve', 'reject', 'reconcile']),
  expectedBindingDigest: z.string().regex(/^[0-9a-f]{64}$/),
}).strict()

const phaseDWriteDecideBodySchema = z.object({
  writeId: z.uuid(),
  decision: z.enum(['approve', 'reject']),
  expectedBindingDigest: z.string().regex(/^[0-9a-f]{64}$/),
  expectedResourceId: z.string().trim().min(1).max(128).optional(),
  expectedRecordId: z.string().trim().min(1).max(128).optional(),
  expectedFieldId: z.string().trim().min(1).max(128).optional(),
  expectedFieldName: z.string().trim().min(1).max(256).optional(),
  expectedProposedValueSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  expectedAudience: z.enum(['private', 'group']).optional(),
  reason: z.string().trim().max(512).optional(),
  actionProof: projectPublicationActionProofSchema.optional(),
}).strict()

const phaseDWriteExecuteBodySchema = z.object({
  writeId: z.uuid(),
  expectedBindingDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}).strict()

const phaseDWriteReconcileBodySchema = z.object({
  writeId: z.uuid(),
  expectedBindingDigest: z.string().regex(/^[0-9a-f]{64}$/),
  outcome: cloudConnectorReconcileOutcomeSchema,
  reason: z.string().trim().min(1).max(512),
  observedValue: z.string().max(MAX_FEISHU_BASE_TEXT_VALUE_CHARS).nullable().optional(),
  actionProof: projectPublicationActionProofSchema.optional(),
}).strict()

const adminConnectorEnrollBodySchema = z.object({
  resourceId: z.string().trim().min(1).max(128),
  label: z.string().trim().min(1).max(128),
  projectCode: z.string().trim().min(1).max(128),
  feishuAppId: z.string().trim().min(1).max(128),
  feishuTenantKey: z.string().trim().min(1).max(128),
  appToken: z.string().trim().min(1).max(256),
  tableId: z.string().trim().min(1).max(128),
  recordId: z.string().trim().min(1).max(128),
  readProjectionFields: z.array(feishuBaseFieldBindingSchema).min(1).max(16),
  writableField: feishuBaseWritableFieldSchema,
  authMode: connectorAuthModeSchema,
  gatewayUrl: z.url().max(2048).nullable().optional(),
  verifyFieldSchema: z.boolean().optional(),
  readEnabled: z.boolean(),
  writeEnabled: z.boolean(),
  allowedApproverMemberIds: z.array(z.string().trim().min(1).max(128)).min(1).max(64),
}).strict()

const adminConnectorRevokeBodySchema = z.object({
  resourceId: z.string().trim().min(1).max(128),
  reason: z.string().trim().max(512).optional(),
}).strict()

const adminConnectorDisableBodySchema = z.object({
  employeeId: z.string().trim().min(1).max(128),
  resourceId: z.string().trim().min(1).max(128),
  operation: connectorOperationSchema,
  audience: z.enum(['private', 'group']),
  expectedConnectorAuthSeq: z.number().int().nonnegative(),
  operationId: z.string().trim().min(1).max(128),
  reason: z.string().trim().max(512).optional(),
}).strict()

const adminConnectorBindCredentialBodySchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('delegated_user_token'),
    resourceId: z.string().trim().min(1).max(128),
    memberId: z.string().trim().min(1).max(128),
    feishuOpenId: z.string().trim().min(1).max(256),
    feishuUnionId: z.string().trim().min(1).max(256).nullable().optional(),
    feishuAppId: z.string().trim().min(1).max(128).optional(),
    feishuTenantKey: z.string().trim().min(1).max(128).optional(),
    tokenType: z.string().trim().min(1).max(64),
    accessToken: z.string().min(8).max(4096),
    scopes: z.array(z.string().trim().min(1).max(128)).min(1).max(64),
    expiresAt: z.iso.datetime(),
  }).strict(),
  z.object({
    kind: z.literal('caller_scoped_gateway'),
    resourceId: z.string().trim().min(1).max(128),
    gatewayUrl: z.url().max(2048).optional(),
    bearerToken: z.string().min(8).max(4096),
    expiresAt: z.iso.datetime().nullable().optional(),
  }).strict(),
])

const adminConnectorRevokeCredentialBodySchema = z.object({
  resourceId: z.string().trim().min(1).max(128),
  memberId: z.string().trim().min(1).max(128).nullable().optional(),
}).strict()

const projectPlanQueryBodySchema = z.object({
  projectCode: z.string().trim().min(1).max(64),
  status: z.enum(['todo', 'in_progress', 'blocked', 'review', 'done']).optional(),
  assigneeId: z.string().trim().min(1).max(128).optional(),
}).strict()

const projectPlanMutateBodySchema = z.object({
  projectCode: z.string().trim().min(1).max(64),
  expectedRevision: z.number().int().nonnegative(),
  operationId: z.string().trim().min(1).max(128),
  operations: z.array(planMutationOpSchema).min(1).max(100),
}).strict()

const projectActivityListBodySchema = z.object({
  projectCode: z.string().trim().min(1).max(64),
  limit: z.number().int().min(1).max(200).optional(),
  beforeSeq: z.number().int().positive().optional(),
  includeOwnPrivate: z.boolean().optional(),
}).strict()

const projectAssetsListBodySchema = z.object({
  projectCode: z.string().trim().min(1).max(64),
  includeRemoved: z.boolean().optional(),
}).strict()

const projectAssetUploadBeginBodySchema = z.object({
  projectCode: z.string().trim().min(1).max(64),
  relativePath: z.string().trim().min(1).max(256),
  mediaType: z.string().trim().min(1).max(128),
  expectedByteLength: z.number().int().positive(),
  expectedSha256: z.string().regex(/^[0-9a-f]{64}$/),
  expectedBaseDigest: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  destinationAudienceScope: publicationAudienceScopeSchema.optional(),
  disclosure: disclosureMetadataSchema.partial().optional(),
}).strict()

const projectAssetUploadChunkBodySchema = z.object({
  projectCode: z.string().trim().min(1).max(64),
  uploadId: z.string().trim().min(1).max(128),
  offset: z.number().int().nonnegative(),
  dataBase64: z.string().min(1),
}).strict()

const projectAssetUploadCommitBodySchema = z.object({
  projectCode: z.string().trim().min(1).max(64),
  uploadId: z.string().trim().min(1).max(128),
  expectedBaseDigest: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  operationId: z.string().trim().min(1).max(128),
}).strict()

const projectAssetDownloadChunkBodySchema = z.object({
  projectCode: z.string().trim().min(1).max(64),
  relativePath: z.string().trim().min(1).max(256),
  versionDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  offset: z.number().int().nonnegative(),
  length: z.number().int().positive().max(4 * 1024 * 1024).optional(),
}).strict()

const projectAssetRemoveBodySchema = z.object({
  projectCode: z.string().trim().min(1).max(64),
  relativePath: z.string().trim().min(1).max(256),
  reason: z.string().trim().max(256).optional(),
}).strict()

const projectKbRetrieveBodySchema = z.object({
  projectCode: z.string().trim().min(1).max(64),
  query: z.string().trim().min(1).max(512),
  layer: z.enum(['raw', 'all']).optional(),
  limit: z.number().int().min(1).max(50).optional(),
}).strict()

const projectKbReadBodySchema = z.object({
  projectCode: z.string().trim().min(1).max(64),
  path: z.string().trim().min(1).max(256).optional(),
  passageId: z.string().trim().min(1).max(256).optional(),
  maxChars: z.number().int().min(256).max(64_000).optional(),
}).strict()

const projectHandoffPreviewBodySchema = z.object({
  sourceProjectCode: z.string().trim().min(1).max(64),
  destinationProjectCode: z.string().trim().min(1).max(64),
  destinationAudienceScope: publicationAudienceScopeSchema,
  rawSummary: z.string().max(16_000),
  selectedDeliverables: z.array(handoffDeliverableItemSchema).max(64),
  permittedCitations: z.array(handoffCitationItemSchema).max(128),
  rawPersonalConnectorSnippets: z.array(z.string().max(4000)).max(32).optional(),
  renewedReviewApprovalId: z.string().trim().min(1).max(128).optional(),
  explicitReleaseApprovalId: z.string().trim().min(1).max(128).optional(),
  explicitReleaseApprovalIds: z.array(z.string().trim().min(1).max(128)).max(64).optional(),
}).strict()

const projectHandoffSubmitBodySchema = z.object({
  handoffId: z.string().trim().min(1).max(128),
  expectedExportDigest: z.string().regex(/^[0-9a-f]{64}$/),
  expectedDestinationProjectCode: z.string().trim().min(1).max(64),
  expectedDestinationAudienceScope: publicationAudienceScopeSchema,
  linkedPublicationId: z.string().trim().min(1).max(128).optional(),
}).strict()

const projectHandoffDecideBodySchema = z.object({
  handoffId: z.string().trim().min(1).max(128),
  decision: z.enum(['approve', 'reject']),
  expectedExportDigest: z.string().regex(/^[0-9a-f]{64}$/),
  expectedDestinationProjectCode: z.string().trim().min(1).max(64),
  expectedDestinationAudienceScope: publicationAudienceScopeSchema,
  reason: z.string().trim().max(256).optional(),
  actionProof: projectPublicationActionProofSchema.optional(),
}).strict()

const projectHandoffCancelBodySchema = z.object({
  handoffId: z.string().trim().min(1).max(128),
  reason: z.string().trim().max(256).optional(),
}).strict()

const projectHandoffReadBodySchema = z.object({
  handoffId: z.string().trim().min(1).max(128),
}).strict()

const projectCodeOnlyBodySchema = z.object({
  projectCode: z.string().trim().min(1).max(64),
}).strict()

const projectDisclosureRequestBodySchema = z.object({
  projectCode: z.string().trim().min(1).max(64),
  destinationProjectCode: z.string().trim().min(1).max(64).optional(),
  boundDigest: z.string().regex(/^[0-9a-f]{64}$/),
  destinationAudienceScope: publicationAudienceScopeSchema,
  sourcePath: z.string().trim().min(1).max(512).optional(),
  reason: z.string().trim().max(512).optional(),
}).strict()

const projectDisclosureCancelBodySchema = z.object({
  approvalId: z.string().trim().min(1).max(128),
  reason: z.string().trim().max(512).optional(),
}).strict()

const projectDisclosureApproveBodySchema = z.object({
  projectCode: z.string().trim().min(1).max(64),
  destinationProjectCode: z.string().trim().min(1).max(64).optional(),
  boundDigest: z.string().regex(/^[0-9a-f]{64}$/),
  destinationAudienceScope: publicationAudienceScopeSchema,
  approvalId: z.string().trim().min(1).max(128).optional(),
  reason: z.string().trim().max(512).optional(),
  actionProof: projectPublicationActionProofSchema.optional(),
}).strict()

/** Optional Phase D handlers mounted on {@link ResidentAdminTlsServer}. */
export interface ResidentAdminPhaseDHandlers {
  readonly getPhaseDReadiness?: (options: {
    readonly callerMemberId?: string | undefined
    readonly authorizedProjects?: readonly string[] | undefined
  }) => Promise<CloudPhaseDReadinessSnapshot>
  readonly listResources?: (
    device: AuthenticatedOrgDevice,
    filter: { readonly projectCode?: string | undefined },
  ) => Promise<readonly CloudConnectorResourceRecord[]>
  readonly previewResource?: (
    device: AuthenticatedOrgDevice,
    resourceId: string,
  ) => Promise<{
    readonly resourceId: string
    readonly label: string
    readonly recordId: string
    readonly projectedFields: Readonly<Record<string, string | number | boolean | null>>
    readonly recordDigest: string
    readonly providerRequestId: string | null
  }>
  readonly prepareWrite?: (
    device: AuthenticatedOrgDevice,
    input: {
      readonly resourceId: string
      readonly proposedValue: string
      readonly reason?: string | undefined
      readonly clientRequestId?: string | undefined
      readonly audience?: 'private' | 'group' | undefined
    },
  ) => Promise<CloudConnectorWriteRecord>
  readonly listWrites?: (
    device: AuthenticatedOrgDevice,
    filter: {
      readonly projectCode?: string | undefined
      readonly resourceId?: string | undefined
      readonly taskId?: string | undefined
      readonly state?: z.infer<typeof cloudConnectorWriteStateSchema> | undefined
    },
  ) => Promise<readonly CloudConnectorWriteRecord[]>
  readonly getWrite?: (
    device: AuthenticatedOrgDevice,
    writeId: string,
  ) => Promise<{
    readonly write: CloudConnectorWriteRecord
    readonly audit: readonly CloudConnectorAuditEntry[]
  }>
  readonly issueWriteChallenge?: (
    device: AuthenticatedOrgDevice,
    input: {
      readonly writeId: string
      readonly action: 'approve' | 'reject' | 'reconcile'
      readonly expectedBindingDigest: string
    },
  ) => Promise<{
    readonly challengeId: string
    readonly writeId: string
    readonly action: 'approve' | 'reject' | 'reconcile'
    readonly bindingDigest: string
    readonly canonicalMessage: string
    readonly expiresAt: string
  }>
  readonly decideWrite?: (
    device: AuthenticatedOrgDevice,
    input: {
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
    },
  ) => Promise<CloudConnectorWriteRecord>
  readonly executeWrite?: (
    device: AuthenticatedOrgDevice,
    input: {
      readonly writeId: string
      readonly expectedBindingDigest?: string | undefined
    },
  ) => Promise<{
    readonly record: CloudConnectorWriteRecord
    readonly idempotentReplay: boolean
  }>
  readonly reconcileWrite?: (
    device: AuthenticatedOrgDevice,
    input: {
      readonly writeId: string
      readonly expectedBindingDigest: string
      readonly outcome: z.infer<typeof cloudConnectorReconcileOutcomeSchema>
      readonly reason: string
      readonly observedValue?: string | null | undefined
      readonly actionProof: ConnectorActionProof
    },
  ) => Promise<CloudConnectorWriteRecord>
  readonly enrollResource?: (
    actor: AuthenticatedAdmin,
    input: EnrollFeishuBaseResourceInput,
  ) => Promise<CloudConnectorResourceRecord>
  readonly revokeResource?: (
    actor: AuthenticatedAdmin,
    input: { readonly resourceId: string; readonly reason?: string | undefined },
  ) => Promise<CloudConnectorResourceRecord>
  readonly disableConnectorCapability?: (
    actor: AuthenticatedAdmin,
    input: {
      readonly employeeId: string
      readonly resourceId: string
      readonly operation: ConnectorOperation
      readonly audience: 'private' | 'group'
      readonly expectedConnectorAuthSeq: number
      readonly operationId: string
      readonly reason?: string | undefined
    },
  ) => Promise<{
    readonly disabled: ConnectorCapabilityDisableState
    readonly connectorAuthSeq: number
    readonly idempotentReplay: boolean
  }>
  readonly bindCredential?: (
    actor: AuthenticatedAdmin,
    input: z.infer<typeof adminConnectorBindCredentialBodySchema>,
  ) => Promise<RedactedDelegatedCredentialStatus | RedactedGatewayCredentialStatus>
  readonly revokeCredential?: (
    actor: AuthenticatedAdmin,
    input: { readonly resourceId: string; readonly memberId?: string | null | undefined },
  ) => Promise<{ readonly removed: boolean; readonly connectorAuthSeq: number }>
  readonly listAudit?: (actor: AuthenticatedAdmin) => readonly CloudConnectorAuditEntry[]
}

const ORG_READ_ONLY_PATHS = new Set<string>([
  '/v1/org/status',
  '/v1/org/directory',
  '/v1/org/shared/chat/list',
  '/v1/org/shared/chat/read',
  '/v1/org/requests/list',
  '/v1/org/requests/get',
  '/v1/org/deployments/check-access',
  '/v1/org/capabilities/status',
  '/v1/org/tasks/list',
  '/v1/org/tasks/get',
  '/v1/org/artifacts/list',
  '/v1/org/artifacts/chunk',
  '/v1/org/project-publications/list',
  '/v1/org/project-publications/get',
  '/v1/org/clarifications/list',
  '/v1/org/schedules/list',
  '/v1/org/schedules/get',
  '/v1/org/schedules/occurrences/list',
  '/v1/org/phase-c/capabilities',
  '/v1/org/dingtalk/status',
  '/v1/org/phase-d/capabilities',
  '/v1/org/connectors/resources/list',
  '/v1/org/connectors/resources/preview',
  '/v1/org/connectors/writes/list',
  '/v1/org/connectors/writes/get',
  '/v1/org/projects/managers/list',
  '/v1/org/projects/capabilities',
  '/v1/org/projects/plan/query',
  '/v1/org/projects/activity/list',
  '/v1/org/projects/assets/list',
  '/v1/org/projects/assets/download/chunk',
  '/v1/org/projects/kb/retrieve',
  '/v1/org/projects/kb/read',
  '/v1/org/projects/handoff/list',
  '/v1/org/projects/handoff/read',
  '/v1/org/projects/handoff/audit',
  '/v1/org/projects/disclosure/list',
  '/v1/org/projects/joined/list',
  '/v1/org/projects/targets/list',
  '/v1/org/projects/assignments/list',
  '/v1/org/projects/assignments/get',
  '/v1/org/projects/schedules/list',
  '/v1/org/projects/schedules/get',
  '/v1/org/projects/schedules/occurrences/list',
  '/v1/org/projects/schedules/identity/get',
])

/**
 * Sole-writer TLS 1.3 administration server running inside the Linux tenant runtime.
 */
export class ResidentAdminTlsServer {
  private readonly serviceInstanceId = randomUUID()
  private readonly config: ResidentAdminTlsConfig
  private server: HttpsServer | undefined
  private readonly activeRequests = new Set<Promise<void>>()
  private readonly enrollTimestamps: number[] = []
  private readonly mutationTimestamps: number[] = []
  private readonly readTimestamps: number[] = []
  private closing: Promise<void> | undefined
  private closed = false

  /**
   * @param rawConfig - Validated TLS certificate paths, listen address, body limits, and rate limits.
   * @param store - Sole-writer tenant deployment store.
   * @param now - Optional deterministic clock for rate limits and tests.
   * @param sharedChat - Resident member conversation service.
   * @param projectPublication - Optional Phase B project publication and task/artifact download service.
   * @param phaseC - Optional Phase C readiness, clarification, schedule, and DingTalk handlers.
   * @param phaseD - Optional Phase D institution-authorized connector handlers.
   * @param projectWorkspace - Optional P1 transactional Linux Project Hub service.
   */
  constructor(
    rawConfig: ResidentAdminTlsRawConfig,
    private readonly store: CloudDeploymentStore,
    private readonly now: () => number = Date.now,
    private readonly sharedChat?: SharedEmployeeChat,
    private readonly projectPublication?: CloudProjectPublicationService,
    private readonly phaseC?: ResidentAdminPhaseCHandlers,
    private readonly phaseD?: ResidentAdminPhaseDHandlers,
    private readonly projectWorkspace?: CloudProjectWorkspaceService,
  ) {
    this.config = residentAdminTlsConfigSchema.parse(rawConfig)
  }

  /**
   * Load TLS credentials and start listening for TLS 1.3 administration requests.
   *
   * @returns Resolved listening host and port.
   */
  async listen(): Promise<{ readonly host: string; readonly port: number }> {
    if (this.closed) throw new Error('Resident admin TLS server is closed')
    if (this.server) return this.address()
    const [cert, key, ca] = await Promise.all([
      readFile(this.config.certPath),
      readFile(this.config.keyPath),
      this.config.caPath !== undefined ? readFile(this.config.caPath) : Promise.resolve(undefined),
    ])
    const server = createServer({
      cert,
      key,
      minVersion: 'TLSv1.3',
      ...(ca !== undefined
        ? {
          ca,
          requestCert: this.config.requireClientCert,
          rejectUnauthorized: this.config.requireClientCert,
        }
        : {}),
    }, (req, res) => {
      const work = this.handleRequest(req, res).finally(() => { this.activeRequests.delete(work) })
      this.activeRequests.add(work)
    })
    server.requestTimeout = this.config.requestTimeoutMs
    server.headersTimeout = Math.min(this.config.requestTimeoutMs, 10_000)
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.removeListener('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        server.removeListener('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(this.config.port, this.config.host)
    })
    this.server = server
    return this.address()
  }

  /**
   * Return the bound listening address.
   *
   * @returns Resolved TCP host and port.
   */
  address(): { readonly host: string; readonly port: number } {
    const info = this.server?.address()
    if (!info || typeof info === 'string') throw new Error('Resident admin TLS server is not listening')
    const addr: AddressInfo = info
    return { host: addr.address, port: addr.port }
  }

  /**
   * Stop accepting new connections and await active requests before returning.
   *
   * @returns Completion once all active admin handlers have settled.
   */
  close(): Promise<void> {
    if (this.closing) return this.closing
    this.closed = true
    const server = this.server
    this.server = undefined
    this.closing = (async () => {
      if (server) {
        await new Promise<void>((resolve) => {
          server.close(() => { resolve() })
          server.closeIdleConnections()
        })
      }
      await Promise.allSettled([...this.activeRequests])
    })()
    return this.closing
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.closed) {
      sendJson(res, 503, { code: 'SERVER_CLOSING', message: 'Resident admin service is shutting down' })
      return
    }
    if (this.activeRequests.size > this.config.maxConcurrentRequests) {
      sendJson(res, 429, { code: 'RATE_LIMITED', message: 'Too many concurrent administration requests' })
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED', message: 'Use POST for administration operations' })
      return
    }
    const pathname = new URL(req.url ?? '/', 'https://resident-admin.invalid').pathname
    const maxBytes = pathname === '/v1/admin/deployments/stage' || pathname === '/v1/org/requests/submit' || pathname === '/v1/org/employees/publish'
      ? this.config.maxStageBodyBytes
      : this.config.maxControlBodyBytes

    let rawBody: string
    try {
      rawBody = await readBoundedBody(req, maxBytes)
    } catch {
      sendJson(res, 413, { code: 'PAYLOAD_TOO_LARGE', message: 'Administration request body exceeds size limit' })
      return
    }

    let parsedJson: unknown = {}
    if (rawBody.trim() !== '') {
      try {
        parsedJson = JSON.parse(rawBody)
      } catch {
        sendJson(res, 400, { code: 'INVALID_JSON', message: 'Request body must be valid JSON' })
        return
      }
    }

    // Cookies confer zero authority on admin endpoints.
    try {
      if (pathname === '/v1/admin/capabilities') {
        if (!emptyBodySchema.safeParse(parsedJson).success) {
          sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Capabilities endpoint accepts an empty object' })
          return
        }
        sendJson(res, 200, {
          sharedEmployees: true,
          serviceInstanceId: this.serviceInstanceId,
          capabilities: this.store.capabilities(),
          organizationName: this.store.currentOrgState().organizationName,
        })
        return
      }

      if (pathname === '/v1/admin/capabilities/readiness') {
        if (!emptyBodySchema.safeParse(parsedJson).success) {
          sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Capability readiness endpoint accepts an empty object' })
          return
        }
        sendJson(res, 200, await this.store.getPublicWebReadiness())
        return
      }

      if (pathname === '/v1/org/enroll/first-admin/begin') {
        if (!this.consumeQuota(this.enrollTimestamps, this.config.enrollRateLimitWindowMs, this.config.maxEnrollsPerWindow)) {
          sendJson(res, 429, { code: 'RATE_LIMITED', message: 'Too many enrollment attempts; retry later' })
          return
        }
        const parsed = firstAdminBeginBodySchema.safeParse(parsedJson)
        if (!parsed.success) {
          sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid first-administrator enrollment fields' })
          return
        }
        const capabilities = this.store.capabilities()
        const negotiated = negotiateCloudPublishProtocol(parsed.data.clientProtocolVersions, capabilities.protocolVersions)
        if (!negotiated.ok) {
          sendJson(res, 426, { code: negotiated.code, message: negotiated.message, remediation: negotiated.remediation })
          return
        }
        const started = await this.store.beginFirstAdminEnrollment({
          memberId: parsed.data.memberId,
          deviceLabel: parsed.data.deviceLabel,
          publicKeyPem: parsed.data.publicKeyPem,
        })
        sendJson(res, 200, { protocolVersion: negotiated.protocolVersion, ...started, capabilities })
        return
      }

      if (pathname === '/v1/org/enroll/first-admin/complete') {
        if (!this.consumeQuota(this.enrollTimestamps, this.config.enrollRateLimitWindowMs, this.config.maxEnrollsPerWindow)) {
          sendJson(res, 429, { code: 'RATE_LIMITED', message: 'Too many enrollment attempts; retry later' })
          return
        }
        const parsed = firstAdminCompleteBodySchema.safeParse(parsedJson)
        if (!parsed.success) {
          sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid first-administrator completion fields' })
          return
        }
        const completed = await this.store.completeFirstAdminEnrollment(parsed.data)
        const includeProjectDetails = parsed.data.includeProjectDetails === true
        const member = includeProjectDetails
          ? completed.member
          : projectOrgMemberForWire(completed.member, false)
        sendJson(res, 200, { ...completed, member, capabilities: this.store.capabilities() })
        return
      }

      if (pathname === '/v1/org/invites/inspect') {
        if (!this.consumeQuota(this.enrollTimestamps, this.config.enrollRateLimitWindowMs, this.config.maxEnrollsPerWindow)) {
          sendJson(res, 429, { code: 'RATE_LIMITED', message: 'Too many invitation lookups; retry later' })
          return
        }
        const parsed = inviteInspectBodySchema.safeParse(parsedJson)
        if (!parsed.success) {
          sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'inviteCode is required' })
          return
        }
        const preview = await this.store.inspectInvitation(parsed.data.inviteCode)
        sendJson(res, 200, preview)
        return
      }

      if (pathname === '/v1/org/invites/claim') {
        if (!this.consumeQuota(this.enrollTimestamps, this.config.enrollRateLimitWindowMs, this.config.maxEnrollsPerWindow)) {
          sendJson(res, 429, { code: 'RATE_LIMITED', message: 'Too many enrollment attempts; retry later' })
          return
        }
        const parsed = inviteClaimBodySchema.safeParse(parsedJson)
        if (!parsed.success) {
          sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid invitation claim fields' })
          return
        }
        const capabilities = this.store.capabilities()
        const negotiated = negotiateCloudPublishProtocol(parsed.data.clientProtocolVersions, capabilities.protocolVersions)
        if (!negotiated.ok) {
          sendJson(res, 426, { code: negotiated.code, message: negotiated.message, remediation: negotiated.remediation })
          return
        }
        const claimed = await this.store.claimInvitation({
          inviteCode: parsed.data.inviteCode,
          deviceLabel: parsed.data.deviceLabel,
          publicKeyPem: parsed.data.publicKeyPem,
        })
        sendJson(res, 200, { protocolVersion: negotiated.protocolVersion, ...claimed })
        return
      }

      if (pathname === '/v1/org/invites/complete') {
        if (!this.consumeQuota(this.enrollTimestamps, this.config.enrollRateLimitWindowMs, this.config.maxEnrollsPerWindow)) {
          sendJson(res, 429, { code: 'RATE_LIMITED', message: 'Too many enrollment attempts; retry later' })
          return
        }
        const parsed = inviteCompleteBodySchema.safeParse(parsedJson)
        if (!parsed.success) {
          sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid invitation completion fields' })
          return
        }
        const completed = await this.store.completeMemberEnrollment(parsed.data)
        const includeProjectDetails = parsed.data.includeProjectDetails === true
        const member = includeProjectDetails
          ? completed.member
          : projectOrgMemberForWire(completed.member, false)
        sendJson(res, 200, { ...completed, member, capabilities: this.store.capabilities() })
        return
      }

      if (pathname === '/v1/admin/enroll') {
        if (!this.consumeQuota(this.enrollTimestamps, this.config.enrollRateLimitWindowMs, this.config.maxEnrollsPerWindow)) {
          sendJson(res, 429, { code: 'RATE_LIMITED', message: 'Too many enrollment attempts; retry later' })
          return
        }
        const parsed = enrollBodySchema.safeParse(parsedJson)
        if (!parsed.success) {
          sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid enrollment request fields' })
          return
        }
        const capabilities = this.store.capabilities()
        const negotiated = negotiateCloudPublishProtocol(parsed.data.clientProtocolVersions, capabilities.protocolVersions)
        if (!negotiated.ok) {
          sendJson(res, 426, {
            code: negotiated.code,
            message: negotiated.message,
            remediation: negotiated.remediation,
          })
          return
        }
        const enrolled = await this.store.enrollAdmin({
          bootstrapSecret: parsed.data.bootstrapSecret,
          label: parsed.data.label,
        })
        sendJson(res, 200, {
          protocolVersion: negotiated.protocolVersion,
          tenantId: enrolled.tenantId,
          tokenId: enrolled.tokenId,
          adminToken: enrolled.adminToken,
          authorizedProjects: enrolled.authorizedProjects,
          capabilities,
        })
        return
      }

      // Action-proof-authenticated project publication decide, reconcile, handoff decide, and
      // renewed disclosure approval endpoints:
      // NEVER accept host-admin `dsh-admsess.*` sessions and NEVER accept plain `Bearer dsh-dev.*`
      // without a server-verifiable single-use Ed25519/P-256 `actionProof` bound to actor & exact action.
      if (
        pathname === '/v1/org/project-publications/decide'
        || pathname === '/v1/org/project-publications/reconcile'
        || pathname === '/v1/org/projects/handoff/decide'
        || pathname === '/v1/org/projects/disclosure/approve-review'
      ) {
        if (!this.projectPublication) {
          sendJson(res, 503, { code: 'PHASE_B_UNAVAILABLE', message: 'Project publication service is unavailable' })
          return
        }
        if (!this.consumeQuota(this.mutationTimestamps, this.config.mutationRateLimitWindowMs, this.config.maxMutationsPerWindow)) {
          sendJson(res, 429, { code: 'RATE_LIMITED', message: 'Organization rate limit exceeded' })
          return
        }
        const rawAuth = req.headers.authorization?.trim() ?? ''
        let optionalBearerDevice: AuthenticatedOrgDevice | undefined
        if (rawAuth.length > 0) {
          if (rawAuth.startsWith('Bearer dsh-admsess.')) {
            sendJson(res, 403, {
              code: 'NON_DEVICE_TOKEN_REJECTED',
              message: 'Host administrator sessions are not accepted on project publication confirmation endpoints',
            })
            return
          }
          optionalBearerDevice = this.authenticateDeviceRequest(req)
        }
        if (pathname === '/v1/org/project-publications/decide') {
          const parsed = orgProjectPubDecideBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid project publication decision payload' })
            return
          }
          if (!parsed.data.actionProof) {
            sendJson(res, 403, {
              code: 'PROOF_REQUIRED',
              message: 'Server-verifiable action-bound device proof is required to decide a project publication',
            })
            return
          }
          if (optionalBearerDevice !== undefined && optionalBearerDevice.deviceId !== parsed.data.actionProof.deviceId) {
            sendJson(res, 403, {
              code: 'PROOF_INVALID',
              message: 'Authenticated device credential does not match actionProof.deviceId',
            })
            return
          }
          const { device } = this.store.authenticateActiveDeviceForProof(parsed.data.actionProof.deviceId)
          const result = await this.projectPublication.decideByEnrolledManager(device, parsed.data)
          sendJson(res, 200, result)
          return
        }
        if (pathname === '/v1/org/projects/handoff/decide') {
          if (!this.projectWorkspace) {
            sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
            return
          }
          const parsed = projectHandoffDecideBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid project handoff decision payload' })
            return
          }
          if (!parsed.data.actionProof) {
            sendJson(res, 403, {
              code: 'PROOF_REQUIRED',
              message: 'Server-verifiable action-bound device proof is required to decide a project handoff',
            })
            return
          }
          if (optionalBearerDevice !== undefined && optionalBearerDevice.deviceId !== parsed.data.actionProof.deviceId) {
            sendJson(res, 403, {
              code: 'PROOF_INVALID',
              message: 'Authenticated device credential does not match actionProof.deviceId',
            })
            return
          }
          const { device } = this.store.authenticateActiveDeviceForProof(parsed.data.actionProof.deviceId)
          const existing = this.projectWorkspace.getHandoffById(parsed.data.handoffId)
          if (!existing) {
            sendJson(res, 404, { code: 'HANDOFF_NOT_FOUND', message: `Handoff '${parsed.data.handoffId}' was not found` })
            return
          }
          if (existing.linkedPublicationId === null) {
            sendJson(res, 403, {
              code: 'DESTINATION_NOT_BOUND',
              message: 'Handoff must be linked into the single manager review inbox before decision',
            })
            return
          }
          await this.projectPublication.decideByEnrolledManager(device, {
            publicationId: existing.linkedPublicationId,
            decision: parsed.data.decision,
            expectedTaskId: `handoff:${existing.handoffId}`,
            expectedRevisionId: `handoff-rev:${existing.handoffId}`,
            expectedDestinationChatId: `project:${parsed.data.expectedDestinationProjectCode}`,
            expectedBindingDigest: parsed.data.expectedExportDigest,
            expectedSummarySha256: parsed.data.expectedExportDigest,
            reason: parsed.data.reason,
            actionProof: parsed.data.actionProof,
          })
          const updated = this.projectWorkspace.getHandoffById(existing.handoffId)
          if (!updated) {
            sendJson(res, 404, { code: 'HANDOFF_NOT_FOUND', message: `Handoff '${parsed.data.handoffId}' was not found` })
            return
          }
          sendJson(res, 200, {
            handoff: updated,
            renewedApprovalId: updated.status === 'delivered' ? `hnd-appr-${updated.handoffId}` : null,
          })
          return
        }
        if (pathname === '/v1/org/projects/disclosure/approve-review') {
          if (!this.projectWorkspace) {
            sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
            return
          }
          const parsed = projectDisclosureApproveBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid disclosure review approval payload' })
            return
          }
          if (!parsed.data.actionProof) {
            sendJson(res, 403, {
              code: 'PROOF_REQUIRED',
              message: 'Server-verifiable action-bound device proof is required to approve a renewed disclosure review',
            })
            return
          }
          if (optionalBearerDevice !== undefined && optionalBearerDevice.deviceId !== parsed.data.actionProof.deviceId) {
            sendJson(res, 403, {
              code: 'PROOF_INVALID',
              message: 'Authenticated device credential does not match actionProof.deviceId',
            })
            return
          }
          const { device } = this.store.authenticateActiveDeviceForProof(parsed.data.actionProof.deviceId)
          if (!parsed.data.approvalId) {
            sendJson(res, 400, {
              code: 'INVALID_REQUEST',
              message: 'approvalId from /v1/org/projects/disclosure/request-review is required for inbox-confirmed approval',
            })
            return
          }
          const existing = this.projectWorkspace.getRenewedDisclosureApprovalById(parsed.data.approvalId)
          if (!existing) {
            sendJson(res, 404, { code: 'DISCLOSURE_REVIEW_NOT_FOUND', message: `Disclosure review '${parsed.data.approvalId}' was not found` })
            return
          }
          if (!existing.linkedPublicationId) {
            sendJson(res, 403, {
              code: 'DESTINATION_NOT_BOUND',
              message: 'Disclosure review must be registered in the single manager review inbox before confirmation',
            })
            return
          }
          const targetProjectCode = parsed.data.destinationProjectCode ?? existing.destinationProjectCode ?? existing.projectCode
          const expectedDestChatId = targetProjectCode !== existing.projectCode
            ? `project:${targetProjectCode}:audience:${parsed.data.destinationAudienceScope}`
            : `audience:${parsed.data.destinationAudienceScope}`
          await this.projectPublication.decideByEnrolledManager(device, {
            publicationId: existing.linkedPublicationId,
            decision: 'approve',
            expectedTaskId: `disclosure:${existing.approvalId}`,
            expectedRevisionId: `disclosure-rev:${existing.approvalId}`,
            expectedDestinationChatId: expectedDestChatId,
            expectedBindingDigest: parsed.data.boundDigest,
            expectedSummarySha256: parsed.data.boundDigest,
            reason: parsed.data.reason,
            actionProof: parsed.data.actionProof,
          })
          const updated = this.projectWorkspace.getRenewedDisclosureApprovalById(existing.approvalId)
          if (!updated) {
            sendJson(res, 404, { code: 'DISCLOSURE_REVIEW_NOT_FOUND', message: `Disclosure review '${parsed.data.approvalId}' was not found` })
            return
          }
          sendJson(res, 200, { approval: updated })
          return
        }
        const parsed = orgProjectPubReconcileBodySchema.safeParse(parsedJson)
        if (!parsed.success) {
          sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid project publication reconcile payload' })
          return
        }
        if (!parsed.data.actionProof) {
          sendJson(res, 403, {
            code: 'PROOF_REQUIRED',
            message: 'Server-verifiable action-bound device proof is required to reconcile a project publication',
          })
          return
        }
        if (optionalBearerDevice !== undefined && optionalBearerDevice.deviceId !== parsed.data.actionProof.deviceId) {
          sendJson(res, 403, {
            code: 'PROOF_INVALID',
            message: 'Authenticated device credential does not match actionProof.deviceId',
          })
          return
        }
        const { device } = this.store.authenticateActiveDeviceForProof(parsed.data.actionProof.deviceId)
        const result = await this.projectPublication.reconcileUncertainPublication(device, parsed.data)
        sendJson(res, 200, result)
        return
      }

      // Action-proof-authenticated Phase D connector write decide & reconcile endpoints:
      // NEVER accept host-admin `dsh-admsess.*` sessions and NEVER accept plain `Bearer dsh-dev.*`
      // without a server-verifiable single-use Ed25519 `actionProof` bound to exact write target/value.
      if (
        pathname === '/v1/org/connectors/writes/decide'
        || pathname === '/v1/org/connectors/writes/reconcile'
      ) {
        if (!this.phaseD?.decideWrite || !this.phaseD.reconcileWrite) {
          sendJson(res, 503, { code: 'PHASE_D_UNAVAILABLE', message: 'Phase D connector service is unavailable' })
          return
        }
        if (!this.consumeQuota(this.mutationTimestamps, this.config.mutationRateLimitWindowMs, this.config.maxMutationsPerWindow)) {
          sendJson(res, 429, { code: 'RATE_LIMITED', message: 'Organization rate limit exceeded' })
          return
        }
        const rawAuth = req.headers.authorization?.trim() ?? ''
        let optionalBearerDevice: AuthenticatedOrgDevice | undefined
        if (rawAuth.length > 0) {
          if (rawAuth.startsWith('Bearer dsh-admsess.')) {
            sendJson(res, 403, {
              code: 'NON_DEVICE_TOKEN_REJECTED',
              message: 'Host administrator sessions are not accepted on connector write confirmation endpoints',
            })
            return
          }
          optionalBearerDevice = this.authenticateDeviceRequest(req)
        }
        if (pathname === '/v1/org/connectors/writes/decide') {
          const parsed = phaseDWriteDecideBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid connector write decision payload' })
            return
          }
          if (!parsed.data.actionProof) {
            sendJson(res, 403, {
              code: 'PROOF_REQUIRED',
              message: 'Server-verifiable action-bound device proof is required to decide a connector write',
            })
            return
          }
          if (optionalBearerDevice !== undefined && optionalBearerDevice.deviceId !== parsed.data.actionProof.deviceId) {
            sendJson(res, 403, {
              code: 'PROOF_INVALID',
              message: 'Authenticated device credential does not match actionProof.deviceId',
            })
            return
          }
          const { device } = this.store.authenticateActiveDeviceForProof(parsed.data.actionProof.deviceId)
          const write = await this.phaseD.decideWrite(device, {
            ...parsed.data,
            actionProof: parsed.data.actionProof,
          })
          sendJson(res, 200, { write })
          return
        }
        const parsed = phaseDWriteReconcileBodySchema.safeParse(parsedJson)
        if (!parsed.success) {
          sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid connector write reconcile payload' })
          return
        }
        if (!parsed.data.actionProof) {
          sendJson(res, 403, {
            code: 'PROOF_REQUIRED',
            message: 'Server-verifiable action-bound device proof is required to reconcile a connector write',
          })
          return
        }
        if (optionalBearerDevice !== undefined && optionalBearerDevice.deviceId !== parsed.data.actionProof.deviceId) {
          sendJson(res, 403, {
            code: 'PROOF_INVALID',
            message: 'Authenticated device credential does not match actionProof.deviceId',
          })
          return
        }
        const { device } = this.store.authenticateActiveDeviceForProof(parsed.data.actionProof.deviceId)
        const write = await this.phaseD.reconcileWrite(device, {
          ...parsed.data,
          actionProof: parsed.data.actionProof,
        })
        sendJson(res, 200, { write })
        return
      }

      // Action-proof-authenticated P2 designated project manager schedule mutations:
      // Strictly separated from host-admin SSH sessions (`dsh-admsess.*` rejected) and requires
      // a server-verifiable single-use Ed25519 `actionProof` signed by an enrolled designated manager.
      if (
        pathname === '/v1/org/projects/schedules/create'
        || pathname === '/v1/org/projects/schedules/update'
        || pathname === '/v1/org/projects/schedules/stop'
        || pathname === '/v1/org/projects/schedules/trigger'
        || pathname === '/v1/org/projects/schedules/reconcile'
      ) {
        if (!this.phaseC?.createProjectSchedule) {
          sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Project schedule service is unavailable' })
          return
        }
        if (!this.consumeQuota(this.mutationTimestamps, this.config.mutationRateLimitWindowMs, this.config.maxMutationsPerWindow)) {
          sendJson(res, 429, { code: 'RATE_LIMITED', message: 'Organization rate limit exceeded' })
          return
        }
        const rawAuth = req.headers.authorization?.trim() ?? ''
        let optionalBearerDevice: AuthenticatedOrgDevice | undefined
        if (rawAuth.length > 0) {
          if (rawAuth.startsWith('Bearer dsh-admsess.')) {
            sendJson(res, 403, {
              code: 'NON_DEVICE_TOKEN_REJECTED',
              message: 'Host administrator sessions are not accepted on designated project manager schedule endpoints',
            })
            return
          }
          optionalBearerDevice = this.authenticateDeviceRequest(req)
        }
        const rawRecord = z.record(z.string(), z.unknown()).safeParse(parsedJson)
        if (!rawRecord.success) {
          sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'JSON object payload is required' })
          return
        }
        const verifyProofDevice = (proof: ProjectScheduleActionProof | undefined) => {
          if (!proof) {
            sendJson(res, 403, {
              code: 'PROOF_REQUIRED',
              message: 'Server-verifiable action-bound device proof is required for project schedule mutations',
            })
            return null
          }
          if (optionalBearerDevice !== undefined && optionalBearerDevice.deviceId !== proof.deviceId) {
            sendJson(res, 403, {
              code: 'PROOF_INVALID',
              message: 'Authenticated device credential does not match actionProof.deviceId',
            })
            return null
          }
          const verifiedDevice = this.store.authenticateActiveDeviceForProof(proof.deviceId)
          return { ...verifiedDevice, proof }
        }
        if (pathname === '/v1/org/projects/schedules/create') {
          const parsed = createProjectScheduleInputSchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: parsed.error.issues[0]?.message ?? 'Invalid project schedule create payload' })
            return
          }
          const verified = verifyProofDevice(parsed.data.actionProof)
          if (!verified) return
          const schedule = await this.phaseC.createProjectSchedule(
            verified.device,
            verified.publicKeyPem,
            { ...parsed.data, actionProof: verified.proof },
            rawRecord.data,
          )
          sendJson(res, 200, { schedule })
          return
        }
        if (pathname === '/v1/org/projects/schedules/update') {
          if (!this.phaseC.updateProjectSchedule) {
            sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Project schedule update is unavailable' })
            return
          }
          const parsed = updateProjectScheduleInputSchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: parsed.error.issues[0]?.message ?? 'Invalid project schedule update payload' })
            return
          }
          const verified = verifyProofDevice(parsed.data.actionProof)
          if (!verified) return
          const schedule = await this.phaseC.updateProjectSchedule(
            verified.device,
            verified.publicKeyPem,
            { ...parsed.data, actionProof: verified.proof },
            rawRecord.data,
          )
          sendJson(res, 200, { schedule })
          return
        }
        if (pathname === '/v1/org/projects/schedules/stop') {
          if (!this.phaseC.stopProjectSchedule) {
            sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Project schedule stop is unavailable' })
            return
          }
          const parsed = z.object({
            projectCode: z.string().trim().min(1).max(128),
            scheduleRuleId: z.uuid(),
            reason: z.string().trim().max(512).optional(),
            actionProof: projectScheduleActionProofSchema.optional(),
          }).strict().safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid projectCode and scheduleRuleId are required' })
            return
          }
          const verified = verifyProofDevice(parsed.data.actionProof)
          if (!verified) return
          const schedule = await this.phaseC.stopProjectSchedule(
            verified.device,
            verified.publicKeyPem,
            { ...parsed.data, actionProof: verified.proof },
            rawRecord.data,
          )
          sendJson(res, 200, { schedule })
          return
        }
        if (pathname === '/v1/org/projects/schedules/trigger') {
          if (!this.phaseC.triggerProjectSchedule) {
            sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Project schedule trigger is unavailable' })
            return
          }
          const parsed = z.object({
            projectCode: z.string().trim().min(1).max(128),
            scheduleRuleId: z.uuid(),
            occurrenceAtOverride: z.iso.datetime().optional(),
            actionProof: projectScheduleActionProofSchema.optional(),
          }).strict().safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid projectCode and scheduleRuleId are required' })
            return
          }
          const verified = verifyProofDevice(parsed.data.actionProof)
          if (!verified) return
          const occurrence = await this.phaseC.triggerProjectSchedule(
            verified.device,
            verified.publicKeyPem,
            { ...parsed.data, actionProof: verified.proof },
            rawRecord.data,
          )
          sendJson(res, 200, { occurrence })
          return
        }
        if (!this.phaseC.reconcileProjectScheduleOccurrence) {
          sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Project schedule reconciliation is unavailable' })
          return
        }
        const parsed = reconcileCloudScheduleOccurrenceInputSchema.extend({
          projectCode: z.string().trim().min(1).max(128),
          actionProof: projectScheduleActionProofSchema.optional(),
        }).strict().safeParse(parsedJson)
        if (!parsed.success) {
          sendJson(res, 400, { code: 'INVALID_REQUEST', message: parsed.error.issues[0]?.message ?? 'Invalid project schedule reconciliation payload' })
          return
        }
        const verified = verifyProofDevice(parsed.data.actionProof)
        if (!verified) return
        const result = await this.phaseC.reconcileProjectScheduleOccurrence(
          verified.device,
          verified.publicKeyPem,
          { ...parsed.data, actionProof: verified.proof },
          rawRecord.data,
        )
        sendJson(res, 200, result)
        return
      }

      // Enrolled organization member-device routes (`Bearer dsh-dev.<deviceId>.<secret>`).
      if (
        pathname === '/v1/org/status'
        || pathname === '/v1/org/employees/list'
        || pathname === '/v1/org/employees/publish'
        || pathname === '/v1/org/directory'
        || pathname === '/v1/org/devices/revoke-self'
        || pathname === '/v1/org/admin-session/begin'
        || pathname === '/v1/org/admin-session/exchange'
        || pathname === '/v1/org/validate'
        || pathname === '/v1/org/requests/submit'
        || pathname === '/v1/org/shared/chat/list'
        || pathname === '/v1/org/shared/chat/read'
        || pathname === '/v1/org/shared/chat/send'
        || pathname === '/v1/org/requests/list'
        || pathname === '/v1/org/requests/get'
        || pathname === '/v1/org/deployments/check-access'
        || pathname === '/v1/org/capabilities/status'
        || pathname === '/v1/org/tasks/list'
        || pathname === '/v1/org/tasks/get'
        || pathname === '/v1/org/artifacts/list'
        || pathname === '/v1/org/artifacts/chunk'
        || pathname === '/v1/org/project-publications/request'
        || pathname === '/v1/org/project-publications/list'
        || pathname === '/v1/org/project-publications/get'
        || pathname === '/v1/org/project-publications/challenge'
        || pathname === '/v1/org/project-publications/dispatch'
        || pathname === '/v1/org/clarifications/list'
        || pathname === '/v1/org/clarifications/answer'
        || pathname === '/v1/org/schedules/list'
        || pathname === '/v1/org/schedules/get'
        || pathname === '/v1/org/schedules/occurrences/list'
        || pathname === '/v1/org/phase-c/capabilities'
        || pathname === '/v1/org/dingtalk/status'
        || pathname === '/v1/org/phase-d/capabilities'
        || pathname === '/v1/org/connectors/resources/list'
        || pathname === '/v1/org/connectors/resources/preview'
        || pathname === '/v1/org/connectors/writes/prepare'
        || pathname === '/v1/org/connectors/writes/list'
        || pathname === '/v1/org/connectors/writes/get'
        || pathname === '/v1/org/connectors/writes/challenge'
        || pathname === '/v1/org/connectors/writes/execute'
        || pathname === '/v1/org/projects/managers/list'
        || pathname === '/v1/org/projects/capabilities'
        || pathname === '/v1/org/projects/plan/query'
        || pathname === '/v1/org/projects/plan/mutate'
        || pathname === '/v1/org/projects/activity/list'
        || pathname === '/v1/org/projects/assets/list'
        || pathname === '/v1/org/projects/assets/upload/begin'
        || pathname === '/v1/org/projects/assets/upload/chunk'
        || pathname === '/v1/org/projects/assets/upload/commit'
        || pathname === '/v1/org/projects/assets/download/chunk'
        || pathname === '/v1/org/projects/assets/remove'
        || pathname === '/v1/org/projects/kb/retrieve'
        || pathname === '/v1/org/projects/kb/read'
        || pathname === '/v1/org/projects/handoff/preview'
        || pathname === '/v1/org/projects/handoff/submit'
        || pathname === '/v1/org/projects/handoff/cancel'
        || pathname === '/v1/org/projects/handoff/read'
        || pathname === '/v1/org/projects/handoff/list'
        || pathname === '/v1/org/projects/handoff/audit'
        || pathname === '/v1/org/projects/disclosure/request-review'
        || pathname === '/v1/org/projects/disclosure/cancel-review'
        || pathname === '/v1/org/projects/disclosure/list'
        || pathname === '/v1/org/projects/joined/list'
        || pathname === '/v1/org/projects/targets/list'
        || pathname === '/v1/org/projects/targets/withdraw'
        || pathname === '/v1/org/projects/targets/rollback'
        || pathname === '/v1/org/projects/assignments/submit'
        || pathname === '/v1/org/projects/assignments/list'
        || pathname === '/v1/org/projects/assignments/get'
        || pathname === '/v1/org/projects/assignments/cancel'
        || pathname === '/v1/org/projects/schedules/list'
        || pathname === '/v1/org/projects/schedules/get'
        || pathname === '/v1/org/projects/schedules/occurrences/list'
        || pathname === '/v1/org/projects/schedules/identity/get'
        || pathname === '/v1/org/projects/schedules/action-challenge'
      ) {
        const device = this.authenticateDeviceRequest(req)
        const isReadOnlyOrgPath = ORG_READ_ONLY_PATHS.has(pathname)
        const withinQuota = isReadOnlyOrgPath
          ? this.consumeQuota(this.readTimestamps, this.config.readRateLimitWindowMs, this.config.maxReadsPerWindow)
          : this.consumeQuota(this.mutationTimestamps, this.config.mutationRateLimitWindowMs, this.config.maxMutationsPerWindow)
        if (!withinQuota) {
          sendJson(res, 429, { code: 'RATE_LIMITED', message: 'Organization rate limit exceeded' })
          return
        }
        switch (pathname) {
          case '/v1/org/status': {
            const parsed = optionalProjectDetailsBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Status endpoint accepts an empty object or includeProjectDetails' })
              return
            }
            const includeProjectDetails = parsed.data.includeProjectDetails === true
            const inbox = await this.store.listPublicationRequests(device)
            const visibleRequests = includeProjectDetails
              ? inbox.requests
              : inbox.requests.filter((reqItem) => {
                const rev = this.store.getRevision(reqItem.candidateRevisionId)
                return !isUnrepresentableForLegacyV5Manifest(rev?.manifest)
                  && reqItem.diffSummary.projectCapabilityDiffs === undefined
              })
            const active = this.store.currentActiveState()
            const activeRev = this.store.currentActiveRevision()
            sendJson(res, 200, {
              tenantId: device.tenantId,
              organizationName: device.organizationName,
              memberId: device.memberId,
              displayName: device.displayName,
              role: device.role,
              isHostAdmin: inbox.isHostAdmin,
              deviceId: device.deviceId,
              deviceLabel: device.deviceLabel,
              authorizedProjects: device.authorizedProjects,
              pendingCount: visibleRequests.filter(reqItem => reqItem.status === 'pending').length,
              activeRevisionId: active.activeRevisionId,
              activeGeneration: active.generation,
              activeIngressEnabled: activeRev.ingressEnabled,
              capabilities: this.store.capabilities(),
            })
            return
          }
          case '/v1/org/employees/list': {
            if (!emptyBodySchema.safeParse(parsedJson).success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Employee catalog accepts an empty object' })
              return
            }
            sendJson(res, 200, this.store.listSharedEmployees(device))
            return
          }
          case '/v1/org/employees/publish': {
            const parsed = stageBodySchema.omit({ uploadRequestId: true }).safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Expected an employee manifest and its selected files' })
              return
            }
            const manifest = parseManifestOrRespond(parsed.data.manifest, res)
            if (!manifest) return
            const files = parsed.data.files.map(file => ({
              relativePath: file.relativePath,
              content: Buffer.from(file.contentBase64, 'base64'),
              ...(file.disclosure !== undefined ? { disclosure: file.disclosure } : {}),
            }))
            this.sharedChat?.validatePublication(manifest, files)
            sendJson(res, 200, await this.store.publishSharedEmployee(device, manifest, files, parsed.data.disclosure))
            return
          }
          case '/v1/org/directory': {
            const parsed = optionalProjectDetailsBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Directory endpoint accepts an empty object or includeProjectDetails' })
              return
            }
            const includeProjectDetails = parsed.data.includeProjectDetails === true
            const directory = await this.store.listOrgDirectory(device)
            if (includeProjectDetails) {
              sendJson(res, 200, directory)
              return
            }
            sendJson(res, 200, {
              ...directory,
              members: directory.members.map(member => projectOrgMemberForWire(
                member,
                false,
                member.status === 'removed' ? this.store.getLegacyRemovedMemberProjects(member.memberId) : undefined,
              )),
            })
            return
          }
          case '/v1/org/devices/revoke-self': {
            const parsed = deviceRevokeBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid deviceId is required' })
              return
            }
            const revoked = await this.store.revokeOwnDevice(device, parsed.data.deviceId, parsed.data.reason)
            sendJson(res, 200, { device: revoked })
            return
          }
          case '/v1/org/admin-session/begin': {
            if (!emptyBodySchema.safeParse(parsedJson).success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Admin session begin accepts an empty object' })
              return
            }
            const challenge = await this.store.beginAdminSessionChallenge(device)
            sendJson(res, 200, challenge)
            return
          }
          case '/v1/org/admin-session/exchange': {
            const parsed = adminSessionExchangeBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'challengeId and signatureBase64 are required' })
              return
            }
            const session = await this.store.exchangeAdminSession(device, parsed.data)
            sendJson(res, 200, session)
            return
          }
          case '/v1/org/validate': {
            const parsed = validateBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Validation request requires a manifest object' })
              return
            }
            const manifest = parseManifestOrRespond(parsed.data.manifest, res)
            if (!manifest) return
            const validation = await this.store.validateManifest({
              tokenId: `member:${device.memberId}:${device.deviceId}`,
              tenantId: device.tenantId,
              label: device.displayName,
              authorizedProjects: device.authorizedProjects,
              authKind: 'ssh_session',
              memberId: device.memberId,
              displayName: device.displayName,
              deviceId: device.deviceId,
            }, manifest)
            sendJson(res, 200, { validation })
            return
          }
          case '/v1/org/requests/submit': {
            const parsed = requestSubmitBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid publication submission fields' })
              return
            }
            const manifest = parseManifestOrRespond(parsed.data.manifest, res)
            if (!manifest) return
            const decodedFiles = parsed.data.files.map(file => ({
              relativePath: file.relativePath,
              content: Buffer.from(file.contentBase64, 'base64'),
              ...(file.disclosure !== undefined ? { disclosure: file.disclosure } : {}),
            }))
            const includeDetails = parsed.data.includeCapabilityDetails === true
            const includeConnectorDetails = parsed.data.includeConnectorDetails === true
            const includeProjectDetails = parsed.data.includeProjectDetails === true
            if (isUnrepresentableForLegacyV5Manifest(manifest) && !includeProjectDetails) {
              sendJson(res, 422, {
                code: 'UNSUPPORTED_MANIFEST_VERSION',
                message: 'Submitting manifest v6 project grants requires negotiating v6 project details (includeProjectDetails: true)',
              })
              return
            }
            const submitted = await this.store.submitPublicationRequest(device, {
              submissionRequestId: parsed.data.submissionRequestId,
              manifest,
              files: decodedFiles,
              ...(parsed.data.audienceScope !== undefined ? { audienceScope: parsed.data.audienceScope } : {}),
              ...(parsed.data.organizationWideConfirmed !== undefined
                ? { organizationWideConfirmed: parsed.data.organizationWideConfirmed }
                : {}),
              ...(parsed.data.baseActiveRevisionId !== undefined
                ? { baseActiveRevisionId: parsed.data.baseActiveRevisionId }
                : {}),
            })
            sendJson(res, 200, {
              ...submitted,
              request: projectPublicationRequestForWire(submitted.request, includeDetails, includeConnectorDetails, includeProjectDetails),
              revision: projectRevisionForWire(submitted.revision, includeDetails),
            })
            return
          }
          case '/v1/org/shared/chat/list':
          case '/v1/org/shared/chat/read':
          case '/v1/org/shared/chat/send': {
            if (!this.sharedChat) {
              sendJson(res, 503, { code: 'CHAT_UNAVAILABLE', message: 'Shared employee chat unavailable' })
              return
            }
            if (pathname.endsWith('/send')) {
              const input = sharedChatSendInput.safeParse(parsedJson)
              if (input.success) {
                sendJson(res, 200, await this.sharedChat.send(device, input.data))
                return
              }
            } else if (pathname.endsWith('/read')) {
              const input = sharedChatReadInput.safeParse(parsedJson)
              if (input.success) {
                sendJson(res, 200, this.sharedChat.read(device, input.data))
                return
              }
            } else {
              const input = sharedChatListInput.safeParse(parsedJson)
              if (input.success) {
                sendJson(res, 200, this.sharedChat.list(device, input.data.employeeId))
                return
              }
            }
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid shared conversation input' })
            return
          }
          case '/v1/org/requests/list': {
            const parsed = requestListBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid request list filter' })
              return
            }
            const listed = await this.store.listPublicationRequests(device, parsed.data)
            const includeDetails = parsed.data.includeCapabilityDetails === true
            const includeConnectorDetails = parsed.data.includeConnectorDetails === true
            const includeProjectDetails = parsed.data.includeProjectDetails === true
            const visibleRequests = includeProjectDetails
              ? listed.requests
              : listed.requests.filter((reqItem) => {
                const rev = this.store.getRevision(reqItem.candidateRevisionId)
                return !isUnrepresentableForLegacyV5Manifest(rev?.manifest)
                  && reqItem.diffSummary.projectCapabilityDiffs === undefined
              })
            sendJson(res, 200, {
              ...listed,
              pendingCount: visibleRequests.filter(reqItem => reqItem.status === 'pending').length,
              requests: visibleRequests.map(reqItem =>
                projectPublicationRequestForWire(reqItem, includeDetails, includeConnectorDetails, includeProjectDetails)),
            })
            return
          }
          case '/v1/org/requests/get': {
            const parsed = requestGetBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'requestId is required' })
              return
            }
            const includeProjectDetails = parsed.data.includeProjectDetails === true
            const requestRecord = await this.store.getPublicationRequest(device, parsed.data.requestId)
            const candidateRev = this.store.getRevision(requestRecord.candidateRevisionId)
            if (
              !includeProjectDetails
              && (isUnrepresentableForLegacyV5Manifest(candidateRev?.manifest)
                || requestRecord.diffSummary.projectCapabilityDiffs !== undefined)
            ) {
              sendJson(res, 422, {
                code: 'UNSUPPORTED_MANIFEST_VERSION',
                message: `Publication request '${requestRecord.requestId}' carries manifest v6 project grants that this client version cannot represent`,
              })
              return
            }
            sendJson(res, 200, {
              request: projectPublicationRequestForWire(
                requestRecord,
                parsed.data.includeCapabilityDetails === true,
                parsed.data.includeConnectorDetails === true,
                includeProjectDetails,
              ),
            })
            return
          }
          case '/v1/org/capabilities/status': {
            const parsed = capabilityStatusBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid capability status request fields' })
              return
            }
            sendJson(res, 200, await this.store.getCapabilityStatus({
              includeWorkflowDetails: parsed.data.includeWorkflowDetails === true,
              includeProjectDetails: parsed.data.includeProjectDetails === true,
            }))
            return
          }
          case '/v1/org/projects/managers/list': {
            const parsed = projectManagerListBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid project manager list filter' })
              return
            }
            if (parsed.data.projectCode !== undefined && !device.authorizedProjects.includes(parsed.data.projectCode)) {
              sendJson(res, 403, { code: 'PROJECT_NOT_AUTHORIZED', message: `Project '${parsed.data.projectCode}' is not authorized for this member` })
              return
            }
            const managers = this.store.listProjectManagers(parsed.data.projectCode)
              .filter(mgr => device.authorizedProjects.includes(mgr.projectCode))
            sendJson(res, 200, { managers })
            return
          }
          case '/v1/org/projects/capabilities': {
            if (!emptyBodySchema.safeParse(parsedJson).success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Project capabilities endpoint accepts an empty object' })
              return
            }
            const readiness = await this.store.resolveProjectReadiness()
            if (readiness === undefined) {
              sendJson(res, 503, { code: 'PROJECT_CAPABILITY_NOT_READY', message: 'Project workspace readiness is not mounted on this runtime' })
              return
            }
            sendJson(res, 200, readiness)
            return
          }
          case '/v1/org/deployments/check-access': {
            const parsed = checkAccessBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid access check fields' })
              return
            }
            const access = this.store.authorizeRevisionReader(device.memberId, {
              ...parsed.data,
              deviceId: device.deviceId,
            })
            if (!access.allowed) {
              const wireCode = access.code === 'FORGED_OWNERSHIP_REJECTED' || access.code === 'NOT_PRIVATE_TASK_OWNER'
                ? access.code
                : 'AUDIENCE_DENIED'
              sendJson(res, 403, { code: wireCode, message: access.reason ?? 'Reader is outside approved audience', access })
              return
            }
            sendJson(res, 200, { access })
            return
          }
          case '/v1/org/tasks/list': {
            if (!this.projectPublication) {
              sendJson(res, 503, { code: 'PHASE_B_UNAVAILABLE', message: 'Project task progress service is unavailable' })
              return
            }
            const parsed = orgTasksListBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid tasks list filter' })
              return
            }
            const tasks = await this.projectPublication.listAuthorizedTasks(device, parsed.data)
            sendJson(res, 200, { tasks })
            return
          }
          case '/v1/org/tasks/get': {
            if (!this.projectPublication) {
              sendJson(res, 503, { code: 'PHASE_B_UNAVAILABLE', message: 'Project task progress service is unavailable' })
              return
            }
            const parsed = orgTaskGetBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'taskId is required' })
              return
            }
            const task = await this.projectPublication.getAuthorizedTask(device, parsed.data.taskId)
            sendJson(res, 200, { task })
            return
          }
          case '/v1/org/artifacts/list': {
            if (!this.projectPublication) {
              sendJson(res, 503, { code: 'PHASE_B_UNAVAILABLE', message: 'Artifact store service is unavailable' })
              return
            }
            const parsed = orgArtifactsListBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid artifacts list filter' })
              return
            }
            const artifacts = await this.projectPublication.listAuthorizedArtifacts(device, parsed.data)
            sendJson(res, 200, { artifacts })
            return
          }
          case '/v1/org/artifacts/chunk': {
            if (!this.projectPublication) {
              sendJson(res, 503, { code: 'PHASE_B_UNAVAILABLE', message: 'Artifact download service is unavailable' })
              return
            }
            const parsed = orgArtifactChunkBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid artifact chunk request fields' })
              return
            }
            const chunk = await this.projectPublication.readAuthorizedArtifactChunk(device, parsed.data)
            sendJson(res, 200, { chunk })
            return
          }
          case '/v1/org/project-publications/request': {
            if (!this.projectPublication) {
              sendJson(res, 503, { code: 'PHASE_B_UNAVAILABLE', message: 'Project publication service is unavailable' })
              return
            }
            const parsed = orgProjectPubRequestBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid project publication request fields' })
              return
            }
            const { surface, ...reqInput } = parsed.data
            const result = await this.projectPublication.requestPublication(device, reqInput, surface ?? 'desktop_broker')
            sendJson(res, 200, result)
            return
          }
          case '/v1/org/project-publications/list': {
            if (!this.projectPublication) {
              sendJson(res, 503, { code: 'PHASE_B_UNAVAILABLE', message: 'Project publication service is unavailable' })
              return
            }
            const parsed = orgProjectPubListBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid project publication list filter' })
              return
            }
            sendJson(res, 200, this.projectPublication.listPublicationsForDevice(device, parsed.data))
            return
          }
          case '/v1/org/project-publications/get': {
            if (!this.projectPublication) {
              sendJson(res, 503, { code: 'PHASE_B_UNAVAILABLE', message: 'Project publication service is unavailable' })
              return
            }
            const parsed = orgProjectPubGetBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'publicationId is required' })
              return
            }
            const record = this.projectPublication.getPublicationForDevice(device, parsed.data.publicationId, {
              includeProjectDetails: parsed.data.includeProjectDetails,
            })
            sendJson(res, 200, { record })
            return
          }
          case '/v1/org/project-publications/challenge': {
            if (!this.projectPublication) {
              sendJson(res, 503, { code: 'PHASE_B_UNAVAILABLE', message: 'Project publication service is unavailable' })
              return
            }
            const parsed = orgProjectPubChallengeBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid project publication challenge request' })
              return
            }
            const challenge = await this.projectPublication.issueActionChallenge(device, parsed.data)
            sendJson(res, 200, { challenge })
            return
          }
          case '/v1/org/project-publications/dispatch': {
            if (!this.projectPublication) {
              sendJson(res, 503, { code: 'PHASE_B_UNAVAILABLE', message: 'Project publication service is unavailable' })
              return
            }
            const parsed = orgProjectPubDispatchBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'publicationId is required' })
              return
            }
            // Verify caller is either requester or designated manager before triggering dispatch.
            this.projectPublication.getPublicationForDevice(device, parsed.data.publicationId)
            const record = await this.projectPublication.dispatchPublication(parsed.data.publicationId)
            sendJson(res, 200, { record })
            return
          }
          case '/v1/org/clarifications/list': {
            if (!this.phaseC?.listClarifications) {
              sendJson(res, 503, { code: 'PHASE_C_UNAVAILABLE', message: 'Clarification service is unavailable' })
              return
            }
            const parsed = orgClarificationsListBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid clarification list filter' })
              return
            }
            const clarifications = this.phaseC.listClarifications(device, parsed.data)
            sendJson(res, 200, { clarifications })
            return
          }
          case '/v1/org/clarifications/answer': {
            if (!this.phaseC?.answerClarification) {
              sendJson(res, 503, { code: 'PHASE_C_UNAVAILABLE', message: 'Clarification service is unavailable' })
              return
            }
            const parsed = orgClarificationAnswerBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'clarificationId and answerText are required' })
              return
            }
            const result = await this.phaseC.answerClarification(device, parsed.data)
            sendJson(res, 200, result)
            return
          }
          case '/v1/org/schedules/list': {
            if (!this.phaseC?.listSchedules) {
              sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Cloud scheduler service is unavailable' })
              return
            }
            const parsed = orgSchedulesListBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid schedule list filter' })
              return
            }
            sendJson(res, 200, { schedules: this.phaseC.listSchedules(device, parsed.data) })
            return
          }
          case '/v1/org/schedules/get': {
            if (!this.phaseC?.getSchedule) {
              sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Cloud scheduler service is unavailable' })
              return
            }
            const parsed = orgScheduleGetBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid scheduleRuleId is required' })
              return
            }
            sendJson(res, 200, this.phaseC.getSchedule(device, parsed.data.scheduleRuleId))
            return
          }
          case '/v1/org/schedules/occurrences/list': {
            if (!this.phaseC?.listScheduleOccurrences) {
              sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Cloud scheduler service is unavailable' })
              return
            }
            const parsed = orgScheduleOccurrencesListBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid schedule occurrences filter' })
              return
            }
            sendJson(res, 200, { occurrences: this.phaseC.listScheduleOccurrences(device, parsed.data) })
            return
          }
          case '/v1/org/phase-c/capabilities': {
            if (!emptyBodySchema.safeParse(parsedJson).success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Phase C capabilities endpoint accepts an empty object' })
              return
            }
            if (!this.phaseC?.getPhaseCReadiness) {
              sendJson(res, 503, { code: 'PHASE_C_UNAVAILABLE', message: 'Phase C readiness is unavailable' })
              return
            }
            sendJson(res, 200, await this.phaseC.getPhaseCReadiness())
            return
          }
          case '/v1/org/dingtalk/status': {
            if (!emptyBodySchema.safeParse(parsedJson).success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'DingTalk status endpoint accepts an empty object' })
              return
            }
            if (!this.phaseC?.getDingTalkStatus) {
              sendJson(res, 503, { code: 'DINGTALK_UNAVAILABLE', message: 'DingTalk channel service is unavailable' })
              return
            }
            sendJson(res, 200, await this.phaseC.getDingTalkStatus(device))
            return
          }
          case '/v1/org/phase-d/capabilities': {
            if (!emptyBodySchema.safeParse(parsedJson).success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Phase D capabilities endpoint accepts an empty object' })
              return
            }
            if (!this.phaseD?.getPhaseDReadiness) {
              sendJson(res, 503, { code: 'PHASE_D_UNAVAILABLE', message: 'Phase D connector service is unavailable' })
              return
            }
            sendJson(res, 200, await this.phaseD.getPhaseDReadiness({
              callerMemberId: device.memberId,
              authorizedProjects: device.authorizedProjects,
            }))
            return
          }
          case '/v1/org/connectors/resources/list': {
            if (!this.phaseD?.listResources) {
              sendJson(res, 503, { code: 'PHASE_D_UNAVAILABLE', message: 'Phase D connector service is unavailable' })
              return
            }
            const parsed = phaseDResourceListBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid connector resource list filter' })
              return
            }
            sendJson(res, 200, { resources: await this.phaseD.listResources(device, parsed.data) })
            return
          }
          case '/v1/org/connectors/resources/preview': {
            if (!this.phaseD?.previewResource) {
              sendJson(res, 503, { code: 'PHASE_D_UNAVAILABLE', message: 'Phase D connector service is unavailable' })
              return
            }
            const parsed = phaseDResourcePreviewBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid resourceId is required to preview a connector record' })
              return
            }
            const preview = await this.phaseD.previewResource(device, parsed.data.resourceId)
            sendJson(res, 200, {
              resourceId: preview.resourceId,
              label: preview.label,
              recordId: preview.recordId,
              projectedFields: preview.projectedFields,
              recordDigest: preview.recordDigest,
              providerRequestId: preview.providerRequestId,
            })
            return
          }
          case '/v1/org/connectors/writes/prepare': {
            if (!this.phaseD?.prepareWrite) {
              sendJson(res, 503, { code: 'PHASE_D_UNAVAILABLE', message: 'Phase D connector service is unavailable' })
              return
            }
            const parsed = phaseDWritePrepareBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid connector write preparation payload' })
              return
            }
            sendJson(res, 200, { write: await this.phaseD.prepareWrite(device, parsed.data) })
            return
          }
          case '/v1/org/connectors/writes/list': {
            if (!this.phaseD?.listWrites) {
              sendJson(res, 503, { code: 'PHASE_D_UNAVAILABLE', message: 'Phase D connector service is unavailable' })
              return
            }
            const parsed = phaseDWriteListBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid connector write list filter' })
              return
            }
            sendJson(res, 200, { writes: await this.phaseD.listWrites(device, parsed.data) })
            return
          }
          case '/v1/org/connectors/writes/get': {
            if (!this.phaseD?.getWrite) {
              sendJson(res, 503, { code: 'PHASE_D_UNAVAILABLE', message: 'Phase D connector service is unavailable' })
              return
            }
            const parsed = phaseDWriteGetBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid writeId is required' })
              return
            }
            sendJson(res, 200, await this.phaseD.getWrite(device, parsed.data.writeId))
            return
          }
          case '/v1/org/connectors/writes/challenge': {
            if (!this.phaseD?.issueWriteChallenge) {
              sendJson(res, 503, { code: 'PHASE_D_UNAVAILABLE', message: 'Phase D connector service is unavailable' })
              return
            }
            const parsed = phaseDWriteChallengeBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid connector write challenge payload' })
              return
            }
            sendJson(res, 200, await this.phaseD.issueWriteChallenge(device, parsed.data))
            return
          }
          case '/v1/org/connectors/writes/execute': {
            if (!this.phaseD?.executeWrite) {
              sendJson(res, 503, { code: 'PHASE_D_UNAVAILABLE', message: 'Phase D connector service is unavailable' })
              return
            }
            const parsed = phaseDWriteExecuteBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid writeId is required to execute an approved write' })
              return
            }
            const executed = await this.phaseD.executeWrite(device, parsed.data)
            sendJson(res, 200, { write: executed.record, idempotentReplay: executed.idempotentReplay })
            return
          }
          case '/v1/org/projects/plan/query': {
            if (!this.projectWorkspace) {
              sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
              return
            }
            const parsed = projectPlanQueryBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid project plan query payload' })
              return
            }
            sendJson(res, 200, this.projectWorkspace.queryPlan(device, parsed.data))
            return
          }
          case '/v1/org/projects/plan/mutate': {
            if (!this.projectWorkspace) {
              sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
              return
            }
            const parsed = projectPlanMutateBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid project plan mutation payload' })
              return
            }
            sendJson(res, 200, await this.projectWorkspace.mutatePlan(device, parsed.data))
            return
          }
          case '/v1/org/projects/activity/list': {
            if (!this.projectWorkspace) {
              sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
              return
            }
            const parsed = projectActivityListBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid project activity query payload' })
              return
            }
            sendJson(res, 200, { events: this.projectWorkspace.listActivity(device, parsed.data) })
            return
          }
          case '/v1/org/projects/assets/list': {
            if (!this.projectWorkspace) {
              sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
              return
            }
            const parsed = projectAssetsListBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid project assets list payload' })
              return
            }
            sendJson(res, 200, { assets: this.projectWorkspace.listAssets(device, parsed.data) })
            return
          }
          case '/v1/org/projects/assets/upload/begin': {
            if (!this.projectWorkspace) {
              sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
              return
            }
            const parsed = projectAssetUploadBeginBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid project asset upload initiation payload' })
              return
            }
            sendJson(res, 200, { upload: await this.projectWorkspace.beginAssetUpload(device, parsed.data) })
            return
          }
          case '/v1/org/projects/assets/upload/chunk': {
            if (!this.projectWorkspace) {
              sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
              return
            }
            const parsed = projectAssetUploadChunkBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid project asset upload chunk payload' })
              return
            }
            sendJson(res, 200, { upload: await this.projectWorkspace.uploadAssetChunk(device, parsed.data) })
            return
          }
          case '/v1/org/projects/assets/upload/commit': {
            if (!this.projectWorkspace) {
              sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
              return
            }
            const parsed = projectAssetUploadCommitBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid project asset upload commit payload' })
              return
            }
            sendJson(res, 200, await this.projectWorkspace.commitAssetUpload(device, parsed.data))
            return
          }
          case '/v1/org/projects/assets/download/chunk': {
            if (!this.projectWorkspace) {
              sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
              return
            }
            const parsed = projectAssetDownloadChunkBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid project asset download chunk payload' })
              return
            }
            sendJson(res, 200, await this.projectWorkspace.downloadAssetChunk(device, parsed.data))
            return
          }
          case '/v1/org/projects/assets/remove': {
            if (!this.projectWorkspace) {
              sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
              return
            }
            const parsed = projectAssetRemoveBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid project asset remove payload' })
              return
            }
            sendJson(res, 200, { asset: await this.projectWorkspace.removeAsset(device, parsed.data) })
            return
          }
          case '/v1/org/projects/kb/retrieve': {
            if (!this.projectWorkspace) {
              sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
              return
            }
            const parsed = projectKbRetrieveBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid project KB retrieve payload' })
              return
            }
            sendJson(res, 200, await this.projectWorkspace.retrieveKb(device, parsed.data))
            return
          }
          case '/v1/org/projects/kb/read': {
            if (!this.projectWorkspace) {
              sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
              return
            }
            const parsed = projectKbReadBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid project KB read payload' })
              return
            }
            sendJson(res, 200, await this.projectWorkspace.readKbSource(device, parsed.data))
            return
          }
          case '/v1/org/projects/handoff/preview': {
            if (!this.projectWorkspace) {
              sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
              return
            }
            const parsed = projectHandoffPreviewBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid project handoff preview payload' })
              return
            }
            sendJson(res, 200, { handoff: await this.projectWorkspace.previewHandoffExport(device, parsed.data) })
            return
          }
          case '/v1/org/projects/handoff/submit': {
            if (!this.projectWorkspace) {
              sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
              return
            }
            const parsed = projectHandoffSubmitBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid project handoff submit payload' })
              return
            }
            sendJson(res, 200, { handoff: await this.projectWorkspace.submitHandoffExport(device, parsed.data) })
            return
          }
          case '/v1/org/projects/handoff/cancel': {
            if (!this.projectWorkspace) {
              sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
              return
            }
            const parsed = projectHandoffCancelBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid project handoff cancel payload' })
              return
            }
            sendJson(res, 200, { handoff: await this.projectWorkspace.cancelHandoffExport(device, parsed.data) })
            return
          }
          case '/v1/org/projects/handoff/read': {
            if (!this.projectWorkspace) {
              sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
              return
            }
            const parsed = projectHandoffReadBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid project handoff read payload' })
              return
            }
            sendJson(res, 200, { handoff: await this.projectWorkspace.readHandoffExport(device, parsed.data.handoffId) })
            return
          }
          case '/v1/org/projects/handoff/list': {
            if (!this.projectWorkspace) {
              sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
              return
            }
            const parsed = projectCodeOnlyBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid projectCode is required' })
              return
            }
            sendJson(res, 200, { handoffs: this.projectWorkspace.listHandoffs(device, parsed.data.projectCode) })
            return
          }
          case '/v1/org/projects/handoff/audit': {
            if (!this.projectWorkspace) {
              sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
              return
            }
            const parsed = projectCodeOnlyBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid projectCode is required' })
              return
            }
            sendJson(res, 200, { audit: this.projectWorkspace.listHandoffAudit(device, parsed.data.projectCode) })
            return
          }
          case '/v1/org/projects/disclosure/request-review': {
            if (!this.projectWorkspace) {
              sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
              return
            }
            const parsed = projectDisclosureRequestBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid disclosure review request payload' })
              return
            }
            sendJson(res, 200, await this.projectWorkspace.requestRenewedDisclosureReview(device, parsed.data))
            return
          }
          case '/v1/org/projects/disclosure/cancel-review': {
            if (!this.projectWorkspace) {
              sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
              return
            }
            const parsed = projectDisclosureCancelBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid disclosure review cancel payload' })
              return
            }
            const approval = await this.projectWorkspace.cancelRenewedDisclosureReview(device, parsed.data)
            sendJson(res, 200, { approval })
            return
          }
          case '/v1/org/projects/disclosure/list': {
            if (!this.projectWorkspace) {
              sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
              return
            }
            const parsed = projectCodeOnlyBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid projectCode is required' })
              return
            }
            sendJson(res, 200, { approvals: this.projectWorkspace.listRenewedDisclosureApprovals(device, parsed.data.projectCode) })
            return
          }
          case '/v1/org/projects/joined/list': {
            if (!this.projectWorkspace) {
              sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
              return
            }
            if (!emptyBodySchema.safeParse(parsedJson).success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Joined projects endpoint accepts an empty object' })
              return
            }
            sendJson(res, 200, { projects: this.projectWorkspace.listJoinedProjects(device) })
            return
          }
          case '/v1/org/projects/targets/list': {
            const parsed = projectCodeOnlyBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid projectCode is required' })
              return
            }
            sendJson(res, 200, { targets: this.store.listAuthorizedProjectTargets(device, parsed.data.projectCode) })
            return
          }
          case '/v1/org/projects/targets/withdraw': {
            const parsed = z.object({
              projectCode: z.string().trim().min(1).max(64),
              publishedTargetId: z.string().trim().min(1).max(128),
              reason: z.string().trim().min(1).max(512),
            }).strict().safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid project target withdrawal payload' })
              return
            }
            const target = await this.store.withdrawProjectTarget(device, parsed.data)
            sendJson(res, 200, { target })
            return
          }
          case '/v1/org/projects/targets/rollback': {
            const parsed = z.object({
              projectCode: z.string().trim().min(1).max(64),
              publishedTargetId: z.string().trim().min(1).max(128),
              targetRevisionId: z.string().trim().min(1).max(128),
              expectedActiveRevisionId: z.string().trim().min(1).max(128),
              reason: z.string().trim().min(1).max(512),
            }).strict().safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid project target rollback payload' })
              return
            }
            const target = await this.store.rollbackProjectTarget(device, parsed.data)
            sendJson(res, 200, { target })
            return
          }
          case '/v1/org/projects/assignments/submit': {
            if (!this.projectWorkspace) {
              sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
              return
            }
            const parsed = z.object({
              projectCode: z.string().trim().min(1).max(64),
              assignmentId: z.string().trim().min(1).max(128),
              planItemId: z.string().trim().min(1).max(128).nullable().optional(),
              targetKind: z.enum(['employee', 'standing_team']),
              targetId: z.string().trim().min(1).max(128),
              standingTeamTemplate: z.enum(APPROVED_STANDING_TEAM_TEMPLATES).nullable().optional(),
              prompt: z.string().min(1).max(32_000),
              pinnedAssetDigests: z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(256).optional(),
              requesterMemberId: z.string().optional(),
              ownerMemberId: z.string().optional(),
            }).strict().safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid project assignment submission payload' })
              return
            }
            const result = await this.projectWorkspace.submitProjectAssignment(device, parsed.data)
            sendJson(res, 200, result)
            return
          }
          case '/v1/org/projects/assignments/list': {
            if (!this.projectWorkspace) {
              sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
              return
            }
            const parsed = projectCodeOnlyBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid projectCode is required' })
              return
            }
            sendJson(res, 200, { assignments: this.projectWorkspace.listProjectAssignments(device, parsed.data.projectCode) })
            return
          }
          case '/v1/org/projects/assignments/get': {
            if (!this.projectWorkspace) {
              sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
              return
            }
            const parsed = z.object({
              projectCode: z.string().trim().min(1).max(64),
              assignmentId: z.string().trim().min(1).max(128),
            }).strict().safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid projectCode and assignmentId are required' })
              return
            }
            sendJson(res, 200, {
              assignment: this.projectWorkspace.getProjectAssignment(device, parsed.data.projectCode, parsed.data.assignmentId),
            })
            return
          }
          case '/v1/org/projects/assignments/cancel': {
            if (!this.projectWorkspace) {
              sendJson(res, 503, { code: 'PROJECT_HUB_UNAVAILABLE', message: 'Project workspace hub service is unavailable' })
              return
            }
            const parsed = z.object({
              projectCode: z.string().trim().min(1).max(64),
              assignmentId: z.string().trim().min(1).max(128),
              reason: z.string().max(512).optional(),
            }).strict().safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid assignment cancellation payload' })
              return
            }
            const assignment = await this.projectWorkspace.cancelProjectAssignment(
              device,
              parsed.data.projectCode,
              parsed.data.assignmentId,
              parsed.data.reason,
            )
            sendJson(res, 200, { assignment })
            return
          }
          case '/v1/org/projects/schedules/list': {
            if (!this.phaseC?.listProjectSchedules) {
              sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Project schedules service is unavailable' })
              return
            }
            const parsed = z.object({
              projectCode: z.string().trim().min(1).max(128),
              state: cloudScheduleStateSchema.optional(),
            }).strict().safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid projectCode is required' })
              return
            }
            sendJson(res, 200, this.phaseC.listProjectSchedules(device, parsed.data))
            return
          }
          case '/v1/org/projects/schedules/get': {
            if (!this.phaseC?.getProjectSchedule) {
              sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Project schedules service is unavailable' })
              return
            }
            const parsed = z.object({
              projectCode: z.string().trim().min(1).max(128),
              scheduleRuleId: z.uuid(),
            }).strict().safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid projectCode and scheduleRuleId are required' })
              return
            }
            sendJson(res, 200, this.phaseC.getProjectSchedule(device, parsed.data))
            return
          }
          case '/v1/org/projects/schedules/occurrences/list': {
            if (!this.phaseC?.listProjectScheduleOccurrences) {
              sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Project schedules service is unavailable' })
              return
            }
            const parsed = z.object({
              projectCode: z.string().trim().min(1).max(128),
              scheduleRuleId: z.uuid().optional(),
              deliveryStatus: cloudScheduleDeliveryStatusSchema.optional(),
            }).strict().safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid projectCode is required' })
              return
            }
            sendJson(res, 200, { occurrences: this.phaseC.listProjectScheduleOccurrences(device, parsed.data) })
            return
          }
          case '/v1/org/projects/schedules/identity/get': {
            if (!this.phaseC?.getProjectScheduleIdentity) {
              sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Project schedule identity service is unavailable' })
              return
            }
            const parsed = projectCodeOnlyBodySchema.safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid projectCode is required' })
              return
            }
            sendJson(res, 200, this.phaseC.getProjectScheduleIdentity(device, parsed.data.projectCode))
            return
          }
          case '/v1/org/projects/schedules/action-challenge': {
            if (!this.phaseC?.issueProjectScheduleActionChallenge) {
              sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Project schedules service is unavailable' })
              return
            }
            const parsed = z.object({
              projectCode: z.string().trim().min(1).max(128),
              action: projectScheduleActionKindSchema,
              payload: z.record(z.string(), z.unknown()),
            }).strict().safeParse(parsedJson)
            if (!parsed.success) {
              sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid projectCode, action, and payload are required' })
              return
            }
            sendJson(res, 200, await this.phaseC.issueProjectScheduleActionChallenge(device, parsed.data))
            return
          }
        }
      }

      // Every other endpoint requires an SSH-verified admin session (legacy tokens fail closed on privileged mutations).
      const actor = this.authenticateRequest(req)
      if (!this.consumeQuota(this.mutationTimestamps, this.config.mutationRateLimitWindowMs, this.config.maxMutationsPerWindow)) {
        sendJson(res, 429, { code: 'RATE_LIMITED', message: 'Administration rate limit exceeded' })
        return
      }

      switch (pathname) {
        case '/v1/org/employees/policy': {
          const parsed = z.object({ enabled: z.boolean() }).strict().safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Expected an enabled flag' })
            return
          }
          sendJson(res, 200, await this.store.setSharedPublishing(actor, parsed.data.enabled))
          return
        }
        case '/v1/org/employees/unpublish': {
          const parsed = z.object({ employeeId: z.uuid(), revisionId: z.string().min(1).max(128) }).strict().safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Expected an employee and its online revision' })
            return
          }
          sendJson(res, 200, await this.store.unpublishSharedEmployee(actor, parsed.data.employeeId, parsed.data.revisionId))
          return
        }
        case '/v1/org/invites/create': {
          const parsed = inviteCreateBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid invitation creation fields' })
            return
          }
          sendJson(res, 200, await this.store.createInvitation(actor, parsed.data))
          return
        }
        case '/v1/org/invites/confirm': {
          const parsed = inviteConfirmBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'enrollmentId and verificationCode are required' })
            return
          }
          const enrollment = await this.store.confirmMemberEnrollment(actor, parsed.data)
          sendJson(res, 200, { enrollment })
          return
        }
        case '/v1/org/members/remove': {
          const parsed = memberRemoveBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'memberId is required' })
            return
          }
          const includeProjectDetails = parsed.data.includeProjectDetails === true
          const removed = await this.store.removeMemberAsAdmin(actor, parsed.data.memberId, parsed.data.reason)
          sendJson(res, 200, {
            ...removed,
            member: includeProjectDetails
              ? removed.member
              : projectOrgMemberForWire(
                removed.member,
                false,
                this.store.getLegacyRemovedMemberProjects(removed.member.memberId),
              ),
          })
          return
        }
        case '/v1/org/devices/revoke': {
          const parsed = deviceRevokeBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid deviceId is required' })
            return
          }
          const revoked = await this.store.revokeDeviceAsAdmin(actor, parsed.data.deviceId, parsed.data.reason)
          sendJson(res, 200, { device: revoked })
          return
        }
        case '/v1/org/requests/decide': {
          const parsed = requestDecideBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid publication decision fields' })
            return
          }
          const includeDetails = parsed.data.includeCapabilityDetails === true
          const includeConnectorDetails = parsed.data.includeConnectorDetails === true
          const includeProjectDetails = parsed.data.includeProjectDetails === true
          const targetRev = this.store.getRevision(parsed.data.expectedCandidateRevisionId)
          const existingReq = this.store.getPublicationRequestById(parsed.data.requestId)
          const existingReqRev = existingReq !== undefined
            ? this.store.getRevision(existingReq.candidateRevisionId)
            : undefined
          if (
            !includeProjectDetails
            && (isUnrepresentableForLegacyV5Manifest(targetRev?.manifest)
              || isUnrepresentableForLegacyV5Manifest(existingReqRev?.manifest)
              || existingReq?.diffSummary.projectCapabilityDiffs !== undefined)
          ) {
            sendJson(res, 422, {
              code: 'UNSUPPORTED_MANIFEST_VERSION',
              message: `Publication request '${parsed.data.requestId}' carries manifest v6 project grants and cannot be decided by a legacy client`,
            })
            return
          }
          const decided = await this.store.decidePublicationRequest(actor, parsed.data)
          sendJson(res, 200, {
            ...decided,
            request: projectPublicationRequestForWire(decided.request, includeDetails, includeConnectorDetails, includeProjectDetails),
            ...(decided.revision !== undefined ? { revision: projectRevisionForWire(decided.revision, includeDetails) } : {}),
          })
          return
        }
        case '/v1/org/requests/activate': {
          const parsed = requestActivateBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'requestId is required' })
            return
          }
          const includeDetails = parsed.data.includeCapabilityDetails === true
          const includeConnectorDetails = parsed.data.includeConnectorDetails === true
          const includeProjectDetails = parsed.data.includeProjectDetails === true
          if (!includeProjectDetails) {
            const inspected = await this.store.inspect(actor)
            const pendingReq = this.store.getPublicationRequestById(parsed.data.requestId)
            const candidateRev = pendingReq !== undefined
              ? this.store.getRevision(pendingReq.candidateRevisionId)
              : inspected.revisions.find(r => r.revisionId === parsed.data.requestId)
            if (isUnrepresentableForLegacyV5Manifest(candidateRev?.manifest)) {
              sendJson(res, 422, {
                code: 'UNSUPPORTED_MANIFEST_VERSION',
                message: `Publication request '${parsed.data.requestId}' targets a manifest v6 revision that cannot be activated by a legacy client`,
              })
              return
            }
          }
          const activated = await this.store.activateApprovedRequest(actor, parsed.data.requestId, {
            enableIngress: parsed.data.enableIngress,
          })
          sendJson(res, 200, {
            ...activated,
            request: projectPublicationRequestForWire(activated.request, includeDetails, includeConnectorDetails, includeProjectDetails),
            ...(activated.revision !== undefined ? { revision: projectRevisionForWire(activated.revision, includeDetails) } : {}),
          })
          return
        }
        case '/v1/org/notifications/test-dm': {
          if (!emptyBodySchema.safeParse(parsedJson).success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Test DM accepts an empty object' })
            return
          }
          sendJson(res, 200, await this.store.sendTestAdminDm(actor))
          return
        }
        case '/v1/admin/tokens/rotate': {
          const parsed = rotateTokenBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid token rotation fields' })
            return
          }
          const rotated = await this.store.rotateAdminToken(actor, parsed.data.label)
          sendJson(res, 200, rotated)
          return
        }
        case '/v1/admin/validate': {
          const parsed = validateBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Validation request requires a manifest object' })
            return
          }
          const manifest = parseManifestOrRespond(parsed.data.manifest, res)
          if (!manifest) return
          const validation = await this.store.validateManifest(actor, manifest)
          sendJson(res, 200, { validation })
          return
        }
        case '/v1/admin/deployments/stage': {
          const parsed = stageBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Stage request requires uploadRequestId, manifest, and files' })
            return
          }
          const manifest = parseManifestOrRespond(parsed.data.manifest, res)
          if (!manifest) return
          const decodedFiles = parsed.data.files.map(file => ({
            relativePath: file.relativePath,
            content: Buffer.from(file.contentBase64, 'base64'),
            ...(file.disclosure !== undefined ? { disclosure: file.disclosure } : {}),
          }))
          const staged = await this.store.stageRevision(actor, {
            uploadRequestId: parsed.data.uploadRequestId,
            manifest,
            files: decodedFiles,
          })
          sendJson(res, 200, staged)
          return
        }
        case '/v1/admin/deployments/activate': {
          const parsed = activateBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Activate request requires activationRequestId, revisionId, and expectedActiveRevisionId' })
            return
          }
          if (parsed.data.includeProjectDetails !== true) {
            const targetRev = this.store.getRevision(parsed.data.revisionId)
            if (isUnrepresentableForLegacyV5Manifest(targetRev?.manifest)) {
              sendJson(res, 422, {
                code: 'UNSUPPORTED_MANIFEST_VERSION',
                message: `Revision '${parsed.data.revisionId}' carries manifest v6 project grants and cannot be activated by a legacy client`,
              })
              return
            }
          }
          const activated = await this.store.activateRevision(actor, parsed.data)
          sendJson(res, 200, activated)
          return
        }
        case '/v1/admin/deployments/rollback': {
          const parsed = rollbackBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Rollback request requires rollbackRequestId, targetRevisionId, and expectedActiveRevisionId' })
            return
          }
          if (parsed.data.includeProjectDetails !== true) {
            const targetRev = this.store.getRevision(parsed.data.targetRevisionId)
            if (isUnrepresentableForLegacyV5Manifest(targetRev?.manifest)) {
              sendJson(res, 422, {
                code: 'UNSUPPORTED_MANIFEST_VERSION',
                message: `Revision '${parsed.data.targetRevisionId}' carries manifest v6 project grants and cannot be rolled back to by a legacy client`,
              })
              return
            }
          }
          const rolled = await this.store.rollbackRevision(actor, parsed.data)
          sendJson(res, 200, rolled)
          return
        }
        case '/v1/admin/deployments/inspect': {
          const parsed = inspectBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid inspect fields' })
            return
          }
          const snapshot = await this.store.inspect(actor)
          const includeDetails = parsed.data.includeCapabilityDetails === true
          const includeProjectDetails = parsed.data.includeProjectDetails === true
          const visibleRevisions = includeProjectDetails
            ? snapshot.revisions
            : snapshot.revisions.filter(rev => !isUnrepresentableForLegacyV5Manifest(rev.manifest))
          sendJson(res, 200, {
            ...snapshot,
            revisions: visibleRevisions.map(rev => projectRevisionForWire(rev, includeDetails)),
          })
          return
        }
        case '/v1/admin/capabilities/status': {
          const parsed = capabilityStatusBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid capability status request fields' })
            return
          }
          sendJson(res, 200, await this.store.getCapabilityStatus({
            includeWorkflowDetails: parsed.data.includeWorkflowDetails === true,
            includeProjectDetails: parsed.data.includeProjectDetails === true,
          }))
          return
        }
        case '/v1/admin/deployments/capabilities/disable': {
          const parsed = capabilityDisableBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, {
              code: 'INVALID_REQUEST',
              message: 'Disable capability requires employeeId, capability, audience, expectedAuthorizationSeq, and operationId',
            })
            return
          }
          const disabled = await this.store.disableEmployeeCapability(actor, parsed.data)
          sendJson(res, 200, disabled)
          return
        }
        case '/v1/admin/deployments/project-capabilities/disable': {
          const parsed = projectCapabilityDisableBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, {
              code: 'INVALID_REQUEST',
              message: 'Disable project capability requires employeeId, projectCode, capability, audience, expectedAuthorizationSeq, and operationId',
            })
            return
          }
          const disabled = await this.store.disableProjectCapability(actor, parsed.data)
          sendJson(res, 200, disabled)
          return
        }
        case '/v1/admin/projects/managers/set': {
          const parsed = projectManagerSetBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, {
              code: 'INVALID_REQUEST',
              message: 'Set project manager requires projectCode, memberId, and status',
            })
            return
          }
          const manager = await this.store.setProjectManager(actor, parsed.data)
          sendJson(res, 200, { manager })
          return
        }
        case '/v1/admin/feishu/group-binding/begin': {
          const parsed = groupBindingBeginBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid group binding challenge request' })
            return
          }
          const started = await this.store.beginGroupBinding(actor, parsed.data)
          sendJson(res, 200, started)
          return
        }
        case '/v1/admin/feishu/group-binding/status': {
          const parsed = groupBindingIdBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid challengeId is required' })
            return
          }
          const challenge = await this.store.getGroupBindingStatus(actor, parsed.data.challengeId)
          sendJson(res, 200, { challenge })
          return
        }
        case '/v1/admin/feishu/group-binding/confirm': {
          const parsed = groupBindingConfirmBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid group binding confirmation request' })
            return
          }
          const confirmed = await this.store.confirmGroupBinding(actor, parsed.data)
          sendJson(res, 200, confirmed)
          return
        }
        case '/v1/admin/feishu/group-binding/cancel': {
          const parsed = groupBindingIdBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid challengeId is required' })
            return
          }
          const challenge = await this.store.cancelGroupBinding(actor, parsed.data.challengeId)
          sendJson(res, 200, { challenge })
          return
        }
        case '/v1/admin/feishu/release': {
          const parsed = feishuReleaseBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, {
              code: 'INVALID_REQUEST',
              message: 'Release request requires releaseRequestId, appId, and expectedActiveRevisionId',
            })
            return
          }
          const released = await this.store.releaseFeishuApp(actor, parsed.data)
          sendJson(res, 200, released)
          return
        }
        case '/v1/admin/feishu/participants/begin': {
          const parsed = participantVerifyBeginBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid participant verification request' })
            return
          }
          const started = await this.store.beginParticipantVerification(actor, parsed.data)
          sendJson(res, 200, started)
          return
        }
        case '/v1/admin/feishu/participants/status': {
          const parsed = participantVerifyIdBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid challengeId is required' })
            return
          }
          const challenge = await this.store.getParticipantVerificationStatus(actor, parsed.data.challengeId)
          sendJson(res, 200, { challenge })
          return
        }
        case '/v1/admin/feishu/participants/cancel': {
          const parsed = participantVerifyIdBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid challengeId is required' })
            return
          }
          const challenge = await this.store.cancelParticipantVerification(actor, parsed.data.challengeId)
          sendJson(res, 200, { challenge })
          return
        }
        case '/v1/admin/feishu/participants/confirm': {
          const parsed = participantVerifyIdBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid challengeId is required' })
            return
          }
          const confirmed = await this.store.confirmParticipantGrant(actor, parsed.data)
          sendJson(res, 200, confirmed)
          return
        }
        case '/v1/admin/feishu/participants/revoke': {
          const parsed = participantRevokeBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid grantId is required' })
            return
          }
          const revoked = await this.store.revokeParticipantGrant(actor, parsed.data)
          sendJson(res, 200, revoked)
          return
        }
        case '/v1/admin/phase-c/capabilities': {
          if (!emptyBodySchema.safeParse(parsedJson).success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Phase C capabilities endpoint accepts an empty object' })
            return
          }
          if (!this.phaseC?.getPhaseCReadiness) {
            sendJson(res, 503, { code: 'PHASE_C_UNAVAILABLE', message: 'Phase C readiness is unavailable' })
            return
          }
          sendJson(res, 200, await this.phaseC.getPhaseCReadiness())
          return
        }
        case '/v1/admin/schedules/create': {
          if (!this.phaseC?.createSchedule) {
            sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Cloud scheduler service is unavailable' })
            return
          }
          const parsed = createCloudScheduleInputSchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: parsed.error.issues[0]?.message ?? 'Invalid schedule create request' })
            return
          }
          const schedule = await this.phaseC.createSchedule(actor, parsed.data)
          sendJson(res, 200, { schedule })
          return
        }
        case '/v1/admin/schedules/update': {
          if (!this.phaseC?.updateSchedule) {
            sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Cloud scheduler service is unavailable' })
            return
          }
          const parsed = updateCloudScheduleInputSchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: parsed.error.issues[0]?.message ?? 'Invalid schedule update request' })
            return
          }
          const schedule = await this.phaseC.updateSchedule(actor, parsed.data)
          sendJson(res, 200, { schedule })
          return
        }
        case '/v1/admin/schedules/stop': {
          if (!this.phaseC?.stopSchedule) {
            sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Cloud scheduler service is unavailable' })
            return
          }
          const parsed = adminScheduleStopBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid scheduleRuleId is required' })
            return
          }
          const schedule = await this.phaseC.stopSchedule(actor, parsed.data)
          sendJson(res, 200, { schedule })
          return
        }
        case '/v1/admin/schedules/trigger': {
          if (!this.phaseC?.triggerSchedule) {
            sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Cloud scheduler service is unavailable' })
            return
          }
          const parsed = adminScheduleTriggerBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid scheduleRuleId is required' })
            return
          }
          const occurrence = await this.phaseC.triggerSchedule(actor, parsed.data)
          sendJson(res, 200, { occurrence })
          return
        }
        case '/v1/admin/schedules/reconcile': {
          if (!this.phaseC?.reconcileScheduleOccurrence) {
            sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Cloud scheduler service is unavailable' })
            return
          }
          const parsed = reconcileCloudScheduleOccurrenceInputSchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: parsed.error.issues[0]?.message ?? 'Invalid reconciliation request' })
            return
          }
          const result = await this.phaseC.reconcileScheduleOccurrence(actor, parsed.data)
          sendJson(res, 200, result)
          return
        }
        case '/v1/admin/schedules/ceilings/get': {
          if (!this.phaseC?.getTenantScheduleCeilings) {
            sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Cloud scheduler service is unavailable' })
            return
          }
          if (!emptyBodySchema.safeParse(parsedJson).success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Ceilings read endpoint accepts an empty object' })
            return
          }
          sendJson(res, 200, { ceilings: this.phaseC.getTenantScheduleCeilings(actor) })
          return
        }
        case '/v1/admin/schedules/ceilings/set': {
          if (!this.phaseC?.setTenantScheduleCeilings) {
            sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Cloud scheduler service is unavailable' })
            return
          }
          const parsed = updateTenantScheduleCeilingsInputSchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: parsed.error.issues[0]?.message ?? 'Invalid schedule ceilings payload' })
            return
          }
          const ceilings = await this.phaseC.setTenantScheduleCeilings(actor, parsed.data)
          sendJson(res, 200, { ceilings })
          return
        }
        case '/v1/admin/schedules/identities/list': {
          if (!this.phaseC?.listProjectIdentities) {
            sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Project identity service is unavailable' })
            return
          }
          if (!emptyBodySchema.safeParse(parsedJson).success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Identities list endpoint accepts an empty object' })
            return
          }
          sendJson(res, 200, { identities: this.phaseC.listProjectIdentities(actor) })
          return
        }
        case '/v1/admin/schedules/identities/provision': {
          if (!this.phaseC?.provisionProjectIdentity) {
            sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Project identity service is unavailable' })
            return
          }
          const parsed = provisionProjectIdentityInputSchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: parsed.error.issues[0]?.message ?? 'Invalid identity provision payload' })
            return
          }
          const identity = await this.phaseC.provisionProjectIdentity(actor, parsed.data)
          sendJson(res, 200, { identity })
          return
        }
        case '/v1/admin/schedules/identities/rotate': {
          if (!this.phaseC?.rotateProjectIdentity) {
            sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Project identity service is unavailable' })
            return
          }
          const parsed = rotateProjectIdentityInputSchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid identityId is required' })
            return
          }
          const identity = await this.phaseC.rotateProjectIdentity(actor, parsed.data)
          sendJson(res, 200, { identity })
          return
        }
        case '/v1/admin/schedules/identities/renew': {
          if (!this.phaseC?.renewProjectIdentity) {
            sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Project identity service is unavailable' })
            return
          }
          const parsed = renewProjectIdentityInputSchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: parsed.error.issues[0]?.message ?? 'Invalid identity renewal payload' })
            return
          }
          const identity = await this.phaseC.renewProjectIdentity(actor, parsed.data)
          sendJson(res, 200, { identity })
          return
        }
        case '/v1/admin/schedules/identities/disable': {
          if (!this.phaseC?.disableProjectIdentity) {
            sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Project identity service is unavailable' })
            return
          }
          const parsed = projectIdentityLifecycleMutationSchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid identityId is required' })
            return
          }
          const identity = await this.phaseC.disableProjectIdentity(actor, parsed.data)
          sendJson(res, 200, { identity })
          return
        }
        case '/v1/admin/schedules/identities/enable': {
          if (!this.phaseC?.enableProjectIdentity) {
            sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Project identity service is unavailable' })
            return
          }
          const parsed = projectIdentityLifecycleMutationSchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid identityId is required' })
            return
          }
          const identity = await this.phaseC.enableProjectIdentity(actor, parsed.data)
          sendJson(res, 200, { identity })
          return
        }
        case '/v1/admin/schedules/identities/revoke': {
          if (!this.phaseC?.revokeProjectIdentity) {
            sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Project identity service is unavailable' })
            return
          }
          const parsed = projectIdentityLifecycleMutationSchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid identityId is required' })
            return
          }
          const identity = await this.phaseC.revokeProjectIdentity(actor, parsed.data)
          sendJson(res, 200, { identity })
          return
        }
        case '/v1/admin/schedules/emergency-disable': {
          if (!this.phaseC?.emergencyDisableSchedule) {
            sendJson(res, 503, { code: 'SCHEDULER_UNAVAILABLE', message: 'Cloud scheduler service is unavailable' })
            return
          }
          const parsed = adminScheduleStopBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid scheduleRuleId is required' })
            return
          }
          const schedule = await this.phaseC.emergencyDisableSchedule(actor, parsed.data)
          sendJson(res, 200, { schedule })
          return
        }
        case '/v1/admin/dingtalk/route/configure': {
          if (!this.phaseC?.configureDingTalkRoute) {
            sendJson(res, 503, { code: 'DINGTALK_UNAVAILABLE', message: 'DingTalk channel service is unavailable' })
            return
          }
          const parsed = configureCloudDingTalkRouteInputSchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: parsed.error.issues[0]?.message ?? 'Invalid DingTalk route configuration' })
            return
          }
          const routeConfig = await this.phaseC.configureDingTalkRoute(actor, parsed.data)
          sendJson(res, 200, { routeConfig })
          return
        }
        case '/v1/admin/dingtalk/participants/begin': {
          if (!this.phaseC?.beginDingTalkParticipant) {
            sendJson(res, 503, { code: 'DINGTALK_UNAVAILABLE', message: 'DingTalk channel service is unavailable' })
            return
          }
          const parsed = adminDingTalkParticipantBeginBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid DingTalk participant verification request' })
            return
          }
          sendJson(res, 200, await this.phaseC.beginDingTalkParticipant(actor, parsed.data))
          return
        }
        case '/v1/admin/dingtalk/participants/status': {
          if (!this.phaseC?.getDingTalkParticipantStatus) {
            sendJson(res, 503, { code: 'DINGTALK_UNAVAILABLE', message: 'DingTalk channel service is unavailable' })
            return
          }
          const parsed = adminDingTalkChallengeIdBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid challengeId is required' })
            return
          }
          sendJson(res, 200, { challenge: await this.phaseC.getDingTalkParticipantStatus(actor, parsed.data.challengeId) })
          return
        }
        case '/v1/admin/dingtalk/participants/cancel': {
          if (!this.phaseC?.cancelDingTalkParticipant) {
            sendJson(res, 503, { code: 'DINGTALK_UNAVAILABLE', message: 'DingTalk channel service is unavailable' })
            return
          }
          const parsed = adminDingTalkChallengeIdBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid challengeId is required' })
            return
          }
          sendJson(res, 200, { challenge: await this.phaseC.cancelDingTalkParticipant(actor, parsed.data.challengeId) })
          return
        }
        case '/v1/admin/dingtalk/participants/confirm': {
          if (!this.phaseC?.confirmDingTalkParticipant) {
            sendJson(res, 503, { code: 'DINGTALK_UNAVAILABLE', message: 'DingTalk channel service is unavailable' })
            return
          }
          const parsed = adminDingTalkChallengeIdBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid challengeId is required' })
            return
          }
          sendJson(res, 200, await this.phaseC.confirmDingTalkParticipant(actor, parsed.data.challengeId))
          return
        }
        case '/v1/admin/dingtalk/participants/revoke': {
          if (!this.phaseC?.revokeDingTalkParticipant) {
            sendJson(res, 503, { code: 'DINGTALK_UNAVAILABLE', message: 'DingTalk channel service is unavailable' })
            return
          }
          const parsed = adminDingTalkGrantRevokeBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid grantId is required' })
            return
          }
          sendJson(res, 200, { grant: await this.phaseC.revokeDingTalkParticipant(actor, parsed.data) })
          return
        }
        case '/v1/admin/dingtalk/group-binding/begin': {
          if (!this.phaseC?.beginDingTalkGroupBinding) {
            sendJson(res, 503, { code: 'DINGTALK_UNAVAILABLE', message: 'DingTalk channel service is unavailable' })
            return
          }
          const parsed = adminDingTalkGroupBeginBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid DingTalk group binding request' })
            return
          }
          sendJson(res, 200, await this.phaseC.beginDingTalkGroupBinding(actor, parsed.data))
          return
        }
        case '/v1/admin/dingtalk/group-binding/status': {
          if (!this.phaseC?.getDingTalkGroupBindingStatus) {
            sendJson(res, 503, { code: 'DINGTALK_UNAVAILABLE', message: 'DingTalk channel service is unavailable' })
            return
          }
          const parsed = adminDingTalkChallengeIdBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid challengeId is required' })
            return
          }
          sendJson(res, 200, { challenge: await this.phaseC.getDingTalkGroupBindingStatus(actor, parsed.data.challengeId) })
          return
        }
        case '/v1/admin/dingtalk/group-binding/cancel': {
          if (!this.phaseC?.cancelDingTalkGroupBinding) {
            sendJson(res, 503, { code: 'DINGTALK_UNAVAILABLE', message: 'DingTalk channel service is unavailable' })
            return
          }
          const parsed = adminDingTalkChallengeIdBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid challengeId is required' })
            return
          }
          sendJson(res, 200, { challenge: await this.phaseC.cancelDingTalkGroupBinding(actor, parsed.data.challengeId) })
          return
        }
        case '/v1/admin/dingtalk/group-binding/confirm': {
          if (!this.phaseC?.confirmDingTalkGroupBinding) {
            sendJson(res, 503, { code: 'DINGTALK_UNAVAILABLE', message: 'DingTalk channel service is unavailable' })
            return
          }
          const parsed = adminDingTalkChallengeIdBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid challengeId is required' })
            return
          }
          sendJson(res, 200, await this.phaseC.confirmDingTalkGroupBinding(actor, parsed.data.challengeId))
          return
        }
        case '/v1/admin/dingtalk/group-binding/revoke': {
          if (!this.phaseC?.revokeDingTalkGroupRoute) {
            sendJson(res, 503, { code: 'DINGTALK_UNAVAILABLE', message: 'DingTalk channel service is unavailable' })
            return
          }
          const parsed = adminDingTalkGroupRevokeBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid routeId is required' })
            return
          }
          sendJson(res, 200, { route: await this.phaseC.revokeDingTalkGroupRoute(actor, parsed.data.routeId) })
          return
        }
        case '/v1/admin/phase-d/capabilities': {
          if (!emptyBodySchema.safeParse(parsedJson).success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Phase D admin capabilities endpoint accepts an empty object' })
            return
          }
          if (!this.phaseD?.getPhaseDReadiness) {
            sendJson(res, 503, { code: 'PHASE_D_UNAVAILABLE', message: 'Phase D connector service is unavailable' })
            return
          }
          const readiness = await this.phaseD.getPhaseDReadiness({
            callerMemberId: actor.memberId,
            authorizedProjects: actor.authorizedProjects,
          })
          sendJson(res, 200, {
            ...readiness,
            audit: this.phaseD.listAudit ? this.phaseD.listAudit(actor) : [],
          })
          return
        }
        case '/v1/admin/connectors/resources/enroll': {
          if (!this.phaseD?.enrollResource) {
            sendJson(res, 503, { code: 'PHASE_D_UNAVAILABLE', message: 'Phase D connector service is unavailable' })
            return
          }
          const parsed = adminConnectorEnrollBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: `Invalid connector resource enrollment payload: ${parsed.error.issues[0]?.message ?? 'validation failed'}` })
            return
          }
          sendJson(res, 200, { resource: await this.phaseD.enrollResource(actor, parsed.data) })
          return
        }
        case '/v1/admin/connectors/resources/revoke': {
          if (!this.phaseD?.revokeResource) {
            sendJson(res, 503, { code: 'PHASE_D_UNAVAILABLE', message: 'Phase D connector service is unavailable' })
            return
          }
          const parsed = adminConnectorRevokeBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid resourceId is required to revoke a connector resource' })
            return
          }
          sendJson(res, 200, { resource: await this.phaseD.revokeResource(actor, parsed.data) })
          return
        }
        case '/v1/admin/connectors/capabilities/disable': {
          if (!this.phaseD?.disableConnectorCapability) {
            sendJson(res, 503, { code: 'PHASE_D_UNAVAILABLE', message: 'Phase D connector service is unavailable' })
            return
          }
          const parsed = adminConnectorDisableBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid connector capability disable payload' })
            return
          }
          sendJson(res, 200, await this.phaseD.disableConnectorCapability(actor, parsed.data))
          return
        }
        case '/v1/admin/connectors/credentials/bind': {
          if (!this.phaseD?.bindCredential) {
            sendJson(res, 503, { code: 'PHASE_D_UNAVAILABLE', message: 'Phase D connector service is unavailable' })
            return
          }
          const parsed = adminConnectorBindCredentialBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: `Invalid connector credential binding payload: ${parsed.error.issues[0]?.message ?? 'validation failed'}` })
            return
          }
          sendJson(res, 200, { credential: await this.phaseD.bindCredential(actor, parsed.data) })
          return
        }
        case '/v1/admin/connectors/credentials/revoke': {
          if (!this.phaseD?.revokeCredential) {
            sendJson(res, 503, { code: 'PHASE_D_UNAVAILABLE', message: 'Phase D connector service is unavailable' })
            return
          }
          const parsed = adminConnectorRevokeCredentialBodySchema.safeParse(parsedJson)
          if (!parsed.success) {
            sendJson(res, 400, { code: 'INVALID_REQUEST', message: 'Valid resourceId is required to revoke a connector credential' })
            return
          }
          sendJson(res, 200, await this.phaseD.revokeCredential(actor, parsed.data))
          return
        }
        default:
          sendJson(res, 404, { code: 'NOT_FOUND', message: 'Unknown administration operation' })
      }
    } catch (error) {
      if (error instanceof CloudProjectWorkspaceError) {
        sendJson(res, error.statusCode, {
          code: error.code,
          message: error.message,
          ...(error.details !== undefined ? { details: error.details } : {}),
        })
        return
      }
      if (error instanceof ProjectKbWorkerError) {
        const statusCode = error.code === 'KB_UNCONFIGURED'
          ? 503
          : (error.code === 'KB_UNVERIFIED_WIKI_DENIED'
            || error.code === 'KB_SOURCE_REMOVED_DENIED'
            || error.code === 'KB_SOURCE_UNAUTHORIZED'
            || error.code === 'KB_CONFINEMENT_VIOLATION')
            ? 403
            : 422
        sendJson(res, statusCode, { code: error.code, message: error.message })
        return
      }
      if (error instanceof SharedChatError) {
        sendJson(res, error.status, { code: error.code, message: error.message })
        return
      }
      if (error instanceof CloudProjectPublicationError) {
        sendJson(res, error.statusCode, {
          code: error.code,
          message: error.message,
          ...(error.record !== undefined ? { record: error.record } : {}),
        })
        return
      }
      if (error instanceof CloudScheduleError) {
        sendJson(res, error.statusCode, { code: error.code, message: error.message })
        return
      }
      if (error instanceof CloudDingTalkError) {
        sendJson(res, error.statusCode, { code: error.code, message: error.message })
        return
      }
      if (error instanceof CloudConnectorError) {
        sendJson(res, error.statusCode, { code: error.code, message: error.message })
        return
      }
      if (error instanceof CloudArtifactError) {
        const status = error.code === 'ARTIFACT_NOT_FOUND' || error.code === 'TASK_NOT_FOUND'
          ? 404
          : error.code === 'ARTIFACT_DIGEST_MISMATCH'
            ? 409
            : 400
        sendJson(res, status, { code: error.code, message: error.message })
        return
      }
      if (error instanceof TaskAdmissionError) {
        const status = error.code === 'revoked' || error.code === 'wrong-person' || error.code === 'wrong-thread' || error.code === 'grant-mismatch'
          ? 403
          : error.code === 'duplicate' || error.code === 'stale'
            ? 409
            : 400
        sendJson(res, status, { code: `TASK_ADMISSION_${error.code.toUpperCase().replaceAll('-', '_')}`, message: error.message })
        return
      }
      if (error instanceof CloudDeploymentError) {
        sendJson(res, error.statusCode, {
          code: error.code,
          message: error.message,
          ...(error.details?.validation !== undefined ? { validation: error.details.validation } : {}),
          ...(error.details?.currentActiveRevisionId !== undefined
            ? { currentActiveRevisionId: error.details.currentActiveRevisionId }
            : {}),
          ...(error.details?.currentGeneration !== undefined
            ? { currentGeneration: error.details.currentGeneration }
            : {}),
          ...(error.details?.currentAuthorizationSeq !== undefined
            ? { currentAuthorizationSeq: error.details.currentAuthorizationSeq }
            : {}),
        })
        return
      }
      sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Administration operation failed' })
    }
  }

  private authenticateDeviceRequest(req: IncomingMessage): AuthenticatedOrgDevice {
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : ''
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim())
    if (!match?.[1]) {
      throw new CloudDeploymentError('INVALID_DEVICE_CREDENTIAL', 401, 'Bearer organization device credential is required')
    }
    return this.store.authenticateDeviceToken(match[1])
  }

  private authenticateRequest(req: IncomingMessage): AuthenticatedAdmin {
    const adminSessionHeader = typeof req.headers['x-octopus-admin-session'] === 'string'
      ? req.headers['x-octopus-admin-session'].trim()
      : ''
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : ''
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim())
    if (adminSessionHeader !== '') {
      const boundDevice = match?.[1]?.startsWith('dsh-dev.')
        ? this.store.authenticateDeviceToken(match[1])
        : undefined
      return this.store.authenticateAdminSessionToken(adminSessionHeader, boundDevice)
    }
    if (!match?.[1]) {
      throw new CloudDeploymentError('INVALID_ADMIN_CREDENTIAL', 401, 'Bearer tenant admin credential is required')
    }
    return this.store.authenticateAnyAdminCredential(match[1])
  }

  private consumeQuota(timestamps: number[], windowMs: number, limit: number): boolean {
    const now = this.now()
    const cutoff = now - windowMs
    while ((timestamps[0] ?? Infinity) <= cutoff) {
      timestamps.shift()
    }
    if (timestamps.length >= limit) return false
    timestamps.push(now)
    return true
  }
}

function projectRevisionForWire(
  revision: DeploymentRevisionRecord,
  includeCapabilityDetails: boolean,
): DeploymentRevisionRecord {
  if (includeCapabilityDetails) return revision
  const { approvedAtSeq: _approvedAtSeq, revokedAt: _revokedAt, ...legacy } = revision
  return legacy
}

function projectOrgMemberForWire(
  member: OrgMemberRecord,
  includeProjectDetails: boolean,
  fallbackProjects?: readonly string[],
): OrgMemberRecord | Omit<OrgMemberRecord, 'membershipUpdatedAtSeq'> {
  if (includeProjectDetails) return member
  const { membershipUpdatedAtSeq: _membershipUpdatedAtSeq, ...legacyBase } = member
  if (legacyBase.authorizedProjects.length > 0) return legacyBase
  if (fallbackProjects !== undefined && fallbackProjects.length > 0) {
    return {
      ...legacyBase,
      authorizedProjects: [...fallbackProjects],
    }
  }
  return legacyBase
}

function projectPublicationRequestForWire(
  record: PublicationRequestRecord,
  includeCapabilityDetails: boolean,
  includeConnectorDetails = false,
  includeProjectDetails = false,
): PublicationRequestRecord {
  if (includeCapabilityDetails && includeConnectorDetails && includeProjectDetails) return record
  const {
    capabilityDiffs,
    connectorCapabilityDiffs,
    projectCapabilityDiffs,
    ...baseDiff
  } = record.diffSummary
  const projectedDiff = {
    ...baseDiff,
    ...(includeCapabilityDetails && capabilityDiffs !== undefined ? { capabilityDiffs } : {}),
    ...(includeConnectorDetails && connectorCapabilityDiffs !== undefined ? { connectorCapabilityDiffs } : {}),
    ...(includeProjectDetails && projectCapabilityDiffs !== undefined ? { projectCapabilityDiffs } : {}),
  }
  const decision = record.decision === null
    ? null
    : (() => {
      const { approvedAtSeq, approvedAtMembershipSeq, ...legacyDecision } = record.decision
      return {
        ...legacyDecision,
        ...(includeCapabilityDetails && approvedAtSeq !== undefined ? { approvedAtSeq } : {}),
        ...(includeProjectDetails && approvedAtMembershipSeq !== undefined ? { approvedAtMembershipSeq } : {}),
      }
    })()
  return {
    ...record,
    diffSummary: projectedDiff,
    decision,
  }
}

function parseManifestOrRespond(raw: unknown, res: ServerResponse) {
  const forbidden = detectForbiddenManifestFields(raw)
  if (forbidden.length > 0) {
    sendJson(res, 422, {
      code: 'EMBEDDED_SECRET_REJECTED',
      message: `Manifest contains forbidden field(s): ${forbidden.map(f => f.field).join(', ')}`,
      forbiddenFields: forbidden.map(f => f.field),
    })
    return undefined
  }
  const parsed = cloudReleaseManifestSchema.safeParse(raw)
  if (!parsed.success) {
    sendJson(res, 422, {
      code: 'MANIFEST_SCHEMA_INVALID',
      message: `Manifest failed schema validation: ${parsed.error.issues[0]?.message ?? 'invalid manifest'}`,
      issues: parsed.error.issues.slice(0, 10).map(issue => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    })
    return undefined
  }
  return parsed.data
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  if (res.writableEnded) return
  const payload = JSON.stringify(body)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
  })
  res.end(payload)
}

function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let bytes = 0
    req.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      bytes += buf.byteLength
      if (bytes > maxBytes) {
        req.destroy()
        reject(new Error('Request body exceeds limit'))
        return
      }
      chunks.push(buf)
    })
    req.once('end', () => { resolve(Buffer.concat(chunks).toString('utf8')) })
    req.once('error', reject)
  })
}

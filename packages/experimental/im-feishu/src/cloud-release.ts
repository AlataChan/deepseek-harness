/**
 * Versioned desktop-to-Linux portable release manifest, capability inventory,
 * desktop preflight derivation, and independent Linux validation.
 *
 * Keeps credentials, conversation history, local absolute paths, and local-only
 * tools off the portable manifest while mapping supported employees and standing
 * teams explicitly to resident runtime dispatch targets.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/cloud-release
 */

import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { z } from 'zod'
import {
  QINGHE_CHECKLIST_WORKFLOW_ID,
  QINGHE_CHECKLIST_WORKFLOW_VERSION,
} from '@deepseek-ai/dsh-experimental-agent-flow'
import {
  isSupportedStandingTeamId,
  standingTeamSeats,
  SUPPORTED_STANDING_TEAM_IDS,
  validateSeatRoutesForTeam,
  type DispatchTarget,
  type SupportedStandingTeamId,
} from './dispatch-target.ts'
import { identifierFamilies, type VerifiedPerson } from './person-identity.ts'
import {
  FEISHU_BASE_GET_RECORD_TOOL,
  FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL,
  OPTIONAL_CONNECTOR_TOOLS,
  OPTIONAL_PROJECT_TOOLS,
  PRIVATE_PILOT_TOOLS,
  PROJECT_ASSET_PULL_TOOL,
  PROJECT_ASSET_PUSH_TOOL,
  PROJECT_KB_READ_TOOL,
  PROJECT_KB_RETRIEVE_TOOL,
  PROJECT_MATERIAL_TOOLS,
  PROJECT_PLAN_MUTATE_TOOL,
  PROJECT_PLAN_QUERY_TOOL,
  TEAM_LEAD_PILOT_TOOLS,
  TEAM_SEAT_PILOT_TOOLS,
} from './task-tool-gate.ts'
import {
  feishuBaseFieldBindingSchema,
  feishuBaseWritableFieldSchema,
} from './feishu-base-provider.ts'

/** Current wire protocol version for desktop-to-Linux cloud publishing. */
export const CLOUD_PUBLISH_PROTOCOL_VERSION = 1

/** Current release manifest format version for v1/v2 prompt-only releases. */
export const CLOUD_RELEASE_MANIFEST_VERSION = 2

/** Negotiated manifest successor version carrying explicit per-seat optional web grants. */
export const CLOUD_RELEASE_MANIFEST_V3 = 3

/** Negotiated manifest successor version adding versioned declarative workflow targets (`kind: 'flow'`). */
export const CLOUD_RELEASE_MANIFEST_V4 = 4

/** Negotiated manifest successor version adding explicit per-seat Phase D institution connector grants. */
export const CLOUD_RELEASE_MANIFEST_V5 = 5

/** Negotiated manifest successor version adding explicit per-seat P1 project workspace grants. */
export const CLOUD_RELEASE_MANIFEST_V6 = 6

/** Protocol versions supported by this build. */
export const SUPPORTED_CLOUD_PUBLISH_PROTOCOL_VERSIONS = [CLOUD_PUBLISH_PROTOCOL_VERSION] as const

/** Manifest versions supported by this build when workflow execution is qualified. */
export const SUPPORTED_CLOUD_RELEASE_MANIFEST_VERSIONS = [
  1,
  CLOUD_RELEASE_MANIFEST_VERSION,
  CLOUD_RELEASE_MANIFEST_V3,
  CLOUD_RELEASE_MANIFEST_V4,
] as const

/** Manifest versions supported when workflow execution and Phase D connectors are qualified. */
export const FULL_CLOUD_RELEASE_MANIFEST_VERSIONS = [
  1,
  CLOUD_RELEASE_MANIFEST_VERSION,
  CLOUD_RELEASE_MANIFEST_V3,
  CLOUD_RELEASE_MANIFEST_V4,
  CLOUD_RELEASE_MANIFEST_V5,
] as const

/** Manifest versions supported when workflow execution, Phase D connectors, and P1 project workspaces are qualified. */
export const V6_CLOUD_RELEASE_MANIFEST_VERSIONS = [
  1,
  CLOUD_RELEASE_MANIFEST_VERSION,
  CLOUD_RELEASE_MANIFEST_V3,
  CLOUD_RELEASE_MANIFEST_V4,
  CLOUD_RELEASE_MANIFEST_V5,
  CLOUD_RELEASE_MANIFEST_V6,
] as const

/** Baseline manifest versions supported when workflow execution is not qualified. */
export const BASELINE_CLOUD_RELEASE_MANIFEST_VERSIONS = [
  1,
  CLOUD_RELEASE_MANIFEST_VERSION,
  CLOUD_RELEASE_MANIFEST_V3,
] as const

/** Descriptor for one versioned declarative workflow supported by the Linux resident runtime. */
export const cloudWorkflowDescriptorSchema = z.object({
  workflowId: z.string().trim().min(1).max(128),
  workflowVersion: z.string().trim().min(1).max(64),
  title: z.string().trim().min(1).max(128),
  titleEn: z.string().trim().min(1).max(128),
}).strict()

/** Descriptor for one versioned declarative workflow supported by the Linux resident runtime. */
export type CloudWorkflowDescriptor = z.infer<typeof cloudWorkflowDescriptorSchema>

/** Versioned declarative workflows supported by Phase C resident execution. */
export const SUPPORTED_CLOUD_WORKFLOWS: readonly CloudWorkflowDescriptor[] = [
  {
    workflowId: QINGHE_CHECKLIST_WORKFLOW_ID,
    workflowVersion: QINGHE_CHECKLIST_WORKFLOW_VERSION,
    title: '申请材料清单核查流程',
    titleEn: 'Application checklist workflow',
  },
] as const

/**
 * Check whether a `(workflowId, workflowVersion)` pin matches a supported versioned workflow.
 *
 * @param workflowId - Declared workflow identifier.
 * @param workflowVersion - Declared semantic workflow version pin.
 * @param supported - Optional supported workflow catalog (defaults to `SUPPORTED_CLOUD_WORKFLOWS`).
 * @returns True when the exact workflow ID and version pair is supported.
 */
export function isSupportedCloudWorkflow(
  workflowId: string,
  workflowVersion: string,
  supported: readonly CloudWorkflowDescriptor[] = SUPPORTED_CLOUD_WORKFLOWS,
): boolean {
  return supported.some(item => item.workflowId === workflowId && item.workflowVersion === workflowVersion)
}

/** Versioned Phase C capability readiness snapshot returned by `/v1/org/phase-c/capabilities`. */
export const cloudPhaseCReadinessSchema = z.object({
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
    supportedTeams: z.array(z.enum(SUPPORTED_STANDING_TEAM_IDS)),
  }).strict(),
  workflows: z.object({
    mounted: z.boolean(),
    qualified: z.boolean(),
    supportedWorkflows: z.array(cloudWorkflowDescriptorSchema),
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

/** Versioned Phase C capability readiness snapshot. */
export type CloudPhaseCReadinessSnapshot = z.infer<typeof cloudPhaseCReadinessSchema>

/** Closed set of Phase A optional public web tool identifiers. */
export const OPTIONAL_WEB_CAPABILITIES = ['web_search', 'web_fetch'] as const

/** One Phase A optional public web capability tool name. */
export const optionalWebCapabilitySchema = z.enum(OPTIONAL_WEB_CAPABILITIES)

/** One Phase A optional public web capability tool name. */
export type OptionalWebCapability = z.infer<typeof optionalWebCapabilitySchema>

/** Closed audience scope for per-audience capability grants and live disablement. */
export const capabilityAudienceSchema = z.enum(['private', 'group'])

/** Audience dimension for per-audience capability grants and live disablement. */
export type CapabilityAudience = z.infer<typeof capabilityAudienceSchema>

/** One Phase D named connector tool identifier. */
export const optionalConnectorToolSchema = z.enum(OPTIONAL_CONNECTOR_TOOLS)

/** One Phase D named connector tool identifier. */
export type OptionalConnectorTool = z.infer<typeof optionalConnectorToolSchema>

/** Named connector operation identifiers used for independent grants, disablement, and audit. */
export const CONNECTOR_OPERATIONS = ['read_record', 'update_field'] as const

/** Closed connector operation kind. */
export const connectorOperationSchema = z.enum(CONNECTOR_OPERATIONS)

/** Closed connector operation kind. */
export type ConnectorOperation = z.infer<typeof connectorOperationSchema>

/** Supported authentication modes for independently verifying caller row/field permissions. */
export const connectorAuthModeSchema = z.enum(['delegated_user_token', 'caller_scoped_gateway'])

/** Authentication mode for a Feishu Base connector resource. */
export type ConnectorAuthMode = z.infer<typeof connectorAuthModeSchema>

/** Durable live connector capability disablement record for one `(employee, resource, operation, audience)` tuple. */
export const connectorCapabilityDisableStateSchema = z.object({
  employeeId: z.string().min(1).max(128),
  resourceId: z.string().min(1).max(128),
  operation: connectorOperationSchema,
  audience: z.enum(['private', 'group']),
  disabledAtSeq: z.number().int().positive(),
  operationId: z.string().min(1).max(128),
  disabledByMemberId: z.string().min(1).max(128),
  disabledAt: z.iso.datetime(),
  reason: z.string().max(512).nullable(),
}).strict()

/** Durable live connector capability disablement state. */
export type ConnectorCapabilityDisableState = z.infer<typeof connectorCapabilityDisableStateSchema>

/** Explicit per-audience public web grants; missing or omitted flags mean zero additional tools. */
export const cloudWebAudienceGrantsSchema = z.object({
  search: z.boolean().default(false),
  fetch: z.boolean().default(false),
}).strict()

/** Per-audience public web grant flags. */
export type CloudWebAudienceGrants = z.infer<typeof cloudWebAudienceGrantsSchema>

/** Explicit restoration flags for previously disabled capabilities on a freshly submitted revision. */
export const cloudSeatWebRestoreSchema = z.object({
  private: cloudWebAudienceGrantsSchema.optional(),
  group: cloudWebAudienceGrantsSchema.optional(),
}).strict()

/** Explicit per-seat optional web grants with independent private and group values (manifest v3 only). */
export const cloudSeatWebGrantsSchema = z.object({
  private: cloudWebAudienceGrantsSchema.default({ search: false, fetch: false }),
  group: cloudWebAudienceGrantsSchema.default({ search: false, fetch: false }),
  restore: cloudSeatWebRestoreSchema.optional(),
}).strict()

/** Explicit per-seat optional web grants carried on manifest v3. */
export type CloudSeatWebGrants = z.infer<typeof cloudSeatWebGrantsSchema>

/** Explicit per-resource independent read/write grant for one institution-approved connector (manifest v5 only). */
export const cloudSeatConnectorResourceGrantSchema = z.object({
  resourceId: z.string().trim().min(1).max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
  connectorKind: z.literal('feishu_base'),
  readRecord: z.boolean().default(false),
  updateField: z.boolean().default(false),
}).strict()

/** Per-resource independent read/write connector grant. */
export type CloudSeatConnectorResourceGrant = z.infer<typeof cloudSeatConnectorResourceGrantSchema>

/** Per-audience list of explicit connector resource grants; empty means zero connector tools. */
export const cloudSeatConnectorAudienceGrantsSchema = z.object({
  resources: z.array(cloudSeatConnectorResourceGrantSchema).max(16).default([]),
}).strict()

/** Per-audience connector resource grants. */
export type CloudSeatConnectorAudienceGrants = z.infer<typeof cloudSeatConnectorAudienceGrantsSchema>

/** Explicit restoration flags for previously disabled connector operations on a freshly submitted v5 revision. */
export const cloudSeatConnectorRestoreSchema = z.object({
  private: cloudSeatConnectorAudienceGrantsSchema.optional(),
  group: cloudSeatConnectorAudienceGrantsSchema.optional(),
}).strict()

/** Explicit per-seat Phase D connector grants with independent private/group and read/write flags (manifest v5 only). */
export const cloudSeatConnectorGrantsSchema = z.object({
  private: cloudSeatConnectorAudienceGrantsSchema.default({ resources: [] }),
  group: cloudSeatConnectorAudienceGrantsSchema.default({ resources: [] }),
  restore: cloudSeatConnectorRestoreSchema.optional(),
}).strict()

/** Explicit per-seat Phase D connector grants carried on manifest v5. */
export type CloudSeatConnectorGrants = z.infer<typeof cloudSeatConnectorGrantsSchema>

/** One P1 manifest v6 optional project workspace tool identifier. */
export const optionalProjectToolSchema = z.enum(OPTIONAL_PROJECT_TOOLS)

/** One P1 manifest v6 optional project workspace tool identifier. */
export type OptionalProjectTool = z.infer<typeof optionalProjectToolSchema>

/** Per-audience explicit project workspace tool flags; missing or false flags add zero tools. */
export const cloudProjectAudienceGrantsSchema = z.object({
  planQuery: z.boolean().default(false),
  planMutate: z.boolean().default(false),
  kbRetrieve: z.boolean().default(false),
  kbRead: z.boolean().default(false),
  assetPull: z.boolean().default(false),
  assetPush: z.boolean().default(false),
}).strict()

/** Per-audience project workspace grant flags. */
export type CloudProjectAudienceGrants = z.infer<typeof cloudProjectAudienceGrantsSchema>

/** Explicit restoration flags for previously disabled project capabilities on a freshly submitted v6 revision. */
export const cloudSeatProjectRestoreSchema = z.object({
  private: cloudProjectAudienceGrantsSchema.optional(),
  group: cloudProjectAudienceGrantsSchema.optional(),
}).strict()

/** Explicit per-seat P1 project workspace grants with independent private/group flags and frozen vault pins (manifest v6 only). */
export const cloudSeatProjectGrantsSchema = z.object({
  private: cloudProjectAudienceGrantsSchema.default({
    planQuery: false,
    planMutate: false,
    kbRetrieve: false,
    kbRead: false,
    assetPull: false,
    assetPush: false,
  }),
  group: cloudProjectAudienceGrantsSchema.default({
    planQuery: false,
    planMutate: false,
    kbRetrieve: false,
    kbRead: false,
    assetPull: false,
    assetPush: false,
  }),
  restore: cloudSeatProjectRestoreSchema.optional(),
  /** Immutable vault file digests (`relativePath -> sha256`) frozen at publication so newer uploads never leak into pinned runs. */
  pinnedAssetDigests: z.record(
    z.string().min(1).max(512),
    z.string().regex(/^[0-9a-f]{64}$/),
  ).optional(),
}).strict()

/** Explicit per-seat P1 project workspace grants carried on manifest v6. */
export type CloudSeatProjectGrants = z.infer<typeof cloudSeatProjectGrantsSchema>

/** Durable live project capability disablement record for one `(employee, projectCode, capability, audience)` tuple. */
export const projectCapabilityDisableStateSchema = z.object({
  employeeId: z.string().min(1).max(128),
  projectCode: z.string().min(1).max(128),
  capability: optionalProjectToolSchema,
  audience: capabilityAudienceSchema,
  disabledAtSeq: z.number().int().positive(),
  operationId: z.string().min(1).max(128),
  disabledByMemberId: z.string().min(1).max(128),
  disabledAt: z.iso.datetime(),
  reason: z.string().max(512).nullable(),
}).strict()

/** Durable live project capability disablement state. */
export type ProjectCapabilityDisableState = z.infer<typeof projectCapabilityDisableStateSchema>

/** Non-network Linux readiness snapshot for P1 project workspace capabilities. */
export const cloudProjectWorkspaceReadinessSchema = z.object({
  version: z.literal(1),
  tenantId: z.string().min(1),
  planServiceMounted: z.boolean(),
  vaultServiceMounted: z.boolean(),
  kbProviderReady: z.boolean(),
  confinedWorkerReady: z.boolean(),
  standingTeamsQualified: z.boolean(),
  supportedStandingTeams: z.array(z.enum(SUPPORTED_STANDING_TEAM_IDS)),
  tools: z.object({
    planQueryRegistered: z.boolean(),
    planMutateRegistered: z.boolean(),
    kbRetrieveRegistered: z.boolean(),
    kbReadRegistered: z.boolean(),
    assetPullRegistered: z.boolean(),
    assetPushRegistered: z.boolean(),
  }).strict(),
  disabledCapabilities: z.array(projectCapabilityDisableStateSchema).default([]),
}).strict()

/** Non-network Linux readiness snapshot for P1 project workspace capabilities. */
export type CloudProjectWorkspaceReadinessSnapshot = z.infer<typeof cloudProjectWorkspaceReadinessSchema>

/** Redacted resource readiness summary included in `/v1/org/phase-d/capabilities`. */
export const cloudPhaseDResourceSummarySchema = z.object({
  resourceId: z.string().min(1).max(128),
  connectorKind: z.literal('feishu_base'),
  label: z.string().min(1).max(128),
  projectCode: z.string().min(1).max(128),
  feishuAppId: z.string().min(1).max(128),
  feishuTenantKey: z.string().min(1).max(128),
  appToken: z.string().min(1).max(256),
  tableId: z.string().min(1).max(128),
  recordId: z.string().min(1).max(128),
  readProjectionFields: z.array(feishuBaseFieldBindingSchema).min(1).max(16),
  writableField: feishuBaseWritableFieldSchema,
  authMode: connectorAuthModeSchema,
  status: z.enum(['active', 'disabled', 'revoked']),
  readEnabled: z.boolean(),
  writeEnabled: z.boolean(),
  allowedApproverMemberIds: z.array(z.string().min(1)).min(1),
  callerCredentialConfigured: z.boolean(),
  callerCredentialExpired: z.boolean(),
  callerHasReadScope: z.boolean(),
  callerHasWriteScope: z.boolean(),
}).strict()

/** Versioned Phase D capability readiness snapshot returned by `/v1/org/phase-d/capabilities`. */
export const cloudPhaseDReadinessSchema = z.object({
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
  resources: z.array(cloudPhaseDResourceSummarySchema),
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
  disabledCapabilities: z.array(connectorCapabilityDisableStateSchema),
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

/** Versioned Phase D capability readiness snapshot. */
export type CloudPhaseDReadinessSnapshot = z.infer<typeof cloudPhaseDReadinessSchema>

/** Non-secret last authenticated search-provider probe status stored separately from credential presence. */
export const cloudWebProviderProbeSchema = z.object({
  ok: z.boolean(),
  checkedAt: z.iso.datetime(),
  providerId: z.string().min(1).max(128),
  code: z.string().min(1).max(128).nullable(),
}).strict()

/** Redacted last authenticated probe receipt. */
export type CloudWebProviderProbe = z.infer<typeof cloudWebProviderProbeSchema>

/** Non-network readiness state for one web capability (`search` or `fetch`) on Linux. */
export const cloudWebCapabilityReadinessSchema = z.object({
  capability: z.enum(['search', 'fetch']),
  toolRegistered: z.boolean(),
  ready: z.boolean(),
  providerId: z.string().min(1).max(128).nullable(),
  configuredProviderId: z.string().min(1).max(128).nullable(),
  registered: z.boolean(),
  configured: z.boolean(),
  credentialRequired: z.boolean(),
  credentialPresent: z.boolean(),
  credentialRef: z.string().min(1).max(128).nullable(),
  code: z.string().min(1).max(128).nullable(),
  reason: z.string().min(1).max(512).nullable(),
  lastProbe: cloudWebProviderProbeSchema.nullable().default(null),
}).strict()

/** Non-network readiness state for one web capability. */
export type CloudWebCapabilityReadiness = z.infer<typeof cloudWebCapabilityReadinessSchema>

/** Combined Linux readiness snapshot for public web search and public HTTP fetch. */
export const cloudWebReadinessSnapshotSchema = z.object({
  search: cloudWebCapabilityReadinessSchema,
  fetch: cloudWebCapabilityReadinessSchema,
  groupWebGrantsSupported: z.boolean().default(true),
}).strict()

/** Combined Linux web readiness snapshot. */
export type CloudWebReadinessSnapshot = z.infer<typeof cloudWebReadinessSnapshotSchema>

/** Durable live capability disablement state for one `(employee, capability, audience)` tuple. */
export const capabilityDisableStateSchema = z.object({
  employeeId: z.string().min(1).max(128),
  capability: optionalWebCapabilitySchema,
  audience: capabilityAudienceSchema,
  disabledAtSeq: z.number().int().positive(),
  operationId: z.string().min(1).max(128),
  disabledByMemberId: z.string().min(1).max(128),
  disabledAt: z.iso.datetime(),
  reason: z.string().max(512).nullable(),
}).strict()

/** Live capability disablement state used by shared effective grant resolution. */
export type CapabilityDisableState = z.infer<typeof capabilityDisableStateSchema>

/** Default upload and prompt limits enforced across desktop preflight and Linux staging. */
export const DEFAULT_CLOUD_RELEASE_LIMITS = {
  maxFiles: 64,
  maxFileBytes: 2 * 1024 * 1024,
  maxTotalBytes: 8 * 1024 * 1024,
  maxPromptChars: 32_768,
} as const

/** Closed reason codes emitted by desktop preflight and independent Linux validation. */
export const cloudReleaseIssueCodeSchema = z.enum([
  'UNSUPPORTED_PROTOCOL',
  'UNSUPPORTED_MANIFEST_VERSION',
  'TENANT_MISMATCH',
  'PROJECT_NOT_AUTHORIZED',
  'LOCAL_DESKTOP_CONTROL',
  'LOCAL_BROWSER_CONTROL',
  'LOCAL_DATA_SOURCE',
  'LOCAL_MEDIA_RUNTIME',
  'DISALLOWED_TOOL',
  'LOCAL_TERMINAL_DISALLOWED',
  'LOCAL_PATH_REJECTED',
  'UNRECOGNIZED_SKILL',
  'INCOMPATIBLE_SKILL_VERSION',
  'UNSUPPORTED_ROSTER',
  'UNSUPPORTED_WORKFLOW',
  'SEAT_ROSTER_MISMATCH',
  'DUPLICATE_SEAT_ID',
  'MODEL_ROUTE_UNAVAILABLE',
  'MODEL_CREDENTIAL_REF_MISSING',
  'EMBEDDED_SECRET_REJECTED',
  'FILE_PATH_INVALID',
  'DUPLICATE_FILE_PATH',
  'FILE_SYMLINK_REJECTED',
  'FILE_UNREADABLE',
  'FILE_COUNT_EXCEEDED',
  'FILE_SIZE_EXCEEDED',
  'TOTAL_BYTES_EXCEEDED',
  'FILE_MISSING_CONTENT',
  'FILE_DIGEST_MISMATCH',
  'GUIDELINES_FILE_MISSING',
  'GROUP_READABLE_GUIDELINES_REQUIRED',
  'APPROVER_REQUIRED_FOR_GROUP_PUBLISH',
  'PROMPT_TOO_LARGE',
  'OPTIONAL_CAPABILITY_UNSUPPORTED',
  'WEB_CAPABILITY_NOT_READY',
  'CONNECTOR_CAPABILITY_NOT_READY',
  'PROJECT_CAPABILITY_NOT_READY',
])

/** One closed validation issue code. */
export type CloudReleaseIssueCode = z.infer<typeof cloudReleaseIssueCodeSchema>

/** One actionable compatibility or security issue found during preflight or Linux validation. */
export const cloudReleaseIssueSchema = z.object({
  severity: z.enum(['error', 'warning']),
  code: cloudReleaseIssueCodeSchema,
  seatId: z.string().min(1).optional(),
  field: z.string().min(1).optional(),
  dependency: z.string().min(1).optional(),
  message: z.string().min(1),
  remediation: z.string().min(1),
}).strict()

/** Structured issue returned by desktop preflight or independent Linux validation. */
export type CloudReleaseIssue = z.infer<typeof cloudReleaseIssueSchema>

/** Model provider/model pair referenced by a seat or advertised by Linux. */
export const cloudModelRouteSchema = z.object({
  provider: z.string().trim().min(1).max(128),
  model: z.string().trim().min(1).max(256),
  reasoningEffort: z.string().trim().min(1).max(64).optional(),
}).strict()

/** Portable model route reference. */
export type CloudModelRoute = z.infer<typeof cloudModelRouteSchema>

/** Required skill name and exact version pin declared on a release seat. */
export const cloudSkillRequirementSchema = z.object({
  id: z.string().trim().min(1).max(128),
  version: z.string().trim().min(1).max(64),
}).strict()

/** Portable skill requirement entry. */
export type CloudSkillRequirement = z.infer<typeof cloudSkillRequirementSchema>

/** Verified Feishu person entry referenced in desired audience or approvers. */
export const cloudAudiencePersonSchema = z.object({
  provider: z.literal('feishu'),
  appId: z.string().trim().min(1).max(256),
  tenantId: z.string().trim().min(1).max(256),
  family: z.enum(identifierFamilies),
  value: z.string().trim().min(1).max(256),
  label: z.string().trim().min(1).max(128).optional(),
}).strict()

/** Verified Feishu person reference for desired audience or approver lists. */
export type CloudAudiencePerson = z.infer<typeof cloudAudiencePersonSchema>

/** One approved relative file entry with byte count and SHA-256 digest. */
export const cloudReleaseFileEntrySchema = z.object({
  relativePath: z.string().min(1).max(512),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/, 'File digest must be a 64-character lowercase SHA-256 hex digest'),
  groupReadable: z.boolean().default(false),
}).strict()

/** Portable file manifest entry. */
export type CloudReleaseFileEntry = z.infer<typeof cloudReleaseFileEntrySchema>

/** One seat inside a portable cloud release manifest. */
export const cloudReleaseSeatSchema = z.object({
  seatId: z.string().trim().min(1).max(128),
  sourceSeatId: z.string().trim().min(1).max(128).optional(),
  sourceProfileId: z.string().trim().min(1).max(128),
  role: z.enum(['lead', 'seat']),
  name: z.string().trim().min(1).max(128),
  responsibility: z.string().trim().min(1).max(2048),
  prompt: z.string().max(65_536),
  modelRoute: cloudModelRouteSchema,
  modelCredentialRef: z.string().max(512),
  requiredTools: z.array(z.string().trim().min(1).max(128)).max(128),
  requiredSkills: z.array(cloudSkillRequirementSchema).max(64).default([]),
  disallowedTools: z.array(z.string().trim().min(1).max(128)).max(128).optional(),
  allowTerminal: z.boolean().optional(),
  declaredPaths: z.array(z.string().min(1).max(512)).max(64).optional(),
  webGrants: cloudSeatWebGrantsSchema.optional(),
  connectorGrants: cloudSeatConnectorGrantsSchema.optional(),
  projectGrants: cloudSeatProjectGrantsSchema.optional(),
}).strict()

/** Portable seat specification. */
export type CloudReleaseSeat = z.infer<typeof cloudReleaseSeatSchema>

/** Desired DM/group audience and approver policy, explicitly separate from live platform chat bindings. */
export const cloudDesiredAudienceSchema = z.object({
  dmMode: z.enum(['verified_grant_only', 'disabled']).default('verified_grant_only'),
  groupReadable: z.boolean().default(false),
  groupDeliveryPolicy: z.enum(['dm_only', 'group_notice_and_dm', 'approved_snapshot_to_group']).default('group_notice_and_dm'),
  desiredGroupLabel: z.string().trim().min(1).max(128).optional(),
  approvers: z.array(cloudAudiencePersonSchema).max(64).default([]),
  readers: z.array(cloudAudiencePersonSchema).max(256).default([]),
}).strict()

/** Desired audience and approver references declared before route binding. */
export type CloudDesiredAudience = z.infer<typeof cloudDesiredAudienceSchema>

/** Explicit dispatch target mapping declared by a portable cloud release manifest. */
export const cloudReleaseDispatchTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('agent'),
    assistantId: z.string().trim().min(1).max(128),
  }).strict(),
  z.object({
    kind: z.literal('standing_team'),
    teamId: z.string().trim().min(1).max(128),
    workspaceId: z.string().trim().min(1).max(128),
  }).strict(),
  z.object({
    kind: z.literal('flow'),
    workflowId: z.string().trim().min(1).max(128),
    workflowVersion: z.string().trim().min(1).max(64),
  }).strict(),
])

/** Portable dispatch target mapping. */
export type CloudReleaseDispatchTarget = z.infer<typeof cloudReleaseDispatchTargetSchema>

/** Versioned desktop-to-Linux portable release manifest schema (strict; rejects undeclared fields). */
export const cloudReleaseManifestSchema = z.object({
  manifestVersion: z.number().int().positive(),
  protocolVersion: z.number().int().positive(),
  tenantId: z.string().trim().min(1).max(128),
  projectCode: z.string().trim().min(1).max(128),
  projectTitle: z.string().trim().min(1).max(256).optional(),
  guidelinesFile: z.string().max(512),
  sourceKind: z.enum(['employee', 'standing_team', 'workflow']),
  dispatchTarget: cloudReleaseDispatchTargetSchema,
  target: z.object({
    id: z.string().trim().min(1).max(128),
    name: z.string().trim().min(1).max(128),
    description: z.string().trim().max(2048).optional(),
    sourceRevision: z.number().int().positive(),
    rosterTemplate: z.string().trim().min(1).max(64).optional(),
  }).strict(),
  seats: z.array(cloudReleaseSeatSchema).min(1).max(32),
  files: z.array(cloudReleaseFileEntrySchema).max(256),
  desiredAudience: cloudDesiredAudienceSchema,
}).strict()

/** Portable release manifest transferred from Desktop to Linux. */
export type CloudReleaseManifest = z.infer<typeof cloudReleaseManifestSchema>

/** Linux upload and prompt ceiling limits advertised during capability negotiation. */
export const cloudReleaseLimitsSchema = z.object({
  maxFiles: z.number().int().positive().max(1024),
  maxFileBytes: z.number().int().positive().max(64 * 1024 * 1024),
  maxTotalBytes: z.number().int().positive().max(256 * 1024 * 1024),
  maxPromptChars: z.number().int().positive().max(262_144),
}).strict()

/** Validated Linux capability inventory used for protocol negotiation and independent validation. */
export const linuxCapabilityInventorySchema = z.object({
  protocolVersions: z.array(z.number().int().positive()).min(1),
  manifestVersions: z.array(z.number().int().positive()).min(1),
  runtimeVersion: z.string().trim().min(1).max(64),
  tenantId: z.string().trim().min(1).max(128),
  platform: z.literal('linux'),
  installedTools: z.array(z.string().trim().min(1).max(128)),
  installedSkills: z.array(cloudSkillRequirementSchema),
  supportedStandingTeams: z.array(z.enum(SUPPORTED_STANDING_TEAM_IDS)),
  availableModelRoutes: z.array(cloudModelRouteSchema),
  provisionedModelCredentialRefs: z.array(z.string().trim().min(1).max(128)),
  authorizedProjects: z.array(z.string().trim().min(1).max(128)),
  limits: cloudReleaseLimitsSchema,
}).strict()

/** Advertised Linux resident service capability inventory. */
export type LinuxCapabilityInventory = z.infer<typeof linuxCapabilityInventorySchema>

/** Per-seat compatibility summary included in validation reports. */
export const cloudSeatValidationSummarySchema = z.object({
  seatId: z.string().min(1),
  name: z.string().min(1),
  role: z.enum(['lead', 'seat']),
  modelRoute: cloudModelRouteSchema,
  modelCredentialRef: z.string(),
  compatible: z.boolean(),
  issueCount: z.number().int().nonnegative(),
}).strict()

/** Validation report returned by desktop preflight and by Linux independent validation. */
export const cloudReleaseValidationReportSchema = z.object({
  ok: z.boolean(),
  checkedBy: z.enum(['desktop-preflight', 'linux-runtime']),
  protocolVersion: z.number().int().positive(),
  manifestDigest: z.string().regex(/^[0-9a-f]{64}$/),
  resolvedDispatchTarget: cloudReleaseDispatchTargetSchema.nullable(),
  issues: z.array(cloudReleaseIssueSchema),
  seatSummaries: z.array(cloudSeatValidationSummarySchema),
  includedFiles: z.array(cloudReleaseFileEntrySchema),
  totalBytes: z.number().int().nonnegative(),
}).strict()

/** Validation report returned by desktop preflight or Linux independent validation. */
export type CloudReleaseValidationReport = z.infer<typeof cloudReleaseValidationReportSchema>

/** Result of negotiating the desktop-to-Linux publishing protocol version. */
export type ProtocolNegotiationResult =
  | { readonly ok: true; readonly protocolVersion: number }
  | { readonly ok: false; readonly code: 'UNSUPPORTED_PROTOCOL'; readonly message: string; readonly remediation: string }

/**
 * Negotiate the highest mutually supported publishing protocol version.
 *
 * @param clientVersions - Protocol versions supported by the desktop client.
 * @param serverVersions - Protocol versions advertised by the Linux resident service.
 * @returns Selected protocol version, or an actionable incompatibility failure.
 */
export function negotiateCloudPublishProtocol(
  clientVersions: readonly number[],
  serverVersions: readonly number[],
): ProtocolNegotiationResult {
  const serverSet = new Set(serverVersions.filter(v => Number.isInteger(v) && v > 0))
  const shared = clientVersions
    .filter(v => Number.isInteger(v) && v > 0 && serverSet.has(v))
    .sort((a, b) => b - a)
  const selected = shared[0]
  if (selected === undefined) {
    return {
      ok: false,
      code: 'UNSUPPORTED_PROTOCOL',
      message: `No shared cloud publishing protocol version (desktop: [${clientVersions.join(', ')}], server: [${serverVersions.join(', ')}])`,
      remediation: 'Upgrade Octopus Desktop and the Linux resident service to compatible release versions before enrolling or publishing.',
    }
  }
  return { ok: true, protocolVersion: selected }
}

/**
 * Check whether a file path is a safe portable POSIX relative path inside a release snapshot.
 * Rejects absolute paths, Windows drives, backslashes, traversal segments, control chars, and `manifest.json`.
 *
 * @param value - Candidate snapshot-relative file path.
 * @returns True only when the path is a clean portable relative file path.
 */
export function isSafeRelativeReleasePath(value: string): boolean {
  if (value.length === 0 || value.length > 512) return false
  if (value.includes('\0') || /[\r\n\t]/.test(value)) return false
  if (value.includes('\\') || value.startsWith('/') || /^[a-zA-Z]:/.test(value)) return false
  const segments = value.split('/')
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) return false
  if (value === 'manifest.json') return false
  return true
}

const CREDENTIAL_REF_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/
const RAW_SECRET_PATTERNS: readonly RegExp[] = [
  /^sk-[a-zA-Z0-9_-]{8,}$/,
  /^pk-[a-zA-Z0-9_-]{8,}$/,
  /^Bearer\s+/i,
  /^gh[pousr]_[a-zA-Z0-9]{10,}$/,
  /^xox[baprs]-[a-zA-Z0-9-]+$/,
  /^AKIA[0-9A-Z]{16}$/,
  /-----BEGIN\s+[A-Z ]+KEY-----/,
  /(?:api[_-]?key|app[_-]?secret|secret|token|password)\s*[:=]/i,
]

/**
 * Validate that a model credential reference is an opaque server-side identifier rather than an embedded secret.
 *
 * @param ref - Model credential reference string from a release seat.
 * @returns Ok when structurally valid, or a closed rejection code and reason.
 */
export function validateModelCredentialRefFormat(
  ref: string,
): { readonly ok: true } | { readonly ok: false; readonly code: 'MODEL_CREDENTIAL_REF_MISSING' | 'EMBEDDED_SECRET_REJECTED'; readonly reason: string } {
  const trimmed = ref.trim()
  if (trimmed === '') {
    return { ok: false, code: 'MODEL_CREDENTIAL_REF_MISSING', reason: 'Model credential reference ID is required' }
  }
  if (RAW_SECRET_PATTERNS.some(pattern => pattern.test(trimmed))) {
    return {
      ok: false,
      code: 'EMBEDDED_SECRET_REJECTED',
      reason: 'Model credential reference resembles a raw secret or API key; reference a Linux-provisioned credential ID instead',
    }
  }
  if (!CREDENTIAL_REF_PATTERN.test(trimmed)) {
    return {
      ok: false,
      code: 'EMBEDDED_SECRET_REJECTED',
      reason: 'Model credential reference must be an opaque identifier (letters, digits, ., _, :, /, -; max 128 chars)',
    }
  }
  return { ok: true }
}

const FORBIDDEN_RAW_KEYS = new Set([
  'appSecret',
  'app_secret',
  'apiKey',
  'api_key',
  'secret',
  'secrets',
  'accessToken',
  'access_token',
  'refreshToken',
  'refresh_token',
  'password',
  'privateKey',
  'private_key',
  'conversationHistory',
  'conversation_history',
  'sessionLog',
  'session_log',
  'localWorkspacePath',
  'local_workspace_path',
  'cwd',
])

/**
 * Inspect an untrusted raw release manifest object for forbidden secret, history, or host-path keys
 * before strict schema validation.
 *
 * @param raw - Untrusted JSON payload received across a process or network boundary.
 * @returns List of forbidden keys detected with their dotted field paths.
 */
export function detectForbiddenManifestFields(raw: unknown): readonly { readonly field: string; readonly key: string }[] {
  const found: { readonly field: string; readonly key: string }[] = []
  const visit = (value: unknown, prefix: string, depth: number): void => {
    if (depth > 8 || value === null || typeof value !== 'object') return
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length && i < 256; i++) {
        visit(value[i], `${prefix}[${i}]`, depth + 1)
      }
      return
    }
    for (const [key, child] of Object.entries(value)) {
      const path = prefix === '' ? key : `${prefix}.${key}`
      if (FORBIDDEN_RAW_KEYS.has(key)) {
        found.push({ field: path, key })
      }
      visit(child, path, depth + 1)
    }
  }
  visit(raw, '', 0)
  return found
}

interface CapabilityClassification {
  readonly code: 'LOCAL_DESKTOP_CONTROL' | 'LOCAL_BROWSER_CONTROL' | 'LOCAL_DATA_SOURCE' | 'LOCAL_MEDIA_RUNTIME' | 'DISALLOWED_TOOL'
  readonly message: string
  readonly remediation: string
}

const LOCAL_DESKTOP_TOOLS = new Set([
  'desktop-operation',
  'desktop_operation',
  'desktop-assist',
  'desktop_assist',
  'observe_app',
  'point_to_control',
  'propose_edit',
  'agent-desktop',
  'agent_desktop',
  'cua-driver',
  'cua_driver',
  'cua-driver-mcp',
  'cua_driver_mcp',
  'computer-use',
  'computer_use',
])

const LOCAL_BROWSER_TOOLS = new Set([
  'browser-operation',
  'browser_operation',
  'desktop-browser',
  'desktop_browser',
  'agent-browser',
  'agent_browser',
  'ego-lite',
  'ego_lite',
  'browser-use',
  'browser_use',
])

const LOCAL_DATA_SOURCE_TOOLS = new Set([
  'desktop-ask-data',
  'desktop_ask_data',
  'desktop-ask-knowledge',
  'desktop_ask_knowledge',
  'ask-data',
  'ask_data',
  'ask-knowledge',
  'ask_knowledge',
  'data-agent',
  'data_agent',
  'local-sqlite',
  'local_sqlite',
  'local-duckdb',
  'local_duckdb',
  'local-data-source',
  'local_data_source',
])

const LOCAL_MEDIA_TOOLS = new Set([
  'ffmpeg',
  'desktop-media',
  'desktop_media',
  'desktop-speech-transcribe',
  'desktop_speech_transcribe',
  'speech-to-text',
  'speech_to_text',
  'sensevoice',
  'conversation-media-creation',
  'video-render',
  'video_render',
  'audio-clone',
  'audio_clone',
])

const DISALLOWED_HOST_TOOLS = new Set([
  'bash',
  'shell',
  'terminal',
  'pty',
  'exec',
  'subprocess',
  'patch',
  'apply_patch',
  'search',
  'glob',
  'grep',
  'web_fetch',
  'web_search',
  'attachment_ingest',
  'personal_connector',
  'spawn_agent',
])

/**
 * Classify a tool or skill identifier as a known local-only or host-disallowed capability.
 *
 * @param name - Tool or skill name declared on a local employee or seat.
 * @returns Structured incompatibility classification, or undefined when not a known local-only dependency.
 */
export function classifyLocalOnlyCapability(name: string): CapabilityClassification | undefined {
  const normalized = name.trim().toLowerCase()
  if (
    LOCAL_DESKTOP_TOOLS.has(normalized)
    || normalized.startsWith('mcp__agent-desktop__')
    || normalized.startsWith('mcp__cua-driver__')
    || normalized.startsWith('mcp__cua-driver-mcp__')
    || normalized.startsWith('cua_driver_')
    || normalized.startsWith('agent_desktop_')
  ) {
    return {
      code: 'LOCAL_DESKTOP_CONTROL',
      message: `Local desktop control capability '${name}' cannot run on a headless Linux resident service`,
      remediation: 'Remove desktop-operation / Cua / agent-desktop from this cloud revision and keep local desktop control on the desktop workstation.',
    }
  }
  if (
    LOCAL_BROWSER_TOOLS.has(normalized)
    || normalized.startsWith('mcp__agent-browser__')
    || normalized.startsWith('mcp__playwright__')
    || normalized.startsWith('mcp__chrome-devtools__')
  ) {
    return {
      code: 'LOCAL_BROWSER_CONTROL',
      message: `Local browser automation capability '${name}' cannot run on this Linux resident service`,
      remediation: 'Remove local browser automation tools or export static reference documents into the approved release file list.',
    }
  }
  if (
    LOCAL_DATA_SOURCE_TOOLS.has(normalized)
    || normalized.startsWith('mcp__ask-data__')
    || normalized.startsWith('mcp__ask-knowledge__')
  ) {
    return {
      code: 'LOCAL_DATA_SOURCE',
      message: `Local-only data source capability '${name}' cannot access desktop files or databases from Linux`,
      remediation: 'Remove the local data source dependency or include portable read-only files in the approved snapshot.',
    }
  }
  if (
    LOCAL_MEDIA_TOOLS.has(normalized)
    || normalized.includes('ffmpeg')
  ) {
    return {
      code: 'LOCAL_MEDIA_RUNTIME',
      message: `Local media/FFmpeg capability '${name}' is unavailable on the resident Linux service`,
      remediation: 'Remove FFmpeg or local media tools from this cloud revision before publishing.',
    }
  }
  if (DISALLOWED_HOST_TOOLS.has(normalized)) {
    return {
      code: 'DISALLOWED_TOOL',
      message: `Tool '${name}' is outside the least-privilege Linux resident service allowlist`,
      remediation: 'Remove shell, search, patch, connector, or spawn tools so the revision stays inside the confined snapshot/draft allowlist.',
    }
  }
  return undefined
}

/**
 * Compute a deterministic SHA-256 hex digest of a portable cloud release manifest.
 *
 * @param manifest - Validated portable release manifest.
 * @returns 64-character lowercase SHA-256 hex digest.
 */
export function computeCloudReleaseManifestDigest(manifest: CloudReleaseManifest): string {
  return createHash('sha256').update(canonicalJson(manifest), 'utf8').digest('hex')
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`
  const entries = Object.entries(value)
    .filter(([, child]) => child !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
  return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(',')}}`
}

/**
 * Create a baseline portable Linux capability inventory representing the standard resident IM runtime.
 *
 * @param options - Tenant, projects, available model routes, provisioned credential refs, and optional skills/limits.
 * @returns Validated `LinuxCapabilityInventory` suitable for desktop preflight or Linux server advertisement.
 */
export function createLinuxCapabilityInventory(options: {
  readonly tenantId: string
  readonly runtimeVersion?: string | undefined
  readonly authorizedProjects: readonly string[]
  readonly availableModelRoutes: readonly CloudModelRoute[]
  readonly provisionedModelCredentialRefs: readonly string[]
  readonly installedSkills?: readonly CloudSkillRequirement[] | undefined
  readonly installedTools?: readonly string[] | undefined
  readonly supportedStandingTeams?: readonly SupportedStandingTeamId[] | undefined
  readonly manifestVersions?: readonly number[] | undefined
  readonly workflowsQualified?: boolean | undefined
  readonly connectorsQualified?: boolean | undefined
  readonly projectsQualified?: boolean | undefined
  readonly limits?: Partial<z.output<typeof cloudReleaseLimitsSchema>> | undefined
}): LinuxCapabilityInventory {
  const defaultTools = Array.from(new Set<string>([
    ...PRIVATE_PILOT_TOOLS,
    ...TEAM_LEAD_PILOT_TOOLS,
    ...TEAM_SEAT_PILOT_TOOLS,
  ]))
  const manifestVersions = options.manifestVersions !== undefined
    ? [...options.manifestVersions]
    : [
      ...BASELINE_CLOUD_RELEASE_MANIFEST_VERSIONS,
      ...(options.workflowsQualified === true ? [CLOUD_RELEASE_MANIFEST_V4] : []),
      ...(options.connectorsQualified === true ? [CLOUD_RELEASE_MANIFEST_V5] : []),
      ...(options.projectsQualified === true ? [CLOUD_RELEASE_MANIFEST_V6] : []),
    ]
  return linuxCapabilityInventorySchema.parse({
    protocolVersions: [...SUPPORTED_CLOUD_PUBLISH_PROTOCOL_VERSIONS],
    manifestVersions,
    runtimeVersion: options.runtimeVersion ?? '0.2.1-alpha.1',
    tenantId: options.tenantId,
    platform: 'linux',
    installedTools: options.installedTools ? [...options.installedTools] : defaultTools,
    installedSkills: options.installedSkills ? [...options.installedSkills] : [],
    supportedStandingTeams: options.supportedStandingTeams
      ? [...options.supportedStandingTeams]
      : [...SUPPORTED_STANDING_TEAM_IDS],
    availableModelRoutes: [...options.availableModelRoutes],
    provisionedModelCredentialRefs: [...options.provisionedModelCredentialRefs],
    authorizedProjects: [...options.authorizedProjects],
    limits: {
      maxFiles: options.limits?.maxFiles ?? DEFAULT_CLOUD_RELEASE_LIMITS.maxFiles,
      maxFileBytes: options.limits?.maxFileBytes ?? DEFAULT_CLOUD_RELEASE_LIMITS.maxFileBytes,
      maxTotalBytes: options.limits?.maxTotalBytes ?? DEFAULT_CLOUD_RELEASE_LIMITS.maxTotalBytes,
      maxPromptChars: options.limits?.maxPromptChars ?? DEFAULT_CLOUD_RELEASE_LIMITS.maxPromptChars,
    },
  })
}

/**
 * Check whether a live disablement record masks a capability on a revision.
 * Routine activation, stale approvals (approved at or before the disable sequence),
 * rollback, and restart all remain masked. Only an explicit restoration request
 * approved strictly after `disabledAtSeq` unmasks the grant.
 *
 * @param params - Disable record, revision approval sequence, and explicit restoration flag.
 * @returns True when the live disablement record masks this capability.
 */
export function isCapabilityMaskedByDisable(params: {
  readonly disableRecord: Pick<CapabilityDisableState, 'disabledAtSeq'> | undefined
  readonly revisionApprovedAtSeq: number | null | undefined
  readonly explicitRestoreRequested: boolean
}): boolean {
  const { disableRecord, revisionApprovedAtSeq, explicitRestoreRequested } = params
  if (disableRecord === undefined) return false
  if (!explicitRestoreRequested) return true
  if (typeof revisionApprovedAtSeq !== 'number') return true
  return revisionApprovedAtSeq <= disableRecord.disabledAtSeq
}

/**
 * Determine whether a seat explicitly requests any optional public web grant or restoration.
 *
 * @param seat - Release seat specification.
 * @returns True when any private/group web grant or restore flag is true.
 */
export function seatRequestsOptionalWebGrants(seat: Pick<CloudReleaseSeat, 'webGrants'>): boolean {
  const grants = seat.webGrants
  if (grants === undefined) return false
  return grants.private.search
    || grants.private.fetch
    || grants.group.search
    || grants.group.fetch
    || grants.restore?.private?.search === true
    || grants.restore?.private?.fetch === true
    || grants.restore?.group?.search === true
    || grants.restore?.group?.fetch === true
}

/**
 * Determine whether a release manifest explicitly requests any optional public web grant.
 *
 * @param manifest - Portable release manifest.
 * @returns True when any seat declares optional web grants or restores, or uses manifest v3 with web grants.
 */
export function manifestRequestsOptionalWebGrants(manifest: Pick<CloudReleaseManifest, 'seats'>): boolean {
  return manifest.seats.some(seat => seatRequestsOptionalWebGrants(seat))
}

/**
 * Determine whether a seat explicitly requests any Phase D connector grant or restoration.
 *
 * @param seat - Release seat specification.
 * @returns True when any private/group connector read/write grant or restore flag is true.
 */
export function seatRequestsConnectorGrants(seat: Pick<CloudReleaseSeat, 'connectorGrants'>): boolean {
  const grants = seat.connectorGrants
  if (grants === undefined) return false
  const anyEnabled = (list: readonly CloudSeatConnectorResourceGrant[] | undefined): boolean =>
    (list ?? []).some(item => item.readRecord || item.updateField)
  return anyEnabled(grants.private.resources)
    || anyEnabled(grants.group.resources)
    || anyEnabled(grants.restore?.private?.resources)
    || anyEnabled(grants.restore?.group?.resources)
}

/**
 * Determine whether a release manifest explicitly requests any Phase D connector grant.
 *
 * @param manifest - Portable release manifest.
 * @returns True when any seat declares Phase D connector grants or restores.
 */
export function manifestRequestsConnectorGrants(manifest: Pick<CloudReleaseManifest, 'seats'>): boolean {
  return manifest.seats.some(seat => seatRequestsConnectorGrants(seat))
}

/**
 * Determine whether a seat explicitly requests any manifest v6 project workspace grant or restoration.
 *
 * @param seat - Release seat specification.
 * @returns True when any private/group project tool grant or restore flag is true.
 */
export function seatRequestsProjectGrants(seat: Pick<CloudReleaseSeat, 'projectGrants'>): boolean {
  const grants = seat.projectGrants
  if (grants === undefined) return false
  const anyEnabled = (aud: CloudProjectAudienceGrants | undefined): boolean =>
    aud !== undefined && (
      aud.planQuery
      || aud.planMutate
      || aud.kbRetrieve
      || aud.kbRead
      || aud.assetPull
      || aud.assetPush
    )
  return anyEnabled(grants.private)
    || anyEnabled(grants.group)
    || anyEnabled(grants.restore?.private)
    || anyEnabled(grants.restore?.group)
}

/**
 * Determine whether a release manifest carries or requests manifest v6 project workspace grants.
 *
 * @param manifest - Portable release manifest.
 * @returns True when any seat requests project workspace grants or restores.
 */
export function manifestRequestsProjectGrants(manifest: Pick<CloudReleaseManifest, 'seats'>): boolean {
  return manifest.seats.some(seat => seatRequestsProjectGrants(seat))
}

/**
 * Determine whether a release manifest carries any v6-only project fields or version marker
 * that strict legacy v1–v5 clients cannot safely inspect or approve.
 *
 * @param manifest - Portable release manifest (or null on legacy seed revisions).
 * @returns True when the revision requires a v6-capable client to represent or approve.
 */
export function isUnrepresentableForLegacyV5Manifest(
  manifest: Pick<CloudReleaseManifest, 'manifestVersion' | 'seats'> | null | undefined,
): boolean {
  if (manifest === null || manifest === undefined) return false
  if (manifest.manifestVersion >= CLOUD_RELEASE_MANIFEST_V6) return true
  return manifest.seats.some(seat => seat.projectGrants !== undefined)
}

/**
 * Derive the set of ready optional project workspace tools from a Linux readiness snapshot.
 *
 * @param readiness - Linux project workspace readiness snapshot.
 * @returns Set of currently ready optional project tool names.
 */
export function availableOptionalProjectToolsFromReadiness(
  readiness: CloudProjectWorkspaceReadinessSnapshot | undefined,
): ReadonlySet<OptionalProjectTool> {
  const ready = new Set<OptionalProjectTool>()
  if (readiness === undefined) return ready
  if (readiness.planServiceMounted && readiness.tools.planQueryRegistered) ready.add(PROJECT_PLAN_QUERY_TOOL)
  if (readiness.planServiceMounted && readiness.tools.planMutateRegistered) ready.add(PROJECT_PLAN_MUTATE_TOOL)
  if (readiness.vaultServiceMounted && readiness.kbProviderReady && readiness.confinedWorkerReady && readiness.tools.kbRetrieveRegistered) {
    ready.add(PROJECT_KB_RETRIEVE_TOOL)
  }
  if (readiness.vaultServiceMounted && readiness.kbProviderReady && readiness.confinedWorkerReady && readiness.tools.kbReadRegistered) {
    ready.add(PROJECT_KB_READ_TOOL)
  }
  if (readiness.vaultServiceMounted && readiness.confinedWorkerReady && readiness.tools.assetPullRegistered) {
    ready.add(PROJECT_ASSET_PULL_TOOL)
  }
  if (readiness.vaultServiceMounted && readiness.confinedWorkerReady && readiness.tools.assetPushRegistered) {
    ready.add(PROJECT_ASSET_PUSH_TOOL)
  }
  return ready
}

/**
 * Derive the set of ready optional web capabilities from a Linux readiness snapshot.
 * A mounted tool alone does not establish readiness: both tool registration and
 * non-network provider readiness (including resolved credential presence) must hold.
 *
 * @param readiness - Linux web readiness snapshot.
 * @returns Set of currently ready optional web capability tool names.
 */
export function availableOptionalWebToolsFromReadiness(
  readiness: CloudWebReadinessSnapshot | undefined,
): ReadonlySet<OptionalWebCapability> {
  const ready = new Set<OptionalWebCapability>()
  if (readiness === undefined) return ready
  if (readiness.search.toolRegistered && readiness.search.ready) ready.add('web_search')
  if (readiness.fetch.toolRegistered && readiness.fetch.ready) ready.add('web_fetch')
  return ready
}

/** Inputs to the shared effective grant resolution algorithm used across diff, validation, tool listing, and execution. */
export interface EffectiveSeatCapabilityInput {
  readonly manifestVersion: number
  readonly sourceKind: 'employee' | 'standing_team' | 'workflow'
  readonly seat: CloudReleaseSeat
  readonly role: 'private' | 'team-lead' | 'team-seat'
  readonly audience: CapabilityAudience
  /** Optional ready optional web tools; when provided, narrows effective web grants to ready providers. */
  readonly availableOptionalTools?: ReadonlySet<OptionalWebCapability> | undefined
  /** Optional live disablement records for this employee. */
  readonly disabledCapabilities?: readonly CapabilityDisableState[] | undefined
  /** Monotonic approval sequence of the revision (absent on v1/v2 or unapproved/routine activations). */
  readonly revisionApprovedAtSeq?: number | null | undefined
  /** Whether group optional web grants are supported on this runtime. Defaults to true. */
  readonly groupWebGrantsSupported?: boolean | undefined
  /** Optional Phase D connector readiness snapshot narrowing effective connector tools to active enrolled resources. */
  readonly connectorReadiness?: CloudPhaseDReadinessSnapshot | undefined
  /** Optional live Phase D connector disablement records for this employee. */
  readonly disabledConnectorCapabilities?: readonly ConnectorCapabilityDisableState[] | undefined
  /** Monotonic connector approval sequence of this revision for explicit restoration precedence. */
  readonly revisionApprovedAtConnectorSeq?: number | null | undefined
  /** Optional P1 project workspace readiness snapshot narrowing effective project tools. */
  readonly projectReadiness?: CloudProjectWorkspaceReadinessSnapshot | undefined
  /** Optional ready project tools set overriding readiness derivation when explicitly provided. */
  readonly availableProjectTools?: ReadonlySet<OptionalProjectTool> | undefined
  /** Optional live P1 project capability disablement records for this employee and project. */
  readonly disabledProjectCapabilities?: readonly ProjectCapabilityDisableState[] | undefined
}

/** Resolved effective connector grants for one seat and audience. */
export interface EffectiveSeatConnectorGrant {
  readonly resourceId: string
  readonly connectorKind: 'feishu_base'
  readonly readRecord: boolean
  readonly updateField: boolean
}

/** Deterministic effective tool and optional capability resolution for one seat and audience. */
export interface EffectiveSeatCapabilityResolution {
  /** Base pilot tools after intersecting legacy requiredTools/empty-ceiling with role ceiling minus disallowedTools. */
  readonly baseTools: readonly string[]
  /** Optional web capabilities explicitly requested in manifest v3 for this audience. */
  readonly requestedWebCapabilities: readonly OptionalWebCapability[]
  /** Optional web capabilities explicitly requesting restoration after a prior disablement. */
  readonly restoreRequestedCapabilities: readonly OptionalWebCapability[]
  /** Optional web capabilities masked by a live disablement record. */
  readonly maskedWebCapabilities: readonly OptionalWebCapability[]
  /** Optional web capabilities blocked by missing readiness, disallowlist, or unsupported audience/kind. */
  readonly unavailableWebCapabilities: readonly OptionalWebCapability[]
  /** Final effective optional web capabilities for this audience. */
  readonly effectiveWebCapabilities: readonly OptionalWebCapability[]
  /** Phase D connector resource grants explicitly requested in manifest v5 for this audience. */
  readonly requestedConnectorGrants: readonly EffectiveSeatConnectorGrant[]
  /** Phase D connector operations explicitly requested in manifest v5 (`<resourceId>:<operation>`). */
  readonly requestedConnectorCapabilities: readonly string[]
  /** Phase D connector operations explicitly requesting restoration after a prior disablement. */
  readonly restoreRequestedConnectorCapabilities: readonly string[]
  /** Phase D connector operations masked by a live disablement record. */
  readonly maskedConnectorCapabilities: readonly string[]
  /** Phase D connector operations blocked by missing readiness, inactive resource, or disallowlist. */
  readonly unavailableConnectorCapabilities: readonly string[]
  /** Final effective Phase D connector operations (`<resourceId>:<operation>`). */
  readonly effectiveConnectorCapabilities: readonly string[]
  /** Final effective Phase D connector resource grants after intersecting readiness and live disablement. */
  readonly effectiveConnectorGrants: readonly EffectiveSeatConnectorGrant[]
  /** Final effective Phase D named connector tools (`feishu_base_get_record`, `feishu_base_prepare_record_update`). */
  readonly effectiveConnectorTools: readonly OptionalConnectorTool[]
  /** Manifest v6 project tools explicitly requested for this audience. */
  readonly requestedProjectCapabilities: readonly OptionalProjectTool[]
  /** Manifest v6 project tools explicitly requesting restoration after a prior disablement. */
  readonly restoreRequestedProjectCapabilities: readonly OptionalProjectTool[]
  /** Manifest v6 project tools masked by a live disablement record. */
  readonly maskedProjectCapabilities: readonly OptionalProjectTool[]
  /** Manifest v6 project tools blocked by missing readiness, disallowlist, or unsupported sourceKind. */
  readonly unavailableProjectCapabilities: readonly OptionalProjectTool[]
  /** Final effective manifest v6 project tools for this audience. */
  readonly effectiveProjectCapabilities: readonly OptionalProjectTool[]
  /** Complete effective tool allowlist across base, web, connector, and project capabilities. */
  readonly effectiveTools: ReadonlySet<string>
}

/**
 * Shared effective grant resolution algorithm used consistently across publication diffs,
 * Linux validation, model tool listing, and runtime/provider execution.
 *
 * Keeps legacy empty-`requiredTools` ceilings unchanged (never implicitly adding optional tools),
 * requires manifest v3 single-employee explicit grants for optional web tools, intersects with
 * provider readiness when provided, and applies live monotonic disable/restoration precedence.
 *
 * @param input - Seat, manifest version, role, audience, optional readiness, and live disablement state.
 * @returns Effective base tools, per-status optional web capabilities, and final tool allowlist.
 */
export function resolveEffectiveSeatCapabilities(
  input: EffectiveSeatCapabilityInput,
): EffectiveSeatCapabilityResolution {
  const ceiling: readonly string[] = input.role === 'team-seat'
    ? TEAM_SEAT_PILOT_TOOLS
    : input.role === 'team-lead'
      ? TEAM_LEAD_PILOT_TOOLS
      : PRIVATE_PILOT_TOOLS
  const explicitAllowedCeiling: readonly string[] = [...ceiling, ...PROJECT_MATERIAL_TOOLS]
  const disallowed = new Set(input.seat.disallowedTools ?? [])
  const base = input.seat.requiredTools.length > 0
    ? input.seat.requiredTools.filter(tool => explicitAllowedCeiling.includes(tool))
    : [...ceiling]
  const baseTools = base.filter(tool => !disallowed.has(tool))

  const requestedWebCapabilities: OptionalWebCapability[] = []
  const restoreRequestedCapabilities: OptionalWebCapability[] = []
  const maskedWebCapabilities: OptionalWebCapability[] = []
  const unavailableWebCapabilities: OptionalWebCapability[] = []
  const effectiveWebCapabilities: OptionalWebCapability[] = []

  if (
    input.manifestVersion >= CLOUD_RELEASE_MANIFEST_V3
    && input.sourceKind === 'employee'
    && input.role === 'private'
    && input.seat.webGrants !== undefined
  ) {
    const audienceGrants = input.seat.webGrants[input.audience]
    const restoreGrants = input.seat.webGrants.restore?.[input.audience]
    const candidates: readonly { readonly capability: OptionalWebCapability; readonly enabled: boolean; readonly restore: boolean }[] = [
      { capability: 'web_search', enabled: audienceGrants.search, restore: restoreGrants?.search === true },
      { capability: 'web_fetch', enabled: audienceGrants.fetch, restore: restoreGrants?.fetch === true },
    ]
    for (const candidate of candidates) {
      if (!candidate.enabled) continue
      requestedWebCapabilities.push(candidate.capability)
      if (candidate.restore) restoreRequestedCapabilities.push(candidate.capability)
      if (disallowed.has(candidate.capability)) {
        unavailableWebCapabilities.push(candidate.capability)
        continue
      }
      if (input.audience === 'group' && input.groupWebGrantsSupported === false) {
        unavailableWebCapabilities.push(candidate.capability)
        continue
      }
      if (input.availableOptionalTools !== undefined && !input.availableOptionalTools.has(candidate.capability)) {
        unavailableWebCapabilities.push(candidate.capability)
        continue
      }
      const disableRecord = input.disabledCapabilities?.find(
        record => record.capability === candidate.capability && record.audience === input.audience,
      )
      if (isCapabilityMaskedByDisable({
        disableRecord,
        revisionApprovedAtSeq: input.revisionApprovedAtSeq,
        explicitRestoreRequested: candidate.restore,
      })) {
        maskedWebCapabilities.push(candidate.capability)
        continue
      }
      effectiveWebCapabilities.push(candidate.capability)
    }
  }

  const requestedConnectorGrants: EffectiveSeatConnectorGrant[] = []
  const requestedConnectorCapabilities: string[] = []
  const restoreRequestedConnectorCapabilities: string[] = []
  const maskedConnectorCapabilities: string[] = []
  const unavailableConnectorCapabilities: string[] = []
  const effectiveConnectorCapabilities: string[] = []
  const effectiveConnectorGrants: EffectiveSeatConnectorGrant[] = []
  const effectiveConnectorToolSet = new Set<OptionalConnectorTool>()

  if (
    input.manifestVersion >= CLOUD_RELEASE_MANIFEST_V5
    && input.sourceKind === 'employee'
    && input.role === 'private'
    && input.seat.connectorGrants !== undefined
  ) {
    const audienceGrants = input.seat.connectorGrants[input.audience].resources
    const restoreGrants = input.seat.connectorGrants.restore?.[input.audience]?.resources ?? []
    const resourceMap = input.connectorReadiness !== undefined
      ? new Map(input.connectorReadiness.resources.map(res => [res.resourceId, res] as const))
      : undefined

    for (const grant of audienceGrants) {
      if (!grant.readRecord && !grant.updateField) continue
      requestedConnectorGrants.push({
        resourceId: grant.resourceId,
        connectorKind: grant.connectorKind,
        readRecord: grant.readRecord,
        updateField: grant.updateField,
      })
      const restore = restoreGrants.find(item => item.resourceId === grant.resourceId)
      const readyRes = resourceMap?.get(grant.resourceId)
      const checkOp = (op: ConnectorOperation, requested: boolean, restoreFlag: boolean): boolean => {
        if (!requested) return false
        const capToken = `${grant.resourceId}:${op}`
        requestedConnectorCapabilities.push(capToken)
        if (restoreFlag) restoreRequestedConnectorCapabilities.push(capToken)
        const toolName: OptionalConnectorTool = op === 'read_record'
          ? FEISHU_BASE_GET_RECORD_TOOL
          : FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL
        if (disallowed.has(toolName)) {
          unavailableConnectorCapabilities.push(capToken)
          return false
        }
        if (input.connectorReadiness !== undefined) {
          const toolMounted = op === 'read_record'
            ? input.connectorReadiness.tools.getRecordRegistered
            : input.connectorReadiness.tools.prepareUpdateRegistered
          if (
            !toolMounted
            || readyRes === undefined
            || readyRes.status !== 'active'
            || (op === 'read_record' && !readyRes.readEnabled)
            || (op === 'update_field' && !readyRes.writeEnabled)
          ) {
            unavailableConnectorCapabilities.push(capToken)
            return false
          }
        }
        const disableRec = input.disabledConnectorCapabilities?.find(
          rec => rec.resourceId === grant.resourceId && rec.operation === op && rec.audience === input.audience,
        )
        if (disableRec !== undefined) {
          if (
            !restoreFlag
            || typeof input.revisionApprovedAtConnectorSeq !== 'number'
            || input.revisionApprovedAtConnectorSeq <= disableRec.disabledAtSeq
          ) {
            maskedConnectorCapabilities.push(capToken)
            return false
          }
        }
        effectiveConnectorCapabilities.push(capToken)
        return true
      }

      const effRead = checkOp('read_record', grant.readRecord, restore?.readRecord === true)
      const effWrite = checkOp('update_field', grant.updateField, restore?.updateField === true)
      if (effRead || effWrite) {
        effectiveConnectorGrants.push({
          resourceId: grant.resourceId,
          connectorKind: grant.connectorKind,
          readRecord: effRead,
          updateField: effWrite,
        })
        if (effRead) effectiveConnectorToolSet.add(FEISHU_BASE_GET_RECORD_TOOL)
        if (effWrite) effectiveConnectorToolSet.add(FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL)
      }
    }
  }

  const effectiveConnectorTools = Array.from(effectiveConnectorToolSet)

  const requestedProjectCapabilities: OptionalProjectTool[] = []
  const restoreRequestedProjectCapabilities: OptionalProjectTool[] = []
  const maskedProjectCapabilities: OptionalProjectTool[] = []
  const unavailableProjectCapabilities: OptionalProjectTool[] = []
  const effectiveProjectCapabilities: OptionalProjectTool[] = []

  if (
    input.manifestVersion >= CLOUD_RELEASE_MANIFEST_V6
    && (input.sourceKind === 'employee' || input.sourceKind === 'standing_team')
    && input.seat.projectGrants !== undefined
  ) {
    const audienceGrants = input.seat.projectGrants[input.audience]
    const restoreGrants = input.seat.projectGrants.restore?.[input.audience]
    const readyProjectTools = input.availableProjectTools
      ?? (input.projectReadiness !== undefined
        ? availableOptionalProjectToolsFromReadiness(input.projectReadiness)
        : undefined)
    const projectCandidates: readonly {
      readonly capability: OptionalProjectTool
      readonly enabled: boolean
      readonly restore: boolean
    }[] = [
      { capability: PROJECT_PLAN_QUERY_TOOL, enabled: audienceGrants.planQuery, restore: restoreGrants?.planQuery === true },
      { capability: PROJECT_PLAN_MUTATE_TOOL, enabled: audienceGrants.planMutate, restore: restoreGrants?.planMutate === true },
      { capability: PROJECT_KB_RETRIEVE_TOOL, enabled: audienceGrants.kbRetrieve, restore: restoreGrants?.kbRetrieve === true },
      { capability: PROJECT_KB_READ_TOOL, enabled: audienceGrants.kbRead, restore: restoreGrants?.kbRead === true },
      { capability: PROJECT_ASSET_PULL_TOOL, enabled: audienceGrants.assetPull, restore: restoreGrants?.assetPull === true },
      { capability: PROJECT_ASSET_PUSH_TOOL, enabled: audienceGrants.assetPush, restore: restoreGrants?.assetPush === true },
    ]
    for (const candidate of projectCandidates) {
      if (!candidate.enabled) continue
      requestedProjectCapabilities.push(candidate.capability)
      if (candidate.restore) restoreRequestedProjectCapabilities.push(candidate.capability)
      if (disallowed.has(candidate.capability)) {
        unavailableProjectCapabilities.push(candidate.capability)
        continue
      }
      if (
        input.sourceKind === 'standing_team'
        && input.projectReadiness !== undefined
        && !input.projectReadiness.standingTeamsQualified
      ) {
        unavailableProjectCapabilities.push(candidate.capability)
        continue
      }
      if (readyProjectTools !== undefined && !readyProjectTools.has(candidate.capability)) {
        unavailableProjectCapabilities.push(candidate.capability)
        continue
      }
      const disableRec = input.disabledProjectCapabilities?.find(
        rec => rec.capability === candidate.capability && rec.audience === input.audience,
      )
      if (isCapabilityMaskedByDisable({
        disableRecord: disableRec,
        revisionApprovedAtSeq: input.revisionApprovedAtSeq,
        explicitRestoreRequested: candidate.restore,
      })) {
        maskedProjectCapabilities.push(candidate.capability)
        continue
      }
      effectiveProjectCapabilities.push(candidate.capability)
    }
  }

  return {
    baseTools,
    requestedWebCapabilities,
    restoreRequestedCapabilities,
    maskedWebCapabilities,
    unavailableWebCapabilities,
    effectiveWebCapabilities,
    requestedConnectorGrants,
    requestedConnectorCapabilities,
    restoreRequestedConnectorCapabilities,
    maskedConnectorCapabilities,
    unavailableConnectorCapabilities,
    effectiveConnectorCapabilities,
    effectiveConnectorGrants,
    effectiveConnectorTools,
    requestedProjectCapabilities,
    restoreRequestedProjectCapabilities,
    maskedProjectCapabilities,
    unavailableProjectCapabilities,
    effectiveProjectCapabilities,
    effectiveTools: new Set([
      ...baseTools,
      ...effectiveWebCapabilities,
      ...effectiveConnectorTools,
      ...effectiveProjectCapabilities,
    ]),
  }
}

/** Options controlling independent validation on Desktop preflight vs Linux runtime. */
export interface ValidateCloudReleaseOptions {
  /** Whether validation is executing in Desktop preflight or independently on Linux. */
  readonly checkedBy: 'desktop-preflight' | 'linux-runtime'
  /** Target Linux capability inventory (live server inventory or portable baseline). */
  readonly inventory: LinuxCapabilityInventory
  /** Optional staged file byte payloads to verify byte lengths and SHA-256 digests against manifest entries. */
  readonly stagedFiles?: ReadonlyMap<string, Buffer> | undefined
  /** Optional non-network Linux web provider readiness snapshot for validating optional web grants. */
  readonly webReadiness?: CloudWebReadinessSnapshot | undefined
  /** Optional Phase D connector readiness snapshot for validating manifest v5 connector grants. */
  readonly connectorReadiness?: CloudPhaseDReadinessSnapshot | undefined
  /** Optional P1 project workspace readiness snapshot for validating manifest v6 project grants. */
  readonly projectReadiness?: CloudProjectWorkspaceReadinessSnapshot | undefined
  /** Optional qualified declarative workflows advertised by the Linux runtime. */
  readonly supportedWorkflows?: readonly CloudWorkflowDescriptor[] | undefined
  /** Enforce that `manifest.tenantId === inventory.tenantId`. Defaults to true. */
  readonly enforceTenantMatch?: boolean | undefined
  /** Enforce that `manifest.projectCode` is authorized in `inventory.authorizedProjects`. Defaults to true. */
  readonly enforceProjectGrant?: boolean | undefined
  /** Enforce that every seat's `modelCredentialRef` is listed in `inventory.provisionedModelCredentialRefs`. Defaults to true. */
  readonly enforceProvisionedCredentialRefs?: boolean | undefined
}

/**
 * Independently validate a portable cloud release manifest (and optional staged file payloads)
 * against a Linux capability inventory, supported rosters, tool/skill ceilings, model routes,
 * provisioned credential references, project grants, file limits, and digests.
 *
 * Version checks distinguish an unsupported `manifestVersion` from a supported newer manifest
 * whose sparse Linux inventory omits an older feature version (`v3` web, `v4` workflow, `v5`
 * connector), while rejecting lower-version feature smuggling and unsupported `v6` project grants.
 *
 * @param manifest - Portable release manifest to validate.
 * @param options - Validation context including Linux inventory and optional staged file buffers.
 * @returns Structured validation report with per-seat summaries and actionable issues.
 */
export function validateCloudReleaseManifest(
  manifest: CloudReleaseManifest,
  options: ValidateCloudReleaseOptions,
): CloudReleaseValidationReport {
  const {
    checkedBy,
    inventory,
    stagedFiles,
    webReadiness,
    connectorReadiness,
    projectReadiness,
    supportedWorkflows = SUPPORTED_CLOUD_WORKFLOWS,
    enforceTenantMatch = true,
    enforceProjectGrant = true,
    enforceProvisionedCredentialRefs = true,
  } = options

  const issues: CloudReleaseIssue[] = []
  const seatIssueCount = new Map<string, number>()
  const addIssue = (issue: CloudReleaseIssue): void => {
    issues.push(issue)
    if (issue.seatId !== undefined) {
      seatIssueCount.set(issue.seatId, (seatIssueCount.get(issue.seatId) ?? 0) + 1)
    }
  }

  // 1. Protocol and manifest version checks.
  if (!inventory.protocolVersions.includes(manifest.protocolVersion)) {
    addIssue({
      severity: 'error',
      code: 'UNSUPPORTED_PROTOCOL',
      field: 'protocolVersion',
      message: `Manifest protocolVersion ${manifest.protocolVersion} is not supported by Linux runtime ([${inventory.protocolVersions.join(', ')}])`,
      remediation: 'Align Desktop and Linux resident service versions before publishing.',
    })
  }
  const manifestVersionSupported = inventory.manifestVersions.includes(manifest.manifestVersion)
  if (!manifestVersionSupported) {
    addIssue({
      severity: 'error',
      code: 'UNSUPPORTED_MANIFEST_VERSION',
      field: 'manifestVersion',
      message: `Manifest version ${manifest.manifestVersion} is not supported by Linux runtime ([${inventory.manifestVersions.join(', ')}])`,
      remediation: 'Regenerate the release manifest with a supported Octopus Desktop build.',
    })
  }
  const isSparseUnsupportedOlderVersion = (requiredVersion: number): boolean =>
    manifestVersionSupported
    && manifest.manifestVersion > requiredVersion
    && !inventory.manifestVersions.includes(requiredVersion)

  // 2. Tenant and project authorization checks.
  if (enforceTenantMatch && manifest.tenantId !== inventory.tenantId) {
    addIssue({
      severity: 'error',
      code: 'TENANT_MISMATCH',
      field: 'tenantId',
      message: `Manifest tenant '${manifest.tenantId}' does not match target Linux tenant '${inventory.tenantId}'`,
      remediation: 'Select the matching Linux resident service or regenerate the release manifest for this tenant.',
    })
  }
  if (enforceProjectGrant && !inventory.authorizedProjects.includes(manifest.projectCode)) {
    addIssue({
      severity: 'error',
      code: 'PROJECT_NOT_AUTHORIZED',
      field: 'projectCode',
      message: `Project '${manifest.projectCode}' is not authorized for deployment on tenant '${inventory.tenantId}'`,
      remediation: `Choose an authorized project code (${inventory.authorizedProjects.join(', ') || 'none configured'}) or ask the tenant operator to grant it.`,
    })
  }

  // 3. Roster and dispatch-target validation.
  let resolvedDispatchTarget: CloudReleaseDispatchTarget | null = null
  const seenSeatIds = new Set<string>()
  for (const seat of manifest.seats) {
    if (seenSeatIds.has(seat.seatId)) {
      addIssue({
        severity: 'error',
        code: 'DUPLICATE_SEAT_ID',
        seatId: seat.seatId,
        field: 'seats',
        message: `Duplicate seat ID '${seat.seatId}' in release manifest`,
        remediation: 'Ensure each seat has a unique stable seat ID.',
      })
    }
    seenSeatIds.add(seat.seatId)
  }

  const leadSeats = manifest.seats.filter(seat => seat.role === 'lead')
  const nonLeadSeats = manifest.seats.filter(seat => seat.role === 'seat')

  if (manifest.sourceKind === 'employee') {
    if (manifest.dispatchTarget.kind !== 'agent') {
      addIssue({
        severity: 'error',
        code: 'UNSUPPORTED_ROSTER',
        field: 'dispatchTarget',
        message: 'Employee releases must map to an agent dispatch target',
        remediation: 'Set dispatchTarget.kind to "agent" with the employee assistant ID.',
      })
    } else if (leadSeats.length !== 1 || nonLeadSeats.length !== 0) {
      addIssue({
        severity: 'error',
        code: 'SEAT_ROSTER_MISMATCH',
        field: 'seats',
        message: 'Employee releases must declare exactly one lead seat and no teammate seats',
        remediation: 'Regenerate the manifest from a single authored employee.',
      })
    } else {
      resolvedDispatchTarget = manifest.dispatchTarget
    }
  } else if (manifest.sourceKind === 'workflow') {
    if (manifest.manifestVersion < CLOUD_RELEASE_MANIFEST_V4 || isSparseUnsupportedOlderVersion(CLOUD_RELEASE_MANIFEST_V4)) {
      addIssue({
        severity: 'error',
        code: 'UNSUPPORTED_MANIFEST_VERSION',
        field: 'manifestVersion',
        message: manifest.manifestVersion < CLOUD_RELEASE_MANIFEST_V4
          ? `Workflow releases require manifestVersion ${CLOUD_RELEASE_MANIFEST_V4} (received ${manifest.manifestVersion})`
          : `Linux runtime does not advertise workflow manifestVersion ${CLOUD_RELEASE_MANIFEST_V4} ([${inventory.manifestVersions.join(', ')}])`,
        remediation: 'Upgrade Desktop and Linux to qualify workflow support (manifest v4) before publishing versioned workflow targets.',
      })
    }
    if (manifest.dispatchTarget.kind !== 'flow') {
      addIssue({
        severity: 'error',
        code: 'UNSUPPORTED_WORKFLOW',
        field: 'dispatchTarget',
        message: 'Workflow releases must map to a flow dispatch target with pinned workflowId and workflowVersion',
        remediation: 'Set dispatchTarget.kind to "flow" with an exact supported workflowId and workflowVersion.',
      })
    } else if (!isSupportedCloudWorkflow(manifest.dispatchTarget.workflowId, manifest.dispatchTarget.workflowVersion, supportedWorkflows)) {
      addIssue({
        severity: 'error',
        code: 'UNSUPPORTED_WORKFLOW',
        field: 'dispatchTarget',
        dependency: `${manifest.dispatchTarget.workflowId}@${manifest.dispatchTarget.workflowVersion}`,
        message: `Workflow '${manifest.dispatchTarget.workflowId}@${manifest.dispatchTarget.workflowVersion}' is not supported on Linux resident runtime (supported: ${supportedWorkflows.map(w => `${w.workflowId}@${w.workflowVersion}`).join(', ') || 'none'})`,
        remediation: 'Select a qualified versioned workflow advertised by the Linux resident runtime.',
      })
    } else if (leadSeats.length !== 1 || nonLeadSeats.length !== 0) {
      addIssue({
        severity: 'error',
        code: 'SEAT_ROSTER_MISMATCH',
        field: 'seats',
        message: 'Workflow releases must declare exactly one coordinator lead seat and no teammate seats',
        remediation: 'Assign one lead seat for the declarative workflow target.',
      })
    } else {
      resolvedDispatchTarget = manifest.dispatchTarget
    }
  } else {
    if (manifest.dispatchTarget.kind !== 'standing_team') {
      addIssue({
        severity: 'error',
        code: 'UNSUPPORTED_ROSTER',
        field: 'dispatchTarget',
        message: 'Standing-team releases must map to a standing_team dispatch target',
        remediation: 'Set dispatchTarget.kind to "standing_team" with a supported teamId and workspaceId.',
      })
    } else if (
      !isSupportedStandingTeamId(manifest.dispatchTarget.teamId)
      || !inventory.supportedStandingTeams.includes(manifest.dispatchTarget.teamId)
    ) {
      addIssue({
        severity: 'error',
        code: 'UNSUPPORTED_ROSTER',
        field: 'dispatchTarget.teamId',
        dependency: manifest.dispatchTarget.teamId,
        message: `Standing team roster '${manifest.dispatchTarget.teamId}' is not supported on Linux resident runtime (supported: ${inventory.supportedStandingTeams.join(', ')})`,
        remediation: `Use one of the supported standing-team rosters (${inventory.supportedStandingTeams.join(', ')}) or publish a single employee instead.`,
      })
    } else {
      const teamId = manifest.dispatchTarget.teamId
      if (leadSeats.length !== 1) {
        addIssue({
          severity: 'error',
          code: 'SEAT_ROSTER_MISMATCH',
          field: 'seats',
          message: `Standing team '${teamId}' requires exactly one coordinator lead seat (found ${leadSeats.length})`,
          remediation: 'Assign one active coordinator seat for the standing team.',
        })
      }
      const seatRouteMap: Record<string, CloudModelRoute> = {}
      for (const seat of nonLeadSeats) {
        seatRouteMap[seat.seatId] = seat.modelRoute
      }
      const rosterCheck = validateSeatRoutesForTeam(teamId, seatRouteMap)
      if (!rosterCheck.ok) {
        addIssue({
          severity: 'error',
          code: 'SEAT_ROSTER_MISMATCH',
          field: 'seats',
          dependency: teamId,
          message: rosterCheck.reason,
          remediation: `Standing team '${teamId}' requires exact seats: ${standingTeamSeats(teamId).join(', ')}.`,
        })
      } else if (leadSeats.length === 1) {
        resolvedDispatchTarget = manifest.dispatchTarget
      }
    }
  }

  // 4. Per-seat capability, skill, path, model route, and credential ref validation.
  const installedTools = new Set(inventory.installedTools)
  const installedSkillMap = new Map(inventory.installedSkills.map(skill => [skill.id, skill.version]))
  const availableRouteKeys = new Set(inventory.availableModelRoutes.map(route => `${route.provider}/${route.model}`))
  const provisionedCredentialRefs = new Set(inventory.provisionedModelCredentialRefs)

  for (const seat of manifest.seats) {
    if (seat.prompt.length > inventory.limits.maxPromptChars) {
      addIssue({
        severity: 'error',
        code: 'PROMPT_TOO_LARGE',
        seatId: seat.seatId,
        field: 'prompt',
        message: `Seat '${seat.seatId}' prompt exceeds limit (${seat.prompt.length} > ${inventory.limits.maxPromptChars} chars)`,
        remediation: 'Shorten the seat instructions or move reference material into approved release files.',
      })
    }

    if (seat.allowTerminal === true) {
      addIssue({
        severity: 'error',
        code: 'LOCAL_TERMINAL_DISALLOWED',
        seatId: seat.seatId,
        field: 'allowTerminal',
        dependency: 'terminal',
        message: `Seat '${seat.seatId}' enables terminal/shell execution, which is disallowed on the Linux resident service`,
        remediation: 'Disable terminal access on this seat before publishing.',
      })
    }

    for (const declaredPath of seat.declaredPaths ?? []) {
      if (!isSafeRelativeReleasePath(declaredPath)) {
        addIssue({
          severity: 'error',
          code: 'LOCAL_PATH_REJECTED',
          seatId: seat.seatId,
          field: 'declaredPaths',
          dependency: declaredPath,
          message: `Seat '${seat.seatId}' declares a local absolute or escaping path '${declaredPath}'`,
          remediation: 'Remove local filesystem paths and publish required files via approved snapshot-relative paths.',
        })
      }
    }

    const roleCeiling: ReadonlySet<string> = manifest.sourceKind === 'employee' || manifest.sourceKind === 'workflow'
      ? new Set<string>([...PRIVATE_PILOT_TOOLS, ...PROJECT_MATERIAL_TOOLS])
      : seat.role === 'lead'
        ? new Set<string>([...TEAM_LEAD_PILOT_TOOLS, ...PROJECT_MATERIAL_TOOLS])
        : new Set<string>([...TEAM_SEAT_PILOT_TOOLS, ...PROJECT_MATERIAL_TOOLS])

    for (const tool of seat.requiredTools) {
      const classified = classifyLocalOnlyCapability(tool)
      if (classified !== undefined) {
        addIssue({
          severity: 'error',
          code: classified.code,
          seatId: seat.seatId,
          field: 'requiredTools',
          dependency: tool,
          message: `Seat '${seat.seatId}': ${classified.message}`,
          remediation: classified.remediation,
        })
        continue
      }
      if (!roleCeiling.has(tool) || !installedTools.has(tool)) {
        addIssue({
          severity: 'error',
          code: 'DISALLOWED_TOOL',
          seatId: seat.seatId,
          field: 'requiredTools',
          dependency: tool,
          message: `Seat '${seat.seatId}' requires tool '${tool}', which is unavailable for role '${seat.role}' on Linux`,
          remediation: `Restrict seat tools to the supported set: ${[...roleCeiling].filter(t => installedTools.has(t)).join(', ')}.`,
        })
      }
    }

    for (const skill of seat.requiredSkills) {
      const classified = classifyLocalOnlyCapability(skill.id)
      if (classified !== undefined) {
        addIssue({
          severity: 'error',
          code: classified.code,
          seatId: seat.seatId,
          field: 'requiredSkills',
          dependency: `${skill.id}@${skill.version}`,
          message: `Seat '${seat.seatId}': ${classified.message}`,
          remediation: classified.remediation,
        })
        continue
      }
      const installedVersion = installedSkillMap.get(skill.id)
      if (installedVersion === undefined) {
        addIssue({
          severity: 'error',
          code: 'UNRECOGNIZED_SKILL',
          seatId: seat.seatId,
          field: 'requiredSkills',
          dependency: `${skill.id}@${skill.version}`,
          message: `Seat '${seat.seatId}' requires unrecognized executable skill '${skill.id}@${skill.version}'`,
          remediation: 'Remove the unsupported skill from this cloud revision or install a compatible version on Linux.',
        })
      } else if (installedVersion !== skill.version) {
        addIssue({
          severity: 'error',
          code: 'INCOMPATIBLE_SKILL_VERSION',
          seatId: seat.seatId,
          field: 'requiredSkills',
          dependency: `${skill.id}@${skill.version}`,
          message: `Seat '${seat.seatId}' requires skill '${skill.id}@${skill.version}', but Linux has version '${installedVersion}'`,
          remediation: `Update the skill pin to '${installedVersion}' or upgrade the Linux resident image.`,
        })
      }
    }

    const credCheck = validateModelCredentialRefFormat(seat.modelCredentialRef)
    if (!credCheck.ok) {
      addIssue({
        severity: 'error',
        code: credCheck.code,
        seatId: seat.seatId,
        field: 'modelCredentialRef',
        message: `Seat '${seat.seatId}': ${credCheck.reason}`,
        remediation: 'Provision the model API key on the Linux host and reference its opaque credential ID here.',
      })
    } else if (enforceProvisionedCredentialRefs && !provisionedCredentialRefs.has(seat.modelCredentialRef)) {
      addIssue({
        severity: 'error',
        code: 'MODEL_CREDENTIAL_REF_MISSING',
        seatId: seat.seatId,
        field: 'modelCredentialRef',
        dependency: seat.modelCredentialRef,
        message: `Seat '${seat.seatId}' references unprovisioned Linux model credential '${seat.modelCredentialRef}'`,
        remediation: `Select a provisioned Linux credential ID (${inventory.provisionedModelCredentialRefs.join(', ') || 'none provisioned'}) or ask the operator to provision it.`,
      })
    }

    const routeKey = `${seat.modelRoute.provider}/${seat.modelRoute.model}`
    if (!availableRouteKeys.has(routeKey)) {
      addIssue({
        severity: 'error',
        code: 'MODEL_ROUTE_UNAVAILABLE',
        seatId: seat.seatId,
        field: 'modelRoute',
        dependency: routeKey,
        message: `Seat '${seat.seatId}' uses model route '${routeKey}', which is unavailable on Linux`,
        remediation: `Select a supported replacement model route (${inventory.availableModelRoutes.map(r => `${r.provider}/${r.model}`).join(', ') || 'none configured'}).`,
      })
    }

    if (seat.webGrants !== undefined) {
      if (manifest.manifestVersion < CLOUD_RELEASE_MANIFEST_V3 || isSparseUnsupportedOlderVersion(CLOUD_RELEASE_MANIFEST_V3)) {
        addIssue({
          severity: 'error',
          code: 'UNSUPPORTED_MANIFEST_VERSION',
          seatId: seat.seatId,
          field: 'webGrants',
          message: manifest.manifestVersion < CLOUD_RELEASE_MANIFEST_V3
            ? `Seat '${seat.seatId}' declares explicit webGrants, which require manifestVersion ${CLOUD_RELEASE_MANIFEST_V3}`
            : `Linux runtime does not advertise web-grant support (manifestVersion ${CLOUD_RELEASE_MANIFEST_V3})`,
          remediation: 'Upgrade both Desktop and Linux to support manifest v3 or disable optional web capabilities.',
        })
      } else if (manifest.sourceKind !== 'employee' || seat.role !== 'lead') {
        if (seatRequestsOptionalWebGrants(seat)) {
          addIssue({
            severity: 'error',
            code: 'OPTIONAL_CAPABILITY_UNSUPPORTED',
            seatId: seat.seatId,
            field: 'webGrants',
            message: `Seat '${seat.seatId}' requests optional web capabilities, which Phase A restricts to single-employee releases`,
            remediation: 'Remove optional web grants from standing-team candidates or publish a single employee instead.',
          })
        }
      } else {
        const availableWebTools = webReadiness !== undefined
          ? availableOptionalWebToolsFromReadiness(webReadiness)
          : new Set<OptionalWebCapability>(
            OPTIONAL_WEB_CAPABILITIES.filter(cap => installedTools.has(cap)),
          )
        const groupSupported = webReadiness?.groupWebGrantsSupported ?? true
        for (const audience of ['private', 'group'] as const) {
          const grants = seat.webGrants[audience]
          const restore = seat.webGrants.restore?.[audience]
          if (restore?.search === true && !grants.search) {
            addIssue({
              severity: 'error',
              code: 'OPTIONAL_CAPABILITY_UNSUPPORTED',
              seatId: seat.seatId,
              field: `webGrants.restore.${audience}.search`,
              dependency: 'web_search',
              message: `Seat '${seat.seatId}' requests restoration of ${audience} web_search without enabling webGrants.${audience}.search`,
              remediation: `Enable webGrants.${audience}.search when requesting restoration or remove the restore flag.`,
            })
          }
          if (restore?.fetch === true && !grants.fetch) {
            addIssue({
              severity: 'error',
              code: 'OPTIONAL_CAPABILITY_UNSUPPORTED',
              seatId: seat.seatId,
              field: `webGrants.restore.${audience}.fetch`,
              dependency: 'web_fetch',
              message: `Seat '${seat.seatId}' requests restoration of ${audience} web_fetch without enabling webGrants.${audience}.fetch`,
              remediation: `Enable webGrants.${audience}.fetch when requesting restoration or remove the restore flag.`,
            })
          }
          const resolved = resolveEffectiveSeatCapabilities({
            manifestVersion: manifest.manifestVersion,
            sourceKind: manifest.sourceKind,
            seat,
            role: 'private',
            audience,
            availableOptionalTools: availableWebTools,
            groupWebGrantsSupported: groupSupported,
          })
          for (const cap of resolved.requestedWebCapabilities) {
            if (seat.disallowedTools?.includes(cap)) {
              addIssue({
                severity: 'error',
                code: 'DISALLOWED_TOOL',
                seatId: seat.seatId,
                field: `webGrants.${audience}`,
                dependency: cap,
                message: `Seat '${seat.seatId}' both requests optional capability '${cap}' and lists it in disallowedTools`,
                remediation: `Remove '${cap}' from disallowedTools or disable the optional web grant.`,
              })
              continue
            }
            if (audience === 'group' && !groupSupported) {
              addIssue({
                severity: 'error',
                code: 'OPTIONAL_CAPABILITY_UNSUPPORTED',
                seatId: seat.seatId,
                field: 'webGrants.group',
                dependency: cap,
                message: `Group optional capability '${cap}' is not enabled on this Linux runtime`,
                remediation: 'Keep group web grants disabled until the Linux runtime advertises group web support.',
              })
              continue
            }
            if (!installedTools.has(cap)) {
              addIssue({
                severity: 'error',
                code: 'WEB_CAPABILITY_NOT_READY',
                seatId: seat.seatId,
                field: `webGrants.${audience}`,
                dependency: cap,
                message: `Optional capability '${cap}' is not registered on the Linux runtime`,
                remediation: `Install and mount '${cap}' in the Linux resident profile before requesting it.`,
              })
              continue
            }
            if (webReadiness !== undefined) {
              const detail = cap === 'web_search' ? webReadiness.search : webReadiness.fetch
              if (!detail.toolRegistered || !detail.ready) {
                addIssue({
                  severity: 'error',
                  code: 'WEB_CAPABILITY_NOT_READY',
                  seatId: seat.seatId,
                  field: `webGrants.${audience}`,
                  dependency: cap,
                  message: `Optional capability '${cap}' is not ready on Linux (${detail.code ?? 'NOT_READY'}: ${detail.reason ?? 'provider unavailable'})`,
                  remediation: cap === 'web_search'
                    ? 'Provision and verify the Linux web search provider credential in Desktop before enabling public web search.'
                    : 'Ensure the anonymous HTTP fetch provider is registered and configured on Linux before enabling public link reading.',
                })
              }
            }
          }
        }
      }
    }
    if (seat.connectorGrants !== undefined) {
      if (manifest.manifestVersion < CLOUD_RELEASE_MANIFEST_V5 || isSparseUnsupportedOlderVersion(CLOUD_RELEASE_MANIFEST_V5)) {
        addIssue({
          severity: 'error',
          code: 'UNSUPPORTED_MANIFEST_VERSION',
          seatId: seat.seatId,
          field: 'connectorGrants',
          message: manifest.manifestVersion < CLOUD_RELEASE_MANIFEST_V5
            ? `Seat '${seat.seatId}' declares explicit connectorGrants, which require manifestVersion ${CLOUD_RELEASE_MANIFEST_V5}`
            : `Linux runtime does not advertise Phase D connector support (manifestVersion ${CLOUD_RELEASE_MANIFEST_V5})`,
          remediation: 'Upgrade both Desktop and Linux to support manifest v5 or remove connector grants.',
        })
      } else if (manifest.sourceKind !== 'employee' || seat.role !== 'lead') {
        if (seatRequestsConnectorGrants(seat)) {
          addIssue({
            severity: 'error',
            code: 'OPTIONAL_CAPABILITY_UNSUPPORTED',
            seatId: seat.seatId,
            field: 'connectorGrants',
            message: `Seat '${seat.seatId}' requests Phase D connector grants, which are restricted to single-employee releases`,
            remediation: 'Remove connector grants from standing-team or workflow candidates or publish a single employee instead.',
          })
        }
      } else {
        const resourceMap = connectorReadiness !== undefined
          ? new Map(connectorReadiness.resources.map(res => [res.resourceId, res] as const))
          : undefined
        for (const audience of ['private', 'group'] as const) {
          const seenRes = new Set<string>()
          const grants = seat.connectorGrants[audience].resources
          const restores = seat.connectorGrants.restore?.[audience]?.resources ?? []
          for (const restore of restores) {
            const matchingGrant = grants.find(g => g.resourceId === restore.resourceId)
            if ((restore.readRecord && !matchingGrant?.readRecord) || (restore.updateField && !matchingGrant?.updateField)) {
              addIssue({
                severity: 'error',
                code: 'OPTIONAL_CAPABILITY_UNSUPPORTED',
                seatId: seat.seatId,
                field: `connectorGrants.restore.${audience}`,
                dependency: restore.resourceId,
                message: `Seat '${seat.seatId}' requests restoration of connector grant on '${restore.resourceId}' (${audience}) without enabling the corresponding grant`,
                remediation: 'Enable the matching readRecord/updateField grant when requesting restoration or remove the restore entry.',
              })
            }
          }
          for (const grant of grants) {
            if (seenRes.has(grant.resourceId)) {
              addIssue({
                severity: 'error',
                code: 'OPTIONAL_CAPABILITY_UNSUPPORTED',
                seatId: seat.seatId,
                field: `connectorGrants.${audience}`,
                dependency: grant.resourceId,
                message: `Duplicate connector grant entry for resource '${grant.resourceId}' (${audience})`,
                remediation: 'Declare each enrolled resource at most once per audience.',
              })
              continue
            }
            seenRes.add(grant.resourceId)
            if (!grant.readRecord && !grant.updateField) continue
            if (grant.readRecord && seat.disallowedTools?.includes(FEISHU_BASE_GET_RECORD_TOOL)) {
              addIssue({
                severity: 'error',
                code: 'DISALLOWED_TOOL',
                seatId: seat.seatId,
                field: `connectorGrants.${audience}`,
                dependency: FEISHU_BASE_GET_RECORD_TOOL,
                message: `Seat '${seat.seatId}' requests '${FEISHU_BASE_GET_RECORD_TOOL}' while listing it in disallowedTools`,
                remediation: `Remove '${FEISHU_BASE_GET_RECORD_TOOL}' from disallowedTools or disable readRecord.`,
              })
            }
            if (grant.updateField && seat.disallowedTools?.includes(FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL)) {
              addIssue({
                severity: 'error',
                code: 'DISALLOWED_TOOL',
                seatId: seat.seatId,
                field: `connectorGrants.${audience}`,
                dependency: FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL,
                message: `Seat '${seat.seatId}' requests '${FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL}' while listing it in disallowedTools`,
                remediation: `Remove '${FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL}' from disallowedTools or disable updateField.`,
              })
            }
            if (grant.readRecord && !installedTools.has(FEISHU_BASE_GET_RECORD_TOOL)) {
              addIssue({
                severity: 'error',
                code: 'CONNECTOR_CAPABILITY_NOT_READY',
                seatId: seat.seatId,
                field: `connectorGrants.${audience}`,
                dependency: FEISHU_BASE_GET_RECORD_TOOL,
                message: `Connector tool '${FEISHU_BASE_GET_RECORD_TOOL}' is not registered on the Linux runtime`,
                remediation: 'Upgrade Linux runtime to mount the Phase D Feishu Base connector tools before granting readRecord.',
              })
            }
            if (grant.updateField && !installedTools.has(FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL)) {
              addIssue({
                severity: 'error',
                code: 'CONNECTOR_CAPABILITY_NOT_READY',
                seatId: seat.seatId,
                field: `connectorGrants.${audience}`,
                dependency: FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL,
                message: `Connector tool '${FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL}' is not registered on the Linux runtime`,
                remediation: 'Upgrade Linux runtime to mount the Phase D Feishu Base connector tools before granting updateField.',
              })
            }
            if (resourceMap !== undefined) {
              const enrolled = resourceMap.get(grant.resourceId)
              if (enrolled === undefined || enrolled.status !== 'active') {
                addIssue({
                  severity: 'error',
                  code: 'CONNECTOR_CAPABILITY_NOT_READY',
                  seatId: seat.seatId,
                  field: `connectorGrants.${audience}`,
                  dependency: grant.resourceId,
                  message: `Enrolled connector resource '${grant.resourceId}' is missing or not active on Linux`,
                  remediation: 'Enroll and activate the Feishu Base resource in Desktop Connectors before publishing.',
                })
                continue
              }
              if (enrolled.projectCode !== manifest.projectCode) {
                addIssue({
                  severity: 'error',
                  code: 'PROJECT_NOT_AUTHORIZED',
                  seatId: seat.seatId,
                  field: `connectorGrants.${audience}`,
                  dependency: grant.resourceId,
                  message: `Connector resource '${grant.resourceId}' belongs to project '${enrolled.projectCode}', not '${manifest.projectCode}'`,
                  remediation: 'Select only connector resources enrolled for this release project.',
                })
                continue
              }
              if (grant.readRecord && !enrolled.readEnabled) {
                addIssue({
                  severity: 'error',
                  code: 'CONNECTOR_CAPABILITY_NOT_READY',
                  seatId: seat.seatId,
                  field: `connectorGrants.${audience}`,
                  dependency: grant.resourceId,
                  message: `Connector resource '${grant.resourceId}' does not have read enabled`,
                  remediation: 'Enable read on the enrolled resource or uncheck readRecord on this release.',
                })
              }
              if (grant.updateField && !enrolled.writeEnabled) {
                addIssue({
                  severity: 'error',
                  code: 'CONNECTOR_CAPABILITY_NOT_READY',
                  seatId: seat.seatId,
                  field: `connectorGrants.${audience}`,
                  dependency: grant.resourceId,
                  message: `Connector resource '${grant.resourceId}' does not have write enabled`,
                  remediation: 'Enable write on the enrolled resource or uncheck updateField on this release.',
                })
              }
            }
          }
        }
      }
    }
    if (seat.projectGrants !== undefined) {
      if (manifest.manifestVersion < CLOUD_RELEASE_MANIFEST_V6) {
        addIssue({
          severity: 'error',
          code: 'UNSUPPORTED_MANIFEST_VERSION',
          seatId: seat.seatId,
          field: 'projectGrants',
          message: `Seat '${seat.seatId}' declares explicit projectGrants, which require manifestVersion ${CLOUD_RELEASE_MANIFEST_V6}`,
          remediation: 'Upgrade both Desktop and Linux to support manifest v6 or remove project workspace grants.',
        })
      } else if (!inventory.manifestVersions.includes(CLOUD_RELEASE_MANIFEST_V6)) {
        addIssue({
          severity: 'error',
          code: 'UNSUPPORTED_MANIFEST_VERSION',
          seatId: seat.seatId,
          field: 'projectGrants',
          message: `Linux runtime does not advertise project workspace support (manifestVersion ${CLOUD_RELEASE_MANIFEST_V6})`,
          remediation: 'Upgrade the Linux resident runtime to support manifest v6 before submitting project grants.',
        })
      } else if (manifest.sourceKind === 'workflow') {
        if (seatRequestsProjectGrants(seat)) {
          addIssue({
            severity: 'error',
            code: 'OPTIONAL_CAPABILITY_UNSUPPORTED',
            seatId: seat.seatId,
            field: 'projectGrants',
            message: `Seat '${seat.seatId}' requests project workspace grants on a workflow target, which is unsupported`,
            remediation: 'Remove projectGrants from workflow candidates or publish a single employee / qualified standing team.',
          })
        }
      } else if (
        manifest.sourceKind === 'standing_team'
        && projectReadiness !== undefined
        && !projectReadiness.standingTeamsQualified
      ) {
        addIssue({
          severity: 'error',
          code: 'PROJECT_CAPABILITY_NOT_READY',
          seatId: seat.seatId,
          field: 'projectGrants',
          dependency: 'standing_team',
          message: 'Standing-team project execution is not qualified on this Linux runtime',
          remediation: 'Qualify the Phase C standing-team provisioner on Linux before publishing standing-team project grants.',
        })
      } else {
        if (seat.projectGrants.pinnedAssetDigests !== undefined) {
          for (const assetRelPath of Object.keys(seat.projectGrants.pinnedAssetDigests)) {
            if (!isSafeRelativeReleasePath(assetRelPath)) {
              addIssue({
                severity: 'error',
                code: 'FILE_PATH_INVALID',
                seatId: seat.seatId,
                field: 'projectGrants.pinnedAssetDigests',
                dependency: assetRelPath,
                message: `Pinned project asset path '${assetRelPath}' is not a valid portable relative path`,
                remediation: 'Use normalized vault-relative file paths for pinnedAssetDigests.',
              })
            }
          }
        }
        const readyProjectTools = projectReadiness !== undefined
          ? availableOptionalProjectToolsFromReadiness(projectReadiness)
          : undefined
        const flagEntries: readonly { readonly flag: keyof CloudProjectAudienceGrants; readonly tool: OptionalProjectTool }[] = [
          { flag: 'planQuery', tool: PROJECT_PLAN_QUERY_TOOL },
          { flag: 'planMutate', tool: PROJECT_PLAN_MUTATE_TOOL },
          { flag: 'kbRetrieve', tool: PROJECT_KB_RETRIEVE_TOOL },
          { flag: 'kbRead', tool: PROJECT_KB_READ_TOOL },
          { flag: 'assetPull', tool: PROJECT_ASSET_PULL_TOOL },
          { flag: 'assetPush', tool: PROJECT_ASSET_PUSH_TOOL },
        ]
        for (const audience of ['private', 'group'] as const) {
          const audGrants = seat.projectGrants[audience]
          const audRestores = seat.projectGrants.restore?.[audience]
          for (const { flag, tool } of flagEntries) {
            if (audRestores?.[flag] === true && !audGrants[flag]) {
              addIssue({
                severity: 'error',
                code: 'OPTIONAL_CAPABILITY_UNSUPPORTED',
                seatId: seat.seatId,
                field: `projectGrants.restore.${audience}.${flag}`,
                dependency: tool,
                message: `Seat '${seat.seatId}' requests restoration of ${audience} '${tool}' without enabling projectGrants.${audience}.${flag}`,
                remediation: `Enable projectGrants.${audience}.${flag} when requesting restoration or remove the restore flag.`,
              })
            }
            if (!audGrants[flag]) continue
            if (seat.disallowedTools?.includes(tool)) {
              addIssue({
                severity: 'error',
                code: 'DISALLOWED_TOOL',
                seatId: seat.seatId,
                field: `projectGrants.${audience}.${flag}`,
                dependency: tool,
                message: `Seat '${seat.seatId}' requests project tool '${tool}' while listing it in disallowedTools`,
                remediation: `Remove '${tool}' from disallowedTools or disable projectGrants.${audience}.${flag}.`,
              })
              continue
            }
            if (!installedTools.has(tool)) {
              addIssue({
                severity: 'error',
                code: 'PROJECT_CAPABILITY_NOT_READY',
                seatId: seat.seatId,
                field: `projectGrants.${audience}.${flag}`,
                dependency: tool,
                message: `Project tool '${tool}' is not registered on the Linux runtime`,
                remediation: `Upgrade and mount '${tool}' in the Linux resident profile before requesting it.`,
              })
              continue
            }
            if (readyProjectTools !== undefined && !readyProjectTools.has(tool)) {
              addIssue({
                severity: 'error',
                code: 'PROJECT_CAPABILITY_NOT_READY',
                seatId: seat.seatId,
                field: `projectGrants.${audience}.${flag}`,
                dependency: tool,
                message: `Project capability '${tool}' is not ready on Linux (required plan, vault, headless KB, or confined worker readiness is absent)`,
                remediation: 'Ensure the Linux project hub, confined project worker, and headless octopus-kb provider are installed and qualified.',
              })
            }
          }
        }
      }
    }
  }

  // 5. File manifest, limits, guidelines, audience, and staged payload digest checks.
  const promptOnly = manifest.manifestVersion >= CLOUD_RELEASE_MANIFEST_VERSION && manifest.files.length === 0 && manifest.guidelinesFile === ''
  const { groupReadable, groupDeliveryPolicy } = manifest.desiredAudience
  if ((promptOnly && groupReadable) || (!groupReadable && groupDeliveryPolicy === 'approved_snapshot_to_group')) {
    addIssue({
      severity: 'error',
      code: 'GROUP_READABLE_GUIDELINES_REQUIRED',
      field: 'desiredAudience.groupReadable',
      message: 'Group snapshot publication requires an approved, group-readable guidelines file',
      remediation: 'Select workspace materials for group reading or deliver the detailed response privately.',
    })
  }
  if (!promptOnly && !isSafeRelativeReleasePath(manifest.guidelinesFile)) {
    addIssue({
      severity: 'error',
      code: 'FILE_PATH_INVALID',
      field: 'guidelinesFile',
      dependency: manifest.guidelinesFile,
      message: `Guidelines path '${manifest.guidelinesFile}' is not a valid portable relative file path`,
      remediation: 'Use a relative path inside the workspace (for example, guidelines.md).',
    })
  }

  if (manifest.files.length > inventory.limits.maxFiles) {
    addIssue({
      severity: 'error',
      code: 'FILE_COUNT_EXCEEDED',
      field: 'files',
      message: `Release includes ${manifest.files.length} files, exceeding Linux limit of ${inventory.limits.maxFiles}`,
      remediation: `Reduce the approved release file list to at most ${inventory.limits.maxFiles} files.`,
    })
  }

  const seenPaths = new Set<string>()
  let totalBytes = 0
  let guidelinesEntry: CloudReleaseFileEntry | undefined

  for (const file of manifest.files) {
    if (!isSafeRelativeReleasePath(file.relativePath)) {
      addIssue({
        severity: 'error',
        code: 'FILE_PATH_INVALID',
        field: 'files',
        dependency: file.relativePath,
        message: `File path '${file.relativePath}' escapes or violates portable snapshot path rules`,
        remediation: 'Include only normalized relative paths inside the approved project directory.',
      })
      continue
    }
    if (seenPaths.has(file.relativePath)) {
      addIssue({
        severity: 'error',
        code: 'DUPLICATE_FILE_PATH',
        field: 'files',
        dependency: file.relativePath,
        message: `Duplicate file path '${file.relativePath}' in release manifest`,
        remediation: 'Include each relative path only once.',
      })
      continue
    }
    seenPaths.add(file.relativePath)
    totalBytes += file.bytes
    if (file.relativePath === manifest.guidelinesFile) {
      guidelinesEntry = file
    }
    if (file.bytes > inventory.limits.maxFileBytes) {
      addIssue({
        severity: 'error',
        code: 'FILE_SIZE_EXCEEDED',
        field: 'files',
        dependency: file.relativePath,
        message: `File '${file.relativePath}' (${file.bytes} bytes) exceeds Linux per-file limit (${inventory.limits.maxFileBytes} bytes)`,
        remediation: 'Trim or exclude oversized files from the cloud release snapshot.',
      })
    }

    if (stagedFiles !== undefined) {
      const payload = stagedFiles.get(file.relativePath)
      if (payload === undefined) {
        addIssue({
          severity: 'error',
          code: 'FILE_MISSING_CONTENT',
          field: 'files',
          dependency: file.relativePath,
          message: `Staged upload is missing content for declared file '${file.relativePath}'`,
          remediation: 'Re-upload all files declared in the manifest.',
        })
      } else {
        const actualBytes = payload.byteLength
        const actualSha256 = createHash('sha256').update(payload).digest('hex')
        if (actualBytes !== file.bytes || actualSha256 !== file.sha256) {
          addIssue({
            severity: 'error',
            code: 'FILE_DIGEST_MISMATCH',
            field: 'files',
            dependency: file.relativePath,
            message: `Staged file '${file.relativePath}' failed byte-length or SHA-256 verification`,
            remediation: 'Regenerate the release manifest from current workspace files and retry staging.',
          })
        }
      }
    }
  }

  if (stagedFiles !== undefined) {
    for (const stagedPath of stagedFiles.keys()) {
      if (!seenPaths.has(stagedPath)) {
        addIssue({
          severity: 'error',
          code: 'FILE_PATH_INVALID',
          field: 'files',
          dependency: stagedPath,
          message: `Staged upload contains undeclared file '${stagedPath}'`,
          remediation: 'Upload only files declared in the release manifest.',
        })
      }
    }
  }

  if (totalBytes > inventory.limits.maxTotalBytes) {
    addIssue({
      severity: 'error',
      code: 'TOTAL_BYTES_EXCEEDED',
      field: 'files',
      message: `Total release size (${totalBytes} bytes) exceeds Linux upload limit (${inventory.limits.maxTotalBytes} bytes)`,
      remediation: 'Remove large files so the total release snapshot stays within the Linux upload limit.',
    })
  }

  if (!promptOnly && guidelinesEntry === undefined) {
    addIssue({
      severity: 'error',
      code: 'GUIDELINES_FILE_MISSING',
      field: 'guidelinesFile',
      dependency: manifest.guidelinesFile,
      message: `Required guidelines file '${manifest.guidelinesFile}' is missing from approved release files`,
      remediation: `Include '${manifest.guidelinesFile}' in the selected workspace files before publishing.`,
    })
  } else if (guidelinesEntry !== undefined && groupReadable && !guidelinesEntry.groupReadable) {
    addIssue({
      severity: 'error',
      code: 'GROUP_READABLE_GUIDELINES_REQUIRED',
      field: 'desiredAudience.groupReadable',
      dependency: manifest.guidelinesFile,
      message: `Group-readable releases must mark guidelines file '${manifest.guidelinesFile}' as groupReadable`,
      remediation: `Mark '${manifest.guidelinesFile}' as group-readable or disable group snapshot reads.`,
    })
  }

  if (
    manifest.desiredAudience.groupDeliveryPolicy === 'approved_snapshot_to_group'
    && manifest.desiredAudience.approvers.length === 0
  ) {
    addIssue({
      severity: 'error',
      code: 'APPROVER_REQUIRED_FOR_GROUP_PUBLISH',
      field: 'desiredAudience.approvers',
      message: 'Publishing approved snapshots to a Feishu group requires at least one named approver',
      remediation: 'Add at least one verified approver or switch groupDeliveryPolicy to group_notice_and_dm / dm_only.',
    })
  }

  const hasErrors = issues.some(issue => issue.severity === 'error')
  const seatSummaries = manifest.seats.map((seat) => {
    const count = seatIssueCount.get(seat.seatId) ?? 0
    return {
      seatId: seat.seatId,
      name: seat.name,
      role: seat.role,
      modelRoute: seat.modelRoute,
      modelCredentialRef: seat.modelCredentialRef,
      compatible: count === 0,
      issueCount: count,
    }
  })

  return {
    ok: !hasErrors,
    checkedBy,
    protocolVersion: manifest.protocolVersion,
    manifestDigest: computeCloudReleaseManifestDigest(manifest),
    resolvedDispatchTarget: hasErrors ? null : resolvedDispatchTarget,
    issues,
    seatSummaries,
    includedFiles: manifest.files,
    totalBytes,
  }
}

/** Structural capability policy matching `@deepseek-ai/dsh-experimental-assistant-registry` profiles/seats/teams. */
export interface AuthoredCapabilityPolicyLike {
  readonly allowedTools?: readonly string[] | undefined
  readonly disallowedTools?: readonly string[] | undefined
  readonly allowedPaths?: readonly string[] | undefined
  readonly allowTerminal?: boolean | undefined
  readonly allowSubagents?: boolean | undefined
}

/** Structural authored employee snapshot matching `AssistantProfile` from `assistant-registry`. */
export interface AuthoredEmployeeProfileLike {
  readonly id: string
  readonly name: string
  readonly responsibility: string
  readonly instructions?: string | undefined
  readonly capabilities?: AuthoredCapabilityPolicyLike | undefined
  readonly revision: number
  readonly defaultModel?: CloudModelRoute | undefined
  readonly deletedAt?: number | undefined
  readonly archivedAt?: number | undefined
}

/** Structural authored team seat snapshot matching `TeamSeat` from `assistant-registry`. */
export interface AuthoredTeamSeatLike {
  readonly id: string
  readonly teamId: string
  readonly profileId: string
  readonly role: 'coordinator' | 'teammate'
  readonly name: string
  readonly duty: string
  readonly routeMode?: 'fixed' | 'follow_coordinator' | 'profile' | undefined
  readonly modelOverride?: CloudModelRoute | undefined
  readonly capabilities?: AuthoredCapabilityPolicyLike | undefined
  readonly retiredAt?: number | undefined
}

/** Structural authored standing team snapshot matching `TeamDefinition` from `assistant-registry`. */
export interface AuthoredStandingTeamLike {
  readonly id: string
  readonly name: string
  readonly description?: string | undefined
  readonly coordinatorProfileId: string
  readonly sharedWorkspaceId?: string | undefined
  readonly templateOrigin?: 'blank' | 'document' | 'case' | 'comms' | undefined
  readonly capabilities?: AuthoredCapabilityPolicyLike | undefined
  readonly revision: number
  readonly deletedAt?: number | undefined
  readonly archivedAt?: number | undefined
}

/** Optional per-seat remediation override chosen by the local author during desktop preflight. */
export interface SeatPublishOverride {
  readonly modelRoute?: CloudModelRoute | undefined
  readonly modelCredentialRef?: string | undefined
  readonly stripLocalOnlyCapabilities?: boolean | undefined
  readonly requiredTools?: readonly string[] | undefined
  readonly requiredSkills?: readonly CloudSkillRequirement[] | undefined
}

/** Input to derive a portable cloud release manifest and preflight report from a local authored entity. */
export interface DeriveCloudReleaseInput {
  readonly source:
    | {
      readonly kind: 'employee'
      readonly profile: AuthoredEmployeeProfileLike
    }
    | {
      readonly kind: 'standing_team'
      readonly team: AuthoredStandingTeamLike
      readonly seats: readonly AuthoredTeamSeatLike[]
      readonly profiles: readonly AuthoredEmployeeProfileLike[]
    }
    | {
      readonly kind: 'workflow'
      readonly workflowId: string
      readonly workflowVersion: string
      readonly profile: AuthoredEmployeeProfileLike
    }
  readonly tenantId: string
  readonly projectCode: string
  readonly projectTitle?: string | undefined
  readonly workspaceDir: string
  readonly workspaceId?: string | undefined
  readonly selectedRelativePaths: readonly string[]
  readonly groupReadablePaths?: readonly string[] | undefined
  readonly guidelinesFile: string
  readonly defaultModelRoute: CloudModelRoute
  readonly defaultModelCredentialRef: string
  readonly extraRequiredSkills?: readonly CloudSkillRequirement[] | undefined
  readonly stripLocalOnlyCapabilities?: boolean | undefined
  readonly seatOverrides?: Readonly<Record<string, SeatPublishOverride>> | undefined
  readonly desiredAudience?: Partial<CloudDesiredAudience> | undefined
  /** Explicit optional public web grants for single-employee releases (emits manifest v3 when any grant is enabled). */
  readonly webGrants?: CloudSeatWebGrants | undefined
  /** Optional Phase B toggle granting bounded project-material search and deliverable saving tools to the lead seat. */
  readonly enableProjectMaterialTools?: boolean | undefined
  /** Optional live Linux web provider readiness snapshot used during preflight validation. */
  readonly webReadiness?: CloudWebReadinessSnapshot | undefined
  /** Explicit optional Phase D connector grants for single-employee releases (emits manifest v5 when enabled). */
  readonly connectorGrants?: CloudSeatConnectorGrants | undefined
  /** Optional live Linux Phase D connector readiness snapshot used during preflight validation. */
  readonly connectorReadiness?: CloudPhaseDReadinessSnapshot | undefined
  /** Explicit optional P1 project workspace grants (emits manifest v6 when enabled). */
  readonly projectGrants?: CloudSeatProjectGrants | undefined
  /** Optional live Linux P1 project workspace readiness snapshot used during preflight validation. */
  readonly projectReadiness?: CloudProjectWorkspaceReadinessSnapshot | undefined
  /** Optional qualified declarative workflows advertised by the target Linux runtime. */
  readonly supportedWorkflows?: readonly CloudWorkflowDescriptor[] | undefined
  /** Optional pre-verified immutable file payloads read prior to async network lookups. */
  readonly preVerifiedFiles?: ReadonlyMap<string, Buffer> | undefined
  readonly inventory: LinuxCapabilityInventory
  readonly enforceProvisionedCredentialRefs?: boolean | undefined
}

/** Derived portable release manifest, verified file byte payloads, and desktop preflight report. */
export interface DerivedCloudRelease {
  readonly manifest: CloudReleaseManifest
  readonly files: ReadonlyMap<string, Buffer>
  readonly validation: CloudReleaseValidationReport
  /** In-memory v1 instruction document derived solely from the portable manifest's seats. */
  readonly generatedInstructions?: CloudReleaseFileEntry
  readonly remediatedItems: readonly { readonly seatId: string; readonly removed: string }[]
}

/**
 * Derive an explicit portable cloud release manifest from a real locally authored employee
 * or standing team and preflight it against the portable Linux capability inventory.
 *
 * Reads only the selected approved relative workspace files (rejecting symlinks, absolute paths,
 * and traversal) without copying local absolute paths, local secrets, or conversation history
 * into the manifest.
 *
 * @param input - Local authored entity, workspace selection, overrides, audience intent, and target inventory.
 * @returns Derived manifest, verified file buffers, desktop preflight report, and any applied remediations.
 */
export async function deriveCloudReleaseFromLocalAuthoring(
  input: DeriveCloudReleaseInput,
): Promise<DerivedCloudRelease> {
  const fileIssues: CloudReleaseIssue[] = []
  const files = new Map<string, Buffer>()
  const fileEntries: CloudReleaseFileEntry[] = []
  const groupReadableSet = new Set(input.groupReadablePaths ?? [])

  let canonicalWorkspace: string | undefined
  if (input.selectedRelativePaths.length > 0 && !isAbsolute(input.workspaceDir)) {
    fileIssues.push({
      severity: 'error',
      code: 'LOCAL_PATH_REJECTED',
      field: 'workspaceDir',
      message: 'Selected local workspace directory must be an absolute path',
      remediation: 'Choose an existing local folder owned by this desktop user.',
    })
  } else if (input.selectedRelativePaths.length > 0) {
    try {
      const workspaceStat = await lstat(input.workspaceDir)
      if (workspaceStat.isSymbolicLink() || !workspaceStat.isDirectory()) {
        fileIssues.push({
          severity: 'error',
          code: 'FILE_UNREADABLE',
          field: 'workspaceDir',
          message: 'Selected local workspace must be a real directory, not a symlink or file',
          remediation: 'Select a regular local project folder.',
        })
      } else {
        canonicalWorkspace = await realpath(input.workspaceDir)
      }
    } catch {
      fileIssues.push({
        severity: 'error',
        code: 'FILE_UNREADABLE',
        field: 'workspaceDir',
        message: 'Selected local workspace directory could not be read',
        remediation: 'Verify the workspace folder exists and is readable.',
      })
    }
  }

  const seenSelected = new Set<string>()
  for (const relPath of input.selectedRelativePaths) {
    if (!isSafeRelativeReleasePath(relPath)) {
      fileIssues.push({
        severity: 'error',
        code: 'FILE_PATH_INVALID',
        field: 'files',
        dependency: relPath,
        message: `Selected file '${relPath}' is not a safe portable relative path`,
        remediation: 'Select only relative file paths inside the workspace without .., backslashes, or leading slashes.',
      })
      continue
    }
    if (seenSelected.has(relPath)) {
      fileIssues.push({
        severity: 'error',
        code: 'DUPLICATE_FILE_PATH',
        field: 'files',
        dependency: relPath,
        message: `Selected file '${relPath}' was listed more than once`,
        remediation: 'Remove duplicate file selections.',
      })
      continue
    }
    seenSelected.add(relPath)
    if (input.preVerifiedFiles !== undefined) {
      const preVerified = input.preVerifiedFiles.get(relPath)
      if (preVerified === undefined) {
        fileIssues.push({
          severity: 'error',
          code: 'FILE_UNREADABLE',
          field: 'files',
          dependency: relPath,
          message: `Selected file '${relPath}' is missing from pre-verified upload bytes`,
          remediation: 'Rescan and review the selected workspace files before submitting.',
        })
        continue
      }
      const immutableBuffer = Buffer.from(preVerified)
      if (immutableBuffer.byteLength > input.inventory.limits.maxFileBytes) {
        fileIssues.push({
          severity: 'error',
          code: 'FILE_SIZE_EXCEEDED',
          field: 'files',
          dependency: relPath,
          message: `Selected file '${relPath}' (${immutableBuffer.byteLength} bytes) exceeds limit (${input.inventory.limits.maxFileBytes} bytes)`,
          remediation: 'Trim or exclude oversized files before publishing.',
        })
        continue
      }
      files.set(relPath, immutableBuffer)
      fileEntries.push({
        relativePath: relPath,
        bytes: immutableBuffer.byteLength,
        sha256: createHash('sha256').update(immutableBuffer).digest('hex'),
        groupReadable: groupReadableSet.has(relPath),
      })
      continue
    }
    if (canonicalWorkspace === undefined) continue

    const readResult = await readSafeWorkspaceFile(canonicalWorkspace, relPath, input.inventory.limits.maxFileBytes)
    if (!readResult.ok) {
      fileIssues.push(readResult.issue)
      continue
    }
    files.set(relPath, readResult.buffer)
    fileEntries.push({
      relativePath: relPath,
      bytes: readResult.buffer.byteLength,
      sha256: createHash('sha256').update(readResult.buffer).digest('hex'),
      groupReadable: groupReadableSet.has(relPath),
    })
  }

  const remediatedItems: { readonly seatId: string; readonly removed: string }[] = []
  const seats: CloudReleaseSeat[] = []
  const baseSkills = input.extraRequiredSkills ? [...input.extraRequiredSkills] : []

  const buildSeat = (params: {
    readonly seatId: string
    readonly sourceSeatId?: string | undefined
    readonly sourceProfileId: string
    readonly role: 'lead' | 'seat'
    readonly name: string
    readonly responsibility: string
    readonly prompt: string
    readonly defaultTools: readonly string[]
    readonly authoredTools?: readonly string[] | undefined
    readonly disallowedTools?: readonly string[] | undefined
    readonly allowTerminal?: boolean | undefined
    readonly declaredPaths?: readonly string[] | undefined
    readonly modelRoute: CloudModelRoute
  }): CloudReleaseSeat => {
    const override = input.seatOverrides?.[params.seatId]
    const stripLocal = override?.stripLocalOnlyCapabilities ?? input.stripLocalOnlyCapabilities ?? false

    const rawTools = override?.requiredTools
      ? [...override.requiredTools]
      : params.authoredTools !== undefined
        ? [...params.authoredTools]
        : [...params.defaultTools]
    const rawSkills = override?.requiredSkills ? [...override.requiredSkills] : [...baseSkills]

    const finalTools: string[] = []
    for (const tool of rawTools) {
      if (stripLocal && classifyLocalOnlyCapability(tool) !== undefined) {
        remediatedItems.push({ seatId: params.seatId, removed: `tool:${tool}` })
        continue
      }
      if (!finalTools.includes(tool)) finalTools.push(tool)
    }
    if (input.enableProjectMaterialTools === true && params.role === 'lead') {
      for (const tool of PROJECT_MATERIAL_TOOLS) {
        if (!finalTools.includes(tool)) finalTools.push(tool)
      }
    }
    // V1 interprets an empty required-tools array as the seat ceiling.
    const disallowedTools = finalTools.length === 0 && rawTools.length > 0
      ? params.defaultTools
      : params.disallowedTools

    const finalSkills: CloudSkillRequirement[] = []
    for (const skill of rawSkills) {
      if (stripLocal && classifyLocalOnlyCapability(skill.id) !== undefined) {
        remediatedItems.push({ seatId: params.seatId, removed: `skill:${skill.id}@${skill.version}` })
        continue
      }
      finalSkills.push(skill)
    }

    let allowTerminal = params.allowTerminal
    if (stripLocal && allowTerminal === true) {
      remediatedItems.push({ seatId: params.seatId, removed: 'allowTerminal' })
      allowTerminal = false
    }

    let declaredPaths = params.declaredPaths ? [...params.declaredPaths] : undefined
    if (stripLocal && declaredPaths !== undefined && declaredPaths.length > 0) {
      for (const pathItem of declaredPaths) {
        if (!isSafeRelativeReleasePath(pathItem)) {
          remediatedItems.push({ seatId: params.seatId, removed: `path:${pathItem}` })
        }
      }
      const portablePaths = declaredPaths.filter(isSafeRelativeReleasePath)
      declaredPaths = portablePaths.length > 0 ? portablePaths : undefined
    }

    return {
      seatId: params.seatId,
      ...(params.sourceSeatId !== undefined ? { sourceSeatId: params.sourceSeatId } : {}),
      sourceProfileId: params.sourceProfileId,
      role: params.role,
      name: params.name,
      responsibility: params.responsibility,
      prompt: params.prompt,
      modelRoute: override?.modelRoute ?? params.modelRoute,
      modelCredentialRef: override?.modelCredentialRef ?? input.defaultModelCredentialRef,
      requiredTools: finalTools,
      requiredSkills: finalSkills,
      ...(disallowedTools !== undefined && disallowedTools.length > 0
        ? { disallowedTools: [...disallowedTools] }
        : {}),
      ...(allowTerminal !== undefined ? { allowTerminal } : {}),
      ...(declaredPaths !== undefined && declaredPaths.length > 0 ? { declaredPaths } : {}),
    }
  }

  let dispatchTarget: CloudReleaseDispatchTarget
  let targetMeta: CloudReleaseManifest['target']

  const requestedWebGrants = input.webGrants !== undefined
    ? cloudSeatWebGrantsSchema.parse(input.webGrants)
    : undefined
  const wantsOptionalWebGrants = requestedWebGrants !== undefined && seatRequestsOptionalWebGrants({ webGrants: requestedWebGrants })
  const requestedConnectorGrants = input.connectorGrants !== undefined
    ? cloudSeatConnectorGrantsSchema.parse(input.connectorGrants)
    : undefined
  const wantsConnectorGrants = requestedConnectorGrants !== undefined
    && seatRequestsConnectorGrants({ connectorGrants: requestedConnectorGrants })
  const requestedProjectGrants = input.projectGrants !== undefined
    ? cloudSeatProjectGrantsSchema.parse(input.projectGrants)
    : undefined
  const wantsProjectGrants = requestedProjectGrants !== undefined
    && (seatRequestsProjectGrants({ projectGrants: requestedProjectGrants })
      || (requestedProjectGrants.pinnedAssetDigests !== undefined && Object.keys(requestedProjectGrants.pinnedAssetDigests).length > 0))

  if (input.source.kind === 'employee') {
    const { profile } = input.source
    const authoredTools = profile.capabilities?.allowedTools
    const leadSeat = buildSeat({
      seatId: 'lead',
      sourceProfileId: profile.id,
      role: 'lead',
      name: profile.name,
      responsibility: profile.responsibility,
      prompt: profile.instructions?.trim() || profile.responsibility,
      defaultTools: PRIVATE_PILOT_TOOLS,
      authoredTools,
      disallowedTools: profile.capabilities?.disallowedTools,
      allowTerminal: profile.capabilities?.allowTerminal,
      declaredPaths: profile.capabilities?.allowedPaths,
      modelRoute: profile.defaultModel ?? input.defaultModelRoute,
    })
    seats.push({
      ...leadSeat,
      ...(wantsOptionalWebGrants ? { webGrants: requestedWebGrants } : {}),
      ...(wantsConnectorGrants ? { connectorGrants: requestedConnectorGrants } : {}),
      ...(wantsProjectGrants ? { projectGrants: requestedProjectGrants } : {}),
    })
    dispatchTarget = { kind: 'agent', assistantId: profile.id }
    targetMeta = {
      id: profile.id,
      name: profile.name,
      description: profile.responsibility,
      sourceRevision: profile.revision,
    }
  } else if (input.source.kind === 'workflow') {
    const { profile, workflowId, workflowVersion } = input.source
    const authoredTools = profile.capabilities?.allowedTools
    const leadSeat = buildSeat({
      seatId: 'lead',
      sourceProfileId: profile.id,
      role: 'lead',
      name: profile.name,
      responsibility: profile.responsibility,
      prompt: profile.instructions?.trim() || profile.responsibility,
      defaultTools: PRIVATE_PILOT_TOOLS,
      authoredTools,
      disallowedTools: profile.capabilities?.disallowedTools,
      allowTerminal: profile.capabilities?.allowTerminal,
      declaredPaths: profile.capabilities?.allowedPaths,
      modelRoute: profile.defaultModel ?? input.defaultModelRoute,
    })
    // Never silently drop requested optional grants on workflows; let validation fail loud.
    seats.push({
      ...leadSeat,
      ...(wantsOptionalWebGrants ? { webGrants: requestedWebGrants } : {}),
      ...(wantsConnectorGrants ? { connectorGrants: requestedConnectorGrants } : {}),
      ...(wantsProjectGrants ? { projectGrants: requestedProjectGrants } : {}),
    })
    dispatchTarget = { kind: 'flow', workflowId, workflowVersion }
    targetMeta = {
      id: `${workflowId}@${workflowVersion}`,
      name: profile.name,
      description: profile.responsibility,
      sourceRevision: profile.revision,
    }
  } else {
    const { team, seats: authoredSeats, profiles } = input.source
    const profileMap = new Map(profiles.map(profile => [profile.id, profile]))
    const activeSeats = authoredSeats.filter(seat => seat.retiredAt === undefined)
    const coordSeat = activeSeats.find(seat => seat.role === 'coordinator')
    const coordProfile = profileMap.get(team.coordinatorProfileId)
    const coordModelRoute = coordSeat?.modelOverride ?? coordProfile?.defaultModel ?? input.defaultModelRoute

    const mergeTools = (...policies: (AuthoredCapabilityPolicyLike | undefined)[]): readonly string[] | undefined => {
      const explicit = policies.flatMap(policy => policy?.allowedTools ? [...policy.allowedTools] : [])
      return explicit.length > 0 ? Array.from(new Set(explicit)) : undefined
    }
    const mergePaths = (...policies: (AuthoredCapabilityPolicyLike | undefined)[]): readonly string[] | undefined => {
      const paths = policies.flatMap(policy => policy?.allowedPaths ? [...policy.allowedPaths] : [])
      return paths.length > 0 ? Array.from(new Set(paths)) : undefined
    }
    const mergeTerminal = (...policies: (AuthoredCapabilityPolicyLike | undefined)[]): boolean | undefined => (
      policies.some(policy => policy?.allowTerminal === true) ? true : undefined
    )

    const coordBuiltSeat = buildSeat({
      seatId: 'lead',
      ...(coordSeat !== undefined ? { sourceSeatId: coordSeat.id } : {}),
      sourceProfileId: team.coordinatorProfileId,
      role: 'lead',
      name: coordSeat?.name ?? coordProfile?.name ?? `${team.name} Lead`,
      responsibility: coordSeat?.duty ?? coordProfile?.responsibility ?? team.description ?? team.name,
      prompt: coordProfile?.instructions?.trim() || coordSeat?.duty || team.description || team.name,
      defaultTools: TEAM_LEAD_PILOT_TOOLS,
      authoredTools: mergeTools(team.capabilities, coordSeat?.capabilities, coordProfile?.capabilities),
      disallowedTools: coordSeat?.capabilities?.disallowedTools ?? coordProfile?.capabilities?.disallowedTools,
      allowTerminal: mergeTerminal(team.capabilities, coordSeat?.capabilities, coordProfile?.capabilities),
      declaredPaths: mergePaths(team.capabilities, coordSeat?.capabilities, coordProfile?.capabilities),
      modelRoute: coordModelRoute,
    })
    // Never silently drop requested optional grants on standing teams; let validation fail loud.
    seats.push({
      ...coordBuiltSeat,
      ...(wantsOptionalWebGrants ? { webGrants: requestedWebGrants } : {}),
      ...(wantsConnectorGrants ? { connectorGrants: requestedConnectorGrants } : {}),
      ...(wantsProjectGrants ? { projectGrants: requestedProjectGrants } : {}),
    })

    for (const seat of activeSeats) {
      if (seat.role === 'coordinator') continue
      const memberProfile = profileMap.get(seat.profileId)
      const resolvedModelRoute: CloudModelRoute = seat.routeMode === 'fixed' && seat.modelOverride !== undefined
        ? seat.modelOverride
        : seat.routeMode === 'follow_coordinator'
          ? coordModelRoute
          : seat.modelOverride ?? memberProfile?.defaultModel ?? coordModelRoute

      seats.push(buildSeat({
        seatId: seat.name.trim(),
        sourceSeatId: seat.id,
        sourceProfileId: seat.profileId,
        role: 'seat',
        name: seat.name.trim(),
        responsibility: seat.duty,
        prompt: memberProfile?.instructions?.trim() || seat.duty,
        defaultTools: TEAM_SEAT_PILOT_TOOLS,
        authoredTools: mergeTools(team.capabilities, seat.capabilities, memberProfile?.capabilities),
        disallowedTools: seat.capabilities?.disallowedTools ?? memberProfile?.capabilities?.disallowedTools,
        allowTerminal: mergeTerminal(team.capabilities, seat.capabilities, memberProfile?.capabilities),
        declaredPaths: mergePaths(team.capabilities, seat.capabilities, memberProfile?.capabilities),
        modelRoute: resolvedModelRoute,
      }))
    }

    const rosterId = team.templateOrigin ?? 'custom'
    dispatchTarget = {
      kind: 'standing_team',
      teamId: rosterId,
      workspaceId: input.workspaceId ?? team.sharedWorkspaceId ?? `ws-${input.projectCode}`,
    }
    targetMeta = {
      id: team.id,
      name: team.name,
      ...(team.description !== undefined ? { description: team.description } : {}),
      sourceRevision: team.revision,
      rosterTemplate: rosterId,
    }
  }

  const desiredAudience: CloudDesiredAudience = cloudDesiredAudienceSchema.parse({
    dmMode: input.desiredAudience?.dmMode ?? 'verified_grant_only',
    groupReadable: input.desiredAudience?.groupReadable ?? false,
    groupDeliveryPolicy: input.desiredAudience?.groupDeliveryPolicy ?? 'group_notice_and_dm',
    ...(input.desiredAudience?.desiredGroupLabel !== undefined
      ? { desiredGroupLabel: input.desiredAudience.desiredGroupLabel }
      : {}),
    approvers: input.desiredAudience?.approvers ?? [],
    readers: input.desiredAudience?.readers ?? [],
  })

  const promptOnly = input.selectedRelativePaths.length === 0 && input.guidelinesFile === ''
  const supportsV2 = input.inventory.manifestVersions.includes(CLOUD_RELEASE_MANIFEST_VERSION)
  // Project-enabled candidates ALWAYS emit v6; connector-enabled emit v5; workflow emit v4;
  // web-enabled employee emit v3; baseline keep v1/v2 (never silently dropping targets/grants).
  const version = wantsProjectGrants
    ? CLOUD_RELEASE_MANIFEST_V6
    : wantsConnectorGrants
      ? CLOUD_RELEASE_MANIFEST_V5
      : input.source.kind === 'workflow'
        ? CLOUD_RELEASE_MANIFEST_V4
        : wantsOptionalWebGrants
          ? CLOUD_RELEASE_MANIFEST_V3
          : supportsV2 && (promptOnly || !input.inventory.manifestVersions.includes(1))
            ? CLOUD_RELEASE_MANIFEST_VERSION
            : 1
  let generatedInstructions: CloudReleaseFileEntry | undefined
  if (promptOnly && version === 1) {
    const relativePath = 'octopus-release-instructions.md'
    const contents = Buffer.from([
      `# ${targetMeta.name}`,
      'These published instructions include no local workspace materials. This document is private.',
      ...seats.map(seat => [seat.name, seat.responsibility, seat.prompt].join('\n')),
    ].join('\n\n') + '\n', 'utf8')
    generatedInstructions = {
      relativePath,
      bytes: contents.byteLength,
      sha256: createHash('sha256').update(contents).digest('hex'),
      groupReadable: false,
    }
    files.set(relativePath, contents)
    fileEntries.push(generatedInstructions)
  }
  const manifest: CloudReleaseManifest = cloudReleaseManifestSchema.parse({
    manifestVersion: version,
    protocolVersion: CLOUD_PUBLISH_PROTOCOL_VERSION,
    tenantId: input.tenantId,
    projectCode: input.projectCode,
    ...(input.projectTitle !== undefined ? { projectTitle: input.projectTitle } : {}),
    guidelinesFile: generatedInstructions?.relativePath ?? input.guidelinesFile,
    sourceKind: input.source.kind,
    dispatchTarget,
    target: targetMeta,
    seats,
    files: fileEntries,
    desiredAudience,
  })

  const baseReport = validateCloudReleaseManifest(manifest, {
    checkedBy: 'desktop-preflight',
    inventory: input.inventory,
    stagedFiles: files,
    ...(input.webReadiness !== undefined ? { webReadiness: input.webReadiness } : {}),
    ...(input.connectorReadiness !== undefined ? { connectorReadiness: input.connectorReadiness } : {}),
    ...(input.projectReadiness !== undefined ? { projectReadiness: input.projectReadiness } : {}),
    ...(input.supportedWorkflows !== undefined ? { supportedWorkflows: input.supportedWorkflows } : {}),
    enforceTenantMatch: true,
    enforceProjectGrant: true,
    enforceProvisionedCredentialRefs: input.enforceProvisionedCredentialRefs ?? true,
  })

  const mergedIssues = [...fileIssues, ...baseReport.issues]
  const ok = !mergedIssues.some(issue => issue.severity === 'error')
  const validation: CloudReleaseValidationReport = {
    ...baseReport,
    ok,
    resolvedDispatchTarget: ok ? baseReport.resolvedDispatchTarget : null,
    issues: mergedIssues,
  }

  return {
    manifest,
    files,
    validation,
    ...(generatedInstructions !== undefined ? { generatedInstructions } : {}),
    remediatedItems,
  }
}

async function readSafeWorkspaceFile(
  canonicalWorkspace: string,
  relPath: string,
  maxFileBytes: number,
): Promise<
  | { readonly ok: true; readonly buffer: Buffer }
  | { readonly ok: false; readonly issue: CloudReleaseIssue }
> {
  const segments = relPath.split('/')
  let cursor = canonicalWorkspace
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]
    if (segment === undefined) continue
    cursor = join(cursor, segment)
    try {
      const info = await lstat(cursor)
      if (info.isSymbolicLink()) {
        return {
          ok: false,
          issue: {
            severity: 'error',
            code: 'FILE_SYMLINK_REJECTED',
            field: 'files',
            dependency: relPath,
            message: `Selected path '${relPath}' traverses or targets a symbolic link, which is forbidden in portable snapshots`,
            remediation: 'Copy the file directly into the project folder instead of using a symlink.',
          },
        }
      }
      if (i === segments.length - 1) {
        if (!info.isFile()) {
          return {
            ok: false,
            issue: {
              severity: 'error',
              code: 'FILE_UNREADABLE',
              field: 'files',
              dependency: relPath,
              message: `Selected path '${relPath}' is not a regular file`,
              remediation: 'Select regular files rather than directories or special files.',
            },
          }
        }
        if (info.size > maxFileBytes) {
          return {
            ok: false,
            issue: {
              severity: 'error',
              code: 'FILE_SIZE_EXCEEDED',
              field: 'files',
              dependency: relPath,
              message: `Selected file '${relPath}' (${info.size} bytes) exceeds limit (${maxFileBytes} bytes)`,
              remediation: 'Trim or exclude oversized files before publishing.',
            },
          }
        }
      }
    } catch {
      return {
        ok: false,
        issue: {
          severity: 'error',
          code: 'FILE_UNREADABLE',
          field: 'files',
          dependency: relPath,
          message: `Selected file '${relPath}' does not exist or cannot be read`,
          remediation: 'Verify the relative path exists inside the chosen workspace folder.',
        },
      }
    }
  }

  try {
    const resolvedFile = await realpath(cursor)
    const rel = relative(canonicalWorkspace, resolvedFile)
    if (rel === '' || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) {
      return {
        ok: false,
        issue: {
          severity: 'error',
          code: 'FILE_PATH_INVALID',
          field: 'files',
          dependency: relPath,
          message: `Selected file '${relPath}' resolves outside the workspace root`,
          remediation: 'Select files stored directly inside the chosen workspace directory.',
        },
      }
    }
    const buffer = await readFile(resolvedFile)
    if (buffer.byteLength > maxFileBytes) {
      return {
        ok: false,
        issue: {
          severity: 'error',
          code: 'FILE_SIZE_EXCEEDED',
          field: 'files',
          dependency: relPath,
          message: `Selected file '${relPath}' (${buffer.byteLength} bytes) exceeds limit (${maxFileBytes} bytes)`,
          remediation: 'Trim or exclude oversized files before publishing.',
        },
      }
    }
    return { ok: true, buffer }
  } catch {
    return {
      ok: false,
      issue: {
        severity: 'error',
        code: 'FILE_UNREADABLE',
        field: 'files',
        dependency: relPath,
        message: `Selected file '${relPath}' could not be read`,
        remediation: 'Verify file permissions and retry preflight.',
      },
    }
  }
}

/**
 * Convert a validated `CloudReleaseDispatchTarget` to a resident runtime `DispatchTarget`.
 *
 * @param target - Validated release dispatch target.
 * @returns Equivalent runtime `DispatchTarget`.
 */
export function toRuntimeDispatchTarget(target: CloudReleaseDispatchTarget): DispatchTarget {
  switch (target.kind) {
    case 'agent':
      return { kind: 'agent', assistantId: target.assistantId }
    case 'standing_team':
      return { kind: 'standing_team', teamId: target.teamId, workspaceId: target.workspaceId }
    case 'flow':
      return { kind: 'flow', workflowId: target.workflowId, workflowVersion: target.workflowVersion }
  }
}

/**
 * Extract the verified Feishu person identity from a desired-audience person entry.
 *
 * @param person - Audience person entry.
 * @returns `VerifiedPerson` compatible with `TaskAuthority` and `GroupDmRouter`.
 */
export function toVerifiedAudiencePerson(person: CloudAudiencePerson): VerifiedPerson {
  return {
    provider: person.provider,
    appId: person.appId,
    tenantId: person.tenantId,
    family: person.family,
    value: person.value,
  }
}

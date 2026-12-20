/**
 * Phase D institution-authorized business connector service and durable storage domain
 * (`im_cloud_connectors`, schema v1).
 *
 * Implements strictly two reviewed named operations on an institution-enrolled Feishu Base
 * test resource behind a typed provider seam:
 * 1. `feishu_base_get_record` — read one configured test record with a strict field projection
 *    and record a typed `ConnectorRecordRef` on the task for delivery-time re-verification.
 * 2. `feishu_base_prepare_record_update` / approved execution — preview target and single-field
 *    plain-text change, persist durable intent, bind immutable approval to exact actor, operation,
 *    target, field, value, and audience, recheck live authorization and freshness immediately
 *    before dispatch, settle confirmed writes, and hold indeterminate writes for explicit
 *    operator reconciliation when the provider lacks idempotency.
 *
 * Stored in its own dedicated SQLite domain (`im_cloud_connectors`, schema v1) beside
 * `im_cloud_deployment` (v5) so Phase A–C schemas and rollback recovery stay untouched.
 * Never persists raw credentials or tokens into SQLite, manifests, rendered state, or audit logs.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/cloud-connector-service
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { defineDomain, domainTable, type Domain, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import type { CloudDeploymentStore } from './cloud-deployment-store.ts'
import { verifyDeviceKeySignature } from './cloud-org-schema.ts'
import {
  ConnectorCredentialError,
  FeishuBaseCredentialStore,
  redactConnectorSecrets,
  type BindConnectorGatewayCredentialInput,
  type BindDelegatedFeishuUserTokenInput,
  type RedactedDelegatedCredentialStatus,
  type RedactedGatewayCredentialStatus,
} from './feishu-base-credentials.ts'
import {
  FEISHU_BASE_PROVIDER_CAPABILITIES,
  FeishuBaseProvider,
  feishuBaseFieldBindingSchema,
  feishuBaseWritableFieldSchema,
  MAX_FEISHU_BASE_TEXT_VALUE_CHARS,
  type FeishuBaseFieldBinding,
  type FeishuBaseProviderAuth,
  type FeishuBaseWritableField,
} from './feishu-base-provider.ts'
import { personKey } from './person-identity.ts'
import {
  FEISHU_BASE_GET_RECORD_TOOL,
  FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL,
  OPTIONAL_CONNECTOR_TOOLS,
} from './task-tool-gate.ts'
import {
  CONNECTOR_OPERATIONS,
  connectorAuthModeSchema,
  connectorCapabilityDisableStateSchema,
  connectorOperationSchema,
  optionalConnectorToolSchema,
  resolveEffectiveSeatCapabilities,
  type ConnectorAuthMode,
  type ConnectorCapabilityDisableState,
  type ConnectorOperation,
  type OptionalConnectorTool,
} from './cloud-release.ts'

export {
  CONNECTOR_OPERATIONS,
  FEISHU_BASE_GET_RECORD_TOOL,
  FEISHU_BASE_PREPARE_RECORD_UPDATE_TOOL,
  OPTIONAL_CONNECTOR_TOOLS,
  connectorAuthModeSchema,
  connectorCapabilityDisableStateSchema,
  connectorOperationSchema,
  optionalConnectorToolSchema,
  type ConnectorAuthMode,
  type ConnectorCapabilityDisableState,
  type ConnectorOperation,
  type OptionalConnectorTool,
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const RAW_SECRET_META_PATTERNS: readonly RegExp[] = [
  /^Bearer\s+/i,
  /^sk-[A-Za-z0-9_-]{8,}$/,
  /^u-[A-Za-z0-9._~+/=-]{8,}$/,
  /^t-[A-Za-z0-9._~+/=-]{8,}$/,
  /(?:api[_-]?key|app[_-]?secret|access[_-]?token|bearer[_-]?token|password)\s*[:=]/i,
]

/** SQLite storage domain name for Phase D institution-authorized connectors. */
export const CLOUD_CONNECTORS_DOMAIN_NAME = 'im_cloud_connectors'

/** Monotonic schema version for `im_cloud_connectors`. */
export const CLOUD_CONNECTORS_SCHEMA_VERSION = 1

/** Lifecycle states for one durable controlled business write intent. */
export const cloudConnectorWriteStateSchema = z.enum([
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

/** Lifecycle state of a durable business write intent. */
export type CloudConnectorWriteState = z.infer<typeof cloudConnectorWriteStateSchema>

/** Reconciliation outcomes permitted for an indeterminate (`uncertain`) non-idempotent write. */
export const cloudConnectorReconcileOutcomeSchema = z.enum([
  'confirmed_applied',
  'confirmed_not_applied_cancel',
  'confirmed_not_applied_retry',
])

/** Operator reconciliation outcome for an uncertain write. */
export type CloudConnectorReconcileOutcome = z.infer<typeof cloudConnectorReconcileOutcomeSchema>

/** Default TTL in milliseconds for an unapproved prepared write intent (15 minutes). */
export const DEFAULT_CONNECTOR_PREPARE_TTL_MS = 15 * 60_000

/** Default TTL in milliseconds for an approved write waiting for dispatch (10 minutes). */
export const DEFAULT_CONNECTOR_APPROVAL_TTL_MS = 10 * 60_000

/** Default TTL in milliseconds for a single-use action-proof approval challenge (5 minutes). */
export const DEFAULT_CONNECTOR_CHALLENGE_TTL_MS = 5 * 60_000

/** Durable enrolled Feishu Base resource configuration (strictly non-secret; credentials live in protected storage). */
export const cloudConnectorResourceSchema = z.object({
  resourceId: z.string().trim().min(1).max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
  connectorKind: z.literal('feishu_base'),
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
  gatewayUrl: z.url().max(2048).nullable().default(null),
  verifyFieldSchema: z.boolean().default(true),
  status: z.enum(['active', 'disabled', 'revoked']),
  readEnabled: z.boolean(),
  writeEnabled: z.boolean(),
  allowedApproverMemberIds: z.array(z.string().trim().min(1).max(128)).min(1).max(64),
  createdByMemberId: z.string().trim().min(1).max(128),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable().default(null),
  revokedByMemberId: z.string().trim().min(1).max(128).nullable().default(null),
  revocationSeq: z.number().int().nonnegative().nullable().default(null),
}).strict()

/** Durable enrolled connector resource record. */
export type CloudConnectorResourceRecord = z.infer<typeof cloudConnectorResourceSchema>

/** Preview captured when a controlled single-field write is prepared. */
export const cloudConnectorWritePreviewSchema = z.object({
  projectedFields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).nullable(),
  currentFieldValue: z.string().nullable(),
  proposedFieldValue: z.string(),
  previewReadStatus: z.enum(['captured', 'write_only_no_read_preview', 'read_unavailable']),
  recordDigest: z.string().regex(SHA256_HEX_RE).nullable(),
  previewedAt: z.iso.datetime(),
}).strict()

/** Preview metadata attached to a prepared write intent. */
export type CloudConnectorWritePreview = z.infer<typeof cloudConnectorWritePreviewSchema>

/** Immutable approval record bound to exact actor, operation, target, field, value, and audience. */
export const cloudConnectorWriteApprovalSchema = z.object({
  decision: z.literal('approve'),
  bindingDigest: z.string().regex(SHA256_HEX_RE),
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
  proposedValueSha256: z.string().regex(SHA256_HEX_RE),
  audience: z.enum(['private', 'group']),
  approvedByMemberId: z.string().min(1),
  approvedByPersonKey: z.string().min(1),
  approvedByDeviceId: z.string().min(1),
  surface: z.literal('desktop_broker'),
  approvedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
}).strict()

/** Immutable approval record attached to an approved write intent. */
export type CloudConnectorWriteApprovalRecord = z.infer<typeof cloudConnectorWriteApprovalSchema>

/** Durable operator reconciliation record for an uncertain write outcome. */
export const cloudConnectorWriteReconciliationSchema = z.object({
  outcome: cloudConnectorReconcileOutcomeSchema,
  reconciledByMemberId: z.string().min(1),
  reconciledByPersonKey: z.string().min(1),
  reconciledByDeviceId: z.string().min(1),
  reconciledAt: z.iso.datetime(),
  reason: z.string().min(1).max(512),
  observedValueSha256: z.string().regex(SHA256_HEX_RE).nullable(),
}).strict()

/** Durable operator reconciliation record. */
export type CloudConnectorWriteReconciliationRecord = z.infer<typeof cloudConnectorWriteReconciliationSchema>

/** Durable controlled business write intent covering preparation, approval, dispatch, settlement, and reconciliation. */
export const cloudConnectorWriteRecordSchema = z.object({
  writeId: z.uuid(),
  clientRequestId: z.string().min(1).max(128),
  bindingDigest: z.string().regex(SHA256_HEX_RE),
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
  proposedValue: z.string().max(MAX_FEISHU_BASE_TEXT_VALUE_CHARS),
  proposedValueSha256: z.string().regex(SHA256_HEX_RE),
  reason: z.string().max(512).nullable(),
  taskId: z.string().min(1).nullable(),
  deliveryKey: z.string().min(1).nullable(),
  revisionId: z.string().min(1).nullable(),
  generation: z.number().int().nonnegative().nullable(),
  employeeId: z.string().min(1).nullable(),
  audience: z.enum(['private', 'group']),
  requesterMemberId: z.string().min(1),
  requesterPersonKey: z.string().min(1),
  requesterFeishuOpenId: z.string().min(1),
  preview: cloudConnectorWritePreviewSchema,
  state: cloudConnectorWriteStateSchema,
  expiresAt: z.iso.datetime(),
  approval: cloudConnectorWriteApprovalSchema.nullable(),
  rejectedByMemberId: z.string().min(1).nullable(),
  rejectedAt: z.iso.datetime().nullable(),
  decisionReason: z.string().max(512).nullable(),
  providerSupportsIdempotency: z.literal(false),
  dispatchAttemptCount: z.number().int().nonnegative(),
  lastDispatchId: z.string().min(1).nullable(),
  dispatchedAt: z.iso.datetime().nullable(),
  settledAt: z.iso.datetime().nullable(),
  observedWrittenValue: z.string().max(MAX_FEISHU_BASE_TEXT_VALUE_CHARS).nullable(),
  providerRequestId: z.string().min(1).nullable(),
  lastErrorCode: z.string().min(1).nullable(),
  lastErrorMessage: z.string().max(512).nullable(),
  reconciliation: cloudConnectorWriteReconciliationSchema.nullable(),
  reconciledRetryCount: z.number().int().nonnegative().default(0),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
}).strict()

/**
 * Parse a structured task/turn connector citation of the form `connector:<resourceId>:<recordId>`.
 *
 * @param ref - Candidate `sourceRefs` string.
 * @returns Parsed `{ resourceId, recordId }`, or null when the string is not a connector ref.
 */
export function parseConnectorSourceRef(ref: string): { readonly resourceId: string; readonly recordId: string } | null {
  if (!ref.startsWith('connector:')) return null
  const rest = ref.slice('connector:'.length)
  const sep = rest.indexOf(':')
  if (sep <= 0 || sep >= rest.length - 1) return null
  const resourceId = rest.slice(0, sep).trim()
  const recordId = rest.slice(sep + 1).trim()
  if (resourceId.length === 0 || recordId.length === 0 || recordId.includes(':')) return null
  return { resourceId, recordId }
}

/** Durable controlled business write record. */
export type CloudConnectorWriteRecord = z.infer<typeof cloudConnectorWriteRecordSchema>

/** Typed structured record reference persisted whenever a task retrieves a Feishu Base record. */
export const cloudTaskConnectorRecordRefSchema = z.object({
  refId: z.string().min(1),
  deliveryKey: z.string().min(1),
  taskId: z.string().min(1),
  revisionId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  employeeId: z.string().min(1),
  projectCode: z.string().min(1),
  resourceId: z.string().min(1),
  connectorKind: z.literal('feishu_base'),
  feishuAppId: z.string().min(1),
  feishuTenantKey: z.string().min(1),
  appToken: z.string().min(1),
  tableId: z.string().min(1),
  recordId: z.string().min(1),
  projectedFieldIds: z.array(z.string().min(1)).min(1),
  projectedFieldNames: z.array(z.string().min(1)).min(1),
  retrievedByMemberId: z.string().min(1),
  retrievedByPersonKey: z.string().min(1),
  retrievedAt: z.iso.datetime(),
  recordDigest: z.string().regex(SHA256_HEX_RE),
}).strict()

/** Typed connector record reference bound to a task and checked at delivery. */
export type CloudTaskConnectorRecordRef = z.infer<typeof cloudTaskConnectorRecordRefSchema>

/** Redacted administrative audit entry for connector lifecycle, reads, writes, and delivery rechecks. */
export const cloudConnectorAuditEntrySchema = z.object({
  seq: z.number().int().positive(),
  tenantId: z.string().min(1),
  projectCode: z.string().min(1),
  resourceId: z.string().min(1),
  employeeId: z.string().min(1).nullable(),
  revisionId: z.string().min(1).nullable(),
  generation: z.number().int().nonnegative().nullable(),
  taskId: z.string().min(1).nullable(),
  deliveryKey: z.string().min(1).nullable(),
  writeId: z.string().min(1).nullable(),
  actorMemberId: z.string().min(1).nullable(),
  actorPersonKey: z.string().min(1).nullable(),
  operation: z.enum([
    'enroll_resource',
    'revoke_resource',
    'disable_capability',
    'bind_credential',
    'revoke_credential',
    'read_record',
    'prepare_write',
    'approve_write',
    'reject_write',
    'execute_write',
    'reconcile_write',
    'recover_interrupted',
    'delivery_recheck',
  ]),
  audience: z.enum(['private', 'group']).nullable(),
  outcome: z.enum([
    'allowed',
    'denied',
    'prepared',
    'approved',
    'rejected',
    'submitted',
    'settled',
    'uncertain',
    'failed',
    'suppressed',
    'reconciled',
    'expired',
  ]),
  reasonCode: z.string().min(1).nullable(),
  at: z.iso.datetime(),
}).strict()

/** Redacted connector audit record (omits field values, proposed text, prompts, and credentials). */
export type CloudConnectorAuditEntry = z.infer<typeof cloudConnectorAuditEntrySchema>

const connectorMetaSchema = z.object({
  connectorAuthSeq: z.number().int().nonnegative(),
  auditSeq: z.number().int().nonnegative(),
}).strict()

const disableOperationReceiptSchema = z.object({
  operationId: z.string().min(1),
  employeeId: z.string().min(1),
  resourceId: z.string().min(1),
  operation: connectorOperationSchema,
  audience: z.enum(['private', 'group']),
  disabledAtSeq: z.number().int().positive(),
  recordedAt: z.iso.datetime(),
}).strict()

const connectorActionChallengeSchema = z.object({
  challengeId: z.uuid(),
  writeId: z.uuid(),
  action: z.enum(['approve', 'reject', 'reconcile']),
  bindingDigest: z.string().regex(SHA256_HEX_RE),
  deviceId: z.string().min(1),
  memberId: z.string().min(1),
  nonce: z.string().min(1),
  canonicalMessage: z.string().min(1),
  expiresAt: z.iso.datetime(),
  consumedAt: z.iso.datetime().nullable(),
}).strict()

const connectorRevisionApprovalSchema = z.object({
  revisionId: z.string().min(1),
  approvedAtConnectorSeq: z.number().int().positive(),
  recordedAt: z.iso.datetime(),
}).strict()

/** Versioned storage domain specification for `im_cloud_connectors`. */
export const cloudConnectorsDomainSpec = defineDomain({
  name: CLOUD_CONNECTORS_DOMAIN_NAME,
  version: CLOUD_CONNECTORS_SCHEMA_VERSION,
  tables: {
    meta: domainTable<string, z.infer<typeof connectorMetaSchema>>(connectorMetaSchema),
    resources: domainTable<string, CloudConnectorResourceRecord>(cloudConnectorResourceSchema),
    capability_disables: domainTable<string, ConnectorCapabilityDisableState>(connectorCapabilityDisableStateSchema),
    disable_ops: domainTable<string, z.infer<typeof disableOperationReceiptSchema>>(disableOperationReceiptSchema),
    revision_approvals: domainTable<string, z.infer<typeof connectorRevisionApprovalSchema>>(connectorRevisionApprovalSchema),
    write_intents: domainTable<string, CloudConnectorWriteRecord>(cloudConnectorWriteRecordSchema),
    action_challenges: domainTable<string, z.infer<typeof connectorActionChallengeSchema>>(connectorActionChallengeSchema),
    task_record_refs: domainTable<string, CloudTaskConnectorRecordRef>(cloudTaskConnectorRecordRefSchema),
    audit_log: domainTable<string, CloudConnectorAuditEntry>(cloudConnectorAuditEntrySchema),
  },
})

/** Closed error code thrown by {@link CloudConnectorService}. */
export type CloudConnectorErrorCode =
  | 'RESOURCE_NOT_FOUND'
  | 'RESOURCE_REVOKED'
  | 'RESOURCE_INVALID'
  | 'READ_NOT_ENABLED'
  | 'WRITE_NOT_ENABLED'
  | 'CAPABILITY_NOT_GRANTED'
  | 'CAPABILITY_DISABLED'
  | 'REVISION_REVOKED'
  | 'UNAUTHORIZED_MEMBER'
  | 'MISSING_VERIFIED_FEISHU_BINDING'
  | 'NOT_DESIGNATED_APPROVER'
  | 'APP_TOKEN_FORBIDDEN'
  | 'CREDENTIAL_MISSING'
  | 'CREDENTIAL_EXPIRED'
  | 'CREDENTIAL_INVALID'
  | 'CREDENTIAL_SCOPE_INSUFFICIENT'
  | 'CREDENTIAL_IDENTITY_MISMATCH'
  | 'WRITE_NOT_FOUND'
  | 'WRITE_EXPIRED'
  | 'APPROVAL_EXPIRED'
  | 'WRITE_DUPLICATE_CONFLICT'
  | 'BINDING_MISMATCH'
  | 'INVALID_STATE_TRANSITION'
  | 'OPERATOR_RECONCILIATION_REQUIRED'
  | 'RECONCILE_RETRY_DENIED'
  | 'PROOF_REQUIRED'
  | 'PROOF_INVALID'
  | 'PROOF_EXPIRED'
  | 'PROOF_REPLAYED'
  | 'SEQUENCE_CONFLICT'
  | 'PROVIDER_DENIED'
  | 'PROVIDER_UNAVAILABLE'
  | 'VALUE_INVALID'

/** Typed error thrown by {@link CloudConnectorService} with HTTP status mapping. */
export class CloudConnectorError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: CloudConnectorErrorCode,
    message: string,
  ) {
    super(redactConnectorSecrets(message))
    this.name = 'CloudConnectorError'
  }
}

/** Input payload for enrolling or updating an institution-authorized Feishu Base resource. */
export interface EnrollFeishuBaseResourceInput {
  readonly resourceId: string
  readonly label: string
  readonly projectCode: string
  readonly feishuAppId: string
  readonly feishuTenantKey: string
  readonly appToken: string
  readonly tableId: string
  readonly recordId: string
  readonly readProjectionFields: readonly FeishuBaseFieldBinding[]
  readonly writableField: FeishuBaseWritableField
  readonly authMode: ConnectorAuthMode
  readonly gatewayUrl?: string | null | undefined
  readonly verifyFieldSchema?: boolean | undefined
  readonly readEnabled: boolean
  readonly writeEnabled: boolean
  readonly allowedApproverMemberIds: readonly string[]
}

/** Task execution context supplied when a model tool invokes a named connector operation. */
export interface ConnectorTaskExecutionContext {
  readonly deliveryKey: string
  readonly taskId: string
  readonly revisionId: string
  readonly generation: number
  readonly employeeId: string
  readonly projectCode: string
  readonly audience: 'private' | 'group'
  readonly memberId: string
  readonly personKey: string
}

/** Recipient descriptor verified during final delivery readability checks. */
export interface DeliveryRecipientDescriptor {
  readonly memberId: string | null
  readonly personKey: string
  readonly feishuOpenId?: string | null | undefined
}

/** Result of checking all structured record references attached to a task prior to final delivery. */
export type DeliveryRecordRefsVerdict =
  | { readonly allowed: true; readonly checkedRefs: number }
  | { readonly allowed: false; readonly code: string; readonly reason: string; readonly checkedRefs: number }

/** Signed action proof returned by Desktop's native confirmation flow for connector write decisions. */
export interface ConnectorActionProof {
  readonly deviceId: string
  readonly challengeId: string
  readonly signatureBase64: string
}

/** Deterministic runtime/test hooks for inspecting or interrupting write dispatch stages. */
export interface CloudConnectorServiceHooks {
  readonly onBeforeProviderUpdate?: ((record: CloudConnectorWriteRecord) => Promise<void> | void) | undefined
  readonly onAfterProviderUpdateBeforeSettle?: ((record: CloudConnectorWriteRecord) => Promise<void> | void) | undefined
}

/** Options configuring {@link CloudConnectorService}. */
export interface CloudConnectorServiceOptions {
  readonly deploymentStore: CloudDeploymentStore
  readonly credentialStore: FeishuBaseCredentialStore
  readonly provider: FeishuBaseProvider
  readonly now?: (() => number) | undefined
  readonly prepareTtlMs?: number | undefined
  readonly approvalTtlMs?: number | undefined
  readonly challengeTtlMs?: number | undefined
  readonly hooks?: CloudConnectorServiceHooks | undefined
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function assertNoEmbeddedSecret(field: string, value: string): void {
  const trimmed = value.trim()
  for (const pattern of RAW_SECRET_META_PATTERNS) {
    if (pattern.test(trimmed)) {
      throw new CloudConnectorError(
        400,
        'RESOURCE_INVALID',
        `Field '${field}' must not contain raw secret or credential material`,
      )
    }
  }
}

/**
 * Compute the canonical immutable SHA-256 binding digest tying one business write intent
 * to its exact actor, operation, target resource, app/tenant scope, field, value, task, and audience.
 *
 * @param params - Immutable write coordinates and proposed value digest.
 * @returns Lowercase 64-character SHA-256 hex digest.
 */
export function computeConnectorWriteBindingDigest(params: {
  readonly tenantId: string
  readonly projectCode: string
  readonly resourceId: string
  readonly operation: 'feishu_base_record_update'
  readonly feishuAppId: string
  readonly feishuTenantKey: string
  readonly appToken: string
  readonly tableId: string
  readonly recordId: string
  readonly fieldId: string
  readonly fieldName: string
  readonly proposedValueSha256: string
  readonly taskId: string | null
  readonly deliveryKey: string | null
  readonly revisionId: string | null
  readonly generation: number | null
  readonly employeeId: string | null
  readonly audience: 'private' | 'group'
  readonly requesterMemberId: string
  readonly requesterPersonKey: string
}): string {
  return sha256Hex(JSON.stringify({
    v: 1,
    tenantId: params.tenantId,
    projectCode: params.projectCode,
    resourceId: params.resourceId,
    operation: params.operation,
    feishuAppId: params.feishuAppId,
    feishuTenantKey: params.feishuTenantKey,
    appToken: params.appToken,
    tableId: params.tableId,
    recordId: params.recordId,
    fieldId: params.fieldId,
    fieldName: params.fieldName,
    proposedValueSha256: params.proposedValueSha256,
    taskId: params.taskId,
    deliveryKey: params.deliveryKey,
    revisionId: params.revisionId,
    generation: params.generation,
    employeeId: params.employeeId,
    audience: params.audience,
    requesterMemberId: params.requesterMemberId,
    requesterPersonKey: params.requesterPersonKey,
  }))
}

/**
 * Build the canonical `capability_disables` storage key shared by live authorization,
 * idempotent disablement replay, and rollback/re-upgrade carry-forward recovery.
 *
 * @param employeeId - Published employee identifier.
 * @param resourceId - Enrolled connector resource identifier.
 * @param operation - Named connector operation (`read_record` or `update_field`).
 * @param audience - Target audience scope (`private` or `group`).
 * @returns Canonical double-colon composite key.
 */
export function connectorCapabilityDisableKey(
  employeeId: string,
  resourceId: string,
  operation: ConnectorOperation,
  audience: 'private' | 'group',
): string {
  return `${employeeId}::${resourceId}::${operation}::${audience}`
}

function resourceReadBindingFingerprint(resource: CloudConnectorResourceRecord): string {
  return JSON.stringify({
    projectCode: resource.projectCode,
    feishuAppId: resource.feishuAppId,
    feishuTenantKey: resource.feishuTenantKey,
    appToken: resource.appToken,
    tableId: resource.tableId,
    recordId: resource.recordId,
    authMode: resource.authMode,
    gatewayUrl: resource.gatewayUrl,
    readProjectionFields: resource.readProjectionFields,
  })
}

function resourceWriteBindingFingerprint(resource: CloudConnectorResourceRecord): string {
  return JSON.stringify({
    projectCode: resource.projectCode,
    feishuAppId: resource.feishuAppId,
    feishuTenantKey: resource.feishuTenantKey,
    appToken: resource.appToken,
    tableId: resource.tableId,
    recordId: resource.recordId,
    authMode: resource.authMode,
    gatewayUrl: resource.gatewayUrl,
    writableField: resource.writableField,
  })
}

function resourceWriteTargetFingerprint(resource: CloudConnectorResourceRecord): string {
  return JSON.stringify({
    projectCode: resource.projectCode,
    feishuAppId: resource.feishuAppId,
    feishuTenantKey: resource.feishuTenantKey,
    appToken: resource.appToken,
    tableId: resource.tableId,
    recordId: resource.recordId,
    fieldId: resource.writableField.fieldId,
    fieldName: resource.writableField.fieldName,
    fieldType: resource.writableField.fieldType,
  })
}

function writeRecordTargetFingerprint(record: CloudConnectorWriteRecord): string {
  return JSON.stringify({
    projectCode: record.projectCode,
    feishuAppId: record.feishuAppId,
    feishuTenantKey: record.feishuTenantKey,
    appToken: record.appToken,
    tableId: record.tableId,
    recordId: record.recordId,
    fieldId: record.fieldId,
    fieldName: record.fieldName,
    fieldType: 'text',
  })
}

function providerAuthFingerprint(auth: FeishuBaseProviderAuth): string {
  return sha256Hex(JSON.stringify(auth))
}

/**
 * Durable Phase D connector service managing enrolled Feishu Base resources, live capability
 * disablement, strict read projections, immutable write approvals, single-flight non-idempotent
 * write settlement, interruption recovery, operator reconciliation, and delivery-time record
 * reference readability rechecks.
 */
export class CloudConnectorService {
  private readonly metaTable: KvTable<string, z.infer<typeof connectorMetaSchema>>
  private readonly resourcesTable: KvTable<string, CloudConnectorResourceRecord>
  private readonly disablesTable: KvTable<string, ConnectorCapabilityDisableState>
  private readonly disableOpsTable: KvTable<string, z.infer<typeof disableOperationReceiptSchema>>
  private readonly revisionApprovalsTable: KvTable<string, z.infer<typeof connectorRevisionApprovalSchema>>
  private readonly writesTable: KvTable<string, CloudConnectorWriteRecord>
  private readonly challengesTable: KvTable<string, z.infer<typeof connectorActionChallengeSchema>>
  private readonly taskRefsTable: KvTable<string, CloudTaskConnectorRecordRef>
  private readonly auditTable: KvTable<string, CloudConnectorAuditEntry>

  private readonly deploymentStore: CloudDeploymentStore
  private readonly credentialStore: FeishuBaseCredentialStore
  private readonly provider: FeishuBaseProvider
  private readonly now: () => number
  private readonly prepareTtlMs: number
  private readonly approvalTtlMs: number
  private readonly challengeTtlMs: number
  private readonly hooks: CloudConnectorServiceHooks | undefined
  private storeTail: Promise<void> = Promise.resolve()
  private readonly writeLocks = new Map<string, Promise<void>>()
  private readonly prepareKeyLocks = new Map<string, Promise<void>>()

  /**
   * @param domain - Open `im_cloud_connectors` SQLite storage domain.
   * @param options - Deployment store, protected credential store, typed provider, and clock/TTL options.
   */
  constructor(
    domain: Domain<typeof cloudConnectorsDomainSpec>,
    options: CloudConnectorServiceOptions,
  ) {
    this.metaTable = domain.table('meta')
    this.resourcesTable = domain.table('resources')
    this.disablesTable = domain.table('capability_disables')
    this.disableOpsTable = domain.table('disable_ops')
    this.revisionApprovalsTable = domain.table('revision_approvals')
    this.writesTable = domain.table('write_intents')
    this.challengesTable = domain.table('action_challenges')
    this.taskRefsTable = domain.table('task_record_refs')
    this.auditTable = domain.table('audit_log')
    this.deploymentStore = options.deploymentStore
    this.credentialStore = options.credentialStore
    this.provider = options.provider
    this.now = options.now ?? (() => Date.now())
    this.prepareTtlMs = options.prepareTtlMs ?? DEFAULT_CONNECTOR_PREPARE_TTL_MS
    this.approvalTtlMs = options.approvalTtlMs ?? DEFAULT_CONNECTOR_APPROVAL_TTL_MS
    this.challengeTtlMs = options.challengeTtlMs ?? DEFAULT_CONNECTOR_CHALLENGE_TTL_MS
    this.hooks = options.hooks
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString()
  }

  private tenantId(): string {
    return this.deploymentStore.currentActiveState().tenantId
  }

  private getMeta(): { connectorAuthSeq: number; auditSeq: number } {
    const raw = this.metaTable.get('singleton')
    return raw !== undefined ? { ...raw } : { connectorAuthSeq: 0, auditSeq: 0 }
  }

  private async saveMeta(meta: { readonly connectorAuthSeq: number; readonly auditSeq: number }): Promise<void> {
    await this.metaTable.put('singleton', {
      connectorAuthSeq: meta.connectorAuthSeq,
      auditSeq: meta.auditSeq,
    })
  }

  /**
   * Return the current monotonic connector authorization sequence number.
   *
   * @returns Current non-negative integer sequence.
   */
  getConnectorAuthSeq(): number {
    return this.getMeta().connectorAuthSeq
  }

  private async withStoreLock<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.storeTail
    let release!: () => void
    const current = new Promise<void>((resolveLock) => {
      release = resolveLock
    })
    this.storeTail = previous.then(() => current)
    await previous
    try {
      return await work()
    } finally {
      release()
    }
  }

  private async withKeyedLock<T>(
    locks: Map<string, Promise<void>>,
    key: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolveLock) => {
      release = resolveLock
    })
    const tail = previous.then(() => current)
    locks.set(key, tail)
    await previous
    try {
      return await work()
    } finally {
      release()
      if (locks.get(key) === tail) {
        locks.delete(key)
      }
    }
  }

  private async bumpConnectorAuthSeqLocked(): Promise<number> {
    const meta = this.getMeta()
    meta.connectorAuthSeq += 1
    await this.saveMeta(meta)
    return meta.connectorAuthSeq
  }

  private async appendAuditLocked(entry: Omit<CloudConnectorAuditEntry, 'seq' | 'tenantId' | 'at'>): Promise<CloudConnectorAuditEntry> {
    const meta = this.getMeta()
    let floor = meta.auditSeq
    for (const [, existing] of this.auditTable.entries()) {
      if (existing.seq > floor) floor = existing.seq
    }
    meta.auditSeq = floor + 1
    await this.saveMeta(meta)
    const record: CloudConnectorAuditEntry = cloudConnectorAuditEntrySchema.parse({
      seq: meta.auditSeq,
      tenantId: this.tenantId(),
      at: this.nowIso(),
      ...entry,
    })
    const key = String(record.seq).padStart(12, '0')
    await this.auditTable.put(key, record)
    return record
  }

  private async appendAudit(entry: Omit<CloudConnectorAuditEntry, 'seq' | 'tenantId' | 'at'>): Promise<CloudConnectorAuditEntry> {
    return this.withStoreLock(() => this.appendAuditLocked(entry))
  }

  private async withWriteLock<T>(writeId: string, work: () => Promise<T>): Promise<T> {
    return this.withKeyedLock(this.writeLocks, writeId, work)
  }

  private async withPrepareKeyLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    return this.withKeyedLock(this.prepareKeyLocks, key, work)
  }

  /**
   * Recover any in-flight `submitted` writes persisted before an abrupt process restart.
   * Because Feishu Base Update Record lacks idempotency keys, every interrupted `submitted`
   * write transitions durably to `uncertain` and waits for explicit operator reconciliation.
   *
   * @returns Identifiers of writes transitioned to `uncertain` and expired intents updated.
   */
  async recoverInterruptedWrites(): Promise<{
    readonly uncertainWriteIds: readonly string[]
    readonly expiredWriteIds: readonly string[]
  }> {
    return this.withStoreLock(async () => {
      const uncertainWriteIds: string[] = []
      const expiredWriteIds: string[] = []
      const nowMs = this.now()
      const nowIso = new Date(nowMs).toISOString()

      for (const [key, record] of this.writesTable.entries()) {
        if (record.state === 'submitted') {
          const updated: CloudConnectorWriteRecord = {
            ...record,
            state: 'uncertain',
            lastErrorCode: 'INTERRUPTED_IN_FLIGHT',
            lastErrorMessage: 'Process restarted while non-idempotent Feishu Base update was in flight; operator reconciliation required before any retry',
            updatedAt: nowIso,
          }
          await this.writesTable.put(key, updated)
          await this.appendAuditLocked({
            projectCode: record.projectCode,
            resourceId: record.resourceId,
            employeeId: record.employeeId,
            revisionId: record.revisionId,
            generation: record.generation,
            taskId: record.taskId,
            deliveryKey: record.deliveryKey,
            writeId: record.writeId,
            actorMemberId: record.requesterMemberId,
            actorPersonKey: record.requesterPersonKey,
            operation: 'recover_interrupted',
            audience: record.audience,
            outcome: 'uncertain',
            reasonCode: 'INTERRUPTED_IN_FLIGHT',
          })
          uncertainWriteIds.push(record.writeId)
        } else if (
          (record.state === 'prepared' && Date.parse(record.expiresAt) <= nowMs)
          || (record.state === 'approved' && record.approval !== null && Date.parse(record.approval.expiresAt) <= nowMs)
        ) {
          const updated: CloudConnectorWriteRecord = {
            ...record,
            state: 'expired',
            lastErrorCode: record.state === 'approved' ? 'APPROVAL_EXPIRED' : 'WRITE_EXPIRED',
            lastErrorMessage: record.state === 'approved'
              ? 'Connector write approval expired before dispatch'
              : 'Prepared connector write expired before approval',
            updatedAt: nowIso,
          }
          await this.writesTable.put(key, updated)
          expiredWriteIds.push(record.writeId)
        }
      }
      return { uncertainWriteIds, expiredWriteIds }
    })
  }

  /**
   * Enroll or update one institution-authorized Feishu Base test resource.
   * Rejects raw secrets in metadata, duplicate projection field IDs/names, and non-text write targets.
   *
   * @param input - Non-secret Feishu Base coordinates, projection, single writable field, and approvers.
   * @param actorMemberId - Authenticated host administrator member ID.
   * @returns Persisted resource record.
   */
  async enrollResource(
    input: EnrollFeishuBaseResourceInput,
    actorMemberId: string,
  ): Promise<CloudConnectorResourceRecord> {
    assertNoEmbeddedSecret('resourceId', input.resourceId)
    assertNoEmbeddedSecret('label', input.label)
    assertNoEmbeddedSecret('feishuAppId', input.feishuAppId)
    assertNoEmbeddedSecret('feishuTenantKey', input.feishuTenantKey)
    assertNoEmbeddedSecret('appToken', input.appToken)
    assertNoEmbeddedSecret('tableId', input.tableId)
    assertNoEmbeddedSecret('recordId', input.recordId)
    for (const f of input.readProjectionFields) {
      assertNoEmbeddedSecret('readProjectionFields.fieldId', f.fieldId)
      assertNoEmbeddedSecret('readProjectionFields.fieldName', f.fieldName)
    }
    assertNoEmbeddedSecret('writableField.fieldId', input.writableField.fieldId)
    assertNoEmbeddedSecret('writableField.fieldName', input.writableField.fieldName)

    const seenFieldIds = new Set<string>()
    const seenFieldNames = new Set<string>()
    for (const f of input.readProjectionFields) {
      if (seenFieldIds.has(f.fieldId) || seenFieldNames.has(f.fieldName)) {
        throw new CloudConnectorError(400, 'RESOURCE_INVALID', `Duplicate read projection field '${f.fieldId}' / '${f.fieldName}'`)
      }
      seenFieldIds.add(f.fieldId)
      seenFieldNames.add(f.fieldName)
    }
    const trimmedGatewayUrl = input.gatewayUrl?.trim() ?? ''
    if (input.authMode === 'caller_scoped_gateway' && trimmedGatewayUrl === '') {
      throw new CloudConnectorError(400, 'RESOURCE_INVALID', 'gatewayUrl is required when authMode is caller_scoped_gateway')
    }
    if (input.authMode === 'delegated_user_token' && trimmedGatewayUrl !== '') {
      throw new CloudConnectorError(400, 'RESOURCE_INVALID', 'gatewayUrl must be omitted when authMode is delegated_user_token')
    }
    const approvers = [...new Set(input.allowedApproverMemberIds.map(id => id.trim()).filter(Boolean))]
    if (approvers.length === 0) {
      throw new CloudConnectorError(400, 'RESOURCE_INVALID', 'At least one designated approver member ID is required')
    }

    return this.withStoreLock(async () => {
      const existing = this.getResource(input.resourceId.trim())
      const nowIso = this.nowIso()
      const parsed = cloudConnectorResourceSchema.safeParse({
        resourceId: input.resourceId.trim(),
        connectorKind: 'feishu_base',
        label: input.label.trim(),
        projectCode: input.projectCode.trim(),
        feishuAppId: input.feishuAppId.trim(),
        feishuTenantKey: input.feishuTenantKey.trim(),
        appToken: input.appToken.trim(),
        tableId: input.tableId.trim(),
        recordId: input.recordId.trim(),
        readProjectionFields: input.readProjectionFields.map(f => ({
          fieldId: f.fieldId.trim(),
          fieldName: f.fieldName.trim(),
        })),
        writableField: {
          fieldId: input.writableField.fieldId.trim(),
          fieldName: input.writableField.fieldName.trim(),
          fieldType: 'text',
          maxLength: input.writableField.maxLength,
        },
        authMode: input.authMode,
        gatewayUrl: input.authMode === 'caller_scoped_gateway' ? trimmedGatewayUrl : null,
        verifyFieldSchema: input.verifyFieldSchema ?? true,
        status: 'active',
        readEnabled: input.readEnabled,
        writeEnabled: input.writeEnabled,
        allowedApproverMemberIds: approvers,
        createdByMemberId: existing?.createdByMemberId ?? actorMemberId,
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
        revokedAt: null,
        revokedByMemberId: null,
        revocationSeq: null,
      })
      if (!parsed.success) {
        throw new CloudConnectorError(
          400,
          'RESOURCE_INVALID',
          `Invalid Feishu Base resource configuration: ${parsed.error.message}`,
        )
      }
      await this.resourcesTable.put(parsed.data.resourceId, parsed.data)
      await this.bumpConnectorAuthSeqLocked()
      await this.appendAuditLocked({
        projectCode: parsed.data.projectCode,
        resourceId: parsed.data.resourceId,
        employeeId: null,
        revisionId: null,
        generation: null,
        taskId: null,
        deliveryKey: null,
        writeId: null,
        actorMemberId,
        actorPersonKey: null,
        operation: 'enroll_resource',
        audience: null,
        outcome: 'allowed',
        reasonCode: null,
      })
      return parsed.data
    })
  }

  /**
   * Immediately disable or revoke an enrolled connector resource.
   * Bumps `connectorAuthSeq` so all subsequent tool calls, pending write executions, and
   * delivery-time record reference checks fail closed immediately.
   *
   * @param resourceId - Enrolled resource identifier.
   * @param actorMemberId - Authenticated administrator member ID.
   * @param reason - Optional revocation reason.
   * @returns Updated revoked resource record.
   */
  async revokeResource(
    resourceId: string,
    actorMemberId: string,
    reason?: string | null,
  ): Promise<CloudConnectorResourceRecord> {
    return this.withStoreLock(async () => {
      const existing = this.getResource(resourceId)
      if (existing === undefined) {
        throw new CloudConnectorError(404, 'RESOURCE_NOT_FOUND', `Connector resource '${resourceId}' does not exist`)
      }
      const seq = await this.bumpConnectorAuthSeqLocked()
      const nowIso = this.nowIso()
      const updated: CloudConnectorResourceRecord = {
        ...existing,
        status: 'revoked',
        readEnabled: false,
        writeEnabled: false,
        revokedAt: nowIso,
        revokedByMemberId: actorMemberId,
        revocationSeq: seq,
        updatedAt: nowIso,
      }
      await this.resourcesTable.put(updated.resourceId, updated)
      await this.appendAuditLocked({
        projectCode: updated.projectCode,
        resourceId: updated.resourceId,
        employeeId: null,
        revisionId: null,
        generation: null,
        taskId: null,
        deliveryKey: null,
        writeId: null,
        actorMemberId,
        actorPersonKey: null,
        operation: 'revoke_resource',
        audience: null,
        outcome: 'allowed',
        reasonCode: reason?.trim() ? 'ADMIN_REVOKED' : null,
      })
      return updated
    })
  }

  /**
   * Look up one enrolled connector resource by ID.
   *
   * @param resourceId - Resource identifier.
   * @returns Enrolled resource record, or undefined if absent.
   */
  getResource(resourceId: string): CloudConnectorResourceRecord | undefined {
    return this.resourcesTable.get(resourceId.trim())
  }

  /**
   * List enrolled connector resources, optionally filtered by project code or status.
   *
   * @param filter - Optional projectCode and active-only filters.
   * @returns Sorted list of non-secret enrolled resource records.
   */
  listResources(filter?: {
    readonly projectCode?: string | undefined
    readonly authorizedProjects?: readonly string[] | undefined
    readonly activeOnly?: boolean | undefined
  }): CloudConnectorResourceRecord[] {
    const out: CloudConnectorResourceRecord[] = []
    for (const [, rec] of this.resourcesTable.entries()) {
      if (filter?.projectCode !== undefined && rec.projectCode !== filter.projectCode) continue
      if (filter?.authorizedProjects !== undefined && !filter.authorizedProjects.includes(rec.projectCode)) continue
      if (filter?.activeOnly === true && rec.status !== 'active') continue
      out.push(rec)
    }
    return out.sort((a, b) => a.resourceId.localeCompare(b.resourceId))
  }

  /**
   * Store or rotate a protected delegated Feishu `user_access_token` for one participant on one resource.
   * Verifies the resource exists, member is active in the project with a matching verified Feishu
   * identity, and app/tenant match the enrolled resource. Never persists tokens in SQLite.
   *
   * @param input - Delegated token parameters.
   * @param actorMemberId - Authenticated host administrator member ID.
   * @returns Redacted credential status summary (zero secret material).
   */
  async bindDelegatedUserCredential(
    input: Omit<BindDelegatedFeishuUserTokenInput, 'feishuAppId' | 'feishuTenantKey'> & {
      readonly feishuAppId?: string | undefined
      readonly feishuTenantKey?: string | undefined
    },
    actorMemberId: string,
  ): Promise<RedactedDelegatedCredentialStatus> {
    return this.withStoreLock(async () => {
      const resource = this.requireActiveResource(input.resourceId)
      const appId = (input.feishuAppId ?? resource.feishuAppId).trim()
      const tenantKey = (input.feishuTenantKey ?? resource.feishuTenantKey).trim()
      if (appId !== resource.feishuAppId || tenantKey !== resource.feishuTenantKey) {
        throw new CloudConnectorError(
          403,
          'CREDENTIAL_IDENTITY_MISMATCH',
          'Delegated credential Feishu appId or tenantKey does not match enrolled resource scope',
        )
      }
      const verified = this.resolveVerifiedMemberFeishuIdentity(
        input.memberId,
        resource.projectCode,
        resource.feishuAppId,
        resource.feishuTenantKey,
      )
      if (verified.openId !== input.feishuOpenId.trim()) {
        throw new CloudConnectorError(
          403,
          'CREDENTIAL_IDENTITY_MISMATCH',
          'Delegated credential open_id does not match the member’s verified Feishu binding',
        )
      }
      try {
        const status = await this.credentialStore.bindDelegatedUserToken({
          ...input,
          resourceId: resource.resourceId,
          feishuAppId: resource.feishuAppId,
          feishuTenantKey: resource.feishuTenantKey,
          feishuOpenId: verified.openId,
        })
        await this.appendAuditLocked({
          projectCode: resource.projectCode,
          resourceId: resource.resourceId,
          employeeId: null,
          revisionId: null,
          generation: null,
          taskId: null,
          deliveryKey: null,
          writeId: null,
          actorMemberId,
          actorPersonKey: verified.personKey,
          operation: 'bind_credential',
          audience: null,
          outcome: 'allowed',
          reasonCode: null,
        })
        return status
      } catch (error) {
        throw this.mapCredentialError(error)
      }
    })
  }

  /**
   * Store or rotate a protected caller-scoped connector gateway credential for one resource.
   *
   * @param input - Gateway credential parameters.
   * @param actorMemberId - Authenticated host administrator member ID.
   * @returns Redacted gateway credential status (zero secret material).
   */
  async bindGatewayCredential(
    input: Omit<BindConnectorGatewayCredentialInput, 'feishuAppId' | 'feishuTenantKey' | 'gatewayUrl'> & {
      readonly gatewayUrl?: string | undefined
    },
    actorMemberId: string,
  ): Promise<RedactedGatewayCredentialStatus> {
    return this.withStoreLock(async () => {
      const resource = this.requireActiveResource(input.resourceId)
      if (resource.authMode !== 'caller_scoped_gateway' || resource.gatewayUrl === null) {
        throw new CloudConnectorError(
          400,
          'RESOURCE_INVALID',
          `Resource '${resource.resourceId}' is not configured for caller_scoped_gateway mode`,
        )
      }
      const gatewayUrl = (input.gatewayUrl ?? resource.gatewayUrl).trim()
      if (gatewayUrl !== resource.gatewayUrl) {
        throw new CloudConnectorError(403, 'CREDENTIAL_IDENTITY_MISMATCH', 'Gateway credential URL must match the enrolled resource gatewayUrl')
      }
      try {
        const status = await this.credentialStore.bindGatewayCredential({
          resourceId: resource.resourceId,
          gatewayUrl,
          bearerToken: input.bearerToken,
          feishuAppId: resource.feishuAppId,
          feishuTenantKey: resource.feishuTenantKey,
          expiresAt: input.expiresAt ?? null,
        })
        await this.appendAuditLocked({
          projectCode: resource.projectCode,
          resourceId: resource.resourceId,
          employeeId: null,
          revisionId: null,
          generation: null,
          taskId: null,
          deliveryKey: null,
          writeId: null,
          actorMemberId,
          actorPersonKey: null,
          operation: 'bind_credential',
          audience: null,
          outcome: 'allowed',
          reasonCode: null,
        })
        return status
      } catch (error) {
        throw this.mapCredentialError(error)
      }
    })
  }

  /**
   * Immediately revoke and delete a participant's delegated user credential or gateway credential.
   *
   * @param params - Target resource and optional memberId (omit memberId to revoke gateway credential).
   * @param actorMemberId - Authenticated host administrator member ID.
   * @returns Whether a credential record was removed and the updated `connectorAuthSeq`.
   */
  async revokeCredential(
    params: { readonly resourceId: string; readonly memberId?: string | null | undefined },
    actorMemberId: string,
  ): Promise<{ readonly removed: boolean; readonly connectorAuthSeq: number }> {
    return this.withStoreLock(async () => {
      const resource = this.getResource(params.resourceId)
      if (resource === undefined) {
        throw new CloudConnectorError(404, 'RESOURCE_NOT_FOUND', `Connector resource '${params.resourceId}' does not exist`)
      }
      const removed = params.memberId && params.memberId.trim() !== ''
        ? await this.credentialStore.revokeDelegatedUserToken(resource.resourceId, params.memberId.trim())
        : await this.credentialStore.revokeGatewayCredential(resource.resourceId)
      const seq = await this.bumpConnectorAuthSeqLocked()
      await this.appendAuditLocked({
        projectCode: resource.projectCode,
        resourceId: resource.resourceId,
        employeeId: null,
        revisionId: null,
        generation: null,
        taskId: null,
        deliveryKey: null,
        writeId: null,
        actorMemberId,
        actorPersonKey: null,
        operation: 'revoke_credential',
        audience: null,
        outcome: 'allowed',
        reasonCode: removed ? null : 'CREDENTIAL_ABSENT',
      })
      return { removed, connectorAuthSeq: seq }
    })
  }

  /**
   * Live-disable one `(employeeId, resourceId, operation, audience)` connector capability
   * using monotonic `connectorAuthSeq` ordering and idempotent `operationId` deduplication.
   *
   * @param input - Target employee, resource, operation, audience, expected sequence, and operationId.
   * @param actorMemberId - Authenticated host administrator member ID.
   * @returns Recorded disablement state and new monotonic sequence.
   */
  async disableConnectorCapability(
    input: {
      readonly employeeId: string
      readonly resourceId: string
      readonly operation: ConnectorOperation
      readonly audience: 'private' | 'group'
      readonly expectedConnectorAuthSeq: number
      readonly operationId: string
      readonly reason?: string | null | undefined
    },
    actorMemberId: string,
  ): Promise<{
    readonly disabled: ConnectorCapabilityDisableState
    readonly connectorAuthSeq: number
    readonly idempotentReplay: boolean
  }> {
    return this.withStoreLock(async () => {
      const resource = this.getResource(input.resourceId)
      if (resource === undefined) {
        throw new CloudConnectorError(404, 'RESOURCE_NOT_FOUND', `Connector resource '${input.resourceId}' does not exist`)
      }
      const existingOp = this.disableOpsTable.get(input.operationId)
      if (existingOp !== undefined) {
        const key = connectorCapabilityDisableKey(
          existingOp.employeeId,
          existingOp.resourceId,
          existingOp.operation,
          existingOp.audience,
        )
        const currentRec = this.disablesTable.get(key)
        if (
          existingOp.employeeId === input.employeeId
          && existingOp.resourceId === input.resourceId
          && existingOp.operation === input.operation
          && existingOp.audience === input.audience
          && currentRec !== undefined
        ) {
          return {
            disabled: currentRec,
            connectorAuthSeq: this.getConnectorAuthSeq(),
            idempotentReplay: true,
          }
        }
        throw new CloudConnectorError(409, 'WRITE_DUPLICATE_CONFLICT', `Operation ID '${input.operationId}' already used for a different disable target`)
      }
      const currentSeq = this.getConnectorAuthSeq()
      if (input.expectedConnectorAuthSeq !== currentSeq) {
        throw new CloudConnectorError(
          409,
          'SEQUENCE_CONFLICT',
          `Expected connectorAuthSeq ${input.expectedConnectorAuthSeq}, but current sequence is ${currentSeq}`,
        )
      }
      const nextSeq = await this.bumpConnectorAuthSeqLocked()
      const nowIso = this.nowIso()
      const record: ConnectorCapabilityDisableState = connectorCapabilityDisableStateSchema.parse({
        employeeId: input.employeeId,
        resourceId: input.resourceId,
        operation: input.operation,
        audience: input.audience,
        disabledAtSeq: nextSeq,
        operationId: input.operationId,
        disabledByMemberId: actorMemberId,
        disabledAt: nowIso,
        reason: input.reason?.trim() || null,
      })
      const key = connectorCapabilityDisableKey(record.employeeId, record.resourceId, record.operation, record.audience)
      await this.disablesTable.put(key, record)
      await this.disableOpsTable.put(input.operationId, {
        operationId: input.operationId,
        employeeId: record.employeeId,
        resourceId: record.resourceId,
        operation: record.operation,
        audience: record.audience,
        disabledAtSeq: nextSeq,
        recordedAt: nowIso,
      })
      await this.appendAuditLocked({
        projectCode: resource.projectCode,
        resourceId: resource.resourceId,
        employeeId: record.employeeId,
        revisionId: null,
        generation: null,
        taskId: null,
        deliveryKey: null,
        writeId: null,
        actorMemberId,
        actorPersonKey: null,
        operation: 'disable_capability',
        audience: record.audience,
        outcome: 'allowed',
        reasonCode: record.operation,
      })
      return { disabled: record, connectorAuthSeq: nextSeq, idempotentReplay: false }
    })
  }

  /**
   * List live connector capability disablement records, optionally filtered by employee ID.
   *
   * @param employeeId - Optional employee ID filter.
   * @returns Current live disablement records.
   */
  listDisabledConnectorCapabilities(employeeId?: string): ConnectorCapabilityDisableState[] {
    const out: ConnectorCapabilityDisableState[] = []
    for (const [, rec] of this.disablesTable.entries()) {
      if (employeeId !== undefined && rec.employeeId !== employeeId) continue
      out.push(rec)
    }
    return out
  }

  /**
   * Record the monotonic `connectorAuthSeq` stamp when a revision is approved after a live
   * connector disablement, enabling explicit restoration without altering `im_cloud_deployment` v5.
   *
   * @param revisionId - Approved revision identifier.
   * @returns Assigned monotonic connector approval sequence.
   */
  async recordRevisionApproved(revisionId: string): Promise<number> {
    return this.withStoreLock(async () => {
      const seq = await this.bumpConnectorAuthSeqLocked()
      await this.revisionApprovalsTable.put(revisionId, {
        revisionId,
        approvedAtConnectorSeq: seq,
        recordedAt: this.nowIso(),
      })
      return seq
    })
  }

  /**
   * Read the monotonic connector sequence at which a revision was approved, if recorded.
   *
   * @param revisionId - Revision identifier.
   * @returns Recorded approval connector sequence, or null.
   */
  getRevisionApprovedAtConnectorSeq(revisionId: string): number | null {
    return this.revisionApprovalsTable.get(revisionId)?.approvedAtConnectorSeq ?? null
  }

  /**
   * Check whether a connector operation is currently masked by a live disablement record.
   *
   * @param params - Employee, resource, operation, audience, and optional revision approval sequence/restore flag.
   * @returns True when the capability is masked.
   */
  isConnectorOperationMasked(params: {
    readonly employeeId: string
    readonly resourceId: string
    readonly operation: ConnectorOperation
    readonly audience: 'private' | 'group'
    readonly revisionApprovedAtConnectorSeq?: number | null | undefined
    readonly explicitRestoreRequested?: boolean | undefined
  }): boolean {
    const record = this.disablesTable.get(
      connectorCapabilityDisableKey(params.employeeId, params.resourceId, params.operation, params.audience),
    )
    if (record === undefined) return false
    if (
      params.explicitRestoreRequested === true
      && params.revisionApprovedAtConnectorSeq !== undefined
      && params.revisionApprovedAtConnectorSeq !== null
      && params.revisionApprovedAtConnectorSeq > record.disabledAtSeq
    ) {
      return false
    }
    return true
  }

  private requireActiveResource(resourceId: string): CloudConnectorResourceRecord {
    const resource = this.getResource(resourceId)
    if (resource === undefined) {
      throw new CloudConnectorError(404, 'RESOURCE_NOT_FOUND', `Connector resource '${resourceId}' does not exist`)
    }
    if (resource.status !== 'active') {
      throw new CloudConnectorError(403, 'RESOURCE_REVOKED', `Connector resource '${resourceId}' is ${resource.status}`)
    }
    return resource
  }

  private mapCredentialError(error: unknown): CloudConnectorError {
    if (error instanceof CloudConnectorError) return error
    if (error instanceof ConnectorCredentialError) {
      const statusCode = error.code === 'APP_TOKEN_FORBIDDEN' || error.code === 'CREDENTIAL_IDENTITY_MISMATCH' || error.code === 'CREDENTIAL_SCOPE_INSUFFICIENT'
        ? 403
        : error.code === 'CREDENTIAL_EXPIRED' || error.code === 'CREDENTIAL_MISSING'
          ? 401
          : 400
      return new CloudConnectorError(
        statusCode,
        error.code === 'CREDENTIAL_STORAGE_INSECURE' ? 'CREDENTIAL_INVALID' : error.code,
        error.message,
      )
    }
    return new CloudConnectorError(500, 'CREDENTIAL_INVALID', error instanceof Error ? error.message : String(error))
  }

  /**
   * Resolve an active organization member's verified Feishu identity bound to the enrolled
   * resource's project, Feishu app, and Feishu tenant. Fails closed if the member is removed,
   * lacks project authorization, or has no active verified Feishu participant binding.
   *
   * @param memberId - Organization member ID.
   * @param projectCode - Target project code.
   * @param feishuAppId - Enrolled Feishu app ID.
   * @param feishuTenantKey - Enrolled Feishu tenant key.
   * @returns Verified member, Feishu open_id, and canonical personKey.
   */
  resolveVerifiedMemberFeishuIdentity(
    memberId: string,
    projectCode: string,
    feishuAppId: string,
    feishuTenantKey: string,
  ): {
    readonly memberId: string
    readonly role: 'admin' | 'member'
    readonly openId: string
    readonly personKey: string
  } {
    const member = this.deploymentStore.listActiveOrgMembers().find(m => m.memberId === memberId)
    if (member === undefined) {
      throw new CloudConnectorError(403, 'UNAUTHORIZED_MEMBER', `Organization member '${memberId}' is not active`)
    }
    if (this.deploymentStore.hasAllDevicesRevoked(member.memberId)) {
      throw new CloudConnectorError(403, 'UNAUTHORIZED_MEMBER', `All devices for member '${memberId}' have been revoked`)
    }
    if (!member.authorizedProjects.includes(projectCode)) {
      throw new CloudConnectorError(403, 'UNAUTHORIZED_MEMBER', `Member '${memberId}' is not authorized for project '${projectCode}'`)
    }
    const activeGrants = this.deploymentStore.listFeishuParticipantGrants({ projectCode, status: 'active' })
    const revokedGrants = this.deploymentStore.listFeishuParticipantGrants({ projectCode, status: 'revoked' })
    const matchingGrant = activeGrants.find(grant =>
      grant.memberId === memberId
      && grant.appId === feishuAppId
      && grant.person.tenantId === feishuTenantKey
      && grant.person.family === 'open_id',
    )
    if (matchingGrant !== undefined) {
      return {
        memberId: member.memberId,
        role: member.role,
        openId: matchingGrant.person.value,
        personKey: personKey(matchingGrant.person),
      }
    }
    if (
      member.feishuPerson !== undefined
      && member.feishuPerson !== null
      && member.feishuPerson.appId === feishuAppId
      && member.feishuPerson.tenantId === feishuTenantKey
      && member.feishuPerson.family === 'open_id'
    ) {
      const candidateKey = personKey(member.feishuPerson)
      const isRevoked = revokedGrants.some(grant => personKey(grant.person) === candidateKey)
      if (!isRevoked) {
        return {
          memberId: member.memberId,
          role: member.role,
          openId: member.feishuPerson.value,
          personKey: candidateKey,
        }
      }
    }
    throw new CloudConnectorError(
      403,
      'MISSING_VERIFIED_FEISHU_BINDING',
      `Member '${memberId}' has no active verified Feishu open_id binding for app '${feishuAppId}' and tenant '${feishuTenantKey}'`,
    )
  }

  private async resolveProviderAuth(params: {
    readonly resource: CloudConnectorResourceRecord
    readonly memberId: string
    readonly personKey: string
    readonly feishuOpenId: string
    readonly operation: ConnectorOperation
  }): Promise<FeishuBaseProviderAuth> {
    if (params.resource.authMode === 'caller_scoped_gateway') {
      try {
        const gw = await this.credentialStore.resolveGatewayCredential({
          resourceId: params.resource.resourceId,
          expectedFeishuAppId: params.resource.feishuAppId,
          expectedFeishuTenantKey: params.resource.feishuTenantKey,
        })
        return {
          mode: 'caller_scoped_gateway',
          gatewayUrl: gw.gatewayUrl,
          bearerToken: gw.bearerToken,
          expectedFeishuAppId: params.resource.feishuAppId,
          expectedFeishuTenantKey: params.resource.feishuTenantKey,
          expectedFeishuOpenId: params.feishuOpenId,
          callerMemberId: params.memberId,
          callerPersonKey: params.personKey,
        }
      } catch (error) {
        throw this.mapCredentialError(error)
      }
    }
    try {
      const cred = await this.credentialStore.resolveDelegatedUserToken({
        resourceId: params.resource.resourceId,
        memberId: params.memberId,
        expectedFeishuAppId: params.resource.feishuAppId,
        expectedFeishuTenantKey: params.resource.feishuTenantKey,
        expectedFeishuOpenId: params.feishuOpenId,
        operation: params.operation,
      })
      return {
        mode: 'delegated_user_token',
        accessToken: cred.accessToken,
        expectedFeishuAppId: params.resource.feishuAppId,
        expectedFeishuTenantKey: params.resource.feishuTenantKey,
        expectedFeishuOpenId: params.feishuOpenId,
        expectedFeishuUnionId: cred.feishuUnionId,
      }
    } catch (error) {
      throw this.mapCredentialError(error)
    }
  }

  private assertLiveTaskConnectorGrant(
    taskContext: ConnectorTaskExecutionContext,
    resourceId: string,
    operation: ConnectorOperation,
  ): void {
    const rev = this.deploymentStore.getRevision(taskContext.revisionId)
    if (
      rev === undefined
      || rev.status === 'failed'
      || (rev.revokedAt !== undefined && rev.revokedAt !== null)
      || rev.manifest === null
    ) {
      throw new CloudConnectorError(403, 'REVISION_REVOKED', `Pinned revision '${taskContext.revisionId}' is revoked or unavailable`)
    }
    if (rev.manifest.manifestVersion < 5 || rev.manifest.sourceKind !== 'employee') {
      throw new CloudConnectorError(403, 'CAPABILITY_NOT_GRANTED', 'Connector capabilities require an approved manifest v5 single-employee revision')
    }
    const leadSeat = rev.manifest.seats.find(seat => seat.role === 'lead')
    const audienceGrants = leadSeat?.connectorGrants?.[taskContext.audience]
    const grant = audienceGrants?.resources.find(item => item.resourceId === resourceId)
    const granted = operation === 'read_record' ? grant?.readRecord === true : grant?.updateField === true
    if (!granted) {
      throw new CloudConnectorError(
        403,
        'CAPABILITY_NOT_GRANTED',
        `Revision '${taskContext.revisionId}' does not grant '${operation}' on resource '${resourceId}' for '${taskContext.audience}'`,
      )
    }
    const restoreGrant = leadSeat?.connectorGrants?.restore?.[taskContext.audience]?.resources.find(
      item => item.resourceId === resourceId,
    )
    const explicitRestore = operation === 'read_record'
      ? restoreGrant?.readRecord === true
      : restoreGrant?.updateField === true
    if (this.isConnectorOperationMasked({
      employeeId: taskContext.employeeId,
      resourceId,
      operation,
      audience: taskContext.audience,
      revisionApprovedAtConnectorSeq: this.getRevisionApprovedAtConnectorSeq(taskContext.revisionId),
      explicitRestoreRequested: explicitRestore,
    })) {
      throw new CloudConnectorError(
        403,
        'CAPABILITY_DISABLED',
        `Connector operation '${operation}' on resource '${resourceId}' is disabled for employee '${taskContext.employeeId}' (${taskContext.audience})`,
      )
    }
  }

  private taskAuditFields(tc: ConnectorTaskExecutionContext | undefined): {
    readonly employeeId: string | null
    readonly revisionId: string | null
    readonly generation: number | null
    readonly taskId: string | null
    readonly deliveryKey: string | null
    readonly audience: 'private' | 'group' | null
  } {
    return {
      employeeId: tc?.employeeId ?? null,
      revisionId: tc?.revisionId ?? null,
      generation: tc?.generation ?? null,
      taskId: tc?.taskId ?? null,
      deliveryKey: tc?.deliveryKey ?? null,
      audience: tc?.audience ?? null,
    }
  }

  private verifyActiveBoundDeviceLocked(
    deviceId: string,
    expectedMemberId: string,
    contextLabel: string,
    statusCode: 401 | 403,
  ): { readonly deviceId: string; readonly publicKeyPem: string } {
    try {
      const live = this.deploymentStore.authenticateActiveDeviceForProof(deviceId)
      if (live.device.memberId !== expectedMemberId) {
        throw new Error('Device member mismatch')
      }
      return { deviceId: live.device.deviceId, publicKeyPem: live.publicKeyPem }
    } catch {
      throw new CloudConnectorError(statusCode, 'UNAUTHORIZED_MEMBER', `${contextLabel} device has been revoked or no longer matches member`)
    }
  }

  private assertResourceMatchesWriteBindingLocked(
    resource: CloudConnectorResourceRecord,
    record: CloudConnectorWriteRecord,
  ): void {
    if (resourceWriteTargetFingerprint(resource) !== writeRecordTargetFingerprint(record)) {
      throw new CloudConnectorError(
        409,
        'BINDING_MISMATCH',
        'Enrolled resource project, target, or writable field changed after write preparation',
      )
    }
    if (record.proposedValue.length > resource.writableField.maxLength) {
      throw new CloudConnectorError(
        409,
        'BINDING_MISMATCH',
        `Proposed write value exceeds current configured maximum length of ${resource.writableField.maxLength} characters`,
      )
    }
  }

  private async reverifyLiveReadAccessLocked(params: {
    readonly resourceId: string
    readonly expectedResourceFingerprint: string
    readonly memberId: string
    readonly actorDeviceId?: string | undefined
    readonly expectedIdentityKey: string
    readonly expectedAuthFingerprint: string
    readonly taskContext?: ConnectorTaskExecutionContext | undefined
    readonly assertBeforeAccept?: (() => void) | undefined
  }): Promise<CloudConnectorResourceRecord> {
    const liveResource = this.requireActiveResource(params.resourceId)
    if (!liveResource.readEnabled) {
      throw new CloudConnectorError(403, 'READ_NOT_ENABLED', `Read operation is disabled on connector resource '${liveResource.resourceId}'`)
    }
    if (resourceReadBindingFingerprint(liveResource) !== params.expectedResourceFingerprint) {
      throw new CloudConnectorError(
        409,
        'BINDING_MISMATCH',
        'Enrolled connector resource scope or read projection changed during read',
      )
    }
    if (params.taskContext !== undefined) {
      this.assertLiveTaskConnectorGrant(params.taskContext, liveResource.resourceId, 'read_record')
    }
    const liveVerified = this.resolveVerifiedMemberFeishuIdentity(
      params.memberId,
      liveResource.projectCode,
      liveResource.feishuAppId,
      liveResource.feishuTenantKey,
    )
    if (params.actorDeviceId !== undefined) {
      this.verifyActiveBoundDeviceLocked(params.actorDeviceId, liveVerified.memberId, 'Calling', 401)
    }
    if (`${liveVerified.openId}\0${liveVerified.personKey}` !== params.expectedIdentityKey) {
      throw new CloudConnectorError(403, 'UNAUTHORIZED_MEMBER', 'Authenticated member Feishu binding changed during read')
    }
    const freshAuth = await this.resolveProviderAuth({
      resource: liveResource,
      memberId: liveVerified.memberId,
      personKey: liveVerified.personKey,
      feishuOpenId: liveVerified.openId,
      operation: 'read_record',
    })
    if (providerAuthFingerprint(freshAuth) !== params.expectedAuthFingerprint) {
      throw new CloudConnectorError(401, 'CREDENTIAL_INVALID', 'Connector read credential changed during read')
    }
    if (params.assertBeforeAccept !== undefined) {
      params.assertBeforeAccept()
    }
    return liveResource
  }

  /**
   * Execute the named Feishu Base Get Record operation with strict field projection.
   * Enforces live resource, member, calling device (when device-authenticated), Feishu identity,
   * delegated/gateway permission, and optional task-level manifest/disablement grants both before
   * provider I/O and again under store lock before persisting a typed record reference or
   * returning any projected value.
   *
   * @param params - Resource ID, caller member ID, optional calling device ID, task context, and acceptance check.
   * @returns Projected read fields and structured typed record reference (zero excess fields).
   */
  async readConfiguredRecord(params: {
    readonly resourceId: string
    readonly memberId: string
    readonly actorDeviceId?: string | undefined
    readonly taskContext?: ConnectorTaskExecutionContext | undefined
    readonly assertBeforeAccept?: (() => void) | undefined
  }): Promise<{
    readonly resourceId: string
    readonly label: string
    readonly recordId: string
    readonly projectedFields: Readonly<Record<string, string | number | boolean | null>>
    readonly recordDigest: string
    readonly recordRef: CloudTaskConnectorRecordRef | null
    readonly providerRequestId: string | null
  }> {
    const resource = this.requireActiveResource(params.resourceId)
    const tcAudit = this.taskAuditFields(params.taskContext)
    if (!resource.readEnabled) {
      await this.appendAudit({
        projectCode: resource.projectCode,
        resourceId: resource.resourceId,
        ...tcAudit,
        writeId: null,
        actorMemberId: params.memberId,
        actorPersonKey: params.taskContext?.personKey ?? null,
        operation: 'read_record',
        outcome: 'denied',
        reasonCode: 'READ_NOT_ENABLED',
      })
      throw new CloudConnectorError(403, 'READ_NOT_ENABLED', `Read operation is disabled on connector resource '${resource.resourceId}'`)
    }
    if (params.taskContext !== undefined) {
      if (params.taskContext.projectCode !== resource.projectCode) {
        throw new CloudConnectorError(403, 'UNAUTHORIZED_MEMBER', 'Task project scope does not match enrolled connector resource project')
      }
      this.assertLiveTaskConnectorGrant(params.taskContext, resource.resourceId, 'read_record')
    }

    const verified = this.resolveVerifiedMemberFeishuIdentity(
      params.memberId,
      resource.projectCode,
      resource.feishuAppId,
      resource.feishuTenantKey,
    )
    if (params.actorDeviceId !== undefined) {
      this.verifyActiveBoundDeviceLocked(params.actorDeviceId, verified.memberId, 'Calling', 401)
    }
    if (params.taskContext !== undefined && params.taskContext.personKey !== verified.personKey) {
      throw new CloudConnectorError(403, 'UNAUTHORIZED_MEMBER', 'Authenticated task actor does not match verified member Feishu identity')
    }

    const auth = await this.resolveProviderAuth({
      resource,
      memberId: verified.memberId,
      personKey: verified.personKey,
      feishuOpenId: verified.openId,
      operation: 'read_record',
    })
    const initialResourceFingerprint = resourceReadBindingFingerprint(resource)
    const initialIdentityKey = `${verified.openId}\0${verified.personKey}`
    const initialAuthFingerprint = providerAuthFingerprint(auth)

    const result = await this.provider.getRecord({
      appToken: resource.appToken,
      tableId: resource.tableId,
      recordId: resource.recordId,
      readProjectionFields: resource.readProjectionFields,
      verifyFieldSchema: resource.verifyFieldSchema,
      auth,
    })

    if (result.kind !== 'ok') {
      await this.appendAudit({
        projectCode: resource.projectCode,
        resourceId: resource.resourceId,
        ...tcAudit,
        writeId: null,
        actorMemberId: verified.memberId,
        actorPersonKey: verified.personKey,
        operation: 'read_record',
        outcome: 'denied',
        reasonCode: result.code,
      })
      if (result.kind === 'denied') {
        throw new CloudConnectorError(403, 'PROVIDER_DENIED', `${result.code}: ${result.message}`)
      }
      throw new CloudConnectorError(503, 'PROVIDER_UNAVAILABLE', `${result.code}: ${result.message}`)
    }

    let recordRef: CloudTaskConnectorRecordRef | null = null
    let acceptedResource = resource
    await this.withStoreLock(async () => {
      try {
        acceptedResource = await this.reverifyLiveReadAccessLocked({
          resourceId: resource.resourceId,
          expectedResourceFingerprint: initialResourceFingerprint,
          memberId: params.memberId,
          actorDeviceId: params.actorDeviceId,
          expectedIdentityKey: initialIdentityKey,
          expectedAuthFingerprint: initialAuthFingerprint,
          taskContext: params.taskContext,
          assertBeforeAccept: params.assertBeforeAccept,
        })
      } catch (error) {
        const reasonCode = error instanceof CloudConnectorError ? error.code : 'TASK_ACCESS_REVOKED'
        await this.appendAuditLocked({
          projectCode: resource.projectCode,
          resourceId: resource.resourceId,
          ...tcAudit,
          writeId: null,
          actorMemberId: verified.memberId,
          actorPersonKey: verified.personKey,
          operation: 'read_record',
          outcome: 'denied',
          reasonCode,
        })
        throw error
      }

      if (params.taskContext !== undefined) {
        const refId = `cref_${sha256Hex(`${params.taskContext.deliveryKey}:${acceptedResource.resourceId}:${acceptedResource.recordId}:${result.recordDigest}`).slice(0, 24)}`
        recordRef = cloudTaskConnectorRecordRefSchema.parse({
          refId,
          deliveryKey: params.taskContext.deliveryKey,
          taskId: params.taskContext.taskId,
          revisionId: params.taskContext.revisionId,
          generation: params.taskContext.generation,
          employeeId: params.taskContext.employeeId,
          projectCode: acceptedResource.projectCode,
          resourceId: acceptedResource.resourceId,
          connectorKind: 'feishu_base',
          feishuAppId: acceptedResource.feishuAppId,
          feishuTenantKey: acceptedResource.feishuTenantKey,
          appToken: acceptedResource.appToken,
          tableId: acceptedResource.tableId,
          recordId: result.recordId,
          projectedFieldIds: acceptedResource.readProjectionFields.map(f => f.fieldId),
          projectedFieldNames: acceptedResource.readProjectionFields.map(f => f.fieldName),
          retrievedByMemberId: verified.memberId,
          retrievedByPersonKey: verified.personKey,
          retrievedAt: this.nowIso(),
          recordDigest: result.recordDigest,
        })
        await this.taskRefsTable.put(`${params.taskContext.deliveryKey}::${refId}`, recordRef)
      }

      await this.appendAuditLocked({
        projectCode: acceptedResource.projectCode,
        resourceId: acceptedResource.resourceId,
        ...tcAudit,
        writeId: null,
        actorMemberId: verified.memberId,
        actorPersonKey: verified.personKey,
        operation: 'read_record',
        outcome: 'allowed',
        reasonCode: null,
      })
    })

    return {
      resourceId: acceptedResource.resourceId,
      label: acceptedResource.label,
      recordId: result.recordId,
      projectedFields: result.projectedFields,
      recordDigest: result.recordDigest,
      recordRef,
      providerRequestId: result.providerRequestId,
    }
  }

  /**
   * Prepare and preview a controlled single-field write to the one configured writable marker field.
   * Persists a durable `prepared` write intent bound to its immutable `bindingDigest`; NEVER executes
   * the provider `PUT`.
   *
   * @param params - Resource ID, caller member ID, proposed plain-text marker value, optional task context, and acceptance check.
   * @returns Persisted `prepared` write record with preview and immutable binding digest.
   */
  async prepareWrite(params: {
    readonly resourceId: string
    readonly memberId: string
    readonly actorDeviceId?: string | undefined
    readonly proposedValue: string
    readonly reason?: string | null | undefined
    readonly clientRequestId?: string | undefined
    readonly audience?: 'private' | 'group' | undefined
    readonly taskContext?: ConnectorTaskExecutionContext | undefined
    readonly assertBeforeAccept?: (() => void) | undefined
  }): Promise<CloudConnectorWriteRecord> {
    const explicitKey = params.clientRequestId?.trim()
    if (explicitKey !== undefined && explicitKey.length > 0) {
      return this.withPrepareKeyLock(explicitKey, () => this.prepareWriteInner(params, explicitKey))
    }
    return this.prepareWriteInner(params, `prep_${randomUUID()}`)
  }

  private findExistingPreparedByClientRequestIdLocked(
    clientRequestId: string,
    bindingDigest: string,
    requesterMemberId: string,
  ): CloudConnectorWriteRecord | undefined {
    for (const [, existing] of this.writesTable.entries()) {
      if (existing.clientRequestId === clientRequestId) {
        if (existing.bindingDigest === bindingDigest && existing.requesterMemberId === requesterMemberId) {
          return existing
        }
        throw new CloudConnectorError(
          409,
          'WRITE_DUPLICATE_CONFLICT',
          `clientRequestId '${clientRequestId}' is already bound to a different connector write payload or target`,
        )
      }
    }
    return undefined
  }

  private async prepareWriteInner(
    params: {
      readonly resourceId: string
      readonly memberId: string
      readonly actorDeviceId?: string | undefined
      readonly proposedValue: string
      readonly reason?: string | null | undefined
      readonly clientRequestId?: string | undefined
      readonly audience?: 'private' | 'group' | undefined
      readonly taskContext?: ConnectorTaskExecutionContext | undefined
      readonly assertBeforeAccept?: (() => void) | undefined
    },
    clientRequestId: string,
  ): Promise<CloudConnectorWriteRecord> {
    const resource = this.requireActiveResource(params.resourceId)
    if (!resource.writeEnabled) {
      throw new CloudConnectorError(403, 'WRITE_NOT_ENABLED', `Write operation is disabled on connector resource '${resource.resourceId}'`)
    }
    if (params.proposedValue.includes('\0')) {
      throw new CloudConnectorError(400, 'VALUE_INVALID', 'Proposed plain-text value must not contain NUL characters')
    }
    if (params.proposedValue.length > resource.writableField.maxLength) {
      throw new CloudConnectorError(
        400,
        'VALUE_INVALID',
        `Proposed value exceeds configured maximum length of ${resource.writableField.maxLength} characters`,
      )
    }
    const audience = params.taskContext?.audience ?? params.audience ?? 'private'
    if (params.taskContext !== undefined) {
      if (params.taskContext.projectCode !== resource.projectCode) {
        throw new CloudConnectorError(403, 'UNAUTHORIZED_MEMBER', 'Task project scope does not match enrolled connector resource project')
      }
      this.assertLiveTaskConnectorGrant(params.taskContext, resource.resourceId, 'update_field')
    }

    const verified = this.resolveVerifiedMemberFeishuIdentity(
      params.memberId,
      resource.projectCode,
      resource.feishuAppId,
      resource.feishuTenantKey,
    )
    if (params.actorDeviceId !== undefined) {
      this.verifyActiveBoundDeviceLocked(params.actorDeviceId, verified.memberId, 'Calling', 401)
    }
    if (params.taskContext !== undefined && params.taskContext.personKey !== verified.personKey) {
      throw new CloudConnectorError(403, 'UNAUTHORIZED_MEMBER', 'Authenticated task actor does not match verified member Feishu identity')
    }

    const initialWriteFingerprint = resourceWriteBindingFingerprint(resource)
    const initialReadFingerprint = resourceReadBindingFingerprint(resource)
    const initialIdentityKey = `${verified.openId}\0${verified.personKey}`

    const proposedValueSha256 = sha256Hex(params.proposedValue)
    const bindingDigest = computeConnectorWriteBindingDigest({
      tenantId: this.tenantId(),
      projectCode: resource.projectCode,
      resourceId: resource.resourceId,
      operation: 'feishu_base_record_update',
      feishuAppId: resource.feishuAppId,
      feishuTenantKey: resource.feishuTenantKey,
      appToken: resource.appToken,
      tableId: resource.tableId,
      recordId: resource.recordId,
      fieldId: resource.writableField.fieldId,
      fieldName: resource.writableField.fieldName,
      proposedValueSha256,
      taskId: params.taskContext?.taskId ?? null,
      deliveryKey: params.taskContext?.deliveryKey ?? null,
      revisionId: params.taskContext?.revisionId ?? null,
      generation: params.taskContext?.generation ?? null,
      employeeId: params.taskContext?.employeeId ?? null,
      audience,
      requesterMemberId: verified.memberId,
      requesterPersonKey: verified.personKey,
    })

    const dedupBeforeIo = await this.withStoreLock(() => Promise.resolve(
      this.findExistingPreparedByClientRequestIdLocked(clientRequestId, bindingDigest, verified.memberId),
    ))
    if (dedupBeforeIo !== undefined) {
      return dedupBeforeIo
    }

    // Verify the caller actually has a valid delegated/gateway write credential bound before preparing.
    const initialWriteAuth = await this.resolveProviderAuth({
      resource,
      memberId: verified.memberId,
      personKey: verified.personKey,
      feishuOpenId: verified.openId,
      operation: 'update_field',
    })
    const initialWriteAuthFingerprint = providerAuthFingerprint(initialWriteAuth)

    // Capture a best-effort non-mutating preview only when read is enabled & permitted for this caller.
    let preview: CloudConnectorWritePreview = {
      projectedFields: null,
      currentFieldValue: null,
      proposedFieldValue: params.proposedValue,
      previewReadStatus: 'write_only_no_read_preview',
      recordDigest: null,
      previewedAt: this.nowIso(),
    }
    let previewReadAuthFingerprint = ''
    if (resource.readEnabled) {
      let allowPreviewRead = true
      if (params.taskContext !== undefined) {
        try {
          this.assertLiveTaskConnectorGrant(params.taskContext, resource.resourceId, 'read_record')
        } catch {
          // Write-only task grant does not expose read projection during prepare.
          allowPreviewRead = false
        }
      }
      if (allowPreviewRead) {
        try {
          const readAuth = await this.resolveProviderAuth({
            resource,
            memberId: verified.memberId,
            personKey: verified.personKey,
            feishuOpenId: verified.openId,
            operation: 'read_record',
          })
          previewReadAuthFingerprint = providerAuthFingerprint(readAuth)
          const liveRead = await this.provider.getRecord({
            appToken: resource.appToken,
            tableId: resource.tableId,
            recordId: resource.recordId,
            readProjectionFields: resource.readProjectionFields,
            verifyFieldSchema: resource.verifyFieldSchema,
            auth: readAuth,
          })
          if (liveRead.kind === 'ok') {
            const cur = liveRead.projectedFields[resource.writableField.fieldName]
            preview = {
              projectedFields: { ...liveRead.projectedFields },
              currentFieldValue: typeof cur === 'string' ? cur : cur === null || cur === undefined ? null : String(cur),
              proposedFieldValue: params.proposedValue,
              previewReadStatus: 'captured',
              recordDigest: liveRead.recordDigest,
              previewedAt: this.nowIso(),
            }
          } else {
            preview = {
              ...preview,
              previewReadStatus: 'read_unavailable',
            }
          }
        } catch {
          // Missing read scope keeps write-only prepare working without leaking unreadable fields.
          preview = {
            ...preview,
            previewReadStatus: 'read_unavailable',
          }
        }
      }
    }

    return this.withStoreLock(async () => {
      const dedupAfterIo = this.findExistingPreparedByClientRequestIdLocked(clientRequestId, bindingDigest, verified.memberId)
      if (dedupAfterIo !== undefined) {
        return dedupAfterIo
      }
      // Recheck live resource, target/field bindings, identity, grants, and credentials under store lock after async preview I/O.
      const liveResource = this.requireActiveResource(resource.resourceId)
      if (!liveResource.writeEnabled) {
        throw new CloudConnectorError(403, 'WRITE_NOT_ENABLED', `Write operation is disabled on connector resource '${liveResource.resourceId}'`)
      }
      if (resourceWriteBindingFingerprint(liveResource) !== initialWriteFingerprint) {
        throw new CloudConnectorError(
          409,
          'BINDING_MISMATCH',
          'Enrolled connector resource target or writable field changed during write preparation',
        )
      }
      if (params.taskContext !== undefined) {
        this.assertLiveTaskConnectorGrant(params.taskContext, liveResource.resourceId, 'update_field')
      }
      const liveVerified = this.resolveVerifiedMemberFeishuIdentity(
        params.memberId,
        liveResource.projectCode,
        liveResource.feishuAppId,
        liveResource.feishuTenantKey,
      )
      if (params.actorDeviceId !== undefined) {
        this.verifyActiveBoundDeviceLocked(params.actorDeviceId, liveVerified.memberId, 'Calling', 401)
      }
      if (`${liveVerified.openId}\0${liveVerified.personKey}` !== initialIdentityKey) {
        throw new CloudConnectorError(403, 'UNAUTHORIZED_MEMBER', 'Authenticated member Feishu binding changed during write preparation')
      }
      const liveWriteAuth = await this.resolveProviderAuth({
        resource: liveResource,
        memberId: liveVerified.memberId,
        personKey: liveVerified.personKey,
        feishuOpenId: liveVerified.openId,
        operation: 'update_field',
      })
      if (providerAuthFingerprint(liveWriteAuth) !== initialWriteAuthFingerprint) {
        throw new CloudConnectorError(401, 'CREDENTIAL_INVALID', 'Connector write credential changed during write preparation')
      }
      if (params.assertBeforeAccept !== undefined) {
        params.assertBeforeAccept()
      }
      if (preview.previewReadStatus === 'captured') {
        try {
          await this.reverifyLiveReadAccessLocked({
            resourceId: liveResource.resourceId,
            expectedResourceFingerprint: initialReadFingerprint,
            memberId: params.memberId,
            expectedIdentityKey: initialIdentityKey,
            expectedAuthFingerprint: previewReadAuthFingerprint,
            taskContext: params.taskContext,
          })
        } catch {
          // Read access, projection, or read credential was revoked during preview I/O; scrub captured read fields.
          preview = {
            projectedFields: null,
            currentFieldValue: null,
            proposedFieldValue: params.proposedValue,
            previewReadStatus: 'read_unavailable',
            recordDigest: null,
            previewedAt: this.nowIso(),
          }
        }
      }

      const nowMs = this.now()
      const nowIso = new Date(nowMs).toISOString()
      const record: CloudConnectorWriteRecord = cloudConnectorWriteRecordSchema.parse({
        writeId: randomUUID(),
        clientRequestId,
        bindingDigest,
        tenantId: this.tenantId(),
        projectCode: resource.projectCode,
        resourceId: resource.resourceId,
        connectorKind: 'feishu_base',
        operation: 'feishu_base_record_update',
        feishuAppId: resource.feishuAppId,
        feishuTenantKey: resource.feishuTenantKey,
        appToken: resource.appToken,
        tableId: resource.tableId,
        recordId: resource.recordId,
        fieldId: resource.writableField.fieldId,
        fieldName: resource.writableField.fieldName,
        proposedValue: params.proposedValue,
        proposedValueSha256,
        reason: params.reason?.trim() || null,
        taskId: params.taskContext?.taskId ?? null,
        deliveryKey: params.taskContext?.deliveryKey ?? null,
        revisionId: params.taskContext?.revisionId ?? null,
        generation: params.taskContext?.generation ?? null,
        employeeId: params.taskContext?.employeeId ?? null,
        audience,
        requesterMemberId: verified.memberId,
        requesterPersonKey: verified.personKey,
        requesterFeishuOpenId: verified.openId,
        preview,
        state: 'prepared',
        expiresAt: new Date(nowMs + this.prepareTtlMs).toISOString(),
        approval: null,
        rejectedByMemberId: null,
        rejectedAt: null,
        decisionReason: null,
        providerSupportsIdempotency: false,
        dispatchAttemptCount: 0,
        lastDispatchId: null,
        dispatchedAt: null,
        settledAt: null,
        observedWrittenValue: null,
        providerRequestId: null,
        lastErrorCode: null,
        lastErrorMessage: null,
        reconciliation: null,
        reconciledRetryCount: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
      })
      await this.writesTable.put(record.writeId, record)
      await this.appendAuditLocked({
        projectCode: record.projectCode,
        resourceId: record.resourceId,
        employeeId: record.employeeId,
        revisionId: record.revisionId,
        generation: record.generation,
        taskId: record.taskId,
        deliveryKey: record.deliveryKey,
        writeId: record.writeId,
        actorMemberId: verified.memberId,
        actorPersonKey: verified.personKey,
        operation: 'prepare_write',
        audience: record.audience,
        outcome: 'prepared',
        reasonCode: null,
      })
      return record
    })
  }

  /**
   * Issue a single-use, exact-binding Ed25519 device proof challenge for approving, rejecting,
   * or reconciling one connector write in Desktop's native confirmation broker.
   *
   * @param params - Target write ID, action, expected binding digest, and authenticated device identity.
   * @returns Single-use challenge payload to sign with the enrolled device private key.
   */
  async issueActionChallenge(params: {
    readonly writeId: string
    readonly action: 'approve' | 'reject' | 'reconcile'
    readonly expectedBindingDigest: string
    readonly deviceId: string
    readonly memberId: string
  }): Promise<{
    readonly challengeId: string
    readonly writeId: string
    readonly action: 'approve' | 'reject' | 'reconcile'
    readonly bindingDigest: string
    readonly canonicalMessage: string
    readonly expiresAt: string
  }> {
    return this.withStoreLock(async () => {
      const record = await this.loadWriteAndRefreshExpiryLocked(params.writeId)
      if (record.bindingDigest !== params.expectedBindingDigest) {
        throw new CloudConnectorError(409, 'BINDING_MISMATCH', 'Write bindingDigest does not match expected immutable target/value digest')
      }
      const resource = this.getResource(record.resourceId)
      const verified = this.resolveVerifiedMemberFeishuIdentity(
        params.memberId,
        record.projectCode,
        record.feishuAppId,
        record.feishuTenantKey,
      )
      this.verifyActiveBoundDeviceLocked(params.deviceId, verified.memberId, 'Calling', 401)
      if (params.action === 'reconcile') {
        if (record.state !== 'uncertain') {
          throw new CloudConnectorError(409, 'INVALID_STATE_TRANSITION', `Cannot reconcile write in state '${record.state}'`)
        }
        const isDesignatedApprover = resource !== undefined && resource.allowedApproverMemberIds.includes(verified.memberId)
        if (!isDesignatedApprover && verified.role !== 'admin') {
          throw new CloudConnectorError(403, 'NOT_DESIGNATED_APPROVER', 'Only a designated approver or active org administrator can reconcile uncertain writes')
        }
      } else {
        if (resource === undefined) {
          throw new CloudConnectorError(404, 'RESOURCE_NOT_FOUND', `Connector resource '${record.resourceId}' no longer exists`)
        }
        if (record.state === 'expired') {
          throw new CloudConnectorError(410, 'WRITE_EXPIRED', 'Prepared connector write has expired and cannot be approved')
        }
        if (record.state !== 'prepared') {
          throw new CloudConnectorError(409, 'INVALID_STATE_TRANSITION', `Cannot ${params.action} write in state '${record.state}'`)
        }
        if (resource.status !== 'active' || !resource.writeEnabled) {
          throw new CloudConnectorError(403, 'RESOURCE_REVOKED', `Connector resource '${resource.resourceId}' is no longer writable`)
        }
        this.assertResourceMatchesWriteBindingLocked(resource, record)
        if (!resource.allowedApproverMemberIds.includes(verified.memberId)) {
          throw new CloudConnectorError(403, 'NOT_DESIGNATED_APPROVER', `Member '${verified.memberId}' is not a designated approver for resource '${resource.resourceId}'`)
        }
      }

      const challengeId = randomUUID()
      const nonce = randomBytes(16).toString('hex')
      const expiresAt = new Date(this.now() + this.challengeTtlMs).toISOString()
      const canonicalMessage = [
        'octopus-connector-write-v1',
        params.action,
        record.writeId,
        record.bindingDigest,
        record.resourceId,
        record.recordId,
        record.fieldId,
        record.proposedValueSha256,
        params.deviceId,
        challengeId,
        nonce,
      ].join('\n')
      await this.challengesTable.put(challengeId, {
        challengeId,
        writeId: record.writeId,
        action: params.action,
        bindingDigest: record.bindingDigest,
        deviceId: params.deviceId,
        memberId: verified.memberId,
        nonce,
        canonicalMessage,
        expiresAt,
        consumedAt: null,
      })
      return {
        challengeId,
        writeId: record.writeId,
        action: params.action,
        bindingDigest: record.bindingDigest,
        canonicalMessage,
        expiresAt,
      }
    })
  }

  private verifyActionProofLocked(params: {
    readonly writeId: string
    readonly expectedAction: 'approve' | 'reject' | 'reconcile'
    readonly expectedBindingDigest: string
    readonly actionProof: ConnectorActionProof
  }): {
    readonly challenge: z.infer<typeof connectorActionChallengeSchema>
    readonly deviceId: string
    readonly memberId: string
  } {
    const challenge = this.challengesTable.get(params.actionProof.challengeId)
    if (challenge === undefined) {
      throw new CloudConnectorError(403, 'PROOF_INVALID', 'Unknown connector approval challenge')
    }
    if (challenge.consumedAt !== null) {
      throw new CloudConnectorError(409, 'PROOF_REPLAYED', 'Connector approval challenge has already been consumed')
    }
    if (Date.parse(challenge.expiresAt) <= this.now()) {
      throw new CloudConnectorError(410, 'PROOF_EXPIRED', 'Connector approval challenge has expired')
    }
    if (
      challenge.writeId !== params.writeId
      || challenge.action !== params.expectedAction
      || challenge.bindingDigest !== params.expectedBindingDigest
      || challenge.deviceId !== params.actionProof.deviceId
    ) {
      throw new CloudConnectorError(409, 'BINDING_MISMATCH', 'Action proof does not match write, action, device, or immutable bindingDigest')
    }
    const { deviceId: liveDeviceId, publicKeyPem: livePublicKeyPem } = this.verifyActiveBoundDeviceLocked(
      challenge.deviceId,
      challenge.memberId,
      'Approving',
      403,
    )
    const signatureValid = verifyDeviceKeySignature(
      livePublicKeyPem,
      challenge.canonicalMessage,
      params.actionProof.signatureBase64,
    )
    if (!signatureValid) {
      throw new CloudConnectorError(403, 'PROOF_INVALID', 'Invalid Ed25519 device signature on connector write approval proof')
    }
    return { challenge, deviceId: liveDeviceId, memberId: challenge.memberId }
  }

  private async consumeActionProofLocked(challenge: z.infer<typeof connectorActionChallengeSchema>): Promise<void> {
    await this.challengesTable.put(challenge.challengeId, {
      ...challenge,
      consumedAt: this.nowIso(),
    })
  }

  /**
   * Approve or reject a durable `prepared` connector write using a native-confirmed,
   * exact-binding signed `actionProof`. Binds the immutable approval to actor, operation,
   * target resource/table/record/field, value digest, and audience.
   *
   * @param params - Decision, expected immutable target/value bindings, and signed device actionProof.
   * @returns Updated durable write record (`approved` or `rejected`).
   */
  async decideWrite(params: {
    readonly writeId: string
    readonly decision: 'approve' | 'reject'
    readonly expectedBindingDigest: string
    readonly expectedResourceId?: string | undefined
    readonly expectedRecordId?: string | undefined
    readonly expectedFieldId?: string | undefined
    readonly expectedFieldName?: string | undefined
    readonly expectedProposedValueSha256?: string | undefined
    readonly expectedAudience?: 'private' | 'group' | undefined
    readonly reason?: string | null | undefined
    readonly actionProof: ConnectorActionProof
  }): Promise<CloudConnectorWriteRecord> {
    return this.withWriteLock(params.writeId, () => this.withStoreLock(async () => {
      const record = await this.loadWriteAndRefreshExpiryLocked(params.writeId)
      if (record.state === 'expired') {
        throw new CloudConnectorError(410, 'WRITE_EXPIRED', 'Prepared connector write has expired before approval')
      }
      if (record.state !== 'prepared') {
        throw new CloudConnectorError(409, 'INVALID_STATE_TRANSITION', `Cannot ${params.decision} connector write in state '${record.state}'`)
      }
      if (
        record.bindingDigest !== params.expectedBindingDigest
        || (params.expectedResourceId !== undefined && record.resourceId !== params.expectedResourceId)
        || (params.expectedRecordId !== undefined && record.recordId !== params.expectedRecordId)
        || (params.expectedFieldId !== undefined && record.fieldId !== params.expectedFieldId)
        || (params.expectedFieldName !== undefined && record.fieldName !== params.expectedFieldName)
        || (params.expectedProposedValueSha256 !== undefined && record.proposedValueSha256 !== params.expectedProposedValueSha256)
        || (params.expectedAudience !== undefined && record.audience !== params.expectedAudience)
      ) {
        throw new CloudConnectorError(409, 'BINDING_MISMATCH', 'Approval target, field, value, or audience does not match prepared write intent')
      }

      const proof = this.verifyActionProofLocked({
        writeId: record.writeId,
        expectedAction: params.decision,
        expectedBindingDigest: record.bindingDigest,
        actionProof: params.actionProof,
      })
      const resource = this.requireActiveResource(record.resourceId)
      if (!resource.writeEnabled) {
        throw new CloudConnectorError(403, 'WRITE_NOT_ENABLED', `Write operation is disabled on resource '${resource.resourceId}'`)
      }
      this.assertResourceMatchesWriteBindingLocked(resource, record)
      if (!resource.allowedApproverMemberIds.includes(proof.memberId)) {
        throw new CloudConnectorError(403, 'NOT_DESIGNATED_APPROVER', `Member '${proof.memberId}' is not a designated approver for resource '${resource.resourceId}'`)
      }
      const approverIdentity = this.resolveVerifiedMemberFeishuIdentity(
        proof.memberId,
        record.projectCode,
        record.feishuAppId,
        record.feishuTenantKey,
      )
      // Verify requester identity and optional task revision/capability grants are still live and unchanged.
      const requesterIdentity = this.resolveVerifiedMemberFeishuIdentity(
        record.requesterMemberId,
        record.projectCode,
        record.feishuAppId,
        record.feishuTenantKey,
      )
      if (`${requesterIdentity.openId}\0${requesterIdentity.personKey}` !== `${record.requesterFeishuOpenId}\0${record.requesterPersonKey}`) {
        throw new CloudConnectorError(403, 'UNAUTHORIZED_MEMBER', 'Requester Feishu binding changed or no longer matches prepared write actor')
      }
      if (
        record.taskId !== null
        && record.revisionId !== null
        && record.employeeId !== null
        && record.deliveryKey !== null
        && record.generation !== null
      ) {
        this.assertLiveTaskConnectorGrant({
          deliveryKey: record.deliveryKey,
          taskId: record.taskId,
          revisionId: record.revisionId,
          generation: record.generation,
          employeeId: record.employeeId,
          projectCode: record.projectCode,
          audience: record.audience,
          memberId: record.requesterMemberId,
          personKey: record.requesterPersonKey,
        }, record.resourceId, 'update_field')
      }

      await this.consumeActionProofLocked(proof.challenge)

      const nowMs = this.now()
      const nowIso = new Date(nowMs).toISOString()
      if (params.decision === 'reject') {
        const rejected: CloudConnectorWriteRecord = {
          ...record,
          state: 'rejected',
          rejectedByMemberId: approverIdentity.memberId,
          rejectedAt: nowIso,
          decisionReason: params.reason?.trim() || null,
          updatedAt: nowIso,
        }
        await this.writesTable.put(record.writeId, rejected)
        await this.appendAuditLocked({
          projectCode: record.projectCode,
          resourceId: record.resourceId,
          employeeId: record.employeeId,
          revisionId: record.revisionId,
          generation: record.generation,
          taskId: record.taskId,
          deliveryKey: record.deliveryKey,
          writeId: record.writeId,
          actorMemberId: approverIdentity.memberId,
          actorPersonKey: approverIdentity.personKey,
          operation: 'reject_write',
          audience: record.audience,
          outcome: 'rejected',
          reasonCode: null,
        })
        return rejected
      }

      const approval: CloudConnectorWriteApprovalRecord = cloudConnectorWriteApprovalSchema.parse({
        decision: 'approve',
        bindingDigest: record.bindingDigest,
        writeId: record.writeId,
        resourceId: record.resourceId,
        operation: 'feishu_base_record_update',
        feishuAppId: record.feishuAppId,
        feishuTenantKey: record.feishuTenantKey,
        appToken: record.appToken,
        tableId: record.tableId,
        recordId: record.recordId,
        fieldId: record.fieldId,
        fieldName: record.fieldName,
        proposedValueSha256: record.proposedValueSha256,
        audience: record.audience,
        approvedByMemberId: approverIdentity.memberId,
        approvedByPersonKey: approverIdentity.personKey,
        approvedByDeviceId: proof.deviceId,
        surface: 'desktop_broker',
        approvedAt: nowIso,
        expiresAt: new Date(nowMs + this.approvalTtlMs).toISOString(),
      })
      const approved: CloudConnectorWriteRecord = {
        ...record,
        state: 'approved',
        approval,
        decisionReason: params.reason?.trim() || null,
        updatedAt: nowIso,
      }
      await this.writesTable.put(record.writeId, approved)
      await this.appendAuditLocked({
        projectCode: record.projectCode,
        resourceId: record.resourceId,
        employeeId: record.employeeId,
        revisionId: record.revisionId,
        generation: record.generation,
        taskId: record.taskId,
        deliveryKey: record.deliveryKey,
        writeId: record.writeId,
        actorMemberId: approverIdentity.memberId,
        actorPersonKey: approverIdentity.personKey,
        operation: 'approve_write',
        audience: record.audience,
        outcome: 'approved',
        reasonCode: null,
      })
      return approved
    }))
  }

  private verifyLiveWriteDispatchAuthorityLocked(record: CloudConnectorWriteRecord): {
    readonly resource: CloudConnectorResourceRecord
    readonly requesterIdentity: {
      readonly memberId: string
      readonly role: 'admin' | 'member'
      readonly openId: string
      readonly personKey: string
    }
  } {
    const resource = this.requireActiveResource(record.resourceId)
    if (!resource.writeEnabled) {
      throw new CloudConnectorError(403, 'WRITE_NOT_ENABLED', `Write operation was disabled on resource '${resource.resourceId}'`)
    }
    this.assertResourceMatchesWriteBindingLocked(resource, record)
    if (record.approval === null || !resource.allowedApproverMemberIds.includes(record.approval.approvedByMemberId)) {
      throw new CloudConnectorError(403, 'NOT_DESIGNATED_APPROVER', 'Approving member is no longer a designated approver for this resource')
    }
    this.verifyActiveBoundDeviceLocked(
      record.approval.approvedByDeviceId,
      record.approval.approvedByMemberId,
      'Approving',
      403,
    )
    const approverIdentity = this.resolveVerifiedMemberFeishuIdentity(
      record.approval.approvedByMemberId,
      record.projectCode,
      record.feishuAppId,
      record.feishuTenantKey,
    )
    if (approverIdentity.personKey !== record.approval.approvedByPersonKey) {
      throw new CloudConnectorError(403, 'UNAUTHORIZED_MEMBER', 'Approver Feishu binding changed or no longer matches approved write')
    }
    const requesterIdentity = this.resolveVerifiedMemberFeishuIdentity(
      record.requesterMemberId,
      record.projectCode,
      record.feishuAppId,
      record.feishuTenantKey,
    )
    if (`${requesterIdentity.openId}\0${requesterIdentity.personKey}` !== `${record.requesterFeishuOpenId}\0${record.requesterPersonKey}`) {
      throw new CloudConnectorError(403, 'UNAUTHORIZED_MEMBER', 'Requester Feishu binding changed or no longer matches approved write actor')
    }
    if (
      record.taskId !== null
      && record.revisionId !== null
      && record.employeeId !== null
      && record.deliveryKey !== null
      && record.generation !== null
    ) {
      this.assertLiveTaskConnectorGrant({
        deliveryKey: record.deliveryKey,
        taskId: record.taskId,
        revisionId: record.revisionId,
        generation: record.generation,
        employeeId: record.employeeId,
        projectCode: record.projectCode,
        audience: record.audience,
        memberId: record.requesterMemberId,
        personKey: record.requesterPersonKey,
      }, record.resourceId, 'update_field')
    }
    return { resource, requesterIdentity }
  }

  private assertWriteExecutionCallerLocked(
    record: CloudConnectorWriteRecord,
    actorMemberId: string,
    expectedBindingDigest?: string,
    actorDeviceId?: string,
  ): void {
    if (expectedBindingDigest !== undefined && record.bindingDigest !== expectedBindingDigest) {
      throw new CloudConnectorError(409, 'BINDING_MISMATCH', 'Execution bindingDigest does not match approved write intent')
    }
    const activeCaller = this.deploymentStore.listActiveOrgMembers().find(m => m.memberId === actorMemberId)
    if (activeCaller === undefined || !activeCaller.authorizedProjects.includes(record.projectCode)) {
      throw new CloudConnectorError(403, 'UNAUTHORIZED_MEMBER', `Member '${actorMemberId}' is not authorized for project '${record.projectCode}'`)
    }
    if (this.deploymentStore.hasAllDevicesRevoked(activeCaller.memberId)) {
      throw new CloudConnectorError(403, 'UNAUTHORIZED_MEMBER', `All devices for member '${actorMemberId}' have been revoked`)
    }
    if (actorDeviceId !== undefined) {
      this.verifyActiveBoundDeviceLocked(actorDeviceId, activeCaller.memberId, 'Executing', 401)
    }
    const isRequester = actorMemberId === record.requesterMemberId
    const isApprover = record.approval?.approvedByMemberId === actorMemberId
    if (!isRequester && !isApprover && activeCaller.role !== 'admin') {
      throw new CloudConnectorError(
        403,
        'UNAUTHORIZED_MEMBER',
        'Only the write requester, approving member, or an org admin can execute an approved write',
      )
    }
  }

  private assertImmutableWriteBindingLocked(
    record: CloudConnectorWriteRecord,
    approval: NonNullable<CloudConnectorWriteRecord['approval']>,
  ): void {
    const recomputedValueSha = sha256Hex(record.proposedValue)
    const recomputedDigest = computeConnectorWriteBindingDigest({
      tenantId: record.tenantId,
      projectCode: record.projectCode,
      resourceId: record.resourceId,
      operation: record.operation,
      feishuAppId: record.feishuAppId,
      feishuTenantKey: record.feishuTenantKey,
      appToken: record.appToken,
      tableId: record.tableId,
      recordId: record.recordId,
      fieldId: record.fieldId,
      fieldName: record.fieldName,
      proposedValueSha256: recomputedValueSha,
      taskId: record.taskId,
      deliveryKey: record.deliveryKey,
      revisionId: record.revisionId,
      generation: record.generation,
      employeeId: record.employeeId,
      audience: record.audience,
      requesterMemberId: record.requesterMemberId,
      requesterPersonKey: record.requesterPersonKey,
    })
    if (
      recomputedValueSha !== record.proposedValueSha256
      || recomputedDigest !== record.bindingDigest
      || approval.bindingDigest !== record.bindingDigest
      || approval.proposedValueSha256 !== recomputedValueSha
      || approval.recordId !== record.recordId
      || approval.fieldId !== record.fieldId
      || approval.fieldName !== record.fieldName
      || approval.audience !== record.audience
    ) {
      throw new CloudConnectorError(409, 'BINDING_MISMATCH', 'Stored write payload or target diverges from immutable approval binding')
    }
  }

  /**
   * Execute an approved single-field Feishu Base write after finishing read-only provider
   * validation, then rechecking exact immutable bindings, approval freshness, live
   * resource/capability/participant grants, and delegated/gateway credentials immediately
   * before reserving `submitted` and dispatching the single provider mutation.
   *
   * Safe retry semantics:
   * - Already `settled`: returns the persisted settled record idempotently with zero provider calls.
   * - Already `submitted` or `uncertain`: refuses duplicate provider dispatch and returns `uncertain`.
   * - Finishes read-only provider identity/schema validation outside the store lock BEFORE the
   *   atomic authorization/freshness check and durable `submitted` reservation so revocation during
   *   read-only validation aborts with zero mutations.
   * - Persists `submitted` durably immediately BEFORE transmitting the single `PUT` so any
   *   interruption or restart recovers to `uncertain` with at most one provider operation.
   *
   * @param params - Write ID, authenticated executing member ID, and optional expected binding digest.
   * @returns Durable post-dispatch write record (`settled`, `uncertain`, or `failed`).
   */
  async executeWrite(params: {
    readonly writeId: string
    readonly actorMemberId: string
    readonly actorDeviceId?: string | undefined
    readonly expectedBindingDigest?: string | undefined
  }): Promise<{
    readonly record: CloudConnectorWriteRecord
    readonly idempotentReplay: boolean
  }> {
    return this.withWriteLock(params.writeId, async () => {
      // Phase 1: Validate caller, device, idempotency, immutable bindings, and live grants under store lock.
      const precheck = await this.withStoreLock(async () => {
        const record = await this.loadWriteAndRefreshExpiryLocked(params.writeId)
        this.assertWriteExecutionCallerLocked(
          record,
          params.actorMemberId,
          params.expectedBindingDigest,
          params.actorDeviceId,
        )

        if (record.state === 'settled' || record.state === 'uncertain') {
          return { kind: 'replay' as const, record }
        }
        if (record.state === 'submitted') {
          const recovered: CloudConnectorWriteRecord = {
            ...record,
            state: 'uncertain',
            lastErrorCode: 'IN_FLIGHT_AMBIGUOUS',
            lastErrorMessage: 'Write was already submitted without settlement; operator reconciliation required before any retry',
            updatedAt: this.nowIso(),
          }
          await this.writesTable.put(record.writeId, recovered)
          await this.appendAuditLocked({
            projectCode: record.projectCode,
            resourceId: record.resourceId,
            employeeId: record.employeeId,
            revisionId: record.revisionId,
            generation: record.generation,
            taskId: record.taskId,
            deliveryKey: record.deliveryKey,
            writeId: record.writeId,
            actorMemberId: params.actorMemberId,
            actorPersonKey: record.requesterPersonKey,
            operation: 'recover_interrupted',
            audience: record.audience,
            outcome: 'uncertain',
            reasonCode: 'IN_FLIGHT_AMBIGUOUS',
          })
          return { kind: 'replay' as const, record: recovered }
        }
        if (record.state === 'expired') {
          throw new CloudConnectorError(410, 'APPROVAL_EXPIRED', 'Connector write approval has expired; prepare and approve a fresh write')
        }
        if (record.state !== 'approved' || record.approval === null) {
          throw new CloudConnectorError(409, 'INVALID_STATE_TRANSITION', `Cannot execute connector write in state '${record.state}'`)
        }

        this.assertImmutableWriteBindingLocked(record, record.approval)
        const { resource, requesterIdentity } = this.verifyLiveWriteDispatchAuthorityLocked(record)
        return { kind: 'proceed' as const, record, resource, requesterIdentity }
      })

      if (precheck.kind === 'replay') {
        return { record: precheck.record, idempotentReplay: true }
      }

      // Phase 2: Resolve live credential and complete read-only provider identity/schema checks outside store lock.
      const auth = await this.resolveProviderAuth({
        resource: precheck.resource,
        memberId: precheck.requesterIdentity.memberId,
        personKey: precheck.requesterIdentity.personKey,
        feishuOpenId: precheck.requesterIdentity.openId,
        operation: 'update_field',
      })
      const verifiedAuthFingerprint = providerAuthFingerprint(auth)
      const prevalidation = await this.provider.validateUpdatePreconditions({
        appToken: precheck.record.appToken,
        tableId: precheck.record.tableId,
        recordId: precheck.record.recordId,
        writableField: precheck.resource.writableField,
        value: precheck.record.proposedValue,
        verifyFieldSchema: precheck.resource.verifyFieldSchema,
        auth,
      })

      // Phase 3: Atomically re-verify freshness, caller, immutable bindings, live grants, and
      // credential consistency immediately before durable `submitted` reservation and `PUT` dispatch.
      const phase3 = await this.withStoreLock(async () => {
        const latest = await this.loadWriteAndRefreshExpiryLocked(params.writeId)
        if (latest.state === 'expired') {
          await this.appendAuditLocked({
            projectCode: latest.projectCode,
            resourceId: latest.resourceId,
            employeeId: latest.employeeId,
            revisionId: latest.revisionId,
            generation: latest.generation,
            taskId: latest.taskId,
            deliveryKey: latest.deliveryKey,
            writeId: latest.writeId,
            actorMemberId: params.actorMemberId,
            actorPersonKey: latest.requesterPersonKey,
            operation: 'execute_write',
            audience: latest.audience,
            outcome: 'expired',
            reasonCode: 'APPROVAL_EXPIRED',
          })
          throw new CloudConnectorError(410, 'APPROVAL_EXPIRED', 'Connector write approval has expired')
        }
        if (latest.state !== 'approved' || latest.approval === null) {
          throw new CloudConnectorError(409, 'INVALID_STATE_TRANSITION', `Cannot execute connector write in state '${latest.state}'`)
        }
        let resource: CloudConnectorResourceRecord
        let requesterIdentity: {
          readonly memberId: string
          readonly role: 'admin' | 'member'
          readonly openId: string
          readonly personKey: string
        }
        try {
          this.assertWriteExecutionCallerLocked(
            latest,
            params.actorMemberId,
            params.expectedBindingDigest,
            params.actorDeviceId,
          )
          this.assertImmutableWriteBindingLocked(latest, latest.approval)
          const authority = this.verifyLiveWriteDispatchAuthorityLocked(latest)
          resource = authority.resource
          requesterIdentity = authority.requesterIdentity
          const freshAuth = await this.resolveProviderAuth({
            resource,
            memberId: requesterIdentity.memberId,
            personKey: requesterIdentity.personKey,
            feishuOpenId: requesterIdentity.openId,
            operation: 'update_field',
          })
          if (providerAuthFingerprint(freshAuth) !== verifiedAuthFingerprint) {
            throw new CloudConnectorError(
              401,
              'CREDENTIAL_INVALID',
              'Connector write credential changed after pre-mutation validation; retry execution with current credentials',
            )
          }
        } catch (error) {
          const mapped = this.mapCredentialError(error)
          await this.appendAuditLocked({
            projectCode: latest.projectCode,
            resourceId: latest.resourceId,
            employeeId: latest.employeeId,
            revisionId: latest.revisionId,
            generation: latest.generation,
            taskId: latest.taskId,
            deliveryKey: latest.deliveryKey,
            writeId: latest.writeId,
            actorMemberId: params.actorMemberId,
            actorPersonKey: latest.requesterPersonKey,
            operation: 'execute_write',
            audience: latest.audience,
            outcome: 'denied',
            reasonCode: mapped.code,
          })
          throw mapped
        }

        if (!('ok' in prevalidation)) {
          const failedAt = this.nowIso()
          const failed: CloudConnectorWriteRecord = {
            ...latest,
            state: 'failed',
            providerRequestId: prevalidation.providerRequestId,
            lastErrorCode: prevalidation.code,
            lastErrorMessage: redactConnectorSecrets(prevalidation.message).slice(0, 512),
            updatedAt: failedAt,
          }
          await this.writesTable.put(latest.writeId, failed)
          await this.appendAuditLocked({
            projectCode: latest.projectCode,
            resourceId: latest.resourceId,
            employeeId: latest.employeeId,
            revisionId: latest.revisionId,
            generation: latest.generation,
            taskId: latest.taskId,
            deliveryKey: latest.deliveryKey,
            writeId: latest.writeId,
            actorMemberId: params.actorMemberId,
            actorPersonKey: requesterIdentity.personKey,
            operation: 'execute_write',
            audience: latest.audience,
            outcome: 'failed',
            reasonCode: prevalidation.code,
          })
          return { kind: 'prevalidation_failed' as const, record: failed }
        }

        const dispatchId = randomUUID()
        const submittedAt = this.nowIso()
        const submitted: CloudConnectorWriteRecord = {
          ...latest,
          state: 'submitted',
          dispatchAttemptCount: latest.dispatchAttemptCount + 1,
          lastDispatchId: dispatchId,
          dispatchedAt: submittedAt,
          lastErrorCode: null,
          lastErrorMessage: null,
          updatedAt: submittedAt,
        }
        await this.writesTable.put(latest.writeId, submitted)
        await this.appendAuditLocked({
          projectCode: latest.projectCode,
          resourceId: latest.resourceId,
          employeeId: latest.employeeId,
          revisionId: latest.revisionId,
          generation: latest.generation,
          taskId: latest.taskId,
          deliveryKey: latest.deliveryKey,
          writeId: latest.writeId,
          actorMemberId: params.actorMemberId,
          actorPersonKey: requesterIdentity.personKey,
          operation: 'execute_write',
          audience: latest.audience,
          outcome: 'submitted',
          reasonCode: null,
        })
        return { kind: 'reserved' as const, submitted, resource, requesterIdentity }
      })

      if (phase3.kind === 'prevalidation_failed') {
        return { record: phase3.record, idempotentReplay: false }
      }

      const { submitted, resource, requesterIdentity } = phase3

      // Phase 4: Single provider PUT runs outside store lock with read-only checks already finished.
      if (this.hooks?.onBeforeProviderUpdate !== undefined) {
        await this.hooks.onBeforeProviderUpdate(submitted)
      }

      const providerResult = await this.provider.updateRecord({
        appToken: submitted.appToken,
        tableId: submitted.tableId,
        recordId: submitted.recordId,
        writableField: resource.writableField,
        value: submitted.proposedValue,
        verifyFieldSchema: resource.verifyFieldSchema,
        prevalidated: true,
        auth,
      })

      if (this.hooks?.onAfterProviderUpdateBeforeSettle !== undefined) {
        await this.hooks.onAfterProviderUpdateBeforeSettle(submitted)
      }

      // Phase 5: Durably settle outcome and append audit under store lock.
      return this.withStoreLock(async () => {
        const settledNow = this.nowIso()
        if (providerResult.kind === 'settled') {
          const settled: CloudConnectorWriteRecord = {
            ...submitted,
            state: 'settled',
            settledAt: settledNow,
            observedWrittenValue: providerResult.returnedValue,
            providerRequestId: providerResult.providerRequestId,
            lastErrorCode: null,
            lastErrorMessage: null,
            updatedAt: settledNow,
          }
          await this.writesTable.put(submitted.writeId, settled)
          await this.appendAuditLocked({
            projectCode: submitted.projectCode,
            resourceId: submitted.resourceId,
            employeeId: submitted.employeeId,
            revisionId: submitted.revisionId,
            generation: submitted.generation,
            taskId: submitted.taskId,
            deliveryKey: submitted.deliveryKey,
            writeId: submitted.writeId,
            actorMemberId: params.actorMemberId,
            actorPersonKey: requesterIdentity.personKey,
            operation: 'execute_write',
            audience: submitted.audience,
            outcome: 'settled',
            reasonCode: null,
          })
          return { record: settled, idempotentReplay: false }
        }

        if (providerResult.kind === 'failed') {
          const failed: CloudConnectorWriteRecord = {
            ...submitted,
            state: 'failed',
            providerRequestId: providerResult.providerRequestId,
            lastErrorCode: providerResult.code,
            lastErrorMessage: redactConnectorSecrets(providerResult.message).slice(0, 512),
            updatedAt: settledNow,
          }
          await this.writesTable.put(submitted.writeId, failed)
          await this.appendAuditLocked({
            projectCode: submitted.projectCode,
            resourceId: submitted.resourceId,
            employeeId: submitted.employeeId,
            revisionId: submitted.revisionId,
            generation: submitted.generation,
            taskId: submitted.taskId,
            deliveryKey: submitted.deliveryKey,
            writeId: submitted.writeId,
            actorMemberId: params.actorMemberId,
            actorPersonKey: requesterIdentity.personKey,
            operation: 'execute_write',
            audience: submitted.audience,
            outcome: 'failed',
            reasonCode: providerResult.code,
          })
          return { record: failed, idempotentReplay: false }
        }

        const uncertain: CloudConnectorWriteRecord = {
          ...submitted,
          state: 'uncertain',
          providerRequestId: providerResult.providerRequestId,
          lastErrorCode: providerResult.code,
          lastErrorMessage: redactConnectorSecrets(providerResult.message).slice(0, 512),
          updatedAt: settledNow,
        }
        await this.writesTable.put(submitted.writeId, uncertain)
        await this.appendAuditLocked({
          projectCode: submitted.projectCode,
          resourceId: submitted.resourceId,
          employeeId: submitted.employeeId,
          revisionId: submitted.revisionId,
          generation: submitted.generation,
          taskId: submitted.taskId,
          deliveryKey: submitted.deliveryKey,
          writeId: submitted.writeId,
          actorMemberId: params.actorMemberId,
          actorPersonKey: requesterIdentity.personKey,
          operation: 'execute_write',
          audience: submitted.audience,
          outcome: 'uncertain',
          reasonCode: providerResult.code,
        })
        return { record: uncertain, idempotentReplay: false }
      })
    })
  }

  /**
   * Explicitly reconcile an indeterminate (`uncertain`) non-idempotent connector write
   * after operator inspection via native-confirmed `actionProof`.
   *
   * @param params - Write ID, binding digest, reconciliation outcome, reason, and signed actionProof.
   * @returns Reconciled durable write record (`settled`, `cancelled`, or re-opened `approved`).
   */
  async reconcileWrite(params: {
    readonly writeId: string
    readonly expectedBindingDigest: string
    readonly outcome: CloudConnectorReconcileOutcome
    readonly reason: string
    readonly observedValue?: string | null | undefined
    readonly actionProof: ConnectorActionProof
  }): Promise<CloudConnectorWriteRecord> {
    return this.withWriteLock(params.writeId, () => this.withStoreLock(async () => {
      const record = await this.loadWriteAndRefreshExpiryLocked(params.writeId)
      if (record.state !== 'uncertain') {
        throw new CloudConnectorError(409, 'INVALID_STATE_TRANSITION', `Only 'uncertain' writes can be reconciled (current state: '${record.state}')`)
      }
      if (record.bindingDigest !== params.expectedBindingDigest) {
        throw new CloudConnectorError(409, 'BINDING_MISMATCH', 'Reconciliation bindingDigest does not match write intent')
      }
      const trimmedReason = params.reason.trim()
      if (trimmedReason.length === 0 || trimmedReason.length > 512) {
        throw new CloudConnectorError(400, 'VALUE_INVALID', 'Operator reconciliation requires a non-empty reason (1..512 chars)')
      }

      const proof = this.verifyActionProofLocked({
        writeId: record.writeId,
        expectedAction: 'reconcile',
        expectedBindingDigest: record.bindingDigest,
        actionProof: params.actionProof,
      })
      const resource = this.getResource(record.resourceId)
      const operatorIdentity = this.resolveVerifiedMemberFeishuIdentity(
        proof.memberId,
        record.projectCode,
        record.feishuAppId,
        record.feishuTenantKey,
      )
      const isDesignatedApprover = resource !== undefined && resource.allowedApproverMemberIds.includes(operatorIdentity.memberId)
      if (!isDesignatedApprover && operatorIdentity.role !== 'admin') {
        throw new CloudConnectorError(403, 'NOT_DESIGNATED_APPROVER', 'Only a designated approver or active org admin can reconcile uncertain writes')
      }

      const nowIso = this.nowIso()
      const reconciliation: CloudConnectorWriteReconciliationRecord = cloudConnectorWriteReconciliationSchema.parse({
        outcome: params.outcome,
        reconciledByMemberId: operatorIdentity.memberId,
        reconciledByPersonKey: operatorIdentity.personKey,
        reconciledByDeviceId: proof.deviceId,
        reconciledAt: nowIso,
        reason: trimmedReason,
        observedValueSha256: params.observedValue !== undefined && params.observedValue !== null
          ? sha256Hex(params.observedValue)
          : null,
      })

      let nextState: CloudConnectorWriteState
      let settledAt = record.settledAt
      let observedWrittenValue = record.observedWrittenValue
      let reconciledRetryCount = record.reconciledRetryCount

      if (params.outcome === 'confirmed_applied') {
        nextState = 'settled'
        settledAt = nowIso
        observedWrittenValue = params.observedValue ?? record.proposedValue
      } else if (params.outcome === 'confirmed_not_applied_cancel') {
        nextState = 'cancelled'
      } else {
        if (record.approval === null || Date.parse(record.approval.expiresAt) <= this.now()) {
          throw new CloudConnectorError(
            410,
            'APPROVAL_EXPIRED',
            'Original approval has expired; reconcile as cancelled and submit a fresh approval instead of retrying',
          )
        }
        if (resource === undefined || resource.status !== 'active' || !resource.writeEnabled) {
          throw new CloudConnectorError(403, 'RECONCILE_RETRY_DENIED', 'Resource is no longer active/writable; cannot reopen for retry')
        }
        this.assertResourceMatchesWriteBindingLocked(resource, record)
        this.verifyActiveBoundDeviceLocked(
          record.approval.approvedByDeviceId,
          record.approval.approvedByMemberId,
          'Approving',
          403,
        )
        nextState = 'approved'
        reconciledRetryCount += 1
      }

      await this.consumeActionProofLocked(proof.challenge)

      const updated: CloudConnectorWriteRecord = {
        ...record,
        state: nextState,
        settledAt,
        observedWrittenValue,
        reconciliation,
        reconciledRetryCount,
        lastErrorCode: nextState === 'approved' ? null : record.lastErrorCode,
        lastErrorMessage: nextState === 'approved' ? null : record.lastErrorMessage,
        updatedAt: nowIso,
      }
      await this.writesTable.put(record.writeId, updated)
      await this.appendAuditLocked({
        projectCode: record.projectCode,
        resourceId: record.resourceId,
        employeeId: record.employeeId,
        revisionId: record.revisionId,
        generation: record.generation,
        taskId: record.taskId,
        deliveryKey: record.deliveryKey,
        writeId: record.writeId,
        actorMemberId: operatorIdentity.memberId,
        actorPersonKey: operatorIdentity.personKey,
        operation: 'reconcile_write',
        audience: record.audience,
        outcome: 'reconciled',
        reasonCode: params.outcome,
      })
      return updated
    }))
  }

  private async loadWriteAndRefreshExpiryLocked(writeId: string): Promise<CloudConnectorWriteRecord> {
    const record = this.writesTable.get(writeId)
    if (record === undefined) {
      throw new CloudConnectorError(404, 'WRITE_NOT_FOUND', `Connector write '${writeId}' does not exist`)
    }
    const nowMs = this.now()
    if (record.state === 'prepared' && Date.parse(record.expiresAt) <= nowMs) {
      const expired: CloudConnectorWriteRecord = {
        ...record,
        state: 'expired',
        lastErrorCode: 'WRITE_EXPIRED',
        lastErrorMessage: 'Prepared connector write expired before approval',
        updatedAt: new Date(nowMs).toISOString(),
      }
      await this.writesTable.put(writeId, expired)
      return expired
    }
    if (record.state === 'approved' && record.approval !== null && Date.parse(record.approval.expiresAt) <= nowMs) {
      const expired: CloudConnectorWriteRecord = {
        ...record,
        state: 'expired',
        lastErrorCode: 'APPROVAL_EXPIRED',
        lastErrorMessage: 'Approved connector write expired before dispatch',
        updatedAt: new Date(nowMs).toISOString(),
      }
      await this.writesTable.put(writeId, expired)
      return expired
    }
    return record
  }

  private async refreshWriteExpiry(record: CloudConnectorWriteRecord): Promise<CloudConnectorWriteRecord> {
    const nowMs = this.now()
    const needsExpiry = (record.state === 'prepared' && Date.parse(record.expiresAt) <= nowMs)
      || (record.state === 'approved' && record.approval !== null && Date.parse(record.approval.expiresAt) <= nowMs)
    if (!needsExpiry) return record
    return this.withStoreLock(() => this.loadWriteAndRefreshExpiryLocked(record.writeId))
  }

  /**
   * Retrieve one durable connector write intent by ID, refreshing expiry state if elapsed.
   *
   * @param writeId - Connector write UUID.
   * @returns Durable write record, or undefined if not found.
   */
  async getWrite(writeId: string): Promise<CloudConnectorWriteRecord | undefined> {
    const record = this.writesTable.get(writeId)
    if (record === undefined) return undefined
    return this.refreshWriteExpiry(record)
  }

  /**
   * List durable connector write intents, optionally filtered by project, resource, task, or state.
   *
   * @param filter - Optional filter predicates.
   * @returns Write records sorted newest-first.
   */
  async listWrites(filter?: {
    readonly projectCode?: string | undefined
    readonly authorizedProjects?: readonly string[] | undefined
    readonly resourceId?: string | undefined
    readonly taskId?: string | undefined
    readonly state?: CloudConnectorWriteState | undefined
  }): Promise<CloudConnectorWriteRecord[]> {
    const out: CloudConnectorWriteRecord[] = []
    for (const [, raw] of this.writesTable.entries()) {
      const rec = await this.refreshWriteExpiry(raw)
      if (filter?.projectCode !== undefined && rec.projectCode !== filter.projectCode) continue
      if (filter?.authorizedProjects !== undefined && !filter.authorizedProjects.includes(rec.projectCode)) continue
      if (filter?.resourceId !== undefined && rec.resourceId !== filter.resourceId) continue
      if (filter?.taskId !== undefined && rec.taskId !== filter.taskId) continue
      if (filter?.state !== undefined && rec.state !== filter.state) continue
      out.push(rec)
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  /**
   * List structured typed connector record references recorded for a delivery or task.
   *
   * @param filter - Delivery key and/or task ID.
   * @returns Durable typed record references.
   */
  listTaskRecordRefs(filter: {
    readonly deliveryKey?: string | undefined
    readonly taskId?: string | undefined
  }): CloudTaskConnectorRecordRef[] {
    const out: CloudTaskConnectorRecordRef[] = []
    for (const [, rec] of this.taskRefsTable.entries()) {
      if (filter.deliveryKey !== undefined && rec.deliveryKey !== filter.deliveryKey) continue
      if (filter.taskId !== undefined && rec.taskId !== filter.taskId) continue
      out.push(rec)
    }
    return out
  }

  /**
   * Carry verified connector record references forward onto a new continuation or recall task so
   * mid-turn revocation is still enforced at `authorizeResult` and subsequent task/artifact reads.
   *
   * @param params - New task/delivery metadata and carried `connector:<resourceId>:<recordId>` citations.
   */
  async recordCarriedConnectorRecordRefs(params: {
    readonly deliveryKey: string
    readonly taskId: string
    readonly revisionId: string
    readonly generation: number
    readonly employeeId: string
    readonly projectCode: string
    readonly retrievedByMemberId: string
    readonly retrievedByPersonKey: string
    readonly sourceRefs: readonly string[]
  }): Promise<void> {
    const parsedRefs = params.sourceRefs
      .map(ref => parseConnectorSourceRef(ref))
      .filter((item): item is { readonly resourceId: string; readonly recordId: string } => item !== null)
    if (parsedRefs.length === 0) return
    await this.withStoreLock(async () => {
      for (const parsedRef of parsedRefs) {
        const resource = this.getResource(parsedRef.resourceId)
        if (resource === undefined || resource.projectCode !== params.projectCode) continue
        const digest = sha256Hex(`carried:${resource.resourceId}:${parsedRef.recordId}`)
        const refId = `cref_${sha256Hex(`${params.deliveryKey}:${resource.resourceId}:${parsedRef.recordId}:${digest}`).slice(0, 24)}`
        const recordRef = cloudTaskConnectorRecordRefSchema.parse({
          refId,
          deliveryKey: params.deliveryKey,
          taskId: params.taskId,
          revisionId: params.revisionId,
          generation: params.generation,
          employeeId: params.employeeId,
          projectCode: resource.projectCode,
          resourceId: resource.resourceId,
          connectorKind: 'feishu_base',
          feishuAppId: resource.feishuAppId,
          feishuTenantKey: resource.feishuTenantKey,
          appToken: resource.appToken,
          tableId: resource.tableId,
          recordId: parsedRef.recordId,
          projectedFieldIds: resource.readProjectionFields.map(f => f.fieldId),
          projectedFieldNames: resource.readProjectionFields.map(f => f.fieldName),
          retrievedByMemberId: params.retrievedByMemberId,
          retrievedByPersonKey: params.retrievedByPersonKey,
          retrievedAt: this.nowIso(),
          recordDigest: digest,
        })
        await this.taskRefsTable.put(`${params.deliveryKey}::${refId}`, recordRef)
      }
    })
  }

  /**
   * Recheck EVERY structured connector record reference contributed to a task/delivery against
   * EVERY live recipient's current readability right before final delivery.
   *
   * Fails closed and suppresses delivery if any referenced record is revoked, denied, or
   * unverifiable (`unknown` provider/network state or unresolvable recipient).
   *
   * @param params - Delivery/task identity, audience, optional explicit `connector:` refs, and live recipients.
   * @returns Allow verdict or concrete suppression reason code.
   */
  async verifyTaskRecordRefsForDelivery(params: {
    readonly deliveryKey?: string | undefined
    readonly taskId?: string | undefined
    readonly revisionId: string
    readonly employeeId: string
    readonly projectCode: string
    readonly audience: 'private' | 'group'
    readonly recipients: readonly DeliveryRecipientDescriptor[]
    readonly extraSourceRefs?: readonly string[] | undefined
  }): Promise<DeliveryRecordRefsVerdict> {
    const byKey = params.deliveryKey !== undefined
      ? this.listTaskRecordRefs({ deliveryKey: params.deliveryKey })
      : []
    const byTask = params.taskId !== undefined
      ? this.listTaskRecordRefs({ taskId: params.taskId })
      : []
    interface EffectiveCheckRef {
      readonly resourceId: string
      readonly recordId: string
      readonly appToken: string | null
      readonly tableId: string | null
      readonly feishuAppId: string | null
      readonly feishuTenantKey: string | null
      readonly generation: number | null
      readonly taskId: string | null
      readonly deliveryKey: string | null
      readonly retrievedByMemberId: string
      readonly retrievedByPersonKey: string
    }
    const dedup = new Map<string, EffectiveCheckRef>()
    for (const ref of [...byKey, ...byTask]) {
      dedup.set(`${ref.resourceId}::${ref.recordId}`, {
        resourceId: ref.resourceId,
        recordId: ref.recordId,
        appToken: ref.appToken,
        tableId: ref.tableId,
        feishuAppId: ref.feishuAppId,
        feishuTenantKey: ref.feishuTenantKey,
        generation: ref.generation,
        taskId: ref.taskId,
        deliveryKey: ref.deliveryKey,
        retrievedByMemberId: ref.retrievedByMemberId,
        retrievedByPersonKey: ref.retrievedByPersonKey,
      })
    }
    for (const rawRef of params.extraSourceRefs ?? []) {
      if (!rawRef.startsWith('connector:')) continue
      const parsed = parseConnectorSourceRef(rawRef)
      if (parsed === null) {
        return {
          allowed: false,
          code: 'CONNECTOR_RESOURCE_REVOKED',
          reason: `Malformed connector record reference '${rawRef}' cannot be verified`,
          checkedRefs: dedup.size + 1,
        }
      }
      const key = `${parsed.resourceId}::${parsed.recordId}`
      if (!dedup.has(key)) {
        dedup.set(key, {
          resourceId: parsed.resourceId,
          recordId: parsed.recordId,
          appToken: null,
          tableId: null,
          feishuAppId: null,
          feishuTenantKey: null,
          generation: null,
          taskId: params.taskId ?? null,
          deliveryKey: params.deliveryKey ?? null,
          retrievedByMemberId: params.recipients[0]?.memberId ?? '',
          retrievedByPersonKey: params.recipients[0]?.personKey ?? '',
        })
      }
    }
    const refs = [...dedup.values()]
    const first = refs[0]
    if (first === undefined) {
      return { allowed: true, checkedRefs: 0 }
    }
    const [firstRecipient] = params.recipients
    if (firstRecipient === undefined) {
      await this.appendAudit({
        projectCode: params.projectCode,
        resourceId: first.resourceId,
        employeeId: params.employeeId,
        revisionId: params.revisionId,
        generation: first.generation,
        taskId: params.taskId ?? first.taskId,
        deliveryKey: params.deliveryKey ?? first.deliveryKey,
        writeId: null,
        actorMemberId: null,
        actorPersonKey: null,
        operation: 'delivery_recheck',
        audience: params.audience,
        outcome: 'suppressed',
        reasonCode: 'RECIPIENT_SCOPE_UNVERIFIABLE',
      })
      return {
        allowed: false,
        code: 'RECIPIENT_SCOPE_UNVERIFIABLE',
        reason: 'Cannot verify live Feishu Base record readability for an empty or unresolved recipient audience',
        checkedRefs: refs.length,
      }
    }

    const verifiedChecks: Array<{
      readonly resourceId: string
      readonly generation: number | null
      readonly auditTaskId: string | null
      readonly auditDeliveryKey: string | null
      readonly taskContext: ConnectorTaskExecutionContext
      readonly memberId: string
      readonly recipientPersonKey: string
      readonly expectedResourceFingerprint: string
      readonly expectedIdentityKey: string
      readonly expectedAuthFingerprint: string
    }> = []

    for (const ref of refs) {
      const auditTaskId = params.taskId ?? ref.taskId
      const auditDeliveryKey = params.deliveryKey ?? ref.deliveryKey
      const resource = this.getResource(ref.resourceId)
      if (
        resource === undefined
        || resource.status !== 'active'
        || !resource.readEnabled
        || resource.projectCode !== params.projectCode
        || resource.recordId !== ref.recordId
        || (ref.appToken !== null && resource.appToken !== ref.appToken)
        || (ref.tableId !== null && resource.tableId !== ref.tableId)
        || (ref.feishuAppId !== null && resource.feishuAppId !== ref.feishuAppId)
        || (ref.feishuTenantKey !== null && resource.feishuTenantKey !== ref.feishuTenantKey)
      ) {
        await this.appendAudit({
          projectCode: params.projectCode,
          resourceId: ref.resourceId,
          employeeId: params.employeeId,
          revisionId: params.revisionId,
          generation: ref.generation,
          taskId: auditTaskId,
          deliveryKey: auditDeliveryKey,
          writeId: null,
          actorMemberId: null,
          actorPersonKey: null,
          operation: 'delivery_recheck',
          audience: params.audience,
          outcome: 'suppressed',
          reasonCode: 'CONNECTOR_RESOURCE_REVOKED',
        })
        return {
          allowed: false,
          code: 'CONNECTOR_RESOURCE_REVOKED',
          reason: `Referenced connector resource '${ref.resourceId}' was revoked or disabled before delivery`,
          checkedRefs: refs.length,
        }
      }

      const taskGrantCtx: ConnectorTaskExecutionContext = {
        deliveryKey: auditDeliveryKey ?? '',
        taskId: auditTaskId ?? '',
        revisionId: params.revisionId,
        generation: ref.generation ?? 0,
        employeeId: params.employeeId,
        projectCode: params.projectCode,
        audience: params.audience,
        memberId: ref.retrievedByMemberId,
        personKey: ref.retrievedByPersonKey,
      }
      // Check live revision and live connector capability grant (not masked by disablement).
      try {
        this.assertLiveTaskConnectorGrant(taskGrantCtx, ref.resourceId, 'read_record')
      } catch (error) {
        const mapped = this.mapCredentialError(error)
        await this.appendAudit({
          projectCode: params.projectCode,
          resourceId: ref.resourceId,
          employeeId: params.employeeId,
          revisionId: params.revisionId,
          generation: ref.generation,
          taskId: auditTaskId,
          deliveryKey: auditDeliveryKey,
          writeId: null,
          actorMemberId: null,
          actorPersonKey: null,
          operation: 'delivery_recheck',
          audience: params.audience,
          outcome: 'suppressed',
          reasonCode: mapped.code,
        })
        return { allowed: false, code: mapped.code, reason: mapped.message, checkedRefs: refs.length }
      }

      const expectedResourceFingerprint = resourceReadBindingFingerprint(resource)

      for (const recipient of params.recipients) {
        let memberId = recipient.memberId
        if (memberId === null) {
          const activeGrant = this.deploymentStore
            .listFeishuParticipantGrants({ projectCode: resource.projectCode, status: 'active' })
            .find(grant =>
              personKey(grant.person) === recipient.personKey
              && grant.appId === resource.feishuAppId
              && grant.person.tenantId === resource.feishuTenantKey,
            )
          if (activeGrant !== undefined) {
            memberId = activeGrant.memberId ?? null
          } else {
            const memberMatch = this.deploymentStore.listActiveOrgMembers().find(member =>
              member.authorizedProjects.includes(resource.projectCode)
              && member.feishuPerson !== undefined
              && member.feishuPerson !== null
              && personKey(member.feishuPerson) === recipient.personKey
              && member.feishuPerson.appId === resource.feishuAppId
              && member.feishuPerson.tenantId === resource.feishuTenantKey,
            )
            memberId = memberMatch?.memberId ?? null
          }
        }
        if (memberId === null) {
          await this.appendAudit({
            projectCode: params.projectCode,
            resourceId: ref.resourceId,
            employeeId: params.employeeId,
            revisionId: params.revisionId,
            generation: ref.generation,
            taskId: auditTaskId,
            deliveryKey: auditDeliveryKey,
            writeId: null,
            actorMemberId: null,
            actorPersonKey: recipient.personKey,
            operation: 'delivery_recheck',
            audience: params.audience,
            outcome: 'suppressed',
            reasonCode: 'RECIPIENT_UNVERIFIED',
          })
          return {
            allowed: false,
            code: 'RECIPIENT_UNVERIFIED',
            reason: `Recipient '${recipient.personKey}' has no active verified organization membership to read referenced record '${ref.recordId}'`,
            checkedRefs: refs.length,
          }
        }

        let auth: FeishuBaseProviderAuth
        let expectedIdentityKey: string
        try {
          const verified = this.resolveVerifiedMemberFeishuIdentity(
            memberId,
            resource.projectCode,
            resource.feishuAppId,
            resource.feishuTenantKey,
          )
          expectedIdentityKey = `${verified.openId}\0${verified.personKey}`
          auth = await this.resolveProviderAuth({
            resource,
            memberId: verified.memberId,
            personKey: verified.personKey,
            feishuOpenId: verified.openId,
            operation: 'read_record',
          })
        } catch (error) {
          const mapped = this.mapCredentialError(error)
          await this.appendAudit({
            projectCode: params.projectCode,
            resourceId: ref.resourceId,
            employeeId: params.employeeId,
            revisionId: params.revisionId,
            generation: ref.generation,
            taskId: auditTaskId,
            deliveryKey: auditDeliveryKey,
            writeId: null,
            actorMemberId: memberId,
            actorPersonKey: recipient.personKey,
            operation: 'delivery_recheck',
            audience: params.audience,
            outcome: 'suppressed',
            reasonCode: mapped.code,
          })
          return { allowed: false, code: mapped.code, reason: mapped.message, checkedRefs: refs.length }
        }

        const liveCheck = await this.provider.getRecord({
          appToken: resource.appToken,
          tableId: resource.tableId,
          recordId: resource.recordId,
          readProjectionFields: resource.readProjectionFields,
          verifyFieldSchema: false,
          auth,
        })
        if (liveCheck.kind !== 'ok') {
          const code = liveCheck.kind === 'denied' ? 'CONNECTOR_RECORD_REVOKED' : 'CONNECTOR_RECORD_UNVERIFIABLE'
          await this.appendAudit({
            projectCode: params.projectCode,
            resourceId: ref.resourceId,
            employeeId: params.employeeId,
            revisionId: params.revisionId,
            generation: ref.generation,
            taskId: auditTaskId,
            deliveryKey: auditDeliveryKey,
            writeId: null,
            actorMemberId: memberId,
            actorPersonKey: recipient.personKey,
            operation: 'delivery_recheck',
            audience: params.audience,
            outcome: 'suppressed',
            reasonCode: code,
          })
          return {
            allowed: false,
            code,
            reason: liveCheck.kind === 'denied'
              ? `Recipient '${memberId}' lost live read access to referenced record '${ref.recordId}' (${liveCheck.code})`
              : `Live readability of referenced record '${ref.recordId}' for recipient '${memberId}' is unknown (${liveCheck.code}); suppressing delivery`,
            checkedRefs: refs.length,
          }
        }
        verifiedChecks.push({
          resourceId: ref.resourceId,
          generation: ref.generation,
          auditTaskId,
          auditDeliveryKey,
          taskContext: taskGrantCtx,
          memberId,
          recipientPersonKey: recipient.personKey,
          expectedResourceFingerprint,
          expectedIdentityKey,
          expectedAuthFingerprint: providerAuthFingerprint(auth),
        })
      }
    }

    return this.withStoreLock(async () => {
      for (const check of verifiedChecks) {
        try {
          await this.reverifyLiveReadAccessLocked({
            resourceId: check.resourceId,
            expectedResourceFingerprint: check.expectedResourceFingerprint,
            memberId: check.memberId,
            expectedIdentityKey: check.expectedIdentityKey,
            expectedAuthFingerprint: check.expectedAuthFingerprint,
            taskContext: check.taskContext,
          })
        } catch (error) {
          const mapped = this.mapCredentialError(error)
          await this.appendAuditLocked({
            projectCode: params.projectCode,
            resourceId: check.resourceId,
            employeeId: params.employeeId,
            revisionId: params.revisionId,
            generation: check.generation,
            taskId: check.auditTaskId,
            deliveryKey: check.auditDeliveryKey,
            writeId: null,
            actorMemberId: check.memberId,
            actorPersonKey: check.recipientPersonKey,
            operation: 'delivery_recheck',
            audience: params.audience,
            outcome: 'suppressed',
            reasonCode: mapped.code,
          })
          return {
            allowed: false as const,
            code: mapped.code,
            reason: mapped.message,
            checkedRefs: refs.length,
          }
        }
      }
      await this.appendAuditLocked({
        projectCode: params.projectCode,
        resourceId: first.resourceId,
        employeeId: params.employeeId,
        revisionId: params.revisionId,
        generation: first.generation,
        taskId: params.taskId ?? first.taskId,
        deliveryKey: params.deliveryKey ?? first.deliveryKey,
        writeId: null,
        actorMemberId: firstRecipient.memberId,
        actorPersonKey: firstRecipient.personKey,
        operation: 'delivery_recheck',
        audience: params.audience,
        outcome: 'allowed',
        reasonCode: null,
      })
      return { allowed: true as const, checkedRefs: refs.length }
    })
  }

  /**
   * List redacted connector audit entries (most recent first).
   *
   * @param limit - Maximum entries to return (default 50).
   * @returns Redacted audit log entries.
   */
  listAuditEntries(limit: number = 50): CloudConnectorAuditEntry[] {
    const out = [...this.auditTable.entries()].map(([, entry]) => entry)
    return out.sort((a, b) => b.seq - a.seq).slice(0, Math.max(1, Math.min(limit, 200)))
  }

  /**
   * Build the versioned Phase D capability readiness snapshot served by `/v1/org/phase-d/capabilities`
   * and `/v1/admin/phase-d/capabilities`.
   *
   * @param options - Optional caller member ID and mounted tool flags.
   * @returns Redacted non-secret Phase D readiness snapshot.
   */
  async buildReadinessSnapshot(options: {
    readonly readToolRegistered: boolean
    readonly prepareWriteToolRegistered: boolean
    readonly callerMemberId?: string | undefined
    readonly authorizedProjects?: readonly string[] | undefined
  }): Promise<{
    version: 1
    tenantId: string
    connectorAuthSeq: number
    providerCapabilities: {
      supportsIdempotencyKey: false
      supportsCompareAndSet: false
      supportsFieldSchemaVerification: true
    }
    tools: {
      getRecordRegistered: boolean
      prepareUpdateRegistered: boolean
      qualified: boolean
    }
    resources: {
      resourceId: string
      connectorKind: 'feishu_base'
      label: string
      projectCode: string
      feishuAppId: string
      feishuTenantKey: string
      appToken: string
      tableId: string
      recordId: string
      readProjectionFields: FeishuBaseFieldBinding[]
      writableField: FeishuBaseWritableField
      authMode: ConnectorAuthMode
      status: 'active' | 'disabled' | 'revoked'
      readEnabled: boolean
      writeEnabled: boolean
      allowedApproverMemberIds: string[]
      callerCredentialConfigured: boolean
      callerCredentialExpired: boolean
      callerHasReadScope: boolean
      callerHasWriteScope: boolean
    }[]
    writeCounts: {
      prepared: number
      approved: number
      submitted: number
      settled: number
      uncertain: number
      failed: number
      rejected: number
      expired: number
      cancelled: number
    }
    disabledCapabilities: ConnectorCapabilityDisableState[]
    activeEmployeeGrants: {
      employeeId: string
      employeeName: string | null
      revisionId: string
      generation: number
      private: {
        resourceId: string
        connectorKind: 'feishu_base'
        readRecord: boolean
        updateField: boolean
      }[]
      group: {
        resourceId: string
        connectorKind: 'feishu_base'
        readRecord: boolean
        updateField: boolean
      }[]
    } | null
  }> {
    const resources = this.listResources(
      options.authorizedProjects !== undefined ? { authorizedProjects: options.authorizedProjects } : undefined,
    )
    const resourceViews = await Promise.all(resources.map(async (res) => {
      let callerCredentialConfigured = false
      let callerCredentialExpired = false
      let callerHasReadScope = false
      let callerHasWriteScope = false
      if (res.authMode === 'caller_scoped_gateway') {
        const gw = await this.credentialStore.getGatewayCredentialStatus(res.resourceId)
        callerCredentialConfigured = gw.configured
        callerCredentialExpired = gw.expired
        callerHasReadScope = gw.configured && !gw.expired
        callerHasWriteScope = gw.configured && !gw.expired
      } else if (options.callerMemberId !== undefined) {
        const cred = await this.credentialStore.getDelegatedCredentialStatus(res.resourceId, options.callerMemberId)
        callerCredentialConfigured = cred.configured
        callerCredentialExpired = cred.expired
        callerHasReadScope = cred.hasReadScope && !cred.expired
        callerHasWriteScope = cred.hasWriteScope && !cred.expired
      }
      return {
        resourceId: res.resourceId,
        connectorKind: res.connectorKind,
        label: res.label,
        projectCode: res.projectCode,
        feishuAppId: res.feishuAppId,
        feishuTenantKey: res.feishuTenantKey,
        appToken: res.appToken,
        tableId: res.tableId,
        recordId: res.recordId,
        readProjectionFields: [...res.readProjectionFields],
        writableField: { ...res.writableField },
        authMode: res.authMode,
        status: res.status,
        readEnabled: res.readEnabled,
        writeEnabled: res.writeEnabled,
        allowedApproverMemberIds: [...res.allowedApproverMemberIds],
        callerCredentialConfigured,
        callerCredentialExpired,
        callerHasReadScope,
        callerHasWriteScope,
      }
    }))

    const writes = await this.listWrites(
      options.authorizedProjects !== undefined ? { authorizedProjects: options.authorizedProjects } : undefined,
    )
    const writeCounts = {
      prepared: 0,
      approved: 0,
      submitted: 0,
      settled: 0,
      uncertain: 0,
      failed: 0,
      rejected: 0,
      expired: 0,
      cancelled: 0,
    }
    for (const w of writes) {
      writeCounts[w.state] += 1
    }

    const baseSnapshot = {
      version: 1 as const,
      tenantId: this.tenantId(),
      connectorAuthSeq: this.getConnectorAuthSeq(),
      providerCapabilities: FEISHU_BASE_PROVIDER_CAPABILITIES,
      tools: {
        getRecordRegistered: options.readToolRegistered,
        prepareUpdateRegistered: options.prepareWriteToolRegistered,
        qualified: options.readToolRegistered && options.prepareWriteToolRegistered,
      },
      resources: resourceViews,
      writeCounts,
      disabledCapabilities: this.listDisabledConnectorCapabilities(),
    }

    let activeEmployeeGrants: {
      employeeId: string
      employeeName: string | null
      revisionId: string
      generation: number
      private: {
        resourceId: string
        connectorKind: 'feishu_base'
        readRecord: boolean
        updateField: boolean
      }[]
      group: {
        resourceId: string
        connectorKind: 'feishu_base'
        readRecord: boolean
        updateField: boolean
      }[]
    } | null = null
    const activeRev = this.deploymentStore.currentActiveRevision()
    const activeState = this.deploymentStore.currentActiveState()
    const leadSeat = activeRev.manifest !== null && activeRev.manifest.sourceKind === 'employee'
      ? activeRev.manifest.seats.find(seat => seat.role === 'lead')
      : undefined
    if (
      activeRev.manifest !== null
      && leadSeat !== undefined
      && (options.authorizedProjects === undefined || options.authorizedProjects.includes(activeRev.projectCode))
    ) {
      const disabledForEmp = this.listDisabledConnectorCapabilities(activeRev.manifest.target.id)
      const approvedSeq = this.getRevisionApprovedAtConnectorSeq(activeRev.revisionId)
      const privRes = resolveEffectiveSeatCapabilities({
        manifestVersion: activeRev.manifest.manifestVersion,
        sourceKind: activeRev.manifest.sourceKind,
        seat: leadSeat,
        role: 'private',
        audience: 'private',
        connectorReadiness: baseSnapshot,
        disabledConnectorCapabilities: disabledForEmp,
        revisionApprovedAtConnectorSeq: approvedSeq,
      })
      const grpRes = resolveEffectiveSeatCapabilities({
        manifestVersion: activeRev.manifest.manifestVersion,
        sourceKind: activeRev.manifest.sourceKind,
        seat: leadSeat,
        role: 'private',
        audience: 'group',
        connectorReadiness: baseSnapshot,
        disabledConnectorCapabilities: disabledForEmp,
        revisionApprovedAtConnectorSeq: approvedSeq,
      })
      activeEmployeeGrants = {
        employeeId: activeRev.manifest.target.id,
        employeeName: activeRev.manifest.target.name,
        revisionId: activeRev.revisionId,
        generation: activeState.generation,
        private: privRes.effectiveConnectorGrants.map(g => ({ ...g })),
        group: grpRes.effectiveConnectorGrants.map(g => ({ ...g })),
      }
    }

    return {
      ...baseSnapshot,
      activeEmployeeGrants,
    }
  }
}

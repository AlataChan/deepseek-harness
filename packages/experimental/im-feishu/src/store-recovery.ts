/**
 * Verified pre-upgrade SQLite store backup, successor-format unit upgrade stamping with
 * monotonic recovery-cycle lineage, and fail-closed explicit operator binary-rollback
 * recovery preserving all acknowledged revocations across cross-schema (`v5 -> v4`) and
 * same-schema (`v5 -> v5`) rollbacks.
 *
 * Operator lifecycle semantics:
 * - Each `upgradeStoreWithVerifiedBackup` call advances the monotonic upgrade epoch stored
 *   in both `octopus_store_recovery_lineage` (inside the tenant SQLite database) and
 *   `revocations-carryforward.json`, retiring prior-cycle backups on schema advance while
 *   retaining same-cycle lower-schema backups across same-schema point upgrades.
 * - First-run rollback validates backup SHA-256 attribution against the current epoch's active
 *   backups before mutating any file, projects acknowledged revocations (including pre-backup
 *   and post-backup shared-employee revisions withdrawn and replaced before rollback, scoped
 *   strictly by immutable `revisionId`/`manifestDigest`), carries forward settled/suppressed
 *   pre-backup and post-backup deliveries across static checklist, standing-team, two-channel
 *   group-to-DM, and non-static `rev-0` pins plus same-schema `web_dispatch_audit` /
 *   `capability_disable_ops`, preserves independent per-channel settled/unsettled decisions on
 *   both `v5` and unmodified legacy `v4`, and transitions the store to `phase: 'rolled_back'`
 *   with cryptographic state digests.
 * - `upgradeStoreWithVerifiedBackup` reapplies any active rollback carry-forward ledger on
 *   both cross-schema (`v4 -> v5`) and same-schema (`v5 -> v5`) upgrades, resolves legacy
 *   unscoped/digest-omitted withdrawal evidence without invalidating authorized post-rollback
 *   replacements, persists withdrawn immutable shared-employee digests durably into
 *   `withdrawn_shared_publications`, and unwraps synthetic `v4` settlement guards before marking
 *   the ledger `consumed_by_upgrade`.
 * - Path classification enforces canonical containment and Linux live-root isolation across
 *   both in-place and out-of-place recovery: `--publish-root` (explicit or inferred) stays
 *   confined to `dirname(canonicalOutput)`, offline runs reject any target under live Linux
 *   service roots (`/var/lib/dsh-im`, `/etc/dsh-im`, `/etc/systemd/system`), out-of-place runs
 *   keep source, `--backup-dir`, and live paths strictly read-only, and auxiliary ingress/pointer
 *   backups stage next to the isolated output whenever `--backup-dir` must remain read-only.
 * - In-place retries against an active rollback succeed idempotently only when both tenant and
 *   previously verified ingress stores remain logically unchanged (including when ingress is
 *   omitted on retry, which verifies and preserves the prior ingress state identity).
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/store-recovery
 */

import { createHash, randomUUID } from 'node:crypto'
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import {
  CLOUD_CONNECTORS_DOMAIN_NAME,
  CLOUD_CONNECTORS_SCHEMA_VERSION,
  cloudConnectorResourceSchema,
  cloudConnectorWriteRecordSchema,
  connectorCapabilityDisableKey,
  type CloudConnectorResourceRecord,
  type CloudConnectorWriteRecord,
} from './cloud-connector-service.ts'
import {
  CLOUD_DEPLOYMENT_DOMAIN_NAME,
  CLOUD_DEPLOYMENT_SCHEMA_V5,
  CLOUD_DEPLOYMENT_SCHEMA_V6,
  CLOUD_DEPLOYMENT_SCHEMA_VERSION,
  boundFeishuGroupRouteSchema,
  capabilityDisableOpRecordSchema,
  projectCapabilityDisableOpRecordSchema,
  type BoundFeishuGroupRoute,
  type CapabilityDisableOpRecord,
  type ProjectCapabilityDisableOpRecord,
} from './cloud-deployment-store.ts'
import { deterministicUuid } from './cloud-org-schema.ts'
import { parseIngressDeliveryKey } from './delivery-identity.ts'
import { type VerifiedPerson } from './person-identity.ts'
import {
  capabilityDisableStateSchema,
  connectorCapabilityDisableStateSchema,
  projectCapabilityDisableStateSchema,
  type CapabilityDisableState,
  type CloudReleaseManifest,
  type ConnectorCapabilityDisableState,
  type ProjectCapabilityDisableState,
} from './cloud-release.ts'
import {
  CLOUD_SCHEDULES_DOMAIN_NAME,
  CLOUD_SCHEDULES_SCHEMA_V1,
  CLOUD_SCHEDULES_SCHEMA_V2,
  CLOUD_SCHEDULES_SCHEMA_VERSION,
  cloudScheduleOccurrenceRecordSchema,
  cloudScheduleOccurrenceRecordV1Schema,
  cloudScheduleRecordSchema,
  cloudScheduleRecordV1Schema,
  projectAgentIdentityRecordSchema,
  tenantScheduleCeilingsSchema,
  type CloudScheduleOccurrenceRecord,
  type CloudScheduleRecord,
  type ProjectAgentIdentityRecord,
  type TenantScheduleCeilingsRecord,
} from './cloud-schedule-service.ts'
import {
  INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME,
  INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V2,
  INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V3,
  INGRESS_DEPLOYMENT_ROUTE_SCHEMA_VERSION,
  INGRESS_PROJECT_SCHEDULED_DELIVERY_DOMAIN_NAME,
  INGRESS_PROJECT_SCHEDULED_DELIVERY_SCHEMA_VERSION,
  ingressPreparedRequestSchema,
  ingressProjectScheduledDeliveryAttemptSchema,
  ingressTenantRouteStateSchema,
  ingressTenantRouteStateV2Schema,
  type IngressGenerationSnapshot,
  type IngressProjectScheduledDeliveryAttemptRecord,
  type IngressTenantRouteState,
} from './ingress-route-state.ts'
import { TENANT_RECEIPT_DOMAIN_NAME } from './storage.ts'

const REVOKED_TOMBSTONE_TENANT_ID = '__revoked_before_binary_rollback__'
const REVOKED_TOMBSTONE_PROJECT_CODE = '__revoked__'
const REVOKED_TOMBSTONE_SNAPSHOT_VERSION = 'revoked-before-binary-rollback'
const REVOKED_TOMBSTONE_SNAPSHOT_PATH = '/nonexistent/revoked-before-binary-rollback'
const REVOKED_TOMBSTONE_MANIFEST_VERSION = 999_999
const REVOKED_TOMBSTONE_PROTOCOL_VERSION = 999_999
const REVOKED_TOMBSTONE_UPLOAD_PREFIX = 'revoked-before-binary-rollback:'
const RESERVED_DISK_SNAPSHOT_UPLOAD_PREFIX = 'reserved-disk-snapshot:'
const REV0_SETTLEMENT_GUARD_REV_ID = 'rev-settled-v4-guard'
const REV0_SETTLEMENT_GUARD_UPLOAD_ID = 'rev0-settled-v4-guard'
const REV0_PARTIAL_ALLOW_GUARD_REV_ID = 'rev-settled-v4-guard-partial'
const REV0_PARTIAL_ALLOW_GUARD_UPLOAD_ID = 'rev0-settled-v4-guard-partial'
const REV0_PARTIAL_GROUP_GUARD_REV_PREFIX = 'rev-settled-v4-guard-partial:'
const REV0_PARTIAL_GROUP_GUARD_UPLOAD_PREFIX = 'rev0-settled-v4-guard-partial:'
const TENANT_TASK_DOMAIN_NAME = 'im_tenant_task'
const GROUP_DM_DOMAIN_NAME = 'im_group_dm_routing'
const TEAM_EXECUTION_DOMAIN_NAME = 'im_team_execution'
const CLARIFICATION_DOMAIN_NAME = 'im_dm_clarification'
const LINUX_TENANT_SQLITE_RE = /^\/var\/lib\/dsh-im\/([a-z0-9][a-z0-9_-]{0,63})\/state\/tenant-runtime\.sqlite$/
const LINUX_DEFAULT_INGRESS_SQLITE = '/var/lib/dsh-im/ingress/state/ingress-routes.sqlite'
const LINUX_SERVICE_INGRESS_SQLITE = '/var/lib/dsh-im/ingress/ingress.sqlite'
const LINUX_CANONICAL_INGRESS_SQLITES = [LINUX_SERVICE_INGRESS_SQLITE, LINUX_DEFAULT_INGRESS_SQLITE] as const
const LINUX_ETC_ROOT = '/etc/dsh-im'
const LINUX_SYSTEMD_ROOT = '/etc/systemd/system'
const REVOKED_AT_LAST_ERROR_RE = /^Revoked before binary rollback \(revokedAt:\s*([^)]+)\)/
const ACTIVE_REVOKED_DEMOTION_LAST_ERROR = 'Active revision revoked before binary rollback; publish and activate a replacement revision'
const RECOVERY_LINEAGE_TABLE = 'octopus_store_recovery_lineage'
const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const CONNECTOR_CARRY_FORWARD_FILENAME = 'connector-revocations-carryforward.json'
const SCHEDULE_CARRY_FORWARD_FILENAME = 'schedule-revocations-carryforward.json'
const INGRESS_P2_CARRY_FORWARD_FILENAME = 'ingress-p2-carryforward.json'
const SCHEDULE_DOMAIN_TABLES = [
  'schedules',
  'occurrences',
  'identities',
  'tenant_ceilings',
  'action_challenges',
] as const
const CONNECTOR_DOMAIN_TABLES = [
  'meta',
  'resources',
  'capability_disables',
  'disable_ops',
  'revision_approvals',
  'write_intents',
  'action_challenges',
  'task_record_refs',
  'audit_log',
] as const

/** Validated manifest written beside each verified pre-upgrade or manual SQLite backup. */
export const storeBackupManifestSchema = z.object({
  version: z.literal(1),
  domain: z.string().min(1),
  schemaVersion: z.number().int().nonnegative(),
  tenantId: z.string().min(1).optional(),
  storeInstanceId: z.string().min(1).optional(),
  sourcePath: z.string().min(1),
  backupFileName: z.string().min(1),
  sha256: z.string().regex(SHA256_HEX_RE),
  bytes: z.number().int().positive(),
  createdAt: z.iso.datetime(),
}).strict()

/** Parsed pre-upgrade SQLite backup manifest. */
export type StoreBackupManifest = z.infer<typeof storeBackupManifestSchema>

/** Typed error raised when backup integrity, version compatibility, or recovery preconditions fail. */
export class StoreRecoveryError extends Error {
  /**
   * @param code - Closed recovery error code.
   * @param message - Safe diagnostic message.
   */
  constructor(
    readonly code:
      | 'BACKUP_MISSING'
      | 'BACKUP_INTEGRITY_FAILED'
      | 'BACKUP_VERSION_INCOMPATIBLE'
      | 'STORE_MISSING'
      | 'STORE_INVALID'
      | 'STORE_VERSION_NEWER'
      | 'ROLLBACK_PROJECTION_UNSAFE',
    message: string,
  ) {
    super(message)
    this.name = 'StoreRecoveryError'
  }
}

/** Scoped withdrawal identity for one shared employee bound to immutable publication revisions and manifest digests. */
export interface WithdrawnSharedEmployeeRecord {
  readonly employeeId: string
  readonly maxWithdrawnSourceRevision: number
  readonly withdrawnRevisionIds: readonly string[]
  readonly withdrawnManifestDigests?: readonly string[] | undefined
}

/** Acknowledged revocations extracted from a newer successor-format store during binary rollback. */
export interface PreservedRevocationsSummary {
  readonly highestAuthorizationSeq: number
  readonly highestMembershipAuthSeq?: number | undefined
  readonly capabilityDisables: readonly CapabilityDisableState[]
  readonly projectCapabilityDisables?: readonly ProjectCapabilityDisableState[] | undefined
  readonly revokedRevisionIds: readonly string[]
  readonly appliedRevokedRevisionIds: readonly string[]
  readonly revokedDeviceIds: readonly string[]
  readonly removedMemberIds: readonly string[]
  readonly revokedMemberSequences?: Readonly<Record<string, number>> | undefined
  readonly revokedMemberProjectFences?: Readonly<Record<string, readonly string[]>> | undefined
  readonly revokedProjectManagerKeys?: readonly string[] | undefined
  readonly revokedInvitationIds?: readonly string[] | undefined
  readonly rejectedEnrollmentIds?: readonly string[] | undefined
  readonly rejectedPublicationRequestIds?: readonly string[] | undefined
  readonly revokedParticipantGrantIds: readonly string[]
  readonly revokedAdminTokenIds: readonly string[]
  readonly disabledRouteIds: readonly string[]
  readonly withdrawnSharedEmployeeIds: readonly string[]
  readonly withdrawnSharedEmployees?: readonly WithdrawnSharedEmployeeRecord[] | undefined
  readonly suppressedPinnedDeliveryKeys: readonly string[]
  readonly purgedGenerationNumbers: readonly number[]
}

/** Newer records created after the pre-upgrade backup that require explicit operator reconciliation. */
export interface RollbackReconciliationReport {
  readonly newerRevisionIds: readonly string[]
  readonly newerPublicationRequestIds: readonly string[]
  readonly changedPublicationRequestIds: readonly string[]
  readonly newerPinnedDeliveryKeys: readonly string[]
  readonly newerWebDispatchAuditCount: number
  readonly newerMemberIds?: readonly string[] | undefined
  readonly changedMemberIds?: readonly string[] | undefined
  readonly newerDeviceIds?: readonly string[] | undefined
  readonly newerInvitationIds?: readonly string[] | undefined
  readonly newerEnrollmentIds?: readonly string[] | undefined
}

/** Summary of atomic ingress route store reconciliation performed during binary rollback. */
export interface IngressRollbackReconciliationSummary {
  readonly ingressSqlitePath: string
  readonly backupDir: string
  readonly backupSha256: string
  readonly tenantId: string | null
  readonly updated: boolean
  readonly activeRevisionId: string | null
  readonly activeGeneration: number | null
  readonly activeIngressEnabled: boolean | null
  readonly purgedGenerations: readonly number[]
  readonly purgedInFlightDeliveryKeys: readonly string[]
  readonly removedPreparedRequestIds: readonly string[]
  readonly downgradedFromSchemaVersion?: number | undefined
  readonly restoredIngressSchemaVersion?: number | undefined
  readonly carryForwardLedgerPath?: string | undefined
  readonly carryForwardLedgerSha256?: string | undefined
  readonly preservedFeishuGroupRouteIds?: readonly string[] | undefined
  readonly preservedProjectScheduledDeliveryKeys?: readonly string[] | undefined
}

/** Summary of P2 `im_cloud_schedules` preservation, v2 -> v1 rollback projection, and carry-forward ledger. */
export interface ScheduleRollbackReconciliationSummary {
  readonly carryForwardLedgerPath: string
  readonly carryForwardLedgerSha256: string
  readonly previousSchemaVersion: number | null
  readonly restoredSchemaVersion: number | null
  readonly preservedDisabledIdentityIds: readonly string[]
  readonly preservedRevokedIdentityIds: readonly string[]
  readonly preservedStoppedOrSuspendedScheduleIds: readonly string[]
  readonly preservedUncertainOccurrenceKeys: readonly string[]
  readonly newerProjectScheduleIdsRequiringReconciliation: readonly string[]
  readonly projectedIntoRestoredStore: boolean
}

/** Summary of snapshot version allocation and on-disk pointer reconciliation during binary rollback. */
export interface SnapshotRollbackReconciliationSummary {
  readonly publishRoot: string | null
  readonly onDiskSnapshotVersions: readonly string[]
  readonly preservedReferencedSnapshotVersions: readonly string[]
  readonly reservedRevisionIds: readonly string[]
  readonly reservedSnapshotVersions: readonly string[]
  readonly nextAllocatedRevisionId: string
  readonly nextAllocatedSnapshotVersion: string
  readonly previousCurrentPointer: string | null
  readonly reconciledCurrentPointer: string | null
  readonly currentPointerUpdated: boolean
  readonly currentPointerPath: string | null
  readonly currentPointerBackupPath: string | null
}

/** Summary of Phase D `im_cloud_connectors` preservation and reconciliation across binary rollback. */
export interface ConnectorRollbackReconciliationSummary {
  readonly carryForwardLedgerPath: string
  readonly carryForwardLedgerSha256: string
  readonly highestConnectorAuthSeq: number
  readonly highestAuditSeq: number
  readonly revokedResourceIds: readonly string[]
  readonly capabilityDisables: readonly ConnectorCapabilityDisableState[]
  readonly uncertainWriteIds: readonly string[]
  readonly newerResourceIds: readonly string[]
  readonly newerWriteIds: readonly string[]
  readonly settledWriteIds: readonly string[]
  readonly newerAuditCount: number
  readonly projectedIntoRestoredStore: boolean
  readonly acknowledgedUncertainWrites: boolean
}

/** Complete receipt returned by {@link recoverStoreForBinaryRollback}. */
export interface BinaryRollbackRecoveryResult {
  readonly restoredSqlitePath: string
  readonly restoredSchemaVersion: number
  readonly verifiedBackupSha256: string
  readonly carryForwardLedgerPath: string
  readonly carryForwardLedgerSha256: string
  readonly preservedRevocations: PreservedRevocationsSummary
  readonly reconciliation: RollbackReconciliationReport
  readonly ingressReconciliation?: IngressRollbackReconciliationSummary | undefined
  readonly snapshotReconciliation: SnapshotRollbackReconciliationSummary
  readonly connectorReconciliation?: ConnectorRollbackReconciliationSummary | undefined
  readonly scheduleReconciliation?: ScheduleRollbackReconciliationSummary | undefined
}

async function sha256File(path: string): Promise<{ readonly sha256: string; readonly bytes: number }> {
  const buf = await readFile(path)
  return {
    sha256: createHash('sha256').update(buf).digest('hex'),
    bytes: buf.byteLength,
  }
}

async function writeAtomicJson(path: string, value: unknown, mode = 0o600): Promise<string> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const text = `${JSON.stringify(value, null, 2)}\n`
  const tempPath = `${path}.tmp-${randomUUID()}`
  const handle = await open(tempPath, 'w', mode)
  try {
    await handle.writeFile(text, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(tempPath, path)
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function readUnitVersion(db: DatabaseSync, domainName: string): number {
  const row = readOptionalUnitVersion(db, domainName)
  if (row === undefined) {
    throw new StoreRecoveryError('STORE_INVALID', `SQLite store has no valid unit version row for '${domainName}'`)
  }
  return row
}

function readOptionalUnitVersion(db: DatabaseSync, domainName: string): number | undefined {
  const unitsTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'units'").get() as
    | { readonly name: string }
    | undefined
  if (unitsTable === undefined) return undefined
  const row = db.prepare('SELECT version FROM units WHERE name = ?').get(domainName) as
    | { readonly version: number }
    | undefined
  if (row === undefined) return undefined
  if (!Number.isInteger(row.version) || row.version < 0) {
    throw new StoreRecoveryError('STORE_INVALID', `SQLite store has an invalid unit version for '${domainName}'`)
  }
  return row.version
}

async function assertRegularNonSymlinkFile(path: string, missingCode: 'STORE_MISSING' | 'BACKUP_MISSING'): Promise<void> {
  const invalidCode = missingCode === 'BACKUP_MISSING' ? 'BACKUP_INTEGRITY_FAILED' : 'STORE_INVALID'
  let info
  try {
    info = await lstat(path)
  } catch {
    throw new StoreRecoveryError(missingCode, `SQLite file '${path}' does not exist`)
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new StoreRecoveryError(
      invalidCode,
      `SQLite path '${path}' must be a regular file, not a symlink or directory`,
    )
  }
  for (const suffix of ['-wal', '-shm']) {
    const sidecarPath = `${path}${suffix}`
    const sidecarStat = await lstat(sidecarPath).catch((error: unknown) => {
      if (isErrnoCode(error, 'ENOENT')) return null
      throw new StoreRecoveryError(
        invalidCode,
        `SQLite sidecar '${sidecarPath}' could not be inspected: ${formatErrorMessage(error)}. No files were modified.`,
      )
    })
    if (sidecarStat !== null && (sidecarStat.isSymbolicLink() || !sidecarStat.isFile())) {
      throw new StoreRecoveryError(
        invalidCode,
        `SQLite sidecar '${sidecarPath}' must be a regular file, not a symlink or directory. No files were modified.`,
      )
    }
  }
}

async function removeWalSidecars(sqlitePath: string): Promise<void> {
  for (const suffix of ['-wal', '-shm']) {
    try {
      await unlink(`${sqlitePath}${suffix}`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

function checkpointWalBestEffort(db: DatabaseSync): void {
  try {
    const modeRow = db.prepare('PRAGMA journal_mode').get() as { readonly journal_mode?: string } | undefined
    if (modeRow?.journal_mode?.toLowerCase() === 'wal') {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    }
  } catch {
    // Non-WAL or read-only handles do not require WAL checkpointing.
  }
}

function ensureDomainTable(db: DatabaseSync, domainName: string, table: string): string {
  const physical = `u_${domainName}_${table}`
  db.exec(`CREATE TABLE IF NOT EXISTS "${physical}" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`)
  return physical
}

function tableExists(db: DatabaseSync, domainName: string, table: string): boolean {
  const physical = `u_${domainName}_${table}`
  const exists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(physical) as
    | { readonly name: string }
    | undefined
  return exists !== undefined
}

function buildFailClosedV4Manifest(
  tenantId: string,
  projectCode: string,
  partialChannelAllow = false,
  options?: {
    readonly groupReadable?: boolean | undefined
    readonly groupDeliveryPolicy?: CloudReleaseManifest['desiredAudience']['groupDeliveryPolicy'] | undefined
    readonly readers?: readonly VerifiedPerson[] | undefined
  },
): CloudReleaseManifest {
  return {
    manifestVersion: REVOKED_TOMBSTONE_MANIFEST_VERSION,
    protocolVersion: REVOKED_TOMBSTONE_PROTOCOL_VERSION,
    tenantId,
    projectCode,
    guidelinesFile: '',
    sourceKind: 'employee',
    dispatchTarget: {
      kind: 'agent',
      assistantId: 'revoked-before-binary-rollback',
    },
    target: {
      id: 'revoked-before-binary-rollback',
      name: 'Revoked Before Binary Rollback',
      sourceRevision: 1,
    },
    seats: [{
      seatId: 'lead',
      sourceProfileId: 'revoked-before-binary-rollback',
      role: 'lead',
      name: 'Revoked',
      responsibility: 'Revoked before binary rollback',
      prompt: '',
      modelRoute: {
        provider: 'revoked',
        model: 'revoked',
      },
      modelCredentialRef: '',
      requiredTools: [],
      requiredSkills: [],
    }],
    files: [],
    desiredAudience: {
      dmMode: partialChannelAllow ? 'verified_grant_only' : 'disabled',
      groupReadable: options?.groupReadable ?? false,
      groupDeliveryPolicy: options?.groupDeliveryPolicy ?? (partialChannelAllow ? 'group_notice_and_dm' : 'dm_only'),
      approvers: [],
      readers: options?.readers ? [...options.readers] : [],
    },
  }
}

function isRev0PartialGroupGuardRevisionId(revId: string): boolean {
  return revId.startsWith(REV0_PARTIAL_GROUP_GUARD_REV_PREFIX)
    && revId.length > REV0_PARTIAL_GROUP_GUARD_REV_PREFIX.length
}

function isRev0SettlementGuardRevisionId(revId: string): boolean {
  return revId === REV0_SETTLEMENT_GUARD_REV_ID
    || revId === REV0_PARTIAL_ALLOW_GUARD_REV_ID
    || isRev0PartialGroupGuardRevisionId(revId)
}

function buildRev0PartialGroupGuardRevisionId(deliveryKey: string): string {
  const hash = createHash('sha256').update(deliveryKey).digest('hex').slice(0, 16)
  return `${REV0_PARTIAL_GROUP_GUARD_REV_PREFIX}${hash}`
}

function extractFeishuGroupDeliveryBinding(
  deliveryKey: string,
): { readonly chatId: string; readonly person: VerifiedPerson } | null {
  try {
    const identity = parseIngressDeliveryKey(deliveryKey)
    if (identity.provider !== 'feishu' || identity.chatType !== 'group') return null
    const person: VerifiedPerson = identity.senderIds?.open_id !== undefined
      ? { provider: 'feishu', appId: identity.appId, tenantId: identity.tenantId, family: 'open_id', value: identity.senderIds.open_id }
      : identity.senderIds?.union_id !== undefined
        ? { provider: 'feishu', appId: identity.appId, tenantId: identity.tenantId, family: 'union_id', value: identity.senderIds.union_id }
        : identity.senderIds?.user_id !== undefined
          ? { provider: 'feishu', appId: identity.appId, tenantId: identity.tenantId, family: 'user_id', value: identity.senderIds.user_id }
          : {
            provider: 'feishu',
            appId: identity.appId,
            tenantId: identity.tenantId,
            family: identity.senderFamily ?? 'open_id',
            value: identity.senderId,
          }
    return { chatId: identity.chatId, person }
  } catch {
    return null
  }
}

interface Rev0PartialGroupGuardSpec {
  readonly revisionId: string
  readonly uploadRequestId: string
  readonly tenantId: string
  readonly projectCode: string
  readonly groupReadable: boolean
  readonly groupDeliveryPolicy: CloudReleaseManifest['desiredAudience']['groupDeliveryPolicy']
  readonly reader: VerifiedPerson
}

function buildRev0PartialGroupGuardSpec(
  deliveryKey: string,
  pin: Record<string, unknown>,
  revisionId: string,
): Rev0PartialGroupGuardSpec | null {
  const binding = extractFeishuGroupDeliveryBinding(deliveryKey)
  if (binding === null) return null
  const suffix = revisionId.startsWith(REV0_PARTIAL_GROUP_GUARD_REV_PREFIX)
    ? revisionId.slice(REV0_PARTIAL_GROUP_GUARD_REV_PREFIX.length)
    : createHash('sha256').update(deliveryKey).digest('hex').slice(0, 16)
  const tenantId = typeof pin.tenantId === 'string' && pin.tenantId.length > 0
    ? pin.tenantId
    : REVOKED_TOMBSTONE_TENANT_ID
  const projectCode = typeof pin.projectCode === 'string' && pin.projectCode.length > 0
    ? pin.projectCode
    : REVOKED_TOMBSTONE_PROJECT_CODE
  const rawPolicy = pin.recipientPolicy
  const groupDeliveryPolicy: CloudReleaseManifest['desiredAudience']['groupDeliveryPolicy'] = rawPolicy === 'dm_only'
    || rawPolicy === 'approved_snapshot_to_group'
    || rawPolicy === 'group_notice_and_dm'
    ? rawPolicy
    : 'group_notice_and_dm'
  return {
    revisionId,
    uploadRequestId: `${REV0_PARTIAL_GROUP_GUARD_UPLOAD_PREFIX}${suffix}`,
    tenantId,
    projectCode,
    groupReadable: pin.groupReadable === true,
    groupDeliveryPolicy,
    reader: binding.person,
  }
}

function extractDeliveryKeyChatType(deliveryKey: string): string | null {
  try {
    return parseIngressDeliveryKey(deliveryKey).chatType ?? null
  } catch {
    return null
  }
}

function selectV4Rev0GuardRevisionId(params: {
  readonly deliveryKey: string
  readonly resultDeliveryStatus: unknown
  readonly groupNoticeStatus: unknown
  readonly mustBlockOnV4: boolean
  readonly ownedByNativeV4StaticRouter: boolean
  readonly rev0HasExecutableManifest: boolean
}): string | null {
  if (params.rev0HasExecutableManifest) return null
  if (params.mustBlockOnV4) return REV0_SETTLEMENT_GUARD_REV_ID
  if (params.ownedByNativeV4StaticRouter) return null
  const resultSettled = isSettledDeliveryStatus(params.resultDeliveryStatus)
  const groupSettled = isSettledDeliveryStatus(params.groupNoticeStatus)
  if (!resultSettled && !groupSettled) return null
  if (resultSettled && groupSettled) return REV0_SETTLEMENT_GUARD_REV_ID
  if (extractDeliveryKeyChatType(params.deliveryKey) === 'group') {
    return extractFeishuGroupDeliveryBinding(params.deliveryKey) !== null
      ? buildRev0PartialGroupGuardRevisionId(params.deliveryKey)
      : REV0_SETTLEMENT_GUARD_REV_ID
  }
  if (resultSettled && !groupSettled) {
    return REV0_SETTLEMENT_GUARD_REV_ID
  }
  return REV0_PARTIAL_ALLOW_GUARD_REV_ID
}

function stripV5FieldsFromPublicationRequest(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...record }
  if (typeof out.diffSummary === 'object' && out.diffSummary !== null && !Array.isArray(out.diffSummary)) {
    const diffCopy = { ...(out.diffSummary as Record<string, unknown>) }
    delete diffCopy.capabilityDiffs
    delete diffCopy.connectorCapabilityDiffs
    delete diffCopy.projectCapabilityDiffs
    out.diffSummary = diffCopy
  }
  if (typeof out.decision === 'object' && out.decision !== null && !Array.isArray(out.decision)) {
    const decCopy = { ...(out.decision as Record<string, unknown>) }
    delete decCopy.approvedAtSeq
    delete decCopy.approvedAtMembershipSeq
    out.decision = decCopy
  }
  return out
}

function stripV6FieldsFromPublicationRequest(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...record }
  if (typeof out.diffSummary === 'object' && out.diffSummary !== null && !Array.isArray(out.diffSummary)) {
    const diffCopy = { ...(out.diffSummary as Record<string, unknown>) }
    delete diffCopy.projectCapabilityDiffs
    out.diffSummary = diffCopy
  }
  if (typeof out.decision === 'object' && out.decision !== null && !Array.isArray(out.decision)) {
    const decCopy = { ...(out.decision as Record<string, unknown>) }
    delete decCopy.approvedAtMembershipSeq
    out.decision = decCopy
  }
  return out
}

function stripV6FieldsFromPinnedDelivery(pin: Record<string, unknown>): void {
  delete pin.projectCapabilityRevoked
  delete pin.pinnedAuthorizationSeq
  delete pin.pinnedMembershipAuthSeq
  delete pin.ownerMemberId
  delete pin.ownerPersonKey
}

const LEGACY_REMOVED_PLACEHOLDER_PROJECT = '__removed_before_rollback__'

function sanitizeRemovedMemberForV6(
  member: Record<string, unknown>,
  nowIso: string,
  reason = 'Removed or fenced before binary rollback',
): Record<string, unknown> {
  return {
    ...member,
    authorizedProjects: [],
    status: 'removed',
    updatedAt: typeof member.updatedAt === 'string' && member.updatedAt.length > 0 ? member.updatedAt : nowIso,
    removedAt: typeof member.removedAt === 'string' && member.removedAt.length > 0 ? member.removedAt : nowIso,
    removedByMemberId: typeof member.removedByMemberId === 'string' && member.removedByMemberId.length > 0
      ? member.removedByMemberId
      : 'system-rollback-recovery',
    removedReason: typeof member.removedReason === 'string' && member.removedReason.length > 0
      ? member.removedReason.slice(0, 256)
      : reason.slice(0, 256),
  }
}

function projectActiveMemberForTargetSchema(
  member: Record<string, unknown>,
  authorizedProjects: readonly string[],
  targetSchemaVersion: number,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    ...member,
    authorizedProjects: [...authorizedProjects],
  }
  if (targetSchemaVersion < CLOUD_DEPLOYMENT_SCHEMA_V6) {
    delete out.membershipUpdatedAtSeq
  }
  return out
}

function readStringArrayField(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0)
}

function stripConnectorDiffsFromPublicationRequest(record: Record<string, unknown>): Record<string, unknown> {
  if (typeof record.diffSummary !== 'object' || record.diffSummary === null || Array.isArray(record.diffSummary)) {
    return record
  }
  const diffCopy = { ...(record.diffSummary as Record<string, unknown>) }
  if (!('connectorCapabilityDiffs' in diffCopy)) return record
  delete diffCopy.connectorCapabilityDiffs
  return { ...record, diffSummary: diffCopy }
}

function extractManifestWebToolsAndEmployeeId(rev: Record<string, unknown>): {
  readonly employeeId: string | null
  readonly grantedWebTools: readonly ('web_search' | 'web_fetch')[]
} {
  const manifest = rev.manifest
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
    return { employeeId: null, grantedWebTools: [] }
  }
  const m = manifest as Record<string, unknown>
  const target = typeof m.target === 'object' && m.target !== null && !Array.isArray(m.target)
    ? m.target as Record<string, unknown>
    : null
  const employeeId = typeof target?.id === 'string' && target.id.length > 0 ? target.id : null
  const seats = Array.isArray(m.seats) ? m.seats : []
  const tools = new Set<'web_search' | 'web_fetch'>()
  for (const seat of seats) {
    if (typeof seat !== 'object' || seat === null || Array.isArray(seat)) continue
    const s = seat as Record<string, unknown>
    if (Array.isArray(s.requiredTools)) {
      const rawTools: readonly unknown[] = s.requiredTools
      for (const tool of rawTools) {
        if (tool === 'web_search' || tool === 'web_fetch') tools.add(tool)
      }
    }
    if (typeof s.webGrants === 'object' && s.webGrants !== null && !Array.isArray(s.webGrants)) {
      const grants = s.webGrants as Record<string, unknown>
      for (const audienceKey of ['private', 'group'] as const) {
        const aud = grants[audienceKey]
        if (typeof aud === 'object' && aud !== null && !Array.isArray(aud)) {
          const audObj = aud as Record<string, unknown>
          if (audObj.search === true) tools.add('web_search')
          if (audObj.fetch === true) tools.add('web_fetch')
        }
      }
    }
  }
  return { employeeId, grantedWebTools: [...tools] }
}

const withdrawnSharedEmployeeRecordSchema = z.object({
  employeeId: z.string().min(1),
  maxWithdrawnSourceRevision: z.number().int().nonnegative(),
  withdrawnRevisionIds: z.array(z.string().min(1)),
  withdrawnManifestDigests: z.array(z.string().regex(SHA256_HEX_RE)).optional(),
}).strict()

const verifiedUpgradeBackupRecordSchema = z.object({
  epoch: z.number().int().positive(),
  backupSha256: z.string().regex(SHA256_HEX_RE),
  previousSchemaVersion: z.number().int().nonnegative(),
  targetSchemaVersion: z.number().int().nonnegative(),
  recordedAt: z.iso.datetime(),
}).strict()

const upgradeLineageSchema = z.object({
  currentEpoch: z.number().int().positive(),
  phase: z.enum(['upgraded', 'rolled_back']),
  tenantId: z.string().min(1).optional(),
  storeInstanceId: z.string().min(1).optional(),
  activeRollbackBackupSha256: z.string().regex(SHA256_HEX_RE).optional(),
  activeRollbackSchemaVersion: z.number().int().nonnegative().optional(),
  activeBackupsBySchemaVersion: z.record(z.string().regex(/^\d+$/), verifiedUpgradeBackupRecordSchema),
  retiredBackupSha256s: z.array(z.string().regex(SHA256_HEX_RE)),
}).strict()

type VerifiedUpgradeBackupRecord = z.infer<typeof verifiedUpgradeBackupRecordSchema>
type UpgradeLineage = z.infer<typeof upgradeLineageSchema>

const carriedSettledDeliverySchema = z.object({
  deliveryKey: z.string().min(1),
  resultDeliveryStatus: z.enum(['pending', 'sent', 'unknown']),
  groupNoticeStatus: z.enum(['pending', 'sent', 'unknown']),
  webCapabilityRevoked: z.boolean().optional(),
  resultMessageId: z.string().min(1).nullable().optional(),
  resultDestination: z.string().min(1).nullable().optional(),
  carriedReceipt: z.record(z.string(), z.unknown()).nullable().optional(),
}).strict()

type CarriedSettledDeliveryRecord = z.infer<typeof carriedSettledDeliverySchema>

const carriedPostBackupDeliverySchema = z.object({
  deliveryKey: z.string().min(1),
  pin: z.record(z.string(), z.unknown()),
  suppressed: z.boolean().optional(),
  carriedReceipt: z.record(z.string(), z.unknown()).nullable().optional(),
}).strict()

type CarriedPostBackupDeliveryRecord = z.infer<typeof carriedPostBackupDeliverySchema>

const carriedWebDispatchAuditEntrySchema = z.object({
  key: z.string().min(1),
  record: z.record(z.string(), z.unknown()),
}).strict()

type CarriedWebDispatchAuditEntry = z.infer<typeof carriedWebDispatchAuditEntrySchema>

const carriedTaskDeliverySendSchema = z.object({
  taskKey: z.string().min(1),
  deliveryKey: z.string().min(1),
  status: z.enum(['sent', 'unknown', 'suppressed']),
  reason: z.string().nullable(),
  updatedAt: z.string().min(1).optional(),
  fullRecord: z.record(z.string(), z.unknown()).optional(),
}).strict()

type CarriedTaskDeliverySendRecord = z.infer<typeof carriedTaskDeliverySendSchema>

const carriedGroupDmDispatchSchema = z.object({
  deliveryKey: z.string().min(1),
  dmSendStatus: z.enum(['none', 'pending', 'sent', 'unknown', 'suppressed']),
  dmMessageId: z.string().nullable().optional(),
  groupNoticeStatus: z.enum(['none', 'pending', 'sent', 'unknown', 'suppressed']),
  groupNoticeMessageId: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
  updatedAt: z.string().min(1).optional(),
  fullRecord: z.record(z.string(), z.unknown()).optional(),
}).strict()

type CarriedGroupDmDispatchRecord = z.infer<typeof carriedGroupDmDispatchSchema>

const rollbackPreservedRevocationsSchema = z.object({
  highestAuthorizationSeq: z.number().int().nonnegative(),
  highestMembershipAuthSeq: z.number().int().nonnegative().optional(),
  capabilityDisables: z.array(capabilityDisableStateSchema),
  projectCapabilityDisables: z.array(projectCapabilityDisableStateSchema).optional(),
  revokedRevisionIds: z.array(z.string().min(1)),
  appliedRevokedRevisionIds: z.array(z.string().min(1)).optional(),
  revokedDeviceIds: z.array(z.string().min(1)).optional(),
  removedMemberIds: z.array(z.string().min(1)).optional(),
  revokedMemberSequences: z.record(z.string().min(1), z.number().int().nonnegative()).optional(),
  revokedMemberProjectFences: z.record(z.string().min(1), z.array(z.string().min(1))).optional(),
  revokedProjectManagerKeys: z.array(z.string().min(1)).optional(),
  revokedInvitationIds: z.array(z.string().min(1)).optional(),
  rejectedEnrollmentIds: z.array(z.string().min(1)).optional(),
  rejectedPublicationRequestIds: z.array(z.string().min(1)).optional(),
  revokedParticipantGrantIds: z.array(z.string().min(1)).optional(),
  revokedAdminTokenIds: z.array(z.string().min(1)).optional(),
  disabledRouteIds: z.array(z.string().min(1)).optional(),
  withdrawnSharedEmployeeIds: z.array(z.string().min(1)).optional(),
  withdrawnSharedEmployees: z.array(withdrawnSharedEmployeeRecordSchema).optional(),
  suppressedPinnedDeliveryKeys: z.array(z.string().min(1)).optional(),
  purgedGenerationNumbers: z.array(z.number().int().nonnegative()).optional(),
}).strict()

const rollbackReconciliationReportSchema = z.object({
  newerRevisionIds: z.array(z.string().min(1)),
  newerPublicationRequestIds: z.array(z.string().min(1)),
  changedPublicationRequestIds: z.array(z.string().min(1)),
  newerPinnedDeliveryKeys: z.array(z.string().min(1)),
  newerWebDispatchAuditCount: z.number().int().nonnegative(),
  newerMemberIds: z.array(z.string().min(1)).optional(),
  changedMemberIds: z.array(z.string().min(1)).optional(),
  newerDeviceIds: z.array(z.string().min(1)).optional(),
  newerInvitationIds: z.array(z.string().min(1)).optional(),
  newerEnrollmentIds: z.array(z.string().min(1)).optional(),
}).strict()

const rollbackIngressReconciliationSchema = z.object({
  ingressSqlitePath: z.string().min(1),
  backupDir: z.string().min(1),
  backupSha256: z.string().regex(SHA256_HEX_RE),
  tenantId: z.string().nullable(),
  updated: z.boolean(),
  activeRevisionId: z.string().nullable(),
  activeGeneration: z.number().int().nullable(),
  activeIngressEnabled: z.boolean().nullable(),
  purgedGenerations: z.array(z.number().int()),
  purgedInFlightDeliveryKeys: z.array(z.string()),
  removedPreparedRequestIds: z.array(z.string()),
  downgradedFromSchemaVersion: z.number().int().positive().optional(),
  restoredIngressSchemaVersion: z.number().int().positive().optional(),
  carryForwardLedgerPath: z.string().min(1).optional(),
  carryForwardLedgerSha256: z.string().regex(SHA256_HEX_RE).optional(),
  preservedFeishuGroupRouteIds: z.array(z.string()).optional(),
  preservedProjectScheduledDeliveryKeys: z.array(z.string()).optional(),
}).strict()

const rollbackCarryForwardLedgerSchema = z.object({
  version: z.literal(1),
  domain: z.string().min(1),
  lifecycleState: z.enum(['active_rollback', 'consumed_by_upgrade']).optional(),
  consumedAt: z.iso.datetime().optional(),
  restoredSchemaVersion: z.number().int().nonnegative(),
  verifiedBackupSha256: z.string().regex(SHA256_HEX_RE),
  restoredStateSha256: z.string().regex(SHA256_HEX_RE).optional(),
  ingressRestoredStateSha256: z.string().regex(SHA256_HEX_RE).optional(),
  carriedSettledDeliveries: z.array(carriedSettledDeliverySchema).optional(),
  carriedPostBackupDeliveries: z.array(carriedPostBackupDeliverySchema).optional(),
  carriedWebDispatchAuditEntries: z.array(carriedWebDispatchAuditEntrySchema).optional(),
  carriedTaskDeliverySends: z.array(carriedTaskDeliverySendSchema).optional(),
  carriedGroupDmDispatches: z.array(carriedGroupDmDispatchSchema).optional(),
  carriedTeamDeliverySends: z.array(carriedTaskDeliverySendSchema).optional(),
  carriedRemovedMembers: z.array(carriedWebDispatchAuditEntrySchema).optional(),
  carriedInvitationTransitions: z.array(carriedWebDispatchAuditEntrySchema).optional(),
  carriedEnrollmentTransitions: z.array(carriedWebDispatchAuditEntrySchema).optional(),
  carriedPublicationRequestTransitions: z.array(carriedWebDispatchAuditEntrySchema).optional(),
  preservedCapabilityDisableOps: z.array(capabilityDisableOpRecordSchema).optional(),
  preservedProjectCapabilityDisableOps: z.array(projectCapabilityDisableOpRecordSchema).optional(),
  upgradeLineage: upgradeLineageSchema.optional(),
  recordedAt: z.iso.datetime(),
  preservedRevocations: rollbackPreservedRevocationsSchema,
  reconciliation: rollbackReconciliationReportSchema,
  ingressReconciliation: rollbackIngressReconciliationSchema.optional(),
}).strict()

type RollbackCarryForwardLedger = z.infer<typeof rollbackCarryForwardLedgerSchema>

const connectorDisableOpCarrySchema = z.object({
  operationId: z.string().min(1),
  employeeId: z.string().min(1),
  resourceId: z.string().min(1),
  operation: z.enum(['read_record', 'update_field']),
  audience: z.enum(['private', 'group']),
  disabledAtSeq: z.number().int().positive(),
  recordedAt: z.iso.datetime(),
}).strict()

type ConnectorDisableOpCarryRecord = z.infer<typeof connectorDisableOpCarrySchema>

const connectorReconciliationSummarySchema = z.object({
  newerResourceIds: z.array(z.string().min(1)),
  revokedResourceIds: z.array(z.string().min(1)),
  newerWriteIds: z.array(z.string().min(1)),
  uncertainWriteIds: z.array(z.string().min(1)),
  settledWriteIds: z.array(z.string().min(1)),
  newerAuditCount: z.number().int().nonnegative(),
}).strict()

const connectorCarryForwardLedgerSchema = z.object({
  version: z.literal(1),
  domain: z.literal(CLOUD_CONNECTORS_DOMAIN_NAME),
  lifecycleState: z.enum(['active_rollback', 'consumed_by_upgrade']),
  consumedAt: z.iso.datetime().optional(),
  verifiedBackupSha256: z.string().regex(SHA256_HEX_RE),
  recordedAt: z.iso.datetime(),
  highestConnectorAuthSeq: z.number().int().nonnegative(),
  highestAuditSeq: z.number().int().nonnegative(),
  acknowledgedUncertainWrites: z.boolean(),
  revokedResources: z.array(cloudConnectorResourceSchema),
  capabilityDisables: z.array(connectorCapabilityDisableStateSchema),
  disableOps: z.array(connectorDisableOpCarrySchema),
  uncertainWrites: z.array(cloudConnectorWriteRecordSchema),
  reconciliation: connectorReconciliationSummarySchema,
}).strict()

type ConnectorCarryForwardLedger = z.infer<typeof connectorCarryForwardLedgerSchema>

function validateUpgradeLineageInvariants(lineage: UpgradeLineage, label: string): void {
  const activeShas = new Set<string>()
  for (const [verKey, rec] of Object.entries(lineage.activeBackupsBySchemaVersion)) {
    if (String(rec.previousSchemaVersion) !== verKey) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `${label} has mismatched active backup schema key '${verKey}' vs previousSchemaVersion ${rec.previousSchemaVersion}. No files were modified.`,
      )
    }
    if (rec.epoch > lineage.currentEpoch) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `${label} has active backup epoch ${rec.epoch} exceeding currentEpoch ${lineage.currentEpoch}. No files were modified.`,
      )
    }
    activeShas.add(rec.backupSha256)
  }
  for (const retiredSha of lineage.retiredBackupSha256s) {
    if (activeShas.has(retiredSha)) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `${label} lists backup '${retiredSha}' as both active and retired. No files were modified.`,
      )
    }
  }
  if (lineage.phase === 'rolled_back') {
    if (lineage.activeRollbackBackupSha256 === undefined || lineage.activeRollbackSchemaVersion === undefined) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `${label} is in 'rolled_back' phase without activeRollbackBackupSha256 and activeRollbackSchemaVersion. No files were modified.`,
      )
    }
  } else if (lineage.activeRollbackBackupSha256 !== undefined || lineage.activeRollbackSchemaVersion !== undefined) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `${label} is in 'upgraded' phase but carries active rollback fields. No files were modified.`,
    )
  }
}

function upgradeLineageEquals(a: UpgradeLineage, b: UpgradeLineage): boolean {
  return JSON.stringify(canonicalizeJsonValue(a)) === JSON.stringify(canonicalizeJsonValue(b))
}

function readRecoveryLineageFromDb(db: DatabaseSync, domainName: string, label: string): UpgradeLineage | undefined {
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(RECOVERY_LINEAGE_TABLE) as
    | { readonly name: string }
    | undefined
  if (table === undefined) return undefined
  const row = db.prepare(`SELECT value FROM "${RECOVERY_LINEAGE_TABLE}" WHERE domain = ?`).get(domainName) as
    | { readonly value: string }
    | undefined
  if (row === undefined) return undefined
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(row.value)
  } catch {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `${label} recovery lineage for domain '${domainName}' contains malformed JSON. No files were modified.`,
    )
  }
  const parsed = upgradeLineageSchema.safeParse(parsedJson)
  if (!parsed.success) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `${label} recovery lineage for domain '${domainName}' failed strict schema validation. No files were modified.`,
    )
  }
  validateUpgradeLineageInvariants(parsed.data, `${label} recovery lineage`)
  return parsed.data
}

function writeRecoveryLineageToDb(db: DatabaseSync, domainName: string, lineage: UpgradeLineage): void {
  db.exec(`CREATE TABLE IF NOT EXISTS "${RECOVERY_LINEAGE_TABLE}" (domain TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`)
  db.prepare(`INSERT INTO "${RECOVERY_LINEAGE_TABLE}" (domain, value) VALUES (?, ?) ON CONFLICT(domain) DO UPDATE SET value = excluded.value`)
    .run(domainName, JSON.stringify(lineage))
}

interface StoreOwnershipIdentity {
  readonly tenantId: string | null
  readonly organizationId: string | null
  readonly storeInstanceId: string | null
}

function extractStoreOwnershipIdentity(
  db: DatabaseSync,
  domainName: string,
  label: string,
  lineage?: UpgradeLineage,
): StoreOwnershipIdentity {
  const tenantIds = new Set<string>()
  const addTenant = (candidate: unknown): void => {
    if (typeof candidate === 'string' && candidate.length > 0 && candidate !== REVOKED_TOMBSTONE_TENANT_ID) {
      tenantIds.add(candidate)
    }
  }
  const activeState = readTableEntries(db, domainName, 'active_state')
  addTenant(activeState.get('current')?.tenantId)
  const orgState = readTableEntries(db, domainName, 'org_state')
  const orgCurrent = orgState.get('current')
  addTenant(orgCurrent?.tenantId)
  const organizationId = typeof orgCurrent?.organizationId === 'string' && orgCurrent.organizationId.length > 0
    ? orgCurrent.organizationId
    : null
  const revisions = readTableEntries(db, domainName, 'revisions')
  for (const rev of revisions.values()) {
    addTenant(rev.tenantId)
  }
  addTenant(lineage?.tenantId)
  if (tenantIds.size > 1) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `${label} contains conflicting tenant identities (${[...tenantIds].sort().join(', ')}). No files were modified.`,
    )
  }
  const [tenantId] = tenantIds
  return {
    tenantId: tenantId ?? null,
    organizationId,
    storeInstanceId: lineage?.storeInstanceId ?? null,
  }
}

interface MutableScopedWithdrawal {
  maxWithdrawnSourceRevision: number
  withdrawnRevisionIds: Set<string>
  withdrawnManifestDigests: Set<string>
}

function extractSharedEmployeeRevisionMeta(entry: Record<string, unknown>): {
  readonly revisionId: string | null
  readonly sourceRevision: number | null
  readonly publishedRevisionIds: readonly string[]
} {
  const empObj = typeof entry.employee === 'object' && entry.employee !== null && !Array.isArray(entry.employee)
    ? entry.employee as Record<string, unknown>
    : null
  const revisionId = typeof empObj?.revisionId === 'string' && empObj.revisionId.length > 0 ? empObj.revisionId : null
  const sourceRevision = typeof empObj?.sourceRevision === 'number'
    && Number.isInteger(empObj.sourceRevision)
    && empObj.sourceRevision >= 0
    ? empObj.sourceRevision
    : null
  const publishedRevisionIds = Array.isArray(entry.publishedRevisionIds)
    ? entry.publishedRevisionIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : []
  return { revisionId, sourceRevision, publishedRevisionIds }
}

function readValidManifestDigestForRevision(
  revisions: ReadonlyMap<string, Record<string, unknown>>,
  revisionId: string | null,
): string | null {
  if (revisionId === null) return null
  const rev = revisions.get(revisionId)
  if (rev === undefined) return null
  if (typeof rev.manifestDigest === 'string' && SHA256_HEX_RE.test(rev.manifestDigest) && rev.manifestDigest !== '0'.repeat(64)) {
    return rev.manifestDigest
  }
  return null
}

function mergeScopedWithdrawalRecord(
  target: Map<string, MutableScopedWithdrawal>,
  employeeId: string,
  maxWithdrawnSourceRevision: number,
  revisionIds: Iterable<string>,
  manifestDigests: Iterable<string> = [],
): void {
  let existing = target.get(employeeId)
  if (existing === undefined) {
    existing = {
      maxWithdrawnSourceRevision,
      withdrawnRevisionIds: new Set<string>(),
      withdrawnManifestDigests: new Set<string>(),
    }
    target.set(employeeId, existing)
  } else if (maxWithdrawnSourceRevision > existing.maxWithdrawnSourceRevision) {
    existing.maxWithdrawnSourceRevision = maxWithdrawnSourceRevision
  }
  for (const revId of revisionIds) {
    if (revId.length > 0) existing.withdrawnRevisionIds.add(revId)
  }
  for (const digest of manifestDigests) {
    if (SHA256_HEX_RE.test(digest) && digest !== '0'.repeat(64)) {
      existing.withdrawnManifestDigests.add(digest)
    }
  }
}

function isSharedEmployeeEntryWithdrawnByPolicy(
  entry: Record<string, unknown>,
  entryManifestDigest: string | null,
  scoped: {
    readonly maxWithdrawnSourceRevision: number
    readonly withdrawnRevisionIds: ReadonlySet<string>
    readonly withdrawnManifestDigests: ReadonlySet<string>
  } | undefined,
  legacyUnscopedWithdrawn: boolean,
  revokedRevisionSet: ReadonlySet<string>,
): boolean {
  if (entry.withdrawn === true) return true
  if (legacyUnscopedWithdrawn) return true
  const { revisionId } = extractSharedEmployeeRevisionMeta(entry)
  if (revisionId !== null && revokedRevisionSet.has(revisionId)) return true
  if (scoped === undefined) return false
  if (revisionId !== null && scoped.withdrawnRevisionIds.has(revisionId)) return true
  if (entryManifestDigest !== null && scoped.withdrawnManifestDigests.has(entryManifestDigest)) return true
  return revisionId === null && entryManifestDigest === null
}

function buildScopedWithdrawalRecordsFromLedger(
  preserved: RollbackCarryForwardLedger['preservedRevocations'],
): {
  readonly scopedMap: Map<string, MutableScopedWithdrawal>
  readonly legacyUnscopedIds: Set<string>
} {
  const scopedMap = new Map<string, MutableScopedWithdrawal>()
  const legacyUnscopedIds = new Set<string>()
  for (const rec of preserved.withdrawnSharedEmployees ?? []) {
    mergeScopedWithdrawalRecord(
      scopedMap,
      rec.employeeId,
      rec.maxWithdrawnSourceRevision,
      rec.withdrawnRevisionIds,
      rec.withdrawnManifestDigests ?? [],
    )
  }
  for (const empId of preserved.withdrawnSharedEmployeeIds ?? []) {
    if (!scopedMap.has(empId)) {
      legacyUnscopedIds.add(empId)
    }
  }
  return { scopedMap, legacyUnscopedIds }
}

function computeSharedUploadRequestId(employeeId: string, manifestDigest: string): string {
  return `shared:${createHash('sha256').update(JSON.stringify([employeeId, manifestDigest])).digest('hex')}`
}

function matchSharedTombstoneEmployee(
  rev: Record<string, unknown>,
  candidateEmployeeIds: ReadonlySet<string>,
): { readonly employeeId: string; readonly manifestDigest: string } | null {
  if (!isRollbackTombstoneRevision(rev)) return null
  if (typeof rev.uploadRequestId !== 'string' || !rev.uploadRequestId.startsWith('shared:')) return null
  if (typeof rev.manifestDigest !== 'string' || !SHA256_HEX_RE.test(rev.manifestDigest) || rev.manifestDigest === '0'.repeat(64)) {
    return null
  }
  for (const empId of candidateEmployeeIds) {
    if (computeSharedUploadRequestId(empId, rev.manifestDigest) === rev.uploadRequestId) {
      return { employeeId: empId, manifestDigest: rev.manifestDigest }
    }
  }
  return null
}

function enrichScopedWithdrawalsFromRevisions(
  scopedMap: Map<string, MutableScopedWithdrawal>,
  legacyUnscopedIds: ReadonlySet<string>,
  revisionMaps: readonly ReadonlyMap<string, Record<string, unknown>>[],
  sharedEmployeeMaps: readonly ReadonlyMap<string, Record<string, unknown>>[],
  durableLegacyTarget?: Map<string, MutableScopedWithdrawal>,
  options?: {
    readonly preservePostRollbackReplacements?: boolean
    readonly ledgerNewerRevisionIds?: ReadonlySet<string>
    readonly revokedRevisionSet?: ReadonlySet<string>
  },
): {
  readonly withdrawnLegacyActiveEmployeeIds: Set<string>
  readonly uniqueTombstoneAttribution: Map<string, { readonly employeeId: string; readonly manifestDigest: string }>
} {
  const withdrawnLegacyActiveEmployeeIds = new Set<string>()
  const uniqueTombstoneAttribution = new Map<string, { readonly employeeId: string; readonly manifestDigest: string }>()
  const collectDigestsForRevIds = (revIds: Iterable<string>): string[] => {
    const out: string[] = []
    for (const revId of revIds) {
      for (const revMap of revisionMaps) {
        const digest = readValidManifestDigestForRevision(revMap, revId)
        if (digest !== null) out.push(digest)
      }
    }
    return out
  }
  const attributedTombstoneRevIds = new Set<string>()
  for (const [, rec] of scopedMap) {
    for (const revId of rec.withdrawnRevisionIds) {
      attributedTombstoneRevIds.add(revId)
    }
    for (const digest of collectDigestsForRevIds(rec.withdrawnRevisionIds)) {
      rec.withdrawnManifestDigests.add(digest)
    }
  }
  if (durableLegacyTarget === undefined || legacyUnscopedIds.size === 0) {
    return { withdrawnLegacyActiveEmployeeIds, uniqueTombstoneAttribution }
  }

  const candidateEmpIds = new Set<string>([
    ...scopedMap.keys(),
    ...legacyUnscopedIds,
  ])
  for (const sharedMap of sharedEmployeeMaps) {
    for (const empId of sharedMap.keys()) candidateEmpIds.add(empId)
  }

  const matchedSharedTombstonesByEmp = new Map<string, Array<{ readonly revisionId: string; readonly manifestDigest: string }>>()
  let rollbackMaxRevNum = 0
  for (const revId of options?.ledgerNewerRevisionIds ?? []) {
    const num = parseRevisionNumber(revId)
    if (num !== null && num > rollbackMaxRevNum) rollbackMaxRevNum = num
  }
  for (const revMap of revisionMaps) {
    for (const [revId, rev] of revMap) {
      if (isRollbackTombstoneRevision(rev) && !isRev0SettlementGuardRevisionId(revId)) {
        const num = parseRevisionNumber(revId)
        if (num !== null && num > rollbackMaxRevNum) rollbackMaxRevNum = num
      }
      const matched = matchSharedTombstoneEmployee(rev, candidateEmpIds)
      if (matched !== null) {
        attributedTombstoneRevIds.add(revId)
        uniqueTombstoneAttribution.set(revId, {
          employeeId: matched.employeeId,
          manifestDigest: matched.manifestDigest,
        })
        let list = matchedSharedTombstonesByEmp.get(matched.employeeId)
        if (list === undefined) {
          list = []
          matchedSharedTombstonesByEmp.set(matched.employeeId, list)
        }
        list.push({ revisionId: revId, manifestDigest: matched.manifestDigest })
      }
    }
  }

  const unattributedLegacyTombstones: Array<{ readonly revisionId: string; readonly manifestDigest: string }> = []
  const seenUnattributedRevIds = new Set<string>()
  for (const revMap of revisionMaps) {
    for (const [revId, rev] of revMap) {
      if (seenUnattributedRevIds.has(revId) || attributedTombstoneRevIds.has(revId)) continue
      if (!isRollbackTombstoneRevision(rev) || isReservedDiskSnapshotTombstone(rev) || isRev0SettlementGuardRevisionId(revId)) {
        continue
      }
      const digest = readValidManifestDigestForRevision(revMap, revId)
      if (digest === null) continue
      seenUnattributedRevIds.add(revId)
      unattributedLegacyTombstones.push({ revisionId: revId, manifestDigest: digest })
    }
  }

  const directAttributedEmpIds = new Set<string>(scopedMap.keys())
  for (const empId of matchedSharedTombstonesByEmp.keys()) directAttributedEmpIds.add(empId)
  for (const sharedMap of sharedEmployeeMaps) {
    for (const empId of sharedMap.keys()) directAttributedEmpIds.add(empId)
  }
  for (const revMap of revisionMaps) {
    for (const [revId, rev] of revMap) {
      const verified = extractVerifiedSharedRevisionRecord(revId, rev)
      if (verified !== null) directAttributedEmpIds.add(verified.employeeId)
    }
  }
  const effectiveLegacyUnscopedIds = [...legacyUnscopedIds].filter(empId => !scopedMap.has(empId))
  const unresolvedLegacyUnscopedIds = effectiveLegacyUnscopedIds.filter(empId => !directAttributedEmpIds.has(empId))
  if (unattributedLegacyTombstones.length > 0) {
    const soleEmpId = effectiveLegacyUnscopedIds.length === 1 ? effectiveLegacyUnscopedIds[0] : undefined
    const soleUnresolvedEmpId = unresolvedLegacyUnscopedIds.length === 1 ? unresolvedLegacyUnscopedIds[0] : undefined
    const soleTomb = unattributedLegacyTombstones.length === 1 ? unattributedLegacyTombstones[0] : undefined
    if (soleEmpId !== undefined) {
      for (const tomb of unattributedLegacyTombstones) {
        uniqueTombstoneAttribution.set(tomb.revisionId, {
          employeeId: soleEmpId,
          manifestDigest: tomb.manifestDigest,
        })
      }
    } else if (soleUnresolvedEmpId !== undefined && soleTomb !== undefined) {
      uniqueTombstoneAttribution.set(soleTomb.revisionId, {
        employeeId: soleUnresolvedEmpId,
        manifestDigest: soleTomb.manifestDigest,
      })
    }
  }

  const preserveReplacements = options?.preservePostRollbackReplacements === true
  const ledgerNewerRevSet = options?.ledgerNewerRevisionIds ?? new Set<string>()
  const revokedRevSet = options?.revokedRevisionSet ?? new Set<string>()

  const mergeApplicableLegacyTombstones = (
    empId: string,
    revIds: Set<string>,
    digests: Set<string>,
  ): void => {
    for (const tomb of unattributedLegacyTombstones) {
      const uniqueOwner = uniqueTombstoneAttribution.get(tomb.revisionId)
      if (uniqueOwner !== undefined && uniqueOwner.employeeId !== empId) continue
      revIds.add(tomb.revisionId)
      digests.add(tomb.manifestDigest)
    }
  }

  for (const empId of effectiveLegacyUnscopedIds) {
    const revIds = new Set<string>()
    const digests = new Set<string>()
    let maxSrcRev = 0

    for (const matched of matchedSharedTombstonesByEmp.get(empId) ?? []) {
      revIds.add(matched.revisionId)
      digests.add(matched.manifestDigest)
    }

    if (preserveReplacements) {
      const primaryEntry = sharedEmployeeMaps[0]?.get(empId)
      const isEntryActive = primaryEntry !== undefined && primaryEntry.withdrawn !== true
      const primaryMeta = primaryEntry !== undefined ? extractSharedEmployeeRevisionMeta(primaryEntry) : null
      const activePins = new Set<string>()
      if (isEntryActive && primaryMeta !== null) {
        if (primaryMeta.revisionId !== null) activePins.add(primaryMeta.revisionId)
        for (const id of primaryMeta.publishedRevisionIds) activePins.add(id)
      }

      if (primaryEntry !== undefined && primaryEntry.withdrawn === true && primaryMeta !== null) {
        if (primaryMeta.revisionId !== null) revIds.add(primaryMeta.revisionId)
        for (const id of primaryMeta.publishedRevisionIds) revIds.add(id)
        if ((primaryMeta.sourceRevision ?? 0) > maxSrcRev) maxSrcRev = primaryMeta.sourceRevision ?? 0
      }

      for (const revMap of revisionMaps) {
        for (const [revId, rev] of revMap) {
          const verified = extractVerifiedSharedRevisionRecord(revId, rev)
          if (verified === null || verified.employeeId !== empId) continue
          if (isEntryActive && activePins.has(verified.revisionId)) continue
          revIds.add(verified.revisionId)
          digests.add(verified.manifestDigest)
          if (verified.sourceRevision > maxSrcRev) maxSrcRev = verified.sourceRevision
        }
      }
      for (const d of collectDigestsForRevIds(revIds)) digests.add(d)
      mergeApplicableLegacyTombstones(empId, revIds, digests)

      if (isEntryActive && primaryMeta !== null) {
        const entryRevId = primaryMeta.revisionId
        const entryDigest = revisionMaps.reduce<string | null>(
          (found, revMap) => found ?? readValidManifestDigestForRevision(revMap, entryRevId),
          null,
        )
        const entryRevNum = entryRevId !== null ? parseRevisionNumber(entryRevId) : null
        const entryIsWithdrawn = (entryRevId !== null && (
          revokedRevSet.has(entryRevId)
          || revIds.has(entryRevId)
          || ledgerNewerRevSet.has(entryRevId)
          || (rollbackMaxRevNum > 0 && entryRevNum !== null && entryRevNum <= rollbackMaxRevNum)
        ))
          || (entryDigest !== null && digests.has(entryDigest))
          || (revIds.size === 0 && digests.size === 0)
        if (entryIsWithdrawn) {
          withdrawnLegacyActiveEmployeeIds.add(empId)
          if (entryRevId !== null) revIds.add(entryRevId)
          for (const id of primaryMeta.publishedRevisionIds) revIds.add(id)
          if (entryDigest !== null) digests.add(entryDigest)
          for (const d of collectDigestsForRevIds(primaryMeta.publishedRevisionIds)) digests.add(d)
          if ((primaryMeta.sourceRevision ?? 0) > maxSrcRev) maxSrcRev = primaryMeta.sourceRevision ?? 0
        }
      }
    } else {
      for (const sharedMap of sharedEmployeeMaps) {
        const entry = sharedMap.get(empId)
        if (entry === undefined) continue
        const meta = extractSharedEmployeeRevisionMeta(entry)
        if (meta.revisionId !== null) revIds.add(meta.revisionId)
        for (const id of meta.publishedRevisionIds) revIds.add(id)
        if ((meta.sourceRevision ?? 0) > maxSrcRev) maxSrcRev = meta.sourceRevision ?? 0
      }
      for (const d of collectDigestsForRevIds(revIds)) digests.add(d)
      for (const revMap of revisionMaps) {
        for (const [revId, rev] of revMap) {
          const verified = extractVerifiedSharedRevisionRecord(revId, rev)
          if (verified !== null && verified.employeeId === empId) {
            revIds.add(verified.revisionId)
            digests.add(verified.manifestDigest)
            if (verified.sourceRevision > maxSrcRev) maxSrcRev = verified.sourceRevision
          }
        }
      }
      mergeApplicableLegacyTombstones(empId, revIds, digests)
    }

    if (revIds.size > 0 || digests.size > 0) {
      mergeScopedWithdrawalRecord(durableLegacyTarget, empId, maxSrcRev, revIds, digests)
    }
  }
  return { withdrawnLegacyActiveEmployeeIds, uniqueTombstoneAttribution }
}

function isSettledDeliveryStatus(value: unknown): value is 'sent' | 'unknown' {
  return value === 'sent' || value === 'unknown'
}

interface TenantScopedIngressTableRows {
  readonly rows: readonly string[]
}

function readTenantScopedIngressState(
  db: DatabaseSync,
  tenantId: string,
): {
  readonly unitVersion: number
  readonly tables: Map<string, TenantScopedIngressTableRows>
} {
  const unitVersion = readUnitVersion(db, INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME)
  const prefix = `u_${INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME}_`
  const activeRoutesPhysical = `${prefix}active_routes`
  const tableNames = (db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ? ORDER BY name ASC",
  ).all(`${prefix}%`) as Array<{ readonly name: string }>).map(row => row.name)
  const tables = new Map<string, TenantScopedIngressTableRows>()
  for (const name of tableNames) {
    const escaped = name.replaceAll('"', '""')
    const rawRows = db.prepare(`SELECT key, value FROM "${escaped}"`).all() as Array<{
      readonly key: string
      readonly value: string
    }>
    const matchedRows: string[] = []
    for (const row of rawRows) {
      let parsedTenantId: string | null = null
      try {
        const parsed: unknown = JSON.parse(row.value)
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          const maybeTenant = (parsed as Record<string, unknown>).tenantId
          if (typeof maybeTenant === 'string' && maybeTenant.length > 0) {
            parsedTenantId = maybeTenant
          }
        }
      } catch {
        // Non-JSON cell falls back to key-based matching below.
      }
      const belongsToTenant = name === activeRoutesPhysical
        ? (row.key === tenantId || parsedTenantId === tenantId)
        : (parsedTenantId !== null
          ? parsedTenantId === tenantId
          : (row.key === tenantId || row.key.startsWith(`${tenantId}:`)))
      if (!belongsToTenant) continue
      matchedRows.push(JSON.stringify([row.key, canonicalizeSqliteCell(row.value)]))
    }
    if (matchedRows.length === 0) continue
    matchedRows.sort()
    tables.set(name, { rows: matchedRows })
  }
  return { unitVersion, tables }
}

function computeTenantScopedIngressStateDigest(db: DatabaseSync, tenantId: string): string {
  const state = readTenantScopedIngressState(db, tenantId)
  const hash = createHash('sha256')
  hash.update(`TENANT_INGRESS_SCOPE:v1:${JSON.stringify(tenantId)}:${state.unitVersion}\n`)
  for (const name of [...state.tables.keys()].sort()) {
    const table = state.tables.get(name)
    if (table === undefined) continue
    hash.update(`TABLE:${JSON.stringify(name)}\n`)
    for (const row of table.rows) {
      hash.update(`ROW:${row}\n`)
    }
  }
  return hash.digest('hex')
}

function findFirstTenantScopedIngressDiff(
  expectedDb: DatabaseSync,
  actualDb: DatabaseSync,
  tenantId: string,
): string | null {
  const expectedState = readTenantScopedIngressState(expectedDb, tenantId)
  const actualState = readTenantScopedIngressState(actualDb, tenantId)
  if (expectedState.unitVersion !== actualState.unitVersion) {
    return `units '${INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME}' version (${actualState.unitVersion} vs expected ${expectedState.unitVersion})`
  }
  const allNames = [...new Set([...expectedState.tables.keys(), ...actualState.tables.keys()])].sort()
  for (const name of allNames) {
    const expected = expectedState.tables.get(name)
    const actual = actualState.tables.get(name)
    if (expected === undefined) {
      return `table '${name}' for tenant '${tenantId}' (extra rows in current ingress store)`
    }
    if (actual === undefined) {
      return `table '${name}' for tenant '${tenantId}' (missing rows in current ingress store)`
    }
    if (expected.rows.length !== actual.rows.length) {
      return `table '${name}' for tenant '${tenantId}' (row count ${actual.rows.length} differs from expected ${expected.rows.length})`
    }
    for (let i = 0; i < expected.rows.length; i += 1) {
      if (expected.rows[i] !== actual.rows[i]) {
        return `table '${name}' for tenant '${tenantId}' (row content mismatch)`
      }
    }
  }
  return null
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue)
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      out[key] = canonicalizeJsonValue(record[key])
    }
    return out
  }
  return value
}

function canonicalizeSqliteCell(value: unknown): string {
  if (value === null) return 'null'
  if (value instanceof Uint8Array) return `blob:${Buffer.from(value).toString('hex')}`
  if (typeof value === 'bigint') return `bigint:${value.toString()}`
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value)
      return `json:${JSON.stringify(canonicalizeJsonValue(parsed))}`
    } catch {
      return `str:${JSON.stringify(value)}`
    }
  }
  return `val:${JSON.stringify(value)}`
}

function readSqliteLogicalTables(
  db: DatabaseSync,
  tombstoneUploadIdUpgrades?: {
    readonly tableName: string
    readonly fromToByKey: ReadonlyMap<string, { readonly from: string; readonly to: string }>
  },
): Map<string, {
  readonly columns: readonly string[]
  readonly rows: readonly string[]
}> {
  const out = new Map<string, { readonly columns: readonly string[]; readonly rows: readonly string[] }>()
  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
  ).all() as Array<{ readonly name: string }>
  for (const { name } of tables) {
    const escaped = name.replaceAll('"', '""')
    const columns = (db.prepare(`PRAGMA table_info("${escaped}")`).all() as Array<{
      readonly cid: number
      readonly name: string
    }>).sort((a, b) => a.cid - b.cid).map(col => col.name)
    const rawRows = db.prepare(`SELECT * FROM "${escaped}"`).all() as Array<Record<string, unknown>>
    if (rawRows.length === 0) continue
    const normalizeRowForUpgrade = tombstoneUploadIdUpgrades !== undefined && name === tombstoneUploadIdUpgrades.tableName
      ? tombstoneUploadIdUpgrades.fromToByKey
      : undefined
    const rows = rawRows
      .map((row) => {
        if (normalizeRowForUpgrade !== undefined && typeof row.key === 'string' && typeof row.value === 'string') {
          const upgrade = normalizeRowForUpgrade.get(row.key)
          if (upgrade !== undefined) {
            try {
              const parsed: unknown = JSON.parse(row.value)
              if (
                typeof parsed === 'object'
                && parsed !== null
                && !Array.isArray(parsed)
                && isRollbackTombstoneRevision(parsed as Record<string, unknown>)
                && (parsed as Record<string, unknown>).uploadRequestId === upgrade.from
              ) {
                const normalized = { ...(parsed as Record<string, unknown>), uploadRequestId: upgrade.to }
                return JSON.stringify(columns.map(col => canonicalizeSqliteCell(col === 'value' ? JSON.stringify(normalized) : row[col])))
              }
            } catch {
              // Fall through to raw comparison.
            }
          }
        }
        return JSON.stringify(columns.map(col => canonicalizeSqliteCell(row[col])))
      })
      .sort()
    out.set(name, { columns, rows })
  }
  return out
}

function computeSqliteLogicalStateDigest(db: DatabaseSync): string {
  const hash = createHash('sha256')
  const tables = readSqliteLogicalTables(db)
  for (const name of [...tables.keys()].sort()) {
    const table = tables.get(name)
    if (table === undefined) continue
    hash.update(`TABLE:${JSON.stringify(name)}:${JSON.stringify(table.columns)}\n`)
    for (const row of table.rows) {
      hash.update(`ROW:${row}\n`)
    }
  }
  return hash.digest('hex')
}

function findFirstSqliteLogicalDiff(
  expectedDb: DatabaseSync,
  actualDb: DatabaseSync,
  legacyBackfills?: {
    readonly tombstoneUploadIds?: {
      readonly tableName: string
      readonly fromToByKey: ReadonlyMap<string, { readonly from: string; readonly to: string }>
    } | undefined
    readonly withdrawnPublications?: {
      readonly tableName: string
      readonly domainName: string
      readonly allowedKeys: ReadonlySet<string>
    } | undefined
  },
): string | null {
  const expectedTables = readSqliteLogicalTables(expectedDb)
  const actualTables = readSqliteLogicalTables(actualDb, legacyBackfills?.tombstoneUploadIds)
  const allNames = [...new Set([...expectedTables.keys(), ...actualTables.keys()])].sort()
  for (const name of allNames) {
    if (
      legacyBackfills?.withdrawnPublications !== undefined
      && name === legacyBackfills.withdrawnPublications.tableName
    ) {
      const domainName = legacyBackfills.withdrawnPublications.domainName
      const allowedKeys = legacyBackfills.withdrawnPublications.allowedKeys
      const expectedRows = readTableEntries(expectedDb, domainName, 'withdrawn_shared_publications')
      const actualRows = readTableEntries(actualDb, domainName, 'withdrawn_shared_publications')
      for (const key of actualRows.keys()) {
        if (!expectedRows.has(key)) {
          return `table '${name}' (extra withdrawn publication row '${key}' in current store)`
        }
      }
      for (const [key, expRow] of expectedRows) {
        const actRow = actualRows.get(key)
        if (actRow !== undefined && canonicalizeSqliteCell(JSON.stringify(expRow)) === canonicalizeSqliteCell(JSON.stringify(actRow))) {
          continue
        }
        if (!allowedKeys.has(key)) {
          return actRow === undefined
            ? `table '${name}' (missing withdrawn publication row '${key}' in current store)`
            : `table '${name}' (row content mismatch for '${key}')`
        }
        if (actRow === undefined) continue
        if (actRow.employeeId !== key) {
          return `table '${name}' (invalid employeeId in current store row '${key}')`
        }
        const expRevs = new Set(Array.isArray(expRow.withdrawnRevisionIds) ? expRow.withdrawnRevisionIds : [])
        const expDigests = new Set(Array.isArray(expRow.withdrawnManifestDigests) ? expRow.withdrawnManifestDigests : [])
        const actRevs = Array.isArray(actRow.withdrawnRevisionIds) ? actRow.withdrawnRevisionIds : null
        const actDigests = Array.isArray(actRow.withdrawnManifestDigests) ? actRow.withdrawnManifestDigests : null
        if (
          actRevs === null
          || actDigests === null
          || actRevs.some(id => !expRevs.has(id))
          || actDigests.some(d => !expDigests.has(d))
        ) {
          return `table '${name}' (current store row '${key}' diverges from legacy backfill)`
        }
      }
      continue
    }
    const expected = expectedTables.get(name)
    const actual = actualTables.get(name)
    if (expected === undefined) {
      return `table '${name}' (extra non-empty table in current store)`
    }
    if (actual === undefined) {
      return `table '${name}' (missing rows in current store)`
    }
    if (JSON.stringify(expected.columns) !== JSON.stringify(actual.columns)) {
      return `table '${name}' (column schema mismatch)`
    }
    if (expected.rows.length !== actual.rows.length) {
      return `table '${name}' (row count ${actual.rows.length} differs from expected ${expected.rows.length})`
    }
    for (let i = 0; i < expected.rows.length; i += 1) {
      if (expected.rows[i] !== actual.rows[i]) {
        return `table '${name}' (row content mismatch)`
      }
    }
  }
  return null
}

function isRollbackTombstoneRevision(rev: Record<string, unknown>): boolean {
  return rev.tenantId === REVOKED_TOMBSTONE_TENANT_ID
}

function isReservedDiskSnapshotTombstone(rev: Record<string, unknown>): boolean {
  return isRollbackTombstoneRevision(rev)
    && typeof rev.uploadRequestId === 'string'
    && rev.uploadRequestId.startsWith(RESERVED_DISK_SNAPSHOT_UPLOAD_PREFIX)
}

function extractRevokedAtFromTombstone(rev: Record<string, unknown>): string | null {
  if (!isRollbackTombstoneRevision(rev)) return null
  const lastError = typeof rev.lastError === 'string' ? rev.lastError : ''
  const errorMatch = REVOKED_AT_LAST_ERROR_RE.exec(lastError)
  if (errorMatch !== null && errorMatch[1] !== undefined && errorMatch[1].trim().length > 0) {
    return errorMatch[1].trim()
  }
  const uploadReqId = typeof rev.uploadRequestId === 'string' ? rev.uploadRequestId : ''
  if (uploadReqId.startsWith(REVOKED_TOMBSTONE_UPLOAD_PREFIX)) {
    return new Date().toISOString()
  }
  return null
}

async function readExistingCarryForwardLedgerStrict(
  ledgerPath: string,
  domainName: string,
): Promise<{ readonly path: string; readonly ledger: RollbackCarryForwardLedger } | undefined> {
  const info = await lstat(ledgerPath).catch((error: unknown) => {
    if (isErrnoCode(error, 'ENOENT')) return null
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Existing carry-forward ledger '${ledgerPath}' could not be inspected: ${formatErrorMessage(error)}. No files were modified.`,
    )
  })
  if (info === null) return undefined
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Existing carry-forward ledger '${ledgerPath}' must be a regular file, not a symlink or directory. No files were modified.`,
    )
  }
  let rawJson: unknown
  try {
    rawJson = JSON.parse(await readFile(ledgerPath, 'utf8'))
  } catch (error) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Existing carry-forward ledger '${ledgerPath}' contains invalid JSON: ${formatErrorMessage(error)}. No files were modified.`,
    )
  }
  const parsed = rollbackCarryForwardLedgerSchema.safeParse(rawJson)
  if (!parsed.success) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Existing carry-forward ledger '${ledgerPath}' failed strict schema validation. No files were modified.`,
    )
  }
  if (parsed.data.domain !== domainName) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Existing carry-forward ledger '${ledgerPath}' domain '${parsed.data.domain}' does not match '${domainName}'. No files were modified.`,
    )
  }
  for (const disable of parsed.data.preservedRevocations.capabilityDisables) {
    if (disable.disabledAtSeq > parsed.data.preservedRevocations.highestAuthorizationSeq) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Existing carry-forward ledger '${ledgerPath}' has contradictory capability disable sequence ${disable.disabledAtSeq} exceeding highestAuthorizationSeq ${parsed.data.preservedRevocations.highestAuthorizationSeq}. No files were modified.`,
      )
    }
  }
  if (parsed.data.upgradeLineage !== undefined) {
    validateUpgradeLineageInvariants(parsed.data.upgradeLineage, `Existing carry-forward ledger '${ledgerPath}'`)
  }
  return { path: ledgerPath, ledger: parsed.data }
}

async function readExistingConnectorCarryForwardLedgerStrict(
  ledgerPath: string,
): Promise<{ readonly path: string; readonly ledger: ConnectorCarryForwardLedger } | undefined> {
  const st = await lstat(ledgerPath).catch((error: unknown) => {
    if (isErrnoCode(error, 'ENOENT')) return null
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Existing connector carry-forward ledger '${ledgerPath}' could not be inspected: ${formatErrorMessage(error)}. No files were modified.`,
    )
  })
  if (st === null) return undefined
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Existing connector carry-forward ledger '${ledgerPath}' must be a regular file, not a symlink or directory. No files were modified.`,
    )
  }
  let rawJson: unknown
  try {
    rawJson = JSON.parse(await readFile(ledgerPath, 'utf8'))
  } catch (error) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Existing connector carry-forward ledger '${ledgerPath}' contains invalid JSON: ${formatErrorMessage(error)}. No files were modified.`,
    )
  }
  const parsed = connectorCarryForwardLedgerSchema.safeParse(rawJson)
  if (!parsed.success) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Existing connector carry-forward ledger '${ledgerPath}' failed strict schema validation. No files were modified.`,
    )
  }
  for (const disable of parsed.data.capabilityDisables) {
    if (disable.disabledAtSeq > parsed.data.highestConnectorAuthSeq) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Existing connector carry-forward ledger '${ledgerPath}' has disable sequence ${disable.disabledAtSeq} exceeding highestConnectorAuthSeq ${parsed.data.highestConnectorAuthSeq}. No files were modified.`,
      )
    }
  }
  return { path: ledgerPath, ledger: parsed.data }
}

function ensureConnectorDomainMaterialized(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS units (
      name    TEXT PRIMARY KEY,
      version INTEGER NOT NULL
    ) STRICT
  `)
  const existing = db.prepare('SELECT version FROM units WHERE name = ?').get(CLOUD_CONNECTORS_DOMAIN_NAME) as
    | { readonly version: number }
    | undefined
  if (existing === undefined) {
    db.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run(
      CLOUD_CONNECTORS_DOMAIN_NAME,
      CLOUD_CONNECTORS_SCHEMA_VERSION,
    )
  }
  for (const table of CONNECTOR_DOMAIN_TABLES) {
    ensureDomainTable(db, CLOUD_CONNECTORS_DOMAIN_NAME, table)
  }
}

function applyConnectorCarryForwardToDb(
  db: DatabaseSync,
  payload: {
    readonly highestConnectorAuthSeq: number
    readonly highestAuditSeq: number
    readonly revokedResources: readonly CloudConnectorResourceRecord[]
    readonly capabilityDisables: readonly ConnectorCapabilityDisableState[]
    readonly disableOps: readonly ConnectorDisableOpCarryRecord[]
    readonly uncertainWrites: readonly CloudConnectorWriteRecord[]
  },
  nowIso: string,
): void {
  ensureConnectorDomainMaterialized(db)
  const metaPhysical = ensureDomainTable(db, CLOUD_CONNECTORS_DOMAIN_NAME, 'meta')
  const existingMetaRow = db.prepare(`SELECT value FROM "${metaPhysical}" WHERE key = 'singleton'`).get() as
    | { readonly value: string }
    | undefined
  let metaAuthSeq = 0
  let metaAuditSeq = 0
  if (existingMetaRow !== undefined) {
    try {
      const parsed = JSON.parse(existingMetaRow.value) as Record<string, unknown>
      if (typeof parsed.connectorAuthSeq === 'number' && Number.isInteger(parsed.connectorAuthSeq)) {
        metaAuthSeq = parsed.connectorAuthSeq
      }
      if (typeof parsed.auditSeq === 'number' && Number.isInteger(parsed.auditSeq)) {
        metaAuditSeq = parsed.auditSeq
      }
    } catch {
      // Replace malformed singleton below.
    }
  }
  let auditFloor = metaAuditSeq
  const existingAudit = readTableEntries(db, CLOUD_CONNECTORS_DOMAIN_NAME, 'audit_log')
  for (const rawAudit of existingAudit.values()) {
    const seq = rawAudit.seq
    if (typeof seq === 'number' && Number.isInteger(seq) && seq > auditFloor) {
      auditFloor = seq
    }
  }
  const nextAuthSeq = Math.max(metaAuthSeq, payload.highestConnectorAuthSeq)
  const nextAuditSeq = Math.max(auditFloor, payload.highestAuditSeq)
  if (existingMetaRow === undefined || nextAuthSeq > metaAuthSeq || nextAuditSeq > metaAuditSeq) {
    db.prepare(`INSERT INTO "${metaPhysical}" (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run('singleton', JSON.stringify({ connectorAuthSeq: nextAuthSeq, auditSeq: nextAuditSeq }))
  }

  const existingResources = readTableEntries(db, CLOUD_CONNECTORS_DOMAIN_NAME, 'resources')
  for (const revoked of payload.revokedResources) {
    const existing = existingResources.get(revoked.resourceId)
    const nextResource: CloudConnectorResourceRecord = {
      ...revoked,
      status: 'revoked',
      revokedAt: typeof existing?.revokedAt === 'string' ? existing.revokedAt : (revoked.revokedAt ?? nowIso),
      updatedAt: existing?.status === 'revoked' && typeof existing.updatedAt === 'string'
        ? existing.updatedAt
        : revoked.updatedAt,
    }
    upsertTableRowIfExists(db, CLOUD_CONNECTORS_DOMAIN_NAME, 'resources', revoked.resourceId, nextResource)
  }

  const existingDisables = readTableEntries(db, CLOUD_CONNECTORS_DOMAIN_NAME, 'capability_disables')
  for (const disable of payload.capabilityDisables) {
    const key = connectorCapabilityDisableKey(disable.employeeId, disable.resourceId, disable.operation, disable.audience)
    const existing = existingDisables.get(key)
    const existingSeq = typeof existing?.disabledAtSeq === 'number' ? existing.disabledAtSeq : 0
    if (disable.disabledAtSeq > existingSeq) {
      upsertTableRowIfExists(db, CLOUD_CONNECTORS_DOMAIN_NAME, 'capability_disables', key, disable)
    }
  }

  const existingOps = readTableEntries(db, CLOUD_CONNECTORS_DOMAIN_NAME, 'disable_ops')
  for (const op of payload.disableOps) {
    const existing = existingOps.get(op.operationId)
    const existingSeq = typeof existing?.disabledAtSeq === 'number' ? existing.disabledAtSeq : 0
    if (existing === undefined || op.disabledAtSeq > existingSeq) {
      upsertTableRowIfExists(db, CLOUD_CONNECTORS_DOMAIN_NAME, 'disable_ops', op.operationId, op)
    }
  }

  const existingWrites = readTableEntries(db, CLOUD_CONNECTORS_DOMAIN_NAME, 'write_intents')
  for (const carried of payload.uncertainWrites) {
    const existing = existingWrites.get(carried.writeId)
    const existingState = typeof existing?.state === 'string' ? existing.state : null
    // Never overwrite a write that an operator has already reconciled or settled after re-upgrade.
    if (existingState === 'settled' || existingState === 'cancelled' || existingState === 'rejected' || existingState === 'failed' || existingState === 'expired') {
      continue
    }
    const normalized: CloudConnectorWriteRecord = carried.state === 'uncertain'
      ? carried
      : {
        ...carried,
        state: 'uncertain',
        lastErrorCode: carried.lastErrorCode ?? 'INTERRUPTED_BY_BINARY_ROLLBACK',
        lastErrorMessage: carried.lastErrorMessage
          ?? 'In-flight connector write was interrupted by binary rollback; verify Feishu Base state and reconcile before any retry',
        updatedAt: existingState === 'uncertain' && typeof existing?.updatedAt === 'string'
          ? existing.updatedAt
          : carried.updatedAt,
      }
    upsertTableRowIfExists(db, CLOUD_CONNECTORS_DOMAIN_NAME, 'write_intents', normalized.writeId, normalized)
  }
}

/**
 * Re-apply any active Phase D `connector-revocations-carryforward.json` ledger into `im_cloud_connectors`
 * upon re-upgrade or Phase D startup, preserving revoked resources, live capability disables, monotonic
 * `connectorAuthSeq`/`auditSeq` floors, and `uncertain` writes awaiting operator reconciliation.
 *
 * @param options - Tenant SQLite database path.
 * @returns Whether an active connector carry-forward ledger was applied and marked consumed.
 */
export async function applyConnectorCarryForwardLedgerIfPresent(options: {
  readonly sqlitePath: string
}): Promise<{ readonly applied: boolean; readonly ledgerPath?: string | undefined }> {
  const ledgerPath = join(dirname(options.sqlitePath), CONNECTOR_CARRY_FORWARD_FILENAME)
  const existing = await readExistingConnectorCarryForwardLedgerStrict(ledgerPath)
  if (existing === undefined || existing.ledger.lifecycleState !== 'active_rollback') {
    return { applied: false }
  }
  const nowIso = new Date().toISOString()
  const db = new DatabaseSync(options.sqlitePath)
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    applyConnectorCarryForwardToDb(db, existing.ledger, nowIso)
    checkpointWalBestEffort(db)
  } finally {
    db.close()
  }
  await writeAtomicJson(ledgerPath, {
    ...existing.ledger,
    lifecycleState: 'consumed_by_upgrade',
    consumedAt: nowIso,
  }, 0o600)
  return { applied: true, ledgerPath }
}

const scheduleStopCarryRecordSchema = z.object({
  scheduleRuleId: z.string().min(1),
  state: z.enum(['stopped', 'suspended']),
  stopReason: z.string().max(512).nullable(),
  stoppedByMemberId: z.string().min(1).nullable(),
  stoppedAt: z.iso.datetime().nullable(),
  updatedAt: z.iso.datetime(),
}).strict()

const scheduleCarryForwardLedgerSchema = z.object({
  version: z.literal(1),
  domain: z.literal(CLOUD_SCHEDULES_DOMAIN_NAME),
  lifecycleState: z.enum(['active_rollback', 'consumed_by_upgrade']).default('active_rollback'),
  consumedAt: z.iso.datetime().optional(),
  verifiedBackupSha256: z.string().regex(SHA256_HEX_RE).optional(),
  restoredSchemaVersion: z.number().int().nonnegative(),
  recordedAt: z.iso.datetime(),
  preservedDisabledIdentityIds: z.array(z.string().min(1)),
  preservedRevokedIdentityIds: z.array(z.string().min(1)),
  preservedStoppedOrSuspendedScheduleIds: z.array(z.string().min(1)),
  preservedUncertainOccurrenceKeys: z.array(z.string().min(1)),
  newerProjectScheduleIdsRequiringReconciliation: z.array(z.string().min(1)),
  preservedIdentities: z.array(projectAgentIdentityRecordSchema).default([]),
  preservedCeilings: tenantScheduleCeilingsSchema.nullable().optional(),
  preservedScheduleStops: z.array(scheduleStopCarryRecordSchema).default([]),
  preservedUncertainOccurrences: z.array(cloudScheduleOccurrenceRecordSchema).default([]),
  newerProjectSchedules: z.array(cloudScheduleRecordSchema).default([]),
}).strict()

type ScheduleCarryForwardLedger = z.infer<typeof scheduleCarryForwardLedgerSchema>

const ingressP2CarryForwardLedgerSchema = z.object({
  version: z.literal(1),
  domain: z.literal(INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME),
  lifecycleState: z.enum(['active_rollback', 'consumed_by_upgrade']).default('active_rollback'),
  consumedAt: z.iso.datetime().optional(),
  restoredSchemaVersion: z.number().int().positive(),
  downgradedFromSchemaVersion: z.number().int().positive(),
  recordedAt: z.iso.datetime(),
  feishuGroupRoutesByTenant: z.record(
    z.string().min(1),
    z.record(z.string().min(1), boundFeishuGroupRouteSchema),
  ).default({}),
  projectScheduledDeliveries: z.array(ingressProjectScheduledDeliveryAttemptSchema).default([]),
}).strict()

type IngressP2CarryForwardLedger = z.infer<typeof ingressP2CarryForwardLedgerSchema>

function projectScheduleRecordToV1(
  rawBackup: Readonly<Record<string, unknown>>,
  stopOverride: {
    readonly state: 'stopped' | 'suspended'
    readonly stopReason: string | null
    readonly stoppedByMemberId: string | null
    readonly stoppedAt: string | null
    readonly updatedAt: string
  } | undefined,
  fallbackIso: string,
): z.infer<typeof cloudScheduleRecordV1Schema> {
  const baseState = stopOverride !== undefined
    ? 'stopped'
    : (rawBackup.state === 'suspended' ? 'stopped' : rawBackup.state)
  const candidate = {
    scheduleRuleId: rawBackup.scheduleRuleId,
    scheduleServiceId: rawBackup.scheduleServiceId ?? null,
    tenantId: rawBackup.tenantId,
    projectCode: rawBackup.projectCode,
    employeeId: rawBackup.employeeId,
    title: rawBackup.title,
    prompt: rawBackup.prompt,
    timing: rawBackup.timing,
    clientTimeZone: typeof rawBackup.clientTimeZone === 'string' && rawBackup.clientTimeZone.length > 0
      ? rawBackup.clientTimeZone
      : 'UTC',
    recipient: rawBackup.recipient,
    stopCondition: rawBackup.stopCondition,
    state: baseState,
    runCount: rawBackup.runCount,
    consecutiveFailures: rawBackup.consecutiveFailures,
    stopReason: stopOverride !== undefined
      ? (stopOverride.stopReason ?? 'Stopped or suspended before binary rollback').slice(0, 512)
      : (typeof rawBackup.stopReason === 'string' ? rawBackup.stopReason.slice(0, 512) : null),
    createdByMemberId: rawBackup.createdByMemberId,
    updatedByMemberId: rawBackup.updatedByMemberId,
    stoppedByMemberId: stopOverride !== undefined
      ? (stopOverride.stoppedByMemberId ?? (typeof rawBackup.stoppedByMemberId === 'string' ? rawBackup.stoppedByMemberId : null))
      : (typeof rawBackup.stoppedByMemberId === 'string' ? rawBackup.stoppedByMemberId : null),
    stoppedAt: stopOverride !== undefined
      ? (stopOverride.stoppedAt ?? (typeof rawBackup.stoppedAt === 'string' ? rawBackup.stoppedAt : stopOverride.updatedAt))
      : (typeof rawBackup.stoppedAt === 'string' ? rawBackup.stoppedAt : null),
    lastOccurrenceAt: typeof rawBackup.lastOccurrenceAt === 'string' ? rawBackup.lastOccurrenceAt : null,
    createdAt: rawBackup.createdAt,
    updatedAt: stopOverride !== undefined ? stopOverride.updatedAt : (typeof rawBackup.updatedAt === 'string' ? rawBackup.updatedAt : fallbackIso),
  }
  return cloudScheduleRecordV1Schema.parse(candidate)
}

function projectOccurrenceRecordToV1(
  occ: CloudScheduleOccurrenceRecord,
  fallbackIso: string,
): z.infer<typeof cloudScheduleOccurrenceRecordV1Schema> {
  const deliveryStatus = occ.deliveryStatus === 'sending' ? 'uncertain' : occ.deliveryStatus
  const v1ReconciliationAction = occ.reconciliationAction === 'reapprove_recipient_drift'
    ? null
    : occ.reconciliationAction
  return cloudScheduleOccurrenceRecordV1Schema.parse({
    occurrenceKey: occ.occurrenceKey,
    scheduleRuleId: occ.scheduleRuleId,
    scheduleServiceId: occ.scheduleServiceId,
    tenantId: occ.tenantId,
    projectCode: occ.projectCode,
    employeeId: occ.employeeId,
    occurrenceAt: occ.occurrenceAt,
    deliveryKey: occ.deliveryKey,
    taskId: occ.taskId,
    sessionId: occ.sessionId,
    revisionId: occ.revisionId,
    generation: occ.generation,
    executionStatus: occ.executionStatus,
    deliveryStatus,
    deliveryChannel: occ.deliveryChannel,
    deliveryReceiptKind: occ.deliveryReceiptKind,
    sentMessageId: occ.sentMessageId,
    sendStartedAt: occ.sendStartedAt,
    recipientConfirmedAt: occ.recipientConfirmedAt,
    resultText: occ.resultText,
    reason: (occ.reason ?? 'Held uncertain before binary rollback').slice(0, 1024),
    reconciliationAction: v1ReconciliationAction,
    reconciliationNote: occ.reconciliationNote,
    reconciledByMemberId: occ.reconciledByMemberId,
    reconciledAt: occ.reconciledAt,
    createdAt: occ.createdAt,
    updatedAt: occ.updatedAt || fallbackIso,
  })
}

function stripIngressRouteToV2(
  route: Readonly<Record<string, unknown>>,
): z.infer<typeof ingressTenantRouteStateV2Schema> {
  const { feishuGroupRoutes: _dropped, ...v2Candidate } = route
  return ingressTenantRouteStateV2Schema.parse(v2Candidate)
}

async function readExistingScheduleCarryForwardLedgerStrict(
  ledgerPath: string,
): Promise<{ readonly path: string; readonly ledger: ScheduleCarryForwardLedger } | undefined> {
  const st = await lstat(ledgerPath).catch((error: unknown) => {
    if (isErrnoCode(error, 'ENOENT')) return null
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Existing schedule carry-forward ledger '${ledgerPath}' could not be inspected: ${formatErrorMessage(error)}. No files were modified.`,
    )
  })
  if (st === null) return undefined
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Existing schedule carry-forward ledger '${ledgerPath}' must be a regular file, not a symlink or directory. No files were modified.`,
    )
  }
  let rawJson: unknown
  try {
    rawJson = JSON.parse(await readFile(ledgerPath, 'utf8'))
  } catch (error) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Existing schedule carry-forward ledger '${ledgerPath}' contains invalid JSON: ${formatErrorMessage(error)}. No files were modified.`,
    )
  }
  const parsed = scheduleCarryForwardLedgerSchema.safeParse(rawJson)
  if (!parsed.success) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Existing schedule carry-forward ledger '${ledgerPath}' failed strict schema validation. No files were modified.`,
    )
  }
  return { path: ledgerPath, ledger: parsed.data }
}

async function readExistingIngressP2CarryForwardLedgerStrict(
  ledgerPath: string,
): Promise<{ readonly path: string; readonly ledger: IngressP2CarryForwardLedger } | undefined> {
  const st = await lstat(ledgerPath).catch((error: unknown) => {
    if (isErrnoCode(error, 'ENOENT')) return null
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Existing ingress carry-forward ledger '${ledgerPath}' could not be inspected: ${formatErrorMessage(error)}. No files were modified.`,
    )
  })
  if (st === null) return undefined
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Existing ingress carry-forward ledger '${ledgerPath}' must be a regular file, not a symlink or directory. No files were modified.`,
    )
  }
  let rawJson: unknown
  try {
    rawJson = JSON.parse(await readFile(ledgerPath, 'utf8'))
  } catch (error) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Existing ingress carry-forward ledger '${ledgerPath}' contains invalid JSON: ${formatErrorMessage(error)}. No files were modified.`,
    )
  }
  const parsed = ingressP2CarryForwardLedgerSchema.safeParse(rawJson)
  if (!parsed.success) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Existing ingress carry-forward ledger '${ledgerPath}' failed strict schema validation. No files were modified.`,
    )
  }
  return { path: ledgerPath, ledger: parsed.data }
}

function ensureScheduleV2DomainMaterialized(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS units (
      name    TEXT PRIMARY KEY,
      version INTEGER NOT NULL
    ) STRICT
  `)
  const existing = db.prepare('SELECT version FROM units WHERE name = ?').get(CLOUD_SCHEDULES_DOMAIN_NAME) as
    | { readonly version: number }
    | undefined
  if (existing === undefined) {
    db.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run(
      CLOUD_SCHEDULES_DOMAIN_NAME,
      CLOUD_SCHEDULES_SCHEMA_V2,
    )
  } else if (existing.version < CLOUD_SCHEDULES_SCHEMA_V2) {
    db.prepare('UPDATE units SET version = ? WHERE name = ? AND version < ?').run(
      CLOUD_SCHEDULES_SCHEMA_V2,
      CLOUD_SCHEDULES_DOMAIN_NAME,
      CLOUD_SCHEDULES_SCHEMA_V2,
    )
  }
  for (const table of SCHEDULE_DOMAIN_TABLES) {
    ensureDomainTable(db, CLOUD_SCHEDULES_DOMAIN_NAME, table)
  }
}

function applyScheduleCarryForwardToDb(
  db: DatabaseSync,
  ledger: ScheduleCarryForwardLedger,
  nowIso: string,
): void {
  ensureScheduleV2DomainMaterialized(db)

  // 1. Restore preserved project agent identities — disabled/revoked identities NEVER revive!
  const existingIdentities = readTableEntries(db, CLOUD_SCHEDULES_DOMAIN_NAME, 'identities')
  const disabledSet = new Set(ledger.preservedDisabledIdentityIds)
  const revokedSet = new Set(ledger.preservedRevokedIdentityIds)
  for (const identity of ledger.preservedIdentities) {
    const existingRaw = existingIdentities.get(identity.identityId)
    const existingParsed = existingRaw !== undefined ? projectAgentIdentityRecordSchema.safeParse(existingRaw) : null
    const existing = existingParsed?.success ? existingParsed.data : undefined
    const effectiveStatus: ProjectAgentIdentityRecord['status'] =
      existing?.status === 'revoked' || identity.status === 'revoked' || revokedSet.has(identity.identityId)
        ? 'revoked'
        : (existing?.status === 'disabled' || identity.status === 'disabled' || disabledSet.has(identity.identityId)
          ? 'disabled'
          : identity.status)
    const merged: ProjectAgentIdentityRecord = {
      ...identity,
      status: effectiveStatus,
      identityAuthSeq: Math.max(identity.identityAuthSeq, existing?.identityAuthSeq ?? 0),
      rotationGeneration: Math.max(identity.rotationGeneration, existing?.rotationGeneration ?? 1),
      disabledAt: effectiveStatus === 'disabled'
        ? (existing?.disabledAt ?? identity.disabledAt ?? nowIso)
        : identity.disabledAt,
      disabledReason: effectiveStatus === 'disabled'
        ? (existing?.disabledReason ?? identity.disabledReason ?? 'Disabled before binary rollback')
        : identity.disabledReason,
      revokedAt: effectiveStatus === 'revoked'
        ? (existing?.revokedAt ?? identity.revokedAt ?? nowIso)
        : identity.revokedAt,
      revokedReason: effectiveStatus === 'revoked'
        ? (existing?.revokedReason ?? identity.revokedReason ?? 'Revoked before binary rollback')
        : identity.revokedReason,
      updatedAt: nowIso,
    }
    upsertTableRowIfExists(db, CLOUD_SCHEDULES_DOMAIN_NAME, 'identities', merged.identityId, merged)
  }

  // 2. Restore preserved tenant schedule ceilings (never lift an emergency projectSchedulingEnabled=false).
  if (ledger.preservedCeilings !== undefined && ledger.preservedCeilings !== null) {
    const existingCeilingsRaw = readTableEntries(db, CLOUD_SCHEDULES_DOMAIN_NAME, 'tenant_ceilings').get('current')
    const existingCeilings = existingCeilingsRaw !== undefined
      ? tenantScheduleCeilingsSchema.safeParse(existingCeilingsRaw)
      : null
    if (!existingCeilings?.success) {
      upsertTableRowIfExists(db, CLOUD_SCHEDULES_DOMAIN_NAME, 'tenant_ceilings', 'current', ledger.preservedCeilings)
    } else if (!ledger.preservedCeilings.projectSchedulingEnabled && existingCeilings.data.projectSchedulingEnabled) {
      upsertTableRowIfExists(db, CLOUD_SCHEDULES_DOMAIN_NAME, 'tenant_ceilings', 'current', {
        ...existingCeilings.data,
        projectSchedulingEnabled: false,
        updatedAt: nowIso,
      })
    }
  }

  // 3. Re-apply preserved stops/suspensions onto any overlapping schedules.
  const existingSchedules = readTableEntries(db, CLOUD_SCHEDULES_DOMAIN_NAME, 'schedules')
  for (const stop of ledger.preservedScheduleStops) {
    const rawExisting = existingSchedules.get(stop.scheduleRuleId)
    if (rawExisting === undefined) continue
    const parsed = cloudScheduleRecordSchema.safeParse(rawExisting)
    if (!parsed.success) continue
    if (parsed.data.state === 'stopped' || parsed.data.state === 'completed') continue
    const next: CloudScheduleRecord = {
      ...parsed.data,
      state: stop.state,
      stopReason: stop.stopReason ?? parsed.data.stopReason ?? 'Stopped or suspended before binary rollback',
      stoppedByMemberId: stop.stoppedByMemberId ?? parsed.data.stoppedByMemberId,
      stoppedAt: stop.stoppedAt ?? parsed.data.stoppedAt ?? nowIso,
      updatedAt: nowIso,
    }
    upsertTableRowIfExists(db, CLOUD_SCHEDULES_DOMAIN_NAME, 'schedules', next.scheduleRuleId, next)
    existingSchedules.set(next.scheduleRuleId, next)
  }

  // 4. Carry forward newer P2 project schedules as suspended (or stopped/completed if already terminal)
  //    so they remain visible for explicit designated-manager reconciliation without silently auto-firing.
  for (const projSched of ledger.newerProjectSchedules) {
    const existingRaw = existingSchedules.get(projSched.scheduleRuleId)
    if (existingRaw !== undefined) continue
    const restoredState: CloudScheduleRecord['state'] =
      projSched.state === 'stopped' || projSched.state === 'completed'
        ? projSched.state
        : 'suspended'
    const restored: CloudScheduleRecord = {
      ...projSched,
      scheduleServiceId: null,
      state: restoredState,
      stopReason: restoredState === 'suspended'
        ? (projSched.stopReason ?? 'Carried across binary rollback; requires designated-manager reconciliation before resuming')
        : projSched.stopReason,
      updatedAt: nowIso,
    }
    upsertTableRowIfExists(db, CLOUD_SCHEDULES_DOMAIN_NAME, 'schedules', restored.scheduleRuleId, restored)
  }

  // 5. Preserve uncertain occurrences without overwriting already-reconciled records.
  const existingOccurrences = readTableEntries(db, CLOUD_SCHEDULES_DOMAIN_NAME, 'occurrences')
  for (const occ of ledger.preservedUncertainOccurrences) {
    const existingRaw = existingOccurrences.get(occ.occurrenceKey)
    const existingParsed = existingRaw !== undefined ? cloudScheduleOccurrenceRecordSchema.safeParse(existingRaw) : null
    if (
      existingParsed?.success
      && (
        existingParsed.data.deliveryStatus === 'sent'
        || existingParsed.data.deliveryStatus === 'platform_accepted'
        || existingParsed.data.deliveryStatus === 'failed'
        || existingParsed.data.deliveryStatus === 'suppressed'
      )
    ) {
      continue
    }
    const normalized: CloudScheduleOccurrenceRecord = {
      ...occ,
      deliveryStatus: 'uncertain',
      reason: occ.reason ?? 'Held uncertain across binary rollback; manual reconciliation required',
      updatedAt: existingParsed?.success ? existingParsed.data.updatedAt : occ.updatedAt,
    }
    upsertTableRowIfExists(db, CLOUD_SCHEDULES_DOMAIN_NAME, 'occurrences', normalized.occurrenceKey, normalized)
  }
}

/**
 * Re-apply any active P2 `schedule-revocations-carryforward.json` ledger into `im_cloud_schedules` v2
 * upon re-upgrade or resident startup, preserving disabled/revoked project agent identities, schedule
 * stops/suspensions, uncertain occurrence holds, and newer P2 project schedules awaiting reconciliation.
 *
 * @param options - Tenant SQLite database path.
 * @returns Whether an active schedule carry-forward ledger was applied and marked consumed.
 */
export async function applyScheduleCarryForwardLedgerIfPresent(options: {
  readonly sqlitePath: string
}): Promise<{ readonly applied: boolean; readonly ledgerPath?: string | undefined }> {
  const ledgerPath = join(dirname(options.sqlitePath), SCHEDULE_CARRY_FORWARD_FILENAME)
  const existing = await readExistingScheduleCarryForwardLedgerStrict(ledgerPath)
  if (existing === undefined || existing.ledger.lifecycleState !== 'active_rollback') {
    return { applied: false }
  }
  const nowIso = new Date().toISOString()
  const db = new DatabaseSync(options.sqlitePath)
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    applyScheduleCarryForwardToDb(db, existing.ledger, nowIso)
    checkpointWalBestEffort(db)
  } finally {
    db.close()
  }
  await writeAtomicJson(ledgerPath, {
    ...existing.ledger,
    lifecycleState: 'consumed_by_upgrade',
    consumedAt: nowIso,
  }, 0o600)
  return { applied: true, ledgerPath }
}

function applyIngressP2CarryForwardToDb(
  db: DatabaseSync,
  ledger: IngressP2CarryForwardLedger,
  nowIso: string,
): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS units (
      name    TEXT PRIMARY KEY,
      version INTEGER NOT NULL
    ) STRICT
  `)
  const routeUnit = db.prepare('SELECT version FROM units WHERE name = ?').get(INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME) as
    | { readonly version: number }
    | undefined
  if (routeUnit === undefined) {
    db.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run(
      INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME,
      INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V3,
    )
  } else if (routeUnit.version < INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V3) {
    db.prepare('UPDATE units SET version = ? WHERE name = ? AND version < ?').run(
      INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V3,
      INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME,
      INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V3,
    )
  }

  // Merge carried Feishu multi-project group routes into each tenant's active_routes row.
  ensureDomainTable(db, INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME, 'active_routes')
  const existingRoutes = readTableEntries(db, INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME, 'active_routes')
  for (const [tenantKey, carriedRoutes] of Object.entries(ledger.feishuGroupRoutesByTenant)) {
    const rawExisting = existingRoutes.get(tenantKey)
    if (rawExisting === undefined) continue
    const parsed = ingressTenantRouteStateSchema.safeParse(rawExisting)
    if (!parsed.success) continue
    const mergedFeishuRoutes: Record<string, BoundFeishuGroupRoute> = {
      ...carriedRoutes,
      ...parsed.data.feishuGroupRoutes,
    }
    upsertTableRowIfExists(db, INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME, 'active_routes', tenantKey, {
      ...parsed.data,
      feishuGroupRoutes: mergedFeishuRoutes,
      updatedAt: nowIso,
    })
  }

  // Restore project-scheduled delivery attempts (normalizing sending -> uncertain; never clobbering settled rows).
  if (ledger.projectScheduledDeliveries.length > 0) {
    const projUnit = db.prepare('SELECT version FROM units WHERE name = ?').get(INGRESS_PROJECT_SCHEDULED_DELIVERY_DOMAIN_NAME) as
      | { readonly version: number }
      | undefined
    if (projUnit === undefined) {
      db.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run(
        INGRESS_PROJECT_SCHEDULED_DELIVERY_DOMAIN_NAME,
        INGRESS_PROJECT_SCHEDULED_DELIVERY_SCHEMA_VERSION,
      )
    }
    ensureDomainTable(db, INGRESS_PROJECT_SCHEDULED_DELIVERY_DOMAIN_NAME, 'attempts')
    const existingAttempts = readTableEntries(db, INGRESS_PROJECT_SCHEDULED_DELIVERY_DOMAIN_NAME, 'attempts')
    for (const attempt of ledger.projectScheduledDeliveries) {
      const existingRaw = existingAttempts.get(attempt.key)
      const existingParsed = existingRaw !== undefined
        ? ingressProjectScheduledDeliveryAttemptSchema.safeParse(existingRaw)
        : null
      if (
        existingParsed?.success
        && (existingParsed.data.status === 'sent' || existingParsed.data.status === 'platform_accepted')
      ) {
        continue
      }
      const normalized: IngressProjectScheduledDeliveryAttemptRecord = attempt.status === 'sending'
        ? {
          ...attempt,
          status: 'uncertain',
          error: attempt.error ?? 'Project scheduled delivery interrupted before binary rollback; refusing automatic replay',
          updatedAt: nowIso,
        }
        : attempt
      upsertTableRowIfExists(db, INGRESS_PROJECT_SCHEDULED_DELIVERY_DOMAIN_NAME, 'attempts', normalized.key, normalized)
    }
  }
}

/**
 * Re-apply any active P2 `ingress-p2-carryforward.json` ledger into the ingress SQLite database
 * upon re-upgrade or ingress startup, restoring multi-project Feishu group routes and P2 project
 * scheduled delivery holds/idempotency records and stamping `im_ingress_deployment_routes` to v3.
 *
 * @param options - Ingress SQLite database path.
 * @returns Whether an active ingress carry-forward ledger was applied and marked consumed.
 */
export async function applyIngressP2CarryForwardLedgerIfPresent(options: {
  readonly sqlitePath: string
}): Promise<{ readonly applied: boolean; readonly ledgerPath?: string | undefined }> {
  const ledgerPath = join(dirname(options.sqlitePath), INGRESS_P2_CARRY_FORWARD_FILENAME)
  const existing = await readExistingIngressP2CarryForwardLedgerStrict(ledgerPath)
  if (existing === undefined || existing.ledger.lifecycleState !== 'active_rollback') {
    return { applied: false }
  }
  const nowIso = new Date().toISOString()
  const db = new DatabaseSync(options.sqlitePath)
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    applyIngressP2CarryForwardToDb(db, existing.ledger, nowIso)
    checkpointWalBestEffort(db)
  } finally {
    db.close()
  }
  await writeAtomicJson(ledgerPath, {
    ...existing.ledger,
    lifecycleState: 'consumed_by_upgrade',
    consumedAt: nowIso,
  }, 0o600)
  return { applied: true, ledgerPath }
}

/**
 * Upgrade an ingress SQLite database (`im_ingress_deployment_routes`) monotonically after taking a
 * verified SHA-256 pre-upgrade backup, and re-apply any active `ingress-p2-carryforward.json` ledger.
 *
 * @param options - Ingress SQLite path, verified backup directory, and optional target schema version.
 * @returns Previous and new ingress schema versions, verified backup manifest, and carry-forward flag.
 */
export async function upgradeIngressStoreWithVerifiedBackup(options: {
  readonly sqlitePath: string
  readonly backupDir: string
  readonly targetSchemaVersion?: number | undefined
}): Promise<{
  readonly previousSchemaVersion: number
  readonly newSchemaVersion: number
  readonly backup: StoreBackupManifest
  readonly carryForwardApplied: boolean
}> {
  const targetSchemaVersion = options.targetSchemaVersion ?? INGRESS_DEPLOYMENT_ROUTE_SCHEMA_VERSION
  await assertRegularNonSymlinkFile(options.sqlitePath, 'STORE_MISSING')
  const observedVersion = await withReadOnlySqliteInspection(
    options.sqlitePath,
    probeDb => readUnitVersion(probeDb, INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME),
  )
  if (observedVersion > targetSchemaVersion) {
    throw new StoreRecoveryError(
      'STORE_VERSION_NEWER',
      `Ingress SQLite unit '${INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME}' is stamped version ${observedVersion}, newer than binary schema version ${targetSchemaVersion}; run explicit operator rollback recovery instead`,
    )
  }
  const { manifest } = await createVerifiedStoreBackup({
    sqlitePath: options.sqlitePath,
    backupDir: options.backupDir,
    domainName: INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME,
  })
  const db = new DatabaseSync(options.sqlitePath)
  let previousSchemaVersion: number
  let newSchemaVersion: number
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    previousSchemaVersion = readUnitVersion(db, INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME)
    if (previousSchemaVersion > targetSchemaVersion) {
      throw new StoreRecoveryError(
        'STORE_VERSION_NEWER',
        `Ingress SQLite unit '${INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME}' advanced to version ${previousSchemaVersion}, newer than binary schema version ${targetSchemaVersion}`,
      )
    }
    newSchemaVersion = Math.max(previousSchemaVersion, targetSchemaVersion)
    if (previousSchemaVersion < targetSchemaVersion) {
      db.prepare('UPDATE units SET version = ? WHERE name = ?').run(
        targetSchemaVersion,
        INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME,
      )
    }
    checkpointWalBestEffort(db)
  } finally {
    db.close()
  }
  const carryResult = targetSchemaVersion >= INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V3
    ? await applyIngressP2CarryForwardLedgerIfPresent({ sqlitePath: options.sqlitePath })
    : { applied: false }
  return {
    previousSchemaVersion,
    newSchemaVersion,
    backup: manifest,
    carryForwardApplied: carryResult.applied,
  }
}

async function verifyExistingStoreBackupIfPresent(
  backupDir: string,
  domainName: string,
): Promise<{
  readonly manifest: StoreBackupManifest
  readonly manifestPath: string
  readonly sqliteBackupPath: string
} | undefined> {
  const manifestPath = join(backupDir, 'backup-manifest.json')
  const manifestStat = await lstat(manifestPath).catch((error: unknown) => {
    if (isErrnoCode(error, 'ENOENT')) return null
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Existing pre-rollback backup manifest '${manifestPath}' could not be inspected: ${formatErrorMessage(error)}. No files were modified.`,
    )
  })
  if (manifestStat === null) return undefined
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Existing pre-rollback backup manifest '${manifestPath}' must be a regular file, not a symlink or directory. No files were modified.`,
    )
  }
  let manifestJson: unknown
  try {
    manifestJson = JSON.parse(await readFile(manifestPath, 'utf8'))
  } catch (error) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Existing pre-rollback backup manifest '${manifestPath}' contains invalid JSON: ${formatErrorMessage(error)}. No files were modified.`,
    )
  }
  const parsedManifest = storeBackupManifestSchema.safeParse(manifestJson)
  if (!parsedManifest.success || parsedManifest.data.domain !== domainName) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Existing pre-rollback backup manifest '${manifestPath}' failed verification for domain '${domainName}'. No files were modified.`,
    )
  }
  const sqliteBackupPath = join(backupDir, parsedManifest.data.backupFileName)
  const backupStat = await lstat(sqliteBackupPath).catch(() => null)
  if (backupStat === null || backupStat.isSymbolicLink() || !backupStat.isFile()) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Existing pre-rollback backup SQLite '${sqliteBackupPath}' is missing or not a regular file. No files were modified.`,
    )
  }
  const actualHash = await sha256File(sqliteBackupPath)
  if (actualHash.sha256 !== parsedManifest.data.sha256 || actualHash.bytes !== parsedManifest.data.bytes) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Existing pre-rollback backup SQLite '${sqliteBackupPath}' failed SHA-256 verification. No files were modified.`,
    )
  }
  await withReadOnlySqliteInspection(sqliteBackupPath, (probe) => {
    const unitVersion = readUnitVersion(probe, domainName)
    if (unitVersion !== parsedManifest.data.schemaVersion) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Existing pre-rollback backup SQLite '${sqliteBackupPath}' unit version disagrees with its manifest. No files were modified.`,
      )
    }
  }, 'BACKUP_MISSING')
  return { manifest: parsedManifest.data, manifestPath, sqliteBackupPath }
}

function applyCapabilityAuthorizationsToDb(
  db: DatabaseSync,
  domainName: string,
  highestAuthorizationSeq: number,
  capabilityDisables: readonly CapabilityDisableState[],
  capabilityDisableOps: readonly CapabilityDisableOpRecord[],
  timestampIso: string,
): void {
  const activeEntries = readTableEntries(db, domainName, 'active_state')
  const activeCurrent = activeEntries.get('current')
  const defaultTenantId = typeof activeCurrent?.tenantId === 'string' && activeCurrent.tenantId.length > 0
    ? activeCurrent.tenantId
    : 'tenant-a'
  if (highestAuthorizationSeq > 0) {
    const authPhysical = ensureDomainTable(db, domainName, 'capability_auth_state')
    const existingRow = db.prepare(`SELECT value FROM "${authPhysical}" WHERE key = 'current'`).get() as
      | { readonly value: string }
      | undefined
    let currentSeq = 0
    let tenantId = defaultTenantId
    if (existingRow !== undefined) {
      try {
        const obj = JSON.parse(existingRow.value) as Record<string, unknown>
        if (typeof obj.authorizationSeq === 'number') currentSeq = obj.authorizationSeq
        if (typeof obj.tenantId === 'string' && obj.tenantId.length > 0) tenantId = obj.tenantId
      } catch {
        // Replace malformed singleton below.
      }
    }
    if (highestAuthorizationSeq > currentSeq) {
      db.prepare(`INSERT INTO "${authPhysical}" (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
        .run('current', JSON.stringify({
          id: 'current',
          tenantId,
          authorizationSeq: highestAuthorizationSeq,
          updatedAt: timestampIso,
        }))
    }
  }
  const opsById = new Map<string, CapabilityDisableOpRecord>()
  for (const op of capabilityDisableOps) {
    const existing = opsById.get(op.operationId)
    if (existing === undefined || op.disabledAtSeq > existing.disabledAtSeq) {
      opsById.set(op.operationId, op)
    }
  }
  if (capabilityDisables.length > 0) {
    const disablesPhysical = ensureDomainTable(db, domainName, 'capability_disables')
    for (const disable of capabilityDisables) {
      const key = `${disable.employeeId}:${disable.capability}:${disable.audience}`
      const existingRow = db.prepare(`SELECT value FROM "${disablesPhysical}" WHERE key = ?`).get(key) as
        | { readonly value: string }
        | undefined
      let existingSeq = 0
      if (existingRow !== undefined) {
        try {
          const obj = JSON.parse(existingRow.value) as Record<string, unknown>
          if (typeof obj.disabledAtSeq === 'number') existingSeq = obj.disabledAtSeq
        } catch {
          // Overwrite malformed row.
        }
      }
      if (disable.disabledAtSeq > existingSeq) {
        db.prepare(`INSERT INTO "${disablesPhysical}" (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
          .run(key, JSON.stringify({
            ...disable,
            key,
            tenantId: defaultTenantId,
            disabledByDeviceId: null,
            disabledBySessionId: null,
          }))
      }
      if (!opsById.has(disable.operationId) && disable.disabledAtSeq > 0) {
        opsById.set(disable.operationId, {
          operationId: disable.operationId,
          tenantId: defaultTenantId,
          employeeId: disable.employeeId,
          capability: disable.capability,
          audience: disable.audience,
          disabledAtSeq: disable.disabledAtSeq,
          recordedAt: disable.disabledAt,
        })
      }
    }
  }
  if (opsById.size > 0) {
    const opsPhysical = ensureDomainTable(db, domainName, 'capability_disable_ops')
    for (const opId of [...opsById.keys()].sort()) {
      const op = opsById.get(opId)
      if (op === undefined) continue
      const existingRow = db.prepare(`SELECT value FROM "${opsPhysical}" WHERE key = ?`).get(opId) as
        | { readonly value: string }
        | undefined
      let existingSeq = 0
      if (existingRow !== undefined) {
        try {
          const obj = JSON.parse(existingRow.value) as Record<string, unknown>
          if (typeof obj.disabledAtSeq === 'number') existingSeq = obj.disabledAtSeq
        } catch {
          // Overwrite malformed row.
        }
      }
      if (existingRow === undefined || op.disabledAtSeq > existingSeq) {
        db.prepare(`INSERT INTO "${opsPhysical}" (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
          .run(opId, JSON.stringify(op))
      }
    }
  }
}

function applyWithdrawnSharedPublicationsToDb(
  db: DatabaseSync,
  domainName: string,
  scopedMap: ReadonlyMap<string, {
    readonly withdrawnRevisionIds: ReadonlySet<string>
    readonly withdrawnManifestDigests: ReadonlySet<string>
  }>,
  nowIso: string,
  preserveTimestampSource?: ReadonlyMap<string, Record<string, unknown>>,
): void {
  if (scopedMap.size === 0) return
  const physical = `u_${domainName}_withdrawn_shared_publications`
  db.exec(`CREATE TABLE IF NOT EXISTS "${physical}" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`)
  const existingRows = readTableEntries(db, domainName, 'withdrawn_shared_publications')
  for (const [empId, scoped] of scopedMap) {
    const existing = existingRows.get(empId)
    const revIdSet = new Set<string>()
    const digestSet = new Set<string>()
    if (existing !== undefined) {
      if (Array.isArray(existing.withdrawnRevisionIds)) {
        for (const id of existing.withdrawnRevisionIds) {
          if (typeof id === 'string' && id.length > 0) revIdSet.add(id)
        }
      }
      if (Array.isArray(existing.withdrawnManifestDigests)) {
        for (const d of existing.withdrawnManifestDigests) {
          if (typeof d === 'string' && SHA256_HEX_RE.test(d)) digestSet.add(d)
        }
      }
    }
    for (const id of scoped.withdrawnRevisionIds) {
      if (id.length > 0) revIdSet.add(id)
    }
    for (const d of scoped.withdrawnManifestDigests) {
      if (SHA256_HEX_RE.test(d)) digestSet.add(d)
    }
    if (revIdSet.size === 0 && digestSet.size === 0) continue
    const nextRevIds = [...revIdSet].sort()
    const nextDigests = [...digestSet].sort()
    const sameAs = (candidate: Record<string, unknown> | undefined): boolean => {
      if (candidate === undefined) return false
      const candRevIds = candidate.withdrawnRevisionIds
      const candDigests = candidate.withdrawnManifestDigests
      return Array.isArray(candRevIds)
        && Array.isArray(candDigests)
        && candRevIds.length === nextRevIds.length
        && candDigests.length === nextDigests.length
        && nextRevIds.every((id, idx) => candRevIds[idx] === id)
        && nextDigests.every((d, idx) => candDigests[idx] === d)
    }
    if (sameAs(existing)) continue
    const preservedCandidate = preserveTimestampSource?.get(empId)
    const effectiveUpdatedAt = sameAs(preservedCandidate) && typeof preservedCandidate?.updatedAt === 'string'
      ? preservedCandidate.updatedAt
      : nowIso
    db.prepare(`INSERT INTO "${physical}" (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(empId, JSON.stringify({
        employeeId: empId,
        withdrawnRevisionIds: nextRevIds,
        withdrawnManifestDigests: nextDigests,
        updatedAt: effectiveUpdatedAt,
      }))
  }
}

function applyV6RevocationsToDb(
  db: DatabaseSync,
  domainName: string,
  params: {
    readonly highestMembershipAuthSeq: number
    readonly projectCapabilityDisables: readonly ProjectCapabilityDisableState[]
    readonly projectCapabilityDisableOps: readonly ProjectCapabilityDisableOpRecord[]
    readonly revokedMemberSequences: Readonly<Record<string, number>>
    readonly revokedMemberProjectFences: Readonly<Record<string, readonly string[]>>
    readonly removedMemberIds: readonly string[]
    readonly carriedRemovedMembers?: readonly CarriedWebDispatchAuditEntry[] | undefined
    readonly ledgerRecordedAt?: string | undefined
    readonly revokedProjectManagerKeys: readonly string[]
    readonly nowIso: string
  },
): void {
  const activeEntries = readTableEntries(db, domainName, 'active_state')
  const activeCurrent = activeEntries.get('current')
  const defaultTenantId = typeof activeCurrent?.tenantId === 'string' && activeCurrent.tenantId.length > 0
    ? activeCurrent.tenantId
    : 'tenant-a'

  if (params.highestMembershipAuthSeq > 0) {
    const authPhysical = ensureDomainTable(db, domainName, 'capability_auth_state')
    const existingRow = db.prepare(`SELECT value FROM "${authPhysical}" WHERE key = 'current'`).get() as
      | { readonly value: string }
      | undefined
    let currentAuthSeq = 0
    let currentMembershipSeq = 0
    let tenantId = defaultTenantId
    if (existingRow !== undefined) {
      try {
        const obj = JSON.parse(existingRow.value) as Record<string, unknown>
        if (typeof obj.authorizationSeq === 'number') currentAuthSeq = obj.authorizationSeq
        if (typeof obj.membershipAuthSeq === 'number') currentMembershipSeq = obj.membershipAuthSeq
        if (typeof obj.tenantId === 'string' && obj.tenantId.length > 0) tenantId = obj.tenantId
      } catch {
        // Replace malformed singleton below.
      }
    }
    if (params.highestMembershipAuthSeq > currentMembershipSeq) {
      db.prepare(`INSERT INTO "${authPhysical}" (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
        .run('current', JSON.stringify({
          id: 'current',
          tenantId,
          authorizationSeq: currentAuthSeq,
          membershipAuthSeq: params.highestMembershipAuthSeq,
          updatedAt: params.nowIso,
        }))
    }
  }

  const opsById = new Map<string, ProjectCapabilityDisableOpRecord>()
  for (const op of params.projectCapabilityDisableOps) {
    const existing = opsById.get(op.operationId)
    if (existing === undefined || op.disabledAtSeq > existing.disabledAtSeq) {
      opsById.set(op.operationId, op)
    }
  }
  if (params.projectCapabilityDisables.length > 0) {
    const disablesPhysical = ensureDomainTable(db, domainName, 'project_capability_disables')
    for (const disable of params.projectCapabilityDisables) {
      const key = `${disable.projectCode}:${disable.employeeId}:${disable.capability}:${disable.audience}`
      const existingRow = db.prepare(`SELECT value FROM "${disablesPhysical}" WHERE key = ?`).get(key) as
        | { readonly value: string }
        | undefined
      let existingSeq = 0
      if (existingRow !== undefined) {
        try {
          const obj = JSON.parse(existingRow.value) as Record<string, unknown>
          if (typeof obj.disabledAtSeq === 'number') existingSeq = obj.disabledAtSeq
        } catch {
          // Overwrite malformed row.
        }
      }
      if (disable.disabledAtSeq > existingSeq) {
        db.prepare(`INSERT INTO "${disablesPhysical}" (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
          .run(key, JSON.stringify({
            ...disable,
            key,
            tenantId: defaultTenantId,
            disabledByDeviceId: null,
            disabledBySessionId: null,
          }))
      }
      if (!opsById.has(disable.operationId) && disable.disabledAtSeq > 0) {
        opsById.set(disable.operationId, {
          operationId: disable.operationId,
          tenantId: defaultTenantId,
          projectCode: disable.projectCode,
          employeeId: disable.employeeId,
          capability: disable.capability,
          audience: disable.audience,
          disabledAtSeq: disable.disabledAtSeq,
          recordedAt: disable.disabledAt,
        })
      }
    }
  }
  if (opsById.size > 0) {
    const opsPhysical = ensureDomainTable(db, domainName, 'project_capability_disable_ops')
    for (const opId of [...opsById.keys()].sort()) {
      const op = opsById.get(opId)
      if (op === undefined) continue
      const existingRow = db.prepare(`SELECT value FROM "${opsPhysical}" WHERE key = ?`).get(opId) as
        | { readonly value: string }
        | undefined
      let existingSeq = 0
      if (existingRow !== undefined) {
        try {
          const obj = JSON.parse(existingRow.value) as Record<string, unknown>
          if (typeof obj.disabledAtSeq === 'number') existingSeq = obj.disabledAtSeq
        } catch {
          // Overwrite malformed row.
        }
      }
      if (existingRow === undefined || op.disabledAtSeq > existingSeq) {
        db.prepare(`INSERT INTO "${opsPhysical}" (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
          .run(opId, JSON.stringify(op))
      }
    }
  }

  // Merge carried member removal sequences and fenced projects into org_state without dropping existing fences.
  const hasSeqs = Object.keys(params.revokedMemberSequences).length > 0
  const hasFences = Object.keys(params.revokedMemberProjectFences).length > 0
  if (hasSeqs || hasFences) {
    const orgEntries = readTableEntries(db, domainName, 'org_state')
    const currentOrg = orgEntries.get('current')
    if (currentOrg !== undefined) {
      const mergedSeqs: Record<string, number> = {
        ...(typeof currentOrg.revokedMemberSequences === 'object' && currentOrg.revokedMemberSequences !== null && !Array.isArray(currentOrg.revokedMemberSequences)
          ? currentOrg.revokedMemberSequences as Record<string, number>
          : {}),
      }
      for (const [mId, seq] of Object.entries(params.revokedMemberSequences)) {
        if (seq > (mergedSeqs[mId] ?? 0)) mergedSeqs[mId] = seq
      }
      const mergedFences: Record<string, string[]> = {
        ...(typeof currentOrg.revokedMemberProjectFences === 'object' && currentOrg.revokedMemberProjectFences !== null && !Array.isArray(currentOrg.revokedMemberProjectFences)
          ? currentOrg.revokedMemberProjectFences as Record<string, string[]>
          : {}),
      }
      for (const [mId, projects] of Object.entries(params.revokedMemberProjectFences)) {
        mergedFences[mId] = [...new Set([...(mergedFences[mId] ?? []), ...projects])].sort()
      }
      upsertTableRowIfExists(db, domainName, 'org_state', 'current', {
        ...currentOrg,
        revokedMemberSequences: mergedSeqs,
        revokedMemberProjectFences: mergedFences,
        updatedAt: params.nowIso,
      })
    }
  }

  // Reconcile carried removed members and fenced projects on v6 without overwriting fresh post-rollback
  // enrollments while guaranteeing prior revoked projects and legacy synthetic placeholders never revive.
  if (tableExists(db, domainName, 'org_members')) {
    const members = readTableEntries(db, domainName, 'org_members')
    const carriedById = new Map<string, Record<string, unknown>>()
    for (const item of params.carriedRemovedMembers ?? []) {
      carriedById.set(item.key, item.record)
    }
    const touchedIds = new Set<string>([
      ...params.removedMemberIds,
      ...Object.keys(params.revokedMemberProjectFences),
      ...carriedById.keys(),
    ])
    const ledgerRecordedMs = params.ledgerRecordedAt !== undefined ? Date.parse(params.ledgerRecordedAt) : Number.NaN
    for (const memberId of touchedIds) {
      const row = members.get(memberId)
      const carried = carriedById.get(memberId)
      if (row === undefined) {
        if (carried !== undefined) {
          upsertTableRowIfExists(
            db,
            domainName,
            'org_members',
            memberId,
            sanitizeRemovedMemberForV6(carried, params.nowIso),
          )
        }
        continue
      }
      if (row.status === 'removed') {
        const projects = readStringArrayField(row.authorizedProjects)
        if (projects.length > 0) {
          upsertTableRowIfExists(db, domainName, 'org_members', memberId, {
            ...row,
            authorizedProjects: [],
            updatedAt: params.nowIso,
          })
        }
        continue
      }
      const existingProjects = readStringArrayField(row.authorizedProjects)
      const withoutPlaceholder = existingProjects.filter(p => p !== LEGACY_REMOVED_PLACEHOLDER_PROJECT)
      const fenced = new Set(params.revokedMemberProjectFences[memberId] ?? [])
      const rowUpdatedMs = typeof row.updatedAt === 'string' ? Date.parse(row.updatedAt) : Number.NaN
      const isPreRollbackRow = Number.isFinite(ledgerRecordedMs)
        && Number.isFinite(rowUpdatedMs)
        && rowUpdatedMs < ledgerRecordedMs
      const cleanedProjects = isPreRollbackRow && fenced.size > 0
        ? withoutPlaceholder.filter(p => !fenced.has(p))
        : withoutPlaceholder
      if (cleanedProjects.length !== existingProjects.length) {
        if (cleanedProjects.length === 0) {
          upsertTableRowIfExists(
            db,
            domainName,
            'org_members',
            memberId,
            sanitizeRemovedMemberForV6(carried ?? row, params.nowIso),
          )
        } else {
          upsertTableRowIfExists(db, domainName, 'org_members', memberId, {
            ...row,
            authorizedProjects: cleanedProjects,
            updatedAt: params.nowIso,
          })
        }
      }
    }
  }

  // Reapply revoked project manager entries on v6.
  if (params.revokedProjectManagerKeys.length > 0 && tableExists(db, domainName, 'project_managers')) {
    const managers = readTableEntries(db, domainName, 'project_managers')
    for (const key of params.revokedProjectManagerKeys) {
      const existing = managers.get(key)
      if (existing !== undefined && existing.status === 'active') {
        upsertTableRowIfExists(db, domainName, 'project_managers', key, {
          ...existing,
          status: 'revoked',
          revokedAt: params.nowIso,
          revokedByMemberId: 'system-rollback-recovery',
        })
      }
    }
  }
}

function reapplyCarryForwardLedgerOnUpgrade(
  db: DatabaseSync,
  ledger: RollbackCarryForwardLedger,
  domainName: string,
  nowIso: string,
  targetSchemaVersion = CLOUD_DEPLOYMENT_SCHEMA_VERSION,
): void {
  const {
    highestAuthorizationSeq,
    capabilityDisables,
    revokedRevisionIds,
  } = ledger.preservedRevocations
  applyCapabilityAuthorizationsToDb(
    db,
    domainName,
    highestAuthorizationSeq,
    capabilityDisables,
    ledger.preservedCapabilityDisableOps ?? [],
    nowIso,
  )
  if (targetSchemaVersion >= CLOUD_DEPLOYMENT_SCHEMA_V6) {
    applyV6RevocationsToDb(db, domainName, {
      highestMembershipAuthSeq: ledger.preservedRevocations.highestMembershipAuthSeq ?? 0,
      projectCapabilityDisables: ledger.preservedRevocations.projectCapabilityDisables ?? [],
      projectCapabilityDisableOps: ledger.preservedProjectCapabilityDisableOps ?? [],
      revokedMemberSequences: ledger.preservedRevocations.revokedMemberSequences ?? {},
      revokedMemberProjectFences: ledger.preservedRevocations.revokedMemberProjectFences ?? {},
      removedMemberIds: ledger.preservedRevocations.removedMemberIds ?? [],
      carriedRemovedMembers: ledger.carriedRemovedMembers ?? [],
      ledgerRecordedAt: ledger.recordedAt,
      revokedProjectManagerKeys: ledger.preservedRevocations.revokedProjectManagerKeys ?? [],
      nowIso,
    })
  }
  // Reapply terminal invitation, enrollment, and publication-request revocations carried across rollback.
  if ((ledger.carriedInvitationTransitions?.length ?? 0) > 0 && tableExists(db, domainName, 'org_invitations')) {
    const existingInvites = readTableEntries(db, domainName, 'org_invitations')
    for (const entry of ledger.carriedInvitationTransitions ?? []) {
      const current = existingInvites.get(entry.key)
      if (current !== undefined && current.status === 'pending') {
        upsertTableRowIfExists(db, domainName, 'org_invitations', entry.key, entry.record)
      }
    }
  }
  if ((ledger.carriedEnrollmentTransitions?.length ?? 0) > 0 && tableExists(db, domainName, 'pending_enrollments')) {
    const existingEnrollments = readTableEntries(db, domainName, 'pending_enrollments')
    for (const entry of ledger.carriedEnrollmentTransitions ?? []) {
      const current = existingEnrollments.get(entry.key)
      if (current !== undefined && (current.status === 'awaiting_confirmation' || current.status === 'confirmed')) {
        upsertTableRowIfExists(db, domainName, 'pending_enrollments', entry.key, entry.record)
      }
    }
  }
  if ((ledger.carriedPublicationRequestTransitions?.length ?? 0) > 0 && tableExists(db, domainName, 'publication_requests')) {
    const existingRequests = readTableEntries(db, domainName, 'publication_requests')
    for (const entry of ledger.carriedPublicationRequestTransitions ?? []) {
      const current = existingRequests.get(entry.key)
      if (current !== undefined && current.status === 'pending') {
        upsertTableRowIfExists(db, domainName, 'publication_requests', entry.key, entry.record)
      }
    }
  }
  const revokedRevisionSet = new Set(revokedRevisionIds)
  const existingRevs = readTableEntries(db, domainName, 'revisions')
  if (revokedRevisionIds.length > 0) {
    for (const revId of revokedRevisionIds) {
      const existing = existingRevs.get(revId)
      if (existing !== undefined && (existing.revokedAt === undefined || existing.revokedAt === null)) {
        upsertTableRowIfExists(db, domainName, 'revisions', revId, {
          ...existing,
          revokedAt: nowIso,
        })
      }
    }
  }
  const { scopedMap, legacyUnscopedIds } = buildScopedWithdrawalRecordsFromLedger(ledger.preservedRevocations)
  const existingShared = readTableEntries(db, domainName, 'shared_employees')
  const durableScopedMap = new Map<string, MutableScopedWithdrawal>()
  const { withdrawnLegacyActiveEmployeeIds } = enrichScopedWithdrawalsFromRevisions(
    scopedMap,
    legacyUnscopedIds,
    [existingRevs],
    [existingShared],
    durableScopedMap,
    {
      preservePostRollbackReplacements: true,
      ledgerNewerRevisionIds: new Set(ledger.reconciliation.newerRevisionIds),
      revokedRevisionSet,
    },
  )
  for (const [empId, rec] of scopedMap) {
    mergeScopedWithdrawalRecord(
      durableScopedMap,
      empId,
      rec.maxWithdrawnSourceRevision,
      rec.withdrawnRevisionIds,
      rec.withdrawnManifestDigests,
    )
  }
  if (scopedMap.size > 0 || legacyUnscopedIds.size > 0 || revokedRevisionSet.size > 0) {
    for (const [revId, rev] of existingRevs) {
      if (!revokedRevisionSet.has(revId)) continue
      const verified = extractVerifiedSharedRevisionRecord(revId, rev)
      if (verified !== null) {
        mergeScopedWithdrawalRecord(
          durableScopedMap,
          verified.employeeId,
          verified.sourceRevision,
          [verified.revisionId],
          [verified.manifestDigest],
        )
      }
    }
    for (const [empId, existing] of existingShared) {
      const effectiveScoped = scopedMap.get(empId) ?? durableScopedMap.get(empId)
      const legacyMustWithdraw = withdrawnLegacyActiveEmployeeIds.has(empId)
      const { revisionId, sourceRevision, publishedRevisionIds } = extractSharedEmployeeRevisionMeta(existing)
      const entryDigest = readValidManifestDigestForRevision(existingRevs, revisionId)
      const shouldWithdraw = isSharedEmployeeEntryWithdrawnByPolicy(
        existing,
        entryDigest,
        effectiveScoped,
        legacyMustWithdraw,
        revokedRevisionSet,
      )
      if (shouldWithdraw) {
        const allRevs: string[] = [...publishedRevisionIds]
        if (revisionId !== null) allRevs.push(revisionId)
        const allDigests: string[] = []
        for (const revId of allRevs) {
          const d = readValidManifestDigestForRevision(existingRevs, revId)
          if (d !== null) allDigests.push(d)
        }
        if (allRevs.length > 0 || allDigests.length > 0) {
          mergeScopedWithdrawalRecord(durableScopedMap, empId, sourceRevision ?? 0, allRevs, allDigests)
        }
      }
      const filteredPins = publishedRevisionIds.filter((id) => {
        if (legacyMustWithdraw || revokedRevisionSet.has(id) || (effectiveScoped?.withdrawnRevisionIds.has(id) ?? false)) return false
        const pinDigest = readValidManifestDigestForRevision(existingRevs, id)
        return pinDigest === null || !(effectiveScoped?.withdrawnManifestDigests.has(pinDigest) ?? false)
      })
      const pinsChanged = filteredPins.length !== publishedRevisionIds.length
      const nextWithdrawn = existing.withdrawn === true || shouldWithdraw
      if (nextWithdrawn !== (existing.withdrawn === true) || pinsChanged) {
        upsertTableRowIfExists(db, domainName, 'shared_employees', empId, {
          ...existing,
          withdrawn: nextWithdrawn,
          publishedRevisionIds: filteredPins,
        })
      }
    }
  }
  applyWithdrawnSharedPublicationsToDb(db, domainName, durableScopedMap, nowIso)
}

function reconcileUpgradedV5DeliveryState(db: DatabaseSync, domainName: string): void {
  const pins = readTableEntries(db, domainName, 'pinned_deliveries')
  for (const [deliveryKey, pin] of pins) {
    if (typeof pin.revisionId !== 'string' || !isRev0SettlementGuardRevisionId(pin.revisionId)) continue
    const binding = isRev0PartialGroupGuardRevisionId(pin.revisionId)
      ? extractFeishuGroupDeliveryBinding(deliveryKey)
      : null
    const unwrapSyntheticGroupChat = binding !== null
      && pin.generation === 0
      && (pin.routeId === null || pin.routeId === undefined)
      && (pin.boundRoute === null || pin.boundRoute === undefined)
      && pin.boundGroupChatId === binding.chatId
    upsertTableRowIfExists(db, domainName, 'pinned_deliveries', deliveryKey, {
      ...pin,
      revisionId: 'rev-0',
      snapshotVersion: null,
      snapshotPath: null,
      ...(unwrapSyntheticGroupChat ? { boundGroupChatId: null } : {}),
    })
  }
  const existingRevs = readTableEntries(db, domainName, 'revisions')
  for (const revId of existingRevs.keys()) {
    if (isRev0SettlementGuardRevisionId(revId)) {
      deleteTableRowIfExists(db, domainName, 'revisions', revId)
    }
  }

  // Mirror v4-settled static checklist tasks, standing-team tasks, two-channel group-to-DM dispatches,
  // and confirmed clarification replies onto `pinned_deliveries` so v5 and subsequent rollbacks stay aligned.
  const currentPins = readTableEntries(db, domainName, 'pinned_deliveries')
  const mirrorResultStatusToPin = (deliveryKey: string, status: 'sent' | 'unknown', messageId?: string): void => {
    const pin = currentPins.get(deliveryKey)
    if (pin === undefined) return
    if (pin.resultDeliveryStatus === undefined || pin.resultDeliveryStatus === 'pending') {
      const updatedPin = {
        ...pin,
        resultDeliveryStatus: status,
        ...(messageId !== undefined && messageId.length > 0 ? { resultMessageId: messageId } : {}),
      }
      upsertTableRowIfExists(db, domainName, 'pinned_deliveries', deliveryKey, updatedPin)
      currentPins.set(deliveryKey, updatedPin)
    }
  }
  const mirrorGroupNoticeStatusToPin = (deliveryKey: string, status: 'sent' | 'unknown'): void => {
    const pin = currentPins.get(deliveryKey)
    if (pin === undefined) return
    if (pin.groupNoticeStatus === undefined || pin.groupNoticeStatus === 'pending') {
      const updatedPin = {
        ...pin,
        groupNoticeStatus: status,
      }
      upsertTableRowIfExists(db, domainName, 'pinned_deliveries', deliveryKey, updatedPin)
      currentPins.set(deliveryKey, updatedPin)
    }
  }
  for (const staticTaskDomain of [TENANT_TASK_DOMAIN_NAME, TEAM_EXECUTION_DOMAIN_NAME]) {
    const tasks = readTableEntries(db, staticTaskDomain, 'tasks')
    for (const task of tasks.values()) {
      const sends = typeof task.deliverySends === 'object' && task.deliverySends !== null && !Array.isArray(task.deliverySends)
        ? task.deliverySends as Record<string, unknown>
        : null
      if (sends !== null) {
        for (const [deliveryKey, rawSend] of Object.entries(sends)) {
          if (typeof rawSend !== 'object' || rawSend === null || Array.isArray(rawSend)) continue
          const status = (rawSend as Record<string, unknown>).status
          if (!isSettledDeliveryStatus(status)) continue
          const messageId = (rawSend as Record<string, unknown>).messageId
          mirrorResultStatusToPin(deliveryKey, status, typeof messageId === 'string' ? messageId : undefined)
        }
      }
      if (
        typeof task.deliveryKey === 'string'
        && task.deliveryKey.length > 0
        && isSettledDeliveryStatus(task.sendStatus)
      ) {
        mirrorResultStatusToPin(task.deliveryKey, task.sendStatus)
      }
    }
  }
  const groupDmDispatches = readTableEntries(db, GROUP_DM_DOMAIN_NAME, 'dispatches')
  for (const [deliveryKey, dispatch] of groupDmDispatches) {
    if (isSettledDeliveryStatus(dispatch.dmSendStatus)) {
      const dmMsgId = typeof dispatch.dmMessageId === 'string' && dispatch.dmMessageId.length > 0
        ? dispatch.dmMessageId
        : undefined
      mirrorResultStatusToPin(deliveryKey, dispatch.dmSendStatus, dmMsgId)
    }
    if (isSettledDeliveryStatus(dispatch.groupNoticeStatus)) {
      mirrorGroupNoticeStatusToPin(deliveryKey, dispatch.groupNoticeStatus)
    }
  }
  const questions = readTableEntries(db, CLARIFICATION_DOMAIN_NAME, 'questions')
  for (const q of questions.values()) {
    const qKey = typeof q.questionDeliveryKey === 'string' && q.questionDeliveryKey.length > 0 ? q.questionDeliveryKey : null
    const qMsgId = typeof q.questionMessageId === 'string' && q.questionMessageId.length > 0 ? q.questionMessageId : null
    if (qKey === null || qMsgId === null) continue
    mirrorResultStatusToPin(qKey, 'sent', qMsgId)
  }
}

function readTableEntries(db: DatabaseSync, domainName: string, table: string): Map<string, Record<string, unknown>> {
  const physical = `u_${domainName}_${table}`
  const exists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(physical) as
    | { readonly name: string }
    | undefined
  const out = new Map<string, Record<string, unknown>>()
  if (exists === undefined) return out
  const rows = db.prepare(`SELECT key, value FROM "${physical}"`).all() as Array<{
    readonly key: string
    readonly value: string
  }>
  for (const row of rows) {
    try {
      const parsed: unknown = JSON.parse(row.value)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        out.set(row.key, parsed as Record<string, unknown>)
      }
    } catch {
      // Skip unparseable rows during non-strict inspection.
    }
  }
  return out
}

function readTableEntriesStrict(
  db: DatabaseSync,
  domainName: string,
  table: string,
  label: string,
): Map<string, Record<string, unknown>> {
  const physical = `u_${domainName}_${table}`
  const exists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(physical) as
    | { readonly name: string }
    | undefined
  const out = new Map<string, Record<string, unknown>>()
  if (exists === undefined) return out
  const rows = db.prepare(`SELECT key, value FROM "${physical}"`).all() as Array<{
    readonly key: string
    readonly value: string
  }>
  for (const row of rows) {
    let parsed: unknown
    try {
      parsed = JSON.parse(row.value)
    } catch {
      throw new StoreRecoveryError(
        'STORE_INVALID',
        `${label} table '${physical}' contains malformed JSON at key '${row.key}'`,
      )
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new StoreRecoveryError(
        'STORE_INVALID',
        `${label} table '${physical}' expected a JSON object at key '${row.key}'`,
      )
    }
    out.set(row.key, parsed as Record<string, unknown>)
  }
  return out
}

function readTableRawJson(db: DatabaseSync, domainName: string, table: string): Map<string, unknown> {
  const physical = `u_${domainName}_${table}`
  const exists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(physical) as
    | { readonly name: string }
    | undefined
  const out = new Map<string, unknown>()
  if (exists === undefined) return out
  const rows = db.prepare(`SELECT key, value FROM "${physical}"`).all() as Array<{
    readonly key: string
    readonly value: string
  }>
  for (const row of rows) {
    try {
      out.set(row.key, JSON.parse(row.value))
    } catch {
      // Ignore corrupt primitive setting rows during best-effort lookup.
    }
  }
  return out
}

function upsertTableRowIfExists(
  db: DatabaseSync,
  domainName: string,
  table: string,
  key: string,
  value: unknown,
): boolean {
  const physical = `u_${domainName}_${table}`
  const exists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(physical) as
    | { readonly name: string }
    | undefined
  if (exists === undefined) return false
  db.prepare(`INSERT INTO "${physical}" (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(key, JSON.stringify(value))
  return true
}

function deleteTableRowIfExists(
  db: DatabaseSync,
  domainName: string,
  table: string,
  key: string,
): boolean {
  const physical = `u_${domainName}_${table}`
  const exists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(physical) as
    | { readonly name: string }
    | undefined
  if (exists === undefined) return false
  const result = db.prepare(`DELETE FROM "${physical}" WHERE key = ?`).run(key)
  return Number(result.changes) > 0
}

/**
 * Ensure a fresh or existing cloud deployment SQLite store carries durable tenant and store-instance
 * recovery lineage (`octopus_store_recovery_lineage`) so cross-tenant or unattributed backups are
 * rejected fail-closed even before any schema upgrade occurs. Read-only no-op once initialized.
 *
 * @param options - SQLite path, expected tenant ID, and optional domain name.
 */
export async function ensureStoreRecoveryLineageInitialized(options: {
  readonly sqlitePath: string
  readonly tenantId?: string | undefined
  readonly domainName?: string | undefined
}): Promise<void> {
  const domainName = options.domainName ?? CLOUD_DEPLOYMENT_DOMAIN_NAME
  await assertRegularNonSymlinkFile(options.sqlitePath, 'STORE_MISSING')
  const { existingLineage, identity } = await withReadOnlySqliteInspection(options.sqlitePath, (probeDb) => {
    readUnitVersion(probeDb, domainName)
    const lineage = readRecoveryLineageFromDb(probeDb, domainName, `SQLite store '${options.sqlitePath}'`)
    const id = extractStoreOwnershipIdentity(probeDb, domainName, `SQLite store '${options.sqlitePath}'`, lineage)
    return { existingLineage: lineage, identity: id }
  })
  if (options.tenantId !== undefined && identity.tenantId !== null && identity.tenantId !== options.tenantId) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `SQLite store '${options.sqlitePath}' belongs to tenant '${identity.tenantId}', contradicting expected tenant '${options.tenantId}'. No files were modified.`,
    )
  }
  const effectiveTenantId = options.tenantId ?? identity.tenantId ?? undefined
  if (existingLineage !== undefined) {
    if (existingLineage.phase === 'rolled_back') return
    const hasTenant = existingLineage.tenantId !== undefined || effectiveTenantId === undefined
    const hasInstance = existingLineage.storeInstanceId !== undefined
    if (hasTenant && hasInstance) return
  }
  const ledgerPath = join(dirname(options.sqlitePath), 'revocations-carryforward.json')
  const existingLedgerEntry = existingLineage !== undefined
    ? await readExistingCarryForwardLedgerStrict(ledgerPath, domainName)
    : undefined
  const nextLineage: UpgradeLineage = existingLineage !== undefined
    ? {
      ...existingLineage,
      ...(existingLineage.tenantId === undefined && effectiveTenantId !== undefined ? { tenantId: effectiveTenantId } : {}),
      ...(existingLineage.storeInstanceId === undefined ? { storeInstanceId: randomUUID() } : {}),
    }
    : {
      currentEpoch: 1,
      phase: 'upgraded',
      ...(effectiveTenantId !== undefined ? { tenantId: effectiveTenantId } : {}),
      storeInstanceId: randomUUID(),
      activeBackupsBySchemaVersion: {},
      retiredBackupSha256s: [],
    }
  const db = new DatabaseSync(options.sqlitePath)
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    writeRecoveryLineageToDb(db, domainName, nextLineage)
  } finally {
    db.close()
  }
  if (
    existingLedgerEntry !== undefined
    && existingLineage !== undefined
    && existingLedgerEntry.ledger.upgradeLineage !== undefined
    && upgradeLineageEquals(existingLedgerEntry.ledger.upgradeLineage, existingLineage)
  ) {
    await writeAtomicJson(ledgerPath, {
      ...existingLedgerEntry.ledger,
      upgradeLineage: nextLineage,
    }, 0o600)
  }
}

/**
 * Create a consistent, SHA-256 verified backup of a SQLite store, optionally recording it as the
 * active rollback target in `octopus_store_recovery_lineage` (and syncing any existing carry-forward
 * ledger) for explicit operator `octopus-store-recovery backup` workflows.
 *
 * @param options - Source SQLite path, destination backup directory, optional domain/tenant checks, and lineage flag.
 * @returns Written backup manifest and concrete backup file paths.
 */
export async function createVerifiedStoreBackup(options: {
  readonly sqlitePath: string
  readonly backupDir: string
  readonly domainName?: string | undefined
  readonly expectedTenantId?: string | undefined
  readonly recordInLineage?: boolean | undefined
  readonly now?: (() => Date) | undefined
}): Promise<{
  readonly manifest: StoreBackupManifest
  readonly manifestPath: string
  readonly sqliteBackupPath: string
}> {
  const domainName = options.domainName ?? CLOUD_DEPLOYMENT_DOMAIN_NAME
  await assertRegularNonSymlinkFile(options.sqlitePath, 'STORE_MISSING')
  await assertNoBrokenSymlinkAncestor(options.backupDir, 'Backup directory')
  const existingBackupDirStat = await lstat(options.backupDir).catch((error: unknown) => {
    if (isErrnoCode(error, 'ENOENT')) return null
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Backup directory '${options.backupDir}' could not be inspected: ${formatErrorMessage(error)}. No files were modified.`,
    )
  })
  if (existingBackupDirStat !== null && (existingBackupDirStat.isSymbolicLink() || !existingBackupDirStat.isDirectory())) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Backup directory '${options.backupDir}' must be a real directory, not a symlink or file. No files were modified.`,
    )
  }
  const canonicalSqlite = await canonicalizeTargetPath(options.sqlitePath)
  const canonicalBackupDir = await canonicalizeTargetPath(options.backupDir)
  if (canonicalBackupDir === dirname(canonicalSqlite) || isSameOrWithinPath(canonicalSqlite, canonicalBackupDir)) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Backup directory '${options.backupDir}' cannot overlap source SQLite directory '${dirname(canonicalSqlite)}'. No files were modified.`,
    )
  }
  const backupFileName = 'store-backup.sqlite'
  const sqliteBackupPath = join(options.backupDir, backupFileName)
  const manifestPath = join(options.backupDir, 'backup-manifest.json')
  for (const targetFile of [sqliteBackupPath, manifestPath]) {
    const fileStat = await lstat(targetFile).catch((error: unknown) => {
      if (isErrnoCode(error, 'ENOENT')) return null
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Backup destination file '${targetFile}' could not be inspected: ${formatErrorMessage(error)}. No files were modified.`,
      )
    })
    if (fileStat !== null && (fileStat.isSymbolicLink() || !fileStat.isFile())) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Backup destination '${targetFile}' must be a regular file, not a symlink or directory. No files were modified.`,
      )
    }
  }
  const ledgerPath = join(dirname(options.sqlitePath), 'revocations-carryforward.json')
  const existingLedgerEntry = options.recordInLineage === true
    ? await readExistingCarryForwardLedgerStrict(ledgerPath, domainName)
    : undefined
  const connectorLedgerPath = join(dirname(options.sqlitePath), CONNECTOR_CARRY_FORWARD_FILENAME)
  const existingConnectorLedgerEntry = options.recordInLineage === true && domainName === CLOUD_DEPLOYMENT_DOMAIN_NAME
    ? await readExistingConnectorCarryForwardLedgerStrict(connectorLedgerPath)
    : undefined
  const tempBackup = join(options.backupDir, `.store-backup-${randomUUID()}.sqlite`)
  const {
    schemaVersion,
    sqliteLineage,
    identity,
    hasConnectorDomain,
  } = await withReadOnlySqliteInspection(options.sqlitePath, async (sourceDb) => {
    const ver = readUnitVersion(sourceDb, domainName)
    const connectorDomainPresent = readOptionalUnitVersion(sourceDb, CLOUD_CONNECTORS_DOMAIN_NAME) !== undefined
    let lineage: UpgradeLineage | undefined
    let id: StoreOwnershipIdentity | undefined
    if (domainName === CLOUD_DEPLOYMENT_DOMAIN_NAME) {
      lineage = readRecoveryLineageFromDb(sourceDb, domainName, `SQLite store '${options.sqlitePath}'`)
      id = extractStoreOwnershipIdentity(sourceDb, domainName, `SQLite store '${options.sqlitePath}'`, lineage)
      if (options.expectedTenantId !== undefined) {
        if (id.tenantId === null || id.tenantId !== options.expectedTenantId) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `SQLite store '${options.sqlitePath}' tenant identity '${id.tenantId ?? 'unknown'}' does not match expected tenant '${options.expectedTenantId}'. No files were modified.`,
          )
        }
      }
      if (
        options.recordInLineage === true
        && lineage !== undefined
        && existingLedgerEntry?.ledger.upgradeLineage !== undefined
        && !upgradeLineageEquals(lineage, existingLedgerEntry.ledger.upgradeLineage)
      ) {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Carry-forward ledger '${ledgerPath}' recovery lineage contradicts SQLite store '${options.sqlitePath}'. No files were modified.`,
        )
      }
    }
    await mkdir(options.backupDir, { recursive: true, mode: 0o700 })
    // VACUUM INTO creates a clean, self-contained transactional snapshot even under WAL mode
    // without touching or creating `-wal`/`-shm` sidecars in the source store directory.
    const escapedTarget = tempBackup.replaceAll("'", "''")
    try {
      sourceDb.exec(`VACUUM INTO '${escapedTarget}'`)
      await chmod(tempBackup, 0o600)
    } catch (error) {
      await unlink(tempBackup).catch(() => { /* best effort temp cleanup */ })
      throw error
    }
    return { schemaVersion: ver, sqliteLineage: lineage, identity: id, hasConnectorDomain: connectorDomainPresent }
  })
  await rename(tempBackup, sqliteBackupPath)
  const { sha256, bytes } = await sha256File(sqliteBackupPath)
  const nowIso = (options.now?.() ?? new Date()).toISOString()
  const prevLineage = sqliteLineage ?? existingLedgerEntry?.ledger.upgradeLineage
  // On a rolled-back legacy (< v5) store OR a rolled-back pre-Phase-D store (v5 without
  // `im_cloud_connectors` while `connector-revocations-carryforward.json` is still `active_rollback`),
  // keep the active_rollback carry-forward ledgers and SQLite untouched so pending revocations,
  // capability disables, monotonic sequence floors, and uncertain writes remain recoverable until
  // the next upgrade consumes them.
  const isActiveConnectorRollbackPhase = domainName === CLOUD_DEPLOYMENT_DOMAIN_NAME
    && !hasConnectorDomain
    && existingConnectorLedgerEntry?.ledger.lifecycleState === 'active_rollback'
  const isActiveLegacyRollbackPhase = (
    schemaVersion < CLOUD_DEPLOYMENT_SCHEMA_VERSION
    && (
      prevLineage?.phase === 'rolled_back'
      || (existingLedgerEntry !== undefined && (existingLedgerEntry.ledger.lifecycleState ?? 'active_rollback') === 'active_rollback')
    )
  ) || isActiveConnectorRollbackPhase
  const effectiveTenantId = options.expectedTenantId ?? identity?.tenantId ?? prevLineage?.tenantId ?? undefined
  const mintStoreInstanceId = options.recordInLineage === true && !isActiveLegacyRollbackPhase
  const effectiveStoreInstanceId = domainName === CLOUD_DEPLOYMENT_DOMAIN_NAME
    ? (identity?.storeInstanceId ?? prevLineage?.storeInstanceId ?? (mintStoreInstanceId ? randomUUID() : undefined))
    : undefined
  const manifest: StoreBackupManifest = {
    version: 1,
    domain: domainName,
    schemaVersion,
    ...(effectiveTenantId !== undefined ? { tenantId: effectiveTenantId } : {}),
    ...(effectiveStoreInstanceId !== undefined ? { storeInstanceId: effectiveStoreInstanceId } : {}),
    sourcePath: options.sqlitePath,
    backupFileName,
    sha256,
    bytes,
    createdAt: nowIso,
  }
  await writeAtomicJson(manifestPath, manifest, 0o600)

  if (options.recordInLineage === true && domainName === CLOUD_DEPLOYMENT_DOMAIN_NAME && !isActiveLegacyRollbackPhase) {
    const nextEpoch = (prevLineage?.currentEpoch ?? 0) + 1
    const retiredSet = new Set<string>(prevLineage?.retiredBackupSha256s ?? [])
    const nextActiveBackups: Record<string, VerifiedUpgradeBackupRecord> = {}
    for (const [verKey, rec] of Object.entries(prevLineage?.activeBackupsBySchemaVersion ?? {})) {
      if (Number(verKey) < schemaVersion) {
        nextActiveBackups[verKey] = rec
      } else {
        retiredSet.add(rec.backupSha256)
      }
    }
    if (
      prevLineage?.activeRollbackBackupSha256 !== undefined
      && (prevLineage.activeRollbackSchemaVersion ?? schemaVersion) >= schemaVersion
    ) {
      retiredSet.add(prevLineage.activeRollbackBackupSha256)
    }
    nextActiveBackups[String(schemaVersion)] = {
      epoch: nextEpoch,
      backupSha256: manifest.sha256,
      previousSchemaVersion: schemaVersion,
      targetSchemaVersion: schemaVersion,
      recordedAt: nowIso,
    }
    for (const rec of Object.values(nextActiveBackups)) {
      retiredSet.delete(rec.backupSha256)
    }
    const nextLineage: UpgradeLineage = {
      currentEpoch: nextEpoch,
      phase: 'upgraded',
      ...(effectiveTenantId !== undefined ? { tenantId: effectiveTenantId } : {}),
      ...(effectiveStoreInstanceId !== undefined ? { storeInstanceId: effectiveStoreInstanceId } : {}),
      activeBackupsBySchemaVersion: nextActiveBackups,
      retiredBackupSha256s: [...retiredSet].sort(),
    }
    const writeDb = new DatabaseSync(options.sqlitePath)
    try {
      writeDb.exec('PRAGMA busy_timeout = 5000')
      if (
        schemaVersion >= CLOUD_DEPLOYMENT_SCHEMA_V5
        && existingLedgerEntry !== undefined
        && (existingLedgerEntry.ledger.lifecycleState ?? 'active_rollback') === 'active_rollback'
      ) {
        reapplyCarryForwardLedgerOnUpgrade(writeDb, existingLedgerEntry.ledger, domainName, nowIso, schemaVersion)
        reconcileUpgradedV5DeliveryState(writeDb, domainName)
      }
      writeRecoveryLineageToDb(writeDb, domainName, nextLineage)
      checkpointWalBestEffort(writeDb)
    } finally {
      writeDb.close()
    }
    if (existingLedgerEntry !== undefined) {
      await writeAtomicJson(ledgerPath, {
        version: 1,
        domain: domainName,
        lifecycleState: 'consumed_by_upgrade',
        consumedAt: nowIso,
        restoredSchemaVersion: existingLedgerEntry.ledger.restoredSchemaVersion,
        verifiedBackupSha256: manifest.sha256,
        ...(existingLedgerEntry.ledger.preservedCapabilityDisableOps !== undefined
          ? { preservedCapabilityDisableOps: existingLedgerEntry.ledger.preservedCapabilityDisableOps }
          : {}),
        upgradeLineage: nextLineage,
        recordedAt: nowIso,
        preservedRevocations: existingLedgerEntry.ledger.preservedRevocations,
        reconciliation: existingLedgerEntry.ledger.reconciliation,
      }, 0o600)
    }
  }
  return { manifest, manifestPath, sqliteBackupPath }
}

/**
 * Upgrade the `im_cloud_deployment` SQLite unit stamp to the current schema version
 * (`CLOUD_DEPLOYMENT_SCHEMA_VERSION`) ONLY after verifying or creating a pre-upgrade backup,
 * ensuring an older binary cannot silently open a successor-format store.
 *
 * @param options - SQLite path, pre-upgrade backup directory, and optional target schema version / expected tenant ID.
 * @returns Previous schema version, new schema version, and backup manifest.
 */
export async function upgradeStoreWithVerifiedBackup(options: {
  readonly sqlitePath: string
  readonly backupDir: string
  readonly targetSchemaVersion?: number | undefined
  readonly targetScheduleSchemaVersion?: number | undefined
  readonly domainName?: string | undefined
  readonly expectedTenantId?: string | undefined
}): Promise<{
  readonly previousSchemaVersion: number
  readonly newSchemaVersion: number
  readonly schedulePreviousSchemaVersion?: number | undefined
  readonly scheduleNewSchemaVersion?: number | undefined
  readonly scheduleVersionChanged?: boolean | undefined
  readonly scheduleCarryForwardApplied?: boolean | undefined
  readonly backup: StoreBackupManifest
}> {
  const domainName = options.domainName ?? CLOUD_DEPLOYMENT_DOMAIN_NAME
  const targetSchemaVersion = options.targetSchemaVersion ?? CLOUD_DEPLOYMENT_SCHEMA_VERSION
  const targetScheduleSchemaVersion = options.targetScheduleSchemaVersion ?? CLOUD_SCHEDULES_SCHEMA_VERSION
  await assertRegularNonSymlinkFile(options.sqlitePath, 'STORE_MISSING')
  const ledgerPath = join(dirname(options.sqlitePath), 'revocations-carryforward.json')
  const existingLedgerEntry = await readExistingCarryForwardLedgerStrict(ledgerPath, domainName)
  const { observedVersion, observedScheduleVersion, sqliteLineage, storeIdentity } = await withReadOnlySqliteInspection(
    options.sqlitePath,
    (probeDb) => {
      const ver = readUnitVersion(probeDb, domainName)
      const schedVer = readOptionalUnitVersion(probeDb, CLOUD_SCHEDULES_DOMAIN_NAME)
      const lineage = readRecoveryLineageFromDb(probeDb, domainName, `SQLite store '${options.sqlitePath}'`)
      const id = extractStoreOwnershipIdentity(probeDb, domainName, `SQLite store '${options.sqlitePath}'`, lineage)
      return { observedVersion: ver, observedScheduleVersion: schedVer, sqliteLineage: lineage, storeIdentity: id }
    },
  )
  if (observedVersion > targetSchemaVersion) {
    throw new StoreRecoveryError(
      'STORE_VERSION_NEWER',
      `SQLite unit '${domainName}' is stamped version ${observedVersion}, newer than binary schema version ${targetSchemaVersion}; run explicit operator rollback recovery instead`,
    )
  }
  if (observedScheduleVersion !== undefined && observedScheduleVersion > targetScheduleSchemaVersion) {
    throw new StoreRecoveryError(
      'STORE_VERSION_NEWER',
      `SQLite unit '${CLOUD_SCHEDULES_DOMAIN_NAME}' is stamped version ${observedScheduleVersion}, newer than binary schema version ${targetScheduleSchemaVersion}; run explicit operator rollback recovery instead`,
    )
  }
  if (options.expectedTenantId !== undefined) {
    if (storeIdentity.tenantId === null || storeIdentity.tenantId !== options.expectedTenantId) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `SQLite store '${options.sqlitePath}' tenant identity '${storeIdentity.tenantId ?? 'unknown'}' does not match expected tenant '${options.expectedTenantId}'. No files were modified.`,
      )
    }
  }
  if (
    sqliteLineage !== undefined
    && existingLedgerEntry?.ledger.upgradeLineage !== undefined
    && !upgradeLineageEquals(sqliteLineage, existingLedgerEntry.ledger.upgradeLineage)
  ) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Carry-forward ledger '${ledgerPath}' recovery lineage contradicts SQLite store '${options.sqlitePath}'. No files were modified.`,
    )
  }
  const prevLineage = sqliteLineage ?? existingLedgerEntry?.ledger.upgradeLineage
  const effectiveTenantId = options.expectedTenantId ?? storeIdentity.tenantId ?? prevLineage?.tenantId ?? undefined
  const effectiveStoreInstanceId = storeIdentity.storeInstanceId ?? prevLineage?.storeInstanceId ?? randomUUID()
  const { manifest: rawManifest, manifestPath } = await createVerifiedStoreBackup({
    sqlitePath: options.sqlitePath,
    backupDir: options.backupDir,
    domainName,
    ...(options.expectedTenantId !== undefined ? { expectedTenantId: options.expectedTenantId } : {}),
  })
  const manifest: StoreBackupManifest = {
    ...rawManifest,
    ...(effectiveTenantId !== undefined ? { tenantId: effectiveTenantId } : {}),
    storeInstanceId: effectiveStoreInstanceId,
  }
  if (rawManifest.storeInstanceId !== manifest.storeInstanceId || rawManifest.tenantId !== manifest.tenantId) {
    await writeAtomicJson(manifestPath, manifest, 0o600)
  }
  const nowIso = new Date().toISOString()
  const nextEpoch = (prevLineage?.currentEpoch ?? 0) + 1
  const db = new DatabaseSync(options.sqlitePath)
  let previousSchemaVersion: number
  let newSchemaVersion: number
  let schedulePreviousSchemaVersion: number | undefined
  let scheduleNewSchemaVersion: number | undefined
  let nextLineage: UpgradeLineage
  try {
    const current = readUnitVersion(db, domainName)
    if (current > targetSchemaVersion) {
      throw new StoreRecoveryError(
        'STORE_VERSION_NEWER',
        `SQLite unit '${domainName}' advanced to version ${current}, newer than binary schema version ${targetSchemaVersion}`,
      )
    }
    previousSchemaVersion = current
    newSchemaVersion = Math.max(current, targetSchemaVersion)
    const currentScheduleVersion = readOptionalUnitVersion(db, CLOUD_SCHEDULES_DOMAIN_NAME)
    if (currentScheduleVersion !== undefined && currentScheduleVersion > targetScheduleSchemaVersion) {
      throw new StoreRecoveryError(
        'STORE_VERSION_NEWER',
        `SQLite unit '${CLOUD_SCHEDULES_DOMAIN_NAME}' advanced to version ${currentScheduleVersion}, newer than binary schema version ${targetScheduleSchemaVersion}`,
      )
    }
    schedulePreviousSchemaVersion = currentScheduleVersion
    scheduleNewSchemaVersion = currentScheduleVersion !== undefined
      ? Math.max(currentScheduleVersion, targetScheduleSchemaVersion)
      : undefined
    const retiredSet = new Set<string>(prevLineage?.retiredBackupSha256s ?? [])
    const nextActiveBackups: Record<string, VerifiedUpgradeBackupRecord> = {}
    if (previousSchemaVersion < newSchemaVersion) {
      for (const rec of Object.values(prevLineage?.activeBackupsBySchemaVersion ?? {})) {
        retiredSet.add(rec.backupSha256)
      }
      if (prevLineage?.activeRollbackBackupSha256 !== undefined) {
        retiredSet.add(prevLineage.activeRollbackBackupSha256)
      }
      if (existingLedgerEntry !== undefined) {
        retiredSet.add(existingLedgerEntry.ledger.verifiedBackupSha256)
      }
    } else {
      for (const [verKey, rec] of Object.entries(prevLineage?.activeBackupsBySchemaVersion ?? {})) {
        if (Number(verKey) < previousSchemaVersion) {
          nextActiveBackups[verKey] = rec
        } else {
          retiredSet.add(rec.backupSha256)
        }
      }
      if (
        prevLineage?.activeRollbackBackupSha256 !== undefined
        && (prevLineage.activeRollbackSchemaVersion ?? previousSchemaVersion) >= previousSchemaVersion
      ) {
        retiredSet.add(prevLineage.activeRollbackBackupSha256)
      }
    }
    nextActiveBackups[String(previousSchemaVersion)] = {
      epoch: nextEpoch,
      backupSha256: manifest.sha256,
      previousSchemaVersion,
      targetSchemaVersion: newSchemaVersion,
      recordedAt: nowIso,
    }
    for (const rec of Object.values(nextActiveBackups)) {
      retiredSet.delete(rec.backupSha256)
    }
    nextLineage = {
      currentEpoch: nextEpoch,
      phase: 'upgraded',
      ...(effectiveTenantId !== undefined ? { tenantId: effectiveTenantId } : {}),
      storeInstanceId: effectiveStoreInstanceId,
      activeBackupsBySchemaVersion: nextActiveBackups,
      retiredBackupSha256s: [...retiredSet].sort(),
    }
    if (current < targetSchemaVersion) {
      db.prepare('UPDATE units SET version = ? WHERE name = ?').run(targetSchemaVersion, domainName)
    }
    if (
      schedulePreviousSchemaVersion !== undefined
      && scheduleNewSchemaVersion !== undefined
      && schedulePreviousSchemaVersion < scheduleNewSchemaVersion
    ) {
      ensureScheduleV2DomainMaterialized(db)
      db.prepare('UPDATE units SET version = ? WHERE name = ? AND version < ?').run(
        scheduleNewSchemaVersion,
        CLOUD_SCHEDULES_DOMAIN_NAME,
        scheduleNewSchemaVersion,
      )
    }
    if (
      targetSchemaVersion >= CLOUD_DEPLOYMENT_SCHEMA_V5
      && existingLedgerEntry !== undefined
      && (
        current < targetSchemaVersion
        || (existingLedgerEntry.ledger.lifecycleState ?? 'active_rollback') === 'active_rollback'
      )
    ) {
      reapplyCarryForwardLedgerOnUpgrade(db, existingLedgerEntry.ledger, domainName, nowIso, targetSchemaVersion)
    }
    if (targetSchemaVersion >= CLOUD_DEPLOYMENT_SCHEMA_V5) {
      reconcileUpgradedV5DeliveryState(db, domainName)
    }
    writeRecoveryLineageToDb(db, domainName, nextLineage)
    checkpointWalBestEffort(db)
  } finally {
    db.close()
  }
  if (targetSchemaVersion >= CLOUD_DEPLOYMENT_SCHEMA_V5) {
    await applyConnectorCarryForwardLedgerIfPresent({ sqlitePath: options.sqlitePath })
  }
  let scheduleCarryForwardApplied = false
  if (targetScheduleSchemaVersion >= CLOUD_SCHEDULES_SCHEMA_V2) {
    const schedCarry = await applyScheduleCarryForwardLedgerIfPresent({ sqlitePath: options.sqlitePath })
    scheduleCarryForwardApplied = schedCarry.applied
    if (schedCarry.applied) {
      if (schedulePreviousSchemaVersion === undefined) schedulePreviousSchemaVersion = CLOUD_SCHEDULES_SCHEMA_V1
      scheduleNewSchemaVersion = CLOUD_SCHEDULES_SCHEMA_V2
    }
  }
  if (existingLedgerEntry !== undefined) {
    await writeAtomicJson(ledgerPath, {
      version: 1,
      domain: domainName,
      lifecycleState: 'consumed_by_upgrade',
      consumedAt: nowIso,
      restoredSchemaVersion: existingLedgerEntry.ledger.restoredSchemaVersion,
      verifiedBackupSha256: manifest.sha256,
      ...(existingLedgerEntry.ledger.preservedCapabilityDisableOps !== undefined
        ? { preservedCapabilityDisableOps: existingLedgerEntry.ledger.preservedCapabilityDisableOps }
        : {}),
      ...(existingLedgerEntry.ledger.preservedProjectCapabilityDisableOps !== undefined
        ? { preservedProjectCapabilityDisableOps: existingLedgerEntry.ledger.preservedProjectCapabilityDisableOps }
        : {}),
      upgradeLineage: nextLineage,
      recordedAt: nowIso,
      preservedRevocations: existingLedgerEntry.ledger.preservedRevocations,
      reconciliation: existingLedgerEntry.ledger.reconciliation,
    }, 0o600)
  }
  const scheduleVersionChanged = schedulePreviousSchemaVersion !== undefined
    && scheduleNewSchemaVersion !== undefined
    && schedulePreviousSchemaVersion < scheduleNewSchemaVersion
  return {
    previousSchemaVersion,
    newSchemaVersion,
    ...(schedulePreviousSchemaVersion !== undefined ? { schedulePreviousSchemaVersion } : {}),
    ...(scheduleNewSchemaVersion !== undefined ? { scheduleNewSchemaVersion } : {}),
    ...(schedulePreviousSchemaVersion !== undefined || scheduleCarryForwardApplied
      ? { scheduleVersionChanged, scheduleCarryForwardApplied }
      : {}),
    backup: manifest,
  }
}

/** Result returned by {@link ensureCloudDeploymentStoreUpgraded} before opening the runtime SQLite backend. */
export type EnsureStoreUpgradeResult =
  | { readonly migrated: false; readonly reason: 'store_absent' | 'unit_absent' }
  | { readonly migrated: false; readonly reason: 'already_current'; readonly schemaVersion: number }
  | {
    readonly migrated: true
    readonly previousSchemaVersion: number
    readonly newSchemaVersion: number
    readonly backupDir: string
    readonly backup: StoreBackupManifest
  }

/**
 * Inspect an existing tenant SQLite store before runtime startup and, when its `im_cloud_deployment`
 * unit is stamped below the current schema version, take a verified pre-upgrade backup and stamp the
 * unit monotonically. Fails closed if the store is stamped newer than this binary.
 *
 * @param options - Tenant SQLite path, parent directory for verified backups, and optional version/domain overrides.
 * @returns Whether a verified backup and schema-version upgrade occurred.
 */
export async function ensureCloudDeploymentStoreUpgraded(options: {
  readonly sqlitePath: string
  readonly backupParentDir: string
  readonly targetSchemaVersion?: number | undefined
  readonly domainName?: string | undefined
  readonly expectedTenantId?: string | undefined
}): Promise<EnsureStoreUpgradeResult> {
  const domainName = options.domainName ?? CLOUD_DEPLOYMENT_DOMAIN_NAME
  const targetSchemaVersion = options.targetSchemaVersion ?? CLOUD_DEPLOYMENT_SCHEMA_VERSION
  try {
    await stat(options.sqlitePath)
  } catch {
    return { migrated: false, reason: 'store_absent' }
  }
  await assertRegularNonSymlinkFile(options.sqlitePath, 'STORE_MISSING')
  const { current, currentScheduleVersion } = await withReadOnlySqliteInspection(
    options.sqlitePath,
    probeDb => ({
      current: readOptionalUnitVersion(probeDb, domainName),
      currentScheduleVersion: readOptionalUnitVersion(probeDb, CLOUD_SCHEDULES_DOMAIN_NAME),
    }),
  )
  if (current === undefined) {
    return { migrated: false, reason: 'unit_absent' }
  }
  if (currentScheduleVersion !== undefined && currentScheduleVersion > CLOUD_SCHEDULES_SCHEMA_VERSION) {
    throw new StoreRecoveryError(
      'STORE_VERSION_NEWER',
      `SQLite unit '${CLOUD_SCHEDULES_DOMAIN_NAME}' is stamped version ${currentScheduleVersion}, newer than binary schema version ${CLOUD_SCHEDULES_SCHEMA_VERSION}; fail closed and run explicit operator rollback recovery`,
    )
  }
  if (current === targetSchemaVersion) {
    if (currentScheduleVersion !== undefined && currentScheduleVersion < CLOUD_SCHEDULES_SCHEMA_VERSION) {
      const backupDir = join(
        options.backupParentDir,
        `pre-upgrade-schedules-v${currentScheduleVersion}-to-v${CLOUD_SCHEDULES_SCHEMA_VERSION}-${Date.now()}-${randomUUID().slice(0, 8)}`,
      )
      const upgraded = await upgradeStoreWithVerifiedBackup({
        sqlitePath: options.sqlitePath,
        backupDir,
        targetSchemaVersion,
        targetScheduleSchemaVersion: CLOUD_SCHEDULES_SCHEMA_VERSION,
        domainName,
        ...(options.expectedTenantId !== undefined ? { expectedTenantId: options.expectedTenantId } : {}),
      })
      return {
        migrated: true,
        previousSchemaVersion: upgraded.previousSchemaVersion,
        newSchemaVersion: upgraded.newSchemaVersion,
        backupDir,
        backup: upgraded.backup,
      }
    }
    if (targetSchemaVersion >= CLOUD_DEPLOYMENT_SCHEMA_V5) {
      await applyConnectorCarryForwardLedgerIfPresent({ sqlitePath: options.sqlitePath })
    }
    await applyScheduleCarryForwardLedgerIfPresent({ sqlitePath: options.sqlitePath })
    return { migrated: false, reason: 'already_current', schemaVersion: current }
  }
  if (current > targetSchemaVersion) {
    throw new StoreRecoveryError(
      'STORE_VERSION_NEWER',
      `SQLite unit '${domainName}' is stamped version ${current}, newer than binary schema version ${targetSchemaVersion}; fail closed and run explicit operator rollback recovery`,
    )
  }
  const backupDir = join(
    options.backupParentDir,
    `pre-upgrade-v${current}-to-v${targetSchemaVersion}-${Date.now()}-${randomUUID().slice(0, 8)}`,
  )
  const upgraded = await upgradeStoreWithVerifiedBackup({
    sqlitePath: options.sqlitePath,
    backupDir,
    targetSchemaVersion,
    domainName,
    ...(options.expectedTenantId !== undefined ? { expectedTenantId: options.expectedTenantId } : {}),
  })
  return {
    migrated: true,
    previousSchemaVersion: upgraded.previousSchemaVersion,
    newSchemaVersion: upgraded.newSchemaVersion,
    backupDir,
    backup: upgraded.backup,
  }
}

function highestGenerationInState(
  backupActive: Record<string, unknown> | undefined,
  backupGens: Map<string, Record<string, unknown>>,
  newerGens: Map<string, Record<string, unknown>>,
  ingressRoute: IngressTenantRouteState | undefined,
): number {
  let maxGen = 0
  const bump = (value: unknown): void => {
    if (typeof value === 'number' && Number.isInteger(value) && value > maxGen) {
      maxGen = value
    }
  }
  bump(backupActive?.generation)
  bump(backupActive?.previousGeneration)
  for (const gen of backupGens.values()) bump(gen.generation)
  for (const gen of newerGens.values()) bump(gen.generation)
  if (ingressRoute !== undefined) {
    bump(ingressRoute.activeGeneration)
    bump(ingressRoute.previousGeneration)
    for (const snap of Object.values(ingressRoute.retainedGenerations)) {
      bump(snap.generation)
    }
  }
  return maxGen
}

function latestRetainedNonActive(
  retained: Readonly<Record<string, IngressGenerationSnapshot>>,
  activeGeneration: number,
): IngressGenerationSnapshot | null {
  let latest: IngressGenerationSnapshot | null = null
  for (const snap of Object.values(retained)) {
    if (snap.generation === activeGeneration) continue
    if (latest === null || snap.generation > latest.generation) {
      latest = snap
    }
  }
  return latest
}

const SNAPSHOT_VERSION_RE = /^v([1-9]\d*)$/
const REVISION_ID_RE = /^rev-(\d+)$/

function parseSnapshotVersionNumber(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const match = SNAPSHOT_VERSION_RE.exec(value)
  if (match === null) return null
  const parsed = Number(match[1])
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

function parseRevisionNumber(revisionId: string): number | null {
  const match = REVISION_ID_RE.exec(revisionId)
  if (match === null) return null
  const parsed = Number(match[1])
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
}

function sortSnapshotVersions(versions: Iterable<string>): string[] {
  return [...new Set(versions)].sort((a, b) => (parseSnapshotVersionNumber(a) ?? 0) - (parseSnapshotVersionNumber(b) ?? 0))
}

function isErrnoCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === code
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const LINUX_LIVE_STATE_ROOT = '/var/lib/dsh-im'

async function canonicalizeTargetPath(targetPath: string): Promise<string> {
  const abs = resolve(targetPath)
  const trailing: string[] = []
  let probe = abs
  while (true) {
    try {
      const resolved = await realpath(probe)
      return trailing.length === 0 ? resolved : join(resolved, ...trailing.reverse())
    } catch (error) {
      if (!isErrnoCode(error, 'ENOENT')) {
        return trailing.length === 0 ? probe : join(probe, ...trailing.reverse())
      }
      const parent = dirname(probe)
      if (parent === probe) return abs
      trailing.push(basename(probe))
      probe = parent
    }
  }
}

function isSameOrWithinPath(candidate: string, root: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

async function copySqliteForReadOnlyInspection(
  sqlitePath: string,
  missingCode: 'STORE_MISSING' | 'BACKUP_MISSING' = 'STORE_MISSING',
): Promise<{ readonly path: string; readonly cleanup: () => Promise<void> }> {
  await assertRegularNonSymlinkFile(sqlitePath, missingCode)
  const scratchDir = await mkdtemp(join(tmpdir(), 'dsh-recover-ro-'))
  await chmod(scratchDir, 0o700)
  const copiedPath = join(scratchDir, 'inspect.sqlite')
  try {
    await copyFile(sqlitePath, copiedPath)
    await chmod(copiedPath, 0o600)
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${sqlitePath}${suffix}`
      const st = await lstat(sidecar).catch((error: unknown) => {
        if (isErrnoCode(error, 'ENOENT')) return null
        throw error
      })
      if (st !== null) {
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new StoreRecoveryError(
            missingCode === 'BACKUP_MISSING' ? 'BACKUP_INTEGRITY_FAILED' : 'STORE_INVALID',
            `SQLite sidecar '${sidecar}' must be a regular file, not a symlink or directory. No files were modified.`,
          )
        }
        await copyFile(sidecar, `${copiedPath}${suffix}`)
        await chmod(`${copiedPath}${suffix}`, 0o600)
      }
    }
  } catch (error) {
    await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
  return {
    path: copiedPath,
    cleanup: async () => {
      await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined)
    },
  }
}

async function withReadOnlySqliteInspection<T>(
  sqlitePath: string,
  fn: (db: DatabaseSync) => Promise<T> | T,
  missingCode: 'STORE_MISSING' | 'BACKUP_MISSING' = 'STORE_MISSING',
): Promise<T> {
  const inspection = await copySqliteForReadOnlyInspection(sqlitePath, missingCode)
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(inspection.path, { readOnly: true })
    return await fn(db)
  } finally {
    db?.close()
    await inspection.cleanup()
  }
}

/**
 * Check whether an existing SQLite store contains a `units` row for `domainName` using a private
 * read-only scratch copy so pre-flight inspection never creates `-wal`/`-shm` sidecars in the
 * source directory and fails closed on symlinked sidecars.
 *
 * @param sqlitePath - Absolute SQLite database path.
 * @param domainName - Storage domain name.
 * @returns True when the unit row exists.
 */
export async function hasStoreUnitRow(sqlitePath: string, domainName: string): Promise<boolean> {
  return withReadOnlySqliteInspection(sqlitePath, (db) => {
    const unitsTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'units'").get()
    if (unitsTable === undefined) return false
    const row = db.prepare('SELECT version FROM units WHERE name = ?').get(domainName)
    return row !== undefined
  })
}

async function assertNoBrokenSymlinkAncestor(targetPath: string, label: string): Promise<void> {
  let probe = resolve(targetPath)
  while (true) {
    const lst = await lstat(probe).catch(() => null)
    if (lst !== null && lst.isSymbolicLink()) {
      const targetStat = await stat(probe).catch(() => null)
      if (targetStat === null) {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `${label} '${targetPath}' traverses broken symlink '${probe}'. No files were modified.`,
        )
      }
    }
    const parent = dirname(probe)
    if (parent === probe) return
    probe = parent
  }
}

interface VerifiedSharedRevisionRecord {
  readonly employeeId: string
  readonly revisionId: string
  readonly manifestDigest: string
  readonly sourceRevision: number
}

function extractVerifiedSharedRevisionRecord(
  revId: string,
  rev: Record<string, unknown>,
): VerifiedSharedRevisionRecord | null {
  if (isRollbackTombstoneRevision(rev) || rev.status === 'failed') return null
  if (typeof rev.uploadRequestId !== 'string' || !rev.uploadRequestId.startsWith('shared:')) return null
  if (typeof rev.tenantId !== 'string' || rev.tenantId.length === 0) return null
  if (typeof rev.createdByTokenId !== 'string' || !rev.createdByTokenId.startsWith('member:')) return null
  const memberId = rev.createdByTokenId.slice('member:'.length)
  if (memberId.length === 0) return null
  if (typeof rev.manifestDigest !== 'string' || !SHA256_HEX_RE.test(rev.manifestDigest)) return null
  const manifest = rev.manifest
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) return null
  const manifestRec = manifest as Record<string, unknown>
  if (manifestRec.sourceKind !== 'employee') return null
  const target = manifestRec.target
  if (typeof target !== 'object' || target === null || Array.isArray(target)) return null
  const targetRec = target as Record<string, unknown>
  if (typeof targetRec.id !== 'string' || targetRec.id.length === 0) return null
  const sourceRevision = typeof targetRec.sourceRevision === 'number'
    && Number.isInteger(targetRec.sourceRevision)
    && targetRec.sourceRevision >= 0
    ? targetRec.sourceRevision
    : 0
  const employeeId = deterministicUuid(JSON.stringify([rev.tenantId, memberId, targetRec.id]))
  const expectedUploadRequestId = `shared:${createHash('sha256').update(JSON.stringify([employeeId, rev.manifestDigest])).digest('hex')}`
  if (rev.uploadRequestId !== expectedUploadRequestId) return null
  return { employeeId, revisionId: revId, manifestDigest: rev.manifestDigest, sourceRevision }
}

async function resolveRollbackPublishRoot(
  explicitPublishRoot: string | undefined,
  outputSqlitePath: string,
  canonicalOutput: string,
  canonicalNewer: string,
  backupRevisions: Map<string, Record<string, unknown>>,
  newerRevisions: Map<string, Record<string, unknown>>,
): Promise<string | null> {
  if (explicitPublishRoot !== undefined) return explicitPublishRoot
  const isInPlace = canonicalOutput === canonicalNewer
  const sameDirectoryAsSource = dirname(canonicalOutput) === dirname(canonicalNewer)

  // Only inspect `<dirname(output)>/deployments/snapshots` when operating in-place OR when
  // the out-of-place output lives in its own isolated directory separate from the source.
  // Reject symlinks (including broken/escaping symlinks) on either `deployments` or `snapshots`.
  if (isInPlace || !sameDirectoryAsSource) {
    const deploymentsDir = join(dirname(outputSqlitePath), 'deployments')
    const deploymentsStat = await lstat(deploymentsDir).catch((error: unknown) => {
      if (isErrnoCode(error, 'ENOENT')) return null
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Snapshot deployments directory '${deploymentsDir}' could not be inspected: ${formatErrorMessage(error)}. No files were modified.`,
      )
    })
    if (deploymentsStat !== null) {
      if (deploymentsStat.isSymbolicLink() || !deploymentsStat.isDirectory()) {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Snapshot deployments path '${deploymentsDir}' must be a real directory, not a symlink or file. No files were modified.`,
        )
      }
      const defaultRoot = join(deploymentsDir, 'snapshots')
      const defaultStat = await lstat(defaultRoot).catch((error: unknown) => {
        if (isErrnoCode(error, 'ENOENT')) return null
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Snapshot publish root '${defaultRoot}' could not be inspected: ${formatErrorMessage(error)}. No files were modified.`,
        )
      })
      if (defaultStat !== null) {
        if (defaultStat.isSymbolicLink() || !defaultStat.isDirectory()) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Snapshot publish root '${defaultRoot}' must be a real directory, not a symlink or file. No files were modified.`,
          )
        }
        return defaultRoot
      }
    }
  }

  // Never infer a live snapshot directory from `rev.snapshotPath` during out-of-place recovery.
  if (!isInPlace) return null

  const inferredCandidates = new Set<string>()
  const canonicalOutputDir = dirname(canonicalOutput)
  for (const rev of [...backupRevisions.values(), ...newerRevisions.values()]) {
    if (rev.tenantId === REVOKED_TOMBSTONE_TENANT_ID) continue
    if (typeof rev.snapshotPath !== 'string' || rev.snapshotPath.length === 0) continue
    const leaf = basename(rev.snapshotPath)
    const parent = dirname(rev.snapshotPath)
    if (SNAPSHOT_VERSION_RE.test(leaf) && basename(parent) === 'versions') {
      inferredCandidates.add(dirname(parent))
    }
  }
  if (inferredCandidates.size === 1) {
    const [candidate] = inferredCandidates
    if (candidate !== undefined) {
      const candidateStat = await lstat(candidate).catch(() => null)
      if (candidateStat !== null) {
        const canonicalCandidate = await canonicalizeTargetPath(candidate)
        if (isSameOrWithinPath(canonicalCandidate, canonicalOutputDir)) {
          return candidate
        }
      }
    }
  }
  return null
}

async function writeAtomicTextFile(path: string, text: string, mode = 0o600): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const tempPath = `${path}.tmp-${randomUUID()}`
  const handle = await open(tempPath, 'w', mode)
  try {
    await handle.writeFile(text, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(tempPath, path)
}

function buildReservationTombstoneRevision(params: {
  readonly revisionId: string
  readonly snapshotVersion: string
  readonly manifestDigest: string
  readonly createdAt: string
  readonly uploadRequestId: string
  readonly lastError: string
  readonly targetSchemaVersion: number
  readonly revokedAt?: string | undefined
  readonly partialChannelAllow?: boolean | undefined
  readonly manifestOverride?: CloudReleaseManifest | undefined
}): Record<string, unknown> {
  return {
    revisionId: params.revisionId,
    tenantId: REVOKED_TOMBSTONE_TENANT_ID,
    projectCode: REVOKED_TOMBSTONE_PROJECT_CODE,
    uploadRequestId: params.uploadRequestId,
    manifestDigest: params.manifestDigest,
    manifest: params.manifestOverride ?? buildFailClosedV4Manifest(
      REVOKED_TOMBSTONE_TENANT_ID,
      REVOKED_TOMBSTONE_PROJECT_CODE,
      params.partialChannelAllow === true,
    ),
    snapshotVersion: params.snapshotVersion,
    snapshotPath: REVOKED_TOMBSTONE_SNAPSHOT_PATH,
    status: 'failed',
    generation: 0,
    ingressEnabled: false,
    createdAt: params.createdAt,
    activatedAt: null,
    supersededAt: null,
    createdByTokenId: 'system-rollback-recovery',
    lastActivationRequestId: null,
    lastError: params.lastError.slice(0, 512),
    ...(params.targetSchemaVersion >= CLOUD_DEPLOYMENT_SCHEMA_V5 && params.revokedAt !== undefined
      ? { revokedAt: params.revokedAt }
      : {}),
  }
}

/**
 * Explicit operator binary-rollback recovery. Verifies the pre-upgrade SQLite backup's
 * SHA-256 digest and schema compatibility, extracts ALL acknowledged revocations and newer
 * records from the successor-format store (read-only), enforces legacy-readable fail-closed
 * state over tenant revisions, generations, active pointer, bound routes, pinned outbox
 * deliveries, shared employees, publication requests, snapshot allocation/current pointer,
 * and optional ingress route storage, fails closed without mutating outputs if any state
 * cannot be safely projected, and writes a digest-verified carry-forward ledger for re-upgrades.
 *
 * @param options - Backup directory, successor-format SQLite path, output path, target schema version, and optional ingress/publish paths.
 * @returns Complete verified recovery and reconciliation receipt.
 */
export async function recoverStoreForBinaryRollback(options: {
  readonly backupDir: string
  readonly newerSqlitePath: string
  readonly outputSqlitePath: string
  readonly targetSchemaVersion: number
  readonly targetScheduleSchemaVersion?: number | undefined
  readonly targetIngressSchemaVersion?: number | undefined
  readonly domainName?: string | undefined
  readonly expectedTenantId?: string | undefined
  readonly ingressSqlitePath?: string | undefined
  readonly publishRoot?: string | undefined
  readonly acknowledgeConnectorReconciliation?: boolean | undefined
}): Promise<BinaryRollbackRecoveryResult> {
  const domainName = options.domainName ?? CLOUD_DEPLOYMENT_DOMAIN_NAME
  const manifestPath = join(options.backupDir, 'backup-manifest.json')
  let manifestRaw: string
  try {
    manifestRaw = await readFile(manifestPath, 'utf8')
  } catch {
    throw new StoreRecoveryError('BACKUP_MISSING', `Verified backup manifest not found at '${manifestPath}'`)
  }
  let manifestJson: unknown
  try {
    manifestJson = JSON.parse(manifestRaw)
  } catch {
    throw new StoreRecoveryError('BACKUP_INTEGRITY_FAILED', 'Backup manifest is not valid JSON')
  }
  const parsedManifest = storeBackupManifestSchema.safeParse(manifestJson)
  if (!parsedManifest.success) {
    throw new StoreRecoveryError('BACKUP_INTEGRITY_FAILED', 'Backup manifest failed schema verification')
  }
  const manifest = parsedManifest.data
  if (manifest.domain !== domainName) {
    throw new StoreRecoveryError('BACKUP_INTEGRITY_FAILED', `Backup domain '${manifest.domain}' does not match '${domainName}'`)
  }
  if (manifest.schemaVersion > options.targetSchemaVersion) {
    throw new StoreRecoveryError(
      'BACKUP_VERSION_INCOMPATIBLE',
      `Backup schema version ${manifest.schemaVersion} exceeds target binary version ${options.targetSchemaVersion}`,
    )
  }
  const sqliteBackupPath = join(options.backupDir, manifest.backupFileName)
  await assertRegularNonSymlinkFile(sqliteBackupPath, 'BACKUP_MISSING')
  await assertRegularNonSymlinkFile(options.newerSqlitePath, 'STORE_MISSING')
  if (options.ingressSqlitePath !== undefined) {
    await assertRegularNonSymlinkFile(options.ingressSqlitePath, 'STORE_MISSING')
  }
  let actualHash: { readonly sha256: string; readonly bytes: number }
  try {
    actualHash = await sha256File(sqliteBackupPath)
  } catch {
    throw new StoreRecoveryError('BACKUP_MISSING', `Backup SQLite file '${sqliteBackupPath}' is missing`)
  }
  if (actualHash.sha256 !== manifest.sha256 || actualHash.bytes !== manifest.bytes) {
    throw new StoreRecoveryError('BACKUP_INTEGRITY_FAILED', 'Pre-upgrade backup SHA-256 digest or size mismatch')
  }

  try {
    const outStat = await lstat(options.outputSqlitePath)
    if (outStat.isSymbolicLink() || !outStat.isFile()) {
      throw new StoreRecoveryError('STORE_INVALID', `Output SQLite path '${options.outputSqlitePath}' must be a regular file`)
    }
  } catch (error) {
    if (error instanceof StoreRecoveryError) throw error
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  await assertNoBrokenSymlinkAncestor(options.outputSqlitePath, 'Output SQLite path')
  await assertNoBrokenSymlinkAncestor(options.backupDir, 'Backup directory')
  if (options.ingressSqlitePath !== undefined) {
    await assertNoBrokenSymlinkAncestor(options.ingressSqlitePath, 'Ingress SQLite path')
  }
  if (options.publishRoot !== undefined) {
    await assertNoBrokenSymlinkAncestor(options.publishRoot, 'Snapshot publish root')
  }
  const backupDirStat = await lstat(options.backupDir).catch(() => null)
  if (backupDirStat === null || backupDirStat.isSymbolicLink() || !backupDirStat.isDirectory()) {
    throw new StoreRecoveryError(
      'BACKUP_MISSING',
      `Backup directory '${options.backupDir}' must be an existing non-symlink directory. No files were modified.`,
    )
  }
  const canonicalNewer = await canonicalizeTargetPath(options.newerSqlitePath)
  const canonicalOutput = await canonicalizeTargetPath(options.outputSqlitePath)
  const canonicalBackupDir = await canonicalizeTargetPath(options.backupDir)
  const canonicalNewerDir = dirname(canonicalNewer)
  const canonicalOutputDir = dirname(canonicalOutput)
  const canonicalIngress = options.ingressSqlitePath !== undefined
    ? await canonicalizeTargetPath(options.ingressSqlitePath)
    : undefined
  const canonicalPublishRoot = options.publishRoot !== undefined
    ? await canonicalizeTargetPath(options.publishRoot)
    : undefined
  const canonicalLiveRoot = process.platform === 'linux'
    ? await canonicalizeTargetPath(LINUX_LIVE_STATE_ROOT)
    : undefined
  const canonicalProtectedLiveRoots = process.platform === 'linux'
    ? await Promise.all([
      canonicalizeTargetPath(LINUX_LIVE_STATE_ROOT),
      canonicalizeTargetPath(LINUX_ETC_ROOT),
      canonicalizeTargetPath(LINUX_SYSTEMD_ROOT),
    ])
    : []
  const canonicalDefaultIngresses = process.platform === 'linux'
    ? await Promise.all(LINUX_CANONICAL_INGRESS_SQLITES.map(p => canonicalizeTargetPath(p)))
    : []
  const isCanonicalDefaultIngress = (candidate: string): boolean => canonicalDefaultIngresses.includes(candidate)
  const matchingProtectedLiveRoot = (candidate: string): string | undefined => canonicalProtectedLiveRoots.find(
    root => isSameOrWithinPath(candidate, root) || isSameOrWithinPath(root, candidate),
  )

  if (resolve(options.newerSqlitePath) !== resolve(options.outputSqlitePath) && canonicalNewer === canonicalOutput) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Input store '${options.newerSqlitePath}' and output '${options.outputSqlitePath}' resolve to the same canonical file '${canonicalNewer}' through different paths; refusing ambiguous symlink alias. No files were modified.`,
    )
  }
  const outputSlug = process.platform === 'linux' ? LINUX_TENANT_SQLITE_RE.exec(canonicalOutput)?.[1] : undefined
  const newerSlug = process.platform === 'linux' ? LINUX_TENANT_SQLITE_RE.exec(canonicalNewer)?.[1] : undefined
  if (outputSlug !== undefined && newerSlug !== undefined && outputSlug !== newerSlug) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Input store tenant slug '${newerSlug}' contradicts output store tenant slug '${outputSlug}'. No files were modified.`,
    )
  }
  const isInPlace = canonicalNewer === canonicalOutput
  const isOutOfPlace = !isInPlace
  const isOfflineLinuxTarget = process.platform === 'linux' && outputSlug === undefined

  if (isSameOrWithinPath(canonicalOutput, canonicalBackupDir)) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Output SQLite path '${options.outputSqlitePath}' cannot reside inside backup directory '${options.backupDir}'. No files were modified.`,
    )
  }
  if (canonicalIngress !== undefined && isSameOrWithinPath(canonicalIngress, canonicalBackupDir)) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Ingress SQLite path '${options.ingressSqlitePath}' cannot reside inside backup directory '${options.backupDir}'. No files were modified.`,
    )
  }
  if (canonicalIngress !== undefined && (canonicalIngress === canonicalNewer || canonicalIngress === canonicalOutput)) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Ingress SQLite path '${options.ingressSqlitePath}' cannot match tenant store path. No files were modified.`,
    )
  }
  if (canonicalPublishRoot !== undefined && isSameOrWithinPath(canonicalPublishRoot, canonicalBackupDir)) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Snapshot publish root '${options.publishRoot}' cannot reside inside backup directory '${options.backupDir}'. No files were modified.`,
    )
  }
  if (canonicalPublishRoot !== undefined && !isSameOrWithinPath(canonicalPublishRoot, canonicalOutputDir)) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Snapshot publish root '${options.publishRoot}' must resolve inside target state directory '${canonicalOutputDir}'. No files were modified.`,
    )
  }
  if (isOutOfPlace) {
    if (isSameOrWithinPath(canonicalOutputDir, canonicalNewerDir) || isSameOrWithinPath(canonicalNewer, canonicalOutputDir)) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Out-of-place output '${options.outputSqlitePath}' must use an isolated directory outside source store directory '${canonicalNewerDir}' so source files and directories cannot be mutated. No files were modified.`,
      )
    }
    if (isSameOrWithinPath(canonicalBackupDir, canonicalOutputDir)) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Out-of-place output directory '${canonicalOutputDir}' cannot enclose backup directory '${options.backupDir}'. No files were modified.`,
      )
    }
    const outputLiveRoot = matchingProtectedLiveRoot(canonicalOutputDir)
    if (outputLiveRoot !== undefined) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Out-of-place output '${options.outputSqlitePath}' cannot target or enclose live host state root '${outputLiveRoot}'. No files were modified.`,
      )
    }
    if (canonicalIngress !== undefined && !isSameOrWithinPath(canonicalIngress, canonicalOutputDir)) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Out-of-place ingress SQLite '${options.ingressSqlitePath}' must resolve inside isolated output directory '${canonicalOutputDir}'. No files were modified.`,
      )
    }
  } else if (process.platform === 'linux') {
    if (isOfflineLinuxTarget) {
      const outputLiveRoot = matchingProtectedLiveRoot(canonicalOutputDir) ?? matchingProtectedLiveRoot(canonicalOutput)
      if (outputLiveRoot !== undefined) {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Offline in-place output '${options.outputSqlitePath}' cannot target or enclose live host root '${outputLiveRoot}'. No files were modified.`,
        )
      }
      if (canonicalIngress !== undefined) {
        const ingressLiveRoot = matchingProtectedLiveRoot(canonicalIngress)
        if (ingressLiveRoot !== undefined || isCanonicalDefaultIngress(canonicalIngress)) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Offline in-place recovery cannot mutate live host ingress store '${options.ingressSqlitePath}'. No files were modified.`,
          )
        }
      }
      if (canonicalPublishRoot !== undefined) {
        const pubLiveRoot = matchingProtectedLiveRoot(canonicalPublishRoot)
        if (pubLiveRoot !== undefined) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Offline in-place recovery cannot target live host snapshot publish root '${options.publishRoot}'. No files were modified.`,
          )
        }
      }
    } else if (canonicalIngress !== undefined) {
      const ingressLiveRoot = matchingProtectedLiveRoot(canonicalIngress)
      if (ingressLiveRoot !== undefined && !isCanonicalDefaultIngress(canonicalIngress)) {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Installed in-place ingress SQLite '${options.ingressSqlitePath}' under '${ingressLiveRoot}' must resolve to canonical '${LINUX_SERVICE_INGRESS_SQLITE}' or '${LINUX_DEFAULT_INGRESS_SQLITE}'. No files were modified.`,
        )
      }
    }
  }

  const outputLedgerPath = join(dirname(options.outputSqlitePath), 'revocations-carryforward.json')
  const newerLedgerPath = join(dirname(options.newerSqlitePath), 'revocations-carryforward.json')
  const outputConnectorLedgerPath = join(dirname(options.outputSqlitePath), CONNECTOR_CARRY_FORWARD_FILENAME)
  const newerConnectorLedgerPath = join(dirname(options.newerSqlitePath), CONNECTOR_CARRY_FORWARD_FILENAME)
  const outputScheduleLedgerPath = join(dirname(options.outputSqlitePath), SCHEDULE_CARRY_FORWARD_FILENAME)
  const newerScheduleLedgerPath = join(dirname(options.newerSqlitePath), SCHEDULE_CARRY_FORWARD_FILENAME)
  const existingLedgerRecords: Array<{ readonly path: string; readonly ledger: RollbackCarryForwardLedger }> = []
  const outputExistingLedger = await readExistingCarryForwardLedgerStrict(outputLedgerPath, domainName)
  if (outputExistingLedger !== undefined) {
    existingLedgerRecords.push(outputExistingLedger)
  }
  if (newerLedgerPath !== outputLedgerPath) {
    const newerExistingLedger = await readExistingCarryForwardLedgerStrict(newerLedgerPath, domainName)
    if (newerExistingLedger !== undefined) {
      existingLedgerRecords.push(newerExistingLedger)
    }
  }
  const existingConnectorLedgers: Array<{ readonly path: string; readonly ledger: ConnectorCarryForwardLedger }> = []
  const outputExistingConnectorLedger = await readExistingConnectorCarryForwardLedgerStrict(outputConnectorLedgerPath)
  if (outputExistingConnectorLedger !== undefined) {
    existingConnectorLedgers.push(outputExistingConnectorLedger)
  }
  if (newerConnectorLedgerPath !== outputConnectorLedgerPath) {
    const newerExistingConnectorLedger = await readExistingConnectorCarryForwardLedgerStrict(newerConnectorLedgerPath)
    if (newerExistingConnectorLedger !== undefined) {
      existingConnectorLedgers.push(newerExistingConnectorLedger)
    }
  }
  const existingScheduleLedgers: Array<{ readonly path: string; readonly ledger: ScheduleCarryForwardLedger }> = []
  const outputExistingScheduleLedger = await readExistingScheduleCarryForwardLedgerStrict(outputScheduleLedgerPath)
  if (outputExistingScheduleLedger !== undefined) {
    existingScheduleLedgers.push(outputExistingScheduleLedger)
  }
  if (newerScheduleLedgerPath !== outputScheduleLedgerPath) {
    const newerExistingScheduleLedger = await readExistingScheduleCarryForwardLedgerStrict(newerScheduleLedgerPath)
    if (newerExistingScheduleLedger !== undefined) {
      existingScheduleLedgers.push(newerExistingScheduleLedger)
    }
  }

  // Keep `--backup-dir` strictly read-only during out-of-place recovery (and during offline Linux
  // in-place runs reading a backup under live `/var/lib/dsh-im/...`) by staging auxiliary
  // ingress/pointer pre-rollback archives alongside the target output instead of inside backupDir.
  // Reject symlinks (including broken/escaping symlinks) before any inspection or backup write.
  const routeArtifactsToOutputDir = isOutOfPlace
    || (isOfflineLinuxTarget && matchingProtectedLiveRoot(canonicalBackupDir) !== undefined)
  const recoveryArtifactDir = routeArtifactsToOutputDir ? dirname(options.outputSqlitePath) : options.backupDir
  const preRollbackPointerBackupPath = join(recoveryArtifactDir, 'publish-current-pre-rollback.txt')
  const preRollbackPointerStat = await lstat(preRollbackPointerBackupPath).catch((error: unknown) => {
    if (isErrnoCode(error, 'ENOENT')) return null
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Snapshot current pointer backup '${preRollbackPointerBackupPath}' could not be inspected: ${formatErrorMessage(error)}. No files were modified.`,
    )
  })
  if (preRollbackPointerStat !== null && (preRollbackPointerStat.isSymbolicLink() || !preRollbackPointerStat.isFile())) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Snapshot current pointer backup '${preRollbackPointerBackupPath}' must be a regular file, not a symlink or directory. No files were modified.`,
    )
  }
  if (routeArtifactsToOutputDir) {
    const canonicalPointerBackupPath = await canonicalizeTargetPath(preRollbackPointerBackupPath)
    if (
      !isSameOrWithinPath(canonicalPointerBackupPath, canonicalOutputDir)
      || isSameOrWithinPath(canonicalPointerBackupPath, canonicalBackupDir)
      || (isOutOfPlace && isSameOrWithinPath(canonicalPointerBackupPath, canonicalNewerDir))
      || matchingProtectedLiveRoot(canonicalPointerBackupPath) !== undefined
    ) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Snapshot current pointer backup '${preRollbackPointerBackupPath}' resolves outside isolated output directory '${canonicalOutputDir}'. No files were modified.`,
      )
    }
  }
  const ingressBackupDir = join(recoveryArtifactDir, 'ingress-pre-rollback')
  if (options.ingressSqlitePath !== undefined) {
    const ingBkpStat = await lstat(ingressBackupDir).catch((error: unknown) => {
      if (isErrnoCode(error, 'ENOENT')) return null
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Ingress pre-rollback backup path '${ingressBackupDir}' could not be inspected: ${formatErrorMessage(error)}. No files were modified.`,
      )
    })
    if (ingBkpStat !== null && (ingBkpStat.isSymbolicLink() || !ingBkpStat.isDirectory())) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Ingress pre-rollback backup path '${ingressBackupDir}' must be a real directory, not a symlink or file. No files were modified.`,
      )
    }
    if (routeArtifactsToOutputDir) {
      const canonicalIngressBackupDir = await canonicalizeTargetPath(ingressBackupDir)
      if (
        !isSameOrWithinPath(canonicalIngressBackupDir, canonicalOutputDir)
        || isSameOrWithinPath(canonicalIngressBackupDir, canonicalBackupDir)
        || (isOutOfPlace && isSameOrWithinPath(canonicalIngressBackupDir, canonicalNewerDir))
        || matchingProtectedLiveRoot(canonicalIngressBackupDir) !== undefined
      ) {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Ingress pre-rollback backup path '${ingressBackupDir}' resolves outside isolated output directory '${canonicalOutputDir}'. No files were modified.`,
        )
      }
    }
  }
  const existingIngressBackup = options.ingressSqlitePath !== undefined
    ? await verifyExistingStoreBackupIfPresent(ingressBackupDir, INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME)
    : undefined

  // Inspect backup and successor-format store using private read-only scratch copies so pre-flight
  // inspection works on read-only (0400/0500) media, never creates `-wal`/`-shm` sidecars in live
  // or backup directories, and fails closed if any sidecar is a symlink.
  const {
    backupLineage,
    backupIdentity,
    backupRevisions,
    backupRequests,
    backupDeliveries,
    backupActiveState,
    backupGenerations,
    backupMembers,
    backupDevices,
    backupInvitations,
    backupPendingEnrollments,
    backupRoutes,
    backupSharedEmployees,
    backupWithdrawnSharedPublications,
    backupSharedSettings,
    backupReceipts,
    backupTasks,
    backupGroupDmDispatches,
    backupTeamTasks,
    backupHasConnectorDomain,
    backupConnectorMeta,
    backupConnectorResources,
    backupConnectorWrites,
    backupConnectorAudit,
    backupScheduleVersion,
    backupSchedules,
  } = await withReadOnlySqliteInspection(sqliteBackupPath, (backupDb) => {
    const backupVersion = readUnitVersion(backupDb, domainName)
    if (backupVersion !== manifest.schemaVersion) {
      throw new StoreRecoveryError('BACKUP_INTEGRITY_FAILED', 'Backup SQLite unit version disagrees with manifest')
    }
    const lineage = readRecoveryLineageFromDb(backupDb, domainName, `Backup '${options.backupDir}'`)
    const identity = extractStoreOwnershipIdentity(backupDb, domainName, `Backup '${options.backupDir}'`, lineage)
    return {
      backupLineage: lineage,
      backupIdentity: identity,
      backupRevisions: readTableEntriesStrict(backupDb, domainName, 'revisions', 'Backup'),
      backupRequests: readTableEntriesStrict(backupDb, domainName, 'publication_requests', 'Backup'),
      backupDeliveries: readTableEntriesStrict(backupDb, domainName, 'pinned_deliveries', 'Backup'),
      backupActiveState: readTableEntriesStrict(backupDb, domainName, 'active_state', 'Backup'),
      backupGenerations: readTableEntriesStrict(backupDb, domainName, 'generations', 'Backup'),
      backupMembers: readTableEntriesStrict(backupDb, domainName, 'org_members', 'Backup'),
      backupDevices: readTableEntriesStrict(backupDb, domainName, 'org_devices', 'Backup'),
      backupInvitations: readTableEntriesStrict(backupDb, domainName, 'org_invitations', 'Backup'),
      backupPendingEnrollments: readTableEntriesStrict(backupDb, domainName, 'pending_enrollments', 'Backup'),
      backupRoutes: readTableEntriesStrict(backupDb, domainName, 'feishu_routes', 'Backup'),
      backupSharedEmployees: readTableEntriesStrict(backupDb, domainName, 'shared_employees', 'Backup'),
      backupWithdrawnSharedPublications: readTableEntries(backupDb, domainName, 'withdrawn_shared_publications'),
      backupSharedSettings: readTableRawJson(backupDb, domainName, 'shared_settings'),
      backupReceipts: readTableEntries(backupDb, TENANT_RECEIPT_DOMAIN_NAME, 'receipts'),
      backupTasks: readTableEntries(backupDb, TENANT_TASK_DOMAIN_NAME, 'tasks'),
      backupGroupDmDispatches: readTableEntries(backupDb, GROUP_DM_DOMAIN_NAME, 'dispatches'),
      backupTeamTasks: readTableEntries(backupDb, TEAM_EXECUTION_DOMAIN_NAME, 'tasks'),
      backupHasConnectorDomain: readOptionalUnitVersion(backupDb, CLOUD_CONNECTORS_DOMAIN_NAME) !== undefined,
      backupConnectorMeta: readTableEntries(backupDb, CLOUD_CONNECTORS_DOMAIN_NAME, 'meta'),
      backupConnectorResources: readTableEntries(backupDb, CLOUD_CONNECTORS_DOMAIN_NAME, 'resources'),
      backupConnectorWrites: readTableEntries(backupDb, CLOUD_CONNECTORS_DOMAIN_NAME, 'write_intents'),
      backupConnectorAudit: readTableEntries(backupDb, CLOUD_CONNECTORS_DOMAIN_NAME, 'audit_log'),
      backupScheduleVersion: readOptionalUnitVersion(backupDb, CLOUD_SCHEDULES_DOMAIN_NAME),
      backupSchedules: readTableEntries(backupDb, CLOUD_SCHEDULES_DOMAIN_NAME, 'schedules'),
    }
  }, 'BACKUP_MISSING')

  const {
    newerUnitVersion,
    observedNewerStateSha256,
    sqliteLineage,
    newerIdentity,
    newerRevisions,
    newerRequests,
    newerDeliveries,
    newerActiveState,
    newerGenerations,
    newerDisables,
    newerDisableOps,
    newerAuthState,
    newerOrgState,
    newerProjectDisables,
    newerProjectDisableOps,
    newerProjectManagers,
    newerDevices,
    newerMembers,
    newerInvitations,
    newerPendingEnrollments,
    newerParticipants,
    newerAdminTokens,
    newerRoutes,
    newerSharedEmployees,
    newerWithdrawnSharedPublications,
    newerSharedSettings,
    newerWebAudit,
    newerReceipts,
    newerTasks,
    newerGroupDmDispatches,
    newerTeamTasks,
    newerHasConnectorDomain,
    newerConnectorMeta,
    newerConnectorResources,
    newerConnectorDisables,
    newerConnectorDisableOps,
    newerConnectorWrites,
    newerConnectorAudit,
    newerScheduleVersion,
    newerSchedules,
    newerScheduleOccurrences,
    newerScheduleIdentities,
    newerScheduleCeilings,
  } = await withReadOnlySqliteInspection(options.newerSqlitePath, (newerDb) => {
    const unitVer = readUnitVersion(newerDb, domainName)
    const stateSha = computeSqliteLogicalStateDigest(newerDb)
    const lineage = readRecoveryLineageFromDb(newerDb, domainName, `Store '${options.newerSqlitePath}'`)
    const identity = extractStoreOwnershipIdentity(newerDb, domainName, `Store '${options.newerSqlitePath}'`, lineage)
    return {
      newerUnitVersion: unitVer,
      observedNewerStateSha256: stateSha,
      sqliteLineage: lineage,
      newerIdentity: identity,
      newerRevisions: readTableEntriesStrict(newerDb, domainName, 'revisions', 'Newer store'),
      newerRequests: readTableEntriesStrict(newerDb, domainName, 'publication_requests', 'Newer store'),
      newerDeliveries: readTableEntriesStrict(newerDb, domainName, 'pinned_deliveries', 'Newer store'),
      newerActiveState: readTableEntriesStrict(newerDb, domainName, 'active_state', 'Newer store'),
      newerGenerations: readTableEntriesStrict(newerDb, domainName, 'generations', 'Newer store'),
      newerDisables: readTableEntries(newerDb, domainName, 'capability_disables'),
      newerDisableOps: readTableEntries(newerDb, domainName, 'capability_disable_ops'),
      newerAuthState: readTableEntries(newerDb, domainName, 'capability_auth_state'),
      newerOrgState: readTableEntries(newerDb, domainName, 'org_state'),
      newerProjectDisables: readTableEntries(newerDb, domainName, 'project_capability_disables'),
      newerProjectDisableOps: readTableEntries(newerDb, domainName, 'project_capability_disable_ops'),
      newerProjectManagers: readTableEntries(newerDb, domainName, 'project_managers'),
      newerDevices: readTableEntriesStrict(newerDb, domainName, 'org_devices', 'Newer store'),
      newerMembers: readTableEntriesStrict(newerDb, domainName, 'org_members', 'Newer store'),
      newerInvitations: readTableEntriesStrict(newerDb, domainName, 'org_invitations', 'Newer store'),
      newerPendingEnrollments: readTableEntriesStrict(newerDb, domainName, 'pending_enrollments', 'Newer store'),
      newerParticipants: readTableEntriesStrict(newerDb, domainName, 'feishu_participants', 'Newer store'),
      newerAdminTokens: readTableEntriesStrict(newerDb, domainName, 'admin_tokens', 'Newer store'),
      newerRoutes: readTableEntriesStrict(newerDb, domainName, 'feishu_routes', 'Newer store'),
      newerSharedEmployees: readTableEntriesStrict(newerDb, domainName, 'shared_employees', 'Newer store'),
      newerWithdrawnSharedPublications: readTableEntries(newerDb, domainName, 'withdrawn_shared_publications'),
      newerSharedSettings: readTableRawJson(newerDb, domainName, 'shared_settings'),
      newerWebAudit: readTableEntries(newerDb, domainName, 'web_dispatch_audit'),
      newerReceipts: readTableEntries(newerDb, TENANT_RECEIPT_DOMAIN_NAME, 'receipts'),
      newerTasks: readTableEntries(newerDb, TENANT_TASK_DOMAIN_NAME, 'tasks'),
      newerGroupDmDispatches: readTableEntries(newerDb, GROUP_DM_DOMAIN_NAME, 'dispatches'),
      newerTeamTasks: readTableEntries(newerDb, TEAM_EXECUTION_DOMAIN_NAME, 'tasks'),
      newerHasConnectorDomain: readOptionalUnitVersion(newerDb, CLOUD_CONNECTORS_DOMAIN_NAME) !== undefined,
      newerConnectorMeta: readTableEntries(newerDb, CLOUD_CONNECTORS_DOMAIN_NAME, 'meta'),
      newerConnectorResources: readTableEntries(newerDb, CLOUD_CONNECTORS_DOMAIN_NAME, 'resources'),
      newerConnectorDisables: readTableEntries(newerDb, CLOUD_CONNECTORS_DOMAIN_NAME, 'capability_disables'),
      newerConnectorDisableOps: readTableEntries(newerDb, CLOUD_CONNECTORS_DOMAIN_NAME, 'disable_ops'),
      newerConnectorWrites: readTableEntries(newerDb, CLOUD_CONNECTORS_DOMAIN_NAME, 'write_intents'),
      newerConnectorAudit: readTableEntries(newerDb, CLOUD_CONNECTORS_DOMAIN_NAME, 'audit_log'),
      newerScheduleVersion: readOptionalUnitVersion(newerDb, CLOUD_SCHEDULES_DOMAIN_NAME),
      newerSchedules: readTableEntries(newerDb, CLOUD_SCHEDULES_DOMAIN_NAME, 'schedules'),
      newerScheduleOccurrences: readTableEntries(newerDb, CLOUD_SCHEDULES_DOMAIN_NAME, 'occurrences'),
      newerScheduleIdentities: readTableEntries(newerDb, CLOUD_SCHEDULES_DOMAIN_NAME, 'identities'),
      newerScheduleCeilings: readTableEntries(newerDb, CLOUD_SCHEDULES_DOMAIN_NAME, 'tenant_ceilings'),
    }
  })

  // Validate recovery-cycle lineage consistency between SQLite, backup, and existing carry-forward ledger(s)
  // BEFORE distinguishing first-run rollback (including same-schema v5 -> v5) from an active rollback retry.
  if (existingLedgerRecords.length === 2) {
    const first = existingLedgerRecords[0]
    const second = existingLedgerRecords[1]
    if (first !== undefined && second !== undefined) {
      const firstLifecycle = first.ledger.lifecycleState ?? 'active_rollback'
      const secondLifecycle = second.ledger.lifecycleState ?? 'active_rollback'
      if (
        firstLifecycle !== secondLifecycle
        || first.ledger.verifiedBackupSha256 !== second.ledger.verifiedBackupSha256
        || first.ledger.restoredSchemaVersion !== second.ledger.restoredSchemaVersion
        || (
          first.ledger.upgradeLineage !== undefined
          && second.ledger.upgradeLineage !== undefined
          && !upgradeLineageEquals(first.ledger.upgradeLineage, second.ledger.upgradeLineage)
        )
      ) {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Carry-forward ledgers '${first.path}' and '${second.path}' disagree on recovery-cycle identity. No files were modified.`,
        )
      }
    }
  }
  for (const { path: ledgerPath, ledger } of existingLedgerRecords) {
    if (
      sqliteLineage !== undefined
      && ledger.upgradeLineage !== undefined
      && !upgradeLineageEquals(sqliteLineage, ledger.upgradeLineage)
    ) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Existing carry-forward ledger '${ledgerPath}' recovery lineage contradicts SQLite store '${options.newerSqlitePath}'. No files were modified.`,
      )
    }
    const effectiveLifecycle = ledger.lifecycleState ?? 'active_rollback'
    if (sqliteLineage !== undefined) {
      if (sqliteLineage.phase === 'upgraded' && effectiveLifecycle === 'active_rollback') {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Existing carry-forward ledger '${ledgerPath}' reports 'active_rollback', contradicting upgraded SQLite store '${options.newerSqlitePath}'. No files were modified.`,
        )
      }
      if (sqliteLineage.phase === 'rolled_back' && effectiveLifecycle === 'consumed_by_upgrade') {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Existing carry-forward ledger '${ledgerPath}' reports 'consumed_by_upgrade', contradicting rolled-back SQLite store '${options.newerSqlitePath}'. No files were modified.`,
        )
      }
    }
  }

  const activeLineage = sqliteLineage ?? existingLedgerRecords.find(e => e.ledger.upgradeLineage !== undefined)?.ledger.upgradeLineage
  if (activeLineage !== undefined && backupLineage !== undefined && backupLineage.currentEpoch > activeLineage.currentEpoch) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Backup '${options.backupDir}' carries upgrade epoch ${backupLineage.currentEpoch}, newer than store '${options.newerSqlitePath}' epoch ${activeLineage.currentEpoch}. No files were modified.`,
    )
  }

  // Enforce strict tenant, organization, and store-instance ownership BEFORE any mutation,
  // including on fresh v5 stores that have never undergone an upgrade and on manual backups.
  if (manifest.tenantId !== undefined) {
    if (backupIdentity.tenantId !== null && manifest.tenantId !== backupIdentity.tenantId) {
      throw new StoreRecoveryError(
        'BACKUP_INTEGRITY_FAILED',
        `Backup manifest tenant '${manifest.tenantId}' disagrees with backup SQLite tenant '${backupIdentity.tenantId}'. No files were modified.`,
      )
    }
    if (newerIdentity.tenantId !== null && manifest.tenantId !== newerIdentity.tenantId) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Backup '${options.backupDir}' belongs to tenant '${manifest.tenantId}', contradicting target store tenant '${newerIdentity.tenantId}'. No files were modified.`,
      )
    }
    if (options.expectedTenantId !== undefined && manifest.tenantId !== options.expectedTenantId) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Backup '${options.backupDir}' belongs to tenant '${manifest.tenantId}', contradicting expected tenant '${options.expectedTenantId}'. No files were modified.`,
      )
    }
  }
  if (manifest.storeInstanceId !== undefined) {
    if (backupIdentity.storeInstanceId !== null && manifest.storeInstanceId !== backupIdentity.storeInstanceId) {
      throw new StoreRecoveryError(
        'BACKUP_INTEGRITY_FAILED',
        `Backup manifest storeInstanceId '${manifest.storeInstanceId}' disagrees with backup SQLite storeInstanceId '${backupIdentity.storeInstanceId}'. No files were modified.`,
      )
    }
    if (newerIdentity.storeInstanceId !== null && manifest.storeInstanceId !== newerIdentity.storeInstanceId) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Backup '${options.backupDir}' storeInstanceId '${manifest.storeInstanceId}' does not match target store storeInstanceId '${newerIdentity.storeInstanceId}'. No files were modified.`,
      )
    }
  }
  const effectiveBackupTenantId = backupIdentity.tenantId ?? manifest.tenantId ?? null
  const effectiveNewerTenantId = newerIdentity.tenantId ?? activeLineage?.tenantId ?? null
  if (options.expectedTenantId !== undefined) {
    if (effectiveBackupTenantId === null || effectiveBackupTenantId !== options.expectedTenantId) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Backup '${options.backupDir}' tenant identity '${effectiveBackupTenantId ?? 'unknown'}' does not match expected tenant '${options.expectedTenantId}'. No files were modified.`,
      )
    }
    if (effectiveNewerTenantId === null || effectiveNewerTenantId !== options.expectedTenantId) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Target store '${options.newerSqlitePath}' tenant identity '${effectiveNewerTenantId ?? 'unknown'}' does not match expected tenant '${options.expectedTenantId}'. No files were modified.`,
      )
    }
  }
  if (effectiveBackupTenantId !== null && effectiveNewerTenantId !== null && effectiveBackupTenantId !== effectiveNewerTenantId) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Backup '${options.backupDir}' belongs to tenant '${effectiveBackupTenantId}', contradicting target store '${options.newerSqlitePath}' tenant '${effectiveNewerTenantId}'. No files were modified.`,
    )
  }
  if ((effectiveBackupTenantId === null) !== (effectiveNewerTenantId === null)) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Cannot verify tenant ownership across backup '${options.backupDir}' ('${effectiveBackupTenantId ?? 'unknown'}') and target store '${options.newerSqlitePath}' ('${effectiveNewerTenantId ?? 'unknown'}'). No files were modified.`,
    )
  }
  if (
    effectiveBackupTenantId === null
    && effectiveNewerTenantId === null
    && (options.ingressSqlitePath !== undefined || activeLineage === undefined)
  ) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Cannot verify tenant ownership for backup '${options.backupDir}' and target store '${options.newerSqlitePath}' (unknown tenant identity). No files were modified.`,
    )
  }
  if (
    backupIdentity.organizationId !== null
    && newerIdentity.organizationId !== null
    && backupIdentity.organizationId !== newerIdentity.organizationId
  ) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Backup '${options.backupDir}' organization '${backupIdentity.organizationId}' does not match target store organization '${newerIdentity.organizationId}'. No files were modified.`,
    )
  }
  const effectiveBackupStoreInstanceId = backupIdentity.storeInstanceId ?? manifest.storeInstanceId ?? null
  const effectiveNewerStoreInstanceId = newerIdentity.storeInstanceId ?? activeLineage?.storeInstanceId ?? null
  if (
    effectiveBackupStoreInstanceId !== null
    && effectiveNewerStoreInstanceId !== null
    && effectiveBackupStoreInstanceId !== effectiveNewerStoreInstanceId
  ) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Backup '${options.backupDir}' belongs to store instance '${effectiveBackupStoreInstanceId}', contradicting target store instance '${effectiveNewerStoreInstanceId}'. No files were modified.`,
    )
  }
  const tenantId: string | null = options.expectedTenantId ?? effectiveNewerTenantId ?? effectiveBackupTenantId ?? null

  const hasRollbackMarkersInNewerDb = [...newerRevisions.values()].some(isRollbackTombstoneRevision)
    || newerRevisions.get('rev-0')?.lastError === ACTIVE_REVOKED_DEMOTION_LAST_ERROR
  const hasActiveRollbackLedger = existingLedgerRecords.some(
    entry => (entry.ledger.lifecycleState ?? 'active_rollback') === 'active_rollback',
  )

  const isAlreadyRecoveredInput = activeLineage !== undefined
    ? (activeLineage.phase === 'rolled_back' && newerUnitVersion <= options.targetSchemaVersion)
    : (newerUnitVersion <= options.targetSchemaVersion && (hasActiveRollbackLedger || hasRollbackMarkersInNewerDb))

  // Enforce monotonic backup lineage attribution before mutating any file:
  // reject retired previous-cycle backups and backups not attributed to the current upgrade cycle.
  if (activeLineage !== undefined) {
    if (activeLineage.retiredBackupSha256s.includes(manifest.sha256)) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Backup '${options.backupDir}' (SHA-256 '${manifest.sha256}') belongs to a retired prior upgrade cycle (current upgrade epoch ${activeLineage.currentEpoch}); use the verified backup from the current upgrade cycle. No files were modified.`,
      )
    }
    const expectedActiveBackup = activeLineage.activeBackupsBySchemaVersion[String(manifest.schemaVersion)]
    if (expectedActiveBackup === undefined) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Store '${options.newerSqlitePath}' (upgrade epoch ${activeLineage.currentEpoch}) has no verified active backup for schema v${manifest.schemaVersion}; refusing unattributed backup '${manifest.sha256}'. No files were modified.`,
      )
    }
    if (expectedActiveBackup.backupSha256 !== manifest.sha256) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Provided backup '${options.backupDir}' (SHA-256 '${manifest.sha256}') does not match the current upgrade epoch ${activeLineage.currentEpoch} verified schema v${manifest.schemaVersion} backup '${expectedActiveBackup.backupSha256}'. No files were modified.`,
      )
    }
    if (
      isAlreadyRecoveredInput
      && activeLineage.activeRollbackBackupSha256 !== undefined
      && activeLineage.activeRollbackBackupSha256 !== manifest.sha256
    ) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Recovered store '${options.newerSqlitePath}' targets active rollback backup '${activeLineage.activeRollbackBackupSha256}', contradicting provided backup '${manifest.sha256}'. No files were modified.`,
      )
    }
  }

  if (isAlreadyRecoveredInput) {
    for (const { path: ledgerPath, ledger } of existingLedgerRecords) {
      if (ledger.verifiedBackupSha256 !== manifest.sha256) {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Existing carry-forward ledger '${ledgerPath}' targets backup SHA-256 '${ledger.verifiedBackupSha256}', which contradicts provided backup '${manifest.sha256}' for already-recovered schema v${newerUnitVersion} store. No files were modified.`,
        )
      }
      if (ledger.restoredSchemaVersion !== manifest.schemaVersion || ledger.restoredSchemaVersion > options.targetSchemaVersion) {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Existing carry-forward ledger '${ledgerPath}' targets schema v${ledger.restoredSchemaVersion}, which contradicts backup schema v${manifest.schemaVersion} / --target-schema-version ${options.targetSchemaVersion}. No files were modified.`,
        )
      }
    }
    if (existingLedgerRecords.length === 0 && (hasRollbackMarkersInNewerDb || activeLineage?.phase === 'rolled_back')) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Input SQLite store '${options.newerSqlitePath}' is already rolled back at schema v${newerUnitVersion}, but revocations-carryforward.json is missing; refusing to risk losing preserved capability disables or authorization sequence. No files were modified.`,
      )
    }
  }

  let highestAuthorizationSeq = 0
  for (const state of newerAuthState.values()) {
    if (typeof state.authorizationSeq === 'number' && state.authorizationSeq > highestAuthorizationSeq) {
      highestAuthorizationSeq = state.authorizationSeq
    }
  }
  const capabilityDisablesByKey = new Map<string, CapabilityDisableState>()
  const mergeCapabilityDisable = (disable: CapabilityDisableState): void => {
    const key = `${disable.employeeId}:${disable.capability}:${disable.audience}`
    const existing = capabilityDisablesByKey.get(key)
    if (existing === undefined || disable.disabledAtSeq > existing.disabledAtSeq) {
      capabilityDisablesByKey.set(key, disable)
    }
    if (disable.disabledAtSeq > highestAuthorizationSeq) {
      highestAuthorizationSeq = disable.disabledAtSeq
    }
  }
  for (const raw of newerDisables.values()) {
    const parsed = capabilityDisableStateSchema.safeParse({
      employeeId: raw.employeeId,
      capability: raw.capability,
      audience: raw.audience,
      disabledAtSeq: raw.disabledAtSeq,
      operationId: raw.operationId,
      disabledByMemberId: raw.disabledByMemberId,
      disabledAt: raw.disabledAt,
      reason: raw.reason ?? null,
    })
    if (parsed.success) {
      mergeCapabilityDisable(parsed.data)
    }
  }

  const capabilityDisableOpsById = new Map<string, CapabilityDisableOpRecord>()
  const mergeCapabilityDisableOp = (op: CapabilityDisableOpRecord): void => {
    const existing = capabilityDisableOpsById.get(op.operationId)
    if (existing === undefined || op.disabledAtSeq > existing.disabledAtSeq) {
      capabilityDisableOpsById.set(op.operationId, op)
    }
  }
  for (const rawOp of newerDisableOps.values()) {
    const parsedOp = capabilityDisableOpRecordSchema.safeParse(rawOp)
    if (parsedOp.success) {
      mergeCapabilityDisableOp(parsedOp.data)
    }
  }

  const revokedRevisionSet = new Set<string>()
  const revokedRevisionTimestamps = new Map<string, string>()
  const newerDbRevokedSet = new Set<string>()
  const newerRevisionIdSet = new Set<string>()
  for (const [key, rev] of newerRevisions) {
    if (isRev0SettlementGuardRevisionId(key)) continue
    if (rev.revokedAt !== undefined && rev.revokedAt !== null) {
      revokedRevisionSet.add(key)
      newerDbRevokedSet.add(key)
      revokedRevisionTimestamps.set(key, typeof rev.revokedAt === 'string' ? rev.revokedAt : new Date().toISOString())
    } else {
      const tombstoneRevokedAt = extractRevokedAtFromTombstone(rev)
      if (tombstoneRevokedAt !== null) {
        revokedRevisionSet.add(key)
        newerDbRevokedSet.add(key)
        revokedRevisionTimestamps.set(key, tombstoneRevokedAt)
      }
    }
    if (!backupRevisions.has(key) && !isReservedDiskSnapshotTombstone(rev)) {
      newerRevisionIdSet.add(key)
    }
  }

  const carriedScopedWithdrawals = new Map<string, MutableScopedWithdrawal>()
  const carriedLegacyUnscopedWithdrawals = new Set<string>()
  const sameBackupActiveRollbackLedgers = existingLedgerRecords.filter(
    entry => (entry.ledger.lifecycleState ?? 'active_rollback') === 'active_rollback'
      && entry.ledger.verifiedBackupSha256 === manifest.sha256,
  )
  for (const { ledger } of existingLedgerRecords) {
    if (ledger.preservedRevocations.highestAuthorizationSeq > highestAuthorizationSeq) {
      highestAuthorizationSeq = ledger.preservedRevocations.highestAuthorizationSeq
    }
    for (const disable of ledger.preservedRevocations.capabilityDisables) {
      mergeCapabilityDisable(disable)
    }
    for (const op of ledger.preservedCapabilityDisableOps ?? []) {
      mergeCapabilityDisableOp(op)
    }
    for (const revId of ledger.preservedRevocations.revokedRevisionIds) {
      revokedRevisionSet.add(revId)
      if (!revokedRevisionTimestamps.has(revId)) {
        revokedRevisionTimestamps.set(revId, ledger.recordedAt)
      }
    }
    const { scopedMap, legacyUnscopedIds } = buildScopedWithdrawalRecordsFromLedger(ledger.preservedRevocations)
    for (const [empId, rec] of scopedMap) {
      mergeScopedWithdrawalRecord(
        carriedScopedWithdrawals,
        empId,
        rec.maxWithdrawnSourceRevision,
        rec.withdrawnRevisionIds,
        rec.withdrawnManifestDigests,
      )
    }
    for (const empId of legacyUnscopedIds) {
      carriedLegacyUnscopedWithdrawals.add(empId)
    }
  }
  const capabilityDisables = [...capabilityDisablesByKey.values()]
  for (const disable of capabilityDisables) {
    if (!capabilityDisableOpsById.has(disable.operationId) && disable.disabledAtSeq > 0 && tenantId !== null) {
      capabilityDisableOpsById.set(disable.operationId, {
        operationId: disable.operationId,
        tenantId,
        employeeId: disable.employeeId,
        capability: disable.capability,
        audience: disable.audience,
        disabledAtSeq: disable.disabledAtSeq,
        recordedAt: disable.disabledAt,
      })
    }
  }
  const preservedCapabilityDisableOps = [...capabilityDisableOpsById.values()]
    .sort((a, b) => a.operationId.localeCompare(b.operationId))
  const revokedRevisionIds = [...revokedRevisionSet]

  // Extract, validate, and merge P1 v6 durable project capability disablements, membershipAuthSeq,
  // member removal project fences, and revoked project managers so v6 -> v5 -> v6 never revives revoked access.
  let highestMembershipAuthSeq = 0
  const newerAuthRow = newerAuthState.get('current')
  if (
    typeof newerAuthRow?.membershipAuthSeq === 'number'
    && Number.isInteger(newerAuthRow.membershipAuthSeq)
    && newerAuthRow.membershipAuthSeq > highestMembershipAuthSeq
  ) {
    highestMembershipAuthSeq = newerAuthRow.membershipAuthSeq
  }
  const projectDisablesByKey = new Map<string, ProjectCapabilityDisableState>()
  const projectDisableOpsById = new Map<string, ProjectCapabilityDisableOpRecord>()
  const mergedRevokedMemberSequences: Record<string, number> = {}
  const mergedRevokedMemberProjectFences: Record<string, Set<string>> = {}
  const mergedRevokedProjectManagerKeys = new Set<string>()

  const mergeProjectDisable = (d: ProjectCapabilityDisableState): void => {
    const key = `${d.projectCode}:${d.employeeId}:${d.capability}:${d.audience}`
    const prev = projectDisablesByKey.get(key)
    if (prev === undefined || d.disabledAtSeq > prev.disabledAtSeq) {
      projectDisablesByKey.set(key, d)
    }
    if (d.disabledAtSeq > highestAuthorizationSeq) highestAuthorizationSeq = d.disabledAtSeq
  }
  const mergeProjectDisableOp = (op: ProjectCapabilityDisableOpRecord): void => {
    const prev = projectDisableOpsById.get(op.operationId)
    if (prev === undefined || op.disabledAtSeq > prev.disabledAtSeq) {
      projectDisableOpsById.set(op.operationId, op)
    }
    if (op.disabledAtSeq > highestAuthorizationSeq) highestAuthorizationSeq = op.disabledAtSeq
  }
  for (const row of newerProjectDisables.values()) {
    const parsed = projectCapabilityDisableStateSchema.safeParse({
      employeeId: row.employeeId,
      projectCode: row.projectCode,
      capability: row.capability,
      audience: row.audience,
      disabledAtSeq: row.disabledAtSeq,
      operationId: row.operationId,
      disabledByMemberId: row.disabledByMemberId,
      disabledAt: row.disabledAt,
      reason: row.reason ?? null,
    })
    if (parsed.success) mergeProjectDisable(parsed.data)
  }
  for (const row of newerProjectDisableOps.values()) {
    const parsed = projectCapabilityDisableOpRecordSchema.safeParse(row)
    if (parsed.success) mergeProjectDisableOp(parsed.data)
  }
  for (const [mgrKey, row] of newerProjectManagers) {
    if (row.status === 'revoked') mergedRevokedProjectManagerKeys.add(mgrKey)
  }
  const newerOrgRow = newerOrgState.get('current')
  if (
    newerOrgRow !== undefined
    && typeof newerOrgRow.revokedMemberSequences === 'object'
    && newerOrgRow.revokedMemberSequences !== null
    && !Array.isArray(newerOrgRow.revokedMemberSequences)
  ) {
    for (const [mId, seq] of Object.entries(newerOrgRow.revokedMemberSequences as Record<string, unknown>)) {
      if (typeof seq === 'number' && Number.isInteger(seq) && seq >= 0) {
        if (seq > (mergedRevokedMemberSequences[mId] ?? 0)) mergedRevokedMemberSequences[mId] = seq
        if (seq > highestMembershipAuthSeq) highestMembershipAuthSeq = seq
      }
    }
  }
  if (
    newerOrgRow !== undefined
    && typeof newerOrgRow.revokedMemberProjectFences === 'object'
    && newerOrgRow.revokedMemberProjectFences !== null
    && !Array.isArray(newerOrgRow.revokedMemberProjectFences)
  ) {
    for (const [mId, projects] of Object.entries(newerOrgRow.revokedMemberProjectFences as Record<string, unknown>)) {
      if (!Array.isArray(projects)) continue
      const set = mergedRevokedMemberProjectFences[mId] ?? new Set<string>()
      for (const proj of projects) {
        if (typeof proj === 'string' && proj.length > 0) set.add(proj)
      }
      if (set.size > 0) mergedRevokedMemberProjectFences[mId] = set
    }
  }
  for (const { ledger } of existingLedgerRecords) {
    const ledgerMemSeq = ledger.preservedRevocations.highestMembershipAuthSeq ?? 0
    if (ledgerMemSeq > highestMembershipAuthSeq) highestMembershipAuthSeq = ledgerMemSeq
    for (const d of ledger.preservedRevocations.projectCapabilityDisables ?? []) mergeProjectDisable(d)
    for (const op of ledger.preservedProjectCapabilityDisableOps ?? []) mergeProjectDisableOp(op)
    for (const key of ledger.preservedRevocations.revokedProjectManagerKeys ?? []) {
      mergedRevokedProjectManagerKeys.add(key)
    }
    for (const [mId, seq] of Object.entries(ledger.preservedRevocations.revokedMemberSequences ?? {})) {
      if (seq > (mergedRevokedMemberSequences[mId] ?? 0)) mergedRevokedMemberSequences[mId] = seq
    }
    for (const [mId, projects] of Object.entries(ledger.preservedRevocations.revokedMemberProjectFences ?? {})) {
      const set = mergedRevokedMemberProjectFences[mId] ?? new Set<string>()
      for (const proj of projects) set.add(proj)
      if (set.size > 0) mergedRevokedMemberProjectFences[mId] = set
    }
  }
  const projectCapabilityDisables = [...projectDisablesByKey.values()]
    .sort((a, b) => a.disabledAtSeq - b.disabledAtSeq)
  const preservedProjectCapabilityDisableOps = [...projectDisableOpsById.values()]
    .sort((a, b) => a.operationId.localeCompare(b.operationId))
  const revokedMemberProjectFencesRecord: Record<string, string[]> = {}
  for (const [mId, set] of Object.entries(mergedRevokedMemberProjectFences)) {
    revokedMemberProjectFencesRecord[mId] = [...set].sort()
  }
  const revokedProjectManagerKeys = [...mergedRevokedProjectManagerKeys].sort()

  // Extract, validate, and merge Phase D `im_cloud_connectors` durable revocations, live capability
  // disablements, monotonic connectorAuthSeq/auditSeq floors, and indeterminate/in-flight writes
  // BEFORE any SQLite mutation. Downgrading to a pre-Phase-D backup while `submitted`/`uncertain`
  // writes await operator reconciliation fails closed unless explicitly acknowledged.
  if (isAlreadyRecoveredInput) {
    for (const { path: cPath, ledger: cLedger } of existingConnectorLedgers) {
      if (cLedger.lifecycleState === 'active_rollback' && cLedger.verifiedBackupSha256 !== manifest.sha256) {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Existing connector carry-forward ledger '${cPath}' targets backup SHA-256 '${cLedger.verifiedBackupSha256}', contradicting provided backup '${manifest.sha256}'. No files were modified.`,
        )
      }
    }
  }
  const activeConnectorLedgers = existingConnectorLedgers.filter(
    entry => entry.ledger.lifecycleState === 'active_rollback',
  )
  const sameBackupActiveConnectorLedgers = activeConnectorLedgers.filter(
    entry => entry.ledger.verifiedBackupSha256 === manifest.sha256,
  )
  let highestConnectorAuthSeq = 0
  let highestConnectorAuditSeq = 0
  const bumpConnMeta = (metaMap: ReadonlyMap<string, Record<string, unknown>>): void => {
    const row = metaMap.get('singleton')
    if (
      typeof row?.connectorAuthSeq === 'number'
      && Number.isInteger(row.connectorAuthSeq)
      && row.connectorAuthSeq > highestConnectorAuthSeq
    ) {
      highestConnectorAuthSeq = row.connectorAuthSeq
    }
    if (
      typeof row?.auditSeq === 'number'
      && Number.isInteger(row.auditSeq)
      && row.auditSeq > highestConnectorAuditSeq
    ) {
      highestConnectorAuditSeq = row.auditSeq
    }
  }
  bumpConnMeta(backupConnectorMeta)
  bumpConnMeta(newerConnectorMeta)
  const connectorRevokedResourcesById = new Map<string, CloudConnectorResourceRecord>()
  const connectorDisablesByKey = new Map<string, ConnectorCapabilityDisableState>()
  const connectorDisableOpsById = new Map<string, ConnectorDisableOpCarryRecord>()
  const connectorUncertainWritesById = new Map<string, CloudConnectorWriteRecord>()
  const connectorNewerResourceIds = new Set<string>()
  const connectorNewerWriteIds = new Set<string>()
  const connectorSettledWriteIds = new Set<string>()
  let connectorNewerAuditCount = newerConnectorAudit.size

  const mergeConnectorDisable = (d: ConnectorCapabilityDisableState): void => {
    const key = connectorCapabilityDisableKey(d.employeeId, d.resourceId, d.operation, d.audience)
    const prev = connectorDisablesByKey.get(key)
    if (prev === undefined || d.disabledAtSeq > prev.disabledAtSeq) {
      connectorDisablesByKey.set(key, d)
    }
    if (d.disabledAtSeq > highestConnectorAuthSeq) highestConnectorAuthSeq = d.disabledAtSeq
  }
  const mergeConnectorDisableOp = (op: ConnectorDisableOpCarryRecord): void => {
    const prev = connectorDisableOpsById.get(op.operationId)
    if (prev === undefined || op.disabledAtSeq > prev.disabledAtSeq) {
      connectorDisableOpsById.set(op.operationId, op)
    }
    if (op.disabledAtSeq > highestConnectorAuthSeq) highestConnectorAuthSeq = op.disabledAtSeq
  }
  for (const [resId, rawRes] of newerConnectorResources) {
    if (!backupConnectorResources.has(resId)) connectorNewerResourceIds.add(resId)
    const parsedRes = cloudConnectorResourceSchema.safeParse(rawRes)
    if (parsedRes.success && parsedRes.data.status === 'revoked') {
      connectorRevokedResourcesById.set(parsedRes.data.resourceId, parsedRes.data)
    }
  }
  for (const rawDisable of newerConnectorDisables.values()) {
    const parsedDisable = connectorCapabilityDisableStateSchema.safeParse(rawDisable)
    if (parsedDisable.success) mergeConnectorDisable(parsedDisable.data)
  }
  for (const rawOp of newerConnectorDisableOps.values()) {
    const parsedOp = connectorDisableOpCarrySchema.safeParse(rawOp)
    if (parsedOp.success) mergeConnectorDisableOp(parsedOp.data)
  }
  for (const [writeId, rawWrite] of newerConnectorWrites) {
    if (!backupConnectorWrites.has(writeId)) connectorNewerWriteIds.add(writeId)
    const parsedWrite = cloudConnectorWriteRecordSchema.safeParse(rawWrite)
    if (!parsedWrite.success) continue
    if (parsedWrite.data.state === 'settled') {
      connectorSettledWriteIds.add(writeId)
    } else if (parsedWrite.data.state === 'uncertain' || parsedWrite.data.state === 'submitted') {
      const normalized: CloudConnectorWriteRecord = parsedWrite.data.state === 'uncertain'
        ? parsedWrite.data
        : {
          ...parsedWrite.data,
          state: 'uncertain',
          lastErrorCode: parsedWrite.data.lastErrorCode ?? 'INTERRUPTED_BY_BINARY_ROLLBACK',
          lastErrorMessage: parsedWrite.data.lastErrorMessage
            ?? 'In-flight connector write was interrupted by binary rollback; verify Feishu Base state and reconcile before any retry',
        }
      connectorUncertainWritesById.set(writeId, normalized)
    }
  }
  for (const rawAudit of [...backupConnectorAudit.values(), ...newerConnectorAudit.values()]) {
    const seq = rawAudit.seq
    if (typeof seq === 'number' && Number.isInteger(seq) && seq > highestConnectorAuditSeq) {
      highestConnectorAuditSeq = seq
    }
  }
  for (const { ledger: cLedger } of activeConnectorLedgers) {
    if (cLedger.highestConnectorAuthSeq > highestConnectorAuthSeq) {
      highestConnectorAuthSeq = cLedger.highestConnectorAuthSeq
    }
    if (cLedger.highestAuditSeq > highestConnectorAuditSeq) {
      highestConnectorAuditSeq = cLedger.highestAuditSeq
    }
    for (const res of cLedger.revokedResources) {
      if (!connectorRevokedResourcesById.has(res.resourceId)) {
        connectorRevokedResourcesById.set(res.resourceId, res)
      }
    }
    for (const d of cLedger.capabilityDisables) mergeConnectorDisable(d)
    for (const op of cLedger.disableOps) mergeConnectorDisableOp(op)
    for (const w of cLedger.uncertainWrites) {
      if (!connectorUncertainWritesById.has(w.writeId)) {
        connectorUncertainWritesById.set(w.writeId, w)
      }
    }
    for (const id of cLedger.reconciliation.newerResourceIds) connectorNewerResourceIds.add(id)
    for (const id of cLedger.reconciliation.newerWriteIds) connectorNewerWriteIds.add(id)
    for (const id of cLedger.reconciliation.settledWriteIds) connectorSettledWriteIds.add(id)
    if (cLedger.reconciliation.newerAuditCount > connectorNewerAuditCount) {
      connectorNewerAuditCount = cLedger.reconciliation.newerAuditCount
    }
  }
  for (const d of connectorDisablesByKey.values()) {
    if (!connectorDisableOpsById.has(d.operationId) && d.disabledAtSeq > 0) {
      connectorDisableOpsById.set(d.operationId, {
        operationId: d.operationId,
        employeeId: d.employeeId,
        resourceId: d.resourceId,
        operation: d.operation,
        audience: d.audience,
        disabledAtSeq: d.disabledAtSeq,
        recordedAt: d.disabledAt,
      })
    }
  }
  const priorConnectorAck = isAlreadyRecoveredInput
    && sameBackupActiveConnectorLedgers.some(entry => entry.ledger.acknowledgedUncertainWrites)
  const acknowledgedUncertainWrites = options.acknowledgeConnectorReconciliation === true || priorConnectorAck
  if (!backupHasConnectorDomain && connectorUncertainWritesById.size > 0 && !acknowledgedUncertainWrites) {
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Cannot roll back to a pre-Phase-D backup while ${connectorUncertainWritesById.size} non-idempotent connector write(s) require operator reconciliation (${[...connectorUncertainWritesById.keys()].sort().join(', ')}); reconcile them first or pass --acknowledge-connector-reconciliation to carry them durably in ${CONNECTOR_CARRY_FORWARD_FILENAME} for mandatory reconciliation on re-upgrade. No files were modified.`,
    )
  }
  const hasConnectorRecoveryState = (
    newerHasConnectorDomain
    || backupHasConnectorDomain
    || activeConnectorLedgers.length > 0
  ) && (
    highestConnectorAuthSeq > 0
    || highestConnectorAuditSeq > 0
    || connectorRevokedResourcesById.size > 0
    || connectorDisablesByKey.size > 0
    || connectorDisableOpsById.size > 0
    || connectorUncertainWritesById.size > 0
    || connectorNewerResourceIds.size > 0
    || connectorNewerWriteIds.size > 0
    || connectorNewerAuditCount > 0
  )

  // Extract, validate, and merge P2 `im_cloud_schedules` v2 state (disabled/revoked project agent
  // identities, tenant ceilings, stopped/suspended schedules, uncertain/sending occurrences, and
  // newer P2 project schedules requiring explicit reconciliation on re-upgrade).
  const activeScheduleLedgers = existingScheduleLedgers.filter(
    entry => entry.ledger.lifecycleState === 'active_rollback',
  )
  const effectiveTargetScheduleSchemaVersion = options.targetScheduleSchemaVersion !== undefined
    ? options.targetScheduleSchemaVersion
    : (options.targetSchemaVersion < CLOUD_DEPLOYMENT_SCHEMA_V6
      ? CLOUD_SCHEDULES_SCHEMA_V1
      : (backupScheduleVersion !== undefined && backupScheduleVersion < CLOUD_SCHEDULES_SCHEMA_V2
        ? backupScheduleVersion
        : (backupScheduleVersion === undefined && (newerScheduleVersion ?? 0) >= CLOUD_SCHEDULES_SCHEMA_V2
          ? CLOUD_SCHEDULES_SCHEMA_V1
          : (newerScheduleVersion ?? CLOUD_SCHEDULES_SCHEMA_V1))))
  if (backupScheduleVersion !== undefined && backupScheduleVersion > effectiveTargetScheduleSchemaVersion) {
    throw new StoreRecoveryError(
      'BACKUP_VERSION_INCOMPATIBLE',
      `Backup schedule schema version ${backupScheduleVersion} exceeds target schedule version ${effectiveTargetScheduleSchemaVersion}`,
    )
  }
  const scheduleIdentitiesById = new Map<string, ProjectAgentIdentityRecord>()
  const scheduleDisabledIdentityIds = new Set<string>()
  const scheduleRevokedIdentityIds = new Set<string>()
  let scheduleCeilingsCarry: TenantScheduleCeilingsRecord | null = null
  const scheduleStopsById = new Map<string, z.infer<typeof scheduleStopCarryRecordSchema>>()
  const scheduleUncertainByKey = new Map<string, CloudScheduleOccurrenceRecord>()
  const newerProjectSchedulesById = new Map<string, CloudScheduleRecord>()

  for (const rawId of newerScheduleIdentities.values()) {
    const parsed = projectAgentIdentityRecordSchema.safeParse(rawId)
    if (!parsed.success) continue
    scheduleIdentitiesById.set(parsed.data.identityId, parsed.data)
    if (parsed.data.status === 'disabled') scheduleDisabledIdentityIds.add(parsed.data.identityId)
    if (parsed.data.status === 'revoked') scheduleRevokedIdentityIds.add(parsed.data.identityId)
  }
  const rawNewerCeilings = newerScheduleCeilings.get('current')
  if (rawNewerCeilings !== undefined) {
    const parsedCeilings = tenantScheduleCeilingsSchema.safeParse(rawNewerCeilings)
    if (parsedCeilings.success) scheduleCeilingsCarry = parsedCeilings.data
  }
  for (const rawSched of newerSchedules.values()) {
    const parsed = cloudScheduleRecordSchema.safeParse(rawSched)
    if (!parsed.success) continue
    if (parsed.data.state === 'stopped' || parsed.data.state === 'suspended') {
      scheduleStopsById.set(parsed.data.scheduleRuleId, {
        scheduleRuleId: parsed.data.scheduleRuleId,
        state: parsed.data.state,
        stopReason: parsed.data.stopReason,
        stoppedByMemberId: parsed.data.stoppedByMemberId,
        stoppedAt: parsed.data.stoppedAt,
        updatedAt: parsed.data.updatedAt,
      })
    }
    if (parsed.data.ownershipKind === 'project_owned') {
      newerProjectSchedulesById.set(parsed.data.scheduleRuleId, parsed.data)
    }
  }
  for (const rawOcc of newerScheduleOccurrences.values()) {
    const parsed = cloudScheduleOccurrenceRecordSchema.safeParse(rawOcc)
    if (!parsed.success) continue
    if (parsed.data.deliveryStatus === 'uncertain' || parsed.data.deliveryStatus === 'sending') {
      const normalized: CloudScheduleOccurrenceRecord = parsed.data.deliveryStatus === 'uncertain'
        ? parsed.data
        : {
          ...parsed.data,
          deliveryStatus: 'uncertain',
          reason: parsed.data.reason ?? 'Scheduled send was in flight before binary rollback; manual reconciliation required',
        }
      scheduleUncertainByKey.set(normalized.occurrenceKey, normalized)
    }
  }
  for (const { ledger: sLedger } of activeScheduleLedgers) {
    for (const id of sLedger.preservedDisabledIdentityIds) scheduleDisabledIdentityIds.add(id)
    for (const id of sLedger.preservedRevokedIdentityIds) scheduleRevokedIdentityIds.add(id)
    for (const ident of sLedger.preservedIdentities) {
      const existing = scheduleIdentitiesById.get(ident.identityId)
      if (existing === undefined || ident.identityAuthSeq > existing.identityAuthSeq) {
        scheduleIdentitiesById.set(ident.identityId, ident)
      }
    }
    if (scheduleCeilingsCarry === null && sLedger.preservedCeilings !== undefined && sLedger.preservedCeilings !== null) {
      scheduleCeilingsCarry = sLedger.preservedCeilings
    }
    for (const stop of sLedger.preservedScheduleStops) {
      if (!scheduleStopsById.has(stop.scheduleRuleId)) {
        scheduleStopsById.set(stop.scheduleRuleId, stop)
      }
    }
    for (const occ of sLedger.preservedUncertainOccurrences) {
      if (!scheduleUncertainByKey.has(occ.occurrenceKey)) {
        scheduleUncertainByKey.set(occ.occurrenceKey, occ)
      }
    }
    for (const projSched of sLedger.newerProjectSchedules) {
      if (!newerProjectSchedulesById.has(projSched.scheduleRuleId)) {
        newerProjectSchedulesById.set(projSched.scheduleRuleId, projSched)
      }
    }
  }
  const hasScheduleRecoveryState = (
    (newerScheduleVersion ?? 0) >= CLOUD_SCHEDULES_SCHEMA_V2
    || activeScheduleLedgers.length > 0
    || scheduleIdentitiesById.size > 0
    || scheduleStopsById.size > 0
    || scheduleUncertainByKey.size > 0
    || newerProjectSchedulesById.size > 0
    || (scheduleCeilingsCarry !== null && !scheduleCeilingsCarry.projectSchedulingEnabled)
  )

  // When re-running recovery against an already-recovered target-version store, verify that the
  // SQLite state agrees with the carry-forward ledger's cryptographic state identity and contains
  // no live post-rollback updates that restoring from the pre-upgrade backup would clobber.
  const backupActiveCurrent = backupActiveState.get('current')
  const newerActiveCurrent = newerActiveState.get('current')
  if (isAlreadyRecoveredInput) {
    for (const { path: ledgerPath, ledger } of existingLedgerRecords) {
      const ledgerRevokedSet = new Set(ledger.preservedRevocations.revokedRevisionIds)
      for (const revId of newerDbRevokedSet) {
        if (!ledgerRevokedSet.has(revId)) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Existing carry-forward ledger '${ledgerPath}' omits revoked revision '${revId}' present in recovered store '${options.newerSqlitePath}'. No files were modified.`,
          )
        }
      }
      for (const revId of ledgerRevokedSet) {
        const newerRev = newerRevisions.get(revId)
        if (newerRev !== undefined && !newerDbRevokedSet.has(revId)) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Recovered store '${options.newerSqlitePath}' keeps revision '${revId}' unrevoked, contradicting carry-forward ledger '${ledgerPath}'. No files were modified.`,
          )
        }
      }
      const { scopedMap: ledgerScopedMap, legacyUnscopedIds: ledgerLegacyIds } = buildScopedWithdrawalRecordsFromLedger(
        ledger.preservedRevocations,
      )
      if (ledgerScopedMap.size > 0 || ledgerLegacyIds.size > 0) {
        for (const [empId, newerEmp] of newerSharedEmployees) {
          const { revisionId: newerEmpRevId } = extractSharedEmployeeRevisionMeta(newerEmp)
          const newerEmpDigest = readValidManifestDigestForRevision(newerRevisions, newerEmpRevId)
          const expectedWithdrawn = isSharedEmployeeEntryWithdrawnByPolicy(
            { ...newerEmp, withdrawn: false },
            newerEmpDigest,
            ledgerScopedMap.get(empId),
            ledgerLegacyIds.has(empId),
            ledgerRevokedSet,
          )
          if (expectedWithdrawn && newerEmp.withdrawn !== true) {
            throw new StoreRecoveryError(
              'ROLLBACK_PROJECTION_UNSAFE',
              `Recovered store '${options.newerSqlitePath}' has active shared employee '${empId}' at a withdrawn revision, contradicting carry-forward ledger '${ledgerPath}'. No files were modified.`,
            )
          }
          const backupEmp = backupSharedEmployees.get(empId)
          if (backupEmp !== undefined && backupEmp.withdrawn !== true && newerEmp.withdrawn === true && !expectedWithdrawn) {
            throw new StoreRecoveryError(
              'ROLLBACK_PROJECTION_UNSAFE',
              `Existing carry-forward ledger '${ledgerPath}' omits withdrawn shared employee '${empId}' present in recovered store '${options.newerSqlitePath}'. No files were modified.`,
            )
          }
        }
      }
      for (const devId of ledger.preservedRevocations.revokedDeviceIds ?? []) {
        const dev = newerDevices.get(devId)
        if (dev !== undefined && dev.status !== 'revoked' && (dev.revokedAt === undefined || dev.revokedAt === null)) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Recovered store '${options.newerSqlitePath}' has active device '${devId}', contradicting carry-forward ledger '${ledgerPath}'. No files were modified.`,
          )
        }
      }
      for (const memberId of ledger.preservedRevocations.removedMemberIds ?? []) {
        const member = newerMembers.get(memberId)
        if (member !== undefined && member.status === 'active' && (member.removedAt === undefined || member.removedAt === null)) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Recovered store '${options.newerSqlitePath}' has active member '${memberId}', contradicting carry-forward ledger '${ledgerPath}'. No files were modified.`,
          )
        }
      }
      for (const [memberId, fencedProjects] of Object.entries(ledger.preservedRevocations.revokedMemberProjectFences ?? {})) {
        const member = newerMembers.get(memberId)
        if (member !== undefined && member.status === 'active') {
          const activeProjects = readStringArrayField(member.authorizedProjects)
          const leaked = activeProjects.filter(p => fencedProjects.includes(p) || p === LEGACY_REMOVED_PLACEHOLDER_PROJECT)
          if (leaked.length > 0) {
            throw new StoreRecoveryError(
              'ROLLBACK_PROJECTION_UNSAFE',
              `Recovered store '${options.newerSqlitePath}' retains fenced project(s) [${leaked.join(', ')}] on active member '${memberId}', contradicting carry-forward ledger '${ledgerPath}'. No files were modified.`,
            )
          }
        }
      }
      for (const inviteId of ledger.preservedRevocations.revokedInvitationIds ?? []) {
        const invite = newerInvitations.get(inviteId)
        if (invite !== undefined && invite.status === 'pending') {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Recovered store '${options.newerSqlitePath}' restored revoked invitation '${inviteId}' back to pending, contradicting carry-forward ledger '${ledgerPath}'. No files were modified.`,
          )
        }
      }
      for (const enrollId of ledger.preservedRevocations.rejectedEnrollmentIds ?? []) {
        const enroll = newerPendingEnrollments.get(enrollId)
        if (enroll !== undefined && (enroll.status === 'awaiting_confirmation' || enroll.status === 'confirmed')) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Recovered store '${options.newerSqlitePath}' restored rejected enrollment '${enrollId}' back to '${enroll.status}', contradicting carry-forward ledger '${ledgerPath}'. No files were modified.`,
          )
        }
      }
      for (const reqId of ledger.preservedRevocations.rejectedPublicationRequestIds ?? []) {
        const req = newerRequests.get(reqId)
        if (req !== undefined && req.status === 'pending') {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Recovered store '${options.newerSqlitePath}' restored rejected publication request '${reqId}' back to pending, contradicting carry-forward ledger '${ledgerPath}'. No files were modified.`,
          )
        }
      }
      for (const grantId of ledger.preservedRevocations.revokedParticipantGrantIds ?? []) {
        const grant = newerParticipants.get(grantId)
        if (grant !== undefined && grant.status !== 'revoked' && (grant.revokedAt === undefined || grant.revokedAt === null)) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Recovered store '${options.newerSqlitePath}' has active participant grant '${grantId}', contradicting carry-forward ledger '${ledgerPath}'. No files were modified.`,
          )
        }
      }
      for (const tokenId of ledger.preservedRevocations.revokedAdminTokenIds ?? []) {
        const token = newerAdminTokens.get(tokenId)
        if (token !== undefined && (token.revokedAt === undefined || token.revokedAt === null)) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Recovered store '${options.newerSqlitePath}' has active admin token '${tokenId}', contradicting carry-forward ledger '${ledgerPath}'. No files were modified.`,
          )
        }
      }
      for (const routeId of ledger.preservedRevocations.disabledRouteIds ?? []) {
        const route = newerRoutes.get(routeId)
        if (route !== undefined && route.enabled !== false && (route.disabledAt === undefined || route.disabledAt === null)) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Recovered store '${options.newerSqlitePath}' has enabled route '${routeId}', contradicting carry-forward ledger '${ledgerPath}'. No files were modified.`,
          )
        }
      }
      if (ledger.restoredStateSha256 !== undefined && observedNewerStateSha256 !== ledger.restoredStateSha256) {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Input schema v${newerUnitVersion} store '${options.newerSqlitePath}' diverged from verified prior rollback state in '${ledgerPath}' (restoredStateSha256 mismatch); refusing to clobber live v${newerUnitVersion} updates or inconsistent state from an older backup. No files were modified.`,
        )
      }
    }

    for (const revId of backupRevisions.keys()) {
      if (!newerRevisions.has(revId)) {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Recovered store '${options.newerSqlitePath}' is missing backup revision '${revId}'; refusing to overwrite inconsistent state. No files were modified.`,
        )
      }
    }
    for (const [revId, newerRev] of newerRevisions) {
      if (isRev0SettlementGuardRevisionId(revId)) continue
      if (!backupRevisions.has(revId)) {
        if (!isRollbackTombstoneRevision(newerRev)) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Input schema v${newerUnitVersion} store already contains post-rollback live revision '${revId}'; refusing to clobber live v${newerUnitVersion} updates from an older backup. No files were modified.`,
          )
        }
        continue
      }
      if (revId === 'rev-0' || revokedRevisionSet.has(revId)) continue
      const backupRev = backupRevisions.get(revId)
      if (
        backupRev !== undefined
        && (
          isRollbackTombstoneRevision(newerRev) !== isRollbackTombstoneRevision(backupRev)
          || newerRev.uploadRequestId !== backupRev.uploadRequestId
          || newerRev.snapshotVersion !== backupRev.snapshotVersion
          || newerRev.status !== backupRev.status
          || newerRev.generation !== backupRev.generation
          || newerRev.activatedAt !== backupRev.activatedAt
          || newerRev.supersededAt !== backupRev.supersededAt
          || newerRev.ingressEnabled !== backupRev.ingressEnabled
        )
      ) {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Input schema v${newerUnitVersion} store contains post-rollback changes to revision '${revId}'; refusing to clobber live v${newerUnitVersion} updates from an older backup. No files were modified.`,
        )
      }
    }
  }

  // Fail closed before mutating any output if state cannot be safely projected to the target legacy version.
  if (options.targetSchemaVersion < CLOUD_DEPLOYMENT_SCHEMA_V5) {
    if (revokedRevisionSet.has('rev-0')) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        'Seed revision rev-0 is marked revoked and cannot be projected into legacy schema state; stay on v5 or re-initialize the tenant from a clean backup',
      )
    }
    for (const [revId, backupRev] of backupRevisions) {
      if (revokedRevisionSet.has(revId) || backupRev.tenantId === REVOKED_TOMBSTONE_TENANT_ID) continue
      const { employeeId, grantedWebTools } = extractManifestWebToolsAndEmployeeId(backupRev)
      if (employeeId === null || grantedWebTools.length === 0) continue
      for (const disable of capabilityDisables) {
        if (disable.employeeId === employeeId && grantedWebTools.includes(disable.capability)) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Unrevoked backup revision '${revId}' grants '${disable.capability}' for employee '${employeeId}' which was disabled on v5 and cannot be enforced on schema v${options.targetSchemaVersion}; revoke '${revId}' on v5 before binary rollback or remain on v5`,
          )
        }
      }
    }
    const backupActive = backupActiveState.get('current')
    const hasPreUpgradeRevokedRevision = [...backupRevisions.keys()].some(key => revokedRevisionSet.has(key))
    if (hasPreUpgradeRevokedRevision && backupActive === undefined) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        'Pre-upgrade backup is missing active_state while pre-upgrade revisions were revoked; inspect the verified backup before rolling back',
      )
    }
    if (
      backupActive !== undefined
      && typeof backupActive.activeRevisionId === 'string'
      && revokedRevisionSet.has(backupActive.activeRevisionId)
      && !backupRevisions.has('rev-0')
    ) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Active backup revision '${backupActive.activeRevisionId}' was revoked, but seed revision 'rev-0' is missing from the verified backup; stay on v5 or re-initialize before rolling back`,
      )
    }
  }

  // Pre-flight inspect and validate shared ingress-routes.sqlite scoped strictly to target tenantId
  // so sibling tenants' mutations neither get clobbered nor falsely block safe retries.
  let existingIngressRoute: IngressTenantRouteState | undefined
  let observedIngressVersion: number | undefined
  let observedIngressStateSha256: string | undefined
  let preservedPriorIngressStateSha256: string | undefined
  let preservedPriorIngressReconciliation: IngressRollbackReconciliationSummary | undefined
  const existingIngressPrepared = new Map<string, z.infer<typeof ingressPreparedRequestSchema>>()
  const existingIngressAllRoutes = new Map<string, IngressTenantRouteState>()
  const existingIngressProjectDeliveries: IngressProjectScheduledDeliveryAttemptRecord[] = []
  if (options.ingressSqlitePath !== undefined) {
    if (tenantId === null) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Cannot reconcile shared ingress store '${options.ingressSqlitePath}' without a verified tenant identity. No files were modified.`,
      )
    }
    await withReadOnlySqliteInspection(options.ingressSqlitePath, (ingressProbe) => {
      const ingressVersion = readUnitVersion(ingressProbe, INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME)
      if (ingressVersion > INGRESS_DEPLOYMENT_ROUTE_SCHEMA_VERSION) {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Ingress route SQLite unit '${INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME}' is version ${ingressVersion}, newer than supported version ${INGRESS_DEPLOYMENT_ROUTE_SCHEMA_VERSION}`,
        )
      }
      observedIngressVersion = ingressVersion
      observedIngressStateSha256 = computeTenantScopedIngressStateDigest(ingressProbe, tenantId)
      const rawRoutes = readTableEntriesStrict(ingressProbe, INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME, 'active_routes', 'Ingress store')
      for (const [routeTenantKey, rawRoute] of rawRoutes) {
        const parsedAnyRoute = ingressTenantRouteStateSchema.safeParse(rawRoute)
        if (parsedAnyRoute.success) {
          existingIngressAllRoutes.set(routeTenantKey, parsedAnyRoute.data)
        } else if (routeTenantKey === tenantId) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Ingress active_routes entry for tenant '${tenantId}' failed schema validation and cannot be safely projected`,
          )
        }
      }
      const rawTenantRoute = rawRoutes.get(tenantId)
      if (rawTenantRoute !== undefined) {
        const parsedRoute = ingressTenantRouteStateSchema.safeParse(rawTenantRoute)
        if (!parsedRoute.success) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Ingress active_routes entry for tenant '${tenantId}' failed schema validation and cannot be safely projected`,
          )
        }
        existingIngressRoute = parsedRoute.data
      }
      const rawPrepared = readTableEntriesStrict(ingressProbe, INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME, 'prepared_requests', 'Ingress store')
      for (const [reqId, rawReq] of rawPrepared) {
        if (rawReq.tenantId !== tenantId) continue
        const parsedReq = ingressPreparedRequestSchema.safeParse(rawReq)
        if (!parsedReq.success) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Ingress prepared_requests entry '${reqId}' failed schema validation and cannot be safely projected`,
          )
        }
        existingIngressPrepared.set(reqId, parsedReq.data)
      }
      const rawProjDeliveries = readTableEntries(ingressProbe, INGRESS_PROJECT_SCHEDULED_DELIVERY_DOMAIN_NAME, 'attempts')
      for (const rawAttempt of rawProjDeliveries.values()) {
        const parsedAttempt = ingressProjectScheduledDeliveryAttemptSchema.safeParse(rawAttempt)
        if (parsedAttempt.success) {
          existingIngressProjectDeliveries.push(parsedAttempt.data)
        }
      }
    })
    if (isAlreadyRecoveredInput) {
      for (const { path: ledgerPath, ledger } of sameBackupActiveRollbackLedgers) {
        if (
          ledger.ingressReconciliation !== undefined
          && ledger.ingressReconciliation.ingressSqlitePath !== options.ingressSqlitePath
        ) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Ingress SQLite path '${options.ingressSqlitePath}' does not match previously verified ingress store '${ledger.ingressReconciliation.ingressSqlitePath}' in '${ledgerPath}'. No files were modified.`,
          )
        }
        if (
          ledger.ingressRestoredStateSha256 !== undefined
          && observedIngressStateSha256 !== ledger.ingressRestoredStateSha256
        ) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Ingress SQLite store '${options.ingressSqlitePath}' diverged for tenant '${tenantId}' from verified prior rollback state in '${ledgerPath}' (ingressRestoredStateSha256 mismatch); refusing to clobber live updates from an older backup. No files were modified.`,
          )
        }
      }
    }
  } else if (isAlreadyRecoveredInput) {
    // When retrying an active rollback with ingressSqlitePath omitted, still verify and preserve
    // any previously recorded tenant-scoped ingress state identity before any mutation.
    for (const { path: ledgerPath, ledger } of sameBackupActiveRollbackLedgers) {
      if (ledger.ingressRestoredStateSha256 === undefined && ledger.ingressReconciliation === undefined) {
        continue
      }
      if (ledger.ingressReconciliation === undefined) {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Existing carry-forward ledger '${ledgerPath}' records ingressRestoredStateSha256 without ingressReconciliation metadata. No files were modified.`,
        )
      }
      if (ledger.ingressRestoredStateSha256 === undefined) {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Existing carry-forward ledger '${ledgerPath}' reconciled ingress store '${ledger.ingressReconciliation.ingressSqlitePath}' without ingressRestoredStateSha256; pass --ingress-sqlite '${ledger.ingressReconciliation.ingressSqlitePath}' explicitly to verify ingress state on retry. No files were modified.`,
        )
      }
      const priorIngressTenantId = ledger.ingressReconciliation.tenantId ?? tenantId
      if (priorIngressTenantId === null || (tenantId !== null && priorIngressTenantId !== tenantId)) {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Existing carry-forward ledger '${ledgerPath}' ingress tenant '${priorIngressTenantId ?? 'unknown'}' contradicts target tenant '${tenantId ?? 'unknown'}'. No files were modified.`,
        )
      }
      const priorIngressPath = ledger.ingressReconciliation.ingressSqlitePath
      await assertNoBrokenSymlinkAncestor(priorIngressPath, 'Earlier verified ingress store')
      if (isOfflineLinuxTarget) {
        const canonicalPriorIngress = await canonicalizeTargetPath(priorIngressPath)
        const priorLiveRoot = matchingProtectedLiveRoot(canonicalPriorIngress)
        if (priorLiveRoot !== undefined || isCanonicalDefaultIngress(canonicalPriorIngress)) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Earlier verified ingress store '${priorIngressPath}' recorded in '${ledgerPath}' resolves under live host root while retrying offline recovery. No files were modified.`,
          )
        }
      }
      const priorStat = await lstat(priorIngressPath).catch((error: unknown) => {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Earlier verified ingress store '${priorIngressPath}' recorded in '${ledgerPath}' could not be inspected while retrying with ingress omitted: ${formatErrorMessage(error)}. No files were modified.`,
        )
      })
      if (priorStat.isSymbolicLink() || !priorStat.isFile()) {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Earlier verified ingress store '${priorIngressPath}' recorded in '${ledgerPath}' is not a regular file. No files were modified.`,
        )
      }
      const currentPriorIngressSha = await withReadOnlySqliteInspection(priorIngressPath, (priorIngressProbe) => {
        const ingressVersion = readUnitVersion(priorIngressProbe, INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME)
        if (ingressVersion > INGRESS_DEPLOYMENT_ROUTE_SCHEMA_VERSION) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Earlier verified ingress store '${priorIngressPath}' has unsupported version ${ingressVersion}. No files were modified.`,
          )
        }
        return computeTenantScopedIngressStateDigest(priorIngressProbe, priorIngressTenantId)
      })
      if (currentPriorIngressSha !== ledger.ingressRestoredStateSha256) {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Earlier verified ingress store '${priorIngressPath}' diverged for tenant '${priorIngressTenantId}' from verified prior rollback state in '${ledgerPath}' (ingressRestoredStateSha256 mismatch) while retrying with ingress omitted. No files were modified.`,
        )
      }
      if (
        preservedPriorIngressStateSha256 !== undefined
        && preservedPriorIngressStateSha256 !== ledger.ingressRestoredStateSha256
      ) {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          'Existing carry-forward ledgers disagree on ingressRestoredStateSha256. No files were modified.',
        )
      }
      preservedPriorIngressStateSha256 = ledger.ingressRestoredStateSha256
      preservedPriorIngressReconciliation = ledger.ingressReconciliation
    }
  }

  const newerPublicationRequestIds: string[] = []
  const changedPublicationRequestIds: string[] = []
  for (const [key, req] of newerRequests) {
    const prior = backupRequests.get(key)
    if (prior === undefined) {
      newerPublicationRequestIds.push(key)
    } else if (JSON.stringify(prior) !== JSON.stringify(req)) {
      changedPublicationRequestIds.push(key)
    }
  }

  const newerPinnedDeliveryKeys: string[] = []
  for (const key of newerDeliveries.keys()) {
    if (!backupDeliveries.has(key)) {
      newerPinnedDeliveryKeys.push(key)
    }
  }

  const revokedDevices: Array<readonly [string, Record<string, unknown>]> = []
  for (const [key, dev] of newerDevices) {
    if (dev.status === 'revoked' || (dev.revokedAt !== undefined && dev.revokedAt !== null)) {
      revokedDevices.push([key, dev])
    }
  }
  const removedMembers: Array<readonly [string, Record<string, unknown>]> = []
  for (const [key, member] of newerMembers) {
    if (member.status !== 'active' || (member.removedAt !== undefined && member.removedAt !== null)) {
      removedMembers.push([key, member])
    }
  }
  const revokedParticipants: Array<readonly [string, Record<string, unknown>]> = []
  for (const [key, grant] of newerParticipants) {
    if (grant.status === 'revoked' || (grant.revokedAt !== undefined && grant.revokedAt !== null)) {
      revokedParticipants.push([key, grant])
    }
  }
  const revokedAdminTokens: Array<readonly [string, Record<string, unknown>]> = []
  for (const [key, token] of newerAdminTokens) {
    if (token.revokedAt !== undefined && token.revokedAt !== null) {
      revokedAdminTokens.push([key, token])
    }
  }
  const disabledRoutes: Array<readonly [string, Record<string, unknown>]> = []
  for (const [key, route] of newerRoutes) {
    if (route.enabled === false || (route.disabledAt !== undefined && route.disabledAt !== null)) {
      disabledRoutes.push([key, route])
    }
  }

  const newerMemberIds: string[] = []
  const changedMemberIds: string[] = []
  for (const [key, member] of newerMembers) {
    const prior = backupMembers.get(key)
    if (prior === undefined) {
      if (member.status === 'active') newerMemberIds.push(key)
    } else if (JSON.stringify(prior) !== JSON.stringify(member)) {
      changedMemberIds.push(key)
    }
  }
  const newerDeviceIds: string[] = []
  for (const [key, dev] of newerDevices) {
    if (!backupDevices.has(key) && dev.status === 'active') {
      newerDeviceIds.push(key)
    }
  }
  const newerInvitationIds: string[] = []
  for (const key of newerInvitations.keys()) {
    if (!backupInvitations.has(key)) newerInvitationIds.push(key)
  }
  const newerEnrollmentIds: string[] = []
  for (const key of newerPendingEnrollments.keys()) {
    if (!backupPendingEnrollments.has(key)) newerEnrollmentIds.push(key)
  }

  const effectiveRemovedMemberIds = new Set<string>(removedMembers.map(([k]) => k))
  const carriedRemovedMembersById = new Map<string, Record<string, unknown>>()
  const carriedInvitationsById = new Map<string, Record<string, unknown>>()
  const carriedEnrollmentsById = new Map<string, Record<string, unknown>>()
  const carriedPublicationRequestsById = new Map<string, Record<string, unknown>>()
  for (const { ledger } of existingLedgerRecords) {
    for (const id of ledger.preservedRevocations.removedMemberIds ?? []) effectiveRemovedMemberIds.add(id)
    for (const entry of ledger.carriedRemovedMembers ?? []) carriedRemovedMembersById.set(entry.key, entry.record)
    for (const entry of ledger.carriedInvitationTransitions ?? []) carriedInvitationsById.set(entry.key, entry.record)
    for (const entry of ledger.carriedEnrollmentTransitions ?? []) carriedEnrollmentsById.set(entry.key, entry.record)
    for (const entry of ledger.carriedPublicationRequestTransitions ?? []) carriedPublicationRequestsById.set(entry.key, entry.record)
  }

  const publishRoot = await resolveRollbackPublishRoot(
    options.publishRoot,
    options.outputSqlitePath,
    canonicalOutput,
    canonicalNewer,
    backupRevisions,
    newerRevisions,
  )
  if (publishRoot !== null) {
    const canonicalResolvedPublishRoot = await canonicalizeTargetPath(publishRoot)
    if (isSameOrWithinPath(canonicalResolvedPublishRoot, canonicalBackupDir)) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Resolved snapshot publish root '${publishRoot}' cannot reside inside backup directory '${options.backupDir}'. No files were modified.`,
      )
    }
    if (!isSameOrWithinPath(canonicalResolvedPublishRoot, canonicalOutputDir)) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Resolved snapshot publish root '${publishRoot}' escapes target state directory '${canonicalOutputDir}'. No files were modified.`,
      )
    }
    if (isOutOfPlace) {
      if (
        isSameOrWithinPath(canonicalResolvedPublishRoot, canonicalNewerDir)
        || (canonicalLiveRoot !== undefined && isSameOrWithinPath(canonicalResolvedPublishRoot, canonicalLiveRoot))
      ) {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Resolved snapshot publish root '${publishRoot}' escapes isolated output directory '${canonicalOutputDir}'. No files were modified.`,
        )
      }
    } else if (isOfflineLinuxTarget && matchingProtectedLiveRoot(canonicalResolvedPublishRoot) !== undefined) {
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Offline in-place recovery cannot target live host snapshot publish root '${publishRoot}'. No files were modified.`,
      )
    }
  }
  const onDiskSnapshotVersions: string[] = []
  let previousCurrentPointer: string | null = null
  let publishRootExists = false
  let versionsRootExists = false
  const preservedReferencedSnapshotSet = new Set<string>()
  const referencedSnapshotPaths = new Map<string, string>()

  for (const [revId, backupRev] of backupRevisions) {
    if (revokedRevisionSet.has(revId) || backupRev.tenantId === REVOKED_TOMBSTONE_TENANT_ID) continue
    const snapNum = parseSnapshotVersionNumber(backupRev.snapshotVersion)
    if (snapNum !== null) {
      const snapVer = `v${snapNum}`
      preservedReferencedSnapshotSet.add(snapVer)
      if (typeof backupRev.snapshotPath === 'string' && backupRev.snapshotPath.length > 0) {
        referencedSnapshotPaths.set(snapVer, backupRev.snapshotPath)
      }
    }
  }

  if (publishRoot !== null) {
    const rootStat = await lstat(publishRoot).catch((error: unknown) => {
      if (isErrnoCode(error, 'ENOENT')) return null
      throw new StoreRecoveryError(
        'ROLLBACK_PROJECTION_UNSAFE',
        `Snapshot publish root '${publishRoot}' could not be read: ${formatErrorMessage(error)}`,
      )
    })
    if (rootStat !== null) {
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Snapshot publish root '${publishRoot}' must be a real directory, not a symlink or file`,
        )
      }
      publishRootExists = true
      const versionsRoot = join(publishRoot, 'versions')
      const versionsStat = await lstat(versionsRoot).catch((error: unknown) => {
        if (isErrnoCode(error, 'ENOENT')) return null
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Snapshot versions directory '${versionsRoot}' could not be read: ${formatErrorMessage(error)}`,
        )
      })
      if (versionsStat !== null) {
        if (versionsStat.isSymbolicLink() || !versionsStat.isDirectory()) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Snapshot versions path '${versionsRoot}' must be a real directory, not a symlink or file`,
          )
        }
        versionsRootExists = true
        let versionEntries: string[]
        try {
          versionEntries = await readdir(versionsRoot)
        } catch (error) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Unable to enumerate snapshot versions under '${versionsRoot}': ${formatErrorMessage(error)}`,
          )
        }
        for (const entry of versionEntries) {
          if (!SNAPSHOT_VERSION_RE.test(entry)) continue
          const entryPath = join(versionsRoot, entry)
          const entryStat = await lstat(entryPath).catch((error: unknown) => {
            throw new StoreRecoveryError(
              'ROLLBACK_PROJECTION_UNSAFE',
              `Snapshot version entry '${entryPath}' could not be inspected: ${formatErrorMessage(error)}`,
            )
          })
          if (entryStat.isSymbolicLink() || !entryStat.isDirectory()) {
            throw new StoreRecoveryError(
              'ROLLBACK_PROJECTION_UNSAFE',
              `Snapshot version entry '${entryPath}' must be a real directory, not a symlink or file`,
            )
          }
          onDiskSnapshotVersions.push(entry)
        }
      }
      const currentPointerFile = join(publishRoot, 'current')
      const currentStat = await lstat(currentPointerFile).catch((error: unknown) => {
        if (isErrnoCode(error, 'ENOENT')) return null
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Snapshot current pointer '${currentPointerFile}' could not be inspected: ${formatErrorMessage(error)}`,
        )
      })
      if (currentStat !== null) {
        if (currentStat.isSymbolicLink() || !currentStat.isFile()) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Snapshot current pointer '${currentPointerFile}' must be a regular file, not a symlink or directory`,
          )
        }
        try {
          const trimmed = (await readFile(currentPointerFile, 'utf8')).trim()
          previousCurrentPointer = trimmed.length > 0 ? trimmed : null
        } catch (error) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Snapshot current pointer '${currentPointerFile}' could not be read: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
      if (versionsRootExists) {
        const onDiskSet = new Set(onDiskSnapshotVersions)
        for (const [snapVer, snapPath] of referencedSnapshotPaths) {
          if (dirname(snapPath) === versionsRoot && !onDiskSet.has(snapVer)) {
            throw new StoreRecoveryError(
              'ROLLBACK_PROJECTION_UNSAFE',
              `Still-referenced backup snapshot '${snapVer}' is missing from '${versionsRoot}'`,
            )
          }
        }
      }
    }
  }
  const sortedOnDiskSnapshotVersions = sortSnapshotVersions(onDiskSnapshotVersions)
  const preservedReferencedSnapshotVersions = sortSnapshotVersions(preservedReferencedSnapshotSet)

  await mkdir(dirname(options.outputSqlitePath), { recursive: true, mode: 0o700 })

  const sameBackupRecordedAt = sameBackupActiveRollbackLedgers[0]?.ledger.recordedAt
  const nowIso = isAlreadyRecoveredInput && sameBackupRecordedAt !== undefined
    ? sameBackupRecordedAt
    : new Date().toISOString()
  const priorCarriedSettledByKey = new Map<string, CarriedSettledDeliveryRecord>()
  const priorCarriedPostBackupByKey = new Map<string, CarriedPostBackupDeliveryRecord>()
  const priorCarriedAuditByKey = new Map<string, Record<string, unknown>>()
  const priorCarriedTaskSendsByTaskKey = new Map<string, Map<string, CarriedTaskDeliverySendRecord>>()
  const priorCarriedTeamSendsByTaskKey = new Map<string, Map<string, CarriedTaskDeliverySendRecord>>()
  const priorCarriedGroupDmByKey = new Map<string, CarriedGroupDmDispatchRecord>()
  if (isAlreadyRecoveredInput) {
    for (const { ledger } of sameBackupActiveRollbackLedgers) {
      for (const item of ledger.carriedSettledDeliveries ?? []) {
        priorCarriedSettledByKey.set(item.deliveryKey, item)
      }
      for (const item of ledger.carriedPostBackupDeliveries ?? []) {
        priorCarriedPostBackupByKey.set(item.deliveryKey, item)
      }
      for (const item of ledger.carriedWebDispatchAuditEntries ?? []) {
        priorCarriedAuditByKey.set(item.key, item.record)
      }
      for (const item of ledger.carriedTaskDeliverySends ?? []) {
        let mapForTask = priorCarriedTaskSendsByTaskKey.get(item.taskKey)
        if (mapForTask === undefined) {
          mapForTask = new Map()
          priorCarriedTaskSendsByTaskKey.set(item.taskKey, mapForTask)
        }
        mapForTask.set(item.deliveryKey, item)
      }
      for (const item of ledger.carriedTeamDeliverySends ?? []) {
        let mapForTask = priorCarriedTeamSendsByTaskKey.get(item.taskKey)
        if (mapForTask === undefined) {
          mapForTask = new Map()
          priorCarriedTeamSendsByTaskKey.set(item.taskKey, mapForTask)
        }
        mapForTask.set(item.deliveryKey, item)
      }
      for (const item of ledger.carriedGroupDmDispatches ?? []) {
        priorCarriedGroupDmByKey.set(item.deliveryKey, item)
      }
    }
  }
  const carriedSettledDeliveries: CarriedSettledDeliveryRecord[] = []
  const carriedPostBackupDeliveries: CarriedPostBackupDeliveryRecord[] = []
  const carriedWebDispatchAuditEntries: CarriedWebDispatchAuditEntry[] = []
  const carriedTaskDeliverySends: CarriedTaskDeliverySendRecord[] = []
  const carriedTeamDeliverySends: CarriedTaskDeliverySendRecord[] = []
  const carriedGroupDmDispatches: CarriedGroupDmDispatchRecord[] = []
  let restoredStateSha256: string
  let ingressRestoredStateSha256: string | undefined
  const appliedRevokedRevisionIds: string[] = []
  const withdrawnSharedEmployeeIds: string[] = []
  const finalScopedWithdrawals = new Map<string, MutableScopedWithdrawal>()
  for (const [empId, rec] of carriedScopedWithdrawals) {
    mergeScopedWithdrawalRecord(
      finalScopedWithdrawals,
      empId,
      rec.maxWithdrawnSourceRevision,
      rec.withdrawnRevisionIds,
      rec.withdrawnManifestDigests,
    )
  }
  const suppressedPinnedDeliveryKeys: string[] = []
  const purgedGenerationNumbers: number[] = []
  const reservedRevisionIds: string[] = []
  const reservedSnapshotVersions: string[] = []
  let maxAllocatedRevisionNumber = 0
  let maxAllocatedSnapshotNumber = 0
  let reconciledCurrentPointer: string | null = null
  let currentPointerBackupPath: string | null = null
  let currentPointerUpdated = false
  let stagedCurrentPointerPath: string | undefined

  let nextRollbackLineage: UpgradeLineage | undefined
  if (activeLineage !== undefined) {
    const retiredSet = new Set<string>(activeLineage.retiredBackupSha256s)
    const keptActiveBackups: Record<string, VerifiedUpgradeBackupRecord> = {}
    for (const [verKey, rec] of Object.entries(activeLineage.activeBackupsBySchemaVersion)) {
      if (Number(verKey) <= manifest.schemaVersion) {
        keptActiveBackups[verKey] = rec
      } else {
        retiredSet.add(rec.backupSha256)
      }
    }
    for (const rec of Object.values(keptActiveBackups)) {
      retiredSet.delete(rec.backupSha256)
    }
    const lineageTenantId = activeLineage.tenantId ?? tenantId ?? undefined
    const lineageStoreInstanceId = activeLineage.storeInstanceId
      ?? effectiveNewerStoreInstanceId
      ?? effectiveBackupStoreInstanceId
      ?? undefined
    nextRollbackLineage = {
      currentEpoch: activeLineage.currentEpoch,
      phase: 'rolled_back',
      ...(lineageTenantId !== undefined ? { tenantId: lineageTenantId } : {}),
      ...(lineageStoreInstanceId !== undefined ? { storeInstanceId: lineageStoreInstanceId } : {}),
      activeRollbackBackupSha256: manifest.sha256,
      activeRollbackSchemaVersion: manifest.schemaVersion,
      activeBackupsBySchemaVersion: keptActiveBackups,
      retiredBackupSha256s: [...retiredSet].sort(),
    }
  }

  const tempOutput = `${options.outputSqlitePath}.recover-${randomUUID()}`
  let tempIngressOutput: string | undefined
  let skipIngressCommit = false
  let ingressReconciliation: IngressRollbackReconciliationSummary | undefined

  try {
    await copyFile(sqliteBackupPath, tempOutput)
    await chmod(tempOutput, 0o600)
    const restoredDb = new DatabaseSync(tempOutput)
    let restoredActiveRevId: string | null = typeof backupActiveCurrent?.activeRevisionId === 'string'
      ? backupActiveCurrent.activeRevisionId
      : null
    let restoredActiveGen: number | null = typeof backupActiveCurrent?.generation === 'number'
      ? backupActiveCurrent.generation
      : null
    let restoredActiveIngressEnabled = false
    let restoredActiveGroupRoute: BoundFeishuGroupRoute | null = null
    const remainingTenantGenerations = new Set<number>()
    const remainingTenantRevisionIds = new Set<string>(
      [...backupRevisions.entries()]
        .filter(([, rev]) => rev.tenantId !== REVOKED_TOMBSTONE_TENANT_ID)
        .map(([key]) => key),
    )

    try {
      for (const [key, dev] of revokedDevices) {
        upsertTableRowIfExists(restoredDb, domainName, 'org_devices', key, dev)
      }
      // Project member removals and per-member revoked project fences cleanly for the target schema:
      // - On targetSchemaVersion < v6, NEVER emit a synthetic placeholder project (prior v5 unions
      //   existingMember.authorizedProjects on re-enrollment); delete the org_members row whenever
      //   the member is removed or has zero remaining non-fenced pre-backup projects, and strip
      //   fenced projects while preserving any unrelated valid pre-backup memberships.
      // - On targetSchemaVersion >= v6, persist status='removed' with authorizedProjects=[] directly.
      for (const [memberId, member] of removedMembers) {
        carriedRemovedMembersById.set(memberId, sanitizeRemovedMemberForV6(member, nowIso))
      }
      for (const [memberId, backupMember] of backupMembers) {
        const fencedSet = mergedRevokedMemberProjectFences[memberId]
        const isRemoved = effectiveRemovedMemberIds.has(memberId)
        const backupProjects = readStringArrayField(backupMember.authorizedProjects)
          .filter(p => p !== LEGACY_REMOVED_PLACEHOLDER_PROJECT)
        const remainingProjects = fencedSet !== undefined && fencedSet.size > 0
          ? backupProjects.filter(p => !fencedSet.has(p))
          : backupProjects
        const hasFencedChange = fencedSet !== undefined && fencedSet.size > 0 && remainingProjects.length < backupProjects.length
        if (isRemoved || (hasFencedChange && remainingProjects.length === 0)) {
          const carriedSnapshot = carriedRemovedMembersById.get(memberId)
            ?? sanitizeRemovedMemberForV6(
              backupMember,
              nowIso,
              'All pre-backup project grants were fenced before binary rollback',
            )
          carriedRemovedMembersById.set(memberId, carriedSnapshot)
          if (options.targetSchemaVersion < CLOUD_DEPLOYMENT_SCHEMA_V6) {
            deleteTableRowIfExists(restoredDb, domainName, 'org_members', memberId)
          } else {
            upsertTableRowIfExists(restoredDb, domainName, 'org_members', memberId, carriedSnapshot)
          }
        } else if (hasFencedChange) {
          upsertTableRowIfExists(
            restoredDb,
            domainName,
            'org_members',
            memberId,
            projectActiveMemberForTargetSchema(backupMember, remainingProjects, options.targetSchemaVersion),
          )
        }
      }
      for (const [memberId, carriedSnapshot] of carriedRemovedMembersById) {
        if (backupMembers.has(memberId)) continue
        if (options.targetSchemaVersion < CLOUD_DEPLOYMENT_SCHEMA_V6) {
          deleteTableRowIfExists(restoredDb, domainName, 'org_members', memberId)
        } else {
          upsertTableRowIfExists(restoredDb, domainName, 'org_members', memberId, carriedSnapshot)
        }
      }

      // Preserve terminal lifecycle transitions on pre-backup invitations (revoked/consumed/expired)
      // without disturbing unrelated pending invitations (e.g. another active member's invitation).
      for (const [inviteId, backupInvite] of backupInvitations) {
        if (backupInvite.status !== 'pending') continue
        const newerInvite = newerInvitations.get(inviteId)
        let projectedInvite: Record<string, unknown> | undefined
        if (newerInvite !== undefined && newerInvite.status !== 'pending') {
          projectedInvite = newerInvite
        } else if (carriedInvitationsById.has(inviteId)) {
          projectedInvite = carriedInvitationsById.get(inviteId)
        } else {
          const intendedMemberId = typeof backupInvite.intendedMemberId === 'string' ? backupInvite.intendedMemberId : ''
          const inviteProjects = readStringArrayField(backupInvite.authorizedProjects)
          const fencedSet = intendedMemberId.length > 0 ? mergedRevokedMemberProjectFences[intendedMemberId] : undefined
          const allInviteProjectsFenced = fencedSet !== undefined
            && inviteProjects.length > 0
            && inviteProjects.every(p => fencedSet.has(p))
          if (effectiveRemovedMemberIds.has(intendedMemberId) || allInviteProjectsFenced) {
            projectedInvite = {
              ...backupInvite,
              status: 'revoked',
              revokedAt: nowIso,
            }
          }
        }
        if (projectedInvite !== undefined) {
          carriedInvitationsById.set(inviteId, projectedInvite)
          upsertTableRowIfExists(restoredDb, domainName, 'org_invitations', inviteId, projectedInvite)
        }
      }

      // Preserve terminal lifecycle transitions on pre-backup pending enrollments (rejected/completed/expired).
      for (const [enrollId, backupEnroll] of backupPendingEnrollments) {
        if (backupEnroll.status !== 'awaiting_confirmation' && backupEnroll.status !== 'confirmed') continue
        const newerEnroll = newerPendingEnrollments.get(enrollId)
        let projectedEnroll: Record<string, unknown> | undefined
        if (
          newerEnroll !== undefined
          && (newerEnroll.status === 'rejected' || newerEnroll.status === 'completed' || newerEnroll.status === 'expired')
        ) {
          projectedEnroll = newerEnroll
        } else if (carriedEnrollmentsById.has(enrollId)) {
          projectedEnroll = carriedEnrollmentsById.get(enrollId)
        } else {
          const inviteId = typeof backupEnroll.inviteId === 'string' ? backupEnroll.inviteId : null
          const memberId = typeof backupEnroll.memberId === 'string' ? backupEnroll.memberId : ''
          const enrollProjects = readStringArrayField(backupEnroll.authorizedProjects)
          const fencedSet = memberId.length > 0 ? mergedRevokedMemberProjectFences[memberId] : undefined
          const allEnrollProjectsFenced = fencedSet !== undefined
            && enrollProjects.length > 0
            && enrollProjects.every(p => fencedSet.has(p))
          if (
            (inviteId !== null && carriedInvitationsById.has(inviteId))
            || effectiveRemovedMemberIds.has(memberId)
            || allEnrollProjectsFenced
          ) {
            projectedEnroll = {
              ...backupEnroll,
              status: 'rejected',
            }
          }
        }
        if (projectedEnroll !== undefined) {
          carriedEnrollmentsById.set(enrollId, projectedEnroll)
          upsertTableRowIfExists(restoredDb, domainName, 'pending_enrollments', enrollId, projectedEnroll)
        }
      }

      for (const [key, grant] of revokedParticipants) {
        upsertTableRowIfExists(restoredDb, domainName, 'feishu_participants', key, grant)
      }
      for (const [key, token] of revokedAdminTokens) {
        upsertTableRowIfExists(restoredDb, domainName, 'admin_tokens', key, token)
      }
      for (const [key, route] of disabledRoutes) {
        upsertTableRowIfExists(restoredDb, domainName, 'feishu_routes', key, route)
      }

      // Carry explicit shared-employee publishing disablement from v5 into v4.
      if (newerSharedSettings.get('direct_publish') === false && backupSharedSettings.get('direct_publish') === true) {
        upsertTableRowIfExists(restoredDb, domainName, 'shared_settings', 'direct_publish', false)
      }

      // Project revoked pre-upgrade revisions into in-place v4-enforced fail-closed tombstones.
      // Keeping the revision key prevents v4 nextRevisionNumber() from reusing a revoked ID while
      // isolated tenantId/projectCode + disabled DM/group manifest + nonexistent snapshotPath force
      // every v4 activation, rollback, access check, shared lookup, and outbox authorization to deny.
      for (const [key, backupRev] of backupRevisions) {
        if (!revokedRevisionSet.has(key)) continue
        const revokedAt = revokedRevisionTimestamps.get(key) ?? nowIso
        const rawDigest = typeof backupRev.manifestDigest === 'string' && SHA256_HEX_RE.test(backupRev.manifestDigest)
          ? backupRev.manifestDigest
          : '0'.repeat(64)
        const createdAt = typeof backupRev.createdAt === 'string' ? backupRev.createdAt : nowIso
        const preservedSnapshotVersion = typeof backupRev.snapshotVersion === 'string' && backupRev.snapshotVersion.length > 0
          ? backupRev.snapshotVersion
          : REVOKED_TOMBSTONE_SNAPSHOT_VERSION
        const tombstoneRev: Record<string, unknown> = {
          revisionId: key,
          tenantId: REVOKED_TOMBSTONE_TENANT_ID,
          projectCode: REVOKED_TOMBSTONE_PROJECT_CODE,
          uploadRequestId: `revoked-before-binary-rollback:${key}`,
          manifestDigest: rawDigest,
          manifest: buildFailClosedV4Manifest(REVOKED_TOMBSTONE_TENANT_ID, REVOKED_TOMBSTONE_PROJECT_CODE),
          snapshotVersion: preservedSnapshotVersion,
          snapshotPath: REVOKED_TOMBSTONE_SNAPSHOT_PATH,
          status: 'failed',
          generation: 0,
          ingressEnabled: false,
          createdAt,
          activatedAt: null,
          supersededAt: null,
          createdByTokenId: 'system-rollback-recovery',
          lastActivationRequestId: null,
          lastError: `Revoked before binary rollback (revokedAt: ${revokedAt})`.slice(0, 512),
          ...(options.targetSchemaVersion >= CLOUD_DEPLOYMENT_SCHEMA_V5 ? { revokedAt } : {}),
        }
        if (upsertTableRowIfExists(restoredDb, domainName, 'revisions', key, tombstoneRev)) {
          appliedRevokedRevisionIds.push(key)
          remainingTenantRevisionIds.delete(key)
        }
      }

      // Withdraw shared employees scoped strictly to immutable publication identity (revisionId and
      // manifestDigest, plus any revoked revisions) so newer authorized replacements on v4 survive
      // re-upgrade even if sourceRevision restarts or collides, while withdrawn publications never revive.
      const collectRevisionDigests = (
        revisionsMap: ReadonlyMap<string, Record<string, unknown>>,
        revIds: Iterable<string>,
      ): string[] => {
        const digests: string[] = []
        for (const revId of revIds) {
          const digest = readValidManifestDigestForRevision(revisionsMap, revId)
          if (digest !== null) digests.push(digest)
        }
        return digests
      }
      for (const [empId, newerEntry] of newerSharedEmployees) {
        if (newerEntry.withdrawn === true) {
          if (isAlreadyRecoveredInput && carriedLegacyUnscopedWithdrawals.has(empId)) {
            continue
          }
          const { revisionId, sourceRevision, publishedRevisionIds } = extractSharedEmployeeRevisionMeta(newerEntry)
          const withdrawnRevs = [...publishedRevisionIds]
          if (revisionId !== null) withdrawnRevs.push(revisionId)
          const withdrawnDigests = collectRevisionDigests(newerRevisions, withdrawnRevs)
          let maxSrcRev = sourceRevision ?? 0
          if (!isAlreadyRecoveredInput) {
            const backupEntry = backupSharedEmployees.get(empId)
            if (backupEntry !== undefined) {
              const backupMeta = extractSharedEmployeeRevisionMeta(backupEntry)
              const backupRevs = [...backupMeta.publishedRevisionIds]
              if (backupMeta.revisionId !== null) backupRevs.push(backupMeta.revisionId)
              withdrawnRevs.push(...backupRevs)
              withdrawnDigests.push(...collectRevisionDigests(backupRevisions, backupRevs))
              if ((backupMeta.sourceRevision ?? 0) > maxSrcRev) {
                maxSrcRev = backupMeta.sourceRevision ?? 0
              }
            }
          }
          mergeScopedWithdrawalRecord(finalScopedWithdrawals, empId, maxSrcRev, withdrawnRevs, withdrawnDigests)
        }
      }
      // `publishSharedEmployee` appends to `publishedRevisionIds` monotonically unless an admin
      // withdrew the entry (`withdrawn: true`), which resets `publishedRevisionIds` to `[newRevId]`.
      // Scan both verified `shared:` revision history in `newerRevisions` (capturing pre-backup and
      // post-backup revisions withdrawn and later replaced before rollback) and `backupSharedEmployees`
      // so every withdrawn exact publication remains withdrawn across rollback and re-upgrade without
      // affecting unrelated entries or newer authorized replacements.
      if (!isAlreadyRecoveredInput) {
        const activePinsByEmployee = new Map<string, Set<string>>()
        for (const [empId, newerEntry] of newerSharedEmployees) {
          if (newerEntry.withdrawn === true) continue
          const newerMeta = extractSharedEmployeeRevisionMeta(newerEntry)
          const pinSet = new Set<string>(newerMeta.publishedRevisionIds)
          if (newerMeta.revisionId !== null) pinSet.add(newerMeta.revisionId)
          activePinsByEmployee.set(empId, pinSet)
        }
        for (const [revId, rev] of newerRevisions) {
          const verified = extractVerifiedSharedRevisionRecord(revId, rev)
          if (verified === null) continue
          const activePins = activePinsByEmployee.get(verified.employeeId)
          if (activePins !== undefined && activePins.has(verified.revisionId)) continue
          mergeScopedWithdrawalRecord(
            finalScopedWithdrawals,
            verified.employeeId,
            verified.sourceRevision,
            [verified.revisionId],
            [verified.manifestDigest],
          )
        }
        for (const [empId, backupEntry] of backupSharedEmployees) {
          const newerEntry = newerSharedEmployees.get(empId)
          if (newerEntry === undefined || newerEntry.withdrawn === true) continue
          const backupMeta = extractSharedEmployeeRevisionMeta(backupEntry)
          const activePins = activePinsByEmployee.get(empId) ?? new Set<string>()
          const backupCandidateRevs = new Set<string>(backupMeta.publishedRevisionIds)
          if (backupMeta.revisionId !== null) backupCandidateRevs.add(backupMeta.revisionId)
          const strippedRevs: string[] = []
          for (const revId of backupCandidateRevs) {
            if (!activePins.has(revId)) {
              strippedRevs.push(revId)
            }
          }
          if (strippedRevs.length > 0) {
            const strippedDigests = collectRevisionDigests(backupRevisions, strippedRevs)
            mergeScopedWithdrawalRecord(
              finalScopedWithdrawals,
              empId,
              backupMeta.sourceRevision ?? 0,
              strippedRevs,
              strippedDigests,
            )
          }
        }
      }
      // Merge any durable `withdrawn_shared_publications` records persisted in SQLite (`newerDb`
      // and `backupDb`) so historical withdrawn digests survive across arbitrarily many cycles.
      for (const sourceMap of [backupWithdrawnSharedPublications, newerWithdrawnSharedPublications]) {
        for (const [empId, rec] of sourceMap) {
          const revIds = Array.isArray(rec.withdrawnRevisionIds)
            ? rec.withdrawnRevisionIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
            : []
          const digests = Array.isArray(rec.withdrawnManifestDigests)
            ? rec.withdrawnManifestDigests.filter((d): d is string => typeof d === 'string' && SHA256_HEX_RE.test(d))
            : []
          if (revIds.length > 0 || digests.length > 0) {
            mergeScopedWithdrawalRecord(finalScopedWithdrawals, empId, 0, revIds, digests)
          }
        }
      }
      const v5WithdrawnTableTarget = new Map<string, MutableScopedWithdrawal>()
      const { uniqueTombstoneAttribution } = enrichScopedWithdrawalsFromRevisions(
        finalScopedWithdrawals,
        carriedLegacyUnscopedWithdrawals,
        [newerRevisions, backupRevisions],
        [newerSharedEmployees, backupSharedEmployees],
        v5WithdrawnTableTarget,
      )
      for (const [empId, backupEntry] of backupSharedEmployees) {
        const { revisionId, sourceRevision, publishedRevisionIds } = extractSharedEmployeeRevisionMeta(backupEntry)
        const entryDigest = readValidManifestDigestForRevision(backupRevisions, revisionId)
        const currentRevRevoked = revisionId !== null && revokedRevisionSet.has(revisionId)
        if (currentRevRevoked) {
          mergeScopedWithdrawalRecord(
            finalScopedWithdrawals,
            empId,
            sourceRevision ?? 0,
            [revisionId],
            entryDigest !== null ? [entryDigest] : [],
          )
        }
        const scoped = finalScopedWithdrawals.get(empId)
        const legacyUnscoped = carriedLegacyUnscopedWithdrawals.has(empId)
        const shouldWithdraw = isSharedEmployeeEntryWithdrawnByPolicy(
          backupEntry,
          entryDigest,
          scoped,
          legacyUnscoped,
          revokedRevisionSet,
        )
        const filteredPins = publishedRevisionIds.filter((id) => {
          if (legacyUnscoped || revokedRevisionSet.has(id) || (scoped?.withdrawnRevisionIds.has(id) ?? false)) return false
          const pinDigest = readValidManifestDigestForRevision(backupRevisions, id)
          return pinDigest === null || !(scoped?.withdrawnManifestDigests.has(pinDigest) ?? false)
        })
        const pinsChanged = filteredPins.length !== publishedRevisionIds.length
        const nextWithdrawn = backupEntry.withdrawn === true || shouldWithdraw
        if (nextWithdrawn !== (backupEntry.withdrawn === true) || pinsChanged) {
          upsertTableRowIfExists(restoredDb, domainName, 'shared_employees', empId, {
            ...backupEntry,
            withdrawn: nextWithdrawn,
            publishedRevisionIds: filteredPins,
          })
        }
      }
      const withdrawnSharedEmployeeIdSet = new Set<string>([
        ...finalScopedWithdrawals.keys(),
        ...carriedLegacyUnscopedWithdrawals,
      ])
      withdrawnSharedEmployeeIds.push(...withdrawnSharedEmployeeIdSet)
      const legacyBackfilledWithdrawnKeys = new Set<string>()
      if (options.targetSchemaVersion >= CLOUD_DEPLOYMENT_SCHEMA_V5) {
        for (const [empId, rec] of finalScopedWithdrawals) {
          mergeScopedWithdrawalRecord(
            v5WithdrawnTableTarget,
            empId,
            rec.maxWithdrawnSourceRevision,
            rec.withdrawnRevisionIds,
            rec.withdrawnManifestDigests,
          )
        }
        if (isAlreadyRecoveredInput) {
          const ledgerOmittedRestoredSha = sameBackupActiveRollbackLedgers.some(
            ({ ledger }) => ledger.restoredStateSha256 === undefined,
          )
          const legacyDigestOmittedScopedEmpIds = new Set<string>()
          for (const { ledger } of sameBackupActiveRollbackLedgers) {
            for (const rec of ledger.preservedRevocations.withdrawnSharedEmployees ?? []) {
              if (rec.withdrawnManifestDigests === undefined || rec.withdrawnManifestDigests.length === 0) {
                legacyDigestOmittedScopedEmpIds.add(rec.employeeId)
              }
            }
          }
          for (const [empId, rec] of v5WithdrawnTableTarget) {
            if (rec.withdrawnRevisionIds.size === 0 && rec.withdrawnManifestDigests.size === 0) continue
            if (
              ledgerOmittedRestoredSha
              || carriedLegacyUnscopedWithdrawals.has(empId)
              || legacyDigestOmittedScopedEmpIds.has(empId)
            ) {
              legacyBackfilledWithdrawnKeys.add(empId)
            }
          }
        }
        applyWithdrawnSharedPublicationsToDb(
          restoredDb,
          domainName,
          v5WithdrawnTableTarget,
          nowIso,
          newerWithdrawnSharedPublications,
        )
      }

      // Block pre-upgrade publication requests targeting revoked revisions or explicitly rejected on v5.
      for (const [reqKey, backupReq] of backupRequests) {
        const candidateRevId = typeof backupReq.candidateRevisionId === 'string' ? backupReq.candidateRevisionId : null
        const status = typeof backupReq.status === 'string' ? backupReq.status : null
        if (candidateRevId !== null && revokedRevisionSet.has(candidateRevId) && (status === 'pending' || status === 'approved')) {
          const decisionObj = typeof backupReq.decision === 'object' && backupReq.decision !== null && !Array.isArray(backupReq.decision)
            ? backupReq.decision as Record<string, unknown>
            : null
          const activationRequestId = typeof decisionObj?.activationRequestId === 'string' && decisionObj.activationRequestId.length > 0
            ? decisionObj.activationRequestId
            : `rollback-revoked-${reqKey}`
          upsertTableRowIfExists(restoredDb, domainName, 'publication_requests', reqKey, {
            ...backupReq,
            status: 'activation_failed',
            activation: {
              activationRequestId,
              activatedByMemberId: 'system-rollback-recovery',
              activatedAt: nowIso,
              outcome: 'failed',
              error: 'Candidate revision revoked before binary rollback',
              activeRevisionId: null,
              generation: null,
            },
            updatedAt: nowIso,
          })
          continue
        }
        const newerReq = newerRequests.get(reqKey)
        const projectReqForTarget = (rawReq: Record<string, unknown>): Record<string, unknown> => {
          let projected = rawReq
          if (options.targetSchemaVersion < CLOUD_DEPLOYMENT_SCHEMA_V5) {
            projected = stripV5FieldsFromPublicationRequest(projected)
          } else {
            if (options.targetSchemaVersion < CLOUD_DEPLOYMENT_SCHEMA_V6) {
              projected = stripV6FieldsFromPublicationRequest(projected)
            }
            if (!backupHasConnectorDomain) {
              projected = stripConnectorDiffsFromPublicationRequest(projected)
            }
          }
          return projected
        }
        let projectedReq: Record<string, unknown> | undefined
        const carriedReq = carriedPublicationRequestsById.get(reqKey)
        if (
          (status === 'pending' && (newerReq?.status === 'rejected' || newerReq?.status === 'activation_failed'))
          || (status === 'approved' && newerReq?.status === 'activation_failed')
        ) {
          projectedReq = projectReqForTarget(newerReq)
        } else if (status === 'pending' && carriedReq !== undefined) {
          projectedReq = projectReqForTarget(carriedReq)
        } else if (status === 'pending') {
          const authorMemberId = typeof backupReq.authorMemberId === 'string' ? backupReq.authorMemberId : ''
          const reqProject = typeof backupReq.projectCode === 'string' ? backupReq.projectCode : ''
          const fencedSet = authorMemberId.length > 0 ? mergedRevokedMemberProjectFences[authorMemberId] : undefined
          if (effectiveRemovedMemberIds.has(authorMemberId) || (fencedSet !== undefined && fencedSet.has(reqProject))) {
            projectedReq = projectReqForTarget({
              ...backupReq,
              status: 'rejected',
              decision: {
                outcome: 'rejected',
                decidedByMemberId: 'system-rollback-recovery',
                decidedByDisplayName: 'System Rollback Recovery',
                decidedByDeviceId: deterministicUuid(`rollback-pub-device:${reqKey}`),
                decidedBySessionId: deterministicUuid(`rollback-pub-session:${reqKey}`),
                decidedAt: nowIso,
                reason: `Author member '${authorMemberId}' lost project authorization before binary rollback`,
                activationRequestId: null,
                boundManifestDigest: backupReq.manifestDigest,
                boundAudienceDigest: backupReq.requestedAudienceDigest,
                boundAudienceScope: backupReq.audienceScope,
              },
              updatedAt: nowIso,
            })
          }
        }
        if (projectedReq !== undefined) {
          carriedPublicationRequestsById.set(reqKey, projectedReq)
          upsertTableRowIfExists(restoredDb, domainName, 'publication_requests', reqKey, projectedReq)
        }
      }

      // Disable bound routes and delete deployment generations belonging to revoked revisions.
      if (appliedRevokedRevisionIds.length > 0) {
        for (const [routeKey, route] of backupRoutes) {
          if (typeof route.revisionId === 'string' && revokedRevisionSet.has(route.revisionId)) {
            const revokedAt = revokedRevisionTimestamps.get(route.revisionId) ?? nowIso
            upsertTableRowIfExists(restoredDb, domainName, 'feishu_routes', routeKey, {
              ...route,
              enabled: false,
              disabledAt: route.disabledAt ?? revokedAt,
            })
          }
        }
        for (const [genKey, gen] of backupGenerations) {
          const genNum = typeof gen.generation === 'number' ? gen.generation : Number(genKey)
          if (typeof gen.revisionId === 'string' && revokedRevisionSet.has(gen.revisionId)) {
            if (deleteTableRowIfExists(restoredDb, domainName, 'generations', genKey) && Number.isInteger(genNum)) {
              purgedGenerationNumbers.push(genNum)
            }
          } else if (Number.isInteger(genNum)) {
            remainingTenantGenerations.add(genNum)
          }
        }
      } else {
        for (const [genKey, gen] of backupGenerations) {
          const genNum = typeof gen.generation === 'number' ? gen.generation : Number(genKey)
          if (Number.isInteger(genNum)) remainingTenantGenerations.add(genNum)
        }
      }

      // Carry forward monotonic settled static checklist task deliverySends ('sent'/'unknown'/
      // 'suppressed') so TaskAuthority and pinned_deliveries stay aligned across rollback & retry.
      const settledTaskSendStatusByDeliveryKey = new Map<string, 'sent' | 'unknown'>()
      const readTaskDeliverySends = (task: Record<string, unknown>): Record<string, unknown> => (
        typeof task.deliverySends === 'object' && task.deliverySends !== null && !Array.isArray(task.deliverySends)
          ? task.deliverySends as Record<string, unknown>
          : {}
      )
      for (const [taskKey, backupTask] of backupTasks) {
        const backupSends = readTaskDeliverySends(backupTask)
        for (const [dKey, rawSend] of Object.entries(backupSends)) {
          if (typeof rawSend === 'object' && rawSend !== null && !Array.isArray(rawSend)) {
            const st = (rawSend as Record<string, unknown>).status
            if (isSettledDeliveryStatus(st)) {
              settledTaskSendStatusByDeliveryKey.set(dKey, st)
            }
          }
        }
        const nextSends: Record<string, unknown> = { ...backupSends }
        let taskChanged = false
        let nextUpdatedAt = typeof backupTask.updatedAt === 'string' ? backupTask.updatedAt : undefined
        if (!isAlreadyRecoveredInput) {
          const newerTask = newerTasks.get(taskKey)
          if (newerTask !== undefined) {
            const newerSends = readTaskDeliverySends(newerTask)
            const newerUpdatedAt = typeof newerTask.updatedAt === 'string' && newerTask.updatedAt.length > 0
              ? newerTask.updatedAt
              : undefined
            for (const [dKey, rawNewerSend] of Object.entries(newerSends)) {
              if (typeof rawNewerSend !== 'object' || rawNewerSend === null || Array.isArray(rawNewerSend)) continue
              const sendObj = rawNewerSend as Record<string, unknown>
              const newerStatus = sendObj.status
              if (newerStatus !== 'sent' && newerStatus !== 'unknown' && newerStatus !== 'suppressed') continue
              const existingBackupSend = backupSends[dKey]
              const backupStatus = typeof existingBackupSend === 'object' && existingBackupSend !== null && !Array.isArray(existingBackupSend)
                ? (existingBackupSend as Record<string, unknown>).status
                : undefined
              if (backupStatus === 'sent' || backupStatus === 'unknown' || backupStatus === 'suppressed') continue
              const reason = typeof sendObj.reason === 'string' ? sendObj.reason : null
              nextSends[dKey] = { status: newerStatus, reason }
              taskChanged = true
              if (newerUpdatedAt !== undefined) nextUpdatedAt = newerUpdatedAt
              if (isSettledDeliveryStatus(newerStatus)) {
                settledTaskSendStatusByDeliveryKey.set(dKey, newerStatus)
              }
              carriedTaskDeliverySends.push({
                taskKey,
                deliveryKey: dKey,
                status: newerStatus,
                reason,
                ...(newerUpdatedAt !== undefined ? { updatedAt: newerUpdatedAt } : {}),
              })
            }
          }
        } else {
          const priorTaskSends = priorCarriedTaskSendsByTaskKey.get(taskKey)
          if (priorTaskSends !== undefined) {
            for (const dKey of [...priorTaskSends.keys()].sort()) {
              const item = priorTaskSends.get(dKey)
              if (item === undefined) continue
              nextSends[dKey] = { status: item.status, reason: item.reason }
              taskChanged = true
              if (item.updatedAt !== undefined) nextUpdatedAt = item.updatedAt
              if (isSettledDeliveryStatus(item.status)) {
                settledTaskSendStatusByDeliveryKey.set(dKey, item.status)
              }
              carriedTaskDeliverySends.push(item)
            }
          }
        }
        if (taskChanged) {
          upsertTableRowIfExists(restoredDb, TENANT_TASK_DOMAIN_NAME, 'tasks', taskKey, {
            ...backupTask,
            deliverySends: nextSends,
            ...(nextUpdatedAt !== undefined ? { updatedAt: nextUpdatedAt } : {}),
          })
        }
      }

      // Carry forward monotonic settled standing-team task deliverySends (`im_team_execution.tasks`)
      // and two-channel group-to-DM dispatch channel states (`im_group_dm_routing.dispatches`) so
      // both rolled-back v5 and unmodified legacy v4 preserve independent per-channel decisions.
      const restoredTeamDeliveryKeys = new Set<string>()
      for (const [taskKey, backupTeamTask] of backupTeamTasks) {
        if (typeof backupTeamTask.deliveryKey === 'string' && backupTeamTask.deliveryKey.length > 0) {
          restoredTeamDeliveryKeys.add(backupTeamTask.deliveryKey)
        }
        const backupSends = readTaskDeliverySends(backupTeamTask)
        for (const [dKey, rawSend] of Object.entries(backupSends)) {
          restoredTeamDeliveryKeys.add(dKey)
          if (typeof rawSend === 'object' && rawSend !== null && !Array.isArray(rawSend)) {
            const st = (rawSend as Record<string, unknown>).status
            if (isSettledDeliveryStatus(st)) {
              settledTaskSendStatusByDeliveryKey.set(dKey, st)
            }
          }
        }
        if (
          typeof backupTeamTask.deliveryKey === 'string'
          && isSettledDeliveryStatus(backupTeamTask.sendStatus)
          && !settledTaskSendStatusByDeliveryKey.has(backupTeamTask.deliveryKey)
        ) {
          settledTaskSendStatusByDeliveryKey.set(backupTeamTask.deliveryKey, backupTeamTask.sendStatus)
        }
        const nextSends: Record<string, unknown> = { ...backupSends }
        let teamChanged = false
        let nextSendStatus = backupTeamTask.sendStatus
        let nextSendReason = backupTeamTask.sendReason
        let nextUpdatedAt = typeof backupTeamTask.updatedAt === 'string' ? backupTeamTask.updatedAt : undefined
        if (!isAlreadyRecoveredInput) {
          const newerTeamTask = newerTeamTasks.get(taskKey)
          if (newerTeamTask !== undefined) {
            const newerSends = readTaskDeliverySends(newerTeamTask)
            const newerUpdatedAt = typeof newerTeamTask.updatedAt === 'string' && newerTeamTask.updatedAt.length > 0
              ? newerTeamTask.updatedAt
              : undefined
            for (const [dKey, rawNewerSend] of Object.entries(newerSends)) {
              if (typeof rawNewerSend !== 'object' || rawNewerSend === null || Array.isArray(rawNewerSend)) continue
              const sendObj = rawNewerSend as Record<string, unknown>
              const newerStatus = sendObj.status
              if (newerStatus !== 'sent' && newerStatus !== 'unknown' && newerStatus !== 'suppressed') continue
              const existingBackupSend = backupSends[dKey]
              const backupStatus = typeof existingBackupSend === 'object' && existingBackupSend !== null && !Array.isArray(existingBackupSend)
                ? (existingBackupSend as Record<string, unknown>).status
                : undefined
              if (backupStatus === 'sent' || backupStatus === 'unknown' || backupStatus === 'suppressed') continue
              const reason = typeof sendObj.reason === 'string' ? sendObj.reason : null
              nextSends[dKey] = { status: newerStatus, reason }
              restoredTeamDeliveryKeys.add(dKey)
              teamChanged = true
              if (dKey === backupTeamTask.deliveryKey) {
                nextSendStatus = newerStatus
                nextSendReason = reason
              }
              if (newerUpdatedAt !== undefined) nextUpdatedAt = newerUpdatedAt
              if (isSettledDeliveryStatus(newerStatus)) {
                settledTaskSendStatusByDeliveryKey.set(dKey, newerStatus)
              }
              carriedTeamDeliverySends.push({
                taskKey,
                deliveryKey: dKey,
                status: newerStatus,
                reason,
                ...(newerUpdatedAt !== undefined ? { updatedAt: newerUpdatedAt } : {}),
              })
            }
          }
        } else {
          const priorTeamSends = priorCarriedTeamSendsByTaskKey.get(taskKey)
          if (priorTeamSends !== undefined) {
            for (const dKey of [...priorTeamSends.keys()].sort()) {
              const item = priorTeamSends.get(dKey)
              if (item === undefined || item.fullRecord !== undefined) continue
              nextSends[dKey] = { status: item.status, reason: item.reason }
              restoredTeamDeliveryKeys.add(dKey)
              teamChanged = true
              if (dKey === backupTeamTask.deliveryKey) {
                nextSendStatus = item.status
                nextSendReason = item.reason
              }
              if (item.updatedAt !== undefined) nextUpdatedAt = item.updatedAt
              if (isSettledDeliveryStatus(item.status)) {
                settledTaskSendStatusByDeliveryKey.set(dKey, item.status)
              }
              carriedTeamDeliverySends.push(item)
            }
          }
        }
        if (teamChanged) {
          upsertTableRowIfExists(restoredDb, TEAM_EXECUTION_DOMAIN_NAME, 'tasks', taskKey, {
            ...backupTeamTask,
            deliverySends: nextSends,
            ...(nextSendStatus !== undefined ? { sendStatus: nextSendStatus } : {}),
            ...(nextSendReason !== undefined ? { sendReason: nextSendReason } : {}),
            ...(nextUpdatedAt !== undefined ? { updatedAt: nextUpdatedAt } : {}),
          })
        }
      }
      if (tableExists(restoredDb, TEAM_EXECUTION_DOMAIN_NAME, 'tasks')) {
        const isTerminalTeamStatus = (value: unknown): value is 'sent' | 'unknown' | 'suppressed' => (
          value === 'sent' || value === 'unknown' || value === 'suppressed'
        )
        if (!isAlreadyRecoveredInput) {
          for (const [taskKey, newerTeamTask] of newerTeamTasks) {
            if (backupTeamTasks.has(taskKey)) continue
            const newerSends = readTaskDeliverySends(newerTeamTask)
            let settledKey: string | null = null
            let settledStatus: 'sent' | 'unknown' | 'suppressed' | null = null
            let settledReason: string | null = null
            for (const [dKey, rawSend] of Object.entries(newerSends)) {
              if (typeof rawSend !== 'object' || rawSend === null || Array.isArray(rawSend)) continue
              const sendObj = rawSend as Record<string, unknown>
              if (isTerminalTeamStatus(sendObj.status)) {
                settledKey = dKey
                settledStatus = sendObj.status
                settledReason = typeof sendObj.reason === 'string' ? sendObj.reason : null
                if (isSettledDeliveryStatus(sendObj.status)) {
                  settledTaskSendStatusByDeliveryKey.set(dKey, sendObj.status)
                }
              }
            }
            if (
              settledStatus === null
              && typeof newerTeamTask.deliveryKey === 'string'
              && newerTeamTask.deliveryKey.length > 0
              && isTerminalTeamStatus(newerTeamTask.sendStatus)
            ) {
              settledKey = newerTeamTask.deliveryKey
              settledStatus = newerTeamTask.sendStatus
              settledReason = typeof newerTeamTask.sendReason === 'string' ? newerTeamTask.sendReason : null
              if (isSettledDeliveryStatus(newerTeamTask.sendStatus)) {
                settledTaskSendStatusByDeliveryKey.set(newerTeamTask.deliveryKey, newerTeamTask.sendStatus)
              }
            }
            if (settledKey === null || settledStatus === null) continue
            upsertTableRowIfExists(restoredDb, TEAM_EXECUTION_DOMAIN_NAME, 'tasks', taskKey, newerTeamTask)
            if (typeof newerTeamTask.deliveryKey === 'string' && newerTeamTask.deliveryKey.length > 0) {
              restoredTeamDeliveryKeys.add(newerTeamTask.deliveryKey)
            }
            for (const dKey of Object.keys(newerSends)) restoredTeamDeliveryKeys.add(dKey)
            restoredTeamDeliveryKeys.add(settledKey)
            const newerUpdatedAt = typeof newerTeamTask.updatedAt === 'string' && newerTeamTask.updatedAt.length > 0
              ? newerTeamTask.updatedAt
              : undefined
            carriedTeamDeliverySends.push({
              taskKey,
              deliveryKey: settledKey,
              status: settledStatus,
              reason: settledReason,
              ...(newerUpdatedAt !== undefined ? { updatedAt: newerUpdatedAt } : {}),
              fullRecord: newerTeamTask,
            })
          }
        } else {
          for (const taskKey of [...priorCarriedTeamSendsByTaskKey.keys()].sort()) {
            if (backupTeamTasks.has(taskKey)) continue
            const mapForTask = priorCarriedTeamSendsByTaskKey.get(taskKey)
            if (mapForTask === undefined) continue
            for (const dKey of [...mapForTask.keys()].sort()) {
              const item = mapForTask.get(dKey)
              if (item === undefined || item.fullRecord === undefined) continue
              upsertTableRowIfExists(restoredDb, TEAM_EXECUTION_DOMAIN_NAME, 'tasks', taskKey, item.fullRecord)
              if (typeof item.fullRecord.deliveryKey === 'string' && item.fullRecord.deliveryKey.length > 0) {
                restoredTeamDeliveryKeys.add(item.fullRecord.deliveryKey)
              }
              for (const k of Object.keys(readTaskDeliverySends(item.fullRecord))) {
                restoredTeamDeliveryKeys.add(k)
              }
              restoredTeamDeliveryKeys.add(item.deliveryKey)
              if (isSettledDeliveryStatus(item.status)) {
                settledTaskSendStatusByDeliveryKey.set(item.deliveryKey, item.status)
              }
              carriedTeamDeliverySends.push(item)
            }
          }
        }
      }

      const restoredGroupDmKeys = new Set<string>()
      const settledGroupDmResultByKey = new Map<string, 'sent' | 'unknown'>()
      const settledGroupDmNoticeByKey = new Map<string, 'sent' | 'unknown'>()
      const isTerminalGroupDmStatus = (value: unknown): value is 'sent' | 'unknown' | 'suppressed' => (
        value === 'sent' || value === 'unknown' || value === 'suppressed'
      )
      const isValidGroupDmStatus = (value: unknown): value is 'none' | 'pending' | 'sent' | 'unknown' | 'suppressed' => (
        value === 'none' || value === 'pending' || value === 'sent' || value === 'unknown' || value === 'suppressed'
      )
      for (const [dKey, backupDispatch] of backupGroupDmDispatches) {
        restoredGroupDmKeys.add(dKey)
        if (isSettledDeliveryStatus(backupDispatch.dmSendStatus)) {
          settledGroupDmResultByKey.set(dKey, backupDispatch.dmSendStatus)
        }
        if (isSettledDeliveryStatus(backupDispatch.groupNoticeStatus)) {
          settledGroupDmNoticeByKey.set(dKey, backupDispatch.groupNoticeStatus)
        }
        let nextDmStatus = backupDispatch.dmSendStatus
        let nextDmMsgId = backupDispatch.dmMessageId
        let nextNoticeStatus = backupDispatch.groupNoticeStatus
        let nextNoticeMsgId = backupDispatch.groupNoticeMessageId
        let nextReason = backupDispatch.reason
        let nextUpdatedAt = typeof backupDispatch.updatedAt === 'string' ? backupDispatch.updatedAt : undefined
        let dispatchChanged = false
        if (!isAlreadyRecoveredInput) {
          const newerDispatch = newerGroupDmDispatches.get(dKey)
          if (newerDispatch !== undefined) {
            if (!isTerminalGroupDmStatus(backupDispatch.dmSendStatus) && isTerminalGroupDmStatus(newerDispatch.dmSendStatus)) {
              nextDmStatus = newerDispatch.dmSendStatus
              if (typeof newerDispatch.dmMessageId === 'string' || newerDispatch.dmMessageId === null) {
                nextDmMsgId = newerDispatch.dmMessageId
              }
              dispatchChanged = true
            }
            if (!isTerminalGroupDmStatus(backupDispatch.groupNoticeStatus) && isTerminalGroupDmStatus(newerDispatch.groupNoticeStatus)) {
              nextNoticeStatus = newerDispatch.groupNoticeStatus
              if (typeof newerDispatch.groupNoticeMessageId === 'string' || newerDispatch.groupNoticeMessageId === null) {
                nextNoticeMsgId = newerDispatch.groupNoticeMessageId
              }
              dispatchChanged = true
            }
            if (dispatchChanged) {
              if (typeof newerDispatch.reason === 'string' || newerDispatch.reason === null) {
                nextReason = newerDispatch.reason
              }
              if (typeof newerDispatch.updatedAt === 'string' && newerDispatch.updatedAt.length > 0) {
                nextUpdatedAt = newerDispatch.updatedAt
              }
            }
          }
        } else {
          const priorItem = priorCarriedGroupDmByKey.get(dKey)
          if (priorItem !== undefined && priorItem.fullRecord === undefined) {
            nextDmStatus = priorItem.dmSendStatus
            if (priorItem.dmMessageId !== undefined) nextDmMsgId = priorItem.dmMessageId
            nextNoticeStatus = priorItem.groupNoticeStatus
            if (priorItem.groupNoticeMessageId !== undefined) nextNoticeMsgId = priorItem.groupNoticeMessageId
            if (priorItem.reason !== undefined) nextReason = priorItem.reason
            if (priorItem.updatedAt !== undefined) nextUpdatedAt = priorItem.updatedAt
            dispatchChanged = true
          }
        }
        if (dispatchChanged && isValidGroupDmStatus(nextDmStatus) && isValidGroupDmStatus(nextNoticeStatus)) {
          if (isSettledDeliveryStatus(nextDmStatus)) settledGroupDmResultByKey.set(dKey, nextDmStatus)
          if (isSettledDeliveryStatus(nextNoticeStatus)) settledGroupDmNoticeByKey.set(dKey, nextNoticeStatus)
          upsertTableRowIfExists(restoredDb, GROUP_DM_DOMAIN_NAME, 'dispatches', dKey, {
            ...backupDispatch,
            dmSendStatus: nextDmStatus,
            ...(nextDmMsgId !== undefined ? { dmMessageId: nextDmMsgId } : {}),
            groupNoticeStatus: nextNoticeStatus,
            ...(nextNoticeMsgId !== undefined ? { groupNoticeMessageId: nextNoticeMsgId } : {}),
            ...(nextReason !== undefined ? { reason: nextReason } : {}),
            ...(nextUpdatedAt !== undefined ? { updatedAt: nextUpdatedAt } : {}),
          })
          carriedGroupDmDispatches.push({
            deliveryKey: dKey,
            dmSendStatus: nextDmStatus,
            ...(typeof nextDmMsgId === 'string' || nextDmMsgId === null ? { dmMessageId: nextDmMsgId } : {}),
            groupNoticeStatus: nextNoticeStatus,
            ...(typeof nextNoticeMsgId === 'string' || nextNoticeMsgId === null ? { groupNoticeMessageId: nextNoticeMsgId } : {}),
            ...(typeof nextReason === 'string' || nextReason === null ? { reason: nextReason } : {}),
            ...(nextUpdatedAt !== undefined ? { updatedAt: nextUpdatedAt } : {}),
          })
        }
      }
      if (tableExists(restoredDb, GROUP_DM_DOMAIN_NAME, 'dispatches')) {
        if (!isAlreadyRecoveredInput) {
          for (const [dKey, newerDispatch] of newerGroupDmDispatches) {
            if (backupGroupDmDispatches.has(dKey)) continue
            if (!isValidGroupDmStatus(newerDispatch.dmSendStatus) || !isValidGroupDmStatus(newerDispatch.groupNoticeStatus)) continue
            if (!isTerminalGroupDmStatus(newerDispatch.dmSendStatus) && !isTerminalGroupDmStatus(newerDispatch.groupNoticeStatus)) continue
            upsertTableRowIfExists(restoredDb, GROUP_DM_DOMAIN_NAME, 'dispatches', dKey, newerDispatch)
            restoredGroupDmKeys.add(dKey)
            if (isSettledDeliveryStatus(newerDispatch.dmSendStatus)) {
              settledGroupDmResultByKey.set(dKey, newerDispatch.dmSendStatus)
            }
            if (isSettledDeliveryStatus(newerDispatch.groupNoticeStatus)) {
              settledGroupDmNoticeByKey.set(dKey, newerDispatch.groupNoticeStatus)
            }
            carriedGroupDmDispatches.push({
              deliveryKey: dKey,
              dmSendStatus: newerDispatch.dmSendStatus,
              ...(typeof newerDispatch.dmMessageId === 'string' || newerDispatch.dmMessageId === null ? { dmMessageId: newerDispatch.dmMessageId } : {}),
              groupNoticeStatus: newerDispatch.groupNoticeStatus,
              ...(typeof newerDispatch.groupNoticeMessageId === 'string' || newerDispatch.groupNoticeMessageId === null ? { groupNoticeMessageId: newerDispatch.groupNoticeMessageId } : {}),
              ...(typeof newerDispatch.reason === 'string' || newerDispatch.reason === null ? { reason: newerDispatch.reason } : {}),
              ...(typeof newerDispatch.updatedAt === 'string' && newerDispatch.updatedAt.length > 0 ? { updatedAt: newerDispatch.updatedAt } : {}),
              fullRecord: newerDispatch,
            })
          }
        } else {
          for (const dKey of [...priorCarriedGroupDmByKey.keys()].sort()) {
            const item = priorCarriedGroupDmByKey.get(dKey)
            if (item === undefined || item.fullRecord === undefined || backupGroupDmDispatches.has(dKey)) continue
            upsertTableRowIfExists(restoredDb, GROUP_DM_DOMAIN_NAME, 'dispatches', dKey, item.fullRecord)
            restoredGroupDmKeys.add(dKey)
            if (isSettledDeliveryStatus(item.dmSendStatus)) settledGroupDmResultByKey.set(dKey, item.dmSendStatus)
            if (isSettledDeliveryStatus(item.groupNoticeStatus)) settledGroupDmNoticeByKey.set(dKey, item.groupNoticeStatus)
            carriedGroupDmDispatches.push(item)
          }
        }
      }

      // Suppress pre-upgrade queued/outbox pinned deliveries belonging to revoked revisions so
      // authorizePublishedResult returns decision='deny' for both private DM and group paths,
      // carry forward monotonic settled ('sent'/'unknown') delivery outcomes plus same-schema web
      // capability suppression & audit settlement, and carry forward post-backup pinned deliveries
      // so neither unmodified legacy v4 nor rolled-back v5 can fail open on stale outbox rows.
      const backupRev0ForGuard = backupRevisions.get('rev-0')
      const activeRevIdForGuardCheck = typeof backupActiveCurrent?.activeRevisionId === 'string'
        ? backupActiveCurrent.activeRevisionId
        : null
      const rev0HasExecutableManifest = (activeRevIdForGuardCheck !== null && revokedRevisionSet.has(activeRevIdForGuardCheck))
        || (backupRev0ForGuard !== undefined && backupRev0ForGuard.manifest !== null && backupRev0ForGuard.manifest !== undefined)
      let needsRev0SettlementGuard = false
      let needsRev0PartialAllowGuard = false
      const neededRev0PartialGroupGuards = new Map<string, Rev0PartialGroupGuardSpec>()
      const suppressedAuditDeliveryKeys = new Set<string>()
      const allWebAuditDeliveryKeys = new Set<string>()
      for (const auditRow of newerWebAudit.values()) {
        if (typeof auditRow.deliveryKey === 'string') {
          allWebAuditDeliveryKeys.add(auditRow.deliveryKey)
          if (auditRow.outcome === 'suppressed_after_revocation' || auditRow.settlementStatus === 'suppressed') {
            suppressedAuditDeliveryKeys.add(auditRow.deliveryKey)
          }
        }
      }
      for (const [deliveryKey, pin] of backupDeliveries) {
        if (typeof pin.revisionId === 'string' && revokedRevisionSet.has(pin.revisionId)) {
          const updatedPin: Record<string, unknown> = {
            ...pin,
            snapshotVersion: REVOKED_TOMBSTONE_SNAPSHOT_VERSION,
            snapshotPath: REVOKED_TOMBSTONE_SNAPSHOT_PATH,
            groupReadable: false,
            routeId: null,
            boundGroupChatId: null,
            recipientPolicy: 'dm_only',
            boundRoute: null,
          }
          if (options.targetSchemaVersion < CLOUD_DEPLOYMENT_SCHEMA_V5) {
            delete updatedPin.audienceScope
            delete updatedPin.resultMessageId
            delete updatedPin.resultDestination
            delete updatedPin.webCapabilityRevoked
          }
          if (options.targetSchemaVersion < CLOUD_DEPLOYMENT_SCHEMA_V6) {
            stripV6FieldsFromPinnedDelivery(updatedPin)
          }
          upsertTableRowIfExists(restoredDb, domainName, 'pinned_deliveries', deliveryKey, updatedPin)
          suppressedPinnedDeliveryKeys.push(deliveryKey)

          const receipt = backupReceipts.get(deliveryKey)
          if (receipt !== undefined && pin.resultDeliveryStatus !== 'sent' && tableExists(restoredDb, TENANT_RECEIPT_DOMAIN_NAME, 'receipts')) {
            // Removing the unsettled receipt prevents legacy v4 handleGetDelivery from re-reading
            // and serving the pre-revocation JSONL session turn text while pinned_deliveries keeps
            // both authorizeResult (deny) and submitDelivery (admission rejected) fail-closed.
            deleteTableRowIfExists(restoredDb, TENANT_RECEIPT_DOMAIN_NAME, 'receipts', deliveryKey)
          }
          continue
        }

        const backupResultStatus = pin.resultDeliveryStatus
        const backupGroupStatus = pin.groupNoticeStatus
        const backupWebRevoked = pin.webCapabilityRevoked === true
        let nextResultStatus = backupResultStatus
        let nextGroupStatus = backupGroupStatus
        let nextWebRevoked = backupWebRevoked
        let nextResultMessageId: string | null | undefined
        let nextResultDestination: string | null | undefined
        let nextReceiptOverride: Record<string, unknown> | null | undefined
        const newerPin = newerDeliveries.get(deliveryKey)
        if (!isAlreadyRecoveredInput) {
          if (backupResultStatus === 'pending' && isSettledDeliveryStatus(newerPin?.resultDeliveryStatus)) {
            nextResultStatus = newerPin.resultDeliveryStatus
          } else if (backupResultStatus === 'pending') {
            const taskSettled = settledTaskSendStatusByDeliveryKey.get(deliveryKey)
              ?? settledGroupDmResultByKey.get(deliveryKey)
            if (taskSettled !== undefined) {
              nextResultStatus = taskSettled
            }
          }
          if (backupGroupStatus === 'pending' && isSettledDeliveryStatus(newerPin?.groupNoticeStatus)) {
            nextGroupStatus = newerPin.groupNoticeStatus
          } else if (backupGroupStatus === 'pending') {
            const noticeSettled = settledGroupDmNoticeByKey.get(deliveryKey)
            if (noticeSettled !== undefined) {
              nextGroupStatus = noticeSettled
            }
          }
          const newerPinWebSuppressed = newerPin?.webCapabilityRevoked === true
            || newerPin?.projectCapabilityRevoked === true
            || suppressedAuditDeliveryKeys.has(deliveryKey)
          if (
            options.targetSchemaVersion >= CLOUD_DEPLOYMENT_SCHEMA_V5
            && !backupWebRevoked
            && newerPinWebSuppressed
          ) {
            nextWebRevoked = true
          } else if (
            options.targetSchemaVersion < CLOUD_DEPLOYMENT_SCHEMA_V5
            && newerPinWebSuppressed
          ) {
            if (nextResultStatus !== 'sent') nextResultStatus = 'unknown'
            if (nextGroupStatus !== 'sent') nextGroupStatus = 'unknown'
          }
          if (options.targetSchemaVersion >= CLOUD_DEPLOYMENT_SCHEMA_V5 && newerPin !== undefined) {
            if (typeof newerPin.resultMessageId === 'string' || newerPin.resultMessageId === null) {
              nextResultMessageId = newerPin.resultMessageId
            }
            if (typeof newerPin.resultDestination === 'string' || newerPin.resultDestination === null) {
              nextResultDestination = newerPin.resultDestination
            }
          }
          const newerReceipt = newerReceipts.get(deliveryKey)
          const deliveryChanged = nextResultStatus !== backupResultStatus
            || nextGroupStatus !== backupGroupStatus
            || nextWebRevoked !== backupWebRevoked
          if (newerReceipt !== undefined && deliveryChanged) {
            if (nextWebRevoked && nextResultStatus !== 'sent') {
              if (newerReceipt.status === 'failed') {
                nextReceiptOverride = newerReceipt
              }
            } else {
              nextReceiptOverride = newerReceipt
            }
          }
        } else {
          const priorCarried = priorCarriedSettledByKey.get(deliveryKey)
          if (priorCarried !== undefined) {
            nextResultStatus = priorCarried.resultDeliveryStatus
            nextGroupStatus = priorCarried.groupNoticeStatus
            if (options.targetSchemaVersion >= CLOUD_DEPLOYMENT_SCHEMA_V5 && priorCarried.webCapabilityRevoked === true) {
              nextWebRevoked = true
            }
            nextResultMessageId = priorCarried.resultMessageId
            nextResultDestination = priorCarried.resultDestination
            nextReceiptOverride = priorCarried.carriedReceipt
          }
        }
        const v4Rev0GuardId = options.targetSchemaVersion < CLOUD_DEPLOYMENT_SCHEMA_V5 && pin.revisionId === 'rev-0'
          ? selectV4Rev0GuardRevisionId({
            deliveryKey,
            resultDeliveryStatus: nextResultStatus,
            groupNoticeStatus: nextGroupStatus,
            mustBlockOnV4: false,
            ownedByNativeV4StaticRouter: restoredGroupDmKeys.has(deliveryKey) || restoredTeamDeliveryKeys.has(deliveryKey),
            rev0HasExecutableManifest,
          })
          : null
        if (
          nextResultStatus !== backupResultStatus
          || nextGroupStatus !== backupGroupStatus
          || nextWebRevoked !== backupWebRevoked
          || v4Rev0GuardId !== null
        ) {
          const settledPin: Record<string, unknown> = {
            ...pin,
            resultDeliveryStatus: nextResultStatus,
            groupNoticeStatus: nextGroupStatus,
          }
          if (v4Rev0GuardId !== null) {
            settledPin.revisionId = v4Rev0GuardId
            settledPin.snapshotVersion = REVOKED_TOMBSTONE_SNAPSHOT_VERSION
            settledPin.snapshotPath = REVOKED_TOMBSTONE_SNAPSHOT_PATH
            if (v4Rev0GuardId === REV0_PARTIAL_ALLOW_GUARD_REV_ID) {
              needsRev0PartialAllowGuard = true
            } else if (isRev0PartialGroupGuardRevisionId(v4Rev0GuardId)) {
              const binding = extractFeishuGroupDeliveryBinding(deliveryKey)
              const spec = buildRev0PartialGroupGuardSpec(deliveryKey, settledPin, v4Rev0GuardId)
              if (binding !== null && spec !== null) {
                if (
                  (settledPin.boundGroupChatId === null || settledPin.boundGroupChatId === undefined)
                  && (settledPin.boundRoute === null || settledPin.boundRoute === undefined)
                  && (settledPin.routeId === null || settledPin.routeId === undefined)
                ) {
                  settledPin.boundGroupChatId = binding.chatId
                }
                neededRev0PartialGroupGuards.set(spec.revisionId, spec)
              } else {
                settledPin.revisionId = REV0_SETTLEMENT_GUARD_REV_ID
                needsRev0SettlementGuard = true
              }
            } else {
              needsRev0SettlementGuard = true
            }
          }
          if (options.targetSchemaVersion >= CLOUD_DEPLOYMENT_SCHEMA_V5) {
            if (nextWebRevoked) settledPin.webCapabilityRevoked = true
            if (nextResultMessageId !== undefined) settledPin.resultMessageId = nextResultMessageId
            if (nextResultDestination !== undefined) settledPin.resultDestination = nextResultDestination
          } else {
            delete settledPin.audienceScope
            delete settledPin.resultMessageId
            delete settledPin.resultDestination
            delete settledPin.webCapabilityRevoked
          }
          if (options.targetSchemaVersion < CLOUD_DEPLOYMENT_SCHEMA_V6) {
            stripV6FieldsFromPinnedDelivery(settledPin)
          }
          upsertTableRowIfExists(restoredDb, domainName, 'pinned_deliveries', deliveryKey, settledPin)
          if (nextWebRevoked && !suppressedPinnedDeliveryKeys.includes(deliveryKey)) {
            suppressedPinnedDeliveryKeys.push(deliveryKey)
          }
          if (
            (nextResultStatus === 'pending' || nextResultStatus === 'sent' || nextResultStatus === 'unknown')
            && (nextGroupStatus === 'pending' || nextGroupStatus === 'sent' || nextGroupStatus === 'unknown')
          ) {
            carriedSettledDeliveries.push({
              deliveryKey,
              resultDeliveryStatus: nextResultStatus,
              groupNoticeStatus: nextGroupStatus,
              ...(nextWebRevoked ? { webCapabilityRevoked: true } : {}),
              ...(nextResultMessageId !== undefined ? { resultMessageId: nextResultMessageId } : {}),
              ...(nextResultDestination !== undefined ? { resultDestination: nextResultDestination } : {}),
              ...(nextReceiptOverride !== undefined ? { carriedReceipt: nextReceiptOverride } : {}),
            })
          }
          if (tableExists(restoredDb, TENANT_RECEIPT_DOMAIN_NAME, 'receipts')) {
            if (nextReceiptOverride === null) {
              deleteTableRowIfExists(restoredDb, TENANT_RECEIPT_DOMAIN_NAME, 'receipts', deliveryKey)
            } else if (nextReceiptOverride !== undefined) {
              upsertTableRowIfExists(restoredDb, TENANT_RECEIPT_DOMAIN_NAME, 'receipts', deliveryKey, nextReceiptOverride)
            }
          }
        }
      }

      // Carry forward post-backup pinned_deliveries (admitted after the backup was taken) so
      // rolled-back v5 and unmodified legacy v4 never drop durable denial/terminal outbox state
      // and fall open to allow when ingress retries authorize_result.
      const postBackupEntriesToApply = new Map<string, CarriedPostBackupDeliveryRecord>()
      if (!isAlreadyRecoveredInput) {
        for (const [deliveryKey, newerPin] of newerDeliveries) {
          if (backupDeliveries.has(deliveryKey)) continue
          const pinRevId = typeof newerPin.revisionId === 'string' ? newerPin.revisionId : null
          const pinRevoked = pinRevId !== null && revokedRevisionSet.has(pinRevId)
          const pinFromPostBackupRev = pinRevId !== null && !backupRevisions.has(pinRevId)
          const pinWebRevoked = newerPin.webCapabilityRevoked === true
            || newerPin.projectCapabilityRevoked === true
            || suppressedAuditDeliveryKeys.has(deliveryKey)
          const pinHasWebAudit = allWebAuditDeliveryKeys.has(deliveryKey)
          const pinResultSettled = isSettledDeliveryStatus(newerPin.resultDeliveryStatus)
          const pinGroupSettled = isSettledDeliveryStatus(newerPin.groupNoticeStatus)
          const newerReceipt = newerReceipts.get(deliveryKey)
          const carriedPin: Record<string, unknown> = { ...newerPin }
          if (options.targetSchemaVersion < CLOUD_DEPLOYMENT_SCHEMA_V6) {
            stripV6FieldsFromPinnedDelivery(carriedPin)
          }
          let suppressed = false
          let carriedReceipt: Record<string, unknown> | undefined
          if (options.targetSchemaVersion >= CLOUD_DEPLOYMENT_SCHEMA_V5) {
            if (pinWebRevoked) {
              carriedPin.webCapabilityRevoked = true
              suppressed = true
            }
            if (pinRevoked || pinFromPostBackupRev) {
              carriedPin.snapshotVersion = REVOKED_TOMBSTONE_SNAPSHOT_VERSION
              carriedPin.snapshotPath = REVOKED_TOMBSTONE_SNAPSHOT_PATH
              carriedPin.groupReadable = false
              carriedPin.routeId = null
              carriedPin.boundGroupChatId = null
              carriedPin.recipientPolicy = 'dm_only'
              carriedPin.boundRoute = null
              if (pinRevoked) suppressed = true
            }
            if (newerReceipt !== undefined && (newerReceipt.status === 'failed' || pinResultSettled || pinGroupSettled)) {
              carriedReceipt = newerReceipt
            }
          } else {
            delete carriedPin.audienceScope
            delete carriedPin.resultMessageId
            delete carriedPin.resultDestination
            delete carriedPin.webCapabilityRevoked
            const mustBlockOnV4 = pinRevoked || pinFromPostBackupRev || pinWebRevoked || pinHasWebAudit
            if (mustBlockOnV4) {
              carriedPin.snapshotVersion = REVOKED_TOMBSTONE_SNAPSHOT_VERSION
              carriedPin.snapshotPath = REVOKED_TOMBSTONE_SNAPSHOT_PATH
              carriedPin.groupReadable = false
              carriedPin.routeId = null
              carriedPin.boundGroupChatId = null
              carriedPin.recipientPolicy = 'dm_only'
              carriedPin.boundRoute = null
              carriedPin.resultDeliveryStatus = carriedPin.resultDeliveryStatus === 'sent' ? 'sent' : 'unknown'
              carriedPin.groupNoticeStatus = carriedPin.groupNoticeStatus === 'sent' ? 'sent' : 'unknown'
              suppressed = true
            }
            if (carriedPin.revisionId === 'rev-0') {
              const postV4GuardId = selectV4Rev0GuardRevisionId({
                deliveryKey,
                resultDeliveryStatus: carriedPin.resultDeliveryStatus,
                groupNoticeStatus: carriedPin.groupNoticeStatus,
                mustBlockOnV4,
                ownedByNativeV4StaticRouter: restoredGroupDmKeys.has(deliveryKey) || restoredTeamDeliveryKeys.has(deliveryKey),
                rev0HasExecutableManifest,
              })
              if (postV4GuardId !== null) {
                carriedPin.revisionId = postV4GuardId
                carriedPin.snapshotVersion = REVOKED_TOMBSTONE_SNAPSHOT_VERSION
                carriedPin.snapshotPath = REVOKED_TOMBSTONE_SNAPSHOT_PATH
                if (isRev0PartialGroupGuardRevisionId(postV4GuardId)) {
                  const binding = extractFeishuGroupDeliveryBinding(deliveryKey)
                  if (
                    binding !== null
                    && (carriedPin.boundGroupChatId === null || carriedPin.boundGroupChatId === undefined)
                    && (carriedPin.boundRoute === null || carriedPin.boundRoute === undefined)
                    && (carriedPin.routeId === null || carriedPin.routeId === undefined)
                  ) {
                    carriedPin.boundGroupChatId = binding.chatId
                  } else if (binding === null) {
                    carriedPin.revisionId = REV0_SETTLEMENT_GUARD_REV_ID
                  }
                }
              }
            }
          }
          postBackupEntriesToApply.set(deliveryKey, {
            deliveryKey,
            pin: carriedPin,
            ...(suppressed ? { suppressed: true } : {}),
            ...(carriedReceipt !== undefined ? { carriedReceipt } : {}),
          })
        }
      } else {
        for (const [deliveryKey, item] of priorCarriedPostBackupByKey) {
          postBackupEntriesToApply.set(deliveryKey, item)
        }
      }
      for (const deliveryKey of [...postBackupEntriesToApply.keys()].sort()) {
        const entry = postBackupEntriesToApply.get(deliveryKey)
        if (entry === undefined) continue
        if (options.targetSchemaVersion < CLOUD_DEPLOYMENT_SCHEMA_V5) {
          if (entry.pin.revisionId === REV0_SETTLEMENT_GUARD_REV_ID) {
            needsRev0SettlementGuard = true
          } else if (entry.pin.revisionId === REV0_PARTIAL_ALLOW_GUARD_REV_ID) {
            needsRev0PartialAllowGuard = true
          } else if (typeof entry.pin.revisionId === 'string' && isRev0PartialGroupGuardRevisionId(entry.pin.revisionId)) {
            const spec = buildRev0PartialGroupGuardSpec(deliveryKey, entry.pin, entry.pin.revisionId)
            if (spec !== null) {
              neededRev0PartialGroupGuards.set(spec.revisionId, spec)
            } else {
              needsRev0SettlementGuard = true
            }
          }
        }
        upsertTableRowIfExists(restoredDb, domainName, 'pinned_deliveries', deliveryKey, entry.pin)
        if (entry.suppressed === true && !suppressedPinnedDeliveryKeys.includes(deliveryKey)) {
          suppressedPinnedDeliveryKeys.push(deliveryKey)
        }
        if (entry.carriedReceipt !== undefined && tableExists(restoredDb, TENANT_RECEIPT_DOMAIN_NAME, 'receipts')) {
          if (entry.carriedReceipt === null) {
            deleteTableRowIfExists(restoredDb, TENANT_RECEIPT_DOMAIN_NAME, 'receipts', deliveryKey)
          } else {
            upsertTableRowIfExists(restoredDb, TENANT_RECEIPT_DOMAIN_NAME, 'receipts', deliveryKey, entry.carriedReceipt)
          }
        }
        carriedPostBackupDeliveries.push(entry)
      }

      // On same-schema v5+ binary rollback, project acknowledged capability disables, disable-op
      // idempotency keys, monotonic authorizationSeq, and all web_dispatch_audit rows directly into
      // the restored database so both pre-backup and post-backup delivery audit state persists.
      if (options.targetSchemaVersion >= CLOUD_DEPLOYMENT_SCHEMA_V5) {
        applyCapabilityAuthorizationsToDb(
          restoredDb,
          domainName,
          highestAuthorizationSeq,
          capabilityDisables,
          preservedCapabilityDisableOps,
          nowIso,
        )
        if (options.targetSchemaVersion >= CLOUD_DEPLOYMENT_SCHEMA_V6) {
          applyV6RevocationsToDb(restoredDb, domainName, {
            highestMembershipAuthSeq,
            projectCapabilityDisables,
            projectCapabilityDisableOps: preservedProjectCapabilityDisableOps,
            revokedMemberSequences: mergedRevokedMemberSequences,
            revokedMemberProjectFences: revokedMemberProjectFencesRecord,
            removedMemberIds: [...effectiveRemovedMemberIds].sort(),
            carriedRemovedMembers: [...carriedRemovedMembersById.entries()]
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([key, record]) => ({ key, record })),
            ledgerRecordedAt: nowIso,
            revokedProjectManagerKeys,
            nowIso,
          })
        }
        const auditToCarry = new Map<string, Record<string, unknown>>()
        if (!isAlreadyRecoveredInput) {
          for (const [auditKey, auditRow] of newerWebAudit) {
            auditToCarry.set(auditKey, auditRow)
          }
        } else {
          for (const [auditKey, auditRow] of priorCarriedAuditByKey) {
            auditToCarry.set(auditKey, auditRow)
          }
        }
        if (auditToCarry.size > 0) {
          ensureDomainTable(restoredDb, domainName, 'web_dispatch_audit')
          for (const auditKey of [...auditToCarry.keys()].sort()) {
            const auditRow = auditToCarry.get(auditKey)
            if (auditRow === undefined) continue
            upsertTableRowIfExists(restoredDb, domainName, 'web_dispatch_audit', auditKey, auditRow)
            carriedWebDispatchAuditEntries.push({ key: auditKey, record: auditRow })
          }
        }
      }

      // Reconcile active_state: clear revoked pendingActivation / previousRevisionId, and if activeRevisionId
      // was revoked, demote onto fail-closed rev-0 at a fresh monotonic generation with ingressEnabled=false.
      if (backupActiveCurrent !== undefined) {
        const activeRevId = typeof backupActiveCurrent.activeRevisionId === 'string' ? backupActiveCurrent.activeRevisionId : null
        const prevRevId = typeof backupActiveCurrent.previousRevisionId === 'string' ? backupActiveCurrent.previousRevisionId : null
        const pendingObj = typeof backupActiveCurrent.pendingActivation === 'object'
          && backupActiveCurrent.pendingActivation !== null
          && !Array.isArray(backupActiveCurrent.pendingActivation)
          ? backupActiveCurrent.pendingActivation as Record<string, unknown>
          : null
        const pendingRevoked = pendingObj !== null && (
          (typeof pendingObj.targetRevisionId === 'string' && revokedRevisionSet.has(pendingObj.targetRevisionId))
          || (typeof pendingObj.expectedActiveRevisionId === 'string' && revokedRevisionSet.has(pendingObj.expectedActiveRevisionId))
        )
        const activeRevoked = activeRevId !== null && revokedRevisionSet.has(activeRevId)
        const prevRevoked = prevRevId !== null && revokedRevisionSet.has(prevRevId)

        if (activeRevoked || prevRevoked || pendingRevoked) {
          const updatedActive: Record<string, unknown> = {
            ...backupActiveCurrent,
            ...(prevRevoked ? { previousRevisionId: null, previousGeneration: null } : {}),
            ...(pendingRevoked ? { pendingActivation: null } : {}),
            updatedAt: nowIso,
          }
          if (activeRevoked) {
            const seedRev = backupRevisions.get('rev-0')
            if (seedRev === undefined) {
              throw new StoreRecoveryError(
                'ROLLBACK_PROJECTION_UNSAFE',
                'Cannot demote revoked active revision because seed revision rev-0 is missing',
              )
            }
            const backupMaxGen = highestGenerationInState(
              backupActiveCurrent,
              backupGenerations,
              new Map(),
              undefined,
            )
            const observedMaxGen = highestGenerationInState(
              backupActiveCurrent,
              backupGenerations,
              newerGenerations,
              existingIngressRoute,
            )
            const newerActiveGen = typeof newerActiveCurrent?.generation === 'number' && Number.isInteger(newerActiveCurrent.generation)
              ? newerActiveCurrent.generation
              : null
            const alreadyDemotedAtObservedMax = isAlreadyRecoveredInput
              && newerActiveCurrent?.activeRevisionId === 'rev-0'
              && newerActiveGen !== null
              && newerActiveGen === observedMaxGen
              && newerActiveGen > backupMaxGen
              && (existingIngressRoute === undefined || (
                existingIngressRoute.activeRevisionId === 'rev-0'
                && existingIngressRoute.activeGeneration === newerActiveGen
                && !existingIngressRoute.activeIngressEnabled
              ))
            const nextGen = alreadyDemotedAtObservedMax ? newerActiveGen : observedMaxGen + 1
            const effectiveTenantId = typeof seedRev.tenantId === 'string' && seedRev.tenantId.length > 0
              ? seedRev.tenantId
              : (tenantId ?? 'tenant-a')
            const effectiveProjectCode = typeof seedRev.projectCode === 'string' && seedRev.projectCode.length > 0
              ? seedRev.projectCode
              : 'proj-default'
            updatedActive.activeRevisionId = 'rev-0'
            updatedActive.generation = nextGen
            updatedActive.pendingActivation = null
            upsertTableRowIfExists(restoredDb, domainName, 'revisions', 'rev-0', {
              ...seedRev,
              status: 'active',
              manifest: buildFailClosedV4Manifest(effectiveTenantId, effectiveProjectCode),
              snapshotVersion: REVOKED_TOMBSTONE_SNAPSHOT_VERSION,
              snapshotPath: REVOKED_TOMBSTONE_SNAPSHOT_PATH,
              ingressEnabled: false,
              generation: nextGen,
              supersededAt: null,
              lastError: ACTIVE_REVOKED_DEMOTION_LAST_ERROR,
            })
            upsertTableRowIfExists(restoredDb, domainName, 'generations', String(nextGen), {
              generation: nextGen,
              tenantId: effectiveTenantId,
              projectCode: effectiveProjectCode,
              revisionId: 'rev-0',
              snapshotVersion: REVOKED_TOMBSTONE_SNAPSHOT_VERSION,
              snapshotPath: REVOKED_TOMBSTONE_SNAPSHOT_PATH,
              ingressEnabled: false,
              routeId: null,
              boundGroupChatId: null,
              recipientPolicy: 'dm_only',
              groupReadable: false,
              boundRoute: null,
              recordedAt: nowIso,
            })
            remainingTenantGenerations.add(nextGen)
            restoredActiveRevId = 'rev-0'
            restoredActiveGen = nextGen
            restoredActiveIngressEnabled = false
            restoredActiveGroupRoute = null
          }
          upsertTableRowIfExists(restoredDb, domainName, 'active_state', 'current', updatedActive)
        }

        // Compute effective restored active ingress/route state when activeRevisionId remained unrevoked.
        if (!activeRevoked && restoredActiveRevId !== null) {
          const restoredActiveRev = readTableEntries(restoredDb, domainName, 'revisions').get(restoredActiveRevId)
          const restoredRoutes = readTableEntries(restoredDb, domainName, 'feishu_routes')
          restoredActiveIngressEnabled = restoredActiveRev?.ingressEnabled === true
          if (restoredActiveIngressEnabled && typeof restoredActiveRev?.projectCode === 'string') {
            for (const route of restoredRoutes.values()) {
              if (
                route.projectCode === restoredActiveRev.projectCode
                && route.enabled === true
                && route.disabledAt === null
              ) {
                restoredActiveGroupRoute = route as BoundFeishuGroupRoute
                break
              }
            }
          }
        }
      }

      // Compute high-water marks across restored revisions, post-backup revisions, and on-disk snapshot
      // versions, writing fail-closed reservation tombstones so legacy v4 nextRevisionNumber() and
      // nextSnapshotVersion() never collide with preserved on-disk directories or v5-revoked IDs.
      const currentRestoredRevisions = readTableEntries(restoredDb, domainName, 'revisions')
      for (const [revId, rev] of currentRestoredRevisions) {
        const revNum = parseRevisionNumber(revId)
        if (revNum !== null && revNum > maxAllocatedRevisionNumber) maxAllocatedRevisionNumber = revNum
        const snapNum = parseSnapshotVersionNumber(rev.snapshotVersion)
        if (snapNum !== null && snapNum > maxAllocatedSnapshotNumber) maxAllocatedSnapshotNumber = snapNum
      }

      const withdrawnSharedUploadRequestIds = new Set<string>()
      const withdrawnSharedUploadIdByRevId = new Map<string, string>()
      const ambiguousSharedRevIds = new Set<string>()
      for (const sourceMap of [finalScopedWithdrawals, v5WithdrawnTableTarget]) {
        for (const [empId, rec] of sourceMap) {
          for (const digest of rec.withdrawnManifestDigests) {
            withdrawnSharedUploadRequestIds.add(computeSharedUploadRequestId(empId, digest))
          }
        }
      }
      const registerWithdrawnSharedUploadForRev = (revId: string, uploadId: string): void => {
        withdrawnSharedUploadRequestIds.add(uploadId)
        const existing = withdrawnSharedUploadIdByRevId.get(revId)
        if (existing !== undefined && existing !== uploadId) {
          ambiguousSharedRevIds.add(revId)
          withdrawnSharedUploadIdByRevId.delete(revId)
        } else if (!ambiguousSharedRevIds.has(revId)) {
          withdrawnSharedUploadIdByRevId.set(revId, uploadId)
        }
      }
      for (const [empId, rec] of finalScopedWithdrawals) {
        for (const revId of rec.withdrawnRevisionIds) {
          const rawDigest = readValidManifestDigestForRevision(newerRevisions, revId)
          if (rawDigest === null) continue
          registerWithdrawnSharedUploadForRev(revId, computeSharedUploadRequestId(empId, rawDigest))
        }
      }
      for (const [revId, attr] of uniqueTombstoneAttribution) {
        registerWithdrawnSharedUploadForRev(revId, computeSharedUploadRequestId(attr.employeeId, attr.manifestDigest))
      }
      const upgradedLegacyTombstoneUploadIds = new Map<string, { readonly from: string; readonly to: string }>()

      for (const [key, newerRev] of newerRevisions) {
        if (isRev0SettlementGuardRevisionId(key)) continue
        if (backupRevisions.has(key)) continue
        const rawDigest = typeof newerRev.manifestDigest === 'string' && SHA256_HEX_RE.test(newerRev.manifestDigest)
          ? newerRev.manifestDigest
          : '0'.repeat(64)
        const createdAt = typeof newerRev.createdAt === 'string' ? newerRev.createdAt : nowIso
        const snapNum = parseSnapshotVersionNumber(newerRev.snapshotVersion)
        const reservedSnapVer = snapNum !== null
          ? `v${snapNum}`
          : (typeof newerRev.snapshotVersion === 'string' && newerRev.snapshotVersion.length > 0
            ? newerRev.snapshotVersion
            : REVOKED_TOMBSTONE_SNAPSHOT_VERSION)
        const wasRevoked = revokedRevisionSet.has(key)
        const revokedAt = wasRevoked ? (revokedRevisionTimestamps.get(key) ?? nowIso) : undefined
        const isDiskReservation = isReservedDiskSnapshotTombstone(newerRev)
        const isWithdrawnSharedUpload = typeof newerRev.uploadRequestId === 'string'
          && withdrawnSharedUploadRequestIds.has(newerRev.uploadRequestId)
        const reconstructedSharedUploadId = !isDiskReservation && !isWithdrawnSharedUpload
          ? withdrawnSharedUploadIdByRevId.get(key)
          : undefined
        const legacyPlaceholderUploadId = `reserved-before-binary-rollback:${key}`
        const preservedUploadRequestId = (isDiskReservation || isWithdrawnSharedUpload) && typeof newerRev.uploadRequestId === 'string'
          ? newerRev.uploadRequestId
          : (reconstructedSharedUploadId ?? legacyPlaceholderUploadId)
        if (
          isAlreadyRecoveredInput
          && reconstructedSharedUploadId !== undefined
          && isRollbackTombstoneRevision(newerRev)
          && newerRev.uploadRequestId === legacyPlaceholderUploadId
        ) {
          upgradedLegacyTombstoneUploadIds.set(key, {
            from: legacyPlaceholderUploadId,
            to: reconstructedSharedUploadId,
          })
        }
        const preservedLastError = wasRevoked
          ? `Revoked before binary rollback (revokedAt: ${revokedAt})`
          : (isDiskReservation && typeof newerRev.lastError === 'string' && newerRev.lastError.length > 0
            ? newerRev.lastError
            : 'Created on newer release before binary rollback; reserved to prevent revision and snapshot reuse')
        const tombstone = buildReservationTombstoneRevision({
          revisionId: key,
          snapshotVersion: reservedSnapVer,
          manifestDigest: rawDigest,
          createdAt,
          uploadRequestId: preservedUploadRequestId,
          lastError: preservedLastError,
          targetSchemaVersion: options.targetSchemaVersion,
          revokedAt,
        })
        if (upsertTableRowIfExists(restoredDb, domainName, 'revisions', key, tombstone)) {
          reservedRevisionIds.push(key)
          if (snapNum !== null) {
            reservedSnapshotVersions.push(`v${snapNum}`)
            if (snapNum > maxAllocatedSnapshotNumber) maxAllocatedSnapshotNumber = snapNum
          }
          const revNum = parseRevisionNumber(key)
          if (revNum !== null && revNum > maxAllocatedRevisionNumber) maxAllocatedRevisionNumber = revNum
        }
      }

      if (
        options.targetSchemaVersion < CLOUD_DEPLOYMENT_SCHEMA_V5
        && needsRev0SettlementGuard
        && !backupRevisions.has(REV0_SETTLEMENT_GUARD_REV_ID)
      ) {
        const guardTombstone = buildReservationTombstoneRevision({
          revisionId: REV0_SETTLEMENT_GUARD_REV_ID,
          snapshotVersion: REVOKED_TOMBSTONE_SNAPSHOT_VERSION,
          manifestDigest: '0'.repeat(64),
          createdAt: nowIso,
          uploadRequestId: REV0_SETTLEMENT_GUARD_UPLOAD_ID,
          lastError: 'Fail-closed v4 settlement guard for settled rev-0 deliveries across binary rollback',
          targetSchemaVersion: options.targetSchemaVersion,
        })
        upsertTableRowIfExists(restoredDb, domainName, 'revisions', REV0_SETTLEMENT_GUARD_REV_ID, guardTombstone)
      }
      if (
        options.targetSchemaVersion < CLOUD_DEPLOYMENT_SCHEMA_V5
        && needsRev0PartialAllowGuard
        && !backupRevisions.has(REV0_PARTIAL_ALLOW_GUARD_REV_ID)
      ) {
        const partialGuardTombstone = buildReservationTombstoneRevision({
          revisionId: REV0_PARTIAL_ALLOW_GUARD_REV_ID,
          snapshotVersion: REVOKED_TOMBSTONE_SNAPSHOT_VERSION,
          manifestDigest: '0'.repeat(64),
          createdAt: nowIso,
          uploadRequestId: REV0_PARTIAL_ALLOW_GUARD_UPLOAD_ID,
          lastError: 'Channel-preserving v4 settlement guard for partially settled rev-0 deliveries across binary rollback',
          targetSchemaVersion: options.targetSchemaVersion,
          partialChannelAllow: true,
        })
        upsertTableRowIfExists(restoredDb, domainName, 'revisions', REV0_PARTIAL_ALLOW_GUARD_REV_ID, partialGuardTombstone)
      }
      if (options.targetSchemaVersion < CLOUD_DEPLOYMENT_SCHEMA_V5 && neededRev0PartialGroupGuards.size > 0) {
        for (const guardRevId of [...neededRev0PartialGroupGuards.keys()].sort()) {
          if (backupRevisions.has(guardRevId)) continue
          const spec = neededRev0PartialGroupGuards.get(guardRevId)
          if (spec === undefined) continue
          const groupGuardTombstone = buildReservationTombstoneRevision({
            revisionId: spec.revisionId,
            snapshotVersion: REVOKED_TOMBSTONE_SNAPSHOT_VERSION,
            manifestDigest: '0'.repeat(64),
            createdAt: nowIso,
            uploadRequestId: spec.uploadRequestId,
            lastError: 'Channel-preserving v4 group settlement guard for partially settled rev-0 delivery across binary rollback',
            targetSchemaVersion: options.targetSchemaVersion,
            partialChannelAllow: true,
            manifestOverride: buildFailClosedV4Manifest(spec.tenantId, spec.projectCode, true, {
              groupReadable: spec.groupReadable,
              groupDeliveryPolicy: spec.groupDeliveryPolicy,
              readers: [spec.reader],
            }),
          })
          upsertTableRowIfExists(restoredDb, domainName, 'revisions', spec.revisionId, groupGuardTombstone)
        }
      }

      const existingRestoredRevs = readTableEntries(restoredDb, domainName, 'revisions')
      for (const entry of carriedPostBackupDeliveries) {
        const pinRevId = typeof entry.pin.revisionId === 'string' && entry.pin.revisionId.length > 0
          ? entry.pin.revisionId
          : null
        if (pinRevId === null || existingRestoredRevs.has(pinRevId)) continue
        const tombstone = buildReservationTombstoneRevision({
          revisionId: pinRevId,
          snapshotVersion: REVOKED_TOMBSTONE_SNAPSHOT_VERSION,
          manifestDigest: '0'.repeat(64),
          createdAt: nowIso,
          uploadRequestId: `reserved-post-backup-delivery:${pinRevId}`,
          lastError: 'Pinned by post-backup delivery before binary rollback; fail closed',
          targetSchemaVersion: options.targetSchemaVersion,
        })
        if (upsertTableRowIfExists(restoredDb, domainName, 'revisions', pinRevId, tombstone)) {
          existingRestoredRevs.set(pinRevId, tombstone)
          if (!reservedRevisionIds.includes(pinRevId)) reservedRevisionIds.push(pinRevId)
          const revNum = parseRevisionNumber(pinRevId)
          if (revNum !== null && revNum > maxAllocatedRevisionNumber) maxAllocatedRevisionNumber = revNum
        }
      }

      let maxObservedDiskSnapshot = 0
      for (const diskVer of sortedOnDiskSnapshotVersions) {
        const n = parseSnapshotVersionNumber(diskVer)
        if (n !== null && n > maxObservedDiskSnapshot) maxObservedDiskSnapshot = n
      }
      const prevPtrNum = parseSnapshotVersionNumber(previousCurrentPointer)
      if (prevPtrNum !== null && prevPtrNum > maxObservedDiskSnapshot) {
        maxObservedDiskSnapshot = prevPtrNum
      }
      if (maxObservedDiskSnapshot > maxAllocatedSnapshotNumber) {
        const orphanRevNum = maxAllocatedRevisionNumber + 1
        const orphanRevId = `rev-${orphanRevNum}`
        const orphanSnapVer = `v${maxObservedDiskSnapshot}`
        const tombstone = buildReservationTombstoneRevision({
          revisionId: orphanRevId,
          snapshotVersion: orphanSnapVer,
          manifestDigest: '0'.repeat(64),
          createdAt: nowIso,
          uploadRequestId: `reserved-disk-snapshot:${orphanSnapVer}`,
          lastError: `Reserved on-disk snapshot high-water '${orphanSnapVer}' before binary rollback`,
          targetSchemaVersion: options.targetSchemaVersion,
        })
        if (upsertTableRowIfExists(restoredDb, domainName, 'revisions', orphanRevId, tombstone)) {
          reservedRevisionIds.push(orphanRevId)
          reservedSnapshotVersions.push(orphanSnapVer)
          maxAllocatedRevisionNumber = orphanRevNum
          maxAllocatedSnapshotNumber = maxObservedDiskSnapshot
        }
      }

      if (restoredActiveRevId !== null && restoredActiveRevId !== 'rev-0') {
        const restoredActiveRev = readTableEntries(restoredDb, domainName, 'revisions').get(restoredActiveRevId)
        const activeSnapNum = parseSnapshotVersionNumber(restoredActiveRev?.snapshotVersion)
        reconciledCurrentPointer = activeSnapNum !== null ? `v${activeSnapNum}` : null
      } else {
        reconciledCurrentPointer = null
      }

      if (backupHasConnectorDomain && hasConnectorRecoveryState) {
        applyConnectorCarryForwardToDb(
          restoredDb,
          {
            highestConnectorAuthSeq,
            highestAuditSeq: highestConnectorAuditSeq,
            revokedResources: [...connectorRevokedResourcesById.values()].sort((a, b) => a.resourceId.localeCompare(b.resourceId)),
            capabilityDisables: [...connectorDisablesByKey.values()].sort((a, b) => a.disabledAtSeq - b.disabledAtSeq),
            disableOps: [...connectorDisableOpsById.values()].sort((a, b) => a.operationId.localeCompare(b.operationId)),
            uncertainWrites: [...connectorUncertainWritesById.values()].sort((a, b) => a.writeId.localeCompare(b.writeId)),
          },
          nowIso,
        )
      }

      if (
        hasScheduleRecoveryState
        && backupScheduleVersion !== undefined
        && effectiveTargetScheduleSchemaVersion <= CLOUD_SCHEDULES_SCHEMA_V1
      ) {
        // Carry forward stops/suspensions AND post-backup uncertain occurrence holds onto the restored
        // v1 `im_cloud_schedules` tables strictly conforming to P1/Phase C v1 schemas!
        for (const [ruleId, rawBackupSched] of backupSchedules) {
          const stopOverride = scheduleStopsById.get(ruleId)
          if (stopOverride !== undefined) {
            const v1Sched = projectScheduleRecordToV1(rawBackupSched, stopOverride, nowIso)
            upsertTableRowIfExists(restoredDb, CLOUD_SCHEDULES_DOMAIN_NAME, 'schedules', ruleId, v1Sched)
          }
        }
        if (tableExists(restoredDb, CLOUD_SCHEDULES_DOMAIN_NAME, 'occurrences')) {
          for (const [occKey, occ] of scheduleUncertainByKey) {
            if (!backupSchedules.has(occ.scheduleRuleId)) continue
            const v1Occ = projectOccurrenceRecordToV1(occ, nowIso)
            upsertTableRowIfExists(restoredDb, CLOUD_SCHEDULES_DOMAIN_NAME, 'occurrences', occKey, v1Occ)
          }
        }
      }

      if (nextRollbackLineage !== undefined) {
        writeRecoveryLineageToDb(restoredDb, domainName, nextRollbackLineage)
      }
      checkpointWalBestEffort(restoredDb)
      restoredStateSha256 = computeSqliteLogicalStateDigest(restoredDb)
      if (isAlreadyRecoveredInput) {
        await withReadOnlySqliteInspection(options.newerSqlitePath, (newerVerifyDb) => {
          const hasLegacyBackfills = upgradedLegacyTombstoneUploadIds.size > 0 || legacyBackfilledWithdrawnKeys.size > 0
          const logicalDiff = findFirstSqliteLogicalDiff(
            restoredDb,
            newerVerifyDb,
            hasLegacyBackfills
              ? {
                ...(upgradedLegacyTombstoneUploadIds.size > 0
                  ? { tombstoneUploadIds: { tableName: `u_${domainName}_revisions`, fromToByKey: upgradedLegacyTombstoneUploadIds } }
                  : {}),
                ...(legacyBackfilledWithdrawnKeys.size > 0
                  ? {
                    withdrawnPublications: {
                      tableName: `u_${domainName}_withdrawn_shared_publications`,
                      domainName,
                      allowedKeys: legacyBackfilledWithdrawnKeys,
                    },
                  }
                  : {}),
              }
              : undefined,
          )
          if (logicalDiff !== null) {
            throw new StoreRecoveryError(
              'ROLLBACK_PROJECTION_UNSAFE',
              `Input schema v${newerUnitVersion} store '${options.newerSqlitePath}' differs from deterministic rollback output at ${logicalDiff}; refusing to clobber live v${newerUnitVersion} updates or inconsistent state from an older backup. No files were modified.`,
            )
          }
        })
      }
    } finally {
      restoredDb.close()
    }

    // Reconcile ingress-routes.sqlite into a staged temp file before committing either output atomically.
    // Staging via VACUUM INTO preserves sibling tenants' WAL-committed rows; idempotent retries verify
    // target-tenant state without replacing the shared file.
    let pendingIngressP2CarryForwardWrite: {
      readonly path: string
      readonly payload: Record<string, unknown>
    } | undefined
    if (options.ingressSqlitePath !== undefined && tenantId !== null) {
      const candidateIngressLedgerPath = join(dirname(options.ingressSqlitePath), INGRESS_P2_CARRY_FORWARD_FILENAME)
      const ingLedgerStat = await lstat(candidateIngressLedgerPath).catch((error: unknown) => {
        if (isErrnoCode(error, 'ENOENT')) return null
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Ingress carry-forward ledger '${candidateIngressLedgerPath}' could not be inspected: ${formatErrorMessage(error)}. No files were modified.`,
        )
      })
      if (ingLedgerStat !== null && (ingLedgerStat.isSymbolicLink() || !ingLedgerStat.isFile())) {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Ingress carry-forward ledger '${candidateIngressLedgerPath}' must be a regular file, not a symlink or directory. No files were modified.`,
        )
      }
      const ingressBackup = existingIngressBackup ?? await createVerifiedStoreBackup({
        sqlitePath: options.ingressSqlitePath,
        backupDir: ingressBackupDir,
        domainName: INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME,
      })
      tempIngressOutput = `${options.ingressSqlitePath}.recover-${randomUUID()}`
      const stagedIngressPath = tempIngressOutput
      await withReadOnlySqliteInspection(options.ingressSqlitePath, async (ingressStageSource) => {
        const escapedIngressTemp = stagedIngressPath.replaceAll("'", "''")
        ingressStageSource.exec(`VACUUM INTO '${escapedIngressTemp}'`)
        await chmod(stagedIngressPath, 0o600)
      })
      const ingressDb = new DatabaseSync(tempIngressOutput)
      const purgedIngressGens: number[] = []
      const purgedInFlight: string[] = []
      const removedPrepared: string[] = []
      let ingressUpdated = false
      let finalIngressActiveRevId: string | null = existingIngressRoute?.activeRevisionId ?? null
      let finalIngressActiveGen: number | null = existingIngressRoute?.activeGeneration ?? null
      let finalIngressEnabled: boolean | null = existingIngressRoute?.activeIngressEnabled ?? null
      const effectiveTargetIngressSchemaVersion = options.targetIngressSchemaVersion !== undefined
        ? options.targetIngressSchemaVersion
        : (
          options.targetSchemaVersion < CLOUD_DEPLOYMENT_SCHEMA_V6
          || effectiveTargetScheduleSchemaVersion < CLOUD_SCHEDULES_SCHEMA_V2
          || (
            (observedIngressVersion ?? INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V2) > INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V2
            && (backupScheduleVersion === undefined || backupScheduleVersion < CLOUD_SCHEDULES_SCHEMA_V2)
          )
            ? INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V2
            : (observedIngressVersion ?? INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V2)
        )
      const downgradeIngressToV2 = effectiveTargetIngressSchemaVersion <= INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V2
      const downgradedFromIngressV3 = downgradeIngressToV2
        && (observedIngressVersion ?? INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V2) > INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V2
      let ingressCarryForwardLedgerPath: string | undefined
      let ingressCarryForwardLedgerSha256: string | undefined
      const preservedFeishuGroupRouteIds: string[] = []
      const preservedProjectScheduledDeliveryKeys: string[] = []
      const carriedFeishuGroupRoutesByTenant: Record<string, Record<string, BoundFeishuGroupRoute>> = {}
      const carriedProjectScheduledDeliveries: IngressProjectScheduledDeliveryAttemptRecord[] = []

      try {
        if (downgradedFromIngressV3) {
          // Lossless controlled downgrade v3 -> v2:
          // 1. Capture every tenant's multi-project feishuGroupRoutes and strip the v3-only key from all active_routes rows.
          for (const [routeTenantKey, routeState] of existingIngressAllRoutes) {
            const routeIds = Object.keys(routeState.feishuGroupRoutes).sort()
            if (routeIds.length > 0) {
              carriedFeishuGroupRoutesByTenant[routeTenantKey] = routeState.feishuGroupRoutes
              for (const rid of routeIds) preservedFeishuGroupRouteIds.push(`${routeTenantKey}:${rid}`)
            }
            if (routeTenantKey !== tenantId) {
              const strippedSibling = stripIngressRouteToV2(routeState)
              upsertTableRowIfExists(
                ingressDb,
                INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME,
                'active_routes',
                routeTenantKey,
                strippedSibling,
              )
            }
          }
          // 2. Capture all P2 project scheduled deliveries, normalizing in-flight `sending` -> `uncertain`.
          for (const attempt of existingIngressProjectDeliveries) {
            const normalizedAttempt: IngressProjectScheduledDeliveryAttemptRecord = attempt.status === 'sending'
              ? {
                ...attempt,
                status: 'uncertain',
                error: attempt.error ?? 'Project scheduled delivery was in flight before binary rollback; refusing automatic replay',
                updatedAt: nowIso,
              }
              : attempt
            carriedProjectScheduledDeliveries.push(normalizedAttempt)
            preservedProjectScheduledDeliveryKeys.push(normalizedAttempt.key)
            if (attempt.status === 'sending') {
              upsertTableRowIfExists(
                ingressDb,
                INGRESS_PROJECT_SCHEDULED_DELIVERY_DOMAIN_NAME,
                'attempts',
                normalizedAttempt.key,
                normalizedAttempt,
              )
            }
          }
          // 3. Downgrade the SQLite unit stamp to v2 so P1/Phase C opens it cleanly.
          ingressDb.prepare('UPDATE units SET version = ? WHERE name = ? AND version > ?').run(
            INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V2,
            INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME,
            INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V2,
          )
          ingressUpdated = true
        }

        if (existingIngressRoute !== undefined && restoredActiveRevId !== null && restoredActiveGen !== null) {
          const suppressedSet = new Set(suppressedPinnedDeliveryKeys)
          const nextRetained: Record<string, IngressGenerationSnapshot> = {}
          for (const [genKey, snap] of Object.entries(existingIngressRoute.retainedGenerations)) {
            const genRevoked = revokedRevisionSet.has(snap.revisionId) || !remainingTenantGenerations.has(snap.generation)
            if (genRevoked) {
              purgedIngressGens.push(snap.generation)
              continue
            }
            nextRetained[genKey] = snap
          }
          nextRetained[String(restoredActiveGen)] = {
            generation: restoredActiveGen,
            revisionId: restoredActiveRevId,
            ingressEnabled: restoredActiveIngressEnabled,
            groupRoute: restoredActiveGroupRoute,
          }
          const nextInFlight: Record<string, number> = {}
          for (const [deliveryKey, gen] of Object.entries(existingIngressRoute.inFlightDeliveryGenerations)) {
            if (suppressedSet.has(deliveryKey) || !Object.prototype.hasOwnProperty.call(nextRetained, String(gen))) {
              purgedInFlight.push(deliveryKey)
              continue
            }
            nextInFlight[deliveryKey] = gen
          }
          const latestPrior = latestRetainedNonActive(nextRetained, restoredActiveGen)
          const reconciledRoute: IngressTenantRouteState = {
            ...existingIngressRoute,
            activeRevisionId: restoredActiveRevId,
            activeGeneration: restoredActiveGen,
            activeIngressEnabled: restoredActiveIngressEnabled,
            activeGroupRoute: restoredActiveGroupRoute,
            previousRevisionId: latestPrior?.revisionId ?? null,
            previousGeneration: latestPrior?.generation ?? null,
            previousGroupRoute: latestPrior?.groupRoute ?? null,
            retainedGenerations: nextRetained,
            inFlightDeliveryGenerations: nextInFlight,
            updatedAt: nowIso,
          }
          if (downgradeIngressToV2) {
            const { feishuGroupRoutes: _dropped, ...v2Candidate } = reconciledRoute
            const validatedV2 = ingressTenantRouteStateV2Schema.safeParse(v2Candidate)
            if (!validatedV2.success) {
              throw new StoreRecoveryError(
                'ROLLBACK_PROJECTION_UNSAFE',
                `Reconciled v2 ingress route state for tenant '${tenantId}' failed strict schema validation`,
              )
            }
            upsertTableRowIfExists(ingressDb, INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME, 'active_routes', tenantId, validatedV2.data)
            ingressUpdated = true
            finalIngressActiveRevId = validatedV2.data.activeRevisionId
            finalIngressActiveGen = validatedV2.data.activeGeneration
            finalIngressEnabled = validatedV2.data.activeIngressEnabled
          } else {
            const validatedRoute = ingressTenantRouteStateSchema.safeParse(reconciledRoute)
            if (!validatedRoute.success) {
              throw new StoreRecoveryError(
                'ROLLBACK_PROJECTION_UNSAFE',
                `Reconciled ingress route state for tenant '${tenantId}' failed strict schema validation`,
              )
            }
            upsertTableRowIfExists(ingressDb, INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME, 'active_routes', tenantId, validatedRoute.data)
            ingressUpdated = true
            finalIngressActiveRevId = validatedRoute.data.activeRevisionId
            finalIngressActiveGen = validatedRoute.data.activeGeneration
            finalIngressEnabled = validatedRoute.data.activeIngressEnabled
          }
        } else if (downgradedFromIngressV3 && existingIngressRoute !== undefined) {
          const strippedTarget = stripIngressRouteToV2(existingIngressRoute)
          upsertTableRowIfExists(ingressDb, INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME, 'active_routes', tenantId, strippedTarget)
          ingressUpdated = true
        }

        for (const [reqId, req] of existingIngressPrepared) {
          const shouldDelete = revokedRevisionSet.has(req.revisionId)
            || (req.committedAt === null && !remainingTenantRevisionIds.has(req.revisionId))
          if (shouldDelete && deleteTableRowIfExists(ingressDb, INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME, 'prepared_requests', reqId)) {
            removedPrepared.push(reqId)
            ingressUpdated = true
          }
        }
        checkpointWalBestEffort(ingressDb)
        ingressRestoredStateSha256 = computeTenantScopedIngressStateDigest(ingressDb, tenantId)
        if (
          isAlreadyRecoveredInput
          && sameBackupActiveRollbackLedgers.some(entry => entry.ledger.ingressReconciliation !== undefined)
        ) {
          await withReadOnlySqliteInspection(options.ingressSqlitePath, (ingressVerifyDb) => {
            const ingressDiff = findFirstTenantScopedIngressDiff(ingressDb, ingressVerifyDb, tenantId)
            if (ingressDiff !== null) {
              throw new StoreRecoveryError(
                'ROLLBACK_PROJECTION_UNSAFE',
                `Ingress SQLite store '${options.ingressSqlitePath}' differs for tenant '${tenantId}' from deterministic rollback output at ${ingressDiff}; refusing to clobber live updates from an older backup. No files were modified.`,
              )
            }
          })
          skipIngressCommit = true
        }
      } finally {
        ingressDb.close()
      }

      if (downgradedFromIngressV3) {
        ingressCarryForwardLedgerPath = join(dirname(options.ingressSqlitePath), INGRESS_P2_CARRY_FORWARD_FILENAME)
        pendingIngressP2CarryForwardWrite = {
          path: ingressCarryForwardLedgerPath,
          payload: {
            version: 1,
            domain: INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME,
            lifecycleState: 'active_rollback',
            restoredSchemaVersion: INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V2,
            downgradedFromSchemaVersion: observedIngressVersion ?? INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V3,
            recordedAt: nowIso,
            feishuGroupRoutesByTenant: carriedFeishuGroupRoutesByTenant,
            projectScheduledDeliveries: carriedProjectScheduledDeliveries.sort((a, b) => a.key.localeCompare(b.key)),
          },
        }
      }

      ingressReconciliation = {
        ingressSqlitePath: options.ingressSqlitePath,
        backupDir: ingressBackupDir,
        backupSha256: ingressBackup.manifest.sha256,
        tenantId,
        updated: ingressUpdated,
        activeRevisionId: finalIngressActiveRevId,
        activeGeneration: finalIngressActiveGen,
        activeIngressEnabled: finalIngressEnabled,
        purgedGenerations: [...new Set(purgedIngressGens)].sort((a, b) => a - b),
        purgedInFlightDeliveryKeys: purgedInFlight.sort(),
        removedPreparedRequestIds: removedPrepared.sort(),
        ...(downgradedFromIngressV3
          ? {
            downgradedFromSchemaVersion: observedIngressVersion ?? INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V3,
            restoredIngressSchemaVersion: INGRESS_DEPLOYMENT_ROUTE_SCHEMA_V2,
            ...(ingressCarryForwardLedgerPath !== undefined ? { carryForwardLedgerPath: ingressCarryForwardLedgerPath } : {}),
            ...(ingressCarryForwardLedgerSha256 !== undefined ? { carryForwardLedgerSha256: ingressCarryForwardLedgerSha256 } : {}),
            preservedFeishuGroupRouteIds: [...new Set(preservedFeishuGroupRouteIds)].sort(),
            preservedProjectScheduledDeliveryKeys: [...new Set(preservedProjectScheduledDeliveryKeys)].sort(),
          }
          : {}),
      }
    }

    // Stage publishRoot/current reconciliation before committing SQLite outputs so write failures abort cleanly.
    const currentPointerFile = publishRoot !== null ? join(publishRoot, 'current') : null
    const needsCurrentPointerChange = publishRootExists
      && currentPointerFile !== null
      && previousCurrentPointer !== reconciledCurrentPointer
    if (needsCurrentPointerChange && publishRoot !== null) {
      if (previousCurrentPointer !== null) {
        currentPointerBackupPath = join(recoveryArtifactDir, 'publish-current-pre-rollback.txt')
        const existingPtrBackupStat = await lstat(currentPointerBackupPath).catch((error: unknown) => {
          if (isErrnoCode(error, 'ENOENT')) return null
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Unable to inspect existing snapshot current pointer backup '${currentPointerBackupPath}': ${formatErrorMessage(error)}`,
          )
        })
        if (existingPtrBackupStat !== null) {
          if (existingPtrBackupStat.isSymbolicLink() || !existingPtrBackupStat.isFile()) {
            throw new StoreRecoveryError(
              'ROLLBACK_PROJECTION_UNSAFE',
              `Snapshot current pointer backup '${currentPointerBackupPath}' must be a regular file, not a symlink or directory`,
            )
          }
        } else {
          try {
            await writeAtomicTextFile(currentPointerBackupPath, `${previousCurrentPointer}\n`, 0o600)
          } catch (error) {
            throw new StoreRecoveryError(
              'ROLLBACK_PROJECTION_UNSAFE',
              `Unable to back up snapshot current pointer to '${currentPointerBackupPath}': ${error instanceof Error ? error.message : String(error)}`,
            )
          }
        }
      }
      if (reconciledCurrentPointer !== null) {
        stagedCurrentPointerPath = join(publishRoot, `.current-recover-${randomUUID()}`)
        try {
          const handle = await open(stagedCurrentPointerPath, 'w', 0o600)
          try {
            await handle.writeFile(`${reconciledCurrentPointer}\n`, 'utf8')
            await handle.sync()
          } finally {
            await handle.close()
          }
        } catch (error) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Unable to stage reconciled snapshot current pointer in '${publishRoot}': ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      } else if (previousCurrentPointer !== null) {
        const probePath = join(publishRoot, `.current-probe-${randomUUID()}`)
        try {
          const handle = await open(probePath, 'w', 0o600)
          await handle.close()
          await unlink(probePath)
        } catch (error) {
          await unlink(probePath).catch(() => { /* best effort probe cleanup */ })
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Snapshot publish root '${publishRoot}' is not writable to clear stale current pointer '${previousCurrentPointer}': ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
    }

    // Commit staged SQLite files and snapshot current pointer atomically after every check has succeeded.
    await rename(tempOutput, options.outputSqlitePath)
    await removeWalSidecars(options.outputSqlitePath)
    if (tempIngressOutput !== undefined && options.ingressSqlitePath !== undefined) {
      if (skipIngressCommit) {
        await unlink(tempIngressOutput).catch(() => { /* best effort temp cleanup */ })
      } else {
        await rename(tempIngressOutput, options.ingressSqlitePath)
        await removeWalSidecars(options.ingressSqlitePath)
      }
    }
    if (pendingIngressP2CarryForwardWrite !== undefined) {
      const ledgerSha = await writeAtomicJson(
        pendingIngressP2CarryForwardWrite.path,
        pendingIngressP2CarryForwardWrite.payload,
        0o600,
      )
      if (ingressReconciliation !== undefined) {
        ingressReconciliation = {
          ...ingressReconciliation,
          carryForwardLedgerPath: pendingIngressP2CarryForwardWrite.path,
          carryForwardLedgerSha256: ledgerSha,
        }
      }
    }
    if (needsCurrentPointerChange) {
      if (stagedCurrentPointerPath !== undefined) {
        await rename(stagedCurrentPointerPath, currentPointerFile)
        stagedCurrentPointerPath = undefined
        currentPointerUpdated = true
      } else if (previousCurrentPointer !== null) {
        await unlink(currentPointerFile).catch((error: unknown) => {
          if (!isErrnoCode(error, 'ENOENT')) throw error
        })
        currentPointerUpdated = true
      }
    }
  } catch (error) {
    await unlink(tempOutput).catch(() => { /* best effort temp cleanup */ })
    if (tempIngressOutput !== undefined) {
      await unlink(tempIngressOutput).catch(() => { /* best effort temp cleanup */ })
    }
    if (stagedCurrentPointerPath !== undefined) {
      await unlink(stagedCurrentPointerPath).catch(() => { /* best effort staged pointer cleanup */ })
    }
    throw error
  }

  const snapshotReconciliation: SnapshotRollbackReconciliationSummary = {
    publishRoot: publishRootExists ? publishRoot : null,
    onDiskSnapshotVersions: sortedOnDiskSnapshotVersions,
    preservedReferencedSnapshotVersions,
    reservedRevisionIds: reservedRevisionIds.sort(),
    reservedSnapshotVersions: sortSnapshotVersions(reservedSnapshotVersions),
    nextAllocatedRevisionId: `rev-${maxAllocatedRevisionNumber + 1}`,
    nextAllocatedSnapshotVersion: `v${maxAllocatedSnapshotNumber + 1}`,
    previousCurrentPointer,
    reconciledCurrentPointer,
    currentPointerUpdated,
    currentPointerPath: publishRootExists && publishRoot !== null ? join(publishRoot, 'current') : null,
    currentPointerBackupPath,
  }

  const mergedRevokedDeviceIds = new Set(revokedDevices.map(([k]) => k))
  const mergedRemovedMemberIds = new Set(removedMembers.map(([k]) => k))
  const mergedRevokedInvitationIds = new Set<string>(
    [...carriedInvitationsById.entries()]
      .filter(([, rec]) => rec.status === 'revoked' || rec.status === 'consumed' || rec.status === 'expired')
      .map(([k]) => k),
  )
  const mergedRejectedEnrollmentIds = new Set<string>(
    [...carriedEnrollmentsById.entries()]
      .filter(([, rec]) => rec.status === 'rejected' || rec.status === 'completed' || rec.status === 'expired')
      .map(([k]) => k),
  )
  const mergedRejectedPublicationRequestIds = new Set<string>(
    [...carriedPublicationRequestsById.entries()]
      .filter(([, rec]) => rec.status === 'rejected' || rec.status === 'activation_failed')
      .map(([k]) => k),
  )
  const mergedRevokedParticipantGrantIds = new Set(revokedParticipants.map(([k]) => k))
  const mergedRevokedAdminTokenIds = new Set(revokedAdminTokens.map(([k]) => k))
  const mergedDisabledRouteIds = new Set(disabledRoutes.map(([k]) => k))
  const mergedNewerPublicationRequestIds = new Set(newerPublicationRequestIds)
  const mergedChangedPublicationRequestIds = new Set(changedPublicationRequestIds)
  const mergedNewerPinnedDeliveryKeys = new Set(newerPinnedDeliveryKeys)
  const mergedNewerMemberIds = new Set(newerMemberIds)
  const mergedChangedMemberIds = new Set(changedMemberIds)
  const mergedNewerDeviceIds = new Set(newerDeviceIds)
  const mergedNewerInvitationIds = new Set(newerInvitationIds)
  const mergedNewerEnrollmentIds = new Set(newerEnrollmentIds)
  let mergedWebDispatchAuditCount = newerWebAudit.size
  for (const { ledger } of sameBackupActiveRollbackLedgers) {
    for (const id of ledger.preservedRevocations.revokedDeviceIds ?? []) mergedRevokedDeviceIds.add(id)
    for (const id of ledger.preservedRevocations.removedMemberIds ?? []) mergedRemovedMemberIds.add(id)
    for (const id of ledger.preservedRevocations.revokedInvitationIds ?? []) mergedRevokedInvitationIds.add(id)
    for (const id of ledger.preservedRevocations.rejectedEnrollmentIds ?? []) mergedRejectedEnrollmentIds.add(id)
    for (const id of ledger.preservedRevocations.rejectedPublicationRequestIds ?? []) mergedRejectedPublicationRequestIds.add(id)
    for (const id of ledger.preservedRevocations.revokedParticipantGrantIds ?? []) mergedRevokedParticipantGrantIds.add(id)
    for (const id of ledger.preservedRevocations.revokedAdminTokenIds ?? []) mergedRevokedAdminTokenIds.add(id)
    for (const id of ledger.preservedRevocations.disabledRouteIds ?? []) mergedDisabledRouteIds.add(id)
    for (const id of ledger.reconciliation.newerRevisionIds) newerRevisionIdSet.add(id)
    for (const id of ledger.reconciliation.newerPublicationRequestIds) mergedNewerPublicationRequestIds.add(id)
    for (const id of ledger.reconciliation.changedPublicationRequestIds) mergedChangedPublicationRequestIds.add(id)
    for (const id of ledger.reconciliation.newerPinnedDeliveryKeys) mergedNewerPinnedDeliveryKeys.add(id)
    for (const id of ledger.reconciliation.newerMemberIds ?? []) mergedNewerMemberIds.add(id)
    for (const id of ledger.reconciliation.changedMemberIds ?? []) mergedChangedMemberIds.add(id)
    for (const id of ledger.reconciliation.newerDeviceIds ?? []) mergedNewerDeviceIds.add(id)
    for (const id of ledger.reconciliation.newerInvitationIds ?? []) mergedNewerInvitationIds.add(id)
    for (const id of ledger.reconciliation.newerEnrollmentIds ?? []) mergedNewerEnrollmentIds.add(id)
    if (ledger.reconciliation.newerWebDispatchAuditCount > mergedWebDispatchAuditCount) {
      mergedWebDispatchAuditCount = ledger.reconciliation.newerWebDispatchAuditCount
    }
  }

  const sortedScopedWithdrawals: WithdrawnSharedEmployeeRecord[] = [...finalScopedWithdrawals.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([employeeId, rec]) => ({
      employeeId,
      maxWithdrawnSourceRevision: rec.maxWithdrawnSourceRevision,
      withdrawnRevisionIds: [...rec.withdrawnRevisionIds].sort(),
      withdrawnManifestDigests: [...rec.withdrawnManifestDigests].sort(),
    }))
  const preservedRevocations: PreservedRevocationsSummary = {
    highestAuthorizationSeq,
    ...(highestMembershipAuthSeq > 0 ? { highestMembershipAuthSeq } : {}),
    capabilityDisables: capabilityDisables.sort((a, b) => a.disabledAtSeq - b.disabledAtSeq),
    ...(projectCapabilityDisables.length > 0 ? { projectCapabilityDisables } : {}),
    revokedRevisionIds: revokedRevisionIds.sort(),
    appliedRevokedRevisionIds: appliedRevokedRevisionIds.sort(),
    revokedDeviceIds: [...mergedRevokedDeviceIds].sort(),
    removedMemberIds: [...mergedRemovedMemberIds].sort(),
    ...(Object.keys(mergedRevokedMemberSequences).length > 0 ? { revokedMemberSequences: mergedRevokedMemberSequences } : {}),
    ...(Object.keys(revokedMemberProjectFencesRecord).length > 0 ? { revokedMemberProjectFences: revokedMemberProjectFencesRecord } : {}),
    ...(revokedProjectManagerKeys.length > 0 ? { revokedProjectManagerKeys } : {}),
    ...(mergedRevokedInvitationIds.size > 0 ? { revokedInvitationIds: [...mergedRevokedInvitationIds].sort() } : {}),
    ...(mergedRejectedEnrollmentIds.size > 0 ? { rejectedEnrollmentIds: [...mergedRejectedEnrollmentIds].sort() } : {}),
    ...(mergedRejectedPublicationRequestIds.size > 0
      ? { rejectedPublicationRequestIds: [...mergedRejectedPublicationRequestIds].sort() }
      : {}),
    revokedParticipantGrantIds: [...mergedRevokedParticipantGrantIds].sort(),
    revokedAdminTokenIds: [...mergedRevokedAdminTokenIds].sort(),
    disabledRouteIds: [...mergedDisabledRouteIds].sort(),
    withdrawnSharedEmployeeIds: [...new Set(withdrawnSharedEmployeeIds)].sort(),
    withdrawnSharedEmployees: sortedScopedWithdrawals,
    suppressedPinnedDeliveryKeys: suppressedPinnedDeliveryKeys.sort(),
    purgedGenerationNumbers: purgedGenerationNumbers.sort((a, b) => a - b),
  }
  const reconciliation: RollbackReconciliationReport = {
    newerRevisionIds: [...newerRevisionIdSet].sort(),
    newerPublicationRequestIds: [...mergedNewerPublicationRequestIds].sort(),
    changedPublicationRequestIds: [...mergedChangedPublicationRequestIds].sort(),
    newerPinnedDeliveryKeys: [...mergedNewerPinnedDeliveryKeys].sort(),
    newerWebDispatchAuditCount: mergedWebDispatchAuditCount,
    ...(mergedNewerMemberIds.size > 0 ? { newerMemberIds: [...mergedNewerMemberIds].sort() } : {}),
    ...(mergedChangedMemberIds.size > 0 ? { changedMemberIds: [...mergedChangedMemberIds].sort() } : {}),
    ...(mergedNewerDeviceIds.size > 0 ? { newerDeviceIds: [...mergedNewerDeviceIds].sort() } : {}),
    ...(mergedNewerInvitationIds.size > 0 ? { newerInvitationIds: [...mergedNewerInvitationIds].sort() } : {}),
    ...(mergedNewerEnrollmentIds.size > 0 ? { newerEnrollmentIds: [...mergedNewerEnrollmentIds].sort() } : {}),
  }
  const effectiveLedgerIngressSha256 = ingressRestoredStateSha256 ?? preservedPriorIngressStateSha256
  const effectiveLedgerIngressReconciliation = ingressReconciliation ?? preservedPriorIngressReconciliation
  const sortedCarriedSettledDeliveries = [...carriedSettledDeliveries].sort((a, b) => a.deliveryKey.localeCompare(b.deliveryKey))
  const sortedCarriedPostBackupDeliveries = [...carriedPostBackupDeliveries].sort((a, b) => a.deliveryKey.localeCompare(b.deliveryKey))
  const sortedCarriedWebAudit = [...carriedWebDispatchAuditEntries].sort((a, b) => a.key.localeCompare(b.key))
  const sortedCarriedTaskDeliverySends = [...carriedTaskDeliverySends].sort((a, b) => (
    a.taskKey.localeCompare(b.taskKey) || a.deliveryKey.localeCompare(b.deliveryKey)
  ))
  const sortedCarriedTeamDeliverySends = [...carriedTeamDeliverySends].sort((a, b) => (
    a.taskKey.localeCompare(b.taskKey) || a.deliveryKey.localeCompare(b.deliveryKey)
  ))
  const sortedCarriedGroupDmDispatches = [...carriedGroupDmDispatches].sort((a, b) => (
    a.deliveryKey.localeCompare(b.deliveryKey)
  ))
  const sortedCarriedRemovedMembers = [...carriedRemovedMembersById.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, record]) => ({ key, record }))
  const sortedCarriedInvitations = [...carriedInvitationsById.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, record]) => ({ key, record }))
  const sortedCarriedEnrollments = [...carriedEnrollmentsById.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, record]) => ({ key, record }))
  const sortedCarriedPubReqs = [...carriedPublicationRequestsById.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, record]) => ({ key, record }))
  const carryForwardLedgerPath = outputLedgerPath
  const carryForwardLedgerSha256 = await writeAtomicJson(carryForwardLedgerPath, {
    version: 1,
    domain: domainName,
    lifecycleState: 'active_rollback',
    restoredSchemaVersion: manifest.schemaVersion,
    verifiedBackupSha256: manifest.sha256,
    restoredStateSha256,
    ...(effectiveLedgerIngressSha256 !== undefined ? { ingressRestoredStateSha256: effectiveLedgerIngressSha256 } : {}),
    ...(sortedCarriedSettledDeliveries.length > 0 ? { carriedSettledDeliveries: sortedCarriedSettledDeliveries } : {}),
    ...(sortedCarriedPostBackupDeliveries.length > 0 ? { carriedPostBackupDeliveries: sortedCarriedPostBackupDeliveries } : {}),
    ...(sortedCarriedWebAudit.length > 0 ? { carriedWebDispatchAuditEntries: sortedCarriedWebAudit } : {}),
    ...(sortedCarriedTaskDeliverySends.length > 0 ? { carriedTaskDeliverySends: sortedCarriedTaskDeliverySends } : {}),
    ...(sortedCarriedGroupDmDispatches.length > 0 ? { carriedGroupDmDispatches: sortedCarriedGroupDmDispatches } : {}),
    ...(sortedCarriedTeamDeliverySends.length > 0 ? { carriedTeamDeliverySends: sortedCarriedTeamDeliverySends } : {}),
    ...(sortedCarriedRemovedMembers.length > 0 ? { carriedRemovedMembers: sortedCarriedRemovedMembers } : {}),
    ...(sortedCarriedInvitations.length > 0 ? { carriedInvitationTransitions: sortedCarriedInvitations } : {}),
    ...(sortedCarriedEnrollments.length > 0 ? { carriedEnrollmentTransitions: sortedCarriedEnrollments } : {}),
    ...(sortedCarriedPubReqs.length > 0 ? { carriedPublicationRequestTransitions: sortedCarriedPubReqs } : {}),
    ...(preservedCapabilityDisableOps.length > 0 ? { preservedCapabilityDisableOps } : {}),
    ...(preservedProjectCapabilityDisableOps.length > 0 ? { preservedProjectCapabilityDisableOps } : {}),
    ...(nextRollbackLineage !== undefined ? { upgradeLineage: nextRollbackLineage } : {}),
    recordedAt: nowIso,
    preservedRevocations,
    reconciliation,
    ...(effectiveLedgerIngressReconciliation !== undefined ? { ingressReconciliation: effectiveLedgerIngressReconciliation } : {}),
  }, 0o600)

  let connectorReconciliation: ConnectorRollbackReconciliationSummary | undefined
  if (hasConnectorRecoveryState) {
    const sortedRevokedResources = [...connectorRevokedResourcesById.values()].sort((a, b) => a.resourceId.localeCompare(b.resourceId))
    const sortedConnectorDisables = [...connectorDisablesByKey.values()].sort((a, b) => a.disabledAtSeq - b.disabledAtSeq)
    const sortedConnectorDisableOps = [...connectorDisableOpsById.values()].sort((a, b) => a.operationId.localeCompare(b.operationId))
    const sortedUncertainWrites = [...connectorUncertainWritesById.values()].sort((a, b) => a.writeId.localeCompare(b.writeId))
    const revokedResourceIds = sortedRevokedResources.map(r => r.resourceId)
    const uncertainWriteIds = sortedUncertainWrites.map(w => w.writeId)
    const newerResourceIds = [...connectorNewerResourceIds].sort()
    const newerWriteIds = [...connectorNewerWriteIds].sort()
    const settledWriteIds = [...connectorSettledWriteIds].sort()
    const connectorLedgerSha256 = await writeAtomicJson(outputConnectorLedgerPath, {
      version: 1,
      domain: CLOUD_CONNECTORS_DOMAIN_NAME,
      lifecycleState: 'active_rollback',
      verifiedBackupSha256: manifest.sha256,
      recordedAt: nowIso,
      highestConnectorAuthSeq,
      highestAuditSeq: highestConnectorAuditSeq,
      acknowledgedUncertainWrites,
      revokedResources: sortedRevokedResources,
      capabilityDisables: sortedConnectorDisables,
      disableOps: sortedConnectorDisableOps,
      uncertainWrites: sortedUncertainWrites,
      reconciliation: {
        newerResourceIds,
        revokedResourceIds,
        newerWriteIds,
        uncertainWriteIds,
        settledWriteIds,
        newerAuditCount: connectorNewerAuditCount,
      },
    }, 0o600)
    connectorReconciliation = {
      carryForwardLedgerPath: outputConnectorLedgerPath,
      carryForwardLedgerSha256: connectorLedgerSha256,
      highestConnectorAuthSeq,
      highestAuditSeq: highestConnectorAuditSeq,
      revokedResourceIds,
      capabilityDisables: sortedConnectorDisables,
      uncertainWriteIds,
      newerResourceIds,
      newerWriteIds,
      settledWriteIds,
      newerAuditCount: connectorNewerAuditCount,
      projectedIntoRestoredStore: backupHasConnectorDomain,
      acknowledgedUncertainWrites,
    }
  }

  let scheduleReconciliation: ScheduleRollbackReconciliationSummary | undefined
  if (hasScheduleRecoveryState) {
    const sortedDisabledIdentities = [...scheduleDisabledIdentityIds].sort()
    const sortedRevokedIdentities = [...scheduleRevokedIdentityIds].sort()
    const sortedStops = [...scheduleStopsById.values()].sort((a, b) => a.scheduleRuleId.localeCompare(b.scheduleRuleId))
    const sortedStoppedIds = sortedStops.map(s => s.scheduleRuleId)
    const sortedUncertainOccs = [...scheduleUncertainByKey.values()].sort((a, b) => a.occurrenceKey.localeCompare(b.occurrenceKey))
    const sortedUncertainKeys = sortedUncertainOccs.map(o => o.occurrenceKey)
    const sortedNewerProjScheds = [...newerProjectSchedulesById.values()].sort((a, b) => a.scheduleRuleId.localeCompare(b.scheduleRuleId))
    const sortedNewerProjIds = sortedNewerProjScheds.map(s => s.scheduleRuleId)
    const sortedIdentities = [...scheduleIdentitiesById.values()].sort((a, b) => a.identityId.localeCompare(b.identityId))
    const restoredScheduleVersion = backupScheduleVersion ?? effectiveTargetScheduleSchemaVersion
    const scheduleLedgerSha256 = await writeAtomicJson(outputScheduleLedgerPath, {
      version: 1,
      domain: CLOUD_SCHEDULES_DOMAIN_NAME,
      lifecycleState: 'active_rollback',
      verifiedBackupSha256: manifest.sha256,
      restoredSchemaVersion: restoredScheduleVersion,
      recordedAt: nowIso,
      preservedDisabledIdentityIds: sortedDisabledIdentities,
      preservedRevokedIdentityIds: sortedRevokedIdentities,
      preservedStoppedOrSuspendedScheduleIds: sortedStoppedIds,
      preservedUncertainOccurrenceKeys: sortedUncertainKeys,
      newerProjectScheduleIdsRequiringReconciliation: sortedNewerProjIds,
      preservedIdentities: sortedIdentities,
      preservedCeilings: scheduleCeilingsCarry,
      preservedScheduleStops: sortedStops,
      preservedUncertainOccurrences: sortedUncertainOccs,
      newerProjectSchedules: sortedNewerProjScheds,
    }, 0o600)
    scheduleReconciliation = {
      carryForwardLedgerPath: outputScheduleLedgerPath,
      carryForwardLedgerSha256: scheduleLedgerSha256,
      previousSchemaVersion: newerScheduleVersion ?? null,
      restoredSchemaVersion: backupScheduleVersion ?? null,
      preservedDisabledIdentityIds: sortedDisabledIdentities,
      preservedRevokedIdentityIds: sortedRevokedIdentities,
      preservedStoppedOrSuspendedScheduleIds: sortedStoppedIds,
      preservedUncertainOccurrenceKeys: sortedUncertainKeys,
      newerProjectScheduleIdsRequiringReconciliation: sortedNewerProjIds,
      projectedIntoRestoredStore: backupScheduleVersion !== undefined && effectiveTargetScheduleSchemaVersion <= CLOUD_SCHEDULES_SCHEMA_V1,
    }
  }

  return {
    restoredSqlitePath: options.outputSqlitePath,
    restoredSchemaVersion: manifest.schemaVersion,
    verifiedBackupSha256: manifest.sha256,
    carryForwardLedgerPath,
    carryForwardLedgerSha256,
    preservedRevocations,
    reconciliation,
    ...(ingressReconciliation !== undefined ? { ingressReconciliation } : {}),
    snapshotReconciliation,
    ...(connectorReconciliation !== undefined ? { connectorReconciliation } : {}),
    ...(scheduleReconciliation !== undefined ? { scheduleReconciliation } : {}),
  }
}

/** Input options for recovering an `im_cloud_schedules` v2 SQLite store back to a verified v1 backup. */
export interface ScheduleRollbackRecoveryOptions {
  /** Verified pre-upgrade v1 SQLite backup file path. */
  readonly backupSqlitePath: string
  /** Current v2 SQLite file containing newer records, revocations, or disabled identities. */
  readonly currentSqlitePath: string
  /** Target output SQLite path for the recovered v1 store. */
  readonly outputSqlitePath: string
  /** Target JSON path where preserved v2 revocations and reconciliation findings are recorded. */
  readonly carryForwardLedgerPath: string
  /** Explicit operator confirmation acknowledging binary downgrade and manual reconciliation. */
  readonly operatorConfirmed: boolean
}

/** Summary emitted by {@link recoverScheduleStoreForBinaryRollback}. */
export interface ScheduleRollbackRecoveryResult {
  readonly restoredSqlitePath: string
  readonly restoredSchemaVersion: number
  readonly carryForwardLedgerPath: string
  readonly carryForwardLedgerSha256: string
  readonly preservedDisabledIdentityIds: readonly string[]
  readonly preservedRevokedIdentityIds: readonly string[]
  readonly preservedStoppedOrSuspendedScheduleIds: readonly string[]
  readonly preservedUncertainOccurrenceKeys: readonly string[]
  readonly newerProjectScheduleIdsRequiringReconciliation: readonly string[]
}

/**
 * Operator-confirmed recovery of an `im_cloud_schedules` v2 store back to a verified v1 pre-upgrade
 * backup. Fails closed without explicit `operatorConfirmed: true`, refuses non-v1 backups, preserves
 * acknowledged stops/suspensions and uncertain occurrence holds onto matching v1 rows, and writes a
 * durable carry-forward ledger of disabled/revoked identities and newer v2 project schedules requiring
 * reconciliation on re-upgrade.
 *
 * @param options - Pre-upgrade v1 backup, current v2 store, output paths, and operator confirmation.
 * @returns Structured recovery summary with preserved revocations and reconciliation items.
 */
export async function recoverScheduleStoreForBinaryRollback(
  options: ScheduleRollbackRecoveryOptions,
): Promise<ScheduleRollbackRecoveryResult> {
  if (!options.operatorConfirmed) {
    throw new Error('OPERATOR_CONFIRMATION_REQUIRED: Explicit operator confirmation is required to recover a v2 schedule store to v1')
  }
  await mkdir(dirname(options.outputSqlitePath), { recursive: true, mode: 0o700 })
  const stagingPath = `${options.outputSqlitePath}.recovering-${randomUUID().slice(0, 8)}`
  await copyFile(options.backupSqlitePath, stagingPath)
  await chmod(stagingPath, 0o600)

  const disabledIdentityIds: string[] = []
  const revokedIdentityIds: string[] = []
  const stoppedOrSuspendedScheduleIds: string[] = []
  const uncertainOccurrenceKeys: string[] = []
  const newerProjectScheduleIds: string[] = []
  const currentSchedulesById = new Map<string, CloudScheduleRecord>()
  const currentUncertainOccurrences = new Map<string, CloudScheduleOccurrenceRecord>()
  const currentIdentities: ProjectAgentIdentityRecord[] = []

  const curDb = new DatabaseSync(options.currentSqlitePath, { readOnly: true, timeout: 5000 })
  try {
    const curUnit = curDb.prepare('SELECT version FROM units WHERE name = ?').get(CLOUD_SCHEDULES_DOMAIN_NAME)
    if (curUnit !== undefined && typeof curUnit.version === 'number' && curUnit.version > CLOUD_SCHEDULES_SCHEMA_V2) {
      throw new Error(`Unsupported schedule store version v${curUnit.version} (max v${CLOUD_SCHEDULES_SCHEMA_V2})`)
    }
    const idTable = `u_${CLOUD_SCHEDULES_DOMAIN_NAME}_identities`
    const idRows = tableExists(curDb, CLOUD_SCHEDULES_DOMAIN_NAME, 'identities')
      ? curDb.prepare(`SELECT value FROM "${idTable}"`).all()
      : []
    for (const row of idRows) {
      if (typeof row.value !== 'string') continue
      const parsed = projectAgentIdentityRecordSchema.safeParse(JSON.parse(row.value))
      if (!parsed.success) continue
      currentIdentities.push(parsed.data)
      if (parsed.data.status === 'disabled') disabledIdentityIds.push(parsed.data.identityId)
      if (parsed.data.status === 'revoked') revokedIdentityIds.push(parsed.data.identityId)
    }
    const schedTable = `u_${CLOUD_SCHEDULES_DOMAIN_NAME}_schedules`
    const schedRows = tableExists(curDb, CLOUD_SCHEDULES_DOMAIN_NAME, 'schedules')
      ? curDb.prepare(`SELECT value FROM "${schedTable}"`).all()
      : []
    for (const row of schedRows) {
      if (typeof row.value !== 'string') continue
      const parsed = cloudScheduleRecordSchema.safeParse(JSON.parse(row.value))
      if (!parsed.success) continue
      currentSchedulesById.set(parsed.data.scheduleRuleId, parsed.data)
      if (parsed.data.state === 'stopped' || parsed.data.state === 'suspended') {
        stoppedOrSuspendedScheduleIds.push(parsed.data.scheduleRuleId)
      }
      if (parsed.data.ownershipKind === 'project_owned') {
        newerProjectScheduleIds.push(parsed.data.scheduleRuleId)
      }
    }
    const occTable = `u_${CLOUD_SCHEDULES_DOMAIN_NAME}_occurrences`
    const occRows = tableExists(curDb, CLOUD_SCHEDULES_DOMAIN_NAME, 'occurrences')
      ? curDb.prepare(`SELECT value FROM "${occTable}"`).all()
      : []
    for (const row of occRows) {
      if (typeof row.value !== 'string') continue
      const parsed = cloudScheduleOccurrenceRecordSchema.safeParse(JSON.parse(row.value))
      if (!parsed.success) continue
      if (parsed.data.deliveryStatus === 'uncertain' || parsed.data.deliveryStatus === 'sending') {
        uncertainOccurrenceKeys.push(parsed.data.occurrenceKey)
        currentUncertainOccurrences.set(parsed.data.occurrenceKey, parsed.data)
      }
    }
  } finally {
    curDb.close()
  }

  const outDb = new DatabaseSync(stagingPath, { timeout: 5000 })
  try {
    const backupUnit = outDb.prepare('SELECT version FROM units WHERE name = ?').get(CLOUD_SCHEDULES_DOMAIN_NAME)
    if (backupUnit === undefined || backupUnit.version !== CLOUD_SCHEDULES_SCHEMA_V1) {
      throw new Error(
        `BACKUP_SCHEMA_INVALID: Expected verified v${CLOUD_SCHEDULES_SCHEMA_V1} backup for '${CLOUD_SCHEDULES_DOMAIN_NAME}', got v${String(backupUnit?.version ?? 'missing')}`,
      )
    }
    outDb.exec('BEGIN IMMEDIATE')
    try {
      const outSchedTable = `u_${CLOUD_SCHEDULES_DOMAIN_NAME}_schedules`
      const outOccTable = `u_${CLOUD_SCHEDULES_DOMAIN_NAME}_occurrences`
      const nowIso = new Date().toISOString()
      const backupScheduleIds = new Set<string>()
      // Carry forward acknowledged stops/suspensions onto any overlapping v1 schedules so rollback never revives stopped schedules.
      const backupSchedRows = tableExists(outDb, CLOUD_SCHEDULES_DOMAIN_NAME, 'schedules')
        ? outDb.prepare(`SELECT key, value FROM "${outSchedTable}"`).all()
        : []
      for (const row of backupSchedRows) {
        if (typeof row.key !== 'string' || typeof row.value !== 'string') continue
        backupScheduleIds.add(row.key)
        const current = currentSchedulesById.get(row.key)
        if (!current) continue
        if (current.state === 'stopped' || current.state === 'suspended') {
          const parsedBackup = z.record(z.string(), z.unknown()).parse(JSON.parse(row.value))
          const projectedV1 = projectScheduleRecordToV1(parsedBackup, {
            state: current.state,
            stopReason: current.stopReason,
            stoppedByMemberId: current.stoppedByMemberId,
            stoppedAt: current.stoppedAt,
            updatedAt: current.updatedAt,
          }, nowIso)
          outDb.prepare(`UPDATE "${outSchedTable}" SET value = ? WHERE key = ?`).run(
            JSON.stringify(projectedV1),
            row.key,
          )
        }
      }
      // Preserve uncertain occurrence holds onto overlapping AND post-backup occurrences for surviving v1 schedules
      // so rollback never auto-replays uncertain sends!
      if (tableExists(outDb, CLOUD_SCHEDULES_DOMAIN_NAME, 'occurrences')) {
        for (const [occKey, occ] of currentUncertainOccurrences.entries()) {
          if (!backupScheduleIds.has(occ.scheduleRuleId)) continue
          const projectedV1Occ = projectOccurrenceRecordToV1(occ, nowIso)
          outDb.prepare(
            `INSERT INTO "${outOccTable}" (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          ).run(occKey, JSON.stringify(projectedV1Occ))
        }
      }
      outDb.exec('COMMIT')
    } catch (error) {
      try {
        outDb.exec('ROLLBACK')
      } catch (_rollbackErr) {
        // Already rolled back.
      }
      throw error
    }
  } finally {
    outDb.close()
  }

  await rename(stagingPath, options.outputSqlitePath)
  const sortedDisabled = [...new Set(disabledIdentityIds)].sort()
  const sortedRevoked = [...new Set(revokedIdentityIds)].sort()
  const sortedStopped = [...new Set(stoppedOrSuspendedScheduleIds)].sort()
  const sortedUncertain = [...new Set(uncertainOccurrenceKeys)].sort()
  const sortedNewerProject = [...new Set(newerProjectScheduleIds)].sort()
  const carryForwardLedgerSha256 = await writeAtomicJson(options.carryForwardLedgerPath, {
    version: 1,
    domain: CLOUD_SCHEDULES_DOMAIN_NAME,
    lifecycleState: 'active_rollback',
    restoredSchemaVersion: CLOUD_SCHEDULES_SCHEMA_V1,
    recordedAt: new Date().toISOString(),
    preservedDisabledIdentityIds: sortedDisabled,
    preservedRevokedIdentityIds: sortedRevoked,
    preservedStoppedOrSuspendedScheduleIds: sortedStopped,
    preservedUncertainOccurrenceKeys: sortedUncertain,
    newerProjectScheduleIdsRequiringReconciliation: sortedNewerProject,
    preservedIdentities: currentIdentities,
    preservedScheduleStops: [...currentSchedulesById.values()]
      .filter(s => s.state === 'stopped' || s.state === 'suspended')
      .map(s => ({
        scheduleRuleId: s.scheduleRuleId,
        state: s.state as 'stopped' | 'suspended',
        stopReason: s.stopReason,
        stoppedByMemberId: s.stoppedByMemberId,
        stoppedAt: s.stoppedAt,
        updatedAt: s.updatedAt,
      })),
    preservedUncertainOccurrences: [...currentUncertainOccurrences.values()],
    newerProjectSchedules: [...currentSchedulesById.values()].filter(s => s.ownershipKind === 'project_owned'),
  }, 0o600)

  return {
    restoredSqlitePath: options.outputSqlitePath,
    restoredSchemaVersion: CLOUD_SCHEDULES_SCHEMA_V1,
    carryForwardLedgerPath: options.carryForwardLedgerPath,
    carryForwardLedgerSha256,
    preservedDisabledIdentityIds: sortedDisabled,
    preservedRevokedIdentityIds: sortedRevoked,
    preservedStoppedOrSuspendedScheduleIds: sortedStopped,
    preservedUncertainOccurrenceKeys: sortedUncertain,
    newerProjectScheduleIdsRequiringReconciliation: sortedNewerProject,
  }
}

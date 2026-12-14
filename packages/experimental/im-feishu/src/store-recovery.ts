/**
 * Verified pre-upgrade SQLite store backup, successor-format unit upgrade stamping,
 * and fail-closed explicit operator binary-rollback recovery preserving all acknowledged
 * revocations and projecting legacy-enforced fail-closed state across tenant and ingress stores.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/store-recovery
 */

import { createHash, randomUUID } from 'node:crypto'
import { copyFile, lstat, mkdir, open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import {
  CLOUD_DEPLOYMENT_DOMAIN_NAME,
  CLOUD_DEPLOYMENT_SCHEMA_VERSION,
  type BoundFeishuGroupRoute,
} from './cloud-deployment-store.ts'
import {
  capabilityDisableStateSchema,
  type CapabilityDisableState,
  type CloudReleaseManifest,
} from './cloud-release.ts'
import {
  INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME,
  INGRESS_DEPLOYMENT_ROUTE_SCHEMA_VERSION,
  ingressPreparedRequestSchema,
  ingressTenantRouteStateSchema,
  type IngressGenerationSnapshot,
  type IngressTenantRouteState,
} from './ingress-route-state.ts'
import { TENANT_RECEIPT_DOMAIN_NAME } from './storage.ts'

const REVOKED_TOMBSTONE_TENANT_ID = '__revoked_before_binary_rollback__'
const REVOKED_TOMBSTONE_PROJECT_CODE = '__revoked__'
const REVOKED_TOMBSTONE_SNAPSHOT_VERSION = 'revoked-before-binary-rollback'
const REVOKED_TOMBSTONE_SNAPSHOT_PATH = '/nonexistent/revoked-before-binary-rollback'
const REVOKED_TOMBSTONE_MANIFEST_VERSION = 999_999
const REVOKED_TOMBSTONE_PROTOCOL_VERSION = 999_999
const SHA256_HEX_RE = /^[0-9a-f]{64}$/

/** Validated manifest written beside each verified pre-upgrade SQLite backup. */
export const storeBackupManifestSchema = z.object({
  version: z.literal(1),
  domain: z.string().min(1),
  schemaVersion: z.number().int().nonnegative(),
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

/** Acknowledged revocations extracted from a newer successor-format store during binary rollback. */
export interface PreservedRevocationsSummary {
  readonly highestAuthorizationSeq: number
  readonly capabilityDisables: readonly CapabilityDisableState[]
  readonly revokedRevisionIds: readonly string[]
  readonly appliedRevokedRevisionIds: readonly string[]
  readonly revokedDeviceIds: readonly string[]
  readonly removedMemberIds: readonly string[]
  readonly revokedParticipantGrantIds: readonly string[]
  readonly revokedAdminTokenIds: readonly string[]
  readonly disabledRouteIds: readonly string[]
  readonly withdrawnSharedEmployeeIds: readonly string[]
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
  let info
  try {
    info = await lstat(path)
  } catch {
    throw new StoreRecoveryError(missingCode, `SQLite file '${path}' does not exist`)
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new StoreRecoveryError(
      missingCode === 'BACKUP_MISSING' ? 'BACKUP_INTEGRITY_FAILED' : 'STORE_INVALID',
      `SQLite path '${path}' must be a regular file, not a symlink or directory`,
    )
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

function buildFailClosedV4Manifest(tenantId: string, projectCode: string): CloudReleaseManifest {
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
      dmMode: 'disabled',
      groupReadable: false,
      groupDeliveryPolicy: 'dm_only',
      approvers: [],
      readers: [],
    },
  }
}

function stripV5FieldsFromPublicationRequest(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...record }
  if (typeof out.diffSummary === 'object' && out.diffSummary !== null && !Array.isArray(out.diffSummary)) {
    const diffCopy = { ...(out.diffSummary as Record<string, unknown>) }
    delete diffCopy.capabilityDiffs
    out.diffSummary = diffCopy
  }
  if (typeof out.decision === 'object' && out.decision !== null && !Array.isArray(out.decision)) {
    const decCopy = { ...(out.decision as Record<string, unknown>) }
    delete decCopy.approvedAtSeq
    out.decision = decCopy
  }
  return out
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

const carryForwardLedgerSchema = z.object({
  version: z.literal(1),
  domain: z.string().min(1),
  preservedRevocations: z.object({
    highestAuthorizationSeq: z.number().int().nonnegative(),
    capabilityDisables: z.array(capabilityDisableStateSchema),
    revokedRevisionIds: z.array(z.string().min(1)),
    withdrawnSharedEmployeeIds: z.array(z.string().min(1)).optional(),
  }),
})

async function reapplyCarryForwardLedgerOnUpgrade(
  db: DatabaseSync,
  sqlitePath: string,
  domainName: string,
): Promise<void> {
  const ledgerPath = join(dirname(sqlitePath), 'revocations-carryforward.json')
  let info
  try {
    info = await lstat(ledgerPath)
  } catch {
    return
  }
  if (info.isSymbolicLink() || !info.isFile()) return
  let parsed
  try {
    parsed = carryForwardLedgerSchema.safeParse(JSON.parse(await readFile(ledgerPath, 'utf8')))
  } catch {
    return
  }
  if (!parsed.success || parsed.data.domain !== domainName) return
  const {
    highestAuthorizationSeq,
    capabilityDisables,
    revokedRevisionIds,
    withdrawnSharedEmployeeIds = [],
  } = parsed.data.preservedRevocations
  if (highestAuthorizationSeq > 0) {
    const authPhysical = ensureDomainTable(db, domainName, 'capability_auth_state')
    const existingRow = db.prepare(`SELECT value FROM "${authPhysical}" WHERE key = 'current'`).get() as
      | { readonly value: string }
      | undefined
    let currentSeq = 0
    let tenantId = 'tenant-a'
    if (existingRow !== undefined) {
      try {
        const obj = JSON.parse(existingRow.value) as Record<string, unknown>
        if (typeof obj.authorizationSeq === 'number') currentSeq = obj.authorizationSeq
        if (typeof obj.tenantId === 'string' && obj.tenantId.length > 0) tenantId = obj.tenantId
      } catch {
        // Replace malformed singleton below.
      }
    } else {
      const activeEntries = readTableEntries(db, domainName, 'active_state')
      const activeCurrent = activeEntries.get('current')
      if (typeof activeCurrent?.tenantId === 'string' && activeCurrent.tenantId.length > 0) {
        tenantId = activeCurrent.tenantId
      }
    }
    if (highestAuthorizationSeq > currentSeq) {
      db.prepare(`INSERT INTO "${authPhysical}" (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
        .run('current', JSON.stringify({
          id: 'current',
          tenantId,
          authorizationSeq: highestAuthorizationSeq,
          updatedAt: new Date().toISOString(),
        }))
    }
  }
  if (capabilityDisables.length > 0) {
    const disablesPhysical = ensureDomainTable(db, domainName, 'capability_disables')
    const activeEntries = readTableEntries(db, domainName, 'active_state')
    const tenantId = typeof activeEntries.get('current')?.tenantId === 'string'
      ? String(activeEntries.get('current')?.tenantId)
      : 'tenant-a'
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
            tenantId,
            disabledByDeviceId: null,
            disabledBySessionId: null,
          }))
      }
    }
  }
  if (revokedRevisionIds.length > 0) {
    const existingRevs = readTableEntries(db, domainName, 'revisions')
    const nowIso = new Date().toISOString()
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
  if (withdrawnSharedEmployeeIds.length > 0) {
    const existingShared = readTableEntries(db, domainName, 'shared_employees')
    for (const empId of withdrawnSharedEmployeeIds) {
      const existing = existingShared.get(empId)
      if (existing !== undefined && existing.withdrawn !== true) {
        upsertTableRowIfExists(db, domainName, 'shared_employees', empId, {
          ...existing,
          withdrawn: true,
        })
      }
    }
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
 * Create a consistent, SHA-256 verified pre-upgrade backup of the Linux cloud deployment SQLite store.
 *
 * @param options - Source SQLite path, destination backup directory, and optional domain name.
 * @returns Written backup manifest and concrete backup file paths.
 */
export async function createVerifiedStoreBackup(options: {
  readonly sqlitePath: string
  readonly backupDir: string
  readonly domainName?: string | undefined
  readonly now?: (() => Date) | undefined
}): Promise<{
  readonly manifest: StoreBackupManifest
  readonly manifestPath: string
  readonly sqliteBackupPath: string
}> {
  const domainName = options.domainName ?? CLOUD_DEPLOYMENT_DOMAIN_NAME
  await assertRegularNonSymlinkFile(options.sqlitePath, 'STORE_MISSING')
  await mkdir(options.backupDir, { recursive: true, mode: 0o700 })
  const backupFileName = 'store-backup.sqlite'
  const sqliteBackupPath = join(options.backupDir, backupFileName)
  const tempBackup = join(options.backupDir, `.store-backup-${randomUUID()}.sqlite`)
  let schemaVersion: number
  const sourceDb = new DatabaseSync(options.sqlitePath, { readOnly: true })
  try {
    schemaVersion = readUnitVersion(sourceDb, domainName)
    // VACUUM INTO creates a clean, self-contained transactional snapshot even under WAL mode.
    const escapedTarget = tempBackup.replaceAll("'", "''")
    sourceDb.exec(`VACUUM INTO '${escapedTarget}'`)
  } finally {
    sourceDb.close()
  }
  await rename(tempBackup, sqliteBackupPath)
  const { sha256, bytes } = await sha256File(sqliteBackupPath)
  const manifest: StoreBackupManifest = {
    version: 1,
    domain: domainName,
    schemaVersion,
    sourcePath: options.sqlitePath,
    backupFileName,
    sha256,
    bytes,
    createdAt: (options.now?.() ?? new Date()).toISOString(),
  }
  const manifestPath = join(options.backupDir, 'backup-manifest.json')
  await writeAtomicJson(manifestPath, manifest, 0o600)
  return { manifest, manifestPath, sqliteBackupPath }
}

/**
 * Upgrade the `im_cloud_deployment` SQLite unit stamp to the current schema version
 * (`CLOUD_DEPLOYMENT_SCHEMA_VERSION`) ONLY after verifying or creating a pre-upgrade backup,
 * ensuring an older binary cannot silently open a successor-format store.
 *
 * @param options - SQLite path, pre-upgrade backup directory, and optional target schema version.
 * @returns Previous schema version, new schema version, and backup manifest.
 */
export async function upgradeStoreWithVerifiedBackup(options: {
  readonly sqlitePath: string
  readonly backupDir: string
  readonly targetSchemaVersion?: number | undefined
  readonly domainName?: string | undefined
}): Promise<{
  readonly previousSchemaVersion: number
  readonly newSchemaVersion: number
  readonly backup: StoreBackupManifest
}> {
  const domainName = options.domainName ?? CLOUD_DEPLOYMENT_DOMAIN_NAME
  const targetSchemaVersion = options.targetSchemaVersion ?? CLOUD_DEPLOYMENT_SCHEMA_VERSION
  await assertRegularNonSymlinkFile(options.sqlitePath, 'STORE_MISSING')
  const probeDb = new DatabaseSync(options.sqlitePath, { readOnly: true })
  let observedVersion: number
  try {
    observedVersion = readUnitVersion(probeDb, domainName)
  } finally {
    probeDb.close()
  }
  if (observedVersion > targetSchemaVersion) {
    throw new StoreRecoveryError(
      'STORE_VERSION_NEWER',
      `SQLite unit '${domainName}' is stamped version ${observedVersion}, newer than binary schema version ${targetSchemaVersion}; run explicit operator rollback recovery instead`,
    )
  }
  const { manifest } = await createVerifiedStoreBackup({
    sqlitePath: options.sqlitePath,
    backupDir: options.backupDir,
    domainName,
  })
  const db = new DatabaseSync(options.sqlitePath)
  try {
    const current = readUnitVersion(db, domainName)
    if (current > targetSchemaVersion) {
      throw new StoreRecoveryError(
        'STORE_VERSION_NEWER',
        `SQLite unit '${domainName}' advanced to version ${current}, newer than binary schema version ${targetSchemaVersion}`,
      )
    }
    if (current < targetSchemaVersion) {
      db.prepare('UPDATE units SET version = ? WHERE name = ?').run(targetSchemaVersion, domainName)
      if (targetSchemaVersion >= CLOUD_DEPLOYMENT_SCHEMA_VERSION) {
        await reapplyCarryForwardLedgerOnUpgrade(db, options.sqlitePath, domainName)
      }
    }
    checkpointWalBestEffort(db)
    return {
      previousSchemaVersion: current,
      newSchemaVersion: Math.max(current, targetSchemaVersion),
      backup: manifest,
    }
  } finally {
    db.close()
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
}): Promise<EnsureStoreUpgradeResult> {
  const domainName = options.domainName ?? CLOUD_DEPLOYMENT_DOMAIN_NAME
  const targetSchemaVersion = options.targetSchemaVersion ?? CLOUD_DEPLOYMENT_SCHEMA_VERSION
  try {
    await stat(options.sqlitePath)
  } catch {
    return { migrated: false, reason: 'store_absent' }
  }
  await assertRegularNonSymlinkFile(options.sqlitePath, 'STORE_MISSING')
  const probeDb = new DatabaseSync(options.sqlitePath, { readOnly: true })
  let current: number | undefined
  try {
    current = readOptionalUnitVersion(probeDb, domainName)
  } finally {
    probeDb.close()
  }
  if (current === undefined) {
    return { migrated: false, reason: 'unit_absent' }
  }
  if (current === targetSchemaVersion) {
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

async function resolveRollbackPublishRoot(
  explicitPublishRoot: string | undefined,
  outputSqlitePath: string,
  backupRevisions: Map<string, Record<string, unknown>>,
  newerRevisions: Map<string, Record<string, unknown>>,
): Promise<string | null> {
  if (explicitPublishRoot !== undefined) return explicitPublishRoot
  const defaultRoot = join(dirname(outputSqlitePath), 'deployments', 'snapshots')
  const defaultStat = await lstat(defaultRoot).catch((error: unknown) => {
    if (isErrnoCode(error, 'ENOENT')) return null
    throw new StoreRecoveryError(
      'ROLLBACK_PROJECTION_UNSAFE',
      `Snapshot publish root '${defaultRoot}' could not be inspected: ${formatErrorMessage(error)}`,
    )
  })
  if (defaultStat !== null) return defaultRoot

  const inferredCandidates = new Set<string>()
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
      if (candidateStat !== null) return candidate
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
}): Record<string, unknown> {
  return {
    revisionId: params.revisionId,
    tenantId: REVOKED_TOMBSTONE_TENANT_ID,
    projectCode: REVOKED_TOMBSTONE_PROJECT_CODE,
    uploadRequestId: params.uploadRequestId,
    manifestDigest: params.manifestDigest,
    manifest: buildFailClosedV4Manifest(REVOKED_TOMBSTONE_TENANT_ID, REVOKED_TOMBSTONE_PROJECT_CODE),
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
    ...(params.targetSchemaVersion >= CLOUD_DEPLOYMENT_SCHEMA_VERSION && params.revokedAt !== undefined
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
  readonly domainName?: string | undefined
  readonly ingressSqlitePath?: string | undefined
  readonly publishRoot?: string | undefined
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

  // Inspect backup, newer successor-format store, and optional ingress route store read-only.
  const backupDb = new DatabaseSync(sqliteBackupPath, { readOnly: true })
  const newerDb = new DatabaseSync(options.newerSqlitePath, { readOnly: true })
  let backupRevisions: Map<string, Record<string, unknown>>
  let backupRequests: Map<string, Record<string, unknown>>
  let backupDeliveries: Map<string, Record<string, unknown>>
  let backupActiveState: Map<string, Record<string, unknown>>
  let backupGenerations: Map<string, Record<string, unknown>>
  let backupRoutes: Map<string, Record<string, unknown>>
  let backupSharedEmployees: Map<string, Record<string, unknown>>
  let backupSharedSettings: Map<string, unknown>
  let backupReceipts: Map<string, Record<string, unknown>>
  let newerRevisions: Map<string, Record<string, unknown>>
  let newerRequests: Map<string, Record<string, unknown>>
  let newerDeliveries: Map<string, Record<string, unknown>>
  let newerGenerations: Map<string, Record<string, unknown>>
  let newerDisables: Map<string, Record<string, unknown>>
  let newerAuthState: Map<string, Record<string, unknown>>
  let newerDevices: Map<string, Record<string, unknown>>
  let newerMembers: Map<string, Record<string, unknown>>
  let newerParticipants: Map<string, Record<string, unknown>>
  let newerAdminTokens: Map<string, Record<string, unknown>>
  let newerRoutes: Map<string, Record<string, unknown>>
  let newerSharedEmployees: Map<string, Record<string, unknown>>
  let newerSharedSettings: Map<string, unknown>
  let newerWebAudit: Map<string, Record<string, unknown>>
  try {
    const backupVersion = readUnitVersion(backupDb, domainName)
    if (backupVersion !== manifest.schemaVersion) {
      throw new StoreRecoveryError('BACKUP_INTEGRITY_FAILED', 'Backup SQLite unit version disagrees with manifest')
    }
    backupRevisions = readTableEntriesStrict(backupDb, domainName, 'revisions', 'Backup')
    backupRequests = readTableEntriesStrict(backupDb, domainName, 'publication_requests', 'Backup')
    backupDeliveries = readTableEntriesStrict(backupDb, domainName, 'pinned_deliveries', 'Backup')
    backupActiveState = readTableEntriesStrict(backupDb, domainName, 'active_state', 'Backup')
    backupGenerations = readTableEntriesStrict(backupDb, domainName, 'generations', 'Backup')
    backupRoutes = readTableEntriesStrict(backupDb, domainName, 'feishu_routes', 'Backup')
    backupSharedEmployees = readTableEntriesStrict(backupDb, domainName, 'shared_employees', 'Backup')
    backupSharedSettings = readTableRawJson(backupDb, domainName, 'shared_settings')
    backupReceipts = readTableEntries(backupDb, TENANT_RECEIPT_DOMAIN_NAME, 'receipts')

    newerRevisions = readTableEntriesStrict(newerDb, domainName, 'revisions', 'Newer store')
    newerRequests = readTableEntriesStrict(newerDb, domainName, 'publication_requests', 'Newer store')
    newerDeliveries = readTableEntriesStrict(newerDb, domainName, 'pinned_deliveries', 'Newer store')
    newerGenerations = readTableEntriesStrict(newerDb, domainName, 'generations', 'Newer store')
    newerDisables = readTableEntries(newerDb, domainName, 'capability_disables')
    newerAuthState = readTableEntries(newerDb, domainName, 'capability_auth_state')
    newerDevices = readTableEntriesStrict(newerDb, domainName, 'org_devices', 'Newer store')
    newerMembers = readTableEntriesStrict(newerDb, domainName, 'org_members', 'Newer store')
    newerParticipants = readTableEntriesStrict(newerDb, domainName, 'feishu_participants', 'Newer store')
    newerAdminTokens = readTableEntriesStrict(newerDb, domainName, 'admin_tokens', 'Newer store')
    newerRoutes = readTableEntriesStrict(newerDb, domainName, 'feishu_routes', 'Newer store')
    newerSharedEmployees = readTableEntriesStrict(newerDb, domainName, 'shared_employees', 'Newer store')
    newerSharedSettings = readTableRawJson(newerDb, domainName, 'shared_settings')
    newerWebAudit = readTableEntries(newerDb, domainName, 'web_dispatch_audit')
  } finally {
    backupDb.close()
    newerDb.close()
  }

  let highestAuthorizationSeq = 0
  for (const state of newerAuthState.values()) {
    if (typeof state.authorizationSeq === 'number' && state.authorizationSeq > highestAuthorizationSeq) {
      highestAuthorizationSeq = state.authorizationSeq
    }
  }
  const capabilityDisables: CapabilityDisableState[] = []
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
      capabilityDisables.push(parsed.data)
      if (parsed.data.disabledAtSeq > highestAuthorizationSeq) {
        highestAuthorizationSeq = parsed.data.disabledAtSeq
      }
    }
  }

  const revokedRevisionIds: string[] = []
  const revokedRevisionTimestamps = new Map<string, string>()
  const newerRevisionIds: string[] = []
  for (const [key, rev] of newerRevisions) {
    if (rev.revokedAt !== undefined && rev.revokedAt !== null) {
      revokedRevisionIds.push(key)
      revokedRevisionTimestamps.set(key, typeof rev.revokedAt === 'string' ? rev.revokedAt : new Date().toISOString())
    }
    if (!backupRevisions.has(key)) {
      newerRevisionIds.push(key)
    }
  }
  const revokedRevisionSet = new Set(revokedRevisionIds)

  // Fail closed before mutating any output if state cannot be safely projected to the target legacy version.
  if (options.targetSchemaVersion < CLOUD_DEPLOYMENT_SCHEMA_VERSION) {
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

  // Pre-flight inspect and validate ingress-routes.sqlite when provided so any error fails closed cleanly.
  const backupActiveCurrent = backupActiveState.get('current')
  let tenantId: string | null = typeof backupActiveCurrent?.tenantId === 'string' && backupActiveCurrent.tenantId.length > 0
    ? backupActiveCurrent.tenantId
    : null
  if (tenantId === null) {
    for (const rev of backupRevisions.values()) {
      if (typeof rev.tenantId === 'string' && rev.tenantId.length > 0 && rev.tenantId !== REVOKED_TOMBSTONE_TENANT_ID) {
        tenantId = rev.tenantId
        break
      }
    }
  }

  let existingIngressRoute: IngressTenantRouteState | undefined
  const existingIngressPrepared = new Map<string, z.infer<typeof ingressPreparedRequestSchema>>()
  if (options.ingressSqlitePath !== undefined) {
    const ingressProbe = new DatabaseSync(options.ingressSqlitePath, { readOnly: true })
    try {
      const ingressVersion = readUnitVersion(ingressProbe, INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME)
      if (ingressVersion > INGRESS_DEPLOYMENT_ROUTE_SCHEMA_VERSION) {
        throw new StoreRecoveryError(
          'ROLLBACK_PROJECTION_UNSAFE',
          `Ingress route SQLite unit '${INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME}' is version ${ingressVersion}, newer than supported version ${INGRESS_DEPLOYMENT_ROUTE_SCHEMA_VERSION}`,
        )
      }
      const rawRoutes = readTableEntriesStrict(ingressProbe, INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME, 'active_routes', 'Ingress store')
      if (tenantId !== null) {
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
      }
      const rawPrepared = readTableEntriesStrict(ingressProbe, INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME, 'prepared_requests', 'Ingress store')
      for (const [reqId, rawReq] of rawPrepared) {
        if (tenantId !== null && rawReq.tenantId !== tenantId) continue
        const parsedReq = ingressPreparedRequestSchema.safeParse(rawReq)
        if (!parsedReq.success) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Ingress prepared_requests entry '${reqId}' failed schema validation and cannot be safely projected`,
          )
        }
        existingIngressPrepared.set(reqId, parsedReq.data)
      }
    } finally {
      ingressProbe.close()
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

  // Validate output target path and snapshot publish root before creating staged temp outputs.
  try {
    const outStat = await lstat(options.outputSqlitePath)
    if (outStat.isSymbolicLink() || !outStat.isFile()) {
      throw new StoreRecoveryError('STORE_INVALID', `Output SQLite path '${options.outputSqlitePath}' must be a regular file`)
    }
  } catch (error) {
    if (error instanceof StoreRecoveryError) throw error
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  const publishRoot = await resolveRollbackPublishRoot(
    options.publishRoot,
    options.outputSqlitePath,
    backupRevisions,
    newerRevisions,
  )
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

  const nowIso = new Date().toISOString()
  const appliedRevokedRevisionIds: string[] = []
  const withdrawnSharedEmployeeIds: string[] = []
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

  const tempOutput = `${options.outputSqlitePath}.recover-${randomUUID()}`
  let tempIngressOutput: string | undefined
  let ingressReconciliation: IngressRollbackReconciliationSummary | undefined

  try {
    await copyFile(sqliteBackupPath, tempOutput)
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
      for (const [key, member] of removedMembers) {
        upsertTableRowIfExists(restoredDb, domainName, 'org_members', key, member)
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
          ...(options.targetSchemaVersion >= CLOUD_DEPLOYMENT_SCHEMA_VERSION ? { revokedAt } : {}),
        }
        if (upsertTableRowIfExists(restoredDb, domainName, 'revisions', key, tombstoneRev)) {
          appliedRevokedRevisionIds.push(key)
          remainingTenantRevisionIds.delete(key)
        }
      }

      // Withdraw shared employees that point to a revoked revision or were withdrawn on v5,
      // and strip revoked revision IDs from historical publishedRevisionIds pins.
      for (const [empId, backupEntry] of backupSharedEmployees) {
        const empObj = typeof backupEntry.employee === 'object' && backupEntry.employee !== null && !Array.isArray(backupEntry.employee)
          ? backupEntry.employee as Record<string, unknown>
          : null
        const empRevId = typeof empObj?.revisionId === 'string' ? empObj.revisionId : null
        const newerEntry = newerSharedEmployees.get(empId)
        const withdrawnOnNewer = newerEntry?.withdrawn === true
        const currentRevRevoked = empRevId !== null && revokedRevisionSet.has(empRevId)
        const rawPins = Array.isArray(backupEntry.publishedRevisionIds)
          ? backupEntry.publishedRevisionIds.filter((id): id is string => typeof id === 'string')
          : []
        const filteredPins = rawPins.filter(id => !revokedRevisionSet.has(id))
        const pinsChanged = filteredPins.length !== rawPins.length
        const nextWithdrawn = backupEntry.withdrawn === true || withdrawnOnNewer || currentRevRevoked
        if (nextWithdrawn !== (backupEntry.withdrawn === true) || pinsChanged) {
          upsertTableRowIfExists(restoredDb, domainName, 'shared_employees', empId, {
            ...backupEntry,
            withdrawn: nextWithdrawn,
            publishedRevisionIds: filteredPins,
          })
        }
        if (nextWithdrawn && (withdrawnOnNewer || currentRevRevoked)) {
          withdrawnSharedEmployeeIds.push(empId)
        }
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
        if (status === 'pending' && newerReq?.status === 'rejected') {
          const projected = options.targetSchemaVersion < CLOUD_DEPLOYMENT_SCHEMA_VERSION
            ? stripV5FieldsFromPublicationRequest(newerReq)
            : newerReq
          upsertTableRowIfExists(restoredDb, domainName, 'publication_requests', reqKey, projected)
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

      // Suppress pre-upgrade queued/outbox pinned deliveries belonging to revoked revisions so v4
      // authorizePublishedResult returns decision='deny' for both private DM and group paths, and
      // mark unsettled execution receipts as failed so stale reply text is not re-served.
      for (const [deliveryKey, pin] of backupDeliveries) {
        if (typeof pin.revisionId !== 'string' || !revokedRevisionSet.has(pin.revisionId)) continue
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
        if (options.targetSchemaVersion < CLOUD_DEPLOYMENT_SCHEMA_VERSION) {
          delete updatedPin.audienceScope
          delete updatedPin.webCapabilityRevoked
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
            const nextGen = highestGenerationInState(
              backupActiveCurrent,
              backupGenerations,
              newerGenerations,
              existingIngressRoute,
            ) + 1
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
              lastError: 'Active revision revoked before binary rollback; publish and activate a replacement revision',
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

      for (const [key, newerRev] of newerRevisions) {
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
        const tombstone = buildReservationTombstoneRevision({
          revisionId: key,
          snapshotVersion: reservedSnapVer,
          manifestDigest: rawDigest,
          createdAt,
          uploadRequestId: `reserved-before-binary-rollback:${key}`,
          lastError: wasRevoked
            ? `Revoked before binary rollback (revokedAt: ${revokedAt})`
            : 'Created on newer release before binary rollback; reserved to prevent revision and snapshot reuse',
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

      checkpointWalBestEffort(restoredDb)
    } finally {
      restoredDb.close()
    }

    // Reconcile ingress-routes.sqlite into a staged temp file before committing either output atomically.
    if (options.ingressSqlitePath !== undefined) {
      const ingressBackupDir = join(options.backupDir, 'ingress-pre-rollback')
      const ingressBackup = await createVerifiedStoreBackup({
        sqlitePath: options.ingressSqlitePath,
        backupDir: ingressBackupDir,
        domainName: INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME,
      })
      tempIngressOutput = `${options.ingressSqlitePath}.recover-${randomUUID()}`
      await copyFile(options.ingressSqlitePath, tempIngressOutput)
      const ingressDb = new DatabaseSync(tempIngressOutput)
      const purgedIngressGens: number[] = []
      const purgedInFlight: string[] = []
      const removedPrepared: string[] = []
      let ingressUpdated = false
      let finalIngressActiveRevId: string | null = existingIngressRoute?.activeRevisionId ?? null
      let finalIngressActiveGen: number | null = existingIngressRoute?.activeGeneration ?? null
      let finalIngressEnabled: boolean | null = existingIngressRoute?.activeIngressEnabled ?? null

      try {
        if (tenantId !== null && existingIngressRoute !== undefined && restoredActiveRevId !== null && restoredActiveGen !== null) {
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

        for (const [reqId, req] of existingIngressPrepared) {
          const shouldDelete = revokedRevisionSet.has(req.revisionId)
            || (req.committedAt === null && !remainingTenantRevisionIds.has(req.revisionId))
          if (shouldDelete && deleteTableRowIfExists(ingressDb, INGRESS_DEPLOYMENT_ROUTE_DOMAIN_NAME, 'prepared_requests', reqId)) {
            removedPrepared.push(reqId)
            ingressUpdated = true
          }
        }
        checkpointWalBestEffort(ingressDb)
      } finally {
        ingressDb.close()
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
      }
    }

    // Stage publishRoot/current reconciliation before committing SQLite outputs so write failures abort cleanly.
    const currentPointerFile = publishRoot !== null ? join(publishRoot, 'current') : null
    const needsCurrentPointerChange = publishRootExists
      && currentPointerFile !== null
      && previousCurrentPointer !== reconciledCurrentPointer
    if (needsCurrentPointerChange && publishRoot !== null) {
      if (previousCurrentPointer !== null) {
        currentPointerBackupPath = join(options.backupDir, 'publish-current-pre-rollback.txt')
        try {
          await writeAtomicTextFile(currentPointerBackupPath, `${previousCurrentPointer}\n`, 0o600)
        } catch (error) {
          throw new StoreRecoveryError(
            'ROLLBACK_PROJECTION_UNSAFE',
            `Unable to back up snapshot current pointer to '${currentPointerBackupPath}': ${error instanceof Error ? error.message : String(error)}`,
          )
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
      await rename(tempIngressOutput, options.ingressSqlitePath)
      await removeWalSidecars(options.ingressSqlitePath)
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

  const preservedRevocations: PreservedRevocationsSummary = {
    highestAuthorizationSeq,
    capabilityDisables: capabilityDisables.sort((a, b) => a.disabledAtSeq - b.disabledAtSeq),
    revokedRevisionIds: revokedRevisionIds.sort(),
    appliedRevokedRevisionIds: appliedRevokedRevisionIds.sort(),
    revokedDeviceIds: revokedDevices.map(([k]) => k).sort(),
    removedMemberIds: removedMembers.map(([k]) => k).sort(),
    revokedParticipantGrantIds: revokedParticipants.map(([k]) => k).sort(),
    revokedAdminTokenIds: revokedAdminTokens.map(([k]) => k).sort(),
    disabledRouteIds: disabledRoutes.map(([k]) => k).sort(),
    withdrawnSharedEmployeeIds: withdrawnSharedEmployeeIds.sort(),
    suppressedPinnedDeliveryKeys: suppressedPinnedDeliveryKeys.sort(),
    purgedGenerationNumbers: purgedGenerationNumbers.sort((a, b) => a - b),
  }
  const reconciliation: RollbackReconciliationReport = {
    newerRevisionIds: newerRevisionIds.sort(),
    newerPublicationRequestIds: newerPublicationRequestIds.sort(),
    changedPublicationRequestIds: changedPublicationRequestIds.sort(),
    newerPinnedDeliveryKeys: newerPinnedDeliveryKeys.sort(),
    newerWebDispatchAuditCount: newerWebAudit.size,
  }
  const carryForwardLedgerPath = join(dirname(options.outputSqlitePath), 'revocations-carryforward.json')
  const carryForwardLedgerSha256 = await writeAtomicJson(carryForwardLedgerPath, {
    version: 1,
    domain: domainName,
    restoredSchemaVersion: manifest.schemaVersion,
    verifiedBackupSha256: manifest.sha256,
    recordedAt: nowIso,
    preservedRevocations,
    reconciliation,
    ...(ingressReconciliation !== undefined ? { ingressReconciliation } : {}),
  }, 0o600)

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
  }
}

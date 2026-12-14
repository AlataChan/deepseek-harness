/**
 * Verified pre-upgrade SQLite store backup, successor-format unit upgrade stamping,
 * and fail-closed explicit operator binary-rollback recovery preserving all acknowledged
 * revocations and reporting newer records requiring reconciliation.
 *
 * @module @deepseek-ai/dsh-experimental-im-feishu/store-recovery
 */

import { createHash, randomUUID } from 'node:crypto'
import { copyFile, lstat, mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import {
  CLOUD_DEPLOYMENT_DOMAIN_NAME,
  CLOUD_DEPLOYMENT_SCHEMA_VERSION,
} from './cloud-deployment-store.ts'
import { capabilityDisableStateSchema, type CapabilityDisableState } from './cloud-release.ts'

/** Validated manifest written beside each verified pre-upgrade SQLite backup. */
export const storeBackupManifestSchema = z.object({
  version: z.literal(1),
  domain: z.string().min(1),
  schemaVersion: z.number().int().nonnegative(),
  sourcePath: z.string().min(1),
  backupFileName: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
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
      | 'STORE_VERSION_NEWER',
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
}

/** Newer records created after the pre-upgrade backup that require explicit operator reconciliation. */
export interface RollbackReconciliationReport {
  readonly newerRevisionIds: readonly string[]
  readonly newerPublicationRequestIds: readonly string[]
  readonly changedPublicationRequestIds: readonly string[]
  readonly newerPinnedDeliveryKeys: readonly string[]
  readonly newerWebDispatchAuditCount: number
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

const carryForwardLedgerSchema = z.object({
  version: z.literal(1),
  domain: z.string().min(1),
  preservedRevocations: z.object({
    highestAuthorizationSeq: z.number().int().nonnegative(),
    capabilityDisables: z.array(capabilityDisableStateSchema),
    revokedRevisionIds: z.array(z.string().min(1)),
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
  const { highestAuthorizationSeq, capabilityDisables, revokedRevisionIds } = parsed.data.preservedRevocations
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
      // Skip unparseable rows during read-only inspection.
    }
  }
  return out
}

function upsertTableRowIfExists(
  db: DatabaseSync,
  domainName: string,
  table: string,
  key: string,
  value: Record<string, unknown>,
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

/**
 * Explicit operator binary-rollback recovery. Verifies the pre-upgrade SQLite backup's
 * SHA-256 digest and schema compatibility, extracts ALL acknowledged revocations and newer
 * records from the successor-format store (read-only), restores the verified backup with
 * schema-compatible revocations re-applied, writes a digest-verified carry-forward ledger
 * for successor-only revocations, and reports all newer records requiring reconciliation.
 *
 * @param options - Backup directory, successor-format SQLite path, restored output path, and target binary schema version.
 * @returns Complete verified recovery and reconciliation receipt.
 */
export async function recoverStoreForBinaryRollback(options: {
  readonly backupDir: string
  readonly newerSqlitePath: string
  readonly outputSqlitePath: string
  readonly targetSchemaVersion: number
  readonly domainName?: string | undefined
}): Promise<BinaryRollbackRecoveryResult> {
  const domainName = options.domainName ?? CLOUD_DEPLOYMENT_DOMAIN_NAME
  const manifestPath = join(options.backupDir, 'backup-manifest.json')
  let manifestRaw: string
  try {
    manifestRaw = await readFile(manifestPath, 'utf8')
  } catch {
    throw new StoreRecoveryError('BACKUP_MISSING', `Verified backup manifest not found at '${manifestPath}'`)
  }
  const parsedManifest = storeBackupManifestSchema.safeParse(JSON.parse(manifestRaw))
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
  let actualHash: { readonly sha256: string; readonly bytes: number }
  try {
    actualHash = await sha256File(sqliteBackupPath)
  } catch {
    throw new StoreRecoveryError('BACKUP_MISSING', `Backup SQLite file '${sqliteBackupPath}' is missing`)
  }
  if (actualHash.sha256 !== manifest.sha256 || actualHash.bytes !== manifest.bytes) {
    throw new StoreRecoveryError('BACKUP_INTEGRITY_FAILED', 'Pre-upgrade backup SHA-256 digest or size mismatch')
  }

  // Inspect backup and newer successor-format store read-only.
  const backupDb = new DatabaseSync(sqliteBackupPath, { readOnly: true })
  const newerDb = new DatabaseSync(options.newerSqlitePath, { readOnly: true })
  let backupRevisions: Map<string, Record<string, unknown>>
  let backupRequests: Map<string, Record<string, unknown>>
  let backupDeliveries: Map<string, Record<string, unknown>>
  let backupActiveState: Map<string, Record<string, unknown>>
  let backupGenerations: Map<string, Record<string, unknown>>
  let backupRoutes: Map<string, Record<string, unknown>>
  let newerRevisions: Map<string, Record<string, unknown>>
  let newerRequests: Map<string, Record<string, unknown>>
  let newerDeliveries: Map<string, Record<string, unknown>>
  let newerDisables: Map<string, Record<string, unknown>>
  let newerAuthState: Map<string, Record<string, unknown>>
  let newerDevices: Map<string, Record<string, unknown>>
  let newerMembers: Map<string, Record<string, unknown>>
  let newerParticipants: Map<string, Record<string, unknown>>
  let newerAdminTokens: Map<string, Record<string, unknown>>
  let newerRoutes: Map<string, Record<string, unknown>>
  let newerWebAudit: Map<string, Record<string, unknown>>
  try {
    const backupVersion = readUnitVersion(backupDb, domainName)
    if (backupVersion !== manifest.schemaVersion) {
      throw new StoreRecoveryError('BACKUP_INTEGRITY_FAILED', 'Backup SQLite unit version disagrees with manifest')
    }
    backupRevisions = readTableEntries(backupDb, domainName, 'revisions')
    backupRequests = readTableEntries(backupDb, domainName, 'publication_requests')
    backupDeliveries = readTableEntries(backupDb, domainName, 'pinned_deliveries')
    backupActiveState = readTableEntries(backupDb, domainName, 'active_state')
    backupGenerations = readTableEntries(backupDb, domainName, 'generations')
    backupRoutes = readTableEntries(backupDb, domainName, 'feishu_routes')

    newerRevisions = readTableEntries(newerDb, domainName, 'revisions')
    newerRequests = readTableEntries(newerDb, domainName, 'publication_requests')
    newerDeliveries = readTableEntries(newerDb, domainName, 'pinned_deliveries')
    newerDisables = readTableEntries(newerDb, domainName, 'capability_disables')
    newerAuthState = readTableEntries(newerDb, domainName, 'capability_auth_state')
    newerDevices = readTableEntries(newerDb, domainName, 'org_devices')
    newerMembers = readTableEntries(newerDb, domainName, 'org_members')
    newerParticipants = readTableEntries(newerDb, domainName, 'feishu_participants')
    newerAdminTokens = readTableEntries(newerDb, domainName, 'admin_tokens')
    newerRoutes = readTableEntries(newerDb, domainName, 'feishu_routes')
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
  const appliedRevokedRevisionIds: string[] = []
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

  // Atomically restore the verified backup and re-apply all schema-compatible revocations.
  try {
    const outStat = await lstat(options.outputSqlitePath)
    if (outStat.isSymbolicLink() || !outStat.isFile()) {
      throw new StoreRecoveryError('STORE_INVALID', `Output SQLite path '${options.outputSqlitePath}' must be a regular file`)
    }
  } catch (error) {
    if (error instanceof StoreRecoveryError) throw error
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  await mkdir(dirname(options.outputSqlitePath), { recursive: true, mode: 0o700 })
  const tempOutput = `${options.outputSqlitePath}.recover-${randomUUID()}`
  await copyFile(sqliteBackupPath, tempOutput)
  const restoredDb = new DatabaseSync(tempOutput)
  try {
    const revokedRevisionSet = new Set(revokedRevisionIds)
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
    // Carry explicit revocations of pre-upgrade revisions into effective restored state
    // while strictly honoring the target schema version's accepted fields (v4 rejects `revokedAt`).
    for (const [key, backupRev] of backupRevisions) {
      if (!revokedRevisionSet.has(key)) continue
      const revokedAt = revokedRevisionTimestamps.get(key) ?? new Date().toISOString()
      const updatedRev: Record<string, unknown> = {
        ...backupRev,
        status: 'failed',
        ...(Object.prototype.hasOwnProperty.call(backupRev, 'ingressEnabled') ? { ingressEnabled: false } : {}),
        ...(Object.prototype.hasOwnProperty.call(backupRev, 'lastError')
          ? { lastError: `Revoked before binary rollback (revokedAt: ${revokedAt})`.slice(0, 512) }
          : {}),
        ...(options.targetSchemaVersion >= CLOUD_DEPLOYMENT_SCHEMA_VERSION ? { revokedAt } : {}),
      }
      if (upsertTableRowIfExists(restoredDb, domainName, 'revisions', key, updatedRev)) {
        appliedRevokedRevisionIds.push(key)
      }
    }
    if (appliedRevokedRevisionIds.length > 0) {
      for (const [routeKey, route] of backupRoutes) {
        if (typeof route.revisionId === 'string' && revokedRevisionSet.has(route.revisionId)) {
          const revokedAt = revokedRevisionTimestamps.get(route.revisionId) ?? new Date().toISOString()
          upsertTableRowIfExists(restoredDb, domainName, 'feishu_routes', routeKey, {
            ...route,
            enabled: false,
            disabledAt: route.disabledAt ?? revokedAt,
          })
        }
      }
      for (const [genKey, gen] of backupGenerations) {
        if (typeof gen.revisionId === 'string' && revokedRevisionSet.has(gen.revisionId)) {
          upsertTableRowIfExists(restoredDb, domainName, 'generations', genKey, {
            ...gen,
            ingressEnabled: false,
            boundRoute: null,
          })
        }
      }
      const activeCurrent = backupActiveState.get('current')
      if (activeCurrent !== undefined) {
        const activeRevId = typeof activeCurrent.activeRevisionId === 'string' ? activeCurrent.activeRevisionId : null
        const prevRevId = typeof activeCurrent.previousRevisionId === 'string' ? activeCurrent.previousRevisionId : null
        const activeRevoked = activeRevId !== null && revokedRevisionSet.has(activeRevId)
        const prevRevoked = prevRevId !== null && revokedRevisionSet.has(prevRevId)
        if (activeRevoked || prevRevoked) {
          const nowIso = new Date().toISOString()
          const updatedActive: Record<string, unknown> = {
            ...activeCurrent,
            ...(prevRevoked ? { previousRevisionId: null, previousGeneration: null } : {}),
            updatedAt: nowIso,
          }
          if (activeRevoked) {
            const seedRev = backupRevisions.get('rev-0')
            updatedActive.pendingActivation = null
            if (seedRev !== undefined && !revokedRevisionSet.has('rev-0')) {
              const currentGen = typeof activeCurrent.generation === 'number' ? activeCurrent.generation : 0
              const nextGen = currentGen + 1
              updatedActive.activeRevisionId = 'rev-0'
              updatedActive.generation = nextGen
              upsertTableRowIfExists(restoredDb, domainName, 'revisions', 'rev-0', {
                ...seedRev,
                status: 'active',
                ...(Object.prototype.hasOwnProperty.call(seedRev, 'ingressEnabled') ? { ingressEnabled: false } : {}),
                ...(Object.prototype.hasOwnProperty.call(seedRev, 'generation') ? { generation: nextGen } : {}),
                ...(Object.prototype.hasOwnProperty.call(seedRev, 'supersededAt') ? { supersededAt: null } : {}),
              })
              const tenantId = typeof seedRev.tenantId === 'string'
                ? seedRev.tenantId
                : (typeof activeCurrent.tenantId === 'string' ? activeCurrent.tenantId : 'tenant-a')
              const projectCode = typeof seedRev.projectCode === 'string' ? seedRev.projectCode : 'default'
              upsertTableRowIfExists(restoredDb, domainName, 'generations', String(nextGen), {
                generation: nextGen,
                tenantId,
                projectCode,
                revisionId: 'rev-0',
                snapshotVersion: seedRev.snapshotVersion ?? null,
                snapshotPath: seedRev.snapshotPath ?? null,
                ingressEnabled: false,
                routeId: null,
                boundGroupChatId: null,
                recipientPolicy: null,
                groupReadable: false,
                boundRoute: null,
                recordedAt: nowIso,
              })
            }
          }
          upsertTableRowIfExists(restoredDb, domainName, 'active_state', 'current', updatedActive)
        }
      }
    }
    checkpointWalBestEffort(restoredDb)
  } finally {
    restoredDb.close()
  }
  await rename(tempOutput, options.outputSqlitePath)
  await removeWalSidecars(options.outputSqlitePath)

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
    recordedAt: new Date().toISOString(),
    preservedRevocations,
    reconciliation,
  }, 0o600)

  return {
    restoredSqlitePath: options.outputSqlitePath,
    restoredSchemaVersion: manifest.schemaVersion,
    verifiedBackupSha256: manifest.sha256,
    carryForwardLedgerPath,
    carryForwardLedgerSha256,
    preservedRevocations,
    reconciliation,
  }
}

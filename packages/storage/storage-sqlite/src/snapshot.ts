/**
 * Typed read-only SQLite snapshot reader for cross-process readers (such as
 * Companion reading worker-owned `desktop_assist_actions` without creating,
 * migrating, or running DDL against the database).
 * @module @deepseek-ai/dsh-storage-sqlite/snapshot
 */

import { accessSync, constants as fsConstants, lstatSync, statSync } from 'node:fs'
import { access, lstat, stat } from 'node:fs/promises'
import { dirname, parse, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { UNIT_NAME_RE, type KvUnitDescriptor } from '@deepseek-ai/dsh-storage'
import { recordTableName, STORAGE_SQLITE_SCHEMA_VERSION } from './schema.ts'

/** Why a read-only SQLite snapshot could not be read reliably. */
export type SqliteSnapshotUnavailableReason =
  | 'unreadable'
  | 'dangling-symlink'
  | 'empty-file'
  | 'corrupt'
  | 'busy'
  | 'incompatible-schema'
  | 'incompatible-unit-version'
  | 'io-error'

/** Result of one fresh, short read-only SQLite snapshot transaction. */
export type SqliteUnitSnapshotResult =
  | { readonly status: 'absent' }
  | { readonly status: 'unit-absent'; readonly schemaVersion: number }
  | {
    readonly status: 'ok'
    readonly schemaVersion: number
    readonly unitVersion: number
    readonly tables: Record<string, Record<string, unknown>>
    readonly global?: unknown
  }
  | {
    readonly status: 'unavailable'
    readonly reason: SqliteSnapshotUnavailableReason
    readonly detail: string
  }

/** Options controlling one read-only SQLite snapshot. */
export interface ReadSqliteSnapshotOptions {
  /** SQLite `PRAGMA busy_timeout` applied BEFORE the first query (positive integer ms). */
  readonly busyTimeoutMs?: number
  /** Optional independent monotonic deadline (positive integer ms) bounding the snapshot. */
  readonly deadlineMs?: number
}

/**
 * Inspect ancestor directory segments when `lstat(actual)` returns `ENOENT` so dangling
 * ancestor symlinks or unreadable parent directories are reported as `unavailable` rather
 * than misclassified as a clean absent database.
 */
async function inspectAbsentAncestorsAndSidecars(
  actual: string,
): Promise<{ readonly reason: SqliteSnapshotUnavailableReason; readonly detail: string } | undefined> {
  const root = parse(actual).root
  let cursor = dirname(actual)
  const ancestors: string[] = []
  while (cursor !== root) {
    ancestors.push(cursor)
    cursor = dirname(cursor)
  }
  ancestors.reverse()

  for (const dir of ancestors) {
    let segStat
    try {
      segStat = await lstat(dir)
    } catch (error: unknown) {
      const code = errorCode(error)
      if (code === 'ENOENT') {
        /* Genuine missing non-existent parent directory on clean first use. */
        break
      }
      if (code === 'EACCES' || code === 'EPERM' || code === 'ENOTDIR') {
        return { reason: 'unreadable', detail: `ancestor path '${dir}' is unreadable: ${code}` }
      }
      return { reason: 'io-error', detail: errorMessage(error) }
    }

    if (segStat.isSymbolicLink()) {
      try {
        const targetStat = await stat(dir)
        if (!targetStat.isDirectory()) {
          return { reason: 'unreadable', detail: `ancestor symlink '${dir}' does not point to a directory` }
        }
      } catch (error: unknown) {
        const code = errorCode(error)
        if (code === 'ENOENT') {
          return { reason: 'dangling-symlink', detail: `ancestor path '${dir}' is a dangling symlink` }
        }
        if (code === 'EACCES' || code === 'EPERM') {
          return { reason: 'unreadable', detail: `ancestor symlink target '${dir}' is unreadable` }
        }
        return { reason: 'io-error', detail: errorMessage(error) }
      }
    } else if (!segStat.isDirectory()) {
      return { reason: 'unreadable', detail: `ancestor path '${dir}' is not a directory` }
    }
  }

  /* Check for orphaned SQLite WAL/SHM/rollback-journal sidecars when the main database file is absent. */
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try {
      await lstat(`${actual}${suffix}`)
      return {
        reason: 'corrupt',
        detail: `orphaned SQLite sidecar '${actual}${suffix}' exists without main database file`,
      }
    } catch (error: unknown) {
      const code = errorCode(error)
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return { reason: 'unreadable', detail: `cannot inspect SQLite sidecar '${actual}${suffix}': ${code ?? errorMessage(error)}` }
      }
    }
  }

  return undefined
}

/**
 * Inspect filesystem state BEFORE opening SQLite so missing files, dangling symlinks,
 * dangling ancestors, orphaned WAL/SHM sidecars, unreadable files, and empty 0-byte files
 * are classified accurately instead of conflated under SQLite `ERR_SQLITE_ERROR` (`errcode=14`).
 * Opens `DatabaseSync(path, { readOnly: true })`, applies `PRAGMA busy_timeout` capped to
 * the remaining monotonic deadline before the first query, runs one short `BEGIN DEFERRED`
 * read transaction, verifies schema, unit version, and presence of all required physical
 * tables, materializes null-prototype dictionaries preserving all string keys (including
 * `__proto__`), and always closes the handle.
 * Performs zero database creation, zero DDL, zero journal changes, and zero migrations.
 * @param dbPath - absolute or relative path to the SQLite database file.
 * @param descriptor - unit descriptor naming version, compatible versions, and tables.
 * @param options - optional busy timeout and monotonic deadline in milliseconds.
 * @returns typed {@link SqliteUnitSnapshotResult}.
 */
export async function readSqliteUnitSnapshot(
  dbPath: string,
  descriptor: KvUnitDescriptor,
  options: ReadSqliteSnapshotOptions = {},
): Promise<SqliteUnitSnapshotResult> {
  if (!UNIT_NAME_RE.test(descriptor.name)) {
    throw new Error(`storage-sqlite: invalid unit name '${descriptor.name}'`)
  }
  for (const table of descriptor.tables) {
    if (!UNIT_NAME_RE.test(table)) {
      throw new Error(`storage-sqlite: invalid table name '${table}' in unit '${descriptor.name}'`)
    }
  }
  const busyTimeoutMs = options.busyTimeoutMs ?? 100
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 1) {
    throw new Error(`storage-sqlite: busyTimeoutMs must be a positive integer (got ${String(busyTimeoutMs)})`)
  }
  const deadlineMs = options.deadlineMs
  if (deadlineMs !== undefined && (!Number.isInteger(deadlineMs) || deadlineMs < 1)) {
    throw new Error(`storage-sqlite: deadlineMs must be a positive integer (got ${String(deadlineMs)})`)
  }
  const deadlineNs = deadlineMs === undefined
    ? undefined
    : process.hrtime.bigint() + BigInt(deadlineMs) * 1_000_000n

  const actual = resolve(dbPath)
  let linkStat
  try {
    linkStat = await lstat(actual)
  } catch (error: unknown) {
    const code = errorCode(error)
    if (code === 'ENOENT') {
      const ancestorIssue = await inspectAbsentAncestorsAndSidecars(actual)
      if (ancestorIssue !== undefined) {
        return { status: 'unavailable', reason: ancestorIssue.reason, detail: ancestorIssue.detail }
      }
      return { status: 'absent' }
    }
    if (code === 'EACCES' || code === 'EPERM' || code === 'ENOTDIR') {
      return { status: 'unavailable', reason: 'unreadable', detail: `cannot stat database path: ${code}` }
    }
    return { status: 'unavailable', reason: 'io-error', detail: errorMessage(error) }
  }

  let fileStat = linkStat
  if (linkStat.isSymbolicLink()) {
    try {
      fileStat = await stat(actual)
    } catch (error: unknown) {
      if (errorCode(error) === 'ENOENT') {
        return { status: 'unavailable', reason: 'dangling-symlink', detail: 'database path is a dangling symlink' }
      }
      if (errorCode(error) === 'EACCES' || errorCode(error) === 'EPERM') {
        return { status: 'unavailable', reason: 'unreadable', detail: 'symlink target is unreadable' }
      }
      return { status: 'unavailable', reason: 'io-error', detail: errorMessage(error) }
    }
  }

  if (!fileStat.isFile()) {
    return { status: 'unavailable', reason: 'unreadable', detail: 'database path is not a regular file' }
  }

  try {
    await access(actual, fsConstants.R_OK)
  } catch (error: unknown) {
    return { status: 'unavailable', reason: 'unreadable', detail: `database file is not readable: ${errorMessage(error)}` }
  }

  if (fileStat.size === 0) {
    return { status: 'unavailable', reason: 'empty-file', detail: 'database file is empty (0 bytes)' }
  }

  return querySqliteUnitSnapshotSync(actual, descriptor, busyTimeoutMs, deadlineNs)
}

function inspectAbsentAncestorsAndSidecarsSync(
  actual: string,
): { readonly reason: SqliteSnapshotUnavailableReason; readonly detail: string } | undefined {
  const root = parse(actual).root
  let cursor = dirname(actual)
  const ancestors: string[] = []
  while (cursor !== root) {
    ancestors.push(cursor)
    cursor = dirname(cursor)
  }
  ancestors.reverse()

  for (const dir of ancestors) {
    let segStat
    try {
      segStat = lstatSync(dir)
    } catch (error: unknown) {
      const code = errorCode(error)
      if (code === 'ENOENT') break
      if (code === 'EACCES' || code === 'EPERM' || code === 'ENOTDIR') {
        return { reason: 'unreadable', detail: `ancestor path '${dir}' is unreadable: ${code}` }
      }
      return { reason: 'io-error', detail: errorMessage(error) }
    }
    if (segStat.isSymbolicLink()) {
      try {
        const targetStat = statSync(dir)
        if (!targetStat.isDirectory()) {
          return { reason: 'unreadable', detail: `ancestor symlink '${dir}' does not point to a directory` }
        }
      } catch (error: unknown) {
        const code = errorCode(error)
        if (code === 'ENOENT') return { reason: 'dangling-symlink', detail: `ancestor path '${dir}' is a dangling symlink` }
        if (code === 'EACCES' || code === 'EPERM') {
          return { reason: 'unreadable', detail: `ancestor symlink target '${dir}' is unreadable` }
        }
        return { reason: 'io-error', detail: errorMessage(error) }
      }
    } else if (!segStat.isDirectory()) {
      return { reason: 'unreadable', detail: `ancestor path '${dir}' is not a directory` }
    }
  }

  for (const suffix of ['-wal', '-shm', '-journal']) {
    try {
      lstatSync(`${actual}${suffix}`)
      return {
        reason: 'corrupt',
        detail: `orphaned SQLite sidecar '${actual}${suffix}' exists without main database file`,
      }
    } catch (error: unknown) {
      const code = errorCode(error)
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return { reason: 'unreadable', detail: `cannot inspect SQLite sidecar '${actual}${suffix}': ${code ?? errorMessage(error)}` }
      }
    }
  }
  return undefined
}

/**
 * Synchronous read-only SQLite snapshot reader sharing the exact same fail-closed pre-open
 * checks and `BEGIN DEFERRED` validation as {@link readSqliteUnitSnapshot}.
 * Used by synchronous cold read-only history policy hooks without creating or migrating SQLite.
 * @param dbPath - absolute or relative path to the SQLite database file.
 * @param descriptor - unit descriptor naming version, compatible versions, and tables.
 * @param options - optional busy timeout and monotonic deadline in milliseconds.
 * @returns typed {@link SqliteUnitSnapshotResult}.
 */
export function readSqliteUnitSnapshotSync(
  dbPath: string,
  descriptor: KvUnitDescriptor,
  options: ReadSqliteSnapshotOptions = {},
): SqliteUnitSnapshotResult {
  if (!UNIT_NAME_RE.test(descriptor.name)) {
    throw new Error(`storage-sqlite: invalid unit name '${descriptor.name}'`)
  }
  for (const table of descriptor.tables) {
    if (!UNIT_NAME_RE.test(table)) {
      throw new Error(`storage-sqlite: invalid table name '${table}' in unit '${descriptor.name}'`)
    }
  }
  const busyTimeoutMs = options.busyTimeoutMs ?? 100
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 1) {
    throw new Error(`storage-sqlite: busyTimeoutMs must be a positive integer (got ${String(busyTimeoutMs)})`)
  }
  const deadlineMs = options.deadlineMs
  if (deadlineMs !== undefined && (!Number.isInteger(deadlineMs) || deadlineMs < 1)) {
    throw new Error(`storage-sqlite: deadlineMs must be a positive integer (got ${String(deadlineMs)})`)
  }
  const deadlineNs = deadlineMs === undefined
    ? undefined
    : process.hrtime.bigint() + BigInt(deadlineMs) * 1_000_000n

  const actual = resolve(dbPath)
  let linkStat
  try {
    linkStat = lstatSync(actual)
  } catch (error: unknown) {
    const code = errorCode(error)
    if (code === 'ENOENT') {
      const ancestorIssue = inspectAbsentAncestorsAndSidecarsSync(actual)
      if (ancestorIssue !== undefined) {
        return { status: 'unavailable', reason: ancestorIssue.reason, detail: ancestorIssue.detail }
      }
      return { status: 'absent' }
    }
    if (code === 'EACCES' || code === 'EPERM' || code === 'ENOTDIR') {
      return { status: 'unavailable', reason: 'unreadable', detail: `cannot stat database path: ${code}` }
    }
    return { status: 'unavailable', reason: 'io-error', detail: errorMessage(error) }
  }

  let fileStat = linkStat
  if (linkStat.isSymbolicLink()) {
    try {
      fileStat = statSync(actual)
    } catch (error: unknown) {
      if (errorCode(error) === 'ENOENT') {
        return { status: 'unavailable', reason: 'dangling-symlink', detail: 'database path is a dangling symlink' }
      }
      if (errorCode(error) === 'EACCES' || errorCode(error) === 'EPERM') {
        return { status: 'unavailable', reason: 'unreadable', detail: 'symlink target is unreadable' }
      }
      return { status: 'unavailable', reason: 'io-error', detail: errorMessage(error) }
    }
  }

  if (!fileStat.isFile()) {
    return { status: 'unavailable', reason: 'unreadable', detail: 'database path is not a regular file' }
  }

  try {
    accessSync(actual, fsConstants.R_OK)
  } catch (error: unknown) {
    return { status: 'unavailable', reason: 'unreadable', detail: `database file is not readable: ${errorMessage(error)}` }
  }

  if (fileStat.size === 0) {
    return { status: 'unavailable', reason: 'empty-file', detail: 'database file is empty (0 bytes)' }
  }

  return querySqliteUnitSnapshotSync(actual, descriptor, busyTimeoutMs, deadlineNs)
}

function querySqliteUnitSnapshotSync(
  actual: string,
  descriptor: KvUnitDescriptor,
  busyTimeoutMs: number,
  deadlineNs: bigint | undefined,
): SqliteUnitSnapshotResult {
  let db: DatabaseSync | undefined
  let inTx = false
  try {
    let effectiveBusyMs = busyTimeoutMs
    if (deadlineNs !== undefined) {
      const remainingMs = Number((deadlineNs - process.hrtime.bigint()) / 1_000_000n)
      if (remainingMs <= 0) {
        return { status: 'unavailable', reason: 'busy', detail: 'read-only snapshot exceeded operation deadline before open' }
      }
      effectiveBusyMs = Math.max(1, Math.min(busyTimeoutMs, remainingMs))
    }

    db = new DatabaseSync(actual, { readOnly: true })
    db.exec(`PRAGMA busy_timeout = ${String(effectiveBusyMs)}`)
    db.exec('BEGIN DEFERRED')
    inTx = true

    const { user_version: schemaVersion } = db.prepare('PRAGMA user_version').get() as { user_version: number }
    if (schemaVersion !== STORAGE_SQLITE_SCHEMA_VERSION) {
      return {
        status: 'unavailable',
        reason: 'incompatible-schema',
        detail: `schema user_version ${String(schemaVersion)} does not match supported version ${String(STORAGE_SQLITE_SCHEMA_VERSION)}`,
      }
    }

    const unitsTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'units'").get() as
      | { name: string }
      | undefined
    if (unitsTable === undefined) {
      return { status: 'unavailable', reason: 'corrupt', detail: 'database missing required units metadata table' }
    }

    const unitRow = db.prepare('SELECT version FROM units WHERE name = ?').get(descriptor.name) as
      | { version: number }
      | undefined
    if (unitRow === undefined) {
      /* Never treat an absent units row as clean if any physical table or global row survives. */
      for (const table of descriptor.tables) {
        const physical = recordTableName(descriptor.name, table)
        const surviving = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(physical) as
          | { name: string }
          | undefined
        if (surviving !== undefined) {
          return {
            status: 'unavailable',
            reason: 'corrupt',
            detail: `physical table '${physical}' exists without matching units metadata row for '${descriptor.name}'`,
          }
        }
      }
      const globalsTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'unit_globals'").get() as
        | { name: string }
        | undefined
      if (globalsTable !== undefined) {
        const survivingGlobal = db.prepare('SELECT unit FROM unit_globals WHERE unit = ?').get(descriptor.name) as
          | { unit: string }
          | undefined
        if (survivingGlobal !== undefined) {
          return {
            status: 'unavailable',
            reason: 'corrupt',
            detail: `unit_globals row exists without matching units metadata row for '${descriptor.name}'`,
          }
        }
      }
      db.exec('COMMIT')
      inTx = false
      if (deadlineNs !== undefined && process.hrtime.bigint() > deadlineNs) {
        return { status: 'unavailable', reason: 'busy', detail: 'read-only snapshot exceeded operation deadline' }
      }
      return { status: 'unit-absent', schemaVersion }
    }

    const acceptedVersions = new Set<number>([descriptor.version, ...(descriptor.compatibleVersions ?? [])])
    if (!acceptedVersions.has(unitRow.version)) {
      return {
        status: 'unavailable',
        reason: 'incompatible-unit-version',
        detail: `unit '${descriptor.name}' version ${String(unitRow.version)} is incompatible with ${String(descriptor.version)}`,
      }
    }

    const tables = Object.create(null) as Record<string, Record<string, unknown>>
    for (const table of descriptor.tables) {
      const physical = recordTableName(descriptor.name, table)
      const exists = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(physical) as
        | { name: string; sql: string | null }
        | undefined
      if (exists === undefined) {
        return {
          status: 'unavailable',
          reason: 'corrupt',
          detail: `database missing required physical table '${physical}' for initialized unit '${descriptor.name}'`,
        }
      }
      if (typeof exists.sql !== 'string' || !/\bPRIMARY\s+KEY\b/i.test(exists.sql)) {
        return {
          status: 'unavailable',
          reason: 'corrupt',
          detail: `physical table '${physical}' is missing its PRIMARY KEY constraint`,
        }
      }
      const records = Object.create(null) as Record<string, unknown>
      const rows = db.prepare(`SELECT key, value FROM "${physical}"`).all() as Array<{ key: string; value: string }>
      for (const row of rows) {
        if (Object.hasOwn(records, row.key)) {
          return {
            status: 'unavailable',
            reason: 'corrupt',
            detail: `duplicate key '${row.key}' in physical table '${physical}'`,
          }
        }
        const parsedValue: unknown = JSON.parse(row.value)
        Object.defineProperty(records, row.key, {
          value: parsedValue,
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
      Object.defineProperty(tables, table, {
        value: records,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }

    let globalValue: unknown
    if (descriptor.hasGlobal) {
      const globalsTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'unit_globals'").get() as
        | { name: string }
        | undefined
      if (globalsTable === undefined) {
        return { status: 'unavailable', reason: 'corrupt', detail: 'database missing required unit_globals table' }
      }
      const row = db.prepare('SELECT value FROM unit_globals WHERE unit = ?').get(descriptor.name) as
        | { value: string }
        | undefined
      if (row !== undefined) {
        globalValue = JSON.parse(row.value)
      }
    }

    db.exec('COMMIT')
    inTx = false
    if (deadlineNs !== undefined && process.hrtime.bigint() > deadlineNs) {
      return { status: 'unavailable', reason: 'busy', detail: 'read-only snapshot exceeded operation deadline' }
    }
    return {
      status: 'ok',
      schemaVersion,
      unitVersion: unitRow.version,
      tables,
      ...(globalValue === undefined ? {} : { global: globalValue }),
    }
  } catch (error: unknown) {
    return {
      status: 'unavailable',
      reason: classifySqliteError(error),
      detail: errorMessage(error),
    }
  } finally {
    if (db !== undefined) {
      if (inTx) {
        try { db.exec('ROLLBACK') } catch { /* Connection may already be closed or locked. */ }
      }
      try { db.close() } catch { /* Best-effort close on read-only snapshot failure. */ }
    }
  }
}

function classifySqliteError(error: unknown): SqliteSnapshotUnavailableReason {
  const errcode = typeof error === 'object' && error !== null && 'errcode' in error ? Number(error.errcode) : undefined
  const msg = errorMessage(error).toLowerCase()
  if (errcode === 5 || errcode === 6 || msg.includes('database is locked') || msg.includes('database table is locked') || msg.includes('busy')) {
    return 'busy'
  }
  if (errcode === 26 || errcode === 11 || msg.includes('not a database') || msg.includes('malformed') || msg.includes('corrupt') || error instanceof SyntaxError) {
    return 'corrupt'
  }
  if (errcode === 14 || msg.includes('unable to open') || msg.includes('permission denied')) {
    return 'unreadable'
  }
  return 'io-error'
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return typeof error.code === 'string' ? error.code : undefined
  }
  return undefined
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

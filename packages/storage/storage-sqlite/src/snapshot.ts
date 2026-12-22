/**
 * Typed read-only SQLite snapshot reader for cross-process readers (such as
 * Companion reading worker-owned `desktop_assist_actions` without creating,
 * migrating, or running DDL against the database).
 * @module @deepseek-ai/dsh-storage-sqlite/snapshot
 */

import { constants as fsConstants } from 'node:fs'
import { access, lstat, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { UNIT_NAME_RE, type KvUnitDescriptor } from '@deepseek-ai/dsh-storage'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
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
    readonly tables: Record<string, Record<string, JsonValue>>
    readonly global?: JsonValue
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
}

/**
 * Inspect filesystem state BEFORE opening SQLite so missing files, dangling symlinks,
 * unreadable files, and empty 0-byte files are classified accurately instead of conflated
 * under SQLite `ERR_SQLITE_ERROR` (`errcode=14` / `SQLITE_CANTOPEN`).
 * Opens `DatabaseSync(path, { readOnly: true })`, applies `PRAGMA busy_timeout` before
 * the first query, runs one short `BEGIN DEFERRED` read transaction, verifies schema and
 * unit version, reads every descriptor table, and always closes the handle.
 * Performs zero database creation, zero DDL, zero journal changes, and zero migrations.
 * @param dbPath - absolute or relative path to the SQLite database file.
 * @param descriptor - unit descriptor naming version, compatible versions, and tables.
 * @param options - optional busy timeout in milliseconds (defaults to `100`).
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

  const actual = resolve(dbPath)
  let linkStat
  try {
    linkStat = await lstat(actual)
  } catch (error: unknown) {
    const code = errorCode(error)
    if (code === 'ENOENT') return { status: 'absent' }
    if (code === 'EACCES' || code === 'EPERM') {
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

  let db: DatabaseSync | undefined
  let inTx = false
  try {
    db = new DatabaseSync(actual, { readOnly: true })
    db.exec(`PRAGMA busy_timeout = ${String(busyTimeoutMs)}`)
    db.exec('BEGIN DEFERRED')
    inTx = true

    const versionRow = db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined
    const schemaVersion = versionRow?.user_version ?? 0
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
      db.exec('COMMIT')
      inTx = false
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

    const tables: Record<string, Record<string, JsonValue>> = {}
    for (const table of descriptor.tables) {
      const physical = recordTableName(descriptor.name, table)
      const exists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(physical) as
        | { name: string }
        | undefined
      const records: Record<string, JsonValue> = {}
      if (exists !== undefined) {
        const rows = db.prepare(`SELECT key, value FROM "${physical}"`).all() as Array<{ key: string; value: string }>
        for (const row of rows) {
          records[row.key] = JSON.parse(row.value) as JsonValue
        }
      }
      tables[table] = records
    }

    let globalValue: JsonValue | undefined
    if (descriptor.hasGlobal === true) {
      const row = db.prepare('SELECT value FROM unit_globals WHERE unit = ?').get(descriptor.name) as
        | { value: string }
        | undefined
      if (row !== undefined) {
        globalValue = JSON.parse(row.value) as JsonValue
      }
    }

    db.exec('COMMIT')
    inTx = false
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
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

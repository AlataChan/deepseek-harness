/**
 * Shell-safe sqlite3 argv writer for imported tables.
 * @module @deepseek-ai/dsh-experimental-desktop-ask-data/sqlite-write
 */

import { spawn } from 'node:child_process'
import { chmod, unlink } from 'node:fs/promises'
import { AskDataError, type AskDataPreviewCell, type AskDataTablePreview } from '@deepseek-ai/dsh-host-ask-data'

const PREVIEW_MAX_TABLES = 8
const PREVIEW_MAX_COLUMNS = 16
const PREVIEW_MAX_ROWS = 3
const PREVIEW_MAX_CELL_CHARS = 120
const PREVIEW_MAX_IDENT_CHARS = 120

/** One imported table ready to persist. */
export interface ImportedTable {
  readonly name: string
  readonly columns: readonly string[]
  readonly rows: readonly (readonly (string | number | null)[])[]
}

/**
 * Quote one SQL identifier.
 * @param name - identifier.
 * @returns double-quoted identifier.
 */
export function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

/**
 * Quote one SQL text value.
 * @param value - cell value.
 * @returns SQL literal.
 */
export function quoteValue(value: string | number | null): string {
  if (value === null) return 'NULL'
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL'
  return `'${value.replaceAll("'", "''")}'`
}

/**
 * Locate `sqlite3` on PATH.
 * @returns absolute or bare command, or undefined when missing.
 */
export async function findSqlite3(): Promise<string | undefined> {
  const { default: which } = await importWhich()
  return which
}

async function importWhich(): Promise<{ default: string | undefined }> {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const exec = promisify(execFile)
  try {
    const { stdout } = await exec('which', ['sqlite3'])
    const line = stdout.trim()
    return { default: line === '' ? undefined : line }
  } catch {
    return { default: undefined }
  }
}

/**
 * Write tables into `sqlitePath` through sqlite3 stdin. Argv never carries SQL.
 * @param sqlitePath - destination file.
 * @param tables - tables to create.
 * @param signal - caller lifetime.
 * @param sqlite3Path - resolved sqlite3 executable override.
 * @returns after chmod / readonly probe.
 */
export async function writeSqliteFile(
  sqlitePath: string,
  tables: readonly ImportedTable[],
  signal?: AbortSignal,
  sqlite3Path?: string,
): Promise<void> {
  const command = sqlite3Path ?? await findSqlite3()
  if (command === undefined) {
    throw new AskDataError('sqlite3-missing', 'sqlite3 is not on PATH', { ruleId: 'sqlite3-missing' })
  }
  await unlink(sqlitePath).catch(() => {
    // file may not exist yet on the first write
  })
  const statements: string[] = ['PRAGMA journal_mode=DELETE;']
  for (const table of tables) {
    const cols = table.columns.map(col => `${quoteIdent(col)} TEXT`).join(', ')
    statements.push(`CREATE TABLE ${quoteIdent(table.name)} (${cols});`)
    for (const row of table.rows) {
      const values = row.map(quoteValue).join(', ')
      statements.push(`INSERT INTO ${quoteIdent(table.name)} VALUES (${values});`)
    }
  }
  await runSqlite3(command, sqlitePath, statements.join('\n'), signal)
  await tryReadonlyFile(command, sqlitePath, tables[0]?.name, signal)
}

async function tryReadonlyFile(
  command: string,
  sqlitePath: string,
  table: string | undefined,
  signal?: AbortSignal,
): Promise<void> {
  if (table === undefined) return
  try {
    await chmod(sqlitePath, 0o444)
    await runSqlite3(command, sqlitePath, `SELECT COUNT(*) FROM ${quoteIdent(table)};`, signal)
  } catch {
    /* v8 ignore start -- chmod 0444 and SELECT on an owned temp file do not fail on CI hosts */
    await chmod(sqlitePath, 0o644).catch(() => {
      // restore failed; SELECT below still probes readability
    })
    await runSqlite3(command, sqlitePath, `SELECT COUNT(*) FROM ${quoteIdent(table)};`, signal)
    /* v8 ignore stop */
  }
}

function formatPreviewCell(value: unknown): AskDataPreviewCell {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  const text = typeof value === 'string'
    ? value
    : typeof value === 'bigint' || typeof value === 'boolean'
      ? String(value)
      : value instanceof Uint8Array
        ? `[${String(value.byteLength)} B]`
        : ''
  return text.length > PREVIEW_MAX_CELL_CHARS ? `${text.slice(0, PREVIEW_MAX_CELL_CHARS - 1)}…` : text
}

function boundIdentifier(name: string): string {
  return name.length > PREVIEW_MAX_IDENT_CHARS ? `${name.slice(0, PREVIEW_MAX_IDENT_CHARS - 1)}…` : name
}

/**
 * Read up to three bounded sample rows for already-discovered tables/columns
 * without repeating sqlite_master, COUNT(*), or PRAGMA table_info queries.
 */
async function readSqliteSampleRowsReadOnly(
  sqlitePath: string,
  tables: readonly { readonly name: string; readonly columns: readonly string[] }[],
): Promise<Map<string, AskDataPreviewCell[][]>> {
  const map = new Map<string, AskDataPreviewCell[][]>()
  if (tables.length === 0) return map
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(sqlitePath, { readOnly: true })
    try {
      for (const table of tables.slice(0, PREVIEW_MAX_TABLES)) {
        const sampleColumns = table.columns.slice(0, PREVIEW_MAX_COLUMNS)
        if (sampleColumns.length === 0) continue
        const selectCols = sampleColumns.map(col => quoteIdent(col)).join(', ')
        const rawRows = db.prepare(`SELECT ${selectCols} FROM ${quoteIdent(table.name)} LIMIT ?`).all(PREVIEW_MAX_ROWS) as Record<string, unknown>[]
        if (rawRows.length > 0) {
          map.set(
            table.name,
            rawRows.map(rawRow => sampleColumns.map(col => formatPreviewCell(rawRow[col]))),
          )
        }
      }
    } finally {
      db.close()
    }
  } catch {
    return map
  }
  return map
}

/**
 * Read bounded table schemas and up to three real sample rows from a managed
 * SQLite file in read-only mode without spawning a subprocess.
 * @param sqlitePath - already-validated path inside `data-sources/imports/<id>/`.
 * @returns bounded table previews, or undefined when the file cannot be inspected.
 */
export async function readSqlitePreviewReadOnly(
  sqlitePath: string,
): Promise<AskDataTablePreview[] | undefined> {
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(sqlitePath, { readOnly: true })
    try {
      const nameRows = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY 1 LIMIT ?",
      ).all(PREVIEW_MAX_TABLES) as { name?: unknown }[]
      const tables: AskDataTablePreview[] = []
      for (const entry of nameRows) {
        if (typeof entry.name !== 'string' || entry.name.length === 0) continue
        const tableName = entry.name
        const quoted = quoteIdent(tableName)
        const countRow = db.prepare(`SELECT COUNT(*) AS count FROM ${quoted}`).get() as { count?: unknown } | undefined
        const rowCount = typeof countRow?.count === 'number'
          ? countRow.count
          : Number(countRow?.count ?? 0)
        const infoRows = db.prepare(`PRAGMA table_info(${quoted})`).all() as { name?: unknown }[]
        const rawColumns = infoRows
          .map(col => (typeof col.name === 'string' ? col.name.trim() : ''))
          .filter(col => col.length > 0)
          .slice(0, PREVIEW_MAX_COLUMNS)
        const sampleRows: AskDataPreviewCell[][] = []
        if (rawColumns.length > 0) {
          const selectCols = rawColumns.map(col => quoteIdent(col)).join(', ')
          const rawRows = db.prepare(`SELECT ${selectCols} FROM ${quoted} LIMIT ?`).all(PREVIEW_MAX_ROWS) as Record<string, unknown>[]
          for (const rawRow of rawRows) {
            sampleRows.push(rawColumns.map(col => formatPreviewCell(rawRow[col])))
          }
        }
        tables.push({
          name: boundIdentifier(tableName),
          rowCount: Number.isFinite(rowCount) ? rowCount : 0,
          columns: rawColumns.map(boundIdentifier),
          ...sampleRows.length > 0 ? { sampleRows } : {},
        })
      }
      return tables
    } finally {
      db.close()
    }
  } catch {
    return undefined
  }
}

/**
 * Read bounded table names, row counts, column names, and real sample rows from an existing sqlite file.
 * @param sqlitePath - sqlite file.
 * @param signal - caller lifetime.
 * @returns preview tables.
 */
export async function readSqlitePreview(
  sqlitePath: string,
  signal?: AbortSignal,
): Promise<AskDataTablePreview[]> {
  const command = await findSqlite3()
  if (command === undefined) {
    throw new AskDataError('sqlite3-missing', 'sqlite3 is not on PATH', { ruleId: 'sqlite3-missing' })
  }
  const namesOut = await captureSqlite3(
    command,
    sqlitePath,
    `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY 1 LIMIT ${String(PREVIEW_MAX_TABLES)};`,
    signal,
  )
  const names = namesOut.split('\n').map(line => line.trim()).filter(line => line.length > 0)
  const discovered: { name: string; rowCount: number; columns: string[] }[] = []
  for (const name of names) {
    const countOut = await captureSqlite3(
      command,
      sqlitePath,
      `SELECT COUNT(*) FROM ${quoteIdent(name)};`,
      signal,
    )
    const infoOut = await captureSqlite3(
      command,
      sqlitePath,
      `PRAGMA table_info(${quoteIdent(name)});`,
      signal,
    )
    const columns = infoOut
      .split('\n')
      .map(line => line.split('|')[1]?.trim() ?? '')
      .filter(col => col.length > 0)
      .slice(0, PREVIEW_MAX_COLUMNS)
    discovered.push({ name, rowCount: Number(countOut.trim()), columns })
  }
  const sampleByName = await readSqliteSampleRowsReadOnly(sqlitePath, discovered)
  return discovered.map((table) => {
    const sampleRows = sampleByName.get(table.name)
    return {
      name: boundIdentifier(table.name),
      rowCount: table.rowCount,
      columns: table.columns.map(boundIdentifier),
      ...sampleRows !== undefined && sampleRows.length > 0 ? { sampleRows } : {},
    }
  })
}

function captureSqlite3(
  command: string,
  database: string,
  sql: string,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, ['-separator', '|', '-noheader', database], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    const onAbort = (): void => { child.kill('SIGTERM') }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted === true) onAbort()
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => { stdout += chunk })
    child.stderr.on('data', (chunk: string) => { stderr += chunk })
    child.on('error', (error) => {
      signal?.removeEventListener('abort', onAbort)
      reject(error)
    })
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort)
      if (code === 0) {
        resolvePromise(stdout)
        return
      }
      reject(new Error(stderr.trim() === '' ? `sqlite3 exited ${String(code)}` : stderr.trim()))
    })
    child.stdin.on('error', () => {
      // Early child exit or abort closes the pipe; failure settles through child close/error.
    })
    child.stdin.end(`${sql}\n`)
  })
}

function runSqlite3(
  command: string,
  database: string,
  sql: string,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, [database], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const onAbort = (): void => {
      child.kill('SIGTERM')
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted === true) onAbort()
    let stderr = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => { stderr += chunk })
    child.on('error', (error) => {
      signal?.removeEventListener('abort', onAbort)
      reject(error)
    })
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort)
      if (code === 0) {
        resolvePromise()
        return
      }
      reject(new Error(stderr.trim() === '' ? `sqlite3 exited ${String(code)}` : stderr.trim()))
    })
    child.stdin.on('error', () => {
      // Early child exit or abort closes the pipe; failure settles through child close/error.
    })
    child.stdin.end(`${sql}\n`)
  })
}

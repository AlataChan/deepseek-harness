/**
 * Durable `desktop_assist_actions` SQLite persistence (worker-only writer,
 * Companion-only read-only snapshot reader), monotonic domain migrations (`v1 -> v2 -> v3`),
 * and four-row reconciliation between durable desktop mutations and session history.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/assist-actions-store
 */

import { DatabaseSync } from 'node:sqlite'
import { mkdir, open } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { KvUnitDescriptor } from '@deepseek-ai/dsh-storage'
import {
  readSqliteUnitSnapshot,
  STORAGE_SQLITE_SCHEMA_VERSION,
  type SqliteSnapshotUnavailableReason,
} from '@deepseek-ai/dsh-storage-sqlite'

/** Registered storage domain name for desktop assistance task and action records. */
export const DESKTOP_ASSIST_ACTIONS_DOMAIN = 'desktop_assist_actions'

/** Current monotonic domain version (`v1 -> v2 -> v3`). */
export const DESKTOP_ASSIST_ACTIONS_VERSION = 3

/** Compatible unit versions accepted for migration or read-only inspection. */
export const DESKTOP_ASSIST_ACTIONS_DESCRIPTOR: KvUnitDescriptor = {
  name: DESKTOP_ASSIST_ACTIONS_DOMAIN,
  version: DESKTOP_ASSIST_ACTIONS_VERSION,
  compatibleVersions: [DESKTOP_ASSIST_ACTIONS_VERSION],
  tables: ['tasks', 'actions'],
  hasGlobal: false,
}

/** Durable lifecycle phases for a single `propose_edit` action. */
export type AssistActionPhase =
  | 'prepared'
  | 'rejected'
  | 'not-submitted'
  | 'possibly-submitted'
  | 'verified'
  | 'unknown'

/** Durable task row written at Start (including guidance-only and zero-edit tasks). */
export interface AssistTaskRecord {
  readonly sessionId: string
  readonly createdAtMs: number
  readonly appDisplayName: string
  readonly mode: 'guide' | 'edit'
  readonly teardownConfirmed: boolean
  readonly schemaRevision: number
}

/** Durable action row persisted by the sealed worker before and after helper execution. */
export interface AssistActionRecord {
  readonly actionId: string
  readonly sessionId: string
  readonly toolCallId: string
  readonly phase: AssistActionPhase
  readonly fieldLabel: string
  readonly windowRef: string
  readonly controlRef: string
  readonly sanitizedEvidence: string
  readonly createdAtMs: number
  readonly updatedAtMs: number
  readonly migrationTrail?: readonly number[]
}

/** Session-side evidence for one action tool call used during reconciliation. */
export type SessionActionEvidence =
  | 'succeeded'
  | 'aborted'
  | 'missing-or-unknown'

/** Presentation status derived by reconciling durable action state against session evidence. */
export interface ReconciledActionPresentation {
  readonly actionId: string
  readonly durablePhase: AssistActionPhase
  readonly effectivePhase: AssistActionPhase
  readonly label:
    | 'Edit verified'
    | 'Edit verified, task cancelled'
    | 'Edit verified, original session result unavailable'
    | 'Edit declined'
    | 'Edit not submitted'
    | 'Result unknown. Check the field'
  readonly recoveryEligible: boolean
}

/** Companion-side snapshot status distinguishing clean first-use from status unavailable. */
export type CompanionAssistSnapshot =
  | {
    readonly status: 'empty-first-use'
    readonly tasks: readonly AssistTaskRecord[]
    readonly actions: readonly AssistActionRecord[]
  }
  | {
    readonly status: 'ok'
    readonly unitVersion: number
    readonly tasks: readonly AssistTaskRecord[]
    readonly actions: readonly AssistActionRecord[]
    readonly standaloneRecoveryActions: readonly AssistActionRecord[]
  }
  | {
    readonly status: 'unavailable'
    readonly reason: SqliteSnapshotUnavailableReason | 'missing-with-existing-traces'
    readonly detail: string
  }

function tasksTableName(): string {
  return `u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_tasks`
}

function actionsTableName(): string {
  return `u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_actions`
}

/**
 * Reconcile one durable action record against session-log evidence without rewriting committed
 * session history. After confirmed termination, surviving `prepared` records are treated as
 * `possibly-submitted` without issuing a normalization write.
 * @param action - durable action record from `desktop_assist_actions`.
 * @param sessionEvidence - independent session tool-result classification.
 * @param taskTerminated - whether original task teardown is confirmed.
 * @returns required user-facing presentation and Recovery check eligibility.
 */
export function reconcileAssistActionOutcome(
  action: AssistActionRecord,
  sessionEvidence: SessionActionEvidence,
  taskTerminated: boolean,
): ReconciledActionPresentation {
  const effectivePhase: AssistActionPhase = action.phase === 'prepared' && taskTerminated
    ? 'possibly-submitted'
    : action.phase

  if (effectivePhase === 'verified') {
    if (sessionEvidence === 'succeeded') {
      return {
        actionId: action.actionId,
        durablePhase: action.phase,
        effectivePhase,
        label: 'Edit verified',
        recoveryEligible: false,
      }
    }
    if (sessionEvidence === 'aborted') {
      return {
        actionId: action.actionId,
        durablePhase: action.phase,
        effectivePhase,
        label: 'Edit verified, task cancelled',
        recoveryEligible: false,
      }
    }
    return {
      actionId: action.actionId,
      durablePhase: action.phase,
      effectivePhase,
      label: 'Edit verified, original session result unavailable',
      recoveryEligible: false,
    }
  }

  if (effectivePhase === 'rejected') {
    return {
      actionId: action.actionId,
      durablePhase: action.phase,
      effectivePhase,
      label: 'Edit declined',
      recoveryEligible: false,
    }
  }

  if (effectivePhase === 'not-submitted') {
    return {
      actionId: action.actionId,
      durablePhase: action.phase,
      effectivePhase,
      label: 'Edit not submitted',
      recoveryEligible: false,
    }
  }

  /* `prepared`, `possibly-submitted`, or `unknown` -> unresolved; Recovery check eligible once terminated. */
  return {
    actionId: action.actionId,
    durablePhase: action.phase,
    effectivePhase,
    label: 'Result unknown. Check the field',
    recoveryEligible: taskTerminated,
  }
}

/**
 * Worker-exclusive SQLite writer for `desktop_assist_actions`.
 * Initializes the database, selects WAL, configures `busy_timeout` before first query,
 * runs declared monotonic migrations (`v1 -> v2 -> v3`) preserving unresolved records,
 * and enforces an independent operation deadline around durable writes.
 */
export class AssistActionsWriter {
  private readonly db: DatabaseSync
  private closed = false

  private constructor(db: DatabaseSync, private readonly defaultDeadlineMs: number) {
    this.db = db
  }

  /**
   * Open (or initialize & migrate) the worker-owned `desktop_assist_actions` SQLite database.
   * @param dbPath - absolute database file path under `$DSH_HOME`.
   * @param actionBusyTimeoutMs - SQLite `busy_timeout` applied before first query.
   * @param operationDeadlineMs - independent operation timeout bound.
   * @returns initialized {@link AssistActionsWriter}.
   */
  static async open(
    dbPath: string,
    actionBusyTimeoutMs: number = 100,
    operationDeadlineMs: number = 2_000,
  ): Promise<AssistActionsWriter> {
    if (!Number.isInteger(actionBusyTimeoutMs) || actionBusyTimeoutMs < 1) {
      throw new Error('desktop-assist: actionBusyTimeoutMs must be a positive integer')
    }
    const actual = resolve(dbPath)
    await mkdir(dirname(actual), { recursive: true, mode: 0o700 })
    try {
      const handle = await open(actual, 'wx', 0o600)
      await handle.close()
    } catch (error: unknown) {
      if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST')) {
        throw error
      }
    }

    const db = new DatabaseSync(actual)
    try {
      db.exec(`PRAGMA busy_timeout = ${String(actionBusyTimeoutMs)}`)
      db.exec('PRAGMA foreign_keys = ON')
      db.exec('PRAGMA journal_mode = WAL')
      db.exec('PRAGMA synchronous = FULL')

      const { user_version: schemaVer } = db.prepare('PRAGMA user_version').get() as { user_version: number }
      if (schemaVer !== 0 && schemaVer !== STORAGE_SQLITE_SCHEMA_VERSION) {
        throw new Error(`desktop-assist: incompatible SQLite schema version ${String(schemaVer)}`)
      }

      db.exec('BEGIN IMMEDIATE')
      try {
        db.exec(`
          CREATE TABLE IF NOT EXISTS units (
            name    TEXT PRIMARY KEY,
            version INTEGER NOT NULL
          ) STRICT
        `)
        db.exec(`
          CREATE TABLE IF NOT EXISTS unit_globals (
            unit  TEXT PRIMARY KEY REFERENCES units(name),
            value TEXT NOT NULL
          ) STRICT
        `)
        db.exec(`
          CREATE TABLE IF NOT EXISTS "${tasksTableName()}" (
            key   TEXT PRIMARY KEY,
            value TEXT NOT NULL
          ) STRICT
        `)
        db.exec(`
          CREATE TABLE IF NOT EXISTS "${actionsTableName()}" (
            key   TEXT PRIMARY KEY,
            value TEXT NOT NULL
          ) STRICT
        `)

        const unitRow = db.prepare('SELECT version FROM units WHERE name = ?').get(DESKTOP_ASSIST_ACTIONS_DOMAIN) as
          | { version: number }
          | undefined
        if (unitRow === undefined) {
          db.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run(
            DESKTOP_ASSIST_ACTIONS_DOMAIN,
            DESKTOP_ASSIST_ACTIONS_VERSION,
          )
        } else if (unitRow.version > DESKTOP_ASSIST_ACTIONS_VERSION || unitRow.version < 1) {
          throw new Error(
            `desktop-assist: unsupported desktop_assist_actions version ${String(unitRow.version)}`,
          )
        } else if (unitRow.version < DESKTOP_ASSIST_ACTIONS_VERSION) {
          migrateActionsDomainInTransaction(db, unitRow.version, DESKTOP_ASSIST_ACTIONS_VERSION)
        }

        if (schemaVer === 0) {
          db.exec(`PRAGMA user_version = ${String(STORAGE_SQLITE_SCHEMA_VERSION)}`)
        }
        db.exec('COMMIT')
      } catch (error: unknown) {
        try { db.exec('ROLLBACK') } catch { /* ignore */ }
        throw error
      }
      return new AssistActionsWriter(db, operationDeadlineMs)
    } catch (error: unknown) {
      db.close()
      throw error
    }
  }

  /** Persist the initial task row at Start (including guidance-only and zero-edit tasks). */
  recordTaskStart(task: Omit<AssistTaskRecord, 'schemaRevision'>): AssistTaskRecord {
    this.assertOpen()
    const full: AssistTaskRecord = { ...task, schemaRevision: DESKTOP_ASSIST_ACTIONS_VERSION }
    this.runBounded(() => {
      this.db.prepare(
        `INSERT OR REPLACE INTO "${tasksTableName()}" (key, value) VALUES (?, ?)`,
      ).run(full.sessionId, JSON.stringify(full))
    })
    return full
  }

  /** Mark a task row's teardown confirmed once termination completes. */
  markTaskTeardownConfirmed(sessionId: string): void {
    this.assertOpen()
    this.runBounded(() => {
      const row = this.db.prepare(
        `SELECT value FROM "${tasksTableName()}" WHERE key = ?`,
      ).get(sessionId) as { value: string } | undefined
      if (row === undefined) return
      const existing = JSON.parse(row.value) as AssistTaskRecord
      const updated: AssistTaskRecord = { ...existing, teardownConfirmed: true }
      this.db.prepare(
        `UPDATE "${tasksTableName()}" SET value = ? WHERE key = ?`,
      ).run(JSON.stringify(updated), sessionId)
    })
  }

  /**
   * Durably persist `prepared` inside `propose_edit.execute()` BEFORE authorizing the helper.
   * Rejects duplicate `actionId`s to guarantee single-use action identity.
   */
  persistPrepared(record: Omit<AssistActionRecord, 'phase'>): AssistActionRecord {
    this.assertOpen()
    const full: AssistActionRecord = { ...record, phase: 'prepared' }
    this.runBounded(() => {
      this.db.prepare(
        `INSERT INTO "${actionsTableName()}" (key, value) VALUES (?, ?)`,
      ).run(full.actionId, JSON.stringify(full))
    })
    return full
  }

  /**
   * Durably update an existing `prepared` action to its finalized phase (`rejected`,
   * `not-submitted`, `possibly-submitted`, `verified`, or `unknown`).
   */
  persistFinalPhase(
    actionId: string,
    phase: Exclude<AssistActionPhase, 'prepared'>,
    sanitizedEvidence: string,
    updatedAtMs: number = Date.now(),
  ): AssistActionRecord {
    this.assertOpen()
    return this.runBounded(() => {
      const row = this.db.prepare(
        `SELECT value FROM "${actionsTableName()}" WHERE key = ?`,
      ).get(actionId) as { value: string } | undefined
      if (row === undefined) {
        throw new Error(`desktop-assist: cannot finalize unknown actionId '${actionId}'`)
      }
      const existing = JSON.parse(row.value) as AssistActionRecord
      const next: AssistActionRecord = {
        ...existing,
        phase,
        sanitizedEvidence,
        updatedAtMs,
      }
      this.db.prepare(
        `UPDATE "${actionsTableName()}" SET value = ? WHERE key = ?`,
      ).run(JSON.stringify(next), actionId)
      return next
    })
  }

  /** Read one action row directly from the writer connection. */
  getAction(actionId: string): AssistActionRecord | undefined {
    this.assertOpen()
    const row = this.db.prepare(
      `SELECT value FROM "${actionsTableName()}" WHERE key = ?`,
    ).get(actionId) as { value: string } | undefined
    return row === undefined ? undefined : JSON.parse(row.value) as AssistActionRecord
  }

  /** Close the writer database connection idempotently. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('desktop-assist: AssistActionsWriter is closed')
  }

  private runBounded<T>(fn: () => T): T {
    const start = Date.now()
    const result = fn()
    if (Date.now() - start > this.defaultDeadlineMs) {
      throw new Error(`desktop-assist: durable action write exceeded operation deadline (${String(this.defaultDeadlineMs)} ms)`)
    }
    return result
  }
}

/**
 * Monotonic in-transaction migrations (`v1 -> v2 -> v3`) that preserve every existing
 * unresolved `prepared`, `possibly-submitted`, or `unknown` action record intact.
 */
function migrateActionsDomainInTransaction(db: DatabaseSync, fromVersion: number, toVersion: number): void {
  let version = fromVersion
  while (version < toVersion) {
    const nextVersion = version + 1
    const actionRows = db.prepare(`SELECT key, value FROM "${actionsTableName()}"`).all() as Array<{ key: string; value: string }>
    for (const row of actionRows) {
      const parsed = JSON.parse(row.value) as Record<string, unknown>
      const trail = Array.isArray(parsed.migrationTrail)
        ? [...parsed.migrationTrail.filter((n): n is number => typeof n === 'number'), nextVersion]
        : [version, nextVersion]
      if (nextVersion === 2 && typeof parsed.sanitizedEvidence !== 'string') {
        parsed.sanitizedEvidence = ''
      }
      if (nextVersion === 3 && typeof parsed.updatedAtMs !== 'number') {
        parsed.updatedAtMs = typeof parsed.createdAtMs === 'number' ? parsed.createdAtMs : 0
      }
      parsed.migrationTrail = trail
      db.prepare(`UPDATE "${actionsTableName()}" SET value = ? WHERE key = ?`).run(JSON.stringify(parsed), row.key)
    }

    const taskRows = db.prepare(`SELECT key, value FROM "${tasksTableName()}"`).all() as Array<{ key: string; value: string }>
    for (const row of taskRows) {
      const parsed = JSON.parse(row.value) as Record<string, unknown>
      parsed.schemaRevision = nextVersion
      if (typeof parsed.teardownConfirmed !== 'boolean') {
        parsed.teardownConfirmed = false
      }
      db.prepare(`UPDATE "${tasksTableName()}" SET value = ? WHERE key = ?`).run(JSON.stringify(parsed), row.key)
    }

    db.prepare('UPDATE units SET version = ? WHERE name = ?').run(nextVersion, DESKTOP_ASSIST_ACTIONS_DOMAIN)
    version = nextVersion
  }
}

/**
 * Companion-side read-only snapshot reader for `desktop_assist_actions`.
 * Never creates the database, never runs DDL or migrations, and distinguishes confirmed
 * clean first-use from missing/unreadable/corrupt/busy/incompatible states.
 * @param dbPath - expected `desktop_assist_actions` SQLite file path.
 * @param options - busy timeout and whether assist session headers/traces already exist on disk.
 * @returns typed {@link CompanionAssistSnapshot}.
 */
export async function readAssistActionsSnapshot(
  dbPath: string,
  options: {
    readonly busyTimeoutMs?: number
    readonly hasAssistSessionTraces: boolean
    readonly existingSessionLogIds?: ReadonlySet<string>
  },
): Promise<CompanionAssistSnapshot> {
  const snap = await readSqliteUnitSnapshot(dbPath, DESKTOP_ASSIST_ACTIONS_DESCRIPTOR, {
    busyTimeoutMs: options.busyTimeoutMs ?? 100,
  })

  if (snap.status === 'absent') {
    if (options.hasAssistSessionTraces) {
      return {
        status: 'unavailable',
        reason: 'missing-with-existing-traces',
        detail: 'desktop_assist_actions database is missing despite existing assistance session headers or traces',
      }
    }
    return { status: 'empty-first-use', tasks: [], actions: [] }
  }

  if (snap.status === 'unavailable') {
    return { status: 'unavailable', reason: snap.reason, detail: snap.detail }
  }

  if (snap.status === 'unit-absent') {
    if (options.hasAssistSessionTraces) {
      return {
        status: 'unavailable',
        reason: 'missing-with-existing-traces',
        detail: 'desktop_assist_actions unit is uninitialized despite existing assistance session traces',
      }
    }
    return { status: 'empty-first-use', tasks: [], actions: [] }
  }

  const tasksMap = snap.tables.tasks ?? {}
  const actionsMap = snap.tables.actions ?? {}
  const tasks: AssistTaskRecord[] = []
  const actions: AssistActionRecord[] = []

  for (const val of Object.values(tasksMap)) {
    if (isAssistTaskRecord(val)) tasks.push(val)
  }
  for (const val of Object.values(actionsMap)) {
    if (isAssistActionRecord(val)) actions.push(val)
  }

  const taskBySession = new Map(tasks.map(t => [t.sessionId, t]))
  const standaloneRecoveryActions = actions.filter((action) => {
    const task = taskBySession.get(action.sessionId)
    if (task === undefined || !task.teardownConfirmed) return false
    const sessionLogMissing = options.existingSessionLogIds !== undefined
      && !options.existingSessionLogIds.has(action.sessionId)
    const unresolved = action.phase === 'prepared'
      || action.phase === 'possibly-submitted'
      || action.phase === 'unknown'
    return sessionLogMissing && unresolved
  })

  return {
    status: 'ok',
    unitVersion: snap.unitVersion,
    tasks,
    actions,
    standaloneRecoveryActions,
  }
}

function isAssistTaskRecord(value: unknown): value is AssistTaskRecord {
  if (typeof value !== 'object' || value === null) return false
  const r = value as Record<string, unknown>
  return typeof r.sessionId === 'string'
    && typeof r.createdAtMs === 'number'
    && typeof r.appDisplayName === 'string'
    && (r.mode === 'guide' || r.mode === 'edit')
    && typeof r.teardownConfirmed === 'boolean'
}

function isAssistActionRecord(value: unknown): value is AssistActionRecord {
  if (typeof value !== 'object' || value === null) return false
  const r = value as Record<string, unknown>
  const phase = r.phase
  const validPhase = phase === 'prepared'
    || phase === 'rejected'
    || phase === 'not-submitted'
    || phase === 'possibly-submitted'
    || phase === 'verified'
    || phase === 'unknown'
  return typeof r.actionId === 'string'
    && typeof r.sessionId === 'string'
    && typeof r.toolCallId === 'string'
    && validPhase
    && typeof r.fieldLabel === 'string'
    && typeof r.windowRef === 'string'
    && typeof r.controlRef === 'string'
    && typeof r.sanitizedEvidence === 'string'
}

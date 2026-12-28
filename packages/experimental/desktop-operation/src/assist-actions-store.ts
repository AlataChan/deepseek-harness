/**
 * Durable `desktop_assist_actions` SQLite persistence (worker-only writer,
 * Companion-only read-only snapshot reader), monotonic domain migrations (`v1 -> v2 -> v3 -> v4`),
 * and reconciliation between durable desktop mutations (`edit` and `ui_action`) and session history.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/assist-actions-store
 */

import { DatabaseSync } from 'node:sqlite'
import { lstat, mkdir, open } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { KvUnitDescriptor } from '@deepseek-ai/dsh-storage'
import {
  readSqliteUnitSnapshot,
  readSqliteUnitSnapshotSync,
  STORAGE_SQLITE_SCHEMA_VERSION,
  type SqliteSnapshotUnavailableReason,
  type SqliteUnitSnapshotResult,
} from '@deepseek-ai/dsh-storage-sqlite'

/** Registered storage domain name for desktop assistance task and action records. */
export const DESKTOP_ASSIST_ACTIONS_DOMAIN = 'desktop_assist_actions'

/** Current monotonic domain version (`v1 -> v2 -> v3 -> v4`). */
export const DESKTOP_ASSIST_ACTIONS_VERSION = 4

/** Compatible unit versions accepted for migration or read-only inspection. */
export const DESKTOP_ASSIST_ACTIONS_DESCRIPTOR: KvUnitDescriptor = {
  name: DESKTOP_ASSIST_ACTIONS_DOMAIN,
  version: DESKTOP_ASSIST_ACTIONS_VERSION,
  compatibleVersions: [DESKTOP_ASSIST_ACTIONS_VERSION],
  tables: ['tasks', 'actions'],
  hasGlobal: false,
}

/** Discriminator separating background text edits from guarded in-window UI control actions. */
export type AssistActionKind = 'edit' | 'ui_action'

/** Allowed action verbs recorded on `ui_action` records. */
export type AssistUiActionType = 'press' | 'toggle' | 'select'

/** Durable lifecycle phases for a single `propose_edit` or `perform_ui_action` record. */
export type AssistActionPhase =
  | 'prepared'
  | 'rejected'
  | 'not-submitted'
  | 'requires-user-click'
  | 'possibly-submitted'
  | 'verified'
  | 'unknown'

/** Durable identity of the original target application instance for post-termination recovery checks. */
export interface AssistTargetAppInstance {
  readonly pid: number
  readonly startTimeMs: number
  readonly bundleId: string
}

/** Durable task row written at Start (including guidance-only and zero-edit tasks). */
export interface AssistTaskRecord {
  readonly sessionId: string
  readonly createdAtMs: number
  readonly appDisplayName: string
  readonly mode: 'guide' | 'edit'
  readonly teardownConfirmed: boolean
  readonly schemaRevision: number
  readonly targetAppInstance?: AssistTargetAppInstance
}

/** Durable action row persisted by the sealed worker before and after helper execution. */
export interface AssistActionRecord {
  readonly actionId: string
  readonly sessionId: string
  readonly toolCallId: string
  readonly actionKind: AssistActionKind
  readonly uiActionType?: AssistUiActionType
  readonly desiredChecked?: boolean
  readonly phase: AssistActionPhase
  readonly fieldLabel: string
  readonly windowRef: string
  readonly controlRef: string
  readonly documentId?: string
  readonly controlIdentifier?: string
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
    | 'Action verified'
    | 'Action verified, task cancelled'
    | 'Action verified, original session result unavailable'
    | 'Action declined'
    | 'Action not submitted'
    | 'Action requires your click'
    | 'Action result unknown. Check the app window'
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
 * @param hasValidatedTargetIdentity - whether target process, document, and control identity were validated.
 * @returns required user-facing presentation and Recovery check eligibility.
 */
export function reconcileAssistActionOutcome(
  action: AssistActionRecord,
  sessionEvidence: SessionActionEvidence,
  taskTerminated: boolean,
  hasValidatedTargetIdentity?: boolean,
): ReconciledActionPresentation {
  const effectivePhase: AssistActionPhase = action.phase === 'prepared' && taskTerminated
    ? 'possibly-submitted'
    : action.phase

  if (action.actionKind === 'ui_action') {
    if (effectivePhase === 'verified') {
      if (sessionEvidence === 'succeeded') {
        return {
          actionId: action.actionId,
          durablePhase: action.phase,
          effectivePhase,
          label: 'Action verified',
          recoveryEligible: false,
        }
      }
      if (sessionEvidence === 'aborted') {
        return {
          actionId: action.actionId,
          durablePhase: action.phase,
          effectivePhase,
          label: 'Action verified, task cancelled',
          recoveryEligible: false,
        }
      }
      return {
        actionId: action.actionId,
        durablePhase: action.phase,
        effectivePhase,
        label: 'Action verified, original session result unavailable',
        recoveryEligible: false,
      }
    }

    if (effectivePhase === 'rejected') {
      return {
        actionId: action.actionId,
        durablePhase: action.phase,
        effectivePhase,
        label: 'Action declined',
        recoveryEligible: false,
      }
    }

    if (effectivePhase === 'not-submitted') {
      return {
        actionId: action.actionId,
        durablePhase: action.phase,
        effectivePhase,
        label: 'Action not submitted',
        recoveryEligible: false,
      }
    }

    if (effectivePhase === 'requires-user-click') {
      return {
        actionId: action.actionId,
        durablePhase: action.phase,
        effectivePhase,
        label: 'Action requires your click',
        recoveryEligible: false,
      }
    }

    return {
      actionId: action.actionId,
      durablePhase: action.phase,
      effectivePhase,
      label: 'Action result unknown. Check the app window',
      recoveryEligible: false,
    }
  }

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

  /* `prepared`, `possibly-submitted`, or `unknown` -> unresolved; Recovery check eligible ONLY once terminated
     AND affirmative validated original app instance, document, and control identity exist (plan line 228). */
  const actionHasIdentity = isNonEmptyString(action.documentId)
    && !action.documentId.startsWith('win:')
    && isNonEmptyString(action.controlIdentifier)
  const identityOk = hasValidatedTargetIdentity === true && actionHasIdentity
  return {
    actionId: action.actionId,
    durablePhase: action.phase,
    effectivePhase,
    label: 'Result unknown. Check the field',
    recoveryEligible: taskTerminated && identityOk,
  }
}

/**
 * Worker-exclusive SQLite writer for `desktop_assist_actions`.
 * Inspects schema/unit compatibility BEFORE mutating journal mode or tables, configures
 * `busy_timeout` bounded by the remaining monotonic operation budget before every query/write,
 * enforces unique task/call identity and immutable terminal transitions, and runs declared
 * monotonic migrations (`v1 -> v2 -> v3`) preserving unresolved records.
 */
export class AssistActionsWriter {
  private readonly db: DatabaseSync
  private closed = false

  private constructor(
    db: DatabaseSync,
    private readonly actionBusyTimeoutMs: number,
    private readonly defaultDeadlineMs: number,
  ) {
    this.db = db
  }

  /**
   * Open (or initialize & migrate) the worker-owned `desktop_assist_actions` SQLite database.
   * @param dbPath - absolute database file path under `$DSH_HOME`.
   * @param actionBusyTimeoutMs - SQLite `busy_timeout` cap applied before each query.
   * @param operationDeadlineMs - independent monotonic operation timeout bound.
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
    if (!Number.isInteger(operationDeadlineMs) || operationDeadlineMs < 1) {
      throw new Error('desktop-assist: operationDeadlineMs must be a positive integer')
    }

    const deadlineNs = process.hrtime.bigint() + BigInt(operationDeadlineMs) * 1_000_000n
    const remainingBudgetMs = (): number => {
      const rem = Number((deadlineNs - process.hrtime.bigint()) / 1_000_000n)
      if (rem <= 0) {
        throw new Error(`desktop-assist: AssistActionsWriter.open exceeded operation deadline (${String(operationDeadlineMs)} ms)`)
      }
      return rem
    }

    const actual = resolve(dbPath)
    let existed = false
    try {
      const st = await lstat(actual)
      if (!st.isFile()) {
        throw new Error(`desktop-assist: database path '${actual}' is not a regular file`)
      }
      if (st.size === 0) {
        throw new Error(`desktop-assist: refusing to bootstrap pre-existing 0-byte database file '${actual}'`)
      }
      existed = true
    } catch (error: unknown) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined
      if (code !== 'ENOENT') throw error
      /* Main DB does not exist yet: refuse to bootstrap if orphaned SQLite sidecars survive! */
      for (const suffix of ['-wal', '-shm', '-journal']) {
        try {
          await lstat(`${actual}${suffix}`)
          throw new Error(`desktop-assist: refusing to bootstrap new database while orphaned sidecar '${actual}${suffix}' exists`)
        } catch (sidecarErr: unknown) {
          const sCode = typeof sidecarErr === 'object' && sidecarErr !== null && 'code' in sidecarErr
            ? String(sidecarErr.code)
            : undefined
          if (sCode !== 'ENOENT' && sCode !== 'ENOTDIR') throw sidecarErr
        }
      }
      existed = false
    }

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
      const preflightBusy = Math.max(1, Math.min(actionBusyTimeoutMs, remainingBudgetMs()))
      db.exec(`PRAGMA busy_timeout = ${String(preflightBusy)}`)

      /* Check schema and unit compatibility BEFORE changing journal_mode or creating any tables. */
      const { user_version: schemaVer } = db.prepare('PRAGMA user_version').get() as { user_version: number }
      if (schemaVer !== 0 && schemaVer !== STORAGE_SQLITE_SCHEMA_VERSION) {
        throw new Error(`desktop-assist: incompatible SQLite schema version ${String(schemaVer)}`)
      }
      if (existed && schemaVer === STORAGE_SQLITE_SCHEMA_VERSION) {
        const unitsTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'units'").get() as
          | { name: string }
          | undefined
        if (unitsTable === undefined) {
          throw new Error('desktop-assist: existing database is missing required units metadata table')
        }
        const preUnit = db.prepare('SELECT version FROM units WHERE name = ?').get(DESKTOP_ASSIST_ACTIONS_DOMAIN) as
          | { version: number }
          | undefined
        if (preUnit !== undefined) {
          if (preUnit.version > DESKTOP_ASSIST_ACTIONS_VERSION || preUnit.version < 1) {
            throw new Error(`desktop-assist: unsupported desktop_assist_actions version ${String(preUnit.version)}`)
          }
          /* Never silently recreate dropped physical tables for an already-initialized domain! */
          for (const table of [tasksTableName(), actionsTableName()]) {
            const tbl = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as
              | { name: string; sql: string | null }
              | undefined
            if (tbl === undefined) {
              throw new Error(`desktop-assist: corrupt database missing required table '${table}' for initialized unit`)
            }
            if (typeof tbl.sql !== 'string' || !/\bPRIMARY\s+KEY\b/i.test(tbl.sql)) {
              throw new Error(`desktop-assist: corrupt database table '${table}' missing PRIMARY KEY constraint`)
            }
          }
        }
        if (preUnit === undefined) {
          for (const table of [tasksTableName(), actionsTableName()]) {
            const surviving = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as
              | { name: string }
              | undefined
            if (surviving !== undefined) {
              throw new Error(`desktop-assist: corrupt database has physical table '${table}' without units metadata row`)
            }
          }
        }
      }

      const initBusy = Math.max(1, Math.min(actionBusyTimeoutMs, remainingBudgetMs()))
      db.exec(`PRAGMA busy_timeout = ${String(initBusy)}`)
      db.exec('PRAGMA foreign_keys = ON')
      db.exec('PRAGMA journal_mode = WAL')
      db.exec('PRAGMA synchronous = FULL')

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

      /* Enforce monotonic deadline on open completion. */
      remainingBudgetMs()
      return new AssistActionsWriter(db, actionBusyTimeoutMs, operationDeadlineMs)
    } catch (error: unknown) {
      db.close()
      throw error
    }
  }

  /**
   * Persist the initial task row at Start (including guidance-only and zero-edit tasks).
   * Rejects duplicate `sessionId` so a later Start can never overwrite or reopen a prior task.
   * @param task - initial task metadata without `schemaRevision`.
   * @param deadlineMs - optional bounded transaction retry deadline in ms.
   * @returns persisted {@link AssistTaskRecord}.
   */
  recordTaskStart(task: Omit<AssistTaskRecord, 'schemaRevision'>, deadlineMs?: number): AssistTaskRecord {
    this.assertOpen()
    const full: AssistTaskRecord = { ...task, schemaRevision: DESKTOP_ASSIST_ACTIONS_VERSION }
    if (!isValidAssistTaskRecord(full.sessionId, full)) {
      throw new Error('desktop-assist: invalid AssistTaskRecord payload')
    }
    const serialized = JSON.stringify(full)
    this.runBounded(() => {
      this.inImmediateTx(() => {
        const res = this.db.prepare(
          `INSERT INTO "${tasksTableName()}" (key, value) VALUES (?, ?)`,
        ).run(full.sessionId, serialized)
        if (res.changes !== 1) {
          throw new Error(
            `desktop-assist: task start insert did not persist for session '${full.sessionId}'`,
          )
        }
        const verifiedRow = this.db.prepare(
          `SELECT value FROM "${tasksTableName()}" WHERE key = ?`,
        ).get(full.sessionId) as { value: string } | undefined
        if (verifiedRow?.value !== serialized) {
          throw new Error(
            `desktop-assist: task start row readback mismatch for session '${full.sessionId}'`,
          )
        }
      })
    }, deadlineMs)
    return full
  }

  /**
   * Mark a task row's teardown confirmed once termination completes.
   * Already-confirmed rows remain idempotent no-ops; a zero-row compare-and-swap update throws so callers can retry.
   * When `options.requireExistingRow` is true, a missing task row also throws so owner-side pending confirmation
   * proofs are never deleted before an affirmative durable write succeeds.
   * When `options.acceptNeverStarted` is also true, a missing task row with zero action rows for the session
   * returns `'never-started'` instead of throwing. Callers may pass it only after physical teardown of every
   * process that could still call `recordTaskStart` for the session, so the row can never appear later.
   * Action rows referencing a missing task row still throw.
   * @param sessionId - reserved desktop-assist session ID.
   * @param deadlineMs - optional bounded transaction retry deadline in ms.
   * @param options - optional strictness flags (`requireExistingRow`, `acceptNeverStarted`).
   * @returns `'confirmed'` when the task row is (or already was) confirmed, `'never-started'` when no row exists.
   */
  markTaskTeardownConfirmed(
    sessionId: string,
    deadlineMs?: number,
    options?: { readonly requireExistingRow?: boolean; readonly acceptNeverStarted?: boolean },
  ): 'confirmed' | 'never-started' {
    this.assertOpen()
    let result: 'confirmed' | 'never-started' = 'confirmed'
    this.runBounded(() => {
      this.inImmediateTx(() => {
        result = 'confirmed'
        const row = this.db.prepare(
          `SELECT value FROM "${tasksTableName()}" WHERE key = ?`,
        ).get(sessionId) as { value: string } | undefined
        if (row === undefined) {
          if (options?.requireExistingRow === true) {
            if (options.acceptNeverStarted !== true) {
              throw new Error(
                `desktop-assist: task row '${sessionId}' is missing while confirming teardown`,
              )
            }
            const actionRows = this.db.prepare(
              `SELECT value FROM "${actionsTableName()}"`,
            ).all() as Array<{ value: string }>
            const referencing = actionRows.filter((r) => {
              const parsed = JSON.parse(r.value) as { readonly sessionId?: unknown }
              return parsed.sessionId === sessionId
            }).length
            if (referencing > 0) {
              throw new Error(
                `desktop-assist: task row '${sessionId}' is missing but ${String(referencing)} action row(s) reference it`,
              )
            }
          }
          result = 'never-started'
          return
        }
        const existing = JSON.parse(row.value) as AssistTaskRecord
        if (existing.teardownConfirmed) return
        const updated: AssistTaskRecord = { ...existing, teardownConfirmed: true }
        const serialized = JSON.stringify(updated)
        const res = this.db.prepare(
          `UPDATE "${tasksTableName()}" SET value = ? WHERE key = ? AND value = ?`,
        ).run(serialized, sessionId, row.value)
        if (res.changes !== 1) {
          throw new Error(
            `desktop-assist: concurrent modification prevented teardown confirmation of task '${sessionId}'`,
          )
        }
        const verifiedRow = this.db.prepare(
          `SELECT value FROM "${tasksTableName()}" WHERE key = ?`,
        ).get(sessionId) as { value: string } | undefined
        if (verifiedRow?.value !== serialized) {
          throw new Error(
            `desktop-assist: teardown confirmation update did not persist for task '${sessionId}'`,
          )
        }
      })
    }, deadlineMs)
    return result
  }

  /**
   * Durably persist `prepared` inside `propose_edit` / `perform_ui_action` BEFORE authorizing the helper.
   * Enforces active `edit` task ownership (rejecting orphan, `guide`, or terminated tasks),
   * unique `actionId`, and unique `(sessionId, toolCallId)` within one atomic transaction.
   * @param record - proposed action metadata prior to submission (`actionKind` defaults to `'edit'`).
   * @param deadlineMs - optional bounded transaction retry deadline in ms.
   * @returns persisted `prepared` {@link AssistActionRecord}.
   */
  persistPrepared(
    record: Omit<AssistActionRecord, 'phase' | 'actionKind'> & { readonly actionKind?: AssistActionKind },
    deadlineMs?: number,
  ): AssistActionRecord {
    this.assertOpen()
    const full: AssistActionRecord = {
      ...record,
      actionKind: record.actionKind ?? 'edit',
      phase: 'prepared',
    }
    if (!isValidAssistActionRecord(full.actionId, full)) {
      throw new Error('desktop-assist: invalid AssistActionRecord payload')
    }
    this.runBounded(() => {
      this.inImmediateTx(() => {
        const taskRow = this.db.prepare(
          `SELECT value FROM "${tasksTableName()}" WHERE key = ?`,
        ).get(full.sessionId) as { value: string } | undefined
        if (taskRow === undefined) {
          throw new Error(`desktop-assist: cannot persist prepared action for unknown session '${full.sessionId}'`)
        }
        const task: unknown = JSON.parse(taskRow.value)
        if (!isValidAssistTaskRecord(full.sessionId, task)) {
          throw new Error(`desktop-assist: owning task row '${full.sessionId}' is malformed`)
        }
        if (task.mode !== 'edit') {
          throw new Error(`desktop-assist: cannot persist edit action under non-edit task mode '${task.mode}'`)
        }
        if (task.teardownConfirmed) {
          throw new Error(`desktop-assist: cannot persist prepared action after task '${full.sessionId}' teardown confirmed`)
        }

        const existingRows = this.db.prepare(
          `SELECT key, value FROM "${actionsTableName()}"`,
        ).all() as Array<{ key: string; value: string }>
        for (const row of existingRows) {
          const parsed = JSON.parse(row.value) as Record<string, unknown>
          if (parsed.sessionId === full.sessionId && parsed.toolCallId === full.toolCallId) {
            throw new Error(
              `desktop-assist: duplicate (sessionId, toolCallId) = (${full.sessionId}, ${full.toolCallId})`,
            )
          }
        }

        const serialized = JSON.stringify(full)
        const res = this.db.prepare(
          `INSERT INTO "${actionsTableName()}" (key, value) VALUES (?, ?)`,
        ).run(full.actionId, serialized)
        if (res.changes !== 1) {
          throw new Error(
            `desktop-assist: prepared action insert did not persist for action '${full.actionId}'`,
          )
        }
        const verifiedRow = this.db.prepare(
          `SELECT value FROM "${actionsTableName()}" WHERE key = ?`,
        ).get(full.actionId) as { value: string } | undefined
        if (verifiedRow?.value !== serialized) {
          throw new Error(
            `desktop-assist: prepared action readback mismatch for action '${full.actionId}'`,
          )
        }
      })
    }, deadlineMs)
    return full
  }

  /**
   * Atomically finalize an existing `prepared` action to its terminal phase (`rejected`,
   * `not-submitted`, `possibly-submitted`, `verified`, or `unknown`).
   * Once finalized out of `prepared`, terminal phases are strictly immutable so late or
   * conflicting callbacks, cancellations, or replays can never alter a committed outcome.
   * @param actionId - identifier of the `prepared` action to finalize.
   * @param phase - terminal action phase.
   * @param sanitizedEvidence - sanitized outcome explanation.
   * @param updatedAtMs - finalization timestamp in epoch ms.
   * @param deadlineMs - optional bounded transaction retry deadline in ms.
   * @returns finalized {@link AssistActionRecord}.
   */
  persistFinalPhase(
    actionId: string,
    phase: Exclude<AssistActionPhase, 'prepared'>,
    sanitizedEvidence: string,
    updatedAtMs: number = Date.now(),
    deadlineMs?: number,
  ): AssistActionRecord {
    this.assertOpen()
    return this.runBounded(() => {
      return this.inImmediateTx(() => {
        const row = this.db.prepare(
          `SELECT value FROM "${actionsTableName()}" WHERE key = ?`,
        ).get(actionId) as { value: string } | undefined
        if (row === undefined) {
          throw new Error(`desktop-assist: cannot finalize unknown actionId '${actionId}'`)
        }
        const existing: unknown = JSON.parse(row.value)
        if (!isValidAssistActionRecord(actionId, existing)) {
          throw new Error(`desktop-assist: stored action '${actionId}' is malformed`)
        }
        if (existing.phase !== 'prepared') {
          throw new Error(
            `desktop-assist: action '${actionId}' already finalized in terminal phase '${existing.phase}' (cannot transition to '${phase}')`,
          )
        }
        const taskRow = this.db.prepare(
          `SELECT value FROM "${tasksTableName()}" WHERE key = ?`,
        ).get(existing.sessionId) as { value: string } | undefined
        if (taskRow !== undefined) {
          const parsedTask: unknown = JSON.parse(taskRow.value)
          if (isValidAssistTaskRecord(existing.sessionId, parsedTask) && parsedTask.teardownConfirmed) {
            throw new Error(
              `desktop-assist: cannot finalize action '${actionId}' after task '${existing.sessionId}' teardownConfirmed`,
            )
          }
        }
        if (!Number.isFinite(updatedAtMs) || updatedAtMs < existing.createdAtMs) {
          throw new Error(`desktop-assist: invalid updatedAtMs (${String(updatedAtMs)}) for action '${actionId}'`)
        }
        const next: AssistActionRecord = {
          ...existing,
          phase,
          sanitizedEvidence,
          updatedAtMs,
        }
        const serialized = JSON.stringify(next)
        const res = this.db.prepare(
          `UPDATE "${actionsTableName()}" SET value = ? WHERE key = ? AND value = ?`,
        ).run(serialized, actionId, row.value)
        if (res.changes !== 1) {
          throw new Error(`desktop-assist: concurrent modification prevented finalization of action '${actionId}'`)
        }
        const verifiedRow = this.db.prepare(
          `SELECT value FROM "${actionsTableName()}" WHERE key = ?`,
        ).get(actionId) as { value: string } | undefined
        if (verifiedRow?.value !== serialized) {
          throw new Error(`desktop-assist: finalization readback mismatch for action '${actionId}'`)
        }
        return next
      })
    }, deadlineMs)
  }

  /**
   * Read one action row directly from the writer connection.
   * @param actionId - action identifier to look up.
   * @returns stored {@link AssistActionRecord} or `undefined`.
   */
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

  private inImmediateTx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      this.db.exec('COMMIT')
      return value
    } catch (error: unknown) {
      try { this.db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
  }

  private runBounded<T>(fn: () => T, overrideDeadlineMs?: number): T {
    const budgetMs = overrideDeadlineMs ?? this.defaultDeadlineMs
    if (!Number.isFinite(budgetMs) || budgetMs <= 0) {
      throw new Error(`desktop-assist: operation deadline already expired (${String(budgetMs)} ms)`)
    }
    const effectiveBusyMs = Math.max(1, Math.min(this.actionBusyTimeoutMs, Math.floor(budgetMs)))
    this.db.exec(`PRAGMA busy_timeout = ${String(effectiveBusyMs)}`)
    const startNs = process.hrtime.bigint()
    const result = fn()
    const elapsedMs = Number((process.hrtime.bigint() - startNs) / 1_000_000n)
    if (elapsedMs > budgetMs) {
      throw new Error(`desktop-assist: durable action write exceeded operation deadline (${String(budgetMs)} ms)`)
    }
    return result
  }
}

/**
 * Monotonic in-transaction migrations (`v1 -> v2 -> v3 -> v4`) that preserve every existing
 * unresolved `prepared`, `possibly-submitted`, or `unknown` action record intact and backfill
 * legacy rows as `actionKind: 'edit'`.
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
      if (nextVersion === 4 && parsed.actionKind !== 'edit' && parsed.actionKind !== 'ui_action') {
        parsed.actionKind = 'edit'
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
 * Never creates the database, never runs DDL or migrations, rejects any malformed/partial/inconsistent
 * row or cross-record mismatch as `unavailable` (`corrupt`), and distinguishes confirmed clean
 * first-use from missing/unreadable/corrupt/busy/incompatible states.
 * @param dbPath - expected `desktop_assist_actions` SQLite file path.
 * @param options - busy timeout, optional monotonic deadline, and existing assist trace flags.
 * @returns typed {@link CompanionAssistSnapshot}.
 */
export async function readAssistActionsSnapshot(
  dbPath: string,
  options: {
    readonly busyTimeoutMs?: number
    readonly deadlineMs?: number
    readonly hasAssistSessionTraces: boolean
    readonly existingSessionLogIds?: ReadonlySet<string>
  },
): Promise<CompanionAssistSnapshot> {
  const snap = await readSqliteUnitSnapshot(dbPath, DESKTOP_ASSIST_ACTIONS_DESCRIPTOR, {
    busyTimeoutMs: options.busyTimeoutMs ?? 100,
    ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
  })
  return classifyAssistActionsSnapshot(snap, options)
}

/**
 * Non-blocking bounded Companion read-only snapshot reader for per-operation history listing/search.
 * Uses a 1 ms per-attempt SQLite busy timeout paired with asynchronous `setTimeout` backoff so
 * exclusive writer contention never stalls the Node event loop or Companion heartbeat timers.
 * @param dbPath - expected `desktop_assist_actions` SQLite file path.
 * @param options - total retry budget, optional abort signal, and trace flags.
 * @returns typed {@link CompanionAssistSnapshot}.
 */
export async function readAssistActionsSnapshotNonBlocking(
  dbPath: string,
  options: {
    readonly busyTimeoutMs?: number
    readonly signal?: AbortSignal
    readonly hasAssistSessionTraces: boolean
    readonly existingSessionLogIds?: ReadonlySet<string>
  },
): Promise<CompanionAssistSnapshot> {
  const totalBudgetMs = Math.max(1, Math.min(options.busyTimeoutMs ?? 100, 100))
  const startMs = performance.now()
  while (true) {
    options.signal?.throwIfAborted()
    const snap = await readSqliteUnitSnapshot(dbPath, DESKTOP_ASSIST_ACTIONS_DESCRIPTOR, {
      busyTimeoutMs: 1,
    })
    if (snap.status !== 'unavailable' || snap.reason !== 'busy') {
      return classifyAssistActionsSnapshot(snap, options)
    }
    const elapsed = performance.now() - startMs
    if (elapsed >= totalBudgetMs) {
      return classifyAssistActionsSnapshot(snap, options)
    }
    const waitMs = Math.min(10, Math.max(1, Math.floor(totalBudgetMs - elapsed)))
    await new Promise<void>((resolveWait) => { setTimeout(resolveWait, waitMs) })
  }
}

/**
 * Synchronous Companion read-only snapshot of `desktop_assist_actions` for synchronous
 * `ReadOnlyHistoryPolicy.evaluateHeader` hooks. Shares the exact fail-closed validation of
 * {@link readAssistActionsSnapshot} and performs zero database creation, DDL, or migrations.
 * @param dbPath - expected `desktop_assist_actions` SQLite file path.
 * @param options - busy timeout, optional monotonic deadline, and existing assist trace flags.
 * @returns typed {@link CompanionAssistSnapshot}.
 */
export function readAssistActionsSnapshotSync(
  dbPath: string,
  options: {
    readonly busyTimeoutMs?: number
    readonly deadlineMs?: number
    readonly hasAssistSessionTraces: boolean
    readonly existingSessionLogIds?: ReadonlySet<string>
  },
): CompanionAssistSnapshot {
  const snap = readSqliteUnitSnapshotSync(dbPath, DESKTOP_ASSIST_ACTIONS_DESCRIPTOR, {
    busyTimeoutMs: options.busyTimeoutMs ?? 100,
    ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
  })
  return classifyAssistActionsSnapshot(snap, options)
}

function classifyAssistActionsSnapshot(
  snap: SqliteUnitSnapshotResult,
  options: {
    readonly hasAssistSessionTraces: boolean
    readonly existingSessionLogIds?: ReadonlySet<string>
  },
): CompanionAssistSnapshot {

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

  /* `readSqliteUnitSnapshot` verifies every declared descriptor table exists before returning `status: 'ok'`. */
  const { tasks: tasksMap, actions: actionsMap } = snap.tables as {
    readonly tasks: Record<string, unknown>
    readonly actions: Record<string, unknown>
  }

  const tasks: AssistTaskRecord[] = []
  const taskBySession = new Map<string, AssistTaskRecord>()
  for (const [dbKey, val] of Object.entries(tasksMap)) {
    if (!isValidAssistTaskRecord(dbKey, val)) {
      return {
        status: 'unavailable',
        reason: 'corrupt',
        detail: `malformed or key-mismatched task record '${dbKey}'`,
      }
    }
    tasks.push(val)
    taskBySession.set(val.sessionId, val)
  }

  const actions: AssistActionRecord[] = []
  const seenSessionCalls = new Set<string>()
  for (const [dbKey, val] of Object.entries(actionsMap)) {
    if (!isValidAssistActionRecord(dbKey, val)) {
      return {
        status: 'unavailable',
        reason: 'corrupt',
        detail: `malformed or key-mismatched action record '${dbKey}'`,
      }
    }

    const callKey = `${val.sessionId}\0${val.toolCallId}`
    if (seenSessionCalls.has(callKey)) {
      return {
        status: 'unavailable',
        reason: 'corrupt',
        detail: `duplicate (sessionId, toolCallId) = (${val.sessionId}, ${val.toolCallId})`,
      }
    }
    seenSessionCalls.add(callKey)

    const task = taskBySession.get(val.sessionId)
    if (task === undefined) {
      return {
        status: 'unavailable',
        reason: 'corrupt',
        detail: `orphan action '${val.actionId}' references missing task '${val.sessionId}'`,
      }
    }
    if (task.mode !== 'edit') {
      return {
        status: 'unavailable',
        reason: 'corrupt',
        detail: `action '${val.actionId}' belongs to non-edit task '${val.sessionId}' (mode=${task.mode})`,
      }
    }
    actions.push(val)
  }

  const standaloneRecoveryActions = actions.filter((action) => {
    if (action.actionKind !== 'edit') return false
    const task = taskBySession.get(action.sessionId)
    if (task === undefined || !task.teardownConfirmed) return false
    /* Plan line 228: require validated original app instance, window, document, and control identity. */
    if (task.targetAppInstance === undefined) return false
    if (!isNonEmptyString(action.documentId) || action.documentId.startsWith('win:') || !isNonEmptyString(action.controlIdentifier)) {
      return false
    }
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

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isValidTargetAppInstance(value: unknown): value is AssistTargetAppInstance {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const r = value as Record<string, unknown>
  return typeof r.pid === 'number'
    && Number.isInteger(r.pid)
    && r.pid > 0
    && typeof r.startTimeMs === 'number'
    && Number.isFinite(r.startTimeMs)
    && r.startTimeMs > 0
    && isNonEmptyString(r.bundleId)
}

function isValidAssistTaskRecord(dbKey: string, value: unknown): value is AssistTaskRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const r = value as Record<string, unknown>
  if (!isNonEmptyString(r.sessionId) || r.sessionId !== dbKey) return false
  if (typeof r.createdAtMs !== 'number' || !Number.isFinite(r.createdAtMs) || r.createdAtMs < 0) return false
  if (!isNonEmptyString(r.appDisplayName)) return false
  if (r.mode !== 'guide' && r.mode !== 'edit') return false
  if (typeof r.teardownConfirmed !== 'boolean') return false
  if (r.schemaRevision !== DESKTOP_ASSIST_ACTIONS_VERSION) return false
  if (r.targetAppInstance !== undefined && !isValidTargetAppInstance(r.targetAppInstance)) return false
  return true
}

function isValidAssistActionRecord(dbKey: string, value: unknown): value is AssistActionRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const r = value as Record<string, unknown>
  const actionKind = r.actionKind
  if (actionKind !== 'edit' && actionKind !== 'ui_action') return false
  const phase = r.phase
  const validPhase = phase === 'prepared'
    || phase === 'rejected'
    || phase === 'not-submitted'
    || phase === 'requires-user-click'
    || phase === 'possibly-submitted'
    || phase === 'verified'
    || phase === 'unknown'
  if (!validPhase) return false
  if (actionKind === 'edit') {
    if (phase === 'requires-user-click') return false
    if (r.uiActionType !== undefined || r.desiredChecked !== undefined) return false
  } else {
    const uiActionType = r.uiActionType
    if (uiActionType !== 'press' && uiActionType !== 'toggle' && uiActionType !== 'select') return false
    if (uiActionType === 'toggle') {
      if (typeof r.desiredChecked !== 'boolean') return false
    } else if (r.desiredChecked !== undefined) {
      return false
    }
  }
  if (!isNonEmptyString(r.actionId) || r.actionId !== dbKey) return false
  if (!isNonEmptyString(r.sessionId)) return false
  if (!isNonEmptyString(r.toolCallId)) return false
  if (!isNonEmptyString(r.fieldLabel)) return false
  if (!isNonEmptyString(r.windowRef)) return false
  if (!isNonEmptyString(r.controlRef)) return false
  if (typeof r.sanitizedEvidence !== 'string') return false
  if (typeof r.createdAtMs !== 'number' || !Number.isFinite(r.createdAtMs) || r.createdAtMs < 0) return false
  if (typeof r.updatedAtMs !== 'number' || !Number.isFinite(r.updatedAtMs) || r.updatedAtMs < r.createdAtMs) return false
  if (r.documentId !== undefined && !isNonEmptyString(r.documentId)) return false
  if (r.controlIdentifier !== undefined && !isNonEmptyString(r.controlIdentifier)) return false
  if (r.migrationTrail !== undefined) {
    if (!Array.isArray(r.migrationTrail) || r.migrationTrail.length === 0) return false
    if (!r.migrationTrail.every(n => typeof n === 'number' && Number.isInteger(n) && n >= 1)) return false
  }
  return true
}

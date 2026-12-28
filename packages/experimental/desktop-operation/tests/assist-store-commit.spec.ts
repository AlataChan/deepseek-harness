import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AssistActionsWriter,
  DESKTOP_ASSIST_ACTIONS_DOMAIN,
  readAssistActionsSnapshotSync,
} from '../src/assist-actions-store.ts'

const TASKS_TABLE = `u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_tasks`
const ACTIONS_TABLE = `u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_actions`

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-assist-store-commit-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function execSql(dbPath: string, sql: string): void {
  const conn = new DatabaseSync(dbPath)
  try {
    conn.exec(sql)
  } finally {
    conn.close()
  }
}

describe('AssistActionsWriter in-transaction commit verification and rollback guarantees', () => {
  it('rejects no-op and mutated/wrong-payload prepared action inserts, rolls back cleanly, and succeeds on positive control', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'prepared-commit.sqlite')
    const writer = await AssistActionsWriter.open(dbPath, 100)
    cleanups.push(async () => { writer.close() })

    writer.recordTaskStart({
      sessionId: 'sess-prep-1',
      createdAtMs: 1_000,
      appDisplayName: 'Training App',
      mode: 'edit',
      teardownConfirmed: false,
    })

    const basePrepared = {
      actionId: 'act-prep-1',
      sessionId: 'sess-prep-1',
      toolCallId: 'tc-prep-1',
      fieldLabel: 'Department',
      windowRef: 'win_0_r1',
      controlRef: 'ctrl_1',
      documentId: 'file:///tmp/form.txt',
      controlIdentifier: 'dept-field',
      sanitizedEvidence: 'prepared before helper submission',
      createdAtMs: 1_000,
      updatedAtMs: 1_000,
    }

    /* 1. No-op BEFORE INSERT RAISE(IGNORE) trigger: changes === 0 throws and leaves row absent. */
    execSql(
      dbPath,
      `CREATE TRIGGER skip_prepared_insert BEFORE INSERT ON "${ACTIONS_TABLE}" BEGIN SELECT RAISE(IGNORE); END`,
    )
    expect(() => writer.persistPrepared(basePrepared))
      .toThrow(/prepared action insert did not persist/)
    expect(writer.getAction(basePrepared.actionId)).toBeUndefined()
    execSql(dbPath, 'DROP TRIGGER skip_prepared_insert')

    /* 2. Wrong-payload AFTER INSERT mutation trigger: in-transaction readback mismatch throws and rolls back! */
    execSql(
      dbPath,
      `CREATE TRIGGER corrupt_prepared_insert AFTER INSERT ON "${ACTIONS_TABLE}"
       BEGIN
         UPDATE "${ACTIONS_TABLE}" SET value = replace(NEW.value, '"prepared"', '"verified"') WHERE key = NEW.key;
       END`,
    )
    expect(() => writer.persistPrepared(basePrepared))
      .toThrow(/prepared action readback mismatch/)
    expect(writer.getAction(basePrepared.actionId)).toBeUndefined()
    execSql(dbPath, 'DROP TRIGGER corrupt_prepared_insert')

    /* 3. Row-deleting AFTER INSERT trigger: in-transaction readback undefined throws and rolls back cleanly. */
    execSql(
      dbPath,
      `CREATE TRIGGER delete_prepared_insert AFTER INSERT ON "${ACTIONS_TABLE}"
       BEGIN
         DELETE FROM "${ACTIONS_TABLE}" WHERE key = NEW.key;
       END`,
    )
    expect(() => writer.persistPrepared(basePrepared))
      .toThrow(/prepared action readback mismatch/)
    expect(writer.getAction(basePrepared.actionId)).toBeUndefined()
    execSql(dbPath, 'DROP TRIGGER delete_prepared_insert')

    /* 4. Positive control: removing fault triggers allows clean durable prepared insert. */
    const persisted = writer.persistPrepared(basePrepared)
    expect(persisted.phase).toBe('prepared')
    expect(writer.getAction(basePrepared.actionId)).toEqual(persisted)
  })

  it('rejects no-op, reverted, and wrong-payload action finalization updates inside the transaction and succeeds on positive control', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'final-commit.sqlite')
    const writer = await AssistActionsWriter.open(dbPath, 100)
    cleanups.push(async () => { writer.close() })

    writer.recordTaskStart({
      sessionId: 'sess-fin-1',
      createdAtMs: 1_000,
      appDisplayName: 'Training App',
      mode: 'edit',
      teardownConfirmed: false,
      targetAppInstance: { pid: 4242, startTimeMs: 500, bundleId: 'dev.octopus.fixture' },
    })
    writer.persistPrepared({
      actionId: 'act-fin-1',
      sessionId: 'sess-fin-1',
      toolCallId: 'tc-fin-1',
      fieldLabel: 'Department',
      windowRef: 'win_0_r1',
      controlRef: 'ctrl_1',
      documentId: 'file:///tmp/form.txt',
      controlIdentifier: 'dept-field',
      sanitizedEvidence: 'prepared',
      createdAtMs: 1_000,
      updatedAtMs: 1_000,
    })

    /* 1. No-op BEFORE UPDATE RAISE(IGNORE): changes === 0 throws and preserves prepared. */
    execSql(
      dbPath,
      `CREATE TRIGGER skip_final_update BEFORE UPDATE ON "${ACTIONS_TABLE}" BEGIN SELECT RAISE(IGNORE); END`,
    )
    expect(() => writer.persistFinalPhase('act-fin-1', 'verified', 'matched', 1_100))
      .toThrow(/concurrent modification prevented finalization/)
    expect(writer.getAction('act-fin-1')?.phase).toBe('prepared')
    execSql(dbPath, 'DROP TRIGGER skip_final_update')

    /* 2. Reverted AFTER UPDATE restoring OLD.value: in-transaction readback mismatch throws and preserves prepared! */
    execSql(
      dbPath,
      `CREATE TRIGGER revert_final_update AFTER UPDATE ON "${ACTIONS_TABLE}"
       BEGIN
         UPDATE "${ACTIONS_TABLE}" SET value = OLD.value WHERE key = OLD.key;
       END`,
    )
    expect(() => writer.persistFinalPhase('act-fin-1', 'verified', 'matched', 1_100))
      .toThrow(/finalization readback mismatch/)
    expect(writer.getAction('act-fin-1')?.phase).toBe('prepared')
    execSql(dbPath, 'DROP TRIGGER revert_final_update')

    /* 3. Wrong-payload AFTER UPDATE mutating evidence: readback mismatch rolls back and preserves prepared. */
    execSql(
      dbPath,
      `CREATE TRIGGER tamper_final_update AFTER UPDATE ON "${ACTIONS_TABLE}"
       BEGIN
         UPDATE "${ACTIONS_TABLE}" SET value = replace(NEW.value, '"matched"', '"tampered"') WHERE key = NEW.key;
       END`,
    )
    expect(() => writer.persistFinalPhase('act-fin-1', 'verified', 'matched', 1_100))
      .toThrow(/finalization readback mismatch/)
    expect(writer.getAction('act-fin-1')?.phase).toBe('prepared')
    execSql(dbPath, 'DROP TRIGGER tamper_final_update')

    /* 4. Positive control: removing fault triggers allows clean durable verified finalization. */
    const finalized = writer.persistFinalPhase('act-fin-1', 'verified', 'matched', 1_100)
    expect(finalized.phase).toBe('verified')
    expect(writer.getAction('act-fin-1')).toEqual(finalized)
  })

  it('verifies task start inserts and teardown confirmation updates in-transaction and requires existing row when requested', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'task-commit.sqlite')
    const writer = await AssistActionsWriter.open(dbPath, 100)
    cleanups.push(async () => { writer.close() })

    /* Missing task row throws when requireExistingRow is true. */
    expect(() => {
      writer.markTaskTeardownConfirmed('sess-missing', undefined, { requireExistingRow: true })
    }).toThrow(/is missing while confirming teardown/)
    /* After physical teardown, a missing row with no action rows resolves as never-started. */
    expect(writer.markTaskTeardownConfirmed('sess-missing', undefined, {
      requireExistingRow: true,
      acceptNeverStarted: true,
    })).toBe('never-started')

    const taskInput = {
      sessionId: 'sess-task-1',
      createdAtMs: 1_000,
      appDisplayName: 'Training App',
      mode: 'edit' as const,
      teardownConfirmed: false,
    }

    /* 1. No-op BEFORE INSERT on tasks table throws and leaves task absent. */
    execSql(
      dbPath,
      `CREATE TRIGGER skip_task_insert BEFORE INSERT ON "${TASKS_TABLE}" BEGIN SELECT RAISE(IGNORE); END`,
    )
    expect(() => writer.recordTaskStart(taskInput))
      .toThrow(/task start insert did not persist/)
    execSql(dbPath, 'DROP TRIGGER skip_task_insert')

    /* 2. Mutated AFTER INSERT on tasks table fails readback and rolls back. */
    execSql(
      dbPath,
      `CREATE TRIGGER corrupt_task_insert AFTER INSERT ON "${TASKS_TABLE}"
       BEGIN
         UPDATE "${TASKS_TABLE}" SET value = replace(NEW.value, '"Training App"', '"Wrong App"') WHERE key = NEW.key;
       END`,
    )
    expect(() => writer.recordTaskStart(taskInput))
      .toThrow(/task start row readback mismatch/)
    execSql(dbPath, 'DROP TRIGGER corrupt_task_insert')

    /* Positive control for task start. */
    writer.recordTaskStart(taskInput)

    /* 3. Reverted AFTER UPDATE on tasks table fails teardown readback and keeps teardownConfirmed=false. */
    execSql(
      dbPath,
      `CREATE TRIGGER revert_task_confirm AFTER UPDATE ON "${TASKS_TABLE}"
       BEGIN
         UPDATE "${TASKS_TABLE}" SET value = OLD.value WHERE key = OLD.key;
       END`,
    )
    expect(() => { writer.markTaskTeardownConfirmed('sess-task-1') })
      .toThrow(/teardown confirmation update did not persist/)
    execSql(dbPath, 'DROP TRIGGER revert_task_confirm')

    const snapBefore = readAssistActionsSnapshotSync(dbPath, { hasAssistSessionTraces: true })
    expect(snapBefore.status).toBe('ok')
    if (snapBefore.status === 'ok') {
      expect(snapBefore.tasks[0]?.teardownConfirmed).toBe(false)
    }

    /* Positive control for teardown confirmation. */
    writer.markTaskTeardownConfirmed('sess-task-1', undefined, { requireExistingRow: true })
    const snapAfter = readAssistActionsSnapshotSync(dbPath, { hasAssistSessionTraces: true })
    expect(snapAfter.status).toBe('ok')
    if (snapAfter.status === 'ok') {
      expect(snapAfter.tasks[0]?.teardownConfirmed).toBe(true)
    }

    /* Standalone recovery eligibility after confirmed teardown with missing vs present session log. */
    writer.recordTaskStart({
      sessionId: 'sess-standalone-1',
      createdAtMs: 2_000,
      appDisplayName: 'Training App',
      mode: 'edit',
      teardownConfirmed: false,
      targetAppInstance: { pid: 4242, startTimeMs: 500, bundleId: 'dev.octopus.fixture' },
    })
    writer.persistPrepared({
      actionId: 'act-standalone-1',
      sessionId: 'sess-standalone-1',
      toolCallId: 'tc-standalone-1',
      fieldLabel: 'Department',
      windowRef: 'win_0_r1',
      controlRef: 'ctrl_1',
      documentId: 'file:///tmp/standalone.txt',
      controlIdentifier: 'dept-field',
      sanitizedEvidence: 'prepared',
      createdAtMs: 2_000,
      updatedAtMs: 2_000,
    })
    writer.persistPrepared({
      actionId: 'act-standalone-2',
      sessionId: 'sess-standalone-1',
      toolCallId: 'tc-standalone-2',
      fieldLabel: 'Department',
      windowRef: 'win_0_r1',
      controlRef: 'ctrl_1',
      documentId: 'file:///tmp/standalone.txt',
      controlIdentifier: 'dept-field',
      sanitizedEvidence: 'prepared',
      createdAtMs: 2_000,
      updatedAtMs: 2_000,
    })
    writer.persistFinalPhase('act-standalone-2', 'possibly-submitted', 'readback timeout', 2_050)
    writer.persistPrepared({
      actionId: 'act-standalone-3',
      sessionId: 'sess-standalone-1',
      toolCallId: 'tc-standalone-3',
      fieldLabel: 'Department',
      windowRef: 'win_0_r1',
      controlRef: 'ctrl_1',
      documentId: 'file:///tmp/standalone.txt',
      controlIdentifier: 'dept-field',
      sanitizedEvidence: 'prepared',
      createdAtMs: 2_000,
      updatedAtMs: 2_000,
    })
    writer.persistFinalPhase('act-standalone-3', 'unknown', 'interrupted', 2_050)
    writer.persistPrepared({
      actionId: 'act-standalone-4',
      sessionId: 'sess-standalone-1',
      toolCallId: 'tc-standalone-4',
      fieldLabel: 'Department',
      windowRef: 'win_0_r1',
      controlRef: 'ctrl_1',
      documentId: 'file:///tmp/standalone.txt',
      controlIdentifier: 'dept-field',
      sanitizedEvidence: 'prepared',
      createdAtMs: 2_000,
      updatedAtMs: 2_000,
    })
    writer.persistFinalPhase('act-standalone-4', 'verified', 'matched', 2_050)
    writer.markTaskTeardownConfirmed('sess-standalone-1', undefined, { requireExistingRow: true })
    const snapMissingLog = readAssistActionsSnapshotSync(dbPath, {
      hasAssistSessionTraces: true,
      existingSessionLogIds: new Set(),
    })
    expect(snapMissingLog.status).toBe('ok')
    if (snapMissingLog.status === 'ok') {
      expect(snapMissingLog.standaloneRecoveryActions.map(a => a.actionId).sort()).toEqual([
        'act-standalone-1',
        'act-standalone-2',
        'act-standalone-3',
      ])
    }
    const snapPresentLog = readAssistActionsSnapshotSync(dbPath, {
      hasAssistSessionTraces: true,
      existingSessionLogIds: new Set(['sess-standalone-1']),
    })
    expect(snapPresentLog.status).toBe('ok')
    if (snapPresentLog.status === 'ok') {
      expect(snapPresentLog.standaloneRecoveryActions).toEqual([])
    }

    /* A missing task row whose session still owns action rows never resolves as never-started. */
    writer.close()
    execSql(dbPath, `DELETE FROM "${TASKS_TABLE}" WHERE key = 'sess-standalone-1'`)
    const reopened = await AssistActionsWriter.open(dbPath, 100)
    cleanups.push(async () => { reopened.close() })
    expect(() => reopened.markTaskTeardownConfirmed('sess-standalone-1', undefined, {
      requireExistingRow: true,
      acceptNeverStarted: true,
    })).toThrow(/is missing but 4 action row\(s\) reference it/)
  })
})

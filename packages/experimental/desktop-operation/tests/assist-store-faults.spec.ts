import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { STORAGE_SQLITE_SCHEMA_VERSION } from '@deepseek-ai/dsh-storage-sqlite'

interface OpenFaultState {
  openWxError?: { readonly targetPath: string; readonly error: Error & { code: string } } | undefined
}

const openFault: OpenFaultState = vi.hoisted(() => ({}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    open: (
      path: Parameters<typeof actual.open>[0],
      flags?: Parameters<typeof actual.open>[1],
      mode?: Parameters<typeof actual.open>[2],
    ) => {
      if (
        openFault.openWxError !== undefined
        && typeof path === 'string'
        && path === openFault.openWxError.targetPath
        && flags === 'wx'
      ) {
        return Promise.reject(openFault.openWxError.error)
      }
      return actual.open(path, flags, mode)
    },
  }
})

import {
  AssistActionsWriter,
  DESKTOP_ASSIST_ACTIONS_DOMAIN,
  DESKTOP_ASSIST_ACTIONS_VERSION,
  readAssistActionsSnapshot,
  readAssistActionsSnapshotNonBlocking,
  readAssistActionsSnapshotSync,
} from '../src/assist-actions-store.ts'

const dirs: string[] = []

afterEach(async () => {
  openFault.openWxError = undefined
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-assist-store-faults-'))
  dirs.push(dir)
  return dir
}

describe('AssistActionsWriter exclusive creation, shared bootstrap, rollback, teardown confirmation, and special keys', () => {
  it('propagates exact non-EEXIST open(wx) EACCES without creating a DB, then succeeds and persists across v3 reopen', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'actions.sqlite')

    const injectedEacces = Object.assign(new Error('EACCES: permission denied on exclusive create'), { code: 'EACCES' })
    openFault.openWxError = { targetPath: dbPath, error: injectedEacces }

    let unexpectedWriter: AssistActionsWriter | undefined
    let caught: unknown
    try {
      unexpectedWriter = await AssistActionsWriter.open(dbPath)
    } catch (error: unknown) {
      caught = error
    } finally {
      unexpectedWriter?.close()
    }
    expect(caught).toBe(injectedEacces)
    expect(existsSync(dbPath)).toBe(false)

    /* Positive control: clearing the fault allows clean bootstrap, task persistence, and idempotent v3 reopen. */
    openFault.openWxError = undefined
    const writer = await AssistActionsWriter.open(dbPath)
    try {
      const task = writer.recordTaskStart({
        sessionId: 'sess-wx-control',
        createdAtMs: 100,
        appDisplayName: 'Control App',
        mode: 'guide',
        teardownConfirmed: false,
      })
      expect(task.schemaRevision).toBe(DESKTOP_ASSIST_ACTIONS_VERSION)
    } finally {
      writer.close()
    }

    const reopened = await AssistActionsWriter.open(dbPath)
    try {
      expect(reopened.getAction('non-existent')).toBeUndefined()
    } finally {
      reopened.close()
    }

    const snap = await readAssistActionsSnapshot(dbPath, { hasAssistSessionTraces: true })
    expect(snap.status).toBe('ok')
    if (snap.status === 'ok') {
      expect(snap.tasks).toHaveLength(1)
      expect(snap.tasks[0]?.sessionId).toBe('sess-wx-control')
      expect(snap.tasks[0]?.teardownConfirmed).toBe(false)
    }
  })

  it('bootstraps desktop_assist_actions in an existing shared DB while preserving unrelated units and teardownConfirmed', async () => {
    const dir = await makeTempDir()
    const sharedDb = join(dir, 'shared-units.sqlite')
    {
      const db = new DatabaseSync(sharedDb)
      try {
        db.exec(`PRAGMA user_version = ${String(STORAGE_SQLITE_SCHEMA_VERSION)}`)
        db.exec('CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT')
        db.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run('unrelated_unit', 1)
      } finally {
        db.close()
      }
    }

    const writer = await AssistActionsWriter.open(sharedDb)
    try {
      writer.recordTaskStart({
        sessionId: 'sess-shared-1',
        createdAtMs: 100,
        appDisplayName: 'Shared DB App',
        mode: 'edit',
        teardownConfirmed: false,
      })
      writer.markTaskTeardownConfirmed('sess-shared-1')
    } finally {
      writer.close()
    }

    const snap = await readAssistActionsSnapshot(sharedDb, { hasAssistSessionTraces: true })
    expect(snap.status).toBe('ok')
    if (snap.status === 'ok') {
      expect(snap.unitVersion).toBe(DESKTOP_ASSIST_ACTIONS_VERSION)
      expect(snap.tasks).toHaveLength(1)
      expect(snap.tasks[0]?.sessionId).toBe('sess-shared-1')
      expect(snap.tasks[0]?.teardownConfirmed).toBe(true)
    }

    /* Confirm pre-existing unrelated unit row remained untouched in units metadata table. */
    const check = new DatabaseSync(sharedDb, { readOnly: true })
    try {
      const unrelated = check.prepare('SELECT version FROM units WHERE name = ?').get('unrelated_unit') as
        | { version: number }
        | undefined
      expect(unrelated).toEqual({ version: 1 })
    } finally {
      check.close()
    }
  })

  it('rolls back transaction-created tables and preserves the original row on unversioned unsupported-unit failure', async () => {
    const dir = await makeTempDir()
    const partialDb = join(dir, 'partial-unversioned.sqlite')
    {
      const db = new DatabaseSync(partialDb)
      try {
        /* user_version=0 with an unsupported future units row enters BEGIN IMMEDIATE, fails, and rolls back DDL. */
        db.exec('CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT')
        db.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run(DESKTOP_ASSIST_ACTIONS_DOMAIN, 99)
      } finally {
        db.close()
      }
    }

    await expect(AssistActionsWriter.open(partialDb)).rejects.toThrow(/unsupported desktop_assist_actions version 99/)

    /* Verify full rollback postconditions: user_version unchanged, transaction DDL reverted, original units row intact. */
    const verify = new DatabaseSync(partialDb, { readOnly: true })
    try {
      const ver = verify.prepare('PRAGMA user_version').get() as { user_version: number }
      expect(ver.user_version).toBe(0)
      const tables = verify.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{
        name: string
      }>
      expect(tables.map(t => t.name)).toEqual(['units'])
      const unitRow = verify.prepare('SELECT version FROM units WHERE name = ?').get(DESKTOP_ASSIST_ACTIONS_DOMAIN) as
        | { version: number }
        | undefined
      expect(unitRow).toEqual({ version: 99 })
    } finally {
      verify.close()
    }
  })

  it('surfaces zero-row teardown confirmation failure for retry, preserves idempotent confirmed writes, and guards action CAS', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'cas-conflict.sqlite')
    const writer = await AssistActionsWriter.open(dbPath)
    try {
      writer.recordTaskStart({
        sessionId: 'sess-cas',
        createdAtMs: 100,
        appDisplayName: 'CAS App',
        mode: 'edit',
        teardownConfirmed: false,
      })
      writer.persistPrepared({
        actionId: 'act-cas-1',
        sessionId: 'sess-cas',
        toolCallId: 'tc-cas-1',
        fieldLabel: 'Department',
        windowRef: 'win_0_r1',
        controlRef: 'ctrl_1',
        sanitizedEvidence: 'prepared',
        createdAtMs: 100,
        updatedAtMs: 100,
      })

      /* 1. Action finalization compare-and-swap conflict (changes !== 1) throws and succeeds on retry. */
      {
        const side = new DatabaseSync(dbPath)
        try {
          side.exec(`
            CREATE TRIGGER prevent_action_cas_update
            BEFORE UPDATE ON "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_actions"
            BEGIN
              SELECT RAISE(IGNORE);
            END
          `)
        } finally {
          side.close()
        }
      }
      expect(() => writer.persistFinalPhase('act-cas-1', 'verified', 'readback ok', 200))
        .toThrow(/concurrent modification prevented finalization/)
      {
        const side = new DatabaseSync(dbPath)
        try {
          side.exec('DROP TRIGGER prevent_action_cas_update')
        } finally {
          side.close()
        }
      }
      expect(writer.persistFinalPhase('act-cas-1', 'verified', 'readback ok', 200).phase).toBe('verified')

      /* 2. Teardown confirmation compare-and-swap zero-row update MUST throw instead of silently returning. */
      {
        const side = new DatabaseSync(dbPath)
        try {
          side.exec(`
            CREATE TRIGGER prevent_task_confirm_update
            BEFORE UPDATE ON "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_tasks"
            BEGIN
              SELECT RAISE(IGNORE);
            END
          `)
        } finally {
          side.close()
        }
      }
      expect(() => { writer.markTaskTeardownConfirmed('sess-cas') })
        .toThrow(/concurrent modification prevented teardown confirmation/)

      /* Fresh snapshot confirms teardownConfirmed is still false after failed update. */
      const beforeRetry = await readAssistActionsSnapshot(dbPath, { hasAssistSessionTraces: true })
      expect(beforeRetry.status).toBe('ok')
      if (beforeRetry.status === 'ok') {
        expect(beforeRetry.tasks[0]?.teardownConfirmed).toBe(false)
      }

      /* Removing blocker and retrying confirms teardown durably. */
      {
        const side = new DatabaseSync(dbPath)
        try {
          side.exec('DROP TRIGGER prevent_task_confirm_update')
        } finally {
          side.close()
        }
      }
      writer.markTaskTeardownConfirmed('sess-cas')

      const afterRetry = await readAssistActionsSnapshot(dbPath, { hasAssistSessionTraces: true })
      expect(afterRetry.status).toBe('ok')
      if (afterRetry.status === 'ok') {
        expect(afterRetry.tasks[0]?.teardownConfirmed).toBe(true)
      }

      /* Once confirmed, repeated markTaskTeardownConfirmed stays an idempotent no-op even with an UPDATE blocker. */
      {
        const side = new DatabaseSync(dbPath)
        try {
          side.exec(`
            CREATE TRIGGER prevent_task_confirm_update
            BEFORE UPDATE ON "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_tasks"
            BEGIN
              SELECT RAISE(IGNORE);
            END
          `)
        } finally {
          side.close()
        }
      }
      expect(() => { writer.markTaskTeardownConfirmed('sess-cas') }).not.toThrow()
    } finally {
      writer.close()
    }
  })

  it('round-trips __proto__ task and action keys cleanly across all three snapshot readers and rejects duplicates/mismatches', async () => {
    const dir = await makeTempDir()
    const readAll = async (dbPath: string) => {
      const opts = { hasAssistSessionTraces: true }
      const asyncSnap = await readAssistActionsSnapshot(dbPath, opts)
      const retryingSnap = await readAssistActionsSnapshotNonBlocking(dbPath, opts)
      const syncSnap = readAssistActionsSnapshotSync(dbPath, opts)
      expect(retryingSnap).toEqual(asyncSnap)
      expect(syncSnap).toEqual(asyncSnap)
      return asyncSnap
    }

    /* 1. Real writer persists a task and a prepared action keyed '__proto__' -> all three readers return both rows. */
    const writerDb = join(dir, 'proto-action-writer.sqlite')
    const writer = await AssistActionsWriter.open(writerDb)
    try {
      writer.recordTaskStart({
        sessionId: 'sess-normal',
        createdAtMs: 100,
        appDisplayName: 'Proto Action App',
        mode: 'edit',
        teardownConfirmed: false,
      })
      writer.persistPrepared({
        actionId: '__proto__',
        sessionId: 'sess-normal',
        toolCallId: 'tc-proto-1',
        fieldLabel: 'Department',
        windowRef: 'win_0_r1',
        controlRef: 'ctrl_1',
        sanitizedEvidence: 'prepared',
        createdAtMs: 100,
        updatedAtMs: 100,
      })
      expect(writer.getAction('__proto__')?.phase).toBe('prepared')
    } finally {
      writer.close()
    }
    const actionRoundTrip = await readAll(writerDb)
    expect(actionRoundTrip.status).toBe('ok')
    if (actionRoundTrip.status === 'ok') {
      expect(actionRoundTrip.tasks).toHaveLength(1)
      expect(actionRoundTrip.actions).toHaveLength(1)
      expect(actionRoundTrip.actions[0]?.actionId).toBe('__proto__')
    }

    /* 2. Real writer persists a task keyed '__proto__' -> all three readers preserve it cleanly. */
    const protoTaskDb = join(dir, 'proto-task-writer.sqlite')
    const taskWriter = await AssistActionsWriter.open(protoTaskDb)
    try {
      taskWriter.recordTaskStart({
        sessionId: '__proto__',
        createdAtMs: 100,
        appDisplayName: 'Proto Task App',
        mode: 'guide',
        teardownConfirmed: false,
      })
    } finally {
      taskWriter.close()
    }
    const taskRoundTrip = await readAll(protoTaskDb)
    expect(taskRoundTrip.status).toBe('ok')
    if (taskRoundTrip.status === 'ok') {
      expect(taskRoundTrip.tasks).toHaveLength(1)
      expect(taskRoundTrip.tasks[0]?.sessionId).toBe('__proto__')
    }

    /* 3. Duplicate '__proto__' action rows -> all three readers return unavailable/corrupt. */
    const dupProtoDb = join(dir, 'dup-proto-action.sqlite')
    {
      const db = new DatabaseSync(dupProtoDb)
      try {
        db.exec(`PRAGMA user_version = ${String(STORAGE_SQLITE_SCHEMA_VERSION)}`)
        db.exec('CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT')
        db.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run(
          DESKTOP_ASSIST_ACTIONS_DOMAIN,
          DESKTOP_ASSIST_ACTIONS_VERSION,
        )
        db.exec(`CREATE TABLE "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_tasks" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`)
        db.exec(
          `CREATE TABLE "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_actions" (id INTEGER PRIMARY KEY, key TEXT NOT NULL, value TEXT NOT NULL) STRICT`,
        )
        db.prepare(`INSERT INTO "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_tasks" (key, value) VALUES (?, ?)`).run(
          'S',
          JSON.stringify({
            sessionId: 'S',
            createdAtMs: 100,
            appDisplayName: 'Dup',
            mode: 'edit',
            teardownConfirmed: false,
            schemaRevision: DESKTOP_ASSIST_ACTIONS_VERSION,
          }),
        )
        const actJson = JSON.stringify({
          actionId: '__proto__',
          sessionId: 'S',
          toolCallId: 'tc-1',
          phase: 'prepared',
          fieldLabel: 'Dept',
          windowRef: 'w',
          controlRef: 'c',
          sanitizedEvidence: 'prepared',
          createdAtMs: 100,
          updatedAtMs: 100,
        })
        const ins = db.prepare(`INSERT INTO "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_actions" (id, key, value) VALUES (?, ?, ?)`)
        ins.run(1, '__proto__', actJson)
        ins.run(2, '__proto__', actJson)
      } finally {
        db.close()
      }
    }
    expect(await readAll(dupProtoDb)).toMatchObject({ status: 'unavailable', reason: 'corrupt' })

    /* 4. Key-mismatched '__proto__' action row (dbKey='__proto__', actionId='other') -> all three readers return corrupt. */
    const mismatchProtoDb = join(dir, 'mismatch-proto-action.sqlite')
    {
      const db = new DatabaseSync(mismatchProtoDb)
      try {
        db.exec(`PRAGMA user_version = ${String(STORAGE_SQLITE_SCHEMA_VERSION)}`)
        db.exec('CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT')
        db.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run(
          DESKTOP_ASSIST_ACTIONS_DOMAIN,
          DESKTOP_ASSIST_ACTIONS_VERSION,
        )
        db.exec(`CREATE TABLE "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_tasks" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`)
        db.exec(`CREATE TABLE "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_actions" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`)
        db.prepare(`INSERT INTO "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_tasks" (key, value) VALUES (?, ?)`).run(
          'S',
          JSON.stringify({
            sessionId: 'S',
            createdAtMs: 100,
            appDisplayName: 'Mismatch',
            mode: 'edit',
            teardownConfirmed: false,
            schemaRevision: DESKTOP_ASSIST_ACTIONS_VERSION,
          }),
        )
        db.prepare(`INSERT INTO "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_actions" (key, value) VALUES (?, ?)`).run(
          '__proto__',
          JSON.stringify({
            actionId: 'other',
            sessionId: 'S',
            toolCallId: 'tc-1',
            phase: 'prepared',
            fieldLabel: 'Dept',
            windowRef: 'w',
            controlRef: 'c',
            sanitizedEvidence: 'prepared',
            createdAtMs: 100,
            updatedAtMs: 100,
          }),
        )
      } finally {
        db.close()
      }
    }
    expect(await readAll(mismatchProtoDb)).toMatchObject({ status: 'unavailable', reason: 'corrupt' })
  })
})

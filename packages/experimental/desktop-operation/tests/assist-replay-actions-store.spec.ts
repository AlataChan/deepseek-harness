import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { STORAGE_SQLITE_SCHEMA_VERSION } from '@deepseek-ai/dsh-storage-sqlite'
import {
  AssistActionsWriter,
  DESKTOP_ASSIST_ACTIONS_DOMAIN,
  DESKTOP_ASSIST_ACTIONS_VERSION,
  readAssistActionsSnapshot,
  readAssistActionsSnapshotNonBlocking,
  readAssistActionsSnapshotSync,
  reconcileAssistActionOutcome,
  type AssistActionRecord,
  type AssistTaskRecord,
} from '../src/assist-actions-store.ts'

const dirs: string[] = []
const chmodRestores: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const target of chmodRestores.splice(0).reverse()) {
    try { await chmod(target, 0o700) } catch { /* ignore cleanup */ }
  }
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-assist-store-replay-'))
  dirs.push(dir)
  return dir
}

describe('AssistActionsWriter lifecycle, corruption refusal, deadlines, migrations, and validation', () => {
  it('validates open arguments, filesystem preconditions, schema/table integrity, and deadlines', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'actions.sqlite')

    await expect(AssistActionsWriter.open(dbPath, 0)).rejects.toThrow(/actionBusyTimeoutMs/)
    await expect(AssistActionsWriter.open(dbPath, 100, 0)).rejects.toThrow(/operationDeadlineMs/)

    /* Directory at dbPath -> rejected. */
    const dirPath = join(dir, 'dir-db.sqlite')
    await mkdir(dirPath)
    await expect(AssistActionsWriter.open(dirPath)).rejects.toThrow(/not a regular file/)

    /* Pre-existing 0-byte file -> rejected. */
    const emptyFile = join(dir, 'empty.sqlite')
    await writeFile(emptyFile, '')
    await expect(AssistActionsWriter.open(emptyFile)).rejects.toThrow(/0-byte/)

    /* Unreadable parent -> non-ENOENT error propagated. */
    const lockedDir = join(dir, 'locked')
    await mkdir(lockedDir)
    await chmod(lockedDir, 0o000)
    chmodRestores.push(lockedDir)
    await expect(AssistActionsWriter.open(join(lockedDir, 'db.sqlite'))).rejects.toThrow()

    /* Orphaned sidecars without main DB -> refused. */
    const orphanDb = join(dir, 'orphan-sidecar.sqlite')
    await writeFile(`${orphanDb}-wal`, 'stale')
    await expect(AssistActionsWriter.open(orphanDb)).rejects.toThrow(/orphaned sidecar/)

    /* Incompatible SQLite user_version -> refused. */
    const wrongSchema = join(dir, 'wrong-schema.sqlite')
    {
      const db = new DatabaseSync(wrongSchema)
      db.exec('PRAGMA user_version = 99')
      db.close()
    }
    await expect(AssistActionsWriter.open(wrongSchema)).rejects.toThrow(/incompatible SQLite schema version/)

    /* Existing DB with matching schema version but missing units table -> refused. */
    const noUnits = join(dir, 'no-units.sqlite')
    {
      const db = new DatabaseSync(noUnits)
      db.exec(`PRAGMA user_version = ${String(STORAGE_SQLITE_SCHEMA_VERSION)}`)
      db.exec('CREATE TABLE other (k TEXT PRIMARY KEY) STRICT')
      db.close()
    }
    await expect(AssistActionsWriter.open(noUnits)).rejects.toThrow(/missing required units metadata table/)

    /* Unsupported unit version (> current or < 1) -> refused before DDL. */
    const futureUnit = join(dir, 'future-unit.sqlite')
    {
      const db = new DatabaseSync(futureUnit)
      db.exec(`PRAGMA user_version = ${String(STORAGE_SQLITE_SCHEMA_VERSION)}`)
      db.exec('CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT')
      db.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run(DESKTOP_ASSIST_ACTIONS_DOMAIN, 99)
      db.close()
    }
    await expect(AssistActionsWriter.open(futureUnit)).rejects.toThrow(/unsupported desktop_assist_actions version/)

    /* Initialized unit missing physical table -> refused. */
    const missingTable = join(dir, 'missing-table.sqlite')
    {
      const db = new DatabaseSync(missingTable)
      db.exec(`PRAGMA user_version = ${String(STORAGE_SQLITE_SCHEMA_VERSION)}`)
      db.exec('CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT')
      db.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run(DESKTOP_ASSIST_ACTIONS_DOMAIN, DESKTOP_ASSIST_ACTIONS_VERSION)
      db.close()
    }
    await expect(AssistActionsWriter.open(missingTable)).rejects.toThrow(/missing required table/)

    /* Initialized unit whose physical table lacks PRIMARY KEY -> refused. */
    const noPkTable = join(dir, 'no-pk.sqlite')
    {
      const db = new DatabaseSync(noPkTable)
      db.exec(`PRAGMA user_version = ${String(STORAGE_SQLITE_SCHEMA_VERSION)}`)
      db.exec('CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT')
      db.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run(DESKTOP_ASSIST_ACTIONS_DOMAIN, DESKTOP_ASSIST_ACTIONS_VERSION)
      db.exec(`CREATE TABLE "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_tasks" (key TEXT NOT NULL, value TEXT NOT NULL) STRICT`)
      db.exec(`CREATE TABLE "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_actions" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`)
      db.close()
    }
    await expect(AssistActionsWriter.open(noPkTable)).rejects.toThrow(/missing PRIMARY KEY/)

    /* Uninitialized unit with surviving physical table -> refused. */
    const orphanPhysical = join(dir, 'orphan-physical.sqlite')
    {
      const db = new DatabaseSync(orphanPhysical)
      db.exec(`PRAGMA user_version = ${String(STORAGE_SQLITE_SCHEMA_VERSION)}`)
      db.exec('CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT')
      db.exec(`CREATE TABLE "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_tasks" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`)
      db.close()
    }
    await expect(AssistActionsWriter.open(orphanPhysical)).rejects.toThrow(/without units metadata row/)

    /* Operation deadline exceeded during open -> throws. */
    let ticks = 1_000_000_000n
    vi.spyOn(process.hrtime, 'bigint').mockImplementation(() => {
      ticks += 5_000_000_000n
      return ticks
    })
    await expect(AssistActionsWriter.open(join(dir, 'slow-open.sqlite'), 100, 10)).rejects.toThrow(/exceeded operation deadline/)
  })

  it('enforces writer guards for invalid payloads, guide-mode tasks, teardown immutability, timestamps, closed handles, and deadlines', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'writer-guards.sqlite')
    const writer = await AssistActionsWriter.open(dbPath, 100, 2000)

    /* Invalid task payload. */
    expect(() => writer.recordTaskStart({
      sessionId: '   ',
      createdAtMs: 100,
      appDisplayName: 'App',
      mode: 'edit',
      teardownConfirmed: false,
    })).toThrow(/invalid AssistTaskRecord/)

    /* Unknown sessionId on markTaskTeardownConfirmed is a safe no-op; double confirm is idempotent. */
    writer.markTaskTeardownConfirmed('sess-unknown')

    writer.recordTaskStart({
      sessionId: 'sess-guide',
      createdAtMs: 100,
      appDisplayName: 'Guide App',
      mode: 'guide',
      teardownConfirmed: false,
    })
    writer.markTaskTeardownConfirmed('sess-guide')
    writer.markTaskTeardownConfirmed('sess-guide')

    /* Invalid action payload. */
    expect(() => writer.persistPrepared({
      actionId: '',
      sessionId: 'sess-guide',
      toolCallId: 'tc-1',
      fieldLabel: 'Dept',
      windowRef: 'win_0',
      controlRef: 'ctrl_1',
      sanitizedEvidence: 'prep',
      createdAtMs: 100,
      updatedAtMs: 100,
    })).toThrow(/invalid AssistActionRecord/)

    /* Guide task rejects edit action persistence. */
    expect(() => writer.persistPrepared({
      actionId: 'act-guide',
      sessionId: 'sess-guide',
      toolCallId: 'tc-1',
      fieldLabel: 'Dept',
      windowRef: 'win_0',
      controlRef: 'ctrl_1',
      sanitizedEvidence: 'prep',
      createdAtMs: 100,
      updatedAtMs: 100,
    })).toThrow(/non-edit task mode/)

    /* Edit task + action finalization guards. */
    writer.recordTaskStart({
      sessionId: 'sess-edit',
      createdAtMs: 100,
      appDisplayName: 'Edit App',
      mode: 'edit',
      teardownConfirmed: false,
    })
    expect(writer.getAction('act-missing')).toBeUndefined()
    expect(() => writer.persistFinalPhase('act-missing', 'verified', 'ok', 200)).toThrow(/unknown actionId/)

    writer.persistPrepared({
      actionId: 'act-1',
      sessionId: 'sess-edit',
      toolCallId: 'tc-1',
      fieldLabel: 'Dept',
      windowRef: 'win_0',
      controlRef: 'ctrl_1',
      sanitizedEvidence: 'prep',
      createdAtMs: 200,
      updatedAtMs: 200,
    })
    /* Timestamp earlier than createdAtMs rejected. */
    expect(() => writer.persistFinalPhase('act-1', 'verified', 'ok', 150)).toThrow(/invalid updatedAtMs/)

    /* Teardown confirmed prevents later finalization of prepared actions. */
    writer.markTaskTeardownConfirmed('sess-edit')
    expect(() => writer.persistFinalPhase('act-1', 'verified', 'ok', 300)).toThrow(/after task .* teardownConfirmed/)

    /* Action whose owning task row is absent on disk still finalizes cleanly. */
    {
      const rawDb = new DatabaseSync(dbPath)
      rawDb.prepare(`INSERT INTO "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_actions" (key, value) VALUES (?, ?)`)
        .run('act-orphan-fin', JSON.stringify({
          actionId: 'act-orphan-fin',
          sessionId: 'sess-deleted',
          toolCallId: 'tc-orphan',
          actionKind: 'edit',
          phase: 'prepared',
          fieldLabel: 'Dept',
          windowRef: 'win_0',
          controlRef: 'ctrl_1',
          sanitizedEvidence: 'prep',
          createdAtMs: 100,
          updatedAtMs: 100,
        }))
      rawDb.close()
    }
    expect(writer.persistFinalPhase('act-orphan-fin', 'unknown', 'task gone', 200).phase).toBe('unknown')

    /* Non-positive override deadline rejected; elapsed > budget rejected. */
    expect(() => { writer.markTaskTeardownConfirmed('sess-edit', 0) }).toThrow(/already expired/)

    let t = 1_000_000_000n
    vi.spyOn(process.hrtime, 'bigint').mockImplementation(() => {
      t += 50_000_000n
      return t
    })
    expect(() => { writer.markTaskTeardownConfirmed('sess-unknown', 10) }).toThrow(/exceeded operation deadline/)
    vi.restoreAllMocks()

    /* Malformed stored task and action rows on disk rejected fail-closed by writer. */
    {
      const rawDb = new DatabaseSync(dbPath)
      rawDb.prepare(`INSERT INTO "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_tasks" (key, value) VALUES (?, ?)`)
        .run('sess-bad-row', JSON.stringify({ broken: true }))
      rawDb.prepare(`INSERT INTO "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_actions" (key, value) VALUES (?, ?)`)
        .run('act-bad-row', JSON.stringify({ broken: true }))
      rawDb.close()
    }
    expect(() => writer.persistPrepared({
      actionId: 'act-for-bad-task',
      sessionId: 'sess-bad-row',
      toolCallId: 'tc-bad',
      fieldLabel: 'Dept',
      windowRef: 'win_0',
      controlRef: 'ctrl_1',
      sanitizedEvidence: 'prep',
      createdAtMs: 200,
      updatedAtMs: 200,
    })).toThrow(/owning task row .* is malformed/)
    expect(() => writer.persistFinalPhase('act-bad-row', 'verified', 'ok', 300)).toThrow(/stored action .* is malformed/)

    /* Closing twice is idempotent; operations after close throw. */
    writer.close()
    writer.close()
    expect(() => writer.getAction('act-1')).toThrow(/is closed/)
  })

  it('migrates v1 predecessor rows with missing optional fields and validates non-blocking snapshots, corruption, and recovery rules', async () => {
    const dir = await makeTempDir()

    /* Seed v1 predecessor DB with minimal v1 rows (no sanitizedEvidence, no updatedAtMs, no teardownConfirmed, existing migrationTrail). */
    const v1Path = join(dir, 'v1-migrate.sqlite')
    {
      const db = new DatabaseSync(v1Path)
      db.exec(`PRAGMA user_version = ${String(STORAGE_SQLITE_SCHEMA_VERSION)}`)
      db.exec('CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT')
      db.exec('CREATE TABLE unit_globals (unit TEXT PRIMARY KEY REFERENCES units(name), value TEXT NOT NULL) STRICT')
      db.exec(`CREATE TABLE "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_tasks" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`)
      db.exec(`CREATE TABLE "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_actions" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`)
      db.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run(DESKTOP_ASSIST_ACTIONS_DOMAIN, 1)
      db.prepare(`INSERT INTO "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_tasks" (key, value) VALUES (?, ?)`)
        .run('sess-v1', JSON.stringify({ sessionId: 'sess-v1', createdAtMs: 10, appDisplayName: 'Legacy App', mode: 'edit' }))
      db.prepare(`INSERT INTO "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_actions" (key, value) VALUES (?, ?)`)
        .run('act-v1-a', JSON.stringify({
          actionId: 'act-v1-a',
          sessionId: 'sess-v1',
          toolCallId: 'tc-a',
          phase: 'prepared',
          fieldLabel: 'Dept',
          windowRef: 'win_0',
          controlRef: 'ctrl_1',
          createdAtMs: 10,
        }))
      db.prepare(`INSERT INTO "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_actions" (key, value) VALUES (?, ?)`)
        .run('act-v1-b', JSON.stringify({
          actionId: 'act-v1-b',
          sessionId: 'sess-v1',
          toolCallId: 'tc-b',
          phase: 'unknown',
          fieldLabel: 'Contact',
          windowRef: 'win_1',
          controlRef: 'ctrl_2',
          migrationTrail: [1],
        }))
      db.close()
    }
    const migrated = await AssistActionsWriter.open(v1Path)
    const a1 = migrated.getAction('act-v1-a')
    expect(a1?.sanitizedEvidence).toBe('')
    expect(a1?.updatedAtMs).toBe(10)
    expect(a1?.actionKind).toBe('edit')
    expect(a1?.migrationTrail).toEqual([1, 2, 3, 4])
    const a2 = migrated.getAction('act-v1-b')
    expect(a2?.updatedAtMs).toBe(0)
    expect(a2?.actionKind).toBe('edit')
    expect(a2?.migrationTrail).toEqual([1, 2, 3, 4])
    migrated.close()

    /* Non-blocking snapshot reader handles transient busy contention, sustained busy exhaustion, and abort. */
    const livePath = join(dir, 'nonblocking.sqlite')
    const liveWriter = await AssistActionsWriter.open(livePath)
    liveWriter.recordTaskStart({
      sessionId: 'sess-nb',
      createdAtMs: 100,
      appDisplayName: 'NB App',
      mode: 'edit',
      teardownConfirmed: false,
      targetAppInstance: { pid: 99, startTimeMs: 1234, bundleId: 'dev.octopus.nb' },
    })
    liveWriter.persistPrepared({
      actionId: 'act-nb',
      sessionId: 'sess-nb',
      toolCallId: 'tc-nb',
      fieldLabel: 'Dept',
      windowRef: 'win_0',
      controlRef: 'ctrl_1',
      documentId: 'doc-real',
      controlIdentifier: 'dept-id',
      sanitizedEvidence: 'prep',
      createdAtMs: 100,
      updatedAtMs: 100,
    })
    liveWriter.markTaskTeardownConfirmed('sess-nb')
    liveWriter.close()

    /* Hold exclusive lock on a rollback-journal copy so BEGIN EXCLUSIVE blocks readers, then release -> retries and succeeds! */
    const holder = new DatabaseSync(livePath)
    holder.exec('PRAGMA journal_mode = DELETE')
    holder.exec('BEGIN EXCLUSIVE')
    const releaseTimer = setTimeout(() => {
      try { holder.exec('ROLLBACK') } catch { /* ignore */ }
    }, 15)
    const recoveredSnap = await readAssistActionsSnapshotNonBlocking(livePath, {
      busyTimeoutMs: 100,
      hasAssistSessionTraces: true,
      existingSessionLogIds: new Set(),
    })
    clearTimeout(releaseTimer)
    try { holder.exec('ROLLBACK') } catch { /* already rolled back */ }
    expect(recoveredSnap.status).toBe('ok')
    if (recoveredSnap.status === 'ok') {
      expect(recoveredSnap.standaloneRecoveryActions).toHaveLength(1)
    }

    /* Sustained exclusive lock -> exhausts retry budget cleanly as unavailable/busy. */
    holder.exec('BEGIN EXCLUSIVE')
    try {
      const busySnap = await readAssistActionsSnapshotNonBlocking(livePath, {
        busyTimeoutMs: 15,
        hasAssistSessionTraces: false,
      })
      expect(busySnap).toMatchObject({ status: 'unavailable', reason: 'busy' })

      /* Already-aborted signal throws immediately. */
      const ac = new AbortController()
      ac.abort(new Error('cancelled snapshot'))
      await expect(readAssistActionsSnapshotNonBlocking(livePath, {
        signal: ac.signal,
        hasAssistSessionTraces: false,
      })).rejects.toThrow(/cancelled snapshot/)
    } finally {
      holder.exec('ROLLBACK')
      holder.close()
    }

    /* unit-absent classification with and without assist session traces. */
    const unitAbsentDb = join(dir, 'unit-absent.sqlite')
    {
      const db = new DatabaseSync(unitAbsentDb)
      db.exec(`PRAGMA user_version = ${String(STORAGE_SQLITE_SCHEMA_VERSION)}`)
      db.exec('CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT')
      db.close()
    }
    expect(readAssistActionsSnapshotSync(unitAbsentDb, { hasAssistSessionTraces: false })).toMatchObject({
      status: 'empty-first-use',
    })
    expect(readAssistActionsSnapshotSync(unitAbsentDb, { hasAssistSessionTraces: true })).toMatchObject({
      status: 'unavailable',
      reason: 'missing-with-existing-traces',
    })

    /* Standalone recovery exclusion checks: unconfirmed, missing targetAppInstance, synthetic `win:` docId, missing controlIdentifier. */
    const recPath = join(dir, 'recovery-filters.sqlite')
    const recWriter = await AssistActionsWriter.open(recPath)
    recWriter.recordTaskStart({
      sessionId: 'sess-no-instance',
      createdAtMs: 100,
      appDisplayName: 'App',
      mode: 'edit',
      teardownConfirmed: false,
    })
    recWriter.persistPrepared({
      actionId: 'act-no-instance',
      sessionId: 'sess-no-instance',
      toolCallId: 'tc-no-inst',
      fieldLabel: 'Dept',
      windowRef: 'win_0',
      controlRef: 'ctrl_1',
      documentId: 'doc-1',
      controlIdentifier: 'id-1',
      sanitizedEvidence: 'prep',
      createdAtMs: 100,
      updatedAtMs: 100,
    })
    recWriter.markTaskTeardownConfirmed('sess-no-instance')
    recWriter.recordTaskStart({
      sessionId: 'sess-unconfirmed',
      createdAtMs: 100,
      appDisplayName: 'App',
      mode: 'edit',
      teardownConfirmed: false,
      targetAppInstance: { pid: 1, startTimeMs: 1, bundleId: 'dev.app' },
    })
    recWriter.recordTaskStart({
      sessionId: 'sess-win-doc',
      createdAtMs: 100,
      appDisplayName: 'App',
      mode: 'edit',
      teardownConfirmed: false,
      targetAppInstance: { pid: 1, startTimeMs: 1, bundleId: 'dev.app' },
    })
    recWriter.persistPrepared({
      actionId: 'act-unconfirmed',
      sessionId: 'sess-unconfirmed',
      toolCallId: 'tc-1',
      fieldLabel: 'Dept',
      windowRef: 'win_0',
      controlRef: 'ctrl_1',
      documentId: 'doc-1',
      controlIdentifier: 'id-1',
      sanitizedEvidence: 'prep',
      createdAtMs: 100,
      updatedAtMs: 100,
    })
    recWriter.persistPrepared({
      actionId: 'act-win-doc',
      sessionId: 'sess-win-doc',
      toolCallId: 'tc-1',
      fieldLabel: 'Dept',
      windowRef: 'win_0',
      controlRef: 'ctrl_1',
      documentId: 'win:synthetic',
      controlIdentifier: 'id-1',
      sanitizedEvidence: 'prep',
      createdAtMs: 100,
      updatedAtMs: 100,
    })
    recWriter.markTaskTeardownConfirmed('sess-win-doc')
    recWriter.close()
    const recSnap = await readAssistActionsSnapshot(recPath, {
      deadlineMs: 5_000,
      hasAssistSessionTraces: true,
      existingSessionLogIds: new Set(),
    })
    expect(readAssistActionsSnapshotSync(recPath, {
      deadlineMs: 5_000,
      hasAssistSessionTraces: true,
    }).status).toBe('ok')
    expect(recSnap.status).toBe('ok')
    if (recSnap.status === 'ok') {
      expect(recSnap.standaloneRecoveryActions).toEqual([])
    }

    /* Validate every malformed task & action record rejection path in classifyAssistActionsSnapshot. */
    const validTask: AssistTaskRecord = {
      sessionId: 's1',
      createdAtMs: 100,
      appDisplayName: 'App',
      mode: 'edit',
      teardownConfirmed: false,
      schemaRevision: DESKTOP_ASSIST_ACTIONS_VERSION,
      targetAppInstance: { pid: 10, startTimeMs: 100, bundleId: 'dev.app' },
    }
    const validAction: AssistActionRecord = {
      actionId: 'a1',
      sessionId: 's1',
      toolCallId: 'tc1',
      actionKind: 'edit',
      phase: 'prepared',
      fieldLabel: 'Dept',
      windowRef: 'win_0',
      controlRef: 'ctrl_1',
      documentId: 'doc-1',
      controlIdentifier: 'dept-1',
      sanitizedEvidence: 'prep',
      createdAtMs: 100,
      updatedAtMs: 100,
      migrationTrail: [1, 2, 3, 4],
    }

    const badTasks: unknown[] = [
      null,
      { ...validTask, sessionId: 'wrong-key' },
      { ...validTask, createdAtMs: -1 },
      { ...validTask, appDisplayName: '' },
      { ...validTask, mode: 'other' },
      { ...validTask, teardownConfirmed: 'yes' },
      { ...validTask, schemaRevision: 1 },
      { ...validTask, targetAppInstance: null },
      { ...validTask, targetAppInstance: { pid: 0, startTimeMs: 100, bundleId: 'dev.app' } },
    ]
    for (let i = 0; i < badTasks.length; i += 1) {
      const p = join(dir, `bad-task-${String(i)}.sqlite`)
      const w = await AssistActionsWriter.open(p)
      w.close()
      const db = new DatabaseSync(p)
      db.prepare(`INSERT INTO "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_tasks" (key, value) VALUES (?, ?)`)
        .run('s1', JSON.stringify(badTasks[i]))
      db.close()
      expect(readAssistActionsSnapshotSync(p, { hasAssistSessionTraces: false })).toMatchObject({
        status: 'unavailable',
        reason: 'corrupt',
      })
    }

    const badActions: unknown[] = [
      null,
      { ...validAction, actionKind: 'bogus' },
      { ...validAction, actionKind: 'edit', phase: 'requires-user-click' },
      { ...validAction, actionKind: 'edit', uiActionType: 'press' },
      { ...validAction, actionKind: 'ui_action' },
      { ...validAction, actionKind: 'ui_action', uiActionType: 'toggle' },
      { ...validAction, actionKind: 'ui_action', uiActionType: 'press', desiredChecked: true },
      { ...validAction, phase: 'bogus' },
      { ...validAction, actionId: 'wrong-key' },
      { ...validAction, sessionId: '' },
      { ...validAction, toolCallId: '' },
      { ...validAction, fieldLabel: '' },
      { ...validAction, windowRef: '' },
      { ...validAction, controlRef: '' },
      { ...validAction, sanitizedEvidence: 123 },
      { ...validAction, createdAtMs: -1 },
      { ...validAction, updatedAtMs: 50 },
      { ...validAction, documentId: '  ' },
      { ...validAction, controlIdentifier: '  ' },
      { ...validAction, migrationTrail: [] },
      { ...validAction, migrationTrail: [0] },
    ]
    for (let i = 0; i < badActions.length; i += 1) {
      const p = join(dir, `bad-action-${String(i)}.sqlite`)
      const w = await AssistActionsWriter.open(p)
      w.recordTaskStart({
        sessionId: 's1',
        createdAtMs: 100,
        appDisplayName: 'App',
        mode: 'edit',
        teardownConfirmed: false,
      })
      w.close()
      const db = new DatabaseSync(p)
      db.prepare(`INSERT INTO "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_actions" (key, value) VALUES (?, ?)`)
        .run('a1', JSON.stringify(badActions[i]))
      db.close()
      expect(readAssistActionsSnapshotSync(p, { hasAssistSessionTraces: false })).toMatchObject({
        status: 'unavailable',
        reason: 'corrupt',
      })
    }

    /* Duplicate (sessionId, toolCallId) and guide-owned action rejected as corrupt by reader. */
    const dupCallDb = join(dir, 'dup-call.sqlite')
    {
      const w = await AssistActionsWriter.open(dupCallDb)
      w.recordTaskStart({ sessionId: 's1', createdAtMs: 100, appDisplayName: 'App', mode: 'edit', teardownConfirmed: false })
      w.close()
      const db = new DatabaseSync(dupCallDb)
      db.prepare(`INSERT INTO "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_actions" (key, value) VALUES (?, ?)`)
        .run('a1', JSON.stringify(validAction))
      db.prepare(`INSERT INTO "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_actions" (key, value) VALUES (?, ?)`)
        .run('a2', JSON.stringify({ ...validAction, actionId: 'a2' }))
      db.close()
      expect(readAssistActionsSnapshotSync(dupCallDb, { hasAssistSessionTraces: false })).toMatchObject({
        status: 'unavailable',
        reason: 'corrupt',
      })
    }

    const guideActionDb = join(dir, 'guide-action.sqlite')
    {
      const w = await AssistActionsWriter.open(guideActionDb)
      w.recordTaskStart({ sessionId: 's1', createdAtMs: 100, appDisplayName: 'App', mode: 'guide', teardownConfirmed: false })
      w.close()
      const db = new DatabaseSync(guideActionDb)
      db.prepare(`INSERT INTO "u_${DESKTOP_ASSIST_ACTIONS_DOMAIN}_actions" (key, value) VALUES (?, ?)`)
        .run('a1', JSON.stringify(validAction))
      db.close()
      expect(readAssistActionsSnapshotSync(guideActionDb, { hasAssistSessionTraces: false })).toMatchObject({
        status: 'unavailable',
        reason: 'corrupt',
      })
    }

    /* Verify reconcileAssistActionOutcome for rejected and verified-aborted/missing rows. */
    expect(reconcileAssistActionOutcome({ ...validAction, phase: 'rejected' }, 'succeeded', true, true)).toMatchObject({
      label: 'Edit declined',
      recoveryEligible: false,
    })
    expect(reconcileAssistActionOutcome({ ...validAction, phase: 'verified' }, 'aborted', true, true)).toMatchObject({
      label: 'Edit verified, task cancelled',
      recoveryEligible: false,
    })
    expect(reconcileAssistActionOutcome({ ...validAction, phase: 'verified' }, 'missing-or-unknown', true, true)).toMatchObject({
      label: 'Edit verified, original session result unavailable',
      recoveryEligible: false,
    })
  })
})

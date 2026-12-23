import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AssistActionsWriter,
  DESKTOP_ASSIST_ACTIONS_DOMAIN,
  DESKTOP_ASSIST_ACTIONS_VERSION,
  readAssistActionsSnapshot,
  reconcileAssistActionOutcome,
} from '../src/assist-actions-store.ts'

const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) {
    try { await chmod(join(d, 'unreadable.sqlite'), 0o600) } catch { /* ignore */ }
    await rm(d, { recursive: true, force: true })
  }
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'octopus-assist-sqlite-'))
  dirs.push(dir)
  return dir
}

describe('desktop_assist_actions SQLite first-use classification, corruption rejection, immutability, deadlines, and migrations', () => {
  it('distinguishes clean first-use absent DB from traces, dangling ancestors, orphaned WAL/SHM, unreadable/empty/corrupt files, and missing units rows', async () => {
    const dir = await tempDir()
    const absentPath = join(dir, 'assist-actions.sqlite')

    /* 1. Clean first-use -> empty-first-use, zero DB creation. */
    const firstUse = await readAssistActionsSnapshot(absentPath, { hasAssistSessionTraces: false })
    expect(firstUse.status).toBe('empty-first-use')
    expect(existsSync(absentPath)).toBe(false)

    /* 2. Existing assist session header/trace with absent DB -> unavailable. */
    const missingWithTraces = await readAssistActionsSnapshot(absentPath, { hasAssistSessionTraces: true })
    expect(missingWithTraces.status).toBe('unavailable')
    if (missingWithTraces.status === 'unavailable') {
      expect(missingWithTraces.reason).toBe('missing-with-existing-traces')
    }
    expect(existsSync(absentPath)).toBe(false)

    /* 3. Dangling ancestor symlink -> unavailable (NEVER empty-first-use). */
    const danglingAncestor = join(dir, 'missing-parent-link')
    await symlink(join(dir, 'no-such-dir'), danglingAncestor)
    const underDangling = await readAssistActionsSnapshot(join(danglingAncestor, 'assist-actions.sqlite'), {
      hasAssistSessionTraces: false,
    })
    expect(underDangling.status).toBe('unavailable')
    if (underDangling.status === 'unavailable') {
      expect(underDangling.reason).toBe('dangling-symlink')
    }

    /* 4. Orphaned `-wal` sidecar with absent main DB -> unavailable (corrupt, NEVER empty-first-use). */
    const orphanBase = join(dir, 'orphan-wal.sqlite')
    await writeFile(`${orphanBase}-wal`, 'stale wal bytes')
    const orphanWal = await readAssistActionsSnapshot(orphanBase, { hasAssistSessionTraces: false })
    expect(orphanWal.status).toBe('unavailable')
    if (orphanWal.status === 'unavailable') {
      expect(orphanWal.reason).toBe('corrupt')
    }

    /* 5. Unreadable file (chmod 000) -> unavailable. */
    const unreadablePath = join(dir, 'unreadable.sqlite')
    await writeFile(unreadablePath, 'placeholder')
    await chmod(unreadablePath, 0o000)
    const unreadable = await readAssistActionsSnapshot(unreadablePath, { hasAssistSessionTraces: false })
    expect(unreadable.status).toBe('unavailable')
    if (unreadable.status === 'unavailable') {
      expect(unreadable.reason).toBe('unreadable')
    }

    /* 6. Dangling final symlink -> unavailable. */
    const danglingPath = join(dir, 'dangling.sqlite')
    await symlink(join(dir, 'does-not-exist.sqlite'), danglingPath)
    const dangling = await readAssistActionsSnapshot(danglingPath, { hasAssistSessionTraces: false })
    expect(dangling.status).toBe('unavailable')
    if (dangling.status === 'unavailable') {
      expect(dangling.reason).toBe('dangling-symlink')
    }

    /* 7. Empty 0-byte file -> unavailable (empty-file). */
    const emptyPath = join(dir, 'empty.sqlite')
    await writeFile(emptyPath, '')
    const emptyRes = await readAssistActionsSnapshot(emptyPath, { hasAssistSessionTraces: false })
    expect(emptyRes.status).toBe('unavailable')
    if (emptyRes.status === 'unavailable') {
      expect(emptyRes.reason).toBe('empty-file')
    }

    /* 8. Corrupt non-SQLite file -> unavailable (corrupt). */
    const corruptPath = join(dir, 'corrupt.sqlite')
    await writeFile(corruptPath, 'this is definitely not a valid sqlite database file')
    const corruptRes = await readAssistActionsSnapshot(corruptPath, { hasAssistSessionTraces: false })
    expect(corruptRes.status).toBe('unavailable')
    if (corruptRes.status === 'unavailable') {
      expect(corruptRes.reason).toBe('corrupt')
    }

    /* 9. Incompatible schema user_version -> unavailable AND writer refuses without changing DELETE journal_mode to WAL! */
    const badSchemaPath = join(dir, 'bad-schema.sqlite')
    const badDb = new DatabaseSync(badSchemaPath)
    badDb.exec('PRAGMA journal_mode = DELETE; PRAGMA user_version = 99; CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL);')
    badDb.close()
    const badSchemaRes = await readAssistActionsSnapshot(badSchemaPath, { hasAssistSessionTraces: false })
    expect(badSchemaRes.status).toBe('unavailable')
    if (badSchemaRes.status === 'unavailable') {
      expect(badSchemaRes.reason).toBe('incompatible-schema')
    }
    await expect(AssistActionsWriter.open(badSchemaPath, 100)).rejects.toThrow(/incompatible SQLite schema version 99/)
    const checkJournal = new DatabaseSync(badSchemaPath, { readOnly: true })
    const jm = checkJournal.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
    checkJournal.close()
    expect(jm.journal_mode.toLowerCase()).toBe('delete')
  })

  it('rejects missing physical tables, deleted units metadata with surviving tables, key mismatches, orphan actions, guide edits, and malformed rows as unavailable', async () => {
    async function seedValidDb(): Promise<string> {
      const dir = await tempDir()
      const dbPath = join(dir, 'valid.sqlite')
      const writer = await AssistActionsWriter.open(dbPath, 100)
      writer.recordTaskStart({
        sessionId: 'sess-1',
        createdAtMs: 1000,
        appDisplayName: 'Fixture',
        mode: 'edit',
        teardownConfirmed: false,
        targetAppInstance: { pid: 1234, startTimeMs: 500, bundleId: 'dev.octopus.two-window' },
      })
      writer.persistPrepared({
        actionId: 'act-1',
        sessionId: 'sess-1',
        toolCallId: 'tc-1',
        fieldLabel: '部门',
        windowRef: 'win-1',
        controlRef: 'ctrl-1',
        documentId: 'form.draft',
        controlIdentifier: 'fixture-dept-field',
        sanitizedEvidence: 'prepared',
        createdAtMs: 1001,
        updatedAtMs: 1001,
      })
      writer.markTaskTeardownConfirmed('sess-1')
      writer.close()
      return dbPath
    }

    /* Variant A: deleting units metadata row while physical tables survive MUST fail corrupt (never empty-first-use). */
    const pA = await seedValidDb()
    const dbA = new DatabaseSync(pA)
    dbA.exec(`DELETE FROM units WHERE name = '${DESKTOP_ASSIST_ACTIONS_DOMAIN}'`)
    dbA.close()
    expect((await readAssistActionsSnapshot(pA, { hasAssistSessionTraces: false })).status).toBe('unavailable')
    await expect(AssistActionsWriter.open(pA, 100)).rejects.toThrow(/without units metadata row/)

    /* Variant B: dropping physical actions table MUST fail corrupt (never ok with 0 actions). */
    const pB = await seedValidDb()
    const dbB = new DatabaseSync(pB)
    dbB.exec('DROP TABLE "u_desktop_assist_actions_actions"')
    dbB.close()
    expect((await readAssistActionsSnapshot(pB, { hasAssistSessionTraces: true })).status).toBe('unavailable')

    /* Variant C: replacing action value with `{}` MUST fail corrupt (never silently dropped). */
    const pC = await seedValidDb()
    const dbC = new DatabaseSync(pC)
    dbC.prepare('UPDATE "u_desktop_assist_actions_actions" SET value = ? WHERE key = ?').run('{}', 'act-1')
    dbC.close()
    expect((await readAssistActionsSnapshot(pC, { hasAssistSessionTraces: true })).status).toBe('unavailable')

    /* Variant D: orphan action (task row deleted) MUST fail corrupt. */
    const pD = await seedValidDb()
    const dbD = new DatabaseSync(pD)
    dbD.exec('DELETE FROM "u_desktop_assist_actions_tasks"')
    dbD.close()
    expect((await readAssistActionsSnapshot(pD, { hasAssistSessionTraces: true })).status).toBe('unavailable')

    /* Variant E: DB key mismatch on action MUST fail corrupt. */
    const pE = await seedValidDb()
    const dbE = new DatabaseSync(pE)
    dbE.exec('UPDATE "u_desktop_assist_actions_actions" SET key = \'wrong-key\' WHERE key = \'act-1\'')
    dbE.close()
    expect((await readAssistActionsSnapshot(pE, { hasAssistSessionTraces: true })).status).toBe('unavailable')

    /* Variant F: guide task carrying an edit action MUST fail corrupt. */
    const pF = await seedValidDb()
    const dbF = new DatabaseSync(pF)
    const rowF = dbF.prepare('SELECT value FROM "u_desktop_assist_actions_tasks" WHERE key = ?').get('sess-1') as { value: string }
    const taskF = JSON.parse(rowF.value) as Record<string, unknown>
    taskF.mode = 'guide'
    dbF.prepare('UPDATE "u_desktop_assist_actions_tasks" SET value = ? WHERE key = ?').run(JSON.stringify(taskF), 'sess-1')
    dbF.close()
    expect((await readAssistActionsSnapshot(pF, { hasAssistSessionTraces: true })).status).toBe('unavailable')

    /* Variant G: schemaRevision 999 MUST fail corrupt. */
    const pG = await seedValidDb()
    const dbG = new DatabaseSync(pG)
    const rowG = dbG.prepare('SELECT value FROM "u_desktop_assist_actions_tasks" WHERE key = ?').get('sess-1') as { value: string }
    const taskG = JSON.parse(rowG.value) as Record<string, unknown>
    taskG.schemaRevision = 999
    dbG.prepare('UPDATE "u_desktop_assist_actions_tasks" SET value = ? WHERE key = ?').run(JSON.stringify(taskG), 'sess-1')
    dbG.close()
    expect((await readAssistActionsSnapshot(pG, { hasAssistSessionTraces: true })).status).toBe('unavailable')
  })

  it('enforces immutable terminal transitions, unique task/call identity, and bounded wait deadlines under contention', async () => {
    const dir = await tempDir()
    const dbPath = join(dir, 'immutability.sqlite')
    const writer = await AssistActionsWriter.open(dbPath, 150, 2_000)
    try {
      writer.recordTaskStart({
        sessionId: 'sess-imm',
        createdAtMs: 1000,
        appDisplayName: 'Fixture',
        mode: 'edit',
        teardownConfirmed: false,
        targetAppInstance: { pid: 99, startTimeMs: 10, bundleId: 'dev.octopus.two-window' },
      })

      /* Duplicate Start for same sessionId MUST fail (cannot replace or reopen). */
      expect(() => writer.recordTaskStart({
        sessionId: 'sess-imm',
        createdAtMs: 1005,
        appDisplayName: 'Fixture',
        mode: 'edit',
        teardownConfirmed: false,
      })).toThrow()

      /* Orphan action for unknown session MUST fail. */
      expect(() => writer.persistPrepared({
        actionId: 'act-orphan',
        sessionId: 'sess-missing',
        toolCallId: 'tc-orphan',
        fieldLabel: '部门',
        windowRef: 'win-1',
        controlRef: 'ctrl-1',
        sanitizedEvidence: 'x',
        createdAtMs: 1001,
        updatedAtMs: 1001,
      })).toThrow(/unknown session/)

      writer.persistPrepared({
        actionId: 'act-1',
        sessionId: 'sess-imm',
        toolCallId: 'tc-1',
        fieldLabel: '部门',
        windowRef: 'win-1',
        controlRef: 'ctrl-1',
        documentId: 'form.draft',
        controlIdentifier: 'fixture-dept-field',
        sanitizedEvidence: 'prepared',
        createdAtMs: 1001,
        updatedAtMs: 1001,
      })

      /* Duplicate (sessionId, toolCallId) under a different actionId MUST fail. */
      expect(() => writer.persistPrepared({
        actionId: 'act-2',
        sessionId: 'sess-imm',
        toolCallId: 'tc-1',
        fieldLabel: '部门',
        windowRef: 'win-1',
        controlRef: 'ctrl-1',
        sanitizedEvidence: 'dup call',
        createdAtMs: 1002,
        updatedAtMs: 1002,
      })).toThrow(/duplicate \(sessionId, toolCallId\)/)

      /* Finalize prepared -> verified; subsequent transitions verified -> unknown MUST fail! */
      writer.persistFinalPhase('act-1', 'verified', 'readback matched', 1050)
      expect(() => writer.persistFinalPhase('act-1', 'unknown', 'late callback', 1060)).toThrow(/already finalized/)
      expect(writer.getAction('act-1')?.phase).toBe('verified')

      /* Contention bound: hold BEGIN IMMEDIATE on a separate connection; deadline=15ms MUST cap busy_timeout=150ms! */
      const blocker = new DatabaseSync(dbPath)
      blocker.exec('BEGIN IMMEDIATE')
      try {
        const startNs = process.hrtime.bigint()
        expect(() => writer.persistPrepared({
          actionId: 'act-blocked',
          sessionId: 'sess-imm',
          toolCallId: 'tc-blocked',
          fieldLabel: '部门',
          windowRef: 'win-1',
          controlRef: 'ctrl-1',
          sanitizedEvidence: 'blocked',
          createdAtMs: 1070,
          updatedAtMs: 1070,
        }, 15)).toThrow()
        const elapsedMs = Number((process.hrtime.bigint() - startNs) / 1_000_000n)
        expect(elapsedMs).toBeLessThan(120)
      } finally {
        blocker.exec('ROLLBACK')
        blocker.close()
      }

      /* After teardown confirmed, new prepared actions on that session MUST fail. */
      writer.markTaskTeardownConfirmed('sess-imm')
      expect(() => writer.persistPrepared({
        actionId: 'act-post-teardown',
        sessionId: 'sess-imm',
        toolCallId: 'tc-post',
        fieldLabel: '部门',
        windowRef: 'win-1',
        controlRef: 'ctrl-1',
        sanitizedEvidence: 'late',
        createdAtMs: 1080,
        updatedAtMs: 1080,
      })).toThrow(/after task .* teardown confirmed/)
    } finally {
      writer.close()
    }
  })

  it('sees cross-process WAL commits on fresh read-only snapshots even while another reader holds an older transaction', async () => {
    const dir = await tempDir()
    const dbPath = join(dir, 'cross-proc.sqlite')

    expect((await readAssistActionsSnapshot(dbPath, { hasAssistSessionTraces: false })).status).toBe('empty-first-use')

    const writer = await AssistActionsWriter.open(dbPath, 100)
    writer.recordTaskStart({
      sessionId: 'sess-xp',
      createdAtMs: 1000,
      appDisplayName: 'Training Fixture',
      mode: 'edit',
      teardownConfirmed: false,
      targetAppInstance: { pid: 777, startTimeMs: 100, bundleId: 'dev.octopus.two-window' },
    })
    writer.persistPrepared({
      actionId: 'act-xp',
      sessionId: 'sess-xp',
      toolCallId: 'tc-xp',
      fieldLabel: '部门',
      windowRef: 'win-1',
      controlRef: 'ctrl-1',
      documentId: 'form.draft',
      controlIdentifier: 'fixture-dept-field',
      sanitizedEvidence: 'prepared',
      createdAtMs: 1001,
      updatedAtMs: 1001,
    })
    writer.close()

    /* Hold a stale read-only transaction in this process while a separate child process commits verified + teardown. */
    const staleReader = new DatabaseSync(dbPath, { readOnly: true })
    staleReader.exec('BEGIN DEFERRED')
    staleReader.prepare('SELECT version FROM units WHERE name = ?').get(DESKTOP_ASSIST_ACTIONS_DOMAIN)
    try {
      execFileSync(process.execPath, [
        '--input-type=module',
        '-e',
        `import { DatabaseSync } from 'node:sqlite';
        const db = new DatabaseSync(${JSON.stringify(dbPath)});
        db.exec('PRAGMA busy_timeout = 200; BEGIN IMMEDIATE');
        const aRow = db.prepare('SELECT value FROM "u_desktop_assist_actions_actions" WHERE key = ?').get('act-xp');
        const a = JSON.parse(aRow.value); a.phase = 'verified'; a.updatedAtMs = 1050;
        db.prepare('UPDATE "u_desktop_assist_actions_actions" SET value = ? WHERE key = ?').run(JSON.stringify(a), 'act-xp');
        const tRow = db.prepare('SELECT value FROM "u_desktop_assist_actions_tasks" WHERE key = ?').get('sess-xp');
        const t = JSON.parse(tRow.value); t.teardownConfirmed = true;
        db.prepare('UPDATE "u_desktop_assist_actions_tasks" SET value = ? WHERE key = ?').run(JSON.stringify(t), 'sess-xp');
        db.exec('COMMIT'); db.close();`,
      ], { stdio: 'pipe' })

      /* A fresh read-only snapshot MUST immediately see the cross-process commit. */
      const fresh = await readAssistActionsSnapshot(dbPath, {
        hasAssistSessionTraces: true,
        existingSessionLogIds: new Set(['sess-xp']),
      })
      expect(fresh.status).toBe('ok')
      if (fresh.status === 'ok') {
        expect(fresh.unitVersion).toBe(DESKTOP_ASSIST_ACTIONS_VERSION)
        expect(fresh.tasks[0]?.teardownConfirmed).toBe(true)
        expect(fresh.actions[0]?.phase).toBe('verified')
      }
    } finally {
      staleReader.exec('COMMIT')
      staleReader.close()
    }
  })

  it('migrates v1 predecessor database monotonically through v2 and v3 to v4 preserving unresolved records and gating recovery on validated identity', async () => {
    const dir = await tempDir()
    const dbPath = join(dir, 'v1-predecessor.sqlite')
    const seed = new DatabaseSync(dbPath)
    seed.exec(`
      PRAGMA user_version = 1;
      CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT;
      CREATE TABLE unit_globals (unit TEXT PRIMARY KEY REFERENCES units(name), value TEXT NOT NULL) STRICT;
      CREATE TABLE "u_desktop_assist_actions_tasks" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE "u_desktop_assist_actions_actions" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
    `)
    seed.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run(DESKTOP_ASSIST_ACTIONS_DOMAIN, 1)
    seed.prepare('INSERT INTO "u_desktop_assist_actions_tasks" (key, value) VALUES (?, ?)').run(
      'sess-v1',
      JSON.stringify({
        sessionId: 'sess-v1',
        createdAtMs: 500,
        appDisplayName: 'Legacy App',
        mode: 'edit',
        targetAppInstance: { pid: 555, startTimeMs: 400, bundleId: 'dev.octopus.two-window' },
      }),
    )
    seed.prepare('INSERT INTO "u_desktop_assist_actions_actions" (key, value) VALUES (?, ?)').run(
      'act-v1-unresolved',
      JSON.stringify({
        actionId: 'act-v1-unresolved',
        sessionId: 'sess-v1',
        toolCallId: 'tc-v1',
        phase: 'prepared',
        fieldLabel: '联系人',
        windowRef: 'w1',
        controlRef: 'c1',
        documentId: 'contact.draft',
        controlIdentifier: 'fixture-contact-field',
        createdAtMs: 501,
      }),
    )
    seed.close()

    /* Companion read-only snapshot MUST NOT migrate v1; it reports incompatible-unit-version. */
    const preMigration = await readAssistActionsSnapshot(dbPath, { hasAssistSessionTraces: true })
    expect(preMigration.status).toBe('unavailable')
    if (preMigration.status === 'unavailable') {
      expect(preMigration.reason).toBe('incompatible-unit-version')
    }

    /* Worker opens and migrates v1 -> v2 -> v3 -> v4 while preserving the unresolved `prepared` record intact. */
    const writer = await AssistActionsWriter.open(dbPath, 100)
    try {
      const migrated = writer.getAction('act-v1-unresolved')
      expect(migrated?.phase).toBe('prepared')
      expect(migrated?.actionKind).toBe('edit')
      expect(migrated?.migrationTrail).toEqual([1, 2, 3, 4])
      writer.markTaskTeardownConfirmed('sess-v1')
    } finally {
      writer.close()
    }

    /* Missing session log + terminated unresolved action with validated identity yields Recovery check eligibility. */
    const postMigration = await readAssistActionsSnapshot(dbPath, {
      hasAssistSessionTraces: true,
      existingSessionLogIds: new Set(),
    })
    expect(postMigration.status).toBe('ok')
    if (postMigration.status === 'ok') {
      expect(postMigration.unitVersion).toBe(4)
      expect(postMigration.standaloneRecoveryActions.map(a => a.actionId)).toEqual(['act-v1-unresolved'])
    }
  })

  it('implements all four reconciliation rows without rewriting session history', () => {
    const base = {
      actionId: 'act-r',
      sessionId: 'sess-r',
      toolCallId: 'tc-r',
      actionKind: 'edit' as const,
      fieldLabel: '部门',
      windowRef: 'w1',
      controlRef: 'c1',
      documentId: 'form.draft',
      controlIdentifier: 'fixture-dept-field',
      sanitizedEvidence: 'ok',
      createdAtMs: 1,
      updatedAtMs: 2,
    }
    expect(reconcileAssistActionOutcome({ ...base, phase: 'verified' }, 'succeeded', true)).toMatchObject({
      label: 'Edit verified',
      recoveryEligible: false,
    })
    expect(reconcileAssistActionOutcome({ ...base, phase: 'verified' }, 'aborted', true)).toMatchObject({
      label: 'Edit verified, task cancelled',
      recoveryEligible: false,
    })
    expect(reconcileAssistActionOutcome({ ...base, phase: 'verified' }, 'missing-or-unknown', true)).toMatchObject({
      label: 'Edit verified, original session result unavailable',
      recoveryEligible: false,
    })
    expect(reconcileAssistActionOutcome({ ...base, phase: 'prepared' }, 'succeeded', true, true)).toMatchObject({
      effectivePhase: 'possibly-submitted',
      label: 'Result unknown. Check the field',
      recoveryEligible: true,
    })
    /* Omitting affirmative targetAppInstance identity MUST keep recoveryEligible false! */
    expect(reconcileAssistActionOutcome({ ...base, phase: 'prepared' }, 'succeeded', true)).toMatchObject({
      effectivePhase: 'possibly-submitted',
      label: 'Result unknown. Check the field',
      recoveryEligible: false,
    })
    /* Missing validated document identity MUST keep recoveryEligible false even when targetAppInstance is true. */
    const { documentId: _omitDoc, ...baseWithoutDoc } = base
    expect(reconcileAssistActionOutcome({ ...baseWithoutDoc, phase: 'prepared' }, 'succeeded', true, true)).toMatchObject({
      effectivePhase: 'possibly-submitted',
      label: 'Result unknown. Check the field',
      recoveryEligible: false,
    })
    /* Explicit false targetAppInstance identity MUST also keep recoveryEligible false even when documentId is present. */
    expect(reconcileAssistActionOutcome({ ...base, phase: 'prepared' }, 'succeeded', true, false)).toMatchObject({
      effectivePhase: 'possibly-submitted',
      label: 'Result unknown. Check the field',
      recoveryEligible: false,
    })
    expect(reconcileAssistActionOutcome({ ...base, phase: 'rejected' }, 'succeeded', true)).toMatchObject({
      label: 'Edit declined',
      recoveryEligible: false,
    })
    expect(reconcileAssistActionOutcome({ ...base, phase: 'not-submitted' }, 'succeeded', true)).toMatchObject({
      label: 'Edit not submitted',
      recoveryEligible: false,
    })
  })
})

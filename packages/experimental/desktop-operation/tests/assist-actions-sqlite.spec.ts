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

describe('desktop_assist_actions SQLite first-use classification, migrations, and reconciliation', () => {
  it('distinguishes clean first-use absent DB from existing traces, unreadable files, dangling symlinks, empty files, and corrupt files', async () => {
    const dir = await tempDir()
    const absentPath = join(dir, 'assist-actions.sqlite')

    /* 1. Clean first-use (no assist session traces, file genuinely absent) -> empty-first-use, zero DB creation. */
    const firstUse = await readAssistActionsSnapshot(absentPath, { hasAssistSessionTraces: false })
    expect(firstUse.status).toBe('empty-first-use')
    expect(existsSync(absentPath)).toBe(false)

    /* 2. Existing assist session header/trace with absent DB -> unavailable (never empty!). */
    const missingWithTraces = await readAssistActionsSnapshot(absentPath, { hasAssistSessionTraces: true })
    expect(missingWithTraces.status).toBe('unavailable')
    if (missingWithTraces.status === 'unavailable') {
      expect(missingWithTraces.reason).toBe('missing-with-existing-traces')
    }
    expect(existsSync(absentPath)).toBe(false)

    /* 3. Unreadable file (chmod 000) -> unavailable (NOT first-use despite SQLite errcode=14). */
    const unreadablePath = join(dir, 'unreadable.sqlite')
    await writeFile(unreadablePath, 'placeholder')
    await chmod(unreadablePath, 0o000)
    const unreadable = await readAssistActionsSnapshot(unreadablePath, { hasAssistSessionTraces: false })
    expect(unreadable.status).toBe('unavailable')
    if (unreadable.status === 'unavailable') {
      expect(unreadable.reason).toBe('unreadable')
    }

    /* 4. Dangling symlink -> unavailable (NOT first-use despite SQLite errcode=14). */
    const danglingPath = join(dir, 'dangling.sqlite')
    await symlink(join(dir, 'does-not-exist.sqlite'), danglingPath)
    const dangling = await readAssistActionsSnapshot(danglingPath, { hasAssistSessionTraces: false })
    expect(dangling.status).toBe('unavailable')
    if (dangling.status === 'unavailable') {
      expect(dangling.reason).toBe('dangling-symlink')
    }

    /* 5. Empty 0-byte file -> unavailable (empty-file). */
    const emptyPath = join(dir, 'empty.sqlite')
    await writeFile(emptyPath, '')
    const emptyRes = await readAssistActionsSnapshot(emptyPath, { hasAssistSessionTraces: false })
    expect(emptyRes.status).toBe('unavailable')
    if (emptyRes.status === 'unavailable') {
      expect(emptyRes.reason).toBe('empty-file')
    }

    /* 6. Corrupt non-SQLite file -> unavailable (corrupt). */
    const corruptPath = join(dir, 'corrupt.sqlite')
    await writeFile(corruptPath, 'this is definitely not a valid sqlite database file')
    const corruptRes = await readAssistActionsSnapshot(corruptPath, { hasAssistSessionTraces: false })
    expect(corruptRes.status).toBe('unavailable')
    if (corruptRes.status === 'unavailable') {
      expect(corruptRes.reason).toBe('corrupt')
    }

    /* 7. Incompatible schema user_version -> unavailable (incompatible-schema). */
    const badSchemaPath = join(dir, 'bad-schema.sqlite')
    const badDb = new DatabaseSync(badSchemaPath)
    badDb.exec('PRAGMA user_version = 99; CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL);')
    badDb.close()
    const badSchemaRes = await readAssistActionsSnapshot(badSchemaPath, { hasAssistSessionTraces: false })
    expect(badSchemaRes.status).toBe('unavailable')
    if (badSchemaRes.status === 'unavailable') {
      expect(badSchemaRes.reason).toBe('incompatible-schema')
    }
  })

  it('sees worker commits on fresh read-only transactions across WAL even when another reader holds an older transaction', async () => {
    const dir = await tempDir()
    const dbPath = join(dir, 'assist-actions.sqlite')

    /* First list query sees clean first-use right before a new task starts. */
    expect((await readAssistActionsSnapshot(dbPath, { hasAssistSessionTraces: false })).status).toBe('empty-first-use')

    const writer = await AssistActionsWriter.open(dbPath, 100)
    try {
      writer.recordTaskStart({
        sessionId: 'sess-1',
        createdAtMs: 1000,
        appDisplayName: 'Training Fixture',
        mode: 'edit',
        teardownConfirmed: false,
      })
      writer.persistPrepared({
        actionId: 'act-1',
        sessionId: 'sess-1',
        toolCallId: 'tc-1',
        fieldLabel: '部门',
        windowRef: 'win-1',
        controlRef: 'ctrl-1',
        sanitizedEvidence: 'prepared before helper dispatch',
        createdAtMs: 1001,
        updatedAtMs: 1001,
      })

      /* Hold a long-lived separate read-only transaction across the writer's commit. */
      const staleReader = new DatabaseSync(dbPath, { readOnly: true })
      staleReader.exec('BEGIN DEFERRED')
      staleReader.prepare('SELECT version FROM units WHERE name = ?').get(DESKTOP_ASSIST_ACTIONS_DOMAIN)

      try {
        writer.persistFinalPhase('act-1', 'verified', 'readback matched', 1050)
        writer.markTaskTeardownConfirmed('sess-1')

        /* A fresh Companion snapshot MUST immediately see the committed `verified` phase without restart. */
        const fresh = await readAssistActionsSnapshot(dbPath, {
          hasAssistSessionTraces: true,
          existingSessionLogIds: new Set(['sess-1']),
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
    } finally {
      writer.close()
    }
  })

  it('migrates v1 predecessor database monotonically through v2 to v3 preserving unresolved records', async () => {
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
      JSON.stringify({ sessionId: 'sess-v1', createdAtMs: 500, appDisplayName: 'Legacy App', mode: 'edit' }),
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

    /* Worker opens and migrates v1 -> v2 -> v3 while preserving the unresolved `prepared` record intact. */
    const writer = await AssistActionsWriter.open(dbPath, 100)
    try {
      const migrated = writer.getAction('act-v1-unresolved')
      expect(migrated?.phase).toBe('prepared')
      expect(migrated?.migrationTrail).toEqual([1, 2, 3])
      writer.markTaskTeardownConfirmed('sess-v1')
    } finally {
      writer.close()
    }

    /* Missing session log + terminated unresolved action yields standalone Recovery check eligibility. */
    const postMigration = await readAssistActionsSnapshot(dbPath, {
      hasAssistSessionTraces: true,
      existingSessionLogIds: new Set(),
    })
    expect(postMigration.status).toBe('ok')
    if (postMigration.status === 'ok') {
      expect(postMigration.unitVersion).toBe(3)
      expect(postMigration.standaloneRecoveryActions.map(a => a.actionId)).toEqual(['act-v1-unresolved'])
    }
  })

  it('implements all four reconciliation rows without rewriting session history', () => {
    const base = {
      actionId: 'act-r',
      sessionId: 'sess-r',
      toolCallId: 'tc-r',
      fieldLabel: '部门',
      windowRef: 'w1',
      controlRef: 'c1',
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
    expect(reconcileAssistActionOutcome({ ...base, phase: 'prepared' }, 'succeeded', true)).toMatchObject({
      effectivePhase: 'possibly-submitted',
      label: 'Result unknown. Check the field',
      recoveryEligible: true,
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

import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { KvUnitDescriptor } from '@deepseek-ai/dsh-storage'
import {
  readSqliteUnitSnapshot,
  readSqliteUnitSnapshotSync,
  STORAGE_SQLITE_SCHEMA_VERSION,
} from '../src/index.ts'

const BASE_DESCRIPTOR: KvUnitDescriptor = {
  name: 'test_unit',
  version: 2,
  compatibleVersions: [1, 2],
  tables: ['items'],
  hasGlobal: false,
}

const GLOBAL_DESCRIPTOR: KvUnitDescriptor = {
  name: 'test_unit',
  version: 2,
  compatibleVersions: [1, 2],
  tables: ['items'],
  hasGlobal: true,
}

const dirs: string[] = []
const chmodRestores: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const target of chmodRestores.splice(0).reverse()) {
    try { await chmod(target, 0o700) } catch { /* ignore cleanup errors */ }
  }
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-sqlite-snapshot-'))
  dirs.push(dir)
  return dir
}

function createValidDb(
  dbPath: string,
  options?: {
    readonly unitVersion?: number
    readonly omitUnitsTable?: boolean
    readonly omitUnitRow?: boolean
    readonly createPhysicalTable?: boolean
    readonly primaryKey?: boolean
    readonly duplicateKey?: boolean
    readonly corruptJson?: boolean
    readonly createGlobalsTable?: boolean
    readonly globalValue?: string
    readonly schemaVersion?: number
  },
): void {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`PRAGMA user_version = ${String(options?.schemaVersion ?? STORAGE_SQLITE_SCHEMA_VERSION)}`)
    if (options?.omitUnitsTable !== true) {
      db.exec('CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT')
      if (options?.omitUnitRow !== true) {
        db.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run('test_unit', options?.unitVersion ?? 2)
      }
    }
    if (options?.createGlobalsTable !== false) {
      db.exec('CREATE TABLE unit_globals (unit TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
      if (options?.globalValue !== undefined) {
        db.prepare('INSERT INTO unit_globals (unit, value) VALUES (?, ?)').run('test_unit', options.globalValue)
      }
    }
    if (options?.createPhysicalTable !== false) {
      if (options?.duplicateKey === true) {
        db.exec('CREATE TABLE u_test_unit_items (id INTEGER PRIMARY KEY, key TEXT NOT NULL, value TEXT NOT NULL) STRICT')
        db.prepare('INSERT INTO u_test_unit_items (id, key, value) VALUES (?, ?, ?)').run(1, 'dup', '{"a":1}')
        db.prepare('INSERT INTO u_test_unit_items (id, key, value) VALUES (?, ?, ?)').run(2, 'dup', '{"a":2}')
      } else if (options?.primaryKey === false) {
        db.exec('CREATE TABLE u_test_unit_items (key TEXT NOT NULL, value TEXT NOT NULL) STRICT')
      } else {
        db.exec('CREATE TABLE u_test_unit_items (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
        db.prepare('INSERT INTO u_test_unit_items (key, value) VALUES (?, ?)').run(
          'k1',
          options?.corruptJson === true ? '{not-json' : JSON.stringify({ ok: true }),
        )
      }
    }
  } finally {
    db.close()
  }
}

describe('readSqliteUnitSnapshot and readSqliteUnitSnapshotSync fail-closed behavior', () => {
  it('validates unit names, table names, busyTimeoutMs, and deadlineMs for both async and sync readers', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'absent.sqlite')

    await expect(readSqliteUnitSnapshot(dbPath, { ...BASE_DESCRIPTOR, name: 'Bad-Name!' }))
      .rejects.toThrow(/invalid unit name/)
    expect(() => readSqliteUnitSnapshotSync(dbPath, { ...BASE_DESCRIPTOR, name: 'Bad-Name!' }))
      .toThrow(/invalid unit name/)

    await expect(readSqliteUnitSnapshot(dbPath, { ...BASE_DESCRIPTOR, tables: ['bad-table!'] }))
      .rejects.toThrow(/invalid table name/)
    expect(() => readSqliteUnitSnapshotSync(dbPath, { ...BASE_DESCRIPTOR, tables: ['bad-table!'] }))
      .toThrow(/invalid table name/)

    await expect(readSqliteUnitSnapshot(dbPath, BASE_DESCRIPTOR, { busyTimeoutMs: 0 }))
      .rejects.toThrow(/busyTimeoutMs/)
    expect(() => readSqliteUnitSnapshotSync(dbPath, BASE_DESCRIPTOR, { busyTimeoutMs: 1.5 }))
      .toThrow(/busyTimeoutMs/)

    await expect(readSqliteUnitSnapshot(dbPath, BASE_DESCRIPTOR, { deadlineMs: 0 }))
      .rejects.toThrow(/deadlineMs/)
    expect(() => readSqliteUnitSnapshotSync(dbPath, BASE_DESCRIPTOR, { deadlineMs: -5 }))
      .toThrow(/deadlineMs/)
  })

  it('classifies absent paths, ancestor issues, symlinks, orphaned sidecars, permissions, directories, and empty files identically in async and sync modes', async () => {
    const dir = await makeTempDir()

    const checkBoth = async (target: string, expected: Record<string, unknown>): Promise<void> => {
      const asyncRes = await readSqliteUnitSnapshot(target, BASE_DESCRIPTOR)
      const syncRes = readSqliteUnitSnapshotSync(target, BASE_DESCRIPTOR)
      expect(asyncRes).toMatchObject(expected)
      expect(syncRes).toMatchObject(expected)
    }

    /* Clean absent under non-existent parent directory. */
    await checkBoth(join(dir, 'no-such-parent', 'sub', 'db.sqlite'), { status: 'absent' })

    /* Dangling ancestor symlink. */
    const danglingParent = join(dir, 'dangling-parent')
    await symlink(join(dir, 'missing-target-dir'), danglingParent)
    await checkBoth(join(danglingParent, 'db.sqlite'), { status: 'unavailable', reason: 'dangling-symlink' })

    /* Ancestor symlink pointing to a regular file (not a directory). */
    const regularFile = join(dir, 'regular-file')
    await writeFile(regularFile, 'hi')
    const fileLinkParent = join(dir, 'file-link-parent')
    await symlink(regularFile, fileLinkParent)
    await checkBoth(join(fileLinkParent, 'db.sqlite'), { status: 'unavailable', reason: 'unreadable' })

    /* Non-directory ancestor (ENOTDIR). */
    await checkBoth(join(regularFile, 'db.sqlite'), { status: 'unavailable', reason: 'unreadable' })

    /* Unreadable ancestor directory (chmod 000). */
    const lockedDir = join(dir, 'locked-dir')
    await mkdir(lockedDir)
    await chmod(lockedDir, 0o000)
    chmodRestores.push(lockedDir)
    await checkBoth(join(lockedDir, 'nested', 'db.sqlite'), { status: 'unavailable', reason: 'unreadable' })
    await checkBoth(join(lockedDir, 'db.sqlite'), { status: 'unavailable', reason: 'unreadable' })

    /* Symlink to unreadable ancestor directory target. */
    const lockedChild = join(dir, 'locked-target-parent')
    await mkdir(lockedChild)
    const lockedInner = join(lockedChild, 'inner')
    await mkdir(lockedInner)
    const lockedLink = join(dir, 'link-to-locked-inner')
    await symlink(lockedInner, lockedLink)
    await chmod(lockedChild, 0o000)
    chmodRestores.push(lockedChild)
    await checkBoth(join(lockedLink, 'db.sqlite'), { status: 'unavailable', reason: 'unreadable' })

    /* Orphaned -wal, -shm, and -journal sidecars without main DB. */
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const orphanDb = join(dir, `orphan${suffix}.sqlite`)
      await writeFile(`${orphanDb}${suffix}`, 'orphan')
      await checkBoth(orphanDb, { status: 'unavailable', reason: 'corrupt' })
    }

    /* Dangling direct symlink. */
    const danglingFile = join(dir, 'dangling.sqlite')
    await symlink(join(dir, 'missing-file.sqlite'), danglingFile)
    await checkBoth(danglingFile, { status: 'unavailable', reason: 'dangling-symlink' })

    /* Symlink to a target inside an unreadable parent (EACCES on stat). */
    const unreadableLink = join(dir, 'link-to-unreadable-file.sqlite')
    await symlink(join(lockedChild, 'inner.sqlite'), unreadableLink)
    await checkBoth(unreadableLink, { status: 'unavailable', reason: 'unreadable' })

    /* Directory at DB path (not regular file). */
    const dirAsDb = join(dir, 'dir-as-db.sqlite')
    await mkdir(dirAsDb)
    await checkBoth(dirAsDb, { status: 'unavailable', reason: 'unreadable' })

    /* Unreadable regular file (chmod 000). */
    const unreadableFile = join(dir, 'unreadable.sqlite')
    await writeFile(unreadableFile, 'not-readable')
    await chmod(unreadableFile, 0o000)
    chmodRestores.push(unreadableFile)
    await checkBoth(unreadableFile, { status: 'unavailable', reason: 'unreadable' })

    /* Empty 0-byte file. */
    const emptyFile = join(dir, 'empty.sqlite')
    await writeFile(emptyFile, '')
    await checkBoth(emptyFile, { status: 'unavailable', reason: 'empty-file' })

    /* Direct symlink to a valid regular database file succeeds. */
    const validDb = join(dir, 'valid.sqlite')
    createValidDb(validDb, { globalValue: JSON.stringify({ rev: 7 }) })
    const validLink = join(dir, 'valid-link.sqlite')
    await symlink(validDb, validLink)
    const linkAsync = await readSqliteUnitSnapshot(validLink, GLOBAL_DESCRIPTOR)
    const linkSync = readSqliteUnitSnapshotSync(validLink, GLOBAL_DESCRIPTOR)
    expect(linkAsync).toEqual({
      status: 'ok',
      schemaVersion: STORAGE_SQLITE_SCHEMA_VERSION,
      unitVersion: 2,
      tables: { items: { k1: { ok: true } } },
      global: { rev: 7 },
    })
    expect(linkSync).toEqual(linkAsync)
  })

  it('classifies schema, unit-absent, surviving-table/global corruption, primary key, duplicate keys, globals, corrupt JSON, and busy/deadline paths', async () => {
    const dir = await makeTempDir()

    /* Incompatible schema version. */
    const wrongSchema = join(dir, 'wrong-schema.sqlite')
    createValidDb(wrongSchema, { schemaVersion: 99 })
    expect(readSqliteUnitSnapshotSync(wrongSchema, BASE_DESCRIPTOR)).toMatchObject({
      status: 'unavailable',
      reason: 'incompatible-schema',
    })

    /* Missing units metadata table. */
    const noUnits = join(dir, 'no-units.sqlite')
    createValidDb(noUnits, { omitUnitsTable: true })
    expect(readSqliteUnitSnapshotSync(noUnits, BASE_DESCRIPTOR)).toMatchObject({
      status: 'unavailable',
      reason: 'corrupt',
    })

    /* Clean unit-absent (no units row, no physical table, no global row). */
    const unitAbsent = join(dir, 'unit-absent.sqlite')
    createValidDb(unitAbsent, { omitUnitRow: true, createPhysicalTable: false })
    expect(readSqliteUnitSnapshotSync(unitAbsent, BASE_DESCRIPTOR, { deadlineMs: 5000 })).toEqual({
      status: 'unit-absent',
      schemaVersion: STORAGE_SQLITE_SCHEMA_VERSION,
    })

    /* Unit absent but physical table survives -> corrupt. */
    const orphanTable = join(dir, 'orphan-table.sqlite')
    createValidDb(orphanTable, { omitUnitRow: true, createPhysicalTable: true })
    expect(readSqliteUnitSnapshotSync(orphanTable, BASE_DESCRIPTOR)).toMatchObject({
      status: 'unavailable',
      reason: 'corrupt',
    })

    /* Unit absent but unit_globals row survives -> corrupt. */
    const orphanGlobal = join(dir, 'orphan-global.sqlite')
    createValidDb(orphanGlobal, {
      omitUnitRow: true,
      createPhysicalTable: false,
      globalValue: JSON.stringify({ orphan: true }),
    })
    expect(readSqliteUnitSnapshotSync(orphanGlobal, BASE_DESCRIPTOR)).toMatchObject({
      status: 'unavailable',
      reason: 'corrupt',
    })

    /* Incompatible unit version. */
    const badUnitVer = join(dir, 'bad-unit-ver.sqlite')
    createValidDb(badUnitVer, { unitVersion: 99 })
    expect(readSqliteUnitSnapshotSync(badUnitVer, BASE_DESCRIPTOR)).toMatchObject({
      status: 'unavailable',
      reason: 'incompatible-unit-version',
    })

    /* Compatible unit version (version 1 in compatibleVersions). */
    const compatVer = join(dir, 'compat-ver.sqlite')
    createValidDb(compatVer, { unitVersion: 1 })
    expect(readSqliteUnitSnapshotSync(compatVer, BASE_DESCRIPTOR, { deadlineMs: 5000 })).toMatchObject({
      status: 'ok',
      unitVersion: 1,
    })

    /* Initialized unit missing required physical table. */
    const missingTable = join(dir, 'missing-table.sqlite')
    createValidDb(missingTable, { createPhysicalTable: false })
    expect(readSqliteUnitSnapshotSync(missingTable, BASE_DESCRIPTOR)).toMatchObject({
      status: 'unavailable',
      reason: 'corrupt',
    })

    /* Physical table missing PRIMARY KEY constraint. */
    const noPk = join(dir, 'no-pk.sqlite')
    createValidDb(noPk, { primaryKey: false })
    expect(readSqliteUnitSnapshotSync(noPk, BASE_DESCRIPTOR)).toMatchObject({
      status: 'unavailable',
      reason: 'corrupt',
    })

    /* Duplicate logical key in physical table. */
    const dupKey = join(dir, 'dup-key.sqlite')
    createValidDb(dupKey, { duplicateKey: true })
    expect(readSqliteUnitSnapshotSync(dupKey, BASE_DESCRIPTOR)).toMatchObject({
      status: 'unavailable',
      reason: 'corrupt',
    })

    /* Corrupt JSON stored in physical table. */
    const badJson = join(dir, 'bad-json.sqlite')
    createValidDb(badJson, { corruptJson: true })
    expect(readSqliteUnitSnapshotSync(badJson, BASE_DESCRIPTOR)).toMatchObject({
      status: 'unavailable',
      reason: 'corrupt',
    })

    /* hasGlobal: true when unit_globals table is missing -> corrupt. */
    const noGlobalsTable = join(dir, 'no-globals-table.sqlite')
    createValidDb(noGlobalsTable, { createGlobalsTable: false })
    expect(readSqliteUnitSnapshotSync(noGlobalsTable, GLOBAL_DESCRIPTOR)).toMatchObject({
      status: 'unavailable',
      reason: 'corrupt',
    })

    /* hasGlobal: true when unit_globals table exists without row for unit -> ok with omitted global. */
    const emptyGlobals = join(dir, 'empty-globals.sqlite')
    createValidDb(emptyGlobals)
    const emptyGlobalRes = readSqliteUnitSnapshotSync(emptyGlobals, GLOBAL_DESCRIPTOR)
    expect(emptyGlobalRes).toEqual({
      status: 'ok',
      schemaVersion: STORAGE_SQLITE_SCHEMA_VERSION,
      unitVersion: 2,
      tables: { items: { k1: { ok: true } } },
    })

    /* Corrupt non-SQLite bytes -> corrupt. */
    const garbage = join(dir, 'garbage.sqlite')
    await writeFile(garbage, 'this is not a valid sqlite database header at all')
    expect(readSqliteUnitSnapshotSync(garbage, BASE_DESCRIPTOR)).toMatchObject({
      status: 'unavailable',
      reason: 'corrupt',
    })

    /* Exclusive writer transaction held on DB -> busy! */
    const busyDb = join(dir, 'busy.sqlite')
    createValidDb(busyDb)
    const lockConn = new DatabaseSync(busyDb)
    lockConn.exec('BEGIN EXCLUSIVE')
    try {
      const busyRes = await readSqliteUnitSnapshot(busyDb, BASE_DESCRIPTOR, { busyTimeoutMs: 5, deadlineMs: 50 })
      expect(busyRes).toMatchObject({
        status: 'unavailable',
        reason: 'busy',
      })
    } finally {
      lockConn.exec('ROLLBACK')
      lockConn.close()
    }

    /* Circular symlink (ELOOP) and overlong filename (ENAMETOOLONG) -> io-error in both async and sync readers. */
    const loopA = join(dir, 'loop-a')
    const loopB = join(dir, 'loop-b')
    await symlink(loopB, loopA)
    await symlink(loopA, loopB)
    expect(await readSqliteUnitSnapshot(loopA, BASE_DESCRIPTOR)).toMatchObject({
      status: 'unavailable',
      reason: 'io-error',
    })
    expect(readSqliteUnitSnapshotSync(loopA, BASE_DESCRIPTOR)).toMatchObject({
      status: 'unavailable',
      reason: 'io-error',
    })

    const tooLong = join(dir, 'a'.repeat(4096))
    expect(await readSqliteUnitSnapshot(tooLong, BASE_DESCRIPTOR)).toMatchObject({
      status: 'unavailable',
      reason: 'io-error',
    })
    expect(readSqliteUnitSnapshotSync(tooLong, BASE_DESCRIPTOR)).toMatchObject({
      status: 'unavailable',
      reason: 'io-error',
    })

    /* Unit-absent without unit_globals table still reports clean unit-absent. */
    const noGlobalsUnitAbsent = join(dir, 'no-globals-unit-absent.sqlite')
    createValidDb(noGlobalsUnitAbsent, {
      omitUnitRow: true,
      createPhysicalTable: false,
      createGlobalsTable: false,
    })
    expect(readSqliteUnitSnapshotSync(noGlobalsUnitAbsent, BASE_DESCRIPTOR)).toEqual({
      status: 'unit-absent',
      schemaVersion: STORAGE_SQLITE_SCHEMA_VERSION,
    })

    /* Deterministic monotonic deadline expiration before open, after unit-absent commit, and after ok commit. */
    const deadlineDb = join(dir, 'deadline.sqlite')
    createValidDb(deadlineDb)
    let tick = 1_000_000_000n
    vi.spyOn(process.hrtime, 'bigint').mockImplementation(() => {
      tick += 100_000_000n
      return tick
    })
    /* Call 1 sets deadlineNs = t+10ms; call 2 jumps +100ms -> expired before open. */
    const expiredBeforeOpen = readSqliteUnitSnapshotSync(deadlineDb, BASE_DESCRIPTOR, { deadlineMs: 10 })
    expect(expiredBeforeOpen.status).toBe('unavailable')
    if (expiredBeforeOpen.status === 'unavailable') {
      expect(expiredBeforeOpen.reason).toBe('busy')
      expect(expiredBeforeOpen.detail).toMatch(/before open/)
    }

    /* Allow open (call 2 within budget), then expire before final check on ok and unit-absent paths. */
    let step = 0
    vi.spyOn(process.hrtime, 'bigint').mockImplementation(() => {
      step += 1
      if (step === 1) return 1_000_000_000n
      if (step === 2) return 1_001_000_000n
      return 2_000_000_000n
    })
    expect(readSqliteUnitSnapshotSync(deadlineDb, BASE_DESCRIPTOR, { deadlineMs: 10 })).toMatchObject({
      status: 'unavailable',
      reason: 'busy',
    })

    step = 0
    expect(readSqliteUnitSnapshotSync(unitAbsent, BASE_DESCRIPTOR, { deadlineMs: 10 })).toMatchObject({
      status: 'unavailable',
      reason: 'busy',
    })
  })
})

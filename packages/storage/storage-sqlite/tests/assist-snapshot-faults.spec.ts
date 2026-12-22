import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { KvUnitDescriptor } from '@deepseek-ai/dsh-storage'
import { STORAGE_SQLITE_SCHEMA_VERSION } from '../src/schema.ts'

interface FaultState {
  asyncLstat?: ((path: string, real: (p: string) => Promise<Stats>) => Promise<Stats>) | undefined
  asyncStat?: ((path: string, real: (p: string) => Promise<Stats>) => Promise<Stats>) | undefined
  syncLstat?: ((path: string, real: (p: string) => Stats) => Stats) | undefined
  syncStat?: ((path: string, real: (p: string) => Stats) => Stats) | undefined
  beforeSqliteOpen?: ((path: string) => void) | undefined
}

const faultState: FaultState = vi.hoisted(() => ({}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    lstat: ((path: Parameters<typeof actual.lstat>[0], opts?: Parameters<typeof actual.lstat>[1]) => {
      if (faultState.asyncLstat !== undefined && typeof path === 'string') {
        return faultState.asyncLstat(path, p => actual.lstat(p))
      }
      return actual.lstat(path, opts)
    }) as typeof actual.lstat,
    stat: ((path: Parameters<typeof actual.stat>[0], opts?: Parameters<typeof actual.stat>[1]) => {
      if (faultState.asyncStat !== undefined && typeof path === 'string') {
        return faultState.asyncStat(path, p => actual.stat(p))
      }
      return actual.stat(path, opts)
    }) as typeof actual.stat,
  }
})

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    lstatSync: ((path: Parameters<typeof actual.lstatSync>[0], opts?: Parameters<typeof actual.lstatSync>[1]) => {
      if (faultState.syncLstat !== undefined && typeof path === 'string') {
        return faultState.syncLstat(path, p => actual.lstatSync(p))
      }
      return actual.lstatSync(path, opts)
    }) as typeof actual.lstatSync,
    statSync: ((path: Parameters<typeof actual.statSync>[0], opts?: Parameters<typeof actual.statSync>[1]) => {
      if (faultState.syncStat !== undefined && typeof path === 'string') {
        return faultState.syncStat(path, p => actual.statSync(p))
      }
      return actual.statSync(path, opts)
    }) as typeof actual.statSync,
  }
})

vi.mock('node:sqlite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:sqlite')>()
  class InterceptableDatabaseSync extends actual.DatabaseSync {
    constructor(location: string, options?: ConstructorParameters<typeof actual.DatabaseSync>[1]) {
      if (faultState.beforeSqliteOpen !== undefined) {
        faultState.beforeSqliteOpen(location)
      }
      if (options === undefined) {
        super(location)
      } else {
        super(location, options)
      }
    }
  }
  return {
    ...actual,
    DatabaseSync: InterceptableDatabaseSync,
  }
})

import { readSqliteUnitSnapshot, readSqliteUnitSnapshotSync } from '../src/snapshot.ts'

const DESCRIPTOR_NO_COMPAT: KvUnitDescriptor = {
  name: 'fault_unit',
  version: 2,
  tables: ['items'],
  hasGlobal: false,
}

const dirs: string[] = []

afterEach(async () => {
  faultState.asyncLstat = undefined
  faultState.asyncStat = undefined
  faultState.syncLstat = undefined
  faultState.syncStat = undefined
  faultState.beforeSqliteOpen = undefined
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-sqlite-snap-faults-'))
  dirs.push(dir)
  return dir
}

function makeErrno(code: string | number, message: string): Error & { code: string | number } {
  const err = new Error(message) as Error & { code: string | number }
  err.code = code
  return err
}

function createDisposableDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`PRAGMA user_version = ${String(STORAGE_SQLITE_SCHEMA_VERSION)}`)
    db.exec('CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT')
    db.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run('fault_unit', 2)
    db.exec('CREATE TABLE u_fault_unit_items (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
    db.prepare('INSERT INTO u_fault_unit_items (key, value) VALUES (?, ?)').run('k1', JSON.stringify({ v: 1 }))
  } finally {
    db.close()
  }
}

describe('readSqliteUnitSnapshot and readSqliteUnitSnapshotSync external filesystem and SQLite fault races', () => {
  it('handles explicit directory symlinks, positive controls without compatibleVersions, and ancestor walk races', async () => {
    const dir = await makeTempDir()

    /* Positive control: real DB read succeeds when descriptor omits compatibleVersions. */
    const realDb = join(dir, 'real.sqlite')
    createDisposableDb(realDb)
    expect(await readSqliteUnitSnapshot(realDb, DESCRIPTOR_NO_COMPAT)).toEqual({
      status: 'ok',
      schemaVersion: STORAGE_SQLITE_SCHEMA_VERSION,
      unitVersion: 2,
      tables: { items: { k1: { v: 1 } } },
    })
    expect(readSqliteUnitSnapshotSync(realDb, DESCRIPTOR_NO_COMPAT)).toEqual({
      status: 'ok',
      schemaVersion: STORAGE_SQLITE_SCHEMA_VERSION,
      unitVersion: 2,
      tables: { items: { k1: { v: 1 } } },
    })

    /* Explicit directory symlink pointing to an existing disposable directory with a missing DB -> absent. */
    const existingDir = join(dir, 'existing-dir')
    await mkdir(existingDir)
    const dirLink = join(dir, 'dir-link')
    await symlink(existingDir, dirLink, 'dir')
    const missingUnderDirLink = join(dirLink, 'absent.sqlite')
    expect(await readSqliteUnitSnapshot(missingUnderDirLink, DESCRIPTOR_NO_COMPAT)).toEqual({ status: 'absent' })
    expect(readSqliteUnitSnapshotSync(missingUnderDirLink, DESCRIPTOR_NO_COMPAT)).toEqual({ status: 'absent' })

    const sub = join(dir, 'sub')
    await mkdir(sub)
    const absentTarget = join(sub, 'absent.sqlite')
    const regularFile = join(dir, 'not-a-dir.txt')
    await writeFile(regularFile, 'file')
    const linkParent = join(dir, 'link-parent')
    await symlink(regularFile, linkParent)
    const linkTarget = join(linkParent, 'absent.sqlite')

    /* Race 1: lstat(actual) -> ENOENT, then ancestor lstat fails with EACCES -> unreadable (not absent). */
    faultState.asyncLstat = async (p, real) => {
      if (p === absentTarget) throw makeErrno('ENOENT', 'missing')
      if (p === sub) throw makeErrno('EACCES', 'ancestor permission denied')
      return real(p)
    }
    faultState.syncLstat = (p, real) => {
      if (p === absentTarget) throw makeErrno('ENOENT', 'missing')
      if (p === sub) throw makeErrno('EACCES', 'ancestor permission denied')
      return real(p)
    }
    expect(await readSqliteUnitSnapshot(absentTarget, DESCRIPTOR_NO_COMPAT)).toMatchObject({
      status: 'unavailable',
      reason: 'unreadable',
    })
    expect(readSqliteUnitSnapshotSync(absentTarget, DESCRIPTOR_NO_COMPAT)).toMatchObject({
      status: 'unavailable',
      reason: 'unreadable',
    })

    /* Race 2: lstat(actual) -> ENOENT, then ancestor lstat fails with EIO -> io-error. */
    faultState.asyncLstat = async (p, real) => {
      if (p === absentTarget) throw makeErrno('ENOENT', 'missing')
      if (p === sub) throw makeErrno('EIO', 'disk io error')
      return real(p)
    }
    faultState.syncLstat = (p, real) => {
      if (p === absentTarget) throw makeErrno('ENOENT', 'missing')
      if (p === sub) throw makeErrno('EIO', 'disk io error')
      return real(p)
    }
    expect(await readSqliteUnitSnapshot(absentTarget, DESCRIPTOR_NO_COMPAT)).toMatchObject({
      status: 'unavailable',
      reason: 'io-error',
    })
    expect(readSqliteUnitSnapshotSync(absentTarget, DESCRIPTOR_NO_COMPAT)).toMatchObject({
      status: 'unavailable',
      reason: 'io-error',
    })

    /* Race 3: lstat(actual) -> ENOENT, then ancestor symlink points to a regular file -> unreadable. */
    faultState.asyncLstat = async (p, real) => {
      if (p === linkTarget) throw makeErrno('ENOENT', 'missing')
      return real(p)
    }
    faultState.syncLstat = (p, real) => {
      if (p === linkTarget) throw makeErrno('ENOENT', 'missing')
      return real(p)
    }
    expect(await readSqliteUnitSnapshot(linkTarget, DESCRIPTOR_NO_COMPAT)).toMatchObject({
      status: 'unavailable',
      reason: 'unreadable',
    })
    expect(readSqliteUnitSnapshotSync(linkTarget, DESCRIPTOR_NO_COMPAT)).toMatchObject({
      status: 'unavailable',
      reason: 'unreadable',
    })

    /* Race 4: ancestor symlink stat fails with EACCES -> unreadable, and EIO -> io-error. */
    faultState.asyncStat = async (p, real) => {
      if (p === linkParent) throw makeErrno('EACCES', 'target denied')
      return real(p)
    }
    faultState.syncStat = (p, real) => {
      if (p === linkParent) throw makeErrno('EACCES', 'target denied')
      return real(p)
    }
    expect(await readSqliteUnitSnapshot(linkTarget, DESCRIPTOR_NO_COMPAT)).toMatchObject({
      status: 'unavailable',
      reason: 'unreadable',
    })
    expect(readSqliteUnitSnapshotSync(linkTarget, DESCRIPTOR_NO_COMPAT)).toMatchObject({
      status: 'unavailable',
      reason: 'unreadable',
    })

    faultState.asyncStat = async (p, real) => {
      if (p === linkParent) throw makeErrno('EIO', 'target io error')
      return real(p)
    }
    faultState.syncStat = (p, real) => {
      if (p === linkParent) throw makeErrno('EIO', 'target io error')
      return real(p)
    }
    expect(await readSqliteUnitSnapshot(linkTarget, DESCRIPTOR_NO_COMPAT)).toMatchObject({
      status: 'unavailable',
      reason: 'io-error',
    })
    expect(readSqliteUnitSnapshotSync(linkTarget, DESCRIPTOR_NO_COMPAT)).toMatchObject({
      status: 'unavailable',
      reason: 'io-error',
    })
    faultState.asyncStat = undefined
    faultState.syncStat = undefined

    /* Race 5: non-symlink ancestor replaced by regular file after lstat(actual) returned ENOENT -> unreadable. */
    const fileAncTarget = join(regularFile, 'absent.sqlite')
    faultState.asyncLstat = async (p, real) => {
      if (p === fileAncTarget) throw makeErrno('ENOENT', 'missing')
      return real(p)
    }
    faultState.syncLstat = (p, real) => {
      if (p === fileAncTarget) throw makeErrno('ENOENT', 'missing')
      return real(p)
    }
    expect(await readSqliteUnitSnapshot(fileAncTarget, DESCRIPTOR_NO_COMPAT)).toMatchObject({
      status: 'unavailable',
      reason: 'unreadable',
    })
    expect(readSqliteUnitSnapshotSync(fileAncTarget, DESCRIPTOR_NO_COMPAT)).toMatchObject({
      status: 'unavailable',
      reason: 'unreadable',
    })
  })

  it('classifies sidecar lstat faults, non-Error throws, non-string error codes, and SQLite open/I/O failures', async () => {
    const dir = await makeTempDir()
    const absentTarget = join(dir, 'absent-sidecar.sqlite')
    const walPath = `${absentTarget}-wal`

    /* Sidecar lstat returns EACCES (string code) -> unreadable. */
    faultState.asyncLstat = async (p, real) => {
      if (p === walPath) throw makeErrno('EACCES', 'cannot stat wal')
      return real(p)
    }
    faultState.syncLstat = (p, real) => {
      if (p === walPath) throw makeErrno('EACCES', 'cannot stat wal')
      return real(p)
    }
    expect(await readSqliteUnitSnapshot(absentTarget, DESCRIPTOR_NO_COMPAT)).toMatchObject({
      status: 'unavailable',
      reason: 'unreadable',
    })
    expect(readSqliteUnitSnapshotSync(absentTarget, DESCRIPTOR_NO_COMPAT)).toMatchObject({
      status: 'unavailable',
      reason: 'unreadable',
    })

    /* Sidecar lstat throws a numeric code (async) and raw primitive string (sync) -> unreadable with message fallback. */
    faultState.asyncLstat = async (p, real) => {
      if (p === walPath) throw makeErrno(42, 'numeric code fault')
      return real(p)
    }
    faultState.syncLstat = (p, real) => {
      if (p === walPath) {
        throw 'raw sidecar fault string'
      }
      return real(p)
    }
    expect(await readSqliteUnitSnapshot(absentTarget, DESCRIPTOR_NO_COMPAT)).toMatchObject({
      status: 'unavailable',
      reason: 'unreadable',
    })
    expect(readSqliteUnitSnapshotSync(absentTarget, DESCRIPTOR_NO_COMPAT)).toMatchObject({
      status: 'unavailable',
      reason: 'unreadable',
    })
    faultState.asyncLstat = undefined
    faultState.syncLstat = undefined

    /* Inject SQLITE_CANTOPEN (errcode 14) at DatabaseSync open after pre-open filesystem checks pass -> unreadable. */
    const raceDb = join(dir, 'cantopen-race.sqlite')
    createDisposableDb(raceDb)
    faultState.beforeSqliteOpen = () => {
      const err = new Error('unable to open database file') as Error & { errcode: number }
      err.errcode = 14
      throw err
    }
    expect(await readSqliteUnitSnapshot(raceDb, DESCRIPTOR_NO_COMPAT)).toMatchObject({
      status: 'unavailable',
      reason: 'unreadable',
    })
    expect(readSqliteUnitSnapshotSync(raceDb, DESCRIPTOR_NO_COMPAT)).toMatchObject({
      status: 'unavailable',
      reason: 'unreadable',
    })

    /* Inject SQLITE_IOERR (errcode 10) at DatabaseSync open -> io-error. */
    faultState.beforeSqliteOpen = () => {
      const err = new Error('disk I/O error') as Error & { errcode: number }
      err.errcode = 10
      throw err
    }
    expect(readSqliteUnitSnapshotSync(raceDb, DESCRIPTOR_NO_COMPAT)).toMatchObject({
      status: 'unavailable',
      reason: 'io-error',
    })

    /* Control after clearing fault: real DB reads cleanly. */
    faultState.beforeSqliteOpen = undefined
    expect(readSqliteUnitSnapshotSync(raceDb, DESCRIPTOR_NO_COMPAT)).toMatchObject({
      status: 'ok',
      unitVersion: 2,
    })
  })

  it('preserves __proto__ and constructor keys as own entries and rejects duplicate __proto__ rows as corrupt', async () => {
    const dir = await makeTempDir()

    /* Valid DB storing rows keyed '__proto__' and 'constructor'. */
    const specialDb = join(dir, 'special-keys.sqlite')
    {
      const db = new DatabaseSync(specialDb)
      try {
        db.exec(`PRAGMA user_version = ${String(STORAGE_SQLITE_SCHEMA_VERSION)}`)
        db.exec('CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT')
        db.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run('fault_unit', 2)
        db.exec('CREATE TABLE u_fault_unit_items (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
        const insert = db.prepare('INSERT INTO u_fault_unit_items (key, value) VALUES (?, ?)')
        insert.run('__proto__', JSON.stringify({ id: '__proto__', kept: true }))
        insert.run('constructor', JSON.stringify({ id: 'constructor', kept: true }))
      } finally {
        db.close()
      }
    }

    const asyncOk = await readSqliteUnitSnapshot(specialDb, DESCRIPTOR_NO_COMPAT)
    const syncOk = readSqliteUnitSnapshotSync(specialDb, DESCRIPTOR_NO_COMPAT)
    for (const res of [asyncOk, syncOk]) {
      expect(res.status).toBe('ok')
      if (res.status === 'ok') {
        expect(Object.getPrototypeOf(res.tables)).toBeNull()
        const items = res.tables.items!
        expect(Object.getPrototypeOf(items)).toBeNull()
        expect(Object.hasOwn(items, '__proto__')).toBe(true)
        expect(Object.hasOwn(items, 'constructor')).toBe(true)
        expect(Object.entries(items)).toEqual([
          ['__proto__', { id: '__proto__', kept: true }],
          ['constructor', { id: 'constructor', kept: true }],
        ])
      }
    }

    /* Corrupt DB containing two rows both keyed '__proto__' -> detected as duplicate key corruption. */
    const dupSpecialDb = join(dir, 'dup-proto.sqlite')
    {
      const db = new DatabaseSync(dupSpecialDb)
      try {
        db.exec(`PRAGMA user_version = ${String(STORAGE_SQLITE_SCHEMA_VERSION)}`)
        db.exec('CREATE TABLE units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT')
        db.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run('fault_unit', 2)
        db.exec('CREATE TABLE u_fault_unit_items (id INTEGER PRIMARY KEY, key TEXT NOT NULL, value TEXT NOT NULL) STRICT')
        const insert = db.prepare('INSERT INTO u_fault_unit_items (id, key, value) VALUES (?, ?, ?)')
        insert.run(1, '__proto__', JSON.stringify({ seq: 1 }))
        insert.run(2, '__proto__', JSON.stringify({ seq: 2 }))
      } finally {
        db.close()
      }
    }

    expect(await readSqliteUnitSnapshot(dupSpecialDb, DESCRIPTOR_NO_COMPAT)).toMatchObject({
      status: 'unavailable',
      reason: 'corrupt',
    })
    expect(readSqliteUnitSnapshotSync(dupSpecialDb, DESCRIPTOR_NO_COMPAT)).toMatchObject({
      status: 'unavailable',
      reason: 'corrupt',
    })
  })
})

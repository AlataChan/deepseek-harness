/**
 * Deterministic lifecycle, fault-injection, identity validation, and race coverage for
 * `src/assist-teardown.ts`:
 * - 3-phase durable `active-teardown.json` publication (temp write/fsync/rename/dir-fsync failures,
 *   forward-phase regression refusal, optional readFileUtf8)
 * - Strict schema & phase-completeness parsing and read classification (`absent` vs `invalid` vs `ok`)
 * - Live-owner teardown (`helper-published`, `supervisor-spawned`, `pending-spawn`):
 *   fresh identity & PGID checks before every SIGSTOP/SIGTERM/SIGKILL, PGID retirement on ESRCH,
 *   `WIFSTOPPED` freeze confirmation before group escalation, unpublished-quiescent early exit,
 *   ambiguous same-UID tokenFd reader safety, incomplete scan blocking, retained sentinel writer,
 *   monotonic deadline enforcement, and `runId`-matched unlink race protection
 * - Replacement reconciliation (`reconcileReplacementTeardown`) under missing/corrupt records,
 *   legacy lock contention retries, incomplete scans, ambiguous holders, ESRCH retirement,
 *   `pending-spawn` without `supervisorPgid`, and concurrent `runId` replacement
 * - Real POSIX `posixFsTeardownOps` non-ENOENT error propagation and `createRunTokenFile` exclusivity
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import {
  activeTeardownPath,
  createRunTokenFile,
  launchTokenPath,
  parseActiveTeardownRecord,
  posixFsTeardownOps,
  publishActiveTeardownRecord,
  readActiveTeardownRecord,
  reconcileReplacementTeardown,
  teardownLiveAssistRun,
  type ActiveTeardownRecord,
  type ProcessIdentityProbe,
  type TeardownPlatformOps,
  type TokenHolderProbe,
} from '../src/assist-teardown.ts'

const childGuard = vi.hoisted(() => ({
  unexpectedCalls: [] as string[],
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawnSync: ((command: string) => {
      childGuard.unexpectedCalls.push(`spawnSync:${command}`)
      throw new Error(`assist-lifecycle-teardown safety guard: spawnSync(${command}) is forbidden in this suite`)
    }) as typeof actual.spawnSync,
    spawn: ((command: string) => {
      childGuard.unexpectedCalls.push(`spawn:${command}`)
      throw new Error(`assist-lifecycle-teardown safety guard: spawn(${command}) is forbidden in this suite`)
    }) as typeof actual.spawn,
  }
})

const cleanups: Array<() => Promise<unknown>> = []
let processKillSpy: MockInstance | undefined

beforeEach(() => {
  childGuard.unexpectedCalls.length = 0
  processKillSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw new Error('assist-lifecycle-teardown safety guard: real process.kill is forbidden in this suite')
  })
})

afterEach(async () => {
  try {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
    expect(processKillSpy).not.toHaveBeenCalled()
    expect(childGuard.unexpectedCalls).toEqual([])
  } finally {
    processKillSpy?.mockRestore()
    processKillSpy = undefined
  }
})

async function makeTempDir(prefix = 'assist-teardown-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function makePendingRecord(overrides: Partial<ActiveTeardownRecord> = {}): ActiveTeardownRecord {
  return {
    schemaVersion: 1,
    runId: 'run-1',
    phase: 'pending-spawn',
    createdAtMs: 1000,
    canonicalLockPath: '/tmp/canonical/agent-desktop.lock',
    legacyLockPaths: ['/tmp/legacy/agent-desktop.lock'],
    tokenPath: '/tmp/canonical/assist-runs/run-1.token',
    tokenDev: '100',
    tokenInode: '200',
    ...overrides,
  }
}

function makeSupervisorSpawnedRecord(overrides: Partial<ActiveTeardownRecord> = {}): ActiveTeardownRecord {
  return {
    ...makePendingRecord(),
    phase: 'supervisor-spawned',
    supervisorPid: 4001,
    supervisorPgid: 4001,
    supervisorStartTime: 'Mon Dec 22 10:00:00 2026',
    supervisorPath: '/Applications/Octopus.app/Contents/Resources/resources/node',
    ...overrides,
  }
}

function makeHelperPublishedRecord(overrides: Partial<ActiveTeardownRecord> = {}): ActiveTeardownRecord {
  return {
    ...makeSupervisorSpawnedRecord(),
    phase: 'helper-published',
    helperPid: 5001,
    helperPgid: 5001,
    helperStartTime: 'Mon Dec 22 10:00:01 2026',
    helperPath: '/Applications/Octopus.app/Contents/Helpers/octopus-assist-helper',
    ...overrides,
  }
}

function makeSimulatedOps(overrides: Partial<TeardownPlatformOps> = {}): {
  readonly ops: TeardownPlatformOps
  readonly files: Map<string, string>
  advanceClock: (ms: number) => void
} {
  let clock = 1000
  const files = new Map<string, string>()

  const ops: TeardownPlatformOps = {
    mkdir: async () => {},
    writeTempAndFsync: async (tempPath, content) => {
      files.set(tempPath, content)
    },
    renameAtomic: async (from, to) => {
      const data = files.get(from)
      if (data === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      files.set(to, data)
      files.delete(from)
    },
    fsyncDirectory: async () => {},
    readFileUtf8: async path => files.get(path),
    unlinkIfExists: async (path) => {
      files.delete(path)
    },
    statPath: async () => undefined,
    probeProcessGroupAlive: () => false,
    inspectProcess: () => undefined,
    waitpidNoHang: () => 'echild',
    signalProcess: () => 'esrch',
    scanTokenHolders: async () => ({ complete: true, holders: [] }),
    probeSentinelEof: async () => true,
    probeFlockFree: async () => true,
    nowMs: () => clock,
    sleep: async (ms) => {
      clock += ms
    },
    ...overrides,
  }

  return {
    ops,
    files,
    advanceClock: (ms: number) => {
      clock += ms
    },
  }
}

describe('posixFsTeardownOps non-ENOENT error handling and exclusive token creation', () => {
  it('propagates non-ENOENT filesystem errors from readFileUtf8, unlinkIfExists, and statPath, and runs clock/sleep', async () => {
    const dir = await makeTempDir()
    const subDir = join(dir, 'subdir')
    await mkdir(subDir)
    const nestedFile = join(subDir, 'keep.txt')
    await writeFile(nestedFile, 'data')

    // Missing paths return undefined / no-op.
    expect(await posixFsTeardownOps.readFileUtf8(join(dir, 'absent.json'))).toBeUndefined()
    expect(await posixFsTeardownOps.statPath(join(dir, 'absent.json'))).toBeUndefined()
    await expect(posixFsTeardownOps.unlinkIfExists(join(dir, 'absent.json'))).resolves.toBeUndefined()

    // Reading a directory throws EISDIR (non-ENOENT).
    await expect(posixFsTeardownOps.readFileUtf8(subDir)).rejects.toThrow()
    // Unlinking a directory throws EISDIR/EPERM (non-ENOENT).
    await expect(posixFsTeardownOps.unlinkIfExists(subDir)).rejects.toThrow()
    // Statting through a regular file as a directory throws ENOTDIR (non-ENOENT).
    await expect(posixFsTeardownOps.statPath(join(nestedFile, 'child'))).rejects.toThrow()

    const t0 = posixFsTeardownOps.nowMs()
    await posixFsTeardownOps.sleep(5)
    expect(posixFsTeardownOps.nowMs()).toBeGreaterThanOrEqual(t0)
  })

  it('creates exclusive run token files with EEXIST rejection on reuse', async () => {
    const dir = await makeTempDir()
    const tokenPath = launchTokenPath(dir, 'launch-unique')
    const handle = await createRunTokenFile(tokenPath)
    cleanups.push(() => handle.close())
    expect(handle.fd).toBeGreaterThanOrEqual(0)
    expect(handle.dev.length).toBeGreaterThan(0)
    expect(handle.ino.length).toBeGreaterThan(0)

    await expect(createRunTokenFile(tokenPath)).rejects.toMatchObject({ code: 'EEXIST' })
  })
})

describe('parseActiveTeardownRecord, readActiveTeardownRecord, and 3-phase publication', () => {
  it('rejects every malformed, wrong-type, or phase-incomplete active-teardown payload', () => {
    expect(parseActiveTeardownRecord(undefined)).toBeUndefined()
    expect(parseActiveTeardownRecord('   ')).toBeUndefined()
    expect(parseActiveTeardownRecord('{bad-json')).toBeUndefined()
    expect(parseActiveTeardownRecord('[]')).toBeUndefined()
    expect(parseActiveTeardownRecord('null')).toBeUndefined()
    expect(parseActiveTeardownRecord('"text"')).toBeUndefined()

    const base = makePendingRecord()
    expect(parseActiveTeardownRecord(JSON.stringify({ ...base, schemaVersion: 2 }))).toBeUndefined()
    expect(parseActiveTeardownRecord(JSON.stringify({ ...base, runId: '   ' }))).toBeUndefined()
    expect(parseActiveTeardownRecord(JSON.stringify({ ...base, phase: 'unknown-phase' }))).toBeUndefined()
    expect(parseActiveTeardownRecord(JSON.stringify({ ...base, canonicalLockPath: '' }))).toBeUndefined()
    expect(parseActiveTeardownRecord(JSON.stringify({ ...base, tokenPath: '' }))).toBeUndefined()
    expect(parseActiveTeardownRecord(JSON.stringify({ ...base, createdAtMs: 'not-a-num' }))).toBeUndefined()
    expect(parseActiveTeardownRecord(JSON.stringify({ ...base, tokenDev: '' }))).toBeUndefined()
    expect(parseActiveTeardownRecord(JSON.stringify({ ...base, tokenInode: '' }))).toBeUndefined()
    expect(parseActiveTeardownRecord(JSON.stringify({ ...base, legacyLockPaths: 'not-array' }))).toBeUndefined()
    expect(parseActiveTeardownRecord(JSON.stringify({ ...base, legacyLockPaths: [123] }))).toBeUndefined()

    // supervisor-spawned requires supervisorPid, supervisorPgid, supervisorStartTime, supervisorPath.
    const sup = makeSupervisorSpawnedRecord()
    expect(parseActiveTeardownRecord(JSON.stringify({ ...sup, supervisorPid: 0 }))).toBeUndefined()
    expect(parseActiveTeardownRecord(JSON.stringify({ ...sup, supervisorPgid: -1 }))).toBeUndefined()
    expect(parseActiveTeardownRecord(JSON.stringify({ ...sup, supervisorStartTime: '' }))).toBeUndefined()
    expect(parseActiveTeardownRecord(JSON.stringify({ ...sup, supervisorPath: '' }))).toBeUndefined()

    // helper-published requires both supervisor and helper identities.
    const helper = makeHelperPublishedRecord()
    expect(parseActiveTeardownRecord(JSON.stringify({ ...helper, supervisorPid: undefined }))).toBeUndefined()
    expect(parseActiveTeardownRecord(JSON.stringify({ ...helper, helperPid: 1.5 }))).toBeUndefined()
    expect(parseActiveTeardownRecord(JSON.stringify({ ...helper, helperPgid: 0 }))).toBeUndefined()
    expect(parseActiveTeardownRecord(JSON.stringify({ ...helper, helperStartTime: '' }))).toBeUndefined()
    expect(parseActiveTeardownRecord(JSON.stringify({ ...helper, helperPath: '' }))).toBeUndefined()

    expect(parseActiveTeardownRecord(JSON.stringify(helper))).toEqual(helper)
  })

  it('distinguishes absent, unreadable (Error and non-Error), invalid JSON, and valid records', async () => {
    const path = activeTeardownPath('/tmp/app-data')
    expect(await readActiveTeardownRecord(path, { readFileUtf8: async () => undefined })).toEqual({ status: 'absent' })
    expect(await readActiveTeardownRecord(path, {
      readFileUtf8: async () => { throw new Error('EACCES') },
    })).toEqual({ status: 'invalid', detail: 'unreadable active-teardown record: EACCES' })
    expect(await readActiveTeardownRecord(path, {
      readFileUtf8: async () => { throw 'raw-string-error' },
    })).toEqual({ status: 'invalid', detail: 'unreadable active-teardown record: raw-string-error' })
    expect(await readActiveTeardownRecord(path, { readFileUtf8: async () => '{"schemaVersion":1}' })).toEqual({
      status: 'invalid',
      detail: 'malformed or phase-incomplete active-teardown record',
    })
  })

  it('enforces record validity, monotonic phase progression, pre-rename temp cleanup, and PostRenameFsyncError', async () => {
    const target = activeTeardownPath('/tmp/app-data')
    const { ops, files } = makeSimulatedOps()

    // Incomplete record rejected before touching disk.
    await expect(
      publishActiveTeardownRecord(target, { ...makePendingRecord(), phase: 'supervisor-spawned' }, ops),
    ).rejects.toThrow(/incomplete active-teardown record/)

    // Publish without readFileUtf8 optional hook works cleanly.
    const pending = makePendingRecord()
    await publishActiveTeardownRecord(target, pending, {
      mkdir: dir => ops.mkdir(dir),
      writeTempAndFsync: (tempPath, content) => ops.writeTempAndFsync(tempPath, content),
      renameAtomic: (from, to) => ops.renameAtomic(from, to),
      fsyncDirectory: dir => ops.fsyncDirectory(dir),
      unlinkIfExists: path => ops.unlinkIfExists(path),
    })
    expect(files.has(target)).toBe(true)

    // Advance pending-spawn -> supervisor-spawned -> helper-published.
    const spawned = makeSupervisorSpawnedRecord()
    const published = makeHelperPublishedRecord()
    await publishActiveTeardownRecord(target, spawned, ops)
    await publishActiveTeardownRecord(target, published, ops)

    // Forward-phase regression for same runId is refused.
    await expect(publishActiveTeardownRecord(target, spawned, ops)).rejects.toThrow(/forward-phase regression/)

    // A distinct runId is permitted to start again at pending-spawn.
    const nextRun = makePendingRecord({ runId: 'run-2' })
    await publishActiveTeardownRecord(target, nextRun, ops)
    expect(parseActiveTeardownRecord(files.get(target))?.runId).toBe('run-2')

    // Pre-rename write failure cleans up temp file and preserves existing target.
    const unlinked: string[] = []
    await expect(
      publishActiveTeardownRecord(target, makeSupervisorSpawnedRecord({ runId: 'run-2' }), {
        ...ops,
        writeTempAndFsync: async (tmp) => {
          files.set(tmp, 'partial')
          throw new Error('ENOSPC during write')
        },
        unlinkIfExists: async (p) => {
          unlinked.push(p)
          files.delete(p)
        },
      }),
    ).rejects.toThrow('ENOSPC during write')
    expect(unlinked).toHaveLength(1)
    expect(parseActiveTeardownRecord(files.get(target))?.phase).toBe('pending-spawn')

    // Pre-rename renameAtomic failure cleans up temp file and preserves existing target.
    unlinked.length = 0
    await expect(
      publishActiveTeardownRecord(target, makeSupervisorSpawnedRecord({ runId: 'run-2' }), {
        ...ops,
        renameAtomic: async () => { throw new Error('EXDEV during rename') },
        unlinkIfExists: async (p) => {
          unlinked.push(p)
          files.delete(p)
        },
      }),
    ).rejects.toThrow('EXDEV during rename')
    expect(unlinked).toHaveLength(1)
    expect(parseActiveTeardownRecord(files.get(target))?.phase).toBe('pending-spawn')

    // Post-rename directory fsync failure withholds ACK via PostRenameFsyncError while record sits on disk.
    await expect(
      publishActiveTeardownRecord(target, makeSupervisorSpawnedRecord({ runId: 'run-2' }), {
        ...ops,
        fsyncDirectory: async () => { throw new Error('EIO dir fsync') },
      }),
    ).rejects.toMatchObject({ name: 'PostRenameFsyncError' })
    expect(parseActiveTeardownRecord(files.get(target))?.phase).toBe('supervisor-spawned')
  })
})

describe('teardownLiveAssistRun lifecycle, identity checks, escalation cancellation, and races', () => {
  it('refuses invalid records immediately without sending signals', async () => {
    const target = activeTeardownPath('/tmp/app-data')
    const { ops } = makeSimulatedOps()
    const badRecord = { ...makePendingRecord(), phase: 'helper-published' as const }
    const res = await teardownLiveAssistRun(target, badRecord, { deadlineMs: 5000, shutdownGraceMs: 500 }, ops)
    expect(res.confirmed).toBe(false)
    expect(res.signalsSent).toEqual([])
    expect(res.reason).toMatch(/invalid or phase-incomplete/)
  })

  it('retires PGID on first ESRCH/exit during helper-published grace so only surviving target receives SIGKILL', async () => {
    const target = activeTeardownPath('/tmp/app-data')
    const rec = makeHelperPublishedRecord()
    let helperAlive = true
    let supAlive = true
    let supProbeCount = 0

    const { ops, files } = makeSimulatedOps({
      probeProcessGroupAlive: (pgid) => {
        if (pgid === rec.helperPgid) return helperAlive
        if (pgid === rec.supervisorPgid) return supAlive
        return false
      },
      inspectProcess: (pid): ProcessIdentityProbe | undefined => {
        if (pid === rec.helperPid) {
          return {
            alive: helperAlive,
            pid,
            pgid: rec.helperPgid!,
            startTime: rec.helperStartTime!,
            executablePath: rec.helperPath!,
            codeSignValid: true,
          }
        }
        if (pid === rec.supervisorPid) {
          return {
            alive: supAlive,
            pid,
            pgid: rec.supervisorPgid!,
            startTime: rec.supervisorStartTime!,
            executablePath: rec.supervisorPath!,
            codeSignValid: true,
          }
        }
        return undefined
      },
      signalProcess: (targetId, signal) => {
        if (targetId === -rec.helperPgid! && signal === 'SIGTERM') {
          // Helper exits immediately with ESRCH on SIGTERM -> PGID retired permanently!
          helperAlive = false
          return 'esrch'
        }
        if (targetId === -rec.supervisorPgid! && signal === 'SIGKILL') {
          supAlive = false
          return 'ok'
        }
        if (targetId === -rec.supervisorPgid! && signal === 'SIGTERM') {
          supProbeCount += 1
          return 'ok'
        }
        return 'esrch'
      },
    })
    files.set(target, JSON.stringify(rec))
    files.set(rec.tokenPath, 'token')

    const res = await teardownLiveAssistRun(target, rec, { deadlineMs: 2500, shutdownGraceMs: 100 }, ops)
    expect(res.confirmed).toBe(true)
    expect(res.removedRecord).toBe(true)
    expect(supProbeCount).toBe(1)
    expect(res.signalsSent).toEqual([
      { target: -rec.supervisorPgid!, signal: 'SIGTERM' },
      { target: -rec.supervisorPgid!, signal: 'SIGKILL' },
    ])
    expect(files.has(target)).toBe(false)
    expect(files.has(rec.tokenPath)).toBe(false)
  })

  it('breaks helper-published grace loop early when both groups exit, and sends SIGKILL to helper if it survives grace', async () => {
    const target = activeTeardownPath('/tmp/app-data')
    const rec = makeHelperPublishedRecord()

    // Case 1: both exit cleanly during grace -> zero SIGKILL.
    let alive1 = true
    const sim1 = makeSimulatedOps({
      probeProcessGroupAlive: () => alive1,
      inspectProcess: pid => ({
        alive: true,
        pid,
        pgid: pid,
        startTime: pid === rec.helperPid ? rec.helperStartTime! : rec.supervisorStartTime!,
        executablePath: pid === rec.helperPid ? rec.helperPath! : rec.supervisorPath!,
        codeSignValid: true,
      }),
      signalProcess: (_target, signal) => {
        if (signal === 'SIGTERM') alive1 = false
        return 'ok'
      },
    })
    sim1.files.set(target, JSON.stringify(rec))
    const r1 = await teardownLiveAssistRun(target, rec, { deadlineMs: 3000, shutdownGraceMs: 500 }, sim1.ops)
    expect(r1.confirmed).toBe(true)
    expect(r1.signalsSent.every(s => s.signal === 'SIGTERM')).toBe(true)

    // Case 2: helper survives grace and requires SIGKILL while supervisor already absent.
    let helperAlive2 = true
    const sim2 = makeSimulatedOps({
      probeProcessGroupAlive: pgid => pgid === rec.helperPgid && helperAlive2,
      inspectProcess: pid => ({
        alive: true,
        pid,
        pgid: pid,
        startTime: rec.helperStartTime!,
        executablePath: rec.helperPath!,
        codeSignValid: true,
      }),
      signalProcess: (t, sig) => {
        if (t === -rec.helperPgid! && sig === 'SIGKILL') helperAlive2 = false
        return 'ok'
      },
    })
    sim2.files.set(target, JSON.stringify(rec))
    const r2 = await teardownLiveAssistRun(target, rec, { deadlineMs: 3000, shutdownGraceMs: 40 }, sim2.ops)
    expect(r2.confirmed).toBe(true)
    expect(r2.signalsSent).toEqual([
      { target: -rec.helperPgid!, signal: 'SIGTERM' },
      { target: -rec.helperPgid!, signal: 'SIGKILL' },
    ])
  })

  it('rejects recycled PID identities (wrong startTime, pgid, path, or invalid signature) before signalling', async () => {
    const target = activeTeardownPath('/tmp/app-data')
    const rec = makeHelperPublishedRecord()
    const badProbes: Array<ProcessIdentityProbe | undefined> = [
      undefined,
      {
        alive: false,
        pid: rec.helperPid!,
        pgid: rec.helperPgid!,
        startTime: rec.helperStartTime!,
        executablePath: rec.helperPath!,
        codeSignValid: true,
      },
      {
        alive: true,
        pid: rec.helperPid!,
        pgid: rec.helperPgid!,
        startTime: rec.helperStartTime!,
        executablePath: rec.helperPath!,
        codeSignValid: false,
      },
      {
        alive: true,
        pid: rec.helperPid!,
        pgid: 9999,
        startTime: rec.helperStartTime!,
        executablePath: rec.helperPath!,
        codeSignValid: true,
      },
      {
        alive: true,
        pid: rec.helperPid!,
        pgid: rec.helperPgid!,
        startTime: 'OTHER',
        executablePath: rec.helperPath!,
        codeSignValid: true,
      },
      {
        alive: true,
        pid: rec.helperPid!,
        pgid: rec.helperPgid!,
        startTime: rec.helperStartTime!,
        executablePath: '/bin/sh',
        codeSignValid: true,
      },
    ]
    for (const badProbe of badProbes) {
      const { ops, files } = makeSimulatedOps({
        probeProcessGroupAlive: pgid => pgid === rec.helperPgid,
        inspectProcess: () => badProbe,
        signalProcess: () => 'ok',
      })
      files.set(target, JSON.stringify(rec))
      const res = await teardownLiveAssistRun(target, rec, { deadlineMs: 1200, shutdownGraceMs: 20 }, ops)
      expect(res.confirmed).toBe(false)
      expect(res.signalsSent).toEqual([])
      expect(res.reason).toBe('process group or token holder still active')
    }
  })

  it('requires confirmed WIFSTOPPED/exited supervisor before group SIGKILL and handles unpublished-quiescent and verified token holders', async () => {
    const target = activeTeardownPath('/tmp/app-data')
    const rec = makeSupervisorSpawnedRecord()

    // 1. Supervisor refuses to stop (waitpid stays running past freezeLimit) -> zero group SIGKILL.
    const unstopped = makeSimulatedOps({
      probeProcessGroupAlive: pgid => pgid === rec.supervisorPgid,
      inspectProcess: pid => ({
        alive: true,
        pid,
        pgid: rec.supervisorPgid!,
        startTime: rec.supervisorStartTime!,
        executablePath: rec.supervisorPath!,
        codeSignValid: true,
      }),
      waitpidNoHang: () => 'running',
      signalProcess: () => 'ok',
    })
    const resUnstopped = await teardownLiveAssistRun(target, rec, { deadlineMs: 5000, shutdownGraceMs: 500 }, unstopped.ops)
    expect(resUnstopped.confirmed).toBe(false)
    expect(resUnstopped.signalsSent).toEqual([{ target: rec.supervisorPid!, signal: 'SIGSTOP' }])
    expect(resUnstopped.reason).toMatch(/did not reach confirmed stopped state/)

    // 2. Freeze loop hits `nowMs() + 10 > freezeLimit` when remaining budget is < 10 ms.
    const tightBudget = makeSimulatedOps({
      probeProcessGroupAlive: pgid => pgid === rec.supervisorPgid,
      inspectProcess: pid => ({
        alive: true,
        pid,
        pgid: rec.supervisorPgid!,
        startTime: rec.supervisorStartTime!,
        executablePath: rec.supervisorPath!,
        codeSignValid: true,
      }),
      waitpidNoHang: () => 'running',
      signalProcess: () => 'ok',
    })
    const resTight = await teardownLiveAssistRun(
      target,
      rec,
      { deadlineMs: 1005, shutdownGraceMs: 500 },
      tightBudget.ops,
    )
    expect(resTight.confirmed).toBe(false)
    expect(resTight.signalsSent).toEqual([{ target: rec.supervisorPid!, signal: 'SIGSTOP' }])

    // 3. Supervisor reaches stopped after one sleep, gets group SIGKILL, and verified token holder
    // gets killed while unverified same-UID reader is untouched.
    let supAlive = true
    let waitCalls = 0
    let holderAlive = true
    const verifiedHolder: TokenHolderProbe = {
      pid: 6001,
      pgid: 6001,
      startTime: 'Mon Dec 22 10:00:02 2026',
      executablePath: '/Applications/Octopus.app/Contents/Helpers/octopus-assist-helper',
      verifiedAssistBinary: true,
      holdsLeaseFd: true,
    }
    const unrelatedReader: TokenHolderProbe = {
      pid: 7001,
      pgid: 7001,
      startTime: 'Mon Dec 22 10:00:02 2026',
      executablePath: '/usr/bin/cat',
      verifiedAssistBinary: false,
      holdsLeaseFd: false,
    }
    const mixed = makeSimulatedOps({
      probeProcessGroupAlive: pgid => pgid === rec.supervisorPgid && supAlive,
      inspectProcess: (pid) => {
        if (pid === rec.supervisorPid) {
          return {
            alive: supAlive,
            pid,
            pgid: rec.supervisorPgid!,
            startTime: rec.supervisorStartTime!,
            executablePath: rec.supervisorPath!,
            codeSignValid: true,
          }
        }
        if (pid === verifiedHolder.pid) {
          return {
            alive: holderAlive,
            pid,
            pgid: verifiedHolder.pgid,
            startTime: verifiedHolder.startTime,
            executablePath: verifiedHolder.executablePath,
            codeSignValid: true,
            holdsLeaseFd: true,
            holdsTokenFd: true,
          }
        }
        return undefined
      },
      waitpidNoHang: () => {
        waitCalls += 1
        if (waitCalls === 1) return 'running'
        if (waitCalls === 2) return 'stopped'
        return 'exited'
      },
      signalProcess: (t, sig) => {
        if (t === -rec.supervisorPgid! && sig === 'SIGKILL') supAlive = false
        if (t === -verifiedHolder.pgid && sig === 'SIGKILL') holderAlive = false
        return 'ok'
      },
      scanTokenHolders: async () => ({
        complete: true,
        holders: holderAlive ? [verifiedHolder, unrelatedReader] : [unrelatedReader],
      }),
    })
    mixed.files.set(target, JSON.stringify(rec))
    const resMixed = await teardownLiveAssistRun(target, rec, { deadlineMs: 5000, shutdownGraceMs: 500 }, mixed.ops)
    expect(resMixed.confirmed).toBe(false)
    expect(resMixed.ambiguousHoldersDetected).toBe(true)
    expect(resMixed.signalsSent).toEqual([
      { target: rec.supervisorPid!, signal: 'SIGSTOP' },
      { target: -rec.supervisorPgid!, signal: 'SIGKILL' },
      { target: -verifiedHolder.pgid, signal: 'SIGKILL' },
    ])
    expect(resMixed.signalsSent.some(s => Math.abs(s.target) === unrelatedReader.pid)).toBe(false)

    // 4. Verified holder whose inspectProcess lacks holdsTokenFd is NOT signalled (requireRecoveryFds).
    const missingTokenFd = makeSimulatedOps({
      probeProcessGroupAlive: () => false,
      inspectProcess: pid => ({
        alive: true,
        pid,
        pgid: verifiedHolder.pgid,
        startTime: verifiedHolder.startTime,
        executablePath: verifiedHolder.executablePath,
        codeSignValid: true,
        holdsLeaseFd: true,
        holdsTokenFd: false,
      }),
      scanTokenHolders: async () => ({ complete: true, holders: [verifiedHolder] }),
    })
    const resMissingFd = await teardownLiveAssistRun(
      target,
      makePendingRecord(),
      { deadlineMs: 5000, shutdownGraceMs: 500 },
      missingTokenFd.ops,
    )
    expect(resMissingFd.confirmed).toBe(false)
    expect(resMissingFd.signalsSent).toEqual([])
    // 5. Supervisor-spawned where supervisorPgid is already absent skips SIGSTOP cleanly.
    const supAlreadyGone = makeSimulatedOps({
      probeProcessGroupAlive: () => false,
    })
    supAlreadyGone.files.set(target, JSON.stringify(rec))
    const rGone = await teardownLiveAssistRun(target, rec, { deadlineMs: 5000, shutdownGraceMs: 200 }, supAlreadyGone.ops)
    expect(rGone.confirmed).toBe(true)
    expect(rGone.unpublishedQuiescent).toBe(true)
    expect(rGone.signalsSent).toEqual([])

    // 6. Supervisor-spawned where SIGSTOP returns esrch (stoppedSent === false, non-PGID signalTarget).
    const stopEsrch = makeSimulatedOps({
      probeProcessGroupAlive: pgid => pgid === rec.supervisorPgid,
      inspectProcess: pid => ({
        alive: true,
        pid,
        pgid: rec.supervisorPgid!,
        startTime: rec.supervisorStartTime!,
        executablePath: rec.supervisorPath!,
        codeSignValid: true,
      }),
      signalProcess: () => 'esrch',
    })
    const rStopEsrch = await teardownLiveAssistRun(target, rec, { deadlineMs: 5000, shutdownGraceMs: 200 }, stopEsrch.ops)
    expect(rStopEsrch.confirmed).toBe(false)
    expect(rStopEsrch.signalsSent).toEqual([])

    // 7. Two verified token holders sharing the same PGID: first gets esrch and retires PGID, second skips via retiredPgids.
    const sharedHolderA: TokenHolderProbe = { ...verifiedHolder, pid: 6201, pgid: 6200 }
    const sharedHolderB: TokenHolderProbe = { ...verifiedHolder, pid: 6202, pgid: 6200 }
    let scanIdx = 0
    const retiredSkip = makeSimulatedOps({
      probeProcessGroupAlive: () => false,
      inspectProcess: pid => ({
        alive: true,
        pid,
        pgid: 6200,
        startTime: verifiedHolder.startTime,
        executablePath: verifiedHolder.executablePath,
        codeSignValid: true,
        holdsLeaseFd: true,
        holdsTokenFd: true,
      }),
      signalProcess: () => 'esrch',
      scanTokenHolders: async () => {
        scanIdx += 1
        return { complete: true, holders: scanIdx === 1 ? [sharedHolderA, sharedHolderB] : [] }
      },
    })
    retiredSkip.files.set(target, JSON.stringify(makePendingRecord()))
    const rRetSkip = await teardownLiveAssistRun(target, makePendingRecord(), { deadlineMs: 5000, shutdownGraceMs: 200 }, retiredSkip.ops)
    expect(rRetSkip.confirmed).toBe(true)
  })

  it('enforces deadlines during scan and final barrier, sentinel EOF, incomplete scans, and runId-matched removal races', async () => {
    const target = activeTeardownPath('/tmp/app-data')
    const rec = makePendingRecord()

    // 1. Deadline exceeded during pre-barrier token scan.
    const scanTimeout = makeSimulatedOps({
      scanTokenHolders: async () => {
        scanTimeout.advanceClock(2000)
        return { complete: true, holders: [] }
      },
    })
    const rScanTo = await teardownLiveAssistRun(target, rec, { deadlineMs: 1500, shutdownGraceMs: 200 }, scanTimeout.ops)
    expect(rScanTo.confirmed).toBe(false)
    expect(rScanTo.reason).toMatch(/during token holder scan/)

    // 2. Deadline exceeded during final verification barrier.
    let scans = 0
    const finalTimeout = makeSimulatedOps({
      scanTokenHolders: async () => {
        scans += 1
        if (scans === 2) finalTimeout.advanceClock(2000)
        return { complete: true, holders: [] }
      },
    })
    const rFinalTo = await teardownLiveAssistRun(target, rec, { deadlineMs: 1500, shutdownGraceMs: 200 }, finalTimeout.ops)
    expect(rFinalTo.confirmed).toBe(false)
    expect(rFinalTo.reason).toMatch(/before final verification completed/)

    // 3. Retained sentinel writer prevents confirmation.
    const noEof = makeSimulatedOps({ probeSentinelEof: async () => false })
    noEof.files.set(target, JSON.stringify(rec))
    const rNoEof = await teardownLiveAssistRun(target, rec, { deadlineMs: 5000, shutdownGraceMs: 200 }, noEof.ops)
    expect(rNoEof.confirmed).toBe(false)
    expect(rNoEof.unpublishedQuiescent).toBe(true)
    expect(rNoEof.reason).toMatch(/sentinelReadFd EOF not observed/)

    // 4. Incomplete scan blocks confirmation.
    const incScan = makeSimulatedOps({ scanTokenHolders: async () => ({ complete: false, holders: [] }) })
    incScan.files.set(target, JSON.stringify(rec))
    const rInc = await teardownLiveAssistRun(target, rec, { deadlineMs: 5000, shutdownGraceMs: 200 }, incScan.ops)
    expect(rInc.confirmed).toBe(false)
    expect(rInc.reason).toMatch(/incomplete token holder scan/)

    // 5. Concurrent runId replacement BEFORE token unlink leaves new record intact.
    const replacedBefore = makeSimulatedOps()
    replacedBefore.files.set(target, JSON.stringify(makePendingRecord({ runId: 'run-newer' })))
    replacedBefore.files.set(rec.tokenPath, 'tok')
    const rRepBefore = await teardownLiveAssistRun(target, rec, { deadlineMs: 5000, shutdownGraceMs: 200 }, replacedBefore.ops)
    expect(rRepBefore.confirmed).toBe(false)
    expect(rRepBefore.removedRecord).toBe(false)
    expect(replacedBefore.files.has(target)).toBe(true)
    expect(replacedBefore.files.has(rec.tokenPath)).toBe(true)

    // 6. Concurrent runId replacement BETWEEN token unlink and record unlink preserves new record!
    const replacedMid = makeSimulatedOps({
      unlinkIfExists: async (p) => {
        replacedMid.files.delete(p)
        if (p === rec.tokenPath) {
          replacedMid.files.set(target, JSON.stringify(makePendingRecord({ runId: 'run-2' })))
        }
      },
    })
    replacedMid.files.set(target, JSON.stringify(rec))
    replacedMid.files.set(rec.tokenPath, 'tok')
    const rRepMid = await teardownLiveAssistRun(target, rec, { deadlineMs: 5000, shutdownGraceMs: 200 }, replacedMid.ops)
    expect(rRepMid.confirmed).toBe(false)
    expect(parseActiveTeardownRecord(replacedMid.files.get(target))?.runId).toBe('run-2')

    // 7. Filesystem error during artifact cleanup returns confirmed: false.
    const unlinkThrow = makeSimulatedOps({
      fsyncDirectory: async () => { throw new Error('EIO') },
    })
    unlinkThrow.files.set(target, JSON.stringify(rec))
    const rThrow = await teardownLiveAssistRun(target, rec, { deadlineMs: 5000, shutdownGraceMs: 200 }, unlinkThrow.ops)
    expect(rThrow.confirmed).toBe(false)
  })
})

describe('reconcileReplacementTeardown bounded retries, legacy lock contention, and fail-closed guards', () => {
  it('handles absent, invalid, and initial-read timeout cases fail-closed', async () => {
    const target = activeTeardownPath('/tmp/app-data')

    const absent = makeSimulatedOps()
    expect(await reconcileReplacementTeardown(target, 500, absent.ops)).toMatchObject({
      confirmed: true,
      removedRecord: false,
    })

    const invalid = makeSimulatedOps()
    invalid.files.set(target, '{corrupt')
    expect(await reconcileReplacementTeardown(target, 500, invalid.ops)).toMatchObject({
      confirmed: false,
      removedRecord: false,
    })

    const readTimeout = makeSimulatedOps({
      readFileUtf8: async () => {
        readTimeout.advanceClock(1000)
        return undefined
      },
    })
    expect(await reconcileReplacementTeardown(target, 100, readTimeout.ops)).toMatchObject({
      confirmed: false,
      reason: expect.stringMatching(/timed out during initial record read/) as string,
    })
  })

  it('retries incomplete scans, legacy override lock contention, holder/PGID ESRCH retirement, and confirms once quiescent', async () => {
    const target = activeTeardownPath('/tmp/app-data')
    const rec = makeHelperPublishedRecord()
    const holder: TokenHolderProbe = {
      pid: 6100,
      pgid: 6100,
      startTime: 'Mon Dec 22 10:00:05 2026',
      executablePath: '/Applications/Octopus.app/Contents/Helpers/octopus-assist-helper',
      verifiedAssistBinary: true,
      holdsLeaseFd: true,
    }
    const holderRetired: TokenHolderProbe = { ...holder, pid: 6101, pgid: 6101 }

    let iteration = 0
    let supAlive = true
    let helperAlive = true
    let legacyLocked = true
    const sim = makeSimulatedOps({
      scanTokenHolders: async () => {
        iteration += 1
        if (iteration === 1) return { complete: false, holders: [] }
        if (iteration === 2) return { complete: true, holders: [holder, holderRetired, holderRetired] }
        return { complete: true, holders: [] }
      },
      inspectProcess: (pid) => {
        if (pid === holder.pid) {
          return {
            alive: true,
            pid,
            pgid: holder.pgid,
            startTime: holder.startTime,
            executablePath: holder.executablePath,
            codeSignValid: true,
            holdsLeaseFd: true,
            holdsTokenFd: true,
          }
        }
        if (pid === holderRetired.pid) {
          return {
            alive: true,
            pid,
            pgid: holderRetired.pgid,
            startTime: holderRetired.startTime,
            executablePath: holderRetired.executablePath,
            codeSignValid: true,
            holdsLeaseFd: true,
            holdsTokenFd: true,
          }
        }
        if (pid === rec.supervisorPid) {
          return {
            alive: supAlive,
            pid,
            pgid: rec.supervisorPgid!,
            startTime: rec.supervisorStartTime!,
            executablePath: rec.supervisorPath!,
            codeSignValid: true,
            holdsLeaseFd: true,
            holdsTokenFd: true,
          }
        }
        if (pid === rec.helperPid) {
          return {
            alive: helperAlive,
            pid,
            pgid: rec.helperPgid!,
            startTime: rec.helperStartTime!,
            executablePath: rec.helperPath!,
            codeSignValid: true,
            holdsLeaseFd: true,
            holdsTokenFd: true,
          }
        }
        return undefined
      },
      probeProcessGroupAlive: (pgid) => {
        if (pgid === rec.supervisorPgid) return supAlive
        if (pgid === rec.helperPgid) return helperAlive
        return false
      },
      signalProcess: (t) => {
        if (t === -holder.pgid) return 'ok'
        if (t === -holderRetired.pgid) return 'esrch'
        if (t === -rec.supervisorPgid!) {
          supAlive = false
          return 'ok'
        }
        if (t === -rec.helperPgid!) {
          helperAlive = false
          return 'esrch'
        }
        return 'esrch'
      },
      probeFlockFree: async (lockPath) => {
        if (lockPath === rec.legacyLockPaths[0] && legacyLocked) {
          legacyLocked = false
          return false
        }
        return true
      },
    })
    sim.files.set(target, JSON.stringify(rec))
    sim.files.set(rec.tokenPath, 'tok')

    const res = await reconcileReplacementTeardown(target, 500, sim.ops)
    expect(res.confirmed).toBe(true)
    expect(res.removedRecord).toBe(true)
    expect(res.unpublishedQuiescent).toBe(false)
    expect(res.signalsSent).toEqual([
      { target: -holder.pgid, signal: 'SIGKILL' },
      { target: -rec.supervisorPgid!, signal: 'SIGKILL' },
    ])
  })

  it('blocks fail-closed on ambiguous holders, incomplete-scan timeout, lock-probe timeout, post-removal timeout, and concurrent runId replacement', async () => {
    const target = activeTeardownPath('/tmp/app-data')
    const pending = makePendingRecord()

    // 1. Ambiguous holder detected immediately.
    const ambig = makeSimulatedOps({
      scanTokenHolders: async () => ({
        complete: true,
        holders: [{
          pid: 9001,
          pgid: 9001,
          startTime: 'now',
          executablePath: '/usr/bin/less',
          verifiedAssistBinary: false,
          holdsLeaseFd: false,
        }],
      }),
    })
    ambig.files.set(target, JSON.stringify(pending))
    const rAmbig = await reconcileReplacementTeardown(target, 500, ambig.ops)
    expect(rAmbig.confirmed).toBe(false)
    expect(rAmbig.ambiguousHoldersDetected).toBe(true)
    expect(rAmbig.signalsSent).toEqual([])

    // 2. Scan itself overruns deadline.
    const scanOver = makeSimulatedOps({
      scanTokenHolders: async () => {
        scanOver.advanceClock(300)
        return { complete: true, holders: [] }
      },
    })
    scanOver.files.set(target, JSON.stringify(pending))
    expect((await reconcileReplacementTeardown(target, 100, scanOver.ops)).confirmed).toBe(false)

    // 3. Incomplete scan hits tight budget (`nowMs() + 25 > deadlineMs`).
    const incTight = makeSimulatedOps({
      scanTokenHolders: async () => ({ complete: false, holders: [] }),
    })
    incTight.files.set(target, JSON.stringify(pending))
    expect((await reconcileReplacementTeardown(target, 10, incTight.ops)).confirmed).toBe(false)

    // 4. Lock probe overruns deadline inside lock loop.
    const lockOver = makeSimulatedOps({
      probeFlockFree: async () => {
        lockOver.advanceClock(300)
        return true
      },
    })
    lockOver.files.set(target, JSON.stringify(pending))
    expect((await reconcileReplacementTeardown(target, 100, lockOver.ops)).confirmed).toBe(false)

    // 5. Post-removal deadline overrun.
    const postRemOver = makeSimulatedOps({
      fsyncDirectory: async () => {
        postRemOver.advanceClock(300)
      },
    })
    postRemOver.files.set(target, JSON.stringify(pending))
    expect((await reconcileReplacementTeardown(target, 100, postRemOver.ops)).confirmed).toBe(false)

    // 6. Concurrent runId replacement during removal returns confirmed: false with specific reason.
    const concurrentRep = makeSimulatedOps({
      unlinkIfExists: async () => {
        concurrentRep.files.set(target, JSON.stringify(makePendingRecord({ runId: 'run-newer' })))
      },
    })
    concurrentRep.files.set(target, JSON.stringify(pending))
    const rConc = await reconcileReplacementTeardown(target, 500, concurrentRep.ops)
    expect(rConc.confirmed).toBe(false)
    expect(rConc.reason).toMatch(/could not remove record or runId was concurrently replaced/)

    // 7. Pending-spawn without supervisorPgid confirms with unpublishedQuiescent: true.
    const cleanPending = makeSimulatedOps()
    cleanPending.files.set(target, JSON.stringify(pending))
    const rClean = await reconcileReplacementTeardown(target, 500, cleanPending.ops)
    expect(rClean).toMatchObject({
      confirmed: true,
      removedRecord: true,
      unpublishedQuiescent: true,
    })

    // 8. Non-quiescent loop hits tight sleep budget (`nowMs() + 25 > deadlineMs`).
    const busyTight = makeSimulatedOps({
      probeFlockFree: async () => false,
    })
    busyTight.files.set(target, JSON.stringify(pending))
    expect((await reconcileReplacementTeardown(target, 10, busyTight.ops)).confirmed).toBe(false)

    // 9. Holder and PGID identity mismatches in reconcileReplacementTeardown send zero signals
    //    and forward the record's exact token device/inode into every fresh inspectProcess check.
    const recFull = makeHelperPublishedRecord()
    const mismatchHolder: TokenHolderProbe = {
      pid: 6500,
      pgid: 6500,
      startTime: 't1',
      executablePath: '/Applications/Octopus.app/Contents/Helpers/octopus-assist-helper',
      verifiedAssistBinary: true,
      holdsLeaseFd: true,
    }
    const inspectedTokens: Array<{
      readonly pid: number
      readonly expectedToken?: { readonly tokenDev: string; readonly tokenInode: string }
    }> = []
    const mismatchSim = makeSimulatedOps({
      scanTokenHolders: async () => ({ complete: true, holders: [mismatchHolder] }),
      probeProcessGroupAlive: pgid => pgid === recFull.supervisorPgid || pgid === recFull.helperPgid,
      inspectProcess: (pid, expectedToken) => {
        inspectedTokens.push({ pid, ...(expectedToken === undefined ? {} : { expectedToken }) })
        return undefined
      },
      signalProcess: () => 'ok',
    })
    mismatchSim.files.set(target, JSON.stringify(recFull))
    const rMismatch = await reconcileReplacementTeardown(target, 40, mismatchSim.ops)
    expect(rMismatch.confirmed).toBe(false)
    expect(rMismatch.signalsSent).toEqual([])
    expect(inspectedTokens.length).toBeGreaterThan(0)
    for (const check of inspectedTokens) {
      expect(check.expectedToken).toEqual({
        tokenDev: recFull.tokenDev,
        tokenInode: recFull.tokenInode,
      })
    }

    // 10. Verified holder proof with matching tokenDev/tokenInode reaches SIGKILL and confirms cleanup.
    let holderAlive = true
    const verifiedTokens: Array<{ readonly tokenDev: string; readonly tokenInode: string } | undefined> = []
    const verifiedSim = makeSimulatedOps({
      scanTokenHolders: async () => ({ complete: true, holders: holderAlive ? [mismatchHolder] : [] }),
      probeProcessGroupAlive: pgid => holderAlive && pgid === mismatchHolder.pgid,
      inspectProcess: (pid, expectedToken) => {
        verifiedTokens.push(expectedToken)
        if (!holderAlive || pid !== mismatchHolder.pid) return undefined
        const tokenMatched = expectedToken?.tokenDev === recFull.tokenDev
          && expectedToken?.tokenInode === recFull.tokenInode
        return {
          alive: true,
          pid: mismatchHolder.pid,
          pgid: mismatchHolder.pgid,
          startTime: mismatchHolder.startTime,
          executablePath: mismatchHolder.executablePath,
          codeSignValid: true,
          holdsLeaseFd: true,
          holdsTokenFd: tokenMatched,
        }
      },
      signalProcess: (pidOrNegPgid, sig) => {
        if (pidOrNegPgid === -mismatchHolder.pgid && sig === 'SIGKILL') {
          holderAlive = false
          return 'ok'
        }
        return 'esrch'
      },
    })
    verifiedSim.files.set(target, JSON.stringify(recFull))
    const rVerified = await reconcileReplacementTeardown(target, 200, verifiedSim.ops)
    expect(rVerified.confirmed).toBe(true)
    expect(rVerified.removedRecord).toBe(true)
    expect(rVerified.signalsSent).toEqual([{ target: -mismatchHolder.pgid, signal: 'SIGKILL' }])
    expect(verifiedTokens).toContainEqual({ tokenDev: recFull.tokenDev, tokenInode: recFull.tokenInode })
  })
})

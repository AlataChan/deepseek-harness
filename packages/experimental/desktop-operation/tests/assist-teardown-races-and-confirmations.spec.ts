/**
 * Targeted, 100% in-memory-guarded branch and race coverage for `src/assist-teardown.ts`
 * (targeting `210c83b2ffd4c528dcb3d76c2ddef4db8398dd47`):
 * - Real private-temp-dir `posixFsTeardownOps` 3-phase publication (`mkdir`, `writeTempAndFsync`,
 *   `renameAtomic`, `fsyncDirectory`, `statPath`)
 * - Pending owner linkage parsing and conflict rejection (`sessionId`, `boundSessionId`,
 *   `boundSessionId !== sessionId` conflict, `startConfirmed`) in `parseActiveTeardownRecord`,
 *   `readActiveTeardownRecord`, and `publishActiveTeardownRecord`
 * - `teardownLiveAssistRun` monotonic deadline races inside `sendChecked` (before and after
 *   `inspectProcess`), already-dead `helperPgid` skip, and `onBeforeRemoveRecord` durable handoff
 *   (ordering, `Error` and non-`Error` throws, post-handoff deadline overrun)
 * - `reconcileReplacementTeardown` monotonic deadline checkpoints across token holders,
 *   `checkAndKillPgid` (including `pending-spawn` with `supervisorPgid` and no `supervisorPid`),
 *   supervisor/helper transitions, and `onBeforeRemoveRecord` durable handoff races
 * - Durable pending confirmation lifecycle (`pendingConfirmationsDir`, `pendingConfirmationPath`,
 *   `publishPendingTeardownConfirmation`, `listPendingTeardownConfirmations` including `ENOENT`,
 *   non-`ENOENT` directory/read errors, broken-symlink `ENOENT` mid-scan, non-JSON, malformed JSON,
 *   non-object/null/array, and per-field schema rejections, plus `removePendingTeardownConfirmation`)
 *
 * Strict safety: `node:child_process` and `process.kill` are completely intercepted before imports;
 * zero real OS processes, signals, or broad scans ever execute.
 */
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import {
  activeTeardownPath,
  launchTokenPath,
  listPendingTeardownConfirmations,
  parseActiveTeardownRecord,
  pendingConfirmationPath,
  pendingConfirmationsDir,
  posixFsTeardownOps,
  publishActiveTeardownRecord,
  publishPendingTeardownConfirmation,
  readActiveTeardownRecord,
  reconcileReplacementTeardown,
  removePendingTeardownConfirmation,
  teardownLiveAssistRun,
  type ActiveTeardownRecord,
  type PendingTeardownConfirmationRecord,
  type ProcessIdentityProbe,
  type TeardownPlatformOps,
  type TokenHolderProbe,
} from '../src/assist-teardown.ts'

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const forbid = (name: string) => (..._args: unknown[]): never => {
    throw new Error(`assist-teardown-races safety guard: unexpected child_process.${name}()`)
  }
  return {
    ...actual,
    spawn: forbid('spawn') as typeof actual.spawn,
    spawnSync: forbid('spawnSync') as typeof actual.spawnSync,
    exec: Object.assign(forbid('exec'), { __promisify__: forbid('exec.__promisify__') }) as typeof actual.exec,
    execSync: forbid('execSync') as typeof actual.execSync,
    execFile: Object.assign(forbid('execFile'), { __promisify__: forbid('execFile.__promisify__') }) as typeof actual.execFile,
    execFileSync: forbid('execFileSync') as typeof actual.execFileSync,
    fork: forbid('fork') as typeof actual.fork,
  }
})

/** Synthetic non-OS process IDs used strictly inside inert in-memory adapters. */
const SYNTH_SUP_PID = 2_000_020_101
const SYNTH_SUP_PGID = 2_000_020_100
const SYNTH_HELPER_PID = 2_000_020_201
const SYNTH_HELPER_PGID = 2_000_020_200
const SYNTH_HOLDER_A_PID = 2_000_020_301
const SYNTH_HOLDER_A_PGID = 2_000_020_300
const SYNTH_HOLDER_B_PID = 2_000_020_401
const SYNTH_HOLDER_B_PGID = 2_000_020_400
const START_SUP = 'Tue Dec 22 10:00:00 2026'
const START_HELPER = 'Tue Dec 22 10:00:01 2026'
const SUP_PATH = '/Applications/Octopus.app/Contents/Resources/resources/node'
const HELPER_PATH = '/Applications/Octopus.app/Contents/Helpers/octopus-assist-helper'

const cleanups: Array<() => Promise<unknown>> = []
let processKillSpy: MockInstance | undefined

async function makeTempDir(prefix = 'assist-td-rc-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function makePendingRecord(overrides: Partial<ActiveTeardownRecord> = {}): ActiveTeardownRecord {
  return {
    schemaVersion: 1,
    runId: 'run-td-1',
    phase: 'pending-spawn',
    createdAtMs: 1_000,
    canonicalLockPath: '/tmp/synthetic-app/agent-desktop.lock',
    legacyLockPaths: [],
    tokenPath: '/tmp/synthetic-app/assist-runs/run-td-1.token',
    tokenDev: '16',
    tokenInode: '5001',
    ...overrides,
  }
}

function makeHelperPublishedRecord(overrides: Partial<ActiveTeardownRecord> = {}): ActiveTeardownRecord {
  return {
    ...makePendingRecord(),
    phase: 'helper-published',
    supervisorPid: SYNTH_SUP_PID,
    supervisorPgid: SYNTH_SUP_PGID,
    supervisorStartTime: START_SUP,
    supervisorPath: SUP_PATH,
    helperPid: SYNTH_HELPER_PID,
    helperPgid: SYNTH_HELPER_PGID,
    helperStartTime: START_HELPER,
    helperPath: HELPER_PATH,
    ...overrides,
  }
}

function makeInMemoryOps(
  files: Map<string, string>,
  overrides: Partial<TeardownPlatformOps> = {},
): TeardownPlatformOps {
  let clock = 0
  return {
    async mkdir(): Promise<void> { /* in-memory */ },
    async writeTempAndFsync(path: string, content: string): Promise<void> { files.set(path, content) },
    async renameAtomic(from: string, to: string): Promise<void> {
      const content = files.get(from)
      if (content === undefined) throw new Error(`ENOENT: ${from}`)
      files.set(to, content)
      files.delete(from)
    },
    async fsyncDirectory(): Promise<void> { /* in-memory */ },
    async readFileUtf8(path: string): Promise<string | undefined> { return files.get(path) },
    async unlinkIfExists(path: string): Promise<void> { files.delete(path) },
    async statPath(): Promise<{ readonly dev: string; readonly ino: string } | undefined> { return undefined },
    probeProcessGroupAlive: () => false,
    inspectProcess: () => undefined,
    waitpidNoHang: () => 'echild',
    signalProcess: () => 'esrch',
    scanTokenHolders: async () => ({ complete: true, holders: [] }),
    probeSentinelEof: async () => true,
    probeFlockFree: async () => true,
    nowMs: () => clock,
    sleep: async (ms: number) => { clock += ms },
    ...overrides,
  }
}

beforeEach(() => {
  processKillSpy = vi.spyOn(process, 'kill').mockImplementation((pid, sig) => {
    throw new Error(`assist-teardown-races safety guard: unexpected process.kill(${String(pid)}, ${String(sig)})`)
  })
})

afterEach(async () => {
  try {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
    expect(processKillSpy).not.toHaveBeenCalled()
  } finally {
    processKillSpy?.mockRestore()
    processKillSpy = undefined
  }
})

describe('posixFsTeardownOps real temp-dir publication and pending owner linkage parsing', () => {
  it('publishes, stats, reads, and cleans up active-teardown.json on a private temp directory using posixFsTeardownOps', async () => {
    const appData = await makeTempDir()
    const recordPath = activeTeardownPath(appData)
    const tokenPath = launchTokenPath(appData, 'run-posix-1')
    const rec = makeHelperPublishedRecord({
      runId: 'run-posix-1',
      canonicalLockPath: join(appData, 'agent-desktop.lock'),
      tokenPath,
      boundSessionId: 'sess-bound-1',
      sessionId: 'sess-bound-1',
      startConfirmed: true,
    })

    await publishActiveTeardownRecord(recordPath, rec, posixFsTeardownOps)

    const st = await posixFsTeardownOps.statPath(recordPath)
    expect(st).toBeDefined()
    expect(Number(st!.ino)).toBeGreaterThan(0)

    const readBack = await readActiveTeardownRecord(recordPath, posixFsTeardownOps)
    expect(readBack).toEqual({ status: 'ok', record: rec })

    await posixFsTeardownOps.unlinkIfExists(recordPath)
    expect(await posixFsTeardownOps.statPath(recordPath)).toBeUndefined()
  })

  it('validates sessionId, boundSessionId, conflict mismatch, and startConfirmed strictly on parse and publish', async () => {
    const base = makePendingRecord()

    /* Valid combinations round-trip cleanly. */
    expect(parseActiveTeardownRecord(JSON.stringify({ ...base, sessionId: 'sess-a' }))?.sessionId).toBe('sess-a')
    expect(parseActiveTeardownRecord(JSON.stringify({ ...base, boundSessionId: 'sess-a' }))?.boundSessionId).toBe('sess-a')
    expect(parseActiveTeardownRecord(JSON.stringify({
      ...base,
      boundSessionId: 'sess-a',
      sessionId: 'sess-a',
      startConfirmed: false,
    }))).toMatchObject({
      boundSessionId: 'sess-a',
      sessionId: 'sess-a',
      startConfirmed: false,
    })
    expect(parseActiveTeardownRecord(JSON.stringify({ ...base, startConfirmed: true }))?.startConfirmed).toBe(true)

    /* Invalid sessionId, invalid boundSessionId, conflicting pair, and non-boolean startConfirmed MUST fail closed. */
    const invalidPayloads: Array<[string, Record<string, unknown>]> = [
      ['empty sessionId', { ...base, sessionId: '' }],
      ['whitespace sessionId', { ...base, sessionId: '   ' }],
      ['numeric sessionId', { ...base, sessionId: 42 }],
      ['empty boundSessionId', { ...base, boundSessionId: '' }],
      ['whitespace boundSessionId', { ...base, boundSessionId: '  ' }],
      ['numeric boundSessionId', { ...base, boundSessionId: 99 }],
      ['conflicting boundSessionId vs sessionId', { ...base, boundSessionId: 'sess-a', sessionId: 'sess-b' }],
      ['string startConfirmed', { ...base, startConfirmed: 'true' }],
      ['numeric startConfirmed', { ...base, startConfirmed: 1 }],
      ['null startConfirmed', { ...base, startConfirmed: null }],
    ]
    for (const [label, payload] of invalidPayloads) {
      expect(parseActiveTeardownRecord(JSON.stringify(payload)), label).toBeUndefined()
    }

    /* Disk read returns status: 'invalid' on conflicting identities, and publishActiveTeardownRecord refuses them. */
    const files = new Map<string, string>()
    const target = '/tmp/synthetic-app/assist-runs/active-teardown.json'
    files.set(target, JSON.stringify({ ...base, boundSessionId: 'sess-a', sessionId: 'sess-b' }))
    const ops = makeInMemoryOps(files)
    expect(await readActiveTeardownRecord(target, ops)).toMatchObject({ status: 'invalid' })

    const conflicting: ActiveTeardownRecord = { ...base, boundSessionId: 'sess-a', sessionId: 'sess-b' }
    await expect(publishActiveTeardownRecord(target, conflicting, ops)).rejects.toThrow(/refusing to publish incomplete/)
  })
})

describe('teardownLiveAssistRun deadline races, already-dead helperPgid, and durable handoff', () => {
  it('aborts sendChecked without signalling when deadline expires before or during inspectProcess, and skips dead helperPgid', async () => {
    const rec = makeHelperPublishedRecord()
    const target = '/tmp/synthetic-app/assist-runs/active-teardown.json'

    /* 1. Deadline already exceeded before inspectProcess in sendChecked -> zero inspectProcess and zero signals. */
    {
      const files = new Map([[target, JSON.stringify(rec)]])
      let clock = 0
      let inspectCalls = 0
      let signalCalls = 0
      const ops = makeInMemoryOps(files, {
        nowMs: () => clock,
        probeProcessGroupAlive: () => { clock = 200; return true },
        inspectProcess: () => { inspectCalls += 1; return undefined },
        signalProcess: () => { signalCalls += 1; return 'ok' },
      })
      const res = await teardownLiveAssistRun(target, rec, { deadlineMs: 100, shutdownGraceMs: 50 }, ops)
      expect(res.confirmed).toBe(false)
      expect(inspectCalls).toBe(0)
      expect(signalCalls).toBe(0)
    }

    /* 2. Deadline exceeded DURING inspectProcess in sendChecked -> zero signals even when identity matches. */
    {
      const files = new Map([[target, JSON.stringify(rec)]])
      let clock = 0
      let signalCalls = 0
      const ops = makeInMemoryOps(files, {
        nowMs: () => clock,
        probeProcessGroupAlive: () => true,
        inspectProcess: (pid): ProcessIdentityProbe => {
          clock = 200
          return {
            alive: true,
            pid,
            pgid: pid === SYNTH_HELPER_PID ? SYNTH_HELPER_PGID : SYNTH_SUP_PGID,
            startTime: pid === SYNTH_HELPER_PID ? START_HELPER : START_SUP,
            executablePath: pid === SYNTH_HELPER_PID ? HELPER_PATH : SUP_PATH,
            codeSignValid: true,
          }
        },
        signalProcess: () => { signalCalls += 1; return 'ok' },
      })
      const res = await teardownLiveAssistRun(target, rec, { deadlineMs: 100, shutdownGraceMs: 50 }, ops)
      expect(res.confirmed).toBe(false)
      expect(signalCalls).toBe(0)
    }

    /* 3. helperPgid already absent (ESRCH) before SIGTERM -> skips helper, signals only supervisor, then confirms. */
    {
      const files = new Map([
        [target, JSON.stringify(rec)],
        [rec.tokenPath, 'token'],
      ])
      let supAlive = true
      const ops = makeInMemoryOps(files, {
        probeProcessGroupAlive: pgid => (pgid === SYNTH_SUP_PGID ? supAlive : false),
        inspectProcess: (pid): ProcessIdentityProbe => ({
          alive: true,
          pid,
          pgid: SYNTH_SUP_PGID,
          startTime: START_SUP,
          executablePath: SUP_PATH,
          codeSignValid: true,
        }),
        signalProcess: (t, sig) => {
          expect(t).toBe(-SYNTH_SUP_PGID)
          expect(sig).toBe('SIGTERM')
          supAlive = false
          return 'ok'
        },
      })
      const res = await teardownLiveAssistRun(target, rec, { deadlineMs: 500, shutdownGraceMs: 100 }, ops)
      expect(res.confirmed).toBe(true)
      expect(res.removedRecord).toBe(true)
      expect(res.signalsSent).toEqual([{ target: -SYNTH_SUP_PGID, signal: 'SIGTERM' }])
    }
  })

  it('executes onBeforeRemoveRecord before artifact removal and fails closed on Error throw, non-Error throw, or post-handoff deadline overrun', async () => {
    const rec = makeHelperPublishedRecord()
    const target = '/tmp/synthetic-app/assist-runs/active-teardown.json'

    /* 1. Handoff succeeds within deadline and runs strictly BEFORE token/record unlink. */
    {
      const events: string[] = []
      const files = new Map([
        [target, JSON.stringify(rec)],
        [rec.tokenPath, 'token'],
      ])
      const ops = makeInMemoryOps(files, {
        unlinkIfExists: async (p) => { events.push(`unlink:${p}`); files.delete(p) },
      })
      const res = await teardownLiveAssistRun(target, rec, { deadlineMs: 500, shutdownGraceMs: 50 }, ops, {
        onBeforeRemoveRecord: async (r) => { events.push(`handoff:${r.runId}`) },
      })
      expect(res.confirmed).toBe(true)
      expect(res.removedRecord).toBe(true)
      expect(events).toEqual([
        `handoff:${rec.runId}`,
        `unlink:${rec.tokenPath}`,
        `unlink:${target}`,
      ])
    }

    /* 2. Handoff throwing Error or non-Error retains active-teardown.json and fails closed. */
    for (const [label, thrown, expectedSubstr] of [
      ['Error instance', new Error('disk full'), 'disk full'],
      ['non-Error string', 'plain-failure-string', 'plain-failure-string'],
    ] as const) {
      const files = new Map([
        [target, JSON.stringify(rec)],
        [rec.tokenPath, 'token'],
      ])
      const ops = makeInMemoryOps(files)
      const res = await teardownLiveAssistRun(target, rec, { deadlineMs: 500, shutdownGraceMs: 50 }, ops, {
        onBeforeRemoveRecord: async () => { throw thrown },
      })
      expect(res.confirmed, label).toBe(false)
      expect(res.removedRecord, label).toBe(false)
      expect(res.reason, label).toContain(expectedSubstr)
      expect(files.has(target), label).toBe(true)
      expect(files.has(rec.tokenPath), label).toBe(true)
    }

    /* 3. Handoff completing past monotonic deadline refuses to remove active-teardown.json. */
    {
      const files = new Map([
        [target, JSON.stringify(rec)],
        [rec.tokenPath, 'token'],
      ])
      let clock = 0
      const ops = makeInMemoryOps(files, { nowMs: () => clock })
      const res = await teardownLiveAssistRun(target, rec, { deadlineMs: 100, shutdownGraceMs: 50 }, ops, {
        onBeforeRemoveRecord: async () => { clock = 200 },
      })
      expect(res.confirmed).toBe(false)
      expect(res.removedRecord).toBe(false)
      expect(res.reason).toContain('monotonic deadline during durable handoff')
      expect(files.has(target)).toBe(true)
    }
  })
})

describe('reconcileReplacementTeardown deadline checkpoints, unidentified PGID, and durable handoff', () => {
  it('enforces monotonic deadline at every holder and checkAndKillPgid checkpoint without late signals', async () => {
    const target = '/tmp/synthetic-app/assist-runs/active-teardown.json'
    const rec = makeHelperPublishedRecord()

    const holderA: TokenHolderProbe = {
      pid: SYNTH_HOLDER_A_PID,
      pgid: SYNTH_HOLDER_A_PGID,
      startTime: START_SUP,
      executablePath: SUP_PATH,
      verifiedAssistBinary: true,
      holdsLeaseFd: true,
    }
    const holderB: TokenHolderProbe = {
      pid: SYNTH_HOLDER_B_PID,
      pgid: SYNTH_HOLDER_B_PGID,
      startTime: START_HELPER,
      executablePath: HELPER_PATH,
      verifiedAssistBinary: true,
      holdsLeaseFd: true,
    }
    function validProbe(pid: number, pgid: number, startTime: string, executablePath: string): ProcessIdentityProbe {
      return {
        alive: true,
        pid,
        pgid,
        startTime,
        executablePath,
        codeSignValid: true,
        holdsLeaseFd: true,
        holdsTokenFd: true,
      }
    }

    /* 1. Holder loop L744 + L754: signalling holder A overruns deadline -> holder B is never inspected or signalled. */
    {
      const files = new Map([[target, JSON.stringify(rec)]])
      let clock = 0
      const inspected: number[] = []
      const ops = makeInMemoryOps(files, {
        nowMs: () => clock,
        scanTokenHolders: async () => ({ complete: true, holders: [holderA, holderB] }),
        inspectProcess: (pid) => {
          inspected.push(pid)
          return validProbe(pid, SYNTH_HOLDER_A_PGID, START_SUP, SUP_PATH)
        },
        signalProcess: () => { clock = 200; return 'ok' },
      })
      const res = await reconcileReplacementTeardown(target, 50, ops)
      expect(res.confirmed).toBe(false)
      expect(inspected).toEqual([SYNTH_HOLDER_A_PID])
      expect(res.signalsSent).toEqual([{ target: -SYNTH_HOLDER_A_PGID, signal: 'SIGKILL' }])
    }

    /* 2. Holder loop L747 + L754: overrun during holder inspectProcess -> zero signals. */
    {
      const files = new Map([[target, JSON.stringify(rec)]])
      let clock = 0
      let signals = 0
      const ops = makeInMemoryOps(files, {
        nowMs: () => clock,
        scanTokenHolders: async () => ({ complete: true, holders: [holderA] }),
        inspectProcess: (pid) => { clock = 200; return validProbe(pid, SYNTH_HOLDER_A_PGID, START_SUP, SUP_PATH) },
        signalProcess: () => { signals += 1; return 'ok' },
      })
      const res = await reconcileReplacementTeardown(target, 50, ops)
      expect(res.confirmed).toBe(false)
      expect(signals).toBe(0)
    }

    /* 3. checkAndKillPgid L762 (entry overrun): clock advances past deadline right on checkAndKillPgid entry. */
    {
      const files = new Map([[target, JSON.stringify(rec)]])
      let nowReads = 0
      let probed = false
      const ops = makeInMemoryOps(files, {
        /* 1: deadline=50, 2: after read, 3: while loop, 4: after scan, 5: after holder loop, 6: checkAndKillPgid entry -> 200! */
        nowMs: () => { nowReads += 1; return nowReads >= 6 ? 200 : 0 },
        probeProcessGroupAlive: () => { probed = true; return true },
      })
      const res = await reconcileReplacementTeardown(target, 50, ops)
      expect(res.confirmed).toBe(false)
      expect(probed).toBe(false)
    }

    /* 4. checkAndKillPgid L764 + L784: overrun during isPgidAliveAndActive -> zero inspectProcess and skips helper check. */
    {
      const files = new Map([[target, JSON.stringify(rec)]])
      let clock = 0
      let inspectCalls = 0
      const ops = makeInMemoryOps(files, {
        nowMs: () => clock,
        probeProcessGroupAlive: () => { clock = 200; return true },
        inspectProcess: () => { inspectCalls += 1; return undefined },
      })
      const res = await reconcileReplacementTeardown(target, 50, ops)
      expect(res.confirmed).toBe(false)
      expect(inspectCalls).toBe(0)
    }

    /* 5. checkAndKillPgid L767 + L784: overrun during inspectProcess -> zero signalProcess. */
    {
      const files = new Map([[target, JSON.stringify(rec)]])
      let clock = 0
      let signals = 0
      const ops = makeInMemoryOps(files, {
        nowMs: () => clock,
        probeProcessGroupAlive: () => true,
        inspectProcess: (pid) => { clock = 200; return validProbe(pid, SYNTH_SUP_PGID, START_SUP, SUP_PATH) },
        signalProcess: () => { signals += 1; return 'ok' },
      })
      const res = await reconcileReplacementTeardown(target, 50, ops)
      expect(res.confirmed).toBe(false)
      expect(signals).toBe(0)
    }

    /* 6. checkAndKillPgid L774 + L784: overrun during signalProcess -> skips re-probe and breaks before helper check. */
    {
      const files = new Map([[target, JSON.stringify(rec)]])
      let clock = 0
      const probedPgids: number[] = []
      const ops = makeInMemoryOps(files, {
        nowMs: () => clock,
        probeProcessGroupAlive: (pgid) => { probedPgids.push(pgid); return true },
        inspectProcess: pid => validProbe(pid, SYNTH_SUP_PGID, START_SUP, SUP_PATH),
        signalProcess: () => { clock = 200; return 'ok' },
      })
      const res = await reconcileReplacementTeardown(target, 50, ops)
      expect(res.confirmed).toBe(false)
      expect(probedPgids).toEqual([SYNTH_SUP_PGID])
    }

    /* 7. L791: supervisor already dead, overrun during helperAlive checkAndKillPgid -> breaks before probeFlockFree. */
    {
      const files = new Map([[target, JSON.stringify(rec)]])
      let clock = 0
      let flockProbed = false
      const ops = makeInMemoryOps(files, {
        nowMs: () => clock,
        probeProcessGroupAlive: (pgid) => {
          if (pgid === SYNTH_HELPER_PGID) { clock = 200; return true }
          return false
        },
        probeFlockFree: async () => { flockProbed = true; return true },
      })
      const res = await reconcileReplacementTeardown(target, 50, ops)
      expect(res.confirmed).toBe(false)
      expect(flockProbed).toBe(false)
    }

    /* 8. L765 false arm: pending-spawn record carrying supervisorPgid WITHOUT supervisorPid keeps admission blocked without signalling! */
    {
      const pgidOnlyRec = makePendingRecord({ supervisorPgid: SYNTH_SUP_PGID })
      const files = new Map([[target, JSON.stringify(pgidOnlyRec)]])
      let clock = 0
      let inspectCalls = 0
      let signalCalls = 0
      const ops = makeInMemoryOps(files, {
        nowMs: () => clock,
        sleep: async (ms) => { clock += ms },
        probeProcessGroupAlive: pgid => pgid === SYNTH_SUP_PGID,
        inspectProcess: () => { inspectCalls += 1; return undefined },
        signalProcess: () => { signalCalls += 1; return 'ok' },
      })
      const res = await reconcileReplacementTeardown(target, 40, ops)
      expect(res.confirmed).toBe(false)
      expect(inspectCalls).toBe(0)
      expect(signalCalls).toBe(0)
    }
  })

  it('runs onBeforeRemoveRecord before replacement cleanup and fails closed on Error throw, non-Error throw, or post-handoff deadline overrun', async () => {
    const target = '/tmp/synthetic-app/assist-runs/active-teardown.json'
    const rec = makeHelperPublishedRecord()

    /* 1. Handoff succeeds within budget and runs before unlinking artifacts. */
    {
      const order: string[] = []
      const files = new Map([
        [target, JSON.stringify(rec)],
        [rec.tokenPath, 'token'],
      ])
      const ops = makeInMemoryOps(files, {
        unlinkIfExists: async (p) => { order.push(`unlink:${p}`); files.delete(p) },
      })
      const res = await reconcileReplacementTeardown(target, 100, ops, {
        onBeforeRemoveRecord: async (r) => { order.push(`handoff:${r.runId}`) },
      })
      expect(res.confirmed).toBe(true)
      expect(res.removedRecord).toBe(true)
      expect(order).toEqual([`handoff:${rec.runId}`, `unlink:${rec.tokenPath}`, `unlink:${target}`])
    }

    /* 2. Handoff throwing Error or non-Error retains record and fails closed. */
    for (const [label, thrown, substr] of [
      ['Error', new Error('sqlite unavailable'), 'sqlite unavailable'],
      ['non-Error', 'handoff-rejected-text', 'handoff-rejected-text'],
    ] as const) {
      const files = new Map([[target, JSON.stringify(rec)]])
      const ops = makeInMemoryOps(files)
      const res = await reconcileReplacementTeardown(target, 100, ops, {
        onBeforeRemoveRecord: async () => { throw thrown },
      })
      expect(res.confirmed, label).toBe(false)
      expect(res.removedRecord, label).toBe(false)
      expect(res.reason, label).toContain(substr)
      expect(files.has(target), label).toBe(true)
    }

    /* 3. Handoff completing past deadline breaks out without removing active-teardown.json. */
    {
      const files = new Map([[target, JSON.stringify(rec)]])
      let clock = 0
      const ops = makeInMemoryOps(files, { nowMs: () => clock })
      const res = await reconcileReplacementTeardown(target, 50, ops, {
        onBeforeRemoveRecord: async () => { clock = 200 },
      })
      expect(res.confirmed).toBe(false)
      expect(res.removedRecord).toBe(false)
      expect(files.has(target)).toBe(true)
    }
  })
})

describe('Pending teardown confirmation durable publication, listing, filtering, and removal', () => {
  it('sanitizes runId paths, publishes durably with default and custom ops, lists valid proofs, skips corrupt/vanished files, and handles errors', async () => {
    const appData = await makeTempDir()

    /* 1. Directory absent (ENOENT) returns empty list. */
    expect(await listPendingTeardownConfirmations(appData)).toEqual([])

    /* 2. Path sanitization replaces unsafe runId characters with underscores. */
    const dir = pendingConfirmationsDir(appData)
    expect(pendingConfirmationPath(appData, 'run/1:bad space')).toBe(join(dir, 'run_1_bad_space.json'))

    /* 3. Publish with default posixFsTeardownOps and verify round-trip listing + removal. */
    const proofA: PendingTeardownConfirmationRecord = {
      schemaVersion: 1,
      runId: 'run-proof-a',
      sessionId: 'sess-proof-a',
      physicalTeardownConfirmedAtMs: 12_345,
    }
    await publishPendingTeardownConfirmation(appData, proofA)
    const listedA = await listPendingTeardownConfirmations(appData)
    expect(listedA).toEqual([{ path: pendingConfirmationPath(appData, 'run-proof-a'), record: proofA }])

    /* 4. Publish with custom injected ops verifies 4-step durability sequence. */
    const steps: string[] = []
    await publishPendingTeardownConfirmation(
      appData,
      { schemaVersion: 1, runId: 'run-custom', sessionId: 'sess-custom', physicalTeardownConfirmedAtMs: 999 },
      {
        mkdir: async () => { steps.push('mkdir') },
        writeTempAndFsync: async () => { steps.push('writeTempAndFsync') },
        renameAtomic: async () => { steps.push('renameAtomic') },
        fsyncDirectory: async () => { steps.push('fsyncDirectory') },
      },
    )
    expect(steps).toEqual(['mkdir', 'writeTempAndFsync', 'renameAtomic', 'fsyncDirectory'])

    /* 5. Seed non-json, broken symlink (mid-scan ENOENT), malformed JSON, non-object/null/array, and invalid-schema JSONs. */
    await writeFile(join(dir, 'partial.tmp'), 'ignored')
    await symlink(join(dir, 'nonexistent-target.json'), join(dir, 'vanished.json'))
    await writeFile(join(dir, 'malformed.json'), '{not-valid-json')
    await writeFile(join(dir, 'null.json'), 'null')
    await writeFile(join(dir, 'primitive.json'), '"just-a-string"')
    await writeFile(join(dir, 'array.json'), '[]')
    await writeFile(join(dir, 'bad-ver.json'), JSON.stringify({ ...proofA, schemaVersion: 2 }))
    await writeFile(join(dir, 'bad-runid-type.json'), JSON.stringify({ ...proofA, runId: 123 }))
    await writeFile(join(dir, 'bad-runid-empty.json'), JSON.stringify({ ...proofA, runId: '' }))
    await writeFile(join(dir, 'bad-sid-type.json'), JSON.stringify({ ...proofA, sessionId: 456 }))
    await writeFile(join(dir, 'bad-sid-empty.json'), JSON.stringify({ ...proofA, sessionId: '' }))
    await writeFile(join(dir, 'bad-ts.json'), JSON.stringify({ ...proofA, physicalTeardownConfirmedAtMs: '123' }))

    const filtered = await listPendingTeardownConfirmations(appData)
    expect(filtered).toEqual([{ path: pendingConfirmationPath(appData, 'run-proof-a'), record: proofA }])

    /* 6. removePendingTeardownConfirmation with default ops deletes the proof file and fsyncs parent dir. */
    await removePendingTeardownConfirmation(listedA[0]!.path)
    expect(await listPendingTeardownConfirmations(appData)).toEqual([])

    /* 7. removePendingTeardownConfirmation tolerates ENOENT on parent fsyncDirectory and rethrows non-ENOENT errors. */
    const enoentErr = Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    await expect(removePendingTeardownConfirmation(join(dir, 'gone.json'), {
      unlinkIfExists: async () => {},
      fsyncDirectory: async () => { throw enoentErr },
    })).resolves.toBeUndefined()

    const eioErr = Object.assign(new Error('EIO'), { code: 'EIO' })
    await expect(removePendingTeardownConfirmation(join(dir, 'fail.json'), {
      unlinkIfExists: async () => {},
      fsyncDirectory: async () => { throw eioErr },
    })).rejects.toThrow('EIO')

    /* 8. Non-ENOENT readFile error (a directory named *.json -> EISDIR) rethrows from listPendingTeardownConfirmations. */
    await mkdir(join(dir, 'is-a-directory.json'))
    await expect(listPendingTeardownConfirmations(appData)).rejects.toThrow()

    /* 9. Non-ENOENT readdir error (pending-confirmations path is a regular file -> ENOTDIR) rethrows. */
    const brokenAppData = await makeTempDir()
    await mkdir(join(brokenAppData, 'assist-runs'), { recursive: true })
    await writeFile(pendingConfirmationsDir(brokenAppData), 'not-a-directory')
    await expect(listPendingTeardownConfirmations(brokenAppData)).rejects.toThrow()
  })
})

/**
 * Deterministic, cross-platform, 100% in-memory behavior coverage for the Darwin Host adapter
 * functions in `src/assist-host.ts` (lines 307–1012):
 * - `parseLsofDescriptorOutput` and `normalizeLsofDevice` strict `(dev, ino)` matching (zero filename fallback)
 * - `queryHostPgid`, `probeProcessGroupAlive`, `signalProcess`, and `waitpidNoHang`
 * - `inspectProcessDarwin`, `inspectPidOpenDescriptorsDarwin`, and `isVerifiedAssistBinaryDarwin`
 * - Default bounded async `runLsof` (args, warnings, fatal stderr, spawn error, timeout + SIGKILL, truncation, stderr cap)
 * - `scanTokenHolders` and `parseLsofMatchedPids` linked-path and unlinked/replaced `ENOENT` scans,
 *   including audit27 #3 fail-closed empty-zero status 0 and mixed incomplete descriptor rejection
 * - End-to-end `reconcileReplacementTeardown` with Darwin probes (deadline, proof-before-termination, ambiguous readers)
 * - `probeSentinelEof` (fail-closed default) and `probeFlockFree` (real temp-dir lease contention)
 * - `findVerifiedDarwinTauriAncestor`, `verifyDarwinCarrierAncestry`, and `createDarwinAxCarrierLivenessChannel`
 *   (multi-hop ancestry, team verification, single-flight polling, malformed/late replies, recycle close, stdin close, dispose)
 *
 * Strict safety: `node:child_process` and `process.kill` are completely intercepted in memory;
 * zero real `ps`, `lsof`, `stat`, `codesign`, AX, helper, or OS signals ever execute.
 */
import type { ChildProcess, SpawnOptions, SpawnSyncOptions, SpawnSyncReturns } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import {
  canonicalizeComparableDarwinPath,
  createDarwinAxCarrierLivenessChannel,
  createDarwinTeardownPlatformOps,
  deriveSealedAppBundlePaths,
  findVerifiedDarwinTauriAncestor,
  parseLsofDescriptorOutput,
  verifyDarwinCarrierAncestry,
  type SealedAssistBundlePaths,
} from '../src/assist-host.ts'
import {
  activeTeardownPath,
  createRunTokenFile,
  launchTokenPath,
  posixFsTeardownOps,
  reconcileReplacementTeardown,
  type ActiveTeardownRecord,
} from '../src/assist-teardown.ts'
import { acquireDesktopLease } from '../src/lease.ts'

interface RecordedSyncCall {
  readonly command: string
  readonly args: readonly string[]
  readonly options: SpawnSyncOptions | undefined
}

interface RecordedSpawnCall {
  readonly command: string
  readonly args: readonly string[]
  readonly options: SpawnOptions | undefined
  readonly child: FakeChildHandle
}

interface FakeChildHandle {
  readonly proc: ChildProcess
  readonly stdout: PassThrough
  readonly stderr: PassThrough
  readonly killSignals: string[]
  emitExit(code: number | null): void
  emitClose(code: number | null): void
  emitError(err: Error): void
}

interface FakeSyncReply {
  readonly status: number | null
  readonly stdout: string | Buffer | null
  readonly stderr: string | Buffer | null
  readonly error?: Error
  readonly signal?: NodeJS.Signals | null
}

type SyncHandlerFn = (
  command: string,
  args: readonly string[],
  options?: SpawnSyncOptions,
) => FakeSyncReply

type SpawnHandlerFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions | undefined,
  child: FakeChildHandle,
) => void

const osMock = vi.hoisted(() => ({
  syncCalls: [] as RecordedSyncCall[],
  spawnCalls: [] as RecordedSpawnCall[],
  syncHandler: undefined as SyncHandlerFn | undefined,
  spawnHandler: undefined as SpawnHandlerFn | undefined,
  throwOnChildKill: false,
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const forbid = (name: string) => (..._args: unknown[]): never => {
    throw new Error(`assist-host-darwin-adapters safety guard: unexpected child_process.${name}()`)
  }
  const makeFakeChild = (): FakeChildHandle => {
    const proc = new actual.ChildProcess()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const killSignals: string[] = []
    proc.stdout = stdout
    proc.stderr = stderr
    proc.kill = (signal?: NodeJS.Signals | number) => {
      killSignals.push(String(signal ?? 'SIGTERM'))
      if (osMock.throwOnChildKill) {
        throw new Error('ESRCH: simulated already exited')
      }
      return true
    }
    return {
      proc,
      stdout,
      stderr,
      killSignals,
      emitExit(code: number | null): void {
        proc.emit('exit', code, null)
      },
      emitClose(code: number | null): void {
        proc.emit('close', code, null)
      },
      emitError(err: Error): void {
        proc.emit('error', err)
      },
    }
  }

  return {
    ...actual,
    spawnSync: ((command: string, args?: readonly string[], options?: SpawnSyncOptions): SpawnSyncReturns<string> => {
      const argList = args === undefined ? [] : [...args]
      osMock.syncCalls.push({ command, args: argList, options })
      if (osMock.syncHandler === undefined) {
        throw new Error(`assist-host-darwin-adapters safety guard: unmocked spawnSync(${command} ${argList.join(' ')})`)
      }
      const reply = osMock.syncHandler(command, argList, options)
      return {
        pid: 0,
        output: [null, typeof reply.stdout === 'string' ? reply.stdout : '', typeof reply.stderr === 'string' ? reply.stderr : ''],
        stdout: reply.stdout as string,
        stderr: reply.stderr as string,
        status: reply.status,
        signal: reply.signal ?? null,
        ...(reply.error === undefined ? {} : { error: reply.error }),
      }
    }) as typeof actual.spawnSync,
    spawn: ((command: string, args?: readonly string[], options?: SpawnOptions): ChildProcess => {
      const argList = args === undefined ? [] : [...args]
      const child = makeFakeChild()
      osMock.spawnCalls.push({ command, args: argList, options, child })
      if (osMock.spawnHandler === undefined) {
        throw new Error(`assist-host-darwin-adapters safety guard: unmocked spawn(${command} ${argList.join(' ')})`)
      }
      osMock.spawnHandler(command, argList, options, child)
      return child.proc
    }) as typeof actual.spawn,
    exec: Object.assign(forbid('exec'), { __promisify__: forbid('exec.__promisify__') }) as typeof actual.exec,
    execSync: forbid('execSync') as typeof actual.execSync,
    execFile: Object.assign(forbid('execFile'), { __promisify__: forbid('execFile.__promisify__') }) as typeof actual.execFile,
    execFileSync: forbid('execFileSync') as typeof actual.execFileSync,
    fork: forbid('fork') as typeof actual.fork,
  }
})

/** Synthetic non-OS PIDs and PGIDs used strictly inside in-memory mocks. */
const SYNTH_HOST_PGID = 2_000_010_001
const SYNTH_TARGET_PID = 2_000_010_101
const SYNTH_TARGET_PGID = 2_000_010_100
const SYNTH_SECOND_PID = 2_000_010_202
const SYNTH_TAURI_PID = 2_000_010_303
const SYNTH_MID_PID = 2_000_010_302
const SYNTH_PARENT_PID = 2_000_010_301
const SAMPLE_START = 'Tue Dec 22 10:00:00 2026'
const SAMPLE_START_RECYCLED = 'Tue Dec 22 10:05:00 2026'

const cleanups: Array<() => Promise<unknown>> = []
const propRestores: Array<() => void> = []
let processKillSpy: MockInstance | undefined
const recordedKills: Array<{ readonly target: number; readonly signal: string | number | undefined }> = []
let killBehavior: ((target: number, signal?: string | number) => true) | undefined

function overrideProcessProp<K extends 'platform' | 'ppid' | 'getuid'>(
  key: K,
  value: NodeJS.Process[K] | undefined,
): void {
  const original = Object.getOwnPropertyDescriptor(process, key)
  Object.defineProperty(process, key, {
    value,
    configurable: true,
    writable: true,
    enumerable: original?.enumerable ?? true,
  })
  propRestores.push(() => {
    if (original !== undefined) {
      Object.defineProperty(process, key, original)
    } else {
      Reflect.deleteProperty(process, key)
    }
  })
}

async function makeTempDir(prefix = 'assist-darwin-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function makeSealedPaths(rootDir: string): SealedAssistBundlePaths {
  const appRoot = join(rootDir, 'OctopusTest.app')
  const nodePath = join(appRoot, 'Contents/Resources/resources/node')
  const derived = deriveSealedAppBundlePaths(nodePath)
  if (derived === undefined) {
    throw new Error(`failed to derive sealed paths for ${nodePath}`)
  }
  return derived
}

function okSync(stdout: string, stderr = ''): FakeSyncReply {
  return { status: 0, stdout, stderr }
}

beforeEach(() => {
  osMock.syncCalls.length = 0
  osMock.spawnCalls.length = 0
  osMock.syncHandler = undefined
  osMock.spawnHandler = undefined
  osMock.throwOnChildKill = false
  recordedKills.length = 0
  killBehavior = undefined
  processKillSpy = vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {
    recordedKills.push({ target: pid, signal })
    if (killBehavior === undefined) {
      throw new Error(`assist-host-darwin-adapters safety guard: unexpected process.kill(${String(pid)}, ${String(signal)})`)
    }
    return killBehavior(pid, signal)
  })
})

afterEach(async () => {
  try {
    vi.useRealTimers()
    while (propRestores.length > 0) {
      propRestores.pop()!()
    }
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  } finally {
    processKillSpy?.mockRestore()
    processKillSpy = undefined
  }
})

describe('Darwin lsof descriptor and device parsing', () => {
  it('matches exact hex and decimal (device, inode) pairs and rejects filename-only or malformed descriptors', () => {
    /* Hex + decimal exact matches across separate descriptors. */
    const both = parseLsofDescriptorOutput(
      [
        'p1234',
        'f3',
        'D0x10',
        'i500',
        'n/tmp/agent-desktop.lock',
        'f4',
        'D32',
        'i600',
        'n/tmp/run.token',
        'f5',
        'D0X1A',
        'i700',
      ].join('\n'),
      '16',
      '500',
      '32',
      '600',
    )
    expect(both).toEqual({ holdsLeaseFd: true, holdsTokenFd: true, inconclusive: false })

    /* Filename-only match with wrong inode MUST NEVER fall back to filename matching. */
    const wrongInode = parseLsofDescriptorOutput(
      'f3\nD0x10\ni999\nn/tmp/agent-desktop.lock\n',
      '16',
      '500',
      '32',
      '600',
    )
    expect(wrongInode).toEqual({ holdsLeaseFd: false, holdsTokenFd: false, inconclusive: false })

    /* Matching inode on a different device is a clean non-match (not inconclusive). */
    const otherDevice = parseLsofDescriptorOutput(
      'f3\nD0x20\ni500\nf4\nD0x99\ni600\n',
      '16',
      '500',
      '32',
      '600',
    )
    expect(otherDevice).toEqual({ holdsLeaseFd: false, holdsTokenFd: false, inconclusive: false })

    /* Missing device, empty device, malformed device, or missing expected dev on inode match MUST set inconclusive. */
    for (const [label, out, lockDev, lockIno, tokDev, tokIno] of [
      ['missing token dev field', 'f4\ni600\n', '16', '500', '32', '600'],
      ['empty token dev field', 'f4\nD   \ni600\n', '16', '500', '32', '600'],
      ['malformed hex token dev', 'f4\nD0xzz\ni600\n', '16', '500', '32', '600'],
      ['negative token dev', 'f4\nD-10\ni600\n', '16', '500', '32', '600'],
      ['undefined expected tokenDev', 'f4\nD32\ni600\n', '16', '500', undefined, '600'],
      ['missing lock dev field', 'f3\ni500\n', '16', '500', '32', '600'],
      ['malformed lock dev field', 'f3\nDbad\ni500\n', '16', '500', '32', '600'],
      ['undefined expected lockDev', 'f3\nD0x10\ni500\n', undefined, '500', '32', '600'],
    ] as const) {
      const res = parseLsofDescriptorOutput(out, lockDev, lockIno, tokDev, tokIno)
      expect(res.inconclusive, label).toBe(true)
    }
  })
})

describe('Darwin Host PGID resolution, process-group probes, signals, and waitpidNoHang', () => {
  it('resolves and caches Host PGID safely across ps success, errors, non-string stdout, throws, and win32', () => {
    /* 1. Valid distinct hostPgid from /bin/ps is cached across repeated calls. */
    osMock.syncHandler = (cmd, args) => {
      expect(cmd).toBe('/bin/ps')
      expect(args).toEqual(['-o', 'pgid=', '-p', String(process.pid)])
      return okSync(`  ${String(SYNTH_HOST_PGID)}\n`)
    }
    killBehavior = () => true
    const ops = createDarwinTeardownPlatformOps()
    expect(ops.probeProcessGroupAlive(SYNTH_HOST_PGID)).toBe(false)
    expect(ops.signalProcess(-SYNTH_HOST_PGID, 'SIGTERM')).toBe('esrch')
    expect(osMock.syncCalls).toHaveLength(1)
    expect(recordedKills).toEqual([])

    /* 2. Win32 platform skips /bin/ps and protects process.pid as hostPgid. */
    osMock.syncCalls.length = 0
    overrideProcessProp('platform', 'win32')
    const winOps = createDarwinTeardownPlatformOps()
    expect(winOps.probeProcessGroupAlive(process.pid)).toBe(false)
    expect(winOps.signalProcess(-process.pid, 'SIGKILL')).toBe('esrch')
    expect(osMock.syncCalls).toHaveLength(0)
    expect(recordedKills).toEqual([])
    propRestores.pop()!()

    /* 3. ps error, non-string stdout, non-positive/NaN stdout, and thrown spawnSync all fall back to process.pid. */
    const fallbackReplies: Array<() => FakeSyncReply> = [
      () => ({ status: null, stdout: null, stderr: null, error: new Error('ENOENT') }),
      () => ({ status: 0, stdout: Buffer.from('999'), stderr: '' }),
      () => okSync('0\n'),
      () => okSync('-7\n'),
      () => okSync('not-a-pgid\n'),
      () => { throw new Error('ps crashed') },
    ]
    for (const factory of fallbackReplies) {
      osMock.syncHandler = factory
      const fallbackOps = createDarwinTeardownPlatformOps()
      expect(fallbackOps.probeProcessGroupAlive(process.pid)).toBe(false)
      expect(fallbackOps.signalProcess(-process.pid, 'SIGSTOP')).toBe('esrch')
    }
    expect(recordedKills).toEqual([])
  })

  it('guards invalid/self targets and forwards valid synthetic targets cleanly in probeProcessGroupAlive and signalProcess', () => {
    osMock.syncHandler = () => okSync(`${String(SYNTH_HOST_PGID)}\n`)
    const ops = createDarwinTeardownPlatformOps()

    /* Invalid PGIDs and reserved signal targets NEVER invoke process.kill. */
    for (const badPgid of [0, -5, 1, 1.5, Number.NaN, SYNTH_HOST_PGID]) {
      expect(ops.probeProcessGroupAlive(badPgid)).toBe(false)
    }
    for (const badTarget of [process.pid, -SYNTH_HOST_PGID, 0, -1, 1]) {
      expect(ops.signalProcess(badTarget, 'SIGTERM')).toBe('esrch')
    }
    expect(recordedKills).toEqual([])

    /* Valid synthetic PGID probe: alive then ESRCH. */
    killBehavior = () => true
    expect(ops.probeProcessGroupAlive(SYNTH_TARGET_PGID)).toBe(true)
    killBehavior = () => { throw new Error('ESRCH') }
    expect(ops.probeProcessGroupAlive(SYNTH_TARGET_PGID)).toBe(false)

    /* Valid synthetic signal delivery: ok then ESRCH. */
    killBehavior = () => true
    expect(ops.signalProcess(SYNTH_TARGET_PID, 'SIGSTOP')).toBe('ok')
    expect(ops.signalProcess(-SYNTH_TARGET_PGID, 'SIGKILL')).toBe('ok')
    killBehavior = () => { throw new Error('ESRCH') }
    expect(ops.signalProcess(-SYNTH_TARGET_PGID, 'SIGTERM')).toBe('esrch')

    expect(recordedKills).toEqual([
      { target: -SYNTH_TARGET_PGID, signal: 0 },
      { target: -SYNTH_TARGET_PGID, signal: 0 },
      { target: SYNTH_TARGET_PID, signal: 'SIGSTOP' },
      { target: -SYNTH_TARGET_PGID, signal: 'SIGKILL' },
      { target: -SYNTH_TARGET_PGID, signal: 'SIGTERM' },
    ])
  })

  it('classifies waitpidNoHang states across invalid PIDs, ps errors, zombies, stopped, and running processes', () => {
    const ops = createDarwinTeardownPlatformOps({ lsofTimeoutMs: 10 })

    /* Non-positive / non-integer PIDs return echild with zero /bin/ps calls. */
    for (const badPid of [0, -1, 2.5, Number.NaN]) {
      expect(ops.waitpidNoHang(badPid)).toBe('echild')
    }
    expect(osMock.syncCalls).toHaveLength(0)

    const cases: Array<[string, FakeSyncReply, 'running' | 'stopped' | 'exited' | 'echild']> = [
      ['ps error', { status: null, stdout: null, stderr: null, error: new Error('ETIMEDOUT') }, 'echild'],
      ['non-zero status', { status: 1, stdout: '', stderr: '' }, 'echild'],
      ['non-string stdout', { status: 0, stdout: Buffer.from('S'), stderr: '' }, 'echild'],
      ['empty stdout', okSync('   \n'), 'echild'],
      ['zombie Z+', okSync('Z+\n'), 'exited'],
      ['stopped T+', okSync('T+\n'), 'stopped'],
      ['stopped TX', okSync('TX\n'), 'stopped'],
      ['running Ss', okSync('Ss\n'), 'running'],
      ['running R+', okSync('R+\n'), 'running'],
    ]
    for (const [label, reply, expected] of cases) {
      osMock.syncHandler = () => reply
      expect(ops.waitpidNoHang(SYNTH_TARGET_PID), label).toBe(expected)
    }
    /* Timeout is clamped to >= 50 ms. */
    expect(osMock.syncCalls[0]?.options?.timeout).toBe(50)
  })
})

describe('Darwin process identity and open descriptor inspection', () => {
  it('parses ps + codesign + stat + lsof for inspectProcessDarwin and fails closed on incomplete evidence', async () => {
    const dir = await makeTempDir()
    const lockPath = join(dir, 'agent-desktop.lock')
    await writeFile(lockPath, '')
    const exeWithSpaces = join(dir, 'My Octopus.app/Contents/Resources/resources/node')

    /* 1. Invalid PIDs return undefined with zero OS calls. */
    const baseOps = createDarwinTeardownPlatformOps({ canonicalLockPath: lockPath, lsofTimeoutMs: 25 })
    for (const badPid of [0, -4, 3.14]) {
      expect(baseOps.inspectProcess(badPid)).toBeUndefined()
    }
    expect(osMock.syncCalls).toHaveLength(0)

    /* 2. ps failure, non-zero, non-string stdout, empty output, bad lstart, mismatched PID, and non-positive PGID return undefined. */
    for (const badPs of [
      { status: null, stdout: null, stderr: null, error: new Error('EAGAIN') },
      { status: 1, stdout: '', stderr: '' },
      { status: 0, stdout: Buffer.from('binary-ps'), stderr: '' },
      okSync('   \n'),
      okSync('malformed ps line without lstart\n'),
      okSync(`${String(SYNTH_TARGET_PID + 1)} ${String(SYNTH_TARGET_PGID)} ${SAMPLE_START} ${exeWithSpaces}\n`),
      okSync(`${String(SYNTH_TARGET_PID)} 0 ${SAMPLE_START} ${exeWithSpaces}\n`),
    ]) {
      osMock.syncHandler = () => badPs
      expect(baseOps.inspectProcess(SYNTH_TARGET_PID)).toBeUndefined()
    }

    /* 3. Without lock/token options, inspects ps + codesign only, rejects status=0 with error, and omits FD flags. */
    const bareOps = createDarwinTeardownPlatformOps()
    osMock.syncHandler = (cmd) => {
      if (cmd === '/bin/ps') return okSync(`${String(SYNTH_TARGET_PID)} ${String(SYNTH_TARGET_PGID)} ${SAMPLE_START} ${exeWithSpaces}\n`)
      if (cmd === '/usr/bin/codesign') return { status: 0, stdout: '', stderr: '', error: new Error('verify failed') }
      throw new Error(`unexpected ${cmd}`)
    }
    const bareInfo = bareOps.inspectProcess(SYNTH_TARGET_PID)
    expect(bareInfo).toEqual({
      alive: true,
      pid: SYNTH_TARGET_PID,
      pgid: SYNTH_TARGET_PGID,
      startTime: SAMPLE_START,
      executablePath: exeWithSpaces,
      codeSignValid: false,
    })
    expect('holdsLeaseFd' in bareInfo!).toBe(false)
    expect('holdsTokenFd' in bareInfo!).toBe(false)

    /* 4. With lock + token options: exact stat + lsof match with warning-only stderr succeeds. */
    osMock.syncHandler = (cmd, args) => {
      if (cmd === '/bin/ps') return okSync(`${String(SYNTH_TARGET_PID)} ${String(SYNTH_TARGET_PGID)} ${SAMPLE_START} ${exeWithSpaces}\n`)
      if (cmd === '/usr/bin/codesign') return okSync('')
      if (cmd === '/usr/bin/stat') {
        expect(args).toEqual(['-f', '%d %i', lockPath])
        return okSync('0x10 7001\n')
      }
      if (cmd === '/usr/sbin/lsof') {
        return okSync(
          'f3\nD0x10\ni7001\nf4\nD32\ni8002\n',
          'lsof: WARNING: can\'t stat() devfs file system\n',
        )
      }
      throw new Error(`unexpected ${cmd}`)
    }
    expect(baseOps.inspectProcess(SYNTH_TARGET_PID, { tokenDev: '32', tokenInode: '8002' })).toEqual({
      alive: true,
      pid: SYNTH_TARGET_PID,
      pgid: SYNTH_TARGET_PGID,
      startTime: SAMPLE_START,
      executablePath: exeWithSpaces,
      codeSignValid: true,
      holdsLeaseFd: true,
      holdsTokenFd: true,
    })

    /* 5. Fatal lsof stderr, non-zero lsof status, lsof error, or inconclusive descriptor fail closed on BOTH flags. */
    for (const badLsof of [
      { status: null, stdout: null, stderr: null, error: new Error('ETIMEDOUT') },
      { status: 1, stdout: '', stderr: '' },
      okSync('f3\nD0x10\ni7001\nf4\nD32\ni8002\n', 'lsof: status error on /private/var\n'),
      okSync('f3\nDbad\ni7001\nf4\nD32\ni8002\n'),
    ]) {
      osMock.syncHandler = (cmd) => {
        if (cmd === '/bin/ps') return okSync(`${String(SYNTH_TARGET_PID)} ${String(SYNTH_TARGET_PGID)} ${SAMPLE_START} ${exeWithSpaces}\n`)
        if (cmd === '/usr/bin/codesign') return okSync('')
        if (cmd === '/usr/bin/stat') return okSync('16 7001\n')
        if (cmd === '/usr/sbin/lsof') return badLsof
        throw new Error(`unexpected ${cmd}`)
      }
      const res = baseOps.inspectProcess(SYNTH_TARGET_PID, { tokenDev: '32', tokenInode: '8002' })
      expect(res?.holdsLeaseFd).toBe(false)
      expect(res?.holdsTokenFd).toBe(false)
    }

    /* 6. stat non-zero / wrong parts / missing lock file keep holdsLeaseFd false while token check still works. */
    for (const badStat of [
      { status: 1, stdout: '', stderr: 'no such file' },
      okSync('only-one-token\n'),
      okSync('   \n'),
    ]) {
      osMock.syncHandler = (cmd) => {
        if (cmd === '/bin/ps') return okSync(`${String(SYNTH_TARGET_PID)} ${String(SYNTH_TARGET_PGID)} ${SAMPLE_START} ${exeWithSpaces}\n`)
        if (cmd === '/usr/bin/codesign') return okSync('')
        if (cmd === '/usr/bin/stat') return badStat
        if (cmd === '/usr/sbin/lsof') return okSync('f4\nD32\ni8002\n')
        throw new Error(`unexpected ${cmd}`)
      }
      const res = baseOps.inspectProcess(SYNTH_TARGET_PID, { tokenDev: '32', tokenInode: '8002' })
      expect(res?.holdsLeaseFd).toBe(false)
      expect(res?.holdsTokenFd).toBe(true)
    }

    /* 7. Only expectedToken (no canonicalLockPath) sets holdsTokenFd and omits holdsLeaseFd; missing lock path skips stat. */
    const missingLockOps = createDarwinTeardownPlatformOps({ canonicalLockPath: join(dir, 'absent.lock') })
    osMock.syncHandler = (cmd) => {
      if (cmd === '/bin/ps') return okSync(`${String(SYNTH_TARGET_PID)} ${String(SYNTH_TARGET_PGID)} ${SAMPLE_START} ${exeWithSpaces}\n`)
      if (cmd === '/usr/bin/codesign') return okSync('')
      if (cmd === '/usr/sbin/lsof') return okSync('f4\nD32\ni8002\n')
      throw new Error(`unexpected ${cmd}`)
    }
    const missingLockRes = missingLockOps.inspectProcess(SYNTH_TARGET_PID)
    expect(missingLockRes?.holdsLeaseFd).toBe(false)
    expect('holdsTokenFd' in missingLockRes!).toBe(false)

    const tokenOnlyRes = bareOps.inspectProcess(SYNTH_TARGET_PID, { tokenDev: '32', tokenInode: '8002' })
    expect(tokenOnlyRes?.holdsTokenFd).toBe(true)
    expect('holdsLeaseFd' in tokenOnlyRes!).toBe(false)

    /* 8. Injected inspectProcess delegates cleanly without calling spawnSync. */
    osMock.syncCalls.length = 0
    const customSpy = vi.fn(() => undefined)
    const injectedOps = createDarwinTeardownPlatformOps({ inspectProcess: customSpy })
    expect(injectedOps.inspectProcess(SYNTH_TARGET_PID, { tokenDev: '1', tokenInode: '2' })).toBeUndefined()
    expect(customSpy).toHaveBeenCalledWith(SYNTH_TARGET_PID, { tokenDev: '1', tokenInode: '2' })
    expect(osMock.syncCalls).toHaveLength(0)
  })
})

describe('Darwin default async runLsof, scanTokenHolders, audit27 #3 completeness, and binary verification', () => {
  it('exercises default async runLsof for clean absence, spawn error, timeout with SIGKILL, stdout truncation, and stderr cap', async () => {
    const dir = await makeTempDir()
    const tokenPath = launchTokenPath(dir, 'run-async-lsof')
    const tok = await createRunTokenFile(tokenPath)
    cleanups.push(() => tok.close())

    /* 1. Clean exit 1 + empty stdout + warning stderr -> complete: true, holders: []. */
    osMock.spawnHandler = (cmd, args, _opts, child) => {
      expect(cmd).toBe('/usr/sbin/lsof')
      expect(args).toEqual(['-n', '-P', '-l', '-F', 'pDni', '--', tokenPath])
      queueMicrotask(() => {
        child.stderr.write('lsof: WARNING: ignored warning\n')
        child.emitClose(1)
      })
    }
    const ops = createDarwinTeardownPlatformOps({ lsofTimeoutMs: 60 })
    expect(await ops.scanTokenHolders(tokenPath, tok.dev, tok.ino)).toEqual({ complete: true, holders: [] })

    /* 2. Spawn error event -> complete: false. */
    osMock.spawnHandler = (_cmd, _args, _opts, child) => {
      queueMicrotask(() => { child.emitError(new Error('ENOENT')) })
    }
    expect(await ops.scanTokenHolders(tokenPath, tok.dev, tok.ino)).toEqual({ complete: false, holders: [] })

    /* 3. Timeout kills fake child with SIGKILL (even if kill throws), destroys streams, and ignores late close. */
    vi.useFakeTimers()
    osMock.throwOnChildKill = true
    let timedOutChild: FakeChildHandle | undefined
    let resolveSpawned: (() => void) | undefined
    const spawned = new Promise<void>((r) => { resolveSpawned = r })
    osMock.spawnHandler = (_cmd, _args, _opts, child) => {
      timedOutChild = child
      resolveSpawned?.()
      /* Never emit close before timeout. */
    }
    const pendingTimeout = ops.scanTokenHolders(tokenPath, tok.dev, tok.ino)
    await spawned
    await vi.advanceTimersByTimeAsync(100)
    expect(await pendingTimeout).toEqual({ complete: false, holders: [] })
    expect(timedOutChild?.killSignals).toEqual(['SIGKILL'])
    expect(timedOutChild?.stdout.destroyed).toBe(true)
    expect(timedOutChild?.stderr.destroyed).toBe(true)
    /* Late close/error after settlement must be a harmless no-op. */
    timedOutChild?.emitClose(0)
    timedOutChild?.emitError(new Error('late error'))
    osMock.throwOnChildKill = false
    vi.useRealTimers()

    /* 4. Stdout >= 16 MiB (with subsequent extra chunk) triggers truncation -> complete: false; stderr > 256 KiB stops appending safely. */
    const eightMiB = 'x'.repeat(8 * 1024 * 1024)
    const bigWarn = `lsof: WARNING: ${'w'.repeat(160 * 1024)}\n`
    osMock.spawnHandler = (_cmd, _args, _opts, child) => {
      queueMicrotask(() => {
        child.stderr.write(bigWarn)
        child.stderr.write(bigWarn)
        child.stderr.write(bigWarn)
        child.stdout.write(eightMiB)
        child.stdout.write(eightMiB)
        child.stdout.write('overflow-after-cap')
        child.emitClose(0)
      })
    }
    expect(await ops.scanTokenHolders(tokenPath, tok.dev, tok.ino)).toEqual({ complete: false, holders: [] })
  })

  it('rejects every incomplete linked-path lsof observation (audit27 #3 empty-zero, mixed, missing-f, bad-pid, bad-dev/ino)', async () => {
    const dir = await makeTempDir()
    const tokenPath = launchTokenPath(dir, 'run-audit27-3')
    const tok = await createRunTokenFile(tokenPath)
    cleanups.push(() => tok.close())
    const hexDev = `0x${BigInt(tok.dev).toString(16)}`

    type LsofReply = {
      ok: boolean
      timedOut: boolean
      truncated?: boolean
      status: number | null
      stdout: string
      stderr: string
    }
    const failClosedCases: Array<[string, LsofReply]> = [
      ['not ok', { ok: false, timedOut: false, status: 0, stdout: '', stderr: '' }],
      ['timed out', { ok: true, timedOut: true, status: 0, stdout: '', stderr: '' }],
      ['truncated', { ok: true, timedOut: false, truncated: true, status: 0, stdout: '', stderr: '' }],
      ['null status', { ok: true, timedOut: false, status: null, stdout: '', stderr: '' }],
      ['fatal stderr', { ok: true, timedOut: false, status: 0, stdout: `p${String(SYNTH_TARGET_PID)}\nf4\nD${hexDev}\ni${tok.ino}\n`, stderr: 'lsof: permission denied\n' }],
      ['status 1 with non-empty stdout', { ok: true, timedOut: false, status: 1, stdout: `p${String(SYNTH_TARGET_PID)}\n`, stderr: '' }],
      ['status 2', { ok: true, timedOut: false, status: 2, stdout: '', stderr: '' }],
      ['audit27 #3 empty-zero status 0', { ok: true, timedOut: false, status: 0, stdout: '', stderr: '' }],
      ['audit27 #3 whitespace-zero status 0', { ok: true, timedOut: false, status: 0, stdout: '  \n\n', stderr: '' }],
      ['audit27 #3 mixed valid + incomplete descriptor', { ok: true, timedOut: false, status: 0, stdout: `p${String(SYNTH_TARGET_PID)}\nf4\nD${hexDev}\ni${tok.ino}\np${String(SYNTH_SECOND_PID)}\nf2\nn${tokenPath}\n`, stderr: '' }],
      ['audit27 #3 second fd missing inode on same pid', { ok: true, timedOut: false, status: 0, stdout: `p${String(SYNTH_TARGET_PID)}\nf4\nD${hexDev}\ni${tok.ino}\nf5\nD${hexDev}\n`, stderr: '' }],
      ['pid with no f line at EOF', { ok: true, timedOut: false, status: 0, stdout: `p${String(SYNTH_TARGET_PID)}\n`, stderr: '' }],
      ['first pid with no f line before second pid', { ok: true, timedOut: false, status: 0, stdout: `p${String(SYNTH_TARGET_PID)}\np${String(SYNTH_SECOND_PID)}\nf4\nD${hexDev}\ni${tok.ino}\n`, stderr: '' }],
      ['invalid pid p0', { ok: true, timedOut: false, status: 0, stdout: `p0\nf4\nD${hexDev}\ni${tok.ino}\n`, stderr: '' }],
      ['missing dev on f descriptor', { ok: true, timedOut: false, status: 0, stdout: `p${String(SYNTH_TARGET_PID)}\nf4\ni${tok.ino}\n`, stderr: '' }],
      ['malformed dev on f descriptor', { ok: true, timedOut: false, status: 0, stdout: `p${String(SYNTH_TARGET_PID)}\nf4\nDinvalid\ni${tok.ino}\n`, stderr: '' }],
      ['conflicting dev on f descriptor', { ok: true, timedOut: false, status: 0, stdout: `p${String(SYNTH_TARGET_PID)}\nf4\nD0xdeadbeef\ni${tok.ino}\n`, stderr: '' }],
      ['conflicting inode on f descriptor', { ok: true, timedOut: false, status: 0, stdout: `p${String(SYNTH_TARGET_PID)}\nf4\nD${hexDev}\ni999999999\n`, stderr: '' }],
      ['no f line with matching dev/ino', { ok: true, timedOut: false, status: 0, stdout: `p${String(SYNTH_TARGET_PID)}\nD${hexDev}\ni${tok.ino}\n`, stderr: '' }],
      ['no f line with conflicting dev', { ok: true, timedOut: false, status: 0, stdout: `p${String(SYNTH_TARGET_PID)}\nD0xdeadbeef\ni${tok.ino}\n`, stderr: '' }],
      ['no f line with missing dev on matching ino', { ok: true, timedOut: false, status: 0, stdout: `p${String(SYNTH_TARGET_PID)}\ni${tok.ino}\n`, stderr: '' }],
      ['no f line with conflicting inode', { ok: true, timedOut: false, status: 0, stdout: `p${String(SYNTH_TARGET_PID)}\nD${hexDev}\ni999999999\n`, stderr: '' }],
    ]

    for (const [label, lsofRes] of failClosedCases) {
      const ops = createDarwinTeardownPlatformOps({
        runLsof: async () => lsofRes,
      })
      const scan = await ops.scanTokenHolders(tokenPath, tok.dev, tok.ino)
      expect(scan, label).toEqual({ complete: false, holders: [] })
    }
  })

  it('verifies assist helper/node binaries, per-PID fd rechecks, and sealedAppRoot matching during scanTokenHolders', async () => {
    const dir = await makeTempDir()
    const lockPath = join(dir, 'agent-desktop.lock')
    await writeFile(lockPath, '')
    const lockStat = await posixFsTeardownOps.statPath(lockPath)
    expect(lockStat).toBeDefined()

    const tokenPath = launchTokenPath(dir, 'run-verify-bin')
    const tok = await createRunTokenFile(tokenPath)
    cleanups.push(() => tok.close())

    const sealed = makeSealedPaths(dir)
    const hexTokDev = `0x${BigInt(tok.dev).toString(16)}`
    const hexLockDev = `0x${BigInt(lockStat!.dev).toString(16)}`
    const validPathLsof = `p${String(SYNTH_TARGET_PID)}\nf4\nD${hexTokDev}\ni${tok.ino}\n`
    const validPidLsof = `f3\nD${hexLockDev}\ni${lockStat!.ino}\nf4\nD${hexTokDev}\ni${tok.ino}\n`

    /* 1. Helper binary in exact sealedAppRoot with valid strict verify + helper Identifier. */
    osMock.syncHandler = (cmd, args) => {
      if (cmd === '/bin/ps') return okSync(`${String(SYNTH_TARGET_PID)} ${String(SYNTH_TARGET_PGID)} ${SAMPLE_START} ${sealed.helperPath}\n`)
      if (cmd === '/usr/bin/codesign' && args[0] === '--verify') return okSync('')
      if (cmd === '/usr/bin/codesign' && args[0] === '--display') return okSync('', 'Identifier=com.octopus.dsh.assist-helper\n')
      throw new Error(`unexpected ${cmd} ${args.join(' ')}`)
    }
    const ops = createDarwinTeardownPlatformOps({
      canonicalLockPath: lockPath,
      sealedAppRoot: sealed.appRoot,
      runLsof: async args => ({
        ok: true,
        timedOut: false,
        status: 0,
        stdout: args.includes('-p') ? validPidLsof : validPathLsof,
        stderr: '',
      }),
    })
    const helperScan = await ops.scanTokenHolders(tokenPath, tok.dev, tok.ino)
    expect(helperScan).toEqual({
      complete: true,
      holders: [{
        pid: SYNTH_TARGET_PID,
        pgid: SYNTH_TARGET_PGID,
        startTime: SAMPLE_START,
        executablePath: sealed.helperPath,
        verifiedAssistBinary: true,
        holdsLeaseFd: true,
      }],
    })

    /* 2. Helper binary with wrong Identifier or failed codesign -> verifiedAssistBinary=false. */
    for (const [label, displayReply, verifyStatus] of [
      ['wrong identifier', okSync('', 'Identifier=com.evil.other\n'), 0],
      ['display failure', { status: 1, stdout: '', stderr: 'display error' }, 0],
      ['verify failure', okSync('', 'Identifier=com.octopus.dsh.assist-helper\n'), 1],
    ] as const) {
      osMock.syncHandler = (cmd, args) => {
        if (cmd === '/bin/ps') return okSync(`${String(SYNTH_TARGET_PID)} ${String(SYNTH_TARGET_PGID)} ${SAMPLE_START} ${sealed.helperPath}\n`)
        if (cmd === '/usr/bin/codesign' && args[0] === '--verify') return { status: verifyStatus, stdout: '', stderr: '' }
        if (cmd === '/usr/bin/codesign' && args[0] === '--display') return displayReply
        throw new Error(`unexpected ${cmd}`)
      }
      const res = await ops.scanTokenHolders(tokenPath, tok.dev, tok.ino)
      expect(res.complete, label).toBe(true)
      expect(res.holders[0]?.verifiedAssistBinary, label).toBe(false)
    }

    /* 3. Node binary in exact sealedAppRoot -> verifiedAssistBinary=true without needing helper Identifier. */
    osMock.syncHandler = (cmd, args) => {
      if (cmd === '/bin/ps') return okSync(`${String(SYNTH_TARGET_PID)} ${String(SYNTH_TARGET_PGID)} ${SAMPLE_START} ${sealed.nodePath}\n`)
      if (cmd === '/usr/bin/codesign' && args[0] === '--verify') return okSync('')
      throw new Error(`unexpected ${cmd} ${args.join(' ')}`)
    }
    const nodeScan = await ops.scanTokenHolders(tokenPath, tok.dev, tok.ino)
    expect(nodeScan.holders[0]?.verifiedAssistBinary).toBe(true)

    /* 4. Matching suffix inside a DIFFERENT .app root is rejected WITHOUT calling codesign for binary check. */
    const foreignNode = join(dir, 'Other.app/Contents/Resources/resources/node')
    let codesignDisplayCalls = 0
    osMock.syncHandler = (cmd, args) => {
      if (cmd === '/bin/ps') return okSync(`${String(SYNTH_TARGET_PID)} ${String(SYNTH_TARGET_PGID)} ${SAMPLE_START} ${foreignNode}\n`)
      if (cmd === '/usr/bin/codesign' && args[0] === '--verify') return okSync('')
      if (cmd === '/usr/bin/codesign' && args[0] === '--display') { codesignDisplayCalls += 1; return okSync('') }
      throw new Error(`unexpected ${cmd}`)
    }
    const foreignScan = await ops.scanTokenHolders(tokenPath, tok.dev, tok.ino)
    expect(foreignScan.holders[0]?.verifiedAssistBinary).toBe(false)
    expect(codesignDisplayCalls).toBe(0)

    /* 5. Without sealedAppRoot: suffix match accepts helper/node and rejects /bin/cat; missing lock keeps holdsLeaseFd=false. */
    const unrootedOps = createDarwinTeardownPlatformOps({
      runLsof: async args => ({
        ok: true,
        timedOut: false,
        status: 0,
        stdout: args.includes('-p') ? validPidLsof : validPathLsof,
        stderr: '',
      }),
    })
    for (const [exe, expectedVerified] of [
      ['/Any.app/Contents/Helpers/octopus-assist-helper', true],
      ['/Any.app/Contents/Resources/resources/node', true],
      ['/bin/cat', false],
    ] as const) {
      osMock.syncHandler = (cmd, args) => {
        if (cmd === '/bin/ps') return okSync(`${String(SYNTH_TARGET_PID)} ${String(SYNTH_TARGET_PGID)} ${SAMPLE_START} ${exe}\n`)
        if (cmd === '/usr/bin/codesign' && args[0] === '--verify') return okSync('')
        if (cmd === '/usr/bin/codesign' && args[0] === '--display') return okSync('', 'Identifier=com.octopus.dsh.assist-helper\n')
        throw new Error(`unexpected ${cmd}`)
      }
      const res = await unrootedOps.scanTokenHolders(tokenPath, tok.dev, tok.ino)
      expect(res.complete, exe).toBe(true)
      expect(res.holders[0]?.verifiedAssistBinary, exe).toBe(expectedVerified)
      expect(res.holders[0]?.holdsLeaseFd, exe).toBe(false)
    }

    /* 6. Unresolved ps identity or failed/vanished per-PID fDni lsof MUST fail closed (complete: false). */
    osMock.syncHandler = () => ({ status: 1, stdout: '', stderr: '' })
    expect(await ops.scanTokenHolders(tokenPath, tok.dev, tok.ino)).toEqual({ complete: false, holders: [] })

    osMock.syncHandler = (cmd) => {
      if (cmd === '/bin/ps') return okSync(`${String(SYNTH_TARGET_PID)} ${String(SYNTH_TARGET_PGID)} ${SAMPLE_START} ${sealed.nodePath}\n`)
      return okSync('')
    }
    for (const badFdReply of [
      { ok: false, timedOut: false, status: 0, stdout: validPidLsof, stderr: '' },
      { ok: true, timedOut: true, status: 0, stdout: validPidLsof, stderr: '' },
      { ok: true, timedOut: false, truncated: true, status: 0, stdout: validPidLsof, stderr: '' },
      { ok: true, timedOut: false, status: 1, stdout: '', stderr: '' },
      { ok: true, timedOut: false, status: 0, stdout: validPidLsof, stderr: 'lsof: fatal\n' },
      { ok: true, timedOut: false, status: 0, stdout: `f4\nDbad\ni${tok.ino}\n`, stderr: '' },
      { ok: true, timedOut: false, status: 0, stdout: `f3\nD${hexLockDev}\ni${lockStat!.ino}\n`, stderr: '' },
    ]) {
      const failFdOps = createDarwinTeardownPlatformOps({
        canonicalLockPath: lockPath,
        sealedAppRoot: sealed.appRoot,
        runLsof: async args => (args.includes('-p')
          ? badFdReply
          : { ok: true, timedOut: false, status: 0, stdout: validPathLsof, stderr: '' }),
      })
      expect(await failFdOps.scanTokenHolders(tokenPath, tok.dev, tok.ino)).toEqual({ complete: false, holders: [] })
    }

    /* 7. Injected inspectProcess bypasses per-PID fDni lsof and uses codeSignValid/holdsLeaseFd directly. */
    let pidLsofCalled = false
    const injectedOps = createDarwinTeardownPlatformOps({
      runLsof: async (args) => {
        if (args.includes('-p')) pidLsofCalled = true
        return { ok: true, timedOut: false, status: 0, stdout: validPathLsof, stderr: '' }
      },
      inspectProcess: pid => ({
        alive: true,
        pid,
        pgid: SYNTH_TARGET_PGID,
        startTime: SAMPLE_START,
        executablePath: sealed.nodePath,
        codeSignValid: true,
        holdsLeaseFd: true,
        holdsTokenFd: true,
      }),
    })
    const injectedScan = await injectedOps.scanTokenHolders(tokenPath, tok.dev, tok.ino)
    expect(pidLsofCalled).toBe(false)
    expect(injectedScan.complete).toBe(true)
    expect(injectedScan.holders[0]?.verifiedAssistBinary).toBe(true)
    expect(injectedScan.holders[0]?.holdsLeaseFd).toBe(true)
  })

  it('handles unlinked ENOENT and replaced token files via bounded same-UID scan and fails closed on missing uid or bad output', async () => {
    const dir = await makeTempDir()
    const tokenPath = launchTokenPath(dir, 'run-unlinked')
    const tok = await createRunTokenFile(tokenPath)
    await tok.close()
    await unlink(tokenPath)

    const hexTokDev = `0x${BigInt(tok.dev).toString(16)}`
    const sealed = makeSealedPaths(dir)

    /* 1. Missing/negative getuid fails closed without calling runLsof. */
    let lsofCalls = 0
    overrideProcessProp('getuid', () => -1)
    const negUidOps = createDarwinTeardownPlatformOps({
      runLsof: async () => { lsofCalls += 1; return { ok: true, timedOut: false, status: 0, stdout: '', stderr: '' } },
    })
    expect(await negUidOps.scanTokenHolders(tokenPath, tok.dev, tok.ino)).toEqual({ complete: false, holders: [] })
    expect(lsofCalls).toBe(0)
    propRestores.pop()!()

    overrideProcessProp('getuid', undefined)
    expect(await negUidOps.scanTokenHolders(tokenPath, tok.dev, tok.ino)).toEqual({ complete: false, holders: [] })
    propRestores.pop()!()

    /* 2. Same-UID scan failures (!ok, timedOut, truncated, non-zero, fatal stderr) fail closed. */
    overrideProcessProp('getuid', () => 501)
    for (const badUidRes of [
      { ok: false, timedOut: false, status: 0, stdout: '', stderr: '' },
      { ok: true, timedOut: true, status: 0, stdout: '', stderr: '' },
      { ok: true, timedOut: false, truncated: true, status: 0, stdout: '', stderr: '' },
      { ok: true, timedOut: false, status: 1, stdout: '', stderr: '' },
      { ok: true, timedOut: false, status: 0, stdout: '', stderr: 'lsof: fatal uid error\n' },
    ]) {
      const failUidOps = createDarwinTeardownPlatformOps({
        runLsof: async (args) => {
          expect(args).toEqual(['-n', '-P', '-l', '-F', 'pDni', '-u', '501'])
          return badUidRes
        },
      })
      expect(await failUidOps.scanTokenHolders(tokenPath, tok.dev, tok.ino)).toEqual({ complete: false, holders: [] })
    }

    /* 3. Clean empty output or unrelated open files (different inode or same inode on different device) -> complete: true, holders: []. */
    const cleanUidOps = createDarwinTeardownPlatformOps({
      runLsof: async () => ({
        ok: true,
        timedOut: false,
        status: 0,
        stdout: [
          'f1',
          'p0',
          'f2',
          `D${hexTokDev}`,
          `i${tok.ino}`,
          `p${String(SYNTH_TARGET_PID)}`,
          'f3',
          'D0xdeadbeef',
          `i${tok.ino}`,
          'f4',
          `D${hexTokDev}`,
          'i999999999',
        ].join('\n'),
        stderr: '',
      }),
    })
    expect(await cleanUidOps.scanTokenHolders(tokenPath, tok.dev, tok.ino)).toEqual({ complete: true, holders: [] })

    /* 4. Same-UID scan with missing/malformed device on matching inode -> inconclusive -> complete: false. */
    for (const badDevOut of [
      `p${String(SYNTH_TARGET_PID)}\nf3\ni${tok.ino}\n`,
      `p${String(SYNTH_TARGET_PID)}\nf3\nDmalformed\ni${tok.ino}\n`,
    ]) {
      const badDevOps = createDarwinTeardownPlatformOps({
        runLsof: async () => ({ ok: true, timedOut: false, status: 0, stdout: badDevOut, stderr: '' }),
      })
      expect(await badDevOps.scanTokenHolders(tokenPath, tok.dev, tok.ino)).toEqual({ complete: false, holders: [] })
    }

    /* 5. Same-UID scan with exact (dev, ino) match resolves verified holder. */
    const matchedUidOps = createDarwinTeardownPlatformOps({
      runLsof: async () => ({
        ok: true,
        timedOut: false,
        status: 0,
        stdout: `p${String(SYNTH_TARGET_PID)}\nf3\nD${hexTokDev}\ni${tok.ino}\n`,
        stderr: '',
      }),
      inspectProcess: pid => ({
        alive: true,
        pid,
        pgid: SYNTH_TARGET_PGID,
        startTime: SAMPLE_START,
        executablePath: sealed.nodePath,
        codeSignValid: true,
        holdsLeaseFd: true,
        holdsTokenFd: true,
      }),
    })
    const matched = await matchedUidOps.scanTokenHolders(tokenPath, tok.dev, tok.ino)
    expect(matched.complete).toBe(true)
    expect(matched.holders).toHaveLength(1)
    expect(matched.holders[0]?.pid).toBe(SYNTH_TARGET_PID)
  })

  it('preserves fail-closed reconciliation with Darwin probes across audit27 #3 incomplete scans, deadline overrun, ambiguous readers, and verified cleanup', async () => {
    const dir = await makeTempDir()
    const lockPath = join(dir, 'agent-desktop.lock')
    await writeFile(lockPath, '')
    const lockStat = await posixFsTeardownOps.statPath(lockPath)
    expect(lockStat).toBeDefined()

    const sealed = makeSealedPaths(dir)
    const tokenPath = launchTokenPath(dir, 'run-rec-darwin')
    const tok = await createRunTokenFile(tokenPath)
    cleanups.push(() => tok.close())

    const recordPath = activeTeardownPath(dir)
    const record: ActiveTeardownRecord = {
      schemaVersion: 1,
      runId: 'run-rec-darwin',
      phase: 'pending-spawn',
      createdAtMs: 1000,
      canonicalLockPath: lockPath,
      legacyLockPaths: [],
      tokenPath,
      tokenDev: tok.dev,
      tokenInode: tok.ino,
    }
    const hexTokDev = `0x${BigInt(tok.dev).toString(16)}`
    const hexLockDev = `0x${BigInt(lockStat!.dev).toString(16)}`

    const setupPsAndCodesign = (exePath: string): void => {
      osMock.syncHandler = (cmd, args) => {
        if (cmd === '/bin/ps') return okSync(`${String(SYNTH_TARGET_PID)} ${String(SYNTH_TARGET_PGID)} ${SAMPLE_START} ${exePath}\n`)
        if (cmd === '/usr/bin/stat') return okSync(`${lockStat!.dev} ${lockStat!.ino}\n`)
        if (cmd === '/usr/sbin/lsof') return okSync(`f2\nD${hexLockDev}\ni${lockStat!.ino}\nf3\nD${hexTokDev}\ni${tok.ino}\n`)
        if (cmd === '/usr/bin/codesign') return okSync('', args[0] === '--display' ? 'Identifier=com.octopus.dsh.assist-helper\n' : '')
        throw new Error(`unexpected ${cmd}`)
      }
    }

    /* 1. Empty-zero and mixed incomplete scans keep record + token intact and send zero signals. */
    for (const badStdout of [
      '',
      `p${String(SYNTH_TARGET_PID)}\nf4\nD${hexTokDev}\ni${tok.ino}\np${String(SYNTH_SECOND_PID)}\nf2\nn${tokenPath}\n`,
    ]) {
      await writeFile(recordPath, JSON.stringify(record))
      setupPsAndCodesign(sealed.nodePath)
      let clock = 0
      const base = createDarwinTeardownPlatformOps({
        canonicalLockPath: lockPath,
        sealedAppRoot: sealed.appRoot,
        runLsof: async args => ({
          ok: true,
          timedOut: false,
          status: 0,
          stdout: args.includes('-p') ? `f2\nD${hexLockDev}\ni${lockStat!.ino}\nf3\nD${hexTokDev}\ni${tok.ino}\n` : badStdout,
          stderr: '',
        }),
      })
      const signals: number[] = []
      const res = await reconcileReplacementTeardown(recordPath, 60, {
        ...base,
        nowMs: () => clock,
        sleep: async (ms) => { clock += ms },
        probeFlockFree: async () => true,
        probeProcessGroupAlive: () => false,
        signalProcess: (t) => { signals.push(t); return 'ok' },
      })
      expect(res.confirmed).toBe(false)
      expect(res.removedRecord).toBe(false)
      expect(signals).toEqual([])
      expect(await posixFsTeardownOps.readFileUtf8(recordPath)).toBeDefined()
    }

    /* 2. Ambiguous non-assist same-UID reader -> ambiguousHoldersDetected: true, zero signals. */
    await writeFile(recordPath, JSON.stringify(record))
    setupPsAndCodesign('/usr/bin/less')
    {
      let clock = 0
      const base = createDarwinTeardownPlatformOps({
        canonicalLockPath: lockPath,
        sealedAppRoot: sealed.appRoot,
        runLsof: async args => ({
          ok: true,
          timedOut: false,
          status: 0,
          stdout: args.includes('-p')
            ? `f2\nD${hexLockDev}\ni${lockStat!.ino}\nf3\nD${hexTokDev}\ni${tok.ino}\n`
            : `p${String(SYNTH_TARGET_PID)}\nf4\nD${hexTokDev}\ni${tok.ino}\n`,
          stderr: '',
        }),
      })
      const signals: number[] = []
      const res = await reconcileReplacementTeardown(recordPath, 60, {
        ...base,
        nowMs: () => clock,
        sleep: async (ms) => { clock += ms },
        probeFlockFree: async () => true,
        probeProcessGroupAlive: () => false,
        signalProcess: (t) => { signals.push(t); return 'ok' },
      })
      expect(res.confirmed).toBe(false)
      expect(res.ambiguousHoldersDetected).toBe(true)
      expect(signals).toEqual([])
    }

    /* 3. Deadline overrun during inspectProcess sends zero signals. */
    await writeFile(recordPath, JSON.stringify(record))
    setupPsAndCodesign(sealed.nodePath)
    {
      let clock = 0
      const base = createDarwinTeardownPlatformOps({
        canonicalLockPath: lockPath,
        sealedAppRoot: sealed.appRoot,
        runLsof: async args => ({
          ok: true,
          timedOut: false,
          status: 0,
          stdout: args.includes('-p')
            ? `f2\nD${hexLockDev}\ni${lockStat!.ino}\nf3\nD${hexTokDev}\ni${tok.ino}\n`
            : `p${String(SYNTH_TARGET_PID)}\nf4\nD${hexTokDev}\ni${tok.ino}\n`,
          stderr: '',
        }),
      })
      const signals: number[] = []
      const res = await reconcileReplacementTeardown(recordPath, 60, {
        ...base,
        inspectProcess: (pid, expected) => {
          const info = base.inspectProcess(pid, expected)
          clock += 100
          return info
        },
        nowMs: () => clock,
        sleep: async (ms) => { clock += ms },
        probeFlockFree: async () => true,
        probeProcessGroupAlive: () => false,
        signalProcess: (t) => { signals.push(t); return 'ok' },
      })
      expect(res.confirmed).toBe(false)
      expect(signals).toEqual([])
    }

    /* 4. Verified assist holder holding lease + token FDs receives one simulated SIGKILL then disappears -> confirmed cleanup. */
    await writeFile(recordPath, JSON.stringify(record))
    setupPsAndCodesign(sealed.nodePath)
    {
      let clock = 0
      let gone = false
      const base = createDarwinTeardownPlatformOps({
        canonicalLockPath: lockPath,
        sealedAppRoot: sealed.appRoot,
        runLsof: async (args) => {
          if (gone) return { ok: true, timedOut: false, status: 1, stdout: '', stderr: '' }
          return {
            ok: true,
            timedOut: false,
            status: 0,
            stdout: args.includes('-p')
              ? `f2\nD${hexLockDev}\ni${lockStat!.ino}\nf3\nD${hexTokDev}\ni${tok.ino}\n`
              : `p${String(SYNTH_TARGET_PID)}\nf4\nD${hexTokDev}\ni${tok.ino}\n`,
            stderr: '',
          }
        },
      })
      const res = await reconcileReplacementTeardown(recordPath, 80, {
        ...base,
        nowMs: () => clock,
        sleep: async (ms) => { clock += ms },
        probeFlockFree: async () => true,
        probeProcessGroupAlive: () => false,
        signalProcess: (target, sig) => {
          expect(target).toBe(-SYNTH_TARGET_PGID)
          expect(sig).toBe('SIGKILL')
          gone = true
          return 'ok'
        },
      })
      expect(res.confirmed).toBe(true)
      expect(res.removedRecord).toBe(true)
      expect(res.signalsSent).toEqual([{ target: -SYNTH_TARGET_PGID, signal: 'SIGKILL' }])
      expect(await posixFsTeardownOps.readFileUtf8(recordPath)).toBeUndefined()
    }
  })

  it('fails closed on unbound probeSentinelEof and detects real temp-dir flock contention in probeFlockFree', async () => {
    const dir = await makeTempDir()
    const lockPath = join(dir, 'agent-desktop.lock')

    const unbound = createDarwinTeardownPlatformOps()
    expect(await unbound.probeSentinelEof()).toBe(false)

    const bound = createDarwinTeardownPlatformOps({ sentinelProbe: async () => true })
    expect(await bound.probeSentinelEof()).toBe(true)

    expect(await unbound.probeFlockFree(lockPath)).toBe(true)
    const held = await acquireDesktopLease(lockPath)
    cleanups.push(() => held.release())
    expect(await unbound.probeFlockFree(lockPath)).toBe(false)
    await held.release()
    expect(await unbound.probeFlockFree(lockPath)).toBe(true)
  })
})

describe('Darwin Tauri carrier ancestry and AX liveness channel', () => {
  it('traverses ancestor chain, enforces public Developer ID team/runtime/timestamp, bounds spawnSync deadlines, and handles ps/codesign errors without throwing', async () => {
    const dir = await makeTempDir()
    const sealed = makeSealedPaths(dir)

    /* 1. ppid <= 1 fails closed immediately with zero OS calls. */
    overrideProcessProp('ppid', 1)
    expect(findVerifiedDarwinTauriAncestor(sealed, 'internal-adhoc')).toBeUndefined()
    expect(verifyDarwinCarrierAncestry(sealed, 'internal-adhoc')).toBe(false)
    expect(osMock.syncCalls).toHaveLength(0)
    propRestores.pop()!()

    /* 2. Multi-hop walk succeeds in internal-adhoc and public-developer-id with exact team + runtime + timestamp. */
    overrideProcessProp('ppid', SYNTH_PARENT_PID)
    interface AncestorRow {
      ppid: number
      exe: string
      csOk: boolean
      displayStderr?: string | Buffer | null
      displayStatus?: number | null
      displayError?: Error
    }
    const validPublicStderr = [
      'Executable=/Applications/Octopus.app/Contents/MacOS/dsh-desktop',
      'CodeDirectory v=20500 size=100 flags=0x10000(runtime) hashes=1+7',
      'Authority=Developer ID Application: Octopus Test (TEAM999999)',
      'Timestamp=Dec 22, 2026 at 10:00:00 AM',
      'TeamIdentifier=TEAM999999',
    ].join('\n')
    const table = new Map<number, AncestorRow>([
      [SYNTH_PARENT_PID, { ppid: SYNTH_MID_PID, exe: sealed.nodePath, csOk: true }],
      [SYNTH_MID_PID, { ppid: SYNTH_TAURI_PID, exe: '/usr/bin/env', csOk: true }],
      [SYNTH_TAURI_PID, { ppid: 1, exe: sealed.tauriExecutablePath, csOk: true, displayStderr: validPublicStderr, displayStatus: 0 }],
    ])
    let ppidReplyOverride: FakeSyncReply | undefined
    osMock.syncHandler = (cmd, args) => {
      if (cmd === '/bin/ps' && args[0] === '-ww' && args[1] === '-o' && args[2] === 'pid=,pgid=,lstart=,comm=') {
        const pid = Number(args[4])
        const row = table.get(pid)
        if (row === undefined) return { status: 1, stdout: '', stderr: '' }
        return okSync(`${String(pid)} ${String(pid)} ${SAMPLE_START} ${row.exe}\n`)
      }
      if (cmd === '/bin/ps' && args[1] === 'ppid=') {
        if (ppidReplyOverride !== undefined) return ppidReplyOverride
        const pid = Number(args[3])
        const row = table.get(pid)
        return okSync(row === undefined ? '' : `${String(row.ppid)}\n`)
      }
      if (cmd === '/usr/bin/codesign' && args[0] === '--verify') {
        expect(args).toContain('--ignore-resources')
        const exe = args.at(-1)
        const found = [...table.values()].find(r => r.exe === exe)
        return { status: found?.csOk ? 0 : 1, stdout: '', stderr: '' }
      }
      if (cmd === '/usr/bin/codesign' && args[0] === '--display') {
        const exe = args[2]
        const found = [...table.values()].find(r => r.exe === exe)
        return {
          status: found?.displayStatus ?? 0,
          stdout: '',
          stderr: found?.displayStderr ?? '',
          ...(found?.displayError === undefined ? {} : { error: found.displayError }),
        }
      }
      throw new Error(`unexpected ${cmd} ${args.join(' ')}`)
    }

    const adhoc = findVerifiedDarwinTauriAncestor(sealed, 'internal-adhoc')
    expect(adhoc?.pid).toBe(SYNTH_TAURI_PID)
    expect(verifyDarwinCarrierAncestry(sealed, 'internal-adhoc')).toBe(true)

    /* 2b. BSD ps -ww preserves >80-column paths and canonicalizeComparableDarwinPath reconciles /var vs /private/var symlinks. */
    expect(canonicalizeComparableDarwinPath(dir)).toBe(realpathSync(dir))
    expect(
      canonicalizeComparableDarwinPath('/var/folders/example/octopus_DSH.app/Contents/MacOS/dsh-desktop', (p) => {
        if (p === '/var/folders') return '/private/var/folders'
        throw new Error('ENOENT')
      }),
    ).toBe('/private/var/folders/example/octopus_DSH.app/Contents/MacOS/dsh-desktop')
    expect(
      canonicalizeComparableDarwinPath('/var/unresolvable/path', () => {
        throw new Error('EACCES')
      }),
    ).toBe('/var/unresolvable/path')
    if (sealed.tauriExecutablePath.startsWith('/var/')) {
      const privateExe = `/private${sealed.tauriExecutablePath}`
      table.set(SYNTH_TAURI_PID, {
        ppid: 1,
        exe: privateExe,
        csOk: true,
        displayStderr: validPublicStderr,
        displayStatus: 0,
      })
      expect(verifyDarwinCarrierAncestry(sealed, 'internal-adhoc')).toBe(true)
      table.set(SYNTH_TAURI_PID, {
        ppid: 1,
        exe: sealed.tauriExecutablePath,
        csOk: true,
        displayStderr: validPublicStderr,
        displayStatus: 0,
      })
    }

    osMock.syncCalls.length = 0
    expect(verifyDarwinCarrierAncestry(sealed, 'public-developer-id', 'TEAM999999')).toBe(true)
    /* Both ps -o ppid= and codesign --display MUST carry explicit bounded timeouts <= 1000 ms. */
    const ppidCall = osMock.syncCalls.find(c => c.command === '/bin/ps' && c.args[1] === 'ppid=')
    const dispCall = osMock.syncCalls.find(c => c.command === '/usr/bin/codesign' && c.args[0] === '--display')
    expect(ppidCall?.options?.timeout).toBeGreaterThan(0)
    expect(ppidCall?.options?.timeout).toBeLessThanOrEqual(1_000)
    expect(dispCall?.options?.timeout).toBeGreaterThan(0)
    expect(dispCall?.options?.timeout).toBeLessThanOrEqual(1_000)

    /* 3. public-developer-id MUST fail closed on missing/empty expectedTeamId (zero codesign --display calls). */
    osMock.syncCalls.length = 0
    expect(verifyDarwinCarrierAncestry(sealed, 'public-developer-id')).toBe(false)
    expect(verifyDarwinCarrierAncestry(sealed, 'public-developer-id', '')).toBe(false)
    expect(verifyDarwinCarrierAncestry(sealed, 'public-developer-id', '   ')).toBe(false)
    expect(osMock.syncCalls.some(c => c.command === '/usr/bin/codesign' && c.args[0] === '--display')).toBe(false)

    /* 4. public-developer-id fails closed on wrong team, dev cert, absent authority, bad/empty timestamp, missing runtime, or errors. */
    expect(verifyDarwinCarrierAncestry(sealed, 'public-developer-id', 'WRONGTEAM1')).toBe(false)
    const badPublicRows: Array<[string, Partial<AncestorRow>]> = [
      ['Apple Development cert', { displayStderr: validPublicStderr.replace('Developer ID Application', 'Apple Development') }],
      ['absent Authority line', { displayStderr: validPublicStderr.replace(/^Authority=.+$/m, '') }],
      ['Developer ID wrong team in Authority', { displayStderr: validPublicStderr.replace('(TEAM999999)', '(OTHERTEAM1)') }],
      ['missing hardened runtime', {
        displayStderr: [
          'CodeDirectory v=20500 size=100 flags=0x0(none) hashes=1+7',
          'Authority=Developer ID Application: Octopus Test (TEAM999999)',
          'Timestamp=Dec 22, 2026 at 10:00:00 AM',
          'TeamIdentifier=TEAM999999',
        ].join('\n'),
      }],
      ['spoofed runtime outside CodeDirectory', {
        displayStderr: [
          'CodeDirectory v=20500 size=100 flags=0x0(none) hashes=1+7',
          'Executable=/tmp/flags=0x10000(runtime)',
          'Authority=Developer ID Application: Octopus Test (TEAM999999)',
          'Timestamp=Dec 22, 2026 at 10:00:00 AM',
          'TeamIdentifier=TEAM999999',
        ].join('\n'),
      }],
      ['missing Timestamp', { displayStderr: validPublicStderr.replace(/^Timestamp=.+$/m, '') }],
      ['empty Timestamp', { displayStderr: validPublicStderr.replace(/^Timestamp=.+$/m, 'Timestamp=') }],
      ['Timestamp=none', { displayStderr: validPublicStderr.replace(/^Timestamp=.+$/m, 'Timestamp=none') }],
      ['non-zero display status', { displayStatus: 1, displayStderr: validPublicStderr }],
      ['display spawnSync error', { displayStatus: null, displayStderr: null, displayError: new Error('ETIMEDOUT') }],
      ['non-string display stderr', { displayStatus: 0, displayStderr: Buffer.from(validPublicStderr) }],
    ]
    for (const [label, patch] of badPublicRows) {
      table.set(SYNTH_TAURI_PID, {
        ppid: 1,
        exe: sealed.tauriExecutablePath,
        csOk: true,
        displayStatus: 0,
        displayStderr: validPublicStderr,
        ...patch,
      })
      expect(verifyDarwinCarrierAncestry(sealed, 'public-developer-id', 'TEAM999999'), label).toBe(false)
    }

    /* Multi-flag hardened runtime (e.g. kill,runtime) with valid Developer ID Application + secure timestamp succeeds. */
    table.set(SYNTH_TAURI_PID, {
      ppid: 1,
      exe: sealed.tauriExecutablePath,
      csOk: true,
      displayStatus: 0,
      displayStderr: validPublicStderr.replace('flags=0x10000(runtime)', 'flags=0x10200(kill,runtime)'),
    })
    expect(verifyDarwinCarrierAncestry(sealed, 'public-developer-id', 'TEAM999999')).toBe(true)

    /* Invalid strict codesign on Tauri executable fails closed in both modes. */
    table.set(SYNTH_TAURI_PID, {
      ppid: 1,
      exe: sealed.tauriExecutablePath,
      csOk: false,
      displayStatus: 0,
      displayStderr: validPublicStderr,
    })
    expect(verifyDarwinCarrierAncestry(sealed, 'internal-adhoc')).toBe(false)

    /* 5. ps -o ppid= errors, non-zero, non-string/empty/non-int, self-loop, <=1, and depth > 8 fail closed. */
    const badPpidReplies: Array<[string, FakeSyncReply]> = [
      ['spawnSync error with null stdout', { status: null, stdout: null, stderr: null, error: new Error('ETIMEDOUT') }],
      ['non-zero status', { status: 1, stdout: '', stderr: 'ps failed' }],
      ['non-string stdout', { status: 0, stdout: Buffer.from(String(SYNTH_MID_PID)), stderr: '' }],
      ['empty stdout', okSync('   \n')],
      ['non-integer stdout', okSync('not-a-pid\n')],
    ]
    for (const [label, reply] of badPpidReplies) {
      ppidReplyOverride = reply
      expect(findVerifiedDarwinTauriAncestor(sealed, 'internal-adhoc'), label).toBeUndefined()
    }
    ppidReplyOverride = undefined

    table.set(SYNTH_PARENT_PID, { ppid: SYNTH_PARENT_PID, exe: sealed.nodePath, csOk: true })
    expect(findVerifiedDarwinTauriAncestor(sealed, 'internal-adhoc')).toBeUndefined()

    table.set(SYNTH_PARENT_PID, { ppid: 1, exe: sealed.nodePath, csOk: true })
    expect(findVerifiedDarwinTauriAncestor(sealed, 'internal-adhoc')).toBeUndefined()

    table.set(SYNTH_PARENT_PID, { ppid: SYNTH_MID_PID, exe: sealed.nodePath, csOk: true })
    table.delete(SYNTH_MID_PID)
    expect(findVerifiedDarwinTauriAncestor(sealed, 'internal-adhoc')).toBeUndefined()

    /* Chain of 9 non-matching hops hits depth limit 8. */
    table.clear()
    for (let i = 0; i < 10; i += 1) {
      const p = SYNTH_PARENT_PID + i
      table.set(p, {
        ppid: p + 1,
        exe: i === 9 ? sealed.tauriExecutablePath : `/usr/bin/hop-${String(i)}`,
        csOk: true,
      })
    }
    expect(findVerifiedDarwinTauriAncestor(sealed, 'internal-adhoc')).toBeUndefined()

    /* 6. Monotonic deadline enforcement stops ancestry walk cleanly without accepting over-budget observations. */
    table.clear()
    table.set(SYNTH_PARENT_PID, { ppid: SYNTH_TAURI_PID, exe: sealed.nodePath, csOk: true })
    table.set(SYNTH_TAURI_PID, { ppid: 1, exe: sealed.tauriExecutablePath, csOk: true, displayStderr: validPublicStderr, displayStatus: 0 })

    let fakeNow = 10_000
    const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakeNow)
    try {
      /* 6a. Overrun during ps identity aborts before codesign --verify. */
      const baseHandler = osMock.syncHandler
      osMock.syncCalls.length = 0
      osMock.syncHandler = (cmd, args, opts) => {
        const res = baseHandler(cmd, args, opts)
        if (cmd === '/bin/ps' && args[0] === '-ww' && args[2] === 'pid=,pgid=,lstart=,comm=') fakeNow += 2_500
        return res
      }
      expect(findVerifiedDarwinTauriAncestor(sealed, 'internal-adhoc')).toBeUndefined()
      expect(osMock.syncCalls.some(c => c.command === '/usr/bin/codesign')).toBe(false)

      /* 6b. Overrun during codesign --verify aborts before ps -o ppid=. */
      fakeNow = 15_000
      osMock.syncHandler = (cmd, args, opts) => {
        const res = baseHandler(cmd, args, opts)
        if (cmd === '/usr/bin/codesign' && args[0] === '--verify') fakeNow += 2_500
        return res
      }
      expect(findVerifiedDarwinTauriAncestor(sealed, 'internal-adhoc')).toBeUndefined()

      /* 6c. Overrun during ps -o ppid= aborts before hopping to next ancestor. */
      fakeNow = 20_000
      osMock.syncHandler = (cmd, args, opts) => {
        const res = baseHandler(cmd, args, opts)
        if (cmd === '/bin/ps' && args[1] === 'ppid=') fakeNow += 2_500
        return res
      }
      expect(findVerifiedDarwinTauriAncestor(sealed, 'internal-adhoc')).toBeUndefined()

      /* 6d. Overrun during codesign --display in public mode fails closed. */
      fakeNow = 30_000
      overrideProcessProp('ppid', SYNTH_TAURI_PID)
      osMock.syncHandler = (cmd, args, opts) => {
        const res = baseHandler(cmd, args, opts)
        if (cmd === '/usr/bin/codesign' && args[0] === '--display') fakeNow += 2_500
        return res
      }
      expect(findVerifiedDarwinTauriAncestor(sealed, 'public-developer-id', 'TEAM999999')).toBeUndefined()
      propRestores.pop()!()

      /* 6e. Budget exhausted (< 50 ms remaining) right before codesign --display or ps -o ppid= declines to start subprocess. */
      fakeNow = 40_000
      let nowTick = 0
      perfSpy.mockImplementation(() => {
        nowTick += 1
        /* Call 1 sets deadline=42000; 2=psTimeout, 3=post-ps, 4=csTimeout, 5=post-cs, 6=dispTimeout -> <50ms left! */
        return nowTick >= 6 ? 41_970 : 40_000
      })
      overrideProcessProp('ppid', SYNTH_TAURI_PID)
      osMock.syncHandler = baseHandler
      osMock.syncCalls.length = 0
      expect(findVerifiedDarwinTauriAncestor(sealed, 'public-developer-id', 'TEAM999999')).toBeUndefined()
      expect(osMock.syncCalls.some(c => c.command === '/usr/bin/codesign' && c.args[0] === '--display')).toBe(false)
      propRestores.pop()!()

      nowTick = 0
      overrideProcessProp('ppid', SYNTH_PARENT_PID)
      osMock.syncCalls.length = 0
      expect(findVerifiedDarwinTauriAncestor(sealed, 'internal-adhoc')).toBeUndefined()
      expect(osMock.syncCalls.some(c => c.command === '/bin/ps' && c.args[1] === 'ppid=')).toBe(false)
      propRestores.pop()!()

      /* 6f. Budget exhausted on loop entry (< 50 ms remaining) skips inspectProcessDarwin completely. */
      nowTick = 0
      perfSpy.mockImplementation(() => {
        nowTick += 1
        return nowTick >= 2 ? 51_970 : 50_000
      })
      osMock.syncCalls.length = 0
      expect(findVerifiedDarwinTauriAncestor(sealed, 'internal-adhoc')).toBeUndefined()
      expect(osMock.syncCalls).toHaveLength(0)
    } finally {
      perfSpy.mockRestore()
    }
  })

  it('passes all 9 controls1 public-signing, identity-validation, and shared-budget policy fixtures', async () => {
    const team = 'TEAM999999'
    const sample = [
      'CodeDirectory v=20500 size=100 flags=0x10000(runtime) hashes=1+7',
      `Authority=Developer ID Application: Octopus Test (${team})`,
      'Timestamp=Dec 22, 2026 at 10:00:00 AM',
      `TeamIdentifier=${team}`,
    ].join('\n')
    const scenarios = [
      'valid',
      'wrong-team',
      'development',
      'empty-timestamp',
      'absent-authority',
      'mismatched-pid',
      'verify-error',
      'non-string-ps',
      'budget',
    ] as const

    for (const sc of scenarios) {
      const paths = makeSealedPaths(await makeTempDir())
      overrideProcessProp('ppid', SYNTH_PARENT_PID)
      let elapsed = 0
      const detail = sc === 'development'
        ? sample.replace('Developer ID Application', 'Apple Development')
        : sc === 'empty-timestamp'
          ? sample.replace(/Timestamp=.+/, 'Timestamp=')
          : sc === 'absent-authority'
            ? sample.replace(/Authority=.+/, '')
            : sc === 'wrong-team'
              ? sample.replaceAll(team, 'OTHERTEAM1')
              : sample
      const calls: Array<readonly [string, number, number]> = []
      const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => elapsed)
      try {
        osMock.syncHandler = (cmd, args, opts) => {
          const slow = sc === 'budget'
          const pidIdx = args.indexOf('-p')
          const pid = pidIdx >= 0 ? Number(args[pidIdx + 1]) : Number.NaN
          const first = pid === SYNTH_PARENT_PID
          const timeout = Number(opts?.timeout)
          const verb = cmd === '/bin/ps' ? (args.includes('ppid=') ? 'parent' : 'identity') : (args[0] ?? '')
          calls.push([verb, elapsed, timeout])
          if (verb === 'parent') {
            elapsed += slow ? 320 : 0
            return okSync(String(SYNTH_PARENT_PID + 1))
          }
          if (verb === 'identity') {
            if (sc === 'non-string-ps') return { status: 0, stdout: Buffer.from('fixture'), stderr: '' }
            elapsed += slow ? (first ? 900 : 60) : 0
            const reportedPid = sc === 'mismatched-pid' ? pid + 1 : pid
            const exe = slow && first ? paths.nodePath : paths.tauriExecutablePath
            return okSync(`${String(reportedPid)} 456 ${SAMPLE_START} ${exe}\n`)
          }
          if (verb === '--verify') {
            elapsed += slow ? (elapsed === 900 ? 700 : 70) : 0
            if (sc === 'verify-error') return { ...okSync(''), error: new Error('fixture inspection failed') }
            return okSync('')
          }
          if (verb === '--display') return okSync('', detail)
          throw new Error(`unexpected call ${cmd}`)
        }
        const accepted = verifyDarwinCarrierAncestry(paths, 'public-developer-id', team)
        expect(accepted, sc).toBe(sc === 'valid')
        if (sc === 'budget') {
          expect(elapsed).toBeLessThanOrEqual(2_000)
          expect(calls.filter(([, t, limit]) => limit > 2_000 - t)).toEqual([])
        }
      } finally {
        nowSpy.mockRestore()
        propRestores.pop()!()
      }
    }
  })

  it('gates AX liveness channel on verified ancestry + helper + initial probe, enforces single-flight polling, detects recycle/stdin close, and disposes cleanly', async () => {
    const dir = await makeTempDir()
    const sealed = makeSealedPaths(dir)
    await mkdir(join(sealed.appRoot, 'Contents/Helpers'), { recursive: true })

    overrideProcessProp('ppid', SYNTH_TAURI_PID)
    let ancestorStart: string | undefined = SAMPLE_START
    let initialProbeReply: FakeSyncReply = okSync(JSON.stringify({ ok: true, pid: SYNTH_TAURI_PID }) + '\n')

    osMock.syncHandler = (cmd, args) => {
      if (cmd === '/bin/ps' && args[0] === '-ww' && args[1] === '-o' && args[2] === 'pid=,pgid=,lstart=,comm=') {
        if (ancestorStart === undefined) return { status: 1, stdout: '', stderr: '' }
        return okSync(`${String(SYNTH_TAURI_PID)} ${String(SYNTH_TAURI_PID)} ${ancestorStart} ${sealed.tauriExecutablePath}\n`)
      }
      if (cmd === '/usr/bin/codesign') return okSync('')
      if (cmd === sealed.helperPath) {
        expect(args).toEqual(['--probe-ancestor-ax-liveness', '--pid', String(SYNTH_TAURI_PID), '--timeout-ms', '400'])
        return initialProbeReply
      }
      throw new Error(`unexpected ${cmd} ${args.join(' ')}`)
    }

    /* 1. Missing helper binary on disk -> undefined. */
    expect(createDarwinAxCarrierLivenessChannel(sealed, 'internal-adhoc', undefined, 400)).toBeUndefined()

    /* Create synthetic placeholder helper file (never executed; spawn/spawnSync are fully mocked). */
    await writeFile(sealed.helperPath, 'placeholder')

    /* 2. Unverified ancestry -> undefined. */
    ancestorStart = undefined
    expect(createDarwinAxCarrierLivenessChannel(sealed, 'internal-adhoc', undefined, 400)).toBeUndefined()
    ancestorStart = SAMPLE_START

    /* 3. Initial synchronous AX probe failure variants -> undefined. */
    for (const badInitial of [
      { status: 1, stdout: '', stderr: 'no ax' },
      okSync('not-json\n'),
      okSync(JSON.stringify({ ok: false, pid: SYNTH_TAURI_PID })),
      okSync(JSON.stringify({ ok: true, pid: SYNTH_TAURI_PID + 1 })),
    ]) {
      initialProbeReply = badInitial
      expect(createDarwinAxCarrierLivenessChannel(sealed, 'internal-adhoc', undefined, 400)).toBeUndefined()
    }

    /* 4. Valid initial probe -> polling channel with single-flight, error recovery, recycle close, and dispose. */
    initialProbeReply = okSync(JSON.stringify({ ok: true, pid: SYNTH_TAURI_PID }) + '\n')
    vi.useFakeTimers()
    const spawnedProbes: FakeChildHandle[] = []
    osMock.spawnHandler = (cmd, args, _opts, child) => {
      expect(cmd).toBe(sealed.helperPath)
      expect(args).toEqual(['--probe-ancestor-ax-liveness', '--pid', String(SYNTH_TAURI_PID), '--timeout-ms', '400'])
      spawnedProbes.push(child)
    }

    const channel = createDarwinAxCarrierLivenessChannel(sealed, 'internal-adhoc', undefined, 400)
    expect(channel).toBeDefined()
    expect(channel!.carrierKind).toBe('tauri-ax-probe')

    let pongs = 0
    let unsubbedPongs = 0
    let closes = 0
    let unsubbedCloses = 0
    const offPong1 = channel!.onVerifiedShellPong(() => { pongs += 1 })
    const offPong2 = channel!.onVerifiedShellPong(() => { unsubbedPongs += 1 })
    const offClose1 = channel!.onShellClosed(() => { closes += 1 })
    const offClose2 = channel!.onShellClosed(() => { unsubbedCloses += 1 })
    offPong2()
    offClose2()

    /* Tick 1 (200 ms): spawns probe 0; while probe 0 is in flight, tick 2 (400 ms) MUST NOT spawn a duplicate! */
    await vi.advanceTimersByTimeAsync(200)
    expect(spawnedProbes).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(200)
    expect(spawnedProbes).toHaveLength(1)

    /* Probe 0 replies valid JSON + exit 0 -> increments pongs. */
    spawnedProbes[0]!.stdout.write(JSON.stringify({ ok: true, pid: SYNTH_TAURI_PID }) + '\n')
    spawnedProbes[0]!.emitExit(0)
    expect(pongs).toBe(1)
    expect(unsubbedPongs).toBe(0)
    expect(closes).toBe(0)

    /* Tick 3: spawns probe 1; probe 1 emits error -> resets probing so tick 4 spawns probe 2. */
    await vi.advanceTimersByTimeAsync(200)
    expect(spawnedProbes).toHaveLength(2)
    spawnedProbes[1]!.emitError(new Error('spawn EAGAIN'))

    /* Tick 4: probe 2 emits malformed JSON with same ancestor startTime -> no pong, no close. */
    await vi.advanceTimersByTimeAsync(200)
    expect(spawnedProbes).toHaveLength(3)
    spawnedProbes[2]!.stdout.write('{broken')
    spawnedProbes[2]!.emitExit(0)
    expect(pongs).toBe(1)
    expect(closes).toBe(0)

    /* Tick 5: probe 3 returns wrong pid with same ancestor startTime -> no pong, no close. */
    await vi.advanceTimersByTimeAsync(200)
    expect(spawnedProbes).toHaveLength(4)
    spawnedProbes[3]!.stdout.write(JSON.stringify({ ok: true, pid: SYNTH_TAURI_PID + 9 }))
    spawnedProbes[3]!.emitExit(0)
    expect(pongs).toBe(1)
    expect(closes).toBe(0)

    /* Tick 6: probe 4 exits non-zero while ancestor startTime recycled -> emits close once and stops polling! */
    await vi.advanceTimersByTimeAsync(200)
    expect(spawnedProbes).toHaveLength(5)
    ancestorStart = SAMPLE_START_RECYCLED
    spawnedProbes[4]!.emitExit(1)
    expect(closes).toBe(1)
    expect(unsubbedCloses).toBe(0)

    await vi.advanceTimersByTimeAsync(600)
    expect(spawnedProbes).toHaveLength(5)
    offPong1()
    offClose1()
    channel!.dispose?.()
    /* Second dispose is idempotent. */
    channel!.dispose?.()

    /* 5. Separate channel: dispose detaches stdin listeners and ignores late probe exit. */
    ancestorStart = SAMPLE_START
    spawnedProbes.length = 0
    const endBeforeDispose = process.stdin.listenerCount('end')
    const closeBeforeDispose = process.stdin.listenerCount('close')
    const chDispose = createDarwinAxCarrierLivenessChannel(sealed, 'internal-adhoc', undefined, 400)
    expect(chDispose).toBeDefined()
    expect(process.stdin.listenerCount('end')).toBe(endBeforeDispose + 1)
    expect(process.stdin.listenerCount('close')).toBe(closeBeforeDispose + 1)
    let latePongs = 0
    let lateCloses = 0
    chDispose!.onVerifiedShellPong(() => { latePongs += 1 })
    chDispose!.onShellClosed(() => { lateCloses += 1 })
    await vi.advanceTimersByTimeAsync(200)
    expect(spawnedProbes).toHaveLength(1)
    chDispose!.dispose?.()
    expect(process.stdin.listenerCount('end')).toBe(endBeforeDispose)
    expect(process.stdin.listenerCount('close')).toBe(closeBeforeDispose)
    spawnedProbes[0]!.stdout.write(JSON.stringify({ ok: true, pid: SYNTH_TAURI_PID }))
    spawnedProbes[0]!.emitExit(0)
    expect(latePongs).toBe(0)
    expect(lateCloses).toBe(0)

    /* 6. Stdin 'end' event closes channel once and ignores subsequent 'close'. */
    const chStdin = createDarwinAxCarrierLivenessChannel(sealed, 'internal-adhoc', undefined, 400)
    expect(chStdin).toBeDefined()
    let stdinCloses = 0
    chStdin!.onShellClosed(() => { stdinCloses += 1 })
    process.stdin.emit('end')
    process.stdin.emit('close')
    expect(stdinCloses).toBe(1)
    chStdin!.dispose?.()
  })
})

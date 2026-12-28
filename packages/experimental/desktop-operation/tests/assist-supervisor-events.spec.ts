/**
 * Fully isolated, deterministic unit tests for `src/assist-supervisor.ts`.
 * Installs process and child_process safety guards BEFORE module import:
 * zero real child spawns, zero `/bin/ps` or `/usr/bin/codesign` invocations,
 * zero real `process.kill` calls, and zero real `process.exit` side effects.
 */
import { ChildProcess } from 'node:child_process'
import { openSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const safetyGuard = vi.hoisted(() => {
  const forbidden: Array<{ readonly api: string; readonly detail: string }> = []
  let inertKill: ((pid: number, signal?: string | number) => boolean) | undefined
  let inertExit: ((code?: number) => void) | undefined

  const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid, sig) => {
    if (inertKill !== undefined) return inertKill(pid, sig) as true
    forbidden.push({ api: 'process.kill', detail: `${String(pid)}:${String(sig)}` })
    throw new Error(`assist-supervisor-events safety guard blocked process.kill(${String(pid)}, ${String(sig)})`)
  })
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
    if (inertExit !== undefined) {
      inertExit(typeof code === 'number' ? code : undefined)
      return undefined as never
    }
    forbidden.push({ api: 'process.exit', detail: String(code) })
    throw new Error(`assist-supervisor-events safety guard blocked process.exit(${String(code)})`)
  })

  return {
    forbidden,
    setInertKill(fn: ((pid: number, signal?: string | number) => boolean) | undefined) {
      inertKill = fn
    },
    setInertExit(fn: ((code?: number) => void) | undefined) {
      inertExit = fn
    },
    restore() {
      killSpy.mockRestore()
      exitSpy.mockRestore()
    },
  }
})

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const deny = (api: string) => (...args: unknown[]): never => {
    safetyGuard.forbidden.push({ api, detail: typeof args[0] === 'string' ? args[0] : '' })
    throw new Error(`assist-supervisor-events safety guard blocked node:child_process.${api}`)
  }
  return {
    ChildProcess: actual.ChildProcess,
    spawn: deny('spawn'),
    spawnSync: deny('spawnSync'),
    exec: deny('exec'),
    execFile: deny('execFile'),
    execSync: deny('execSync'),
    execFileSync: deny('execFileSync'),
    fork: deny('fork'),
  }
})

import { resolveAssistPolicyConfig, type DesktopAssistPolicyConfig } from '../src/assist-config.ts'
import {
  ChainLivenessWatchdog,
  createDarwinAssistSupervisorOps,
  darwinAssistSupervisorOps,
  executeAssistSupervisorCli,
  launchAssistSupervisorCli,
  launchSupervisedAssistHelper,
  queryOwnPgid,
  type AssistHelperSpawner,
  type AssistSupervisorCliIo,
  type AssistSupervisorRuntimeOps,
  type AssistSupervisorStatusWriter,
  type AssistSyncRunner,
} from '../src/assist-supervisor.ts'
import { activeTeardownPath } from '../src/assist-teardown.ts'
import { DesktopLease, DesktopLeaseBusyError, type DesktopLeaseSet } from '../src/lease.ts'

const tempDirs: string[] = []

function makeGuidePolicy(overrides: Partial<DesktopAssistPolicyConfig> = {}): DesktopAssistPolicyConfig {
  return resolveAssistPolicyConfig({
    guideEnabled: true,
    helperHeartbeatMs: 100,
    helperHeartbeatMissLimit: 3,
    helperShutdownGraceMs: 200,
    helperHandshakeTimeoutMs: 150,
    confirmationTimeoutMs: 250,
    ...overrides,
  })
}

interface FakeHelperChild {
  readonly child: ChildProcess
  readonly stdin: PassThrough | null
  readonly stdout: PassThrough | null
  readonly stderr: PassThrough | null
  readonly stdinChunks: string[]
  readonly emitLine: (payload: string | Record<string, unknown>) => void
  readonly emitExit: (code: number | null) => void
  readonly emitError: (error: Error) => void
}

function createFakeHelperChild(options: {
  readonly pid?: number | undefined
  readonly hasStdin?: boolean
  readonly hasStdout?: boolean
} = {}): FakeHelperChild {
  const child = new ChildProcess()
  const pid = 'pid' in options ? options.pid : 41001
  Object.defineProperty(child, 'pid', { value: pid, configurable: true })

  const stdinChunks: string[] = []
  const stdin = options.hasStdin === false ? null : new PassThrough()
  if (stdin !== null) {
    stdin.setEncoding('utf8')
    stdin.on('data', (chunk: string) => {
      stdinChunks.push(chunk)
    })
  }
  const stdout = options.hasStdout === false ? null : new PassThrough()
  const stderr = new PassThrough()
  child.stdin = stdin
  child.stdout = stdout
  child.stderr = stderr

  return {
    child,
    stdin,
    stdout,
    stderr,
    stdinChunks,
    emitLine(payload) {
      if (stdout === null || stdout.writableEnded) return
      const line = typeof payload === 'string' ? payload : JSON.stringify(payload)
      stdout.write(`${line}\n`)
    },
    emitExit(code) {
      if (stdout !== null && !stdout.writableEnded) stdout.end()
      if (!stderr.writableEnded) stderr.end()
      child.emit('exit', code, null)
    },
    emitError(error) {
      child.emit('error', error)
    },
  }
}

interface HarnessOptions {
  readonly childPid?: number | undefined
  readonly hasStdin?: boolean
  readonly hasStdout?: boolean
  readonly ownPgid?: number
  readonly initialGroupAlive?: boolean
  readonly autoExitOnSig?: 'SIGTERM' | 'SIGKILL' | 'none'
  readonly exitCodeOnSignal?: number | null
  readonly verifySignature?: AssistSupervisorRuntimeOps['verifyHelperSignature']
  readonly env?: NodeJS.ProcessEnv
  readonly execPath?: string
  readonly readActiveTeardown?: AssistSupervisorCliIo['readActiveTeardown']
  readonly loadSealedPolicy?: AssistSupervisorCliIo['loadSealedPolicy']
  readonly acquireLeaseSet?: AssistSupervisorCliIo['acquireLeaseSet']
  readonly closeFd?: (fd: number) => void
  readonly statusWriter?: AssistSupervisorStatusWriter
  readonly throwOnStopKill?: boolean
  readonly isProcessGroupAlive?: (pgid: number) => boolean
  readonly useDateNow?: boolean
}

function createCliHarness(options: HarnessOptions = {}) {
  const controlStream = new PassThrough()
  const statusLines: string[] = []
  const stderrChunks: string[] = []
  const closedFds: number[] = []
  const signals: Array<{ readonly target: number; readonly sig: NodeJS.Signals }> = []
  const spawnCalls: Array<{
    readonly command: string
    readonly args: readonly string[]
    readonly stdio: Array<'pipe' | 'ignore' | number>
    readonly env: Record<string, string>
  }> = []
  const eventsOrder: string[] = []

  let fakeNow = 1000
  let groupAlive = options.initialGroupAlive ?? true
  let currentFakeChild: FakeHelperChild | undefined
  let statusDestroyed = false
  let statusErrorListener: ((error: Error) => void) | undefined

  const defaultStatusWriter: AssistSupervisorStatusWriter = {
    get destroyed() {
      return statusDestroyed
    },
    on(_event, listener) {
      statusErrorListener = listener
    },
    write(chunk: string) {
      statusLines.push(chunk)
      return true
    },
    end() {
      statusDestroyed = true
      eventsOrder.push('status-end')
    },
  }

  const spawnHelper: AssistHelperSpawner = (command, args, spawnOpts) => {
    eventsOrder.push('spawn-helper')
    spawnCalls.push({ command, args, stdio: [...spawnOpts.stdio], env: { ...spawnOpts.env } })
    currentFakeChild = createFakeHelperChild({
      ...('childPid' in options ? { pid: options.childPid } : {}),
      ...(options.hasStdin === undefined ? {} : { hasStdin: options.hasStdin }),
      ...(options.hasStdout === undefined ? {} : { hasStdout: options.hasStdout }),
    })
    return currentFakeChild.child
  }

  const runtimeOps: AssistSupervisorRuntimeOps = {
    verifyHelperSignature: options.verifySignature ?? (() => ({ ok: true })),
    nowMs: () => (options.useDateNow ? Date.now() : fakeNow),
    isProcessGroupAlive: pgid => (options.isProcessGroupAlive ? options.isProcessGroupAlive(pgid) : groupAlive),
    killTarget(target, sig) {
      eventsOrder.push(`signal:${sig}:${String(target)}`)
      signals.push({ target, sig })
      if (options.throwOnStopKill && sig === 'SIGTERM') {
        throw new Error('simulated killTarget fault')
      }
      const auto = options.autoExitOnSig ?? 'SIGTERM'
      if (auto === sig && currentFakeChild !== undefined) {
        groupAlive = false
        currentFakeChild.emitExit(options.exitCodeOnSignal === undefined ? 0 : options.exitCodeOnSignal)
      }
    },
    spawnHelper,
    queryOwnPgid: () => options.ownPgid ?? 20001,
    env: options.env ?? { HOME: '/virtual/home', TMPDIR: '/virtual/tmp' },
  }

  let leaseReleased = false
  const defaultLeaseSet: DesktopLeaseSet = {
    canonical: new DesktopLease({ fd: 11, close: async () => {} }),
    legacyOverrides: [],
    fds: [11],
    async release() {
      leaseReleased = true
      eventsOrder.push('lease-release')
    },
  }

  const io: AssistSupervisorCliIo = {
    env: options.env ?? { OCTOPUS_APP_DATA: '/virtual/app-data' },
    execPath: options.execPath ?? '/virtual/node',
    stderr: {
      write(chunk: string) {
        stderrChunks.push(chunk)
        return true
      },
    },
    openControlStream: () => controlStream,
    openStatusStream: () => options.statusWriter ?? defaultStatusWriter,
    closeFd: (fd) => {
      eventsOrder.push(`close-fd:${String(fd)}`)
      closedFds.push(fd)
      options.closeFd?.(fd)
    },
    readActiveTeardown: options.readActiveTeardown ?? (async () => ({ status: 'absent' })),
    ...(options.loadSealedPolicy === undefined ? {} : { loadSealedPolicy: options.loadSealedPolicy }),
    acquireLeaseSet: options.acquireLeaseSet ?? (async () => defaultLeaseSet),
    runtimeOps,
  }

  return {
    controlStream,
    io,
    runtimeOps,
    statusLines,
    stderrChunks,
    closedFds,
    signals,
    spawnCalls,
    eventsOrder,
    get child() {
      return currentFakeChild
    },
    get leaseReleased() {
      return leaseReleased
    },
    setNow(ms: number) {
      fakeNow = ms
    },
    advanceNow(ms: number) {
      fakeNow += ms
    },
    setGroupAlive(alive: boolean) {
      groupAlive = alive
    },
    setStatusDestroyed(destroyed: boolean) {
      statusDestroyed = destroyed
    },
    emitStatusError(err: Error) {
      statusErrorListener?.(err)
    },
    parsedStatus(): Array<Record<string, unknown>> {
      return statusLines
        .join('')
        .split('\n')
        .filter(line => line.trim() !== '')
        .map(line => JSON.parse(line) as Record<string, unknown>)
    },
    sendControl(payload: string | Record<string, unknown>) {
      const line = typeof payload === 'string' ? payload : JSON.stringify(payload)
      controlStream.write(`${line}\n`)
    },
  }
}

beforeEach(() => {
  expect(vi.isMockFunction(Reflect.get(process, 'kill'))).toBe(true)
  expect(vi.isMockFunction(Reflect.get(process, 'exit'))).toBe(true)
  safetyGuard.forbidden.length = 0
  safetyGuard.setInertKill(undefined)
  safetyGuard.setInertExit(undefined)
})

afterEach(async () => {
  vi.useRealTimers()
  safetyGuard.setInertKill(undefined)
  safetyGuard.setInertExit(undefined)
  expect(vi.isMockFunction(Reflect.get(process, 'kill'))).toBe(true)
  expect(vi.isMockFunction(Reflect.get(process, 'exit'))).toBe(true)
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
  expect(safetyGuard.forbidden).toEqual([])
})

afterAll(() => {
  safetyGuard.restore()
})

describe('createDarwinAssistSupervisorOps, lazy default guards, and bounded sync probes', () => {
  it('resolves default process.kill and process.exit lazily without removing outer suite guards', async () => {
    const lateCalls: Array<readonly [string, number | undefined, string | number | undefined]> = []
    const prevKill = Reflect.get(process, 'kill')
    const prevExit = Reflect.get(process, 'exit')
    try {
      process.kill = (pid: number, sig?: string | number) => {
        lateCalls.push(['kill', pid, sig])
        return true
      }
      process.exit = (code?: string | number | null) => {
        lateCalls.push(['exit', typeof code === 'number' ? code : undefined, undefined])
        return undefined as never
      }

      expect(darwinAssistSupervisorOps.isProcessGroupAlive(990070000)).toBe(true)
      const stderrChunks: string[] = []
      const code = await launchAssistSupervisorCli(
        ['node', '/virtual/assist-supervisor.js'],
        { stderr: { write: (chunk: string) => { stderrChunks.push(chunk) } } },
      )
      expect(code).toBe(2)
      expect(lateCalls).toEqual([
        ['kill', -990070000, 0],
        ['exit', 2, undefined],
      ])
    } finally {
      process.kill = prevKill
      process.exit = prevExit
    }
    expect(vi.isMockFunction(Reflect.get(process, 'kill'))).toBe(true)
    expect(vi.isMockFunction(Reflect.get(process, 'exit'))).toBe(true)
  })

  it('verifies bounded codesign probes across internal-adhoc, public-developer-id, timeout, and null-output failures', () => {
    const validDetail = [
      'Executable=/Applications/Octopus.app/Contents/Helpers/octopus-assist-helper',
      'Identifier=com.octopus.dsh.assist-helper',
      'CodeDirectory v=20500 size=100 flags=0x10000(runtime) hashes=1',
      'TeamIdentifier=TEAM998877',
      'Timestamp=Dec 22, 2026 at 12:00:00 PM',
    ].join('\n')
    const validAdhocReq = 'designated => cdhash H"0123456789abcdef0123456789abcdef01234567"'
    const validPublicReq = 'designated => identifier "com.octopus.dsh.assist-helper" and certificate leaf[subject.OU] = "TEAM998877"'
    const seenTimeouts: number[] = []

    const makeVerifier = (overrides: {
      verifyStatus?: number | null
      verifyStderr?: string | null
      verifyError?: Error
      displayStatus?: number | null
      detail?: string | null
      displayError?: Error
      reqStatus?: number | null
      reqOut?: string | null
      reqErr?: string | null
      reqError?: Error
    }) => {
      const runner: AssistSyncRunner = (_cmd, args, opts) => {
        seenTimeouts.push(opts.timeout)
        if (args[0] === '--verify') {
          return {
            status: 'verifyStatus' in overrides ? (overrides.verifyStatus ?? null) : 0,
            stdout: '',
            stderr: 'verifyStderr' in overrides ? (overrides.verifyStderr ?? null) : 'bad signature ',
            ...(overrides.verifyError === undefined ? {} : { error: overrides.verifyError }),
          }
        }
        if (args[1] === '--verbose=4') {
          return {
            status: 'displayStatus' in overrides ? (overrides.displayStatus ?? null) : 0,
            stdout: '',
            stderr: 'detail' in overrides ? (overrides.detail ?? null) : validDetail,
            ...(overrides.displayError === undefined ? {} : { error: overrides.displayError }),
          }
        }
        return {
          status: 'reqStatus' in overrides ? (overrides.reqStatus ?? null) : 0,
          stdout: 'reqOut' in overrides ? (overrides.reqOut ?? null) : '',
          stderr: 'reqErr' in overrides ? (overrides.reqErr ?? null) : validAdhocReq,
          ...(overrides.reqError === undefined ? {} : { error: overrides.reqError }),
        }
      }
      return createDarwinAssistSupervisorOps({ spawnSync: runner })
    }

    expect(makeVerifier({ verifyStatus: 1 }).verifyHelperSignature('/h', 'internal-adhoc')).toEqual({
      ok: false,
      error: 'codesign --verify --strict failed: bad signature',
    })
    expect(makeVerifier({
      verifyStatus: null,
      verifyStderr: null,
      verifyError: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }),
    }).verifyHelperSignature('/h', 'internal-adhoc')).toEqual({
      ok: false,
      error: 'codesign --verify --strict failed: ETIMEDOUT',
    })
    expect(makeVerifier({ verifyStatus: 1, verifyStderr: '' }).verifyHelperSignature('/h', 'internal-adhoc')).toEqual({
      ok: false,
      error: 'codesign --verify --strict failed: exit status 1',
    })
    expect(makeVerifier({ displayStatus: 1, detail: 'display err ' }).verifyHelperSignature('/h', 'internal-adhoc')).toEqual({
      ok: false,
      error: 'codesign --display failed: display err',
    })
    expect(makeVerifier({ detail: null }).verifyHelperSignature('/h', 'internal-adhoc')).toEqual({
      ok: false,
      error: 'helper signature identifier does not match com.octopus.dsh.assist-helper',
    })
    expect(makeVerifier({ detail: 'Identifier=com.wrong.helper\n' }).verifyHelperSignature('/h', 'internal-adhoc')).toEqual({
      ok: false,
      error: 'helper signature identifier does not match com.octopus.dsh.assist-helper',
    })
    expect(makeVerifier({ reqStatus: 1, reqErr: 'req err ' }).verifyHelperSignature('/h', 'internal-adhoc')).toEqual({
      ok: false,
      error: 'codesign --display -r- failed: req err',
    })
    expect(makeVerifier({ reqOut: null, reqErr: null }).verifyHelperSignature('/h', 'internal-adhoc')).toEqual({
      ok: false,
      error: 'helper signature lacks designated requirement',
    })
    expect(makeVerifier({ reqErr: 'designated => identifier "com.octopus.dsh.assist-helper"' }).verifyHelperSignature('/h', 'internal-adhoc')).toEqual({
      ok: false,
      error: 'internal-adhoc helper lacks cdhash-bound designated requirement',
    })
    expect(makeVerifier({
      reqErr: 'designated => identifier "com.wrong.helper" and certificate leaf = H"e34ae497b96b54fda3640fac16b2d01c26aa83ff"',
    }).verifyHelperSignature('/h', 'internal-adhoc')).toEqual({
      ok: false,
      error: 'internal-adhoc helper lacks cdhash-bound designated requirement',
    })
    expect(makeVerifier({
      reqErr: 'designated => identifier "com.octopus.dsh.assist-helper" and certificate leaf = H"e34ae497b96b54fda3640fac16b2d01c26aa83ff"',
    }).verifyHelperSignature('/h', 'internal-adhoc')).toEqual({ ok: true })
    expect(makeVerifier({ reqErr: validAdhocReq }).verifyHelperSignature('/h', 'internal-adhoc')).toEqual({ ok: true })

    // public-developer-id checks
    expect(makeVerifier({ reqOut: validPublicReq, reqErr: '' }).verifyHelperSignature('/h', 'public-developer-id')).toEqual({
      ok: false,
      error: 'helper TeamIdentifier does not match expected Developer ID team',
    })
    expect(makeVerifier({ reqOut: validPublicReq, reqErr: '' }).verifyHelperSignature('/h', 'public-developer-id', 'OTHERTEAM')).toEqual({
      ok: false,
      error: 'helper TeamIdentifier does not match expected Developer ID team',
    })
    expect(makeVerifier({
      detail: validDetail.replace('flags=0x10000(runtime)', 'flags=0x0(none)'),
      reqOut: validPublicReq,
      reqErr: '',
    }).verifyHelperSignature('/h', 'public-developer-id', 'TEAM998877')).toEqual({
      ok: false,
      error: 'helper lacks hardened runtime flag in public mode',
    })
    expect(makeVerifier({
      detail: validDetail.replace('Timestamp=Dec 22, 2026 at 12:00:00 PM', 'Signature=adhoc'),
      reqOut: validPublicReq,
      reqErr: '',
    }).verifyHelperSignature('/h', 'public-developer-id', 'TEAM998877')).toEqual({
      ok: false,
      error: 'helper lacks secure timestamp in public mode',
    })
    expect(makeVerifier({
      reqOut: 'designated => identifier "com.octopus.dsh.assist-helper"',
      reqErr: '',
    }).verifyHelperSignature('/h', 'public-developer-id', 'TEAM998877')).toEqual({
      ok: false,
      error: 'helper designated requirement does not pin expected TeamIdentifier',
    })
    expect(makeVerifier({
      reqOut: validPublicReq,
      reqErr: '',
    }).verifyHelperSignature('/h', 'public-developer-id', 'TEAM998877')).toEqual({ ok: true })

    expect(seenTimeouts.every(timeout => Number.isInteger(timeout) && timeout > 0 && timeout <= 5_000)).toBe(true)
  })

  it('treats only ESRCH as confirmed group absence (EPERM fails closed), and bounds queryOwnPgid', () => {
    const observedKills: Array<{ readonly target: number; readonly sig: NodeJS.Signals | number | undefined }> = []
    let probeErr: unknown
    const ops = createDarwinAssistSupervisorOps({
      nowMs: () => 5555,
      kill: (target, sig) => {
        observedKills.push({ target, sig })
        if (probeErr !== undefined) throw probeErr
        return true
      },
    })

    expect(ops.nowMs()).toBe(5555)
    expect(Number.isInteger(darwinAssistSupervisorOps.nowMs())).toBe(true)
    expect(ops.isProcessGroupAlive(0)).toBe(false)
    expect(ops.isProcessGroupAlive(-9)).toBe(false)
    expect(ops.isProcessGroupAlive(1.5)).toBe(false)
    expect(ops.isProcessGroupAlive(4321)).toBe(true)
    ops.killTarget(-4321, 'SIGTERM')

    // EPERM and non-ESRCH/non-object errors MUST fail closed as alive (never confirmed absent).
    probeErr = Object.assign(new Error('EPERM'), { code: 'EPERM' })
    expect(ops.isProcessGroupAlive(4321)).toBe(true)
    probeErr = 'unknown-error'
    expect(ops.isProcessGroupAlive(4321)).toBe(true)

    // Only kernel ESRCH confirms absence.
    probeErr = Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
    expect(ops.isProcessGroupAlive(4321)).toBe(false)
    expect(() => { ops.killTarget(-4321, 'SIGKILL') }).not.toThrow()
    expect(observedKills).toEqual([
      { target: -4321, sig: 0 },
      { target: -4321, sig: 'SIGTERM' },
      { target: -4321, sig: 0 },
      { target: -4321, sig: 0 },
      { target: -4321, sig: 0 },
      { target: -4321, sig: 'SIGKILL' },
    ])

    // Bounded queryOwnPgid across Windows, valid POSIX output, ETIMEDOUT, non-positive output, and thrown ps.
    expect(queryOwnPgid({ platform: 'win32', pid: 7777 })).toBe(7777)
    let psTimeout = 0
    expect(queryOwnPgid({
      spawnSync: (_cmd, _args, opts) => {
        psTimeout = opts.timeout
        return { status: 0, stdout: '  9876 \n', stderr: '' }
      },
    })).toBe(9876)
    expect(psTimeout).toBeGreaterThan(0)
    expect(psTimeout).toBeLessThanOrEqual(1_000)
    expect(queryOwnPgid({
      platform: 'darwin',
      pid: 3333,
      spawnSync: () => ({ status: null, stdout: null, stderr: null, error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }) }),
    })).toBe(3333)
    expect(queryOwnPgid({
      platform: 'darwin',
      pid: 3333,
      spawnSync: () => ({ status: 0, stdout: '0\n', stderr: '' }),
    })).toBe(3333)
    expect(queryOwnPgid({
      platform: 'darwin',
      pid: 3333,
      spawnSync: () => { throw new Error('ps unavailable') },
    })).toBe(3333)
    // Default runSyncBounded fallback hits mocked spawnSync guard when spawnSync is omitted on POSIX (caught safely).
    expect(queryOwnPgid({ platform: 'darwin', pid: 4444 })).toBe(4444)
    expect(safetyGuard.forbidden.map(entry => entry.api)).toEqual(['spawnSync'])
    safetyGuard.forbidden.length = 0
  })
})

describe('ChainLivenessWatchdog deterministic virtual-clock behavior', () => {
  it('enforces budget ceilings, monotonic deadlines, consent pausing, grace cancellation, and force-kill idempotency', async () => {
    vi.useFakeTimers()

    expect(() => new ChainLivenessWatchdog(
      { helperHeartbeatMs: 1001, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 500 },
      { nowMs: () => 0, onRevoke: () => {}, onForceKill: () => {}, isChildExited: () => false },
    )).toThrow(/3000 ms ceiling/)

    expect(() => new ChainLivenessWatchdog(
      { helperHeartbeatMs: 1000, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 1501 },
      { nowMs: () => 0, onRevoke: () => {}, onForceKill: () => {}, isChildExited: () => false },
    )).toThrow(/4500 ms ceiling/)

    // 1. Exit during shutdown grace cancels SIGKILL timer and records confirmed termination.
    let now = 1000
    let exited = false
    let forceKills = 0
    const revocations: string[] = []
    const wd1 = new ChainLivenessWatchdog(
      { helperHeartbeatMs: 100, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 200 },
      {
        nowMs: () => now,
        onRevoke: (reason) => { revocations.push(reason) },
        onForceKill: () => { forceKills += 1 },
        isChildExited: () => exited,
      },
    )
    wd1.start()
    wd1.start(25)
    wd1.markChildExited()
    wd1.evaluate()
    now = 1050
    expect(wd1.recordShellPong()).toBe(true)
    expect(wd1.recordDownstreamHeartbeat()).toBe(true)
    wd1.triggerImmediate('explicit-stop')
    wd1.triggerImmediate('shell-pipe-closed')
    expect(wd1.recordShellPong()).toBe(false)
    expect(wd1.recordDownstreamHeartbeat()).toBe(false)
    expect(wd1.verifyLiveAtIngress()).toBe(false)
    wd1.setAwaitingConsent(false)
    expect(wd1.isTerminated()).toBe(false)
    now = 1100
    exited = true
    wd1.markChildExited()
    wd1.markChildExited()
    wd1.evaluate()
    await vi.advanceTimersByTimeAsync(500)
    expect(forceKills).toBe(0)
    expect(wd1.isTerminated()).toBe(true)
    expect(wd1.getReport()).toMatchObject({
      triggeredBy: 'explicit-stop',
      confirmed: true,
      terminatedAtMs: 1100,
    })
    expect(revocations).toEqual(['explicit-stop'])
    wd1.dispose()

    // 2. Grace timer firing when child already exited skips onForceKill and confirms termination.
    now = 2000
    exited = false
    forceKills = 0
    const wd2 = new ChainLivenessWatchdog(
      { helperHeartbeatMs: 100, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 200 },
      { nowMs: () => now, onRevoke: () => {}, onForceKill: () => { forceKills += 1 }, isChildExited: () => exited },
    )
    wd2.triggerImmediate('shell-pipe-closed')
    exited = true
    await vi.advanceTimersByTimeAsync(250)
    expect(forceKills).toBe(0)
    expect(wd2.isTerminated()).toBe(true)

    // 3. Overrun force-kill via evaluate() is idempotent across repeated ticks and confirms once child exits.
    now = 3000
    exited = false
    forceKills = 0
    const wd3 = new ChainLivenessWatchdog(
      { helperHeartbeatMs: 100, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 200 },
      { nowMs: () => now, onRevoke: () => {}, onForceKill: () => { forceKills += 1 }, isChildExited: () => exited },
    )
    wd3.triggerImmediate('explicit-stop')
    now = 3100
    wd3.evaluate()
    now = 3485
    wd3.evaluate()
    wd3.evaluate()
    expect(forceKills).toBe(1)
    expect(wd3.isTerminated()).toBe(false)
    exited = true
    wd3.evaluate()
    expect(wd3.isTerminated()).toBe(true)

    // 4. Dual-expiry attribution, late pong/heartbeat, awaitingConsent, and pre-revocation markChildExited.
    now = 4000
    const rev4: string[] = []
    const wd4 = new ChainLivenessWatchdog(
      { helperHeartbeatMs: 100, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 200 },
      { nowMs: () => now, onRevoke: (r) => { rev4.push(r) }, onForceKill: () => {}, isChildExited: () => false },
    )
    now = 4050
    expect(wd4.recordShellPong()).toBe(true)
    now = 4400
    wd4.evaluate()
    expect(rev4).toEqual(['downstream-heartbeat-miss'])
    wd4.dispose()

    now = 5000
    const rev5: string[] = []
    const wd5 = new ChainLivenessWatchdog(
      { helperHeartbeatMs: 100, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 200 },
      { nowMs: () => now, onRevoke: (r) => { rev5.push(r) }, onForceKill: () => {}, isChildExited: () => false },
    )
    now = 5050
    expect(wd5.recordDownstreamHeartbeat()).toBe(true)
    now = 5400
    wd5.evaluate()
    expect(rev5).toEqual(['shell-hang'])
    wd5.dispose()

    now = 6000
    const rev6: string[] = []
    const wd6 = new ChainLivenessWatchdog(
      { helperHeartbeatMs: 100, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 200 },
      { nowMs: () => now, onRevoke: (r) => { rev6.push(r) }, onForceKill: () => {}, isChildExited: () => true },
    )
    now = 6300
    expect(wd6.recordShellPong()).toBe(false)
    expect(rev6).toEqual(['shell-hang'])
    expect(wd6.isTerminated()).toBe(true)

    now = 7000
    const rev7: string[] = []
    const wd7 = new ChainLivenessWatchdog(
      { helperHeartbeatMs: 100, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 200 },
      { nowMs: () => now, onRevoke: (r) => { rev7.push(r) }, onForceKill: () => {}, isChildExited: () => false },
    )
    now = 7300
    expect(wd7.recordDownstreamHeartbeat()).toBe(false)
    expect(rev7).toEqual(['shell-hang'])
    wd7.dispose()

    now = 8000
    const rev8: string[] = []
    const wd8 = new ChainLivenessWatchdog(
      { helperHeartbeatMs: 100, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 200 },
      { nowMs: () => now, onRevoke: (r) => { rev8.push(r) }, onForceKill: () => {}, isChildExited: () => false },
    )
    now = 8200
    expect(wd8.recordShellPong()).toBe(true)
    now = 8300
    expect(wd8.recordDownstreamHeartbeat()).toBe(false)
    expect(rev8).toEqual(['downstream-heartbeat-miss'])
    wd8.dispose()

    now = 9000
    const rev9: string[] = []
    const wd9 = new ChainLivenessWatchdog(
      { helperHeartbeatMs: 100, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 200 },
      { nowMs: () => now, onRevoke: (r) => { rev9.push(r) }, onForceKill: () => {}, isChildExited: () => false },
    )
    wd9.setAwaitingConsent(true)
    now = 9285
    wd9.evaluate()
    expect(rev9).toEqual(['shell-hang'])
    wd9.dispose()

    now = 10000
    const rev10: string[] = []
    const wd10 = new ChainLivenessWatchdog(
      { helperHeartbeatMs: 100, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 200 },
      { nowMs: () => now, onRevoke: (r) => { rev10.push(r) }, onForceKill: () => {}, isChildExited: () => false },
    )
    wd10.setAwaitingConsent(true)
    now = 10100
    wd10.setAwaitingConsent(false)
    now = 10250
    expect(wd10.recordShellPong()).toBe(true)
    now = 10385
    wd10.evaluate()
    expect(rev10).toEqual(['downstream-heartbeat-miss'])
    wd10.dispose()

    const wd11 = new ChainLivenessWatchdog(
      { helperHeartbeatMs: 100, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 200 },
      { nowMs: () => 11000, onRevoke: () => {}, onForceKill: () => {}, isChildExited: () => true },
    )
    wd11.markChildExited()
    expect(wd11.isTerminated()).toBe(true)
    expect(wd11.getReport()).toBeUndefined()

    now = 12000
    let fk12 = 0
    let ex12 = false
    const wd12 = new ChainLivenessWatchdog(
      { helperHeartbeatMs: 100, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 100 },
      {
        nowMs: () => now,
        onRevoke: () => {},
        onForceKill: () => {
          fk12 += 1
          ex12 = true
        },
        isChildExited: () => ex12,
      },
    )
    wd12.start(10)
    now = 12285
    await vi.advanceTimersByTimeAsync(15)
    expect(wd12.getReport()?.triggeredBy).toBe('shell-hang')
    await vi.advanceTimersByTimeAsync(120)
    expect(fk12).toBe(1)
    expect(wd12.isTerminated()).toBe(true)
  })
})

describe('launchSupervisedAssistHelper in-memory isolation, ownership ordering, and idempotent escalation', () => {
  it('refuses disabled policy with default ops and failed signature with or without detail', () => {
    expect(() => launchSupervisedAssistHelper({
      helperPath: '/virtual/helper',
      helperArgs: [],
      signingMode: 'internal-adhoc',
      policy: resolveAssistPolicyConfig({ guideEnabled: false }),
    })).toThrow(/policy\.guideEnabled is false/)

    const baseOps: AssistSupervisorRuntimeOps = {
      verifyHelperSignature: () => ({ ok: false }),
      nowMs: () => 1000,
      isProcessGroupAlive: () => false,
      killTarget: () => {},
    }
    expect(() => launchSupervisedAssistHelper({
      helperPath: '/virtual/helper',
      helperArgs: [],
      signingMode: 'internal-adhoc',
      policy: makeGuidePolicy(),
      ops: baseOps,
    })).toThrow(/signature invalid/)

    expect(() => launchSupervisedAssistHelper({
      helperPath: '/virtual/helper',
      helperArgs: [],
      signingMode: 'internal-adhoc',
      policy: makeGuidePolicy(),
      ops: { ...baseOps, verifyHelperSignature: () => ({ ok: false, error: 'tampered cdhash' }) },
    })).toThrow(/tampered cdhash/)
  })

  it('registers ownership before initial config write, caps escalation to one SIGTERM and one SIGKILL, and guards closed stdin', async () => {
    vi.useFakeTimers()

    // 1. Pre-isolation positive-PID signalling + stdin throw resilience + at most 1 SIGTERM and 1 SIGKILL + idempotent stop().
    const signals1: Array<{ target: number; sig: NodeJS.Signals }> = []
    let fake1: FakeHelperChild | undefined
    const handle1 = launchSupervisedAssistHelper({
      helperPath: '/virtual/helper',
      helperArgs: ['--flag'],
      helperConfig: { mode: 'guide' },
      signingMode: 'internal-adhoc',
      policy: makeGuidePolicy({ helperShutdownGraceMs: 60 }),
      inheritedFds: [3, 4],
      ops: {
        verifyHelperSignature: () => ({ ok: true }),
        nowMs: () => 1000,
        isProcessGroupAlive: () => false,
        killTarget: (target, sig) => { signals1.push({ target, sig }) },
        spawnHelper: (_cmd, _args, opts) => {
          expect(opts.stdio).toEqual(['pipe', 'pipe', 'pipe', 3, 4])
          expect(opts.detached).toBe(false)
          expect(opts.env).toEqual({ PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: '', TMPDIR: '/tmp' })
          fake1 = createFakeHelperChild({ pid: 52001 })
          return fake1.child
        },
        queryOwnPgid: () => 20001,
        env: {},
      },
    })

    fake1!.stdin!.emit('error', new Error('EPIPE'))
    vi.spyOn(fake1!.stdin!, 'write').mockImplementation(() => { throw new Error('sync EPIPE') })
    vi.spyOn(fake1!.stdin!, 'end').mockImplementation(() => { throw new Error('sync end fail') })

    expect(handle1.confirmSubordinatePgid(20001)).toBe(false)
    expect(handle1.confirmSubordinatePgid(1)).toBe(false)
    expect(handle1.confirmSubordinatePgid(52002)).toBe(false)
    handle1.sendShellPong()
    handle1.sendStop()

    // Calling stop() concurrently joins the same bounded promise and issues at most 1 SIGTERM + 1 SIGKILL.
    const stopA = handle1.stop()
    const stopB = handle1.stop()
    expect(stopA).toBe(stopB)
    await vi.advanceTimersByTimeAsync(300)
    await stopA
    expect(handle1.isAbsenceConfirmed()).toBe(false)
    expect(signals1).toEqual([
      { target: 52001, sig: 'SIGTERM' },
      { target: 52001, sig: 'SIGKILL' },
    ])
    handle1.watchdog.dispose()

    // 2. Initial synchronous config write throws (both Error and non-Error): ownership handlers are STILL registered.
    let fakeInitErr: FakeHelperChild | undefined
    const handleInitErr = launchSupervisedAssistHelper({
      helperPath: '/virtual/helper',
      helperArgs: [],
      helperConfig: { mode: 'guide' },
      signingMode: 'internal-adhoc',
      policy: makeGuidePolicy(),
      ops: {
        verifyHelperSignature: () => ({ ok: true }),
        nowMs: () => 1000,
        isProcessGroupAlive: () => false,
        killTarget: () => {},
        spawnHelper: () => {
          fakeInitErr = createFakeHelperChild({ pid: 52010 })
          fakeInitErr.stdin!.write = () => { throw 'raw-write-fault' }
          return fakeInitErr.child
        },
        queryOwnPgid: () => 20001,
      },
    })
    expect(handleInitErr.initialConfigWriteError?.message).toBe('raw-write-fault')
    expect(fakeInitErr!.child.listenerCount('exit')).toBe(1)
    handleInitErr.watchdog.dispose()

    // 3. sendStop -> sendShellPong -> stop writes stop ONCE (never ERR_STREAM_WRITE_AFTER_END) and sends 1 SIGTERM.
    const signalsEnd: Array<{ target: number; sig: NodeJS.Signals }> = []
    let fakeEnd: FakeHelperChild | undefined
    const handleEnd = launchSupervisedAssistHelper({
      helperPath: '/virtual/helper',
      helperArgs: [],
      helperConfig: { mode: 'guide' },
      signingMode: 'internal-adhoc',
      policy: makeGuidePolicy(),
      ops: {
        verifyHelperSignature: () => ({ ok: true }),
        nowMs: () => 1000,
        isProcessGroupAlive: () => false,
        killTarget: (target, sig) => {
          signalsEnd.push({ target, sig })
          fakeEnd?.emitExit(0)
        },
        spawnHelper: () => {
          fakeEnd = createFakeHelperChild({ pid: 52009 })
          return fakeEnd.child
        },
        queryOwnPgid: () => 20001,
      },
    })
    handleEnd.sendStop()
    handleEnd.sendShellPong()
    handleEnd.sendStop()
    await handleEnd.stop()
    expect(fakeEnd!.stdinChunks.join('').trim().split('\n')).toEqual([
      '{"mode":"guide"}',
      '{"type":"stop"}',
    ])
    expect(signalsEnd).toEqual([{ target: 52009, sig: 'SIGTERM' }])
    handleEnd.watchdog.dispose()

    // 4. Null stdin + spawn error (pid undefined) resolves exited to 1 and sends zero signals.
    const signals2: Array<{ target: number; sig: NodeJS.Signals }> = []
    let fake2: FakeHelperChild | undefined
    const handle2 = launchSupervisedAssistHelper({
      helperPath: '/virtual/helper',
      helperArgs: [],
      helperConfig: { mode: 'guide' },
      signingMode: 'internal-adhoc',
      policy: makeGuidePolicy(),
      ops: {
        verifyHelperSignature: () => ({ ok: true }),
        nowMs: () => 1000,
        isProcessGroupAlive: () => false,
        killTarget: (target, sig) => { signals2.push({ target, sig }) },
        spawnHelper: () => {
          fake2 = createFakeHelperChild({ pid: undefined, hasStdin: false, hasStdout: false })
          return fake2.child
        },
        queryOwnPgid: () => 20001,
      },
    })
    handle2.sendShellPong()
    handle2.sendStop()
    handle2.watchdog.triggerImmediate('explicit-stop')
    fake2!.emitError(new Error('ENOENT'))
    expect(await handle2.exited).toBe(1)
    expect(signals2).toEqual([])
    handle2.watchdog.dispose()

    // 5. Surviving subordinate PGID after child exit with null code exercises group wait loop, single SIGKILL,
    // and retiredPgid caching once group dies.
    let now3 = 5000
    const signals3: Array<{ target: number; sig: NodeJS.Signals }> = []
    let groupAlive3 = true
    let fake3: FakeHelperChild | undefined
    const handle3 = launchSupervisedAssistHelper({
      helperPath: '/virtual/helper',
      helperArgs: [],
      signingMode: 'internal-adhoc',
      policy: makeGuidePolicy({ helperShutdownGraceMs: 40 }),
      ops: {
        verifyHelperSignature: () => ({ ok: true }),
        nowMs: () => {
          now3 += 20
          return now3
        },
        isProcessGroupAlive: () => groupAlive3,
        killTarget: (target, sig) => { signals3.push({ target, sig }) },
        spawnHelper: () => {
          fake3 = createFakeHelperChild({ pid: 52003 })
          return fake3.child
        },
        queryOwnPgid: () => 20001,
      },
    })
    expect(handle3.confirmSubordinatePgid(52003)).toBe(true)
    fake3!.emitExit(null)
    expect(await handle3.exited).toBe(1)
    const stopPromise3 = handle3.stop()
    await vi.advanceTimersByTimeAsync(100)
    await stopPromise3
    expect(signals3).toEqual([
      { target: -52003, sig: 'SIGTERM' },
      { target: -52003, sig: 'SIGKILL' },
    ])
    expect(handle3.isAbsenceConfirmed()).toBe(false)
    groupAlive3 = false
    handle3.watchdog.markChildExited()
    expect(handle3.isAbsenceConfirmed()).toBe(true)
    expect(handle3.watchdog.isTerminated()).toBe(true)
    handle3.watchdog.dispose()
  })
})

describe('executeAssistSupervisorCli protocol stages, fail-closed revocation, and lease ownership', () => {
  it('guards private CLI invocation via launchAssistSupervisorCli without calling process.exit', async () => {
    const stderrChunks: string[] = []
    const exitCodes: number[] = []
    const io: AssistSupervisorCliIo = {
      stderr: { write: (chunk: string) => { stderrChunks.push(chunk) } },
    }

    expect(launchAssistSupervisorCli(['node'], io, (code) => { exitCodes.push(code) })).toBeUndefined()
    expect(launchAssistSupervisorCli(['node', '/app/other.js'], io, (code) => { exitCodes.push(code) })).toBeUndefined()
    expect(await launchAssistSupervisorCli(['node', '/app/assist-supervisor.js'], io, (code) => { exitCodes.push(code) })).toBe(2)
    expect(await launchAssistSupervisorCli(['node', '/app/assist-supervisor.ts'], io, (code) => { exitCodes.push(code) })).toBe(2)
    expect(exitCodes).toEqual([2, 2])
    expect(stderrChunks.join('')).toContain('private supervised child entrypoint')
  })

  it('rejects invalid FD flags, missing OCTOPUS_APP_DATA, default-off policy, and corrupt active-teardown.json via default file streams', async () => {
    const stderrChunks: string[] = []
    const io: AssistSupervisorCliIo = {
      stderr: { write: (chunk: string) => { stderrChunks.push(chunk) } },
    }
    const processStderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    try {
      expect(await executeAssistSupervisorCli([])).toBe(2)
    } finally {
      processStderrSpy.mockRestore()
    }
    expect(await executeAssistSupervisorCli(['--supervised-control-fd', '2'], io)).toBe(2)
    expect(await executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '2'], io)).toBe(2)
    expect(await executeAssistSupervisorCli(['--supervised-control-fd', '3', '--legacy-lock-fd', 'bad'], io)).toBe(2)
    expect(stderrChunks.join('')).toContain('invalid descriptor for --status-fd')
    expect(stderrChunks.join('')).toContain('invalid descriptor for --legacy-lock-fd')

    // Omitting io.runtimeOps with default-off policy fails before any signature/ps/spawn call.
    const defaultOpsCtrl = new PassThrough()
    const defaultOpsStatus: string[] = []
    defaultOpsCtrl.end(`${JSON.stringify({
      type: 'launch',
      helperPath: '/virtual/helper',
      helperArgs: [],
      signingMode: 'internal-adhoc',
      canonicalAppDataDir: '/virtual/app-data',
      policy: { guideEnabled: false },
    })}\n`)
    expect(await executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], {
      env: { OCTOPUS_APP_DATA: '/virtual/app-data' },
      stderr: { write: (chunk: string) => { stderrChunks.push(chunk) } },
      openControlStream: () => defaultOpsCtrl,
      openStatusStream: () => ({
        destroyed: false,
        on: () => {},
        write: (chunk: string) => { defaultOpsStatus.push(chunk) },
        end: () => {},
      }),
      readActiveTeardown: async () => ({ status: 'absent' }),
      acquireLeaseSet: async () => ({
        canonical: new DesktopLease({ fd: 11, close: async () => {} }),
        legacyOverrides: [],
        fds: [11],
        release: async () => {},
      }),
    })).toBe(1)
    expect(defaultOpsStatus.join('')).toContain('policy.guideEnabled is false')

    const missingEnvHarness = createCliHarness({ env: {} })
    missingEnvHarness.controlStream.end()
    expect(await executeAssistSupervisorCli(['--supervised-control-fd', '3'], missingEnvHarness.io)).toBe(1)
    expect(missingEnvHarness.stderrChunks.join('')).toContain('OCTOPUS_APP_DATA is required')

    // Default openControlStream, openStatusStream, and readActiveTeardown on private temp files.
    const dir = await mkdtemp(join(tmpdir(), 'assist-sup-events-'))
    tempDirs.push(dir)
    const tdPath = activeTeardownPath(dir)
    await mkdir(join(dir, 'assist-runs'), { recursive: true })
    await writeFile(tdPath, '{corrupt', 'utf8')
    const ctrlPath = join(dir, 'control.jsonl')
    const statusPath = join(dir, 'status.jsonl')
    await writeFile(ctrlPath, `${JSON.stringify({
      type: 'launch',
      helperPath: join(dir, 'helper'),
      helperArgs: [],
      signingMode: 'internal-adhoc',
      canonicalAppDataDir: dir,
      policy: { guideEnabled: true },
    })}\n`, 'utf8')
    const ctrlFd = openSync(ctrlPath, 'r')
    const statusFd = openSync(statusPath, 'w')
    const fileStderr: string[] = []
    const code = await executeAssistSupervisorCli(
      ['--supervised-control-fd', String(ctrlFd), '--status-fd', String(statusFd)],
      {
        env: { OCTOPUS_APP_DATA: dir },
        stderr: { write: (chunk: string) => { fileStderr.push(chunk) } },
      },
    )
    expect(code).toBe(1)
    expect(await readFile(statusPath, 'utf8')).toContain('active-teardown.json is corrupt')
    expect(fileStderr.join('')).toContain('active-teardown.json is corrupt')
  })

  it('executes full CLI launch, FD remapping, transient FD closure, status forwarding, single worker_result, and clean exit', async () => {
    const harness = createCliHarness({
      childPid: 61001,
      closeFd: (fd) => {
        if (fd === 6) throw new Error('EBADF already closed')
      },
    })

    const runPromise = executeAssistSupervisorCli([
      '--supervised-control-fd', '3',
      '--status-fd', '4',
      '--token-fd', '5',
      '--sentinel-write-fd', '6',
      '--lease-fd', '7',
      '--legacy-lock-fd', '8',
    ], harness.io)

    harness.sendControl('   ')
    harness.sendControl({ type: 'shell_pong' })
    harness.sendControl({ type: 'stop' })
    harness.sendControl({
      type: 'launch',
      helperPath: '/virtual/helper',
      helperArgs: ['--assist'],
      helperConfig: { mode: 'guide', editAllowlist: [{ bundleId: 'untrusted' }] },
      signingMode: 'public-developer-id',
      expectedTeamId: 'TEAM123456',
      canonicalAppDataDir: '/virtual/app-data',
      legacyLockPaths: ['/virtual/legacy.lock', 123],
      policy: makeGuidePolicy(),
    })

    await vi.waitFor(() => { expect(harness.child).toBeDefined() })
    const fakeChild = harness.child!

    expect(harness.closedFds).toEqual([5, 6])
    expect(harness.eventsOrder.slice(0, 3)).toEqual(['spawn-helper', 'close-fd:5', 'close-fd:6'])
    expect(harness.spawnCalls[0]?.stdio).toEqual(['pipe', 'pipe', 'pipe', 7, 8, 5, 6])

    const sentConfig = JSON.parse(fakeChild.stdinChunks.join('').trim()) as Record<string, unknown>
    expect(sentConfig).toMatchObject({
      mode: 'guide',
      canonicalAppDataDir: '/virtual/app-data',
      canonicalLockPath: '/virtual/app-data/agent-desktop.lock',
      leaseFd: 3,
      legacyLockFds: [4],
      tokenFd: 5,
      sentinelWriteFd: 6,
      editAllowlist: [],
      supervisorControlPipe: true,
    })

    harness.sendControl({ type: 'launch', helperPath: '/virtual/second', helperArgs: [], signingMode: 'internal-adhoc', canonicalAppDataDir: '/virtual/app-data', policy: {} })
    harness.emitStatusError(new Error('EPIPE'))

    fakeChild.emitLine('   ')
    fakeChild.emitLine('{bad-json')
    fakeChild.emitLine('null')
    fakeChild.emitLine('[1,2,3]')
    fakeChild.emitLine('42')
    fakeChild.emitLine({ event: 'unknown_event' })

    fakeChild.emitLine({ event: 'helper_started', pgid: 61001, startSec: 1700000000, startUsec: 12345, path: '/virtual/helper' })
    fakeChild.emitLine({ event: 'helper_started', pgid: 61001 })
    fakeChild.emitLine({ event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 })
    fakeChild.emitLine({ event: 'handshake_ready', workerPid: 61002, ticketId: 't-1', sessionId: 's-1' })

    fakeChild.emitLine({ event: 'step_guidance', label: 'Save', instruction: 'Click Save' })
    fakeChild.emitLine({ event: 'step_guidance', label: 123, instruction: null })
    fakeChild.emitLine({ event: 'edit_outcome', ok: true, outcome: 'verified', outcomeCode: 0, controlIdentifier: 'field-1', detail: 'updated' })
    fakeChild.emitLine({ event: 'edit_outcome', ok: false })
    fakeChild.emitLine({ event: 'turn_completed', sessionId: 's-1', turnSeq: 1, outcome: 'completed', verifiedEdits: 1, verifiedActions: 1, summary: 'note updated' })
    fakeChild.emitLine({ event: 'turn_completed' })

    harness.advanceNow(50)
    fakeChild.emitLine({ event: 'heartbeat' })
    harness.sendControl({ type: 'shell_pong' })
    await vi.waitFor(() => { expect(fakeChild.stdinChunks.join('')).toContain('{"type":"shell_pong"}\n') })

    // Terminal worker_result emits once and detaches helperRl so duplicate worker_result or late error cannot conflict.
    fakeChild.emitLine({
      event: 'worker_result',
      sessionId: 's-1',
      outcome: 'failed',
      verifiedEdits: 2,
      summary: 'stopped early',
      error: 'focus lost',
    })
    fakeChild.emitLine({ event: 'worker_result', sessionId: 's-1', outcome: 'completed', verifiedEdits: 9, summary: 'duplicate' })
    fakeChild.emitLine({ event: 'worker_init_failed', error: 'late conflict' })

    harness.setGroupAlive(false)
    fakeChild.emitExit(0)
    expect(await runPromise).toBe(0)

    const statuses = harness.parsedStatus()
    expect(statuses).toEqual([
      {
        type: 'helper_published',
        helperPid: 61001,
        helperPgid: 61001,
        helperStartSec: 1700000000,
        helperStartUsec: 12345,
        helperPath: '/virtual/helper',
      },
      { type: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 },
      { type: 'handshake_ready', workerPid: 61002, ticketId: 't-1', sessionId: 's-1' },
      { type: 'step_guidance', label: 'Save', instruction: 'Click Save' },
      { type: 'step_guidance', label: '', instruction: '' },
      { type: 'edit_outcome', ok: true, outcome: 'verified', outcomeCode: 0, controlIdentifier: 'field-1', detail: 'updated' },
      { type: 'edit_outcome', ok: false, controlIdentifier: '', detail: '' },
      { type: 'turn_completed', sessionId: 's-1', turnSeq: 1, outcome: 'completed', verifiedEdits: 1, verifiedActions: 1, summary: 'note updated' },
      { type: 'turn_completed', sessionId: '', turnSeq: 1, outcome: 'completed', verifiedEdits: 0, verifiedActions: 0, summary: '' },
      { type: 'worker_result', sessionId: 's-1', outcome: 'failed', verifiedEdits: 2, summary: 'stopped early', error: 'focus lost' },
    ])
    expect(harness.eventsOrder.at(-1)).toBe('status-end')

    // Also verify default-fallback worker_result fields on a clean run.
    const hDef = createCliHarness({ childPid: 61009 })
    const pDef = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], hDef.io)
    hDef.sendControl({
      type: 'launch',
      helperPath: '/virtual/helper',
      helperArgs: [],
      signingMode: 'internal-adhoc',
      canonicalAppDataDir: '/virtual/app-data',
      policy: makeGuidePolicy(),
    })
    await vi.waitFor(() => { expect(hDef.child).toBeDefined() })
    hDef.child!.emitLine({ event: 'helper_started', pgid: 61009, startSec: 1, startUsec: 2, path: '/virtual/helper' })
    hDef.child!.emitLine({ event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 })
    hDef.child!.emitLine({ event: 'handshake_ready', workerPid: 61010, ticketId: 't-2', sessionId: 's-2' })
    hDef.child!.emitLine({ event: 'worker_result', error: '' })
    hDef.setGroupAlive(false)
    hDef.child!.emitExit(0)
    expect(await pDef).toBe(0)
    expect(hDef.parsedStatus()).toContainEqual({
      type: 'worker_result',
      sessionId: '',
      outcome: 'completed',
      verifiedEdits: 0,
      summary: '',
    })
  })

  it('enforces sealed .app helper path and intersects policy ceiling without widening', async () => {
    const sealedExec = '/Applications/Octopus.app/Contents/Resources/resources/node'
    const sealedHelper = '/Applications/Octopus.app/Contents/Helpers/octopus-assist-helper'

    const mismatchHarness = createCliHarness({ execPath: sealedExec })
    mismatchHarness.sendControl({
      type: 'launch',
      helperPath: '/tmp/evil-helper',
      helperArgs: [],
      signingMode: 'public-developer-id',
      canonicalAppDataDir: '/virtual/app-data',
      policy: makeGuidePolicy(),
    })
    mismatchHarness.controlStream.end()
    expect(await executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], mismatchHarness.io)).toBe(1)
    expect(mismatchHarness.parsedStatus()).toContainEqual({
      type: 'error',
      reason: 'desktop-assist: caller helperPath does not match sealed .app helper',
    })

    const nonAppHarness = createCliHarness({
      execPath: '/tmp/not-a-bundle/Contents/Resources/resources/node',
      hasStdout: false,
    })
    const nonAppRun = executeAssistSupervisorCli(['--supervised-control-fd', '3'], nonAppHarness.io)
    nonAppHarness.sendControl({
      type: 'launch',
      helperPath: '/virtual/custom-helper',
      helperArgs: [],
      signingMode: 'internal-adhoc',
      canonicalAppDataDir: '/virtual/app-data',
      policy: makeGuidePolicy(),
    })
    await vi.waitFor(() => { expect(nonAppHarness.child).toBeDefined() })
    nonAppHarness.setGroupAlive(false)
    nonAppHarness.child!.emitExit(0)
    expect(await nonAppRun).toBe(0)
    expect(nonAppHarness.leaseReleased).toBe(true)

    const loadedManifests: string[] = []
    const sealedHarness = createCliHarness({
      execPath: sealedExec,
      loadSealedPolicy: (manifestPath) => {
        loadedManifests.push(manifestPath)
        return makeGuidePolicy({ guideEnabled: true, editEnabled: false, editAllowlist: [] })
      },
    })
    const sealedRun = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], sealedHarness.io)
    sealedHarness.sendControl({
      type: 'launch',
      helperPath: sealedHelper,
      helperArgs: [],
      helperConfig: { mode: 'guide' },
      signingMode: 'public-developer-id',
      expectedTeamId: 'TEAM123456',
      canonicalAppDataDir: '/virtual/app-data',
      policy: {
        guideEnabled: true,
        editEnabled: true,
        editAllowlist: [{
          bundleId: 'com.apple.TextEdit',
          signingTeam: 'APPLE',
          minVersion: '1.0',
          maxVersion: '9.0',
          controlRole: 'AXTextArea',
        }],
      },
    })
    await vi.waitFor(() => { expect(sealedHarness.child).toBeDefined() })
    expect(loadedManifests).toEqual(['/Applications/Octopus.app/Contents/Resources/resources/assist/manifest.json'])
    const effectiveCfg = JSON.parse(sealedHarness.child!.stdinChunks.join('').trim()) as Record<string, unknown>
    expect(effectiveCfg.editAllowlist).toEqual([])
    sealedHarness.setGroupAlive(false)
    sealedHarness.child!.emitExit(0)
    expect(await sealedRun).toBe(0)
  })

  it('fails closed synchronously on all watchdog revocations, timeouts, protocol disorder, and init errors even with delayed exit', async () => {
    vi.useFakeTimers()

    const launchPayload = {
      type: 'launch',
      helperPath: '/virtual/helper',
      helperArgs: [],
      signingMode: 'internal-adhoc',
      canonicalAppDataDir: '/virtual/app-data',
      policy: makeGuidePolicy(),
    }
    const started = { event: 'helper_started', pgid: 62001, startSec: 1, startUsec: 2, path: '/virtual/helper' }
    const ready = { event: 'handshake_ready', workerPid: 62010, ticketId: 't-1', sessionId: 's-1' }
    const result = { event: 'worker_result', sessionId: 's-1', outcome: 'completed', verifiedEdits: 2, summary: 'late' }

    // 1. Delayed-exit revocation across shell-timer, expired-pong, downstream heartbeat,
    // explicit stop, EOF, consent timeout, and init-failure.
    const modes = ['shell-timer', 'expired-pong', 'downstream', 'explicit', 'eof', 'consent', 'init-failure', 'init-failure-default'] as const
    for (const mode of modes) {
      const h = createCliHarness({ childPid: 62001, autoExitOnSig: 'none' })
      const run = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], h.io)
      h.sendControl(launchPayload)
      await vi.advanceTimersByTimeAsync(10)
      const c = h.child!
      c.emitLine(started)
      if (mode === 'downstream') c.emitLine(ready)
      if (mode === 'init-failure') c.emitLine({ event: 'worker_init_failed', code: 'INIT_DENIED', error: 'consent denied' })
      if (mode === 'init-failure-default') c.emitLine({ event: 'worker_init_failed' })
      await vi.advanceTimersByTimeAsync(10)

      if (mode === 'shell-timer') h.advanceNow(300)
      if (mode === 'expired-pong') { h.advanceNow(300); h.sendControl({ type: 'shell_pong' }) }
      if (mode === 'downstream') {
        h.advanceNow(150)
        h.sendControl({ type: 'shell_pong' })
        await vi.advanceTimersByTimeAsync(10)
        h.advanceNow(140)
      }
      if (mode === 'explicit') h.sendControl({ type: 'stop' })
      if (mode === 'eof') h.controlStream.end()
      if (mode === 'consent') await vi.advanceTimersByTimeAsync(410)
      await vi.advanceTimersByTimeAsync(20)

      // Helper ignores SIGTERM and emits late readiness/completion; NONE may be forwarded, and lease stays held until exit.
      const before = h.parsedStatus().length
      if (mode !== 'downstream') c.emitLine(ready)
      c.emitLine(result)
      h.sendControl({ type: 'shell_pong' })
      await vi.advanceTimersByTimeAsync(20)

      expect(h.parsedStatus().slice(before)).toEqual([])
      expect(h.leaseReleased).toBe(false)
      expect(h.signals.filter(s => s.sig === 'SIGTERM')).toHaveLength(1)

      h.setGroupAlive(false)
      c.emitExit(0)
      await vi.advanceTimersByTimeAsync(250)
      expect(await run).toBe(0)
      expect(h.leaseReleased).toBe(true)
    }

    // 2. Handshake timeout, invalid PGID, and protocol disorder (early handshake_ready and pre-ready worker_result) fail closed.
    const hTimeout = createCliHarness({ childPid: 62002, autoExitOnSig: 'none' })
    const pTimeout = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], hTimeout.io)
    hTimeout.sendControl(launchPayload)
    await vi.advanceTimersByTimeAsync(160)
    hTimeout.child!.emitLine({ event: 'helper_started', pgid: 62002, startSec: 1, startUsec: 2, path: '/virtual/helper' })
    hTimeout.child!.emitLine(ready)
    hTimeout.setGroupAlive(false)
    hTimeout.child!.emitExit(0)
    await vi.advanceTimersByTimeAsync(20)
    expect(await pTimeout).toBe(0)
    expect(hTimeout.parsedStatus()).toEqual([{
      type: 'error',
      reason: 'helper failed to report helper_started within helperHandshakeTimeoutMs',
    }])

    const hBadPgid = createCliHarness({ childPid: 62003, autoExitOnSig: 'none' })
    const pBadPgid = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], hBadPgid.io)
    hBadPgid.sendControl(launchPayload)
    await vi.advanceTimersByTimeAsync(10)
    hBadPgid.child!.stdout!.write([
      JSON.stringify({ event: 'helper_started', pgid: 'not-a-number' }),
      JSON.stringify({ event: 'helper_started', pgid: 62003, startSec: 1, startUsec: 2, path: '/virtual/helper' }),
      JSON.stringify(ready),
      JSON.stringify(result),
      '',
    ].join('\n'))
    hBadPgid.setGroupAlive(false)
    hBadPgid.child!.emitExit(0)
    await vi.advanceTimersByTimeAsync(20)
    expect(await pBadPgid).toBe(0)
    expect(hBadPgid.parsedStatus()).toEqual([{
      type: 'error',
      reason: 'helper reported invalid subordinate PGID (-1)',
    }])

    // Protocol disorder 1: handshake_ready before helper_started.
    const hEarlyReady = createCliHarness({ childPid: 62004, autoExitOnSig: 'none' })
    const pEarlyReady = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], hEarlyReady.io)
    hEarlyReady.sendControl(launchPayload)
    await vi.advanceTimersByTimeAsync(10)
    hEarlyReady.child!.emitLine(ready)
    await vi.advanceTimersByTimeAsync(10)
    expect(hEarlyReady.leaseReleased).toBe(false)
    expect(hEarlyReady.parsedStatus()).toEqual([{
      type: 'error',
      reason: 'helper emitted handshake_ready before helper_started',
    }])
    hEarlyReady.setGroupAlive(false)
    hEarlyReady.child!.emitExit(0)
    await vi.advanceTimersByTimeAsync(20)
    expect(await pEarlyReady).toBe(0)
    expect(hEarlyReady.leaseReleased).toBe(true)

    // Protocol disorder 2: worker_result during consent before handshake_ready.
    const hEarlyResult = createCliHarness({ childPid: 62005, autoExitOnSig: 'none' })
    const pEarlyResult = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], hEarlyResult.io)
    hEarlyResult.sendControl(launchPayload)
    await vi.advanceTimersByTimeAsync(10)
    hEarlyResult.child!.emitLine({ event: 'helper_started', pgid: 62005, startSec: 1, startUsec: 2, path: '/virtual/helper' })
    hEarlyResult.child!.emitLine(result)
    await vi.advanceTimersByTimeAsync(10)
    expect(hEarlyResult.parsedStatus().map(e => e.type)).toEqual(['helper_published', 'error'])
    expect(hEarlyResult.parsedStatus()[1]?.reason).toBe('helper emitted worker_result before handshake_ready')
    hEarlyResult.setGroupAlive(false)
    hEarlyResult.child!.emitExit(0)
    await vi.advanceTimersByTimeAsync(20)
    expect(await pEarlyResult).toBe(0)

    // 3. Ingress deadline enforcement before timers fire (exact boundary, handshake/consent deadlines,
    // downstream-only expiry, post-result expiry without conflicting error, and slow-consent heartbeat ordering).
    // 3a. helper_started arriving past shell revocation budget (without advancing timers) is rejected synchronously.
    const hStartLateShell = createCliHarness({ childPid: 62011, autoExitOnSig: 'none' })
    const pStartLateShell = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], hStartLateShell.io)
    hStartLateShell.sendControl(launchPayload)
    await vi.advanceTimersByTimeAsync(5)
    hStartLateShell.advanceNow(300)
    hStartLateShell.child!.emitLine({ event: 'helper_started', pgid: 62011, startSec: 1, startUsec: 2, path: '/virtual/helper' })
    expect(hStartLateShell.parsedStatus().map(e => e.type)).toEqual(['error'])
    hStartLateShell.setGroupAlive(false)
    hStartLateShell.child!.emitExit(0)
    await vi.advanceTimersByTimeAsync(20)
    expect(await pStartLateShell).toBe(0)

    // 3b. helper_started arriving at exact handshakeDeadlineMs (while shell is still live) is rejected synchronously.
    const hStartLateHs = createCliHarness({ childPid: 62012, autoExitOnSig: 'none' })
    const pStartLateHs = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], hStartLateHs.io)
    hStartLateHs.sendControl({
      ...launchPayload,
      policy: makeGuidePolicy({ helperHandshakeTimeoutMs: 120, helperHeartbeatMs: 100, helperHeartbeatMissLimit: 3 }),
    })
    await vi.advanceTimersByTimeAsync(5)
    hStartLateHs.advanceNow(120)
    hStartLateHs.child!.emitLine({ event: 'helper_started', pgid: 62012, startSec: 1, startUsec: 2, path: '/virtual/helper' })
    expect(hStartLateHs.parsedStatus()).toEqual([{
      type: 'error',
      reason: 'helper failed to report helper_started within helperHandshakeTimeoutMs',
    }])
    hStartLateHs.setGroupAlive(false)
    hStartLateHs.child!.emitExit(0)
    await vi.advanceTimersByTimeAsync(20)
    expect(await pStartLateHs).toBe(0)

    // 3c. handshake_ready arriving past shell revocation budget OR past consentDeadlineMs (with healthy shell) is rejected synchronously.
    for (const kind of ['shell-expired', 'consent-expired'] as const) {
      const hReadyLate = createCliHarness({ childPid: 62013, autoExitOnSig: 'none' })
      const pReadyLate = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], hReadyLate.io)
      hReadyLate.sendControl({
        ...launchPayload,
        policy: makeGuidePolicy({
          helperHandshakeTimeoutMs: 100,
          confirmationTimeoutMs: 150,
          helperHeartbeatMs: 100,
          helperHeartbeatMissLimit: 3,
        }),
      })
      await vi.advanceTimersByTimeAsync(5)
      hReadyLate.child!.emitLine({ event: 'helper_started', pgid: 62013, startSec: 1, startUsec: 2, path: '/virtual/helper' })
      hReadyLate.child!.emitLine({ event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 })
      if (kind === 'shell-expired') {
        hReadyLate.advanceNow(300)
      } else {
        hReadyLate.advanceNow(150)
        hReadyLate.sendControl({ type: 'shell_pong' })
        await vi.advanceTimersByTimeAsync(2)
        hReadyLate.advanceNow(100)
      }
      hReadyLate.child!.emitLine(ready)
      hReadyLate.child!.emitLine(result)
      expect(hReadyLate.parsedStatus().map(e => e.type)).toEqual(['helper_published', 'native_start_confirmed', 'error'])
      hReadyLate.setGroupAlive(false)
      hReadyLate.child!.emitExit(0)
      await vi.advanceTimersByTimeAsync(20)
      expect(await pReadyLate).toBe(0)
    }

    // 3d. step_guidance, edit_outcome, and worker_result arriving past downstream-only deadline (shell healthy) are rejected synchronously.
    for (const lateEv of [
      { event: 'step_guidance', label: 'Save', instruction: 'Click' },
      { event: 'edit_outcome', ok: true, outcome: 'verified', outcomeCode: 0, controlIdentifier: 'f1', detail: 'ok' },
      result,
    ] as const) {
      const hDownLate = createCliHarness({ childPid: 62014, autoExitOnSig: 'none' })
      const pDownLate = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], hDownLate.io)
      hDownLate.sendControl(launchPayload)
      await vi.advanceTimersByTimeAsync(5)
      hDownLate.child!.emitLine({ event: 'helper_started', pgid: 62014, startSec: 1, startUsec: 2, path: '/virtual/helper' })
      hDownLate.child!.emitLine({ event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 })
      hDownLate.child!.emitLine(ready)
      hDownLate.advanceNow(150)
      hDownLate.sendControl({ type: 'shell_pong' })
      await vi.advanceTimersByTimeAsync(2)
      hDownLate.advanceNow(150)
      hDownLate.child!.emitLine(lateEv)
      expect(hDownLate.parsedStatus().map(e => e.type)).toEqual(['helper_published', 'native_start_confirmed', 'handshake_ready', 'error'])
      hDownLate.setGroupAlive(false)
      hDownLate.child!.emitExit(0)
      await vi.advanceTimersByTimeAsync(20)
      expect(await pDownLate).toBe(0)
    }

    // 3e. On-time worker_result followed by post-completion watchdog expiry revokes lingering child WITHOUT emitting a conflicting error.
    const hPostRes = createCliHarness({ childPid: 62015, autoExitOnSig: 'none' })
    const pPostRes = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], hPostRes.io)
    hPostRes.sendControl(launchPayload)
    await vi.advanceTimersByTimeAsync(5)
    hPostRes.child!.emitLine({ event: 'helper_started', pgid: 62015, startSec: 1, startUsec: 2, path: '/virtual/helper' })
    hPostRes.child!.emitLine({ event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 })
    hPostRes.child!.emitLine(ready)
    hPostRes.child!.emitLine(result)
    hPostRes.advanceNow(310)
    await vi.advanceTimersByTimeAsync(800)
    expect(hPostRes.parsedStatus().map(e => e.type)).toEqual(['helper_published', 'native_start_confirmed', 'handshake_ready', 'worker_result'])
    expect(hPostRes.leaseReleased).toBe(false)
    expect(hPostRes.signals.filter(s => s.sig === 'SIGKILL')).toHaveLength(1)
    hPostRes.setGroupAlive(false)
    hPostRes.child!.emitExit(0)
    await vi.advanceTimersByTimeAsync(20)
    expect(await pPostRes).toBe(1)
    expect(hPostRes.leaseReleased).toBe(true)

    // 3f. Healthy slow Start consent (3 s > 2250 ms heartbeat budget with shell pongs every 375 ms) is NOT aborted
    // by a downstream heartbeat arriving immediately before handshake_ready, while lost shell still revokes.
    for (const consentMode of ['heartbeat-first', 'lost-shell'] as const) {
      const hConsent = createCliHarness({ childPid: 62016, autoExitOnSig: 'none' })
      const pConsent = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], hConsent.io)
      hConsent.sendControl({
        ...launchPayload,
        policy: makeGuidePolicy({
          helperHeartbeatMs: 750,
          helperHeartbeatMissLimit: 3,
          helperHandshakeTimeoutMs: 2000,
          confirmationTimeoutMs: 30000,
          helperShutdownGraceMs: 1500,
        }),
      })
      await vi.advanceTimersByTimeAsync(10)
      hConsent.child!.emitLine({ event: 'helper_started', pgid: 62016, startSec: 1, startUsec: 2, path: '/virtual/helper' })
      for (let i = 0; i < 8; i += 1) {
        hConsent.advanceNow(375)
        if (consentMode !== 'lost-shell') hConsent.sendControl({ type: 'shell_pong' })
        await vi.advanceTimersByTimeAsync(375)
      }
      if (consentMode === 'heartbeat-first') hConsent.child!.emitLine({ event: 'heartbeat' })
      hConsent.child!.emitLine({ event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 })
      hConsent.child!.emitLine(ready)
      expect(hConsent.parsedStatus().some(e => e.type === 'handshake_ready')).toBe(consentMode !== 'lost-shell')
      hConsent.setGroupAlive(false)
      hConsent.child!.emitExit(0)
      await vi.advanceTimersByTimeAsync(1800)
      await pConsent
    }

    // 3g. Live-PID child 'error' is treated as a fault (NOT confirmed exit): stops synchronously,
    // drops same-tick worker_result, holds lease until exit, and settles cleanly in bounded time.
    for (const errMode of ['error-before-pgid', 'error-and-late'] as const) {
      const hChildErr = createCliHarness({ childPid: 62017, autoExitOnSig: 'none' })
      const pChildErr = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], hChildErr.io)
      hChildErr.sendControl(launchPayload)
      await vi.advanceTimersByTimeAsync(10)
      if (errMode === 'error-and-late') {
        hChildErr.child!.emitLine({ event: 'helper_started', pgid: 62017, startSec: 1, startUsec: 2, path: '/virtual/helper' })
        hChildErr.child!.emitLine(ready)
      }
      hChildErr.child!.emitError(Object.assign(new Error('synthetic EIO'), { code: 'EIO' }))
      if (errMode === 'error-and-late') hChildErr.child!.emitLine(result)
      await vi.advanceTimersByTimeAsync(800)
      expect(hChildErr.leaseReleased).toBe(false)
      expect(hChildErr.parsedStatus().map(e => e.type)).not.toContain('worker_result')
      expect(hChildErr.parsedStatus().map(e => e.type)).toContain('error')
      expect(hChildErr.signals.filter(s => s.sig === 'SIGKILL')).toHaveLength(1)
      hChildErr.setGroupAlive(false)
      hChildErr.child!.emitExit(0)
      await vi.advanceTimersByTimeAsync(20)
      expect(await pChildErr).toBe(1)
      expect(hChildErr.leaseReleased).toBe(true)
    }

    // 3h. Control-path shell_pong checks both sides of handshake, consent, and active downstream deadlines
    // before refreshing or forwarding, and never cuts off valid consent pongs.
    const pongModes = [
      'pong-before-handshake',
      'pong-at-handshake',
      'pong-held-consent',
      'pong-at-consent',
      'pong-in-time',
      'pong-at-downstream',
      'pong-after-downstream',
    ] as const
    for (const pMode of pongModes) {
      const hPong = createCliHarness({ childPid: 62020, autoExitOnSig: 'none' })
      const pRun = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], hPong.io)
      hPong.sendControl(launchPayload)
      await vi.advanceTimersByTimeAsync(2)
      const c = hPong.child!
      const stdinTypes: string[] = []
      c.stdin!.on('data', (chunk: string) => {
        for (const line of chunk.split('\n')) {
          if (line.trim() !== '') stdinTypes.push((JSON.parse(line) as { type: string }).type)
        }
      })
      const sendPongAt = async (dt: number): Promise<void> => {
        hPong.advanceNow(dt)
        hPong.sendControl({ type: 'shell_pong' })
        await vi.advanceTimersByTimeAsync(0)
      }
      if (!pMode.endsWith('-handshake')) {
        c.emitLine({ event: 'helper_started', pgid: 62020, startSec: 1, startUsec: 2, path: '/virtual/helper' })
      }
      if (pMode === 'pong-in-time' || pMode.endsWith('-downstream')) {
        c.emitLine({ event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 })
        c.emitLine(ready)
      }
      if (pMode === 'pong-before-handshake') await sendPongAt(149)
      if (pMode === 'pong-at-handshake') await sendPongAt(150)
      if (pMode === 'pong-held-consent') { await sendPongAt(200); await sendPongAt(199) }
      if (pMode === 'pong-at-consent') { await sendPongAt(200); await sendPongAt(200) }
      if (pMode === 'pong-in-time') { await sendPongAt(150); await sendPongAt(149) }
      if (pMode === 'pong-at-downstream') { await sendPongAt(150); await sendPongAt(150) }
      if (pMode === 'pong-after-downstream') { await sendPongAt(150); await sendPongAt(165) }

      const shouldForward = pMode === 'pong-before-handshake' || pMode === 'pong-held-consent' || pMode === 'pong-in-time'
      if (shouldForward) {
        expect(stdinTypes).toEqual(pMode === 'pong-before-handshake' ? ['shell_pong'] : ['shell_pong', 'shell_pong'])
      } else {
        expect(stdinTypes.at(-1)).toBe('stop')
        expect(stdinTypes.filter(t => t === 'shell_pong')).toHaveLength(pMode === 'pong-at-handshake' ? 0 : 1)
      }
      hPong.setGroupAlive(false)
      c.emitExit(0)
      await vi.advanceTimersByTimeAsync(20)
      expect(await pRun).toBe(0)
      expect(hPong.leaseReleased).toBe(true)
    }

    // 3i. Live-PID child fault followed by prompt clean exit(0) STILL returns 1 (while preserving non-zero exit
    // and keeping an already-accepted worker_result separate at exit 0).
    for (const fMode of ['fault-clean-exit', 'fault-nonzero-exit', 'fault-after-result'] as const) {
      const hFaultExit = createCliHarness({ childPid: 62021, autoExitOnSig: 'none' })
      const pFaultExit = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], hFaultExit.io)
      hFaultExit.sendControl(launchPayload)
      await vi.advanceTimersByTimeAsync(5)
      const c = hFaultExit.child!
      c.emitLine({ event: 'helper_started', pgid: 62021, startSec: 1, startUsec: 2, path: '/virtual/helper' })
      c.emitLine({ event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 })
      c.emitLine(ready)
      if (fMode === 'fault-after-result') c.emitLine(result)
      c.emitError(Object.assign(new Error('synthetic EIO'), { code: 'EIO' }))
      if (fMode !== 'fault-after-result') c.emitLine(result)
      hFaultExit.setGroupAlive(false)
      c.emitExit(fMode === 'fault-nonzero-exit' ? 2 : 0)
      await vi.advanceTimersByTimeAsync(20)
      const rc = await pFaultExit
      expect(hFaultExit.leaseReleased).toBe(true)
      if (fMode === 'fault-clean-exit') {
        expect(rc).toBe(1)
        expect(hFaultExit.parsedStatus().map(e => e.type)).toEqual(['helper_published', 'native_start_confirmed', 'handshake_ready', 'error'])
      } else if (fMode === 'fault-nonzero-exit') {
        expect(rc).toBe(2)
      } else {
        expect(rc).toBe(0)
        expect(hFaultExit.parsedStatus().map(e => e.type)).toEqual(['helper_published', 'native_start_confirmed', 'handshake_ready', 'worker_result'])
      }
    }
  })

  it('rejects real-clock delayed readiness and results before timer dispatch while allowing on-time and slow-consent completion', async () => {
    const delaySync = (ms: number): void => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
    }
    const launchPayload = {
      type: 'launch',
      helperPath: '/virtual/helper',
      helperArgs: [],
      signingMode: 'internal-adhoc',
      canonicalAppDataDir: '/virtual/app-data',
      policy: makeGuidePolicy({ helperHeartbeatMs: 100, helperHeartbeatMissLimit: 3, helperShutdownGraceMs: 120 }),
    }
    const started = { event: 'helper_started', pgid: 64001, startSec: 1, startUsec: 2, path: '/virtual/helper' }
    const ready = { event: 'handshake_ready', workerPid: 64010, ticketId: 't-rc', sessionId: 's-rc' }
    const result = { event: 'worker_result', sessionId: 's-rc', outcome: 'completed', verifiedEdits: 1, summary: 'rc' }

    for (const mode of ['on-time', 'late-ready', 'late-downstream', 'heartbeat-during-consent'] as const) {
      const h = createCliHarness({ childPid: 64001, autoExitOnSig: 'none' })
      const io: AssistSupervisorCliIo = {
        ...h.io,
        runtimeOps: { ...h.io.runtimeOps!, nowMs: () => darwinAssistSupervisorOps.nowMs() },
      }
      const run = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], io)
      h.sendControl(launchPayload)
      await vi.waitFor(() => { expect(h.child).toBeDefined() })
      const c = h.child!
      c.emitLine(started)
      c.emitLine({ event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 })
      if (mode === 'on-time' || mode === 'late-downstream') c.emitLine(ready)
      if (mode === 'late-ready') {
        delaySync(318)
      } else if (mode === 'late-downstream' || mode === 'heartbeat-during-consent') {
        await new Promise((r) => { setTimeout(r, 120) })
        h.sendControl({ type: 'shell_pong' })
        await new Promise((r) => { setTimeout(r, 10) })
        delaySync(190)
      }
      if (mode === 'heartbeat-during-consent') c.emitLine({ event: 'heartbeat' })
      if (mode === 'late-ready' || mode === 'heartbeat-during-consent') c.emitLine(ready)
      c.emitLine(result)
      const syncTypes = h.parsedStatus().map(e => e.type)
      if (mode === 'late-ready' || mode === 'late-downstream') {
        expect(syncTypes).not.toContain('worker_result')
      } else {
        expect(syncTypes).toContain('worker_result')
      }
      h.setGroupAlive(false)
      c.emitExit(0)
      await run
    }
  })

  it('ties lease release to confirmed absence (EPERM != ESRCH), bounds never-exiting runs, and handles initial EPIPE', async () => {
    vi.useFakeTimers()

    const launchPayload = {
      type: 'launch',
      helperPath: '/virtual/helper',
      helperArgs: [],
      signingMode: 'internal-adhoc',
      canonicalAppDataDir: '/virtual/app-data',
      policy: makeGuidePolicy(),
    }

    // 1. EPERM vs ESRCH vs surviving group vs control fault vs never-exiting stop vs init-failure-retain.
    for (const mode of ['EPERM', 'ESRCH', 'group-still-live', 'control-fault', 'post-stop-exit', 'init-failure-retain'] as const) {
      const darwinProbe = createDarwinAssistSupervisorOps({
        kill() {
          throw Object.assign(new Error(mode), { code: mode })
        },
      })
      const h = createCliHarness({
        childPid: 63001,
        autoExitOnSig: 'none',
        useDateNow: true,
        ...(['EPERM', 'ESRCH'].includes(mode) ? { isProcessGroupAlive: (pgid: number) => darwinProbe.isProcessGroupAlive(pgid) } : {}),
      })
      let settled = false
      const run = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], h.io).then((code) => {
        settled = true
        return code
      })
      h.sendControl(launchPayload)
      await vi.advanceTimersByTimeAsync(10)
      const c = h.child!
      c.emitLine({ event: 'helper_started', pgid: 63001, startSec: 1, startUsec: 2, path: '/virtual/helper' })

      if (mode === 'control-fault') h.sendControl('{')
      else if (mode === 'post-stop-exit') h.sendControl({ type: 'stop' })
      else if (mode === 'init-failure-retain') c.emitLine({ event: 'worker_init_failed', error: 'init failed' })
      else c.emitExit(0)

      for (let i = 0; i < 10; i += 1) {
        if (mode === 'init-failure-retain') h.sendControl({ type: 'shell_pong' })
        await vi.advanceTimersByTimeAsync(180)
      }

      // Every mode settles cleanly in bounded time with zero dangling timers and at most 1 SIGKILL.
      expect(settled).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
      expect(h.signals.filter(s => s.sig === 'SIGKILL').length).toBeLessThanOrEqual(1)
      expect(h.leaseReleased).toBe(mode === 'ESRCH')
      if (mode !== 'ESRCH') {
        expect(await run).toBe(1)
        expect(h.signals.some(s => s.sig === 'SIGTERM')).toBe(true)
      } else {
        expect(await run).toBe(0)
      }

      // If a still-running child later exits and the group confirms absent, passive cleanup releases the held lease.
      if (['control-fault', 'post-stop-exit', 'init-failure-retain'].includes(mode)) {
        h.setGroupAlive(false)
        c.emitExit(0)
        await vi.advanceTimersByTimeAsync(20)
        expect(h.leaseReleased).toBe(true)
      }
    }

    // 2. Initial synchronous EPIPE during helperConfig write keeps exit listener, signals SIGTERM, and retains lease until exit.
    const hEpipe = createCliHarness({ childPid: 63002, autoExitOnSig: 'none' })
    const origSpawn = hEpipe.io.runtimeOps!.spawnHelper!
    const epipeIo: AssistSupervisorCliIo = {
      ...hEpipe.io,
      runtimeOps: {
        ...hEpipe.io.runtimeOps!,
        spawnHelper: (...args) => {
          const child = origSpawn(...args)
          child.stdin!.write = () => { throw Object.assign(new Error('simulated'), { code: 'EPIPE' }) }
          return child
        },
      },
    }
    const pEpipe = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], epipeIo)
    hEpipe.sendControl({ ...launchPayload, helperConfig: { mode: 'guide' } })
    await vi.advanceTimersByTimeAsync(10)
    expect(hEpipe.child!.child.listenerCount('exit')).toBe(1)
    expect(hEpipe.leaseReleased).toBe(false)
    expect(hEpipe.signals).toEqual([{ target: 63002, sig: 'SIGTERM' }])
    hEpipe.setGroupAlive(false)
    hEpipe.child!.emitExit(1)
    hEpipe.controlStream.end()
    await vi.advanceTimersByTimeAsync(20)
    expect(await pEpipe).toBe(1)
    expect(hEpipe.leaseReleased).toBe(true)

    // 3. Explicit stop with & without helperConfig writes stop ONCE, ignores async EPIPE, and preserves exact ordering.
    for (const withConfig of [false, true]) {
      const hStop = createCliHarness({ childPid: 63010, autoExitOnSig: 'SIGTERM' })
      const pStop = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], hStop.io)
      hStop.sendControl(withConfig ? { ...launchPayload, helperConfig: { mode: 'guide' } } : launchPayload)
      await vi.advanceTimersByTimeAsync(10)
      hStop.child!.stdin!.emit('error', new Error('EPIPE'))
      hStop.child!.emitLine({ event: 'helper_started', pgid: 63010, startSec: 1, startUsec: 2, path: '/virtual/helper' })
      await vi.advanceTimersByTimeAsync(10)
      hStop.sendControl({ type: 'stop' })
      hStop.sendControl({ type: 'shell_pong' })
      await vi.advanceTimersByTimeAsync(20)
      expect(await pStop).toBe(0)
      const lines = hStop.child!.stdinChunks.join('').trim().split('\n')
      expect(lines.at(-1)).toBe('{"type":"stop"}')
      expect(lines).toHaveLength(withConfig ? 2 : 1)
      expect(hStop.eventsOrder).toEqual(['spawn-helper', 'signal:SIGTERM:-63010', 'lease-release', 'status-end'])
    }

    // 4. DesktopLeaseBusyError exits 2 and closes transient FDs; stop fault in finally retains lease while unconfirmed.
    const hBusy = createCliHarness({
      acquireLeaseSet: async () => { throw new DesktopLeaseBusyError() },
    })
    hBusy.sendControl(launchPayload)
    hBusy.controlStream.end()
    expect(await executeAssistSupervisorCli([
      '--supervised-control-fd', '3',
      '--status-fd', '4',
      '--token-fd', '5',
      '--sentinel-write-fd', '6',
    ], hBusy.io)).toBe(2)
    expect(hBusy.closedFds).toEqual([5, 6])
    expect(hBusy.parsedStatus()).toContainEqual({
      type: 'error',
      reason: 'desktop-operation: shared desktop lease is held',
    })

    const hFault = createCliHarness({ childPid: 63020, autoExitOnSig: 'none', throwOnStopKill: true })
    const pFault = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], hFault.io)
    hFault.sendControl(launchPayload)
    await vi.advanceTimersByTimeAsync(10)
    hFault.setStatusDestroyed(true)
    hFault.sendControl('{not-valid-json')
    await vi.advanceTimersByTimeAsync(20)
    expect(await pFault).toBe(1)
    expect(hFault.leaseReleased).toBe(false)

    // 5. Non-Error throw, non-object policy fallback, payload validation errors, and empty control stream.
    const hNonErr = createCliHarness({
      acquireLeaseSet: async () => { throw 'string-fault' },
    })
    hNonErr.sendControl({ ...launchPayload, policy: 'not-an-object' })
    hNonErr.controlStream.end()
    expect(await executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], hNonErr.io)).toBe(1)
    expect(hNonErr.parsedStatus()).toContainEqual({ type: 'error', reason: 'string-fault' })

    for (const [payload, expected] of [
      [{ type: 'launch' }, 'missing helperPath'],
      [{ type: 'launch', helperPath: '/h' }, 'missing helperArgs'],
      [{ type: 'launch', helperPath: '/h', helperArgs: [], signingMode: 'invalid' }, 'invalid signingMode'],
      [{ type: 'launch', helperPath: '/h', helperArgs: [], signingMode: 'internal-adhoc' }, 'missing canonicalAppDataDir'],
      [{ type: 'launch', helperPath: '/h', helperArgs: [], signingMode: 'internal-adhoc', canonicalAppDataDir: '/other' }, 'disagrees with trusted OCTOPUS_APP_DATA'],
    ] as const) {
      const hVal = createCliHarness()
      hVal.sendControl(payload)
      hVal.controlStream.end()
      expect(await executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], hVal.io)).toBe(1)
      expect(hVal.parsedStatus()[0]?.reason).toContain(expected)
    }

    const hEmpty = createCliHarness()
    hEmpty.sendControl('  ')
    hEmpty.controlStream.end()
    expect(await executeAssistSupervisorCli(['--supervised-control-fd', '3'], hEmpty.io)).toBe(2)
  })

  it('relays validated native_start_confirmed and control_event sequences, enforces sealed maxCropPixels/maxCropBytes, and rejects protocol violations', async () => {
    vi.useFakeTimers()
    const baseLaunch = {
      type: 'launch',
      helperPath: '/virtual/helper',
      helperArgs: ['--serve', '-'],
      helperConfig: {
        mode: 'guide',
        /* Attempt to widen beyond sealed policy — supervisor MUST overwrite with ceiling-intersected caps! */
        maxCropPixels: 99_999_999,
        maxCropBytes: 99_999_999,
      },
      signingMode: 'internal-adhoc',
      canonicalAppDataDir: '/virtual/app-data',
      legacyLockPaths: [],
      policy: makeGuidePolicy({
        helperHandshakeTimeoutMs: 500,
        confirmationTimeoutMs: 1_000,
        helperHeartbeatMs: 300,
        helperHeartbeatMissLimit: 3,
        maxCropPixels: 200_000,
        maxCropBytes: 100_000,
      }),
    }

    /* 1a. Positive guide-mode relay (including pre-ready observer_pause -> handshake_ready -> resume -> next -> stop)
       + ceiling-enforced maxCropPixels/maxCropBytes propagation! */
    const hOk = createCliHarness({ childPid: 64100 })
    const pOk = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], hOk.io)
    hOk.sendControl(baseLaunch)
    await vi.advanceTimersByTimeAsync(10)
    const sentConfig = JSON.parse(hOk.child!.stdinChunks[0]!.trim()) as Record<string, unknown>
    expect(sentConfig.maxCropPixels).toBe(200_000)
    expect(sentConfig.maxCropBytes).toBe(100_000)

    hOk.child!.emitLine({ event: 'helper_started', pgid: 64100, startSec: 1, startUsec: 2, path: '/virtual/helper' })
    /* Exercise cross-length 9->10, pre-ready observer_pause, adjacent ns around 2^53 (104.25d), 105d+1ns, and max uint64! */
    hOk.child!.emitLine({ event: 'native_start_confirmed', monotonicNs: '9', revocationSeq: 1, extraSecret: 'drop-me' })
    hOk.child!.emitLine({ event: 'control_event', action: 'observer_pause', monotonicNs: '10', revocationSeq: 2 })
    hOk.child!.emitLine({ event: 'handshake_ready', workerPid: 64101, ticketId: 't-1', sessionId: 'sess_t-1' })
    hOk.child!.emitLine({ event: 'control_event', action: 'resume', monotonicNs: '9007199254740992', revocationSeq: 3 })
    hOk.child!.emitLine({ event: 'control_event', action: 'next', monotonicNs: '9007199254740993', revocationSeq: 3, path: '/drop' })
    hOk.child!.emitLine({ event: 'control_event', action: 'next', monotonicNs: '9007199254740994', revocationSeq: 3 })
    hOk.child!.emitLine({ event: 'control_event', action: 'observer_pause', monotonicNs: '9072000000000001', revocationSeq: 4 })
    hOk.child!.emitLine({ event: 'control_event', action: 'stop', monotonicNs: '18446744073709551615', revocationSeq: 5 })
    hOk.setGroupAlive(false)
    hOk.child!.emitExit(0)
    await vi.advanceTimersByTimeAsync(20)
    expect(await pOk).toBe(0)

    const statuses = hOk.parsedStatus()
    expect(statuses).toContainEqual({ type: 'native_start_confirmed', monotonicNs: '9', revocationSeq: 1 })
    expect(statuses).toContainEqual({ type: 'control_event', action: 'observer_pause', monotonicNs: '10', revocationSeq: 2 })
    expect(statuses).toContainEqual({ type: 'handshake_ready', workerPid: 64101, ticketId: 't-1', sessionId: 'sess_t-1' })
    expect(statuses).toContainEqual({ type: 'control_event', action: 'resume', monotonicNs: '9007199254740992', revocationSeq: 3 })
    expect(statuses).toContainEqual({ type: 'control_event', action: 'next', monotonicNs: '9007199254740993', revocationSeq: 3 })
    expect(statuses).toContainEqual({ type: 'control_event', action: 'next', monotonicNs: '9007199254740994', revocationSeq: 3 })
    expect(statuses).toContainEqual({ type: 'control_event', action: 'observer_pause', monotonicNs: '9072000000000001', revocationSeq: 4 })
    expect(statuses).toContainEqual({ type: 'control_event', action: 'stop', monotonicNs: '18446744073709551615', revocationSeq: 5 })

    /* 1b. Positive edit-mode relay (including pre-ready takeover -> handshake_ready -> resume -> takeover -> stop)
       plus revocation independence from expired grant watchdog! */
    const editLaunch = {
      ...baseLaunch,
      helperConfig: { ...baseLaunch.helperConfig, mode: 'edit' },
    }
    const hEdit = createCliHarness({ childPid: 64102 })
    const pEdit = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], hEdit.io)
    hEdit.sendControl(editLaunch)
    await vi.advanceTimersByTimeAsync(10)
    hEdit.child!.emitLine({ event: 'helper_started', pgid: 64102, startSec: 1, startUsec: 2, path: '/virtual/helper' })
    hEdit.child!.emitLine({ event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 })
    hEdit.child!.emitLine({ event: 'control_event', action: 'takeover', monotonicNs: '200', revocationSeq: 1 })
    hEdit.child!.emitLine({ event: 'handshake_ready', workerPid: 64103, ticketId: 't-e', sessionId: 'sess_t-e' })
    hEdit.child!.emitLine({ event: 'control_event', action: 'resume', monotonicNs: '300', revocationSeq: 2 })
    hEdit.child!.emitLine({ event: 'control_event', action: 'takeover', monotonicNs: '400', revocationSeq: 3 })
    hEdit.child!.emitLine({ event: 'control_event', action: 'stop', monotonicNs: '500', revocationSeq: 4 })
    hEdit.setGroupAlive(false)
    hEdit.child!.emitExit(0)
    await vi.advanceTimersByTimeAsync(20)
    expect(await pEdit).toBe(0)
    expect(hEdit.parsedStatus().filter(s => s.type === 'control_event')).toEqual([
      { type: 'control_event', action: 'takeover', monotonicNs: '200', revocationSeq: 1 },
      { type: 'control_event', action: 'resume', monotonicNs: '300', revocationSeq: 2 },
      { type: 'control_event', action: 'takeover', monotonicNs: '400', revocationSeq: 3 },
      { type: 'control_event', action: 'stop', monotonicNs: '500', revocationSeq: 4 },
    ])

    /* Canonical zero '0' is also accepted losslessly. */
    const hZero = createCliHarness({ childPid: 64105 })
    const pZero = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], hZero.io)
    hZero.sendControl(baseLaunch)
    await vi.advanceTimersByTimeAsync(10)
    hZero.child!.emitLine({ event: 'helper_started', pgid: 64105, startSec: 1, startUsec: 2, path: '/virtual/helper' })
    hZero.child!.emitLine({ event: 'native_start_confirmed', monotonicNs: '0', revocationSeq: 0 })
    hZero.child!.emitLine({ event: 'handshake_ready', workerPid: 64106, ticketId: 't-0', sessionId: 'sess_t-0' })
    hZero.child!.emitLine({ event: 'control_event', action: 'stop', monotonicNs: '0', revocationSeq: 1 })
    hZero.setGroupAlive(false)
    hZero.child!.emitExit(0)
    await vi.advanceTimersByTimeAsync(20)
    expect(await pZero).toBe(0)
    expect(hZero.parsedStatus()).toContainEqual({ type: 'native_start_confirmed', monotonicNs: '0', revocationSeq: 0 })

    /* 2. Negative supervisor checks: lifecycle, state/mode guards, dedup, malformed uint64, and post-stop! */
    const negCases: Array<{
      readonly name: string
      readonly launch?: typeof baseLaunch
      readonly lines: readonly Record<string, unknown>[]
      readonly expectedReason: string
    }> = [
      {
        name: 'duplicate-start',
        lines: [
          { event: 'helper_started', pgid: 64110, startSec: 1, startUsec: 2, path: '/virtual/helper' },
          { event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 1 },
          { event: 'native_start_confirmed', monotonicNs: '120', revocationSeq: 1 },
        ],
        expectedReason: 'invalid or duplicate native_start_confirmed',
      },
      {
        name: 'handshake-without-start',
        lines: [
          { event: 'helper_started', pgid: 64110, startSec: 1, startUsec: 2, path: '/virtual/helper' },
          { event: 'handshake_ready', workerPid: 64111, ticketId: 't-1', sessionId: 'sess_t-1' },
        ],
        expectedReason: 'before native_start_confirmed',
      },
      {
        name: 'handshake-after-stop',
        lines: [
          { event: 'helper_started', pgid: 64110, startSec: 1, startUsec: 2, path: '/virtual/helper' },
          { event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 },
          { event: 'control_event', action: 'stop', monotonicNs: '150', revocationSeq: 1 },
          { event: 'handshake_ready', workerPid: 64111, ticketId: 't-1', sessionId: 'sess_t-1' },
        ],
        expectedReason: 'after stop',
      },
      {
        name: 'pre-ready-next',
        lines: [
          { event: 'helper_started', pgid: 64110, startSec: 1, startUsec: 2, path: '/virtual/helper' },
          { event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 },
          { event: 'control_event', action: 'next', monotonicNs: '110', revocationSeq: 0 },
        ],
        expectedReason: 'control_event (next) in invalid state',
      },
      {
        name: 'pre-ready-resume',
        lines: [
          { event: 'helper_started', pgid: 64110, startSec: 1, startUsec: 2, path: '/virtual/helper' },
          { event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 },
          { event: 'control_event', action: 'observer_pause', monotonicNs: '110', revocationSeq: 1 },
          { event: 'control_event', action: 'resume', monotonicNs: '120', revocationSeq: 2 },
        ],
        expectedReason: 'control_event (resume) in invalid state',
      },
      {
        name: 'resume-without-pause',
        lines: [
          { event: 'helper_started', pgid: 64110, startSec: 1, startUsec: 2, path: '/virtual/helper' },
          { event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 },
          { event: 'handshake_ready', workerPid: 64111, ticketId: 't-1', sessionId: 'sess_t-1' },
          { event: 'control_event', action: 'resume', monotonicNs: '120', revocationSeq: 1 },
        ],
        expectedReason: 'control_event (resume) in invalid state',
      },
      {
        name: 'next-in-edit-mode',
        launch: editLaunch,
        lines: [
          { event: 'helper_started', pgid: 64110, startSec: 1, startUsec: 2, path: '/virtual/helper' },
          { event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 },
          { event: 'handshake_ready', workerPid: 64111, ticketId: 't-1', sessionId: 'sess_t-1' },
          { event: 'control_event', action: 'next', monotonicNs: '120', revocationSeq: 0 },
        ],
        expectedReason: 'control_event (next) in invalid state',
      },
      {
        name: 'takeover-in-guide-mode',
        lines: [
          { event: 'helper_started', pgid: 64110, startSec: 1, startUsec: 2, path: '/virtual/helper' },
          { event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 },
          { event: 'handshake_ready', workerPid: 64111, ticketId: 't-1', sessionId: 'sess_t-1' },
          { event: 'control_event', action: 'takeover', monotonicNs: '120', revocationSeq: 1 },
        ],
        expectedReason: 'control_event (takeover) in invalid state',
      },
      {
        name: 'next-while-paused',
        lines: [
          { event: 'helper_started', pgid: 64110, startSec: 1, startUsec: 2, path: '/virtual/helper' },
          { event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 },
          { event: 'handshake_ready', workerPid: 64111, ticketId: 't-1', sessionId: 'sess_t-1' },
          { event: 'control_event', action: 'observer_pause', monotonicNs: '120', revocationSeq: 1 },
          { event: 'control_event', action: 'next', monotonicNs: '130', revocationSeq: 1 },
        ],
        expectedReason: 'control_event (next) in invalid state',
      },
      {
        name: 'exact-consecutive-next-replay',
        lines: [
          { event: 'helper_started', pgid: 64110, startSec: 1, startUsec: 2, path: '/virtual/helper' },
          { event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 },
          { event: 'handshake_ready', workerPid: 64111, ticketId: 't-1', sessionId: 'sess_t-1' },
          { event: 'control_event', action: 'next', monotonicNs: '120', revocationSeq: 0 },
          { event: 'control_event', action: 'next', monotonicNs: '120', revocationSeq: 0 },
        ],
        expectedReason: 'invalid, duplicate, or non-monotonic sequence metadata',
      },
      {
        name: 'duplicate-observer-pause-while-paused',
        lines: [
          { event: 'helper_started', pgid: 64110, startSec: 1, startUsec: 2, path: '/virtual/helper' },
          { event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 },
          { event: 'control_event', action: 'observer_pause', monotonicNs: '110', revocationSeq: 1 },
          { event: 'control_event', action: 'observer_pause', monotonicNs: '120', revocationSeq: 2 },
        ],
        expectedReason: 'duplicate control_event (observer_pause)',
      },
      {
        name: 'same-generation-resume',
        lines: [
          { event: 'helper_started', pgid: 64110, startSec: 1, startUsec: 2, path: '/virtual/helper' },
          { event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 1 },
          { event: 'handshake_ready', workerPid: 64111, ticketId: 't-1', sessionId: 'sess_t-1' },
          { event: 'control_event', action: 'observer_pause', monotonicNs: '110', revocationSeq: 2 },
          { event: 'control_event', action: 'resume', monotonicNs: '120', revocationSeq: 2 },
        ],
        expectedReason: 'invalid, duplicate, or non-monotonic sequence metadata',
      },
      {
        name: 'stale-pause-replay-at-resume-generation',
        lines: [
          { event: 'helper_started', pgid: 64110, startSec: 1, startUsec: 2, path: '/virtual/helper' },
          { event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 1 },
          { event: 'handshake_ready', workerPid: 64111, ticketId: 't-1', sessionId: 'sess_t-1' },
          { event: 'control_event', action: 'observer_pause', monotonicNs: '110', revocationSeq: 2 },
          { event: 'control_event', action: 'resume', monotonicNs: '120', revocationSeq: 3 },
          { event: 'control_event', action: 'observer_pause', monotonicNs: '120', revocationSeq: 3 },
        ],
        expectedReason: 'invalid, duplicate, or non-monotonic sequence metadata',
      },
      {
        name: 'duplicate-handshake-ready-blocks-next',
        lines: [
          { event: 'helper_started', pgid: 64110, startSec: 1, startUsec: 2, path: '/virtual/helper' },
          { event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 1 },
          { event: 'handshake_ready', workerPid: 64111, ticketId: 't-1', sessionId: 'sess_t-1' },
          { event: 'handshake_ready', workerPid: 64111, ticketId: 't-1', sessionId: 'sess_t-1' },
          { event: 'control_event', action: 'next', monotonicNs: '120', revocationSeq: 1 },
        ],
        expectedReason: 'duplicate handshake_ready',
      },
      {
        name: 'regressing-adjacent-above-2^53',
        lines: [
          { event: 'helper_started', pgid: 64110, startSec: 1, startUsec: 2, path: '/virtual/helper' },
          { event: 'native_start_confirmed', monotonicNs: '9007199254740993', revocationSeq: 1 },
          { event: 'handshake_ready', workerPid: 64111, ticketId: 't-1', sessionId: 'sess_t-1' },
          { event: 'control_event', action: 'next', monotonicNs: '9007199254740992', revocationSeq: 1 },
        ],
        expectedReason: 'invalid, duplicate, or non-monotonic sequence metadata',
      },
      {
        name: 'leading-zero',
        lines: [
          { event: 'helper_started', pgid: 64110, startSec: 1, startUsec: 2, path: '/virtual/helper' },
          { event: 'native_start_confirmed', monotonicNs: '01', revocationSeq: 1 },
        ],
        expectedReason: 'invalid or non-monotonic sequence metadata',
      },
      {
        name: 'signed-plus',
        lines: [
          { event: 'helper_started', pgid: 64110, startSec: 1, startUsec: 2, path: '/virtual/helper' },
          { event: 'native_start_confirmed', monotonicNs: '+10', revocationSeq: 1 },
        ],
        expectedReason: 'invalid or non-monotonic sequence metadata',
      },
      {
        name: 'signed-minus',
        lines: [
          { event: 'helper_started', pgid: 64110, startSec: 1, startUsec: 2, path: '/virtual/helper' },
          { event: 'native_start_confirmed', monotonicNs: '-1', revocationSeq: 1 },
        ],
        expectedReason: 'invalid or non-monotonic sequence metadata',
      },
      {
        name: 'numeric-json-value',
        lines: [
          { event: 'helper_started', pgid: 64110, startSec: 1, startUsec: 2, path: '/virtual/helper' },
          { event: 'native_start_confirmed', monotonicNs: 100, revocationSeq: 1 },
        ],
        expectedReason: 'invalid or non-monotonic sequence metadata',
      },
      {
        name: 'exponent-form',
        lines: [
          { event: 'helper_started', pgid: 64110, startSec: 1, startUsec: 2, path: '/virtual/helper' },
          { event: 'native_start_confirmed', monotonicNs: '1e5', revocationSeq: 1 },
        ],
        expectedReason: 'invalid or non-monotonic sequence metadata',
      },
      {
        name: 'uint64-overflow',
        lines: [
          { event: 'helper_started', pgid: 64110, startSec: 1, startUsec: 2, path: '/virtual/helper' },
          { event: 'native_start_confirmed', monotonicNs: '18446744073709551616', revocationSeq: 1 },
        ],
        expectedReason: 'invalid or non-monotonic sequence metadata',
      },
      {
        name: 'bad-action',
        lines: [
          { event: 'helper_started', pgid: 64110, startSec: 1, startUsec: 2, path: '/virtual/helper' },
          { event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 },
          { event: 'handshake_ready', workerPid: 64111, ticketId: 't-1', sessionId: 'sess_t-1' },
          { event: 'control_event', action: 'invalid_action', monotonicNs: '200', revocationSeq: 1 },
        ],
        expectedReason: 'unsupported action',
      },
      {
        name: 'post-stop-control',
        lines: [
          { event: 'helper_started', pgid: 64110, startSec: 1, startUsec: 2, path: '/virtual/helper' },
          { event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 },
          { event: 'handshake_ready', workerPid: 64111, ticketId: 't-1', sessionId: 'sess_t-1' },
          { event: 'control_event', action: 'stop', monotonicNs: '200', revocationSeq: 2 },
          { event: 'control_event', action: 'resume', monotonicNs: '210', revocationSeq: 2 },
        ],
        expectedReason: 'after stop',
      },
      {
        name: 'malformed-stop-still-terminates',
        lines: [
          { event: 'helper_started', pgid: 64110, startSec: 1, startUsec: 2, path: '/virtual/helper' },
          { event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 },
          { event: 'handshake_ready', workerPid: 64111, ticketId: 't-1', sessionId: 'sess_t-1' },
          { event: 'control_event', action: 'stop', monotonicNs: '00', revocationSeq: 2 },
        ],
        expectedReason: 'invalid, duplicate, or non-monotonic sequence metadata',
      },
    ]

    for (const tc of negCases) {
      const hNeg = createCliHarness({ childPid: 64110 })
      const pNeg = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], hNeg.io)
      hNeg.sendControl(tc.launch ?? baseLaunch)
      await vi.advanceTimersByTimeAsync(10)
      for (const line of tc.lines) {
        hNeg.child!.emitLine(line)
      }
      await vi.advanceTimersByTimeAsync(20)
      await pNeg
      const errEntry = hNeg.parsedStatus().find(s => s.type === 'error')
      expect(typeof errEntry?.reason === 'string' ? errEntry.reason : '', tc.name).toContain(tc.expectedReason)
    }
  })

  it('gates opt-in qualification telemetry on internal-adhoc and forwards validated observer/observation/watchdog events only when opted in', async () => {
    vi.useFakeTimers()
    const makeTelLaunch = (signingMode: 'internal-adhoc' | 'public-developer-id', optIn?: boolean) => ({
      type: 'launch',
      helperPath: '/virtual/helper',
      helperArgs: ['--serve', '-'],
      helperConfig: {
        mode: 'guide',
        ...(optIn === undefined ? {} : { internalQualificationTelemetry: optIn }),
      },
      signingMode,
      ...(signingMode === 'public-developer-id' ? { expectedTeamId: 'TEAM123456' } : {}),
      canonicalAppDataDir: '/virtual/app-data',
      legacyLockPaths: [],
      policy: makeGuidePolicy({
        helperHandshakeTimeoutMs: 500,
        confirmationTimeoutMs: 1_000,
        helperHeartbeatMs: 100,
        helperHeartbeatMissLimit: 2,
      }),
    })

    /* 1. Default (omitted) and public-developer-id (even with optIn=true) MUST stay completely inert! */
    for (const cfg of [
      { label: 'default-off', signingMode: 'internal-adhoc' as const, optIn: undefined },
      { label: 'public-blocked', signingMode: 'public-developer-id' as const, optIn: true },
    ]) {
      const h = createCliHarness({ childPid: 64200 })
      const p = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], h.io)
      h.sendControl(makeTelLaunch(cfg.signingMode, cfg.optIn))
      await vi.advanceTimersByTimeAsync(10)
      const sentCfg = JSON.parse(h.child!.stdinChunks[0]!.trim()) as Record<string, unknown>
      expect(sentCfg.internalQualificationTelemetry, cfg.label).toBe(false)
      h.child!.emitLine({ event: 'helper_started', pgid: 64200, startSec: 1, startUsec: 2, path: '/virtual/helper' })
      h.child!.emitLine({ event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 1 })
      h.child!.emitLine({
        event: 'observer_status',
        monotonicNs: '110',
        controlGeneration: 1,
        observerDisabled: false,
        observerDegradedOrStopped: false,
        editBlocked: false,
      })
      h.child!.emitLine({ event: 'handshake_ready', workerPid: 64201, ticketId: 't-1', sessionId: 'sess_t-1' })
      h.child!.emitLine({
        event: 'observation_sanitized',
        monotonicNs: '120',
        controlGeneration: 1,
        titlesSuppressed: true,
        maskedCropEmitted: false,
        ambiguousTitleRefusal: false,
      })
      h.child!.emitLine({ event: 'heartbeat' })
      h.child!.emitLine({ event: 'worker_result', sessionId: 'sess_t-1', outcome: 'completed', verifiedEdits: 0, summary: 'ok' })
      h.setGroupAlive(false)
      h.child!.emitExit(0)
      await vi.advanceTimersByTimeAsync(20)
      expect(await p, cfg.label).toBe(0)
      const telTypes = h.parsedStatus().filter(s => (
        s.type === 'observer_status' || s.type === 'observation_sanitized' || s.type === 'shell_liveness_telemetry'
      ))
      expect(telTypes, cfg.label).toEqual([])
    }

    /* 2. Opt-in internal-adhoc forwards validated telemetry, drops malformed '0'/non-boolean payloads, and emits stall/revoked! */
    const hOn = createCliHarness({ childPid: 64210, autoExitOnSig: 'none' })
    const pOn = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], hOn.io)
    hOn.sendControl(makeTelLaunch('internal-adhoc', true))
    await vi.advanceTimersByTimeAsync(10)
    const sentOnCfg = JSON.parse(hOn.child!.stdinChunks[0]!.trim()) as Record<string, unknown>
    expect(sentOnCfg.internalQualificationTelemetry).toBe(true)
    hOn.child!.emitLine({ event: 'helper_started', pgid: 64210, startSec: 1, startUsec: 2, path: '/virtual/helper' })
    hOn.child!.emitLine({ event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 1 })
    hOn.child!.emitLine({
      event: 'observer_status',
      monotonicNs: '0',
      controlGeneration: 1,
      observerDisabled: false,
      observerDegradedOrStopped: false,
      editBlocked: false,
    })
    hOn.child!.emitLine({
      event: 'observer_status',
      monotonicNs: '110',
      controlGeneration: 1,
      observerDisabled: false,
      observerDegradedOrStopped: false,
      editBlocked: false,
    })
    hOn.child!.emitLine({ event: 'handshake_ready', workerPid: 64211, ticketId: 't-on', sessionId: 'sess_t-on' })
    hOn.child!.emitLine({
      event: 'observation_sanitized',
      monotonicNs: '120',
      controlGeneration: 1,
      titlesSuppressed: true,
      maskedCropEmitted: false,
      ambiguousTitleRefusal: false,
    })
    hOn.child!.emitLine({ event: 'heartbeat' })
    /* Advance past upstream shell heartbeat budget (200ms) so watchdog triggers real shell-hang stall telemetry! */
    hOn.advanceNow(250)
    await vi.advanceTimersByTimeAsync(250)
    hOn.setGroupAlive(false)
    hOn.child!.emitExit(0)
    await vi.advanceTimersByTimeAsync(20)
    await pOn

    const out = hOn.parsedStatus()
    expect(out).toContainEqual({
      type: 'observer_status',
      monotonicNs: '110',
      controlGeneration: 1,
      observerDisabled: false,
      observerDegradedOrStopped: false,
      editBlocked: false,
    })
    expect(out).toContainEqual({
      type: 'observation_sanitized',
      monotonicNs: '120',
      controlGeneration: 1,
      titlesSuppressed: true,
      maskedCropEmitted: false,
      ambiguousTitleRefusal: false,
    })
    const liveness = out.filter(s => s.type === 'shell_liveness_telemetry')
    expect(liveness.map(e => e.kind)).toEqual(['downstream_heartbeat', 'shell_stall_detected', 'watchdog_revoked'])
    expect(liveness[1]?.pipeRemainedOpen).toBe(true)
  })

  it('drains and forwards helper stderr chunks and relays ui_action_outcome events after readiness', async () => {
    vi.useFakeTimers()
    const h = createCliHarness({ childPid: 64300 })
    const p = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], h.io)
    h.sendControl({
      type: 'launch',
      helperPath: '/virtual/helper',
      helperArgs: ['--serve', '-'],
      helperConfig: { mode: 'edit' },
      signingMode: 'internal-adhoc',
      canonicalAppDataDir: '/virtual/app-data',
      legacyLockPaths: [],
      policy: makeGuidePolicy({ helperHandshakeTimeoutMs: 500, confirmationTimeoutMs: 1_000 }),
    })
    await vi.advanceTimersByTimeAsync(10)
    h.child!.stderr!.write(Buffer.from('[macos-compat] macOS 26.5\nnative stderr line 1\n'))
    h.child!.stderr!.write('[macos-compat] startup banner only\n')
    h.child!.stderr!.write('native stderr line 2')
    h.child!.emitLine({ event: 'helper_started', pgid: 64300, startSec: 1, startUsec: 2, path: '/virtual/helper' })
    h.child!.emitLine({ event: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 1 })
    h.child!.emitLine({ event: 'handshake_ready', workerPid: 64301, ticketId: 't-ui', sessionId: 'sess_t-ui' })
    h.child!.emitLine({
      event: 'ui_action_outcome',
      ok: true,
      action: 'press',
      outcome: 'verified',
      outcomeCode: 5,
      controlIdentifier: 'menubar:File>New Note',
      detail: 'created empty note',
    })
    h.child!.emitLine({
      event: 'ui_action_outcome',
      ok: false,
    })
    h.child!.emitLine({ event: 'worker_result', sessionId: 'sess_t-ui', outcome: 'completed', verifiedEdits: 1, summary: 'done' })
    h.setGroupAlive(false)
    h.child!.emitExit(0)
    await vi.advanceTimersByTimeAsync(20)
    expect(await p).toBe(0)
    const stderrText = h.stderrChunks.join('')
    expect(stderrText).not.toContain('[macos-compat]')
    expect(stderrText).toContain('native stderr line 1\n')
    expect(stderrText).toContain('native stderr line 2\n')
    const uiOutcomes = h.parsedStatus().filter(s => s.type === 'ui_action_outcome')
    expect(uiOutcomes).toEqual([
      {
        type: 'ui_action_outcome',
        ok: true,
        action: 'press',
        outcome: 'verified',
        outcomeCode: 5,
        controlIdentifier: 'menubar:File>New Note',
        detail: 'created empty note',
      },
      {
        type: 'ui_action_outcome',
        ok: false,
        controlIdentifier: '',
        detail: '',
      },
    ])

    /* Late native_start_confirmed extends the post-confirm worker startup window and expires cleanly if handshake_ready never arrives. */
    const hLate = createCliHarness({ childPid: 64302, autoExitOnSig: 'none' })
    const pLate = executeAssistSupervisorCli(['--supervised-control-fd', '3', '--status-fd', '4'], hLate.io)
    hLate.sendControl({
      type: 'launch',
      helperPath: '/virtual/helper',
      helperArgs: ['--serve', '-'],
      helperConfig: { mode: 'edit' },
      signingMode: 'internal-adhoc',
      canonicalAppDataDir: '/virtual/app-data',
      legacyLockPaths: [],
      policy: makeGuidePolicy({
        helperHandshakeTimeoutMs: 200,
        confirmationTimeoutMs: 300,
        helperHeartbeatMs: 500,
        helperHeartbeatMissLimit: 3,
      }),
    })
    await vi.advanceTimersByTimeAsync(10)
    hLate.child!.emitLine({ event: 'helper_started', pgid: 64302, startSec: 1, startUsec: 2, path: '/virtual/helper' })
    hLate.advanceNow(400)
    hLate.sendControl({ type: 'shell_pong' })
    await vi.advanceTimersByTimeAsync(5)
    hLate.child!.emitLine({ event: 'native_start_confirmed', monotonicNs: '200', revocationSeq: 1 })
    /* Advance past original 500ms consent deadline (to 550ms) — extended 400ms post-confirm window must keep run alive! */
    hLate.advanceNow(150)
    await vi.advanceTimersByTimeAsync(150)
    expect(hLate.parsedStatus().some(s => s.type === 'error')).toBe(false)
    /* Advance past extended 400ms post-confirm window -> fires post-confirm startup timeout error! */
    hLate.advanceNow(300)
    await vi.advanceTimersByTimeAsync(300)
    expect(hLate.parsedStatus()).toContainEqual({
      type: 'error',
      reason: 'worker did not complete handshake_ready after native Start confirmation',
    })
    hLate.setGroupAlive(false)
    hLate.child!.emitExit(0)
    await vi.advanceTimersByTimeAsync(20)
    await pLate
  })
})

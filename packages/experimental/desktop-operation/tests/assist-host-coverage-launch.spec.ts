/**
 * Deterministic, wholly in-memory behavior coverage for `DesktopAssistService.launchTask`,
 * `createSentinelSocketPair`, `createDarwinAxCarrierLivenessChannel` injected `deps`, and
 * the native Start / control_event relay protocol in `src/assist-host.ts`.
 *
 * Strict safety: `node:child_process`, `node:net`, `/tmp/octs-*.s` `unlink`, and `process.kill`
 * are completely intercepted in memory before any OS call executes. Zero real child processes,
 * zero real Unix sockets, zero OS signals, zero `/bin/ps` / `/usr/sbin/lsof` / `codesign`, and
 * zero real helper/GUI/network interactions ever occur.
 */
import type { ChildProcess, SpawnOptions, SpawnSyncOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { Server, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import {
  ASSIST_APPROVED_ADAPTER_ID,
  ASSIST_APPROVED_CREDENTIAL_REF,
  ASSIST_APPROVED_MODEL_ID,
  ASSIST_APPROVED_PROVIDER_ID,
  resolveAssistPolicyConfig,
  type DesktopAssistPolicyConfig,
} from '../src/assist-config.ts'
import {
  createDarwinAxCarrierLivenessChannel,
  DEFAULT_DARWIN_TEARDOWN_SENTINEL_MARKER,
  deriveSealedAppBundlePaths,
  DesktopAssistService,
  type CarrierShellLivenessChannel,
  type DesktopAssistHostEvent,
  type DesktopAssistHostOps,
  type DesktopAssistLaunchRequest,
  type LivenessProbeChildHandle,
} from '../src/assist-host.ts'
import {
  activeTeardownPath,
  posixFsTeardownOps,
  type ActiveTeardownRecord,
  type ProcessIdentityProbe,
  type TeardownPlatformOps,
} from '../src/assist-teardown.ts'

/** Synthetic PIDs strictly outside real OS interaction (never passed to `process.kill`). */
const SYNTH_HOST_PGID = 1_900_000_001
const SYNTH_SUP_PID = 2_000_001_001
const SYNTH_HELPER_PID = 2_000_001_002
const SYNTH_WORKER_PID = 2_000_001_003
const SENTINEL_SOCK_RE = /^\/tmp\/octs-[0-9a-f]{14}\.s$/

interface FakeSupervisorChild {
  readonly proc: ChildProcess
  readonly stdout: PassThrough
  readonly stderr: PassThrough
  readonly controlStream: PassThrough
  readonly statusStream: PassThrough
  readonly killSignals: string[]
  readonly receivedControlLines: Record<string, unknown>[]
  setPid(pid: number | undefined): void
  setExitCode(code: number | null): void
  emitStatus(payload: Record<string, unknown>): void
  emitRawStatusLine(line: string): void
  emitExit(code: number | null): void
  emitError(err: Error): void
  waitForLaunchMessage(): Promise<Record<string, unknown>>
  waitForControlMessage(predicate: (msg: Record<string, unknown>) => boolean): Promise<Record<string, unknown>>
}

interface FakeSentinelSocket extends EventEmitter {
  destroyed: boolean
  destroy(): this
  resume(): this
}

const mockState = vi.hoisted(() => ({
  spawnCalls: [] as Array<{
    readonly command: string
    readonly args: readonly string[]
    readonly options: SpawnOptions | undefined
    readonly child: FakeSupervisorChild
  }>,
  spawnHandler: undefined as ((
    command: string,
    args: readonly string[],
    options: SpawnOptions | undefined,
    child: FakeSupervisorChild,
  ) => void) | undefined,
  netMode: 'ok' as 'ok' | 'server-error' | 'server-double-error' | 'client-error',
  failSentinelUnlink: false,
  lastReadSocket: undefined as FakeSentinelSocket | undefined,
  onSocketPairConnected: undefined as (() => void) | undefined,
  failTokenOpenOnce: false,
  throwNonErrorOnTokenOpen: false,
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const forbid = (name: string) => (..._args: unknown[]): never => {
    throw new Error(`assist-host-coverage-launch safety guard: unexpected child_process.${name}()`)
  }
  const makeFakeSupervisor = (): FakeSupervisorChild => {
    const proc = new actual.ChildProcess()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const controlStream = new PassThrough()
    const statusStream = new PassThrough()
    const killSignals: string[] = []
    const receivedControlLines: Record<string, unknown>[] = []
    const controlWaiters: Array<{
      readonly predicate: (msg: Record<string, unknown>) => boolean
      readonly resolve: (msg: Record<string, unknown>) => void
    }> = []
    let launchResolve: ((msg: Record<string, unknown>) => void) | undefined
    const launchPromise = new Promise<Record<string, unknown>>((resolve) => {
      launchResolve = resolve
    })
    let buf = ''
    controlStream.on('data', (chunk: Buffer | string) => {
      buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      let idx = buf.indexOf('\n')
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (line.length > 0) {
          const parsed = JSON.parse(line) as Record<string, unknown>
          receivedControlLines.push(parsed)
          if (parsed.type === 'launch' && launchResolve !== undefined) {
            const r = launchResolve
            launchResolve = undefined
            r(parsed)
          }
          for (let i = controlWaiters.length - 1; i >= 0; i -= 1) {
            const waiter = controlWaiters[i]!
            if (waiter.predicate(parsed)) {
              controlWaiters.splice(i, 1)
              waiter.resolve(parsed)
            }
          }
        }
        idx = buf.indexOf('\n')
      }
    })
    let currentPid: number | undefined = SYNTH_SUP_PID
    let currentExitCode: number | null = null
    Object.defineProperty(proc, 'pid', {
      configurable: true,
      get: () => currentPid,
    })
    Object.defineProperty(proc, 'exitCode', {
      configurable: true,
      get: () => currentExitCode,
    })
    proc.stdout = stdout
    proc.stderr = stderr
    Object.defineProperty(proc, 'stdio', {
      configurable: true,
      value: [null, stdout, stderr, controlStream, statusStream],
    })
    proc.kill = (signal?: NodeJS.Signals | number) => {
      killSignals.push(String(signal ?? 'SIGTERM'))
      return true
    }
    return {
      proc,
      stdout,
      stderr,
      controlStream,
      statusStream,
      killSignals,
      receivedControlLines,
      setPid(pid: number | undefined): void {
        currentPid = pid
      },
      setExitCode(code: number | null): void {
        currentExitCode = code
      },
      emitStatus(payload: Record<string, unknown>): void {
        statusStream.write(`${JSON.stringify(payload)}\n`)
      },
      emitRawStatusLine(line: string): void {
        statusStream.write(`${line}\n`)
      },
      emitExit(code: number | null): void {
        currentExitCode = code
        statusStream.end()
        proc.emit('exit', code, null)
        proc.emit('close', code, null)
      },
      emitError(err: Error): void {
        proc.emit('error', err)
      },
      waitForLaunchMessage(): Promise<Record<string, unknown>> {
        return launchPromise
      },
      waitForControlMessage(predicate: (msg: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
        const existing = receivedControlLines.find(predicate)
        if (existing !== undefined) return Promise.resolve(existing)
        return new Promise<Record<string, unknown>>((resolve) => {
          controlWaiters.push({ predicate, resolve })
        })
      },
    }
  }
  return {
    ...actual,
    spawnSync: ((command: string, args?: readonly string[], _opts?: SpawnSyncOptions) => {
      const argList = args === undefined ? [] : [...args]
      if (
        command === '/bin/ps'
        && argList.length === 4
        && argList[0] === '-o'
        && argList[1] === 'pgid='
        && argList[2] === '-p'
        && argList[3] === String(process.pid)
      ) {
        const stdout = `${String(SYNTH_HOST_PGID)}\n`
        return {
          pid: 0,
          output: [null, stdout, ''],
          stdout,
          stderr: '',
          status: 0,
          signal: null,
        }
      }
      if (command === '/bin/ps' && argList[0] === '-ww' && argList[1] === '-o' && argList[2] === 'pid=,pgid=,lstart=,comm=') {
        // Controlled in-memory empty ancestor response when testing default createDarwinAxCarrierLivenessChannel fallback
        return {
          pid: 0,
          output: [null, '', ''],
          stdout: '',
          stderr: '',
          status: 1,
          signal: null,
        }
      }
      throw new Error(`assist-host-coverage-launch safety guard: unexpected spawnSync(${command} ${argList.join(' ')})`)
    }) as typeof actual.spawnSync,
    spawn: ((command: string, args?: readonly string[], options?: SpawnOptions) => {
      const argList = args === undefined ? [] : [...args]
      const fake = makeFakeSupervisor()
      mockState.spawnCalls.push({ command, args: argList, options, child: fake })
      mockState.spawnHandler?.(command, argList, options, fake)
      return fake.proc
    }) as typeof actual.spawn,
    exec: Object.assign(forbid('exec'), { __promisify__: forbid('exec.__promisify__') }) as typeof actual.exec,
    execFile: Object.assign(forbid('execFile'), { __promisify__: forbid('execFile.__promisify__') }) as typeof actual.execFile,
    execSync: forbid('execSync') as typeof actual.execSync,
    execFileSync: forbid('execFileSync') as typeof actual.execFileSync,
    fork: forbid('fork') as typeof actual.fork,
  }
})

vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:net')>()
  const makeFakeSocket = (): FakeSentinelSocket => {
    const sock = new EventEmitter() as FakeSentinelSocket
    sock.destroyed = false
    sock.destroy = function destroy() {
      if (!sock.destroyed) {
        sock.destroyed = true
        sock.emit('close')
      }
      return sock
    }
    sock.resume = function resume() {
      return sock
    }
    return sock
  }
  const activeServers = new Map<string, (accepted: Socket) => void>()
  const activeServerInstances = new Map<string, Server>()
  return {
    ...actual,
    createServer: ((onConnection?: (socket: Socket) => void) => {
      const server = new EventEmitter() as Server
      let listenedPath: string | undefined
      server.close = (cb?: () => void) => {
        if (listenedPath !== undefined) {
          activeServers.delete(listenedPath)
          activeServerInstances.delete(listenedPath)
          listenedPath = undefined
        }
        cb?.()
        return server
      }
      server.listen = ((...listenArgs: unknown[]) => {
        const sockPath = typeof listenArgs[0] === 'string' ? listenArgs[0] : ''
        const cb = typeof listenArgs[1] === 'function' ? listenArgs[1] as () => void : undefined
        if (!SENTINEL_SOCK_RE.test(sockPath)) {
          throw new Error(`assist-host-coverage-launch safety guard: unexpected net.createServer.listen(${sockPath})`)
        }
        listenedPath = sockPath
        if (mockState.netMode === 'server-error') {
          queueMicrotask(() => {
            server.emit('error', new Error('simulated sentinel server listen error'))
          })
          return server
        }
        if (onConnection !== undefined) {
          activeServers.set(sockPath, onConnection)
          activeServerInstances.set(sockPath, server)
        }
        queueMicrotask(() => {
          cb?.()
        })
        return server
      }) as Server['listen']
      return server
    }) as typeof actual.createServer,
    connect: ((...connectArgs: unknown[]) => {
      const sockPath = typeof connectArgs[0] === 'string' ? connectArgs[0] : ''
      const cb = typeof connectArgs[1] === 'function' ? connectArgs[1] as () => void : undefined
      if (!SENTINEL_SOCK_RE.test(sockPath)) {
        throw new Error(`assist-host-coverage-launch safety guard: unexpected net.connect(${sockPath})`)
      }
      const client = makeFakeSocket()
      const acceptFn = activeServers.get(sockPath)
      const serverInst = activeServerInstances.get(sockPath)
      queueMicrotask(() => {
        const readSocket = makeFakeSocket()
        mockState.lastReadSocket = readSocket
        const origClientDestroy = client.destroy.bind(client)
        client.destroy = () => {
          const res = origClientDestroy()
          if (!readSocket.destroyed) {
            readSocket.emit('end')
          }
          return res
        }
        acceptFn?.(readSocket as Socket)
        if (mockState.netMode === 'client-error' || mockState.netMode === 'server-double-error') {
          client.emit('error', new Error('simulated sentinel client connect error'))
          if (mockState.netMode === 'server-double-error') {
            // Both client.once('error', fail) and server.once('error', fail) are attached;
            // firing server error second exercises `if (settled) return` cleanly with zero unhandled errors.
            serverInst?.emit('error', new Error('secondary sentinel server error'))
          }
          return
        }
        cb?.()
        mockState.onSocketPairConnected?.()
      })
      return client as Socket
    }) as typeof actual.connect,
  }
})

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    unlink: async (filePath: Parameters<typeof actual.unlink>[0]) => {
      if (typeof filePath === 'string' && SENTINEL_SOCK_RE.test(filePath)) {
        if (mockState.failSentinelUnlink) {
          throw new Error('simulated sentinel unlink error')
        }
        return
      }
      return actual.unlink(filePath)
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const filePath = args[0]
      if (typeof filePath === 'string' && filePath.endsWith('.token')) {
        if (mockState.throwNonErrorOnTokenOpen) {
          mockState.throwNonErrorOnTokenOpen = false
          throw 'non-error-token-open-failure'
        }
        if (mockState.failTokenOpenOnce) {
          mockState.failTokenOpenOnce = false
          throw new Error('simulated token open EIO')
        }
      }
      return actual.open(...args)
    },
  }
})

const cleanups: Array<() => Promise<unknown>> = []
let processKillSpy: MockInstance | undefined

beforeEach(() => {
  mockState.spawnCalls.length = 0
  mockState.spawnHandler = undefined
  mockState.netMode = 'ok'
  mockState.failSentinelUnlink = false
  mockState.lastReadSocket = undefined
  mockState.onSocketPairConnected = undefined
  mockState.failTokenOpenOnce = false
  mockState.throwNonErrorOnTokenOpen = false
  processKillSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw new Error('assist-host-coverage-launch safety guard: real process.kill is forbidden')
  })
})

afterEach(async () => {
  vi.useRealTimers()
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

async function makeTempDir(prefix = 'assist-host-cov-l-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function createPresetContext(): Promise<Context> {
  const ctx = new Context()
  ctx.baseUrl = import.meta.url
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(Loader)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentPresetRegistry, { default: 'standard' })
  return ctx
}

function makeEnabledPolicy(overrides: Partial<DesktopAssistPolicyConfig> = {}): DesktopAssistPolicyConfig {
  return resolveAssistPolicyConfig({
    guideEnabled: true,
    editEnabled: true,
    editAllowlist: [{
      bundleId: 'com.example.target',
      signingTeam: 'TEAM123456',
      minVersion: '1.0',
      maxVersion: '2.0',
      controlRole: 'AXTextField',
    }],
    approvedRoutes: [{
      providerId: ASSIST_APPROVED_PROVIDER_ID,
      modelId: ASSIST_APPROVED_MODEL_ID,
      endpointUrl: 'http://127.0.0.1:18080/v1/messages',
      adapterId: ASSIST_APPROVED_ADAPTER_ID,
      credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
      allowLoopbackHttp: true,
    }],
    helperHandshakeTimeoutMs: 3000,
    helperHeartbeatMs: 200,
    helperHeartbeatMissLimit: 3,
    helperShutdownGraceMs: 100,
    confirmationTimeoutMs: 2000,
    replacementReconcileAttemptMs: 500,
    actionBusyTimeoutMs: 50,
    ...overrides,
  })
}

function makeLaunchRequest(
  allowedDocPath: string | undefined,
  overrides: Partial<DesktopAssistLaunchRequest> = {},
): DesktopAssistLaunchRequest {
  return {
    mode: 'guide',
    taskText: 'Guide me through the form',
    targetPid: 4242,
    targetBundleId: 'com.example.target',
    targetSigningTeam: 'TEAM123456',
    targetVersion: '1.5',
    appDisplayName: 'Target App',
    ...(allowedDocPath === undefined ? {} : { allowedDocuments: [allowedDocPath] }),
    ...overrides,
  }
}

interface FakeShellChannel extends CarrierShellLivenessChannel {
  emitPong(): void
  emitClosed(): void
  disposedCount(): number
}

function createFakeShellChannel(): FakeShellChannel {
  const pongs = new Set<() => void>()
  const closes = new Set<() => void>()
  let disposed = 0
  return {
    carrierKind: 'tauri-shell-ipc',
    onVerifiedShellPong(listener) {
      pongs.add(listener)
      return () => { pongs.delete(listener) }
    },
    onShellClosed(listener) {
      closes.add(listener)
      return () => { closes.delete(listener) }
    },
    dispose() {
      disposed += 1
      pongs.clear()
      closes.clear()
    },
    emitPong() {
      for (const cb of [...pongs]) cb()
    },
    emitClosed() {
      for (const cb of [...closes]) cb()
    },
    disposedCount: () => disposed,
  }
}

interface InMemoryTeardownHarness {
  readonly ops: TeardownPlatformOps
  readonly recordedSignals: Array<{ readonly target: number; readonly signal: 'SIGSTOP' | 'SIGTERM' | 'SIGKILL' }>
  setNowMs(ms: number): void
  advanceNowMs(delta: number): void
  markProcessDead(pid: number): void
  setHelperProbeMissing(missing: boolean): void
}

function makeInMemoryTeardownOps(
  sealedNodePath: string,
  sealedHelperPath: string,
  overrides: Partial<TeardownPlatformOps> = {},
): InMemoryTeardownHarness {
  const recordedSignals: Array<{ readonly target: number; readonly signal: 'SIGSTOP' | 'SIGTERM' | 'SIGKILL' }> = []
  let clockMs = 1_700_000_000_000
  const alivePids = new Set<number>([SYNTH_SUP_PID, SYNTH_HELPER_PID])
  let helperProbeMissing = false

  const ops: TeardownPlatformOps = {
    ...posixFsTeardownOps,
    fsyncDirectory: async () => undefined,
    nowMs: () => clockMs,
    sleep: async (ms: number) => { clockMs += ms },
    inspectProcess: (pid: number): ProcessIdentityProbe | undefined => {
      if (!alivePids.has(pid)) return undefined
      if (pid === SYNTH_SUP_PID) {
        return {
          pid,
          pgid: SYNTH_SUP_PID,
          startTime: 'Mon Jan 1 00:00:00 2026',
          executablePath: sealedNodePath,
          alive: true,
          codeSignValid: true,
        }
      }
      if (pid === SYNTH_HELPER_PID) {
        if (helperProbeMissing) return undefined
        return {
          pid,
          pgid: SYNTH_HELPER_PID,
          startTime: 'Mon Jan 1 00:00:01 2026',
          executablePath: sealedHelperPath,
          alive: true,
          codeSignValid: true,
        }
      }
      return undefined
    },
    probeProcessGroupAlive: (pgid: number) => alivePids.has(pgid),
    signalProcess: (target: number, signal: 'SIGSTOP' | 'SIGTERM' | 'SIGKILL') => {
      recordedSignals.push({ target, signal })
      const pid = target < 0 ? -target : target
      if (signal === 'SIGTERM' || signal === 'SIGKILL') {
        alivePids.delete(pid)
      }
      return 'ok'
    },
    waitpidNoHang: (pid: number) => (alivePids.has(pid) ? 'running' : 'exited'),
    scanTokenHolders: async () => ({ complete: true, holders: [] }),
    probeSentinelEof: async () => true,
    probeFlockFree: async () => true,
    ...overrides,
  }
  return {
    ops,
    recordedSignals,
    setNowMs(ms: number): void { clockMs = ms },
    advanceNowMs(delta: number): void { clockMs += delta },
    markProcessDead(pid: number): void { alivePids.delete(pid) },
    setHelperProbeMissing(missing: boolean): void { helperProbeMissing = missing },
  }
}

async function createSealedFixture(baseDir: string): Promise<{
  readonly appDataDir: string
  readonly dshHome: string
  readonly allowedDoc: string
  readonly sealedNodePath: string
  readonly sealedHelperPath: string
}> {
  const appDataDir = join(baseDir, 'app-data')
  const dshHome = join(baseDir, 'dsh-home')
  const allowedDoc = join(baseDir, 'doc.txt')
  const appRoot = join(baseDir, 'FakeOctopus.app')
  const sealedNodePath = join(appRoot, 'Contents/Resources/resources/node')
  const sealed = deriveSealedAppBundlePaths(sealedNodePath)!
  await mkdir(appDataDir, { recursive: true })
  await mkdir(dshHome, { recursive: true })
  await mkdir(join(appRoot, 'Contents/Helpers'), { recursive: true })
  await mkdir(join(appRoot, 'Contents/Resources/resources/harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib'), {
    recursive: true,
  })
  await writeFile(sealed.helperPath, '', 'utf8')
  await writeFile(sealed.supervisorEntry, '', 'utf8')
  await writeFile(sealed.workerEntry, '', 'utf8')
  await writeFile(allowedDoc, 'synthetic document\n', 'utf8')
  return { appDataDir, dshHome, allowedDoc, sealedNodePath, sealedHelperPath: sealed.helperPath }
}

function makeService(
  fixture: {
    readonly appDataDir: string
    readonly dshHome: string
    readonly sealedNodePath: string
  },
  teardownOps: TeardownPlatformOps,
  policyOverrides: Partial<DesktopAssistPolicyConfig> = {},
  opsOverrides: Partial<DesktopAssistHostOps> = {},
): DesktopAssistService {
  const policy = makeEnabledPolicy(policyOverrides)
  return new DesktopAssistService(policy, [], {
    execPath: () => fixture.sealedNodePath,
    env: () => ({ OCTOPUS_APP_DATA: fixture.appDataDir }),
    dshHome: () => fixture.dshHome,
    platform: () => 'darwin',
    arch: () => 'arm64',
    sealedPolicy: policy,
    teardownOps,
    verifyCarrierAncestry: () => true,
    ...opsOverrides,
  })
}

function getLastSupervisorChild(helperPath: string): FakeSupervisorChild {
  for (let i = mockState.spawnCalls.length - 1; i >= 0; i -= 1) {
    const call = mockState.spawnCalls[i]!
    if (call.command === helperPath) {
      return call.child
    }
  }
  throw new Error(`No supervisor spawn recorded for ${helperPath}`)
}

async function readActiveRecordJson(appDataDir: string): Promise<ActiveTeardownRecord> {
  const raw = await readFile(activeTeardownPath(appDataDir), 'utf8')
  return JSON.parse(raw) as ActiveTeardownRecord
}

describe('createDarwinAxCarrierLivenessChannel injected deps & probe timeout edge cases', () => {
  it('uses injected runInitialProbe, caps stdout at 8 KiB, enforces killTimer with throwing kill, and ignores post-dispose close', async () => {
    vi.useFakeTimers()
    const baseDir = await makeTempDir('assist-ax-deps-')
    const sealed = deriveSealedAppBundlePaths(join(baseDir, 'Octopus.app/Contents/Resources/resources/node'))!
    const stdinEmitter = new EventEmitter()
    let probeCount = 0
    const killSignals: string[] = []
    let pongs = 0
    let closes = 0

    const channel = createDarwinAxCarrierLivenessChannel(
      sealed,
      'internal-adhoc',
      undefined,
      100,
      {
        findAncestor: () => ({ pid: SYNTH_SUP_PID, startTime: 'Mon Jan 1 00:00:00 2026' }),
        helperExists: () => true,
        runInitialProbe: () => ({
          status: 0,
          stdout: JSON.stringify({ ok: true, pid: SYNTH_SUP_PID }),
        }),
        inspectAncestor: () => undefined,
        stdin: {
          once: (ev, fn) => stdinEmitter.once(ev, fn),
          off: (ev, fn) => stdinEmitter.off(ev, fn),
        },
        spawnProbe: (): LivenessProbeChildHandle => {
          probeCount += 1
          const stdout = new PassThrough()
          const ee = new EventEmitter()
          let exitCode: number | null = null
          const handle: LivenessProbeChildHandle = {
            get exitCode() { return exitCode },
            signalCode: null,
            stdout,
            kill(sig) {
              killSignals.push(String(sig ?? 'SIGTERM'))
              throw new Error('simulated already-exited SIGKILL')
            },
            once(event, listener) {
              ee.once(event, listener)
              return ee
            },
          }
          if (probeCount === 1) {
            queueMicrotask(() => {
              stdout.write(Buffer.alloc(9_000, 0x20))
              stdout.write(Buffer.from('{"ok":true}\n'))
              exitCode = 0
              ee.emit('exit', 0)
            })
          }
          return handle
        },
      },
    )

    expect(channel).toBeDefined()
    channel!.onVerifiedShellPong(() => { pongs += 1 })
    channel!.onShellClosed(() => { closes += 1 })

    // Tick 1: Probe 1 emits >8KiB malformed output + inspectAncestor returns undefined -> emitClose fires once
    await vi.advanceTimersByTimeAsync(100)
    expect(closes).toBe(1)
    expect(pongs).toBe(0)
    // Post-dispose emitClose via stdin should be a no-op (`if (disposed) return`)
    channel!.dispose?.()
    stdinEmitter.emit('close')
    expect(closes).toBe(1)

    // Second channel: Probe 1 succeeds with 2 chunks (second chunk exceeds 8 KiB cap), Probe 2 hangs past killTimer
    let pongs2 = 0
    let p2Count = 0
    const probe2ExitCode: number | null = null
    const channel2 = createDarwinAxCarrierLivenessChannel(
      sealed,
      'internal-adhoc',
      undefined,
      100,
      {
        findAncestor: () => ({ pid: SYNTH_SUP_PID, startTime: 'Mon Jan 1 00:00:00 2026' }),
        helperExists: () => true,
        runInitialProbe: () => ({
          status: 0,
          stdout: JSON.stringify({ ok: true, pid: SYNTH_SUP_PID }),
        }),
        inspectAncestor: () => ({
          pid: SYNTH_SUP_PID,
          pgid: SYNTH_SUP_PID,
          startTime: 'Mon Jan 1 00:00:00 2026',
          executablePath: sealed.tauriExecutablePath,
          alive: true,
          codeSignValid: true,
        }),
        stdin: {
          once: (ev, fn) => stdinEmitter.once(ev, fn),
          off: (ev, fn) => stdinEmitter.off(ev, fn),
        },
        spawnProbe: (): LivenessProbeChildHandle => {
          p2Count += 1
          const stdout = new PassThrough()
          const ee = new EventEmitter()
          let exitCode: number | null = null
          const handle: LivenessProbeChildHandle = {
            get exitCode() { return p2Count === 2 ? probe2ExitCode : exitCode },
            signalCode: null,
            stdout,
            kill(sig) {
              killSignals.push(String(sig ?? 'SIGTERM'))
              throw new Error('simulated ESRCH on killTimer')
            },
            once(event, listener) {
              ee.once(event, listener)
              return ee
            },
          }
          if (p2Count === 1) {
            queueMicrotask(() => {
              // Chunk 1 is valid JSON padded to 8_200 bytes; chunk 2 is ignored by `if (out.length < 8_192)`
              const validJson = `${JSON.stringify({ ok: true, pid: SYNTH_SUP_PID })}${' '.repeat(8_200)}`
              stdout.write(Buffer.from(validJson))
              stdout.write(Buffer.from('ignored-trailing-garbage'))
              exitCode = 0
              ee.emit('exit', 0)
            })
          }
          return handle
        },
      },
    )
    expect(channel2).toBeDefined()
    channel2!.onVerifiedShellPong(() => { pongs2 += 1 })

    // Tick 1: probe 1 succeeds and emits pong despite chunk 2 exceeding 8_192
    await vi.advanceTimersByTimeAsync(100)
    expect(pongs2).toBe(1)

    // Tick 2: probe 2 starts and hangs for parentDeadlineMs = Math.max(200, 100 + 250) = 350ms
    await vi.advanceTimersByTimeAsync(100)
    expect(p2Count).toBe(2)
    await vi.advanceTimersByTimeAsync(350)
    expect(killSignals).toContain('SIGKILL')
    channel2!.dispose?.()

    // Third channel: killTimer fires when proc.exitCode is already non-null (skips proc.kill)
    const killSignals3: string[] = []
    const channel3 = createDarwinAxCarrierLivenessChannel(
      sealed,
      'internal-adhoc',
      undefined,
      100,
      {
        findAncestor: () => ({ pid: SYNTH_SUP_PID, startTime: 'Mon Jan 1 00:00:00 2026' }),
        helperExists: () => true,
        runInitialProbe: () => ({
          status: 0,
          stdout: JSON.stringify({ ok: true, pid: SYNTH_SUP_PID }),
        }),
        inspectAncestor: () => ({
          pid: SYNTH_SUP_PID,
          pgid: SYNTH_SUP_PID,
          startTime: 'Mon Jan 1 00:00:00 2026',
          executablePath: sealed.tauriExecutablePath,
          alive: true,
          codeSignValid: true,
        }),
        stdin: {
          once: (ev, fn) => stdinEmitter.once(ev, fn),
          off: (ev, fn) => stdinEmitter.off(ev, fn),
        },
        spawnProbe: (): LivenessProbeChildHandle => {
          const ee = new EventEmitter()
          return {
            exitCode: 0,
            signalCode: null,
            stdout: null,
            kill(sig) {
              killSignals3.push(String(sig ?? 'SIGTERM'))
              return true
            },
            once(event, listener) {
              ee.once(event, listener)
              return ee
            },
          }
        },
      },
    )
    expect(channel3).toBeDefined()
    await vi.advanceTimersByTimeAsync(450)
    expect(killSignals3).toEqual([])
    channel3!.dispose?.()
  })
})

describe('DesktopAssistService.launchTask sentinel, channel ownership, and setup races', () => {
  it('disposes own resolved shell channel across inspectCarrierReadiness, refusals, cleanupPartial, and stop()', async () => {
    const baseDir = await makeTempDir('assist-own-chan-')
    const fixture = await createSealedFixture(baseDir)
    const td = makeInMemoryTeardownOps(fixture.sealedNodePath, fixture.sealedHelperPath)
    const createdChannels: FakeShellChannel[] = []
    let returnUndefinedOnce = true

    const service = makeService(fixture, td.ops, {}, {
      resolveAxCarrierLiveness: () => {
        if (returnUndefinedOnce) {
          returnUndefinedOnce = false
          return undefined
        }
        const ch = createFakeShellChannel()
        createdChannels.push(ch)
        return ch
      },
    })

    // 0. Default resolveAxCarrierLiveness fallback (when omitted from ops) fails closed with no Tauri ancestor
    const defaultResolverSvc = makeService(fixture, td.ops)
    expect(defaultResolverSvc.inspectCarrierReadiness('internal-adhoc').shellLivenessChannelAttached).toBe(false)
    const noCarrierLaunch = await defaultResolverSvc.launchTask(makeLaunchRequest(fixture.allowedDoc))
    expect(noCarrierLaunch.ok).toBe(false)
    if (!noCarrierLaunch.ok) expect(noCarrierLaunch.code).toBe('CARRIER_SHELL_LIVENESS_UNAVAILABLE')

    // 1. inspectCarrierReadiness when resolveAxCarrierLiveness returns undefined
    const r0 = service.inspectCarrierReadiness('internal-adhoc')
    expect(r0.shellLivenessChannelAttached).toBe(false)

    // 2. inspectCarrierReadiness probes channel and disposes it immediately
    const r1 = service.inspectCarrierReadiness('internal-adhoc')
    expect(r1.shellLivenessChannelAttached).toBe(true)
    expect(createdChannels[0]!.disposedCount()).toBe(1)

    // 3a. Empty allowedDocuments (INVALID_DOCUMENT_SCOPE) disposes ownShellChannel
    const emptyDoc = await service.launchTask(makeLaunchRequest(undefined, { allowedDocuments: [] }))
    expect(emptyDoc.ok).toBe(false)
    if (!emptyDoc.ok) expect(emptyDoc.code).toBe('INVALID_DOCUMENT_SCOPE')
    expect(createdChannels[1]!.disposedCount()).toBe(1)

    // 3b. Non-canonical allowedDocuments entry (INVALID_DOCUMENT_SCOPE) disposes ownShellChannel
    const invalidDoc = await service.launchTask(makeLaunchRequest('relative/not-allowed.txt'))
    expect(invalidDoc.ok).toBe(false)
    if (!invalidDoc.ok) expect(invalidDoc.code).toBe('INVALID_DOCUMENT_SCOPE')
    expect(createdChannels[2]!.disposedCount()).toBe(1)

    // 4. cleanupPartial disposes ownShellChannel when sentinel setup fails
    mockState.netMode = 'server-double-error'
    mockState.failSentinelUnlink = true
    const netFail = await service.launchTask(makeLaunchRequest(fixture.allowedDoc))
    expect(netFail.ok).toBe(false)
    if (!netFail.ok) {
      expect(netFail.code).toBe('LAUNCH_FAILED')
      expect(netFail.reason).toContain('Failed to prepare run token or sentinel socket')
    }
    expect(createdChannels[3]!.disposedCount()).toBe(1)

    // 5. Successful launch with ownShellChannel disposes it on stop()
    mockState.netMode = 'ok'
    mockState.failSentinelUnlink = false
    mockState.spawnHandler = (_cmd, _args, _opts, child) => {
      void child.waitForLaunchMessage().then(() => {
        child.emitStatus({
          type: 'helper_published',
          helperPid: SYNTH_HELPER_PID,
          helperPgid: SYNTH_HELPER_PID,
          helperPath: fixture.sealedHelperPath,
        })
      })
    }
    const launched = await service.launchTask(makeLaunchRequest(fixture.allowedDoc))
    expect(launched.ok).toBe(true)
    if (!launched.ok) return
    expect(createdChannels[4]!.disposedCount()).toBe(0)
    const stopRes = await launched.stop()
    expect(stopRes.confirmed).toBe(true)
    expect(createdChannels[4]!.disposedCount()).toBe(1)
  })

  it('handles sentinel client connect error, token open non-Error rejection, readSocket error, and disposal before pending-spawn', async () => {
    const baseDir = await makeTempDir('assist-sentinel-err-')
    const fixture = await createSealedFixture(baseDir)
    const td = makeInMemoryTeardownOps(fixture.sealedNodePath, fixture.sealedHelperPath)
    const shellChannel = createFakeShellChannel()
    const service = makeService(fixture, td.ops, {}, { shellLivenessChannel: shellChannel })

    // 1. Sentinel client connect error destroys read & write sockets and returns LAUNCH_FAILED
    mockState.netMode = 'client-error'
    const res1 = await service.launchTask(makeLaunchRequest(fixture.allowedDoc))
    expect(res1.ok).toBe(false)
    if (!res1.ok) {
      expect(res1.code).toBe('LAUNCH_FAILED')
      expect(res1.reason).toContain('simulated sentinel client connect error')
    }

    // 2. Non-Error throw during createRunTokenFile hits `String(error)` branch
    mockState.netMode = 'ok'
    mockState.throwNonErrorOnTokenOpen = true
    const res2 = await service.launchTask(makeLaunchRequest(fixture.allowedDoc))
    expect(res2.ok).toBe(false)
    if (!res2.ok) {
      expect(res2.code).toBe('LAUNCH_FAILED')
      expect(res2.reason).toContain('non-error-token-open-failure')
    }

    // 3. Disposal right after createSentinelSocketPair resolves (before pending-spawn)
    const ctx = await createPresetContext()
    const service3 = makeService(fixture, td.ops, {}, { shellLivenessChannel: shellChannel })
    service3.mountOnContext(ctx)
    mockState.onSocketPairConnected = () => {
      void ctx.fiber.dispose()
    }
    const res3 = await service3.launchTask(makeLaunchRequest(fixture.allowedDoc))
    expect(res3.ok).toBe(false)
    if (!res3.ok) {
      expect(res3.code).toBe('LAUNCH_FAILED')
      expect(res3.reason).toContain('disposed before publishing pending-spawn')
    }

    // 4. DEFAULT_DARWIN_TEARDOWN_SENTINEL_MARKER binds boundSentinel.isEof() and flips true on readSocket error
    mockState.onSocketPairConnected = undefined
    const ctx4 = await createPresetContext()
    const darwinSentinelService = makeService(fixture, DEFAULT_DARWIN_TEARDOWN_SENTINEL_MARKER, {}, {
      shellLivenessChannel: shellChannel,
    })
    darwinSentinelService.mountOnContext(ctx4)
    // Trigger spawn error immediately after pending-spawn so cleanupPartial runs teardownLiveAssistRun on pending-spawn
    mockState.spawnHandler = (cmd, _args, _opts, child) => {
      if (cmd === '/usr/sbin/lsof') {
        // Real POSIX lsof returns exit code 1 with empty stdout/stderr when no process holds the token
        queueMicrotask(() => { child.emitExit(1) })
        return
      }
      // Emit readSocket 'error' so `readSocket.on('error', () => { eof = true })` fires before cleanup probes sentinel
      mockState.lastReadSocket?.emit('error', new Error('simulated peer reset'))
      child.setPid(undefined)
      queueMicrotask(() => { child.emitError(new Error('simulated helper ENOENT')) })
    }
    const res4 = await darwinSentinelService.launchTask(makeLaunchRequest(fixture.allowedDoc))
    expect(res4.ok).toBe(false)
    if (!res4.ok) {
      expect(res4.code).toBe('LAUNCH_FAILED')
      expect(res4.reason).toContain('Failed to spawn supervised helper: simulated helper ENOENT')
    }
    await ctx4.fiber.dispose()
  })

  it('handles missing supervisor PID without spawn error, post-spawn child error, and unexpected outer launch throw', async () => {
    const baseDir = await makeTempDir('assist-spawn-err-')
    const fixture = await createSealedFixture(baseDir)
    const td = makeInMemoryTeardownOps(fixture.sealedNodePath, fixture.sealedHelperPath)
    const shellChannel = createFakeShellChannel()
    const service = makeService(fixture, td.ops, {}, { shellLivenessChannel: shellChannel })

    // 1. spawn returns child with pid === undefined and no error event
    mockState.spawnHandler = (_cmd, _args, _opts, child) => {
      child.setPid(undefined)
    }
    const missingPidRes = await service.launchTask(makeLaunchRequest(fixture.allowedDoc))
    expect(missingPidRes.ok).toBe(false)
    if (!missingPidRes.ok) {
      expect(missingPidRes.code).toBe('LAUNCH_FAILED')
      expect(missingPidRes.reason).toContain('pid=0')
    }

    // 2. Post-spawn child 'error' resolves exited(1) and triggers stop
    mockState.spawnHandler = (_cmd, _args, _opts, child) => {
      void child.waitForLaunchMessage().then(() => {
        child.emitStatus({
          type: 'helper_published',
          helperPid: SYNTH_HELPER_PID,
          helperPgid: SYNTH_HELPER_PID,
          helperPath: fixture.sealedHelperPath,
        })
      })
    }
    const launched = await service.launchTask(makeLaunchRequest(fixture.allowedDoc))
    expect(launched.ok).toBe(true)
    if (!launched.ok) return
    const activeChild = getLastSupervisorChild(fixture.sealedHelperPath)
    activeChild.emitError(new Error('simulated post-spawn pipe error'))
    expect(await launched.exited).toBe(1)
    const stopped = await launched.stop()
    expect(stopped.confirmed).toBe(true)

    // 3. Unexpected Error and non-Error throws inside pending-spawn publish are caught cleanly by outer catch
    const failingTdError = makeInMemoryTeardownOps(fixture.sealedNodePath, fixture.sealedHelperPath, {
      writeTempAndFsync: async () => { throw new Error('disk full during pending-spawn') },
    })
    const svcErr = makeService(fixture, failingTdError.ops, {}, { shellLivenessChannel: shellChannel })
    const outErr = await svcErr.launchTask(makeLaunchRequest(fixture.allowedDoc))
    expect(outErr.ok).toBe(false)
    if (!outErr.ok) {
      expect(outErr.code).toBe('LAUNCH_FAILED')
      expect(outErr.reason).toContain('Unexpected assistance launch error: disk full during pending-spawn')
    }

    const failingTdString = makeInMemoryTeardownOps(fixture.sealedNodePath, fixture.sealedHelperPath, {
      writeTempAndFsync: async () => { throw 'raw-string-write-fault' },
    })
    const svcStr = makeService(fixture, failingTdString.ops, {}, { shellLivenessChannel: shellChannel })
    const outStr = await svcStr.launchTask(makeLaunchRequest(fixture.allowedDoc))
    expect(outStr.ok).toBe(false)
    if (!outStr.ok) {
      expect(outStr.code).toBe('LAUNCH_FAILED')
      expect(outStr.reason).toContain('Unexpected assistance launch error: raw-string-write-fault')
    }
  })
})

describe('DesktopAssistService.launchTask native uint64 event & relay protocol matrix', () => {
  it('relays guide-mode Start, control transitions, step_guidance, and worker_result, then rejects duplicate worker_result', async () => {
    const baseDir = await makeTempDir('assist-relay-guide-')
    const fixture = await createSealedFixture(baseDir)
    const td = makeInMemoryTeardownOps(fixture.sealedNodePath, fixture.sealedHelperPath)
    // Exercise helperProbe === undefined fallback (`helperStartTime` / `helperPath`)
    td.setHelperProbeMissing(true)
    const shellChannel = createFakeShellChannel()
    const service = makeService(fixture, td.ops, {
      maxCropPixels: 1024,
      maxCropBytes: 65_536,
    }, { shellLivenessChannel: shellChannel })

    const events: DesktopAssistHostEvent[] = []
    let launchMsg: Record<string, unknown> | undefined
    mockState.spawnHandler = (_cmd, _args, _opts, child) => {
      void child.waitForLaunchMessage().then((msg) => {
        launchMsg = msg
        child.emitStatus({
          type: 'helper_published',
          helperPid: SYNTH_HELPER_PID,
          helperPgid: SYNTH_HELPER_PID,
        })
      })
    }

    const launched = await service.launchTask(makeLaunchRequest(fixture.allowedDoc, {
      mode: 'guide',
      onEvent: (ev) => { events.push(ev) },
    }))
    expect(launched.ok).toBe(true)
    if (!launched.ok) return

    const helperCfg = launchMsg!.helperConfig as Record<string, unknown>
    expect(helperCfg.maxCropPixels).toBe(1024)
    expect(helperCfg.maxCropBytes).toBe(65_536)
    const ticketId = String(helperCfg.ticketId)
    const boundSessionId = `sess_${ticketId}`
    const child = getLastSupervisorChild(fixture.sealedHelperPath)

    // Blank / non-JSON / non-object / unknown-type lines are silently ignored
    child.emitRawStatusLine('')
    child.emitRawStatusLine('not-json')
    child.emitRawStatusLine('null')
    child.emitRawStatusLine('[1,2]')
    child.emitStatus({ type: 'unknown_future_event', detail: 'ignored' })

    // 1. native_start_confirmed precedes handshake_ready, persists startConfirmed: true, and relays uint64 string monotonicNs
    child.emitStatus({ type: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 })
    // 2. handshake_ready binds sessionId + startConfirmed
    child.emitStatus({
      type: 'handshake_ready',
      ticketId,
      sessionId: boundSessionId,
      workerPid: SYNTH_WORKER_PID,
    })
    const hs = await launched.handshakeReady
    expect(hs).toEqual({ ok: true, workerPid: SYNTH_WORKER_PID, sessionId: boundSessionId })
    const recOnDisk = await readActiveRecordJson(fixture.appDataDir)
    expect(recOnDisk.startConfirmed).toBe(true)
    expect(recOnDisk.sessionId).toBe(boundSessionId)

    // 3. Realistic guide-mode transitions: active -> step_guidance -> next -> observer_pause -> resume -> worker_result
    child.emitStatus({ type: 'step_guidance', label: 'Step 1', instruction: 'Click Save' })
    child.emitStatus({ type: 'step_guidance', label: 123, instruction: null })
    child.emitStatus({ type: 'control_event', action: 'next', monotonicNs: '110', revocationSeq: 0 })
    child.emitStatus({ type: 'control_event', action: 'observer_pause', monotonicNs: '120', revocationSeq: 1 })
    child.emitStatus({ type: 'control_event', action: 'resume', monotonicNs: '130', revocationSeq: 2 })
    child.emitStatus({ type: 'turn_completed', sessionId: boundSessionId, turnSeq: 1, outcome: 'completed', verifiedEdits: 1, verifiedActions: 1, summary: 'turn 1 ok' })
    child.emitStatus({ type: 'turn_completed' })

    // 4. worker_result with explicit error string (arrives before any stop)
    child.emitStatus({
      type: 'worker_result',
      sessionId: boundSessionId,
      outcome: 'partial',
      verifiedEdits: 0,
      summary: 'guide completed with warning',
      error: 'trailing warning',
    })
    const terminal = await launched.result
    expect(terminal).toEqual({
      sessionId: boundSessionId,
      outcome: 'partial',
      verifiedEdits: 0,
      summary: 'guide completed with warning',
      error: 'trailing warning',
    })

    // Mark helper exited before duplicate worker_result triggers abortOnLinkageViolation -> stop()
    td.markProcessDead(SYNTH_HELPER_PID)
    // 5. Duplicate worker_result triggers SESSION_LINKAGE_CONFLICT, ignores/rejects subsequent events
    const stopAfterDup = child.waitForControlMessage(m => m.type === 'stop')
    child.emitStatus({
      type: 'worker_result',
      sessionId: boundSessionId,
      outcome: 'completed',
      verifiedEdits: 0,
      summary: 'duplicate',
    })
    await stopAfterDup
    // Events emitted after terminal/linkage violation are rejected or dropped without forwarding
    child.emitStatus({ type: 'native_start_confirmed', monotonicNs: '999', revocationSeq: 9 })
    child.emitStatus({ type: 'control_event', action: 'next', monotonicNs: '999', revocationSeq: 9 })
    child.emitStatus({ type: 'step_guidance', label: 'dropped', instruction: 'dropped' })
    child.emitStatus({ type: 'edit_outcome', ok: true, controlIdentifier: 'dropped', detail: 'dropped' })
    child.emitStatus({ type: 'turn_completed', sessionId: boundSessionId, turnSeq: 2, outcome: 'completed', verifiedEdits: 0, verifiedActions: 0, summary: 'dropped' })
    child.emitStatus({ type: 'worker_result', sessionId: boundSessionId, outcome: 'dropped' })
    child.emitStatus({ type: 'helper_published', helperPid: SYNTH_HELPER_PID, helperPgid: SYNTH_HELPER_PID })

    const stopRes = await launched.stop()
    // SQLite DB is absent while bound session has pending confirmation -> returns confirmed: false and schedules retry
    expect(stopRes.confirmed).toBe(false)
    expect(stopRes.reason).toContain('durable SQLite teardown confirmation is pending')

    expect(events.map(e => e.type)).toEqual([
      'native_start_confirmed',
      'step_guidance',
      'step_guidance',
      'control_event',
      'control_event',
      'control_event',
      'turn_completed',
      'turn_completed',
      'worker_result',
    ])
    const actions = events
      .filter((e): e is Extract<DesktopAssistHostEvent, { type: 'control_event' }> => e.type === 'control_event')
      .map(e => e.action)
    expect(actions).toEqual(['next', 'observer_pause', 'resume'])
  })

  it('relays edit-mode Start, edit_outcome, takeover/resume/observer_pause with >2^53 uint64 monotonicNs, and worker_result', async () => {
    const baseDir = await makeTempDir('assist-relay-edit-')
    const fixture = await createSealedFixture(baseDir)
    const td = makeInMemoryTeardownOps(fixture.sealedNodePath, fixture.sealedHelperPath)
    const shellChannel = createFakeShellChannel()
    const service = makeService(fixture, td.ops, {}, { shellLivenessChannel: shellChannel })

    const events: DesktopAssistHostEvent[] = []
    let launchMsg: Record<string, unknown> | undefined
    mockState.spawnHandler = (_cmd, _args, _opts, child) => {
      void child.waitForLaunchMessage().then((msg) => {
        launchMsg = msg
        child.emitStatus({
          type: 'helper_published',
          helperPid: SYNTH_HELPER_PID,
          helperPgid: SYNTH_HELPER_PID,
          helperPath: fixture.sealedHelperPath,
        })
      })
    }

    const launched = await service.launchTask(makeLaunchRequest(fixture.allowedDoc, {
      mode: 'edit',
      onEvent: (ev) => { events.push(ev) },
    }))
    expect(launched.ok).toBe(true)
    if (!launched.ok) return

    const ticketId = String((launchMsg!.helperConfig as Record<string, unknown>).ticketId)
    const boundSessionId = `sess_${ticketId}`
    const child = getLastSupervisorChild(fixture.sealedHelperPath)

    // Exact canonical uint64 timestamps > Number.MAX_SAFE_INTEGER (104.25-day uptime precision) up to MAX_UINT64
    child.emitStatus({ type: 'native_start_confirmed', monotonicNs: '9007199254740993', revocationSeq: 0 })
    child.emitStatus({
      type: 'handshake_ready',
      ticketId,
      sessionId: boundSessionId,
      workerPid: SYNTH_WORKER_PID,
    })
    expect((await launched.handshakeReady).ok).toBe(true)

    child.emitStatus({
      type: 'edit_outcome',
      ok: true,
      outcome: 'verified',
      outcomeCode: 0,
      controlIdentifier: 'field-name',
      detail: 'updated',
    })
    child.emitStatus({ type: 'edit_outcome', ok: false })
    child.emitStatus({ type: 'control_event', action: 'takeover', monotonicNs: '9007199254740999', revocationSeq: 1 })
    child.emitStatus({ type: 'control_event', action: 'resume', monotonicNs: '9007199254741010', revocationSeq: 2 })
    child.emitStatus({ type: 'control_event', action: 'observer_pause', monotonicNs: '18446744073709551615', revocationSeq: 3 })
    child.emitStatus({
      type: 'worker_result',
      sessionId: boundSessionId,
      outcome: 'completed',
      verifiedEdits: 1,
      summary: 'edit verified',
    })

    expect(await launched.result).toEqual({
      sessionId: boundSessionId,
      outcome: 'completed',
      verifiedEdits: 1,
      summary: 'edit verified',
    })
    expect(events).toEqual([
      { type: 'native_start_confirmed', monotonicNs: '9007199254740993', revocationSeq: 0 },
      {
        type: 'edit_outcome',
        ok: true,
        outcome: 'verified',
        outcomeCode: 0,
        controlIdentifier: 'field-name',
        detail: 'updated',
      },
      { type: 'edit_outcome', ok: false, controlIdentifier: '', detail: '' },
      { type: 'control_event', action: 'takeover', monotonicNs: '9007199254740999', revocationSeq: 1 },
      { type: 'control_event', action: 'resume', monotonicNs: '9007199254741010', revocationSeq: 2 },
      { type: 'control_event', action: 'observer_pause', monotonicNs: '18446744073709551615', revocationSeq: 3 },
      {
        type: 'worker_result',
        sessionId: boundSessionId,
        outcome: 'completed',
        verifiedEdits: 1,
        summary: 'edit verified',
      },
    ])
    await launched.stop()
  })

  it('permits pre-handshake native_start_confirmed + control_event(stop) and publishes live-started teardown proof', async () => {
    const baseDir = await makeTempDir('assist-prehs-stop-')
    const fixture = await createSealedFixture(baseDir)
    const td = makeInMemoryTeardownOps(fixture.sealedNodePath, fixture.sealedHelperPath)
    const shellChannel = createFakeShellChannel()
    const service = makeService(fixture, td.ops, {}, { shellLivenessChannel: shellChannel })
    const events: DesktopAssistHostEvent[] = []
    let resolveStopEvent!: () => void
    const stopEventSeen = new Promise<void>((r) => { resolveStopEvent = r })

    mockState.spawnHandler = (_cmd, _args, _opts, child) => {
      void child.waitForLaunchMessage().then(() => {
        child.emitStatus({
          type: 'helper_published',
          helperPid: SYNTH_HELPER_PID,
          helperPgid: SYNTH_HELPER_PID,
          helperPath: fixture.sealedHelperPath,
        })
      })
    }

    const launched = await service.launchTask(makeLaunchRequest(fixture.allowedDoc, {
      onEvent: (ev) => {
        events.push(ev)
        if (ev.type === 'control_event' && ev.action === 'stop') {
          resolveStopEvent()
        }
      },
    }))
    expect(launched.ok).toBe(true)
    if (!launched.ok) return

    const child = getLastSupervisorChild(fixture.sealedHelperPath)
    child.emitStatus({ type: 'native_start_confirmed', monotonicNs: '50', revocationSeq: 0 })
    child.emitStatus({ type: 'control_event', action: 'stop', monotonicNs: '60', revocationSeq: 1 })
    await stopEventSeen

    // stop() while startConfirmedSeen === true (no handshake_ready yet): publishes pending proof for boundSessionId
    const stopRes = await launched.stop()
    expect(stopRes.confirmed).toBe(false)
    expect(stopRes.reason).toContain('durable SQLite teardown confirmation is pending')
    expect(events).toEqual([
      { type: 'native_start_confirmed', monotonicNs: '50', revocationSeq: 0 },
      { type: 'control_event', action: 'stop', monotonicNs: '60', revocationSeq: 1 },
    ])
  })

  it('rejects malformed, non-canonical, overflow, duplicate, and regressive uint64/revocation sequence metadata', async () => {
    const cases: ReadonlyArray<{
      readonly name: string
      readonly mode?: 'guide' | 'edit'
      readonly emit: (child: FakeSupervisorChild, ticketId: string, boundSid: string) => void
      readonly expectedErrorSubstr: string
    }> = [
      {
        name: 'negative string monotonicNs on native_start_confirmed',
        emit: (child) => { child.emitStatus({ type: 'native_start_confirmed', monotonicNs: '-1', revocationSeq: 0 }) },
        expectedErrorSubstr: 'invalid or non-monotonic native_start_confirmed',
      },
      {
        name: 'numeric (non-string) monotonicNs on native_start_confirmed',
        emit: (child) => { child.emitStatus({ type: 'native_start_confirmed', monotonicNs: 10, revocationSeq: 0 }) },
        expectedErrorSubstr: 'invalid or non-monotonic native_start_confirmed',
      },
      {
        name: 'leading-zero non-canonical monotonicNs on native_start_confirmed',
        emit: (child) => { child.emitStatus({ type: 'native_start_confirmed', monotonicNs: '01', revocationSeq: 0 }) },
        expectedErrorSubstr: 'invalid or non-monotonic native_start_confirmed',
      },
      {
        name: 'uint64 overflow monotonicNs on native_start_confirmed',
        emit: (child) => {
          child.emitStatus({ type: 'native_start_confirmed', monotonicNs: '18446744073709551616', revocationSeq: 0 })
        },
        expectedErrorSubstr: 'invalid or non-monotonic native_start_confirmed',
      },
      {
        name: 'non-integer revocationSeq on native_start_confirmed',
        emit: (child) => { child.emitStatus({ type: 'native_start_confirmed', monotonicNs: '10', revocationSeq: 1.5 }) },
        expectedErrorSubstr: 'invalid or non-monotonic native_start_confirmed',
      },
      {
        name: 'duplicate native_start_confirmed',
        emit: (child) => {
          child.emitStatus({ type: 'native_start_confirmed', monotonicNs: '10', revocationSeq: 0 })
          child.emitStatus({ type: 'native_start_confirmed', monotonicNs: '20', revocationSeq: 0 })
        },
        expectedErrorSubstr: 'duplicate or out-of-order native_start_confirmed',
      },
      {
        name: 'duplicate compositeKey control_event',
        emit: (child, ticketId, boundSid) => {
          child.emitStatus({ type: 'native_start_confirmed', monotonicNs: '5', revocationSeq: 0 })
          child.emitStatus({ type: 'handshake_ready', ticketId, sessionId: boundSid })
          child.emitStatus({ type: 'control_event', action: 'next', monotonicNs: '10', revocationSeq: 0 })
          child.emitStatus({ type: 'control_event', action: 'next', monotonicNs: '10', revocationSeq: 0 })
        },
        expectedErrorSubstr: 'invalid, duplicate, or non-monotonic control_event (next)',
      },
      {
        name: 'monotonicNs regression on control_event',
        emit: (child, ticketId, boundSid) => {
          child.emitStatus({ type: 'native_start_confirmed', monotonicNs: '5', revocationSeq: 0 })
          child.emitStatus({ type: 'handshake_ready', ticketId, sessionId: boundSid })
          child.emitStatus({ type: 'control_event', action: 'observer_pause', monotonicNs: '50', revocationSeq: 1 })
          child.emitStatus({ type: 'control_event', action: 'resume', monotonicNs: '40', revocationSeq: 1 })
        },
        expectedErrorSubstr: 'invalid, duplicate, or non-monotonic control_event (resume)',
      },
      {
        name: 'revocationSeq regression on control_event',
        emit: (child, ticketId, boundSid) => {
          child.emitStatus({ type: 'native_start_confirmed', monotonicNs: '5', revocationSeq: 0 })
          child.emitStatus({ type: 'handshake_ready', ticketId, sessionId: boundSid })
          child.emitStatus({ type: 'control_event', action: 'observer_pause', monotonicNs: '50', revocationSeq: 2 })
          child.emitStatus({ type: 'control_event', action: 'resume', monotonicNs: '60', revocationSeq: 1 })
        },
        expectedErrorSubstr: 'invalid, duplicate, or non-monotonic control_event (resume)',
      },
    ]

    for (const tc of cases) {
      const baseDir = await makeTempDir('assist-proto-seq-')
      const fixture = await createSealedFixture(baseDir)
      const td = makeInMemoryTeardownOps(fixture.sealedNodePath, fixture.sealedHelperPath)
      const shellChannel = createFakeShellChannel()
      const service = makeService(fixture, td.ops, {}, { shellLivenessChannel: shellChannel })
      let launchMsg: Record<string, unknown> | undefined
      mockState.spawnHandler = (_cmd, _args, _opts, child) => {
        void child.waitForLaunchMessage().then((msg) => {
          launchMsg = msg
          child.emitStatus({
            type: 'helper_published',
            helperPid: SYNTH_HELPER_PID,
            helperPgid: SYNTH_HELPER_PID,
            helperPath: fixture.sealedHelperPath,
          })
        })
      }

      const launched = await service.launchTask(makeLaunchRequest(fixture.allowedDoc, {
        ...(tc.mode === undefined ? {} : { mode: tc.mode }),
      }))
      expect(launched.ok, tc.name).toBe(true)
      if (!launched.ok) continue

      const ticketId = String((launchMsg!.helperConfig as Record<string, unknown>).ticketId)
      const boundSid = `sess_${ticketId}`
      const child = getLastSupervisorChild(fixture.sealedHelperPath)
      tc.emit(child, ticketId, boundSid)

      const terminal = await launched.result
      expect(terminal?.outcome, tc.name).toBe('failed')
      expect(terminal?.error, tc.name).toContain(tc.expectedErrorSubstr)
      await launched.stop()
    }
  })

  it('enforces mode, Start-before-ready, paused-state, and post-stop relay transition invariants', async () => {
    const cases: ReadonlyArray<{
      readonly name: string
      readonly mode: 'guide' | 'edit'
      readonly emit: (child: FakeSupervisorChild, ticketId: string, boundSid: string) => void
      readonly expectedErrorSubstr: string
    }> = [
      {
        name: 'unsupported control_event action',
        mode: 'guide',
        emit: (child) => { child.emitStatus({ type: 'control_event', action: 'bogus', monotonicNs: '10', revocationSeq: 0 }) },
        expectedErrorSubstr: 'unsupported control_event action',
      },
      {
        name: 'non-stop control_event before native_start_confirmed',
        mode: 'guide',
        emit: (child) => { child.emitStatus({ type: 'control_event', action: 'next', monotonicNs: '10', revocationSeq: 0 }) },
        expectedErrorSubstr: 'control_event (next) arrived before native_start_confirmed',
      },
      {
        name: 'handshake_ready before native_start_confirmed',
        mode: 'guide',
        emit: (child, ticketId, boundSid) => {
          child.emitStatus({ type: 'handshake_ready', ticketId, sessionId: boundSid })
        },
        expectedErrorSubstr: 'handshake_ready arrived before helper_published and native_start_confirmed',
      },
      {
        name: 'handshake_ready after native stop',
        mode: 'guide',
        emit: (child, ticketId, boundSid) => {
          child.emitStatus({ type: 'native_start_confirmed', monotonicNs: '5', revocationSeq: 0 })
          child.emitStatus({ type: 'control_event', action: 'stop', monotonicNs: '10', revocationSeq: 1 })
          child.emitStatus({ type: 'handshake_ready', ticketId, sessionId: boundSid })
        },
        expectedErrorSubstr: 'handshake_ready arrived after native stop',
      },
      {
        name: 'next control_event in edit mode',
        mode: 'edit',
        emit: (child, ticketId, boundSid) => {
          child.emitStatus({ type: 'native_start_confirmed', monotonicNs: '5', revocationSeq: 0 })
          child.emitStatus({ type: 'handshake_ready', ticketId, sessionId: boundSid })
          child.emitStatus({ type: 'control_event', action: 'next', monotonicNs: '10', revocationSeq: 0 })
        },
        expectedErrorSubstr: 'invalid control_event (next) for mode=edit',
      },
      {
        name: 'takeover control_event in guide mode',
        mode: 'guide',
        emit: (child, ticketId, boundSid) => {
          child.emitStatus({ type: 'native_start_confirmed', monotonicNs: '5', revocationSeq: 0 })
          child.emitStatus({ type: 'handshake_ready', ticketId, sessionId: boundSid })
          child.emitStatus({ type: 'control_event', action: 'takeover', monotonicNs: '10', revocationSeq: 1 })
        },
        expectedErrorSubstr: 'invalid control_event (takeover) for mode=guide',
      },
      {
        name: 'duplicate observer_pause while already paused',
        mode: 'guide',
        emit: (child, ticketId, boundSid) => {
          child.emitStatus({ type: 'native_start_confirmed', monotonicNs: '5', revocationSeq: 0 })
          child.emitStatus({ type: 'handshake_ready', ticketId, sessionId: boundSid })
          child.emitStatus({ type: 'control_event', action: 'observer_pause', monotonicNs: '10', revocationSeq: 1 })
          child.emitStatus({ type: 'control_event', action: 'observer_pause', monotonicNs: '20', revocationSeq: 2 })
        },
        expectedErrorSubstr: 'duplicate control_event (observer_pause) while already paused',
      },
      {
        name: 'resume control_event while not paused',
        mode: 'guide',
        emit: (child, ticketId, boundSid) => {
          child.emitStatus({ type: 'native_start_confirmed', monotonicNs: '5', revocationSeq: 0 })
          child.emitStatus({ type: 'handshake_ready', ticketId, sessionId: boundSid })
          child.emitStatus({ type: 'control_event', action: 'resume', monotonicNs: '10', revocationSeq: 0 })
        },
        expectedErrorSubstr: 'invalid control_event (resume) for ready=true, paused=false',
      },
      {
        name: 'post-stop control_event',
        mode: 'guide',
        emit: (child, ticketId, boundSid) => {
          child.emitStatus({ type: 'native_start_confirmed', monotonicNs: '5', revocationSeq: 0 })
          child.emitStatus({ type: 'handshake_ready', ticketId, sessionId: boundSid })
          child.emitStatus({ type: 'control_event', action: 'stop', monotonicNs: '10', revocationSeq: 1 })
          child.emitStatus({ type: 'control_event', action: 'resume', monotonicNs: '20', revocationSeq: 2 })
        },
        expectedErrorSubstr: 'out-of-order control_event (resume)',
      },
      {
        name: 'worker_result after native stop',
        mode: 'edit',
        emit: (child, ticketId, boundSid) => {
          child.emitStatus({ type: 'native_start_confirmed', monotonicNs: '5', revocationSeq: 0 })
          child.emitStatus({ type: 'handshake_ready', ticketId, sessionId: boundSid })
          child.emitStatus({ type: 'control_event', action: 'stop', monotonicNs: '10', revocationSeq: 1 })
          child.emitStatus({ type: 'worker_result', sessionId: boundSid, outcome: 'completed' })
        },
        expectedErrorSubstr: 'worker_result arrived after native stop',
      },
    ]

    for (const tc of cases) {
      const baseDir = await makeTempDir('assist-proto-mode-')
      const fixture = await createSealedFixture(baseDir)
      const td = makeInMemoryTeardownOps(fixture.sealedNodePath, fixture.sealedHelperPath)
      const shellChannel = createFakeShellChannel()
      const service = makeService(fixture, td.ops, {}, { shellLivenessChannel: shellChannel })
      let launchMsg: Record<string, unknown> | undefined
      mockState.spawnHandler = (_cmd, _args, _opts, child) => {
        void child.waitForLaunchMessage().then((msg) => {
          launchMsg = msg
          child.emitStatus({
            type: 'helper_published',
            helperPid: SYNTH_HELPER_PID,
            helperPgid: SYNTH_HELPER_PID,
            helperPath: fixture.sealedHelperPath,
          })
        })
      }

      const launched = await service.launchTask(makeLaunchRequest(fixture.allowedDoc, { mode: tc.mode }))
      expect(launched.ok, tc.name).toBe(true)
      if (!launched.ok) continue

      const ticketId = String((launchMsg!.helperConfig as Record<string, unknown>).ticketId)
      const boundSid = `sess_${ticketId}`
      const child = getLastSupervisorChild(fixture.sealedHelperPath)
      tc.emit(child, ticketId, boundSid)

      const terminal = await launched.result
      expect(terminal?.outcome, tc.name).toBe('failed')
      expect(terminal?.error, tc.name).toContain(tc.expectedErrorSubstr)
      await launched.stop()
    }
  })

  it('prevents rapid worker_result from masking handshake_ready record publication failure (Error & non-Error)', async () => {
    for (const throwValue of [new Error('EIO updating active-teardown'), 'string-publish-failure'] as const) {
      const baseDir = await makeTempDir('assist-pub-race-')
      const fixture = await createSealedFixture(baseDir)
      let writeCount = 0
      const td = makeInMemoryTeardownOps(fixture.sealedNodePath, fixture.sealedHelperPath, {
        writeTempAndFsync: async (path, content) => {
          writeCount += 1
          // Writes 1=pending-spawn, 2=supervisor-spawned, 3=helper-published, 4=native_start_confirmed, 5=handshake_ready sessionId
          if (writeCount === 5) {
            throw throwValue
          }
          await posixFsTeardownOps.writeTempAndFsync(path, content)
        },
      })
      const shellChannel = createFakeShellChannel()
      const service = makeService(fixture, td.ops, {}, { shellLivenessChannel: shellChannel })
      let launchMsg: Record<string, unknown> | undefined
      mockState.spawnHandler = (_cmd, _args, _opts, child) => {
        void child.waitForLaunchMessage().then((msg) => {
          launchMsg = msg
          child.emitStatus({
            type: 'helper_published',
            helperPid: SYNTH_HELPER_PID,
            helperPgid: SYNTH_HELPER_PID,
            helperPath: fixture.sealedHelperPath,
          })
        })
      }

      const launched = await service.launchTask(makeLaunchRequest(fixture.allowedDoc))
      expect(launched.ok).toBe(true)
      if (!launched.ok) continue

      const ticketId = String((launchMsg!.helperConfig as Record<string, unknown>).ticketId)
      const boundSid = `sess_${ticketId}`
      const child = getLastSupervisorChild(fixture.sealedHelperPath)

      // Emit native_start_confirmed, handshake_ready, AND rapid worker_result before handshake publish settles
      child.emitStatus({ type: 'native_start_confirmed', monotonicNs: '10', revocationSeq: 0 })
      child.emitStatus({ type: 'handshake_ready', ticketId, sessionId: boundSid })
      child.emitStatus({ type: 'worker_result', sessionId: boundSid })

      const hs = await launched.handshakeReady
      expect(hs.ok).toBe(false)
      expect(hs.code).toBe('SESSION_ID_PUBLISH_FAILED')

      const terminal = await launched.result
      expect(terminal?.outcome).toBe('failed')
      expect(terminal?.error).toContain('failed to durably associate sessionId')

      await launched.stop()
    }
  })

  it('defaults omitted worker_result fields and relays supervisor error events with and without code/reason', async () => {
    const baseDir = await makeTempDir('assist-err-and-def-')
    const fixture = await createSealedFixture(baseDir)
    const td = makeInMemoryTeardownOps(fixture.sealedNodePath, fixture.sealedHelperPath)
    const shellChannel = createFakeShellChannel()
    const service = makeService(fixture, td.ops, {}, { shellLivenessChannel: shellChannel })

    // 1. Defaulted worker_result fields (omitted outcome, verifiedEdits, summary, error)
    let launchMsg: Record<string, unknown> | undefined
    mockState.spawnHandler = (_cmd, _args, _opts, child) => {
      void child.waitForLaunchMessage().then((msg) => {
        launchMsg = msg
        child.emitStatus({
          type: 'helper_published',
          helperPid: SYNTH_HELPER_PID,
          helperPgid: SYNTH_HELPER_PID,
          helperPath: fixture.sealedHelperPath,
        })
      })
    }
    const launched = await service.launchTask(makeLaunchRequest(fixture.allowedDoc))
    expect(launched.ok).toBe(true)
    if (!launched.ok) return
    const ticketId = String((launchMsg!.helperConfig as Record<string, unknown>).ticketId)
    const boundSid = `sess_${ticketId}`
    const child = getLastSupervisorChild(fixture.sealedHelperPath)
    child.emitStatus({ type: 'native_start_confirmed', monotonicNs: '10', revocationSeq: 0 })
    child.emitStatus({ type: 'handshake_ready', ticketId, sessionId: boundSid })
    await launched.handshakeReady
    child.emitStatus({ type: 'worker_result', sessionId: boundSid })
    expect(await launched.result).toEqual({
      sessionId: boundSid,
      outcome: 'completed',
      verifiedEdits: 0,
      summary: '',
    })
    await launched.stop()

    // 2. Supervisor error event with code and reason (isolated appDataDir so sub-test 1 pending confirmation does not block)
    const baseDir2 = await makeTempDir('assist-err-code-')
    const fixture2 = await createSealedFixture(baseDir2)
    const td2 = makeInMemoryTeardownOps(fixture2.sealedNodePath, fixture2.sealedHelperPath)
    const svc2 = makeService(fixture2, td2.ops, {}, { shellLivenessChannel: shellChannel })
    mockState.spawnHandler = (_cmd, _args, _opts, c) => {
      void c.waitForLaunchMessage().then(() => {
        c.emitStatus({ type: 'error', code: 'SIGNING_FAILED', reason: 'bad code signature' })
      })
    }
    const errWithCode = await svc2.launchTask(makeLaunchRequest(fixture2.allowedDoc))
    expect(errWithCode.ok).toBe(false)
    if (!errWithCode.ok) expect(errWithCode.reason).toBe('bad code signature')

    // 3. Supervisor error event without code or reason (defaults)
    const baseDir3 = await makeTempDir('assist-err-def-')
    const fixture3 = await createSealedFixture(baseDir3)
    const td3 = makeInMemoryTeardownOps(fixture3.sealedNodePath, fixture3.sealedHelperPath)
    const svc3 = makeService(fixture3, td3.ops, {}, { shellLivenessChannel: shellChannel })
    mockState.spawnHandler = (_cmd, _args, _opts, c) => {
      void c.waitForLaunchMessage().then(() => {
        c.emitStatus({ type: 'error' })
      })
    }
    const errDefault = await svc3.launchTask(makeLaunchRequest(fixture3.allowedDoc))
    expect(errDefault.ok).toBe(false)
    if (!errDefault.ok) expect(errDefault.reason).toBe('supervisor reported launch error')

    // 4. Malformed helper_published (non-numeric pid/pgid) and malformed handshake_ready (non-string ticketId)
    const baseDir4 = await makeTempDir('assist-bad-pub-')
    const fixture4 = await createSealedFixture(baseDir4)
    const td4 = makeInMemoryTeardownOps(fixture4.sealedNodePath, fixture4.sealedHelperPath)
    const svc4 = makeService(fixture4, td4.ops, {}, { shellLivenessChannel: shellChannel })
    mockState.spawnHandler = (_cmd, _args, _opts, c) => {
      void c.waitForLaunchMessage().then(() => {
        c.emitStatus({ type: 'helper_published', helperPid: 'bad', helperPgid: 'bad' })
      })
    }
    const badPub = await svc4.launchTask(makeLaunchRequest(fixture4.allowedDoc))
    expect(badPub.ok).toBe(false)
    if (!badPub.ok) expect(badPub.reason).toContain('pid=-1, pgid=-1')

    const baseDir5 = await makeTempDir('assist-bad-ticket-')
    const fixture5 = await createSealedFixture(baseDir5)
    const td5 = makeInMemoryTeardownOps(fixture5.sealedNodePath, fixture5.sealedHelperPath)
    const svc5 = makeService(fixture5, td5.ops, {}, { shellLivenessChannel: shellChannel })
    mockState.spawnHandler = (_cmd, _args, _opts, c) => {
      void c.waitForLaunchMessage().then(() => {
        c.emitStatus({
          type: 'helper_published',
          helperPid: SYNTH_HELPER_PID,
          helperPgid: SYNTH_HELPER_PID,
          helperPath: fixture5.sealedHelperPath,
        })
      })
    }
    const badTicketLaunch = await svc5.launchTask(makeLaunchRequest(fixture5.allowedDoc))
    expect(badTicketLaunch.ok).toBe(true)
    if (badTicketLaunch.ok) {
      const c5 = getLastSupervisorChild(fixture5.sealedHelperPath)
      c5.emitStatus({ type: 'native_start_confirmed', monotonicNs: '10', revocationSeq: 0 })
      c5.emitStatus({ type: 'handshake_ready', ticketId: 12345 })
      const hsBad = await badTicketLaunch.handshakeReady
      expect(hsBad.ok).toBe(false)
      expect(hsBad.code).toBe('SESSION_LINKAGE_MISMATCH')
      await badTicketLaunch.stop()
    }
  })

  it('enforces exact watchdog cutoff at upstreamBudgetMs - 20, rejects late pong at +upstreamBudgetMs, and stops immediately on shellClosed', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const baseDir = await makeTempDir('assist-watchdog-')
    const fixture = await createSealedFixture(baseDir)
    // helperHeartbeatMs=200, helperHeartbeatMissLimit=3 => upstreamBudgetMs=600, cutoff=580
    const td = makeInMemoryTeardownOps(fixture.sealedNodePath, fixture.sealedHelperPath)
    const shellChannel = createFakeShellChannel()
    const service = makeService(fixture, td.ops, {
      helperHeartbeatMs: 200,
      helperHeartbeatMissLimit: 3,
    }, { shellLivenessChannel: shellChannel })

    mockState.spawnHandler = (_cmd, _args, _opts, child) => {
      void child.waitForLaunchMessage().then(() => {
        child.emitStatus({
          type: 'helper_published',
          helperPid: SYNTH_HELPER_PID,
          helperPgid: SYNTH_HELPER_PID,
          helperPath: fixture.sealedHelperPath,
        })
      })
    }

    const launched = await service.launchTask(makeLaunchRequest(fixture.allowedDoc))
    expect(launched.ok).toBe(true)
    if (!launched.ok) return
    const child = getLastSupervisorChild(fixture.sealedHelperPath)

    // 1. Valid pong at +100ms refreshes lastVerifiedShellPongMs and forwards shell_pong
    td.advanceNowMs(100)
    const pongSeen = child.waitForControlMessage(m => m.type === 'shell_pong')
    shellChannel.emitPong()
    await pongSeen
    await vi.advanceTimersByTimeAsync(25)
    expect(child.receivedControlLines.some(m => m.type === 'stop')).toBe(false)

    // Advance to +579ms (1ms below cutoff 580ms) and tick watchdog -> must NOT fire yet
    td.advanceNowMs(579)
    await vi.advanceTimersByTimeAsync(25)
    expect(child.receivedControlLines.some(m => m.type === 'stop')).toBe(false)

    // Advance 1ms to exact cutoff +580ms and tick watchdog -> fires stop immediately
    const stopFromWatchdog = child.waitForControlMessage(m => m.type === 'stop')
    td.advanceNowMs(1)
    await vi.advanceTimersByTimeAsync(25)
    await stopFromWatchdog
    const stopRes = await launched.stop()
    expect(stopRes.confirmed).toBe(true)

    // 2. Late pong at +600ms (upstreamBudgetMs) BEFORE next watchdog interval: must NOT forward shell_pong, must trigger immediate stop
    const baseDirLate = await makeTempDir('assist-late-pong-')
    const fixtureLate = await createSealedFixture(baseDirLate)
    const tdLate = makeInMemoryTeardownOps(fixtureLate.sealedNodePath, fixtureLate.sealedHelperPath)
    const shellChannelLate = createFakeShellChannel()
    const svcLate = makeService(fixtureLate, tdLate.ops, {
      helperHeartbeatMs: 200,
      helperHeartbeatMissLimit: 3,
    }, { shellLivenessChannel: shellChannelLate })
    const launchedLate = await svcLate.launchTask(makeLaunchRequest(fixtureLate.allowedDoc))
    expect(launchedLate.ok).toBe(true)
    if (!launchedLate.ok) return
    const childLate = getLastSupervisorChild(fixtureLate.sealedHelperPath)
    // Do NOT tick setInterval; advance clock directly to +600ms and emit late pong so onVerifiedShellPong's own budget check runs!
    const stopFromLatePong = childLate.waitForControlMessage(m => m.type === 'stop')
    tdLate.advanceNowMs(600)
    shellChannelLate.emitPong()
    await stopFromLatePong
    expect(childLate.receivedControlLines.some(m => m.type === 'shell_pong')).toBe(false)
    expect((await launchedLate.stop()).confirmed).toBe(true)

    // 3. shellClosed immediately sends stop and ends controlStream
    const td2 = makeInMemoryTeardownOps(fixture.sealedNodePath, fixture.sealedHelperPath)
    const shellChannel2 = createFakeShellChannel()
    const service2 = makeService(fixture, td2.ops, {}, { shellLivenessChannel: shellChannel2 })
    const launched2 = await service2.launchTask(makeLaunchRequest(fixture.allowedDoc))
    expect(launched2.ok).toBe(true)
    if (!launched2.ok) return
    const child2 = getLastSupervisorChild(fixture.sealedHelperPath)
    const stopFromClosed = child2.waitForControlMessage(m => m.type === 'stop')
    shellChannel2.emitClosed()
    await stopFromClosed
    expect((await launched2.stop()).confirmed).toBe(true)

    // 4. Watchdog fires BEFORE helper_published arrives (clearing hostWatchdogTimer while in-flight)
    const baseDir3 = await makeTempDir('assist-wd-prepub-')
    const fixture3 = await createSealedFixture(baseDir3)
    const td3 = makeInMemoryTeardownOps(fixture3.sealedNodePath, fixture3.sealedHelperPath)
    const shellChannel3 = createFakeShellChannel()
    const service3 = makeService(fixture3, td3.ops, {
      helperHeartbeatMs: 200,
      helperHeartbeatMissLimit: 3,
      helperHandshakeTimeoutMs: 120,
    }, { shellLivenessChannel: shellChannel3 })
    mockState.spawnHandler = (_cmd, _args, _opts, c) => {
      void c.waitForLaunchMessage().then(async () => {
        td3.advanceNowMs(600)
        await vi.advanceTimersByTimeAsync(25)
      })
    }
    const prePubRes = await service3.launchTask(makeLaunchRequest(fixture3.allowedDoc))
    expect(prePubRes.ok).toBe(false)
    expect(getLastSupervisorChild(fixture3.sealedHelperPath).receivedControlLines.some(m => m.type === 'stop')).toBe(true)

    // 5. native_start_confirmed fails record publish (record keeps startConfirmed=false),
    // then stop() still publishes live-started proof via context.isLiveRun && context.liveRunStarted
    const baseDir4 = await makeTempDir('assist-live-started-')
    const fixture4 = await createSealedFixture(baseDir4)
    let writeIdx = 0
    const td4 = makeInMemoryTeardownOps(fixture4.sealedNodePath, fixture4.sealedHelperPath, {
      writeTempAndFsync: async (p, content) => {
        writeIdx += 1
        // 1=pending-spawn, 2=supervisor-spawned, 3=helper-published, 4=native_start_confirmed update
        if (writeIdx === 4) throw new Error('simulated EIO on native_start_confirmed publish')
        await posixFsTeardownOps.writeTempAndFsync(p, content)
      },
    })
    const svc4 = makeService(fixture4, td4.ops, {}, { shellLivenessChannel: shellChannel2 })
    mockState.spawnHandler = (_cmd, _args, _opts, c) => {
      void c.waitForLaunchMessage().then(() => {
        c.emitStatus({
          type: 'helper_published',
          helperPid: SYNTH_HELPER_PID,
          helperPgid: SYNTH_HELPER_PID,
          helperPath: fixture4.sealedHelperPath,
        })
      })
    }
    let resolveStartEv!: () => void
    const startEvSeen = new Promise<void>((r) => { resolveStartEv = r })
    const launched4 = await svc4.launchTask(makeLaunchRequest(fixture4.allowedDoc, {
      onEvent: (ev) => {
        if (ev.type === 'native_start_confirmed') resolveStartEv()
      },
    }))
    expect(launched4.ok).toBe(true)
    if (!launched4.ok) return
    getLastSupervisorChild(fixture4.sealedHelperPath).emitStatus({
      type: 'native_start_confirmed',
      monotonicNs: '10',
      revocationSeq: 0,
    })
    await startEvSeen
    const stop4 = await launched4.stop()
    expect(stop4.confirmed).toBe(false)
    expect(stop4.reason).toContain('durable SQLite teardown confirmation is pending')

    // 6. stop() when physical teardown fails (incomplete token holder scan -> result.confirmed === false)
    const baseDir5 = await makeTempDir('assist-stop-unconf-')
    const fixture5 = await createSealedFixture(baseDir5)
    const td5 = makeInMemoryTeardownOps(fixture5.sealedNodePath, fixture5.sealedHelperPath, {
      scanTokenHolders: async () => ({ complete: false, holders: [] }),
    })
    const svc5 = makeService(fixture5, td5.ops, {}, { shellLivenessChannel: shellChannel2 })
    const launched5 = await svc5.launchTask(makeLaunchRequest(fixture5.allowedDoc))
    expect(launched5.ok).toBe(true)
    if (!launched5.ok) return
    const stop5 = await launched5.stop()
    expect(stop5.confirmed).toBe(false)
  })

  it('synthesizes error terminalResult with sanitized stderr tail on abnormal exit before and after handshake', async () => {
    // 1. Post-handshake abnormal non-zero exit with stdout + stderr tail synthesizes error terminalResult bound to sessionId
    const baseDir1 = await makeTempDir('assist-stderr-post-')
    const fixture1 = await createSealedFixture(baseDir1)
    const td1 = makeInMemoryTeardownOps(fixture1.sealedNodePath, fixture1.sealedHelperPath)
    const shell1 = createFakeShellChannel()
    const svc1 = makeService(fixture1, td1.ops, {}, { shellLivenessChannel: shell1 })
    let launchMsg1: Record<string, unknown> | undefined
    mockState.spawnHandler = (_cmd, _args, _opts, c) => {
      void c.waitForLaunchMessage().then((msg) => {
        launchMsg1 = msg
        c.emitStatus({
          type: 'helper_published',
          helperPid: SYNTH_HELPER_PID,
          helperPgid: SYNTH_HELPER_PID,
          helperPath: fixture1.sealedHelperPath,
        })
      })
    }
    const launched1 = await svc1.launchTask(makeLaunchRequest(fixture1.allowedDoc))
    expect(launched1.ok).toBe(true)
    if (!launched1.ok) return
    const ticketId1 = String((launchMsg1!.helperConfig as Record<string, unknown>).ticketId)
    const boundSessionId1 = `sess_${ticketId1}`
    const child1 = getLastSupervisorChild(fixture1.sealedHelperPath)
    child1.emitStatus({ type: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 })
    child1.emitStatus({
      type: 'handshake_ready',
      ticketId: ticketId1,
      sessionId: boundSessionId1,
      workerPid: SYNTH_WORKER_PID,
    })
    expect((await launched1.handshakeReady).ok).toBe(true)
    child1.stdout.write('drained stdout\n')
    child1.stderr.write(`fatal worker${String.fromCharCode(7)}crash\n`)
    await Promise.resolve()
    child1.emitExit(2)
    expect(await launched1.result).toEqual({
      sessionId: boundSessionId1,
      outcome: 'error',
      verifiedEdits: 0,
      summary: '',
      error: 'fatal worker crash',
    })
    await launched1.stop()

    // 2. Pre-handshake abnormal non-zero exit with empty stderr falls back to exit-code message without sessionId
    const baseDir2 = await makeTempDir('assist-stderr-pre-empty-')
    const fixture2 = await createSealedFixture(baseDir2)
    const td2 = makeInMemoryTeardownOps(fixture2.sealedNodePath, fixture2.sealedHelperPath)
    const svc2 = makeService(fixture2, td2.ops, {}, { shellLivenessChannel: createFakeShellChannel() })
    mockState.spawnHandler = (_cmd, _args, _opts, c) => {
      void c.waitForLaunchMessage().then(() => {
        c.emitStatus({
          type: 'helper_published',
          helperPid: SYNTH_HELPER_PID,
          helperPgid: SYNTH_HELPER_PID,
          helperPath: fixture2.sealedHelperPath,
        })
      })
    }
    const launched2 = await svc2.launchTask(makeLaunchRequest(fixture2.allowedDoc))
    expect(launched2.ok).toBe(true)
    if (!launched2.ok) return
    getLastSupervisorChild(fixture2.sealedHelperPath).emitExit(3)
    expect(await launched2.handshakeReady).toEqual({
      ok: false,
      error: 'Supervisor exited with code 3 before helper handshake completed',
    })
    expect(await launched2.result).toEqual({
      outcome: 'error',
      verifiedEdits: 0,
      summary: '',
      error: 'Assistance process exited with code 3',
    })
    await launched2.stop()

    // 3. Pre-handshake abnormal non-zero exit with non-empty stderr appends sanitized stderr tail to handshakeReady error
    const baseDir3 = await makeTempDir('assist-stderr-pre-tail-')
    const fixture3 = await createSealedFixture(baseDir3)
    const td3 = makeInMemoryTeardownOps(fixture3.sealedNodePath, fixture3.sealedHelperPath)
    const svc3 = makeService(fixture3, td3.ops, {}, { shellLivenessChannel: createFakeShellChannel() })
    mockState.spawnHandler = (_cmd, _args, _opts, c) => {
      void c.waitForLaunchMessage().then(() => {
        c.emitStatus({
          type: 'helper_published',
          helperPid: SYNTH_HELPER_PID,
          helperPgid: SYNTH_HELPER_PID,
          helperPath: fixture3.sealedHelperPath,
        })
      })
    }
    const launched3 = await svc3.launchTask(makeLaunchRequest(fixture3.allowedDoc))
    expect(launched3.ok).toBe(true)
    if (!launched3.ok) return
    const child3 = getLastSupervisorChild(fixture3.sealedHelperPath)
    child3.stderr.write('early crash')
    await Promise.resolve()
    child3.emitExit(4)
    expect(await launched3.handshakeReady).toEqual({
      ok: false,
      error: 'Supervisor exited with code 4 before helper handshake completed: early crash',
    })
    expect(await launched3.result).toEqual({
      outcome: 'error',
      verifiedEdits: 0,
      summary: '',
      error: 'early crash',
    })
    await launched3.stop()

    // 4. Native stop before handshake_ready settles CANCELLED_BY_USER instead of generic exit code error
    const baseDir4 = await makeTempDir('assist-pre-hs-stop-')
    const fixture4 = await createSealedFixture(baseDir4)
    const td4 = makeInMemoryTeardownOps(fixture4.sealedNodePath, fixture4.sealedHelperPath)
    const svc4 = makeService(fixture4, td4.ops, {}, { shellLivenessChannel: createFakeShellChannel() })
    mockState.spawnHandler = (_cmd, _args, _opts, c) => {
      void c.waitForLaunchMessage().then(() => {
        c.emitStatus({
          type: 'helper_published',
          helperPid: SYNTH_HELPER_PID,
          helperPgid: SYNTH_HELPER_PID,
          helperPath: fixture4.sealedHelperPath,
        })
      })
    }
    const launched4 = await svc4.launchTask(makeLaunchRequest(fixture4.allowedDoc))
    expect(launched4.ok).toBe(true)
    if (!launched4.ok) return
    const child4 = getLastSupervisorChild(fixture4.sealedHelperPath)
    child4.emitStatus({ type: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 })
    child4.emitStatus({ type: 'control_event', action: 'stop', monotonicNs: '110', revocationSeq: 1 })
    await Promise.resolve()
    child4.emitExit(143)
    expect(await launched4.handshakeReady).toEqual({
      ok: false,
      code: 'CANCELLED_BY_USER',
      error: 'Assistance stopped before handshake completed',
    })
    await launched4.stop()

    // 5. ui_action_outcome is gated before handshake_ready and forwarded once ready
    const baseDir5 = await makeTempDir('assist-ui-outcome-')
    const fixture5 = await createSealedFixture(baseDir5)
    const td5 = makeInMemoryTeardownOps(fixture5.sealedNodePath, fixture5.sealedHelperPath)
    const svc5 = makeService(fixture5, td5.ops, {}, { shellLivenessChannel: createFakeShellChannel() })
    let launchMsg5: Record<string, unknown> | undefined
    mockState.spawnHandler = (_cmd, _args, _opts, c) => {
      void c.waitForLaunchMessage().then((msg) => {
        launchMsg5 = msg
        c.emitStatus({
          type: 'helper_published',
          helperPid: SYNTH_HELPER_PID,
          helperPgid: SYNTH_HELPER_PID,
          helperPath: fixture5.sealedHelperPath,
        })
      })
    }
    const events5: DesktopAssistHostEvent[] = []
    const launched5 = await svc5.launchTask({
      ...makeLaunchRequest(fixture5.allowedDoc),
      onEvent: (ev) => { events5.push(ev) },
    })
    expect(launched5.ok).toBe(true)
    if (!launched5.ok) return
    const ticketId5 = String((launchMsg5!.helperConfig as Record<string, unknown>).ticketId)
    const child5 = getLastSupervisorChild(fixture5.sealedHelperPath)
    child5.emitStatus({ type: 'ui_action_outcome', ok: true, controlIdentifier: 'ignored-pre-hs' })
    child5.emitStatus({ type: 'native_start_confirmed', monotonicNs: '100', revocationSeq: 0 })
    child5.emitStatus({
      type: 'handshake_ready',
      ticketId: ticketId5,
      sessionId: `sess_${ticketId5}`,
      workerPid: SYNTH_WORKER_PID,
    })
    expect((await launched5.handshakeReady).ok).toBe(true)
    child5.emitStatus({
      type: 'ui_action_outcome',
      ok: true,
      action: 'press',
      outcome: 'verified',
      outcomeCode: 5,
      controlIdentifier: 'menubar:File>New Note',
      detail: 'created note',
    })
    child5.emitStatus({ type: 'ui_action_outcome', ok: false })
    await Promise.resolve()
    const uiEvs5 = events5.filter(e => e.type === 'ui_action_outcome')
    expect(uiEvs5).toEqual([
      {
        type: 'ui_action_outcome',
        ok: true,
        action: 'press',
        outcome: 'verified',
        outcomeCode: 5,
        controlIdentifier: 'menubar:File>New Note',
        detail: 'created note',
      },
      {
        type: 'ui_action_outcome',
        ok: false,
        controlIdentifier: '',
        detail: '',
      },
    ])
    child5.emitExit(0)
    await launched5.stop()
  })
})

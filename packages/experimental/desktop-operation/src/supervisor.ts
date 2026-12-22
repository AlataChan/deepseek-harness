/**
 * Stdio owner for one shared desktop MCP process across POSIX and Windows.
 * On POSIX, holds the shared `flock` on `agent-desktop.lock`, passes that descriptor on fd 3,
 * and closes the descriptor only after the child exits. On Windows, holds the exclusive named pipe,
 * launches the native Job-containment launcher (`CREATE_SUSPENDED | CREATE_NO_WINDOW`, `KILL_ON_JOB_CLOSE`),
 * and releases the pipe only after the launcher confirms Job termination.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/supervisor
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, stat } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { basename, isAbsolute, join, win32 } from 'node:path'
import { acquireDesktopLeaseSet, DesktopLeaseBusyError, DesktopLeaseUnstableError, SHARED_DESKTOP_LEASE_HELD } from './lease.ts'
import type { DesktopLeaseSet } from './lease.ts'
import { assertNeverBackend, isDesktopOperationPlatform, type DesktopOperationBackend } from './platform.ts'

/** How the child inherits the supervisor's standard streams. */
export type SupervisorStdio = 'inherit' | 'ignore'

/** One supervisor launch. */
export interface SupervisorOptions {
  /** Host platform. The CLI passes `process.platform`. */
  readonly platform: NodeJS.Platform
  /** Host architecture. The CLI passes `process.arch`. */
  readonly arch: string
  /** Selected backend; defaults to `'agent-desktop'`. */
  readonly backend?: DesktopOperationBackend
  /** Absolute backend state directory (`AGENT_DESKTOP_HOME` or `CUA_DRIVER_RS_HOME`). Relative exits before the lock. */
  readonly home: string
  /** Absolute lock file (`<appData>/agent-desktop.lock`). */
  readonly lockPath: string
  /** Distinct legacy override lock paths held alongside `lockPath` and inherited by the child. */
  readonly legacyLockPaths?: readonly string[]
  /** Executable to spawn after the lock is held. */
  readonly binary: string
  /** Helper path forwarded as `AGENT_DESKTOP_MACOS_HELPER_PATH` (`agent-desktop` only). */
  readonly helper: string
  /** Dedicated Windows Job-containment launcher executable (`win32` only). */
  readonly win32Launcher?: string
  /** Arguments after `--`. */
  readonly args: readonly string[]
  /** Child standard streams. The CLI inherits them. */
  readonly stdio?: SupervisorStdio
  /** When false, hold the lock and wait for {@link SupervisorRun.stop} without spawning. */
  readonly spawn?: boolean
  /** When true, SIGTERM and SIGINT stop the child and then release the lock. */
  readonly signals?: boolean
  /** Writer for the busy line. The CLI uses stderr. */
  readonly stderr?: { write(chunk: string): void }
  /** Optional Windows named-pipe endpoint override for cross-platform unit tests. */
  readonly windowsEndpointOverride?: string
  /** Optional Windows stop-pipe endpoint override for cross-platform unit tests. */
  readonly windowsStopEndpointOverride?: string
}

/** A supervisor that has passed the platform and lock checks, or already finished. */
export interface SupervisorRun {
  /** Resolves with the process exit code once the lease is closed. */
  readonly exited: Promise<number>
  /**
   * Pid of the spawned child (or Windows Job launcher).
   * @returns the pid, or undefined before spawn and when spawn was skipped.
   */
  childPid(): number | undefined
  /**
   * Stop before spawn, or signal the child / Windows Job launcher and wait until the lease is released.
   * @returns when the lease is closed.
   */
  stop(): Promise<void>
}

const SENSITIVE_ENV_KEY = /(?:API_KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL)/iu

/**
 * Build a scrubbed child environment for `backend`, removing ambient credentials
 * and preventing cross-backend environment leakage (`AGENT_DESKTOP_*` never reaches `cua-driver`).
 * @param baseEnv - ambient process environment.
 * @param backend - selected backend.
 * @param home - absolute backend state directory.
 * @param helper - helper path (`agent-desktop` only).
 * @returns isolated child environment map.
 */
export function buildSupervisorChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  backend: DesktopOperationBackend,
  home: string,
  helper: string,
): NodeJS.ProcessEnv {
  const scrubbed: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue
    if (SENSITIVE_ENV_KEY.test(key)) continue
    if (backend === 'cua-driver' && key.startsWith('AGENT_DESKTOP_')) continue
    if (backend === 'agent-desktop' && key.startsWith('CUA_')) continue
    scrubbed[key] = value
  }
  switch (backend) {
    case 'agent-desktop':
      scrubbed.AGENT_DESKTOP_HOME = home
      scrubbed.AGENT_DESKTOP_MACOS_HELPER_PATH = helper
      return scrubbed
    case 'cua-driver':
      scrubbed.CUA_DRIVER_RS_HOME = home
      scrubbed.CUA_DRIVER_TELEMETRY_HOME = join(home, 'telemetry')
      scrubbed.CUA_DRIVER_RS_TELEMETRY_ENABLED = '0'
      scrubbed.CUA_TELEMETRY_ENABLED = '0'
      scrubbed.CUA_DRIVER_RS_UPDATE_CHECK = '0'
      return scrubbed
    /* v8 ignore next 2 -- closed-union exhaustiveness guard */
    default:
      return assertNeverBackend(backend)
  }
}

function isAbsoluteForPlatform(target: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' ? win32.isAbsolute(target) || isAbsolute(target) : isAbsolute(target)
}

/** Graceful stop-pipe server notifying the Windows Job launcher to terminate its Job. */
export interface StopChannel {
  /** Bound named-pipe or IPC socket endpoint. */
  readonly endpoint: string
  /** Send the stop byte and close connected client sockets without tearing down the server yet. */
  signal(): void
  /** Signal connected client sockets and close the listening server idempotently. */
  signalAndClose(): Promise<void>
}

/**
 * Open a local IPC / named-pipe stop channel used to signal the Windows Job launcher.
 * @param endpoint - Windows named-pipe path (or test IPC socket path).
 * @returns open {@link StopChannel}.
 */
export async function openStopChannel(endpoint: string): Promise<StopChannel> {
  const sockets = new Set<Socket>()
  const server: Server = createServer((socket) => {
    sockets.add(socket)
    socket.once('close', () => { sockets.delete(socket) })
    socket.on('error', () => { sockets.delete(socket) })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.once('listening', () => {
      server.off('error', reject)
      resolve()
    })
    server.listen(endpoint)
  })
  let closed = false
  const signal = (): void => {
    for (const socket of sockets) {
      if (!socket.destroyed) socket.end('1')
    }
  }
  return {
    endpoint,
    signal,
    async signalAndClose(): Promise<void> {
      if (closed) return
      closed = true
      signal()
      await new Promise<void>((resolve) => {
        server.close(() => { resolve() })
      })
    },
  }
}

/**
 * Take the shared-desktop lease and spawn `binary` (via the Job launcher on Windows), or return a finished run.
 * @param options - platform, backend, home, lock, and child command.
 * @returns the live run. Unsupported platforms, missing Windows containment launcher, and a held lock do not spawn the driver.
 */
export async function startSupervisor(options: SupervisorOptions): Promise<SupervisorRun> {
  const backend = options.backend ?? 'agent-desktop'
  const errOut = options.stderr ?? process.stderr
  if (!isDesktopOperationPlatform(options.platform, options.arch, backend)) return settled(0)
  if (options.home.trim() === '' || !isAbsoluteForPlatform(options.home, options.platform)) return settled(1)
  if (options.lockPath.trim() === '' || !isAbsoluteForPlatform(options.lockPath, options.platform)) return settled(1)
  const legacyLockPaths = options.legacyLockPaths ?? []
  for (const legacyPath of legacyLockPaths) {
    if (legacyPath.trim() === '' || !isAbsoluteForPlatform(legacyPath, options.platform)) return settled(1)
  }

  if (options.platform === 'win32' && options.spawn !== false) {
    const launcher = options.win32Launcher?.trim() ?? ''
    if (launcher === '' || !isAbsoluteForPlatform(launcher, 'win32')) {
      errOut.write('desktop-operation: Windows Job containment launcher is required before execution\n')
      return settled(1)
    }
    const launcherExists = await stat(launcher).then(info => info.isFile(), () => false)
    if (!launcherExists) {
      errOut.write(`desktop-operation: Windows Job containment launcher is missing: ${launcher}\n`)
      return settled(1)
    }
  }

  let lease: DesktopLeaseSet
  try {
    lease = await acquireDesktopLeaseSet(options.lockPath, legacyLockPaths, {
      platform: options.platform,
      ...(options.windowsEndpointOverride === undefined ? {} : { windowsEndpointOverride: options.windowsEndpointOverride }),
    })
  } catch (error: unknown) {
    if (error instanceof DesktopLeaseBusyError) {
      errOut.write(`${SHARED_DESKTOP_LEASE_HELD}\n`)
      return settled(2)
    }
    if (error instanceof DesktopLeaseUnstableError) return settled(1)
    throw error
  }

  try {
    await mkdir(options.home, { recursive: true, mode: 0o700 })
    if (backend === 'cua-driver') {
      await mkdir(join(options.home, 'telemetry'), { recursive: true, mode: 0o700 })
    }
  } catch (error: unknown) {
    await lease.release()
    throw error
  }

  let stopChannel: StopChannel | undefined
  if (options.platform === 'win32' && options.spawn !== false) {
    const stopEndpoint = options.windowsStopEndpointOverride ?? `\\\\.\\pipe\\octopus-do-stop-${randomUUID()}`
    try {
      stopChannel = await openStopChannel(stopEndpoint)
    } catch (error: unknown) {
      await lease.release()
      throw error
    }
  }

  return bind(lease, options, backend, stopChannel)
}

function settled(code: number): SupervisorRun {
  return {
    exited: Promise.resolve(code),
    childPid: () => undefined,
    stop: () => Promise.resolve(),
  }
}

function bind(
  lease: DesktopLeaseSet,
  options: SupervisorOptions,
  backend: DesktopOperationBackend,
  stopChannel: StopChannel | undefined,
): SupervisorRun {
  let child: ChildProcess | undefined
  let resolveExit!: (code: number) => void
  let rejectExit!: (error: unknown) => void
  const exited = new Promise<number>((resolve, reject) => { resolveExit = resolve; rejectExit = reject })
  let finished = false
  let detachSignals: () => void = () => {}
  const finish = (code: number): void => {
    if (finished) return
    finished = true
    detachSignals()
    const closeStop = stopChannel === undefined ? Promise.resolve() : stopChannel.signalAndClose()
    closeStop
      .then(() => lease.release())
      .then(() => { resolveExit(code) }, (error: unknown) => { rejectExit(error) })
  }
  const run: SupervisorRun = {
    exited,
    childPid: () => child?.pid,
    async stop() {
      if (child === undefined) {
        finish(0)
        await exited
        return
      }
      if (options.platform === 'win32' && stopChannel !== undefined) {
        await stopChannel.signalAndClose()
        const killFallback = setTimeout(() => {
          child?.kill()
        }, 3_000)
        try {
          await exited
        } finally {
          clearTimeout(killFallback)
        }
        return
      }
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      await exited
    },
  }
  if (options.spawn !== false) launch()
  return run

  function launch(): void {
    if (options.signals === true) {
      const onSignal = (): void => {
        run.stop().then(() => {}, (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          process.stderr.write(`desktop-operation: ${message}\n`)
          process.exit(1)
        })
      }
      process.once('SIGTERM', onSignal)
      process.once('SIGINT', onSignal)
      detachSignals = () => {
        process.off('SIGTERM', onSignal)
        process.off('SIGINT', onSignal)
      }
    }

    const childEnv = buildSupervisorChildEnv(process.env, backend, options.home, options.helper)

    if (options.platform === 'win32') {
      const launcher = options.win32Launcher as string
      const stopEndpoint = (stopChannel as StopChannel).endpoint
      child = spawn(
        launcher,
        [
          '--parent-pid',
          String(process.pid),
          '--lock-file',
          options.lockPath,
          '--stop-pipe',
          stopEndpoint,
          '--',
          options.binary,
          ...options.args,
        ],
        {
          stdio: options.stdio === 'ignore'
            ? ['ignore', 'ignore', 'ignore']
            : ['inherit', 'inherit', 'inherit'],
          env: childEnv,
          windowsHide: true,
        },
      )
    } else {
      child = spawn(options.binary, [...options.args], {
        stdio: options.stdio === 'ignore'
          ? ['ignore', 'ignore', 'ignore', ...lease.fds]
          : ['inherit', 'inherit', 'inherit', ...lease.fds],
        env: childEnv,
      })
    }
    child.once('error', () => { finish(1) })
    child.once('exit', (code) => { finish(code ?? 1) })
  }
}

/** Parsed supervisor command. */
export interface SupervisorCliArguments {
  /** Optional explicit backend from `--backend` (`'agent-desktop'` when omitted). */
  readonly backend?: DesktopOperationBackend
  /** Absolute lock file from `--lock`. */
  readonly lock: string
  /** Optional repeatable legacy override lock files from `--legacy-lock`. */
  readonly legacyLocks?: readonly string[]
  /** Executable from `--binary`. */
  readonly binary: string
  /** Optional Windows Job-containment launcher from `--win32-launcher`. */
  readonly win32Launcher?: string
  /** Arguments after `--`. */
  readonly args: readonly string[]
}

/** Platform, environment, and stderr used by one CLI invocation. */
export interface SupervisorCliIo {
  /** Host platform. The process CLI passes `process.platform`. */
  readonly platform: NodeJS.Platform
  /** Host architecture. The process CLI passes `process.arch`. */
  readonly arch: string
  /** Environment. `AGENT_DESKTOP_HOME` or `CUA_DRIVER_RS_HOME` must be absolute before spawn. */
  readonly env: NodeJS.ProcessEnv
  /** Writer for the usage line, the busy line, and failure text. */
  readonly stderr: { write(chunk: string): void }
}

/**
 * Parse `--lock`, `--binary`, optional `--backend` and `--win32-launcher`, and the child arguments after `--`.
 * A missing value, a value that starts with `--`, or an unknown `--backend` rejects parsing.
 * @param argv - arguments after the Node executable.
 * @returns parsed supervisor arguments, or undefined when invalid or incomplete.
 */
export function parseSupervisorArguments(argv: readonly string[]): SupervisorCliArguments | undefined {
  const separator = argv.indexOf('--')
  const own = separator === -1 ? argv : argv.slice(0, separator)
  const args = separator === -1 ? [] : argv.slice(separator + 1)
  let lock = ''
  const legacyLocks: string[] = []
  let binary = ''
  let backend: DesktopOperationBackend | undefined
  let win32Launcher: string | undefined
  for (let index = 0; index < own.length; index += 1) {
    const flag = own[index]
    const value = own[index + 1]
    if (flag === '--lock' || flag === '--legacy-lock' || flag === '--binary' || flag === '--backend' || flag === '--win32-launcher') {
      if (value === undefined || value.startsWith('--')) return undefined
      if (flag === '--lock') lock = value
      else if (flag === '--legacy-lock') legacyLocks.push(value)
      else if (flag === '--binary') binary = value
      else if (flag === '--win32-launcher') win32Launcher = value
      else {
        if (value !== 'agent-desktop' && value !== 'cua-driver') return undefined
        backend = value
      }
      index += 1
    }
  }
  if (lock === '' || binary === '') return undefined
  return {
    ...(backend === undefined ? {} : { backend }),
    lock,
    ...(legacyLocks.length === 0 ? {} : { legacyLocks }),
    binary,
    ...(win32Launcher === undefined ? {} : { win32Launcher }),
    args,
  }
}

/**
 * Run one supervisor command and return its process exit code.
 * SIGTERM and SIGINT on this process stop the child, then release the lock.
 * @param argv - arguments after the Node executable.
 * @param io - platform tuple, environment, and stderr writer.
 * @returns `0` for an unsupported platform or a zero child exit, `2` when the lease is held, and `1` for usage, home, or child failure.
 */
export async function executeSupervisorCli(argv: readonly string[], io: SupervisorCliIo): Promise<number> {
  const parsed = parseSupervisorArguments(argv)
  if (parsed === undefined) {
    io.stderr.write('desktop-operation: supervisor requires --lock and --binary\n')
    return 1
  }
  const backend = parsed.backend ?? 'agent-desktop'
  const home = backend === 'cua-driver'
    ? (io.env.CUA_DRIVER_RS_HOME ?? '')
    : (io.env.AGENT_DESKTOP_HOME ?? '')
  const helper = backend === 'agent-desktop'
    ? (io.env.AGENT_DESKTOP_MACOS_HELPER_PATH ?? '')
    : ''
  try {
    const run = await startSupervisor({
      platform: io.platform,
      arch: io.arch,
      backend,
      home,
      lockPath: parsed.lock,
      ...(parsed.legacyLocks === undefined ? {} : { legacyLockPaths: parsed.legacyLocks }),
      binary: parsed.binary,
      helper,
      ...(parsed.win32Launcher === undefined ? {} : { win32Launcher: parsed.win32Launcher }),
      args: parsed.args,
      signals: true,
      stderr: io.stderr,
    })
    return await run.exited
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    io.stderr.write(`desktop-operation: ${message}\n`)
    return 1
  }
}

/**
 * Start the CLI when `argv` names this program.
 * The module calls this with `process.argv`. A test can call it with an explicit list.
 * @param argv - full process arguments, including the executable.
 */
export function launchSupervisorCli(argv: readonly string[]): void {
  if (!invokedAsCli(argv)) return
  void executeSupervisorCli(argv.slice(2), {
    platform: process.platform,
    arch: process.arch,
    env: process.env,
    stderr: process.stderr,
  }).then((code) => {
    process.exit(code)
  })
}

function invokedAsCli(argv: readonly string[]): boolean {
  const separator = argv.indexOf('--')
  const own = separator === -1 ? argv : argv.slice(0, separator)
  return own.some((entry) => {
    const name = basename(entry)
    return name === 'supervisor.js' || name === 'supervisor.ts'
  })
}

launchSupervisorCli(process.argv)

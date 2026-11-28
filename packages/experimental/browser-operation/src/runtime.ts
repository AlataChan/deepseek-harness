/**
 * Session-scoped process ownership, birth-identity verification, serialized cleanup,
 * and `agent-browser 0.43.0` CLI process execution.
 * @module @deepseek-ai/dsh-experimental-browser-operation/runtime
 */

import { execFile, spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Branded } from '@deepseek-ai/dsh-brand'
import { SessionResources } from '@deepseek-ai/dsh-experimental-browser-use-runtime'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import type { ResolvedBrowserOperationConfig } from './config.ts'
import { resolveAndVerifyPinnedBinary } from './installer.ts'

const execFileAsync = promisify(execFile)

/**
 * macOS `sockaddr_un.sun_path` max length is 104 bytes; keep socket path under 96 bytes
 * to avoid `ENAMETOOLONG` when `runtimeRoot` sits in a deep test or user home directory.
 */
const MACOS_SOCKET_PATH_LIMIT = 96

/** Branded isolated browser session key owned by one live Agent activation. */
export type BrowserOperationSessionKey = Branded<'BrowserOperationSessionKey'>

/**
 * Construct a branded session key for one isolated browser instance.
 * @param value - Non-empty session key containing only safe ASCII identifier characters.
 * @returns Branded session key.
 */
export function BrowserOperationSessionKey(value: string): BrowserOperationSessionKey {
  if (!/^[a-zA-Z0-9_-]{1,48}$/u.test(value)) {
    throw new Error(`browser-operation: invalid session key ${JSON.stringify(value)}`)
  }
  return value as BrowserOperationSessionKey
}

/** Verified OS process identity captured from `ps` birth timestamp and full command line. */
export interface OwnedProcessIdentity {
  readonly pid: number
  readonly ppid: number
  readonly pgid: number
  readonly lstart: string
  readonly birthEpochMs: number
  readonly role: 'daemon' | 'browser'
  readonly command: string
}

/** Parsed process-table entry returned by `LC_ALL=C ps -ww -axo pid=,ppid=,pgid=,stat=,lstart=,command=`. */
export interface PsRow {
  readonly pid: number
  readonly ppid: number
  readonly pgid: number
  readonly stat?: string | undefined
  readonly lstart: string
  readonly birthEpochMs: number
  readonly command: string
}

/** Diagnostic snapshot of verified owned processes and cleanup state for one Agent. */
export interface OwnedProcessInspection {
  readonly sessionKey: string
  readonly daemonIdentity?: OwnedProcessIdentity | undefined
  readonly ownedIdentities: readonly OwnedProcessIdentity[]
  readonly socketDir: string
  readonly profileDir: string
  readonly cleanupRetained: boolean
  readonly lastOwnershipError?: string | undefined
}

/** Mutable per-Agent browser ownership state guarded by serialized per-session execution. */
export interface OwnedBrowserState {
  readonly sessionKey: BrowserOperationSessionKey
  socketDir: string
  profileDir: string
  openedAtMs: number
  daemonIdentity?: OwnedProcessIdentity | undefined
  readonly ownedIdentities: Map<number, OwnedProcessIdentity>
  routesInstalled: boolean
  cleanupRetained: boolean
  lastOwnershipError?: string | undefined
  disposing: boolean
  dirsActive: boolean
  activeExecution?: Promise<void> | undefined
  cleanupInFlight?: Promise<void> | undefined
}

/** Lifecycle event notifications for deterministic regression verification without sleeps. */
export interface RuntimeLifecycleObserver {
  onCleanupStart?: (sessionKey: string) => void | Promise<void>
  onCleanupEnd?: (sessionKey: string, error?: unknown) => void | Promise<void>
}

/** Injectable OS process primitives for deterministic unit testing of birth-identity checks. */
export interface ProcessInspector {
  readProcessTable: () => Promise<Map<number, PsRow>>
  sendSignal: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void
}

/**
 * Exact whitespace-delimited argv token check (never a bare substring match).
 * @param command - Full process command line string from `ps`.
 * @param token - Exact argument token to match.
 * @returns `true` if `token` appears as a whole whitespace-delimited token.
 */
export function hasExactArgToken(command: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  return new RegExp(`(?:^|\\s)${escaped}(?:\\s|$)`, 'u').test(command)
}

const PS_LINE_RE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/u

/**
 * Query the OS process table with `lstart` birth timestamps and full command lines.
 * Fails loudly if `ps` fails; never swallows inspection errors.
 * @returns Map keyed by PID.
 */
export async function readProcessTable(): Promise<Map<number, PsRow>> {
  const { stdout } = await execFileAsync('ps', ['-ww', '-axo', 'pid=,ppid=,pgid=,stat=,lstart=,command='], {
    env: { ...process.env, LC_ALL: 'C' },
    timeout: 5000,
    maxBuffer: 8 * 1024 * 1024,
  })
  const rows = new Map<number, PsRow>()
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue
    const match = PS_LINE_RE.exec(line)
    if (!match) continue
    const pid = Number(match[1])
    const ppid = Number(match[2])
    const pgid = Number(match[3])
    const stat = match[4] ?? ''
    const lstartRaw = match[5]
    const command = match[6]
    if (!stat || lstartRaw === undefined || command === undefined) continue
    const lstart = lstartRaw.replace(/\s+/g, ' ').trim()
    const birthEpochMs = Date.parse(lstart)
    if (!Number.isInteger(pid) || pid <= 1 || Number.isNaN(birthEpochMs)) continue
    rows.set(pid, { pid, ppid, pgid, stat, lstart, birthEpochMs, command })
  }
  return rows
}

function tryRealpath(filePath: string): string {
  try {
    return realpathSync(filePath)
  } catch (err) {
    // Missing or unreadable override paths still fail exact equality checks below.
    void err
    return filePath
  }
}

/**
 * Verify a candidate daemon PID against live OS birth identity and exact binary token.
 * Note: macOS `ps` `lstart` has 1-second resolution, so `minBirthEpochMs - 2000` accounts
 * for whole-second truncation; sub-second same-command PID reuse cannot be excluded by `ps`.
 * @param candidatePid - Candidate numeric PID from `.pid` file or `session info`.
 * @param table - Live OS process table snapshot.
 * @param expectedBinaryPath - Exact pinned `agent-browser` executable path.
 * @param minBirthEpochMs - Epoch timestamp when the session opened.
 * @param priorIdentity - Previously verified daemon identity, if any.
 * @returns Verified `OwnedProcessIdentity`.
 */
export function verifyCandidateDaemonRow(
  candidatePid: number,
  table: Map<number, PsRow>,
  expectedBinaryPath: string,
  minBirthEpochMs: number,
  priorIdentity?: OwnedProcessIdentity,
): OwnedProcessIdentity {
  if (!Number.isInteger(candidatePid) || candidatePid <= 1) {
    throw new Error(`browser-operation: invalid candidate daemon PID ${String(candidatePid)}`)
  }
  const row = table.get(candidatePid)
  if (row === undefined) {
    throw new Error(`browser-operation: candidate daemon PID ${candidatePid} does not exist in process table`)
  }
  const canonicalExpected = tryRealpath(expectedBinaryPath)
  const matchesBinary = hasExactArgToken(row.command, expectedBinaryPath)
    || (canonicalExpected !== expectedBinaryPath && hasExactArgToken(row.command, canonicalExpected))
  if (!matchesBinary) {
    throw new Error(
      `browser-operation: refused PID ${candidatePid} — command "${row.command}" does not match exact binary "${expectedBinaryPath}"`,
    )
  }
  if (row.birthEpochMs < minBirthEpochMs - 2000) {
    throw new Error(
      `browser-operation: refused PID ${candidatePid} — process birth "${row.lstart}" predates session open`,
    )
  }
  if (priorIdentity !== undefined && (priorIdentity.lstart !== row.lstart || priorIdentity.command !== row.command)) {
    throw new Error(
      `browser-operation: refused PID ${candidatePid} — birth identity changed (expected "${priorIdentity.lstart}", got "${row.lstart}")`,
    )
  }
  return {
    pid: row.pid,
    ppid: row.ppid,
    pgid: row.pgid,
    lstart: row.lstart,
    birthEpochMs: row.birthEpochMs,
    role: 'daemon',
    command: row.command,
  }
}

/**
 * Discover and verify all browser processes matching exact `--user-data-dir=<profileDir>`
 * and born at or after session open.
 * @param table - Live OS process table snapshot.
 * @param profileDir - Isolated session profile directory.
 * @param minBirthEpochMs - Epoch timestamp when the session opened.
 * @param priorIdentities - Previously recorded identities for PID-reuse detection.
 * @returns Verified browser identities.
 */
export function verifyOwnedBrowserRows(
  table: Map<number, PsRow>,
  profileDir: string,
  minBirthEpochMs: number,
  priorIdentities: Map<number, OwnedProcessIdentity>,
): OwnedProcessIdentity[] {
  const exactProfileFlag = `--user-data-dir=${profileDir}`
  const matched: OwnedProcessIdentity[] = []
  for (const row of table.values()) {
    if (!hasExactArgToken(row.command, exactProfileFlag)) continue
    if (row.birthEpochMs < minBirthEpochMs - 2000) {
      throw new Error(
        `browser-operation: refused browser PID ${row.pid} — birth "${row.lstart}" predates session open`,
      )
    }
    const prior = priorIdentities.get(row.pid)
    if (prior !== undefined && (prior.lstart !== row.lstart || prior.command !== row.command)) {
      throw new Error(
        `browser-operation: refused browser PID ${row.pid} — birth identity changed (PID reuse suspected)`,
      )
    }
    matched.push({
      pid: row.pid,
      ppid: row.ppid,
      pgid: row.pgid,
      lstart: row.lstart,
      birthEpochMs: row.birthEpochMs,
      role: 'browser',
      command: row.command,
    })
  }
  return matched
}

function extractExecutableBasename(command: string): string {
  const [rawPrefix = ''] = command.split(/\s--/u, 1)
  const beforeFlags = rawPrefix.trim()
  const idx = beforeFlags.lastIndexOf('/')
  return idx >= 0 ? beforeFlags.slice(idx + 1) : beforeFlags
}

function isKernelTeardownMatch(row: PsRow, identity: OwnedProcessIdentity): boolean {
  if (row.lstart !== identity.lstart) return false
  if (row.stat?.startsWith('Z') === true || row.command === '<defunct>') return true
  const commMatch = /^\(([^)]+)\)$/u.exec(row.command.trim())
  const kernelComm = commMatch?.[1]
  if (kernelComm === undefined) return false
  const execBase = extractExecutableBasename(identity.command)
  return execBase.length > 0 && kernelComm.length >= Math.min(execBase.length, 12) && execBase.startsWith(kernelComm)
}

/**
 * Verify a previously recorded identity is still the exact same process in `table` before signaling.
 * @param identity - Previously verified process identity.
 * @param table - Fresh OS process table snapshot.
 * @returns `true` if still live and matching; `false` if already gone or in kernel teardown.
 */
export function confirmLiveIdentityBeforeSignal(identity: OwnedProcessIdentity, table: Map<number, PsRow>): boolean {
  const row = table.get(identity.pid)
  if (row === undefined) return false
  // Processes in kernel exit/teardown (`Z` / `<defunct>` / XNU `(<p_comm>)`) have released user argv memory;
  // when birth timestamp and executable comm match, teardown is already irreversible and no signal is needed.
  if (isKernelTeardownMatch(row, identity)) {
    return false
  }
  if (row.lstart !== identity.lstart || row.command !== identity.command) {
    throw new Error(
      `browser-operation: refusing to signal PID ${identity.pid} — birth identity mismatch (recorded "${identity.lstart}" [${identity.command.slice(0, 120)}], live "${row.lstart}" [${row.command.slice(0, 120)}], stat "${row.stat ?? 'unknown'}")`,
    )
  }
  return true
}

function sendSignalStrict(pid: number, sig: 'SIGTERM' | 'SIGKILL'): void {
  try {
    process.kill(pid, sig)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return
    throw new Error(`browser-operation: failed to send ${sig} to verified PID ${pid}: ${String(error)}`, { cause: error })
  }
}

const DEFAULT_INSPECTOR: ProcessInspector = {
  readProcessTable,
  sendSignal: sendSignalStrict,
}

/**
 * Terminate verified owned identities (`SIGTERM` then `SIGKILL` after `graceMs`), confirming
 * birth identity before every signal and returning any verified survivors.
 * @param identities - Verified process identities to stop.
 * @param graceMs - Milliseconds to wait after `SIGTERM` before `SIGKILL`.
 * @param inspector - Process table and signal primitives.
 * @returns Verified identities that remained alive past hard-kill deadline.
 */
export async function terminateVerifiedIdentities(
  identities: readonly OwnedProcessIdentity[],
  graceMs: number,
  inspector: ProcessInspector = DEFAULT_INSPECTOR,
): Promise<OwnedProcessIdentity[]> {
  if (identities.length === 0) return []
  let table = await inspector.readProcessTable()
  const stillLive: OwnedProcessIdentity[] = []
  for (const id of identities) {
    if (confirmLiveIdentityBeforeSignal(id, table)) {
      inspector.sendSignal(id.pid, 'SIGTERM')
      stillLive.push(id)
    }
  }
  if (stillLive.length === 0) return []

  const deadline = Date.now() + graceMs
  while (Date.now() < deadline) {
    table = await inspector.readProcessTable()
    if (stillLive.every(id => !confirmLiveIdentityBeforeSignal(id, table))) return []
    await new Promise(resolveWait => setTimeout(resolveWait, 50))
  }

  table = await inspector.readProcessTable()
  for (const id of stillLive) {
    if (confirmLiveIdentityBeforeSignal(id, table)) {
      inspector.sendSignal(id.pid, 'SIGKILL')
    }
  }

  const hardDeadline = Date.now() + 600
  while (Date.now() < hardDeadline) {
    table = await inspector.readProcessTable()
    if (stillLive.every(id => !confirmLiveIdentityBeforeSignal(id, table))) return []
    await new Promise(resolveWait => setTimeout(resolveWait, 40))
  }

  table = await inspector.readProcessTable()
  return stillLive.filter(id => confirmLiveIdentityBeforeSignal(id, table))
}

/**
 * Build a scrubbed child environment with fixed `AGENT_BROWSER_SOCKET_DIR`.
 * @param socketDir - Private session socket directory path.
 * @returns Scrubbed environment variables for spawning `agent-browser`.
 */
export function buildCliEnvironment(socketDir: string): Record<string, string> {
  const filtered = Object.fromEntries(
    Object.entries(scrubbedParentEnv()).filter(([key]) => !key.toUpperCase().startsWith('AGENT_BROWSER_')),
  )
  filtered.AGENT_BROWSER_SOCKET_DIR = socketDir
  filtered.AGENT_BROWSER_NO_VERSION_CHECK = '1'
  return filtered
}

/** Error tagged with a browser-operation classification code. */
export class BrowserOperationError extends Error {
  constructor(
    readonly code: 'NEED_SETUP' | 'CHECKSUM_MISMATCH' | 'CANCELED' | 'TIMEOUT' | 'OWNERSHIP_ERROR' | 'EXECUTION_ERROR',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'BrowserOperationError'
  }
}

/**
 * Manages per-Session `agent-browser` ownership, strictly serialized operations/cleanup,
 * and Host disposal across live `Agent` activations.
 */
export class BrowserSessionRuntime {
  private readonly states = new Map<Agent, OwnedBrowserState>()
  private readonly resources: SessionResources<OwnedBrowserState>
  private counter = 0
  private lastVerifiedBinaryPath: string | undefined

  /**
   * @param ctx - Host Cordis context owning `agents` and lifetime disposal.
   * @param config - Resolved plugin configuration.
   * @param inspector - Optional process inspector override for deterministic testing.
   * @param observer - Optional lifecycle observer for deterministic serialization testing.
   */
  constructor(
    ctx: Context,
    private readonly config: ResolvedBrowserOperationConfig,
    private readonly inspector: ProcessInspector = DEFAULT_INSPECTOR,
    private readonly observer?: RuntimeLifecycleObserver,
  ) {
    this.resources = new SessionResources<OwnedBrowserState>(ctx, {
      label: 'browser-operation',
      exclusive: false,
      open: async (agent, signal) => {
        signal.throwIfAborted()
        if (this.states.size >= this.config.maxConcurrentSessions && !this.states.has(agent)) {
          throw new BrowserOperationError(
            'EXECUTION_ERROR',
            `Maximum concurrent browser sessions (${this.config.maxConcurrentSessions}) reached; close another session first.`,
          )
        }
        const state = await this.allocateState(agent)
        this.states.set(agent, state)
        return {
          value: state,
          close: async () => {
            state.disposing = true
            if (state.activeExecution !== undefined) {
              await state.activeExecution.catch(() => {})
            }
            await this.closeOwnedState(state)
            this.states.delete(agent)
          },
        }
      },
    })

    ctx.effect(() => async () => {
      await this.dispose()
    }, 'browserOperation.resources')
  }

  /** Number of live Agents currently tracked with an allocated or retained browser state. */
  get activeSessionCount(): number {
    return this.states.size
  }

  /**
   * Inspect verified birth identities and cleanup state for a live Agent.
   * @param agent - Owning live Agent.
   * @returns Inspection record, or `undefined` if this Agent has no allocated state.
   */
  inspectOwnedProcesses(agent: Agent): OwnedProcessInspection | undefined {
    const state = this.states.get(agent)
    if (state === undefined) return undefined
    return {
      sessionKey: state.sessionKey,
      ...(state.daemonIdentity !== undefined ? { daemonIdentity: state.daemonIdentity } : {}),
      ownedIdentities: [...state.ownedIdentities.values()],
      socketDir: state.socketDir,
      profileDir: state.profileDir,
      cleanupRetained: state.cleanupRetained,
      ...(state.lastOwnershipError !== undefined ? { lastOwnershipError: state.lastOwnershipError } : {}),
    }
  }

  /**
   * Stop admission and await complete verified cleanup of every Session's browser and daemon.
   * @returns Resolves when all owned sessions have settled cleanly; rejects if cleanup fails.
   */
  async dispose(): Promise<void> {
    await this.resources.dispose()
    this.states.clear()
  }

  /**
   * Run a serialized operation for `agent`.
   * Guarantees any abort/timeout cleanup completes inside the serialized per-Session queue
   * BEFORE any queued subsequent operation on the same Session begins.
   * @param agent - Owning live Agent.
   * @param callerSignal - Caller/turn abort signal.
   * @param fn - Operation body receiving the owned session state and combined abort signal.
   * @returns Result of `fn`.
   */
  async runSerialized<R>(
    agent: Agent,
    callerSignal: AbortSignal,
    fn: (state: OwnedBrowserState, combinedSignal: AbortSignal) => Promise<R>,
  ): Promise<R> {
    if (callerSignal.aborted) {
      throw new BrowserOperationError('CANCELED', 'Browser operation canceled before queuing', { cause: callerSignal.reason })
    }
    const existing = this.states.get(agent)
    if (existing?.cleanupRetained) {
      throw new BrowserOperationError(
        'OWNERSHIP_ERROR',
        `Previous browser cleanup failed (${existing.lastOwnershipError ?? 'unresolved survivors'}); refusing to recreate browser.`,
      )
    }

    // Pass an internal non-caller-aborting signal to SessionResources.run() so caller abort
    // NEVER bypasses entry.tail before this operation finishes killing & reaping its processes.
    const queueTurnController = new AbortController()
    return this.resources.run(agent, queueTurnController.signal, async (state, sessionSignal) => {
      if (state.disposing || sessionSignal.aborted) {
        throw new BrowserOperationError('CANCELED', 'Browser session is closing')
      }
      if (callerSignal.aborted) {
        throw new BrowserOperationError('CANCELED', 'Browser operation canceled while queued', { cause: callerSignal.reason })
      }
      if (state.cleanupRetained) {
        throw new BrowserOperationError(
          'OWNERSHIP_ERROR',
          `Previous browser cleanup failed (${state.lastOwnershipError ?? 'unresolved survivors'}); refusing to recreate browser.`,
        )
      }

      const combined = AbortSignal.any([callerSignal, sessionSignal])
      const execution = (async (): Promise<R> => {
        if (state.daemonIdentity === undefined && state.ownedIdentities.size === 0 && !state.dirsActive) {
          await this.prepareFreshDirectories(state)
        }
        try {
          const result = await fn(state, combined)
          await this.captureOwnedIdentities(state).catch((err: unknown) => {
            state.cleanupRetained = true
            state.lastOwnershipError = err instanceof Error ? err.message : String(err)
          })
          if (state.cleanupRetained) {
            throw new BrowserOperationError(
              'OWNERSHIP_ERROR',
              `Ownership verification failed: ${state.lastOwnershipError ?? 'unknown error'}`,
            )
          }
          return result
        } catch (error) {
          const isTimeout = error instanceof BrowserOperationError && error.code === 'TIMEOUT'
          const isCanceled = callerSignal.aborted
            || sessionSignal.aborted
            || (error instanceof BrowserOperationError && error.code === 'CANCELED')
          if (isTimeout || isCanceled) {
            // Serialize complete process cleanup BEFORE releasing entry.tail to queued work!
            try {
              await this.closeOwnedState(state)
            } catch (cleanupErr) {
              throw new BrowserOperationError(
                'OWNERSHIP_ERROR',
                `Action interrupted (${error instanceof Error ? error.message : String(error)}) and cleanup failed visibly: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`,
                { cause: cleanupErr },
              )
            }
          }
          if (error instanceof BrowserOperationError) throw error
          if (callerSignal.aborted || sessionSignal.aborted) {
            throw new BrowserOperationError('CANCELED', 'Browser operation canceled', { cause: error })
          }
          throw error
        }
      })()

      state.activeExecution = execution.then(() => {}, () => {})
      try {
        return await execution
      } finally {
        state.activeExecution = undefined
      }
    })
  }

  /**
   * Explicitly close the owned browser and daemon for `agent` inside the serialized Session queue.
   * @param agent - Owning live Agent.
   * @param callerSignal - Optional cancellation signal (only checked prior to starting close).
   */
  async closeSession(agent: Agent, callerSignal?: AbortSignal): Promise<void> {
    const existing = this.states.get(agent)
    if (existing === undefined) return
    if (callerSignal?.aborted) {
      throw new BrowserOperationError('CANCELED', 'Close canceled before start', { cause: callerSignal.reason })
    }
    const queueTurnController = new AbortController()
    await this.resources.run(agent, queueTurnController.signal, async (state) => {
      const exec = this.closeOwnedState(state)
      state.activeExecution = exec.then(() => {}, () => {})
      try {
        await exec
      } finally {
        state.activeExecution = undefined
      }
    })
  }

  /**
   * Spawn the pinned `agent-browser 0.43.0` CLI after verifying its SHA-256 digest.
   * Waits for child process exit even on abort/timeout before returning or throwing.
   * @param state - Owned browser state supplying fixed `--session` and `AGENT_BROWSER_SOCKET_DIR`.
   * @param args - Fixed CLI arguments (never user/model-controlled overrides).
   * @param signal - Combined abort signal.
   * @param timeoutMs - Action timeout override.
   * @returns Captured stdout and stderr.
   */
  async runCli(
    state: OwnedBrowserState,
    args: readonly string[],
    signal: AbortSignal,
    timeoutMs: number = this.config.actionTimeoutMs,
  ): Promise<{ stdout: string; stderr: string }> {
    signal.throwIfAborted()
    const dep = await resolveAndVerifyPinnedBinary(this.config)
    if (!dep.ok) {
      throw new BrowserOperationError(
        dep.code === 'CHECKSUM_MISMATCH' ? 'CHECKSUM_MISMATCH' : 'NEED_SETUP',
        dep.message,
      )
    }
    this.lastVerifiedBinaryPath = dep.binaryPath
    return this.spawnVerifiedCli(dep.binaryPath, state, args, signal, timeoutMs)
  }

  private async spawnVerifiedCli(
    binaryPath: string,
    state: OwnedBrowserState,
    args: readonly string[],
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<{ stdout: string; stderr: string }> {
    signal.throwIfAborted()
    const env = buildCliEnvironment(state.socketDir)
    const fullArgs = ['--session', state.sessionKey, ...args]

    return new Promise((resolveCli, rejectCli) => {
      const child = spawn(binaryPath, fullArgs, {
        cwd: state.socketDir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })

      let stdout = ''
      let stderr = ''
      let settled = false
      let terminationError: Error | undefined
      let killTimer: ReturnType<typeof setTimeout> | undefined

      const cleanupListeners = (): void => {
        clearTimeout(timer)
        if (killTimer !== undefined) clearTimeout(killTimer)
        signal.removeEventListener('abort', onAbort)
      }

      const settle = (err?: Error): void => {
        if (settled) return
        settled = true
        cleanupListeners()
        if (err !== undefined) rejectCli(err)
        else resolveCli({ stdout, stderr })
      }

      const terminateAndAwaitExit = (reason: Error): void => {
        if (terminationError === undefined) terminationError = reason
        if (child.exitCode !== null || child.signalCode !== null) {
          settle(terminationError)
          return
        }
        try {
          child.kill('SIGTERM')
        } catch {
          // Ignore ESRCH; exit listener or next check will settle.
        }
        if (killTimer === undefined) {
          const escalationMs = Math.min(400, this.config.shutdownGraceMs)
          killTimer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              try {
                child.kill('SIGKILL')
              } catch {
                // Ignore ESRCH.
              }
            }
          }, escalationMs)
          killTimer.unref()
        }
      }

      const onAbort = (): void => {
        terminateAndAwaitExit(
          new BrowserOperationError('CANCELED', 'Browser operation canceled', { cause: signal.reason }),
        )
      }

      const timer = setTimeout(() => {
        terminateAndAwaitExit(
          new BrowserOperationError('TIMEOUT', `browser-operation timed out after ${timeoutMs}ms`),
        )
      }, timeoutMs)

      signal.addEventListener('abort', onAbort, { once: true })
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8')
      })
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8')
      })
      child.once('error', (err) => {
        settle(terminationError ?? new BrowserOperationError('EXECUTION_ERROR', err.message, { cause: err }))
      })
      child.once('exit', (code, sig) => {
        if (terminationError !== undefined) {
          settle(terminationError)
          return
        }
        if (code === 0) {
          settle()
          return
        }
        const detail = (stderr || stdout).trim()
        settle(
          new BrowserOperationError(
            'EXECUTION_ERROR',
            `agent-browser exited with code=${String(code)} signal=${String(sig)}${detail ? `: ${detail}` : ''}`,
          ),
        )
      })
    })
  }

  /**
   * Capture and verify daemon and browser OS birth identities for `state`.
   * @param state - Owned browser state.
   * @param daemonPidHint - Optional PID reported by `session info --json`.
   */
  async captureOwnedIdentities(state: OwnedBrowserState, daemonPidHint?: number): Promise<void> {
    if (!state.dirsActive && daemonPidHint === undefined && state.daemonIdentity === undefined && state.ownedIdentities.size === 0) {
      return
    }
    const table = await this.inspector.readProcessTable()
    const expectedBinary = this.lastVerifiedBinaryPath ?? (await this.resolveExpectedBinaryForInspection())

    let candidateDaemonPid = daemonPidHint ?? state.daemonIdentity?.pid
    if (candidateDaemonPid === undefined && state.dirsActive) {
      const pidText = await readFile(join(state.socketDir, `${state.sessionKey}.pid`), 'utf8').catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return ''
        throw error
      })
      const trimmed = pidText.trim()
      if (trimmed.length > 0) {
        const parsed = Number(trimmed)
        if (!Number.isInteger(parsed) || parsed <= 1) {
          throw new Error(`browser-operation: corrupt pid file content "${trimmed}"`)
        }
        candidateDaemonPid = parsed
      }
    }

    if (candidateDaemonPid !== undefined && table.has(candidateDaemonPid)) {
      if (expectedBinary === undefined) {
        throw new Error('browser-operation: cannot verify daemon identity without a resolved pinned binary path')
      }
      const verifiedDaemon = verifyCandidateDaemonRow(
        candidateDaemonPid,
        table,
        expectedBinary,
        state.openedAtMs,
        state.daemonIdentity,
      )
      state.daemonIdentity = verifiedDaemon
      state.ownedIdentities.set(verifiedDaemon.pid, verifiedDaemon)
    }

    const verifiedBrowsers = verifyOwnedBrowserRows(table, state.profileDir, state.openedAtMs, state.ownedIdentities)
    for (const browser of verifiedBrowsers) {
      state.ownedIdentities.set(browser.pid, browser)
    }
  }

  /**
   * Serialize and perform full verified teardown of `state`.
   * Retains `socketDir`, `profileDir`, and `cleanupRetained = true` on ANY verification or
   * signal failure so cleanup remains retryable and ownership is never silently dropped.
   * @param state - Owned browser state to close.
   */
  closeOwnedState(state: OwnedBrowserState): Promise<void> {
    if (state.cleanupInFlight !== undefined) {
      return state.cleanupInFlight
    }
    const run = this.performCloseOwnedState(state).finally(() => {
      if (state.cleanupInFlight === run) {
        state.cleanupInFlight = undefined
      }
    })
    state.cleanupInFlight = run
    return run
  }

  private async performCloseOwnedState(state: OwnedBrowserState): Promise<void> {
    await this.observer?.onCleanupStart?.(state.sessionKey)
    let cleanupErr: unknown
    try {
      if (!state.dirsActive && state.daemonIdentity === undefined && state.ownedIdentities.size === 0 && !state.cleanupRetained) {
        return
      }
      await this.captureOwnedIdentities(state)

      const tableBeforeClose = await this.inspector.readProcessTable()
      const daemonStillAlive = state.daemonIdentity !== undefined
        && confirmLiveIdentityBeforeSignal(state.daemonIdentity, tableBeforeClose)

      if (daemonStillAlive) {
        const dep = await resolveAndVerifyPinnedBinary(this.config)
        if (dep.ok) {
          this.lastVerifiedBinaryPath = dep.binaryPath
          await this.spawnVerifiedCli(
            dep.binaryPath,
            state,
            ['close', '--json'],
            new AbortController().signal,
            Math.min(5000, this.config.shutdownGraceMs * 2),
          ).catch(() => {})
        }
      }

      await this.captureOwnedIdentities(state)
      const tableAfterClose = await this.inspector.readProcessTable()
      const pending: OwnedProcessIdentity[] = []
      for (const identity of state.ownedIdentities.values()) {
        if (confirmLiveIdentityBeforeSignal(identity, tableAfterClose)) {
          pending.push(identity)
        }
      }

      const survivors = await terminateVerifiedIdentities(pending, this.config.shutdownGraceMs, this.inspector)
      if (survivors.length > 0) {
        const desc = survivors.map(s => `${s.role}:${s.pid}@${s.lstart}`).join(', ')
        throw new Error(`browser-operation: cleanup incomplete; verified owned survivors remain: ${desc}`)
      }

      const finalTable = await this.inspector.readProcessTable()
      const remainingBrowsers = verifyOwnedBrowserRows(finalTable, state.profileDir, state.openedAtMs, state.ownedIdentities)
      if (remainingBrowsers.length > 0) {
        const desc = remainingBrowsers.map(s => `${s.role}:${s.pid}@${s.lstart}`).join(', ')
        throw new Error(`browser-operation: post-cleanup audit found owned browser survivors: ${desc}`)
      }

      state.cleanupRetained = false
      state.lastOwnershipError = undefined
      state.ownedIdentities.clear()
      state.daemonIdentity = undefined
      state.routesInstalled = false
      state.dirsActive = false
      await rm(state.socketDir, { recursive: true, force: true })
      await rm(state.profileDir, { recursive: true, force: true })
    } catch (error) {
      cleanupErr = error
      state.cleanupRetained = true
      state.lastOwnershipError = error instanceof Error ? error.message : String(error)
      throw error
    } finally {
      await this.observer?.onCleanupEnd?.(state.sessionKey, cleanupErr)
    }
  }

  private async resolveExpectedBinaryForInspection(): Promise<string | undefined> {
    if (this.config.binaryPath !== undefined) return this.config.binaryPath
    const dep = await resolveAndVerifyPinnedBinary(this.config)
    return dep.ok ? dep.binaryPath : undefined
  }

  private async allocateState(agent: Agent): Promise<OwnedBrowserState> {
    const cleanId = String(agent.session.header.id).replace(/[^a-zA-Z0-9_-]/gu, '_').slice(0, 16) || 'session'
    const sessionKey = BrowserOperationSessionKey(`bo_${cleanId}_${++this.counter}`)
    const state: OwnedBrowserState = {
      sessionKey,
      socketDir: '',
      profileDir: '',
      openedAtMs: Date.now(),
      ownedIdentities: new Map(),
      routesInstalled: false,
      cleanupRetained: false,
      disposing: false,
      dirsActive: false,
    }
    await this.prepareFreshDirectories(state)
    return state
  }

  private async prepareFreshDirectories(state: OwnedBrowserState): Promise<void> {
    const sessionRootRaw = join(this.config.runtimeRoot, 'sessions')
    await mkdir(sessionRootRaw, { recursive: true, mode: 0o700 })
    const sessionRoot = await realpath(sessionRootRaw)
    const profileDir = await realpath(await mkdtemp(join(sessionRoot, 'prof-')))

    // Keep Unix socket path strictly below macOS 104-byte sun_path limit.
    const candidateSockBase = join(sessionRoot, 'sock-')
    const expectedSockLen = Buffer.byteLength(`${candidateSockBase}XXXXXX/${state.sessionKey}.sock`, 'utf8')
    const sockParent = expectedSockLen < MACOS_SOCKET_PATH_LIMIT ? sessionRoot : await realpath(tmpdir())
    const socketDir = await realpath(await mkdtemp(join(sockParent, 'dsh-bo-')))

    state.socketDir = socketDir
    state.profileDir = profileDir
    state.openedAtMs = Date.now()
    state.dirsActive = true
  }
}

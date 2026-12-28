/**
 * Sealed single-task assistance supervisor (`lib/assist-supervisor.js`).
 * Owns one shared monotonic deadline from the last verified end-to-end heartbeat,
 * detects a hung Tauri shell over an open pipe even when downstream heartbeats stay healthy,
 * verifies the bundled helper's strict macOS code signature and designated requirement before launch,
 * spawns the helper in its own subordinate POSIX process group (`helperPgid`), and enforces
 * bounded revocation (<= 3 s) and forced termination (<= 4.5 s).
 * @module @deepseek-ai/dsh-experimental-desktop-operation/assist-supervisor
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { closeSync, createReadStream, createWriteStream } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'
import {
  ASSIST_MAX_COMBINED_SHUTDOWN_MS,
  ASSIST_MAX_REVOCATION_BUDGET_MS,
  intersectAssistPolicyWithSealedCeiling,
  loadSealedAssistPolicy,
  resolveAssistPolicyConfig,
  type DesktopAssistPolicyConfig,
} from './assist-config.ts'
import {
  activeTeardownPath,
  posixFsTeardownOps,
  readActiveTeardownRecord,
  type ActiveTeardownReadResult,
} from './assist-teardown.ts'
import { acquireDesktopLeaseSet, DesktopLeaseBusyError, type DesktopLeaseSet } from './lease.ts'
import { lockFilePath, resolveCanonicalAssistAppDataDirectory } from './state-directory.ts'

/** Signing mode enforced by the pre-launch helper signature verifier. */
export type AssistSigningVerificationMode = 'internal-adhoc' | 'public-developer-id'

/** Maximum duration for one synchronous `codesign` pre-launch probe. */
const SYNC_CODESIGN_PROBE_TIMEOUT_MS = 5_000

/** Maximum duration for one synchronous `/bin/ps` self-PGID probe. */
const SYNC_PS_PROBE_TIMEOUT_MS = 1_000

/** Result fields inspected from a synchronous `codesign` or `/bin/ps` probe. */
export interface AssistSyncResult {
  /** Exit status, or `null` when terminated by signal or timeout. */
  readonly status: number | null
  /** Captured UTF-8 standard output, or `null` on spawn failure. */
  readonly stdout: string | null
  /** Captured UTF-8 standard error, or `null` on spawn failure. */
  readonly stderr: string | null
  /** Spawn or timeout error, if any. */
  readonly error?: Error
}

/** Narrow synchronous command runner signature used for bounded `codesign` and `ps` probes. */
export type AssistSyncRunner = (
  command: string,
  args: readonly string[],
  options: { readonly encoding: 'utf8'; readonly timeout: number },
) => AssistSyncResult

/** Narrow child-process spawner signature used by {@link launchSupervisedAssistHelper}. */
export type AssistHelperSpawner = (
  command: string,
  args: readonly string[],
  options: {
    readonly stdio: Array<'pipe' | 'ignore' | number>
    readonly detached: false
    readonly env: Record<string, string>
  },
) => ChildProcess

/** Narrow platform primitives injected into {@link createDarwinAssistSupervisorOps}. */
export interface DarwinAssistPlatformOps {
  /** Synchronous command runner used for `codesign` probes (defaults to `node:child_process` `spawnSync`). */
  readonly spawnSync?: AssistSyncRunner
  /** POSIX signal or liveness probe callback (defaults to `process.kill`). */
  readonly kill?: (pid: number, signal?: NodeJS.Signals | number) => boolean
  /** Monotonic millisecond clock (defaults to `Math.trunc(performance.now())`). */
  readonly nowMs?: () => number
}

/** Injectable pre-launch signature, liveness, and optional process-launch callbacks for deterministic unit and macOS testing. */
export interface AssistSupervisorRuntimeOps {
  /** Verify strict macOS code signature and designated requirement on the helper executable. */
  verifyHelperSignature(
    helperPath: string,
    mode: AssistSigningVerificationMode,
    expectedTeamId?: string,
  ): { readonly ok: boolean; readonly error?: string }
  /** Monotonic clock in milliseconds. */
  nowMs(): number
  /** Probe whether a process group is still alive (`kill(-pgid, 0)`). */
  isProcessGroupAlive(pgid: number): boolean
  /** Send a signal to a process or negative PGID. */
  killTarget(pidOrNegPgid: number, signal: NodeJS.Signals): void
  /** Optional child spawner for helper launch (defaults to `node:child_process` `spawn`). */
  spawnHelper?: AssistHelperSpawner
  /** Optional current-PGID resolver (defaults to {@link queryOwnPgid}). */
  queryOwnPgid?: () => number
  /** Optional environment source for child `HOME`/`TMPDIR` forwarding (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv
}

function defaultNowMs(): number {
  return Math.trunc(performance.now())
}

function isEsrchError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ESRCH'
}

function formatSyncProbeFailure(res: AssistSyncResult): string {
  const stderr = typeof res.stderr === 'string' ? res.stderr.trim() : ''
  if (stderr !== '') return stderr
  return res.error?.message ?? `exit status ${String(res.status)}`
}

function deliverSignal(
  customKill: ((pid: number, signal?: NodeJS.Signals | number) => boolean) | undefined,
  pid: number,
  signal: NodeJS.Signals | number,
): boolean {
  return customKill !== undefined ? customKill(pid, signal) : process.kill(pid, signal)
}

function runSyncBounded(
  customRunSync: AssistSyncRunner | undefined,
  command: string,
  args: readonly string[],
  timeout: number,
): AssistSyncResult {
  return customRunSync !== undefined
    ? customRunSync(command, args, { encoding: 'utf8', timeout })
    : spawnSync(command, args, { encoding: 'utf8', timeout })
}

/**
 * Create macOS `codesign` and POSIX process-group runtime operations for `assist-supervisor`.
 * Default `process.kill` and `spawnSync` bindings resolve lazily at call time so guards and spies
 * installed after module import still intercept default calls.
 * @param platform - optional platform overrides for deterministic testing without live OS calls.
 * @returns {@link AssistSupervisorRuntimeOps} bound to `platform` or default Node/macOS primitives.
 */
export function createDarwinAssistSupervisorOps(
  platform: DarwinAssistPlatformOps = {},
): AssistSupervisorRuntimeOps {
  const readClock = platform.nowMs ?? defaultNowMs
  return {
    verifyHelperSignature(helperPath, mode, expectedTeamId) {
      const verify = runSyncBounded(
        platform.spawnSync,
        '/usr/bin/codesign',
        ['--verify', '--strict', helperPath],
        SYNC_CODESIGN_PROBE_TIMEOUT_MS,
      )
      if (verify.error !== undefined || verify.status !== 0) {
        return { ok: false, error: `codesign --verify --strict failed: ${formatSyncProbeFailure(verify)}` }
      }
      const display = runSyncBounded(
        platform.spawnSync,
        '/usr/bin/codesign',
        ['--display', '--verbose=4', helperPath],
        SYNC_CODESIGN_PROBE_TIMEOUT_MS,
      )
      if (display.error !== undefined || display.status !== 0) {
        return { ok: false, error: `codesign --display failed: ${formatSyncProbeFailure(display)}` }
      }
      const detail = display.stderr ?? ''
      if (!/^Identifier=com\.octopus\.dsh\.assist-helper$/m.test(detail)) {
        return { ok: false, error: 'helper signature identifier does not match com.octopus.dsh.assist-helper' }
      }
      const reqCheck = runSyncBounded(
        platform.spawnSync,
        '/usr/bin/codesign',
        ['--display', '-r-', helperPath],
        SYNC_CODESIGN_PROBE_TIMEOUT_MS,
      )
      if (reqCheck.error !== undefined || reqCheck.status !== 0) {
        return { ok: false, error: `codesign --display -r- failed: ${formatSyncProbeFailure(reqCheck)}` }
      }
      const reqText = `${reqCheck.stdout ?? ''}\n${reqCheck.stderr ?? ''}`
      if (!reqText.includes('designated =>')) {
        return { ok: false, error: 'helper signature lacks designated requirement' }
      }
      if (mode === 'internal-adhoc') {
        const hasAdhocCdHash = /designated\s*=>\s*cdhash\s+H"[0-9a-f]+"/i.test(reqText)
        const trustedLeafRe =
          /designated\s*=>\s*identifier\s+"com\.octopus\.dsh\.assist-helper"\s+and\b[^\n]*\bcertificate\s+leaf\s*=\s*H"[0-9a-f]+"/i
        if (!hasAdhocCdHash && !trustedLeafRe.test(reqText)) {
          return { ok: false, error: 'internal-adhoc helper lacks cdhash-bound designated requirement' }
        }
      } else {
        if (!expectedTeamId || !detail.split('\n').includes(`TeamIdentifier=${expectedTeamId}`)) {
          return { ok: false, error: 'helper TeamIdentifier does not match expected Developer ID team' }
        }
        if (!/flags=.*runtime/.test(detail)) {
          return { ok: false, error: 'helper lacks hardened runtime flag in public mode' }
        }
        if (!/^Timestamp=/m.test(detail)) {
          return { ok: false, error: 'helper lacks secure timestamp in public mode' }
        }
        if (!reqText.includes(`"${expectedTeamId}"`)) {
          return { ok: false, error: 'helper designated requirement does not pin expected TeamIdentifier' }
        }
      }
      return { ok: true }
    },
    nowMs: readClock,
    isProcessGroupAlive(pgid: number): boolean {
      if (!Number.isInteger(pgid) || pgid <= 0) return false
      try {
        deliverSignal(platform.kill, -pgid, 0)
        return true
      } catch (error: unknown) {
        /* Only kernel ESRCH confirms absence; EPERM or unknown errors fail closed as alive. */
        return !isEsrchError(error)
      }
    },
    killTarget(pidOrNegPgid: number, signal: NodeJS.Signals): void {
      try {
        deliverSignal(platform.kill, pidOrNegPgid, signal)
      } catch {
        // Target already exited (`ESRCH`) or signal rejected.
      }
    },
  }
}

/** Default macOS `codesign` pre-launch verifier for `assist-supervisor`. */
export const darwinAssistSupervisorOps: AssistSupervisorRuntimeOps = createDarwinAssistSupervisorOps()

/** Timing telemetry collected by {@link ChainLivenessWatchdog}. */
export interface WatchdogTerminationReport {
  readonly triggeredBy: 'shell-hang' | 'shell-pipe-closed' | 'downstream-heartbeat-miss' | 'explicit-stop'
  readonly lastVerifiedEndToEndMs: number
  readonly revokedAtMs: number
  readonly terminatedAtMs: number | undefined
  readonly lossToRevocationMs: number
  readonly lossToTerminationMs: number | undefined
  readonly confirmed: boolean
}

/**
 * Single monotonic deadline watchdog across the Tauri shell -> Companion -> supervisor -> helper -> worker chain.
 * A downstream heartbeat ping CANNOT extend the upstream shell responsiveness deadline.
 * Late pongs arriving after expiry are rejected and trigger revocation rather than resetting the baseline.
 * Termination stays pending (`confirmed: false`) until actual child AND process-group exit is observed.
 */
export class ChainLivenessWatchdog {
  private lastShellVerifiedMs: number
  private lastDownstreamVerifiedMs: number
  private awaitingConsent = false
  private terminated = false
  private forceKillIssued = false
  private timer: ReturnType<typeof setInterval> | undefined
  private graceTimer: ReturnType<typeof setTimeout> | undefined
  private report: WatchdogTerminationReport | undefined
  private readonly revocationBudgetMs: number
  private readonly shutdownGraceMs: number

  constructor(
    policy: Pick<DesktopAssistPolicyConfig, 'helperHeartbeatMs' | 'helperHeartbeatMissLimit' | 'helperShutdownGraceMs'>,
    private readonly ops: {
      readonly nowMs: () => number
      readonly onRevoke: (reason: WatchdogTerminationReport['triggeredBy']) => void
      readonly onForceKill: () => void
      readonly isChildExited: () => boolean
    },
  ) {
    this.revocationBudgetMs = policy.helperHeartbeatMs * policy.helperHeartbeatMissLimit
    this.shutdownGraceMs = policy.helperShutdownGraceMs
    if (this.revocationBudgetMs > ASSIST_MAX_REVOCATION_BUDGET_MS) {
      throw new Error('desktop-assist: revocation budget exceeds 3000 ms ceiling')
    }
    if (this.revocationBudgetMs + this.shutdownGraceMs > ASSIST_MAX_COMBINED_SHUTDOWN_MS) {
      throw new Error('desktop-assist: combined shutdown budget exceeds 4500 ms ceiling')
    }
    const now = ops.nowMs()
    this.lastShellVerifiedMs = now
    this.lastDownstreamVerifiedMs = now
  }

  /**
   * Record a verified Tauri shell end-to-end liveness pong (updates upstream deadline).
   * Verifies both upstream shell and active post-consent downstream deadlines before refreshing
   * so an expired downstream heartbeat is never masked by a late pong.
   * @returns `true` if active deadlines remain within budget; `false` if already expired or revoked.
   */
  recordShellPong(): boolean {
    if (!this.verifyLiveAtIngress()) return false
    this.lastShellVerifiedMs = this.ops.nowMs()
    return true
  }

  /**
   * Record a verified downstream helper/worker heartbeat (NEVER extends upstream shell deadline).
   * During native Start consent (`awaitingConsent === true`), ignores the pre-consent downstream
   * baseline while still enforcing upstream shell liveness.
   * Rejects late heartbeats once an active deadline has expired.
   * @returns `true` if active deadlines remain within budget.
   */
  recordDownstreamHeartbeat(): boolean {
    if (this.report !== undefined) return false
    const now = this.ops.nowMs()
    if (now - this.lastShellVerifiedMs >= this.revocationBudgetMs) {
      this.triggerLoss('shell-hang', this.lastShellVerifiedMs)
      return false
    }
    if (!this.awaitingConsent && now - this.lastDownstreamVerifiedMs >= this.revocationBudgetMs) {
      this.triggerLoss('downstream-heartbeat-miss', this.lastDownstreamVerifiedMs)
      return false
    }
    if (!this.awaitingConsent) {
      this.lastDownstreamVerifiedMs = now
    }
    return true
  }

  /**
   * Synchronously verify upstream shell and active downstream deadlines at exact `revocationBudgetMs`
   * on event ingress before admitting positive statuses or advancing lifecycle stage.
   * @returns `true` if within budget; `false` if already revoked or expired now.
   */
  verifyLiveAtIngress(): boolean {
    if (this.report !== undefined) return false
    return this.checkDeadlines(this.revocationBudgetMs)
  }

  /**
   * Start periodic deadline evaluation.
   * @param tickMs - polling interval in milliseconds.
   */
  start(tickMs: number = 10): void {
    if (this.timer !== undefined) return
    this.timer = setInterval(() => {
      this.evaluate()
    }, tickMs)
    this.timer.unref()
  }

  /**
   * Pause downstream worker heartbeat expiry during native Start consent (while STILL
   * enforcing upstream shell responsiveness within `revocationBudgetMs`!).
   * @param active - whether the helper is currently awaiting human Start confirmation.
   */
  setAwaitingConsent(active: boolean): void {
    this.awaitingConsent = active
    if (!active && this.report === undefined) {
      this.lastDownstreamVerifiedMs = this.ops.nowMs()
    }
  }

  /** Evaluate deadlines immediately with scheduling jitter reserve; invokes revocation and schedules cancelable forced kill on overrun. */
  evaluate(): void {
    const jitterMarginMs = 20
    if (this.report !== undefined) {
      if (this.terminated) return
      if (this.ops.isChildExited()) {
        this.markChildExited()
      } else {
        const totalBudgetEnd = this.report.lastVerifiedEndToEndMs + this.revocationBudgetMs + this.shutdownGraceMs
        if (this.ops.nowMs() >= totalBudgetEnd - jitterMarginMs) {
          this.issueForceKill()
        }
      }
      return
    }
    this.checkDeadlines(Math.max(1, this.revocationBudgetMs - jitterMarginMs))
  }

  private checkDeadlines(cutoffMs: number): boolean {
    const now = this.ops.nowMs()
    const shellExpired = now - this.lastShellVerifiedMs >= cutoffMs
    const downstreamExpired = !this.awaitingConsent && (now - this.lastDownstreamVerifiedMs >= cutoffMs)
    if (shellExpired && downstreamExpired) {
      const oldest = Math.min(this.lastShellVerifiedMs, this.lastDownstreamVerifiedMs)
      this.triggerLoss(this.lastShellVerifiedMs <= this.lastDownstreamVerifiedMs ? 'shell-hang' : 'downstream-heartbeat-miss', oldest)
      return false
    }
    if (shellExpired) {
      this.triggerLoss('shell-hang', this.lastShellVerifiedMs)
      return false
    }
    if (downstreamExpired) {
      this.triggerLoss('downstream-heartbeat-miss', this.lastDownstreamVerifiedMs)
      return false
    }
    return true
  }

  /**
   * Immediately revoke on known pipe loss or explicit Stop while preserving the oldest verified baseline.
   * @param reason - immediate revocation trigger (`shell-pipe-closed` or `explicit-stop`).
   */
  triggerImmediate(reason: 'shell-pipe-closed' | 'explicit-stop'): void {
    if (this.report !== undefined) return
    const oldest = Math.min(this.lastShellVerifiedMs, this.lastDownstreamVerifiedMs)
    this.triggerLoss(reason, oldest)
  }

  /** Mark target exited ONLY once actual child and process-group absence is confirmed. */
  markChildExited(): void {
    if (this.terminated) return
    if (!this.ops.isChildExited()) return
    this.terminated = true
    if (this.graceTimer !== undefined) {
      clearTimeout(this.graceTimer)
      this.graceTimer = undefined
    }
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    if (this.report !== undefined) {
      const now = this.ops.nowMs()
      this.report = {
        ...this.report,
        terminatedAtMs: now,
        lossToTerminationMs: now - this.report.lastVerifiedEndToEndMs,
        confirmed: true,
      }
    }
  }

  /**
   * Check whether child and process-group termination has been positively confirmed.
   * @returns `true` once termination is confirmed.
   */
  isTerminated(): boolean {
    return this.terminated
  }

  /**
   * Read the current termination report, if revocation was triggered.
   * @returns {@link WatchdogTerminationReport} or `undefined`.
   */
  getReport(): WatchdogTerminationReport | undefined {
    return this.report
  }

  /** Stop all timers cleanly without triggering revocation. */
  dispose(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    if (this.graceTimer !== undefined) {
      clearTimeout(this.graceTimer)
      this.graceTimer = undefined
    }
  }

  private issueForceKill(): void {
    if (this.forceKillIssued) return
    this.forceKillIssued = true
    if (this.graceTimer !== undefined) {
      clearTimeout(this.graceTimer)
      this.graceTimer = undefined
    }
    if (!this.ops.isChildExited()) {
      this.ops.onForceKill()
    }
    /* Re-probe; ONLY mark terminated if exit is genuinely confirmed. */
    if (this.ops.isChildExited()) {
      this.markChildExited()
    }
  }

  private triggerLoss(reason: WatchdogTerminationReport['triggeredBy'], baselineMs: number): void {
    const revokedAt = this.ops.nowMs()
    this.report = {
      triggeredBy: reason,
      lastVerifiedEndToEndMs: baselineMs,
      revokedAtMs: revokedAt,
      terminatedAtMs: undefined,
      lossToRevocationMs: revokedAt - baselineMs,
      lossToTerminationMs: undefined,
      confirmed: false,
    }
    this.ops.onRevoke(reason)

    if (this.ops.isChildExited()) {
      this.markChildExited()
      return
    }

    const totalBudgetEnd = baselineMs + this.revocationBudgetMs + this.shutdownGraceMs
    const remainingGrace = Math.max(0, Math.min(this.shutdownGraceMs, totalBudgetEnd - this.ops.nowMs() - 15))
    this.graceTimer = setTimeout(() => {
      this.graceTimer = undefined
      this.issueForceKill()
    }, remainingGrace)
    this.graceTimer.unref()
  }
}

/** Launch options for one supervised assistance helper run. */
export interface SupervisedAssistLaunchOptions {
  readonly helperPath: string
  readonly helperArgs: readonly string[]
  readonly helperConfig?: Record<string, unknown>
  readonly signingMode: AssistSigningVerificationMode
  readonly expectedTeamId?: string
  readonly policy: DesktopAssistPolicyConfig
  readonly inheritedFds?: readonly number[]
  readonly ops?: AssistSupervisorRuntimeOps
  /** Optional synchronous hook invoked before any watchdog stop write or signal dispatch. */
  readonly onBeforeRevoke?: (reason: WatchdogTerminationReport['triggeredBy']) => void
  /** Optional synchronous hook invoked when an already-spawned child (`pid > 0`) emits a runtime `'error'` event. */
  readonly onChildFault?: (error: Error) => void
}

/**
 * Resolve the current POSIX process group ID, falling back to `pid` on Windows or when `/bin/ps` is unavailable.
 * @param deps - optional platform, pid, and synchronous command runner overrides for deterministic testing.
 * @returns positive integer process group ID or `pid` fallback.
 */
export function queryOwnPgid(deps?: {
  readonly platform?: NodeJS.Platform
  readonly pid?: number
  readonly spawnSync?: AssistSyncRunner
}): number {
  const platform = deps?.platform ?? process.platform
  const pid = deps?.pid ?? process.pid
  if (platform === 'win32') return pid
  try {
    const out = runSyncBounded(deps?.spawnSync, '/bin/ps', ['-o', 'pgid=', '-p', String(pid)], SYNC_PS_PROBE_TIMEOUT_MS)
    if (out.error !== undefined || typeof out.stdout !== 'string') return pid
    const parsed = Number(out.stdout.trim())
    return Number.isInteger(parsed) && parsed > 0 ? parsed : pid
  } catch {
    return pid
  }
}

/**
 * Verify policy (`guideEnabled === true`) and helper signature under `signingMode`, then launch
 * the helper WITHOUT `detached`/`setsid` (helper establishes its own subordinate `helperPgid === helperPid`
 * via `setpgid(0, 0)` on startup, preserving parent chain and Apple responsible-code attribution),
 * registering ownership and exit handlers before writing `helperConfig` as line 1 on stdin and
 * starting the shared monotonic liveness watchdog.
 * Group signals (`-helperPgid`) are armed ONLY once a distinct `helperPgid !== supervisorPgid` is confirmed.
 * @param options - launch options, signing policy, optional helper config, and inherited FDs.
 * @returns running handle with watchdog, child PID/PGID, control writers, absence probe, and bounded stop control.
 */
export function launchSupervisedAssistHelper(options: SupervisedAssistLaunchOptions): {
  readonly child: ChildProcess
  readonly helperPid: number
  readonly helperPgid: number
  readonly watchdog: ChainLivenessWatchdog
  readonly exited: Promise<number>
  readonly initialConfigWriteError?: Error
  nowMs(): number
  confirmSubordinatePgid(pgid: number): boolean
  isAbsenceConfirmed(): boolean
  sendShellPong(): void
  sendJsonControl(msg: Record<string, unknown>): void
  sendStop(): void
  stop(): Promise<void>
} {
  const ops = options.ops ?? darwinAssistSupervisorOps
  const spawnChild = ops.spawnHelper ?? spawn
  const resolveOwnPgid = ops.queryOwnPgid ?? queryOwnPgid
  const childEnvSource = ops.env ?? process.env
  const policy = resolveAssistPolicyConfig(options.policy)
  if (!policy.guideEnabled) {
    throw new Error('desktop-assist: refusing to launch helper while policy.guideEnabled is false (default-off)')
  }

  const sigCheck = ops.verifyHelperSignature(options.helperPath, options.signingMode, options.expectedTeamId)
  if (!sigCheck.ok) {
    throw new Error(`desktop-assist: refusing to launch unverified helper: ${sigCheck.error ?? 'signature invalid'}`)
  }

  const ownPgid = resolveOwnPgid()
  const stdio: Array<'pipe' | 'ignore' | number> = ['pipe', 'pipe', 'pipe']
  for (const fd of options.inheritedFds ?? []) {
    stdio.push(fd)
  }

  /* NEVER use `detached: true` (`setsid`): helper establishes `setpgid(0, 0)` on startup while
     preserving the parent session and Apple responsible-code attribution chain. */
  const child = spawnChild(options.helperPath, [...options.helperArgs], {
    stdio,
    detached: false,
    env: {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: childEnvSource.HOME ?? '',
      TMPDIR: childEnvSource.TMPDIR ?? '/tmp',
    },
  })

  /* Register stdin error handling, exit ownership, and watchdog BEFORE writing initial helperConfig
     so a synchronous EPIPE never leaks an untracked child or releases locks prematurely. */
  if (child.stdin !== null) {
    child.stdin.on('error', () => { /* ignore EPIPE if helper exits before reading */ })
  }

  const helperPid = child.pid ?? -1
  const helperPgid = helperPid
  let pgidIsolated = false
  let childExited = false
  let retiredPgid = false
  let killIssued = false
  let stopPromise: Promise<void> | undefined

  const exited = new Promise<number>((resolveExit) => {
    child.once('error', (error: Error) => {
      /* Only a pre-spawn failure without an OS PID proves no child exists; an error on a live PID
         is a fault that must trigger fail-closed teardown without treating the child as exited. */
      if (helperPid <= 0) {
        childExited = true
        resolveExit(1)
        return
      }
      options.onChildFault?.(error)
      watchdog.triggerImmediate('explicit-stop')
    })
    child.once('exit', (code) => {
      childExited = true
      resolveExit(code ?? 1)
    })
  })

  const confirmSubordinatePgid = (pgid: number): boolean => {
    if (!Number.isInteger(pgid) || pgid <= 1 || pgid !== helperPid || pgid === ownPgid) {
      return false
    }
    pgidIsolated = true
    return true
  }

  const probeGroupActive = (): boolean => {
    if (!pgidIsolated || helperPgid <= 1 || helperPgid === ownPgid || retiredPgid) return false
    const alive = ops.isProcessGroupAlive(helperPgid)
    if (!alive) retiredPgid = true
    return alive
  }

  const isGroupAndChildGone = (): boolean => childExited && !probeGroupActive()

  const signalHelperOrGroup = (sig: NodeJS.Signals): void => {
    if (sig === 'SIGKILL') {
      if (killIssued) return
      killIssued = true
    }
    if (probeGroupActive()) {
      ops.killTarget(-helperPgid, sig)
    } else if (!childExited && helperPid > 1 && helperPid !== process.pid) {
      ops.killTarget(helperPid, sig)
    }
  }

  const writeChildStdin = (line: string, endAfter: boolean): void => {
    if (child.stdin === null || child.stdin.destroyed || child.stdin.writableEnded) return
    try { child.stdin.write(line) } catch { /* ignore EPIPE on closing pipe */ }
    if (endAfter) {
      try { child.stdin.end() } catch { /* ignore EPIPE on closing pipe */ }
    }
  }

  const readNow = (): number => ops.nowMs()

  const watchdog = new ChainLivenessWatchdog(policy, {
    nowMs: readNow,
    onRevoke: (reason) => {
      options.onBeforeRevoke?.(reason)
      writeChildStdin('{"type":"stop"}\n', true)
      signalHelperOrGroup('SIGTERM')
    },
    onForceKill: () => {
      signalHelperOrGroup('SIGKILL')
    },
    isChildExited: isGroupAndChildGone,
  })
  watchdog.start(10)

  void exited.then(() => {
    if (isGroupAndChildGone()) {
      watchdog.markChildExited()
    } else {
      watchdog.evaluate()
    }
  })

  let initialConfigWriteError: Error | undefined
  if (options.helperConfig !== undefined && child.stdin !== null && !child.stdin.destroyed && !child.stdin.writableEnded) {
    try {
      child.stdin.write(`${JSON.stringify(options.helperConfig)}\n`)
    } catch (error: unknown) {
      initialConfigWriteError = error instanceof Error ? error : new Error(String(error))
    }
  }

  const stop = (): Promise<void> => {
    if (stopPromise !== undefined) return stopPromise
    stopPromise = (async () => {
      watchdog.triggerImmediate('explicit-stop')
      const boundedExitWait = new Promise<void>((resolveWait) => {
        const timer = setTimeout(() => {
          signalHelperOrGroup('SIGKILL')
          resolveWait()
        }, policy.helperShutdownGraceMs + 150)
        timer.unref()
        void exited.then(() => {
          clearTimeout(timer)
          resolveWait()
        })
      })
      await boundedExitWait
      const groupPollBudgetMs = Math.min(policy.helperShutdownGraceMs, 500)
      const waitEnd = ops.nowMs() + groupPollBudgetMs
      for (let elapsed = 0; probeGroupActive() && elapsed < groupPollBudgetMs && ops.nowMs() < waitEnd; elapsed += 15) {
        await new Promise((r) => { setTimeout(r, 15) })
      }
      if (probeGroupActive()) {
        signalHelperOrGroup('SIGKILL')
      }
      watchdog.markChildExited()
    })()
    return stopPromise
  }

  return {
    child,
    helperPid,
    helperPgid,
    watchdog,
    exited,
    ...(initialConfigWriteError === undefined ? {} : { initialConfigWriteError }),
    nowMs: readNow,
    confirmSubordinatePgid,
    isAbsenceConfirmed: isGroupAndChildGone,
    sendShellPong(): void {
      writeChildStdin('{"type":"shell_pong"}\n', false)
    },
    sendJsonControl(msg: Record<string, unknown>): void {
      writeChildStdin(`${JSON.stringify(msg)}\n`, false)
    },
    sendStop(): void {
      writeChildStdin('{"type":"stop"}\n', true)
    },
    stop,
  }
}

interface SupervisedControlLaunchMessage {
  readonly type: 'launch'
  readonly helperPath: string
  readonly helperArgs: readonly string[]
  readonly helperConfig?: Record<string, unknown>
  readonly signingMode: AssistSigningVerificationMode
  readonly expectedTeamId?: string
  readonly canonicalAppDataDir: string
  readonly legacyLockPaths: readonly string[]
  readonly policy: Partial<DesktopAssistPolicyConfig>
}

function parseSupervisedControlLaunchMessage(msg: Record<string, unknown>): SupervisedControlLaunchMessage {
  if (typeof msg.helperPath !== 'string' || msg.helperPath.trim() === '') {
    throw new Error('desktop-assist: launch message missing helperPath')
  }
  if (!Array.isArray(msg.helperArgs) || !msg.helperArgs.every(a => typeof a === 'string')) {
    throw new Error('desktop-assist: launch message missing helperArgs')
  }
  if (msg.signingMode !== 'internal-adhoc' && msg.signingMode !== 'public-developer-id') {
    throw new Error('desktop-assist: launch message invalid signingMode')
  }
  if (typeof msg.canonicalAppDataDir !== 'string' || msg.canonicalAppDataDir.trim() === '') {
    throw new Error('desktop-assist: launch message missing canonicalAppDataDir')
  }
  const legacyLockPaths = Array.isArray(msg.legacyLockPaths)
    ? msg.legacyLockPaths.filter((p): p is string => typeof p === 'string')
    : []
  const policy = typeof msg.policy === 'object' && msg.policy !== null && !Array.isArray(msg.policy)
    ? msg.policy as Partial<DesktopAssistPolicyConfig>
    : {}
  const helperConfig = typeof msg.helperConfig === 'object' && msg.helperConfig !== null && !Array.isArray(msg.helperConfig)
    ? msg.helperConfig as Record<string, unknown>
    : undefined
  return {
    type: 'launch',
    helperPath: msg.helperPath,
    helperArgs: msg.helperArgs,
    ...(helperConfig === undefined ? {} : { helperConfig }),
    signingMode: msg.signingMode,
    ...(typeof msg.expectedTeamId === 'string' ? { expectedTeamId: msg.expectedTeamId } : {}),
    canonicalAppDataDir: msg.canonicalAppDataDir,
    legacyLockPaths,
    policy,
  }
}

function deriveSealedAppRootFromExec(execPath: string): string | undefined {
  const normalized = resolve(execPath)
  const suffix = '/Contents/Resources/resources/node'
  if (!normalized.endsWith(suffix)) return undefined
  const appRoot = normalized.slice(0, -suffix.length)
  return appRoot.endsWith('.app') ? appRoot : undefined
}

function parseOptionalFdFlag(argv: readonly string[], flag: string): number | undefined {
  const idx = argv.indexOf(flag)
  if (idx === -1) return undefined
  const parsed = Number(argv[idx + 1])
  if (!Number.isInteger(parsed) || parsed < 3) {
    throw new Error(`desktop-assist: invalid descriptor for ${flag}`)
  }
  return parsed
}

function parseRepeatedFdFlag(argv: readonly string[], flag: string): number[] {
  const fds: number[] = []
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== flag) continue
    const parsed = Number(argv[i + 1])
    if (!Number.isInteger(parsed) || parsed < 3) {
      throw new Error(`desktop-assist: invalid descriptor for ${flag}`)
    }
    fds.push(parsed)
  }
  return fds
}

/** Minimal writable stream surface used by the supervisor status pipe. */
export interface AssistSupervisorStatusWriter {
  /** Whether the status stream has already been destroyed. */
  readonly destroyed: boolean
  /** Attach an error listener to ignore peer-closed EPIPE events. */
  on(event: 'error', listener: (error: Error) => void): unknown
  /** Write one UTF-8 NDJSON status line. */
  write(chunk: string): unknown
  /** Flush and close the status stream during teardown. */
  end(): unknown
}

/** Injectable I/O and platform adapters for deterministic {@link executeAssistSupervisorCli} tests. */
export interface AssistSupervisorCliIo {
  /** Process environment providing `OCTOPUS_APP_DATA` (defaults to `process.env`). */
  readonly env?: NodeJS.ProcessEnv
  /** Executable path inspected for sealed `.app` bundle detection (defaults to `process.execPath`). */
  readonly execPath?: string
  /** Standard error writer for refusal and diagnostic lines (defaults to `process.stderr`). */
  readonly stderr?: { write(chunk: string): unknown }
  /** Open the authenticated control input stream for `controlFd` (defaults to `createReadStream`). */
  readonly openControlStream?: (fd: number) => Readable
  /** Open the status output stream for `statusFd` (defaults to `createWriteStream`). */
  readonly openStatusStream?: (fd: number) => AssistSupervisorStatusWriter
  /** Close an inherited transient descriptor after helper spawn or failure (defaults to `closeSync`). */
  readonly closeFd?: (fd: number) => void
  /** Read and classify `active-teardown.json` before launch (defaults to `readActiveTeardownRecord`). */
  readonly readActiveTeardown?: (recordPath: string) => Promise<ActiveTeardownReadResult>
  /** Load the sealed `.app` assist policy ceiling (defaults to `loadSealedAssistPolicy`). */
  readonly loadSealedPolicy?: (manifestPath: string) => DesktopAssistPolicyConfig
  /** Acquire canonical and legacy desktop locks when `--lease-fd` is not inherited (defaults to `acquireDesktopLeaseSet`). */
  readonly acquireLeaseSet?: (
    canonicalLockPath: string,
    legacyLockPaths: readonly string[],
  ) => Promise<DesktopLeaseSet>
  /** Runtime operations forwarded to {@link launchSupervisedAssistHelper}. */
  readonly runtimeOps?: AssistSupervisorRuntimeOps
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function openDefaultControlStream(fd: number): Readable {
  return createReadStream('', { fd, encoding: 'utf8', autoClose: true })
}

function openDefaultStatusStream(fd: number): AssistSupervisorStatusWriter {
  return createWriteStream('', { fd, encoding: 'utf8', autoClose: true })
}

function readDefaultActiveTeardown(recordPath: string): Promise<ActiveTeardownReadResult> {
  return readActiveTeardownRecord(recordPath, posixFsTeardownOps)
}

/**
 * Supervised CLI entrypoint accepting an authenticated control pipe descriptor
 * (`--supervised-control-fd <fd>`). Direct untrusted invocations without a valid
 * control FD exit 2 immediately without spawning anything.
 * @param argv - CLI arguments after the script path.
 * @param io - optional injectable streams, environment, and runtime adapters for deterministic testing.
 * @returns process exit code (`0` clean exit, `2` untrusted direct invocation or busy lock, `1` error).
 */
export async function executeAssistSupervisorCli(
  argv: readonly string[],
  io: AssistSupervisorCliIo = {},
): Promise<number> {
  const env = io.env ?? process.env
  const execPath = io.execPath ?? process.execPath
  const stderr = io.stderr ?? process.stderr
  const openControlStream = io.openControlStream ?? openDefaultControlStream
  const openStatusStream = io.openStatusStream ?? openDefaultStatusStream
  const closeFd = io.closeFd ?? closeSync
  const readActiveTeardown = io.readActiveTeardown ?? readDefaultActiveTeardown
  const loadSealedPolicy = io.loadSealedPolicy ?? loadSealedAssistPolicy
  const acquireLeaseSet = io.acquireLeaseSet ?? acquireDesktopLeaseSet

  const fdFlagIdx = argv.indexOf('--supervised-control-fd')
  const rawFd = fdFlagIdx === -1 ? undefined : argv[fdFlagIdx + 1]
  const controlFd = rawFd === undefined ? Number.NaN : Number(rawFd)
  if (!Number.isInteger(controlFd) || controlFd < 3) {
    stderr.write('desktop-assist: assist-supervisor is a private supervised child entrypoint\n')
    return 2
  }

  let statusFd: number | undefined
  let inheritedLeaseFd: number | undefined
  let inheritedLegacyLockFds: number[] = []
  let tokenFd: number | undefined
  let sentinelWriteFd: number | undefined
  try {
    statusFd = parseOptionalFdFlag(argv, '--status-fd')
    inheritedLeaseFd = parseOptionalFdFlag(argv, '--lease-fd')
    inheritedLegacyLockFds = parseRepeatedFdFlag(argv, '--legacy-lock-fd')
    tokenFd = parseOptionalFdFlag(argv, '--token-fd')
    sentinelWriteFd = parseOptionalFdFlag(argv, '--sentinel-write-fd')
  } catch (error: unknown) {
    stderr.write(`${formatErrorMessage(error)}\n`)
    return 2
  }

  const stream = openControlStream(controlFd)
  const statusStream = statusFd === undefined ? undefined : openStatusStream(statusFd)
  statusStream?.on('error', () => { /* ignore EPIPE if Host already closed status pipe */ })
  const emitStatus = (payload: Record<string, unknown>): void => {
    if (statusStream !== undefined && !statusStream.destroyed) {
      statusStream.write(`${JSON.stringify(payload)}\n`)
    }
  }
  const rl = createInterface({ input: stream, crlfDelay: Infinity })

  let launched: ReturnType<typeof launchSupervisedAssistHelper> | undefined
  let leaseSet: DesktopLeaseSet | undefined
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined
  let consentTimer: ReturnType<typeof setTimeout> | undefined
  let helperRl: ReturnType<typeof createInterface> | undefined
  const cliState = { shuttingDown: false }
  let closedTokenFd = false
  let closedSentinelFd = false

  const clearHandshakeTimer = (): void => {
    if (handshakeTimer !== undefined) {
      clearTimeout(handshakeTimer)
      handshakeTimer = undefined
    }
  }

  const clearConsentTimer = (): void => {
    if (consentTimer !== undefined) {
      clearTimeout(consentTimer)
      consentTimer = undefined
    }
  }

  const detachHelperRl = (): void => {
    if (helperRl !== undefined) {
      helperRl.removeAllListeners('line')
      helperRl.close()
      helperRl = undefined
    }
  }

  const beginTerminalShutdown = (statusError?: Record<string, unknown>): void => {
    if (cliState.shuttingDown) return
    cliState.shuttingDown = true
    clearHandshakeTimer()
    clearConsentTimer()
    detachHelperRl()
    if (statusError !== undefined) {
      emitStatus(statusError)
    }
  }

  const initiateTerminalStop = (
    target: ReturnType<typeof launchSupervisedAssistHelper>,
    statusError?: Record<string, unknown>,
  ): void => {
    beginTerminalShutdown(statusError)
    void target.stop().then(() => {
      rl.close()
      stream.destroy()
    })
  }

  const closeInheritedTransientFds = (): void => {
    if (!closedTokenFd && tokenFd !== undefined) {
      closedTokenFd = true
      try { closeFd(tokenFd) } catch { /* already closed */ }
    }
    if (!closedSentinelFd && sentinelWriteFd !== undefined) {
      closedSentinelFd = true
      try { closeFd(sentinelWriteFd) } catch { /* already closed */ }
    }
  }

  try {
    const canonicalRoot = resolveCanonicalAssistAppDataDirectory(env)
    if (canonicalRoot === undefined) {
      stderr.write('desktop-assist: OCTOPUS_APP_DATA is required for canonical lock ownership\n')
      return 1
    }
    const sealedAppRoot = deriveSealedAppRootFromExec(execPath)
    const childState = { exitedEarly: false, faultBeforeCompletion: false }
    let stage: 'starting' | 'consent' | 'ready' | 'completed' = 'starting'
    let handshakeDeadlineMs = 0
    let consentDeadlineMs = 0
    const errorStatusUnlessCompleted = (reason: string): Record<string, unknown> | undefined =>
      stage === 'completed' ? undefined : { type: 'error', reason }
    const checkStageDeadline = (target: ReturnType<typeof launchSupervisedAssistHelper>): boolean => {
      const now = target.nowMs()
      if (stage === 'starting' && now >= handshakeDeadlineMs) {
        initiateTerminalStop(target, {
          type: 'error',
          reason: 'helper failed to report helper_started within helperHandshakeTimeoutMs',
        })
        return false
      }
      if (stage === 'consent' && now >= consentDeadlineMs) {
        initiateTerminalStop(target, {
          type: 'error',
          reason: 'native Start confirmation timed out within confirmationTimeoutMs',
        })
        return false
      }
      return true
    }

    for await (const line of rl) {
      if (line.trim() === '') continue
      const msg = JSON.parse(line) as Record<string, unknown>
      if (msg.type === 'launch' && launched === undefined) {
        const launchMsg = parseSupervisedControlLaunchMessage(msg)
        if (resolve(launchMsg.canonicalAppDataDir) !== resolve(canonicalRoot)) {
          throw new Error('desktop-assist: caller canonicalAppDataDir disagrees with trusted OCTOPUS_APP_DATA')
        }
        if (sealedAppRoot !== undefined) {
          const expectedHelper = join(sealedAppRoot, 'Contents/Helpers/octopus-assist-helper')
          if (resolve(launchMsg.helperPath) !== resolve(expectedHelper)) {
            throw new Error('desktop-assist: caller helperPath does not match sealed .app helper')
          }
        }
        /* Fail closed if a corrupt active-teardown.json survives on disk! */
        const teardownCheck = await readActiveTeardown(activeTeardownPath(canonicalRoot))
        if (teardownCheck.status === 'invalid') {
          throw new Error(`desktop-assist: refusing launch while active-teardown.json is corrupt (${teardownCheck.detail})`)
        }
        /* Independently enforce sealed policy ceiling when running inside sealed .app (never widen!). */
        const policy = sealedAppRoot !== undefined
          ? intersectAssistPolicyWithSealedCeiling(
            loadSealedPolicy(join(sealedAppRoot, 'Contents/Resources/resources/assist/manifest.json')),
            launchMsg.policy,
          )
          : resolveAssistPolicyConfig(launchMsg.policy)

        const canonicalLock = lockFilePath(canonicalRoot)
        let lockFds: number[]
        if (inheritedLeaseFd !== undefined) {
          lockFds = [inheritedLeaseFd, ...inheritedLegacyLockFds]
        } else {
          leaseSet = await acquireLeaseSet(canonicalLock, launchMsg.legacyLockPaths)
          lockFds = [...leaseSet.fds]
        }

        /* Map inherited FDs cleanly to deterministic child descriptor numbers starting at fd 3! */
        const childInheritedFds: number[] = [...lockFds]
        const childLeaseFd = 3
        const childLegacyLockFds: number[] = []
        for (let idx = 1; idx < lockFds.length; idx += 1) {
          childLegacyLockFds.push(3 + idx)
        }
        let childTokenFd: number | undefined
        if (tokenFd !== undefined) {
          childTokenFd = 3 + childInheritedFds.length
          childInheritedFds.push(tokenFd)
        }
        let childSentinelFd: number | undefined
        if (sentinelWriteFd !== undefined) {
          childSentinelFd = 3 + childInheritedFds.length
          childInheritedFds.push(sentinelWriteFd)
        }

        const telemetryEnabled = launchMsg.signingMode === 'internal-adhoc'
          && launchMsg.helperConfig?.internalQualificationTelemetry === true
        const monotonicPositiveNs = (): string => {
          const ns = process.hrtime.bigint()
          return (ns > 0n ? ns : 1n).toString()
        }
        const effectiveHelperConfig: Record<string, unknown> | undefined = launchMsg.helperConfig === undefined
          ? undefined
          : {
            ...launchMsg.helperConfig,
            canonicalLockPath: canonicalLock,
            canonicalAppDataDir: canonicalRoot,
            leaseFd: childLeaseFd,
            /* Supervisor ALWAYS binds its own ceiling-intersected edit/UI allowlists and crop caps! */
            editAllowlist: policy.editAllowlist,
            uiActionsEnabled: policy.uiActionsEnabled,
            uiActionAllowlist: policy.uiActionAllowlist,
            uiActionVerifyTimeoutMs: policy.uiActionVerifyTimeoutMs,
            maxCropPixels: policy.maxCropPixels,
            maxCropBytes: policy.maxCropBytes,
            ...(telemetryEnabled ? { internalQualificationTelemetry: true } : { internalQualificationTelemetry: false }),
            ...(childLegacyLockFds.length > 0 ? { legacyLockFds: childLegacyLockFds } : {}),
            ...(childTokenFd !== undefined ? { tokenFd: childTokenFd } : {}),
            ...(childSentinelFd !== undefined ? { sentinelWriteFd: childSentinelFd } : {}),
            supervisorControlPipe: true,
          }

        let lastTelemetryHeartbeatMs = -1
        launched = launchSupervisedAssistHelper({
          helperPath: launchMsg.helperPath,
          helperArgs: launchMsg.helperArgs,
          ...(effectiveHelperConfig === undefined ? {} : { helperConfig: effectiveHelperConfig }),
          signingMode: launchMsg.signingMode,
          ...(launchMsg.expectedTeamId === undefined ? {} : { expectedTeamId: launchMsg.expectedTeamId }),
          policy,
          inheritedFds: childInheritedFds,
          ...(io.runtimeOps === undefined ? {} : { ops: io.runtimeOps }),
          onBeforeRevoke: (reason) => {
            if (reason === 'shell-hang' || reason === 'downstream-heartbeat-miss') {
              const pipeRemainedOpen = !stream.destroyed && !stream.readableEnded
              if (telemetryEnabled && !cliState.shuttingDown) {
                if (reason === 'shell-hang') {
                  emitStatus({
                    type: 'shell_liveness_telemetry',
                    kind: 'shell_stall_detected',
                    monotonicNs: monotonicPositiveNs(),
                    pipeRemainedOpen,
                  })
                }
                emitStatus({
                  type: 'shell_liveness_telemetry',
                  kind: 'watchdog_revoked',
                  monotonicNs: monotonicPositiveNs(),
                  pipeRemainedOpen,
                })
              }
              const detail = reason === 'shell-hang'
                ? 'upstream Tauri shell liveness deadline expired'
                : 'downstream helper/worker heartbeat deadline expired'
              beginTerminalShutdown(errorStatusUnlessCompleted(detail))
              queueMicrotask(() => {
                void currentLaunch.stop().then(() => {
                  rl.close()
                  stream.destroy()
                })
              })
            } else {
              beginTerminalShutdown()
            }
          },
          onChildFault: (error) => {
            if (stage !== 'completed') {
              childState.faultBeforeCompletion = true
            }
            initiateTerminalStop(currentLaunch, errorStatusUnlessCompleted(`helper process error: ${error.message}`))
          },
        })
        /* Immediately close supervisor's own copies of tokenFd and sentinelWriteFd after helper spawn! */
        closeInheritedTransientFds()

        const currentLaunch = launched
        /* v8 ignore next -- helper stderr error listener prevents unhandled pipe error */
        currentLaunch.child.stderr?.on('error', () => { /* ignore */ })
        currentLaunch.child.stderr?.on('data', (chunk: Buffer | string) => {
          const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
          const filtered = text
            .split(/\r?\n/)
            .filter(line => !line.startsWith('[macos-compat]'))
            .join('\n')
          if (filtered.trim().length > 0) {
            stderr.write(filtered.endsWith('\n') ? filtered : `${filtered}\n`)
          }
        })
        if (currentLaunch.initialConfigWriteError !== undefined) {
          throw currentLaunch.initialConfigWriteError
        }
        /* Keep upstream shell_pong watchdog active during human Start consent while pausing
           worker downstream heartbeat checks until handshake_ready! */
        currentLaunch.watchdog.setAwaitingConsent(true)
        handshakeDeadlineMs = currentLaunch.nowMs() + policy.helperHandshakeTimeoutMs
        handshakeTimer = setTimeout(() => {
          handshakeTimer = undefined
          initiateTerminalStop(currentLaunch, {
            type: 'error',
            reason: 'helper failed to report helper_started within helperHandshakeTimeoutMs',
          })
        }, policy.helperHandshakeTimeoutMs)
        handshakeTimer.unref()

        if (currentLaunch.child.stdout !== null) {
          const CANONICAL_UINT64_DECIMAL_RE = /^(0|[1-9][0-9]{0,19})$/
          const MAX_UINT64 = 18_446_744_073_709_551_615n
          const launchMode: 'guide' | 'edit' | undefined = effectiveHelperConfig?.mode === 'edit'
            ? 'edit'
            : (effectiveHelperConfig?.mode === 'guide' ? 'guide' : undefined)
          let startConfirmedEmitted = false
          let nativeStopEmitted = false
          let paused = false
          let lastNativeMonotonicNs = -1n
          let lastNativeRevocationSeq = -1
          let lastNativeEventKey: string | undefined
          const isValidNativeEventCoords = (
            rawMonotonic: unknown,
            rawRevocation: unknown,
            dedupKey: string,
            requireFreshGeneration: boolean,
          ): {
            readonly monotonicNs: string
            readonly monotonicBig: bigint
            readonly revocationSeq: number
            readonly compositeKey: string
          } | undefined => {
            if (typeof rawMonotonic !== 'string' || !CANONICAL_UINT64_DECIMAL_RE.test(rawMonotonic)) {
              return undefined
            }
            const monotonicBig = BigInt(rawMonotonic)
            if (monotonicBig > MAX_UINT64) {
              return undefined
            }
            if (typeof rawRevocation !== 'number' || !Number.isSafeInteger(rawRevocation) || rawRevocation < 0) {
              return undefined
            }
            if (monotonicBig < lastNativeMonotonicNs || rawRevocation < lastNativeRevocationSeq) {
              return undefined
            }
            if (requireFreshGeneration && rawRevocation <= lastNativeRevocationSeq) {
              return undefined
            }
            const compositeKey = `${dedupKey}:${rawMonotonic}:${String(rawRevocation)}`
            if (compositeKey === lastNativeEventKey) {
              return undefined
            }
            return { monotonicNs: rawMonotonic, monotonicBig, revocationSeq: rawRevocation, compositeKey }
          }
          const isAllowedControlAction = (
            value: unknown,
          ): value is 'next' | 'takeover' | 'resume' | 'stop' | 'observer_pause' | 'barge_in_pause' => (
            value === 'next'
            || value === 'takeover'
            || value === 'resume'
            || value === 'stop'
            || value === 'observer_pause'
            || value === 'barge_in_pause'
          )

          helperRl = createInterface({ input: currentLaunch.child.stdout, crlfDelay: Infinity })
          helperRl.on('line', (helperLine) => {
            if (helperLine.trim() === '') return
            let parsed: unknown
            try {
              parsed = JSON.parse(helperLine)
            } catch {
              return
            }
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
            const ev = parsed as Record<string, unknown>
            if (ev.event === 'helper_started') {
              if (stage !== 'starting') return
              if (!currentLaunch.watchdog.verifyLiveAtIngress() || !checkStageDeadline(currentLaunch)) return
              const pgid = typeof ev.pgid === 'number' ? ev.pgid : -1
              clearHandshakeTimer()
              if (currentLaunch.confirmSubordinatePgid(pgid)) {
                stage = 'consent'
                const consentBudgetMs = policy.confirmationTimeoutMs + policy.helperHandshakeTimeoutMs
                consentDeadlineMs = currentLaunch.nowMs() + consentBudgetMs
                consentTimer = setTimeout(() => {
                  consentTimer = undefined
                  initiateTerminalStop(currentLaunch, {
                    type: 'error',
                    reason: 'native Start confirmation timed out within confirmationTimeoutMs',
                  })
                }, consentBudgetMs)
                consentTimer.unref()
                emitStatus({
                  type: 'helper_published',
                  helperPid: currentLaunch.helperPid,
                  helperPgid: pgid,
                  helperStartSec: ev.startSec,
                  helperStartUsec: ev.startUsec,
                  helperPath: ev.path,
                })
              } else {
                initiateTerminalStop(currentLaunch, {
                  type: 'error',
                  reason: `helper reported invalid subordinate PGID (${String(pgid)})`,
                })
              }
            } else if (ev.event === 'native_start_confirmed') {
              if (stage !== 'consent' || startConfirmedEmitted || nativeStopEmitted) {
                initiateTerminalStop(currentLaunch, {
                  type: 'error',
                  reason: 'helper emitted invalid or duplicate native_start_confirmed event',
                })
                return
              }
              if (!currentLaunch.watchdog.verifyLiveAtIngress() || !checkStageDeadline(currentLaunch)) return
              const coords = isValidNativeEventCoords(ev.monotonicNs, ev.revocationSeq, 'native_start_confirmed', false)
              if (coords === undefined) {
                initiateTerminalStop(currentLaunch, {
                  type: 'error',
                  reason: 'helper emitted native_start_confirmed with invalid or non-monotonic sequence metadata',
                })
                return
              }
              startConfirmedEmitted = true
              /* Ensure late native Start clicks still receive a full worker-startup window (2x handshakeTimeoutMs). */
              const postConfirmFloorMs = currentLaunch.nowMs() + policy.helperHandshakeTimeoutMs * 2
              if (postConfirmFloorMs > consentDeadlineMs) {
                consentDeadlineMs = postConfirmFloorMs
                clearConsentTimer()
                const remainingPostConfirmMs = Math.max(1, consentDeadlineMs - currentLaunch.nowMs())
                consentTimer = setTimeout(() => {
                  consentTimer = undefined
                  initiateTerminalStop(currentLaunch, {
                    type: 'error',
                    reason: 'worker did not complete handshake_ready after native Start confirmation',
                  })
                }, remainingPostConfirmMs)
                consentTimer.unref()
              }
              lastNativeMonotonicNs = coords.monotonicBig
              lastNativeRevocationSeq = coords.revocationSeq
              lastNativeEventKey = coords.compositeKey
              emitStatus({
                type: 'native_start_confirmed',
                monotonicNs: coords.monotonicNs,
                revocationSeq: coords.revocationSeq,
              })
            } else if (ev.event === 'control_event') {
              const action = ev.action
              if (!isAllowedControlAction(action)) {
                initiateTerminalStop(currentLaunch, {
                  type: 'error',
                  reason: 'helper emitted control_event with unsupported action',
                })
                return
              }
              const isRevocation = action === 'stop'
                || action === 'takeover'
                || action === 'observer_pause'
                || action === 'barge_in_pause'
              if (stage === 'starting' || stage === 'completed') {
                initiateTerminalStop(currentLaunch, {
                  type: 'error',
                  reason: `helper emitted control_event (${action}) outside valid lifecycle stage`,
                })
                return
              }
              if (nativeStopEmitted) {
                initiateTerminalStop(currentLaunch, {
                  type: 'error',
                  reason: `helper emitted control_event (${action}) after stop`,
                })
                return
              }
              if (action !== 'stop' && !startConfirmedEmitted) {
                initiateTerminalStop(currentLaunch, {
                  type: 'error',
                  reason: `helper emitted control_event (${action}) before native_start_confirmed`,
                })
                return
              }
              if (action === 'next') {
                if (stage !== 'ready' || launchMode !== 'guide' || paused) {
                  initiateTerminalStop(currentLaunch, {
                    type: 'error',
                    reason: `helper emitted control_event (next) in invalid state (stage=${stage}, mode=${String(launchMode)}, paused=${String(paused)})`,
                  })
                  return
                }
              } else if (action === 'takeover') {
                if (launchMode !== 'edit' || paused) {
                  initiateTerminalStop(currentLaunch, {
                    type: 'error',
                    reason: `helper emitted control_event (takeover) in invalid state (mode=${String(launchMode)}, paused=${String(paused)})`,
                  })
                  return
                }
              } else if (action === 'observer_pause') {
                if (paused) {
                  initiateTerminalStop(currentLaunch, {
                    type: 'error',
                    reason: 'helper emitted duplicate control_event (observer_pause) while already paused',
                  })
                  return
                }
              } else if (action === 'barge_in_pause') {
                if (paused) {
                  initiateTerminalStop(currentLaunch, {
                    type: 'error',
                    reason: 'helper emitted duplicate control_event (barge_in_pause) while already paused',
                  })
                  return
                }
              } else if (action === 'resume') {
                if (stage !== 'ready' || !paused) {
                  initiateTerminalStop(currentLaunch, {
                    type: 'error',
                    reason: `helper emitted control_event (resume) in invalid state (stage=${stage}, paused=${String(paused)})`,
                  })
                  return
                }
              }
              if (!isRevocation && !currentLaunch.watchdog.verifyLiveAtIngress()) return
              const requireFreshGeneration = action === 'observer_pause'
                || action === 'takeover'
                || action === 'barge_in_pause'
                || action === 'resume'
              const coords = isValidNativeEventCoords(
                ev.monotonicNs,
                ev.revocationSeq,
                `control_event:${action}`,
                requireFreshGeneration,
              )
              if (coords === undefined) {
                initiateTerminalStop(currentLaunch, {
                  type: 'error',
                  reason: `helper emitted control_event (${action}) with invalid, duplicate, or non-monotonic sequence metadata`,
                })
                return
              }
              if (action === 'stop') {
                nativeStopEmitted = true
                clearConsentTimer()
              } else if (action === 'takeover' || action === 'observer_pause' || action === 'barge_in_pause') {
                paused = true
              } else if (action === 'resume') {
                paused = false
              }
              lastNativeMonotonicNs = coords.monotonicBig
              lastNativeRevocationSeq = coords.revocationSeq
              lastNativeEventKey = coords.compositeKey
              emitStatus({
                type: 'control_event',
                action,
                monotonicNs: coords.monotonicNs,
                revocationSeq: coords.revocationSeq,
              })
            } else if (ev.event === 'handshake_ready') {
              if (stage === 'starting') {
                initiateTerminalStop(currentLaunch, {
                  type: 'error',
                  reason: 'helper emitted handshake_ready before helper_started',
                })
                return
              }
              if (nativeStopEmitted) {
                initiateTerminalStop(currentLaunch, {
                  type: 'error',
                  reason: 'helper emitted handshake_ready after stop',
                })
                return
              }
              if (!startConfirmedEmitted) {
                initiateTerminalStop(currentLaunch, {
                  type: 'error',
                  reason: 'helper emitted handshake_ready before native_start_confirmed',
                })
                return
              }
              if (stage === 'ready') {
                initiateTerminalStop(currentLaunch, {
                  type: 'error',
                  code: 'SESSION_LINKAGE_CONFLICT',
                  reason: 'helper emitted duplicate handshake_ready after readiness',
                })
                return
              }
              if (stage !== 'consent') return
              if (!currentLaunch.watchdog.verifyLiveAtIngress() || !checkStageDeadline(currentLaunch)) return
              stage = 'ready'
              clearConsentTimer()
              currentLaunch.watchdog.setAwaitingConsent(false)
              emitStatus({
                type: 'handshake_ready',
                workerPid: ev.workerPid,
                ticketId: ev.ticketId,
                sessionId: ev.sessionId,
              })
            } else if (ev.event === 'worker_init_failed') {
              initiateTerminalStop(currentLaunch, {
                type: 'error',
                ...(typeof ev.code === 'string' ? { code: ev.code } : {}),
                reason: typeof ev.error === 'string' ? ev.error : 'worker initialization failed',
              })
            } else if (ev.event === 'step_guidance' || ev.event === 'edit_outcome' || ev.event === 'ui_action_outcome' || ev.event === 'turn_completed' || ev.event === 'worker_result') {
              if (nativeStopEmitted) {
                initiateTerminalStop(currentLaunch, {
                  type: 'error',
                  reason: `helper emitted ${ev.event} after stop`,
                })
                return
              }
              if (stage !== 'ready') {
                initiateTerminalStop(currentLaunch, {
                  type: 'error',
                  reason: `helper emitted ${ev.event} before handshake_ready`,
                })
                return
              }
              if (!currentLaunch.watchdog.verifyLiveAtIngress()) return
              if (ev.event === 'step_guidance') {
                emitStatus({
                  type: 'step_guidance',
                  label: typeof ev.label === 'string' ? ev.label : '',
                  instruction: typeof ev.instruction === 'string' ? ev.instruction : '',
                })
              } else if (ev.event === 'edit_outcome') {
                emitStatus({
                  type: 'edit_outcome',
                  ok: ev.ok === true,
                  ...(typeof ev.outcome === 'string' ? { outcome: ev.outcome } : {}),
                  ...(typeof ev.outcomeCode === 'number' ? { outcomeCode: ev.outcomeCode } : {}),
                  controlIdentifier: typeof ev.controlIdentifier === 'string' ? ev.controlIdentifier : '',
                  detail: typeof ev.detail === 'string' ? ev.detail : '',
                })
              } else if (ev.event === 'ui_action_outcome') {
                emitStatus({
                  type: 'ui_action_outcome',
                  ok: ev.ok === true,
                  ...(typeof ev.action === 'string' ? { action: ev.action } : {}),
                  ...(typeof ev.outcome === 'string' ? { outcome: ev.outcome } : {}),
                  ...(typeof ev.outcomeCode === 'number' ? { outcomeCode: ev.outcomeCode } : {}),
                  controlIdentifier: typeof ev.controlIdentifier === 'string' ? ev.controlIdentifier : '',
                  detail: typeof ev.detail === 'string' ? ev.detail : '',
                })
              } else if (ev.event === 'turn_completed') {
                emitStatus({
                  type: 'turn_completed',
                  sessionId: typeof ev.sessionId === 'string' ? ev.sessionId : '',
                  turnSeq: typeof ev.turnSeq === 'number' ? ev.turnSeq : 1,
                  outcome: typeof ev.outcome === 'string' ? ev.outcome : 'completed',
                  verifiedEdits: typeof ev.verifiedEdits === 'number' ? ev.verifiedEdits : 0,
                  verifiedActions: typeof ev.verifiedActions === 'number' ? ev.verifiedActions : 0,
                  summary: typeof ev.summary === 'string' ? ev.summary : '',
                })
              } else {
                stage = 'completed'
                detachHelperRl()
                emitStatus({
                  type: 'worker_result',
                  sessionId: typeof ev.sessionId === 'string' ? ev.sessionId : '',
                  outcome: typeof ev.outcome === 'string' ? ev.outcome : 'completed',
                  verifiedEdits: typeof ev.verifiedEdits === 'number' ? ev.verifiedEdits : 0,
                  summary: typeof ev.summary === 'string' ? ev.summary : '',
                  ...(typeof ev.error === 'string' && ev.error.length > 0 ? { error: ev.error } : {}),
                })
              }
            } else if (ev.event === 'observation_sanitized') {
              if (!telemetryEnabled || stage !== 'ready' || nativeStopEmitted) return
              const rawMono = ev.monotonicNs
              const rawGen = ev.controlGeneration
              if (
                typeof rawMono !== 'string'
                || !/^[1-9][0-9]{0,19}$/.test(rawMono)
                || BigInt(rawMono) > MAX_UINT64
                || typeof rawGen !== 'number'
                || !Number.isSafeInteger(rawGen)
                || rawGen < 0
                || typeof ev.titlesSuppressed !== 'boolean'
                || typeof ev.maskedCropEmitted !== 'boolean'
                || typeof ev.ambiguousTitleRefusal !== 'boolean'
              ) {
                return
              }
              emitStatus({
                type: 'observation_sanitized',
                monotonicNs: rawMono,
                controlGeneration: rawGen,
                titlesSuppressed: ev.titlesSuppressed,
                maskedCropEmitted: ev.maskedCropEmitted,
                ambiguousTitleRefusal: ev.ambiguousTitleRefusal,
              })
            } else if (ev.event === 'observer_status') {
              if (!telemetryEnabled || (stage !== 'consent' && stage !== 'ready') || nativeStopEmitted) return
              const rawMono = ev.monotonicNs
              const rawGen = ev.controlGeneration
              if (
                typeof rawMono !== 'string'
                || !/^[1-9][0-9]{0,19}$/.test(rawMono)
                || BigInt(rawMono) > MAX_UINT64
                || typeof rawGen !== 'number'
                || !Number.isSafeInteger(rawGen)
                || rawGen < 0
                || typeof ev.observerDisabled !== 'boolean'
                || typeof ev.observerDegradedOrStopped !== 'boolean'
                || typeof ev.editBlocked !== 'boolean'
              ) {
                return
              }
              emitStatus({
                type: 'observer_status',
                monotonicNs: rawMono,
                controlGeneration: rawGen,
                observerDisabled: ev.observerDisabled,
                observerDegradedOrStopped: ev.observerDegradedOrStopped,
                editBlocked: ev.editBlocked,
              })
            } else if (ev.event === 'transcribe_bar_audio') {
              if (stage !== 'ready' || nativeStopEmitted) return
              if (!currentLaunch.watchdog.verifyLiveAtIngress()) return
              const requestId = typeof ev.requestId === 'string' ? ev.requestId : ''
              const audioBase64 = typeof ev.audioBase64 === 'string' ? ev.audioBase64 : ''
              const turnSeq = typeof ev.turnSeq === 'number' && Number.isSafeInteger(ev.turnSeq) && ev.turnSeq >= 1
                ? ev.turnSeq
                : 1
              if (requestId.length === 0 || requestId.length > 128 || audioBase64.length === 0 || audioBase64.length > 2_600_000) {
                currentLaunch.sendJsonControl({
                  type: 'transcribe_bar_audio_result',
                  requestId,
                  ok: false,
                  error: 'invalid or oversized floating-bar audio payload',
                })
                return
              }
              emitStatus({
                type: 'transcribe_bar_audio',
                requestId,
                audioBase64,
                turnSeq,
              })
            } else if (ev.event === 'cancel_bar_audio') {
              if (stage !== 'ready' || nativeStopEmitted) return
              const requestId = typeof ev.requestId === 'string' ? ev.requestId : ''
              if (requestId.length > 0 && requestId.length <= 128) {
                emitStatus({
                  type: 'cancel_bar_audio',
                  requestId,
                })
              }
            } else if (ev.event === 'heartbeat') {
              currentLaunch.watchdog.recordDownstreamHeartbeat()
              if (telemetryEnabled && !cliState.shuttingDown && (stage === 'consent' || stage === 'ready')) {
                const nowMs = currentLaunch.nowMs()
                const minIntervalMs = Math.max(1, Math.floor(policy.helperHeartbeatMs / 2))
                if (lastTelemetryHeartbeatMs < 0 || nowMs - lastTelemetryHeartbeatMs >= minIntervalMs) {
                  lastTelemetryHeartbeatMs = nowMs
                  emitStatus({
                    type: 'shell_liveness_telemetry',
                    kind: 'downstream_heartbeat',
                    monotonicNs: monotonicPositiveNs(),
                  })
                }
              }
            }
          })
        }

        void currentLaunch.exited.then(() => {
          childState.exitedEarly = true
          clearHandshakeTimer()
          clearConsentTimer()
          /* Destroy blocking control stream immediately so readline never holds supervisor past 4.5 s budget! */
          rl.close()
          stream.destroy()
        })
      } else if (msg.type === 'shell_pong' && launched !== undefined) {
        if (!cliState.shuttingDown && checkStageDeadline(launched) && launched.watchdog.recordShellPong()) {
          launched.sendShellPong()
        }
      } else if (msg.type === 'transcribe_bar_audio_result' && launched !== undefined) {
        if (!cliState.shuttingDown && typeof msg.requestId === 'string' && typeof msg.ok === 'boolean') {
          launched.sendJsonControl({
            type: 'transcribe_bar_audio_result',
            requestId: msg.requestId,
            ok: msg.ok,
            ...(typeof msg.text === 'string' ? { text: msg.text } : {}),
            ...(typeof msg.error === 'string' ? { error: msg.error } : {}),
          })
        }
      } else if (msg.type === 'stop' && launched !== undefined) {
        beginTerminalShutdown()
        launched.sendStop()
        await launched.stop()
        break
      }
    }

    if (launched !== undefined) {
      if (!childState.exitedEarly || !launched.isAbsenceConfirmed()) {
        beginTerminalShutdown()
        if (!childState.exitedEarly) {
          launched.watchdog.triggerImmediate('shell-pipe-closed')
        }
        await launched.stop()
      }
      if (!launched.isAbsenceConfirmed()) {
        stderr.write('desktop-assist: helper or process group exit not confirmed within shutdown budget\n')
        return 1
      }
      const exitCode = await launched.exited
      return childState.faultBeforeCompletion && exitCode === 0 ? 1 : exitCode
    }
    return 2
  } catch (error: unknown) {
    if (error instanceof DesktopLeaseBusyError) {
      beginTerminalShutdown({ type: 'error', reason: error.message })
      stderr.write(`${error.message}\n`)
      return 2
    }
    const detail = formatErrorMessage(error)
    beginTerminalShutdown({ type: 'error', reason: detail })
    stderr.write(`desktop-assist: ${detail}\n`)
    return 1
  } finally {
    beginTerminalShutdown()
    closeInheritedTransientFds()
    if (launched !== undefined) {
      try { await launched.stop() } catch { /* best-effort teardown before checking absence */ }
      launched.watchdog.dispose()
    }
    if (leaseSet !== undefined) {
      if (launched === undefined || launched.isAbsenceConfirmed()) {
        await leaseSet.release()
      } else {
        const heldLease = leaseSet
        const pendingLaunch = launched
        void pendingLaunch.exited.then(() => {
          if (pendingLaunch.isAbsenceConfirmed()) {
            void heldLease.release()
          }
        })
      }
    }
    if (statusStream !== undefined && !statusStream.destroyed) {
      statusStream.end()
      /* v8 ignore start -- let real kernel status-fd pipe write flush before process.exit */
      if (io.openStatusStream === undefined) {
        await new Promise<void>((resolveFlush) => { setImmediate(resolveFlush) })
      }
      /* v8 ignore stop */
    }
  }
}

/** Private supervised child entrypoint guard when invoked as `node lib/assist-supervisor.js`. */
function invokedAsAssistSupervisor(argv: readonly string[]): boolean {
  const target = argv[1]
  if (target === undefined) return false
  const name = basename(target)
  return name === 'assist-supervisor.js' || name === 'assist-supervisor.ts'
}

/**
 * Start the private supervised CLI when `argv` names this program.
 * The module calls this with `process.argv`; tests may pass explicit arguments and an injected exit callback.
 * When `exit` is omitted, `process.exit` is resolved lazily at completion so late spies still intercept it.
 * @param argv - full process arguments, including the executable.
 * @param io - optional injectable CLI I/O overrides for deterministic testing.
 * @param exit - optional process exit callback (defaults lazily to `process.exit`).
 * @returns promise resolving to the exit code when invoked as this program, or `undefined` otherwise.
 */
export function launchAssistSupervisorCli(
  argv: readonly string[],
  io?: AssistSupervisorCliIo,
  exit?: (code: number) => void,
): Promise<number> | undefined {
  if (!invokedAsAssistSupervisor(argv)) return undefined
  return executeAssistSupervisorCli(argv.slice(2), io).then((code) => {
    if (exit !== undefined) {
      exit(code)
    } else {
      process.exit(code)
    }
    return code
  })
}

void launchAssistSupervisorCli(process.argv)

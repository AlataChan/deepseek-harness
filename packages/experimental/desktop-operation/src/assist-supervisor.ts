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
import {
  ASSIST_MAX_COMBINED_SHUTDOWN_MS,
  ASSIST_MAX_REVOCATION_BUDGET_MS,
  intersectAssistPolicyWithSealedCeiling,
  loadSealedAssistPolicy,
  resolveAssistPolicyConfig,
  type DesktopAssistPolicyConfig,
} from './assist-config.ts'
import { activeTeardownPath, posixFsTeardownOps, readActiveTeardownRecord } from './assist-teardown.ts'
import { acquireDesktopLeaseSet, DesktopLeaseBusyError } from './lease.ts'
import { lockFilePath, resolveCanonicalAssistAppDataDirectory } from './state-directory.ts'

/** Signing mode enforced by the pre-launch helper signature verifier. */
export type AssistSigningVerificationMode = 'internal-adhoc' | 'public-developer-id'

/** Injectable pre-launch signature and liveness callbacks for deterministic unit and macOS testing. */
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
}

/** Default macOS `codesign` pre-launch verifier for `assist-supervisor`. */
export const darwinAssistSupervisorOps: AssistSupervisorRuntimeOps = {
  verifyHelperSignature(helperPath, mode, expectedTeamId) {
    const verify = spawnSync('/usr/bin/codesign', ['--verify', '--strict', helperPath], { encoding: 'utf8' })
    if (verify.status !== 0) {
      return { ok: false, error: `codesign --verify --strict failed: ${verify.stderr.trim()}` }
    }
    const display = spawnSync('/usr/bin/codesign', ['--display', '--verbose=4', helperPath], { encoding: 'utf8' })
    if (display.status !== 0) {
      return { ok: false, error: `codesign --display failed: ${display.stderr.trim()}` }
    }
    const detail = display.stderr
    if (!/^Identifier=com\.octopus\.dsh\.assist-helper$/m.test(detail)) {
      return { ok: false, error: 'helper signature identifier does not match com.octopus.dsh.assist-helper' }
    }
    const reqCheck = spawnSync('/usr/bin/codesign', ['--display', '-r-', helperPath], { encoding: 'utf8' })
    if (reqCheck.status !== 0) {
      return { ok: false, error: `codesign --display -r- failed: ${reqCheck.stderr.trim()}` }
    }
    const reqText = `${reqCheck.stdout}\n${reqCheck.stderr}`
    if (!reqText.includes('designated =>')) {
      return { ok: false, error: 'helper signature lacks designated requirement' }
    }
    if (mode === 'internal-adhoc') {
      if (!/designated\s*=>\s*cdhash\s+H"[0-9a-f]+"/i.test(reqText)) {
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
  nowMs: () => Math.trunc(performance.now()),
  isProcessGroupAlive(pgid: number): boolean {
    if (!Number.isInteger(pgid) || pgid <= 0) return false
    try {
      process.kill(-pgid, 0)
      return true
    } catch {
      return false
    }
  },
  killTarget(pidOrNegPgid: number, signal: NodeJS.Signals): void {
    try {
      process.kill(pidOrNegPgid, signal)
    } catch {
      // Target already exited (`ESRCH`).
    }
  },
}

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
  private revoked = false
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
   * Rejects late pongs once the monotonic deadline has already expired.
   * @returns `true` if the pong arrived within budget; `false` if already expired or revoked.
   */
  recordShellPong(): boolean {
    if (this.revoked) return false
    const now = this.ops.nowMs()
    if (now - this.lastShellVerifiedMs >= this.revocationBudgetMs) {
      this.triggerLoss('shell-hang', this.lastShellVerifiedMs)
      return false
    }
    this.lastShellVerifiedMs = now
    return true
  }

  /**
   * Record a verified downstream helper/worker heartbeat (NEVER extends upstream shell deadline).
   * Rejects late heartbeats once either upstream or downstream deadline has expired.
   * @returns `true` if both upstream and downstream deadlines remain within budget.
   */
  recordDownstreamHeartbeat(): boolean {
    if (this.revoked) return false
    const now = this.ops.nowMs()
    if (now - this.lastShellVerifiedMs >= this.revocationBudgetMs) {
      this.triggerLoss('shell-hang', this.lastShellVerifiedMs)
      return false
    }
    if (now - this.lastDownstreamVerifiedMs >= this.revocationBudgetMs) {
      this.triggerLoss('downstream-heartbeat-miss', this.lastDownstreamVerifiedMs)
      return false
    }
    this.lastDownstreamVerifiedMs = now
    return true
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
    if (!active && !this.revoked) {
      this.lastDownstreamVerifiedMs = this.ops.nowMs()
    }
  }

  /** Evaluate deadlines immediately with scheduling jitter reserve; invokes revocation and schedules cancelable forced kill on overrun. */
  evaluate(): void {
    const jitterMarginMs = 20
    if (this.revoked) {
      if (!this.terminated && this.ops.isChildExited()) {
        this.markChildExited()
      } else if (!this.terminated && !this.forceKillIssued && this.report !== undefined) {
        const totalBudgetEnd = this.report.lastVerifiedEndToEndMs + this.revocationBudgetMs + this.shutdownGraceMs
        if (this.ops.nowMs() >= totalBudgetEnd - jitterMarginMs) {
          this.issueForceKill()
        }
      }
      return
    }
    const now = this.ops.nowMs()
    const cutoffMs = Math.max(1, this.revocationBudgetMs - jitterMarginMs)
    const shellExpired = now - this.lastShellVerifiedMs >= cutoffMs
    const downstreamExpired = !this.awaitingConsent && (now - this.lastDownstreamVerifiedMs >= cutoffMs)
    if (shellExpired && downstreamExpired) {
      const oldest = Math.min(this.lastShellVerifiedMs, this.lastDownstreamVerifiedMs)
      this.triggerLoss(this.lastShellVerifiedMs <= this.lastDownstreamVerifiedMs ? 'shell-hang' : 'downstream-heartbeat-miss', oldest)
      return
    }
    if (shellExpired) {
      this.triggerLoss('shell-hang', this.lastShellVerifiedMs)
      return
    }
    if (downstreamExpired) {
      this.triggerLoss('downstream-heartbeat-miss', this.lastDownstreamVerifiedMs)
    }
  }

  /**
   * Immediately revoke on known pipe loss or explicit Stop while preserving the oldest verified baseline.
   * @param reason - immediate revocation trigger (`shell-pipe-closed` or `explicit-stop`).
   */
  triggerImmediate(reason: 'shell-pipe-closed' | 'explicit-stop'): void {
    if (this.revoked) return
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
    if (this.forceKillIssued || this.terminated) return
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
    this.revoked = true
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
}

function queryOwnPgid(): number {
  if (process.platform === 'win32') return process.pid
  try {
    const out = spawnSync('/bin/ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' })
    if (out.error !== undefined || typeof out.stdout !== 'string') return process.pid
    const parsed = Number(out.stdout.trim())
    return Number.isInteger(parsed) && parsed > 0 ? parsed : process.pid
  } catch {
    return process.pid
  }
}

/**
 * Verify policy (`guideEnabled === true`) and helper signature under `signingMode`, then launch
 * the helper WITHOUT `detached`/`setsid` (helper establishes its own subordinate `helperPgid === helperPid`
 * via `setpgid(0, 0)` on startup, preserving parent chain and Apple responsible-code attribution),
 * writing `helperConfig` as line 1 on stdin and starting the shared monotonic liveness watchdog.
 * Group signals (`-helperPgid`) are armed ONLY once a distinct `helperPgid !== supervisorPgid` is confirmed.
 * @param options - launch options, signing policy, optional helper config, and inherited FDs.
 * @returns running handle with watchdog, child PID/PGID, control writers, and bounded stop control.
 */
export function launchSupervisedAssistHelper(options: SupervisedAssistLaunchOptions): {
  readonly child: ChildProcess
  readonly helperPid: number
  readonly helperPgid: number
  readonly watchdog: ChainLivenessWatchdog
  readonly exited: Promise<number>
  confirmSubordinatePgid(pgid: number): boolean
  sendShellPong(): void
  sendStop(): void
  stop(): Promise<void>
} {
  const ops = options.ops ?? darwinAssistSupervisorOps
  const policy = resolveAssistPolicyConfig(options.policy)
  if (!policy.guideEnabled) {
    throw new Error('desktop-assist: refusing to launch helper while policy.guideEnabled is false (default-off)')
  }

  const sigCheck = ops.verifyHelperSignature(options.helperPath, options.signingMode, options.expectedTeamId)
  if (!sigCheck.ok) {
    throw new Error(`desktop-assist: refusing to launch unverified helper: ${sigCheck.error ?? 'signature invalid'}`)
  }

  const ownPgid = queryOwnPgid()
  const stdio: Array<'pipe' | 'ignore' | number> = ['pipe', 'pipe', 'pipe']
  for (const fd of options.inheritedFds ?? []) {
    stdio.push(fd)
  }

  /* NEVER use `detached: true` (`setsid`): helper establishes `setpgid(0, 0)` on startup while
     preserving the parent session and Apple responsible-code attribution chain. */
  const child = spawn(options.helperPath, [...options.helperArgs], {
    stdio,
    detached: false,
    env: {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: process.env.HOME ?? '',
      TMPDIR: process.env.TMPDIR ?? '/tmp',
    },
  })

  if (options.helperConfig !== undefined && child.stdin !== null && !child.stdin.destroyed) {
    child.stdin.on('error', () => { /* ignore EPIPE if helper exits before reading */ })
    child.stdin.write(`${JSON.stringify(options.helperConfig)}\n`)
  }

  const helperPid = child.pid ?? -1
  const helperPgid = helperPid
  let pgidIsolated = false
  let childExited = false
  let retiredPgid = false
  const exited = new Promise<number>((resolveExit) => {
    child.once('error', () => {
      childExited = true
      resolveExit(1)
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
    if (probeGroupActive()) {
      ops.killTarget(-helperPgid, sig)
    } else if (!childExited && helperPid > 1 && helperPid !== process.pid) {
      ops.killTarget(helperPid, sig)
    }
  }

  const watchdog = new ChainLivenessWatchdog(policy, {
    nowMs: () => ops.nowMs(),
    onRevoke: () => {
      if (child.stdin !== null && !child.stdin.destroyed) {
        try { child.stdin.write('{"type":"stop"}\n') } catch { /* ignore */ }
        try { child.stdin.end() } catch { /* ignore */ }
      }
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
    } else if (pgidIsolated && helperPgid > 1) {
      watchdog.evaluate()
    }
  })

  return {
    child,
    helperPid,
    helperPgid,
    watchdog,
    exited,
    confirmSubordinatePgid,
    sendShellPong(): void {
      if (child.stdin !== null && !child.stdin.destroyed) {
        try { child.stdin.write('{"type":"shell_pong"}\n') } catch { /* ignore */ }
      }
    },
    sendStop(): void {
      if (child.stdin !== null && !child.stdin.destroyed) {
        try { child.stdin.write('{"type":"stop"}\n') } catch { /* ignore */ }
        try { child.stdin.end() } catch { /* ignore */ }
      }
    },
    async stop(): Promise<void> {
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
      const waitEnd = ops.nowMs() + Math.min(policy.helperShutdownGraceMs, 500)
      while (probeGroupActive() && ops.nowMs() < waitEnd) {
        await new Promise((r) => { setTimeout(r, 15) })
      }
      if (probeGroupActive()) {
        ops.killTarget(-helperPgid, 'SIGKILL')
      }
      watchdog.markChildExited()
    },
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
  readonly legacyLockPaths?: readonly string[]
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

/**
 * Supervised CLI entrypoint accepting an authenticated control pipe descriptor
 * (`--supervised-control-fd <fd>`). Direct untrusted invocations without a valid
 * control FD exit 2 immediately without spawning anything.
 * @param argv - CLI arguments after the script path.
 * @returns process exit code (`0` clean exit, `2` untrusted direct invocation or busy lock, `1` error).
 */
export async function executeAssistSupervisorCli(argv: readonly string[]): Promise<number> {
  const fdFlagIdx = argv.indexOf('--supervised-control-fd')
  const rawFd = fdFlagIdx === -1 ? undefined : argv[fdFlagIdx + 1]
  const controlFd = rawFd === undefined ? Number.NaN : Number(rawFd)
  if (!Number.isInteger(controlFd) || controlFd < 3) {
    process.stderr.write('desktop-assist: assist-supervisor is a private supervised child entrypoint\n')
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
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }

  const stream = createReadStream('', { fd: controlFd, encoding: 'utf8', autoClose: true })
  const statusStream = statusFd === undefined ? undefined : createWriteStream('', { fd: statusFd, encoding: 'utf8', autoClose: true })
  statusStream?.on('error', () => { /* ignore EPIPE if Host already closed status pipe */ })
  const emitStatus = (payload: Record<string, unknown>): void => {
    if (statusStream !== undefined && !statusStream.destroyed) {
      statusStream.write(`${JSON.stringify(payload)}\n`)
    }
  }
  const rl = createInterface({ input: stream, crlfDelay: Infinity })

  let launched: ReturnType<typeof launchSupervisedAssistHelper> | undefined
  let leaseSet: Awaited<ReturnType<typeof acquireDesktopLeaseSet>> | undefined
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined
  let closedTokenFd = false
  let closedSentinelFd = false

  const closeInheritedTransientFds = (): void => {
    if (!closedTokenFd && tokenFd !== undefined) {
      closedTokenFd = true
      try { closeSync(tokenFd) } catch { /* already closed */ }
    }
    if (!closedSentinelFd && sentinelWriteFd !== undefined) {
      closedSentinelFd = true
      try { closeSync(sentinelWriteFd) } catch { /* already closed */ }
    }
  }

  try {
    const canonicalRoot = resolveCanonicalAssistAppDataDirectory(process.env)
    if (canonicalRoot === undefined) {
      process.stderr.write('desktop-assist: OCTOPUS_APP_DATA is required for canonical lock ownership\n')
      return 1
    }
    const sealedAppRoot = deriveSealedAppRootFromExec(process.execPath)
    const childState = { exitedEarly: false }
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
        const teardownCheck = await readActiveTeardownRecord(activeTeardownPath(canonicalRoot), posixFsTeardownOps)
        if (teardownCheck.status === 'invalid') {
          throw new Error(`desktop-assist: refusing launch while active-teardown.json is corrupt (${teardownCheck.detail})`)
        }
        /* Independently enforce sealed policy ceiling when running inside sealed .app (never widen!). */
        const policy = sealedAppRoot !== undefined
          ? intersectAssistPolicyWithSealedCeiling(
            loadSealedAssistPolicy(join(sealedAppRoot, 'Contents/Resources/resources/assist/manifest.json')),
            launchMsg.policy,
          )
          : resolveAssistPolicyConfig(launchMsg.policy)

        const canonicalLock = lockFilePath(canonicalRoot)
        let lockFds: number[]
        if (inheritedLeaseFd !== undefined) {
          lockFds = [inheritedLeaseFd, ...inheritedLegacyLockFds]
        } else {
          leaseSet = await acquireDesktopLeaseSet(canonicalLock, launchMsg.legacyLockPaths ?? [])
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

        const effectiveHelperConfig: Record<string, unknown> | undefined = launchMsg.helperConfig === undefined
          ? undefined
          : {
            ...launchMsg.helperConfig,
            canonicalLockPath: canonicalLock,
            canonicalAppDataDir: canonicalRoot,
            leaseFd: childLeaseFd,
            /* Supervisor ALWAYS binds its own ceiling-intersected editAllowlist (never trust caller raw rules!). */
            editAllowlist: policy.editAllowlist,
            ...(childLegacyLockFds.length > 0 ? { legacyLockFds: childLegacyLockFds } : {}),
            ...(childTokenFd !== undefined ? { tokenFd: childTokenFd } : {}),
            ...(childSentinelFd !== undefined ? { sentinelWriteFd: childSentinelFd } : {}),
            supervisorControlPipe: true,
          }

        launched = launchSupervisedAssistHelper({
          helperPath: launchMsg.helperPath,
          helperArgs: launchMsg.helperArgs,
          ...(effectiveHelperConfig === undefined ? {} : { helperConfig: effectiveHelperConfig }),
          signingMode: launchMsg.signingMode,
          ...(launchMsg.expectedTeamId === undefined ? {} : { expectedTeamId: launchMsg.expectedTeamId }),
          policy,
          inheritedFds: childInheritedFds,
        })
        /* Immediately close supervisor's own copies of tokenFd and sentinelWriteFd after helper spawn! */
        closeInheritedTransientFds()

        const currentLaunch = launched
        /* Keep upstream shell_pong watchdog active during human Start consent while pausing
           worker downstream heartbeat checks until handshake_ready! */
        currentLaunch.watchdog.setAwaitingConsent(true)
        let helperPublished = false
        let handshakeCompleted = false
        let consentTimer: ReturnType<typeof setTimeout> | undefined
        handshakeTimer = setTimeout(() => {
          if (!helperPublished) {
            emitStatus({ type: 'error', reason: 'helper failed to report helper_started within helperHandshakeTimeoutMs' })
            void currentLaunch.stop().then(() => {
              rl.close()
              stream.destroy()
            })
          }
        }, policy.helperHandshakeTimeoutMs)
        handshakeTimer.unref()

        if (currentLaunch.child.stdout !== null) {
          const helperRl = createInterface({ input: currentLaunch.child.stdout, crlfDelay: Infinity })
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
            if (ev.event === 'helper_started' && !helperPublished) {
              const pgid = typeof ev.pgid === 'number' ? ev.pgid : -1
              if (currentLaunch.confirmSubordinatePgid(pgid)) {
                helperPublished = true
                if (handshakeTimer !== undefined) {
                  clearTimeout(handshakeTimer)
                  handshakeTimer = undefined
                }
                consentTimer = setTimeout(() => {
                  if (!handshakeCompleted) {
                    emitStatus({ type: 'error', reason: 'native Start confirmation timed out within confirmationTimeoutMs' })
                    void currentLaunch.stop().then(() => {
                      rl.close()
                      stream.destroy()
                    })
                  }
                }, policy.confirmationTimeoutMs + policy.helperHandshakeTimeoutMs)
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
                emitStatus({ type: 'error', reason: `helper reported invalid subordinate PGID (${String(pgid)})` })
                void currentLaunch.stop().then(() => {
                  rl.close()
                  stream.destroy()
                })
              }
            } else if (ev.event === 'handshake_ready') {
              handshakeCompleted = true
              if (consentTimer !== undefined) {
                clearTimeout(consentTimer)
                consentTimer = undefined
              }
              currentLaunch.watchdog.setAwaitingConsent(false)
              emitStatus({
                type: 'handshake_ready',
                workerPid: ev.workerPid,
                ticketId: ev.ticketId,
                sessionId: ev.sessionId,
              })
            } else if (ev.event === 'worker_init_failed') {
              if (consentTimer !== undefined) {
                clearTimeout(consentTimer)
                consentTimer = undefined
              }
              emitStatus({
                type: 'error',
                ...(typeof ev.code === 'string' ? { code: ev.code } : {}),
                reason: typeof ev.error === 'string' ? ev.error : 'worker initialization failed',
              })
            } else if (ev.event === 'step_guidance') {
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
            } else if (ev.event === 'worker_result') {
              emitStatus({
                type: 'worker_result',
                sessionId: typeof ev.sessionId === 'string' ? ev.sessionId : '',
                outcome: typeof ev.outcome === 'string' ? ev.outcome : 'completed',
                verifiedEdits: typeof ev.verifiedEdits === 'number' ? ev.verifiedEdits : 0,
                summary: typeof ev.summary === 'string' ? ev.summary : '',
                ...(typeof ev.error === 'string' && ev.error.length > 0 ? { error: ev.error } : {}),
              })
            } else if (ev.event === 'heartbeat') {
              currentLaunch.watchdog.recordDownstreamHeartbeat()
            }
          })
        }

        void currentLaunch.exited.then(() => {
          childState.exitedEarly = true
          if (handshakeTimer !== undefined) {
            clearTimeout(handshakeTimer)
            handshakeTimer = undefined
          }
          if (consentTimer !== undefined) {
            clearTimeout(consentTimer)
            consentTimer = undefined
          }
          /* Destroy blocking control stream immediately so readline never holds supervisor past 4.5 s budget! */
          rl.close()
          stream.destroy()
        })
      } else if (msg.type === 'shell_pong' && launched !== undefined) {
        if (launched.watchdog.recordShellPong()) {
          launched.sendShellPong()
        }
      } else if (msg.type === 'stop' && launched !== undefined) {
        launched.sendStop()
        await launched.stop()
        break
      }
    }

    if (launched !== undefined) {
      if (!childState.exitedEarly) {
        launched.watchdog.triggerImmediate('shell-pipe-closed')
      }
      const code = await launched.exited
      return code
    }
    return 2
  } catch (error: unknown) {
    if (error instanceof DesktopLeaseBusyError) {
      emitStatus({ type: 'error', reason: error.message })
      process.stderr.write(`${error.message}\n`)
      return 2
    }
    const detail = error instanceof Error ? error.message : String(error)
    emitStatus({ type: 'error', reason: detail })
    process.stderr.write(`desktop-assist: ${detail}\n`)
    return 1
  } finally {
    if (handshakeTimer !== undefined) {
      clearTimeout(handshakeTimer)
      handshakeTimer = undefined
    }
    closeInheritedTransientFds()
    if (launched !== undefined) {
      try { await launched.stop() } catch { /* best-effort teardown before releasing locks */ }
      launched.watchdog.dispose()
    }
    if (leaseSet !== undefined) {
      await leaseSet.release()
    }
    if (statusStream !== undefined && !statusStream.destroyed) {
      statusStream.end()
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

if (invokedAsAssistSupervisor(process.argv)) {
  void executeAssistSupervisorCli(process.argv.slice(2)).then((code) => {
    process.exit(code)
  })
}

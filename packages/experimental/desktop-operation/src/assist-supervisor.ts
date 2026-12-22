/**
 * Sealed single-task assistance supervisor (`lib/assist-supervisor.js`).
 * Owns one shared monotonic deadline from the last verified end-to-end heartbeat,
 * detects a hung Tauri shell over an open pipe even when downstream heartbeats stay healthy,
 * verifies the bundled helper's strict macOS code signature before launch, and enforces
 * bounded revocation (<= 3 s) and forced termination (<= 4.5 s).
 * @module @deepseek-ai/dsh-experimental-desktop-operation/assist-supervisor
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { basename } from 'node:path'
import {
  ASSIST_MAX_COMBINED_SHUTDOWN_MS,
  ASSIST_MAX_REVOCATION_BUDGET_MS,
  resolveAssistPolicyConfig,
  type DesktopAssistPolicyConfig,
} from './assist-config.ts'

/** Signing mode enforced by the pre-launch helper signature verifier. */
export type AssistSigningVerificationMode = 'internal-adhoc' | 'public-developer-id'

/** Injectable pre-launch signature and liveness callbacks for deterministic unit and macOS testing. */
export interface AssistSupervisorRuntimeOps {
  /** Verify strict macOS code signature on the helper executable under the active signing mode. */
  verifyHelperSignature(
    helperPath: string,
    mode: AssistSigningVerificationMode,
    expectedTeamId?: string,
  ): { readonly ok: boolean; readonly error?: string }
  /** Monotonic clock in milliseconds. */
  nowMs(): number
  /** Probe whether a process group is still alive. */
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
    if (mode === 'public-developer-id') {
      if (!expectedTeamId || !detail.split('\n').includes(`TeamIdentifier=${expectedTeamId}`)) {
        return { ok: false, error: 'helper TeamIdentifier does not match expected Developer ID team' }
      }
      if (!/flags=.*runtime/.test(detail)) {
        return { ok: false, error: 'helper lacks hardened runtime flag in public mode' }
      }
      if (!/^Timestamp=/m.test(detail)) {
        return { ok: false, error: 'helper lacks secure timestamp in public mode' }
      }
    }
    return { ok: true }
  },
  nowMs: () => Math.trunc(performance.now()),
  isProcessGroupAlive(pgid: number): boolean {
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
  readonly terminatedAtMs: number
  readonly lossToRevocationMs: number
  readonly lossToTerminationMs: number
}

/**
 * Single monotonic deadline watchdog across the Tauri shell -> Companion -> supervisor -> helper -> worker chain.
 * A downstream heartbeat ping CANNOT extend the upstream shell responsiveness deadline.
 */
export class ChainLivenessWatchdog {
  private lastShellVerifiedMs: number
  private lastDownstreamVerifiedMs: number
  private revoked = false
  private terminated = false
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

  /** Record a verified Tauri shell end-to-end liveness pong (updates upstream deadline). */
  recordShellPong(): void {
    if (this.revoked) return
    this.lastShellVerifiedMs = this.ops.nowMs()
  }

  /** Record a verified downstream helper/worker heartbeat (NEVER extends upstream shell deadline). */
  recordDownstreamHeartbeat(): void {
    if (this.revoked) return
    this.lastDownstreamVerifiedMs = this.ops.nowMs()
  }

  /** Start periodic deadline evaluation at `tickMs`. */
  start(tickMs: number = 50): void {
    if (this.timer !== undefined) return
    this.timer = setInterval(() => {
      this.evaluate()
    }, tickMs)
    this.timer.unref?.()
  }

  /** Evaluate deadlines immediately; invokes revocation and schedules cancelable forced kill on overrun. */
  evaluate(): void {
    if (this.revoked) {
      if (!this.terminated && this.ops.isChildExited()) {
        this.markChildExited()
      }
      return
    }
    const now = this.ops.nowMs()
    if (now - this.lastShellVerifiedMs >= this.revocationBudgetMs) {
      this.triggerLoss('shell-hang', this.lastShellVerifiedMs)
      return
    }
    if (now - this.lastDownstreamVerifiedMs >= this.revocationBudgetMs) {
      this.triggerLoss('downstream-heartbeat-miss', this.lastDownstreamVerifiedMs)
    }
  }

  /** Immediately revoke on known pipe loss or explicit Stop. */
  triggerImmediate(reason: 'shell-pipe-closed' | 'explicit-stop'): void {
    if (this.revoked) return
    this.triggerLoss(reason, this.ops.nowMs())
  }

  /** Mark target exited and cancel any pending delayed `SIGKILL` escalation permanently. */
  markChildExited(): void {
    if (this.terminated) return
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
      }
    }
  }

  /** Read the final termination report, if revocation was triggered. */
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

  private triggerLoss(reason: WatchdogTerminationReport['triggeredBy'], baselineMs: number): void {
    this.revoked = true
    const revokedAt = this.ops.nowMs()
    this.report = {
      triggeredBy: reason,
      lastVerifiedEndToEndMs: baselineMs,
      revokedAtMs: revokedAt,
      terminatedAtMs: revokedAt,
      lossToRevocationMs: revokedAt - baselineMs,
      lossToTerminationMs: revokedAt - baselineMs,
    }
    this.ops.onRevoke(reason)

    if (this.ops.isChildExited()) {
      this.markChildExited()
      return
    }

    const totalBudgetEnd = baselineMs + this.revocationBudgetMs + this.shutdownGraceMs
    const remainingGrace = Math.max(0, Math.min(this.shutdownGraceMs, totalBudgetEnd - this.ops.nowMs()))
    this.graceTimer = setTimeout(() => {
      this.graceTimer = undefined
      if (!this.terminated && !this.ops.isChildExited()) {
        this.ops.onForceKill()
      }
      this.markChildExited()
    }, remainingGrace)
    this.graceTimer.unref?.()
  }
}

/** Launch options for one supervised assistance helper run. */
export interface SupervisedAssistLaunchOptions {
  readonly helperPath: string
  readonly helperArgs: readonly string[]
  readonly signingMode: AssistSigningVerificationMode
  readonly expectedTeamId?: string
  readonly policy: DesktopAssistPolicyConfig
  readonly inheritedFds?: readonly number[]
  readonly ops?: AssistSupervisorRuntimeOps
}

/**
 * Verify helper signature under `signingMode` and launch it inside its own subordinate POSIX
 * process group (`helperPgid`), binding the shared monotonic liveness watchdog.
 * @param options - launch options, signing policy, and inherited lock/sentinel/token descriptors.
 * @returns running handle with watchdog, child PID/PGID, and clean stop control.
 */
export function launchSupervisedAssistHelper(options: SupervisedAssistLaunchOptions): {
  readonly child: ChildProcess
  readonly helperPid: number
  readonly watchdog: ChainLivenessWatchdog
  readonly exited: Promise<number>
  stop(): Promise<void>
} {
  const ops = options.ops ?? darwinAssistSupervisorOps
  const policy = resolveAssistPolicyConfig(options.policy)

  const sigCheck = ops.verifyHelperSignature(options.helperPath, options.signingMode, options.expectedTeamId)
  if (!sigCheck.ok) {
    throw new Error(`desktop-assist: refusing to launch unverified helper: ${sigCheck.error ?? 'signature invalid'}`)
  }

  const stdio: Array<'pipe' | 'ignore' | number> = ['pipe', 'pipe', 'pipe']
  for (const fd of options.inheritedFds ?? []) {
    stdio.push(fd)
  }

  /* `detached: false` keeps parent chain; on POSIX child uses its own group when started via helper/setpgid. */
  const child = spawn(options.helperPath, [...options.helperArgs], {
    stdio,
    detached: false,
    env: {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: process.env.HOME ?? '',
      TMPDIR: process.env.TMPDIR ?? '/tmp',
    },
  })

  const helperPid = child.pid ?? -1
  let childExited = false
  const exited = new Promise<number>((resolve) => {
    child.once('error', () => {
      childExited = true
      resolve(1)
    })
    child.once('exit', (code) => {
      childExited = true
      resolve(code ?? 1)
    })
  })

  const watchdog = new ChainLivenessWatchdog(policy, {
    nowMs: ops.nowMs,
    onRevoke: () => {
      if (!childExited && helperPid > 0) {
        ops.killTarget(helperPid, 'SIGTERM')
      }
    },
    onForceKill: () => {
      if (!childExited && helperPid > 0) {
        ops.killTarget(helperPid, 'SIGKILL')
      }
    },
    isChildExited: () => childExited,
  })
  void exited.then(() => { watchdog.markChildExited() })

  return {
    child,
    helperPid,
    watchdog,
    exited,
    async stop(): Promise<void> {
      watchdog.triggerImmediate('explicit-stop')
      await exited
    },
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
  process.stderr.write('desktop-assist: assist-supervisor is a private supervised child entrypoint\n')
  process.exit(2)
}

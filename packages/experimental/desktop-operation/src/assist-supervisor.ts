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
import { createReadStream } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import {
  ASSIST_MAX_COMBINED_SHUTDOWN_MS,
  ASSIST_MAX_REVOCATION_BUDGET_MS,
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

  /** Start periodic deadline evaluation at `tickMs`. */
  start(tickMs: number = 10): void {
    if (this.timer !== undefined) return
    this.timer = setInterval(() => {
      this.evaluate()
    }, tickMs)
    this.timer.unref?.()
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
    const downstreamExpired = now - this.lastDownstreamVerifiedMs >= cutoffMs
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

  /** Immediately revoke on known pipe loss or explicit Stop while preserving the oldest verified baseline. */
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

  /** Whether child and process-group termination has been positively confirmed. */
  isTerminated(): boolean {
    return this.terminated
  }

  /** Read the current termination report, if revocation was triggered. */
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
 * Verify policy (`guideEnabled === true`) and helper signature under `signingMode`, then launch
 * the helper inside its own subordinate POSIX process group (`helperPgid === helperPid`),
 * automatically starting the shared monotonic liveness watchdog.
 * @param options - launch options, signing policy, and inherited lock/sentinel/token descriptors.
 * @returns running handle with watchdog, child PID/PGID, and clean stop control.
 */
export function launchSupervisedAssistHelper(options: SupervisedAssistLaunchOptions): {
  readonly child: ChildProcess
  readonly helperPid: number
  readonly helperPgid: number
  readonly watchdog: ChainLivenessWatchdog
  readonly exited: Promise<number>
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

  const stdio: Array<'pipe' | 'ignore' | number> = ['pipe', 'pipe', 'pipe']
  for (const fd of options.inheritedFds ?? []) {
    stdio.push(fd)
  }

  /* `detached: true` on POSIX invokes setsid/setpgid so helper owns its own subordinate process group
     (helperPgid === helperPid) and NEVER shares the parent supervisor's PGID. */
  const child = spawn(options.helperPath, [...options.helperArgs], {
    stdio,
    detached: process.platform !== 'win32',
    env: {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: process.env.HOME ?? '',
      TMPDIR: process.env.TMPDIR ?? '/tmp',
    },
  })

  const helperPid = child.pid ?? -1
  const helperPgid = helperPid
  let childExited = false
  let retiredPgid = false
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

  const probeGroupActive = (): boolean => {
    if (helperPgid <= 0 || retiredPgid) return false
    const alive = ops.isProcessGroupAlive(helperPgid)
    if (!alive) retiredPgid = true
    return alive
  }

  const isGroupAndChildGone = (): boolean => childExited && !probeGroupActive()

  const watchdog = new ChainLivenessWatchdog(policy, {
    nowMs: ops.nowMs,
    onRevoke: () => {
      if (probeGroupActive()) {
        ops.killTarget(-helperPgid, 'SIGTERM')
      } else if (!childExited && helperPid > 0) {
        ops.killTarget(helperPid, 'SIGTERM')
      }
    },
    onForceKill: () => {
      if (probeGroupActive()) {
        ops.killTarget(-helperPgid, 'SIGKILL')
      } else if (!childExited && helperPid > 0) {
        ops.killTarget(helperPid, 'SIGKILL')
      }
    },
    isChildExited: isGroupAndChildGone,
  })
  watchdog.start(10)

  void exited.then(() => {
    if (isGroupAndChildGone()) {
      watchdog.markChildExited()
    } else if (helperPgid > 0) {
      /* Wait for any remaining group descendants to clear on next watchdog ticks. */
      watchdog.evaluate()
    }
  })

  return {
    child,
    helperPid,
    helperPgid,
    watchdog,
    exited,
    async stop(): Promise<void> {
      watchdog.triggerImmediate('explicit-stop')
      await exited
      const waitEnd = ops.nowMs() + policy.helperShutdownGraceMs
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
  return {
    type: 'launch',
    helperPath: msg.helperPath,
    helperArgs: msg.helperArgs as readonly string[],
    signingMode: msg.signingMode,
    ...(typeof msg.expectedTeamId === 'string' ? { expectedTeamId: msg.expectedTeamId } : {}),
    canonicalAppDataDir: msg.canonicalAppDataDir,
    legacyLockPaths,
    policy,
  }
}

/**
 * Supervised CLI entrypoint accepting an authenticated control pipe descriptor
 * (`--supervised-control-fd <fd>`). Direct untrusted invocations without a valid
 * control FD exit 2 immediately without spawning anything.
 * @param argv - CLI arguments after the script path.
 * @returns process exit code (`0` clean exit, `2` untrusted direct invocation or busy lock, `1` error).
 */
function deriveSealedAppRootFromExec(execPath: string): string | undefined {
  const normalized = resolve(execPath)
  const suffix = '/Contents/Resources/resources/node'
  if (!normalized.endsWith(suffix)) return undefined
  const appRoot = normalized.slice(0, -suffix.length)
  return appRoot.endsWith('.app') ? appRoot : undefined
}

export async function executeAssistSupervisorCli(argv: readonly string[]): Promise<number> {
  const fdFlagIdx = argv.indexOf('--supervised-control-fd')
  const rawFd = fdFlagIdx === -1 ? undefined : argv[fdFlagIdx + 1]
  const controlFd = rawFd === undefined ? Number.NaN : Number(rawFd)
  if (!Number.isInteger(controlFd) || controlFd < 3) {
    process.stderr.write('desktop-assist: assist-supervisor is a private supervised child entrypoint\n')
    return 2
  }
  const extraInheritedFds: number[] = []
  for (const flag of ['--token-fd', '--sentinel-write-fd']) {
    const idx = argv.indexOf(flag)
    if (idx !== -1) {
      const parsedFd = Number(argv[idx + 1])
      if (!Number.isInteger(parsedFd) || parsedFd < 3) {
        process.stderr.write(`desktop-assist: invalid descriptor for ${flag}\n`)
        return 2
      }
      extraInheritedFds.push(parsedFd)
    }
  }

  const stream = createReadStream('', { fd: controlFd, encoding: 'utf8', autoClose: true })
  const rl = createInterface({ input: stream, crlfDelay: Infinity })

  let launched: ReturnType<typeof launchSupervisedAssistHelper> | undefined
  let leaseSet: Awaited<ReturnType<typeof acquireDesktopLeaseSet>> | undefined

  try {
    const canonicalRoot = resolveCanonicalAssistAppDataDirectory(process.env)
    if (canonicalRoot === undefined) {
      process.stderr.write('desktop-assist: OCTOPUS_APP_DATA is required for canonical lock ownership\n')
      return 1
    }
    const sealedAppRoot = deriveSealedAppRootFromExec(process.execPath)
    let childExitedEarly = false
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
        const policy = resolveAssistPolicyConfig(launchMsg.policy)
        const canonicalLock = lockFilePath(canonicalRoot)
        leaseSet = await acquireDesktopLeaseSet(canonicalLock, launchMsg.legacyLockPaths ?? [])
        launched = launchSupervisedAssistHelper({
          helperPath: launchMsg.helperPath,
          helperArgs: launchMsg.helperArgs,
          signingMode: launchMsg.signingMode,
          ...(launchMsg.expectedTeamId === undefined ? {} : { expectedTeamId: launchMsg.expectedTeamId }),
          policy,
          inheritedFds: [...leaseSet.fds, ...extraInheritedFds],
        })
        void launched.exited.then(() => {
          childExitedEarly = true
          rl.close()
        })
      } else if (msg.type === 'shell_pong' && launched !== undefined) {
        launched.watchdog.recordShellPong()
      } else if (msg.type === 'stop' && launched !== undefined) {
        await launched.stop()
        break
      }
    }

    if (launched !== undefined) {
      if (!childExitedEarly) {
        launched.watchdog.triggerImmediate('shell-pipe-closed')
      }
      const code = await launched.exited
      return code
    }
    return 2
  } catch (error: unknown) {
    if (error instanceof DesktopLeaseBusyError) {
      process.stderr.write(`${error.message}\n`)
      return 2
    }
    process.stderr.write(`desktop-assist: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  } finally {
    if (launched !== undefined) {
      try { await launched.stop() } catch { /* best-effort teardown before releasing locks */ }
      launched.watchdog.dispose()
    }
    if (leaseSet !== undefined) {
      await leaseSet.release()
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

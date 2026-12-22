/**
 * Plugin-owned `DesktopAssistService` mounted on Cordis `ctx` by `@deepseek-ai/dsh-experimental-desktop-operation`.
 * Owns:
 * - Reserved preset admission guard (`desktop-assist`) registered via `ctx.effect()`.
 * - Live read-only cold history policy registered on `ctx.agentPresets` backed by synchronous
 *   read-only SQLite snapshots (`readAssistActionsSnapshotSync`) with zero DDL/mutation.
 * - Cold read-only history & standalone recovery consumers for Companion (`readColdHistoryOverview`).
 * - Startup & pre-launch `active-teardown.json` reconciliation via real macOS/POSIX OS probes.
 * - Sealed `.app` bundle path derivation, carrier ancestry verification, and fail-closed
 *   refusal when authentic upstream Tauri shell liveness cannot be established (never trusting
 *   caller-supplied paths, arbitrary env, or forged pongs).
 * - Full supervised launch -> 3-phase durable `active-teardown.json` publication -> authentic
 *   `shell_pong` forwarding -> live-owner teardown & cleanup on Stop, hang, or plugin disposal.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/assist-host
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { acquireDesktopLeaseSet } from './lease.ts'
import {
  deriveVerifiedRoute,
  resolveAssistPolicyConfig,
  type DesktopAssistPolicyConfig,
  type VerifiedAssistRoute,
} from './assist-config.ts'
import {
  readAssistActionsSnapshot,
  readAssistActionsSnapshotSync,
  reconcileAssistActionOutcome,
  type AssistActionRecord,
  type CompanionAssistSnapshot,
  type ReconciledActionPresentation,
} from './assist-actions-store.ts'
import {
  createAssistReadOnlyHistoryPolicy,
  DESKTOP_ASSIST_PRESET_ID,
} from './assist-service.ts'
import {
  type AssistSigningVerificationMode,
} from './assist-supervisor.ts'
import {
  activeTeardownPath,
  createRunTokenFile,
  launchTokenPath,
  posixFsTeardownOps,
  publishActiveTeardownRecord,
  reconcileReplacementTeardown,
  teardownLiveAssistRun,
  type ActiveTeardownRecord,
  type ProcessIdentityProbe,
  type TeardownPlatformOps,
  type TeardownResult,
  type TokenHolderProbe,
} from './assist-teardown.ts'
import { lockFilePath, resolveCanonicalAssistAppDataDirectory } from './state-directory.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Plugin-owned Octopus Desktop Assistance host service (default-off). */
    desktopAssist: DesktopAssistService
  }
}

/** Sealed paths derived strictly from the enclosing `<App>.app` bundle root. */
export interface SealedAssistBundlePaths {
  readonly appRoot: string
  readonly tauriExecutablePath: string
  readonly nodePath: string
  readonly helperPath: string
  readonly diagnosticPath: string
  readonly manifestPath: string
  readonly localesDir: string
  readonly supervisorEntry: string
  readonly workerEntry: string
}

/**
 * Derive immutable sealed `.app` bundle paths from the running Node executable path
 * (`<App>.app/Contents/Resources/resources/node`). Returns `undefined` when Node is
 * not running from inside a sealed `.app` bundle.
 * @param execPath - `process.execPath`.
 * @returns sealed bundle paths or `undefined`.
 */
export function deriveSealedAppBundlePaths(execPath: string = process.execPath): SealedAssistBundlePaths | undefined {
  const normalized = resolve(execPath)
  const suffix = '/Contents/Resources/resources/node'
  if (!normalized.endsWith(suffix)) return undefined
  const appRoot = normalized.slice(0, -suffix.length)
  if (appRoot.length === 0 || !appRoot.endsWith('.app')) return undefined
  const harnessPkgLib = join(
    appRoot,
    'Contents/Resources/resources/harness/node_modules/@deepseek-ai/dsh-experimental-desktop-operation/lib',
  )
  return {
    appRoot,
    tauriExecutablePath: join(appRoot, 'Contents/MacOS/dsh-desktop'),
    nodePath: normalized,
    helperPath: join(appRoot, 'Contents/Helpers/octopus-assist-helper'),
    diagnosticPath: join(appRoot, 'Contents/Helpers/octopus-assist-diagnostic-fixture'),
    manifestPath: join(appRoot, 'Contents/Resources/resources/assist/manifest.json'),
    localesDir: join(appRoot, 'Contents/Resources/resources/assist/locales'),
    supervisorEntry: join(harnessPkgLib, 'assist-supervisor.js'),
    workerEntry: join(harnessPkgLib, 'assist-worker.js'),
  }
}

/** Authentic upstream Tauri shell liveness subscription provided ONLY by a verified carrier. */
export interface CarrierShellLivenessChannel {
  /** Verified carrier identifier (never caller-supplied arbitrary text). */
  readonly carrierKind: 'tauri-shell-ipc'
  /** Subscribe to verified upstream shell liveness pongs; returns disposer. */
  onVerifiedShellPong(listener: () => void): () => void
  /** Subscribe to upstream shell pipe closure/hang; returns disposer. */
  onShellClosed(listener: () => void): () => void
}

/** Structured refusal code when assistance launch cannot proceed safely. */
export type AssistLaunchRefusalCode =
  | 'UNSUPPORTED_PLATFORM'
  | 'POLICY_DISABLED'
  | 'UNSEALED_RUNTIME'
  | 'MISSING_APP_DATA'
  | 'CARRIER_ANCESTRY_UNVERIFIED'
  | 'CARRIER_SHELL_LIVENESS_UNAVAILABLE'
  | 'ROUTE_UNAPPROVED'
  | 'PRIOR_RUN_RECONCILIATION_BLOCKED'
  | 'TASK_ALREADY_ACTIVE'
  | 'LAUNCH_FAILED'

/** Request to launch one supervised desktop assistance task through the sealed bundle. */
export interface DesktopAssistLaunchRequest {
  readonly mode: 'guide' | 'edit'
  readonly taskText: string
  readonly targetPid: number
  readonly targetBundleId: string
  readonly targetSigningTeam: string
  readonly targetVersion: string
  readonly appDisplayName: string
  readonly preferTextOnly?: boolean
  readonly locale?: 'en' | 'zh'
  readonly signingMode?: AssistSigningVerificationMode
  readonly expectedTeamId?: string
}

/** Result of inspecting carrier and policy readiness (never prompts or mutates OS state). */
export interface DesktopAssistCarrierReadiness {
  readonly platformSupported: boolean
  readonly policy: DesktopAssistPolicyConfig
  readonly sealedBundleDetected: boolean
  readonly canonicalAppDataDir: string | undefined
  readonly carrierAncestryVerified: boolean
  readonly shellLivenessChannelAttached: boolean
  readonly canLaunchGuide: boolean
  readonly canLaunchEdit: boolean
  readonly blockers: readonly string[]
}

/** Outcome of one {@link DesktopAssistService.launchTask} attempt. */
export type DesktopAssistLaunchOutcome =
  | {
    readonly ok: false
    readonly code: AssistLaunchRefusalCode
    readonly reason: string
  }
  | {
    readonly ok: true
    readonly runId: string
    readonly route: VerifiedAssistRoute
    readonly supervisorPid: number
    readonly stop: () => Promise<TeardownResult>
    readonly exited: Promise<number>
  }

/** Injectable seams for deterministic testing while defaulting to real macOS/POSIX OS probes. */
export interface DesktopAssistHostOps {
  readonly execPath: () => string
  readonly env: () => NodeJS.ProcessEnv
  readonly dshHome: () => string
  readonly platform: () => NodeJS.Platform
  readonly arch: () => string
  readonly teardownOps: TeardownPlatformOps
  readonly verifyCarrierAncestry: (paths: SealedAssistBundlePaths, signingMode: AssistSigningVerificationMode, teamId?: string) => boolean
  readonly shellLivenessChannel?: CarrierShellLivenessChannel
}

function inspectProcessDarwin(pid: number): ProcessIdentityProbe | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  const ps = spawnSync('/bin/ps', ['-o', 'pid=,pgid=,lstart=,comm=', '-p', String(pid)], { encoding: 'utf8' })
  if (ps.status !== 0 || ps.stdout.trim().length === 0) return undefined
  const line = ps.stdout.trim()
  const match = /^(\d+)\s+(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/.exec(line)
  if (match === null) return undefined
  const pgid = Number(match[2])
  const startTime = match[3] ?? ''
  const executablePath = (match[4] ?? '').trim()
  const cs = spawnSync('/usr/bin/codesign', ['--verify', '--strict', executablePath], { encoding: 'utf8' })
  return {
    alive: true,
    pid,
    pgid,
    startTime,
    executablePath,
    codeSignValid: cs.status === 0,
  }
}

/** Build default real macOS/POSIX OS probes for durable teardown and replacement reconciliation. */
export function createDarwinTeardownPlatformOps(sentinelProbe?: () => Promise<boolean>): TeardownPlatformOps {
  return {
    ...posixFsTeardownOps,
    probeProcessGroupAlive(pgid: number): boolean {
      if (!Number.isInteger(pgid) || pgid <= 0) return false
      try {
        process.kill(-pgid, 0)
        return true
      } catch {
        return false
      }
    },
    inspectProcess: inspectProcessDarwin,
    waitpidNoHang(pid: number): 'running' | 'stopped' | 'exited' | 'echild' {
      if (!Number.isInteger(pid) || pid <= 0) return 'echild'
      try {
        process.kill(pid, 0)
        return 'running'
      } catch {
        return 'echild'
      }
    },
    signalProcess(pidOrNegPgid: number, signal: 'SIGSTOP' | 'SIGTERM' | 'SIGKILL'): 'ok' | 'esrch' {
      try {
        process.kill(pidOrNegPgid, signal)
        return 'ok'
      } catch {
        return 'esrch'
      }
    },
    async scanTokenHolders(tokenPath: string): Promise<{
      readonly complete: boolean
      readonly holders: readonly TokenHolderProbe[]
    }> {
      const res = spawnSync('/usr/sbin/lsof', ['-F', 'pg', '--', tokenPath], { encoding: 'utf8' })
      if (res.error !== undefined) {
        return { complete: false, holders: [] }
      }
      if (res.status !== 0 && res.stdout.trim() === '') {
        /* lsof returns exit 1 when zero processes hold the file. */
        return { complete: true, holders: [] }
      }
      const holders: TokenHolderProbe[] = []
      let curPid = 0
      for (const line of res.stdout.split('\n')) {
        if (line.startsWith('p')) {
          curPid = Number(line.slice(1))
          const info = inspectProcessDarwin(curPid)
          if (info !== undefined) {
            holders.push({
              pid: info.pid,
              pgid: info.pgid,
              startTime: info.startTime,
              executablePath: info.executablePath,
              verifiedAssistBinary: info.codeSignValid,
              holdsLeaseFd: true,
            })
          }
        }
      }
      return { complete: true, holders }
    },
    async probeSentinelEof(): Promise<boolean> {
      return sentinelProbe ? sentinelProbe() : true
    },
    async probeFlockFree(lockPath: string): Promise<boolean> {
      try {
        const lease = await acquireDesktopLeaseSet(lockPath, [])
        await lease.release()
        return true
      } catch {
        return false
      }
    },
  }
}

/** Verify that the running process descends from `<App>.app/Contents/MacOS/dsh-desktop` with valid codesign. */
export function verifyDarwinCarrierAncestry(
  paths: SealedAssistBundlePaths,
  signingMode: AssistSigningVerificationMode,
  expectedTeamId?: string,
): boolean {
  let pid = process.ppid
  for (let depth = 0; depth < 8 && pid > 1; depth += 1) {
    const info = inspectProcessDarwin(pid)
    if (info === undefined) break
    if (resolve(info.executablePath) === resolve(paths.tauriExecutablePath)) {
      if (!info.codeSignValid) return false
      if (signingMode === 'public-developer-id' && expectedTeamId) {
        const disp = spawnSync('/usr/bin/codesign', ['--display', '--verbose=4', info.executablePath], { encoding: 'utf8' })
        return disp.status === 0 && disp.stderr.split('\n').includes(`TeamIdentifier=${expectedTeamId}`)
      }
      return true
    }
    const ppidOut = spawnSync('/bin/ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' })
    const nextPid = Number(ppidOut.stdout.trim())
    if (!Number.isInteger(nextPid) || nextPid <= 1 || nextPid === pid) break
    pid = nextPid
  }
  return false
}

/**
 * Plugin-owned Host service coordinating desktop-assist preset reservation, cold read-only
 * history inspection, startup crash reconciliation, carrier verification, and fail-closed
 * supervised launches.
 */
export class DesktopAssistService {
  readonly policy: DesktopAssistPolicyConfig
  private activeRun: {
    readonly runId: string
    readonly stop: () => Promise<TeardownResult>
  } | undefined
  private disposed = false

  constructor(
    policyInput: Partial<DesktopAssistPolicyConfig>,
    private readonly legacyLockPaths: readonly string[],
    private readonly ops: DesktopAssistHostOps,
  ) {
    this.policy = resolveAssistPolicyConfig(policyInput)
  }

  /**
   * Register reserved preset admission guard and live read-only cold history policy on
   * `ctx.agentPresets` with deterministic `ctx.effect()` teardown.
   * Runs even while `guideEnabled: false` and `editEnabled: false` so cold read-only history
   * remains inspectable and `desktop-assist` can never be activated through generic preset routes.
   */
  mountOnContext(ctx: Context): void {
    const dshHome = this.ops.dshHome()
    const dbPath = join(dshHome, 'desktop-assist-actions.sqlite')

    const disposeGuard = ctx.agentPresets.registerReservedPresetGuard(
      DESKTOP_ASSIST_PRESET_ID,
      (operation) => {
        const err = new Error(
          `preset "${DESKTOP_ASSIST_PRESET_ID}" is reserved for sealed desktop assistance and cannot be used through generic ${operation}`,
        )
        err.name = 'ReservedPresetError'
        throw err
      },
    )

    const historyPolicy = createAssistReadOnlyHistoryPolicy((sessionId) => {
      const snap = readAssistActionsSnapshotSync(dbPath, {
        busyTimeoutMs: this.policy.actionBusyTimeoutMs,
        hasAssistSessionTraces: true,
      })
      if (snap.status !== 'ok') return undefined
      return snap.tasks.find(t => t.sessionId === sessionId)
    })
    const disposeHistory = ctx.agentPresets.registerReadOnlyHistoryPolicy(
      DESKTOP_ASSIST_PRESET_ID,
      historyPolicy,
    )

    ctx.effect(() => async () => {
      this.disposed = true
      disposeGuard()
      disposeHistory()
      if (this.activeRun !== undefined) {
        const active = this.activeRun
        this.activeRun = undefined
        try { await active.stop() } catch { /* best-effort teardown on plugin disposal */ }
      }
    }, 'desktop-operation.assist-host')
  }

  /** Read fresh read-only SQLite overview (tasks, actions, standalone recovery candidates) without DDL. */
  async readColdHistoryOverview(options?: {
    readonly hasAssistSessionTraces?: boolean
    readonly existingSessionLogIds?: ReadonlySet<string>
  }): Promise<CompanionAssistSnapshot> {
    const dbPath = join(this.ops.dshHome(), 'desktop-assist-actions.sqlite')
    return readAssistActionsSnapshot(dbPath, {
      busyTimeoutMs: this.policy.actionBusyTimeoutMs,
      hasAssistSessionTraces: options?.hasAssistSessionTraces ?? false,
      ...(options?.existingSessionLogIds === undefined ? {} : { existingSessionLogIds: options.existingSessionLogIds }),
    })
  }

  /** Reconcile one stored action record against durable session log status and teardown confirmation. */
  reconcileActionOutcome(
    action: AssistActionRecord,
    sessionLogResult: 'succeeded' | 'aborted' | 'missing-or-unknown',
    taskTerminated: boolean,
    hasValidatedTargetIdentity?: boolean,
  ): ReconciledActionPresentation {
    return reconcileAssistActionOutcome(action, sessionLogResult, taskTerminated, hasValidatedTargetIdentity)
  }

  /** Reconcile any surviving `active-teardown.json` before permitting a new assistance launch. */
  async reconcilePendingRun(): Promise<TeardownResult> {
    const canonicalAppData = resolveCanonicalAssistAppDataDirectory(this.ops.env())
    if (canonicalAppData === undefined) {
      return {
        confirmed: false,
        removedRecord: false,
        unpublishedQuiescent: false,
        ambiguousHoldersDetected: false,
        signalsSent: [],
        reason: 'OCTOPUS_APP_DATA is unset or non-absolute; cannot reconcile active-teardown.json',
      }
    }
    return reconcileReplacementTeardown(
      activeTeardownPath(canonicalAppData),
      this.policy.replacementReconcileAttemptMs,
      this.ops.teardownOps,
    )
  }

  /** Non-prompting inspection of platform, sealed bundle, carrier ancestry, shell liveness, and policy. */
  inspectCarrierReadiness(
    signingMode: AssistSigningVerificationMode = 'internal-adhoc',
    expectedTeamId?: string,
  ): DesktopAssistCarrierReadiness {
    const platformSupported = this.ops.platform() === 'darwin' && this.ops.arch() === 'arm64'
    const sealed = deriveSealedAppBundlePaths(this.ops.execPath())
    const canonicalAppDataDir = resolveCanonicalAssistAppDataDirectory(this.ops.env())
    const blockers: string[] = []

    if (!platformSupported) {
      blockers.push(`Unsupported platform/arch (${this.ops.platform()}-${this.ops.arch()}); P0 targets darwin-arm64`)
    }
    if (sealed === undefined) {
      blockers.push('Runtime is not executing from a sealed <App>.app/Contents/Resources/resources/node bundle')
    }
    if (canonicalAppDataDir === undefined) {
      blockers.push('OCTOPUS_APP_DATA is missing or non-absolute')
    }
    const carrierAncestryVerified = sealed !== undefined
      && this.ops.verifyCarrierAncestry(sealed, signingMode, expectedTeamId)
    if (sealed !== undefined && !carrierAncestryVerified) {
      blockers.push('Process ancestry is not verified against signed <App>.app/Contents/MacOS/dsh-desktop')
    }
    const shellLivenessChannelAttached = this.ops.shellLivenessChannel !== undefined
    if (!shellLivenessChannelAttached) {
      blockers.push(
        'No authenticated upstream Tauri shell liveness channel is attached (official shell/Companion does not expose a verified shell_pong channel yet; refusing to forge pongs)',
      )
    }

    const infraReady = platformSupported
      && sealed !== undefined
      && canonicalAppDataDir !== undefined
      && carrierAncestryVerified
      && shellLivenessChannelAttached
    return {
      platformSupported,
      policy: this.policy,
      sealedBundleDetected: sealed !== undefined,
      canonicalAppDataDir,
      carrierAncestryVerified,
      shellLivenessChannelAttached,
      canLaunchGuide: infraReady && this.policy.guideEnabled,
      canLaunchEdit: infraReady && this.policy.editEnabled,
      blockers,
    }
  }

  /**
   * Attempt one supervised assistance launch using strictly sealed bundle paths, canonical+legacy
   * lock ownership, 3-phase `active-teardown.json` publication, and authentic upstream shell pongs.
   * Fails closed on any missing policy enablement, unsealed runtime, unverified carrier ancestry,
   * missing authentic shell liveness channel, unapproved route, or unreconciled prior run.
   */
  async launchTask(request: DesktopAssistLaunchRequest): Promise<DesktopAssistLaunchOutcome> {
    if (this.disposed) {
      return { ok: false, code: 'LAUNCH_FAILED', reason: 'DesktopAssistService has been disposed' }
    }
    if (this.ops.platform() !== 'darwin' || this.ops.arch() !== 'arm64') {
      return {
        ok: false,
        code: 'UNSUPPORTED_PLATFORM',
        reason: `Octopus Desktop Assistance P0 targets darwin-arm64 (got ${this.ops.platform()}-${this.ops.arch()})`,
      }
    }
    if (request.mode === 'guide' && !this.policy.guideEnabled) {
      return { ok: false, code: 'POLICY_DISABLED', reason: 'Guide me assistance mode is disabled by default-off sealed policy' }
    }
    if (request.mode === 'edit' && !this.policy.editEnabled) {
      return { ok: false, code: 'POLICY_DISABLED', reason: 'Do it for me assistance mode is disabled by default-off sealed policy' }
    }
    if (this.activeRun !== undefined) {
      return { ok: false, code: 'TASK_ALREADY_ACTIVE', reason: `Assistance run '${this.activeRun.runId}' is already active` }
    }

    const sealed = deriveSealedAppBundlePaths(this.ops.execPath())
    if (sealed === undefined || !existsSync(sealed.helperPath) || !existsSync(sealed.supervisorEntry) || !existsSync(sealed.workerEntry)) {
      return {
        ok: false,
        code: 'UNSEALED_RUNTIME',
        reason: 'Refusing launch: sealed <App>.app helper, supervisor, or worker closure is absent',
      }
    }

    const canonicalAppDataDir = resolveCanonicalAssistAppDataDirectory(this.ops.env())
    if (canonicalAppDataDir === undefined) {
      return {
        ok: false,
        code: 'MISSING_APP_DATA',
        reason: 'Refusing launch: OCTOPUS_APP_DATA must be an absolute directory path',
      }
    }

    const signingMode: AssistSigningVerificationMode = request.signingMode ?? 'internal-adhoc'
    if (!this.ops.verifyCarrierAncestry(sealed, signingMode, request.expectedTeamId)) {
      return {
        ok: false,
        code: 'CARRIER_ANCESTRY_UNVERIFIED',
        reason: 'Refusing launch: calling process does not descend from signed <App>.app/Contents/MacOS/dsh-desktop',
      }
    }

    const shellChannel = this.ops.shellLivenessChannel
    if (shellChannel === undefined) {
      return {
        ok: false,
        code: 'CARRIER_SHELL_LIVENESS_UNAVAILABLE',
        reason: 'Refusing launch fail-closed: no authentic upstream Tauri shell liveness channel is available; forging shell_pong is forbidden',
      }
    }

    let verifiedRoute: VerifiedAssistRoute
    let effectiveImageAssist: boolean
    try {
      const derived = deriveVerifiedRoute(this.policy, {
        ...(request.preferTextOnly === undefined ? {} : { preferTextOnly: request.preferTextOnly }),
      })
      verifiedRoute = derived.route
      effectiveImageAssist = derived.effectiveImageAssist
    } catch (error: unknown) {
      return {
        ok: false,
        code: 'ROUTE_UNAPPROVED',
        reason: error instanceof Error ? error.message : String(error),
      }
    }

    /* Reconcile any surviving active-teardown.json BEFORE creating a new run! */
    const prior = await this.reconcilePendingRun()
    if (!prior.confirmed) {
      return {
        ok: false,
        code: 'PRIOR_RUN_RECONCILIATION_BLOCKED',
        reason: `Refusing launch until prior run teardown confirms: ${prior.reason}`,
      }
    }

    const runId = `assist_${randomUUID()}`
    const recordPath = activeTeardownPath(canonicalAppDataDir)
    const tokenPath = launchTokenPath(canonicalAppDataDir, runId)
    const canonicalLockPath = lockFilePath(canonicalAppDataDir)
    const tokenHandle = await createRunTokenFile(tokenPath)

    const pendingRecord: ActiveTeardownRecord = {
      schemaVersion: 1,
      runId,
      phase: 'pending-spawn',
      createdAtMs: Date.now(),
      canonicalLockPath,
      legacyLockPaths: [...this.legacyLockPaths],
      tokenPath,
      tokenDev: tokenHandle.dev,
      tokenInode: tokenHandle.ino,
    }

    try {
      await publishActiveTeardownRecord(recordPath, pendingRecord, this.ops.teardownOps)
    } catch (error: unknown) {
      await tokenHandle.close()
      return {
        ok: false,
        code: 'LAUNCH_FAILED',
        reason: `Failed to publish pending-spawn active-teardown.json: ${error instanceof Error ? error.message : String(error)}`,
      }
    }

    /* Spawn sealed assist-supervisor.js with minimal sanitized env and inherited control pipe (fd 3) + token fd (fd 4). */
    const childEnv: NodeJS.ProcessEnv = {
      OCTOPUS_APP_DATA: canonicalAppDataDir,
      DSH_HOME: this.ops.dshHome(),
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    }
    let child: ChildProcess
    try {
      child = spawn(
        sealed.nodePath,
        [sealed.supervisorEntry, '--supervised-control-fd', '3', '--token-fd', '4'],
        {
          stdio: ['ignore', 'pipe', 'pipe', 'pipe', tokenHandle.fd],
          env: childEnv,
        },
      )
    } catch (error: unknown) {
      await tokenHandle.close()
      await this.reconcilePendingRun()
      return {
        ok: false,
        code: 'LAUNCH_FAILED',
        reason: `Failed to spawn sealed assist-supervisor.js: ${error instanceof Error ? error.message : String(error)}`,
      }
    }

    const supervisorPid = child.pid ?? 0
    const supProbe = this.ops.teardownOps.inspectProcess(supervisorPid)
    const spawnedRecord: ActiveTeardownRecord = {
      ...pendingRecord,
      phase: 'supervisor-spawned',
      supervisorPid,
      supervisorPgid: supProbe?.pgid ?? supervisorPid,
      supervisorStartTime: supProbe?.startTime ?? String(Date.now()),
      supervisorPath: supProbe?.executablePath ?? sealed.nodePath,
    }
    await publishActiveTeardownRecord(recordPath, spawnedRecord, this.ops.teardownOps)

    const controlStream = child.stdio[3]
    const sendControl = (payload: Record<string, unknown>): void => {
      if (controlStream && 'write' in controlStream && !controlStream.destroyed) {
        controlStream.write(`${JSON.stringify(payload)}\n`)
      }
    }

    const helperConfig = {
      signingMode,
      ...(request.expectedTeamId === undefined ? {} : { expectedTeamId: request.expectedTeamId }),
      nodePath: sealed.nodePath,
      workerEntry: sealed.workerEntry,
      manifestPath: sealed.manifestPath,
      localesDir: sealed.localesDir,
      locale: request.locale ?? 'zh',
      canonicalLockPath,
      leaseFd: 3,
      confirmationTimeoutMs: this.policy.confirmationTimeoutMs,
      handshakeTimeoutMs: this.policy.helperHandshakeTimeoutMs,
      heartbeatMs: this.policy.helperHeartbeatMs,
      heartbeatMissLimit: this.policy.helperHeartbeatMissLimit,
      shutdownGraceMs: this.policy.helperShutdownGraceMs,
      axMessagingTimeoutMs: this.policy.axMessagingTimeoutMs,
      readbackTimeoutMs: this.policy.readbackTimeoutMs,
      inputQuietMs: this.policy.inputQuietMs,
      maxObservationNodes: this.policy.maxObservationNodes,
      targetPid: request.targetPid,
      targetBundleId: request.targetBundleId,
      targetSigningTeam: request.targetSigningTeam,
      targetVersion: request.targetVersion,
      mode: request.mode,
      taskText: request.taskText,
      appName: request.appDisplayName,
      imagePolicy: effectiveImageAssist ? 'masked' : 'text-only',
      providerId: verifiedRoute.providerId,
      modelId: verifiedRoute.modelId,
      endpointUrl: verifiedRoute.canonicalEndpointUrl,
      adapterId: verifiedRoute.adapterId,
      credentialRef: verifiedRoute.credentialRef,
      routeDigest: verifiedRoute.routeDigest,
      isLoopbackHttp: verifiedRoute.isLoopbackHttp,
    }

    sendControl({
      type: 'launch',
      helperPath: sealed.helperPath,
      helperArgs: ['--serve', '-'],
      helperConfig,
      signingMode,
      ...(request.expectedTeamId === undefined ? {} : { expectedTeamId: request.expectedTeamId }),
      canonicalAppDataDir,
      legacyLockPaths: [...this.legacyLockPaths],
      policy: this.policy,
    })

    /* Forward ONLY authentic upstream shell pongs from the verified carrier channel! */
    const disposePong = shellChannel.onVerifiedShellPong(() => {
      sendControl({ type: 'shell_pong' })
    })
    const disposeClosed = shellChannel.onShellClosed(() => {
      sendControl({ type: 'stop' })
      if (controlStream && 'end' in controlStream) controlStream.end()
    })

    const exited = new Promise<number>((resolveExit) => {
      child.once('error', () => resolveExit(1))
      child.once('exit', code => resolveExit(code ?? 1))
    })

    let teardownPromise: Promise<TeardownResult> | undefined
    const stop = async (): Promise<TeardownResult> => {
      if (teardownPromise !== undefined) return teardownPromise
      teardownPromise = (async () => {
        disposePong()
        disposeClosed()
        sendControl({ type: 'stop' })
        if (controlStream && 'end' in controlStream) controlStream.end()
        await tokenHandle.close()
        const combinedBudgetMs = (this.policy.helperHeartbeatMs * this.policy.helperHeartbeatMissLimit)
          + this.policy.helperShutdownGraceMs
        const result = await teardownLiveAssistRun(
          recordPath,
          spawnedRecord,
          {
            deadlineMs: this.ops.teardownOps.nowMs() + combinedBudgetMs,
            shutdownGraceMs: this.policy.helperShutdownGraceMs,
          },
          this.ops.teardownOps,
        )
        if (this.activeRun?.runId === runId) {
          this.activeRun = undefined
        }
        return result
      })()
      return teardownPromise
    }

    this.activeRun = { runId, stop }
    void exited.then(() => {
      void stop()
    })

    return {
      ok: true,
      runId,
      route: verifiedRoute,
      supervisorPid,
      stop,
      exited,
    }
  }
}

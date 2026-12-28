/**
 * Plugin-owned `DesktopAssistService` mounted on Cordis `ctx` by `@deepseek-ai/dsh-experimental-desktop-operation`.
 * Owns:
 * - Sealed policy ceiling enforcement (`loadSealedAssistPolicy` + `intersectAssistPolicyWithSealedCeiling`) so
 *   writable user profiles can never widen default-off modes, allowlists, or model routes.
 * - Reserved preset admission guard (`desktop-assist`) registered via `ctx.effect()`.
 * - Live read-only cold history policy registered on `ctx.agentPresets` with non-blocking per-operation
 *   asynchronous snapshot indexing (`prepareOperation`) plus zero-DDL synchronous fallback.
 * - Automatic bounded startup `active-teardown.json` reconciliation via real macOS/POSIX OS probes.
 * - Sealed `.app` bundle path derivation, carrier ancestry verification, and direct bounded AXUIElement
 *   ancestor liveness probing (`--probe-ancestor-ax-liveness`), failing closed whenever genuine OS/shell
 *   liveness cannot be established (never forging `shell_pong`).
 * - Host-owned canonical+legacy `flock` lease set, real Unix socketpair sentinel (`sentinelReadFd`/`sentinelWriteFd`),
 *   exclusive token file (`tokenFd`), `--setpgid-exec` isolated supervisor PGID (no `detached`/`setsid`),
 *   3-phase durable `active-teardown.json` publication (`pending-spawn` -> `supervisor-spawned` -> `helper-published`),
 *   duplex verified handshake acknowledgment before returning launch success, and cancellable/joined disposal.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/assist-host
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { accessSync, constants as fsConstants, existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { mkdir, open, readdir, readFile, unlink } from 'node:fs/promises'
import { connect, createServer, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION, SessionId, type SessionHeader } from '@deepseek-ai/dsh-session'
import { acquireDesktopLeaseSet, type DesktopLeaseSet } from './lease.ts'
import {
  deriveVerifiedRoute,
  intersectAssistPolicyWithSealedCeiling,
  loadSealedAssistPolicy,
  type DesktopAssistPolicyConfig,
  type VerifiedAssistRoute,
} from './assist-config.ts'
import {
  AssistActionsWriter,
  readAssistActionsSnapshot,
  readAssistActionsSnapshotNonBlocking,
  readAssistActionsSnapshotSync,
  reconcileAssistActionOutcome,
  type AssistActionRecord,
  type AssistTaskRecord,
  type CompanionAssistSnapshot,
  type ReconciledActionPresentation,
} from './assist-actions-store.ts'
import {
  canonicalizeDocumentScopeIdentity,
  createAssistReadOnlyHistoryPolicy,
  DESKTOP_ASSIST_PRESET_ID,
} from './assist-service.ts'
import {
  type AssistSigningVerificationMode,
} from './assist-supervisor.ts'
import {
  activeTeardownPath,
  appendAssistRunLog,
  createRunTokenFile,
  launchTokenPath,
  listPendingTeardownConfirmations,
  posixFsTeardownOps,
  publishActiveTeardownRecord,
  publishPendingTeardownConfirmation,
  readActiveTeardownRecord,
  readPendingTeardownConfirmation,
  reconcileReplacementTeardown,
  removePendingTeardownConfirmation,
  teardownLiveAssistRun,
  type ActiveTeardownRecord,
  type ProcessIdentityProbe,
  type TeardownPlatformOps,
  type TeardownResult,
  type TokenHolderProbe,
} from './assist-teardown.ts'
import type {
  DesktopAssistActiveRunView,
  DesktopAssistCompletedRunView,
  DesktopAssistPermissionState,
  DesktopAssistPrepareQuickAppResult,
  DesktopAssistPrivacyPane,
  DesktopAssistPttShortcut,
  DesktopAssistQuickAppTarget,
  DesktopAssistResponsibleBuildInfo,
  DesktopAssistRunningAppCandidate,
  DesktopAssistSetupSnapshot,
  DesktopAssistSimpleActionResult,
  DesktopAssistStartTaskInput,
  DesktopAssistStartTaskResult,
  DesktopAssistTranscribeAudioInput,
  DesktopAssistTranscribeAudioResult,
  DesktopAssistVoiceStatus,
  DesktopAssistWindowCandidate,
} from './assist-remote-types.ts'
import {
  DesktopAssistVoiceController,
  type ScopedSenseVoiceWorkerLike,
} from './assist-voice-host.ts'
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
  readonly carrierKind: 'tauri-shell-ipc' | 'tauri-ax-probe'
  /** Subscribe to verified upstream shell liveness pongs; returns disposer. */
  onVerifiedShellPong(listener: () => void): () => void
  /** Subscribe to upstream shell pipe closure/hang; returns disposer. */
  onShellClosed(listener: () => void): () => void
  /** Optional disposal hook for background probe timers. */
  dispose?(): void
}

/** Structured refusal code when assistance launch cannot proceed safely. */
export type AssistLaunchRefusalCode =
  | 'UNSUPPORTED_PLATFORM'
  | 'POLICY_DISABLED'
  | 'UNSEALED_RUNTIME'
  | 'MISSING_APP_DATA'
  | 'CARRIER_ANCESTRY_UNVERIFIED'
  | 'CARRIER_SHELL_LIVENESS_UNAVAILABLE'
  | 'INVALID_DOCUMENT_SCOPE'
  | 'ROUTE_UNAPPROVED'
  | 'PRIOR_RUN_RECONCILIATION_BLOCKED'
  | 'TASK_ALREADY_ACTIVE'
  | 'LAUNCH_FAILED'

/** Native control bar or observer transition action emitted by the signed helper. */
export type DesktopAssistControlAction = 'next' | 'takeover' | 'resume' | 'stop' | 'observer_pause' | 'barge_in_pause'

/** Top-level correlation envelope stamped by the owning Host launch onto opt-in qualification telemetry. */
export interface DesktopAssistTelemetryEnvelope {
  readonly runId: string
  readonly identityBound: boolean
  readonly sessionId?: string
  readonly controlGeneration: number
  readonly helperPid: number
  readonly workerPid?: number
  readonly monotonicNs: string
}

/** Valid shell-liveness watchdog telemetry milestones emitted under opt-in qualification telemetry. */
export type DesktopAssistShellLivenessKind =
  | 'downstream_heartbeat'
  | 'shell_stall_detected'
  | 'watchdog_revoked'
  | 'watchdog_terminated'

/** Typed progress, native control, refusal, opt-in telemetry, or terminal event relayed from the sealed helper and worker. */
export type DesktopAssistHostEvent =
  | { readonly type: 'native_start_confirmed'; readonly monotonicNs: string; readonly revocationSeq: number }
  | {
    readonly type: 'control_event'
    readonly action: DesktopAssistControlAction
    readonly monotonicNs: string
    readonly revocationSeq: number
  }
  | (DesktopAssistTelemetryEnvelope & {
    readonly type: 'observation_sanitized'
    readonly titlesSuppressed: boolean
    readonly maskedCropEmitted: boolean
    readonly ambiguousTitleRefusal: boolean
  })
  | (DesktopAssistTelemetryEnvelope & {
    readonly type: 'observer_status'
    readonly observerDisabled: boolean
    readonly observerDegradedOrStopped: boolean
    readonly editBlocked: boolean
  })
  | (DesktopAssistTelemetryEnvelope & {
    readonly type: 'shell_liveness_telemetry'
    readonly kind: DesktopAssistShellLivenessKind
    readonly pipeRemainedOpen?: boolean
    readonly foregroundPingOnly?: boolean
    readonly survivingTokenHolderCount?: number
    readonly flockFreeAfterTeardown?: boolean
    readonly replacementReconcileConfirmed?: boolean
  })
  | { readonly type: 'step_guidance'; readonly label: string; readonly instruction: string }
  | {
    readonly type: 'edit_outcome'
    readonly ok: boolean
    readonly outcome?: string
    readonly outcomeCode?: number
    readonly controlIdentifier: string
    readonly detail: string
  }
  | {
    readonly type: 'ui_action_outcome'
    readonly ok: boolean
    readonly action?: string
    readonly outcome?: string
    readonly outcomeCode?: number
    readonly controlIdentifier: string
    readonly detail: string
  }
  | {
    readonly type: 'turn_completed'
    readonly sessionId: string
    readonly turnSeq: number
    readonly outcome: string
    readonly verifiedEdits: number
    readonly verifiedActions: number
    readonly summary: string
  }
  | {
    readonly type: 'worker_result'
    readonly sessionId: string
    readonly outcome: string
    readonly verifiedEdits: number
    readonly summary: string
    readonly error?: string
  }

/** Request to launch one supervised desktop assistance task through the sealed bundle. */
export interface DesktopAssistLaunchRequest {
  readonly mode: 'guide' | 'edit'
  readonly taskText: string
  readonly targetPid: number
  readonly targetBundleId: string
  readonly targetSigningTeam: string
  readonly targetVersion: string
  readonly appDisplayName: string
  readonly allowedDocuments?: readonly string[]
  readonly preferTextOnly?: boolean
  readonly locale?: 'en' | 'zh'
  readonly pttShortcut?: DesktopAssistPttShortcut
  readonly signingMode?: AssistSigningVerificationMode
  readonly expectedTeamId?: string
  /**
   * Opt-in internal qualification telemetry flag (default `false`). Active ONLY when combined with
   * a verified sealed `internal-adhoc` bundle and valid fixture target; completely inert on public
   * or unverified profiles and never grants any capability.
   */
  readonly internalQualificationTelemetry?: boolean
  readonly onEvent?: (event: DesktopAssistHostEvent) => void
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

/** Result of the worker READY + secret + launch-ticket handshake. */
export interface DesktopAssistHandshakeResult {
  readonly ok: boolean
  readonly workerPid?: number
  readonly sessionId?: string
  readonly code?: string
  readonly error?: string
}

/** Typed terminal outcome relayed from the worker before shutdown. */
export interface DesktopAssistTerminalResult {
  readonly sessionId?: string
  readonly outcome: string
  readonly verifiedEdits: number
  readonly summary: string
  readonly error?: string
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
    readonly helperPid: number
    readonly helperPgid: number
    readonly handshakeReady: Promise<DesktopAssistHandshakeResult>
    readonly result: Promise<DesktopAssistTerminalResult | undefined>
    readonly stop: () => Promise<TeardownResult>
    readonly exited: Promise<number>
  }

/** Request to read reconciled desktop assistance actions for one session or orphaned unresolved rows. */
export type DesktopAssistRecoveryActionsRequest =
  | { readonly kind: 'session'; readonly sessionId: SessionId }
  | { readonly kind: 'orphaned' }

/** Client-localizable reconciled outcome classification for one desktop assistance action. */
export type DesktopAssistRecoveryActionOutcome =
  | 'verified'
  | 'verified-cancelled'
  | 'verified-unavailable'
  | 'not-submitted'
  | 'requires-user-click'
  | 'rejected'
  | 'unresolved'

/** Sanitized read-only summary for one reconciled desktop assistance action (zero raw values, paths, or target identity). */
export interface DesktopAssistRecoveryActionSummary {
  readonly sessionId: SessionId
  readonly actionId: string
  readonly fieldLabel: string
  readonly outcome: DesktopAssistRecoveryActionOutcome
  readonly recoveryEligible: boolean
}

/** Result of {@link DesktopAssistService.readRecoveryActions}. */
export type DesktopAssistRecoveryActionsResult =
  | { readonly status: 'unavailable' }
  | { readonly status: 'ok'; readonly actions: readonly DesktopAssistRecoveryActionSummary[] }

/** Request to execute one local post-termination recovery field check (target identity comes solely from SQLite). */
export interface DesktopAssistRecoveryCheckRequest {
  readonly sessionId: SessionId
  readonly actionId: string
}

/** Sanitized outcome of {@link DesktopAssistService.runRecoveryCheck} describing only current field emptiness. */
export type DesktopAssistRecoveryCheckResult =
  | { readonly status: 'checked'; readonly empty: boolean }
  | { readonly status: 'cancelled' | 'manual-inspection' | 'unavailable' }

/** Outcome returned by the bounded local recovery helper subprocess runner. */
export interface RecoveryHelperRunResult {
  readonly exitCode: number
  readonly stdout: string
  readonly exited?: boolean
  readonly overflow?: boolean
  readonly lateExit?: Promise<void>
  readonly retryKill?: () => void
}

/** Minimal structural child handle used by {@link createDarwinAxCarrierLivenessChannel} probes. */
export interface LivenessProbeChildHandle {
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
  readonly stdout: { on(event: 'data', listener: (chunk: Buffer) => void): unknown } | null
  kill(signal?: NodeJS.Signals | number): boolean
  once(event: 'exit', listener: (code: number | null) => void): unknown
  once(event: 'error', listener: (err: Error) => void): unknown
}

/** Minimal structural child handle used by {@link runRecoveryHelperProcess}. */
export interface RecoveryHelperChildHandle {
  readonly pid?: number | undefined
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
  readonly stdout: {
    readonly readableEnded?: boolean
    on(event: 'data', listener: (chunk: Buffer | string) => void): unknown
    on(event: 'error', listener: (err: Error) => void): unknown
    once(event: 'end' | 'close', listener: () => void): unknown
    destroy(): unknown
  } | null
  readonly stderr: {
    on(event: 'data', listener: () => void): unknown
    on(event: 'error', listener: (err: Error) => void): unknown
  } | null
  kill(signal?: NodeJS.Signals | number): boolean
  on(event: 'error', listener: (err: Error) => void): unknown
  once(event: 'spawn', listener: () => void): unknown
  once(event: 'exit' | 'close', listener: (code: number | null) => void): unknown
}

/** Injectable OS/stdio seams for controlled unit testing of {@link createDarwinAxCarrierLivenessChannel}. */
export interface DarwinAxLivenessDeps {
  readonly findAncestor?: () => { readonly pid: number; readonly startTime: string } | undefined
  readonly helperExists?: (path: string) => boolean
  readonly runInitialProbe?: (
    helperPath: string,
    args: readonly string[],
    timeoutMs: number,
  ) => { readonly status: number | null; readonly stdout: string }
  readonly spawnProbe?: (helperPath: string, args: readonly string[]) => LivenessProbeChildHandle
  readonly inspectAncestor?: (pid: number) => ProcessIdentityProbe | undefined
  readonly stdin?: {
    once(event: 'end' | 'close', listener: () => void): unknown
    off(event: 'end' | 'close', listener: () => void): unknown
  }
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
  readonly resolveAxCarrierLiveness?: (
    paths: SealedAssistBundlePaths,
    signingMode: AssistSigningVerificationMode,
    expectedTeamId: string | undefined,
    heartbeatMs: number,
  ) => CarrierShellLivenessChannel | undefined
  /** Optional seam for unit-testing recovery helper invocation without launching GUI windows. */
  readonly runRecoveryHelper?: (
    paths: SealedAssistBundlePaths,
    args: readonly string[],
    leaseFds: readonly number[],
    timeoutMs: number,
    signal?: AbortSignal,
  ) => Promise<RecoveryHelperRunResult>
  /** Optional seam for non-prompting helper `--probe` / `--highlight-window` CLI calls in tests. */
  readonly runHelperCli?: (
    helperPath: string,
    args: readonly string[],
    timeoutMs: number,
  ) => { readonly status: number | null; readonly stdout: string; readonly stderr?: string }
  /** Optional seam for async `--request-microphone` helper invocation in tests. */
  readonly requestMicrophoneCli?: (
    helperPath: string,
    timeoutMs: number,
  ) => Promise<{ readonly status: number | null; readonly stdout: string }>
  /** Optional seam for inspecting responsible `.app` signing metadata (`CDHash` / signing mode). */
  readonly inspectResponsibleBuild?: (paths: SealedAssistBundlePaths) => DesktopAssistResponsibleBuildInfo
  /** Optional seam for resolving running target app version and signing team. */
  readonly inspectTargetApp?: (pid: number, bundleId: string) => { readonly signingTeam: string; readonly version: string }
  /** Optional seam for invoking `/usr/bin/open` in tests. */
  readonly runOpenCommand?: (args: readonly string[]) => { readonly status: number | null; readonly stderr?: string }
  /** Optional seam overriding the draft directory created by `prepareQuickApp('textedit-new')`. */
  readonly draftDir?: () => string
  /** Optional seam overriding polling sleep duration inside `prepareQuickApp`. */
  readonly sleepMs?: (ms: number) => Promise<void>
  /** Optional seam creating a plugin-scoped SenseVoice worker in tests. */
  readonly createScopedVoiceWorker?: (ctx: Context, dataRoot: string) => ScopedSenseVoiceWorkerLike
  /** Test-only immutable sealed policy ceiling override (production `index.ts` NEVER sets this). */
  readonly sealedPolicy?: DesktopAssistPolicyConfig
}

function queryHostPgid(): number {
  if (process.platform === 'win32') return process.pid
  try {
    const out = spawnSync('/bin/ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8', timeout: 1_000 })
    if (out.error !== undefined || typeof out.stdout !== 'string') return process.pid
    const parsed = Number(out.stdout.trim())
    return Number.isInteger(parsed) && parsed > 0 ? parsed : process.pid
  } catch {
    return process.pid
  }
}

const MIN_BOUNDED_SUBPROCESS_BUDGET_MS = 50
const DEFAULT_SUBPROCESS_TIMEOUT_MS = 1_000

function computeBoundedTimeoutMs(
  deadlineMs: number | undefined,
  fallbackMs: number,
): number | undefined {
  const capMs = Math.max(MIN_BOUNDED_SUBPROCESS_BUDGET_MS, fallbackMs)
  if (deadlineMs === undefined) return capMs
  const remaining = Math.trunc(deadlineMs - performance.now())
  if (remaining < MIN_BOUNDED_SUBPROCESS_BUDGET_MS) return undefined
  return Math.min(capMs, remaining)
}

function normalizeLsofDevice(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  if (/^0x[0-9a-f]+$/i.test(trimmed) || /^\d+$/.test(trimmed)) {
    return BigInt(trimmed).toString(10)
  }
  return undefined
}

/**
 * Canonicalize a filesystem path for cross-probe equality checks on macOS by resolving the
 * deepest existing prefix through `realpathSync` so symlink aliases such as `/var` and
 * `/private/var` compare equal even when trailing child segments do not exist on disk.
 * @param inputPath - lexical or OS-probed filesystem path.
 * @param realpathFn - injectable `realpathSync` function for deterministic testing.
 * @returns canonicalized absolute path string.
 */
export function canonicalizeComparableDarwinPath(
  inputPath: string,
  realpathFn: (path: string) => string = realpathSync,
): string {
  let current = resolve(inputPath)
  const trailing: string[] = []
  for (;;) {
    try {
      const resolvedBase = realpathFn(current)
      return trailing.length === 0 ? resolvedBase : join(resolvedBase, ...trailing.reverse())
    } catch (_missingOrInaccessible: unknown) {
      /* Walk upward until an existing directory prefix resolves, or fall back at filesystem root. */
      const parent = dirname(current)
      if (parent === current) {
        return resolve(inputPath)
      }
      trailing.push(basename(current))
      current = parent
    }
  }
}

function inspectProcessDarwin(
  pid: number,
  options?: {
    readonly canonicalLockPath?: string
    readonly tokenDev?: string
    readonly tokenInode?: string
    readonly lsofTimeoutMs?: number
    readonly deadlineMs?: number
  },
): ProcessIdentityProbe | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  const fallbackMs = options?.lsofTimeoutMs ?? DEFAULT_SUBPROCESS_TIMEOUT_MS
  const psTimeout = computeBoundedTimeoutMs(options?.deadlineMs, fallbackMs)
  if (psTimeout === undefined) return undefined
  const ps = spawnSync('/bin/ps', ['-ww', '-o', 'pid=,pgid=,lstart=,comm=', '-p', String(pid)], {
    encoding: 'utf8',
    timeout: psTimeout,
  })
  if (options?.deadlineMs !== undefined && performance.now() > options.deadlineMs) return undefined
  if (ps.error !== undefined || ps.status !== 0 || typeof ps.stdout !== 'string') return undefined
  const line = ps.stdout.trim()
  if (line.length === 0) return undefined
  const match = /^(\d+)\s+(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/.exec(line)
  if (match === null) return undefined
  const reportedPid = Number(match[1])
  const pgid = Number(match[2])
  const startTime = match[3]
  const executablePath = match[4]?.trim()
  if (reportedPid !== pid || !Number.isInteger(pgid) || pgid <= 0 || startTime === undefined || executablePath === undefined) {
    return undefined
  }
  const csTimeout = computeBoundedTimeoutMs(options?.deadlineMs, fallbackMs)
  if (csTimeout === undefined) return undefined
  const cs = spawnSync('/usr/bin/codesign', ['--verify', '--strict', '--ignore-resources', executablePath], {
    encoding: 'utf8',
    timeout: csTimeout,
  })
  if (options?.deadlineMs !== undefined && performance.now() > options.deadlineMs) return undefined
  let holdsLeaseFd: boolean | undefined
  let holdsTokenFd: boolean | undefined
  if (options?.canonicalLockPath !== undefined || options?.tokenInode !== undefined) {
    const fdCheck = inspectPidOpenDescriptorsDarwin(
      pid,
      options.canonicalLockPath,
      options.tokenDev,
      options.tokenInode,
      options.lsofTimeoutMs,
    )
    if (options.canonicalLockPath !== undefined) holdsLeaseFd = fdCheck.ok && fdCheck.holdsLeaseFd
    if (options.tokenInode !== undefined) holdsTokenFd = fdCheck.ok && fdCheck.holdsTokenFd
  }
  return {
    alive: true,
    pid,
    pgid,
    startTime,
    executablePath,
    codeSignValid: cs.error === undefined && cs.status === 0,
    ...(holdsLeaseFd === undefined ? {} : { holdsLeaseFd }),
    ...(holdsTokenFd === undefined ? {} : { holdsTokenFd }),
  }
}

function inspectPidOpenDescriptorsDarwin(
  pid: number,
  canonicalLockPath?: string,
  tokenDev?: string,
  tokenInode?: string,
  timeoutMs = 1_000,
): { readonly ok: boolean; readonly holdsLeaseFd: boolean; readonly holdsTokenFd: boolean } {
  let lockDev: string | undefined
  let lockIno: string | undefined
  if (canonicalLockPath !== undefined && existsSync(canonicalLockPath)) {
    const st = spawnSync('/usr/bin/stat', ['-f', '%d %i', canonicalLockPath], { encoding: 'utf8', timeout: Math.max(50, timeoutMs) })
    if (st.status === 0 && st.stdout.trim().length > 0) {
      const parts = st.stdout.trim().split(/\s+/)
      if (parts.length === 2 && parts[0] !== undefined && parts[1] !== undefined) {
        lockDev = normalizeLsofDevice(parts[0])
        lockIno = parts[1].trim()
      }
    }
  }
  const lsof = spawnSync('/usr/sbin/lsof', ['-n', '-P', '-l', '-F', 'fDni', '-p', String(pid)], {
    encoding: 'utf8',
    timeout: Math.max(50, timeoutMs),
    maxBuffer: 4 * 1024 * 1024,
  })
  if (lsof.error !== undefined || lsof.status !== 0 || lsofStderrHasFatalError(lsof.stderr)) {
    return { ok: false, holdsLeaseFd: false, holdsTokenFd: false }
  }
  const parsed = parseLsofDescriptorOutput(lsof.stdout, lockDev, lockIno, tokenDev, tokenInode)
  if (parsed.inconclusive) {
    return { ok: false, holdsLeaseFd: false, holdsTokenFd: false }
  }
  return { ok: true, holdsLeaseFd: parsed.holdsLeaseFd, holdsTokenFd: parsed.holdsTokenFd }
}

/**
 * Parse `lsof -F fDni` descriptor lines for one PID, requiring exact `(device, inode)` matches
 * for both the canonical desktop lease file (never falling back to filename matching) and the
 * per-run token file. Marks `inconclusive` whenever an inode-matched entry has a missing or
 * malformed device field.
 * @param stdout - raw `lsof -F fDni` output.
 * @param lockDev - decimal canonical lease device number.
 * @param lockIno - decimal canonical lease inode number.
 * @param tokenDev - decimal per-run token device number.
 * @param tokenInode - decimal per-run token inode number.
 * @returns parsed lease/token descriptor ownership flags and conclusiveness bit.
 */
export function parseLsofDescriptorOutput(
  stdout: string,
  lockDev?: string,
  lockIno?: string,
  tokenDev?: string,
  tokenInode?: string,
): { readonly holdsLeaseFd: boolean; readonly holdsTokenFd: boolean; readonly inconclusive: boolean } {
  let holdsLeaseFd = false
  let holdsTokenFd = false
  let inconclusive = false
  let curDev: string | undefined
  let curDevMalformed = false
  let curIno: string | undefined

  const flushFd = (): void => {
    if (tokenInode !== undefined && curIno === tokenInode) {
      if (curDevMalformed || curDev === undefined || tokenDev === undefined) {
        inconclusive = true
      } else if (curDev === tokenDev) {
        holdsTokenFd = true
      }
    }
    /* Strict canonical lease identity: require BOTH exact device and exact inode (NEVER filename fallback!). */
    if (lockIno !== undefined && curIno === lockIno) {
      if (curDevMalformed || curDev === undefined || lockDev === undefined) {
        inconclusive = true
      } else if (curDev === lockDev) {
        holdsLeaseFd = true
      }
    }
  }

  for (const line of stdout.split('\n')) {
    if (line.startsWith('f')) {
      flushFd()
      curDev = undefined
      curDevMalformed = false
      curIno = undefined
    } else if (line.startsWith('D')) {
      const normalized = normalizeLsofDevice(line.slice(1))
      if (normalized === undefined) {
        curDevMalformed = true
        curDev = undefined
      } else {
        curDev = normalized
      }
    } else if (line.startsWith('i')) {
      curIno = line.slice(1).trim()
    }
  }
  flushFd()
  return { holdsLeaseFd, holdsTokenFd, inconclusive }
}

function parseLsofMatchedPids(
  stdout: string,
  tokenDev: string,
  tokenInode: string,
  options?: { readonly pathSpecific?: boolean },
): { readonly pids: Set<number>; readonly inconclusive: boolean } {
  const pathSpecific = options?.pathSpecific === true
  const matchedPids = new Set<number>()
  let inconclusive = false
  let curPid = 0
  let curPidHasDescriptor = false
  let curFdOpen = false
  let curDev: string | undefined
  let curDevMalformed = false
  let curIno: string | undefined

  const flushEntry = (): void => {
    if (curPid <= 0) return
    if (pathSpecific && curFdOpen) {
      /* In linked-path mode, EVERY reported descriptor must carry valid exact (tokenDev, tokenInode)! */
      if (curIno === undefined || curDevMalformed || curDev === undefined) {
        inconclusive = true
      } else if (curIno === tokenInode && curDev === tokenDev) {
        matchedPids.add(curPid)
      } else {
        inconclusive = true
      }
      return
    }
    if (curIno === tokenInode) {
      if (curDevMalformed || curDev === undefined) {
        /* Missing or malformed device on an inode-matched descriptor MUST fail closed! */
        inconclusive = true
      } else if (curDev === tokenDev) {
        matchedPids.add(curPid)
      } else if (pathSpecific) {
        /* Path-specific lsof after stat matched reported a conflicting device -> fail closed! */
        inconclusive = true
      }
    } else if (pathSpecific && (curDevMalformed || curIno !== undefined || curDev !== undefined)) {
      /* Path-specific lsof returned a descriptor whose inode/device did not match the stat-verified path! */
      inconclusive = true
    }
  }

  for (const line of stdout.split('\n')) {
    if (line.startsWith('p')) {
      flushEntry()
      if (pathSpecific && curPid > 0 && !curPidHasDescriptor) {
        inconclusive = true
      }
      const parsedPid = Number(line.slice(1).trim())
      curPid = Number.isInteger(parsedPid) && parsedPid > 0 ? parsedPid : 0
      if (pathSpecific && curPid === 0) inconclusive = true
      curPidHasDescriptor = false
      curFdOpen = false
      curDev = undefined
      curDevMalformed = false
      curIno = undefined
    } else if (line.startsWith('f')) {
      flushEntry()
      curPidHasDescriptor = true
      curFdOpen = true
      curDev = undefined
      curDevMalformed = false
      curIno = undefined
    } else if (line.startsWith('D')) {
      const normalized = normalizeLsofDevice(line.slice(1))
      if (normalized === undefined) {
        curDevMalformed = true
        curDev = undefined
      } else {
        curDev = normalized
      }
    } else if (line.startsWith('i')) {
      curIno = line.slice(1).trim()
    }
  }
  flushEntry()
  if (pathSpecific && curPid > 0 && !curPidHasDescriptor) {
    inconclusive = true
  }
  if (pathSpecific && (stdout.trim().length === 0 || matchedPids.size === 0)) {
    inconclusive = true
  }
  return { pids: matchedPids, inconclusive }
}

function lsofStderrHasFatalError(stderr: string): boolean {
  for (const rawLine of stderr.split('\n')) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    if (line.startsWith('lsof: WARNING:')) continue
    return true
  }
  return false
}

function isVerifiedAssistBinaryDarwin(executablePath: string, sealedAppRoot?: string, timeoutMs = 1_000): boolean {
  const resolvedExe = resolve(executablePath)
  const comparable = canonicalizeComparableDarwinPath(executablePath)
  const expectedHelper = sealedAppRoot === undefined
    ? undefined
    : canonicalizeComparableDarwinPath(join(sealedAppRoot, 'Contents/Helpers/octopus-assist-helper'))
  const expectedNode = sealedAppRoot === undefined
    ? undefined
    : canonicalizeComparableDarwinPath(join(sealedAppRoot, 'Contents/Resources/resources/node'))

  const matchesHelper = expectedHelper !== undefined
    ? comparable === expectedHelper
    : comparable.endsWith('/Contents/Helpers/octopus-assist-helper')
  const matchesNode = expectedNode !== undefined
    ? comparable === expectedNode
    : comparable.endsWith('/Contents/Resources/resources/node')

  if (!matchesHelper && !matchesNode) return false

  const bounded = Math.max(50, timeoutMs)
  const cs = spawnSync(
    '/usr/bin/codesign',
    ['--verify', '--strict', '--ignore-resources', resolvedExe],
    { encoding: 'utf8', timeout: bounded },
  )
  if (cs.error !== undefined || cs.status !== 0) return false
  if (matchesHelper) {
    const disp = spawnSync('/usr/bin/codesign', ['--display', '--verbose=4', resolvedExe], { encoding: 'utf8', timeout: bounded })
    return disp.error === undefined && disp.status === 0 && /^Identifier=com\.octopus\.dsh\.assist-helper$/m.test(disp.stderr)
  }
  return true
}

/**
 * Build real macOS/POSIX OS probes for durable teardown and replacement reconciliation:
 * - Never signals the Host's own PID or PGID (`-hostPgid`).
 * - Distinguishes `stopped` (`T*`), `exited` (`Z*`), `echild`, and `running` via `ps -o stat=`.
 * - Never defaults `probeSentinelEof` to `true` (fail-closed `false` when unbound).
 * - Matches `tokenDev`/`tokenInode` (including unlinked `ENOENT` fallback via bounded non-blocking
 *   `lsof -n -P -l` without DNS/port/login lookups), verifies genuine `holdsLeaseFd` against
 *   `canonicalLockPath`, and verifies `verifiedAssistBinary` strictly against sealed `.app` assist executables.
 * @param options - optional sentinel probe, canonical lock path, sealed `.app` root, and bounded lsof runner/timeout.
 * @returns Darwin {@link TeardownPlatformOps} implementation.
 */
export function createDarwinTeardownPlatformOps(options?: {
  readonly sentinelProbe?: () => Promise<boolean>
  readonly canonicalLockPath?: string
  readonly sealedAppRoot?: string
  readonly lsofTimeoutMs?: number
  readonly runLsof?: (args: readonly string[], timeoutMs: number) => Promise<{
    readonly ok: boolean
    readonly timedOut: boolean
    readonly truncated?: boolean
    readonly status: number | null
    readonly stdout: string
    readonly stderr: string
  }>
  readonly inspectProcess?: (
    pid: number,
    expectedToken?: { readonly tokenDev: string; readonly tokenInode: string },
  ) => ProcessIdentityProbe | undefined
}): TeardownPlatformOps {
  let cachedHostPgid: number | undefined
  const getHostPgid = (): number => {
    if (cachedHostPgid === undefined) cachedHostPgid = queryHostPgid()
    return cachedHostPgid
  }
  const canonicalLockPath = options?.canonicalLockPath
  const sealedAppRoot = options?.sealedAppRoot
  const lsofTimeoutMs = options?.lsofTimeoutMs ?? 1_000
  const maxStdoutChars = 16 * 1024 * 1024
  const runLsof = options?.runLsof ?? ((args: readonly string[], timeoutMs: number) => new Promise<{
    readonly ok: boolean
    readonly timedOut: boolean
    readonly truncated: boolean
    readonly status: number | null
    readonly stdout: string
    readonly stderr: string
  }>((resolveLsof) => {
    const proc = spawn('/usr/sbin/lsof', [...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let truncated = false
    let settled = false
    const finish = (res: {
      readonly ok: boolean
      readonly timedOut: boolean
      readonly truncated: boolean
      readonly status: number | null
      readonly stdout: string
      readonly stderr: string
    }): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveLsof(res)
    }
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL') } catch { /* exited */ }
      proc.stdout.destroy()
      proc.stderr.destroy()
      finish({ ok: false, timedOut: true, truncated, status: null, stdout, stderr })
    }, Math.max(50, timeoutMs))
    timer.unref()
    proc.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < maxStdoutChars) {
        stdout += chunk.toString('utf8')
        if (stdout.length >= maxStdoutChars) {
          truncated = true
        }
      } else {
        truncated = true
      }
    })
    proc.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 256 * 1024) stderr += chunk.toString('utf8')
    })
    proc.once('error', (err) => {
      finish({ ok: false, timedOut: false, truncated, status: null, stdout, stderr: err.message })
    })
    proc.once('close', (code) => {
      finish({ ok: true, timedOut: false, truncated, status: code, stdout, stderr })
    })
  }))

  return {
    ...posixFsTeardownOps,
    probeProcessGroupAlive(pgid: number): boolean {
      const hostPgid = getHostPgid()
      if (!Number.isInteger(pgid) || pgid <= 1 || pgid === hostPgid) return false
      try {
        process.kill(-pgid, 0)
        return true
      } catch {
        return false
      }
    },
    inspectProcess: (pid: number, expectedToken?: { readonly tokenDev: string; readonly tokenInode: string }) =>
      options?.inspectProcess
        ? options.inspectProcess(pid, expectedToken)
        : inspectProcessDarwin(pid, {
          ...(canonicalLockPath === undefined ? {} : { canonicalLockPath }),
          ...(expectedToken === undefined ? {} : { tokenDev: expectedToken.tokenDev, tokenInode: expectedToken.tokenInode }),
          lsofTimeoutMs,
        }),
    waitpidNoHang(pid: number): 'running' | 'stopped' | 'exited' | 'echild' {
      if (!Number.isInteger(pid) || pid <= 0) return 'echild'
      const ps = spawnSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: Math.max(50, lsofTimeoutMs),
      })
      if (ps.error !== undefined || ps.status !== 0 || typeof ps.stdout !== 'string') return 'echild'
      const state = ps.stdout.trim()
      if (state.length === 0) return 'echild'
      if (state.startsWith('Z')) return 'exited'
      if (state.startsWith('T')) return 'stopped'
      return 'running'
    },
    signalProcess(pidOrNegPgid: number, signal: 'SIGSTOP' | 'SIGTERM' | 'SIGKILL'): 'ok' | 'esrch' {
      const hostPgid = getHostPgid()
      /* HARD SAFETY GUARD: NEVER signal the calling Host process or its own process group! */
      if (pidOrNegPgid === process.pid || pidOrNegPgid === -hostPgid || (pidOrNegPgid < 0 && -pidOrNegPgid === hostPgid)) {
        return 'esrch'
      }
      if (pidOrNegPgid === 0 || pidOrNegPgid === -1 || pidOrNegPgid === 1) {
        return 'esrch'
      }
      try {
        process.kill(pidOrNegPgid, signal)
        return 'ok'
      } catch {
        return 'esrch'
      }
    },
    async scanTokenHolders(tokenPath: string, tokenDev: string, tokenInode: string): Promise<{
      readonly complete: boolean
      readonly holders: readonly TokenHolderProbe[]
    }> {
      const currentStat = await posixFsTeardownOps.statPath(tokenPath)
      const pathMatchesIdentity = currentStat !== undefined
        && currentStat.dev === tokenDev
        && currentStat.ino === tokenInode

      let matchedPids = new Set<number>()
      if (pathMatchesIdentity) {
        /* Always pass -n -P -l -F pDni so lsof NEVER blocks on DNS/port/UID lookups and reports exact (dev, ino)! */
        const res = await runLsof(['-n', '-P', '-l', '-F', 'pDni', '--', tokenPath], lsofTimeoutMs)
        if (!res.ok || res.timedOut || res.truncated === true || res.status === null) {
          return { complete: false, holders: [] }
        }
        if (lsofStderrHasFatalError(res.stderr)) {
          return { complete: false, holders: [] }
        }
        if (res.status !== 0) {
          /* lsof exits 1 with empty stdout when no process holds an existing file; any other status fails closed. */
          if (res.status === 1 && res.stdout.trim() === '') {
            return { complete: true, holders: [] }
          }
          return { complete: false, holders: [] }
        }
        const parsed = parseLsofMatchedPids(res.stdout, tokenDev, tokenInode, { pathSpecific: true })
        if (parsed.inconclusive) {
          return { complete: false, holders: [] }
        }
        matchedPids = parsed.pids
      } else {
        /* Unlinked (`ENOENT`) or replaced token path: bounded non-blocking same-UID scan with exact (dev, ino)! */
        const uid = typeof process.getuid === 'function' ? process.getuid() : -1
        if (uid < 0) return { complete: false, holders: [] }
        const res = await runLsof(['-n', '-P', '-l', '-F', 'pDni', '-u', String(uid)], lsofTimeoutMs)
        if (!res.ok || res.timedOut || res.truncated === true || res.status !== 0 || lsofStderrHasFatalError(res.stderr)) {
          return { complete: false, holders: [] }
        }
        const parsed = parseLsofMatchedPids(res.stdout, tokenDev, tokenInode, { pathSpecific: false })
        if (parsed.inconclusive) {
          return { complete: false, holders: [] }
        }
        matchedPids = parsed.pids
      }

      const lockStat = canonicalLockPath === undefined ? undefined : await posixFsTeardownOps.statPath(canonicalLockPath)
      const holders: TokenHolderProbe[] = []
      for (const curPid of matchedPids) {
        const info = options?.inspectProcess
          ? options.inspectProcess(curPid, { tokenDev, tokenInode })
          : inspectProcessDarwin(curPid, { lsofTimeoutMs })
        /* NEVER drop a token match on unresolved ps identity! Fail closed (complete: false) and require a fresh complete scan. */
        if (info === undefined) {
          return { complete: false, holders: [] }
        }
        let holdsLeaseFd = info.holdsLeaseFd === true
        if (options?.inspectProcess === undefined) {
          const fdRes = await runLsof(['-n', '-P', '-l', '-F', 'fDni', '-p', String(curPid)], lsofTimeoutMs)
          if (!fdRes.ok || fdRes.timedOut || fdRes.truncated === true || fdRes.status !== 0 || lsofStderrHasFatalError(fdRes.stderr)) {
            return { complete: false, holders: [] }
          }
          const fdParsed = parseLsofDescriptorOutput(
            fdRes.stdout,
            lockStat?.dev,
            lockStat?.ino,
            tokenDev,
            tokenInode,
          )
          if (fdParsed.inconclusive || !fdParsed.holdsTokenFd) {
            /* Incomplete/malformed descriptor or vanished token holder: fail closed for a fresh complete scan! */
            return { complete: false, holders: [] }
          }
          holdsLeaseFd = lockStat !== undefined && fdParsed.holdsLeaseFd
        }
        holders.push({
          pid: info.pid,
          pgid: info.pgid,
          startTime: info.startTime,
          executablePath: info.executablePath,
          verifiedAssistBinary: options?.inspectProcess !== undefined
            ? info.codeSignValid
            : isVerifiedAssistBinaryDarwin(info.executablePath, sealedAppRoot, lsofTimeoutMs),
          holdsLeaseFd,
        })
      }
      return { complete: true, holders }
    },
    async probeSentinelEof(): Promise<boolean> {
      /* Fail closed: never claim sentinel EOF unless bound to an actual live sentinel pipe! */
      return options?.sentinelProbe ? options.sentinelProbe() : false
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

function hasVerifiedPublicDeveloperIdDisplay(detail: string, teamId: string): boolean {
  const lines = detail.split(/\r?\n/).map(line => line.trim())
  const hasExactTeam = lines.includes(`TeamIdentifier=${teamId}`)
  const hasDeveloperIdAuthority = lines.some(line =>
    line.startsWith('Authority=Developer ID Application: ') && line.endsWith(`(${teamId})`),
  )
  const hasHardenedRuntime = lines.some(line =>
    line.startsWith('CodeDirectory ') && /\bflags=0x[0-9a-f]+\([^)]*\bruntime\b[^)]*\)/i.test(line),
  )
  const hasSecureTimestamp = lines.some(line =>
    /^Timestamp=\S/.test(line) && !/^Timestamp=none$/i.test(line),
  )
  return hasExactTeam && hasDeveloperIdAuthority && hasHardenedRuntime && hasSecureTimestamp
}

/**
 * Locate and verify the exact signed `<App>.app/Contents/MacOS/dsh-desktop` ancestor process.
 * @param paths - sealed bundle paths derived from `process.execPath`.
 * @param signingMode - signature verification policy (`internal-adhoc` or `public-developer-id`).
 * @param expectedTeamId - expected Apple Team ID when verifying `public-developer-id`.
 * @returns verified ancestor {@link ProcessIdentityProbe} or `undefined`.
 */
export function findVerifiedDarwinTauriAncestor(
  paths: SealedAssistBundlePaths,
  signingMode: AssistSigningVerificationMode,
  expectedTeamId?: string,
): ProcessIdentityProbe | undefined {
  const deadlineMs = performance.now() + 2_000
  let pid = process.ppid
  for (let depth = 0; depth < 8 && pid > 1; depth += 1) {
    const info = inspectProcessDarwin(pid, { deadlineMs })
    if (info === undefined) return undefined
    if (canonicalizeComparableDarwinPath(info.executablePath) === canonicalizeComparableDarwinPath(paths.tauriExecutablePath)) {
      if (!info.codeSignValid) return undefined
      if (signingMode === 'public-developer-id') {
        const teamId = expectedTeamId?.trim() ?? ''
        if (teamId.length === 0) return undefined
        const dispTimeout = computeBoundedTimeoutMs(deadlineMs, DEFAULT_SUBPROCESS_TIMEOUT_MS)
        if (dispTimeout === undefined) return undefined
        const disp = spawnSync('/usr/bin/codesign', ['--display', '--verbose=4', info.executablePath], {
          encoding: 'utf8',
          timeout: dispTimeout,
        })
        if (disp.error !== undefined || disp.status !== 0 || typeof disp.stderr !== 'string' || performance.now() > deadlineMs) {
          return undefined
        }
        if (!hasVerifiedPublicDeveloperIdDisplay(disp.stderr, teamId)) {
          return undefined
        }
      }
      return info
    }
    const ppidTimeout = computeBoundedTimeoutMs(deadlineMs, DEFAULT_SUBPROCESS_TIMEOUT_MS)
    if (ppidTimeout === undefined) return undefined
    const ppidOut = spawnSync('/bin/ps', ['-o', 'ppid=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: ppidTimeout,
    })
    if (ppidOut.error !== undefined || ppidOut.status !== 0 || typeof ppidOut.stdout !== 'string' || performance.now() > deadlineMs) {
      return undefined
    }
    const trimmedPpid = ppidOut.stdout.trim()
    if (trimmedPpid.length === 0) return undefined
    const nextPid = Number(trimmedPpid)
    if (!Number.isInteger(nextPid) || nextPid <= 1 || nextPid === pid) return undefined
    pid = nextPid
  }
  return undefined
}

/**
 * Verify that the running process descends from `<App>.app/Contents/MacOS/dsh-desktop` with valid codesign.
 * @param paths - sealed bundle paths derived from `process.execPath`.
 * @param signingMode - signature verification policy.
 * @param expectedTeamId - expected Apple Team ID for public builds.
 * @returns `true` if a verified signed Tauri ancestor was found.
 */
export function verifyDarwinCarrierAncestry(
  paths: SealedAssistBundlePaths,
  signingMode: AssistSigningVerificationMode,
  expectedTeamId?: string,
): boolean {
  return findVerifiedDarwinTauriAncestor(paths, signingMode, expectedTeamId) !== undefined
}

/**
 * Create a real production Darwin carrier liveness channel backed by the helper's non-content-bearing
 * bounded AXUIElement probe (`--probe-ancestor-ax-liveness`) against the exact signed Tauri ancestor.
 * Fails closed (`undefined`) when ancestry is unverified, Accessibility permission is absent, or
 * the ancestor does not respond within `heartbeatMs`. Never forges `shell_pong`.
 * @param paths - sealed bundle paths derived from `process.execPath`.
 * @param signingMode - signature verification policy.
 * @param expectedTeamId - expected Apple Team ID for public builds.
 * @param heartbeatMs - liveness round-trip budget in milliseconds.
 * @param deps - optional injectable OS/stdio seams for deterministic tests without OS probes.
 * @returns authenticated {@link CarrierShellLivenessChannel} or `undefined`.
 */
export function createDarwinAxCarrierLivenessChannel(
  paths: SealedAssistBundlePaths,
  signingMode: AssistSigningVerificationMode,
  expectedTeamId: string | undefined,
  heartbeatMs: number,
  deps?: DarwinAxLivenessDeps,
): CarrierShellLivenessChannel | undefined {
  const findAncestor = deps?.findAncestor ?? (() => findVerifiedDarwinTauriAncestor(paths, signingMode, expectedTeamId))
  const helperExists = deps?.helperExists ?? existsSync
  const ancestor = findAncestor()
  if (ancestor === undefined || !helperExists(paths.helperPath)) return undefined

  const initialProbeArgs = ['--probe-ancestor-ax-liveness', '--pid', String(ancestor.pid), '--timeout-ms', String(heartbeatMs)]
  /* Require one synchronous live AX round-trip BEFORE admitting this channel! */
  const initialProbe = deps?.runInitialProbe !== undefined
    ? deps.runInitialProbe(paths.helperPath, initialProbeArgs, heartbeatMs + 500)
    : spawnSync(paths.helperPath, initialProbeArgs, { encoding: 'utf8', timeout: heartbeatMs + 500 })
  if (initialProbe.status !== 0) return undefined
  try {
    const parsed = JSON.parse(initialProbe.stdout.trim()) as Record<string, unknown>
    if (parsed.ok !== true || parsed.pid !== ancestor.pid) return undefined
  } catch {
    return undefined
  }

  const spawnProbe = deps?.spawnProbe ?? ((helperPath: string, args: readonly string[]) => (
    spawn(helperPath, [...args], { stdio: ['ignore', 'pipe', 'ignore'] })
  ))
  const inspectAncestor = deps?.inspectAncestor ?? inspectProcessDarwin
  const stdinSource = deps?.stdin ?? process.stdin

  const pongListeners = new Set<() => void>()
  const closeListeners = new Set<() => void>()
  let disposed = false
  let probing = false
  let activeProbeChild: LivenessProbeChildHandle | undefined
  let activeProbeTimer: ReturnType<typeof setTimeout> | undefined

  const stopActiveProbe = (): void => {
    if (activeProbeTimer !== undefined) {
      clearTimeout(activeProbeTimer)
      activeProbeTimer = undefined
    }
    const child = activeProbeChild
    activeProbeChild = undefined
    if (child !== undefined && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL') } catch { /* exited */ }
    }
  }

  const onStdinClosed = (): void => { emitClose() }

  /* Consolidated idempotent cleanup executed BEFORE callbacks on ALL exit paths (end, close,
     reinspection failure, and dispose) so process.stdin listeners and probe timers never leak! */
  const cleanup = (): void => {
    clearInterval(timer)
    stopActiveProbe()
    stdinSource.off('end', onStdinClosed)
    stdinSource.off('close', onStdinClosed)
    pongListeners.clear()
    closeListeners.clear()
  }

  const emitClose = (): void => {
    if (disposed) return
    disposed = true
    const callbacks = [...closeListeners]
    cleanup()
    for (const cb of callbacks) cb()
  }

  const runProbe = (): void => {
    if (disposed || probing) return
    probing = true
    const proc = spawnProbe(
      paths.helperPath,
      ['--probe-ancestor-ax-liveness', '--pid', String(ancestor.pid), '--timeout-ms', String(heartbeatMs)],
    )
    activeProbeChild = proc
    let out = ''
    proc.stdout?.on('data', (chunk: Buffer) => {
      if (out.length < 8_192) out += chunk.toString('utf8')
    })
    const parentDeadlineMs = Math.max(200, heartbeatMs + 250)
    const killTimer = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        try { proc.kill('SIGKILL') } catch { /* exited */ }
      }
    }, parentDeadlineMs)
    killTimer.unref()
    activeProbeTimer = killTimer
    const clearProbe = (): void => {
      clearTimeout(killTimer)
      if (activeProbeTimer === killTimer) activeProbeTimer = undefined
      if (activeProbeChild === proc) activeProbeChild = undefined
      probing = false
    }
    proc.once('exit', (code) => {
      clearProbe()
      if (disposed) return
      if (code === 0) {
        try {
          const parsed = JSON.parse(out.trim()) as Record<string, unknown>
          if (parsed.ok === true && parsed.pid === ancestor.pid) {
            for (const cb of [...pongListeners]) cb()
            return
          }
        } catch {
          // Malformed probe output does not refresh liveness.
        }
      }
      if (inspectAncestor(ancestor.pid)?.startTime !== ancestor.startTime) {
        emitClose()
      }
    })
    proc.once('error', () => {
      clearProbe()
    })
  }

  const timer = setInterval(runProbe, Math.max(100, Math.floor(heartbeatMs / 2)))
  timer.unref()
  stdinSource.once('end', onStdinClosed)
  stdinSource.once('close', onStdinClosed)

  return {
    carrierKind: 'tauri-ax-probe',
    onVerifiedShellPong(listener: () => void): () => void {
      pongListeners.add(listener)
      return () => { pongListeners.delete(listener) }
    },
    onShellClosed(listener: () => void): () => void {
      closeListeners.add(listener)
      return () => { closeListeners.delete(listener) }
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      cleanup()
    },
  }
}

interface SentinelSocketPair {
  readonly writeSocket: Socket
  isEof(): boolean
  waitForEof(maxWaitMs: number): Promise<boolean>
  closeWrite(): void
  closeRead(): void
}

async function createSentinelSocketPair(sockPath: string): Promise<SentinelSocketPair> {
  await mkdir(dirname(sockPath), { recursive: true, mode: 0o700 })
  try { await unlink(sockPath) } catch { /* absent */ }

  return new Promise<SentinelSocketPair>((resolvePair, rejectPair) => {
    let readSocket: Socket | undefined
    let writeSocket: Socket | undefined
    let eof = false
    let settled = false
    const eofListeners = new Set<() => void>()
    const markEof = (): void => {
      if (eof) return
      eof = true
      for (const cb of [...eofListeners]) cb()
      eofListeners.clear()
    }

    const server = createServer((accepted) => {
      readSocket = accepted
      readSocket.on('end', markEof)
      readSocket.on('close', markEof)
      readSocket.on('error', markEof)
      readSocket.resume()
      tryFinish()
    })

    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      server.close()
      readSocket?.destroy()
      writeSocket?.destroy()
      void unlink(sockPath).catch(() => {})
      rejectPair(err)
    }

    const tryFinish = (): void => {
      if (settled || readSocket === undefined || writeSocket === undefined) return
      settled = true
      server.close()
      void unlink(sockPath).catch(() => {})
      const rSock = readSocket
      const wSock = writeSocket
      resolvePair({
        writeSocket: wSock,
        isEof: () => eof,
        waitForEof: (maxWaitMs: number) => {
          if (eof) return Promise.resolve(true)
          return new Promise<boolean>((resolveWait) => {
            const onDone = (): void => {
              clearTimeout(timer)
              eofListeners.delete(onDone)
              resolveWait(eof)
            }
            eofListeners.add(onDone)
            /* v8 ignore start -- defensive bound when a leaked descendant holds writeSocket open */
            const timer = setTimeout(() => {
              eofListeners.delete(onDone)
              resolveWait(eof)
            }, Math.max(1, maxWaitMs))
            timer.unref()
            /* v8 ignore stop */
          })
        },
        closeWrite: () => { if (!wSock.destroyed) wSock.destroy() },
        closeRead: () => { if (!rSock.destroyed) rSock.destroy() },
      })
    }

    server.once('error', fail)
    server.listen(sockPath, () => {
      const client = connect(sockPath, () => {
        writeSocket = client
        tryFinish()
      })
      client.once('error', fail)
    })
  })
}

interface RetainedPartialCleanupOwner {
  readonly ownerService: DesktopAssistService
  readonly dshHome: string
  readonly leaseSet: DesktopLeaseSet
  readonly sentinel?: SentinelSocketPair | undefined
  readonly recordPath: string
  readonly record: ActiveTeardownRecord
  readonly canonicalAppDataDir: string
  readonly liveRunStarted: boolean
  readonly teardownOps: TeardownPlatformOps
  readonly child?: ChildProcess | undefined
  postUnlinkDirSyncPending: boolean
  proofPublishedBeforeUnlink: boolean
  released: boolean
  inFlight?: Promise<TeardownResult> | undefined
  retryTimer?: ReturnType<typeof setInterval> | undefined
}

/**
 * In-process registry of unresolved retained partial-cleanup owners keyed by canonical
 * `$OCTOPUS_APP_DATA` so a fresh replacement `DesktopAssistService` in the same process can
 * join and finish bounded teardown + durable proof handoff after disposal or timer exhaustion.
 */
const retainedPartialOwnersByAppData = new Map<string, RetainedPartialCleanupOwner>()

/**
 * Plugin-owned Host service coordinating desktop-assist sealed policy enforcement, preset reservation,
 * non-blocking cold read-only history inspection, automatic startup crash reconciliation, carrier
 * verification, and fail-closed supervised launches with joined disposal.
 */
export class DesktopAssistService {
  /** Effective desktop-assist policy already intersected with the immutable sealed ceiling. */
  readonly policy: DesktopAssistPolicyConfig
  private activeRun: {
    readonly runId: string
    readonly stop: () => Promise<TeardownResult>
  } | undefined
  private activeRunView: DesktopAssistActiveRunView | undefined
  private lastCompletedRun: DesktopAssistCompletedRunView | undefined
  private inFlightLaunch: {
    readonly cancel: () => void
    readonly settled: Promise<void>
  } | undefined
  private unresolvedRecovery: {
    readonly leaseSet: DesktopLeaseSet
    readonly retryKill?: () => void
    readonly retryTimer?: ReturnType<typeof setInterval>
  } | undefined
  private retainedPartialCleanup: RetainedPartialCleanupOwner | undefined
  private startupReconcile: Promise<void> | undefined
  private pendingRetryTimer: ReturnType<typeof setTimeout> | undefined
  private readonly historyChangeListeners = new Set<() => void>()
  private mountedCtx: Context | undefined
  private readonly voiceController: DesktopAssistVoiceController
  private disposed = false

  constructor(
    policyInput: Partial<DesktopAssistPolicyConfig>,
    private readonly legacyLockPaths: readonly string[],
    private readonly ops: DesktopAssistHostOps,
  ) {
    /* Enforce plan lines 74 & 238: load immutable sealed policy ceiling and accept ONLY narrowing choices. */
    const sealed = deriveSealedAppBundlePaths(ops.execPath())
    const sealedCeiling = ops.sealedPolicy ?? loadSealedAssistPolicy(sealed?.manifestPath)
    this.policy = intersectAssistPolicyWithSealedCeiling(sealedCeiling, policyInput)
    this.voiceController = new DesktopAssistVoiceController({
      policy: this.policy,
      getContext: () => this.mountedCtx,
      dshHome: () => this.ops.dshHome(),
      ...(this.ops.createScopedVoiceWorker === undefined
        ? {}
        : { createScopedWorker: this.ops.createScopedVoiceWorker }),
    })
  }

  /**
   * Register reserved preset admission guard, non-blocking read-only cold history policy on
   * `ctx.agentPresets`, and automatic bounded startup reconciliation with deterministic `ctx.effect()` teardown.
   * Runs even while `guideEnabled: false` and `editEnabled: false` so cold read-only history
   * remains inspectable and `desktop-assist` can never be activated through generic preset routes.
   * @param ctx - Cordis plugin context hosting `agentPresets`.
   */
  mountOnContext(ctx: Context): void {
    this.mountedCtx = ctx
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

    const syncEvaluator = createAssistReadOnlyHistoryPolicy((sessionId) => {
      const snap = readAssistActionsSnapshotSync(dbPath, {
        busyTimeoutMs: this.policy.actionBusyTimeoutMs,
        hasAssistSessionTraces: true,
      })
      if (snap.status !== 'ok') return undefined
      return snap.tasks.find(t => t.sessionId === sessionId)
    })

    const historyPolicy = {
      evaluateHeader: (header: Parameters<typeof syncEvaluator.evaluateHeader>[0]) => syncEvaluator.evaluateHeader(header),
      prepareOperation: async (signal?: AbortSignal) => {
        const snap = await readAssistActionsSnapshotNonBlocking(dbPath, {
          busyTimeoutMs: this.policy.actionBusyTimeoutMs,
          hasAssistSessionTraces: true,
          ...(signal === undefined ? {} : { signal }),
        })
        const bySessionId = new Map<string, AssistTaskRecord>()
        if (snap.status === 'ok') {
          for (const task of snap.tasks) {
            bySessionId.set(task.sessionId, task)
          }
        }
        return createAssistReadOnlyHistoryPolicy(sessionId => bySessionId.get(sessionId))
      },
    }
    const disposeHistory = ctx.agentPresets.registerReadOnlyHistoryPolicy(
      DESKTOP_ASSIST_PRESET_ID,
      historyPolicy,
    )

    /* Bounded asynchronous startup reconciliation when surviving active-teardown.json or pending DB confirmations exist. */
    const canonicalAtMount = resolveCanonicalAssistAppDataDirectory(this.ops.env())
    if (canonicalAtMount !== undefined) {
      this.startupReconcile = this.reconcilePendingRun().then((res) => {
        if (!res.confirmed && !this.disposed && !this.isBlockedByForeignRetainedOwner()) {
          this.schedulePendingConfirmationRetry()
        }
      }, () => undefined)
    }

    ctx.effect(() => async () => {
      this.disposed = true
      if (this.pendingRetryTimer !== undefined) {
        clearTimeout(this.pendingRetryTimer)
        this.pendingRetryTimer = undefined
      }
      if (this.unresolvedRecovery !== undefined) {
        if (this.unresolvedRecovery.retryTimer !== undefined) {
          clearInterval(this.unresolvedRecovery.retryTimer)
        }
        try { this.unresolvedRecovery.retryKill?.() } catch { /* best-effort */ }
      }
      this.historyChangeListeners.clear()
      disposeGuard()
      disposeHistory()
      if (this.inFlightLaunch !== undefined) {
        const inflight = this.inFlightLaunch
        inflight.cancel()
        await inflight.settled
      }
      if (this.startupReconcile !== undefined) {
        await this.startupReconcile
      }
      if (this.activeRun !== undefined) {
        const active = this.activeRun
        this.activeRun = undefined
        try { await active.stop() } catch { /* best-effort teardown on plugin disposal */ }
      }
      if (this.retainedPartialCleanup !== undefined) {
        if (this.retainedPartialCleanup.retryTimer !== undefined) {
          clearInterval(this.retainedPartialCleanup.retryTimer)
          this.retainedPartialCleanup.retryTimer = undefined
        }
        try { await this.retryRetainedPartialCleanup() } catch { /* best-effort */ }
      }
      try { await this.voiceController.dispose() } catch { /* best-effort voice worker teardown */ }
      this.mountedCtx = undefined
    }, 'desktop-operation.assist-host')
  }

  /**
   * Subscribe to payload-free notifications emitted when durable desktop assistance history
   * visibility updates after lifecycle teardown confirmation commits to SQLite (including
   * zero-edit runs). Subscribers never receive raw session content, field values, or paths.
   * @param listener - callback invoked after durable history visibility changes.
   * @returns disposer that unsubscribes `listener`.
   */
  onHistoryChanged(listener: () => void): () => void {
    this.historyChangeListeners.add(listener)
    return () => {
      this.historyChangeListeners.delete(listener)
    }
  }

  private emitHistoryChanged(): void {
    for (const listener of [...this.historyChangeListeners]) {
      try {
        listener()
      } catch {
        /* Isolate subscriber errors from lifecycle teardown confirmation. */
      }
    }
  }

  private isBlockedByForeignRetainedOwner(): boolean {
    const canonicalAppData = resolveCanonicalAssistAppDataDirectory(this.ops.env())
    if (canonicalAppData === undefined) return false
    const retained = retainedPartialOwnersByAppData.get(canonicalAppData)
    if (retained === undefined || retained.released) return false
    return resolve(retained.dshHome) !== resolve(this.ops.dshHome())
  }

  private schedulePendingConfirmationRetry(): void {
    if (this.disposed || this.pendingRetryTimer !== undefined || this.isBlockedByForeignRetainedOwner()) return
    const delayMs = Math.max(150, Math.min(2_000, this.policy.actionBusyTimeoutMs * 4))
    this.pendingRetryTimer = setTimeout(() => {
      this.pendingRetryTimer = undefined
      if (this.disposed || this.isBlockedByForeignRetainedOwner()) return
      void this.flushPendingDbConfirmations(Math.min(150, this.policy.actionBusyTimeoutMs * 2)).then((res) => {
        if (!res.allCommitted && res.pendingCount > 0 && !this.disposed && !this.isBlockedByForeignRetainedOwner()) {
          this.schedulePendingConfirmationRetry()
        }
      }, () => undefined)
    }, delayMs)
    this.pendingRetryTimer.unref()
  }

  private isLocalRecoveryCapabilityAvailable(): boolean {
    if (this.ops.platform() !== 'darwin' || this.ops.arch() !== 'arm64') {
      return false
    }
    const sealed = deriveSealedAppBundlePaths(this.ops.execPath())
    if (sealed === undefined) {
      return false
    }
    if (resolveCanonicalAssistAppDataDirectory(this.ops.env()) === undefined) {
      return false
    }
    if (!this.ops.verifyCarrierAncestry(sealed, 'internal-adhoc', undefined)) {
      return false
    }
    if (this.ops.runRecoveryHelper === undefined && !isExecutableRegularFile(sealed.helperPath)) {
      return false
    }
    return true
  }

  /**
   * Read fresh read-only SQLite overview (tasks, actions, standalone recovery candidates) without DDL or writes.
   * @param options - optional session trace flags and existing session log ID set.
   * @returns read-only {@link CompanionAssistSnapshot}.
   */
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

  /**
   * Drain durable owner-side `pending-confirmations/*.json` proofs into SQLite with bounded
   * non-blocking retries. Invoked ONLY by lifecycle owner paths (startup reconciliation,
   * `reconcilePendingRun`, `stop`, and bounded owner retry) — never by read operations.
   * Retains every proof on disk whenever the database is missing, the task row is absent,
   * SQLite is busy, or an update does not durably commit.
   */
  private async flushPendingDbConfirmations(
    maxWaitMs: number,
    signal?: AbortSignal,
  ): Promise<{
    readonly allCommitted: boolean
    readonly pendingCount: number
    readonly committedCount: number
    readonly lastError?: string
  }> {
    const canonicalAppData = resolveCanonicalAssistAppDataDirectory(this.ops.env())
    if (canonicalAppData === undefined) {
      return { allCommitted: true, pendingCount: 0, committedCount: 0 }
    }
    const callerHome = resolve(this.ops.dshHome())
    const retainedOwner = retainedPartialOwnersByAppData.get(canonicalAppData)
    if (retainedOwner !== undefined && !retainedOwner.released && resolve(retainedOwner.dshHome) !== callerHome) {
      return {
        allCommitted: false,
        pendingCount: 1,
        committedCount: 0,
        lastError: 'retained teardown owner for canonical app data directory belongs to a different dshHome',
      }
    }
    const pending = await listPendingTeardownConfirmations(canonicalAppData)
    if (pending.length === 0) {
      return { allCommitted: true, pendingCount: 0, committedCount: 0 }
    }
    const dbPath = join(this.ops.dshHome(), 'desktop-assist-actions.sqlite')
    const deadlineMs = Date.now() + Math.max(0, maxWaitMs)
    let remaining = [...pending]
    let committedCount = 0
    let lastError: string | undefined

    while (remaining.length > 0) {
      if (signal?.aborted) break
      const nextRemaining: typeof remaining = []
      let progressed = false
      for (const item of remaining) {
        /* Never consume a proof bound to another dshHome or held by an active unreleased retained owner! */
        if (item.record.dshHome !== undefined && resolve(item.record.dshHome) !== callerHome) {
          lastError = `pending confirmation proof '${item.record.runId}' belongs to a different dshHome; retaining untouched`
          nextRemaining.push(item)
          continue
        }
        const liveRetained = retainedPartialOwnersByAppData.get(canonicalAppData)
        if (liveRetained !== undefined && !liveRetained.released) {
          if (resolve(liveRetained.dshHome) !== callerHome || liveRetained.record.runId === item.record.runId) {
            lastError = `pending confirmation proof '${item.record.runId}' is still owned by an unreleased teardown; retaining untouched`
            nextRemaining.push(item)
            continue
          }
        }
        if (!existsSync(dbPath)) {
          lastError = `desktop-assist-actions.sqlite is missing while confirming task '${item.record.sessionId}'; retaining pending confirmation proof`
          nextRemaining.push(item)
          continue
        }
        try {
          const busyCap = Math.min(50, this.policy.actionBusyTimeoutMs)
          const ownerWriter = await AssistActionsWriter.open(dbPath, busyCap)
          try {
            /* Proofs are published only after physical teardown, so no process can still insert this task row. */
            ownerWriter.markTaskTeardownConfirmed(item.record.sessionId, busyCap, {
              requireExistingRow: true,
              acceptNeverStarted: true,
            })
          } finally {
            ownerWriter.close()
          }
          await removePendingTeardownConfirmation(item.path)
          committedCount += 1
          progressed = true
        } catch (error: unknown) {
          lastError = error instanceof Error ? error.message : String(error)
          nextRemaining.push(item)
        }
      }
      remaining = nextRemaining
      if (remaining.length === 0 || Date.now() >= deadlineMs || signal?.aborted) break
      if (!progressed && remaining.every(r => (
        (r.record.dshHome !== undefined && resolve(r.record.dshHome) !== callerHome)
        || (retainedPartialOwnersByAppData.get(canonicalAppData)?.released === false)
      ))) {
        break
      }
      await new Promise(r => setTimeout(r, 25))
    }

    if (committedCount > 0) {
      this.emitHistoryChanged()
    }

    return {
      allCommitted: remaining.length === 0,
      pendingCount: remaining.length,
      committedCount,
      ...(lastError === undefined ? {} : { lastError }),
    }
  }

  /**
   * Read reconciled desktop assistance actions for one session or all orphaned unresolved rows
   * without activating any Session, Agent, or controller and without mutating SQLite or pending
   * proofs (plan lines 205-216 and 228). Enforces `createAssistReadOnlyHistoryPolicy` against any
   * present session header and computes `recoveryEligible` using non-activating capability readiness.
   * Returns only client-localizable outcome codes and sanitized static labels; never returns raw
   * field values, hashes, filesystem paths, target process identity, or credentials.
   * @param request - session-scoped or orphaned recovery query.
   * @param signal - optional caller cancellation signal.
   * @returns reconciled sanitized action summaries or `{ status: 'unavailable' }`.
   */
  async readRecoveryActions(
    request: DesktopAssistRecoveryActionsRequest,
    signal?: AbortSignal,
  ): Promise<DesktopAssistRecoveryActionsResult> {
    if (signal?.aborted) return { status: 'unavailable' }

    const dshHome = this.ops.dshHome()
    const dbPath = join(dshHome, 'desktop-assist-actions.sqlite')
    const sessionsDir = join(dshHome, 'sessions')
    const sessionScan = await scanExistingSessionLogsReadOnly(sessionsDir)
    if (signal?.aborted) return { status: 'unavailable' }

    if (!sessionScan.ok) {
      return { status: 'unavailable' }
    }
    if (request.kind === 'orphaned' && sessionScan.hasUnreadableLogs) {
      return { status: 'unavailable' }
    }
    if (request.kind === 'session' && sessionScan.conflictingOrUnreadableIds.has(request.sessionId)) {
      return { status: 'unavailable' }
    }

    const hasTraces = request.kind === 'session'
      ? sessionScan.allPresentIds.has(request.sessionId) || sessionScan.hasAssistLogs
      : sessionScan.hasAssistLogs

    const snap = await readAssistActionsSnapshotNonBlocking(dbPath, {
      busyTimeoutMs: this.policy.actionBusyTimeoutMs,
      hasAssistSessionTraces: hasTraces,
      ...(signal === undefined ? {} : { signal }),
      existingSessionLogIds: sessionScan.allPresentIds,
    })
    if (snap.status === 'unavailable') {
      return { status: 'unavailable' }
    }
    if (snap.status === 'empty-first-use') {
      return { status: 'ok', actions: [] }
    }

    const recoveryBlocked = await this.isRecoveryCurrentlyBlocked()
    const localCapabilityAvailable = this.isLocalRecoveryCapabilityAvailable()
    const taskBySession = new Map<string, AssistTaskRecord>()
    for (const task of snap.tasks) {
      taskBySession.set(task.sessionId, task)
    }

    if (request.kind === 'orphaned') {
      const orphaned: DesktopAssistRecoveryActionSummary[] = snap.standaloneRecoveryActions
        .filter(action => !sessionScan.allPresentIds.has(action.sessionId))
        .map(action => ({
          sessionId: SessionId(action.sessionId),
          actionId: action.actionId,
          fieldLabel: sanitizeRecoveryFieldLabel(action.fieldLabel),
          outcome: 'unresolved',
          recoveryEligible: localCapabilityAvailable
            && !recoveryBlocked
            && action.documentId !== undefined
            && canonicalizeDocumentScopeIdentity(action.documentId) !== undefined
            && action.controlIdentifier !== undefined
            && action.controlIdentifier.trim().length > 0,
        }))
      return { status: 'ok', actions: orphaned }
    }

    const task = taskBySession.get(request.sessionId)
    if (task === undefined || !task.teardownConfirmed) {
      return { status: 'unavailable' }
    }

    const presentHeader = sessionScan.headersById.get(request.sessionId)
    if (presentHeader !== undefined) {
      const policy = createAssistReadOnlyHistoryPolicy(sid => taskBySession.get(sid))
      const decision = policy.evaluateHeader(presentHeader)
      if (!decision.visible) {
        return { status: 'unavailable' }
      }
    } else if (sessionScan.hasUnreadableLogs) {
      return { status: 'unavailable' }
    }

    const sessionFile = sessionScan.filesById.get(request.sessionId)
    const evidenceByToolCall = sessionFile === undefined
      ? new Map<string, 'succeeded' | 'aborted' | 'missing-or-unknown'>()
      : await readSessionToolEvidenceReadOnly(sessionFile)
    const hasValidatedTargetIdentity = task.targetAppInstance !== undefined

    const matchingActions = snap.actions.filter(a => a.sessionId === request.sessionId)
    const summaries: DesktopAssistRecoveryActionSummary[] = matchingActions.map((action) => {
      const evidence = evidenceByToolCall.get(action.toolCallId) ?? 'missing-or-unknown'
      const presented = reconcileAssistActionOutcome(action, evidence, task.teardownConfirmed, hasValidatedTargetIdentity)
      const outcome = mapPresentationLabelToOutcome(presented.label)
      const validCanonDoc = action.documentId !== undefined
        && canonicalizeDocumentScopeIdentity(action.documentId) !== undefined
      return {
        sessionId: SessionId(action.sessionId),
        actionId: action.actionId,
        fieldLabel: sanitizeRecoveryFieldLabel(action.fieldLabel),
        outcome,
        recoveryEligible: localCapabilityAvailable && presented.recoveryEligible && !recoveryBlocked && validCanonDoc,
      }
    })
    return { status: 'ok', actions: summaries }
  }

  /**
   * Run one local post-termination field recovery check after fresh native human confirmation
   * (`ASSIST_CONTROL_RECOVERY`) and one-use desktop lease acquisition (plan line 228).
   * Target process, document, and control identity are revalidated strictly from durable SQLite
   * state; caller parameters never supply PIDs, paths, or control identifiers, and the return
   * value never exposes raw field contents, hashes, paths, target identity, or credentials.
   * @param request - owning `sessionId` and unresolved `actionId`.
   * @param signal - optional caller cancellation signal (immediately kills helper and releases lease).
   * @returns sanitized local field state (`checked`, `cancelled`, `manual-inspection`, or `unavailable`).
   */
  async runRecoveryCheck(
    request: DesktopAssistRecoveryCheckRequest,
    signal?: AbortSignal,
  ): Promise<DesktopAssistRecoveryCheckResult> {
    if (signal?.aborted) return { status: 'cancelled' }
    if (
      this.disposed
      || this.activeRun !== undefined
      || this.inFlightLaunch !== undefined
      || this.unresolvedRecovery !== undefined
    ) {
      return { status: 'unavailable' }
    }
    if (this.ops.platform() !== 'darwin' || this.ops.arch() !== 'arm64') {
      return { status: 'unavailable' }
    }
    const sealed = deriveSealedAppBundlePaths(this.ops.execPath())
    const canonicalAppDataDir = resolveCanonicalAssistAppDataDirectory(this.ops.env())
    if (sealed === undefined || canonicalAppDataDir === undefined) {
      return { status: 'unavailable' }
    }
    const signingMode: AssistSigningVerificationMode = 'internal-adhoc'
    if (!this.ops.verifyCarrierAncestry(sealed, signingMode, undefined)) {
      return { status: 'unavailable' }
    }
    if (this.ops.runRecoveryHelper === undefined && !isExecutableRegularFile(sealed.helperPath)) {
      return { status: 'unavailable' }
    }

    const prior = await this.reconcilePendingRun()
    if (signal?.aborted) return { status: 'cancelled' }
    if (!prior.confirmed) {
      return { status: 'unavailable' }
    }

    const dbPath = join(this.ops.dshHome(), 'desktop-assist-actions.sqlite')
    const snap = await readAssistActionsSnapshotNonBlocking(dbPath, {
      busyTimeoutMs: this.policy.actionBusyTimeoutMs,
      hasAssistSessionTraces: true,
      ...(signal === undefined ? {} : { signal }),
    })
    if (signal?.aborted) return { status: 'cancelled' }
    if (snap.status !== 'ok') {
      return { status: 'unavailable' }
    }

    const task = snap.tasks.find(t => t.sessionId === request.sessionId)
    const action = snap.actions.find(a => a.actionId === request.actionId && a.sessionId === request.sessionId)
    if (task === undefined || action === undefined || !task.teardownConfirmed) {
      return { status: 'unavailable' }
    }
    if (action.actionKind !== 'edit') {
      return { status: 'manual-inspection' }
    }
    const isUnresolved = action.phase === 'prepared'
      || action.phase === 'possibly-submitted'
      || action.phase === 'unknown'
    if (!isUnresolved) {
      return { status: 'unavailable' }
    }

    /* Enforce createAssistReadOnlyHistoryPolicy against any present session header so a conflicting
       ordinary, seeded, parented, subagent, cwd-bearing, duplicate, or unreadable log can NEVER
       admit local recovery execution. */
    const sessionsDir = join(this.ops.dshHome(), 'sessions')
    const sessionScan = await scanExistingSessionLogsReadOnly(sessionsDir)
    if (signal?.aborted) return { status: 'cancelled' }
    if (!sessionScan.ok || sessionScan.conflictingOrUnreadableIds.has(request.sessionId)) {
      return { status: 'unavailable' }
    }
    const presentHeader = sessionScan.headersById.get(request.sessionId)
    if (presentHeader !== undefined) {
      const decision = createAssistReadOnlyHistoryPolicy(
        sid => (sid === task.sessionId ? task : undefined),
      ).evaluateHeader(presentHeader)
      if (!decision.visible) {
        return { status: 'unavailable' }
      }
    } else if (sessionScan.hasUnreadableLogs) {
      return { status: 'unavailable' }
    }

    const target = task.targetAppInstance
    const canonDoc = action.documentId === undefined
      ? undefined
      : canonicalizeDocumentScopeIdentity(action.documentId)
    const controlId = action.controlIdentifier?.trim() ?? ''
    if (target === undefined || canonDoc === undefined || controlId.length === 0) {
      return { status: 'manual-inspection' }
    }

    const windowIndexMatch = /^win_(\d+)/.exec(action.windowRef)
    const windowIndex = windowIndexMatch !== null ? Number(windowIndexMatch[1]) : 0

    const canonicalLockPath = lockFilePath(canonicalAppDataDir)
    let leaseSet: DesktopLeaseSet | undefined
    try {
      leaseSet = await acquireDesktopLeaseSet(canonicalLockPath, this.legacyLockPaths)
    } catch {
      return { status: 'unavailable' }
    }

    let helperConfirmedExited = false
    let retainedUnresolved = false
    try {
      if (signal?.aborted) {
        helperConfirmedExited = true
        return { status: 'cancelled' }
      }
      const helperArgs: string[] = [
        '--recovery-check',
        '--signing-mode', signingMode,
        '--locales-dir', sealed.localesDir,
        '--locale', 'zh',
        '--action-id', action.actionId,
        '--field-label', sanitizeRecoveryFieldLabel(action.fieldLabel),
        '--confirmation-timeout-ms', String(this.policy.confirmationTimeoutMs),
        '--pid', String(target.pid),
        '--target-start-time-ms', String(target.startTimeMs),
        '--target-bundle-id', target.bundleId,
        '--control-id', controlId,
        '--window-index', String(windowIndex),
        '--document', canonDoc,
        '--ax-timeout-ms', String(this.policy.axMessagingTimeoutMs),
        '--lock-path', canonicalLockPath,
        '--lease-fd', '3',
        '--confirmed-terminated',
        '--require-native-confirm',
      ]
      const timeoutMs = this.policy.confirmationTimeoutMs + this.policy.axMessagingTimeoutMs + 2_000
      const runner = this.ops.runRecoveryHelper ?? defaultRunRecoveryHelper
      const res = await runner(sealed, helperArgs, leaseSet.fds, timeoutMs, signal)
      helperConfirmedExited = res.exited !== false
      if (!helperConfirmedExited) {
        retainedUnresolved = true
        this.retainUnresolvedRecoveryOwnership(leaseSet, res.lateExit, res.retryKill)
        return { status: 'unavailable' }
      }
      if (signal?.aborted) return { status: 'cancelled' }
      return parseSanitizedRecoveryHelperOutput(res.exitCode, res.stdout, helperConfirmedExited, res.overflow === true)
    } catch {
      helperConfirmedExited = false
      retainedUnresolved = true
      this.retainUnresolvedRecoveryOwnership(leaseSet, undefined, undefined)
      return { status: 'unavailable' }
    } finally {
      /* Release Host lease descriptors ONLY once the recovery helper has confirmed exit! */
      if (helperConfirmedExited && !retainedUnresolved) {
        await leaseSet.release()
      }
    }
  }

  private retainUnresolvedRecoveryOwnership(
    leaseSet: DesktopLeaseSet,
    lateExit: Promise<void> | undefined,
    retryKill: (() => void) | undefined,
  ): void {
    let retries = 0
    const retryTimer = retryKill === undefined
      ? undefined
      : setInterval(() => {
        retries += 1
        try { retryKill() } catch { /* ignore */ }
        if (retries >= 20 || this.disposed) {
          clearInterval(retryTimer)
        }
      }, 250)
    retryTimer?.unref()
    const entry = {
      leaseSet,
      ...(retryKill === undefined ? {} : { retryKill }),
      ...(retryTimer === undefined ? {} : { retryTimer }),
    }
    this.unresolvedRecovery = entry
    if (lateExit !== undefined) {
      void lateExit.then(async () => {
        if (retryTimer !== undefined) clearInterval(retryTimer)
        try { await leaseSet.release() } catch { /* ignore */ }
        if (this.unresolvedRecovery === entry) {
          this.unresolvedRecovery = undefined
        }
      })
    }
  }

  private async isRecoveryCurrentlyBlocked(): Promise<boolean> {
    const canonicalAppData = resolveCanonicalAssistAppDataDirectory(this.ops.env())
    if (
      this.disposed
      || this.activeRun !== undefined
      || this.inFlightLaunch !== undefined
      || this.unresolvedRecovery !== undefined
      || this.retainedPartialCleanup !== undefined
      || (canonicalAppData !== undefined && retainedPartialOwnersByAppData.has(canonicalAppData))
    ) {
      return true
    }
    if (canonicalAppData === undefined) return false
    const recordRes = await readActiveTeardownRecord(activeTeardownPath(canonicalAppData), posixFsTeardownOps)
    return recordRes.status !== 'absent'
  }

  /**
   * Reconcile one stored action record against durable session log status and teardown confirmation.
   * @param action - durable action record from SQLite.
   * @param sessionLogResult - session log tool-result classification.
   * @param taskTerminated - whether task teardown is confirmed.
   * @param hasValidatedTargetIdentity - whether target identity was verified.
   * @returns reconciled {@link ReconciledActionPresentation}.
   */
  reconcileActionOutcome(
    action: AssistActionRecord,
    sessionLogResult: 'succeeded' | 'aborted' | 'missing-or-unknown',
    taskTerminated: boolean,
    hasValidatedTargetIdentity?: boolean,
  ): ReconciledActionPresentation {
    return reconcileAssistActionOutcome(action, sessionLogResult, taskTerminated, hasValidatedTargetIdentity)
  }

  /**
   * Unified bound-owner teardown proof publication used identically by BOTH live `stop()`
   * and cold `reconcilePendingRun()` BEFORE unlinking `active-teardown.json`.
   * Enforces exact single-session binding, rejects conflicting `boundSessionId`/`sessionId`
   * records fail-closed, never bulk-confirms unrelated rows, and distinguishes provably empty
   * pre-Start runs from unavailable proof of a started task.
   */
  private async publishBoundTeardownProofBeforeUnlink(
    record: ActiveTeardownRecord,
    canonicalAppData: string,
    context: { readonly isLiveRun: boolean; readonly liveRunStarted?: boolean },
  ): Promise<boolean> {
    /* Phase 1 (`pending-spawn`) never spawned any child process; genuinely pre-start. */
    if (record.phase === 'pending-spawn') {
      return false
    }
    if (
      record.boundSessionId !== undefined
      && record.sessionId !== undefined
      && record.boundSessionId !== record.sessionId
    ) {
      throw new Error(
        `conflicting active-teardown session linkage for '${record.runId}': bound='${record.boundSessionId}', reported='${record.sessionId}'`,
      )
    }
    /* Confirmed session or started task: publish exact pending confirmation for THAT single bound session! */
    if (record.sessionId !== undefined || record.startConfirmed === true) {
      const targetSid = record.boundSessionId ?? record.sessionId
      if (targetSid === undefined) {
        throw new Error(`started active-teardown record '${record.runId}' lacks bound session identity; retaining fail-closed`)
      }
      await publishPendingTeardownConfirmation(canonicalAppData, {
        schemaVersion: 1,
        runId: record.runId,
        sessionId: targetSid,
        dshHome: resolve(this.ops.dshHome()),
        physicalTeardownConfirmedAtMs: Date.now(),
      })
      return true
    }

    const dshHome = this.ops.dshHome()
    const dbPath = join(dshHome, 'desktop-assist-actions.sqlite')
    const sessionsDir = join(dshHome, 'sessions')

    /* Legacy post-spawn record with NEITHER sessionId NOR boundSessionId: NEVER bulk-confirm! */
    if (record.boundSessionId === undefined) {
      const sessionScan = await scanExistingSessionLogsReadOnly(sessionsDir)
      if (!sessionScan.ok || sessionScan.hasUnreadableLogs) {
        throw new Error('unable to inspect sessions directory while reconciling incomplete active-teardown record')
      }
      const snap = await readAssistActionsSnapshotNonBlocking(dbPath, {
        busyTimeoutMs: this.policy.actionBusyTimeoutMs,
        hasAssistSessionTraces: sessionScan.hasAssistLogs,
      })
      if (snap.status === 'empty-first-use' && !sessionScan.hasAssistLogs) {
        return false
      }
      throw new Error(
        `incomplete post-spawn active-teardown record '${record.runId}' lacks session linkage while assistance store/traces exist; retaining record fail-closed`,
      )
    }

    const boundSid = record.boundSessionId
    if (context.isLiveRun && context.liveRunStarted === true) {
      await publishPendingTeardownConfirmation(canonicalAppData, {
        schemaVersion: 1,
        runId: record.runId,
        sessionId: boundSid,
        dshHome: resolve(this.ops.dshHome()),
        physicalTeardownConfirmedAtMs: Date.now(),
      })
      return true
    }

    const sessionScan = await scanExistingSessionLogsReadOnly(sessionsDir)
    if (!sessionScan.ok || sessionScan.hasUnreadableLogs) {
      throw new Error('unable to inspect sessions directory while reconciling bound active-teardown record')
    }
    const hasBoundTrace = sessionScan.allPresentIds.has(boundSid)
    const snap = await readAssistActionsSnapshotNonBlocking(dbPath, {
      busyTimeoutMs: this.policy.actionBusyTimeoutMs,
      hasAssistSessionTraces: hasBoundTrace || sessionScan.hasAssistLogs,
    })
    if (snap.status === 'unavailable') {
      throw new Error(
        `desktop_assist_actions unavailable while recovering bound session '${boundSid}' (${snap.detail})`,
      )
    }
    if (snap.status === 'ok') {
      const ownTask = snap.tasks.find(t => t.sessionId === boundSid)
      if (ownTask !== undefined) {
        if (!ownTask.teardownConfirmed) {
          await publishPendingTeardownConfirmation(canonicalAppData, {
            schemaVersion: 1,
            runId: record.runId,
            sessionId: boundSid,
            dshHome: resolve(this.ops.dshHome()),
            physicalTeardownConfirmedAtMs: Date.now(),
          })
          return true
        }
        return false
      }
      if (hasBoundTrace) {
        throw new Error(`task row for bound session '${boundSid}' is missing despite v4 session trace`)
      }
      /* Provably pre-Start empty run (supervisor-spawned, explicitly startConfirmed=false, or live pre-Start stop). */
      if (record.phase === 'supervisor-spawned' || record.startConfirmed === false || context.isLiveRun) {
        return false
      }
      throw new Error(
        `incomplete helper-published record '${record.runId}' for bound session '${boundSid}' lacks confirmation row; retaining fail-closed`,
      )
    }

    /* snap.status === 'empty-first-use' (DB file absent). */
    if (hasBoundTrace) {
      throw new Error(`desktop_assist_actions missing despite v4 session trace for '${boundSid}'`)
    }
    if (record.phase === 'supervisor-spawned' || record.startConfirmed === false || context.isLiveRun) {
      return false
    }
    throw new Error(
      `desktop_assist_actions missing while reconciling helper-published record '${record.runId}' for bound session '${boundSid}'; retaining fail-closed`,
    )
  }

  private retainPartialCleanupOwnership(entry: {
    readonly leaseSet: DesktopLeaseSet
    readonly sentinel?: SentinelSocketPair | undefined
    readonly recordPath: string
    readonly record: ActiveTeardownRecord
    readonly canonicalAppDataDir: string
    readonly liveRunStarted: boolean
    readonly teardownOps: TeardownPlatformOps
    readonly child?: ChildProcess | undefined
    readonly postUnlinkDirSyncPending?: boolean
    readonly proofPublishedBeforeUnlink?: boolean
  }): void {
    const owned: RetainedPartialCleanupOwner = {
      ownerService: this,
      dshHome: this.ops.dshHome(),
      leaseSet: entry.leaseSet,
      ...(entry.sentinel === undefined ? {} : { sentinel: entry.sentinel }),
      recordPath: entry.recordPath,
      record: entry.record,
      canonicalAppDataDir: entry.canonicalAppDataDir,
      liveRunStarted: entry.liveRunStarted,
      teardownOps: entry.teardownOps,
      ...(entry.child === undefined ? {} : { child: entry.child }),
      postUnlinkDirSyncPending: entry.postUnlinkDirSyncPending === true,
      proofPublishedBeforeUnlink: entry.proofPublishedBeforeUnlink === true,
      released: false,
    }
    this.retainedPartialCleanup = owned
    retainedPartialOwnersByAppData.set(owned.canonicalAppDataDir, owned)

    const triggerRetry = (): void => {
      if (owned.released) return
      void this.retryRetainedPartialCleanup(owned)
    }

    if (owned.child !== undefined && owned.child.exitCode === null && owned.child.signalCode === null) {
      owned.child.once('exit', triggerRetry)
      owned.child.once('close', triggerRetry)
    }

    if (this.disposed) return

    const retryIntervalMs = Math.min(250, Math.max(20, this.policy.helperShutdownGraceMs))
    let ticks = 0
    const retryTimer = setInterval(() => {
      if (owned.released || this.disposed) {
        clearInterval(retryTimer)
        if (owned.retryTimer === retryTimer) owned.retryTimer = undefined
        return
      }
      ticks += 1
      triggerRetry()
      if (ticks >= 24) {
        clearInterval(retryTimer)
        if (owned.retryTimer === retryTimer) owned.retryTimer = undefined
      }
    }, retryIntervalMs)
    retryTimer.unref()
    owned.retryTimer = retryTimer
  }

  private resolveRetryTeardownOps(entry: RetainedPartialCleanupOwner): TeardownPlatformOps {
    if (this === entry.ownerService) {
      return entry.teardownOps
    }
    if (this.ops.teardownOps === DEFAULT_DARWIN_TEARDOWN_SENTINEL_MARKER) {
      const sealed = deriveSealedAppBundlePaths(this.ops.execPath())
      return createDarwinTeardownPlatformOps({
        sentinelProbe: () => Promise.resolve(entry.sentinel?.isEof() ?? true),
        canonicalLockPath: entry.record.canonicalLockPath,
        ...(sealed === undefined ? {} : { sealedAppRoot: sealed.appRoot }),
      })
    }
    const sentinel = entry.sentinel
    return {
      ...this.ops.teardownOps,
      ...(sentinel === undefined ? {} : { probeSentinelEof: () => Promise.resolve(sentinel.isEof()) }),
    }
  }

  private async retryRetainedPartialCleanup(target?: RetainedPartialCleanupOwner): Promise<TeardownResult> {
    const entry = target ?? this.retainedPartialCleanup
    if (entry === undefined || entry.released) {
      return {
        confirmed: true,
        removedRecord: false,
        unpublishedQuiescent: true,
        ambiguousHoldersDetected: false,
        signalsSent: [],
        reason: 'no retained partial cleanup pending',
      }
    }
    if (entry.inFlight !== undefined) {
      return entry.inFlight
    }
    const task = (async (): Promise<TeardownResult> => {
      const opsToUse = this.resolveRetryTeardownOps(entry)
      if (
        entry.child !== undefined
        && entry.child.exitCode === null
        && entry.child.signalCode === null
        && entry.child.pid !== undefined
        && entry.child.pid !== process.pid
      ) {
        try { entry.child.kill('SIGKILL') } catch { /* ignore */ }
      }
      if (
        entry.sentinel !== undefined
        && !entry.sentinel.isEof()
        && (entry.child === undefined || entry.child.exitCode !== null || entry.child.signalCode !== null)
      ) {
        await new Promise<void>((r) => { setTimeout(r, 15) })
      }
      const combinedBudgetMs = (this.policy.helperHeartbeatMs * this.policy.helperHeartbeatMissLimit)
        + this.policy.helperShutdownGraceMs
      const proofState = { published: entry.proofPublishedBeforeUnlink }
      let res: TeardownResult

      if (entry.postUnlinkDirSyncPending) {
        /* Distinct fail-closed recovery ONLY for this owner's already-completed runId-matched unlink
           whose trailing directory fsync failed; still re-verifies child exit, sentinel EOF,
           absent active record, and durable bound proof before completing fsyncDirectory! */
        const childStillAlive = entry.child !== undefined
          && entry.child.exitCode === null
          && entry.child.signalCode === null
        if (childStillAlive || (entry.sentinel !== undefined && !entry.sentinel.isEof())) {
          return {
            confirmed: false,
            removedRecord: false,
            postUnlinkDirSyncFailed: true,
            unpublishedQuiescent: false,
            ambiguousHoldersDetected: false,
            signalsSent: [],
            reason: 'retained post-unlink cleanup still awaiting child exit and sentinel EOF',
          }
        }
        const diskCheck = await readActiveTeardownRecord(entry.recordPath, opsToUse)
        if (diskCheck.status !== 'absent') {
          return {
            confirmed: false,
            removedRecord: false,
            unpublishedQuiescent: false,
            ambiguousHoldersDetected: false,
            signalsSent: [],
            reason: 'unexpected active-teardown.json appeared during post-unlink directory fsync recovery',
          }
        }
        try {
          if (entry.proofPublishedBeforeUnlink) {
            const targetSid = entry.record.boundSessionId ?? entry.record.sessionId
            if (targetSid === undefined) {
              return {
                confirmed: false,
                removedRecord: false,
                postUnlinkDirSyncFailed: true,
                unpublishedQuiescent: false,
                ambiguousHoldersDetected: false,
                signalsSent: [],
                reason: `retained post-unlink cleanup for '${entry.record.runId}' lacks bound session identity`,
              }
            }
            const expectedHome = resolve(entry.dshHome)
            const proofRead = await readPendingTeardownConfirmation(entry.canonicalAppDataDir, entry.record.runId)
            if (proofRead.status === 'invalid') {
              return {
                confirmed: false,
                removedRecord: false,
                postUnlinkDirSyncFailed: true,
                unpublishedQuiescent: false,
                ambiguousHoldersDetected: false,
                signalsSent: [],
                reason: `retained pending confirmation proof for '${entry.record.runId}' is invalid (${proofRead.detail}); retaining locks fail-closed`,
              }
            }
            if (proofRead.status === 'ok') {
              const homeMatches = proofRead.record.dshHome === undefined
                || resolve(proofRead.record.dshHome) === expectedHome
              if (proofRead.record.sessionId !== targetSid || !homeMatches) {
                return {
                  confirmed: false,
                  removedRecord: false,
                  postUnlinkDirSyncFailed: true,
                  unpublishedQuiescent: false,
                  ambiguousHoldersDetected: false,
                  signalsSent: [],
                  reason: `retained pending confirmation proof for '${entry.record.runId}' does not match bound session '${targetSid}' or home; retaining locks fail-closed`,
                }
              }
            } else {
              /* status === 'absent': accept ONLY if bound SQLite row is already confirmed OR safely republish and re-verify! */
              const dbPath = join(this.ops.dshHome(), 'desktop-assist-actions.sqlite')
              const snap = await readAssistActionsSnapshotNonBlocking(dbPath, {
                busyTimeoutMs: this.policy.actionBusyTimeoutMs,
                hasAssistSessionTraces: true,
              })
              const alreadyConfirmed = snap.status === 'ok'
                && snap.tasks.some(t => t.sessionId === targetSid && t.teardownConfirmed)
              if (!alreadyConfirmed) {
                proofState.published = await this.publishBoundTeardownProofBeforeUnlink(
                  entry.record,
                  entry.canonicalAppDataDir,
                  { isLiveRun: true, liveRunStarted: entry.liveRunStarted },
                )
                const verified = await readPendingTeardownConfirmation(entry.canonicalAppDataDir, entry.record.runId)
                if (
                  verified.status !== 'ok'
                  || verified.record.sessionId !== targetSid
                  || (verified.record.dshHome !== undefined && resolve(verified.record.dshHome) !== expectedHome)
                ) {
                  return {
                    confirmed: false,
                    removedRecord: false,
                    postUnlinkDirSyncFailed: true,
                    unpublishedQuiescent: false,
                    ambiguousHoldersDetected: false,
                    signalsSent: [],
                    reason: `regenerated pending confirmation proof for '${entry.record.runId}' failed verification; retaining locks fail-closed`,
                  }
                }
              }
            }
          }
          await opsToUse.unlinkIfExists(entry.record.tokenPath)
          await opsToUse.fsyncDirectory(dirname(entry.recordPath))
          entry.postUnlinkDirSyncPending = false
          res = {
            confirmed: true,
            removedRecord: true,
            unpublishedQuiescent: false,
            ambiguousHoldersDetected: false,
            signalsSent: [],
            reason: 'retained post-unlink directory fsync confirmed',
          }
        } catch (error: unknown) {
          return {
            confirmed: false,
            removedRecord: false,
            postUnlinkDirSyncFailed: true,
            unpublishedQuiescent: false,
            ambiguousHoldersDetected: false,
            signalsSent: [],
            reason: `retained post-unlink directory fsync failed: ${error instanceof Error ? error.message : String(error)}`,
          }
        }
      } else {
        try {
          res = await teardownLiveAssistRun(
            entry.recordPath,
            entry.record,
            {
              deadlineMs: opsToUse.nowMs() + combinedBudgetMs,
              shutdownGraceMs: this.policy.helperShutdownGraceMs,
            },
            opsToUse,
            {
              onBeforeRemoveRecord: async (rec) => {
                const published = await this.publishBoundTeardownProofBeforeUnlink(rec, entry.canonicalAppDataDir, {
                  isLiveRun: true,
                  liveRunStarted: entry.liveRunStarted,
                })
                if (published) {
                  proofState.published = true
                  entry.proofPublishedBeforeUnlink = true
                }
              },
            },
          )
        } catch (error: unknown) {
          return {
            confirmed: false,
            removedRecord: false,
            unpublishedQuiescent: false,
            ambiguousHoldersDetected: false,
            signalsSent: [],
            reason: `retained partial teardown failed: ${error instanceof Error ? error.message : String(error)}`,
          }
        }
        if (res.postUnlinkDirSyncFailed === true) {
          entry.postUnlinkDirSyncPending = true
          return res
        }
        if (!res.confirmed) {
          return res
        }
      }

      /* Physical quiescence + durable bound proof handoff + record removal + dir fsync confirmed:
         release sentinel and lease set explicitly ONCE so no FileHandle or flock is ever orphaned! */
      if (!entry.released) {
        entry.released = true
        if (entry.retryTimer !== undefined) {
          clearInterval(entry.retryTimer)
          entry.retryTimer = undefined
        }
        entry.sentinel?.closeRead()
        try { await entry.leaseSet.release() } catch { /* already closed */ }
        if (retainedPartialOwnersByAppData.get(entry.canonicalAppDataDir) === entry) {
          retainedPartialOwnersByAppData.delete(entry.canonicalAppDataDir)
        }
        if (entry.ownerService.retainedPartialCleanup === entry) {
          entry.ownerService.retainedPartialCleanup = undefined
        }
      }
      if (proofState.published || entry.record.sessionId !== undefined || entry.record.boundSessionId !== undefined) {
        const dbFlush = await this.flushPendingDbConfirmations(Math.max(400, this.policy.actionBusyTimeoutMs * 4))
        if (!dbFlush.allCommitted) {
          this.schedulePendingConfirmationRetry()
          return {
            ...res,
            confirmed: false,
            reason: `physical teardown confirmed, but ${String(dbFlush.pendingCount)} durable SQLite teardown confirmation(s) remain pending (${dbFlush.lastError ?? 'SQLITE_BUSY'})`,
          }
        }
      }
      return res
    })().finally(() => {
      if (entry.inFlight === task) {
        entry.inFlight = undefined
      }
    })
    entry.inFlight = task
    return task
  }

  /**
   * Reconcile any surviving `active-teardown.json` before permitting a new assistance launch.
   * Joins any outstanding in-process retained owner for the same canonical app directory and
   * `dshHome` so replacement services can recover after disposal, timer exhaustion, or a
   * trailing post-unlink directory `fsync` fault while retaining exclusion until durable evidence.
   * @returns {@link TeardownResult} from bounded replacement reconciliation.
   */
  async reconcilePendingRun(): Promise<TeardownResult> {
    const canonicalAppData = resolveCanonicalAssistAppDataDirectory(this.ops.env())
    const ownedEntry = this.retainedPartialCleanup
      ?? (canonicalAppData !== undefined ? retainedPartialOwnersByAppData.get(canonicalAppData) : undefined)
    if (ownedEntry !== undefined && !ownedEntry.released) {
      if (
        canonicalAppData === undefined
        || ownedEntry.canonicalAppDataDir !== canonicalAppData
        || resolve(ownedEntry.dshHome) !== resolve(this.ops.dshHome())
      ) {
        return {
          confirmed: false,
          removedRecord: false,
          unpublishedQuiescent: false,
          ambiguousHoldersDetected: false,
          signalsSent: [],
          reason: 'unresolved retained partial cleanup belongs to a different app data directory or dshHome',
        }
      }
      const retainedRes = await this.retryRetainedPartialCleanup(ownedEntry)
      if (!retainedRes.confirmed) {
        return retainedRes
      }
    }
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
    const sealed = deriveSealedAppBundlePaths(this.ops.execPath())
    const opsToUse = this.ops.teardownOps === DEFAULT_DARWIN_TEARDOWN_SENTINEL_MARKER
      ? createDarwinTeardownPlatformOps({
        canonicalLockPath: lockFilePath(canonicalAppData),
        ...(sealed === undefined ? {} : { sealedAppRoot: sealed.appRoot }),
      })
      : this.ops.teardownOps
    const recordPath = activeTeardownPath(canonicalAppData)
    const physResult = await reconcileReplacementTeardown(
      recordPath,
      this.policy.replacementReconcileAttemptMs,
      opsToUse,
      {
        onBeforeRemoveRecord: async (record) => {
          await this.publishBoundTeardownProofBeforeUnlink(record, canonicalAppData, { isLiveRun: false })
        },
      },
    )
    if (!physResult.confirmed) {
      return physResult
    }
    const dbFlush = await this.flushPendingDbConfirmations(Math.max(400, this.policy.actionBusyTimeoutMs * 4))
    if (!dbFlush.allCommitted) {
      this.schedulePendingConfirmationRetry()
      return {
        ...physResult,
        confirmed: false,
        reason: `physical teardown confirmed, but ${String(dbFlush.pendingCount)} durable SQLite teardown confirmation(s) remain pending (${dbFlush.lastError ?? 'SQLITE_BUSY'})`,
      }
    }
    return physResult
  }

  /**
   * Non-prompting inspection of platform, sealed bundle, carrier ancestry, shell liveness, and policy.
   * @param signingMode - signature verification policy.
   * @param expectedTeamId - expected Apple Team ID for public builds.
   * @returns structured {@link DesktopAssistCarrierReadiness}.
   */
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

    let shellLivenessChannelAttached = this.ops.shellLivenessChannel !== undefined
    if (!shellLivenessChannelAttached && sealed !== undefined && carrierAncestryVerified) {
      const resolver = this.ops.resolveAxCarrierLiveness ?? createDarwinAxCarrierLivenessChannel
      const probed = resolver(sealed, signingMode, expectedTeamId, this.policy.helperHeartbeatMs)
      if (probed !== undefined) {
        shellLivenessChannelAttached = true
        probed.dispose?.()
      }
    }
    if (!shellLivenessChannelAttached) {
      blockers.push(
        'No authenticated upstream Tauri shell liveness channel is available (direct AX ancestor probe unavailable or refused; refusing to forge shell_pong)',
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
   * Attempt one supervised assistance launch using strictly sealed bundle paths, Host-owned canonical+legacy
   * `flock` lease set, real Unix socketpair sentinel, exclusive token file, `--setpgid-exec` isolated
   * supervisor PGID (no `detached`/`setsid`), 3-phase `active-teardown.json` publication, and verified
   * `helper_published` handshake BEFORE returning `{ ok: true }`.
   * Reserves an in-flight cancellation slot before the first `await` so plugin disposal at any point
   * aborts launch cleanly, releases partial resources, and joins teardown before returning.
   * @param request - supervised assistance launch request.
   * @returns refusal code or live supervised run handle ({@link DesktopAssistLaunchOutcome}).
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
    if (this.activeRun !== undefined || this.inFlightLaunch !== undefined || this.unresolvedRecovery !== undefined) {
      return { ok: false, code: 'TASK_ALREADY_ACTIVE', reason: 'Another assistance run, launch, or unresolved recovery is already active' }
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

    const ownShellChannel = this.ops.shellLivenessChannel === undefined
    const shellChannel = this.ops.shellLivenessChannel
      ?? (this.ops.resolveAxCarrierLiveness ?? createDarwinAxCarrierLivenessChannel)(
        sealed,
        signingMode,
        request.expectedTeamId,
        this.policy.helperHeartbeatMs,
      )
    if (shellChannel === undefined) {
      return {
        ok: false,
        code: 'CARRIER_SHELL_LIVENESS_UNAVAILABLE',
        reason: 'Refusing launch fail-closed: no authentic upstream Tauri shell liveness channel is available; forging shell_pong is forbidden',
      }
    }

    const rawAllowedDocs = request.allowedDocuments
    const canonicalAllowedDocuments: string[] = []
    if (rawAllowedDocs === undefined || rawAllowedDocs.length === 0) {
      if (ownShellChannel) shellChannel.dispose?.()
      return {
        ok: false,
        code: 'INVALID_DOCUMENT_SCOPE',
        reason: 'Refusing launch fail-closed: allowedDocuments must list at least one canonical document URI or absolute path (empty scope never grants all windows)',
      }
    }
    for (const entry of rawAllowedDocs) {
      const canonical = canonicalizeDocumentScopeIdentity(entry)
      if (canonical === undefined) {
        if (ownShellChannel) shellChannel.dispose?.()
        return {
          ok: false,
          code: 'INVALID_DOCUMENT_SCOPE',
          reason: `Refusing launch fail-closed: allowedDocuments entry '${entry}' is not an unambiguous canonical document URI or absolute path`,
        }
      }
      canonicalAllowedDocuments.push(canonical)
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
      if (ownShellChannel) shellChannel.dispose?.()
      return {
        ok: false,
        code: 'ROUTE_UNAPPROVED',
        reason: error instanceof Error ? error.message : String(error),
      }
    }

    /* Reserve synchronous cancellable in-flight launch slot BEFORE the very first await! */
    let cancelled = false
    let onCancelCallback: (() => void) | undefined
    let resolveSettled!: () => void
    const settledPromise = new Promise<void>((r) => { resolveSettled = r })
    const inFlight = {
      cancel: () => {
        cancelled = true
        onCancelCallback?.()
      },
      settled: settledPromise,
    }
    this.inFlightLaunch = inFlight

    let leaseSet: DesktopLeaseSet | undefined
    let tokenHandle: Awaited<ReturnType<typeof createRunTokenFile>> | undefined
    let createdTokenPath: string | undefined
    let sentinel: SentinelSocketPair | undefined
    let recordPublished = false
    let recordPath = activeTeardownPath(canonicalAppDataDir)
    let currentRecord: ActiveTeardownRecord | undefined
    let recordPublishChain: Promise<void> = Promise.resolve()
    let pendingBoundSessionId: string | undefined
    let activeSessionId: string | undefined
    let startConfirmedSeen = false
    let handshakeAccepted = false
    let child: ChildProcess | undefined
    let disposePong: (() => void) | undefined
    let disposeClosed: (() => void) | undefined
    let runTeardownOps: TeardownPlatformOps | undefined
    let hostWatchdogTimer: ReturnType<typeof setInterval> | undefined

    const cleanupPartial = async (): Promise<void> => {
      if (hostWatchdogTimer !== undefined) {
        clearInterval(hostWatchdogTimer)
        hostWatchdogTimer = undefined
      }
      disposePong?.()
      disposeClosed?.()
      if (ownShellChannel) shellChannel.dispose?.()
      if (tokenHandle !== undefined) {
        const th = tokenHandle
        tokenHandle = undefined
        try { await th.close() } catch { /* ignore */ }
      }
      if (sentinel !== undefined) {
        sentinel.closeWrite()
      }
      if (
        child !== undefined
        && child.exitCode === null
        && child.signalCode === null
        && child.pid !== undefined
        && child.pid !== process.pid
      ) {
        const dyingChild = child
        const waitChildExit = new Promise<void>((resolveWait) => {
          const t = setTimeout(() => { resolveWait() }, 250)
          t.unref()
          dyingChild.once('exit', () => { clearTimeout(t); resolveWait() })
          dyingChild.once('close', () => { clearTimeout(t); resolveWait() })
        })
        try { dyingChild.kill('SIGKILL') } catch { /* already exited */ }
        await waitChildExit
      }
      /* Give the kernel/Node socketpair reader one tick to observe EOF from the closed child sentinel fd. */
      if (sentinel !== undefined && !sentinel.isEof()) {
        await new Promise<void>((r) => { setTimeout(r, 20) })
      }
      /* Serialize any queued active-teardown.json writes BEFORE partial teardown! */
      await recordPublishChain
      let allowLeaseRelease = true
      if (recordPublished && currentRecord !== undefined) {
        const opsToUse = runTeardownOps ?? this.ops.teardownOps
        const combinedBudgetMs = (this.policy.helperHeartbeatMs * this.policy.helperHeartbeatMissLimit)
          + this.policy.helperShutdownGraceMs
        const recordForPartial: ActiveTeardownRecord = {
          ...currentRecord,
          ...(pendingBoundSessionId === undefined ? {} : { boundSessionId: pendingBoundSessionId }),
          ...(activeSessionId === undefined ? {} : { sessionId: activeSessionId }),
        }
        const proofState = { published: false }
        let postUnlinkDirSyncPending = false
        try {
          const partialResult = await teardownLiveAssistRun(
            recordPath,
            recordForPartial,
            {
              deadlineMs: opsToUse.nowMs() + combinedBudgetMs,
              shutdownGraceMs: this.policy.helperShutdownGraceMs,
            },
            opsToUse,
            {
              onBeforeRemoveRecord: async (rec) => {
                /* Use the EXACT same bound-owner proof handoff as live stop() and cold reconcilePendingRun()!
                   If handoff fails, teardownLiveAssistRun retains active-teardown.json fail-closed. */
                proofState.published = await this.publishBoundTeardownProofBeforeUnlink(rec, canonicalAppDataDir, {
                  isLiveRun: true,
                  liveRunStarted: handshakeAccepted || startConfirmedSeen,
                })
              },
            },
          )
          if (partialResult.confirmed && (proofState.published || activeSessionId !== undefined)) {
            const dbFlush = await this.flushPendingDbConfirmations(Math.max(400, this.policy.actionBusyTimeoutMs * 4))
            if (!dbFlush.allCommitted) {
              this.schedulePendingConfirmationRetry()
            }
          }
          postUnlinkDirSyncPending = partialResult.postUnlinkDirSyncFailed === true
          allowLeaseRelease = partialResult.confirmed
        } catch {
          allowLeaseRelease = false
        }
        if (!allowLeaseRelease && leaseSet !== undefined) {
          /* Transfer unresolved lease, sentinel, and exact run-bound ownership to a retryable
             owner registered by canonicalAppDataDir so same or fresh services can recover cleanly! */
          const retainedLease = leaseSet
          const retainedSentinel = sentinel
          leaseSet = undefined
          sentinel = undefined
          this.retainPartialCleanupOwnership({
            leaseSet: retainedLease,
            ...(retainedSentinel === undefined ? {} : { sentinel: retainedSentinel }),
            recordPath,
            record: recordForPartial,
            canonicalAppDataDir,
            liveRunStarted: handshakeAccepted || startConfirmedSeen,
            teardownOps: opsToUse,
            ...(child === undefined ? {} : { child }),
            postUnlinkDirSyncPending,
            proofPublishedBeforeUnlink: proofState.published,
          })
          return
        }
      } else if (createdTokenPath !== undefined) {
        /* Unlink unpublished token file so setup exceptions leave zero stray tokens on disk! */
        try { await unlink(createdTokenPath) } catch { /* absent */ }
      }
      sentinel?.closeRead()
      if (leaseSet !== undefined && allowLeaseRelease) {
        const ls = leaseSet
        leaseSet = undefined
        try { await ls.release() } catch { /* ignore */ }
      }
    }

    const isAborted = (): boolean => this.disposed || cancelled

    try {
      /* 1. Reconcile any surviving active-teardown.json BEFORE creating a new run! */
      const prior = await this.reconcilePendingRun()
      if (isAborted()) {
        await cleanupPartial()
        return { ok: false, code: 'LAUNCH_FAILED', reason: 'DesktopAssistService was disposed during prior-run reconciliation' }
      }
      if (!prior.confirmed) {
        await cleanupPartial()
        return {
          ok: false,
          code: 'PRIOR_RUN_RECONCILIATION_BLOCKED',
          reason: `Refusing launch until prior run teardown confirms: ${prior.reason}`,
        }
      }

      const runId = `assist_${randomUUID()}`
      const runTicketId = randomUUID()
      const boundSessionId = `sess_${runTicketId}`
      pendingBoundSessionId = boundSessionId
      recordPath = activeTeardownPath(canonicalAppDataDir)
      const tokenPath = launchTokenPath(canonicalAppDataDir, runId)
      /* Keep Unix socket path short (< 32 bytes) in /tmp independent of HOME / Application Support length (macOS SUN_LEN=104). */
      const sentinelSockPath = `/tmp/octs-${randomUUID().replaceAll('-', '').slice(0, 14)}.s`
      const canonicalLockPath = lockFilePath(canonicalAppDataDir)

      /* 2. Host acquires canonical + legacy override locks BEFORE publishing pending-spawn! */
      try {
        leaseSet = await acquireDesktopLeaseSet(canonicalLockPath, this.legacyLockPaths)
      } catch (error: unknown) {
        await cleanupPartial()
        return {
          ok: false,
          code: 'LAUNCH_FAILED',
          reason: `Failed to acquire shared desktop lease set: ${error instanceof Error ? error.message : String(error)}`,
        }
      }
      if (isAborted()) {
        await cleanupPartial()
        return { ok: false, code: 'LAUNCH_FAILED', reason: 'DesktopAssistService was disposed after acquiring lease' }
      }

      /* 3. Create exclusive token file and real Unix socketpair sentinel (catching ALL exceptions to unwind lock/token)! */
      try {
        tokenHandle = await createRunTokenFile(tokenPath)
        createdTokenPath = tokenPath
        sentinel = await createSentinelSocketPair(sentinelSockPath)
      } catch (error: unknown) {
        await cleanupPartial()
        return {
          ok: false,
          code: 'LAUNCH_FAILED',
          reason: `Failed to prepare run token or sentinel socket: ${error instanceof Error ? error.message : String(error)}`,
        }
      }
      if (isAborted()) {
        await cleanupPartial()
        return { ok: false, code: 'LAUNCH_FAILED', reason: 'DesktopAssistService was disposed before publishing pending-spawn' }
      }

      const boundSentinel = sentinel
      const probeBoundSentinelEof = (): Promise<boolean> => boundSentinel.waitForEof(100)
      runTeardownOps = this.ops.teardownOps === DEFAULT_DARWIN_TEARDOWN_SENTINEL_MARKER
        ? createDarwinTeardownPlatformOps({
          sentinelProbe: probeBoundSentinelEof,
          canonicalLockPath,
          sealedAppRoot: sealed.appRoot,
        })
        : {
          ...this.ops.teardownOps,
          probeSentinelEof: probeBoundSentinelEof,
        }

      const pendingRecord: ActiveTeardownRecord = {
        schemaVersion: 1,
        runId,
        boundSessionId,
        phase: 'pending-spawn',
        createdAtMs: Date.now(),
        canonicalLockPath,
        legacyLockPaths: [...this.legacyLockPaths],
        tokenPath,
        tokenDev: tokenHandle.dev,
        tokenInode: tokenHandle.ino,
      }
      await publishActiveTeardownRecord(recordPath, pendingRecord, runTeardownOps)
      recordPublished = true
      currentRecord = pendingRecord

      if (isAborted()) {
        await cleanupPartial()
        return { ok: false, code: 'LAUNCH_FAILED', reason: 'DesktopAssistService was disposed after publishing pending-spawn' }
      }

      /* 4. Spawn sealed assist-supervisor.js inside its own subordinate PGID via `--setpgid-exec` (NO detached/setsid!). */
      const childEnv: NodeJS.ProcessEnv = {
        OCTOPUS_APP_DATA: canonicalAppDataDir,
        DSH_HOME: this.ops.dshHome(),
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      }
      // stdio layout: 0=ignore, 1=pipe, 2=pipe, 3=control-in, 4=status-out, 5=tokenFd, 6=sentinelWrite, 7=leaseFd, 8+=legacyFds
      const stdio: Array<'pipe' | 'ignore' | number | Socket> = [
        'ignore',
        'pipe',
        'pipe',
        'pipe',
        'pipe',
        tokenHandle.fd,
        sentinel.writeSocket,
        ...leaseSet.fds,
      ]
      const keepFds: number[] = [3, 4, 5, 6]
      const supervisorArgs: string[] = [
        sealed.supervisorEntry,
        '--supervised-control-fd', '3',
        '--status-fd', '4',
        '--token-fd', '5',
        '--sentinel-write-fd', '6',
        '--lease-fd', '7',
      ]
      keepFds.push(7)
      for (let i = 1; i < leaseSet.fds.length; i += 1) {
        const legacyFdNum = 7 + i
        keepFds.push(legacyFdNum)
        supervisorArgs.push('--legacy-lock-fd', String(legacyFdNum))
      }

      const setpgidExecArgs: string[] = [
        '--setpgid-exec',
        '--signing-mode', signingMode,
        ...(request.expectedTeamId === undefined ? [] : ['--team-id', request.expectedTeamId]),
        ...keepFds.flatMap(fd => ['--keep-fd', String(fd)]),
        '--',
        sealed.nodePath,
        ...supervisorArgs,
      ]

      child = spawn(sealed.helperPath, setpgidExecArgs, {
        stdio,
        detached: false,
        env: childEnv,
      })
      let spawnError: Error | undefined
      child.on('error', (err: Error) => {
        spawnError = err
      })

      /* Immediately close Host's own copies of tokenFd and sentinelWriteFd right after spawn! */
      const thAfterSpawn = tokenHandle
      tokenHandle = undefined
      await thAfterSpawn.close()
      sentinel.closeWrite()

      const supervisorPid = child.pid ?? 0
      const hostPgid = queryHostPgid()
      let supProbe = supervisorPid > 0 ? runTeardownOps.inspectProcess(supervisorPid) : undefined
      const pgidPollStartMs = Date.now()
      const maxMissingProbeMs = Math.min(200, this.policy.helperHandshakeTimeoutMs)
      const maxTransitionMs = Math.max(maxMissingProbeMs, this.policy.helperHandshakeTimeoutMs)
      while (
        spawnError === undefined
        && supervisorPid > 0
        && (supProbe === undefined || supProbe.pgid === hostPgid || supProbe.pgid !== supervisorPid)
        && Date.now() - pgidPollStartMs < (supProbe === undefined ? maxMissingProbeMs : maxTransitionMs)
        && child.exitCode === null
      ) {
        await new Promise((r) => { setTimeout(r, 10) })
        supProbe = runTeardownOps.inspectProcess(supervisorPid)
      }

      if (
        spawnError !== undefined
        || supervisorPid <= 0
        || supProbe === undefined
        || supProbe.pgid === hostPgid
        || supProbe.pgid !== supervisorPid
      ) {
        await cleanupPartial()
        return {
          ok: false,
          code: 'LAUNCH_FAILED',
          reason: spawnError !== undefined
            ? `Failed to spawn supervised helper: ${spawnError.message}`
            : `Supervisor failed to establish isolated subordinate PGID (pid=${String(supervisorPid)}, pgid=${String(supProbe?.pgid ?? -1)}, hostPgid=${String(hostPgid)})`,
        }
      }

      const spawnedRecord: ActiveTeardownRecord = {
        ...pendingRecord,
        phase: 'supervisor-spawned',
        supervisorPid,
        supervisorPgid: supProbe.pgid,
        supervisorStartTime: supProbe.startTime,
        supervisorPath: supProbe.executablePath,
      }
      await publishActiveTeardownRecord(recordPath, spawnedRecord, runTeardownOps)
      currentRecord = spawnedRecord

      /* Serialize all subsequent active-teardown.json updates (helper-published + sessionId enrichment)
         so concurrent handshake_ready and helper_published events can never drop sessionId on disk! */
      const enqueueRecordPublish = (
        mutate: (latest: ActiveTeardownRecord) => ActiveTeardownRecord,
      ): Promise<void> => {
        const nextTask = recordPublishChain.then(async () => {
          if (currentRecord === undefined || runTeardownOps === undefined) return
          const updated = mutate(currentRecord)
          await publishActiveTeardownRecord(recordPath, updated, runTeardownOps)
          currentRecord = updated
        })
        recordPublishChain = nextTask.catch(() => { /* keep chain usable for later teardown */ })
        return nextTask
      }

      if (isAborted()) {
        await cleanupPartial()
        return { ok: false, code: 'LAUNCH_FAILED', reason: 'DesktopAssistService was disposed after spawning supervisor' }
      }

      const controlStream = child.stdio[3]
      const statusStream = child.stdio[4]
      if (controlStream && 'on' in controlStream) {
        controlStream.on('error', () => { /* ignore async EPIPE if supervisor exits before write completes */ })
      }
      const sendControl = (payload: Record<string, unknown>): void => {
        if (controlStream && 'write' in controlStream && !controlStream.destroyed) {
          try {
            controlStream.write(`${JSON.stringify(payload)}\n`)
          } catch {
            /* ignore synchronous write error on closing pipe */
          }
        }
      }

      const spawnedChild = child
      let supervisorStderrTail = ''
      spawnedChild.stdout?.on('error', () => { /* ignore */ })
      spawnedChild.stdout?.on('data', () => { /* drain stdout so pipe never blocks */ })
      spawnedChild.stderr?.on('error', () => { /* ignore */ })
      spawnedChild.stderr?.on('data', (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        const cleaned = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, ' ')
        supervisorStderrTail = (supervisorStderrTail + cleaned).slice(-1_024)
      })
      const verifiedSupPgid = supProbe.pgid
      const exited = new Promise<number>((resolveExit) => {
        let resolved = false
        let exitCodeVal: number | undefined
        let closeFallbackTimer: ReturnType<typeof setTimeout> | undefined
        const finish = (code: number): void => {
          if (resolved) return
          resolved = true
          if (closeFallbackTimer !== undefined) {
            clearTimeout(closeFallbackTimer)
            closeFallbackTimer = undefined
          }
          resolveExit(code)
        }
        spawnedChild.once('error', () => { finish(1) })
        spawnedChild.once('exit', (code) => {
          exitCodeVal = code ?? 1
          /* Wait briefly for stdio ('close') so buffered status-fd errors and stderr flush first. */
          /* v8 ignore start -- real child_process closes stdio right after exit; fallback guards hung pipes */
          closeFallbackTimer = setTimeout(() => { finish(exitCodeVal ?? 1) }, 50)
          closeFallbackTimer.unref()
          /* v8 ignore stop */
        })
        spawnedChild.once('close', (code) => { finish(code ?? exitCodeVal ?? 1) })
      })

      let resolveHandshakeReady!: (v: DesktopAssistHandshakeResult) => void
      const handshakeReady = new Promise<DesktopAssistHandshakeResult>((r) => {
        resolveHandshakeReady = r
      })
      let handshakeReadySettled = false
      const settleHandshakeReady = (v: DesktopAssistHandshakeResult): void => {
        if (handshakeReadySettled) return
        handshakeReadySettled = true
        resolveHandshakeReady(v)
      }

      const CANONICAL_UINT64_DECIMAL_RE = /^(0|[1-9][0-9]{0,19})$/
      const POSITIVE_UINT64_DECIMAL_RE = /^[1-9][0-9]{0,19}$/
      const MAX_UINT64 = 18_446_744_073_709_551_615n
      const telemetryEnabled = request.internalQualificationTelemetry === true
        && signingMode === 'internal-adhoc'
        && request.targetPid > 1
        && request.targetBundleId.trim().length > 0
      const monotonicPositiveNs = (): string => {
        const ns = process.hrtime.bigint()
        return (ns > 0n ? ns : 1n).toString()
      }
      let helperPublishedSeen = false
      let publishedHelperPid: number | undefined
      let verifiedWorkerPid: number | undefined
      let latestControlGeneration = 0
      let watchdogRevokedRun = false
      let nativeStopSeen = false
      let nativePaused = false
      let supervisorErrorSeen = false
      let lastNativeMonotonicNs = -1n
      let lastNativeRevocationSeq = -1
      let lastNativeEventKey: string | undefined
      let handshakeSeen = false
      let handshakeFailedError: string | undefined
      let linkageViolatedError: string | undefined
      let terminalResultReceived = false
      let terminalResultSettled = false
      let terminalResult: DesktopAssistTerminalResult | undefined
      const activeBarTranscriptions = new Map<string, {
        readonly controller: AbortController
        readonly timer: ReturnType<typeof setTimeout>
        timedOut: boolean
        cancelled: boolean
      }>()
      const abortAllBarTranscriptions = (): void => {
        for (const entry of activeBarTranscriptions.values()) {
          entry.cancelled = true
          clearTimeout(entry.timer)
          entry.controller.abort()
        }
        activeBarTranscriptions.clear()
      }
      const buildTelemetryEnvelope = (
        rawMonotonicNs: unknown,
        rawControlGeneration?: unknown,
      ): DesktopAssistTelemetryEnvelope | undefined => {
        if (!telemetryEnabled || publishedHelperPid === undefined || publishedHelperPid <= 1) return undefined
        if (typeof rawMonotonicNs !== 'string' || !POSITIVE_UINT64_DECIMAL_RE.test(rawMonotonicNs)) return undefined
        if (BigInt(rawMonotonicNs) > MAX_UINT64) return undefined
        let controlGeneration = latestControlGeneration
        if (
          typeof rawControlGeneration === 'number'
          && Number.isSafeInteger(rawControlGeneration)
          && rawControlGeneration >= 0
        ) {
          controlGeneration = Math.max(controlGeneration, rawControlGeneration)
          latestControlGeneration = controlGeneration
        }
        const wPid = verifiedWorkerPid
        const identityBound = handshakeAccepted
          && wPid !== undefined
          && wPid > 1
          && activeSessionId === boundSessionId
        return {
          runId,
          identityBound,
          ...(identityBound ? { sessionId: boundSessionId, workerPid: wPid } : {}),
          controlGeneration,
          helperPid: publishedHelperPid,
          monotonicNs: rawMonotonicNs,
        }
      }
      let resolveTerminalResult!: (res: DesktopAssistTerminalResult | undefined) => void
      const resultPromise = new Promise<DesktopAssistTerminalResult | undefined>((res) => {
        resolveTerminalResult = res
      })
      const settleTerminalResult = (res: DesktopAssistTerminalResult | undefined): void => {
        if (terminalResultSettled) return
        terminalResultSettled = true
        terminalResult = res
        resolveTerminalResult(res)
      }
      const abortOnLinkageViolation = (code: string, detail: string): void => {
        if (linkageViolatedError === undefined) {
          linkageViolatedError = detail
        }
        if (handshakeFailedError === undefined) {
          handshakeFailedError = detail
        }
        sendControl({ type: 'stop' })
        if (controlStream && 'end' in controlStream) controlStream.end()
        hostStopRef.current?.()
        settleHandshakeReady({
          ok: false,
          code,
          error: detail,
        })
        settleTerminalResult({
          sessionId: boundSessionId,
          outcome: 'failed',
          verifiedEdits: 0,
          summary: '',
          error: detail,
        })
      }
      const validateNativeSequence = (
        rawMonotonic: unknown,
        rawRevocation: unknown,
        dedupKey: string,
        requireFreshGeneration: boolean,
      ): { readonly monotonicNs: string; readonly revocationSeq: number } | undefined => {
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
        lastNativeMonotonicNs = monotonicBig
        lastNativeRevocationSeq = rawRevocation
        lastNativeEventKey = compositeKey
        return { monotonicNs: rawMonotonic, revocationSeq: rawRevocation }
      }
      const isControlAction = (value: unknown): value is DesktopAssistControlAction => (
        value === 'next'
        || value === 'takeover'
        || value === 'resume'
        || value === 'stop'
        || value === 'observer_pause'
        || value === 'barge_in_pause'
      )

      /* 5. Wait for verified `helper_published` on status-fd within helperHandshakeTimeoutMs BEFORE admitting launch! */
      const helperPublishedPromise = new Promise<
        | { readonly ok: true; readonly helperPid: number; readonly helperPgid: number; readonly helperPath: string }
        | { readonly ok: false; readonly reason: string }
      >((resolvePub) => {
        let settledPub = false
        const finishPub = (v:
          | { readonly ok: true; readonly helperPid: number; readonly helperPgid: number; readonly helperPath: string }
          | { readonly ok: false; readonly reason: string }): void => {
          if (settledPub) return
          settledPub = true
          clearTimeout(pubTimer)
          resolvePub(v)
        }
        onCancelCallback = () => {
          finishPub({ ok: false, reason: 'DesktopAssistService was disposed while awaiting helper handshake' })
        }
        const pubTimer = setTimeout(() => {
          finishPub({ ok: false, reason: `Supervisor did not publish verified helper within ${String(this.policy.helperHandshakeTimeoutMs)} ms` })
        }, this.policy.helperHandshakeTimeoutMs)
        pubTimer.unref()

        const isStatusTerminal = (): boolean => (
          linkageViolatedError !== undefined
          || supervisorErrorSeen
          || terminalResultReceived
          || terminalResultSettled
        )
        const rejectStatusViolation = (code: string, detail: string): void => {
          finishPub({ ok: false, reason: detail })
          abortOnLinkageViolation(code, detail)
        }

        if (statusStream && 'on' in statusStream) {
          const statusRl = createInterface({ input: statusStream as NodeJS.ReadableStream, crlfDelay: Infinity })
          statusRl.on('line', (line) => {
            if (line.trim() === '') return
            let parsed: unknown
            try { parsed = JSON.parse(line) } catch { return }
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
            const ev = parsed as Record<string, unknown>
            if (ev.type === 'helper_published') {
              if (helperPublishedSeen || isStatusTerminal()) return
              const hp = typeof ev.helperPid === 'number' ? ev.helperPid : -1
              const hpg = typeof ev.helperPgid === 'number' ? ev.helperPgid : -1
              const hpath = typeof ev.helperPath === 'string' ? ev.helperPath : sealed.helperPath
              if (hp > 1 && hpg === hp && hpg !== hostPgid && hpg !== verifiedSupPgid) {
                helperPublishedSeen = true
                publishedHelperPid = hp
                finishPub({ ok: true, helperPid: hp, helperPgid: hpg, helperPath: hpath })
              } else {
                finishPub({ ok: false, reason: `Invalid helper_published identity (pid=${String(hp)}, pgid=${String(hpg)})` })
              }
            } else if (ev.type === 'native_start_confirmed') {
              if (isStatusTerminal()) {
                rejectStatusViolation(
                  'NATIVE_EVENT_PROTOCOL_VIOLATION',
                  'native_start_confirmed arrived after terminal error or result',
                )
                return
              }
              if (!helperPublishedSeen || startConfirmedSeen || handshakeSeen || nativeStopSeen) {
                rejectStatusViolation(
                  'NATIVE_EVENT_PROTOCOL_VIOLATION',
                  'duplicate or out-of-order native_start_confirmed event',
                )
                return
              }
              const coords = validateNativeSequence(ev.monotonicNs, ev.revocationSeq, 'native_start_confirmed', false)
              if (coords === undefined) {
                rejectStatusViolation(
                  'NATIVE_EVENT_PROTOCOL_VIOLATION',
                  'invalid or non-monotonic native_start_confirmed sequence metadata',
                )
                return
              }
              startConfirmedSeen = true
              latestControlGeneration = Math.max(latestControlGeneration, coords.revocationSeq)
              void enqueueRecordPublish(latest => ({
                ...latest,
                startConfirmed: true,
              }))
              request.onEvent?.({
                type: 'native_start_confirmed',
                monotonicNs: coords.monotonicNs,
                revocationSeq: coords.revocationSeq,
              })
            } else if (ev.type === 'control_event') {
              if (isStatusTerminal()) {
                rejectStatusViolation(
                  'NATIVE_EVENT_PROTOCOL_VIOLATION',
                  'control_event arrived after terminal error or result',
                )
                return
              }
              const action = ev.action
              if (!isControlAction(action)) {
                rejectStatusViolation(
                  'NATIVE_EVENT_PROTOCOL_VIOLATION',
                  'unsupported control_event action from helper',
                )
                return
              }
              if (!helperPublishedSeen || nativeStopSeen) {
                rejectStatusViolation(
                  'NATIVE_EVENT_PROTOCOL_VIOLATION',
                  `out-of-order control_event (${action})`,
                )
                return
              }
              if (action !== 'stop' && !startConfirmedSeen) {
                rejectStatusViolation(
                  'NATIVE_EVENT_PROTOCOL_VIOLATION',
                  `control_event (${action}) arrived before native_start_confirmed`,
                )
                return
              }
              if (action === 'next') {
                if (!handshakeSeen || request.mode !== 'guide' || nativePaused) {
                  rejectStatusViolation(
                    'NATIVE_EVENT_PROTOCOL_VIOLATION',
                    `invalid control_event (next) for mode=${request.mode}, ready=${String(handshakeSeen)}, paused=${String(nativePaused)}`,
                  )
                  return
                }
              } else if (action === 'takeover') {
                if (request.mode !== 'edit' || nativePaused) {
                  rejectStatusViolation(
                    'NATIVE_EVENT_PROTOCOL_VIOLATION',
                    `invalid control_event (takeover) for mode=${request.mode}, paused=${String(nativePaused)}`,
                  )
                  return
                }
              } else if (action === 'observer_pause') {
                if (nativePaused) {
                  rejectStatusViolation(
                    'NATIVE_EVENT_PROTOCOL_VIOLATION',
                    'duplicate control_event (observer_pause) while already paused',
                  )
                  return
                }
              } else if (action === 'barge_in_pause') {
                if (nativePaused) {
                  rejectStatusViolation(
                    'NATIVE_EVENT_PROTOCOL_VIOLATION',
                    'duplicate control_event (barge_in_pause) while already paused',
                  )
                  return
                }
              } else if (action === 'resume') {
                if (!handshakeSeen || !nativePaused) {
                  rejectStatusViolation(
                    'NATIVE_EVENT_PROTOCOL_VIOLATION',
                    `invalid control_event (resume) for ready=${String(handshakeSeen)}, paused=${String(nativePaused)}`,
                  )
                  return
                }
              }
              const requireFreshGeneration = action === 'observer_pause'
                || action === 'takeover'
                || action === 'barge_in_pause'
                || action === 'resume'
              const coords = validateNativeSequence(
                ev.monotonicNs,
                ev.revocationSeq,
                `control_event:${action}`,
                requireFreshGeneration,
              )
              if (coords === undefined) {
                rejectStatusViolation(
                  'NATIVE_EVENT_PROTOCOL_VIOLATION',
                  `invalid, duplicate, or non-monotonic control_event (${action}) sequence metadata`,
                )
                return
              }
              if (action === 'stop') {
                nativeStopSeen = true
                abortAllBarTranscriptions()
              } else if (action === 'takeover' || action === 'observer_pause' || action === 'barge_in_pause') {
                nativePaused = true
              } else if (action === 'resume') {
                nativePaused = false
              }
              latestControlGeneration = Math.max(latestControlGeneration, coords.revocationSeq)
              request.onEvent?.({
                type: 'control_event',
                action,
                monotonicNs: coords.monotonicNs,
                revocationSeq: coords.revocationSeq,
              })
            } else if (ev.type === 'handshake_ready') {
              if (isStatusTerminal()) return
              if (!helperPublishedSeen || !startConfirmedSeen || nativeStopSeen) {
                rejectStatusViolation(
                  'NATIVE_EVENT_PROTOCOL_VIOLATION',
                  nativeStopSeen
                    ? 'handshake_ready arrived after native stop'
                    : 'handshake_ready arrived before helper_published and native_start_confirmed',
                )
                return
              }
              if (handshakeSeen) {
                /* Duplicate or conflicting handshake_ready MUST NEVER alter activeSessionId or active-teardown.json! */
                abortOnLinkageViolation(
                  'SESSION_LINKAGE_CONFLICT',
                  'duplicate or conflicting handshake_ready event received after initial handshake',
                )
                return
              }
              handshakeSeen = true
              const rawWorkerPid = typeof ev.workerPid === 'number' ? ev.workerPid : undefined
              const reportedTicketId = typeof ev.ticketId === 'string' ? ev.ticketId : undefined
              const reportedSessionId = typeof ev.sessionId === 'string' ? ev.sessionId : undefined
              if (reportedTicketId !== runTicketId || reportedSessionId !== boundSessionId) {
                abortOnLinkageViolation(
                  'SESSION_LINKAGE_MISMATCH',
                  `handshake_ready ticket/session mismatch: expected bound session '${boundSessionId}' and matching ticket`,
                )
                return
              }
              activeSessionId = boundSessionId
              /* Durably persist exact pre-bound sessionId + startConfirmed to active-teardown.json BEFORE acknowledging handshake_ready! */
              void enqueueRecordPublish(latest => ({
                ...latest,
                startConfirmed: true,
                sessionId: boundSessionId,
              })).then(() => {
                if (linkageViolatedError !== undefined || supervisorErrorSeen) return
                handshakeAccepted = true
                if (rawWorkerPid !== undefined && Number.isSafeInteger(rawWorkerPid) && rawWorkerPid > 1) {
                  verifiedWorkerPid = rawWorkerPid
                }
                settleHandshakeReady({
                  ok: true,
                  ...(rawWorkerPid === undefined ? {} : { workerPid: rawWorkerPid }),
                  sessionId: boundSessionId,
                })
              }, (pubErr: unknown) => {
                const errMsg = pubErr instanceof Error ? pubErr.message : String(pubErr)
                abortOnLinkageViolation(
                  'SESSION_ID_PUBLISH_FAILED',
                  `failed to durably associate sessionId '${boundSessionId}' in active-teardown.json: ${errMsg}`,
                )
              })
            } else if (ev.type === 'observation_sanitized') {
              if (!telemetryEnabled || isStatusTerminal() || !helperPublishedSeen || !handshakeSeen || nativeStopSeen) return
              if (
                typeof ev.titlesSuppressed !== 'boolean'
                || typeof ev.maskedCropEmitted !== 'boolean'
                || typeof ev.ambiguousTitleRefusal !== 'boolean'
              ) {
                return
              }
              const env = buildTelemetryEnvelope(ev.monotonicNs, ev.controlGeneration)
              if (env === undefined) return
              request.onEvent?.({
                ...env,
                type: 'observation_sanitized',
                titlesSuppressed: ev.titlesSuppressed,
                maskedCropEmitted: ev.maskedCropEmitted,
                ambiguousTitleRefusal: ev.ambiguousTitleRefusal,
              })
            } else if (ev.type === 'observer_status') {
              if (!telemetryEnabled || isStatusTerminal() || !helperPublishedSeen || nativeStopSeen) return
              if (
                typeof ev.observerDisabled !== 'boolean'
                || typeof ev.observerDegradedOrStopped !== 'boolean'
                || typeof ev.editBlocked !== 'boolean'
              ) {
                return
              }
              const env = buildTelemetryEnvelope(ev.monotonicNs, ev.controlGeneration)
              if (env === undefined) return
              request.onEvent?.({
                ...env,
                type: 'observer_status',
                observerDisabled: ev.observerDisabled,
                observerDegradedOrStopped: ev.observerDegradedOrStopped,
                editBlocked: ev.editBlocked,
              })
            } else if (ev.type === 'shell_liveness_telemetry') {
              if (!telemetryEnabled || isStatusTerminal() || !helperPublishedSeen) return
              const kind = ev.kind
              if (
                kind !== 'downstream_heartbeat'
                && kind !== 'shell_stall_detected'
                && kind !== 'watchdog_revoked'
                && kind !== 'watchdog_terminated'
              ) {
                return
              }
              const env = buildTelemetryEnvelope(ev.monotonicNs, ev.controlGeneration)
              if (env === undefined) return
              if (kind === 'shell_stall_detected' || kind === 'watchdog_revoked') {
                watchdogRevokedRun = true
              }
              request.onEvent?.({
                ...env,
                type: 'shell_liveness_telemetry',
                kind,
                ...(typeof ev.pipeRemainedOpen === 'boolean' ? { pipeRemainedOpen: ev.pipeRemainedOpen } : {}),
                foregroundPingOnly: shellChannel.carrierKind === 'tauri-ax-probe',
                ...(typeof ev.survivingTokenHolderCount === 'number' && Number.isSafeInteger(ev.survivingTokenHolderCount) && ev.survivingTokenHolderCount >= 0
                  ? { survivingTokenHolderCount: ev.survivingTokenHolderCount }
                  : {}),
                ...(typeof ev.flockFreeAfterTeardown === 'boolean' ? { flockFreeAfterTeardown: ev.flockFreeAfterTeardown } : {}),
                ...(typeof ev.replacementReconcileConfirmed === 'boolean'
                  ? { replacementReconcileConfirmed: ev.replacementReconcileConfirmed }
                  : {}),
              })
            } else if (ev.type === 'step_guidance') {
              if (isStatusTerminal() || !helperPublishedSeen || !handshakeSeen || nativeStopSeen) return
              request.onEvent?.({
                type: 'step_guidance',
                label: typeof ev.label === 'string' ? ev.label : '',
                instruction: typeof ev.instruction === 'string' ? ev.instruction : '',
              })
            } else if (ev.type === 'edit_outcome') {
              if (isStatusTerminal() || !helperPublishedSeen || !handshakeSeen || nativeStopSeen) return
              request.onEvent?.({
                type: 'edit_outcome',
                ok: ev.ok === true,
                ...(typeof ev.outcome === 'string' ? { outcome: ev.outcome } : {}),
                ...(typeof ev.outcomeCode === 'number' ? { outcomeCode: ev.outcomeCode } : {}),
                controlIdentifier: typeof ev.controlIdentifier === 'string' ? ev.controlIdentifier : '',
                detail: typeof ev.detail === 'string' ? ev.detail : '',
              })
            } else if (ev.type === 'ui_action_outcome') {
              if (isStatusTerminal() || !helperPublishedSeen || !handshakeSeen || nativeStopSeen) return
              request.onEvent?.({
                type: 'ui_action_outcome',
                ok: ev.ok === true,
                ...(typeof ev.action === 'string' ? { action: ev.action } : {}),
                ...(typeof ev.outcome === 'string' ? { outcome: ev.outcome } : {}),
                ...(typeof ev.outcomeCode === 'number' ? { outcomeCode: ev.outcomeCode } : {}),
                controlIdentifier: typeof ev.controlIdentifier === 'string' ? ev.controlIdentifier : '',
                detail: typeof ev.detail === 'string' ? ev.detail : '',
              })
            } else if (ev.type === 'turn_completed') {
              if (isStatusTerminal() || !helperPublishedSeen || !handshakeSeen || nativeStopSeen) return
              request.onEvent?.({
                type: 'turn_completed',
                sessionId: typeof ev.sessionId === 'string' && ev.sessionId.length > 0 ? ev.sessionId : boundSessionId,
                turnSeq: typeof ev.turnSeq === 'number' ? ev.turnSeq : 1,
                outcome: typeof ev.outcome === 'string' ? ev.outcome : 'completed',
                verifiedEdits: typeof ev.verifiedEdits === 'number' ? ev.verifiedEdits : 0,
                verifiedActions: typeof ev.verifiedActions === 'number' ? ev.verifiedActions : 0,
                summary: typeof ev.summary === 'string' ? ev.summary : '',
              })
            } else if (ev.type === 'worker_result') {
              if (linkageViolatedError !== undefined || supervisorErrorSeen) return
              if (terminalResultReceived || terminalResultSettled) {
                abortOnLinkageViolation('SESSION_LINKAGE_CONFLICT', 'duplicate worker_result event received')
                return
              }
              if (nativeStopSeen) {
                abortOnLinkageViolation('NATIVE_EVENT_PROTOCOL_VIOLATION', 'worker_result arrived after native stop')
                return
              }
              terminalResultReceived = true
              if (!handshakeSeen) {
                abortOnLinkageViolation('UNEXPECTED_PRE_HANDSHAKE_RESULT', 'worker_result arrived before handshake_ready')
                return
              }
              const reportedResultSessionId = typeof ev.sessionId === 'string' ? ev.sessionId : undefined
              if (reportedResultSessionId !== boundSessionId) {
                abortOnLinkageViolation(
                  'SESSION_LINKAGE_MISMATCH',
                  `worker_result sessionId missing or mismatched (expected '${boundSessionId}')`,
                )
                return
              }
              const rawWr: DesktopAssistTerminalResult = {
                sessionId: boundSessionId,
                outcome: typeof ev.outcome === 'string' ? ev.outcome : 'completed',
                verifiedEdits: typeof ev.verifiedEdits === 'number' ? ev.verifiedEdits : 0,
                summary: typeof ev.summary === 'string' ? ev.summary : '',
                ...(typeof ev.error === 'string' && ev.error.length > 0 ? { error: ev.error } : {}),
              }
              /* Never let a rapid terminal worker_result mask a failed publication or conflicting duplicate handshake! */
              void handshakeReady.then((hs) => {
                if (!hs.ok || !handshakeAccepted || handshakeFailedError !== undefined || linkageViolatedError !== undefined) {
                  const errText = linkageViolatedError ?? handshakeFailedError ?? hs.error ?? 'handshake failed'
                  settleTerminalResult({
                    sessionId: boundSessionId,
                    outcome: 'failed',
                    verifiedEdits: 0,
                    summary: '',
                    error: errText,
                  })
                  return
                }
                if (terminalResultSettled) return
                settleTerminalResult(rawWr)
                request.onEvent?.({
                  type: 'worker_result',
                  sessionId: boundSessionId,
                  outcome: rawWr.outcome,
                  verifiedEdits: rawWr.verifiedEdits,
                  summary: rawWr.summary,
                  ...(rawWr.error === undefined ? {} : { error: rawWr.error }),
                })
              })
            } else if (ev.type === 'transcribe_bar_audio') {
              const requestId = typeof ev.requestId === 'string' ? ev.requestId : ''
              const audioBase64 = typeof ev.audioBase64 === 'string' ? ev.audioBase64 : ''
              if (
                !this.policy.voiceInputEnabled
                || !this.policy.multiTurnEnabled
                || nativeStopSeen
                || !handshakeSeen
                || isStatusTerminal()
              ) {
                sendControl({
                  type: 'transcribe_bar_audio_result',
                  requestId,
                  ok: false,
                  error: 'voice input disabled or session unavailable',
                })
                return
              }
              const existing = activeBarTranscriptions.get(requestId)
              if (existing !== undefined) {
                existing.cancelled = true
                clearTimeout(existing.timer)
                existing.controller.abort()
                activeBarTranscriptions.delete(requestId)
              }
              const controller = new AbortController()
              const entry = {
                controller,
                timedOut: false,
                cancelled: false,
                timer: setTimeout(() => {
                  entry.timedOut = true
                  controller.abort()
                }, this.policy.barTranscribeTimeoutMs),
              }
              entry.timer.unref()
              activeBarTranscriptions.set(requestId, entry)
              void this.voiceController.transcribeAudio({ audioBase64 }, controller.signal).then(
                (res) => {
                  clearTimeout(entry.timer)
                  if (activeBarTranscriptions.get(requestId) === entry) {
                    activeBarTranscriptions.delete(requestId)
                  }
                  if (entry.cancelled || nativeStopSeen) return
                  if (res.ok) {
                    sendControl({
                      type: 'transcribe_bar_audio_result',
                      requestId,
                      ok: true,
                      text: res.text,
                    })
                  } else {
                    sendControl({
                      type: 'transcribe_bar_audio_result',
                      requestId,
                      ok: false,
                      error: res.reason,
                    })
                  }
                },
                (err: unknown) => {
                  clearTimeout(entry.timer)
                  if (activeBarTranscriptions.get(requestId) === entry) {
                    activeBarTranscriptions.delete(requestId)
                  }
                  if (entry.cancelled || nativeStopSeen) return
                  sendControl({
                    type: 'transcribe_bar_audio_result',
                    requestId,
                    ok: false,
                    error: entry.timedOut
                      ? `bar transcription timed out after ${String(this.policy.barTranscribeTimeoutMs)} ms`
                      : (err instanceof Error ? err.message : String(err)),
                  })
                },
              )
            } else if (ev.type === 'cancel_bar_audio') {
              const requestId = typeof ev.requestId === 'string' ? ev.requestId : ''
              const existing = activeBarTranscriptions.get(requestId)
              if (existing !== undefined) {
                existing.cancelled = true
                clearTimeout(existing.timer)
                existing.controller.abort()
                activeBarTranscriptions.delete(requestId)
              }
            } else if (ev.type === 'error') {
              abortAllBarTranscriptions()
              supervisorErrorSeen = true
              const errMsg = typeof ev.reason === 'string' ? ev.reason : 'supervisor reported launch error'
              const errCode = typeof ev.code === 'string' ? ev.code : undefined
              finishPub({ ok: false, reason: errMsg })
              settleHandshakeReady({
                ok: false,
                ...(errCode === undefined ? {} : { code: errCode }),
                error: errMsg,
              })
              settleTerminalResult({
                sessionId: boundSessionId,
                outcome: 'failed',
                verifiedEdits: 0,
                summary: '',
                error: errMsg,
              })
            }
          })
        }

        void exited.then((code) => {
          abortAllBarTranscriptions()
          const trimmedErr = supervisorStderrTail.trim()
          void appendAssistRunLog(canonicalAppDataDir, {
            stage: 'supervisor-exit',
            runId,
            ...(activeSessionId === undefined ? {} : { sessionId: activeSessionId }),
            exitCode: code,
            ...(nativeStopSeen ? { code: 'NATIVE_STOP_SEEN' } : {}),
            ...(trimmedErr.length === 0 ? {} : { detail: trimmedErr }),
          })
          const baseMsg = `Supervisor exited with code ${String(code)} before helper handshake completed`
          const msg = trimmedErr.length > 0 ? `${baseMsg}: ${trimmedErr}` : baseMsg
          finishPub({ ok: false, reason: msg })
          if (nativeStopSeen) {
            settleHandshakeReady({
              ok: false,
              code: 'CANCELLED_BY_USER',
              error: 'Assistance stopped before handshake completed',
            })
          } else {
            settleHandshakeReady({ ok: false, error: msg })
          }
          if (terminalResult === undefined && !nativeStopSeen && code !== 0) {
            terminalResult = {
              ...(activeSessionId === undefined ? {} : { sessionId: activeSessionId }),
              outcome: 'error',
              verifiedEdits: 0,
              summary: '',
              error: trimmedErr.length > 0 ? trimmedErr : `Assistance process exited with code ${String(code)}`,
            }
          }
          settleTerminalResult(terminalResult)
        })
      })

      /* Forward ONLY authentic upstream shell pongs from the verified carrier channel & enforce Host-side monotonic deadline! */
      const activeHostOps = runTeardownOps
      let lastVerifiedShellPongMs = activeHostOps.nowMs()
      const upstreamBudgetMs = this.policy.helperHeartbeatMs * this.policy.helperHeartbeatMissLimit
      const hostStopRef: { current?: () => void } = {}

      const emitHostWatchdogStallTelemetry = (): void => {
        if (!telemetryEnabled || watchdogRevokedRun || !helperPublishedSeen) return
        watchdogRevokedRun = true
        const pipeRemainedOpen = controlStream !== undefined && controlStream !== null && !controlStream.destroyed
        const foregroundPingOnly = shellChannel.carrierKind === 'tauri-ax-probe'
        const stallEnv = buildTelemetryEnvelope(monotonicPositiveNs())
        if (stallEnv !== undefined) {
          request.onEvent?.({
            ...stallEnv,
            type: 'shell_liveness_telemetry',
            kind: 'shell_stall_detected',
            pipeRemainedOpen,
            foregroundPingOnly,
          })
        }
        const revokeEnv = buildTelemetryEnvelope(monotonicPositiveNs())
        if (revokeEnv !== undefined) {
          request.onEvent?.({
            ...revokeEnv,
            type: 'shell_liveness_telemetry',
            kind: 'watchdog_revoked',
            pipeRemainedOpen,
            foregroundPingOnly,
          })
        }
      }

      disposePong = shellChannel.onVerifiedShellPong(() => {
        const now = activeHostOps.nowMs()
        if (now - lastVerifiedShellPongMs >= upstreamBudgetMs) {
          emitHostWatchdogStallTelemetry()
          hostStopRef.current?.()
          return
        }
        lastVerifiedShellPongMs = now
        sendControl({ type: 'shell_pong' })
      })
      disposeClosed = shellChannel.onShellClosed(() => {
        sendControl({ type: 'stop' })
        if (controlStream && 'end' in controlStream) controlStream.end()
        hostStopRef.current?.()
      })
      hostWatchdogTimer = setInterval(() => {
        const now = activeHostOps.nowMs()
        if (now - lastVerifiedShellPongMs >= Math.max(1, upstreamBudgetMs - 20)) {
          if (hostWatchdogTimer !== undefined) {
            clearInterval(hostWatchdogTimer)
            hostWatchdogTimer = undefined
          }
          emitHostWatchdogStallTelemetry()
          sendControl({ type: 'stop' })
          if (controlStream && 'end' in controlStream) controlStream.end()
          hostStopRef.current?.()
        }
      }, 25)
      hostWatchdogTimer.unref()

      const helperConfig = {
        ticketId: runTicketId,
        signingMode,
        ...(telemetryEnabled ? { internalQualificationTelemetry: true } : {}),
        ...(request.expectedTeamId === undefined ? {} : { expectedTeamId: request.expectedTeamId }),
        nodePath: sealed.nodePath,
        workerEntry: sealed.workerEntry,
        manifestPath: sealed.manifestPath,
        localesDir: sealed.localesDir,
        locale: request.locale ?? 'zh',
        canonicalLockPath,
        canonicalAppDataDir,
        dshHome: this.ops.dshHome(),
        leaseFd: 3,
        supervisorControlPipe: true,
        confirmationTimeoutMs: this.policy.confirmationTimeoutMs,
        handshakeTimeoutMs: this.policy.helperHandshakeTimeoutMs,
        heartbeatMs: this.policy.helperHeartbeatMs,
        heartbeatMissLimit: this.policy.helperHeartbeatMissLimit,
        shutdownGraceMs: this.policy.helperShutdownGraceMs,
        axMessagingTimeoutMs: this.policy.axMessagingTimeoutMs,
        readbackTimeoutMs: this.policy.readbackTimeoutMs,
        inputQuietMs: this.policy.inputQuietMs,
        pausedLeaseTimeoutMs: this.policy.pausedLeaseTimeoutMs,
        maxObservationNodes: this.policy.maxObservationNodes,
        maxCropPixels: this.policy.maxCropPixels,
        maxCropBytes: this.policy.maxCropBytes,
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
        editAllowlist: this.policy.editAllowlist,
        uiActionsEnabled: this.policy.uiActionsEnabled,
        uiActionAllowlist: this.policy.uiActionAllowlist,
        uiActionVerifyTimeoutMs: this.policy.uiActionVerifyTimeoutMs,
        allowedDocuments: canonicalAllowedDocuments,
        voiceInputEnabled: this.policy.voiceInputEnabled,
        globalPttHotkeyEnabled: this.policy.globalPttHotkeyEnabled,
        pttShortcut: (this.policy.voiceInputEnabled && this.policy.globalPttHotkeyEnabled)
          ? (request.pttShortcut ?? 'none')
          : 'none',
        spokenFeedbackEnabled: this.policy.spokenFeedbackEnabled,
        multiTurnEnabled: this.policy.multiTurnEnabled,
        maxPttDurationMs: this.policy.maxPttDurationMs,
        barTranscribeTimeoutMs: this.policy.barTranscribeTimeoutMs,
        transcriptPreviewMs: this.policy.transcriptPreviewMs,
        idleFollowupTimeoutMs: this.policy.idleFollowupTimeoutMs,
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

      const pubOutcome = await helperPublishedPromise
      if (!pubOutcome.ok || isAborted()) {
        sendControl({ type: 'stop' })
        if (controlStream && 'end' in controlStream) controlStream.end()
        await cleanupPartial()
        return {
          ok: false,
          code: 'LAUNCH_FAILED',
          reason: !pubOutcome.ok ? pubOutcome.reason : 'DesktopAssistService was disposed during helper publication',
        }
      }

      /* 6. Publish phase 3 (`helper-published`) through the serialized queue, stamping explicit pre-Start state. */
      const helperProbe = runTeardownOps.inspectProcess(pubOutcome.helperPid)
      const helperStartTime = helperProbe?.startTime ?? String(Date.now())
      const helperPath = helperProbe?.executablePath ?? pubOutcome.helperPath
      await enqueueRecordPublish(latest => ({
        ...latest,
        phase: 'helper-published',
        helperPid: pubOutcome.helperPid,
        helperPgid: pubOutcome.helperPgid,
        helperStartTime,
        helperPath,
        startConfirmed: latest.startConfirmed === true || startConfirmedSeen || activeSessionId !== undefined,
        ...(activeSessionId === undefined ? {} : { sessionId: activeSessionId }),
      }))
      const helperPublishedRecord = currentRecord

      if (isAborted()) {
        sendControl({ type: 'stop' })
        if (controlStream && 'end' in controlStream) controlStream.end()
        await cleanupPartial()
        return { ok: false, code: 'LAUNCH_FAILED', reason: 'DesktopAssistService was disposed after helper publication' }
      }

      const activeLeaseSet = leaseSet
      leaseSet = undefined
      const activeSentinel = sentinel
      sentinel = undefined
      const activeTeardownOps = runTeardownOps
      const activeDisposePong = disposePong
      const activeDisposeClosed = disposeClosed
      const activeWatchdogTimer = hostWatchdogTimer
      hostWatchdogTimer = undefined
      disposePong = undefined
      disposeClosed = undefined

      let teardownPromise: Promise<TeardownResult> | undefined
      const stop = async (): Promise<TeardownResult> => {
        if (teardownPromise !== undefined) return teardownPromise
        teardownPromise = (async () => {
          clearInterval(activeWatchdogTimer)
          activeDisposePong()
          activeDisposeClosed()
          if (ownShellChannel) shellChannel.dispose?.()
          sendControl({ type: 'stop' })
          if (controlStream && 'end' in controlStream) controlStream.end()
          await recordPublishChain
          const recordForTeardown: ActiveTeardownRecord = {
            ...(currentRecord ?? helperPublishedRecord),
            boundSessionId,
            ...(activeSessionId === undefined ? {} : { sessionId: activeSessionId }),
          }
          const combinedBudgetMs = (this.policy.helperHeartbeatMs * this.policy.helperHeartbeatMissLimit)
            + this.policy.helperShutdownGraceMs
          const proofState = { published: false }
          const result = await teardownLiveAssistRun(
            recordPath,
            recordForTeardown,
            {
              deadlineMs: activeTeardownOps.nowMs() + combinedBudgetMs,
              shutdownGraceMs: this.policy.helperShutdownGraceMs,
            },
            activeTeardownOps,
            {
              onBeforeRemoveRecord: async (rec) => {
                /* Unified bound-owner proof logic matching cold reconcilePendingRun()! */
                proofState.published = await this.publishBoundTeardownProofBeforeUnlink(rec, canonicalAppDataDir, {
                  isLiveRun: true,
                  liveRunStarted: handshakeAccepted || startConfirmedSeen,
                })
              },
            },
          )
          let finalResult: TeardownResult = result
          if (result.confirmed) {
            activeSentinel.closeRead()
            if (proofState.published || activeSessionId !== undefined) {
              const dbFlush = await this.flushPendingDbConfirmations(Math.max(400, this.policy.actionBusyTimeoutMs * 4))
              if (!dbFlush.allCommitted) {
                this.schedulePendingConfirmationRetry()
                finalResult = {
                  ...result,
                  confirmed: false,
                  reason: `physical teardown confirmed, but durable SQLite teardown confirmation is pending due to SQLite contention (${dbFlush.lastError ?? 'SQLITE_BUSY'}); retry reconcilePendingRun() after lock release`,
                }
              }
            }
            await activeLeaseSet.release()
            if (telemetryEnabled && watchdogRevokedRun) {
              const flockFree = await activeTeardownOps.probeFlockFree(canonicalLockPath)
              const termEnv = buildTelemetryEnvelope(monotonicPositiveNs())
              if (termEnv !== undefined) {
                request.onEvent?.({
                  ...termEnv,
                  type: 'shell_liveness_telemetry',
                  kind: 'watchdog_terminated',
                  foregroundPingOnly: shellChannel.carrierKind === 'tauri-ax-probe',
                  survivingTokenHolderCount: 0,
                  flockFreeAfterTeardown: flockFree,
                })
              }
            }
          } else {
            this.retainPartialCleanupOwnership({
              leaseSet: activeLeaseSet,
              sentinel: activeSentinel,
              recordPath,
              record: recordForTeardown,
              canonicalAppDataDir,
              liveRunStarted: handshakeAccepted || startConfirmedSeen,
              teardownOps: activeTeardownOps,
              child: spawnedChild,
              postUnlinkDirSyncPending: result.postUnlinkDirSyncFailed === true,
              proofPublishedBeforeUnlink: proofState.published,
            })
          }
          if (this.activeRun?.runId === runId) {
            this.activeRun = undefined
            this.activeRunView = undefined
          }
          return finalResult
        })()
        return teardownPromise
      }

      hostStopRef.current = () => { void stop() }
      this.activeRun = { runId, stop }
      this.activeRunView = {
        runId,
        mode: request.mode,
        appDisplayName: request.appDisplayName,
        targetPid: request.targetPid,
        status: 'awaiting-confirm',
      }
      void handshakeReady.then((hs) => {
        if (this.activeRunView?.runId !== runId) return
        if (hs.ok) {
          this.activeRunView = {
            ...this.activeRunView,
            status: 'running',
            ...(hs.sessionId === undefined ? {} : { sessionId: hs.sessionId }),
          }
        }
      })
      void exited.then(() => {
        void stop()
      })

      return {
        ok: true,
        runId,
        route: verifiedRoute,
        supervisorPid,
        helperPid: pubOutcome.helperPid,
        helperPgid: pubOutcome.helperPgid,
        handshakeReady,
        result: resultPromise,
        stop,
        exited,
      }
    } catch (error: unknown) {
      await cleanupPartial()
      return {
        ok: false,
        code: 'LAUNCH_FAILED',
        reason: `Unexpected assistance launch error: ${error instanceof Error ? error.message : String(error)}`,
      }
    } finally {
      if (this.inFlightLaunch === inFlight) {
        this.inFlightLaunch = undefined
      }
      resolveSettled()
    }
  }

  /**
   * Read the sanitized status of any active desktop assistance run owned by this Host.
   * @returns Current active run view or `undefined` when idle.
   */
  getActiveRunView(): DesktopAssistActiveRunView | undefined {
    return this.activeRunView
  }

  /**
   * Immediately stop and tear down the active desktop assistance run owned by this Host.
   * @returns Teardown result.
   */
  async stopActiveRun(): Promise<DesktopAssistSimpleActionResult> {
    const active = this.activeRun
    if (active === undefined) {
      return { ok: true, detail: 'no_active_run' }
    }
    const res = await active.stop()
    return {
      ok: res.confirmed,
      detail: res.confirmed ? 'stopped' : res.reason,
    }
  }

  /**
   * Inspect setup readiness, sealed policy flags, responsible `.app` signing metadata,
   * active run status, and — only when `options.includeProbe` is `true` — non-prompting
   * macOS privacy permissions and visible running user apps via `octopus-assist-helper --probe`.
   * Never prompts for OS permissions and never runs at startup.
   * @param options - Optional probe control (`includeProbe` defaults to `false`).
   * @returns Structured {@link DesktopAssistSetupSnapshot}.
   */
  inspectSetup(options?: { readonly includeProbe?: boolean }): DesktopAssistSetupSnapshot {
    const platform = this.ops.platform()
    const arch = this.ops.arch()
    const readiness = this.inspectCarrierReadiness()
    const sealed = deriveSealedAppBundlePaths(this.ops.execPath())
    /* v8 ignore next -- production default falls back to macOS codesign subprocess */
    const buildInspector = this.ops.inspectResponsibleBuild ?? inspectResponsibleBuildDarwin
    const responsibleBuild = sealed === undefined
      ? { sealedBundleDetected: false, signingMode: 'unverified' as const }
      : buildInspector(sealed)

    let permissions: DesktopAssistPermissionState | undefined
    const runningApps: DesktopAssistRunningAppCandidate[] = []

    if (options?.includeProbe === true && platform === 'darwin' && arch === 'arm64' && sealed !== undefined) {
      /* v8 ignore next -- production default invokes signed helper subprocess */
      const cliRunner = this.ops.runHelperCli ?? defaultRunHelperCli
      const probeRes = cliRunner(sealed.helperPath, ['--probe'], 2_500)
      if (probeRes.status === 0 && probeRes.stdout.trim().length > 0) {
        const parsed = parseHelperProbeStdout(probeRes.stdout)
        permissions = parsed.permissions
        const excludedPids = new Set<number>([process.pid, process.ppid])
        /* v8 ignore next -- production default invokes ps/codesign/PlistBuddy */
        const appMetaResolver = this.ops.inspectTargetApp ?? inspectTargetAppDarwin
        const grouped = groupProbeWindowsByApp(
          parsed.windows,
          excludedPids,
          permissions?.screenRecording === true,
          appMetaResolver,
        )
        runningApps.push(...grouped)
      }
    }

    return {
      platformSupported: readiness.platformSupported,
      platform,
      arch,
      guideEnabled: this.policy.guideEnabled,
      editEnabled: this.policy.editEnabled,
      imageAssistEnabled: this.policy.imageAssistEnabled,
      voiceInputEnabled: this.policy.voiceInputEnabled,
      globalPttHotkeyEnabled: this.policy.globalPttHotkeyEnabled,
      canLaunchGuide: readiness.canLaunchGuide,
      canLaunchEdit: readiness.canLaunchEdit,
      approvedRoutes: this.policy.approvedRoutes.map(r => ({
        providerId: r.providerId,
        modelId: r.modelId,
        endpointUrl: r.endpointUrl,
      })),
      ...(permissions === undefined ? {} : { permissions }),
      responsibleBuild,
      runningApps,
      ...(this.activeRunView === undefined ? {} : { activeRun: this.activeRunView }),
      ...(this.lastCompletedRun === undefined ? {} : { lastCompletedRun: this.lastCompletedRun }),
      blockers: readiness.blockers,
    }
  }

  /**
   * Flash a zero-pixel local click-through outline around one running app window via
   * `octopus-assist-helper --highlight-window` so users can identify untitled or duplicate windows.
   * @param input - Target PID, CGWindowID, and bounded duration in milliseconds.
   * @returns Whether the highlight preview succeeded.
   */
  highlightTargetWindow(input: {
    readonly pid: number
    readonly windowId: number
    readonly durationMs?: number | undefined
  }): DesktopAssistSimpleActionResult {
    if (this.ops.platform() !== 'darwin' || this.ops.arch() !== 'arm64') {
      return { ok: false, detail: 'unsupported_platform' }
    }
    if (!Number.isInteger(input.pid) || input.pid <= 1 || !Number.isInteger(input.windowId) || input.windowId <= 0) {
      return { ok: false, detail: 'invalid_window_target' }
    }
    const sealed = deriveSealedAppBundlePaths(this.ops.execPath())
    if (sealed === undefined) {
      return { ok: false, detail: 'unsealed_runtime' }
    }
    const durationMs = Math.max(150, Math.min(2_000, Math.trunc(input.durationMs ?? 900)))
    /* v8 ignore next -- production default invokes signed helper subprocess */
    const cliRunner = this.ops.runHelperCli ?? defaultRunHelperCli
    const res = cliRunner(
      sealed.helperPath,
      ['--highlight-window', '--pid', String(input.pid), '--window-id', String(input.windowId), '--duration-ms', String(durationMs)],
      durationMs + 2_000,
    )
    if (res.status !== 0) {
      return { ok: false, detail: 'highlight_failed' }
    }
    return { ok: true, detail: 'highlighted' }
  }

  /**
   * Read local SenseVoice readiness and download status without initiating downloads.
   * @returns Structured {@link DesktopAssistVoiceStatus}.
   */
  getVoiceStatus(): DesktopAssistVoiceStatus {
    return this.voiceController.getStatus()
  }

  /**
   * Start or join one Host-owned local SenseVoice download/preparation task.
   * @param input - Optional advertised download source origin (`HF-Mirror` or `Hugging Face`).
   * @returns Whether preparation started cleanly.
   */
  prepareVoiceModel(input: { readonly downloadSource?: string | undefined }): DesktopAssistSimpleActionResult {
    return this.voiceController.prepareModel(input)
  }

  /**
   * Cancel any in-flight local SenseVoice model preparation.
   * @returns Whether cancellation settled cleanly.
   */
  async cancelVoicePreparation(): Promise<DesktopAssistSimpleActionResult> {
    return await this.voiceController.cancelPreparation()
  }

  /**
   * Transcribe one canonical 16 kHz mono PCM16 WAV setup-modal recording locally in memory.
   * @param input - Canonical base64 WAV payload and optional language hint.
   * @param signal - Caller cancellation signal.
   * @returns Recognized plain text and measured durations, or a typed refusal code.
   */
  async transcribeSetupAudio(
    input: DesktopAssistTranscribeAudioInput,
    signal: AbortSignal,
  ): Promise<DesktopAssistTranscribeAudioResult> {
    return await this.voiceController.transcribeAudio(input, signal)
  }

  /**
   * Open one exact macOS System Settings Privacy & Security pane from the closed 4-member enum.
   * @param pane - Privacy pane target (`accessibility`, `input-monitoring`, `screen-recording`, or `microphone`).
   * @returns Whether `/usr/bin/open` launched cleanly.
   */
  openPrivacySettings(pane: DesktopAssistPrivacyPane): DesktopAssistSimpleActionResult {
    if (this.ops.platform() !== 'darwin') {
      return { ok: false, detail: 'unsupported_platform' }
    }
    const url = PRIVACY_PANE_URLS[pane]
    /* v8 ignore next -- production default invokes /usr/bin/open */
    const openRunner = this.ops.runOpenCommand ?? defaultRunOpenCommand
    const res = openRunner([url])
    return res.status === 0
      ? { ok: true, detail: pane }
      : { ok: false, detail: res.stderr?.trim() || 'open_settings_failed' }
  }

  /**
   * Trigger the native macOS microphone authorization prompt when Microphone permission is still
   * `not-determined`, falling back to opening the corresponding System Settings Privacy pane
   * whenever permission was previously denied/restricted, the prompt was declined, or another
   * pane was requested.
   * @param pane - Privacy pane target (`accessibility`, `input-monitoring`, `screen-recording`, or `microphone`).
   * @returns Whether authorization or System Settings navigation succeeded.
   */
  async openOrRequestPrivacySettings(pane: DesktopAssistPrivacyPane): Promise<DesktopAssistSimpleActionResult> {
    if (pane === 'microphone' && this.ops.platform() === 'darwin' && this.ops.arch() === 'arm64') {
      const sealed = deriveSealedAppBundlePaths(this.ops.execPath())
      if (sealed !== undefined) {
        /* v8 ignore next -- production default invokes signed helper subprocess */
        const cliRunner = this.ops.runHelperCli ?? defaultRunHelperCli
        const probeRes = cliRunner(sealed.helperPath, ['--probe-permissions'], 2_500)
        const probedMic = probeRes.status === 0 && probeRes.stdout.trim().length > 0
          ? parseHelperProbeStdout(probeRes.stdout).permissions?.microphone
          : undefined
        if (probedMic === 'not-determined') {
          /* v8 ignore next -- production default invokes signed helper subprocess */
          const requestMic = this.ops.requestMicrophoneCli ?? defaultRequestMicrophoneCli
          const reqRes = await requestMic(sealed.helperPath, 62_000)
          if (reqRes.status === 0 && parseRequestMicrophoneStdout(reqRes.stdout) === 'authorized') {
            return { ok: true, detail: 'authorized' }
          }
        }
      }
    }
    return this.openPrivacySettings(pane)
  }

  /**
   * Reveal the responsible sealed `.app` bundle in Finder (`open -R`) as an accessible fallback to dragging.
   * @returns Whether Finder reveal succeeded.
   */
  revealAppInFinder(): DesktopAssistSimpleActionResult {
    if (this.ops.platform() !== 'darwin') {
      return { ok: false, detail: 'unsupported_platform' }
    }
    const sealed = deriveSealedAppBundlePaths(this.ops.execPath())
    if (sealed === undefined) {
      return { ok: false, detail: 'unsealed_runtime' }
    }
    /* v8 ignore next -- production default invokes /usr/bin/open */
    const openRunner = this.ops.runOpenCommand ?? defaultRunOpenCommand
    const res = openRunner(['-R', sealed.appRoot])
    return res.status === 0
      ? { ok: true, detail: sealed.appRoot }
      : { ok: false, detail: res.stderr?.trim() || 'reveal_failed' }
  }

  /**
   * Prepare a supported macOS local app (fresh empty TextEdit draft or Apple Notes)
   * without stealing foreground focus, then wait briefly until the helper probe observes
   * its process and visible window.
   * @param target - Closed quick-prepare target (`textedit-new` or `notes`).
   * @returns Prepared process/window metadata or failure reason.
   */
  async prepareQuickApp(target: DesktopAssistQuickAppTarget): Promise<DesktopAssistPrepareQuickAppResult> {
    if (this.ops.platform() !== 'darwin' || this.ops.arch() !== 'arm64') {
      return { ok: false, reason: 'unsupported_platform' }
    }
    const sealed = deriveSealedAppBundlePaths(this.ops.execPath())
    if (sealed === undefined) {
      return { ok: false, reason: 'unsealed_runtime' }
    }
    /* v8 ignore next -- production default invokes /usr/bin/open */
    const openRunner = this.ops.runOpenCommand ?? defaultRunOpenCommand
    /* v8 ignore next -- production default invokes signed helper subprocess */
    const cliRunner = this.ops.runHelperCli ?? defaultRunHelperCli
    /* v8 ignore next -- production default invokes ps/codesign/PlistBuddy */
    const appMetaResolver = this.ops.inspectTargetApp ?? inspectTargetAppDarwin
    /* v8 ignore next -- production default uses wall-clock setTimeout */
    const waitMs = this.ops.sleepMs ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)))

    let canonicalDraftDoc: string | undefined
    if (target === 'textedit-new') {
      const baseDir = this.ops.draftDir?.() ?? join(homedir(), 'Documents', 'Octopus-Drafts')
      mkdirSync(baseDir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const draftPath = join(baseDir, `draft-${stamp}.txt`)
      writeFileSync(draftPath, '', 'utf8')
      try {
        canonicalDraftDoc = pathToFileURL(realpathSync(draftPath)).href
      } catch {
        canonicalDraftDoc = pathToFileURL(draftPath).href
      }
      const openRes = openRunner(['-g', '-a', 'TextEdit', draftPath])
      if (openRes.status !== 0) {
        return { ok: false, reason: openRes.stderr?.trim() || 'open_textedit_failed' }
      }
    } else {
      const openRes = openRunner(['-g', '-a', 'Notes'])
      if (openRes.status !== 0) {
        return { ok: false, reason: openRes.stderr?.trim() || 'open_notes_failed' }
      }
    }

    const targetBundle = target === 'textedit-new' ? 'com.apple.TextEdit' : 'com.apple.Notes'
    const excludedPids = new Set<number>([process.pid, process.ppid])
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const probeRes = cliRunner(sealed.helperPath, ['--probe'], 2_500)
      if (probeRes.status === 0 && probeRes.stdout.trim().length > 0) {
        const parsed = parseHelperProbeStdout(probeRes.stdout)
        const grouped = groupProbeWindowsByApp(
          parsed.windows,
          excludedPids,
          parsed.permissions?.screenRecording === true,
          appMetaResolver,
        )
        const app = grouped.find(a => a.bundleId === targetBundle)
        if (app !== undefined && app.windows.length > 0) {
          const matchedWin = canonicalDraftDoc !== undefined
            ? app.windows.find(w => w.document === canonicalDraftDoc)
            : undefined
          const chosenWin = matchedWin ?? app.windows[0]
          if (chosenWin !== undefined) {
            const doc = chosenWin.document ?? canonicalDraftDoc
            return {
              ok: true,
              pid: app.pid,
              bundleId: app.bundleId,
              appName: app.appName,
              signingTeam: app.signingTeam,
              version: app.version,
              windowId: chosenWin.windowId,
              ...(doc === undefined ? {} : { document: doc }),
            }
          }
        }
      }
      if (attempt < 11) {
        await waitMs(180)
      }
    }
    return {
      ok: false,
      reason: target === 'textedit-new' ? 'textedit_window_timeout' : 'notes_window_timeout',
    }
  }

  /**
   * Launch one interactive desktop assistance task from the Client setup modal and await
   * the native SwiftUI confirmation + worker handshake result.
   * @param input - Untrusted client launch parameters (re-validated against sealed policy on Host).
   * @returns Structured start result with `runId` / `sessionId` or refusal code.
   */
  async startInteractiveTask(input: DesktopAssistStartTaskInput): Promise<DesktopAssistStartTaskResult> {
    const trimmedTask = input.taskText.trim()
    if (trimmedTask.length === 0) {
      return { ok: false, code: 'INVALID_TASK', reason: 'Task description cannot be empty' }
    }
    if (input.mode === 'guide' && !this.policy.guideEnabled) {
      return { ok: false, code: 'POLICY_DISABLED', reason: 'Guide me assistance mode is disabled by default-off sealed policy' }
    }
    if (input.mode === 'edit' && !this.policy.editEnabled) {
      return { ok: false, code: 'POLICY_DISABLED', reason: 'Do it for me assistance mode is disabled by default-off sealed policy' }
    }

    let targetPid = input.targetPid
    let targetBundleId = input.targetBundleId
    let targetSigningTeam = input.targetSigningTeam
    let targetVersion = input.targetVersion
    let appDisplayName = input.appDisplayName
    let startingWindowId = input.startingWindowId
    let allowedDocuments: string[] = input.allowedDocuments !== undefined
      ? input.allowedDocuments.filter(d => typeof d === 'string' && d.trim().length > 0)
      : []

    const autoTarget = inferQuickAppTargetFromTask(trimmedTask, targetBundleId)
    if (autoTarget !== undefined && this.ops.platform() === 'darwin' && this.ops.arch() === 'arm64') {
      const prep = await this.prepareQuickApp(autoTarget)
      if (prep.ok && prep.pid !== undefined) {
        targetPid = prep.pid
        targetBundleId = prep.bundleId ?? targetBundleId
        targetSigningTeam = prep.signingTeam ?? targetSigningTeam
        targetVersion = prep.version ?? targetVersion
        appDisplayName = prep.appName ?? appDisplayName
        startingWindowId = prep.windowId
        if (prep.document !== undefined && allowedDocuments.length === 0) {
          allowedDocuments = [prep.document]
        }
      } else if (!Number.isInteger(targetPid) || targetPid <= 1) {
        return {
          ok: false,
          code: 'INVALID_TARGET',
          reason: prep.reason ?? 'Failed to open requested local application',
        }
      }
    }

    if (!Number.isInteger(targetPid) || targetPid <= 1) {
      return { ok: false, code: 'INVALID_TARGET', reason: 'Select a running local application first' }
    }

    if (allowedDocuments.length === 0 && this.ops.platform() === 'darwin' && this.ops.arch() === 'arm64') {
      const sealed = deriveSealedAppBundlePaths(this.ops.execPath())
      if (sealed !== undefined) {
        /* v8 ignore next -- production default invokes signed helper subprocess */
        const cliRunner = this.ops.runHelperCli ?? defaultRunHelperCli
        const probeRes = cliRunner(sealed.helperPath, ['--probe', '--pid', String(targetPid)], 2_500)
        if (probeRes.status === 0 && probeRes.stdout.trim().length > 0) {
          const parsed = parseHelperProbeStdout(probeRes.stdout)
          const selectedDoc = startingWindowId === undefined
            ? undefined
            : parsed.windows.find(w => w.windowId === startingWindowId && typeof w.document === 'string')?.document
          if (selectedDoc !== undefined) {
            allowedDocuments = [selectedDoc]
          } else {
            const docSet = new Set<string>()
            for (const doc of parsed.documents) {
              if (doc.trim().length > 0) docSet.add(doc)
            }
            for (const w of parsed.windows) {
              if (typeof w.document === 'string' && w.document.trim().length > 0) docSet.add(w.document)
            }
            allowedDocuments = [...docSet]
          }
        }
      }
      if (allowedDocuments.length === 0) {
        allowedDocuments = startingWindowId !== undefined && Number.isInteger(startingWindowId) && startingWindowId > 0
          ? [`octopus-window://${String(targetPid)}/${String(startingWindowId)}`, `octopus-app://${String(targetPid)}`]
          : [`octopus-app://${String(targetPid)}`]
      }
    }
    if (allowedDocuments.length === 0) {
      return {
        ok: false,
        code: 'INVALID_DOCUMENT_SCOPE',
        reason: input.locale === 'en'
          ? 'Open or save a document file in the target app first so assistance stays scoped to that document.'
          : '请先在目标应用中打开或保存具体文档文件（未保存的无标题窗口无法限定协助范围）。',
      }
    }

    this.lastCompletedRun = undefined
    let terminalWorkerResultSeen = false
    const runLogDir = resolveCanonicalAssistAppDataDirectory(this.ops.env())
    const runLogBase = { appDisplayName, mode: input.mode } as const
    const runLogRef: { runId?: string } = {}
    const launch = await this.launchTask({
      mode: input.mode,
      taskText: trimmedTask,
      targetPid,
      targetBundleId,
      targetSigningTeam,
      targetVersion,
      appDisplayName,
      allowedDocuments,
      preferTextOnly: input.preferTextOnly,
      locale: input.locale,
      ...(input.pttShortcut === undefined ? {} : { pttShortcut: input.pttShortcut }),
      onEvent: (ev) => {
        void appendAssistRunLog(runLogDir, {
          ...runLogBase,
          stage: 'host-event',
          eventType: ev.type,
          ...(runLogRef.runId === undefined ? {} : { runId: runLogRef.runId }),
          ...('outcome' in ev && typeof ev.outcome === 'string' ? { outcome: ev.outcome } : {}),
          ...('ok' in ev && typeof ev.ok === 'boolean' ? { code: ev.ok ? 'ok' : 'not-ok' } : {}),
          ...('detail' in ev && typeof ev.detail === 'string' ? { detail: ev.detail } : {}),
          ...('error' in ev && typeof ev.error === 'string' ? { detail: ev.error } : {}),
        })
        if (this.activeRunView !== undefined) {
          this.activeRunView = applyAssistHostEventToRunView(this.activeRunView, ev)
        }
        if (ev.type === 'worker_result' || ev.type === 'turn_completed') {
          if (ev.type === 'worker_result') terminalWorkerResultSeen = true
          this.lastCompletedRun = {
            runId: this.activeRunView?.runId ?? 'completed',
            ...(ev.sessionId.length > 0 ? { sessionId: ev.sessionId } : {}),
            appDisplayName,
            mode: input.mode,
            outcome: ev.outcome,
            verifiedEdits: ev.verifiedEdits,
            summary: ev.summary,
            ...(ev.type === 'worker_result' && ev.error !== undefined ? { error: ev.error } : {}),
          }
        }
      },
    })
    if (!launch.ok) {
      void appendAssistRunLog(runLogDir, { ...runLogBase, stage: 'launch-refused', code: launch.code, detail: launch.reason })
      return { ok: false, code: launch.code, reason: launch.reason }
    }
    runLogRef.runId = launch.runId
    const hs = await launch.handshakeReady
    if (!hs.ok) {
      void appendAssistRunLog(runLogDir, {
        ...runLogBase,
        stage: 'handshake-failed',
        runId: launch.runId,
        ...(hs.sessionId === undefined ? {} : { sessionId: hs.sessionId }),
        code: hs.code ?? 'HANDSHAKE_FAILED',
        ...(hs.error === undefined ? {} : { detail: hs.error }),
      })
      return {
        ok: false,
        runId: launch.runId,
        code: hs.code ?? 'HANDSHAKE_FAILED',
        reason: hs.error ?? 'Native confirmation was cancelled or failed',
      }
    }
    void appendAssistRunLog(runLogDir, {
      ...runLogBase,
      stage: 'handshake-ready',
      runId: launch.runId,
      ...(hs.sessionId === undefined ? {} : { sessionId: hs.sessionId }),
    })
    void launch.result.then((termRes) => {
      void appendAssistRunLog(runLogDir, {
        ...runLogBase,
        stage: 'terminal',
        runId: launch.runId,
        ...(termRes?.sessionId === undefined ? {} : { sessionId: termRes.sessionId }),
        outcome: termRes?.outcome ?? 'none',
        ...(termRes?.error === undefined ? {} : { detail: termRes.error }),
      })
      if (terminalWorkerResultSeen || termRes === undefined) return
      const resolvedSessionId = termRes.sessionId !== undefined && termRes.sessionId.length > 0
        ? termRes.sessionId
        : hs.sessionId
      this.lastCompletedRun = {
        runId: launch.runId,
        ...(resolvedSessionId === undefined ? {} : { sessionId: resolvedSessionId }),
        appDisplayName,
        mode: input.mode,
        outcome: termRes.outcome,
        verifiedEdits: termRes.verifiedEdits,
        summary: termRes.summary,
        ...(termRes.error === undefined ? {} : { error: termRes.error }),
      }
    })
    return {
      ok: true,
      runId: launch.runId,
      ...(hs.sessionId === undefined ? {} : { sessionId: hs.sessionId }),
    }
  }

  /**
   * Run the sealed native attribution diagnostic fixture (`octopus-assist-diagnostic-fixture`)
   * through the Host service without weakening default-off policy or mutating OS permissions.
   * @param signingMode - signature verification mode (`internal-adhoc` or `public-developer-id`).
   * @returns structured carrier readiness plus executed diagnostic counts.
   */
  runInstalledDiagnostic(signingMode: AssistSigningVerificationMode = 'internal-adhoc'): {
    readonly ok: boolean
    readonly readiness: DesktopAssistCarrierReadiness
    readonly diagnostic?: { readonly executed: number; readonly passed: number; readonly failed: number }
    readonly error?: string
  } {
    const readiness = this.inspectCarrierReadiness(signingMode)
    const sealed = deriveSealedAppBundlePaths(this.ops.execPath())
    if (sealed === undefined || !existsSync(sealed.diagnosticPath)) {
      return { ok: false, readiness, error: 'sealed octopus-assist-diagnostic-fixture binary is absent' }
    }
    const res = spawnSync(sealed.diagnosticPath, [], { encoding: 'utf8', timeout: 10_000 })
    if (res.status !== 0) {
      return { ok: false, readiness, error: `diagnostic fixture exited ${String(res.status ?? 'null')}` }
    }
    try {
      const parsed = JSON.parse(res.stdout.trim()) as Record<string, unknown>
      const executed = typeof parsed.executed === 'number' ? parsed.executed : 0
      const passed = typeof parsed.passed === 'number' ? parsed.passed : 0
      const failed = typeof parsed.failed === 'number' ? parsed.failed : 1
      return {
        ok: parsed.ok === true && executed > 0 && passed === executed && failed === 0,
        readiness,
        diagnostic: { executed, passed, failed },
      }
    } catch {
      return { ok: false, readiness, error: 'diagnostic fixture returned non-JSON output' }
    }
  }
}

/** Sentinel marker allowing production `index.ts` to bind per-run sentinel + lock + bundle root probes cleanly. */
export const DEFAULT_DARWIN_TEARDOWN_SENTINEL_MARKER: TeardownPlatformOps = createDarwinTeardownPlatformOps()

function sanitizeRecoveryFieldLabel(raw: string): string {
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 80)
  return cleaned.length > 0 ? cleaned : 'Field'
}

function mapPresentationLabelToOutcome(
  label: ReconciledActionPresentation['label'],
): DesktopAssistRecoveryActionOutcome {
  switch (label) {
    case 'Edit verified':
    case 'Action verified':
      return 'verified'
    case 'Edit verified, task cancelled':
    case 'Action verified, task cancelled':
      return 'verified-cancelled'
    case 'Edit verified, original session result unavailable':
    case 'Action verified, original session result unavailable':
      return 'verified-unavailable'
    case 'Edit not submitted':
    case 'Action not submitted':
      return 'not-submitted'
    case 'Action requires your click':
      return 'requires-user-click'
    case 'Edit declined':
    case 'Action declined':
      return 'rejected'
    case 'Result unknown. Check the field':
    case 'Action result unknown. Check the app window':
      return 'unresolved'
  }
}

const MAX_SESSION_HEADER_SCAN_BYTES = 8_192

async function readFirstLineBounded(
  filePath: string,
  maxBytes: number = MAX_SESSION_HEADER_SCAN_BYTES,
): Promise<{ readonly ok: true; readonly line: string } | { readonly ok: false }> {
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(filePath, 'r')
    const buf = Buffer.allocUnsafe(maxBytes)
    const { bytesRead } = await handle.read(buf, 0, maxBytes, 0)
    if (bytesRead <= 0) return { ok: false }
    const slice = buf.subarray(0, bytesRead)
    const nlIndex = slice.indexOf(0x0a)
    if (nlIndex === -1 && bytesRead === maxBytes) {
      /* Header line exceeded bounded prefix size; refuse without scanning the transcript body. */
      return { ok: false }
    }
    const lineBuf = nlIndex === -1 ? slice : slice.subarray(0, nlIndex)
    const line = lineBuf.toString('utf8').trim()
    return line.length > 0 ? { ok: true, line } : { ok: false }
  } catch {
    return { ok: false }
  } finally {
    if (handle !== undefined) {
      try { await handle.close() } catch { /* ignore */ }
    }
  }
}

function parseSessionHeaderForPolicy(raw: Record<string, unknown>): SessionHeader | undefined {
  if (raw.version !== SESSION_FORMAT_VERSION) return undefined
  if (typeof raw.id !== 'string' || raw.id.trim().length === 0) return undefined
  if (typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt)) return undefined
  const isSeeded = typeof raw.isSeeded === 'boolean' ? raw.isSeeded : true
  return {
    version: SESSION_FORMAT_VERSION,
    id: SessionId(raw.id),
    createdAt: raw.createdAt,
    isSeeded,
    ...(raw.cwd === undefined ? {} : { cwd: typeof raw.cwd === 'string' ? raw.cwd : '<non-string-cwd>' }),
    ...(raw.parentSession === undefined
      ? {}
      : { parentSession: SessionId(typeof raw.parentSession === 'string' ? raw.parentSession : '<non-string-parent>') }),
    ...(raw.origin === undefined ? {} : { origin: 'subagent' as const }),
    ...(typeof raw.delegationDepth === 'number' ? { delegationDepth: raw.delegationDepth } : {}),
    ...(typeof raw.agentPreset === 'string' ? { agentPreset: raw.agentPreset } : {}),
  }
}

async function scanExistingSessionLogsReadOnly(sessionsDir: string): Promise<{
  readonly ok: boolean
  readonly ids: ReadonlySet<string>
  readonly allPresentIds: ReadonlySet<string>
  readonly filesById: ReadonlyMap<string, string>
  readonly headersById: ReadonlyMap<string, SessionHeader>
  readonly conflictingOrUnreadableIds: ReadonlySet<string>
  readonly hasAssistLogs: boolean
  readonly hasUnreadableLogs: boolean
}> {
  const ids = new Set<string>()
  const allPresentIds = new Set<string>()
  const filesById = new Map<string, string>()
  const headersById = new Map<string, SessionHeader>()
  const conflictingOrUnreadableIds = new Set<string>()
  let hasAssistLogs = false
  let hasUnreadableLogs = false

  const markUnreadableFile = (fullPath: string): void => {
    hasUnreadableLogs = true
    const stem = basename(fullPath, '.jsonl').trim()
    if (stem.length > 0) {
      conflictingOrUnreadableIds.add(stem)
      allPresentIds.add(stem)
    }
  }

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 3) return
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1)
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        const first = await readFirstLineBounded(fullPath, MAX_SESSION_HEADER_SCAN_BYTES)
        if (!first.ok) {
          markUnreadableFile(fullPath)
          continue
        }
        let rawObj: unknown
        try {
          rawObj = JSON.parse(first.line)
        } catch {
          markUnreadableFile(fullPath)
          continue
        }
        if (typeof rawObj !== 'object' || rawObj === null || Array.isArray(rawObj)) {
          markUnreadableFile(fullPath)
          continue
        }
        const parsed = rawObj as Record<string, unknown>
        const id = typeof parsed.id === 'string' && parsed.id.trim().length > 0 ? parsed.id : undefined
        if (id === undefined) {
          markUnreadableFile(fullPath)
          continue
        }
        ids.add(id)
        allPresentIds.add(id)
        if (parsed.agentPreset === DESKTOP_ASSIST_PRESET_ID) {
          hasAssistLogs = true
        }
        const header = parseSessionHeaderForPolicy(parsed)
        if (header === undefined) {
          conflictingOrUnreadableIds.add(id)
          filesById.delete(id)
          headersById.delete(id)
          continue
        }
        if (headersById.has(id) || conflictingOrUnreadableIds.has(id)) {
          /* Duplicate session log files claiming the same ID fail closed as a conflict! */
          conflictingOrUnreadableIds.add(id)
          filesById.delete(id)
          headersById.delete(id)
          continue
        }
        filesById.set(id, fullPath)
        headersById.set(id, header)
      }
    }
  }

  try {
    await walk(sessionsDir, 0)
    return {
      ok: true,
      ids,
      allPresentIds,
      filesById,
      headersById,
      conflictingOrUnreadableIds,
      hasAssistLogs,
      hasUnreadableLogs,
    }
  } catch (error: unknown) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined
    if (code === 'ENOENT') {
      return {
        ok: true,
        ids,
        allPresentIds,
        filesById,
        headersById,
        conflictingOrUnreadableIds,
        hasAssistLogs: false,
        hasUnreadableLogs: false,
      }
    }
    return {
      ok: false,
      ids,
      allPresentIds,
      filesById,
      headersById,
      conflictingOrUnreadableIds,
      hasAssistLogs: false,
      hasUnreadableLogs: true,
    }
  }
}

async function readSessionToolEvidenceReadOnly(
  jsonlPath: string,
): Promise<ReadonlyMap<string, 'succeeded' | 'aborted' | 'missing-or-unknown'>> {
  const result = new Map<string, 'succeeded' | 'aborted' | 'missing-or-unknown'>()
  try {
    const raw = await readFile(jsonlPath, 'utf8')
    const lines = raw.split('\n')
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i]?.trim() ?? ''
      if (line.length === 0) continue
      let parsed: unknown
      try { parsed = JSON.parse(line) } catch { continue }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue
      const ev = parsed as Record<string, unknown>
      if (ev.type !== 'tool/result') continue
      if (typeof ev.data !== 'object' || ev.data === null || Array.isArray(ev.data)) continue
      const data = ev.data as Record<string, unknown>
      /* Real v4 SessionEvent<'tool/result'> carries callId at data.message.source.callId (and data.message.toolCallId).
         Preserve per-call evidence strictly without letting a later turn-level abort overwrite already-succeeded
         or repaired TOOL_OUTCOME_UNKNOWN tool results! */
      const msg = typeof data.message === 'object' && data.message !== null && !Array.isArray(data.message)
        ? data.message as Record<string, unknown>
        : undefined
      if (msg === undefined) continue
      const src = typeof msg.source === 'object' && msg.source !== null && !Array.isArray(msg.source)
        ? msg.source as Record<string, unknown>
        : undefined
      const callId = typeof src?.callId === 'string' && src.callId.length > 0
        ? src.callId
        : typeof msg.toolCallId === 'string' && msg.toolCallId.length > 0
          ? msg.toolCallId
          : undefined
      if (callId === undefined) continue

      const errObj = typeof data.error === 'object' && data.error !== null && !Array.isArray(data.error)
        ? data.error as Record<string, unknown>
        : undefined
      const isAbortErr = errObj?.code === 'ABORTED' || errObj?.name === 'AbortError'
      const isError = msg.isError === true || errObj !== undefined
      if (isAbortErr) {
        result.set(callId, 'aborted')
      } else if (isError) {
        result.set(callId, 'missing-or-unknown')
      } else {
        result.set(callId, 'succeeded')
      }
    }
  } catch {
    /* Missing or unreadable session log falls back to missing-or-unknown per action. */
  }
  return result
}

const RECOVERY_HELPER_MAX_STDOUT_BYTES = 32_768

/**
 * Run one bounded local recovery helper subprocess, awaiting BOTH process exit AND stdout close
 * within a single shared deadline, rejecting stdout overflow explicitly (never truncating and
 * accepting), never treating post-spawn request/kill errors as process exit, and exposing
 * `lateExit` + `retryKill` when a live child fails to exit within the hard join window.
 * @param sealed - sealed `.app` bundle paths.
 * @param args - recovery helper CLI arguments.
 * @param leaseFds - inherited desktop lease file descriptors.
 * @param timeoutMs - shared overall timeout budget in milliseconds.
 * @param signal - optional caller abort signal.
 * @param spawnProcess - optional spawn override for controlled inert-child unit testing.
 * @returns structured {@link RecoveryHelperRunResult}.
 */
export function runRecoveryHelperProcess(
  sealed: SealedAssistBundlePaths,
  args: readonly string[],
  leaseFds: readonly number[],
  timeoutMs: number,
  signal?: AbortSignal,
  spawnProcess: (
    command: string,
    spawnArgs: readonly string[],
    options: { readonly stdio: readonly ('ignore' | 'pipe' | number)[]; readonly env: NodeJS.ProcessEnv },
  ) => RecoveryHelperChildHandle = (cmd, spawnArgs, opts) => spawn(cmd, [...spawnArgs], { stdio: [...opts.stdio], env: opts.env }),
): Promise<RecoveryHelperRunResult> {
  if (signal?.aborted) {
    return Promise.resolve({ exitCode: -1, stdout: '', exited: true, overflow: false })
  }
  return new Promise((resolveRun) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let killGraceTimer: ReturnType<typeof setTimeout> | undefined
    let hardJoinTimer: ReturnType<typeof setTimeout> | undefined
    let terminateStarted = false
    let spawnSucceeded = false
    let exited = false
    let exitCode = -1
    let stdoutEnded = false
    let stdoutClosed = false
    let streamErrored = false
    let stdout = ''
    let stdoutBytes = 0
    let stdoutOverflow = false
    let timedOutOrAborted = false
    let resolveLateExit!: () => void
    const lateExit = new Promise<void>((r) => { resolveLateExit = r })

    let child: RecoveryHelperChildHandle
    try {
      child = spawnProcess(sealed.helperPath, args, {
        stdio: ['ignore', 'pipe', 'pipe', ...leaseFds],
        env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
      })
    } catch {
      resolveLateExit()
      resolveRun({ exitCode: -1, stdout: '', exited: true, overflow: false })
      return
    }

    if (child.pid !== undefined) {
      spawnSucceeded = true
    }
    if (child.stdout === null) {
      stdoutEnded = true
      stdoutClosed = true
    }

    const retryKill = (): void => {
      if (child.exitCode !== null || child.signalCode !== null) return
      try { child.kill('SIGKILL') } catch { /* ignore; child exit state checked separately */ }
    }

    const finish = (code: number, out: string, isExited: boolean, overflow: boolean): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      if (killGraceTimer !== undefined) clearTimeout(killGraceTimer)
      if (hardJoinTimer !== undefined) clearTimeout(hardJoinTimer)
      signal?.removeEventListener('abort', onAbort)
      resolveRun({
        exitCode: code,
        stdout: out,
        exited: isExited,
        overflow,
        ...(isExited ? {} : { lateExit, retryKill }),
      })
    }

    const checkComplete = (): void => {
      if (!exited || !stdoutClosed) return
      const prematureOrErrored = !stdoutEnded || streamErrored
      const rejected = stdoutOverflow || timedOutOrAborted || prematureOrErrored
      finish(rejected ? -1 : exitCode, stdout, true, rejected)
    }

    const terminateAndAwaitExit = (): void => {
      timedOutOrAborted = true
      if (child.exitCode !== null || child.signalCode !== null) {
        exited = true
        exitCode = child.exitCode ?? -1
        resolveLateExit()
        if (!stdoutClosed) {
          try { child.stdout?.destroy() } catch { /* ignore */ }
          stdoutClosed = true
        }
        finish(-1, stdout, true, true)
        return
      }
      if (terminateStarted) return
      terminateStarted = true
      try { child.kill('SIGTERM') } catch { /* do not assume exited when kill throws */ }
      killGraceTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL') } catch { /* do not assume exited when kill throws */ }
        }
      }, 250)
      killGraceTimer.unref()
      /* Never claim exited=true unless child actually emits exit/close within bounded join window! */
      hardJoinTimer = setTimeout(() => {
        const actuallyExited = exited || child.exitCode !== null || child.signalCode !== null
        if (actuallyExited) {
          resolveLateExit()
        }
        finish(-1, stdout, actuallyExited, true)
      }, 1_500)
      hardJoinTimer.unref()
    }

    const onAbort = (): void => {
      terminateAndAwaitExit()
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    timer = setTimeout(() => {
      terminateAndAwaitExit()
    }, Math.max(10, timeoutMs))
    timer.unref()

    child.once('spawn', () => {
      spawnSucceeded = true
    })
    child.stdout?.on('error', () => {
      streamErrored = true
      stdoutClosed = true
      checkComplete()
    })
    child.stdout?.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      stdoutBytes += buf.byteLength
      if (stdoutBytes > RECOVERY_HELPER_MAX_STDOUT_BYTES) {
        stdoutOverflow = true
        return
      }
      if (!stdoutOverflow) {
        stdout += buf.toString('utf8')
      }
    })
    child.stdout?.once('end', () => {
      stdoutEnded = true
      stdoutClosed = true
      checkComplete()
    })
    child.stdout?.once('close', () => {
      if (child.stdout?.readableEnded === true) {
        stdoutEnded = true
      }
      stdoutClosed = true
      checkComplete()
    })
    child.stderr?.on('error', () => { /* handle stderr errors without throwing unhandled */ })
    child.stderr?.on('data', () => { /* drain stderr so child never blocks on pipe buffer */ })
    /* Keep error listener attached through final join so repeated async errors on live handles never throw! */
    child.on('error', () => {
      /* ONLY a pre-spawn error (never created a PID) confirms no live child exists!
         Any post-spawn error (kill/stdio/request failure) MUST NOT claim exited=true! */
      if (!spawnSucceeded && child.pid === undefined) {
        exited = true
        stdoutEnded = true
        stdoutClosed = true
        resolveLateExit()
        finish(-1, stdout, true, false)
        return
      }
      terminateAndAwaitExit()
    })
    child.once('exit', (code) => {
      exited = true
      if (code !== null) exitCode = code
      resolveLateExit()
      if (timedOutOrAborted && !stdoutClosed) {
        try { child.stdout?.destroy() } catch { /* ignore */ }
        stdoutClosed = true
      }
      checkComplete()
    })
    child.once('close', (code) => {
      exited = true
      if (code !== null) exitCode = code
      if (child.stdout?.readableEnded === true) {
        stdoutEnded = true
        stdoutClosed = true
      }
      resolveLateExit()
      checkComplete()
    })
  })
}

function isExecutableRegularFile(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) return false
    accessSync(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

function defaultRunRecoveryHelper(
  sealed: SealedAssistBundlePaths,
  args: readonly string[],
  leaseFds: readonly number[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<RecoveryHelperRunResult> {
  return runRecoveryHelperProcess(sealed, args, leaseFds, timeoutMs, signal)
}

function parseSanitizedRecoveryHelperOutput(
  exitCode: number,
  rawStdout: string,
  exited: boolean,
  overflow: boolean = false,
): DesktopAssistRecoveryCheckResult {
  if (!exited || overflow || exitCode !== 0) {
    return { status: 'unavailable' }
  }
  const lines = rawStdout.trim().split('\n').map(l => l.trim()).filter(l => l.length > 0)
  /* Require EXACTLY ONE valid JSON response line; reject multi-line, conflicting, or trailing malformed output! */
  if (lines.length !== 1) {
    return { status: 'unavailable' }
  }
  const line = lines[0]
  if (line === undefined) return { status: 'unavailable' }
  try {
    const raw: unknown = JSON.parse(line)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return { status: 'unavailable' }
    }
    const parsed = raw as Record<string, unknown>
    if (parsed.ok === true && parsed.status === 'checked' && typeof parsed.empty === 'boolean') {
      return { status: 'checked', empty: parsed.empty }
    }
    if (parsed.ok === false && parsed.status === 'cancelled') {
      return { status: 'cancelled' }
    }
    if (parsed.ok === false && parsed.status === 'manual-inspection') {
      return { status: 'manual-inspection' }
    }
    return { status: 'unavailable' }
  } catch {
    return { status: 'unavailable' }
  }
}

const PRIVACY_PANE_URLS: Readonly<Record<DesktopAssistPrivacyPane, string>> = {
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  'input-monitoring': 'x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent',
  'screen-recording': 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
}

/* v8 ignore start -- OS subprocess wrappers covered via injectable DesktopAssistHostOps seams */
function defaultRunHelperCli(
  helperPath: string,
  args: readonly string[],
  timeoutMs: number,
): { readonly status: number | null; readonly stdout: string; readonly stderr?: string } {
  if (!existsSync(helperPath)) {
    return { status: -1, stdout: '', stderr: 'helper_missing' }
  }
  const res = spawnSync(helperPath, [...args], {
    encoding: 'utf8',
    timeout: Math.max(200, timeoutMs),
    maxBuffer: 2 * 1024 * 1024,
  })
  return {
    status: res.error !== undefined ? -1 : res.status,
    stdout: typeof res.stdout === 'string' ? res.stdout : '',
    ...(typeof res.stderr === 'string' ? { stderr: res.stderr } : {}),
  }
}

function defaultRequestMicrophoneCli(
  helperPath: string,
  timeoutMs: number,
): Promise<{ readonly status: number | null; readonly stdout: string }> {
  if (!existsSync(helperPath)) {
    return Promise.resolve({ status: -1, stdout: '' })
  }
  return new Promise((resolveRun) => {
    let settled = false
    let stdout = ''
    let child: ChildProcess
    try {
      child = spawn(helperPath, ['--request-microphone'], {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
      })
    } catch {
      resolveRun({ status: -1, stdout: '' })
      return
    }
    const finish = (status: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveRun({ status, stdout })
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      finish(-1)
    }, Math.max(500, timeoutMs))
    timer.unref()
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < 65_536) stdout += chunk
    })
    child.once('error', () => { finish(-1) })
    child.once('close', (code) => { finish(code) })
  })
}

function defaultRunOpenCommand(
  args: readonly string[],
): { readonly status: number | null; readonly stderr?: string } {
  const res = spawnSync('/usr/bin/open', [...args], { encoding: 'utf8', timeout: 3_000 })
  return {
    status: res.error !== undefined ? -1 : res.status,
    ...(typeof res.stderr === 'string' ? { stderr: res.stderr } : {}),
  }
}

function inspectResponsibleBuildDarwin(paths: SealedAssistBundlePaths): DesktopAssistResponsibleBuildInfo {
  const disp = spawnSync('/usr/bin/codesign', ['--display', '--verbose=4', paths.appRoot], {
    encoding: 'utf8',
    timeout: 1_500,
  })
  if (disp.error !== undefined || disp.status !== 0 || typeof disp.stderr !== 'string') {
    return { sealedBundleDetected: true, appBundlePath: paths.appRoot, signingMode: 'unverified' }
  }
  const parsed = parseCodesignDisplayIdentity(disp.stderr)
  return {
    sealedBundleDetected: true,
    appBundlePath: paths.appRoot,
    signingMode: parsed.signingMode,
    ...(parsed.cdHash === undefined ? {} : { cdHash: parsed.cdHash }),
    ...(parsed.teamId === undefined ? {} : { teamId: parsed.teamId }),
  }
}

function inspectTargetAppDarwin(pid: number, _bundleId: string): { readonly signingTeam: string; readonly version: string } {
  const ps = spawnSync('/bin/ps', ['-ww', '-o', 'comm=', '-p', String(pid)], { encoding: 'utf8', timeout: 1_000 })
  const exePath = ps.status === 0 && typeof ps.stdout === 'string' ? ps.stdout.trim() : ''
  let signingTeam = 'adhoc'
  let version = '0.0'
  if (exePath.length > 0) {
    const disp = spawnSync('/usr/bin/codesign', ['--display', '--verbose=4', exePath], { encoding: 'utf8', timeout: 1_000 })
    if (disp.status === 0 && typeof disp.stderr === 'string') {
      const id = parseCodesignDisplayIdentity(disp.stderr)
      if (id.teamId !== undefined && id.teamId.length > 0) {
        signingTeam = id.teamId
      } else if (id.isAppleSigned) {
        signingTeam = 'apple'
      }
    }
    const appIdx = exePath.indexOf('.app/Contents/MacOS/')
    if (appIdx > 0) {
      const plistPath = join(exePath.slice(0, appIdx + 4), 'Contents', 'Info.plist')
      if (existsSync(plistPath)) {
        const pl = spawnSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', plistPath], {
          encoding: 'utf8',
          timeout: 800,
        })
        if (pl.status === 0 && typeof pl.stdout === 'string' && pl.stdout.trim().length > 0) {
          version = pl.stdout.trim()
        }
      }
    }
  }
  return { signingTeam, version }
}
/* v8 ignore stop */

/**
 * Infer whether a user task explicitly asks to open or create a fresh document in
 * macOS TextEdit (`textedit-new`) or Apple Notes (`notes`) when the currently selected
 * target does not already satisfy that request.
 * @param taskText - User task instruction text.
 * @param selectedBundleId - Currently selected target bundle ID, if any.
 * @returns Closed quick-prepare target or `undefined`.
 */
export function inferQuickAppTargetFromTask(
  taskText: string,
  selectedBundleId?: string,
): DesktopAssistQuickAppTarget | undefined {
  const lower = taskText.trim().toLowerCase()
  if (lower.length === 0) return undefined
  const mentionsTextEdit = lower.includes('记事本')
    || lower.includes('文本编辑')
    || lower.includes('textedit')
    || lower.includes('notepad')
  if (mentionsTextEdit) {
    const asksNewDoc = lower.includes('新建')
      || lower.includes('new doc')
      || lower.includes('new file')
      || lower.includes('new draft')
    if (selectedBundleId !== 'com.apple.TextEdit' || asksNewDoc) {
      return 'textedit-new'
    }
  }
  const mentionsNotes = lower.includes('备忘录') || lower.includes('apple notes')
  if (mentionsNotes && selectedBundleId !== 'com.apple.Notes') {
    return 'notes'
  }
  return undefined
}

/**
 * Apply one Host supervision event to the sanitized active-run banner state.
 * @param cur - Current active-run snapshot.
 * @param ev - Structured Host event emitted during the run.
 * @returns Updated active-run snapshot.
 */
export function applyAssistHostEventToRunView(
  cur: DesktopAssistActiveRunView,
  ev: DesktopAssistHostEvent,
): DesktopAssistActiveRunView {
  if (ev.type === 'native_start_confirmed') {
    return { ...cur, status: 'running' }
  }
  if (ev.type === 'control_event') {
    if (ev.action === 'takeover' || ev.action === 'observer_pause' || ev.action === 'barge_in_pause') {
      return { ...cur, status: 'paused' }
    }
    if (ev.action === 'resume') {
      return { ...cur, status: 'running' }
    }
    return cur
  }
  if (ev.type === 'step_guidance') {
    const text = ev.instruction.trim() || ev.label.trim()
    return text.length > 0 ? { ...cur, lastGuidance: text } : cur
  }
  if ((ev.type === 'worker_result' || ev.type === 'turn_completed') && ev.sessionId.length > 0) {
    return { ...cur, sessionId: ev.sessionId }
  }
  return cur
}

/**
 * Parse `codesign --display --verbose=4` stderr lines into signing mode, CDHash, Team ID, and Apple-signed flag.
 * @param stderr - Raw `codesign --display --verbose=4` output.
 * @returns Parsed signing identity metadata.
 */
export function parseCodesignDisplayIdentity(stderr: string): {
  readonly signingMode: 'internal-adhoc' | 'public-developer-id' | 'unverified'
  readonly cdHash?: string | undefined
  readonly teamId?: string | undefined
  readonly isAppleSigned: boolean
} {
  const lines = stderr.split(/\r?\n/).map(l => l.trim())
  let cdHash: string | undefined
  let teamId: string | undefined
  let isAdhoc = false
  let hasDeveloperId = false
  let isAppleSigned = false
  for (const line of lines) {
    if (line.startsWith('CDHash=')) {
      const v = line.slice('CDHash='.length).trim()
      if (v.length > 0) cdHash = v
    } else if (line.startsWith('TeamIdentifier=')) {
      const v = line.slice('TeamIdentifier='.length).trim()
      if (v.length > 0 && v !== 'not set') teamId = v
    } else if (line === 'Signature=adhoc') {
      isAdhoc = true
    } else if (line.startsWith('Authority=Developer ID Application:')) {
      hasDeveloperId = true
    } else if (line === 'Authority=Software Signing' || line.startsWith('Authority=Apple ')) {
      isAppleSigned = true
    }
  }
  const signingMode = hasDeveloperId && teamId !== undefined
    ? 'public-developer-id'
    : (isAdhoc || cdHash !== undefined ? 'internal-adhoc' : 'unverified')
  return {
    signingMode,
    ...(cdHash === undefined ? {} : { cdHash }),
    ...(teamId === undefined ? {} : { teamId }),
    isAppleSigned,
  }
}

interface RawProbeWindowRow {
  readonly windowId: number
  readonly pid: number
  readonly appName: string
  readonly bundleId: string
  readonly title: string
  readonly order: number
  readonly bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  readonly document?: string | undefined
}

function parseRequestMicrophoneStdout(
  stdout: string,
): 'authorized' | 'denied' | 'not-determined' | 'restricted' | undefined {
  for (const line of stdout.trim().split('\n').reverse()) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (typeof parsed !== 'object' || parsed === null) continue
      const mic = (parsed as Record<string, unknown>).microphone
      if (mic === 'authorized' || mic === 'denied' || mic === 'not-determined' || mic === 'restricted') {
        return mic
      }
    } catch {
      /* ignore non-JSON diagnostic lines */
    }
  }
  return undefined
}

function parseHelperProbeStdout(stdout: string): {
  readonly permissions?: DesktopAssistPermissionState | undefined
  readonly windows: readonly RawProbeWindowRow[]
  readonly documents: readonly string[]
} {
  const lines = stdout.trim().split('\n').map(l => l.trim()).filter(l => l.length > 0)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]
    if (line === undefined || !line.startsWith('{')) continue
    try {
      const raw: unknown = JSON.parse(line)
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
      const obj = raw as Record<string, unknown>
      if (obj.ok !== true) continue
      const permsObj = typeof obj.permissions === 'object' && obj.permissions !== null && !Array.isArray(obj.permissions)
        ? obj.permissions as Record<string, unknown>
        : undefined
      const micStatus = permsObj?.microphone === 'authorized'
        || permsObj?.microphone === 'denied'
        || permsObj?.microphone === 'not-determined'
        || permsObj?.microphone === 'restricted'
        ? permsObj.microphone
        : undefined
      const permissions: DesktopAssistPermissionState | undefined = permsObj === undefined
        ? undefined
        : {
          accessibility: permsObj.accessibility === true,
          inputMonitoring: permsObj.inputMonitoring === true,
          screenRecording: permsObj.screenRecording === true,
          ...(micStatus === undefined ? {} : { microphone: micStatus }),
        }
      const windows: RawProbeWindowRow[] = []
      if (Array.isArray(obj.windows)) {
        for (const item of obj.windows) {
          if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
          const w = item as Record<string, unknown>
          const b = typeof w.bounds === 'object' && w.bounds !== null && !Array.isArray(w.bounds)
            ? w.bounds as Record<string, unknown>
            : undefined
          const pid = typeof w.pid === 'number' ? w.pid : 0
          const windowId = typeof w.windowId === 'number' ? w.windowId : 0
          const width = typeof b?.width === 'number' ? b.width : 0
          const height = typeof b?.height === 'number' ? b.height : 0
          if (pid <= 1 || windowId <= 0 || width < 40 || height < 30) continue
          const doc = typeof w.document === 'string' && w.document.trim().length > 0 ? w.document.trim() : undefined
          windows.push({
            windowId,
            pid,
            appName: typeof w.appName === 'string' ? w.appName : '',
            bundleId: typeof w.bundleId === 'string' ? w.bundleId : '',
            title: typeof w.title === 'string' ? w.title : '',
            order: typeof w.order === 'number' ? w.order : 0,
            bounds: {
              x: typeof b?.x === 'number' ? b.x : 0,
              y: typeof b?.y === 'number' ? b.y : 0,
              width,
              height,
            },
            ...(doc === undefined ? {} : { document: doc }),
          })
        }
      }
      const documents: string[] = Array.isArray(obj.documents)
        ? obj.documents.filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
        : []
      return { ...(permissions === undefined ? {} : { permissions }), windows, documents }
    } catch {
      continue
    }
  }
  return { windows: [], documents: [] }
}

function groupProbeWindowsByApp(
  rows: readonly RawProbeWindowRow[],
  excludedPids: ReadonlySet<number>,
  screenRecordingGranted: boolean,
  resolveMeta: (pid: number, bundleId: string) => { readonly signingTeam: string; readonly version: string },
): readonly DesktopAssistRunningAppCandidate[] {
  const byPid = new Map<number, { appName: string; bundleId: string; windows: DesktopAssistWindowCandidate[] }>()
  for (const row of rows) {
    if (excludedPids.has(row.pid)) continue
    if (
      row.bundleId === 'com.octopus.dsh.assist-helper'
      || row.bundleId === 'com.alata.octopus-dsh'
      || row.bundleId === 'studio.octopus.dsh'
    ) {
      continue
    }
    let entry = byPid.get(row.pid)
    if (entry === undefined) {
      entry = {
        appName: row.appName || row.bundleId || `PID ${String(row.pid)}`,
        bundleId: row.bundleId,
        windows: [],
      }
      byPid.set(row.pid, entry)
    }
    entry.windows.push({
      windowId: row.windowId,
      title: row.title,
      order: row.order,
      bounds: row.bounds,
      ...(row.document === undefined ? {} : { document: row.document }),
    })
  }
  const apps: DesktopAssistRunningAppCandidate[] = []
  for (const [pid, entry] of byPid.entries()) {
    const meta = resolveMeta(pid, entry.bundleId)
    const nonEmptyTitles = entry.windows.map(w => w.title.trim()).filter(t => t.length > 0)
    const titlesSuppressed = !screenRecordingGranted || nonEmptyTitles.length === 0
    const uniqueTitles = new Set(nonEmptyTitles)
    const ambiguousTitles = entry.windows.length > 1 && (titlesSuppressed || uniqueTitles.size < entry.windows.length)
    apps.push({
      pid,
      appName: entry.appName,
      bundleId: entry.bundleId,
      signingTeam: meta.signingTeam,
      version: meta.version,
      titlesSuppressed,
      ambiguousTitles,
      windows: entry.windows,
    })
  }
  return apps
}

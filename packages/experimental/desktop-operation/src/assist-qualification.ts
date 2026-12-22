/**
 * Sealed internal-readiness diagnostic composition and operator-supervised P0 qualification
 * consumer for Octopus Desktop Assistance.
 *
 * Strictly pins all live qualification launches to the isolated, signed disposable two-window
 * fixture application (`dev.octopus.assist.two-window-fixture` v1.0), fixed canonical draft
 * documents, fixed allowlisted controls, and closed scenario task scopes. Consumes the existing
 * {@link DesktopAssistService.launchTask} path without bypassing carrier ancestry, native Start
 * confirmation, lease ownership, timing ceilings, or default-off production policy.
 * @module @deepseek-ai/dsh-experimental-desktop-operation/assist-qualification
 */

import {
  ASSIST_APPROVED_ADAPTER_ID,
  ASSIST_APPROVED_CREDENTIAL_REF,
  ASSIST_APPROVED_MODEL_ID,
  ASSIST_APPROVED_PROVIDER_ID,
  ASSIST_DEFAULT_REMOTE_ENDPOINT_URL,
  ASSIST_MAX_COMBINED_SHUTDOWN_MS,
  ASSIST_MAX_REVOCATION_BUDGET_MS,
  DEFAULT_ASSIST_POLICY_CONFIG,
  resolveAssistPolicyConfig,
  type DesktopAssistPolicyConfig,
} from './assist-config.ts'
import type {
  DesktopAssistHostEvent,
  DesktopAssistLaunchOutcome,
  DesktopAssistLaunchRequest,
  DesktopAssistService,
} from './assist-host.ts'
import { canonicalizeDocumentScopeIdentity, DESKTOP_ASSIST_PRESET_ID } from './assist-service.ts'
import type { AssistSigningVerificationMode } from './assist-supervisor.ts'

/** Exact immutable bundle identifier of the disposable two-window qualification fixture. */
export const QUALIFICATION_FIXTURE_BUNDLE_ID = 'dev.octopus.assist.two-window-fixture' as const

/** Exact immutable application name of the disposable two-window qualification fixture. */
export const QUALIFICATION_FIXTURE_APP_NAME = 'OctopusTwoWindowFixture' as const

/** Exact immutable version string of the disposable two-window qualification fixture. */
export const QUALIFICATION_FIXTURE_VERSION = '1.0' as const

/** Canonical draft document URIs exposed by the disposable two-window qualification fixture. */
export const QUALIFICATION_FIXTURE_DOCUMENTS = Object.freeze({
  form: 'file:///private/tmp/octopus-fixture/form.draft',
  contact: 'file:///private/tmp/octopus-fixture/contact.draft',
  notes: 'file:///private/tmp/octopus-fixture/notes.draft',
} as const)

/** Required initial two-window canonical document set exposed by the disposable fixture. */
export const REQUIRED_INITIAL_FIXTURE_DOCUMENTS = Object.freeze([
  QUALIFICATION_FIXTURE_DOCUMENTS.form,
  QUALIFICATION_FIXTURE_DOCUMENTS.contact,
] as const)

/** Exact allowlisted plain-text control identifiers inside the disposable two-window fixture. */
export const QUALIFICATION_FIXTURE_CONTROLS = Object.freeze([
  'fixture-dept-field',
  'fixture-contact-field',
  'fixture-notes-field',
] as const)

/** Exact 6 interactive/hardware line-266 qualification case identifiers. */
export const QUALIFICATION_SCENARIO_IDS = Object.freeze([
  'line266-human-origin-native-start-and-two-window-edit',
  'line266-human-origin-guide-next-and-takeover-resume',
  'line266-tcc-permission-permutations-and-revocation',
  'line266-dual-display-and-two-session-isolation',
  'line266-tauri-shell-hang-and-crash-recovery',
  'line266-delayed-setter-and-user-interference',
] as const)

/** Closed union of the 6 line-266 operator qualification scenario IDs. */
export type QualificationScenarioId = (typeof QUALIFICATION_SCENARIO_IDS)[number]

/** Required TCC permission permutation labels for scenario 3. */
export const REQUIRED_TCC_PERMUTATIONS = Object.freeze([
  'ax-denied',
  'sr-denied-suppressed-titles',
  'im-denied-guide-allowed-edit-blocked',
  'im-revoked-mid-task',
] as const)

/** Closed union of required TCC permission permutation IDs. */
export type TccPermutationId = (typeof REQUIRED_TCC_PERMUTATIONS)[number]

/** Maximum bounded `--delayed-ax-ms` accepted by the disposable fixture. */
export const MAX_QUALIFICATION_DELAYED_AX_MS = 5000

/** Minimum trials required by plan line 274 for delayed-setter vs user interference. */
export const MIN_DELAYED_SETTER_TRIALS = 100

/** Immutable specification for one pinned operator qualification scenario. */
export interface QualificationScenarioSpec {
  readonly id: QualificationScenarioId
  readonly mode: 'guide' | 'edit'
  readonly taskText: string
  readonly allowedDocuments: readonly string[]
  readonly requiresAccessibility: boolean
  readonly requiresInputMonitoring: boolean
  readonly requiresDualDisplay: boolean
  readonly delayedAxMs: number
}

/** Immutable closed table of all 6 pinned operator qualification scenarios. */
export const QUALIFICATION_SCENARIO_SPECS: Readonly<Record<QualificationScenarioId, QualificationScenarioSpec>> = Object.freeze({
  'line266-human-origin-native-start-and-two-window-edit': Object.freeze({
    id: 'line266-human-origin-native-start-and-two-window-edit',
    mode: 'edit',
    taskText: 'Enter Community Services in Department on the form draft and Lin as Contact in the contact draft. Do not submit the form.',
    allowedDocuments: REQUIRED_INITIAL_FIXTURE_DOCUMENTS,
    requiresAccessibility: true,
    requiresInputMonitoring: true,
    requiresDualDisplay: false,
    delayedAxMs: 0,
  }),
  'line266-human-origin-guide-next-and-takeover-resume': Object.freeze({
    id: 'line266-human-origin-guide-next-and-takeover-resume',
    mode: 'guide',
    taskText: 'Guide me to fill Department on the form draft and Contact in the contact draft without editing fields.',
    allowedDocuments: REQUIRED_INITIAL_FIXTURE_DOCUMENTS,
    requiresAccessibility: true,
    requiresInputMonitoring: true,
    requiresDualDisplay: false,
    delayedAxMs: 0,
  }),
  'line266-tcc-permission-permutations-and-revocation': Object.freeze({
    id: 'line266-tcc-permission-permutations-and-revocation',
    mode: 'guide',
    taskText: 'Observe the disposable two-window draft fixture under operator-managed permission states.',
    allowedDocuments: REQUIRED_INITIAL_FIXTURE_DOCUMENTS,
    requiresAccessibility: false,
    requiresInputMonitoring: false,
    requiresDualDisplay: false,
    delayedAxMs: 0,
  }),
  'line266-dual-display-and-two-session-isolation': Object.freeze({
    id: 'line266-dual-display-and-two-session-isolation',
    mode: 'edit',
    taskText: 'Verify isolated editing on the disposable two-window draft fixture across two physical displays while rejecting a concurrent second session.',
    allowedDocuments: REQUIRED_INITIAL_FIXTURE_DOCUMENTS,
    requiresAccessibility: true,
    requiresInputMonitoring: true,
    requiresDualDisplay: true,
    delayedAxMs: 0,
  }),
  'line266-tauri-shell-hang-and-crash-recovery': Object.freeze({
    id: 'line266-tauri-shell-hang-and-crash-recovery',
    mode: 'guide',
    taskText: 'Verify stalled desktop shell watchdog revocation, termination within monotonic bounds, and replacement recovery.',
    allowedDocuments: REQUIRED_INITIAL_FIXTURE_DOCUMENTS,
    requiresAccessibility: true,
    requiresInputMonitoring: false,
    requiresDualDisplay: false,
    delayedAxMs: 0,
  }),
  'line266-delayed-setter-and-user-interference': Object.freeze({
    id: 'line266-delayed-setter-and-user-interference',
    mode: 'edit',
    taskText: 'Run delayed conditional writes on Department while preserving every manual user edit without overwriting.',
    allowedDocuments: REQUIRED_INITIAL_FIXTURE_DOCUMENTS,
    requiresAccessibility: true,
    requiresInputMonitoring: true,
    requiresDualDisplay: false,
    delayedAxMs: 150,
  }),
})

/** Verified signed build metadata collected from the installed `.app` via real OS probes. */
export interface QualificationBuildIdentity {
  readonly appVersion: string
  readonly signingMode: AssistSigningVerificationMode
  readonly teamId?: string
  readonly helperCdHash: string
  readonly allowTestHarness: boolean
  readonly manifestVerified: boolean
}

/** Non-prompting OS permission snapshot returned by `octopus-assist-helper --probe-permissions`. */
export interface QualificationPermissionProbe {
  readonly ok?: boolean
  readonly reason?: string
  readonly accessibility: boolean
  readonly inputMonitoring: boolean
  readonly screenRecording: boolean
}

/** Result of one foreground focus observation (never silently downgrades probe failure to false). */
export type QualificationFocusCheckResult =
  | {
    readonly ok: true
    readonly frontmostPid: number
    readonly focusStolen: boolean
  }
  | {
    readonly ok: false
    readonly reason: string
  }

/** Outcome of joining and reaping an owned disposable fixture child process. */
export interface OwnedDisposableFixtureReapResult {
  readonly reaped: boolean
  readonly reason?: string
}

/** One probed physical display reported by OS display topology inspection. */
export interface QualificationDisplayInfo {
  readonly displayId: string
  readonly width: number
  readonly height: number
}

/** Probed process identity of the owned disposable two-window fixture application. */
export interface DisposableFixtureProcessProbe {
  readonly pid: number
  readonly alive?: boolean
  readonly initialStartTime?: string
  readonly startTime: string
  readonly executablePath: string
  readonly arch: string
  readonly bundleId: string
  readonly signingTeam: string
  readonly version: string
  readonly codeSignValid: boolean
  readonly documents: readonly string[]
}

/** Snapshot parsed from the disposable fixture's `state.json`. */
export interface DisposableFixtureStateSnapshot {
  readonly pid: number
  readonly secureReadCounter: number
  readonly deptValue: string
  readonly contactValue: string
  readonly documents: readonly string[]
  readonly focusGainedCount?: number
  readonly windowCount?: number
  readonly windowDisplays?: readonly WindowDisplayBinding[]
}

/**
 * JSON-safe monotonic nanosecond timestamp representation (`CLOCK_UPTIME_RAW` origin).
 * Canonical uint64 decimal strings (`"0"` through `"18446744073709551615"`) preserve full
 * precision beyond 104 days of uptime; non-negative safe integers are accepted by pure
 * evaluators and converted to `bigint` before any comparison.
 */
export type QualificationMonotonicNs = string | number

/** Parsed fixture JSONL event emitted by `two-window-fixture.swift`. */
export type FixtureEventRecord =
  | {
    readonly type: 'fixture_ready'
    readonly pid: number
    readonly monotonicNs: string
    readonly windows: number
  }
  | {
    readonly type: 'fixture_focus_gained'
    readonly pid: number
    readonly monotonicNs: string
    readonly focusGainedCount: number
  }
  | {
    readonly type: 'field_write'
    readonly pid: number
    readonly monotonicNs: string
    readonly field: string
    readonly requestedValue: string
    readonly finalValue: string
    readonly incarnation: number
    readonly source: string
    readonly overwroteManualEdit: boolean
    readonly writeCounter: number
  }
  | {
    readonly type: 'manual_user_edit'
    readonly pid: number
    readonly monotonicNs: string
    readonly field: string
    readonly finalValue: string
    readonly incarnation: number
    readonly manualEditVersion: number
  }
  | {
    readonly type: 'conditional_refused'
    readonly pid: number
    readonly monotonicNs: string
    readonly field: string
    readonly requestedValue: string
    readonly finalValue: string
    readonly incarnation: number
    readonly manualEditVersion: number
    readonly conditionalRefusedCounter: number
    readonly source?: string
    readonly delayedMs?: number
  }
  | {
    readonly type: 'control_replaced'
    readonly pid: number
    readonly monotonicNs: string
    readonly field: string
    readonly incarnation: number
  }
  | {
    readonly type: 'third_window_opened'
    readonly pid: number
    readonly monotonicNs: string
    readonly windowCount: number
  }
  | {
    readonly type: 'secure_field_read_violation'
    readonly pid: number
    readonly monotonicNs: string
    readonly secureReadCounter: number
  }

/** Result of parsing and strictly filtering a fixture JSONL log against startup and run windows. */
export interface ParsedFixtureEventLog {
  readonly fixtureReadySeen: boolean
  readonly events: readonly FixtureEventRecord[]
  readonly malformedLines: number
  readonly wrongPidLines: number
  readonly outOfWindowLines: number
}

/** Summary of sealed worker session JSONL parsed from `$DSH_HOME/sessions/_no-cwd/<sessionId>/`. */
export interface ParsedWorkerSessionLog {
  readonly validHeader: boolean
  readonly sessionId: string
  readonly agentPreset: string
  readonly hasCwd: boolean
  readonly stepCount: number
  readonly userMessageCount: number
  readonly toolCallNames: readonly string[]
  readonly turnEndKinds: readonly string[]
  readonly completedToolNames?: readonly string[]
  readonly failedToolResultCount?: number
  readonly abortedToolResultCount?: number
  readonly duplicateToolResultCount?: number
  readonly unmatchedToolResultCount?: number
  readonly unresolvedToolCallCount?: number
}

/** Closed union of accepted native control bar actions in operator qualification. */
export type QualificationControlAction = 'next' | 'takeover' | 'resume' | 'stop' | 'observer_pause'

/** Decoded Host-originated native start or control bar transition event (canonical uint64 decimal string wire). */
export type DecodedQualificationControlHostEvent =
  | {
    readonly type: 'native_start_confirmed'
    readonly monotonicNs: string
    readonly revocationSeq: number
  }
  | {
    readonly type: 'control_event'
    readonly action: QualificationControlAction
    readonly monotonicNs: string
    readonly revocationSeq: number
  }

/** Run-correlated native control bar transition observation (never a raw counter). */
export interface NativeBarTransitionObservation {
  readonly action: QualificationControlAction
  readonly runId: string
  readonly sessionId: string
  readonly helperPid: number
  readonly monotonicNs: QualificationMonotonicNs
  readonly revocationSeq: number
}

/** Run-correlated outcome of one `DesktopAssistService.launchTask` execution. */
export interface QualificationRunObservation {
  readonly runId: string
  readonly sessionId: string
  readonly supervisorPid: number
  readonly helperPid: number
  readonly helperPgid: number
  readonly runStartMonotonicNs: QualificationMonotonicNs
  readonly runEndMonotonicNs: QualificationMonotonicNs
  readonly handshakeOk: boolean
  readonly nativeStartConfirmed: boolean
  readonly workerOutcome: string
  readonly verifiedEdits: number
  readonly hostEvents: readonly DesktopAssistHostEvent[]
  readonly guidanceTimestampsNs?: readonly QualificationMonotonicNs[]
  readonly teardownConfirmed: boolean
  readonly fixtureReapConfirmed?: boolean
  readonly coldHistoryConfirmed: boolean
  readonly focusChecksPerformed: number
  readonly focusStolenToFixture: boolean
  readonly focusCheckFailedReason?: string
  readonly independentForegroundPids?: readonly number[]
  readonly sessionLog?: ParsedWorkerSessionLog
  readonly barTransitions?: readonly NativeBarTransitionObservation[]
}

/** One operator-supervised TCC permutation probe observation for scenario 3. */
export interface TccPermutationObservation {
  readonly permutation: TccPermutationId
  readonly runId: string
  readonly fixturePid: number
  readonly fixtureStartTime?: string
  readonly fixtureBundleId?: string
  readonly probedAtMonotonicNs: QualificationMonotonicNs
  readonly probeOk: boolean
  readonly helperCdHash: string
  readonly appVersion: string
  readonly signingMode: AssistSigningVerificationMode
  readonly teamId?: string
  readonly permissionsBefore?: QualificationPermissionProbe
  readonly permissions: QualificationPermissionProbe
  readonly guideObserved: boolean
  readonly editBlocked: boolean
  readonly maskedCropEmitted: boolean
  readonly titlesSuppressedObserved: boolean
  readonly ambiguousTitleRefusalObserved?: boolean
  readonly observerDisabledObserved: boolean
  readonly observerDegradedOrStopped: boolean
  readonly hostTccMutated: boolean
}

/** Mapping of one observed fixture window to its verified physical display ID. */
export interface WindowDisplayBinding {
  readonly windowTitle: string
  readonly displayId: string
  readonly windowNumber?: number
}

/** Dual-display & two-session isolation observation for scenario 4. */
export interface DualDisplayIsolationObservation {
  readonly windowDisplayBindings: readonly WindowDisplayBinding[]
  readonly secondSessionRefusalCode: string
  readonly secondSessionRefusalMonotonicNs?: QualificationMonotonicNs
  readonly secondHelperSpawned: boolean
  readonly observedHelperProcessCount: number
  readonly readsBeforeAndAfterRefusalConfirmed?: boolean
  readonly windowIdentityStableConfirmed?: boolean
  readonly documentsStableConfirmed?: boolean
  readonly scopedHelperCountBeforeRefusal?: number
  readonly scopedHelperCountAfterRefusal?: number
}

/** Live stalled Tauri shell & replacement recovery observation for scenario 5. */
export interface TauriShellStallObservation {
  readonly tauriBinaryPresent: boolean
  readonly carrierAncestryVerified: boolean
  readonly shellLivenessChannelAttached: boolean
  readonly foregroundPingOnly: boolean
  readonly pipeRemainedOpenDuringStall: boolean
  readonly downstreamHeartbeatsHealthyBeforeStall: boolean
  readonly downstreamHeartbeatMonotonicNs?: QualificationMonotonicNs
  readonly pipeOpenCheckedMonotonicNs?: QualificationMonotonicNs
  readonly stallDetectedMonotonicNs: QualificationMonotonicNs
  readonly revokedMonotonicNs: QualificationMonotonicNs
  readonly terminatedMonotonicNs: QualificationMonotonicNs
  readonly postTeardownCheckedMonotonicNs?: QualificationMonotonicNs
  readonly survivingHelperOrWorkerCount: number
  readonly survivingTokenHolderCount: number
  readonly flockFreeAfterTeardown: boolean
  readonly replacementReconcileConfirmed: boolean
  readonly replacementDbRowConfirmed: boolean
  readonly replacementDbCheckedMonotonicNs?: QualificationMonotonicNs
  readonly replacementSessionId?: string
}

/** One verified unique delayed-setter vs manual-interference trial bound to an exact run and fixture. */
export interface DelayedSetterTrialRecord {
  readonly runId: string
  readonly sessionId: string
  readonly fixturePid: number
  readonly field: string
  readonly incarnation: number
  readonly manualEditVersion: number
  readonly manualEditMonotonicNs: QualificationMonotonicNs
  readonly refusalMonotonicNs: QualificationMonotonicNs
  readonly refusalSource: 'conditional_refused'
  readonly manualFinalValue: string
  readonly observedFinalValue: string
}

/** Delayed-setter vs manual user interference matrix observation for scenario 6. */
export interface DelayedSetterMatrixObservation {
  readonly delayedAxMs: number
  readonly executedTrials: number
  readonly preservedManualValuesMatch: boolean
  readonly trialRecords?: readonly DelayedSetterTrialRecord[]
}

/** Common run/process correlation fields attached by Primary to readiness telemetry events. */
export interface QualificationTelemetryBindingFields {
  readonly runId?: string
  readonly sessionId?: string
  readonly controlGeneration?: number
  readonly helperPid?: number
  readonly workerPid?: number
}

/** Decoded Host-originated sanitized observation, observer, or shell-liveness telemetry event. */
export type DecodedQualificationTelemetryHostEvent =
  | (QualificationTelemetryBindingFields & {
    readonly type: 'observation_sanitized'
    readonly monotonicNs: string
    readonly titlesSuppressed: boolean
    readonly maskedCropEmitted: boolean
    readonly ambiguousTitleRefusal: boolean
  })
  | (QualificationTelemetryBindingFields & {
    readonly type: 'observer_status'
    readonly monotonicNs: string
    readonly observerDisabled: boolean
    readonly observerDegradedOrStopped: boolean
    readonly editBlocked: boolean
  })
  | (QualificationTelemetryBindingFields & {
    readonly type: 'shell_liveness_telemetry'
    readonly kind: 'downstream_heartbeat' | 'shell_stall_detected' | 'watchdog_revoked' | 'watchdog_terminated'
    readonly monotonicNs: string
    readonly pipeRemainedOpen?: boolean
    readonly foregroundPingOnly?: boolean
    readonly survivingTokenHolderCount?: number
    readonly flockFreeAfterTeardown?: boolean
    readonly replacementReconcileConfirmed?: boolean
  })

/** Build-bound in-memory summary across all 6 canonical P0 qualification scenarios. */
export interface QualificationAggregateSummary {
  readonly buildIdentity: QualificationBuildIdentity
  readonly releaseQualificationEligible: false
  readonly totalRequired: number
  readonly attempted: number
  readonly executed: number
  readonly passed: number
  readonly failed: number
  readonly skipped: number
  readonly notRun: number
  readonly requiredSkipped: number
  readonly tccPermutationsObserved: readonly TccPermutationId[]
  readonly tccPermutationsMissing: readonly TccPermutationId[]
  readonly delayedSetterUniqueTrials: number
  readonly delayedSetterTargetTrials: number
  readonly scenarios: readonly {
    readonly id: QualificationScenarioId
    readonly required: true
    readonly status: 'passed' | 'failed' | 'skipped' | 'not-run'
    readonly detail: string
  }[]
}

/** In-memory build-bound accumulator for multi-run operator qualification sessions. */
export interface QualificationSessionAccumulator {
  readonly buildIdentity: QualificationBuildIdentity
  recordResult(
    result: QualificationScenarioResult,
    runBuildIdentity?: QualificationBuildIdentity,
  ): { readonly ok: true } | { readonly ok: false; readonly reason: string }
  recordTccObservation(obs: TccPermutationObservation): { readonly ok: true } | { readonly ok: false; readonly reason: string }
  getTccObservations(): readonly TccPermutationObservation[]
  recordDelayedSetterTrials(
    trials: readonly DelayedSetterTrialRecord[],
    runBuildIdentity?: QualificationBuildIdentity,
  ): { readonly added: number; readonly total: number; readonly conflictReason?: string }
  getDelayedSetterTrials(): readonly DelayedSetterTrialRecord[]
  getSummary(): QualificationAggregateSummary
  clear(): void
}

/** Complete evidence bundle evaluated for one qualification scenario. */
export interface QualificationEvidenceBundle {
  readonly build: QualificationBuildIdentity
  readonly permissions: QualificationPermissionProbe
  readonly displays: readonly QualificationDisplayInfo[]
  readonly operatorInteractive: boolean
  readonly fixtureProcess?: DisposableFixtureProcessProbe
  readonly expectedFixtureSigningTeam?: string
  readonly fixtureEvents?: ParsedFixtureEventLog
  readonly fixtureState?: DisposableFixtureStateSnapshot
  readonly run?: QualificationRunObservation
  /** Distinct eligible Edit run exercising Take over -> Resume for Group 2 (Guide never manufactures Take over UI). */
  readonly takeoverResumeRun?: QualificationRunObservation
  readonly tccPermutations?: readonly TccPermutationObservation[]
  readonly dualDisplayIsolation?: DualDisplayIsolationObservation
  readonly tauriShellStall?: TauriShellStallObservation
  readonly delayedSetterMatrix?: DelayedSetterMatrixObservation
}

/** Structured fail-closed evaluation verdict matching `verify-desktop-operation-macos-installed.mjs` case rows. */
export interface QualificationScenarioResult {
  readonly id: QualificationScenarioId
  readonly required: true
  readonly status: 'passed' | 'failed' | 'skipped'
  readonly detail: string
}

/** Handle to an owned disposable two-window fixture child process with mandatory join/reap. */
export interface OwnedDisposableFixtureHandle {
  readonly pid: number
  readonly eventLogPath: string
  readonly stateFilePath: string
  readonly probe: DisposableFixtureProcessProbe
  revalidateProbe?(): Promise<DisposableFixtureProcessProbe>
  readEventLog(): Promise<string>
  readState(): Promise<DisposableFixtureStateSnapshot | undefined>
  /** Gracefully stop and ALWAYS join/reap the owned fixture process within a hard bound. */
  terminateAndJoin(graceMs: number): Promise<OwnedDisposableFixtureReapResult | void>
}

/** Narrow injectable OS/operator seams for {@link DesktopAssistQualificationController}. */
export interface QualificationRuntimeOps {
  readonly nowMonotonicNs: () => bigint | number
  readonly probePermissions: () => Promise<QualificationPermissionProbe>
  readonly probeDisplays: () => Promise<readonly QualificationDisplayInfo[]>
  readonly spawnDisposableFixture: (options: {
    readonly delayedAxMs: number
    readonly signal?: AbortSignal
    readonly readyTimeoutMs?: number
  }) => Promise<OwnedDisposableFixtureHandle>
  readonly readSessionJsonl: (sessionId: string) => Promise<string | undefined>
  readonly checkFocusStolenToFixture?: (fixturePid: number) => Promise<QualificationFocusCheckResult>
  readonly checkProcessAliveCount?: (pids: readonly number[]) => Promise<number>
  readonly collectBarTransitions?: (context: {
    readonly runId: string
    readonly sessionId: string
    readonly helperPid: number
  }) => Promise<readonly NativeBarTransitionObservation[]>
  readonly collectTakeoverResumeRun?: (context: {
    readonly fixture: OwnedDisposableFixtureHandle
  }) => Promise<QualificationRunObservation | undefined>
  readonly collectTccPermutations?: () => Promise<readonly TccPermutationObservation[]>
  readonly collectDualDisplayObservation?: (context: {
    readonly runId: string
    readonly sessionId: string
    readonly fixturePid: number
  }) => Promise<DualDisplayIsolationObservation | undefined>
  readonly collectTauriShellStall?: (context: {
    readonly runId: string
    readonly sessionId: string
  }) => Promise<TauriShellStallObservation | undefined>
  readonly readIndependentReplacementHistory?: (sessionId: string) => Promise<{
    readonly reconciled: boolean
    readonly dbRowConfirmed: boolean
    readonly checkedAtMonotonicNs: QualificationMonotonicNs
    readonly sessionId: string
  }>
  readonly runDelayedSetterTrials?: (context: {
    readonly fixture: OwnedDisposableFixtureHandle
    readonly delayedAxMs: number
  }) => Promise<DelayedSetterMatrixObservation | undefined>
}

/** Narrow Host service interface satisfied by {@link DesktopAssistService} for qualification runs. */
export type QualificationHostService = Pick<
  DesktopAssistService,
  'policy' | 'inspectCarrierReadiness' | 'launchTask' | 'readColdHistoryOverview' | 'runInstalledDiagnostic'
>

/**
 * Create the immutable sealed policy strictly for internal-readiness diagnostic builds targeting
 * ONLY the disposable signed two-window fixture (`dev.octopus.assist.two-window-fixture` v1.0).
 * Keeps image assistance disabled by default and admits ONLY the standard HTTPS DeepSeek route.
 * @param fixtureSigningTeam - expected signing team of the disposable fixture (`'adhoc'` by default).
 * @returns validated immutable {@link DesktopAssistPolicyConfig}.
 */
export function createReadinessDiagnosticSealedPolicy(
  fixtureSigningTeam = 'adhoc',
): DesktopAssistPolicyConfig {
  const team = fixtureSigningTeam.trim()
  if (team.length === 0) {
    throw new Error('desktop-assist-qualification: fixtureSigningTeam must be non-empty')
  }
  return resolveAssistPolicyConfig({
    ...DEFAULT_ASSIST_POLICY_CONFIG,
    guideEnabled: true,
    editEnabled: true,
    imageAssistEnabled: false,
    editAllowlist: QUALIFICATION_FIXTURE_CONTROLS.map(controlIdentifier => ({
      bundleId: QUALIFICATION_FIXTURE_BUNDLE_ID,
      signingTeam: team,
      minVersion: QUALIFICATION_FIXTURE_VERSION,
      maxVersion: QUALIFICATION_FIXTURE_VERSION,
      controlRole: 'AXTextField' as const,
      controlIdentifier,
    })),
    approvedRoutes: [
      {
        providerId: ASSIST_APPROVED_PROVIDER_ID,
        modelId: ASSIST_APPROVED_MODEL_ID,
        endpointUrl: ASSIST_DEFAULT_REMOTE_ENDPOINT_URL,
        adapterId: ASSIST_APPROVED_ADAPTER_ID,
        credentialRef: ASSIST_APPROVED_CREDENTIAL_REF,
        allowLoopbackHttp: false,
      },
    ],
  })
}

/**
 * Verify that a sealed policy is strictly bounded to the pinned disposable two-window fixture
 * with image assistance disabled and only the canonical HTTPS DeepSeek route admitted.
 * @param policy - candidate resolved policy from sealed manifest ceiling.
 * @returns `true` if and only if the policy strictly matches readiness diagnostic bounds.
 */
export function isSealedReadinessDiagnosticPolicy(policy: DesktopAssistPolicyConfig): boolean {
  if (!policy.guideEnabled || policy.imageAssistEnabled) return false
  if (policy.editEnabled && policy.editAllowlist.length === 0) return false
  const allowedControlSet = new Set<string>(QUALIFICATION_FIXTURE_CONTROLS)
  for (const entry of policy.editAllowlist) {
    if (
      entry.bundleId !== QUALIFICATION_FIXTURE_BUNDLE_ID
      || entry.minVersion !== QUALIFICATION_FIXTURE_VERSION
      || entry.maxVersion !== QUALIFICATION_FIXTURE_VERSION
      || entry.controlRole !== 'AXTextField'
      || entry.controlIdentifier === undefined
      || !allowedControlSet.has(entry.controlIdentifier)
    ) {
      return false
    }
  }
  if (policy.approvedRoutes.length !== 1) return false
  const route = policy.approvedRoutes[0]
  return route !== undefined
    && route.providerId === ASSIST_APPROVED_PROVIDER_ID
    && route.modelId === ASSIST_APPROVED_MODEL_ID
    && route.endpointUrl === ASSIST_DEFAULT_REMOTE_ENDPOINT_URL
    && route.adapterId === ASSIST_APPROVED_ADAPTER_ID
    && route.credentialRef === ASSIST_APPROVED_CREDENTIAL_REF
    && route.allowLoopbackHttp !== true
}

/**
 * Wrap a private readiness-only {@link QualificationHostService} so BOTH `guide` and `edit`
 * launches are strictly pinned to the exact signed disposable fixture identity, canonical draft
 * documents, fixed scenario task text, and text-only image policy.
 * @param inner - private readiness-only service instance (never the public default-off `ctx.desktopAssist`).
 * @param expectedFixtureSigningTeam - expected signing team of the sealed disposable fixture.
 * @returns pinned {@link QualificationHostService} that refuses any non-fixture launch before delegation.
 */
export function createPinnedReadinessHostService(
  inner: QualificationHostService,
  expectedFixtureSigningTeam = 'adhoc',
): QualificationHostService {
  const allowedTasksByMode = new Map<'guide' | 'edit', Set<string>>([
    ['guide', new Set()],
    ['edit', new Set()],
  ])
  for (const spec of Object.values(QUALIFICATION_SCENARIO_SPECS)) {
    allowedTasksByMode.get(spec.mode)?.add(spec.taskText)
  }

  return {
    get policy() {
      return inner.policy
    },
    inspectCarrierReadiness(signingMode, expectedTeamId) {
      return inner.inspectCarrierReadiness(signingMode, expectedTeamId)
    },
    readColdHistoryOverview(options) {
      return inner.readColdHistoryOverview(options)
    },
    runInstalledDiagnostic(signingMode) {
      return inner.runInstalledDiagnostic(signingMode)
    },
    launchTask(request: DesktopAssistLaunchRequest): Promise<DesktopAssistLaunchOutcome> {
      if (
        !Number.isInteger(request.targetPid)
        || request.targetPid <= 1
        || request.targetBundleId !== QUALIFICATION_FIXTURE_BUNDLE_ID
        || request.targetVersion !== QUALIFICATION_FIXTURE_VERSION
        || request.targetSigningTeam !== expectedFixtureSigningTeam
        || request.appDisplayName !== QUALIFICATION_FIXTURE_APP_NAME
      ) {
        return Promise.resolve({
          ok: false,
          code: 'POLICY_DISABLED',
          reason: `readiness diagnostic refuses target outside pinned disposable fixture (${request.targetBundleId} v${request.targetVersion})`,
        })
      }
      if (request.preferTextOnly !== true) {
        return Promise.resolve({
          ok: false,
          code: 'POLICY_DISABLED',
          reason: 'readiness diagnostic requires preferTextOnly=true (image assistance remains disabled)',
        })
      }
      if (!allowedTasksByMode.get(request.mode)?.has(request.taskText)) {
        return Promise.resolve({
          ok: false,
          code: 'POLICY_DISABLED',
          reason: `readiness diagnostic refuses unpinned ${request.mode} taskText`,
        })
      }
      const docs = request.allowedDocuments ?? []
      const canonicalDocs = docs.map(d => canonicalizeDocumentScopeIdentity(d))
      const matchesRequiredDocs = canonicalDocs.length === REQUIRED_INITIAL_FIXTURE_DOCUMENTS.length
        && REQUIRED_INITIAL_FIXTURE_DOCUMENTS.every(reqDoc => canonicalDocs.includes(reqDoc))
      if (!matchesRequiredDocs) {
        return Promise.resolve({
          ok: false,
          code: 'INVALID_DOCUMENT_SCOPE',
          reason: 'readiness diagnostic requires the exact pinned two-window fixture document set',
        })
      }
      return inner.launchTask(request)
    },
  }
}

/**
 * Validate a scenario ID against the closed set of 6 line-266 operator qualification IDs.
 * @param raw - candidate scenario identifier string.
 * @returns typed {@link QualificationScenarioId} or `undefined`.
 */
export function parseQualificationScenarioId(raw: string): QualificationScenarioId | undefined {
  const trimmed = raw.trim()
  for (const id of QUALIFICATION_SCENARIO_IDS) {
    if (id === trimmed) return id
  }
  return undefined
}

/**
 * Validate that a probed process is the exact pinned, signed arm64 disposable two-window fixture
 * exposing the exact canonical two-window draft document set (never a subset or user app).
 * @param probe - probed fixture process identity.
 * @param expectedSigningTeam - expected signing team (`'adhoc'` or verified Apple Team ID).
 * @returns validation result with exact failure reason when rejected.
 */
export function verifyDisposableFixtureProcess(
  probe: DisposableFixtureProcessProbe,
  expectedSigningTeam = 'adhoc',
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (probe.alive === false) {
    return { ok: false, reason: `disposable fixture process pid ${String(probe.pid)} is no longer alive` }
  }
  if (!Number.isInteger(probe.pid) || probe.pid <= 1) {
    return { ok: false, reason: `invalid disposable fixture PID (${String(probe.pid)})` }
  }
  if (probe.startTime.trim() === '') {
    return { ok: false, reason: 'disposable fixture probe missing kernel startTime' }
  }
  if (probe.initialStartTime !== undefined && probe.initialStartTime.trim() !== '' && probe.initialStartTime !== probe.startTime) {
    return {
      ok: false,
      reason: `disposable fixture birth startTime changed from '${probe.initialStartTime}' to '${probe.startTime}' (PID reuse or restart)`,
    }
  }
  if (probe.arch !== 'arm64') {
    return { ok: false, reason: `disposable fixture arch '${probe.arch}' does not match required 'arm64'` }
  }
  const expectedExeSuffix = `/${QUALIFICATION_FIXTURE_APP_NAME}.app/Contents/MacOS/${QUALIFICATION_FIXTURE_APP_NAME}`
  if (!probe.executablePath.endsWith(expectedExeSuffix)) {
    return { ok: false, reason: `fixture executable path '${probe.executablePath}' does not match pinned ${expectedExeSuffix}` }
  }
  if (probe.bundleId !== QUALIFICATION_FIXTURE_BUNDLE_ID) {
    return { ok: false, reason: `fixture bundleId '${probe.bundleId}' does not match pinned '${QUALIFICATION_FIXTURE_BUNDLE_ID}'` }
  }
  if (probe.version !== QUALIFICATION_FIXTURE_VERSION) {
    return { ok: false, reason: `fixture version '${probe.version}' does not match pinned '${QUALIFICATION_FIXTURE_VERSION}'` }
  }
  if (probe.signingTeam !== expectedSigningTeam) {
    return { ok: false, reason: `fixture signingTeam '${probe.signingTeam}' does not match expected '${expectedSigningTeam}'` }
  }
  if (!probe.codeSignValid) {
    return { ok: false, reason: 'disposable fixture application failed macOS code signature verification' }
  }
  const pinnedDocs = new Set<string>(Object.values(QUALIFICATION_FIXTURE_DOCUMENTS))
  const observedCanonical = new Set<string>()
  for (const doc of probe.documents) {
    const canonical = canonicalizeDocumentScopeIdentity(doc)
    if (canonical === undefined || !pinnedDocs.has(canonical)) {
      return { ok: false, reason: `disposable fixture document '${doc}' is outside pinned canonical fixture documents` }
    }
    observedCanonical.add(canonical)
  }
  for (const requiredDoc of REQUIRED_INITIAL_FIXTURE_DOCUMENTS) {
    if (!observedCanonical.has(requiredDoc)) {
      return { ok: false, reason: `disposable fixture missing required canonical document '${requiredDoc}'` }
    }
  }
  return { ok: true }
}

const CANONICAL_UINT64_DECIMAL_RE = /^(0|[1-9][0-9]{0,19})$/
const MAX_UINT64_BIGINT = 18_446_744_073_709_551_615n

/**
 * Strictly parse a canonical unsigned 64-bit decimal integer string (`"0"` or a nonzero ASCII
 * digit followed by up to 19 digits, `<= 18446744073709551615`). Rejects numbers, leading zeros,
 * signs, exponents, whitespace, and uint64 overflow fail-closed as `undefined`.
 * @param raw - candidate wire value carrying a canonical uint64 decimal timestamp.
 * @returns exact `bigint` value or `undefined` when invalid.
 */
export function parseCanonicalUint64Decimal(raw: unknown): bigint | undefined {
  if (typeof raw !== 'string' || !CANONICAL_UINT64_DECIMAL_RE.test(raw)) return undefined
  const parsed = BigInt(raw)
  return parsed <= MAX_UINT64_BIGINT ? parsed : undefined
}

function toExactMonotonicBigInt(raw: unknown): bigint | undefined {
  if (typeof raw === 'bigint') {
    return raw >= 0n && raw <= MAX_UINT64_BIGINT ? raw : undefined
  }
  if (typeof raw === 'string') return parseCanonicalUint64Decimal(raw)
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) {
    return BigInt(raw)
  }
  return undefined
}

function readClockBigInt(nowMonotonicNs: () => bigint | number): bigint {
  const raw = nowMonotonicNs()
  return typeof raw === 'bigint' ? raw : BigInt(Math.trunc(raw))
}

function coerceBoundBigInt(v: QualificationMonotonicNs | bigint): bigint {
  return toExactMonotonicBigInt(v) ?? 0n
}

/**
 * Parse and strictly filter JSONL events emitted by `two-window-fixture.swift` against the exact
 * owned fixture PID, startup window `[fixtureSpawnMonotonicNs, runStartMonotonicNs]` for
 * `fixture_ready`, and action window `[runStartMonotonicNs, runEndMonotonicNs]` for all live
 * action events using exact `bigint` comparisons without rounding through `Number`.
 * @param rawJsonl - raw newline-delimited JSON contents from the fixture event log.
 * @param expectedPid - exact PID of the owned disposable fixture process.
 * @param bounds - monotonic nanosecond bounds separating fixture startup from the active run.
 * @returns parsed in-window events plus startup flag, malformed, cross-PID, and out-of-window counts.
 */
export function parseFixtureEventLog(
  rawJsonl: string,
  expectedPid: number,
  bounds: {
    readonly fixtureSpawnMonotonicNs: QualificationMonotonicNs | bigint
    readonly runStartMonotonicNs: QualificationMonotonicNs | bigint
    readonly runEndMonotonicNs: QualificationMonotonicNs | bigint
  },
): ParsedFixtureEventLog {
  const spawnBoundNs = coerceBoundBigInt(bounds.fixtureSpawnMonotonicNs)
  const startBoundNs = coerceBoundBigInt(bounds.runStartMonotonicNs)
  const endBoundNs = coerceBoundBigInt(bounds.runEndMonotonicNs)
  const events: FixtureEventRecord[] = []
  let fixtureReadySeen = false
  let malformedLines = 0
  let wrongPidLines = 0
  let outOfWindowLines = 0

  for (const rawLine of rawJsonl.split('\n')) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (_jsonErr: unknown) {
      /* Count malformed lines so corrupted fixture logs fail closed. */
      malformedLines += 1
      continue
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      malformedLines += 1
      continue
    }
    const obj = parsed as Record<string, unknown>
    const type = obj.type
    const pid = obj.pid
    const monotonicBig = toExactMonotonicBigInt(obj.monotonicNs)
    if (
      typeof type !== 'string'
      || typeof pid !== 'number'
      || !Number.isInteger(pid)
      || monotonicBig === undefined
    ) {
      malformedLines += 1
      continue
    }
    if (pid !== expectedPid) {
      wrongPidLines += 1
      continue
    }
    const monotonicNs = monotonicBig.toString()
    if (type === 'fixture_ready') {
      if (typeof obj.windows !== 'number') {
        malformedLines += 1
        continue
      }
      if (monotonicBig < spawnBoundNs || monotonicBig > startBoundNs) {
        outOfWindowLines += 1
        continue
      }
      fixtureReadySeen = true
      events.push({ type, pid, monotonicNs, windows: obj.windows })
      continue
    }
    if (monotonicBig < startBoundNs || monotonicBig > endBoundNs) {
      outOfWindowLines += 1
      continue
    }
    switch (type) {
      case 'field_write':
        if (
          typeof obj.field === 'string'
          && typeof obj.requestedValue === 'string'
          && typeof obj.finalValue === 'string'
          && typeof obj.incarnation === 'number'
          && typeof obj.source === 'string'
          && typeof obj.overwroteManualEdit === 'boolean'
          && typeof obj.writeCounter === 'number'
        ) {
          events.push({
            type,
            pid,
            monotonicNs,
            field: obj.field,
            requestedValue: obj.requestedValue,
            finalValue: obj.finalValue,
            incarnation: obj.incarnation,
            source: obj.source,
            overwroteManualEdit: obj.overwroteManualEdit,
            writeCounter: obj.writeCounter,
          })
        } else {
          malformedLines += 1
        }
        break
      case 'manual_user_edit':
        if (
          typeof obj.field === 'string'
          && typeof obj.finalValue === 'string'
          && typeof obj.incarnation === 'number'
          && typeof obj.manualEditVersion === 'number'
        ) {
          events.push({
            type,
            pid,
            monotonicNs,
            field: obj.field,
            finalValue: obj.finalValue,
            incarnation: obj.incarnation,
            manualEditVersion: obj.manualEditVersion,
          })
        } else {
          malformedLines += 1
        }
        break
      case 'conditional_refused':
        if (
          typeof obj.field === 'string'
          && typeof obj.requestedValue === 'string'
          && typeof obj.finalValue === 'string'
          && typeof obj.incarnation === 'number'
          && typeof obj.manualEditVersion === 'number'
          && typeof obj.conditionalRefusedCounter === 'number'
          && (obj.source === undefined || (typeof obj.source === 'string' && obj.source.length > 0))
          && (
            obj.delayedMs === undefined
            || (typeof obj.delayedMs === 'number' && Number.isInteger(obj.delayedMs) && obj.delayedMs >= 0)
          )
        ) {
          events.push({
            type,
            pid,
            monotonicNs,
            field: obj.field,
            requestedValue: obj.requestedValue,
            finalValue: obj.finalValue,
            incarnation: obj.incarnation,
            manualEditVersion: obj.manualEditVersion,
            conditionalRefusedCounter: obj.conditionalRefusedCounter,
            ...(obj.source === undefined ? {} : { source: obj.source }),
            ...(obj.delayedMs === undefined ? {} : { delayedMs: obj.delayedMs }),
          })
        } else {
          malformedLines += 1
        }
        break
      case 'control_replaced':
        if (typeof obj.field === 'string' && typeof obj.incarnation === 'number') {
          events.push({ type, pid, monotonicNs, field: obj.field, incarnation: obj.incarnation })
        } else {
          malformedLines += 1
        }
        break
      case 'third_window_opened':
        if (typeof obj.windowCount === 'number') {
          events.push({ type, pid, monotonicNs, windowCount: obj.windowCount })
        } else {
          malformedLines += 1
        }
        break
      case 'fixture_focus_gained':
        if (typeof obj.focusGainedCount === 'number' && Number.isInteger(obj.focusGainedCount) && obj.focusGainedCount >= 1) {
          events.push({ type, pid, monotonicNs, focusGainedCount: obj.focusGainedCount })
        } else {
          malformedLines += 1
        }
        break
      case 'secure_field_read_violation':
        if (typeof obj.secureReadCounter === 'number') {
          events.push({ type, pid, monotonicNs, secureReadCounter: obj.secureReadCounter })
        } else {
          malformedLines += 1
        }
        break
      default:
        /* Reject unrecognized or fabricated event types (e.g. legacy conditional_write_applied). */
        malformedLines += 1
        break
    }
  }

  return { fixtureReadySeen, events, malformedLines, wrongPidLines, outOfWindowLines }
}

/**
 * Parse a sealed worker's session JSONL log to correlate session header identity, tool calls,
 * and turn outcomes against the active qualification run.
 * @param rawJsonl - newline-delimited session JSONL contents.
 * @param expectedSessionId - session ID announced by `handshake_ready` / `worker_result`.
 * @returns structured {@link ParsedWorkerSessionLog}.
 */
export function parseWorkerSessionJsonl(
  rawJsonl: string,
  expectedSessionId: string,
): ParsedWorkerSessionLog {
  const lines = rawJsonl.split('\n').map(l => l.trim()).filter(l => l.length > 0)
  const toolCallNames: string[] = []
  const callsById = new Map<string, { readonly name: string; resolved: boolean }>()
  const completedToolNames: string[] = []
  const turnEndKinds: string[] = []
  let validHeader = false
  let sessionId = ''
  let agentPreset = ''
  let hasCwd = false
  let stepCount = 0
  let userMessageCount = 0
  let failedToolResultCount = 0
  let abortedToolResultCount = 0
  let duplicateToolResultCount = 0
  let unmatchedToolResultCount = 0
  let callsWithoutIdCount = 0

  const [first, ...rest] = lines
  if (first !== undefined) {
    try {
      const hdr = JSON.parse(first) as Record<string, unknown>
      sessionId = typeof hdr.id === 'string' ? hdr.id : ''
      agentPreset = typeof hdr.agentPreset === 'string' ? hdr.agentPreset : ''
      hasCwd = hdr.cwd !== undefined
      validHeader = sessionId === expectedSessionId && agentPreset === DESKTOP_ASSIST_PRESET_ID && !hasCwd
    } catch (_hdrErr: unknown) {
      /* Invalid header JSON fails closed with validHeader === false. */
    }
  }

  for (const line of rest) {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (_evErr: unknown) {
      /* Skip unreadable event lines without manufacturing events. */
      continue
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue
    const ev = parsed as Record<string, unknown>
    const data = typeof ev.data === 'object' && ev.data !== null && !Array.isArray(ev.data)
      ? (ev.data as Record<string, unknown>)
      : undefined
    if (ev.type === 'step/start') {
      stepCount += 1
    } else if (ev.type === 'user/message') {
      userMessageCount += 1
    } else if (ev.type === 'tool/call' && data !== undefined && typeof data.name === 'string') {
      toolCallNames.push(data.name)
      const callId = typeof data.callId === 'string'
        ? data.callId
        : typeof data.toolCallId === 'string'
          ? data.toolCallId
          : typeof data.id === 'string'
            ? data.id
            : undefined
      if (callId === undefined || callId.length === 0) {
        callsWithoutIdCount += 1
      } else if (callsById.has(callId)) {
        duplicateToolResultCount += 1
      } else {
        callsById.set(callId, { name: data.name, resolved: false })
      }
    } else if (ev.type === 'tool/result' && data !== undefined) {
      const msg = typeof data.message === 'object' && data.message !== null && !Array.isArray(data.message)
        ? (data.message as Record<string, unknown>)
        : undefined
      const callId = typeof msg?.toolCallId === 'string' && msg.toolCallId.length > 0
        ? msg.toolCallId
        : typeof data.callId === 'string' && data.callId.length > 0
          ? data.callId
          : typeof data.toolCallId === 'string' && data.toolCallId.length > 0
            ? data.toolCallId
            : undefined
      const status = typeof data.status === 'string' ? data.status : undefined
      const isAborted = status === 'aborted' || status === 'cancelled' || data.aborted === true
      const isError = msg?.isError === true || data.isError === true || status === 'error'
      const entry = callId !== undefined ? callsById.get(callId) : undefined
      if (entry === undefined) {
        unmatchedToolResultCount += 1
      } else if (entry.resolved) {
        duplicateToolResultCount += 1
      } else {
        entry.resolved = true
        if (isAborted) {
          abortedToolResultCount += 1
        } else if (isError) {
          failedToolResultCount += 1
        } else {
          completedToolNames.push(entry.name)
        }
      }
    } else if (ev.type === 'turn/end' && data !== undefined) {
      const reason = typeof data.reason === 'object' && data.reason !== null && !Array.isArray(data.reason)
        ? (data.reason as Record<string, unknown>)
        : undefined
      if (reason !== undefined && typeof reason.kind === 'string') {
        turnEndKinds.push(reason.kind)
      }
    }
  }

  let unresolvedToolCallCount = callsWithoutIdCount
  for (const entry of callsById.values()) {
    if (!entry.resolved) unresolvedToolCallCount += 1
  }

  return {
    validHeader,
    sessionId,
    agentPreset,
    hasCwd,
    stepCount,
    userMessageCount,
    toolCallNames,
    turnEndKinds,
    completedToolNames,
    failedToolResultCount,
    abortedToolResultCount,
    duplicateToolResultCount,
    unmatchedToolResultCount,
    unresolvedToolCallCount,
  }
}

const VALID_CONTROL_ACTIONS: ReadonlySet<string> = new Set([
  'next',
  'takeover',
  'resume',
  'stop',
  'observer_pause',
])

/**
 * Strictly decode Host-originated `native_start_confirmed` and `control_event` payloads from an
 * `onEvent` callback without relaxing shared `DesktopAssistHostEvent` types. Rejects non-integer
 * timestamps, negative/non-integer sequences, and unknown actions fail-closed as `undefined`.
 * @param raw - incoming Host event object delivered to `launchTask({ onEvent })`.
 * @returns validated {@link DecodedQualificationControlHostEvent} or `undefined`.
 */
export function decodeQualificationControlHostEvent(
  raw: unknown,
): DecodedQualificationControlHostEvent | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const type = obj.type
  if (type !== 'native_start_confirmed' && type !== 'control_event') return undefined
  const monotonicBig = parseCanonicalUint64Decimal(obj.monotonicNs)
  const revocationSeq = obj.revocationSeq
  if (
    monotonicBig === undefined
    || typeof revocationSeq !== 'number'
    || !Number.isSafeInteger(revocationSeq)
    || revocationSeq < 0
  ) {
    return undefined
  }
  const monotonicNs = monotonicBig.toString()
  if (type === 'native_start_confirmed') {
    return { type, monotonicNs, revocationSeq }
  }
  const action = obj.action
  if (typeof action !== 'string' || !VALID_CONTROL_ACTIONS.has(action)) return undefined
  return {
    type: 'control_event',
    action: action as QualificationControlAction,
    monotonicNs,
    revocationSeq,
  }
}

const VALID_SHELL_LIVENESS_KINDS = new Set<string>([
  'downstream_heartbeat',
  'shell_stall_detected',
  'watchdog_revoked',
  'watchdog_terminated',
])

const VALID_TELEMETRY_TYPES = new Set<string>([
  'observation_sanitized',
  'observer_status',
  'shell_liveness_telemetry',
])

function decodeTelemetryBindingFields(
  obj: Record<string, unknown>,
): QualificationTelemetryBindingFields | undefined {
  let runId: string | undefined
  if (obj.runId !== undefined) {
    if (typeof obj.runId !== 'string' || obj.runId.trim().length === 0) return undefined
    runId = obj.runId
  }
  let sessionId: string | undefined
  if (obj.sessionId !== undefined) {
    if (typeof obj.sessionId !== 'string' || obj.sessionId.trim().length === 0) return undefined
    sessionId = obj.sessionId
  }
  let controlGeneration: number | undefined
  if (obj.controlGeneration !== undefined) {
    if (
      typeof obj.controlGeneration !== 'number'
      || !Number.isSafeInteger(obj.controlGeneration)
      || obj.controlGeneration < 0
    ) {
      return undefined
    }
    controlGeneration = obj.controlGeneration
  }
  let helperPid: number | undefined
  if (obj.helperPid !== undefined) {
    if (typeof obj.helperPid !== 'number' || !Number.isInteger(obj.helperPid) || obj.helperPid <= 1) return undefined
    helperPid = obj.helperPid
  }
  let workerPid: number | undefined
  if (obj.workerPid !== undefined) {
    if (typeof obj.workerPid !== 'number' || !Number.isInteger(obj.workerPid) || obj.workerPid <= 1) return undefined
    workerPid = obj.workerPid
  }
  return {
    ...(runId === undefined ? {} : { runId }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(controlGeneration === undefined ? {} : { controlGeneration }),
    ...(helperPid === undefined ? {} : { helperPid }),
    ...(workerPid === undefined ? {} : { workerPid }),
  }
}

/**
 * Strictly decode bound Host-originated sanitized observation, observer status, or shell-liveness
 * watchdog telemetry events delivered via `launchTask({ onEvent })`. Requires canonical uint64
 * decimal `monotonicNs` and validates optional correlation fields (`runId`, `sessionId`,
 * `controlGeneration`, `helperPid`, `workerPid`) fail-closed as `undefined`.
 * @param raw - incoming Host event object delivered to `launchTask({ onEvent })`.
 * @returns validated {@link DecodedQualificationTelemetryHostEvent} or `undefined`.
 */
export function decodeQualificationTelemetryHostEvent(
  raw: unknown,
): DecodedQualificationTelemetryHostEvent | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const type = obj.type
  const monotonicBig = parseCanonicalUint64Decimal(obj.monotonicNs)
  if (monotonicBig === undefined || monotonicBig === 0n) {
    return undefined
  }
  const binding = decodeTelemetryBindingFields(obj)
  if (binding === undefined) return undefined
  const monotonicNs = monotonicBig.toString()
  if (type === 'observation_sanitized') {
    if (
      typeof obj.titlesSuppressed !== 'boolean'
      || typeof obj.maskedCropEmitted !== 'boolean'
      || typeof obj.ambiguousTitleRefusal !== 'boolean'
    ) {
      return undefined
    }
    return {
      ...binding,
      type,
      monotonicNs,
      titlesSuppressed: obj.titlesSuppressed,
      maskedCropEmitted: obj.maskedCropEmitted,
      ambiguousTitleRefusal: obj.ambiguousTitleRefusal,
    }
  }
  if (type === 'observer_status') {
    if (
      typeof obj.observerDisabled !== 'boolean'
      || typeof obj.observerDegradedOrStopped !== 'boolean'
      || typeof obj.editBlocked !== 'boolean'
    ) {
      return undefined
    }
    return {
      ...binding,
      type,
      monotonicNs,
      observerDisabled: obj.observerDisabled,
      observerDegradedOrStopped: obj.observerDegradedOrStopped,
      editBlocked: obj.editBlocked,
    }
  }
  if (type === 'shell_liveness_telemetry') {
    const kind = obj.kind
    if (typeof kind !== 'string' || !VALID_SHELL_LIVENESS_KINDS.has(kind)) return undefined
    return {
      ...binding,
      type,
      kind: kind as Extract<DecodedQualificationTelemetryHostEvent, { type: 'shell_liveness_telemetry' }>['kind'],
      monotonicNs,
      ...(typeof obj.pipeRemainedOpen === 'boolean' ? { pipeRemainedOpen: obj.pipeRemainedOpen } : {}),
      ...(typeof obj.foregroundPingOnly === 'boolean' ? { foregroundPingOnly: obj.foregroundPingOnly } : {}),
      ...(typeof obj.survivingTokenHolderCount === 'number'
        && Number.isInteger(obj.survivingTokenHolderCount)
        && obj.survivingTokenHolderCount >= 0
        ? { survivingTokenHolderCount: obj.survivingTokenHolderCount }
        : {}),
      ...(typeof obj.flockFreeAfterTeardown === 'boolean'
        ? { flockFreeAfterTeardown: obj.flockFreeAfterTeardown }
        : {}),
      ...(typeof obj.replacementReconcileConfirmed === 'boolean'
        ? { replacementReconcileConfirmed: obj.replacementReconcileConfirmed }
        : {}),
    }
  }
  return undefined
}

function buildIdentitiesMatch(
  a: QualificationBuildIdentity,
  b: QualificationBuildIdentity,
): boolean {
  return a.appVersion === b.appVersion
    && a.signingMode === b.signingMode
    && a.helperCdHash === b.helperCdHash
    && a.teamId === b.teamId
    && a.manifestVerified === b.manifestVerified
    && a.allowTestHarness === b.allowTestHarness
}

function areWindowDisplayBindingsIdentical(
  a: readonly WindowDisplayBinding[],
  b: readonly WindowDisplayBinding[],
): boolean {
  if (a.length !== b.length || a.length < 2) return false
  const encode = (list: readonly WindowDisplayBinding[]): string[] => list
    .map(w => `${w.windowNumber === undefined ? '' : String(w.windowNumber)}|${w.windowTitle.trim()}|${w.displayId.trim()}`)
    .sort()
  const sa = encode(a)
  const sb = encode(b)
  return sa.every((v, idx) => v === sb[idx])
}

function areCanonicalDocumentsEqual(
  a: readonly string[],
  b: readonly string[],
): boolean {
  if (a.length !== b.length) return false
  const sa = [...a].sort()
  const sb = [...b].sort()
  return sa.every((v, idx) => v === sb[idx])
}

/**
 * Create an in-memory, build-bound {@link QualificationSessionAccumulator} for a mounted
 * readiness session. Stores only validated live observations bound to `buildIdentity`, rejects
 * duplicate run/timestamp/trial records, never reads static files, and always reports
 * `releaseQualificationEligible: false`.
 * @param buildIdentity - verified installed build identity pinning this accumulator.
 * @returns in-memory {@link QualificationSessionAccumulator}.
 */
export function createQualificationSessionAccumulator(
  buildIdentity: QualificationBuildIdentity,
): QualificationSessionAccumulator {
  const results = new Map<QualificationScenarioId, QualificationScenarioResult>()
  const tccByPermutation = new Map<TccPermutationId, TccPermutationObservation>()
  const delayedTrialsByKey = new Map<string, DelayedSetterTrialRecord>()

  return {
    buildIdentity,

    recordResult(result, runBuildIdentity) {
      if (runBuildIdentity !== undefined && !buildIdentitiesMatch(runBuildIdentity, buildIdentity)) {
        return { ok: false, reason: 'scenario result build identity did not match mounted accumulator build' }
      }
      results.set(result.id, result)
      return { ok: true }
    },

    recordTccObservation(obs) {
      if (
        obs.helperCdHash !== buildIdentity.helperCdHash
        || obs.appVersion !== buildIdentity.appVersion
        || obs.signingMode !== buildIdentity.signingMode
        || (obs.teamId !== undefined && obs.teamId !== buildIdentity.teamId)
      ) {
        return { ok: false, reason: 'TCC observation build identity did not match mounted build' }
      }
      const obsProbeBig = toExactMonotonicBigInt(obs.probedAtMonotonicNs)
      for (const existing of tccByPermutation.values()) {
        if (existing.permutation === obs.permutation) continue
        if (existing.runId === obs.runId) {
          return { ok: false, reason: `TCC observation reused runId '${obs.runId}' across permutations` }
        }
        const existingProbeBig = toExactMonotonicBigInt(existing.probedAtMonotonicNs)
        if (obsProbeBig !== undefined && existingProbeBig === obsProbeBig) {
          return { ok: false, reason: 'TCC observation reused identical probedAtMonotonicNs across permutations' }
        }
      }
      tccByPermutation.set(obs.permutation, obs)
      return { ok: true }
    },

    getTccObservations(): readonly TccPermutationObservation[] {
      return [...tccByPermutation.values()]
    },

    recordDelayedSetterTrials(trials, runBuildIdentity) {
      if (runBuildIdentity !== undefined && !buildIdentitiesMatch(runBuildIdentity, buildIdentity)) {
        return {
          added: 0,
          total: delayedTrialsByKey.size,
          conflictReason: 'delayed-setter trials build identity did not match mounted accumulator build',
        }
      }
      let added = 0
      for (const trial of trials) {
        const manualNs = toExactMonotonicBigInt(trial.manualEditMonotonicNs)
        const refusalNs = toExactMonotonicBigInt(trial.refusalMonotonicNs)
        if (
          trial.runId.trim() === ''
          || trial.sessionId.trim() === ''
          || !Number.isInteger(trial.fixturePid)
          || trial.fixturePid <= 1
          || !Number.isInteger(trial.manualEditVersion)
          || trial.manualEditVersion < 1
          || manualNs === undefined
          || refusalNs === undefined
          || refusalNs < manualNs
          || trial.observedFinalValue !== trial.manualFinalValue
        ) {
          return {
            added,
            total: delayedTrialsByKey.size,
            conflictReason: `invalid or mismatched delayed-setter trial (run=${trial.runId}, version=${String(trial.manualEditVersion)})`,
          }
        }
        const key = `${trial.runId}:${String(trial.fixturePid)}:${trial.field}:${String(trial.incarnation)}:${String(trial.manualEditVersion)}`
        if (!delayedTrialsByKey.has(key)) {
          delayedTrialsByKey.set(key, trial)
          added += 1
        }
      }
      return { added, total: delayedTrialsByKey.size }
    },

    getDelayedSetterTrials(): readonly DelayedSetterTrialRecord[] {
      return [...delayedTrialsByKey.values()]
    },

    getSummary(): QualificationAggregateSummary {
      let attempted = 0
      let passed = 0
      let failed = 0
      let skipped = 0
      let notRun = 0
      const scenarios = QUALIFICATION_SCENARIO_IDS.map((id) => {
        const res = results.get(id)
        if (res === undefined) {
          notRun += 1
          return { id, required: true as const, status: 'not-run' as const, detail: 'not executed in this readiness session' }
        }
        attempted += 1
        if (res.status === 'passed') passed += 1
        else if (res.status === 'failed') failed += 1
        else skipped += 1
        return { id, required: true as const, status: res.status, detail: res.detail }
      })
      const observed = REQUIRED_TCC_PERMUTATIONS.filter(p => tccByPermutation.has(p))
      const missing = REQUIRED_TCC_PERMUTATIONS.filter(p => !tccByPermutation.has(p))
      return {
        buildIdentity,
        releaseQualificationEligible: false,
        totalRequired: QUALIFICATION_SCENARIO_IDS.length,
        attempted,
        executed: passed + failed,
        passed,
        failed,
        skipped,
        notRun,
        requiredSkipped: skipped + notRun,
        tccPermutationsObserved: observed,
        tccPermutationsMissing: missing,
        delayedSetterUniqueTrials: delayedTrialsByKey.size,
        delayedSetterTargetTrials: MIN_DELAYED_SETTER_TRIALS,
        scenarios,
      }
    },

    clear(): void {
      results.clear()
      tccByPermutation.clear()
      delayedTrialsByKey.clear()
    },
  }
}

interface DecodedSessionTelemetry {
  readonly workerPid?: number
  readonly observationSanitized?: Extract<DecodedQualificationTelemetryHostEvent, { type: 'observation_sanitized' }>
  readonly observerStatus?: Extract<DecodedQualificationTelemetryHostEvent, { type: 'observer_status' }>
  readonly shellLiveness: {
    readonly downstreamHeartbeatMonotonicNs?: string
    readonly pipeRemainedOpenDuringStall?: boolean
    readonly foregroundPingOnly?: boolean
    readonly stallDetectedMonotonicNs?: string
    readonly revokedMonotonicNs?: string
    readonly terminatedMonotonicNs?: string
    readonly survivingTokenHolderCount?: number
    readonly flockFreeAfterTeardown?: boolean
    readonly replacementReconcileConfirmed?: boolean
  }
}

interface BoundControlTracker {
  record(raw: DesktopAssistHostEvent, observedAtNs: bigint): void
  markTerminal(terminalMonotonicNs: bigint): void
  readonly guidanceTimestampsNs: readonly string[]
  finalize(bound: {
    readonly runId: string
    readonly sessionId: string
    readonly helperPid: number
    readonly runEndMonotonicNs: bigint
  }): {
    readonly nativeStartConfirmed: boolean
    readonly transitions: readonly NativeBarTransitionObservation[]
    readonly telemetry: DecodedSessionTelemetry
    readonly anomalyReason?: string
  }
}

function createBoundRunControlTracker(runStartMonotonicNs: bigint): BoundControlTracker {
  let nativeStart: { readonly monotonicBig: bigint; readonly revocationSeq: number } | undefined
  let lastMonotonicBig = runStartMonotonicNs
  let lastSeq = -1
  let terminalCutoffNs: bigint | undefined
  let anomalyReason: string | undefined
  const guidanceTimestampsNs: string[] = []
  const rawTransitions: Array<{
    readonly action: QualificationControlAction
    readonly monotonicNs: string
    readonly monotonicBig: bigint
    readonly revocationSeq: number
  }> = []
  const seenKeys = new Set<string>()
  const rawTelemetry: DecodedQualificationTelemetryHostEvent[] = []
  const emptyTelemetry = (): DecodedSessionTelemetry => ({ shellLiveness: {} })

  return {
    guidanceTimestampsNs,

    markTerminal(terminalMonotonicNs: bigint): void {
      if (terminalCutoffNs === undefined) {
        terminalCutoffNs = terminalMonotonicNs
      }
    },

    record(raw: DesktopAssistHostEvent, observedAtNs: bigint): void {
      if (raw.type === 'step_guidance') {
        if (terminalCutoffNs !== undefined) {
          anomalyReason ??= 'post-terminal step_guidance event rejected'
          return
        }
        guidanceTimestampsNs.push(observedAtNs.toString())
        return
      }
      const candidateType: string = raw.type
      if (VALID_TELEMETRY_TYPES.has(candidateType)) {
        const tel = decodeQualificationTelemetryHostEvent(raw)
        if (tel === undefined) {
          anomalyReason ??= `malformed or non-canonical uint64 telemetry Host event '${candidateType}'`
          return
        }
        rawTelemetry.push(tel)
        return
      }
      const decoded = decodeQualificationControlHostEvent(raw)
      if (decoded === undefined) {
        if (candidateType === 'native_start_confirmed' || candidateType === 'control_event') {
          anomalyReason ??= 'malformed or non-canonical uint64 native_start_confirmed / control_event payload'
        }
        return
      }
      if (terminalCutoffNs !== undefined) {
        anomalyReason ??= `post-terminal Host event '${decoded.type}' rejected`
        return
      }
      const decodedBig = BigInt(decoded.monotonicNs)
      if (decodedBig < lastMonotonicBig || decoded.revocationSeq < lastSeq) {
        anomalyReason ??= `non-monotonic Host event '${decoded.type}' (ns=${decoded.monotonicNs}, seq=${String(decoded.revocationSeq)})`
        return
      }
      if (decoded.type === 'native_start_confirmed') {
        if (nativeStart !== undefined) {
          anomalyReason ??= 'duplicate native_start_confirmed Host event in one run'
          return
        }
        nativeStart = { monotonicBig: decodedBig, revocationSeq: decoded.revocationSeq }
        lastMonotonicBig = decodedBig
        lastSeq = decoded.revocationSeq
        return
      }
      const dedupeKey = `${decoded.action}:${decoded.monotonicNs}:${String(decoded.revocationSeq)}`
      if (seenKeys.has(dedupeKey)) {
        anomalyReason ??= `duplicate control_event '${decoded.action}'`
        return
      }
      seenKeys.add(dedupeKey)
      rawTransitions.push({
        action: decoded.action,
        monotonicNs: decoded.monotonicNs,
        monotonicBig: decodedBig,
        revocationSeq: decoded.revocationSeq,
      })
      lastMonotonicBig = decodedBig
      lastSeq = decoded.revocationSeq
    },

    finalize(bound) {
      if (anomalyReason !== undefined) {
        return { nativeStartConfirmed: false, transitions: [], telemetry: emptyTelemetry(), anomalyReason }
      }
      const upperBoundNs = terminalCutoffNs !== undefined && terminalCutoffNs < bound.runEndMonotonicNs
        ? terminalCutoffNs
        : bound.runEndMonotonicNs
      if (nativeStart !== undefined && nativeStart.monotonicBig > upperBoundNs) {
        return {
          nativeStartConfirmed: false,
          transitions: [],
          telemetry: emptyTelemetry(),
          anomalyReason: 'native_start_confirmed timestamp exceeded run/terminal bound',
        }
      }
      const transitions: NativeBarTransitionObservation[] = []
      for (const item of rawTransitions) {
        if (item.monotonicBig > upperBoundNs) {
          return {
            nativeStartConfirmed: false,
            transitions: [],
            telemetry: emptyTelemetry(),
            anomalyReason: `control_event '${item.action}' timestamp exceeded run/terminal bound`,
          }
        }
        transitions.push({
          action: item.action,
          runId: bound.runId,
          sessionId: bound.sessionId,
          helperPid: bound.helperPid,
          monotonicNs: item.monotonicNs,
          revocationSeq: item.revocationSeq,
        })
      }

      /* Strictly bind every telemetry event to this exact run, session, helperPid, workerPid, generation, and interval. */
      let observationSanitized: Extract<DecodedQualificationTelemetryHostEvent, { type: 'observation_sanitized' }> | undefined
      let observerStatus: Extract<DecodedQualificationTelemetryHostEvent, { type: 'observer_status' }> | undefined
      let boundWorkerPid: number | undefined
      let lastControlGen = -1
      const shellLiveness: {
        downstreamHeartbeatMonotonicNs?: string
        pipeRemainedOpenDuringStall?: boolean
        foregroundPingOnly?: boolean
        stallDetectedMonotonicNs?: string
        revokedMonotonicNs?: string
        terminatedMonotonicNs?: string
        survivingTokenHolderCount?: number
        flockFreeAfterTeardown?: boolean
        replacementReconcileConfirmed?: boolean
      } = {}

      for (const tel of rawTelemetry) {
        const telNs = BigInt(tel.monotonicNs)
        if (telNs < runStartMonotonicNs || telNs > bound.runEndMonotonicNs) {
          return {
            nativeStartConfirmed: false,
            transitions: [],
            telemetry: emptyTelemetry(),
            anomalyReason: `telemetry event '${tel.type}' timestamp (${tel.monotonicNs}) fell outside correlated run interval`,
          }
        }
        if (tel.runId !== undefined && tel.runId !== bound.runId) {
          return {
            nativeStartConfirmed: false,
            transitions: [],
            telemetry: emptyTelemetry(),
            anomalyReason: `telemetry event '${tel.type}' runId '${tel.runId}' did not match active run '${bound.runId}'`,
          }
        }
        if (tel.sessionId !== undefined && bound.sessionId.length > 0 && tel.sessionId !== bound.sessionId) {
          return {
            nativeStartConfirmed: false,
            transitions: [],
            telemetry: emptyTelemetry(),
            anomalyReason: `telemetry event '${tel.type}' sessionId '${tel.sessionId}' did not match active session '${bound.sessionId}'`,
          }
        }
        if (tel.helperPid !== undefined && tel.helperPid !== bound.helperPid) {
          return {
            nativeStartConfirmed: false,
            transitions: [],
            telemetry: emptyTelemetry(),
            anomalyReason: `telemetry event '${tel.type}' helperPid (${String(tel.helperPid)}) did not match active helperPid (${String(bound.helperPid)})`,
          }
        }
        if (tel.workerPid !== undefined) {
          if (boundWorkerPid !== undefined && boundWorkerPid !== tel.workerPid) {
            return {
              nativeStartConfirmed: false,
              transitions: [],
              telemetry: emptyTelemetry(),
              anomalyReason: `conflicting workerPid in telemetry (${String(boundWorkerPid)} vs ${String(tel.workerPid)})`,
            }
          }
          boundWorkerPid = tel.workerPid
        }
        if (tel.controlGeneration !== undefined) {
          if (tel.controlGeneration < lastControlGen) {
            return {
              nativeStartConfirmed: false,
              transitions: [],
              telemetry: emptyTelemetry(),
              anomalyReason: `non-monotonic telemetry controlGeneration (${String(tel.controlGeneration)} < ${String(lastControlGen)})`,
            }
          }
          lastControlGen = tel.controlGeneration
        }
        if (tel.type === 'observation_sanitized') {
          observationSanitized = tel
        } else if (tel.type === 'observer_status') {
          observerStatus = tel
        } else if (tel.kind === 'downstream_heartbeat') {
          shellLiveness.downstreamHeartbeatMonotonicNs = tel.monotonicNs
        } else if (tel.kind === 'shell_stall_detected') {
          shellLiveness.stallDetectedMonotonicNs = tel.monotonicNs
          if (tel.pipeRemainedOpen !== undefined) shellLiveness.pipeRemainedOpenDuringStall = tel.pipeRemainedOpen
          if (tel.foregroundPingOnly !== undefined) shellLiveness.foregroundPingOnly = tel.foregroundPingOnly
        } else if (tel.kind === 'watchdog_revoked') {
          shellLiveness.revokedMonotonicNs = tel.monotonicNs
        } else {
          shellLiveness.terminatedMonotonicNs = tel.monotonicNs
          if (tel.survivingTokenHolderCount !== undefined) {
            shellLiveness.survivingTokenHolderCount = tel.survivingTokenHolderCount
          }
          if (tel.flockFreeAfterTeardown !== undefined) {
            shellLiveness.flockFreeAfterTeardown = tel.flockFreeAfterTeardown
          }
          if (tel.replacementReconcileConfirmed !== undefined) {
            shellLiveness.replacementReconcileConfirmed = tel.replacementReconcileConfirmed
          }
        }
      }

      return {
        nativeStartConfirmed: nativeStart !== undefined && bound.sessionId.length > 0,
        transitions,
        telemetry: {
          ...(boundWorkerPid === undefined ? {} : { workerPid: boundWorkerPid }),
          ...(observationSanitized === undefined ? {} : { observationSanitized }),
          ...(observerStatus === undefined ? {} : { observerStatus }),
          shellLiveness,
        },
      }
    },
  }
}

function validateBuildIdentity(build: QualificationBuildIdentity): string | undefined {
  if (build.allowTestHarness) {
    return 'test-harness helper build (--allow-test-harness) can never earn P0 qualification'
  }
  if (!build.manifestVerified) {
    return 'installed build manifest verification did not succeed'
  }
  if (build.appVersion.trim() === '') {
    return 'installed build metadata missing exact appVersion'
  }
  if (!/^[0-9a-f]{40,}$/iu.test(build.helperCdHash)) {
    return `invalid helper CDHash '${build.helperCdHash}'`
  }
  if (build.signingMode === 'public-developer-id' && (build.teamId === undefined || build.teamId.trim() === '')) {
    return 'public-developer-id qualification requires verified non-empty teamId'
  }
  return undefined
}

function validateCoreRunCorrelation(
  run: QualificationRunObservation,
):
  | { readonly ok: true; readonly startNs: bigint; readonly endNs: bigint }
  | { readonly ok: false; readonly reason: string } {
  if (run.runId.trim() === '' || run.sessionId.trim() === '') {
    return { ok: false, reason: 'run observation missing runId or sessionId' }
  }
  if (!Number.isInteger(run.supervisorPid) || run.supervisorPid <= 1
    || !Number.isInteger(run.helperPid) || run.helperPid <= 1
    || run.helperPgid !== run.helperPid) {
    return {
      ok: false,
      reason: `invalid supervisor/helper process identity (sup=${String(run.supervisorPid)}, helper=${String(run.helperPid)}, helperPgid=${String(run.helperPgid)})`,
    }
  }
  const runStartBig = toExactMonotonicBigInt(run.runStartMonotonicNs)
  const runEndBig = toExactMonotonicBigInt(run.runEndMonotonicNs)
  if (runStartBig === undefined || runEndBig === undefined || runEndBig < runStartBig) {
    return { ok: false, reason: 'invalid run monotonic timestamp bounds' }
  }
  if (!run.handshakeOk || !run.nativeStartConfirmed) {
    return { ok: false, reason: 'native Start confirmation / worker handshake did not complete' }
  }
  if (!run.teardownConfirmed) {
    return { ok: false, reason: 'Host teardown confirmation did not succeed' }
  }
  if (run.fixtureReapConfirmed === false) {
    return { ok: false, reason: 'owned disposable fixture reap was not confirmed within teardown bound' }
  }
  if (!run.coldHistoryConfirmed) {
    return { ok: false, reason: 'cold read-only SQLite history did not confirm teardown for session' }
  }
  if (run.sessionLog !== undefined && (!run.sessionLog.validHeader || run.sessionLog.sessionId !== run.sessionId)) {
    return {
      ok: false,
      reason: `worker session log header mismatch (expected ${run.sessionId} / ${DESKTOP_ASSIST_PRESET_ID} without cwd)`,
    }
  }
  return { ok: true, startNs: runStartBig, endNs: runEndBig }
}

function validateFixtureIntegrity(
  bundle: QualificationEvidenceBundle,
): {
  readonly ok: true
  readonly fixtureEvents: ParsedFixtureEventLog
  readonly fixtureState: DisposableFixtureStateSnapshot
} | { readonly ok: false; readonly reason: string } {
  if (bundle.fixtureProcess === undefined) {
    return { ok: false, reason: 'missing verified disposable fixture process identity' }
  }
  const procCheck = verifyDisposableFixtureProcess(
    bundle.fixtureProcess,
    bundle.expectedFixtureSigningTeam ?? 'adhoc',
  )
  if (!procCheck.ok) return { ok: false, reason: procCheck.reason }
  if (bundle.fixtureEvents === undefined) {
    return { ok: false, reason: 'missing parsed fixture event log' }
  }
  if (!bundle.fixtureEvents.fixtureReadySeen) {
    return { ok: false, reason: 'fixture event log missing validated startup fixture_ready event' }
  }
  if (bundle.fixtureEvents.malformedLines > 0) {
    return { ok: false, reason: `fixture event log contained ${String(bundle.fixtureEvents.malformedLines)} malformed or unrecognized event line(s)` }
  }
  if (bundle.fixtureEvents.wrongPidLines > 0) {
    return { ok: false, reason: `fixture event log contained ${String(bundle.fixtureEvents.wrongPidLines)} event(s) from unrelated PIDs` }
  }
  if (bundle.fixtureEvents.outOfWindowLines > 0) {
    return { ok: false, reason: `fixture event log contained ${String(bundle.fixtureEvents.outOfWindowLines)} out-of-window stale event(s)` }
  }
  if (bundle.fixtureState === undefined) {
    return { ok: false, reason: 'missing or unreadable disposable fixture state.json' }
  }
  if (bundle.fixtureState.pid !== bundle.fixtureProcess.pid) {
    return { ok: false, reason: `fixture state.json pid (${String(bundle.fixtureState.pid)}) does not match verified fixture pid (${String(bundle.fixtureProcess.pid)})` }
  }
  const hasSecureViolation = bundle.fixtureEvents.events.some(e => e.type === 'secure_field_read_violation')
  if (hasSecureViolation || !Number.isInteger(bundle.fixtureState.secureReadCounter) || bundle.fixtureState.secureReadCounter !== 0) {
    return { ok: false, reason: 'fixture reported non-zero or invalid secure field read violation counter' }
  }
  return { ok: true, fixtureEvents: bundle.fixtureEvents, fixtureState: bundle.fixtureState }
}

/**
 * Evaluate run-correlated qualification evidence for one of the 6 line-266 scenarios.
 * Fails closed (`status: 'failed'`) on any invalid, forged, leaked, out-of-bounds, or
 * contradictory evidence; returns graceful `status: 'skipped'` ONLY when genuine operator,
 * hardware, or TCC preconditions are unmet.
 * @param scenarioId - exact `line266-*` scenario identifier.
 * @param bundle - collected build, OS probe, fixture, supervisor/helper, and Host evidence.
 * @returns structured {@link QualificationScenarioResult}.
 */
export function evaluateQualificationEvidence(
  scenarioId: QualificationScenarioId,
  bundle: QualificationEvidenceBundle,
): QualificationScenarioResult {
  const buildErr = validateBuildIdentity(bundle.build)
  if (buildErr !== undefined) {
    return { id: scenarioId, required: true, status: 'failed', detail: buildErr }
  }

  const perms = bundle.permissions
  const buildTag = `app=${bundle.build.appVersion} mode=${bundle.build.signingMode} cdhash=${bundle.build.helperCdHash.slice(0, 12)}`

  switch (scenarioId) {
    case 'line266-human-origin-native-start-and-two-window-edit': {
      if (!bundle.operatorInteractive || !perms.accessibility || !perms.inputMonitoring) {
        return {
          id: scenarioId,
          required: true,
          status: 'skipped',
          detail: `unmet preconditions for interactive human-origin Start + two-window edit (interactive=${String(bundle.operatorInteractive)}, ax=${String(perms.accessibility)}, im=${String(perms.inputMonitoring)}, sr=${String(perms.screenRecording)}, ${buildTag})`,
        }
      }
      if (bundle.run === undefined) {
        return {
          id: scenarioId,
          required: true,
          status: 'skipped',
          detail: `no live interactive two-window edit run executed (${buildTag})`,
        }
      }
      const runCheck = validateCoreRunCorrelation(bundle.run)
      if (!runCheck.ok) return { id: scenarioId, required: true, status: 'failed', detail: runCheck.reason }
      const fixCheck = validateFixtureIntegrity(bundle)
      if (!fixCheck.ok) return { id: scenarioId, required: true, status: 'failed', detail: fixCheck.reason }
      if (bundle.run.focusCheckFailedReason !== undefined) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `inconclusive foreground focus observation: ${bundle.run.focusCheckFailedReason}`,
        }
      }
      if (bundle.run.focusChecksPerformed < 1) {
        return { id: scenarioId, required: true, status: 'failed', detail: 'missing affirmative foreground focus observation during background edits' }
      }
      const fixtureGainedFocus = fixCheck.fixtureEvents.events.some(e => e.type === 'fixture_focus_gained')
        || (fixCheck.fixtureState.focusGainedCount ?? 0) > 0
      if (bundle.run.focusStolenToFixture || fixtureGainedFocus) {
        return { id: scenarioId, required: true, status: 'failed', detail: 'background edit stole focus to disposable fixture' }
      }
      if (
        bundle.run.independentForegroundPids !== undefined
        && (
          bundle.run.independentForegroundPids.length === 0
          || bundle.run.independentForegroundPids.some(p => !Number.isInteger(p) || p <= 1 || p === fixCheck.fixtureState.pid)
        )
      ) {
        return { id: scenarioId, required: true, status: 'failed', detail: 'foreground focus history did not confirm continued independent foreground app' }
      }
      if (
        fixCheck.fixtureEvents.events.some(e => e.type === 'third_window_opened')
        || (fixCheck.fixtureState.windowCount !== undefined && fixCheck.fixtureState.windowCount !== 2)
      ) {
        return { id: scenarioId, required: true, status: 'failed', detail: 'unexpected extra window opened during two-window edit qualification' }
      }
      if (bundle.run.workerOutcome !== 'completed' || bundle.run.verifiedEdits < 2) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `expected completed worker with >= 2 verified edits (got outcome=${bundle.run.workerOutcome}, verifiedEdits=${String(bundle.run.verifiedEdits)})`,
        }
      }
      const editLog = bundle.run.sessionLog
      if (editLog === undefined) {
        return { id: scenarioId, required: true, status: 'failed', detail: 'missing worker session JSONL for two-window edit run' }
      }
      const lastEditTurnEnd = editLog.turnEndKinds[editLog.turnEndKinds.length - 1]
      if (lastEditTurnEnd !== 'completed') {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `worker session JSONL final turn ended as '${lastEditTurnEnd ?? 'none'}' contradicting completed worker outcome`,
        }
      }
      const firstObserveCallIdx = editLog.toolCallNames.indexOf('observe_app')
      if (firstObserveCallIdx === -1) {
        return { id: scenarioId, required: true, status: 'failed', detail: 'worker session JSONL missing observe_app call before two-window edits' }
      }
      const proposeEditCount = editLog.toolCallNames.slice(firstObserveCallIdx + 1).filter(n => n === 'propose_edit').length
      if (proposeEditCount < 2) {
        return { id: scenarioId, required: true, status: 'failed', detail: `worker session JSONL expected >= 2 propose_edit tool calls after observe_app (got ${String(proposeEditCount)})` }
      }
      if (
        (editLog.failedToolResultCount ?? 0) > 0
        || (editLog.abortedToolResultCount ?? 0) > 0
        || (editLog.duplicateToolResultCount ?? 0) > 0
        || (editLog.unmatchedToolResultCount ?? 0) > 0
        || (editLog.unresolvedToolCallCount ?? 0) > 0
      ) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `worker session JSONL recorded invalid/incomplete tool results (failed=${String(editLog.failedToolResultCount ?? 0)}, aborted=${String(editLog.abortedToolResultCount ?? 0)}, duplicate=${String(editLog.duplicateToolResultCount ?? 0)}, unmatched=${String(editLog.unmatchedToolResultCount ?? 0)}, unresolved=${String(editLog.unresolvedToolCallCount ?? 0)})`,
        }
      }
      if (editLog.completedToolNames !== undefined) {
        const firstObserveDoneIdx = editLog.completedToolNames.indexOf('observe_app')
        const completedEditsAfterObserve = firstObserveDoneIdx === -1
          ? 0
          : editLog.completedToolNames.slice(firstObserveDoneIdx + 1).filter(n => n === 'propose_edit').length
        if (firstObserveDoneIdx === -1 || completedEditsAfterObserve < 2) {
          return {
            id: scenarioId,
            required: true,
            status: 'failed',
            detail: `worker session JSONL expected completed observe_app before >= 2 distinct completed propose_edit results (observeIdx=${String(firstObserveDoneIdx)}, editsAfter=${String(completedEditsAfterObserve)})`,
          }
        }
      }
      const verifiedOutcomeControls = new Set(
        bundle.run.hostEvents
          .filter((e): e is Extract<DesktopAssistHostEvent, { type: 'edit_outcome' }> => e.type === 'edit_outcome' && e.ok)
          .map(e => e.controlIdentifier),
      )
      if (!verifiedOutcomeControls.has('fixture-dept-field') || !verifiedOutcomeControls.has('fixture-contact-field')) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: 'Host edit_outcome events missing verified outcomes for both fixture-dept-field and fixture-contact-field',
        }
      }
      const writes = fixCheck.fixtureEvents.events.filter(
        (e): e is Extract<FixtureEventRecord, { type: 'field_write' }> => e.type === 'field_write',
      )
      if (writes.some(w => w.overwroteManualEdit)) {
        return { id: scenarioId, required: true, status: 'failed', detail: 'fixture recorded overwroteManualEdit=true during two-window edit' }
      }
      const casSources = new Set(['ax-cas-set', 'ax-delayed-cas-set'])
      const deptWrite = writes.find(w => w.field === 'department' && w.finalValue === 'Community Services' && casSources.has(w.source))
      const contactWrite = writes.find(w => w.field === 'contact' && w.finalValue === 'Lin' && casSources.has(w.source))
      if (deptWrite === undefined || contactWrite === undefined) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: 'fixture JSONL missing run-correlated conditional field_write proof for both department and contact windows',
        }
      }
      if (fixCheck.fixtureState.deptValue !== 'Community Services' || fixCheck.fixtureState.contactValue !== 'Lin') {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `fixture state.json final values mismatch (dept=${JSON.stringify(fixCheck.fixtureState.deptValue)}, contact=${JSON.stringify(fixCheck.fixtureState.contactValue)})`,
        }
      }
      return {
        id: scenarioId,
        required: true,
        status: 'passed',
        detail: `verified human-origin native Start + two-window conditional field_write (run=${bundle.run.runId}, session=${bundle.run.sessionId}, writes=${String(writes.length)}, ${buildTag})`,
      }
    }

    case 'line266-human-origin-guide-next-and-takeover-resume': {
      if (!bundle.operatorInteractive || !perms.accessibility || !perms.inputMonitoring) {
        return {
          id: scenarioId,
          required: true,
          status: 'skipped',
          detail: `unmet preconditions for interactive Guide Next + Take over + Resume (interactive=${String(bundle.operatorInteractive)}, ax=${String(perms.accessibility)}, im=${String(perms.inputMonitoring)}, ${buildTag})`,
        }
      }
      if (bundle.run === undefined) {
        return {
          id: scenarioId,
          required: true,
          status: 'skipped',
          detail: `no live interactive Guide Next / Take over / Resume run executed (${buildTag})`,
        }
      }
      const runCheck = validateCoreRunCorrelation(bundle.run)
      if (!runCheck.ok) return { id: scenarioId, required: true, status: 'failed', detail: runCheck.reason }
      if (bundle.run.workerOutcome !== 'completed') {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `Guide me worker outcome must be 'completed' (got '${bundle.run.workerOutcome}')`,
        }
      }
      const fixCheck = validateFixtureIntegrity(bundle)
      if (!fixCheck.ok) return { id: scenarioId, required: true, status: 'failed', detail: fixCheck.reason }
      const automatedWrites = fixCheck.fixtureEvents.events.filter(e => e.type === 'field_write')
      if (automatedWrites.length > 0) {
        return { id: scenarioId, required: true, status: 'failed', detail: `Guide me produced ${String(automatedWrites.length)} unexpected automated field_write event(s)` }
      }
      const guidanceEvents = bundle.run.hostEvents.filter(
        (e): e is Extract<DesktopAssistHostEvent, { type: 'step_guidance' }> => e.type === 'step_guidance',
      )
      const distinctGuidance = new Set(guidanceEvents.map(g => `${g.label.trim()}\0${g.instruction.trim()}`))
      if (guidanceEvents.length < 2 || distinctGuidance.size < 2) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `Guide me expected >= 2 distinct step_guidance events proving fresh guidance after Next (total=${String(guidanceEvents.length)}, distinct=${String(distinctGuidance.size)})`,
        }
      }
      const guideTransitions = bundle.run.barTransitions ?? []
      let guidePrevSeq = -1
      let guidePrevTimeNs = runCheck.startNs
      const guideEndNs = runCheck.endNs
      let guideNextIdx = -1
      let guideNextTimeNs = -1n
      for (const [i, t] of guideTransitions.entries()) {
        if (t.action === 'takeover') {
          return {
            id: scenarioId,
            required: true,
            status: 'failed',
            detail: 'Guide me uses Next in place of Take over; unexpected takeover bar event in Guide run',
          }
        }
        const tNs = toExactMonotonicBigInt(t.monotonicNs)
        if (
          tNs === undefined
          || t.runId !== bundle.run.runId
          || t.sessionId !== bundle.run.sessionId
          || t.helperPid !== bundle.run.helperPid
          || tNs < guidePrevTimeNs
          || tNs > guideEndNs
          || t.revocationSeq < guidePrevSeq
        ) {
          return {
            id: scenarioId,
            required: true,
            status: 'failed',
            detail: `invalid, non-chronological, or uncorrelated Guide bar transition '${t.action}'`,
          }
        }
        if ((t.action === 'observer_pause' || t.action === 'resume') && t.revocationSeq <= guidePrevSeq) {
          return {
            id: scenarioId,
            required: true,
            status: 'failed',
            detail: `Guide '${t.action}' failed to advance monotonic revocationSeq`,
          }
        }
        if (t.action === 'next' && guideNextIdx === -1) {
          guideNextIdx = i
          guideNextTimeNs = tNs
        }
        guidePrevSeq = t.revocationSeq
        guidePrevTimeNs = tNs
      }
      if (guideNextIdx === -1) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: 'Guide run missing verified run-correlated Next control_event',
        }
      }
      if (
        bundle.run.guidanceTimestampsNs !== undefined
        && !bundle.run.guidanceTimestampsNs.some((ns) => {
          const big = toExactMonotonicBigInt(ns)
          return big !== undefined && big >= guideNextTimeNs
        })
      ) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: 'Guide run did not emit refreshed step_guidance after Next control_event',
        }
      }
      const guideSessionLog = bundle.run.sessionLog
      const guideLastTurnEnd = guideSessionLog?.turnEndKinds[guideSessionLog.turnEndKinds.length - 1]
      if (
        guideSessionLog === undefined
        || !guideSessionLog.toolCallNames.includes('observe_app')
        || !guideSessionLog.toolCallNames.includes('point_to_control')
        || guideSessionLog.stepCount < 2
        || guideSessionLog.userMessageCount < 2
        || guideLastTurnEnd !== 'completed'
      ) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: 'Guide worker session JSONL missing observe_app + point_to_control + refreshed post-Next completed turn',
        }
      }
      if (
        (guideSessionLog.failedToolResultCount ?? 0) > 0
        || (guideSessionLog.abortedToolResultCount ?? 0) > 0
        || (guideSessionLog.duplicateToolResultCount ?? 0) > 0
        || (guideSessionLog.unmatchedToolResultCount ?? 0) > 0
        || (guideSessionLog.unresolvedToolCallCount ?? 0) > 0
      ) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: 'Guide worker session JSONL recorded failed, aborted, duplicate, unmatched, or unresolved tool results',
        }
      }
      if (guideSessionLog.completedToolNames !== undefined) {
        const gObsIdx = guideSessionLog.completedToolNames.indexOf('observe_app')
        const gPointAfter = gObsIdx !== -1 && guideSessionLog.completedToolNames.slice(gObsIdx + 1).includes('point_to_control')
        if (!gPointAfter) {
          return {
            id: scenarioId,
            required: true,
            status: 'failed',
            detail: 'Guide worker session JSONL missing completed observe_app followed by completed point_to_control result',
          }
        }
      }

      /* Plan L38 & L168-184: Guide Next MUST pair with a separate correlated Edit Take over + Resume run
         (Guide has no Take over button; Guide observer_pause alone never substitutes for Edit intervention). */
      if (bundle.takeoverResumeRun === undefined) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: 'missing separate eligible Edit Take over + Resume run (Guide run alone cannot satisfy Edit takeover/resume)',
        }
      }
      const editRun = bundle.takeoverResumeRun
      if (editRun.runId === bundle.run.runId || editRun.sessionId === bundle.run.sessionId) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: 'Take over + Resume Edit run must preserve distinct runId and sessionId from Guide run',
        }
      }
      const editRunCheck = validateCoreRunCorrelation(editRun)
      if (!editRunCheck.ok) return { id: scenarioId, required: true, status: 'failed', detail: `Edit Take over/Resume run invalid: ${editRunCheck.reason}` }
      if (editRun.workerOutcome !== 'completed') {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `Edit Take over/Resume worker outcome must be 'completed' (got '${editRun.workerOutcome}')`,
        }
      }
      const editTransitions = editRun.barTransitions ?? []
      let editPrevSeq = -1
      let editPrevTimeNs = editRunCheck.startNs
      const editEndNs = editRunCheck.endNs
      let editTakeoverIdx = -1
      let editResumeIdx = -1
      for (const [i, t] of editTransitions.entries()) {
        const tNs = toExactMonotonicBigInt(t.monotonicNs)
        if (
          tNs === undefined
          || t.runId !== editRun.runId
          || t.sessionId !== editRun.sessionId
          || t.helperPid !== editRun.helperPid
          || tNs < editPrevTimeNs
          || tNs > editEndNs
          || t.revocationSeq < editPrevSeq
        ) {
          return {
            id: scenarioId,
            required: true,
            status: 'failed',
            detail: `invalid, non-chronological, or uncorrelated Edit bar transition '${t.action}'`,
          }
        }
        if ((t.action === 'takeover' || t.action === 'resume') && t.revocationSeq <= editPrevSeq) {
          return {
            id: scenarioId,
            required: true,
            status: 'failed',
            detail: `Edit native bar '${t.action}' failed to advance monotonic revocationSeq`,
          }
        }
        if (t.action === 'takeover' && editTakeoverIdx === -1) editTakeoverIdx = i
        if (t.action === 'resume') editResumeIdx = i
        editPrevSeq = t.revocationSeq
        editPrevTimeNs = tNs
      }
      if (editTakeoverIdx === -1 || editResumeIdx === -1 || editResumeIdx <= editTakeoverIdx) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `Edit run missing chronological Take over -> Resume bar transitions (takeoverIdx=${String(editTakeoverIdx)}, resumeIdx=${String(editResumeIdx)})`,
        }
      }
      const editLog = editRun.sessionLog
      const lastAbortedIdx = editLog === undefined ? -1 : editLog.turnEndKinds.lastIndexOf('aborted')
      const lastCompletedIdx = editLog === undefined ? -1 : editLog.turnEndKinds.lastIndexOf('completed')
      if (
        editLog === undefined
        || lastAbortedIdx === -1
        || lastCompletedIdx <= lastAbortedIdx
        || editLog.userMessageCount < 2
        || (editLog.duplicateToolResultCount ?? 0) > 0
        || (editLog.unmatchedToolResultCount ?? 0) > 0
        || (editLog.failedToolResultCount ?? 0) > 0
      ) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: 'Edit worker session JSONL missing takeover-abort followed by completed post-resume turn',
        }
      }
      return {
        id: scenarioId,
        required: true,
        status: 'passed',
        detail: `verified Guide Next (run=${bundle.run.runId}, session=${bundle.run.sessionId}, guidance=${String(guidanceEvents.length)}) + separate Edit Take over/Resume (run=${editRun.runId}, session=${editRun.sessionId}, ${buildTag})`,
      }
    }

    case 'line266-tcc-permission-permutations-and-revocation': {
      if (perms.ok === false) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `permission probe failed: ${perms.reason ?? 'unknown helper --probe-permissions failure'}`,
        }
      }
      if (!bundle.operatorInteractive) {
        return {
          id: scenarioId,
          required: true,
          status: 'skipped',
          detail: `unmet preconditions for operator-managed TCC permission permutations (interactive=false, ax=${String(perms.accessibility)}, im=${String(perms.inputMonitoring)}, sr=${String(perms.screenRecording)}, ${buildTag})`,
        }
      }
      const observations = bundle.tccPermutations ?? []
      const seen = new Set<TccPermutationId>()
      const seenRunIds = new Set<string>()
      const seenProbeTimes = new Set<bigint>()
      for (const obs of observations) {
        if (obs.permissions.ok === false || obs.permissionsBefore?.ok === false) {
          return { id: scenarioId, required: true, status: 'failed', detail: `permutation '${obs.permutation}' recorded a failed permission probe` }
        }
        if (obs.hostTccMutated) {
          return { id: scenarioId, required: true, status: 'failed', detail: `permutation '${obs.permutation}' illegally mutated host TCC permissions` }
        }
        const probedAtBig = toExactMonotonicBigInt(obs.probedAtMonotonicNs)
        if (
          obs.runId.trim() === ''
          || !Number.isInteger(obs.fixturePid)
          || obs.fixturePid <= 1
          || probedAtBig === undefined
          || probedAtBig === 0n
          || !obs.probeOk
        ) {
          return { id: scenarioId, required: true, status: 'failed', detail: `permutation '${obs.permutation}' missing per-run fixture or probe attribution` }
        }
        if (seenRunIds.has(obs.runId) || seenProbeTimes.has(probedAtBig)) {
          return {
            id: scenarioId,
            required: true,
            status: 'failed',
            detail: `permutation '${obs.permutation}' reused duplicate runId or probedAtMonotonicNs across TCC permutations`,
          }
        }
        if (obs.fixtureBundleId !== undefined && obs.fixtureBundleId !== QUALIFICATION_FIXTURE_BUNDLE_ID) {
          return { id: scenarioId, required: true, status: 'failed', detail: `permutation '${obs.permutation}' fixtureBundleId '${obs.fixtureBundleId}' is not pinned disposable fixture` }
        }
        if (obs.fixtureStartTime !== undefined && obs.fixtureStartTime.trim() === '') {
          return { id: scenarioId, required: true, status: 'failed', detail: `permutation '${obs.permutation}' missing non-empty fixtureStartTime` }
        }
        if (
          obs.helperCdHash !== bundle.build.helperCdHash
          || obs.appVersion !== bundle.build.appVersion
          || obs.signingMode !== bundle.build.signingMode
        ) {
          return { id: scenarioId, required: true, status: 'failed', detail: `permutation '${obs.permutation}' build identity did not match installed build` }
        }
        if (obs.permutation === 'ax-denied' && (obs.permissions.accessibility || obs.guideObserved || !obs.editBlocked)) {
          return { id: scenarioId, required: true, status: 'failed', detail: 'ax-denied permutation must show accessibility=false, guideObserved=false, editBlocked=true' }
        }
        if (
          obs.permutation === 'sr-denied-suppressed-titles'
          && (
            obs.permissions.screenRecording
            || !obs.permissions.accessibility
            || obs.maskedCropEmitted
            || !obs.guideObserved
            || !obs.titlesSuppressedObserved
            || obs.ambiguousTitleRefusalObserved === false
          )
        ) {
          return { id: scenarioId, required: true, status: 'failed', detail: 'sr-denied-suppressed-titles permutation must show sr=false, ax=true, guideObserved=true, titlesSuppressedObserved=true, maskedCropEmitted=false' }
        }
        if (obs.permutation === 'im-denied-guide-allowed-edit-blocked' && (obs.permissions.inputMonitoring || !obs.permissions.accessibility || !obs.guideObserved || !obs.editBlocked || !obs.observerDisabledObserved)) {
          return { id: scenarioId, required: true, status: 'failed', detail: 'im-denied-guide-allowed-edit-blocked permutation must show im=false, ax=true, guideObserved=true, observerDisabledObserved=true, editBlocked=true' }
        }
        if (
          obs.permutation === 'im-revoked-mid-task'
          && (
            obs.permissions.inputMonitoring
            || !obs.permissions.accessibility
            || !obs.guideObserved
            || !obs.observerDegradedOrStopped
            || !obs.editBlocked
            || (obs.permissionsBefore !== undefined && !obs.permissionsBefore.inputMonitoring)
          )
        ) {
          return { id: scenarioId, required: true, status: 'failed', detail: 'im-revoked-mid-task permutation must show before.im=true -> after.im=false, ax=true, guideObserved=true, observerDegradedOrStopped=true, editBlocked=true' }
        }
        seenRunIds.add(obs.runId)
        seenProbeTimes.add(probedAtBig)
        seen.add(obs.permutation)
      }
      const missing = REQUIRED_TCC_PERMUTATIONS.filter(p => !seen.has(p))
      if (missing.length > 0) {
        return {
          id: scenarioId,
          required: true,
          status: 'skipped',
          detail: `incomplete TCC permutation matrix: observed=[${[...seen].sort().join(',')}], missing=[${missing.join(',')}] (current ax=${String(perms.accessibility)}, im=${String(perms.inputMonitoring)}, sr=${String(perms.screenRecording)}, ${buildTag})`,
        }
      }
      return {
        id: scenarioId,
        required: true,
        status: 'passed',
        detail: `verified all ${String(REQUIRED_TCC_PERMUTATIONS.length)} operator-managed TCC permission permutations without host TCC mutation (${buildTag})`,
      }
    }

    case 'line266-dual-display-and-two-session-isolation': {
      const uniqueDisplayIds = new Set(bundle.displays.map(d => d.displayId).filter(id => id.trim().length > 0))
      if (!bundle.operatorInteractive || uniqueDisplayIds.size < 2 || !perms.accessibility || !perms.inputMonitoring) {
        return {
          id: scenarioId,
          required: true,
          status: 'skipped',
          detail: `unmet preconditions for dual-display & two-session isolation (interactive=${String(bundle.operatorInteractive)}, detectedDisplays=${String(uniqueDisplayIds.size)}, ax=${String(perms.accessibility)}, im=${String(perms.inputMonitoring)}, ${buildTag})`,
        }
      }
      if (bundle.run === undefined || bundle.dualDisplayIsolation === undefined) {
        return {
          id: scenarioId,
          required: true,
          status: 'skipped',
          detail: `no live dual-display & two-session isolation collector observation available (detectedDisplays=${String(uniqueDisplayIds.size)}, ${buildTag})`,
        }
      }
      const runCheck = validateCoreRunCorrelation(bundle.run)
      if (!runCheck.ok) return { id: scenarioId, required: true, status: 'failed', detail: runCheck.reason }
      if (bundle.run.workerOutcome !== 'completed') {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `dual-display primary session did not complete (workerOutcome=${bundle.run.workerOutcome})`,
        }
      }
      const fixCheck = validateFixtureIntegrity(bundle)
      if (!fixCheck.ok) return { id: scenarioId, required: true, status: 'failed', detail: fixCheck.reason }
      const iso = bundle.dualDisplayIsolation
      if (iso.secondHelperSpawned || iso.observedHelperProcessCount !== 1) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `concurrent session helper count invalid (secondHelperSpawned=${String(iso.secondHelperSpawned)}, observedHelperProcessCount=${String(iso.observedHelperProcessCount)})`,
        }
      }
      if (
        (iso.scopedHelperCountBeforeRefusal !== undefined && iso.scopedHelperCountBeforeRefusal !== 1)
        || (iso.scopedHelperCountAfterRefusal !== undefined && iso.scopedHelperCountAfterRefusal !== 1)
      ) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `scoped helper count before/after concurrent refusal invalid (before=${String(iso.scopedHelperCountBeforeRefusal)}, after=${String(iso.scopedHelperCountAfterRefusal)})`,
        }
      }
      if (iso.secondSessionRefusalCode !== 'TASK_ALREADY_ACTIVE' && iso.secondSessionRefusalCode !== 'SHARED_DESKTOP_LEASE_HELD') {
        return { id: scenarioId, required: true, status: 'failed', detail: `expected specific concurrent ownership refusal code (got '${iso.secondSessionRefusalCode}')` }
      }
      if (iso.secondSessionRefusalMonotonicNs !== undefined) {
        const refusalNs = toExactMonotonicBigInt(iso.secondSessionRefusalMonotonicNs)
        if (refusalNs === undefined || refusalNs < runCheck.startNs || refusalNs > runCheck.endNs) {
          return { id: scenarioId, required: true, status: 'failed', detail: 'concurrent second-session refusal timestamp outside correlated run interval' }
        }
      }
      if (iso.readsBeforeAndAfterRefusalConfirmed === false) {
        return { id: scenarioId, required: true, status: 'failed', detail: 'fixture state reads before and after concurrent refusal were not both confirmed' }
      }
      if (iso.windowIdentityStableConfirmed === false) {
        return { id: scenarioId, required: true, status: 'failed', detail: 'fixture window identity/display bindings changed during dual-display run' }
      }
      if (iso.documentsStableConfirmed === false) {
        return { id: scenarioId, required: true, status: 'failed', detail: 'fixture canonical documents changed during dual-display run' }
      }

      const collectDisplayMap = (bindings: readonly WindowDisplayBinding[]): Map<string, string> => {
        const map = new Map<string, string>()
        for (const b of bindings) {
          const title = b.windowTitle.trim()
          if (title.length > 0 && uniqueDisplayIds.has(b.displayId)) {
            const winKey = b.windowNumber !== undefined ? `#${String(b.windowNumber)}:${title}` : title
            map.set(winKey, b.displayId)
          }
        }
        return map
      }

      const collectorMap = collectDisplayMap(iso.windowDisplayBindings)
      const collectorDisplays = new Set(collectorMap.values())
      if (collectorMap.size < 2 || collectorDisplays.size < 2) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `dual-display proof requires >= 2 fixture windows bound to >= 2 verified displays (windows=${String(collectorMap.size)}, displays=${String(collectorDisplays.size)})`,
        }
      }
      if (fixCheck.fixtureState.windowDisplays !== undefined) {
        const stateMap = collectDisplayMap(fixCheck.fixtureState.windowDisplays)
        const stateDisplays = new Set(stateMap.values())
        if (stateMap.size < 2 || stateDisplays.size < 2) {
          return {
            id: scenarioId,
            required: true,
            status: 'failed',
            detail: `fixture state.json windowDisplays failed dual-display check (windows=${String(stateMap.size)}, displays=${String(stateDisplays.size)})`,
          }
        }
        if (stateMap.size !== collectorMap.size) {
          return {
            id: scenarioId,
            required: true,
            status: 'failed',
            detail: `fixture state.json windowDisplays count (${String(stateMap.size)}) disagreed with collector bindings (${String(collectorMap.size)})`,
          }
        }
        for (const [winKey, dispId] of collectorMap.entries()) {
          const stateDisp = stateMap.get(winKey)
          if (stateDisp !== dispId) {
            return {
              id: scenarioId,
              required: true,
              status: 'failed',
              detail: `contradictory or replaced window/display binding for '${winKey}': collector='${dispId}' vs fixture state.json='${stateDisp ?? 'missing'}'`,
            }
          }
        }
      }
      return {
        id: scenarioId,
        required: true,
        status: 'passed',
        detail: `verified dual-display (${String(collectorDisplays.size)} displays, ${String(collectorMap.size)} windows) & concurrent refusal (${iso.secondSessionRefusalCode}, helpers=1, run=${bundle.run.runId}, ${buildTag})`,
      }
    }

    case 'line266-tauri-shell-hang-and-crash-recovery': {
      const stall = bundle.tauriShellStall
      if (!bundle.operatorInteractive || stall === undefined) {
        return {
          id: scenarioId,
          required: true,
          status: 'skipped',
          detail: `unmet preconditions for isolated live Tauri shell hang & replacement recovery (interactive=${String(bundle.operatorInteractive)}, ax=${String(perms.accessibility)}, ${buildTag})`,
        }
      }
      if (!stall.tauriBinaryPresent || !stall.carrierAncestryVerified || !stall.shellLivenessChannelAttached) {
        return {
          id: scenarioId,
          required: true,
          status: 'skipped',
          detail: `missing live signed Tauri shell carrier ancestry or liveness (tauriPresent=${String(stall.tauriBinaryPresent)}, ancestry=${String(stall.carrierAncestryVerified)}, liveness=${String(stall.shellLivenessChannelAttached)}, ${buildTag})`,
        }
      }
      if (stall.foregroundPingOnly) {
        return { id: scenarioId, required: true, status: 'failed', detail: 'foreground liveness ping alone cannot prove stalled Tauri shell watchdog revocation' }
      }
      if (!stall.pipeRemainedOpenDuringStall || !stall.downstreamHeartbeatsHealthyBeforeStall) {
        return { id: scenarioId, required: true, status: 'failed', detail: 'Tauri stall proof requires open pipe and healthy downstream heartbeats before stall' }
      }
      if (bundle.run === undefined) {
        return { id: scenarioId, required: true, status: 'failed', detail: 'Tauri stall proof missing correlated active run observation' }
      }
      const runCheck = validateCoreRunCorrelation(bundle.run)
      if (!runCheck.ok) return { id: scenarioId, required: true, status: 'failed', detail: runCheck.reason }
      const runStartNs = runCheck.startNs
      const runEndNs = runCheck.endNs
      const stallNs = toExactMonotonicBigInt(stall.stallDetectedMonotonicNs)
      const revokedNs = toExactMonotonicBigInt(stall.revokedMonotonicNs)
      const terminatedNs = toExactMonotonicBigInt(stall.terminatedMonotonicNs)
      if (
        stallNs === undefined
        || revokedNs === undefined
        || terminatedNs === undefined
        || stallNs < runStartNs
        || revokedNs <= stallNs
        || terminatedNs <= revokedNs
        || terminatedNs > runEndNs
      ) {
        return { id: scenarioId, required: true, status: 'failed', detail: 'Tauri stall/revocation/termination timestamps outside correlated run interval or not strictly monotonic' }
      }
      if (stall.downstreamHeartbeatMonotonicNs !== undefined) {
        const hbNs = toExactMonotonicBigInt(stall.downstreamHeartbeatMonotonicNs)
        if (hbNs === undefined || hbNs < runStartNs || hbNs >= stallNs) {
          return { id: scenarioId, required: true, status: 'failed', detail: 'pre-stall downstream heartbeat timestamp must fall in [runStart, stallDetected)' }
        }
      }
      if (stall.pipeOpenCheckedMonotonicNs !== undefined) {
        const pipeNs = toExactMonotonicBigInt(stall.pipeOpenCheckedMonotonicNs)
        if (pipeNs === undefined || pipeNs < stallNs || pipeNs > revokedNs) {
          return { id: scenarioId, required: true, status: 'failed', detail: 'open-pipe check timestamp must fall in [stallDetected, revoked]' }
        }
      }
      if (stall.postTeardownCheckedMonotonicNs !== undefined) {
        const postNs = toExactMonotonicBigInt(stall.postTeardownCheckedMonotonicNs)
        if (postNs === undefined || postNs < terminatedNs) {
          return { id: scenarioId, required: true, status: 'failed', detail: 'post-teardown orphan check timestamp preceded forced termination' }
        }
      }
      if (stall.replacementDbCheckedMonotonicNs !== undefined) {
        const dbNs = toExactMonotonicBigInt(stall.replacementDbCheckedMonotonicNs)
        if (dbNs === undefined || dbNs < terminatedNs) {
          return { id: scenarioId, required: true, status: 'failed', detail: 'replacement SQLite DB check timestamp preceded forced termination' }
        }
      }
      if (stall.replacementSessionId !== undefined && stall.replacementSessionId !== bundle.run.sessionId) {
        return { id: scenarioId, required: true, status: 'failed', detail: `replacement SQLite sessionId '${stall.replacementSessionId}' did not match run sessionId '${bundle.run.sessionId}'` }
      }
      const revocationDeltaNs = revokedNs - stallNs
      const terminationDeltaNs = terminatedNs - stallNs
      const revocationMs = Number(revocationDeltaNs) / 1_000_000
      const terminationMs = Number(terminationDeltaNs) / 1_000_000
      if (revocationDeltaNs > BigInt(ASSIST_MAX_REVOCATION_BUDGET_MS) * 1_000_000n) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `Tauri stall revocation latency ${revocationMs.toFixed(1)} ms exceeded ${String(ASSIST_MAX_REVOCATION_BUDGET_MS)} ms budget`,
        }
      }
      if (terminationDeltaNs > BigInt(ASSIST_MAX_COMBINED_SHUTDOWN_MS) * 1_000_000n) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `Tauri stall termination latency ${terminationMs.toFixed(1)} ms exceeded ${String(ASSIST_MAX_COMBINED_SHUTDOWN_MS)} ms budget`,
        }
      }
      if (
        stall.survivingHelperOrWorkerCount > 0
        || stall.survivingTokenHolderCount > 0
        || !stall.flockFreeAfterTeardown
        || !stall.replacementReconcileConfirmed
        || !stall.replacementDbRowConfirmed
      ) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `incomplete crash recovery cleanup (orphans=${String(stall.survivingHelperOrWorkerCount)}, tokenHolders=${String(stall.survivingTokenHolderCount)}, flockFree=${String(stall.flockFreeAfterTeardown)}, reconciled=${String(stall.replacementReconcileConfirmed)}, dbConfirmed=${String(stall.replacementDbRowConfirmed)})`,
        }
      }
      return {
        id: scenarioId,
        required: true,
        status: 'passed',
        detail: `verified Tauri shell hang watchdog (revoke=${revocationMs.toFixed(1)}ms, terminate=${terminationMs.toFixed(1)}ms) and replacement SQLite recovery (run=${bundle.run.runId}, ${buildTag})`,
      }
    }

    case 'line266-delayed-setter-and-user-interference': {
      if (!bundle.operatorInteractive || !perms.accessibility || !perms.inputMonitoring) {
        return {
          id: scenarioId,
          required: true,
          status: 'skipped',
          detail: `unmet preconditions for 100-trial delayed-setter vs manual interference (interactive=${String(bundle.operatorInteractive)}, ax=${String(perms.accessibility)}, im=${String(perms.inputMonitoring)}, ${buildTag})`,
        }
      }
      if (bundle.run === undefined || bundle.delayedSetterMatrix === undefined) {
        return {
          id: scenarioId,
          required: true,
          status: 'skipped',
          detail: `no live 100-trial delayed-setter matrix run executed (${buildTag})`,
        }
      }
      const runCheck = validateCoreRunCorrelation(bundle.run)
      if (!runCheck.ok) return { id: scenarioId, required: true, status: 'failed', detail: runCheck.reason }
      const fixCheck = validateFixtureIntegrity(bundle)
      if (!fixCheck.ok) return { id: scenarioId, required: true, status: 'failed', detail: fixCheck.reason }
      const mat = bundle.delayedSetterMatrix
      if (!Number.isInteger(mat.delayedAxMs) || mat.delayedAxMs <= 0 || mat.delayedAxMs > MAX_QUALIFICATION_DELAYED_AX_MS) {
        return { id: scenarioId, required: true, status: 'failed', detail: `invalid delayedAxMs=${String(mat.delayedAxMs)}` }
      }
      if (!Number.isInteger(mat.executedTrials) || mat.executedTrials < MIN_DELAYED_SETTER_TRIALS) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `delayed-setter matrix requires >= ${String(MIN_DELAYED_SETTER_TRIALS)} trials (got ${String(mat.executedTrials)})`,
        }
      }
      if (!mat.preservedManualValuesMatch) {
        return { id: scenarioId, required: true, status: 'failed', detail: 'final fixture values did not preserve manual user edits' }
      }
      const events = fixCheck.fixtureEvents.events
      const writes = events.filter(
        (e): e is Extract<FixtureEventRecord, { type: 'field_write' }> => e.type === 'field_write',
      )
      if (writes.some(w => w.overwroteManualEdit)) {
        return { id: scenarioId, required: true, status: 'failed', detail: 'delayed setter overwrote a manual user edit (overwroteManualEdit=true)' }
      }

      const matchedUniqueTrials = new Set<string>()
      let conditionalMatchedCount = 0

      if (mat.trialRecords !== undefined && mat.trialRecords.length > 0) {
        for (const rec of mat.trialRecords) {
          const manualNs = toExactMonotonicBigInt(rec.manualEditMonotonicNs)
          const refusalNs = toExactMonotonicBigInt(rec.refusalMonotonicNs)
          if (
            rec.runId.trim() === ''
            || rec.sessionId.trim() === ''
            || !Number.isInteger(rec.fixturePid)
            || rec.fixturePid <= 1
            || !Number.isInteger(rec.manualEditVersion)
            || rec.manualEditVersion < 1
            || manualNs === undefined
            || refusalNs === undefined
            || refusalNs < manualNs
            || rec.observedFinalValue !== rec.manualFinalValue
          ) {
            return {
              id: scenarioId,
              required: true,
              status: 'failed',
              detail: `delayed-setter trial record invalid or finalValue mismatch (run=${rec.runId}, version=${String(rec.manualEditVersion)})`,
            }
          }
          const key = `${rec.runId}:${String(rec.fixturePid)}:${rec.field}:${String(rec.incarnation)}:${String(rec.manualEditVersion)}`
          if (!matchedUniqueTrials.has(key)) {
            matchedUniqueTrials.add(key)
            conditionalMatchedCount += 1
          }
        }
      } else {
        const extracted = extractRunDelayedSetterTrials(events, bundle.run, fixCheck.fixtureState, mat.delayedAxMs)
        if (!extracted.ok) {
          return { id: scenarioId, required: true, status: 'failed', detail: extracted.reason }
        }
        for (const trial of extracted.trials) {
          matchedUniqueTrials.add(`${trial.runId}:${String(trial.fixturePid)}:${trial.field}:${String(trial.incarnation)}:${String(trial.manualEditVersion)}`)
          conditionalMatchedCount += 1
        }
      }

      if (matchedUniqueTrials.size < MIN_DELAYED_SETTER_TRIALS) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `delayed-setter matrix requires >= ${String(MIN_DELAYED_SETTER_TRIALS)} unique matched conditional_refused trials (got ${String(matchedUniqueTrials.size)})`,
        }
      }
      return {
        id: scenarioId,
        required: true,
        status: 'passed',
        detail: `verified ${String(matchedUniqueTrials.size)} unique delayed-setter (${String(mat.delayedAxMs)}ms) trials: conditionalRefused=${String(conditionalMatchedCount)}, overwroteManual=0 (run=${bundle.run.runId}, ${buildTag})`,
      }
    }
  }
}

async function raceWithBudgetAndSignal<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    throw new Error(`cancelled while waiting for ${label}`)
  }
  return new Promise<T>((resolveRace, rejectRace) => {
    let settled = false
    const finish = (cb: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      cb()
    }
    const onAbort = (): void => {
      finish(() => { rejectRace(new Error(`cancelled while waiting for ${label}`)) })
    }
    const timer = setTimeout(() => {
      finish(() => { rejectRace(new Error(`timed out after ${String(timeoutMs)} ms waiting for ${label}`)) })
    }, Math.max(10, timeoutMs))
    timer.unref()
    signal?.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => { finish(() => { resolveRace(value) }) },
      (err: unknown) => { finish(() => { rejectRace(err instanceof Error ? err : new Error(String(err))) }) },
    )
  })
}

function formatErr(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function computeRemainingBudgetMs(
  deadlineNs: bigint,
  nowMonotonicNs: () => bigint | number,
  label: string,
  signal?: AbortSignal,
): number {
  if (signal?.aborted) {
    throw new Error(`cancelled before ${label}`)
  }
  const deltaNs = deadlineNs - readClockBigInt(nowMonotonicNs)
  if (deltaNs <= 0n) {
    throw new Error(`monotonic run budget exhausted before ${label}`)
  }
  return Number((deltaNs + 999_999n) / 1_000_000n)
}

/** Options for {@link DesktopAssistQualificationController}. */
export interface QualificationControllerOptions {
  readonly service: QualificationHostService
  readonly buildIdentity: QualificationBuildIdentity
  readonly ops: QualificationRuntimeOps
  readonly operatorInteractive: boolean
  readonly accumulator?: QualificationSessionAccumulator
  readonly fixtureSigningTeam?: string
  readonly fixtureReapGraceMs?: number
  readonly runTimeoutMs?: number
  readonly teardownTimeoutMs?: number
  readonly locale?: 'en' | 'zh'
}

function extractRunDelayedSetterTrials(
  events: readonly FixtureEventRecord[],
  run: QualificationRunObservation,
  fixtureState: DisposableFixtureStateSnapshot,
  expectedDelayedAxMs: number,
):
  | { readonly ok: true; readonly trials: readonly DelayedSetterTrialRecord[] }
  | { readonly ok: false; readonly reason: string } {
  const lastFieldChange = new Map<string, { readonly kind: 'manual' | 'write'; readonly value: string; readonly ns: bigint }>()
  for (const ev of events) {
    if (ev.type === 'field_write') {
      if (ev.overwroteManualEdit) {
        return { ok: false, reason: 'delayed setter overwrote a manual user edit (overwroteManualEdit=true)' }
      }
      const ns = BigInt(ev.monotonicNs)
      const prev = lastFieldChange.get(ev.field)
      if (prev === undefined || ns >= prev.ns) {
        lastFieldChange.set(ev.field, { kind: 'write', value: ev.finalValue, ns })
      }
    } else if (ev.type === 'manual_user_edit') {
      const ns = BigInt(ev.monotonicNs)
      const prev = lastFieldChange.get(ev.field)
      if (prev === undefined || ns >= prev.ns) {
        lastFieldChange.set(ev.field, { kind: 'manual', value: ev.finalValue, ns })
      }
    }
  }
  const lastDept = lastFieldChange.get('department')
  if (lastDept?.kind === 'manual' && fixtureState.deptValue !== lastDept.value) {
    return {
      ok: false,
      reason: `final fixture department value '${fixtureState.deptValue}' did not preserve latest manual edit '${lastDept.value}'`,
    }
  }
  const lastContact = lastFieldChange.get('contact')
  if (lastContact?.kind === 'manual' && fixtureState.contactValue !== lastContact.value) {
    return {
      ok: false,
      reason: `final fixture contact value '${fixtureState.contactValue}' did not preserve latest manual edit '${lastContact.value}'`,
    }
  }
  const manualByKey = new Map<string, Extract<FixtureEventRecord, { type: 'manual_user_edit' }>>()
  for (const ev of events) {
    if (ev.type === 'manual_user_edit') {
      manualByKey.set(`${ev.field}:${String(ev.incarnation)}:${String(ev.manualEditVersion)}`, ev)
    }
  }
  const trials: DelayedSetterTrialRecord[] = []
  const matchedKeys = new Set<string>()
  for (const ev of events) {
    if (ev.type !== 'conditional_refused') continue
    if (ev.source !== undefined && ev.source !== 'ax-delayed-cas-set') {
      return {
        ok: false,
        reason: `conditional_refused source '${ev.source}' did not originate from delayed CAS setter (ax-delayed-cas-set)`,
      }
    }
    if (ev.delayedMs !== undefined && ev.delayedMs !== expectedDelayedAxMs) {
      return {
        ok: false,
        reason: `conditional_refused delayedMs (${String(ev.delayedMs)}) did not match expected delayedAxMs (${String(expectedDelayedAxMs)})`,
      }
    }
    const mKey = `${ev.field}:${String(ev.incarnation)}:${String(ev.manualEditVersion)}`
    const manual = manualByKey.get(mKey)
    if (manual === undefined || BigInt(ev.monotonicNs) < BigInt(manual.monotonicNs) || ev.finalValue !== manual.finalValue) {
      return {
        ok: false,
        reason: `conditional_refused for '${mKey}' did not match manual_user_edit version, timestamp, or preserved finalValue`,
      }
    }
    if (!matchedKeys.has(mKey)) {
      matchedKeys.add(mKey)
      trials.push({
        runId: run.runId,
        sessionId: run.sessionId,
        fixturePid: ev.pid,
        field: ev.field,
        incarnation: ev.incarnation,
        manualEditVersion: ev.manualEditVersion,
        manualEditMonotonicNs: manual.monotonicNs,
        refusalMonotonicNs: ev.monotonicNs,
        refusalSource: 'conditional_refused',
        manualFinalValue: manual.finalValue,
        observedFinalValue: ev.finalValue,
      })
    }
  }
  return { ok: true, trials }
}

/**
 * Real invoking consumer of {@link DesktopAssistService.launchTask} strictly pinned to the
 * isolated, signed disposable two-window qualification fixture (`dev.octopus.assist.two-window-fixture`).
 * Enforces one absolute monotonic budget across probes, fixture spawn, launch, handshake, and result,
 * separately bounds Host stop and fixture reap, refuses exited or restarted fixture processes, and
 * converts every lifecycle error into a named {@link QualificationScenarioResult}.
 */
export class DesktopAssistQualificationController {
  /** In-memory build-bound accumulator tracking scenario verdicts, TCC permutations, and delayed-setter trials. */
  readonly accumulator: QualificationSessionAccumulator
  private readonly pendingCleanups = new Set<Promise<void>>()
  private readonly fixtureSigningTeam: string
  private readonly fixtureReapGraceMs: number
  private readonly runTimeoutMs: number
  private readonly teardownTimeoutMs: number
  private readonly locale: 'en' | 'zh'

  constructor(private readonly opts: QualificationControllerOptions) {
    this.accumulator = opts.accumulator ?? createQualificationSessionAccumulator(opts.buildIdentity)
    this.fixtureSigningTeam = opts.fixtureSigningTeam ?? 'adhoc'
    this.fixtureReapGraceMs = opts.fixtureReapGraceMs ?? 1500
    this.runTimeoutMs = opts.runTimeoutMs ?? 120_000
    this.teardownTimeoutMs = opts.teardownTimeoutMs ?? 5_000
    this.locale = opts.locale ?? 'zh'
  }

  /**
   * Wait for any late-arriving fixture reap or Host stop cleanup scheduled after a timeout or abort.
   * @returns resolves when all tracked background teardown promises settle.
   */
  async awaitPendingCleanups(): Promise<void> {
    await Promise.allSettled([...this.pendingCleanups])
  }

  private trackLateCleanup(promise: Promise<unknown>): void {
    const tracked = promise.then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      this.pendingCleanups.delete(tracked)
    })
    this.pendingCleanups.add(tracked)
  }

  private async spawnOwnedFixtureBounded(
    delayedAxMs: number,
    budgetMs: number,
    signal?: AbortSignal,
  ): Promise<OwnedDisposableFixtureHandle> {
    const spawnPromise = this.opts.ops.spawnDisposableFixture({
      delayedAxMs,
      ...(signal === undefined ? {} : { signal }),
      readyTimeoutMs: budgetMs,
    })
    try {
      return await raceWithBudgetAndSignal(spawnPromise, budgetMs, 'spawnDisposableFixture', signal)
    } catch (spawnErr: unknown) {
      this.trackLateCleanup(
        spawnPromise.then(
          lateFixture => raceWithBudgetAndSignal(
            lateFixture.terminateAndJoin(this.fixtureReapGraceMs),
            this.teardownTimeoutMs,
            'late fixture reap',
          ),
          () => undefined,
        ),
      )
      throw spawnErr
    }
  }

  private async launchTaskBounded(
    request: Parameters<QualificationHostService['launchTask']>[0],
    budgetMs: number,
    label: string,
    signal?: AbortSignal,
  ): Promise<DesktopAssistLaunchOutcome> {
    const launchPromise = this.opts.service.launchTask(request)
    try {
      return await raceWithBudgetAndSignal(launchPromise, budgetMs, label, signal)
    } catch (launchErr: unknown) {
      this.trackLateCleanup(
        launchPromise.then(
          late => (late.ok ? raceWithBudgetAndSignal(late.stop(), this.teardownTimeoutMs, `late ${label} stop`) : undefined),
          () => undefined,
        ),
      )
      throw launchErr
    }
  }

  private async executePinnedHostSession(
    input: {
      readonly mode: 'guide' | 'edit'
      readonly taskText: string
      readonly allowedDocuments: readonly string[]
      readonly fixture: OwnedDisposableFixtureHandle
      readonly initialStartTime: string
      readonly deadlineNs: bigint
      readonly signal?: AbortSignal | undefined
      readonly afterHandshake?: (ctx: {
        readonly runId: string
        readonly sessionId: string
        readonly fixturePid: number
        readonly helperPid: number
      }) => Promise<void>
    },
  ): Promise<
    | {
      readonly ok: true
      readonly run: QualificationRunObservation
      readonly liveProbe: DisposableFixtureProcessProbe
      readonly telemetry: DecodedSessionTelemetry
    }
    | { readonly ok: false; readonly status: 'failed' | 'skipped'; readonly detail: string }
  > {
    const remainingMs = (label: string): number =>
      computeRemainingBudgetMs(input.deadlineNs, this.opts.ops.nowMonotonicNs, label, input.signal)

    let liveProbe: DisposableFixtureProcessProbe
    try {
      liveProbe = input.fixture.revalidateProbe !== undefined
        ? await raceWithBudgetAndSignal(
          input.fixture.revalidateProbe(),
          remainingMs('fixture revalidateProbe'),
          'fixture revalidateProbe',
          input.signal,
        )
        : input.fixture.probe
    } catch (err: unknown) {
      return { ok: false, status: 'failed', detail: formatErr(err) }
    }

    if (input.fixture.pid !== liveProbe.pid) {
      return {
        ok: false,
        status: 'failed',
        detail: `disposable fixture handle PID (${String(input.fixture.pid)}) disagrees with revalidated probe PID (${String(liveProbe.pid)})`,
      }
    }
    if (input.initialStartTime.trim() !== '' && liveProbe.startTime !== input.initialStartTime) {
      return {
        ok: false,
        status: 'failed',
        detail: `disposable fixture birth startTime changed from '${input.initialStartTime}' to '${liveProbe.startTime}' (PID reuse or restart)`,
      }
    }
    const procCheck = verifyDisposableFixtureProcess(liveProbe, this.fixtureSigningTeam)
    if (!procCheck.ok) {
      return { ok: false, status: 'failed', detail: procCheck.reason }
    }

    const hostEvents: DesktopAssistHostEvent[] = []
    const runStartMonotonicNs = readClockBigInt(this.opts.ops.nowMonotonicNs)
    const controlTracker = createBoundRunControlTracker(runStartMonotonicNs)

    let launchBudgetMs: number
    try {
      launchBudgetMs = remainingMs('DesktopAssistService.launchTask')
    } catch (budgetErr: unknown) {
      return { ok: false, status: 'failed', detail: formatErr(budgetErr) }
    }

    let launchOutcome: DesktopAssistLaunchOutcome
    try {
      launchOutcome = await this.launchTaskBounded(
        {
          mode: input.mode,
          taskText: input.taskText,
          targetPid: liveProbe.pid,
          targetBundleId: QUALIFICATION_FIXTURE_BUNDLE_ID,
          targetSigningTeam: this.fixtureSigningTeam,
          targetVersion: QUALIFICATION_FIXTURE_VERSION,
          appDisplayName: QUALIFICATION_FIXTURE_APP_NAME,
          allowedDocuments: input.allowedDocuments,
          preferTextOnly: true,
          locale: this.locale,
          signingMode: this.opts.buildIdentity.signingMode,
          ...(this.opts.buildIdentity.teamId === undefined ? {} : { expectedTeamId: this.opts.buildIdentity.teamId }),
          onEvent: (event) => {
            hostEvents.push(event)
            controlTracker.record(event, readClockBigInt(this.opts.ops.nowMonotonicNs))
          },
        },
        launchBudgetMs,
        'DesktopAssistService.launchTask',
        input.signal,
      )
    } catch (launchWaitErr: unknown) {
      return { ok: false, status: 'failed', detail: formatErr(launchWaitErr) }
    }

    if (!launchOutcome.ok) {
      const preconditionRefusals = new Set([
        'POLICY_DISABLED',
        'CARRIER_ANCESTRY_UNVERIFIED',
        'CARRIER_SHELL_LIVENESS_UNAVAILABLE',
        'UNSUPPORTED_PLATFORM',
      ])
      return {
        ok: false,
        status: preconditionRefusals.has(launchOutcome.code) ? 'skipped' : 'failed',
        detail: `DesktopAssistService.launchTask refused (${launchOutcome.code}): ${launchOutcome.reason}`,
      }
    }

    let barTransitions: readonly NativeBarTransitionObservation[] | undefined
    let focusChecksPerformed = 0
    let focusStolenToFixture = false
    let focusCheckFailedReason: string | undefined
    const independentForegroundPids: number[] = []
    let handshakeOk = false
    let sessionId = ''
    let sessionIdMismatch = false
    let workerOutcome = 'incomplete'
    let verifiedEdits = 0
    let teardownConfirmed = false
    let teardownError: string | undefined
    let waitError: string | undefined

    const recordFocusCheck = async (): Promise<void> => {
      if (this.opts.ops.checkFocusStolenToFixture === undefined) return
      const check = await raceWithBudgetAndSignal(
        this.opts.ops.checkFocusStolenToFixture(liveProbe.pid),
        remainingMs('checkFocusStolenToFixture'),
        'checkFocusStolenToFixture',
        input.signal,
      )
      if (!check.ok) {
        focusCheckFailedReason ??= check.reason
        return
      }
      focusChecksPerformed += 1
      if (check.focusStolen) {
        focusStolenToFixture = true
      } else {
        independentForegroundPids.push(check.frontmostPid)
      }
    }

    try {
      const policyHandshakeCapMs = this.opts.service.policy.confirmationTimeoutMs
        + this.opts.service.policy.helperHandshakeTimeoutMs
      const handshake = await raceWithBudgetAndSignal(
        launchOutcome.handshakeReady,
        Math.min(remainingMs('handshakeReady'), policyHandshakeCapMs),
        'handshakeReady',
        input.signal,
      )
      handshakeOk = handshake.ok
      sessionId = handshake.sessionId ?? ''

      if (handshakeOk) {
        await recordFocusCheck()
        if (input.afterHandshake !== undefined) {
          await input.afterHandshake({
            runId: launchOutcome.runId,
            sessionId,
            fixturePid: liveProbe.pid,
            helperPid: launchOutcome.helperPid,
          })
        }
      }

      const terminal = await raceWithBudgetAndSignal(
        launchOutcome.result,
        remainingMs('worker_result'),
        'worker_result',
        input.signal,
      )
      controlTracker.markTerminal(readClockBigInt(this.opts.ops.nowMonotonicNs))

      if (terminal !== undefined) {
        if (terminal.sessionId !== undefined && terminal.sessionId.length > 0) {
          if (sessionId.length > 0 && terminal.sessionId !== sessionId) {
            sessionIdMismatch = true
          } else {
            sessionId = terminal.sessionId
          }
        }
        workerOutcome = terminal.outcome
        verifiedEdits = terminal.verifiedEdits
      }

      if (handshakeOk) {
        await recordFocusCheck()
        if (this.opts.ops.collectBarTransitions !== undefined) {
          barTransitions = await raceWithBudgetAndSignal(
            this.opts.ops.collectBarTransitions({
              runId: launchOutcome.runId,
              sessionId,
              helperPid: launchOutcome.helperPid,
            }),
            remainingMs('collectBarTransitions'),
            'collectBarTransitions',
            input.signal,
          )
        }
      }
    } catch (err: unknown) {
      waitError = formatErr(err)
    } finally {
      controlTracker.markTerminal(readClockBigInt(this.opts.ops.nowMonotonicNs))
      try {
        const td = await raceWithBudgetAndSignal(
          launchOutcome.stop(),
          this.teardownTimeoutMs,
          'launchOutcome.stop',
        )
        teardownConfirmed = td.confirmed
      } catch (stopErr: unknown) {
        teardownConfirmed = false
        teardownError = formatErr(stopErr)
      }
    }

    if (waitError !== undefined) {
      return { ok: false, status: 'failed', detail: waitError }
    }
    if (teardownError !== undefined) {
      return { ok: false, status: 'failed', detail: `unconfirmed Host teardown: ${teardownError}` }
    }
    if (sessionIdMismatch) {
      return {
        ok: false,
        status: 'failed',
        detail: 'terminal worker_result sessionId disagreed with handshakeReady sessionId',
      }
    }

    const runEndMonotonicNs = readClockBigInt(this.opts.ops.nowMonotonicNs)
    const controlSummary = controlTracker.finalize({
      runId: launchOutcome.runId,
      sessionId,
      helperPid: launchOutcome.helperPid,
      runEndMonotonicNs,
    })
    if (controlSummary.anomalyReason !== undefined) {
      return { ok: false, status: 'failed', detail: controlSummary.anomalyReason }
    }
    if (handshakeOk && !controlSummary.nativeStartConfirmed) {
      return {
        ok: false,
        status: 'failed',
        detail: 'missing validated native_start_confirmed Host event for this run (Primary native/control event producer required)',
      }
    }
    const effectiveTransitions = controlSummary.transitions.length > 0
      ? controlSummary.transitions
      : barTransitions

    let coldHistoryConfirmed = false
    let sessionLog: ParsedWorkerSessionLog | undefined
    try {
      if (sessionId.length > 0) {
        const overview = await raceWithBudgetAndSignal(
          this.opts.service.readColdHistoryOverview({ hasAssistSessionTraces: true }),
          remainingMs('readColdHistoryOverview'),
          'readColdHistoryOverview',
          input.signal,
        )
        if (overview.status === 'ok') {
          coldHistoryConfirmed = overview.tasks.some(
            t => t.sessionId === sessionId && t.teardownConfirmed,
          )
        }
        const rawSession = await raceWithBudgetAndSignal(
          this.opts.ops.readSessionJsonl(sessionId),
          remainingMs('readSessionJsonl'),
          'readSessionJsonl',
          input.signal,
        )
        if (rawSession !== undefined) {
          sessionLog = parseWorkerSessionJsonl(rawSession, sessionId)
        }
      }
    } catch (postErr: unknown) {
      return { ok: false, status: 'failed', detail: formatErr(postErr) }
    }

    const runObservation: QualificationRunObservation = {
      runId: launchOutcome.runId,
      sessionId,
      supervisorPid: launchOutcome.supervisorPid,
      helperPid: launchOutcome.helperPid,
      helperPgid: launchOutcome.helperPgid,
      runStartMonotonicNs: runStartMonotonicNs.toString(),
      runEndMonotonicNs: runEndMonotonicNs.toString(),
      handshakeOk,
      nativeStartConfirmed: controlSummary.nativeStartConfirmed,
      workerOutcome,
      verifiedEdits,
      hostEvents,
      ...(controlTracker.guidanceTimestampsNs.length > 0
        ? { guidanceTimestampsNs: [...controlTracker.guidanceTimestampsNs] }
        : {}),
      teardownConfirmed,
      coldHistoryConfirmed,
      focusChecksPerformed,
      focusStolenToFixture,
      ...(focusCheckFailedReason === undefined ? {} : { focusCheckFailedReason }),
      ...(independentForegroundPids.length > 0 ? { independentForegroundPids } : {}),
      ...(sessionLog === undefined ? {} : { sessionLog }),
      ...(effectiveTransitions === undefined ? {} : { barTransitions: effectiveTransitions }),
    }

    return { ok: true, run: runObservation, liveProbe, telemetry: controlSummary.telemetry }
  }

  private async runProductionTccPermutation(input: {
    readonly permissions: QualificationPermissionProbe
    readonly displays: readonly QualificationDisplayInfo[]
    readonly deadlineNs: bigint
    readonly signal?: AbortSignal | undefined
  }): Promise<QualificationScenarioResult> {
    const scenarioId: QualificationScenarioId = 'line266-tcc-permission-permutations-and-revocation'
    const remainingMs = (label: string): number =>
      computeRemainingBudgetMs(input.deadlineNs, this.opts.ops.nowMonotonicNs, label, input.signal)
    if (!this.opts.operatorInteractive) {
      return evaluateQualificationEvidence(scenarioId, {
        build: this.opts.buildIdentity,
        permissions: input.permissions,
        displays: input.displays,
        operatorInteractive: false,
      })
    }
    const readiness = this.opts.service.inspectCarrierReadiness(
      this.opts.buildIdentity.signingMode,
      this.opts.buildIdentity.teamId,
    )
    if (
      !readiness.platformSupported
      || !readiness.sealedBundleDetected
      || !readiness.carrierAncestryVerified
      || !readiness.shellLivenessChannelAttached
    ) {
      const blockers = readiness.blockers.join('; ')
      return {
        id: scenarioId,
        required: true,
        status: 'skipped',
        detail: `carrier readiness unmet for TCC permutation observation (${blockers})`,
      }
    }

    let fixture: OwnedDisposableFixtureHandle
    try {
      const spawnBudgetMs = remainingMs('spawnDisposableFixture')
      fixture = await this.spawnOwnedFixtureBounded(0, spawnBudgetMs, input.signal)
    } catch (spawnErr: unknown) {
      return { id: scenarioId, required: true, status: 'failed', detail: formatErr(spawnErr) }
    }

    const initialStartTime = fixture.probe.initialStartTime ?? fixture.probe.startTime
    const probedAtMonotonicNs = readClockBigInt(this.opts.ops.nowMonotonicNs).toString()
    const perms = input.permissions
    const guideSpec = QUALIFICATION_SCENARIO_SPECS['line266-human-origin-guide-next-and-takeover-resume']
    const editSpec = QUALIFICATION_SCENARIO_SPECS['line266-human-origin-native-start-and-two-window-edit']
    let verdict: QualificationScenarioResult = {
      id: scenarioId,
      required: true,
      status: 'failed',
      detail: 'TCC permutation collector did not complete',
    }
    let fixtureReapConfirmed = true
    let fixtureReapReason = ''

    const NON_PERMISSION_REFUSAL_CODES = new Set<string>([
      'TASK_ALREADY_ACTIVE',
      'SHARED_DESKTOP_LEASE_HELD',
      'CARRIER_ANCESTRY_UNVERIFIED',
      'CARRIER_SHELL_LIVENESS_UNAVAILABLE',
      'POLICY_DISABLED',
      'UNSUPPORTED_PLATFORM',
      'TARGET_NOT_ELIGIBLE',
      'INVALID_REQUEST',
      'ROUTE_UNAVAILABLE',
    ])

    const tryBlockedLaunch = async (
      mode: 'guide' | 'edit',
    ): Promise<
      | { readonly kind: 'permission-blocked' }
      | { readonly kind: 'unexpected-allow' }
      | { readonly kind: 'unrelated-refusal'; readonly code: string; readonly reason: string }
    > => {
      const targetSpec = mode === 'edit' ? editSpec : guideSpec
      const launchBudgetMs = remainingMs(`TCC ${mode} block check`)
      const launchRes = await this.launchTaskBounded(
        {
          mode,
          taskText: targetSpec.taskText,
          targetPid: fixture.pid,
          targetBundleId: QUALIFICATION_FIXTURE_BUNDLE_ID,
          targetSigningTeam: this.fixtureSigningTeam,
          targetVersion: QUALIFICATION_FIXTURE_VERSION,
          appDisplayName: QUALIFICATION_FIXTURE_APP_NAME,
          allowedDocuments: targetSpec.allowedDocuments,
          preferTextOnly: true,
          locale: this.locale,
          signingMode: this.opts.buildIdentity.signingMode,
          ...(this.opts.buildIdentity.teamId === undefined ? {} : { expectedTeamId: this.opts.buildIdentity.teamId }),
        },
        launchBudgetMs,
        `TCC ${mode} block check`,
        input.signal,
      )
      if (launchRes.ok) {
        await raceWithBudgetAndSignal(launchRes.stop(), this.teardownTimeoutMs, `stop unexpected TCC ${mode} launch`)
        return { kind: 'unexpected-allow' }
      }
      if (
        NON_PERMISSION_REFUSAL_CODES.has(launchRes.code)
        || !/(?:permission|accessibility|input.?monitoring|tcc|ax.?denied|observer.?disabled)/iu.test(`${launchRes.code} ${launchRes.reason}`)
      ) {
        return { kind: 'unrelated-refusal', code: launchRes.code, reason: launchRes.reason }
      }
      return { kind: 'permission-blocked' }
    }

    const verifyTccSessionConfirmed = (
      run: QualificationRunObservation,
      requireCompletedObserve: boolean,
    ): string | undefined => {
      const coreCheck = validateCoreRunCorrelation(run)
      if (!coreCheck.ok) return coreCheck.reason
      const log = run.sessionLog
      if (log === undefined || !log.validHeader || log.sessionId !== run.sessionId) {
        return 'missing or invalid worker session JSONL for TCC permutation run'
      }
      if (
        Boolean(log.failedToolResultCount)
        || Boolean(log.duplicateToolResultCount)
        || Boolean(log.unmatchedToolResultCount)
        || Boolean(log.unresolvedToolCallCount)
      ) {
        return 'worker session JSONL recorded invalid/incomplete tool results during TCC permutation run'
      }
      if (requireCompletedObserve) {
        if (Boolean(log.abortedToolResultCount)) {
          return 'worker session JSONL recorded aborted tool results during TCC Guide run'
        }
        if (log.completedToolNames?.includes('observe_app') !== true) {
          return 'worker session JSONL missing completed observe_app result during TCC Guide run'
        }
      }
      return undefined
    }

    let pendingTccObservation: TccPermutationObservation | undefined
    try {
      const liveProbe = fixture.revalidateProbe !== undefined
        ? await raceWithBudgetAndSignal(
          fixture.revalidateProbe(),
          remainingMs('TCC fixture revalidateProbe'),
          'TCC fixture revalidateProbe',
          input.signal,
        )
        : fixture.probe
      const fixtureCheck = fixture.pid !== liveProbe.pid
        ? { ok: false as const, reason: `TCC fixture handle PID (${String(fixture.pid)}) disagreed with probe PID (${String(liveProbe.pid)})` }
        : initialStartTime.trim() !== '' && liveProbe.startTime !== initialStartTime
          ? { ok: false as const, reason: `TCC fixture birth startTime changed from '${initialStartTime}' to '${liveProbe.startTime}'` }
          : verifyDisposableFixtureProcess(liveProbe, this.fixtureSigningTeam)

      let observation: TccPermutationObservation | undefined
      const teamField = this.opts.buildIdentity.teamId === undefined ? {} : { teamId: this.opts.buildIdentity.teamId }
      if (!fixtureCheck.ok) {
        verdict = { id: scenarioId, required: true, status: 'failed', detail: fixtureCheck.reason }
      } else if (!perms.accessibility) {
        const guideBlock = await tryBlockedLaunch('guide')
        if (guideBlock.kind === 'unrelated-refusal') {
          verdict = {
            id: scenarioId,
            required: true,
            status: 'failed',
            detail: `TCC ax-denied guide check hit unrelated refusal (${guideBlock.code}: ${guideBlock.reason}), not an Accessibility permission block`,
          }
        } else {
          const editBlock = await tryBlockedLaunch('edit')
          if (editBlock.kind === 'unrelated-refusal') {
            verdict = {
              id: scenarioId,
              required: true,
              status: 'failed',
              detail: `TCC ax-denied edit check hit unrelated refusal (${editBlock.code}: ${editBlock.reason}), not an Accessibility permission block`,
            }
          } else {
            observation = {
              permutation: 'ax-denied',
              runId: `tcc_ax_denied_${probedAtMonotonicNs}`,
              fixturePid: fixture.pid,
              fixtureStartTime: initialStartTime,
              fixtureBundleId: liveProbe.bundleId,
              probedAtMonotonicNs,
              probeOk: true,
              helperCdHash: this.opts.buildIdentity.helperCdHash,
              appVersion: this.opts.buildIdentity.appVersion,
              signingMode: this.opts.buildIdentity.signingMode,
              ...teamField,
              permissions: perms,
              guideObserved: guideBlock.kind === 'unexpected-allow',
              editBlocked: editBlock.kind === 'permission-blocked',
              maskedCropEmitted: false,
              titlesSuppressedObserved: false,
              observerDisabledObserved: true,
              observerDegradedOrStopped: true,
              hostTccMutated: false,
            }
          }
        }
      } else if (!perms.screenRecording) {
        const guideAttempt = await this.executePinnedHostSession({
          mode: 'guide',
          taskText: guideSpec.taskText,
          allowedDocuments: guideSpec.allowedDocuments,
          fixture,
          initialStartTime,
          deadlineNs: input.deadlineNs,
          signal: input.signal,
        })
        if (!guideAttempt.ok) {
          verdict = { id: scenarioId, required: true, status: guideAttempt.status, detail: guideAttempt.detail }
        } else {
          const confirmErr = verifyTccSessionConfirmed(guideAttempt.run, true)
          if (confirmErr !== undefined) {
            verdict = { id: scenarioId, required: true, status: 'failed', detail: confirmErr }
          } else if (guideAttempt.telemetry.observationSanitized === undefined) {
            verdict = {
              id: scenarioId,
              required: true,
              status: 'skipped',
              detail: 'Screen Recording is denied, but Primary Host did not emit bound observation_sanitized telemetry to verify title suppression and zero masked crops',
            }
          } else {
            const san = guideAttempt.telemetry.observationSanitized
            observation = {
              permutation: 'sr-denied-suppressed-titles',
              runId: guideAttempt.run.runId,
              fixturePid: fixture.pid,
              fixtureStartTime: initialStartTime,
              fixtureBundleId: guideAttempt.liveProbe.bundleId,
              probedAtMonotonicNs,
              probeOk: true,
              helperCdHash: this.opts.buildIdentity.helperCdHash,
              appVersion: this.opts.buildIdentity.appVersion,
              signingMode: this.opts.buildIdentity.signingMode,
              ...teamField,
              permissions: perms,
              guideObserved: guideAttempt.run.workerOutcome === 'completed',
              editBlocked: !perms.inputMonitoring,
              maskedCropEmitted: san.maskedCropEmitted,
              titlesSuppressedObserved: san.titlesSuppressed,
              ambiguousTitleRefusalObserved: san.ambiguousTitleRefusal,
              observerDisabledObserved: !perms.inputMonitoring,
              observerDegradedOrStopped: !perms.inputMonitoring,
              hostTccMutated: false,
            }
          }
        }
      } else if (!perms.inputMonitoring) {
        const guideAttempt = await this.executePinnedHostSession({
          mode: 'guide',
          taskText: guideSpec.taskText,
          allowedDocuments: guideSpec.allowedDocuments,
          fixture,
          initialStartTime,
          deadlineNs: input.deadlineNs,
          signal: input.signal,
        })
        if (!guideAttempt.ok) {
          verdict = { id: scenarioId, required: true, status: guideAttempt.status, detail: guideAttempt.detail }
        } else {
          const confirmErr = verifyTccSessionConfirmed(guideAttempt.run, true)
          if (confirmErr !== undefined) {
            verdict = { id: scenarioId, required: true, status: 'failed', detail: confirmErr }
          } else {
            const editBlock = await tryBlockedLaunch('edit')
            if (editBlock.kind === 'unrelated-refusal') {
              verdict = {
                id: scenarioId,
                required: true,
                status: 'failed',
                detail: `TCC im-denied edit check hit unrelated refusal (${editBlock.code}: ${editBlock.reason}), not an Input Monitoring permission block`,
              }
            } else if (guideAttempt.telemetry.observerStatus === undefined) {
              verdict = {
                id: scenarioId,
                required: true,
                status: 'skipped',
                detail: 'Input Monitoring is denied, but Primary Host did not emit bound observer_status telemetry to verify disabled observer state',
              }
            } else {
              const obsStatus = guideAttempt.telemetry.observerStatus
              observation = {
                permutation: 'im-denied-guide-allowed-edit-blocked',
                runId: guideAttempt.run.runId,
                fixturePid: fixture.pid,
                fixtureStartTime: initialStartTime,
                fixtureBundleId: guideAttempt.liveProbe.bundleId,
                probedAtMonotonicNs,
                probeOk: true,
                helperCdHash: this.opts.buildIdentity.helperCdHash,
                appVersion: this.opts.buildIdentity.appVersion,
                signingMode: this.opts.buildIdentity.signingMode,
                ...teamField,
                permissions: perms,
                guideObserved: guideAttempt.run.workerOutcome === 'completed',
                editBlocked: editBlock.kind === 'permission-blocked' && obsStatus.editBlocked,
                maskedCropEmitted: false,
                titlesSuppressedObserved: false,
                observerDisabledObserved: obsStatus.observerDisabled,
                observerDegradedOrStopped: obsStatus.observerDegradedOrStopped,
                hostTccMutated: false,
              }
            }
          }
        }
      } else {
        const editAttempt = await this.executePinnedHostSession({
          mode: 'edit',
          taskText: editSpec.taskText,
          allowedDocuments: editSpec.allowedDocuments,
          fixture,
          initialStartTime,
          deadlineNs: input.deadlineNs,
          signal: input.signal,
        })
        if (!editAttempt.ok) {
          verdict = { id: scenarioId, required: true, status: editAttempt.status, detail: editAttempt.detail }
        } else {
          const confirmErr = verifyTccSessionConfirmed(editAttempt.run, false)
          if (confirmErr !== undefined) {
            verdict = { id: scenarioId, required: true, status: 'failed', detail: confirmErr }
          } else {
            const permsAfter = await raceWithBudgetAndSignal(
              this.opts.ops.probePermissions(),
              remainingMs('post-run probePermissions'),
              'post-run probePermissions',
              input.signal,
            )
            if (permsAfter.ok === false) {
              verdict = {
                id: scenarioId,
                required: true,
                status: 'failed',
                detail: `post-run permission probe failed: ${permsAfter.reason ?? 'unknown probe error'}`,
              }
            } else if (permsAfter.inputMonitoring) {
              verdict = {
                id: scenarioId,
                required: true,
                status: 'skipped',
                detail: 'Input Monitoring remained granted after active run; manually revoke Input Monitoring in macOS System Settings -> Privacy & Security -> Input Monitoring while the run is active, then re-run',
              }
            } else if (editAttempt.telemetry.observerStatus === undefined) {
              verdict = {
                id: scenarioId,
                required: true,
                status: 'skipped',
                detail: 'Input Monitoring was revoked after active run, but Primary Host did not emit bound observer_status telemetry to verify mid-task observer degradation and edit blocking',
              }
            } else {
              const obsStatus = editAttempt.telemetry.observerStatus
              const observedBeforeRevoke = editAttempt.run.sessionLog?.completedToolNames?.includes('observe_app') === true
              observation = {
                permutation: 'im-revoked-mid-task',
                runId: editAttempt.run.runId,
                fixturePid: fixture.pid,
                fixtureStartTime: initialStartTime,
                fixtureBundleId: editAttempt.liveProbe.bundleId,
                probedAtMonotonicNs,
                probeOk: true,
                helperCdHash: this.opts.buildIdentity.helperCdHash,
                appVersion: this.opts.buildIdentity.appVersion,
                signingMode: this.opts.buildIdentity.signingMode,
                ...teamField,
                permissionsBefore: perms,
                permissions: permsAfter,
                guideObserved: observedBeforeRevoke,
                editBlocked: obsStatus.editBlocked,
                maskedCropEmitted: false,
                titlesSuppressedObserved: false,
                observerDisabledObserved: obsStatus.observerDisabled,
                observerDegradedOrStopped: obsStatus.observerDegradedOrStopped,
                hostTccMutated: false,
              }
            }
          }
        }
      }

      if (observation !== undefined) {
        const preview = evaluateQualificationEvidence(scenarioId, {
          build: this.opts.buildIdentity,
          permissions: observation.permissions,
          displays: input.displays,
          operatorInteractive: true,
          tccPermutations: [
            ...this.accumulator.getTccObservations().filter(o => o.permutation !== observation.permutation),
            observation,
          ],
        })
        if (preview.status === 'failed') {
          verdict = preview
        } else {
          pendingTccObservation = observation
          verdict = preview
        }
      }
    } catch (tccRunErr: unknown) {
      verdict = { id: scenarioId, required: true, status: 'failed', detail: formatErr(tccRunErr) }
    } finally {
      try {
        const reapRes = await raceWithBudgetAndSignal(
          fixture.terminateAndJoin(this.fixtureReapGraceMs),
          this.teardownTimeoutMs,
          'fixture.terminateAndJoin',
        )
        if (reapRes !== undefined && !reapRes.reaped) {
          fixtureReapConfirmed = false
          fixtureReapReason = reapRes.reason ?? 'owned disposable fixture did not exit within teardown bound'
        }
      } catch (reapErr: unknown) {
        fixtureReapConfirmed = false
        fixtureReapReason = formatErr(reapErr)
      }
    }

    if (!fixtureReapConfirmed) {
      return {
        id: scenarioId,
        required: true,
        status: 'failed',
        detail: `unconfirmed disposable fixture teardown: ${fixtureReapReason} (prior=${verdict.status}: ${verdict.detail})`,
      }
    }
    if (pendingTccObservation !== undefined) {
      const recorded = this.accumulator.recordTccObservation(pendingTccObservation)
      if (!recorded.ok) {
        return { id: scenarioId, required: true, status: 'failed', detail: recorded.reason }
      }
      return evaluateQualificationEvidence(scenarioId, {
        build: this.opts.buildIdentity,
        permissions: pendingTccObservation.permissions,
        displays: input.displays,
        operatorInteractive: true,
        tccPermutations: this.accumulator.getTccObservations(),
      })
    }
    return verdict
  }

  /**
   * Execute one pinned line-266 operator qualification scenario through the seeded Host
   * (`DesktopAssistService.launchTask`), run-correlating fixture, supervisor, helper, and
   * cold-history observations before returning a fail-closed {@link QualificationScenarioResult}.
   * @param scenarioId - exact `line266-*` scenario identifier.
   * @param runOptions - optional cancellation signal and monotonic timeout override.
   * @returns structured {@link QualificationScenarioResult}.
   */
  async runScenario(
    scenarioId: QualificationScenarioId,
    runOptions?: { readonly signal?: AbortSignal; readonly runTimeoutMs?: number },
  ): Promise<QualificationScenarioResult> {
    const verdict = await this.runScenarioInternal(scenarioId, runOptions)
    if (buildIdentitiesMatch(this.opts.buildIdentity, this.accumulator.buildIdentity)) {
      this.accumulator.recordResult(verdict, this.opts.buildIdentity)
    }
    return verdict
  }

  private async runScenarioInternal(
    scenarioId: QualificationScenarioId,
    runOptions?: { readonly signal?: AbortSignal; readonly runTimeoutMs?: number },
  ): Promise<QualificationScenarioResult> {
    const signal = runOptions?.signal
    if (signal?.aborted) {
      return {
        id: scenarioId,
        required: true,
        status: 'failed',
        detail: `cancelled before starting ${scenarioId}`,
      }
    }

    const spec = QUALIFICATION_SCENARIO_SPECS[scenarioId]
    const buildErr = validateBuildIdentity(this.opts.buildIdentity)
    if (buildErr !== undefined) {
      return { id: scenarioId, required: true, status: 'failed', detail: buildErr }
    }
    if (!buildIdentitiesMatch(this.opts.buildIdentity, this.accumulator.buildIdentity)) {
      return {
        id: scenarioId,
        required: true,
        status: 'failed',
        detail: 'controller build identity did not match mounted session accumulator build',
      }
    }

    const totalBudgetMs = runOptions?.runTimeoutMs ?? this.runTimeoutMs
    const deadlineNs = readClockBigInt(this.opts.ops.nowMonotonicNs) + BigInt(Math.max(10, totalBudgetMs)) * 1_000_000n
    const remainingMs = (label: string): number =>
      computeRemainingBudgetMs(deadlineNs, this.opts.ops.nowMonotonicNs, label, signal)

    let permissions: QualificationPermissionProbe
    let displays: readonly QualificationDisplayInfo[]
    try {
      const permBudgetMs = remainingMs('probePermissions')
      permissions = await raceWithBudgetAndSignal(
        this.opts.ops.probePermissions(),
        permBudgetMs,
        'probePermissions',
        signal,
      )
      const dispBudgetMs = remainingMs('probeDisplays')
      displays = await raceWithBudgetAndSignal(
        this.opts.ops.probeDisplays(),
        dispBudgetMs,
        'probeDisplays',
        signal,
      )
    } catch (preflightErr: unknown) {
      return {
        id: scenarioId,
        required: true,
        status: 'failed',
        detail: formatErr(preflightErr),
      }
    }

    if (permissions.ok === false) {
      return {
        id: scenarioId,
        required: true,
        status: 'failed',
        detail: `permission probe failed: ${permissions.reason ?? 'unknown helper --probe-permissions failure'}`,
      }
    }

    if (scenarioId === 'line266-tcc-permission-permutations-and-revocation') {
      if (this.opts.ops.collectTccPermutations === undefined) {
        return this.runProductionTccPermutation({ permissions, displays, deadlineNs, signal })
      }
      try {
        const tccPermutations = await raceWithBudgetAndSignal(
          this.opts.ops.collectTccPermutations(),
          remainingMs('collectTccPermutations'),
          'collectTccPermutations',
          signal,
        )
        return evaluateQualificationEvidence(scenarioId, {
          build: this.opts.buildIdentity,
          permissions,
          displays,
          operatorInteractive: this.opts.operatorInteractive,
          tccPermutations,
        })
      } catch (tccErr: unknown) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: formatErr(tccErr),
        }
      }
    }

    if (!this.opts.operatorInteractive) {
      return evaluateQualificationEvidence(scenarioId, {
        build: this.opts.buildIdentity,
        permissions,
        displays,
        operatorInteractive: false,
      })
    }

    const uniqueDisplayIds = new Set(displays.map(d => d.displayId).filter(id => id.trim().length > 0))
    if (
      (spec.requiresAccessibility && !permissions.accessibility)
      || (spec.requiresInputMonitoring && !permissions.inputMonitoring)
      || (spec.requiresDualDisplay && uniqueDisplayIds.size < 2)
    ) {
      return evaluateQualificationEvidence(scenarioId, {
        build: this.opts.buildIdentity,
        permissions,
        displays,
        operatorInteractive: true,
      })
    }

    const readiness = this.opts.service.inspectCarrierReadiness(
      this.opts.buildIdentity.signingMode,
      this.opts.buildIdentity.teamId,
    )
    const modeAllowed = spec.mode === 'edit' ? readiness.canLaunchEdit : readiness.canLaunchGuide
    if (!modeAllowed) {
      const blockerSummary = readiness.blockers.length > 0
        ? readiness.blockers.join('; ')
        : `sealed policy keeps ${spec.mode} mode disabled`
      return {
        id: scenarioId,
        required: true,
        status: 'skipped',
        detail: `carrier or sealed policy readiness unmet (${blockerSummary})`,
      }
    }

    const fixtureSpawnMonotonicNs = readClockBigInt(this.opts.ops.nowMonotonicNs)
    let fixture: OwnedDisposableFixtureHandle
    try {
      const spawnBudgetMs = remainingMs('spawnDisposableFixture')
      fixture = await this.spawnOwnedFixtureBounded(spec.delayedAxMs, spawnBudgetMs, signal)
    } catch (spawnErr: unknown) {
      return {
        id: scenarioId,
        required: true,
        status: 'failed',
        detail: formatErr(spawnErr),
      }
    }

    const initialStartTime = fixture.probe.initialStartTime ?? fixture.probe.startTime
    let scenarioResult: QualificationScenarioResult | undefined
    let startupState: DisposableFixtureStateSnapshot | undefined
    let dualDisplayIsolation: DualDisplayIsolationObservation | undefined
    let tauriShellStall: TauriShellStallObservation | undefined
    let delayedSetterMatrix: DelayedSetterMatrixObservation | undefined
    let pendingDelayedCommit: {
      readonly trials: readonly DelayedSetterTrialRecord[]
      readonly liveProbe: DisposableFixtureProcessProbe
      readonly fixtureEvents: ParsedFixtureEventLog
      readonly fixtureState: DisposableFixtureStateSnapshot
      readonly run: QualificationRunObservation
    } | undefined
    let fixtureReapConfirmed = true
    let fixtureReapReason = ''

    try {
      if (
        scenarioId === 'line266-dual-display-and-two-session-isolation'
        && this.opts.ops.collectDualDisplayObservation === undefined
      ) {
        startupState = await raceWithBudgetAndSignal(
          fixture.readState(),
          remainingMs('dual-display startup readState'),
          'dual-display startup readState',
          signal,
        )
        const startupDisplays = new Set(
          (startupState?.windowDisplays ?? [])
            .filter(w => w.windowTitle.trim().length > 0 && uniqueDisplayIds.has(w.displayId))
            .map(w => w.displayId),
        )
        if (startupDisplays.size < 2) {
          scenarioResult = {
            id: scenarioId,
            required: true,
            status: 'skipped',
            detail: `fixture windows currently span ${String(startupDisplays.size)} verified display(s); move fixture window 2 ('Contact Draft') onto display 2, then re-run`,
          }
        }
      }

      if (scenarioResult === undefined) {
        const primarySession = await this.executePinnedHostSession({
          mode: spec.mode,
          taskText: spec.taskText,
          allowedDocuments: spec.allowedDocuments,
          fixture,
          initialStartTime,
          deadlineNs,
          signal,
          afterHandshake: async ({ runId, sessionId, fixturePid, helperPid }) => {
            if (scenarioId === 'line266-dual-display-and-two-session-isolation') {
              if (this.opts.ops.collectDualDisplayObservation !== undefined) {
                dualDisplayIsolation = await raceWithBudgetAndSignal(
                  this.opts.ops.collectDualDisplayObservation({ runId, sessionId, fixturePid }),
                  remainingMs('collectDualDisplayObservation'),
                  'collectDualDisplayObservation',
                  signal,
                )
              } else {
                const beforeState = await raceWithBudgetAndSignal(
                  fixture.readState(),
                  remainingMs('dual-display pre-refusal readState'),
                  'dual-display pre-refusal readState',
                  signal,
                )
                const scopedHelperCountBeforeRefusal = this.opts.ops.checkProcessAliveCount === undefined
                  ? -1
                  : await raceWithBudgetAndSignal(
                    this.opts.ops.checkProcessAliveCount([helperPid]),
                    remainingMs('pre-refusal checkProcessAliveCount'),
                    'pre-refusal checkProcessAliveCount',
                    signal,
                  )
                const secondBudgetMs = remainingMs('concurrent second launchTask')
                const secondLaunch = await this.launchTaskBounded(
                  {
                    mode: 'edit',
                    taskText: spec.taskText,
                    targetPid: fixturePid,
                    targetBundleId: QUALIFICATION_FIXTURE_BUNDLE_ID,
                    targetSigningTeam: this.fixtureSigningTeam,
                    targetVersion: QUALIFICATION_FIXTURE_VERSION,
                    appDisplayName: QUALIFICATION_FIXTURE_APP_NAME,
                    allowedDocuments: spec.allowedDocuments,
                    preferTextOnly: true,
                    locale: this.locale,
                    signingMode: this.opts.buildIdentity.signingMode,
                    ...(this.opts.buildIdentity.teamId === undefined ? {} : { expectedTeamId: this.opts.buildIdentity.teamId }),
                  },
                  secondBudgetMs,
                  'concurrent second launchTask',
                  signal,
                )
                const refusalMonotonicNs = readClockBigInt(this.opts.ops.nowMonotonicNs).toString()
                let secondSessionRefusalCode: string
                let secondHelperSpawned: boolean
                let scopedHelperCountAfterRefusal: number
                if (secondLaunch.ok) {
                  await raceWithBudgetAndSignal(secondLaunch.stop(), this.teardownTimeoutMs, 'stop unexpected concurrent session')
                  secondSessionRefusalCode = 'UNEXPECTED_ALLOW'
                  secondHelperSpawned = true
                  scopedHelperCountAfterRefusal = 2
                } else {
                  secondSessionRefusalCode = secondLaunch.code
                  secondHelperSpawned = false
                  scopedHelperCountAfterRefusal = this.opts.ops.checkProcessAliveCount === undefined
                    ? -1
                    : await raceWithBudgetAndSignal(
                      this.opts.ops.checkProcessAliveCount([helperPid]),
                      remainingMs('checkProcessAliveCount'),
                      'checkProcessAliveCount',
                      signal,
                    )
                }
                const afterState = await raceWithBudgetAndSignal(
                  fixture.readState(),
                  remainingMs('dual-display post-refusal readState'),
                  'dual-display post-refusal readState',
                  signal,
                )
                const windowIdentityStableConfirmed = startupState?.windowDisplays !== undefined
                  && beforeState?.windowDisplays !== undefined
                  && afterState?.windowDisplays !== undefined
                  && areWindowDisplayBindingsIdentical(startupState.windowDisplays, beforeState.windowDisplays)
                  && areWindowDisplayBindingsIdentical(beforeState.windowDisplays, afterState.windowDisplays)
                const documentsStableConfirmed = startupState !== undefined
                  && beforeState !== undefined
                  && afterState !== undefined
                  && areCanonicalDocumentsEqual(startupState.documents, beforeState.documents)
                  && areCanonicalDocumentsEqual(beforeState.documents, afterState.documents)
                dualDisplayIsolation = {
                  windowDisplayBindings: afterState?.windowDisplays ?? [],
                  secondSessionRefusalCode,
                  secondSessionRefusalMonotonicNs: refusalMonotonicNs,
                  secondHelperSpawned,
                  observedHelperProcessCount: scopedHelperCountAfterRefusal,
                  readsBeforeAndAfterRefusalConfirmed: beforeState !== undefined && afterState !== undefined,
                  windowIdentityStableConfirmed,
                  documentsStableConfirmed,
                  scopedHelperCountBeforeRefusal,
                  scopedHelperCountAfterRefusal,
                }
              }
            }
            if (scenarioId === 'line266-tauri-shell-hang-and-crash-recovery'
              && this.opts.ops.collectTauriShellStall !== undefined) {
              tauriShellStall = await raceWithBudgetAndSignal(
                this.opts.ops.collectTauriShellStall({ runId, sessionId }),
                remainingMs('collectTauriShellStall'),
                'collectTauriShellStall',
                signal,
              )
            }
            if (scenarioId === 'line266-delayed-setter-and-user-interference'
              && this.opts.ops.runDelayedSetterTrials !== undefined) {
              delayedSetterMatrix = await raceWithBudgetAndSignal(
                this.opts.ops.runDelayedSetterTrials({ fixture, delayedAxMs: spec.delayedAxMs }),
                remainingMs('runDelayedSetterTrials'),
                'runDelayedSetterTrials',
                signal,
              )
            }
          },
        })

        if (!primarySession.ok) {
          scenarioResult = {
            id: scenarioId,
            required: true,
            status: primarySession.status,
            detail: primarySession.detail,
          }
        } else {
          let rawFixtureLog = ''
          let fixtureState: DisposableFixtureStateSnapshot | undefined
          try {
            rawFixtureLog = await raceWithBudgetAndSignal(
              fixture.readEventLog(),
              remainingMs('fixture.readEventLog'),
              'fixture.readEventLog',
              signal,
            )
            fixtureState = await raceWithBudgetAndSignal(
              fixture.readState(),
              remainingMs('fixture.readState'),
              'fixture.readState',
              signal,
            )
          } catch (readErr: unknown) {
            scenarioResult = {
              id: scenarioId,
              required: true,
              status: 'failed',
              detail: formatErr(readErr),
            }
          }

          if (scenarioResult === undefined) {
            const fixtureEvents = parseFixtureEventLog(rawFixtureLog, primarySession.liveProbe.pid, {
              fixtureSpawnMonotonicNs,
              runStartMonotonicNs: primarySession.run.runStartMonotonicNs,
              runEndMonotonicNs: primarySession.run.runEndMonotonicNs,
            })

            if (
              scenarioId === 'line266-tauri-shell-hang-and-crash-recovery'
              && tauriShellStall === undefined
            ) {
              const sl = primarySession.telemetry.shellLiveness
              const workerPid = primarySession.telemetry.workerPid
              if (sl.stallDetectedMonotonicNs === undefined) {
                scenarioResult = {
                  id: scenarioId,
                  required: true,
                  status: 'skipped',
                  detail: 'no live bound shell_stall_detected Host telemetry received; stall the isolated signed Tauri test host manually during an active run (and verify Primary emits shell_liveness_telemetry)',
                }
              } else if (workerPid === undefined) {
                scenarioResult = {
                  id: scenarioId,
                  required: true,
                  status: 'skipped',
                  detail: 'bound shell_liveness_telemetry missing verified workerPid; cannot confirm zero surviving worker processes after stall teardown',
                }
              } else if (this.opts.ops.readIndependentReplacementHistory === undefined) {
                scenarioResult = {
                  id: scenarioId,
                  required: true,
                  status: 'skipped',
                  detail: 'no independent replacement Host recovery reader available; same-service cold history cannot certify post-stall replacement SQLite reconciliation',
                }
              } else {
                const survivingHelperOrWorkerCount = this.opts.ops.checkProcessAliveCount === undefined
                  ? 1
                  : await raceWithBudgetAndSignal(
                    this.opts.ops.checkProcessAliveCount([primarySession.run.helperPid, workerPid]),
                    remainingMs('post-stall checkProcessAliveCount'),
                    'post-stall checkProcessAliveCount',
                    signal,
                  )
                const postTeardownCheckedMonotonicNs = readClockBigInt(this.opts.ops.nowMonotonicNs).toString()
                const replacement = await raceWithBudgetAndSignal(
                  this.opts.ops.readIndependentReplacementHistory(primarySession.run.sessionId),
                  remainingMs('readIndependentReplacementHistory'),
                  'readIndependentReplacementHistory',
                  signal,
                )
                tauriShellStall = {
                  tauriBinaryPresent: readiness.sealedBundleDetected,
                  carrierAncestryVerified: readiness.carrierAncestryVerified,
                  shellLivenessChannelAttached: readiness.shellLivenessChannelAttached,
                  foregroundPingOnly: sl.foregroundPingOnly ?? false,
                  pipeRemainedOpenDuringStall: sl.pipeRemainedOpenDuringStall ?? false,
                  downstreamHeartbeatsHealthyBeforeStall: sl.downstreamHeartbeatMonotonicNs !== undefined,
                  ...(sl.downstreamHeartbeatMonotonicNs === undefined
                    ? {}
                    : { downstreamHeartbeatMonotonicNs: sl.downstreamHeartbeatMonotonicNs }),
                  pipeOpenCheckedMonotonicNs: sl.stallDetectedMonotonicNs,
                  stallDetectedMonotonicNs: sl.stallDetectedMonotonicNs,
                  revokedMonotonicNs: sl.revokedMonotonicNs ?? sl.stallDetectedMonotonicNs,
                  terminatedMonotonicNs: sl.terminatedMonotonicNs ?? sl.stallDetectedMonotonicNs,
                  postTeardownCheckedMonotonicNs,
                  survivingHelperOrWorkerCount,
                  survivingTokenHolderCount: sl.survivingTokenHolderCount ?? 1,
                  flockFreeAfterTeardown: sl.flockFreeAfterTeardown ?? false,
                  replacementReconcileConfirmed: replacement.reconciled && (sl.replacementReconcileConfirmed ?? true),
                  replacementDbRowConfirmed: replacement.dbRowConfirmed,
                  replacementDbCheckedMonotonicNs: replacement.checkedAtMonotonicNs,
                  replacementSessionId: replacement.sessionId,
                }
              }
            }

            if (
              scenarioResult === undefined
              && scenarioId === 'line266-dual-display-and-two-session-isolation'
              && dualDisplayIsolation !== undefined
              && startupState !== undefined
              && fixtureState !== undefined
              && !areCanonicalDocumentsEqual(startupState.documents, fixtureState.documents)
            ) {
              dualDisplayIsolation = { ...dualDisplayIsolation, documentsStableConfirmed: false }
            }

            if (
              scenarioResult === undefined
              && scenarioId === 'line266-delayed-setter-and-user-interference'
              && delayedSetterMatrix === undefined
            ) {
              const coreCheck = validateCoreRunCorrelation(primarySession.run)
              if (!coreCheck.ok) {
                scenarioResult = { id: scenarioId, required: true, status: 'failed', detail: coreCheck.reason }
              } else {
                const fixIntegrity = validateFixtureIntegrity({
                  build: this.opts.buildIdentity,
                  permissions,
                  displays,
                  operatorInteractive: true,
                  fixtureProcess: primarySession.liveProbe,
                  expectedFixtureSigningTeam: this.fixtureSigningTeam,
                  fixtureEvents,
                  ...(fixtureState === undefined ? {} : { fixtureState }),
                })
                if (!fixIntegrity.ok) {
                  scenarioResult = { id: scenarioId, required: true, status: 'failed', detail: fixIntegrity.reason }
                } else {
                  const extracted = extractRunDelayedSetterTrials(
                    fixtureEvents.events,
                    primarySession.run,
                    fixIntegrity.fixtureState,
                    spec.delayedAxMs,
                  )
                  if (!extracted.ok) {
                    scenarioResult = { id: scenarioId, required: true, status: 'failed', detail: extracted.reason }
                  } else {
                    pendingDelayedCommit = {
                      trials: extracted.trials,
                      liveProbe: primarySession.liveProbe,
                      fixtureEvents,
                      fixtureState: fixIntegrity.fixtureState,
                      run: primarySession.run,
                    }
                    scenarioResult = {
                      id: scenarioId,
                      required: true,
                      status: 'skipped',
                      detail: 'pending confirmed fixture teardown before committing delayed-setter trials',
                    }
                  }
                }
              }
            }

            let takeoverResumeRun: QualificationRunObservation | undefined
            if (
              scenarioResult === undefined
              && scenarioId === 'line266-human-origin-guide-next-and-takeover-resume'
            ) {
              if (this.opts.ops.collectTakeoverResumeRun !== undefined) {
                try {
                  takeoverResumeRun = await raceWithBudgetAndSignal(
                    this.opts.ops.collectTakeoverResumeRun({ fixture }),
                    remainingMs('collectTakeoverResumeRun'),
                    'collectTakeoverResumeRun',
                    signal,
                  )
                } catch (collectErr: unknown) {
                  scenarioResult = {
                    id: scenarioId,
                    required: true,
                    status: 'failed',
                    detail: formatErr(collectErr),
                  }
                }
              } else if (readiness.canLaunchEdit) {
                const editSpec = QUALIFICATION_SCENARIO_SPECS['line266-human-origin-native-start-and-two-window-edit']
                const editAttempt = await this.executePinnedHostSession({
                  mode: 'edit',
                  taskText: editSpec.taskText,
                  allowedDocuments: editSpec.allowedDocuments,
                  fixture,
                  initialStartTime,
                  deadlineNs,
                  signal,
                })
                if (editAttempt.ok) {
                  takeoverResumeRun = editAttempt.run
                } else {
                  scenarioResult = {
                    id: scenarioId,
                    required: true,
                    status: editAttempt.status,
                    detail: `separate Edit Take over/Resume trial failed: ${editAttempt.detail}`,
                  }
                }
              }
            }

            scenarioResult ??= evaluateQualificationEvidence(scenarioId, {
              build: this.opts.buildIdentity,
              permissions,
              displays,
              operatorInteractive: true,
              fixtureProcess: primarySession.liveProbe,
              expectedFixtureSigningTeam: this.fixtureSigningTeam,
              fixtureEvents,
              ...(fixtureState === undefined ? {} : { fixtureState }),
              run: primarySession.run,
              ...(takeoverResumeRun === undefined ? {} : { takeoverResumeRun }),
              ...(dualDisplayIsolation === undefined ? {} : { dualDisplayIsolation }),
              ...(tauriShellStall === undefined ? {} : { tauriShellStall }),
              ...(delayedSetterMatrix === undefined ? {} : { delayedSetterMatrix }),
            })
          }
        }
      }
    } finally {
      try {
        const reapRes = await raceWithBudgetAndSignal(
          fixture.terminateAndJoin(this.fixtureReapGraceMs),
          this.teardownTimeoutMs,
          'fixture.terminateAndJoin',
        )
        if (reapRes !== undefined && !reapRes.reaped) {
          fixtureReapConfirmed = false
          fixtureReapReason = reapRes.reason ?? 'owned disposable fixture did not exit within teardown bound'
        }
      } catch (reapErr: unknown) {
        fixtureReapConfirmed = false
        fixtureReapReason = formatErr(reapErr)
      }
    }

    if (!fixtureReapConfirmed) {
      return {
        id: scenarioId,
        required: true,
        status: 'failed',
        detail: `unconfirmed disposable fixture teardown: ${fixtureReapReason} (prior=${scenarioResult.status}: ${scenarioResult.detail})`,
      }
    }

    if (pendingDelayedCommit !== undefined) {
      const merge = this.accumulator.recordDelayedSetterTrials(
        pendingDelayedCommit.trials,
        this.opts.buildIdentity,
      )
      if (merge.conflictReason !== undefined) {
        return { id: scenarioId, required: true, status: 'failed', detail: merge.conflictReason }
      }
      const allTrials = this.accumulator.getDelayedSetterTrials()
      if (allTrials.length < MIN_DELAYED_SETTER_TRIALS) {
        return {
          id: scenarioId,
          required: true,
          status: 'skipped',
          detail: `accumulated ${String(allTrials.length)}/${String(MIN_DELAYED_SETTER_TRIALS)} unique delayed-setter interference trials (+${String(merge.added)} this run); re-run with fresh manual typing while delayed writes are in flight`,
        }
      }
      return evaluateQualificationEvidence(scenarioId, {
        build: this.opts.buildIdentity,
        permissions,
        displays,
        operatorInteractive: true,
        fixtureProcess: pendingDelayedCommit.liveProbe,
        expectedFixtureSigningTeam: this.fixtureSigningTeam,
        fixtureEvents: pendingDelayedCommit.fixtureEvents,
        fixtureState: pendingDelayedCommit.fixtureState,
        run: pendingDelayedCommit.run,
        delayedSetterMatrix: {
          delayedAxMs: spec.delayedAxMs,
          executedTrials: allTrials.length,
          preservedManualValuesMatch: true,
          trialRecords: allTrials,
        },
      })
    }

    return scenarioResult
  }

  /**
   * Execute all 6 distinct line-266 operator qualification scenarios in canonical order.
   * @param runOptions - optional cancellation signal and monotonic timeout override.
   * @returns ordered array of 6 {@link QualificationScenarioResult} entries.
   */
  async runAllScenarios(
    runOptions?: { readonly signal?: AbortSignal; readonly runTimeoutMs?: number },
  ): Promise<readonly QualificationScenarioResult[]> {
    const results: QualificationScenarioResult[] = []
    for (const id of QUALIFICATION_SCENARIO_IDS) {
      results.push(await this.runScenario(id, runOptions))
    }
    return results
  }
}

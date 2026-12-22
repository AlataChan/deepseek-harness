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

/** Non-prompting OS permission snapshot returned by `octopus-assist-helper --probe`. */
export interface QualificationPermissionProbe {
  readonly accessibility: boolean
  readonly inputMonitoring: boolean
  readonly screenRecording: boolean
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
  readonly windowDisplays?: readonly WindowDisplayBinding[]
}

/** Parsed fixture JSONL event emitted by `two-window-fixture.swift`. */
export type FixtureEventRecord =
  | {
    readonly type: 'fixture_ready'
    readonly pid: number
    readonly monotonicNs: number
    readonly windows: number
  }
  | {
    readonly type: 'fixture_focus_gained'
    readonly pid: number
    readonly monotonicNs: number
    readonly focusGainedCount: number
  }
  | {
    readonly type: 'field_write'
    readonly pid: number
    readonly monotonicNs: number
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
    readonly monotonicNs: number
    readonly field: string
    readonly finalValue: string
    readonly incarnation: number
    readonly manualEditVersion: number
  }
  | {
    readonly type: 'conditional_refused'
    readonly pid: number
    readonly monotonicNs: number
    readonly field: string
    readonly requestedValue: string
    readonly finalValue: string
    readonly incarnation: number
    readonly manualEditVersion: number
    readonly conditionalRefusedCounter: number
  }
  | {
    readonly type: 'control_replaced'
    readonly pid: number
    readonly monotonicNs: number
    readonly field: string
    readonly incarnation: number
  }
  | {
    readonly type: 'third_window_opened'
    readonly pid: number
    readonly monotonicNs: number
    readonly windowCount: number
  }
  | {
    readonly type: 'secure_field_read_violation'
    readonly pid: number
    readonly monotonicNs: number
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
}

/** Closed union of accepted native control bar actions in operator qualification. */
export type QualificationControlAction = 'next' | 'takeover' | 'resume' | 'stop' | 'observer_pause'

/** Decoded Host-originated native start or control bar transition event. */
export type DecodedQualificationControlHostEvent =
  | {
    readonly type: 'native_start_confirmed'
    readonly monotonicNs: number
    readonly revocationSeq: number
  }
  | {
    readonly type: 'control_event'
    readonly action: QualificationControlAction
    readonly monotonicNs: number
    readonly revocationSeq: number
  }

/** Run-correlated native control bar transition observation (never a raw counter). */
export interface NativeBarTransitionObservation {
  readonly action: QualificationControlAction
  readonly runId: string
  readonly sessionId: string
  readonly helperPid: number
  readonly monotonicNs: number
  readonly revocationSeq: number
}

/** Run-correlated outcome of one `DesktopAssistService.launchTask` execution. */
export interface QualificationRunObservation {
  readonly runId: string
  readonly sessionId: string
  readonly supervisorPid: number
  readonly helperPid: number
  readonly helperPgid: number
  readonly runStartMonotonicNs: number
  readonly runEndMonotonicNs: number
  readonly handshakeOk: boolean
  readonly nativeStartConfirmed: boolean
  readonly workerOutcome: string
  readonly verifiedEdits: number
  readonly hostEvents: readonly DesktopAssistHostEvent[]
  readonly teardownConfirmed: boolean
  readonly coldHistoryConfirmed: boolean
  readonly focusChecksPerformed: number
  readonly focusStolenToFixture: boolean
  readonly sessionLog?: ParsedWorkerSessionLog
  readonly barTransitions?: readonly NativeBarTransitionObservation[]
}

/** One operator-supervised TCC permutation probe observation for scenario 3. */
export interface TccPermutationObservation {
  readonly permutation: TccPermutationId
  readonly runId: string
  readonly fixturePid: number
  readonly probedAtMonotonicNs: number
  readonly probeOk: boolean
  readonly helperCdHash: string
  readonly appVersion: string
  readonly signingMode: AssistSigningVerificationMode
  readonly permissions: QualificationPermissionProbe
  readonly guideObserved: boolean
  readonly editBlocked: boolean
  readonly maskedCropEmitted: boolean
  readonly titlesSuppressedObserved: boolean
  readonly observerDisabledObserved: boolean
  readonly observerDegradedOrStopped: boolean
  readonly hostTccMutated: boolean
}

/** Mapping of one observed fixture window to its verified physical display ID. */
export interface WindowDisplayBinding {
  readonly windowTitle: string
  readonly displayId: string
}

/** Dual-display & two-session isolation observation for scenario 4. */
export interface DualDisplayIsolationObservation {
  readonly windowDisplayBindings: readonly WindowDisplayBinding[]
  readonly secondSessionRefusalCode: string
  readonly secondHelperSpawned: boolean
  readonly observedHelperProcessCount: number
}

/** Live stalled Tauri shell & replacement recovery observation for scenario 5. */
export interface TauriShellStallObservation {
  readonly tauriBinaryPresent: boolean
  readonly carrierAncestryVerified: boolean
  readonly shellLivenessChannelAttached: boolean
  readonly foregroundPingOnly: boolean
  readonly pipeRemainedOpenDuringStall: boolean
  readonly downstreamHeartbeatsHealthyBeforeStall: boolean
  readonly stallDetectedMonotonicNs: number
  readonly revokedMonotonicNs: number
  readonly terminatedMonotonicNs: number
  readonly survivingHelperOrWorkerCount: number
  readonly survivingTokenHolderCount: number
  readonly flockFreeAfterTeardown: boolean
  readonly replacementReconcileConfirmed: boolean
  readonly replacementDbRowConfirmed: boolean
}

/** Delayed-setter vs manual user interference matrix observation for scenario 6. */
export interface DelayedSetterMatrixObservation {
  readonly delayedAxMs: number
  readonly executedTrials: number
  readonly preservedManualValuesMatch: boolean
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
  /** Gracefully stop and ALWAYS join/reap the owned fixture process (never raw `process.kill`). */
  terminateAndJoin(graceMs: number): Promise<void>
}

/** Narrow injectable OS/operator seams for {@link DesktopAssistQualificationController}. */
export interface QualificationRuntimeOps {
  readonly nowMonotonicNs: () => number
  readonly probePermissions: () => Promise<QualificationPermissionProbe>
  readonly probeDisplays: () => Promise<readonly QualificationDisplayInfo[]>
  readonly spawnDisposableFixture: (options: {
    readonly delayedAxMs: number
  }) => Promise<OwnedDisposableFixtureHandle>
  readonly readSessionJsonl: (sessionId: string) => Promise<string | undefined>
  readonly checkFocusStolenToFixture?: (fixturePid: number) => Promise<boolean>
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
  if (!Number.isInteger(probe.pid) || probe.pid <= 1) {
    return { ok: false, reason: `invalid disposable fixture PID (${String(probe.pid)})` }
  }
  if (probe.startTime.trim() === '') {
    return { ok: false, reason: 'disposable fixture probe missing kernel startTime' }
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

/**
 * Parse and strictly filter JSONL events emitted by `two-window-fixture.swift` against the exact
 * owned fixture PID, startup window `[fixtureSpawnMonotonicNs, runStartMonotonicNs]` for
 * `fixture_ready`, and action window `[runStartMonotonicNs, runEndMonotonicNs]` for all live
 * action events.
 * @param rawJsonl - raw newline-delimited JSON contents from the fixture event log.
 * @param expectedPid - exact PID of the owned disposable fixture process.
 * @param bounds - monotonic nanosecond bounds separating fixture startup from the active run.
 * @returns parsed in-window events plus startup flag, malformed, cross-PID, and out-of-window counts.
 */
export function parseFixtureEventLog(
  rawJsonl: string,
  expectedPid: number,
  bounds: {
    readonly fixtureSpawnMonotonicNs: number
    readonly runStartMonotonicNs: number
    readonly runEndMonotonicNs: number
  },
): ParsedFixtureEventLog {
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
    const monotonicNs = obj.monotonicNs
    if (
      typeof type !== 'string'
      || typeof pid !== 'number'
      || !Number.isInteger(pid)
      || typeof monotonicNs !== 'number'
      || !Number.isFinite(monotonicNs)
    ) {
      malformedLines += 1
      continue
    }
    if (pid !== expectedPid) {
      wrongPidLines += 1
      continue
    }
    if (type === 'fixture_ready') {
      if (typeof obj.windows !== 'number') {
        malformedLines += 1
        continue
      }
      if (monotonicNs < bounds.fixtureSpawnMonotonicNs || monotonicNs > bounds.runStartMonotonicNs) {
        outOfWindowLines += 1
        continue
      }
      fixtureReadySeen = true
      events.push({ type, pid, monotonicNs, windows: obj.windows })
      continue
    }
    if (monotonicNs < bounds.runStartMonotonicNs || monotonicNs > bounds.runEndMonotonicNs) {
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
  const turnEndKinds: string[] = []
  let validHeader = false
  let sessionId = ''
  let agentPreset = ''
  let hasCwd = false
  let stepCount = 0
  let userMessageCount = 0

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
    } else if (ev.type === 'turn/end' && data !== undefined) {
      const reason = typeof data.reason === 'object' && data.reason !== null && !Array.isArray(data.reason)
        ? (data.reason as Record<string, unknown>)
        : undefined
      if (reason !== undefined && typeof reason.kind === 'string') {
        turnEndKinds.push(reason.kind)
      }
    }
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
  const monotonicNs = obj.monotonicNs
  const revocationSeq = obj.revocationSeq
  if (
    typeof monotonicNs !== 'number'
    || !Number.isSafeInteger(monotonicNs)
    || monotonicNs <= 0
    || typeof revocationSeq !== 'number'
    || !Number.isSafeInteger(revocationSeq)
    || revocationSeq < 0
  ) {
    return undefined
  }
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

interface BoundControlTracker {
  record(raw: DesktopAssistHostEvent): void
  finalize(bound: {
    readonly runId: string
    readonly sessionId: string
    readonly helperPid: number
    readonly runEndMonotonicNs: number
  }): {
    readonly nativeStartConfirmed: boolean
    readonly transitions: readonly NativeBarTransitionObservation[]
    readonly anomalyReason?: string
  }
}

function createBoundRunControlTracker(runStartMonotonicNs: number): BoundControlTracker {
  let nativeStart: { readonly monotonicNs: number; readonly revocationSeq: number } | undefined
  let lastMonotonicNs = runStartMonotonicNs
  let lastSeq = -1
  let anomalyReason: string | undefined
  const rawTransitions: Array<{
    readonly action: QualificationControlAction
    readonly monotonicNs: number
    readonly revocationSeq: number
  }> = []
  const seenKeys = new Set<string>()

  return {
    record(raw: DesktopAssistHostEvent): void {
      const decoded = decodeQualificationControlHostEvent(raw)
      if (decoded === undefined) {
        const candidateType: string = raw.type
        if (candidateType === 'native_start_confirmed' || candidateType === 'control_event') {
          anomalyReason ??= 'malformed or non-integer native_start_confirmed / control_event payload'
        }
        return
      }
      if (decoded.monotonicNs < lastMonotonicNs || decoded.revocationSeq < lastSeq) {
        anomalyReason ??= `non-monotonic Host event '${decoded.type}' (ns=${String(decoded.monotonicNs)}, seq=${String(decoded.revocationSeq)})`
        return
      }
      if (decoded.type === 'native_start_confirmed') {
        if (nativeStart !== undefined) {
          anomalyReason ??= 'duplicate native_start_confirmed Host event in one run'
          return
        }
        nativeStart = { monotonicNs: decoded.monotonicNs, revocationSeq: decoded.revocationSeq }
        lastMonotonicNs = decoded.monotonicNs
        lastSeq = decoded.revocationSeq
        return
      }
      const dedupeKey = `${decoded.action}:${String(decoded.monotonicNs)}:${String(decoded.revocationSeq)}`
      if (seenKeys.has(dedupeKey)) {
        anomalyReason ??= `duplicate control_event '${decoded.action}'`
        return
      }
      seenKeys.add(dedupeKey)
      rawTransitions.push({
        action: decoded.action,
        monotonicNs: decoded.monotonicNs,
        revocationSeq: decoded.revocationSeq,
      })
      lastMonotonicNs = decoded.monotonicNs
      lastSeq = decoded.revocationSeq
    },

    finalize(bound) {
      if (anomalyReason !== undefined) {
        return { nativeStartConfirmed: false, transitions: [], anomalyReason }
      }
      if (nativeStart !== undefined && nativeStart.monotonicNs > bound.runEndMonotonicNs) {
        return {
          nativeStartConfirmed: false,
          transitions: [],
          anomalyReason: 'native_start_confirmed timestamp exceeded runEndMonotonicNs',
        }
      }
      const transitions: NativeBarTransitionObservation[] = []
      for (const item of rawTransitions) {
        if (item.monotonicNs > bound.runEndMonotonicNs) {
          return {
            nativeStartConfirmed: false,
            transitions: [],
            anomalyReason: `control_event '${item.action}' timestamp exceeded runEndMonotonicNs`,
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
      return {
        nativeStartConfirmed: nativeStart !== undefined && bound.sessionId.length > 0,
        transitions,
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
): string | undefined {
  if (run.runId.trim() === '' || run.sessionId.trim() === '') {
    return 'run observation missing runId or sessionId'
  }
  if (!Number.isInteger(run.supervisorPid) || run.supervisorPid <= 1
    || !Number.isInteger(run.helperPid) || run.helperPid <= 1
    || run.helperPgid !== run.helperPid) {
    return `invalid supervisor/helper process identity (sup=${String(run.supervisorPid)}, helper=${String(run.helperPid)}, helperPgid=${String(run.helperPgid)})`
  }
  if (!Number.isFinite(run.runStartMonotonicNs) || !Number.isFinite(run.runEndMonotonicNs)
    || run.runEndMonotonicNs < run.runStartMonotonicNs) {
    return 'invalid run monotonic timestamp bounds'
  }
  if (!run.handshakeOk || !run.nativeStartConfirmed) {
    return 'native Start confirmation / worker handshake did not complete'
  }
  if (!run.teardownConfirmed) {
    return 'Host teardown confirmation did not succeed'
  }
  if (!run.coldHistoryConfirmed) {
    return 'cold read-only SQLite history did not confirm teardown for session'
  }
  if (run.sessionLog !== undefined && (!run.sessionLog.validHeader || run.sessionLog.sessionId !== run.sessionId)) {
    return `worker session log header mismatch (expected ${run.sessionId} / ${DESKTOP_ASSIST_PRESET_ID} without cwd)`
  }
  return undefined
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
      const runErr = validateCoreRunCorrelation(bundle.run)
      if (runErr !== undefined) return { id: scenarioId, required: true, status: 'failed', detail: runErr }
      const fixCheck = validateFixtureIntegrity(bundle)
      if (!fixCheck.ok) return { id: scenarioId, required: true, status: 'failed', detail: fixCheck.reason }
      if (bundle.run.focusChecksPerformed < 1) {
        return { id: scenarioId, required: true, status: 'failed', detail: 'missing foreground focus verification during background edits' }
      }
      const fixtureGainedFocus = fixCheck.fixtureEvents.events.some(e => e.type === 'fixture_focus_gained')
        || (fixCheck.fixtureState.focusGainedCount ?? 0) > 0
      if (bundle.run.focusStolenToFixture || fixtureGainedFocus) {
        return { id: scenarioId, required: true, status: 'failed', detail: 'background edit stole focus to disposable fixture' }
      }
      if (bundle.run.workerOutcome !== 'completed' || bundle.run.verifiedEdits < 2) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `expected completed worker with >= 2 verified edits (got outcome=${bundle.run.workerOutcome}, verifiedEdits=${String(bundle.run.verifiedEdits)})`,
        }
      }
      const proposeEditCount = bundle.run.sessionLog === undefined
        ? 0
        : bundle.run.sessionLog.toolCallNames.filter(n => n === 'propose_edit').length
      if (proposeEditCount < 2) {
        return { id: scenarioId, required: true, status: 'failed', detail: `worker session JSONL expected >= 2 propose_edit tool calls (got ${String(proposeEditCount)})` }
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
      const runErr = validateCoreRunCorrelation(bundle.run)
      if (runErr !== undefined) return { id: scenarioId, required: true, status: 'failed', detail: runErr }
      const fixCheck = validateFixtureIntegrity(bundle)
      if (!fixCheck.ok) return { id: scenarioId, required: true, status: 'failed', detail: fixCheck.reason }
      const automatedWrites = fixCheck.fixtureEvents.events.filter(e => e.type === 'field_write')
      if (automatedWrites.length > 0) {
        return { id: scenarioId, required: true, status: 'failed', detail: `Guide me produced ${String(automatedWrites.length)} unexpected automated field_write event(s)` }
      }
      const guidanceEvents = bundle.run.hostEvents.filter(e => e.type === 'step_guidance')
      if (guidanceEvents.length < 2) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `Guide me expected >= 2 step_guidance events proving fresh observation after Next (got ${String(guidanceEvents.length)})`,
        }
      }
      const guideTransitions = bundle.run.barTransitions ?? []
      let guidePrevSeq = -1
      let guidePrevTimeNs = bundle.run.runStartMonotonicNs
      let guideNextIdx = -1
      let guideObserverPauseIdx = -1
      let guideResumeIdx = -1
      for (const [i, t] of guideTransitions.entries()) {
        if (t.action === 'takeover') {
          return {
            id: scenarioId,
            required: true,
            status: 'failed',
            detail: 'Guide me uses Next in place of Take over; unexpected takeover bar event in Guide run',
          }
        }
        if (
          t.runId !== bundle.run.runId
          || t.sessionId !== bundle.run.sessionId
          || t.helperPid !== bundle.run.helperPid
          || t.monotonicNs < guidePrevTimeNs
          || t.monotonicNs > bundle.run.runEndMonotonicNs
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
        if (t.action === 'next' && guideNextIdx === -1) guideNextIdx = i
        if (t.action === 'observer_pause' && guideObserverPauseIdx === -1) guideObserverPauseIdx = i
        if (t.action === 'resume') guideResumeIdx = i
        guidePrevSeq = t.revocationSeq
        guidePrevTimeNs = t.monotonicNs
      }
      if (guideNextIdx === -1) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: 'Guide run missing verified run-correlated Next control_event',
        }
      }
      const guideSessionLog = bundle.run.sessionLog
      if (
        guideSessionLog === undefined
        || !guideSessionLog.toolCallNames.includes('point_to_control')
        || guideSessionLog.stepCount < 2
        || guideSessionLog.userMessageCount < 2
        || !guideSessionLog.turnEndKinds.includes('completed')
      ) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: 'Guide worker session JSONL missing point_to_control + refreshed post-Next step/completed turn',
        }
      }

      /* Plan L38 & L168-184: verify Take over -> Resume in a separate eligible Edit run (distinct
         runId/sessionId/window) OR a real observer_pause -> Resume inside the Guide run. */
      if (bundle.takeoverResumeRun !== undefined) {
        const editRun = bundle.takeoverResumeRun
        if (editRun.runId === bundle.run.runId || editRun.sessionId === bundle.run.sessionId) {
          return {
            id: scenarioId,
            required: true,
            status: 'failed',
            detail: 'Take over + Resume Edit run must preserve distinct runId and sessionId from Guide run',
          }
        }
        const editRunErr = validateCoreRunCorrelation(editRun)
        if (editRunErr !== undefined) return { id: scenarioId, required: true, status: 'failed', detail: `Edit Take over/Resume run invalid: ${editRunErr}` }
        const editTransitions = editRun.barTransitions ?? []
        let editPrevSeq = -1
        let editPrevTimeNs = editRun.runStartMonotonicNs
        let editTakeoverIdx = -1
        let editResumeIdx = -1
        for (const [i, t] of editTransitions.entries()) {
          if (
            t.runId !== editRun.runId
            || t.sessionId !== editRun.sessionId
            || t.helperPid !== editRun.helperPid
            || t.monotonicNs < editPrevTimeNs
            || t.monotonicNs > editRun.runEndMonotonicNs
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
          editPrevTimeNs = t.monotonicNs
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
        if (editLog === undefined || lastAbortedIdx === -1 || lastCompletedIdx <= lastAbortedIdx || editLog.userMessageCount < 2) {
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

      const guideLastAborted = guideSessionLog.turnEndKinds.lastIndexOf('aborted')
      const guideLastCompleted = guideSessionLog.turnEndKinds.lastIndexOf('completed')
      if (
        guideObserverPauseIdx !== -1
        && guideResumeIdx > guideObserverPauseIdx
        && guideLastAborted !== -1
        && guideLastCompleted > guideLastAborted
      ) {
        return {
          id: scenarioId,
          required: true,
          status: 'passed',
          detail: `verified Guide Next + observer_pause/Resume with zero automated writes (run=${bundle.run.runId}, session=${bundle.run.sessionId}, guidance=${String(guidanceEvents.length)}, ${buildTag})`,
        }
      }

      return {
        id: scenarioId,
        required: true,
        status: 'failed',
        detail: 'missing separate eligible Edit Take over + Resume run (or Guide observer_pause + Resume proof)',
      }
    }

    case 'line266-tcc-permission-permutations-and-revocation': {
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
      for (const obs of observations) {
        if (obs.hostTccMutated) {
          return { id: scenarioId, required: true, status: 'failed', detail: `permutation '${obs.permutation}' illegally mutated host TCC permissions` }
        }
        if (obs.runId.trim() === '' || !Number.isInteger(obs.fixturePid) || obs.fixturePid <= 1 || !Number.isFinite(obs.probedAtMonotonicNs) || !obs.probeOk) {
          return { id: scenarioId, required: true, status: 'failed', detail: `permutation '${obs.permutation}' missing per-run fixture or probe attribution` }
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
        if (obs.permutation === 'sr-denied-suppressed-titles' && (obs.permissions.screenRecording || !obs.permissions.accessibility || obs.maskedCropEmitted || !obs.guideObserved || !obs.titlesSuppressedObserved)) {
          return { id: scenarioId, required: true, status: 'failed', detail: 'sr-denied-suppressed-titles permutation must show sr=false, ax=true, guideObserved=true, titlesSuppressedObserved=true, maskedCropEmitted=false' }
        }
        if (obs.permutation === 'im-denied-guide-allowed-edit-blocked' && (obs.permissions.inputMonitoring || !obs.permissions.accessibility || !obs.guideObserved || !obs.editBlocked || !obs.observerDisabledObserved)) {
          return { id: scenarioId, required: true, status: 'failed', detail: 'im-denied-guide-allowed-edit-blocked permutation must show im=false, ax=true, guideObserved=true, observerDisabledObserved=true, editBlocked=true' }
        }
        if (obs.permutation === 'im-revoked-mid-task' && (!obs.observerDegradedOrStopped || !obs.editBlocked)) {
          return { id: scenarioId, required: true, status: 'failed', detail: 'im-revoked-mid-task permutation must show observerDegradedOrStopped=true and editBlocked=true' }
        }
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
      const runErr = validateCoreRunCorrelation(bundle.run)
      if (runErr !== undefined) return { id: scenarioId, required: true, status: 'failed', detail: runErr }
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
      if (iso.secondSessionRefusalCode !== 'TASK_ALREADY_ACTIVE' && iso.secondSessionRefusalCode !== 'SHARED_DESKTOP_LEASE_HELD') {
        return { id: scenarioId, required: true, status: 'failed', detail: `expected specific concurrent ownership refusal code (got '${iso.secondSessionRefusalCode}')` }
      }
      const distinctWindows = new Set<string>()
      const distinctObservedDisplays = new Set<string>()
      const bindingsToCheck = fixCheck.fixtureState.windowDisplays ?? iso.windowDisplayBindings
      for (const binding of bindingsToCheck) {
        if (binding.windowTitle.trim().length > 0 && uniqueDisplayIds.has(binding.displayId)) {
          distinctWindows.add(binding.windowTitle.trim())
          distinctObservedDisplays.add(binding.displayId)
        }
      }
      if (distinctWindows.size < 2 || distinctObservedDisplays.size < 2) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `dual-display proof requires >= 2 fixture windows bound to >= 2 verified displays (windows=${String(distinctWindows.size)}, displays=${String(distinctObservedDisplays.size)})`,
        }
      }
      return {
        id: scenarioId,
        required: true,
        status: 'passed',
        detail: `verified dual-display (${String(distinctObservedDisplays.size)} displays, ${String(distinctWindows.size)} windows) & concurrent refusal (${iso.secondSessionRefusalCode}, helpers=1, run=${bundle.run.runId}, ${buildTag})`,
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
      const runErr = validateCoreRunCorrelation(bundle.run)
      if (runErr !== undefined) return { id: scenarioId, required: true, status: 'failed', detail: runErr }
      if (
        stall.stallDetectedMonotonicNs < bundle.run.runStartMonotonicNs
        || stall.revokedMonotonicNs < stall.stallDetectedMonotonicNs
        || stall.terminatedMonotonicNs < stall.revokedMonotonicNs
        || stall.terminatedMonotonicNs > bundle.run.runEndMonotonicNs
      ) {
        return { id: scenarioId, required: true, status: 'failed', detail: 'Tauri stall/revocation/termination timestamps outside correlated run interval or non-monotonic' }
      }
      const revocationMs = (stall.revokedMonotonicNs - stall.stallDetectedMonotonicNs) / 1_000_000
      const terminationMs = (stall.terminatedMonotonicNs - stall.stallDetectedMonotonicNs) / 1_000_000
      if (revocationMs > ASSIST_MAX_REVOCATION_BUDGET_MS) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `Tauri stall revocation latency ${revocationMs.toFixed(1)} ms exceeded ${String(ASSIST_MAX_REVOCATION_BUDGET_MS)} ms budget`,
        }
      }
      if (terminationMs > ASSIST_MAX_COMBINED_SHUTDOWN_MS) {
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
      const runErr = validateCoreRunCorrelation(bundle.run)
      if (runErr !== undefined) return { id: scenarioId, required: true, status: 'failed', detail: runErr }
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
      const manualEdits = events.filter(
        (e): e is Extract<FixtureEventRecord, { type: 'manual_user_edit' }> => e.type === 'manual_user_edit',
      )
      const uniqueManualVersions = new Set(manualEdits.map(m => `${m.field}:${String(m.incarnation)}:${String(m.manualEditVersion)}`))
      if (uniqueManualVersions.size < MIN_DELAYED_SETTER_TRIALS) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `fixture event log requires >= ${String(MIN_DELAYED_SETTER_TRIALS)} distinct manual_user_edit trials (got ${String(uniqueManualVersions.size)})`,
        }
      }
      const conditionalRefusals = events.filter(e => e.type === 'conditional_refused')
      const preSubRefusals = bundle.run.hostEvents.filter(e => e.type === 'edit_outcome' && !e.ok)
      const totalRefusals = conditionalRefusals.length + preSubRefusals.length
      if (totalRefusals < MIN_DELAYED_SETTER_TRIALS) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `delayed-setter matrix requires >= ${String(MIN_DELAYED_SETTER_TRIALS)} correlated conditional_refused/pre-submission refusal events (got ${String(totalRefusals)})`,
        }
      }
      return {
        id: scenarioId,
        required: true,
        status: 'passed',
        detail: `verified ${String(mat.executedTrials)} delayed-setter (${String(mat.delayedAxMs)}ms) trials: distinctManualEdits=${String(uniqueManualVersions.size)}, conditionalRefused=${String(conditionalRefusals.length)}, preSubRefused=${String(preSubRefusals.length)}, overwroteManual=0 (run=${bundle.run.runId}, ${buildTag})`,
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

/** Options for {@link DesktopAssistQualificationController}. */
export interface QualificationControllerOptions {
  readonly service: QualificationHostService
  readonly buildIdentity: QualificationBuildIdentity
  readonly ops: QualificationRuntimeOps
  readonly operatorInteractive: boolean
  readonly fixtureSigningTeam?: string
  readonly fixtureReapGraceMs?: number
  readonly runTimeoutMs?: number
  readonly locale?: 'en' | 'zh'
}

/**
 * Real invoking consumer of {@link DesktopAssistService.launchTask} strictly pinned to the
 * isolated, signed disposable two-window qualification fixture (`dev.octopus.assist.two-window-fixture`).
 * Always joins and reaps its owned disposable fixture process on every exit path and propagates
 * cancellation and monotonic timeouts into Host stop and fixture teardown.
 */
export class DesktopAssistQualificationController {
  private readonly fixtureSigningTeam: string
  private readonly fixtureReapGraceMs: number
  private readonly runTimeoutMs: number
  private readonly locale: 'en' | 'zh'

  constructor(private readonly opts: QualificationControllerOptions) {
    this.fixtureSigningTeam = opts.fixtureSigningTeam ?? 'adhoc'
    this.fixtureReapGraceMs = opts.fixtureReapGraceMs ?? 1500
    this.runTimeoutMs = opts.runTimeoutMs ?? 120_000
    this.locale = opts.locale ?? 'zh'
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
    const spec = QUALIFICATION_SCENARIO_SPECS[scenarioId]
    const buildErr = validateBuildIdentity(this.opts.buildIdentity)
    if (buildErr !== undefined) {
      return { id: scenarioId, required: true, status: 'failed', detail: buildErr }
    }

    const permissions = await this.opts.ops.probePermissions()
    const displays = await this.opts.ops.probeDisplays()

    if (scenarioId === 'line266-tcc-permission-permutations-and-revocation') {
      const tccPermutations = this.opts.ops.collectTccPermutations === undefined
        ? []
        : await this.opts.ops.collectTccPermutations()
      return evaluateQualificationEvidence(scenarioId, {
        build: this.opts.buildIdentity,
        permissions,
        displays,
        operatorInteractive: this.opts.operatorInteractive,
        tccPermutations,
      })
    }

    if (!this.opts.operatorInteractive) {
      return evaluateQualificationEvidence(scenarioId, {
        build: this.opts.buildIdentity,
        permissions,
        displays,
        operatorInteractive: false,
      })
    }

    if (
      (spec.requiresAccessibility && !permissions.accessibility)
      || (spec.requiresInputMonitoring && !permissions.inputMonitoring)
      || (spec.requiresDualDisplay && new Set(displays.map(d => d.displayId).filter(Boolean)).size < 2)
    ) {
      return evaluateQualificationEvidence(scenarioId, {
        build: this.opts.buildIdentity,
        permissions,
        displays,
        operatorInteractive: true,
      })
    }

    /* Fail/skip closed early for scenarios whose live OS/hardware collectors are not yet wired.
       Group 2 receives native_start_confirmed & control_event directly from the bound launch onEvent
       closure without needing a separate bar-transition collector. */
    if (scenarioId === 'line266-dual-display-and-two-session-isolation' && this.opts.ops.collectDualDisplayObservation === undefined) {
      return {
        id: scenarioId,
        required: true,
        status: 'skipped',
        detail: 'missing live window-to-display binding and helper-process count collector for dual-display isolation',
      }
    }
    if (scenarioId === 'line266-tauri-shell-hang-and-crash-recovery' && this.opts.ops.collectTauriShellStall === undefined) {
      return {
        id: scenarioId,
        required: true,
        status: 'skipped',
        detail: 'missing live Tauri shell stall and replacement reconciliation collector',
      }
    }
    if (scenarioId === 'line266-delayed-setter-and-user-interference' && this.opts.ops.runDelayedSetterTrials === undefined) {
      return {
        id: scenarioId,
        required: true,
        status: 'skipped',
        detail: 'missing live 100-trial delayed-setter interference driver',
      }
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

    const fixtureSpawnMonotonicNs = this.opts.ops.nowMonotonicNs()
    const fixture = await this.opts.ops.spawnDisposableFixture({ delayedAxMs: spec.delayedAxMs })
    try {
      const liveProbe = fixture.revalidateProbe !== undefined
        ? await fixture.revalidateProbe()
        : fixture.probe
      if (fixture.pid !== liveProbe.pid) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `disposable fixture handle PID (${String(fixture.pid)}) disagrees with revalidated probe PID (${String(liveProbe.pid)})`,
        }
      }
      const procCheck = verifyDisposableFixtureProcess(liveProbe, this.fixtureSigningTeam)
      if (!procCheck.ok) {
        return { id: scenarioId, required: true, status: 'failed', detail: procCheck.reason }
      }

      const hostEvents: DesktopAssistHostEvent[] = []
      const runStartMonotonicNs = this.opts.ops.nowMonotonicNs()
      const controlTracker = createBoundRunControlTracker(runStartMonotonicNs)

      const launchOutcome = await this.opts.service.launchTask({
        mode: spec.mode,
        taskText: spec.taskText,
        targetPid: liveProbe.pid,
        targetBundleId: QUALIFICATION_FIXTURE_BUNDLE_ID,
        targetSigningTeam: this.fixtureSigningTeam,
        targetVersion: QUALIFICATION_FIXTURE_VERSION,
        appDisplayName: QUALIFICATION_FIXTURE_APP_NAME,
        allowedDocuments: spec.allowedDocuments,
        preferTextOnly: true,
        locale: this.locale,
        signingMode: this.opts.buildIdentity.signingMode,
        ...(this.opts.buildIdentity.teamId === undefined ? {} : { expectedTeamId: this.opts.buildIdentity.teamId }),
        onEvent: (event) => {
          hostEvents.push(event)
          controlTracker.record(event)
        },
      })

      if (!launchOutcome.ok) {
        const preconditionRefusals = new Set([
          'POLICY_DISABLED',
          'CARRIER_ANCESTRY_UNVERIFIED',
          'CARRIER_SHELL_LIVENESS_UNAVAILABLE',
          'UNSUPPORTED_PLATFORM',
        ])
        return {
          id: scenarioId,
          required: true,
          status: preconditionRefusals.has(launchOutcome.code) ? 'skipped' : 'failed',
          detail: `DesktopAssistService.launchTask refused (${launchOutcome.code}): ${launchOutcome.reason}`,
        }
      }

      let dualDisplayIsolation: DualDisplayIsolationObservation | undefined
      let tauriShellStall: TauriShellStallObservation | undefined
      let delayedSetterMatrix: DelayedSetterMatrixObservation | undefined
      let barTransitions: readonly NativeBarTransitionObservation[] | undefined
      let focusChecksPerformed = 0
      let focusStolenToFixture = false
      let handshakeOk = false
      let sessionId = ''
      let sessionIdMismatch = false
      let workerOutcome = 'incomplete'
      let verifiedEdits = 0
      let teardownConfirmed = false
      let waitError: string | undefined

      const signal = runOptions?.signal
      const totalBudgetMs = runOptions?.runTimeoutMs ?? this.runTimeoutMs
      const handshakeBudgetMs = Math.min(
        totalBudgetMs,
        this.opts.service.policy.confirmationTimeoutMs + this.opts.service.policy.helperHandshakeTimeoutMs,
      )

      try {
        const handshake = await raceWithBudgetAndSignal(
          launchOutcome.handshakeReady,
          handshakeBudgetMs,
          'handshakeReady',
          signal,
        )
        handshakeOk = handshake.ok
        sessionId = handshake.sessionId ?? ''

        if (handshakeOk && this.opts.ops.checkFocusStolenToFixture !== undefined) {
          focusChecksPerformed += 1
          if (await this.opts.ops.checkFocusStolenToFixture(liveProbe.pid)) {
            focusStolenToFixture = true
          }
        }

        if (handshakeOk && scenarioId === 'line266-dual-display-and-two-session-isolation'
          && this.opts.ops.collectDualDisplayObservation !== undefined) {
          dualDisplayIsolation = await this.opts.ops.collectDualDisplayObservation({
            runId: launchOutcome.runId,
            sessionId,
            fixturePid: liveProbe.pid,
          })
        }

        if (handshakeOk && scenarioId === 'line266-tauri-shell-hang-and-crash-recovery'
          && this.opts.ops.collectTauriShellStall !== undefined) {
          tauriShellStall = await this.opts.ops.collectTauriShellStall({
            runId: launchOutcome.runId,
            sessionId,
          })
        }

        if (handshakeOk && scenarioId === 'line266-delayed-setter-and-user-interference'
          && this.opts.ops.runDelayedSetterTrials !== undefined) {
          delayedSetterMatrix = await this.opts.ops.runDelayedSetterTrials({
            fixture,
            delayedAxMs: spec.delayedAxMs,
          })
        }

        const terminal = await raceWithBudgetAndSignal(
          launchOutcome.result,
          totalBudgetMs,
          'worker_result',
          signal,
        )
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

        if (handshakeOk && this.opts.ops.checkFocusStolenToFixture !== undefined) {
          focusChecksPerformed += 1
          if (await this.opts.ops.checkFocusStolenToFixture(liveProbe.pid)) {
            focusStolenToFixture = true
          }
        }

        if (handshakeOk && this.opts.ops.collectBarTransitions !== undefined) {
          barTransitions = await this.opts.ops.collectBarTransitions({
            runId: launchOutcome.runId,
            sessionId,
            helperPid: launchOutcome.helperPid,
          })
        }
      } catch (err: unknown) {
        waitError = err instanceof Error ? err.message : String(err)
      } finally {
        const td = await launchOutcome.stop()
        teardownConfirmed = td.confirmed
      }

      if (waitError !== undefined) {
        return { id: scenarioId, required: true, status: 'failed', detail: waitError }
      }
      if (sessionIdMismatch) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: 'terminal worker_result sessionId disagreed with handshakeReady sessionId',
        }
      }

      const runEndMonotonicNs = this.opts.ops.nowMonotonicNs()
      const controlSummary = controlTracker.finalize({
        runId: launchOutcome.runId,
        sessionId,
        helperPid: launchOutcome.helperPid,
        runEndMonotonicNs,
      })
      if (controlSummary.anomalyReason !== undefined) {
        return { id: scenarioId, required: true, status: 'failed', detail: controlSummary.anomalyReason }
      }
      if (handshakeOk && !controlSummary.nativeStartConfirmed) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: 'missing validated native_start_confirmed Host event for this run (Primary native/control event producer required)',
        }
      }
      const effectiveTransitions = controlSummary.transitions.length > 0
        ? controlSummary.transitions
        : barTransitions

      let coldHistoryConfirmed = false
      if (sessionId.length > 0) {
        const overview = await this.opts.service.readColdHistoryOverview({ hasAssistSessionTraces: true })
        if (overview.status === 'ok') {
          coldHistoryConfirmed = overview.tasks.some(
            t => t.sessionId === sessionId && t.teardownConfirmed,
          )
        }
      }

      const rawFixtureLog = await fixture.readEventLog()
      const fixtureEvents = parseFixtureEventLog(rawFixtureLog, liveProbe.pid, {
        fixtureSpawnMonotonicNs,
        runStartMonotonicNs,
        runEndMonotonicNs,
      })
      const fixtureState = await fixture.readState()

      let sessionLog: ParsedWorkerSessionLog | undefined
      if (sessionId.length > 0) {
        const rawSession = await this.opts.ops.readSessionJsonl(sessionId)
        if (rawSession !== undefined) {
          sessionLog = parseWorkerSessionJsonl(rawSession, sessionId)
        }
      }

      let takeoverResumeRun: QualificationRunObservation | undefined
      if (scenarioId === 'line266-human-origin-guide-next-and-takeover-resume'
        && this.opts.ops.collectTakeoverResumeRun !== undefined) {
        takeoverResumeRun = await this.opts.ops.collectTakeoverResumeRun({ fixture })
      }

      const runObservation: QualificationRunObservation = {
        runId: launchOutcome.runId,
        sessionId,
        supervisorPid: launchOutcome.supervisorPid,
        helperPid: launchOutcome.helperPid,
        helperPgid: launchOutcome.helperPgid,
        runStartMonotonicNs,
        runEndMonotonicNs,
        handshakeOk,
        nativeStartConfirmed: controlSummary.nativeStartConfirmed,
        workerOutcome,
        verifiedEdits,
        hostEvents,
        teardownConfirmed,
        coldHistoryConfirmed,
        focusChecksPerformed,
        focusStolenToFixture,
        ...(sessionLog === undefined ? {} : { sessionLog }),
        ...(effectiveTransitions === undefined ? {} : { barTransitions: effectiveTransitions }),
      }

      return evaluateQualificationEvidence(scenarioId, {
        build: this.opts.buildIdentity,
        permissions,
        displays,
        operatorInteractive: true,
        fixtureProcess: liveProbe,
        expectedFixtureSigningTeam: this.fixtureSigningTeam,
        fixtureEvents,
        ...(fixtureState === undefined ? {} : { fixtureState }),
        run: runObservation,
        ...(takeoverResumeRun === undefined ? {} : { takeoverResumeRun }),
        ...(dualDisplayIsolation === undefined ? {} : { dualDisplayIsolation }),
        ...(tauriShellStall === undefined ? {} : { tauriShellStall }),
        ...(delayedSetterMatrix === undefined ? {} : { delayedSetterMatrix }),
      })
    } finally {
      await fixture.terminateAndJoin(this.fixtureReapGraceMs)
    }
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

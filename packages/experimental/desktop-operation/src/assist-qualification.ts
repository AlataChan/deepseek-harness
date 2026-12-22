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
  ASSIST_READINESS_DIAGNOSTIC_PROFILE,
  DEFAULT_ASSIST_POLICY_CONFIG,
  loadSealedDiagnosticProfile,
  resolveAssistPolicyConfig,
  type DesktopAssistPolicyConfig,
} from './assist-config.ts'
import {
  deriveSealedAppBundlePaths,
  type DesktopAssistHostEvent,
  type DesktopAssistService,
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
    allowedDocuments: Object.freeze([
      QUALIFICATION_FIXTURE_DOCUMENTS.form,
      QUALIFICATION_FIXTURE_DOCUMENTS.contact,
    ]),
    requiresAccessibility: true,
    requiresInputMonitoring: true,
    requiresDualDisplay: false,
    delayedAxMs: 0,
  }),
  'line266-human-origin-guide-next-and-takeover-resume': Object.freeze({
    id: 'line266-human-origin-guide-next-and-takeover-resume',
    mode: 'guide',
    taskText: 'Guide me to fill Department on the form draft and Contact in the contact draft without editing fields.',
    allowedDocuments: Object.freeze([
      QUALIFICATION_FIXTURE_DOCUMENTS.form,
      QUALIFICATION_FIXTURE_DOCUMENTS.contact,
    ]),
    requiresAccessibility: true,
    requiresInputMonitoring: true,
    requiresDualDisplay: false,
    delayedAxMs: 0,
  }),
  'line266-tcc-permission-permutations-and-revocation': Object.freeze({
    id: 'line266-tcc-permission-permutations-and-revocation',
    mode: 'guide',
    taskText: 'Observe the disposable two-window draft fixture under operator-managed permission states.',
    allowedDocuments: Object.freeze([
      QUALIFICATION_FIXTURE_DOCUMENTS.form,
      QUALIFICATION_FIXTURE_DOCUMENTS.contact,
    ]),
    requiresAccessibility: false,
    requiresInputMonitoring: false,
    requiresDualDisplay: false,
    delayedAxMs: 0,
  }),
  'line266-dual-display-and-two-session-isolation': Object.freeze({
    id: 'line266-dual-display-and-two-session-isolation',
    mode: 'edit',
    taskText: 'Verify isolated editing on the disposable two-window draft fixture across two physical displays while rejecting a concurrent second session.',
    allowedDocuments: Object.freeze([
      QUALIFICATION_FIXTURE_DOCUMENTS.form,
      QUALIFICATION_FIXTURE_DOCUMENTS.contact,
    ]),
    requiresAccessibility: true,
    requiresInputMonitoring: true,
    requiresDualDisplay: true,
    delayedAxMs: 0,
  }),
  'line266-tauri-shell-hang-and-crash-recovery': Object.freeze({
    id: 'line266-tauri-shell-hang-and-crash-recovery',
    mode: 'guide',
    taskText: 'Verify stalled desktop shell watchdog revocation, termination within monotonic bounds, and replacement recovery.',
    allowedDocuments: Object.freeze([
      QUALIFICATION_FIXTURE_DOCUMENTS.form,
      QUALIFICATION_FIXTURE_DOCUMENTS.contact,
    ]),
    requiresAccessibility: true,
    requiresInputMonitoring: false,
    requiresDualDisplay: false,
    delayedAxMs: 0,
  }),
  'line266-delayed-setter-and-user-interference': Object.freeze({
    id: 'line266-delayed-setter-and-user-interference',
    mode: 'edit',
    taskText: 'Run delayed conditional writes on Department while preserving every manual user edit without overwriting.',
    allowedDocuments: Object.freeze([
      QUALIFICATION_FIXTURE_DOCUMENTS.form,
      QUALIFICATION_FIXTURE_DOCUMENTS.contact,
    ]),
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
  readonly bundleId: string
  readonly signingTeam: string
  readonly version: string
  readonly codeSignValid: boolean
  readonly documents: readonly string[]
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

/** Result of parsing and strictly filtering a fixture JSONL log against one run window. */
export interface ParsedFixtureEventLog {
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

/** Run-correlated native control bar transition observation (never a raw counter). */
export interface NativeBarTransitionObservation {
  readonly action: 'next' | 'takeover' | 'resume' | 'stop'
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
  readonly workerOutcome: string
  readonly verifiedEdits: number
  readonly hostEvents: readonly DesktopAssistHostEvent[]
  readonly teardownConfirmed: boolean
  readonly coldHistoryConfirmed: boolean
  readonly focusStolenToFixture: boolean
  readonly sessionLog?: ParsedWorkerSessionLog
  readonly barTransitions?: readonly NativeBarTransitionObservation[]
}

/** One operator-supervised TCC permutation probe observation for scenario 3. */
export interface TccPermutationObservation {
  readonly permutation: TccPermutationId
  readonly helperCdHash: string
  readonly appVersion: string
  readonly signingMode: AssistSigningVerificationMode
  readonly permissions: QualificationPermissionProbe
  readonly guideObserved: boolean
  readonly editBlocked: boolean
  readonly maskedCropEmitted: boolean
  readonly observerDegradedOrStopped: boolean
  readonly hostTccMutated: boolean
}

/** Dual-display & two-session isolation observation for scenario 4. */
export interface DualDisplayIsolationObservation {
  readonly observedDisplayIds: readonly string[]
  readonly secondSessionRefusalCode: string
  readonly secondHelperSpawned: boolean
}

/** Live stalled Tauri shell & replacement recovery observation for scenario 5. */
export interface TauriShellStallObservation {
  readonly tauriBinaryPresent: boolean
  readonly carrierAncestryVerified: boolean
  readonly shellLivenessChannelAttached: boolean
  readonly foregroundPingOnly: boolean
  readonly stallDetectedMonotonicNs: number
  readonly revokedMonotonicNs: number
  readonly terminatedMonotonicNs: number
  readonly survivingHelperOrWorkerCount: number
  readonly survivingTokenHolderCount: number
  readonly flockFreeAfterTeardown: boolean
  readonly replacementReconcileConfirmed: boolean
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
  readonly fixtureSecureReadCounter?: number
  readonly run?: QualificationRunObservation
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
  readEventLog(): Promise<string>
  readSecureReadCounter(): Promise<number>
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

/** Narrow structural contract for optional Cordis command registration (avoids package dependency changes). */
export interface QualificationCommandRegistry {
  register(definition: {
    readonly name: string
    readonly description: string
    readonly recordInput?: boolean
    readonly handler: (invocation: {
      readonly rawInput: string
      readonly signal: AbortSignal
    }) => Promise<{ readonly kind: 'success' | 'error'; readonly text: string }>
  }): () => void
}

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
 * Validate that a probed process is the exact pinned, signed disposable two-window fixture
 * exposing only canonical known draft documents (never an arbitrary or user application).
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
  if (probe.documents.length === 0) {
    return { ok: false, reason: 'disposable fixture reported zero canonical documents' }
  }
  const pinnedDocs = new Set<string>(Object.values(QUALIFICATION_FIXTURE_DOCUMENTS))
  for (const doc of probe.documents) {
    const canonical = canonicalizeDocumentScopeIdentity(doc)
    if (canonical === undefined || !pinnedDocs.has(canonical)) {
      return { ok: false, reason: `disposable fixture document '${doc}' is outside pinned canonical fixture documents` }
    }
  }
  return { ok: true }
}

/**
 * Parse and strictly filter JSONL events emitted by `two-window-fixture.swift` against the exact
 * owned fixture PID and monotonic run bounds `[startMonotonicNs, endMonotonicNs]`.
 * Expects actual fixture event types (`field_write`, `manual_user_edit`, `conditional_refused`,
 * `control_replaced`, `third_window_opened`, `fixture_ready`, `secure_field_read_violation`).
 * @param rawJsonl - raw newline-delimited JSON contents from the fixture event log.
 * @param expectedPid - exact PID of the owned disposable fixture process.
 * @param bounds - inclusive monotonic nanosecond window of the run.
 * @returns parsed in-window events plus malformed, cross-PID, and out-of-window counts.
 */
export function parseFixtureEventLog(
  rawJsonl: string,
  expectedPid: number,
  bounds: { readonly startMonotonicNs: number; readonly endMonotonicNs: number },
): ParsedFixtureEventLog {
  const events: FixtureEventRecord[] = []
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
    if (monotonicNs < bounds.startMonotonicNs || monotonicNs > bounds.endMonotonicNs) {
      outOfWindowLines += 1
      continue
    }
    switch (type) {
      case 'fixture_ready':
        if (typeof obj.windows === 'number') {
          events.push({ type, pid, monotonicNs, windows: obj.windows })
        } else {
          malformedLines += 1
        }
        break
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

  return { events, malformedLines, wrongPidLines, outOfWindowLines }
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
  if (!run.handshakeOk) {
    return 'native Start / worker handshake did not complete'
  }
  if (!run.teardownConfirmed) {
    return 'Host teardown confirmation did not succeed'
  }
  if (!run.coldHistoryConfirmed) {
    return 'cold read-only SQLite history did not confirm teardown for session'
  }
  if (run.sessionLog !== undefined && !run.sessionLog.validHeader) {
    return `worker session log header mismatch (expected ${run.sessionId} / ${DESKTOP_ASSIST_PRESET_ID} without cwd)`
  }
  return undefined
}

function validateFixtureIntegrity(
  bundle: QualificationEvidenceBundle,
): { readonly ok: true; readonly fixtureEvents: ParsedFixtureEventLog } | { readonly ok: false; readonly reason: string } {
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
  if (bundle.fixtureEvents.malformedLines > 0) {
    return { ok: false, reason: `fixture event log contained ${String(bundle.fixtureEvents.malformedLines)} malformed or unrecognized event line(s)` }
  }
  if (bundle.fixtureEvents.wrongPidLines > 0) {
    return { ok: false, reason: `fixture event log contained ${String(bundle.fixtureEvents.wrongPidLines)} event(s) from unrelated PIDs` }
  }
  if (bundle.fixtureEvents.outOfWindowLines > 0) {
    return { ok: false, reason: `fixture event log contained ${String(bundle.fixtureEvents.outOfWindowLines)} out-of-window stale event(s)` }
  }
  const hasSecureViolation = bundle.fixtureEvents.events.some(e => e.type === 'secure_field_read_violation')
  if (hasSecureViolation || (bundle.fixtureSecureReadCounter ?? 0) > 0) {
    return { ok: false, reason: 'fixture reported non-zero secure field read violation' }
  }
  return { ok: true, fixtureEvents: bundle.fixtureEvents }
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
      if (bundle.run.focusStolenToFixture) {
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
      if (bundle.run.sessionLog === undefined || !bundle.run.sessionLog.toolCallNames.includes('propose_edit')) {
        return { id: scenarioId, required: true, status: 'failed', detail: 'worker session JSONL missing propose_edit attribution' }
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
      if (guidanceEvents.length === 0) {
        return { id: scenarioId, required: true, status: 'failed', detail: 'Guide me emitted zero step_guidance events' }
      }
      const transitions = bundle.run.barTransitions ?? []
      let prevSeq = -1
      const seenActions = new Set<string>()
      for (const t of transitions) {
        if (
          t.runId !== bundle.run.runId
          || t.sessionId !== bundle.run.sessionId
          || t.helperPid !== bundle.run.helperPid
          || t.monotonicNs < bundle.run.runStartMonotonicNs
          || t.monotonicNs > bundle.run.runEndMonotonicNs
          || t.revocationSeq < prevSeq
        ) {
          return {
            id: scenarioId,
            required: true,
            status: 'failed',
            detail: `invalid or uncorrelated native bar transition '${t.action}'`,
          }
        }
        if ((t.action === 'takeover' || t.action === 'resume') && t.revocationSeq <= prevSeq) {
          return {
            id: scenarioId,
            required: true,
            status: 'failed',
            detail: `native bar '${t.action}' failed to advance monotonic revocationSeq`,
          }
        }
        prevSeq = t.revocationSeq
        seenActions.add(t.action)
      }
      if (!seenActions.has('next') || !seenActions.has('takeover') || !seenActions.has('resume')) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `missing run-correlated native bar transitions (seen=[${[...seenActions].sort().join(',')}], required=[next,resume,takeover])`,
        }
      }
      if (
        bundle.run.sessionLog === undefined
        || !bundle.run.sessionLog.toolCallNames.includes('point_to_control')
        || !bundle.run.sessionLog.turnEndKinds.includes('aborted')
        || bundle.run.sessionLog.userMessageCount < 2
      ) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: 'worker session JSONL missing point_to_control + takeover-abort + resumed turn proof',
        }
      }
      return {
        id: scenarioId,
        required: true,
        status: 'passed',
        detail: `verified Guide Next + Take over + Resume with zero automated writes (run=${bundle.run.runId}, session=${bundle.run.sessionId}, guidance=${String(guidanceEvents.length)}, ${buildTag})`,
      }
    }

    case 'line266-tcc-permission-permutations-and-revocation': {
      const observations = bundle.tccPermutations ?? []
      if (!bundle.operatorInteractive && observations.length === 0) {
        return {
          id: scenarioId,
          required: true,
          status: 'skipped',
          detail: `unmet preconditions for operator-managed TCC permission permutations (interactive=false, ax=${String(perms.accessibility)}, im=${String(perms.inputMonitoring)}, sr=${String(perms.screenRecording)}, ${buildTag})`,
        }
      }
      const seen = new Set<TccPermutationId>()
      for (const obs of observations) {
        if (obs.hostTccMutated) {
          return { id: scenarioId, required: true, status: 'failed', detail: `permutation '${obs.permutation}' illegally mutated host TCC permissions` }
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
        if (obs.permutation === 'sr-denied-suppressed-titles' && (obs.permissions.screenRecording || !obs.permissions.accessibility || obs.maskedCropEmitted || !obs.guideObserved)) {
          return { id: scenarioId, required: true, status: 'failed', detail: 'sr-denied-suppressed-titles permutation must show sr=false, ax=true, guideObserved=true, maskedCropEmitted=false' }
        }
        if (obs.permutation === 'im-denied-guide-allowed-edit-blocked' && (obs.permissions.inputMonitoring || !obs.permissions.accessibility || !obs.guideObserved || !obs.editBlocked)) {
          return { id: scenarioId, required: true, status: 'failed', detail: 'im-denied-guide-allowed-edit-blocked permutation must show im=false, ax=true, guideObserved=true, editBlocked=true' }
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
          detail: `no live dual-display & two-session isolation run executed (detectedDisplays=${String(uniqueDisplayIds.size)}, ${buildTag})`,
        }
      }
      const runErr = validateCoreRunCorrelation(bundle.run)
      if (runErr !== undefined) return { id: scenarioId, required: true, status: 'failed', detail: runErr }
      const fixCheck = validateFixtureIntegrity(bundle)
      if (!fixCheck.ok) return { id: scenarioId, required: true, status: 'failed', detail: fixCheck.reason }
      const iso = bundle.dualDisplayIsolation
      if (iso.secondHelperSpawned) {
        return { id: scenarioId, required: true, status: 'failed', detail: 'concurrent second session illegally spawned a second helper process' }
      }
      if (iso.secondSessionRefusalCode !== 'TASK_ALREADY_ACTIVE' && iso.secondSessionRefusalCode !== 'LAUNCH_FAILED') {
        return { id: scenarioId, required: true, status: 'failed', detail: `unexpected concurrent second-session refusal code '${iso.secondSessionRefusalCode}'` }
      }
      const validObservedDisplays = new Set(iso.observedDisplayIds.filter(id => uniqueDisplayIds.has(id)))
      if (validObservedDisplays.size < 2) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `dual-display proof observed only ${String(validObservedDisplays.size)} verified display(s) out of ${String(uniqueDisplayIds.size)}`,
        }
      }
      return {
        id: scenarioId,
        required: true,
        status: 'passed',
        detail: `verified dual-display (${String(validObservedDisplays.size)} displays) & two-session refusal (${iso.secondSessionRefusalCode}) with zero second helper (run=${bundle.run.runId}, ${buildTag})`,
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
      if (bundle.run === undefined) {
        return { id: scenarioId, required: true, status: 'failed', detail: 'Tauri stall proof missing correlated active run observation' }
      }
      const runErr = validateCoreRunCorrelation(bundle.run)
      if (runErr !== undefined) return { id: scenarioId, required: true, status: 'failed', detail: runErr }
      if (
        stall.stallDetectedMonotonicNs < bundle.run.runStartMonotonicNs
        || stall.revokedMonotonicNs < stall.stallDetectedMonotonicNs
        || stall.terminatedMonotonicNs < stall.revokedMonotonicNs
      ) {
        return { id: scenarioId, required: true, status: 'failed', detail: 'non-monotonic Tauri stall/revocation/termination timestamps' }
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
      ) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: `incomplete crash recovery cleanup (orphans=${String(stall.survivingHelperOrWorkerCount)}, tokenHolders=${String(stall.survivingTokenHolderCount)}, flockFree=${String(stall.flockFreeAfterTeardown)}, reconciled=${String(stall.replacementReconcileConfirmed)})`,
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
      const manualEdits = events.filter(e => e.type === 'manual_user_edit')
      if (manualEdits.length === 0) {
        return { id: scenarioId, required: true, status: 'failed', detail: 'fixture event log recorded zero real manual_user_edit events' }
      }
      const conditionalRefusals = events.filter(e => e.type === 'conditional_refused')
      const preSubRefusals = bundle.run.hostEvents.filter(
        e => e.type === 'edit_outcome' && !e.ok,
      )
      if (conditionalRefusals.length === 0 && preSubRefusals.length === 0) {
        return {
          id: scenarioId,
          required: true,
          status: 'failed',
          detail: 'delayed-setter matrix recorded zero conditional_refused or pre-submission refusal events under interference',
        }
      }
      return {
        id: scenarioId,
        required: true,
        status: 'passed',
        detail: `verified ${String(mat.executedTrials)} delayed-setter (${String(mat.delayedAxMs)}ms) trials: manualEdits=${String(manualEdits.length)}, conditionalRefused=${String(conditionalRefusals.length)}, preSubRefused=${String(preSubRefusals.length)}, overwroteManual=0 (run=${bundle.run.runId}, ${buildTag})`,
      }
    }
  }
}

/** Narrow Host service interface satisfied by {@link DesktopAssistService} for qualification runs. */
export type QualificationHostService = Pick<
  DesktopAssistService,
  'policy' | 'inspectCarrierReadiness' | 'launchTask' | 'readColdHistoryOverview' | 'runInstalledDiagnostic'
>

/** Options for {@link DesktopAssistQualificationController}. */
export interface QualificationControllerOptions {
  readonly service: QualificationHostService
  readonly buildIdentity: QualificationBuildIdentity
  readonly ops: QualificationRuntimeOps
  readonly operatorInteractive: boolean
  readonly fixtureSigningTeam?: string
  readonly fixtureReapGraceMs?: number
  readonly locale?: 'en' | 'zh'
}

/**
 * Real invoking consumer of {@link DesktopAssistService.launchTask} strictly pinned to the
 * isolated, signed disposable two-window qualification fixture (`dev.octopus.assist.two-window-fixture`).
 * Always joins and reaps its owned disposable fixture process on every exit path and never
 * manufactures a pass from missing prerequisites, synthetic inputs, or static files.
 */
export class DesktopAssistQualificationController {
  private readonly fixtureSigningTeam: string
  private readonly fixtureReapGraceMs: number
  private readonly locale: 'en' | 'zh'

  constructor(private readonly opts: QualificationControllerOptions) {
    this.fixtureSigningTeam = opts.fixtureSigningTeam ?? 'adhoc'
    this.fixtureReapGraceMs = opts.fixtureReapGraceMs ?? 1500
    this.locale = opts.locale ?? 'zh'
  }

  /**
   * Execute one pinned line-266 operator qualification scenario through the seeded Host
   * (`DesktopAssistService.launchTask`), run-correlating fixture, supervisor, helper, and
   * cold-history observations before returning a fail-closed {@link QualificationScenarioResult}.
   * @param scenarioId - exact `line266-*` scenario identifier.
   * @returns structured {@link QualificationScenarioResult}.
   */
  async runScenario(scenarioId: QualificationScenarioId): Promise<QualificationScenarioResult> {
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

    const fixture = await this.opts.ops.spawnDisposableFixture({ delayedAxMs: spec.delayedAxMs })
    try {
      const procCheck = verifyDisposableFixtureProcess(fixture.probe, this.fixtureSigningTeam)
      if (!procCheck.ok) {
        return { id: scenarioId, required: true, status: 'failed', detail: procCheck.reason }
      }

      const hostEvents: DesktopAssistHostEvent[] = []
      const runStartMonotonicNs = this.opts.ops.nowMonotonicNs()

      const launchOutcome = await this.opts.service.launchTask({
        mode: spec.mode,
        taskText: spec.taskText,
        targetPid: fixture.pid,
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
      let focusStolenToFixture = false
      let handshakeOk = false
      let sessionId = ''
      let workerOutcome = 'incomplete'
      let verifiedEdits = 0
      let teardownConfirmed = false

      try {
        const handshake = await launchOutcome.handshakeReady
        handshakeOk = handshake.ok
        sessionId = handshake.sessionId ?? ''

        if (handshakeOk && scenarioId === 'line266-dual-display-and-two-session-isolation') {
          if (this.opts.ops.collectDualDisplayObservation !== undefined) {
            dualDisplayIsolation = await this.opts.ops.collectDualDisplayObservation({
              runId: launchOutcome.runId,
              sessionId,
              fixturePid: fixture.pid,
            })
          } else {
            const secondAttempt = await this.opts.service.launchTask({
              mode: spec.mode,
              taskText: spec.taskText,
              targetPid: fixture.pid,
              targetBundleId: QUALIFICATION_FIXTURE_BUNDLE_ID,
              targetSigningTeam: this.fixtureSigningTeam,
              targetVersion: QUALIFICATION_FIXTURE_VERSION,
              appDisplayName: QUALIFICATION_FIXTURE_APP_NAME,
              allowedDocuments: spec.allowedDocuments,
              preferTextOnly: true,
              locale: this.locale,
              signingMode: this.opts.buildIdentity.signingMode,
              ...(this.opts.buildIdentity.teamId === undefined ? {} : { expectedTeamId: this.opts.buildIdentity.teamId }),
            })
            dualDisplayIsolation = {
              observedDisplayIds: displays.map(d => d.displayId),
              secondSessionRefusalCode: secondAttempt.ok ? 'SECOND_LAUNCH_ALLOWED' : secondAttempt.code,
              secondHelperSpawned: secondAttempt.ok,
            }
            if (secondAttempt.ok) {
              await secondAttempt.stop()
            }
          }
        }

        if (handshakeOk && scenarioId === 'line266-tauri-shell-hang-and-crash-recovery') {
          tauriShellStall = this.opts.ops.collectTauriShellStall === undefined
            ? undefined
            : await this.opts.ops.collectTauriShellStall({
              runId: launchOutcome.runId,
              sessionId,
            })
        }

        if (handshakeOk && scenarioId === 'line266-delayed-setter-and-user-interference') {
          delayedSetterMatrix = this.opts.ops.runDelayedSetterTrials === undefined
            ? undefined
            : await this.opts.ops.runDelayedSetterTrials({
              fixture,
              delayedAxMs: spec.delayedAxMs,
            })
        }

        if (handshakeOk && this.opts.ops.checkFocusStolenToFixture !== undefined) {
          focusStolenToFixture = await this.opts.ops.checkFocusStolenToFixture(fixture.pid)
        }

        const terminal = await launchOutcome.result
        if (terminal !== undefined) {
          if (terminal.sessionId !== undefined && terminal.sessionId.length > 0) {
            sessionId = terminal.sessionId
          }
          workerOutcome = terminal.outcome
          verifiedEdits = terminal.verifiedEdits
        }

        if (handshakeOk && this.opts.ops.collectBarTransitions !== undefined) {
          barTransitions = await this.opts.ops.collectBarTransitions({
            runId: launchOutcome.runId,
            sessionId,
            helperPid: launchOutcome.helperPid,
          })
        }
      } finally {
        const td = await launchOutcome.stop()
        teardownConfirmed = td.confirmed
      }

      const runEndMonotonicNs = this.opts.ops.nowMonotonicNs()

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
      const fixtureEvents = parseFixtureEventLog(rawFixtureLog, fixture.pid, {
        startMonotonicNs: runStartMonotonicNs,
        endMonotonicNs: runEndMonotonicNs,
      })
      const fixtureSecureReadCounter = await fixture.readSecureReadCounter()

      let sessionLog: ParsedWorkerSessionLog | undefined
      if (sessionId.length > 0) {
        const rawSession = await this.opts.ops.readSessionJsonl(sessionId)
        if (rawSession !== undefined) {
          sessionLog = parseWorkerSessionJsonl(rawSession, sessionId)
        }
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
        workerOutcome,
        verifiedEdits,
        hostEvents,
        teardownConfirmed,
        coldHistoryConfirmed,
        focusStolenToFixture,
        ...(sessionLog === undefined ? {} : { sessionLog }),
        ...(barTransitions === undefined ? {} : { barTransitions }),
      }

      return evaluateQualificationEvidence(scenarioId, {
        build: this.opts.buildIdentity,
        permissions,
        displays,
        operatorInteractive: true,
        fixtureProcess: fixture.probe,
        expectedFixtureSigningTeam: this.fixtureSigningTeam,
        fixtureEvents,
        fixtureSecureReadCounter,
        run: runObservation,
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
   * @returns ordered array of 6 {@link QualificationScenarioResult} entries.
   */
  async runAllScenarios(): Promise<readonly QualificationScenarioResult[]> {
    const results: QualificationScenarioResult[] = []
    for (const id of QUALIFICATION_SCENARIO_IDS) {
      results.push(await this.runScenario(id))
    }
    return results
  }
}

/** Minimal context interface for sealed-manifest-only readiness command registration. */
export interface ReadinessHookContext {
  effect(callback: () => () => void, name?: string): unknown
  get?(serviceName: string): unknown
}

function isCommandRegistry(candidate: unknown): candidate is QualificationCommandRegistry {
  return typeof candidate === 'object'
    && candidate !== null
    && 'register' in candidate
    && typeof (candidate as { register?: unknown }).register === 'function'
}

/**
 * Mount the strictly sealed-manifest-gated `/assist-p0-qualify` internal-readiness diagnostic
 * command on the seeded Host context.
 *
 * Returns `false` as a complete no-op on every ordinary production build (where sealed
 * `manifest.json` lacks `sealedDiagnosticProfile: 'p0-two-window-fixture-v1'` or keeps
 * default-off policy). Writable profile configs and ambient environment variables can NEVER
 * activate this hook.
 * @param ctx - Cordis plugin context hosting `desktopAssist` and optional `commands`.
 * @param service - mounted {@link DesktopAssistService}.
 * @param options - sealed executable path and optional command registry / controller factory.
 * @returns `true` if the readiness-only diagnostic command was registered; `false` otherwise.
 */
export function mountReadinessQualificationHook(
  ctx: ReadinessHookContext,
  service: QualificationHostService,
  options: {
    readonly execPath: string
    readonly manifestPathOverride?: string
    readonly commandRegistry?: QualificationCommandRegistry
    readonly createController?: () => Pick<DesktopAssistQualificationController, 'runScenario'> | undefined
  },
): boolean {
  const sealed = deriveSealedAppBundlePaths(options.execPath)
  const manifestPath = options.manifestPathOverride ?? sealed?.manifestPath
  if (loadSealedDiagnosticProfile(manifestPath) !== ASSIST_READINESS_DIAGNOSTIC_PROFILE) {
    return false
  }
  if (!isSealedReadinessDiagnosticPolicy(service.policy)) {
    return false
  }
  const maybeRegistry = options.commandRegistry ?? ctx.get?.('commands')
  if (!isCommandRegistry(maybeRegistry)) {
    return false
  }

  ctx.effect(() => maybeRegistry.register({
    name: 'assist-p0-qualify',
    description: 'Internal-readiness P0 qualification against pinned disposable two-window fixture only.',
    recordInput: false,
    handler: async (invocation) => {
      const token = invocation.rawInput.trim()
      if (token === '' || token === 'status') {
        const readiness = service.inspectCarrierReadiness()
        const diag = service.runInstalledDiagnostic()
        return {
          kind: 'success',
          text: JSON.stringify({
            profile: ASSIST_READINESS_DIAGNOSTIC_PROFILE,
            pinnedFixture: QUALIFICATION_FIXTURE_BUNDLE_ID,
            scenarios: QUALIFICATION_SCENARIO_IDS,
            readiness,
            diagnostic: diag,
          }),
        }
      }
      const scenarioId = parseQualificationScenarioId(token)
      if (scenarioId === undefined) {
        return {
          kind: 'error',
          text: `desktop-assist-qualification: unknown scenario '${token}'; allowed values are 'status' or one of: ${QUALIFICATION_SCENARIO_IDS.join(', ')}`,
        }
      }
      const controller = options.createController?.()
      if (controller === undefined) {
        return {
          kind: 'error',
          text: 'desktop-assist-qualification: no interactive operator qualification runner is attached for this Host session',
        }
      }
      const verdict = await controller.runScenario(scenarioId)
      return {
        kind: verdict.status === 'passed' ? 'success' : 'error',
        text: JSON.stringify(verdict),
      }
    },
  }), 'desktop-operation.assist-p0-qualification')
  return true
}
